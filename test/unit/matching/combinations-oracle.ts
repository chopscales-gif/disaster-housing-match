import type { DisasterCalendar } from '../../../src/domain/calendar.js';
import type { MatchingPolicy } from '../../../src/domain/policy.js';
import type { AccessibilityFeature, EvidenceLevel, GeoPoint, Household, RentApproval, Unit } from '../../../src/domain/types.js';
import type { DeclinedPair } from '../../../src/matching/engine.js';
import type { SchoolDistricts } from '../../../src/matching/schools.js';
import type { DriveTimes } from '../../../src/matching/travel.js';

/**
 * An oracle for the matching engine, written from the rules as documented
 * (src/domain/policy.ts, src/domain/types.ts, docs/ASSUMPTIONS.md, the
 * comments of src/matching) and not from the engine's code: nothing here calls
 * the engine or its eligibility function. The combination tests compare the
 * engine with it (combinations.test.ts).
 *
 * Deliberately plain: brute-force where the engine is clever, so that the two
 * cannot share a mistake.
 */

const EVIDENCE: readonly EvidenceLevel[] = ['unverified', 'prescreened', 'landlord_attested', 'inspected'];
const APPROVAL: readonly RentApproval[] = ['none', 'regional', 'headquarters'];
const FEATURES: readonly AccessibilityFeature[] = [
  'zero_step_entry', 'ramp', 'ground_floor_or_elevator', 'single_story', 'door_32in_clear',
  'roll_in_shower', 'grab_bars', 'accessible_kitchen', 'accessible_bathroom',
];
/** Fair Market Rent counts these; telephone and, by our reading, internet are left out (docs/ASSUMPTIONS.md). */
const FMR_COUNTS = ['electricity', 'gas', 'water', 'sewer', 'trash'] as const;

/** A small seeded random number generator (mulberry32), so every sweep is the same every time. */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

