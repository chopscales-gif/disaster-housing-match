import { hashSessionToken, newSessionToken } from '../auth/sessions.js';
import type { SessionPolicy } from '../auth/policy.js';
import { findOrCreateEntryAccount } from '../intake/store.js';
import { audit, type DisasterSession } from '../registry/repository.js';

/**
 * Owners' accounts and the sessions their browsers hold on the owner screen.
 * Every function here runs inside withDisaster(), so it sees one disaster.
 *
 * An owner's account is an entry account (migration 019): the identity
 * provider's issuer and its identifier for the person, nothing more. It is
 * made the first time the person signs in or enters a unit. Unlike staff, an
 * owner needs no grant. What each owner may change is decided by intake's
 * account rule, not here.
 *
 * Sessions work as staff sessions do (src/auth/sessions.ts): a random token in
 * the browser, its SHA-256 here, both time limits worked out on every request.
 */

export type OwnerSessionEnd = 'signed_out' | 'idle' | 'expired' | 'replaced';

export interface OwnerAccount {
  id: string;
  issuer: string;
  subject: string;
}

export interface OpenOwnerSession {
  id: string;
  account: OwnerAccount;
}

export type OwnerSessionCheck =
  | { ok: true; session: OpenOwnerSession }
  | { ok: false; reason: OwnerSessionEnd | 'unknown'; already?: { sessionId: string; accountId: string } };

/**
 * What an owner's actions are recorded under. The account id only: the audit
 * log holds no name, email or identifier of an owner, as it holds no
 * landlord's contact details (src/intake/store.ts).
 */
export function ownerActor(accountId: string): string {
  return `owner (entry account ${accountId})`;
}

/** The account for this identity, made if it does not exist yet. */
export async function ownerAccountFor(s: DisasterSession, who: { issuer: string; subject: string }): Promise<OwnerAccount> {
  const id = await findOrCreateEntryAccount(s, who);
  return { id, issuer: who.issuer, subject: who.subject };
}

/** Starts a session for an owner who has just signed in, and returns the token for their browser. */
export async function startOwnerSession(s: DisasterSession, account: OwnerAccount, authenticatedAt: Date, now: Date): Promise<string> {
  const token = newSessionToken();
  const inserted = await s.client.query<{ id: string }>(
    `INSERT INTO owner_sessions (disaster_id, entry_account_id, token_sha256, authenticated_at, started_at, last_used_at)
     VALUES ($1, $2, $3, $4, $5, $5) RETURNING id`,
    [s.disasterId, account.id, hashSessionToken(token), authenticatedAt, now],
  );
  await audit(s, 'owner_auth.signed_in', 'owner_session', inserted.rows[0]!.id, { accountId: account.id, authenticatedAt: authenticatedAt.toISOString() });
  return token;
}

/**
 * Decides whether the session this token belongs to still stands, and if so
 * marks it as used now. A session past either limit is ended here.
 */
export async function useOwnerSession(s: DisasterSession, token: string, now: Date, policy: SessionPolicy): Promise<OwnerSessionCheck> {
  const found = await s.client.query<{
    id: string; authenticated_at: Date; last_used_at: Date; end_reason: OwnerSessionEnd | null; account_id: string; issuer: string; subject: string;
  }>(
    `SELECT t.id, t.authenticated_at, t.last_used_at, t.end_reason, a.id AS account_id, a.issuer, a.subject
       FROM owner_sessions t JOIN entry_accounts a ON a.id = t.entry_account_id AND a.disaster_id = t.disaster_id
      WHERE t.token_sha256 = $1 AND t.disaster_id = $2
        FOR UPDATE OF t`,
    [hashSessionToken(token), s.disasterId],
  );
  const row = found.rows[0];
  if (!row) return { ok: false, reason: 'unknown' };
  if (row.end_reason) return { ok: false, reason: row.end_reason, already: { sessionId: row.id, accountId: row.account_id } };
  const reason: OwnerSessionEnd | null =
    now.getTime() - row.authenticated_at.getTime() > policy.maxHoursSinceSignIn * 3_600_000 ? 'expired'
    : now.getTime() - row.last_used_at.getTime() > policy.idleMinutes * 60_000 ? 'idle'
    : null;
  if (reason) {
    await endOwnerSession(s, { id: row.id, accountId: row.account_id }, reason, now);
    return { ok: false, reason };
  }
  await s.client.query('UPDATE owner_sessions SET last_used_at = GREATEST(last_used_at, $2) WHERE id = $1', [row.id, now]);
  return { ok: true, session: { id: row.id, account: { id: row.account_id, issuer: row.issuer, subject: row.subject } } };
}

/** Ends an open session. Ending one that has already ended changes nothing. */
export async function endOwnerSession(s: DisasterSession, session: { id: string; accountId: string }, reason: OwnerSessionEnd, now: Date): Promise<void> {
  const ended = await s.client.query(
    'UPDATE owner_sessions SET ended_at = GREATEST(last_used_at, $2), end_reason = $3 WHERE id = $1 AND ended_at IS NULL',
    [session.id, now, reason],
  );
  if (ended.rowCount) await audit(s, 'owner_auth.session_ended', 'owner_session', session.id, { accountId: session.accountId, reason });
}
