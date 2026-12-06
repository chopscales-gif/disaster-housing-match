import { parseArgs } from 'node:util';
import pg from 'pg';
import { setDisasterCalendar } from '../../src/registry/repository.js';

/**
 * Sets or corrects the time zone a disaster's days are counted in and the day
 * it was declared (migration 024). Matching reads both: "can be moved into
 * today" is today in that zone, and a minimum lease is weighed against the end
 * of assistance counted from that day.
 *
 *   npm run db:disaster-calendar -- --disaster DR-0000 --time-zone America/Denver --declared-on 2026-11-14 \
 *     --actor "Your Name" --reason "Declaration notice of 14 November 2026"
 *
 * A disaster created before migration 024 has neither until this is run for
 * it. Until then its days are counted in UTC and each result says so.
 *
 * The change is written to the audit log. Needs DATABASE_URL (the registry,
 * as its owner).
 */
const { values } = parseArgs({
  options: {
    disaster: { type: 'string' },
    'time-zone': { type: 'string' },
    'declared-on': { type: 'string' },
    actor: { type: 'string' },
    reason: { type: 'string' },
  },
});
const databaseUrl = process.env['DATABASE_URL'];
if (!values.disaster || !values['time-zone'] || !values['declared-on'] || !values.actor || !values.reason || !databaseUrl) {
  console.error('Usage: npm run db:disaster-calendar -- --disaster <declaration number> --time-zone <region/place> --declared-on <YYYY-MM-DD> --actor <your name> --reason <why>');
  console.error('DATABASE_URL must be set. See .env.example.');
  process.exit(1);
}

const pool = new pg.Pool({ connectionString: databaseUrl });
try {
  const result = await setDisasterCalendar(pool, {
    declarationNumber: values.disaster, timeZone: values['time-zone'], declaredOn: values['declared-on'], actor: values.actor, reason: values.reason,
  });
  const said = (v: string | null) => v ?? 'not recorded';
  if (!result.changed) {
    console.log(`${values.disaster} already counts its days in ${values['time-zone']} from a declaration on ${values['declared-on']}. Nothing was changed.`);
  } else {
    console.log(`${values.disaster}: time zone ${said(result.was.timeZone)} -> ${values['time-zone']}; declared on ${said(result.was.declaredOn)} -> ${values['declared-on']}.`);
    console.log('Match runs already stored keep the calendar they were made with. Run the match again to use this one.');
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally {
  await pool.end();
}
