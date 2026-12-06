import path from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { connectIdentityProvider } from '../../src/auth/identity-provider.js';
import { startLocalIdentityProvider, type LocalIdentityProvider } from '../../src/auth/local-identity-provider.js';
import { migrate } from '../../src/db/migrate.js';
import type { Geocoder, GeocodeResult } from '../../src/intake/geocoding/geocoder.js';
import { createFmrArea } from '../../src/intake/store.js';
import { ATTESTATION } from '../../src/owner/form.js';
import { startOwnerScreen, type OwnerScreen } from '../../src/owner/screen/server.js';
import { createDataSource, createDisaster, withDisaster, type Box } from '../../src/registry/repository.js';
import { closeRecord, relistRecord, vouchForAccount } from '../../src/review/decisions.js';
import { setUnitLimit, withAdmin } from '../../src/admin/access.js';
import { getRecord } from '../../src/review/queue.js';
import { CALENDAR, dropTestDatabase } from '../support/database.js';
import { setAside } from '../support/placement.js';
import { TestBrowser } from '../support/screen.js';

/**
 * The owner screen, end to end: sign-in through the stand-in identity
 * provider, and every record going through intake as it is, against a fresh
 * throwaway database on the local Docker server (npm run db:up).
 */
const ADMIN_URL = process.env['DATABASE_URL'] ?? 'postgres://dlth:dlth_local_only@localhost:54417/dlth';
const dbName = `dlth_test_owner_${Date.now()}`;
const AREA: Box = { minLat: 34.85, maxLat: 35.15, minLon: -90.15, maxLon: -89.85 };
const PERIMETER: Box = { minLat: 34.7, maxLat: 35.3, minLon: -90.3, maxLon: -89.7 };
const RATES = [80_000, 90_000, 110_000, 150_000, 180_000];
const CLIENT_ID = 'dlth-owner-test';
const PEOPLE = [
  { subject: 'owner-subject-1', name: 'Synthetic Owner One', email: 'owner1@example.invalid' },
  { subject: 'owner-subject-2', name: 'Synthetic Owner Two', email: 'owner2@example.invalid' },
] as const;

let admin: pg.Pool;
let pool: pg.Pool;
let sourceId: string;
let disasterCount = 0;
const closers: (() => Promise<void>)[] = [];

/** Where the stand-in street data places every address, until a test says otherwise. */
let geocodeAnswer: GeocodeResult = {
  ok: true, location: { lat: 35.01, lon: -90.01 }, rating: 2, matchedAddress: 'Synthetic match', data: 'Synthetic street data',
  policy: { maxRating: 20, maxTieSpreadMeters: 100 }, directionLeftOff: false,
};
const geocoder: Geocoder = { geocode: async () => geocodeAnswer };

interface Harness { screen: OwnerScreen; idp: LocalIdentityProvider; disaster: string; browser(person?: number): Promise<TestBrowser> }

async function harness(options: { userinfoOnly?: boolean; sourceId?: string; maxUnits?: number } = {}): Promise<Harness> {
  disasterCount += 1;
  const disaster = await createDisaster(pool, { declarationNumber: `DR-OWNER-${disasterCount}`, name: `Synthetic Owner Disaster ${disasterCount}`, declaredArea: AREA, commutePerimeter: PERIMETER, ...CALENDAR });
  await createFmrArea(pool, { disasterId: disaster, name: 'Synthetic FMR Area', fiscalYear: 2027, area: AREA, ratesCents: RATES });
  const idp = await startLocalIdentityProvider({ port: 0, clientId: CLIENT_ID, people: PEOPLE, ...(options.userinfoOnly ? { authTimeOnlyInUserInfo: true } : {}) });
  const provider = await connectIdentityProvider({
    issuer: idp.issuer, clientId: CLIENT_ID, maxSignInAgeSeconds: 12 * 3600, ...(options.userinfoOnly ? { authTimeFromUserInfo: true } : {}),
  });
  const screen = await startOwnerScreen({
    pool, disasterId: disaster, sourceId: options.sourceId ?? sourceId, identityProvider: provider, port: 0, vacancyMaxAgeHours: 72, geocoder,
    ...(options.maxUnits !== undefined ? { maxOpenUnitsPerAccount: options.maxUnits } : {}),
  });
  idp.allow(`${screen.url}sign-in/callback`, `${screen.url}signed-out`);
  closers.push(async () => { await screen.close(); await idp.close(); });
  return {
    screen, idp, disaster,
    async browser(person = 0) {
      const b = new TestBrowser(screen.url);
      const back = await b.signIn(person);
      if (back.status !== 303) throw new Error(`sign-in answered ${back.status}: ${await back.text()}`);
      return b;
    },
  };
}

