import { addDays, addMonths, localDay, utcDay, type DisasterCalendar } from '../domain/calendar.js';
import type { MatchingPolicy } from '../domain/policy.js';
import {
  ACCESSIBILITY_FEATURES,
  EVIDENCE_LEVELS,
  RENT_APPROVALS,
  type AccessibilityFeature,
  type EvidenceLevel,
  type Household,
  type RentApproval,
  type Unit,
  type Utility,
} from '../domain/types.js';

export type CheckCode =
  | 'same_disaster'
  | 'unit_available'
  | 'program_fit'
  | 'vacancy_confirmed'
  | 'location'
  | 'bedrooms'
  | 'accessibility'
  | 'pets'
  | 'rent'
  /** Present only under a policy that sets moveInWithinDays. */
  | 'move_in_date'
  /** Present only under a policy that sets maxMinLeaseMonths. */
  | 'lease_term'
  /** Only ever failed, and only by the engine: this household was offered this unit before and the offer was declined. */
  | 'not_declined'
  /** Only ever failed, and only by the engine: this unit was held for this household before, as often as the settings allow, and nobody answered. */
  | 'not_left_unanswered';

export interface Check {
  code: CheckCode;
  passed: boolean;
  /** Plain-language reason a caseworker can read to a survivor. */
  detail: string;
}

export type FlagCode =
  | 'accessibility_inspection_required'
  | 'rent_requires_regional_approval'
  | 'studio_unit'
  | 'rent_may_exclude_utilities'
  | 'move_in_date_ahead'
  | 'minimum_lease_stated'
  /** Raised only under a policy that sets assistanceMonths. */
  | 'minimum_lease_past_assistance'
  /** Only ever raised by the engine, which alone knows who else is waiting. */
  | 'accessible_unit_needed_by_waiting_household'
  /** Raised by the engine under a policy that checks school districts (src/matching/schools.ts). */
  | 'school_in_other_district'
  /** As above: a district the boundaries the run used do not hold. */
  | 'school_district_not_known';

/**
 * The utilities Fair Market Rent counts. HUD defines it as rent plus the cost
 * of utilities, except telephone (24 CFR 888.113(a); 44 CFR 206.111). Internet
 * is left out here as a service of the same kind as telephone; that reading is
 * ours (docs/ASSUMPTIONS.md).
 */
export const FMR_UTILITIES = ['electricity', 'gas', 'water', 'sewer', 'trash'] as const satisfies readonly Utility[];

export interface Flag {
  code: FlagCode;
  detail: string;
}

export interface Eligibility {
  eligible: boolean;
  /** Every check is always evaluated, so a rejection lists all of its reasons. */
  checks: Check[];
  /** Conditions that do not block a match but must be cleared before placement. */
  flags: Flag[];
}

function evidenceRank(level: EvidenceLevel): number {
  return EVIDENCE_LEVELS.indexOf(level);
}

function approvalRank(level: RentApproval): number {
  return RENT_APPROVALS.indexOf(level);
}

export function requiredBedrooms(householdSize: number, policy: MatchingPolicy): number {
  return Math.ceil(householdSize / policy.maxPersonsPerBedroom);
}

/** Rent as a share of Fair Market Rent, in basis points, rounded up so a limit is never understated. */
export function rentToFmrBp(unit: Unit): number {
  return Math.ceil((unit.monthlyRentCents * 10_000) / unit.fmrCents);
}

function formatPercent(bp: number): string {
  return `${(bp / 100).toFixed(bp % 100 === 0 ? 0 : 2)}%`;
}

function label(feature: AccessibilityFeature): string {
  return feature.replaceAll('_', ' ');
}

/**
 * Decides whether a unit may be offered to a household. Deterministic: the same
 * inputs, policy and clock always give the same answer.
 *
 * `calendar` is the disaster's time zone and declaration day. The two checks
 * that count days read it. Without it they count days in UTC and say nothing
 * about the end of assistance, which is how every run stored before a
 * disaster kept its calendar was made, and how such a run is reproduced.
 */
