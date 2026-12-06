import { createHash, createHmac, randomBytes } from 'node:crypto';
import { audit, type DisasterSession } from '../registry/repository.js';
import type { SessionPolicy } from './policy.js';

/**
 * Staff accounts and the sessions their browsers hold. Every function here
 * runs inside withDisaster(), so it sees one disaster and nothing else.
 *
 * A session is a random token in the browser and a row here holding only the
 * token's SHA-256. Whether a session still stands is worked out on every
 * request from the policy in force now, not from a date fixed when it began,
 * so tightening the policy reaches sessions that are already open.
 */

/**
 * What a person may do on a disaster. A reviewer decides what enters the
 * inventory; a caseworker decides which household a unit is held for. One
 * person may hold both, each by its own grant.
 */
export const STAFF_ROLES = ['reviewer', 'caseworker'] as const;
export type StaffRole = (typeof STAFF_ROLES)[number];

/**
 * Which screen a session belongs to (migration 029). The staff screen counts
 * only the reviewer and caseworker roles; the administrator screen only the
 * administrator role. A session begun on one is never accepted by the other.
 */
export type Screen = 'staff' | 'admin';
/** Every role a grant can carry. Administrator is given only on the owner's login (npm run auth:grant). */
export const ALL_ROLES = ['reviewer', 'caseworker', 'administrator'] as const;
export type AnyRole = (typeof ALL_ROLES)[number];
export const SCREEN_ROLES: Readonly<Record<Screen, readonly AnyRole[]>> = { staff: STAFF_ROLES, admin: ['administrator'] };
export type SessionEnd = 'signed_out' | 'idle' | 'expired' | 'revoked' | 'replaced';

export interface StaffAccount {
  id: string;
  issuer: string;
  subject: string;
  displayName: string;
  /** Every role the account holds on this disaster now that counts on this screen, in alphabetical order. Never empty. */
  roles: StaffRole[];
}

export interface OpenSession {
  id: string;
  account: StaffAccount;
}

/** 256 random bits. Guessing one is not a practical attack. */
export function newSessionToken(): string {
  return randomBytes(32).toString('base64url');
}

export function hashSessionToken(token: string): Buffer {
  return createHash('sha256').update(token).digest();
}

/**
 * The token a session's forms carry, so another site cannot submit one. It is
 * worked out from the session token and cannot be turned back into it, so a
 * page that leaks shows nothing that signs anyone in.
 */
export function formTokenFor(sessionToken: string): string {
  return createHmac('sha256', sessionToken).update('dlth form token v1').digest('base64url');
}

/**
 * The name a signed-in person's decisions are recorded under: the name an
 * administrator gave the account, and the account's id, which never changes
 * and tells two people with the same name apart.
 */
export function actorFor(account: { id: string; displayName: string }): string {
  return `${account.displayName} (staff ${account.id})`;
}

/** The account this identity provider's subject has, if it has a standing grant on this disaster. */
export async function findGrantedAccount(s: DisasterSession, issuer: string, subject: string, screen: Screen = 'staff'): Promise<StaffAccount | null> {
  const result = await s.client.query<{ id: string; issuer: string; subject: string; display_name: string; roles: StaffRole[] }>(
    `SELECT a.id, a.issuer, a.subject, a.display_name, array_agg(g.role ORDER BY g.role) AS roles
       FROM staff_accounts a
       JOIN staff_grants g ON g.account_id = a.id AND g.disaster_id = $1 AND g.revoked_at IS NULL AND g.role = ANY ($4::text[])
      WHERE a.issuer = $2 AND a.subject = $3
      GROUP BY a.id`,
    [s.disasterId, issuer, subject, SCREEN_ROLES[screen]],
  );
  const row = result.rows[0];
  return row ? { id: row.id, issuer: row.issuer, subject: row.subject, displayName: row.display_name, roles: row.roles } : null;
}

