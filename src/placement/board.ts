import type { MatchingPolicy } from '../domain/policy.js';
import type { AccessibilityFeature, AccessibilityFinding, AnchorKind, PetType, UnitStatus, Utility } from '../domain/types.js';
import type { Outcome } from '../matching/engine.js';
import type { Check, Flag } from '../matching/eligibility.js';
import { haversineMeters } from '../matching/geo.js';
import { loadDeclinedPairs, type DisasterSession } from '../registry/repository.js';
import { caseworkersOf, type Caseworker } from './caseload.js';
import { getWatch, homesFitting, type WatchView } from './watch.js';
import { getPlacement, listPlacementEvents, type Decliner, type Placement, type PlacementEvent, type PlacementState } from './placements.js';

/**
 * What a caseworker reads. Everything here runs inside a DisasterSession and
 * changes nothing.
 *
 * A household is named in an address by its `ref`, a random value that says
 * nothing about it, and never by its case ID.
 */

/** The most rows of one list a page shows. The lists say how many there are in all. */
export const BOARD_PAGE = 200;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface BoardRun {
  id: string;
  /** The time the run took as now. */
  clock: Date;
  actor: string;
  policyVersion: string;
}

/** A unit the newest match run proposes for a household that is still waiting, and that is still on offer. */
export interface Proposal {
  caseId: string;
  householdRef: string;
  unitId: string;
  addressText: string;
  bedrooms: number;
  monthlyRentCents: number;
  /** The engine's one sentence on why this unit. */
  summary: string;
  /** What a person has to check before the unit is used. */
  flags: Flag[];
  /** Where the unit is, for the map. */
  at: { lat: number; lon: number };
  /** The household's damaged home, rounded to about 100 m (it is a survivor's address). Null when it gave none. */
  home: { lat: number; lon: number } | null;
  /** The unit's photographs, as the owner chose them (names in public/assets/photos). */
  photos: string[];
}

export type WaitingWhy =
  /** Units suit the household, but households ahead of it took them. */
  | 'waiting_scarcity'
  /** No unit met every requirement. */
  | 'no_eligible_unit'
  /** The newest run did not see this household waiting: it was registered, reopened or left a unit since. */
  | 'not_in_run'
  /** The newest run proposed a unit that is no longer on offer. */
  | 'proposal_gone';

export interface WaitingHousehold {
  caseId: string;
  householdRef: string;
  priorityTier: number;
  registeredAt: Date;
  why: WaitingWhy;
  /** The engine's sentence, when the newest run looked at this household. */
  summary: string | null;
}

/** A hold or a lease, with what the lists show of its unit and household. */
export interface OpenPlacement {
  placement: Placement;
  householdRef: string;
  addressText: string;
  /** Something about the unit a caseworker must check: a source said it is gone, or a change waits for a reviewer. */
  needsChecking: boolean;
  at: { lat: number; lon: number };
  photos: string[];
}

export interface Board {
  /** The newest match run. Null when none has been made. */
  run: BoardRun | null;
  proposals: { total: number; rows: Proposal[] };
  waiting: { total: number; rows: WaitingHousehold[] };
  /** Soonest to run out first. */
  holds: { total: number; rows: OpenPlacement[] };
  /** Newest lease first. */
  leases: { total: number; rows: OpenPlacement[] };
}

interface PlacementListRow {
  id: string; case_id: string; unit_id: string; run_id: string; state: PlacementState; held_at: Date; expires_at: Date; extensions: number;
  leased_at: Date | null; closed_at: Date | null; declined_by: Decliner | null; policy: Placement['policy']; created_by: string;
  ref: string; address_text: string; needs_checking: boolean; lat: number; lon: number; photos: unknown; total: number;
}

function toOpenPlacement(r: PlacementListRow): OpenPlacement {
  return {
    placement: {
      id: r.id, caseId: r.case_id, unitId: r.unit_id, runId: r.run_id, state: r.state, heldAt: r.held_at, expiresAt: r.expires_at,
      extensions: r.extensions, leasedAt: r.leased_at, closedAt: r.closed_at, declinedBy: r.declined_by, policy: r.policy, createdBy: r.created_by,
    },
    householdRef: r.ref,
    addressText: r.address_text,
    needsChecking: r.needs_checking,
    at: { lat: r.lat, lon: r.lon },
    photos: photoList(r.photos),
  };
}

