import { ANCHOR_KINDS, EVIDENCE_LEVELS, PROGRAM_FITS, type AnchorKind, type EvidenceLevel, type ProgramFit } from './types.js';

/**
 * Where a household with accessibility requirements stands when units are
 * scarce. Such a household can only be offered a unit that has what it needs,
 * so putting it ahead gives it first call on those units and on no others.
 *
 *   none           FEMA's tier, then earliest registration.
 *   within_tier    FEMA's tier, then households with requirements, then earliest registration.
 *   ahead_of_tier  Households with requirements, then FEMA's tier, then earliest registration.
 */
export const ACCESSIBLE_UNIT_PRIORITIES = ['none', 'within_tier', 'ahead_of_tier'] as const;
export type AccessibleUnitPriority = (typeof ACCESSIBLE_UNIT_PRIORITIES)[number];

/**
 * Every number the matching engine uses comes from a MatchingPolicy. Nothing is
 * hard-coded in the engine, and each match result records the policy version
 * that produced it, so any past decision can be reproduced and explained.
 *
 * Values here are FEMA's to set. The defaults are our reading of public policy
 * and are listed with their sources in docs/ASSUMPTIONS.md.
 */
export interface MatchingPolicy {
  version: string;
  /** Minimum bedrooms = ceil(householdSize / maxPersonsPerBedroom). */
  maxPersonsPerBedroom: number;
  /**
   * The largest household that may be offered a unit with no bedroom (a
   * studio). Zero means a studio is never offered. It cannot be more than
   * maxPersonsPerBedroom: a studio's one room is not counted as more than a bedroom.
   */
  studioMaxPersons: number;
  /** Rent above this share of FMR needs regional approval. In basis points: 10000 = 100%. */
  regionalApprovalAboveFmrBp: number;
  /** Rent above this share of FMR needs headquarters approval. In basis points. */
  headquartersApprovalAboveFmrBp: number;
  /** A vacancy confirmation older than this is stale and the unit is not offered. */
  vacancyMaxAgeHours: number;
  /** Weakest evidence that lets a claimed accessibility feature count toward a match. */
  minAccessibilityEvidence: EvidenceLevel;
  /** Program classifications that may be matched. */
  eligibleProgramFits: readonly ProgramFit[];
  /** Whether a unit outside the declared area but inside the commute perimeter may be matched. */
  allowCommutePerimeter: boolean;
  /** Relative importance of each kind of anchor when ranking. Zero ignores that kind. */
  anchorWeights: Readonly<Record<AnchorKind, number>>;
  /**
   * Who is placed first when units are scarce. A run stored before this
   * setting existed has a policy without it; that run used `none`.
   */
  accessibleUnitPriority?: AccessibleUnitPriority;
  /**
   * How much farther, in meters of total distance, the engine will send
   * households to keep one accessibility feature for a household that needs
   * it: each feature a unit has that its household did not ask for counts as
   * this much added distance when choosing among units. It never changes who
   * is placed, only where. Zero switches it off, and so does a policy without it.
   */
  unneededAccessibilityFeatureMeters?: number;
  /**
   * How the distance from a unit to a household's key places is measured.
   * straight_line: on the earth's surface. drive_time: seconds by car on the
   * road network, from a routing service, worked out before the run and kept
   * with it (src/routing). A policy without it measures in a straight line.
   */
  travel?: Travel;
  /**
   * In drive_time, what unneededAccessibilityFeatureMeters is in straight_line:
   * the seconds of added drive time each accessibility feature a household did
   * not ask for counts as. A policy without it uses none.
   */
  unneededAccessibilityFeatureSeconds?: number;
  /**
   * A unit whose source says it cannot be moved into until more than this many
   * days after the run is not offered. Zero offers only units that can be
   * moved into by the day of the run. A unit whose source gives no date is
   * offered. Days are counted where the disaster is: in its time zone, or in
   * UTC for a disaster with none recorded (src/domain/calendar.ts). A run
   * stored before this setting existed has a policy without it; that run did
   * not look at the date.
   */
  moveInWithinDays?: number;
  /**
   * A unit whose owner states a minimum lease longer than this many months is
   * not offered. A unit whose source states none is offered. A run stored
   * before this setting existed has a policy without it; that run did not look
   * at the lease.
   */
  maxMinLeaseMonths?: number;
  /**
   * How many months assistance runs from the day the disaster was declared. A
   * unit whose stated minimum lease, started on the day of the run, could not
   * end by then is offered with a flag naming both days. Needs
   * maxMinLeaseMonths: without it the lease is not looked at. A run stored
   * before this setting existed has a policy without it; that run did not
   * weigh the lease against the end of assistance.
   */
  assistanceMonths?: number;
  /**
   * Whether to tell staff when a unit is in a different school district from
   * a household's school, or its district cannot be found (src/matching/schools.ts).
   * It raises flags only and never changes who is placed or where. Needs the
   * districts, looked up before the run from Census boundaries (src/schools)
   * and kept with it. A policy without it does not look at school districts.
   */
  checkSchoolDistricts?: boolean;
}

