import { parseArgs } from 'node:util';
import pg from 'pg';
import { purgeExpiredRawRecords } from '../../src/intake/store.js';

/**
 * Removes the contents of every raw record whose source's retention period
 * has passed (purge_after), in every disaster, and records how many per
 * disaster in the audit log. The row, its outcome and its checksum stay.
 *
 *   npm run raw:purge [-- --every-minutes 60]
 *
 * A feed's licence usually limits how long its data may be kept. Until this
 * runs, nothing is removed. Runs on the owner's login (DATABASE_URL): the
 * services cannot change a stored record.
 */
const { values } = parseArgs({ options: { 'every-minutes': { type: 'string' } } });
const databaseUrl = process.env['DATABASE_URL'];
const every = values['every-minutes'] === undefined ? null : Number(values['every-minutes']);
if (!databaseUrl || (every !== null && !(every >= 1))) {
  console.error('Usage: npm run raw:purge [-- --every-minutes <n>]   (DATABASE_URL must be set to the owner\'s login)');
  process.exit(1);
}
const pool = new pg.Pool({ connectionString: databaseUrl });
const once = async () => {
  const now = new Date();
  console.log(`${now.toISOString()} ${await purgeExpiredRawRecords(pool, now)} raw record(s) purged.`);
};
try {
  await once();
  if (every === null) {
    await pool.end();
  } else {
    let running: Promise<void> | null = null;
    const timer = setInterval(() => {
      if (running) return;
      running = once().catch((error: unknown) => console.error(error instanceof Error ? error.message : error)).finally(() => { running = null; });
    }, every * 60_000);
    for (const signal of ['SIGINT', 'SIGTERM'] as const) {
      process.once(signal, () => {
        clearInterval(timer);
        void Promise.resolve(running).then(() => pool.end());
      });
    }
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
  await pool.end();
}
