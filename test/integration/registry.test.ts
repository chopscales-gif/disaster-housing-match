import path from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate } from '../../src/db/migrate.js';
import { DEFAULT_POLICY } from '../../src/domain/policy.js';
import { runMatch } from '../../src/matching/engine.js';
import {
  changeUnitStatus,
  createDataSource,
  createDisaster,
  loadDisasterCalendar,
  loadHouseholds,
  loadUnits,
  recordVacancyConfirmation,
  registerHousehold,
  registerUnit,
  runAndRecordMatch,
  setDisasterCalendar,
  withDisaster,
  type NewUnit,
} from '../../src/registry/repository.js';
import { generateSynthetic } from '../../src/synthetic/generate.js';
import { setAside } from '../support/placement.js';
import { CALENDAR, dropTestDatabase } from '../support/database.js';

/**
 * Runs against the local Docker database (npm run db:up). Each run works in a
 * fresh throwaway database so it never touches other data.
 */
const ADMIN_URL = process.env['DATABASE_URL'] ?? 'postgres://dlth:dlth_local_only@localhost:54417/dlth';
const NOW = new Date('2026-11-21T12:00:00Z');
const dbName = `dlth_test_${Date.now()}`;

let admin: pg.Pool;
let pool: pg.Pool;
let sourceId: string;
let disasterA: string;
let disasterB: string;
const synthetic = generateSynthetic({ seed: 42, disasterId: 'unused', households: 60, units: 80, now: NOW });

function newUnit(ref: string, overrides: Partial<NewUnit> = {}): NewUnit {
  return {
    sourceId,
    sourceRef: ref,
    addressText: `${ref} Synthetic Street`,
    location: { lat: 35, lon: -90 },
    bedrooms: 2,
    monthlyRentCents: 150_000,
    fmrCents: 150_000,
    petsAllowed: [],
    accessibility: {},
    programFit: 'direct_lease',
    rentApprovalGranted: 'none',
    ...overrides,
  };
}

beforeAll(async () => {
  admin = new pg.Pool({ connectionString: ADMIN_URL });
  await admin.query(`CREATE DATABASE ${dbName}`);
  const url = new URL(ADMIN_URL);
  url.pathname = `/${dbName}`;
  pool = new pg.Pool({ connectionString: url.toString() });
  await migrate(pool, path.resolve(import.meta.dirname, '../../db/migrations'));

  sourceId = await createDataSource(pool, { name: 'synthetic-generator', kind: 'synthetic', sourceClass: 'rental_data_api' });
  const boxes = { declaredArea: synthetic.declaredArea, commutePerimeter: synthetic.commutePerimeter };
  disasterA = await createDisaster(pool, { declarationNumber: 'DR-TEST-A', name: 'Synthetic A', ...boxes, ...CALENDAR });
  disasterB = await createDisaster(pool, { declarationNumber: 'DR-TEST-B', name: 'Synthetic B', ...boxes, ...CALENDAR });
});

afterAll(async () => {
  await pool?.end();
  await dropTestDatabase(admin, dbName);
  await admin?.end();
});

describe('migrations', () => {
  it('are a no-op the second time', async () => {
    expect(await migrate(pool, path.resolve(import.meta.dirname, '../../db/migrations'))).toEqual([]);
  });
});

