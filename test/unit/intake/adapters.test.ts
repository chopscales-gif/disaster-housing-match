import { describe, expect, it } from 'vitest';
import { NO_DETAILS } from '../../../src/domain/details.js';
import { landlordEntryAdapter } from '../../../src/intake/adapters/landlord-entry.js';
import { resoAdapter } from '../../../src/intake/adapters/reso.js';
import { syntheticResoRecord } from '../../../src/intake/synthetic/reso-feed.js';

function submission(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    submissionId: 'sub-1',
    address: { line1: '12 Oak Street', unit: ' 4B ', city: 'Exampleville', state: 'tn', postalCode: '38000' },
    location: { lat: 35, lon: -90 },
    bedrooms: 2,
    monthlyRentDollars: 1850.5,
    petsAllowed: ['dog', 'dog'],
    propertyUse: 'vacation_rental',
    accessibilityAnswers: { ramp: true, roll_in_shower: false },
    contact: { displayName: 'Synthetic Owner', email: ' Owner@Example.invalid ', phone: '+1 (555) 010-0100', preferredChannel: 'text' },
    vacantNow: true,
    ...overrides,
  };
}

function listing(result: ReturnType<typeof resoAdapter.parse>) {
  if (!result.ok) throw new Error(result.reasons.join('; '));
  if (result.kind !== 'listing') throw new Error('expected a listing, got a removal');
  return result.listing;
}

function removal(result: ReturnType<typeof resoAdapter.parse>) {
  if (!result.ok) throw new Error(result.reasons.join('; '));
  if (result.kind !== 'removal') throw new Error('expected a removal, got a listing');
  return result.removal;
}

