import { describe, expect, it } from 'vitest';
import { NO_DETAILS } from '../../../src/domain/details.js';
import type { CanonicalListing } from '../../../src/intake/canonical.js';
import { describeChange, diffMaster, statedBy, type HeldListing } from '../../../src/intake/updates.js';
import type { Master } from '../../../src/registry/master.js';

const ADDRESS = '12 Oak Street, Exampleville, TN 38000';

function held(overrides: Partial<HeldListing> = {}): HeldListing {
  return {
    addressText: ADDRESS,
    bedrooms: 2,
    monthlyRentCents: 110_000,
    fmrCents: 110_000,
    fmrAreaId: 'area-1',
    petsAllowed: ['dog'],
    accessibility: { ramp: { present: true, evidence: 'landlord_attested' } },
    propertyUse: 'vacation_rental',
    programFit: 'direct_lease',
    rentApprovalGranted: 'none',
    landlordId: 'landlord-1',
    details: NO_DETAILS,
    ...overrides,
  };
}

function listing(overrides: Partial<CanonicalListing> = {}): CanonicalListing {
  return {
    sourceRef: 'sub-1',
    address: { line1: '12 Oak Street', unit: null, city: 'Exampleville', state: 'TN', postalCode: '38000' },
    location: null,
    bedrooms: 2,
    monthlyRentCents: 110_000,
    petsAllowed: ['dog'],
    accessibility: { ramp: { present: true, evidence: 'landlord_attested' } },
    propertyUse: 'vacation_rental',
    contact: null,
    landlordStatedVacant: true,
    details: NO_DETAILS,
    extra: {},
    ...overrides,
  };
}

/** The unit its links give. By default, exactly what is held. */
function master(overrides: Partial<Master> = {}): Master {
  return {
    addressText: ADDRESS,
    address: { line1: '12 Oak Street', unit: null, city: 'Exampleville', state: 'TN', postalCode: '38000' },
    bedrooms: 2,
    monthlyRentCents: 110_000,
    petsAllowed: ['dog'],
    accessibility: { ramp: { present: true, evidence: 'landlord_attested' } },
    propertyUse: 'vacation_rental',
    landlordId: 'landlord-1',
    details: NO_DETAILS,
    origins: {},
    ...overrides,
  };
}

const same = { fmrCents: 110_000, fmrAreaId: 'area-1', programFit: 'direct_lease' } as const;
const fields = (changes: { field: string }[]) => changes.map((c) => c.field);

describe('statedBy', () => {
  it('keeps the facts a unit holds, with the address as one line and in parts', () => {
    expect(statedBy(listing({ details: { ...NO_DETAILS, bathrooms: 1.5 } }))).toEqual({
      address: { line1: '12 Oak Street', unit: null, city: 'Exampleville', state: 'TN', postalCode: '38000' },
      addressText: ADDRESS,
      bedrooms: 2,
      monthlyRentCents: 110_000,
      petsAllowed: ['dog'],
      accessibility: { ramp: { present: true, evidence: 'landlord_attested' } },
      propertyUse: 'vacation_rental',
      details: { ...NO_DETAILS, bathrooms: 1.5 },
    });
  });

  it('leaves out the contact, the vacancy statement, the location and the fields with no place', () => {
    const stated = statedBy(listing({ extra: { Remarks: 'new paint' }, location: { lat: 35, lon: -89 } }));
    expect(Object.keys(stated).sort()).toEqual(['accessibility', 'address', 'addressText', 'bedrooms', 'details', 'monthlyRentCents', 'petsAllowed', 'propertyUse']);
  });

  it('says the same thing whatever order the record lists pets and utilities in', () => {
    const one = statedBy(listing({ petsAllowed: ['dog', 'cat', 'dog'], details: { ...NO_DETAILS, utilitiesIncluded: ['water', 'gas'] } }));
    const two = statedBy(listing({ petsAllowed: ['cat', 'dog'], details: { ...NO_DETAILS, utilitiesIncluded: ['gas', 'water'] } }));
    expect(JSON.stringify(one)).toBe(JSON.stringify(two));
  });
});

