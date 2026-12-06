import type { ProgramFit, UnitStatus } from '../domain/types.js';
import { adapterForFormat } from '../intake/adapters/index.js';
import { factsOf, findCandidates, type Candidate } from '../intake/candidates.js';
import { DEFAULT_MERGE_POLICY } from '../intake/merge-checks.js';
import { previewJoin } from '../intake/pipeline.js';
import { accountMustWait, entryAccountIdOfRecord, findHeldRecord, sentAgainCopyOf } from '../intake/store.js';
import type { Origins, SourceClass } from '../registry/master.js';
import type { DisasterSession } from '../registry/repository.js';

/** What a reviewer reads. Everything here runs inside a DisasterSession and changes nothing. */

export type RecordOutcome = 'accepted' | 'duplicate' | 'updated' | 'removed' | 'paused' | 'ignored' | 'rejected';
export type DecisionKind = 'closed' | 'retried' | 'program_fit' | 'placed' | 'relisted' | 'same_unit' | 'different_unit' | 'restored' | 'separated' | 'applied_late' | 'vouched' | 'merged';

/** A later record the same source sent under the same identifier. */
export interface LaterRecord {
  id: string;
  outcome: RecordOutcome;
  receivedAt: Date;
}

/** A record intake rejected, as the queue shows it. */
export interface RejectedRecord {
  id: string;
  sourceId: string;
  sourceName: string;
  /** The source's own identifier for the record. Null when the record could not be read. */
  sourceRef: string | null;
  format: string;
  receivedAt: Date;
  /** Intake's account of why it was rejected. */
  detail: string;
  /** The unit the record concerns, when it concerns one. */
  unitId: string | null;
  /** When the source says it last changed the record, where it says so and the time was believed. */
  sourceModifiedAt: Date | null;
  /**
   * Its source changed the record earlier than the record it had to follow,
   * so intake did not apply it. One that is rejected says something not
   * received before, and a reviewer may apply it all the same or close it.
   */
  outOfOrder: boolean;
  /** The payload has been removed under the source's retention period. */
  purged: boolean;
  /** The newest record this source has sent under the same identifier since, if any. */
  later: LaterRecord | null;
}

export interface Decision {
  id: string;
  decision: DecisionKind;
  rawRecordId: string | null;
  resultRawRecordId: string | null;
  unitId: string | null;
  programFitFrom: ProgramFit | null;
  programFitTo: ProgramFit | null;
  /** The map location a reviewer gave. Set only for a 'placed' decision. */
  placed: { lat: number; lon: number } | null;
  /** The record that was taken off the unit. Set only for a 'separated' decision. */
  separated: { sourceName: string; sourceRef: string } | null;
  note: string | null;
  actor: string;
  decidedAt: Date;
}

/** One change of a unit's status, as the registry recorded it. */
export interface StatusChange {
  from: UnitStatus | null;
  to: UnitStatus;
  reason: string;
  actor: string;
  at: Date;
}

/** What a reviewer needs to know about the unit a record concerns, to decide the record. */
export interface RecordUnit {
  status: UnitStatus;
  addressText: string;
  bedrooms: number;
  monthlyRentCents: number;
  /** The record comes from the source, and under the identifier, that the unit was registered from. */
  suppliedByThisRecord: boolean;
  /** How the unit came to its present status. Null for a unit whose status has never changed. */
  lastStatusChange: StatusChange | null;
}

/**
 * A held unit a rejected record could be taken for (see intake/candidates.ts),
 * with what joining the record to it would do.
 */
export interface RecordCandidate extends Candidate {
  /** What the unit would change to if the record were joined, in words. Empty when nothing would. */
  changes: string[];
  /** Why the record cannot be joined to this unit as things stand. Null when it can. */
  joinBlocked: string | null;
}

