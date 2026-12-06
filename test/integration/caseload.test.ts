import path from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { grantAccess } from '../../src/auth/admin.js';
import { migrate } from '../../src/db/migrate.js';
import { DEFAULT_POLICY } from '../../src/domain/policy.js';
import { assignHousehold, caseworkersOf, listFamilies } from '../../src/placement/caseload.js';
import { closeHousehold, PlacementRefused } from '../../src/placement/placements.js';
import { checkWatches, getWatch, listAlerts, markAlertsSeen, startWatch, stopWatch, unseenAlertCount } from '../../src/placement/watch.js';
import {
  changeUnitStatus, createDataSource, createDisaster, recordVacancyConfirmation, registerHousehold, registerUnit, withDisaster, type DisasterSession,
} from '../../src/registry/repository.js';
import { CALENDAR, dropTestDatabase } from '../support/database.js';
import { PEOPLE, startTestScreen } from '../support/screen.js';

/**
 * Who works which family, watches for homes, and the caseworker's own pages
 * (My families, one family, one home, Alerts). Runs against the local Docker
 * database (npm run db:up), in a fresh throwaway database. Everything is made up.
 */
const ADMIN_URL = process.env['DATABASE_URL'] ?? 'postgres://dlth:dlth_local_only@localhost:54417/dlth';
const dbName = `dlth_test_caseload_${Date.now()}`;
const BOX = { minLat: 34, maxLat: 36, minLon: -91, maxLon: -89 };
const MINUTE = 60_000;
/** About 1.1 km per step north of the household's one place. */
const north = (km: number) => ({ lat: 35 + km / 111.2, lon: -90 });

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
  sourceId = await createDataSource(pool, { name: 'synthetic-caseload', kind: 'synthetic', sourceClass: 'rental_data_api' });
});

afterAll(async () => {
  await pool?.end();
  await dropTestDatabase(admin, dbName);
  await admin?.end();
});

interface Scene {
  disaster: string;
  units: string[];
  cases: string[];
  refs: string[];
  as<T>(work: (s: DisasterSession) => Promise<T>, actor?: string): Promise<T>;
  /** Offers another two-bedroom home `km` north of the households' place. */
  offer(km: number): Promise<string>;
}

/** Homes at the given distances north of the place every household needs, and households of three with that one place. */
async function scene(kms: number[], households: number): Promise<Scene> {
  scenes += 1;
  const disaster = await createDisaster(pool, { declarationNumber: `DR-CASELOAD-${scenes}`, name: `Synthetic caseload ${scenes}`, declaredArea: BOX, commutePerimeter: BOX, ...CALENDAR });
  const as = <T>(work: (s: DisasterSession) => Promise<T>, actor = 'test') => withDisaster(pool, disaster, actor, work);
  let n = 0;
  const offer = (km: number) => as(async (s) => {
    n += 1;
    const { id } = await registerUnit(s, {
      sourceId, sourceRef: `caseload-${scenes}-${n}`, addressText: `${n} Synthetic Street`, location: north(km),
      bedrooms: 2, monthlyRentCents: 150_000, fmrCents: 150_000, petsAllowed: [], accessibility: {}, programFit: 'direct_lease', rentApprovalGranted: 'none',
    });
    await recordVacancyConfirmation(s, { unitId: id, stillVacant: true, channel: 'portal', confirmedAt: new Date(Date.now() - MINUTE) });
    return id;
  });
  const units: string[] = [];
  for (const km of kms) units.push(await offer(km));
  const cases: string[] = [];
  await as(async (s) => {
    for (let i = 0; i < households; i += 1) {
      const caseId = `SYNCL-${scenes}-${i}`;
      await registerHousehold(s, {
        caseId, householdSize: 3, requiredAccessibility: [], pets: [], anchors: [{ kind: 'work', location: { lat: 35, lon: -90 } }],
        priorityTier: 1, registeredAt: new Date(Date.UTC(2026, 10, 1 + i)),
      });
      cases.push(caseId);
    }
  });
  const refs = await pool.query<{ case_id: string; ref: string }>('SELECT case_id, ref FROM households WHERE disaster_id = $1', [disaster]);
  return { disaster, units, cases, refs: cases.map((c) => refs.rows.find((r) => r.case_id === c)!.ref), as, offer };
}

