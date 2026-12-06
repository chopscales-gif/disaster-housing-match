import { assertValidCalendar, type DisasterCalendar } from '../domain/calendar.js';
import type { DriveTimes } from './travel.js';
import { assertValidPolicy, type AccessibleUnitPriority, type MatchingPolicy } from '../domain/policy.js';
import type { Household, Unit } from '../domain/types.js';
import { assign, FORBIDDEN } from './assignment.js';
import { evaluateEligibility, unitEligibility, unneededAccessibility, type Check, type CheckCode, type Eligibility, type Flag, type UnitEligibility } from './eligibility.js';
import { proximity, type Proximity } from './ranking.js';
import { schoolDistrictFlags, type SchoolDistricts } from './schools.js';

export type Outcome =
  /** A unit is proposed for FEMA staff to review. Staff make the selection. */
  | 'proposed'
  /** At least one unit suits the household, but households ahead of it took them. */
  | 'waiting_scarcity'
  /** No unit in the inventory meets every requirement. */
  | 'no_eligible_unit';

export interface HouseholdOutcome {
  caseId: string;
  outcome: Outcome;
  unitId: string | null;
  /** How many units met every requirement for this household. */
  eligibleUnitCount: number;
  /** For each requirement, how many units failed it. A unit can fail several. */
  /** Units failing each requirement. no_route: in a drive-time run, no road route from a key place the household depends on. */
  rejections: Partial<Record<CheckCode | 'no_route', number>>;
  /** Present only when a unit is proposed. */
  checks: Check[] | null;
  flags: Flag[];
  proximity: Proximity | null;
  /** One plain-language sentence a caseworker can read out. */
  summary: string;
}

export interface MatchRun {
  policyVersion: string;
  /** The clock the run used, ISO 8601. Re-running with the same inputs and clock gives the same result. */
  clock: string;
  unitsConsidered: number;
  outcomes: HouseholdOutcome[];
}

export interface RankedUnit {
  unitId: string;
  checks: Check[];
  flags: Flag[];
  proximity: Proximity;
}

/**
 * A pair that is not to be proposed: the unit was offered to this household
 * before and the offer was declined, or it was held for the household often
 * enough with nobody answering. A person can take either back (src/placement).
 */
export interface DeclinedPair {
  caseId: string;
  unitId: string;
  /** Left out by callers that only know of declines. */
  why?: 'declined' | 'unanswered';
}

function pairKey(caseId: string, unitId: string): string {
  return JSON.stringify([caseId, unitId]);
}