const PLACEMENT_LIST = `SELECT p.id, p.case_id, p.unit_id, p.run_id, p.state, p.held_at, p.expires_at, p.extensions, p.leased_at, p.closed_at,
                               p.declined_by, p.policy, p.created_by, h.ref, u.address_text,
                               ST_Y(u.location) AS lat, ST_X(u.location) AS lon, u.source_extra -> 'photos' AS photos,
                               (u.unanswered_gone_at IS NOT NULL OR EXISTS (
                                  SELECT 1 FROM raw_records rr WHERE rr.unit_id = u.id AND rr.outcome = 'rejected'
                                     AND NOT EXISTS (SELECT 1 FROM review_decisions d WHERE d.raw_record_id = rr.id))) AS needs_checking,
                               (count(*) OVER ())::int AS total
                          FROM placements p
                          JOIN households h ON h.disaster_id = p.disaster_id AND h.case_id = p.case_id
                          JOIN units u ON u.id = p.unit_id`;

type Anchorish = { kind: string; location: { lat: number; lon: number } };
/** About 100 m: near enough to see a neighbourhood, no nearer, since a damaged home is a survivor's address. */
const rounded = (p: { lat: number; lon: number }) => ({ lat: Math.round(p.lat * 1000) / 1000, lon: Math.round(p.lon * 1000) / 1000 });
const damagedHome = (anchors: readonly Anchorish[] | null) => {
  const home = anchors?.find((a) => a.kind === 'damaged_dwelling');
  return home ? rounded(home.location) : null;
};
/** The photographs an owner chose, kept with what the owner's record carried beyond the fields intake reads (units.source_extra). */
export function photoList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((p): p is string => typeof p === 'string' && /^[a-z0-9-]{1,40}$/.test(p)).slice(0, 6) : [];
}

/** The newest match run's proposals that can still be taken up, who is waiting with none, and every hold and lease. */
export async function getBoard(s: DisasterSession): Promise<Board> {
  const newest = await s.client.query<{ id: string; clock: Date; actor: string; policy_version: string }>(
    'SELECT id, clock, actor, policy_version FROM match_runs ORDER BY created_at DESC, id DESC LIMIT 1',
  );
  const run = newest.rows[0] ? { id: newest.rows[0].id, clock: newest.rows[0].clock, actor: newest.rows[0].actor, policyVersion: newest.rows[0].policy_version } : null;

  // Every household that is waiting: not closed, and with no unit held or leased.
  const waiting = await s.client.query<{
    case_id: string; ref: string; priority_tier: number; registered_at: Date; kind: WaitingWhy | 'proposed';
    unit_id: string | null; address_text: string | null; bedrooms: number | null; monthly_rent_cents: number | null;
    summary: string | null; flags: Flag[] | null; total: number; lat: number | null; lon: number | null; photos: unknown; anchors: Anchorish[];
  }>(
    `WITH waiting AS (
       SELECT h.case_id, h.ref, h.priority_tier, h.registered_at, r.unit_id, u.address_text, u.bedrooms, u.monthly_rent_cents,
              ST_Y(u.location) AS lat, ST_X(u.location) AS lon, u.source_extra -> 'photos' AS photos, h.anchors,
              r.explanation ->> 'summary' AS summary, r.explanation -> 'flags' AS flags,
              CASE WHEN r.case_id IS NULL THEN 'not_in_run'
                   WHEN r.outcome = 'proposed' AND u.status = 'available' THEN 'proposed'
                   WHEN r.outcome = 'proposed' THEN 'proposal_gone'
                   ELSE r.outcome END AS kind
         FROM households h
         LEFT JOIN match_results r ON r.run_id = $1::uuid AND r.disaster_id = h.disaster_id AND r.case_id = h.case_id
         LEFT JOIN units u ON u.id = r.unit_id
        WHERE h.closed_at IS NULL
          AND NOT EXISTS (SELECT FROM placements p WHERE p.disaster_id = h.disaster_id AND p.case_id = h.case_id AND p.state IN ('held', 'leased'))),
     ranked AS (
       SELECT *, (count(*) OVER (PARTITION BY kind = 'proposed'))::int AS total,
              row_number() OVER (PARTITION BY kind = 'proposed' ORDER BY priority_tier, registered_at, case_id) AS position
         FROM waiting)
     SELECT * FROM ranked WHERE position <= $2 ORDER BY position`,
    [run?.id ?? null, BOARD_PAGE],
  );
  const proposals: Proposal[] = [];
  const others: WaitingHousehold[] = [];
  let proposalTotal = 0;
  let waitingTotal = 0;
  for (const r of waiting.rows) {
    if (r.kind === 'proposed') {
      proposalTotal = r.total;
      proposals.push({
        caseId: r.case_id, householdRef: r.ref, unitId: r.unit_id!, addressText: r.address_text!, bedrooms: r.bedrooms!,
        monthlyRentCents: r.monthly_rent_cents!, summary: r.summary ?? '', flags: r.flags ?? [],
        at: { lat: r.lat!, lon: r.lon! }, home: damagedHome(r.anchors), photos: photoList(r.photos),
      });
    } else {
      waitingTotal = r.total;
      others.push({ caseId: r.case_id, householdRef: r.ref, priorityTier: r.priority_tier, registeredAt: r.registered_at, why: r.kind, summary: r.summary });
    }
  }

  const holds = await s.client.query<PlacementListRow>(`${PLACEMENT_LIST} WHERE p.state = 'held' ORDER BY p.expires_at, p.id LIMIT $1`, [BOARD_PAGE]);
  const leases = await s.client.query<PlacementListRow>(`${PLACEMENT_LIST} WHERE p.state = 'leased' ORDER BY p.leased_at DESC, p.id LIMIT $1`, [BOARD_PAGE]);
  return {
    run,
    proposals: { total: proposalTotal, rows: proposals },
    waiting: { total: waitingTotal, rows: others },
    holds: { total: holds.rows[0]?.total ?? 0, rows: holds.rows.map(toOpenPlacement) },
    leases: { total: leases.rows[0]?.total ?? 0, rows: leases.rows.map(toOpenPlacement) },
  };
}

