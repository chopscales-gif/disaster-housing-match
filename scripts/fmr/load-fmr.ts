import path from 'node:path';
import { parseArgs } from 'node:util';
import pg from 'pg';
import { createTigerCountyBoundaries } from '../../src/intake/hud-fmr/boundaries.js';
import { parseCountyFile } from '../../src/intake/hud-fmr/county-file.js';
import { loadFmr } from '../../src/intake/hud-fmr/load.js';
import { openRelease } from '../../src/intake/hud-fmr/release.js';
import { readWorkbook } from '../../src/intake/hud-fmr/xlsx.js';

/**
 * Loads HUD Fair Market Rents for one disaster.
 *
 *   npm run fmr:load -- --disaster DR-0000 --release data/hud/fy2027-fmr.json --actor "Your Name"
 *
 * Add --replace to take over from an earlier load of the same fiscal year,
 * for example when HUD publishes a revised file.
 *
 * Needs DATABASE_URL (the registry, as its owner) and GEOCODER_DATABASE_URL
 * (the geocoder database, for county outlines).
 */
const { values } = parseArgs({
  options: {
    disaster: { type: 'string' },
    release: { type: 'string' },
    actor: { type: 'string' },
    replace: { type: 'boolean', default: false },
  },
});
const databaseUrl = process.env['DATABASE_URL'];
const geocoderUrl = process.env['GEOCODER_DATABASE_URL'];
if (!values.disaster || !values.release || !values.actor || !databaseUrl || !geocoderUrl) {
  console.error('Usage: npm run fmr:load -- --disaster <declaration number> --release <release file> --actor <your name> [--replace]');
  console.error('DATABASE_URL and GEOCODER_DATABASE_URL must be set. See .env.example.');
  process.exit(1);
}

const pool = new pg.Pool({ connectionString: databaseUrl });
const boundaries = createTigerCountyBoundaries({ connectionString: geocoderUrl });
try {
  const { release, workbook } = await openRelease(path.resolve(values.release));
  const areas = parseCountyFile(readWorkbook(workbook), release.fiscalYear);

  const disaster = await pool.query<{ id: string }>('SELECT id FROM disasters WHERE declaration_number = $1', [values.disaster]);
  if (!disaster.rows[0]) throw new Error(`No disaster with declaration number ${values.disaster}.`);

  const result = await loadFmr(pool, boundaries, {
    disasterId: disaster.rows[0].id, release, areas, actor: values.actor, replace: values.replace,
  });

  console.log(`Load ${result.loadId}: FY ${release.fiscalYear} rents from ${release.file}, outlines from ${result.boundaryData}.`);
  if (result.replacedLoadId) console.log(`Takes over from load ${result.replacedLoadId}.`);
  console.log(`Loaded ${result.loaded.length} rent areas:`);
  for (const area of result.loaded) console.log(`  ${area.name} (${area.counties.length} ${area.counties.length === 1 ? 'county' : 'counties'})`);
  if (result.notLoaded.length > 0) {
    console.log(`NOT loaded (${result.notLoaded.length}). Units in these places will be rejected for having no rent area:`);
    for (const item of result.notLoaded) console.log(`  ${item.what}: ${item.reason}`);
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally {
  await boundaries.close();
  await pool.end();
}