/** A filled-in form that intake accepts. */
function unitForm(csrf: string, overrides: Record<string, string> = {}): Record<string, string> {
  return {
    csrf, line1: '12 Synthetic Lane', unit: '', city: 'Exampleville', state: 'TN', zip: '38000', use: 'vacation_rental',
    bedrooms: '2', bathrooms: '1.5', rent: '1100', livingArea: '', availableFrom: '', minLease: '', furnished: '', propertyType: '',
    yearBuilt: '', parking: '', floor: '', contactName: 'Synthetic Owner', email: 'owner@example.invalid', phone: '', channel: 'email',
    access_ramp: 'yes', access_grab_bars: 'no', attest: 'yes', vacantNow: 'yes', ...overrides,
  };
}

async function offer(b: TestBrowser, overrides: Record<string, string> = {}): Promise<{ res: Response; submissionId: string }> {
  const res = await b.post('/units', unitForm(await b.formToken('/units/new'), overrides));
  const location = res.headers.get('location') ?? '';
  return { res, submissionId: decodeURIComponent(/^\/units\/([^?]+)/.exec(location)?.[1] ?? '') };
}

const records = async (disasterId: string) =>
  (await pool.query('SELECT source_ref, outcome, entry_account_id, payload FROM raw_records WHERE disaster_id = $1 ORDER BY arrival_no', [disasterId])).rows;

beforeAll(async () => {
  admin = new pg.Pool({ connectionString: ADMIN_URL });
  await admin.query(`CREATE DATABASE ${dbName}`);
  const url = new URL(ADMIN_URL);
  url.pathname = `/${dbName}`;
  pool = new pg.Pool({ connectionString: url.toString() });
  await migrate(pool, path.resolve(import.meta.dirname, '../../db/migrations'));
  sourceId = await createDataSource(pool, { name: 'owner screen', kind: 'landlord_entry', sourceClass: 'owner_entry', keepConvertedListing: true });
});

afterAll(async () => {
  for (const close of closers) await close().catch(() => undefined);
  await pool?.end();
  await dropTestDatabase(admin, dbName);
  await admin?.end();
});

describe('starting the screen', () => {
  it('refuses a source people do not enter units into', async () => {
    const feed = await createDataSource(pool, { name: 'a feed', kind: 'licensed_feed', sourceClass: 'mls', licenceReference: 'SYNTHETIC' });
    const disaster = await createDisaster(pool, { declarationNumber: 'DR-OWNER-FEED', name: 'Feed', declaredArea: AREA, commutePerimeter: PERIMETER, ...CALENDAR });
    const idp = await startLocalIdentityProvider({ port: 0, clientId: CLIENT_ID, people: PEOPLE });
    closers.push(() => idp.close());
    const provider = await connectIdentityProvider({ issuer: idp.issuer, clientId: CLIENT_ID, maxSignInAgeSeconds: 3600 });
    await expect(startOwnerScreen({ pool, disasterId: disaster, sourceId: feed, identityProvider: provider, port: 0, vacancyMaxAgeHours: 72 })).rejects.toThrow(/owner_entry/);
  });
});

describe('someone who is not signed in', () => {
  let h: Harness;
  beforeAll(async () => { h = await harness(); });

  it('is sent to sign in, and can send nothing', async () => {
    const b = new TestBrowser(h.screen.url);
    for (const p of ['/', '/units/new', '/units/anything']) {
      const res = await b.get(p);
      expect(res.status, p).toBe(303);
      expect(res.headers.get('location'), p).toBe('/sign-in');
    }
    const res = await b.post('/units', unitForm('anything'));
    expect(res.status).toBe(401);
    expect(await records(h.disaster)).toHaveLength(0);
  });
});

describe('signing in', () => {
  let h: Harness;
  beforeAll(async () => { h = await harness(); });

  it('needs no grant: the account is made at sign-in, and the audit log names no one', async () => {
    await h.browser(0);
    const accounts = (await pool.query('SELECT id, issuer, subject FROM entry_accounts WHERE disaster_id = $1', [h.disaster])).rows;
    expect(accounts).toEqual([{ id: expect.any(String), issuer: h.idp.issuer, subject: PEOPLE[0].subject }]);
    const sessions = (await pool.query('SELECT entry_account_id, end_reason FROM owner_sessions WHERE disaster_id = $1', [h.disaster])).rows;
    expect(sessions).toEqual([{ entry_account_id: accounts[0].id, end_reason: null }]);
    const entries = (await pool.query('SELECT actor, action, detail FROM audit_log WHERE disaster_id = $1 ORDER BY id', [h.disaster])).rows;
    expect(entries.map((e) => e.action)).toEqual(['entry_account.registered', 'owner_auth.signed_in']);
    expect(entries[1].detail.accountId).toBe(accounts[0].id);
    const log = JSON.stringify(entries);
    expect(log).not.toContain(PEOPLE[0].subject);
    expect(log).not.toContain(PEOPLE[0].email);
    expect(log).not.toContain(PEOPLE[0].name);
  });

  it('signs out, and the session cannot be used again', async () => {
    const b = await h.browser(0);
    const res = await b.post('/sign-out', { csrf: await b.formToken() });
    expect(res.status).toBe(303);
    expect((await b.get('/')).headers.get('location')).toBe('/sign-in');
  });
});

