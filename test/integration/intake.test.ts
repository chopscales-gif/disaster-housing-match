import { createHash } from 'node:crypto';
import path from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate } from '../../src/db/migrate.js';
import { DEFAULT_POLICY } from '../../src/domain/policy.js';
import { landlordEntryAdapter } from '../../src/intake/adapters/landlord-entry.js';
import { resoAdapter } from '../../src/intake/adapters/reso.js';
import type { Geocoder, GeocodeResult, PlaceFacts, PlaceLookup } from '../../src/intake/geocoding/geocoder.js';
import { buildingKey } from '../../src/intake/address.js';
import { checkUnitsAgainstLinks } from '../../src/intake/links-check.js';
import { ingestRecord, type IntakeOptions } from '../../src/intake/pipeline.js';
import { reconcileSource, type SourceRun } from '../../src/intake/reconcile.js';
import { createFmrArea, purgeExpiredRawRecords, unstorableReason } from '../../src/intake/store.js';
import { syntheticResoRecord } from '../../src/intake/synthetic/reso-feed.js';
import { answerVacancyRequest, DEFAULT_VACANCY_REQUEST_POLICY, listOpenRequests, requestDueConfirmations } from '../../src/intake/vacancy.js';
import {
  changeUnitStatus,
  createDataSource,
  createDisaster,
  registerHousehold,
  runAndRecordMatch,
  withDisaster,
  type Box,
  type DisasterSession,
} from '../../src/registry/repository.js';
import { releaseHoldOn, setAside } from '../support/placement.js';
import { CALENDAR, dropTestDatabase } from '../support/database.js';

/**
 * Runs against the local Docker database (npm run db:up). Each run works in a
 * fresh throwaway database so it never touches other data.
 */
const ADMIN_URL = process.env['DATABASE_URL'] ?? 'postgres://dlth:dlth_local_only@localhost:54417/dlth';
const NOW = new Date('2026-11-21T12:00:00Z');
const HOUR = 3_600_000;
const dbName = `dlth_test_intake_${Date.now()}`;
const AREA: Box = { minLat: 34.85, maxLat: 35.15, minLon: -90.15, maxLon: -89.85 };
const PERIMETER: Box = { minLat: 34.7, maxLat: 35.3, minLon: -90.3, maxLon: -89.7 };
const RATES = [80_000, 90_000, 110_000, 150_000, 180_000];

let admin: pg.Pool;
let pool: pg.Pool;
let landlordSource: string;
let feedSource: string;
/** A feed whose licence, we pretend, lets us keep what it sends. */
let keptFeedSource: string;
let disasterCount = 0;

/** A fresh disaster with one FMR area covering its declared area, so tests do not share units. */
async function newDisaster(): Promise<string> {
  disasterCount += 1;
  const id = await createDisaster(pool, {
    declarationNumber: `DR-INTAKE-${disasterCount}`, name: `Synthetic ${disasterCount}`, declaredArea: AREA, commutePerimeter: PERIMETER, ...CALENDAR,
  });
  await createFmrArea(pool, { disasterId: id, name: 'Synthetic FMR Area', fiscalYear: 2027, area: AREA, ratesCents: RATES });
  return id;
}

function submission(id: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    submissionId: id,
    address: { line1: `${id} Oak Street`, city: 'Exampleville', state: 'TN', postalCode: '38000' },
    location: { lat: 35, lon: -90 },
    bedrooms: 2,
    monthlyRentDollars: 1100,
    petsAllowed: ['dog'],
    propertyUse: 'vacation_rental',
    accessibilityAnswers: { ramp: true },
    contact: { displayName: 'Synthetic Owner', email: `${id}@example.invalid`, phone: null, preferredChannel: 'email' },
    vacantNow: true,
    ...overrides,
  };
}

const asTester = <T>(disasterId: string, work: (s: DisasterSession) => Promise<T>) => withDisaster(pool, disasterId, 'tester', work);
/** The signed-in account every landlord record in these tests comes from, unless a test names another. */
const OWNER = { issuer: 'https://owner-sign-in.synthetic.invalid', subject: 'owner-0001' };
const OTHER_OWNER = { issuer: OWNER.issuer, subject: 'owner-0002' };
const ingestLandlord = (disasterId: string, payload: unknown, at = NOW, options: IntakeOptions = {}) =>
  asTester(disasterId, (s) => ingestRecord(s, landlordSource, landlordEntryAdapter, payload, at, { enteredBy: OWNER, ...options }));
const ingestFeed = (disasterId: string, payload: unknown, at = NOW) =>
  asTester(disasterId, (s) => ingestRecord(s, feedSource, resoAdapter, payload, at));

async function detailRow(id: string) {
  const result = await pool.query(
    `SELECT bathrooms, living_area_sqft, available_from::text AS available_from, min_lease_months, furnished, utilities_included,
            parking_spaces, floor_level, property_type, year_built
       FROM units WHERE id = $1`,
    [id],
  );
  return result.rows[0];
}

/** The one rent area newDisaster() gave a disaster. */
async function areaIdOf(disasterId: string): Promise<string> {
  const result = await pool.query<{ id: string }>("SELECT id FROM fmr_areas WHERE disaster_id = $1 AND name = 'Synthetic FMR Area' AND fiscal_year = 2027", [disasterId]);
  return result.rows[0]!.id;
}

const count = async (sql: string, params: unknown[] = []) => Number((await pool.query(`SELECT count(*) AS n FROM ${sql}`, params)).rows[0].n);

async function unitRow(id: string) {
  const result = await pool.query('SELECT * FROM units WHERE id = $1', [id]);
  return result.rows[0];
}

beforeAll(async () => {
  admin = new pg.Pool({ connectionString: ADMIN_URL });
  await admin.query(`CREATE DATABASE ${dbName}`);
  const url = new URL(ADMIN_URL);
  url.pathname = `/${dbName}`;
  pool = new pg.Pool({ connectionString: url.toString() });
  await migrate(pool, path.resolve(import.meta.dirname, '../../db/migrations'));
  landlordSource = await createDataSource(pool, { name: 'landlord-entry', kind: 'landlord_entry', sourceClass: 'owner_entry', keepConvertedListing: true });
  feedSource = await createDataSource(pool, {
    name: 'synthetic-reso-feed', kind: 'licensed_feed', sourceClass: 'mls', licenceReference: 'SYNTHETIC-NO-LICENCE', rawRetentionDays: 30,
  });
  keptFeedSource = await createDataSource(pool, {
    name: 'synthetic-reso-feed-kept', kind: 'licensed_feed', sourceClass: 'mls', licenceReference: 'SYNTHETIC-NO-LICENCE', rawRetentionDays: 30, keepConvertedListing: true,
  });
});

afterAll(async () => {
  await pool?.end();
  await dropTestDatabase(admin, dbName);
  await admin?.end();
});

