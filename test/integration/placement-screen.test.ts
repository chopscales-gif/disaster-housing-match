import path from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { grantAccess } from '../../src/auth/admin.js';
import { migrate } from '../../src/db/migrate.js';
import { getPlacement, listPlacements } from '../../src/placement/placements.js';
import { DEFAULT_PLACEMENT_POLICY } from '../../src/placement/policy.js';
import {
  createDataSource,
  createDisaster,
  recordVacancyConfirmation,
  registerHousehold,
  registerUnit,
  withDisaster,
} from '../../src/registry/repository.js';
import { PEOPLE, startTestScreen, type TestBrowser, type TestScreen } from '../support/screen.js';
import { CALENDAR, dropTestDatabase } from '../support/database.js';

/**
 * The caseworker's pages, through the screen as a browser reaches it. Runs
 * against the local Docker database (npm run db:up), in a fresh throwaway
 * database. Every household and unit is made up.
 *
 * What a placement does is tested in placement.test.ts. This file tests who
 * may reach it, what the pages say and send, and that holds run out by
 * themselves.
 */
const ADMIN_URL = process.env['DATABASE_URL'] ?? 'postgres://dlth:dlth_local_only@localhost:54417/dlth';
const dbName = `dlth_test_placement_screen_${Date.now()}`;
const BOX = { minLat: 34, maxLat: 36, minLon: -91, maxLon: -89 };
const MINUTE = 60_000;
/** Short holds, so one can run out inside a session, which ends after 30 idle minutes. */
const QUARTER_HOUR_HOLDS = { ...DEFAULT_PLACEMENT_POLICY, version: 'test-quarter-hour', holdHours: 0.25, extensionHours: 0.25 };
const EXPIRY_ACTOR = 'system: hold expiry';

let admin: pg.Pool;
let pool: pg.Pool;
let sourceId: string;
let scenes = 0;

beforeAll(async () => {
  admin = new pg.Pool({ connectionString: ADMIN_URL });
  await admin.query(`CREATE DATABASE ${dbName}`);
  const url = new URL(ADMIN_URL);
  url.pathname = `/${dbName}`;
  pool = new pg.Pool({ connectionString: url.toString() });
  await migrate(pool, path.resolve(import.meta.dirname, '../../db/migrations'));
  sourceId = await createDataSource(pool, { name: 'synthetic-placement-screen', kind: 'synthetic', sourceClass: 'rental_data_api' });
});

afterAll(async () => {
  await pool?.end();
  await dropTestDatabase(admin, dbName);
  await admin?.end();
});

interface Scene {
  disaster: string;
  /** Unit IDs, nearest to the households first. Unit i is at "{i + 1} Synthetic Street". */
  units: string[];
  /** Case IDs, the first registered first. */
  cases: string[];
  refs: string[];
}

async function scene(units: number, households: number): Promise<Scene> {
  scenes += 1;
  const disaster = await createDisaster(pool, { declarationNumber: `DR-PSCREEN-${scenes}`, name: `Synthetic placement screen ${scenes}`, declaredArea: BOX, commutePerimeter: BOX, ...CALENDAR });
  const unitIds: string[] = [];
  const cases: string[] = [];
  await withDisaster(pool, disaster, 'test setup', async (s) => {
    for (let i = 0; i < units; i += 1) {
      const { id } = await registerUnit(s, {
        sourceId, sourceRef: `unit-${i}`, addressText: `${i + 1} Synthetic Street`, location: { lat: 35 + (i + 1) * 0.05, lon: -90 },
        bedrooms: 2, monthlyRentCents: 150_000, fmrCents: 150_000, petsAllowed: [], accessibility: {}, programFit: 'direct_lease', rentApprovalGranted: 'none',
      });
      await recordVacancyConfirmation(s, { unitId: id, stillVacant: true, channel: 'portal', confirmedAt: new Date(Date.now() - MINUTE) });
      unitIds.push(id);
    }
    for (let i = 0; i < households; i += 1) {
      const caseId = `SYNCASE-${scenes}-${i}`;
      await registerHousehold(s, {
        caseId, householdSize: 3, requiredAccessibility: [], pets: [], anchors: [{ kind: 'work', location: { lat: 35, lon: -90 } }],
        priorityTier: 1, registeredAt: new Date(Date.UTC(2026, 10, 1 + i)),
      });
      cases.push(caseId);
    }
  });
  const refs = await pool.query<{ case_id: string; ref: string }>('SELECT case_id, ref FROM households WHERE disaster_id = $1', [disaster]);
  return { disaster, units: unitIds, cases, refs: cases.map((c) => refs.rows.find((r) => r.case_id === c)!.ref) };
}

