import { describe, expect, it } from 'vitest';
import type { DisasterCalendar } from '../../../src/domain/calendar.js';
import { DEFAULT_POLICY, type MatchingPolicy } from '../../../src/domain/policy.js';
import {
  ACCESSIBILITY_FEATURES,
  ANCHOR_KINDS,
  EVIDENCE_LEVELS,
  type AccessibilityFeature,
  type AccessibilityFinding,
  type Household,
  type PetType,
  type ProgramFit,
  type RentApproval,
  type Unit,
  type UnitStatus,
  type Utility,
} from '../../../src/domain/types.js';
import { evaluateEligibility } from '../../../src/matching/eligibility.js';
import { pairsNeedingTimes, rankUnitsForHousehold, runMatch, type DeclinedPair } from '../../../src/matching/engine.js';
import type { SchoolDistrict, SchoolDistricts } from '../../../src/matching/schools.js';
import type { DriveTimes } from '../../../src/matching/travel.js';
import {
  dayIn,
  declinedMap,
  driveKeyOf,
  minimumTotalCost,
  oracle,
  oracleCost,
  oracleSchoolFlags,
  pick,
  plusDays,
  priorityOrder,
  prioritySet,
  rng,
  schoolKeyOf,
  unneededFeatures,
} from './combinations-oracle.js';

/**
 * Every matching setting alone, every pair of settings (a pairwise covering
 * array), and every combination of the settings whose rules interact, each run
 * over varied made-up populations and checked against an independent oracle
 * (combinations-oracle.ts). Deterministic: every population, policy and
 * covering array comes from fixed seeds.
 *
 * The clock is an evening in Salt Lake City: 20 November there, already
 * 21 November in UTC, so the day-counting rules are tried where the disaster's
 * zone and UTC disagree.
 */
const NOW = new Date('2026-11-21T03:30:00Z');
const D = 'disaster-combo';
const OTHER = 'disaster-other';
const CENTER = { lat: 40.76, lon: -111.89 };
const HOUR = 3_600_000;
const DENVER: DisasterCalendar = { timeZone: 'America/Denver', declaredOn: '2026-06-01' };
const UNKNOWN_CALENDAR: DisasterCalendar = { timeZone: null, declaredOn: null };
const CALENDARS: Record<string, DisasterCalendar | undefined> = { none: undefined, denver: DENVER, unknown: UNKNOWN_CALENDAR };
const TODAY_UTC = NOW.toISOString().slice(0, 10);
const TODAY_DENVER = dayIn(NOW, 'America/Denver');

// ---------------------------------------------------------------------------
// Populations

const PET_SETS: readonly PetType[][] = [[], [], [], ['dog'], ['cat'], ['other'], ['dog', 'cat'], ['dog', 'dog'], ['cat', 'other', 'dog']];
const ALLOWED_SETS: readonly PetType[][] = [[], ['dog'], ['cat'], ['other'], ['dog', 'cat'], ['dog', 'other'], ['cat', 'other'], ['dog', 'cat', 'other']];
const UTILITY_SETS: readonly (Utility[] | null)[] = [
  null, [], ['electricity', 'gas', 'water', 'sewer', 'trash'], ['electricity', 'gas', 'water', 'sewer', 'trash', 'internet'],
  ['gas', 'water', 'sewer', 'trash'], ['internet'], ['water', 'sewer', 'trash'],
];
const FMR = 150_000;
const RENTS = [90_000, 150_000, 150_015, 180_000, 180_015, 300_000, 300_015, 450_000, 450_015];
const CONFIRMED_HOURS_AGO: readonly (number | null)[] = [6, 6, 6, 24, 24 + 1 / 3600, 72, 72 + 1 / 3600, 100, null, -1];
const AVAILABLE_FROM: readonly (string | null)[] = [
  null, null, null, plusDays(TODAY_DENVER, -5), TODAY_DENVER, TODAY_UTC, plusDays(TODAY_UTC, 1),
  plusDays(TODAY_DENVER, 14), plusDays(TODAY_UTC, 14), plusDays(TODAY_UTC, 30),
];
const MIN_LEASES: readonly (number | null)[] = [null, null, 1, 6, 12, 18, 24, 120];
const STATUSES: readonly UnitStatus[] = ['available', 'available', 'available', 'available', 'available', 'available', 'paused', 'held', 'leased', 'withdrawn'];
const FITS: readonly ProgramFit[] = ['direct_lease', 'direct_lease', 'direct_lease', 'direct_lease', 'rental_assistance_referral', 'undetermined'];
const APPROVALS: readonly RentApproval[] = ['none', 'none', 'regional', 'headquarters'];
const PLACES: readonly [boolean, boolean][] = [[true, true], [true, true], [true, true], [false, true], [false, false], [true, false]];

function finding(r: () => number): AccessibilityFinding {
  return { present: r() > 0.2, evidence: pick(r, EVIDENCE_LEVELS) };
}

interface Population {
  label: string;
  households: Household[];
  units: Unit[];
}

/**
 * Made-up households and units. `needsShare` is how many households ask for
 * accessibility features; `featureShare` how often a unit reports each one.
 */
