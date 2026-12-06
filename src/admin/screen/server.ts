import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type pg from 'pg';
import { clearCookie, cookieNames, decodeAttempt, encodeAttempt, readCookie, setCookie } from '../../auth/cookies.js';
import { SignInFailed, type IdentityProvider } from '../../auth/identity-provider.js';
import { assertSessionPolicy, DEFAULT_SESSION_POLICY, SIGN_IN_ATTEMPT_MINUTES, type SessionPolicy } from '../../auth/policy.js';
import { actorFor, endSession, findGrantedAccount, formTokenFor, startSession, useSession, type SessionCheck } from '../../auth/sessions.js';
import { checkBasePath, screenPolicy, serveAsset, FormTooLarge, formRefusal, locationUnderBase, LOOPBACK, pathWithoutBase, readForm, screenOrigin, SECURITY_HEADERS, signInTracker, underBase } from '../../auth/web.js';
import { audit, type DisasterSession } from '../../registry/repository.js';
import { STYLESHEET } from '../../review/screen/style.js';
import { AdminRefused, giveRole, listAccess, listUnitLimits, refusedSignIns, setUnitLimit, takeRole, withAdmin, type GrantForm } from '../access.js';
import {
  accessPage, adminMessage, adminNoAccessPage, adminPublicMessage, adminSignInPage, ADMIN_NOTICES, ADMIN_SIGN_IN_NOTICES,
  type AdminNoticeKey, type AdminPageContext, type AdminSignInNoticeKey,
} from './pages.js';

/**
 * The administrator screen: one page that lists who has access to one
 * disaster, and two forms, to give and to take away the reviewer and
 * caseworker roles. Built as the staff screen is (src/review/screen/server.ts),
 * and run as a process of its own, on a login that can become dlth_admin and
 * nothing else (migration 029). Only a person with the administrator role on
 * the disaster gets in, and their session opens nothing on the staff screen.
 */

export interface AdminScreenOptions {
  pool: pg.Pool;
  disasterId: string;
  identityProvider: IdentityProvider;
  sessionPolicy?: SessionPolicy;
  publicUrl?: string;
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
  clock?: () => Date;
}

export interface AdminScreen {
  url: string;
  /** Answers one request. See ReviewScreen.handle. */
  handle(req: IncomingMessage, res: ServerResponse): void;
  close(): Promise<void>;
}

const SIGN_IN_ACTOR = 'system: administrator sign-in';
class SessionGone extends Error {}

