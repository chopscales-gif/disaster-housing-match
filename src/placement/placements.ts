import { randomUUID } from 'node:crypto';
import { assertValidPolicy, type MatchingPolicy } from '../domain/policy.js';
import { evaluateEligibility } from '../matching/eligibility.js';
import { audit, changeUnitStatus, loadDeclinedPairs, loadDisasterCalendar, loadHouseholds, loadUnits, type DisasterSession } from '../registry/repository.js';
import { assertValidPlacementPolicy, extendedExpiry, holdExpiry, type PlacementPolicy } from './policy.js';

/**
 * Placements: a unit held for a household, and what became of the hold.
 *
 * A match run proposes; a person decides. placeHold turns one proposal into a
 * hold, and every later step (extend, release, decline, lease, end the lease)
 * is a person's act too, with a reason. The one step no person takes is
 * expiry: expireHolds ends every hold whose time has run out. The screen runs
 * it every minute and before every match (src/placement/screen), and
 * scripts/placement/expire-holds.ts runs it where no screen is up.
 *
 * Every function changes the placement and its unit in one transaction, writes
 * a placement event and an audit entry, and takes the time as an argument, as
 * matching does, so that a run of events can be replayed.
 */

/** A request that was understood and cannot be carried out. The message is written for the person who asked. */
export class PlacementRefused extends Error {
  override readonly name = 'PlacementRefused';
}

export const PLACEMENT_STATES = ['held', 'leased', 'declined', 'released', 'expired', 'unit_withdrawn', 'ended'] as const;
export type PlacementState = (typeof PLACEMENT_STATES)[number];

/** Who said no. `fema` covers every reason that is FEMA's own, for example a failed inspection. */
export const DECLINERS = ['household', 'landlord', 'fema'] as const;
export type Decliner = (typeof DECLINERS)[number];

export const REASON_MAX_LENGTH = 2000;

export interface Placement {
  id: string;
  caseId: string;
  unitId: string;
  /** The match run that proposed this unit to this household. */
  runId: string;
  state: PlacementState;
  heldAt: Date;
  /** When the hold runs out, or ran out, or would have had the lease not been signed. */
  expiresAt: Date;
  extensions: number;
  leasedAt: Date | null;
  closedAt: Date | null;
  declinedBy: Decliner | null;
  /** The settings the hold was placed under. */
  policy: PlacementPolicy;
  createdBy: string;
}

export interface PlacementEvent {
  fromState: PlacementState | null;
  toState: PlacementState;
  reason: string;
  actor: string;
  at: Date;
  expiresAt: Date | null;
}

interface PlacementRow {
  id: string;
  case_id: string;
  unit_id: string;
  run_id: string;
  state: PlacementState;
  held_at: Date;
  expires_at: Date;
  extensions: number;
  leased_at: Date | null;
  closed_at: Date | null;
  declined_by: Decliner | null;
  policy: PlacementPolicy;
  created_by: string;
}

const COLUMNS = 'id, case_id, unit_id, run_id, state, held_at, expires_at, extensions, leased_at, closed_at, declined_by, policy, created_by';

function toPlacement(row: PlacementRow): Placement {
  return {
    id: row.id, caseId: row.case_id, unitId: row.unit_id, runId: row.run_id, state: row.state,
    heldAt: row.held_at, expiresAt: row.expires_at, extensions: row.extensions, leasedAt: row.leased_at,
    closedAt: row.closed_at, declinedBy: row.declined_by, policy: row.policy, createdBy: row.created_by,
  };
}

function requireReason(reason: string): string {
  const cleaned = reason.trim();
  if (!cleaned) throw new PlacementRefused('A reason is required.');
  if (cleaned.length > REASON_MAX_LENGTH) throw new PlacementRefused(`The reason is too long (${cleaned.length} characters; the most is ${REASON_MAX_LENGTH}).`);
  return cleaned;
}

