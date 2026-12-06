import { describe, expect, it } from 'vitest';
import { assertValidPlacementPolicy, DEFAULT_PLACEMENT_POLICY, extendedExpiry, holdExpiry } from '../../../src/placement/policy.js';

const at = (iso: string) => new Date(iso);

describe('placement policy', () => {
  it('accepts the default', () => {
    expect(() => assertValidPlacementPolicy(DEFAULT_PLACEMENT_POLICY)).not.toThrow();
  });

  it('names every problem with a bad policy', () => {
    expect(() => assertValidPlacementPolicy({ version: '', holdHours: 0, extensionHours: Number.NaN, maxExtensions: 1.5, maxUnansweredHolds: 0 }))
      .toThrow(/version is required; holdHours must be positive; extensionHours must be positive; maxExtensions must be a whole number, zero or more; maxUnansweredHolds must be a whole number, one or more/);
    expect(() => assertValidPlacementPolicy({ ...DEFAULT_PLACEMENT_POLICY, maxUnansweredHolds: 1.5 })).toThrow(/maxUnansweredHolds/);
    expect(() => assertValidPlacementPolicy({ ...DEFAULT_PLACEMENT_POLICY, maxUnansweredHolds: 1 })).not.toThrow();
    expect(() => assertValidPlacementPolicy({ ...DEFAULT_PLACEMENT_POLICY, holdHours: Number.POSITIVE_INFINITY })).toThrow(/holdHours/);
    expect(() => assertValidPlacementPolicy({ ...DEFAULT_PLACEMENT_POLICY, maxExtensions: -1 })).toThrow(/maxExtensions/);
    expect(() => assertValidPlacementPolicy({ ...DEFAULT_PLACEMENT_POLICY, maxExtensions: 0 })).not.toThrow();
  });

  it('runs a hold out the stated number of hours after it is placed', () => {
    expect(holdExpiry(at('2026-11-21T12:00:00Z'), DEFAULT_PLACEMENT_POLICY)).toEqual(at('2026-11-24T12:00:00Z'));
    expect(holdExpiry(at('2026-11-21T12:00:00Z'), { ...DEFAULT_PLACEMENT_POLICY, holdHours: 1.5 })).toEqual(at('2026-11-21T13:30:00Z'));
  });

  it('adds an extension to the time left while the hold is running', () => {
    expect(extendedExpiry(at('2026-11-24T12:00:00Z'), at('2026-11-23T00:00:00Z'), DEFAULT_PLACEMENT_POLICY)).toEqual(at('2026-11-27T12:00:00Z'));
  });

  it('counts an extension of a hold that has run out from the time of the extension', () => {
    expect(extendedExpiry(at('2026-11-24T12:00:00Z'), at('2026-11-25T09:00:00Z'), DEFAULT_PLACEMENT_POLICY)).toEqual(at('2026-11-28T09:00:00Z'));
  });
});