/** A caseworker account on the scene's disaster, as an administrator gives one. */
const caseworker = async (sc: Scene, person: number, name: string) =>
  (await grantAccess(pool, { disasterId: sc.disaster, issuer: 'https://idp.test.invalid', subject: PEOPLE[person]!.subject, displayName: name, role: 'caseworker', by: 'Test Administrator' })).accountId;

const audits = async (disaster: string, action: string) =>
  (await pool.query<{ entity_id: string; detail: Record<string, unknown> }>('SELECT entity_id, detail FROM audit_log WHERE disaster_id = $1 AND action = $2 ORDER BY id', [disaster, action])).rows;

describe('who works which family', () => {
  it('starts with nobody, gives a family to a caseworker on the disaster only, and records each change', async () => {
    const sc = await scene([1], 2);
    const casey = await caseworker(sc, 0, 'Casey Test');
    const jordan = await caseworker(sc, 1, 'Jordan Test');
    expect((await sc.as(caseworkersOf)).map((c) => c.name)).toEqual(['Casey Test', 'Jordan Test']);
    expect((await sc.as((s) => listFamilies(s, null))).rows.map((r) => r.caseId)).toEqual(sc.cases);

    await sc.as((s) => assignHousehold(s, sc.cases[0]!, casey));
    await sc.as((s) => assignHousehold(s, sc.cases[0]!, jordan));
    // Giving it to whoever already has it changes nothing and records nothing.
    await sc.as((s) => assignHousehold(s, sc.cases[0]!, jordan));
    await expect(sc.as((s) => assignHousehold(s, sc.cases[1]!, '00000000-0000-4000-8000-000000000000'))).rejects.toThrow(PlacementRefused);

    expect((await sc.as((s) => listFamilies(s, jordan))).rows.map((r) => r.caseId)).toEqual([sc.cases[0]]);
    expect((await sc.as((s) => listFamilies(s, casey))).total).toBe(0);
    expect((await sc.as((s) => listFamilies(s, null))).rows.map((r) => r.caseId)).toEqual([sc.cases[1]]);
    expect((await audits(sc.disaster, 'household.assigned')).map((a) => a.detail)).toEqual([{ from: null, to: casey }, { from: casey, to: jordan }]);
  });

  it('says where each family stands: new since the match, then proposed', async () => {
    const sc = await scene([1], 1);
    const casey = await caseworker(sc, 0, 'Casey Test');
    await sc.as((s) => assignHousehold(s, sc.cases[0]!, casey));
    expect((await sc.as((s) => listFamilies(s, casey))).rows[0]).toMatchObject({ standing: 'not_in_run', home: null, watchingMeters: null });
    const { matchAfterExpiry } = await import('../../src/placement/match.js');
    await sc.as((s) => matchAfterExpiry(s, DEFAULT_POLICY, new Date(), {}));
    expect((await sc.as((s) => listFamilies(s, casey))).rows[0]).toMatchObject({ standing: 'proposed', home: { unitId: sc.units[0], placementId: null } });
  });
});

