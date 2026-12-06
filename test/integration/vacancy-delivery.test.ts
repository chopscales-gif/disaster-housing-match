import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { connectIdentityProvider } from '../../src/auth/identity-provider.js';
import { startLocalIdentityProvider } from '../../src/auth/local-identity-provider.js';
import { migrate } from '../../src/db/migrate.js';
import { landlordEntryAdapter } from '../../src/intake/adapters/landlord-entry.js';
import { ingestRecord } from '../../src/intake/pipeline.js';
import { createFmrArea } from '../../src/intake/store.js';
import { DEFAULT_VACANCY_REQUEST_POLICY, requestDueConfirmations } from '../../src/intake/vacancy.js';
import { DEFAULT_DELIVERY_POLICY, sendOpenRequests } from '../../src/messaging/deliver.js';
import { outboxSender, type MessageSender } from '../../src/messaging/sender.js';
import { startOwnerScreen, type OwnerScreen } from '../../src/owner/screen/server.js';
import { createDataSource, createDisaster, withDisaster, type Box } from '../../src/registry/repository.js';
import { CALENDAR, dropTestDatabase } from '../support/database.js';
import { TestBrowser } from '../support/screen.js';

/**
 * Sending vacancy requests through the stand-in outbox, and answering them on
 * the owner screen's link, against a fresh throwaway database.
 */
const ADMIN_URL = process.env['DATABASE_URL'] ?? 'postgres://dlth:dlth_local_only@localhost:54417/dlth';
const dbName = `dlth_test_delivery_${Date.now()}`;
const AREA: Box = { minLat: 34.85, maxLat: 35.15, minLon: -90.15, maxLon: -89.85 };
const PERIMETER: Box = { minLat: 34.7, maxLat: 35.3, minLon: -90.3, maxLon: -89.7 };
const OWNER = { issuer: 'https://owner-sign-in.synthetic.invalid', subject: 'owner-delivery' };

let admin: pg.Pool;
let pool: pg.Pool;
let sourceId: string;
let outboxDir: string;
let disasterCount = 0;
const closers: (() => Promise<void>)[] = [];

async function newDisaster(): Promise<string> {
  disasterCount += 1;
  const id = await createDisaster(pool, { declarationNumber: `DR-DELIVERY-${disasterCount}`, name: `Synthetic Delivery ${disasterCount}`, declaredArea: AREA, commutePerimeter: PERIMETER, ...CALENDAR });
  await createFmrArea(pool, { disasterId: id, name: 'Synthetic FMR Area', fiscalYear: 2027, area: AREA, ratesCents: [80_000, 90_000, 110_000, 150_000, 180_000] });
  return id;
}

/** A unit entered by a made-up landlord, not said to be vacant, so a request falls due for it at once. */
async function unit(disasterId: string, n: number, contact: { email?: string; phone?: string; channel: 'email' | 'text' }): Promise<string> {
  const result = await withDisaster(pool, disasterId, 'test', (s) => ingestRecord(s, sourceId, landlordEntryAdapter, {
    submissionId: `delivery-${disasterId}-${n}`,
    address: { line1: `${n} Delivery Way`, city: 'Exampleville', state: 'TN', postalCode: '38000' },
    location: { lat: 35 + n / 10_000, lon: -90 },
    bedrooms: 2, monthlyRentDollars: 1100, petsAllowed: [], propertyUse: 'vacation_rental', accessibilityAnswers: {},
    contact: { displayName: 'Synthetic Landlord', email: contact.email ?? null, phone: contact.phone ?? null, preferredChannel: contact.channel },
    vacantNow: false,
  }, new Date(), { enteredBy: OWNER }));
  if (!result.unitId) throw new Error(`unit not registered: ${result.detail}`);
  return result.unitId;
}

