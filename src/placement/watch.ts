import type { MatchingPolicy } from '../domain/policy.js';
import type { Household, Unit } from '../domain/types.js';
import { unitsFittingHousehold, type RankedUnit } from '../matching/engine.js';
import { audit, loadDeclinedPairs, loadDisasterCalendar, loadHouseholds, loadUnits, type DisasterSession } from '../registry/repository.js';
import type { DeclinedPair } from '../matching/engine.js';
import type { DisasterCalendar } from '../domain/calendar.js';
import { photoList } from './board.js';
import { PlacementRefused } from './placements.js';

/**
 * Watches: a caseworker asks to be told when a home that fits one of their
 * families comes up, within a distance of every place the family needs to
 * stay near. The caseworker the family is given to sees what was found on
 * the Alerts tab. Nothing is sent to anyone, and the family is told nothing:
 * the caseworker decides what to do with it.
 *
 * "Fits" is what matching means by it (every requirement met, and not a pair
 * that was declined or left unanswered), straight-line distances. A home that
 * fits is not a home the family will be proposed: a household ahead of it may
 * be proposed the same home when the match is run. The pages say so.
 *
 * Homes that already fit when the watch begins are recorded as known: the
 * caseworker can see them on the family's page. Only a home that starts to fit
 * afterwards (newly offered, freed by a hold or lease ending, or changed) is
 * news. A home that stops fitting is marked gone; if it fits again, that is
 * news again.
 */

/** The distances a caseworker can choose, in kilometres. */
export const WATCH_DISTANCES_KM = [2, 5, 10, 20] as const;

/** Who checks watches when no person asked: on the staff screen's timer and before a caseworker's page. */
export const WATCH_ACTOR = 'system: watch check';

/** The farthest of a family's places from a home, in metres. Zero for a family that gave no place. */
export const farthestMeters = (r: RankedUnit): number => r.proximity.anchors.reduce((most, a) => Math.max(most, a.meters), 0);

/** A family is watched for only while it is waiting: not closed, and with no home held or leased. */
async function waitingState(s: DisasterSession, caseId: string): Promise<'waiting' | 'closed' | 'held' | 'leased' | null> {
  const found = await s.client.query<{ closed: boolean; state: 'held' | 'leased' | null }>(
    `SELECT h.closed_at IS NOT NULL AS closed,
            (SELECT p.state FROM placements p WHERE p.disaster_id = h.disaster_id AND p.case_id = h.case_id AND p.state IN ('held', 'leased')) AS state
       FROM households h WHERE h.case_id = $1 FOR UPDATE OF h`,
    [caseId],
  );
  const h = found.rows[0];
  if (!h) return null;
  return h.closed ? 'closed' : h.state ?? 'waiting';
}

interface Inventory {
  units: Unit[];
  declined: DeclinedPair[];
  calendar: DisasterCalendar;
}

const loadInventory = async (s: DisasterSession): Promise<Inventory> => ({ units: await loadUnits(s), declined: await loadDeclinedPairs(s), calendar: await loadDisasterCalendar(s) });

function fitting(household: Household, inv: Inventory, policy: MatchingPolicy, now: Date): (RankedUnit & { farthestMeters: number })[] {
  return unitsFittingHousehold(household, inv.units, policy, now, inv.declined, inv.calendar).map((r) => ({ ...r, farthestMeters: farthestMeters(r) }));
}

/** Every home that fits one family now, nearest first. Empty for a family that is not in this disaster. */
export async function homesFitting(s: DisasterSession, caseId: string, policy: MatchingPolicy, now: Date): Promise<(RankedUnit & { farthestMeters: number })[]> {
  const [household] = await loadHouseholds(s, caseId);
  if (!household) return [];
  return fitting(household, await loadInventory(s), policy, now);
}

/**
 * Starts watching for a family. The family must be waiting and not already
 * watched. A family nobody has taken on is given to the person starting the
 * watch, since alerts go to the family's caseworker.
 */
