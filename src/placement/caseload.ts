import { audit, type DisasterSession } from '../registry/repository.js';
import { BOARD_PAGE, photoList } from './board.js';
import { PlacementRefused } from './placements.js';

/**
 * Who works which family. A household is given to one caseworker, who sees it
 * under My families and is told what its watch finds. Any caseworker can still
 * open any household: this decides whose list it is on, not who may act.
 */

export interface Caseworker {
  id: string;
  name: string;
}

/** Everyone with a standing caseworker role on this disaster, by name. */
export async function caseworkersOf(s: DisasterSession): Promise<Caseworker[]> {
  const found = await s.client.query<{ id: string; name: string }>(
    `SELECT a.id, a.display_name AS name
       FROM staff_grants g JOIN staff_accounts a ON a.id = g.account_id
      WHERE g.disaster_id = $1 AND g.role = 'caseworker' AND g.revoked_at IS NULL
      ORDER BY a.display_name, a.id`,
    [s.disasterId],
  );
  return found.rows;
}

/** Gives a household to a caseworker on this disaster. */
export async function assignHousehold(s: DisasterSession, caseId: string, accountId: string): Promise<void> {
  if (!(await caseworkersOf(s)).some((c) => c.id === accountId)) throw new PlacementRefused('That person is not a caseworker on this disaster.');
  const before = await s.client.query<{ assigned_to: string | null }>('SELECT assigned_to FROM households WHERE case_id = $1 FOR UPDATE', [caseId]);
  if (!before.rows[0]) throw new PlacementRefused('That household is not in this disaster.');
  if (before.rows[0].assigned_to === accountId) return;
  await s.client.query('UPDATE households SET assigned_to = $1 WHERE case_id = $2', [accountId, caseId]);
  await audit(s, 'household.assigned', 'household', caseId, { from: before.rows[0].assigned_to, to: accountId });
}

/** Where a family stands, as its row on a caseworker's list says it. */
export type FamilyStanding =
  /** The newest match run proposes a home for it that is still on offer. */
  | 'proposed'
  | 'held'
  | 'leased'
  | 'closed'
  /** Homes suit it, but households ahead of it were proposed them. */
  | 'waiting_scarcity'
  /** No home meets every requirement. */
  | 'no_eligible_unit'
  /** Registered, reopened or back from a hold since the newest run. */
  | 'not_in_run'
  /** The home the newest run proposed is no longer on offer. */
  | 'proposal_gone';

export interface FamilyRow {
  caseId: string;
  ref: string;
  householdSize: number;
  requiredAccessibility: string[];
  pets: string[];
  priorityTier: number;
  standing: FamilyStanding;
  /** The home proposed, held or leased, when there is one. */
  home: { unitId: string; addressText: string; photos: string[]; placementId: string | null } | null;
  /** When a held home's hold runs out. */
  holdExpiresAt: Date | null;
  /** The distance its open watch looks within, in metres. Null when nothing is watched for. */
  watchingMeters: number | null;
  newAlerts: number;
}

/**
 * The families given to a caseworker, or, with null, the ones given to nobody
 * (left out once closed). Waiting families first, then by matching order. At
 * most BOARD_PAGE, with the total.
 */
export async function listFamilies(s: DisasterSession, accountId: string | null): Promise<{ total: number; rows: FamilyRow[] }> {
  const found = await s.client.query<{
    case_id: string; ref: string; household_size: number; required_accessibility: string[]; pets: string[]; priority_tier: number; closed: boolean;
    placement_id: string | null; placement_state: 'held' | 'leased' | null; expires_at: Date | null; p_unit: string | null; p_address: string | null; p_photos: unknown;
    in_run: boolean; outcome: string | null; r_unit: string | null; r_address: string | null; r_status: string | null; r_photos: unknown;
    max_meters: number | null; new_alerts: number; total: number;
  }>(
    `WITH newest AS (SELECT id FROM match_runs ORDER BY created_at DESC, id DESC LIMIT 1)
     SELECT h.case_id, h.ref, h.household_size, h.required_accessibility, h.pets, h.priority_tier, h.closed_at IS NOT NULL AS closed,
            p.id AS placement_id, p.state AS placement_state, p.expires_at, pu.id AS p_unit, pu.address_text AS p_address, pu.source_extra -> 'photos' AS p_photos,
            r.case_id IS NOT NULL AS in_run, r.outcome, ru.id AS r_unit, ru.address_text AS r_address, ru.status AS r_status, ru.source_extra -> 'photos' AS r_photos,
            w.max_meters,
            (SELECT count(*)::int FROM watch_alerts a WHERE a.watch_id = w.id AND a.seen_at IS NULL AND a.gone_at IS NULL AND NOT a.known_at_start) AS new_alerts,
            (count(*) OVER ())::int AS total
       FROM households h
       LEFT JOIN placements p ON p.disaster_id = h.disaster_id AND p.case_id = h.case_id AND p.state IN ('held', 'leased')
       LEFT JOIN units pu ON pu.id = p.unit_id
       LEFT JOIN match_results r ON r.run_id = (SELECT id FROM newest) AND r.disaster_id = h.disaster_id AND r.case_id = h.case_id
       LEFT JOIN units ru ON ru.id = r.unit_id
       LEFT JOIN household_watches w ON w.disaster_id = h.disaster_id AND w.case_id = h.case_id AND w.stopped_at IS NULL
      WHERE h.assigned_to IS NOT DISTINCT FROM $1::uuid AND ($1::uuid IS NOT NULL OR h.closed_at IS NULL)
      ORDER BY h.closed_at IS NOT NULL, p.state = 'leased', h.priority_tier, h.registered_at, h.case_id
      LIMIT $2`,
    [accountId, BOARD_PAGE],
  );
  const rows = found.rows.map((r): FamilyRow => {
    const standing: FamilyStanding = r.closed ? 'closed'
      : r.placement_state ?? (!r.in_run ? 'not_in_run'
        : r.outcome === 'proposed' ? (r.r_status === 'available' ? 'proposed' : 'proposal_gone')
          : (r.outcome as 'waiting_scarcity' | 'no_eligible_unit'));
    const home = r.p_unit
      ? { unitId: r.p_unit, addressText: r.p_address!, photos: photoList(r.p_photos), placementId: r.placement_id }
      : standing === 'proposed' ? { unitId: r.r_unit!, addressText: r.r_address!, photos: photoList(r.r_photos), placementId: null } : null;
    return {
      caseId: r.case_id, ref: r.ref, householdSize: r.household_size, requiredAccessibility: r.required_accessibility, pets: r.pets, priorityTier: r.priority_tier,
      standing, home, holdExpiresAt: r.placement_state === 'held' ? r.expires_at : null, watchingMeters: r.max_meters, newAlerts: r.new_alerts,
    };
  });
  return { total: found.rows[0]?.total ?? 0, rows };
}
