/**
 * Fair Market Rent for a bedroom count, from an area's published rates for
 * zero to four bedrooms (in cents, in that order).
 *
 * HUD publishes rates only up to four bedrooms. For larger units: "HUD derives
 * FMRs for units with more than four bedrooms by adding 15 percent to the
 * four-bedroom FMR for each extra bedroom" (FY 2027 FMR notice, 91 FR 56156,
 * September 1, 2026). The notice does not say how to round; this rounds to
 * the nearest cent.
 */
/**
 * The HUD fiscal year whose Fair Market Rents are in force on a date. Fiscal
 * year N runs from October 1 of year N-1: FMRs are published "to be effective
 * October 1 of each year" (24 CFR 888.115(a)), and the FY 2027 notice gives
 * "Effective Date of FY 2027 FMRs: October 1, 2026" (91 FR 56156).
 *
 * The date is read in US Eastern time. HUD does not name a time zone; this is
 * our choice, and it only matters for a few hours around October 1.
 */
export function fiscalYearInForce(asOf: Date): number {
  if (Number.isNaN(asOf.getTime())) throw new Error('asOf must be a valid date');
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', year: 'numeric', month: 'numeric' }).formatToParts(asOf);
  const read = (type: string): number => Number(parts.find((p) => p.type === type)!.value);
  return read('month') >= 10 ? read('year') + 1 : read('year');
}

export function fmrForBedrooms(ratesCents: readonly number[], bedrooms: number): number {
  if (ratesCents.length !== 5) throw new Error('an FMR area must have exactly five rates (zero to four bedrooms)');
  if (!Number.isInteger(bedrooms) || bedrooms < 0) throw new Error('bedrooms must be a whole number');
  if (bedrooms <= 4) return ratesCents[bedrooms]!;
  // Integer arithmetic: 15% of the four-bedroom rate per extra bedroom.
  return Math.round((ratesCents[4]! * (100 + 15 * (bedrooms - 4))) / 100);
}