function requireClock(now: Date): void {
  if (!(now instanceof Date) || Number.isNaN(now.getTime())) throw new Error('a valid time is required');
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function writeEvent(
  s: DisasterSession, placementId: string, from: PlacementState | null, to: PlacementState, reason: string, at: Date, expiresAt: Date | null,
): Promise<void> {
  await s.client.query(
    'INSERT INTO placement_events (disaster_id, placement_id, from_state, to_state, reason, actor, at, expires_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)',
    [s.disasterId, placementId, from, to, reason, s.actor, at, expiresAt],
  );
}

/**
 * Locks a placement and its unit for a change. The unit is locked first, the
 * order the registry uses when a unit is withdrawn under a placement, so the
 * two cannot wait on each other.
 */
async function lockPlacement(s: DisasterSession, placementId: string): Promise<Placement> {
  if (!UUID.test(placementId)) throw new PlacementRefused('That placement is not in this disaster.');
  const found = await s.client.query<{ unit_id: string }>('SELECT unit_id FROM placements WHERE id = $1', [placementId]);
  const unitId = found.rows[0]?.unit_id;
  if (!unitId) throw new PlacementRefused('That placement is not in this disaster.');
  await s.client.query('SELECT 1 FROM units WHERE id = $1 FOR UPDATE', [unitId]);
  const locked = await s.client.query<PlacementRow>(`SELECT ${COLUMNS} FROM placements WHERE id = $1 FOR UPDATE`, [placementId]);
  return toPlacement(locked.rows[0]!);
}

function describe(p: Pick<Placement, 'state' | 'declinedBy'>): string {
  switch (p.state) {
    case 'held': return 'a hold';
    case 'leased': return 'leased';
    case 'declined': return `declined by ${p.declinedBy === 'fema' ? 'FEMA' : `the ${p.declinedBy}`}`;
    case 'released': return 'released';
    case 'expired': return 'expired';
    case 'unit_withdrawn': return 'closed because the unit was withdrawn';
    case 'ended': return 'a lease that has ended';
  }
}

function requireState(p: Placement, wanted: 'held' | 'leased', act: string): void {
  if (p.state === wanted) return;
  throw new PlacementRefused(`That placement is ${describe(p)}. Only ${wanted === 'held' ? 'a hold' : 'a lease'} can be ${act}.`);
}

export interface HoldRequest {
  caseId: string;
  /** The unit the person asking was shown for this household. */
  unitId: string;
}

/**
 * Holds a unit for a household, if the newest match run proposes that pair.
 *
 * The request names the pair the person was looking at, not a run. A match run
 * made since they opened the page does not get in the way as long as it
 * proposes the same pair. If it proposes something else, the hold is refused
 * and says what the newest run proposes: that run saw later facts, and may
 * have given the unit to a household ahead in priority.
 *
 * The proposal is checked again before anything is held, because time has
 * passed since the run: the household must still be waiting, the pair must not
 * have been declined since, and the unit must pass every eligibility check
 * now, under the policy the run used. A vacancy confirmation that has gone
 * stale since the run refuses the hold.
 */
export async function placeHold(s: DisasterSession, request: HoldRequest, policy: PlacementPolicy, now: Date): Promise<Placement> {
  assertValidPlacementPolicy(policy);
  requireClock(now);
  if (!UUID.test(request.unitId)) throw new PlacementRefused('That unit is not in this disaster.');

  const newest = await s.client.query<{ id: string; policy: MatchingPolicy; clock: Date }>(
    'SELECT id, policy, clock FROM match_runs ORDER BY created_at DESC, id DESC LIMIT 1',
  );
  const run = newest.rows[0];
  if (!run) throw new PlacementRefused('No match has been run in this disaster. Run the match first.');
  assertValidPolicy(run.policy);

  const proposal = await s.client.query<{ unit_id: string | null }>(
    'SELECT unit_id FROM match_results WHERE run_id = $1 AND case_id = $2',
    [run.id, request.caseId],
  );
  const made = `The newest match run, made ${run.clock.toISOString()},`;
  if (!proposal.rows[0]) {
    throw new PlacementRefused(`${made} did not include household ${request.caseId}: it is not in this disaster, was not waiting then, or was registered since. Nothing was held. Run the match again.`);
  }
  const unitId = proposal.rows[0].unit_id;
  if (unitId !== request.unitId) {
    throw new PlacementRefused(unitId
      ? `${made} proposes a different unit for household ${request.caseId}. Nothing was held. Look at the proposals again.`
      : `${made} proposes no unit for household ${request.caseId}. Nothing was held. Look at the proposals again.`);
  }

  // The household first, then the unit: every hold takes its locks in this order.
  const household = await s.client.query<{ closed_at: Date | null }>('SELECT closed_at FROM households WHERE case_id = $1 FOR UPDATE', [request.caseId]);
  if (household.rows[0]!.closed_at !== null) {
    throw new PlacementRefused(`Household ${request.caseId} was closed on ${household.rows[0]!.closed_at.toISOString()} and is not waiting for a unit.`);
  }
  const open = await s.client.query<{ state: PlacementState; unit_id: string }>(
    `SELECT state, unit_id FROM placements WHERE case_id = $1 AND state IN ('held', 'leased')`,
    [request.caseId],
  );
  if (open.rows[0]) {
    throw new PlacementRefused(open.rows[0].state === 'held'
      ? `Household ${request.caseId} already has a unit held for it. Release that hold first.`
      : `Household ${request.caseId} already has a lease.`);
  }
  const [excluded] = await loadDeclinedPairs(s, { caseId: request.caseId, unitId });
  if (excluded) {
    throw new PlacementRefused(excluded.why === 'unanswered'
      ? `This unit was held for household ${request.caseId} before, as often as the settings allow, and each hold ran out with nobody answering. Run the match again.`
      : `This unit was offered to household ${request.caseId} before and the offer was declined. Run the match again.`);
  }

  await s.client.query('SELECT 1 FROM units WHERE id = $1 FOR UPDATE', [unitId]);
  const [unit] = await loadUnits(s, unitId);
  const [waiting] = await loadHouseholds(s, request.caseId);
  if (!unit || !waiting) throw new Error(`the proposal's household or unit could not be read (${request.caseId}, ${unitId})`);
  // The hold is placed now, so days are counted by the disaster's calendar as it stands now.
  const check = evaluateEligibility(waiting, unit, run.policy, now, await loadDisasterCalendar(s));
  if (!check.eligible) {
    const failed = check.checks.filter((c) => !c.passed).map((c) => c.detail).join(' ');
    throw new PlacementRefused(`The unit no longer fits this household: ${failed} Run the match again.`);
  }

  const id = randomUUID();
  const expiresAt = holdExpiry(now, policy);
  const reason = `held for household ${request.caseId} until ${expiresAt.toISOString()} (placement ${id})`;
  const runId = run.id;
  await changeUnitStatus(s, unitId, 'held', reason);
  const inserted = await s.client.query<PlacementRow>(
    `INSERT INTO placements (id, disaster_id, case_id, unit_id, run_id, held_at, expires_at, policy, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     RETURNING ${COLUMNS}`,
    [id, s.disasterId, request.caseId, unitId, runId, now, expiresAt, JSON.stringify(policy), s.actor],
  );
  await writeEvent(s, id, null, 'held', `held from match run ${runId}`, now, expiresAt);
  await audit(s, 'placement.held', 'placement', id, {
    caseId: request.caseId, unitId, runId, heldAt: now.toISOString(), expiresAt: expiresAt.toISOString(),
    policyVersion: policy.version, flags: check.flags.map((f) => f.code),
  });
  return toPlacement(inserted.rows[0]!);
}

/**
 * Gives a hold more time. The length and the number of extensions allowed are
 * the ones the hold was placed under. A hold that has run out and has not yet
 * been expired can still be extended: until someone ends it, it holds.
 */
export async function extendHold(s: DisasterSession, placementId: string, reason: string, now: Date): Promise<Placement> {
  requireClock(now);
  const why = requireReason(reason);
  const p = await lockPlacement(s, placementId);
  requireState(p, 'held', 'extended');
  if (p.extensions >= p.policy.maxExtensions) {
    throw new PlacementRefused(p.policy.maxExtensions === 0
      ? 'This hold cannot be extended. Release it, or record the lease.'
      : `This hold has been extended ${p.extensions} time${p.extensions === 1 ? '' : 's'}, the most allowed. Release it, or record the lease.`);
  }
  const expiresAt = extendedExpiry(p.expiresAt, now, p.policy);
  const updated = await s.client.query<PlacementRow>(
    `UPDATE placements SET expires_at = $1, extensions = extensions + 1 WHERE id = $2 RETURNING ${COLUMNS}`,
    [expiresAt, placementId],
  );
  await writeEvent(s, placementId, 'held', 'held', why, now, expiresAt);
  await audit(s, 'placement.extended', 'placement', placementId, {
    caseId: p.caseId, unitId: p.unitId, from: p.expiresAt.toISOString(), to: expiresAt.toISOString(), extensions: p.extensions + 1, reason: why,
  });
  return toPlacement(updated.rows[0]!);
}

/** Ends a hold and puts its unit back on offer. */
async function endHold(
  s: DisasterSession, p: Placement, to: 'declined' | 'released' | 'expired', declinedBy: Decliner | null, reason: string, now: Date,
): Promise<Placement> {
  const reached = await changeUnitStatus(s, p.unitId, 'available', `hold for household ${p.caseId} ${to}: ${reason}`.slice(0, REASON_MAX_LENGTH));
  const updated = await s.client.query<PlacementRow>(
    `UPDATE placements SET state = $1, declined_by = $2, closed_at = $3 WHERE id = $4 RETURNING ${COLUMNS}`,
    [to, declinedBy, now, p.id],
  );
  await writeEvent(s, p.id, 'held', to, reason, now, null);
  await audit(s, `placement.${to}`, 'placement', p.id, {
    caseId: p.caseId, unitId: p.unitId, reason, unitNow: reached, ...(declinedBy ? { declinedBy } : {}),
  });
  return toPlacement(updated.rows[0]!);
}

/**
 * Ends a hold for a reason that says nothing against the pair, for example a
 * hold placed by mistake. The unit goes back on offer, the household is
 * waiting again, and a later match run may propose the same unit to it.
 */
export async function releaseHold(s: DisasterSession, placementId: string, reason: string, now: Date): Promise<Placement> {
  requireClock(now);
  const why = requireReason(reason);
  const p = await lockPlacement(s, placementId);
  requireState(p, 'held', 'released');
  return endHold(s, p, 'released', null, why, now);
}

/**
 * Records that the household, the landlord or FEMA said no to this unit for
 * this household. The unit goes back on offer at once, the household is
 * waiting again, and this unit is not proposed to this household again unless
 * a person takes the decline back (allowPairAgain).
 */
export async function declineHold(s: DisasterSession, placementId: string, by: Decliner, reason: string, now: Date): Promise<Placement> {
  requireClock(now);
  if (!DECLINERS.includes(by)) throw new Error(`unknown decliner: ${String(by)}`);
  const why = requireReason(reason);
  const p = await lockPlacement(s, placementId);
  requireState(p, 'held', 'declined');
  return endHold(s, p, 'declined', by, why, now);
}

/**
 * Ends every hold in the disaster whose time has run out by `now`. Each unit
 * goes back on offer and each household is waiting again. Nothing says the
 * pair was wrong, so a later match run may propose the same unit again, until
 * it has happened as often as the settings allow (maxUnansweredHolds).
 */
export async function expireHolds(s: DisasterSession, now: Date): Promise<Placement[]> {
  requireClock(now);
  const due = await s.client.query<{ id: string }>(
    `SELECT id FROM placements WHERE state = 'held' AND expires_at <= $1 ORDER BY expires_at, id`,
    [now],
  );
  const expired: Placement[] = [];
  for (const { id } of due.rows) {
    const p = await lockPlacement(s, id);
    // Someone may have extended or ended it between the list and the lock.
    if (p.state !== 'held' || p.expiresAt.getTime() > now.getTime()) continue;
    expired.push(await endHold(s, p, 'expired', null, `the hold ran out on ${p.expiresAt.toISOString()} and nobody had acted on it`, now));
  }
  return expired;
}

/** Records that the lease is signed. The unit becomes leased and the household is housed. */
export async function confirmLease(s: DisasterSession, placementId: string, reason: string, now: Date): Promise<Placement> {
  requireClock(now);
  const why = requireReason(reason);
  const p = await lockPlacement(s, placementId);
  requireState(p, 'held', 'recorded as leased');
  await changeUnitStatus(s, p.unitId, 'leased', `leased to household ${p.caseId}: ${why}`.slice(0, REASON_MAX_LENGTH));
  const updated = await s.client.query<PlacementRow>(
    `UPDATE placements SET state = 'leased', leased_at = $1 WHERE id = $2 RETURNING ${COLUMNS}`,
    [now, placementId],
  );
  await writeEvent(s, placementId, 'held', 'leased', why, now, null);
  await audit(s, 'placement.leased', 'placement', placementId, { caseId: p.caseId, unitId: p.unitId, leasedAt: now.toISOString(), reason: why });
  return toPlacement(updated.rows[0]!);
}

export interface LeaseEnd {
  reason: string;
  /**
   * Whether the household still needs a unit through this program. There is no
   * default: a household that has moved to permanent housing must not be
   * matched again, and one whose lease fell through must be.
   */
  householdStillNeedsHousing: boolean;
  /**
   * Whether the unit can be offered to another household. False when it is
   * gone: sold, taken back by its owner, or no longer fit to live in. The unit
   * is then withdrawn, as a landlord's withdrawal would, instead of going back
   * on offer. Left out, the unit goes back on offer.
   */
  unitStillOffered?: boolean;
}

/**
 * Records that a lease has ended. The unit goes back on offer, or is withdrawn
 * when the caller says it cannot be offered again. The household is waiting
 * again if it still needs housing, and is closed if it does not.
 */
export async function endLease(s: DisasterSession, placementId: string, end: LeaseEnd, now: Date): Promise<Placement> {
  requireClock(now);
  if (typeof end.householdStillNeedsHousing !== 'boolean') throw new Error('say whether the household still needs housing');
  const why = requireReason(end.reason);
  const p = await lockPlacement(s, placementId);
  requireState(p, 'leased', 'ended');
  const reached = await changeUnitStatus(s, p.unitId, 'available', `lease to household ${p.caseId} ended: ${why}`.slice(0, REASON_MAX_LENGTH));
  const updated = await s.client.query<PlacementRow>(
    `UPDATE placements SET state = 'ended', closed_at = $1 WHERE id = $2 RETURNING ${COLUMNS}`,
    [now, placementId],
  );
  await writeEvent(s, placementId, 'leased', 'ended', why, now, null);
  // A unit that cannot be offered again is withdrawn from where the lease left it (available or paused), so the
  // placement closes as ended, not as a withdrawn unit's. The audit row names where the unit finally stands.
  const unitNow = end.unitStillOffered === false
    ? await changeUnitStatus(s, p.unitId, 'withdrawn', `no longer offered after the lease to household ${p.caseId} ended: ${why}`.slice(0, REASON_MAX_LENGTH))
    : reached;
  await audit(s, 'placement.ended', 'placement', placementId, {
    caseId: p.caseId, unitId: p.unitId, reason: why, unitNow, householdStillNeedsHousing: end.householdStillNeedsHousing,
    unitStillOffered: end.unitStillOffered !== false,
  });
  if (!end.householdStillNeedsHousing) await closeHousehold(s, p.caseId, `lease ended and the household no longer needs housing: ${why}`.slice(0, REASON_MAX_LENGTH), now);
  return toPlacement(updated.rows[0]!);
}

/**
 * Takes back what keeps a pair from being proposed: a decline recorded by
 * mistake or since withdrawn, or holds that ran out unanswered. Named by any
 * one declined or expired placement of the pair; every such placement of the
 * pair stops counting, so the pair starts clean. The placements themselves
 * stay as they were, and so does the record of who took them back and why.
 *
 * Returns how many placements stopped counting.
 */
export async function allowPairAgain(s: DisasterSession, placementId: string, reason: string, now: Date): Promise<number> {
  requireClock(now);
  const why = requireReason(reason);
  const p = await lockPlacement(s, placementId);
  if (p.state !== 'declined' && p.state !== 'expired') {
    throw new PlacementRefused(`That placement is ${describe(p)}. Only a declined or expired one keeps a unit from being proposed again.`);
  }
  const cleared = await s.client.query<{ placement_id: string }>(
    `INSERT INTO placement_clearances (placement_id, disaster_id, reason, actor, at)
     SELECT p.id, p.disaster_id, $3, $4, $5
       FROM placements p
      WHERE p.case_id = $1 AND p.unit_id = $2 AND p.state IN ('declined', 'expired')
        AND NOT EXISTS (SELECT FROM placement_clearances c WHERE c.placement_id = p.id)
     RETURNING placement_id`,
    [p.caseId, p.unitId, why, s.actor, now],
  );
  if (cleared.rows.length === 0) throw new PlacementRefused('That was already taken back. Nothing keeps this unit from being proposed to this household.');
  await audit(s, 'placement.pair_allowed_again', 'placement', placementId, {
    caseId: p.caseId, unitId: p.unitId, reason: why, placements: cleared.rows.map((r) => r.placement_id).sort(),
  });
  return cleared.rows.length;
}

async function lockHousehold(s: DisasterSession, caseId: string): Promise<{ closedAt: Date | null }> {
  const row = await s.client.query<{ closed_at: Date | null }>('SELECT closed_at FROM households WHERE case_id = $1 FOR UPDATE', [caseId]);
  if (!row.rows[0]) throw new PlacementRefused(`Household ${caseId} is not in this disaster.`);
  return { closedAt: row.rows[0].closed_at };
}

/**
 * Records that a household no longer needs a unit through this program. It is
 * left out of every later match run. A household with a unit held or leased
 * cannot be closed: release the hold or end the lease first, so the unit is
 * not left set aside for nobody.
 */
export async function closeHousehold(s: DisasterSession, caseId: string, reason: string, now: Date): Promise<void> {
  requireClock(now);
  const why = requireReason(reason);
  const household = await lockHousehold(s, caseId);
  if (household.closedAt !== null) throw new PlacementRefused(`Household ${caseId} was already closed on ${household.closedAt.toISOString().slice(0, 16).replace('T', ' ')} UTC.`);
  const open = await s.client.query<{ state: PlacementState }>(`SELECT state FROM placements WHERE case_id = $1 AND state IN ('held', 'leased')`, [caseId]);
  if (open.rows[0]) {
    throw new PlacementRefused(open.rows[0].state === 'held'
      ? `Household ${caseId} has a unit held for it. Release the hold first.`
      : `Household ${caseId} has a lease. End the lease first.`);
  }
  await s.client.query('UPDATE households SET closed_at = $1, closed_reason = $2, closed_by = $3 WHERE case_id = $4', [now, why, s.actor, caseId]);
  await audit(s, 'household.closed', 'household', caseId, { closedAt: now.toISOString(), reason: why });
}

/** Undoes closeHousehold: the household is waiting again from the next match run. What was recorded when it was closed stays in the audit log. */
export async function reopenHousehold(s: DisasterSession, caseId: string, reason: string): Promise<void> {
  const why = requireReason(reason);
  const household = await lockHousehold(s, caseId);
  if (household.closedAt === null) throw new PlacementRefused(`Household ${caseId} is not closed.`);
  await s.client.query('UPDATE households SET closed_at = NULL, closed_reason = NULL, closed_by = NULL WHERE case_id = $1', [caseId]);
  await audit(s, 'household.reopened', 'household', caseId, { wasClosedAt: household.closedAt.toISOString(), reason: why });
}

export async function getPlacement(s: DisasterSession, placementId: string): Promise<Placement | null> {
  if (!UUID.test(placementId)) return null;
  const result = await s.client.query<PlacementRow>(`SELECT ${COLUMNS} FROM placements WHERE id = $1`, [placementId]);
  return result.rows[0] ? toPlacement(result.rows[0]) : null;
}

/** Placements in the disaster, the ones running out soonest first. `open` keeps only holds and leases. */
export async function listPlacements(s: DisasterSession, filter: { open?: boolean; caseId?: string; unitId?: string } = {}): Promise<Placement[]> {
  const result = await s.client.query<PlacementRow>(
    `SELECT ${COLUMNS} FROM placements
      WHERE ($1::boolean IS NOT TRUE OR state IN ('held', 'leased'))
        AND ($2::text IS NULL OR case_id = $2)
        AND ($3::uuid IS NULL OR unit_id = $3)
      ORDER BY expires_at, id`,
    [filter.open ?? null, filter.caseId ?? null, filter.unitId ?? null],
  );
  return result.rows.map(toPlacement);
}

/** Everything that happened to a placement, oldest first. */
export async function listPlacementEvents(s: DisasterSession, placementId: string): Promise<PlacementEvent[]> {
  if (!UUID.test(placementId)) return [];
  const result = await s.client.query<{
    from_state: PlacementState | null; to_state: PlacementState; reason: string; actor: string; at: Date; expires_at: Date | null;
  }>('SELECT from_state, to_state, reason, actor, at, expires_at FROM placement_events WHERE placement_id = $1 ORDER BY id', [placementId]);
  return result.rows.map((r) => ({ fromState: r.from_state, toState: r.to_state, reason: r.reason, actor: r.actor, at: r.at, expiresAt: r.expires_at }));
}
