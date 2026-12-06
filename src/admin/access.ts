import type pg from 'pg';
import { z } from 'zod';
import { STAFF_ROLES, type AnyRole, type StaffRole } from '../auth/sessions.js';
import { audit, type DisasterSession } from '../registry/repository.js';

/**
 * What the administrator screen does to access, as the dlth_admin role
 * (migration 029). Every change goes through admin_grant_role or
 * admin_revoke_role, which confine it to the disaster set for the
 * transaction and to the reviewer and caseworker roles.
 */

/**
 * Like withDisaster, as the administrator role: one transaction, one
 * disaster, one actor. The role reads accounts, grants and sessions and
 * nothing of the housing data.
 */
export async function withAdmin<T>(pool: pg.Pool, disasterId: string, actor: string, work: (s: DisasterSession) => Promise<T>): Promise<T> {
  if (!z.uuid().safeParse(disasterId).success) throw new Error('disasterId must be a UUID');
  if (!actor.trim()) throw new Error('actor is required');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SET LOCAL ROLE dlth_admin');
    await client.query("SELECT set_config('app.disaster_id', $1, true)", [disasterId]);
    const result = await work({ client, disasterId, actor });
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/** Something an administrator asked for that cannot be done. The message is safe to show. */
export class AdminRefused extends Error {}

export interface AccessRow {
  accountId: string;
  issuer: string;
  subject: string;
  displayName: string;
  role: AnyRole;
  grantedBy: string;
  grantedAt: Date;
  revokedBy: string | null;
  revokedAt: Date | null;
}

export interface RefusedSignIn { at: Date; issuer: string | null; subject: string | null; email: string | null; name: string | null; reason: string }

/** Everyone who has or had a role in this disaster, standing grants first. */
export async function listAccess(s: DisasterSession): Promise<AccessRow[]> {
  const result = await s.client.query<{
    account_id: string; issuer: string; subject: string; display_name: string; role: AnyRole; granted_by: string; granted_at: Date; revoked_by: string | null; revoked_at: Date | null;
  }>(
    `SELECT a.id AS account_id, a.issuer, a.subject, a.display_name, g.role, g.granted_by, g.granted_at, g.revoked_by, g.revoked_at
       FROM staff_grants g JOIN staff_accounts a ON a.id = g.account_id
      WHERE g.disaster_id = $1
      ORDER BY g.revoked_at IS NOT NULL, a.display_name, g.role, g.id`,
    [s.disasterId],
  );
  return result.rows.map((r) => ({
    accountId: r.account_id, issuer: r.issuer, subject: r.subject, displayName: r.display_name, role: r.role,
    grantedBy: r.granted_by, grantedAt: r.granted_at, revokedBy: r.revoked_by, revokedAt: r.revoked_at,
  }));
}

/** The latest sign-ins the staff screen turned away: people who may be waiting for access. */
export async function refusedSignIns(s: DisasterSession, limit = 20): Promise<RefusedSignIn[]> {
  const result = await s.client.query<{ at: Date; detail: Record<string, unknown> }>('SELECT at, detail FROM admin_refused_sign_ins($1)', [limit]);
  const text = (value: unknown) => (typeof value === 'string' ? value : null);
  return result.rows.map((r) => ({
    at: r.at, issuer: text(r.detail['issuer']), subject: text(r.detail['subject']), email: text(r.detail['email']), name: text(r.detail['name']), reason: text(r.detail['reason']) ?? '',
  }));
}

const grantSchema = z.strictObject({
  issuer: z.string().trim().min(1, 'Give the identity provider.').max(500).refine((v) => /^https?:\/\//.test(v), 'The identity provider is an address beginning https://.'),
  subject: z.string().trim().min(1, 'Give the person\'s identifier at the provider.').max(255),
  displayName: z.string().trim().min(1, 'Give the name their decisions will be recorded under.').max(200),
  role: z.enum(STAFF_ROLES, 'Choose reviewer or caseworker.'),
});
export type GrantForm = z.input<typeof grantSchema>;

const insufficient = (error: unknown) => (error as { code?: string }).code === '42501';

/**
 * Gives a person a role on this disaster. The administrator vouches, by doing
 * so, that the identity provider's subject is the person named.
 */
export async function giveRole(s: DisasterSession, adminAccountId: string, form: GrantForm): Promise<{ accountId: string; created: boolean; granted: boolean }> {
  const parsed = grantSchema.safeParse(form);
  if (!parsed.success) throw new AdminRefused(parsed.error.issues.map((i) => i.message).join(' '));
  const g = parsed.data;
  let row: { given_account: string; account_created: boolean; granted: boolean };
  try {
    row = (await s.client.query<{ given_account: string; account_created: boolean; granted: boolean }>(
      'SELECT given_account, account_created, granted FROM admin_grant_role($1, $2, $3, $4, $5)',
      [g.issuer, g.subject, g.displayName, g.role, adminAccountId],
    )).rows[0]!;
  } catch (error) {
    if (insufficient(error)) throw new AdminRefused(`Not done: ${(error as Error).message}.`);
    throw error;
  }
  if (row.granted) await audit(s, 'auth.access_granted', 'staff_account', row.given_account, { issuer: g.issuer, subject: g.subject, role: g.role, byAccount: adminAccountId });
  return { accountId: row.given_account, created: row.account_created, granted: row.granted };
}

/** Takes one role away. If it was the account's last staff role here, its staff screen sessions end. */
export async function takeRole(s: DisasterSession, adminAccountId: string, accountId: string, role: string): Promise<boolean> {
  if (!(STAFF_ROLES as readonly string[]).includes(role)) throw new AdminRefused('Only the reviewer and caseworker roles can be taken away here.');
  if (!z.uuid().safeParse(accountId).success) throw new AdminRefused('That is not an account.');
  let row: { revoked: boolean; sessions_ended: string[] };
  try {
    row = (await s.client.query<{ revoked: boolean; sessions_ended: string[] }>('SELECT revoked, sessions_ended FROM admin_revoke_role($1, $2, $3)', [accountId, role as StaffRole, adminAccountId])).rows[0]!;
  } catch (error) {
    if (insufficient(error)) throw new AdminRefused(`Not done: ${(error as Error).message}.`);
    throw error;
  }
  if (!row.revoked) return false;
  await audit(s, 'auth.access_revoked', 'staff_account', accountId, { role, sessionsEnded: row.sessions_ended.length, byAccount: adminAccountId });
  for (const session of row.sessions_ended) await audit(s, 'auth.session_ended', 'staff_session', String(session), { accountId, reason: 'revoked' });
  return true;
}

export interface UnitLimit { accountId: string; maxOpenUnits: number; reason: string; actor: string; at: Date }

/** The limits set for owner accounts here, the latest for each account (migration 030). */
export async function listUnitLimits(s: DisasterSession): Promise<UnitLimit[]> {
  const result = await s.client.query<{ entry_account_id: string; max_open_units: number; reason: string; actor: string; at: Date }>(
    `SELECT DISTINCT ON (entry_account_id) entry_account_id, max_open_units, reason, actor, at
       FROM entry_account_limits ORDER BY entry_account_id, id DESC`,
  );
  return result.rows.map((r) => ({ accountId: r.entry_account_id, maxOpenUnits: r.max_open_units, reason: r.reason, actor: r.actor, at: r.at }));
}

/**
 * Sets how many open units an owner account may offer on the owner screen,
 * for a manager with more than the screen's own limit. The account is named
 * by the number its owner sees on their screen.
 */
export async function setUnitLimit(s: DisasterSession, input: { accountId: string; maxOpenUnits: string; reason: string }): Promise<void> {
  const accountId = input.accountId.trim();
  if (!z.uuid().safeParse(accountId).success) throw new AdminRefused('Give the owner\'s account number as their screen shows it.');
  const max = Number(input.maxOpenUnits.trim());
  if (!Number.isInteger(max) || max < 1 || max > 5000) throw new AdminRefused('Give the number of units as a whole number from 1 to 5,000.');
  const reason = input.reason.trim();
  if (!reason) throw new AdminRefused('Say why: who the owner or manager is and how you know.');
  if (reason.length > 2000) throw new AdminRefused('The reason is too long.');
  const exists = await s.client.query('SELECT 1 FROM entry_accounts WHERE id = $1', [accountId]);
  if (!exists.rows[0]) throw new AdminRefused('No owner account with that number has signed in to this disaster\'s owner screen.');
  await s.client.query(
    'INSERT INTO entry_account_limits (disaster_id, entry_account_id, max_open_units, reason, actor) VALUES ($1, $2, $3, $4, $5)',
    [s.disasterId, accountId, max, reason, s.actor],
  );
  await audit(s, 'owner.unit_limit_set', 'entry_account', accountId, { maxOpenUnits: max, reason });
}
