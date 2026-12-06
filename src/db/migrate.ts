import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import type pg from 'pg';

/**
 * Applies .sql files in name order, each in its own transaction. A file that
 * has already been applied must never change: if its checksum differs, the run
 * stops rather than guess what state the database is in.
 */
export async function migrate(pool: pg.Pool, directory: string): Promise<string[]> {
  const client = await pool.connect();
  const applied: string[] = [];
  try {
    // One migrator at a time, from the first statement on.
    await client.query('SELECT pg_advisory_lock(727001)');
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        filename    text PRIMARY KEY,
        sha256      text NOT NULL,
        applied_at  timestamptz NOT NULL DEFAULT now()
      )`);
    const files = (await readdir(directory)).filter((f) => f.endsWith('.sql')).sort();
    for (const filename of files) {
      const sql = await readFile(path.join(directory, filename), 'utf8');
      const sha256 = createHash('sha256').update(sql).digest('hex');
      const existing = await client.query<{ sha256: string }>('SELECT sha256 FROM schema_migrations WHERE filename = $1', [filename]);
      if (existing.rows[0]) {
        if (existing.rows[0].sha256 !== sha256) {
          throw new Error(`Migration ${filename} was changed after it was applied. Add a new migration instead.`);
        }
        continue;
      }
      await client.query('BEGIN');
      try {
        await client.query(sql);
        await client.query('INSERT INTO schema_migrations (filename, sha256) VALUES ($1, $2)', [filename, sha256]);
        await client.query('COMMIT');
        applied.push(filename);
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      }
    }
    return applied;
  } finally {
    await client.query('SELECT pg_advisory_unlock(727001)').catch(() => undefined);
    client.release();
  }
}
