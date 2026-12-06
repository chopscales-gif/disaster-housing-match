import { parseArgs } from 'node:util';
import pg from 'pg';
import { createDataSource } from '../../src/registry/repository.js';

/**
 * Makes the data source an owner screen stores its records under, and prints
 * its id for npm run owner:serve. Runs on the owner's login (DATABASE_URL):
 * the screen's own login cannot add sources.
 *
 *   npm run owner:source -- --name "Owner entry, DR-0000" [--new-accounts-wait]
 *
 * With --new-accounts-wait, a new account's units wait until a reviewer
 * vouches for the account (migration 027). Off unless given. There is no
 * command to change it later.
 *
 * Records typed in by owners are the owners' own, so no licence limits how
 * long they are kept, and the converted listing is kept with the unit.
 */
const { values } = parseArgs({ options: { name: { type: 'string' }, 'new-accounts-wait': { type: 'boolean', default: false } } });
const databaseUrl = process.env['DATABASE_URL'];
if (!values.name?.trim() || !databaseUrl) {
  console.error('Usage: npm run owner:source -- --name "<name>"   (DATABASE_URL must be set to the owner\'s login)');
  process.exit(1);
}
const pool = new pg.Pool({ connectionString: databaseUrl });
try {
  const id = await createDataSource(pool, { name: values.name.trim(), kind: 'landlord_entry', sourceClass: 'owner_entry', keepConvertedListing: true, newAccountsWait: values['new-accounts-wait'] });
  console.log(id);
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally {
  await pool.end();
}
