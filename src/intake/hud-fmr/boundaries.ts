import pg from 'pg';

/**
 * One piece of a rent area, as an outline can be drawn for it.
 *   county         a whole county (five digits)
 *   town           a county subdivision (ten digits), as HUD builds areas in New England
 *   countyInPlace  the part of a county inside a city (seven-digit Census place code)
 *   countyOutside  the rest of that county
 *   state          every county of a state or territory (two digits), for a territory HUD gives one row
 */
export type Piece =
  | { kind: 'county'; county: string }
  | { kind: 'town'; town: string }
  | { kind: 'countyInPlace'; county: string; place: string }
  | { kind: 'countyOutside'; county: string; place: string }
  | { kind: 'state'; state: string };

/**
 * County outlines, used to draw a rent area from the counties HUD says it is
 * made of. Boundary data that also holds towns and cities (loaded by
 * scripts/fmr/load-boundaries.sh) can draw the other pieces.
 */
export interface SubCountyOutlines {
  /** Every town the data holds, ten digits. */
  allTowns(): Promise<Set<string>>;
  /** Towns that touch or overlap the given shape. */
  townsTouching(shapeHex: string): Promise<string[]>;
  /** Census places the data holds, seven digits. */
  allPlaces(): Promise<Set<string>>;
  /** One outline around all the pieces. Fails if any cannot be drawn. */
  outlinePieces(pieces: readonly Piece[]): Promise<string>;
}

/**
 * County outlines, used to draw a rent area from the counties HUD says it is
 * made of. Counties are named by state and county FIPS codes together, five
 * digits. Shapes cross as hex EWKB in WGS84 (SRID 4326), the registry's own
 * coordinate system.
 */
export interface CountyBoundaries {
  /** What the outlines are, in words, for the load record. */
  describe(): Promise<string>;
  /** Every county the data holds. */
  allCounties(): Promise<Set<string>>;
  /** Counties that touch or overlap the given shape. */
  countiesTouching(shapeHex: string): Promise<string[]>;
  /** One outline around all the given counties. Fails if any is unknown. */
  outline(counties: readonly string[]): Promise<string>;
  close(): Promise<void>;
  /** Present when the data also holds towns and cities. */
  subCounty?: SubCountyOutlines;
}

/**
 * County outlines from the Census TIGER/Line data the geocoder already holds
 * (table tiger.county, every county in the country; see
 * scripts/geocoder/load-tiger.sh). That data is NAD83, which PostGIS converts
 * to WGS84 the same way the geocoder's points are converted.
 *
 * These are the full legal county outlines, which run out over coastal water.
 */