describe('offering a unit', () => {
  let h: Harness;
  let owner: TestBrowser;
  beforeAll(async () => {
    h = await harness();
    owner = await h.browser(0);
  });

  it('shows what is wrong next to each field, keeps what was typed, and sends nothing to intake', async () => {
    const res = await owner.post('/units', unitForm(await owner.formToken('/units/new'), { zip: '3800', rent: 'a lot', attest: '', channel: 'text', line1: '<b>99 Oak</b>' }));
    expect(res.status).toBe(422);
    const page = await res.text();
    expect(page).toContain('There is a problem');
    expect(page).toContain('Enter a five-digit ZIP code');
    expect(page).toContain('Enter the monthly rent in dollars');
    expect(page).toContain('You chose text messages: enter the phone number.');
    expect(page).toContain('Tick the box to confirm this');
    expect(page).toContain('value="&lt;b&gt;99 Oak&lt;/b&gt;"');
    expect(page).not.toContain('<b>99 Oak</b>');
    expect(page).toMatch(/id="zip"[^>]*aria-invalid="true"/);
    expect(await records(h.disaster)).toHaveLength(0);
  });

  it('sends a complete form through intake under the owner\'s account, with their statement kept', async () => {
    const { res, submissionId } = await offer(owner);
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toMatch(/notice=offered$/);
    expect(submissionId).toMatch(/^[0-9a-f-]{36}$/);
    const [record] = await records(h.disaster);
    expect(record).toMatchObject({ source_ref: submissionId, outcome: 'accepted', entry_account_id: expect.any(String) });
    expect(record.payload.attestation).toEqual({ version: ATTESTATION.version, text: ATTESTATION.text });
    expect(record.payload.accessibilityAnswers).toEqual({ ramp: true, grab_bars: false });
    const page = await (await owner.get(`/units/${submissionId}?notice=offered`)).text();
    expect(page).toContain('Thank you. Your unit has been received.');
    expect(page).toContain('On offer');
    expect(page).toContain('12 Synthetic Lane, Exampleville, TN 38000');
    // Intake's own wording never reaches the owner.
    expect(page).not.toContain('Fair Market Rent');
  });

  it('lists the owner\'s units on the first page', async () => {
    const page = await (await owner.get('/')).text();
    expect(page).toContain('12 Synthetic Lane');
  });

  it('says "please confirm" for a unit not said to be vacant, and records the confirmation when the owner gives it', async () => {
    const { submissionId } = await offer(owner, { line1: '14 Synthetic Lane', vacantNow: '' });
    expect(await (await owner.get(`/units/${submissionId}`)).text()).toContain('Please confirm it is still available');
    const unitId = (await pool.query('SELECT unit_id FROM unit_sources WHERE source_ref = $1', [submissionId])).rows[0].unit_id;
    const before = Number((await pool.query('SELECT count(*) FROM vacancy_confirmations WHERE unit_id = $1', [unitId])).rows[0].count);
    const res = await owner.post(`/units/${submissionId}/confirm`, { csrf: await owner.formToken(`/units/${submissionId}`) });
    expect(res.headers.get('location')).toMatch(/notice=confirmed$/);
    expect(Number((await pool.query('SELECT count(*) FROM vacancy_confirmations WHERE unit_id = $1', [unitId])).rows[0].count)).toBe(before + 1);
    expect(await (await owner.get(`/units/${submissionId}`)).text()).toContain('On offer');
  });

  it('changes a unit under the same submission, and says when nothing changed', async () => {
    const { submissionId } = await offer(owner, { line1: '16 Synthetic Lane' });
    const csrf = await owner.formToken(`/units/${submissionId}/change`);
    const changed = await owner.post(`/units/${submissionId}/change`, unitForm(csrf, { line1: '16 Synthetic Lane', rent: '1200' }));
    expect(changed.headers.get('location')).toMatch(/notice=saved$/);
    const rent = (await pool.query('SELECT u.monthly_rent_cents FROM units u JOIN unit_sources l ON l.unit_id = u.id WHERE l.source_ref = $1', [submissionId])).rows[0];
    expect(rent.monthly_rent_cents).toBe(120_000);
    const same = await owner.post(`/units/${submissionId}/change`, unitForm(csrf, { line1: '16 Synthetic Lane', rent: '1200' }));
    expect(same.headers.get('location')).toMatch(/notice=unchanged$/);
  });

  it('tells the owner when FEMA has set the unit aside, and sends a change made then to a reviewer', async () => {
    const { submissionId } = await offer(owner, { line1: '24 Synthetic Lane' });
    const unitId = (await pool.query('SELECT unit_id FROM unit_sources WHERE source_ref = $1', [submissionId])).rows[0].unit_id as string;
    await setAside(pool, h.disaster, unitId);
    const page = await (await owner.get(`/units/${submissionId}`)).text();
    expect(page).toContain('Set aside by FEMA');
    expect(page).toContain('Withdrawing it ends that.');
    // Nothing about the household reaches the owner.
    expect(page).not.toContain('case-stand-in');
    expect(page).not.toContain('Still available');
    const csrf = await owner.formToken(`/units/${submissionId}`);
    const changed = await owner.post(`/units/${submissionId}/change`, unitForm(csrf, { line1: '24 Synthetic Lane', rent: '1500' }));
    expect(changed.headers.get('location')).toMatch(/notice=waiting$/);
    const after = await (await owner.get(`/units/${submissionId}`)).text();
    expect(after).toContain('Your latest change is being checked by FEMA staff');
    const rent = (await pool.query('SELECT monthly_rent_cents, status FROM units WHERE id = $1', [unitId])).rows[0];
    expect(rent).toEqual({ monthly_rent_cents: 110_000, status: 'held' });

    // A reviewer turns the change down: the owner is told, and no longer told it is being checked.
    const waiting = (await pool.query(`SELECT id FROM raw_records WHERE source_ref = $1 AND outcome = 'rejected' ORDER BY arrival_no DESC LIMIT 1`, [submissionId])).rows[0].id as string;
    await withDisaster(pool, h.disaster, 'reviewer', (s) => closeRecord(s, waiting, 'The rent cannot change under a hold.'));
    const decided = await (await owner.get(`/units/${submissionId}`)).text();
    expect(decided).not.toContain('Your latest change is being checked');
    expect(decided).toContain('FEMA staff looked at your latest change and did not apply it.');
    expect(await (await owner.get('/')).text()).toContain('Your latest change was not applied.');
    // Sending the turned-down change again is set aside, and the owner is still told it was not applied.
    const again = await owner.post(`/units/${submissionId}/change`, unitForm(await owner.formToken(`/units/${submissionId}`), { line1: '24 Synthetic Lane', rent: '1500' }));
    expect(again.status).toBe(303);
    expect(await (await owner.get(`/units/${submissionId}`)).text()).toContain('FEMA staff looked at your latest change and did not apply it.');
  });

  it('a change to a held unit sent twice is still waiting, not "unchanged", and the page still says so', async () => {
    const { submissionId } = await offer(owner, { line1: '26 Synthetic Lane' });
    const unitId = (await pool.query('SELECT unit_id FROM unit_sources WHERE source_ref = $1', [submissionId])).rows[0].unit_id as string;
    await setAside(pool, h.disaster, unitId);
    const send = async () => owner.post(`/units/${submissionId}/change`, unitForm(await owner.formToken(`/units/${submissionId}`), { line1: '26 Synthetic Lane', rent: '1700' }));
    expect((await send()).headers.get('location')).toMatch(/notice=waiting$/);
    expect((await send()).headers.get('location')).toMatch(/notice=waiting$/);
    expect(await (await owner.get(`/units/${submissionId}`)).text()).toContain('Your latest change is being checked by FEMA staff');
  });

  it('withdrawing a leased unit twice leaves it leased and waiting for a reviewer, not "withdrawn"', async () => {
    const { submissionId } = await offer(owner, { line1: '28 Synthetic Lane' });
    const unitId = (await pool.query('SELECT unit_id FROM unit_sources WHERE source_ref = $1', [submissionId])).rows[0].unit_id as string;
    await setAside(pool, h.disaster, unitId, 'leased');
    const withdraw = async () => owner.post(`/units/${submissionId}/withdraw`, { csrf: await owner.formToken(`/units/${submissionId}`), reason: 'sold', sure: 'yes' });
    expect((await withdraw()).headers.get('location')).toMatch(/notice=waiting$/);
    expect((await withdraw()).headers.get('location')).toMatch(/notice=waiting$/);
    const page = await (await owner.get(`/units/${submissionId}`)).text();
    expect(page).toContain('Leased');
    expect(page).toContain('Your latest change is being checked by FEMA staff');
    expect((await pool.query('SELECT status FROM units WHERE id = $1', [unitId])).rows[0].status).toBe('leased');
  });

  it('makes one unit when the same offer form is sent twice, as a double click does', async () => {
    const page = await (await owner.get('/units/new')).text();
    const offer = /name="offer" value="([0-9a-f-]{36})"/.exec(page)![1]!;
    const csrf = /name="csrf" value="([^"]+)"/.exec(page)![1]!;
    const fields = { ...unitForm(csrf, { line1: '32 Synthetic Lane' }), offer };
    const first = await owner.post('/units', fields);
    const second = await owner.post('/units', fields);
    expect(first.headers.get('location')).toBe(`/units/${offer}?notice=offered`);
    expect(second.headers.get('location')).toBe(`/units/${offer}?notice=offered`);
    expect((await pool.query('SELECT count(*)::int AS n FROM unit_sources WHERE source_ref = $1', [offer])).rows[0].n).toBe(1);
    expect((await pool.query("SELECT count(*)::int AS n FROM raw_records WHERE source_ref = $1", [offer])).rows[0].n).toBe(1);
  });

  it('fills the change form with what the owner sent, and never ticks the statement for them', async () => {
    const { submissionId } = await offer(owner, { line1: '18 Synthetic Lane', bathrooms: '2.5' });
    const page = await (await owner.get(`/units/${submissionId}/change`)).text();
    expect(page).toContain('value="18 Synthetic Lane"');
    expect(page).toContain('value="2.5"');
    expect(page).toMatch(/name="attest" value="yes" required>/);
  });

  it('withdraws only when the owner ticks that they mean it, and then refuses changes', async () => {
    const { submissionId } = await offer(owner, { line1: '20 Synthetic Lane' });
    const csrf = await owner.formToken(`/units/${submissionId}`);
    const unsure = await owner.post(`/units/${submissionId}/withdraw`, { csrf, reason: 'sold' });
    expect(unsure.status).toBe(409);
    expect(await unsure.text()).toContain('Tick &quot;I want to withdraw this unit&quot;');
    const sure = await owner.post(`/units/${submissionId}/withdraw`, { csrf, reason: 'sold', sure: 'yes' });
    expect(sure.headers.get('location')).toMatch(/notice=withdrawn$/);
    const status = (await pool.query('SELECT u.status FROM units u JOIN unit_sources l ON l.unit_id = u.id WHERE l.source_ref = $1', [submissionId])).rows[0].status;
    expect(status).toBe('withdrawn');
    expect((await owner.get(`/units/${submissionId}/change`)).status).toBe(409);
    expect((await owner.post(`/units/${submissionId}/confirm`, { csrf })).status).toBe(409);
  });

  it('tells the owner FEMA staff will look when the address cannot be placed, without saying why', async () => {
    geocodeAnswer = { ok: false, reason: 'No street match was found for this address.' };
    try {
      const { res, submissionId } = await offer(owner, { line1: '1 Nowhere Road' });
      expect(res.headers.get('location')).toMatch(/notice=waiting$/);
      const page = await (await owner.get(`/units/${submissionId}?notice=waiting`)).text();
      expect(page).toContain('Being checked');
      expect(page).not.toContain('No street match');
    } finally {
      geocodeAnswer = { ok: true, location: { lat: 35.01, lon: -90.01 }, rating: 2, matchedAddress: 'Synthetic match', data: 'Synthetic street data', policy: { maxRating: 20, maxTieSpreadMeters: 100 }, directionLeftOff: false };
    }
  });

  it('takes no form from another site', async () => {
    const before = (await records(h.disaster)).length;
    const res = await owner.post('/units', unitForm(await owner.formToken('/units/new'), { line1: '22 Synthetic Lane' }), { Origin: 'https://elsewhere.example' });
    expect(res.status).toBe(403);
    const forged = await owner.post('/units', unitForm('not-the-token', { line1: '22 Synthetic Lane' }));
    expect(forged.status).toBe(403);
    expect(await records(h.disaster)).toHaveLength(before);
  });
});

