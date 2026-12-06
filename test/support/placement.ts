import { createHash, randomUUID } from 'node:crypto';
import type pg from 'pg';
import type { UnitStatus } from '../../src/domain/types.js';
import { releaseHold } from '../../src/placement/placements.js';
import { DEFAULT_PLACEMENT_POLICY, holdExpiry } from '../../src/placement/policy.js';
import { changeUnitStatus, registerHousehold, withDisaster } from '../../src/registry/repository.js';

/**
 * For tests of other layers that need a unit to be held or leased and do not
 * care for whom. A unit cannot be either without a placement saying for which
 * household (migration 022), so this makes up a household, a match run that
 * proposes the unit to it, and the placement, all in one transaction.
 *
 * The run is a stand-in: the matching engine is not asked, so the unit need
 * not suit anyone. Tests of placements themselves use the real thing
 * (test/integration/placement.test.ts).
 */
export async function setAside(
  pool: pg.Pool, disasterId: string, unitId: string, as: 'held' | 'leased' = 'held',
): Promise<{ placementId: string; caseId: string }> {
  const placementId = randomUUID();
  const caseId = `case-stand-in-${placementId}`;
  const now = new Date();
  await withDisaster(pool, disasterId, 'test setup', async (s) => {
    await registerHousehold(s, { caseId, householdSize: 1, requiredAccessibility: [], pets: [], anchors: [], priorityTier: 1, registeredAt: now });
    const inputs = '{}';
    const run = await s.client.query<{ id: string }>(
      `INSERT INTO match_runs (disaster_id, policy_version, policy, clock, inputs, inputs_sha256, units_considered, actor)
       VALUES ($1, 'stand-in', '{}', $2, $3, $4, 1, $5) RETURNING id`,
      [s.disasterId, now, inputs, createHash('sha256').update(inputs).digest('hex'), s.actor],
    );
    await s.client.query(
      `INSERT INTO match_results (run_id, disaster_id, case_id, unit_id, outcome, explanation) VALUES ($1, $2, $3, $4, 'proposed', '{}')`,
      [run.rows[0]!.id, s.disasterId, caseId, unitId],
    );
    await changeUnitStatus(s, unitId, 'held', 'test setup');
    await s.client.query(
      `INSERT INTO placements (id, disaster_id, case_id, unit_id, run_id, state, held_at, expires_at, policy, created_by)
       VALUES ($1, $2, $3, $4, $5, 'held', $6, $7, $8, $9)`,
      [placementId, s.disasterId, caseId, unitId, run.rows[0]!.id, now, holdExpiry(now, DEFAULT_PLACEMENT_POLICY), JSON.stringify(DEFAULT_PLACEMENT_POLICY), s.actor],
    );
    await s.client.query(
      `INSERT INTO placement_events (disaster_id, placement_id, from_state, to_state, reason, actor, at, expires_at) VALUES ($1, $2, NULL, 'held', 'test setup', $3, $4, $5)`,
      [s.disasterId, placementId, s.actor, now, holdExpiry(now, DEFAULT_PLACEMENT_POLICY)],
    );
    if (as === 'leased') {
      await changeUnitStatus(s, unitId, 'leased', 'test setup');
      await s.client.query(`UPDATE placements SET state = 'leased', leased_at = $2 WHERE id = $1`, [placementId, now]);
    }
  });
  return { placementId, caseId };
}

/** Releases the hold on a unit, as a caseworker would, and returns the status the unit reached. */
export async function releaseHoldOn(pool: pg.Pool, disasterId: string, unitId: string, reason = 'hold released'): Promise<UnitStatus> {
  return withDisaster(pool, disasterId, 'test setup', async (s) => {
    const open = await s.client.query<{ id: string }>(`SELECT id FROM placements WHERE unit_id = $1 AND state = 'held'`, [unitId]);
    if (!open.rows[0]) throw new Error(`unit ${unitId} has no hold`);
    await releaseHold(s, open.rows[0].id, reason, new Date());
    const unit = await s.client.query<{ status: UnitStatus }>('SELECT status FROM units WHERE id = $1', [unitId]);
    return unit.rows[0]!.status;
  });
}
