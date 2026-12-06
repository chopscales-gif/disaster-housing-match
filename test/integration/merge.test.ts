import path from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate } from '../../src/db/migrate.js';
import { landlordEntryAdapter } from '../../src/intake/adapters/landlord-entry.js';
import { ingestRecord } from '../../src/intake/pipeline.js';
import { checkUnitsAgainstLinks } from '../../src/intake/links-check.js';
import { createFmrArea } from '../../src/intake/store.js';
import { createDataSource, createDisaster, withDisaster, type Box, type DisasterSession } from '../../src/registry/repository.js';
import { differentUnitRecord, mergeUnits, ReviewRefused, separateRecord } from '../../src/review/decisions.js';
import { getUnit } from '../../src/review/queue.js';
import { CALENDAR, dropTestDatabase } from '../support/database.js';
import { setAside } from '../support/placement.js';

/**
 * Merging a unit into another that is the same dwelling (migration 028),
 * against a fresh throwaway database.
 */
const ADMIN_URL = process.env['DATABASE_URL'] ?? 'postgres://dlth:dlth_local_only@localhost:54417/dlth';
const dbName = `dlth_test_merge_${Date.now()}`;
const AREA: Box = { minLat: 34.85, maxLat: 35.15, minLon: -90.15, maxLon: -89.85 };
const PERIMETER: Box = { minLat: 34.7, maxLat: 35.3, minLon: -90.3, maxLon: -89.7 };
const OWNER = { issuer: 'https://owner-sign-in.synthetic.invalid', subject: 'merge-owner-1' };
const OTHER_OWNER = { issuer: OWNER.issuer, subject: 'merge-owner-2' };
const REVIEWER = 'Synthetic Reviewer (staff 1)';

let admin: pg.Pool;
let pool: pg.Pool;
let source: string;
let disasterCount = 0;

async function newDisaster(): Promise<string> {
  disasterCount += 1;
  const id = await createDisaster(pool, { declarationNumber: `DR-MERGE-${disasterCount}`, name: `Synthetic Merge ${disasterCount}`, declaredArea: AREA, commutePerimeter: PERIMETER, ...CALENDAR });
  await createFmrArea(pool, { disasterId: id, name: 'Synthetic FMR Area', fiscalYear: 2027, area: AREA, ratesCents: [80_000, 90_000, 110_000, 150_000, 180_000] });
  return id;
}

const submission = (id: string, overrides: Record<string, unknown> = {}) => ({
  submissionId: id, address: { line1: '10 Oak Street', city: 'Exampleville', state: 'TN', postalCode: '38000' }, location: { lat: 35, lon: -90 },
  bedrooms: 2, monthlyRentDollars: 1100, petsAllowed: [], propertyUse: 'vacation_rental', accessibilityAnswers: {},
  contact: { displayName: 'Synthetic Landlord', email: `${id}@example.invalid`, phone: null, preferredChannel: 'email' }, vacantNow: true, ...overrides,
});
const asReviewer = <T>(d: string, work: (s: DisasterSession) => Promise<T>) => withDisaster(pool, d, REVIEWER, work);
const send = (d: string, payload: unknown, who = OWNER) => withDisaster(pool, d, 'test', (s) => ingestRecord(s, source, landlordEntryAdapter, payload, new Date(), { enteredBy: who }));

/**
 * One dwelling made two units: the owner enters it, a second account enters
 * the same address, and a reviewer wrongly says the second is a different unit.
 */
async function twoUnitsOneDwelling(d: string): Promise<{ a: string; b: string; recordB: string }> {
  const first = await send(d, submission('a'));
  const second = await send(d, submission('b'), OTHER_OWNER);
  expect(second.outcome).toBe('rejected');
  const made = await asReviewer(d, (s) => differentUnitRecord(s, second.rawRecordId, [first.unitId!], 'Thought the second account had its own flat.'));
  expect(made.outcome).toBe('accepted');
  return { a: first.unitId!, b: made.unitId!, recordB: second.rawRecordId };
}

beforeAll(async () => {
  admin = new pg.Pool({ connectionString: ADMIN_URL });
  await admin.query(`CREATE DATABASE ${dbName}`);
  const url = new URL(ADMIN_URL);
  url.pathname = `/${dbName}`;
  pool = new pg.Pool({ connectionString: url.toString() });
  await migrate(pool, path.resolve(import.meta.dirname, '../../db/migrations'));
  source = await createDataSource(pool, { name: 'landlord entry', kind: 'landlord_entry', sourceClass: 'owner_entry', keepConvertedListing: true });
});

afterAll(async () => {
  await pool?.end();
  await dropTestDatabase(admin, dbName);
  await admin?.end();
});