/** What a caseworker needs to know of a unit to offer it and to reach its landlord. */
export interface UnitFacts {
  id: string;
  addressText: string;
  bedrooms: number;
  monthlyRentCents: number;
  fmrCents: number;
  status: UnitStatus;
  petsAllowed: PetType[];
  accessibility: Partial<Record<AccessibilityFeature, AccessibilityFinding>>;
  /** Null when the source did not say. */
  utilitiesIncluded: Utility[] | null;
  /** The first day the unit can be moved into (YYYY-MM-DD). Null when the source did not say. */
  availableFrom: string | null;
  /** The shortest lease the owner states, in months. Null when the source did not say. */
  minLeaseMonths: number | null;
  lastConfirmedAt: Date | null;
  landlord: { displayName: string; email: string | null; phone: string | null } | null;
  /** When a source said the unit is gone and nobody has answered that yet. Null when nothing is unanswered. */
  saidGoneAt: Date | null;
  /** Records from the unit's sources that a reviewer has not yet decided: a change or a withdrawal intake would not apply by itself. Oldest first. */
  waitingForReview: { source: string; receivedAt: Date; detail: string }[];
  at: { lat: number; lon: number };
  photos: string[];
}

/** A person's word that a declined or expired placement no longer counts against its pair. */
export interface Clearance {
  reason: string;
  actor: string;
  at: Date;
}

export interface PlacementView {
  placement: Placement;
  householdRef: string;
  unit: UnitFacts;
  /** What the match run said when it proposed this unit to this household. */
  proposal: { summary: string; checks: Check[]; flags: Flag[]; runClock: Date };
  events: PlacementEvent[];
  clearance: Clearance | null;
  /** Why matching will not propose this pair now, or null if it may. */
  pairExcluded: 'declined' | 'unanswered' | null;
  /** The household's places, each rounded to about 100 m, for the map. */
  places: { kind: AnchorKind; lat: number; lon: number }[];
}

