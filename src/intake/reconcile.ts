import { createHash } from 'node:crypto';
import { audit, type DisasterSession } from '../registry/repository.js';
import { reconciliationAdapter, type MissingFromRun } from './adapters/reconciliation.js';
import { ingestRecord, type IntakeResult } from './pipeline.js';
import { lockSourceRun, sourceClassOf } from './store.js';

/**
 * Noticing a listing that drops out (docs/design/sourcing-and-dedup.md, step 6).
 *
 * Most feeds stop sending a listing instead of saying it was removed. So each
 * feed is asked, on a schedule, for the full set of identifiers of the
 * listings it has on offer, and that set is compared with the listings we hold
 * from it as on offer. One we hold that the set does not carry is treated as
 * the source saying "gone": it goes through intake as a removal, which pauses
 * the unit (see pipeline.ts applyRemoval).
 *
 * This module compares and records. It does not fetch anything and it has no
 * schedule: whatever talks to a feed hands the set in. Neither is built yet.
 *
 * What stops a bad run doing harm:
 *
 *   - a run the caller does not call complete changes nothing. A feed that
 *     timed out half way has not said anything about the listings it did not
 *     reach;
 *   - a complete run that is missing a large share of what we hold is refused,
 *     because a feed that returns a short or empty set without an error is far
 *     more likely than a fifth of a market leaving at once. A person can apply
 *     it after looking (`allowLargeDrop`);
 *   - a listing we first saw, or last saw on offer, after the run began is
 *     left alone: the run may simply predate it;
 *   - a run older than one already applied is refused;
 *   - what a missing listing does is a pause, never a withdrawal, and every
 *     pause is undone by the owner's or manager's confirmation or a reviewer.
 *
 * A listing an applied run does carry is marked as seen on offer at the run's
 * start, which is what makes a quiet feed count as a sighting of its units.
 *
 * The numbers are a choice, not a finding (see docs/ASSUMPTIONS.md).
 */
export interface ReconcilePolicy {
  version: string;
  /** A run missing more than this share of the listings held as on offer is refused. */
  maxDropShare: number;
  /** Unless it is missing no more than this many, which is always allowed: a source with few listings can lose most of them honestly. */
  alwaysAllowedDrops: number;
}

export const DEFAULT_RECONCILE_POLICY: ReconcilePolicy = {
  version: 'reconcile-2026-11-22',
  maxDropShare: 0.2,
  alwaysAllowedDrops: 5,
};

export interface SourceRun {
  sourceId: string;
  /** When the caller began reading the source's set. */
  startedAt: Date;
  /** When it finished. This is the time the source is taken to have said "gone" for whatever is missing. */
  finishedAt: Date;
  /** True only if the source delivered its whole set: every page, no error, no time-out. */
  complete: boolean;
  /** The source's identifier for every listing it has on offer. Listings in any other state are left out. */
  identifiers: readonly string[];
  /** A person has looked at a run that was refused for missing too much, and says it is right. */
  allowLargeDrop?: boolean;
}

export interface ReconcileResult {
  runId: number;
  result: 'applied' | 'incomplete' | 'refused';
  /** Listings held from this source as on offer when the run was compared. */
  offeredBefore: number;
  /** Of those, how many the run did not carry. Zero for an incomplete run, which is not compared. */
  missing: number;
  detail: string;
  /** What intake did with each missing listing. Empty unless the run was applied. */
  records: IntakeResult[];
}

/** A checksum of a run's identifiers: each once, sorted, one per line. */
export function identifiersChecksum(identifiers: Iterable<string>): string {
  return createHash('sha256').update([...new Set(identifiers)].sort().join('\n')).digest('hex');
}

/** Whether a complete run is missing too much to be believed without a person looking. Pure. */
export function dropIsTooLarge(missing: number, offeredBefore: number, policy: ReconcilePolicy): boolean {
  return missing > policy.alwaysAllowedDrops && missing > policy.maxDropShare * offeredBefore;
}

/**
 * Compares one full run of a source with what is held from it, records the
 * run, and puts each missing listing through intake. Everything happens in the
 * caller's transaction: a run is applied whole or not at all.
 */