export interface RecordView extends RejectedRecord {
  outcome: RecordOutcome;
  /** What the source sent, as read back from the database. Null once purged. */
  payload: unknown;
  /** The JSON text intake wrote when the record arrived. Null once purged, and for records stored before the text was kept. */
  payloadText: string | null;
  purgeAfter: Date | null;
  decision: Decision | null;
  /** The unit the record concerns, as it stands now. Null when it concerns none. */
  unit: RecordUnit | null;
  /** Every other record this source sent under the same identifier, in order of arrival. */
  sameRef: (LaterRecord & { detail: string; later: boolean; sourceModifiedAt: Date | null; outOfOrder: boolean })[];
  /**
   * The held units this record could be taken for, which a reviewer may say it
   * is or is not. Only for a rejected record nobody has decided, that can still
   * be run and is not joined to a unit. The record is compared at the map
   * location it came with, if it came with one: its address is not looked up here.
   */
  candidates: RecordCandidate[];
  /**
   * The record is a new unit held back because its source makes new accounts
   * wait and no reviewer has vouched for the account that sent it
   * (migration 027). Only for a rejected record nobody has decided.
   */
  accountWaits: boolean;
}

export interface UndeterminedUnit {
  id: string;
  addressText: string;
  bedrooms: number;
  monthlyRentCents: number;
  fmrCents: number;
  propertyUse: string;
  sourceName: string;
  registeredAt: Date;
}

/** A unit taken off offer because a source said it is gone, waiting for its owner, its manager or a reviewer. */
export interface PausedUnit {
  id: string;
  addressText: string;
  bedrooms: number;
  /** When the latest source to say so said the unit is gone. */
  saidGoneAt: Date;
  /** The sources that no longer offer the unit, by name. */
  goneSources: string[];
  /** How many sources still offer it. */
  stillOffering: number;
  lastConfirmedAt: Date | null;
  /** A confirmation request to the landlord is open: made, not expired and not answered. */
  asked: boolean;
  /** Nobody can be asked: the unit has no landlord contact. */
  noContact: boolean;
}

/** One source record that carries a unit, and what that source says. */
export interface UnitLink {
  sourceId: string;
  sourceName: string;
  sourceClass: SourceClass;
  sourceRef: string;
  /** The unit was registered from this record. */
  registered: boolean;
  /** The source's latest word: true if it offers the unit, false if it has said the unit is gone. */
  offered: boolean;
  firstSeenAt: Date;
  lastSeenActiveAt: Date;
  lastSaidGoneAt: Date | null;
  /** What this source says. Null for a link made before each source's values were kept. */
  stated: { bedrooms: number; monthlyRentCents: number; bathrooms: number | null; livingAreaSqft: number | null } | null;
  /** When the source first said it, and in which record. */
  statedAt: Date | null;
  statedRecordId: string | null;
  /** This source's rent and the unit's are further apart than the share intake notes. */
  rentApart: boolean;
}

/** Where one of a unit's values came from, as a reviewer reads it. */
export interface ValueOrigin {
  sourceName: string;
  sourceRef: string;
  rawRecordId: string | null;
  at: Date;
}