/** A screen over a scene, a signed-in caseworker, and a clock the test moves. */
async function caseworkerScreen(sc: Scene, options: { roles?: ('reviewer' | 'caseworker')[]; holdExpiryEverySeconds?: number; policy?: typeof DEFAULT_PLACEMENT_POLICY } = {}) {
  const failures: unknown[] = [];
  let ahead = 0;
  const test = await startTestScreen(pool, sc.disaster, {
    roles: options.roles ?? ['caseworker'],
    screen: {
      onError: (e) => failures.push(e),
      clock: () => new Date(Date.now() + ahead),
      holdExpiryEverySeconds: options.holdExpiryEverySeconds ?? 0,
      placementPolicy: options.policy ?? DEFAULT_PLACEMENT_POLICY,
    },
  });
  const token = () => test.browser.formToken('/placements');
  return {
    test, failures, token,
    advance: (ms: number) => { ahead += ms; },
    now: () => new Date(Date.now() + ahead),
    get: (pathname: string) => test.browser.get(pathname),
    post: async (pathname: string, fields: Record<string, string> = {}) => test.browser.post(pathname, { csrf: await token(), ...fields }),
    /** Runs the match, holds unit `i` for household `i`, and returns the placement's ID. */
    hold: async (i = 0): Promise<string> => {
      const matched = await test.browser.post('/placements/match', { csrf: await token() });
      if (matched.status !== 303) throw new Error(`match answered ${matched.status}`);
      const res = await test.browser.post('/placements/hold', { csrf: await token(), household: sc.refs[i]!, unit: sc.units[i]! });
      const to = res.headers.get('location') ?? '';
      const found = /^\/placements\/([0-9a-f-]{36})\?notice=held$/.exec(to);
      if (res.status !== 303 || !found) throw new Error(`hold answered ${res.status} ${to}: ${await res.text()}`);
      return found[1]!;
    },
  };
}

const audits = async (disaster: string, action: string) =>
  (await pool.query<{ actor: string; entity_id: string; detail: Record<string, unknown> }>(
    'SELECT actor, entity_id, detail FROM audit_log WHERE disaster_id = $1 AND action = $2 ORDER BY id', [disaster, action],
  )).rows;
const placementRow = (sc: Scene, id: string) => withDisaster(pool, sc.disaster, 'test check', (s) => getPlacement(s, id));
/** The one hold open in a scene. */
const heldId = async (sc: Scene): Promise<string> => {
  const open = await withDisaster(pool, sc.disaster, 'test check', (s) => listPlacements(s, { open: true }));
  if (open.length !== 1 || open[0]!.state !== 'held') throw new Error(`expected one hold, found ${open.length} open placements`);
  return open[0]!.id;
};
const signInAs = async (test: TestScreen, person: number): Promise<TestBrowser> => {
  const browser = test.newBrowser();
  const back = await browser.signIn(person);
  if (back.status !== 303) throw new Error(`sign-in answered ${back.status}`);
  return browser;
};
/** Every address, form target and hidden value on a page: what a browser's history, a proxy or a server log could keep. */
const addressesOn = (page: string) => [...page.matchAll(/(?:href|action|value)="([^"]*)"/g)].map((m) => m[1]!);