/** Starts a session for an account that has just signed in, and returns the token for its browser. */
export async function startSession(s: DisasterSession, account: StaffAccount, authenticatedAt: Date, now: Date, screen: Screen = 'staff'): Promise<string> {
  const token = newSessionToken();
  const inserted = await s.client.query<{ id: string }>(
    `INSERT INTO staff_sessions (disaster_id, account_id, token_sha256, authenticated_at, started_at, last_used_at, screen)
     VALUES ($1, $2, $3, $4, $5, $5, $6) RETURNING id`,
    [s.disasterId, account.id, hashSessionToken(token), authenticatedAt, now, screen],
  );
  await audit(s, 'auth.signed_in', 'staff_session', inserted.rows[0]!.id, {
    accountId: account.id, issuer: account.issuer, subject: account.subject, roles: account.roles, authenticatedAt: authenticatedAt.toISOString(), screen,
  });
  return token;
}

export type SessionCheck =
  | { ok: true; session: OpenSession }
  /** `already` is set when the session had ended before this request, which a browser that was told to drop its cookie should not be sending. */
  | { ok: false; reason: SessionEnd | 'unknown'; already?: { sessionId: string; accountId: string } };

/**
 * Decides whether the session this token belongs to still stands, and if so
 * marks it as used now. A session past either limit, or whose account has lost
 * every grant, is ended here and stays ended. The roles returned are the ones
 * held now, so a role given or taken away reaches a session that is open.
 */
export async function useSession(s: DisasterSession, token: string, now: Date, policy: SessionPolicy, screen: Screen = 'staff'): Promise<SessionCheck> {
  const found = await s.client.query<{
    id: string; authenticated_at: Date; last_used_at: Date; end_reason: SessionEnd | null;
    account_id: string; issuer: string; subject: string; display_name: string; roles: StaffRole[];
  }>(
    `SELECT t.id, t.authenticated_at, t.last_used_at, t.end_reason,
            a.id AS account_id, a.issuer, a.subject, a.display_name,
            ARRAY(SELECT g.role FROM staff_grants g
                   WHERE g.account_id = t.account_id AND g.disaster_id = t.disaster_id AND g.revoked_at IS NULL AND g.role = ANY ($4::text[])
                   ORDER BY g.role) AS roles
       FROM staff_sessions t JOIN staff_accounts a ON a.id = t.account_id
      WHERE t.token_sha256 = $1 AND t.disaster_id = $2 AND t.screen = $3
        FOR UPDATE OF t`,
    [hashSessionToken(token), s.disasterId, screen, SCREEN_ROLES[screen]],
  );
  const row = found.rows[0];
  if (!row) return { ok: false, reason: 'unknown' };
  if (row.end_reason) return { ok: false, reason: row.end_reason, already: { sessionId: row.id, accountId: row.account_id } };

  const reason: SessionEnd | null =
    row.roles.length === 0 ? 'revoked'
    : now.getTime() - row.authenticated_at.getTime() > policy.maxHoursSinceSignIn * 3_600_000 ? 'expired'
    : now.getTime() - row.last_used_at.getTime() > policy.idleMinutes * 60_000 ? 'idle'
    : null;
  if (reason) {
    await endSession(s, { id: row.id, accountId: row.account_id }, reason, now);
    return { ok: false, reason };
  }
  await s.client.query('UPDATE staff_sessions SET last_used_at = GREATEST(last_used_at, $2) WHERE id = $1', [row.id, now]);
  return {
    ok: true,
    session: { id: row.id, account: { id: row.account_id, issuer: row.issuer, subject: row.subject, displayName: row.display_name, roles: row.roles } },
  };
}

/** Ends an open session. Ending one that has already ended changes nothing. */
export async function endSession(s: DisasterSession, session: { id: string; accountId: string }, reason: SessionEnd, now: Date): Promise<void> {
  const ended = await s.client.query(
    'UPDATE staff_sessions SET ended_at = GREATEST(last_used_at, $2), end_reason = $3 WHERE id = $1 AND ended_at IS NULL',
    [session.id, now, reason],
  );
  if (ended.rowCount) await audit(s, 'auth.session_ended', 'staff_session', session.id, { accountId: session.accountId, reason });
}
