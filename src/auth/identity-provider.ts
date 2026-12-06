import { createPrivateKey, webcrypto } from 'node:crypto';
import * as oidc from 'openid-client';
import { z } from 'zod';

/**
 * Sign-in through an outside identity provider, using OpenID Connect
 * (authorization code flow with PKCE, state and nonce).
 *
 * This system never sees or stores a password. The identity provider proves
 * who the person is, and how strongly; we take from it an issuer, a subject
 * and the time of sign-in, and nothing it says decides what the person may do
 * (see sessions.ts: access is a grant an administrator made).
 *
 * The protocol itself is the openid-client library's work, whose author has
 * certified it against the OpenID Foundation's relying-party test suite.
 * Nothing here checks a signature by hand. The library is told to check the
 * identity token's signature against the provider's published keys; left to
 * itself it would trust a token because it arrived over TLS from the token
 * endpoint, which the standard allows and this system does not rely on.
 */

export interface IdentityProviderOptions {
  /** The provider's issuer address. Must be https, except on this machine. */
  issuer: string;
  /** The identifier the provider gave this application. */
  clientId: string;
  /**
   * This application's private key (PEM, RSA), whose public half is registered
   * with the provider. With it the application proves itself to the provider
   * (private_key_jwt). Without it the application is a public client and PKCE
   * alone ties the code to this sign-in.
   */
  privateKeyPem?: string;
  /** Asked for in every request. Defaults to "openid email". */
  scope?: string;
  /** Assurance levels to ask the provider for (acr_values), if it needs to be told. */
  requestAcr?: readonly string[];
  /** If given, a sign-in is refused unless the provider says it met one of these levels (the acr claim). */
  acceptAcr?: readonly string[];
  /** A value for the prompt parameter, for a provider that requires one. */
  prompt?: string;
  /** A sign-in at the provider older than this is refused, and the provider is asked not to offer one. */
  maxSignInAgeSeconds: number;
  /**
   * For a provider whose identity token does not say when the person signed
   * in, and whose userinfo endpoint does. Login.gov is one: its documented
   * identity token claims leave out auth_time, its userinfo response carries
   * it, and it documents no max_age parameter
   * (developers.login.gov/oidc/token and /oidc/user-info, read 2026-11-23).
   * With this set, max_age is not sent, the time is read from userinfo for the
   * same subject, and its age is checked here instead of by the library.
   */
  authTimeFromUserInfo?: boolean;
}

/** What the browser carries between starting a sign-in and coming back from the provider. */
export const signInAttemptSchema = z.strictObject({
  state: z.string().min(22).max(200),
  nonce: z.string().min(22).max(200),
  codeVerifier: z.string().min(43).max(128),
  startedAt: z.number().int().positive(),
});
export type SignInAttempt = z.infer<typeof signInAttemptSchema>;

/** Who the provider says signed in. */
export interface Identity {
  issuer: string;
  subject: string;
  /** Shown to an administrator deciding whether to grant access. Never used to decide anything. */
  email: string | null;
  name: string | null;
  authenticatedAt: Date;
  acr: string | null;
}

/** A sign-in that did not complete. The message is safe to show the person. */
export class SignInFailed extends Error {
  /** A short technical account for the audit log. Holds nothing secret. */
  readonly detail: string;
  constructor(message: string, detail: string) {
    super(message);
    this.detail = detail;
  }
}