const due = (disasterId: string, now = new Date()) => withDisaster(pool, disasterId, 'test', (s) => requestDueConfirmations(s, DEFAULT_VACANCY_REQUEST_POLICY, now));
const outbox = async () => {
  const text = await readFile(path.join(outboxDir, 'outbox.jsonl'), 'utf8').catch(() => '');
  return text.split('\n').filter(Boolean).map((line) => JSON.parse(line) as { to: string; channel: string; subject: string | null; body: string; providerRef: string });
};
const linkIn = (body: string) => /https?:\/\/\S+\/answer\/([A-Za-z0-9_-]{43})/.exec(body);

let screen: OwnerScreen;
let screenDisaster: string;

beforeAll(async () => {
  admin = new pg.Pool({ connectionString: ADMIN_URL });
  await admin.query(`CREATE DATABASE ${dbName}`);
  const url = new URL(ADMIN_URL);
  url.pathname = `/${dbName}`;
  pool = new pg.Pool({ connectionString: url.toString() });
  await migrate(pool, path.resolve(import.meta.dirname, '../../db/migrations'));
  sourceId = await createDataSource(pool, { name: 'landlord entry', kind: 'landlord_entry', sourceClass: 'owner_entry', keepConvertedListing: true });
  outboxDir = await mkdtemp(path.join(tmpdir(), 'dlth-outbox-'));
  screenDisaster = await newDisaster();
  const idp = await startLocalIdentityProvider({ port: 0, clientId: 'dlth-delivery-test', people: [{ subject: 'x', name: 'X', email: 'x@example.invalid' }] });
  const provider = await connectIdentityProvider({ issuer: idp.issuer, clientId: 'dlth-delivery-test', maxSignInAgeSeconds: 3600 });
  screen = await startOwnerScreen({ pool, disasterId: screenDisaster, sourceId, identityProvider: provider, port: 0, vacancyMaxAgeHours: 72 });
  closers.push(async () => { await screen.close(); await idp.close(); });
});

afterAll(async () => {
  for (const close of closers) await close().catch(() => undefined);
  await rm(outboxDir, { recursive: true, force: true });
  await pool?.end();
  await dropTestDatabase(admin, dbName);
  await admin?.end();
});