export interface UnitView {
  id: string;
  addressText: string;
  status: UnitStatus;
  programFit: ProgramFit;
  programFitReviewed: boolean;
  propertyUse: string;
  bedrooms: number;
  monthlyRentCents: number;
  fmrCents: number;
  /** The rent area the limit was read from, when intake recorded it. */
  fmrArea: { name: string; fiscalYear: number } | null;
  sourceName: string;
  sourceRef: string;
  location: { lat: number; lon: number };
  locationSource: string;
  /**
   * What checking a location that came with the record against the record's
   * address found (intake/geocoding/location-check.ts). Null when it was not
   * checked, and for a location worked out from the address or given by a reviewer.
   */
  locationCheck: {
    result: 'agrees' | 'unconfirmed';
    basis: 'address' | 'street' | 'state';
    metersFromAddress: number | null;
    street: { name: string; meters: number } | null;
  } | null;
  lastConfirmedAt: Date | null;
  /** When a source last said the unit is gone, if its owner, its manager or a reviewer has not answered that. */
  unansweredGoneAt: Date | null;
  registeredAt: Date;
  /** Business contact for the unit, when one is on file. */
  landlord: { displayName: string; email: string | null; phone: string | null } | null;
  /** Every source record that carries the unit, the one it was registered from first. */
  links: UnitLink[];
  /** For each value some source states, which one it was taken from. Keyed as the unit keeps them: "bedrooms", "accessibility.ramp". */
  origins: Record<string, ValueOrigin>;
  /** Every change of status, oldest first. */
  statusChanges: StatusChange[];
  /** Every record received about this unit, in order of arrival. */
  records: { id: string; outcome: RecordOutcome; receivedAt: Date; sourceName: string; detail: string }[];
  decisions: Decision[];
  /**
   * Units a standing "different unit" decision says one of this unit's records
   * is not: the likeliest other half when that decision was wrong
   * (migration 028). Offered on the page as units to merge into.
   */
  keptApartFrom: { id: string; addressText: string; status: UnitStatus }[];
  /** The unit this one was merged into, if it was. */
  mergedInto: string | null;
  /** Units merged into this one. */
  mergedFrom: string[];
}

/** The most a queue page shows. The count beside it is always the full number. */
export const QUEUE_PAGE = 200;

const OPEN = `r.outcome = 'rejected' AND NOT EXISTS (SELECT 1 FROM review_decisions d WHERE d.raw_record_id = r.id)`;

const RECORD_COLUMNS = `
  r.id, r.source_id, ds.name AS source_name, r.source_ref, r.format, r.received_at, r.detail, r.unit_id, r.source_modified_at, r.out_of_order,
  r.purged_at IS NOT NULL AS purged, later.id AS later_id, later.outcome AS later_outcome, later.received_at AS later_received_at`;

const RECORD_FROM = `
  FROM raw_records r
  JOIN data_sources ds ON ds.id = r.source_id
  LEFT JOIN LATERAL (
    SELECT l.id, l.outcome, l.received_at
      FROM raw_records l
     WHERE l.disaster_id = r.disaster_id AND l.source_id = r.source_id AND l.source_ref = r.source_ref AND l.arrival_no > r.arrival_no
       -- A record that arrived later and that its source changed earlier is not newer: intake did not apply it.
       AND NOT l.out_of_order
       -- Nor is an unchanged copy intake set aside because this one is already in front of a reviewer.
       AND NOT ${sentAgainCopyOf('l', 'r')}
     ORDER BY l.arrival_no DESC
     LIMIT 1
  ) later ON true`;

interface RecordRow {
  id: string; source_id: string; source_name: string; source_ref: string | null; format: string; received_at: Date; detail: string;
  unit_id: string | null; source_modified_at: Date | null; out_of_order: boolean; purged: boolean; later_id: string | null; later_outcome: RecordOutcome | null; later_received_at: Date | null;
}

function toRecord(r: RecordRow): RejectedRecord {
  return {
    id: r.id, sourceId: r.source_id, sourceName: r.source_name, sourceRef: r.source_ref, format: r.format, receivedAt: r.received_at,
    detail: r.detail, unitId: r.unit_id, sourceModifiedAt: r.source_modified_at, outOfOrder: r.out_of_order, purged: r.purged,
    later: r.later_id ? { id: r.later_id, outcome: r.later_outcome!, receivedAt: r.later_received_at! } : null,
  };
}

interface DecisionRow {
  id: string; decision: DecisionKind; raw_record_id: string | null; result_raw_record_id: string | null; unit_id: string | null;
  program_fit_from: ProgramFit | null; program_fit_to: ProgramFit | null; note: string | null; actor: string; decided_at: Date;
  placed_lat: number | null; placed_lon: number | null; separated_source: string | null; separated_ref: string | null;
}