export async function reconcileSource(s: DisasterSession, run: SourceRun, policy: ReconcilePolicy = DEFAULT_RECONCILE_POLICY): Promise<ReconcileResult> {
  if (!(policy.maxDropShare >= 0 && policy.maxDropShare <= 1) || !Number.isInteger(policy.alwaysAllowedDrops) || policy.alwaysAllowedDrops < 0) {
    throw new Error('reconcile policy: the share must be between 0 and 1 and the count a whole number of 0 or more');
  }
  if (Number.isNaN(run.startedAt.getTime()) || Number.isNaN(run.finishedAt.getTime()) || run.finishedAt < run.startedAt) {
    throw new Error('a run must have a start time and a finish time that is not before it');
  }
  if (run.identifiers.some((id) => typeof id !== 'string' || id.length === 0)) throw new Error('a run carried an identifier that is empty or not text');
  // An owner types each unit in. There is no full set to compare with, and
  // silence from an owner is exactly what the vacancy confirmation is for.
  if ((await sourceClassOf(s, run.sourceId)) === 'owner_entry') throw new Error('a source that people enter units into has no full run to reconcile');

  await lockSourceRun(s, run.sourceId);
  const later = await s.client.query<{ started_at: Date }>(
    `SELECT started_at FROM source_runs WHERE source_id = $1 AND result = 'applied' AND started_at >= $2 ORDER BY started_at DESC LIMIT 1`,
    [run.sourceId, run.startedAt],
  );
  if (later.rows[0]) {
    throw new Error(`a run of this source that began ${later.rows[0].started_at.toISOString()} was already applied. An older run is not applied after a newer one.`);
  }

  const identifiers = [...new Set(run.identifiers)];
  const held = await s.client.query<{ source_ref: string; missing: boolean }>(
    `SELECT source_ref,
            (source_ref <> ALL ($2::text[]) AND first_seen_at <= $3 AND coalesce(last_seen_active_at, first_seen_at) <= $3) AS missing
       FROM unit_sources
      WHERE source_id = $1 AND offered
      ORDER BY source_ref`,
    [run.sourceId, identifiers, run.startedAt],
  );
  const offeredBefore = held.rows.length;
  const missing = run.complete ? held.rows.filter((r) => r.missing).map((r) => r.source_ref) : [];

  let result: ReconcileResult['result'];
  let detail: string;
  const records: IntakeResult[] = [];
  if (!run.complete) {
    result = 'incomplete';
    detail = `The source did not deliver its full set (${identifiers.length} listings arrived). Nothing was compared and nothing changed.`;
  } else if (dropIsTooLarge(missing.length, offeredBefore, policy) && !run.allowLargeDrop) {
    result = 'refused';
    detail = `The run carries ${identifiers.length} listings and is missing ${missing.length} of the ${offeredBefore} held from this source as on offer. `
      + `That is more than ${policy.alwaysAllowedDrops} and more than ${policy.maxDropShare * 100}% of them, so the run itself is in doubt. Nothing changed. A person must look.`;
  } else {
    result = 'applied';
    // A listing the run carries was on offer when the run was read. That is a
    // sighting of it (see sightings.ts), dated from the run's start: the
    // earliest moment the source can be said to have shown it.
    await s.client.query(
      `UPDATE unit_sources SET last_seen_active_at = GREATEST(last_seen_active_at, $3)
        WHERE source_id = $1 AND offered AND source_ref = ANY ($2::text[]) AND last_seen_active_at < $3`,
      [run.sourceId, identifiers, run.startedAt],
    );
    for (const listingId of missing) {
      const payload: MissingFromRun = {
        listingId, runStartedAt: run.startedAt.toISOString(), runFinishedAt: run.finishedAt.toISOString(), identifierCount: identifiers.length,
      };
      records.push(await ingestRecord(s, run.sourceId, reconciliationAdapter, payload, run.finishedAt));
    }
    const counts = new Map<string, number>();
    for (const r of records) counts.set(r.outcome, (counts.get(r.outcome) ?? 0) + 1);
    const outcomes = [...counts].sort(([a], [b]) => a.localeCompare(b)).map(([outcome, n]) => `${n} ${outcome}`).join(', ');
    detail = missing.length === 0
      ? `The run carries ${identifiers.length} listings. None of the ${offeredBefore} held from this source as on offer is missing.`
      : `The run carries ${identifiers.length} listings and is missing ${missing.length} of the ${offeredBefore} held from this source as on offer. `
        + `Each was treated as the source saying the listing is gone: ${outcomes}.${run.allowLargeDrop && dropIsTooLarge(missing.length, offeredBefore, policy) ? ` Applied on a person's word although it is missing a large share (${s.actor}).` : ''}`;
  }

  const saved = await s.client.query<{ id: string }>(
    `INSERT INTO source_runs (disaster_id, source_id, started_at, finished_at, complete, identifier_count, identifiers_sha256, offered_before, missing, result, detail, actor)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) RETURNING id`,
    [
      s.disasterId, run.sourceId, run.startedAt, run.finishedAt, run.complete, identifiers.length, identifiersChecksum(identifiers),
      offeredBefore, missing.length, result, detail, s.actor,
    ],
  );
  const runId = Number(saved.rows[0]!.id);
  await audit(s, 'source.reconciled', 'data_source', run.sourceId, {
    runId, result, offeredBefore, missing: missing.length, policyVersion: policy.version, ...(run.allowLargeDrop ? { allowLargeDrop: true } : {}),
  });
  return { runId, result, offeredBefore, missing: missing.length, detail, records };
}
