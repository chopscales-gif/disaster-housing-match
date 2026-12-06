import { describe, expect, it } from 'vitest';
import { NO_DETAILS } from '../../../src/domain/details.js';
import {
  deriveMaster, fixedForm, sameValues, type Link, type SourceClass, type SourceValues, type Standing,
} from '../../../src/registry/master.js';

const ADDRESS = { line1: '12 Oak Street', unit: null, city: 'Exampleville', state: 'TN', postalCode: '38000' };
const T1 = new Date('2026-11-21T12:00:00Z');
const T2 = new Date('2026-11-22T12:00:00Z');

function values(overrides: Partial<SourceValues> = {}): SourceValues {
  return {
    address: ADDRESS,
    addressText: '12 Oak Street, Exampleville, TN 38000',
    bedrooms: 2,
    monthlyRentCents: 110_000,
    petsAllowed: [],
    accessibility: {},
    propertyUse: 'vacation_rental',
    details: NO_DETAILS,
    ...overrides,
  };
}

function link(sourceClass: SourceClass, stated: Partial<SourceValues> | null = {}, overrides: Partial<Link> = {}): Link {
  return {
    sourceId: `source-${sourceClass}`,
    sourceRef: 'ref-1',
    sourceClass,
    registered: false,
    active: true,
    stated: stated === null ? null : values(stated),
    statedAt: stated === null ? null : T1,
    rawRecordId: `record-${sourceClass}`,
    landlordId: null,
    ...overrides,
  };
}

const STANDING: Standing = { addressText: 'as it stands', address: null, accessibility: {}, landlordId: null, origins: {} };

describe('fixedForm and sameValues', () => {
  it('treats pets and utilities as sets', () => {
    const a = values({ petsAllowed: ['dog', 'cat', 'dog'], details: { ...NO_DETAILS, utilitiesIncluded: ['water', 'gas'] } });
    const b = values({ petsAllowed: ['cat', 'dog'], details: { ...NO_DETAILS, utilitiesIncluded: ['gas', 'water'] } });
    expect(sameValues(a, b)).toBe(true);
  });

  it('ignores the order of keys', () => {
    const a = values({ accessibility: { ramp: { present: true, evidence: 'unverified' }, grab_bars: { present: false, evidence: 'unverified' } } });
    const b = values({ accessibility: { grab_bars: { evidence: 'unverified', present: false }, ramp: { evidence: 'unverified', present: true } } as SourceValues['accessibility'] });
    expect(sameValues(a, b)).toBe(true);
  });

  it('tells "no utilities included" from "not stated"', () => {
    expect(sameValues(values(), values({ details: { ...NO_DETAILS, utilitiesIncluded: [] } }))).toBe(false);
  });

  it('sees any difference in a value', () => {
    expect(sameValues(values(), values({ monthlyRentCents: 110_001 }))).toBe(false);
    expect(sameValues(values(), values({ address: { ...ADDRESS, unit: '2' } }))).toBe(false);
  });

  it('refuses values that are not a unit\'s facts', () => {
    expect(() => fixedForm({ ...values(), bedrooms: -1 })).toThrow();
    expect(() => fixedForm({ ...values(), monthlyRentCents: 0 })).toThrow();
    expect(() => fixedForm({ bedrooms: 2 })).toThrow();
  });

  it('drops anything that is not one of a unit\'s facts', () => {
    expect(Object.keys(fixedForm({ ...values(), remarks: 'x' }))).not.toContain('remarks');
  });
});