export function evaluateEligibility(
  household: Household, unit: Unit, policy: MatchingPolicy, now: Date, calendar?: DisasterCalendar, unitPart: UnitEligibility = unitEligibility(unit, policy, now, calendar),
  /**
   * False when only whether each check passed is wanted: every decision is
   * made exactly as with true, but the household's own checks get an empty
   * detail and no flag is listed. The engine counts with it and explains
   * with true. Nothing that decides may depend on it.
   */
  explain = true,
): Eligibility {
  const flags: Flag[] = [];

  const sameDisaster = household.disasterId === unit.disasterId;
  const checks: Check[] = [{
    code: 'same_disaster',
    passed: sameDisaster,
    detail: !explain ? '' : sameDisaster
      ? 'Unit and household belong to the same disaster.'
      : 'Unit belongs to a different disaster than the household.',
  }, ...unitPart.before];

  const needed = requiredBedrooms(household.householdSize, policy);
  if (unit.bedrooms === 0) {
    // A run stored before this setting existed has a policy without it. Such a run never offered a studio.
    const studioMax = policy.studioMaxPersons ?? 0;
    const fitsStudio = household.householdSize <= studioMax;
    checks.push({
      code: 'bedrooms',
      passed: fitsStudio,
      detail: !explain ? '' :
        studioMax === 0
          ? 'Unit is a studio (no separate bedroom); the policy does not offer studios.'
          : `Unit is a studio (no separate bedroom); the policy offers a studio to a household of up to ${studioMax}, and this household is ${household.householdSize}.`,
    });
    if (fitsStudio) {
      flags.push({ code: 'studio_unit', detail: 'Unit is a studio with no separate bedroom. Confirm that suits this household before placement.' });
    }
  } else {
    checks.push({
      code: 'bedrooms',
      passed: unit.bedrooms >= needed,
      detail: explain ? `Unit has ${unit.bedrooms} bedroom(s); household of ${household.householdSize} needs at least ${needed}.` : '',
    });
  }

  const accessibility = checkAccessibility(household, unit, policy, explain);
  checks.push(accessibility.check);
  flags.push(...accessibility.flags);

  const refusedPets = [...new Set(household.pets)].filter((pet) => !unit.petsAllowed.includes(pet));
  checks.push({
    code: 'pets',
    passed: refusedPets.length === 0,
    detail: !explain ? '' :
      household.pets.length === 0
        ? 'Household has no pets.'
        : refusedPets.length === 0
          ? 'Unit accepts the household\'s pets.'
          : `Unit does not accept: ${refusedPets.join(', ')}.`,
  });

  checks.push(...unitPart.after);
  flags.push(...unitPart.flags);
  return { eligible: checks.every((c) => c.passed), checks, flags: explain ? flags : [] };
}

/**
 * The checks and flags that depend on the unit alone, and not on who it is
 * for. A run works them out once per unit and hands them to
 * evaluateEligibility for each household, which gives exactly what working
 * them out for each pair gives. The objects are shared between pairs and are
 * not to be changed.
 */
export interface UnitEligibility {
  /** Availability, program fit, vacancy and location, which come before the household's own checks. */
  before: readonly Check[];
  /** Rent, then the move-in date and lease term under a policy that sets them, which come after. */
  after: readonly Check[];
  /** The flags of the checks in `after`, and the utilities flag, in that order. */
  flags: readonly Flag[];
  /** Whether every check here passed. A unit that fails one is offered to nobody. */
  passed: boolean;
}

export function unitEligibility(unit: Unit, policy: MatchingPolicy, now: Date, calendar?: DisasterCalendar): UnitEligibility {
  const available = unit.status === 'available';
  const fits = policy.eligibleProgramFits.includes(unit.programFit);
  const before: Check[] = [
    {
      code: 'unit_available',
      passed: available,
      detail: available ? 'Unit is available.' : `Unit is not available (status: ${unit.status}).`,
    },
    {
      code: 'program_fit',
      passed: fits,
      detail: fits
        ? `Unit is classified for this program (${unit.programFit}).`
        : `Unit is not classified for this program (${unit.programFit}).`,
    },
    checkVacancy(unit, policy, now),
    checkLocation(unit, policy),
  ];

  const rent = checkRent(unit, policy);
  const after: Check[] = [rent.check];
  const flags: Flag[] = [...rent.flags, ...checkUtilities(unit)];
  // A run stored before either setting existed made neither check, and is reproduced without them.
  for (const term of [checkMoveInDate(unit, policy, now, calendar), checkLeaseTerm(unit, policy, now, calendar)]) {
    if (!term) continue;
    after.push(term.check);
    flags.push(...term.flags);
  }
  return { before, after, flags, passed: before.every((c) => c.passed) && after.every((c) => c.passed) };
}

