import { parseArgs } from 'node:util';
import pg from 'pg';
import { expireHolds } from '../../src/placement/placements.js';
import { withDisaster } from '../../src/registry/repository.js';

/**
 * Ends every hold in one disaster whose time has run out, and puts those
 * units back on offer.
 *
 *   npm run placement:expire -- --disaster DR-0000 --actor "Your Name"
 *
 * The staff screen does this by itself, every minute, for as long as it is
 * running (npm run review:serve). This command is for when the screen is not
 * running: nothing else ends a hold then, and a hold that has run out keeps
 * its unit off offer until something does.
 *
 * Needs DATABASE_URL.
 */
const { values } = parseArgs({
  options: {
    disaster: { type: 'string' },
    actor: { type: 'string' },
  },
});
const databaseUrl = process.env['DATABASE_URL'];
if (!values.disaster || !values.actor || !databaseUrl) {
  console.error('Usage: npm run placement:expire -- --disaster <declaration number> --actor <your name>');
  console.error('DATABASE_URL must be set. See .env.example.');
  process.exit(1);
}

const pool = new pg.Pool({ connectionString: databaseUrl });
try {
  const disaster = await pool.query<{ id: string }>('SELECT id FROM disasters WHERE declaration_number = $1', [values.disaster]);
  if (!disaster.rows[0]) throw new Error(`No disaster with declaration number ${values.disaster}.`);
  const now = new Date();
  const expired = await withDisaster(pool, disaster.rows[0].id, values.actor, (s) => expireHolds(s, now));
  console.log(`${expired.length} hold${expired.length === 1 ? '' : 's'} had run out by ${now.toISOString()}.`);
  for (const p of expired) console.log(`  household ${p.caseId}, unit ${p.unitId}: ran out ${p.expiresAt.toISOString()}`);
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally {
  await pool.end();
}