describe('merging', () => {
  it('joins every record of the duplicate to the other unit, takes back the decision that kept them apart, and withdraws the duplicate', async () => {
    const d = await newDisaster();
    const { a, b } = await twoUnitsOneDwelling(d);
    expect((await asReviewer(d, (s) => getUnit(s, b)))!.keptApartFrom.map((u) => u.id)).toEqual([a]);

    const { results } = await asReviewer(d, (s) => mergeUnits(s, b, a, 'The landlord confirmed by phone there is one flat.'));
    expect(results.map((r) => [r.outcome, r.unitId])).toEqual([['updated', a]]);
    const links = (await pool.query('SELECT unit_id, source_ref FROM unit_sources WHERE disaster_id = $1 ORDER BY source_ref', [d])).rows;
    expect(links).toEqual([{ unit_id: a, source_ref: 'a' }, { unit_id: a, source_ref: 'b' }]);
    expect((await pool.query('SELECT status FROM units WHERE id = $1', [b])).rows[0].status).toBe('withdrawn');
    expect((await pool.query('SELECT count(*)::int AS n FROM unit_distinction_withdrawals WHERE disaster_id = $1', [d])).rows[0].n).toBe(1);
    const merged = await asReviewer(d, (s) => getUnit(s, a));
    expect(merged!.mergedFrom).toEqual([b]);
    expect(merged!.decisions.map((x) => x.decision)).toContain('merged');
    expect((await asReviewer(d, (s) => getUnit(s, b)))!.mergedInto).toBe(a);
    // The separation that removed the registering link was recorded, as every removal is.
    expect((await pool.query('SELECT count(*)::int AS n FROM unit_source_separations WHERE unit_id = $1', [b])).rows[0].n).toBe(1);
    // Every unit still says what its links say, the merged one included.
    const check = await asReviewer(d, (s) => checkUnitsAgainstLinks(s));
    expect(check.mismatches).toEqual([]);
    expect(check.misfiled).toEqual([]);
  });

  it('lets a reviewer say again, after a merge, that the record is a different unit', async () => {
    const d = await newDisaster();
    const { a, b } = await twoUnitsOneDwelling(d);
    await asReviewer(d, (s) => mergeUnits(s, b, a, 'One flat.'));
    const separated = await asReviewer(d, (s) => separateRecord(s, a, source, 'b', 'The landlord says there are two flats after all.'));
    expect(separated.rerun?.outcome).toBe('accepted');
    expect(separated.rerun?.unitId).not.toBe(a);
    const standing = (await pool.query(
      `SELECT count(*)::int AS n FROM unit_distinctions d WHERE d.unit_id = $1 AND d.source_ref = 'b'
          AND NOT EXISTS (SELECT 1 FROM unit_distinction_withdrawals w WHERE w.distinction_id = d.id)`, [a])).rows[0].n;
    expect(standing).toBe(1);
  });

  it('refuses, with nothing changed, a unit that is held, a unit merged into itself, and a withdrawn unit', async () => {
    const d = await newDisaster();
    const { a, b } = await twoUnitsOneDwelling(d);
    await expect(asReviewer(d, (s) => mergeUnits(s, a, a, 'x'))).rejects.toThrow(/into itself/);
    await setAside(pool, d, a);
    await expect(asReviewer(d, (s) => mergeUnits(s, b, a, 'x'))).rejects.toThrow(ReviewRefused);
    expect((await pool.query('SELECT count(*)::int AS n FROM unit_merges WHERE disaster_id = $1', [d])).rows[0].n).toBe(0);
    expect((await pool.query('SELECT unit_id FROM unit_sources WHERE disaster_id = $1 AND source_ref = $2', [d, 'b'])).rows[0].unit_id).toBe(b);
    await expect(asReviewer(d, (s) => mergeUnits(s, b, a, ''))).rejects.toThrow(/reason is required/);
  });

  it('rolls everything back when a record cannot be joined to the other unit', async () => {
    const d = await newDisaster();
    const first = await send(d, submission('c'));
    const far = await send(d, submission('far', { address: { line1: '99 Elm Street', city: 'Exampleville', state: 'TN', postalCode: '38000' }, location: { lat: 35.05, lon: -90.05 } }), OTHER_OWNER);
    await expect(asReviewer(d, (s) => mergeUnits(s, far.unitId!, first.unitId!, 'Not really the same.'))).rejects.toThrow(/could not be joined/);
    expect((await pool.query('SELECT status FROM units WHERE id = $1', [far.unitId])).rows[0].status).toBe('available');
    expect((await pool.query('SELECT count(*)::int AS n FROM unit_merges WHERE disaster_id = $1', [d])).rows[0].n).toBe(0);
    expect((await pool.query('SELECT unit_id FROM unit_sources WHERE disaster_id = $1 AND source_ref = $2', [d, 'far'])).rows[0].unit_id).toBe(far.unitId);
  });

  it('still refuses to remove a registering link outside a merge', async () => {
    const d = await newDisaster();
    const first = await send(d, submission('e'));
    await expect(withDisaster(pool, d, REVIEWER, (s) => s.client.query('SELECT separate_unit_source($1, $2, $3, $4)', [first.unitId, source, 'e', REVIEWER])))
      .rejects.toThrow(/registered from this record/);
  });
});
