import pg from 'pg';
import { migrate } from '../db/migrate.js';

/**
 * Clears every copy of the hosted demo by making its database again, empty
 * and migrated. Nothing in the registry can be deleted row by row (history is
 * append-only), so the database itself is dropped.
 *
 * `ownerUrl` names the demo's database, on a login that may drop and create
 * it. The drop runs from the server's maintenance database (`postgres`), since
 * a database cannot be dropped from a connection to itself; connections other
 * processes hold to it are ended. Logins and their memberships live outside
 * any one database and are kept, so the screens' service logins work as
 * before once the migrations have run.
 */
export async function remakeDemoDatabase(ownerUrl: string, migrationsDir: string, maintenanceDatabase = 'postgres'): Promise<void> {
  const url = new URL(ownerUrl);
  const name = decodeURIComponent(url.pathname.slice(1));
  if (!/^[a-z][a-z0-9_]*demo[a-z0-9_]*$/.test(name)) throw new Error(`Refusing to remake "${name}": a demo database's name must contain "demo".`);
  const maintenance = new URL(url);
  maintenance.pathname = `/${maintenanceDatabase}`;
  const admin = new pg.Client({ connectionString: maintenance.toString() });
  await admin.connect();
  try {
    await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    await admin.query(`CREATE DATABASE ${name}`);
  } finally {
    await admin.end();
  }
  const fresh = new pg.Pool({ connectionString: ownerUrl, max: 1 });
  try {
    await migrate(fresh, migrationsDir);
  } finally {
    await fresh.end();
  }
}
