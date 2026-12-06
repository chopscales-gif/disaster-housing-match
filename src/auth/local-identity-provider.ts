import { createHash, createPublicKey, generateKeyPairSync, randomBytes, sign, verify, type KeyObject } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

/**
 * A stand-in identity provider for development and tests. NOT a real one: it
 * asks for no password and signs in whoever is chosen from a list of made-up
 * people. It listens on the loopback address only and cannot be started
 * anywhere else, and the relying side (identity-provider.ts) refuses any
 * provider without https unless it is on this machine.
 *
 * It speaks enough OpenID Connect for the real sign-in code to run against it
 * unchanged: discovery, the authorization code flow with PKCE (S256 required),
 * RS256 ID tokens, a key set, client authentication by private_key_jwt when a
 * client key is registered, a userinfo endpoint, and sign-out.
 */

export interface LocalPerson {
  subject: string;
  name: string;
  email: string;
}

export interface LocalIdentityProviderOptions {
  /** 0 picks a free port. */
  port: number;
  clientId: string;
  people: readonly LocalPerson[];
  /** The client's public key (PEM). When given, the token endpoint demands a signed client assertion. */
  clientPublicKeyPem?: string;
  /** The acr claim put in every ID token. */
  acr?: string;
  /**
   * Leaves auth_time out of the ID token and gives it only from userinfo, as
   * Login.gov documents (src/auth/identity-provider.ts, authTimeFromUserInfo).
   */
  authTimeOnlyInUserInfo?: boolean;
  clock?: () => Date;
  /** Tests only: change the ID token's claims before signing, to check that a wrong token is refused. */
  alterClaims?: (claims: Record<string, unknown>) => Record<string, unknown>;
  /** Tests only: sign ID tokens with a key that is not the published one, to check that a forged token is refused. */
  signWithUnpublishedKey?: boolean;
}

export interface LocalIdentityProvider {
  issuer: string;
  /** The exact addresses the client may be sent back to. Nothing else is accepted. */
  allow(redirectUri: string, signedOutUri: string): void;
  /** Makes every sign-in from now on claim to have happened this many seconds ago. Tests only. */
  setSignInAge(seconds: number): void;
  close(): Promise<void>;
}

const LOOPBACK = '127.0.0.1';
const CODE_SECONDS = 60;
const b64 = (value: Buffer | string) => Buffer.from(value).toString('base64url');
const escape = (value: string) => value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

interface Pending { redirectUri: string; state: string; nonce: string; challenge: string; at: number }
interface Code extends Pending { person: LocalPerson; authTime: number }
interface Grant { person: LocalPerson; authTime: number; expiresAt: number }

export async function startLocalIdentityProvider(options: LocalIdentityProviderOptions): Promise<LocalIdentityProvider> {
  const clock = options.clock ?? (() => new Date());
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const kid = b64(createHash('sha256').update(publicKey.export({ type: 'spki', format: 'der' })).digest()).slice(0, 16);
  const clientKey: KeyObject | null = options.clientPublicKeyPem ? createPublicKey(options.clientPublicKeyPem) : null;
  const redirectUris = new Set<string>();
  const signedOutUris = new Set<string>();
  const pending = new Map<string, Pending>();
  const codes = new Map<string, Code>();
  /** Access tokens handed out, for the userinfo endpoint. */
  const grants = new Map<string, Grant>();
  const usedAssertions = new Set<string>();
  let signInAge = 0;
  let issuer = '';

  const json = (res: ServerResponse, status: number, body: unknown) => {
    const text = JSON.stringify(body);
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(text) });
    res.end(text);
  };
  const page = (res: ServerResponse, status: number, title: string, body: string) => {
    const text = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escape(title)} | Stand-in identity provider</title></head>