describe('two owners', () => {
  let h: Harness;
  let first: TestBrowser;
  let second: TestBrowser;
  let submissionId: string;
  beforeAll(async () => {
    h = await harness();
    first = await h.browser(0);
    second = await h.browser(1);
    ({ submissionId } = await offer(first, { line1: '30 Synthetic Lane' }));
  });

  it('see only their own units', async () => {
    expect(await (await second.get('/')).text()).not.toContain('30 Synthetic Lane');
    expect((await second.get(`/units/${submissionId}`)).status).toBe(404);
    expect((await second.get(`/units/${submissionId}/change`)).status).toBe(404);
  });

  it('cannot confirm, change or withdraw another owner\'s unit, and nothing is sent to intake', async () => {
    const before = (await records(h.disaster)).length;
    const csrf = await second.formToken();
    for (const action of ['confirm', 'withdraw']) {
      const res = await second.post(`/units/${submissionId}/${action}`, { csrf, sure: 'yes' });
      expect(res.status, action).toBe(404);
    }
    expect((await second.post(`/units/${submissionId}/change`, unitForm(csrf, { line1: '30 Synthetic Lane', rent: '1' }))).status).toBe(404);
    expect(await records(h.disaster)).toHaveLength(before);
  });

  it('entering the same address is a separate submission that waits for a reviewer', async () => {
    const { res } = await offer(second, { line1: '30 Synthetic Lane' });
    expect(res.headers.get('location')).toMatch(/notice=waiting$/);
  });
});