describe('watching for homes', () => {
  it('knows the homes that fit when it starts, tells of a new one once, and only within the distance', async () => {
    const sc = await scene([1, 3], 1);
    const casey = await caseworker(sc, 0, 'Casey Test');
    const jordan = await caseworker(sc, 1, 'Jordan Test');
    const caseId = sc.cases[0]!;
    // Starting a watch on a family nobody has taken on gives it to the person starting it.
    await sc.as((s) => startWatch(s, { caseId, km: 5, accountId: casey }, DEFAULT_POLICY, new Date()));
    expect((await sc.as((s) => listFamilies(s, casey))).rows.map((r) => r.caseId)).toEqual([caseId]);
    expect(await sc.as((s) => unseenAlertCount(s, casey))).toBe(0);
    expect((await sc.as((s) => getWatch(s, caseId)))!.found).toEqual([]);

    const far = await sc.offer(8);
    const near = await sc.offer(2);
    expect(await sc.as((s) => checkWatches(s, DEFAULT_POLICY, new Date()), 'system: watch check')).toBe(1);
    // Checking again finds nothing more.
    expect(await sc.as((s) => checkWatches(s, DEFAULT_POLICY, new Date()))).toBe(0);
    const alerts = await sc.as((s) => listAlerts(s, casey));
    expect(alerts.map((a) => [a.unitId, a.caseId, a.meters])).toEqual([[near, caseId, expect.any(Number)]]);
    expect(alerts[0]!.meters).toBeGreaterThan(1900);
    expect(alerts.some((a) => a.unitId === far)).toBe(false);
    // The family is Casey's: Jordan is told nothing, and cannot mark Casey's alerts read.
    expect(await sc.as((s) => unseenAlertCount(s, casey))).toBe(1);
    expect(await sc.as((s) => unseenAlertCount(s, jordan))).toBe(0);
    expect(await sc.as((s) => markAlertsSeen(s, jordan, null, new Date()))).toBe(0);
    expect(await sc.as((s) => markAlertsSeen(s, casey, alerts[0]!.id, new Date()))).toBe(1);
    expect(await sc.as((s) => unseenAlertCount(s, casey))).toBe(0);
  });

  it('marks a home gone when it stops fitting, and tells again when it fits again', async () => {
    const sc = await scene([], 1);
    const casey = await caseworker(sc, 0, 'Casey Test');
    const caseId = sc.cases[0]!;
    await sc.as((s) => startWatch(s, { caseId, km: 5, accountId: casey }, DEFAULT_POLICY, new Date()));
    const home = await sc.offer(1);
    await sc.as((s) => checkWatches(s, DEFAULT_POLICY, new Date()));
    await sc.as((s) => changeUnitStatus(s, home, 'withdrawn', 'owner took it back'));
    await sc.as((s) => checkWatches(s, DEFAULT_POLICY, new Date()));
    expect(await sc.as((s) => unseenAlertCount(s, casey))).toBe(0);
    expect((await sc.as((s) => listAlerts(s, casey)))[0]!.goneAt).not.toBeNull();
    await sc.as((s) => changeUnitStatus(s, home, 'available', 'owner offers it again'));
    expect(await sc.as((s) => checkWatches(s, DEFAULT_POLICY, new Date()))).toBe(1);
    expect((await sc.as((s) => listAlerts(s, casey))).map((a) => a.goneAt === null)).toEqual([true, false]);
  });

  it('refuses a second watch, a distance not offered, and a closed family; stops by itself when the family is closed', async () => {
    const sc = await scene([1], 2);
    const casey = await caseworker(sc, 0, 'Casey Test');
    const [first, second] = sc.cases as [string, string];
    await expect(sc.as((s) => startWatch(s, { caseId: first, km: 7, accountId: casey }, DEFAULT_POLICY, new Date()))).rejects.toThrow('Choose a distance');
    await sc.as((s) => startWatch(s, { caseId: first, km: 10, accountId: casey }, DEFAULT_POLICY, new Date()));
    await expect(sc.as((s) => startWatch(s, { caseId: first, km: 5, accountId: casey }, DEFAULT_POLICY, new Date()))).rejects.toThrow('already being watched');
    await sc.as((s) => closeHousehold(s, second, 'moved in with family', new Date()));
    await expect(sc.as((s) => startWatch(s, { caseId: second, km: 5, accountId: casey }, DEFAULT_POLICY, new Date()))).rejects.toThrow('closed');

    await sc.as((s) => closeHousehold(s, first, 'found housing elsewhere', new Date()));
    await sc.as((s) => checkWatches(s, DEFAULT_POLICY, new Date()), 'system: watch check');
    expect(await sc.as((s) => getWatch(s, first))).toBeNull();
    expect((await audits(sc.disaster, 'household.watch_stopped'))[0]!.detail).toMatchObject({ reason: 'The household was closed.' });
    await expect(sc.as((s) => stopWatch(s, first, 'again', new Date()))).rejects.toThrow('not being watched');
  });

  it('keeps what a watch asked for and found: the application can stop it and mark it read, and nothing else', async () => {
    const sc = await scene([1], 1);
    const casey = await caseworker(sc, 0, 'Casey Test');
    await sc.as((s) => startWatch(s, { caseId: sc.cases[0]!, km: 5, accountId: casey }, DEFAULT_POLICY, new Date()));
    await sc.as(async (s) => {
      await s.client.query('SAVEPOINT a');
      await expect(s.client.query('UPDATE household_watches SET max_meters = 20000')).rejects.toThrow(/permission denied/);
      await s.client.query('ROLLBACK TO SAVEPOINT a');
      await expect(s.client.query('DELETE FROM watch_alerts')).rejects.toThrow(/permission denied/);
      await s.client.query('ROLLBACK TO SAVEPOINT a');
    });
  });
});

