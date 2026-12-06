/**
 * How long a staff sign-in lasts. These are policy settings, not constants of
 * nature: FEMA sets the real values in its system security plan
 * (NIST SP 800-63B-4 section 5.2 requires the agency to document both limits).
 *
 * Basis for the defaults, read 2026-11-21:
 *   - SP 800-63B Revision 3 section 4.2.3 (AAL2): reauthentication "at least
 *     once per 12 hours" and after "inactivity lasting 30 minutes or longer".
 *     Both are SHALL. Revision 3 was superseded on 2025-08-01.
 *   - SP 800-63B-4 section 2.2.3 (AAL2): an overall timeout SHALL be set and
 *     "SHOULD be no more than 24 hours"; the inactivity timeout "SHOULD be no
 *     more than 1 hour".
 * The defaults are the stricter pair, so they meet both revisions whichever an
 * assessor applies.
 *
 * Section 5.1.1 of Revision 4 also says cookie expiry "SHALL NOT be relied on"
 * to enforce these limits. They are enforced on the server on every request
 * (see sessions.ts); the cookie carries no lifetime at all.
 */
export interface SessionPolicy {
  /** A session nothing has been asked of for longer than this is ended. */
  idleMinutes: number;
  /** A session is ended this long after the person proved who they are to the identity provider, however busy it has been. */
  maxHoursSinceSignIn: number;
}

export const DEFAULT_SESSION_POLICY: SessionPolicy = { idleMinutes: 30, maxHoursSinceSignIn: 12 };

/** How long a person has to finish signing in at the identity provider once they have started. */
export const SIGN_IN_ATTEMPT_MINUTES = 10;

export function assertSessionPolicy(policy: SessionPolicy): void {
  const whole = (n: number) => Number.isInteger(n) && n >= 1;
  if (!whole(policy.idleMinutes) || !whole(policy.maxHoursSinceSignIn) || policy.idleMinutes > policy.maxHoursSinceSignIn * 60) {
    throw new Error('A session policy needs whole numbers of at least 1, and an idle limit no longer than the overall limit.');
  }
}
