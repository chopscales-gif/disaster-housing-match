import path from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withAdmin } from '../../src/admin/access.js';
import { startAdminScreen, type AdminScreen } from '../../src/admin/screen/server.js';
import { grantAccess } from '../../src/auth/admin.js';
import { connectIdentityProvider } from '../../src/auth/identity-provider.js';
import { startLocalIdentityProvider, type LocalIdentityProvider } from '../../src/auth/local-identity-provider.js';
import { DEFAULT_SESSION_POLICY } from '../../src/auth/policy.js';
import { useSession } from '../../src/auth/sessions.js';
import { migrate } from '../../src/db/migrate.js';
import { createDisaster, withDisaster, type Box } from '../../src/registry/repository.js';
import { startReviewScreen, type ReviewScreen } from '../../src/review/screen/server.js';
import { CALENDAR, dropTestDatabase } from '../support/database.js';
import { TestBrowser } from '../support/screen.js';

/**
 * The administrator screen (migration 029), against a fresh throwaway
 * database, the stand-in identity provider and a staff screen beside it.
 */
const ADMIN_URL = process.env['DATABASE_URL'] ?? 'postgres://dlth:dlth_local_only@localhost:54417/dlth';
const dbName = `dlth_test_admin_${Date.now()}`;
const AREA: Box = { minLat: 34.85, maxLat: 35.15, minLon: -90.15, maxLon: -89.85 };
const CLIENT_ID = 'dlth-admin-test';
const PEOPLE = [
  { subject: 'subject-admin', name: 'Provider Name Admin', email: 'admin@example.invalid' },
  { subject: 'subject-new', name: 'Provider Name New', email: 'new@example.invalid' },
  { subject: 'subject-reviewer', name: 'Provider Name Reviewer', email: 'reviewer@example.invalid' },
] as const;

let admin: pg.Pool;
let pool: pg.Pool;
let disaster: string;
let idp: LocalIdentityProvider;
let adminScreen: AdminScreen;
let staffScreen: ReviewScreen;
let adminAccount: string;

beforeAll(async () => {
  admin = new pg.Pool({ connectionString: ADMIN_URL });
  await admin.query(`CREATE DATABASE ${dbName}`);
  const url = new URL(ADMIN_URL);
  url.pathname = `/${dbName}`;
  pool = new pg.Pool({ connectionString: url.toString() });
  await migrate(pool, path.resolve(import.meta.dirname, '../../db/migrations'));
  disaster = await createDisaster(pool, { declarationNumber: 'DR-ADMIN-1', name: 'Synthetic Admin', declaredArea: AREA, commutePerimeter: AREA, ...CALENDAR });
  idp = await startLocalIdentityProvider({ port: 0, clientId: CLIENT_ID, people: PEOPLE });
  const provider = await connectIdentityProvider({ issuer: idp.issuer, clientId: CLIENT_ID, maxSignInAgeSeconds: 12 * 3600 });
  adminScreen = await startAdminScreen({ pool, disasterId: disaster, identityProvider: provider, port: 0 });
  staffScreen = await startReviewScreen({ pool, disasterId: disaster, identityProvider: provider, port: 0, holdExpiryEverySeconds: 0 });
  for (const s of [adminScreen, staffScreen]) idp.allow(`${s.url}sign-in/callback`, `${s.url}signed-out`);
  adminAccount = (await grantAccess(pool, { disasterId: disaster, issuer: idp.issuer, subject: 'subject-admin', displayName: 'Synthetic Administrator', role: 'administrator', by: 'Test Owner' })).accountId;
  await grantAccess(pool, { disasterId: disaster, issuer: idp.issuer, subject: 'subject-reviewer', displayName: 'Synthetic Reviewer', role: 'reviewer', by: 'Test Owner' });
});

afterAll(async () => {
  await adminScreen?.close();
  await staffScreen?.close();
  await idp?.close();
  await pool?.end();
  await dropTestDatabase(admin, dbName);
  await admin?.end();
});

async function signedIn(screen: { url: string }, person: number): Promise<{ b: TestBrowser; status: number }> {
  const b = new TestBrowser(screen.url);
  const res = await b.signIn(person);
  return { b, status: res.status };
}
const grants = async (subject: string) =>
  (await pool.query(
    `SELECT g.role, g.granted_by, g.revoked_at, g.revoked_by FROM staff_grants g JOIN staff_accounts a ON a.id = g.account_id
      WHERE g.disaster_id = $1 AND a.subject = $2 ORDER BY g.id`, [disaster, subject])).rows;

describe('who gets in', () => {
  it('lets an administrator in, and turns away a reviewer who is not one', async () => {
    expect((await signedIn(adminScreen, 0)).status).toBe(303);
    expect((await signedIn(adminScreen, 2)).status).toBe(403);
  });

  it('keeps an administrator out of the staff screen when that is their only role', async () => {
    expect((await signedIn(staffScreen, 0)).status).toBe(403);
  });

  it('never takes a session from one screen on the other', async () => {
    const { b } = await signedIn(adminScreen, 0);
    const token = [...b.cookies.values()].find((v) => v.length === 43)!;
    const onStaff = await withDisaster(pool, disaster, 'test', (s) => useSession(s, token, new Date(), DEFAULT_SESSION_POLICY, 'staff'));
    expect(onStaff.ok).toBe(false);
  });
});