export const DEFAULT_POLICY: MatchingPolicy = {
  version: 'default-2026-11-23.3',
  maxPersonsPerBedroom: 2,
  studioMaxPersons: 2,
  regionalApprovalAboveFmrBp: 10_000,
  headquartersApprovalAboveFmrBp: 20_000,
  vacancyMaxAgeHours: 72,
  minAccessibilityEvidence: 'landlord_attested',
  eligibleProgramFits: ['direct_lease'],
  allowCommutePerimeter: true,
  anchorWeights: {
    damaged_dwelling: 1,
    school: 1,
    work: 1,
    medical: 1,
    other: 1,
  },
  accessibleUnitPriority: 'within_tier',
  unneededAccessibilityFeatureMeters: 2_000,
  moveInWithinDays: 0,
  maxMinLeaseMonths: 18,
  assistanceMonths: 18,
};

/** The largest moveInWithinDays: a year. */
export const MAX_MOVE_IN_WITHIN_DAYS = 365;
/** The largest maxMinLeaseMonths, which is the longest minimum lease a unit can state (src/domain/details.ts). */
export const MAX_MIN_LEASE_MONTHS = 120;

/** The largest assistanceMonths. */
export const MAX_ASSISTANCE_MONTHS = 120;
/** The largest unneededAccessibilityFeatureMeters. Keeps every cost the assignment sees a small whole number. */
export const MAX_UNNEEDED_FEATURE_METERS = 1_000_000;

export const TRAVEL_MEASURES = ['straight_line', 'drive_time'] as const;
export type Travel = (typeof TRAVEL_MEASURES)[number];
/** The largest unneededAccessibilityFeatureSeconds: a day. */
export const MAX_UNNEEDED_FEATURE_SECONDS = 86_400;