describe('landlord entry adapter', () => {
  it('leaves every detail as not stated when the landlord gave none', () => {
    const l = listing(landlordEntryAdapter.parse(submission()));
    expect(l.details).toEqual(NO_DETAILS);
    expect(l.extra).toEqual({});
  });

  it('reads the details the landlord gave', () => {
    const l = listing(landlordEntryAdapter.parse(submission({
      bathrooms: 1.5, livingAreaSqft: 940, availableFrom: '2026-12-01', minLeaseMonths: 6, furnished: 'partially',
      utilitiesIncluded: ['water', 'gas', 'water'], parkingSpaces: 0, floorLevel: 3, propertyType: 'condo', yearBuilt: 1998,
    })));
    expect(l.details).toEqual({
      bathrooms: 1.5, livingAreaSqft: 940, availableFrom: '2026-12-01', minLeaseMonths: 6, furnished: 'partially',
      utilitiesIncluded: ['gas', 'water'], parkingSpaces: 0, floorLevel: 3, propertyType: 'condo', yearBuilt: 1998,
    });
  });

  it('tells "no utilities in the rent" from "not stated"', () => {
    expect(listing(landlordEntryAdapter.parse(submission({ utilitiesIncluded: [] }))).details.utilitiesIncluded).toEqual([]);
    expect(listing(landlordEntryAdapter.parse(submission({ utilitiesIncluded: null }))).details.utilitiesIncluded).toBeNull();
  });

  it.each([
    ['bathrooms', 1.25], ['bathrooms', -1], ['livingAreaSqft', 0], ['livingAreaSqft', 800.5], ['availableFrom', '12/01/2026'],
    ['availableFrom', '2026-02-31'], ['minLeaseMonths', 0], ['furnished', 'yes'], ['utilitiesIncluded', ['cable']],
    ['parkingSpaces', -1], ['propertyType', 'castle'], ['yearBuilt', 98],
  ])('refuses %s given as %j', (field, value) => {
    expect(landlordEntryAdapter.parse(submission({ [field]: value })).ok).toBe(false);
  });

  it('passes on what the form has no field for, exactly as sent, at any depth', () => {
    const l = listing(landlordEntryAdapter.parse(submission({
      laundry: 'in unit',
      photos: [{ url: 'https://example.invalid/1.jpg', caption: null }],
      address: { line1: '12 Oak Street', city: 'Exampleville', state: 'TN', postalCode: '38000', county: 'Synthetic' },
      contact: { displayName: 'Synthetic Owner', email: 'o@example.invalid', phone: null, preferredChannel: 'email', bestTime: 'evenings' },
    })));
    expect(l.extra).toEqual({
      laundry: 'in unit',
      photos: [{ url: 'https://example.invalid/1.jpg', caption: null }],
      address: { county: 'Synthetic' },
      contact: { bestTime: 'evenings' },
    });
  });

  it('does not mistake a field named like a built-in for one it knows', () => {
    expect(listing(landlordEntryAdapter.parse(submission({ constructor: 'brick', toString: 'x' }))).extra).toEqual({ constructor: 'brick', toString: 'x' });
  });

  it('converts a submission', () => {
    const l = listing(landlordEntryAdapter.parse(submission()));
    expect(l).toMatchObject({
      sourceRef: 'sub-1',
      address: { line1: '12 Oak Street', unit: '4B', state: 'TN' },
      monthlyRentCents: 185_050,
      petsAllowed: ['dog'],
      propertyUse: 'vacation_rental',
      contact: { email: 'owner@example.invalid', phone: '15550100100', preferredChannel: 'text' },
      landlordStatedVacant: true,
    });
  });

  it('records answers as landlord attested, including "no"', () => {
    const l = listing(landlordEntryAdapter.parse(submission()));
    expect(l.accessibility).toEqual({
      ramp: { present: true, evidence: 'landlord_attested' },
      roll_in_shower: { present: false, evidence: 'landlord_attested' },
    });
  });

  it('refuses a submission with no way to reach the landlord on their chosen channel', () => {
    const result = landlordEntryAdapter.parse(
      submission({ contact: { displayName: 'Synthetic Owner', email: 'o@example.invalid', phone: null, preferredChannel: 'text' } }),
    );
    expect(result.ok).toBe(false);
  });

  it.each([
    ['zero rent', { monthlyRentDollars: 0 }],
    ['fractional bedrooms', { bedrooms: 1.5 }],
    ['unknown pet type', { petsAllowed: ['ferret'] }],
    ['unknown property use', { propertyUse: 'hotel' }],
    ['bad ZIP', { address: { line1: '12 Oak Street', city: 'Exampleville', state: 'TN', postalCode: '3800' } }],
    ['blank street', { address: { line1: '  ', city: 'Exampleville', state: 'TN', postalCode: '38000' } }],
    ['latitude out of range', { location: { lat: 95, lon: -90 } }],
  ])('refuses %s with a reason', (_name, overrides) => {
    const result = landlordEntryAdapter.parse(submission(overrides));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reasons.length).toBeGreaterThan(0);
  });

  it('leaves the location empty when the form gives only an address', () => {
    expect(listing(landlordEntryAdapter.parse(submission())).location).toEqual({ lat: 35, lon: -90 });
    expect(listing(landlordEntryAdapter.parse(submission({ location: undefined }))).location).toBeNull();
    expect(listing(landlordEntryAdapter.parse(submission({ location: null }))).location).toBeNull();
  });

  it('refuses things that are not records at all', () => {
    for (const junk of [null, undefined, 'text', 42, []]) expect(landlordEntryAdapter.parse(junk).ok).toBe(false);
  });

  it('reads a withdrawal as a removal on the landlord\'s own word', () => {
    expect(removal(landlordEntryAdapter.parse({ submissionId: 'sub-1', withdraw: true }))).toEqual({
      sourceRef: 'sub-1', reason: 'the landlord withdrew the unit', byLandlord: true,
    });
    expect(removal(landlordEntryAdapter.parse({ submissionId: 'sub-1', withdraw: true, reason: ' Sold the house ' })).reason).toBe(
      'the landlord withdrew the unit: Sold the house',
    );
  });

  it('reads the identifier of a withdrawal the way it reads a submission\'s', () => {
    expect(removal(landlordEntryAdapter.parse({ submissionId: ' sub-1 ', withdraw: true })).sourceRef).toBe('sub-1');
    expect(listing(landlordEntryAdapter.parse(submission({ submissionId: ' sub-1 ' }))).sourceRef).toBe('sub-1');
    expect(landlordEntryAdapter.parse({ submissionId: '   ', withdraw: true }).ok).toBe(false);
  });

  it('reads a ten-digit phone as a United States number', () => {
    const withPhone = (phone: string) =>
      landlordEntryAdapter.parse(submission({ contact: { displayName: 'Synthetic Owner', email: null, phone, preferredChannel: 'text' } }));
    expect(listing(withPhone('(555) 010-0100')).contact?.phone).toBe('15550100100');
    expect(listing(withPhone('+1 555 010 0100')).contact?.phone).toBe('15550100100');
    expect(withPhone('010-0100').ok).toBe(false);
  });

  it('refuses a withdrawal that is not a plain yes or names no submission', () => {
    expect(landlordEntryAdapter.parse({ submissionId: 'sub-1', withdraw: false }).ok).toBe(false);
    expect(landlordEntryAdapter.parse({ submissionId: 'sub-1', withdraw: 'yes' }).ok).toBe(false);
    expect(landlordEntryAdapter.parse({ withdraw: true }).ok).toBe(false);
    expect(landlordEntryAdapter.parse(submission({ withdraw: false })).ok).toBe(false);
    expect(landlordEntryAdapter.parse(submission({ withdraw: true })).ok).toBe(false);
  });
});