export async function startWatch(
  s: DisasterSession, input: { caseId: string; km: number; accountId: string }, policy: MatchingPolicy, now: Date,
): Promise<void> {
  if (!(WATCH_DISTANCES_KM as readonly number[]).includes(input.km)) throw new PlacementRefused(`Choose a distance: ${WATCH_DISTANCES_KM.join(', ')} km.`);
  const state = await waitingState(s, input.caseId);
  if (state === null) throw new PlacementRefused('That household is not in this disaster.');
  if (state !== 'waiting') {
    throw new PlacementRefused(state === 'closed' ? 'This household is closed. Reopen it to watch for homes.' : `This household has a home ${state}. There is nothing to watch for.`);
  }
  const open = await s.client.query('SELECT 1 FROM household_watches WHERE case_id = $1 AND stopped_at IS NULL', [input.caseId]);
  if (open.rows[0]) throw new PlacementRefused('Homes are already being watched for this household. Stop that first to change the distance.');
  const taken = await s.client.query('UPDATE households SET assigned_to = $1 WHERE case_id = $2 AND assigned_to IS NULL', [input.accountId, input.caseId]);
  if (taken.rowCount) await audit(s, 'household.assigned', 'household', input.caseId, { to: input.accountId, because: 'watch started' });
  const maxMeters = input.km * 1000;
  const watch = await s.client.query<{ id: string }>(
    'INSERT INTO household_watches (disaster_id, case_id, max_meters, started_at, started_by) VALUES ($1, $2, $3, $4, $5) RETURNING id',
    [s.disasterId, input.caseId, maxMeters, now, s.actor],
  );
  const [household] = await loadHouseholds(s, input.caseId);
  const known = fitting(household!, await loadInventory(s), policy, now).filter((f) => f.farthestMeters <= maxMeters);
  await insertAlerts(s, watch.rows[0]!.id, known.map((f) => ({ unitId: f.unitId, meters: f.farthestMeters })), true, now);
  await audit(s, 'household.watch_started', 'household', input.caseId, { watchId: watch.rows[0]!.id, maxMeters, fittingAlready: known.length });
}

/** Stops the family's watch. What it found stays on record. */
export async function stopWatch(s: DisasterSession, caseId: string, reason: string, now: Date): Promise<void> {
  const stopped = await s.client.query<{ id: string }>(
    'UPDATE household_watches SET stopped_at = $1, stopped_by = $2, stopped_reason = $3 WHERE case_id = $4 AND stopped_at IS NULL RETURNING id',
    [now, s.actor, reason, caseId],
  );
  if (!stopped.rows[0]) throw new PlacementRefused('Homes are not being watched for this household.');
  await audit(s, 'household.watch_stopped', 'household', caseId, { watchId: stopped.rows[0].id, reason });
}

async function insertAlerts(s: DisasterSession, watchId: string, found: { unitId: string; meters: number }[], known: boolean, now: Date): Promise<number> {
  if (found.length === 0) return 0;
  // Two checks at once (the timer and a page) find the same home: the second insert is dropped.
  const inserted = await s.client.query(
    `INSERT INTO watch_alerts (disaster_id, watch_id, unit_id, found_at, known_at_start, meters)
     SELECT $1, $2, f.unit_id, $3, $4, f.meters FROM jsonb_to_recordset($5::jsonb) AS f(unit_id uuid, meters integer)
     ON CONFLICT (watch_id, unit_id) WHERE gone_at IS NULL DO NOTHING`,
    [s.disasterId, watchId, now, known, JSON.stringify(found.map((f) => ({ unit_id: f.unitId, meters: f.meters })))],
  );
  return inserted.rowCount ?? 0;
}

/**
 * Checks every open watch in the disaster against the homes as they stand.
 * Records the homes that started to fit, marks gone the ones that stopped,
 * and stops the watch of a family that is no longer waiting. Returns how many
 * homes were found new.
 */
export async function checkWatches(s: DisasterSession, policy: MatchingPolicy, now: Date): Promise<number> {
  const watches = await s.client.query<{ id: string; case_id: string; max_meters: number }>(
    'SELECT id, case_id, max_meters FROM household_watches WHERE stopped_at IS NULL ORDER BY started_at, id',
  );
  if (watches.rows.length === 0) return 0;
  const inv = await loadInventory(s);
  const households = new Map((await loadHouseholds(s)).map((h) => [h.caseId, h]));
  let found = 0;
  for (const w of watches.rows) {
    const state = await waitingState(s, w.case_id);
    if (state !== 'waiting') {
      const reason = state === 'closed' ? 'The household was closed.' : `A home was ${state} for the household.`;
      await s.client.query('UPDATE household_watches SET stopped_at = $1, stopped_by = $2, stopped_reason = $3 WHERE id = $4 AND stopped_at IS NULL', [now, s.actor, reason, w.id]);
      await audit(s, 'household.watch_stopped', 'household', w.case_id, { watchId: w.id, reason });
      continue;
    }
    const fits = fitting(households.get(w.case_id)!, inv, policy, now).filter((f) => f.farthestMeters <= w.max_meters);
    const fitIds = fits.map((f) => f.unitId);
    await s.client.query('UPDATE watch_alerts SET gone_at = $1 WHERE watch_id = $2 AND gone_at IS NULL AND NOT (unit_id = ANY($3::uuid[]))', [now, w.id, fitIds]);
    const current = new Set((await s.client.query<{ unit_id: string }>('SELECT unit_id FROM watch_alerts WHERE watch_id = $1 AND gone_at IS NULL', [w.id])).rows.map((r) => r.unit_id));
    const fresh = fits.filter((f) => !current.has(f.unitId)).map((f) => ({ unitId: f.unitId, meters: f.farthestMeters }));
    const added = await insertAlerts(s, w.id, fresh, false, now);
    if (added > 0) await audit(s, 'household.watch_found', 'household', w.case_id, { watchId: w.id, homes: added });
    found += added;
  }
  return found;
}

