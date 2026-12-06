import path from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate } from '../../src/db/migrate.js';
import { createTigerCountyBoundaries, type CountyBoundaries } from '../../src/intake/hud-fmr/boundaries.js';
import { parseCountyFile, type HudFmrArea } from '../../src/intake/hud-fmr/county-file.js';
import { loadFmr } from '../../src/intake/hud-fmr/load.js';
import { openRelease, parseRelease, type FmrRelease } from '../../src/intake/hud-fmr/release.js';
import { readWorkbook } from '../../src/intake/hud-fmr/xlsx.js';
import { createFmrArea, findFmr } from '../../src/intake/store.js';
import { createDisaster, withDisaster, type Box } from '../../src/registry/repository.js';
import { CALENDAR, dropTestDatabase } from '../support/database.js';

/**
 * Runs against the local Docker database (npm run db:up), in a fresh throwaway
 * database. The first part uses a made-up map of five box-shaped counties. The
 * last part uses the real HUD file and real Census county outlines, and is
 * skipped on a machine without the geocoder database (set REQUIRE_GEOCODER=1
 * to fail instead).
 */
const ADMIN_URL = process.env['DATABASE_URL'] ?? 'postgres://dlth:dlth_local_only@localhost:54417/dlth';
const GEOCODER_URL = process.env['GEOCODER_DATABASE_URL'] ?? 'postgres://dlth:dlth_local_only@localhost:54417/dlth_geocoder';
const dbName = `dlth_test_fmr_${Date.now()}`;

let admin: pg.Pool;
let pool: pg.Pool;
let disasterCount = 0;

/** The made-up map. County 49003 lies outside the perimeter; 49001 is far from it; 33003 is in a state HUD divides by town. */
const COUNTIES: Record<string, Box> = {
  '49003': { minLat: 34.85, maxLat: 35.15, minLon: -90.6, maxLon: -90.4 },
  '49011': { minLat: 34.85, maxLat: 35.15, minLon: -90.4, maxLon: -90.0 },
  '49057': { minLat: 34.85, maxLat: 35.15, minLon: -90.0, maxLon: -89.85 },
  '33003': { minLat: 34.85, maxLat: 35.15, minLon: -89.85, maxLon: -89.75 },
  '49001': { minLat: 33.0, maxLat: 33.5, minLon: -90.4, maxLon: -90.0 },
};
const AREA: Box = { minLat: 34.9, maxLat: 35.1, minLon: -90.1, maxLon: -89.9 };
const PERIMETER: Box = { minLat: 34.7, maxLat: 35.3, minLon: -90.3, maxLon: -89.7 };
const IN_49003 = { lat: 35, lon: -90.5 };
const IN_49011 = { lat: 35, lon: -90.2 };
const IN_49057 = { lat: 35, lon: -89.9 };
const IN_33003 = { lat: 35, lon: -89.8 };
const IN_49001 = { lat: 33.2, lon: -90.2 };

const envelope = (box: Box) => `ST_MakeEnvelope(${box.minLon}, ${box.minLat}, ${box.maxLon}, ${box.maxLat}, 4326)`;

/** County outlines from the made-up map, worked out by the test database. */
function fakeBoundaries(): CountyBoundaries {
  return {
    describe: async () => 'made-up test counties',
    allCounties: async () => new Set(Object.keys(COUNTIES)),
    async countiesTouching(shapeHex) {
      const touching: string[] = [];
      for (const [fips, box] of Object.entries(COUNTIES)) {
        const result = await pool.query<{ hit: boolean }>(`SELECT ST_Intersects(${envelope(box)}, ST_GeomFromEWKB(decode($1, 'hex'))) AS hit`, [shapeHex]);
        if (result.rows[0]!.hit) touching.push(fips);
      }
      return touching.sort();
    },
    async outline(counties) {
      const boxes = counties.map((fips) => {
        const box = COUNTIES[fips];
        if (!box) throw new Error(`no outline for ${fips}`);
        return envelope(box);
      });
      const result = await pool.query<{ outline: string }>(`SELECT encode(ST_AsEWKB(ST_Multi(ST_Union(ARRAY[${boxes.join(', ')}]))), 'hex') AS outline`);
      return result.rows[0]!.outline;
    },
    close: async () => undefined,
  };
}