describe('how many units one account may offer', () => {
  it('refuses one more past the limit, sends nothing for it, and counts a withdrawn unit as freed', async () => {
    const h = await harness({ maxUnits: 2 });
    const owner = await h.browser(0);
    const { submissionId } = await offer(owner, { line1: '40 Synthetic Lane' });
    await offer(owner, { line1: '42 Synthetic Lane' });
    const before = (await records(h.disaster)).length;
    const third = await owner.post('/units', unitForm(await owner.formToken('/units/new'), { line1: '44 Synthetic Lane' }));
    expect(third.status).toBe(409);
    expect(await third.text()).toContain('the most one account can offer here');
    expect(await records(h.disaster)).toHaveLength(before);
    await owner.post(`/units/${submissionId}/withdraw`, { csrf: await owner.formToken(`/units/${submissionId}`), sure: 'yes' });
    expect((await offer(owner, { line1: '44 Synthetic Lane' })).res.status).toBe(303);
  });

  it('counts a home once after it is withdrawn, offered again and relisted, and shows the old submission withdrawn', async () => {
    const h = await harness({ maxUnits: 2 });
    const owner = await h.browser(0);
    const { submissionId: first } = await offer(owner, { line1: '50 Synthetic Lane' });
    await owner.post(`/units/${first}/withdraw`, { csrf: await owner.formToken(`/units/${first}`), sure: 'yes' });
    const { submissionId: again } = await offer(owner, { line1: '50 Synthetic Lane' });
    const waiting = (await pool.query(`SELECT id FROM raw_records WHERE source_ref = $1 AND outcome = 'rejected'`, [again])).rows[0].id as string;
    await withDisaster(pool, h.disaster, 'reviewer', (s) => relistRecord(s, waiting, 'The owner offers it again.'));
    const list = await (await owner.get('/')).text();
    const rowOf = (id: string) => new RegExp(`href="/units/${id}">[^<]*</a></div></div></td>\\s*<td><span class="status[^"]*">([^<]*)`).exec(list)?.[1];
    expect(rowOf(first)).toBe('Withdrawn');
    // One home on offer: the limit of two leaves room for one more.
    expect((await offer(owner, { line1: '52 Synthetic Lane' })).res.status).toBe(303);
    // The withdrawn submission cannot be confirmed back on offer.
    expect((await owner.post(`/units/${first}/confirm`, { csrf: await owner.formToken(`/units/${first}`) })).status).toBe(409);
  });
});

