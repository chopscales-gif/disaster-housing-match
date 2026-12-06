import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import pg from 'pg';
import puppeteer from 'puppeteer-core';
import { connectIdentityProvider } from '../../src/auth/identity-provider.js';
import { startLocalIdentityProvider } from '../../src/auth/local-identity-provider.js';
import { migrate } from '../../src/db/migrate.js';
import type { Geocoder } from '../../src/intake/geocoding/geocoder.js';
import { createFmrArea } from '../../src/intake/store.js';
import { DEFAULT_VACANCY_REQUEST_POLICY, requestDueConfirmations } from '../../src/intake/vacancy.js';
import { sendOpenRequests } from '../../src/messaging/deliver.js';
import { outboxSender } from '../../src/messaging/sender.js';
import { startOwnerScreen } from '../../src/owner/screen/server.js';
import { createDataSource, createDisaster, withDisaster } from '../../src/registry/repository.js';

/**
 * Runs the axe-core accessibility checks against every page of the owner
 * screen, in a real browser, at desktop width and at 320 CSS pixels.
 *
 *   npm run owner:a11y -- [--out <results file>] [--chrome <path to Chrome>]
 *
 * Self-contained: it makes a throwaway database on the local server
 * (DATABASE_URL, the owner's login), a made-up disaster, the stand-in
 * identity provider and an owner screen, offers made-up units through the
 * screen as an owner would, scans each page, and drops the database. It
 * touches no other database.
 *
 * An automated scan finds a minority of accessibility problems. Passing it is
 * not Section 508 or WCAG conformance, which needs testing by a person with a
 * keyboard and a screen reader.
 */
const { values } = parseArgs({
  options: {
    out: { type: 'string' },
    chrome: { type: 'string', default: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' },
  },
});
const adminUrl = process.env['DATABASE_URL'];
if (!adminUrl) {
  console.error('DATABASE_URL must be set to the owner\'s login on the local server.');
  process.exit(1);
}
if (!['localhost', '127.0.0.1'].includes(new URL(adminUrl).hostname)) {
  console.error('The scan makes and drops a database, so it runs only against a database server on this machine.');
  process.exit(1);
}

const WCAG_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];
const VIEWPORTS = [{ name: 'desktop', width: 1280, height: 900 }, { name: 'narrow', width: 320, height: 800 }];
interface AxeNode { target: string[]; html: string }
interface AxeFinding { id: string; impact: string | null; help: string; nodes: AxeNode[] }
interface AxeResults { violations: AxeFinding[]; incomplete: AxeFinding[]; passes: AxeFinding[]; testEngine: { version: string } }