describe('who may reach the placement pages', () => {
  let sc: Scene;
  let cw: Awaited<ReturnType<typeof caseworkerScreen>>;
  let reviewer: TestBrowser;

  beforeAll(async () => {
    sc = await scene(1, 1);
    cw = await caseworkerScreen(sc);
    await grantAccess(pool, { disasterId: sc.disaster, issuer: cw.test.idp.issuer, subject: PEOPLE[1]!.subject, displayName: 'Only A Reviewer', role: 'reviewer', by: 'Test Administrator' });
    reviewer = await signInAs(cw.test, 1);
  });
  afterAll(async () => {
    await cw?.test.close();
    expect(cw.failures).toEqual([]);
  });

  it('sends a caseworker who is not a reviewer from the front door to the placements', async () => {
    const res = await cw.get('/');
    expect([res.status, res.headers.get('location')]).toEqual([303, '/households']);
    const page = await (await cw.get('/households')).text();
    expect(page).toContain('<li><a href="/households" aria-current="page">My families</a></li>');
    expect(page).toContain('<li><a href="/placements">All households</a></li>');
    expect(page).not.toContain('Waiting for review');
    expect(page).not.toContain('Decisions made');
  });

  it('refuses a caseworker the review pages and forms, and records each attempt', async () => {
    const before = (await audits(sc.disaster, 'auth.not_permitted')).length;
    const page = await cw.get('/decisions');
    expect(page.status).toBe(403);
    const text = await page.text();
    expect(text).toContain('Not yours to open');
    expect(text).toContain('for people with the reviewer role');
    expect((await cw.get(`/units/${sc.units[0]}`)).status).toBe(403);
    expect((await cw.post(`/units/${sc.units[0]}/program-fit`, { fit: 'not_direct_lease', note: 'x' })).status).toBe(403);
    expect((await pool.query('SELECT program_fit FROM units WHERE id = $1', [sc.units[0]])).rows[0].program_fit).toBe('direct_lease');

    const logged = (await audits(sc.disaster, 'auth.not_permitted')).slice(before);
    expect(logged.map((r) => [r.actor, r.detail])).toEqual([
      [cw.test.actor, { accountId: cw.test.accountId, needs: 'reviewer', method: 'GET', area: 'decisions' }],
      [cw.test.actor, { accountId: cw.test.accountId, needs: 'reviewer', method: 'GET', area: 'units' }],
      [cw.test.actor, { accountId: cw.test.accountId, needs: 'reviewer', method: 'POST', area: 'units' }],
    ]);
  });

  it('refuses a reviewer who is not a caseworker the placement pages and forms, and changes nothing', async () => {
    const before = (await audits(sc.disaster, 'auth.not_permitted')).length;
    const front = await reviewer.get('/');
    expect(front.status).toBe(200);
    const frontPage = await front.text();
    expect(frontPage).toContain('Waiting for review');
    expect(frontPage).not.toContain('href="/placements"');
    const csrf = /name="csrf" value="([^"]+)"/.exec(frontPage)![1]!;

    for (const at of ['/placements', `/households/${sc.refs[0]}`, '/placements/00000000-0000-4000-8000-000000000000']) {
      const res = await reviewer.get(at);
      expect(res.status).toBe(403);
      const text = await res.text();
      expect(text).toContain('for people with the caseworker role');
      expect(text).not.toContain(sc.cases[0]);
    }
    expect((await reviewer.post('/placements/match', { csrf })).status).toBe(403);
    expect((await reviewer.post('/placements/hold', { csrf, household: sc.refs[0]!, unit: sc.units[0]! })).status).toBe(403);
    expect((await reviewer.post(`/households/${sc.refs[0]}/close`, { csrf, reason: 'not mine to close' })).status).toBe(403);

    expect((await pool.query('SELECT count(*)::int AS n FROM match_runs WHERE disaster_id = $1', [sc.disaster])).rows[0].n).toBe(0);
    expect((await pool.query('SELECT closed_at FROM households WHERE disaster_id = $1', [sc.disaster])).rows[0].closed_at).toBeNull();
    const logged = (await audits(sc.disaster, 'auth.not_permitted')).slice(before);
    expect(logged.map((r) => [r.detail['needs'], r.detail['method'], r.detail['area']])).toEqual([
      ['caseworker', 'GET', 'placements'], ['caseworker', 'GET', 'households'], ['caseworker', 'GET', 'placements'],
      ['caseworker', 'POST', 'placements'], ['caseworker', 'POST', 'placements'], ['caseworker', 'POST', 'households'],
    ]);
    // What was refused is recorded without the household's ref.
    expect(JSON.stringify(logged)).not.toContain(sc.refs[0]);
  });

  it('lets anyone signed in sign out, whatever their role', async () => {
    const other = await signInAs(cw.test, 1);
    const csrf = await other.formToken('/');
    const res = await other.post('/sign-out', { csrf });
    expect(res.status).toBe(303);
    expect((await other.get('/')).headers.get('location')).toMatch(/^\/sign-in/);
  });

  it('sends someone who is not signed in to sign in, and tells them nothing', async () => {
    const stranger = cw.test.newBrowser();
    for (const at of ['/placements', `/households/${sc.refs[0]}`]) {
      const res = await stranger.get(at);
      expect([res.status, res.headers.get('location')]).toEqual([303, '/sign-in']);
    }
    const res = await stranger.post('/placements/match', { csrf: 'none' });
    expect(res.status).toBe(401);
    expect((await pool.query('SELECT count(*)::int AS n FROM match_runs WHERE disaster_id = $1', [sc.disaster])).rows[0].n).toBe(0);
  });

  it('gives a person with both roles both areas, and a link from a placement to its unit', async () => {
    const both = await scene(1, 1);
    const screen = await caseworkerScreen(both, { roles: ['reviewer', 'caseworker'] });
    try {
      const front = await (await screen.get('/')).text();
      expect(front).toContain('Waiting for review');
      expect(front).toContain('<li><a href="/households">My families</a></li>');
      const id = await screen.hold();
      const page = await (await screen.get(`/placements/${id}`)).text();
      expect(page).toContain(`<a href="/units/${both.units[0]}">1 Synthetic Street</a>`);
      expect((await screen.get(`/units/${both.units[0]}`)).status).toBe(200);
    } finally {
      await screen.test.close();
    }
    expect(screen.failures).toEqual([]);
  });
});