function population(label: string, seed: number, households: number, units: number, needsShare: number, featureShare: number): Population {
  const r = rng(seed);
  const near = () => ({ lat: CENTER.lat + (r() - 0.5) * 0.5, lon: CENTER.lon + (r() - 0.5) * 0.5 });
  // A few registration times, so ties on tier and time are broken by case ID.
  const times = [0, 0, 1, 2, 3, 5, 8].map((d) => new Date(Date.UTC(2026, 10, 1 + d)));
  const hs: Household[] = [];
  for (let i = 0; i < households; i++) {
    let needs: AccessibilityFeature[] = [];
    if (r() < needsShare) {
      const n = pick(r, [1, 1, 1, 2, 2, 3, 9]);
      needs = [...ACCESSIBILITY_FEATURES].sort(() => r() - 0.5).slice(0, n).sort();
    }
    const anchorCount = pick(r, [0, 1, 1, 2, 2, 3]);
    hs.push({
      caseId: `SYN-2026-${String(seed * 1000 + i).padStart(6, '0')}`,
      disasterId: r() < 0.04 ? OTHER : D,
      householdSize: pick(r, [1, 1, 2, 2, 3, 3, 4, 4, 5, 6, 7, 8, 9]),
      requiredAccessibility: needs,
      pets: pick(r, PET_SETS),
      anchors: Array.from({ length: anchorCount }, () => ({ kind: pick(r, ANCHOR_KINDS), location: near() })),
      priorityTier: pick(r, [1, 1, 2, 2, 3]),
      registeredAt: pick(r, times),
    });
  }
  const us: Unit[] = [];
  for (let i = 0; i < units; i++) {
    const accessibility: Partial<Record<AccessibilityFeature, AccessibilityFinding>> = {};
    for (const f of ACCESSIBILITY_FEATURES) if (r() < featureShare) accessibility[f] = finding(r);
    const ago = r() < 0.25 ? pick(r, CONFIRMED_HOURS_AGO) : 6;
    const [inside, commute] = r() < 0.25 ? pick(r, PLACES) : [true, true];
    // Each fact is usually one that passes, and otherwise any value at all, so a unit seldom fails many rules at once.
    const vary = <T>(good: T, any: readonly T[], share = 0.15): T => (r() < share ? pick(r, any) : good);
    us.push({
      id: `unit-${String(seed * 1000 + i).padStart(6, '0')}`,
      disasterId: r() < 0.03 ? OTHER : D,
      location: near(),
      bedrooms: pick(r, [0, 1, 1, 2, 2, 2, 3, 3, 4, 5]),
      monthlyRentCents: vary(pick(r, [90_000, 150_000]), RENTS, 0.3),
      fmrCents: FMR,
      petsAllowed: pick(r, ALLOWED_SETS),
      accessibility,
      programFit: vary('direct_lease', FITS),
      status: vary('available', STATUSES, 0.35),
      rentApprovalGranted: pick(r, APPROVALS),
      lastConfirmedAt: ago === null ? null : new Date(NOW.getTime() - Math.round(ago * HOUR)),
      utilitiesIncluded: pick(r, UTILITY_SETS),
      availableFrom: vary(null, AVAILABLE_FROM, 0.3),
      minLeaseMonths: vary(null, MIN_LEASES, 0.3),
      insideDeclaredArea: inside,
      insideCommutePerimeter: commute,
    });
  }
  return { label, households: hs, units: us };
}

const POPULATIONS: Population[] = [
  population('scarce units', 11, 34, 22, 0.3, 0.2),
  population('plenty of units', 12, 18, 40, 0.3, 0.2),
  population('accessibility-heavy', 13, 28, 30, 0.65, 0.45),
];

/** A stand-in routing service: about 12 m/s, a little noise, and no route for one pair in twenty. */
function fakeDrive(p: Population): DriveTimes {
  const r = rng(99);
  const seconds: Record<string, number | null> = {};
  for (const h of p.households) {
    h.anchors.forEach((a, i) => {
      for (const u of p.units) {
        const dLat = (a.location.lat - u.location.lat) * 111_000;
        const dLon = (a.location.lon - u.location.lon) * 84_000;
        seconds[driveKeyOf(h.caseId, i, u.id)] = r() < 0.05 ? null : Math.round(Math.hypot(dLat, dLon) / 12 + r() * 300);
      }
    });
  }
  return { label: 'synthetic router', seconds };
}

const NORTH: SchoolDistrict = { kind: 'unified', geoid: '9900001', name: 'North Synthetic' };
const SOUTH: SchoolDistrict = { kind: 'unified', geoid: '9900002', name: 'South Synthetic' };
const EAST_ELEMENTARY: SchoolDistrict = { kind: 'elementary', geoid: '9900003', name: 'East Synthetic Elementary' };
const EAST_SECONDARY: SchoolDistrict = { kind: 'secondary', geoid: '9900004', name: 'East Synthetic Secondary' };
const WEST_SECONDARY: SchoolDistrict = { kind: 'secondary', geoid: '9900005', name: 'West Synthetic Secondary' };

/** A stand-in district lookup: districts by where a place is, some places in none, some never looked up. */
function fakeDistricts(p: Population): SchoolDistricts {
  const r = rng(77);
  const at = (lat: number, lon: number): SchoolDistrict[] => {
    const x = r();
    if (x < 0.08) return [];
    if (lon > CENTER.lon + 0.1) return x < 0.5 ? [EAST_ELEMENTARY, EAST_SECONDARY] : [EAST_ELEMENTARY, WEST_SECONDARY];
    return lat > CENTER.lat ? [NORTH] : [SOUTH];
  };
  const units: Record<string, SchoolDistrict[]> = {};
  for (const u of p.units) if (r() > 0.05) units[u.id] = at(u.location.lat, u.location.lon);
  const schools: Record<string, SchoolDistrict[]> = {};
  for (const h of p.households) {
    h.anchors.forEach((a, i) => {
      if (a.kind === 'school' && r() > 0.05) schools[schoolKeyOf(h.caseId, i)] = at(a.location.lat, a.location.lon);
    });
  }
  return { label: 'synthetic boundaries', units, schools };
}

/** Pairs not to propose: some declined, some unanswered, some both ways, some naming nobody. */
function declinedFor(p: Population, seed: number): DeclinedPair[] {
  const r = rng(seed);
  const out: DeclinedPair[] = [{ caseId: 'nobody', unitId: 'nothing' }];
  for (const h of p.households) {
    for (const u of p.units) {
      const x = r();
      if (x < 0.04) out.push({ caseId: h.caseId, unitId: u.id, why: 'declined' });
      else if (x < 0.08) out.push({ caseId: h.caseId, unitId: u.id, why: 'unanswered' });
      else if (x < 0.09) out.push({ caseId: h.caseId, unitId: u.id });
      else if (x < 0.1) out.push({ caseId: h.caseId, unitId: u.id, why: 'unanswered' }, { caseId: h.caseId, unitId: u.id, why: 'declined' });
    }
  }
  return out;
}

const DRIVES = POPULATIONS.map(fakeDrive);
const SCHOOLS = POPULATIONS.map(fakeDistricts);
const DECLINED = POPULATIONS.map((p, i) => declinedFor(p, 500 + i));

// ---------------------------------------------------------------------------
// The check of one run

interface Totals {
  runs: number;
  pairs: number;
  proposals: number;
}
const totals: Totals = { runs: 0, pairs: 0, proposals: 0 };