const dbName = `dlth_test_owner_a11y_${Date.now()}`;
const admin = new pg.Pool({ connectionString: adminUrl });
await admin.query(`CREATE DATABASE ${dbName}`);
const url = new URL(adminUrl);
url.pathname = `/${dbName}`;
const pool = new pg.Pool({ connectionString: url.toString() });
const report: { page: string; viewport: string; scrollsSideways: boolean; wcag: AxeResults; bestPractice: AxeFinding[] }[] = [];
let axeVersion = '';
let browserVersion = '';
const profile = await mkdtemp(path.join(tmpdir(), 'dlth-owner-a11y-'));
const outboxDir = await mkdtemp(path.join(tmpdir(), 'dlth-owner-a11y-outbox-'));
try {
  await migrate(pool, path.resolve(import.meta.dirname, '../../db/migrations'));
  const area = { minLat: 34.85, maxLat: 35.15, minLon: -90.15, maxLon: -89.85 };
  const disasterId = await createDisaster(pool, {
    declarationNumber: 'DR-A11Y-OWNER', name: 'Synthetic Accessibility Scan', declaredArea: area,
    commutePerimeter: { minLat: 34.7, maxLat: 35.3, minLon: -90.3, maxLon: -89.7 }, timeZone: 'America/Chicago', declaredOn: '2026-11-01',
  });
  await createFmrArea(pool, { disasterId, name: 'Synthetic FMR Area', fiscalYear: 2027, area, ratesCents: [80_000, 90_000, 110_000, 150_000, 180_000] });
  const sourceId = await createDataSource(pool, { name: 'owner screen (scan)', kind: 'landlord_entry', sourceClass: 'owner_entry', keepConvertedListing: true });
  const geocoder: Geocoder = {
    geocode: async () => ({ ok: true, location: { lat: 35.01, lon: -90.01 }, rating: 2, matchedAddress: 'Synthetic match', data: 'Synthetic street data', policy: { maxRating: 20, maxTieSpreadMeters: 100 }, directionLeftOff: false }),
  };
  const idp = await startLocalIdentityProvider({ port: 0, clientId: 'dlth-owner-a11y', people: [{ subject: 'scan-owner', name: 'Synthetic Scan Owner', email: 'scan@example.invalid' }] });
  const provider = await connectIdentityProvider({ issuer: idp.issuer, clientId: 'dlth-owner-a11y', maxSignInAgeSeconds: 12 * 3600 });
  const screen = await startOwnerScreen({ pool, disasterId, sourceId, identityProvider: provider, port: 0, vacancyMaxAgeHours: 72, geocoder });
  idp.allow(`${screen.url}sign-in/callback`, `${screen.url}signed-out`);
  const base = new URL(screen.url);
  const axeSource = await readFile(createRequire(import.meta.url).resolve('axe-core/axe.min.js'), 'utf8');
  const browser = await puppeteer.launch({ executablePath: values.chrome, headless: true, userDataDir: profile });
  try {
    browserVersion = await browser.version();
    const page = await browser.newPage();
    // The screen allows no script at all, which keeps axe out unless the policy is set aside for the scan.
    await page.setBypassCSP(true);
    const scan = async (name: string) => {
      for (const viewport of VIEWPORTS) {
        await page.setViewport({ width: viewport.width, height: viewport.height });
        await page.evaluate(axeSource);
        const run = (tags: string[]) => page.evaluate(`axe.run(document, ${JSON.stringify({ runOnly: { type: 'tag', values: tags } })})`) as Promise<AxeResults>;
        const wcag = await run(WCAG_TAGS);
        const bestPractice = (await run(['best-practice'])).violations;
        const scrollsSideways = (await page.evaluate('document.documentElement.scrollWidth > document.documentElement.clientWidth')) as boolean;
        axeVersion = wcag.testEngine.version;
        report.push({ page: name, viewport: viewport.name, scrollsSideways, wcag, bestPractice });
      }
    };
    const visit = async (name: string, pathname: string) => {
      await page.goto(new URL(pathname, base).href, { waitUntil: 'load' });
      await scan(name);
    };
    const click = (selector: string) => Promise.all([page.waitForNavigation({ waitUntil: 'load' }), page.click(selector)]);
    const fill = async (fields: Record<string, string>) => {
      for (const [name, value] of Object.entries(fields)) {
        await page.$eval(`[name="${name}"]`, (el, v) => { (el as unknown as { value: string }).value = v as string; }, value);
      }
    };

    await visit('Sign in', '/sign-in');
    await visit('Sign in, after a session ended unused', '/sign-in?notice=idle');
    await click('a[href="/sign-in/start"]');
    await click('a[href^="/authorize/choose"][href$="person=0"]');
    await scan('Your units, none yet');
    await visit('Offer a unit', '/units/new');
    // Sent with nothing filled in: the form comes back with every error shown. Nothing reaches intake.
    await click('form.owner button[type=submit]');
    await scan('Offer a unit, with errors');
    await page.goto(new URL('/units/new', base).href, { waitUntil: 'load' });
    await fill({ line1: '12 Synthetic Lane', city: 'Exampleville', state: 'TN', zip: '38000', bedrooms: '2', rent: '1100', contactName: 'Synthetic Scan Owner', email: 'scan@example.invalid' });
    await page.click('input[name="use"][value="vacation_rental"]');
    await page.click('input[name="channel"][value="email"]');
    await page.click('input[name="access_ramp"][value="yes"]');
    await page.click('#attest');
    await click('form.owner button[type=submit]');
    const unitPath = new URL(page.url()).pathname;
    await scan('A unit, just offered');
    await visit('Change details', `${unitPath}/change`);
    // A second unit, not said to be empty now: its page asks the owner to confirm it.
    await page.goto(new URL('/units/new', base).href, { waitUntil: 'load' });
    await fill({ line1: '14 Synthetic Lane', city: 'Exampleville', state: 'TN', zip: '38000', bedrooms: '1', rent: '900', contactName: 'Synthetic Scan Owner', email: 'scan@example.invalid' });
    await page.click('input[name="use"][value="second_home"]');
    await page.click('input[name="channel"][value="email"]');
    await page.click('#attest');
    await click('form.owner button[type=submit]');
    await scan('A unit that needs confirming');
    await visit('Your units, two offered', '/');
    // Sent without ticking that they mean it: the page comes back with the reason.
    await page.goto(new URL(unitPath, base).href, { waitUntil: 'load' });
    await click('form[action$="/withdraw"] button[type=submit]');
    await scan('Withdraw refused');
    await visit('Not found', '/units/not-a-unit-of-yours');
    // The spreadsheet upload, sent with one good row and one bad, and its results.
    await visit('Send a spreadsheet', '/upload');
    const sheetPath = path.join(profile, 'units.csv');
    await writeFile(sheetPath, 'your_unit_id,street_address,city,state,zip,property_use,bedrooms,monthly_rent,contact_name,contact_email,ask_by\r\n'
      + 'S-1,30 Sheet Lane,Exampleville,TN,38000,vacation_rental,2,1100,Synthetic Scan Owner,scan@example.invalid,email\r\n'
      + 'S-2,32 Sheet Lane,Exampleville,TN,380,vacation_rental,2,1100,Synthetic Scan Owner,scan@example.invalid,email\r\n');
    const input = await page.$('#sheet');
    await (input as unknown as { uploadFile(p: string): Promise<void> }).uploadFile(sheetPath);
    await page.click('#attest');
    await click('form[action="/upload"] button[type=submit]');
    await scan('Spreadsheet results');
    // A vacancy request for the second unit, sent through the stand-in outbox, and its answer page as a landlord sees it.
    await withDisaster(pool, disasterId, 'scan setup', (s) => requestDueConfirmations(s, DEFAULT_VACANCY_REQUEST_POLICY, new Date()));
    await sendOpenRequests(pool, disasterId, outboxSender(outboxDir), { answerUrl: screen.url, now: new Date() });
    const sentText = await readFile(path.join(outboxDir, 'outbox.jsonl'), 'utf8');
    const answerLink = /https?:\/\/\S+\/answer\/[A-Za-z0-9_-]{43}/.exec(sentText)?.[0];
    if (!answerLink) throw new Error('No vacancy request was sent, so the answer page could not be scanned.');
    await page.goto(answerLink, { waitUntil: 'load' });
    await scan('Answer a vacancy request');
    await click('form.decision button[type=submit]').catch(() => undefined);
    await scan('Answer a vacancy request, sent with no choice');
    await page.click('input[name="answer"][value="yes"]');
    await click('form.decision button[type=submit]');
    await scan('Answer a vacancy request, thank you');
    await page.goto(answerLink, { waitUntil: 'load' });
    await scan('Answer a vacancy request, already answered');
    await page.goto(new URL('/', base).href, { waitUntil: 'load' });
    await click('form.signout button');
    await scan('Signed out');
  } finally {
    await browser.close();
    await screen.close();
    await idp.close();
  }
} finally {
  await pool.end();
  await admin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
  await admin.end();
  await rm(profile, { recursive: true, force: true });
  await rm(outboxDir, { recursive: true, force: true });
}

