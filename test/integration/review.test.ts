import { request } from 'node:http';
import path from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate } from '../../src/db/migrate.js';
import { landlordEntryAdapter } from '../../src/intake/adapters/landlord-entry.js';
import { resoAdapter } from '../../src/intake/adapters/reso.js';
import { ingestRecord } from '../../src/intake/pipeline.js';
import { createFmrArea, purgeExpiredRawRecords } from '../../src/intake/store.js';
import { syntheticResoRecord } from '../../src/intake/synthetic/reso-feed.js';
import { changeUnitStatus, createDataSource, createDisaster, withDisaster, type Box, type DisasterSession } from '../../src/registry/repository.js';
import type { Geocoder, GeocodeResult, PlaceFacts, PlaceLookup } from '../../src/intake/geocoding/geocoder.js';
import { DEFAULT_GEOCODE_POLICY } from '../../src/intake/geocoding/geocoder.js';
import {
  applyLateRecord, checkPlacement, closeRecord, differentUnitRecord, placeRecord, relistRecord, restoreUnit, retryRecord, ReviewRefused, sameUnitRecord, separateRecord, setProgramFit, type PlacementTools,
} from '../../src/review/decisions.js';
import { answerVacancyRequest, DEFAULT_VACANCY_REQUEST_POLICY, listOpenRequests, requestDueConfirmations } from '../../src/intake/vacancy.js';
import { getRecord, getUnit, listOpenRecords, listPausedUnits, listRecentDecisions, listUndeterminedUnits } from '../../src/review/queue.js';
import { releaseHoldOn, setAside } from '../support/placement.js';
import { startTestScreen, type TestScreen } from '../support/screen.js';
import { CALENDAR, dropTestDatabase } from '../support/database.js';

/**
 * Runs against the local Docker database (npm run db:up). Each run works in a
 * fresh throwaway database so it never touches other data.
 */
const ADMIN_URL = process.env['DATABASE_URL'] ?? 'postgres://dlth:dlth_local_only@localhost:54417/dlth';
const byText = (a: string | null, b: string | null) => String(a).localeCompare(String(b));
const NOW = new Date('2026-11-21T12:00:00Z');
const DAY = 86_400_000;
const dbName = `dlth_test_review_${Date.now()}`;
const AREA: Box = { minLat: 34.85, maxLat: 35.15, minLon: -90.15, maxLon: -89.85 };
const PERIMETER: Box = { minLat: 34.7, maxLat: 35.3, minLon: -90.3, maxLon: -89.7 };
const RATES = [80_000, 90_000, 110_000, 150_000, 180_000];

let admin: pg.Pool;
let pool: pg.Pool;
let landlordSource: string;
let feedSource: string;
let disasterCount = 0;

/** A fresh disaster. Without rent data every listing is rejected, which is how these tests make rejected records. */
async function newDisaster(withRentData = true): Promise<string> {
  disasterCount += 1;
  const id = await createDisaster(pool, {
    declarationNumber: `DR-REVIEW-${disasterCount}`, name: `Synthetic ${disasterCount}`, declaredArea: AREA, commutePerimeter: PERIMETER, ...CALENDAR,
  });
  if (withRentData) await addRentData(id);
  return id;
}
const addRentData = (disasterId: string) =>
  createFmrArea(pool, { disasterId, name: 'Synthetic FMR Area', fiscalYear: 2027, area: AREA, ratesCents: RATES });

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

const as = <T>(actor: string, disasterId: string, work: (s: DisasterSession) => Promise<T>) => withDisaster(pool, disasterId, actor, work);
const asReviewer = <T>(disasterId: string, work: (s: DisasterSession) => Promise<T>) => as('reviewer', disasterId, work);
/** The signed-in account every landlord record in these tests comes from, unless a test names another. */
const OWNER = { issuer: 'https://owner-sign-in.synthetic.invalid', subject: 'owner-0001' };
const OTHER_OWNER = { issuer: OWNER.issuer, subject: 'owner-0002' };
const ingestLandlord = (disasterId: string, payload: unknown, at = NOW, enteredBy: typeof OWNER | null = OWNER) =>
  as('intake', disasterId, (s) => ingestRecord(s, landlordSource, landlordEntryAdapter, payload, at, enteredBy ? { enteredBy } : {}));
const ingestFeed = (disasterId: string, payload: unknown, at = NOW) =>
  as('intake', disasterId, (s) => ingestRecord(s, feedSource, resoAdapter, payload, at));

async function unitRow(id: string) {
  return (await pool.query('SELECT * FROM units WHERE id = $1', [id])).rows[0];
}
async function auditRows(action: string, entityId: string) {
  return (await pool.query('SELECT actor, detail FROM audit_log WHERE action = $1 AND entity_id = $2 ORDER BY id', [action, entityId])).rows;
}
const count = async (sql: string, params: unknown[] = []) => Number((await pool.query(`SELECT count(*) AS n FROM ${sql}`, params)).rows[0].n);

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
});

afterAll(async () => {
  await pool?.end();
  await dropTestDatabase(admin, dbName);
  await admin?.end();
});

describe('what waits for review', () => {
  it('lists rejected records oldest first, and not records intake took', async () => {
    const disaster = await newDisaster(false);
    const first = await ingestLandlord(disaster, submission('q1'));
    const second = await ingestLandlord(disaster, { nonsense: true });
    expect([first.outcome, second.outcome]).toEqual(['rejected', 'rejected']);
    await addRentData(disaster);
    const taken = await ingestLandlord(disaster, submission('q2'));
    expect(taken.outcome).toBe('accepted');

    const open = await asReviewer(disaster, (s) => listOpenRecords(s));
    expect(open.total).toBe(2);
    expect(open.records.map((r) => r.id)).toEqual([first.rawRecordId, second.rawRecordId]);
    expect(open.records[0]).toMatchObject({ sourceName: 'landlord-entry', sourceRef: 'q1', purged: false, later: null, unitId: null });
    // A record that could not be read has no identifier to store.
    expect(open.records[1]!.sourceRef).toBeNull();
  });

  it('counts everything while showing only a page', async () => {
    const disaster = await newDisaster(false);
    for (const id of ['p1', 'p2', 'p3']) await ingestLandlord(disaster, submission(id));
    const open = await asReviewer(disaster, (s) => listOpenRecords(s, 2));
    expect(open.total).toBe(3);
    expect(open.records.map((r) => r.sourceRef)).toEqual(['p1', 'p2']);
  });

  it('lists available units with no program fit, and only those', async () => {
    const disaster = await newDisaster();
    const unknown = await ingestLandlord(disaster, submission('u1', { propertyUse: 'unknown' }));
    await ingestLandlord(disaster, submission('u2'));
    const withdrawn = await ingestLandlord(disaster, submission('u3', { propertyUse: 'unknown' }));
    await as('setup', disaster, (s) => changeUnitStatus(s, withdrawn.unitId!, 'withdrawn', 'test setup'));

    const waiting = await asReviewer(disaster, (s) => listUndeterminedUnits(s));
    expect(waiting.total).toBe(1);
    expect(waiting.units[0]).toMatchObject({
      id: unknown.unitId, addressText: 'u1 Oak Street, Exampleville, TN 38000', bedrooms: 2, monthlyRentCents: 110_000, fmrCents: 110_000,
      propertyUse: 'unknown', sourceName: 'landlord-entry',
    });
  });

  it("shows nothing from another disaster", async () => {
    const mine = await newDisaster(false);
    const theirs = await newDisaster(false);
    const record = await ingestLandlord(theirs, submission('x1'));
    expect((await asReviewer(mine, (s) => listOpenRecords(s))).total).toBe(0);
    expect(await asReviewer(mine, (s) => getRecord(s, record.rawRecordId))).toBeNull();
    await expect(asReviewer(mine, (s) => closeRecord(s, record.rawRecordId, 'Not mine.'))).rejects.toThrow(/not in this disaster/);
    expect((await asReviewer(theirs, (s) => listOpenRecords(s))).total).toBe(1);
  });
});