export function createTigerCountyBoundaries(config: pg.PoolConfig): CountyBoundaries {
  const pool = new pg.Pool(config);
  return {
    async describe() {
      const result = await pool.query<{ tiger_year: string | null }>('SELECT tiger_year::text FROM tiger.loader_variables');
      const year = result.rows[0]?.tiger_year;
      if (result.rows.length !== 1 || !year) throw new Error('the geocoder database does not say which TIGER year it holds');
      if (!(await hasSchema())) return `Census TIGER/Line ${year} counties`;
      const files = await pool.query<{ file: string; sha256: string }>('SELECT file, sha256 FROM fmr_boundaries.loads ORDER BY file');
      return `Census TIGER/Line ${year} counties; towns and places from ${files.rows.map((f) => `${f.file} (SHA-256 ${f.sha256.slice(0, 12)})`).join(', ')}`;
    },
    async allCounties() {
      const result = await pool.query<{ fips: string }>('SELECT statefp || countyfp AS fips FROM tiger.county');
      return new Set(result.rows.map((r) => r.fips));
    },
    async countiesTouching(shapeHex) {
      const result = await pool.query<{ fips: string }>(
        `SELECT statefp || countyfp AS fips
           FROM tiger.county
          WHERE ST_Intersects(the_geom, ST_Transform(ST_GeomFromEWKB(decode($1, 'hex')), ST_SRID(the_geom)))
          ORDER BY 1`,
        [shapeHex],
      );
      return result.rows.map((r) => r.fips);
    },
    async outline(counties) {
      const result = await pool.query<{ outline: string | null; found: number }>(
        `SELECT encode(ST_AsEWKB(ST_Multi(ST_Union(ST_Transform(the_geom, 4326)))), 'hex') AS outline, count(*)::int AS found
           FROM tiger.county
          WHERE statefp || countyfp = ANY($1)`,
        [[...counties]],
      );
      const row = result.rows[0]!;
      if (row.outline === null || row.found !== new Set(counties).size) {
        throw new Error(`county outlines are missing for some of: ${counties.join(', ')}`);
      }
      return row.outline;
    },
    close: () => pool.end(),
    subCounty: {
      async allTowns() {
        if (!(await hasSchema())) return new Set();
        const result = await pool.query<{ code: string }>('SELECT statefp || countyfp || cousubfp AS code FROM fmr_boundaries.cousub');
        return new Set(result.rows.map((r) => r.code));
      },
      async townsTouching(shapeHex) {
        if (!(await hasSchema())) return [];
        const result = await pool.query<{ code: string }>(
          `SELECT statefp || countyfp || cousubfp AS code FROM fmr_boundaries.cousub
            WHERE ST_Intersects(the_geom, ST_Transform(ST_GeomFromEWKB(decode($1, 'hex')), ST_SRID(the_geom)))
            ORDER BY 1`,
          [shapeHex],
        );
        return result.rows.map((r) => r.code);
      },
      async allPlaces() {
        if (!(await hasSchema())) return new Set();
        const result = await pool.query<{ code: string }>('SELECT statefp || placefp AS code FROM fmr_boundaries.place');
        return new Set(result.rows.map((r) => r.code));
      },
      async outlinePieces(pieces) {
        // Each piece is drawn on its own, so a piece that cannot be drawn is named, then all are joined.
        const parts: string[] = [];
        for (const p of pieces) {
          const one = await pool.query<{ shape: string | null }>(
            p.kind === 'county'
              ? 'SELECT ST_AsEWKB(ST_Transform(the_geom, 4326)) AS shape FROM tiger.county WHERE statefp || countyfp = $1'
              : p.kind === 'town'
                ? 'SELECT ST_AsEWKB(ST_Transform(the_geom, 4326)) AS shape FROM fmr_boundaries.cousub WHERE statefp || countyfp || cousubfp = $1'
                : p.kind === 'state'
                  ? 'SELECT ST_AsEWKB(ST_Transform(ST_Union(the_geom), 4326)) AS shape FROM tiger.county WHERE statefp = $1 HAVING count(*) > 0'
                  : `SELECT ST_AsEWKB(ST_Transform(${p.kind === 'countyInPlace' ? 'ST_Intersection' : 'ST_Difference'}(c.the_geom, ST_Transform(pl.the_geom, ST_SRID(c.the_geom))), 4326)) AS shape
                       FROM tiger.county c, fmr_boundaries.place pl
                      WHERE c.statefp || c.countyfp = $1 AND pl.statefp || pl.placefp = $2`,
            p.kind === 'county' ? [p.county] : p.kind === 'town' ? [p.town] : p.kind === 'state' ? [p.state] : [p.county, p.place],
          );
          const shape = one.rows[0]?.shape;
          if (!shape) throw new Error(`no outline can be drawn for ${JSON.stringify(p)}`);
          parts.push(Buffer.from(shape).toString('hex'));
        }
        const joined = await pool.query<{ outline: string }>(
          `SELECT encode(ST_AsEWKB(ST_Multi(ST_CollectionExtract(ST_MakeValid(ST_Union(ST_GeomFromEWKB(decode(p, 'hex')))), 3))), 'hex') AS outline
             FROM unnest($1::text[]) AS p`,
          [parts],
        );
        return joined.rows[0]!.outline;
      },
    },
  };
  async function hasSchema(): Promise<boolean> {
    const result = await pool.query<{ found: boolean }>("SELECT to_regclass('fmr_boundaries.cousub') IS NOT NULL AND to_regclass('fmr_boundaries.place') IS NOT NULL AS found");
    return result.rows[0]!.found;
  }
}
