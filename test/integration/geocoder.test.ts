import pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
import type { Address } from '../../src/intake/canonical.js';
import { createTigerGeocoder } from '../../src/intake/geocoding/tiger.js';

/**
 * Runs against the local geocoder database, loaded with Utah street data by
 * scripts/geocoder/load-tiger.sh. The addresses are public buildings.
 *
 * These tests are skipped when that database or its Utah data is absent,
 * because the data is about 1.3 GB and not every machine will hold it. Set
 * REQUIRE_GEOCODER=1 to fail instead of skip.
 */
const URL_ = process.env['GEOCODER_DATABASE_URL'] ?? 'postgres://dlth:dlth_local_only@localhost:54417/dlth_geocoder';

async function utahIsLoaded(): Promise<boolean> {
  const probe = new pg.Client({ connectionString: URL_ });
  try {
    await probe.connect();
    const result = await probe.query("SELECT 1 FROM public.geocoder_loads WHERE state = 'UT' AND county_fips = '035'");
    return result.rowCount === 1;
  } catch {
    return false;
  } finally {
    await probe.end().catch(() => undefined);
  }
}

const available = await utahIsLoaded();
if (!available && process.env['REQUIRE_GEOCODER'] === '1') throw new Error(`No Utah street data at ${URL_}`);

const slc = (line1: string, postalCode: string, city = 'Salt Lake City'): Address => ({ line1, unit: null, city, state: 'UT', postalCode });

describe.skipIf(!available)('TIGER geocoder', () => {
  const geocoder = createTigerGeocoder({ connectionString: URL_ });
  afterAll(() => geocoder.close());

  it('places the Utah State Capitol', async () => {
    const result = await geocoder.geocode(slc('350 N State St', '84103'));
    expect(result).toMatchObject({ ok: true, rating: 0, matchedAddress: '350 N State St, Salt Lake City, UT 84103' });
    if (!result.ok) return;
    expect(result.data).toMatch(/^TIGER\/Line \d{4}$/);
    expect(result.location.lat).toBeCloseTo(40.7756, 3);
    expect(result.location.lon).toBeCloseTo(-111.8881, 3);
  });

  it('says what is at a point: the state, the county and the streets nearby', async () => {
    const facts = await geocoder.whatIsAt({ lat: 40.7774, lon: -111.8882 }, slc('350 N State St', '84103'));
    expect(facts).toMatchObject({ state: 'UT', county: 'Salt Lake County', streetDataLoaded: true, typedStreetName: 'State' });
    expect(facts.data).toMatch(/^TIGER\/Line \d{4}$/);
    expect(facts.typedStreet).toMatchObject({ name: 'N State St' });
    expect(facts.typedStreet!.meters).toBeLessThan(200);
    expect(facts.streetsNearby.length).toBeGreaterThan(0);
    expect(facts.streetsNearby.length).toBeLessThanOrEqual(5);
    expect(facts.streetsNearby.map((r) => r.meters)).toEqual(facts.streetsNearby.map((r) => r.meters).sort((a, b) => a - b));
    expect(facts.streetsNearby.every((r) => r.meters <= 200)).toBe(true);
  });

  it('finds the street an address names when it is farther off than the nearby ones, and matches whole words only', async () => {
    const grid = await geocoder.whatIsAt({ lat: 40.6551, lon: -111.955 }, slc('4501 S 2700 W', '84129', 'Taylorsville'));
    expect(grid.typedStreetName).toBe('2700');
    expect(grid.typedStreet).toMatchObject({ name: 'S 2700 W' });
    expect(grid.streetsNearby.map((r) => r.name)).not.toContain('S 2700 W');
    // "Stat" is not the street "State", and characters that mean something to a pattern are taken as written.
    expect((await geocoder.whatIsAt({ lat: 40.7774, lon: -111.8882 }, slc('350 N Stat St', '84103'))).typedStreet).toBeNull();
    expect((await geocoder.whatIsAt({ lat: 40.7774, lon: -111.8882 }, slc('350 N St_te St', '84103'))).typedStreet).toBeNull();
    expect((await geocoder.whatIsAt({ lat: 40.7774, lon: -111.8882 }, slc('350 N % St', '84103'))).typedStreet).toBeNull();
  });

  it('names a state it has no street data for, and no state for a point in the ocean', async () => {
    const vegas = await geocoder.whatIsAt({ lat: 36.1, lon: -115.17 }, slc('1 Main St', '84103'));
    expect(vegas).toMatchObject({ state: 'NV', county: 'Clark County', streetDataLoaded: false, streetsNearby: [], typedStreet: null });
    const ocean = await geocoder.whatIsAt({ lat: 30, lon: -40 }, slc('1 Main St', '84103'));
    expect(ocean).toMatchObject({ state: null, county: null, streetDataLoaded: false, streetsNearby: [] });
    const pole = await geocoder.whatIsAt({ lat: 90, lon: 0 }, slc('1 Main St', '84103'));
    expect(pole.state).toBeNull();
  });

  it('reads a spelled-out address the same way', async () => {
    const result = await geocoder.geocode(slc('350 North State Street', '84103'));
    expect(result).toMatchObject({ ok: true, rating: 0 });
  });

  it('places a grid-style address', async () => {
    const result = await geocoder.geocode(slc('4501 S 2700 W', '84129', 'Taylorsville'));
    expect(result).toMatchObject({ ok: true, rating: 0 });
  });

  it('uses the ZIP+4 form of a ZIP code', async () => {
    expect((await geocoder.geocode(slc('350 N State St', '84103-1234'))).ok).toBe(true);
  });

  it.each([
    ['a house number beyond the street range', slc('9999 N State St', '84103'), 'house number'],
    ['a ZIP code that belongs to the south half of the street', slc('350 N State St', '84111'), 'different direction'],
    ['a street that does not exist', slc('99999 Nowhere Blvd', '84111'), 'house number'],
    ['an address with no house number', slc('N State St', '84103'), 'no house number'],
  ])('refuses %s', async (_name, address, word) => {
    const result = await geocoder.geocode(address);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toContain(word);
  });

  it('says so when the state is not loaded', async () => {
    const result = await geocoder.geocode({ line1: '600 Dr Martin Luther King Jr Blvd', unit: null, city: 'Nashville', state: 'TN', postalCode: '37243' });
    expect(result).toEqual({ ok: false, reason: 'Street data for TN is not loaded.' });
  });
});
