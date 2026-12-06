import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import puppeteer from 'puppeteer-core';

/**
 * Runs the axe-core accessibility checks against a running review screen, in
 * a real browser.
 *
 *   npm run review:a11y -- --url http://127.0.0.1:54480/ [--person 0] [--stranger 2] [--unit <unit id>] [--record <record id>] [--placement <placement id>]... [--out <results file>] [--chrome <path to Chrome>]
 *
 * Start the stand-in identity provider and the screen first
 * (npm run auth:local-provider, npm run review:serve), and give the person
 * access (npm run auth:grant). The scan signs in as that person through the
 * stand-in provider, reads pages, and signs out. It sends no decision. Signing
 * in and out are recorded in the audit log like anyone else's. With
 * --stranger, it also signs in as a person who has no access, to scan the page
 * that turns them away; that refusal is recorded too.
 *
 * --person and --stranger are positions in the provider's list of people,
 * counted from 0. --unit names one more unit to scan besides the first on the
 * queue: use one that several sources carry, so its table of sources is seen
 * with more than one row. --record names one more rejected record to scan
 * besides the first on the queue: use one that could be a unit already held,
 * so the units it may be, and the two forms for deciding, are seen. The first
 * paused unit on the queue, if there is one, is scanned too, for its restore
 * form.
 *
 * A person with the reviewer role gets the review pages scanned, and a person
 * with the caseworker role the placement pages: the placements page, the
 * first household on it, and the first hold and the first lease if there are
 * any. --placement names one more placement to scan, and can be given more
 * than once: use a declined one, for the form that allows the unit again, and
 * a closed one. Give the person both roles to scan everything in one run.
 * Opening a placement page ends any hold whose time is up, as it does for
 * anyone; that is recorded under the system's name. The scan itself holds,
 * releases and decides nothing. Where the person lacks one of the two roles,
 * the scan opens one page of the other area to scan the page that turns them
 * away, and that refusal is recorded.
 *
 * An automated scan finds a minority of accessibility problems. Passing it is
 * not Section 508 or WCAG conformance, which needs testing by a person with a
 * keyboard and a screen reader.
 */
const { values } = parseArgs({
  options: {
    url: { type: 'string' },
    person: { type: 'string', default: '0' },
    stranger: { type: 'string' },
    unit: { type: 'string' },
    record: { type: 'string' },
    placement: { type: 'string', multiple: true },
    out: { type: 'string' },
    chrome: { type: 'string', default: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' },
  },
});
if (!values.url) {
  console.error('Usage: npm run review:a11y -- --url <review screen address> [--person <n>] [--stranger <n>] [--unit <unit id>] [--record <record id>] [--placement <placement id>]... [--out <results file>] [--chrome <path to Chrome>]');
  process.exit(1);
}
for (const n of [values.person, values.stranger]) {
  if (n !== undefined && !/^\d{1,3}$/.test(n)) {
    console.error('--person and --stranger are positions in the provider\'s list of people, counted from 0.');
    process.exit(1);
  }
}
const ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
if (values.unit !== undefined && !ID.test(values.unit)) {
  console.error('--unit is a unit id.');
  process.exit(1);
}
if (values.record !== undefined && !ID.test(values.record)) {
  console.error('--record is a record id.');
  process.exit(1);
}
for (const id of values.placement ?? []) {
  if (!ID.test(id)) {
    console.error('--placement is a placement id.');
    process.exit(1);
  }
}
const base = new URL(values.url);
if (base.hostname !== '127.0.0.1' && base.hostname !== 'localhost') {
  console.error('The scan only runs against a review screen on this machine.');
  process.exit(1);
}

/** WCAG 2.0, 2.1 and 2.2 at levels A and AA. Section 508 incorporates WCAG 2.0 A and AA. */
const WCAG_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];
const VIEWPORTS = [
  { name: 'desktop', width: 1280, height: 900 },
  // 320 CSS pixels wide is the width WCAG 1.4.10 (Reflow) is judged at.
  { name: 'narrow', width: 320, height: 800 },
];

interface AxeNode { target: string[]; html: string; failureSummary?: string }
interface AxeFinding { id: string; impact: string | null; help: string; helpUrl: string; tags: string[]; nodes: AxeNode[] }
interface AxeResults { violations: AxeFinding[]; incomplete: AxeFinding[]; passes: AxeFinding[]; testEngine: { version: string } }