describe('RESO adapter', () => {
  describe('details', () => {
    const details = (overrides: Record<string, unknown>) => listing(resoAdapter.parse(syntheticResoRecord(1, overrides))).details;

    it('leaves every detail as not stated when the feed gives none', () => {
      expect(details({})).toEqual(NO_DETAILS);
    });

    it('reads the details whose meaning is certain', () => {
      expect(details({
        BathroomsFull: 2, BathroomsHalf: 1, LivingArea: 1180.4, LivingAreaUnits: 'Square Feet', AvailabilityDate: '2026-12-15',
        LeaseTerm: '12 Months', Furnished: 'Unfurnished', OwnerPays: ['Water', 'Trash Collection', 'Taxes'], ParkingTotal: 2,
        PropertySubType: 'Condominium', YearBuilt: 2004, EntryLevel: 2,
      })).toEqual({
        bathrooms: 2.5, livingAreaSqft: 1180, availableFrom: '2026-12-15', minLeaseMonths: 12, furnished: 'unfurnished',
        utilitiesIncluded: ['trash', 'water'], parkingSpaces: 2, floorLevel: null, propertyType: 'condo', yearBuilt: 2004,
      });
    });

    it('counts bathrooms from full and half baths only', () => {
      expect(details({ BathroomsFull: 1 }).bathrooms).toBe(1);
      expect(details({ BathroomsFull: 1, BathroomsHalf: 0, BathroomsThreeQuarter: 0 }).bathrooms).toBe(1);
      expect(details({ BathroomsFull: 0, BathroomsHalf: 1 }).bathrooms).toBe(0.5);
    });

    it.each([
      ['only the simple count is given', { BathroomsTotalInteger: 3 }],
      ['only half baths are given', { BathroomsHalf: 1 }],
      ['there is a three-quarter bath', { BathroomsFull: 1, BathroomsThreeQuarter: 1 }],
      ['there is a one-quarter bath', { BathroomsFull: 1, BathroomsOneQuarter: 1 }],
      ['partial baths are given', { BathroomsFull: 1, BathroomsPartial: 1 }],
      ['a count is not a whole number', { BathroomsFull: 1.5 }],
      ['a count is text', { BathroomsFull: '2' }],
    ])('does not state bathrooms when %s', (_, fields) => {
      expect(details(fields).bathrooms).toBeNull();
    });

    it('reads living area only when the feed says it is in square feet', () => {
      expect(details({ LivingArea: 900 }).livingAreaSqft).toBeNull();
      expect(details({ LivingArea: 90, LivingAreaUnits: 'Square Meters' }).livingAreaSqft).toBeNull();
      expect(details({ LivingArea: 0, LivingAreaUnits: 'Square Feet' }).livingAreaSqft).toBeNull();
    });

    it.each([
      ['Month To Month', 1], ['3 Months', 3], ['6 Months', 6], ['9 Months', 9], ['24 Months', 24],
      ['Negotiable', null], ['None', null], ['Other', null], ['Renewal Option', null], ['Short Term Lease', null], ['Weekly', null],
    ])('reads LeaseTerm "%s" as %j months', (term, months) => {
      expect(details({ LeaseTerm: term }).minLeaseMonths).toBe(months);
    });

    it.each([['Furnished', 'furnished'], ['Partially', 'partially'], ['Negotiable', null], ['Local Value', null]])(
      'reads Furnished "%s" as %j',
      (value, expected) => { expect(details({ Furnished: value }).furnished).toBe(expected); },
    );

    it('reads what the owner pays as the utilities in the rent', () => {
      expect(details({ OwnerPays: ['Electricity', 'Gas', 'Sewer', 'Internet'] }).utilitiesIncluded).toEqual(['electricity', 'gas', 'internet', 'sewer']);
      expect(details({ OwnerPays: ['None'] }).utilitiesIncluded).toEqual([]);
      expect(details({ OwnerPays: [] }).utilitiesIncluded).toEqual([]);
    });

    it.each([['All Utilities'], ['See Remarks'], ['Other']])('does not state utilities when the owner pays "%s"', (value) => {
      expect(details({ OwnerPays: ['Water', value] }).utilitiesIncluded).toBeNull();
    });

    it.each([
      ['Single Family Residence', 'house'], ['Apartment', 'apartment'], ['Townhouse', 'townhouse'], ['Duplex', 'duplex'],
      ['Manufactured Home', 'manufactured_home'], ['Manufactured On Land', 'manufactured_home'], ['Triplex', 'other'],
      ['Mobile Home', 'other'], ['Office', null], ['Local Value', null], ['constructor', null],
    ])('reads PropertySubType "%s" as %j', (value, expected) => {
      expect(details({ PropertySubType: value }).propertyType).toBe(expected);
    });

    it('never refuses a record over a detail it cannot read', () => {
      expect(details({
        BathroomsFull: 'two', LivingArea: 'large', LivingAreaUnits: 7, AvailabilityDate: '2026-12-15T00:00:00Z', LeaseTerm: 12,
        Furnished: true, OwnerPays: 'Water', ParkingTotal: 1.5, PropertySubType: ['Condominium'], YearBuilt: '2004',
      })).toEqual(NO_DETAILS);
    });
  });

  describe('what it passes on as sent', () => {
    const extra = (overrides: Record<string, unknown>) => listing(resoAdapter.parse(syntheticResoRecord(1, overrides))).extra;

    it('passes on every field it does not read', () => {
      expect(extra({ PublicRemarks: 'Synthetic remarks.', Media: [{ MediaURL: 'https://example.invalid/1.jpg' }], EntryLevel: 2, TenantPays: ['Gas'] })).toMatchObject({
        PublicRemarks: 'Synthetic remarks.', Media: [{ MediaURL: 'https://example.invalid/1.jpg' }], EntryLevel: 2, TenantPays: ['Gas'],
      });
    });

    it('passes on the fields it reads by interpreting them', () => {
      expect(extra({
        PetsAllowed: ['Call', 'Local Pet Rule'], AccessibilityFeatures: ['Accessible Kitchen', 'Visitor Bathroom'], UnparsedAddress: '101 Synthetic Street, Exampleville',
        BathroomsFull: 1, BathroomsThreeQuarter: 1, LivingArea: 1180.4, LivingAreaUnits: 'Square Feet', LeaseTerm: 'Negotiable', OwnerPays: ['All Utilities'],
      })).toEqual({
        PetsAllowed: ['Call', 'Local Pet Rule'], AccessibilityFeatures: ['Accessible Kitchen', 'Visitor Bathroom'], UnparsedAddress: '101 Synthetic Street, Exampleville',
        BathroomsFull: 1, BathroomsThreeQuarter: 1, LivingArea: 1180.4, LivingAreaUnits: 'Square Feet', LeaseTerm: 'Negotiable', OwnerPays: ['All Utilities'],
      });
    });

    it('does not repeat the fields the listing carries exactly', () => {
      expect(extra({ PetsAllowed: null, AccessibilityFeatures: null })).toEqual({});
    });

    it('passes on the agent fields only when no contact could be made from them', () => {
      expect(extra({ ListAgentEmail: null })).toEqual({ PetsAllowed: ['Cats OK'], AccessibilityFeatures: [], ListAgentFullName: 'Synthetic Agent 1' });
    });
  });

  it('converts an active lease listing', () => {
    const l = listing(resoAdapter.parse(syntheticResoRecord(3)));
    expect(l).toMatchObject({
      sourceRef: 'SYN-3',
      address: { line1: '103 Synthetic Street', unit: null, city: 'Exampleville', state: 'TN', postalCode: '38000' },
      bedrooms: 4,
      monthlyRentCents: 147_500,
      petsAllowed: ['cat'],
      propertyUse: 'general_rental',
      contact: { displayName: 'Synthetic Agent 3', email: 'agent3@example.invalid', phone: null, preferredChannel: 'email' },
      landlordStatedVacant: false,
    });
  });

  it('refuses a record that is not a lease listing, whatever its status', () => {
    expect(resoAdapter.parse(syntheticResoRecord(1, { PropertyType: 'Residential' })).ok).toBe(false);
    expect(resoAdapter.parse(syntheticResoRecord(1, { PropertyType: 'Residential', StandardStatus: 'Closed' })).ok).toBe(false);
  });

  it.each(['Pending', 'Closed', 'Withdrawn', 'Expired', 'Canceled', 'Hold'])('reads a lease listing with status %s as a removal', (status) => {
    expect(removal(resoAdapter.parse(syntheticResoRecord(1, { StandardStatus: status })))).toEqual({
      sourceRef: 'SYN-1', reason: `the feed reports StandardStatus "${status}"`, byLandlord: false,
    });
  });

  it('reads a removal that carries nothing but the key and the status', () => {
    expect(removal(resoAdapter.parse({ ListingKey: 'SYN-1', StandardStatus: 'Closed' })).sourceRef).toBe('SYN-1');
    expect(resoAdapter.parse({ StandardStatus: 'Closed' }).ok).toBe(false);
    expect(resoAdapter.parse({ ListingKey: 'SYN-1' }).ok).toBe(false);
  });

  it('still needs the whole record for an active listing', () => {
    expect(resoAdapter.parse({ ListingKey: 'SYN-1', StandardStatus: 'Active' }).ok).toBe(false);
    expect(resoAdapter.parse({ ListingKey: 'SYN-1', StandardStatus: 'Active', PropertyType: 'Residential Lease' }).ok).toBe(false);
  });

  it('records feed accessibility claims as unverified and ignores values it cannot place', () => {
    const l = listing(resoAdapter.parse(syntheticResoRecord(1, { AccessibilityFeatures: ['Accessible Kitchen', 'Something Local'] })));
    expect(l.accessibility).toEqual({ accessible_kitchen: { present: true, evidence: 'unverified' } });
  });

  it.each([
    [['Yes'], ['dog', 'cat', 'other']],
    [['Yes', 'See Remarks'], []],
    [['Birds OK'], []],
    [['Dogs OK', 'Cats OK'], ['dog', 'cat']],
    [['No'], []],
    [['Yes', 'Breed Restrictions'], []],
    [['Call'], []],
    [[], []],
  ])('reads PetsAllowed %j as %j', (values, expected) => {
    expect(listing(resoAdapter.parse(syntheticResoRecord(1, { PetsAllowed: values }))).petsAllowed).toEqual(expected);
  });

  it('refuses a rent that is stated as anything other than monthly', () => {
    expect(resoAdapter.parse(syntheticResoRecord(1, { LeaseAmountFrequency: 'Monthly' })).ok).toBe(true);
    expect(resoAdapter.parse(syntheticResoRecord(1, { LeaseAmountFrequency: 'Weekly' })).ok).toBe(false);
  });

  it('treats missing optional fields as absent', () => {
    const l = listing(resoAdapter.parse(syntheticResoRecord(1, { PetsAllowed: undefined, AccessibilityFeatures: null, ListAgentEmail: null })));
    expect(l.petsAllowed).toEqual([]);
    expect(l.contact).toBeNull();
  });

  it('falls back to the single-line address and a phone contact', () => {
    const l = listing(
      resoAdapter.parse(
        syntheticResoRecord(1, {
          StreetNumber: null, StreetName: null, StreetSuffix: null,
          UnparsedAddress: '77 Fallback Lane, Exampleville, TN 38000',
          ListAgentEmail: null, ListAgentPreferredPhone: '555-010-0101',
        }),
      ),
    );
    expect(l.address.line1).toBe('77 Fallback Lane');
    expect(l.contact).toMatchObject({ phone: '15550100101', preferredChannel: 'text' });
  });

  it('keeps the directions that go before and after the street name', () => {
    const at = (overrides: Record<string, unknown>) =>
      listing(resoAdapter.parse(syntheticResoRecord(1, { StreetNumber: '210', StreetName: '400', StreetSuffix: null, ...overrides }))).address.line1;
    expect(at({ StreetDirPrefix: 'E', StreetDirSuffix: 'S' })).toBe('210 E 400 S');
    expect(at({ StreetDirPrefix: 'W', StreetDirSuffix: 'S' })).toBe('210 W 400 S');
    expect(at({ StreetDirPrefix: null })).toBe('210 400');
    const l = listing(resoAdapter.parse(syntheticResoRecord(1, { StreetDirPrefix: 'N' })));
    expect(l.address.line1).toBe('101 N Synthetic Street');
    expect(l.extra).not.toHaveProperty('StreetDirPrefix');
  });

  it('takes a listing whose agent contact is malformed, without the contact', () => {
    const l = listing(resoAdapter.parse(syntheticResoRecord(1, { ListAgentEmail: 'not an email', ListAgentPreferredPhone: '555-0100' })));
    expect(l.contact).toBeNull();
    expect(l.extra).toMatchObject({ ListAgentEmail: 'not an email', ListAgentPreferredPhone: '555-0100' });
    const phoneOnly = listing(resoAdapter.parse(syntheticResoRecord(1, { ListAgentEmail: 'not an email', ListAgentPreferredPhone: '555-010-0101' })));
    expect(phoneOnly.contact).toMatchObject({ email: null, phone: '15550100101', preferredChannel: 'text' });
  });

  it('reads when the source last changed the record, on a listing and on a removal', () => {
    const at = (value: unknown) => {
      const result = resoAdapter.parse(syntheticResoRecord(1, { ModificationTimestamp: value }));
      if (!result.ok) throw new Error(result.reasons.join('; '));
      return result.sourceModifiedAt;
    };
    expect(at('2026-11-20T15:04:05Z')).toEqual(new Date('2026-11-20T15:04:05Z'));
    expect(at('2026-11-20T15:04:05+00:00')).toEqual(new Date('2026-11-20T15:04:05Z'));
    expect(at('2026-11-20T15:04:05.123Z')).toEqual(new Date('2026-11-20T15:04:05.123Z'));
    expect(at('2026-11-20T08:04:05-07:00')).toEqual(new Date('2026-11-20T15:04:05Z'));
    const gone = resoAdapter.parse({ ListingKey: 'SYN-1', StandardStatus: 'Closed', ModificationTimestamp: '2026-11-20T15:04:05Z' });
    expect(gone.ok && gone.sourceModifiedAt).toEqual(new Date('2026-11-20T15:04:05Z'));
  });

  it('takes a time it cannot place as not stated, and still takes the record', () => {
    // No offset: the moment it names depends on a time zone the record does not give.
    for (const value of ['2026-11-20T15:04:05', '2026-11-20', '2026-13-40T99:00:00Z', 'yesterday', '', 1763650000, null, { at: 'x' }]) {
      const result = resoAdapter.parse(syntheticResoRecord(1, { ModificationTimestamp: value }));
      expect(result.ok).toBe(true);
      expect(result.ok && 'sourceModifiedAt' in result).toBe(false);
      // What was sent is reported, cut short, unless nothing was sent.
      expect(result.ok && result.sourceModifiedAtUnread).toBe(value === null ? undefined : JSON.stringify(value));
    }
    const long = resoAdapter.parse(syntheticResoRecord(1, { ModificationTimestamp: 'x'.repeat(500) }));
    expect(long.ok && long.sourceModifiedAtUnread).toHaveLength(80);
    const none = resoAdapter.parse(syntheticResoRecord(1));
    expect(none.ok && 'sourceModifiedAt' in none).toBe(false);
    expect(none.ok && 'sourceModifiedAtUnread' in none).toBe(false);
  });

  it('reads the identifier of a removal the way it reads a listing\'s', () => {
    expect(removal(resoAdapter.parse({ ListingKey: ' K-1 ', StandardStatus: 'Closed' })).sourceRef).toBe('K-1');
    expect(listing(resoAdapter.parse(syntheticResoRecord(1, { ListingKey: ' K-1 ' }))).sourceRef).toBe('K-1');
  });

  it('does not mistake an accessibility value named like a built-in for one it knows', () => {
    const l = listing(resoAdapter.parse(syntheticResoRecord(1, { AccessibilityFeatures: ['constructor', 'toString', '__proto__'] })));
    expect(l.accessibility).toEqual({});
  });

  it('refuses a record with no usable address or a missing location', () => {
    expect(resoAdapter.parse(syntheticResoRecord(1, { StreetNumber: null, StreetName: null })).ok).toBe(false);
    expect(resoAdapter.parse(syntheticResoRecord(1, { Latitude: null })).ok).toBe(false);
  });
});