const DECISION_COLUMNS =
  'id::text AS id, decision, raw_record_id, result_raw_record_id, unit_id, program_fit_from, program_fit_to, note, actor, decided_at, placed_lat, placed_lon, '
  + '(SELECT ds.name FROM unit_source_separations p JOIN data_sources ds ON ds.id = p.source_id WHERE p.id = review_decisions.separation_id) AS separated_source, '
  + '(SELECT p.source_ref FROM unit_source_separations p WHERE p.id = review_decisions.separation_id) AS separated_ref';

function toDecision(d: DecisionRow): Decision {
  return {
    id: d.id, decision: d.decision, rawRecordId: d.raw_record_id, resultRawRecordId: d.result_raw_record_id, unitId: d.unit_id,
    programFitFrom: d.program_fit_from, programFitTo: d.program_fit_to, note: d.note, actor: d.actor, decidedAt: d.decided_at,
    placed: d.placed_lat !== null && d.placed_lon !== null ? { lat: d.placed_lat, lon: d.placed_lon } : null,
    separated: d.separated_source !== null && d.separated_ref !== null ? { sourceName: d.separated_source, sourceRef: d.separated_ref } : null,
  };
}

/** Rejected records nobody has decided yet, oldest first. */
export async function listOpenRecords(s: DisasterSession, limit = QUEUE_PAGE): Promise<{ total: number; records: RejectedRecord[] }> {
  const total = await s.client.query<{ n: string }>(`SELECT count(*) AS n FROM raw_records r WHERE ${OPEN}`);
  const rows = await s.client.query<RecordRow>(`SELECT ${RECORD_COLUMNS} ${RECORD_FROM} WHERE ${OPEN} ORDER BY r.arrival_no LIMIT $1`, [limit]);
  return { total: Number(total.rows[0]!.n), records: rows.rows.map(toRecord) };
}

/** One raw record with everything a reviewer needs to decide it. Null if it is not in this disaster. */
export async function getRecord(s: DisasterSession, rawRecordId: string): Promise<RecordView | null> {
  const row = await s.client.query<RecordRow & { outcome: RecordOutcome; payload: unknown; payload_text: string | null; purge_after: Date | null }>(
    `SELECT ${RECORD_COLUMNS}, r.outcome, r.payload, r.payload_text, r.purge_after ${RECORD_FROM} WHERE r.id = $1`,
    [rawRecordId],
  );
  const r = row.rows[0];
  if (!r) return null;
  const decision = await s.client.query<DecisionRow>(`SELECT ${DECISION_COLUMNS} FROM review_decisions WHERE raw_record_id = $1`, [rawRecordId]);
  const sameRef = r.source_ref === null
    ? []
    : (await s.client.query<{ id: string; outcome: RecordOutcome; received_at: Date; detail: string; later: boolean; source_modified_at: Date | null; out_of_order: boolean }>(
        `SELECT o.id, o.outcome, o.received_at, o.detail, o.arrival_no > me.arrival_no AND NOT ${sentAgainCopyOf('o', 'me')} AS later, o.source_modified_at, o.out_of_order
           FROM raw_records o, raw_records me
          WHERE me.id = $1 AND o.id <> me.id AND o.disaster_id = me.disaster_id AND o.source_id = me.source_id AND o.source_ref = me.source_ref
          ORDER BY o.arrival_no`,
        [rawRecordId],
      )).rows;
  const unitRow = r.unit_id === null
    ? undefined
    : (await s.client.query<{ status: UnitStatus; address_text: string; bedrooms: number; monthly_rent_cents: number; supplied: boolean }>(
        `SELECT status, address_text, bedrooms, monthly_rent_cents, (source_id = $2 AND source_ref = $3) IS TRUE AS supplied
           FROM units WHERE id = $1`,
        [r.unit_id, r.source_id, r.source_ref],
      )).rows[0];
  const unit: RecordUnit | null = unitRow
    ? {
        status: unitRow.status, addressText: unitRow.address_text, bedrooms: unitRow.bedrooms, monthlyRentCents: unitRow.monthly_rent_cents,
        suppliedByThisRecord: unitRow.supplied, lastStatusChange: (await statusChanges(s, r.unit_id!)).at(-1) ?? null,
      }
    : null;
  const view = toRecord(r);
  // A record set aside as older than one received is not compared with held units: it is applied late or closed, nothing else.
  const open = r.outcome === 'rejected' && !decision.rows[0] && !view.purged && !view.later && !view.outOfOrder;
  const account = open && r.unit_id === null
    ? (await s.client.query<{ entry_account_id: string | null }>('SELECT entry_account_id FROM raw_records WHERE id = $1', [rawRecordId])).rows[0]?.entry_account_id ?? null
    : null;
  return {
    ...view,
    unit,
    accountWaits: account !== null && (await accountMustWait(s, r.source_id, account)),
    candidates: open ? await candidatesOf(s, view, r.payload) : [],
    outcome: r.outcome,
    payload: r.payload,
    payloadText: r.payload_text,
    purgeAfter: r.purge_after,
    decision: decision.rows[0] ? toDecision(decision.rows[0]) : null,
    sameRef: sameRef.map((o) => ({
      id: o.id, outcome: o.outcome, receivedAt: o.received_at, detail: o.detail, later: o.later, sourceModifiedAt: o.source_modified_at, outOfOrder: o.out_of_order,
    })),
  };
}

