import { parseArgs } from 'node:util';
import pg from 'pg';
import { assertRestrictedConnection } from '../../src/db/restricted.js';
import { createTigerGeocoder } from '../../src/intake/geocoding/tiger.js';
import { startManagerApi } from '../../src/manager/api.js';

/**
 * Starts the manager API (src/manager/README.md).
 *
 *   npm run manager:serve -- [--port 54460] [--public-url <https address>] [--per-minute 60]
 *
 * Needs SERVICE_DATABASE_URL. Listens on this machine only; to be reached
 * from elsewhere it must sit behind a proxy that ends TLS. With
 * GEOCODER_DATABASE_URL set, units sent with an address and no map point are
 * placed from the address.
 */
const { values } = parseArgs({ options: { port: { type: 'string', default: '54460' }, 'public-url': { type: 'string' }, 'per-minute': { type: 'string', default: '60' } } });
const databaseUrl = process.env['SERVICE_DATABASE_URL'];
const geocoderUrl = process.env['GEOCODER_DATABASE_URL'];
const port = Number(values.port);
const perMinute = Number(values['per-minute']);
if (!databaseUrl || !Number.isInteger(port) || !(perMinute >= 1)) {
  console.error('Usage: npm run manager:serve -- [--port <n>] [--public-url <https address>] [--per-minute <n>]   (SERVICE_DATABASE_URL must be set)');
  process.exit(1);
}
const pool = new pg.Pool({ connectionString: databaseUrl });
pool.on('error', (error) => console.error(`Database connection lost: ${error.message}`));
const geocoder = geocoderUrl ? createTigerGeocoder({ connectionString: geocoderUrl }) : undefined;
try {
  await assertRestrictedConnection(pool);
  const api = await startManagerApi({
    pool, port, requestsPerMinute: perMinute, ...(values['public-url'] ? { publicUrl: values['public-url'] } : {}), ...(geocoder ? { geocoder, places: geocoder } : {}),
  });
  console.log(`Manager API: ${api.url} (${perMinute} requests a minute per key).`);
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => void api.close().then(async () => { await geocoder?.close(); await pool.end(); }));
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
  await geocoder?.close();
  await pool.end();
}
