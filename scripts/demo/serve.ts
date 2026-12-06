import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import path from 'node:path';
import { parseArgs } from 'node:util';
import pg from 'pg';
import { assertRestrictedConnection } from '../../src/db/restricted.js';
import { asLogin, makeServiceLogin } from '../../src/demo/logins.js';
import { remakeDemoDatabase } from '../../src/demo/reset.js';
import { createDemoApp } from '../../src/demo/server.js';
import { createTigerGeocoder } from '../../src/intake/geocoding/tiger.js';

/**
 * The hosted demo (src/demo/server.ts), on this machine: what Vercel serves,
 * run as one ordinary server, for trying it before it is deployed.
 *
 *   npm run db:up
 *   npm run demo:serve
 *
 * Makes the database dlth_demo afresh each time it starts, and two service
 * logins for it. With GEOCODER_DATABASE_URL set, typed addresses are placed on
 * the map. Visit http://127.0.0.1:54600/. Ctrl-C stops it.
 */
const { values } = parseArgs({ options: { port: { type: 'string', default: '54600' } } });
const port = Number(values.port);
const base = process.env['DATABASE_URL'] ?? 'postgres://dlth:dlth_local_only@localhost:54417/dlth';
const ownerUrl = (() => {
  const u = new URL(base);
  u.pathname = '/dlth_demo';
  return u.toString();
})();
const migrations = path.resolve(import.meta.dirname, '../../db/migrations');

console.log('Making the demo database...');
await remakeDemoDatabase(ownerUrl, migrations);
const owner = new pg.Pool({ connectionString: ownerUrl });
const servicePassword = await makeServiceLogin(owner, 'dlth_demo_service', 'dlth_service');
const adminPassword = await makeServiceLogin(owner, 'dlth_demo_admin', 'dlth_admin_service');
const service = new pg.Pool({ connectionString: asLogin(ownerUrl, 'dlth_demo_service', servicePassword) });
const adminService = new pg.Pool({ connectionString: asLogin(ownerUrl, 'dlth_demo_admin', adminPassword) });
// A reset ends every connection to the database; the pools make new ones on their next query.
for (const pool of [owner, service, adminService]) pool.on('error', () => undefined);
await assertRestrictedConnection(service);
await assertRestrictedConnection(adminService, 'dlth_admin');
const geocoderUrl = process.env['GEOCODER_DATABASE_URL'];
const geocoder = geocoderUrl ? createTigerGeocoder({ connectionString: geocoderUrl }) : undefined;

const publicUrl = `http://127.0.0.1:${port}`;
// New each time the demo starts on this machine; printed below so the reset can be tried.
const resetKey = randomBytes(12).toString('hex');
const app = await createDemoApp({
  owner, service, adminService, publicUrl, codeUrl: 'https://github.com/chopscales-gif/disaster-housing-match',
  ...(geocoder ? { geocoder } : {}),
  cronSecret: resetKey, resetDatabase: () => remakeDemoDatabase(ownerUrl, migrations),
});
const server = createServer((req, res) => app.handle(req, res));
server.listen(port, '127.0.0.1', () => {
  console.log(`The demo is running at ${publicUrl}/ ${geocoder ? '(with street data)' : '(no street data: places are given as coordinates)'}. Ctrl-C stops it.`);
  console.log(`To clear every copy, send ${publicUrl}/cron/reset with the header Authorization: Bearer ${resetKey}`);
});
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    server.close();
    void app.close().then(async () => {
      await geocoder?.close();
      for (const pool of [owner, service, adminService]) await pool.end();
      process.exit(0);
    });
  });
}