async function candidatesOf(s: DisasterSession, record: RejectedRecord, payload: unknown): Promise<RecordCandidate[]> {
  const parsed = adapterForFormat(record.format)?.parse(payload);
  if (!parsed?.ok || parsed.kind !== 'listing') return [];
  const listing = parsed.listing;
  if (await findHeldRecord(s, record.sourceId, listing.sourceRef)) return [];
  const standing = (await findCandidates(s, factsOf(record.sourceId, listing, listing.location ?? null, await entryAccountIdOfRecord(s, record.id)))).filter((c) => c.blocking);
  const candidates: RecordCandidate[] = [];
  for (const c of standing) {
    // A withdrawn unit is never joined as it stands: it is relisted first, and what that changes is said there.
    const join = c.status === 'withdrawn'
      ? { changes: [], blocked: 'The unit is withdrawn.' }
      : await previewJoin(s, { sourceId: record.sourceId, receivedAt: record.receivedAt, listing }, c.unitId);
    candidates.push({ ...c, changes: join.changes, joinBlocked: join.blocked });
  }
  return candidates;
}

async function statusChanges(s: DisasterSession, unitId: string): Promise<StatusChange[]> {
  const rows = await s.client.query<{ from_status: UnitStatus | null; to_status: UnitStatus; reason: string; actor: string; at: Date }>(
    'SELECT from_status, to_status, reason, actor, at FROM unit_status_events WHERE unit_id = $1 ORDER BY id',
    [unitId],
  );
  return rows.rows.map((e) => ({ from: e.from_status, to: e.to_status, reason: e.reason, actor: e.actor, at: e.at }));
}

/** Available units no rule could classify, oldest first. They are never matched until a person decides. */
export async function listUndeterminedUnits(s: DisasterSession, limit = QUEUE_PAGE): Promise<{ total: number; units: UndeterminedUnit[] }> {
  const where = `u.program_fit = 'undetermined' AND u.status = 'available'`;
  const total = await s.client.query<{ n: string }>(`SELECT count(*) AS n FROM units u WHERE ${where}`);
  const rows = await s.client.query<{
    id: string; address_text: string; bedrooms: number; monthly_rent_cents: number; fmr_cents: number; property_use: string;
    source_name: string; created_at: Date;
  }>(
    `SELECT u.id, u.address_text, u.bedrooms, u.monthly_rent_cents, u.fmr_cents, u.property_use, ds.name AS source_name, u.created_at
       FROM units u JOIN data_sources ds ON ds.id = u.source_id
      WHERE ${where}
      ORDER BY u.created_at, u.id
      LIMIT $1`,
    [limit],
  );
  return {
    total: Number(total.rows[0]!.n),
    units: rows.rows.map((u) => ({
      id: u.id, addressText: u.address_text, bedrooms: u.bedrooms, monthlyRentCents: u.monthly_rent_cents, fmrCents: u.fmr_cents,
      propertyUse: u.property_use, sourceName: u.source_name, registeredAt: u.created_at,
    })),
  };
}

