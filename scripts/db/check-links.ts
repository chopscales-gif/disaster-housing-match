import pg from 'pg';
import { checkUnitsAgainstLinks } from '../../src/intake/links-check.js';
import { withDisaster } from '../../src/registry/repository.js';

/**
 * Works every unit out again from its source links and reports any unit that
 * does not say what its links say. Changes nothing.
 *
 *   npm run db:check-links
 *
 * Run it after a migration that touches units or links, and whenever the
 * rules in src/registry/master.ts change. Exits 1 if an available or paused
 * unit differs from its links, or a link is filed under an address other than the
 * one its source states.
 */
const url = process.env['DATABASE_URL'];
if (!url) {
  console.error('DATABASE_URL is not set. See .env.example.');
  process.exit(1);
}
const pool = new pg.Pool({ connectionString: url });
let faults = 0;
try {
  const disasters = await pool.query<{ id: string; declaration_number: string }>('SELECT id, declaration_number FROM disasters ORDER BY declaration_number');
  for (const d of disasters.rows) {
    const check = await withDisaster(pool, d.id, 'links-check', checkUnitsAgainstLinks);
    // Records change an available or paused unit, so one that differs is a fault.
    const kept = (m: { status: string }) => m.status !== 'available' && m.status !== 'paused';
    const waiting = check.mismatches.filter(kept);
    const wrong = check.mismatches.filter((m) => !kept(m));
    faults += wrong.length + check.misfiled.length;
    console.log(`${d.declaration_number}: ${check.units} units. ${check.units - check.silent - check.mismatches.length} say what their links say, ${check.silent} have no source with anything to say, ${waiting.length} held, leased or withdrawn and kept as they were, ${wrong.length} available or paused and different.`);
    for (const m of check.mismatches) console.log(`  ${kept(m) ? 'kept' : 'DIFFERENT'} ${m.unitId} (${m.status}): ${m.differences.join('; ')}`);
    console.log(`  ${check.misfiled.length} links filed under an address other than the one their source states.`);
    for (const l of check.misfiled) console.log(`  MISFILED unit ${l.unitId}, source record ${l.sourceRef}: filed under ${l.filedUnder ?? 'nothing'}, states ${l.states}`);
  }
} finally {
  await pool.end();
}
process.exit(faults > 0 ? 1 : 0);
