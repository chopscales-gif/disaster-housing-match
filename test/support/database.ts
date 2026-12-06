import type pg from 'pg';

/**
 * Drops a throwaway test database once nothing is connected to it.
 *
 * Ending a pool sends each connection its goodbye and does not wait for the
 * server to act on it. Dropping the database at once, by force, could reach a
 * connection first, and the server then ended it with an error that no test
 * was left to receive. So this waits until the server shows the database
 * empty. If something is still connected after the wait, a pool was left
 * open: the database is dropped all the same, and the test is failed for it.
 */
export async function dropTestDatabase(admin: pg.Pool | undefined, dbName: string, waitMs = 10_000): Promise<void> {
  if (!admin) return;
  if (!/^dlth_test_[a-z0-9_]+$/.test(dbName)) throw new Error(`Refusing to drop "${dbName}": not a test database.`);
  const deadline = Date.now() + waitMs;
  let connected = 0;
  for (;;) {
    const res = await admin.query<{ n: number }>('SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = $1', [dbName]);
    connected = res.rows[0]?.n ?? 0;
    if (connected === 0 || Date.now() >= deadline) break;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  await admin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
  if (connected > 0) throw new Error(`${connected} connection(s) to ${dbName} were still open when it was dropped. A pool was not ended.`);
}

/**
 * The calendar the test disasters keep: a made-up declaration three weeks
 * before the tests' clock, counted in the zone of the made-up Tennessee town.
 */
export const CALENDAR = { timeZone: 'America/Chicago', declaredOn: '2026-11-01' } as const;
