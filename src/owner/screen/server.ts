import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type pg from 'pg';
import { clearCookie, cookieNames, decodeAttempt, encodeAttempt, readCookie, setCookie } from '../../auth/cookies.js';
import { SignInFailed, type IdentityProvider } from '../../auth/identity-provider.js';
import { assertSessionPolicy, DEFAULT_SESSION_POLICY, SIGN_IN_ATTEMPT_MINUTES, type SessionPolicy } from '../../auth/policy.js';
import { formTokenFor } from '../../auth/sessions.js';
import { checkBasePath, screenPolicy, serveAsset, FormTooLarge, formRefusal, FormUnreadable, locationUnderBase, LOOPBACK, pathWithoutBase, readForm, readMultipart, screenOrigin, SECURITY_HEADERS, signInTracker, underBase } from '../../auth/web.js';
import type { Geocoder, PlaceLookup } from '../../intake/geocoding/geocoder.js';
import type { IntakeResult } from '../../intake/pipeline.js';
import { audit, withDisaster, type DisasterSession } from '../../registry/repository.js';
import { getDisaster } from '../../review/queue.js';
import { STYLESHEET } from '../../review/screen/style.js';
import { AnswerRefused, answerByLink, findAnswerLink } from '../../messaging/deliver.js';
import { EMPTY_FORM, readOwnerForm } from '../form.js';
import { endOwnerSession, ownerAccountFor, ownerActor, startOwnerSession, useOwnerSession, type OwnerSessionCheck } from '../sessions.js';
import { readSheet, templateCsv } from '../spreadsheet.js';
import { changeUnit, confirmAvailable, getOwnerUnit, listOwnerUnits, offerUnit, OwnerRefused, sendSheet, unitLimit, withdrawUnit, type OwnerScreenContext } from '../units.js';
import {
  answerClosedPage, answerDonePage, answerPage, uploadPage, uploadResultPage, OWNER_NOTICES, OWNER_SIGN_IN_NOTICES, OWNER_STYLES, ownerFormPage, ownerHomePage, ownerMessage, ownerPublicMessage, ownerSignInPage, ownerUnitPage,
  type OwnerNoticeKey, type OwnerPageContext, type OwnerSignInNoticeKey,
} from './pages.js';

/**
 * The owner screen: where an owner or manager offers a unit for one disaster,
 * changes it, confirms it is still available, or withdraws it.
 *
 * Anyone the identity provider vouches for may sign in and offer units: no
 * one has to give them access first. What they can change is limited to what
 * they entered, by intake's account rule (src/intake/README.md) and by the
 * queries here, which only ever look at their own records.
 *
 * Built like the staff screen (src/review/screen/server.ts): it listens on the
 * loopback address only, answers only to its own address, checks the session
 * on every request and again inside the transaction of anything that changes
 * something, and takes a form only from its own pages. It shares the staff
 * screen's stylesheet and guards, not its sessions: an owner's session is a
 * row in owner_sessions and opens nothing on the staff screen.
 */

export interface OwnerScreenOptions {
  pool: pg.Pool;
  disasterId: string;
  /** The owner-entry source that records from this screen are stored under. */
  sourceId: string;
  identityProvider: IdentityProvider;
  sessionPolicy?: SessionPolicy;
  /** The https address people reach this screen at, when that is not the loopback address it listens on. */
  publicUrl?: string;
  /** How recent an owner's confirmation must be for a unit to be offered. Shown to owners as "please confirm". */
  vacancyMaxAgeHours: number;
  /** How many units one account may have that are not withdrawn. Default DEFAULT_MAX_OPEN_UNITS_PER_ACCOUNT. */
  maxOpenUnitsPerAccount?: number;
  /** Places a unit on the map from its address. Without it every new unit waits for a person. */
  geocoder?: Geocoder;
  places?: PlaceLookup;
  /**
   * 0 picks a free port. Null opens no port: requests are handed to `handle`
   * by whatever serves them (the hosted demo, src/demo), and publicUrl is required.
   */
  port: number | null;
  /** A path of its own under publicUrl, when the screen shares that address with others. See basePath in src/auth/web.ts. */
  basePath?: string;
  /** Whether sign-ins in progress are kept in memory. Default true. See ReviewScreenOptions.trackSignInsInMemory. */
  trackSignInsInMemory?: boolean;
  onError?: (error: unknown) => void;
  /** Tests only. */
  clock?: () => Date;
}

