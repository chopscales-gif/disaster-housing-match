import path from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate } from '../../src/db/migrate.js';
import { assertRestrictedConnection, findDisasterId } from '../../src/db/restricted.js';
import { createDisaster, withDisaster, type Box } from '../../src/registry/repository.js';
import { CALENDAR, dropTestDatabase } from '../support/database.js';

/**
 * Runs against the local Docker database (npm run db:up) in a fresh throwaway
 * database. Roles belong to the whole server, so the logins made here have
 * names no other run uses and are dropped at the end.
 */
const ADMIN_URL = process.env['DATABASE_URL'] ?? 'postgres://dlth:dlth_local_only@localhost:54417/dlth';
const stamp = `${Date.now()}_${process.pid}`;
const dbName = `dlth_test_service_${stamp}`;
const SERVICE = `dlth_test_svc_${stamp}`;
const STRANGER = `dlth_test_stranger_${stamp}`;
const BYPASSER = `dlth_test_bypass_${stamp}`;
const ADMIN_LOGIN = `dlth_test_adm_${stamp}`;
const BOTH = `dlth_test_both_${stamp}`;
const PASSWORD = `only-for-this-test-run-${stamp}`;
const AREA: Box = { minLat: 34.85, maxLat: 35.15, minLon: -90.15, maxLon: -89.85 };
const PERIMETER: Box = { minLat: 34.7, maxLat: 35.3, minLon: -90.3, maxLon: -89.7 };

let admin: pg.Pool;
let owner: pg.Pool;
const pools = new Map<string, pg.Pool>();
let first: string;
let second: string;

function loginAs(role: string): pg.Pool {
  const url = new URL(ADMIN_URL);
  url.pathname = `/${dbName}`;
  url.username = role;
  url.password = PASSWORD;
  const pool = new pg.Pool({ connectionString: url.toString() });
  pools.set(role, pool);
  return pool;
}

beforeAll(async () => {
  admin = new pg.Pool({ connectionString: ADMIN_URL });
  await admin.query(`CREATE DATABASE ${dbName}`);
  const url = new URL(ADMIN_URL);
  url.pathname = `/${dbName}`;
  owner = new pg.Pool({ connectionString: url.toString() });
  await migrate(owner, path.resolve(import.meta.dirname, '../../db/migrations'));
  await admin.query(`CREATE ROLE ${SERVICE} LOGIN PASSWORD '${PASSWORD}' IN ROLE dlth_service`);
  await admin.query(`CREATE ROLE ${STRANGER} LOGIN PASSWORD '${PASSWORD}'`);
  await admin.query(`CREATE ROLE ${BYPASSER} LOGIN BYPASSRLS PASSWORD '${PASSWORD}' IN ROLE dlth_service`);
  await admin.query(`CREATE ROLE ${ADMIN_LOGIN} LOGIN PASSWORD '${PASSWORD}' IN ROLE dlth_admin_service`);
  await admin.query(`CREATE ROLE ${BOTH} LOGIN PASSWORD '${PASSWORD}' IN ROLE dlth_service, dlth_admin_service`);
  first = await createDisaster(owner, { declarationNumber: 'DR-SVC-1', name: 'Synthetic 1', declaredArea: AREA, commutePerimeter: PERIMETER, ...CALENDAR });
  second = await createDisaster(owner, { declarationNumber: 'DR-SVC-2', name: 'Synthetic 2', declaredArea: AREA, commutePerimeter: PERIMETER, ...CALENDAR });
});

afterAll(async () => {
  for (const pool of pools.values()) await pool.end();
  await owner?.end();
  await dropTestDatabase(admin, dbName);
  for (const role of [SERVICE, STRANGER, BYPASSER, ADMIN_LOGIN, BOTH]) await admin?.query(`DROP ROLE IF EXISTS ${role}`);
  await admin?.end();
});