export async function getUnitFacts(s: DisasterSession, unitId: string): Promise<UnitFacts> {
  const result = await s.client.query<{
    id: string; address_text: string; bedrooms: number; monthly_rent_cents: number; fmr_cents: number; status: UnitStatus; pets_allowed: PetType[];
    accessibility: UnitFacts['accessibility']; utilities_included: Utility[] | null; last_confirmed_at: Date | null;
    available_from: string | null; min_lease_months: number | null;
    landlord_name: string | null; landlord_email: string | null; landlord_phone: string | null; unanswered_gone_at: Date | null;
    lat: number; lon: number; photos: unknown;
  }>(
    `SELECT u.unanswered_gone_at, ST_Y(u.location) AS lat, ST_X(u.location) AS lon, u.source_extra -> 'photos' AS photos, u.id, u.address_text, u.bedrooms, u.monthly_rent_cents, u.fmr_cents, u.status, u.pets_allowed, u.accessibility, u.utilities_included,
            u.last_confirmed_at, u.available_from::text AS available_from, u.min_lease_months, l.display_name AS landlord_name, l.email AS landlord_email, l.phone AS landlord_phone
       FROM units u
       LEFT JOIN landlords l ON l.id = u.landlord_id
      WHERE u.id = $1`,
    [unitId],
  );
  const u = result.rows[0];
  if (!u) throw new Error(`unit ${unitId} not found`);
  return {
    id: u.id, addressText: u.address_text, bedrooms: u.bedrooms, monthlyRentCents: u.monthly_rent_cents, fmrCents: u.fmr_cents, status: u.status,
    petsAllowed: u.pets_allowed, accessibility: u.accessibility, utilitiesIncluded: u.utilities_included, lastConfirmedAt: u.last_confirmed_at,
    availableFrom: u.available_from, minLeaseMonths: u.min_lease_months,
    landlord: u.landlord_name !== null ? { displayName: u.landlord_name, email: u.landlord_email, phone: u.landlord_phone } : null,
    saidGoneAt: u.unanswered_gone_at,
    at: { lat: u.lat, lon: u.lon },
    photos: photoList(u.photos),
    waitingForReview: (await s.client.query<{ source: string; received_at: Date; detail: string }>(
      `SELECT ds.name AS source, r.received_at, r.detail
         FROM raw_records r JOIN data_sources ds ON ds.id = r.source_id
        WHERE r.unit_id = $1 AND r.outcome = 'rejected'
          AND NOT EXISTS (SELECT 1 FROM review_decisions d WHERE d.raw_record_id = r.id)
        ORDER BY r.arrival_no`, [unitId])).rows.map((r) => ({ source: r.source, receivedAt: r.received_at, detail: r.detail })),
  };
}

export async function getPlacementView(s: DisasterSession, placementId: string): Promise<PlacementView | null> {
  const placement = await getPlacement(s, placementId);
  if (!placement) return null;
  const about = await s.client.query<{ ref: string; explanation: { summary?: string; checks?: Check[] | null; flags?: Flag[] }; clock: Date; anchors: Anchorish[] }>(
    `SELECT h.ref, r.explanation, m.clock, h.anchors
       FROM households h
       JOIN match_results r ON r.disaster_id = h.disaster_id AND r.case_id = h.case_id AND r.run_id = $2
       JOIN match_runs m ON m.id = r.run_id
      WHERE h.case_id = $1`,
    [placement.caseId, placement.runId],
  );
  const row = about.rows[0];
  if (!row) throw new Error(`placement ${placementId} has no proposal`);
  const cleared = await s.client.query<{ reason: string; actor: string; at: Date }>('SELECT reason, actor, at FROM placement_clearances WHERE placement_id = $1', [placementId]);
  const [excluded] = await loadDeclinedPairs(s, { caseId: placement.caseId, unitId: placement.unitId });
  return {
    placement,
    householdRef: row.ref,
    unit: await getUnitFacts(s, placement.unitId),
    proposal: { summary: row.explanation.summary ?? '', checks: row.explanation.checks ?? [], flags: row.explanation.flags ?? [], runClock: row.clock },
    events: await listPlacementEvents(s, placementId),
    clearance: cleared.rows[0] ?? null,
    pairExcluded: excluded ? (excluded.why ?? 'declined') : null,
    places: (row.anchors ?? []).map((a) => ({ kind: a.kind as AnchorKind, ...rounded(a.location) })),
  };
}