export interface OwnerScreen {
  url: string;
  /** Answers one request. See ReviewScreen.handle. */
  handle(req: IncomingMessage, res: ServerResponse): void;
  close(): Promise<void>;
}

const SIGN_IN_ACTOR = 'system: owner sign-in';
/** The largest spreadsheet taken in one upload. 500 rows of the template's columns fit easily. */
const MAX_UPLOAD_BYTES = 2 * 1024 * 1024;
/** Our choice: enough for a small owner or manager, too few to flood the review queue. A manager with more units is for manager sync, which is not built. */
export const DEFAULT_MAX_OPEN_UNITS_PER_ACCOUNT = 10;
/** Submission ids are the screen's own UUIDs, but a submission entered another way may have any short identifier. */
const MAX_REF_LENGTH = 200;

class SessionGone extends Error {}

/** Which notice to show after a record went through intake. The owner is never shown intake's own reasons. */
function noticeFor(result: IntakeResult, kind: 'offer' | 'change' | 'confirm' | 'withdraw'): OwnerNoticeKey {
  if (result.outcome === 'rejected' || result.sameAsEarlier === 'waiting') return 'waiting';
  if (kind === 'withdraw') return 'withdrawn';
  if (kind === 'confirm') return 'confirmed';
  if (kind === 'offer') return 'offered';
  return result.outcome === 'duplicate' || result.outcome === 'ignored' ? 'unchanged' : 'saved';
}

