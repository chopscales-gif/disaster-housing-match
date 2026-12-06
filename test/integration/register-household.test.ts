import path from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate } from '../../src/db/migrate.js';
import type { Address } from '../../src/intake/canonical.js';
import { DEFAULT_GEOCODE_POLICY, type Geocoder, type GeocodeResult } from '../../src/intake/geocoding/geocoder.js';
import { createDataSource, createDisaster, loadHouseholds, recordVacancyConfirmation, registerUnit, withDisaster } from '../../src/registry/repository.js';
import { REVIEWER_NAME, startTestScreen } from '../support/screen.js';
import { CALENDAR, dropTestDatabase } from '../support/database.js';

/**
 * A caseworker registering a household from the staff screen
 * (src/placement/screen/register.ts), through the screen as a browser reaches
 * it. Runs against the local Docker database (npm run db:up), in a fresh
 * throwaway database. Every household and unit is made up.
 */
const ADMIN_URL = process.env['DATABASE_URL'] ?? 'postgres://dlth:dlth_local_only@localhost:54417/dlth';
const dbName = `dlth_test_register_household_${Date.now()}`;
const BOX = { minLat: 34, maxLat: 36, minLon: -91, maxLon: -89 };
const MINUTE = 60_000;

let admin: pg.Pool;
let pool: pg.Pool;
let sourceId: string;
let disasters = 0;

beforeAll(async () => {
  admin = new pg.Pool({ connectionString: ADMIN_URL });
  await admin.query(`CREATE DATABASE ${dbName}`);
  const url = new URL(ADMIN_URL);
  url.pathname = `/${dbName}`;
  pool = new pg.Pool({ connectionString: url.toString() });
  await migrate(pool, path.resolve(import.meta.dirname, '../../db/migrations'));
  sourceId = await createDataSource(pool, { name: 'synthetic-register-household', kind: 'synthetic', sourceClass: 'rental_data_api' });
});

afterAll(async () => {
  await pool?.end();
  await dropTestDatabase(admin, dbName);
  await admin?.end();
});

/** A disaster with units: unit i is 2 bedrooms, at "{i + 1} Synthetic Street", with the accessibility features given for it. */
async function disasterWithUnits(features: Record<string, { present: boolean; evidence: 'inspected' }>[] = [{}]): Promise<{ disaster: string; units: string[] }> {
  disasters += 1;
  const disaster = await createDisaster(pool, { declarationNumber: `DR-REGISTER-${disasters}`, name: `Synthetic register ${disasters}`, declaredArea: BOX, commutePerimeter: BOX, ...CALENDAR });
  const units: string[] = [];
  await withDisaster(pool, disaster, 'test setup', async (s) => {
    for (const [i, accessibility] of features.entries()) {
      const { id } = await registerUnit(s, {
        sourceId, sourceRef: `register-unit-${disasters}-${i}`, addressText: `${i + 1} Synthetic Street`, location: { lat: 35 + (i + 1) * 0.01, lon: -90 },
        bedrooms: 2, monthlyRentCents: 150_000, fmrCents: 150_000, petsAllowed: [], accessibility, programFit: 'direct_lease', rentApprovalGranted: 'none',
      });
      await recordVacancyConfirmation(s, { unitId: id, stillVacant: true, channel: 'portal', confirmedAt: new Date(Date.now() - MINUTE) });
      units.push(id);
    }
  });
  return { disaster, units };
}

const placed = (lat: number, lon: number): GeocodeResult => ({
  ok: true, location: { lat, lon }, rating: 0, matchedAddress: 'matched', data: 'TIGER/Line test', policy: DEFAULT_GEOCODE_POLICY, directionLeftOff: false,
});

async function screenFor(disaster: string, options: { roles?: ('reviewer' | 'caseworker')[]; geocoder?: Geocoder } = {}) {
  const failures: unknown[] = [];
  const test = await startTestScreen(pool, disaster, {
    roles: options.roles ?? ['caseworker'],
    screen: { onError: (e) => failures.push(e), holdExpiryEverySeconds: 0, ...(options.geocoder ? { geocoder: options.geocoder, places: { whatIsAt: async () => { throw new Error('not used'); } } } : {}) },
  });
  const token = () => test.browser.formToken(options.roles?.includes('caseworker') === false ? '/' : '/placements');
  return {
    test, failures,
    register: async (fields: Record<string, string | string[]>) => {
      const body = new URLSearchParams({ csrf: await token() });
      for (const [k, v] of Object.entries(fields)) for (const one of [v].flat()) body.append(k, one);
      return test.browser.postBody('/households/new', body);
    },
  };
}