describe('the placements page', () => {
  let sc: Scene;
  let cw: Awaited<ReturnType<typeof caseworkerScreen>>;

  beforeAll(async () => {
    sc = await scene(2, 3);
    cw = await caseworkerScreen(sc);
  });
  afterAll(async () => {
    await cw?.test.close();
    expect(cw.failures).toEqual([]);
  });

  it('says so when no match has been run, and lists everyone as waiting', async () => {
    const res = await cw.get('/placements');
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const page = await res.text();
    expect(page).toContain('No match has been run in this disaster.');
    expect(page).toContain('Proposed units (0)');
    expect(page).toContain('Households waiting with no proposal (3)');
    expect(page).toContain('Not in the newest match run');
    expect(page).toContain('A hold lasts 72 hours and can be given 72 hours more, 2 times at most.');
  });

  it('refuses a form without the session\'s token, or from another site, and records it without the household', async () => {
    const good = await cw.token();
    expect((await cw.test.browser.post('/placements/match', { csrf: 'wrong' })).status).toBe(403);
    expect((await cw.test.browser.post('/placements/match', { csrf: good }, { Origin: 'https://evil.example' })).status).toBe(403);
    expect((await cw.test.browser.post(`/households/${sc.refs[0]}/close`, { csrf: 'wrong', reason: 'x' })).status).toBe(403);
    expect((await pool.query('SELECT count(*)::int AS n FROM match_runs WHERE disaster_id = $1', [sc.disaster])).rows[0].n).toBe(0);
    const logged = await audits(sc.disaster, 'auth.form_refused');
    expect(logged.map((r) => r.detail['path'])).toEqual(['placements/match', 'placements/match', 'households/close']);
    expect(JSON.stringify(logged)).not.toContain(sc.refs[0]);
  });

  it('runs the match under the caseworker\'s name and shows what it proposes', async () => {
    const res = await cw.post('/placements/match');
    expect([res.status, res.headers.get('location')]).toEqual([303, '/placements?notice=matched']);
    const runs = await pool.query('SELECT actor FROM match_runs WHERE disaster_id = $1', [sc.disaster]);
    expect(runs.rows).toEqual([{ actor: cw.test.actor }]);

    const page = await (await cw.get('/placements?notice=matched')).text();
    expect(page).toContain('<div class="done" role="status"><p>The match was run. Every waiting family&#39;s proposal was worked out afresh.</p></div>');
    expect(page).toContain('Proposed units (2)');
    expect(page).toContain('Households waiting with no proposal (1)');
    expect(page).toContain(`<a href="/households/${sc.refs[0]}">${sc.cases[0]}</a>`);
    expect(page).toContain(`<button type="submit">Hold<span class="sr"> 1 Synthetic Street for household ${sc.cases[0]}</span></button>`);
    expect(page).toContain(`<input type="hidden" name="household" value="${sc.refs[0]}">`);
    expect(page).toContain(`<input type="hidden" name="unit" value="${sc.units[0]}">`);
    // The source of these units did not say what the rent covers, and the page says so.
    expect(page).toContain('did not say');
    // A notice comes from a fixed list, never from the address.
    expect(await (await cw.get('/placements?notice=<script>')).text()).not.toContain('<script>');
  });

  it('never puts a case ID in an address, a form target or a hidden field', async () => {
    const id = await cw.hold(1);
    const pages = [
      await (await cw.get('/placements')).text(),
      await (await cw.get(`/placements/${id}`)).text(),
      await (await cw.get(`/households/${sc.refs[1]}`)).text(),
    ];
    for (const page of pages) {
      expect(page).toContain(sc.cases[1]);
      for (const address of addressesOn(page)) expect(address).not.toContain('SYNCASE');
    }
    expect((await cw.get(`/households/${sc.cases[1]}`)).status).toBe(404);
    await cw.post(`/placements/${id}/release`, { reason: 'set up for the next test' });
  });

  it('refuses a hold the newest run does not propose, and shows the page again with the reason', async () => {
    await cw.post('/placements/match');
    const wrongUnit = await cw.post('/placements/hold', { household: sc.refs[0]!, unit: sc.units[1]! });
    expect(wrongUnit.status).toBe(409);
    const page = await wrongUnit.text();
    expect(page).toContain('role="alert"');
    expect(page).toContain(`proposes a different unit for household ${sc.cases[0]}. Nothing was held.`);
    expect(page).toContain('Proposed units (2)');

    const noUnit = await cw.post('/placements/hold', { household: sc.refs[2]!, unit: sc.units[0]! });
    expect(noUnit.status).toBe(409);
    expect(await noUnit.text()).toContain(`proposes no unit for household ${sc.cases[2]}`);
    for (const fields of [{}, { household: sc.cases[0]!, unit: sc.units[0]! }, { household: sc.refs[0]!, unit: 'x' }]) {
      const res = await cw.post('/placements/hold', fields);
      expect(res.status).toBe(409);
      expect(await res.text()).toContain('The form did not say which unit to hold for which household.');
    }
    const stranger = await cw.post('/placements/hold', { household: '00000000-0000-4000-8000-000000000000', unit: sc.units[0]! });
    expect(stranger.status).toBe(409);
    expect(await stranger.text()).toContain('That household is not in this disaster.');
    expect(await withDisaster(pool, sc.disaster, 'test check', (s) => listPlacements(s, { open: true }))).toEqual([]);
  });

  it('holds a proposed unit under the caseworker\'s name and shows the hold', async () => {
    const before = cw.now();
    const res = await cw.post('/placements/hold', { household: sc.refs[0]!, unit: sc.units[0]! });
    expect(res.status).toBe(303);
    const at = res.headers.get('location')!;
    const id = /^\/placements\/([0-9a-f-]{36})\?notice=held$/.exec(at)![1]!;
    const placed = (await placementRow(sc, id))!;
    expect(placed).toMatchObject({ state: 'held', caseId: sc.cases[0], unitId: sc.units[0], createdBy: cw.test.actor, policy: DEFAULT_PLACEMENT_POLICY });
    expect(placed.heldAt.getTime()).toBeGreaterThanOrEqual(before.getTime());
    expect(placed.expiresAt.getTime() - placed.heldAt.getTime()).toBe(72 * 60 * MINUTE);
    expect((await audits(sc.disaster, 'placement.held')).at(-1)).toMatchObject({ actor: cw.test.actor, entity_id: id });

    const page = await (await cw.get(at)).text();
    expect(page).toContain('<h1>Held: 1 Synthetic Street</h1>');
    expect(page).toContain('The home is held for the family.');
    expect(page).toContain(`<a href="/households/${sc.refs[0]}">${sc.cases[0]}</a>`);
    // A caseworker who is not a reviewer gets the address, not a link to a page they cannot open.
    expect(page).toContain('<dt>Address</dt><dd>1 Synthetic Street</dd>');
    expect(page).toContain('<dt>Utilities the rent covers</dt><dd>The source did not say</dd>');
    expect(page).toContain('<dt>Landlord</dt><dd>No contact on file</dd>');
    expect(page).toContain('left)');
    for (const action of ['lease', 'extend', 'decline', 'release']) expect(page).toContain(`action="/placements/${id}/${action}"`);
    expect(page).toContain('An applicant is expected to accept the first offer of housing assistance');

    const board = await (await cw.get('/placements')).text();
    expect(board).toContain('Units held (1)');
    expect(board).toContain(`<a href="/placements/${id}">1 Synthetic Street</a>`);
    expect(board).toContain('Proposed units (1)');

    const household = await (await cw.get(`/households/${sc.refs[0]}`)).text();
    expect(household).toContain(`<a href="/placements/${id}">A unit is held for it</a>`);
    expect(household).toContain('This household cannot be closed while a unit is held for it.');
    expect(household).toContain('<dt>Places it needs to stay near</dt><dd><ul><li>work, near 35.000, -90.000</li></ul></dd>');
    // Rounded to about 100 m, never the exact point.
    expect(household).not.toMatch(/35\.\d{4}|-90\.\d{4}/);
    const close = await cw.post(`/households/${sc.refs[0]}/close`, { reason: 'trying anyway' });
    expect(close.status).toBe(409);
    expect(await close.text()).toContain('has a unit held for it. Release the hold first.');
  });

  it('answers 404 for what is not there', async () => {
    const nobody = '00000000-0000-4000-8000-000000000000';
    for (const at of [`/placements/${nobody}`, `/households/${nobody}`, '/placements/not-an-id', '/placements/a/b/c', '/households/a/b/c', `/homes/${nobody}`, '/homes/not-an-id', '/alerts/x']) {
      expect((await cw.get(at)).status, at).toBe(404);
    }
    for (const at of [`/placements/${nobody}/explode`, '/placements/elsewhere', `/households/${nobody}/open`, '/households/not-a-ref/close']) {
      expect((await cw.post(at, { reason: 'x' })).status, at).toBe(404);
    }
    expect((await cw.post(`/placements/${nobody}/release`, { reason: 'x' })).status).toBe(404);
    expect((await cw.post(`/households/${nobody}/close`, { reason: 'x' })).status).toBe(404);

    // A placement or a household of another disaster is not there either.
    const other = await scene(1, 1);
    const theirs = await caseworkerScreen(other);
    try {
      const id = await theirs.hold();
      expect((await cw.get(`/placements/${id}`)).status).toBe(404);
      expect((await cw.post(`/placements/${id}/release`, { reason: 'not mine' })).status).toBe(404);
      expect((await cw.get(`/households/${other.refs[0]}`)).status).toBe(404);
      expect((await cw.post(`/households/${other.refs[0]}/close`, { reason: 'not mine' })).status).toBe(404);
      expect((await placementRow(other, id))!.state).toBe('held');
    } finally {
      await theirs.test.close();
    }
  });
});

