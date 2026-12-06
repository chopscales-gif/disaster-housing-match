import { describe, expect, it } from 'vitest';
import { adapterForFormat } from '../../../src/intake/adapters/index.js';
import { RECONCILIATION_FORMAT, reconciliationAdapter } from '../../../src/intake/adapters/reconciliation.js';
import { DEFAULT_RECONCILE_POLICY, dropIsTooLarge, identifiersChecksum } from '../../../src/intake/reconcile.js';

describe('a run that is missing too much', () => {
  const policy = DEFAULT_RECONCILE_POLICY;
  it('always allows a handful, however small the source', () => {
    expect(dropIsTooLarge(0, 0, policy)).toBe(false);
    expect(dropIsTooLarge(5, 5, policy)).toBe(false);
    expect(dropIsTooLarge(5, 6, policy)).toBe(false);
  });
  it('refuses more than a handful when it is more than the share', () => {
    expect(dropIsTooLarge(6, 6, policy)).toBe(true);
    expect(dropIsTooLarge(6, 29, policy)).toBe(true);
    expect(dropIsTooLarge(6, 30, policy)).toBe(false);
    expect(dropIsTooLarge(200, 1000, policy)).toBe(false);
    expect(dropIsTooLarge(201, 1000, policy)).toBe(true);
  });
  it('follows the policy it is given', () => {
    expect(dropIsTooLarge(1, 100, { version: 't', maxDropShare: 0, alwaysAllowedDrops: 0 })).toBe(true);
    expect(dropIsTooLarge(100, 100, { version: 't', maxDropShare: 1, alwaysAllowedDrops: 0 })).toBe(false);
  });
});

describe('the checksum of a run', () => {
  it('does not depend on order or repeats, and does depend on the identifiers', () => {
    expect(identifiersChecksum(['b', 'a', 'b'])).toBe(identifiersChecksum(['a', 'b']));
    expect(identifiersChecksum(['a', 'b'])).not.toBe(identifiersChecksum(['a', 'c']));
    expect(identifiersChecksum([])).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe('a listing missing from a run, as a record', () => {
  const payload = { listingId: 'F-1', runStartedAt: '2026-11-22T10:00:00.000Z', runFinishedAt: '2026-11-22T10:05:00.000Z', identifierCount: 41 };

  it('is found by its format and reads as the source saying gone, never the landlord', () => {
    expect(adapterForFormat(RECONCILIATION_FORMAT)).toBe(reconciliationAdapter);
    const parsed = reconciliationAdapter.parse(payload);
    expect(parsed).toEqual({
      ok: true,
      kind: 'removal',
      removal: {
        sourceRef: 'F-1',
        reason: 'the listing was not among the 41 the source held in its full run of 2026-11-22T10:00:00.000Z',
        byLandlord: false,
        notSeenSince: new Date('2026-11-22T10:00:00.000Z'),
      },
    });
  });

  it.each([
    { ...payload, listingId: '' },
    { ...payload, runStartedAt: 'yesterday' },
    { ...payload, identifierCount: -1 },
    { ...payload, withdraw: true },
    { listingId: 'F-1' },
  ])('refuses %o', (bad) => {
    expect(reconciliationAdapter.parse(bad).ok).toBe(false);
  });
});