describe('giving and taking away a role', () => {
  it('gives a role under the administrator\'s name, after which the person can use the staff screen; taking it away ends their session', async () => {
    const { b } = await signedIn(adminScreen, 0);
    const csrf = await b.formToken();
    const given = await b.post('/grant', { csrf, issuer: idp.issuer, subject: 'subject-new', displayName: 'Synthetic New Reviewer', role: 'reviewer' });
    expect(given.headers.get('location')).toBe('/?notice=granted');
    expect(await grants('subject-new')).toEqual([{ role: 'reviewer', granted_by: `Synthetic Administrator (staff ${adminAccount})`, revoked_at: null, revoked_by: null }]);
    const page = await (await b.get('/')).text();
    expect(page).toContain('Synthetic New Reviewer');

    const staff = await signedIn(staffScreen, 1);
    expect(staff.status).toBe(303);
    expect((await staff.b.get('/')).status).toBe(200);

    const account = (await pool.query("SELECT id FROM staff_accounts WHERE subject = 'subject-new'")).rows[0].id;
    const unsure = await b.post('/revoke', { csrf, account, role: 'reviewer' });
    expect(unsure.status).toBe(409);
    const taken = await b.post('/revoke', { csrf, account, role: 'reviewer', sure: 'yes' });
    expect(taken.headers.get('location')).toBe('/?notice=revoked');
    expect((await grants('subject-new'))[0].revoked_by).toBe(`Synthetic Administrator (staff ${adminAccount})`);
    expect((await staff.b.get('/')).headers.get('location')).toBe('/sign-in?notice=revoked');
    const log = (await pool.query("SELECT action, actor FROM audit_log WHERE disaster_id = $1 AND action IN ('auth.access_granted', 'auth.access_revoked') ORDER BY id", [disaster])).rows;
    expect(log.slice(-2)).toEqual([
      { action: 'auth.access_granted', actor: `Synthetic Administrator (staff ${adminAccount})` },
      { action: 'auth.access_revoked', actor: `Synthetic Administrator (staff ${adminAccount})` },
    ]);
  });

  it('cannot give or take away the administrator role, or give itself a role', async () => {
    const { b } = await signedIn(adminScreen, 0);
    const csrf = await b.formToken();
    expect((await b.post('/grant', { csrf, issuer: idp.issuer, subject: 'subject-new', displayName: 'X', role: 'administrator' })).status).toBe(409);
    const self = await b.post('/grant', { csrf, issuer: idp.issuer, subject: 'subject-admin', displayName: 'Me', role: 'reviewer' });
    expect(self.status).toBe(409);
    expect(await self.text()).toContain('cannot give themselves a role');
    expect((await b.post('/revoke', { csrf, account: adminAccount, role: 'administrator', sure: 'yes' })).status).toBe(409);
    expect((await grants('subject-admin')).map((g) => g.role)).toEqual(['administrator']);
  });

  it('refuses the same in the database, whatever the screen sends', async () => {
    await expect(withAdmin(pool, disaster, 'test', (s) => s.client.query("SELECT * FROM admin_grant_role($1, 'x', 'X', 'administrator', $2)", [idp.issuer, adminAccount]))).rejects.toThrow(/only the reviewer and caseworker/);
    await expect(withAdmin(pool, disaster, 'test', (s) => s.client.query("SELECT * FROM admin_revoke_role($1, 'administrator', $1)", [adminAccount]))).rejects.toThrow(/only the reviewer and caseworker/);
    const reviewer = (await pool.query("SELECT id FROM staff_accounts WHERE subject = 'subject-reviewer'")).rows[0].id;
    await expect(withAdmin(pool, disaster, 'test', (s) => s.client.query("SELECT * FROM admin_grant_role($1, 'y', 'Y', 'reviewer', $2)", [idp.issuer, reviewer]))).rejects.toThrow(/not an administrator/);
    await expect(withAdmin(pool, disaster, 'test', (s) => s.client.query("INSERT INTO staff_grants (disaster_id, account_id, role, granted_by) VALUES ($1, $2, 'administrator', 'x')", [disaster, reviewer]))).rejects.toThrow(/permission denied/);
  });

  it('takes no form from another site', async () => {
    const { b } = await signedIn(adminScreen, 0);
    const res = await b.post('/grant', { csrf: await b.formToken(), issuer: idp.issuer, subject: 'z', displayName: 'Z', role: 'reviewer' }, { Origin: 'https://elsewhere.example' });
    expect(res.status).toBe(403);
    expect(await grants('z')).toEqual([]);
  });
});

describe('what the administrator role can reach', () => {
  it('reads no housing data and no audit entries beyond refused sign-ins', async () => {
    for (const table of ['units', 'raw_records', 'households', 'placements', 'landlords', 'audit_log', 'vacancy_deliveries']) {
      await expect(withAdmin(pool, disaster, 'test', (s) => s.client.query(`SELECT 1 FROM ${table} LIMIT 1`)), table).rejects.toThrow(/permission denied/);
    }
  });

  it('lists the people the staff screen turned away, with what they need to be given access', async () => {
    await signedIn(staffScreen, 1);
    const { b } = await signedIn(adminScreen, 0);
    const page = await (await b.get('/')).text();
    expect(page).toContain('subject-new');
    expect(page).toContain('Turned away recently');
  });
});
