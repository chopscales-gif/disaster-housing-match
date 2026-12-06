import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type pg from 'pg';
import { z } from 'zod';
import { clearCookie, cookieNames, decodeAttempt, encodeAttempt, readCookie, setCookie } from '../../auth/cookies.js';
import { SignInFailed, type Identity, type IdentityProvider } from '../../auth/identity-provider.js';
import { checkBasePath, screenPolicy, serveAsset, FormTooLarge, formRefusal, locationUnderBase, LOOPBACK, pathWithoutBase, readForm, screenOrigin, SECURITY_HEADERS, signInTracker, underBase } from '../../auth/web.js';
import { assertSessionPolicy, DEFAULT_SESSION_POLICY, SIGN_IN_ATTEMPT_MINUTES, type SessionPolicy } from '../../auth/policy.js';
import { actorFor, endSession, findGrantedAccount, formTokenFor, startSession, useSession, type SessionCheck, type StaffRole } from '../../auth/sessions.js';
import { assertValidPolicy, DEFAULT_POLICY, type MatchingPolicy } from '../../domain/policy.js';
import type { Geocoder, PlaceLookup } from '../../intake/geocoding/geocoder.js';
import { expireHolds } from '../../placement/placements.js';
import { checkWatches, unseenAlertCount, WATCH_ACTOR } from '../../placement/watch.js';
import { assertValidPlacementPolicy, DEFAULT_PLACEMENT_POLICY, type PlacementPolicy } from '../../placement/policy.js';
import { isPlacementArea, isPlacementPost, placementGet, placementPost, type Answer, type PlacementEnv } from '../../placement/screen/routes.js';
import { audit, withDisaster, type DisasterSession, type MatchTools } from '../../registry/repository.js';
import {
  applyLateRecord, checkPlacement, mergeUnits, vouchForAccount, closeRecord, differentUnitRecord, placeRecord, relistRecord, restoreUnit, retryRecord, ReviewRefused, REVIEW_PROGRAM_FITS, sameUnitRecord, separateRecord, setProgramFit,
  type PlacementInput, type ReviewProgramFit,
} from '../decisions.js';
import { getDisaster, getRecord, getUnit, listOpenRecords, listPausedUnits, listRecentDecisions, listUndeterminedUnits } from '../queue.js';
import {
  decisionsPage, messagePage, noAccessPage, NOTICES, placementPage, publicMessagePage, queuePage, recordPage, SIGN_IN_NOTICES, signInPage, unitPage,
  type FormState, type NoticeKey, type PageContext, type SignInNoticeKey,
} from './pages.js';
import type { Router } from '../../routing/osrm.js';
import type { DistrictLookup } from '../../schools/districts.js';
import { STYLESHEET } from './style.js';

/**
 * The staff screen: a small web server for one disaster. It has two areas,
 * each for one role (src/auth): reviewers decide what enters the inventory,
 * and caseworkers decide which household a unit is held for
 * (src/placement/screen). A person sees and can use only the areas they hold a
 * role for; one person may hold both.
 *
 * While it runs, the screen also ends holds that have run out: on a timer,
 * and before it shows any placement page.
 *
 * Nothing about the disaster is shown, and nothing can be changed, without a
 * session. A session begins when the identity provider says who someone is
 * and that person holds a grant on this disaster (src/auth). It is checked on
 * every request: against both time limits, and against the grant, so access
 * taken away stops at the next click. Every decision is recorded under the
 * signed-in person's name and account.
 *
 * The server listens on the loopback address only. To be reached from anywhere
 * else it must sit behind a proxy that terminates TLS and passes the Host
 * header through unchanged, and be told its public address (publicUrl), which
 * must be https. That arrangement has not been run behind a real proxy; see src/auth/README.md.
 *
 * It also guards against another web page open in the same browser:
 *   - a request must name this server in its Host header (stops a hostile site
 *     that points its own name at 127.0.0.1);
 *   - a form must carry a token only this session's pages contain, and must
 *     not say it comes from another site.
 */

