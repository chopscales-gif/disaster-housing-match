import { createHash, randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type pg from 'pg';
import { startAdminScreen, type AdminScreen } from '../admin/screen/server.js';
import { readCookie } from '../auth/cookies.js';
import { setSiteNotice } from '../auth/notice.js';
import { SECURITY_HEADERS, screenOrigin, screenPolicy, serveAsset } from '../auth/web.js';
import { DEFAULT_POLICY } from '../domain/policy.js';
import type { Geocoder, PlaceLookup } from '../intake/geocoding/geocoder.js';
import { startOwnerScreen, type OwnerScreen } from '../owner/screen/server.js';
import { html, type Safe } from '../review/screen/html.js';
import { shell } from '../ui/shell.js';
import { startReviewScreen, type ReviewScreen } from '../review/screen/server.js';
import { STYLESHEET } from '../review/screen/style.js';
import { DEMO_ISSUER, demoIdentityProvider, type DemoPerson } from './identity.js';
import { DEMO_PEOPLE, seedDisaster } from './seed.js';

/**
 * The hosted demo: the staff, owner and administrator screens for strangers
 * to try, on one address, each visitor in a copy of the made-up disaster of
 * their own (src/demo/seed.ts).
 *
 *   /                          what this is, and a button to start a copy
 *   /d/<copy>/                 the copy's three screens and whom to sign in as
 *   /d/<copy>/staff/...        the staff screen        (src/review/screen)
 *   /d/<copy>/owner/...        the owner screen        (src/owner/screen)
 *   /d/<copy>/admin/...        the administrator screen (src/admin/screen)
 *   /sign-in-as                the demo's no-password sign-in (src/demo/identity.ts)
 *   /cron/reset                clears every copy; called once a day by the host's scheduler
 *
 * DEMO ONLY: anyone may sign in as anyone. The screens run as anywhere else,
 * on logins row-level security holds back, each copy walled off from the rest
 * by the same per-disaster rules as real disasters. Nothing here keeps state in
 * memory that a request depends on, so it can be served by many processes.
 */

export interface DemoAppOptions {
  /** The database owner: makes each copy (a disaster and its story) and nothing else. */
  owner: pg.Pool;
  /** A login that is a member of dlth_service: the staff and owner screens. */
  service: pg.Pool;
  /** A login that is a member of dlth_admin_service: the administrator screen. */
  adminService: pg.Pool;
  /** The address the demo is reached at: https, or http on this machine. */
  publicUrl: string;
  /** Street data, so typed addresses are placed on the map. Without it places are given as coordinates. */
  geocoder?: Geocoder & PlaceLookup;
  /** Copies that may be started in a day, so the free database is not filled. Default 400. */
  maxCopiesPerDay?: number;
  /** Copies one visitor may start: in ten minutes, and in a day. Default 5 and 30. */
  perVisitor?: { tenMinutes: number; day: number };
  /** The secret the host's scheduler sends to /cron/reset. Without it the route is closed. */
  cronSecret?: string;
  /** Clears every copy: the database made again, empty and migrated. */
  resetDatabase?: () => Promise<void>;
  /** The public code and the walkthrough, linked from the front page. */
  codeUrl?: string;
  onError?: (error: unknown) => void;
}

export interface DemoApp {
  handle(req: IncomingMessage, res: ServerResponse): void;
  close(): Promise<void>;
}

/** The fictional program the demo is dressed as. Not FEMA: modelled on its Direct Lease program, and saying so everywhere. */
export const PROGRAM = 'Wasatch Emergency Housing';
export const DEMO_NOTICE = `Demonstration by Hayden Huelskamp. ${PROGRAM} is fictional and not affiliated with FEMA; every person, home and household is made up.`;

/** The seats a visitor switches between: one click signs them in as that person on that screen. */
const SEATS = [
  { key: 'caseworker', label: 'Caseworker', kind: 'staff', subject: 'showcase-caseworker' },
  { key: 'reviewer', label: 'Reviewer', kind: 'staff', subject: 'showcase-reviewer' },
  { key: 'owner', label: 'Owner', kind: 'owner', subject: 'showcase-owner-1' },
  { key: 'manager', label: 'Property manager', kind: 'owner', subject: 'showcase-manager' },
  { key: 'administrator', label: 'Administrator', kind: 'admin', subject: 'showcase-admin' },
] as const;
/** The seat being taken, carried from the seat's link to the sign-in it starts (a minute at most). */
const SEAT_COOKIE = 'dhm_seat';
const COPY = /^[a-z0-9]{10}$/;
const KINDS = ['staff', 'owner', 'admin'] as const;
type Kind = (typeof KINDS)[number];
const COPY_COOKIE = 'dhm_copy';
/** The path, under any screen of a copy, that leads back to the copy's own page. */
const BACK_TO_COPY = '~copy';
/** Screens kept ready per process. Past this the least recently used is dropped; it is made again on its next request. */
const SCREENS_KEPT = 300;

const person = (subject: string): DemoPerson => DEMO_PEOPLE.find((p) => p.subject === subject)!;
/** Whom each screen offers to sign in as. A stranger is on every list, to show what is refused. */
const PEOPLE_FOR: Readonly<Record<Kind, readonly DemoPerson[]>> = {
  staff: [person('showcase-caseworker'), person('showcase-reviewer'), person('showcase-stranger')],
  owner: [person('showcase-owner-1'), person('showcase-owner-2'), person('showcase-manager')],
  admin: [person('showcase-admin'), person('showcase-stranger')],
};

/**
 * Who started a copy, for counting only: a short hash of the address the
 * request came from (the first one Vercel's proxy names, or the connection's
 * own on this machine). The address itself is never stored.
 */
function visitorOf(req: IncomingMessage): string {
  const forwarded = req.headers['x-forwarded-for'];
  const first = (Array.isArray(forwarded) ? forwarded[0] : forwarded)?.split(',')[0]?.trim();
  return createHash('sha256').update(`disaster-housing-match demo visitor: ${first || req.socket.remoteAddress || 'unknown'}`).digest('hex').slice(0, 16);
}

export async function createDemoApp(options: DemoAppOptions): Promise<DemoApp> {
  const origin = screenOrigin(options.publicUrl, 0);
  const secure = origin.protocol === 'https:';
  const onError = options.onError ?? ((error: unknown) => console.error(error));
  const maxPerDay = options.maxCopiesPerDay ?? 400;
  // The link is a path on each screen; the screen moves it under its own path, and the request comes back here (handle).
  setSiteNotice({
    text: DEMO_NOTICE, brand: PROGRAM,
    link: { href: `/${BACK_TO_COPY}`, label: 'Your copy' },
    seats: SEATS.map((seat) => ({ label: seat.label, person: person(seat.subject).name, subject: seat.subject, href: `/~seat/${seat.key}` })),
    footer: [
      `${PROGRAM} is a fictional program, modelled on FEMA's Direct Lease temporary housing and not affiliated with FEMA or any government. Every person, home, address and household is made up, and nothing you do here reaches anyone.`,
      'Photographs of homes are stock images under the Unsplash Licence. No home in this demo is the one pictured.',
    ],
  });
  const screens = new Map<string, Promise<ReviewScreen | OwnerScreen | AdminScreen>>();

  const headers = { ...SECURITY_HEADERS, 'Content-Security-Policy': screenPolicy(null), 'X-Robots-Tag': 'noindex, nofollow' };
  const send = (res: ServerResponse, status: number, body: string, type = 'text/html; charset=utf-8') => {
    res.writeHead(status, { ...headers, 'Content-Type': type, 'Content-Length': Buffer.byteLength(body) });
    res.end(body);
  };
  const redirect = (res: ServerResponse, to: string, extra: Record<string, string> = {}) => {
    res.writeHead(303, { ...headers, Location: to, 'Content-Length': 0, ...extra });
    res.end();
  };
  const copyCookie = (id: string) => [`${COPY_COOKIE}=${id}`, 'Path=/', 'HttpOnly', 'SameSite=Lax', 'Max-Age=86400', ...(secure ? ['Secure'] : [])].join('; ');

  /** The copy's disaster and owner source, or null when there is none (never made, or cleared overnight). */
  async function findCopy(id: string): Promise<{ disasterId: string; ownerSourceId: string } | null> {
    const found = await options.owner.query<{ disaster_id: string; source_id: string }>(
      `SELECT d.id AS disaster_id, s.id AS source_id FROM disasters d JOIN data_sources s ON s.name = 'Owner entry, ' || d.declaration_number
        WHERE d.declaration_number = $1`, [declaration(id)]);
    const row = found.rows[0];
    return row ? { disasterId: row.disaster_id, ownerSourceId: row.source_id } : null;
  }
  const declaration = (id: string) => `DEMO-${id}`;

  function screenFor(id: string, kind: Kind, copy: { disasterId: string; ownerSourceId: string }) {
    const key = `${id}/${kind}`;
    const ready = screens.get(key);
    if (ready) {
      screens.delete(key);
      screens.set(key, ready);
      return ready;
    }
    const common = {
      disasterId: copy.disasterId, port: null, publicUrl: origin.origin, basePath: `/d/${id}/${kind}`, trackSignInsInMemory: false, onError,
      identityProvider: demoIdentityProvider(PEOPLE_FOR[kind], `${origin.origin}/sign-in-as`),
    };
    const street = options.geocoder ? { geocoder: options.geocoder, places: options.geocoder } : {};
    const made: Promise<ReviewScreen | OwnerScreen | AdminScreen> =
      kind === 'staff' ? startReviewScreen({ ...common, pool: options.service, holdExpiryEverySeconds: 0, ...street })
      : kind === 'owner' ? startOwnerScreen({ ...common, pool: options.service, sourceId: copy.ownerSourceId, vacancyMaxAgeHours: DEFAULT_POLICY.vacancyMaxAgeHours, ...street })
      : startAdminScreen({ ...common, pool: options.adminService });
    made.catch(() => screens.delete(key));
    screens.set(key, made);
    while (screens.size > SCREENS_KEPT) {
      const oldest = screens.keys().next().value!;
      void screens.get(oldest)!.then((s) => s.close()).catch(() => undefined);
      screens.delete(oldest);
    }
    return made;
  }

  async function startCopy(req: IncomingMessage, res: ServerResponse): Promise<void> {
    // Only from the demo's own page: a form on another site must not spend copies from its visitors' browsers.
    const site = req.headers['sec-fetch-site'];
    if ((req.headers.origin !== undefined && req.headers.origin !== origin.origin) || (site !== undefined && site !== 'same-origin' && site !== 'none')) {
      return send(res, 403, page('Not started', html`<p>A copy can only be started from <a href="/">the demo's front page</a>.</p>`));
    }
    const visitor = visitorOf(req);
    const recent = await options.owner.query<{ ten: number; day: number }>(
      `SELECT count(*) FILTER (WHERE at > now() - interval '10 minutes')::int AS ten, count(*)::int AS day
         FROM demo_copy_starts WHERE visitor = $1 AND at > now() - interval '1 day'`, [visitor]);
    const limits = options.perVisitor ?? { tenMinutes: 5, day: 30 };
    if ((recent.rows[0]?.ten ?? 0) >= limits.tenMinutes || (recent.rows[0]?.day ?? 0) >= limits.day) {
      return send(res, 429, page('Slow down a little', html`<p>You have started several copies in a short time. Please use one you already have, or wait a few minutes. <a href="/">Back to the start</a>.</p>`));
    }
    await options.owner.query('INSERT INTO demo_copy_starts (visitor) VALUES ($1)', [visitor]);
    const today = await options.owner.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM disasters WHERE declaration_number LIKE 'DEMO-%' AND created_at > now() - interval '1 day'`);
    if ((today.rows[0]?.n ?? 0) >= maxPerDay) {
      return send(res, 503, page('The demo is busy', html`<p>More copies of the demo have been started today than it allows. Copies are cleared every night; please come back tomorrow.</p>`));
    }
    const id = randomBytes(8).toString('base64url').toLowerCase().replace(/[^a-z0-9]/g, '').padEnd(10, '0').slice(0, 10);
    await seedDisaster(options.owner, {
      declarationNumber: declaration(id), name: 'Demo: a made-up flood in Salt Lake City (not a real disaster)', issuer: DEMO_ISSUER,
    });
    return redirect(res, `/d/${id}/`, { 'Set-Cookie': copyCookie(id) });
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', origin);
    const path = url.pathname;
    const get = req.method === 'GET' || req.method === 'HEAD';
    // Every answer, the screens' too, keeps search engines out.
    res.setHeader('X-Robots-Tag', 'noindex, nofollow');
    // On Vercel the host serves these before anything is asked; on this machine they are answered here.
    if (get && (await serveAsset(path, res, headers))) return;
    if (get && path === '/robots.txt') return send(res, 200, 'User-agent: *\nDisallow: /\n', 'text/plain; charset=utf-8');
    if (get && path === '/style.css') return send(res, 200, STYLESHEET, 'text/css; charset=utf-8');
    if (get && path === '/') {
      const earlier = readCookie(req.headers.cookie, COPY_COOKIE);
      // Offered only while it still exists: copies are cleared every night.
      return send(res, 200, frontPage(earlier && COPY.test(earlier) && (await findCopy(earlier)) ? earlier : null));
    }
    if (req.method === 'POST' && path === '/start') return startCopy(req, res);
    // A bookmarked or shared start address goes to the front page, where the button is.
    if (get && path === '/start') return redirect(res, '/');
    if (get && path === '/sign-in-as') return chooser(req, res, url);
    if (path === '/cron/reset') {
      const secret = options.cronSecret;
      if (!secret || !options.resetDatabase || req.headers.authorization !== `Bearer ${secret}`) return send(res, 401, 'Not allowed.\n', 'text/plain; charset=utf-8');
      await options.resetDatabase();
      for (const ready of screens.values()) void ready.then((s) => s.close()).catch(() => undefined);
      screens.clear();
      return send(res, 200, 'Every copy was cleared.\n', 'text/plain; charset=utf-8');
    }
    const parts = path.split('/');
    // /d/<copy>/... : parts are '', 'd', copy, kind?, ...
    if (parts[1] !== 'd' || !COPY.test(parts[2] ?? '')) return send(res, 404, page('Not found', html`<p>There is nothing at this address. <a href="/">Start a copy of the demo</a>.</p>`));
    const id = parts[2]!;
    if (parts.length === 3) return redirect(res, `/d/${id}/`);
    const copy = await findCopy(id);
    if (!copy) {
      return send(res, 410, page('No copy here', html`<p>There is no copy of the demo at this address. Copies are cleared every night, so it may have been one of those. <a href="/">Start a new copy</a>: it takes a few seconds.</p>`));
    }
    const kind = parts[3] ?? '';
    if (kind === '') return send(res, 200, copyPage(id));
    if (kind === 'seat') return takeSeat(res, id, parts[4] ?? '');
    if (!(KINDS as readonly string[]).includes(kind)) return send(res, 404, page('Not found', html`<p>There is nothing at this address. <a href="/d/${id}/">Back to your copy</a>.</p>`));
    if (parts[4] === BACK_TO_COPY) return redirect(res, `/d/${id}/`);
    if (parts[4] === '~seat') return takeSeat(res, id, parts[5] ?? '');
    const screen = await screenFor(id, kind as Kind, copy);
    screen.handle(req, res);
  }

  /** Sits the visitor in a seat: starts the sign-in on that seat's screen, and the chooser picks its person straight away. */
  function takeSeat(res: ServerResponse, id: string, key: string): void {
    const seat = SEATS.find((s) => s.key === key);
    if (!seat) return send(res, 404, page('Not found', html`<p>There is no such seat. <a href="/d/${id}/">Back to your copy</a>.</p>`));
    const cookie = [`${SEAT_COOKIE}=${seat.subject}`, 'Path=/', 'HttpOnly', 'SameSite=Lax', 'Max-Age=60', ...(secure ? ['Secure'] : [])].join('; ');
    return redirect(res, `/d/${id}/${seat.kind}/sign-in/start`, { 'Set-Cookie': cookie });
  }

  /** The no-password sign-in: the people this screen offers, each a link back to the screen with the sign-in's state. */
  function chooser(req: IncomingMessage, res: ServerResponse, url: URL): void {
    const back = url.searchParams.get('return') ?? '';
    const state = url.searchParams.get('state') ?? '';
    let target: URL;
    try {
      target = new URL(back);
    } catch {
      return send(res, 400, page('Sign-in not started', html`<p>Start from one of the screens of <a href="/">your copy</a>.</p>`));
    }
    const match = /^\/d\/([a-z0-9]{10})\/(staff|owner|admin)\/sign-in\/callback$/.exec(target.pathname);
    // Only ever back to a screen of this demo: never to an address someone else chose.
    if (target.origin !== origin.origin || !match || target.search || !/^[A-Za-z0-9_-]{22,200}$/.test(state)) {
      return send(res, 400, page('Sign-in not started', html`<p>Start from one of the screens of <a href="/">your copy</a>.</p>`));
    }
    const kind = match[2] as Kind;
    const link = (p: DemoPerson) => {
      const to = new URL(target);
      to.searchParams.set('state', state);
      to.searchParams.set('person', p.subject);
      return to.pathname + to.search;
    };
    // Arriving from a seat: that seat's person, with no page to choose on. The seat is spent.
    const seated = PEOPLE_FOR[kind].find((p) => p.subject === readCookie(req.headers.cookie, SEAT_COOKIE));
    if (seated) return redirect(res, link(seated), { 'Set-Cookie': `${SEAT_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure ? '; Secure' : ''}` });
    return send(res, 200, page('Choose who you are', html`
<p>This demo asks for no password. Choose a made-up person to sign in as; you can sign out and choose another at any time.</p>
<ul class="people">${PEOPLE_FOR[kind].map((p) => html`<li><a class="action" href="${link(p)}">${p.name}</a> <span class="hint">${p.role}</span></li>`)}</ul>
<p><a href="/d/${match[1]!}/">Back to your copy</a></p>`));
  }

  function frontPage(existing: string | null): string {
    return page('Live demo', html`
<section class="hero">
<div>
<h1>Find a home for every family the flood displaced</h1>
<p class="lede">${PROGRAM} is a working system for temporary housing after a disaster. Owners offer homes, every offer is checked against the map and the rent limits, and caseworkers are proposed the right home for each household, with a person making every decision.</p>
<p>Start your own copy of a made-up flood in Salt Lake City: eleven homes on offer, six displaced families and a match already run. Take any seat, change anything; nobody else sees your copy, and every copy is cleared overnight.</p>
<form method="post" action="/start"><button class="primary" type="submit">Start your own copy</button></form>
${existing ? html`<p class="hint"><a href="/d/${existing}/">Go back to the copy you started</a></p>` : ''}
</div>
<img src="/assets/photos/gallery-01.jpg" alt="A furnished living room in a rental home">
</section>
<h2>What you can do in it</h2>
<ol class="steps">
<li>As a caseworker, open one of your families, look through the photos of the home proposed for it, and hold it.</li>
<li>Watch for new homes for a family, and see one turn up on your Alerts tab when an owner offers it.</li>
<li>Register a household of your own, and watch a slip such as a missing minus sign get caught before anyone is matched to a home in the wrong country.</li>
<li>As a reviewer, decide whether two spellings of one address are the same home; as an owner, offer a home and pick its photos.</li>
</ol>
${options.codeUrl ? html`<p class="hint">Modelled on FEMA's Direct Lease program and not affiliated with FEMA. <a href="${options.codeUrl}">The code</a> and <a href="${options.codeUrl}/blob/main/docs/walkthrough/README.md">a walkthrough</a> are public.</p>` : ''}`, true);
  }

  function copyPage(id: string): string {
    const seat = (key: string, title: string, who: string, what: string) => html`<li><a href="/d/${id}/seat/${key}"><b>${title}</b><span>${what}</span><span class="as">As ${who}</span></a></li>`;
    return page('Your copy of the flood', html`
<p class="lede">Choose a seat to work in. Each opens the screen that person uses, signed in as them; switch seats at any time from the bar at the top.</p>
<ul class="screens">
${seat('caseworker', 'Caseworker', 'Casey Caseworker', 'Work your families one at a time: look at the homes that fit, hold one, and be told when a new one comes up.')}
${seat('reviewer', 'Reviewer', 'Riley Reviewer', 'Decide what intake could not: a home offered twice, an address the map cannot place.')}
${seat('owner', 'Owner', 'Olivia Owner', 'See your homes, offer another with its photos, change one or withdraw it.')}
${seat('manager', 'Property manager', 'Pat Property Manager', 'Many homes at once: send a spreadsheet of units.')}
${seat('administrator', 'Administrator', 'Avery Administrator', 'Give and take away the reviewer and caseworker roles.')}
</ul>
<h2>Try this first</h2>
<ol class="steps">
<li>As the caseworker, open SYN-2026-000102 under My families, a wheelchair user. Look at the home proposed for them, and what must be checked before anyone moves in.</li>
<li>Open the Alerts tab: a home came up for SYN-2026-000103, a family of six, after Casey started watching for them. Run the match and see where it goes.</li>
<li>Register a household of your own. Leave the minus sign off a longitude and see it caught before anyone is matched to a home 900 km away.</li>
<li>As the reviewer, decide whether 1021 Specimen Ave and 1021 E Specimen Ave are the same home.</li>
</ol>
<form method="post" action="/start"><button type="submit">Start a fresh copy</button></form>`);
  }

  return {
    handle(req, res) {
      handle(req, res).catch((error: unknown) => {
        onError(error);
        if (res.headersSent) return res.destroy();
        send(res, 500, page('Something went wrong', html`<p>Nothing was changed. <a href="/">Back to the start</a>.</p>`));
      });
    },
    async close() {
      for (const ready of screens.values()) await ready.then((s) => s.close()).catch(() => undefined);
      screens.clear();
    },
  };
}

function page(title: string, body: Safe, noHeading = false): string {
  return shell({ title, screen: 'Live demo', body, noSeats: true, noHeading });
}
