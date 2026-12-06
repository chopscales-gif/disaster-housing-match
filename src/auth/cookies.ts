import { signInAttemptSchema, type SignInAttempt } from './identity-provider.js';

/**
 * The two cookies sign-in uses. Pure text handling: no network, no database.
 *
 *   session  the session token, for as long as the browser stays open
 *   attempt  what a sign-in in progress needs when the person comes back from
 *            the identity provider; gone after ten minutes or one use
 *
 * Both are HttpOnly (no script can read them), SameSite=Lax (not sent with
 * another site's forms or sub-requests, but sent when the identity provider
 * sends the person back), and Path=/. Over https they are also Secure and
 * carry the "__Host-" prefix, which stops any other host name from setting
 * them. Neither carries a lifetime that anything relies on: limits are
 * enforced on the server.
 */

export interface CookieNames {
  session: string;
  attempt: string;
}

/**
 * Over plain http (this machine only) the port is part of the name, because
 * browsers share cookies between ports and two screens would otherwise sign
 * each other out.
 */
export function cookieNames(origin: URL): CookieNames {
  if (origin.protocol === 'https:') return { session: '__Host-dlth_session', attempt: '__Host-dlth_signin' };
  const port = origin.port || '80';
  return { session: `dlth_session_${port}`, attempt: `dlth_signin_${port}` };
}

/** The value of one cookie. Null if it is absent, empty, or sent more than once (which a browser we set it in never does). */
export function readCookie(header: string | undefined, name: string): string | null {
  if (!header) return null;
  const values = header
    .split(';')
    .map((pair) => pair.trim())
    .filter((pair) => pair.startsWith(`${name}=`))
    .map((pair) => pair.slice(name.length + 1));
  return values.length === 1 && values[0] ? values[0] : null;
}

const VALUE = /^[A-Za-z0-9_-]+$/;

export function setCookie(name: string, value: string, options: { secure: boolean; maxAgeSeconds?: number }): string {
  if (!VALUE.test(value)) throw new Error('a cookie value must be base64url text');
  return [
    `${name}=${value}`, 'Path=/', 'HttpOnly', 'SameSite=Lax',
    ...(options.secure ? ['Secure'] : []),
    ...(options.maxAgeSeconds !== undefined ? [`Max-Age=${options.maxAgeSeconds}`] : []),
  ].join('; ');
}

export function clearCookie(name: string, options: { secure: boolean }): string {
  return [`${name}=`, 'Path=/', 'HttpOnly', 'SameSite=Lax', ...(options.secure ? ['Secure'] : []), 'Max-Age=0'].join('; ');
}

export function encodeAttempt(attempt: SignInAttempt): string {
  return Buffer.from(JSON.stringify(attempt)).toString('base64url');
}

/** The sign-in in progress, or null if the cookie is missing, unreadable or older than allowed. */
export function decodeAttempt(value: string | null, now: Date, maxMinutes: number): SignInAttempt | null {
  if (!value || value.length > 2000) return null;
  try {
    const parsed = signInAttemptSchema.safeParse(JSON.parse(Buffer.from(value, 'base64url').toString('utf8')));
    if (!parsed.success) return null;
    const age = now.getTime() - parsed.data.startedAt;
    return age >= 0 && age <= maxMinutes * 60_000 ? parsed.data : null;
  } catch {
    return null;
  }
}
