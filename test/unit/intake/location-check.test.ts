import { describe, expect, it } from 'vitest';
import { DEFAULT_GEOCODE_POLICY, type GeocodeResult, type PlaceFacts } from '../../../src/intake/geocoding/geocoder.js';
import { checkSuppliedLocation, DEFAULT_LOCATION_CHECK_POLICY, judgeLocation, LOCATION_IN_DOUBT } from '../../../src/intake/geocoding/location-check.js';

const UT = { line1: '350 N State St', unit: null, city: 'Salt Lake City', state: 'UT', postalCode: '84103' };
const POINT = { lat: 40.7774, lon: -111.8882 };
/** A point this many meters north of POINT. One degree of latitude is about 111,195 m on the sphere the distance is measured on. */
const north = (meters: number) => ({ lat: POINT.lat + meters / 111_195, lon: POINT.lon });

const placedAt = (location: { lat: number; lon: number }): GeocodeResult => ({
  ok: true, location, rating: 0, matchedAddress: '350 N State St, Salt Lake City, UT 84103', data: 'TIGER/Line 2025',
  policy: DEFAULT_GEOCODE_POLICY, directionLeftOff: false,
});
const REFUSED: GeocodeResult = { ok: false, reason: 'No street match was found for this address.' };
const facts = (overrides: Partial<PlaceFacts> = {}): PlaceFacts => ({
  state: 'UT', county: 'Salt Lake County', streetDataLoaded: true, streetsNearby: [{ name: 'N State St', meters: 12 }],
  typedStreetName: 'State', typedStreet: { name: 'N State St', meters: 12 }, data: 'TIGER/Line 2025', ...overrides,
});

describe('checking a map location that came with a record', () => {
  it('agrees when the point is near where the street data places the address', () => {
    const check = judgeLocation(POINT, UT, placedAt(north(120)), null);
    expect(check).toMatchObject({
      result: 'agrees', basis: 'address', metersFromAddress: 120, addressLocation: north(120), geocoderRefusal: null,
      matchedAddress: '350 N State St, Salt Lake City, UT 84103', data: 'TIGER/Line 2025', policyVersion: DEFAULT_LOCATION_CHECK_POLICY.version,
    });
    expect(check.detail).toContain('is 120 m from where the street data places the address');
    expect(check.detail.startsWith(LOCATION_IN_DOUBT)).toBe(false);
  });

  it('draws the line at the distance in the policy, and takes a point exactly on it', () => {
    expect(judgeLocation(POINT, UT, placedAt(north(1000)), null)).toMatchObject({ result: 'agrees', metersFromAddress: 1000 });
    const far = judgeLocation(POINT, UT, placedAt(north(1001)), null);
    expect(far).toMatchObject({ result: 'doubt', basis: 'address', metersFromAddress: 1001 });
    expect(far.detail).toBe(`${LOCATION_IN_DOUBT} it is 1001 m from where the street data places the address ("350 N State St, Salt Lake City, UT 84103", TIGER/Line 2025). More than 1000 m apart, one of the two is wrong.`);
    expect(judgeLocation(POINT, UT, placedAt(north(300)), null, { version: 'strict', maxMetersFromAddress: 250 })).toMatchObject({ result: 'doubt', policyVersion: 'strict' });
  });

  it('does not read what is at the point when the address was placed', () => {
    // Facts that would put the point in doubt are ignored: the comparison with the address is the stronger one.
    expect(judgeLocation(POINT, UT, placedAt(POINT), facts({ state: 'NV' })).result).toBe('agrees');
  });

  it('puts a point in another state, or in none, in doubt when the address cannot be placed', () => {
    const nevada = judgeLocation(POINT, UT, REFUSED, facts({ state: 'NV', county: 'Clark County', typedStreet: null }));
    expect(nevada).toMatchObject({ result: 'doubt', basis: 'state', state: 'NV', geocoderRefusal: REFUSED.ok ? null : REFUSED.reason, addressLocation: null, metersFromAddress: null });
    expect(nevada.detail).toBe(`${LOCATION_IN_DOUBT} it is in NV (Clark County), and the address is in UT.`);
    const ocean = judgeLocation(POINT, UT, REFUSED, facts({ state: null, county: null, typedStreet: null }));
    expect(ocean.detail).toBe(`${LOCATION_IN_DOUBT} it is not in any state or territory, and the address is in UT.`);
    // A street of the same name near a point in the wrong state does not save it.
    expect(judgeLocation(POINT, UT, REFUSED, facts({ state: 'NV' })).result).toBe('doubt');
  });

  it('compares the state whatever case the record wrote it in', () => {
    expect(judgeLocation(POINT, { state: 'ut' }, REFUSED, facts()).result).toBe('agrees');
  });

  it('agrees as far as the street when the address cannot be placed and its street is near the point', () => {
    const check = judgeLocation(POINT, UT, REFUSED, facts());
    expect(check).toMatchObject({ result: 'agrees', basis: 'street', street: { name: 'N State St', meters: 12 }, state: 'UT', county: 'Salt Lake County' });
    expect(check.detail).toContain('N State St is 12 m from it, in UT (Salt Lake County)');
  });

  it('says so when nothing but the state could be compared', () => {
    const missing = judgeLocation(POINT, UT, REFUSED, facts({ typedStreet: null }));
    expect(missing).toMatchObject({ result: 'unconfirmed', basis: 'state', street: null });
    expect(missing.detail).toContain('no road named "State" is within 1000 m of it in the street data (TIGER/Line 2025)');
    const notLoaded = judgeLocation(POINT, UT, REFUSED, facts({ streetDataLoaded: false, streetsNearby: [], typedStreet: null }));
    expect(notLoaded).toMatchObject({ result: 'unconfirmed', basis: 'state' });
    expect(notLoaded.detail).toContain('street data for UT is not loaded');
    const noName = judgeLocation(POINT, UT, REFUSED, facts({ typedStreetName: null, typedStreet: null }));
    expect(noName.detail).toContain('no street name could be read from the address');
  });

  it('refuses to judge an unplaced address without what is at the point', () => {
    expect(() => judgeLocation(POINT, UT, REFUSED, null)).toThrow(/was not looked up/);
  });

  it('asks what is at the point only when the address cannot be placed', async () => {
    let asked = 0;
    const places = { whatIsAt: async () => { asked += 1; return facts(); } };
    expect((await checkSuppliedLocation({ geocoder: { geocode: async () => placedAt(POINT) }, places }, POINT, UT)).basis).toBe('address');
    expect(asked).toBe(0);
    expect((await checkSuppliedLocation({ geocoder: { geocode: async () => REFUSED }, places }, POINT, UT)).basis).toBe('street');
    expect(asked).toBe(1);
  });
});