<body><main><h1>${escape(title)}</h1>
<p><strong>Development only.</strong> This is not a real identity provider. It asks for no password. The people below are made up.</p>
${body}</main></body></html>
`;
    res.writeHead(status, {
      'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(text),
      'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'", 'X-Content-Type-Options': 'nosniff',
    });
    res.end(text);
  };
  const redirect = (res: ServerResponse, to: string) => {
    res.writeHead(303, { Location: to, 'Cache-Control': 'no-store', 'Content-Length': 0 });
    res.end();
  };

  async function body(req: IncomingMessage): Promise<URLSearchParams> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      size += (chunk as Buffer).length;
      if (size > 16 * 1024) throw new Error('too large');
      chunks.push(chunk as Buffer);
    }
    return new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
  }

  /** Why the client's signed statement of who it is does not hold, or null. */
  function assertionProblem(form: URLSearchParams): string | null {
    if (!clientKey) return null;
    if (form.get('client_assertion_type') !== 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer') return 'client assertion missing';
    const parts = (form.get('client_assertion') ?? '').split('.');
    if (parts.length !== 3) return 'client assertion malformed';
    try {
      const header = JSON.parse(Buffer.from(parts[0]!, 'base64url').toString('utf8')) as { alg?: unknown };
      const claims = JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8')) as Record<string, unknown>;
      if (header.alg !== 'RS256') return 'client assertion must be RS256';
      if (!verify('RSA-SHA256', Buffer.from(`${parts[0]}.${parts[1]}`), clientKey, Buffer.from(parts[2]!, 'base64url'))) return 'client assertion signature';
      const audience = Array.isArray(claims['aud']) ? claims['aud'] : [claims['aud']];
      if (claims['iss'] !== options.clientId || claims['sub'] !== options.clientId) return 'client assertion issuer';
      if (!audience.includes(issuer) && !audience.includes(`${issuer}/token`)) return 'client assertion audience';
      if (typeof claims['exp'] !== 'number' || claims['exp'] * 1000 <= clock().getTime()) return 'client assertion expired';
      if (typeof claims['jti'] !== 'string' || usedAssertions.has(claims['jti'])) return 'client assertion used before';
      usedAssertions.add(claims['jti']);
      return null;
    } catch {
      return 'client assertion unreadable';
    }
  }

  function idToken(code: Code): string {
    const now = Math.floor(clock().getTime() / 1000);
    const base: Record<string, unknown> = {
      iss: issuer, sub: code.person.subject, aud: options.clientId, iat: now, exp: now + 300, nonce: code.nonce,
      ...(options.authTimeOnlyInUserInfo ? {} : { auth_time: code.authTime }),
      email: code.person.email, email_verified: true, name: code.person.name,
      ...(options.acr ? { acr: options.acr } : {}),
    };
    const claims = options.alterClaims ? options.alterClaims(base) : base;
    const signed = `${b64(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid }))}.${b64(JSON.stringify(claims))}`;
    const key = options.signWithUnpublishedKey ? generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey : privateKey;
    return `${signed}.${b64(sign('RSA-SHA256', Buffer.from(signed), key))}`;
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', issuer);
    const q = url.searchParams;

    if (req.method === 'GET' && url.pathname === '/.well-known/openid-configuration') {
      return json(res, 200, {
        issuer,
        authorization_endpoint: `${issuer}/authorize`,
        token_endpoint: `${issuer}/token`,
        jwks_uri: `${issuer}/jwks`,
        userinfo_endpoint: `${issuer}/userinfo`,
        end_session_endpoint: `${issuer}/logout`,
        response_types_supported: ['code'],
        grant_types_supported: ['authorization_code'],
        subject_types_supported: ['public'],
        id_token_signing_alg_values_supported: ['RS256'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: [clientKey ? 'private_key_jwt' : 'none'],
        token_endpoint_auth_signing_alg_values_supported: ['RS256'],
        scopes_supported: ['openid', 'email'],
        claims_supported: ['sub', 'iss', 'aud', 'exp', 'iat', 'auth_time', 'nonce', 'acr', 'email', 'email_verified', 'name'],
      });
    }
    if (req.method === 'GET' && url.pathname === '/jwks') {
      return json(res, 200, { keys: [{ ...publicKey.export({ format: 'jwk' }), kid, use: 'sig', alg: 'RS256' }] });
    }

    if (req.method === 'GET' && url.pathname === '/authorize') {
      const redirectUri = q.get('redirect_uri') ?? '';
      // A request naming an address we were not told about is never sent anywhere.
      if (q.get('client_id') !== options.clientId || !redirectUris.has(redirectUri)) {
        return page(res, 400, 'Sign-in request refused', '<p>The application or the address to return to is not registered here.</p>');
      }
      const state = q.get('state') ?? '';
      const back = (error: string) => {
        const to = new URL(redirectUri);
        to.searchParams.set('error', error);
        if (state) to.searchParams.set('state', state);
        return redirect(res, to.href);
      };
      if (q.get('response_type') !== 'code') return back('unsupported_response_type');
      if (!(q.get('scope') ?? '').split(' ').includes('openid')) return back('invalid_scope');
      const challenge = q.get('code_challenge') ?? '';
      const nonce = q.get('nonce') ?? '';
      if (q.get('code_challenge_method') !== 'S256' || !/^[A-Za-z0-9_-]{43}$/.test(challenge) || state.length < 22 || nonce.length < 22) return back('invalid_request');
      const id = randomBytes(16).toString('base64url');
      pending.set(id, { redirectUri, state, nonce, challenge, at: clock().getTime() });
      const people = options.people
        .map((p, i) => `<li><a href="/authorize/choose?request=${id}&amp;person=${i}">Sign in as ${escape(p.name)}</a> (${escape(p.email)}, subject ${escape(p.subject)})</li>`)
        .join('\n');
      return page(res, 200, 'Choose who to sign in as', `<ul>\n${people}\n</ul>\n<p><a href="/authorize/choose?request=${id}&amp;person=none">Cancel</a></p>`);
    }

    if (req.method === 'GET' && url.pathname === '/authorize/choose') {
      const id = q.get('request') ?? '';
      const request = pending.get(id);
      pending.delete(id);
      if (!request || clock().getTime() - request.at > 600_000) return page(res, 400, 'Sign-in request not found', '<p>Start again from the application.</p>');
      const to = new URL(request.redirectUri);
      to.searchParams.set('state', request.state);
      const person = /^\d+$/.test(q.get('person') ?? '') ? options.people[Number(q.get('person'))] : undefined;
      if (!person) {
        to.searchParams.set('error', 'access_denied');
        return redirect(res, to.href);
      }
      const now = clock().getTime();
      const code = randomBytes(32).toString('base64url');
      codes.set(code, { ...request, person, at: now, authTime: Math.floor(now / 1000) - signInAge });
      to.searchParams.set('code', code);
      return redirect(res, to.href);
    }

    if (req.method === 'POST' && url.pathname === '/token') {
      const form = await body(req);
      const refuse = (error: string, description: string) => json(res, 400, { error, error_description: description });
      const assertion = assertionProblem(form);
      if (assertion) return json(res, 401, { error: 'invalid_client', error_description: assertion });
      if (!clientKey && form.get('client_id') !== options.clientId) return json(res, 401, { error: 'invalid_client', error_description: 'unknown client' });
      if (form.get('grant_type') !== 'authorization_code') return refuse('unsupported_grant_type', 'authorization_code only');
      const given = form.get('code') ?? '';
      const code = codes.get(given);
      // A code works once, whatever happens next.
      codes.delete(given);
      if (!code || clock().getTime() - code.at > CODE_SECONDS * 1000) return refuse('invalid_grant', 'code unknown, used or expired');
      if (form.get('redirect_uri') !== code.redirectUri) return refuse('invalid_grant', 'redirect_uri does not match');
      const verifier = form.get('code_verifier') ?? '';
      if (b64(createHash('sha256').update(verifier).digest()) !== code.challenge) return refuse('invalid_grant', 'code_verifier does not match');
      const accessToken = randomBytes(32).toString('base64url');
      grants.set(accessToken, { person: code.person, authTime: code.authTime, expiresAt: clock().getTime() + 60_000 });
      return json(res, 200, { access_token: accessToken, token_type: 'Bearer', expires_in: 60, id_token: idToken(code) });
    }

    if (req.method === 'GET' && url.pathname === '/userinfo') {
      const header = req.headers.authorization ?? '';
      const grant = header.startsWith('Bearer ') ? grants.get(header.slice(7)) : undefined;
      if (!grant || grant.expiresAt < clock().getTime()) {
        res.writeHead(401, { 'WWW-Authenticate': 'Bearer error="invalid_token"', 'Content-Length': 0 });
        return void res.end();
      }
      return json(res, 200, { sub: grant.person.subject, email: grant.person.email, email_verified: true, auth_time: grant.authTime });
    }

    if (req.method === 'GET' && url.pathname === '/logout') {
      const returnTo = q.get('post_logout_redirect_uri') ?? '';
      if (q.get('client_id') !== options.clientId || !signedOutUris.has(returnTo)) {
        return page(res, 400, 'Sign-out request refused', '<p>The application or the address to return to is not registered here.</p>');
      }
      const to = new URL(returnTo);
      const state = q.get('state');
      if (state) to.searchParams.set('state', state);
      return redirect(res, to.href);
    }

    return page(res, 404, 'Not found', '<p>There is nothing at that address.</p>');
  }

  const server = createServer((req, res) => {
    handle(req, res).catch(() => {
      if (res.headersSent) return res.destroy();
      json(res, 500, { error: 'server_error' });
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port, LOOPBACK, () => {
      server.off('error', reject);
      resolve();
    });
  });
  issuer = `http://${LOOPBACK}:${(server.address() as AddressInfo).port}`;

  return {
    issuer,
    allow(redirectUri, signedOutUri) {
      redirectUris.add(redirectUri);
      signedOutUris.add(signedOutUri);
    },
    setSignInAge(seconds) {
      signInAge = seconds;
    },
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        server.closeAllConnections();
      }),
  };
}