export async function startOwnerScreen(options: OwnerScreenOptions): Promise<OwnerScreen> {
  const { pool, disasterId, identityProvider: provider } = options;
  const onError = options.onError ?? ((error: unknown) => console.error(error));
  const clock = options.clock ?? (() => new Date());
  const policy = options.sessionPolicy ?? DEFAULT_SESSION_POLICY;
  assertSessionPolicy(policy);
  if (!(Number.isFinite(options.vacancyMaxAgeHours) && options.vacancyMaxAgeHours > 0)) throw new Error('vacancyMaxAgeHours must be more than zero.');
  const maxOpenUnits = options.maxOpenUnitsPerAccount ?? DEFAULT_MAX_OPEN_UNITS_PER_ACCOUNT;
  if (!(Number.isInteger(maxOpenUnits) && maxOpenUnits >= 1)) throw new Error('maxOpenUnitsPerAccount must be a whole number of 1 or more.');
  if (options.publicUrl !== undefined) screenOrigin(options.publicUrl, 0);
  if (options.port === null && options.publicUrl === undefined) throw new Error('A screen started with no port needs its public address.');
  const basePath = checkBasePath(options.basePath);
  const cookiePath = basePath || '/';
  const tracking = options.trackSignInsInMemory ?? true;
  const asSystem = <T>(work: (s: DisasterSession) => Promise<T>) => withDisaster(pool, disasterId, SIGN_IN_ACTOR, work);
  const disaster = await asSystem(getDisaster);
  const sourceClass = await asSystem(async (s) =>
    (await s.client.query<{ source_class: string }>('SELECT source_class FROM data_sources WHERE id = $1', [options.sourceId])).rows[0]?.source_class);
  if (sourceClass !== 'owner_entry') throw new Error('The owner screen needs a data source of class owner_entry.');

  let origin = new URL(`http://${LOOPBACK}`);
  let cookies = cookieNames(origin, basePath);
  let secure = false;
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
  const signIns = signInTracker(SIGN_IN_ATTEMPT_MINUTES);
  /** A sign-in that was turned away. Says nothing about who the provider named: owners' identities stay out of the audit log. */
  const refused = (reason: string) => asSystem((s) => audit(s, 'owner_auth.sign_in_refused', 'owner_sign_in', 'unknown', { reason }));

  async function signInCallback(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const now = clock();
    const attempt = decodeAttempt(readCookie(req.headers.cookie, cookies.attempt), now, SIGN_IN_ATTEMPT_MINUTES);
    res.appendHeader('Set-Cookie', clearCookie(cookies.attempt, { secure, path: cookiePath }));
    if (!attempt || (tracking && !signIns.take(attempt.state, now))) {
      return send(res, 400, ownerPublicMessage('Sign-in not completed', `The sign-in was not started in this browser, took longer than ${SIGN_IN_ATTEMPT_MINUTES} minutes, or has already been used. Start again.`));
    }
    let identity;
    try {
      identity = await provider.complete(`${origin.origin}${basePath}/sign-in/callback`, url.searchParams, attempt);
    } catch (error) {
      if (!(error instanceof SignInFailed)) throw error;
      await refused(error.detail);
      return send(res, 403, ownerPublicMessage('Sign-in not completed', `${error.message} You are not signed in. Start again.`));
    }
    const authenticatedAt = identity.authenticatedAt.getTime() > now.getTime() ? now : identity.authenticatedAt;
    if (now.getTime() - authenticatedAt.getTime() > policy.maxHoursSinceSignIn * 3_600_000) {
      await refused('the sign-in at the provider is older than this screen allows');
      return send(res, 403, ownerPublicMessage('Sign-in not completed', 'You signed in at the identity provider too long ago. Sign out there, then start again.'));
    }
    const earlier = readCookie(req.headers.cookie, cookies.session);
    const token = await asSystem(async (s) => {
      const account = await ownerAccountFor(s, { issuer: identity.issuer, subject: identity.subject });
      if (earlier) {
        const held = await useOwnerSession(s, earlier, now, policy);
        if (held.ok) await endOwnerSession(s, { id: held.session.id, accountId: held.session.account.id }, 'replaced', now);
      }
      return startOwnerSession(s, account, authenticatedAt, now);
    });
    res.appendHeader('Set-Cookie', setCookie(cookies.session, token, { secure, path: cookiePath }));
    return redirect(res, '/');
  }

  /** Recorded against an answer given on a link: the delivery says who it was sent to. */
  const LINK_ACTOR = 'landlord: answer link';
  async function answerRoute(req: IncomingMessage, res: ServerResponse, token: string, get: boolean): Promise<void> {
    const formToken = formTokenFor(token);
    const now = clock();
    if (get) {
      const link = await asSystem((s) => findAnswerLink(s, token, now));
      if (!link) return send(res, 404, answerClosedPage('This link does not answer anything. It may have been typed wrongly.'));
      if (link.expired) return send(res, 410, answerClosedPage('This link has lapsed. FEMA will ask again if it still needs to know.'));
      if (link.answered) return send(res, 200, answerClosedPage('This question has already been answered. Thank you.'));
      return send(res, 200, answerPage(link.address, formToken));
    }
    let form: URLSearchParams;
    try {
      form = await readForm(req);
    } catch (error) {
      if (!(error instanceof FormTooLarge)) throw error;
      res.setHeader('Connection', 'close');
      return send(res, 413, answerClosedPage('What was sent is longer than this site accepts.'));
    }
    const refusal = formRefusal(
      { origin: req.headers.origin, secFetchSite: req.headers['sec-fetch-site'] as string | undefined, contentType: req.headers['content-type'] },
      form.get('csrf'),
      { origin: origin.origin, token: formToken },
    );
    if (refusal) return send(res, 403, answerClosedPage(refusal));
    const answer = form.get('answer');
    if (answer !== 'yes' && answer !== 'no') {
      const link = await asSystem((s) => findAnswerLink(s, token, now));
      if (!link) return send(res, 404, answerClosedPage('This link does not answer anything. It may have been typed wrongly.'));
      return send(res, 422, answerPage(link.address, formToken, 'Choose yes or no.'));
    }
    try {
      await withDisaster(pool, disasterId, LINK_ACTOR, (s) => answerByLink(s, token, answer === 'yes', now));
    } catch (error) {
      if (!(error instanceof AnswerRefused)) throw error;
      return send(res, 409, answerClosedPage(error.message));
    }
    return send(res, 200, answerDonePage(answer === 'yes'));
  }

  /** A spreadsheet of units (src/owner/spreadsheet.ts), sent as a file. */
  async function upload(
    req: IncomingMessage, res: ServerResponse,
    env: {
      ctx: OwnerPageContext; account: { id: string }; unitsCtx: OwnerScreenContext; csrfToken: string; sessionId: string;
      session: <T>(work: (s: DisasterSession) => Promise<T>) => Promise<T>; change: <T>(work: (s: DisasterSession) => Promise<T>) => Promise<T>; gone: () => void;
    },
  ): Promise<void> {
    let form;
    try {
      form = await readMultipart(req, MAX_UPLOAD_BYTES);
    } catch (error) {
      if (error instanceof FormTooLarge) {
        res.setHeader('Connection', 'close');
        return send(res, 413, ownerMessage(env.ctx, 'File too large', `The file is larger than ${MAX_UPLOAD_BYTES / 1024 / 1024} MB. Send it in parts.`));
      }
      if (error instanceof FormUnreadable) return send(res, 400, ownerMessage(env.ctx, 'Not accepted', error.message));
      throw error;
    }
    const refusal = formRefusal(
      { origin: req.headers.origin, secFetchSite: req.headers['sec-fetch-site'] as string | undefined, contentType: req.headers['content-type'] },
      form.fields.get('csrf') ?? null, { origin: origin.origin, token: env.csrfToken }, 'multipart/form-data',
    );
    if (refusal) {
      await env.session((s) => audit(s, 'owner_auth.form_refused', 'owner_session', env.sessionId, { accountId: env.account.id, reason: refusal, action: 'upload' }));
      return send(res, 403, ownerMessage(env.ctx, 'Not accepted', refusal));
    }
    const limit = await env.session((s) => unitLimit(s, env.unitsCtx));
    const again = (error: string) => send(res, 422, uploadPage(env.ctx, { accountId: env.account.id, limit }, error));
    const file = form.files.get('sheet');
    if (!file || file.data.length === 0) return again('Choose the file to send.');
    if (form.fields.get('attest') !== 'yes') return again('Tick the box to confirm the statement for every unit in the file. Nothing was sent.');
    const text = file.data.toString('utf8');
    if (text.includes('\uFFFD')) return again('The file is not text saved as UTF-8. Save it from your spreadsheet as "CSV UTF-8" and send it again.');
    const sheet = readSheet(text);
    if (!sheet.ok) return again(`${sheet.reason} Nothing was sent.`);
    try {
      const results = sheet.rows.length ? await env.change((s) => sendSheet(s, env.unitsCtx, sheet.rows, clock())) : [];
      return send(res, 200, uploadResultPage(env.ctx, file.filename, results, sheet.problems));
    } catch (error) {
      if (error instanceof SessionGone) return env.gone();
      throw error;
    }
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const get = req.method === 'GET' || req.method === 'HEAD';
    if (req.headers.host !== origin.host) {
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
    const given = url.searchParams.get('notice');

    if (get) {
      if (url.pathname === '/style.css') return send(res, 200, STYLESHEET + OWNER_STYLES, 'text/css; charset=utf-8');
      if (url.pathname === '/sign-in') {
        return send(res, 200, ownerSignInPage(disaster, given !== null && Object.hasOwn(OWNER_SIGN_IN_NOTICES, given) ? (given as OwnerSignInNoticeKey) : undefined));
      }
      if (url.pathname === '/signed-out') return send(res, 200, ownerSignInPage(disaster, 'signed-out'));
      if (url.pathname === '/sign-in/start') {
        const now = clock();
        const begun = await provider.begin(`${origin.origin}${basePath}/sign-in/callback`, now);
        if (tracking) signIns.remember(begun.attempt.state, now);
        res.appendHeader('Set-Cookie', setCookie(cookies.attempt, encodeAttempt(begun.attempt), { secure, path: cookiePath, maxAgeSeconds: SIGN_IN_ATTEMPT_MINUTES * 60 }));
        return redirect(res, begun.redirectTo);
      }
      if (url.pathname === '/sign-in/callback') return signInCallback(req, res, url);
    }

    // A vacancy request's answer link (src/messaging). Open to anyone holding the link; no session.
    const answerMatch = /^\/answer\/([A-Za-z0-9_-]{43})$/.exec(url.pathname);
    if (answerMatch) return answerRoute(req, res, answerMatch[1]!, get);
    if (url.pathname.startsWith('/answer/')) return send(res, 404, answerClosedPage('This link does not answer anything. It may have been typed wrongly.'));

    const gone = () => {
      res.appendHeader('Set-Cookie', clearCookie(cookies.session, { secure, path: cookiePath }));
      res.setHeader('Connection', 'close');
      return send(res, 401, ownerPublicMessage('Not signed in', 'You are not signed in, or your session has ended. Nothing was changed, and what you sent was not saved.'));
    };

    const token = readCookie(req.headers.cookie, cookies.session);
    const check: OwnerSessionCheck = token ? await asSystem((s) => useOwnerSession(s, token, clock(), policy)) : { ok: false, reason: 'unknown' };
    if (!check.ok) {
      if (token) res.appendHeader('Set-Cookie', clearCookie(cookies.session, { secure, path: cookiePath }));
      const { already } = check;
      if (already) {
        await asSystem((s) => audit(s, 'owner_auth.ended_session_presented', 'owner_session', already.sessionId, { accountId: already.accountId, endedAs: check.reason, method: req.method ?? '' }));
      }
      if (get) return redirect(res, check.reason === 'idle' || check.reason === 'expired' ? `/sign-in?notice=${check.reason}` : '/sign-in');
      return gone();
    }
    const account = check.session.account;
    const actor = ownerActor(account.id);
    const csrfToken = formTokenFor(token!);
    const ctx: OwnerPageContext = { disaster, csrfToken, subject: account.subject };
    const unitsCtx: OwnerScreenContext = {
      sourceId: options.sourceId, account, vacancyMaxAgeHours: options.vacancyMaxAgeHours, maxOpenUnitsPerAccount: maxOpenUnits,
      ...(options.geocoder ? { geocoder: options.geocoder } : {}), ...(options.places ? { places: options.places } : {}),
    };
    const session = <T>(work: (s: DisasterSession) => Promise<T>) => withDisaster(pool, disasterId, actor, work);
    const change = <T>(work: (s: DisasterSession) => Promise<T>) =>
      session(async (s) => {
        if (!(await useOwnerSession(s, token!, clock(), policy)).ok) throw new SessionGone();
        return work(s);
      });
    const notFound = () => send(res, 404, ownerMessage(ctx, 'Not found', 'There is nothing at that address, or it is not one of your units.'));
    const notice = given !== null && Object.hasOwn(OWNER_NOTICES, given) ? (given as OwnerNoticeKey) : undefined;

    // /units/<submission id>[/<action>]. The id is percent-encoded in every link this screen makes.
    const parts = url.pathname.split('/').filter(Boolean);
    let ref: string | null = null;
    if (parts[0] === 'units' && parts.length >= 2 && parts[1] !== 'new') {
      try {
        ref = decodeURIComponent(parts[1]!);
      } catch {
        return notFound();
      }
      if (!ref || ref.length > MAX_REF_LENGTH) return notFound();
    }
    const unitPath = ref === null ? '' : `/units/${encodeURIComponent(ref)}`;

    if (get) {
      if (parts.length === 0) {
        const [units, limit] = await session(async (s) => [await listOwnerUnits(s, unitsCtx, clock()), await unitLimit(s, unitsCtx)] as const);
        return send(res, 200, ownerHomePage(ctx, units, notice, { accountId: account.id, limit }));
      }
      if (url.pathname === '/upload') {
        const limit = await session((s) => unitLimit(s, unitsCtx));
        return send(res, 200, uploadPage(ctx, { accountId: account.id, limit }));
      }
      if (url.pathname === '/upload/template.csv') {
        const body = templateCsv();
        res.writeHead(200, { ...headers(), 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="units-template.csv"', 'Content-Length': Buffer.byteLength(body) });
        return void res.end(body);
      }
      if (parts.length === 2 && parts[0] === 'units' && parts[1] === 'new') return send(res, 200, ownerFormPage(ctx, { kind: 'new', offerId: randomUUID() }, EMPTY_FORM));
      if (ref !== null && (parts.length === 2 || (parts.length === 3 && parts[2] === 'change'))) {
        const found = await session((s) => getOwnerUnit(s, unitsCtx, ref!, clock()));
        if (!found) return notFound();
        if (parts.length === 2) return send(res, 200, ownerUnitPage(ctx, found.unit, found.values, notice ? { notice } : {}));
        if (found.unit.status === 'withdrawn') return send(res, 409, ownerMessage(ctx, 'Withdrawn', 'This unit is withdrawn. To offer it again, add it as a new unit.'));
        return send(res, 200, ownerFormPage(ctx, { kind: 'change', submissionId: ref, address: found.unit.address }, found.values ?? EMPTY_FORM));
      }
      return notFound();
    }

    if (url.pathname === '/upload') return upload(req, res, { ctx, account, unitsCtx, csrfToken, sessionId: check.session.id, session, change, gone });

    const signingOut = url.pathname === '/sign-out';
    const offering = parts.length === 1 && parts[0] === 'units';
    const unitAction = ref !== null && parts.length === 3 && ['change', 'confirm', 'withdraw'].includes(parts[2]!) ? parts[2]! : null;
    if (!signingOut && !offering && !unitAction) return notFound();

    let form: URLSearchParams;
    try {
      form = await readForm(req);
    } catch (error) {
      if (!(error instanceof FormTooLarge)) throw error;
      res.setHeader('Connection', 'close');
      return send(res, 413, ownerMessage(ctx, 'Too much text', 'What was sent is longer than this site accepts.'));
    }
    const refusal = formRefusal(
      { origin: req.headers.origin, secFetchSite: req.headers['sec-fetch-site'] as string | undefined, contentType: req.headers['content-type'] },
      form.get('csrf'),
      { origin: origin.origin, token: csrfToken },
    );
    if (refusal) {
      await session((s) => audit(s, 'owner_auth.form_refused', 'owner_session', check.session.id, { accountId: account.id, reason: refusal, action: signingOut ? 'sign-out' : offering ? 'offer' : unitAction }));
      return send(res, 403, ownerMessage(ctx, 'Not accepted', refusal));
    }

    try {
      if (signingOut) {
        try {
          await change((s) => endOwnerSession(s, { id: check.session.id, accountId: account.id }, 'signed_out', clock()));
        } catch (error) {
          if (!(error instanceof SessionGone)) throw error;
        }
        res.appendHeader('Set-Cookie', clearCookie(cookies.session, { secure, path: cookiePath }));
        return redirect(res, provider.signOutUrl(`${origin.origin}${basePath}/signed-out`) ?? '/sign-in?notice=signed-out');
      }
      if (offering) {
        const values = readOwnerForm(form);
        // The form's own id, so the same form sent twice (a double click) makes one unit. A form without one gets a new id.
        const offered = form.get('offer') ?? '';
        const offerId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(offered) ? offered : randomUUID();
        const outcome = await change((s) => offerUnit(s, unitsCtx, values, clock(), offerId));
        if (!outcome.ok) return send(res, 422, ownerFormPage(ctx, { kind: 'new', offerId }, { ...values, attest: false }, outcome.errors));
        return redirect(res, `/units/${encodeURIComponent(outcome.submissionId)}?notice=${noticeFor(outcome.result, 'offer')}`);
      }
      if (unitAction === 'change') {
        const values = readOwnerForm(form);
        const outcome = await change((s) => changeUnit(s, unitsCtx, ref!, values, clock()));
        if (!outcome.ok) {
          const address = (await session((s) => getOwnerUnit(s, unitsCtx, ref!, clock())))?.unit.address ?? null;
          return send(res, 422, ownerFormPage(ctx, { kind: 'change', submissionId: ref!, address }, { ...values, attest: false }, outcome.errors));
        }
        return redirect(res, `${unitPath}?notice=${noticeFor(outcome.result, 'change')}`);
      }
      if (unitAction === 'confirm') {
        const result = await change((s) => confirmAvailable(s, unitsCtx, ref!, clock()));
        return redirect(res, `${unitPath}?notice=${noticeFor(result, 'confirm')}`);
      }
      // Withdraw.
      if (form.get('sure') !== 'yes') throw new OwnerRefused('Tick "I want to withdraw this unit" to withdraw it. Nothing was changed.');
      const result = await change((s) => withdrawUnit(s, unitsCtx, ref!, form.get('reason') ?? '', clock()));
      return redirect(res, `${unitPath}?notice=${noticeFor(result, 'withdraw')}`);
    } catch (error) {
      if (error instanceof SessionGone) return gone();
      if (!(error instanceof OwnerRefused)) throw error;
      if (ref === null) return send(res, 409, ownerMessage(ctx, 'Not done', error.message));
      const found = await session((s) => getOwnerUnit(s, unitsCtx, ref, clock()));
      if (!found) return notFound();
      return send(res, 409, ownerUnitPage(ctx, found.unit, found.values, { error: error.message, reason: (form.get('reason') ?? '').slice(0, 500) }));
    }
  }

  const answerOne = (req: IncomingMessage, res: ServerResponse) => {
    handle(req, res).catch((error: unknown) => {
      onError(error);
      if (res.headersSent) return res.destroy();
      send(res, 500, ownerPublicMessage('Something went wrong', 'Nothing was changed. Please try again later.'));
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

  return {
    url: `${origin.origin}${basePath}/`,
    handle: answerOne,
    close: () => port === null ? Promise.resolve() : new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        server.closeAllConnections();
      }),
  };
}