describe('diffMaster', () => {
  it('finds nothing when the links give the unit as it stands', () => {
    expect(diffMaster(held(), master(), same)).toEqual([]);
  });

  it('ignores the order and repetition of pets', () => {
    expect(diffMaster(held({ petsAllowed: ['dog', 'cat', 'dog'] }), master({ petsAllowed: ['cat', 'dog'] }), same)).toEqual([]);
  });

  it('ignores the order of accessibility features and of the keys within one', () => {
    const stored = { ramp: { present: true, evidence: 'unverified' }, grab_bars: { evidence: 'unverified', present: false } } as HeldListing['accessibility'];
    const given = { grab_bars: { present: false, evidence: 'unverified' }, ramp: { evidence: 'unverified', present: true } } as Master['accessibility'];
    expect(diffMaster(held({ accessibility: stored }), master({ accessibility: given }), same)).toEqual([]);
  });

  it('reports a lower rent with the value before and after, and leaves an approval alone', () => {
    const changes = diffMaster(held({ rentApprovalGranted: 'regional' }), master({ monthlyRentCents: 100_000 }), same);
    expect(changes).toEqual([{ field: 'monthlyRentCents', from: 110_000, to: 100_000 }]);
  });

  it('takes back a rent approval when the rent rises', () => {
    const changes = diffMaster(held({ rentApprovalGranted: 'regional' }), master({ monthlyRentCents: 120_000 }), same);
    expect(changes).toEqual([
      { field: 'monthlyRentCents', from: 110_000, to: 120_000 },
      { field: 'rentApprovalGranted', from: 'regional', to: 'none' },
    ]);
  });

  it('takes back a rent approval when the rent limit falls', () => {
    const changes = diffMaster(held({ rentApprovalGranted: 'headquarters' }), master({ bedrooms: 1 }), { ...same, fmrCents: 90_000 });
    expect(fields(changes)).toEqual(['bedrooms', 'fmrCents', 'rentApprovalGranted']);
  });

  it('reports the rent area when the limit now comes from a different one', () => {
    const changes = diffMaster(held(), master({ bedrooms: 1 }), { ...same, fmrCents: 90_000, fmrAreaId: 'area-2' });
    expect(changes).toContainEqual({ field: 'fmrAreaId', from: 'area-1', to: 'area-2' });
    expect(describeChange({ field: 'fmrAreaId', from: 'area-1', to: 'area-2' })).toBe('Fair Market Rent area or data');
  });

  it('does not report an approval change when none was given', () => {
    expect(fields(diffMaster(held(), master({ monthlyRentCents: 120_000 }), same))).toEqual(['monthlyRentCents']);
  });

  it('reports a property use change together with the program fit it leads to', () => {
    const changes = diffMaster(held(), master({ propertyUse: 'general_rental' }), { ...same, programFit: 'rental_assistance_referral' });
    expect(changes).toEqual([
      { field: 'propertyUse', from: 'vacation_rental', to: 'general_rental' },
      { field: 'programFit', from: 'direct_lease', to: 'rental_assistance_referral' },
    ]);
  });

  it('reports accessibility as a whole, before and after', () => {
    const stored = { ramp: { present: false, evidence: 'inspected' } } as const;
    const given = { ramp: { present: false, evidence: 'inspected' }, grab_bars: { present: true, evidence: 'landlord_attested' } } as const;
    expect(diffMaster(held({ accessibility: stored }), master({ accessibility: given }), same)).toEqual([
      {
        field: 'accessibility',
        from: { ramp: { present: false, evidence: 'inspected' } },
        to: { grab_bars: { present: true, evidence: 'landlord_attested' }, ramp: { present: false, evidence: 'inspected' } },
      },
    ]);
  });

  it('reports a new landlord, and one taken away', () => {
    expect(diffMaster(held(), master({ landlordId: 'landlord-2' }), same)).toEqual([{ field: 'landlordId', from: 'landlord-1', to: 'landlord-2' }]);
    expect(diffMaster(held({ landlordId: null }), master({ landlordId: 'landlord-2' }), same)).toEqual([{ field: 'landlordId', from: null, to: 'landlord-2' }]);
  });

  it('reports a detail stated for the first time, changed, and no longer stated', () => {
    const before = { ...NO_DETAILS, bathrooms: 1.5, furnished: 'furnished', yearBuilt: 1990 } as const;
    const after = { ...NO_DETAILS, bathrooms: 2, livingAreaSqft: 900, yearBuilt: 1990 } as const;
    expect(diffMaster(held({ details: before }), master({ details: after }), same)).toEqual([
      { field: 'bathrooms', from: 1.5, to: 2 },
      { field: 'livingAreaSqft', from: null, to: 900 },
      { field: 'furnished', from: 'furnished', to: null },
    ]);
  });

  it('ignores the order of utilities, and tells "none" from "not stated"', () => {
    const stored: HeldListing['details'] = { ...NO_DETAILS, utilitiesIncluded: ['water', 'gas'] };
    expect(diffMaster(held({ details: stored }), master({ details: { ...NO_DETAILS, utilitiesIncluded: ['gas', 'water'] } }), same)).toEqual([]);
    expect(diffMaster(held(), master({ details: { ...NO_DETAILS, utilitiesIncluded: [] } }), same)).toEqual([
      { field: 'utilitiesIncluded', from: null, to: [] },
    ]);
  });

  it('does not treat a change of where a value came from as a change to the unit', () => {
    const origins = { bedrooms: { sourceId: 's', sourceRef: 'r', rawRecordId: null, at: '2026-11-21T12:00:00.000Z' } };
    expect(diffMaster(held(), master({ origins }), same)).toEqual([]);
  });

  it('reports a reworded address', () => {
    expect(fields(diffMaster(held(), master({ addressText: '12 Oak St, Exampleville, TN 38000' }), same))).toEqual(['addressText']);
  });
});

describe('describeChange', () => {
  it('puts money in dollars', () => {
    expect(describeChange({ field: 'monthlyRentCents', from: 110_000, to: 99_950 })).toBe('monthly rent $1,100.00 to $999.50');
  });

  it('describes a detail, saying when it was not stated', () => {
    expect(describeChange({ field: 'bathrooms', from: null, to: 1.5 })).toBe('bathrooms not stated to 1.5');
    expect(describeChange({ field: 'utilitiesIncluded', from: ['gas', 'water'], to: [] })).toBe('utilities in the rent gas, water to none');
  });

  it('says "none" for an empty pet list', () => {
    expect(describeChange({ field: 'petsAllowed', from: ['dog'], to: [] })).toBe('pets accepted dog to none');
  });
});