describe("the caseworker's pages", () => {
  async function screenFor(sc: Scene) {
    const test = await startTestScreen(pool, sc.disaster, { roles: ['caseworker'], screen: { holdExpiryEverySeconds: 0 } });
    const token = () => test.browser.formToken('/households');
    return {
      test,
      get: (p: string) => test.browser.get(p),
      post: async (p: string, fields: Record<string, string> = {}) => test.browser.post(p, { csrf: await token(), ...fields }),
    };
  }

  it('takes a family on, watches for it, shows a new home on Alerts, and reads the alert when the home is opened', async () => {
    const sc = await scene([1], 1);
    const cw = await screenFor(sc);
    try {
      const ref = sc.refs[0]!;
      let page = await (await cw.get('/households')).text();
      expect(page).toContain('Families nobody has taken on (1)');
      let res = await cw.post(`/households/${ref}/assign`, { to: cw.test.accountId, back: 'list' });
      expect([res.status, res.headers.get('location')]).toEqual([303, '/households?notice=taken-on']);
      page = await (await cw.get('/households')).text();
      expect(page).toContain('Your families (1)');

      res = await cw.post(`/households/${ref}/watch`, { km: '5' });
      expect([res.status, res.headers.get('location')]).toEqual([303, `/households/${ref}?notice=watching`]);
      page = await (await cw.get(`/households/${ref}`)).text();
      expect(page).toContain('within 5 km of every place it needs to stay near');
      expect(page).toContain(`/homes/${sc.units[0]}?for=${ref}`);

      const fresh = await sc.offer(2);
      page = await (await cw.get('/alerts')).text();
      expect(page).toContain('>Alerts (1 new)</a>');
      expect(page).toContain(`/homes/${fresh}?for=${ref}`);

      page = await (await cw.get(`/homes/${fresh}?for=${ref}`)).text();
      expect(page).toContain(`This home fits ${sc.cases[0]}, and the last match did not propose it to anyone`);
      expect(page).toContain('>Alerts</a>');
      expect(page).not.toContain('Alerts (1 new)');

      // A refused watch shows the family's page again with the reason.
      res = await cw.post(`/households/${ref}/watch`, { km: '5' });
      expect(res.status).toBe(409);
      expect(await res.text()).toContain('already being watched');
      res = await cw.post(`/households/${ref}/unwatch`);
      expect(res.headers.get('location')).toBe(`/households/${ref}?notice=watch-stopped`);
    } finally {
      await cw.test.close();
    }
  });

  it('opens a home without holding it, offers Hold only for the family it is proposed to, and comes back to the page the match was run from', async () => {
    const sc = await scene([1], 2);
    const cw = await screenFor(sc);
    try {
      const [a, b] = sc.refs as [string, string];
      let res = await cw.post('/placements/match', { back: `/homes/${sc.units[0]}?for=${a}` });
      expect(res.headers.get('location')).toBe(`/homes/${sc.units[0]}?for=${a}&notice=matched`);
      // Anywhere else goes to All households.
      res = await cw.post('/placements/match', { back: 'https://elsewhere.invalid/' });
      expect(res.headers.get('location')).toBe('/placements?notice=matched');

      const forA = await (await cw.get(`/homes/${sc.units[0]}?for=${a}`)).text();
      const forB = await (await cw.get(`/homes/${sc.units[0]}?for=${b}`)).text();
      const proposedTo = forA.includes('Hold this home for') ? a : b;
      const other = proposedTo === a ? forB : forA;
      expect((proposedTo === a ? forA : forB)).toContain('<button class="primary" type="submit">Hold this home for');
      expect(other).not.toContain('Hold this home for');
      expect(other).toContain('One home goes to one family.');
      expect(forA).toContain(`How far it is for ${sc.cases[0]}`);
      // Nothing was held by looking.
      expect((await pool.query("SELECT count(*)::int AS n FROM placements WHERE disaster_id = $1", [sc.disaster])).rows[0].n).toBe(0);
    } finally {
      await cw.test.close();
    }
  });
});