describe("a disaster's calendar", () => {
  const boxes = () => ({ declaredArea: synthetic.declaredArea, commutePerimeter: synthetic.commutePerimeter });

  it('is required of a new disaster, and is a real zone and a real day', async () => {
    const make = (declarationNumber: string, calendar: { timeZone: string; declaredOn: string }) =>
      createDisaster(pool, { declarationNumber, name: 'Synthetic calendar', ...boxes(), ...calendar });
    await expect(make('DR-CAL-1', { timeZone: 'MST', declaredOn: '2026-11-01' })).rejects.toThrow(/is not a region and place/);
    await expect(make('DR-CAL-1', { timeZone: 'America/Denver', declaredOn: '2026-02-30' })).rejects.toThrow(/is not a calendar day/);
    // The database refuses what the code would, whoever writes the row.
    const insert = (zone: string | null, day: string | null) => pool.query(
      `INSERT INTO disasters (declaration_number, name, declared_area, commute_perimeter, time_zone, declared_on)
       SELECT 'DR-CAL-RAW', 'raw', declared_area, commute_perimeter, $2, $3::date FROM disasters WHERE id = $1`, [disasterA, zone, day]);
    await expect(insert(null, '2026-11-01')).rejects.toThrow(/disasters_calendar_known/);
    await expect(insert('America/Denver', null)).rejects.toThrow(/disasters_calendar_known/);
    for (const zone of ['MST', 'Etc/GMT+7', 'posix/America/Denver', 'America/Nowhere']) {
      await expect(insert(zone, '2026-11-01')).rejects.toThrow(/is not a region and place this database knows/);
    }
    expect((await pool.query(`SELECT 1 FROM disasters WHERE declaration_number LIKE 'DR-CAL-%'`)).rowCount).toBe(0);
  });

  it('is corrected by name and reason, and the change is on the audit log', async () => {
    const id = await createDisaster(pool, { declarationNumber: 'DR-CAL-2', name: 'Synthetic calendar', ...boxes(), ...CALENDAR });
    const set = (over: Partial<Parameters<typeof setDisasterCalendar>[1]> = {}) => setDisasterCalendar(pool, {
      declarationNumber: 'DR-CAL-2', timeZone: 'America/Denver', declaredOn: '2026-11-14', actor: 'owner-1', reason: 'Declaration notice', ...over,
    });
    expect(await set()).toEqual({ disasterId: id, was: CALENDAR, changed: true });
    expect(await withDisaster(pool, id, 'tester', (s) => loadDisasterCalendar(s))).toEqual({ timeZone: 'America/Denver', declaredOn: '2026-11-14' });
    const log = await pool.query(`SELECT actor, detail FROM audit_log WHERE disaster_id = $1 AND action = 'disaster.calendar_set'`, [id]);
    expect(log.rows).toEqual([{ actor: 'owner-1', detail: { from: CALENDAR, to: { timeZone: 'America/Denver', declaredOn: '2026-11-14' }, reason: 'Declaration notice' } }]);
    // Setting it to what it already is changes nothing and logs nothing.
    expect((await set()).changed).toBe(false);
    expect((await pool.query(`SELECT 1 FROM audit_log WHERE disaster_id = $1 AND action = 'disaster.calendar_set'`, [id])).rowCount).toBe(1);
    await expect(set({ timeZone: 'Mountain' })).rejects.toThrow(/is not a region and place/);
    await expect(set({ declaredOn: '14 November' })).rejects.toThrow(/is not a calendar day/);
    await expect(set({ actor: ' ' })).rejects.toThrow(/who is setting the calendar/);
    await expect(set({ reason: '' })).rejects.toThrow(/reason/);
    await expect(set({ declarationNumber: 'DR-NONE' })).rejects.toThrow(/No disaster with declaration number DR-NONE/);
  });
});

