/**
 * How long a unit is set aside for a household, and how often that may be
 * extended. Each placement keeps the settings it was placed under, so a later
 * change of settings does not move a hold that is already running.
 *
 * Values here are FEMA's to set. The defaults are our choices. FEMA's
 * Individual Assistance Program and Policy Guide (v1.1, amended July 2025) and
 * 44 CFR 206.110 to 206.117 give no time for an applicant to answer an offer
 * and no time a unit is to be kept for one, so there is nothing to take them
 * from. They are listed with how each can go wrong in docs/ASSUMPTIONS.md, and
 * the screen takes each as a start-up option, so changing one needs no change
 * of code.
 */
export interface PlacementPolicy {
  version: string;
  /** A hold runs out this long after it is placed. */
  holdHours: number;
  /** One extension adds this much, counted from the later of the time the hold runs out and the time of the extension. */
  extensionHours: number;
  /** How many times a hold may be extended. Zero means never. */
  maxExtensions: number;
  /**
   * Once this many holds of the same unit for the same household have run out
   * with nobody acting, matching stops proposing the pair until a person
   * allows it again. A hold placed under settings from before this existed
   * does not have it, and never stops a pair.
   */
  maxUnansweredHolds: number;
}

export const DEFAULT_PLACEMENT_POLICY: PlacementPolicy = {
  version: 'placement-2026-11-23.2',
  holdHours: 72,
  extensionHours: 72,
  maxExtensions: 2,
  maxUnansweredHolds: 2,
};

/** Throws if a policy is internally inconsistent. Call before using a policy supplied from outside. */
export function assertValidPlacementPolicy(policy: PlacementPolicy): void {
  const problems: string[] = [];
  if (!policy.version) problems.push('version is required');
  if (!(Number.isFinite(policy.holdHours) && policy.holdHours > 0)) problems.push('holdHours must be positive');
  if (!(Number.isFinite(policy.extensionHours) && policy.extensionHours > 0)) problems.push('extensionHours must be positive');
  if (!Number.isInteger(policy.maxExtensions) || policy.maxExtensions < 0) problems.push('maxExtensions must be a whole number, zero or more');
  if (!Number.isInteger(policy.maxUnansweredHolds) || policy.maxUnansweredHolds < 1) problems.push('maxUnansweredHolds must be a whole number, one or more');
  if (problems.length > 0) throw new Error(`invalid placement policy: ${problems.join('; ')}`);
}

const HOUR_MS = 3_600_000;

/** When a hold placed at `heldAt` runs out. */
export function holdExpiry(heldAt: Date, policy: PlacementPolicy): Date {
  return new Date(heldAt.getTime() + policy.holdHours * HOUR_MS);
}

/**
 * When a hold runs out after one more extension made at `now`. An extension of
 * a hold that has already run out, and that nobody has yet expired, counts
 * from `now`: the household gets the whole extension.
 */
export function extendedExpiry(expiresAt: Date, now: Date, policy: PlacementPolicy): Date {
  return new Date(Math.max(expiresAt.getTime(), now.getTime()) + policy.extensionHours * HOUR_MS);
}