describe('closing a rejected record', () => {
  it('takes it off the queue and keeps the reason, the reviewer and an audit entry', async () => {
    const disaster = await newDisaster(false);
    const record = await ingestLandlord(disaster, submission('c1'));
    await asReviewer(disaster, (s) => closeRecord(s, record.rawRecordId, '  Test listing sent by mistake.  '));

    expect((await asReviewer(disaster, (s) => listOpenRecords(s))).total).toBe(0);
    const view = await asReviewer(disaster, (s) => getRecord(s, record.rawRecordId));
    expect(view!.decision).toMatchObject({ decision: 'closed', note: 'Test listing sent by mistake.', actor: 'reviewer', rawRecordId: record.rawRecordId });
    expect(view!.payload).toMatchObject({ submissionId: 'c1' });
    expect(await auditRows('review.record_closed', record.rawRecordId)).toEqual([{ actor: 'reviewer', detail: { note: 'Test listing sent by mistake.' } }]);
    expect(await asReviewer(disaster, (s) => listRecentDecisions(s))).toHaveLength(1);
  });

  it('needs a reason, and one that fits', async () => {
    const disaster = await newDisaster(false);
    const record = await ingestLandlord(disaster, submission('c2'));
    await expect(asReviewer(disaster, (s) => closeRecord(s, record.rawRecordId, '   '))).rejects.toThrow(ReviewRefused);
    await expect(asReviewer(disaster, (s) => closeRecord(s, record.rawRecordId, 'x'.repeat(2001)))).rejects.toThrow(/too long/);
    expect((await asReviewer(disaster, (s) => listOpenRecords(s))).total).toBe(1);
  });

  it('happens once, and only to a rejected record', async () => {
    const disaster = await newDisaster(false);
    const record = await ingestLandlord(disaster, submission('c3'));
    await asReviewer(disaster, (s) => closeRecord(s, record.rawRecordId, 'First.'));
    await expect(asReviewer(disaster, (s) => closeRecord(s, record.rawRecordId, 'Second.'))).rejects.toThrow(/already decided by reviewer/);
    await expect(asReviewer(disaster, (s) => retryRecord(s, record.rawRecordId))).rejects.toThrow(/already decided/);

    await addRentData(disaster);
    const taken = await ingestLandlord(disaster, submission('c4'));
    await expect(asReviewer(disaster, (s) => closeRecord(s, taken.rawRecordId, 'No.'))).rejects.toThrow(/was accepted, not rejected/);
  });

  it('refuses the second of two reviewers deciding at the same moment', async () => {
    const disaster = await newDisaster(false);
    const record = await ingestLandlord(disaster, submission('c5'));
    const results = await Promise.allSettled([
      as('reviewer one', disaster, (s) => closeRecord(s, record.rawRecordId, 'One.')),
      as('reviewer two', disaster, (s) => closeRecord(s, record.rawRecordId, 'Two.')),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    const refused = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect(refused.reason).toBeInstanceOf(ReviewRefused);
    expect(await count('review_decisions WHERE raw_record_id = $1', [record.rawRecordId])).toBe(1);
    expect(await count("audit_log WHERE action = 'review.record_closed' AND entity_id = $1", [record.rawRecordId])).toBe(1);
  });
});

describe('running a rejected record again', () => {
  it('registers the unit once what stopped it is fixed, and links the two records', async () => {
    const disaster = await newDisaster(false);
    const received = new Date(NOW.getTime() - 3 * DAY);
    const record = await ingestLandlord(disaster, submission('r1'), received);
    expect(record.outcome).toBe('rejected');
    await addRentData(disaster);

    const result = await asReviewer(disaster, (s) => retryRecord(s, record.rawRecordId));
    expect(result.outcome).toBe('accepted');
    expect(result.rawRecordId).not.toBe(record.rawRecordId);
    const unit = await unitRow(result.unitId!);
    expect(unit).toMatchObject({ status: 'available', fmr_cents: 110_000, program_fit: 'direct_lease' });
    // The vacancy was confirmed when the landlord said so, not when the reviewer clicked.
    expect(unit.last_confirmed_at).toEqual(received);
    // The record run again is the first one to the byte, so the two checksums are the same.
    const texts = await pool.query('SELECT payload_text, payload_sha256 FROM raw_records WHERE id = ANY($1)', [[record.rawRecordId, result.rawRecordId]]);
    expect(texts.rows).toHaveLength(2);
    expect(texts.rows[1]).toEqual(texts.rows[0]);

    const view = await asReviewer(disaster, (s) => getRecord(s, record.rawRecordId));
    expect(view!.decision).toMatchObject({ decision: 'retried', resultRawRecordId: result.rawRecordId, note: null, actor: 'reviewer' });
    expect(view!.outcome).toBe('rejected');
    expect((await asReviewer(disaster, (s) => getRecord(s, result.rawRecordId)))!.receivedAt).toEqual(received);
    expect(await auditRows('review.record_retried', record.rawRecordId)).toEqual([
      { actor: 'reviewer', detail: { resultRawRecordId: result.rawRecordId, outcome: 'accepted' } },
    ]);
    expect((await asReviewer(disaster, (s) => listOpenRecords(s))).total).toBe(0);
  });

  it('puts the new record on the queue when it is rejected again', async () => {
    const disaster = await newDisaster(false);
    const record = await ingestLandlord(disaster, submission('r2'));
    const result = await asReviewer(disaster, (s) => retryRecord(s, record.rawRecordId));
    expect(result.outcome).toBe('rejected');
    const open = await asReviewer(disaster, (s) => listOpenRecords(s));
    expect(open.records.map((r) => r.id)).toEqual([result.rawRecordId]);
  });

  it('applies a change that was refused while the unit was held, once the unit is available again', async () => {
    const disaster = await newDisaster();
    const first = await ingestLandlord(disaster, submission('r3'));
    await setAside(pool, disaster, first.unitId!);
    const change = await ingestLandlord(disaster, submission('r3', { monthlyRentDollars: 1000 }));
    expect(change).toMatchObject({ outcome: 'rejected', unitId: first.unitId });
    expect((await asReviewer(disaster, (s) => listOpenRecords(s))).records[0]).toMatchObject({ unitId: first.unitId, sourceRef: 'r3' });

    await releaseHoldOn(pool, disaster, first.unitId!);
    const result = await asReviewer(disaster, (s) => retryRecord(s, change.rawRecordId));
    expect(result).toMatchObject({ outcome: 'updated', unitId: first.unitId });
    expect((await unitRow(first.unitId!)).monthly_rent_cents).toBe(100_000);
    const unit = await asReviewer(disaster, (s) => getUnit(s, first.unitId!));
    expect(unit!.records.map((r) => r.outcome)).toEqual(['accepted', 'rejected', 'updated']);
  });

  it('never runs a record the source has sent again since', async () => {
    const disaster = await newDisaster(false);
    const old = await ingestLandlord(disaster, submission('r4', { monthlyRentDollars: 1100 }));
    await addRentData(disaster);
    const newer = await ingestLandlord(disaster, submission('r4', { monthlyRentDollars: 1000 }));
    expect(newer.outcome).toBe('accepted');

    const view = await asReviewer(disaster, (s) => getRecord(s, old.rawRecordId));
    expect(view!.later).toMatchObject({ id: newer.rawRecordId, outcome: 'accepted' });
    expect(view!.sameRef).toMatchObject([{ id: newer.rawRecordId, later: true }]);
    await expect(asReviewer(disaster, (s) => retryRecord(s, old.rawRecordId))).rejects.toThrow(/newest record/);
    expect((await unitRow(newer.unitId!)).monthly_rent_cents).toBe(100_000);
    expect(await count('review_decisions WHERE raw_record_id = $1', [old.rawRecordId])).toBe(0);
    // It can still be closed.
    await asReviewer(disaster, (s) => closeRecord(s, old.rawRecordId, 'Replaced by a later submission.'));
  });

  it('runs the newest record although an older one the source sent late arrived after it', async () => {
    const disaster = await newDisaster(false);
    const at = { Latitude: 35, Longitude: -90 };
    const newest = await ingestFeed(disaster, syntheticResoRecord(9, { ...at, ModificationTimestamp: '2026-11-20T11:00:00Z' }));
    expect(newest.outcome).toBe('rejected');
    const late = await ingestFeed(disaster, syntheticResoRecord(9, { ...at, ListPrice: 900, ModificationTimestamp: '2026-11-20T10:00:00Z' }), new Date(NOW.getTime() + DAY));
    expect(late.outcome).toBe('rejected');
    await addRentData(disaster);

    // The late record is not the source's later word, so it does not stand in the way. It waits for a person too.
    const view = (await asReviewer(disaster, (s) => getRecord(s, newest.rawRecordId)))!;
    expect(view.later).toBeNull();
    expect(view.sameRef).toMatchObject([{ id: late.rawRecordId, later: true, outOfOrder: true }]);
    expect((await asReviewer(disaster, (s) => listOpenRecords(s))).records.map((r) => r.id)).toEqual([newest.rawRecordId, late.rawRecordId]);
    const result = await asReviewer(disaster, (s) => retryRecord(s, newest.rawRecordId));
    expect(result.outcome).toBe('accepted');
    expect((await unitRow(result.unitId!)).monthly_rent_cents).toBe(162_500);
    // Once the newest record has been run, the late one can only be closed.
    await expect(asReviewer(disaster, (s) => applyLateRecord(s, late.rawRecordId, 'Too late.'))).rejects.toThrow(/sent this record again since/);
    await asReviewer(disaster, (s) => closeRecord(s, late.rawRecordId, 'The newer record was applied.'));
  });

  it('does not confuse two sources that happen to use the same identifier', async () => {
    const disaster = await newDisaster(false);
    const landlord = await ingestLandlord(disaster, submission('SYN-7'));
    await ingestFeed(disaster, syntheticResoRecord(7, { Latitude: 35, Longitude: -90 }));
    expect((await asReviewer(disaster, (s) => getRecord(s, landlord.rawRecordId)))!.later).toBeNull();
  });

  it('cannot run a record whose contents were removed, or one that still cannot be read', async () => {
    const disaster = await newDisaster(false);
    const feed = await ingestFeed(disaster, syntheticResoRecord(1, { Latitude: 35, Longitude: -90 }));
    expect(feed.outcome).toBe('rejected');
    expect(await purgeExpiredRawRecords(pool, new Date(NOW.getTime() + 31 * DAY))).toBeGreaterThanOrEqual(1);
    const view = await asReviewer(disaster, (s) => getRecord(s, feed.rawRecordId));
    expect(view).toMatchObject({ purged: true, payload: null });
    await expect(asReviewer(disaster, (s) => retryRecord(s, feed.rawRecordId))).rejects.toThrow(/retention period/);

    const unreadable = await ingestLandlord(disaster, { nonsense: true });
    await expect(asReviewer(disaster, (s) => retryRecord(s, unreadable.rawRecordId))).rejects.toThrow(/still cannot be read/);
    expect(await count('raw_records WHERE disaster_id = $1', [disaster])).toBe(2);
  });
});

/** Stand-ins for the street data. The real one is exercised in geocoder.test.ts. */
const NO_MATCH: GeocodeResult = { ok: false, reason: 'No street match was found for this address.' };
const FACTS: PlaceFacts = {
  state: 'TN', county: 'Synthetic County', streetDataLoaded: true, streetsNearby: [{ name: 'Oak St', meters: 14 }],
  typedStreetName: 'Oak', typedStreet: { name: 'Oak St', meters: 14 }, data: 'Synthetic street data',
};
function tools(geocode: GeocodeResult = NO_MATCH, facts: Partial<PlaceFacts> = {}): PlacementTools & { asked: { lat: number; lon: number }[] } {
  const asked: { lat: number; lon: number }[] = [];
  const geocoder: Geocoder = { geocode: async () => geocode };
  const places: PlaceLookup = { whatIsAt: async (location) => { asked.push(location); return { ...FACTS, ...facts }; } };
  return { geocoder, places, asked };
}
/** A landlord submission with an address and no map location, rejected because nothing could place it. */
async function unplaced(disasterId: string, id: string, at = NOW) {
  const { location: _none, ...payload } = submission(id);
  const record = await as('intake', disasterId, (s) => ingestRecord(s, landlordSource, landlordEntryAdapter, payload, at, { geocoder: tools().geocoder, enteredBy: OWNER }));
  expect(record).toMatchObject({ outcome: 'rejected', unitId: null });
  expect(record.detail).toMatch(/could not be placed on the map/);
  return record;
}
const HERE = { lat: '35.0123', lon: '-90.0456', note: 'County assessor parcel map, parcel 12-345.' };

describe('placing a rejected record on the map by hand', () => {
  it('shows what is at the point first, and changes nothing', async () => {
    const disaster = await newDisaster();
    const record = await unplaced(disaster, 'm1');
    const t = tools();
    const check = await asReviewer(disaster, (s) => checkPlacement(s, record.rawRecordId, HERE, t));
    expect(check).toMatchObject({
      addressText: 'm1 Oak Street, Exampleville, TN 38000', location: { lat: 35.0123, lon: -90.0456 }, note: HERE.note,
      geocoderRefusal: NO_MATCH.reason, zone: 'declared_area', facts: FACTS,
    });
    expect(t.asked).toEqual([{ lat: 35.0123, lon: -90.0456 }]);
    expect(await count('raw_records WHERE disaster_id = $1', [disaster])).toBe(1);
    expect(await count('units WHERE disaster_id = $1', [disaster])).toBe(0);
    expect(await count('review_decisions WHERE disaster_id = $1', [disaster])).toBe(0);
  });

  it('says where the point lies against the areas of the disaster', async () => {
    const disaster = await newDisaster();
    const record = await unplaced(disaster, 'm2');
    const zone = async (lat: string, lon: string) => (await asReviewer(disaster, (s) => checkPlacement(s, record.rawRecordId, { ...HERE, lat, lon }, tools()))).zone;
    expect(await zone('35.0000', '-90.0000')).toBe('declared_area');
    expect(await zone('35.2500', '-90.0000')).toBe('commute_perimeter');
    expect(await zone('35.5000', '-90.0000')).toBe('outside');
  });

  it('registers the unit at the point, marked as placed by a person, and keeps what was shown', async () => {
    const disaster = await newDisaster();
    const received = new Date(NOW.getTime() - 2 * DAY);
    const record = await unplaced(disaster, 'm3', received);
    const result = await asReviewer(disaster, (s) => placeRecord(s, record.rawRecordId, HERE, tools()));

    expect(result.outcome).toBe('accepted');
    expect(result.detail).toContain('Placed on the map by hand at 35.0123, -90.0456 by reviewer.');
    const unit = await unitRow(result.unitId!);
    expect(unit).toMatchObject({
      status: 'available', location_source: 'reviewer_placed', geocode_rating: null, geocode_matched_address: null, geocode_data: null,
      geocode_policy: null, fmr_cents: 110_000,
    });
    expect(unit.last_confirmed_at).toEqual(received);
    const at = (await pool.query('SELECT ST_Y(location) AS lat, ST_X(location) AS lon FROM units WHERE id = $1', [result.unitId])).rows[0];
    expect(at).toEqual({ lat: 35.0123, lon: -90.0456 });
    expect((await asReviewer(disaster, (s) => getUnit(s, result.unitId!)))!.locationSource).toBe('reviewer_placed');

    // The record that went through is the one the source sent, to the byte. The location is not written into it.
    const texts = await pool.query('SELECT payload_text, payload_sha256 FROM raw_records WHERE id = ANY($1)', [[record.rawRecordId, result.rawRecordId]]);
    expect(texts.rows[1]).toEqual(texts.rows[0]);
    expect(texts.rows[0].payload_text).not.toContain('35.0123');

    const view = await asReviewer(disaster, (s) => getRecord(s, record.rawRecordId));
    expect(view!.decision).toMatchObject({
      decision: 'placed', resultRawRecordId: result.rawRecordId, note: HERE.note, actor: 'reviewer', placed: { lat: 35.0123, lon: -90.0456 },
    });
    const evidence = { address: 'm3 Oak Street, Exampleville, TN 38000', geocoderRefusal: NO_MATCH.reason, zone: 'declared_area', ...FACTS };
    const stored = (await pool.query('SELECT placed_evidence FROM review_decisions WHERE raw_record_id = $1', [record.rawRecordId])).rows[0];
    expect(stored.placed_evidence).toEqual(evidence);
    expect(await auditRows('review.record_placed', record.rawRecordId)).toEqual([{
      actor: 'reviewer',
      detail: { resultRawRecordId: result.rawRecordId, outcome: 'accepted', unitId: result.unitId, location: { lat: 35.0123, lon: -90.0456 }, note: HERE.note, evidence },
    }]);
    expect((await asReviewer(disaster, (s) => listOpenRecords(s))).total).toBe(0);
  });

  it('still answers to the rest of intake, and a second rejection goes back on the queue', async () => {
    const disaster = await newDisaster();
    const record = await unplaced(disaster, 'm4');
    // Inside the state as far as the street data says, but no rent area covers the point.
    const result = await asReviewer(disaster, (s) => placeRecord(s, record.rawRecordId, { ...HERE, lat: '35.5000' }, tools()));
    expect(result).toMatchObject({ outcome: 'rejected', unitId: null });
    expect(await count('units WHERE disaster_id = $1', [disaster])).toBe(0);
    expect((await asReviewer(disaster, (s) => getRecord(s, record.rawRecordId)))!.decision).toMatchObject({ decision: 'placed' });
    const open = await asReviewer(disaster, (s) => listOpenRecords(s));
    expect(open.records.map((r) => r.id)).toEqual([result.rawRecordId]);
    // The new record can be placed again, at a better point.
    const second = await asReviewer(disaster, (s) => placeRecord(s, result.rawRecordId, HERE, tools()));
    expect(second.outcome).toBe('accepted');
  });

  it('needs precise coordinates and a note saying where they came from', async () => {
    const disaster = await newDisaster();
    const record = await unplaced(disaster, 'm5');
    const place = (input: Partial<typeof HERE>) => asReviewer(disaster, (s) => placeRecord(s, record.rawRecordId, { ...HERE, ...input }, tools()));
    await expect(place({ note: '  ' })).rejects.toThrow(/reason is required/);
    await expect(place({ lat: '35.01' })).rejects.toThrow(/at least 4 decimal places/);
    await expect(place({ lon: '90 W' })).rejects.toThrow(/decimal degrees/);
    await expect(place({ lat: '95.0000' })).rejects.toThrow(/between -90 and 90/);
    expect(await count('raw_records WHERE disaster_id = $1', [disaster])).toBe(1);
    expect(await count('review_decisions WHERE disaster_id = $1', [disaster])).toBe(0);
  });

  it('refuses a point in another state, or in none', async () => {
    const disaster = await newDisaster();
    const record = await unplaced(disaster, 'm6');
    const place = (facts: Partial<PlaceFacts>) => asReviewer(disaster, (s) => placeRecord(s, record.rawRecordId, HERE, tools(NO_MATCH, facts)));
    await expect(place({ state: 'MS', county: 'DeSoto County' })).rejects.toThrow(/That point is in MS \(DeSoto County\), and the address is in TN/);
    await expect(place({ state: null, county: null })).rejects.toThrow(/not in any state/);
    expect(await count('raw_records WHERE disaster_id = $1', [disaster])).toBe(1);
  });

  it('is refused when the street data can now place the address', async () => {
    const disaster = await newDisaster();
    const record = await unplaced(disaster, 'm7');
    const found: GeocodeResult = {
      ok: true, location: { lat: 35.01, lon: -90.01 }, rating: 0, matchedAddress: 'm7 Oak St, Exampleville, TN 38000', data: 'Synthetic street data',
      policy: DEFAULT_GEOCODE_POLICY, directionLeftOff: false,
    };
    const t = tools(found);
    await expect(asReviewer(disaster, (s) => placeRecord(s, record.rawRecordId, HERE, t))).rejects.toThrow(/can now place this address.*Run the record again/);
    expect(t.asked).toEqual([]);
    const again = await asReviewer(disaster, (s) => retryRecord(s, record.rawRecordId, { geocoder: t.geocoder }));
    expect(again.outcome).toBe('accepted');
    expect((await unitRow(again.unitId!)).location_source).toBe('geocoded');
  });

  it('places a record whose own location is in doubt, and keeps both points', async () => {
    const disaster = await newDisaster();
    // The record says 35, -90. The street data puts the address about 2.2 km north of that.
    const far: GeocodeResult = {
      ok: true, location: { lat: 35.02, lon: -90 }, rating: 0, matchedAddress: 'd1 Oak St, Exampleville, TN 38000', data: 'Synthetic street data',
      policy: DEFAULT_GEOCODE_POLICY, directionLeftOff: false,
    };
    const t = tools(far);
    const record = await as('intake', disaster, (s) => ingestRecord(s, landlordSource, landlordEntryAdapter, submission('d1'), NOW, { ...t, enteredBy: OWNER }));
    expect(record).toMatchObject({ outcome: 'rejected', unitId: null });
    expect(record.detail).toMatch(/^The map location sent with the record is in doubt: it is 2224 m from where the street data places the address/);
    // Running it again changes nothing while the two still disagree.
    const again = await asReviewer(disaster, (s) => retryRecord(s, record.rawRecordId, t));
    expect(again).toMatchObject({ outcome: 'rejected', unitId: null });

    const check = await asReviewer(disaster, (s) => checkPlacement(s, again.rawRecordId, HERE, t));
    expect(check).toMatchObject({
      location: { lat: 35.0123, lon: -90.0456 }, geocoderRefusal: null, facts: FACTS,
      supplied: { location: { lat: 35, lon: -90 }, check: { result: 'doubt', basis: 'address', metersFromAddress: 2224, addressLocation: { lat: 35.02, lon: -90 } } },
    });
    expect(await count('units WHERE disaster_id = $1', [disaster])).toBe(0);

    const result = await asReviewer(disaster, (s) => placeRecord(s, again.rawRecordId, HERE, t));
    expect(result.outcome).toBe('accepted');
    expect(result.detail).toContain('Placed on the map by hand at 35.0123, -90.0456 by reviewer. The location sent with the record was in doubt and was not used.');
    expect(await unitRow(result.unitId!)).toMatchObject({ location_source: 'reviewer_placed', location_check: null, geocode_rating: null });
    const at = (await pool.query('SELECT ST_Y(location) AS lat, ST_X(location) AS lon FROM units WHERE id = $1', [result.unitId])).rows[0];
    expect(at).toEqual({ lat: 35.0123, lon: -90.0456 });
    const kept = (await pool.query('SELECT placed_lat, placed_lon, placed_evidence FROM review_decisions WHERE raw_record_id = $1', [again.rawRecordId])).rows[0];
    expect(kept).toMatchObject({
      placed_lat: 35.0123, placed_lon: -90.0456,
      placed_evidence: { geocoderRefusal: null, suppliedLocation: { lat: 35, lon: -90 }, suppliedCheck: { result: 'doubt', metersFromAddress: 2224, addressLocation: { lat: 35.02, lon: -90 } } },
    });
  });

  it('does not place by hand a record whose own location the street data no longer doubts', async () => {
    const disaster = await newDisaster();
    const elsewhere = tools(NO_MATCH, { state: 'MS', county: 'DeSoto County' });
    const record = await as('intake', disaster, (s) => ingestRecord(s, landlordSource, landlordEntryAdapter, submission('d2'), NOW, { ...elsewhere, enteredBy: OWNER }));
    expect(record.detail).toMatch(/in doubt: it is in MS \(DeSoto County\), and the address is in TN/);
    // The street data has since been corrected: the point is in the right state, on the street the address names.
    await expect(asReviewer(disaster, (s) => placeRecord(s, record.rawRecordId, HERE, tools()))).rejects.toThrow(/does not put it in doubt now.*Run the record again/);
    const again = await asReviewer(disaster, (s) => retryRecord(s, record.rawRecordId, tools()));
    expect(again.outcome).toBe('accepted');
    expect(await unitRow(again.unitId!)).toMatchObject({ location_source: 'source_supplied', location_check: { result: 'agrees', basis: 'street' } });
  });

  it('is only for a listing that has no location and no unit', async () => {
    const disaster = await newDisaster(false);
    const located = await ingestLandlord(disaster, submission('m8'));
    await expect(asReviewer(disaster, (s) => placeRecord(s, located.rawRecordId, HERE, tools()))).rejects.toThrow(/its own map location/);
    const unreadable = await ingestLandlord(disaster, { nonsense: true });
    await expect(asReviewer(disaster, (s) => placeRecord(s, unreadable.rawRecordId, HERE, tools()))).rejects.toThrow(/still cannot be read/);

    // A change, sent without a location, to a unit that is held: the unit keeps the location it has.
    await addRentData(disaster);
    const first = await ingestLandlord(disaster, submission('m9'));
    await setAside(pool, disaster, first.unitId!);
    const { location: _none, ...change } = submission('m9', { monthlyRentDollars: 1000 });
    const refused = await ingestLandlord(disaster, change);
    expect(refused).toMatchObject({ outcome: 'rejected', unitId: first.unitId });
    await expect(asReviewer(disaster, (s) => placeRecord(s, refused.rawRecordId, HERE, tools()))).rejects.toThrow(/already registered for this record/);
    expect((await unitRow(first.unitId!)).location_source).toBe('source_supplied');
  });

  it('happens once, and never to a record the source has sent again since', async () => {
    const disaster = await newDisaster();
    const record = await unplaced(disaster, 'm10');
    await asReviewer(disaster, (s) => placeRecord(s, record.rawRecordId, HERE, tools()));
    await expect(asReviewer(disaster, (s) => placeRecord(s, record.rawRecordId, HERE, tools()))).rejects.toThrow(/already decided|newest record/);
    await expect(asReviewer(disaster, (s) => closeRecord(s, record.rawRecordId, 'No.'))).rejects.toThrow(/already decided/);
    expect(await count('units WHERE disaster_id = $1', [disaster])).toBe(1);

    const old = await unplaced(disaster, 'm11');
    const newer = await ingestLandlord(disaster, submission('m11'));
    expect(newer.outcome).toBe('accepted');
    await expect(asReviewer(disaster, (s) => placeRecord(s, old.rawRecordId, HERE, tools()))).rejects.toThrow(/newest record/);
    await expect(asReviewer(disaster, (s) => checkPlacement(s, old.rawRecordId, HERE, tools()))).rejects.toThrow(/newest record/);
  });

  it('registers one unit when two reviewers place the same record at the same moment', async () => {
    const disaster = await newDisaster();
    const record = await unplaced(disaster, 'm12');
    const results = await Promise.allSettled([
      as('reviewer one', disaster, (s) => placeRecord(s, record.rawRecordId, HERE, tools())),
      as('reviewer two', disaster, (s) => placeRecord(s, record.rawRecordId, { ...HERE, lat: '35.0200' }, tools())),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect((results.find((r) => r.status === 'rejected') as PromiseRejectedResult).reason).toBeInstanceOf(ReviewRefused);
    expect(await count('units WHERE disaster_id = $1', [disaster])).toBe(1);
    expect(await count('review_decisions WHERE raw_record_id = $1', [record.rawRecordId])).toBe(1);
    expect(await count('raw_records WHERE disaster_id = $1', [disaster])).toBe(2);
  });

  it('is not something intake does for anyone else', async () => {
    const disaster = await newDisaster();
    const placement = { location: { lat: 35.0123, lon: -90.0456 } };
    // A record with its own location that nothing has put in doubt has no use for a hand-given point.
    await expect(as('intake', disaster, (s) => ingestRecord(s, landlordSource, landlordEntryAdapter, submission('m13'), NOW, { placement, enteredBy: OWNER }))).rejects.toThrow(/own location is not in doubt/);
    expect(await count('raw_records WHERE disaster_id = $1', [disaster])).toBe(0);
  });
});

/** A registered unit, since withdrawn on the landlord's word. */
async function withdrawnUnit(disasterId: string, id: string): Promise<string> {
  const first = await ingestLandlord(disasterId, submission(id));
  await as('landlord', disasterId, (s) => changeUnitStatus(s, first.unitId!, 'withdrawn', 'landlord reported the unit is no longer vacant'));
  return first.unitId!;
}
const statusEvents = async (unitId: string) =>
  (await pool.query('SELECT from_status, to_status, reason, actor FROM unit_status_events WHERE unit_id = $1 ORDER BY id', [unitId])).rows;

describe('relisting a withdrawn unit', () => {
  it('tells the reviewer how the unit stands and why it was withdrawn', async () => {
    const disaster = await newDisaster();
    const unitId = await withdrawnUnit(disaster, 'w1');
    const again = await ingestLandlord(disaster, submission('w1'));
    expect(again).toMatchObject({ outcome: 'rejected', unitId });
    const other = await ingestLandlord(disaster, submission('w1b', { address: submission('w1')['address'] }));
    expect(other).toMatchObject({ outcome: 'rejected', unitId });

    const view = await asReviewer(disaster, (s) => getRecord(s, again.rawRecordId));
    expect(view!.unit).toMatchObject({
      status: 'withdrawn', bedrooms: 2, monthlyRentCents: 110_000, suppliedByThisRecord: true,
      lastStatusChange: { from: 'available', to: 'withdrawn', reason: 'landlord reported the unit is no longer vacant', actor: 'landlord' },
    });
    expect((await asReviewer(disaster, (s) => getRecord(s, other.rawRecordId)))!.unit!.suppliedByThisRecord).toBe(false);
    expect((await asReviewer(disaster, (s) => getUnit(s, unitId)))!.statusChanges.map((c) => c.to)).toEqual(['available', 'withdrawn']);
  });

  it('makes the unit available with the reason, runs the record, and keeps the decision', async () => {
    const disaster = await newDisaster();
    const unitId = await withdrawnUnit(disaster, 'w2');
    const again = await ingestLandlord(disaster, submission('w2'), new Date(NOW.getTime() + DAY));

    const result = await asReviewer(disaster, (s) => relistRecord(s, again.rawRecordId, '  Landlord confirmed by phone.  '));
    expect(result).toMatchObject({ outcome: 'duplicate', unitId });
    expect(result.rawRecordId).not.toBe(again.rawRecordId);
    const unit = await unitRow(unitId);
    expect(unit.status).toBe('available');
    // The record carried the landlord's own word that the unit is vacant.
    expect(unit.last_confirmed_at).toEqual(new Date(NOW.getTime() + DAY));
    expect((await statusEvents(unitId)).at(-1)).toEqual({
      from_status: 'withdrawn', to_status: 'available', reason: 'relisted in review: Landlord confirmed by phone.', actor: 'reviewer',
    });

    const view = await asReviewer(disaster, (s) => getRecord(s, again.rawRecordId));
    expect(view!.decision).toMatchObject({
      decision: 'relisted', resultRawRecordId: result.rawRecordId, unitId, note: 'Landlord confirmed by phone.', actor: 'reviewer',
    });
    expect((await asReviewer(disaster, (s) => getUnit(s, unitId)))!.decisions.map((d) => d.decision)).toEqual(['relisted']);
    expect((await asReviewer(disaster, (s) => listOpenRecords(s))).total).toBe(0);
    expect(await auditRows('review.unit_relisted', again.rawRecordId)).toEqual([
      { actor: 'reviewer', detail: { unitId, resultRawRecordId: result.rawRecordId, outcome: 'duplicate', note: 'Landlord confirmed by phone.' } },
    ]);
  });

  it('applies what the record changes when it comes from the source that registered the unit', async () => {
    const disaster = await newDisaster();
    const unitId = await withdrawnUnit(disaster, 'w3');
    const cheaper = await ingestLandlord(disaster, submission('w3', { monthlyRentDollars: 1000 }));
    expect(cheaper.detail).toMatch(/withdrawn and the re-sent record changes it/);

    const result = await asReviewer(disaster, (s) => relistRecord(s, cheaper.rawRecordId, 'Landlord relisted at a lower rent.'));
    expect(result).toMatchObject({ outcome: 'updated', unitId });
    expect(await unitRow(unitId)).toMatchObject({ status: 'available', monthly_rent_cents: 100_000 });
  });

  it('joins a record from another identifier, and works the unit out from both', async () => {
    const disaster = await newDisaster();
    const unitId = await withdrawnUnit(disaster, 'w4');
    const other = await ingestLandlord(disaster, submission('w4b', { address: submission('w4')['address'], monthlyRentDollars: 900 }), new Date(NOW.getTime() + DAY));
    expect(other.detail).toMatch(/is withdrawn\. It may be on offer again/);

    const result = await asReviewer(disaster, (s) => relistRecord(s, other.rawRecordId, 'Property manager confirmed by email.'));
    // Both are the owner's or manager's own entry, so the one said later sets the rent.
    expect(result).toMatchObject({ outcome: 'updated', unitId });
    expect(await unitRow(unitId)).toMatchObject({ status: 'available', monthly_rent_cents: 90_000, address_text: 'w4 Oak Street, Exampleville, TN 38000' });
    expect(await count('unit_sources WHERE unit_id = $1 AND source_ref = $2', [unitId, 'w4b'])).toBe(1);
    const view = (await asReviewer(disaster, (s) => getUnit(s, unitId)))!;
    expect(view.links.map((l) => [l.sourceRef, l.registered, l.offered])).toEqual([['w4', true, true], ['w4b', false, true]]);
    expect(view.origins['monthlyRentCents']).toMatchObject({ sourceName: 'landlord-entry', sourceRef: 'w4b', rawRecordId: result.rawRecordId });
    expect(view.origins['addressText']).toMatchObject({ sourceRef: 'w4' });
  });

  it('leaves out a source that said the unit was gone when the unit comes back on another source\'s word', async () => {
    const disaster = await newDisaster();
    const feed = syntheticResoRecord(1, { ListingKey: 'W4F', StreetNumber: '44', StreetName: 'Oak', StreetSuffix: 'St', Latitude: 35, Longitude: -90, BedroomsTotal: 2 });
    const unitId = (await ingestFeed(disaster, feed)).unitId!;
    const before = await unitRow(unitId);
    expect(await ingestFeed(disaster, { ...feed, StandardStatus: 'Closed' }, new Date(NOW.getTime() + DAY))).toMatchObject({ outcome: 'paused', unitId });
    await as('setup', disaster, (s) => changeUnitStatus(s, unitId, 'withdrawn', 'test setup'));
    const owner = await ingestLandlord(
      disaster, submission('w4f', { address: { line1: '44 Oak St', city: before.city, state: before.state, postalCode: before.postal_code } }),
      new Date(NOW.getTime() + 2 * DAY));
    expect(owner).toMatchObject({ outcome: 'rejected', unitId });

    const result = await asReviewer(disaster, (s) => relistRecord(s, owner.rawRecordId, 'Owner confirmed by phone.'));
    expect(result).toMatchObject({ outcome: 'updated', unitId });
    const unit = await unitRow(unitId);
    // The owner's terms, at the address and the place the unit was registered with.
    expect(unit).toMatchObject({ status: 'available', monthly_rent_cents: 110_000, address_text: before.address_text });
    const view = (await asReviewer(disaster, (s) => getUnit(s, unitId)))!;
    expect(view.links.map((l) => [l.sourceRef, l.registered, l.offered])).toEqual([['W4F', true, false], ['w4f', false, true]]);
    expect(view.links[0]!.lastSaidGoneAt).toEqual(new Date(NOW.getTime() + DAY));
    for (const field of ['monthlyRentCents', 'bedrooms', 'petsAllowed', 'propertyUse']) expect(view.origins[field]).toMatchObject({ sourceRef: 'w4f' });
    expect(view.origins['addressText']).toMatchObject({ sourceName: 'synthetic-reso-feed', sourceRef: 'W4F' });
  });

  it('changes nothing at all when intake would still reject the record', async () => {
    const disaster = await newDisaster();
    const unitId = await withdrawnUnit(disaster, 'w5');
    const moved = await ingestLandlord(disaster, submission('w5', { address: { line1: '9 Elm Street', city: 'Exampleville', state: 'TN', postalCode: '38000' } }));
    expect(moved).toMatchObject({ outcome: 'rejected', unitId });
    const records = await count('raw_records WHERE disaster_id = $1', [disaster]);

    // Refused, and the same transaction carries on with the unit still withdrawn.
    await asReviewer(disaster, async (s) => {
      await expect(relistRecord(s, moved.rawRecordId, 'Landlord by phone.')).rejects.toThrow(/Nothing was changed.*different address/);
      expect((await s.client.query('SELECT status FROM units WHERE id = $1', [unitId])).rows[0].status).toBe('withdrawn');
      await closeRecord(s, moved.rawRecordId, 'A different address. Asked the landlord to submit it as a new unit.');
    });
    expect((await unitRow(unitId)).status).toBe('withdrawn');
    expect((await statusEvents(unitId)).map((e) => e.to_status)).toEqual(['available', 'withdrawn']);
    expect(await count('raw_records WHERE disaster_id = $1', [disaster])).toBe(records);
    expect(await count("review_decisions WHERE disaster_id = $1 AND decision = 'relisted'", [disaster])).toBe(0);
    expect(await count("audit_log WHERE disaster_id = $1 AND action = 'review.unit_relisted'", [disaster])).toBe(0);
    expect((await asReviewer(disaster, (s) => getRecord(s, moved.rawRecordId)))!.decision!.decision).toBe('closed');
  });

  it('needs a reason, a rejected record, and a unit that is withdrawn', async () => {
    const disaster = await newDisaster();
    const unitId = await withdrawnUnit(disaster, 'w6');
    const again = await ingestLandlord(disaster, submission('w6'));
    const relist = (id: string, note = 'Landlord by phone.') => asReviewer(disaster, (s) => relistRecord(s, id, note));
    await expect(relist(again.rawRecordId, '   ')).rejects.toThrow('A reason is required.');
    await expect(relist(again.rawRecordId, 'x'.repeat(2001))).rejects.toThrow(/too long/);

    const noUnit = await ingestLandlord(disaster, { submissionId: 'w6-unreadable' });
    await expect(relist(noUnit.rawRecordId)).rejects.toThrow('The record does not concern a registered unit.');
    const accepted = await ingestLandlord(disaster, submission('w6c'));
    await expect(relist(accepted.rawRecordId)).rejects.toThrow(/was accepted, not rejected/);

    const held = await ingestLandlord(disaster, submission('w6d'));
    await setAside(pool, disaster, held.unitId!);
    const change = await ingestLandlord(disaster, submission('w6d', { monthlyRentDollars: 1000 }));
    await expect(relist(change.rawRecordId)).rejects.toThrow('The unit is held, not withdrawn.');
    await expect(relist(again.rawRecordId).then(() => relist(again.rawRecordId))).rejects.toThrow(/already decided by reviewer/);
    expect((await unitRow(unitId)).status).toBe('available');
    expect((await unitRow(held.unitId!)).status).toBe('held');
  });

  it('never relists on a record the source has sent again since', async () => {
    const disaster = await newDisaster();
    const unitId = await withdrawnUnit(disaster, 'w7');
    const old = await ingestLandlord(disaster, submission('w7'));
    await ingestLandlord(disaster, submission('w7', { monthlyRentDollars: 1000 }));
    await expect(asReviewer(disaster, (s) => relistRecord(s, old.rawRecordId, 'Landlord by phone.'))).rejects.toThrow(/sent this record again since/);
    expect((await unitRow(unitId)).status).toBe('withdrawn');
  });

  it('relists once when two reviewers decide two records for the same unit at the same moment', async () => {
    const disaster = await newDisaster();
    const unitId = await withdrawnUnit(disaster, 'w8');
    const again = await ingestLandlord(disaster, submission('w8'));
    const other = await ingestLandlord(disaster, submission('w8b', { address: submission('w8')['address'] }));

    const results = await Promise.allSettled([
      as('reviewer one', disaster, (s) => relistRecord(s, again.rawRecordId, 'Landlord by phone.')),
      as('reviewer two', disaster, (s) => relistRecord(s, other.rawRecordId, 'Property manager by email.')),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    const refused = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect(refused.reason).toBeInstanceOf(ReviewRefused);
    expect(refused.reason.message).toBe('The unit is available now, not withdrawn. Run the record again instead.');
    expect((await statusEvents(unitId)).map((e) => e.to_status)).toEqual(['available', 'withdrawn', 'available']);
    expect(await count("review_decisions WHERE disaster_id = $1 AND decision = 'relisted'", [disaster])).toBe(1);
    // The other record is still open. Run again, the unit's own record settles
    // itself. The one under another identifier asks whether it is a second
    // unit, now that the first is back on offer, and "same unit" settles it.
    const open = (await asReviewer(disaster, (s) => listOpenRecords(s))).records;
    expect(open).toHaveLength(1);
    const rerun = await asReviewer(disaster, (s) => retryRecord(s, open[0]!.id));
    if (open[0]!.id === again.rawRecordId) {
      expect(rerun.outcome).toBe('duplicate');
    } else {
      expect(rerun).toMatchObject({ outcome: 'rejected', unitId });
      expect(rerun.detail).toContain('which this source still shows on offer under another identifier');
      expect((await asReviewer(disaster, (s) => sameUnitRecord(s, rerun.rawRecordId, unitId, 'One house; the landlord entered it twice.'))).outcome).toBe('duplicate');
    }
  });

  it('refuses the second of two reviewers relisting on the same record', async () => {
    const disaster = await newDisaster();
    const unitId = await withdrawnUnit(disaster, 'w9');
    const again = await ingestLandlord(disaster, submission('w9'));
    const results = await Promise.allSettled([
      as('reviewer one', disaster, (s) => relistRecord(s, again.rawRecordId, 'Landlord by phone.')),
      as('reviewer two', disaster, (s) => relistRecord(s, again.rawRecordId, 'Landlord by phone.')),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect((results.find((r) => r.status === 'rejected') as PromiseRejectedResult).reason).toBeInstanceOf(ReviewRefused);
    expect((await statusEvents(unitId)).map((e) => e.to_status)).toEqual(['available', 'withdrawn', 'available']);
    expect(await count('review_decisions WHERE disaster_id = $1', [disaster])).toBe(1);
  });
});

const elm = (number: number, unit?: string) => ({ line1: `${number} Elm Avenue`, ...(unit ? { unit } : {}), city: 'Exampleville', state: 'TN', postalCode: '38000' });
/** A feed record for a made-up number on Elm Avenue: 2 bedrooms at $1,425, at the same point as submission(). */
const elmFeed = (key: string, number: number, overrides: Record<string, unknown> = {}) =>
  syntheticResoRecord(1, { ListingKey: key, StreetNumber: String(number), StreetName: 'Elm', StreetSuffix: 'Ave', Latitude: 35, Longitude: -90, ...overrides });
const linkOf = async (unitId: string, sourceRef: string) =>
  (await pool.query('SELECT * FROM unit_sources WHERE unit_id = $1 AND source_ref = $2', [unitId, sourceRef])).rows[0];
const NOBODY = '99999999-9999-4999-8999-999999999999';

describe('saying a rejected record is a unit already held', () => {
  it('shows the reviewer each unit the record may be, what was compared and what joining would change', async () => {
    const disaster = await newDisaster();
    const first = await ingestLandlord(disaster, submission('c1', { address: elm(100, 'Apt 2') }));
    const far = await ingestFeed(disaster, elmFeed('C-1', 100, { UnitNumber: '2', Latitude: 35.004 }));
    expect(far).toMatchObject({ outcome: 'rejected', unitId: first.unitId });

    const view = (await asReviewer(disaster, (s) => getRecord(s, far.rawRecordId)))!;
    expect(view.candidates).toHaveLength(1);
    const c = view.candidates[0]!;
    expect(c).toMatchObject({ unitId: first.unitId, status: 'available', level: 'unit', sameSource: false, blocking: true, joinBlocked: null });
    expect(c.distanceMeters).toBeGreaterThan(400);
    expect(c.checks.failures).toEqual([`the map locations are ${c.distanceMeters} m apart`]);
    expect(c.checks.rent).toEqual({ unitCents: 110_000, recordCents: 142_500, apart: true });
    // The owner's own entry outranks the feed for everything both state, so joining changes nothing the owner said.
    expect(c.changes.join('; ')).not.toMatch(/rent|bedroom/);
    // Looking changed nothing.
    expect(await count('unit_sources WHERE unit_id = $1', [first.unitId])).toBe(1);
    expect(await count('raw_records WHERE disaster_id = $1', [disaster])).toBe(2);
  });

  it('shows no units for a record that was accepted, decided, or rejected for something else', async () => {
    const disaster = await newDisaster();
    const first = await ingestLandlord(disaster, submission('c2', { address: elm(110, 'Apt 2') }));
    expect((await asReviewer(disaster, (s) => getRecord(s, first.rawRecordId)))!.candidates).toEqual([]);
    const unreadable = await ingestLandlord(disaster, { submissionId: 'c2-bad' });
    expect((await asReviewer(disaster, (s) => getRecord(s, unreadable.rawRecordId)))!.candidates).toEqual([]);
    const far = await ingestFeed(disaster, elmFeed('C-2', 110, { UnitNumber: '2', Latitude: 35.004 }));
    await asReviewer(disaster, (s) => closeRecord(s, far.rawRecordId, 'Closed.'));
    expect((await asReviewer(disaster, (s) => getRecord(s, far.rawRecordId)))!.candidates).toEqual([]);
  });

  it('joins the record to the unit whatever the checks said, and keeps what they said and who decided', async () => {
    const disaster = await newDisaster();
    const first = await ingestLandlord(disaster, submission('c3', { address: elm(120, 'Apt 2') }));
    const far = await ingestFeed(disaster, elmFeed('C-3', 120, { UnitNumber: '2', Latitude: 35.004 }));
    const before = await unitRow(first.unitId!);

    const result = await asReviewer(disaster, (s) => sameUnitRecord(s, far.rawRecordId, first.unitId!, '  County parcel record shows one dwelling.  '));
    expect(result.unitId).toBe(first.unitId);
    expect(['duplicate', 'updated']).toContain(result.outcome);
    expect(result.rawRecordId).not.toBe(far.rawRecordId);
    expect(result.detail).toMatch(new RegExp(`^Joined to unit ${first.unitId}, already supplied by another source: reviewer decided in review that it is the same unit, although the map locations are \\d+ m apart\\.`));

    const link = await linkOf(first.unitId!, 'C-3');
    expect(link.address_key).toBe('120 ELM AVE|2|38000');
    expect(link.linked_on).toMatchObject({ decidedBy: 'reviewer', recordLocation: { lat: 35.004, lon: -90 } });
    expect(link.linked_on.failures).toHaveLength(1);
    expect(link.stated).toMatchObject({ bedrooms: 2, monthlyRentCents: 142_500 });
    // The unit stays where it was, and at what the owner said.
    const after = await unitRow(first.unitId!);
    expect(after.location).toBe(before.location);
    expect(after).toMatchObject({ monthly_rent_cents: 110_000, status: 'available' });

    const view = (await asReviewer(disaster, (s) => getRecord(s, far.rawRecordId)))!;
    expect(view.decision).toMatchObject({
      decision: 'same_unit', unitId: first.unitId, resultRawRecordId: result.rawRecordId, note: 'County parcel record shows one dwelling.', actor: 'reviewer',
    });
    expect(view.candidates).toEqual([]);
    expect((await asReviewer(disaster, (s) => listOpenRecords(s))).total).toBe(0);
    expect((await asReviewer(disaster, (s) => getUnit(s, first.unitId!)))!.decisions.map((d) => d.decision)).toEqual(['same_unit']);
    expect(await auditRows('review.record_same_unit', far.rawRecordId)).toEqual([
      { actor: 'reviewer', detail: { unitId: first.unitId, resultRawRecordId: result.rawRecordId, outcome: result.outcome, note: 'County parcel record shows one dwelling.' } },
    ]);
    const linked = (await auditRows('unit.source_linked', first.unitId!)).at(-1)!;
    expect(linked.detail).toMatchObject({ sourceRef: 'C-3', decidedBy: 'reviewer', failures: link.linked_on.failures });
  });

  it('takes later records from the joined source where that source put the unit, and stops one it has moved', async () => {
    const disaster = await newDisaster();
    const first = await ingestLandlord(disaster, submission('c4', { address: elm(130, 'Apt 2') }));
    const far = await ingestFeed(disaster, elmFeed('C-4', 130, { UnitNumber: '2', Latitude: 35.004 }));
    await asReviewer(disaster, (s) => sameUnitRecord(s, far.rawRecordId, first.unitId!, 'Landlord by phone.'));

    const again = await ingestFeed(disaster, elmFeed('C-4', 130, { UnitNumber: '2', Latitude: 35.004 }), new Date(NOW.getTime() + DAY));
    expect(again).toMatchObject({ outcome: 'duplicate', unitId: first.unitId });
    const moved = await ingestFeed(disaster, elmFeed('C-4', 130, { UnitNumber: '2', Latitude: 35.02 }), new Date(NOW.getTime() + 2 * DAY));
    expect(moved).toMatchObject({ outcome: 'rejected', unitId: first.unitId });
    expect(moved.detail).toMatch(/puts the unit \d+ m from where the same source put it when a reviewer joined it to this unit\./);
  });

  it('joins a record that leaves the unit number off, and from then on knows the unit under that address too', async () => {
    const disaster = await newDisaster();
    const first = await ingestLandlord(disaster, submission('c5', { address: elm(140, 'Apt 4') }));
    const bare = await ingestFeed(disaster, elmFeed('C-5', 140));
    expect(bare).toMatchObject({ outcome: 'rejected', unitId: first.unitId });
    const view = (await asReviewer(disaster, (s) => getRecord(s, bare.rawRecordId)))!;
    expect(view.candidates.map((c) => [c.unitId, c.level, c.checks.failures])).toEqual([[first.unitId, 'building', []]]);

    const result = await asReviewer(disaster, (s) => sameUnitRecord(s, bare.rawRecordId, first.unitId!, 'The building has one rental unit.'));
    expect(result.detail).toContain('reviewer decided in review that it is the same unit.');
    expect((await linkOf(first.unitId!, 'C-5')).address_key).toBe('140 ELM AVE||38000');
    expect((await unitRow(first.unitId!)).address_text).toBe('140 Elm Avenue Apt 4, Exampleville, TN 38000');

    // The feed sends its record again: compared with the address the feed gave, not the unit's.
    expect(await ingestFeed(disaster, elmFeed('C-5', 140), new Date(NOW.getTime() + DAY))).toMatchObject({ outcome: 'duplicate', unitId: first.unitId });
    const renamed = await ingestFeed(disaster, elmFeed('C-5', 140, { UnitNumber: '9' }), new Date(NOW.getTime() + 2 * DAY));
    expect(renamed).toMatchObject({ outcome: 'rejected', unitId: first.unitId });
    expect(renamed.detail).toContain('gives a different address');
    // Another listing key for the bare address finds the unit, and is asked about: the feed still shows C-5 on offer.
    const second = await ingestFeed(disaster, elmFeed('C-5-B', 140));
    expect(second).toMatchObject({ outcome: 'rejected', unitId: first.unitId });
    expect(second.detail).toContain('which this source still shows on offer under another identifier');
    expect(await count('units WHERE disaster_id = $1', [disaster])).toBe(1);
  });

  it('needs a reason, a rejected listing that is not yet joined, and a unit the record could be taken for', async () => {
    const disaster = await newDisaster();
    const first = await ingestLandlord(disaster, submission('c6', { address: elm(150, 'Apt 2') }));
    const elsewhere = await ingestLandlord(disaster, submission('c6-other'));
    const far = await ingestFeed(disaster, elmFeed('C-6', 150, { UnitNumber: '2', Latitude: 35.004 }));
    const rows = () => count('raw_records WHERE disaster_id = $1', [disaster]);
    const before = await rows();
    const same = (recordId: string, unitId: string, note = 'Reason.') => asReviewer(disaster, (s) => sameUnitRecord(s, recordId, unitId, note));

    await expect(same(far.rawRecordId, first.unitId!, '   ')).rejects.toThrow('A reason is required.');
    await expect(same(first.rawRecordId, first.unitId!)).rejects.toThrow(ReviewRefused);
    for (const unitId of [elsewhere.unitId!, NOBODY]) {
      await expect(same(far.rawRecordId, unitId)).rejects.toThrow(`Nothing was changed. The record could not be joined to that unit: Unit ${unitId} is not a unit this record could be taken for.`);
    }
    // A change the unit refused while held is a record that is already joined: it is run again, not joined.
    await setAside(pool, disaster, first.unitId!);
    const change = await ingestLandlord(disaster, submission('c6', { address: elm(150, 'Apt 2'), monthlyRentDollars: 1000 }));
    await expect(same(change.rawRecordId, first.unitId!)).rejects.toThrow('This record is already joined to a unit. Run it again instead.');

    expect(await rows()).toBe(before + 1);
    expect(await count('review_decisions WHERE disaster_id = $1', [disaster])).toBe(0);
    expect(await count('unit_sources WHERE unit_id = $1', [first.unitId])).toBe(1);
  });

  it('changes nothing at all when the unit is held and the record would change it', async () => {
    const disaster = await newDisaster();
    const first = await ingestFeed(disaster, elmFeed('C-7', 160, { UnitNumber: '2' }));
    await setAside(pool, disaster, first.unitId!);
    // The owner's entry outranks the feed, so joining it would change the rent.
    const owner = await ingestLandlord(disaster, submission('c7', { address: elm(160, 'Apt 2'), location: { lat: 35.004, lon: -90 } }));
    expect(owner).toMatchObject({ outcome: 'rejected', unitId: first.unitId });
    const view = (await asReviewer(disaster, (s) => getRecord(s, owner.rawRecordId)))!;
    expect(view.candidates[0]!.joinBlocked).toMatch(/held/);

    const before = await count('raw_records WHERE disaster_id = $1', [disaster]);
    await expect(asReviewer(disaster, (s) => sameUnitRecord(s, owner.rawRecordId, first.unitId!, 'Same unit.'))).rejects.toThrow(/^Nothing was changed\. The record could not be joined to that unit: /);
    expect(await count('raw_records WHERE disaster_id = $1', [disaster])).toBe(before);
    expect(await count('unit_sources WHERE unit_id = $1', [first.unitId])).toBe(1);
    expect(await count('review_decisions WHERE disaster_id = $1', [disaster])).toBe(0);
    expect((await unitRow(first.unitId!)).monthly_rent_cents).toBe(142_500);

    // Once the unit is available again the same answer goes through.
    await releaseHoldOn(pool, disaster, first.unitId!);
    const result = await asReviewer(disaster, (s) => sameUnitRecord(s, owner.rawRecordId, first.unitId!, 'Same unit.'));
    expect(result).toMatchObject({ outcome: 'updated', unitId: first.unitId });
    expect((await unitRow(first.unitId!)).monthly_rent_cents).toBe(110_000);
  });

  it('does not join a withdrawn unit: relisting is the way back, and it joins whatever differs', async () => {
    const disaster = await newDisaster();
    const unitId = await withdrawnUnit(disaster, 'c8');
    // Two entries of one kind: the one stated later decides, so this one is received a day on.
    const other = await ingestLandlord(disaster, submission('c8b', { address: submission('c8')['address'], bedrooms: 3 }), new Date(NOW.getTime() + DAY));
    expect(other).toMatchObject({ outcome: 'rejected', unitId });
    expect(other.detail).toContain("it may not be the same unit: the unit's bedroom count is 2 and the record says 3");
    const view = (await asReviewer(disaster, (s) => getRecord(s, other.rawRecordId)))!;
    expect(view.candidates.map((c) => [c.status, c.joinBlocked])).toEqual([['withdrawn', 'The unit is withdrawn.']]);
    await expect(asReviewer(disaster, (s) => sameUnitRecord(s, other.rawRecordId, unitId, 'Same unit.'))).rejects.toThrow(/is withdrawn\. A record is not joined to a withdrawn unit/);
    expect(await count('unit_sources WHERE unit_id = $1', [unitId])).toBe(1);

    const result = await asReviewer(disaster, (s) => relistRecord(s, other.rawRecordId, 'Owner says it was remodelled to three bedrooms.'));
    expect(result).toMatchObject({ outcome: 'updated', unitId });
    expect((await linkOf(unitId, 'c8b')).linked_on).toMatchObject({ decidedBy: 'reviewer', failures: ["the unit's bedroom count is 2 and the record says 3"] });
    expect(await unitRow(unitId)).toMatchObject({ status: 'available', bedrooms: 3 });
  });

  it('joins once when two reviewers answer at the same moment', async () => {
    const disaster = await newDisaster();
    const first = await ingestLandlord(disaster, submission('c9', { address: elm(170, 'Apt 2') }));
    const far = await ingestFeed(disaster, elmFeed('C-9', 170, { UnitNumber: '2', Latitude: 35.004 }));
    const results = await Promise.allSettled([
      as('reviewer one', disaster, (s) => sameUnitRecord(s, far.rawRecordId, first.unitId!, 'Same.')),
      as('reviewer two', disaster, (s) => sameUnitRecord(s, far.rawRecordId, first.unitId!, 'Same.')),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect((results.find((r) => r.status === 'rejected') as PromiseRejectedResult).reason).toBeInstanceOf(ReviewRefused);
    expect(await count('unit_sources WHERE unit_id = $1', [first.unitId])).toBe(2);
    expect(await count("review_decisions WHERE disaster_id = $1 AND decision = 'same_unit'", [disaster])).toBe(1);
  });
});

describe('a record run again in review, and the account that sent it', () => {
  const accountOf = async (rawRecordId: string) =>
    (await pool.query('SELECT a.issuer, a.subject FROM raw_records r LEFT JOIN entry_accounts a ON a.id = r.entry_account_id WHERE r.id = $1', [rawRecordId])).rows[0];

  it('runs the record as the account that sent it, not as the reviewer', async () => {
    const disaster = await newDisaster(false);
    const record = await ingestLandlord(disaster, submission('k1'), NOW, OTHER_OWNER);
    expect(record.outcome).toBe('rejected');
    await addRentData(disaster);
    const result = await asReviewer(disaster, (s) => retryRecord(s, record.rawRecordId));
    expect(result.outcome).toBe('accepted');
    expect(await accountOf(result.rawRecordId)).toEqual(OTHER_OWNER);
    const link = await linkOf(result.unitId!, 'k1');
    expect(link.entry_account_id).toBe((await pool.query('SELECT entry_account_id FROM raw_records WHERE id = $1', [record.rawRecordId])).rows[0].entry_account_id);
    // So the account that sent it can change the unit afterwards, and no other can.
    expect((await ingestLandlord(disaster, submission('k1', { monthlyRentDollars: 1000 }), new Date(NOW.getTime() + DAY), OTHER_OWNER)).outcome).toBe('updated');
    expect((await ingestLandlord(disaster, submission('k1', { monthlyRentDollars: 400 }), new Date(NOW.getTime() + 2 * DAY))).outcome).toBe('rejected');
  });

  it('an owner withdrawing a unit they offered again as a new submission, relisted by a reviewer and held, withdraws it and ends the hold', async () => {
    const disaster = await newDisaster();
    const first = await ingestLandlord(disaster, submission('h2a'));
    const unitId = first.unitId!;
    expect((await ingestLandlord(disaster, { submissionId: 'h2a', withdraw: true, reason: 'synthetic' }, new Date(NOW.getTime() + DAY))).outcome).toBe('removed');
    const again = await ingestLandlord(disaster, submission('h2b', { address: { line1: 'h2a Oak Street', city: 'Exampleville', state: 'TN', postalCode: '38000' } }), new Date(NOW.getTime() + 2 * DAY));
    expect(again).toMatchObject({ outcome: 'rejected', unitId });
    expect(await asReviewer(disaster, (s) => relistRecord(s, again.rawRecordId, 'Owner offered it again.'))).toMatchObject({ unitId });
    const { placementId } = await setAside(pool, disaster, unitId);

    const withdrawn = await ingestLandlord(disaster, { submissionId: 'h2b', withdraw: true, reason: 'synthetic' }, new Date(NOW.getTime() + 3 * DAY));
    expect(withdrawn).toMatchObject({ outcome: 'removed', unitId });
    expect((await unitRow(unitId)).status).toBe('withdrawn');
    expect((await pool.query('SELECT state FROM placements WHERE id = $1', [placementId])).rows[0].state).toBe('unit_withdrawn');
    // Another account's withdrawal through a joined record still only says "gone".
  });

  it('sends the same home written with and without a street direction to a reviewer, and registers far-apart homes on their own', async () => {
    const disaster = await newDisaster();
    const owner = await ingestLandlord(disaster, submission('dir1', { address: { line1: '21 E Oak Street', city: 'Exampleville', state: 'TN', postalCode: '38000' } }));
    expect(owner.outcome).toBe('accepted');
    const feed = syntheticResoRecord(1, { ListingKey: 'DIR-F1', StreetNumber: '21', StreetName: 'Oak', StreetSuffix: 'St', Latitude: 35, Longitude: -90, BedroomsTotal: 2 });
    const same = await ingestFeed(disaster, feed);
    expect(same).toMatchObject({ outcome: 'rejected', unitId: owner.unitId });
    expect(same.detail).toMatch(/differs from this record's only in its street directions/);
    // The feed sends it again unchanged before anyone has looked: set aside, and the queued copy is still the one to decide.
    expect((await ingestFeed(disaster, feed, new Date(NOW.getTime() + DAY))).outcome).toBe('ignored');
    const view = (await asReviewer(disaster, (s) => getRecord(s, same.rawRecordId)))!;
    expect(view.candidates?.map((c) => [c.unitId, c.level])).toEqual([[owner.unitId, 'direction']]);
    const joined = await asReviewer(disaster, (s) => sameUnitRecord(s, same.rawRecordId, owner.unitId!, 'Same home; the feed leaves the direction off.'));
    expect(joined).toMatchObject({ unitId: owner.unitId });
    // Once joined, the next unchanged copy is simply a duplicate of the unit's link.
    expect((await ingestFeed(disaster, feed, new Date(NOW.getTime() + 2 * DAY))).outcome).toBe('duplicate');

    // "21 W Oak St" 5 km away is another home: it registers on its own.
    const far = syntheticResoRecord(2, { ListingKey: 'DIR-F2', StreetNumber: '21', StreetDirPrefix: 'W', StreetName: 'Oak', StreetSuffix: 'St', Latitude: 35, Longitude: -90.055, BedroomsTotal: 2 });
    const other = await ingestFeed(disaster, far);
    expect(other.outcome).toBe('accepted');
    expect(other.unitId).not.toBe(owner.unitId);
  });

  it('puts a record sent again unchanged, and turned away for the same reason, in front of a reviewer once', async () => {
    const disaster = await newDisaster(false);
    const feed = syntheticResoRecord(1, { ListingKey: 'AGAIN-1', Latitude: 35, Longitude: -90 });
    const first = await ingestFeed(disaster, feed);
    expect(first.outcome).toBe('rejected');
    const second = await ingestFeed(disaster, feed, new Date(NOW.getTime() + DAY));
    expect(second.outcome).toBe('ignored');
    expect(second.detail).toMatch(/^Sent again unchanged, and turned away for the same reason .* which is waiting for a reviewer\. Not sent to review again\./);
    expect((await asReviewer(disaster, (s) => listOpenRecords(s))).total).toBe(1);
    // Closed by a reviewer, it stays closed when sent again unchanged.
    await asReviewer(disaster, (s) => closeRecord(s, first.rawRecordId, 'No rent data for this area.'));
    expect((await ingestFeed(disaster, feed, new Date(NOW.getTime() + 2 * DAY))).detail).toMatch(/a reviewer has already decided/);
    expect((await asReviewer(disaster, (s) => listOpenRecords(s))).total).toBe(0);
    // Anything changed in it, and it is a new question.
    const changed = await ingestFeed(disaster, { ...feed, ListPrice: 999 }, new Date(NOW.getTime() + 3 * DAY));
    expect(changed.outcome).toBe('rejected');
    // A reviewer running a record again is never caught by this: it keeps the time it first arrived.
    expect((await asReviewer(disaster, (s) => retryRecord(s, changed.rawRecordId))).outcome).toBe('rejected');
  });

  it('does not let running a record again get round the account it lacks or the account it is not', async () => {
    const disaster = await newDisaster();
    const mine = await ingestLandlord(disaster, submission('k2'));
    const before = await unitRow(mine.unitId!);
    const unsigned = await ingestLandlord(disaster, submission('k2-unsigned'), NOW, null);
    const theirs = await ingestLandlord(disaster, { submissionId: 'k2', withdraw: true, reason: 'synthetic' }, new Date(NOW.getTime() + DAY), OTHER_OWNER);
    expect([unsigned.outcome, theirs.outcome]).toEqual(['rejected', 'rejected']);

    const again = await asReviewer(disaster, (s) => retryRecord(s, unsigned.rawRecordId));
    expect(again.outcome).toBe('rejected');
    expect(again.detail).toMatch(/does not say which account sent it/);
    expect(await accountOf(again.rawRecordId)).toEqual({ issuer: null, subject: null });
    const withdrawnAgain = await asReviewer(disaster, (s) => retryRecord(s, theirs.rawRecordId));
    expect(withdrawnAgain.outcome).toBe('rejected');
    expect(withdrawnAgain.detail).toMatch(/belongs to another account/);
    expect(await unitRow(mine.unitId!)).toEqual(before);
  });

  it('joins a second account to a unit only when a reviewer says it is the same unit', async () => {
    const disaster = await newDisaster();
    const mine = await ingestLandlord(disaster, submission('k3', { address: elm(300, 'Apt 2') }));
    const theirs = await ingestLandlord(disaster, submission('k3-other', { address: elm(300, 'Apt 2') }), new Date(NOW.getTime() + DAY), OTHER_OWNER);
    expect(theirs).toMatchObject({ outcome: 'rejected', unitId: mine.unitId });
    expect(theirs.detail).toMatch(/which another account entered/);

    // Running it again decides nothing: it is rejected for the same reason.
    const again = await asReviewer(disaster, (s) => retryRecord(s, theirs.rawRecordId));
    expect(again.outcome).toBe('rejected');
    expect(again.detail).toMatch(/which another account entered/);

    const view = (await asReviewer(disaster, (s) => getRecord(s, again.rawRecordId)))!;
    expect(view.candidates.map((c) => c.unitId)).toEqual([mine.unitId]);
    const result = await asReviewer(disaster, (s) => sameUnitRecord(s, again.rawRecordId, mine.unitId!, 'Both accounts are the owner and their manager.'));
    expect(result.unitId).toBe(mine.unitId);
    expect(result.detail).toMatch(/reviewer decided in review that it is the same unit.* Another account had entered the unit\./);
    const link = await linkOf(mine.unitId!, 'k3-other');
    expect(link.linked_on).toMatchObject({ decidedBy: 'reviewer' });
    expect(await accountOf(link.stated_raw_record_id)).toEqual(OTHER_OWNER);
    // Each account still speaks only through its own submission.
    expect((await ingestLandlord(disaster, { submissionId: 'k3', withdraw: true, reason: 'synthetic' }, new Date(NOW.getTime() + 2 * DAY), OTHER_OWNER)).outcome).toBe('rejected');
    expect((await unitRow(mine.unitId!)).status).toBe('available');
  });
});

describe('applying a record its source changed earlier than one already received', () => {
  const T0 = '2026-11-20T09:00:00Z';
  const T1 = '2026-11-20T10:00:00Z';
  const T2 = '2026-11-20T11:00:00Z';
  const HOUR = 3_600_000;
  const after = (hours: number) => new Date(NOW.getTime() + hours * HOUR);
  const feed = (n: number, at: string, overrides: Record<string, unknown> = {}) => syntheticResoRecord(n, { ModificationTimestamp: at, ...overrides });
  const rawRow = async (id: string) => (await pool.query('SELECT outcome, unit_id, source_modified_at, out_of_order, detail FROM raw_records WHERE id = $1', [id])).rows[0];

  /** A unit at 1200 from a record changed at eleven, and a record changed at ten saying 1100 that arrived after it. */
  async function lateRecord(n: number) {
    const disaster = await newDisaster();
    const first = await ingestFeed(disaster, feed(n, T0, { ListPrice: 1000 }));
    const newer = await ingestFeed(disaster, feed(n, T2, { ListPrice: 1200 }), after(1));
    const late = await ingestFeed(disaster, feed(n, T1, { ListPrice: 1100 }), after(2));
    expect(late.outcome).toBe('rejected');
    return { disaster, unitId: first.unitId!, newer, late };
  }

  it('shows it in the queue beside the records it is measured against, and offers no held unit to compare', async () => {
    const { disaster, unitId, newer, late } = await lateRecord(21);
    expect((await asReviewer(disaster, (s) => listOpenRecords(s))).records.map((r) => r.id)).toEqual([late.rawRecordId]);
    const view = (await asReviewer(disaster, (s) => getRecord(s, late.rawRecordId)))!;
    expect(view).toMatchObject({ outOfOrder: true, sourceModifiedAt: new Date(T1), later: null, unitId, candidates: [] });
    expect(view.sameRef.map((o) => [o.sourceModifiedAt, o.outOfOrder, o.later])).toEqual(expect.arrayContaining([[new Date(T2), false, false], [new Date(T0), false, false]]));
    // The record that was applied is still the newest: the late one did not replace it.
    expect((await asReviewer(disaster, (s) => getRecord(s, newer.rawRecordId)))!.later).toBeNull();
  });

  it('applies it on a reason, keeps the decision, and measures what comes next against it', async () => {
    const { disaster, unitId, newer, late } = await lateRecord(22);
    const result = await asReviewer(disaster, (s) => applyLateRecord(s, late.rawRecordId, '  The feed operator confirmed by phone that 1100 is the corrected rent.  '));
    expect(result).toMatchObject({ outcome: 'updated', unitId });
    expect(result.detail).toContain(` The source changed this record at ${new Date(T1).toISOString()}, earlier than a record already received (${new Date(T2).toISOString()}). A reviewer said to apply it all the same.`);
    expect((await unitRow(unitId)).monthly_rent_cents).toBe(110_000);
    expect(await rawRow(result.rawRecordId)).toMatchObject({ outcome: 'updated', source_modified_at: new Date(T1), out_of_order: false });

    const view = (await asReviewer(disaster, (s) => getRecord(s, late.rawRecordId)))!;
    expect(view.decision).toMatchObject({
      decision: 'applied_late', unitId: null, resultRawRecordId: result.rawRecordId, note: 'The feed operator confirmed by phone that 1100 is the corrected rent.', actor: 'reviewer',
    });
    expect((await asReviewer(disaster, (s) => listOpenRecords(s))).total).toBe(0);
    expect((await asReviewer(disaster, (s) => listRecentDecisions(s))).map((d) => d.decision)).toContain('applied_late');
    expect(await auditRows('review.record_applied_late', late.rawRecordId)).toEqual([{
      actor: 'reviewer',
      detail: { resultRawRecordId: result.rawRecordId, outcome: 'updated', resultUnitId: unitId, note: 'The feed operator confirmed by phone that 1100 is the corrected rent.' },
    }]);
    // Decided once.
    await expect(asReviewer(disaster, (s) => applyLateRecord(s, late.rawRecordId, 'Again.'))).rejects.toThrow(ReviewRefused);

    // The record it was applied over, sent again unchanged, is not applied a second time.
    const replay = await ingestFeed(disaster, feed(22, T2, { ListPrice: 1200 }), after(3));
    expect(replay).toMatchObject({ outcome: 'ignored', unitId });
    expect(replay.detail).toBe(`The same record was received before, on ${after(1).toISOString()}, and a reviewer has since applied an older record over it. It is not applied again unless the source changes it. Nothing was applied.`);
    expect(await rawRow(replay.rawRecordId)).toMatchObject({ out_of_order: true });
    expect(newer.outcome).toBe('updated');
    expect((await unitRow(unitId)).monthly_rent_cents).toBe(110_000);
    // Something older than the applied record is still set aside, and something newer is applied.
    expect((await ingestFeed(disaster, feed(22, T0, { ListPrice: 1000 }), after(4))).outcome).toBe('ignored');
    const next = await ingestFeed(disaster, feed(22, '2026-11-20T10:30:00Z', { ListPrice: 1150 }), after(5));
    expect(next.outcome).toBe('updated');
    expect((await unitRow(unitId)).monthly_rent_cents).toBe(115_000);
  });

  it('requires a reason and changes nothing without one', async () => {
    const { disaster, unitId, late } = await lateRecord(23);
    await expect(asReviewer(disaster, (s) => applyLateRecord(s, late.rawRecordId, '   '))).rejects.toThrow(/reason is required/i);
    expect((await unitRow(unitId)).monthly_rent_cents).toBe(120_000);
    expect(await count('review_decisions WHERE disaster_id = $1', [disaster])).toBe(0);
    expect(await count('raw_records WHERE disaster_id = $1', [disaster])).toBe(3);
  });

  it('is the only way to run it: every other decision that runs a record is refused', async () => {
    const { disaster, unitId, late } = await lateRecord(24);
    const refused = /earlier than one already received\. It can be applied all the same, or closed\./;
    await expect(asReviewer(disaster, (s) => retryRecord(s, late.rawRecordId))).rejects.toThrow(refused);
    await expect(asReviewer(disaster, (s) => sameUnitRecord(s, late.rawRecordId, unitId, 'Same.'))).rejects.toThrow(ReviewRefused);
    await expect(asReviewer(disaster, (s) => differentUnitRecord(s, late.rawRecordId, [unitId], 'Different.'))).rejects.toThrow(ReviewRefused);
    await expect(asReviewer(disaster, (s) => relistRecord(s, late.rawRecordId, 'Relist.'))).rejects.toThrow(ReviewRefused);
    expect((await unitRow(unitId)).monthly_rent_cents).toBe(120_000);
    expect(await count('review_decisions WHERE disaster_id = $1', [disaster])).toBe(0);
    // It can be closed, and then nothing more can be done with it.
    await asReviewer(disaster, (s) => closeRecord(s, late.rawRecordId, 'The later record is right.'));
    await expect(asReviewer(disaster, (s) => applyLateRecord(s, late.rawRecordId, 'Changed my mind.'))).rejects.toThrow(ReviewRefused);
    expect((await unitRow(unitId)).monthly_rent_cents).toBe(120_000);
  });

  it('refuses a record that was not set aside as older', async () => {
    const disaster = await newDisaster(false);
    const rejected = await ingestFeed(disaster, feed(25, T1, { Latitude: 35, Longitude: -90 }));
    expect(rejected.outcome).toBe('rejected');
    await expect(asReviewer(disaster, (s) => applyLateRecord(s, rejected.rawRecordId, 'Apply.'))).rejects.toThrow(/did not set this record aside/);
  });

  it('refuses once the source has sent something in order since', async () => {
    const { disaster, unitId, late } = await lateRecord(26);
    await ingestFeed(disaster, feed(26, '2026-11-20T12:00:00Z', { ListPrice: 1300 }), after(3));
    await expect(asReviewer(disaster, (s) => applyLateRecord(s, late.rawRecordId, 'Apply.'))).rejects.toThrow(/sent this record again since/);
    expect((await unitRow(unitId)).monthly_rent_cents).toBe(130_000);
  });

  it('has the one its source changed later decided first, where two are waiting', async () => {
    const { disaster, unitId, late } = await lateRecord(27);
    const later = await ingestFeed(disaster, feed(27, '2026-11-20T10:30:00Z', { ListPrice: 1150 }), after(3));
    expect(later.outcome).toBe('rejected');
    await expect(asReviewer(disaster, (s) => applyLateRecord(s, late.rawRecordId, 'Apply.'))).rejects.toThrow(/its source changed it later \(2026-11-20T10:30:00.000Z\)\. Decide that one first\./);
    await asReviewer(disaster, (s) => closeRecord(s, later.rawRecordId, 'Superseded.'));
    const result = await asReviewer(disaster, (s) => applyLateRecord(s, late.rawRecordId, 'The operator confirmed it.'));
    expect(result.outcome).toBe('updated');
    expect((await unitRow(unitId)).monthly_rent_cents).toBe(110_000);
  });

  it('applies an old "gone" the same way', async () => {
    const disaster = await newDisaster();
    const first = await ingestFeed(disaster, feed(28, T2));
    const gone = await ingestFeed(disaster, { ListingKey: 'SYN-28', StandardStatus: 'Closed', ModificationTimestamp: T1 }, after(1));
    expect(gone).toMatchObject({ outcome: 'rejected', unitId: first.unitId });
    expect((await unitRow(first.unitId!)).status).toBe('available');
    const result = await asReviewer(disaster, (s) => applyLateRecord(s, gone.rawRecordId, 'The operator confirmed the listing closed.'));
    expect(result).toMatchObject({ outcome: 'paused', unitId: first.unitId });
    expect((await unitRow(first.unitId!)).status).toBe('paused');
  });

  it('is a decision the database holds to its shape', async () => {
    const { disaster, late } = await lateRecord(29);
    const insert = (columns: string, values: string) =>
      asReviewer(disaster, (s) => s.client.query(`INSERT INTO review_decisions (disaster_id, decision, raw_record_id, actor${columns}) VALUES ($1, 'applied_late', $2, 'reviewer'${values})`, [disaster, late.rawRecordId]));
    // No result, no reason, or itself as the result.
    await expect(insert(', note', ", 'Why.'")).rejects.toThrow(/review_decisions_shape_check/);
    await expect(insert(', result_raw_record_id', `, '${late.rawRecordId}'`)).rejects.toThrow(/review_decisions_shape_check/);
    await expect(insert(', result_raw_record_id, note', `, '${late.rawRecordId}', 'Why.'`)).rejects.toThrow(/review_decisions_shape_check/);
    // A record marked as older carries the time it was measured by, and was not applied.
    await expect(pool.query("INSERT INTO raw_records (disaster_id, source_id, source_ref, format, received_at, payload, payload_text, payload_sha256, outcome, detail, out_of_order) SELECT disaster_id, source_id, source_ref, format, received_at, payload, payload_text, payload_sha256, 'ignored', detail, true FROM raw_records WHERE id = $1", [late.rawRecordId]))
      .rejects.toThrow(/raw_records_out_of_order_check/);
    await expect(pool.query("INSERT INTO raw_records (disaster_id, source_id, source_ref, format, received_at, payload, payload_text, payload_sha256, outcome, unit_id, detail, source_modified_at, out_of_order) SELECT disaster_id, source_id, source_ref, format, received_at, payload, payload_text, payload_sha256, 'updated', unit_id, detail, source_modified_at, true FROM raw_records WHERE id = $1", [late.rawRecordId]))
      .rejects.toThrow(/raw_records_out_of_order_check/);
  });
});

describe('applying an older record on the screen', () => {
  let disaster: string;
  let test: TestScreen;
  let failures: unknown[];
  let unitId: string;
  let lateId: string;
  const get = (pathname: string) => test.browser.get(pathname);
  const post = (pathname: string, fields: Record<string, string>) => test.browser.post(pathname, fields);
  const token = () => test.browser.formToken(`/records/${lateId}`);

  beforeAll(async () => {
    disaster = await newDisaster();
    const feed = (at: string, price: number) => syntheticResoRecord(41, { ModificationTimestamp: at, ListPrice: price });
    unitId = (await ingestFeed(disaster, feed('2026-11-20T11:00:00Z', 1200))).unitId!;
    lateId = (await ingestFeed(disaster, feed('2026-11-20T10:00:00Z', 1100), new Date(NOW.getTime() + 3_600_000))).rawRecordId;
    failures = [];
    test = await startTestScreen(pool, disaster, { screen: { onError: (e) => failures.push(e) } });
  });
  afterAll(async () => { await test?.close(); });

  it('shows the record with the form to apply it, and no way to run it again', async () => {
    const page = await (await get(`/records/${lateId}`)).text();
    expect(page).toContain(`action="/records/${lateId}/apply-late"`);
    expect(page).toContain('This one says something that was not received before. Nothing was applied. Needs review.');
    expect(page).not.toContain('<button type="submit">Run again</button>');
    const run = await post(`/records/${lateId}/retry`, { csrf: await token() });
    expect(run.status).toBe(409);
    expect(await run.text()).toContain('It can be applied all the same, or closed.');
  });

  it('refuses the form without the token or without a reason, and changes nothing', async () => {
    expect((await post(`/records/${lateId}/apply-late`, { note: 'Apply.' })).status).toBe(403);
    const noReason = await post(`/records/${lateId}/apply-late`, { csrf: await token(), note: ' ' });
    expect(noReason.status).toBe(409);
    expect(await noReason.text()).toContain('A reason is required.');
    expect(await count('review_decisions WHERE disaster_id = $1', [disaster])).toBe(0);
    expect((await unitRow(unitId)).monthly_rent_cents).toBe(120_000);
  });

  it('applies it under the name of whoever is signed in, then shows the result', async () => {
    const res = await post(`/records/${lateId}/apply-late`, { csrf: await token(), note: 'Feed operator by phone.' });
    expect(res.status).toBe(303);
    const to = res.headers.get('location')!;
    expect(to).toMatch(/^\/records\/[0-9a-f-]{36}\?notice=late$/);
    const page = await (await get(to)).text();
    expect(page).toContain('The record was applied although its source changed it earlier than one already received. This is the result.');
    expect(page).toContain('<dt>Outcome</dt><dd>updated</dd>');
    expect((await unitRow(unitId)).monthly_rent_cents).toBe(110_000);
    expect((await pool.query("SELECT actor FROM review_decisions WHERE disaster_id = $1 AND decision = 'applied_late'", [disaster])).rows).toEqual([{ actor: test.actor }]);
    expect(await (await get('/decisions')).text()).toContain('although its source changed it earlier than one already received');
    expect(await (await get(`/records/${lateId}`)).text()).not.toContain('<form class="decision"');
    expect(failures).toEqual([]);
  });
});

describe('saying a rejected record is a different unit', () => {
  it('remembers it, registers the record as a unit of its own, and keeps the decision', async () => {
    const disaster = await newDisaster();
    const first = await ingestLandlord(disaster, submission('f1', { address: elm(200, 'Apt 2') }));
    const far = await ingestFeed(disaster, elmFeed('F-1', 200, { UnitNumber: '2', Latitude: 35.004 }));

    const result = await asReviewer(disaster, (s) => differentUnitRecord(s, far.rawRecordId, [first.unitId!], '  Two buildings share the number; the feed one is across the creek.  '));
    expect(result.outcome).toBe('accepted');
    expect(result.unitId).not.toBe(first.unitId);
    expect(await count('units WHERE disaster_id = $1', [disaster])).toBe(2);
    const pairs = await pool.query('SELECT unit_id, source_id, source_ref, raw_record_id, actor FROM unit_distinctions WHERE disaster_id = $1', [disaster]);
    expect(pairs.rows).toEqual([{ unit_id: first.unitId, source_id: feedSource, source_ref: 'F-1', raw_record_id: far.rawRecordId, actor: 'reviewer' }]);

    const view = (await asReviewer(disaster, (s) => getRecord(s, far.rawRecordId)))!;
    expect(view.decision).toMatchObject({
      decision: 'different_unit', unitId: null, resultRawRecordId: result.rawRecordId, note: 'Two buildings share the number; the feed one is across the creek.', actor: 'reviewer',
    });
    // The decision shows on the unit the record was told apart from.
    expect((await asReviewer(disaster, (s) => getUnit(s, first.unitId!)))!.decisions.map((d) => d.decision)).toEqual(['different_unit']);
    expect((await asReviewer(disaster, (s) => listOpenRecords(s))).total).toBe(0);
    expect(await auditRows('review.record_different_unit', far.rawRecordId)).toEqual([{
      actor: 'reviewer',
      detail: {
        unitIds: [first.unitId], resultRawRecordId: result.rawRecordId, outcome: 'accepted', resultUnitId: result.unitId,
        note: 'Two buildings share the number; the feed one is across the creek.',
      },
    }]);

    // Two units now share the address. A third record goes by the checks: it is near the first and far from the second.
    const third = await ingestFeed(disaster, elmFeed('F-1-C', 200, { UnitNumber: '2' }));
    expect(third.outcome).not.toBe('rejected');
    expect(third.unitId).toBe(first.unitId);
  });

  it('never picks between two units at one address that the record fits equally, and lets the reviewer pick', async () => {
    const disaster = await newDisaster();
    const first = await ingestLandlord(disaster, submission('f2', { address: elm(210, 'Apt 2'), livingAreaSqft: 800 }));
    const bigger = await ingestLandlord(disaster, submission('f2-big', { address: elm(210, 'Apt 2'), livingAreaSqft: 1600 }));
    expect(bigger).toMatchObject({ outcome: 'rejected', unitId: first.unitId });
    const second = await asReviewer(disaster, (s) => differentUnitRecord(s, bigger.rawRecordId, [first.unitId!], 'Front and rear houses.'));
    expect(second.outcome).toBe('accepted');

    // The feed does not state the living area, so nothing tells the two apart.
    const feed = await ingestFeed(disaster, elmFeed('F-2', 210, { UnitNumber: '2' }));
    expect(feed).toMatchObject({ outcome: 'rejected', unitId: null });
    expect(feed.detail).toContain('Same address as 2 units');
    const view = (await asReviewer(disaster, (s) => getRecord(s, feed.rawRecordId)))!;
    expect(view.candidates.map((c) => c.unitId).sort(byText)).toEqual([first.unitId, second.unitId].sort(byText));

    // Saying it is neither needs both units named; one alone is not what was shown.
    await expect(asReviewer(disaster, (s) => differentUnitRecord(s, feed.rawRecordId, [first.unitId!], 'Neither.'))).rejects.toThrow('The units this record could be taken for have changed since the page was shown.');
    const result = await asReviewer(disaster, (s) => sameUnitRecord(s, feed.rawRecordId, second.unitId!, 'The listing photos show the rear house.'));
    expect(result.unitId).toBe(second.unitId);
    expect(await count('unit_sources WHERE unit_id = $1', [first.unitId])).toBe(1);
    expect(await count('unit_sources WHERE unit_id = $1', [second.unitId])).toBe(2);
  });

  it('stands even when intake rejects the record for another reason, and the unit is never offered for it again', async () => {
    const disaster = await newDisaster();
    const first = await ingestLandlord(disaster, submission('f3', { address: elm(220, 'Apt 2') }));
    // Inside the commute perimeter, outside the one rent area.
    const outside = await ingestFeed(disaster, elmFeed('F-3', 220, { UnitNumber: '2', Latitude: 35.2 }));
    expect(outside).toMatchObject({ outcome: 'rejected', unitId: first.unitId });

    const result = await asReviewer(disaster, (s) => differentUnitRecord(s, outside.rawRecordId, [first.unitId!], 'Not the same building.'));
    expect(result).toMatchObject({ outcome: 'rejected', unitId: null });
    expect(result.detail).not.toContain(first.unitId);
    expect(await count("review_decisions WHERE disaster_id = $1 AND decision = 'different_unit'", [disaster])).toBe(1);
    expect(await count('unit_distinctions WHERE disaster_id = $1', [disaster])).toBe(1);

    const open = (await asReviewer(disaster, (s) => getRecord(s, result.rawRecordId)))!;
    expect(open.candidates).toEqual([]);
    await expect(asReviewer(disaster, (s) => differentUnitRecord(s, result.rawRecordId, [first.unitId!], 'Again.'))).rejects.toThrow('There is no held unit this record could be taken for any more. Run the record again instead.');
    await expect(asReviewer(disaster, (s) => sameUnitRecord(s, result.rawRecordId, first.unitId!, 'Changed my mind.'))).rejects.toThrow(/is not a unit this record could be taken for/);
    // The feed sends it again, near the unit this time: still not offered.
    const again = await ingestFeed(disaster, elmFeed('F-3', 220, { UnitNumber: '2' }), new Date(NOW.getTime() + DAY));
    expect(again.outcome).toBe('accepted');
    expect(again.unitId).not.toBe(first.unitId);
  });

  it('remembers every unit when the record could be several, and refuses when they are not the ones shown', async () => {
    const disaster = await newDisaster();
    const a = await ingestLandlord(disaster, submission('f4a', { address: elm(230, 'Apt 1') }));
    const b = await ingestLandlord(disaster, submission('f4b', { address: elm(230, 'Apt 2') }));
    const bare = await ingestFeed(disaster, elmFeed('F-4', 230));
    expect(bare).toMatchObject({ outcome: 'rejected', unitId: null });
    const different = (shown: string[], note = 'The feed listing is the basement flat.') => asReviewer(disaster, (s) => differentUnitRecord(s, bare.rawRecordId, shown, note));

    await expect(different([a.unitId!, b.unitId!], ' ')).rejects.toThrow('A reason is required.');
    await expect(different([a.unitId!])).rejects.toThrow(/have changed since the page was shown/);
    await expect(different([a.unitId!, b.unitId!, NOBODY])).rejects.toThrow(/have changed since the page was shown/);
    await expect(different([a.unitId!, NOBODY])).rejects.toThrow(/have changed since the page was shown/);
    expect(await count('unit_distinctions WHERE disaster_id = $1', [disaster])).toBe(0);

    const result = await different([b.unitId!, a.unitId!, a.unitId!]);
    expect(result.outcome).toBe('accepted');
    expect(await count('unit_distinctions WHERE disaster_id = $1 AND raw_record_id = $2', [disaster, bare.rawRecordId])).toBe(2);
    expect(await count('units WHERE disaster_id = $1', [disaster])).toBe(3);
    await expect(different([a.unitId!, b.unitId!])).rejects.toThrow(ReviewRefused);
  });

  it('is only for a rejected listing that is not yet joined to a unit', async () => {
    const disaster = await newDisaster();
    const first = await ingestLandlord(disaster, submission('f5', { address: elm(240, 'Apt 2') }));
    await expect(asReviewer(disaster, (s) => differentUnitRecord(s, first.rawRecordId, [first.unitId!], 'x'))).rejects.toThrow(ReviewRefused);
    const unreadable = await ingestLandlord(disaster, { submissionId: 'f5-bad' });
    await expect(asReviewer(disaster, (s) => differentUnitRecord(s, unreadable.rawRecordId, [first.unitId!], 'x'))).rejects.toThrow(ReviewRefused);
    await setAside(pool, disaster, first.unitId!);
    const change = await ingestLandlord(disaster, submission('f5', { address: elm(240, 'Apt 2'), monthlyRentDollars: 1000 }));
    await expect(asReviewer(disaster, (s) => differentUnitRecord(s, change.rawRecordId, [first.unitId!], 'x'))).rejects.toThrow('This record is already joined to a unit. Run it again instead.');
    expect(await count('unit_distinctions WHERE disaster_id = $1', [disaster])).toBe(0);
  });

  it('registers one unit when two reviewers answer at the same moment', async () => {
    const disaster = await newDisaster();
    const first = await ingestLandlord(disaster, submission('f6', { address: elm(250, 'Apt 2') }));
    const far = await ingestFeed(disaster, elmFeed('F-6', 250, { UnitNumber: '2', Latitude: 35.004 }));
    const results = await Promise.allSettled([
      as('reviewer one', disaster, (s) => differentUnitRecord(s, far.rawRecordId, [first.unitId!], 'Different.')),
      as('reviewer two', disaster, (s) => differentUnitRecord(s, far.rawRecordId, [first.unitId!], 'Different.')),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect((results.find((r) => r.status === 'rejected') as PromiseRejectedResult).reason).toBeInstanceOf(ReviewRefused);
    expect(await count('units WHERE disaster_id = $1', [disaster])).toBe(2);
    expect(await count('unit_distinctions WHERE disaster_id = $1', [disaster])).toBe(1);
  });

  it('does not let one reviewer join the record while another says it is different', async () => {
    const disaster = await newDisaster();
    const first = await ingestLandlord(disaster, submission('f7', { address: elm(260, 'Apt 2') }));
    const far = await ingestFeed(disaster, elmFeed('F-7', 260, { UnitNumber: '2', Latitude: 35.004 }));
    const results = await Promise.allSettled([
      as('reviewer one', disaster, (s) => sameUnitRecord(s, far.rawRecordId, first.unitId!, 'Same.')),
      as('reviewer two', disaster, (s) => differentUnitRecord(s, far.rawRecordId, [first.unitId!], 'Different.')),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(await count('review_decisions WHERE disaster_id = $1', [disaster])).toBe(1);
    const joined = await count('unit_sources WHERE unit_id = $1', [first.unitId]) === 2;
    expect(await count('units WHERE disaster_id = $1', [disaster])).toBe(joined ? 1 : 2);
    expect(await count('unit_distinctions WHERE disaster_id = $1', [disaster])).toBe(joined ? 0 : 1);
  });
});

/** A feed record for Elm Avenue that says more than the owner did: 2 bathrooms and 900 sq ft. Intake joins it to the owner's unit there. */
const fullFeed = (key: string, number: number, overrides: Record<string, unknown> = {}) =>
  elmFeed(key, number, { BathroomsFull: 2, LivingArea: 900, LivingAreaUnits: 'Square Feet', ...overrides });
const separations = async (unitId: string) =>
  (await pool.query('SELECT id::text AS id, source_id, source_ref, link, actor FROM unit_source_separations WHERE unit_id = $1 ORDER BY id', [unitId])).rows;

describe('taking a wrongly joined record off a unit', () => {
  it('removes the link, keeps it as it stood, works the unit out again and registers the record as a unit of its own', async () => {
    const disaster = await newDisaster();
    const first = await ingestLandlord(disaster, submission('x1', { address: elm(600) }));
    const unitId = first.unitId!;
    const received = new Date(NOW.getTime() + DAY);
    const joined = await ingestFeed(disaster, fullFeed('X-1', 600), received);
    expect(joined).toMatchObject({ outcome: 'updated', unitId });
    expect(await unitRow(unitId)).toMatchObject({ bathrooms: 2, living_area_sqft: 900 });
    const linkBefore = await linkOf(unitId, 'X-1');

    const result = await asReviewer(disaster, (s) => separateRecord(s, unitId, feedSource, 'X-1', '  The feed listing is the cottage behind the house; the owner confirmed by phone.  '));
    expect(result).toMatchObject({ paused: false, confirmationsSetAside: 0, requestsSetAside: 0, saidNotVacantSetAside: false, goneUnanswered: false, notRun: null });
    expect(result.changes).toHaveLength(2);
    expect(result.changes.join('; ')).toMatch(/bathrooms/i);

    // The link is gone, and kept as it stood.
    expect(await linkOf(unitId, 'X-1')).toBeUndefined();
    const kept = await separations(unitId);
    expect(kept).toHaveLength(1);
    expect(kept[0]).toMatchObject({ source_id: feedSource, source_ref: 'X-1', actor: 'reviewer' });
    expect(kept[0].link).toMatchObject({ unit_id: unitId, source_ref: 'X-1', address_key: linkBefore.address_key, stated_raw_record_id: joined.rawRecordId, stated: linkBefore.stated });

    // The unit is what its owner said again, with the history of the change.
    const unit = await unitRow(unitId);
    expect(unit).toMatchObject({ status: 'available', bathrooms: null, living_area_sqft: null, monthly_rent_cents: 110_000 });
    expect(unit.value_origins.bathrooms).toBeUndefined();
    const changes = await pool.query('SELECT field, old_value, new_value, raw_record_id FROM unit_changes WHERE unit_id = $1 ORDER BY id DESC LIMIT 2', [unitId]);
    expect(changes.rows.map((c: { field: string }) => c.field).sort(byText)).toEqual(['bathrooms', 'livingAreaSqft']);
    expect(changes.rows.every((c) => c.new_value === null && c.raw_record_id === joined.rawRecordId)).toBe(true);

    // The pair is remembered as different units, and the record became a unit of its own, as it was received.
    const pairs = await pool.query('SELECT unit_id, source_ref, raw_record_id, actor FROM unit_distinctions WHERE disaster_id = $1', [disaster]);
    expect(pairs.rows).toEqual([{ unit_id: unitId, source_ref: 'X-1', raw_record_id: joined.rawRecordId, actor: 'reviewer' }]);
    expect(result.rerun).toMatchObject({ outcome: 'accepted' });
    const own = result.rerun!.unitId!;
    expect(own).not.toBe(unitId);
    expect(await unitRow(own)).toMatchObject({ source_ref: 'X-1', bathrooms: 2, living_area_sqft: 900, monthly_rent_cents: 142_500 });
    expect((await asReviewer(disaster, (s) => getRecord(s, result.rerun!.rawRecordId)))!.receivedAt).toEqual(received);
    // What the source sends next goes to its own unit.
    const next = await ingestFeed(disaster, fullFeed('X-1', 600, { ListPrice: 1500 }), new Date(NOW.getTime() + 2 * DAY));
    expect(next).toMatchObject({ outcome: 'updated', unitId: own });

    const view = (await asReviewer(disaster, (s) => getUnit(s, unitId)))!;
    expect(view.links.map((l) => l.sourceRef)).toEqual(['x1']);
    expect(view.decisions).toHaveLength(1);
    expect(view.decisions[0]).toMatchObject({
      decision: 'separated', unitId, rawRecordId: null, resultRawRecordId: result.rerun!.rawRecordId, actor: 'reviewer',
      separated: { sourceName: 'synthetic-reso-feed', sourceRef: 'X-1' }, note: 'The feed listing is the cottage behind the house; the owner confirmed by phone.',
    });
    expect((await asReviewer(disaster, (s) => listRecentDecisions(s)))[0]).toMatchObject({ decision: 'separated', separated: { sourceRef: 'X-1' } });
    expect(await auditRows('review.record_separated', unitId)).toEqual([{
      actor: 'reviewer',
      detail: {
        sourceId: feedSource, sourceRef: 'X-1', separationId: kept[0].id, rawRecordId: joined.rawRecordId, changes: result.changes, paused: false,
        confirmationsSetAside: 0, requestsSetAside: 0, saidNotVacantSetAside: false, goneUnanswered: false,
        resultRawRecordId: result.rerun!.rawRecordId, resultOutcome: 'accepted', resultUnitId: own, notRun: null,
        note: 'The feed listing is the cottage behind the house; the owner confirmed by phone.',
      },
    }]);
  });

  it('undoes a reviewer\'s own "same unit"', async () => {
    const disaster = await newDisaster();
    const first = await ingestLandlord(disaster, submission('x2', { address: elm(610, 'Apt 2') }));
    const far = await ingestFeed(disaster, elmFeed('X-2', 610, { UnitNumber: '2', Latitude: 35.004 }));
    await asReviewer(disaster, (s) => sameUnitRecord(s, far.rawRecordId, first.unitId!, 'One dwelling on the parcel record.'));
    expect(await linkOf(first.unitId!, 'X-2')).toBeDefined();

    const result = await asReviewer(disaster, (s) => separateRecord(s, first.unitId!, feedSource, 'X-2', 'Wrong parcel: there are two dwellings.'));
    expect(await linkOf(first.unitId!, 'X-2')).toBeUndefined();
    expect(result.rerun).toMatchObject({ outcome: 'accepted' });
    expect(result.rerun!.unitId).not.toBe(first.unitId);
    expect((await asReviewer(disaster, (s) => getUnit(s, first.unitId!)))!.decisions.map((d) => d.decision)).toEqual(['same_unit', 'separated']);
    // The record is not offered for joining to that unit again.
    const again = await ingestFeed(disaster, elmFeed('X-2', 610, { UnitNumber: '2', Latitude: 35.004 }), new Date(NOW.getTime() + DAY));
    expect(again.unitId).toBe(result.rerun!.unitId);
  });

  it('refuses the record the unit was registered from, a record not joined to it, another disaster\'s unit and a blank reason', async () => {
    const disaster = await newDisaster();
    const other = await newDisaster();
    const first = await ingestLandlord(disaster, submission('x3', { address: elm(620) }));
    await ingestFeed(disaster, fullFeed('X-3', 620));
    const elsewhere = await ingestLandlord(disaster, submission('x3-b', { address: elm(622) }));
    const sep = (unit: string, source: string, ref: string, note = 'Reason.', where = disaster) => asReviewer(where, (s) => separateRecord(s, unit, source, ref, note));

    await expect(sep(first.unitId!, landlordSource, 'x3')).rejects.toThrow(/registered from this record.*Separate the other record instead/);
    await expect(sep(first.unitId!, feedSource, 'X-none')).rejects.toThrow('That record is not joined to this unit.');
    await expect(sep(elsewhere.unitId!, feedSource, 'X-3')).rejects.toThrow('That record is not joined to this unit.');
    await expect(sep(first.unitId!, feedSource, 'X-3', '   ')).rejects.toThrow('A reason is required.');
    await expect(sep(NOBODY, feedSource, 'X-3')).rejects.toThrow('That unit is not in this disaster.');
    await expect(sep(first.unitId!, feedSource, 'X-3', 'Reason.', other)).rejects.toThrow('That unit is not in this disaster.');
    await expect(sep(first.unitId!, landlordSource, 'x3')).rejects.toBeInstanceOf(ReviewRefused);
    await expect(sep(first.unitId!, feedSource, 'X-none')).rejects.toBeInstanceOf(ReviewRefused);

    expect(await count('unit_sources WHERE unit_id = $1', [first.unitId])).toBe(2);
    expect(await count('unit_source_separations WHERE disaster_id = $1', [disaster])).toBe(0);
    expect(await count('review_decisions WHERE disaster_id = $1', [disaster])).toBe(0);
    expect(await count('unit_distinctions WHERE disaster_id = $1', [disaster])).toBe(0);
  });

  it('does not change a held unit, and takes the record off once the hold is released', async () => {
    const disaster = await newDisaster();
    const first = await ingestLandlord(disaster, submission('x4', { address: elm(630) }));
    await ingestFeed(disaster, fullFeed('X-4', 630));
    await setAside(pool, disaster, first.unitId!);
    const before = await unitRow(first.unitId!);

    await expect(asReviewer(disaster, (s) => separateRecord(s, first.unitId!, feedSource, 'X-4', 'Different dwelling.')))
      .rejects.toThrow(/^The unit is held, and taking this record off it would change it \(.+\)\. Nothing was changed\.$/);
    expect(await unitRow(first.unitId!)).toEqual(before);
    expect(await linkOf(first.unitId!, 'X-4')).toBeDefined();
    expect(await count('unit_source_separations WHERE disaster_id = $1', [disaster])).toBe(0);

    await releaseHoldOn(pool, disaster, first.unitId!);
    const result = await asReviewer(disaster, (s) => separateRecord(s, first.unitId!, feedSource, 'X-4', 'Different dwelling.'));
    expect(result.rerun).toMatchObject({ outcome: 'accepted' });
    expect(await linkOf(first.unitId!, 'X-4')).toBeUndefined();
  });

  it('takes the unit off offer when the separated record was the only one still offering it, and sets aside the confirmations that came in it', async () => {
    const disaster = await newDisaster();
    // Hours, so that every time here is before the moment the test runs: the separation itself happens now.
    const day = (n: number) => new Date(NOW.getTime() + n * 3_600_000);
    // The feed registers the unit, the owner's entry is joined, the feed says gone, and the owner's word brings it back.
    const feed = await ingestFeed(disaster, fullFeed('X-5', 640));
    const unitId = feed.unitId!;
    const owner = await ingestLandlord(disaster, submission('x5', { address: elm(640), monthlyRentDollars: 1000 }), day(1));
    expect(owner).toMatchObject({ unitId });
    await ingestFeed(disaster, { ...fullFeed('X-5', 640), StandardStatus: 'Closed' }, day(2));
    expect((await unitRow(unitId)).status).toBe('paused');
    await ingestLandlord(disaster, submission('x5', { address: elm(640), monthlyRentDollars: 1000 }), day(3));
    expect(await unitRow(unitId)).toMatchObject({ status: 'available', monthly_rent_cents: 100_000, last_confirmed_at: day(3) });

    const result = await asReviewer(disaster, (s) => separateRecord(s, unitId, landlordSource, 'x5', 'The owner entered the house next door.'));
    expect(result).toMatchObject({ paused: true, confirmationsSetAside: 2, requestsSetAside: 0, saidNotVacantSetAside: false });
    const unit = await unitRow(unitId);
    // Back to what the feed last said, off offer, and no longer confirmed by an owner who entered another unit.
    expect(unit).toMatchObject({ status: 'paused', monthly_rent_cents: 142_500, last_confirmed_at: null });
    // The confirmations are still there as they were written, each naming its record, and a row says they are not this unit's.
    const confirmations = await pool.query(
      `SELECT c.confirmed_at, c.raw_record_id, r.source_ref, a.separation_id::text AS separation_id
         FROM vacancy_confirmations c JOIN raw_records r ON r.id = c.raw_record_id LEFT JOIN vacancy_set_asides a ON a.confirmation_id = c.id
        WHERE c.unit_id = $1 ORDER BY c.confirmed_at`, [unitId]);
    const separationId = (await separations(unitId))[0].id;
    expect(confirmations.rows).toMatchObject([
      { confirmed_at: day(1), raw_record_id: owner.rawRecordId, source_ref: 'x5', separation_id: separationId },
      { confirmed_at: day(3), source_ref: 'x5', separation_id: separationId },
    ]);
    expect(await auditRows('unit.vacancy_set_aside', unitId)).toMatchObject([{ actor: 'reviewer', detail: { separationId, sourceRef: 'x5', confirmations: 2, requests: 0, saidNotVacant: false } }]);
    expect((await statusEvents(unitId)).at(-1)).toMatchObject({
      from_status: 'available', to_status: 'paused', reason: 'the only record still offering the unit was separated from it',
    });
    // The owner's entry became its own unit, under the account that entered it.
    expect(result.rerun).toMatchObject({ outcome: 'accepted' });
    expect(result.rerun!.unitId).not.toBe(unitId);
    const ownLink = await linkOf(result.rerun!.unitId!, 'x5');
    expect(ownLink.entry_account_id).not.toBeNull();
    // And the owner's word that their unit is vacant is that unit's, in the record that registered it.
    expect(await unitRow(result.rerun!.unitId!)).toMatchObject({ status: 'available', last_confirmed_at: day(3) });
    expect((await pool.query('SELECT raw_record_id FROM vacancy_confirmations WHERE unit_id = $1', [result.rerun!.unitId])).rows).toEqual([{ raw_record_id: result.rerun!.rawRecordId }]);
  });

  it('pauses a unit again when the confirmation that answered a "gone" went with the record, and sets aside the request sent to its contact', async () => {
    const disaster = await newDisaster();
    const hour = (n: number) => new Date(NOW.getTime() + n * 3_600_000);
    const secondFeed = await createDataSource(pool, { name: `second-feed-${disaster}`, kind: 'licensed_feed', sourceClass: 'mls', licenceReference: 'SYNTHETIC-NO-LICENCE', rawRetentionDays: 30 });
    // One feed registers the unit, a second feed and an owner are joined, the first feed says gone, and the owner's word answers it.
    const unitId = (await ingestFeed(disaster, fullFeed('X-8', 670))).unitId!;
    expect(await as('intake', disaster, (s) => ingestRecord(s, secondFeed, resoAdapter, fullFeed('Y-8', 670), hour(1)))).toMatchObject({ unitId, outcome: 'duplicate' });
    expect(await ingestLandlord(disaster, submission('x8', { address: elm(670), monthlyRentDollars: 1000 }), hour(2))).toMatchObject({ unitId });
    const ownerContact = (await unitRow(unitId)).landlord_id;
    expect(await ingestFeed(disaster, { ...fullFeed('X-8', 670), StandardStatus: 'Closed' }, hour(3))).toMatchObject({ outcome: 'paused' });
    // The owner is asked, as the unit's contact, and then says "vacant" in a record.
    const asked = await as('scheduler', disaster, (s) => requestDueConfirmations(s, DEFAULT_VACANCY_REQUEST_POLICY, hour(3.5)));
    expect(asked).toMatchObject([{ unitId, landlordId: ownerContact, askedBecause: 'said_gone' }]);
    await ingestLandlord(disaster, submission('x8', { address: elm(670), monthlyRentDollars: 1000 }), hour(4));
    expect(await unitRow(unitId)).toMatchObject({ status: 'available', unanswered_gone_at: null, last_confirmed_at: hour(4) });

    const result = await asReviewer(disaster, (s) => separateRecord(s, unitId, landlordSource, 'x8', 'The owner entered the house next door.'));
    expect(result).toMatchObject({ paused: true, confirmationsSetAside: 2, requestsSetAside: 1, saidNotVacantSetAside: false, goneUnanswered: true });
    // The second feed still offers the unit, but the first feed's "gone" is unanswered again.
    const unit = await unitRow(unitId);
    expect(unit).toMatchObject({ status: 'paused', unanswered_gone_at: hour(3), last_confirmed_at: null });
    expect(unit.landlord_id).not.toBe(ownerContact);
    expect((await statusEvents(unitId)).at(-1)).toMatchObject({
      from_status: 'available', to_status: 'paused',
      reason: 'a source had said the unit is gone, and the vacancy confirmation that answered it went with a record separated from the unit',
    });
    expect(await count('vacancy_set_asides WHERE unit_id = $1', [unitId])).toBe(3);

    // The request sent to the owner is no longer open, cannot be answered, and does not stand in for asking the unit's own contact.
    expect(await as('scheduler', disaster, (s) => listOpenRequests(s, hour(3.6)))).toEqual([]);
    await expect(as('scheduler', disaster, (s) => answerVacancyRequest(s, { requestId: asked[0]!.id, stillVacant: true, answeredAt: hour(5) })))
      .rejects.toThrow(/separated from the unit, so its answer is not taken/);
    expect((await asReviewer(disaster, (s) => listPausedUnits(s, 50, hour(3.6)))).units).toMatchObject([{ id: unitId, asked: false }]);
    const again = await as('scheduler', disaster, (s) => requestDueConfirmations(s, DEFAULT_VACANCY_REQUEST_POLICY, hour(3.6)));
    expect(again).toMatchObject([{ unitId, landlordId: unit.landlord_id, askedBecause: 'said_gone' }]);
    // The unit's own contact answering brings it back.
    await as('scheduler', disaster, (s) => answerVacancyRequest(s, { requestId: again[0]!.id, stillVacant: true, answeredAt: hour(5) }));
    expect(await unitRow(unitId)).toMatchObject({ status: 'available', unanswered_gone_at: null, last_confirmed_at: hour(5) });
  });

  it('sets aside a confirmation stored before confirmations named their record, and leaves a withdrawn unit withdrawn', async () => {
    const disaster = await newDisaster();
    const hour = (n: number) => new Date(NOW.getTime() + n * 3_600_000);
    const unitId = (await ingestFeed(disaster, fullFeed('X-9', 680))).unitId!;
    const feedContact = (await unitRow(unitId)).landlord_id;
    // The owner's record says nothing about vacancy, so the only confirmations are the two written here as they were before migration 024.
    await ingestLandlord(disaster, submission('x9', { address: elm(680), vacantNow: false }), hour(1));
    const ownerContact = (await unitRow(unitId)).landlord_id;
    expect(ownerContact).not.toBe(feedContact);
    await pool.query(
      `INSERT INTO vacancy_confirmations (disaster_id, unit_id, still_vacant, channel, confirmed_at) VALUES ($1, $2, true, 'portal', $3), ($1, $2, true, 'phone', $4)`,
      [disaster, unitId, hour(1), hour(1)]);
    await pool.query('UPDATE units SET last_confirmed_at = $2 WHERE id = $1', [unitId, hour(1)]);
    // The owner, asked as the unit's contact, says it is no longer vacant: the unit is withdrawn.
    const asked = await as('scheduler', disaster, (s) => requestDueConfirmations(s, DEFAULT_VACANCY_REQUEST_POLICY, hour(1 + 49)));
    expect(asked).toMatchObject([{ unitId, landlordId: ownerContact }]);
    await as('scheduler', disaster, (s) => answerVacancyRequest(s, { requestId: asked[0]!.id, stillVacant: false, answeredAt: hour(1 + 49.5) }));
    expect((await unitRow(unitId)).status).toBe('withdrawn');
    // A withdrawn unit is not changed by a separation, so the reviewer relists it first, from the record that offers it.
    await expect(asReviewer(disaster, (s) => separateRecord(s, unitId, landlordSource, 'x9', 'The owner entered the house next door.'))).rejects.toThrow(/The unit is withdrawn/);
    expect(await count('vacancy_set_asides WHERE unit_id = $1', [unitId])).toBe(0);
    const offeredAgain = await ingestFeed(disaster, fullFeed('X-9', 680), hour(60));
    expect(offeredAgain).toMatchObject({ outcome: 'rejected', unitId });
    await asReviewer(disaster, (s) => relistRecord(s, offeredAgain.rawRecordId, 'Listing agent confirmed by phone that the unit is vacant.'));
    const relisted = await unitRow(unitId);
    expect(relisted.status).toBe('available');

    const result = await asReviewer(disaster, (s) => separateRecord(s, unitId, landlordSource, 'x9', 'The owner entered the house next door.'));
    // The portal confirmation at the moment the record arrived went with it. The one by phone at the same moment did not.
    expect(result).toMatchObject({ paused: false, confirmationsSetAside: 2, requestsSetAside: 1, saidNotVacantSetAside: true, goneUnanswered: false });
    const kept = await pool.query(
      `SELECT c.channel, c.still_vacant, a.id IS NOT NULL AS set_aside FROM vacancy_confirmations c LEFT JOIN vacancy_set_asides a ON a.confirmation_id = c.id
        WHERE c.unit_id = $1 ORDER BY c.id`, [unitId]);
    expect(kept.rows).toEqual([
      { channel: 'portal', still_vacant: true, set_aside: true },
      { channel: 'phone', still_vacant: true, set_aside: false },
      { channel: 'email', still_vacant: false, set_aside: true },
    ]);
    // The unit's status is the reviewer's relisting; its latest confirmation is the one that is still its own.
    expect(await unitRow(unitId)).toMatchObject({ status: 'available', last_confirmed_at: hour(1) });
  });

  it('keeps what was set aside as it was written, and lets nothing be set aside outside a separation', async () => {
    const disaster = await newDisaster();
    const hour = (n: number) => new Date(NOW.getTime() + n * 3_600_000);
    const unitId = (await ingestFeed(disaster, fullFeed('X-10', 690))).unitId!;
    await ingestLandlord(disaster, submission('x10', { address: elm(690) }), hour(1));
    const other = (await ingestLandlord(disaster, submission('x10-b', { address: elm(692) }), hour(1))).unitId!;
    await asReviewer(disaster, (s) => separateRecord(s, unitId, landlordSource, 'x10', 'Different dwelling.'));
    const separationId = (await separations(unitId))[0].id;
    const row = (await pool.query('SELECT id FROM vacancy_set_asides WHERE unit_id = $1', [unitId])).rows[0];
    await expect(pool.query('UPDATE vacancy_set_asides SET at = now() WHERE id = $1', [row.id])).rejects.toThrow();
    await expect(pool.query('DELETE FROM vacancy_set_asides WHERE id = $1', [row.id])).rejects.toThrow();
    // Another unit's confirmation cannot be set aside under this separation, by the application or by the owner of the database.
    const theirs = (await pool.query('SELECT id FROM vacancy_confirmations WHERE unit_id = $1', [other])).rows[0];
    const insert = 'INSERT INTO vacancy_set_asides (disaster_id, unit_id, separation_id, confirmation_id) VALUES ($1, $2, $3, $4)';
    await expect(asReviewer(disaster, (s) => s.client.query(insert, [disaster, other, separationId, theirs.id]))).rejects.toThrow();
    await expect(pool.query(insert, [disaster, unitId, separationId, theirs.id])).rejects.toThrow();
    await expect(pool.query(insert, [disaster, other, separationId, theirs.id])).rejects.toThrow();
    // A confirmation names one carrier: a record or a request, not both.
    await expect(pool.query(
      `INSERT INTO vacancy_confirmations (disaster_id, unit_id, still_vacant, channel, confirmed_at, raw_record_id) VALUES ($1, $2, true, 'portal', now(), gen_random_uuid())`,
      [disaster, other])).rejects.toThrow(/vacancy_confirmations_raw_record_fkey/);
    expect(await count('vacancy_set_asides WHERE unit_id = $1', [unitId])).toBe(1);
  });

  it('separates without running the record again when its source last said the listing is gone', async () => {
    const disaster = await newDisaster();
    const first = await ingestLandlord(disaster, submission('x6', { address: elm(650) }));
    await ingestFeed(disaster, fullFeed('X-6', 650));
    await ingestFeed(disaster, { ...fullFeed('X-6', 650), StandardStatus: 'Closed' }, new Date(NOW.getTime() + DAY));
    const result = await asReviewer(disaster, (s) => separateRecord(s, first.unitId!, feedSource, 'X-6', 'Different dwelling.'));
    expect(result.rerun).toBeNull();
    expect(result.notRun).toBe("The source's last word under this identifier is that the listing is gone, so there is no unit to register.");
    expect(await linkOf(first.unitId!, 'X-6')).toBeUndefined();
    expect((await asReviewer(disaster, (s) => getUnit(s, first.unitId!)))!.decisions[0]).toMatchObject({ decision: 'separated', resultRawRecordId: null });
    expect(await count('units WHERE disaster_id = $1', [disaster])).toBe(1);
  });

  it('lets one of two reviewers separate a record when both try at once', async () => {
    const disaster = await newDisaster();
    const first = await ingestLandlord(disaster, submission('x7', { address: elm(660) }));
    await ingestFeed(disaster, fullFeed('X-7', 660));
    const results = await Promise.allSettled([1, 2].map(() => asReviewer(disaster, (s) => separateRecord(s, first.unitId!, feedSource, 'X-7', 'Different dwelling.'))));
    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect((results.find((r) => r.status === 'rejected') as PromiseRejectedResult).reason).toBeInstanceOf(ReviewRefused);
    expect(await count('unit_source_separations WHERE disaster_id = $1', [disaster])).toBe(1);
    expect(await count('units WHERE disaster_id = $1', [disaster])).toBe(2);
  });
});

describe('what a reviewer is shown about a unit\'s sources', () => {
  it('lists every source that carries the unit, what each says, and where each value came from', async () => {
    const disaster = await newDisaster();
    const first = await ingestLandlord(disaster, submission('v1', { address: { line1: '71 Elm Avenue', city: 'Exampleville', state: 'TN', postalCode: '38000' } }));
    const unitId = first.unitId!;
    const record = syntheticResoRecord(1, {
      ListingKey: 'V1', StreetNumber: '71', StreetName: 'Elm', StreetSuffix: 'Ave', Latitude: 35, Longitude: -90, BathroomsFull: 2, LivingArea: 900, LivingAreaUnits: 'Square Feet',
    });
    const joined = await ingestFeed(disaster, record, new Date(NOW.getTime() + DAY));
    expect(joined).toMatchObject({ outcome: 'updated', unitId });

    const view = (await asReviewer(disaster, (s) => getUnit(s, unitId)))!;
    expect(view.links).toEqual([
      {
        sourceId: landlordSource, sourceName: 'landlord-entry', sourceClass: 'owner_entry', sourceRef: 'v1', registered: true, offered: true, firstSeenAt: NOW, lastSeenActiveAt: NOW,
        lastSaidGoneAt: null, stated: { bedrooms: 2, monthlyRentCents: 110_000, bathrooms: null, livingAreaSqft: null }, statedAt: NOW,
        statedRecordId: first.rawRecordId, rentApart: false,
      },
      {
        sourceId: feedSource, sourceName: 'synthetic-reso-feed', sourceClass: 'mls', sourceRef: 'V1', registered: false, offered: true, firstSeenAt: new Date(NOW.getTime() + DAY),
        lastSeenActiveAt: new Date(NOW.getTime() + DAY), lastSaidGoneAt: null, stated: { bedrooms: 2, monthlyRentCents: 142_500, bathrooms: 2, livingAreaSqft: 900 },
        statedAt: new Date(NOW.getTime() + DAY), statedRecordId: joined.rawRecordId, rentApart: true,
      },
    ]);
    expect(view.origins['monthlyRentCents']).toEqual({ sourceName: 'landlord-entry', sourceRef: 'v1', rawRecordId: first.rawRecordId, at: NOW });
    expect(view.origins['bathrooms']).toEqual({ sourceName: 'synthetic-reso-feed', sourceRef: 'V1', rawRecordId: joined.rawRecordId, at: new Date(NOW.getTime() + DAY) });
    expect(view.origins['accessibility.ramp']).toMatchObject({ sourceRef: 'v1' });

    // The feed stops offering it: its link says so, and the unit stops taking its word.
    await ingestFeed(disaster, { ...record, StandardStatus: 'Closed' }, new Date(NOW.getTime() + 2 * DAY));
    const after = (await asReviewer(disaster, (s) => getUnit(s, unitId)))!;
    expect(after).toMatchObject({ status: 'paused', unansweredGoneAt: new Date(NOW.getTime() + 2 * DAY) });
    expect(after.links[1]).toMatchObject({ offered: false, lastSaidGoneAt: new Date(NOW.getTime() + 2 * DAY), lastSeenActiveAt: new Date(NOW.getTime() + DAY) });
    expect(after.origins['bathrooms']).toBeUndefined();
    expect(after.origins['bedrooms']).toMatchObject({ sourceRef: 'v1' });
  });

  it('does not show a unit\'s sources to another disaster', async () => {
    const disaster = await newDisaster();
    const other = await newDisaster();
    const unitId = (await ingestLandlord(disaster, submission('v2'))).unitId!;
    expect(await asReviewer(other, (s) => getUnit(s, unitId))).toBeNull();
  });
});

describe('setting program fit', () => {
  it('sets it with the reason, takes the unit off the queue and writes the audit entry', async () => {
    const disaster = await newDisaster();
    const { unitId } = await ingestLandlord(disaster, submission('f1', { propertyUse: 'unknown' }));
    await asReviewer(disaster, (s) => setProgramFit(s, unitId!, 'direct_lease', 'Owner confirmed by phone it is a second home.'));

    expect(await unitRow(unitId!)).toMatchObject({ program_fit: 'direct_lease', program_fit_reviewed: true, property_use: 'unknown' });
    expect((await asReviewer(disaster, (s) => listUndeterminedUnits(s))).total).toBe(0);
    const unit = await asReviewer(disaster, (s) => getUnit(s, unitId!));
    expect(unit!.decisions).toMatchObject([{
      decision: 'program_fit', programFitFrom: 'undetermined', programFitTo: 'direct_lease', actor: 'reviewer',
      note: 'Owner confirmed by phone it is a second home.',
    }]);
    expect(await auditRows('unit.program_fit_decided', unitId!)).toEqual([
      { actor: 'reviewer', detail: { from: 'undetermined', to: 'direct_lease', reason: 'Owner confirmed by phone it is a second home.' } },
    ]);
  });

  it('can be corrected, but not to the same value, without a reason, or to undetermined', async () => {
    const disaster = await newDisaster();
    const { unitId } = await ingestLandlord(disaster, submission('f2', { propertyUse: 'unknown' }));
    await expect(asReviewer(disaster, (s) => setProgramFit(s, unitId!, 'direct_lease', ' '))).rejects.toThrow(/reason is required/);
    await expect(asReviewer(disaster, (s) => setProgramFit(s, unitId!, 'undetermined' as never, 'No.'))).rejects.toThrow(ReviewRefused);
    await asReviewer(disaster, (s) => setProgramFit(s, unitId!, 'direct_lease', 'First reading.'));
    await expect(asReviewer(disaster, (s) => setProgramFit(s, unitId!, 'direct_lease', 'Again.'))).rejects.toThrow(/already has that/);
    await asReviewer(disaster, (s) => setProgramFit(s, unitId!, 'rental_assistance_referral', 'Corrected: it is an ordinary rental.'));
    expect((await unitRow(unitId!)).program_fit).toBe('rental_assistance_referral');
    expect((await asReviewer(disaster, (s) => getUnit(s, unitId!)))!.decisions).toHaveLength(2);
  });

  it('is refused for a unit that is not available, or not in this disaster', async () => {
    const disaster = await newDisaster();
    const other = await newDisaster();
    const { unitId } = await ingestLandlord(disaster, submission('f3', { propertyUse: 'unknown' }));
    await expect(asReviewer(other, (s) => setProgramFit(s, unitId!, 'direct_lease', 'No.'))).rejects.toThrow(/not in this disaster/);
    await as('setup', disaster, (s) => changeUnitStatus(s, unitId!, 'withdrawn', 'test setup'));
    await expect(asReviewer(disaster, (s) => setProgramFit(s, unitId!, 'direct_lease', 'No.'))).rejects.toThrow(/withdrawn/);
    expect(await unitRow(unitId!)).toMatchObject({ program_fit: 'undetermined', program_fit_reviewed: false });
  });

  it("stays as the reviewer set it when the source later states a different use", async () => {
    const disaster = await newDisaster();
    const { unitId } = await ingestLandlord(disaster, submission('f4', { propertyUse: 'unknown' }));
    await asReviewer(disaster, (s) => setProgramFit(s, unitId!, 'rental_assistance_referral', 'Listed publicly for years.'));

    const resend = await ingestLandlord(disaster, submission('f4', { propertyUse: 'vacation_rental' }));
    expect(resend.outcome).toBe('updated');
    expect(resend.detail).toMatch(/Program fit was set in review and stays rental_assistance_referral/);
    expect(await unitRow(unitId!)).toMatchObject({ program_fit: 'rental_assistance_referral', property_use: 'vacation_rental', program_fit_reviewed: true });
  });

  it('still follows the stated use for a unit no reviewer has decided', async () => {
    const disaster = await newDisaster();
    const { unitId } = await ingestLandlord(disaster, submission('f5', { propertyUse: 'unknown' }));
    const resend = await ingestLandlord(disaster, submission('f5', { propertyUse: 'vacation_rental' }));
    expect(resend.outcome).toBe('updated');
    expect(resend.detail).not.toMatch(/set in review/);
    expect((await unitRow(unitId!)).program_fit).toBe('direct_lease');
  });
});

describe('what the database itself refuses', () => {
  it('lets the application add decisions but never change or remove them', async () => {
    const disaster = await newDisaster(false);
    const record = await ingestLandlord(disaster, submission('d1'));
    await asReviewer(disaster, (s) => closeRecord(s, record.rawRecordId, 'Closed.'));
    await expect(asReviewer(disaster, (s) => s.client.query("UPDATE review_decisions SET note = 'changed'"))).rejects.toThrow();
    await expect(asReviewer(disaster, (s) => s.client.query('DELETE FROM review_decisions'))).rejects.toThrow();
    await expect(pool.query("UPDATE review_decisions SET note = 'changed'")).rejects.toThrow();
    await expect(pool.query('TRUNCATE review_decisions')).rejects.toThrow();
  });

  it('refuses a decision row that does not say what it should', async () => {
    const disaster = await newDisaster(false);
    const record = await ingestLandlord(disaster, submission('d2'));
    const insert = (columns: string, values: string) =>
      pool.query(`INSERT INTO review_decisions (disaster_id, actor, ${columns}) VALUES ($1, 'x', ${values})`, [disaster]);
    await expect(insert('decision, raw_record_id', `'closed', '${record.rawRecordId}'`)).rejects.toThrow(/check/);
    await expect(insert('decision, raw_record_id, result_raw_record_id', `'retried', '${record.rawRecordId}', '${record.rawRecordId}'`)).rejects.toThrow(/check/);
    await expect(insert('decision, raw_record_id, note', `'program_fit', '${record.rawRecordId}', 'n'`)).rejects.toThrow(/check/);
  });

  it('refuses a placed decision without its point, its reason or what was shown, and a point on any other decision', async () => {
    const disaster = await newDisaster(false);
    const record = await ingestLandlord(disaster, submission('d4'));
    const result = await ingestLandlord(disaster, submission('d4'));
    const insert = (columns: string, values: string) =>
      pool.query(`INSERT INTO review_decisions (disaster_id, actor, raw_record_id, ${columns}) VALUES ($1, 'x', $2, ${values})`, [disaster, record.rawRecordId]);
    const placed = `'placed', '${result.rawRecordId}'`;
    await expect(insert('decision, result_raw_record_id, note, placed_lat, placed_lon', `${placed}, 'n', 35, -90`)).rejects.toThrow(/shape_check/);
    await expect(insert('decision, result_raw_record_id, note, placed_lat, placed_evidence', `${placed}, 'n', 35, '{}'`)).rejects.toThrow(/shape_check/);
    await expect(insert('decision, result_raw_record_id, placed_lat, placed_lon, placed_evidence', `${placed}, 35, -90, '{}'`)).rejects.toThrow(/shape_check/);
    await expect(insert('decision, result_raw_record_id, note, placed_lat, placed_lon, placed_evidence', `${placed}, 'n', 95, -90, '{}'`)).rejects.toThrow(/placed_lat_check/);
    await expect(insert('decision, result_raw_record_id, note, placed_lat, placed_lon, placed_evidence', `${placed}, 'n', 35, -190, '{}'`)).rejects.toThrow(/placed_lon_check/);
    await expect(insert('decision, result_raw_record_id, note, placed_lat, placed_lon, placed_evidence', `${placed}, 'n', 35, -90, '[]'`)).rejects.toThrow(/placed_evidence_check/);
    await expect(insert('decision, note, placed_lat, placed_lon, placed_evidence', `'closed', 'n', 35, -90, '{}'`)).rejects.toThrow(/shape_check/);
    await expect(insert('decision, result_raw_record_id, placed_lat', `'retried', '${result.rawRecordId}', 35`)).rejects.toThrow(/shape_check/);
  });

  it('refuses a relisted decision without its unit, its result or its reason', async () => {
    const disaster = await newDisaster();
    const unitId = await withdrawnUnit(disaster, 'd5');
    const a = await ingestLandlord(disaster, submission('d5'));
    const b = await ingestLandlord(disaster, submission('d5'));
    const insert = (columns: string, values: string) =>
      pool.query(`INSERT INTO review_decisions (disaster_id, actor, decision, raw_record_id, ${columns}) VALUES ($1, 'x', 'relisted', '${a.rawRecordId}', ${values})`, [disaster]);
    await expect(insert('result_raw_record_id, note', `'${b.rawRecordId}', 'n'`)).rejects.toThrow(/review_decisions_shape_check/);
    await expect(insert('unit_id, note', `'${unitId}', 'n'`)).rejects.toThrow(/review_decisions_shape_check/);
    await expect(insert('result_raw_record_id, unit_id', `'${b.rawRecordId}', '${unitId}'`)).rejects.toThrow(/review_decisions_shape_check/);
    await expect(insert('result_raw_record_id, unit_id, note', `'${a.rawRecordId}', '${unitId}', 'n'`)).rejects.toThrow(/review_decisions_shape_check/);
    await expect(insert('result_raw_record_id, unit_id, note, placed_lat, placed_lon', `'${b.rawRecordId}', '${unitId}', 'n', 35, -90`)).rejects.toThrow(/review_decisions_shape_check/);
  });

  it('refuses a same-unit decision without its unit, and a different-unit decision with one', async () => {
    const disaster = await newDisaster();
    const first = await ingestLandlord(disaster, submission('d7', { address: elm(300, 'Apt 2') }));
    const a = await ingestFeed(disaster, elmFeed('D-7', 300, { UnitNumber: '2', Latitude: 35.004 }));
    const b = await ingestFeed(disaster, elmFeed('D-7', 300, { UnitNumber: '2', Latitude: 35.004 }));
    const insert = (decision: string, columns: string, values: string) =>
      pool.query(`INSERT INTO review_decisions (disaster_id, actor, decision, raw_record_id, ${columns}) VALUES ($1, 'x', '${decision}', '${a.rawRecordId}', ${values})`, [disaster]);
    await expect(insert('same_unit', 'result_raw_record_id, note', `'${b.rawRecordId}', 'n'`)).rejects.toThrow(/review_decisions_shape_check/);
    await expect(insert('same_unit', 'result_raw_record_id, unit_id', `'${b.rawRecordId}', '${first.unitId}'`)).rejects.toThrow(/review_decisions_shape_check/);
    await expect(insert('same_unit', 'unit_id, note', `'${first.unitId}', 'n'`)).rejects.toThrow(/review_decisions_shape_check/);
    await expect(insert('different_unit', 'result_raw_record_id, unit_id, note', `'${b.rawRecordId}', '${first.unitId}', 'n'`)).rejects.toThrow(/review_decisions_shape_check/);
    await expect(insert('different_unit', 'result_raw_record_id', `'${b.rawRecordId}'`)).rejects.toThrow(/review_decisions_shape_check/);
    await expect(insert('different_unit', 'note', `'n'`)).rejects.toThrow(/review_decisions_shape_check/);
    await expect(insert('some_other', 'note', `'n'`)).rejects.toThrow(/review_decisions_decision_check/);
  });

  it('keeps what was said to be a different unit: no change, no removal, once per record and unit', async () => {
    const disaster = await newDisaster();
    const first = await ingestLandlord(disaster, submission('d8', { address: elm(310, 'Apt 2') }));
    const far = await ingestFeed(disaster, elmFeed('D-8', 310, { UnitNumber: '2', Latitude: 35.004 }));
    await asReviewer(disaster, (s) => differentUnitRecord(s, far.rawRecordId, [first.unitId!], 'Different.'));
    await expect(asReviewer(disaster, (s) => s.client.query("UPDATE unit_distinctions SET actor = 'changed'"))).rejects.toThrow();
    await expect(asReviewer(disaster, (s) => s.client.query('DELETE FROM unit_distinctions'))).rejects.toThrow();
    await expect(pool.query("UPDATE unit_distinctions SET actor = 'changed'")).rejects.toThrow();
    await expect(pool.query('DELETE FROM unit_distinctions')).rejects.toThrow();
    await expect(pool.query('TRUNCATE unit_distinctions')).rejects.toThrow();
    await expect(pool.query(
      `INSERT INTO unit_distinctions (disaster_id, unit_id, source_id, source_ref, raw_record_id, actor) VALUES ($1, $2, $3, 'D-8', $4, 'x')`,
      [disaster, first.unitId, feedSource, far.rawRecordId],
    )).rejects.toThrow(/already said to be a different unit/);
    const other = await newDisaster();
    expect(await as('reviewer', other, async (s) => (await s.client.query('SELECT 1 FROM unit_distinctions')).rowCount)).toBe(0);
    await expect(as('reviewer', other, (s) => s.client.query(
      `INSERT INTO unit_distinctions (disaster_id, unit_id, source_id, source_ref, raw_record_id, actor) VALUES ($1, $2, $3, 'D-8-B', $4, 'x')`,
      [disaster, first.unitId, feedSource, far.rawRecordId],
    ))).rejects.toThrow(/row-level security/);
  });

  it('refuses a unit whose location source and geocoder fields disagree', async () => {
    const disaster = await newDisaster();
    const { unitId } = await ingestLandlord(disaster, submission('d5'));
    await expect(pool.query("UPDATE units SET location_source = 'reviewer_placed', geocode_rating = 0, geocode_matched_address = 'x', geocode_data = 'y' WHERE id = $1", [unitId])).rejects.toThrow(/units_geocode_fields_check/);
    await expect(pool.query("UPDATE units SET location_source = 'geocoded' WHERE id = $1", [unitId])).rejects.toThrow(/units_geocode_fields_check/);
    await expect(pool.query("UPDATE units SET location_source = 'guessed' WHERE id = $1", [unitId])).rejects.toThrow(/units_(location_source|geocode_fields)_check/);
  });

  it("refuses a decision that points at another disaster's record", async () => {
    const mine = await newDisaster(false);
    const theirs = await newDisaster(false);
    const record = await ingestLandlord(theirs, submission('d3'));
    await expect(
      pool.query("INSERT INTO review_decisions (disaster_id, actor, decision, raw_record_id, note) VALUES ($1, 'x', 'closed', $2, 'n')", [mine, record.rawRecordId]),
    ).rejects.toThrow(/foreign key/);
  });
});

describe('what the database itself refuses about a link', () => {
  it('lets nobody remove a link except together with the record of its separation, and never the one a unit was registered from', async () => {
    const disaster = await newDisaster();
    const first = await ingestLandlord(disaster, submission('g1', { address: elm(700) }));
    await ingestFeed(disaster, fullFeed('G-1', 700));
    const joined = "unit_id = $1 AND source_ref = 'G-1'";
    // The application has no right to delete at all, and the owner is stopped by the table itself.
    await expect(asReviewer(disaster, (s) => s.client.query(`DELETE FROM unit_sources WHERE ${joined}`, [first.unitId]))).rejects.toThrow(/permission denied/);
    await expect(pool.query(`DELETE FROM unit_sources WHERE ${joined}`, [first.unitId])).rejects.toThrow('a link is removed only together with the record of its separation');
    await expect(pool.query("DELETE FROM unit_sources WHERE unit_id = $1 AND source_ref = 'g1'", [first.unitId])).rejects.toThrow(/was registered from this record; its link is never removed/);
    await expect(pool.query('TRUNCATE unit_sources CASCADE')).rejects.toThrow();
    // A separation written in one transaction does not let a later one remove the link.
    await pool.query(
      `INSERT INTO unit_source_separations (disaster_id, unit_id, source_id, source_ref, link, actor)
       SELECT l.disaster_id, l.unit_id, l.source_id, l.source_ref, to_jsonb(l), 'x' FROM unit_sources l WHERE ${joined}`,
      [first.unitId],
    );
    await expect(pool.query(`DELETE FROM unit_sources WHERE ${joined}`, [first.unitId])).rejects.toThrow('a link is removed only together with the record of its separation');
    expect(await count('unit_sources WHERE unit_id = $1', [first.unitId])).toBe(2);
  });

  it('keeps separations as they were written, and lets the application write one only by separating', async () => {
    const disaster = await newDisaster();
    const other = await newDisaster();
    const first = await ingestLandlord(disaster, submission('g2', { address: elm(710) }));
    await ingestFeed(disaster, fullFeed('G-2', 710));
    const call = (where: string, unit: string, ref: string) =>
      asReviewer(where, (s) => s.client.query('SELECT separate_unit_source($1, $2, $3, $4)', [unit, feedSource, ref, 'reviewer']));

    await expect(asReviewer(disaster, (s) => s.client.query(
      `INSERT INTO unit_source_separations (disaster_id, unit_id, source_id, source_ref, link, actor) VALUES ($1, $2, $3, 'G-2', '{}', 'x')`, [disaster, first.unitId, feedSource],
    ))).rejects.toThrow(/permission denied/);
    // The function works only inside the caller's own disaster, and not at all without one.
    await expect(call(other, first.unitId!, 'G-2')).rejects.toThrow(/is not linked to unit/);
    await expect(pool.query('SELECT separate_unit_source($1, $2, $3, $4)', [first.unitId, feedSource, 'G-2', 'x'])).rejects.toThrow('no disaster is set for this transaction');
    await expect(call(disaster, first.unitId!, 'g2')).rejects.toThrow(/is not linked to unit/);
    await expect(asReviewer(disaster, (s) => s.client.query('SELECT separate_unit_source($1, $2, $3, $4)', [first.unitId, landlordSource, 'g2', 'reviewer'])))
      .rejects.toThrow(/was registered from this record/);
    await expect(asReviewer(disaster, (s) => s.client.query('SELECT separate_unit_source($1, $2, $3, $4)', [first.unitId, feedSource, 'G-2', '  '])))
      .rejects.toThrow(/actor_check/);
    expect(await count('unit_source_separations WHERE disaster_id = $1', [disaster])).toBe(0);
    expect(await count('unit_sources WHERE unit_id = $1', [first.unitId])).toBe(2);

    await asReviewer(disaster, (s) => separateRecord(s, first.unitId!, feedSource, 'G-2', 'Different dwelling.'));
    await expect(asReviewer(disaster, (s) => s.client.query("UPDATE unit_source_separations SET actor = 'changed'"))).rejects.toThrow();
    await expect(pool.query("UPDATE unit_source_separations SET actor = 'changed'")).rejects.toThrow();
    await expect(pool.query('DELETE FROM unit_source_separations')).rejects.toThrow();
    await expect(pool.query('TRUNCATE unit_source_separations CASCADE')).rejects.toThrow();
    // Another disaster does not see it.
    expect((await asReviewer(other, (s) => s.client.query('SELECT 1 FROM unit_source_separations'))).rows).toEqual([]);
    expect((await asReviewer(disaster, (s) => s.client.query('SELECT 1 FROM unit_source_separations'))).rows).toHaveLength(1);
  });

  it('refuses a separated decision that names no separation, a separation on any other decision, and two decisions for one separation', async () => {
    const disaster = await newDisaster();
    const first = await ingestLandlord(disaster, submission('g3', { address: elm(720) }));
    await ingestFeed(disaster, fullFeed('G-3', 720));
    await asReviewer(disaster, (s) => separateRecord(s, first.unitId!, feedSource, 'G-3', 'Different dwelling.'));
    const separation = (await separations(first.unitId!))[0].id;
    const insert = (columns: string, values: string) =>
      pool.query(`INSERT INTO review_decisions (disaster_id, actor, ${columns}) VALUES ($1, 'x', ${values})`, [disaster]);
    await expect(insert('decision, unit_id, note', `'separated', '${first.unitId}', 'n'`)).rejects.toThrow(/shape_check/);
    await expect(insert('decision, unit_id, separation_id', `'separated', '${first.unitId}', ${separation}`)).rejects.toThrow(/shape_check/);
    await expect(insert('decision, separation_id, note', `'separated', ${separation}, 'n'`)).rejects.toThrow(/shape_check/);
    await expect(insert('decision, unit_id, note, separation_id', `'restored', '${first.unitId}', 'n', ${separation}`)).rejects.toThrow(/shape_check/);
    await expect(insert('decision, unit_id, separation_id, note', `'separated', '${first.unitId}', ${separation}, 'n'`)).rejects.toThrow(/review_decisions_once_per_separation/);
    await expect(insert('decision, unit_id, separation_id, note', `'separated', '${first.unitId}', 999999, 'n'`)).rejects.toThrow(/foreign key/);
    expect(await count('review_decisions WHERE disaster_id = $1', [disaster])).toBe(1);
  });
});

describe('taking a record off a unit on the screen', () => {
  let disaster: string;
  let test: TestScreen;
  let failures: unknown[];
  let unitId: string;
  let aloneId: string;

  const get = (pathname: string) => test.browser.get(pathname);
  const post = (pathname: string, fields: Record<string, string>) => test.browser.post(pathname, fields);
  const token = () => test.browser.formToken(`/units/${unitId}`);
  const link = () => `${feedSource}:TS-1`;

  beforeAll(async () => {
    disaster = await newDisaster();
    unitId = (await ingestLandlord(disaster, submission('ts1', { address: elm(800) }))).unitId!;
    await ingestFeed(disaster, fullFeed('TS-1', 800));
    aloneId = (await ingestLandlord(disaster, submission('ts2', { address: elm(802) }))).unitId!;
    failures = [];
    test = await startTestScreen(pool, disaster, { screen: { onError: (e) => failures.push(e) } });
  });
  afterAll(async () => { await test?.close(); });

  it('offers the form only where a record can be taken off, naming that record', async () => {
    const page = await (await get(`/units/${unitId}`)).text();
    expect(page).toContain(`action="/units/${unitId}/separate"`);
    expect(page).toContain(`name="link" value="${link()}" required checked> synthetic-reso-feed (TS-1)`);
    expect(page.match(/name="link"/g)).toHaveLength(1);
    expect(await (await get(`/units/${aloneId}`)).text()).not.toContain('/separate"');
  });

  it('refuses the form without the token, without a reason, and without a record that is joined to the unit', async () => {
    expect((await post(`/units/${unitId}/separate`, { link: link(), note: 'Different dwelling.' })).status).toBe(403);
    const blank = await post(`/units/${unitId}/separate`, { csrf: await token(), link: link(), note: '  ' });
    expect(blank.status).toBe(409);
    expect(await blank.text()).toContain('A reason is required.');
    for (const bad of ['', 'TS-1', `${feedSource}:`, `not-a-source:TS-1`, `${feedSource}TS-1`]) {
      const res = await post(`/units/${unitId}/separate`, { csrf: await token(), link: bad, note: 'Kept reason.' });
      expect(res.status).toBe(409);
      const page = await res.text();
      expect(page).toContain('Choose the record to take off this unit.');
      expect(page).toContain('Kept reason.');
    }
    const registering = await post(`/units/${unitId}/separate`, { csrf: await token(), link: `${landlordSource}:ts1`, note: 'Kept reason.' });
    expect(registering.status).toBe(409);
    expect(await registering.text()).toContain('The unit was registered from this record');
    const notJoined = await post(`/units/${aloneId}/separate`, { csrf: await token(), link: link(), note: 'Kept reason.' });
    expect(notJoined.status).toBe(409);
    expect(await notJoined.text()).toContain('That record is not joined to this unit.');
    expect((await post('/units/00000000-0000-4000-8000-000000000000/separate', { csrf: await token(), link: link(), note: 'x' })).status).toBe(404);
    expect(await count('unit_sources WHERE unit_id = $1', [unitId])).toBe(2);
    expect(await count('review_decisions WHERE disaster_id = $1', [disaster])).toBe(0);
  });

  it('takes the record off under the name of whoever is signed in, then shows the unit with the decision', async () => {
    const res = await post(`/units/${unitId}/separate`, { csrf: await token(), link: link(), note: 'The feed listing is the cottage behind the house.' });
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe(`/units/${unitId}?notice=separated`);
    const page = await (await get(`/units/${unitId}?notice=separated`)).text();
    expect(page).toContain('The record was taken off this unit');
    expect(page).toMatch(/Took the record synthetic-reso-feed \(TS-1\) off a <a href="\/units\/[0-9a-f-]+">unit<\/a> it had been joined to, and ran it through intake as a unit of its own \(<a href="\/records\/[0-9a-f-]+">result<\/a>\)/);
    expect(page).toContain('The feed listing is the cottage behind the house.');
    expect(page).not.toContain('/separate"');
    expect(await count('unit_sources WHERE unit_id = $1', [unitId])).toBe(1);
    expect((await separations(unitId))[0]).toMatchObject({ source_ref: 'TS-1', actor: test.actor });
    expect(await count('units WHERE disaster_id = $1', [disaster])).toBe(3);
    const decisions = await (await get('/decisions')).text();
    expect(decisions).toContain('Took the record synthetic-reso-feed (TS-1)');
    expect(failures).toEqual([]);
  });
});

describe('the screen', () => {
  let disaster: string;
  let test: TestScreen;
  let screen: TestScreen['screen'];
  let failures: unknown[];
  let rejectedId: string;
  let unitId: string;

  const get = (pathname: string, headers: Record<string, string> = {}) => test.browser.get(pathname, headers);
  const post = (pathname: string, fields: Record<string, string>, headers: Record<string, string> = {}) => test.browser.post(pathname, fields, headers);
  const token = () => test.browser.formToken(`/records/${rejectedId}`);

  beforeAll(async () => {
    disaster = await newDisaster();
    rejectedId = (await ingestLandlord(disaster, { submissionId: '<b>bad</b>' })).rawRecordId;
    unitId = (await ingestLandlord(disaster, submission('s1', { propertyUse: 'unknown' }))).unitId!;
    failures = [];
    test = await startTestScreen(pool, disaster, { screen: { onError: (e) => failures.push(e) } });
    screen = test.screen;
  });
  afterAll(async () => { await test?.close(); });

  it('listens on the loopback address only', () => {
    expect(new URL(screen.url).hostname).toBe('127.0.0.1');
  });

  it('shows the queue, with headers that keep the page to itself', async () => {
    const res = await get('/');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(res.headers.get('content-security-policy')).toContain("default-src 'none'");
    expect(res.headers.get('x-frame-options')).toBe('DENY');
    // 'no-referrer' makes a browser send "Origin: null" with the screen's own forms, which are then refused.
    expect(res.headers.get('referrer-policy')).toBe('same-origin');
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    const page = await res.text();
    expect(page).toContain('Records intake rejected (1)');
    expect(page).toContain('Units with no program fit (1)');
    expect(page).toContain(`/records/${rejectedId}`);
    expect(page).toContain(`/units/${unitId}`);
  });

  it('serves its stylesheet and the other pages', async () => {
    const css = await get('/style.css');
    expect(css.headers.get('content-type')).toBe('text/css; charset=utf-8');
    expect((await get('/decisions')).status).toBe(200);
    expect((await get(`/units/${unitId}`)).status).toBe(200);
    const record = await (await get(`/records/${rejectedId}`)).text();
    expect(record).not.toContain('<b>bad</b>');
  });

  it('answers 404 for what is not there, without failing', async () => {
    for (const p of ['/nope', '/records/not-a-uuid', `/records/${unitId}`, `/units/${rejectedId}`, '/records/../../etc/passwd']) {
      expect((await get(p)).status).toBe(404);
    }
    expect(failures).toEqual([]);
  });

  it('refuses a request that names another host', async () => {
    // fetch will not send a false Host header, so this request is made by hand.
    const status = await new Promise<number>((resolve, reject) => {
      const url = new URL(screen.url);
      request({ host: url.hostname, port: url.port, path: '/', headers: { Host: 'evil.example' } }, (res) => {
        res.resume();
        resolve(res.statusCode!);
      }).on('error', reject).end();
    });
    expect(status).toBe(421);
  });

  it('refuses a form without the token, with a wrong one, or from another site, and changes nothing', async () => {
    const good = await token();
    const target = `/records/${rejectedId}/close`;
    expect((await post(target, { note: 'x' })).status).toBe(403);
    expect((await post(target, { note: 'x', csrf: 'wrong' })).status).toBe(403);
    expect((await post(target, { note: 'x', csrf: good }, { Origin: 'https://evil.example' })).status).toBe(403);
    expect((await post(target, { note: 'x', csrf: good }, { 'Sec-Fetch-Site': 'cross-site' })).status).toBe(403);
    expect(await count('review_decisions WHERE disaster_id = $1', [disaster])).toBe(0);
  });

  it('refuses a form longer than it accepts', async () => {
    const res = await post(`/records/${rejectedId}/close`, { csrf: await token(), note: 'x'.repeat(20_000) });
    expect(res.status).toBe(413);
    expect(await count('review_decisions WHERE disaster_id = $1', [disaster])).toBe(0);
  });

  it('shows the reason and keeps what was typed when a decision is refused', async () => {
    const res = await post(`/units/${unitId}/program-fit`, { csrf: await token(), fit: 'direct_lease', note: '  ' });
    expect(res.status).toBe(409);
    expect(await res.text()).toContain('A reason is required.');
    const bad = await post(`/units/${unitId}/program-fit`, { csrf: await token(), fit: 'undetermined', note: 'Kept text' });
    expect(bad.status).toBe(409);
    expect(await bad.text()).toContain('>Kept text</textarea>');
    const unreadable = await post(`/records/${rejectedId}/retry`, { csrf: await token() });
    expect(unreadable.status).toBe(409);
    expect(await unreadable.text()).toContain('still cannot be read');
  });

  it('records a decision under the name and account of whoever is signed in, then sends the reviewer on', async () => {
    const fit = await post(`/units/${unitId}/program-fit`, { csrf: await token(), fit: 'direct_lease', note: 'Corporate apartment.' }, { Origin: screen.url.slice(0, -1) });
    expect(fit.status).toBe(303);
    expect(fit.headers.get('location')).toBe(`/units/${unitId}?notice=fit`);
    expect(await (await get(`/units/${unitId}?notice=fit`)).text()).toContain('The program fit was set.');
    expect(await (await get(`/units/${unitId}?notice=%3Cscript%3E`)).text()).not.toContain('<script');

    const close = await post(`/records/${rejectedId}/close`, { csrf: await token(), note: 'Not a real submission.' });
    expect(close.status).toBe(303);
    expect(close.headers.get('location')).toBe('/?notice=closed');
    const decisions = await pool.query('SELECT decision, actor FROM review_decisions WHERE disaster_id = $1 ORDER BY id', [disaster]);
    expect(decisions.rows).toEqual([{ decision: 'program_fit', actor: test.actor }, { decision: 'closed', actor: test.actor }]);
    const queue = await (await get('/')).text();
    expect(queue).toContain('Records intake rejected (0)');
    expect(queue).toContain('Units with no program fit (0)');
    expect(failures).toEqual([]);
  });

  it('refuses methods it has no use for', async () => {
    const res = await fetch(new URL('/', screen.url), { method: 'DELETE' });
    expect(res.status).toBe(405);
  });
});

describe('placing a record on the screen', () => {
  let disaster: string;
  let test: TestScreen;
  let failures: unknown[];
  let recordId: string;

  const get = (pathname: string) => test.browser.get(pathname);
  const post = (pathname: string, fields: Record<string, string>) => test.browser.post(pathname, fields);
  const token = () => test.browser.formToken(`/records/${recordId}`);

  beforeAll(async () => {
    disaster = await newDisaster();
    recordId = (await unplaced(disaster, 'sp1')).rawRecordId;
    failures = [];
    test = await startTestScreen(pool, disaster, { screen: { onError: (e) => failures.push(e), ...tools() } });
  });
  afterAll(async () => { await test?.close(); });

  it('offers the form on a record that has an address and no location', async () => {
    const page = await (await get(`/records/${recordId}`)).text();
    expect(page).toContain(`action="/records/${recordId}/place"`);
    expect(page).toContain('Check this location</button>');
  });

  it('refuses the form without the token', async () => {
    expect((await post(`/records/${recordId}/place`, { ...HERE, confirm: 'yes' })).status).toBe(403);
    expect(await count('review_decisions WHERE disaster_id = $1', [disaster])).toBe(0);
  });

  it('shows the reason and keeps what was typed when the location is refused', async () => {
    const res = await post(`/records/${recordId}/place`, { csrf: await token(), ...HERE, lat: '35.01' });
    expect(res.status).toBe(409);
    const page = await res.text();
    expect(page).toContain('Latitude needs at least 4 decimal places');
    expect(page).toContain('value="35.01"');
    expect(page).toContain('value="-90.0456"');
    expect(page).toContain(`>${HERE.note}</textarea>`);
    // Confirming does not get round a refusal.
    expect((await post(`/records/${recordId}/place`, { csrf: await token(), ...HERE, lat: '35.01', confirm: 'yes' })).status).toBe(409);
    expect(await count('review_decisions WHERE disaster_id = $1', [disaster])).toBe(0);
  });

  it('shows what is at the point before anything changes, then places the record once confirmed', async () => {
    const preview = await post(`/records/${recordId}/place`, { csrf: await token(), ...HERE });
    expect(preview.status).toBe(200);
    const page = await preview.text();
    expect(page).toContain('Nothing has changed yet');
    expect(page).toContain('Synthetic County');
    expect(page).toContain('Oak St (14 m)');
    expect(page).toContain('name="confirm" value="yes"');
    expect(await count('raw_records WHERE disaster_id = $1', [disaster])).toBe(1);
    expect(await count('review_decisions WHERE disaster_id = $1', [disaster])).toBe(0);

    const done = await post(`/records/${recordId}/place`, { csrf: await token(), ...HERE, confirm: 'yes' });
    expect(done.status).toBe(303);
    const to = done.headers.get('location')!;
    expect(to).toMatch(/^\/records\/[0-9a-f-]{36}\?notice=placed$/);
    const result = await (await get(to)).text();
    expect(result).toContain('with the location you gave');
    expect(result).toContain(`Placed on the map by hand at 35.0123, -90.0456 by ${test.actor}.`);
    const decisions = await pool.query('SELECT decision, actor, placed_lat, placed_lon FROM review_decisions WHERE disaster_id = $1', [disaster]);
    expect(decisions.rows).toEqual([{ decision: 'placed', actor: test.actor, placed_lat: 35.0123, placed_lon: -90.0456 }]);
    expect(await (await get('/decisions')).text()).toContain('Gave the map location 35.0123, -90.0456');
    const old = await (await get(`/records/${recordId}`)).text();
    expect(old).not.toContain('<form class="decision"');
    expect(failures).toEqual([]);
  });

  it('says so, and changes nothing, on a screen started without street data', async () => {
    const other = await newDisaster();
    const id = (await unplaced(other, 'sp2')).rawRecordId;
    const bare = await startTestScreen(pool, other, { screen: { onError: (e) => failures.push(e) } });
    try {
      const page = await (await bare.browser.get(`/records/${id}`)).text();
      expect(page).toContain('started without street data');
      const csrf = /name="csrf" value="([^"]+)"/.exec(page)![1]!;
      const res = await bare.browser.post(`/records/${id}/place`, { csrf, ...HERE, confirm: 'yes' });
      expect(res.status).toBe(409);
      expect(await count('review_decisions WHERE disaster_id = $1', [other])).toBe(0);
    } finally {
      await bare.close();
    }
  });
});

/** A unit its owner entered and a feed joined a day later, paused by the feed saying it is gone `goneAfterDays` days in. */
async function pausedUnit(disasterId: string, n: number, goneAfterDays = 2): Promise<string> {
  const address = { line1: `${n} Birch Road`, city: 'Exampleville', state: 'TN', postalCode: '38000' };
  const record = syntheticResoRecord(1, { ListingKey: `PZ-${n}`, StreetNumber: String(n), StreetName: 'Birch', StreetSuffix: 'Rd', Latitude: 35, Longitude: -90 });
  const unitId = (await ingestLandlord(disasterId, submission(`pz${n}`, { address }))).unitId!;
  await ingestFeed(disasterId, record, new Date(NOW.getTime() + DAY));
  const gone = await ingestFeed(disasterId, { ...record, StandardStatus: 'Closed' }, new Date(NOW.getTime() + goneAfterDays * DAY));
  if (gone.outcome !== 'paused' || gone.unitId !== unitId) throw new Error(`test setup: expected a pause, got ${gone.outcome}: ${gone.detail}`);
  return unitId;
}

describe('restoring a paused unit', () => {
  it('lists paused units, longest unanswered first, with who said so and whether the landlord has been asked', async () => {
    const disaster = await newDisaster();
    const later = await pausedUnit(disaster, 902, 3);
    const earlier = await pausedUnit(disaster, 901, 2);
    const noContact = (await ingestFeed(disaster, syntheticResoRecord(3, { ListAgentEmail: null }))).unitId!;
    expect(await ingestFeed(disaster, syntheticResoRecord(3, { ListAgentEmail: null, StandardStatus: 'Closed' }), new Date(NOW.getTime() + 4 * DAY)))
      .toMatchObject({ outcome: 'paused', unitId: noContact });
    await ingestLandlord(disaster, submission('pz-available'));
    const askAt = new Date(NOW.getTime() + 4 * DAY + 1000);
    const asked = await as('scheduler', disaster, (s) => requestDueConfirmations(s, DEFAULT_VACANCY_REQUEST_POLICY, askAt));
    expect(asked.map((r) => r.unitId)).toEqual(expect.arrayContaining([earlier, later]));
    expect(asked.map((r) => r.unitId)).not.toContain(noContact);

    const list = await asReviewer(disaster, (s) => listPausedUnits(s, 50, askAt));
    expect(list.total).toBe(3);
    expect(list.units).toMatchObject([
      { id: earlier, saidGoneAt: new Date(NOW.getTime() + 2 * DAY), goneSources: ['synthetic-reso-feed'], stillOffering: 1, lastConfirmedAt: NOW, asked: true, noContact: false },
      { id: later, saidGoneAt: new Date(NOW.getTime() + 3 * DAY), asked: true, noContact: false },
      { id: noContact, saidGoneAt: new Date(NOW.getTime() + 4 * DAY), goneSources: ['synthetic-reso-feed'], stillOffering: 0, asked: false, noContact: true },
    ]);
    // Once the request has run out unanswered, nobody is being asked.
    const afterExpiry = await asReviewer(disaster, (s) => listPausedUnits(s, 50, new Date(askAt.getTime() + 30 * DAY)));
    expect(afterExpiry.units.map((u) => u.asked)).toEqual([false, false, false]);
    expect((await asReviewer(disaster, (s) => listPausedUnits(s, 1, askAt)))).toMatchObject({ total: 3, units: [{ id: earlier }] });
    const other = await newDisaster();
    expect(await asReviewer(other, (s) => listPausedUnits(s))).toEqual({ total: 0, units: [] });
  });

  it('puts the unit back on offer on a person\'s word, and keeps who, why and what was answered', async () => {
    const disaster = await newDisaster();
    const unitId = await pausedUnit(disaster, 911);
    const confirmed = (await unitRow(unitId)).last_confirmed_at;
    await asReviewer(disaster, (s) => restoreUnit(s, unitId, '  Owner confirmed by phone.  '));
    // A reviewer's word is not the landlord's confirmation: that date does not move.
    expect(await unitRow(unitId)).toMatchObject({ status: 'available', unanswered_gone_at: null, last_confirmed_at: confirmed });
    expect((await statusEvents(unitId)).at(-1)).toMatchObject({
      from_status: 'paused', to_status: 'available', reason: 'restored in review: Owner confirmed by phone.', actor: 'reviewer',
    });
    const decisions = await pool.query('SELECT decision, unit_id, raw_record_id, note, actor FROM review_decisions WHERE disaster_id = $1', [disaster]);
    expect(decisions.rows).toEqual([{ decision: 'restored', unit_id: unitId, raw_record_id: null, note: 'Owner confirmed by phone.', actor: 'reviewer' }]);
    expect(await auditRows('review.unit_restored', unitId)).toEqual([
      { actor: 'reviewer', detail: { saidGoneAt: new Date(NOW.getTime() + 2 * DAY).toISOString(), note: 'Owner confirmed by phone.' } },
    ]);
    expect((await asReviewer(disaster, (s) => listPausedUnits(s))).total).toBe(0);
    const shown = await asReviewer(disaster, (s) => listRecentDecisions(s));
    expect(shown[0]).toMatchObject({ decision: 'restored', unitId, note: 'Owner confirmed by phone.' });
    // The source still says the unit is gone, and its link still says so.
    const view = (await asReviewer(disaster, (s) => getUnit(s, unitId)))!;
    expect(view.links[1]).toMatchObject({ sourceRef: 'PZ-911', offered: false });
  });

  it('refuses without a reason, for a unit that is not paused, and for another disaster\'s unit', async () => {
    const disaster = await newDisaster();
    const unitId = await pausedUnit(disaster, 921);
    const available = (await ingestLandlord(disaster, submission('pz-open'))).unitId!;
    const other = await newDisaster();
    await expect(asReviewer(disaster, (s) => restoreUnit(s, unitId, '   '))).rejects.toThrow(/A reason is required/);
    await expect(asReviewer(disaster, (s) => restoreUnit(s, available, 'Why not.'))).rejects.toThrow('The unit is available, not paused. There is nothing to restore.');
    await expect(asReviewer(other, (s) => restoreUnit(s, unitId, 'Wrong disaster.'))).rejects.toThrow(ReviewRefused);
    expect((await unitRow(unitId)).status).toBe('paused');
    expect(await count('review_decisions WHERE disaster_id IN ($1, $2)', [disaster, other])).toBe(0);
  });

  it('is paused again when a source says gone after the restore', async () => {
    const disaster = await newDisaster();
    const unitId = await pausedUnit(disaster, 931);
    await asReviewer(disaster, (s) => restoreUnit(s, unitId, 'Owner confirmed by phone.'));
    const record = syntheticResoRecord(1, { ListingKey: 'PZ-931', StreetNumber: '931', StreetName: 'Birch', StreetSuffix: 'Rd', Latitude: 35, Longitude: -90 });
    await ingestFeed(disaster, record, new Date(NOW.getTime() + 3 * DAY));
    expect((await unitRow(unitId)).status).toBe('available');
    expect(await ingestFeed(disaster, { ...record, StandardStatus: 'Closed' }, new Date(NOW.getTime() + 4 * DAY))).toMatchObject({ outcome: 'paused', unitId });
  });

  it('is a decision the database holds to its shape', async () => {
    const disaster = await newDisaster();
    const unitId = await pausedUnit(disaster, 941);
    const insert = (columns: string, values: string, params: unknown[]) =>
      pool.query(`INSERT INTO review_decisions (disaster_id, decision, actor, ${columns}) VALUES ($1, 'restored', 'reviewer', ${values})`, [disaster, ...params]);
    await expect(insert('unit_id', '$2', [unitId])).rejects.toThrow(/review_decisions_shape_check/);
    await expect(insert('note', '$2', ['No unit.'])).rejects.toThrow(/review_decisions_shape_check/);
    await expect(insert('unit_id, note, program_fit_to', '$2, $3, $4', [unitId, 'Note.', 'direct_lease'])).rejects.toThrow(/review_decisions_shape_check/);
  });
});

describe('restoring a unit on the screen', () => {
  let disaster: string;
  let test: TestScreen;
  let failures: unknown[];
  let unitId: string;
  let availableId: string;

  const get = (pathname: string) => test.browser.get(pathname);
  const post = (pathname: string, fields: Record<string, string>) => test.browser.post(pathname, fields);
  const token = () => test.browser.formToken(`/units/${unitId}`);

  beforeAll(async () => {
    disaster = await newDisaster();
    unitId = await pausedUnit(disaster, 951);
    availableId = (await ingestLandlord(disaster, submission('pz-s-open'))).unitId!;
    failures = [];
    test = await startTestScreen(pool, disaster, { screen: { onError: (e) => failures.push(e) } });
  });
  afterAll(async () => { await test?.close(); });

  it('lists the paused unit on the queue and offers the form on its page only', async () => {
    const queue = await (await get('/')).text();
    expect(queue).toContain('Units paused because a source said they are gone (1)');
    expect(queue).toContain(`/units/${unitId}`);
    const page = await (await get(`/units/${unitId}`)).text();
    expect(page).toContain(`action="/units/${unitId}/restore"`);
    expect(page).toContain('Said gone, not yet answered');
    expect(await (await get(`/units/${availableId}`)).text()).not.toContain('/restore"');
  });

  it('refuses the form without the token, without a reason, and for a unit that is not paused', async () => {
    expect((await post(`/units/${unitId}/restore`, { note: 'Owner by phone.' })).status).toBe(403);
    const blank = await post(`/units/${unitId}/restore`, { csrf: await token(), note: '  ' });
    expect(blank.status).toBe(409);
    expect(await blank.text()).toContain('A reason is required.');
    const notPaused = await post(`/units/${availableId}/restore`, { csrf: await token(), note: 'Owner by phone.' });
    expect(notPaused.status).toBe(409);
    expect(await notPaused.text()).toContain('The unit is available, not paused. There is nothing to restore.');
    expect((await post('/units/00000000-0000-4000-8000-000000000000/restore', { csrf: await token(), note: 'Owner by phone.' })).status).toBe(404);
    expect((await unitRow(unitId)).status).toBe('paused');
    expect(await count('review_decisions WHERE disaster_id = $1', [disaster])).toBe(0);
  });

  it('restores the unit under the name and account of whoever is signed in, then shows the result', async () => {
    const res = await post(`/units/${unitId}/restore`, { csrf: await token(), note: 'Owner by phone.' });
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe(`/units/${unitId}?notice=restored`);
    const page = await (await get(`/units/${unitId}?notice=restored`)).text();
    expect(page).toContain('<td>paused to available</td><td>restored in review: Owner by phone.</td>');
    expect(page).not.toContain('/restore"');
    expect(await unitRow(unitId)).toMatchObject({ status: 'available', unanswered_gone_at: null });
    expect((await statusEvents(unitId)).at(-1)).toMatchObject({ to_status: 'available', actor: test.actor });
    expect(await (await get('/')).text()).toContain('Units paused because a source said they are gone (0)');
    expect((await get('/decisions')).status).toBe(200);
    expect(failures).toEqual([]);
  });
});

describe('relisting a unit on the screen', () => {
  let disaster: string;
  let test: TestScreen;
  let failures: unknown[];
  let unitId: string;
  let recordId: string;

  const get = (pathname: string) => test.browser.get(pathname);
  const post = (pathname: string, fields: Record<string, string>) => test.browser.post(pathname, fields);
  const token = () => test.browser.formToken(`/records/${recordId}`);

  beforeAll(async () => {
    disaster = await newDisaster();
    unitId = await withdrawnUnit(disaster, 'sr1');
    recordId = (await ingestLandlord(disaster, submission('sr1', { monthlyRentDollars: 1000 }))).rawRecordId;
    failures = [];
    test = await startTestScreen(pool, disaster, { screen: { onError: (e) => failures.push(e) } });
  });
  afterAll(async () => { await test?.close(); });

  it('offers the form with why the unit is withdrawn, and shows the unit its status history', async () => {
    const page = await (await get(`/records/${recordId}`)).text();
    expect(page).toContain(`action="/records/${recordId}/relist"`);
    expect(page).toContain('landlord reported the unit is no longer vacant (landlord,');
    const unit = await (await get(`/units/${unitId}`)).text();
    expect(unit).toContain('<td>available to withdrawn</td><td>landlord reported the unit is no longer vacant</td>');
  });

  it('refuses the form without the token, and without a reason keeps the unit withdrawn', async () => {
    expect((await post(`/records/${recordId}/relist`, { note: 'Landlord by phone.' })).status).toBe(403);
    const res = await post(`/records/${recordId}/relist`, { csrf: await token(), note: '  ' });
    expect(res.status).toBe(409);
    expect(await res.text()).toContain('A reason is required.');
    expect((await unitRow(unitId)).status).toBe('withdrawn');
    expect(await count('review_decisions WHERE disaster_id = $1', [disaster])).toBe(0);
  });

  it('relists the unit under the name and account of whoever is signed in, then shows the result', async () => {
    const res = await post(`/records/${recordId}/relist`, { csrf: await token(), note: 'Landlord by phone.' });
    expect(res.status).toBe(303);
    const to = res.headers.get('location')!;
    expect(to).toMatch(/^\/records\/[0-9a-f-]{36}\?notice=relisted$/);
    const page = await (await get(to)).text();
    expect(page).toContain('The unit is available again and the record was run through intake.');
    expect(page).toContain('<dt>Outcome</dt><dd>updated</dd>');
    expect(await unitRow(unitId)).toMatchObject({ status: 'available', monthly_rent_cents: 100_000 });
    expect((await statusEvents(unitId)).at(-1)).toMatchObject({ to_status: 'available', actor: test.actor });
    const unit = await (await get(`/units/${unitId}`)).text();
    expect(unit).toContain('<td>withdrawn to available</td><td>relisted in review: Landlord by phone.</td>');
    expect(unit).toContain('Put a withdrawn');
    expect(await (await get(`/records/${recordId}`)).text()).not.toContain('<form class="decision"');
    expect(failures).toEqual([]);
  });
});

describe('same unit or different unit on the screen', () => {
  let disaster: string;
  let test: TestScreen;
  let failures: unknown[];
  let unitId: string;
  let sameId: string;
  let differentId: string;

  const get = (pathname: string) => test.browser.get(pathname);
  const post = (pathname: string, fields: Record<string, string>) => test.browser.post(pathname, fields);
  const token = () => test.browser.formToken(`/records/${sameId}`);

  beforeAll(async () => {
    disaster = await newDisaster();
    unitId = (await ingestLandlord(disaster, submission('ss1', { address: elm(400, 'Apt 2') }))).unitId!;
    sameId = (await ingestFeed(disaster, elmFeed('SS-1', 400, { UnitNumber: '2', Latitude: 35.004 }))).rawRecordId;
    differentId = (await ingestFeed(disaster, elmFeed('SS-2', 400, { UnitNumber: '2', Latitude: 35.006 }))).rawRecordId;
    failures = [];
    test = await startTestScreen(pool, disaster, { screen: { onError: (e) => failures.push(e) } });
  });
  afterAll(async () => { await test?.close(); });

  it('shows the unit beside the record, with both answers', async () => {
    const page = await (await get(`/records/${sameId}`)).text();
    expect(page).toContain('<h3 id="candidates">Units this record may be</h3>');
    expect(page).toContain(`<a href="/units/${unitId}">400 Elm Avenue Apt 2, Exampleville, TN 38000</a>`);
    expect(page).toMatch(/<td>\d+ m apart \(differs\)<\/td>/);
    expect(page).toContain(`action="/records/${sameId}/same-unit"`);
    expect(page).toContain(`<input type="hidden" name="units" value="${unitId}">`);
  });

  it('refuses either form without the token, and changes nothing', async () => {
    expect((await post(`/records/${sameId}/same-unit`, { unit: unitId, note: 'Same.' })).status).toBe(403);
    expect((await post(`/records/${differentId}/different-unit`, { units: unitId, note: 'Different.' })).status).toBe(403);
    expect(await count('review_decisions WHERE disaster_id = $1', [disaster])).toBe(0);
  });

  it('shows the reason and keeps what was typed when an answer is refused', async () => {
    const noReason = await post(`/records/${sameId}/same-unit`, { csrf: await token(), unit: unitId, note: '  ' });
    expect(noReason.status).toBe(409);
    expect(await noReason.text()).toContain('A reason is required.');
    const noUnit = await post(`/records/${sameId}/same-unit`, { csrf: await token(), unit: 'not-a-unit', note: 'Kept same text' });
    expect(noUnit.status).toBe(409);
    const page = await noUnit.text();
    expect(page).toContain('Choose the unit this record is.');
    expect(page).toContain('>Kept same text</textarea>');
    const wrongUnit = await post(`/records/${sameId}/same-unit`, { csrf: await token(), unit: NOBODY, note: 'Same.' });
    expect(wrongUnit.status).toBe(409);
    expect(await wrongUnit.text()).toContain('is not a unit this record could be taken for');

    const noUnits = await post(`/records/${differentId}/different-unit`, { csrf: await token(), note: 'Kept different text' });
    expect(noUnits.status).toBe(409);
    const other = await noUnits.text();
    expect(other).toContain('The form did not say which units were shown.');
    expect(other).toContain('>Kept different text</textarea>');
    const stale = await post(`/records/${differentId}/different-unit`, { csrf: await token(), units: NOBODY, note: 'Different.' });
    expect(stale.status).toBe(409);
    expect(await stale.text()).toContain('have changed since the page was shown');
    expect(await count('review_decisions WHERE disaster_id = $1', [disaster])).toBe(0);
    expect(await count('unit_sources WHERE unit_id = $1', [unitId])).toBe(1);
  });

  it('joins the record under the name and account of whoever is signed in, then shows the result', async () => {
    const res = await post(`/records/${sameId}/same-unit`, { csrf: await token(), unit: unitId, note: 'Landlord by phone.' });
    expect(res.status).toBe(303);
    const to = res.headers.get('location')!;
    expect(to).toMatch(/^\/records\/[0-9a-f-]{36}\?notice=same$/);
    const page = await (await get(to)).text();
    expect(page).toContain('The record was joined to the unit you chose. This is the result.');
    expect(page).toContain(`${test.actor} decided in review that it is the same unit`);
    expect((await linkOf(unitId, 'SS-1')).linked_on.decidedBy).toBe(test.actor);
    const unit = await (await get(`/units/${unitId}`)).text();
    expect(unit).toContain('is the same unit as a');
    expect(await (await get(`/records/${sameId}`)).text()).not.toContain('<form class="decision"');
  });

  it('registers the other record as its own unit, then shows the result', async () => {
    const res = await post(`/records/${differentId}/different-unit`, { csrf: await test.browser.formToken(`/records/${differentId}`), units: unitId, note: 'Building across the creek.' });
    expect(res.status).toBe(303);
    const to = res.headers.get('location')!;
    expect(to).toMatch(/^\/records\/[0-9a-f-]{36}\?notice=different$/);
    const page = await (await get(to)).text();
    expect(page).toContain('<dt>Outcome</dt><dd>accepted</dd>');
    expect(await count('units WHERE disaster_id = $1', [disaster])).toBe(2);
    expect((await pool.query('SELECT actor FROM unit_distinctions WHERE disaster_id = $1', [disaster])).rows).toEqual([{ actor: test.actor }]);
    const decisions = await (await get('/decisions')).text();
    expect(decisions).toContain('is a different unit from every held unit it could be taken for');
    expect(failures).toEqual([]);
  });
});