describe('unit registry', () => {
  it('stores a unit once per source reference and logs it', async () => {
    const first = await withDisaster(pool, disasterA, 'tester', (s) => registerUnit(s, newUnit('dup-1')));
    const second = await withDisaster(pool, disasterA, 'tester', (s) => registerUnit(s, newUnit('dup-1')));
    expect(first.created).toBe(true);
    expect(second).toEqual({ id: first.id, created: false });

    const audit = await pool.query("SELECT actor, action FROM audit_log WHERE entity_id = $1", [first.id]);
    expect(audit.rows).toEqual([{ actor: 'tester', action: 'unit.registered' }]);
  });

  it('rejects invalid input before it reaches the database', async () => {
    await expect(withDisaster(pool, disasterA, 'tester', (s) => registerUnit(s, newUnit('bad', { bedrooms: -1 })))).rejects.toThrow();
    await expect(withDisaster(pool, disasterA, 'tester', (s) => registerUnit(s, newUnit('bad', { fmrCents: 0 })))).rejects.toThrow();
  });

  it('enforces status transitions and records each one', async () => {
    const { id } = await withDisaster(pool, disasterA, 'tester', (s) => registerUnit(s, newUnit('status-1')));
    await expect(withDisaster(pool, disasterA, 'tester', (s) => changeUnitStatus(s, id, 'leased', 'skip'))).rejects.toThrow(/cannot go from available to leased/);
    // Held and leased need a placement saying for which household (test/integration/placement.test.ts).
    await expect(withDisaster(pool, disasterA, 'tester', (s) => changeUnitStatus(s, id, 'held', 'proposed to case'))).rejects.toThrow(/no placement says for which household/);
    await setAside(pool, disasterA, id, 'leased');

    const events = await pool.query('SELECT from_status, to_status FROM unit_status_events WHERE unit_id = $1 ORDER BY id', [id]);
    expect(events.rows).toEqual([
      { from_status: null, to_status: 'available' },
      { from_status: 'available', to_status: 'held' },
      { from_status: 'held', to_status: 'leased' },
    ]);
  });

  it('rolls back the status change when the transaction fails', async () => {
    const { id } = await withDisaster(pool, disasterA, 'tester', (s) => registerUnit(s, newUnit('rollback-1')));
    await expect(
      withDisaster(pool, disasterA, 'tester', async (s) => {
        await changeUnitStatus(s, id, 'held', 'will be rolled back');
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    const row = await pool.query('SELECT status FROM units WHERE id = $1', [id]);
    expect(row.rows[0].status).toBe('available');
    const events = await pool.query('SELECT count(*)::int AS n FROM unit_status_events WHERE unit_id = $1', [id]);
    expect(events.rows[0].n).toBe(1);
  });

  it('records vacancy confirmations and withdraws a unit the landlord says is gone', async () => {
    const { id } = await withDisaster(pool, disasterA, 'tester', (s) => registerUnit(s, newUnit('vacancy-1')));
    const confirmedAt = new Date('2026-11-21T09:00:00Z');
    await withDisaster(pool, disasterA, 'tester', (s) =>
      recordVacancyConfirmation(s, { unitId: id, stillVacant: true, channel: 'text', confirmedAt }),
    );
    // An older confirmation arriving late must not move the date backwards.
    await withDisaster(pool, disasterA, 'tester', (s) =>
      recordVacancyConfirmation(s, { unitId: id, stillVacant: true, channel: 'email', confirmedAt: new Date('2026-11-20T09:00:00Z') }),
    );
    let row = await pool.query('SELECT status, last_confirmed_at FROM units WHERE id = $1', [id]);
    expect(row.rows[0]).toEqual({ status: 'available', last_confirmed_at: confirmedAt });

    await withDisaster(pool, disasterA, 'tester', (s) =>
      recordVacancyConfirmation(s, { unitId: id, stillVacant: false, channel: 'text', confirmedAt: NOW }),
    );
    row = await pool.query('SELECT status FROM units WHERE id = $1', [id]);
    expect(row.rows[0].status).toBe('withdrawn');
  });
});

describe('per-disaster separation', () => {
  it('hides and protects another disaster\'s rows', async () => {
    const { id } = await withDisaster(pool, disasterB, 'tester', (s) => registerUnit(s, newUnit('b-only')));

    const seenFromA = await withDisaster(pool, disasterA, 'tester', (s) => s.client.query('SELECT id FROM units WHERE id = $1', [id]));
    expect(seenFromA.rows).toEqual([]);
    const seenFromB = await withDisaster(pool, disasterB, 'tester', (s) => s.client.query('SELECT id FROM units WHERE id = $1', [id]));
    expect(seenFromB.rows).toHaveLength(1);

    await expect(withDisaster(pool, disasterA, 'tester', (s) => changeUnitStatus(s, id, 'held', 'cross-disaster'))).rejects.toThrow(/not found in this disaster/);
    const updated = await withDisaster(pool, disasterA, 'tester', (s) => s.client.query("UPDATE units SET status = 'withdrawn' WHERE id = $1", [id]));
    expect(updated.rowCount).toBe(0);
    // Writing a row labelled for another disaster is refused.
    await expect(
      withDisaster(pool, disasterA, 'tester', (s) =>
        s.client.query("INSERT INTO audit_log (disaster_id, actor, action, entity, entity_id) VALUES ($1, 'x', 'x', 'x', 'x')", [disasterB]),
      ),
    ).rejects.toThrow(/row-level security/);
  });

  it('shows nothing when no disaster is set', async () => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL ROLE dlth_app');
      for (const table of ['units', 'households', 'audit_log', 'disasters', 'match_results']) {
        const result = await client.query(`SELECT count(*)::int AS n FROM ${table}`);
        expect(result.rows[0].n, table).toBe(0);
      }
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });
});

describe('append-only history', () => {
  it.each(['audit_log', 'unit_status_events', 'vacancy_confirmations'])('refuses changes to %s, even from the owner', async (table) => {
    await expect(pool.query(`UPDATE ${table} SET disaster_id = disaster_id`)).rejects.toThrow(/append-only/);
    await expect(pool.query(`DELETE FROM ${table}`)).rejects.toThrow(/append-only/);
    // A table other tables point at is refused before its own trigger is asked; CASCADE reaches the trigger.
    await expect(pool.query(`TRUNCATE ${table}`)).rejects.toThrow(/append-only|referenced in a foreign key constraint/);
    await expect(pool.query(`TRUNCATE ${table} CASCADE`)).rejects.toThrow(/append-only/);
  });

  it('gives the application role no delete right on any table', async () => {
    const result = await pool.query(
      "SELECT table_name FROM information_schema.role_table_grants WHERE grantee = 'dlth_app' AND privilege_type IN ('DELETE', 'TRUNCATE')",
    );
    expect(result.rows).toEqual([]);
  });
});

describe('matching from the registry', () => {
  let disasterC: string;

  beforeAll(async () => {
    disasterC = await createDisaster(pool, {
      declarationNumber: 'DR-TEST-C',
      name: 'Synthetic C',
      declaredArea: synthetic.declaredArea,
      commutePerimeter: synthetic.commutePerimeter,
      ...CALENDAR,
    });
    await withDisaster(pool, disasterC, 'loader', async (s) => {
      for (const u of synthetic.units) {
        const { id } = await registerUnit(s, {
          sourceId,
          sourceRef: u.id,
          addressText: `${u.id} Synthetic Street`,
          location: u.location,
          bedrooms: u.bedrooms,
          monthlyRentCents: u.monthlyRentCents,
          fmrCents: u.fmrCents,
          petsAllowed: [...u.petsAllowed],
          accessibility: u.accessibility,
          programFit: u.programFit,
          rentApprovalGranted: u.rentApprovalGranted,
        });
        if (u.lastConfirmedAt) {
          await recordVacancyConfirmation(s, { unitId: id, stillVacant: true, channel: 'portal', confirmedAt: u.lastConfirmedAt });
        }
      }
      for (const h of synthetic.households) {
        await registerHousehold(s, {
          caseId: h.caseId,
          householdSize: h.householdSize,
          requiredAccessibility: [...h.requiredAccessibility],
          pets: [...h.pets],
          anchors: h.anchors.map((a) => ({ ...a })),
          priorityTier: h.priorityTier,
          registeredAt: h.registeredAt,
        });
      }
    });
  });

  it('works out geofence flags in PostGIS that agree with the generator', async () => {
    const loaded = await withDisaster(pool, disasterC, 'tester', loadUnits);
    const refs = await pool.query<{ id: string; source_ref: string }>('SELECT id, source_ref FROM units WHERE disaster_id = $1', [disasterC]);
    const refOf = new Map(refs.rows.map((r) => [r.id, r.source_ref]));
    const expected = new Map(synthetic.units.map((u) => [u.id, u]));
    expect(loaded).toHaveLength(synthetic.units.length);
    for (const u of loaded) {
      const original = expected.get(refOf.get(u.id)!)!;
      expect(u.insideDeclaredArea, original.id).toBe(original.insideDeclaredArea);
      expect(u.insideCommutePerimeter, original.id).toBe(original.insideCommutePerimeter);
      expect(u.location).toEqual(original.location);
      expect(u.lastConfirmedAt).toEqual(original.lastConfirmedAt);
    }
    expect(loaded.some((u) => !u.insideCommutePerimeter)).toBe(true);
  });

  it('stores a run that can be reproduced exactly from what was recorded', async () => {
    const { runId, run } = await withDisaster(pool, disasterC, 'caseworker-1', (s) => runAndRecordMatch(s, DEFAULT_POLICY, NOW));
    expect(run.outcomes).toHaveLength(synthetic.households.length);
    expect(run.outcomes.some((o) => o.outcome === 'proposed')).toBe(true);

    const stored = await pool.query('SELECT policy, clock, inputs FROM match_runs WHERE id = $1', [runId]);
    const { policy, clock, inputs } = stored.rows[0];
    const revive = (key: string, value: unknown) =>
      (key === 'registeredAt' || key === 'lastConfirmedAt') && typeof value === 'string' ? new Date(value) : value;
    const { units, households, disaster } = JSON.parse(JSON.stringify(inputs), revive);
    expect(disaster).toEqual(CALENDAR);
    const replay = runMatch(households, units, policy, clock, [], disaster);

    const results = await pool.query('SELECT explanation FROM match_results WHERE run_id = $1', [runId]);
    const byCase = new Map(results.rows.map((r) => [r.explanation.caseId, r.explanation]));
    expect(results.rows).toHaveLength(run.outcomes.length);
    for (const outcome of replay.outcomes) {
      expect(JSON.parse(JSON.stringify(outcome))).toEqual(byCase.get(outcome.caseId));
    }

    await expect(pool.query('UPDATE match_results SET outcome = outcome WHERE run_id = $1', [runId])).rejects.toThrow(/append-only/);
    const audit = await pool.query("SELECT actor FROM audit_log WHERE action = 'match.run' AND entity_id = $1", [runId]);
    expect(audit.rows).toEqual([{ actor: 'caseworker-1' }]);
  });

  it('loads households exactly as registered', async () => {
    const loaded = await withDisaster(pool, disasterC, 'tester', loadHouseholds);
    const original = [...synthetic.households].sort((a, b) => (a.caseId < b.caseId ? -1 : 1));
    expect(loaded.map((h) => ({ ...h, disasterId: 'unused' }))).toEqual(original);
  });
});