function checkVacancy(unit: Unit, policy: MatchingPolicy, now: Date): Check {
  if (unit.lastConfirmedAt === null) {
    return { code: 'vacancy_confirmed', passed: false, detail: 'Landlord has never confirmed the unit is vacant.' };
  }
  const ageHours = (now.getTime() - unit.lastConfirmedAt.getTime()) / 3_600_000;
  if (ageHours < 0) {
    return { code: 'vacancy_confirmed', passed: false, detail: 'Vacancy confirmation is dated in the future.' };
  }
  const fresh = ageHours <= policy.vacancyMaxAgeHours;
  const age = `${Math.floor(ageHours)} hour(s) ago`;
  return {
    code: 'vacancy_confirmed',
    passed: fresh,
    detail: fresh
      ? `Landlord confirmed vacancy ${age}.`
      : `Vacancy confirmation is stale: last confirmed ${age}, limit is ${policy.vacancyMaxAgeHours} hours.`,
  };
}

function checkLocation(unit: Unit, policy: MatchingPolicy): Check {
  if (unit.insideDeclaredArea) {
    return { code: 'location', passed: true, detail: 'Unit is inside the declared disaster area.' };
  }
  if (unit.insideCommutePerimeter && policy.allowCommutePerimeter) {
    return { code: 'location', passed: true, detail: 'Unit is outside the declared area but inside the commute perimeter.' };
  }
  return {
    code: 'location',
    passed: false,
    detail: unit.insideCommutePerimeter
      ? 'Unit is inside the commute perimeter, which current policy does not allow.'
      : 'Unit is outside the declared disaster area and the commute perimeter.',
  };
}

/**
 * The accessibility features a unit has, by evidence the policy accepts, that
 * this household did not ask for. A unit with any is one a household with
 * those needs could have used.
 */
export function unneededAccessibility(household: Household, unit: Unit, policy: MatchingPolicy): AccessibilityFeature[] {
  const minRank = evidenceRank(policy.minAccessibilityEvidence);
  return ACCESSIBILITY_FEATURES.filter((feature) => {
    const finding = unit.accessibility[feature];
    return finding !== undefined && finding.present && evidenceRank(finding.evidence) >= minRank && !household.requiredAccessibility.includes(feature);
  });
}

function checkAccessibility(household: Household, unit: Unit, policy: MatchingPolicy, explain: boolean): { check: Check; flags: Flag[] } {
  const required = [...new Set(household.requiredAccessibility)];
  if (required.length === 0) {
    return { check: { code: 'accessibility', passed: true, detail: explain ? 'Household has no accessibility requirements.' : '' }, flags: [] };
  }

  const minRank = evidenceRank(policy.minAccessibilityEvidence);
  if (!explain) {
    // The same test as below, without the words.
    const met = required.every((feature) => {
      const finding = unit.accessibility[feature];
      return finding !== undefined && finding.present && evidenceRank(finding.evidence) >= minRank;
    });
    return { check: { code: 'accessibility', passed: met, detail: '' }, flags: [] };
  }
  const inspectedRank = evidenceRank('inspected');
  const unmet: string[] = [];
  const uninspected: string[] = [];

  for (const feature of required) {
    const finding = unit.accessibility[feature];
    if (finding === undefined) {
      unmet.push(`${label(feature)} (unknown)`);
    } else if (!finding.present) {
      unmet.push(`${label(feature)} (reported absent)`);
    } else if (evidenceRank(finding.evidence) < minRank) {
      unmet.push(`${label(feature)} (evidence too weak: ${finding.evidence})`);
    } else if (evidenceRank(finding.evidence) < inspectedRank) {
      uninspected.push(label(feature));
    }
  }

  if (unmet.length > 0) {
    return {
      check: { code: 'accessibility', passed: false, detail: `Required features not met: ${unmet.join('; ')}.` },
      flags: [],
    };
  }
  return {
    check: { code: 'accessibility', passed: true, detail: `Unit reports all required features: ${required.map(label).join(', ')}.` },
    flags:
      uninspected.length > 0
        ? [
            {
              code: 'accessibility_inspection_required',
              detail: `Not yet confirmed by on-site inspection: ${uninspected.join(', ')}. Inspect before placement.`,
            },
          ]
        : [],
  };
}

