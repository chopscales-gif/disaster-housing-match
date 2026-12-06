import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import pg from 'pg';
import { migrate } from '../db/migrate.js';
import { assertRestrictedConnection } from '../db/restricted.js';
import { createTigerGeocoder } from '../intake/geocoding/tiger.js';
import { remakeDemoDatabase } from './reset.js';
import { createDemoApp, type DemoApp } from './server.js';

/**
 * The hosted demo as a Vercel function (api/index.js re-exports this). Every
 * request to the deployment is sent here (vercel.json), and the demo app
 * (src/demo/server.ts) is made once per process, on the first request.
 *
 * Settings, all required but the geocoder:
 *   DEMO_PUBLIC_URL     https://<deployment>.vercel.app
 *   DEMO_OWNER_URL      the demo database's owner (makes copies, and the database itself on reset)
 *   DEMO_SERVICE_URL    a member of dlth_service: the staff and owner screens
 *   DEMO_ADMIN_URL      a member of dlth_admin_service: the administrator screen
 *   DEMO_GEOCODER_URL   the street data, so typed addresses are placed on the map
 *   CRON_SECRET         what Vercel's scheduler sends to /cron/reset
 * Database addresses are the direct ones, not a pooler's, with sslmode=require.
 */

const MIGRATIONS = path.resolve(import.meta.dirname, '../../db/migrations');
let ready: Promise<DemoApp> | null = null;

function setting(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set.`);
  return value;
}

async function start(): Promise<DemoApp> {
  const ownerUrl = setting('DEMO_OWNER_URL');
  const small = { max: 3, idleTimeoutMillis: 20_000 };
  const owner = new pg.Pool({ connectionString: ownerUrl, ...small });
  const service = new pg.Pool({ connectionString: setting('DEMO_SERVICE_URL'), ...small });
  const adminService = new pg.Pool({ connectionString: setting('DEMO_ADMIN_URL'), ...small });
  // A reset ends every connection to the database; the pools make new ones on their next query.
  for (const pool of [owner, service, adminService]) pool.on('error', () => undefined);
  // Migrations not yet on the hosted database are applied before the first request: the files ship with the function.
  await migrate(owner, MIGRATIONS);
  await assertRestrictedConnection(service);
  await assertRestrictedConnection(adminService, 'dlth_admin');
  const geocoderUrl = process.env['DEMO_GEOCODER_URL'];
  return createDemoApp({
    owner, service, adminService,
    publicUrl: setting('DEMO_PUBLIC_URL'),
    codeUrl: 'https://github.com/chopscales-gif/disaster-housing-match',
    ...(geocoderUrl ? { geocoder: createTigerGeocoder({ connectionString: geocoderUrl }) } : {}),
    cronSecret: setting('CRON_SECRET'),
    resetDatabase: () => remakeDemoDatabase(ownerUrl, MIGRATIONS, 'neondb'),
  });
}

export default function handler(req: IncomingMessage, res: ServerResponse): void {
  ready ??= start().catch((error: unknown) => {
    // The next request tries again rather than every request failing for the life of the process.
    ready = null;
    throw error;
  });
  ready.then((app) => app.handle(req, res)).catch((error: unknown) => {
    console.error(error);
    res.statusCode = 503;
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.end('The demo could not start. Please try again in a minute.\n');
  });
}