describe('what a caseworker does to a hold', () => {
  let sc: Scene;
  let cw: Awaited<ReturnType<typeof caseworkerScreen>>;

  beforeAll(async () => {
    sc = await scene(1, 1);
    cw = await caseworkerScreen(sc);
  });
  afterAll(async () => {
    await cw?.test.close();
    expect(cw.failures).toEqual([]);
  });

  it('shows the page again, with what was typed, when a form is refused', async () => {
    const id = await cw.hold();
    const blank = await cw.post(`/placements/${id}/extend`, { reason: '   ' });
    expect(blank.status).toBe(409);
    expect(await blank.text()).toContain('<div class="alert" role="alert"><p>A reason is required.</p></div>');

    const nobody = await cw.post(`/placements/${id}/decline`, { reason: 'Too far <from> the school' });
    expect(nobody.status).toBe(409);
    const page = await nobody.text();
    expect(page).toContain('Choose who said no.');
    // What was typed is back in the form it was typed in, and in no other.
    expect(page).toMatch(/<textarea id="decline-reason"[^>]*>Too far &lt;from&gt; the school<\/textarea>/);
    expect(page).toMatch(/<textarea id="release-reason"[^>]*><\/textarea>/);

    const noReason = await cw.post(`/placements/${id}/decline`, { by: 'landlord', reason: '' });
    expect(noReason.status).toBe(409);
    expect(await noReason.text()).toMatch(/name="by" value="landlord" required checked/);
    const madeUp = await cw.post(`/placements/${id}/decline`, { by: 'neighbour', reason: 'x' });
    expect(madeUp.status).toBe(409);
    expect((await placementRow(sc, id))!).toMatchObject({ state: 'held', extensions: 0 });
  });

  it('extends as often as the settings allow, then says it cannot', async () => {
    const id = await heldId(sc);
    for (const n of [1, 2]) {
      const res = await cw.post(`/placements/${id}/extend`, { reason: `Landlord needs until Friday (${n})` });
      expect([res.status, res.headers.get('location')]).toEqual([303, `/placements/${id}?notice=extended`]);
    }
    const page = await (await cw.get(`/placements/${id}?notice=extended`)).text();
    expect(page).toContain('The hold was given more time.');
    expect(page).toContain('This hold cannot be given more time: it has been extended 2 of 2 times.');
    expect(page).not.toContain(`action="/placements/${id}/extend"`);
    expect(page).toContain('Landlord needs until Friday (2)');
    const again = await cw.post(`/placements/${id}/extend`, { reason: 'once more' });
    expect(again.status).toBe(409);
    expect((await placementRow(sc, id))!.extensions).toBe(2);
  });

  it('records a decline, keeps the unit from the household, and lets a person take that back', async () => {
    const id = await heldId(sc);
    const res = await cw.post(`/placements/${id}/decline`, { by: 'household', reason: 'Too far from the school' });
    expect([res.status, res.headers.get('location')]).toEqual([303, `/placements/${id}?notice=declined`]);
    expect((await placementRow(sc, id))!).toMatchObject({ state: 'declined', declinedBy: 'household' });
    expect((await audits(sc.disaster, 'placement.declined')).at(-1)!.actor).toBe(cw.test.actor);

    let page = await (await cw.get(`/placements/${id}`)).text();
    expect(page).toContain('<h1>Declined by the household: 1 Synthetic Street</h1>');
    expect(page).toContain(`action="/placements/${id}/allow-again"`);
    expect(page).toContain('because an offer of it was declined');
    expect(page).not.toContain(`action="/placements/${id}/release"`);

    let household = await (await cw.get(`/households/${sc.refs[0]}`)).text();
    expect(household).toContain('This household has itself declined 1 offer recorded here.');
    expect(household).toContain('Units not proposed to this household (1)');
    expect(household).toContain(`<a href="/placements/${id}">Open the placement<span class="sr"> of 1 Synthetic Street</span></a>`);

    await cw.post('/placements/match');
    const board = await (await cw.get('/placements')).text();
    expect(board).toContain('Proposed units (0)');
    expect(board).toContain('Households waiting with no proposal (1)');

    expect((await cw.post(`/placements/${id}/allow-again`, { reason: ' ' })).status).toBe(409);
    const allowed = await cw.post(`/placements/${id}/allow-again`, { reason: 'Entered against the wrong household' });
    expect([allowed.status, allowed.headers.get('location')]).toEqual([303, `/placements/${id}?notice=allowed`]);
    expect((await audits(sc.disaster, 'placement.pair_allowed_again')).at(-1)).toMatchObject({ actor: cw.test.actor, entity_id: id });

    page = await (await cw.get(`/placements/${id}?notice=allowed`)).text();
    expect(page).toContain('This unit may be proposed to this household again, from the next match run.');
    expect(page).toContain('that this no longer counts against the unit for this household: Entered against the wrong household');
    expect(page).not.toContain(`action="/placements/${id}/allow-again"`);
    expect((await cw.post(`/placements/${id}/allow-again`, { reason: 'twice' })).status).toBe(409);

    household = await (await cw.get(`/households/${sc.refs[0]}`)).text();
    expect(household).toContain('Units not proposed to this household (0)');
    expect(household).toContain('Declined by the household. Since taken back: it no longer counts');
    expect(household).not.toContain('This household has itself declined');
    await cw.post('/placements/match');
    expect(await (await cw.get('/placements')).text()).toContain('Proposed units (1)');
  });

  it('records a lease and its end, and closes a household that no longer needs a unit', async () => {
    const id = await cw.hold();
    const leased = await cw.post(`/placements/${id}/lease`, { reason: 'Signed lease on file with the landlord' });
    expect([leased.status, leased.headers.get('location')]).toEqual([303, `/placements/${id}?notice=leased`]);
    expect((await placementRow(sc, id))!.state).toBe('leased');
    expect((await pool.query('SELECT status FROM units WHERE id = $1', [sc.units[0]])).rows[0].status).toBe('leased');

    let page = await (await cw.get(`/placements/${id}`)).text();
    expect(page).toContain('<h1>Leased: 1 Synthetic Street</h1>');
    expect(page).toContain(`action="/placements/${id}/end-lease"`);
    expect(page).not.toContain(`action="/placements/${id}/extend"`);
    const board = await (await cw.get('/placements')).text();
    expect(board).toContain('Units leased (1)');
    expect(board).toContain('Units held (0)');
    expect(await (await cw.get(`/households/${sc.refs[0]}`)).text()).toContain('it has a lease. Record the end of the lease first.');

    const unsaid = await cw.post(`/placements/${id}/end-lease`, { reason: 'Moved to a permanent home' });
    expect(unsaid.status).toBe(409);
    page = await unsaid.text();
    expect(page).toContain('Say whether the household still needs a unit.');
    expect(page).toMatch(/<textarea id="end-reason"[^>]*>Moved to a permanent home<\/textarea>/);
    // Releasing is for a hold, not a lease.
    expect((await cw.post(`/placements/${id}/release`, { reason: 'x' })).status).toBe(409);

    const noOffer = await cw.post(`/placements/${id}/end-lease`, { needs: 'no', reason: 'Moved to a permanent home' });
    expect(noOffer.status).toBe(409);
    expect(await noOffer.text()).toContain('Say whether the unit can be offered to another household.');

    const ended = await cw.post(`/placements/${id}/end-lease`, { needs: 'no', offer: 'yes', reason: 'Moved to a permanent home' });
    expect([ended.status, ended.headers.get('location')]).toEqual([303, `/placements/${id}?notice=lease-ended`]);
    expect((await placementRow(sc, id))!.state).toBe('ended');
    expect((await pool.query('SELECT status FROM units WHERE id = $1', [sc.units[0]])).rows[0].status).toBe('available');
    page = await (await cw.get(`/placements/${id}`)).text();
    expect(page).toContain('This placement is closed. Nothing more can be done to it.');

    const household = await (await cw.get(`/households/${sc.refs[0]}`)).text();
    expect(household).toContain(`by ${cw.test.actor}`);
    expect(household).toContain(`action="/households/${sc.refs[0]}/reopen"`);
    expect(await (await cw.get('/placements')).text()).toContain('Households waiting with no proposal (0)');
  });

  it('reopens and closes a household, with a reason each time', async () => {
    const at = `/households/${sc.refs[0]}`;
    const blank = await cw.post(`${at}/reopen`, { reason: '' });
    expect(blank.status).toBe(409);
    expect(await blank.text()).toContain('A reason is required.');
    const reopened = await cw.post(`${at}/reopen`, { reason: 'The permanent home fell through' });
    expect([reopened.status, reopened.headers.get('location')]).toEqual([303, `${at}?notice=household-reopened`]);
    let page = await (await cw.get(`${at}?notice=household-reopened`)).text();
    expect(page).toContain('The household was reopened.');
    expect(page).toContain('<dt>Now</dt><dd>Waiting for a unit</dd>');
    expect((await cw.post(`${at}/reopen`, { reason: 'twice' })).status).toBe(409);

    const closed = await cw.post(`${at}/close`, { reason: 'Found housing with family' });
    expect([closed.status, closed.headers.get('location')]).toEqual([303, `${at}?notice=household-closed`]);
    page = await (await cw.get(at)).text();
    expect(page).toContain(`by ${cw.test.actor}: Found housing with family`);
    const twice = await cw.post(`${at}/close`, { reason: 'Kept <text>' });
    expect(twice.status).toBe(409);
    expect(await twice.text()).toMatch(/<textarea id="reopen-reason"[^>]*>Kept &lt;text&gt;<\/textarea>/);
    expect((await audits(sc.disaster, 'household.closed')).at(-1)!.actor).toBe(cw.test.actor);
  });
});

