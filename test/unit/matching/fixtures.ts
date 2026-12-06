import type { Household, Unit } from '../../../src/domain/types.js';

export const NOW = new Date('2026-11-21T12:00:00Z');
export const DISASTER = 'disaster-a';

/** A unit that passes every check for the default household under the default policy. */
export function unit(overrides: Partial<Unit> = {}): Unit {
  return {
    id: 'unit-1',
    disasterId: DISASTER,
    location: { lat: 35, lon: -90 },
    bedrooms: 2,
    monthlyRentCents: 150_000,
    fmrCents: 150_000,
    petsAllowed: [],
    accessibility: {},
    programFit: 'direct_lease',
    status: 'available',
    rentApprovalGranted: 'none',
    lastConfirmedAt: new Date('2026-11-21T06:00:00Z'),
    utilitiesIncluded: ['electricity', 'gas', 'sewer', 'trash', 'water'],
    availableFrom: null,
    minLeaseMonths: null,
    insideDeclaredArea: true,
    insideCommutePerimeter: true,
    ...overrides,
  };
}

export function household(overrides: Partial<Household> = {}): Household {
  return {
    caseId: 'case-1',
    disasterId: DISASTER,
    householdSize: 3,
    requiredAccessibility: [],
    pets: [],
    anchors: [],
    priorityTier: 1,
    registeredAt: new Date('2026-11-01T00:00:00Z'),
    ...overrides,
  };
}
