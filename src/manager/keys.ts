import { createHash, randomBytes } from 'node:crypto';
import type pg from 'pg';
import { z } from 'zod';

/**
 * Keys for the manager API (migration 030). Run on the owner's login: the
 * API server's own login can check a key and cannot make or revoke one.
 *
 * Each manager, or each piece of management software a manager uses, gets a
 * data source of its own (kind manager_api, class manager_sync) and a key
 * that sends units into one disaster. The key is shown once, when it is made.
 * Only its SHA-256 is kept.
 */

export const hashManagerKey = (key: string): Buffer => createHash('sha256').update(key).digest();

const PREFIX = 'dlthm_';

export interface IssuedKey { keyId: number; sourceId: string; key: string }

/** Makes a key for a manager, and the data source their units go under if it does not exist yet. */
export async function issueManagerKey(owner: pg.Pool, input: { disasterId: string; sourceName: string; holder: string; by: string }): Promise<IssuedKey> {
  const i = z.strictObject({
    disasterId: z.uuid(), sourceName: z.string().trim().min(1).max(200), holder: z.string().trim().min(1).max(200), by: z.string().trim().min(1).max(200),
  }).parse(input);
  const client = await owner.connect();
  try {
    await client.query('BEGIN');
    const existing = await client.query<{ id: string; kind: string }>('SELECT id, kind FROM data_sources WHERE name = $1', [i.sourceName]);
    let sourceId = existing.rows[0]?.id;
    if (existing.rows[0] && existing.rows[0].kind !== 'manager_api') throw new Error(`a data source named "${i.sourceName}" exists and is not a manager API source`);
    if (!sourceId) {
      sourceId = (await client.query<{ id: string }>(
        "INSERT INTO data_sources (name, kind, source_class, keep_converted_listing) VALUES ($1, 'manager_api', 'manager_sync', true) RETURNING id",
        [i.sourceName],
      )).rows[0]!.id;
    }
    const key = `${PREFIX}${randomBytes(32).toString('base64url')}`;
    const made = await client.query<{ id: string }>(
      'INSERT INTO manager_api_keys (source_id, disaster_id, key_sha256, holder, created_by) VALUES ($1, $2, $3, $4, $5) RETURNING id',
      [sourceId, i.disasterId, hashManagerKey(key), i.holder, i.by],
    );
    const keyId = Number(made.rows[0]!.id);
    await client.query(
      `INSERT INTO audit_log (disaster_id, actor, action, entity, entity_id, detail)
       VALUES ($1, $2, 'manager_api.key_issued', 'manager_api_key', $3, $4::jsonb || jsonb_build_object('databaseLogin', session_user::text))`,
      [i.disasterId, `administrator: ${i.by}`, String(keyId), JSON.stringify({ sourceId, holder: i.holder })],
    );
    await client.query('COMMIT');
    return { keyId, sourceId, key };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/** Takes a key away. It stops working at the next request. */
export async function revokeManagerKey(owner: pg.Pool, input: { keyId: number; by: string }): Promise<boolean> {
  const by = input.by.trim();
  if (!by) throw new Error('say who is revoking the key');
  const client = await owner.connect();
  try {
    await client.query('BEGIN');
    const done = await client.query<{ disaster_id: string }>(
      'UPDATE manager_api_keys SET revoked_at = now(), revoked_by = $2 WHERE id = $1 AND revoked_at IS NULL RETURNING disaster_id', [input.keyId, by],
    );
    if (done.rows[0]) {
      await client.query(
        `INSERT INTO audit_log (disaster_id, actor, action, entity, entity_id, detail)
         VALUES ($1, $2, 'manager_api.key_revoked', 'manager_api_key', $3, jsonb_build_object('databaseLogin', session_user::text))`,
        [done.rows[0].disaster_id, `administrator: ${by}`, String(input.keyId)],
      );
    }
    await client.query('COMMIT');
    return done.rows.length > 0;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export async function listManagerKeys(owner: pg.Pool, disasterId: string) {
  return (await owner.query<{ id: string; source: string; holder: string; created_by: string; created_at: Date; revoked_at: Date | null }>(
    `SELECT k.id, d.name AS source, k.holder, k.created_by, k.created_at, k.revoked_at
       FROM manager_api_keys k JOIN data_sources d ON d.id = k.source_id WHERE k.disaster_id = $1 ORDER BY k.id`,
    [disasterId],
  )).rows;
}