/** Defined in src/auth/web.ts, shared with the owner screen. Still exported from here for the callers that import them from the staff screen. */
export { formRefusal, screenOrigin };

export interface ReviewScreenOptions {
  pool: pg.Pool;
  disasterId: string;
  /** Who vouches for the people signing in. */
  identityProvider: IdentityProvider;
  /** How long a session lasts. Defaults to the limits in src/auth/policy.ts. */
  sessionPolicy?: SessionPolicy;
  /**
   * The address people reach this screen at, when that is not the loopback
   * address it listens on. Must be https, with no path.
   */
  publicUrl?: string;
  /** Used when a record that needs a map location is run again. */
  geocoder?: Geocoder;
  /** The street data a location given by hand is checked against. Without it, and a geocoder, no record can be placed by hand. */
  places?: PlaceLookup;
  /** The rules a match run from the screen uses. Defaults to DEFAULT_POLICY. */
  matchingPolicy?: MatchingPolicy;
  /** Gives drive times, for a matching policy that measures them (src/routing). */
  router?: Router;
  /** Gives school districts, for a matching policy that checks them (src/schools). */
  districts?: DistrictLookup;
  /** How long a hold placed from the screen lasts, and the rest. Defaults to DEFAULT_PLACEMENT_POLICY. */
  placementPolicy?: PlacementPolicy;
  /** How often holds that have run out are ended. Default 60. Zero turns the timer off; placement pages still end them when opened. */
  holdExpiryEverySeconds?: number;
  /**
   * 0 picks a free port. Null opens no port: requests are handed to `handle`
   * by whatever serves them (the hosted demo, src/demo), and publicUrl is required.
   */
  port: number | null;
  /** A path of its own under publicUrl, when the screen shares that address with others. See basePath in src/auth/web.ts. */
  basePath?: string;
  /**
   * Whether sign-ins in progress are kept in this process's memory, so that a
   * return from the provider is accepted once and only for a sign-in started
   * here (src/auth/web.ts, signInTracker). Default true. False only where
   * requests are served by many processes that share no memory, which would
   * otherwise turn returns away at random; the sign-in cookie still ties the
   * return to the browser that started it, and is spent on first use.
   */
  trackSignInsInMemory?: boolean;
  /** Where unexpected failures are reported. Defaults to the console. */
  onError?: (error: unknown) => void;
  /** Tests only: the time the screen believes it is. */
  clock?: () => Date;
}

export interface ReviewScreen {
  url: string;
  /** Answers one request. What the screen's own port does; for a screen started with no port, the only way in. */
  handle(req: IncomingMessage, res: ServerResponse): void;
  close(): Promise<void>;
}

/** How many sign-ins may be in progress at once. Past this the oldest is forgotten and must be started again. */
const MAX_SIGN_INS_IN_PROGRESS = 10_000;
const UUID = z.uuid();

/** After a refusal: the record page's forms as the reviewer left them, with what was typed in the form that was sent. */
function refusedState(action: string, error: string, note: string, place: PlacementInput, sameUnit: string): FormState {
  switch (action) {
    case 'records/place': return { error, place };
    case 'records/relist': return { error, relistNote: note };
    case 'records/same-unit': return { error, sameNote: note, sameUnit };
    case 'records/different-unit': return { error, differentNote: note };
    case 'records/apply-late': return { error, lateNote: note };
    case 'records/vouch': return { error, vouchNote: note };
    default: return { error, note };
  }
}
/** The name recorded against what the screen does before it knows who is asking. */
const SIGN_IN_ACTOR = 'system: sign-in';
/** The name recorded against a hold the screen ended because its time was up. */
const EXPIRY_ACTOR = 'system: hold expiry';
const DEFAULT_HOLD_EXPIRY_SECONDS = 60;