/** A family's open watch, with the homes it found that the caseworker has not been shown at the start. */
export interface WatchView {
  maxMeters: number;
  startedAt: Date;
  startedBy: string;
  found: WatchAlert[];
}

/** A home a watch found. */
export interface WatchAlert {
  id: string;
  caseId: string;
  householdRef: string;
  unitId: string;
  addressText: string;
  bedrooms: number;
  monthlyRentCents: number;
  photos: string[];
  meters: number;
  maxMeters: number;
  foundAt: Date;
  seenAt: Date | null;
  /** It no longer fits: taken, withdrawn or changed since. */
  goneAt: Date | null;
}

const ALERTS = `SELECT a.id, w.case_id, h.ref, a.unit_id, u.address_text, u.bedrooms, u.monthly_rent_cents, u.source_extra -> 'photos' AS photos,
                       a.meters, w.max_meters, a.found_at, a.seen_at, a.gone_at
                  FROM watch_alerts a
                  JOIN household_watches w ON w.id = a.watch_id
                  JOIN households h ON h.disaster_id = w.disaster_id AND h.case_id = w.case_id
                  JOIN units u ON u.id = a.unit_id
                 WHERE NOT a.known_at_start`;

interface AlertRow {
  id: string; case_id: string; ref: string; unit_id: string; address_text: string; bedrooms: number; monthly_rent_cents: number; photos: unknown;
  meters: number; max_meters: number; found_at: Date; seen_at: Date | null; gone_at: Date | null;
}

const toAlert = (r: AlertRow): WatchAlert => ({
  id: r.id, caseId: r.case_id, householdRef: r.ref, unitId: r.unit_id, addressText: r.address_text, bedrooms: r.bedrooms, monthlyRentCents: r.monthly_rent_cents,
  photos: photoList(r.photos), meters: r.meters, maxMeters: r.max_meters, foundAt: r.found_at, seenAt: r.seen_at, goneAt: r.gone_at,
});

export async function getWatch(s: DisasterSession, caseId: string): Promise<WatchView | null> {
  const w = await s.client.query<{ id: string; max_meters: number; started_at: Date; started_by: string }>(
    'SELECT id, max_meters, started_at, started_by FROM household_watches WHERE case_id = $1 AND stopped_at IS NULL', [caseId]);
  const row = w.rows[0];
  if (!row) return null;
  const found = await s.client.query<AlertRow>(`${ALERTS} AND a.watch_id = $1 ORDER BY a.found_at DESC, a.id`, [row.id]);
  return { maxMeters: row.max_meters, startedAt: row.started_at, startedBy: row.started_by, found: found.rows.map(toAlert) };
}

/** The homes found for the families given to this caseworker, newest first; the ones not yet marked read first of all. At most 200. */
export async function listAlerts(s: DisasterSession, accountId: string): Promise<WatchAlert[]> {
  const found = await s.client.query<AlertRow>(
    `${ALERTS} AND h.assigned_to = $1 ORDER BY a.seen_at IS NOT NULL, a.found_at DESC, a.id LIMIT 200`, [accountId]);
  return found.rows.map(toAlert);
}

/** How many homes found for this caseworker's families are not yet marked read, and still fit. */
export async function unseenAlertCount(s: DisasterSession, accountId: string): Promise<number> {
  const n = await s.client.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM watch_alerts a
       JOIN household_watches w ON w.id = a.watch_id
       JOIN households h ON h.disaster_id = w.disaster_id AND h.case_id = w.case_id
      WHERE NOT a.known_at_start AND a.seen_at IS NULL AND a.gone_at IS NULL AND h.assigned_to = $1`, [accountId]);
  return n.rows[0]!.n;
}

/** Marks one alert read, or every one of this caseworker's when `alertId` is null, or with `only`, the ones for one home and family. Only alerts of families given to them. */
export async function markAlertsSeen(
  s: DisasterSession, accountId: string, alertId: string | null, now: Date, only?: { caseId: string; unitId: string },
): Promise<number> {
  const done = await s.client.query(
    `UPDATE watch_alerts a SET seen_at = $1
       FROM household_watches w, households h
      WHERE w.id = a.watch_id AND h.disaster_id = w.disaster_id AND h.case_id = w.case_id
        AND h.assigned_to = $2 AND a.seen_at IS NULL AND NOT a.known_at_start AND ($3::uuid IS NULL OR a.id = $3)
        AND ($4::text IS NULL OR (w.case_id = $4 AND a.unit_id = $5::uuid))`,
    [now, accountId, alertId, only?.caseId ?? null, only?.unitId ?? null],
  );
  return done.rowCount ?? 0;
}
