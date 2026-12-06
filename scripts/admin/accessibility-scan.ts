import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import pg from 'pg';
import puppeteer from 'puppeteer-core';
import { startAdminScreen } from '../../src/admin/screen/server.js';
import { grantAccess } from '../../src/auth/admin.js';
import { connectIdentityProvider } from '../../src/auth/identity-provider.js';
import { startLocalIdentityProvider } from '../../src/auth/local-identity-provider.js';
import { migrate } from '../../src/db/migrate.js';
import { audit, createDisaster, withDisaster } from '../../src/registry/repository.js';

/**
 * Runs the axe-core accessibility checks against every page of the
 * administrator screen, in a real browser, at desktop width and at 320 CSS
 * pixels.
 *
 *   npm run admin:a11y -- [--out <results file>] [--chrome <path to Chrome>]
 *
 * Self-contained, as npm run owner:a11y is: a throwaway database on the local
 * server (DATABASE_URL, the owner's login), dropped at the end.
 *
 * Passing it is not Section 508 or WCAG conformance.
 */
const { values } = parseArgs({ options: { out: { type: 'string' }, chrome: { type: 'string', default: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' } } });
const adminUrl = process.env['DATABASE_URL'];
if (!adminUrl || !['localhost', '127.0.0.1'].includes(new URL(adminUrl).hostname)) {
  console.error('DATABASE_URL must be set to the owner\'s login on a database server on this machine.');
  process.exit(1);
}

const WCAG_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];
const VIEWPORTS = [{ name: 'desktop', width: 1280, height: 900 }, { name: 'narrow', width: 320, height: 800 }];
interface AxeFinding { id: string; impact: string | null; help: string; nodes: { target: string[]; html: string }[] }
interface AxeResults { violations: AxeFinding[]; incomplete: AxeFinding[]; passes: AxeFinding[]; testEngine: { version: string } }

const dbName = `dlth_test_admin_a11y_${Date.now()}`;
const admin = new pg.Pool({ connectionString: adminUrl });
await admin.query(`CREATE DATABASE ${dbName}`);
const url = new URL(adminUrl);
url.pathname = `/${dbName}`;
const pool = new pg.Pool({ connectionString: url.toString() });
const report: { page: string; viewport: string; scrollsSideways: boolean; wcag: AxeResults; bestPractice: AxeFinding[] }[] = [];
let axeVersion = '';
let browserVersion = '';
const profile = await mkdtemp(path.join(tmpdir(), 'dlth-admin-a11y-'));
try {
  await migrate(pool, path.resolve(import.meta.dirname, '../../db/migrations'));
  const area = { minLat: 34.85, maxLat: 35.15, minLon: -90.15, maxLon: -89.85 };
  const disasterId = await createDisaster(pool, { declarationNumber: 'DR-A11Y-ADMIN', name: 'Synthetic Accessibility Scan', declaredArea: area, commutePerimeter: area, timeZone: 'America/Chicago', declaredOn: '2026-11-01' });
  const idp = await startLocalIdentityProvider({ port: 0, clientId: 'dlth-admin-a11y', people: [{ subject: 'scan-admin', name: 'Synthetic Scan Admin', email: 'admin@example.invalid' }] });
  const provider = await connectIdentityProvider({ issuer: idp.issuer, clientId: 'dlth-admin-a11y', maxSignInAgeSeconds: 12 * 3600 });
  const screen = await startAdminScreen({ pool, disasterId, identityProvider: provider, port: 0 });
  idp.allow(`${screen.url}sign-in/callback`, `${screen.url}signed-out`);
  await grantAccess(pool, { disasterId, issuer: idp.issuer, subject: 'scan-admin', displayName: 'Synthetic Scan Admin', role: 'administrator', by: 'Scan setup' });
  await grantAccess(pool, { disasterId, issuer: idp.issuer, subject: 'scan-reviewer', displayName: 'Synthetic Scan Reviewer', role: 'reviewer', by: 'Scan setup' });
  // A sign-in the staff screen turned away, so that table is not empty.
  await withDisaster(pool, disasterId, 'system: sign-in', (s) => audit(s, 'auth.sign_in_refused', 'staff_sign_in', 'scan-stranger', { reason: 'no access to this disaster', issuer: idp.issuer, subject: 'scan-stranger', email: 'stranger@example.invalid', name: 'Synthetic Stranger' }));
  const base = new URL(screen.url);
  const axeSource = await readFile(createRequire(import.meta.url).resolve('axe-core/axe.min.js'), 'utf8');
  const browser = await puppeteer.launch({ executablePath: values.chrome, headless: true, userDataDir: profile });
  try {
    browserVersion = await browser.version();
    const page = await browser.newPage();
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
    const click = (selector: string) => Promise.all([page.waitForNavigation({ waitUntil: 'load' }), page.click(selector)]);
    await page.goto(new URL('/sign-in', base).href, { waitUntil: 'load' });
    await scan('Sign in');
    await click('a[href="/sign-in/start"]');
    await click('a[href^="/authorize/choose"][href$="person=0"]');
    await scan('Staff access');
    // Sent empty: the page comes back with the reasons.
    await click('form.decision button[type=submit]');
    await scan('Staff access, a refused grant');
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
}

const describe = (f: AxeFinding) => `${f.id} (${f.impact ?? 'no impact given'}): ${f.help}\n${f.nodes.map((n) => `        ${n.target.join(' ')}  ${n.html.slice(0, 140)}`).join('\n')}`;
let failures = 0;
console.log(`axe-core ${axeVersion}, ${browserVersion}`);
for (const r of report) {
  failures += r.wcag.violations.length + (r.scrollsSideways ? 1 : 0);
  console.log(`\n${r.page} [${r.viewport}]`);
  console.log(`  WCAG A and AA rules: ${r.wcag.passes.length} passed, ${r.wcag.violations.length} failed, ${r.wcag.incomplete.length} could not be decided by the tool`);
  for (const v of r.wcag.violations) console.log(`    FAILED ${describe(v)}`);
  for (const i of r.wcag.incomplete) console.log(`    NEEDS A PERSON ${describe(i)}`);
  for (const b of r.bestPractice) console.log(`    advice (not a WCAG failure) ${describe(b)}`);
  if (r.scrollsSideways) console.log(`    FAILED The page scrolls sideways at ${r.viewport} width.`);
}
if (values.out) {
  const slim = report.map((r) => ({ page: r.page, viewport: r.viewport, scrollsSideways: r.scrollsSideways, passed: r.wcag.passes.map((p) => p.id), failed: r.wcag.violations, undecided: r.wcag.incomplete, advice: r.bestPractice }));
  await writeFile(path.resolve(values.out), `${JSON.stringify({ ranAt: new Date().toISOString(), axeVersion, browserVersion, wcagTags: WCAG_TAGS, pages: slim }, null, 1)}\n`);
}
process.exitCode = failures > 0 ? 1 : 0;
