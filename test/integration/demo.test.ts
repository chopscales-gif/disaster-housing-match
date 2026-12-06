import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate } from '../../src/db/migrate.js';
import { createDemoApp, DEMO_NOTICE, type DemoApp } from '../../src/demo/server.js';
import { TestBrowser } from '../support/screen.js';
import { dropTestDatabase } from '../support/database.js';

/**
 * The hosted demo (src/demo/server.ts) as a visitor reaches it: the front
 * page, a copy of one's own, the screens under their paths, the no-password
 * sign-in, and that copies are walled off from each other. Runs against the
 * local Docker database (npm run db:up), in a fresh throwaway database.
 */
const ADMIN_URL = process.env['DATABASE_URL'] ?? 'postgres://dlth:dlth_local_only@localhost:54417/dlth';
const dbName = `dlth_test_demo_${Date.now()}`;

let admin: pg.Pool;
let pool: pg.Pool;
let server: Server;
let app: DemoApp;
let base: string;
const failures: unknown[] = [];

beforeAll(async () => {
  admin = new pg.Pool({ connectionString: ADMIN_URL });
  await admin.query(`CREATE DATABASE ${dbName}`);
  const url = new URL(ADMIN_URL);
  url.pathname = `/${dbName}`;
  pool = new pg.Pool({ connectionString: url.toString() });
  await migrate(pool, path.resolve(import.meta.dirname, '../../db/migrations'));
  let handler: DemoApp['handle'] = (_req, res) => res.end();
  server = createServer((req, res) => handler(req, res));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  app = await createDemoApp({ owner: pool, service: pool, adminService: pool, publicUrl: base, maxCopiesPerDay: 7, perVisitor: { tenMinutes: 6, day: 100 }, onError: (e) => failures.push(e) });
  handler = (req, res) => app.handle(req, res);
});

afterAll(async () => {
  await app?.close();
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  await pool?.end();
  await dropTestDatabase(admin, dbName);
  await admin?.end();
});

/** Starts a copy in a new browser and returns the browser and the copy's path. */
async function newCopy(): Promise<{ browser: TestBrowser; copy: string }> {
  const browser = new TestBrowser(`${base}/`);
  const started = await browser.post('/start', {});
  expect(started.status).toBe(303);
  const copy = /^\/d\/[a-z0-9]{10}\/$/.exec(started.headers.get('location') ?? '')?.[0];
  if (!copy) throw new Error(`no copy: ${started.headers.get('location')}`);
  return { browser, copy };
}

/** Signs in on one screen of a copy through the demo's chooser, as the person named. */
async function signIn(browser: TestBrowser, copy: string, kind: string, name: string): Promise<Response> {
  const begun = await browser.get(`${copy}${kind}/sign-in/start`);
  const chooser = await browser.get(begun.headers.get('location')!);
  const page = await chooser.text();
  const link = new RegExp(`href="([^"]+)">${name}</a>`).exec(page)?.[1];
  if (!link) throw new Error(`${name} is not offered on the ${kind} screen`);
  return browser.get(link.replaceAll('&amp;', '&'));
}

