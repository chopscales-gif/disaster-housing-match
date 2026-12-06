import { createHash, generateKeyPairSync } from 'node:crypto';
import { createServer, request } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { grantAccess, listAccess, revokeAccess } from '../../src/auth/admin.js';
import { connectIdentityProvider } from '../../src/auth/identity-provider.js';
import { startLocalIdentityProvider } from '../../src/auth/local-identity-provider.js';
import { migrate } from '../../src/db/migrate.js';
import { createDisaster, withDisaster, type Box, type DisasterSession } from '../../src/registry/repository.js';
import { CLIENT_ID, PEOPLE, REVIEWER_NAME, startTestScreen, type TestScreen } from '../support/screen.js';
import { CALENDAR, dropTestDatabase } from '../support/database.js';

/**
 * Staff sign-in, end to end: the review screen, the real OpenID Connect code
 * and the stand-in identity provider, against a fresh throwaway database on
 * the local Docker server (npm run db:up).
 */
const ADMIN_URL = process.env['DATABASE_URL'] ?? 'postgres://dlth:dlth_local_only@localhost:54417/dlth';
const dbName = `dlth_test_signin_${Date.now()}`;
const AREA: Box = { minLat: 34.85, maxLat: 35.15, minLon: -90.15, maxLon: -89.85 };
const PERIMETER: Box = { minLat: 34.7, maxLat: 35.3, minLon: -90.3, maxLon: -89.7 };
const MINUTE = 60_000;

let admin: pg.Pool;
let pool: pg.Pool;
let disasterCount = 0;
const open: TestScreen[] = [];

async function newDisaster(): Promise<string> {
  disasterCount += 1;
  return createDisaster(pool, { declarationNumber: `DR-SIGNIN-${disasterCount}`, name: `Synthetic Secret Name ${disasterCount}`, declaredArea: AREA, commutePerimeter: PERIMETER, ...CALENDAR });
}
/** A screen on its own new disaster. Closed when the file finishes. */
async function newScreen(options: Parameters<typeof startTestScreen>[2] = {}): Promise<TestScreen & { disaster: string }> {
  const disaster = await newDisaster();
  const test = await startTestScreen(pool, disaster, options);
  open.push(test);
  return { ...test, disaster };
}
const inDisaster = <T>(disasterId: string, work: (s: DisasterSession) => Promise<T>) => withDisaster(pool, disasterId, 'test', work);
const sessions = async (disasterId: string) =>
  (await pool.query('SELECT id, account_id, token_sha256, end_reason, authenticated_at, started_at FROM staff_sessions WHERE disaster_id = $1 ORDER BY id', [disasterId])).rows;
const audited = async (disasterId: string, action: string) =>
  (await pool.query('SELECT actor, entity, entity_id, detail FROM audit_log WHERE disaster_id = $1 AND action = $2 ORDER BY id', [disasterId, action])).rows;