describe('a source that makes new accounts wait for a reviewer', () => {
  let h: Harness;
  let gated: string;
  beforeAll(async () => {
    gated = await createDataSource(pool, { name: 'owner screen (accounts wait)', kind: 'landlord_entry', sourceClass: 'owner_entry', keepConvertedListing: true, newAccountsWait: true });
    h = await harness({ sourceId: gated });
  });

  it('holds back a new account\'s unit until a reviewer vouches, then lets the account\'s later units through', async () => {
    const owner = await h.browser(0);
    const first = await offer(owner, { line1: '50 Synthetic Lane' });
    expect(first.res.headers.get('location')).toMatch(/notice=waiting$/);
    const waiting = (await records(h.disaster)).at(-1)!;
    expect(waiting.outcome).toBe('rejected');
    const recordId = (await pool.query('SELECT id FROM raw_records WHERE disaster_id = $1 AND source_ref = $2', [h.disaster, first.submissionId])).rows[0].id as string;
    expect((await withDisaster(pool, h.disaster, 'test', (s) => getRecord(s, recordId)))!.accountWaits).toBe(true);

    const result = await withDisaster(pool, h.disaster, 'Synthetic Reviewer (staff 1)', (s) => vouchForAccount(s, recordId, 'Spoke to the owner and saw the county tax record.', { geocoder }));
    expect(result.outcome).toBe('accepted');
    const vouch = (await pool.query('SELECT note, actor FROM entry_account_vouches WHERE disaster_id = $1', [h.disaster])).rows;
    expect(vouch).toEqual([{ note: 'Spoke to the owner and saw the county tax record.', actor: 'Synthetic Reviewer (staff 1)' }]);
    expect(await (await owner.get(`/units/${first.submissionId}`)).text()).toContain('On offer');

    const second = await offer(owner, { line1: '52 Synthetic Lane' });
    expect(second.res.headers.get('location')).toMatch(/notice=offered$/);
  });

  it('keeps holding back another account, and lets a waiting account withdraw', async () => {
    const other = await h.browser(1);
    const { submissionId } = await offer(other, { line1: '54 Synthetic Lane' });
    expect(await (await other.get(`/units/${submissionId}`)).text()).toContain('Being checked');
    const withdrawn = await other.post(`/units/${submissionId}/withdraw`, { csrf: await other.formToken(`/units/${submissionId}`), sure: 'yes' });
    expect(withdrawn.status).toBe(303);
    expect(withdrawn.headers.get('location')).not.toMatch(/notice=waiting$/);
  });

  it('refuses a vouch for a record that is not waiting for one', async () => {
    const plain = await harness();
    const owner = await plain.browser(0);
    geocodeAnswer = { ok: false, reason: 'No street match was found for this address.' };
    let recordId: string;
    try {
      const { submissionId } = await offer(owner, { line1: '58 Synthetic Lane' });
      recordId = (await pool.query('SELECT id FROM raw_records WHERE disaster_id = $1 AND source_ref = $2', [plain.disaster, submissionId])).rows[0].id;
    } finally {
      geocodeAnswer = { ok: true, location: { lat: 35.01, lon: -90.01 }, rating: 2, matchedAddress: 'Synthetic match', data: 'Synthetic street data', policy: { maxRating: 20, maxTieSpreadMeters: 100 }, directionLeftOff: false };
    }
    await expect(withDisaster(pool, plain.disaster, 'Synthetic Reviewer (staff 1)', (s) => vouchForAccount(s, recordId, 'no reason to'))).rejects.toThrow(/not held back for want of a vouch/);
  });
});

