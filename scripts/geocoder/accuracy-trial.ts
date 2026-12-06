import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import pg from 'pg';
import { z } from 'zod';
import { DEFAULT_GEOCODE_POLICY, GEOCODE_CANDIDATES } from '../../src/intake/geocoding/geocoder.js';
import { createTigerGeocoder } from '../../src/intake/geocoding/tiger.js';
import { haversineMeters } from '../../src/matching/geo.js';

/**
 * Measures the geocoder against address points whose map location is known.
 *
 *   npm run geocoder:trial -- --sample data/ugrc/utah-address-sample.json --out docs/research/geocoder-trial-results.json
 *
 * Needs GEOCODER_DATABASE_URL. Reads only: nothing is written to any database.
 *
 * Each address is typed the way a landlord would type it (number, direction,
 * street, city, state, ZIP; no unit) and looked up with the same code intake
 * uses. The lookup runs with the score limit lifted so that the effect of
 * every possible limit can be read from one run. Every other acceptance rule
 * is applied as in production.
 */
const { values } = parseArgs({ options: { sample: { type: 'string' }, out: { type: 'string' }, workers: { type: 'string', default: '4' } } });
const geocoderUrl = process.env['GEOCODER_DATABASE_URL'];
const workers = Number(values.workers);
if (!values.sample || !values.out || !geocoderUrl || !Number.isInteger(workers) || workers < 1 || workers > 16) {
  console.error('Usage: npm run geocoder:trial -- --sample <sample file> --out <results file> [--workers <1-16>]');
  console.error('GEOCODER_DATABASE_URL must be set.');
  process.exit(1);
}

const text = z.string().nullable();
const sampleSchema = z.object({
  source: z.string(), licence: z.string(), layerDataLastEdited: z.string(), seed: z.number(), layerPointCount: z.number(),
  points: z.array(z.object({
    OBJECTID: z.number().int(), AddNum: text, AddNumSuffix: text, PrefixDir: text, StreetName: text, StreetType: text, SuffixDir: text,
    UnitID: text, City: text, ZipCode: text, CountyID: text, PtType: text,
    lat: z.number().min(-90).max(90), lon: z.number().min(-180).max(180),
  })),
});
const sample = sampleSchema.parse(JSON.parse(await readFile(path.resolve(values.sample), 'utf8')));

const NO_LIMIT = 1_000_000;
const geocoder = createTigerGeocoder({
  connectionString: geocoderUrl, policy: { ...DEFAULT_GEOCODE_POLICY, maxRating: NO_LIMIT },
});
// The geocoder's functions call each other without a schema name.
const db = new pg.Pool({ connectionString: geocoderUrl, options: '-c search_path=public,tiger' });

/**
 * For a refused address: where the geocoder's best guess was, and whether a
 * typed direction was left off the match or swapped for another. The geocoder
 * itself gives only the reason, so the trial asks again for the detail. This
 * shows what each refusal rule is keeping out.
 */
const BEST_GUESS = `
  WITH typed AS (SELECT tiger.normalize_address($1) AS a)
  SELECT (t.a).predirabbrev AS t_pre, (t.a).postdirabbrev AS t_post,
         (g.addy).predirabbrev AS m_pre, (g.addy).postdirabbrev AS m_post,
         ST_Y(ST_Transform(g.geomout, 4326)) AS lat, ST_X(ST_Transform(g.geomout, 4326)) AS lon
    FROM typed t, LATERAL tiger.geocode(t.a, ${GEOCODE_CANDIDATES}) g
   ORDER BY g.rating, tiger.pprint_addy(g.addy), lat, lon LIMIT 1`;
interface BestGuess { t_pre: string | null; t_post: string | null; m_pre: string | null; m_post: string | null; lat: number; lon: number }

/** The refusal reasons the geocoder gives, grouped. Order matters: first match wins. */
const REFUSALS: readonly (readonly [string, RegExp])[] = [
  ['no house number read', /has no house number/],
  ['no street match', /No street match/],
  ['different house number', /different house number/],
  ['different street name', /different street name/],
  ['different ZIP code', /different ZIP code/],
  ['different state', /different state/],
  ['different direction', /different direction/],
  ['direction left off, and a second place has that number and street name', /another place with that number and street name/],
  ['two places equally well', /two places equally well/],
  ['took too long', /took too long/],
  ['street data not loaded', /is not loaded/],
];

interface Result {
  objectId: number;
  county: string | null;
  /** Street names that are numbers ("1200 S") are Utah's grid addresses. */
  gridStreet: boolean;
  hasUnit: boolean;
  outcome: 'matched' | 'refused' | 'not testable';
  reason: string | null;
  rating: number | null;
  errorMeters: number | null;
  /** The matched point falls in a different county from the known point. */
  countyChanged: boolean | null;
  milliseconds: number | null;
  /** Refused addresses only: how far the geocoder's best guess was from the known point. Null if it had no guess. */
  refusedGuessErrorMeters: number | null;
  /** "Different direction" refusals only: the match left the typed direction off, or swapped it for another. */
  directionCase: 'left off' | 'swapped' | null;
  /** Matched addresses only: taken although the match left a typed direction off (a named street with no second place). */
  directionLeftOff: boolean | null;
}