describe('deriveMaster', () => {
  it('gives nothing when no link has anything to say', () => {
    expect(deriveMaster([], STANDING)).toBeNull();
    expect(deriveMaster([link('mls', null)], STANDING)).toBeNull();
    expect(deriveMaster([link('mls', {}, { active: false })], STANDING)).toBeNull();
  });

  it('takes everything from the only link, and says so', () => {
    const only = link('rental_data_api', { bedrooms: 3, details: { ...NO_DETAILS, bathrooms: 2 } }, { registered: true });
    const master = deriveMaster([only], STANDING)!;
    expect(master.bedrooms).toBe(3);
    expect(master.details.bathrooms).toBe(2);
    expect(master.addressText).toBe('12 Oak Street, Exampleville, TN 38000');
    const origin = { sourceId: 'source-rental_data_api', sourceRef: 'ref-1', rawRecordId: 'record-rental_data_api', at: T1.toISOString() };
    expect(master.origins).toEqual({
      addressText: origin, bedrooms: origin, monthlyRentCents: origin, petsAllowed: origin, propertyUse: origin, bathrooms: origin,
    });
  });

  it('takes the rent from the owner before the manager, the MLS and the rental-data API', () => {
    const api = link('rental_data_api', { monthlyRentCents: 100_000 });
    const mls = link('mls', { monthlyRentCents: 105_000 });
    const manager = link('manager_sync', { monthlyRentCents: 108_000 });
    const owner = link('owner_entry', { monthlyRentCents: 112_000 });
    expect(deriveMaster([api, mls, manager, owner], STANDING)!.monthlyRentCents).toBe(112_000);
    expect(deriveMaster([api, mls, manager], STANDING)!.monthlyRentCents).toBe(108_000);
    expect(deriveMaster([api, mls], STANDING)!.monthlyRentCents).toBe(105_000);
    expect(deriveMaster([api], STANDING)!.monthlyRentCents).toBe(100_000);
  });

  it('takes the bedrooms from the MLS before the manager, the owner and the rental-data API', () => {
    const api = link('rental_data_api', { bedrooms: 1 });
    const owner = link('owner_entry', { bedrooms: 2 });
    const manager = link('manager_sync', { bedrooms: 3 });
    const mls = link('mls', { bedrooms: 4 });
    expect(deriveMaster([api, owner, manager, mls], STANDING)!.bedrooms).toBe(4);
    expect(deriveMaster([api, owner, manager], STANDING)!.bedrooms).toBe(3);
    expect(deriveMaster([api, owner], STANDING)!.bedrooms).toBe(2);
    expect(deriveMaster([api], STANDING)!.bedrooms).toBe(1);
  });

  it('takes pets and property use from whoever sets the terms, even when empty', () => {
    const owner = link('owner_entry', { petsAllowed: [], propertyUse: 'second_home' });
    const mls = link('mls', { petsAllowed: ['dog'], propertyUse: 'general_rental' });
    const master = deriveMaster([mls, owner], STANDING)!;
    expect(master.petsAllowed).toEqual([]);
    expect(master.propertyUse).toBe('second_home');
    expect(master.origins['petsAllowed']!.sourceId).toBe('source-owner_entry');
  });

  it('fills a detail from the first source in order that states it', () => {
    const mls = link('mls', { details: { ...NO_DETAILS, yearBuilt: 1990 } });
    const owner = link('owner_entry', { details: { ...NO_DETAILS, bathrooms: 1.5, yearBuilt: 1985, furnished: 'furnished' } });
    const api = link('rental_data_api', { details: { ...NO_DETAILS, livingAreaSqft: 900, furnished: 'unfurnished' } });
    const master = deriveMaster([api, owner, mls], STANDING)!;
    expect(master.details).toEqual({ ...NO_DETAILS, yearBuilt: 1990, bathrooms: 1.5, furnished: 'furnished', livingAreaSqft: 900 });
    expect(master.origins['yearBuilt']!.sourceId).toBe('source-mls');
    expect(master.origins['bathrooms']!.sourceId).toBe('source-owner_entry');
    expect(master.origins['livingAreaSqft']!.sourceId).toBe('source-rental_data_api');
    expect(master.origins['parkingSpaces']).toBeUndefined();
  });

  it('leaves out a source that has said the unit is gone, so its values fall to the next', () => {
    const owner = link('owner_entry', { monthlyRentCents: 112_000 }, { active: false });
    const mls = link('mls', { monthlyRentCents: 105_000 });
    expect(deriveMaster([owner, mls], STANDING)!.monthlyRentCents).toBe(105_000);
  });

  it('within one kind of source, takes the statement made most recently', () => {
    const older = link('mls', { bedrooms: 2 }, { sourceId: 'feed-a', statedAt: T1 });
    const newer = link('mls', { bedrooms: 3 }, { sourceId: 'feed-b', statedAt: T2 });
    expect(deriveMaster([older, newer], STANDING)!.bedrooms).toBe(3);
    expect(deriveMaster([newer, older], STANDING)!.bedrooms).toBe(3);
  });

  it('gives the same unit whatever order the links are read in', () => {
    const a = link('mls', { bedrooms: 2 }, { sourceId: 'feed-a' });
    const b = link('mls', { bedrooms: 3 }, { sourceId: 'feed-b' });
    const c = link('mls', { bedrooms: 4 }, { sourceId: 'feed-a', sourceRef: 'ref-0' });
    const one = deriveMaster([a, b, c], STANDING);
    expect(deriveMaster([c, b, a], STANDING)).toEqual(one);
    expect(deriveMaster([b, a, c], STANDING)).toEqual(one);
    expect(one!.bedrooms).toBe(4);
  });

  it('takes the address only from the record the unit was registered from', () => {
    const registered = link('rental_data_api', { addressText: '12 Oak St, Exampleville, TN 38000' }, { registered: true });
    const owner = link('owner_entry', { addressText: '12 OAK STREET, Exampleville, TN 38000' });
    expect(deriveMaster([owner, registered], STANDING)!.addressText).toBe('12 Oak St, Exampleville, TN 38000');
  });

  it('keeps the address as it stands when the registering source has said the unit is gone', () => {
    const registered = link('mls', {}, { registered: true, active: false });
    const owner = link('owner_entry', { addressText: 'something else' });
    const at = { sourceId: 'source-mls', sourceRef: 'ref-1', rawRecordId: null, at: T1.toISOString() };
    const master = deriveMaster([owner, registered], { ...STANDING, origins: { addressText: at } })!;
    expect(master.addressText).toBe('as it stands');
    expect(master.address).toBeNull();
    expect(master.origins['addressText']).toEqual(at);
  });

  it('takes the contact from the first source in the offer order that gave one', () => {
    const owner = link('owner_entry', {});
    const manager = link('manager_sync', {}, { landlordId: 'landlord-manager' });
    const mls = link('mls', {}, { landlordId: 'landlord-mls' });
    const master = deriveMaster([mls, manager, owner], { ...STANDING, landlordId: 'landlord-old' })!;
    expect(master.landlordId).toBe('landlord-manager');
    expect(master.origins['landlordId']!.sourceId).toBe('source-manager_sync');
  });

  it('keeps the contact as it stands when no source gives one', () => {
    const at = { sourceId: 'x', sourceRef: 'y', rawRecordId: null, at: T1.toISOString() };
    const master = deriveMaster([link('mls')], { ...STANDING, landlordId: 'landlord-old', origins: { landlordId: at } })!;
    expect(master.landlordId).toBe('landlord-old');
    expect(master.origins['landlordId']).toEqual(at);
  });

  describe('accessibility', () => {
    it('takes the strongest evidence for each feature, whatever kind of source states it', () => {
      const owner = link('owner_entry', { accessibility: { ramp: { present: true, evidence: 'unverified' } } });
      const api = link('rental_data_api', { accessibility: { ramp: { present: false, evidence: 'landlord_attested' }, grab_bars: { present: true, evidence: 'unverified' } } });
      const master = deriveMaster([owner, api], STANDING)!;
      expect(master.accessibility).toEqual({
        grab_bars: { present: true, evidence: 'unverified' },
        ramp: { present: false, evidence: 'landlord_attested' },
      });
      expect(master.origins['accessibility.ramp']!.sourceId).toBe('source-rental_data_api');
    });

    it('on equal evidence, takes the first source in the offer order', () => {
      const owner = link('owner_entry', { accessibility: { ramp: { present: true, evidence: 'landlord_attested' } } });
      const mls = link('mls', { accessibility: { ramp: { present: false, evidence: 'landlord_attested' } } });
      const master = deriveMaster([mls, owner], STANDING)!;
      expect(master.accessibility.ramp).toEqual({ present: true, evidence: 'landlord_attested' });
      expect(master.origins['accessibility.ramp']!.sourceId).toBe('source-owner_entry');
    });

    it('never lets a record replace an inspection finding', () => {
      const owner = link('owner_entry', { accessibility: { ramp: { present: true, evidence: 'landlord_attested' } } });
      const master = deriveMaster([owner], { ...STANDING, accessibility: { ramp: { present: false, evidence: 'inspected' } } })!;
      expect(master.accessibility.ramp).toEqual({ present: false, evidence: 'inspected' });
      expect(master.origins['accessibility.ramp']).toBeUndefined();
    });

    it('lets a source restate a finding it holds at the same strength', () => {
      const owner = link('owner_entry', { accessibility: { ramp: { present: false, evidence: 'landlord_attested' } } });
      const master = deriveMaster([owner], { ...STANDING, accessibility: { ramp: { present: true, evidence: 'landlord_attested' } } })!;
      expect(master.accessibility.ramp).toEqual({ present: false, evidence: 'landlord_attested' });
    });

    it('keeps a finding the unit holds when no source states that feature any more', () => {
      const at = { sourceId: 'x', sourceRef: 'y', rawRecordId: 'z', at: T1.toISOString() };
      const master = deriveMaster([link('owner_entry')], {
        ...STANDING, accessibility: { ramp: { present: true, evidence: 'prescreened' } }, origins: { 'accessibility.ramp': at },
      })!;
      expect(master.accessibility.ramp).toEqual({ present: true, evidence: 'prescreened' });
      expect(master.origins['accessibility.ramp']).toEqual(at);
    });
  });
});