describe('a provider that gives the time of sign-in only from userinfo, as Login.gov documents', () => {
  it('signs an owner in when the screen is told to read it there', async () => {
    const h = await harness({ userinfoOnly: true });
    const b = await h.browser(0);
    expect((await b.get('/')).status).toBe(200);
    const authenticated = (await pool.query('SELECT authenticated_at FROM owner_sessions WHERE disaster_id = $1', [h.disaster])).rows[0].authenticated_at as Date;
    expect(Math.abs(authenticated.getTime() - Date.now())).toBeLessThan(60_000);
  });

  it('refuses the sign-in when the screen is not told, because the identity token does not say when', async () => {
    const idp = await startLocalIdentityProvider({ port: 0, clientId: CLIENT_ID, people: PEOPLE, authTimeOnlyInUserInfo: true });
    const disaster = await createDisaster(pool, { declarationNumber: 'DR-OWNER-NOAUTH', name: 'No auth time', declaredArea: AREA, commutePerimeter: PERIMETER, ...CALENDAR });
    const provider = await connectIdentityProvider({ issuer: idp.issuer, clientId: CLIENT_ID, maxSignInAgeSeconds: 12 * 3600 });
    const screen = await startOwnerScreen({ pool, disasterId: disaster, sourceId, identityProvider: provider, port: 0, vacancyMaxAgeHours: 72 });
    closers.push(async () => { await screen.close(); await idp.close(); });
    idp.allow(`${screen.url}sign-in/callback`, `${screen.url}signed-out`);
    const res = await new TestBrowser(screen.url).signIn(0);
    expect(res.status).toBe(403);
    expect((await pool.query('SELECT count(*)::int AS n FROM owner_sessions WHERE disaster_id = $1', [disaster])).rows[0].n).toBe(0);
  });

  it('does not send max_age, which Login.gov does not document', async () => {
    const h = await harness({ userinfoOnly: true });
    const start = await new TestBrowser(h.screen.url).get('/sign-in/start');
    expect(new URL(start.headers.get('location')!).searchParams.has('max_age')).toBe(false);
  });
});

