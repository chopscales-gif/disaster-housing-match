import path from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate } from '../../src/db/migrate.js';
import { DEFAULT_POLICY, type MatchingPolicy } from '../../src/domain/policy.js';
import { runMatch } from '../../src/matching/engine.js';
import { createDataSource, createDisaster, recordVacancyConfirmation, registerHousehold, registerUnit, runAndRecordMatch, withDisaster, type Box } from '../../src/registry/repository.js';
import { createOsrmRouter } from '../../src/routing/osrm.js';
import { CALENDAR, dropTestDatabase } from '../support/database.js';

/**
 * Drive-time matching against the routing service built from OpenStreetMap
 * Utah data (scripts/routing/prepare.sh; docker compose --profile routing up -d
 * routing). Skipped when the service is not running.
 */
const ADMIN_URL = process.env['DATABASE_URL'] ?? 'postgres://dlth:dlth_local_only@localhost:54417/dlth';
const ROUTING_URL = process.env['ROUTING_URL'] ?? 'http://127.0.0.1:54500';
const dbName = `dlth_test_routing_${Date.now()}`;
const SALT_LAKE: Box = { minLat: 40.6, maxLat: 40.9, minLon: -112.1, maxLon: -111.7 };
const CAPITOL = { lat: 40.7756, lon: -111.8881 };
const UNIVERSITY = { lat: 40.7649, lon: -111.8421 };
const AIRPORT = { lat: 40.7899, lon: -111.9808 };
const DRIVE: MatchingPolicy = { ...DEFAULT_POLICY, version: 'drive-test', travel: 'drive_time', unneededAccessibilityFeatureSeconds: 150 };

async function routingIsUp(): Promise<boolean> {
  try {
    const res = await fetch(`${ROUTING_URL}/route/v1/driving/${CAPITOL.lon},${CAPITOL.lat};${AIRPORT.lon},${AIRPORT.lat}?overview=false`, { signal: AbortSignal.timeout(2000) });
    return res.ok;
  } catch {
    return false;
  }
}
const available = await routingIsUp();
if (!available && process.env['REQUIRE_ROUTING'] === '1') throw new Error(`No routing service at ${ROUTING_URL}`);

describe.skipIf(!available)('drive time from the Utah routing service', () => {
  const router = createOsrmRouter({ baseUrl: ROUTING_URL, label: 'OSRM v26.11.0 car, OpenStreetMap Utah (test)' });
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
    await pool?.end();
    await dropTestDatabase(admin, dbName);
    await admin?.end();
  });

  it('gives drive times in whole seconds, farther places taking longer', async () => {
    const [toAirport, toUniversity] = await router.durations(CAPITOL, [AIRPORT, UNIVERSITY]);
    // From the Capitol, the airport is farther by road than the university, and both take some minutes.
    expect(toAirport).toBeGreaterThan(600);
    expect(toUniversity).toBeGreaterThan(120);
    expect(toAirport!).toBeGreaterThan(toUniversity!);
  });

  it('runs a match by drive time, keeps the times with the run, and reproduces it from what was kept', async () => {
    const disaster = await createDisaster(pool, { declarationNumber: 'DR-ROUTE-1', name: 'Synthetic Salt Lake', declaredArea: SALT_LAKE, commutePerimeter: SALT_LAKE, ...CALENDAR });
    const source = await createDataSource(pool, { name: 'synthetic routing units', kind: 'synthetic', sourceClass: 'rental_data_api' });
    const now = new Date();
    await withDisaster(pool, disaster, 'test', async (s) => {
      for (const [ref, location] of [['near-university', UNIVERSITY], ['near-airport', AIRPORT]] as const) {
        const { id } = await registerUnit(s, {
          sourceId: source, sourceRef: ref, addressText: `${ref} (synthetic)`, location, bedrooms: 2, monthlyRentCents: 150_000, fmrCents: 150_000,
          petsAllowed: [], accessibility: {}, programFit: 'direct_lease', rentApprovalGranted: 'none',
        });
        await recordVacancyConfirmation(s, { unitId: id, stillVacant: true, channel: 'portal', confirmedAt: now });
      }
      await registerHousehold(s, { caseId: 'case-route-1', householdSize: 2, requiredAccessibility: [], pets: [], anchors: [{ kind: 'work', location: CAPITOL }], priorityTier: 1, registeredAt: now });
    });
    await expect(withDisaster(pool, disaster, 'test', (s) => runAndRecordMatch(s, DRIVE, now))).rejects.toThrow(/no routing service/);

    const { runId, run } = await withDisaster(pool, disaster, 'test', (s) => runAndRecordMatch(s, DRIVE, now, { router }));
    expect(run.outcomes[0]).toMatchObject({ outcome: 'proposed' });
    const proposed = (await pool.query('SELECT source_ref FROM units WHERE id = $1', [run.outcomes[0]!.unitId])).rows[0].source_ref;
    expect(proposed).toBe('near-university');
    expect(run.outcomes[0]!.summary).toMatch(/min by car/);
    const stored = (await pool.query('SELECT policy, clock, inputs FROM match_runs WHERE id = $1', [runId])).rows[0];
    expect(stored.inputs.drive.label).toBe('OSRM v26.11.0 car, OpenStreetMap Utah (test)');
    expect(Object.keys(stored.inputs.drive.seconds)).toHaveLength(2);
    const revive = (key: string, value: unknown) => ((key === 'registeredAt' || key === 'lastConfirmedAt') && typeof value === 'string' ? new Date(value) : value);
    const { units, households, disaster: calendar, drive } = JSON.parse(JSON.stringify(stored.inputs), revive);
    const replay = runMatch(households, units, stored.policy, stored.clock, [], calendar, drive);
    expect(JSON.parse(JSON.stringify(replay.outcomes))).toEqual(JSON.parse(JSON.stringify(run.outcomes)));
  });
});