describe('a service login', () => {
  it('passes the check a service runs when it starts', async () => {
    await expect(assertRestrictedConnection(loginAs(SERVICE))).resolves.toBeUndefined();
  });

  it('cannot read or change any table on its own', async () => {
    const service = pools.get(SERVICE)!;
    for (const sql of [
      'SELECT * FROM disasters', 'SELECT * FROM units', 'SELECT * FROM households', 'SELECT * FROM raw_records', 'SELECT * FROM audit_log',
      "UPDATE units SET status = 'withdrawn'", 'DELETE FROM audit_log', 'SELECT * FROM schema_migrations',
    ]) {
      await expect(service.query(sql), sql).rejects.toThrow(/permission denied/);
    }
  });

  it('finds a disaster by its declaration number and nothing else about it', async () => {
    const service = pools.get(SERVICE)!;
    expect(await findDisasterId(service, 'DR-SVC-1')).toBe(first);
    expect(await findDisasterId(service, 'DR-NOT-THERE')).toBeNull();
  });

  it('works through withDisaster and sees one disaster only', async () => {
    const service = pools.get(SERVICE)!;
    const seen = await withDisaster(service, first, 'tester', async (s) => (await s.client.query<{ id: string }>('SELECT id FROM disasters')).rows);
    expect(seen).toEqual([{ id: first }]);
    const other = await withDisaster(service, second, 'tester', async (s) => (await s.client.query<{ id: string }>('SELECT id FROM disasters')).rows);
    expect(other).toEqual([{ id: second }]);
    // Once the transaction ends the connection is the bare login again.
    await expect(service.query('SELECT * FROM disasters')).rejects.toThrow(/permission denied/);
  });
});

describe('logins a service must not run under', () => {
  it('refuses the owner of the tables', async () => {
    await expect(assertRestrictedConnection(owner)).rejects.toThrow(/must not run this service: .*it owns tables/);
  });

  it('refuses a login that bypasses row-level security, even as a member of dlth_service', async () => {
    await expect(assertRestrictedConnection(loginAs(BYPASSER))).rejects.toThrow(/it bypasses row-level security/);
  });

  it('refuses a login that cannot become dlth_app, and such a login cannot look up a disaster', async () => {
    const stranger = loginAs(STRANGER);
    await expect(assertRestrictedConnection(stranger)).rejects.toThrow(/it cannot become dlth_app/);
    await expect(findDisasterId(stranger, 'DR-SVC-1')).rejects.toThrow(/permission denied/);
    await expect(withDisaster(stranger, first, 'tester', async () => undefined)).rejects.toThrow(/permission denied/);
  });

  it('refuses a login that was handed rights on a table directly', async () => {
    await owner.query(`GRANT SELECT ON units TO ${SERVICE}`);
    try {
      await expect(assertRestrictedConnection(pools.get(SERVICE)!)).rejects.toThrow(/rights on tables without becoming dlth_app/);
    } finally {
      await owner.query(`REVOKE SELECT ON units FROM ${SERVICE}`);
    }
  });
});

describe('an administrator screen login (migration 029)', () => {
  it('passes as dlth_admin, can look up a disaster, and cannot act as the application', async () => {
    const login = loginAs(ADMIN_LOGIN);
    await expect(assertRestrictedConnection(login, 'dlth_admin')).resolves.toBeUndefined();
    expect(await findDisasterId(login, 'DR-SVC-1')).toBe(first);
    await expect(assertRestrictedConnection(login)).rejects.toThrow(/it cannot become dlth_app/);
    await expect(withDisaster(login, first, 'tester', async () => undefined)).rejects.toThrow(/permission denied/);
  });

  it('refuses a login that could act as both, on either screen', async () => {
    const both = loginAs(BOTH);
    await expect(assertRestrictedConnection(both)).rejects.toThrow(/it can also become dlth_admin/);
    await expect(assertRestrictedConnection(both, 'dlth_admin')).rejects.toThrow(/it can also become dlth_app/);
  });
});
