import { describe, expect, it } from 'vitest';
import { clearCookie, cookieNames, decodeAttempt, encodeAttempt, readCookie, setCookie } from '../../../src/auth/cookies.js';
import { isLoopback, type SignInAttempt } from '../../../src/auth/identity-provider.js';
import { assertSessionPolicy, DEFAULT_SESSION_POLICY } from '../../../src/auth/policy.js';
import { actorFor, formTokenFor, hashSessionToken, newSessionToken } from '../../../src/auth/sessions.js';

describe('cookie names', () => {
  it('carry the __Host- prefix over https', () => {
    expect(cookieNames(new URL('https://review.example.gov'))).toEqual({ session: '__Host-dlth_session', attempt: '__Host-dlth_signin' });
  });

  it('carry the port over plain http, so two local screens do not share a cookie', () => {
    expect(cookieNames(new URL('http://127.0.0.1:54480'))).toEqual({ session: 'dlth_session_54480', attempt: 'dlth_signin_54480' });
    expect(cookieNames(new URL('http://127.0.0.1')).session).toBe('dlth_session_80');
  });
});

describe('reading a cookie', () => {
  it('finds one by its exact name', () => {
    expect(readCookie('a=1; dlth_session_1=abc; b=2', 'dlth_session_1')).toBe('abc');
    expect(readCookie('dlth_session_10=abc', 'dlth_session_1')).toBeNull();
    expect(readCookie('xdlth_session_1=abc', 'dlth_session_1')).toBeNull();
  });

  it('gives nothing when the cookie is absent, empty or sent twice', () => {
    expect(readCookie(undefined, 's')).toBeNull();
    expect(readCookie('', 's')).toBeNull();
    expect(readCookie('s=', 's')).toBeNull();
    expect(readCookie('s=one; s=two', 's')).toBeNull();
  });
});

describe('setting a cookie', () => {
  it('is always HttpOnly, SameSite=Lax and for the whole site, and Secure when asked', () => {
    expect(setCookie('n', 'abc_-9', { secure: false })).toBe('n=abc_-9; Path=/; HttpOnly; SameSite=Lax');
    expect(setCookie('n', 'abc', { secure: true, maxAgeSeconds: 600 })).toBe('n=abc; Path=/; HttpOnly; SameSite=Lax; Secure; Max-Age=600');
    expect(clearCookie('n', { secure: true })).toBe('n=; Path=/; HttpOnly; SameSite=Lax; Secure; Max-Age=0');
  });

  it('refuses a value that could add attributes or a second cookie', () => {
    for (const bad of ['', 'a;b', 'a b', 'a\r\nSet-Cookie: x=1', 'a=b', 'a,b']) {
      expect(() => setCookie('n', bad, { secure: true }), JSON.stringify(bad)).toThrow();
    }
  });
});

describe('the sign-in in progress', () => {
  const now = new Date('2026-11-22T12:00:00Z');
  const attempt: SignInAttempt = { state: 's'.repeat(43), nonce: 'n'.repeat(43), codeVerifier: 'v'.repeat(43), startedAt: now.getTime() };

  it('comes back as it went', () => {
    expect(decodeAttempt(encodeAttempt(attempt), now, 10)).toEqual(attempt);
    expect(decodeAttempt(encodeAttempt(attempt), new Date(now.getTime() + 10 * 60_000), 10)).toEqual(attempt);
  });

  it('is not accepted once it is older than allowed, or dated in the future', () => {
    expect(decodeAttempt(encodeAttempt(attempt), new Date(now.getTime() + 10 * 60_000 + 1), 10)).toBeNull();
    expect(decodeAttempt(encodeAttempt(attempt), new Date(now.getTime() - 1), 10)).toBeNull();
  });

  it('is not accepted when it is missing, unreadable, incomplete, padded with extras or too long', () => {
    const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
    expect(decodeAttempt(null, now, 10)).toBeNull();
    expect(decodeAttempt('', now, 10)).toBeNull();
    expect(decodeAttempt('not json at all', now, 10)).toBeNull();
    expect(decodeAttempt(encode('text'), now, 10)).toBeNull();
    expect(decodeAttempt(encode({ ...attempt, state: 'short' }), now, 10)).toBeNull();
    expect(decodeAttempt(encode({ ...attempt, codeVerifier: 'v'.repeat(42) }), now, 10)).toBeNull();
    expect(decodeAttempt(encode({ ...attempt, startedAt: String(attempt.startedAt) }), now, 10)).toBeNull();
    expect(decodeAttempt(encode({ ...attempt, extra: true }), now, 10)).toBeNull();
    const { nonce: _nonce, ...withoutNonce } = attempt;
    expect(decodeAttempt(encode(withoutNonce), now, 10)).toBeNull();
    expect(decodeAttempt('A'.repeat(2001), now, 10)).toBeNull();
  });
});

