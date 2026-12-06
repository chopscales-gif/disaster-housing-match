import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import pg from 'pg';
import { assertRestrictedConnection, findDisasterId } from '../../src/db/restricted.js';
import { parseFeedConfig } from '../../src/feeds/config.js';
import { runFeed } from '../../src/feeds/run.js';
import { createTigerGeocoder } from '../../src/intake/geocoding/tiger.js';

/**
 * Fetches one feed for one disaster: every listing on offer through intake,
 * then the drop-out comparison (src/feeds/run.ts).
 *
 *   npm run feed:fetch -- --disaster DR-0000 --config <feed file> [--every-minutes 60]
 *
 * The feed file is JSON (src/feeds/config.ts). It names the environment
 * variable that holds the client secret; the secret is never in the file.
 * Keep the file outside the repository.
 *
 * Fetch only a feed whose licence allows government use for this purpose.
 * The data source must be a licensed feed, which the database holds only with
 * a licence reference, or a synthetic one on this machine.
 *
 * Needs SERVICE_DATABASE_URL. With GEOCODER_DATABASE_URL, a listing's own
 * map location is checked against its address.
 */
const { values } = parseArgs({ options: { disaster: { type: 'string' }, config: { type: 'string' }, 'every-minutes': { type: 'string' } } });
const databaseUrl = process.env['SERVICE_DATABASE_URL'];
const geocoderUrl = process.env['GEOCODER_DATABASE_URL'];
const every = values['every-minutes'] === undefined ? null : Number(values['every-minutes']);
if (!values.disaster || !values.config || !databaseUrl || (every !== null && !(every >= 1))) {
  console.error('Usage: npm run feed:fetch -- --disaster <declaration number> --config <feed file> [--every-minutes <n>]');
  console.error('SERVICE_DATABASE_URL must be set (npm run db:service-login).');
  process.exit(1);
}
const config = parseFeedConfig(readFileSync(values.config, 'utf8'));
const secret = process.env[config.clientSecretEnv];
if (!secret) {
  console.error(`The client secret is read from ${config.clientSecretEnv}, which is not set.`);
  process.exit(1);
}

const pool = new pg.Pool({ connectionString: databaseUrl });
pool.on('error', (error) => console.error(`Database connection lost: ${error.message}`));
const geocoder = geocoderUrl ? createTigerGeocoder({ connectionString: geocoderUrl }) : undefined;
const shutDown = async () => {
  await geocoder?.close();
  await pool.end();
};
try {
  await assertRestrictedConnection(pool);
  const disasterId = await findDisasterId(pool, values.disaster);
  if (!disasterId) throw new Error(`No disaster with declaration number ${values.disaster}.`);
  const once = async () => {
    const run = await runFeed(pool, disasterId, config, secret, geocoder ? { geocoder, places: geocoder } : {});
    const outcomes = Object.entries(run.outcomes).map(([k, n]) => `${n} ${k}`).join(', ') || 'none';
    const read = run.fetch.complete ? `complete, ${run.fetch.pages} page(s), ${run.fetch.records} record(s)` : `incomplete after ${run.fetch.pages} page(s): ${run.fetch.reason}`;
    console.log(`${run.startedAt.toISOString()} ${read}. Intake: ${outcomes}. Comparison: ${run.reconcile?.result ?? 'not made'}. ${run.reconcile?.detail ?? ''}`);
  };
  await once();
  if (every !== null) {
    let running: Promise<void> | null = null;
    const timer = setInterval(() => {
      if (running) return;
      running = once().catch((error: unknown) => console.error(error instanceof Error ? error.message : error)).finally(() => { running = null; });
    }, every * 60_000);
    for (const signal of ['SIGINT', 'SIGTERM'] as const) {
      process.once(signal, () => {
        clearInterval(timer);
        void Promise.resolve(running).then(shutDown);
      });
    }
  } else {
    await shutDown();
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
  await shutDown();
}
