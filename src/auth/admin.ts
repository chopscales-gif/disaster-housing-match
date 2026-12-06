import type pg from 'pg';
import { z } from 'zod';
import { ALL_ROLES, type AnyRole } from './sessions.js';

/**
 * Giving and taking away access. These run on the owner's login, not the
 * login a screen runs under: the application role can read accounts and
 * grants and cannot change them (db/migrations/014_staff_sign_in.sql).
 *
 * An account is named by what the identity provider calls the person (issuer
 * and subject), never by an email address. An email can be reassigned or
 * unverified; the subject is the provider's own fixed name for one person.
 */

const grantSchema = z.strictObject({
  disasterId: z.uuid(),
  issuer: z.string().trim().min(1).max(500),
  subject: z.string().trim().min(1).max(255),
  displayName: z.string().trim().min(1).max(200),
  role: z.enum(ALL_ROLES),
  /** The administrator doing this. Recorded with the grant. */
  by: z.string().trim().min(1).max(200),
});
export type GrantInput = z.input<typeof grantSchema>;

export interface GrantResult {
  accountId: string;
  /** False when the account already existed. Its name on record is then left as it was. */
  accountCreated: boolean;
  /** False when the account already had this access. */
  granted: boolean;
  displayName: string;
}

async function inTransaction<T>(owner: pg.Pool, work: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await owner.connect();
  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/** The name is the administrator's word. The database login they were on is added to every entry, and is not. */
const record = (client: pg.PoolClient, disasterId: string, by: string, action: string, entity: 'staff_account' | 'staff_session', entityId: string, detail: object) =>
  client.query(
    `INSERT INTO audit_log (disaster_id, actor, action, entity, entity_id, detail)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb || jsonb_build_object('databaseLogin', session_user::text))`,
    [disasterId, `administrator: ${by}`, action, entity, entityId, JSON.stringify(detail)],
  );

/** Gives a person access to one disaster, creating their account if this is the first time they are named. */
export async function grantAccess(owner: pg.Pool, input: GrantInput): Promise<GrantResult> {
  const g = grantSchema.parse(input);
  return inTransaction(owner, async (client) => {
    const made = await client.query<{ id: string }>(
      `INSERT INTO staff_accounts (issuer, subject, display_name, created_by) VALUES ($1, $2, $3, $4)
       ON CONFLICT (issuer, subject) DO NOTHING RETURNING id`,
      [g.issuer, g.subject, g.displayName, g.by],
    );
    const account = await client.query<{ id: string; display_name: string }>(
      'SELECT id, display_name FROM staff_accounts WHERE issuer = $1 AND subject = $2 FOR UPDATE', [g.issuer, g.subject],
    );
    const { id: accountId, display_name: displayName } = account.rows[0]!;
    const granted = await client.query(
      `INSERT INTO staff_grants (disaster_id, account_id, role, granted_by) VALUES ($1, $2, $3, $4)
       ON CONFLICT (disaster_id, account_id, role) WHERE revoked_at IS NULL DO NOTHING`,
      [g.disasterId, accountId, g.role, g.by],
    );
    if (granted.rowCount) await record(client, g.disasterId, g.by, 'auth.access_granted', 'staff_account', accountId, { issuer: g.issuer, subject: g.subject, role: g.role, displayName });
    return { accountId, accountCreated: made.rowCount === 1, granted: granted.rowCount === 1, displayName };
  });
}

/** Takes away an account's access to one disaster, every role it holds there, and ends its open sessions there. Returns how many grants were ended. */
export async function revokeAccess(owner: pg.Pool, input: { disasterId: string; accountId: string; by: string }): Promise<number> {
  const r = z.strictObject({ disasterId: z.uuid(), accountId: z.uuid(), by: z.string().trim().min(1).max(200) }).parse(input);
  return inTransaction(owner, async (client) => {
    const revoked = await client.query(
      'UPDATE staff_grants SET revoked_at = now(), revoked_by = $3 WHERE disaster_id = $1 AND account_id = $2 AND revoked_at IS NULL',
      [r.disasterId, r.accountId, r.by],
    );
    if (!revoked.rowCount) return 0;
    const ended = await client.query<{ id: string }>(
      `UPDATE staff_sessions SET ended_at = GREATEST(last_used_at, now()), end_reason = 'revoked'
        WHERE disaster_id = $1 AND account_id = $2 AND ended_at IS NULL RETURNING id`,
      [r.disasterId, r.accountId],
    );
    await record(client, r.disasterId, r.by, 'auth.access_revoked', 'staff_account', r.accountId, { grantsEnded: revoked.rowCount, sessionsEnded: ended.rows.length });
    for (const session of ended.rows) {
      await record(client, r.disasterId, r.by, 'auth.session_ended', 'staff_session', String(session.id), { accountId: r.accountId, reason: 'revoked' });
    }
    return revoked.rowCount;
  });
}

export interface AccessEntry {
  accountId: string; issuer: string; subject: string; displayName: string; role: AnyRole;
  grantedBy: string; grantedLogin: string; grantedAt: Date; revokedBy: string | null; revokedLogin: string | null; revokedAt: Date | null;
}

export interface RefusedSignIn {
  at: Date; issuer: string | null; subject: string | null; email: string | null; name: string | null; reason: string;
}

/** Everyone who has or had access to a disaster, and the latest sign-ins it turned away. */
export async function listAccess(owner: pg.Pool, disasterId: string): Promise<{ access: AccessEntry[]; refused: RefusedSignIn[] }> {
  const access = await owner.query<{
    account_id: string; issuer: string; subject: string; display_name: string; role: AnyRole;
    granted_by: string; granted_login: string; granted_at: Date; revoked_by: string | null; revoked_login: string | null; revoked_at: Date | null;
  }>(
    `SELECT a.id AS account_id, a.issuer, a.subject, a.display_name, g.role, g.granted_by, g.granted_login, g.granted_at, g.revoked_by, g.revoked_login, g.revoked_at
       FROM staff_grants g JOIN staff_accounts a ON a.id = g.account_id
      WHERE g.disaster_id = $1 ORDER BY g.revoked_at IS NOT NULL, a.display_name, g.id`,
    [disasterId],
  );
  const refused = await owner.query<{ at: Date; detail: Record<string, unknown> }>(
    `SELECT at, detail FROM audit_log WHERE disaster_id = $1 AND action = 'auth.sign_in_refused' ORDER BY id DESC LIMIT 20`,
    [disasterId],
  );
  const text = (value: unknown) => (typeof value === 'string' ? value : null);
  return {
    access: access.rows.map((r) => ({
      accountId: r.account_id, issuer: r.issuer, subject: r.subject, displayName: r.display_name, role: r.role,
      grantedBy: r.granted_by, grantedLogin: r.granted_login, grantedAt: r.granted_at, revokedBy: r.revoked_by, revokedLogin: r.revoked_login, revokedAt: r.revoked_at,
    })),
    refused: refused.rows.map((r) => ({
      at: r.at, issuer: text(r.detail['issuer']), subject: text(r.detail['subject']), email: text(r.detail['email']), name: text(r.detail['name']),
      reason: text(r.detail['reason']) ?? '',
    })),
  };
}