describe('session limits', () => {
  it('default to thirty minutes unused and twelve hours since sign-in', () => {
    expect(DEFAULT_SESSION_POLICY).toEqual({ idleMinutes: 30, maxHoursSinceSignIn: 12 });
    expect(() => assertSessionPolicy(DEFAULT_SESSION_POLICY)).not.toThrow();
    expect(() => assertSessionPolicy({ idleMinutes: 60, maxHoursSinceSignIn: 1 })).not.toThrow();
  });

  it('must be whole, at least one, and the idle limit no longer than the overall one', () => {
    for (const bad of [
      { idleMinutes: 0, maxHoursSinceSignIn: 12 }, { idleMinutes: 30, maxHoursSinceSignIn: 0 }, { idleMinutes: 1.5, maxHoursSinceSignIn: 12 },
      { idleMinutes: 30, maxHoursSinceSignIn: 0.5 }, { idleMinutes: -5, maxHoursSinceSignIn: 12 }, { idleMinutes: 61, maxHoursSinceSignIn: 1 },
      { idleMinutes: Number.NaN, maxHoursSinceSignIn: 12 }, { idleMinutes: 30, maxHoursSinceSignIn: Number.POSITIVE_INFINITY },
    ]) {
      expect(() => assertSessionPolicy(bad), JSON.stringify(bad)).toThrow(/session policy/);
    }
  });
});

describe('session tokens', () => {
  it('are 256 random bits in text a cookie can carry, and never the same twice', () => {
    const tokens = new Set(Array.from({ length: 200 }, newSessionToken));
    expect(tokens.size).toBe(200);
    for (const token of tokens) expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it('are stored as their SHA-256', () => {
    expect(hashSessionToken('abc').toString('hex')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  });

  it("give each session its own form token, which does not contain the session token", () => {
    const a = newSessionToken();
    const b = newSessionToken();
    expect(formTokenFor(a)).toBe(formTokenFor(a));
    expect(formTokenFor(a)).not.toBe(formTokenFor(b));
    expect(formTokenFor(a)).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(formTokenFor(a)).not.toBe(a);
  });
});

describe('the name decisions are recorded under', () => {
  it('is the name the administrator gave and the account id', () => {
    expect(actorFor({ id: '5b1f6a52-6d0e-4d54-9f0b-0f6f1f1b7c11', displayName: 'Pat Example' })).toBe('Pat Example (staff 5b1f6a52-6d0e-4d54-9f0b-0f6f1f1b7c11)');
  });
});

describe('an address on this machine', () => {
  it('is 127.0.0.1, ::1 or localhost, and nothing that merely looks like them', () => {
    for (const yes of ['http://127.0.0.1:8080', 'http://[::1]:1', 'http://localhost']) expect(isLoopback(new URL(yes)), yes).toBe(true);
    for (const no of ['http://127.0.0.1.example.com', 'http://localhost.example.com', 'http://10.0.0.1', 'http://0.0.0.0', 'http://example.com']) expect(isLoopback(new URL(no)), no).toBe(false);
  });
});