/** Eligibility, with one more failed check when the pair is not to be proposed. `unitPart` is the unit's own checks, worked out once per run. */
function evaluatePair(
  household: Household, unit: Unit, policy: MatchingPolicy, now: Date, declined: ReadonlyMap<string, 'declined' | 'unanswered'>, calendar: DisasterCalendar | undefined,
  unitPart: UnitEligibility,
  explain = true,
): Eligibility {
  const result = evaluateEligibility(household, unit, policy, now, calendar, unitPart, explain);
  const why = declined.size === 0 ? undefined : declined.get(pairKey(household.caseId, unit.id));
  if (!why) return result;
  return {
    eligible: false,
    checks: [...result.checks, why === 'declined'
      ? { code: 'not_declined', passed: false, detail: 'This unit was offered to this household before and the offer was declined.' }
      : { code: 'not_left_unanswered', passed: false, detail: 'This unit was held for this household before, as often as the settings allow, and each hold ran out with nobody answering.' }],
    flags: result.flags,
  };
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * FEMA's tier first, then earliest registration, then case ID so ties never
 * depend on input order. Households with accessibility requirements come
 * before others of their tier, or before every tier, when the policy says so
 * (AccessibleUnitPriority in src/domain/policy.ts).
 */
export function comparePriority(a: Household, b: Household, accessible: AccessibleUnitPriority = 'none'): number {
  const needsFirst = (a.requiredAccessibility.length > 0 ? 0 : 1) - (b.requiredAccessibility.length > 0 ? 0 : 1);
  return (
    (accessible === 'ahead_of_tier' ? needsFirst : 0) ||
    a.priorityTier - b.priorityTier ||
    (accessible === 'within_tier' ? needsFirst : 0) ||
    a.registeredAt.getTime() - b.registeredAt.getTime() ||
    compareText(a.caseId, b.caseId)
  );
}

function validateInputs(households: readonly Household[], units: readonly Unit[]): void {
  const caseIds = new Set<string>();
  for (const h of households) {
    if (caseIds.has(h.caseId)) throw new Error(`duplicate household case ID: ${h.caseId}`);
    caseIds.add(h.caseId);
    if (!Number.isInteger(h.householdSize) || h.householdSize < 1) {
      throw new Error(`household ${h.caseId}: householdSize must be a positive integer`);
    }
    if (!Number.isInteger(h.priorityTier)) throw new Error(`household ${h.caseId}: priorityTier must be an integer`);
    if (Number.isNaN(h.registeredAt.getTime())) throw new Error(`household ${h.caseId}: registeredAt is not a valid date`);
  }
  const unitIds = new Set<string>();
  for (const u of units) {
    if (unitIds.has(u.id)) throw new Error(`duplicate unit ID: ${u.id}`);
    unitIds.add(u.id);
    if (!Number.isInteger(u.bedrooms) || u.bedrooms < 0) throw new Error(`unit ${u.id}: bedrooms must be a whole number`);
    if (!Number.isInteger(u.monthlyRentCents) || u.monthlyRentCents <= 0) {
      throw new Error(`unit ${u.id}: monthlyRentCents must be a positive integer`);
    }
    if (!Number.isInteger(u.fmrCents) || u.fmrCents <= 0) throw new Error(`unit ${u.id}: fmrCents must be a positive integer`);
  }
}

/**
 * Proposes at most one unit per household across everyone waiting. This is a
 * recommendation for FEMA staff, who keep sole discretion to select occupants.
 *
 * Accessible units (IAPPG v1.1 Amended p. 127; docs/ASSUMPTIONS.md). Who is
 * placed follows the policy's order of priority. Where each is placed is the
 * arrangement with the least total distance, counting every accessibility
 * feature a household did not ask for as added distance, so that such units
 * are left free when another unit is near enough. When a household with no
 * requirements is still proposed a unit that a waiting household with
 * requirements could use, the proposal is flagged for a person to decide.
 *
 * `declined` lists the pairs not to propose. A pair naming a household or unit
 * that is not in this run is ignored.
 *
 * `calendar` is the disaster's time zone and declaration day, read by the
 * checks that count days (evaluateEligibility). A run stored without one is
 * reproduced without one.
 *
 * `drive` and `schools` are the drive times and school districts a policy
 * that measures drive time, or checks school districts, needs: looked up
 * before the run for the pairs that qualify (pairsNeedingTimes) and kept
 * with it.
 */
export function runMatch(
  households: readonly Household[],
  units: readonly Unit[],
  policy: MatchingPolicy,
  now: Date,
  declined: readonly DeclinedPair[] = [],
  calendar?: DisasterCalendar,
  drive?: DriveTimes,
  schools?: SchoolDistricts,
): MatchRun {
  assertValidPolicy(policy);
  if (calendar) assertValidCalendar(calendar);
  validateInputs(households, units);
  const driving = policy.travel === 'drive_time';
  if (driving && !drive) throw new Error('a drive-time policy needs drive times (src/routing)');
  if (policy.checkSchoolDistricts && !schools) throw new Error('a policy that checks school districts needs the districts (src/schools)');
  // A pair listed both ways is reported as declined, the stronger of the two.
  const declinedKeys = new Map<string, 'declined' | 'unanswered'>();
  for (const d of declined) {
    const key = pairKey(d.caseId, d.unitId);
    if (declinedKeys.get(key) !== 'declined') declinedKeys.set(key, d.why ?? 'declined');
  }

  const accessiblePriority = policy.accessibleUnitPriority ?? 'none';
  const featureCost = driving ? (policy.unneededAccessibilityFeatureSeconds ?? 0) : (policy.unneededAccessibilityFeatureMeters ?? 0);
  const rows = [...households].sort((a, b) => comparePriority(a, b, accessiblePriority));
  const cols = [...units].sort((a, b) => compareText(a.id, b.id));
  const unitParts = cols.map((unit) => unitEligibility(unit, policy, now, calendar));
  const costs = new Int32Array(rows.length * cols.length).fill(FORBIDDEN);
  const eligibleCounts = new Int32Array(rows.length);
  const rejections: Partial<Record<CheckCode | 'no_route', number>>[] = rows.map(() => ({}));

  rows.forEach((household, r) => {
    cols.forEach((unit, c) => {
      // Counted without the words; the unit proposed is explained in full below.
      const result = evaluatePair(household, unit, policy, now, declinedKeys, calendar, unitParts[c]!, false);
      const near = result.eligible ? proximity(household, unit, policy, drive) : null;
      if (near && driving && near.costSeconds === null) {
        const tally = rejections[r]!;
        tally.no_route = (tally.no_route ?? 0) + 1;
      } else if (near) {
        costs[r * cols.length + c] =
          (driving ? near.costSeconds! : near.costMeters) +
          (featureCost > 0 ? featureCost * unneededAccessibility(household, unit, policy).length : 0);
        eligibleCounts[r]!++;
      } else {
        const tally = rejections[r]!;
        for (const check of result.checks) {
          if (!check.passed) tally[check.code] = (tally[check.code] ?? 0) + 1;
        }
      }
    });
  });

  const columnOfRow = assign({ rows: rows.length, cols: cols.length, costs });

  // For each unit proposed to a household with no accessibility requirements:
  // how many waiting households with requirements could have been offered it.
  const waitingInNeed = rows.flatMap((h, r) => (columnOfRow[r] === -1 && h.requiredAccessibility.length > 0 ? [r] : []));
  const wantedBy = new Map<number, number>();
  const lostToNoNeed = new Int32Array(rows.length);
  rows.forEach((household, r) => {
    const c = columnOfRow[r]!;
    if (c === -1 || household.requiredAccessibility.length > 0) return;
    for (const w of waitingInNeed) {
      if (costs[w * cols.length + c] === FORBIDDEN) continue;
      wantedBy.set(c, (wantedBy.get(c) ?? 0) + 1);
      lostToNoNeed[w]!++;
    }
  });

  const outcomes = rows.map((household, r): HouseholdOutcome => {
    const base = {
      caseId: household.caseId,
      eligibleUnitCount: eligibleCounts[r]!,
      rejections: rejections[r]!,
    };
    const c = columnOfRow[r]!;
    if (c === -1) {
      const scarce = eligibleCounts[r]! > 0;
      return {
        ...base,
        outcome: scarce ? 'waiting_scarcity' : 'no_eligible_unit',
        unitId: null,
        checks: null,
        flags: [],
        proximity: null,
        summary: scarce
          ? `${eligibleCounts[r]} unit(s) meet this household's requirements, but all went to households ahead in priority.` +
            (lostToNoNeed[r]! > 0 ? ` ${lostToNoNeed[r]} of them went to a household with no accessibility requirements; each such proposal is flagged.` : '')
          : `None of the ${cols.length} unit(s) in the inventory meets every requirement for this household.`,
      };
    }
    const unit = cols[c]!;
    const result = evaluatePair(household, unit, policy, now, declinedKeys, calendar, unitParts[c]!);
    const near = proximity(household, unit, policy, drive);
    const wanted = wantedBy.get(c) ?? 0;
    const ownFlags = policy.checkSchoolDistricts ? [...result.flags, ...schoolDistrictFlags(household, unit, schools!)] : result.flags;
    const flags: Flag[] = wanted === 0 ? ownFlags : [...ownFlags, {
      code: 'accessible_unit_needed_by_waiting_household',
      detail: `This household has no accessibility requirements, and ${wanted} waiting household(s) with accessibility requirements could use this unit. FEMA's guide gives accessible units to households that need them first. Decide who is offered it before placing a hold.`,
    }];
    return {
      ...base,
      outcome: 'proposed',
      unitId: unit.id,
      checks: result.checks,
      flags,
      proximity: near,
      summary:
        `Unit ${unit.id} meets every requirement` +
        (near.anchors.length > 0
          ? driving
            ? ` and averages ${Math.round(near.costSeconds! / 60)} min by car from the household's key places (${(near.costMeters / 1000).toFixed(1)} km in a straight line)`
            : ` and averages ${(near.costMeters / 1000).toFixed(1)} km from the household's key places`
          : '') +
        (flags.length > 0 ? `. Before placement: ${flags.map((f) => f.detail).join(' ')}` : '.'),
    };
  });

  return { policyVersion: policy.version, clock: now.toISOString(), unitsConsidered: cols.length, outcomes };
}

/**
 * Ranks every eligible unit for one household, nearest first. Use this for the
 * caseworker's shortlist. It does not account for other waiting households.
 */
export function rankUnitsForHousehold(
  household: Household,
  units: readonly Unit[],
  policy: MatchingPolicy,
  now: Date,
  limit = 10,
  calendar?: DisasterCalendar,
): RankedUnit[] {
  assertValidPolicy(policy);
  if (calendar) assertValidCalendar(calendar);
  validateInputs([household], units);
  const ranked: RankedUnit[] = [];
  for (const unit of units) {
    const result = evaluateEligibility(household, unit, policy, now, calendar);
    if (!result.eligible) continue;
    ranked.push({ unitId: unit.id, checks: result.checks, flags: result.flags, proximity: proximity(household, unit, policy) });
  }
  ranked.sort((a, b) => a.proximity.costMeters - b.proximity.costMeters || compareText(a.unitId, b.unitId));
  return ranked.slice(0, limit);
}

/**
 * Every unit that meets every requirement for one household now, nearest
 * first, with the same declined pairs a run leaves out. For the caseworker's
 * page of one family and for watches (src/placement/watch.ts). Like
 * rankUnitsForHousehold, it does not account for other waiting households:
 * the run decides who is proposed what. Distances are straight-line.
 */
export function unitsFittingHousehold(
  household: Household,
  units: readonly Unit[],
  policy: MatchingPolicy,
  now: Date,
  declined: readonly DeclinedPair[] = [],
  calendar?: DisasterCalendar,
): RankedUnit[] {
  const declinedKeys = new Map<string, 'declined' | 'unanswered'>();
  for (const d of declined) if (d.caseId === household.caseId) declinedKeys.set(pairKey(d.caseId, d.unitId), d.why ?? 'declined');
  const ranked: RankedUnit[] = [];
  for (const unit of units) {
    const part = unitEligibility(unit, policy, now, calendar);
    if (!part.passed) continue;
    const result = evaluatePair(household, unit, policy, now, declinedKeys, calendar, part);
    if (!result.eligible) continue;
    ranked.push({ unitId: unit.id, checks: result.checks, flags: result.flags, proximity: proximity(household, unit, policy) });
  }
  ranked.sort((a, b) => a.proximity.costMeters - b.proximity.costMeters || compareText(a.unitId, b.unitId));
  return ranked;
}

/**
 * The household and unit pairs a run will need drive times or school
 * districts for: every pair that meets every requirement, with the same
 * declined pairs and calendar the run uses. A routing service, or the school
 * district boundaries, are asked about these and nothing else.
 */
export function pairsNeedingTimes(
  households: readonly Household[],
  units: readonly Unit[],
  policy: MatchingPolicy,
  now: Date,
  declined: readonly DeclinedPair[] = [],
  calendar?: DisasterCalendar,
): { household: Household; unit: Unit }[] {
  const declinedKeys = new Map<string, 'declined' | 'unanswered'>();
  for (const d of declined) declinedKeys.set(pairKey(d.caseId, d.unitId), d.why ?? 'declined');
  const unitParts = units.map((unit) => unitEligibility(unit, policy, now, calendar));
  const pairs: { household: Household; unit: Unit }[] = [];
  for (const household of households) {
    units.forEach((unit, c) => {
      if (unitParts[c]!.passed && evaluatePair(household, unit, policy, now, declinedKeys, calendar, unitParts[c]!, false).eligible) pairs.push({ household, unit });
    });
  }
  return pairs;
}