export interface IdentityProvider {
  readonly issuer: string;
  /** Where the provider's own sign-out page is, if it has one. */
  readonly signOutOrigin: string | null;
  begin(redirectUri: string, now: Date): Promise<{ redirectTo: string; attempt: SignInAttempt }>;
  /** `query` is the query string the provider sent the browser back with. */
  complete(redirectUri: string, query: URLSearchParams, attempt: SignInAttempt): Promise<Identity>;
  /** The address that ends the person's session at the provider, or null if it offers none. */
  signOutUrl(returnTo: string): string | null;
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', '[::1]', 'localhost']);

/** True for an address that never leaves this machine. */
export function isLoopback(url: URL): boolean {
  return LOOPBACK_HOSTS.has(url.hostname);
}

async function importPrivateKey(pem: string): Promise<webcrypto.CryptoKey> {
  const key = createPrivateKey(pem);
  if (key.asymmetricKeyType !== 'rsa' || (key.asymmetricKeyDetails?.modulusLength ?? 0) < 2048) {
    throw new Error('The application key must be an RSA key of at least 2048 bits.');
  }
  return webcrypto.subtle.importKey('pkcs8', key.export({ type: 'pkcs8', format: 'der' }), { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
}

/** Reads the provider's published configuration and returns a way to sign people in through it. */
export async function connectIdentityProvider(options: IdentityProviderOptions): Promise<IdentityProvider> {
  const issuer = new URL(options.issuer);
  const local = issuer.protocol === 'http:' && isLoopback(issuer);
  if (issuer.protocol !== 'https:' && !local) throw new Error('The identity provider must be reached over https.');
  if (!options.clientId.trim()) throw new Error('A client id is required.');
  if (!Number.isInteger(options.maxSignInAgeSeconds) || options.maxSignInAgeSeconds < 1) throw new Error('maxSignInAgeSeconds must be a whole number of seconds.');
  const scope = options.scope ?? 'openid email';
  if (!scope.split(' ').includes('openid')) throw new Error('The scope must include "openid".');

  const clientAuth = options.privateKeyPem ? oidc.PrivateKeyJwt(await importPrivateKey(options.privateKeyPem)) : oidc.None();
  const config = await oidc.discovery(issuer, options.clientId, undefined, clientAuth, {
    timeout: 10,
    ...(local ? { execute: [oidc.allowInsecureRequests] } : {}),
  });
  oidc.enableNonRepudiationChecks(config);
  const server = config.serverMetadata();
  if (!server.authorization_endpoint || !server.token_endpoint || !server.jwks_uri) {
    throw new Error('The identity provider does not publish the addresses sign-in needs.');
  }
  const methods = server.code_challenge_methods_supported;
  if (methods && !methods.includes('S256')) throw new Error('The identity provider does not support PKCE with S256.');
  const fromUserInfo = options.authTimeFromUserInfo === true;
  if (fromUserInfo && !server.userinfo_endpoint) throw new Error('The identity provider publishes no userinfo endpoint, so the time of sign-in cannot be read from it.');
  const endSession = server.end_session_endpoint ? new URL(server.end_session_endpoint) : null;

  return {
    issuer: server.issuer,
    signOutOrigin: endSession ? endSession.origin : null,

    async begin(redirectUri, now) {
      const attempt: SignInAttempt = {
        state: oidc.randomState(), nonce: oidc.randomNonce(), codeVerifier: oidc.randomPKCECodeVerifier(), startedAt: now.getTime(),
      };
      const url = oidc.buildAuthorizationUrl(config, {
        redirect_uri: redirectUri,
        scope,
        state: attempt.state,
        nonce: attempt.nonce,
        code_challenge: await oidc.calculatePKCECodeChallenge(attempt.codeVerifier),
        code_challenge_method: 'S256',
        ...(fromUserInfo ? {} : { max_age: String(options.maxSignInAgeSeconds) }),
        ...(options.requestAcr?.length ? { acr_values: options.requestAcr.join(' ') } : {}),
        ...(options.prompt ? { prompt: options.prompt } : {}),
      });
      return { redirectTo: url.href, attempt };
    },

    async complete(redirectUri, query, attempt) {
      // The address is rebuilt from what we registered, never from what the request claims to be for.
      const current = new URL(redirectUri);
      current.search = query.toString();
      let claims: oidc.IDToken | undefined;
      let accessToken = '';
      try {
        const tokens = await oidc.authorizationCodeGrant(config, current, {
          pkceCodeVerifier: attempt.codeVerifier,
          expectedState: attempt.state,
          expectedNonce: attempt.nonce,
          idTokenExpected: true,
          // Requires the time of sign-in to be stated and to be recent enough. Checked below instead when it comes from userinfo.
          ...(fromUserInfo ? {} : { maxAge: options.maxSignInAgeSeconds }),
        });
        claims = tokens.claims();
        accessToken = tokens.access_token;
      } catch (error) {
        const code = typeof (error as { code?: unknown }).code === 'string' ? (error as { code: string }).code : 'unknown';
        // The provider's error code can be whatever the address the browser came back on says. Only the shape of a real code is kept.
        const claimed = (error as { error?: unknown }).error;
        const said = typeof claimed === 'string' ? ` (${/^[a-z_]{1,40}$/.test(claimed) ? claimed : 'other'})` : '';
        throw new SignInFailed('The identity provider did not confirm the sign-in.', `${code}${said}`);
      }
      if (!claims || typeof claims.sub !== 'string' || !claims.sub || claims.sub.length > 255) {
        throw new SignInFailed('The identity provider did not confirm the sign-in.', 'no usable subject');
      }
      let authTime = claims.auth_time;
      if (fromUserInfo) {
        let info: oidc.UserInfoResponse;
        try {
          // The library refuses a response about anyone but the subject of the identity token.
          info = await oidc.fetchUserInfo(config, accessToken, claims.sub);
        } catch (error) {
          const code = typeof (error as { code?: unknown }).code === 'string' ? (error as { code: string }).code : 'unknown';
          throw new SignInFailed('The identity provider did not say when you signed in.', `userinfo ${code}`);
        }
        authTime = info['auth_time'] as number | undefined;
      }
      if (typeof authTime !== 'number' || !Number.isInteger(authTime)) throw new SignInFailed('The identity provider did not say when you signed in.', 'no auth_time');
      if (fromUserInfo && Date.now() / 1000 - authTime > options.maxSignInAgeSeconds) {
        throw new SignInFailed('You signed in at the identity provider too long ago. Sign out there, then start again.', 'auth_time older than allowed');
      }
      const acr = typeof claims['acr'] === 'string' ? claims['acr'] : null;
      if (options.acceptAcr?.length && (acr === null || !options.acceptAcr.includes(acr))) {
        throw new SignInFailed('The sign-in was not as strong as this screen requires.', `acr ${acr === null ? 'not stated' : JSON.stringify(acr.slice(0, 200))}`);
      }
      const text = (value: unknown) => (typeof value === 'string' && value.trim() ? value.trim().slice(0, 320) : null);
      return {
        issuer: claims.iss, subject: claims.sub, email: text(claims['email']), name: text(claims['name']),
        authenticatedAt: new Date(authTime * 1000), acr,
      };
    },

    signOutUrl(returnTo) {
      if (!endSession) return null;
      return oidc.buildEndSessionUrl(config, { post_logout_redirect_uri: returnTo, state: oidc.randomState() }).href;
    },
  };
}