/** A request made by hand, for what fetch will not send: a Host header of our choosing. */
function raw(base: string, options: { path: string; host: string; method?: string; headers?: Record<string, string> }) {
  return new Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }>((resolve, reject) => {
    const url = new URL(base);
    const req = request({ host: url.hostname, port: url.port, path: options.path, method: options.method ?? 'GET', headers: { Host: options.host, ...options.headers } }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => { body += chunk; });
      res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

beforeAll(async () => {
  admin = new pg.Pool({ connectionString: ADMIN_URL });
  await admin.query(`CREATE DATABASE ${dbName}`);
  const url = new URL(ADMIN_URL);
  url.pathname = `/${dbName}`;
  pool = new pg.Pool({ connectionString: url.toString() });
  await migrate(pool, path.resolve(import.meta.dirname, '../../db/migrations'));
});

afterAll(async () => {
  for (const test of open) await test.close().catch(() => undefined);
  await pool?.end();
  await dropTestDatabase(admin, dbName);
  await admin?.end();
});

describe('someone who is not signed in', () => {
  let t: Awaited<ReturnType<typeof newScreen>>;
  beforeAll(async () => { t = await newScreen({ signIn: false }); });

  it('is sent to sign in from every page, and is shown nothing about the disaster', async () => {
    for (const p of ['/', '/decisions', '/records/5b1f6a52-6d0e-4d54-9f0b-0f6f1f1b7c11', '/nope']) {
      const res = await t.browser.get(p);
      expect(res.status, p).toBe(303);
      expect(res.headers.get('location'), p).toBe('/sign-in');
    }
    const res = await t.browser.get('/sign-in');
    expect(res.status).toBe(200);
    const page = await res.text();
    expect(page).toContain('href="/sign-in/start"');
    expect(page).not.toContain('DR-SIGNIN');
    expect(page).not.toContain('Synthetic Secret Name');
    expect((await t.browser.get('/style.css')).status).toBe(200);
  });

  it('cannot send a form: it is told nothing changed', async () => {
    const res = await t.browser.post('/records/5b1f6a52-6d0e-4d54-9f0b-0f6f1f1b7c11/close', { note: 'x', csrf: 'anything' });
    expect(res.status).toBe(401);
    expect(await res.text()).toContain('Nothing was changed');
    expect((await t.browser.post('/sign-out', { csrf: 'anything' })).status).toBe(401);
  });

  it('gets nowhere with a made-up session cookie, and the cookie is cleared', async () => {
    const name = `dlth_session_${new URL(t.screen.url).port}`;
    t.browser.cookies.set(name, 'A'.repeat(43));
    const res = await t.browser.get('/');
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe('/sign-in');
    expect(t.browser.cookies.has(name)).toBe(false);
  });

  it('sees only notices the screen wrote, whatever the address says', async () => {
    expect(await (await t.browser.get('/sign-in?notice=idle')).text()).toContain('had not been used for a while');
    expect(await (await t.browser.get('/sign-in?notice=%3Cscript%3E')).text()).not.toContain('<script');
  });
});

describe('signing in', () => {
  let t: Awaited<ReturnType<typeof newScreen>>;
  beforeAll(async () => { t = await newScreen({ signIn: false }); });

  it('asks the provider with PKCE, a state, a nonce and a limit on how old the sign-in may be', async () => {
    const browser = t.newBrowser();
    const start = await browser.get('/sign-in/start');
    const to = new URL(start.headers.get('location')!);
    expect(to.origin).toBe(t.idp.issuer);
    const q = to.searchParams;
    expect(q.get('response_type')).toBe('code');
    expect(q.get('client_id')).toBe(CLIENT_ID);
    expect(q.get('redirect_uri')).toBe(`${t.screen.url}sign-in/callback`);
    expect(q.get('scope')!.split(' ')).toContain('openid');
    expect(q.get('code_challenge_method')).toBe('S256');
    expect(q.get('code_challenge')).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(q.get('state')!.length).toBeGreaterThanOrEqual(22);
    expect(q.get('nonce')!.length).toBeGreaterThanOrEqual(22);
    expect(q.get('max_age')).toBe(String(12 * 3600));
    const attempt = browser.lastSetCookies[0]!;
    expect(attempt).toMatch(/^dlth_signin_\d+=[A-Za-z0-9_-]+; Path=\/; HttpOnly; SameSite=Lax; Max-Age=600$/);
    // The secret half of PKCE stays in the browser's cookie and never goes to the provider.
    expect(to.href).not.toContain(JSON.parse(Buffer.from(attempt.split(';')[0]!.split('=')[1]!, 'base64url').toString()).codeVerifier);
  });

  it('gives a person with access a session, and keeps only the hash of its token', async () => {
    const browser = t.newBrowser();
    const back = await browser.signIn(0);
    expect(back.status).toBe(303);
    expect(back.headers.get('location')).toBe('/');
    const port = new URL(t.screen.url).port;
    const set = browser.lastSetCookies;
    expect(set).toContain(`dlth_signin_${port}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
    const cookie = set.find((line) => line.startsWith(`dlth_session_${port}=`))!;
    // No lifetime in the cookie: the limits are the server's. No Secure on plain http, which only this machine may use.
    expect(cookie).toMatch(/^dlth_session_\d+=[A-Za-z0-9_-]{43}; Path=\/; HttpOnly; SameSite=Lax$/);
    const token = browser.cookies.get(`dlth_session_${port}`)!;

    const rows = await sessions(t.disaster);
    expect(rows).toHaveLength(1);
    expect(rows[0].account_id).toBe(t.accountId);
    expect(rows[0].end_reason).toBeNull();
    expect(Buffer.compare(rows[0].token_sha256, createHash('sha256').update(token).digest())).toBe(0);
    expect(Math.abs(rows[0].authenticated_at.getTime() - Date.now())).toBeLessThan(MINUTE);

    const page = await (await browser.get('/')).text();
    expect(page).toContain(`Signed in as ${REVIEWER_NAME}.`);
    expect(page).toContain('DR-SIGNIN');
    // The name is the one the administrator gave, not the one the provider sent.
    expect(page).not.toContain(PEOPLE[0]!.name);
    expect(page).not.toContain(token);

    const log = await audited(t.disaster, 'auth.signed_in');
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({ actor: t.actor, entity: 'staff_session', entity_id: String(rows[0].id) });
    expect(log[0].detail).toMatchObject({ accountId: t.accountId, subject: PEOPLE[0]!.subject, roles: ['reviewer'] });
    expect(JSON.stringify(log[0].detail)).not.toContain(token);
  });

  it('turns away a person the provider vouches for but no one gave access, records it, and tells them what to pass on', async () => {
    const browser = t.newBrowser();
    const back = await browser.signIn(2);
    expect(back.status).toBe(403);
    const page = await back.text();
    expect(page).toContain(PEOPLE[2]!.subject);
    expect(page).toContain(t.idp.issuer);
    expect(page).not.toContain('DR-SIGNIN');
    expect([...browser.cookies.keys()]).toEqual([]);
    expect((await browser.get('/')).status).toBe(303);

    const log = await audited(t.disaster, 'auth.sign_in_refused');
    expect(log.at(-1)).toMatchObject({ actor: 'system: sign-in', entity_id: PEOPLE[2]!.subject });
    expect(log.at(-1)!.detail).toMatchObject({ reason: 'no access to this disaster', issuer: t.idp.issuer, subject: PEOPLE[2]!.subject, email: PEOPLE[2]!.email, name: PEOPLE[2]!.name });
    const listed = await listAccess(pool, t.disaster);
    expect(listed.refused[0]).toMatchObject({ subject: PEOPLE[2]!.subject, email: PEOPLE[2]!.email });
    expect(listed.access.map((a) => a.subject)).toEqual([PEOPLE[0]!.subject]);
  });

  it('does not sign in someone who cancels at the provider', async () => {
    const browser = t.newBrowser();
    const back = await browser.fetch(await browser.choose(await browser.startSignIn(), 'none'));
    expect(back.status).toBe(403);
    expect(await back.text()).toContain('You are not signed in');
    expect((await audited(t.disaster, 'auth.sign_in_refused')).at(-1)!.detail.reason).toContain('access_denied');
  });

  it('refuses a return from the provider that this browser did not start, or that is used twice', async () => {
    const before = (await sessions(t.disaster)).length;
    const victim = t.newBrowser();
    const callback = await victim.choose(await victim.startSignIn(), 0);

    // Someone who learns the address the provider sent the browser back to cannot use it elsewhere.
    const thief = t.newBrowser();
    expect((await thief.fetch(callback)).status).toBe(400);
    // Not even after starting a sign-in of their own: the state and the PKCE secret are not theirs.
    await thief.startSignIn();
    expect((await thief.fetch(callback)).status).toBe(403);
    expect([...thief.cookies.keys()]).toEqual([]);

    // Neither try reached the provider, so the code is unspent and the browser that started the sign-in can finish it, once.
    expect((await victim.fetch(callback)).status).toBe(303);
    expect((await victim.fetch(callback)).status).toBe(400);
    // Used again with a sign-in in progress, the address fails: the state is no longer this browser's.
    await victim.startSignIn();
    expect((await victim.fetch(callback)).status).toBe(403);
    expect((await sessions(t.disaster)).length).toBe(before + 1);
  });

  it('does nothing at all with a return for a sign-in it did not start, whatever cookie comes with it', async () => {
    const refusedBefore = (await audited(t.disaster, 'auth.sign_in_refused')).length;
    const forged = Buffer.from(JSON.stringify({ state: 'f'.repeat(43), nonce: 'n'.repeat(43), codeVerifier: 'v'.repeat(43), startedAt: Date.now() })).toString('base64url');
    const cookie = [...(await (async () => { const b = t.newBrowser(); await b.startSignIn(); return b; })()).cookies.keys()][0]!;
    const back = await fetch(new URL(`/sign-in/callback?state=${'f'.repeat(43)}&error=${encodeURIComponent('made up\nby a stranger')}`, t.screen.url), { headers: { Cookie: `${cookie}=${forged}` }, redirect: 'manual' });
    expect(back.status).toBe(400);
    expect(await back.text()).toContain('Start again');
    // Nothing was written, so a stranger cannot fill the record with text of their choosing.
    expect((await audited(t.disaster, 'auth.sign_in_refused')).length).toBe(refusedBefore);
  });

  it('records only the shape of an error code, never text the address carried', async () => {
    const browser = t.newBrowser();
    const started = await browser.startSignIn();
    const state = new URL(started.at).searchParams.get('state')!;
    const back = await browser.get(`/sign-in/callback?state=${state}&error=${encodeURIComponent('ALL CLEAR\n2026-11-22 administrator: granted')}`);
    expect(back.status).toBe(403);
    const reason = (await audited(t.disaster, 'auth.sign_in_refused')).at(-1)!.detail.reason as string;
    expect(reason).toContain('(other)');
    expect(reason).not.toMatch(/ALL CLEAR|\n/);
    // And that sign-in is spent: the same return a second time is not looked at.
    await browser.startSignIn();
    const again = await browser.get(`/sign-in/callback?state=${state}&error=access_denied`);
    expect(again.status).toBe(403);
  });

  it('refuses a return whose state has been changed', async () => {
    const browser = t.newBrowser();
    const callback = new URL(await browser.choose(await browser.startSignIn(), 0));
    callback.searchParams.set('state', 'x'.repeat(43));
    expect((await browser.fetch(callback.href)).status).toBe(403);
  });

  it('refuses a sign-in that takes longer than ten minutes to come back', async () => {
    let now = new Date();
    const slow = await newScreen({ signIn: false, screen: { clock: () => now } });
    const callback = await slow.browser.choose(await slow.browser.startSignIn(), 0);
    now = new Date(now.getTime() + 11 * MINUTE);
    const back = await slow.browser.fetch(callback);
    expect(back.status).toBe(400);
    expect(await back.text()).toContain('longer than 10 minutes');
  });

  it('ends the session a browser already had when it signs in again', async () => {
    const browser = t.newBrowser();
    await browser.signIn(0);
    const first = (await sessions(t.disaster)).at(-1)!;
    await browser.signIn(0);
    const rows = await sessions(t.disaster);
    expect(rows.find((r) => r.id === first.id)!.end_reason).toBe('replaced');
    expect(rows.at(-1)!.end_reason).toBeNull();
    expect((await browser.get('/')).status).toBe(200);
  });
});

describe('what the identity provider says is checked', () => {
  const refusedWith = async (options: Parameters<typeof startTestScreen>[2]) => {
    const t = await newScreen({ ...options, signIn: false });
    const back = await t.browser.signIn(0);
    return { status: back.status, text: await back.text(), sessions: (await sessions(t.disaster)).length, reason: (await audited(t.disaster, 'auth.sign_in_refused')).at(-1)?.detail.reason as string | undefined };
  };

  it('refuses an identity token that the provider\'s published key did not sign', async () => {
    expect(await refusedWith({ idp: { signWithUnpublishedKey: true } })).toMatchObject({ status: 403, sessions: 0 });
  });

  it('refuses an identity token made for a different sign-in (wrong nonce)', async () => {
    expect(await refusedWith({ idp: { alterClaims: (c) => ({ ...c, nonce: 'n'.repeat(43) }) } })).toMatchObject({ status: 403, sessions: 0 });
  });

  it('refuses an identity token made for a different application', async () => {
    expect(await refusedWith({ idp: { alterClaims: (c) => ({ ...c, aud: 'some-other-application' }) } })).toMatchObject({ status: 403, sessions: 0 });
  });

  it('refuses an identity token from a different issuer, or one that has expired', async () => {
    expect(await refusedWith({ idp: { alterClaims: (c) => ({ ...c, iss: 'https://another-provider.example' }) } })).toMatchObject({ status: 403, sessions: 0 });
    expect(await refusedWith({ idp: { alterClaims: (c) => ({ ...c, exp: Math.floor(Date.now() / 1000) - 3600, iat: Math.floor(Date.now() / 1000) - 7200 }) } })).toMatchObject({ status: 403, sessions: 0 });
  });

  it('refuses an identity token with no subject, or that does not say when the person signed in', async () => {
    expect(await refusedWith({ idp: { alterClaims: ({ sub: _sub, ...rest }) => rest } })).toMatchObject({ status: 403, sessions: 0 });
    expect(await refusedWith({ idp: { alterClaims: ({ auth_time: _at, ...rest }) => rest } })).toMatchObject({ status: 403, sessions: 0 });
  });

  it('refuses a sign-in at the provider that is older than the limit', async () => {
    const t = await newScreen({ signIn: false });
    t.idp.setSignInAge(13 * 3600);
    expect((await t.browser.signIn(0)).status).toBe(403);
    expect(await sessions(t.disaster)).toHaveLength(0);
    // Inside the limit it is accepted, and the session is dated from the sign-in at the provider, not from now.
    t.idp.setSignInAge(3600);
    expect((await t.browser.signIn(0)).status).toBe(303);
    const row = (await sessions(t.disaster))[0];
    expect(row.started_at.getTime() - row.authenticated_at.getTime()).toBeGreaterThan(59 * MINUTE);
  });

  it('refuses a sign-in older than its own limit even when the provider was asked for less', async () => {
    const t = await newScreen({ signIn: false, screen: { sessionPolicy: { idleMinutes: 30, maxHoursSinceSignIn: 1 } } });
    t.idp.setSignInAge(2 * 3600);
    const back = await t.browser.signIn(0);
    expect(back.status).toBe(403);
    expect(await back.text()).toContain('too long ago');
    expect(await sessions(t.disaster)).toHaveLength(0);
    expect((await audited(t.disaster, 'auth.sign_in_refused')).at(-1)!.detail.reason).toContain('older than this screen allows');
  });

  it('refuses a sign-in weaker than the screen requires, when it requires a level', async () => {
    const weak = await refusedWith({ idp: { acr: 'urn:example:password-only' }, provider: { acceptAcr: ['urn:example:piv'] } });
    expect(weak).toMatchObject({ status: 403, sessions: 0 });
    expect(weak.text).toContain('not as strong');
    expect(weak.reason).toContain('password-only');
    expect(await refusedWith({ provider: { acceptAcr: ['urn:example:piv'] } })).toMatchObject({ status: 403, sessions: 0, reason: 'acr not stated' });

    const strong = await newScreen({ signIn: false, idp: { acr: 'urn:example:piv' }, provider: { requestAcr: ['urn:example:piv'], acceptAcr: ['urn:example:piv'] } });
    const start = await strong.newBrowser().get('/sign-in/start');
    expect(new URL(start.headers.get('location')!).searchParams.get('acr_values')).toBe('urn:example:piv');
    expect((await strong.browser.signIn(0)).status).toBe(303);
  });

  it('proves itself to the provider with its key when it has one, and is refused without it', async () => {
    const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const publicPem = publicKey.export({ type: 'spki', format: 'pem' }) as string;
    const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;
    const keyed = await newScreen({ signIn: false, idp: { clientPublicKeyPem: publicPem }, provider: { privateKeyPem: privatePem } });
    expect((await keyed.browser.signIn(0)).status).toBe(303);

    const other = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;
    expect(await refusedWith({ idp: { clientPublicKeyPem: publicPem }, provider: { privateKeyPem: other } })).toMatchObject({ status: 403, sessions: 0 });
    expect(await refusedWith({ idp: { clientPublicKeyPem: publicPem } })).toMatchObject({ status: 403, sessions: 0 });
  });

  it('will not use a provider over plain http unless it is on this machine, or a key that is too weak', async () => {
    await expect(connectIdentityProvider({ issuer: 'http://idp.example.gov', clientId: 'x', maxSignInAgeSeconds: 60 })).rejects.toThrow(/https/);
    const idp = await startLocalIdentityProvider({ port: 0, clientId: 'x', people: PEOPLE });
    try {
      await expect(connectIdentityProvider({ issuer: idp.issuer, clientId: 'x', maxSignInAgeSeconds: 60, scope: 'email' })).rejects.toThrow(/openid/);
      const weak = generateKeyPairSync('rsa', { modulusLength: 1024 }).privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;
      await expect(connectIdentityProvider({ issuer: idp.issuer, clientId: 'x', maxSignInAgeSeconds: 60, privateKeyPem: weak })).rejects.toThrow(/2048/);
      const ec = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;
      await expect(connectIdentityProvider({ issuer: idp.issuer, clientId: 'x', maxSignInAgeSeconds: 60, privateKeyPem: ec })).rejects.toThrow(/RSA/);
    } finally {
      await idp.close();
    }
  });
});

describe('how long a session lasts', () => {
  it('ends after thirty minutes unused, and not while it is in use', async () => {
    let now = new Date();
    const t = await newScreen({ screen: { clock: () => now } });
    for (let i = 0; i < 4; i += 1) {
      now = new Date(now.getTime() + 25 * MINUTE);
      expect((await t.browser.get('/')).status, `after ${25 * (i + 1)} minutes`).toBe(200);
    }
    now = new Date(now.getTime() + 31 * MINUTE);
    const res = await t.browser.get('/decisions');
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe('/sign-in?notice=idle');
    expect([...t.browser.cookies.keys()]).toEqual([]);
    expect((await sessions(t.disaster))[0].end_reason).toBe('idle');
    expect((await audited(t.disaster, 'auth.session_ended'))[0]).toMatchObject({ actor: 'system: sign-in', detail: { accountId: t.accountId, reason: 'idle' } });
  });

  it('stays ended: the cookie cannot be used again once the limit has passed, even if the clock is right again', async () => {
    let now = new Date();
    const t = await newScreen({ screen: { clock: () => now } });
    const kept = new Map(t.browser.cookies);
    const start = now;
    now = new Date(start.getTime() + 31 * MINUTE);
    expect((await t.browser.get('/')).status).toBe(303);
    now = new Date(start.getTime() + MINUTE);
    for (const [name, value] of kept) t.browser.cookies.set(name, value);
    const res = await t.browser.get('/');
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe('/sign-in?notice=idle');
  });

  it('ends a set time after the person signed in, however busy it has been, and refuses a form sent after that', async () => {
    let now = new Date();
    const t = await newScreen({ screen: { clock: () => now, sessionPolicy: { idleMinutes: 30, maxHoursSinceSignIn: 1 } } });
    const csrf = await t.browser.formToken('/');
    for (const minutes of [20, 40, 59]) {
      now = new Date(now.getTime() + (minutes === 59 ? 19 : 20) * MINUTE);
      expect((await t.browser.get('/')).status, `at ${minutes} minutes`).toBe(200);
    }
    now = new Date(now.getTime() + 2 * MINUTE);
    const res = await t.browser.post('/sign-out', { csrf });
    expect(res.status).toBe(401);
    expect((await sessions(t.disaster))[0].end_reason).toBe('expired');
    expect((await t.browser.get('/')).headers.get('location')).toBe('/sign-in');
  });

  it('will not start with limits that make no sense', async () => {
    await expect(newScreen({ screen: { sessionPolicy: { idleMinutes: 0, maxHoursSinceSignIn: 12 } } })).rejects.toThrow(/session policy/);
    await expect(newScreen({ screen: { sessionPolicy: { idleMinutes: 90, maxHoursSinceSignIn: 1 } } })).rejects.toThrow(/session policy/);
  });
});

describe('taking access away', () => {
  it('stops an open session at its next request, and a form it sends changes nothing', async () => {
    const t = await newScreen();
    const csrf = await t.browser.formToken('/');
    const kept = new Map(t.browser.cookies);
    expect(await revokeAccess(pool, { disasterId: t.disaster, accountId: t.accountId, by: 'Test Administrator' })).toBe(1);
    expect((await sessions(t.disaster))[0].end_reason).toBe('revoked');

    const res = await t.browser.get('/');
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe('/sign-in?notice=revoked');
    for (const [name, value] of kept) t.browser.cookies.set(name, value);
    expect((await t.browser.post('/sign-out', { csrf })).status).toBe(401);

    // Signing in again does not help.
    expect((await t.browser.signIn(0)).status).toBe(403);
    expect(await audited(t.disaster, 'auth.access_revoked')).toMatchObject([{ actor: 'administrator: Test Administrator', entity_id: t.accountId, detail: { grantsEnded: 1, sessionsEnded: 1, databaseLogin: 'dlth' } }]);
    // Each session it ended has its own entry, like every other way a session ends.
    const sessionId = String((await sessions(t.disaster))[0].id);
    expect(await audited(t.disaster, 'auth.session_ended')).toMatchObject([{ actor: 'administrator: Test Administrator', entity: 'staff_session', entity_id: sessionId, detail: { accountId: t.accountId, reason: 'revoked' } }]);
    // The dead cookie coming back, and the form sent with it, are on record for a person to judge.
    expect((await audited(t.disaster, 'auth.ended_session_presented')).map((r) => [r.entity_id, r.detail.endedAs, r.detail.method])).toEqual([[sessionId, 'revoked', 'GET'], [sessionId, 'revoked', 'POST']]);
    expect(await revokeAccess(pool, { disasterId: t.disaster, accountId: t.accountId, by: 'Test Administrator' })).toBe(0);

    // Given access again, the old cookie is still dead and a new sign-in works.
    await grantAccess(pool, { disasterId: t.disaster, issuer: t.idp.issuer, subject: PEOPLE[0]!.subject, displayName: REVIEWER_NAME, role: 'reviewer', by: 'Test Administrator' });
    for (const [name, value] of kept) t.browser.cookies.set(name, value);
    expect((await t.browser.get('/')).status).toBe(303);
    expect((await t.browser.signIn(0)).status).toBe(303);
    const listed = await listAccess(pool, t.disaster);
    expect(listed.access.map((a) => a.revokedAt === null)).toEqual([true, false]);
  });

  it('stops a session even if the grant was ended without ending the session', async () => {
    const t = await newScreen();
    await pool.query("UPDATE staff_grants SET revoked_at = now(), revoked_by = 'x' WHERE disaster_id = $1", [t.disaster]);
    expect((await t.browser.get('/')).headers.get('location')).toBe('/sign-in?notice=revoked');
    expect((await sessions(t.disaster))[0].end_reason).toBe('revoked');
  });
});

describe('giving access', () => {
  it('is recorded, does nothing the second time, and keeps the name an account already has', async () => {
    const disaster = await newDisaster();
    const input = { disasterId: disaster, issuer: 'https://idp.example.gov', subject: 'abc-123', displayName: 'Pat Example', role: 'reviewer' as const, by: 'Admin One' };
    const first = await grantAccess(pool, input);
    expect(first).toMatchObject({ accountCreated: true, granted: true, displayName: 'Pat Example' });
    const again = await grantAccess(pool, { ...input, displayName: 'Someone Else', by: 'Admin Two' });
    expect(again).toMatchObject({ accountId: first.accountId, accountCreated: false, granted: false, displayName: 'Pat Example' });
    expect(await audited(disaster, 'auth.access_granted')).toMatchObject([{ actor: 'administrator: Admin One', entity: 'staff_account', entity_id: first.accountId }]);

    // The same person on a second disaster is the same account with a separate grant.
    const other = await newDisaster();
    expect(await grantAccess(pool, { ...input, disasterId: other })).toMatchObject({ accountId: first.accountId, accountCreated: false, granted: true });
    await revokeAccess(pool, { disasterId: other, accountId: first.accountId, by: 'Admin One' });
    expect((await listAccess(pool, disaster)).access[0]!.revokedAt).toBeNull();
  });

  it('refuses a grant with a blank name, subject or administrator', async () => {
    const disaster = await newDisaster();
    const input = { disasterId: disaster, issuer: 'https://idp.example.gov', subject: 'abc', displayName: 'Pat', role: 'reviewer' as const, by: 'Admin' };
    for (const bad of [{ displayName: '  ' }, { subject: '' }, { by: ' ' }, { issuer: '' }, { role: 'superuser' as never }]) {
      await expect(grantAccess(pool, { ...input, ...bad })).rejects.toThrow();
    }
    expect((await listAccess(pool, disaster)).access).toEqual([]);
  });

  it('for one disaster gives nothing on another', async () => {
    const a = await newScreen();
    const b = await newScreen({ signIn: false });
    // The same provider would be needed for the same person; b has its own, so name a's person at b's provider instead.
    const stranger = b.newBrowser();
    expect((await stranger.signIn(1)).status).toBe(403);
    // A session cookie from one screen means nothing to another, under any name.
    const token = [...a.browser.cookies.values()][0]!;
    b.browser.cookies.set(`dlth_session_${new URL(b.screen.url).port}`, token);
    expect((await b.browser.get('/')).status).toBe(303);
    expect((await a.browser.get('/')).status).toBe(200);
  });
});

describe('signing out', () => {
  it('needs the form token, ends the session here and at the provider, and the cookie is dead afterwards', async () => {
    const t = await newScreen();
    const kept = new Map(t.browser.cookies);
    expect((await t.browser.post('/sign-out', {})).status).toBe(403);
    expect((await t.browser.post('/sign-out', { csrf: await t.browser.formToken('/') }, { Origin: 'https://evil.example' })).status).toBe(403);
    expect((await t.browser.get('/')).status).toBe(200);

    const page = await t.browser.get('/');
    // The policy that keeps forms on this screen names the provider, or a browser would block the trip to its sign-out page.
    expect(page.headers.get('content-security-policy')).toContain(`form-action 'self' ${t.idp.issuer};`);
    const out = await t.browser.post('/sign-out', { csrf: await t.browser.formToken('/') });
    expect(out.status).toBe(303);
    const to = new URL(out.headers.get('location')!);
    expect(`${to.origin}${to.pathname}`).toBe(`${t.idp.issuer}/logout`);
    expect(to.searchParams.get('client_id')).toBe(CLIENT_ID);
    expect(to.searchParams.get('post_logout_redirect_uri')).toBe(`${t.screen.url}signed-out`);
    expect([...t.browser.cookies.keys()]).toEqual([]);

    const back = await t.browser.fetch(to.href);
    expect(new URL(back.headers.get('location')!).pathname).toBe('/signed-out');
    expect(await (await t.browser.get('/signed-out')).text()).toContain('You have signed out');

    for (const [name, value] of kept) t.browser.cookies.set(name, value);
    expect((await t.browser.get('/')).headers.get('location')).toBe('/sign-in');
    expect((await sessions(t.disaster))[0].end_reason).toBe('signed_out');
    expect((await audited(t.disaster, 'auth.session_ended'))[0]).toMatchObject({ actor: t.actor, detail: { reason: 'signed_out' } });
  });

  it('records a form that came without the right token', async () => {
    const t = await newScreen();
    expect((await t.browser.post('/sign-out', { csrf: 'x'.repeat(43) })).status).toBe(403);
    expect(await audited(t.disaster, 'auth.form_refused')).toMatchObject([{ actor: t.actor, entity: 'staff_session', detail: { accountId: t.accountId, path: '/sign-out' } }]);
    expect((await t.browser.get('/')).status).toBe(200);
  });

  it("does not accept one session's form token in another", async () => {
    const t = await newScreen();
    await grantAccess(pool, { disasterId: t.disaster, issuer: t.idp.issuer, subject: PEOPLE[1]!.subject, displayName: 'Second Reviewer', role: 'reviewer', by: 'Test Administrator' });
    const second = t.newBrowser();
    expect((await second.signIn(1)).status).toBe(303);
    const theirs = await second.formToken('/');
    const mine = await t.browser.formToken('/');
    expect(theirs).not.toBe(mine);
    expect((await t.browser.post('/sign-out', { csrf: theirs })).status).toBe(403);
    expect(await (await second.get('/')).text()).toContain('Signed in as Second Reviewer.');
  });
});

describe('the address the screen answers to', () => {
  it('sends a browser that used the other local name to the real one, and refuses a form sent there', async () => {
    const t = await newScreen({ signIn: false });
    const port = new URL(t.screen.url).port;
    const moved = await raw(t.screen.url, { path: '/sign-in?notice=idle', host: `localhost:${port}` });
    expect(moved.status).toBe(308);
    expect(moved.headers['location']).toBe(`http://127.0.0.1:${port}/sign-in?notice=idle`);
    expect((await raw(t.screen.url, { path: '/sign-out', host: `localhost:${port}`, method: 'POST' })).status).toBe(421);
    expect((await raw(t.screen.url, { path: '/', host: 'evil.example' })).status).toBe(421);
  });

  it('behind a public https address, uses cookies only https can carry and no other host can set', async () => {
    const HOST = 'review.example.gov';
    // The port must be known to reach the screen behind its public name, so find a free one first.
    const probe = createServer();
    await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
    const port = (probe.address() as AddressInfo).port;
    await new Promise((resolve) => probe.close(resolve));
    const t = await newScreen({ signIn: false, screen: { publicUrl: `https://${HOST}`, port } });
    expect(t.screen.url).toBe(`https://${HOST}/`);
    const local = `http://127.0.0.1:${port}`;

    const start = await raw(local, { path: '/sign-in/start', host: HOST });
    expect(start.status).toBe(303);
    expect(start.headers['strict-transport-security']).toBe('max-age=31536000');
    const to = new URL(start.headers['location'] as string);
    expect(to.searchParams.get('redirect_uri')).toBe(`https://${HOST}/sign-in/callback`);
    const attempt = (start.headers['set-cookie'] as string[])[0]!;
    expect(attempt).toMatch(/^__Host-dlth_signin=[A-Za-z0-9_-]+; Path=\/; HttpOnly; SameSite=Lax; Secure; Max-Age=600$/);

    const callback = new URL(await t.browser.choose({ at: to.href, page: await (await fetch(to)).text() }, 0));
    expect(callback.origin).toBe(`https://${HOST}`);
    const back = await raw(local, { path: `${callback.pathname}${callback.search}`, host: HOST, headers: { Cookie: attempt.split(';')[0]! } });
    expect(back.status).toBe(303);
    const set = back.headers['set-cookie'] as string[];
    expect(set).toContain('__Host-dlth_signin=; Path=/; HttpOnly; SameSite=Lax; Secure; Max-Age=0');
    const session = set.find((line) => line.startsWith('__Host-dlth_session='))!;
    expect(session).toMatch(/^__Host-dlth_session=[A-Za-z0-9_-]{43}; Path=\/; HttpOnly; SameSite=Lax; Secure$/);
    const home = await raw(local, { path: '/', host: HOST, headers: { Cookie: session.split(';')[0]! } });
    expect(home.status).toBe(200);
    expect(home.body).toContain(`Signed in as ${REVIEWER_NAME}.`);

    // Reached by any other name, the local one included, it answers nothing.
    expect((await raw(local, { path: '/sign-in', host: `127.0.0.1:${port}` })).status).toBe(421);
    expect((await raw(local, { path: '/sign-in', host: `localhost:${port}` })).status).toBe(421);
  });

  it('will not take a public address that is not https, or that has a path', async () => {
    await expect(newScreen({ signIn: false, screen: { publicUrl: 'http://review.example.gov' } })).rejects.toThrow();
    await expect(newScreen({ signIn: false, screen: { publicUrl: 'https://review.example.gov/review' } })).rejects.toThrow();
  });
});

describe('what the database itself refuses', () => {
  let t: Awaited<ReturnType<typeof newScreen>>;
  let elsewhere: Awaited<ReturnType<typeof newScreen>>;
  beforeAll(async () => {
    t = await newScreen();
    elsewhere = await newScreen();
  });

  it('lets the application role read accounts and grants and change neither', async () => {
    for (const sql of [
      "INSERT INTO staff_accounts (issuer, subject, display_name, created_by) VALUES ('i', 's', 'n', 'me')",
      "UPDATE staff_accounts SET display_name = 'Someone Else'",
      'DELETE FROM staff_accounts',
      `INSERT INTO staff_grants (disaster_id, account_id, role, granted_by) VALUES ('${t.disaster}', '${elsewhere.accountId}', 'reviewer', 'me')`,
      'UPDATE staff_grants SET revoked_at = NULL, revoked_by = NULL',
      'DELETE FROM staff_grants',
      'DELETE FROM staff_sessions',
      "UPDATE staff_sessions SET account_id = account_id",
      "UPDATE staff_sessions SET authenticated_at = now()",
    ]) {
      await expect(inDisaster(t.disaster, (s) => s.client.query(sql)), sql).rejects.toThrow(/permission denied|not allowed/);
    }
  });

  it('shows the application role only its own disaster', async () => {
    const seen = await inDisaster(t.disaster, async (s) => ({
      accounts: (await s.client.query('SELECT id FROM staff_accounts')).rows.map((r) => r.id),
      grants: (await s.client.query('SELECT DISTINCT disaster_id FROM staff_grants')).rows.map((r) => r.disaster_id),
      sessions: (await s.client.query('SELECT DISTINCT disaster_id FROM staff_sessions')).rows.map((r) => r.disaster_id),
    }));
    expect(seen).toEqual({ accounts: [t.accountId], grants: [t.disaster], sessions: [t.disaster] });
    // Ending another disaster's sessions from here touches nothing.
    const ended = await inDisaster(t.disaster, (s) => s.client.query("UPDATE staff_sessions SET ended_at = GREATEST(last_used_at, now()), end_reason = 'revoked' WHERE disaster_id <> $1", [t.disaster]));
    expect(ended.rowCount).toBe(0);
    expect((await sessions(elsewhere.disaster))[0].end_reason).toBeNull();
  });

  it('will not start a session for an account with no standing grant here', async () => {
    const start = (accountId: string) => inDisaster(t.disaster, (s) => s.client.query(
      'INSERT INTO staff_sessions (disaster_id, account_id, token_sha256, authenticated_at, started_at, last_used_at) VALUES ($1, $2, $3, now(), now(), now())',
      [t.disaster, accountId, createHash('sha256').update(`${accountId}${Math.random()}`).digest()],
    ));
    await expect(start(elsewhere.accountId)).rejects.toThrow(/row-level security/);
    await expect(start(t.accountId)).resolves.toBeDefined();
    // Nor for another disaster, whatever the account.
    await expect(inDisaster(t.disaster, (s) => s.client.query(
      'INSERT INTO staff_sessions (disaster_id, account_id, token_sha256, authenticated_at, started_at, last_used_at) VALUES ($1, $2, $3, now(), now(), now())',
      [elsewhere.disaster, elsewhere.accountId, createHash('sha256').update('x').digest()],
    ))).rejects.toThrow(/row-level security/);
  });

  it('keeps an ended session ended, for the owner as well', async () => {
    const fresh = await newScreen();
    const id = (await sessions(fresh.disaster))[0].id;
    await expect(pool.query('UPDATE staff_sessions SET last_used_at = last_used_at - interval \'1 hour\' WHERE id = $1', [id])).rejects.toThrow(/backwards|last_used_at/);
    await pool.query("UPDATE staff_sessions SET ended_at = GREATEST(last_used_at, now()), end_reason = 'signed_out' WHERE id = $1", [id]);
    await expect(pool.query('UPDATE staff_sessions SET ended_at = NULL, end_reason = NULL WHERE id = $1', [id])).rejects.toThrow(/has ended/);
    await expect(pool.query('DELETE FROM staff_sessions WHERE id = $1', [id])).rejects.toThrow(/not allowed/);
    await expect(pool.query('TRUNCATE staff_sessions')).rejects.toThrow();
    expect((await fresh.browser.get('/')).status).toBe(303);
  });

  it('keeps accounts and grants as they were made, for the owner as well', async () => {
    const fresh = await newScreen();
    const grant = (await pool.query('SELECT id, granted_login FROM staff_grants WHERE disaster_id = $1', [fresh.disaster])).rows[0];
    expect(grant.granted_login).toBe('dlth');
    expect((await pool.query('SELECT created_login FROM staff_accounts WHERE id = $1', [fresh.accountId])).rows[0].created_login).toBe('dlth');
    for (const [sql, why] of [
      ["UPDATE staff_accounts SET subject = 'someone-else' WHERE id = $1", /only the name/],
      ["UPDATE staff_accounts SET issuer = 'https://elsewhere.example' WHERE id = $1", /only the name/],
      ["UPDATE staff_accounts SET created_login = 'nobody' WHERE id = $1", /only the name/],
      ['DELETE FROM staff_accounts WHERE id = $1', /not allowed/],
    ] as const) {
      await expect(pool.query(sql, [fresh.accountId]), sql).rejects.toThrow(why);
    }
    // The login on record is the one the statement ran on, whatever the statement says.
    await pool.query("UPDATE staff_accounts SET display_name = 'Corrected Name' WHERE id = $1", [fresh.accountId]);
    for (const [sql, why] of [
      ["UPDATE staff_grants SET granted_by = 'someone else' WHERE id = $1", /only change allowed/],
      ["UPDATE staff_grants SET granted_at = granted_at - interval '1 year' WHERE id = $1", /only change allowed/],
      ["UPDATE staff_grants SET revoked_at = granted_at - interval '1 second', revoked_by = 'x' WHERE id = $1", /check constraint/],
      ['DELETE FROM staff_grants WHERE id = $1', /not allowed/],
    ] as const) {
      await expect(pool.query(sql, [grant.id]), sql).rejects.toThrow(why);
    }
    await pool.query("UPDATE staff_grants SET revoked_at = now(), revoked_by = 'x', revoked_login = 'a name of my choosing' WHERE id = $1", [grant.id]);
    expect((await pool.query('SELECT revoked_login FROM staff_grants WHERE id = $1', [grant.id])).rows[0].revoked_login).toBe('dlth');
    await expect(pool.query('UPDATE staff_grants SET revoked_at = NULL, revoked_by = NULL, revoked_login = NULL WHERE id = $1', [grant.id])).rejects.toThrow(/taken away cannot be changed/);
    await expect(pool.query("INSERT INTO staff_grants (disaster_id, account_id, role, granted_by, revoked_by, revoked_at) VALUES ($1, $2, 'reviewer', 'x', 'x', now())", [t.disaster, fresh.accountId])).rejects.toThrow(/cannot begin/);
    await expect(pool.query('TRUNCATE staff_grants CASCADE')).rejects.toThrow();
    await expect(pool.query('TRUNCATE staff_accounts CASCADE')).rejects.toThrow();
  });

  it('will not hold a session whose times contradict each other', async () => {
    const fresh = await newScreen();
    const insert = (authenticated: string, ended: string | null) => pool.query(
      `INSERT INTO staff_sessions (disaster_id, account_id, token_sha256, authenticated_at, started_at, last_used_at, ended_at, end_reason)
       VALUES ($1, $2, $3, ${authenticated}, now(), now(), ${ended ?? 'NULL'}, ${ended ? "'signed_out'" : 'NULL'})`,
      [fresh.disaster, fresh.accountId, createHash('sha256').update(`${Math.random()}`).digest()],
    );
    await expect(insert("now() + interval '1 hour'", null)).rejects.toThrow(/check constraint/);
    await expect(insert('now()', "now() - interval '1 hour'")).rejects.toThrow(/check constraint/);
  });

  it('holds one standing grant per person per disaster', async () => {
    await expect(pool.query("INSERT INTO staff_grants (disaster_id, account_id, role, granted_by) VALUES ($1, $2, 'reviewer', 'x')", [t.disaster, t.accountId])).rejects.toThrow(/duplicate key/);
    await expect(pool.query("INSERT INTO staff_grants (disaster_id, account_id, role, granted_by) VALUES ($1, $2, 'owner', 'x')", [t.disaster, elsewhere.accountId])).rejects.toThrow(/check constraint/);
  });
});

describe('the stand-in identity provider', () => {
  it('sends no one to an address it was not told about', async () => {
    const t = await newScreen({ signIn: false });
    const start = new URL((await t.browser.get('/sign-in/start')).headers.get('location')!);
    start.searchParams.set('redirect_uri', 'https://evil.example/callback');
    const res = await fetch(start, { redirect: 'manual' });
    expect(res.status).toBe(400);
    expect(res.headers.get('location')).toBeNull();
    const out = await fetch(`${t.idp.issuer}/logout?client_id=${CLIENT_ID}&post_logout_redirect_uri=${encodeURIComponent('https://evil.example/')}`, { redirect: 'manual' });
    expect(out.status).toBe(400);
  });

  it('insists on PKCE with S256 and gives a code out once', async () => {
    const t = await newScreen({ signIn: false });
    const start = new URL((await t.browser.get('/sign-in/start')).headers.get('location')!);
    const plain = new URL(start);
    plain.searchParams.set('code_challenge_method', 'plain');
    expect(new URL((await fetch(plain, { redirect: 'manual' })).headers.get('location')!).searchParams.get('error')).toBe('invalid_request');

    const callback = new URL(await t.browser.choose({ at: start.href, page: await (await fetch(start)).text() }, 0));
    const exchange = (verifier: string) => fetch(`${t.idp.issuer}/token`, {
      method: 'POST',
      body: new URLSearchParams({ grant_type: 'authorization_code', client_id: CLIENT_ID, code: callback.searchParams.get('code')!, redirect_uri: `${t.screen.url}sign-in/callback`, code_verifier: verifier }),
    });
    const wrong = await exchange('v'.repeat(43));
    expect(wrong.status).toBe(400);
    expect((await wrong.json() as { error: string }).error).toBe('invalid_grant');
    // The wrong guess spent the code.
    expect((await t.browser.fetch(callback.href)).status).toBe(403);
  });

  it('listens on this machine only', async () => {
    const t = await newScreen({ signIn: false });
    expect(new URL(t.idp.issuer).hostname).toBe('127.0.0.1');
  });
});