const describe = (f: AxeFinding) => `${f.id} (${f.impact ?? 'no impact given'}): ${f.help}\n${f.nodes.map((n) => `        ${n.target.join(' ')}  ${n.html.slice(0, 140)}`).join('\n')}`;
let failures = 0;
console.log(`axe-core ${axeVersion}, ${browserVersion}`);
for (const r of report) {
  const { violations, incomplete, passes } = r.wcag;
  failures += violations.length + (r.scrollsSideways ? 1 : 0);
  console.log(`\n${r.page} [${r.viewport}]`);
  console.log(`  WCAG A and AA rules: ${passes.length} passed, ${violations.length} failed, ${incomplete.length} could not be decided by the tool`);
  for (const v of violations) console.log(`    FAILED ${describe(v)}`);
  for (const i of incomplete) console.log(`    NEEDS A PERSON ${describe(i)}`);
  for (const b of r.bestPractice) console.log(`    advice (not a WCAG failure) ${describe(b)}`);
  if (r.scrollsSideways) console.log(`    FAILED The page scrolls sideways at ${r.viewport} width.`);
}
if (values.out) {
  const slim = report.map((r) => ({ page: r.page, viewport: r.viewport, scrollsSideways: r.scrollsSideways, passed: r.wcag.passes.map((p) => p.id), failed: r.wcag.violations, undecided: r.wcag.incomplete, advice: r.bestPractice }));
  await writeFile(path.resolve(values.out), `${JSON.stringify({ ranAt: new Date().toISOString(), axeVersion, browserVersion, wcagTags: WCAG_TAGS, pages: slim }, null, 1)}\n`);
}
process.exitCode = failures > 0 ? 1 : 0;