/** One placement a household has had, as its history lists it. */
export interface HouseholdPlacement {
  id: string;
  unitId: string;
  addressText: string;
  state: PlacementState;
  declinedBy: Decliner | null;
  heldAt: Date;
  expiresAt: Date;
  leasedAt: Date | null;
  closedAt: Date | null;
  /** A person has said this one no longer counts against the pair. */
  cleared: boolean;
}

/** A unit matching will not propose to this household, and the placement to name when taking that back. */
export interface ExcludedUnit {
  unitId: string;
  addressText: string;
  why: 'declined' | 'unanswered';
  placementId: string;
}

export interface HouseholdView {
  caseId: string;
  ref: string;
  householdSize: number;
  requiredAccessibility: AccessibilityFeature[];
  pets: PetType[];
  /**
   * The places the household needs to stay near, each rounded to three
   * decimal places (about 100 m): near enough for a caseworker to see a place
   * put in the wrong town, and no nearer, since the damaged home is a survivor's address.
   */
  anchors: { kind: AnchorKind; lat: number; lon: number }[];
  priorityTier: number;
  registeredAt: Date;
  closed: { at: Date; reason: string; by: string } | null;
  /** Newest first. */
  placements: HouseholdPlacement[];
  excluded: ExcludedUnit[];
  /** Offers the household itself declined that nobody has taken back. */
  declinedByHousehold: number;
}

export async function getHouseholdView(s: DisasterSession, ref: string): Promise<HouseholdView | null> {
  if (!UUID.test(ref)) return null;
  const found = await s.client.query<{
    case_id: string; ref: string; household_size: number; required_accessibility: AccessibilityFeature[]; pets: PetType[];
    anchors: { kind: AnchorKind; location: { lat: number; lon: number } }[]; priority_tier: number; registered_at: Date; closed_at: Date | null; closed_reason: string | null; closed_by: string | null;
  }>(
    'SELECT case_id, ref, household_size, required_accessibility, pets, anchors, priority_tier, registered_at, closed_at, closed_reason, closed_by FROM households WHERE ref = $1',
    [ref],
  );
  const h = found.rows[0];
  if (!h) return null;
  const history = await s.client.query<{
    id: string; unit_id: string; address_text: string; state: PlacementState; declined_by: Decliner | null; held_at: Date; expires_at: Date;
    leased_at: Date | null; closed_at: Date | null; cleared: boolean;
  }>(
    `SELECT p.id, p.unit_id, u.address_text, p.state, p.declined_by, p.held_at, p.expires_at, p.leased_at, p.closed_at,
            EXISTS (SELECT FROM placement_clearances c WHERE c.placement_id = p.id) AS cleared
       FROM placements p
       JOIN units u ON u.id = p.unit_id
      WHERE p.case_id = $1
      ORDER BY p.held_at DESC, p.id`,
    [h.case_id],
  );
  const placements = history.rows.map((p): HouseholdPlacement => ({
    id: p.id, unitId: p.unit_id, addressText: p.address_text, state: p.state, declinedBy: p.declined_by, heldAt: p.held_at, expiresAt: p.expires_at,
    leasedAt: p.leased_at, closedAt: p.closed_at, cleared: p.cleared,
  }));
  const excludedUnits = new Map((await loadDeclinedPairs(s)).filter((pair) => pair.caseId === h.case_id).map((pair) => [pair.unitId, pair.why ?? 'declined'] as const));
  const excluded: ExcludedUnit[] = [];
  for (const [unitId, why] of excludedUnits) {
    // The newest placement of the pair that still counts. History is newest first.
    const counts = placements.find((p) => p.unitId === unitId && !p.cleared && (p.state === 'declined' || p.state === 'expired'));
    if (counts) excluded.push({ unitId, addressText: counts.addressText, why, placementId: counts.id });
  }
  return {
    caseId: h.case_id, ref: h.ref, householdSize: h.household_size, requiredAccessibility: h.required_accessibility, pets: h.pets,
    anchors: h.anchors.map((a) => ({ kind: a.kind, lat: Math.round(a.location.lat * 1000) / 1000, lon: Math.round(a.location.lon * 1000) / 1000 })), priorityTier: h.priority_tier, registeredAt: h.registered_at,
    closed: h.closed_at !== null ? { at: h.closed_at, reason: h.closed_reason!, by: h.closed_by! } : null,
    placements, excluded,
    declinedByHousehold: placements.filter((p) => p.state === 'declined' && p.declinedBy === 'household' && !p.cleared).length,
  };
}

