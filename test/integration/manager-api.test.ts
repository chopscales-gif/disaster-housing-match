import path from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate } from '../../src/db/migrate.js';
import { createFmrArea } from '../../src/intake/store.js';
import { startManagerApi, type ManagerApi } from '../../src/manager/api.js';
import { issueManagerKey, revokeManagerKey } from '../../src/manager/keys.js';
import { createDisaster, type Box } from '../../src/registry/repository.js';
import { CALENDAR, dropTestDatabase } from '../support/database.js';

/** The manager API (migration 030), against a fresh throwaway database. */
const ADMIN_URL = process.env['DATABASE_URL'] ?? 'postgres://dlth:dlth_local_only@localhost:54417/dlth';
const dbName = `dlth_test_manager_${Date.now()}`;
const AREA: Box = { minLat: 34.8, maxLat: 35.2, minLon: -90.2, maxLon: -89.8 };

let admin: pg.Pool;
let pool: pg.Pool;
let api: ManagerApi;
let count = 0;

async function newDisaster(): Promise<string> {
  count += 1;
  const id = await createDisaster(pool, { declarationNumber: `DR-MGR-${count}`, name: `Synthetic Manager ${count}`, declaredArea: AREA, commutePerimeter: AREA, ...CALENDAR });
  await createFmrArea(pool, { disasterId: id, name: 'Synthetic FMR Area', fiscalYear: 2027, area: AREA, ratesCents: [80_000, 90_000, 110_000, 150_000, 180_000] });
  return id;
}
const unit = (id: string, n: number, overrides: Record<string, unknown> = {}) => ({
  id, address: { line1: `${n} Manager Way`, city: 'Exampleville', state: 'TN', postalCode: '38000' }, location: { lat: 35 + n / 10_000, lon: -90 },
  bedrooms: 2, monthlyRentDollars: 1100, petsAllowed: [], propertyUse: 'vacation_rental', accessibilityAnswers: {},
  contact: { displayName: 'Synthetic Manager', email: 'manager@example.invalid', phone: null, preferredChannel: 'email' }, vacantNow: true, ...overrides,
});
const call = (key: string, method: string, path: string, body?: unknown) =>
  fetch(new URL(path, api.url), { method, headers: { Authorization: `Bearer ${key}`, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });

beforeAll(async () => {
  admin = new pg.Pool({ connectionString: ADMIN_URL });
  await admin.query(`CREATE DATABASE ${dbName}`);
  const url = new URL(ADMIN_URL);
  url.pathname = `/${dbName}`;
  pool = new pg.Pool({ connectionString: url.toString() });
  await migrate(pool, path.resolve(import.meta.dirname, '../../db/migrations'));
  api = await startManagerApi({ pool, port: 0, requestsPerMinute: 20 });
});

afterAll(async () => {
  await api?.close();
  await pool?.end();
  await dropTestDatabase(admin, dbName);
  await admin?.end();
});

describe('keys', () => {
  it('turns away a request with no key, a made-up key, or a revoked one, and keeps only the key\'s hash', async () => {
    const d = await newDisaster();
    const issued = await issueManagerKey(pool, { disasterId: d, sourceName: 'Synthetic PMS A', holder: 'Synthetic Manager A', by: 'Test Owner' });
    expect(issued.key).toMatch(/^dlthm_[A-Za-z0-9_-]{43}$/);
    expect(JSON.stringify((await pool.query('SELECT * FROM manager_api_keys')).rows)).not.toContain(issued.key);
    expect((await fetch(new URL('/v1/units', api.url))).status).toBe(401);
    expect((await call(`dlthm_${'A'.repeat(43)}`, 'GET', '/v1/units')).status).toBe(401);
    expect((await call(issued.key, 'GET', '/v1/units')).status).toBe(200);
    expect(await revokeManagerKey(pool, { keyId: issued.keyId, by: 'Test Owner' })).toBe(true);
    expect((await call(issued.key, 'GET', '/v1/units')).status).toBe(401);
    expect(await revokeManagerKey(pool, { keyId: issued.keyId, by: 'Test Owner' })).toBe(false);
    await expect(pool.query('DELETE FROM manager_api_keys')).rejects.toThrow();
  });
});

describe('sending units', () => {
  let d: string;
  let key: string;
  beforeAll(async () => {
    d = await newDisaster();
    key = (await issueManagerKey(pool, { disasterId: d, sourceName: 'Synthetic PMS B', holder: 'Synthetic Manager B', by: 'Test Owner' })).key;
  });

  it('takes units through intake under the key\'s source, and says where each stands', async () => {
    const res = await call(key, 'POST', '/v1/units', { units: [unit('B-1', 1), unit('B-2', 2), unit('B-3', 3, { bedrooms: 'two' })] });
    expect(res.status).toBe(200);
    const { results } = (await res.json()) as { results: { id: string; result: string; problems?: string[] }[] };
    expect(results.map((r) => [r.id, r.result])).toEqual([['B-1', 'received'], ['B-2', 'received'], ['B-3', 'invalid']]);
    expect(results[2]!.problems!.join(' ')).toMatch(/bedrooms/);
    const records = (await pool.query('SELECT format, outcome FROM raw_records WHERE disaster_id = $1 ORDER BY arrival_no', [d])).rows;
    expect(records).toEqual([{ format: 'manager-sync-v1', outcome: 'accepted' }, { format: 'manager-sync-v1', outcome: 'accepted' }, { format: 'manager-sync-v1', outcome: 'rejected' }]);
    const listed = (await (await call(key, 'GET', '/v1/units')).json()) as { units: { id: string; status: string }[] };
    expect(listed.units.map((u) => u.id)).toEqual(['B-1', 'B-2']);
  });

  it('changes a unit sent again, and withdraws one', async () => {
    const again = (await (await call(key, 'POST', '/v1/units', { units: [unit('B-1', 1, { monthlyRentDollars: 1200 }), unit('B-2', 2)] })).json()) as { results: { result: string }[] };
    expect(again.results.map((r) => r.result)).toEqual(['changed', 'unchanged']);
    const gone = (await (await call(key, 'POST', '/v1/units/withdraw', { ids: ['B-2', 'NOPE'] })).json()) as { results: { id: string; result: string }[] };
    expect(gone.results).toEqual([{ id: 'B-2', result: 'withdrawn' }, { id: 'NOPE', result: 'not_known' }]);
  });

  it('says a unit sent again while it waits for review is still waiting, not unchanged', async () => {
    // Outside every rent area, so intake cannot register it and a person must look.
    const stuck = unit('W-1', 50, { location: { lat: 60, lon: -90 } });
    for (let i = 0; i < 2; i += 1) {
      const sent = (await (await call(key, 'POST', '/v1/units', { units: [stuck] })).json()) as { results: { result: string }[] };
      expect(sent.results.map((r) => r.result)).toEqual(['waiting_for_review']);
    }
  });

  it('pauses a unit missing from a full set', async () => {
    await call(key, 'POST', '/v1/units', { units: [unit('B-4', 4)] });
    // The manager's software reads its list after B-4 was sent. A unit first seen after the list was read is left alone.
    const startedAt = new Date().toISOString();
    const res = await call(key, 'POST', '/v1/full-set', { ids: ['B-1'], startedAt });
    expect(((await res.json()) as { result: string; missing: number })).toMatchObject({ result: 'applied', missing: 1 });
    const paused = (await pool.query("SELECT l.source_ref FROM units u JOIN unit_sources l ON l.unit_id = u.id WHERE u.disaster_id = $1 AND u.status = 'paused'", [d])).rows;
    expect(paused).toEqual([{ source_ref: 'B-4' }]);
  });

  it('refuses a body that is not JSON, too many units, or the same id twice', async () => {
    const plain = await fetch(new URL('/v1/units', api.url), { method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'text/plain' }, body: 'x' });
    expect(plain.status).toBe(415);
    expect((await call(key, 'POST', '/v1/units', { units: Array.from({ length: 501 }, (_, i) => unit(`X-${i}`, i)) })).status).toBe(400);
    expect((await call(key, 'POST', '/v1/units', { units: [unit('D-1', 9), unit('D-1', 9)] })).status).toBe(400);
  });

  it('limits how often one key may call', async () => {
    const other = (await issueManagerKey(pool, { disasterId: d, sourceName: 'Synthetic PMS C', holder: 'Synthetic Manager C', by: 'Test Owner' })).key;
    // A clock that stands still, so all the calls fall in one minute.
    const still = await startManagerApi({ pool, port: 0, requestsPerMinute: 5, clock: () => new Date('2026-11-24T12:00:30Z') });
    try {
      const statuses: number[] = [];
      for (let i = 0; i < 7; i += 1) {
        statuses.push((await fetch(new URL('/v1/units', still.url), { headers: { Authorization: `Bearer ${other}` } })).status);
      }
      expect(statuses).toEqual([200, 200, 200, 200, 200, 429, 429]);
    } finally {
      await still.close();
    }
  });
});