/** Units paused because a source said they are gone, longest paused first. They are never matched while paused. */
export async function listPausedUnits(s: DisasterSession, limit = QUEUE_PAGE, now = new Date()): Promise<{ total: number; units: PausedUnit[] }> {
  const total = await s.client.query<{ n: string }>(`SELECT count(*) AS n FROM units u WHERE u.status = 'paused'`);
  const rows = await s.client.query<{
    id: string; address_text: string; bedrooms: number; unanswered_gone_at: Date; last_confirmed_at: Date | null;
    gone_sources: string[]; still_offering: number; asked: boolean; no_contact: boolean;
  }>(
    `SELECT u.id, u.address_text, u.bedrooms, u.unanswered_gone_at, u.last_confirmed_at,
            coalesce((SELECT array_agg(DISTINCT ds.name ORDER BY ds.name)
                        FROM unit_sources l JOIN data_sources ds ON ds.id = l.source_id
                       WHERE l.disaster_id = u.disaster_id AND l.unit_id = u.id AND NOT l.offered), '{}') AS gone_sources,
            (SELECT count(*)::int FROM unit_sources l WHERE l.disaster_id = u.disaster_id AND l.unit_id = u.id AND l.offered) AS still_offering,
            EXISTS (SELECT 1 FROM vacancy_requests q
                     WHERE q.disaster_id = u.disaster_id AND q.unit_id = u.id AND q.expires_at > $2
                       AND NOT EXISTS (SELECT 1 FROM vacancy_confirmations c WHERE c.request_id = q.id)
                       AND NOT EXISTS (SELECT 1 FROM vacancy_set_asides a WHERE a.request_id = q.id)) AS asked,
            u.landlord_id IS NULL AS no_contact
       FROM units u
      WHERE u.status = 'paused'
      ORDER BY u.unanswered_gone_at, u.id
      LIMIT $1`,
    [limit, now],
  );
  return {
    total: Number(total.rows[0]!.n),
    units: rows.rows.map((u) => ({
      id: u.id, addressText: u.address_text, bedrooms: u.bedrooms, saidGoneAt: u.unanswered_gone_at, goneSources: u.gone_sources,
      stillOffering: u.still_offering, lastConfirmedAt: u.last_confirmed_at, asked: u.asked, noContact: u.no_contact,
    })),
  };
}