describe('a hold that runs out', () => {
  it('is ended when a placement page is next opened, under the system\'s name, and the unit can be held again', async () => {
    const sc = await scene(1, 1);
    const cw = await caseworkerScreen(sc, { policy: QUARTER_HOUR_HOLDS });
    try {
      const id = await cw.hold();
      cw.advance(14 * MINUTE);
      const before = await (await cw.get(`/placements/${id}`)).text();
      expect(before).toContain('<h1>Held: 1 Synthetic Street</h1>');
      expect((await placementRow(sc, id))!.state).toBe('held');

      cw.advance(2 * MINUTE);
      const page = await (await cw.get(`/placements/${id}`)).text();
      expect(page).toContain('<h1>Ran out with nobody acting: 1 Synthetic Street</h1>');
      expect(page).not.toContain(`action="/placements/${id}/lease"`);
      expect(page).toContain(EXPIRY_ACTOR);
      expect((await placementRow(sc, id))!.state).toBe('expired');
      expect((await audits(sc.disaster, 'placement.expired')).map((r) => [r.actor, r.entity_id])).toEqual([[EXPIRY_ACTOR, id]]);
      expect((await pool.query('SELECT status FROM units WHERE id = $1', [sc.units[0]])).rows[0].status).toBe('available');

      // A form sent from a page opened before the hold ran out is refused, and says why.
      const late = await cw.post(`/placements/${id}/lease`, { reason: 'Signed this morning' });
      expect(late.status).toBe(409);
      expect((await placementRow(sc, id))!.state).toBe('expired');

      const board = await (await cw.get('/placements')).text();
      expect(board).toContain('Units held (0)');
      // The newest run still proposes this unit for this household, and it is on offer again, so it can be taken up without another run.
      expect(board).toContain('Proposed units (1)');
      const again = await cw.post('/placements/hold', { household: sc.refs[0]!, unit: sc.units[0]! });
      expect(again.status).toBe(303);
    } finally {
      await cw.test.close();
    }
    expect(cw.failures).toEqual([]);
  });

  it('is ended by the board and by running the match, before either looks', async () => {
    const sc = await scene(1, 1);
    const cw = await caseworkerScreen(sc, { policy: QUARTER_HOUR_HOLDS });
    try {
      const first = await cw.hold();
      cw.advance(16 * MINUTE);
      // The match is run without the page being opened first.
      const matched = await cw.post('/placements/match');
      expect(matched.status).toBe(303);
      expect((await placementRow(sc, first))!.state).toBe('expired');
      expect(await (await cw.get('/placements')).text()).toContain('Proposed units (1)');

      // A second hold of the same unit for the same household that runs out is one too many: the pair is not proposed again.
      const held = await cw.post('/placements/hold', { household: sc.refs[0]!, unit: sc.units[0]! });
      const second = /^\/placements\/([0-9a-f-]{36})/.exec(held.headers.get('location')!)![1]!;
      cw.advance(16 * MINUTE);
      const board = await (await cw.get('/placements')).text();
      expect(board).toContain('Units held (0)');
      expect((await placementRow(sc, second))!.state).toBe('expired');
      await cw.post('/placements/match');
      expect(await (await cw.get('/placements')).text()).toContain('Proposed units (0)');

      const page = await (await cw.get(`/placements/${second}`)).text();
      expect(page).toContain('because holds of it ran out with nobody acting');
      expect(await (await cw.get(`/households/${sc.refs[0]}`)).text()).toContain('Holds of it ran out with nobody acting');
      const allowed = await cw.post(`/placements/${second}/allow-again`, { reason: 'The household was in hospital' });
      expect(allowed.status).toBe(303);
      await cw.post('/placements/match');
      expect(await (await cw.get('/placements')).text()).toContain('Proposed units (1)');
      expect((await audits(sc.disaster, 'placement.expired')).map((r) => r.actor)).toEqual([EXPIRY_ACTOR, EXPIRY_ACTOR]);
    } finally {
      await cw.test.close();
    }
    expect(cw.failures).toEqual([]);
  });

  it('is ended by the screen\'s timer with nobody looking', async () => {
    const sc = await scene(1, 1);
    const cw = await caseworkerScreen(sc, { policy: QUARTER_HOUR_HOLDS, holdExpiryEverySeconds: 0.05 });
    try {
      const id = await cw.hold();
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect((await placementRow(sc, id))!.state).toBe('held');

      cw.advance(16 * MINUTE);
      const deadline = Date.now() + 5000;
      while ((await placementRow(sc, id))!.state === 'held' && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 25));
      const ended = (await placementRow(sc, id))!;
      expect(ended.state).toBe('expired');
      expect((await audits(sc.disaster, 'placement.expired')).map((r) => [r.actor, r.entity_id])).toEqual([[EXPIRY_ACTOR, id]]);
      expect((await pool.query('SELECT status FROM units WHERE id = $1', [sc.units[0]])).rows[0].status).toBe('available');
    } finally {
      await cw.test.close();
    }
    expect(cw.failures).toEqual([]);
  });

  it('is left alone by a timer that is turned off, and by a screen that has closed', async () => {
    const sc = await scene(1, 1);
    const cw = await caseworkerScreen(sc, { policy: QUARTER_HOUR_HOLDS, holdExpiryEverySeconds: 0.05 });
    const id = await cw.hold();
    await cw.test.close();
    cw.advance(16 * MINUTE);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect((await placementRow(sc, id))!.state).toBe('held');
    expect(cw.failures).toEqual([]);
  });

  it('refuses to start with a timer setting that makes no sense', async () => {
    const sc = await scene(0, 0);
    await expect(caseworkerScreen(sc, { holdExpiryEverySeconds: -1 })).rejects.toThrow(/holdExpiryEverySeconds/);
    await expect(caseworkerScreen(sc, { policy: { ...DEFAULT_PLACEMENT_POLICY, maxUnansweredHolds: 0 } })).rejects.toThrow(/maxUnansweredHolds/);
  });
});