const households = (disaster: string) => withDisaster(pool, disaster, 'test check', (s) => loadHouseholds(s));
const auditRows = async (disaster: string, action: string) =>
  (await pool.query<{ actor: string; entity_id: string }>('SELECT actor, entity_id FROM audit_log WHERE disaster_id = $1 AND action = $2 ORDER BY id', [disaster, action])).rows;

const BASIC = { caseId: 'SYN-100200300', size: '3', tier: '1', 'a0-kind': 'damaged_dwelling', 'a0-lat': '35.0000', 'a0-lon': '-90.0000' };

describe('registering a household from the staff screen', () => {
  it('shows the form to a caseworker, with the warning to keep personal details out', async () => {
    const { disaster } = await disasterWithUnits();
    const { test, failures } = await screenFor(disaster);
    try {
      const page = await test.browser.get('/households/new');
      expect(page.status).toBe(200);
      const text = await page.text();
      expect(text).toContain('Register a household');
      expect(text).toContain('Do not enter a name, phone number');
      expect(text).toContain('A service or assistance animal is not a pet');
      expect(text).toContain('give each place as a latitude and longitude');
      const board = await (await test.browser.get('/placements')).text();
      expect(board).toContain('href="/households/new"');
      expect(failures).toEqual([]);
    } finally {
      await test.close();
    }
  });

  it('is closed to a reviewer who is not a caseworker, and nothing is registered', async () => {
    const { disaster } = await disasterWithUnits();
    const { test, failures, register } = await screenFor(disaster, { roles: ['reviewer'] });
    try {
      expect((await test.browser.get('/households/new')).status).toBe(403);
      expect((await register(BASIC)).status).toBe(403);
      expect(await households(disaster)).toEqual([]);
      expect(failures).toEqual([]);
    } finally {
      await test.close();
    }
  });

  it('registers the household under the caseworker\'s name, and the next match proposes it a unit it can hold', async () => {
    const { disaster, units } = await disasterWithUnits();
    const { test, failures, register } = await screenFor(disaster);
    try {
      const res = await register({ ...BASIC, pets: ['dog'], accessibility: [] });
      expect(res.status).toBe(303);
      const to = res.headers.get('location') ?? '';
      expect(to).toMatch(/^\/households\/[0-9a-f-]{36}\?notice=household-registered$/);
      const [h] = await households(disaster);
      expect(h).toMatchObject({ caseId: 'SYN-100200300', householdSize: 3, priorityTier: 1, pets: ['dog'], requiredAccessibility: [], anchors: [{ kind: 'damaged_dwelling', location: { lat: 35, lon: -90 } }] });
      const [row] = await auditRows(disaster, 'household.registered');
      expect(row).toMatchObject({ entity_id: 'SYN-100200300', actor: expect.stringContaining(REVIEWER_NAME) });
      const page = await (await test.browser.get(to)).text();
      expect(page).toContain('The household was registered and given to you.');
      expect(page).toContain('Waiting for a unit');

      // The board says to run the match; the match proposes the one unit; the unit can be held.
      expect(await (await test.browser.get('/placements')).text()).toContain('Not in the newest match run');
      const token = await test.browser.formToken('/placements');
      expect((await test.browser.post('/placements/match', { csrf: token })).status).toBe(303);
      const ref = /\/households\/([0-9a-f-]{36})/.exec(to)![1]!;
      // The unit allows no pets, so a household with a dog is not proposed it.
      expect(await (await test.browser.get('/placements')).text()).toContain('Households waiting with no proposal (1)');
      expect((await test.browser.post('/placements/hold', { csrf: token, household: ref, unit: units[0]! })).status).toBe(409);
      expect(failures).toEqual([]);
    } finally {
      await test.close();
    }
  });

  it('a household with no pets is proposed the unit and can have it held', async () => {
    const { disaster, units } = await disasterWithUnits();
    const { test, failures, register } = await screenFor(disaster);
    try {
      const res = await register(BASIC);
      const ref = /\/households\/([0-9a-f-]{36})/.exec(res.headers.get('location') ?? '')![1]!;
      const token = await test.browser.formToken('/placements');
      await test.browser.post('/placements/match', { csrf: token });
      const held = await test.browser.post('/placements/hold', { csrf: token, household: ref, unit: units[0]! });
      expect(held.status).toBe(303);
      expect(held.headers.get('location')).toMatch(/\?notice=held$/);
      expect(failures).toEqual([]);
    } finally {
      await test.close();
    }
  });

  it('proposes only a unit with every accessibility feature the household needs', async () => {
    const { disaster, units } = await disasterWithUnits([{}, { roll_in_shower: { present: true, evidence: 'inspected' } }]);
    const { test, failures, register } = await screenFor(disaster);
    try {
      const res = await register({ ...BASIC, accessibility: ['roll_in_shower'] });
      expect(res.status).toBe(303);
      const ref = /\/households\/([0-9a-f-]{36})/.exec(res.headers.get('location') ?? '')![1]!;
      const token = await test.browser.formToken('/placements');
      await test.browser.post('/placements/match', { csrf: token });
      // Unit 0 is nearer but has no roll-in shower.
      expect((await test.browser.post('/placements/hold', { csrf: token, household: ref, unit: units[0]! })).status).toBe(409);
      expect((await test.browser.post('/placements/hold', { csrf: token, household: ref, unit: units[1]! })).status).toBe(303);
      expect(failures).toEqual([]);
    } finally {
      await test.close();
    }
  });

  it('refuses a second registration of the same case ID, and keeps the first unchanged', async () => {
    const { disaster } = await disasterWithUnits();
    const { test, failures, register } = await screenFor(disaster);
    try {
      expect((await register(BASIC)).status).toBe(303);
      const again = await register({ ...BASIC, size: '7' });
      expect(again.status).toBe(409);
      expect(await again.text()).toContain('is already registered in this disaster');
      const all = await households(disaster);
      expect(all).toHaveLength(1);
      expect(all[0]!.householdSize).toBe(3);
      expect(failures).toEqual([]);
    } finally {
      await test.close();
    }
  });

  it('two caseworkers registering the same case ID at the same moment: one registers it, the other is refused', async () => {
    const { disaster } = await disasterWithUnits();
    const { test, failures, register } = await screenFor(disaster);
    try {
      const answers = await Promise.all([register(BASIC), register(BASIC), register(BASIC)]);
      expect(answers.map((a) => a.status).sort((x, y) => x - y)).toEqual([303, 409, 409]);
      expect(await households(disaster)).toHaveLength(1);
      expect(failures).toEqual([]);
    } finally {
      await test.close();
    }
  });

  it('refuses bad answers field by field, shows what was typed, and registers nothing', async () => {
    const { disaster } = await disasterWithUnits();
    const { test, failures, register } = await screenFor(disaster);
    try {
      const cases: [Record<string, string | string[]>, string][] = [
        [{ ...BASIC, caseId: '' }, 'Enter the case ID'],
        [{ ...BASIC, caseId: 'Jane Doe' }, 'Enter the case ID'],
        [{ ...BASIC, caseId: 'JaneDoe' }, 'Never a name'],
        [{ ...BASIC, caseId: 'Maria-Garcia-Lopez' }, 'Never a name'],
        [{ ...BASIC, caseId: '123-45-6789' }, 'looks like a Social Security number'],
        [{ ...BASIC, 'a0-line1': '1 Synthetic Street' }, 'not both'],
        [{ ...BASIC, caseId: '<script>x</script>' }, 'Enter the case ID'],
        [{ ...BASIC, size: '0' }, 'from 1 to 30'],
        [{ ...BASIC, size: '31' }, 'from 1 to 30'],
        [{ ...BASIC, size: '2.5' }, 'from 1 to 30'],
        [{ ...BASIC, tier: '' }, 'Enter the priority tier'],
        [{ ...BASIC, tier: '-1' }, 'Enter the priority tier'],
        [{ ...BASIC, tier: '100' }, 'Enter the priority tier'],
        [{ ...BASIC, pets: ['snake'] }, 'Choose from the list'],
        [{ ...BASIC, accessibility: ['jetpack'] }, 'Choose from the list'],
        [{ ...BASIC, 'a0-kind': 'garden' }, 'Choose from the list'],
        [{ ...BASIC, 'a0-kind': '' }, 'Say what this place is, or clear the row'],
        [{ ...BASIC, 'a0-lat': '35' }, 'at least four decimal places'],
        [{ ...BASIC, 'a0-lon': '' }, 'at least four decimal places'],
        [{ ...BASIC, 'a0-lat': '95.0000' }, 'Enter the latitude'],
        [{ ...BASIC, 'a0-lon': '-190.0000' }, 'Enter the longitude'],
        [{ ...BASIC, 'a1-kind': 'school', 'a1-line1': '1 Main St', 'a1-city': 'Town', 'a1-state': 'ZZ', 'a1-zip': '1234' }, 'two-letter state code'],
      ];
      for (const [fields, says] of cases) {
        const res = await register(fields);
        const text = await res.text();
        expect(res.status, JSON.stringify(fields)).toBe(409);
        expect(text, JSON.stringify(fields)).toContain(says);
        expect(text).toContain('The household was not registered.');
        expect(text).not.toContain('<script>x</script>');
      }
      // What was typed comes back, so nothing has to be entered again.
      const shown = await (await register({ ...BASIC, size: '0', pets: ['cat'], accessibility: ['ramp'] })).text();
      expect(shown).toContain('value="SYN-100200300"');
      expect(shown).toMatch(/value="cat" checked/);
      expect(shown).toMatch(/value="ramp" checked/);
      expect(await households(disaster)).toEqual([]);
      expect(failures).toEqual([]);
    } finally {
      await test.close();
    }
  });

  it('refuses a household with no damaged home, or with two', async () => {
    const { disaster } = await disasterWithUnits();
    const { test, failures, register } = await screenFor(disaster);
    try {
      const none = await register({ caseId: 'SYN-NOPLACE-1', size: '1', tier: '2' });
      expect(none.status).toBe(409);
      expect(await none.text()).toContain('Give the damaged home as one of the places');
      const workOnly = await register({ caseId: 'SYN-NOPLACE-2', size: '1', tier: '2', 'a0-kind': 'work', 'a0-lat': '35.1000', 'a0-lon': '-90.1000' });
      expect(workOnly.status).toBe(409);
      const two = await register({ ...BASIC, 'a1-kind': 'damaged_dwelling', 'a1-lat': '35.1000', 'a1-lon': '-90.1000' });
      expect(await two.text()).toContain('Give the damaged home once');
      expect(await households(disaster)).toEqual([]);
      expect(failures).toEqual([]);
    } finally {
      await test.close();
    }
  });

  it('refuses a place outside the disaster: the home outside the declared area, any place outside the commute perimeter', async () => {
    const { disaster } = await disasterWithUnits();
    const { test, failures, register } = await screenFor(disaster);
    try {
      // A minus sign left off the longitude, and a point at 0, 0.
      for (const [lat, lon] of [['35.0000', '90.0000'], ['0.0000', '0.0000']] as const) {
        const res = await register({ ...BASIC, 'a0-lat': lat, 'a0-lon': lon });
        expect(res.status).toBe(409);
        expect(await res.text()).toContain('outside this disaster');
      }
      const farWork = await register({ ...BASIC, 'a1-kind': 'work', 'a1-lat': '37.7749', 'a1-lon': '-122.4194' });
      expect(farWork.status).toBe(409);
      expect(await farWork.text()).toContain('outside the area this disaster');
      expect(await households(disaster)).toEqual([]);
      expect(failures).toEqual([]);
    } finally {
      await test.close();
    }
  });

  it('refuses a case ID in another letter case, or with spaces round it, as the same household', async () => {
    const { disaster } = await disasterWithUnits();
    const { test, failures, register } = await screenFor(disaster);
    try {
      expect((await register(BASIC)).status).toBe(303);
      for (const caseId of ['syn-100200300', 'Syn-100200300', '  SYN-100200300  ']) {
        const res = await register({ ...BASIC, caseId });
        expect(res.status, caseId).toBe(409);
        expect(await res.text()).toContain('is already registered in this disaster');
      }
      expect(await households(disaster)).toHaveLength(1);
      // The database refuses it too, whoever sends it.
      await expect(pool.query(`INSERT INTO households (disaster_id, case_id, household_size, priority_tier, registered_at) VALUES ($1, 'syn-100200300', 1, 1, now())`, [disaster]))
        .rejects.toThrow(/households_case_id_any_case/);
      expect(failures).toEqual([]);
    } finally {
      await test.close();
    }
  });

  it('a second click on Hold opens the hold the first click made', async () => {
    const { disaster, units } = await disasterWithUnits();
    const { test, failures, register } = await screenFor(disaster);
    try {
      const ref = /\/households\/([0-9a-f-]{36})/.exec((await register(BASIC)).headers.get('location') ?? '')![1]!;
      const token = await test.browser.formToken('/placements');
      await test.browser.post('/placements/match', { csrf: token });
      const first = await test.browser.post('/placements/hold', { csrf: token, household: ref, unit: units[0]! });
      const second = await test.browser.post('/placements/hold', { csrf: token, household: ref, unit: units[0]! });
      expect(first.status).toBe(303);
      expect(second.status).toBe(303);
      expect(second.headers.get('location')).toBe(first.headers.get('location'));
      expect(failures).toEqual([]);
    } finally {
      await test.close();
    }
  });

  it('shows the caseworker where each place is, to about 100 m', async () => {
    const { disaster } = await disasterWithUnits();
    const { test, failures, register } = await screenFor(disaster);
    try {
      const res = await register({ ...BASIC, 'a0-lat': '35.123456', 'a0-lon': '-90.654321' });
      const page = await (await test.browser.get(res.headers.get('location')!)).text();
      expect(page).toContain('damaged dwelling, near 35.123, -90.654');
      expect(page).not.toContain('35.123456');
      expect(failures).toEqual([]);
    } finally {
      await test.close();
    }
  });

  it('does not accept a form without the session\'s token', async () => {
    const { disaster } = await disasterWithUnits();
    const { test, failures } = await screenFor(disaster);
    try {
      const body = new URLSearchParams(BASIC);
      expect((await test.browser.postBody('/households/new', body)).status).toBe(403);
      expect(await households(disaster)).toEqual([]);
      expect(failures).toEqual([]);
    } finally {
      await test.close();
    }
  });

  describe('places given as addresses', () => {
    const address = { 'a0-kind': 'damaged_dwelling', 'a0-line1': '1 Synthetic Street', 'a0-city': 'Synthetic', 'a0-state': 'tn', 'a0-zip': '38001' };
    const base = { caseId: 'SYN-ADDR-1', size: '2', tier: '1' };

    it('are placed on the map by the geocoder', async () => {
      const { disaster } = await disasterWithUnits();
      const asked: Address[] = [];
      const { test, failures, register } = await screenFor(disaster, { geocoder: { geocode: async (a) => { asked.push(a); return placed(35.1234, -90.4321); } } });
      try {
        expect(await (await test.browser.get('/households/new')).text()).toContain('An address is placed on the map from street data');
        expect((await register({ ...base, ...address })).status).toBe(303);
        expect(asked).toEqual([{ line1: '1 Synthetic Street', unit: null, city: 'Synthetic', state: 'TN', postalCode: '38001' }]);
        expect((await households(disaster))[0]!.anchors).toEqual([{ kind: 'damaged_dwelling', location: { lat: 35.1234, lon: -90.4321 } }]);
        expect(failures).toEqual([]);
      } finally {
        await test.close();
      }
    });

    it('that the geocoder refuses are refused with its reason, and can then be given as coordinates', async () => {
      const { disaster } = await disasterWithUnits();
      const { test, failures, register } = await screenFor(disaster, { geocoder: { geocode: async () => ({ ok: false, reason: 'No street of that name in that ZIP code.' }) } });
      try {
        const refused = await register({ ...base, ...address });
        expect(refused.status).toBe(409);
        expect(await refused.text()).toContain('No street of that name in that ZIP code.');
        expect(await households(disaster)).toEqual([]);
        expect((await register({ ...base, 'a0-kind': 'damaged_dwelling', 'a0-lat': '35.5555', 'a0-lon': '-90.5555' })).status).toBe(303);
        expect((await households(disaster))[0]!.anchors[0]!.location).toEqual({ lat: 35.5555, lon: -90.5555 });
        expect(failures).toEqual([]);
      } finally {
        await test.close();
      }
    });

    it('cannot be looked up by a screen with no street data', async () => {
      const { disaster } = await disasterWithUnits();
      const { test, failures, register } = await screenFor(disaster);
      try {
        const refused = await register({ ...base, ...address });
        expect(refused.status).toBe(409);
        expect(await refused.text()).toContain('started without street data');
        expect(await households(disaster)).toEqual([]);
        expect(failures).toEqual([]);
      } finally {
        await test.close();
      }
    });
  });
});