function hudArea(code: string, name: string, ratesCents: number[], counties: string[], towns: [string, string][] = []): HudFmrArea {
  return {
    hudAreaCode: code,
    name,
    metropolitan: code.startsWith('METRO'),
    ratesCents,
    parts: [
      ...counties.map((countyFips) => ({ state: 'XX', countyFips, subdivisionFips: null, label: `County ${countyFips}` })),
      ...towns.map(([countyFips, town]) => ({ state: 'XX', countyFips, subdivisionFips: town, label: `Town ${town}` })),
    ],
  };
}

const METRO_RATES = [100_000, 110_000, 130_000, 170_000, 200_000];
const WEBER_RATES = [80_000, 90_000, 110_000, 150_000, 180_000];
const METRO = hudArea('METRO00001M00001', 'Two County Metro', METRO_RATES, ['49003', '49011']);
const WEBER = hudArea('NCNTY49057N49057', 'County 49057', WEBER_RATES, ['49057']);
const BEAVER = hudArea('NCNTY49001N49001', 'County 49001', WEBER_RATES, ['49001']);
const TOWNS = hudArea('NCNTY33003N33003', 'County 33003', WEBER_RATES, [], [['33003', '34500']]);
const AREAS = [METRO, WEBER, BEAVER, TOWNS];

function release(overrides: Partial<FmrRelease> = {}): FmrRelease {
  return parseRelease({
    fiscalYear: 2027,
    file: 'FY27_FMRs.xlsx',
    sha256: 'a'.repeat(64),
    publishedAt: 'https://www.huduser.gov/portal/datasets/fmr.html',
    retrievedOn: '2026-11-21',
    notInEffect: [],
    notInEffectSource: null,
    countyParts: [],
    noCountyBoundary: [],
    ...overrides,
  });
}

async function newDisaster(commutePerimeter: Box = PERIMETER, declaredArea: Box = AREA): Promise<string> {
  disasterCount += 1;
  return createDisaster(pool, { declarationNumber: `DR-FMR-${disasterCount}`, name: `Synthetic ${disasterCount}`, declaredArea, commutePerimeter, ...CALENDAR });
}

/** A day on which FY 2027 rents are in force. */
const DURING_FY27 = new Date('2026-11-21T12:00:00Z');

/** The rent limit at a place, without the area's row id. */
const lookUp = (disasterId: string, location: { lat: number; lon: number }, bedrooms = 2, asOf = DURING_FY27) =>
  withDisaster(pool, disasterId, 'tester', async (s) => {
    const found = await findFmr(s, location, bedrooms, asOf);
    return found.ok ? { ok: true, fmrCents: found.fmrCents, areaName: found.areaName } : found;
  });

/** Where the limit at a place comes from: fiscal year and load. */
async function sourceOf(disasterId: string, location: { lat: number; lon: number }, asOf = DURING_FY27) {
  const found = await withDisaster(pool, disasterId, 'tester', (s) => findFmr(s, location, 2, asOf));
  if (!found.ok) throw new Error(found.reason);
  const row = await pool.query<{ load_id: string }>('SELECT load_id::text FROM fmr_areas WHERE id = $1', [found.areaId]);
  return { fiscalYear: found.fiscalYear, loadId: row.rows[0]!.load_id };
}