function shuffled<T>(xs: readonly T[], seed: number): T[] {
  const r = rng(seed);
  const out = [...xs];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(r() * (i + 1));
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

interface Case {
  label: string;
  policy: MatchingPolicy;
  calendar: DisasterCalendar | undefined;
  withDeclines: boolean;
}

/** Runs the engine over one population under one policy and checks every documented invariant against the oracle. */
function checkRun(c: Case, popIndex: number): void {
  const pop = POPULATIONS[popIndex]!;
  const { policy, calendar } = c;
  const declined = c.withDeclines ? DECLINED[popIndex]! : [];
  const driving = policy.travel === 'drive_time';
  const drive = driving ? DRIVES[popIndex] : undefined;
  const schools = policy.checkSchoolDistricts ? SCHOOLS[popIndex] : undefined;
  const at = `${c.label} / ${pop.label}`;

  const run = runMatch(pop.households, pop.units, policy, NOW, declined, calendar, drive, schools);
  // Deterministic, and blind to the order of its inputs.
  expect(runMatch(pop.households, pop.units, policy, NOW, declined, calendar, drive, schools), `${at}: same input twice`).toEqual(run);
  expect(
    runMatch(shuffled(pop.households, 1), shuffled(pop.units, 2), policy, NOW, shuffled(declined, 3), calendar, drive, schools),
    `${at}: inputs in another order`,
  ).toEqual(run);

  const rows = priorityOrder(pop.households, policy);
  const cols = [...pop.units].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const colIndex = new Map(cols.map((u, i) => [u.id, i]));
  const dmap = declinedMap(declined);
  const featureCost = driving ? (policy.unneededAccessibilityFeatureSeconds ?? 0) : (policy.unneededAccessibilityFeatureMeters ?? 0);

  const cost: (number | null)[][] = [];
  const tallies: Record<string, number>[] = [];
  const eligibleCounts: number[] = [];
  const verdicts = rows.map((h) => cols.map((u) => oracle(h, u, policy, NOW, calendar)));
  const qualifying = new Set<string>();
  rows.forEach((h, r) => {
    const tally: Record<string, number> = {};
    let count = 0;
    cost.push(cols.map((u, k) => {
      const failed = new Set(verdicts[r]![k]!.failed);
      const why = dmap.get(`${h.caseId}\u0000${u.id}`);
      if (why) failed.add(why);
      if (failed.size > 0) {
        for (const f of failed) tally[f] = (tally[f] ?? 0) + 1;
        return null;
      }
      qualifying.add(`${h.caseId}\u0000${u.id}`);
      const oc = oracleCost(h, u, policy, drive);
      if (driving && oc.seconds === null) {
        tally['no_route'] = (tally['no_route'] ?? 0) + 1;
        return null;
      }
      count++;
      return (driving ? oc.seconds! : oc.meters) + featureCost * unneededFeatures(h, u, policy);
    }));
    tallies.push(tally);
    eligibleCounts.push(count);
  });

  // The engine asks a routing service, or the boundaries, about exactly the pairs that meet every requirement.
  const asked = pairsNeedingTimes(pop.households, pop.units, policy, NOW, declined, calendar).map((p) => `${p.household.caseId}\u0000${p.unit.id}`);
  expect(new Set(asked), `${at}: pairs needing times`).toEqual(qualifying);

  const allowed = cost.map((row) => row.flatMap((x, k) => (x === null ? [] : [k])));
  const { placed, maximum } = prioritySet(rows.length, cols.length, allowed);

  // Who: one outcome per household, in the documented priority order.
  expect(run.outcomes.map((o) => o.caseId), `${at}: priority order`).toEqual(rows.map((h) => h.caseId));
  expect(run.unitsConsidered).toBe(cols.length);
  const proposedUnits = run.outcomes.flatMap((o) => (o.unitId === null ? [] : [o.unitId]));
  expect(new Set(proposedUnits).size, `${at}: a unit proposed twice`).toBe(proposedUnits.length);
  // The placed set is the one strict priority gives, and it is as large as any matching.
  expect(run.outcomes.map((o) => o.outcome === 'proposed'), `${at}: who is placed`).toEqual(placed);
  expect(proposedUnits.length, `${at}: maximum matching`).toBe(maximum);

  // Nobody who could take a unit left unused is left waiting (the placed set is maximal).
  const used = new Set(proposedUnits);
  run.outcomes.forEach((o, r) => {
    if (o.outcome === 'proposed') return;
    for (const k of allowed[r]!) expect(used.has(cols[k]!.id), `${at}: ${o.caseId} waits while ${cols[k]!.id}, which it could take, is unused`).toBe(true);
  });

  // Where: the lowest total cost of any way of placing exactly those households.
  let total = 0;
  const colOfRow = run.outcomes.map((o) => (o.unitId === null ? -1 : colIndex.get(o.unitId)!));
  colOfRow.forEach((k, r) => {
    if (k === -1) return;
    const x = cost[r]![k];
    expect(x, `${at}: ${rows[r]!.caseId} proposed ${cols[k]!.id}, which it may not have`).not.toBeNull();
    total += x!;
  });
  const placedRows = placed.flatMap((p, r) => (p ? [r] : []));
  expect(total, `${at}: total cost`).toBe(minimumTotalCost(placedRows, cols.length, (r, k) => cost[r]![k]!));

  // Waiting households with requirements, and the units given to households without.
  const waitingInNeed = rows.flatMap((h, r) => (colOfRow[r] === -1 && h.requiredAccessibility.length > 0 ? [r] : []));
  run.outcomes.forEach((o, r) => {
    const h = rows[r]!;
    const who = `${at}: ${h.caseId}`;
    expect(o.eligibleUnitCount, `${who}: eligible count`).toBe(eligibleCounts[r]);
    // The explanation names exactly the rules that really fail, unit by unit.
    expect(o.rejections, `${who}: rejections`).toEqual(tallies[r]);
    if (o.outcome !== 'proposed') {
      expect(o.outcome, who).toBe(eligibleCounts[r]! > 0 ? 'waiting_scarcity' : 'no_eligible_unit');
      expect(o.unitId).toBeNull();
      if (eligibleCounts[r]! > 0) {
        expect(o.summary, who).toContain(`${eligibleCounts[r]} unit(s) meet`);
        const lost = h.requiredAccessibility.length === 0 ? 0
          : colOfRow.filter((k, q) => k !== -1 && rows[q]!.requiredAccessibility.length === 0 && cost[r]![k] !== null).length;
        if (lost > 0) expect(o.summary, who).toContain(`${lost} of them went to a household with no accessibility requirements`);
        else expect(o.summary, who).not.toContain('went to a household with no accessibility requirements');
      } else {
        expect(o.summary, who).toContain(`None of the ${cols.length} unit(s)`);
      }
      return;
    }
    totals.proposals++;
    const k = colOfRow[r]!;
    const u = cols[k]!;
    const v = verdicts[r]![k]!;
    expect(o.checks!.map((c) => c.code).sort(), `${who}: checks made`).toEqual([...v.made].sort());
    expect(o.checks!.every((c) => c.passed), `${who}: every check passed`).toBe(true);
    const flags = new Set(v.flags);
    if (schools) for (const f of oracleSchoolFlags(h, u, schools)) flags.add(f);
    if (h.requiredAccessibility.length === 0 && waitingInNeed.some((w) => cost[w]![k] !== null)) flags.add('accessible_unit_needed_by_waiting_household');
    expect(new Set(o.flags.map((f) => f.code)), `${who}: flags on ${u.id}`).toEqual(flags);
    const oc = oracleCost(h, u, policy, drive);
    expect(o.proximity!.costMeters, `${who}: distance`).toBe(oc.meters);
    if (driving) expect(o.proximity!.costSeconds, `${who}: drive time`).toBe(oc.seconds);
    expect(o.summary).toContain(u.id);
  });

  // School districts only ever add flags: who goes where is the same without them.
  if (schools) {
    const without = runMatch(pop.households, pop.units, { ...policy, checkSchoolDistricts: false }, NOW, declined, calendar, drive);
    expect(without.outcomes.map((o) => o.unitId), `${at}: school districts changed a proposal`).toEqual(run.outcomes.map((o) => o.unitId));
  }

  // The caseworker's shortlist: every unit that meets every requirement, nearest in a straight line first.
  for (const h of rows.slice(0, 3)) {
    const ranked = rankUnitsForHousehold(h, pop.units, policy, NOW, 10, calendar).map((x) => x.unitId);
    const expected = cols
      .filter((u) => oracle(h, u, policy, NOW, calendar).failed.size === 0)
      .map((u) => ({ id: u.id, m: oracleCost(h, u, policy).meters }))
      .sort((a, b) => a.m - b.m || (a.id < b.id ? -1 : 1))
      .slice(0, 10)
      .map((x) => x.id);
    expect(ranked, `${at}: shortlist for ${h.caseId}`).toEqual(expected);
  }

  totals.runs++;
  totals.pairs += rows.length * cols.length;
}

// ---------------------------------------------------------------------------
// Settings and their values

interface Draft {
  policy: MatchingPolicy;
  studio: number | 'max';
  hq: number | 'same';
  calendar: string;
  declines: boolean;
}

interface Setting {
  label: string;
  apply: (d: Draft) => void;
}

interface Factor {
  name: string;
  settings: Setting[];
}

/** Sets an optional policy setting, or takes it out, as a policy stored before it existed would be. */
function opt<K extends keyof MatchingPolicy>(key: K, value: MatchingPolicy[K] | undefined): Setting {
  return {
    label: value === undefined ? 'unset' : JSON.stringify(value),
    apply: (d) => {
      if (value === undefined) delete d.policy[key];
      else d.policy[key] = value;
    },
  };
}

const WEIGHTS: Record<string, MatchingPolicy['anchorWeights']> = {
  equal: { damaged_dwelling: 1, school: 1, work: 1, medical: 1, other: 1 },
  mixed: { damaged_dwelling: 2, school: 3, work: 0, medical: 1, other: 0.5 },
  zero: { damaged_dwelling: 0, school: 0, work: 0, medical: 0, other: 0 },
  schoolOnly: { damaged_dwelling: 0, school: 1, work: 0, medical: 0, other: 0 },
};

const FACTORS: Factor[] = [
  { name: 'maxPersonsPerBedroom', settings: [1, 2, 3].map((n) => ({ label: String(n), apply: (d) => { d.policy.maxPersonsPerBedroom = n; } })) },
  { name: 'studioMaxPersons', settings: ([0, 1, 'max'] as const).map((n) => ({ label: String(n), apply: (d) => { d.studio = n; } })) },
  { name: 'regionalApprovalAboveFmrBp', settings: [10_000, 12_000].map((n) => ({ label: String(n), apply: (d) => { d.policy.regionalApprovalAboveFmrBp = n; } })) },
  { name: 'headquartersApprovalAboveFmrBp', settings: (['same', 20_000, 30_000] as const).map((n) => ({ label: String(n), apply: (d) => { d.hq = n; } })) },
  { name: 'vacancyMaxAgeHours', settings: [24, 72, 1000].map((n) => ({ label: String(n), apply: (d) => { d.policy.vacancyMaxAgeHours = n; } })) },
  { name: 'minAccessibilityEvidence', settings: EVIDENCE_LEVELS.map((e) => ({ label: e, apply: (d) => { d.policy.minAccessibilityEvidence = e; } })) },
  {
    name: 'eligibleProgramFits',
    settings: ([['direct_lease'], ['rental_assistance_referral'], ['direct_lease', 'rental_assistance_referral']] as ProgramFit[][])
      .map((f) => ({ label: f.join('+'), apply: (d) => { d.policy.eligibleProgramFits = f; } })),
  },
  { name: 'allowCommutePerimeter', settings: [true, false].map((b) => ({ label: String(b), apply: (d) => { d.policy.allowCommutePerimeter = b; } })) },
  { name: 'anchorWeights', settings: Object.entries(WEIGHTS).map(([label, w]) => ({ label, apply: (d) => { d.policy.anchorWeights = w; } })) },
  { name: 'accessibleUnitPriority', settings: [opt('accessibleUnitPriority', undefined), opt('accessibleUnitPriority', 'none'), opt('accessibleUnitPriority', 'within_tier'), opt('accessibleUnitPriority', 'ahead_of_tier')] },
  { name: 'unneededAccessibilityFeatureMeters', settings: [undefined, 0, 2_000, 1_000_000].map((n) => opt('unneededAccessibilityFeatureMeters', n)) },
  { name: 'travel', settings: [opt('travel', undefined), opt('travel', 'straight_line'), opt('travel', 'drive_time')] },
  { name: 'unneededAccessibilityFeatureSeconds', settings: [undefined, 0, 150, 86_400].map((n) => opt('unneededAccessibilityFeatureSeconds', n)) },
  { name: 'moveInWithinDays', settings: [undefined, 0, 14, 365].map((n) => opt('moveInWithinDays', n)) },
  { name: 'maxMinLeaseMonths', settings: [undefined, 1, 12, 18, 120].map((n) => opt('maxMinLeaseMonths', n)) },
  { name: 'assistanceMonths', settings: [undefined, 3, 18].map((n) => opt('assistanceMonths', n)) },
  { name: 'checkSchoolDistricts', settings: [undefined, false, true].map((b) => opt('checkSchoolDistricts', b)) },
  { name: 'calendar (run input)', settings: Object.keys(CALENDARS).map((k) => ({ label: k, apply: (d) => { d.calendar = k; } })) },
  { name: 'declined pairs (run input)', settings: [false, true].map((b) => ({ label: b ? 'some' : 'none', apply: (d) => { d.declines = b; } })) },
];
const F = (name: string) => FACTORS.findIndex((f) => f.name === name);
const LEASE = F('maxMinLeaseMonths');
const ASSISTANCE = F('assistanceMonths');

/** The one rule between settings: assistanceMonths needs maxMinLeaseMonths (assertValidPolicy). */
function validChoice(choice: ReadonlyMap<number, number>): boolean {
  const lease = choice.get(LEASE);
  const assistance = choice.get(ASSISTANCE);
  if (lease === undefined || assistance === undefined) return true;
  return !(FACTORS[LEASE]!.settings[lease]!.label === 'unset' && FACTORS[ASSISTANCE]!.settings[assistance]!.label !== 'unset');
}

function caseFrom(label: string, choice: ReadonlyMap<number, number>): Case {
  const d: Draft = { policy: { ...DEFAULT_POLICY, version: label }, studio: DEFAULT_POLICY.studioMaxPersons, hq: DEFAULT_POLICY.headquartersApprovalAboveFmrBp, calendar: 'denver', declines: false };
  for (const [f, s] of choice) FACTORS[f]!.settings[s]!.apply(d);
  d.policy.studioMaxPersons = d.studio === 'max' ? d.policy.maxPersonsPerBedroom : Math.min(d.studio, d.policy.maxPersonsPerBedroom);
  d.policy.headquartersApprovalAboveFmrBp = d.hq === 'same' ? d.policy.regionalApprovalAboveFmrBp : d.hq;
  return { label, policy: d.policy, calendar: CALENDARS[d.calendar], withDeclines: d.declines };
}

const describeChoice = (choice: ReadonlyMap<number, number>) =>
  [...choice].map(([f, s]) => `${FACTORS[f]!.name}=${FACTORS[f]!.settings[s]!.label}`).join(', ');

/**
 * A pairwise covering array, greedily: each row starts from a pair not yet
 * covered and fills every other setting with the value that covers most new
 * pairs. Rows that break the rule between settings are never made.
 */
function pairwise(seed: number): Map<number, number>[] {
  const r = rng(seed);
  const key = (f: number, a: number, g: number, b: number) => (f < g ? `${f}:${a}:${g}:${b}` : `${g}:${b}:${f}:${a}`);
  const uncovered = new Set<string>();
  FACTORS.forEach((ff, f) => ff.settings.forEach((_, a) => {
    for (let g = f + 1; g < FACTORS.length; g++) {
      FACTORS[g]!.settings.forEach((__, b) => {
        if (validChoice(new Map([[f, a], [g, b]]))) uncovered.add(key(f, a, g, b));
      });
    }
  }));
  const rows: Map<number, number>[] = [];
  while (uncovered.size > 0) {
    const [f0, a0, g0, b0] = uncovered.values().next().value!.split(':').map(Number) as [number, number, number, number];
    let best: Map<number, number> | null = null;
    let bestGain = -1;
    for (let attempt = 0; attempt < 20; attempt++) {
      const row = new Map([[f0, a0], [g0, b0]]);
      const rest = shuffled(FACTORS.map((_, i) => i).filter((i) => i !== f0 && i !== g0), Math.floor(r() * 1e9));
      for (const f of rest) {
        let choice = -1;
        let gain = -1;
        FACTORS[f]!.settings.forEach((_, a) => {
          const trial = new Map(row).set(f, a);
          if (!validChoice(trial)) return;
          let n = 0;
          for (const [g, b] of row) if (uncovered.has(key(f, a, g, b))) n++;
          if (n > gain || (n === gain && r() < 0.5)) {
            gain = n;
            choice = a;
          }
        });
        row.set(f, choice);
      }
      let gain = 0;
      const entries = [...row];
      for (let i = 0; i < entries.length; i++) for (let j = i + 1; j < entries.length; j++) {
        if (uncovered.has(key(entries[i]![0], entries[i]![1], entries[j]![0], entries[j]![1]))) gain++;
      }
      if (gain > bestGain) {
        bestGain = gain;
        best = row;
      }
    }
    const entries = [...best!];
    for (let i = 0; i < entries.length; i++) for (let j = i + 1; j < entries.length; j++) {
      uncovered.delete(key(entries[i]![0], entries[i]![1], entries[j]![0], entries[j]![1]));
    }
    rows.push(best!);
  }
  return rows;
}

/** Every combination of the named settings, the others at their defaults. */
function fullProduct(names: string[], fixed: [string, string][] = []): Map<number, number>[] {
  let out: Map<number, number>[] = [new Map(fixed.map(([n, label]) => [F(n), FACTORS[F(n)]!.settings.findIndex((s) => s.label === label)]))];
  for (const n of names) {
    const f = F(n);
    out = out.flatMap((m) => FACTORS[f]!.settings.map((_, s) => new Map(m).set(f, s)));
  }
  return out.filter(validChoice);
}

// ---------------------------------------------------------------------------

describe('matching under every setting alone, every pair of settings, and every combination where rules interact', { timeout: 300_000 }, () => {
  it('the populations cover what they should', () => {
    const all = POPULATIONS.flatMap((p) => p.units);
    const hs = POPULATIONS.flatMap((p) => p.households);
    expect(new Set(all.map((u) => u.bedrooms))).toEqual(new Set([0, 1, 2, 3, 4, 5]));
    expect(new Set(all.map((u) => u.status))).toEqual(new Set(['available', 'paused', 'held', 'leased', 'withdrawn']));
    expect(new Set(all.map((u) => u.programFit))).toEqual(new Set(['direct_lease', 'rental_assistance_referral', 'undetermined']));
    expect(new Set(all.map((u) => u.rentApprovalGranted))).toEqual(new Set(['none', 'regional', 'headquarters']));
    expect(new Set(all.flatMap((u) => Object.values(u.accessibility).map((f) => `${f.present}:${f.evidence}`))).size).toBe(8);
    expect(new Set(hs.map((h) => h.householdSize))).toEqual(new Set([1, 2, 3, 4, 5, 6, 7, 8, 9]));
    expect(new Set(hs.map((h) => h.pets.join('+'))).size).toBe(7);
    expect(new Set(hs.map((h) => h.anchors.length))).toEqual(new Set([0, 1, 2, 3]));
    expect(new Set(hs.flatMap((h) => h.anchors.map((a) => a.kind)))).toEqual(new Set(ANCHOR_KINDS));
    expect(new Set(hs.flatMap((h) => h.requiredAccessibility))).toEqual(new Set(ACCESSIBILITY_FEATURES));
  });

  it('each setting alone, every value, on every population', () => {
    FACTORS.forEach((factor, f) => {
      factor.settings.forEach((setting, s) => {
        const choice = new Map([[f, s]]);
        // maxMinLeaseMonths unset needs assistanceMonths unset too (assertValidPolicy).
        if (!validChoice(new Map(choice).set(ASSISTANCE, 1))) choice.set(ASSISTANCE, 0);
        const c = caseFrom(`alone: ${factor.name}=${setting.label}`, choice);
        POPULATIONS.forEach((_, i) => checkRun(c, i));
      });
    });
  });

  it('every pair of settings, by a pairwise covering array, on every population', () => {
    const rows = pairwise(2026);
    // The array covers every valid pair of values.
    const covered = new Set<string>();
    for (const row of rows) {
      const e = [...row];
      for (let i = 0; i < e.length; i++) for (let j = 0; j < e.length; j++) if (e[i]![0] < e[j]![0]) covered.add(`${e[i]![0]}:${e[i]![1]}:${e[j]![0]}:${e[j]![1]}`);
    }
    let valid = 0;
    FACTORS.forEach((ff, f) => ff.settings.forEach((_, a) => {
      for (let g = f + 1; g < FACTORS.length; g++) {
        FACTORS[g]!.settings.forEach((__, b) => {
          if (!validChoice(new Map([[f, a], [g, b]]))) return;
          valid++;
          expect(covered.has(`${f}:${a}:${g}:${b}`), `pair not covered: ${describeChoice(new Map([[f, a], [g, b]]))}`).toBe(true);
        });
      }
    }));
    rows.forEach((row, n) => {
      const c = caseFrom(`pairwise row ${n + 1}: ${describeChoice(row)}`, row);
      POPULATIONS.forEach((_, i) => checkRun(c, i));
    });
    console.info(`pairwise: ${FACTORS.length} settings, ${valid} pairs of values, ${rows.length} policies`);
  });

  it('every combination of the accessibility settings: priority x keeping units free x evidence x travel', () => {
    const product = fullProduct(
      ['accessibleUnitPriority', 'unneededAccessibilityFeatureMeters', 'minAccessibilityEvidence', 'travel'],
      [['unneededAccessibilityFeatureSeconds', '150']],
    );
    expect(product).toHaveLength(4 * 4 * 4 * 3);
    for (const choice of product) {
      const c = caseFrom(`accessibility: ${describeChoice(choice)}`, choice);
      checkRun(c, 2);
      checkRun({ ...c, withDeclines: true }, 0);
    }
  });

  it('every combination of the day-counting settings: move-in x lease x assistance x calendar', () => {
    const product = fullProduct(['moveInWithinDays', 'maxMinLeaseMonths', 'assistanceMonths', 'calendar (run input)']);
    expect(product).toHaveLength(4 * 5 * 3 * 3 - 4 * 2 * 3);
    for (const choice of product) {
      const c = caseFrom(`days: ${describeChoice(choice)}`, choice);
      checkRun(c, 0);
      checkRun(c, 1);
    }
  });

  it('every combination of size and rent settings: persons per bedroom x studio x approval limits', () => {
    const product = fullProduct(['maxPersonsPerBedroom', 'studioMaxPersons', 'regionalApprovalAboveFmrBp', 'headquartersApprovalAboveFmrBp']);
    for (const choice of product) {
      const c = caseFrom(`size and rent: ${describeChoice(choice)}`, choice);
      POPULATIONS.forEach((_, i) => checkRun(c, i));
    }
  });

  it('every combination of where and what: commute perimeter x program fit x vacancy age x travel x school districts', () => {
    const product = fullProduct(['allowCommutePerimeter', 'eligibleProgramFits', 'vacancyMaxAgeHours', 'travel', 'checkSchoolDistricts']);
    for (const choice of product) {
      const c = caseFrom(`where and what: ${describeChoice(choice)}`, choice);
      checkRun({ ...c, withDeclines: true }, 1);
    }
    console.info(`matching sweep so far: ${totals.runs} checked runs, ${totals.pairs} household-unit pairs, ${totals.proposals} proposals checked`);
  });
});

// ---------------------------------------------------------------------------
// Full combinations of the rules that meet on one household and one unit

/** Compares the engine's verdict on one pair, alone and inside a run, with the oracle's. */
function checkPair(h: Household, u: Unit, p: MatchingPolicy, calendar: DisasterCalendar | undefined, at: string): void {
  const want = oracle(h, u, p, NOW, calendar);
  const got = evaluateEligibility(h, u, p, NOW, calendar);
  expect(new Set(got.checks.filter((c) => !c.passed).map((c) => c.code)), `${at}: failed checks`).toEqual(want.failed);
  expect(new Set(got.checks.map((c) => c.code)), `${at}: checks made`).toEqual(want.made);
  expect(got.eligible, at).toBe(want.failed.size === 0);
  const run = runMatch([h], [u], p, NOW, [], calendar).outcomes[0]!;
  if (want.failed.size === 0) {
    expect(new Set(got.flags.map((f) => f.code)), `${at}: flags`).toEqual(want.flags);
    expect(run.outcome, at).toBe('proposed');
    expect(new Set(run.flags.map((f) => f.code)), `${at}: flags in a run`).toEqual(want.flags);
  } else {
    expect(run.outcome, at).toBe('no_eligible_unit');
    expect(new Set(Object.keys(run.rejections)), `${at}: rejections`).toEqual(want.failed);
  }
  // Every failed check says why in words a caseworker can read.
  for (const c of got.checks) if (!c.passed) expect(c.detail.length, `${at}: ${c.code} has no words`).toBeGreaterThan(10);
}

const baseHousehold = (o: Partial<Household> = {}): Household => ({
  caseId: 'SYN-2026-000001', disasterId: D, householdSize: 2, requiredAccessibility: [], pets: [], anchors: [], priorityTier: 1, registeredAt: new Date('2026-11-01T00:00:00Z'), ...o,
});
const baseUnit = (o: Partial<Unit> = {}): Unit => ({
  id: 'unit-000001', disasterId: D, location: CENTER, bedrooms: 2, monthlyRentCents: FMR, fmrCents: FMR, petsAllowed: [], accessibility: {},
  programFit: 'direct_lease', status: 'available', rentApprovalGranted: 'none', lastConfirmedAt: new Date(NOW.getTime() - 6 * HOUR),
  utilitiesIncluded: ['electricity', 'gas', 'water', 'sewer', 'trash'], availableFrom: null, minLeaseMonths: null,
  insideDeclaredArea: true, insideCommutePerimeter: true, ...o,
});

/** Unknown, reported absent, and present at each evidence level. */
const FEATURE_STATES: readonly (AccessibilityFinding | undefined)[] = [undefined, { present: false, evidence: 'inspected' }, ...EVIDENCE_LEVELS.map((e) => ({ present: true, evidence: e }))];

function subsets<T>(xs: readonly T[]): T[][] {
  return xs.reduce<T[][]>((acc, x) => acc.flatMap((s) => [s, [...s, x]]), [[]]);
}

describe('every combination of the rules that meet on one household and one unit', { timeout: 300_000 }, () => {
  let pairs = 0;
  const check = (h: Household, u: Unit, p: MatchingPolicy, cal: DisasterCalendar | undefined, at: string) => {
    checkPair(h, u, p, cal, at);
    pairs++;
  };

  it('accessibility needs x unit features x evidence level x the policy\'s minimum, on three features in full', () => {
    const three: AccessibilityFeature[] = ['ramp', 'roll_in_shower', 'grab_bars'];
    for (const min of EVIDENCE_LEVELS) {
      const p = { ...DEFAULT_POLICY, minAccessibilityEvidence: min };
      for (const needs of subsets(three)) {
        for (const a of FEATURE_STATES) for (const b of FEATURE_STATES) for (const c of FEATURE_STATES) {
          const accessibility: Partial<Record<AccessibilityFeature, AccessibilityFinding>> = {};
          if (a) accessibility.ramp = a;
          if (b) accessibility.roll_in_shower = b;
          if (c) accessibility.grab_bars = c;
          check(baseHousehold({ requiredAccessibility: needs }), baseUnit({ accessibility }), p, DENVER, `needs ${needs.join('+')} unit ${JSON.stringify(accessibility)} min ${min}`);
        }
      }
    }
  });

  it('every one of the nine features, needed or not, in every state, at every minimum', () => {
    for (const min of EVIDENCE_LEVELS) for (const f of ACCESSIBILITY_FEATURES) for (const needed of [false, true]) for (const state of FEATURE_STATES) {
      const accessibility: Partial<Record<AccessibilityFeature, AccessibilityFinding>> = state ? { [f]: state } : {};
      check(baseHousehold({ requiredAccessibility: needed ? [f] : [] }), baseUnit({ accessibility }), { ...DEFAULT_POLICY, minAccessibilityEvidence: min }, DENVER, `${f} needed=${needed} ${JSON.stringify(state)} min ${min}`);
    }
  });

  it('all 512 sets of needs against units with varied records, at every minimum', () => {
    const r = rng(4242);
    const units = Array.from({ length: 4 }, (_, i) => {
      const accessibility: Partial<Record<AccessibilityFeature, AccessibilityFinding>> = {};
      for (const f of ACCESSIBILITY_FEATURES) {
        const s = i === 3 ? { present: true, evidence: 'inspected' as const } : pick(r, FEATURE_STATES);
        if (s) accessibility[f] = s;
      }
      return baseUnit({ accessibility });
    });
    for (const min of EVIDENCE_LEVELS) for (const needs of subsets(ACCESSIBILITY_FEATURES)) for (const u of units) {
      check(baseHousehold({ requiredAccessibility: needs }), u, { ...DEFAULT_POLICY, minAccessibilityEvidence: min }, DENVER, `needs ${needs.join('+')} unit ${JSON.stringify(u.accessibility)} min ${min}`);
    }
  });

  it('household pets x pets the unit allows', () => {
    const households: PetType[][] = [...subsets<PetType>(['dog', 'cat', 'other']), ['dog', 'dog'], ['cat', 'cat', 'other']];
    for (const pets of households) for (const allowed of subsets<PetType>(['dog', 'cat', 'other'])) {
      check(baseHousehold({ pets }), baseUnit({ petsAllowed: allowed }), DEFAULT_POLICY, DENVER, `pets ${pets.join('+')} allowed ${allowed.join('+')}`);
    }
  });

  it('household size x bedrooms x persons per bedroom x studio rule', () => {
    for (let per = 1; per <= 4; per++) for (let studio = 0; studio <= per; studio++) {
      const p = { ...DEFAULT_POLICY, maxPersonsPerBedroom: per, studioMaxPersons: studio };
      for (let size = 1; size <= 12; size++) for (let bedrooms = 0; bedrooms <= 6; bedrooms++) {
        check(baseHousehold({ householdSize: size }), baseUnit({ bedrooms }), p, DENVER, `size ${size} bedrooms ${bedrooms} per ${per} studio ${studio}`);
      }
    }
  });

  it('rent x Fair Market Rent x approval limits x approval on file x utilities', () => {
    const rents = [1, 75_000, 149_999, 150_000, 150_001, 150_015, 179_999, 180_000, 180_015, 225_000, 299_999, 300_000, 300_001, 300_015, 450_000, 450_015, 10_000_000];
    const limits: [number, number][] = [[10_000, 10_000], [10_000, 20_000], [12_000, 20_000], [12_000, 30_000], [20_000, 20_000], [1, 1]];
    for (const fmr of [150_000, 99_999]) for (const rent of rents) for (const [regional, hq] of limits) for (const approval of ['none', 'regional', 'headquarters'] as const) {
      for (const utilities of UTILITY_SETS) {
        const p = { ...DEFAULT_POLICY, regionalApprovalAboveFmrBp: regional, headquartersApprovalAboveFmrBp: hq };
        check(baseHousehold(), baseUnit({ monthlyRentCents: rent, fmrCents: fmr, rentApprovalGranted: approval, utilitiesIncluded: utilities }), p, DENVER,
          `rent ${rent} fmr ${fmr} limits ${regional}/${hq} approval ${approval} utilities ${JSON.stringify(utilities)}`);
      }
    }
  });

  it('available-from x move-in window x minimum lease x lease limit x assistance x calendar', () => {
    const froms = [null, plusDays(TODAY_DENVER, -30), TODAY_DENVER, TODAY_UTC, plusDays(TODAY_UTC, 1), plusDays(TODAY_DENVER, 14), plusDays(TODAY_UTC, 14), plusDays(TODAY_UTC, 15), plusDays(TODAY_UTC, 366)];
    const leases = [null, 1, 2, 6, 12, 18, 19, 24, 120];
    for (const [name, cal] of Object.entries(CALENDARS)) {
      for (const days of [undefined, 0, 1, 14, 365]) for (const most of [undefined, 1, 12, 18, 120]) for (const assistance of [undefined, 1, 13, 18, 120]) {
        if (assistance !== undefined && most === undefined) continue;
        const p: MatchingPolicy = { ...DEFAULT_POLICY };
        delete p.moveInWithinDays;
        delete p.maxMinLeaseMonths;
        delete p.assistanceMonths;
        if (days !== undefined) p.moveInWithinDays = days;
        if (most !== undefined) p.maxMinLeaseMonths = most;
        if (assistance !== undefined) p.assistanceMonths = assistance;
        for (const from of froms) for (const lease of leases) {
          check(baseHousehold(), baseUnit({ availableFrom: from, minLeaseMonths: lease }), p, cal, `calendar ${name} from ${from} lease ${lease} window ${days} most ${most} assistance ${assistance}`);
        }
      }
    }
  });

  it('vacancy age x vacancy limit, status x program fit x the fits a policy matches, location x commute rule', () => {
    for (const limit of [0.5, 24, 72, 1000]) for (const ago of [null, -1 / 3600, 0, 0.5, 0.5 + 1 / 3600, 24, 24 + 1 / 3600, 72, 72 + 1 / 3600, 2000]) {
      const lastConfirmedAt = ago === null ? null : new Date(NOW.getTime() - Math.round(ago * HOUR));
      check(baseHousehold(), baseUnit({ lastConfirmedAt }), { ...DEFAULT_POLICY, vacancyMaxAgeHours: limit }, DENVER, `confirmed ${ago} h ago, limit ${limit}`);
    }
    const fitSets: ProgramFit[][] = [['direct_lease'], ['rental_assistance_referral'], ['direct_lease', 'rental_assistance_referral']];
    for (const status of ['available', 'paused', 'held', 'leased', 'withdrawn'] as const) for (const fit of ['direct_lease', 'rental_assistance_referral', 'undetermined'] as const) for (const fits of fitSets) {
      check(baseHousehold(), baseUnit({ status, programFit: fit }), { ...DEFAULT_POLICY, eligibleProgramFits: fits }, DENVER, `status ${status} fit ${fit} matching ${fits.join('+')}`);
    }
    for (const [inside, commute] of [[true, true], [true, false], [false, true], [false, false]] as const) for (const allow of [true, false]) {
      for (const disaster of [D, OTHER]) {
        check(baseHousehold(), baseUnit({ insideDeclaredArea: inside, insideCommutePerimeter: commute, disasterId: disaster }), { ...DEFAULT_POLICY, allowCommutePerimeter: allow }, DENVER,
          `inside ${inside} commute ${commute} allowed ${allow} disaster ${disaster}`);
      }
    }
    console.info(`single-pair combinations checked: ${pairs}`);
  });
});

describe('policies stored before a setting existed', () => {
  it('may lack any setting documented as possibly missing, and still run', () => {
    const optional = ['accessibleUnitPriority', 'unneededAccessibilityFeatureMeters', 'travel', 'unneededAccessibilityFeatureSeconds', 'moveInWithinDays', 'assistanceMonths', 'checkSchoolDistricts'] as const;
    for (const key of optional) {
      const old: MatchingPolicy = { ...DEFAULT_POLICY };
      delete old[key];
      expect(() => runMatch(POPULATIONS[0]!.households, POPULATIONS[0]!.units, old, NOW), key).not.toThrow();
    }
    const noLease: MatchingPolicy = { ...DEFAULT_POLICY };
    delete noLease.maxMinLeaseMonths;
    delete noLease.assistanceMonths;
    expect(() => runMatch(POPULATIONS[0]!.households, POPULATIONS[0]!.units, noLease, NOW)).not.toThrow();
  });

  // FINDING (low). src/matching/eligibility.ts reads a policy without studioMaxPersons ("A run stored before
  // this setting existed has a policy without it. Such a run never offered a studio.") but assertValidPolicy
  // refuses one, so runMatch cannot reproduce such a run and placeHold, which validates the newest run's
  // policy, failed on it with a plain error instead of a refusal. Fixed: the setting may be missing, like the others.
  it('may lack studioMaxPersons, as eligibility.ts says a stored run does', () => {
    const { studioMaxPersons: _dropped, ...old } = DEFAULT_POLICY;
    const run = runMatch([baseHousehold({ householdSize: 1 })], [baseUnit({ bedrooms: 0 })], old as MatchingPolicy, NOW);
    expect(run.outcomes[0]!.rejections).toEqual({ bedrooms: 1 });
  });
});