describe('ingesting a landlord submission', () => {
  let disaster: string;
  beforeAll(async () => { disaster = await newDisaster(); });

  it('registers the unit with rent limit, program fit, landlord and vacancy confirmation', async () => {
    const result = await ingestLandlord(disaster, submission('a1'));
    expect(result.outcome).toBe('accepted');
    const unit = await unitRow(result.unitId!);
    expect(unit).toMatchObject({
      address_text: 'a1 Oak Street, Exampleville, TN 38000',
      address_key: 'A1 OAK ST||38000',
      bedrooms: 2,
      monthly_rent_cents: 110_000,
      fmr_cents: 110_000,
      program_fit: 'direct_lease',
      property_use: 'vacation_rental',
      status: 'available',
    });
    expect(unit.last_confirmed_at).toEqual(NOW);
    expect(unit.accessibility).toEqual({ ramp: { present: true, evidence: 'landlord_attested' } });
    const landlord = await pool.query('SELECT email, preferred_channel FROM landlords WHERE id = $1', [unit.landlord_id]);
    expect(landlord.rows[0]).toEqual({ email: 'a1@example.invalid', preferred_channel: 'email' });
  });

  it('keeps the raw record exactly as sent, with the decision', async () => {
    const payload = submission('a2');
    const result = await ingestLandlord(disaster, payload);
    const raw = await pool.query('SELECT * FROM raw_records WHERE id = $1', [result.rawRecordId]);
    expect(raw.rows[0]).toMatchObject({
      payload, outcome: 'accepted', unit_id: result.unitId, format: 'landlord-entry-v1', purge_after: null,
    });
    expect(raw.rows[0].payload_sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it('keeps the text the record was written as, and its checksum can be recomputed from the row', async () => {
    // jsonb alone would not keep the key order or the escapes as written.
    const payload = { ...submission('a2t'), zebra: 1, alpha: 1.50, note: 'caf\u00e9 \ud83c\udfe0' };
    const result = await ingestLandlord(disaster, payload);
    const raw = await pool.query('SELECT payload_text, payload_sha256 FROM raw_records WHERE id = $1', [result.rawRecordId]);
    expect(raw.rows[0].payload_text).toBe(JSON.stringify(payload));
    expect(raw.rows[0].payload_sha256).toBe(createHash('sha256').update(raw.rows[0].payload_text, 'utf8').digest('hex'));
  });

  it('refuses a raw record whose text, checksum and stored copy do not agree, or that has no text', async () => {
    const result = await ingestLandlord(disaster, submission('a2u'));
    const copy = (text: string, sha: string) =>
      pool.query(
        `INSERT INTO raw_records (disaster_id, source_id, format, received_at, payload, payload_text, payload_sha256, outcome, unit_id, detail)
         SELECT disaster_id, source_id, format, received_at, payload, ${text}, ${sha}, outcome, unit_id, detail FROM raw_records WHERE id = $1`,
        [result.rawRecordId],
      );
    await expect(copy("payload_text || ' '", 'payload_sha256'), 'text changed').rejects.toThrow(/raw_records_payload_text_seal/);
    await expect(copy('payload_text', "repeat('0', 64)"), 'checksum changed').rejects.toThrow(/raw_records_payload_text_seal/);
    await expect(copy(`'{"other":true}'`, `encode(sha256(convert_to('{"other":true}', 'UTF8')), 'hex')`), 'text is another record').rejects.toThrow(/raw_records_payload_text_seal/);
    await expect(copy('NULL', 'payload_sha256'), 'no text').rejects.toThrow(/raw_records_payload_text_kept/);
    await expect(copy('payload_text', 'payload_sha256')).resolves.toBeDefined();
  });

  it('does not record a vacancy confirmation the landlord did not give', async () => {
    const result = await ingestLandlord(disaster, submission('a3', { vacantNow: false }));
    expect((await unitRow(result.unitId!)).last_confirmed_at).toBeNull();
  });

  it('reuses the landlord for a second unit', async () => {
    const contact = { displayName: 'Synthetic Owner', email: 'shared@example.invalid', phone: null, preferredChannel: 'email' };
    const first = await ingestLandlord(disaster, submission('a4', { contact }));
    const second = await ingestLandlord(disaster, submission('a5', { contact }));
    expect((await unitRow(first.unitId!)).landlord_id).toBe((await unitRow(second.unitId!)).landlord_id);
  });

  it('uses the HUD rule for more than four bedrooms', async () => {
    const result = await ingestLandlord(disaster, submission('a6', { bedrooms: 6 }));
    expect((await unitRow(result.unitId!)).fmr_cents).toBe(234_000);
  });

  it('rejects an unreadable record but still keeps it', async () => {
    const result = await ingestLandlord(disaster, { nonsense: true });
    expect(result).toMatchObject({ outcome: 'rejected', unitId: null });
    expect(result.detail).toContain('could not be read');
    const raw = await pool.query('SELECT payload, outcome FROM raw_records WHERE id = $1', [result.rawRecordId]);
    expect(raw.rows[0]).toEqual({ payload: { nonsense: true }, outcome: 'rejected' });
  });

  it('records which rent area the limit came from, and rent areas cannot then be changed', async () => {
    const result = await ingestLandlord(disaster, submission('a6b'));
    expect(result.detail).toContain('Fair Market Rent area: Synthetic FMR Area, FY 2027.');
    const areaId = await areaIdOf(disaster);
    expect((await unitRow(result.unitId!)).fmr_area_id).toBe(areaId);
    await expect(pool.query("UPDATE fmr_areas SET rates_cents = '{1,2,3,4,5}' WHERE id = $1", [areaId])).rejects.toThrow(/append-only/);
    await expect(pool.query('DELETE FROM fmr_areas WHERE id = $1', [areaId])).rejects.toThrow(/append-only/);
  });

  it('rejects a unit outside every Fair Market Rent area', async () => {
    const result = await ingestLandlord(disaster, submission('a7', { location: { lat: 36, lon: -90 } }));
    expect(result).toMatchObject({ outcome: 'rejected', unitId: null, detail: 'No Fair Market Rent area covers this location.' });
  });

  it('rejects a unit where two Fair Market Rent areas overlap rather than guess', async () => {
    const other = await newDisaster();
    await createFmrArea(pool, { disasterId: other, name: 'Overlapping Area', fiscalYear: 2027, area: AREA, ratesCents: RATES });
    const result = await ingestLandlord(other, submission('a8'));
    expect(result.outcome).toBe('rejected');
    expect(result.detail).toContain('more than one Fair Market Rent area');
  });

  it('uses the newer year alone when HUD renames an area from one year to the next', async () => {
    const other = await newDisaster();
    await createFmrArea(pool, {
      disasterId: other, name: 'Synthetic FMR Area (old name)', fiscalYear: 2026, area: AREA, ratesCents: RATES.map((r) => r - 10_000),
    });
    const result = await ingestLandlord(other, submission('a8b'));
    expect(result.outcome).toBe('accepted');
    expect(result.detail).toContain('Fair Market Rent area: Synthetic FMR Area, FY 2027.');
    expect((await unitRow(result.unitId!)).fmr_cents).toBe(110_000);
  });

  it('uses the latest fiscal year when an area has more than one', async () => {
    const other = await newDisaster();
    await createFmrArea(pool, {
      disasterId: other, name: 'Synthetic FMR Area', fiscalYear: 2026, area: AREA, ratesCents: RATES.map((r) => r - 10_000),
    });
    const result = await ingestLandlord(other, submission('a9'));
    expect((await unitRow(result.unitId!)).fmr_cents).toBe(110_000);
  });
});

describe('a submission with an address but no map location', () => {
  let disaster: string;
  beforeAll(async () => { disaster = await newDisaster(); });

  const answering = (result: GeocodeResult): Geocoder => ({ geocode: async () => result });
  const found: GeocodeResult & { ok: true } = {
    ok: true, location: { lat: 35.01, lon: -90.01 }, rating: 2, matchedAddress: 'g1 Oak St, Exampleville, TN 38000', data: 'Synthetic street data',
    policy: { maxRating: 20, maxTieSpreadMeters: 100 }, directionLeftOff: false,
  };
  const ingestUnplaced = (id: string, geocoder?: Geocoder, overrides: Record<string, unknown> = {}) =>
    asTester(disaster, (s) =>
      ingestRecord(s, landlordSource, landlordEntryAdapter, submission(id, { location: undefined, ...overrides }), NOW, { enteredBy: OWNER, ...(geocoder ? { geocoder } : {}) }),
    );
  const position = async (id: string) =>
    (await pool.query('SELECT ST_Y(location::geometry) AS lat, ST_X(location::geometry) AS lon FROM units WHERE id = $1', [id])).rows[0];

  it('places the unit from its address and records how', async () => {
    const result = await ingestUnplaced('g1', answering(found));
    expect(result.outcome).toBe('accepted');
    expect(result.detail).toContain('Placed on the map from the address (Synthetic street data');
    expect(await unitRow(result.unitId!)).toMatchObject({
      location_source: 'geocoded', geocode_rating: 2, geocode_matched_address: 'g1 Oak St, Exampleville, TN 38000',
      geocode_data: 'Synthetic street data', fmr_cents: 110_000, geocode_policy: { maxRating: 20, maxTieSpreadMeters: 100 },
    });
    const at = await position(result.unitId!);
    expect(at.lat).toBeCloseTo(35.01, 6);
    expect(at.lon).toBeCloseTo(-90.01, 6);
  });

  it('rejects the record, and keeps it, when the address cannot be placed', async () => {
    const result = await ingestUnplaced('g2', answering({ ok: false, reason: 'No street match was found for this address.' }));
    expect(result).toMatchObject({ outcome: 'rejected', unitId: null });
    expect(result.detail).toBe('The address could not be placed on the map: No street match was found for this address. Needs review.');
    const raw = await pool.query('SELECT outcome FROM raw_records WHERE id = $1', [result.rawRecordId]);
    expect(raw.rows[0].outcome).toBe('rejected');
  });

  it('rejects the record when no geocoder is set up', async () => {
    const result = await ingestUnplaced('g3');
    expect(result).toMatchObject({ outcome: 'rejected', unitId: null });
    expect(result.detail).toContain('no geocoder is set up');
  });

  it('does not ask the geocoder when the record came with a location', async () => {
    let asked = 0;
    const counting: Geocoder = { geocode: async () => { asked += 1; return found; } };
    const result = await asTester(disaster, (s) => ingestRecord(s, landlordSource, landlordEntryAdapter, submission('g4'), NOW, { geocoder: counting, enteredBy: OWNER }));
    expect(result.outcome).toBe('accepted');
    expect(asked).toBe(0);
    expect(await unitRow(result.unitId!)).toMatchObject({
      location_source: 'source_supplied', geocode_rating: null, geocode_matched_address: null, geocode_data: null, geocode_policy: null,
    });
  });

  it('does not ask the geocoder for a record the source already sent', async () => {
    let asked = 0;
    const counting: Geocoder = { geocode: async () => { asked += 1; return found; } };
    expect((await ingestUnplaced('g1', counting)).outcome).toBe('duplicate');
    expect(asked).toBe(0);
  });

  it('applies the rent area check to the geocoded location', async () => {
    const result = await ingestUnplaced('g5', answering({ ...found, location: { lat: 36, lon: -90 } }));
    expect(result).toMatchObject({ outcome: 'rejected', detail: 'No Fair Market Rent area covers this location.' });
  });

  it('refuses a unit row that claims to be geocoded without saying how', async () => {
    const placed = await ingestUnplaced('g6', answering(found));
    await expect(pool.query("UPDATE units SET geocode_rating = NULL WHERE id = $1", [placed.unitId])).rejects.toThrow(/check constraint/);
    await expect(pool.query("UPDATE units SET location_source = 'source_supplied' WHERE id = $1", [placed.unitId])).rejects.toThrow(/check constraint/);
  });

  it('refuses acceptance rules on a unit that was not geocoded', async () => {
    const supplied = await ingestLandlord(disaster, submission('g7'));
    await expect(pool.query(`UPDATE units SET geocode_policy = '{"maxRating": 20}' WHERE id = $1`, [supplied.unitId])).rejects.toThrow(/check constraint/);
  });
});

describe('a submission that comes with a map location', () => {
  let disaster: string;
  beforeAll(async () => { disaster = await newDisaster(); });

  // The submissions here are at 35, -90. One degree of latitude is about 111 km.
  const placedAt = (lat: number): GeocodeResult => ({
    ok: true, location: { lat, lon: -90 }, rating: 2, matchedAddress: 'Oak St, Exampleville, TN 38000', data: 'Synthetic street data',
    policy: { maxRating: 20, maxTieSpreadMeters: 100 }, directionLeftOff: false,
  });
  const REFUSED: GeocodeResult = { ok: false, reason: 'No street match was found for this address.' };
  const FACTS: PlaceFacts = {
    state: 'TN', county: 'Synthetic County', streetDataLoaded: true, streetsNearby: [{ name: 'Oak St', meters: 14 }],
    typedStreetName: 'Oak', typedStreet: { name: 'Oak St', meters: 14 }, data: 'Synthetic street data',
  };
  const streetData = (geocode: GeocodeResult, facts: Partial<PlaceFacts> = {}): { geocoder: Geocoder; places: PlaceLookup } => ({
    geocoder: { geocode: async () => geocode }, places: { whatIsAt: async () => ({ ...FACTS, ...facts }) },
  });
  const ingestLocated = (id: string, tools: { geocoder?: Geocoder; places?: PlaceLookup }, overrides: Record<string, unknown> = {}) =>
    asTester(disaster, (s) => ingestRecord(s, landlordSource, landlordEntryAdapter, submission(id, overrides), NOW, { enteredBy: OWNER, ...tools }));

  it('uses the location and keeps what it was compared with when the street data places the address nearby', async () => {
    const result = await ingestLocated('c1', streetData(placedAt(35.001)));
    expect(result.outcome).toBe('accepted');
    expect(result.detail).toContain('The map location sent with the record is 111 m from where the street data places the address ("Oak St, Exampleville, TN 38000", Synthetic street data).');
    const unit = await unitRow(result.unitId!);
    expect(unit).toMatchObject({ location_source: 'source_supplied', geocode_rating: null, geocode_matched_address: null, geocode_data: null, geocode_policy: null });
    expect(unit.location_check).toEqual({
      result: 'agrees', basis: 'address', addressLocation: { lat: 35.001, lon: -90 }, matchedAddress: 'Oak St, Exampleville, TN 38000', metersFromAddress: 111,
      geocoderRefusal: null, state: null, county: null, street: null, data: 'Synthetic street data', policyVersion: 'location-check-2026-11-23',
    });
    // The unit is where the record said, not where the street data put the address.
    expect((await pool.query('SELECT ST_Y(location::geometry) AS lat, ST_X(location::geometry) AS lon FROM units WHERE id = $1', [result.unitId])).rows[0]).toEqual({ lat: 35, lon: -90 });
  });

  it('rejects the record for a person when the street data places the address far away', async () => {
    const result = await ingestLocated('c2', streetData(placedAt(35.02)));
    expect(result).toMatchObject({ outcome: 'rejected', unitId: null });
    expect(result.detail).toBe('The map location sent with the record is in doubt: it is 2224 m from where the street data places the address ("Oak St, Exampleville, TN 38000", Synthetic street data). More than 1000 m apart, one of the two is wrong. Nothing was registered. Needs review.');
    expect(await count('units WHERE disaster_id = $1 AND source_ref = $2', [disaster, 'c2'])).toBe(0);
  });

  it('rejects a location in another state than the address when the address cannot be placed', async () => {
    const result = await ingestLocated('c3', streetData(REFUSED, { state: 'MS', county: 'DeSoto County' }));
    expect(result).toMatchObject({ outcome: 'rejected', unitId: null });
    expect(result.detail).toBe('The map location sent with the record is in doubt: it is in MS (DeSoto County), and the address is in TN. Nothing was registered. Needs review.');
  });

  it('takes a location near the street the address names when the address cannot be placed', async () => {
    const result = await ingestLocated('c4', streetData(REFUSED));
    expect(result.outcome).toBe('accepted');
    expect(result.detail).toContain('was compared with the street: Oak St is 14 m from it, in TN (Synthetic County)');
    expect((await unitRow(result.unitId!)).location_check).toMatchObject({
      result: 'agrees', basis: 'street', street: { name: 'Oak St', meters: 14 }, state: 'TN', county: 'Synthetic County',
      geocoderRefusal: 'No street match was found for this address.', addressLocation: null, metersFromAddress: null,
    });
  });

  it('takes a location nothing could confirm beyond the state, and says so on the unit', async () => {
    const result = await ingestLocated('c5', streetData(REFUSED, { typedStreet: null }));
    expect(result.outcome).toBe('accepted');
    expect(result.detail).toContain('Nothing more could confirm it: the street data could not place the address, and no road named "Oak" is within 1000 m of it');
    expect((await unitRow(result.unitId!)).location_check).toMatchObject({ result: 'unconfirmed', basis: 'state', state: 'TN', street: null });
    expect(await count(`units WHERE disaster_id = $1 AND location_check ->> 'result' = 'unconfirmed'`, [disaster])).toBe(1);
  });

  it('does not check without both a geocoder and a way to ask what is at a point', async () => {
    let asked = 0;
    const counting: Geocoder = { geocode: async () => { asked += 1; return placedAt(36); } };
    const result = await ingestLocated('c6', { geocoder: counting });
    expect(result.outcome).toBe('accepted');
    expect(asked).toBe(0);
    expect((await unitRow(result.unitId!)).location_check).toBeNull();
  });

  it('does not check a record under an identifier the source already sent', async () => {
    // A resend never moves a unit, so its location is not what is being decided.
    const result = await ingestLocated('c1', streetData(placedAt(36)), { monthlyRentDollars: 1000 });
    expect(result.outcome).toBe('updated');
  });

  it('refuses a location given by hand for a record whose own location is not in doubt', async () => {
    const byHand = (tools: { geocoder?: Geocoder; places?: PlaceLookup }) => asTester(disaster, (s) =>
      ingestRecord(s, landlordSource, landlordEntryAdapter, submission('c7'), NOW, { enteredBy: OWNER, ...tools, placement: { location: { lat: 35.0123, lon: -90.0456 } } }));
    await expect(byHand(streetData(placedAt(35.001)))).rejects.toThrow(/own location is not in doubt/);
    // With no street data nothing says the location is in doubt.
    await expect(byHand({})).rejects.toThrow(/own location is not in doubt/);
    expect(await count('raw_records WHERE disaster_id = $1 AND source_ref = $2', [disaster, 'c7'])).toBe(0);
  });

  it('refuses a unit row whose check does not fit where its location came from', async () => {
    const supplied = await ingestLocated('c8', streetData(placedAt(35.001)));
    const set = (check: string) => pool.query('UPDATE units SET location_check = $2 WHERE id = $1', [supplied.unitId, check]);
    await expect(set('{"result": "doubt", "basis": "address", "policyVersion": "x"}')).rejects.toThrow(/check constraint/);
    await expect(set('{"result": "unconfirmed", "basis": "address", "policyVersion": "x"}')).rejects.toThrow(/check constraint/);
    await expect(set('{"result": "agrees", "basis": "address"}')).rejects.toThrow(/check constraint/);
    await expect(set('[]')).rejects.toThrow(/check constraint/);
    await expect(pool.query("UPDATE units SET location_source = 'reviewer_placed' WHERE id = $1", [supplied.unitId])).rejects.toThrow(/check constraint/);
  });
});

describe('what is kept with the unit', () => {
  let disaster: string;
  beforeAll(async () => { disaster = await newDisaster(); });

  it('keeps the address in parts', async () => {
    const result = await ingestLandlord(disaster, submission('k1', { address: { line1: '9 Birch Road', unit: 'B', city: 'Exampleville', state: 'tn', postalCode: '38000-1234' } }));
    expect(await unitRow(result.unitId!)).toMatchObject({
      address_line1: '9 Birch Road', address_unit: 'B', city: 'Exampleville', state: 'TN', postal_code: '38000-1234',
    });
  });

  it('keeps the converted listing for a source that allows it', async () => {
    const result = await ingestLandlord(disaster, submission('k2'));
    expect((await unitRow(result.unitId!)).listing).toMatchObject({
      sourceRef: 'k2', monthlyRentCents: 110_000, landlordStatedVacant: true,
      contact: { displayName: 'Synthetic Owner', email: 'k2@example.invalid' },
    });
  });

  it('does not keep the converted listing for a source that has not allowed it', async () => {
    const result = await ingestFeed(disaster, syntheticResoRecord(21));
    const unit = await unitRow(result.unitId!);
    expect(unit.listing).toBeNull();
    expect(unit.address_line1).toBe('121 Synthetic Street');
  });

  it('keeps the details a landlord gave as fields of the unit', async () => {
    const result = await ingestLandlord(disaster, submission('k4', {
      bathrooms: 1.5, livingAreaSqft: 940, availableFrom: '2026-12-01', minLeaseMonths: 6, furnished: 'partially',
      utilitiesIncluded: ['water', 'gas'], parkingSpaces: 0, floorLevel: 3, propertyType: 'condo', yearBuilt: 1998,
    }));
    expect(await detailRow(result.unitId!)).toEqual({
      bathrooms: 1.5, living_area_sqft: 940, available_from: '2026-12-01', min_lease_months: 6, furnished: 'partially',
      utilities_included: ['gas', 'water'], parking_spaces: 0, floor_level: 3, property_type: 'condo', year_built: 1998,
    });
  });

  it('leaves a detail empty when the source did not state it', async () => {
    const result = await ingestLandlord(disaster, submission('k5'));
    expect(await detailRow(result.unitId!)).toEqual({
      bathrooms: null, living_area_sqft: null, available_from: null, min_lease_months: null, furnished: null,
      utilities_included: null, parking_spaces: null, floor_level: null, property_type: null, year_built: null,
    });
  });

  it('keeps a feed\'s details as fields even when its listing may not be kept', async () => {
    const result = await ingestFeed(disaster, syntheticResoRecord(22, { BathroomsFull: 2, BathroomsHalf: 1, YearBuilt: 2004, PublicRemarks: 'Synthetic remarks.' }));
    const unit = await unitRow(result.unitId!);
    expect(unit).toMatchObject({ bathrooms: 2.5, year_built: 2004, listing: null, source_extra: null });
  });

  it('holds what a landlord sent that the form has no field for, apart from the converted listing', async () => {
    const result = await ingestLandlord(disaster, submission('k6', { laundry: 'in unit', photos: [{ url: 'https://example.invalid/1.jpg' }] }));
    const unit = await unitRow(result.unitId!);
    expect(unit.source_extra).toEqual({ laundry: 'in unit', photos: [{ url: 'https://example.invalid/1.jpg' }] });
    expect(unit.listing).not.toHaveProperty('extra');
    expect(unit.listing.details).toMatchObject({ bathrooms: null });
  });

  it('holds every unread feed field for a feed whose licence allows it', async () => {
    const result = await asTester(disaster, (s) =>
      ingestRecord(s, keptFeedSource, resoAdapter, syntheticResoRecord(23, { PublicRemarks: 'Synthetic remarks.', EntryLevel: 2, PetsAllowed: ['Call'] }), NOW));
    expect((await unitRow(result.unitId!)).source_extra).toEqual({
      PublicRemarks: 'Synthetic remarks.', EntryLevel: 2, PetsAllowed: ['Call'], AccessibilityFeatures: [],
    });
  });

  it('refuses a detail outside its range, and anything but an object as the unread fields', async () => {
    const result = await ingestLandlord(disaster, submission('k7'));
    const set = (assignment: string) => pool.query(`UPDATE units SET ${assignment} WHERE id = $1`, [result.unitId]);
    await expect(set('bathrooms = 1.25')).rejects.toThrow(/check constraint/);
    await expect(set("furnished = 'yes'")).rejects.toThrow(/check constraint/);
    await expect(set("utilities_included = ARRAY['cable']")).rejects.toThrow(/check constraint/);
    await expect(set("property_type = 'castle'")).rejects.toThrow(/check constraint/);
    await expect(set('year_built = 98')).rejects.toThrow(/check constraint/);
    await expect(set("source_extra = '[]'")).rejects.toThrow(/check constraint/);
  });

  it('refuses an address with some parts missing', async () => {
    const result = await ingestLandlord(disaster, submission('k3'));
    await expect(pool.query('UPDATE units SET city = NULL WHERE id = $1', [result.unitId])).rejects.toThrow(/check constraint/);
  });
});

describe('a record the source sends again', () => {
  let disaster: string;
  beforeAll(async () => { disaster = await newDisaster(); });

  const LATER = new Date(NOW.getTime() + 5 * HOUR);
  const register = async (id: string, overrides: Record<string, unknown> = {}) => (await ingestLandlord(disaster, submission(id, overrides))).unitId!;
  const changesOf = async (unitId: string) =>
    (await pool.query('SELECT field, old_value, new_value, raw_record_id, source_id, changed_at, actor FROM unit_changes WHERE unit_id = $1 ORDER BY id', [unitId])).rows;
  const setStatus = async (unitId: string, ...path: ('held' | 'leased' | 'withdrawn')[]) => {
    if (path[0] === 'withdrawn') await asTester(disaster, (s) => changeUnitStatus(s, unitId, 'withdrawn', 'test setup'));
    else await setAside(pool, disaster, unitId, path.at(-1) as 'held' | 'leased');
  };

  it('applies a change to an available unit and keeps the value before and after', async () => {
    const unitId = await register('u1');
    const result = await ingestLandlord(disaster, submission('u1', { monthlyRentDollars: 1000, petsAllowed: ['cat', 'dog'] }), LATER);
    expect(result).toMatchObject({
      outcome: 'updated', unitId, detail: 'Updated: monthly rent $1,100.00 to $1,000.00; pets accepted dog to cat, dog.',
    });
    const unit = await unitRow(unitId);
    expect(unit).toMatchObject({ monthly_rent_cents: 100_000, pets_allowed: ['cat', 'dog'], status: 'available' });
    expect(unit.listing).toMatchObject({ monthlyRentCents: 100_000, petsAllowed: ['cat', 'dog'] });
    expect(unit.last_confirmed_at).toEqual(LATER);
    expect(await changesOf(unitId)).toEqual([
      { field: 'monthlyRentCents', old_value: 110_000, new_value: 100_000, raw_record_id: result.rawRecordId, source_id: landlordSource, changed_at: LATER, actor: 'tester' },
      { field: 'petsAllowed', old_value: ['dog'], new_value: ['cat', 'dog'], raw_record_id: result.rawRecordId, source_id: landlordSource, changed_at: LATER, actor: 'tester' },
    ]);
    const raw = await pool.query('SELECT outcome, unit_id FROM raw_records WHERE id = $1', [result.rawRecordId]);
    expect(raw.rows[0]).toEqual({ outcome: 'updated', unit_id: unitId });
    const audit = await pool.query("SELECT detail FROM audit_log WHERE entity_id = $1 AND action = 'unit.updated_from_source'", [unitId]);
    expect(audit.rows).toEqual([{ detail: { sourceId: landlordSource, rawRecordId: result.rawRecordId, fields: ['monthlyRentCents', 'petsAllowed'] } }]);
  });

  it('applies a changed detail, and one no longer stated, with history', async () => {
    const unitId = await register('d1', { bathrooms: 1, furnished: 'furnished', availableFrom: '2026-12-01' });
    const result = await ingestLandlord(disaster, submission('d1', { bathrooms: 1.5, availableFrom: '2026-12-01', yearBuilt: 1998 }), LATER);
    expect(result).toMatchObject({
      outcome: 'updated', detail: 'Updated: bathrooms 1 to 1.5; furnished furnished to not stated; year built not stated to 1998.',
    });
    expect(await detailRow(unitId)).toMatchObject({ bathrooms: 1.5, furnished: null, available_from: '2026-12-01', year_built: 1998 });
    expect((await changesOf(unitId)).map((c) => [c.field, c.old_value, c.new_value])).toEqual([
      ['bathrooms', 1, 1.5], ['furnished', 'furnished', null], ['yearBuilt', null, 1998],
    ]);
  });

  it('applies a changed date and list of utilities', async () => {
    const unitId = await register('d2', { availableFrom: '2026-12-01', utilitiesIncluded: ['water'] });
    const result = await ingestLandlord(disaster, submission('d2', { availableFrom: '2027-01-15', utilitiesIncluded: [] }), LATER);
    expect(result.outcome).toBe('updated');
    expect(await detailRow(unitId)).toMatchObject({ available_from: '2027-01-15', utilities_included: [] });
  });

  it('replaces the unread fields with the latest without calling it a change', async () => {
    const unitId = await register('d3', { laundry: 'in unit' });
    const result = await ingestLandlord(disaster, submission('d3', { laundry: 'shared', storage: true }), LATER);
    expect(result.outcome).toBe('duplicate');
    expect((await unitRow(unitId)).source_extra).toEqual({ laundry: 'shared', storage: true });
    expect(await changesOf(unitId)).toEqual([]);
  });

  it('does not touch the unread fields when the record is sent for review', async () => {
    const unitId = await register('d4', { laundry: 'in unit' });
    await setStatus(unitId, 'held');
    const result = await ingestLandlord(disaster, submission('d4', { laundry: 'shared', bathrooms: 2 }), LATER);
    expect(result.outcome).toBe('rejected');
    expect(await unitRow(unitId)).toMatchObject({ source_extra: { laundry: 'in unit' }, bathrooms: null });
  });

  it('changes nothing and records nothing when the record is the same', async () => {
    const unitId = await register('u2');
    const result = await ingestLandlord(disaster, submission('u2'), LATER);
    expect(result).toMatchObject({ outcome: 'duplicate', unitId, detail: 'This source already supplied this record. Nothing in it has changed.' });
    expect(await changesOf(unitId)).toEqual([]);
    expect((await unitRow(unitId)).last_confirmed_at).toEqual(LATER);
  });

  it('works the rent limit out again when the bedroom count changes', async () => {
    const unitId = await register('u3');
    const result = await ingestLandlord(disaster, submission('u3', { bedrooms: 3 }));
    expect(result.outcome).toBe('updated');
    expect(await unitRow(unitId)).toMatchObject({ bedrooms: 3, fmr_cents: 150_000 });
    expect((await changesOf(unitId)).map((c) => c.field)).toEqual(['bedrooms', 'fmrCents']);
    // Same rent area as before, so where the limit came from is not a change.
    expect((await unitRow(unitId)).fmr_area_id).toBe(await areaIdOf(disaster));
  });

  it('keeps the limit a unit came in with when newer rent data arrives, until its bedroom count changes', async () => {
    const other = await newDisaster();
    const firstArea = await areaIdOf(other);
    const unitId = (await ingestLandlord(other, submission('u3b'))).unitId!;
    const newerArea = await createFmrArea(pool, {
      disasterId: other, name: 'Synthetic FMR Area', fiscalYear: 2028, area: AREA, ratesCents: RATES.map((r) => r + 10_000),
    });

    const nextYear = { rentAsOf: new Date('2027-10-02T12:00:00Z') };
    await ingestLandlord(other, submission('u3b', { monthlyRentDollars: 1150 }), NOW, nextYear);
    expect(await unitRow(unitId)).toMatchObject({ fmr_cents: 110_000, fmr_area_id: firstArea });

    const result = await ingestLandlord(other, submission('u3b', { monthlyRentDollars: 1150, bedrooms: 3 }), NOW, nextYear);
    expect(result.detail).toContain('Fair Market Rent area or data');
    expect(await unitRow(unitId)).toMatchObject({ bedrooms: 3, fmr_cents: 160_000, fmr_area_id: newerArea });
    expect((await changesOf(unitId)).filter((c) => c.field === 'fmrAreaId')).toMatchObject([{ old_value: firstArea, new_value: newerArea }]);
  });

  it('does not use rents for a fiscal year that has not started', async () => {
    const other = await newDisaster();
    const firstArea = await areaIdOf(other);
    await createFmrArea(pool, {
      disasterId: other, name: 'Synthetic FMR Area', fiscalYear: 2028, area: AREA, ratesCents: RATES.map((r) => r + 10_000),
    });
    const early = { rentAsOf: new Date('2027-09-30T12:00:00Z') };
    const result = await ingestLandlord(other, submission('u3c'), NOW, early);
    expect(result.detail).toContain('FY 2027.');
    expect(await unitRow(result.unitId!)).toMatchObject({ fmr_cents: 110_000, fmr_area_id: firstArea });
  });

  it('takes back a rent approval when the rent rises', async () => {
    const unitId = await register('u4');
    await pool.query("UPDATE units SET rent_approval_granted = 'regional' WHERE id = $1", [unitId]);
    const result = await ingestLandlord(disaster, submission('u4', { monthlyRentDollars: 1300 }));
    expect(result.outcome).toBe('updated');
    expect(result.detail).toContain('rent approval regional to none (must be given again)');
    expect(await unitRow(unitId)).toMatchObject({ monthly_rent_cents: 130_000, rent_approval_granted: 'none' });
  });

  it('keeps a rent approval when the rent falls', async () => {
    const unitId = await register('u5');
    await pool.query("UPDATE units SET rent_approval_granted = 'regional' WHERE id = $1", [unitId]);
    await ingestLandlord(disaster, submission('u5', { monthlyRentDollars: 1000 }));
    expect((await unitRow(unitId)).rent_approval_granted).toBe('regional');
  });

  it('never lets a landlord\'s answer replace an inspection finding', async () => {
    const unitId = await register('u6');
    await pool.query(`UPDATE units SET accessibility = '{"ramp": {"present": false, "evidence": "inspected"}}' WHERE id = $1`, [unitId]);
    const result = await ingestLandlord(disaster, submission('u6', { accessibilityAnswers: { ramp: true, grab_bars: true } }));
    expect(result.outcome).toBe('updated');
    expect((await unitRow(unitId)).accessibility).toEqual({
      ramp: { present: false, evidence: 'inspected' },
      grab_bars: { present: true, evidence: 'landlord_attested' },
    });
  });

  it('keeps an answer the landlord leaves out the second time', async () => {
    const unitId = await register('u7');
    const result = await ingestLandlord(disaster, submission('u7', { accessibilityAnswers: {} }));
    expect(result.outcome).toBe('duplicate');
    expect((await unitRow(unitId)).accessibility).toEqual({ ramp: { present: true, evidence: 'landlord_attested' } });
  });

  it('works the program fit out again when the stated use changes', async () => {
    const unitId = await register('u8');
    const result = await ingestLandlord(disaster, submission('u8', { propertyUse: 'general_rental' }));
    expect(result.outcome).toBe('updated');
    expect(await unitRow(unitId)).toMatchObject({ property_use: 'general_rental', program_fit: 'rental_assistance_referral' });
  });

  it('moves the unit to a new landlord contact and keeps the old one in the history', async () => {
    const unitId = await register('u9');
    const before = (await unitRow(unitId)).landlord_id;
    const contact = { displayName: 'New Manager', email: 'manager@example.invalid', phone: null, preferredChannel: 'email' };
    const result = await ingestLandlord(disaster, submission('u9', { contact }));
    expect(result).toMatchObject({ outcome: 'updated', detail: 'Updated: landlord contact.' });
    const after = (await unitRow(unitId)).landlord_id;
    expect(after).not.toBe(before);
    expect((await pool.query('SELECT email FROM landlords WHERE id = $1', [after])).rows[0].email).toBe('manager@example.invalid');
    expect(await changesOf(unitId)).toMatchObject([{ field: 'landlordId', old_value: before, new_value: after }]);
  });

  it('refuses a re-sent record that names a different address, and says which unit', async () => {
    const unitId = await register('u10');
    const result = await ingestLandlord(disaster, submission('u10', { address: { line1: '77 Pine Court', city: 'Exampleville', state: 'TN', postalCode: '38000' }, monthlyRentDollars: 900 }));
    expect(result).toMatchObject({ outcome: 'rejected', unitId });
    expect(result.detail).toContain('different address ("77 Pine Court, Exampleville, TN 38000")');
    expect(result.detail).toContain('Nothing was applied. Needs review.');
    expect(await unitRow(unitId)).toMatchObject({ address_text: 'u10 Oak Street, Exampleville, TN 38000', monthly_rent_cents: 110_000 });
    expect(await changesOf(unitId)).toEqual([]);
  });

  it('applies a rewording of the same address', async () => {
    const unitId = await register('u11');
    const result = await ingestLandlord(disaster, submission('u11', { address: { line1: 'U11 OAK ST.', city: 'Exampleville', state: 'TN', postalCode: '38000' } }));
    expect(result.outcome).toBe('updated');
    expect(await unitRow(unitId)).toMatchObject({ address_text: 'U11 OAK ST., Exampleville, TN 38000', address_line1: 'U11 OAK ST.', address_key: 'U11 OAK ST||38000' });
  });

  it('refuses a re-sent record that puts the unit somewhere else, and never moves it', async () => {
    const unitId = await register('u12');
    const far = await ingestLandlord(disaster, submission('u12', { location: { lat: 35.01, lon: -90 }, monthlyRentDollars: 900 }));
    expect(far).toMatchObject({ outcome: 'rejected', unitId });
    expect(far.detail).toMatch(/puts the unit \d+ m from where it was registered/);
    const near = await ingestLandlord(disaster, submission('u12', { location: { lat: 35.001, lon: -90 }, monthlyRentDollars: 900 }));
    expect(near.outcome).toBe('updated');
    const at = (await pool.query('SELECT ST_Y(location::geometry) AS lat FROM units WHERE id = $1', [unitId])).rows[0];
    expect(at.lat).toBe(35);
  });

  it('does not ask the geocoder again', async () => {
    const unitId = await register('u13');
    let asked = 0;
    const counting: Geocoder = { geocode: async () => { asked += 1; return { ok: false, reason: 'not expected' }; } };
    const result = await asTester(disaster, (s) =>
      ingestRecord(s, landlordSource, landlordEntryAdapter, submission('u13', { location: undefined, monthlyRentDollars: 900 }), NOW, { geocoder: counting, enteredBy: OWNER }),
    );
    expect(result).toMatchObject({ outcome: 'updated', unitId });
    expect(asked).toBe(0);
  });

  it.each([['held'], ['held', 'leased'], ['withdrawn']] as const)('does not change a unit that is %s %s', async (...path) => {
    const id = `u14-${path.join('-')}`;
    const unitId = await register(id);
    await setStatus(unitId, ...path);
    const status = path[path.length - 1]!;
    const result = await ingestLandlord(disaster, submission(id, { monthlyRentDollars: 900, vacantNow: false }));
    expect(result).toMatchObject({ outcome: 'rejected', unitId });
    expect(result.detail).toBe(`The unit is ${status} and the re-sent record changes it (monthly rent $1,100.00 to $900.00). Nothing was applied. Needs review.`);
    expect(await unitRow(unitId)).toMatchObject({ monthly_rent_cents: 110_000, status });
    expect(await changesOf(unitId)).toEqual([]);
  });

  it('records a held unit\'s landlord saying it is still vacant', async () => {
    const unitId = await register('u15');
    await setStatus(unitId, 'held');
    const result = await ingestLandlord(disaster, submission('u15'), LATER);
    expect(result.outcome).toBe('duplicate');
    expect(await unitRow(unitId)).toMatchObject({ status: 'held', last_confirmed_at: LATER });
  });

  it.each([['held', 'leased'], ['withdrawn']] as const)('asks a person when the landlord says a %s %s unit is vacant', async (...path) => {
    const id = `u16-${path.join('-')}`;
    const unitId = await register(id);
    await setStatus(unitId, ...path);
    const status = path[path.length - 1]!;
    const result = await ingestLandlord(disaster, submission(id), LATER);
    expect(result).toMatchObject({ outcome: 'rejected', unitId, detail: `The unit is ${status} and the landlord now says it is vacant. Nothing was applied. Needs review.` });
    expect(await unitRow(unitId)).toMatchObject({ status, last_confirmed_at: NOW });
  });

  it('keeps what a joined source says with its link, and leaves the unit to the source that ranks higher', async () => {
    const unitId = await register('u17', { address: { line1: '600 Elm Avenue', city: 'Exampleville', state: 'TN', postalCode: '38000' } });
    const record = (overrides: Record<string, unknown> = {}) =>
      syntheticResoRecord(1, { ListingKey: 'LINK-1', StreetNumber: '600', StreetName: 'Elm', StreetSuffix: 'Ave', Latitude: 35, Longitude: -90, ...overrides });
    expect(await ingestFeed(disaster, record())).toMatchObject({ outcome: 'duplicate', unitId });
    const again = await ingestFeed(disaster, record({ ListPrice: 5 }));
    expect(again).toMatchObject({ outcome: 'duplicate', unitId });
    expect(again.detail).toContain('What it says has changed and is kept with its link. Nothing about the unit changed');
    expect((await unitRow(unitId)).monthly_rent_cents).toBe(110_000);
    expect(await changesOf(unitId)).toEqual([]);
    const link = await pool.query("SELECT stated -> 'monthlyRentCents' AS rent, stated_raw_record_id FROM unit_sources WHERE unit_id = $1 AND source_ref = 'LINK-1'", [unitId]);
    expect(link.rows).toEqual([{ rent: 500, stated_raw_record_id: again.rawRecordId }]);
  });

  it('applies a feed\'s own changes, including a first contact for a unit that had none', async () => {
    const unitId = (await ingestFeed(disaster, syntheticResoRecord(41, { ListAgentEmail: null }))).unitId!;
    expect((await unitRow(unitId)).landlord_id).toBeNull();
    const result = await ingestFeed(disaster, syntheticResoRecord(41, { ListPrice: 1234 }), LATER);
    expect(result.outcome).toBe('updated');
    const unit = await unitRow(unitId);
    expect(unit).toMatchObject({ monthly_rent_cents: 123_400, listing: null, last_confirmed_at: null });
    expect(unit.landlord_id).not.toBeNull();
    expect(await changesOf(unitId)).toMatchObject([
      { field: 'monthlyRentCents', new_value: 123_400 },
      { field: 'landlordId', old_value: null, new_value: unit.landlord_id },
    ]);
  });

  it('keeps the change history append-only and inside its disaster', async () => {
    const unitId = await register('u18');
    await ingestLandlord(disaster, submission('u18', { monthlyRentDollars: 900 }));
    for (const sql of ["UPDATE unit_changes SET field = 'x'", 'DELETE FROM unit_changes']) {
      await expect(asTester(disaster, (s) => s.client.query(sql)), sql).rejects.toThrow(/permission denied/);
      await expect(pool.query(sql), sql).rejects.toThrow();
    }
    await expect(pool.query('TRUNCATE unit_changes')).rejects.toThrow();
    const other = await newDisaster();
    const seen = await asTester(other, (s) => s.client.query('SELECT count(*)::int AS n FROM unit_changes'));
    expect(seen.rows[0].n).toBe(0);
    expect((await changesOf(unitId)).length).toBe(1);
  });
});

describe('a source withdraws a record', () => {
  let disaster: string;
  beforeAll(async () => { disaster = await newDisaster(); });

  const register = async (id: string) => (await ingestLandlord(disaster, submission(id))).unitId!;
  const registerFeed = async (n: number) => (await ingestFeed(disaster, syntheticResoRecord(n))).unitId!;
  const setStatus = async (unitId: string, ...path: ('held' | 'leased' | 'withdrawn')[]) => {
    if (path[0] === 'withdrawn') await asTester(disaster, (s) => changeUnitStatus(s, unitId, 'withdrawn', 'test setup'));
    else await setAside(pool, disaster, unitId, path.at(-1) as 'held' | 'leased');
  };
  const lastEvent = async (unitId: string) =>
    (await pool.query('SELECT from_status, to_status, reason FROM unit_status_events WHERE unit_id = $1 ORDER BY id DESC LIMIT 1', [unitId])).rows[0];

  it('withdraws an available unit when its landlord takes it back', async () => {
    const unitId = await register('w1');
    const result = await ingestLandlord(disaster, { submissionId: 'w1', withdraw: true, reason: 'Sold the house' });
    expect(result).toMatchObject({ outcome: 'removed', unitId, detail: 'Withdrawn: the landlord withdrew the unit: Sold the house.' });
    expect((await unitRow(unitId)).status).toBe('withdrawn');
    expect(await lastEvent(unitId)).toEqual({
      from_status: 'available', to_status: 'withdrawn', reason: 'source withdrew the record: the landlord withdrew the unit: Sold the house',
    });
    const raw = await pool.query('SELECT outcome, unit_id, payload FROM raw_records WHERE id = $1', [result.rawRecordId]);
    expect(raw.rows[0]).toEqual({ outcome: 'removed', unit_id: unitId, payload: { submissionId: 'w1', withdraw: true, reason: 'Sold the house' } });
  });

  it('withdraws a held unit on the landlord\'s own word', async () => {
    const unitId = await register('w2');
    await setStatus(unitId, 'held');
    const result = await ingestLandlord(disaster, { submissionId: 'w2', withdraw: true });
    expect(result.outcome).toBe('removed');
    expect(result.detail).toContain('that hold has ended');
    expect((await unitRow(unitId)).status).toBe('withdrawn');
  });

  it('pauses an available unit when its feed stops offering it, and never withdraws it', async () => {
    const unitId = await registerFeed(31);
    const result = await ingestFeed(disaster, syntheticResoRecord(31, { StandardStatus: 'Closed' }));
    expect(result).toMatchObject({
      outcome: 'paused', unitId,
      detail: 'This source no longer offers the unit (the feed reports StandardStatus "Closed"). The unit is paused: it is not offered to a household until its owner or manager confirms it is still vacant, or a reviewer restores it.',
    });
    expect(await unitRow(unitId)).toMatchObject({ status: 'paused', unanswered_gone_at: NOW });
    expect(await lastEvent(unitId)).toEqual({
      from_status: 'available', to_status: 'paused', reason: 'a source said the unit is gone: the feed reports StandardStatus "Closed"',
    });
    const raw = await pool.query('SELECT outcome, unit_id FROM raw_records WHERE id = $1', [result.rawRecordId]);
    expect(raw.rows[0]).toEqual({ outcome: 'paused', unit_id: unitId });
  });

  it('keeps the word of a feed that stops offering a held unit, and pauses the unit when the hold is released', async () => {
    const unitId = await registerFeed(32);
    await setStatus(unitId, 'held');
    const result = await ingestFeed(disaster, syntheticResoRecord(32, { StandardStatus: 'Pending' }));
    expect(result).toMatchObject({ outcome: 'ignored', unitId });
    expect(result.detail).toContain('The unit is held, so its status does not change now. If it comes back on offer it will be paused');
    expect(await unitRow(unitId)).toMatchObject({ status: 'held', unanswered_gone_at: NOW });
    expect((await pool.query("SELECT count(*)::int AS n FROM audit_log WHERE entity_id = $1 AND action = 'unit.said_gone_unanswered'", [unitId])).rows[0].n).toBe(1);

    expect(await releaseHoldOn(pool, disaster, unitId)).toBe('paused');
    expect(await unitRow(unitId)).toMatchObject({ status: 'paused', unanswered_gone_at: NOW });
    expect(await lastEvent(unitId)).toMatchObject({ from_status: 'held', to_status: 'paused' });
    expect((await lastEvent(unitId)).reason).toContain('hold released');
  });

  it('leaves a leased unit alone when its landlord withdraws it, and asks a person', async () => {
    const unitId = await register('w3');
    await setStatus(unitId, 'held', 'leased');
    const result = await ingestLandlord(disaster, { submissionId: 'w3', withdraw: true });
    expect(result).toMatchObject({ outcome: 'rejected', unitId });
    expect(result.detail).toContain('The unit is leased');
    expect(await unitRow(unitId)).toMatchObject({ status: 'leased', unanswered_gone_at: null });
  });

  it('keeps the word of a feed that stops offering a leased unit, and changes nothing else', async () => {
    const unitId = await registerFeed(33);
    await setStatus(unitId, 'held', 'leased');
    const result = await ingestFeed(disaster, syntheticResoRecord(33, { StandardStatus: 'Closed' }));
    expect(result).toMatchObject({ outcome: 'ignored', unitId });
    expect(result.detail).toContain('The unit is leased');
    expect(await unitRow(unitId)).toMatchObject({ status: 'leased', unanswered_gone_at: NOW });
  });

  it('ignores a withdrawal of a unit that is already withdrawn', async () => {
    const unitId = await register('w4');
    await ingestLandlord(disaster, { submissionId: 'w4', withdraw: true });
    const again = await ingestLandlord(disaster, { submissionId: 'w4', withdraw: true });
    expect(again).toMatchObject({ outcome: 'ignored', unitId });
    const events = await pool.query('SELECT count(*)::int AS n FROM unit_status_events WHERE unit_id = $1', [unitId]);
    expect(events.rows[0].n).toBe(2);
  });

  it('ignores a withdrawal of a record it never held, and keeps it', async () => {
    const result = await ingestFeed(disaster, { ListingKey: 'NEVER-SEEN', StandardStatus: 'Closed' });
    expect(result).toMatchObject({ outcome: 'ignored', unitId: null });
    const raw = await pool.query('SELECT outcome, unit_id FROM raw_records WHERE id = $1', [result.rawRecordId]);
    expect(raw.rows[0]).toEqual({ outcome: 'ignored', unit_id: null });
  });

  it('pauses a unit when a source that was only linked to it says it is gone, and never withdraws it', async () => {
    const unitId = (await ingestLandlord(disaster, submission('w5', { address: { line1: '700 Elm Avenue', city: 'Exampleville', state: 'TN', postalCode: '38000' } }))).unitId!;
    const record = (overrides: Record<string, unknown> = {}) =>
      syntheticResoRecord(1, { ListingKey: 'LINK-W5', StreetNumber: '700', StreetName: 'Elm', StreetSuffix: 'Ave', Latitude: 35, Longitude: -90, ...overrides });
    await ingestFeed(disaster, record());
    const result = await ingestFeed(disaster, record({ StandardStatus: 'Closed' }), new Date(NOW.getTime() + HOUR));
    expect(result).toMatchObject({ outcome: 'paused', unitId });
    expect(await unitRow(unitId)).toMatchObject({ status: 'paused', unanswered_gone_at: new Date(NOW.getTime() + HOUR) });
  });

  it('does not withdraw another disaster\'s unit with the same record id', async () => {
    const unitId = await register('w6');
    const other = await newDisaster();
    const result = await ingestLandlord(other, { submissionId: 'w6', withdraw: true });
    expect(result).toMatchObject({ outcome: 'ignored', unitId: null });
    expect((await unitRow(unitId)).status).toBe('available');
  });

  it('refuses a raw record that claims a change without naming the unit', async () => {
    const result = await ingestFeed(disaster, { ListingKey: 'NEVER-SEEN-2', StandardStatus: 'Closed' });
    for (const outcome of ['accepted', 'duplicate', 'updated', 'removed', 'paused']) {
      await expect(
        pool.query(
          `INSERT INTO raw_records (disaster_id, source_id, format, received_at, payload, payload_text, payload_sha256, outcome, unit_id, detail)
           SELECT disaster_id, source_id, format, received_at, payload, payload_text, payload_sha256, $2, NULL, detail FROM raw_records WHERE id = $1`,
          [result.rawRecordId, outcome],
        ),
        outcome,
      ).rejects.toThrow(/check constraint/);
    }
  });
});

describe('a paused unit', () => {
  let disaster: string;
  beforeAll(async () => { disaster = await newDisaster(); });
  const at = (hours: number) => new Date(NOW.getTime() + hours * HOUR);
  const elm = (n: number) => ({ line1: `${n} Elm Avenue`, city: 'Exampleville', state: 'TN', postalCode: '38000' });
  const feedAt = (n: number, overrides: Record<string, unknown> = {}) =>
    syntheticResoRecord(1, { ListingKey: `P-${n}`, StreetNumber: String(n), StreetName: 'Elm', StreetSuffix: 'Ave', Latitude: 35, Longitude: -90, ...overrides });
  /** A unit its owner entered at hour 0 and a feed joined at hour 1, paused by the feed at `goneAt`. */
  const paused = async (n: number, goneAt = at(2)) => {
    const unitId = (await ingestLandlord(disaster, submission(`p${n}`, { address: elm(n) }))).unitId!;
    expect(await ingestFeed(disaster, feedAt(n), at(1))).toMatchObject({ unitId });
    expect(await ingestFeed(disaster, feedAt(n, { StandardStatus: 'Closed' }), goneAt)).toMatchObject({ outcome: 'paused', unitId });
    return unitId;
  };
  const due = (hours: number) => asTester(disaster, (s) => requestDueConfirmations(s, DEFAULT_VACANCY_REQUEST_POLICY, at(hours)));
  const events = async (unitId: string) =>
    (await pool.query('SELECT from_status, to_status FROM unit_status_events WHERE unit_id = $1 ORDER BY id', [unitId])).rows.map((e) => `${e.from_status}>${e.to_status}`);

  it('is never matched', async () => {
    const unitId = await paused(801);
    await asTester(disaster, (s) => registerHousehold(s, {
      caseId: 'case-paused', householdSize: 2, requiredAccessibility: [], pets: [],
      anchors: [{ kind: 'damaged_dwelling', location: { lat: 35, lon: -90 } }],
      priorityTier: 1, registeredAt: new Date('2026-11-01T00:00:00Z'),
    }));
    const run = await asTester(disaster, (s) => runAndRecordMatch(s, DEFAULT_POLICY, at(3)));
    expect(JSON.stringify(run)).not.toContain(unitId);
  });

  it('is asked about at once, however fresh its confirmation, and comes back when its landlord says it is still vacant', async () => {
    const unitId = await paused(802);
    // Confirmed at hour 0, so by age alone nobody would be asked until hour 48.
    const asked = (await due(3)).filter((r) => r.unitId === unitId);
    expect(asked).toHaveLength(1);
    expect((await due(4)).filter((r) => r.unitId === unitId)).toEqual([]);
    await asTester(disaster, (s) => answerVacancyRequest(s, { requestId: asked[0]!.id, stillVacant: true, answeredAt: at(5) }));
    expect(await unitRow(unitId)).toMatchObject({ status: 'available', unanswered_gone_at: null, last_confirmed_at: at(5) });
    expect(await events(unitId)).toEqual(['null>available', 'available>paused', 'paused>available']);
    // The feed still says the unit is gone. That was answered, so it does not pause the unit again by standing there.
    expect((await pool.query('SELECT offered FROM unit_sources WHERE unit_id = $1 AND source_ref = $2', [unitId, 'P-802'])).rows[0].offered).toBe(false);
    expect((await due(6)).filter((r) => r.unitId === unitId)).toEqual([]);
  });

  it('is withdrawn when its landlord says it is no longer vacant', async () => {
    const unitId = await paused(803);
    const asked = (await due(3)).filter((r) => r.unitId === unitId);
    await asTester(disaster, (s) => answerVacancyRequest(s, { requestId: asked[0]!.id, stillVacant: false, answeredAt: at(5) }));
    expect((await unitRow(unitId)).status).toBe('withdrawn');
    expect(await events(unitId)).toEqual(['null>available', 'available>paused', 'paused>withdrawn']);
  });

  it('stays paused on an answer the landlord gave before the source spoke', async () => {
    const unitId = (await ingestLandlord(disaster, submission('p804', { address: elm(804) }))).unitId!;
    await ingestFeed(disaster, feedAt(804), at(1));
    const asked = (await due(49)).filter((r) => r.unitId === unitId);
    expect(asked).toHaveLength(1);
    await ingestFeed(disaster, feedAt(804, { StandardStatus: 'Closed' }), at(60));
    // The answer was given at hour 50 and reaches us late.
    await asTester(disaster, (s) => answerVacancyRequest(s, { requestId: asked[0]!.id, stillVacant: true, answeredAt: at(50) }));
    expect(await unitRow(unitId)).toMatchObject({ status: 'paused', unanswered_gone_at: at(60), last_confirmed_at: at(50) });
  });

  it('does not pause on a "gone" that the landlord has already answered', async () => {
    const unitId = (await ingestLandlord(disaster, submission('p805', { address: elm(805) }))).unitId!;
    await ingestFeed(disaster, feedAt(805), at(-3));
    // Received at hour -1, before the landlord's word at hour 0, and only reaching the unit now.
    const result = await ingestFeed(disaster, feedAt(805, { StandardStatus: 'Closed' }), at(-1));
    expect(result.outcome).not.toBe('paused');
    expect(result.detail).toContain('confirmed the unit vacant on 2026-11-21, after this was received');
    expect(await unitRow(unitId)).toMatchObject({ status: 'available', unanswered_gone_at: null });
    expect((await pool.query('SELECT offered FROM unit_sources WHERE unit_id = $1 AND source_ref = $2', [unitId, 'P-805'])).rows[0].offered).toBe(false);
  });

  it('comes back on the owner\'s own word in a record sent after the source spoke, and not on one sent without it', async () => {
    const unitId = await paused(806);
    const quiet = await ingestLandlord(disaster, submission('p806', { address: elm(806), monthlyRentDollars: 1000, vacantNow: false }), at(3));
    expect(quiet).toMatchObject({ outcome: 'updated', unitId });
    expect(quiet.detail).toContain('The unit stays paused');
    expect(await unitRow(unitId)).toMatchObject({ status: 'paused', monthly_rent_cents: 100_000 });

    const vacant = await ingestLandlord(disaster, submission('p806', { address: elm(806), monthlyRentDollars: 1000 }), at(4));
    expect(vacant.detail).toContain('The landlord says the unit is vacant, after a source said it was gone, so it is on offer again.');
    expect(await unitRow(unitId)).toMatchObject({ status: 'available', unanswered_gone_at: null, last_confirmed_at: at(4) });
  });

  it('stays paused when the source that said gone offers it again, and when another says gone the time moves on', async () => {
    const unitId = await paused(807);
    const back = await ingestFeed(disaster, feedAt(807), at(3));
    expect(back.detail).toContain('The unit stays paused');
    expect(await unitRow(unitId)).toMatchObject({ status: 'paused', unanswered_gone_at: at(2) });
    const again = await ingestFeed(disaster, feedAt(807, { StandardStatus: 'Closed' }), at(4));
    expect(again.outcome).not.toBe('paused');
    expect(again.detail).toContain('The unit was already paused, and stays paused.');
    expect(await unitRow(unitId)).toMatchObject({ status: 'paused', unanswered_gone_at: at(4) });
    expect(await events(unitId)).toEqual(['null>available', 'available>paused']);
  });

  it('is withdrawn by its landlord like any unit on offer', async () => {
    const unitId = await paused(808);
    const result = await ingestLandlord(disaster, { submissionId: 'p808', withdraw: true }, at(3));
    expect(result).toMatchObject({ outcome: 'removed', unitId });
    expect(result.detail).toContain('The unit was paused because a source had said it was gone.');
    expect((await unitRow(unitId)).status).toBe('withdrawn');
  });

  it('pauses on a landlord\'s withdrawal that arrives through a record joined later, instead of withdrawing', async () => {
    const unitId = (await ingestFeed(disaster, feedAt(809))).unitId!;
    expect(await ingestLandlord(disaster, submission('p809', { address: elm(809), vacantNow: false }), at(1))).toMatchObject({ unitId });
    const result = await ingestLandlord(disaster, { submissionId: 'p809', withdraw: true }, at(2));
    expect(result).toMatchObject({ outcome: 'paused', unitId });
    expect((await unitRow(unitId)).status).toBe('paused');
  });

  it('lets a held unit\'s landlord answer the source, so the unit is not paused when the hold ends', async () => {
    const unitId = (await ingestLandlord(disaster, submission('p810', { address: elm(810) }))).unitId!;
    await ingestFeed(disaster, feedAt(810, { BedroomsTotal: 2 }), at(1));
    await setAside(pool, disaster, unitId);
    const gone = await ingestFeed(disaster, feedAt(810, { BedroomsTotal: 2, StandardStatus: 'Pending' }), at(2));
    expect(gone).toMatchObject({ outcome: 'ignored', unitId });
    expect((await unitRow(unitId)).unanswered_gone_at).toEqual(at(2));
    const asked = (await due(3)).filter((r) => r.unitId === unitId);
    expect(asked).toHaveLength(1);
    await asTester(disaster, (s) => answerVacancyRequest(s, { requestId: asked[0]!.id, stillVacant: true, answeredAt: at(4) }));
    expect(await unitRow(unitId)).toMatchObject({ status: 'held', unanswered_gone_at: null });
    expect(await releaseHoldOn(pool, disaster, unitId)).toBe('available');
  });

  it('asks a person when a source leaving a held unit would change what the household was offered', async () => {
    const unitId = (await ingestFeed(disaster, feedAt(812))).unitId!;
    expect(await ingestLandlord(disaster, submission('p812', { address: elm(812), monthlyRentDollars: 1000 }), at(1))).toMatchObject({ outcome: 'updated', unitId });
    await setAside(pool, disaster, unitId);
    const before = await unitRow(unitId);
    const result = await ingestLandlord(disaster, { submissionId: 'p812', withdraw: true }, at(2));
    expect(result).toMatchObject({ outcome: 'rejected', unitId });
    expect(result.detail).toContain('The unit is held, and leaving this source out would change it (');
    expect(result.detail).toContain('Nothing was changed. Needs review.');
    // Nothing is kept, including that the source spoke.
    expect(await unitRow(unitId)).toEqual(before);
    expect((await pool.query('SELECT offered FROM unit_sources WHERE unit_id = $1 AND source_ref = $2', [unitId, 'p812'])).rows[0].offered).toBe(true);
  });

  it('cannot be paused by hand, and the database refuses a pause with nothing behind it', async () => {
    const unitId = (await ingestLandlord(disaster, submission('p811', { address: elm(811) }))).unitId!;
    await expect(asTester(disaster, (s) => changeUnitStatus(s, unitId, 'paused', 'because'))).rejects.toThrow(/paused only by a source/);
    await expect(pool.query("UPDATE units SET status = 'paused' WHERE id = $1", [unitId])).rejects.toThrow(/units_unanswered_gone_check/);
    await expect(pool.query('UPDATE units SET unanswered_gone_at = now() WHERE id = $1', [unitId])).rejects.toThrow(/units_unanswered_gone_check/);
  });

  it('still says what its links say', async () => {
    const check = await asTester(disaster, checkUnitsAgainstLinks);
    expect(check.mismatches.filter((m) => m.status === 'paused' || m.status === 'available')).toEqual([]);
    expect(check.misfiled).toEqual([]);
  });
});

describe('a listing that drops out of a source\'s full run', () => {
  const at = (hours: number) => new Date(NOW.getTime() + hours * HOUR);
  const key = (n: number) => `SYN-${n}`;
  /** A disaster holding feed listings `from`..`to`, all first seen at hour 0. */
  const withListings = async (from: number, to: number) => {
    const disaster = await newDisaster();
    const units = new Map<number, string>();
    for (let n = from; n <= to; n += 1) units.set(n, (await ingestFeed(disaster, syntheticResoRecord(n))).unitId!);
    return { disaster, units };
  };
  const run = (identifiers: string[], overrides: Partial<SourceRun> = {}): SourceRun =>
    ({ sourceId: feedSource, startedAt: at(1), finishedAt: at(1.1), complete: true, identifiers, ...overrides });
  const reconcile = (disaster: string, r: SourceRun) => asTester(disaster, (s) => reconcileSource(s, r));
  const statuses = async (disaster: string) =>
    (await pool.query('SELECT source_ref, status FROM units WHERE disaster_id = $1 ORDER BY source_ref', [disaster])).rows.map((u) => `${u.source_ref}:${u.status}`);
  const runs = async (disaster: string) =>
    (await pool.query(
      'SELECT started_at, finished_at, complete, identifier_count, identifiers_sha256, offered_before, missing, result, actor FROM source_runs WHERE disaster_id = $1 ORDER BY id',
      [disaster],
    )).rows;

  it('pauses the unit of each listing a complete run does not carry, and records the run', async () => {
    const { disaster, units } = await withListings(50, 52);
    const result = await reconcile(disaster, run([key(50), key(52), key(52), 'SYN-NEVER-HELD']));
    expect(result).toMatchObject({ result: 'applied', offeredBefore: 3, missing: 1 });
    expect(result.detail).toBe('The run carries 3 listings and is missing 1 of the 3 held from this source as on offer. Each was treated as the source saying the listing is gone: 1 paused.');
    expect(result.records).toHaveLength(1);
    expect(result.records[0]).toMatchObject({ outcome: 'paused', unitId: units.get(51) });
    expect(result.records[0]!.detail).toContain('the listing was not among the 3 the source held in its full run of 2026-11-21T13:00:00.000Z');
    expect(await statuses(disaster)).toEqual(['SYN-50:available', 'SYN-51:paused', 'SYN-52:available']);
    // The source is taken to have said so when the run finished.
    expect(await unitRow(units.get(51)!)).toMatchObject({ unanswered_gone_at: at(1.1) });
    const raw = await pool.query('SELECT format, outcome, source_ref, received_at, payload FROM raw_records WHERE id = $1', [result.records[0]!.rawRecordId]);
    expect(raw.rows[0]).toEqual({
      format: 'source-reconciliation-v1', outcome: 'paused', source_ref: 'SYN-51', received_at: at(1.1),
      payload: { listingId: 'SYN-51', runStartedAt: at(1).toISOString(), runFinishedAt: at(1.1).toISOString(), identifierCount: 3 },
    });
    expect(await runs(disaster)).toEqual([{
      started_at: at(1), finished_at: at(1.1), complete: true, identifier_count: 3,
      identifiers_sha256: createHash('sha256').update(['SYN-50', 'SYN-52', 'SYN-NEVER-HELD'].join('\n')).digest('hex'),
      offered_before: 3, missing: 1, result: 'applied', actor: 'tester',
    }]);
    const trail = await pool.query("SELECT detail FROM audit_log WHERE disaster_id = $1 AND action = 'source.reconciled'", [disaster]);
    expect(trail.rows).toMatchObject([{ detail: { runId: result.runId, result: 'applied', offeredBefore: 3, missing: 1, policyVersion: 'reconcile-2026-11-22' } }]);

    // The next run does not carry it either. The source has already said so, so nothing more happens.
    const next = await reconcile(disaster, run([key(50), key(52)], { startedAt: at(2), finishedAt: at(2.1) }));
    expect(next).toMatchObject({ result: 'applied', offeredBefore: 2, missing: 0, records: [] });
  });

  it('does nothing with a run that is not complete', async () => {
    const { disaster } = await withListings(53, 54);
    const result = await reconcile(disaster, run([key(53)], { complete: false }));
    expect(result).toMatchObject({ result: 'incomplete', offeredBefore: 2, missing: 0, records: [] });
    expect(await statuses(disaster)).toEqual(['SYN-53:available', 'SYN-54:available']);
    expect(await runs(disaster)).toMatchObject([{ complete: false, result: 'incomplete', missing: 0 }]);
    expect((await pool.query("SELECT count(*)::int AS n FROM raw_records WHERE disaster_id = $1 AND format = 'source-reconciliation-v1'", [disaster])).rows[0].n).toBe(0);
  });

  it('refuses a run that is missing a large share, until a person says it is right', async () => {
    const { disaster } = await withListings(60, 66);
    const empty = await reconcile(disaster, run([]));
    expect(empty).toMatchObject({ result: 'refused', offeredBefore: 7, missing: 7, records: [] });
    expect(empty.detail).toContain('A person must look.');
    expect((await statuses(disaster)).every((u) => u.endsWith(':available'))).toBe(true);

    // Six of seven is refused too. Five of seven is a handful and is allowed.
    expect(await reconcile(disaster, run([key(60)]))).toMatchObject({ result: 'refused', missing: 6 });
    const looked = await reconcile(disaster, run([key(60)], { allowLargeDrop: true }));
    expect(looked).toMatchObject({ result: 'applied', missing: 6 });
    expect(looked.detail).toContain("Applied on a person's word although it is missing a large share (tester).");
    expect((await statuses(disaster)).filter((u) => u.endsWith(':paused'))).toHaveLength(6);
    expect((await runs(disaster)).map((r) => r.result)).toEqual(['refused', 'refused', 'applied']);
    const trail = await pool.query("SELECT detail FROM audit_log WHERE disaster_id = $1 AND action = 'source.reconciled' ORDER BY id DESC LIMIT 1", [disaster]);
    expect(trail.rows[0].detail).toMatchObject({ allowLargeDrop: true });
  });

  it('leaves alone a listing first seen, or seen on offer again, after the run began', async () => {
    const { disaster } = await withListings(70, 71);
    await ingestFeed(disaster, syntheticResoRecord(70), at(1.05));
    await ingestFeed(disaster, syntheticResoRecord(72), at(1.05));
    const result = await reconcile(disaster, run([]));
    expect(result).toMatchObject({ result: 'applied', offeredBefore: 3, missing: 1 });
    expect(await statuses(disaster)).toEqual(['SYN-70:available', 'SYN-71:paused', 'SYN-72:available']);
  });

  it('refuses a run older than one already applied, and a run of a source people enter units into', async () => {
    const { disaster } = await withListings(73, 73);
    await reconcile(disaster, run([key(73)], { startedAt: at(5), finishedAt: at(5.1) }));
    await expect(reconcile(disaster, run([]))).rejects.toThrow(/An older run is not applied after a newer one/);
    await expect(reconcile(disaster, run([], { startedAt: at(5), finishedAt: at(5.1) }))).rejects.toThrow(/older run/);
    await expect(reconcile(disaster, run([], { sourceId: landlordSource }))).rejects.toThrow(/no full run to reconcile/);
    await expect(reconcile(disaster, run([], { finishedAt: at(0) }))).rejects.toThrow(/finish time/);
    await expect(reconcile(disaster, run(['']))).rejects.toThrow(/identifier/);
    expect(await statuses(disaster)).toEqual(['SYN-73:available']);
    expect(await runs(disaster)).toHaveLength(1);
  });

  it('touches only this source and this disaster', async () => {
    const { disaster, units } = await withListings(74, 74);
    const other = await newDisaster();
    const elsewhere = (await ingestFeed(other, syntheticResoRecord(74))).unitId!;
    const owned = (await ingestLandlord(disaster, submission('r74'))).unitId!;
    expect(await reconcile(disaster, run([]))).toMatchObject({ result: 'applied', offeredBefore: 1, missing: 1 });
    expect((await unitRow(units.get(74)!)).status).toBe('paused');
    expect((await unitRow(elsewhere)).status).toBe('available');
    expect((await unitRow(owned)).status).toBe('available');
    expect(await asTester(other, async (s) => (await s.client.query('SELECT count(*)::int AS n FROM source_runs')).rows[0].n)).toBe(0);
    // A run applied in one disaster does not make an older run of the same source in another disaster too old.
    expect(await reconcile(other, run([key(74)], { startedAt: at(0.5), finishedAt: at(0.6) }))).toMatchObject({ result: 'applied', missing: 0 });
  });

  it('keeps every run as it was recorded', async () => {
    const { disaster } = await withListings(75, 75);
    await reconcile(disaster, run([key(75)]));
    await expect(asTester(disaster, (s) => s.client.query("UPDATE source_runs SET result = 'refused'"))).rejects.toThrow();
    await expect(asTester(disaster, (s) => s.client.query('DELETE FROM source_runs'))).rejects.toThrow();
    await expect(pool.query('UPDATE source_runs SET missing = 0 WHERE disaster_id = $1', [disaster])).rejects.toThrow(/append-only|cannot be changed|refuse/i);
    await expect(pool.query(
      `INSERT INTO source_runs (disaster_id, source_id, started_at, finished_at, complete, identifier_count, identifiers_sha256, offered_before, missing, result, detail, actor)
       SELECT disaster_id, source_id, started_at, finished_at, false, 0, identifiers_sha256, 1, 1, 'applied', detail, actor FROM source_runs WHERE disaster_id = $1`,
      [disaster],
    )).rejects.toThrow(/check constraint/);
  });
});

describe('duplicates', () => {
  let disaster: string;
  let unitId: string;
  beforeAll(async () => {
    disaster = await newDisaster();
    unitId = (await ingestLandlord(disaster, submission('d1', { address: { line1: '500 Elm Avenue', unit: '2', city: 'Exampleville', state: 'TN', postalCode: '38000' } }))).unitId!;
  });

  const sameAddressFromFeed = (key: string, overrides: Record<string, unknown> = {}) =>
    syntheticResoRecord(1, {
      ListingKey: key, StreetNumber: '500', StreetName: 'Elm', StreetSuffix: 'Ave', UnitNumber: '#2', Latitude: 35.0005, Longitude: -90, ...overrides,
    });

  it('recognises a record the same source sent before', async () => {
    const again = await ingestLandlord(disaster, submission('d1', { address: { line1: '500 Elm Avenue', unit: '2', city: 'Exampleville', state: 'TN', postalCode: '38000' } }));
    expect(again).toMatchObject({ outcome: 'duplicate', unitId });
    const count = await pool.query('SELECT count(*)::int AS n FROM units WHERE disaster_id = $1', [disaster]);
    expect(count.rows[0].n).toBe(1);
  });

  it('links the same address from another source instead of adding it twice', async () => {
    const result = await ingestFeed(disaster, sameAddressFromFeed('FEED-1'));
    expect(result).toMatchObject({ outcome: 'duplicate', unitId });
    const links = await pool.query('SELECT source_ref FROM unit_sources WHERE unit_id = $1 ORDER BY source_ref COLLATE "C"', [unitId]);
    expect(links.rows).toEqual([{ source_ref: 'FEED-1' }, { source_ref: 'd1' }]);
    const count = await pool.query('SELECT count(*)::int AS n FROM units WHERE disaster_id = $1', [disaster]);
    expect(count.rows[0].n).toBe(1);
  });

  it('recognises the linked record when the feed sends it again', async () => {
    expect(await ingestFeed(disaster, sameAddressFromFeed('FEED-1'))).toMatchObject({ outcome: 'duplicate', unitId });
  });

  it('refuses a matching address whose map location is far away', async () => {
    const result = await ingestFeed(disaster, sameAddressFromFeed('FEED-2', { Latitude: 35.05 }));
    // One unit shares the address, so the question put to the reviewer is about that unit.
    expect(result).toMatchObject({ outcome: 'rejected', unitId });
    expect(result.detail).toMatch(/it may not be the same unit: the map locations are \d+ m apart\. Not joined\. Needs review\./);
  });

  it('keeps a different unit number at the same street address separate', async () => {
    const result = await ingestFeed(disaster, sameAddressFromFeed('FEED-3', { UnitNumber: '3' }));
    expect(result.outcome).toBe('accepted');
    expect(result.unitId).not.toBe(unitId);
  });

  it('does not treat the same address in another disaster as a duplicate', async () => {
    const other = await newDisaster();
    const result = await ingestFeed(other, sameAddressFromFeed('FEED-4'));
    expect(result.outcome).toBe('accepted');
  });
});

describe('one street address with and without a unit number', () => {
  const elm = (number: number, unit?: string) => ({ line1: `${number} Elm Avenue`, ...(unit ? { unit } : {}), city: 'Exampleville', state: 'TN', postalCode: '38000' });
  const feed = (key: string, number: number, overrides: Record<string, unknown> = {}) =>
    syntheticResoRecord(1, { ListingKey: key, StreetNumber: String(number), StreetName: 'Elm', StreetSuffix: 'Ave', Latitude: 35, Longitude: -90, ...overrides });
  const unitCount = async (disaster: string) => (await pool.query('SELECT count(*)::int AS n FROM units WHERE disaster_id = $1', [disaster])).rows[0].n;

  it('keeps with each link the address its own source gave, and the same building key the code works out', async () => {
    const disaster = await newDisaster();
    const first = await ingestLandlord(disaster, submission('k1', { address: elm(610, 'Apt 4') }));
    expect(await ingestFeed(disaster, feed('K-1', 610, { UnitNumber: '#4' }))).toMatchObject({ outcome: 'duplicate', unitId: first.unitId });
    const links = await pool.query('SELECT source_ref, address_key, building_key FROM unit_sources WHERE unit_id = $1 ORDER BY source_ref COLLATE "C"', [first.unitId]);
    expect(links.rows).toEqual([
      { source_ref: 'K-1', address_key: '610 ELM AVE|4|38000', building_key: '610 ELM AVE|38000' },
      { source_ref: 'k1', address_key: '610 ELM AVE|4|38000', building_key: '610 ELM AVE|38000' },
    ]);
    for (const row of links.rows) expect(row.building_key).toBe(buildingKey(row.address_key));
  });

  it('sends a record with no unit number to a person when a numbered unit there is like it', async () => {
    const disaster = await newDisaster();
    const first = await ingestLandlord(disaster, submission('b1', { address: elm(620, 'Apt 4') }));
    const result = await ingestFeed(disaster, feed('B-1', 620));
    expect(result).toMatchObject({ outcome: 'rejected', unitId: first.unitId });
    expect(result.detail).toBe(
      `Unit ${first.unitId} is held at the same street address with a unit number, and this record gives none. Nothing that could be compared differs, so it may be the same unit. Not registered. Needs review.`,
    );
    expect(await unitCount(disaster)).toBe(1);
    expect((await pool.query('SELECT count(*)::int AS n FROM unit_sources WHERE unit_id = $1', [first.unitId])).rows[0].n).toBe(1);
  });

  it('does the same the other way round: the numbered record arrives second', async () => {
    const disaster = await newDisaster();
    const first = await ingestFeed(disaster, feed('B-2', 630));
    const result = await ingestLandlord(disaster, submission('b2', { address: elm(630, 'Apt 4') }));
    expect(result).toMatchObject({ outcome: 'rejected', unitId: first.unitId });
    expect(result.detail).toContain('is held at the same street address with no unit number, and this record gives one.');
  });

  it('names no unit when several numbered units there are like the record', async () => {
    const disaster = await newDisaster();
    const a = await ingestLandlord(disaster, submission('b3a', { address: elm(640, 'Apt 1') }));
    const b = await ingestLandlord(disaster, submission('b3b', { address: elm(640, 'Apt 2') }));
    expect([a.outcome, b.outcome]).toEqual(['accepted', 'accepted']);
    const result = await ingestFeed(disaster, feed('B-3', 640));
    expect(result).toMatchObject({ outcome: 'rejected', unitId: null });
    expect(result.detail).toMatch(/^2 units \([0-9a-f-]{36}, [0-9a-f-]{36}\) are held at the same street address with a unit number, and this record gives none\./);
  });

  it('registers the record as its own unit when the numbered units there differ from it, and says which they were', async () => {
    const disaster = await newDisaster();
    const first = await ingestLandlord(disaster, submission('b4', { address: elm(650, 'Apt 4'), bedrooms: 3 }));
    const result = await ingestFeed(disaster, feed('B-4', 650));
    expect(result.outcome).toBe('accepted');
    expect(result.unitId).not.toBe(first.unitId);
    expect(result.detail).toContain(
      ` Registered as its own unit: 1 unit(s) held at the same street address with a unit number differ from it (unit ${first.unitId}: the unit's bedroom count is 3 and the record says 2).`,
    );
    expect(await unitCount(disaster)).toBe(2);
  });

  it('compares only with units whose sources left the unit number off, never one numbered unit with another', async () => {
    const disaster = await newDisaster();
    await ingestLandlord(disaster, submission('b5a', { address: elm(660, 'Apt 1') }));
    const other = await ingestLandlord(disaster, submission('b5b', { address: elm(660, 'Apt 2') }));
    expect(other.outcome).toBe('accepted');
    expect(other.detail).not.toContain('Registered as its own unit');
  });

  it('finds a unit under the address any of its sources uses', async () => {
    const disaster = await newDisaster();
    const first = await ingestLandlord(disaster, submission('b6', { address: elm(670, 'Apt 4') }));
    // As though a reviewer had joined a feed record that leaves the unit number off.
    await pool.query(
      `INSERT INTO unit_sources (disaster_id, unit_id, source_id, source_ref, first_seen_at, last_seen_active_at, address_key)
       VALUES ($1, $2, $3, 'B-6', now(), now(), '670 ELM AVE||38000')`,
      [disaster, first.unitId, keptFeedSource],
    );
    const result = await ingestFeed(disaster, feed('B-6-OTHER', 670));
    expect(result).toMatchObject({ outcome: 'duplicate', unitId: first.unitId });
    expect(await unitCount(disaster)).toBe(1);
  });

  it('registers one unit when a numbered and an unnumbered record for one building arrive together', async () => {
    const disaster = await newDisaster();
    const results = await Promise.all([
      ingestLandlord(disaster, submission('b7', { address: elm(680, 'Apt 4') })),
      ingestFeed(disaster, feed('B-7', 680)),
    ]);
    expect(results.map((r) => r.outcome).sort()).toEqual(['accepted', 'rejected']);
    expect(await unitCount(disaster)).toBe(1);
  });
});

describe('one unit from several sources', () => {
  let disaster: string;
  beforeAll(async () => { disaster = await newDisaster(); });
  const T1 = new Date(NOW.getTime() + HOUR);
  const T2 = new Date(NOW.getTime() + 2 * HOUR);
  const T3 = new Date(NOW.getTime() + 3 * HOUR);

  /** The owner's entry and a feed record for the same made-up address on Elm Avenue. */
  const owner = (id: string, number: number, overrides: Record<string, unknown> = {}) =>
    submission(id, { address: { line1: `${number} Elm Avenue`, city: 'Exampleville', state: 'TN', postalCode: '38000' }, ...overrides });
  const feed = (key: string, number: number, overrides: Record<string, unknown> = {}) =>
    syntheticResoRecord(1, { ListingKey: key, StreetNumber: String(number), StreetName: 'Elm', StreetSuffix: 'Ave', Latitude: 35, Longitude: -90, ...overrides });
  const linkRow = async (unitId: string, sourceRef: string) =>
    (await pool.query('SELECT * FROM unit_sources WHERE unit_id = $1 AND source_ref = $2', [unitId, sourceRef])).rows[0];
  const linkCount = async (unitId: string) =>
    (await pool.query('SELECT count(*)::int AS n FROM unit_sources WHERE unit_id = $1', [unitId])).rows[0].n;
  const changesOf = async (unitId: string) =>
    (await pool.query('SELECT field, old_value, new_value, raw_record_id, source_id FROM unit_changes WHERE unit_id = $1 ORDER BY id', [unitId])).rows;

  it('links a new unit to the record it was registered from, with what that record says and where each value came from', async () => {
    const result = await ingestLandlord(disaster, owner('m1', 1001, { bathrooms: 1 }));
    const unitId = result.unitId!;
    const link = await linkRow(unitId, 'm1');
    expect(link).toMatchObject({
      source_id: landlordSource, stated_at: NOW, stated_raw_record_id: result.rawRecordId, first_seen_at: NOW, last_seen_active_at: NOW,
      last_said_gone_at: null, offered: true, linked_on: null,
    });
    const unit = await unitRow(unitId);
    expect(link.landlord_id).toBe(unit.landlord_id);
    expect(link.stated).toMatchObject({
      addressText: '1001 Elm Avenue, Exampleville, TN 38000', bedrooms: 2, monthlyRentCents: 110_000, petsAllowed: ['dog'],
      propertyUse: 'vacation_rental', accessibility: { ramp: { present: true, evidence: 'landlord_attested' } },
    });
    expect(link.stated.details.bathrooms).toBe(1);
    const origin = { sourceId: landlordSource, sourceRef: 'm1', rawRecordId: result.rawRecordId, at: NOW.toISOString() };
    expect(unit.value_origins).toEqual({
      addressText: origin, bedrooms: origin, monthlyRentCents: origin, petsAllowed: origin, propertyUse: origin, landlordId: origin,
      bathrooms: origin, 'accessibility.ramp': origin,
    });
  });

  it('fills what the owner left out from a feed record that is joined, and keeps the owner\'s terms', async () => {
    const unitId = (await ingestLandlord(disaster, owner('m2', 1002))).unitId!;
    const joined = await ingestFeed(disaster, feed('M2', 1002, { BathroomsFull: 2, LivingArea: 900, LivingAreaUnits: 'Square Feet', YearBuilt: 1990 }), T1);
    expect(joined).toMatchObject({ outcome: 'updated', unitId });
    expect(joined.detail).toContain('Linked, not added again. Updated: ');
    expect(joined.detail).toContain("The rent in this record ($1,425.00) and the unit's ($1,100.00) are more than 10% apart.");
    const unit = await unitRow(unitId);
    expect(unit).toMatchObject({ monthly_rent_cents: 110_000, pets_allowed: ['dog'], bedrooms: 2 });
    expect(await detailRow(unitId)).toMatchObject({ bathrooms: 2, living_area_sqft: 900, year_built: 1990 });
    expect(await changesOf(unitId)).toEqual([
      { field: 'bathrooms', old_value: null, new_value: 2, raw_record_id: joined.rawRecordId, source_id: feedSource },
      { field: 'livingAreaSqft', old_value: null, new_value: 900, raw_record_id: joined.rawRecordId, source_id: feedSource },
      { field: 'yearBuilt', old_value: null, new_value: 1990, raw_record_id: joined.rawRecordId, source_id: feedSource },
    ]);
    const fromFeed = { sourceId: feedSource, sourceRef: 'M2', rawRecordId: joined.rawRecordId, at: T1.toISOString() };
    expect(unit.value_origins).toMatchObject({ bathrooms: fromFeed, livingAreaSqft: fromFeed, yearBuilt: fromFeed, bedrooms: fromFeed });
    expect(unit.value_origins.monthlyRentCents.sourceId).toBe(landlordSource);
    expect(unit.value_origins.petsAllowed.sourceId).toBe(landlordSource);
    expect(unit.value_origins.addressText.sourceId).toBe(landlordSource);
    const link = await linkRow(unitId, 'M2');
    expect(link).toMatchObject({ stated_at: T1, first_seen_at: T1, last_seen_active_at: T1, offered: true, stated_raw_record_id: joined.rawRecordId });
    expect(link.stated).toMatchObject({ monthlyRentCents: 142_500, petsAllowed: ['cat'] });
    expect(link.linked_on).toMatchObject({
      policyVersion: 'merge-2026-11-22', failures: [], rent: { unitCents: 110_000, recordCents: 142_500, apart: true },
    });
    expect(link.linked_on.checks.map((c: { check: string; result: string }) => [c.check, c.result])).toEqual([
      ['location', 'agrees'], ['bedrooms', 'agrees'], ['bathrooms', 'not_compared'], ['livingArea', 'not_compared'],
    ]);
  });

  it('takes the feed\'s word for what the unit is while the feed offers it, and the owner\'s when it stops', async () => {
    const unitId = (await ingestLandlord(disaster, owner('m3', 1003))).unitId!;
    const record = feed('M3', 1003, { BathroomsFull: 2 });
    expect(await ingestFeed(disaster, record)).toMatchObject({ outcome: 'updated', unitId });

    // The owner now says three bathrooms. The feed ranks higher for that, so it is kept and not used.
    const said = await ingestLandlord(disaster, owner('m3', 1003, { bathrooms: 3 }), T1);
    expect(said).toMatchObject({ outcome: 'duplicate', unitId });
    expect(said.detail).toContain('kept with its link');
    expect((await detailRow(unitId)).bathrooms).toBe(2);
    expect((await linkRow(unitId, 'm3')).stated.details.bathrooms).toBe(3);

    // The feed stops offering the unit. The unit is paused, not withdrawn, and the owner's word is now the one taken.
    const gone = await ingestFeed(disaster, { ...record, StandardStatus: 'Closed' }, T2);
    expect(gone).toMatchObject({ outcome: 'paused', unitId });
    expect(gone.detail).toContain('Its word is no longer taken. Updated: ');
    expect(gone.detail).toContain('The unit is paused');
    expect(await unitRow(unitId)).toMatchObject({ status: 'paused', unanswered_gone_at: T2 });
    expect((await detailRow(unitId)).bathrooms).toBe(3);
    expect(await linkRow(unitId, 'M3')).toMatchObject({ offered: false, last_said_gone_at: T2, last_seen_active_at: NOW });
    expect((await unitRow(unitId)).value_origins.bathrooms).toEqual({ sourceId: landlordSource, sourceRef: 'm3', rawRecordId: said.rawRecordId, at: T1.toISOString() });
    expect((await changesOf(unitId)).at(-1)).toEqual({ field: 'bathrooms', old_value: 2, new_value: 3, raw_record_id: gone.rawRecordId, source_id: feedSource });

    const goneAgain = await ingestFeed(disaster, { ...record, StandardStatus: 'Closed' }, T2);
    expect(goneAgain).toMatchObject({ outcome: 'ignored', unitId });
    expect(goneAgain.detail).toContain('had already said it no longer offers the unit');

    // The feed offers it again, saying what it said before. Its word is taken again, and the unit stays paused.
    const back = await ingestFeed(disaster, record, T3);
    expect(back).toMatchObject({ outcome: 'updated', unitId });
    expect(back.detail).toContain('The unit stays paused');
    expect(await unitRow(unitId)).toMatchObject({ status: 'paused', unanswered_gone_at: T2 });
    expect((await detailRow(unitId)).bathrooms).toBe(2);
    expect(await linkRow(unitId, 'M3')).toMatchObject({ offered: true, last_said_gone_at: T2, last_seen_active_at: T3, stated_at: NOW });

    const trail = await pool.query(
      "SELECT action, detail ->> 'sourceRef' AS ref FROM audit_log WHERE entity_id = $1 AND action IN ('unit.source_linked', 'unit.source_restated', 'unit.source_said_gone') ORDER BY id",
      [unitId],
    );
    expect(trail.rows).toEqual([
      { action: 'unit.source_linked', ref: 'M3' },
      { action: 'unit.source_restated', ref: 'm3' },
      { action: 'unit.source_said_gone', ref: 'M3' },
    ]);
  });

  it('does not join a record that disagrees on bedrooms, bathrooms or living area, and asks a person', async () => {
    const unitId = (await ingestLandlord(disaster, owner('m4', 1004, { bathrooms: 1, livingAreaSqft: 1000 }))).unitId!;
    const bedrooms = await ingestFeed(disaster, feed('M4-A', 1004, { BedroomsTotal: 3 }));
    expect(bedrooms).toMatchObject({ outcome: 'rejected', unitId });
    expect(bedrooms.detail).toContain('it may not be the same unit: the unit\'s bedroom count is 2 and the record says 3. Not joined. Needs review.');
    const bathrooms = await ingestFeed(disaster, feed('M4-B', 1004, { BathroomsFull: 2 }));
    expect(bathrooms).toMatchObject({ outcome: 'rejected', unitId });
    expect(bathrooms.detail).toContain('the unit\'s bathroom count is 1 and the record says 2');
    const area = await ingestFeed(disaster, feed('M4-C', 1004, { LivingArea: 800, LivingAreaUnits: 'Square Feet' }));
    expect(area).toMatchObject({ outcome: 'rejected', unitId });
    expect(area.detail).toContain("the unit's living area is 1000 sq ft and the record says 800");
    expect(await linkCount(unitId)).toBe(1);
    expect(await changesOf(unitId)).toEqual([]);

    const close = await ingestFeed(disaster, feed('M4-D', 1004, { BathroomsFull: 1, LivingArea: 950, LivingAreaUnits: 'Square Feet' }));
    expect(close).toMatchObject({ outcome: 'updated', unitId });
    expect((await linkRow(unitId, 'M4-D')).linked_on.checks.map((c: { result: string }) => c.result)).toEqual(['agrees', 'agrees', 'agrees', 'agrees']);
    // The feed ranks first for living area, so its figure is the unit's now.
    expect((await detailRow(unitId)).living_area_sqft).toBe(950);
  });

  it('lets the owner set the terms of a unit a feed registered, and leaves the address and the build to the feed', async () => {
    const first = await ingestFeed(disaster, feed('M5', 1005));
    const unitId = first.unitId!;
    const before = await unitRow(unitId);
    expect(before).toMatchObject({ monthly_rent_cents: 142_500, pets_allowed: ['cat'], last_confirmed_at: null });

    const joined = await ingestLandlord(disaster, owner('m5', 1005), T1);
    expect(joined).toMatchObject({ outcome: 'updated', unitId });
    const unit = await unitRow(unitId);
    expect(unit).toMatchObject({
      monthly_rent_cents: 110_000, pets_allowed: ['dog'], property_use: 'vacation_rental', bedrooms: 2,
      address_text: before.address_text, last_confirmed_at: T1,
      accessibility: { ramp: { present: true, evidence: 'landlord_attested' } },
    });
    expect(unit.landlord_id).not.toBe(before.landlord_id);
    const landlord = await pool.query('SELECT email FROM landlords WHERE id = $1', [unit.landlord_id]);
    expect(landlord.rows[0].email).toBe('m5@example.invalid');
    expect(unit.value_origins.monthlyRentCents).toEqual({ sourceId: landlordSource, sourceRef: 'm5', rawRecordId: joined.rawRecordId, at: T1.toISOString() });
    expect(unit.value_origins.landlordId.sourceId).toBe(landlordSource);
    expect(unit.value_origins['accessibility.ramp'].sourceId).toBe(landlordSource);
    expect(unit.value_origins.bedrooms).toEqual({ sourceId: feedSource, sourceRef: 'M5', rawRecordId: first.rawRecordId, at: NOW.toISOString() });
    expect(unit.value_origins.addressText.sourceId).toBe(feedSource);
    expect((await changesOf(unitId)).map((c) => c.field)).toEqual(expect.arrayContaining(['monthlyRentCents', 'petsAllowed', 'propertyUse', 'accessibility', 'landlordId']));
    expect((await changesOf(unitId)).every((c) => c.source_id === landlordSource && c.raw_record_id === joined.rawRecordId)).toBe(true);
  });

  it('does not join a record that would change a held unit, and joins one that would not', async () => {
    const unitId = (await ingestLandlord(disaster, owner('m6', 1006))).unitId!;
    await setAside(pool, disaster, unitId);
    const changing = await ingestFeed(disaster, feed('M6-A', 1006, { BathroomsFull: 2, ListAgentEmail: 'm6-agent@example.invalid' }));
    expect(changing).toMatchObject({ outcome: 'rejected', unitId });
    expect(changing.detail).toContain('The unit is held and joining this record would change it (');
    expect(await linkCount(unitId)).toBe(1);
    expect((await detailRow(unitId)).bathrooms).toBeNull();
    // The contact the record named is not added when the record is not joined.
    expect((await pool.query("SELECT count(*)::int AS n FROM landlords WHERE disaster_id = $1 AND email = 'm6-agent@example.invalid'", [disaster])).rows[0].n).toBe(0);

    expect(await ingestFeed(disaster, feed('M6-B', 1006))).toMatchObject({ outcome: 'duplicate', unitId });
    expect(await linkCount(unitId)).toBe(2);
  });

  it('checks a record joined before each source\'s values were kept, the first time its values are kept', async () => {
    const unitId = (await ingestLandlord(disaster, owner('m7', 1007))).unitId!;
    expect(await ingestFeed(disaster, feed('M7', 1007))).toMatchObject({ outcome: 'duplicate', unitId });
    // As such a link stands after migration 015: nothing stated.
    await pool.query("UPDATE unit_sources SET stated = NULL, stated_at = NULL, stated_raw_record_id = NULL WHERE unit_id = $1 AND source_ref = 'M7'", [unitId]);

    const differs = await ingestFeed(disaster, feed('M7', 1007, { BedroomsTotal: 3 }), T1);
    expect(differs).toMatchObject({ outcome: 'rejected', unitId });
    expect(differs.detail).toContain('joined to the unit before what each source says was kept, and it may not be the same unit: the unit\'s bedroom count is 2 and the record says 3');
    expect((await linkRow(unitId, 'M7')).stated).toBeNull();

    const agrees = await ingestFeed(disaster, feed('M7', 1007), T2);
    expect(agrees).toMatchObject({ outcome: 'duplicate', unitId });
    expect(await linkRow(unitId, 'M7')).toMatchObject({ stated_at: T2, stated_raw_record_id: agrees.rawRecordId, last_seen_active_at: T2 });
  });

  it('withdraws the unit when the source it was registered from says so, and leaves the other link as it was', async () => {
    const unitId = (await ingestLandlord(disaster, owner('m8', 1008))).unitId!;
    await ingestFeed(disaster, feed('M8', 1008, { BathroomsFull: 2 }));
    const withdrawn = await ingestLandlord(disaster, { submissionId: 'm8', withdraw: true }, T1);
    expect(withdrawn).toMatchObject({ outcome: 'removed', unitId });
    const unit = await unitRow(unitId);
    // A withdrawn unit keeps the values it had.
    expect(unit).toMatchObject({ status: 'withdrawn', monthly_rent_cents: 110_000 });
    expect(await linkRow(unitId, 'm8')).toMatchObject({ offered: false, last_said_gone_at: T1 });
    expect(await linkRow(unitId, 'M8')).toMatchObject({ offered: true, last_said_gone_at: null });
  });

  it('leaves a link as it was when its record is sent to review', async () => {
    const first = await ingestLandlord(disaster, owner('m9', 1009));
    const unitId = first.unitId!;
    await setAside(pool, disaster, unitId);
    const changed = await ingestLandlord(disaster, owner('m9', 1009, { monthlyRentDollars: 1000 }), T1);
    expect(changed).toMatchObject({ outcome: 'rejected', unitId });
    const link = await linkRow(unitId, 'm9');
    expect(link).toMatchObject({ stated_at: NOW, stated_raw_record_id: first.rawRecordId, last_seen_active_at: NOW });
    expect(link.stated.monthlyRentCents).toBe(110_000);
  });

  it('refuses a link to a raw record that does not exist', async () => {
    const unitId = (await ingestLandlord(disaster, owner('m10', 1010))).unitId!;
    await expect(pool.query(
      "UPDATE unit_sources SET stated_raw_record_id = '00000000-0000-4000-8000-000000000000' WHERE unit_id = $1", [unitId],
    )).rejects.toThrow(/unit_sources_stated_record_fkey/);
  });

  it('can check that every unit says what its links say, and finds one that does not', async () => {
    const check = () => withDisaster(pool, disaster, 'links-check', checkUnitsAgainstLinks);
    const clean = await check();
    // Everything the tests above did, in whatever order: units joined, restated, held, withdrawn.
    expect(clean.units).toBeGreaterThan(5);
    expect(clean.mismatches.filter((m) => m.status === 'available')).toEqual([]);

    const unitId = (await ingestLandlord(disaster, owner('m11', 1011))).unitId!;
    await pool.query('UPDATE units SET monthly_rent_cents = 99900 WHERE id = $1', [unitId]);
    expect((await check()).mismatches.filter((m) => m.status === 'available')).toEqual([
      { unitId, status: 'available', differences: ['monthly rent $999.00 to $1,100.00'] },
    ]);
    // The next record from the source puts the unit right, even though the record says nothing new.
    expect(await ingestLandlord(disaster, owner('m11', 1011), T1)).toMatchObject({ outcome: 'updated', unitId });
    expect((await unitRow(unitId)).monthly_rent_cents).toBe(110_000);
    expect((await check()).mismatches.filter((m) => m.status === 'available')).toEqual([]);
  });

  it('can check that every link is filed under the address its source states, and finds one that is not', async () => {
    const check = () => withDisaster(pool, disaster, 'links-check', checkUnitsAgainstLinks);
    expect((await check()).misfiled).toEqual([]);
    const unitId = (await ingestLandlord(disaster, owner('m12', 1012))).unitId!;
    const filed = (await pool.query('SELECT address_key FROM unit_sources WHERE unit_id = $1', [unitId])).rows[0].address_key;
    await pool.query(`UPDATE unit_sources SET address_key = '1 ELSEWHERE ST||38000' WHERE unit_id = $1`, [unitId]);
    expect((await check()).misfiled).toEqual([{ unitId, sourceRef: 'm12', filedUnder: '1 ELSEWHERE ST||38000', states: filed }]);
    await pool.query('UPDATE unit_sources SET address_key = $2 WHERE unit_id = $1', [unitId, filed]);
    expect((await check()).misfiled).toEqual([]);
  });
});

describe('records that arrive at the same moment', () => {
  const unitCount = async (disaster: string) =>
    (await pool.query('SELECT count(*)::int AS n FROM units WHERE disaster_id = $1', [disaster])).rows[0].n;
  const outcomes = (results: { outcome: string }[]) => results.map((r) => r.outcome).sort();

  it('registers one unit when one source sends the same record several times at once', async () => {
    const disaster = await newDisaster();
    const results = await Promise.all(Array.from({ length: 6 }, () => ingestLandlord(disaster, submission('same-1'))));
    expect(outcomes(results)).toEqual(['accepted', 'duplicate', 'duplicate', 'duplicate', 'duplicate', 'duplicate']);
    expect(new Set(results.map((r) => r.unitId)).size).toBe(1);
    expect(await unitCount(disaster)).toBe(1);
    const raw = await pool.query('SELECT count(*)::int AS n FROM raw_records WHERE disaster_id = $1', [disaster]);
    expect(raw.rows[0].n).toBe(6);
  });

  it('registers one unit when two sources send the same address at once', async () => {
    const disaster = await newDisaster();
    const address = { line1: '900 Elm Avenue', city: 'Exampleville', state: 'TN', postalCode: '38000' };
    const feed = (key: string) =>
      syntheticResoRecord(1, { ListingKey: key, StreetNumber: '900', StreetName: 'Elm', StreetSuffix: 'Ave', Latitude: 35, Longitude: -90 });
    const results = await Promise.all([
      ingestLandlord(disaster, submission('same-2', { address })),
      ingestFeed(disaster, feed('SAME-2-A')),
      asTester(disaster, (s) => ingestRecord(s, keptFeedSource, resoAdapter, feed('SAME-2-B'), NOW)),
    ]);
    // Whichever arrives first registers the unit. A record joined after it
    // changes the unit only where its source's word ranks higher.
    expect(outcomes(results).filter((o) => o === 'accepted')).toHaveLength(1);
    expect(outcomes(results).filter((o) => o === 'duplicate' || o === 'updated')).toHaveLength(2);
    expect(new Set(results.map((r) => r.unitId)).size).toBe(1);
    expect(await unitCount(disaster)).toBe(1);
    const links = await pool.query('SELECT count(*)::int AS n FROM unit_sources WHERE disaster_id = $1', [disaster]);
    expect(links.rows[0].n).toBe(3);
    // Whatever the order, the unit is the same: the landlord's terms, and one of the two feed records for the rest.
    expect(await unitRow(results[0]!.unitId!)).toMatchObject({ monthly_rent_cents: 110_000, pets_allowed: ['dog'], bedrooms: 2 });
  });

  it('adds a new landlord once when their units arrive together', async () => {
    const disaster = await newDisaster();
    const contact = { displayName: 'Synthetic Owner', email: 'together@example.invalid', phone: null, preferredChannel: 'email' };
    const results = await Promise.all(['same-3', 'same-4', 'same-5', 'same-6'].map((id) => ingestLandlord(disaster, submission(id, { contact }))));
    expect(outcomes(results)).toEqual(['accepted', 'accepted', 'accepted', 'accepted']);
    const landlords = await pool.query('SELECT count(*)::int AS n FROM landlords WHERE disaster_id = $1', [disaster]);
    expect(landlords.rows[0].n).toBe(1);
    const audited = await pool.query("SELECT count(*)::int AS n FROM audit_log WHERE disaster_id = $1 AND action = 'landlord.registered'", [disaster]);
    expect(audited.rows[0].n).toBe(1);
  });

  it('asks a landlord once when the vacancy check runs twice at once', async () => {
    const disaster = await newDisaster();
    await ingestLandlord(disaster, submission('same-7'));
    const later = new Date(NOW.getTime() + 49 * HOUR);
    const runs = await Promise.all(
      [1, 2, 3].map(() => asTester(disaster, (s) => requestDueConfirmations(s, DEFAULT_VACANCY_REQUEST_POLICY, later))),
    );
    expect(runs.map((r) => r.length).sort((a, b) => a - b)).toEqual([0, 0, 1]);
    const requests = await pool.query('SELECT count(*)::int AS n FROM vacancy_requests WHERE disaster_id = $1', [disaster]);
    expect(requests.rows[0].n).toBe(1);
  });
});

describe('a withdrawn unit that is offered again', () => {
  let disaster: string;
  beforeAll(async () => { disaster = await newDisaster(); });

  it('sends an unchanged re-send from its source to review, and leaves it withdrawn', async () => {
    const quiet = submission('back-1', { vacantNow: false });
    const unitId = (await ingestLandlord(disaster, quiet)).unitId!;
    await ingestLandlord(disaster, { submissionId: 'back-1', withdraw: true });
    const again = await ingestLandlord(disaster, quiet);
    expect(again).toMatchObject({ outcome: 'rejected', unitId });
    expect(again.detail).toContain('The unit is withdrawn and its source is offering it again.');
    expect((await unitRow(unitId)).status).toBe('withdrawn');
  });

  it('still treats an unchanged re-send for a held unit as nothing new', async () => {
    const quiet = submission('back-2', { vacantNow: false });
    const unitId = (await ingestLandlord(disaster, quiet)).unitId!;
    await setAside(pool, disaster, unitId);
    expect(await ingestLandlord(disaster, quiet)).toMatchObject({ outcome: 'duplicate', unitId });
  });

  it('sends the same address under a new identifier to review instead of linking it', async () => {
    const first = syntheticResoRecord(40, { ListingKey: 'BACK-3' });
    const unitId = (await ingestFeed(disaster, first)).unitId!;
    await asTester(disaster, (s) => changeUnitStatus(s, unitId, 'withdrawn', 'test setup'));
    const relisted = await ingestFeed(disaster, { ...first, ListingKey: 'BACK-3-RELISTED' });
    expect(relisted).toMatchObject({ outcome: 'rejected', unitId });
    expect(relisted.detail).toContain('supplied by this source under another identifier and is withdrawn');
    const links = await pool.query('SELECT count(*)::int AS n FROM unit_sources WHERE unit_id = $1', [unitId]);
    expect(links.rows[0].n).toBe(1);
    expect(await pool.query('SELECT count(*)::int AS n FROM units WHERE disaster_id = $1 AND address_key = $2', [disaster, (await unitRow(unitId)).address_key]))
      .toMatchObject({ rows: [{ n: 1 }] });
  });

  it('says so when it is another source that offers the withdrawn unit', async () => {
    const address = { line1: '910 Elm Avenue', city: 'Exampleville', state: 'TN', postalCode: '38000' };
    const unitId = (await ingestLandlord(disaster, submission('back-4', { address }))).unitId!;
    await ingestLandlord(disaster, { submissionId: 'back-4', withdraw: true });
    const result = await ingestFeed(disaster, syntheticResoRecord(1, {
      ListingKey: 'BACK-4-FEED', StreetNumber: '910', StreetName: 'Elm', StreetSuffix: 'Ave', Latitude: 35, Longitude: -90,
    }));
    expect(result).toMatchObject({ outcome: 'rejected', unitId });
    expect(result.detail).toContain('supplied by another source and is withdrawn');
  });
});

describe('a record the database cannot hold', () => {
  it.each([
    ['a NUL character', 'Synthetic\u0000Owner'],
    ['half of a two-part character', 'Synthetic \ud83d Owner'],
  ])('is rejected with a note in its place when it contains %s', async (_what, displayName) => {
    const disaster = await newDisaster();
    const payload = submission('bad-1', { contact: { displayName, email: 'bad-1@example.invalid', phone: null, preferredChannel: 'email' } });
    const result = await ingestLandlord(disaster, payload);
    expect(result).toMatchObject({ outcome: 'rejected', unitId: null });
    expect(result.detail).toContain('could not be stored');
    const raw = await pool.query('SELECT payload, source_ref, outcome FROM raw_records WHERE id = $1', [result.rawRecordId]);
    expect(raw.rows[0]).toMatchObject({ outcome: 'rejected', source_ref: null });
    expect(Object.keys(raw.rows[0].payload)).toEqual(['notStored']);
  });

  it('finds the character wherever it is, and leaves ordinary text alone', () => {
    expect(unstorableReason({ a: [{ 'k\u0000': 1 }] })).not.toBeNull();
    expect(unstorableReason({ a: [{ b: '\udc00' }] })).not.toBeNull();
    expect(unstorableReason({ a: 'Café 😀 \n ok', b: [1, null, true] })).toBeNull();
    expect(unstorableReason(null)).toBeNull();
    const loop: Record<string, unknown> = {};
    loop['self'] = loop;
    expect(unstorableReason(loop)).not.toBeNull();
    expect(unstorableReason({ n: 10n })).not.toBeNull();
  });
});

describe('what the audit trail says about intake', () => {
  it('records each new contact, without their details, and a link from a second source', async () => {
    const disaster = await newDisaster();
    const address = { line1: '920 Elm Avenue', city: 'Exampleville', state: 'TN', postalCode: '38000' };
    const unitId = (await ingestLandlord(disaster, submission('aud-1', { address }))).unitId!;
    const joined = await ingestFeed(disaster, syntheticResoRecord(1, {
      ListingKey: 'AUD-1-FEED', StreetNumber: '920', StreetName: 'Elm', StreetSuffix: 'Ave', Latitude: 35, Longitude: -90,
    }));
    const rows = await pool.query(
      "SELECT action, entity, entity_id, actor, detail FROM audit_log WHERE disaster_id = $1 AND action IN ('landlord.registered', 'unit.source_linked') ORDER BY id",
      [disaster],
    );
    const landlordId = (await unitRow(unitId)).landlord_id;
    // The feed names its own contact. They are kept with the feed's link; the unit's contact stays the owner's.
    const agent = await pool.query("SELECT landlord_id FROM unit_sources WHERE unit_id = $1 AND source_ref = 'AUD-1-FEED'", [unitId]);
    expect(agent.rows[0].landlord_id).not.toBe(landlordId);
    expect(rows.rows).toEqual([
      { action: 'landlord.registered', entity: 'landlord', entity_id: landlordId, actor: 'tester', detail: {} },
      { action: 'landlord.registered', entity: 'landlord', entity_id: agent.rows[0].landlord_id, actor: 'tester', detail: {} },
      {
        action: 'unit.source_linked', entity: 'unit', entity_id: unitId, actor: 'tester',
        detail: { sourceId: feedSource, sourceRef: 'AUD-1-FEED', rawRecordId: joined.rawRecordId, policyVersion: 'merge-2026-11-22', rentApart: true },
      },
    ]);
  });

  it('records how many payloads a purge removed, per disaster', async () => {
    const disaster = await newDisaster();
    await ingestFeed(disaster, syntheticResoRecord(41));
    await ingestFeed(disaster, syntheticResoRecord(42));
    const at = new Date(NOW.getTime() + 31 * 24 * HOUR);
    expect(await purgeExpiredRawRecords(pool, at)).toBeGreaterThanOrEqual(2);
    const rows = await pool.query("SELECT actor, entity_id, detail FROM audit_log WHERE disaster_id = $1 AND action = 'raw_records.purged'", [disaster]);
    expect(rows.rows).toEqual([
      { actor: 'system: raw record purge', entity_id: disaster, detail: { count: 2, retentionEndedOnOrBefore: expect.any(String) } },
    ]);
    expect(await purgeExpiredRawRecords(pool, at)).toBe(0);
  });

  it('refuses work under a name that is only spaces, in the code and in the table', async () => {
    const disaster = await newDisaster();
    await expect(withDisaster(pool, disaster, '   ', async () => undefined)).rejects.toThrow(/actor is required/);
    await expect(
      pool.query("INSERT INTO audit_log (disaster_id, actor, action, entity, entity_id) VALUES ($1, ' ', 'x', 'y', 'z')", [disaster]),
    ).rejects.toThrow(/audit_log_actor_check/);
  });
});

describe('ingesting a feed record', () => {
  let disaster: string;
  beforeAll(async () => { disaster = await newDisaster(); });

  it('registers a lease listing as a Rental Assistance referral, unconfirmed, with a purge date', async () => {
    const result = await ingestFeed(disaster, syntheticResoRecord(7));
    expect(result.outcome).toBe('accepted');
    expect(await unitRow(result.unitId!)).toMatchObject({
      program_fit: 'rental_assistance_referral', property_use: 'general_rental', last_confirmed_at: null,
    });
    const raw = await pool.query('SELECT purge_after FROM raw_records WHERE id = $1', [result.rawRecordId]);
    expect(raw.rows[0].purge_after).toEqual(new Date(NOW.getTime() + 30 * 24 * HOUR));
  });

  it('removes the payload after the retention period and keeps the rest', async () => {
    const result = await ingestFeed(disaster, syntheticResoRecord(8));
    expect(await purgeExpiredRawRecords(pool, new Date(NOW.getTime() + 29 * 24 * HOUR))).toBe(0);
    expect(await purgeExpiredRawRecords(pool, new Date(NOW.getTime() + 31 * 24 * HOUR))).toBeGreaterThanOrEqual(1);
    const raw = await pool.query('SELECT payload, payload_text, payload_sha256, outcome, purged_at FROM raw_records WHERE id = $1', [result.rawRecordId]);
    expect(raw.rows[0].payload).toBeNull();
    expect(raw.rows[0].payload_text).toBeNull();
    expect(raw.rows[0].payload_sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(raw.rows[0].outcome).toBe('accepted');
    expect(raw.rows[0].purged_at).not.toBeNull();
  });

  it('never purges a source with no retention limit', async () => {
    const result = await ingestLandlord(disaster, submission('f1'));
    await purgeExpiredRawRecords(pool, new Date(NOW.getTime() + 10_000 * 24 * HOUR));
    const raw = await pool.query('SELECT payload FROM raw_records WHERE id = $1', [result.rawRecordId]);
    expect(raw.rows[0].payload).not.toBeNull();
  });
});

describe('isolation and tamper resistance', () => {
  let disasterA: string;
  let disasterB: string;
  beforeAll(async () => {
    disasterA = await newDisaster();
    disasterB = await newDisaster();
    await ingestLandlord(disasterA, submission('i1'));
  });

  it('hides one disaster\'s intake data from another', async () => {
    for (const table of ['raw_records', 'landlords', 'fmr_areas', 'unit_sources', 'vacancy_requests', 'unit_changes']) {
      const seen = await asTester(disasterB, (s) => s.client.query(`SELECT count(*)::int AS n FROM ${table} WHERE disaster_id = $1`, [disasterA]));
      expect(seen.rows[0].n, table).toBe(0);
    }
  });

  it('does not let the application change or delete raw records or requests', async () => {
    for (const sql of ["UPDATE raw_records SET detail = 'x'", 'DELETE FROM raw_records', 'DELETE FROM vacancy_requests', 'DELETE FROM landlords', "UPDATE fmr_areas SET name = 'x'"]) {
      await expect(asTester(disasterA, (s) => s.client.query(sql)), sql).rejects.toThrow(/permission denied/);
    }
  });

  it('does not let even the owner alter a vacancy request', async () => {
    await asTester(disasterA, (s) => requestDueConfirmations(s, DEFAULT_VACANCY_REQUEST_POLICY, new Date(NOW.getTime() + 49 * HOUR)));
    await expect(pool.query('UPDATE vacancy_requests SET channel = channel')).rejects.toThrow();
  });
});

describe('vacancy confirmation loop', () => {
  let disaster: string;
  let unitId: string;
  const at = (hours: number) => new Date(NOW.getTime() + hours * HOUR);
  const due = (hours: number) => asTester(disaster, (s) => requestDueConfirmations(s, DEFAULT_VACANCY_REQUEST_POLICY, at(hours)));
  beforeAll(async () => {
    disaster = await newDisaster();
    unitId = (await ingestLandlord(disaster, submission('v1'))).unitId!;
  });

  it('asks nobody while confirmations are fresh', async () => {
    expect(await due(47)).toEqual([]);
  });

  it('asks once the confirmation is ageing, on the landlord\'s preferred channel', async () => {
    const requests = await due(49);
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ unitId, channel: 'email', expiresAt: at(73) });
  });

  it('does not ask again while a request is open', async () => {
    expect(await due(50)).toEqual([]);
  });

  it('applies a yes to the unit and closes the request', async () => {
    const open = await pool.query('SELECT id FROM vacancy_requests WHERE unit_id = $1', [unitId]);
    const requestId = Number(open.rows[0].id);
    await asTester(disaster, (s) => answerVacancyRequest(s, { requestId, stillVacant: true, answeredAt: at(51) }));
    expect((await unitRow(unitId)).last_confirmed_at).toEqual(at(51));
    expect(await due(52)).toEqual([]);
    await expect(asTester(disaster, (s) => answerVacancyRequest(s, { requestId, stillVacant: true, answeredAt: at(52) }))).rejects.toThrow(/already answered/);
  });

  it('asks again when an unanswered request has expired', async () => {
    const first = await due(51 + 49);
    expect(first).toHaveLength(1);
    expect(await due(51 + 49 + 23)).toEqual([]);
    const second = await due(51 + 49 + 25);
    expect(second).toHaveLength(1);
    expect(second[0]!.id).not.toBe(first[0]!.id);
  });

  it('withdraws the unit on a no, and stops asking', async () => {
    const open = await pool.query('SELECT max(id) AS id FROM vacancy_requests WHERE unit_id = $1', [unitId]);
    await asTester(disaster, (s) => answerVacancyRequest(s, { requestId: Number(open.rows[0].id), stillVacant: false, answeredAt: at(130) }));
    expect((await unitRow(unitId)).status).toBe('withdrawn');
    expect(await due(500)).toEqual([]);
  });

  it('cannot answer another disaster\'s request', async () => {
    const other = await newDisaster();
    const open = await pool.query('SELECT min(id) AS id FROM vacancy_requests WHERE unit_id = $1', [unitId]);
    await expect(
      asTester(other, (s) => answerVacancyRequest(s, { requestId: Number(open.rows[0].id), stillVacant: true, answeredAt: at(600) })),
    ).rejects.toThrow(/not found/);
  });

  it('skips units with no landlord contact', async () => {
    const other = await newDisaster();
    await ingestFeed(other, syntheticResoRecord(9, { ListAgentEmail: null }));
    expect(await asTester(other, (s) => requestDueConfirmations(s, DEFAULT_VACANCY_REQUEST_POLICY, at(100)))).toEqual([]);
  });
});

describe('the order of the vacancy queue', () => {
  const at = (hours: number) => new Date(NOW.getTime() + hours * HOUR);
  const elm = (number: number) => ({ line1: `${number} Elm Avenue`, city: 'Exampleville', state: 'TN', postalCode: '38000' });
  const listing = (key: string, number: number, overrides: Record<string, unknown> = {}) =>
    syntheticResoRecord(1, { ListingKey: key, StreetNumber: String(number), StreetName: 'Elm', StreetSuffix: 'Ave', Latitude: 35, Longitude: -90, ...overrides });
  const due = (disaster: string, hours: number) => asTester(disaster, (s) => requestDueConfirmations(s, DEFAULT_VACANCY_REQUEST_POLICY, at(hours)));
  const open = (disaster: string, hours: number, limit?: number) => asTester(disaster, (s) => listOpenRequests(s, at(hours), limit));
  let apiSource: string;
  const ingestApi = (disaster: string, payload: unknown, when = NOW) =>
    asTester(disaster, (s) => ingestRecord(s, apiSource, resoAdapter, payload, when));
  beforeAll(async () => {
    apiSource = await createDataSource(pool, {
      name: 'synthetic-rental-data-api', kind: 'licensed_feed', sourceClass: 'rental_data_api', licenceReference: 'SYNTHETIC-NO-LICENCE', rawRetentionDays: 30,
    });
  });

  describe('one run', () => {
    let disaster: string;
    const units: Record<string, string> = {};
    beforeAll(async () => {
      disaster = await newDisaster();
      // The owner alone.
      units.owner = (await ingestLandlord(disaster, submission('q-owner', { address: elm(710) }))).unitId!;
      // The owner and an MLS feed: two independent sightings.
      units.both = (await ingestLandlord(disaster, submission('q-both', { address: elm(720) }))).unitId!;
      expect(await ingestFeed(disaster, listing('Q-BOTH', 720))).toMatchObject({ unitId: units.both });
      // An MLS feed alone. Its contact is the listing agent, who has confirmed nothing.
      units.mls = (await ingestFeed(disaster, listing('Q-MLS', 730))).unitId!;
      // A rental-data API alone: no sighting at all.
      units.api = (await ingestApi(disaster, listing('Q-API', 740))).unitId!;
      // The owner and a rental-data API: one sighting.
      units.ownerAndApi = (await ingestLandlord(disaster, submission('q-oa', { address: elm(750) }))).unitId!;
      expect(await ingestApi(disaster, listing('Q-OA', 750))).toMatchObject({ unitId: units.ownerAndApi });
      // The owner, and an MLS feed that then says the unit is gone.
      units.gone = (await ingestLandlord(disaster, submission('q-gone', { address: elm(760) }))).unitId!;
      expect(await ingestFeed(disaster, listing('Q-GONE', 760))).toMatchObject({ unitId: units.gone });
      expect(await ingestFeed(disaster, listing('Q-GONE', 760, { StandardStatus: 'Closed' }), at(40))).toMatchObject({ outcome: 'paused', unitId: units.gone });
      expect(new Set(Object.values(units)).size).toBe(6);
    });
    const name = (unitId: string) => Object.entries(units).find(([, id]) => id === unitId)?.[0];

    it('asks about the unit a source said is gone first, then by independent sightings, and keeps both with each request', async () => {
      const requests = await due(disaster, 49);
      const sameSightings = [units.owner!, units.ownerAndApi!].sort().map(name);
      expect(requests.map((r) => [name(r.unitId), r.askedBecause, r.independentSightings])).toEqual([
        ['gone', 'said_gone', 1],
        ['both', 'confirmation_ageing', 2],
        // Never confirmed comes before an old confirmation, then the unit id decides.
        ['mls', 'never_confirmed', 1],
        [sameSightings[0], 'confirmation_ageing', 1],
        [sameSightings[1], 'confirmation_ageing', 1],
        ['api', 'never_confirmed', 0],
      ]);
      // The identifiers follow the queue.
      expect(requests.map((r) => r.id)).toEqual(requests.map((r) => r.id).sort((a, b) => a - b));
      const stored = await pool.query('SELECT unit_id, asked_because, independent_sightings FROM vacancy_requests WHERE disaster_id = $1 ORDER BY id', [disaster]);
      expect(stored.rows.map((r) => [name(r.unit_id), r.asked_because, r.independent_sightings])).toEqual(requests.map((r) => [name(r.unitId), r.askedBecause, r.independentSightings]));
      const entry = await pool.query("SELECT actor, detail FROM audit_log WHERE disaster_id = $1 AND action = 'vacancy.requests_created'", [disaster]);
      expect(entry.rows).toEqual([{
        actor: 'tester',
        detail: { count: 6, because: { said_gone: 1, never_confirmed: 2, confirmation_ageing: 3 }, policyVersion: 'vacancy-request-2026-11-22' },
      }]);
    });

    it('gives a sender the open requests in the same order', async () => {
      const queue = await open(disaster, 50);
      expect(queue.map((r) => name(r.unitId))).toEqual(['gone', 'both', 'mls', ...[units.owner!, units.ownerAndApi!].sort().map(name), 'api']);
      expect(queue[0]).toMatchObject({ askedBecause: 'said_gone', independentSightings: 1, channel: 'email', expiresAt: at(73) });
      expect((await open(disaster, 50, 2)).map((r) => name(r.unitId))).toEqual(['gone', 'both']);
      // Nothing is open before the requests were made, or once they have expired.
      expect(await open(disaster, 48)).toEqual([]);
      expect(await open(disaster, 73)).toEqual([]);
      await expect(open(disaster, 50, 0)).rejects.toThrow(/limit/);
    });

    it('asks at once when a source says a unit is gone, though an ordinary request for it is still open', async () => {
      expect(await ingestFeed(disaster, listing('Q-BOTH', 720, { StandardStatus: 'Closed' }), at(51))).toMatchObject({ outcome: 'paused', unitId: units.both });
      const requests = await due(disaster, 52);
      expect(requests.map((r) => [name(r.unitId), r.askedBecause, r.independentSightings])).toEqual([['both', 'said_gone', 1]]);
      // Not twice: the request a "gone" called for is open now.
      expect(await due(disaster, 53)).toEqual([]);
      // The sender sees the unit once, under its newer request, among the units said to be gone, oldest request first.
      const queue = await open(disaster, 53);
      expect(queue.map((r) => [name(r.unitId), r.askedBecause])).toEqual([
        ['gone', 'said_gone'], ['both', 'said_gone'], ['mls', 'never_confirmed'],
        ...[units.owner!, units.ownerAndApi!].sort().map((id) => [name(id), 'confirmation_ageing']), ['api', 'never_confirmed'],
      ]);
      expect(queue[1]!.id).toBe(requests[0]!.id);
    });

    it('drops a request from the queue once the landlord has answered it, or has confirmed the unit some other way', async () => {
      const queue = await open(disaster, 53);
      const request = (which: string) => queue.find((r) => r.unitId === units[which])!;
      await asTester(disaster, (s) => answerVacancyRequest(s, { requestId: request('gone').id, stillVacant: true, answeredAt: at(54) }));
      expect((await unitRow(units.gone!)).status).toBe('available');
      // The owner sends the unit again saying it is vacant: that is a confirmation, with no request named.
      expect(await ingestLandlord(disaster, submission('q-owner', { address: elm(710) }), at(54))).toMatchObject({ outcome: 'duplicate', unitId: units.owner });
      // The owner answers the older, ordinary request for a unit that has a newer one.
      const older = await pool.query<{ id: string }>('SELECT min(id) AS id FROM vacancy_requests WHERE unit_id = $1', [units.both]);
      await asTester(disaster, (s) => answerVacancyRequest(s, { requestId: Number(older.rows[0]!.id), stillVacant: true, answeredAt: at(54) }));
      expect((await unitRow(units.both!)).status).toBe('available');
      // A no withdraws the unit.
      await asTester(disaster, (s) => answerVacancyRequest(s, { requestId: request('api').id, stillVacant: false, answeredAt: at(54) }));
      expect((await open(disaster, 55)).map((r) => name(r.unitId))).toEqual(['mls', 'ownerAndApi']);
    });
  });

  it('stops counting a source that has not shown the unit on offer for a week, unless its owner has confirmed it since', async () => {
    const disaster = await newDisaster();
    const owner = (await ingestLandlord(disaster, submission('q-old', { address: elm(810) }))).unitId!;
    await ingestFeed(disaster, listing('Q-OLD', 820));
    const sightings = (requests: Awaited<ReturnType<typeof due>>) => Object.fromEntries(requests.map((r) => [r.unitId === owner ? 'owner' : 'mls', r.independentSightings]));
    // Seven days on, both were last shown on offer exactly a week ago: still counted.
    expect(sightings(await due(disaster, 168))).toEqual({ owner: 1, mls: 1 });
    const requests = await pool.query<{ id: string; unit_id: string }>('SELECT id, unit_id FROM vacancy_requests WHERE disaster_id = $1', [disaster]);
    for (const r of requests.rows) {
      await asTester(disaster, (s) => answerVacancyRequest(s, { requestId: Number(r.id), stillVacant: true, answeredAt: at(170) }));
    }
    // Both contacts confirmed at hour 170. The owner's confirmation keeps the owner's sighting. The agent's does not make the quiet feed one.
    expect(sightings(await due(disaster, 170 + 49))).toEqual({ owner: 1, mls: 0 });
    // A week after that confirmation, with nothing since, neither counts.
    expect(sightings(await due(disaster, 170 + 169))).toEqual({ owner: 0, mls: 0 });
  });

  it('counts a quiet feed again once a full run of it carries the listing', async () => {
    const disaster = await newDisaster();
    const unitId = (await ingestFeed(disaster, listing('Q-RUN', 830))).unitId!;
    const link = async () => (await pool.query('SELECT last_seen_active_at, offered FROM unit_sources WHERE unit_id = $1', [unitId])).rows[0];
    // An incomplete run says nothing, in either direction.
    await asTester(disaster, (s) => reconcileSource(s, { sourceId: feedSource, startedAt: at(190), finishedAt: at(190.1), complete: false, identifiers: ['Q-RUN'] }));
    expect(await link()).toEqual({ last_seen_active_at: NOW, offered: true });
    expect((await due(disaster, 200))[0]).toMatchObject({ unitId, independentSightings: 0 });
    // A complete run that carries it is the source showing it on offer, from when the run began.
    await asTester(disaster, (s) => reconcileSource(s, { sourceId: feedSource, startedAt: at(210), finishedAt: at(210.5), complete: true, identifiers: ['Q-RUN', 'Q-ELSEWHERE'] }));
    expect(await link()).toEqual({ last_seen_active_at: at(210), offered: true });
    expect((await due(disaster, 225))[0]).toMatchObject({ unitId, independentSightings: 1 });
  });

  it('does not mark a listing as seen when the run is refused, or in another disaster\'s units until that disaster is reconciled', async () => {
    const disaster = await newDisaster();
    const other = await newDisaster();
    const keys: string[] = [];
    for (let n = 0; n < 7; n += 1) {
      keys.push(`Q-REF-${n}`);
      await ingestFeed(disaster, listing(`Q-REF-${n}`, 900 + n));
    }
    const elsewhere = (await ingestFeed(other, listing('Q-REF-0', 900))).unitId!;
    const seen = async (d: string) => (await pool.query('SELECT DISTINCT last_seen_active_at FROM unit_sources WHERE disaster_id = $1', [d])).rows.map((r) => r.last_seen_active_at);
    // Six of seven missing: refused, so the one it carries is not marked either.
    const refused = await asTester(disaster, (s) => reconcileSource(s, { sourceId: feedSource, startedAt: at(5), finishedAt: at(5.1), complete: true, identifiers: [keys[0]!] }));
    expect(refused.result).toBe('refused');
    expect(await seen(disaster)).toEqual([NOW]);
    const applied = await asTester(disaster, (s) => reconcileSource(s, { sourceId: feedSource, startedAt: at(6), finishedAt: at(6.1), complete: true, identifiers: keys }));
    expect(applied).toMatchObject({ result: 'applied', missing: 0 });
    expect(await seen(disaster)).toEqual([at(6)]);
    expect(await seen(other)).toEqual([NOW]);
    expect((await unitRow(elsewhere)).status).toBe('available');
  });

  it('refuses a request that does not say why it was made, and a count outside 0 to 2', async () => {
    const disaster = await newDisaster();
    const unitId = (await ingestLandlord(disaster, submission('q-db', { address: elm(840) }))).unitId!;
    const landlordId = (await unitRow(unitId)).landlord_id;
    const insert = (because: string | null, sightings: number | null) => pool.query(
      `INSERT INTO vacancy_requests (disaster_id, unit_id, landlord_id, channel, requested_at, expires_at, asked_because, independent_sightings)
       VALUES ($1, $2, $3, 'email', $4, $5, $6, $7)`,
      [disaster, unitId, landlordId, at(1), at(2), because, sightings],
    );
    await expect(insert(null, null)).rejects.toThrow(/vacancy_requests_queue_recorded/);
    await expect(insert('said_gone', null)).rejects.toThrow(/vacancy_requests_queue/);
    await expect(insert(null, 1)).rejects.toThrow(/vacancy_requests_queue/);
    await expect(insert('because', 1)).rejects.toThrow(/asked_because/);
    await expect(insert('said_gone', 3)).rejects.toThrow(/independent_sightings/);
    await expect(insert('said_gone', -1)).rejects.toThrow(/independent_sightings/);
    await insert('confirmation_ageing', 2);
  });

  it('refuses a policy whose sighting period is not positive', async () => {
    const disaster = await newDisaster();
    await expect(asTester(disaster, (s) => requestDueConfirmations(s, { ...DEFAULT_VACANCY_REQUEST_POLICY, sightingCountsForHours: 0 }, NOW))).rejects.toThrow(/positive/);
  });
});

describe('who may enter, change and withdraw a unit', () => {
  let disaster: string;
  beforeAll(async () => { disaster = await newDisaster(); });
  const as = (enteredBy: typeof OWNER) => ({ enteredBy });
  const maple = (number: number) => ({ line1: `${number} Maple Road`, city: 'Exampleville', state: 'TN', postalCode: '38000' });
  const accountId = async (who: typeof OWNER) =>
    (await pool.query<{ id: string }>('SELECT id FROM entry_accounts WHERE disaster_id = $1 AND issuer = $2 AND subject = $3', [disaster, who.issuer, who.subject])).rows[0]?.id;
  const link = async (sourceRef: string) =>
    (await pool.query('SELECT * FROM unit_sources WHERE disaster_id = $1 AND source_id = $2 AND source_ref = $3', [disaster, landlordSource, sourceRef])).rows[0];
  const raw = async (id: string) => (await pool.query('SELECT * FROM raw_records WHERE id = $1', [id])).rows[0];

  it('keeps the account with the record and with the link, and keeps it once', async () => {
    const first = await ingestLandlord(disaster, submission('w1'));
    const second = await ingestLandlord(disaster, submission('w2'));
    expect([first.outcome, second.outcome]).toEqual(['accepted', 'accepted']);
    const id = await accountId(OWNER);
    expect(id).toBeTruthy();
    expect((await raw(first.rawRecordId)).entry_account_id).toBe(id);
    expect((await raw(second.rawRecordId)).entry_account_id).toBe(id);
    expect((await link('w1')).entry_account_id).toBe(id);
    expect((await link('w2')).entry_account_id).toBe(id);
    const audited = await pool.query("SELECT actor, detail FROM audit_log WHERE disaster_id = $1 AND action = 'entry_account.registered' AND entity_id = $2", [disaster, id]);
    // Who the account is stays out of the audit log.
    expect(audited.rows).toEqual([{ actor: 'tester', detail: {} }]);
  });

  it('rejects a record that names no account, and keeps it for review', async () => {
    const result = await asTester(disaster, (s) => ingestRecord(s, landlordSource, landlordEntryAdapter, submission('w3'), NOW));
    expect(result).toMatchObject({ outcome: 'rejected', unitId: null });
    expect(result.detail).toMatch(/does not say which account sent it/);
    expect((await raw(result.rawRecordId)).entry_account_id).toBeNull();
    expect(await link('w3')).toBeUndefined();
  });

  it('keeps the account even with a record that cannot be read', async () => {
    const result = await ingestLandlord(disaster, { submissionId: 'w4' }, NOW, as(OTHER_OWNER));
    expect(result.outcome).toBe('rejected');
    expect(result.detail).toMatch(/could not be read/);
    expect((await raw(result.rawRecordId)).entry_account_id).toBe(await accountId(OTHER_OWNER));
  });

  it('changes nothing when another account sends a record under a submission that is not its own', async () => {
    const mine = await ingestLandlord(disaster, submission('w5', { monthlyRentDollars: 1000 }));
    const before = await unitRow(mine.unitId!);
    const linkBefore = await link('w5');
    const later = new Date(NOW.getTime() + HOUR);

    const newRent = await ingestLandlord(disaster, submission('w5', { monthlyRentDollars: 400 }), later, as(OTHER_OWNER));
    const vacant = await ingestLandlord(disaster, submission('w5', { monthlyRentDollars: 1000 }), later, as(OTHER_OWNER));
    const withdrawal = await ingestLandlord(disaster, { submissionId: 'w5', withdraw: true, reason: 'synthetic' }, later, as(OTHER_OWNER));
    const nobody = await asTester(disaster, (s) => ingestRecord(s, landlordSource, landlordEntryAdapter, { submissionId: 'w5', withdraw: true, reason: 'synthetic' }, later));
    for (const r of [newRent, vacant, withdrawal]) {
      expect(r).toMatchObject({ outcome: 'rejected', unitId: mine.unitId });
      expect(r.detail).toMatch(/belongs to another account/);
    }
    expect(nobody).toMatchObject({ outcome: 'rejected', unitId: mine.unitId });
    expect(nobody.detail).toMatch(/does not say which account/);

    expect(await unitRow(mine.unitId!)).toEqual(before);
    expect(await link('w5')).toEqual(linkBefore);
    expect((await pool.query('SELECT count(*)::int AS n FROM vacancy_confirmations WHERE unit_id = $1', [mine.unitId])).rows[0].n).toBe(1);
    expect((await pool.query('SELECT count(*)::int AS n FROM unit_changes WHERE unit_id = $1', [mine.unitId])).rows[0].n).toBe(0);
  });

  it('still lets the account that entered a unit change it and withdraw it', async () => {
    const mine = await ingestLandlord(disaster, submission('w6', { monthlyRentDollars: 1000 }));
    const changed = await ingestLandlord(disaster, submission('w6', { monthlyRentDollars: 900 }), new Date(NOW.getTime() + HOUR));
    expect(changed).toMatchObject({ outcome: 'updated', unitId: mine.unitId });
    expect((await unitRow(mine.unitId!)).monthly_rent_cents).toBe(90_000);
    const gone = await ingestLandlord(disaster, { submissionId: 'w6', withdraw: true, reason: 'synthetic' }, new Date(NOW.getTime() + 2 * HOUR));
    expect(gone).toMatchObject({ outcome: 'removed', unitId: mine.unitId });
    expect((await unitRow(mine.unitId!)).status).toBe('withdrawn');
  });

  it('does not join a second account to a unit the first one entered', async () => {
    const mine = await ingestLandlord(disaster, submission('w7', { address: maple(7), monthlyRentDollars: 1000 }));
    const before = await unitRow(mine.unitId!);
    const theirs = await ingestLandlord(disaster, submission('w7-other', { address: maple(7), monthlyRentDollars: 400 }), new Date(NOW.getTime() + HOUR), as(OTHER_OWNER));
    expect(theirs).toMatchObject({ outcome: 'rejected', unitId: mine.unitId });
    expect(theirs.detail).toMatch(/which another account entered/);
    expect(await link('w7-other')).toBeUndefined();
    expect(await unitRow(mine.unitId!)).toEqual(before);
  });

  it('asks a person when one account enters an address a second time while its first entry is still on offer', async () => {
    const mine = await ingestLandlord(disaster, submission('w7b', { address: maple(17), monthlyRentDollars: 1000 }));
    const before = await unitRow(mine.unitId!);
    // It may be the same unit typed twice, or the other half of a duplex with no unit numbers. Nothing compared can tell.
    const again = await ingestLandlord(disaster, submission('w7b-again', { address: maple(17), monthlyRentDollars: 1000 }), new Date(NOW.getTime() + HOUR));
    expect(again).toMatchObject({ outcome: 'rejected', unitId: mine.unitId });
    expect(again.detail).toBe(`Same address as unit ${mine.unitId}, which this source still shows on offer under another identifier. A source lists a unit once, so this may be a second unit at the address. Not joined. Needs review.`);
    expect(await link('w7b-again')).toBeUndefined();
    expect(await unitRow(mine.unitId!)).toEqual(before);
  });

  it('joins a second identifier from one source once the source has said the first is gone', async () => {
    const maple18 = (key: string, overrides: Record<string, unknown> = {}) =>
      syntheticResoRecord(1, { ListingKey: key, StreetNumber: '18', StreetName: 'Maple', StreetSuffix: 'Rd', Latitude: 35, Longitude: -90, ...overrides });
    const first = await ingestFeed(disaster, maple18('W-18'));
    expect(first.outcome).toBe('accepted');
    // Both on offer: two listings from one source at one address.
    const early = await ingestFeed(disaster, maple18('W-18-NEW'), new Date(NOW.getTime() + HOUR));
    expect(early).toMatchObject({ outcome: 'rejected', unitId: first.unitId });
    expect(early.detail).toContain('which this source still shows on offer under another identifier');
    // The source takes the first one down. The same second identifier, sent again, is now a relisting.
    expect((await ingestFeed(disaster, maple18('W-18', { StandardStatus: 'Closed' }), new Date(NOW.getTime() + 2 * HOUR))).unitId).toBe(first.unitId);
    const relisted = await ingestFeed(disaster, maple18('W-18-NEW'), new Date(NOW.getTime() + 3 * HOUR));
    expect(relisted.outcome).not.toBe('rejected');
    expect(relisted.unitId).toBe(first.unitId);
    expect(await count('units WHERE disaster_id = $1 AND address_key = $2', [disaster, (await unitRow(first.unitId!)).address_key])).toBe(1);
  });

  it('lets an account enter a unit a feed already supplied, and a feed join a unit an account entered', async () => {
    const elmFeed = (key: string, number: number) =>
      syntheticResoRecord(1, { ListingKey: key, StreetNumber: String(number), StreetName: 'Maple', StreetSuffix: 'Rd', Latitude: 35, Longitude: -90 });
    const listed = await ingestFeed(disaster, elmFeed('W-8', 8));
    expect(listed.outcome).toBe('accepted');
    const owner = await ingestLandlord(disaster, submission('w8', { address: maple(8) }), new Date(NOW.getTime() + HOUR), as(OTHER_OWNER));
    expect(owner.unitId).toBe(listed.unitId);
    expect(owner.outcome).not.toBe('rejected');
    expect((await link('w8')).entry_account_id).toBe(await accountId(OTHER_OWNER));
    const feedLink = await pool.query('SELECT entry_account_id FROM unit_sources WHERE unit_id = $1 AND source_id = $2', [listed.unitId, feedSource]);
    expect(feedLink.rows).toEqual([{ entry_account_id: null }]);

    const entered = await ingestLandlord(disaster, submission('w9', { address: maple(9) }));
    const joined = await ingestFeed(disaster, elmFeed('W-9', 9), new Date(NOW.getTime() + HOUR));
    expect(joined.unitId).toBe(entered.unitId);
    expect(joined.outcome).not.toBe('rejected');
  });

  it('treats a submission entered before accounts were kept as nobody\'s', async () => {
    const old = await ingestLandlord(disaster, submission('w10'));
    // As a link made before migration 019 stands: no account. Only the owner of the tables can do this.
    await pool.query('UPDATE unit_sources SET entry_account_id = NULL WHERE unit_id = $1', [old.unitId]);
    const before = await unitRow(old.unitId!);
    const result = await ingestLandlord(disaster, { submissionId: 'w10', withdraw: true, reason: 'synthetic' }, new Date(NOW.getTime() + HOUR));
    expect(result).toMatchObject({ outcome: 'rejected', unitId: old.unitId });
    expect(result.detail).toMatch(/entered before accounts were kept/);
    expect(await unitRow(old.unitId!)).toEqual(before);
    // Nor is another account's record for the same address joined to it.
    const beside = await ingestLandlord(disaster, submission('w10-b', { address: submission('w10').address }), new Date(NOW.getTime() + HOUR));
    expect(beside).toMatchObject({ outcome: 'rejected', unitId: old.unitId });
    expect(beside.detail).toMatch(/which another account entered/);
  });

  it('refuses an account named for a feed, and an account without an issuer or a subject', async () => {
    await expect(asTester(disaster, (s) => ingestRecord(s, feedSource, resoAdapter, syntheticResoRecord(77), NOW, as(OWNER)))).rejects.toThrow(/do not enter units into/);
    for (const bad of [{ issuer: '', subject: 'x' }, { issuer: 'https://x.invalid', subject: '   ' }, { issuer: 'https://x.invalid', subject: 'x'.repeat(256) }, { issuer: 'x'.repeat(501), subject: 'x' }]) {
      await expect(ingestLandlord(disaster, submission('w11'), NOW, as(bad)), JSON.stringify(bad).slice(0, 60)).rejects.toThrow(/needs an issuer and a subject/);
    }
    expect(await count('raw_records WHERE disaster_id = $1 AND source_ref = $2', [disaster, 'w11'])).toBe(0);
  });

  it('keeps one account when its first two records arrive together', async () => {
    const who = { issuer: OWNER.issuer, subject: 'owner-together' };
    const results = await Promise.all([ingestLandlord(disaster, submission('w12'), NOW, as(who)), ingestLandlord(disaster, submission('w13'), NOW, as(who))]);
    expect(results.map((r) => r.outcome)).toEqual(['accepted', 'accepted']);
    expect(await count('entry_accounts WHERE disaster_id = $1 AND subject = $2', [disaster, who.subject])).toBe(1);
  });

  it('keeps an account to its disaster, and lets nobody change one or move a link to another', async () => {
    const other = await newDisaster();
    await ingestLandlord(other, submission('w14'));
    expect(await count('entry_accounts WHERE issuer = $1 AND subject = $2', [OWNER.issuer, OWNER.subject])).toBeGreaterThanOrEqual(2);
    const seen = await asTester(other, (s) => s.client.query('SELECT count(*)::int AS n FROM entry_accounts WHERE disaster_id = $1', [disaster]));
    expect(seen.rows[0].n).toBe(0);
    for (const sql of ["UPDATE entry_accounts SET subject = 'x'", 'DELETE FROM entry_accounts', 'UPDATE unit_sources SET entry_account_id = NULL']) {
      await expect(asTester(disaster, (s) => s.client.query(sql)), sql).rejects.toThrow(/permission denied/);
    }
    await expect(pool.query("UPDATE entry_accounts SET subject = 'x'")).rejects.toThrow();
    await expect(pool.query('DELETE FROM entry_accounts')).rejects.toThrow();
    // A link cannot name an account of another disaster.
    const foreign = (await pool.query<{ id: string }>('SELECT id FROM entry_accounts WHERE disaster_id = $1 LIMIT 1', [other])).rows[0]!.id;
    await expect(pool.query('UPDATE unit_sources SET entry_account_id = $2 WHERE disaster_id = $1', [disaster, foreign])).rejects.toThrow(/foreign key/);
  });
});

describe('a record older than one already received', () => {
  const T1 = '2026-11-20T10:00:00Z';
  const T2 = '2026-11-20T11:00:00Z';
  const feed = (n: number, at: string | null, overrides: Record<string, unknown> = {}) =>
    syntheticResoRecord(n, { ...(at === null ? {} : { ModificationTimestamp: at }), ...overrides });
  const rawRow = async (id: string) => (await pool.query('SELECT outcome, unit_id, source_modified_at, out_of_order, detail FROM raw_records WHERE id = $1', [id])).rows[0];
  const OLDER = 'The source changed this record at 2026-11-20T10:00:00.000Z, and a record it changed later (2026-11-20T11:00:00.000Z) was received before this one. An older record is not applied over a newer one.';

  it('is kept and not applied when it is the same record sent again', async () => {
    const disaster = await newDisaster();
    const first = await ingestFeed(disaster, feed(1, T1, { ListPrice: 1000 }));
    const newer = await ingestFeed(disaster, feed(1, T2, { ListPrice: 1200 }), new Date(NOW.getTime() + HOUR));
    expect(newer).toMatchObject({ outcome: 'updated', unitId: first.unitId });

    const late = await ingestFeed(disaster, feed(1, T1, { ListPrice: 1000 }), new Date(NOW.getTime() + 2 * HOUR));
    expect(late).toEqual({
      rawRecordId: late.rawRecordId, outcome: 'ignored', unitId: first.unitId,
      detail: `${OLDER} The same record was received before, on ${NOW.toISOString()}. Nothing was applied.`,
    });
    expect((await unitRow(first.unitId!)).monthly_rent_cents).toBe(120_000);
    expect(await rawRow(late.rawRecordId)).toMatchObject({ outcome: 'ignored', unit_id: first.unitId, source_modified_at: new Date(T1), out_of_order: true });
    expect(await rawRow(newer.rawRecordId)).toMatchObject({ source_modified_at: new Date(T2), out_of_order: false });
    expect(await count("raw_records WHERE disaster_id = $1 AND outcome = 'rejected'", [disaster])).toBe(0);
    expect(await count('unit_changes WHERE unit_id = $1', [first.unitId])).toBe(1);
    const link = (await pool.query('SELECT stated FROM unit_sources WHERE unit_id = $1', [first.unitId])).rows[0];
    expect(link.stated.monthlyRentCents).toBe(120_000);
  });

  it('goes to a person, and is not applied, when it says something not received before', async () => {
    const disaster = await newDisaster();
    const first = await ingestFeed(disaster, feed(1, '2026-11-20T09:00:00Z', { ListPrice: 1000 }));
    await ingestFeed(disaster, feed(1, T2, { ListPrice: 1200 }), new Date(NOW.getTime() + HOUR));
    // Changed at ten, an hour before the record already applied, and never received until now.
    const late = await ingestFeed(disaster, feed(1, T1, { ListPrice: 1100 }), new Date(NOW.getTime() + 2 * HOUR));
    expect(late).toEqual({
      rawRecordId: late.rawRecordId, outcome: 'rejected', unitId: first.unitId,
      detail: `${OLDER} This one says something that was not received before. Nothing was applied. Needs review.`,
    });
    expect(await rawRow(late.rawRecordId)).toMatchObject({ outcome: 'rejected', unit_id: first.unitId, source_modified_at: new Date(T1), out_of_order: true });
    expect((await unitRow(first.unitId!)).monthly_rent_cents).toBe(120_000);
    expect(await count('unit_changes WHERE unit_id = $1', [first.unitId])).toBe(1);
    // Sent a second time it is the same record again, and one copy waiting is enough.
    const again = await ingestFeed(disaster, feed(1, T1, { ListPrice: 1100 }), new Date(NOW.getTime() + 3 * HOUR));
    expect(again.outcome).toBe('ignored');
    expect(again.detail).toContain(`The same record was received before, on ${new Date(NOW.getTime() + 2 * HOUR).toISOString()}.`);
    // Neither holds back what the source sends next, however little later than the record they follow.
    const next = await ingestFeed(disaster, feed(1, T2, { ListPrice: 1300 }), new Date(NOW.getTime() + 4 * HOUR));
    expect(next.outcome).toBe('updated');
    expect((await unitRow(first.unitId!)).monthly_rent_cents).toBe(130_000);
  });

  it('says so when the time the source gave cannot be read, and takes the record in the order it arrived', async () => {
    const disaster = await newDisaster();
    const first = await ingestFeed(disaster, feed(9, '2026-11-20T09:00:00', { ListPrice: 1000 }));
    expect(first.outcome).toBe('accepted');
    expect(first.detail).toContain(` The source's time of change ("2026-11-20T09:00:00") could not be read, so the record was taken in the order it arrived.`);
    expect(await rawRow(first.rawRecordId)).toMatchObject({ source_modified_at: null, out_of_order: false, detail: first.detail });
  });

  it('is applied when the source gives it the same time as the newest, in the order it arrived', async () => {
    const disaster = await newDisaster();
    const first = await ingestFeed(disaster, feed(2, T1, { ListPrice: 1000 }));
    const same = await ingestFeed(disaster, feed(2, T1, { ListPrice: 1200 }), new Date(NOW.getTime() + HOUR));
    expect(same).toMatchObject({ outcome: 'updated', unitId: first.unitId });
    expect((await unitRow(first.unitId!)).monthly_rent_cents).toBe(120_000);
  });

  it('is applied in the order it arrived when either record has no time from its source', async () => {
    const disaster = await newDisaster();
    const first = await ingestFeed(disaster, feed(3, T2, { ListPrice: 1000 }));
    const untimed = await ingestFeed(disaster, feed(3, null, { ListPrice: 1200 }), new Date(NOW.getTime() + HOUR));
    expect(untimed.outcome).toBe('updated');
    expect((await rawRow(untimed.rawRecordId)).source_modified_at).toBeNull();
    // A time with no offset names no moment, so it is not kept and decides nothing.
    const noOffset = await ingestFeed(disaster, feed(3, '2026-11-20T09:00:00', { ListPrice: 1300 }), new Date(NOW.getTime() + 2 * HOUR));
    expect(noOffset.outcome).toBe('updated');
    expect((await rawRow(noOffset.rawRecordId)).source_modified_at).toBeNull();
    expect((await unitRow(first.unitId!)).monthly_rent_cents).toBe(130_000);
    // The time the source did give still stands: something older than it is not applied.
    const late = await ingestFeed(disaster, feed(3, T1, { ListPrice: 900 }), new Date(NOW.getTime() + 3 * HOUR));
    expect(late.outcome).toBe('rejected');
    expect((await unitRow(first.unitId!)).monthly_rent_cents).toBe(130_000);
  });

  it('does not believe a time after the record was received, and takes the record in the order it arrived', async () => {
    const disaster = await newDisaster();
    const ahead = new Date(NOW.getTime() + HOUR).toISOString();
    const first = await ingestFeed(disaster, feed(4, ahead, { ListPrice: 1000 }));
    expect(first.outcome).toBe('accepted');
    expect(first.detail).toContain(` The source says it changed the record at ${ahead}, which is after the record was received (${NOW.toISOString()}), so that time was not kept and the record was taken in the order it arrived.`);
    expect(await rawRow(first.rawRecordId)).toMatchObject({ source_modified_at: null, detail: first.detail });
    // So a record with a true time is not held back by it.
    const next = await ingestFeed(disaster, feed(4, T2, { ListPrice: 1200 }), new Date(NOW.getTime() + 2 * HOUR));
    expect(next.outcome).toBe('updated');
    // A source clock a few minutes ahead of ours is believed.
    const slightly = new Date(NOW.getTime() + 3 * HOUR + 4 * 60_000);
    const close = await ingestFeed(disaster, feed(4, slightly.toISOString(), { ListPrice: 1250 }), new Date(NOW.getTime() + 3 * HOUR));
    expect(close.outcome).toBe('updated');
    expect((await rawRow(close.rawRecordId)).source_modified_at).toEqual(slightly);
  });

  it('does not take a unit off offer on an old "gone", and does on a new one', async () => {
    const disaster = await newDisaster();
    const first = await ingestFeed(disaster, feed(5, T2));
    const oldGone = await ingestFeed(disaster, { ListingKey: 'SYN-5', StandardStatus: 'Closed', ModificationTimestamp: T1 }, new Date(NOW.getTime() + HOUR));
    // An old "gone" was never received before, so a person sees it. It changes nothing by itself.
    expect(oldGone).toMatchObject({ outcome: 'rejected', unitId: first.unitId });
    expect(await unitRow(first.unitId!)).toMatchObject({ status: 'available', unanswered_gone_at: null });
    const gone = await ingestFeed(disaster, { ListingKey: 'SYN-5', StandardStatus: 'Closed', ModificationTimestamp: '2026-11-20T12:00:00Z' }, new Date(NOW.getTime() + 2 * HOUR));
    expect(gone).toMatchObject({ outcome: 'paused', unitId: first.unitId });
    // And an old offer does not bring it back.
    const oldOffer = await ingestFeed(disaster, feed(5, T2), new Date(NOW.getTime() + 3 * HOUR));
    expect(oldOffer.outcome).toBe('ignored');
    expect((await unitRow(first.unitId!)).status).toBe('paused');
  });

  it('counts a newer record that was rejected: the older one is still not applied', async () => {
    const disaster = await newDisaster();
    const rejected = await ingestFeed(disaster, feed(6, T2, { Latitude: 36 }));
    expect(rejected).toMatchObject({ outcome: 'rejected', unitId: null });
    const late = await ingestFeed(disaster, feed(6, T1), new Date(NOW.getTime() + HOUR));
    expect(late).toMatchObject({ outcome: 'rejected', unitId: null });
    expect(await rawRow(late.rawRecordId)).toMatchObject({ out_of_order: true });
    expect(await count('units WHERE disaster_id = $1', [disaster])).toBe(0);
  });

  it('compares only records under the same identifier from the same source, in the same disaster', async () => {
    const disaster = await newDisaster();
    const other = await newDisaster();
    await ingestFeed(disaster, feed(7, T2));
    expect((await ingestFeed(disaster, feed(8, T1))).outcome).toBe('accepted');
    expect((await ingestFeed(other, feed(7, T1))).outcome).toBe('accepted');
    const kept = await asTester(disaster, (s) => ingestRecord(s, keptFeedSource, resoAdapter, feed(7, T1, { StreetNumber: '900' }), NOW));
    expect(kept.outcome).not.toBe('ignored');
  });
});

describe('intake through to matching', () => {
  it('offers a landlord-entered unit and never a general-market feed listing', async () => {
    const disaster = await newDisaster();
    const direct = await ingestLandlord(disaster, submission('m1'));
    await ingestFeed(disaster, syntheticResoRecord(11, { BedroomsTotal: 2, ListPrice: 1000 }));
    const { run } = await asTester(disaster, async (s) => {
      for (const caseId of ['case-1', 'case-2']) {
        await registerHousehold(s, {
          caseId, householdSize: 3, requiredAccessibility: [], pets: [],
          anchors: [{ kind: 'damaged_dwelling', location: { lat: 35.01, lon: -90.01 } }],
          priorityTier: 1, registeredAt: new Date(caseId === 'case-1' ? '2026-11-01T00:00:00Z' : '2026-11-02T00:00:00Z'),
        });
      }
      return runAndRecordMatch(s, DEFAULT_POLICY, NOW);
    });
    expect(run.outcomes.map((o) => [o.caseId, o.outcome, o.unitId])).toEqual([
      ['case-1', 'proposed', direct.unitId],
      ['case-2', 'waiting_scarcity', null],
    ]);
  });
});