const results: Result[] = new Array<Result>(sample.points.length);
const matchedPoints: { index: number; lat: number; lon: number }[] = [];
let next = 0;
let done = 0;

async function work(): Promise<void> {
  for (;;) {
    const index = next++;
    const p = sample.points[index];
    if (!p) return;
    const base = { objectId: p.OBJECTID, county: p.CountyID, gridStreet: /^\d+$/.test(p.StreetName ?? ''), hasUnit: p.UnitID !== null };
    const blank = { rating: null, errorMeters: null, countyChanged: null, milliseconds: null, refusedGuessErrorMeters: null, directionCase: null, directionLeftOff: null };
    const missing = !p.AddNum ? 'no house number' : !p.StreetName ? 'no street name' : !p.City ? 'no city' : !/^\d{5}$/.test(p.ZipCode ?? '') ? 'no ZIP code' : null;
    if (missing) {
      results[index] = { ...base, ...blank, outcome: 'not testable', reason: `address point has ${missing}` };
    } else {
      const line1 = [p.AddNum, p.AddNumSuffix, p.PrefixDir, p.StreetName, p.StreetType, p.SuffixDir].filter(Boolean).join(' ');
      const started = performance.now();
      const found = await geocoder.geocode({ line1, unit: null, city: p.City!, state: 'UT', postalCode: p.ZipCode! });
      const milliseconds = Math.round(performance.now() - started);
      if (found.ok) {
        results[index] = {
          ...base, outcome: 'matched', reason: null, rating: found.rating, errorMeters: Math.round(haversineMeters(found.location, p) * 10) / 10,
          countyChanged: null, milliseconds, refusedGuessErrorMeters: null, directionCase: null, directionLeftOff: found.directionLeftOff,
        };
        matchedPoints.push({ index, lat: found.location.lat, lon: found.location.lon });
      } else {
        const group = REFUSALS.find(([, pattern]) => pattern.test(found.reason))?.[0] ?? `other: ${found.reason}`;
        const text = `${line1}, ${p.City}, UT ${p.ZipCode}`;
        const guess = (await db.query<BestGuess>(BEST_GUESS, [text])).rows[0];
        const differs = (typed: string | null, matched: string | null) => typed !== null && typed.toUpperCase() !== (matched ?? '').toUpperCase();
        const swapped = guess !== undefined
          && ((differs(guess.t_pre, guess.m_pre) && guess.m_pre !== null) || (differs(guess.t_post, guess.m_post) && guess.m_post !== null));
        results[index] = {
          ...base, ...blank, outcome: 'refused', reason: group, milliseconds,
          refusedGuessErrorMeters: guess ? Math.round(haversineMeters(guess, p) * 10) / 10 : null,
          directionCase: group === 'different direction' ? (swapped ? 'swapped' : 'left off') : null,
        };
      }
    }
    done += 1;
    if (done % 250 === 0) console.error(`  ${done} of ${sample.points.length}`);
  }
}

try {
  await Promise.all(Array.from({ length: workers }, work));

  // Which county each point falls in, by the same Census outlines the rent loader uses.
  const countyOf = async (points: { lat: number; lon: number }[]): Promise<(string | null)[]> => {
    const rows = await db.query<{ i: number; fips: string | null }>(
      `SELECT p.i::int AS i, (SELECT c.statefp || c.countyfp FROM tiger.county c
                               WHERE ST_Contains(c.the_geom, ST_Transform(ST_SetSRID(ST_MakePoint(p.lon, p.lat), 4326), 4269)) LIMIT 1) AS fips
         FROM unnest($1::float8[], $2::float8[]) WITH ORDINALITY AS p(lat, lon, i)
        ORDER BY p.i`,
      [points.map((p) => p.lat), points.map((p) => p.lon)],
    );
    return rows.rows.map((r) => r.fips);
  };
  const matchedCounty = await countyOf(matchedPoints);
  const knownCounty = await countyOf(matchedPoints.map((m) => sample.points[m.index]!));
  matchedPoints.forEach((m, i) => { results[m.index]!.countyChanged = matchedCounty[i] !== knownCounty[i]; });

  const tigerYear = (await db.query<{ tiger_year: number }>('SELECT tiger_year FROM tiger.loader_variables')).rows[0]!.tiger_year;
  await writeFile(path.resolve(values.out), `${JSON.stringify({
    ranAt: new Date().toISOString(),
    sample: { file: values.sample, source: sample.source, licence: sample.licence, layerDataLastEdited: sample.layerDataLastEdited, seed: sample.seed, points: sample.points.length },
    geocoder: { data: `TIGER/Line ${tigerYear}`, scoreLimit: 'none (lifted for the trial)', rules: DEFAULT_GEOCODE_POLICY },
    results,
  })}\n`);
  console.log(`Wrote ${results.length} results to ${values.out}`);
} finally {
  await geocoder.close();
  await db.end();
}
