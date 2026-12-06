import pg from 'pg';
import { schoolKey, type SchoolDistrict, type SchoolDistricts } from '../matching/schools.js';
import type { GeoPoint, Household, Unit } from '../domain/types.js';

/**
 * School districts from the Census Bureau's TIGER/Line school district
 * boundaries, loaded into the geocoder database by
 * scripts/schools/load-districts.sh (schema school_districts).
 */
export interface DistrictLookup {
  /** What gives the districts, for the run's record: the files, their school year and checksums. */
  describe(): Promise<string>;
  /** The districts each point lies in, in order. An empty list where it lies in none the boundaries hold. */
  districtsAt(points: readonly GeoPoint[]): Promise<SchoolDistrict[][]>;
  close(): Promise<void>;
}

// Points are WGS 84 and the boundaries NAD 83. A code ending 99997 or 99998 is
// land the Census Bureau places in no district, and is never named as one.
const AT = `
  SELECT p.n::int AS n, d.kind, d.geoid, d.name
    FROM unnest($1::float8[], $2::float8[]) WITH ORDINALITY AS p(lat, lon, n)
    JOIN school_districts.districts d
      ON ST_Covers(d.the_geom, ST_Transform(ST_SetSRID(ST_MakePoint(p.lon, p.lat), 4326), 4269))
     AND right(d.geoid, 5) NOT IN ('99997', '99998')
   ORDER BY p.n, d.kind, d.geoid`;

export function createDistrictLookup(options: { connectionString: string; timeoutMs?: number }): DistrictLookup {
  const pool = new pg.Pool({ connectionString: options.connectionString, statement_timeout: options.timeoutMs ?? 30_000 });
  pool.on('error', (error) => console.error(`School district database connection lost: ${error.message}`));
  return {
    async describe() {
      const found = await pool.query<{ found: boolean }>("SELECT to_regclass('school_districts.loads') IS NOT NULL AS found");
      if (!found.rows[0]!.found) throw new Error('No school district boundaries are loaded (bash scripts/schools/load-districts.sh).');
      const files = await pool.query<{ file: string; sha256: string; school_year: string }>('SELECT file, sha256, school_year FROM school_districts.loads ORDER BY file');
      if (files.rows.length === 0) throw new Error('No school district boundaries are loaded (bash scripts/schools/load-districts.sh).');
      const years = [...new Set(files.rows.map((f) => f.school_year))].join(', ');
      return `Census TIGER/Line school districts, school year ${years}: ${files.rows.map((f) => `${f.file} (SHA-256 ${f.sha256.slice(0, 12)})`).join(', ')}`;
    },
    async districtsAt(points) {
      const out: SchoolDistrict[][] = points.map(() => []);
      if (points.length === 0) return out;
      const result = await pool.query<{ n: number; kind: SchoolDistrict['kind']; geoid: string; name: string }>(AT, [points.map((p) => p.lat), points.map((p) => p.lon)]);
      for (const r of result.rows) out[r.n - 1]!.push({ kind: r.kind, geoid: r.geoid, name: r.name });
      return out;
    },
    close: () => pool.end(),
  };
}

/**
 * Looks up the districts a run needs: those of the schools of each household
 * with one, and of each unit such a household qualifies for. Nothing else is
 * looked up, and a run with no such household asks nothing.
 */
export async function schoolDistrictsFor(lookup: DistrictLookup, pairs: readonly { household: Household; unit: Unit }[]): Promise<SchoolDistricts> {
  const schoolPoints = new Map<string, GeoPoint>();
  const unitPoints = new Map<string, GeoPoint>();
  for (const { household, unit } of pairs) {
    let hasSchool = false;
    household.anchors.forEach((anchor, i) => {
      if (anchor.kind !== 'school') return;
      hasSchool = true;
      schoolPoints.set(schoolKey(household.caseId, i), anchor.location);
    });
    if (hasSchool) unitPoints.set(unit.id, unit.location);
  }
  const label = await lookup.describe();
  const schoolKeys = [...schoolPoints.keys()];
  const unitIds = [...unitPoints.keys()];
  const found = await lookup.districtsAt([...schoolPoints.values(), ...unitPoints.values()]);
  const schools: Record<string, SchoolDistrict[]> = {};
  const units: Record<string, SchoolDistrict[]> = {};
  schoolKeys.forEach((key, i) => { schools[key] = found[i]!; });
  unitIds.forEach((id, i) => { units[id] = found[schoolKeys.length + i]!; });
  return { label, units, schools };
}