function checkRent(unit: Unit, policy: MatchingPolicy): { check: Check; flags: Flag[] } {
  const ratioBp = rentToFmrBp(unit);
  const share = `${formatPercent(ratioBp)} of Fair Market Rent`;
  const granted = approvalRank(unit.rentApprovalGranted);

  if (ratioBp > policy.headquartersApprovalAboveFmrBp) {
    const approved = granted >= approvalRank('headquarters');
    return {
      check: {
        code: 'rent',
        passed: approved,
        detail: approved
          ? `Rent is ${share}; headquarters approval is on file.`
          : `Rent is ${share}, above the ${formatPercent(policy.headquartersApprovalAboveFmrBp)} limit, and headquarters approval is not on file.`,
      },
      flags: [],
    };
  }
  if (ratioBp > policy.regionalApprovalAboveFmrBp && granted < approvalRank('regional')) {
    return {
      check: { code: 'rent', passed: true, detail: `Rent is ${share}, within the limit that regional approval can cover.` },
      flags: [
        {
          code: 'rent_requires_regional_approval',
          detail: `Rent is ${share}. Regional approval is required before leasing.`,
        },
      ],
    };
  }
  return { check: { code: 'rent', passed: true, detail: `Rent is ${share}.` }, flags: [] };
}

/**
 * The day of the run, and how it was counted. With the disaster's time zone it
 * is the day there. A disaster with no zone recorded, or a caller that gives
 * no calendar, gets the UTC day, which is already tomorrow in the evening
 * anywhere in the United States; `note` says so where the caller was told the
 * zone is missing, and is empty for a run made before disasters kept one.
 */
function runDay(now: Date, calendar: DisasterCalendar | undefined): { today: string; note: string } {
  if (calendar === undefined) return { today: utcDay(now), note: '' };
  if (calendar.timeZone === null) {
    return { today: utcDay(now), note: ' No time zone is recorded for this disaster, so the day of the run was counted in UTC.' };
  }
  return { today: localDay(now, calendar.timeZone), note: '' };
}

/**
 * FEMA's guide asks that a Direct Lease property be "currently available"
 * (IAPPG v1.1 Amended p. 127; docs/ASSUMPTIONS.md). The date is the source's
 * own, a calendar day with no time zone, and is compared with the day of the
 * run where the disaster is (see runDay). No household states when it needs
 * to move, so the date is weighed against the run and not against a household.
 */
function checkMoveInDate(unit: Unit, policy: MatchingPolicy, now: Date, calendar: DisasterCalendar | undefined): { check: Check; flags: Flag[] } | null {
  const days = policy.moveInWithinDays;
  if (days === undefined) return null;
  // A unit stored before the date was read for matching has none. That is "not said".
  const from = unit.availableFrom ?? null;
  if (from === null) {
    return { check: { code: 'move_in_date', passed: true, detail: 'The source did not say when the unit can be moved into.' }, flags: [] };
  }
  const { today, note } = runDay(now, calendar);
  if (from <= today) return { check: { code: 'move_in_date', passed: true, detail: `Unit can be moved into (from ${from}).${note}` }, flags: [] };
  const latest = addDays(today, days);
  if (from > latest) {
    return {
      check: {
        code: 'move_in_date',
        passed: false,
        detail: (days === 0
          ? `Unit cannot be moved into until ${from}; the policy offers only units that can be moved into now.`
          : `Unit cannot be moved into until ${from}; the policy offers only units that can be moved into by ${latest} (${days} day(s) from the run).`) + note,
      },
      flags: [],
    };
  }
  return {
    check: { code: 'move_in_date', passed: true, detail: `Unit can be moved into from ${from}, within the ${days} day(s) the policy allows.${note}` },
    flags: [{ code: 'move_in_date_ahead', detail: `The unit cannot be moved into until ${from}. Confirm the household can wait until then.` }],
  };
}