describe('the hosted demo', () => {
  it('says what it is on the front page, and keeps search engines out', async () => {
    const res = await fetch(`${base}/`);
    const text = await res.text();
    expect(text).toContain('not affiliated with FEMA');
    expect(text).toContain('action="/start"');
    expect(res.headers.get('x-robots-tag')).toBe('noindex, nofollow');
    expect(await (await fetch(`${base}/robots.txt`)).text()).toBe('User-agent: *\nDisallow: /\n');
  });

  it('gives each visitor a copy with the story loaded, and the screens under its path with the demo notice', async () => {
    const { browser, copy } = await newCopy();
    expect(await (await browser.get(copy)).text()).toContain(`href="${copy}seat/caseworker"`);
    const back = await signIn(browser, copy, 'staff', 'Casey Caseworker');
    expect(back.status).toBe(303);
    expect(back.headers.get('location')).toBe(`${copy}staff/`);
    expect(back.headers.get('set-cookie')).toContain(`Path=${copy}staff`);
    const board = await (await browser.get(`${copy}staff/placements`)).text();
    expect(board).toContain('Proposed units (6)');
    expect(board).toContain(`href="${copy}staff/households/new"`);
    expect(board).toContain(DEMO_NOTICE);
    // Shared files (styles, map, photos) are served once for every copy, at /assets.
    expect(board).not.toMatch(/href="\/(?!d\/|assets\/)/);
    // Every screen links back to the copy, where the other screens are.
    expect(board).toContain(`href="${copy}staff/~copy"`);
    expect((await browser.get(`${copy}staff/~copy`)).headers.get('location')).toBe(copy);
    expect(failures).toEqual([]);
  });

  it('a hold made in one copy is not seen in another, and one copy\'s session does not open another', async () => {
    const first = await newCopy();
    await signIn(first.browser, first.copy, 'staff', 'Casey Caseworker');
    const board = await (await first.browser.get(`${first.copy}staff/placements`)).text();
    const csrf = /name="csrf" value="([^"]+)"/.exec(board)![1]!;
    const household = /name="household" value="([^"]+)"/.exec(board)![1]!;
    const unit = /name="unit" value="([^"]+)"/.exec(board)![1]!;
    const held = await first.browser.post(`${first.copy}staff/placements/hold`, { csrf, household, unit }, { Origin: base });
    expect(held.status).toBe(303);
    expect(held.headers.get('location')).toMatch(new RegExp(`^${first.copy}staff/placements/[0-9a-f-]{36}\\?notice=held$`));

    const second = await newCopy();
    await signIn(second.browser, second.copy, 'staff', 'Casey Caseworker');
    expect(await (await second.browser.get(`${second.copy}staff/placements`)).text()).toContain('Units held (0)');
    // The first visitor's cookie is for the first copy's path only; on the second it is not a session.
    expect((await first.browser.get(`${second.copy}staff/placements`)).headers.get('location')).toBe(`${second.copy}staff/sign-in`);
    expect(failures).toEqual([]);
  });

  it('the owner screen shows the owner their homes, and the administrator screen the roles', async () => {
    const { browser, copy } = await newCopy();
    await signIn(browser, copy, 'owner', 'Olivia Owner');
    const owner = await (await browser.get(`${copy}owner/`)).text();
    expect(owner).toContain('1720 S Sample St Unit 12');
    const adminBrowser = new TestBrowser(`${base}/`);
    adminBrowser.cookies.clear();
    await signIn(adminBrowser, copy, 'admin', 'Avery Administrator');
    expect(await (await adminBrowser.get(`${copy}admin/`)).text()).toContain('Riley Reviewer');
    expect(failures).toEqual([]);
  });

  it('never sends a sign-in to an address outside the demo, and says a cleared copy is gone', async () => {
    const state = 'a'.repeat(24);
    const elsewhere = await fetch(`${base}/sign-in-as?return=${encodeURIComponent('https://evil.example/d/abcdefghij/staff/sign-in/callback')}&state=${state}`);
    expect(elsewhere.status).toBe(400);
    const notCallback = await fetch(`${base}/sign-in-as?return=${encodeURIComponent(`${base}/d/abcdefghij/staff/placements`)}&state=${state}`);
    expect(notCallback.status).toBe(400);
    expect((await fetch(`${base}/d/zzzzzzzzzz/`)).status).toBe(410);
    expect((await fetch(`${base}/cron/reset`)).status).toBe(401);
  });

  it('starts a copy only from its own page, never for another site', async () => {
    const browser = new TestBrowser(`${base}/`);
    expect((await browser.post('/start', {}, { Origin: 'https://evil.example' })).status).toBe(403);
    expect((await browser.post('/start', {}, { 'Sec-Fetch-Site': 'cross-site' })).status).toBe(403);
    expect((await browser.get('/start')).headers.get('location')).toBe('/');
  });

  it('lets one visitor start only so many copies in ten minutes', async () => {
    // Six in ten minutes are allowed here; the tests above started four from this address.
    for (let i = 0; i < 2; i += 1) expect((await new TestBrowser(`${base}/`).post('/start', {})).status).toBe(303);
    const slowed = await new TestBrowser(`${base}/`).post('/start', {});
    expect(slowed.status).toBe(429);
    expect(await slowed.text()).toContain('started several copies in a short time');
    // Another visitor is not held back by this one.
    expect((await new TestBrowser(`${base}/`).post('/start', {}, { 'X-Forwarded-For': '203.0.113.7' })).status).toBe(303);
  });

  it('stops starting copies past the day\'s limit, for everyone', async () => {
    // Seven a day are allowed here, and seven have been started.
    const refused = await new TestBrowser(`${base}/`).post('/start', {}, { 'X-Forwarded-For': '203.0.113.8' });
    expect(refused.status).toBe(503);
    expect(await refused.text()).toContain('please come back tomorrow');
    expect((await pool.query("SELECT count(*)::int AS n FROM disasters WHERE declaration_number LIKE 'DEMO-%'")).rows[0].n).toBe(7);
    // What is kept about who started them is a short hash, never the address.
    const visitors = (await pool.query('SELECT DISTINCT visitor FROM demo_copy_starts')).rows.map((r) => r.visitor as string);
    expect(visitors.every((v) => /^[0-9a-f]{16}$/.test(v))).toBe(true);
  });
});