/** The session ended between the request arriving and its work beginning. */
class SessionGone extends Error {}

export async function startReviewScreen(options: ReviewScreenOptions): Promise<ReviewScreen> {
  const { pool, disasterId, identityProvider: provider } = options;
  const onError = options.onError ?? ((error: unknown) => console.error(error));
  const clock = options.clock ?? (() => new Date());
  const policy = options.sessionPolicy ?? DEFAULT_SESSION_POLICY;
  assertSessionPolicy(policy);
  if (options.publicUrl !== undefined) screenOrigin(options.publicUrl, 0);
  if (options.port === null && options.publicUrl === undefined) throw new Error('A screen started with no port needs its public address.');
  const basePath = checkBasePath(options.basePath);
  const cookiePath = basePath || '/';
  const tracking = options.trackSignInsInMemory ?? true;
  const matchingPolicy = options.matchingPolicy ?? DEFAULT_POLICY;
  assertValidPolicy(matchingPolicy);
  if (matchingPolicy.travel === 'drive_time' && !options.router) throw new Error('The matching policy measures drive time, and no routing service was given.');
  if (matchingPolicy.checkSchoolDistricts && !options.districts) throw new Error('The matching policy checks school districts, and no school district boundaries were given.');
  const matchTools: MatchTools = { ...(options.router ? { router: options.router } : {}), ...(options.districts ? { districts: options.districts } : {}) };
  const placementPolicy = options.placementPolicy ?? DEFAULT_PLACEMENT_POLICY;
  assertValidPlacementPolicy(placementPolicy);
  const expiryEvery = options.holdExpiryEverySeconds ?? DEFAULT_HOLD_EXPIRY_SECONDS;
  if (!(Number.isFinite(expiryEvery) && expiryEvery >= 0)) throw new Error('holdExpiryEverySeconds must be zero or more.');
  const expire = async () => {
    await withDisaster(pool, disasterId, EXPIRY_ACTOR, (s) => expireHolds(s, clock()));
    // Then the watches, against the homes as they stand once those holds are over.
    await withDisaster(pool, disasterId, WATCH_ACTOR, (s) => checkWatches(s, matchingPolicy, clock()));
  };
  const disaster = await withDisaster(pool, disasterId, SIGN_IN_ACTOR, getDisaster);
  const tools = options.geocoder && options.places ? { geocoder: options.geocoder, places: options.places } : null;
  const asSystem = <T>(work: (s: DisasterSession) => Promise<T>) => withDisaster(pool, disasterId, SIGN_IN_ACTOR, work);
  // Set once the port is known.
  let origin = new URL(`http://${LOOPBACK}`);
  let cookies = cookieNames(origin, basePath);
  let secure = false;

  // A sign-out form is answered with a redirect to the identity provider, which a browser allows only if the policy names it.
  const csp = screenPolicy(provider.signOutOrigin);
  const headers = () => ({ ...SECURITY_HEADERS, 'Content-Security-Policy': csp, ...(secure ? { 'Strict-Transport-Security': 'max-age=31536000' } : {}) });

  const send = (res: ServerResponse, status: number, page: string, type = 'text/html; charset=utf-8') => {
    const body = type.startsWith('text/html') ? underBase(page, basePath) : page;
    res.writeHead(status, { ...headers(), 'Content-Type': type, 'Content-Length': Buffer.byteLength(body) });
    res.end(body);
  };
  const redirect = (res: ServerResponse, to: string, status = 303) => {
    res.writeHead(status, { ...headers(), Location: locationUnderBase(to, basePath), 'Content-Length': 0 });
    res.end();
  };

  /** The sign-ins this screen has started and not yet seen come back (src/auth/web.ts). */
  const signIns = signInTracker(SIGN_IN_ATTEMPT_MINUTES, MAX_SIGN_INS_IN_PROGRESS);

  /** Records a sign-in that was turned away. Says who the provider named, if it got that far. */
  const refused = (reason: string, who?: Identity) =>
    asSystem((s) => audit(s, 'auth.sign_in_refused', 'staff_sign_in', who?.subject ?? 'unknown', {
      reason, ...(who ? { issuer: who.issuer, subject: who.subject, email: who.email, name: who.name, acr: who.acr } : {}),
    }));

  async function signInCallback(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const now = clock();
    const attempt = decodeAttempt(readCookie(req.headers.cookie, cookies.attempt), now, SIGN_IN_ATTEMPT_MINUTES);
    // Whatever happens next, this attempt is spent.
    res.appendHeader('Set-Cookie', clearCookie(cookies.attempt, { secure, path: cookiePath }));
    if (!attempt || (tracking && !signIns.take(attempt.state, now))) {
      return send(res, 400, publicMessagePage('Sign-in not completed', `The sign-in was not started in this browser, took longer than ${SIGN_IN_ATTEMPT_MINUTES} minutes, or has already been used. Start again.`));
    }
    let identity: Identity;
    try {
      identity = await provider.complete(`${origin.origin}${basePath}/sign-in/callback`, url.searchParams, attempt);
    } catch (error) {
      if (!(error instanceof SignInFailed)) throw error;
      await refused(error.detail);
      return send(res, 403, publicMessagePage('Sign-in not completed', `${error.message} You are not signed in. Start again.`));
    }
    const account = await asSystem((s) => findGrantedAccount(s, identity.issuer, identity.subject));
    if (!account) {
      await refused('no access to this disaster', identity);
      return send(res, 403, noAccessPage(identity));
    }
    const earlier = readCookie(req.headers.cookie, cookies.session);
    // A provider's clock a little ahead of ours must not make the sign-in look as if it has not happened yet.
    const authenticatedAt = identity.authenticatedAt.getTime() > now.getTime() ? now : identity.authenticatedAt;
    // The provider was asked for a sign-in no older than its own limit. If this screen's limit is shorter,
    // a session begun now would end at its first request and the person would go round in a circle.
    if (now.getTime() - authenticatedAt.getTime() > policy.maxHoursSinceSignIn * 3_600_000) {
      await refused('the sign-in at the provider is older than this screen allows', identity);
      return send(res, 403, publicMessagePage('Sign-in not completed', 'You signed in at the identity provider too long ago for this screen. Sign out there, then start again.'));
    }
    const token = await withDisaster(pool, disasterId, actorFor(account), async (s) => {
      // A browser holds one session. Signing in again ends the one it had.
      if (earlier) {
        const held = await useSession(s, earlier, now, policy);
        if (held.ok) await endSession(s, { id: held.session.id, accountId: held.session.account.id }, 'replaced', now);
      }
      return startSession(s, account, authenticatedAt, now);
    });
    res.appendHeader('Set-Cookie', setCookie(cookies.session, token, { secure, path: cookiePath }));
    return redirect(res, '/');
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const get = req.method === 'GET' || req.method === 'HEAD';
    if (req.headers.host !== origin.host) {
      // The one other name a browser on this machine may know the screen by. It is sent to the real one, so cookies have one home.
      if (get && !options.publicUrl && req.headers.host === `localhost:${origin.port}`) return redirect(res, `${origin.origin}${req.url ?? '/'}`, 308);
      return send(res, 421, 'This server only answers to its own address.\n', 'text/plain; charset=utf-8');
    }
    if (!get && req.method !== 'POST') {
      res.setHeader('Allow', 'GET, HEAD, POST');
      return send(res, 405, 'Method not allowed.\n', 'text/plain; charset=utf-8');
    }
    const local = pathWithoutBase(req.url ?? '/', basePath);
    if (local === null) return send(res, 404, 'Not found.\n', 'text/plain; charset=utf-8');
    const url = new URL(local, origin);
    // The shared files (fonts, map, photos), open to anyone like the stylesheet.
    if (get && (await serveAsset(url.pathname, res, headers()))) return;
    const parts = url.pathname.split('/').filter(Boolean);
    const given = url.searchParams.get('notice');

    // Open to anyone: the stylesheet and the pages that sign a person in.
    if (get) {
      if (url.pathname === '/style.css') return send(res, 200, STYLESHEET, 'text/css; charset=utf-8');
      if (url.pathname === '/sign-in') {
        return send(res, 200, signInPage(given !== null && Object.hasOwn(SIGN_IN_NOTICES, given) ? (given as SignInNoticeKey) : undefined));
      }
      if (url.pathname === '/signed-out') return send(res, 200, signInPage('signed-out'));
      if (url.pathname === '/sign-in/start') {
        const now = clock();
        const begun = await provider.begin(`${origin.origin}${basePath}/sign-in/callback`, now);
        if (tracking) signIns.remember(begun.attempt.state, now);
        res.appendHeader('Set-Cookie', setCookie(cookies.attempt, encodeAttempt(begun.attempt), { secure, path: cookiePath, maxAgeSeconds: SIGN_IN_ATTEMPT_MINUTES * 60 }));
        return redirect(res, begun.redirectTo);
      }
      if (url.pathname === '/sign-in/callback') return signInCallback(req, res, url);
    }

    const gone = () => {
      res.appendHeader('Set-Cookie', clearCookie(cookies.session, { secure, path: cookiePath }));
      res.setHeader('Connection', 'close');
      return send(res, 401, publicMessagePage('Not signed in', 'You are not signed in, or your session has ended. Nothing was changed, and what you sent was not saved.'));
    };

    // Everything else needs a session that still stands.
    const token = readCookie(req.headers.cookie, cookies.session);
    const check: SessionCheck = token ? await asSystem((s) => useSession(s, token, clock(), policy)) : { ok: false, reason: 'unknown' };
    if (!check.ok) {
      if (token) res.appendHeader('Set-Cookie', clearCookie(cookies.session, { secure, path: cookiePath }));
      // A browser drops the cookie when its session ends, so a token that comes back afterwards may be a copy.
      // It may also be a second tab, or a request already on its way. Recorded, and left to a person to judge.
      const { already } = check;
      if (already) {
        await asSystem((s) => audit(s, 'auth.ended_session_presented', 'staff_session', already.sessionId, { accountId: already.accountId, endedAs: check.reason, method: req.method ?? '' }));
      }
      if (get) return redirect(res, check.reason === 'idle' || check.reason === 'expired' || check.reason === 'revoked' ? `/sign-in?notice=${check.reason}` : '/sign-in');
      return gone();
    }
    const account = check.session.account;
    const actor = actorFor(account);
    const csrfToken = formTokenFor(token!);
    const ctx: PageContext = { disaster, actor, signedInAs: account.displayName, csrfToken, canPlace: tools !== null, roles: account.roles, accountId: account.id };
    const session = <T>(work: (s: DisasterSession) => Promise<T>) => withDisaster(pool, disasterId, actor, work);
    /**
     * For anything that changes something: the session is checked again inside
     * the transaction that does the work, and its row stays locked until that
     * transaction ends. Access taken away meanwhile either lands first, and
     * the work is not done, or waits until the work is recorded.
     */
    const change = <T>(work: (s: DisasterSession) => Promise<T>) =>
      session(async (s) => {
        if (!(await useSession(s, token!, clock(), policy)).ok) throw new SessionGone();
        return work(s);
      });
    const notFound = () => send(res, 404, messagePage(ctx, 'Not found', 'There is nothing at that address in this disaster.'));
    const done = given !== null && Object.hasOwn(NOTICES, given) ? (given as NoticeKey) : undefined;
    const answer = (result: Answer | null) => (result === null ? notFound() : 'redirect' in result ? redirect(res, result.redirect) : send(res, result.status, result.body));

    // Each area of the screen is for one role. Signing out is for anyone signed in.
    const signingOut = !get && url.pathname === '/sign-out';
    const placementArea = isPlacementArea(parts);
    const needs: StaffRole = placementArea ? 'caseworker' : 'reviewer';
    if (!signingOut && !account.roles.includes(needs)) {
      // The front door sends a person to the area they do have.
      if (get && parts.length === 0) return redirect(res, '/households');
      await session((s) => audit(s, 'auth.not_permitted', 'staff_session', check.session.id, { accountId: account.id, needs, method: req.method ?? '', area: parts[0] ?? '' }));
      // Nothing of a form sent here is read.
      if (!get) res.setHeader('Connection', 'close');
      return send(res, 403, messagePage(ctx, 'Not yours to open', `This part of the screen is for people with the ${needs} role in this disaster, and you have not been given it. Nothing was changed.`));
    }
    const placementEnv: PlacementEnv = {
      ctx, session, change, expire, now: clock, matchingPolicy, placementPolicy, tools: matchTools,
      ...(options.geocoder ? { geocode: (address) => options.geocoder!.geocode(address) } : {}),
    };

    if (get) {
      if (placementArea) return answer(await placementGet(placementEnv, parts, given, url.searchParams.get('for')));
      // The review pages of someone who is also a caseworker still show how many of their alerts are new.
      if (account.roles.includes('caseworker')) ctx.alerts = await session((s) => unseenAlertCount(s, account.id));
      if (parts.length === 0) {
        const [open, undetermined, paused] = await session(async (s) => [await listOpenRecords(s), await listUndeterminedUnits(s), await listPausedUnits(s)] as const);
        return send(res, 200, queuePage(ctx, open, undetermined, paused, done));
      }
      if (parts.length === 1 && parts[0] === 'decisions') {
        return send(res, 200, decisionsPage(ctx, await session((s) => listRecentDecisions(s))));
      }
      if (parts.length === 2 && UUID.safeParse(parts[1]).success) {
        const id = parts[1]!;
        if (parts[0] === 'records') {
          const record = await session((s) => getRecord(s, id));
          return record ? send(res, 200, recordPage(ctx, record, done ? { done } : {})) : notFound();
        }
        if (parts[0] === 'units') {
          const unit = await session((s) => getUnit(s, id));
          return unit ? send(res, 200, unitPage(ctx, unit, done ? { done } : {})) : notFound();
        }
      }
      return notFound();
    }

    const id = parts.length === 3 && UUID.safeParse(parts[1]).success ? parts[1]! : '';
    const action = id ? `${parts[0]}/${parts[2]}` : '';
    if (placementArea ? !isPlacementPost(parts) : !signingOut && action !== 'records/close' && action !== 'records/retry' && action !== 'records/place' && action !== 'records/relist' && action !== 'records/same-unit' && action !== 'records/different-unit' && action !== 'records/apply-late' && action !== 'records/vouch' && action !== 'units/program-fit' && action !== 'units/restore' && action !== 'units/separate' && action !== 'units/merge') return notFound();

    let form: URLSearchParams;
    try {
      form = await readForm(req);
    } catch (error) {
      if (!(error instanceof FormTooLarge)) throw error;
      res.setHeader('Connection', 'close');
      return send(res, 413, messagePage(ctx, 'Too much text', 'What was sent is longer than this screen accepts.'));
    }
    const refusal = formRefusal(
      { origin: req.headers.origin, secFetchSite: req.headers['sec-fetch-site'] as string | undefined, contentType: req.headers['content-type'] },
      form.get('csrf'),
      { origin: origin.origin, token: csrfToken },
    );
    if (refusal) {
      // Never the address itself: in the placement area it can hold a household's ref.
      const path = signingOut ? '/sign-out' : placementArea ? `${parts[0]}/${parts[parts.length - 1]}` : action;
      await session((s) => audit(s, 'auth.form_refused', 'staff_session', check.session.id, { accountId: account.id, reason: refusal, path }));
      return send(res, 403, messagePage(ctx, 'Not accepted', refusal));
    }

    if (placementArea) {
      try {
        return answer(await placementPost(placementEnv, parts, form));
      } catch (error) {
        if (error instanceof SessionGone) return gone();
        throw error;
      }
    }

    if (signingOut) {
      try {
        await change((s) => endSession(s, { id: check.session.id, accountId: account.id }, 'signed_out', clock()));
      } catch (error) {
        // Already ended by something else in the same instant. The person wanted to be signed out, and is.
        if (!(error instanceof SessionGone)) throw error;
      }
      res.appendHeader('Set-Cookie', clearCookie(cookies.session, { secure, path: cookiePath }));
      // Ending the session here does not end it at the identity provider. Where the provider offers a way, the person is sent there too.
      return redirect(res, provider.signOutUrl(`${origin.origin}${basePath}/signed-out`) ?? '/sign-in?notice=signed-out');
    }

    const note = form.get('note') ?? '';
    const fit = form.get('fit') ?? '';
    const place: PlacementInput = { lat: form.get('lat') ?? '', lon: form.get('lon') ?? '', note };
    const intake = { ...(options.geocoder ? { geocoder: options.geocoder } : {}), ...(options.places ? { places: options.places } : {}) };
    const sameUnit = form.get('unit') ?? '';
    const link = form.get('link') ?? '';
    try {
      if (action === 'records/same-unit') {
        if (!UUID.safeParse(sameUnit).success) throw new ReviewRefused('Choose the unit this record is.');
        const result = await change((s) => sameUnitRecord(s, id, sameUnit, note, intake));
        return redirect(res, `/records/${result.rawRecordId}?notice=same`);
      }
      if (action === 'records/different-unit') {
        const shown = form.getAll('units');
        if (shown.length === 0 || shown.some((u) => !UUID.safeParse(u).success)) throw new ReviewRefused('The form did not say which units were shown. Open the record again.');
        const result = await change((s) => differentUnitRecord(s, id, shown, note, intake));
        return redirect(res, `/records/${result.rawRecordId}?notice=different`);
      }
      if (action === 'records/vouch') {
        const result = await change((s) => vouchForAccount(s, id, note, intake));
        return redirect(res, `/records/${result.rawRecordId}?notice=vouched`);
      }
      if (action === 'records/apply-late') {
        const result = await change((s) => applyLateRecord(s, id, note, intake));
        return redirect(res, `/records/${result.rawRecordId}?notice=late`);
      }
      if (action === 'records/place') {
        if (!tools) throw new ReviewRefused('This screen was started without street data, so a location cannot be checked.');
        if (form.get('confirm') !== 'yes') {
          // First step: show what is at the point. Nothing is changed.
          const shown = await session(async (s) => {
            const result = await checkPlacement(s, id, place, tools);
            return { check: result, record: await getRecord(s, id) };
          });
          return shown.record ? send(res, 200, placementPage(ctx, shown.record, shown.check, place)) : notFound();
        }
        const result = await change((s) => placeRecord(s, id, place, tools));
        return redirect(res, `/records/${result.rawRecordId}?notice=placed`);
      }
      if (action === 'records/relist') {
        const result = await change((s) => relistRecord(s, id, note, intake));
        return redirect(res, `/records/${result.rawRecordId}?notice=relisted`);
      }
      if (action === 'records/close') {
        await change((s) => closeRecord(s, id, note));
        return redirect(res, '/?notice=closed');
      }
      if (action === 'records/retry') {
        const result = await change((s) => retryRecord(s, id, intake));
        return redirect(res, `/records/${result.rawRecordId}?notice=retried`);
      }
      if (action === 'units/merge') {
        const into = (form.get('intoId') ?? '').trim() || (form.get('into') ?? '');
        if (!UUID.safeParse(into).success) throw new ReviewRefused('Choose the unit to merge into, or give its id.');
        await change((s) => mergeUnits(s, id, into, note, intake));
        return redirect(res, `/units/${into}?notice=merged`);
      }
      if (action === 'units/restore') {
        await change((s) => restoreUnit(s, id, note));
        return redirect(res, `/units/${id}?notice=restored`);
      }
      if (action === 'units/separate') {
        // The source's id, a colon, and the source's own identifier for the record (see linkValue).
        const source = link.slice(0, 36);
        const ref = link.slice(37);
        if (link[36] !== ':' || !UUID.safeParse(source).success || !ref) throw new ReviewRefused('Choose the record to take off this unit.');
        const done = await change((s) => separateRecord(s, id, source, ref, note, intake));
        const notice = done.saidNotVacantSetAside ? 'separated_not_vacant' : done.confirmationsSetAside + done.requestsSetAside > 0 ? 'separated_vacancy' : 'separated';
        return redirect(res, `/units/${id}?notice=${notice}`);
      }
      if (!(REVIEW_PROGRAM_FITS as readonly string[]).includes(fit)) throw new ReviewRefused('Choose Direct Lease or Rental Assistance referral.');
      await change((s) => setProgramFit(s, id, fit as ReviewProgramFit, note));
      return redirect(res, `/units/${id}?notice=fit`);
    } catch (error) {
      if (error instanceof SessionGone) return gone();
      if (!(error instanceof ReviewRefused)) throw error;
      // Nothing was changed. Show the page again with the reason and what was typed.
      if (parts[0] === 'records') {
        const record = await session((s) => getRecord(s, id));
        return record ? send(res, 409, recordPage(ctx, record, refusedState(action, error.message, note, place, sameUnit))) : notFound();
      }
      const unit = await session((s) => getUnit(s, id));
      return unit ? send(res, 409, unitPage(ctx, unit, action === 'units/restore'
        ? { error: error.message, restoreNote: note }
        : action === 'units/merge'
          ? { error: error.message, mergeNote: note, mergeInto: (form.get('intoId') ?? '').trim() || (form.get('into') ?? '') }
        : action === 'units/separate'
          ? { error: error.message, separateNote: note, separateLink: link }
          : { error: error.message, note, fit })) : notFound();
    }
  }

  const answerOne = (req: IncomingMessage, res: ServerResponse) => {
    handle(req, res).catch((error: unknown) => {
      onError(error);
      if (res.headersSent) return res.destroy();
      send(res, 500, publicMessagePage('Something went wrong', 'Nothing was changed. The failure has been written to the log of the command that started this screen.'));
    });
  };
  const server: Server = createServer(answerOne);
  server.headersTimeout = 10_000;
  server.requestTimeout = 30_000;

  const port = options.port;
  if (port !== null) {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, LOOPBACK, () => {
        server.off('error', reject);
        resolve();
      });
    });
  }
  origin = screenOrigin(options.publicUrl, port === null ? 0 : (server.address() as AddressInfo).port);
  cookies = cookieNames(origin, basePath);
  secure = origin.protocol === 'https:';

  // Holds run out whether or not anyone is looking. One pass at a time: a slow pass is not joined by a second.
  let pass: Promise<void> | null = null;
  const timer = expiryEvery > 0
    ? setInterval(() => {
      if (pass) return;
      pass = expire().catch(onError).finally(() => {
        pass = null;
      });
    }, expiryEvery * 1000)
    : null;
  // The timer alone does not keep the process alive.
  timer?.unref();

  return {
    url: `${origin.origin}${basePath}/`,
    handle: answerOne,
    close: async () => {
      if (timer) clearInterval(timer);
      // A pass already under way finishes before the caller goes on to close the database.
      await pass;
      if (port === null) return;
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        server.closeAllConnections();
      });
    },
  };
}
