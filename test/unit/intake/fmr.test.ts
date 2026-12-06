import { describe, expect, it } from 'vitest';
import { fiscalYearInForce, fmrForBedrooms } from '../../../src/intake/fmr.js';

const rates = [80_000, 90_000, 110_000, 150_000, 180_000];

describe('fiscalYearInForce', () => {
  it.each([
    ['2026-09-30T12:00:00Z', 2026],
    ['2026-10-01T12:00:00Z', 2027],
    ['2026-11-21T12:00:00Z', 2027],
    ['2027-01-01T00:00:00Z', 2027],
    ['2027-09-30T23:00:00Z', 2027],
    ['2027-10-01T12:00:00Z', 2028],
  ])('on %s the fiscal year in force is %i', (date, year) => {
    expect(fiscalYearInForce(new Date(date))).toBe(year);
  });

  it('turns over at midnight in Washington, not at midnight UTC', () => {
    expect(fiscalYearInForce(new Date('2026-10-01T03:59:59Z'))).toBe(2026);
    expect(fiscalYearInForce(new Date('2026-10-01T04:00:00Z'))).toBe(2027);
  });

  it('refuses a date that is not a date', () => {
    expect(() => fiscalYearInForce(new Date('nonsense'))).toThrow(/valid date/);
  });
});

describe('fmrForBedrooms', () => {
  it('returns the published rate up to four bedrooms', () => {
    expect([0, 1, 2, 3, 4].map((b) => fmrForBedrooms(rates, b))).toEqual(rates);
  });

  it('adds 15 percent of the four-bedroom rate for each extra bedroom', () => {
    expect(fmrForBedrooms(rates, 5)).toBe(207_000);
    expect(fmrForBedrooms(rates, 6)).toBe(234_000);
  });

  it('refuses bad input', () => {
    expect(() => fmrForBedrooms([1, 2, 3], 1)).toThrow();
    expect(() => fmrForBedrooms(rates, -1)).toThrow();
    expect(() => fmrForBedrooms(rates, 1.5)).toThrow();
  });
});
