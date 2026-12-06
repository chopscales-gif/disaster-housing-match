import { randomBytes } from 'node:crypto';
import { SignInFailed, type Identity, type IdentityProvider, type SignInAttempt } from '../auth/identity-provider.js';

/**
 * DEMO ONLY. An identity provider that asks for no password: whoever opens
 * its page chooses one of a fixed list of made-up people and is signed in as
 * them. It exists for the hosted demo (src/demo/server.ts), where visitors
 * try every role, and must never be given to a screen anyone relies on.
 *
 * It keeps nothing in memory, so a sign-in started on one server process can
 * come back to another: the screen's sign-in cookie carries the state, and the
 * choice comes back with the same state in the address. The screens' own
 * checks (the cookie, its age, spent on first use) all still apply.
 */

export interface DemoPerson {
  subject: string;
  name: string;
  email: string;
  /** What this person does, shown on the page where they are chosen. */
  role: string;
}

export const DEMO_ISSUER = 'https://demo.invalid/no-password-sign-in';

/**
 * `chooserUrl` is the page that lists the people (served by the demo, not the
 * screen). It is sent the screen's return address and the state, and links
 * each person back to that address with the state and their subject.
 */
export function demoIdentityProvider(people: readonly DemoPerson[], chooserUrl: string): IdentityProvider {
  const bySubject = new Map(people.map((p) => [p.subject, p]));
  const random = (bytes: number) => randomBytes(bytes).toString('base64url');
  return {
    issuer: DEMO_ISSUER,
    signOutOrigin: null,
    async begin(redirectUri: string, now: Date): Promise<{ redirectTo: string; attempt: SignInAttempt }> {
      const attempt: SignInAttempt = { state: random(24), nonce: random(24), codeVerifier: random(48), startedAt: now.getTime() };
      const to = new URL(chooserUrl);
      to.searchParams.set('return', redirectUri);
      to.searchParams.set('state', attempt.state);
      return { redirectTo: to.href, attempt };
    },
    async complete(_redirectUri: string, query: URLSearchParams, attempt: SignInAttempt): Promise<Identity> {
      if (query.get('state') !== attempt.state) throw new SignInFailed('The sign-in did not match the one started in this browser.', 'demo: state mismatch');
      const person = bySubject.get(query.get('person') ?? '');
      if (!person) throw new SignInFailed('Choose one of the people on the list.', 'demo: unknown person');
      return { issuer: DEMO_ISSUER, subject: person.subject, email: person.email, name: person.name, authenticatedAt: new Date(), acr: null };
    },
    signOutUrl: () => null,
  };
}
