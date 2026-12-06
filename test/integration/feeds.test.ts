import path from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate } from '../../src/db/migrate.js';
import { createFmrArea } from '../../src/intake/store.js';
import { syntheticResoRecord } from '../../src/intake/synthetic/reso-feed.js';
import { feedConfigSchema, parseFeedConfig, type FeedConfig } from '../../src/feeds/config.js';
import { startLocalResoServer, type LocalResoServer } from '../../src/feeds/local-reso-server.js';
import { runFeed } from '../../src/feeds/run.js';
import { createDataSource, createDisaster, type Box } from '../../src/registry/repository.js';
import { CALENDAR, dropTestDatabase } from '../support/database.js';

/**
 * Fetching a feed from the stand-in RESO Web API into intake, and the
 * drop-out comparison at the end of each run, against a fresh throwaway database.
 */
const ADMIN_URL = process.env['DATABASE_URL'] ?? 'postgres://dlth:dlth_local_only@localhost:54417/dlth';
const dbName = `dlth_test_feeds_${Date.now()}`;
const AREA: Box = { minLat: 34.8, maxLat: 35.2, minLon: -90.2, maxLon: -89.8 };
const SECRET = 'synthetic-secret-for-tests';

let admin: pg.Pool;
let pool: pg.Pool;
let mls: LocalResoServer;
let source: string;
let count = 0;

async function newDisaster(): Promise<string> {
  count += 1;
  const id = await createDisaster(pool, { declarationNumber: `DR-FEED-${count}`, name: `Synthetic Feed ${count}`, declaredArea: AREA, commutePerimeter: AREA, ...CALENDAR });
  await createFmrArea(pool, { disasterId: id, name: 'Synthetic FMR Area', fiscalYear: 2027, area: AREA, ratesCents: [80_000, 90_000, 110_000, 150_000, 180_000] });
  return id;
}
const config = (overrides: Partial<FeedConfig> = {}): FeedConfig => feedConfigSchema.parse({
  sourceId: source, serviceRoot: mls.serviceRoot, tokenUrl: mls.tokenUrl, clientId: 'synthetic-client', clientSecretEnv: 'SYNTHETIC_SECRET',
  filter: "PropertyType eq 'Residential Lease'", pageSize: 3, pauseMs: 0, ...overrides,
});
const listings = (n: number) => Array.from({ length: n }, (_, i) => syntheticResoRecord(i + 1, { ModificationTimestamp: '2026-11-20T12:00:00Z' }));

beforeAll(async () => {
  admin = new pg.Pool({ connectionString: ADMIN_URL });
  await admin.query(`CREATE DATABASE ${dbName}`);
  const url = new URL(ADMIN_URL);
  url.pathname = `/${dbName}`;
  pool = new pg.Pool({ connectionString: url.toString() });
  await migrate(pool, path.resolve(import.meta.dirname, '../../db/migrations'));
  source = await createDataSource(pool, { name: 'synthetic MLS', kind: 'synthetic', sourceClass: 'mls', rawRetentionDays: 30 });
  mls = await startLocalResoServer({ clientId: 'synthetic-client', clientSecret: SECRET });
});

afterAll(async () => {
  await mls?.close();
  await pool?.end();
  await dropTestDatabase(admin, dbName);
  await admin?.end();
});