export async function startAdminScreen(options: AdminScreenOptions): Promise<AdminScreen> {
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
  const asSystem = <T>(work: (s: DisasterSession) => Promise<T>) => withAdmin(pool, disasterId, SIGN_IN_ACTOR, work);
  const disaster = await asSystem(async (s) => {
    const row = (await s.client.query<{ declaration_number: string; name: string }>('SELECT declaration_number, name FROM disasters WHERE id = $1', [disasterId])).rows[0];
    if (!row) throw new Error(`disaster ${disasterId} not found`);
    return { declarationNumber: row.declaration_number, name: row.name };
  });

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
  const refused = (reason: string, who?: { issuer: string; subject: string }) =>
    asSystem((s) => audit(s, 'auth.admin_sign_in_refused', 'staff_sign_in', who?.subject ?? 'unknown', { reason, ...(who ? { issuer: who.issuer, subject: who.subject } : {}) }));

  async function signInCallback(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const now = clock();
    const attempt = decodeAttempt(readCookie(req.headers.cookie, cookies.attempt), now, SIGN_IN_ATTEMPT_MINUTES);
    res.appendHeader('Set-Cookie', clearCookie(cookies.attempt, { secure, path: cookiePath }));
    if (!attempt || (tracking && !signIns.take(attempt.state, now))) {
      return send(res, 400, adminPublicMessage('Sign-in not completed', `The sign-in was not started in this browser, took longer than ${SIGN_IN_ATTEMPT_MINUTES} minutes, or has already been used. Start again.`));
    }
    let identity;
    try {
      identity = await provider.complete(`${origin.origin}${basePath}/sign-in/callback`, url.searchParams, attempt);
    } catch (error) {
      if (!(error instanceof SignInFailed)) throw error;
      await refused(error.detail);
      return send(res, 403, adminPublicMessage('Sign-in not completed', `${error.message} You are not signed in. Start again.`));
    }
    const account = await asSystem((s) => findGrantedAccount(s, identity.issuer, identity.subject, 'admin'));
    if (!account) {
      await refused('not an administrator of this disaster', identity);
      return send(res, 403, adminNoAccessPage());
    }
    const authenticatedAt = identity.authenticatedAt.getTime() > now.getTime() ? now : identity.authenticatedAt;
    if (now.getTime() - authenticatedAt.getTime() > policy.maxHoursSinceSignIn * 3_600_000) {
      await refused('the sign-in at the provider is older than this screen allows', identity);
      return send(res, 403, adminPublicMessage('Sign-in not completed', 'You signed in at the identity provider too long ago for this screen. Sign out there, then start again.'));
    }
    const earlier = readCookie(req.headers.cookie, cookies.session);
    const token = await withAdmin(pool, disasterId, actorFor(account), async (s) => {
      if (earlier) {
        const held = await useSession(s, earlier, now, policy, 'admin');
        if (held.ok) await endSession(s, { id: held.session.id, accountId: held.session.account.id }, 'replaced', now);
      }
      return startSession(s, account, authenticatedAt, now, 'admin');
    });
    res.appendHeader('Set-Cookie', setCookie(cookies.session, token, { secure, path: cookiePath }));
    return redirect(res, '/');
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
      if (url.pathname === '/style.css') return send(res, 200, STYLESHEET, 'text/css; charset=utf-8');
      if (url.pathname === '/sign-in') return send(res, 200, adminSignInPage(given !== null && Object.hasOwn(ADMIN_SIGN_IN_NOTICES, given) ? (given as AdminSignInNoticeKey) : undefined));
      if (url.pathname === '/signed-out') return send(res, 200, adminSignInPage('signed-out'));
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
      return send(res, 401, adminPublicMessage('Not signed in', 'You are not signed in, or your session has ended. Nothing was changed.'));
    };
    const token = readCookie(req.headers.cookie, cookies.session);
    const check: SessionCheck = token ? await asSystem((s) => useSession(s, token, clock(), policy, 'admin')) : { ok: false, reason: 'unknown' };
    if (!check.ok) {
      if (token) res.appendHeader('Set-Cookie', clearCookie(cookies.session, { secure, path: cookiePath }));
      if (get) return redirect(res, check.reason === 'idle' || check.reason === 'expired' || check.reason === 'revoked' ? `/sign-in?notice=${check.reason}` : '/sign-in');
      return gone();
    }
    const account = check.session.account;
    const actor = actorFor(account);
    const csrfToken = formTokenFor(token!);
    const ctx: AdminPageContext = { disaster, signedInAs: account.displayName, csrfToken };
    const session = <T>(work: (s: DisasterSession) => Promise<T>) => withAdmin(pool, disasterId, actor, work);
    const change = <T>(work: (s: DisasterSession) => Promise<T>) =>
      session(async (s) => {
        if (!(await useSession(s, token!, clock(), policy, 'admin')).ok) throw new SessionGone();
        return work(s);
      });
    const page = async (state: Parameters<typeof accessPage>[3] = {}, status = 200) => {
      const [rows, turnedAway, limits] = await session(async (s) => [await listAccess(s), await refusedSignIns(s), await listUnitLimits(s)] as const);
      return send(res, status, accessPage(ctx, rows, turnedAway, state, limits));
    };

    if (get) {
      if (url.pathname !== '/') return send(res, 404, adminMessage(ctx, 'Not found', 'There is nothing at that address.'));
      return page(given !== null && Object.hasOwn(ADMIN_NOTICES, given) ? { notice: given as AdminNoticeKey } : {});
    }
    if (!['/grant', '/revoke', '/limit', '/sign-out'].includes(url.pathname)) return send(res, 404, adminMessage(ctx, 'Not found', 'There is nothing at that address.'));
    let form: URLSearchParams;
    try {
      form = await readForm(req);
    } catch (error) {
      if (!(error instanceof FormTooLarge)) throw error;
      res.setHeader('Connection', 'close');
      return send(res, 413, adminMessage(ctx, 'Too much text', 'What was sent is longer than this screen accepts.'));
    }
    const refusal = formRefusal(
      { origin: req.headers.origin, secFetchSite: req.headers['sec-fetch-site'] as string | undefined, contentType: req.headers['content-type'] },
      form.get('csrf'), { origin: origin.origin, token: csrfToken },
    );
    if (refusal) {
      await session((s) => audit(s, 'auth.form_refused', 'staff_session', check.session.id, { accountId: account.id, reason: refusal, path: url.pathname, screen: 'admin' }));
      return send(res, 403, adminMessage(ctx, 'Not accepted', refusal));
    }

    const grantForm: GrantForm = {
      issuer: form.get('issuer') ?? '', subject: form.get('subject') ?? '', displayName: form.get('displayName') ?? '',
      role: (form.get('role') ?? '') as GrantForm['role'],
    };
    try {
      if (url.pathname === '/sign-out') {
        try {
          await change((s) => endSession(s, { id: check.session.id, accountId: account.id }, 'signed_out', clock()));
        } catch (error) {
          if (!(error instanceof SessionGone)) throw error;
        }
        res.appendHeader('Set-Cookie', clearCookie(cookies.session, { secure, path: cookiePath }));
        return redirect(res, provider.signOutUrl(`${origin.origin}${basePath}/signed-out`) ?? '/sign-in?notice=signed-out');
      }
      if (url.pathname === '/limit') {
        await change((s) => setUnitLimit(s, { accountId: form.get('accountId') ?? '', maxOpenUnits: form.get('maxOpenUnits') ?? '', reason: form.get('reason') ?? '' }));
        return redirect(res, '/?notice=limit');
      }
      if (url.pathname === '/grant') {
        const result = await change((s) => giveRole(s, account.id, grantForm));
        return redirect(res, `/?notice=${result.granted ? 'granted' : 'already'}`);
      }
      if (form.get('sure') !== 'yes') throw new AdminRefused('Tick "I mean it" beside the role to take it away. Nothing was changed.');
      const done = await change((s) => takeRole(s, account.id, form.get('account') ?? '', form.get('role') ?? ''));
      return redirect(res, `/?notice=${done ? 'revoked' : 'not-held'}`);
    } catch (error) {
      if (error instanceof SessionGone) return gone();
      if (!(error instanceof AdminRefused)) throw error;
      return page({
        error: error.message,
        ...(url.pathname === '/grant' ? { form: grantForm } : {}),
        ...(url.pathname === '/limit' ? { limitForm: { accountId: form.get('accountId') ?? '', maxOpenUnits: form.get('maxOpenUnits') ?? '', reason: form.get('reason') ?? '' } } : {}),
      }, 409);
    }
  }

  const answerOne = (req: IncomingMessage, res: ServerResponse) => {
    handle(req, res).catch((error: unknown) => {
      onError(error);
      if (res.headersSent) return res.destroy();
      send(res, 500, adminPublicMessage('Something went wrong', 'Nothing was changed. The failure has been written to the log of the command that started this screen.'));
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