/** Throws if a policy is internally inconsistent. Call before using a policy supplied from outside. */
export function assertValidPolicy(policy: MatchingPolicy): void {
  const problems: string[] = [];
  if (!policy.version) problems.push('version is required');
  if (!Number.isInteger(policy.maxPersonsPerBedroom) || policy.maxPersonsPerBedroom < 1) {
    problems.push('maxPersonsPerBedroom must be a positive integer');
  }
  // Missing in a run stored before the setting existed; matching reads that as zero (eligibility.ts).
  if (policy.studioMaxPersons !== undefined && (!Number.isInteger(policy.studioMaxPersons) || policy.studioMaxPersons < 0 || policy.studioMaxPersons > policy.maxPersonsPerBedroom)) {
    problems.push('studioMaxPersons must be a whole number from zero to maxPersonsPerBedroom');
  }
  if (!Number.isInteger(policy.regionalApprovalAboveFmrBp) || policy.regionalApprovalAboveFmrBp <= 0) {
    problems.push('regionalApprovalAboveFmrBp must be a positive integer');
  }
  if (
    !Number.isInteger(policy.headquartersApprovalAboveFmrBp) ||
    policy.headquartersApprovalAboveFmrBp < policy.regionalApprovalAboveFmrBp
  ) {
    problems.push('headquartersApprovalAboveFmrBp must be an integer at or above regionalApprovalAboveFmrBp');
  }
  if (!(policy.vacancyMaxAgeHours > 0)) problems.push('vacancyMaxAgeHours must be positive');
  if (!(EVIDENCE_LEVELS as readonly unknown[]).includes(policy.minAccessibilityEvidence)) {
    problems.push(`minAccessibilityEvidence must be one of ${EVIDENCE_LEVELS.join(', ')}`);
  }
  if (!Array.isArray(policy.eligibleProgramFits) || policy.eligibleProgramFits.length === 0) {
    problems.push('eligibleProgramFits must not be empty');
  } else {
    for (const fit of policy.eligibleProgramFits) {
      if (!(PROGRAM_FITS as readonly unknown[]).includes(fit)) problems.push(`eligibleProgramFits has an unknown value "${String(fit)}"`);
    }
    // A unit nobody has classified is never matched, whatever a policy says.
    if (policy.eligibleProgramFits.includes('undetermined')) problems.push('eligibleProgramFits must not include undetermined');
  }
  if (typeof policy.allowCommutePerimeter !== 'boolean') problems.push('allowCommutePerimeter must be true or false');
  const weights: Readonly<Record<string, unknown>> = policy.anchorWeights ?? {};
  for (const kind of ANCHOR_KINDS) {
    const weight = Object.hasOwn(weights, kind) ? weights[kind] : undefined;
    if (typeof weight !== 'number' || !Number.isFinite(weight) || weight < 0) problems.push(`anchorWeights.${kind} must be zero or more`);
  }
  for (const kind of Object.keys(weights)) {
    if (!(ANCHOR_KINDS as readonly string[]).includes(kind)) problems.push(`anchorWeights has an unknown kind "${kind}"`);
  }
  // Each of the settings below may be missing: a policy stored before it existed does not have it.
  if (policy.accessibleUnitPriority !== undefined && !(ACCESSIBLE_UNIT_PRIORITIES as readonly unknown[]).includes(policy.accessibleUnitPriority)) {
    problems.push(`accessibleUnitPriority must be one of ${ACCESSIBLE_UNIT_PRIORITIES.join(', ')}`);
  }
  const meters = policy.unneededAccessibilityFeatureMeters;
  if (meters !== undefined && (!Number.isInteger(meters) || meters < 0 || meters > MAX_UNNEEDED_FEATURE_METERS)) {
    problems.push(`unneededAccessibilityFeatureMeters must be a whole number from zero to ${MAX_UNNEEDED_FEATURE_METERS}`);
  }
  if (policy.travel !== undefined && !(TRAVEL_MEASURES as readonly unknown[]).includes(policy.travel)) {
    problems.push(`travel must be one of ${TRAVEL_MEASURES.join(', ')}`);
  }
  const seconds = policy.unneededAccessibilityFeatureSeconds;
  if (seconds !== undefined && (!Number.isInteger(seconds) || seconds < 0 || seconds > MAX_UNNEEDED_FEATURE_SECONDS)) {
    problems.push(`unneededAccessibilityFeatureSeconds must be a whole number from zero to ${MAX_UNNEEDED_FEATURE_SECONDS}`);
  }
  const days = policy.moveInWithinDays;
  if (days !== undefined && (!Number.isInteger(days) || days < 0 || days > MAX_MOVE_IN_WITHIN_DAYS)) {
    problems.push(`moveInWithinDays must be a whole number from zero to ${MAX_MOVE_IN_WITHIN_DAYS}`);
  }
  const months = policy.maxMinLeaseMonths;
  if (months !== undefined && (!Number.isInteger(months) || months < 1 || months > MAX_MIN_LEASE_MONTHS)) {
    problems.push(`maxMinLeaseMonths must be a whole number from 1 to ${MAX_MIN_LEASE_MONTHS}`);
  }
  const assistance = policy.assistanceMonths;
  if (assistance !== undefined && (!Number.isInteger(assistance) || assistance < 1 || assistance > MAX_ASSISTANCE_MONTHS)) {
    problems.push(`assistanceMonths must be a whole number from 1 to ${MAX_ASSISTANCE_MONTHS}`);
  }
  if (assistance !== undefined && months === undefined) problems.push('assistanceMonths needs maxMinLeaseMonths: the lease is not looked at without it');
  if (policy.checkSchoolDistricts !== undefined && typeof policy.checkSchoolDistricts !== 'boolean') problems.push('checkSchoolDistricts must be true or false');
  if (problems.length > 0) throw new Error(`Invalid matching policy: ${problems.join('; ')}`);
}
