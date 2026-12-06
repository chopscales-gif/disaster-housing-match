import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import pg from 'pg';
import { migrate } from '../../src/db/migrate.js';
import { asLogin, makeServiceLogin } from '../../src/demo/logins.js';
import { createTigerGeocoder } from '../../src/intake/geocoding/tiger.js';

/**
 * Sets up the hosted demo's database on Neon and its settings on Vercel, once.
 * Run it in the folder linked to the Vercel project, where `vercel env pull`
 * wrote .env.local:
 *
 *   npx tsx --env-file=.env.local scripts/demo/setup-hosted.ts --public-url https://<project>.vercel.app \
 *     --geocoder-dumps <folder with tiger_data.dump and geocoder_loads.dump> [--container <local postgres container>]
 *
 * It reads DATABASE_URL_UNPOOLED (the Neon owner, from the Vercel integration)
 * and never prints a password or a connection string. It:
 *   1. makes the databases dhm_demo and dhm_geocoder, if they are not there;
 *   2. migrates dhm_demo;
 *   3. makes two logins row-level security holds back, with new passwords;
 *   4. loads the street data into dhm_geocoder from the dumps (pg_restore is run
 *      in a local PostgreSQL container, so nothing needs installing), and checks
 *      an address is placed;
 *   5. stores the demo's settings on the Vercel project, for production.
 * Running it again resets the logins' passwords and settings, and skips what is done.
 */

const { values } = parseArgs({
  options: {
    'public-url': { type: 'string' },
    'geocoder-dumps': { type: 'string' },
    container: { type: 'string', default: 'femahousingsolution-db-1' },
    scope: { type: 'string', default: 'chopmedias-projects' },
  },
});
const neon = process.env['DATABASE_URL_UNPOOLED'];
if (!neon || !values['public-url'] || !values['geocoder-dumps']) {
  console.error('Usage: npx tsx --env-file=.env.local scripts/demo/setup-hosted.ts --public-url https://<project>.vercel.app --geocoder-dumps <folder>');
  console.error('DATABASE_URL_UNPOOLED must be set (vercel env pull writes it to .env.local).');
  process.exit(1);
}
const publicUrl = new URL(values['public-url']).origin;
const dumps = path.resolve(values['geocoder-dumps']);
for (const f of ['tiger_data.dump', 'geocoder_loads.dump']) {
  if (!existsSync(path.join(dumps, f))) throw new Error(`${f} is not in ${dumps}.`);
}
const onDatabase = (name: string) => {
  const u = new URL(neon);
  u.pathname = `/${name}`;
  return u.toString();
};
const step = (text: string) => console.log(`- ${text}`);

const maintenance = new pg.Client({ connectionString: neon });
await maintenance.connect();
const version = (await maintenance.query<{ server_version: string }>('SHOW server_version')).rows[0]!.server_version;
const available = (await maintenance.query<{ name: string; default_version: string }>(
  "SELECT name, default_version FROM pg_available_extensions WHERE name IN ('postgis', 'fuzzystrmatch', 'postgis_tiger_geocoder') ORDER BY name")).rows;
step(`Neon PostgreSQL ${version}; extensions: ${available.map((e) => `${e.name} ${e.default_version}`).join(', ')}`);
if (available.length < 3) throw new Error('This Neon database does not offer PostGIS and its TIGER geocoder.');
for (const db of ['dhm_demo', 'dhm_geocoder']) {
  const there = (await maintenance.query('SELECT 1 FROM pg_database WHERE datname = $1', [db])).rowCount;
  if (!there) await maintenance.query(`CREATE DATABASE ${db}`);
  step(`${db}: ${there ? 'already there' : 'made'}`);
}
await maintenance.end();

const demoUrl = onDatabase('dhm_demo');
const owner = new pg.Pool({ connectionString: demoUrl, max: 1 });
await migrate(owner, path.resolve(import.meta.dirname, '../../db/migrations'));
step('dhm_demo: migrated');
const servicePassword = await makeServiceLogin(owner, 'dlth_demo_service', 'dlth_service');
const adminPassword = await makeServiceLogin(owner, 'dlth_demo_admin', 'dlth_admin_service');
await owner.end();
step('logins dlth_demo_service and dlth_demo_admin: made, with new passwords');

const geoUrl = onDatabase('dhm_geocoder');
const geo = new pg.Client({ connectionString: geoUrl });
await geo.connect();
for (const ext of ['postgis', 'fuzzystrmatch', 'postgis_tiger_geocoder']) await geo.query(`CREATE EXTENSION IF NOT EXISTS ${ext}`);
const loaded = (await geo.query("SELECT 1 FROM information_schema.tables WHERE table_schema = 'tiger_data' AND table_name = 'ut_edges'")).rowCount;
if (!loaded) {
  for (const dump of ['tiger_data.dump', 'geocoder_loads.dump']) {
    // pg_restore runs in the local container; the address goes in its environment, not on a command line.
    const run = spawnSync('docker', ['exec', '-i', '-e', 'TARGET', values.container!, 'sh', '-c', 'pg_restore --no-owner --no-privileges -d "$TARGET"'], {
      input: readFileSync(path.join(dumps, dump)), env: { ...process.env, TARGET: geoUrl }, stdio: ['pipe', 'ignore', 'pipe'],
    });
    if (run.status !== 0) throw new Error(`pg_restore of ${dump} failed: ${run.stderr.toString().replaceAll(geoUrl, '<address>').slice(0, 2000)}`);
  }
}
await geo.query("UPDATE tiger.loader_variables SET tiger_year = '2025'").catch(() => undefined);
await geo.end();
step(`dhm_geocoder: street data ${loaded ? 'already loaded' : 'loaded'}`);
const geocoder = createTigerGeocoder({ connectionString: geoUrl });
const found = await geocoder.geocode({ line1: '451 S State St', unit: null, city: 'Salt Lake City', state: 'UT', postalCode: '84111' });
await geocoder.close();
if (!found.ok) throw new Error(`The street data does not place a known address: ${found.reason}`);
step(`street data checked: 451 S State St placed at ${found.location.lat.toFixed(4)}, ${found.location.lon.toFixed(4)}`);

const settings: Record<string, string> = {
  DEMO_PUBLIC_URL: publicUrl,
  DEMO_OWNER_URL: demoUrl,
  DEMO_SERVICE_URL: asLogin(demoUrl, 'dlth_demo_service', servicePassword),
  DEMO_ADMIN_URL: asLogin(demoUrl, 'dlth_demo_admin', adminPassword),
  DEMO_GEOCODER_URL: geoUrl,
  CRON_SECRET: randomBytes(24).toString('hex'),
};
for (const [name, value] of Object.entries(settings)) {
  spawnSync('npx', ['-y', 'vercel@50', 'env', 'rm', name, 'production', '--yes', '--scope', values.scope!], { stdio: 'ignore' });
  const add = spawnSync('npx', ['-y', 'vercel@50', 'env', 'add', name, 'production', '--scope', values.scope!], { input: value, stdio: ['pipe', 'ignore', 'pipe'] });
  if (add.status !== 0) throw new Error(`Could not store ${name} on Vercel: ${add.stderr.toString().slice(0, 500)}`);
  step(`Vercel setting ${name}: stored for production`);
}
console.log('Done. Deploy with: npx vercel@50 deploy --prod');
