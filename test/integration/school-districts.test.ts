import path from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate } from '../../src/db/migrate.js';
import { DEFAULT_POLICY, type MatchingPolicy } from '../../src/domain/policy.js';
import { runMatch } from '../../src/matching/engine.js';
import { createDataSource, createDisaster, recordVacancyConfirmation, registerHousehold, registerUnit, runAndRecordMatch, withDisaster, type Box } from '../../src/registry/repository.js';
import { createDistrictLookup } from '../../src/schools/districts.js';
import { CALENDAR, dropTestDatabase } from '../support/database.js';

/**
 * School districts from the Census TIGER/Line 2026 boundaries for Utah
 * (scripts/schools/load-districts.sh). Skipped when they are not loaded.
 */
const ADMIN_URL = process.env['DATABASE_URL'] ?? 'postgres://dlth:dlth_local_only@localhost:54417/dlth';
const GEOCODER_URL = process.env['GEOCODER_DATABASE_URL'] ?? 'postgres://dlth:dlth_local_only@localhost:54417/dlth_geocoder';
const dbName = `dlth_test_schools_${Date.now()}`;
const SALT_LAKE: Box = { minLat: 40.4, maxLat: 40.9, minLon: -112.1, maxLon: -111.7 };
const CAPITOL = { lat: 40.7756, lon: -111.8881 };
const UNIVERSITY = { lat: 40.7649, lon: -111.8421 };
const WEST_VALLEY = { lat: 40.6916, lon: -111.9939 };
const LAS_VEGAS = { lat: 36.17, lon: -115.14 };
const CHECK: MatchingPolicy = { ...DEFAULT_POLICY, version: 'school-test', checkSchoolDistricts: true };

async function utahLoaded(): Promise<boolean> {
  const probe = new pg.Pool({ connectionString: GEOCODER_URL });
  try {
    const r = await probe.query("SELECT 1 FROM school_districts.loads WHERE file = 'tl_2026_49_unsd.zip'");
    return r.rows.length === 1;
  } catch {
    return false;
  } finally {
    await probe.end();
  }
}
const available = await utahLoaded();
if (!available && process.env['REQUIRE_SCHOOL_DISTRICTS'] === '1') throw new Error('Utah school districts are not loaded');

describe.skipIf(!available)('school districts from the Census boundaries', () => {
  const lookup = createDistrictLookup({ connectionString: GEOCODER_URL });
  let admin: pg.Pool;
  let pool: pg.Pool;

  beforeAll(async () => {
    admin = new pg.Pool({ connectionString: ADMIN_URL });
    await admin.query(`CREATE DATABASE ${dbName}`);
    const url = new URL(ADMIN_URL);
    url.pathname = `/${dbName}`;
    pool = new pg.Pool({ connectionString: url.toString() });
    await migrate(pool, path.resolve(import.meta.dirname, '../../db/migrations'));
  });
  afterAll(async () => {
    await lookup.close();
    await pool?.end();
    await dropTestDatabase(admin, dbName);
    await admin?.end();
  });

  it('finds the district each place lies in, and none outside the states loaded', async () => {
    const [capitol, westValley, lasVegas] = await lookup.districtsAt([CAPITOL, WEST_VALLEY, LAS_VEGAS]);
    expect(capitol).toEqual([{ kind: 'unified', geoid: '4900870', name: 'Salt Lake City School District' }]);
    expect(westValley!.map((d) => d.name)).toEqual(['Granite School District']);
    expect(lasVegas).toEqual([]);
    expect(await lookup.describe()).toMatch(/^Census TIGER\/Line school districts, school year 2025-26: tl_2026_49_unsd\.zip \(SHA-256 d57fadf1e03a\)/);
  });

  it('flags a proposed unit in another district from the household\'s school, keeps the districts with the run, and reproduces it', async () => {
    const disaster = await createDisaster(pool, { declarationNumber: 'DR-SCHOOL-1', name: 'Synthetic Salt Lake', declaredArea: SALT_LAKE, commutePerimeter: SALT_LAKE, ...CALENDAR });
    const source = await createDataSource(pool, { name: 'synthetic school units', kind: 'synthetic', sourceClass: 'rental_data_api' });
    const now = new Date();
    await withDisaster(pool, disaster, 'test', async (s) => {
      const { id } = await registerUnit(s, {
        sourceId: source, sourceRef: 'west-valley', addressText: 'west-valley (synthetic)', location: WEST_VALLEY, bedrooms: 2, monthlyRentCents: 150_000, fmrCents: 150_000,
        petsAllowed: [], accessibility: {}, programFit: 'direct_lease', rentApprovalGranted: 'none',
      });
      await recordVacancyConfirmation(s, { unitId: id, stillVacant: true, channel: 'portal', confirmedAt: now });
      await registerHousehold(s, { caseId: 'case-school-1', householdSize: 2, requiredAccessibility: [], pets: [], anchors: [{ kind: 'school', location: UNIVERSITY }], priorityTier: 1, registeredAt: now });
    });
    await expect(withDisaster(pool, disaster, 'test', (s) => runAndRecordMatch(s, CHECK, now))).rejects.toThrow(/no school district boundaries/);

    const { runId, run } = await withDisaster(pool, disaster, 'test', (s) => runAndRecordMatch(s, CHECK, now, { districts: lookup }));
    expect(run.outcomes[0]).toMatchObject({ outcome: 'proposed' });
    // The unit's source did not say which utilities the rent covers, which raises a flag of its own.
    expect(run.outcomes[0]!.flags.map((f) => f.code)).toEqual(['rent_may_exclude_utilities', 'school_in_other_district']);
    expect(run.outcomes[0]!.flags[1]!.detail).toMatch(/This unit is in Granite School District; the household's school is in Salt Lake City School District\./);
    const stored = (await pool.query('SELECT policy, clock, inputs FROM match_runs WHERE id = $1', [runId])).rows[0];
    expect(stored.inputs.schools.label).toMatch(/tl_2026_49_unsd\.zip/);
    const revive = (key: string, value: unknown) => ((key === 'registeredAt' || key === 'lastConfirmedAt') && typeof value === 'string' ? new Date(value) : value);
    const { units, households, disaster: calendar, schools } = JSON.parse(JSON.stringify(stored.inputs), revive);
    const replay = runMatch(households, units, stored.policy, stored.clock, [], calendar, undefined, schools);
    expect(JSON.parse(JSON.stringify(replay.outcomes))).toEqual(JSON.parse(JSON.stringify(run.outcomes)));
  });
});