const count = async (sql: string, params: unknown[]) => (await pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${sql}`, params)).rows[0]!.n;

beforeAll(async () => {
  admin = new pg.Pool({ connectionString: ADMIN_URL });
  await admin.query(`CREATE DATABASE ${dbName}`);
  const url = new URL(ADMIN_URL);
  url.pathname = `/${dbName}`;
  pool = new pg.Pool({ connectionString: url.toString() });
  await migrate(pool, path.resolve(import.meta.dirname, '../../db/migrations'));
});

afterAll(async () => {
  await pool?.end();
  await dropTestDatabase(admin, dbName);
  await admin?.end();
});

describe('loading HUD rents for a disaster', () => {
  let disaster: string;
  let loadId: string;

  beforeAll(async () => {
    disaster = await newDisaster();
    const result = await loadFmr(pool, fakeBoundaries(), { disasterId: disaster, release: release(), areas: AREAS, actor: 'loader' });
    loadId = result.loadId;
    expect(result).toEqual({
      loadId,
      boundaryData: 'made-up test counties',
      loaded: [
        { name: 'Two County Metro', hudAreaCode: 'METRO00001M00001', counties: ['49003', '49011'] },
        { name: 'County 49057', hudAreaCode: 'NCNTY49057N49057', counties: ['49057'] },
      ],
      notLoaded: [{ what: 'county 33003', reason: 'HUD builds rent areas from towns in this state, and the town outlines are not loaded (scripts/fmr/load-boundaries.sh).' }],
      replacedLoadId: null,
    });
  });

  it('gives each place the rent of its area', async () => {
    expect(await lookUp(disaster, IN_49011)).toEqual({ ok: true, fmrCents: 130_000, areaName: 'Two County Metro' });
    expect(await lookUp(disaster, IN_49057, 0)).toEqual({ ok: true, fmrCents: 80_000, areaName: 'County 49057' });
    expect(await lookUp(disaster, IN_49057, 5)).toEqual({ ok: true, fmrCents: 207_000, areaName: 'County 49057' });
  });

  it('loads an area whole, including a county outside the commute perimeter', async () => {
    expect(await lookUp(disaster, IN_49003)).toEqual({ ok: true, fmrCents: 130_000, areaName: 'Two County Metro' });
  });

  it('loads nothing for an area that does not touch the perimeter, or for a town-based state', async () => {
    expect(await lookUp(disaster, IN_49001)).toEqual({ ok: false, reason: 'No Fair Market Rent area covers this location.' });
    expect(await lookUp(disaster, IN_33003)).toEqual({ ok: false, reason: 'No Fair Market Rent area covers this location.' });
  });

  it('records the load, where the data came from, and what was left out', async () => {
    const { rows } = await pool.query(
      'SELECT disaster_id, fiscal_year, source_file, source_sha256, source_url, boundary_data, not_loaded, loaded_by FROM fmr_loads WHERE id = $1',
      [loadId],
    );
    expect(rows).toEqual([
      {
        disaster_id: disaster,
        fiscal_year: 2027,
        source_file: 'FY27_FMRs.xlsx',
        source_sha256: 'a'.repeat(64),
        source_url: 'https://www.huduser.gov/portal/datasets/fmr.html',
        boundary_data: 'made-up test counties',
        not_loaded: [{ what: 'county 33003', reason: 'HUD builds rent areas from towns in this state, and the town outlines are not loaded (scripts/fmr/load-boundaries.sh).' }],
        loaded_by: 'loader',
      },
    ]);
    const areas = await pool.query(
      'SELECT name, hud_area_code, county_fips, load_id::text, ST_IsValid(area) AS valid FROM fmr_areas WHERE disaster_id = $1 ORDER BY hud_area_code',
      [disaster],
    );
    expect(areas.rows).toEqual([
      { name: 'Two County Metro', hud_area_code: 'METRO00001M00001', county_fips: ['49003', '49011'], load_id: loadId, valid: true },
      { name: 'County 49057', hud_area_code: 'NCNTY49057N49057', county_fips: ['49057'], load_id: loadId, valid: true },
    ]);
  });

  it('writes an audit entry for the load', async () => {
    const { rows } = await pool.query("SELECT actor, entity, entity_id, detail FROM audit_log WHERE disaster_id = $1 AND action = 'fmr.loaded'", [disaster]);
    expect(rows).toEqual([
      {
        actor: 'loader',
        entity: 'fmr_load',
        entity_id: loadId,
        detail: {
          fiscalYear: 2027, sourceFile: 'FY27_FMRs.xlsx', sourceSha256: 'a'.repeat(64), boundaryData: 'made-up test counties',
          areasLoaded: 2, notLoaded: 1, replacedLoadId: null,
        },
      },
    ]);
  });

  it('does not let a load record be changed or removed', async () => {
    await expect(pool.query("UPDATE fmr_loads SET loaded_by = 'someone else' WHERE id = $1", [loadId])).rejects.toThrow();
    await expect(pool.query('DELETE FROM fmr_loads WHERE id = $1', [loadId])).rejects.toThrow();
  });

  it('shows a disaster only its own loads', async () => {
    const other = await newDisaster();
    const seen = (id: string) => withDisaster(pool, id, 'tester', async (s) => (await s.client.query('SELECT id::text FROM fmr_loads')).rows);
    expect(await seen(disaster)).toEqual([{ id: loadId }]);
    expect(await seen(other)).toEqual([]);
    expect(await lookUp(other, IN_49011)).toMatchObject({ ok: false });
  });

  it('refuses a second load for the same fiscal year unless it is a replacement', async () => {
    await expect(loadFmr(pool, fakeBoundaries(), { disasterId: disaster, release: release(), areas: AREAS, actor: 'loader' })).rejects.toThrow(
      /FY 2027 rents were already loaded for this disaster/,
    );
    expect(await count('fmr_loads WHERE disaster_id = $1', [disaster])).toBe(1);
    expect(await count('fmr_areas WHERE disaster_id = $1', [disaster])).toBe(2);
  });

  it('lets a revised file take over, and keeps the earlier load on record', async () => {
    const revised = [{ ...METRO, ratesCents: METRO_RATES.map((r) => r + 5_000) }, WEBER, BEAVER, TOWNS];
    const result = await loadFmr(pool, fakeBoundaries(), {
      disasterId: disaster, release: release({ sha256: 'b'.repeat(64) }), areas: revised, actor: 'loader', replace: true,
    });
    expect(result.replacedLoadId).toBe(loadId);
    expect(await sourceOf(disaster, IN_49011)).toEqual({ fiscalYear: 2027, loadId: result.loadId });
    expect(await lookUp(disaster, IN_49011)).toEqual({ ok: true, fmrCents: 135_000, areaName: 'Two County Metro' });
    expect(await lookUp(disaster, IN_49057)).toEqual({ ok: true, fmrCents: 110_000, areaName: 'County 49057' });
    expect(await count('fmr_loads WHERE disaster_id = $1', [disaster])).toBe(2);
    expect(await count('fmr_areas WHERE disaster_id = $1 AND load_id = $2', [disaster, loadId])).toBe(2);
  });
});

describe('rents loaded before their fiscal year starts', () => {
  const lastYear = [{ ...METRO, ratesCents: METRO_RATES.map((r) => r - 10_000) }, { ...WEBER, ratesCents: WEBER_RATES.map((r) => r - 10_000) }, BEAVER, TOWNS];

  it('uses the earlier year until October 1, Eastern time, and the new year from then', async () => {
    const disaster = await newDisaster();
    await loadFmr(pool, fakeBoundaries(), { disasterId: disaster, release: release({ fiscalYear: 2026, file: 'FY26_FMRs.xlsx' }), areas: lastYear, actor: 'loader' });
    await loadFmr(pool, fakeBoundaries(), { disasterId: disaster, release: release(), areas: AREAS, actor: 'loader' });
    // 03:59 UTC on October 1 is still September 30 in Washington.
    expect((await sourceOf(disaster, IN_49057, new Date('2026-10-01T03:59:59Z'))).fiscalYear).toBe(2026);
    expect((await sourceOf(disaster, IN_49057, new Date('2026-10-01T04:00:00Z'))).fiscalYear).toBe(2027);
    expect(await lookUp(disaster, IN_49057, 2, new Date('2026-09-15T12:00:00Z'))).toMatchObject({ ok: true, fmrCents: 100_000 });
    expect(await lookUp(disaster, IN_49057, 2, new Date('2027-03-01T12:00:00Z'))).toMatchObject({ ok: true, fmrCents: 110_000 });
  });

  it('gives no limit when the only year loaded has not started, and says when it does', async () => {
    const disaster = await newDisaster();
    await loadFmr(pool, fakeBoundaries(), { disasterId: disaster, release: release(), areas: AREAS, actor: 'loader' });
    expect(await lookUp(disaster, IN_49057, 2, new Date('2026-09-30T12:00:00Z'))).toEqual({
      ok: false,
      reason: 'The only Fair Market Rent loaded for this location is for fiscal year 2027, which is not in force until October 1, 2026.',
    });
  });

  it('keeps using the last year loaded after a newer year has started and was never loaded', async () => {
    const disaster = await newDisaster();
    await loadFmr(pool, fakeBoundaries(), { disasterId: disaster, release: release(), areas: AREAS, actor: 'loader' });
    expect((await sourceOf(disaster, IN_49057, new Date('2028-01-15T12:00:00Z'))).fiscalYear).toBe(2027);
  });
});

describe('an area whose new rents HUD has not put in force', () => {
  it('keeps the rent of the earlier fiscal year when that year was loaded', async () => {
    const disaster = await newDisaster();
    const lastYear = [{ ...METRO, ratesCents: METRO_RATES.map((r) => r - 10_000) }, { ...WEBER, ratesCents: WEBER_RATES.map((r) => r - 10_000) }, BEAVER, TOWNS];
    await loadFmr(pool, fakeBoundaries(), { disasterId: disaster, release: release({ fiscalYear: 2026, file: 'FY26_FMRs.xlsx' }), areas: lastYear, actor: 'loader' });
    const result = await loadFmr(pool, fakeBoundaries(), {
      disasterId: disaster,
      release: release({ notInEffect: [{ hudAreaCode: METRO.hudAreaCode, name: METRO.name, reason: 'FY 2026 rents remain in effect.' }] }),
      areas: AREAS,
      actor: 'loader',
    });
    expect(result.loaded.map((a) => a.name)).toEqual(['County 49057']);
    expect(result.replacedLoadId).toBeNull();
    expect((await sourceOf(disaster, IN_49011)).fiscalYear).toBe(2026);
    expect(await sourceOf(disaster, IN_49057)).toEqual({ fiscalYear: 2027, loadId: result.loadId });
    expect(await lookUp(disaster, IN_49011)).toEqual({ ok: true, fmrCents: 120_000, areaName: 'Two County Metro' });
    expect(await lookUp(disaster, IN_49057)).toEqual({ ok: true, fmrCents: 110_000, areaName: 'County 49057' });
  });

  it('has no rent when the earlier year was not loaded', async () => {
    const disaster = await newDisaster();
    await loadFmr(pool, fakeBoundaries(), {
      disasterId: disaster,
      release: release({ notInEffect: [{ hudAreaCode: METRO.hudAreaCode, name: METRO.name, reason: 'FY 2026 rents remain in effect.' }] }),
      areas: AREAS,
      actor: 'loader',
    });
    expect(await lookUp(disaster, IN_49011)).toEqual({ ok: false, reason: 'No Fair Market Rent area covers this location.' });
  });
});

describe('a load that cannot go ahead', () => {
  it('refuses when rent areas were entered by hand', async () => {
    const disaster = await newDisaster();
    await createFmrArea(pool, { disasterId: disaster, name: 'By hand', fiscalYear: 2027, area: AREA, ratesCents: WEBER_RATES });
    await expect(loadFmr(pool, fakeBoundaries(), { disasterId: disaster, release: release(), areas: AREAS, actor: 'loader' })).rejects.toThrow(
      /entered by hand/,
    );
    expect(await count('fmr_loads WHERE disaster_id = $1', [disaster])).toBe(0);
  });

  it('refuses, and writes nothing, when nothing can be loaded', async () => {
    const nowhere: Box = { minLat: 10, maxLat: 10.5, minLon: -50, maxLon: -49.5 };
    const empty = await newDisaster(nowhere, { minLat: 10.1, maxLat: 10.2, minLon: -49.9, maxLon: -49.8 });
    await expect(loadFmr(pool, fakeBoundaries(), { disasterId: empty, release: release(), areas: AREAS, actor: 'loader' })).rejects.toThrow(
      /Nothing can be loaded for this disaster:\n- no county touches its commute perimeter/,
    );
    const townsOnly: Box = { minLat: 34.9, maxLat: 35.1, minLon: -89.84, maxLon: -89.76 };
    const towns = await newDisaster(townsOnly, { minLat: 34.95, maxLat: 35.05, minLon: -89.82, maxLon: -89.78 });
    await expect(loadFmr(pool, fakeBoundaries(), { disasterId: towns, release: release(), areas: AREAS, actor: 'loader' })).rejects.toThrow(
      /county 33003: HUD builds rent areas from towns/,
    );
    expect(await count('fmr_loads WHERE disaster_id = ANY($1)', [[empty, towns]])).toBe(0);
    expect(await count('audit_log WHERE disaster_id = ANY($1)', [[empty, towns]])).toBe(0);
  });

  it('writes nothing when it fails part way through', async () => {
    const disaster = await newDisaster();
    const broken: CountyBoundaries = {
      ...fakeBoundaries(),
      outline: async (counties) => {
        if (counties.includes('49057')) throw new Error('outline lost');
        return fakeBoundaries().outline(counties);
      },
    };
    await expect(loadFmr(pool, broken, { disasterId: disaster, release: release(), areas: AREAS, actor: 'loader' })).rejects.toThrow('outline lost');
    expect(await count('fmr_loads WHERE disaster_id = $1', [disaster])).toBe(0);
    expect(await count('fmr_areas WHERE disaster_id = $1', [disaster])).toBe(0);
  });

  it('refuses a disaster that does not exist, and a load with no name on it', async () => {
    const input = { release: release(), areas: AREAS };
    await expect(loadFmr(pool, fakeBoundaries(), { ...input, disasterId: '00000000-0000-4000-8000-000000000000', actor: 'loader' })).rejects.toThrow(/does not exist/);
    await expect(loadFmr(pool, fakeBoundaries(), { ...input, disasterId: 'not-an-id', actor: 'loader' })).rejects.toThrow(/UUID/);
    await expect(loadFmr(pool, fakeBoundaries(), { ...input, disasterId: await newDisaster(), actor: '' })).rejects.toThrow(/actor/);
  });
});

async function tigerCountiesAreLoaded(): Promise<boolean> {
  const probe = new pg.Client({ connectionString: GEOCODER_URL });
  try {
    await probe.connect();
    const result = await probe.query("SELECT 1 FROM tiger.county WHERE statefp = '49'");
    return result.rowCount === 29;
  } catch {
    return false;
  } finally {
    await probe.end().catch(() => undefined);
  }
}

const tigerAvailable = await tigerCountiesAreLoaded();
if (!tigerAvailable && process.env['REQUIRE_GEOCODER'] === '1') throw new Error(`No Census county outlines at ${GEOCODER_URL}`);

describe.skipIf(!tigerAvailable)('the published FY 2027 file with Census county outlines', () => {
  const boundaries = createTigerCountyBoundaries({ connectionString: GEOCODER_URL });
  let disaster: string;
  let loaded: string[];
  afterAll(() => boundaries.close());

  beforeAll(async () => {
    // A synthetic disaster around Salt Lake City. The perimeter reaches into Davis County to the north.
    disaster = await newDisaster(
      { minLat: 40.5, maxLat: 41.0, minLon: -112.05, maxLon: -111.75 },
      { minLat: 40.7, maxLat: 40.8, minLon: -111.95, maxLon: -111.85 },
    );
    const { release: published, workbook } = await openRelease(path.resolve(import.meta.dirname, '../../data/hud/fy2027-fmr.json'));
    const areas = parseCountyFile(readWorkbook(workbook), published.fiscalYear);
    const result = await loadFmr(pool, boundaries, { disasterId: disaster, release: published, areas, actor: 'loader' });
    loaded = result.loaded.map((a) => a.name);
    expect(result.boundaryData).toMatch(/^Census TIGER\/Line \d{4} counties/);
    expect(result.notLoaded).toEqual([]);
  });

  it('loads the areas around Salt Lake City', () => {
    expect(loaded).toContain('Salt Lake City, UT HUD Metro FMR Area');
    expect(loaded).toContain('Ogden, UT MSA');
  });

  it('gives the Utah State Capitol the Salt Lake City rents HUD printed', async () => {
    const capitol = { lat: 40.7756, lon: -111.8881 };
    const expected = [1202, 1349, 1615, 2143, 2439];
    for (const [bedrooms, dollars] of expected.entries()) {
      expect(await lookUp(disaster, capitol, bedrooms)).toEqual({ ok: true, fmrCents: dollars * 100, areaName: 'Salt Lake City, UT HUD Metro FMR Area' });
    }
  });

  it('gives Ogden, in a county outside the perimeter, the Ogden rents', async () => {
    // Ogden Municipal Building, 2549 Washington Blvd, Weber County.
    expect(await lookUp(disaster, { lat: 41.2196, lon: -111.9731 })).toEqual({ ok: true, fmrCents: 159_100, areaName: 'Ogden, UT MSA' });
  });

  it('has no rent for a place in an area that was not loaded', async () => {
    // St. George, Washington County, in the far south-west of Utah.
    expect(await lookUp(disaster, { lat: 37.1041, lon: -113.5841 })).toEqual({ ok: false, reason: 'No Fair Market Rent area covers this location.' });
  });

  it('stores outlines the database accepts as valid', async () => {
    expect(await count('fmr_areas WHERE disaster_id = $1 AND NOT ST_IsValid(area)', [disaster])).toBe(0);
  });
});

async function townOutlinesAreLoaded(): Promise<boolean> {
  const probe = new pg.Client({ connectionString: GEOCODER_URL });
  try {
    await probe.connect();
    const result = await probe.query("SELECT 1 FROM fmr_boundaries.cousub WHERE statefp = '50' LIMIT 1");
    return result.rowCount === 1;
  } catch {
    return false;
  } finally {
    await probe.end().catch(() => undefined);
  }
}
const townsAvailable = tigerAvailable && (await townOutlinesAreLoaded());

/**
 * Towns, a county HUD splits by a city, and a territory, with the published
 * file and Census outlines (scripts/fmr/load-boundaries.sh). The answer at
 * each point is worked out apart from the loader: which Census town or city
 * part holds the point, and which HUD area lists it.
 */
describe.skipIf(!townsAvailable)('the published FY 2027 file beyond whole counties', () => {
  const boundaries = createTigerCountyBoundaries({ connectionString: GEOCODER_URL });
  const geo = new pg.Pool({ connectionString: GEOCODER_URL });
  let areas: HudFmrArea[];
  let published: FmrRelease;
  afterAll(async () => {
    await boundaries.close();
    await geo.end();
  });
  beforeAll(async () => {
    const opened = await openRelease(path.resolve(import.meta.dirname, '../../data/hud/fy2027-fmr.json'));
    published = opened.release;
    areas = parseCountyFile(readWorkbook(opened.workbook), published.fiscalYear);
  });
  const areaListing = (code: string) => areas.find((a) => a.parts.some((p) => p.countyFips + (p.subdivisionFips ?? '') === code))!;
  const load = async (box: Box) => {
    const disaster = await newDisaster(box, box);
    const result = await loadFmr(pool, boundaries, { disasterId: disaster, release: published, areas, actor: 'loader' });
    return { disaster, result };
  };

  it('draws Vermont areas from towns, and gives the State House the rents of the area that lists Montpelier', async () => {
    const { disaster, result } = await load({ minLat: 44.2, maxLat: 44.35, minLon: -72.7, maxLon: -72.45 });
    expect(result.boundaryData).toMatch(/towns and places from .*tl_2025_50_cousub\.zip/);
    const stateHouse = { lat: 44.2624, lon: -72.5806 };
    const town = (await geo.query<{ code: string; name: string }>(
      `SELECT statefp || countyfp || cousubfp AS code, name FROM fmr_boundaries.cousub WHERE ST_Contains(the_geom, ST_SetSRID(ST_Point($1, $2), 4269))`,
      [stateHouse.lon, stateHouse.lat])).rows;
    expect(town.map((t) => t.name)).toEqual(['Montpelier']);
    const expected = areaListing(town[0]!.code);
    expect(await lookUp(disaster, stateHouse)).toEqual({ ok: true, fmrCents: expected.ratesCents[2], areaName: expected.name });
    expect(result.loaded.find((a) => a.name === expected.name)!.counties).toContain(town[0]!.code);
    expect(await count('fmr_areas WHERE disaster_id = $1 AND NOT ST_IsValid(area)', [disaster])).toBe(0);
  });

  it('gives the Sullivan city part of Crawford County the St. Louis rents, and the rest of the county its own', async () => {
    const { disaster, result } = await load({ minLat: 37.9, maxLat: 38.3, minLon: -91.4, maxLon: -91.0 });
    expect(result.notLoaded).toEqual([]);
    const inside = (await geo.query<{ lat: number; lon: number }>(
      `SELECT ST_Y(p) AS lat, ST_X(p) AS lon FROM (
         SELECT ST_Transform(ST_PointOnSurface(ST_Intersection(c.the_geom, ST_Transform(pl.the_geom, ST_SRID(c.the_geom)))), 4326) AS p
           FROM tiger.county c, fmr_boundaries.place pl
          WHERE c.statefp || c.countyfp = '29055' AND pl.statefp || pl.placefp = '2971440') x`)).rows[0]!;
    const stLouis = areaListing('29056');
    const crawford = areaListing('29055');
    expect(stLouis.name).toBe('St. Louis, MO-IL HUD Metro FMR Area');
    expect(await lookUp(disaster, inside)).toEqual({ ok: true, fmrCents: stLouis.ratesCents[2], areaName: stLouis.name });
    // Steelville, the county seat, is outside Sullivan.
    expect(await lookUp(disaster, { lat: 37.9681, lon: -91.3546 })).toEqual({ ok: true, fmrCents: crawford.ratesCents[2], areaName: crawford.name });
  });

  it('draws American Samoa from its Census districts', async () => {
    const { disaster, result } = await load({ minLat: -14.4, maxLat: -14.2, minLon: -170.9, maxLon: -170.5 });
    const samoa = areaListing('60999');
    expect(result.loaded.map((a) => a.name)).toEqual([samoa.name]);
    // Pago Pago.
    expect(await lookUp(disaster, { lat: -14.2781, lon: -170.7025 })).toEqual({ ok: true, fmrCents: samoa.ratesCents[2], areaName: samoa.name });
  });
});