/** The case ID a household's ref stands for, or null if there is none in this disaster. */
export async function caseIdForRef(s: DisasterSession, ref: string): Promise<string | null> {
  if (!UUID.test(ref)) return null;
  const found = await s.client.query<{ case_id: string }>('SELECT case_id FROM households WHERE ref = $1', [ref]);
  return found.rows[0]?.case_id ?? null;
}

/** A home that fits a family, as its page lists it. */
export interface FittingHome {
  unitId: string;
  addressText: string;
  bedrooms: number;
  monthlyRentCents: number;
  photos: string[];
  at: { lat: number; lon: number };
  /** From the home to the family's farthest place, straight line. */
  farthestMeters: number;
  flags: Flag[];
  /** Whom the newest match run proposes this home for: this family, another one, or nobody (it came up since, or nobody ahead needed it). */
  proposedFor: 'this' | 'other' | null;
}

/** What a caseworker works one family from, beyond what HouseholdView holds. */
export interface FamilyWork {
  assignedTo: Caseworker | null;
  caseworkers: Caseworker[];
  /** Not closed, and with no home held or leased. */
  waiting: boolean;
  /** What the newest match run said about this family, when it was in that run. */
  run: { clock: Date; outcome: Outcome; summary: string; eligibleUnitCount: number; rejections: Record<string, number> } | null;
  /** The home the newest run proposes for it, while it is waiting and the home is still on offer. */
  proposal: (FittingHome & { summary: string }) | null;
  /** Every home that fits it now, nearest first, the proposal among them. Empty unless it is waiting. */
  fits: FittingHome[];
  watch: WatchView | null;
}

export async function getFamilyWork(s: DisasterSession, caseId: string, policy: MatchingPolicy, now: Date): Promise<FamilyWork> {
  const h = await s.client.query<{ assigned_to: string | null; closed: boolean; open: boolean }>(
    `SELECT h.assigned_to, h.closed_at IS NOT NULL AS closed,
            EXISTS (SELECT FROM placements p WHERE p.disaster_id = h.disaster_id AND p.case_id = h.case_id AND p.state IN ('held', 'leased')) AS open
       FROM households h WHERE h.case_id = $1`, [caseId]);
  const row = h.rows[0];
  if (!row) throw new Error(`household ${caseId} not found`);
  const caseworkers = await caseworkersOf(s);
  const assignedTo = row.assigned_to === null ? null
    : caseworkers.find((c) => c.id === row.assigned_to)
      ?? (await s.client.query<Caseworker>('SELECT id, display_name AS name FROM staff_accounts WHERE id = $1', [row.assigned_to])).rows[0] ?? null;
  const waiting = !row.closed && !row.open;

  const newest = await s.client.query<{ id: string; clock: Date }>('SELECT id, clock FROM match_runs ORDER BY created_at DESC, id DESC LIMIT 1');
  const runId = newest.rows[0]?.id ?? null;
  const result = runId === null ? undefined : (await s.client.query<{ outcome: Outcome; unit_id: string | null; explanation: { summary?: string; eligibleUnitCount?: number; rejections?: Record<string, number> } }>(
    'SELECT outcome, unit_id, explanation FROM match_results WHERE run_id = $1 AND case_id = $2', [runId, caseId])).rows[0];
  const run = result ? {
    clock: newest.rows[0]!.clock, outcome: result.outcome, summary: result.explanation.summary ?? '',
    eligibleUnitCount: result.explanation.eligibleUnitCount ?? 0, rejections: result.explanation.rejections ?? {},
  } : null;

  let fits: FittingHome[] = [];
  if (waiting) {
    const ranked = await homesFitting(s, caseId, policy, now);
    const proposedFor = new Map(runId === null ? [] : (await s.client.query<{ unit_id: string; case_id: string }>(
      'SELECT unit_id, case_id FROM match_results WHERE run_id = $1 AND unit_id IS NOT NULL', [runId])).rows.map((r) => [r.unit_id, r.case_id === caseId ? 'this' as const : 'other' as const]));
    const facts = new Map((await s.client.query<{ id: string; address_text: string; bedrooms: number; monthly_rent_cents: number; lat: number; lon: number; photos: unknown }>(
      `SELECT id, address_text, bedrooms, monthly_rent_cents, ST_Y(location) AS lat, ST_X(location) AS lon, source_extra -> 'photos' AS photos
         FROM units WHERE id = ANY($1::uuid[])`, [ranked.map((r) => r.unitId)])).rows.map((u) => [u.id, u]));
    fits = ranked.map((r) => {
      const u = facts.get(r.unitId)!;
      return {
        unitId: r.unitId, addressText: u.address_text, bedrooms: u.bedrooms, monthlyRentCents: u.monthly_rent_cents, photos: photoList(u.photos),
        at: { lat: u.lat, lon: u.lon }, farthestMeters: r.farthestMeters, flags: r.flags, proposedFor: proposedFor.get(r.unitId) ?? null,
      };
    });
  }
  const proposed = fits.find((f) => f.proposedFor === 'this');
  return {
    assignedTo, caseworkers, waiting, run,
    proposal: proposed && result?.outcome === 'proposed' ? { ...proposed, summary: run!.summary } : null,
    fits,
    watch: await getWatch(s, caseId),
  };
}