/** One unit with its records and the decisions made about it. Null if it is not in this disaster. */
export async function getUnit(s: DisasterSession, unitId: string): Promise<UnitView | null> {
  const row = await s.client.query<{
    id: string; address_text: string; status: UnitStatus; program_fit: ProgramFit; program_fit_reviewed: boolean; property_use: string;
    bedrooms: number; monthly_rent_cents: number; fmr_cents: number; area_name: string | null; area_year: number | null;
    source_name: string; source_ref: string; lat: number; lon: number; location_source: string; location_check: UnitView['locationCheck']; last_confirmed_at: Date | null; unanswered_gone_at: Date | null;
    created_at: Date; landlord_name: string | null; landlord_email: string | null; landlord_phone: string | null;
    value_origins: Origins;
  }>(
    `SELECT u.id, u.address_text, u.status, u.program_fit, u.program_fit_reviewed, u.property_use, u.bedrooms, u.monthly_rent_cents,
            u.fmr_cents, a.name AS area_name, a.fiscal_year AS area_year, ds.name AS source_name, u.source_ref,
            ST_Y(u.location) AS lat, ST_X(u.location) AS lon, u.location_source, u.location_check, u.last_confirmed_at, u.unanswered_gone_at, u.created_at,
            l.display_name AS landlord_name, l.email AS landlord_email, l.phone AS landlord_phone, u.value_origins
       FROM units u
       JOIN data_sources ds ON ds.id = u.source_id
       LEFT JOIN fmr_areas a ON a.id = u.fmr_area_id
       LEFT JOIN landlords l ON l.id = u.landlord_id
      WHERE u.id = $1`,
    [unitId],
  );
  const u = row.rows[0];
  if (!u) return null;
  const records = await s.client.query<{ id: string; outcome: RecordOutcome; received_at: Date; source_name: string; detail: string }>(
    `SELECT r.id, r.outcome, r.received_at, ds.name AS source_name, r.detail
       FROM raw_records r JOIN data_sources ds ON ds.id = r.source_id
      WHERE r.unit_id = $1
      ORDER BY r.arrival_no`,
    [unitId],
  );
  // A decision that a record is a different unit names no unit itself: the units it was said not to be are kept apart.
  const decisions = await s.client.query<DecisionRow>(
    `SELECT ${DECISION_COLUMNS} FROM review_decisions
      WHERE unit_id = $1
         OR (decision = 'different_unit' AND raw_record_id IN (SELECT raw_record_id FROM unit_distinctions WHERE unit_id = $1))
      ORDER BY id`,
    [unitId],
  );
  const links = await s.client.query<{
    source_id: string; source_name: string; source_class: SourceClass; source_ref: string; registered: boolean; offered: boolean;
    first_seen_at: Date; last_seen_active_at: Date; last_said_gone_at: Date | null; stated_at: Date | null; stated_raw_record_id: string | null;
    bedrooms: number | null; rent: number | null; bathrooms: number | null; living_area: number | null;
  }>(
    `SELECT l.source_id, ds.name AS source_name, ds.source_class, l.source_ref,
            (u.source_id = l.source_id AND u.source_ref = l.source_ref) AS registered, l.offered,
            l.first_seen_at, l.last_seen_active_at, l.last_said_gone_at, l.stated_at, l.stated_raw_record_id,
            (l.stated ->> 'bedrooms')::int AS bedrooms, (l.stated ->> 'monthlyRentCents')::int AS rent,
            (l.stated #>> '{details,bathrooms}')::float8 AS bathrooms, (l.stated #>> '{details,livingAreaSqft}')::int AS living_area
       FROM unit_sources l
       JOIN data_sources ds ON ds.id = l.source_id
       JOIN units u ON u.disaster_id = l.disaster_id AND u.id = l.unit_id
      WHERE l.unit_id = $1
      ORDER BY registered DESC, l.first_seen_at, l.source_id, l.source_ref`,
    [unitId],
  );
  const sourceNames = new Map(links.rows.map((l) => [l.source_id, l.source_name]));
  const origins: Record<string, ValueOrigin> = {};
  for (const [field, o] of Object.entries(u.value_origins)) {
    // A value outlives its link's source name only if the link is gone: a reviewer separated the record from the unit.
    origins[field] = { sourceName: sourceNames.get(o.sourceId) ?? 'a source no longer linked', sourceRef: o.sourceRef, rawRecordId: o.rawRecordId, at: new Date(o.at) };
  }
  const apart = (rent: number) => Math.abs(rent - u.monthly_rent_cents) > DEFAULT_MERGE_POLICY.rentNoteTolerance * Math.max(rent, u.monthly_rent_cents);
  return {
    id: u.id, addressText: u.address_text, status: u.status, programFit: u.program_fit, programFitReviewed: u.program_fit_reviewed,
    propertyUse: u.property_use, bedrooms: u.bedrooms, monthlyRentCents: u.monthly_rent_cents, fmrCents: u.fmr_cents,
    fmrArea: u.area_name !== null && u.area_year !== null ? { name: u.area_name, fiscalYear: u.area_year } : null,
    sourceName: u.source_name, sourceRef: u.source_ref, location: { lat: u.lat, lon: u.lon }, locationSource: u.location_source,
    locationCheck: u.location_check ? { result: u.location_check.result, basis: u.location_check.basis, metersFromAddress: u.location_check.metersFromAddress ?? null, street: u.location_check.street ?? null } : null,
    lastConfirmedAt: u.last_confirmed_at, unansweredGoneAt: u.unanswered_gone_at, registeredAt: u.created_at,
    landlord: u.landlord_name !== null ? { displayName: u.landlord_name, email: u.landlord_email, phone: u.landlord_phone } : null,
    links: links.rows.map((l) => ({
      sourceId: l.source_id, sourceName: l.source_name, sourceClass: l.source_class, sourceRef: l.source_ref, registered: l.registered, offered: l.offered,
      firstSeenAt: l.first_seen_at, lastSeenActiveAt: l.last_seen_active_at, lastSaidGoneAt: l.last_said_gone_at,
      stated: l.bedrooms !== null && l.rent !== null
        ? { bedrooms: l.bedrooms, monthlyRentCents: l.rent, bathrooms: l.bathrooms, livingAreaSqft: l.living_area }
        : null,
      statedAt: l.stated_at, statedRecordId: l.stated_raw_record_id, rentApart: l.rent !== null && apart(l.rent),
    })),
    origins,
    statusChanges: await statusChanges(s, unitId),
    records: records.rows.map((r) => ({ id: r.id, outcome: r.outcome, receivedAt: r.received_at, sourceName: r.source_name, detail: r.detail })),
    decisions: decisions.rows.map(toDecision),
    keptApartFrom: (await s.client.query<{ id: string; address_text: string; status: UnitStatus }>(
      `SELECT DISTINCT o.id, o.address_text, o.status
         FROM unit_sources l
         JOIN unit_distinctions d ON d.source_id = l.source_id AND d.source_ref = l.source_ref AND d.unit_id <> l.unit_id
         JOIN units o ON o.id = d.unit_id
        WHERE l.unit_id = $1
          AND NOT EXISTS (SELECT 1 FROM unit_distinction_withdrawals w WHERE w.distinction_id = d.id)
        ORDER BY o.id`,
      [unitId],
    )).rows.map((r) => ({ id: r.id, addressText: r.address_text, status: r.status })),
    mergedInto: (await s.client.query<{ into_unit_id: string }>('SELECT into_unit_id FROM unit_merges WHERE from_unit_id = $1', [unitId])).rows[0]?.into_unit_id ?? null,
    mergedFrom: (await s.client.query<{ from_unit_id: string }>('SELECT from_unit_id FROM unit_merges WHERE into_unit_id = $1 ORDER BY id', [unitId])).rows.map((r) => r.from_unit_id),
  };
}

/** The latest decisions in this disaster, newest first. */
export async function listRecentDecisions(s: DisasterSession, limit = QUEUE_PAGE): Promise<Decision[]> {
  const rows = await s.client.query<DecisionRow>(`SELECT ${DECISION_COLUMNS} FROM review_decisions ORDER BY id DESC LIMIT $1`, [limit]);
  return rows.rows.map(toDecision);
}

/** The disaster this session is bound to, for the page heading. */
export async function getDisaster(s: DisasterSession): Promise<{ declarationNumber: string; name: string }> {
  const row = await s.client.query<{ declaration_number: string; name: string }>('SELECT declaration_number, name FROM disasters WHERE id = $1', [s.disasterId]);
  if (!row.rows[0]) throw new Error(`disaster ${s.disasterId} not found`);
  return { declarationNumber: row.rows[0].declaration_number, name: row.rows[0].name };
}