describe('a spreadsheet of units', () => {
  const HEADER = 'your_unit_id,street_address,city,state,zip,property_use,bedrooms,monthly_rent,contact_name,contact_email,ask_by,empty_now';
  const line = (id: string, n: number, extra: Partial<Record<'zip' | 'rent', string>> = {}) =>
    `${id},${n} Sheet Lane,Exampleville,TN,${extra.zip ?? '38000'},vacation_rental,2,${extra.rent ?? '1100'},Synthetic Manager,manager@example.invalid,email,yes`;
  const sheet = (...lines: string[]) => `${HEADER}\r\n${lines.join('\r\n')}\r\n`;

  it('sends the good rows through intake, says what is wrong with the rest, and changes a unit when its row comes again', async () => {
    const h = await harness({ maxUnits: 3 });
    const manager = await h.browser(0);
    const csrf = await manager.formToken('/upload');
    const first = await manager.postFile('/upload', { csrf, attest: 'yes' }, { field: 'sheet', name: 'units.csv', text: sheet(line('M-1', 1), line('M-2', 2, { zip: '3800' }), line('M-3', 3)) });
    expect(first.status).toBe(200);
    const page = await first.text();
    expect(page).toContain('2 of 3 rows were sent.');
    expect(page).toContain('zip: Enter a five-digit ZIP code');
    const records = (await pool.query('SELECT source_ref, outcome, entry_account_id FROM raw_records WHERE disaster_id = $1 ORDER BY arrival_no', [h.disaster])).rows;
    expect(records.map((r) => r.outcome)).toEqual(['accepted', 'accepted']);
    expect(records[0].source_ref).toMatch(/^sheet-[0-9a-f-]{36}-M-1$/);

    const again = await manager.postFile('/upload', { csrf, attest: 'yes' }, { field: 'sheet', name: 'units.csv', text: sheet(line('M-1', 1, { rent: '1200' }), line('M-3', 3), line('M-4', 4), line('M-5', 5)) });
    const results = await again.text();
    expect(results).toContain('Changes received');
    expect(results).toContain('Nothing had changed');
    expect(results).toContain('Not sent: your account has reached its limit');
    const rent = (await pool.query("SELECT u.monthly_rent_cents FROM units u JOIN unit_sources l ON l.unit_id = u.id WHERE l.source_ref LIKE 'sheet-%-M-1'")).rows[0].monthly_rent_cents;
    expect(rent).toBe(120_000);
  });

  it('sends nothing without the statement, or from another site, and gives the template', async () => {
    const h = await harness();
    const owner = await h.browser(0);
    const csrf = await owner.formToken('/upload');
    const unticked = await owner.postFile('/upload', { csrf }, { field: 'sheet', name: 'u.csv', text: sheet(line('X-1', 1)) });
    expect(unticked.status).toBe(422);
    const elsewhere = await owner.postFile('/upload', { csrf, attest: 'yes' }, { field: 'sheet', name: 'u.csv', text: sheet(line('X-1', 1)) }, { Origin: 'https://elsewhere.example' });
    expect(elsewhere.status).toBe(403);
    const forged = await owner.postFile('/upload', { csrf: 'wrong', attest: 'yes' }, { field: 'sheet', name: 'u.csv', text: sheet(line('X-1', 1)) });
    expect(forged.status).toBe(403);
    expect(await records(h.disaster)).toHaveLength(0);
    const template = await owner.get('/upload/template.csv');
    expect(template.headers.get('content-type')).toMatch(/^text\/csv/);
    expect((await template.text()).split('\r\n')[0]).toMatch(/^your_unit_id,street_address,/);
  });

  it('lets an account offer more once an administrator raises its limit', async () => {
    const h = await harness({ maxUnits: 1 });
    const manager = await h.browser(0);
    const csrf = await manager.formToken('/upload');
    await manager.postFile('/upload', { csrf, attest: 'yes' }, { field: 'sheet', name: 'u.csv', text: sheet(line('L-1', 1)) });
    const home = await (await manager.get('/')).text();
    const accountId = /Your account number is <strong>([0-9a-f-]{36})<\/strong>/.exec(home)![1]!;
    await withAdmin(pool, h.disaster, 'Synthetic Administrator (staff 1)', (s) => setUnitLimit(s, { accountId, maxOpenUnits: '5', reason: 'Synthetic manager, checked by phone.' }));
    const more = await manager.postFile('/upload', { csrf, attest: 'yes' }, { field: 'sheet', name: 'u.csv', text: sheet(line('L-1', 1), line('L-2', 2), line('L-3', 3)) });
    expect(await more.text()).toContain('3 of 3 rows were sent.');
    await expect(withAdmin(pool, h.disaster, 'x', (s) => setUnitLimit(s, { accountId: '00000000-0000-4000-8000-000000000000', maxOpenUnits: '5', reason: 'x' }))).rejects.toThrow(/No owner account/);
  });
});
