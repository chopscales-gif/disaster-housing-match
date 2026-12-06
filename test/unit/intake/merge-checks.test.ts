import { describe, expect, it } from 'vitest';
import { checkMerge, DEFAULT_MERGE_POLICY, type Compared } from '../../../src/intake/merge-checks.js';

const unit = (o: Partial<Compared> = {}): Compared => ({ bedrooms: 2, bathrooms: 1.5, livingAreaSqft: 1000, monthlyRentCents: 100_000, ...o });
const result = (checks: ReturnType<typeof checkMerge>, name: string) => checks.checks.find((c) => c.check === name)!.result;

describe('checkMerge', () => {
  it('passes a record that agrees on everything, and keeps what was compared', () => {
    const checks = checkMerge(unit(), unit(), 12);
    expect(checks.failures).toEqual([]);
    expect(checks.policyVersion).toBe(DEFAULT_MERGE_POLICY.version);
    expect(checks.checks).toEqual([
      { check: 'location', result: 'agrees', unit: 0, record: 12 },
      { check: 'bedrooms', result: 'agrees', unit: 2, record: 2 },
      { check: 'bathrooms', result: 'agrees', unit: 1.5, record: 1.5 },
      { check: 'livingArea', result: 'agrees', unit: 1000, record: 1000 },
    ]);
    expect(checks.rent).toEqual({ unitCents: 100_000, recordCents: 100_000, apart: false });
  });

  it('stops a record with a different bedroom count', () => {
    const checks = checkMerge(unit(), unit({ bedrooms: 3 }), 0);
    expect(checks.failures).toEqual(['the unit\'s bedroom count is 2 and the record says 3']);
  });

  it('stops a record with a different bathroom count', () => {
    expect(checkMerge(unit(), unit({ bathrooms: 2 }), 0).failures).toEqual(['the unit\'s bathroom count is 1.5 and the record says 2']);
  });

  it('does not compare bathrooms or living area when either side does not state them', () => {
    const checks = checkMerge(unit({ bathrooms: null }), unit({ livingAreaSqft: null }), 0);
    expect(checks.failures).toEqual([]);
    expect(result(checks, 'bathrooms')).toBe('not_compared');
    expect(result(checks, 'livingArea')).toBe('not_compared');
  });

  it('takes living areas within 10% of the larger as agreeing, and no further', () => {
    expect(checkMerge(unit(), unit({ livingAreaSqft: 900 }), 0).failures).toEqual([]);
    expect(checkMerge(unit({ livingAreaSqft: 900 }), unit(), 0).failures).toEqual([]);
    expect(checkMerge(unit(), unit({ livingAreaSqft: 899 }), 0).failures).toEqual(["the unit's living area is 1000 sq ft and the record says 899"]);
  });

  it('stops a record whose map location is too far from the unit', () => {
    expect(checkMerge(unit(), unit(), 250).failures).toEqual([]);
    expect(checkMerge(unit(), unit(), 251).failures).toEqual(['the map locations are 251 m apart']);
  });

  it('reports every check that fails', () => {
    expect(checkMerge(unit(), unit({ bedrooms: 1, bathrooms: 1 }), 400).failures).toHaveLength(3);
  });

  it('notes a rent more than 10% of the higher apart, and never stops the join for it', () => {
    expect(checkMerge(unit(), unit({ monthlyRentCents: 90_000 }), 0).rent.apart).toBe(false);
    const far = checkMerge(unit(), unit({ monthlyRentCents: 89_999 }), 0);
    expect(far.rent).toEqual({ unitCents: 100_000, recordCents: 89_999, apart: true });
    expect(far.failures).toEqual([]);
    expect(checkMerge(unit({ monthlyRentCents: 50_000 }), unit(), 0).rent.apart).toBe(true);
  });

  it('follows the policy it is given', () => {
    const strict = { ...DEFAULT_MERGE_POLICY, version: 'test', sameUnitMaxMeters: 10 };
    const checks = checkMerge(unit(), unit(), 12, strict);
    expect(checks.policyVersion).toBe('test');
    expect(checks.failures).toEqual(['the map locations are 12 m apart']);
  });

  it('does not compare the location of a record that has none', () => {
    const checks = checkMerge(unit(), unit(), null);
    expect(checks.failures).toEqual([]);
    expect(checks.checks[0]).toEqual({ check: 'location', result: 'not_compared', unit: 0, record: null });
  });
});