const axeSource = await readFile(createRequire(import.meta.url).resolve('axe-core/axe.min.js'), 'utf8');
const profile = await mkdtemp(path.join(tmpdir(), 'dlth-a11y-'));
const browser = await puppeteer.launch({ executablePath: values.chrome, headless: true, userDataDir: profile });

const report: { page: string; address: string; viewport: string; scrollsSideways: boolean; wcag: AxeResults; bestPractice: AxeFinding[] }[] = [];
let axeVersion = '';
let browserVersion = '';
try {
  browserVersion = await browser.version();
  const page = await browser.newPage();
  // The screen's own policy allows no script at all, which is right for it and would keep axe out.
  await page.setBypassCSP(true);

  const local = (address: string) => ['127.0.0.1', 'localhost', '[::1]'].includes(new URL(address).hostname);

  /** Checks the page the browser is on, at each width. */
  const scan = async (name: string) => {
    // The address a sign-in comes back on carries a code and a state. They are spent, and still not for a results file.
    const at = new URL(page.url());
    for (const secret of ['code', 'state']) if (at.searchParams.has(secret)) at.searchParams.set(secret, 'removed');
    const address = at.href;
    for (const viewport of VIEWPORTS) {
      await page.setViewport({ width: viewport.width, height: viewport.height });
      await page.evaluate(axeSource);
      const run = (tags: string[]) =>
        page.evaluate(`axe.run(document, ${JSON.stringify({ runOnly: { type: 'tag', values: tags } })})`) as Promise<AxeResults>;
      const wcag = await run(WCAG_TAGS);
      const bestPractice = (await run(['best-practice'])).violations;
      const scrollsSideways = (await page.evaluate('document.documentElement.scrollWidth > document.documentElement.clientWidth')) as boolean;
      axeVersion = wcag.testEngine.version;
      report.push({ page: name, address, viewport: viewport.name, scrollsSideways, wcag, bestPractice });
    }
  };
  const visit = async (name: string, pathname: string) => {
    await page.goto(new URL(pathname, base).href, { waitUntil: 'load' });
    await scan(name);
  };
  const click = (selector: string) => Promise.all([page.waitForNavigation({ waitUntil: 'load' }), page.click(selector)]);
  /** Follows the screen's own sign-in link and chooses a person at the stand-in provider. Ends on whatever the screen answers. */
  const signInAs = async (person: string) => {
    await page.goto(new URL('/sign-in', base).href, { waitUntil: 'load' });
    await click('a[href="/sign-in/start"]');
    if (!local(page.url())) throw new Error(`Sign-in led to ${new URL(page.url()).origin}. The scan only signs in through a stand-in provider on this machine.`);
    const choice = `a[href^="/authorize/choose"][href$="person=${person}"]`;
    if (!(await page.$(choice))) throw new Error(`The provider's list has no person ${person}.`);
    await click(choice);
    if (new URL(page.url()).origin !== base.origin) throw new Error(`The provider sent the browser to ${page.url()}, not back to the screen.`);
  };

  // What someone sees before signing in.
  await visit('Sign in', '/sign-in');
  await visit('Sign in, after a session ended unused', '/sign-in?notice=idle');
  if (values.stranger !== undefined) {
    await signInAs(values.stranger);
    await scan('Turned away (no access)');
  }

  await signInAs(values.person);
  // The front door is the review queue, or the placements for a person who is not a reviewer.
  const landed = new URL(page.url()).pathname;
  if (landed !== '/' && landed !== '/placements') throw new Error(`Person ${values.person} was not let in. Give them access first (npm run auth:grant).`);
  const reviewer = landed === '/';
  const caseworker = (await page.$('nav a[href="/placements"]')) !== null;

  // The two lists, the first record and unit they link to, and a refusal page.
  // Page code is passed as text: this project is compiled without the browser's types.
  const firstLink = (prefix: string) =>
    page.evaluate(`document.querySelector(${JSON.stringify(`a[href^="${prefix}"]`)})?.getAttribute('href') ?? null`) as Promise<string | null>;
  const linkIn = (table: string, prefix: string) =>
    page.evaluate(`document.querySelector(${JSON.stringify(`table[aria-labelledby="${table}"] a[href^="${prefix}"]`)})?.getAttribute('href') ?? null`) as Promise<string | null>;
  if (reviewer) {
    const recordLink = await firstLink('/records/');
    const unitLink = await firstLink('/units/');
    const pausedLink = await linkIn('paused', '/units/');
    await scan('Waiting for review');
    await visit('Decisions made', '/decisions');
    if (recordLink) await visit('A rejected record', recordLink);
    if (unitLink) await visit('A unit', unitLink);
    if (pausedLink) await visit('A paused unit', pausedLink);
    if (values.unit) await visit('A unit several sources carry', `/units/${values.unit}`);
    if (values.record) await visit('A rejected record that may be a unit already held', `/records/${values.record}`);
    await visit('A refusal (page not found)', '/records/00000000-0000-4000-8000-000000000000');
    if (!recordLink || !unitLink) console.error('Warning: the queue is missing a record or a unit, so that page was not scanned.');
    if (!pausedLink) console.error('Warning: no unit is paused, so the restore form was not scanned.');
  } else {
    console.error(`Warning: person ${values.person} is not a reviewer, so the review pages were not scanned.`);
    await visit('Turned away (not a reviewer)', '/decisions');
  }

  if (caseworker) {
    await visit('Placements', '/placements');
    const householdLink = await firstLink('/households/');
    const holdLink = await linkIn('holds', '/placements/');
    const leaseLink = await linkIn('leases', '/placements/');
    if (householdLink) await visit('A household', householdLink);
    if (holdLink) await visit('A held unit', holdLink);
    if (leaseLink) await visit('A leased unit', leaseLink);
    for (const [i, id] of (values.placement ?? []).entries()) await visit(`A placement named for the scan (${i + 1})`, `/placements/${id}`);
    await visit('A refusal (placement not found)', '/placements/00000000-0000-4000-8000-000000000000');
    await visit('Register a household', '/households/new');
    // Sent empty, so it is refused and registers nothing: the page with every field marked.
    await click('form[action="/households/new"] button[type="submit"]');
    await scan('Register a household, refused');
    if (!householdLink) console.error('Warning: no household is on the placements page, so a household page was not scanned.');
    if (!holdLink) console.error('Warning: no unit is held, so the forms for a hold were not scanned.');
    if (!leaseLink) console.error('Warning: no unit is leased, so the form that ends a lease was not scanned.');
  } else {
    console.error(`Warning: person ${values.person} is not a caseworker, so the placement pages were not scanned.`);
    await visit('Turned away (not a caseworker)', '/placements');
  }

  // Sign out, so the scan leaves no session open, and check where that lands.
  await page.goto(new URL(reviewer ? '/' : '/placements', base).href, { waitUntil: 'load' });
  await click('form.signout button');
  if (new URL(page.url()).origin !== base.origin) throw new Error(`Signing out ended at ${page.url()}, not back at the screen.`);
  await scan('Signed out');
} finally {
  await browser.close();
  await rm(profile, { recursive: true, force: true });
}