describe('a run', () => {
  it('reads every page with a bearer token, takes each record in, and applies the full set', async () => {
    const d = await newDisaster();
    mls.setRecords(listings(7));
    mls.failAfterPages(null);
    const before = mls.requests.length;
    const run = await runFeed(pool, d, config(), SECRET);
    expect(run.fetch).toEqual({ complete: true, pages: 3, records: 7 });
    expect(run.outcomes).toEqual({ accepted: 7 });
    expect(run.reconcile?.result).toBe('applied');
    const asked = mls.requests.slice(before);
    expect(asked).toHaveLength(3);
    expect(asked[0]!.filter).toBe("(PropertyType eq 'Residential Lease') and StandardStatus eq 'Active'");
    expect(asked.every((r) => r.authorization?.startsWith('Bearer '))).toBe(true);
    expect((await pool.query('SELECT count(*)::int AS n FROM units WHERE disaster_id = $1', [d])).rows[0].n).toBe(7);
  });

  it('pauses a listing that is no longer in the set, on the next complete run', async () => {
    const d = await newDisaster();
    mls.setRecords(listings(7));
    await runFeed(pool, d, config(), SECRET);
    mls.setRecords(listings(6));
    const run = await runFeed(pool, d, config(), SECRET);
    expect(run.reconcile?.result).toBe('applied');
    expect(run.reconcile?.missing).toBe(1);
    expect(run.outcomes).toEqual({ duplicate: 6 });
    const paused = (await pool.query("SELECT count(*)::int AS n FROM units WHERE disaster_id = $1 AND status = 'paused'", [d])).rows[0].n;
    expect(paused).toBe(1);
  });

  it('pauses nothing when a page fails part way, and keeps what it took in', async () => {
    const d = await newDisaster();
    mls.setRecords(listings(7));
    await runFeed(pool, d, config(), SECRET);
    mls.failAfterPages(1, 503);
    try {
      const run = await runFeed(pool, d, config(), SECRET);
      expect(run.fetch.complete).toBe(false);
      expect(run.fetch).toMatchObject({ pages: 1, records: 3 });
      expect((run.fetch as { reason: string }).reason).toMatch(/page 2 answered 503/);
      expect(run.reconcile?.result).toBe('incomplete');
      expect((await pool.query("SELECT count(*)::int AS n FROM units WHERE disaster_id = $1 AND status = 'paused'", [d])).rows[0].n).toBe(0);
    } finally {
      mls.failAfterPages(null);
    }
  });

  it('records a run with a wrong secret as incomplete, and changes nothing', async () => {
    const d = await newDisaster();
    const run = await runFeed(pool, d, config(), 'wrong-secret');
    expect(run.fetch).toMatchObject({ complete: false, reason: expect.stringMatching(/no token: the token endpoint answered 401/) });
    expect(run.reconcile?.result).toBe('incomplete');
  });

  it('refuses to follow a next page on another site', async () => {
    const d = await newDisaster();
    const elsewhere: typeof fetch = async (input, init) => {
      const res = await fetch(input, init);
      const href = input instanceof Request ? input.url : input instanceof URL ? input.href : input;
      if (href.includes('/odata/Property')) {
        const body = (await res.json()) as Record<string, unknown>;
        return new Response(JSON.stringify({ ...body, '@odata.nextLink': 'https://elsewhere.example/odata/Property?$skip=3' }), { status: 200 });
      }
      return res;
    };
    mls.setRecords(listings(7));
    const run = await runFeed(pool, d, config(), SECRET, { fetchFn: elsewhere });
    expect(run.fetch).toMatchObject({ complete: false, reason: expect.stringMatching(/not the service's own address/) });
  });
});

describe('what may be fetched', () => {
  it('refuses an owner-entry source, and a synthetic source at an address that is not this machine', async () => {
    const d = await newDisaster();
    const owners = await createDataSource(pool, { name: 'owners', kind: 'landlord_entry', sourceClass: 'owner_entry' });
    await expect(runFeed(pool, d, config({ sourceId: owners }), SECRET)).rejects.toThrow(/not a feed/);
    const remote = config({ serviceRoot: 'https://api.example-mls.invalid/odata', tokenUrl: 'https://api.example-mls.invalid/token' });
    await expect(runFeed(pool, d, remote, SECRET)).rejects.toThrow(/Only a licensed feed/);
  });

  it('refuses a configuration with a plain http address that is not this machine, or a secret in it', () => {
    const base = { sourceId: '11111111-1111-4111-8111-111111111111', tokenUrl: 'https://x.invalid/token', clientId: 'c', clientSecretEnv: 'S', filter: 'x' };
    expect(() => parseFeedConfig(JSON.stringify({ ...base, serviceRoot: 'http://x.invalid/odata' }))).toThrow(/https/);
    expect(() => parseFeedConfig(JSON.stringify({ ...base, serviceRoot: 'https://x.invalid/odata', clientSecret: 'oops' }))).toThrow();
  });
});