/**
 * The owner's stated minimum lease. FEMA's guide sets no lease length for
 * Direct Lease; it asks the owner to let FEMA release the unit on thirty days'
 * notice, and assistance runs up to 18 months from the declaration
 * (docs/ASSUMPTIONS.md). So a stated minimum above the policy's limit fails,
 * and any stated minimum above one month is put to a person.
 *
 * Under a policy that says how many months assistance runs, the minimum is
 * also weighed against the day assistance ends: a lease starting on the day of
 * the run that could not end by then is put to a person, with both days. It is
 * a flag and not a failure: when the lease would start and what FEMA agrees
 * with the owner are not known here.
 */
function checkLeaseTerm(unit: Unit, policy: MatchingPolicy, now: Date, calendar: DisasterCalendar | undefined): { check: Check; flags: Flag[] } | null {
  const most = policy.maxMinLeaseMonths;
  if (most === undefined) return null;
  const months = unit.minLeaseMonths ?? null;
  if (months === null) return { check: { code: 'lease_term', passed: true, detail: 'The source did not state a minimum lease.' }, flags: [] };
  if (months > most) {
    return {
      check: { code: 'lease_term', passed: false, detail: `The owner states a minimum lease of ${months} months; the policy does not offer a unit with a minimum above ${most} months.` },
      flags: [],
    };
  }
  const flags: Flag[] = months > 1
    ? [{
        code: 'minimum_lease_stated',
        detail: `The owner states a minimum lease of ${months} months. FEMA's lease lets FEMA release the unit on thirty days' notice, and assistance runs from the declaration, not from the lease. Confirm the owner accepts FEMA's terms before leasing.`,
      }]
    : [];
  const assistance = policy.assistanceMonths;
  if (assistance !== undefined) {
    const declaredOn = calendar?.declaredOn ?? null;
    if (declaredOn === null) {
      flags.push({
        code: 'minimum_lease_past_assistance',
        detail: `The owner states a minimum lease of ${months} month(s). The day this disaster was declared is not recorded, so the minimum could not be weighed against the end of assistance. Confirm before leasing.`,
      });
    } else {
      const { today, note } = runDay(now, calendar);
      const earliestEnd = addMonths(today, months);
      const assistanceEnds = addMonths(declaredOn, assistance);
      if (earliestEnd > assistanceEnds) {
        flags.push({
          code: 'minimum_lease_past_assistance',
          detail: `The owner states a minimum lease of ${months} month(s). A lease starting on the day of the run (${today}) could not end before ${earliestEnd}, which is after the ${assistance} months of assistance counted from the declaration on ${declaredOn} end on ${assistanceEnds}. Confirm before leasing.${note}`,
        });
      }
    }
  }
  return {
    check: { code: 'lease_term', passed: true, detail: `The owner states a minimum lease of ${months} month(s), within the ${most} months the policy allows.` },
    flags,
  };
}

/**
 * Fair Market Rent includes utilities, and the rent it is compared with here
 * is the asking rent. When that rent leaves utilities to the household, or the
 * source did not say, the comparison understates what the unit costs. Nothing
 * here knows what the utilities cost, so the limit is not recalculated: the
 * proposal is flagged for a person to settle before leasing.
 */
function checkUtilities(unit: Unit): Flag[] {
  // A unit stored before this was kept has no list. That is "not said".
  const covered = unit.utilitiesIncluded ?? null;
  if (covered === null) {
    return [{
      code: 'rent_may_exclude_utilities',
      detail: 'The source did not say which utilities the rent covers. Fair Market Rent includes utilities, so the rent may be understated against the limit. Confirm what the rent covers before leasing.',
    }];
  }
  const missing = FMR_UTILITIES.filter((u) => !covered.includes(u));
  if (missing.length === 0) return [];
  return [{
    code: 'rent_may_exclude_utilities',
    detail: `The rent is not listed as covering: ${missing.join(', ')}. Fair Market Rent includes utilities, so the rent is understated against the limit by what the household would pay for them. Confirm before leasing.`,
  }];
}