describe('sending', () => {
  it('sends each open request once, by the landlord\'s channel, with a link to answer on, and keeps only the link\'s hash', async () => {
    const disaster = await newDisaster();
    await unit(disaster, 1, { email: 'landlord1@example.invalid', channel: 'email' });
    await unit(disaster, 2, { phone: '8015550101', channel: 'text' });
    expect(await due(disaster)).toHaveLength(2);
    const before = (await outbox()).length;
    const run = await sendOpenRequests(pool, disaster, outboxSender(outboxDir), { answerUrl: 'https://owners.example.invalid/', now: new Date() });
    expect(run).toEqual({ sent: 2, failed: 0, skipped: { alreadySent: 0, resultUnknown: 0, attemptsUsedUp: 0, noContact: 0 } });
    const sent = (await outbox()).slice(before);
    const email = sent.find((m) => m.channel === 'email')!;
    const text = sent.find((m) => m.channel === 'text')!;
    expect(email).toMatchObject({ to: 'landlord1@example.invalid', subject: 'Is 1 Delivery Way, Exampleville, TN 38000 still available?' });
    expect(email.body).toContain('never ask you for a password or a payment');
    expect(text).toMatchObject({ to: '18015550101', subject: null });
    expect(text.body).toMatch(/^FEMA housing \(DR-DELIVERY-\d+\): is 2 Delivery Way, Exampleville, TN 38000 still available to lease\? Answer yes or no here: https:\/\/owners\.example\.invalid\/answer\//);
    const token = linkIn(email.body)![1]!;
    const rows = (await pool.query('SELECT outcome, sender, destination, token_sha256 FROM vacancy_deliveries WHERE disaster_id = $1 ORDER BY id', [disaster])).rows;
    expect(rows.map((r) => r.outcome)).toEqual(['sent', 'sent']);
    expect(JSON.stringify(rows)).not.toContain(token);
    const log = JSON.stringify((await pool.query('SELECT detail FROM audit_log WHERE disaster_id = $1 AND action LIKE $2', [disaster, 'vacancy.delivery%'])).rows);
    expect(log).not.toContain('landlord1@example.invalid');
    expect(log).not.toContain('8015550101');

    const again = await sendOpenRequests(pool, disaster, outboxSender(outboxDir), { answerUrl: 'https://owners.example.invalid/', now: new Date() });
    expect(again.sent).toBe(0);
    expect((await outbox()).length).toBe(before + 2);
  });

  it('tries a refused message again on a later run, and stops after the allowed attempts', async () => {
    const disaster = await newDisaster();
    await unit(disaster, 3, { email: 'bounces@example.invalid', channel: 'email' });
    await due(disaster);
    const refusing = outboxSender(outboxDir, { failFor: () => 'synthetic refusal' });
    for (let i = 0; i < DEFAULT_DELIVERY_POLICY.maxAttempts; i += 1) {
      expect((await sendOpenRequests(pool, disaster, refusing, { answerUrl: 'https://owners.example.invalid/', now: new Date() })).failed).toBe(1);
    }
    const last = await sendOpenRequests(pool, disaster, refusing, { answerUrl: 'https://owners.example.invalid/', now: new Date() });
    expect(last.skipped.attemptsUsedUp).toBe(1);
    const rows = (await pool.query('SELECT outcome, failure FROM vacancy_deliveries WHERE disaster_id = $1', [disaster])).rows;
    expect(rows).toHaveLength(DEFAULT_DELIVERY_POLICY.maxAttempts);
    expect(rows.every((r) => r.outcome === 'failed' && r.failure === 'synthetic refusal')).toBe(true);
  });

  it('never sends again while an attempt\'s result is unknown', async () => {
    const disaster = await newDisaster();
    await unit(disaster, 4, { email: 'crash@example.invalid', channel: 'email' });
    await due(disaster);
    // A process that dies between writing the attempt and writing its result leaves the attempt alone. Written here directly.
    const stopping: MessageSender = { name: 'stopping', send: () => Promise.reject(new Error('must not be called')) };
    await withDisaster(pool, disaster, 'test', async (s) => {
      const r = (await s.client.query<{ id: string }>('SELECT id FROM vacancy_requests WHERE disaster_id = $1', [disaster])).rows[0]!;
      await s.client.query(
        `INSERT INTO vacancy_deliveries (disaster_id, request_id, channel, destination, sender, token_sha256, link_expires_at, attempted_at)
         VALUES ($1, $2, 'email', 'crash@example.invalid', 'stopping', $3, now() + interval '1 hour', now())`,
        [disaster, r.id, Buffer.alloc(32, 7)],
      );
    });
    const run = await sendOpenRequests(pool, disaster, stopping, { answerUrl: 'https://owners.example.invalid/', now: new Date() });
    expect(run.skipped.resultUnknown).toBe(1);
    expect(run.sent + run.failed).toBe(0);
  });

  it('does not send a request the owner has already made moot by confirming', async () => {
    const disaster = await newDisaster();
    const unitId = await unit(disaster, 5, { email: 'moot@example.invalid', channel: 'email' });
    await due(disaster, new Date(Date.now() - 60_000));
    await withDisaster(pool, disaster, 'test', (s) =>
      s.client.query("INSERT INTO vacancy_confirmations (disaster_id, unit_id, still_vacant, channel, confirmed_at) VALUES ($1, $2, true, 'portal', now())", [disaster, unitId]));
    const run = await sendOpenRequests(pool, disaster, outboxSender(outboxDir), { answerUrl: 'https://owners.example.invalid/', now: new Date() });
    expect(run.sent).toBe(0);
  });

  it('refuses an answer address with a path', async () => {
    const disaster = await newDisaster();
    await expect(sendOpenRequests(pool, disaster, outboxSender(outboxDir), { answerUrl: 'https://owners.example.invalid/x', now: new Date() })).rejects.toThrow(/origin/);
  });
});

describe('answering on the link', () => {
  const sendFor = async (n: number) => {
    const unitId = await unit(screenDisaster, n, { email: `answer${n}@example.invalid`, channel: 'email' });
    await due(screenDisaster);
    const before = (await outbox()).length;
    await sendOpenRequests(pool, screenDisaster, outboxSender(outboxDir), { answerUrl: screen.url, now: new Date() });
    const message = (await outbox()).slice(before).find((m) => m.to === `answer${n}@example.invalid`)!;
    return { unitId, link: linkIn(message.body)![0]!, token: linkIn(message.body)![1]! };
  };
  const formToken = async (b: TestBrowser, link: string) => /name="csrf" value="([^"]+)"/.exec(await (await b.get(link)).text())![1]!;

  it('shows the address and nothing else, needs no sign-in, takes "yes" once and records which delivery it came through', async () => {
    const { unitId, link } = await sendFor(10);
    const b = new TestBrowser(screen.url);
    const page = await (await b.get(link)).text();
    expect(page).toContain('10 Delivery Way, Exampleville, TN 38000');
    expect(page).not.toContain('answer10@example.invalid');
    const res = await b.post(link, { csrf: await formToken(b, link), answer: 'yes' });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('still available');
    const confirmation = (await pool.query('SELECT still_vacant, channel, request_id, delivery_id FROM vacancy_confirmations WHERE unit_id = $1', [unitId])).rows;
    expect(confirmation).toEqual([{ still_vacant: true, channel: 'email', request_id: expect.any(String), delivery_id: expect.any(String) }]);
    expect((await pool.query('SELECT last_confirmed_at FROM units WHERE id = $1', [unitId])).rows[0].last_confirmed_at).not.toBeNull();
    const csrf = await formToken(b, link).catch(() => null);
    // The page no longer offers the form, and the same form sent again is refused.
    expect(csrf).toBeNull();
    expect(await (await b.get(link)).text()).toContain('already been answered');
    const sameForm = /name="csrf" value="([^"]+)"/.exec(page)![1]!;
    const twice = await b.post(link, { csrf: sameForm, answer: 'no' });
    expect(twice.status).toBe(409);
    expect(await twice.text()).toContain('already been answered');
    expect((await pool.query('SELECT status FROM units WHERE id = $1', [unitId])).rows[0].status).toBe('available');
  });

  it('takes "no" as the unit no longer being available', async () => {
    const { unitId, link } = await sendFor(11);
    const b = new TestBrowser(screen.url);
    await b.post(link, { csrf: await formToken(b, link), answer: 'no' });
    expect((await pool.query('SELECT status FROM units WHERE id = $1', [unitId])).rows[0].status).toBe('withdrawn');
  });

  it('takes no answer from another site, or without a choice', async () => {
    const { unitId, link } = await sendFor(13);
    const b = new TestBrowser(screen.url);
    const csrf = await formToken(b, link);
    expect((await b.post(link, { csrf, answer: 'yes' }, { Origin: 'https://elsewhere.example' })).status).toBe(403);
    expect((await b.post(link, { csrf })).status).toBe(422);
    expect((await pool.query('SELECT count(*)::int AS n FROM vacancy_confirmations WHERE unit_id = $1', [unitId])).rows[0].n).toBe(0);
  });

  it('answers nothing for a made-up or lapsed link', async () => {
    const b = new TestBrowser(screen.url);
    expect((await b.get(`/answer/${'A'.repeat(43)}`)).status).toBe(404);
    expect((await b.get('/answer/short')).status).toBe(404);
    const { link } = await sendFor(14);
    // A delivery row cannot be changed once written, so a lapsed link is checked with a screen whose clock is ahead.
    const later = await startOwnerScreen({
      pool, disasterId: screenDisaster, sourceId, port: 0, vacancyMaxAgeHours: 72,
      identityProvider: { issuer: 'x', signOutOrigin: null, begin: () => Promise.reject(new Error('unused')), complete: () => Promise.reject(new Error('unused')), signOutUrl: () => null },
      clock: () => new Date(Date.now() + (DEFAULT_DELIVERY_POLICY.linkValidHours + 1) * 3_600_000),
    });
    closers.push(() => later.close());
    const lapsed = new URL(new URL(link).pathname, later.url).href;
    expect((await new TestBrowser(later.url).get(lapsed)).status).toBe(410);
  });
});