/** One home, for a caseworker who wants to look at it before doing anything. */
export interface HomeView {
  unit: UnitFacts;
  /** The family the newest match run proposes it for, if any. */
  proposedFor: { caseId: string; ref: string } | null;
  /** The hold or lease on it now, if any. */
  placement: { id: string; state: 'held' | 'leased'; caseId: string; ref: string } | null;
  /** The family the caseworker came from, with how far the home is from each of its places, and whether it fits that family now. */
  family: { caseId: string; ref: string; places: { kind: AnchorKind; meters: number }[]; points: { kind: AnchorKind; lat: number; lon: number }[]; fits: boolean; flags: Flag[]; isTheirProposal: boolean } | null;
}

export async function getHomeView(s: DisasterSession, unitId: string, forRef: string | null, policy: MatchingPolicy, now: Date): Promise<HomeView | null> {
  if (!UUID.test(unitId)) return null;
  const exists = await s.client.query('SELECT 1 FROM units WHERE id = $1', [unitId]);
  if (!exists.rows[0]) return null;
  const unit = await getUnitFacts(s, unitId);
  const proposed = (await s.client.query<{ case_id: string; ref: string }>(
    `SELECT r.case_id, h.ref FROM match_results r JOIN households h ON h.disaster_id = r.disaster_id AND h.case_id = r.case_id
      WHERE r.run_id = (SELECT id FROM match_runs ORDER BY created_at DESC, id DESC LIMIT 1) AND r.unit_id = $1`, [unitId])).rows[0];
  const open = (await s.client.query<{ id: string; state: 'held' | 'leased'; case_id: string; ref: string }>(
    `SELECT p.id, p.state, p.case_id, h.ref FROM placements p JOIN households h ON h.disaster_id = p.disaster_id AND h.case_id = p.case_id
      WHERE p.unit_id = $1 AND p.state IN ('held', 'leased')`, [unitId])).rows[0];
  let family: HomeView['family'] = null;
  if (forRef !== null && UUID.test(forRef)) {
    const h = (await s.client.query<{ case_id: string; ref: string; anchors: Anchorish[] }>('SELECT case_id, ref, anchors FROM households WHERE ref = $1', [forRef])).rows[0];
    if (h) {
      const fit = (await homesFitting(s, h.case_id, policy, now)).find((f) => f.unitId === unitId);
      family = {
        caseId: h.case_id, ref: h.ref,
        places: (h.anchors ?? []).map((a) => ({ kind: a.kind as AnchorKind, meters: Math.round(haversineMeters(a.location, unit.at)) })),
        points: (h.anchors ?? []).map((a) => ({ kind: a.kind as AnchorKind, ...rounded(a.location) })),
        fits: fit !== undefined, flags: fit?.flags ?? [], isTheirProposal: proposed?.case_id === h.case_id && unit.status === 'available',
      };
    }
  }
  return {
    unit,
    proposedFor: proposed && unit.status === 'available' ? { caseId: proposed.case_id, ref: proposed.ref } : null,
    placement: open ? { id: open.id, state: open.state, caseId: open.case_id, ref: open.ref } : null,
    family,
  };
}