export const pick = <T>(r: () => number, xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!;

// ---------------------------------------------------------------------------
// Days

const zoneFormats = new Map<string, Intl.DateTimeFormat>();

/** YYYY-MM-DD in a zone, by the platform's own calendar. */
export function dayIn(now: Date, zone: string | null): string {
  if (zone === null) return now.toISOString().slice(0, 10);
  let format = zoneFormats.get(zone);
  if (!format) {
    // en-CA writes dates as YYYY-MM-DD.
    format = new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' });
    zoneFormats.set(zone, format);
  }
  return format.format(now);
}

export function plusDays(day: string, n: number): string {
  const t = Date.parse(`${day}T00:00:00Z`) + n * 86_400_000;
  return new Date(t).toISOString().slice(0, 10);
}

/** The same day of the month n months later, or the last day of that month if it is shorter. */
export function plusMonths(day: string, n: number): string {
  let y = Number(day.slice(0, 4));
  let m = Number(day.slice(5, 7)) + n;
  const d = Number(day.slice(8, 10));
  y += Math.floor((m - 1) / 12);
  m = ((m - 1) % 12) + 1;
  const daysInMonth = [31, (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0 ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][m - 1]!;
  return `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(Math.min(d, daysInMonth)).padStart(2, '0')}`;
}

// ---------------------------------------------------------------------------
// The rules for one household and one unit

export interface OracleVerdict {
  /** The checks that fail, by code. */
  failed: Set<string>;
  /** The checks that are made at all, by code. */
  made: Set<string>;
  /** Flags a proposal of this pair carries, before the engine's own (school districts, waiting households). */
  flags: Set<string>;
}

export function oracle(h: Household, u: Unit, p: MatchingPolicy, now: Date, calendar?: DisasterCalendar): OracleVerdict {
  const failed = new Set<string>();
  const made = new Set<string>(['same_disaster', 'unit_available', 'program_fit', 'vacancy_confirmed', 'location', 'bedrooms', 'accessibility', 'pets', 'rent']);
  const flags = new Set<string>();

  if (h.disasterId !== u.disasterId) failed.add('same_disaster');
  if (u.status !== 'available') failed.add('unit_available');
  if (!p.eligibleProgramFits.includes(u.programFit)) failed.add('program_fit');

  // Vacancy: confirmed, not in the future, not older than the limit.
  if (u.lastConfirmedAt === null) failed.add('vacancy_confirmed');
  else {
    const ageMs = now.getTime() - u.lastConfirmedAt.getTime();
    if (ageMs < 0 || ageMs > p.vacancyMaxAgeHours * 3_600_000) failed.add('vacancy_confirmed');
  }

  // Location: the declared area, or the commute perimeter where the policy allows it.
  if (!(u.insideDeclaredArea || (p.allowCommutePerimeter && u.insideCommutePerimeter))) failed.add('location');

  // Bedrooms: ceil(size / persons per bedroom); a studio houses up to studioMaxPersons.
  if (u.bedrooms === 0) {
    if (h.householdSize > p.studioMaxPersons) failed.add('bedrooms');
    else flags.add('studio_unit');
  } else if (u.bedrooms * p.maxPersonsPerBedroom < h.householdSize) failed.add('bedrooms');

  // Accessibility: every feature asked for is reported present on evidence at least the policy's minimum. Unknown is unmet.
  const minimum = EVIDENCE.indexOf(p.minAccessibilityEvidence);
  let weakest = EVIDENCE.length;
  for (const f of h.requiredAccessibility) {
    const found = u.accessibility[f];
    if (!found || !found.present || EVIDENCE.indexOf(found.evidence) < minimum) failed.add('accessibility');
    else weakest = Math.min(weakest, EVIDENCE.indexOf(found.evidence));
  }
  if (!failed.has('accessibility') && weakest < EVIDENCE.indexOf('inspected')) flags.add('accessibility_inspection_required');

  // Pets: every kind the household has must be allowed.
  if (h.pets.some((pet) => !u.petsAllowed.includes(pet))) failed.add('pets');

  // Rent: share of FMR in basis points, rounded up. Above the headquarters limit needs headquarters approval;
  // above the regional limit and below that, it passes, flagged unless regional approval is on file.
  const shareBp = (BigInt(u.monthlyRentCents) * 10_000n + BigInt(u.fmrCents) - 1n) / BigInt(u.fmrCents);
  const granted = APPROVAL.indexOf(u.rentApprovalGranted);
  if (shareBp > BigInt(p.headquartersApprovalAboveFmrBp)) {
    if (granted < APPROVAL.indexOf('headquarters')) failed.add('rent');
  } else if (shareBp > BigInt(p.regionalApprovalAboveFmrBp) && granted < APPROVAL.indexOf('regional')) {
    flags.add('rent_requires_regional_approval');
  }

  // Utilities: flagged unless the rent is known to cover every utility FMR counts.
  if (u.utilitiesIncluded === null || FMR_COUNTS.some((x) => !u.utilitiesIncluded!.includes(x))) flags.add('rent_may_exclude_utilities');

  // The day of the run: in the disaster's zone, or UTC without one.
  const today = dayIn(now, calendar?.timeZone ?? null);
  if (p.moveInWithinDays !== undefined) {
    made.add('move_in_date');
    if (u.availableFrom !== null && u.availableFrom > today) {
      if (u.availableFrom > plusDays(today, p.moveInWithinDays)) failed.add('move_in_date');
      else flags.add('move_in_date_ahead');
    }
  }
  if (p.maxMinLeaseMonths !== undefined) {
    made.add('lease_term');
    if (u.minLeaseMonths !== null) {
      if (u.minLeaseMonths > p.maxMinLeaseMonths) failed.add('lease_term');
      else {
        if (u.minLeaseMonths > 1) flags.add('minimum_lease_stated');
        if (p.assistanceMonths !== undefined) {
          const declared = calendar?.declaredOn ?? null;
          if (declared === null || plusMonths(today, u.minLeaseMonths) > plusMonths(declared, p.assistanceMonths)) flags.add('minimum_lease_past_assistance');
        }
      }
    }
  }
  return { failed, made, flags };
}

// ---------------------------------------------------------------------------
// Distance

function haversine(a: GeoPoint, b: GeoPoint): number {
  const rad = (x: number) => (x * Math.PI) / 180;
  const h = Math.sin(rad(b.lat - a.lat) / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(rad(b.lon - a.lon) / 2) ** 2;
  return 2 * 6_371_008.8 * Math.asin(Math.min(1, Math.sqrt(h)));
}

export const driveKeyOf = (caseId: string, anchor: number, unitId: string) => `${caseId}#${anchor}>${unitId}`;
export const schoolKeyOf = (caseId: string, anchor: number) => `${caseId}#${anchor}`;

/** Weighted average distance in whole meters and, in a drive-time run, seconds (null: no route from a weighted key place). */
export function oracleCost(h: Household, u: Unit, p: MatchingPolicy, drive?: DriveTimes): { meters: number; seconds: number | null } {
  let sum = 0;
  let sumSeconds = 0;
  let weights = 0;
  let unreachable = false;
  h.anchors.forEach((a, i) => {
    const w = p.anchorWeights[a.kind];
    sum += Math.round(haversine(a.location, u.location)) * w;
    weights += w;
    if (w > 0) {
      const s = drive?.seconds[driveKeyOf(h.caseId, i, u.id)];
      if (s === null || s === undefined) unreachable = true;
      else sumSeconds += s * w;
    }
  });
  const meters = weights > 0 ? Math.round(sum / weights) : 0;
  const seconds = unreachable ? null : weights > 0 ? Math.round(sumSeconds / weights) : 0;
  return { meters, seconds };
}

/** Features a unit has, on evidence the policy accepts, that the household did not ask for. */
export function unneededFeatures(h: Household, u: Unit, p: MatchingPolicy): number {
  const minimum = EVIDENCE.indexOf(p.minAccessibilityEvidence);
  return FEATURES.filter((f) => {
    const found = u.accessibility[f];
    return found !== undefined && found.present && EVIDENCE.indexOf(found.evidence) >= minimum && !h.requiredAccessibility.includes(f);
  }).length;
}

// ---------------------------------------------------------------------------
// Who goes first

/** The documented order: (requirements first, if ahead_of_tier), tier, (requirements first, if within_tier), registration, case ID. */
export function priorityOrder(households: readonly Household[], p: MatchingPolicy): Household[] {
  const mode = p.accessibleUnitPriority ?? 'none';
  const key = (h: Household): (number | string)[] => {
    const needs = h.requiredAccessibility.length > 0 ? 0 : 1;
    return [mode === 'ahead_of_tier' ? needs : 0, h.priorityTier, mode === 'within_tier' ? needs : 0, h.registeredAt.getTime(), h.caseId];
  };
  return [...households].sort((a, b) => {
    const ka = key(a);
    const kb = key(b);
    for (let i = 0; i < ka.length; i++) {
      if (ka[i]! < kb[i]!) return -1;
      if (ka[i]! > kb[i]!) return 1;
    }
    return 0;
  });
}

// ---------------------------------------------------------------------------
// Who is placed, and where

/** One augmenting-path search, written plainly. */
function augment(r: number, allowed: readonly number[][], rowOfCol: Int32Array, colOfRow: Int32Array, seen: Uint8Array): boolean {
  for (const c of allowed[r]!) {
    if (seen[c]) continue;
    seen[c] = 1;
    if (rowOfCol[c] === -1 || augment(rowOfCol[c]!, allowed, rowOfCol, colOfRow, seen)) {
      rowOfCol[c] = r;
      colOfRow[r] = c;
      return true;
    }
  }
  return false;
}

/**
 * The set of rows placed under strict priority: rows taken in order, each kept
 * when it and every row kept before it can be placed together. Returns that
 * set and, separately, the size of a maximum matching found in reverse order
 * (which must be the same size: the kept set is a basis of a matroid).
 */
export function prioritySet(rows: number, cols: number, allowed: readonly number[][]): { placed: boolean[]; maximum: number } {
  const placed = new Array<boolean>(rows).fill(false);
  const rowOfCol = new Int32Array(cols).fill(-1);
  const colOfRow = new Int32Array(rows).fill(-1);
  for (let r = 0; r < rows; r++) {
    // Try on copies, so a failed search leaves the matching as it was.
    const rc = rowOfCol.slice();
    const cr = colOfRow.slice();
    if (augment(r, allowed, rc, cr, new Uint8Array(cols))) {
      rowOfCol.set(rc);
      colOfRow.set(cr);
      placed[r] = true;
    }
  }
  const rc = new Int32Array(cols).fill(-1);
  const cr = new Int32Array(rows).fill(-1);
  let maximum = 0;
  for (let r = rows - 1; r >= 0; r--) if (augment(r, allowed, rc, cr, new Uint8Array(cols))) maximum++;
  return { placed, maximum };
}

/**
 * The lowest total cost of any way of placing exactly `rowsToPlace`, by
 * successive shortest paths with Bellman-Ford: slow, simple, and unlike the
 * engine's Hungarian method.
 */
export function minimumTotalCost(rowsToPlace: readonly number[], cols: number, cost: (r: number, c: number) => number | null): number {
  const n = rowsToPlace.length;
  // Nodes: 0 source, 1..n rows, n+1..n+cols columns, n+cols+1 sink.
  const sink = n + cols + 1;
  interface Edge { to: number; cap: number; cost: number; rev: number }
  const graph: Edge[][] = Array.from({ length: sink + 1 }, () => []);
  const add = (a: number, b: number, w: number) => {
    graph[a]!.push({ to: b, cap: 1, cost: w, rev: graph[b]!.length });
    graph[b]!.push({ to: a, cap: 0, cost: -w, rev: graph[a]!.length - 1 });
  };
  rowsToPlace.forEach((r, i) => {
    add(0, i + 1, 0);
    for (let c = 0; c < cols; c++) {
      const w = cost(r, c);
      if (w !== null) add(i + 1, n + 1 + c, w);
    }
  });
  for (let c = 0; c < cols; c++) add(n + 1 + c, sink, 0);
  let total = 0;
  for (let k = 0; k < n; k++) {
    const dist = new Array<number>(sink + 1).fill(Infinity);
    const prev = new Array<[number, number] | null>(sink + 1).fill(null);
    dist[0] = 0;
    for (let round = 0; round <= sink; round++) {
      let changed = false;
      for (let a = 0; a <= sink; a++) {
        if (dist[a] === Infinity) continue;
        graph[a]!.forEach((e, i) => {
          if (e.cap > 0 && dist[a]! + e.cost < dist[e.to]!) {
            dist[e.to] = dist[a]! + e.cost;
            prev[e.to] = [a, i];
            changed = true;
          }
        });
      }
      if (!changed) break;
    }
    if (dist[sink] === Infinity) throw new Error('oracle: the rows to place cannot all be placed');
    total += dist[sink]!;
    for (let v = sink; v !== 0;) {
      const [a, i] = prev[v]!;
      const e = graph[a]![i]!;
      e.cap -= 1;
      graph[e.to]![e.rev]!.cap += 1;
      v = a;
    }
  }
  return total;
}

// ---------------------------------------------------------------------------
// School districts

export function oracleSchoolFlags(h: Household, u: Unit, d: SchoolDistricts): string[] {
  const atUnit = d.units[u.id] ?? [];
  let other = false;
  let unknown = false;
  h.anchors.forEach((a, i) => {
    if (a.kind !== 'school') return;
    const atSchool = d.schools[schoolKeyOf(h.caseId, i)] ?? [];
    if (atSchool.length === 0 || atUnit.length === 0) unknown = true;
    else if (atSchool.some((s) => !atUnit.some((x) => x.kind === s.kind && x.geoid === s.geoid))) other = true;
  });
  return [...(other ? ['school_in_other_district'] : []), ...(unknown ? ['school_district_not_known'] : [])];
}

/** The pairs not to propose: declined wins over unanswered, and a pair listed without a reason is declined. */
export function declinedMap(declined: readonly DeclinedPair[]): Map<string, 'not_declined' | 'not_left_unanswered'> {
  const m = new Map<string, 'not_declined' | 'not_left_unanswered'>();
  for (const d of declined) {
    const key = `${d.caseId}\u0000${d.unitId}`;
    const code = (d.why ?? 'declined') === 'declined' ? 'not_declined' : 'not_left_unanswered';
    if (m.get(key) !== 'not_declined') m.set(key, code);
  }
  return m;
}