const describe = (f: AxeFinding) => `${f.id} (${f.impact ?? 'no impact given'}): ${f.help}\n${f.nodes.map((n) => `        ${n.target.join(' ')}  ${n.html.slice(0, 140)}`).join('\n')}`;
let failures = 0;
console.log(`axe-core ${axeVersion}, ${browserVersion}`);
for (const r of report) {
  const { violations, incomplete, passes } = r.wcag;
  failures += violations.length;
  console.log(`\n${r.page} [${r.viewport}] ${r.address}`);
  console.log(`  WCAG A and AA rules: ${passes.length} passed, ${violations.length} failed, ${incomplete.length} could not be decided by the tool`);
  for (const v of violations) console.log(`    FAILED ${describe(v)}`);
  for (const i of incomplete) console.log(`    NEEDS A PERSON ${describe(i)}`);
  for (const b of r.bestPractice) console.log(`    advice (not a WCAG failure) ${describe(b)}`);
  if (r.scrollsSideways) console.log(`    The page scrolls sideways at ${r.viewport} width.`);
}
if (values.out) {
  const slim = report.map((r) => ({
    page: r.page, address: r.address, viewport: r.viewport, scrollsSideways: r.scrollsSideways,
    passed: r.wcag.passes.map((p) => p.id), failed: r.wcag.violations, undecided: r.wcag.incomplete, advice: r.bestPractice,
  }));
  await writeFile(path.resolve(values.out), `${JSON.stringify({ ranAt: new Date().toISOString(), axeVersion, browserVersion, wcagTags: WCAG_TAGS, pages: slim }, null, 1)}\n`);
}
process.exitCode = failures > 0 ? 1 : 0;
