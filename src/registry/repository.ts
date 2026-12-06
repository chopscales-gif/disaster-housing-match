import { createHash } from 'node:crypto';
import type pg from 'pg';
import { z } from 'zod';
import { assertCalendarDay, assertTimeZone, type DisasterCalendar } from '../domain/calendar.js';
import { detailsSchema, NO_DETAILS } from '../domain/details.js';
import type { MatchingPolicy } from '../domain/policy.js';
import { canTransition } from '../domain/status.js';
import {
  ACCESSIBILITY_FEATURES,
  ANCHOR_KINDS,
  EVIDENCE_LEVELS,
  PET_TYPES,
  PROGRAM_FITS,
  RENT_APPROVALS,
  UNIT_STATUSES,
  type Household,
  type ProgramFit,
  type Unit,
  type UnitStatus,
} from '../domain/types.js';
import { pairsNeedingTimes, runMatch, type DeclinedPair, type MatchRun } from '../matching/engine.js';
import type { SchoolDistricts } from '../matching/schools.js';
import type { DriveTimes } from '../matching/travel.js';
import { driveTimesFor } from '../routing/drive-times.js';
import type { Router } from '../routing/osrm.js';
import { schoolDistrictsFor, type DistrictLookup } from '../schools/districts.js';
import { deriveMaster, fixedForm, orderedOrigins, SOURCE_CLASSES, type Link, type Origins, type SourceClass } from './master.js';

const point = z.object({ lat: z.number().min(-90).max(90), lon: z.number().min(-180).max(180) });
const finding = z.object({ present: z.boolean(), evidence: z.enum(EVIDENCE_LEVELS) });

const addressParts = z.object({
  line1: z.string().min(1),
  unit: z.string().min(1).nullable(),
  city: z.string().min(1),
  state: z.string().regex(/^[A-Z]{2}$/),
  postalCode: z.string().regex(/^\d{5}(-\d{4})?$/),
});

export const newUnitSchema = z.object({
  sourceId: z.uuid(),
  sourceRef: z.string().min(1),
  addressText: z.string().min(1),
  location: point,
  bedrooms: z.number().int().min(0).max(20),
  monthlyRentCents: z.number().int().positive(),
  fmrCents: z.number().int().positive(),
  /** The Fair Market Rent area the limit was read from. Set by intake. */
  fmrAreaId: z.uuid().optional(),
  petsAllowed: z.array(z.enum(PET_TYPES)),
  accessibility: z.partialRecord(z.enum(ACCESSIBILITY_FEATURES), finding),
  programFit: z.enum(PROGRAM_FITS),
  rentApprovalGranted: z.enum(RENT_APPROVALS),
  /** Set by intake. Left out for units entered another way. */
  addressKey: z.string().min(1).optional(),
  propertyUse: z.enum(['vacation_rental', 'corporate_housing', 'second_home', 'general_rental', 'unknown']).optional(),
  landlordId: z.uuid().optional(),
  /** The account that entered the unit, for an owner-entry source (see intake/store.ts findOrCreateEntryAccount). */
  entryAccountId: z.uuid().optional(),
  /** Present only when the location was worked out from the address instead of arriving with the record. */
  geocode: z
    .object({
      rating: z.number().int().min(0),
      matchedAddress: z.string().min(1),
      data: z.string().min(1),
      /** The acceptance rules the match passed. */
      policy: z.record(z.string(), z.unknown()),
    })
    .optional(),
  /** True when a reviewer gave the location by hand, because the record had none and the address could not be placed. */
  placedByReviewer: z.boolean().optional(),
  /**
   * What checking the record's own location against its address found (see
   * intake/geocoding/location-check.ts). Only for a location that came with
   * the record, and never one in doubt. Left out when it was not checked.
   */
  locationCheck: z.looseObject({
    result: z.enum(['agrees', 'unconfirmed']),
    basis: z.enum(['address', 'street', 'state']),
    policyVersion: z.string().min(1),
  }).optional(),
  /** The address in parts. Set by intake. */
  address: addressParts.optional(),
  /** The converted listing, kept only for sources that allow it. */
  listing: z.record(z.string(), z.unknown()).optional(),
  /** What the listing says beyond the facts above. Left out means nothing was stated. */
  details: detailsSchema.optional(),
  /** What the source sent that intake has no field for, kept only for sources that allow it. */
  sourceExtra: z.record(z.string(), z.unknown()).optional(),
  /** The stored record the unit is registered from. Set by intake. Left out for units entered another way. */
  rawRecordId: z.uuid().optional(),
  /** When that record was received. Left out means now. */
  statedAt: z.date().optional(),
});
export type NewUnit = z.infer<typeof newUnitSchema>;

/** What a record from one of a unit's sources may change about it, and the column each lives in. */
const CHANGE_COLUMNS = {
  addressText: 'address_text',
  bedrooms: 'bedrooms',
  monthlyRentCents: 'monthly_rent_cents',
  fmrCents: 'fmr_cents',
  fmrAreaId: 'fmr_area_id',
  petsAllowed: 'pets_allowed',
  accessibility: 'accessibility',
  propertyUse: 'property_use',
  programFit: 'program_fit',
  rentApprovalGranted: 'rent_approval_granted',
  landlordId: 'landlord_id',
  bathrooms: 'bathrooms',
  livingAreaSqft: 'living_area_sqft',
  availableFrom: 'available_from',
  minLeaseMonths: 'min_lease_months',
  furnished: 'furnished',
  utilitiesIncluded: 'utilities_included',
  parkingSpaces: 'parking_spaces',
  floorLevel: 'floor_level',
  propertyType: 'property_type',
  yearBuilt: 'year_built',
} as const;
export type UnitChangeField = keyof typeof CHANGE_COLUMNS;

export interface UnitChange {
  field: UnitChangeField;
  from: unknown;
  to: unknown;
}

export const newHouseholdSchema = z.object({
  caseId: z.string().min(1),
  householdSize: z.number().int().min(1).max(30),
  requiredAccessibility: z.array(z.enum(ACCESSIBILITY_FEATURES)),
  pets: z.array(z.enum(PET_TYPES)),
  anchors: z.array(z.object({ kind: z.enum(ANCHOR_KINDS), location: point })),
  priorityTier: z.number().int(),
  registeredAt: z.date(),
});
export type NewHousehold = z.infer<typeof newHouseholdSchema>;

export interface Box {
  minLat: number;
  maxLat: number;
  minLon: number;
  maxLon: number;
}

export function boxWkt(box: Box): string {
  const { minLat, maxLat, minLon, maxLon } = box;
  for (const n of [minLat, maxLat, minLon, maxLon]) {
    if (!Number.isFinite(n)) throw new Error('box coordinates must be finite numbers');
  }
  return `MULTIPOLYGON(((${minLon} ${minLat}, ${maxLon} ${minLat}, ${maxLon} ${maxLat}, ${minLon} ${maxLat}, ${minLon} ${minLat})))`;
}

/**
 * Administrative setup, run as the database owner. Not available to the application role.
 *
 * `timeZone` is the zone the disaster's days are counted in (an IANA region
 * and place, for example America/Denver) and `declaredOn` the day it was
 * declared (YYYY-MM-DD). Matching reads both (src/domain/calendar.ts).
 */
export async function createDisaster(
  pool: pg.Pool,
  input: { declarationNumber: string; name: string; declaredArea: Box; commutePerimeter: Box; timeZone: string; declaredOn: string },
): Promise<string> {
  assertTimeZone(input.timeZone);
  assertCalendarDay(input.declaredOn);
  const result = await pool.query<{ id: string }>(
    `INSERT INTO disasters (declaration_number, name, declared_area, commute_perimeter, time_zone, declared_on)
     VALUES ($1, $2, ST_GeomFromText($3, 4326), ST_GeomFromText($4, 4326), $5, $6::date) RETURNING id`,
    [input.declarationNumber, input.name, boxWkt(input.declaredArea), boxWkt(input.commutePerimeter), input.timeZone, input.declaredOn],
  );
  return result.rows[0]!.id;
}

/**
 * Sets or corrects a disaster's time zone and declaration day. Administrative,
 * run as the database owner. Both are always given: the calendar is set whole.
 *
 * Matching counts days by these, so a change is written to the audit log with
 * what it was, what it is now, who changed it and why. Runs already stored
 * keep the calendar they were made with. Returns what the calendar was.
 */
export async function setDisasterCalendar(
  pool: pg.Pool,
  input: { declarationNumber: string; timeZone: string; declaredOn: string; actor: string; reason: string },
): Promise<{ disasterId: string; was: DisasterCalendar; changed: boolean }> {
  assertTimeZone(input.timeZone);
  assertCalendarDay(input.declaredOn);
  const actor = input.actor.trim();
  const reason = input.reason.trim();
  if (!actor) throw new Error('who is setting the calendar is required');
  if (!reason) throw new Error('the reason for setting the calendar is required');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const found = await client.query<{ id: string; time_zone: string | null; declared_on: string | null }>(
      'SELECT id, time_zone, declared_on::text AS declared_on FROM disasters WHERE declaration_number = $1 FOR UPDATE', [input.declarationNumber]);
    const row = found.rows[0];
    if (!row) throw new Error(`No disaster with declaration number ${input.declarationNumber}.`);
    const was: DisasterCalendar = { timeZone: row.time_zone, declaredOn: row.declared_on };
    const changed = was.timeZone !== input.timeZone || was.declaredOn !== input.declaredOn;
    if (changed) {
      await client.query('UPDATE disasters SET time_zone = $2, declared_on = $3::date WHERE id = $1', [row.id, input.timeZone, input.declaredOn]);
      await client.query(
        `INSERT INTO audit_log (disaster_id, actor, action, entity, entity_id, detail) VALUES ($1::uuid, $2, 'disaster.calendar_set', 'disaster', $1::text, $3)`,
        [row.id, actor, JSON.stringify({ from: was, to: { timeZone: input.timeZone, declaredOn: input.declaredOn }, reason })],
      );
    }
    await client.query('COMMIT');
    return { disasterId: row.id, was, changed };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/** Administrative setup, run as the database owner. */
export async function createDataSource(
  pool: pg.Pool,
  input: {
    name: string;
    kind: 'landlord_entry' | 'fema_property_finder' | 'licensed_feed' | 'synthetic' | 'manager_api';
    /**
     * What kind of source this is when its word is weighed against another
     * source's (see master.ts). An entry form is always owner_entry. For a feed
     * it follows from the licence: say what the feed is, and if that is not
     * known, rental_data_api, which is trusted least.
     */
    sourceClass: SourceClass;
    licenceReference?: string;
    /** How long raw payloads from this source may be kept. Leave out if no limit was agreed. */
    rawRetentionDays?: number;
    /** Whether our converted copy of each listing may be kept with the unit. A feed's licence decides. Default no. */
    keepConvertedListing?: boolean;
    /** Owner entry only: a new account's units wait until a reviewer vouches for the account (migration 027). Default no. */
    newAccountsWait?: boolean;
  },
): Promise<string> {
  if (!SOURCE_CLASSES.includes(input.sourceClass)) throw new Error(`unknown source class: ${String(input.sourceClass)}`);
  if (input.newAccountsWait && input.sourceClass !== 'owner_entry') throw new Error('only a source people enter units into has accounts to wait');
  const result = await pool.query<{ id: string }>(
    `INSERT INTO data_sources (name, kind, licence_reference, raw_retention_days, keep_converted_listing, source_class, new_accounts_wait)
     VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
    [input.name, input.kind, input.licenceReference ?? null, input.rawRetentionDays ?? null, input.keepConvertedListing ?? false, input.sourceClass, input.newAccountsWait ?? false],
  );
  return result.rows[0]!.id;
}

/** Everything the application does goes through one of these, bound to one disaster and one actor. */
export interface DisasterSession {
  client: pg.PoolClient;
  disasterId: string;
  actor: string;
}

/**
 * Runs `work` in a transaction as the restricted application role, scoped to
 * one disaster. Row-level security then hides every other disaster's rows.
 */
export async function withDisaster<T>(
  pool: pg.Pool,
  disasterId: string,
  actor: string,
  work: (session: DisasterSession) => Promise<T>,
): Promise<T> {
  if (!z.uuid().safeParse(disasterId).success) throw new Error('disasterId must be a UUID');
  if (!actor.trim()) throw new Error('actor is required');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SET LOCAL ROLE dlth_app');
    await client.query("SELECT set_config('app.disaster_id', $1, true)", [disasterId]);
    const result = await work({ client, disasterId, actor });
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export async function audit(s: DisasterSession, action: string, entity: string, entityId: string, detail: object = {}): Promise<void> {
  await s.client.query(
    'INSERT INTO audit_log (disaster_id, actor, action, entity, entity_id, detail) VALUES ($1, $2, $3, $4, $5, $6)',
    [s.disasterId, s.actor, action, entity, entityId, JSON.stringify(detail)],
  );
}

/**
 * Adds a unit, or returns the existing one if this source already supplied it.
 *
 * The record the unit is registered from becomes its first link, holding what
 * that source says, and every value the unit starts with is recorded as coming
 * from it (see master.ts).
 */
export async function registerUnit(s: DisasterSession, input: NewUnit): Promise<{ id: string; created: boolean }> {
  const u = newUnitSchema.parse(input);
  if (u.geocode && u.placedByReviewer) throw new Error('a location is either worked out from the address or given by a reviewer, not both');
  if (u.locationCheck && (u.geocode || u.placedByReviewer)) throw new Error('only a location that came with the record carries a check against its address');
  const stated = fixedForm({
    address: u.address ?? null, addressText: u.addressText, bedrooms: u.bedrooms, monthlyRentCents: u.monthlyRentCents,
    petsAllowed: u.petsAllowed, accessibility: u.accessibility, propertyUse: u.propertyUse ?? 'unknown', details: u.details ?? NO_DETAILS,
  });
  const statedAt = u.statedAt ?? new Date();
  const link: Link = {
    sourceId: u.sourceId, sourceRef: u.sourceRef,
    // With one link there is nothing to weigh, so the class decides nothing here.
    sourceClass: 'owner_entry',
    registered: true, active: true, stated, statedAt, rawRecordId: u.rawRecordId ?? null, landlordId: u.landlordId ?? null,
  };
  const master = deriveMaster([link], { addressText: u.addressText, address: u.address ?? null, accessibility: {}, landlordId: null, origins: {} })!;
  const d = master.details;
  const inserted = await s.client.query<{ id: string }>(
    `INSERT INTO units (disaster_id, source_id, source_ref, address_text, location, bedrooms, monthly_rent_cents,
                        fmr_cents, pets_allowed, accessibility, program_fit, rent_approval_granted,
                        address_key, property_use, landlord_id,
                        location_source, geocode_rating, geocode_matched_address, geocode_data, geocode_policy,
                        address_line1, address_unit, city, state, postal_code, listing,
                        bathrooms, living_area_sqft, available_from, min_lease_months, furnished, utilities_included,
                        parking_spaces, floor_level, property_type, year_built, source_extra, fmr_area_id, value_origins, location_check)
     VALUES ($1, $2, $3, $4, ST_SetSRID(ST_MakePoint($5, $6), 4326), $7, $8, $9, $10, $11, $12, $13, $14, $15, $16,
             $17, $18, $19, $20, $21, $22, $23, $24, $25, $26, $27,
             $28, $29, $30, $31, $32, $33, $34, $35, $36, $37, $38, $39, $40, $41)
     ON CONFLICT (disaster_id, source_id, source_ref) WHERE merged_into IS NULL DO NOTHING
     RETURNING id`,
    [
      s.disasterId, u.sourceId, u.sourceRef, u.addressText, u.location.lon, u.location.lat, u.bedrooms,
      u.monthlyRentCents, u.fmrCents, master.petsAllowed, JSON.stringify(master.accessibility), u.programFit, u.rentApprovalGranted,
      u.addressKey ?? null, u.propertyUse ?? 'unknown', u.landlordId ?? null,
      u.geocode ? 'geocoded' : u.placedByReviewer ? 'reviewer_placed' : 'source_supplied', u.geocode?.rating ?? null, u.geocode?.matchedAddress ?? null, u.geocode?.data ?? null,
      u.geocode ? JSON.stringify(u.geocode.policy) : null,
      u.address?.line1 ?? null, u.address?.unit ?? null, u.address?.city ?? null, u.address?.state ?? null, u.address?.postalCode ?? null,
      u.listing ? JSON.stringify(u.listing) : null,
      d.bathrooms, d.livingAreaSqft, d.availableFrom, d.minLeaseMonths, d.furnished, d.utilitiesIncluded,
      d.parkingSpaces, d.floorLevel, d.propertyType, d.yearBuilt,
      u.sourceExtra ? JSON.stringify(u.sourceExtra) : null,
      u.fmrAreaId ?? null,
      JSON.stringify(orderedOrigins(master.origins)),
      u.locationCheck ? JSON.stringify(u.locationCheck) : null,
    ],
  );
  if (inserted.rows[0]) {
    const id = inserted.rows[0].id;
    await s.client.query(
      `INSERT INTO unit_sources (disaster_id, unit_id, source_id, source_ref, stated, stated_at, stated_raw_record_id, landlord_id, first_seen_at, last_seen_active_at, address_key, entry_account_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $6, $6, $9, $10)`,
      [s.disasterId, id, u.sourceId, u.sourceRef, JSON.stringify(stated), statedAt, u.rawRecordId ?? null, u.landlordId ?? null, u.addressKey ?? null, u.entryAccountId ?? null],
    );
    await s.client.query(
      `INSERT INTO unit_status_events (disaster_id, unit_id, from_status, to_status, reason, actor)
       VALUES ($1, $2, NULL, 'available', 'registered', $3)`,
      [s.disasterId, id, s.actor],
    );
    await audit(s, 'unit.registered', 'unit', id, { sourceId: u.sourceId, sourceRef: u.sourceRef });
    return { id, created: true };
  }
  const existing = await s.client.query<{ id: string }>(
    'SELECT id FROM units WHERE disaster_id = $1 AND source_id = $2 AND source_ref = $3 AND merged_into IS NULL',
    [s.disasterId, u.sourceId, u.sourceRef],
  );
  return { id: existing.rows[0]!.id, created: false };
}

interface LockedUnit {
  status: UnitStatus;
  /** When a source last said the unit is gone, if nobody has answered that yet. */
  unansweredGoneAt: Date | null;
  lastConfirmedAt: Date | null;
}

async function lockUnit(s: DisasterSession, unitId: string): Promise<LockedUnit> {
  const row = await s.client.query<{ status: UnitStatus; unanswered_gone_at: Date | null; last_confirmed_at: Date | null }>(
    'SELECT status, unanswered_gone_at, last_confirmed_at FROM units WHERE id = $1 FOR UPDATE',
    [unitId],
  );
  const unit = row.rows[0];
  if (!unit) throw new Error(`unit ${unitId} not found in this disaster`);
  return { status: unit.status, unansweredGoneAt: unit.unanswered_gone_at, lastConfirmedAt: unit.last_confirmed_at };
}

async function writeStatus(s: DisasterSession, unitId: string, from: UnitStatus, to: UnitStatus, reason: string): Promise<void> {
  await s.client.query(
    'INSERT INTO unit_status_events (disaster_id, unit_id, from_status, to_status, reason, actor) VALUES ($1, $2, $3, $4, $5, $6)',
    [s.disasterId, unitId, from, to, reason, s.actor],
  );
  await audit(s, 'unit.status_changed', 'unit', unitId, { from, to, reason });
}

/**
 * Changes a unit's status and returns the status it actually reached.
 *
 * That is `to`, with one exception. A held or leased unit coming back on offer
 * while a source's "gone" is still unanswered does not become available: it is
 * paused, and the reason says so. The source spoke while a household had the
 * unit, which is ordinary, and the question was put off until now.
 *
 * A paused or withdrawn unit made available has had the question answered by
 * whoever is making it available, so the unanswered "gone" is cleared. Nothing
 * pauses a unit through this function: that takes a source's word (see
 * recordSaidGone).
 *
 * A unit withdrawn while it is held or leased takes its placement with it: the
 * placement is closed as `unit_withdrawn`, which puts the household back among
 * those waiting. Every other change to a held or leased unit belongs to the
 * placement (src/placement/placements.ts), which changes both together. A
 * change made here that leaves an open placement disagreeing with its unit is
 * refused by the database when the transaction ends (migration 021).
 */
export async function changeUnitStatus(s: DisasterSession, unitId: string, to: UnitStatus, reason: string): Promise<UnitStatus> {
  if (!UNIT_STATUSES.includes(to)) throw new Error(`unknown status: ${to}`);
  if (!reason) throw new Error('a reason is required for every status change');
  if (to === 'paused') throw new Error('a unit is paused only by a source saying it is gone');
  const { status: from, unansweredGoneAt } = await lockUnit(s, unitId);
  if (!canTransition(from, to)) throw new Error(`unit ${unitId} cannot go from ${from} to ${to}`);
  const putOff = to === 'available' && (from === 'held' || from === 'leased') && unansweredGoneAt !== null;
  const reached: UnitStatus = putOff ? 'paused' : to;
  await s.client.query(
    `UPDATE units SET status = $1, unanswered_gone_at = CASE WHEN $1 = 'available' THEN NULL ELSE unanswered_gone_at END, updated_at = now()
      WHERE id = $2`,
    [reached, unitId],
  );
  await writeStatus(s, unitId, from, reached, putOff
    ? `${reason} (paused, not available: a source said the unit was gone on ${unansweredGoneAt.toISOString()} and nobody has answered that)`
    : reason);
  if (reached === 'withdrawn' && (from === 'held' || from === 'leased')) await closePlacementOfWithdrawnUnit(s, unitId, reason);
  return reached;
}

/** The unit was withdrawn under a hold or a lease. Closes the placement, if there is one, and says why. */
async function closePlacementOfWithdrawnUnit(s: DisasterSession, unitId: string, reason: string): Promise<void> {
  const closed = await s.client.query<{ id: string; was: string; case_id: string; closed_at: Date }>(
    `WITH open AS (SELECT id, state FROM placements WHERE unit_id = $1 AND state IN ('held', 'leased') FOR UPDATE)
     UPDATE placements p SET state = 'unit_withdrawn', closed_at = now()
       FROM open WHERE p.id = open.id
     RETURNING p.id, open.state AS was, p.case_id, p.closed_at`,
    [unitId],
  );
  for (const row of closed.rows) {
    const why = `the unit was withdrawn: ${reason}`;
    await s.client.query(
      `INSERT INTO placement_events (disaster_id, placement_id, from_state, to_state, reason, actor, at) VALUES ($1, $2, $3, 'unit_withdrawn', $4, $5, $6)`,
      [s.disasterId, row.id, row.was, why.slice(0, 2000), s.actor, row.closed_at],
    );
    await audit(s, 'placement.unit_withdrawn', 'placement', row.id, { caseId: row.case_id, unitId, from: row.was, reason });
  }
}

/**
 * A source has said the unit is gone, at `saidAt` (when its record was
 * received). Returns the unit's status afterwards and whether its owner or
 * manager had already answered.
 *
 *   - Withdrawn: nothing to do.
 *   - The owner or manager confirmed the unit vacant after `saidAt`: the
 *     question is already answered and nothing changes. This happens when an
 *     old record is run again in review.
 *   - Available: the unit is paused.
 *   - Paused, held or leased: the status stays, and the time of the latest
 *     unanswered "gone" moves forward. A held or leased unit is paused when it
 *     would next come back on offer (see changeUnitStatus).
 *
 * The caller has recorded the source's word on its link. This function decides
 * only what that word does to the unit.
 */
export async function recordSaidGone(
  s: DisasterSession,
  unitId: string,
  saidAt: Date,
  reason: string,
): Promise<{ status: UnitStatus; answered: boolean }> {
  if (!reason) throw new Error('a reason is required to record that a source said a unit is gone');
  const unit = await lockUnit(s, unitId);
  if (unit.status === 'withdrawn') return { status: 'withdrawn', answered: false };
  if (unit.lastConfirmedAt !== null && unit.lastConfirmedAt > saidAt) return { status: unit.status, answered: true };
  const reached: UnitStatus = unit.status === 'available' ? 'paused' : unit.status;
  await s.client.query(
    'UPDATE units SET status = $1, unanswered_gone_at = GREATEST(coalesce(unanswered_gone_at, $2), $2), updated_at = now() WHERE id = $3',
    [reached, saidAt, unitId],
  );
  if (reached !== unit.status) await writeStatus(s, unitId, unit.status, reached, reason);
  else await audit(s, 'unit.said_gone_unanswered', 'unit', unitId, { status: unit.status, saidAt: saidAt.toISOString(), reason });
  return { status: reached, answered: false };
}

/**
 * A person sets which program a unit fits. Only an available unit: a unit that
 * is held or leased has a household depending on what was decided before.
 * From then on a record from the source does not change the program fit.
 */
export async function decideProgramFit(
  s: DisasterSession,
  unitId: string,
  to: Exclude<ProgramFit, 'undetermined'>,
  reason: string,
): Promise<{ from: ProgramFit }> {
  if (to !== 'direct_lease' && to !== 'rental_assistance_referral') throw new Error(`a reviewer cannot set program fit to ${String(to)}`);
  if (!reason.trim()) throw new Error('a reason is required to set the program fit');
  const row = await s.client.query<{ status: UnitStatus; program_fit: ProgramFit }>(
    'SELECT status, program_fit FROM units WHERE id = $1 FOR UPDATE',
    [unitId],
  );
  const unit = row.rows[0];
  if (!unit) throw new Error(`unit ${unitId} not found in this disaster`);
  if (unit.status !== 'available') throw new Error(`unit ${unitId} is ${unit.status}: program fit can only be set while a unit is available`);
  if (unit.program_fit === to) throw new Error(`unit ${unitId} is already ${to}`);
  await s.client.query('UPDATE units SET program_fit = $1, program_fit_reviewed = true, updated_at = now() WHERE id = $2', [to, unitId]);
  await audit(s, 'unit.program_fit_decided', 'unit', unitId, { from: unit.program_fit, to, reason });
  return { from: unit.program_fit };
}

/**
 * Applies what a record from one of a unit's sources changed about it, and
 * keeps one history row per field with the value before and after. The caller
 * has already decided the changes may be applied and has locked the unit.
 */
export async function updateUnitFromSource(
  s: DisasterSession,
  input: {
    unitId: string;
    sourceId: string;
    /** The stored raw record that carried the changes. */
    rawRecordId: string;
    /** When the source's record was received. */
    changedAt: Date;
    changes: readonly UnitChange[];
  },
): Promise<void> {
  if (input.changes.length === 0) throw new Error('no changes to apply');
  const sets: string[] = [];
  const values: unknown[] = [];
  const set = (column: string, value: unknown, cast = '') => {
    values.push(value);
    sets.push(`${column} = $${values.length}${cast}`);
  };
  for (const change of input.changes) {
    const column = Object.hasOwn(CHANGE_COLUMNS, change.field) ? CHANGE_COLUMNS[change.field] : undefined;
    if (!column) throw new Error(`a source may not change ${String(change.field)}`);
    if (change.field === 'accessibility') set(column, JSON.stringify(change.to), '::jsonb');
    else set(column, change.to);
  }
  values.push(input.unitId);
  const updated = await s.client.query(`UPDATE units SET ${sets.join(', ')}, updated_at = now() WHERE id = $${values.length}`, values);
  if (updated.rowCount !== 1) throw new Error(`unit ${input.unitId} not found in this disaster`);

  await s.client.query(
    `INSERT INTO unit_changes (disaster_id, unit_id, source_id, raw_record_id, field, old_value, new_value, changed_at, actor)
     SELECT $1, $2, $3, $4, c.field, c.old_value, c.new_value, $5, $6
       FROM jsonb_to_recordset($7::jsonb) AS c(n int, field text, old_value jsonb, new_value jsonb)
      ORDER BY c.n`,
    [
      s.disasterId, input.unitId, input.sourceId, input.rawRecordId, input.changedAt, s.actor,
      JSON.stringify(input.changes.map((c, n) => ({ n, field: c.field, old_value: c.from ?? null, new_value: c.to ?? null }))),
    ],
  );
  await audit(s, 'unit.updated_from_source', 'unit', input.unitId, {
    sourceId: input.sourceId, rawRecordId: input.rawRecordId, fields: input.changes.map((c) => c.field),
  });
}

/**
 * Records which link each of a unit's values now comes from, and the unit's
 * address in parts. Neither is a change to the unit: a value can stay the same
 * while the source standing behind it changes, and the address in parts only
 * follows the address line, which has its own history. The caller has locked
 * the unit. An address of null leaves the parts as they are.
 */
export async function saveValueOrigins(
  s: DisasterSession,
  unitId: string,
  origins: Origins,
  address: z.infer<typeof addressParts> | null,
): Promise<void> {
  const a = address ? addressParts.parse(address) : null;
  const updated = await s.client.query(
    `UPDATE units
        SET value_origins = $2::jsonb,
            address_line1 = CASE WHEN $3 THEN $4 ELSE address_line1 END,
            address_unit  = CASE WHEN $3 THEN $5 ELSE address_unit END,
            city          = CASE WHEN $3 THEN $6 ELSE city END,
            state         = CASE WHEN $3 THEN $7 ELSE state END,
            postal_code   = CASE WHEN $3 THEN $8 ELSE postal_code END
      WHERE id = $1`,
    [unitId, JSON.stringify(orderedOrigins(origins)), a !== null, a?.line1 ?? null, a?.unit ?? null, a?.city ?? null, a?.state ?? null, a?.postalCode ?? null],
  );
  if (updated.rowCount !== 1) throw new Error(`unit ${unitId} not found in this disaster`);
}

/**
 * Records the landlord's answer and returns the unit's status afterwards.
 *
 * "Still vacant" dated after a source's unanswered "gone" answers it: a paused
 * unit goes back on offer, and a held unit will not be paused when its hold
 * ends. An answer dated at or before the source's word does not: the source
 * spoke later. A leased unit's question stays open, since "vacant" and
 * "leased" cannot both be true and a person has to look.
 *
 * "No longer vacant" withdraws an available, paused or held unit.
 */
export async function recordVacancyConfirmation(
  s: DisasterSession,
  input: {
    unitId: string; stillVacant: boolean; channel: 'text' | 'email' | 'portal' | 'phone'; confirmedAt: Date;
    /** The request this answers. */
    requestId?: number;
    /**
     * The record the confirmation arrived in. It need not be stored yet: the
     * database checks it when the transaction ends. A confirmation names its
     * record so that it can be set aside if the record is later taken off the
     * unit (see intake unlinkRecord).
     */
    rawRecordId?: string;
    /** The delivery whose link the answer was given on (migration 026). Only with requestId. */
    deliveryId?: number;
  },
): Promise<UnitStatus> {
  if (input.requestId !== undefined && input.rawRecordId !== undefined) throw new Error('a confirmation came in a record or answered a request, not both');
  if (input.deliveryId !== undefined && input.requestId === undefined) throw new Error('an answer given on a delivery\'s link answers that delivery\'s request');
  const { status, unansweredGoneAt } = await lockUnit(s, input.unitId);
  await s.client.query(
    'INSERT INTO vacancy_confirmations (disaster_id, unit_id, still_vacant, channel, confirmed_at, request_id, raw_record_id, delivery_id) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)',
    [s.disasterId, input.unitId, input.stillVacant, input.channel, input.confirmedAt, input.requestId ?? null, input.rawRecordId ?? null, input.deliveryId ?? null],
  );
  await audit(s, 'unit.vacancy_confirmation', 'unit', input.unitId, {
    stillVacant: input.stillVacant,
    channel: input.channel,
    confirmedAt: input.confirmedAt.toISOString(),
    ...(input.requestId !== undefined ? { requestId: input.requestId } : {}),
    ...(input.rawRecordId !== undefined ? { rawRecordId: input.rawRecordId } : {}),
    ...(input.deliveryId !== undefined ? { deliveryId: input.deliveryId } : {}),
  });
  if (!input.stillVacant) {
    if (status !== 'available' && status !== 'paused' && status !== 'held') return status;
    return changeUnitStatus(s, input.unitId, 'withdrawn', 'landlord reported the unit is no longer vacant');
  }
  await s.client.query(
    'UPDATE units SET last_confirmed_at = GREATEST(last_confirmed_at, $1), updated_at = now() WHERE id = $2',
    [input.confirmedAt, input.unitId],
  );
  if (unansweredGoneAt === null || input.confirmedAt <= unansweredGoneAt) return status;
  if (status === 'paused') {
    return changeUnitStatus(s, input.unitId, 'available', 'landlord confirmed the unit is still vacant after a source said it was gone');
  }
  if (status === 'held') {
    await s.client.query('UPDATE units SET unanswered_gone_at = NULL, updated_at = now() WHERE id = $1', [input.unitId]);
    await audit(s, 'unit.said_gone_answered', 'unit', input.unitId, { status, saidAt: unansweredGoneAt.toISOString(), confirmedAt: input.confirmedAt.toISOString() });
  }
  return status;
}

export async function registerHousehold(s: DisasterSession, input: NewHousehold): Promise<void> {
  const h = newHouseholdSchema.parse(input);
  await s.client.query(
    `INSERT INTO households (disaster_id, case_id, household_size, required_accessibility, pets, anchors, priority_tier, registered_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [s.disasterId, h.caseId, h.householdSize, h.requiredAccessibility, h.pets, JSON.stringify(h.anchors), h.priorityTier, h.registeredAt],
  );
  await audit(s, 'household.registered', 'household', h.caseId);
}

interface UnitRow {
  id: string;
  disaster_id: string;
  lat: number;
  lon: number;
  bedrooms: number;
  monthly_rent_cents: number;
  fmr_cents: number;
  pets_allowed: Unit['petsAllowed'];
  accessibility: Unit['accessibility'];
  program_fit: Unit['programFit'];
  status: UnitStatus;
  rent_approval_granted: Unit['rentApprovalGranted'];
  last_confirmed_at: Date | null;
  utilities_included: Unit['utilitiesIncluded'];
  available_from: string | null;
  min_lease_months: number | null;
  inside_declared_area: boolean;
  inside_commute_perimeter: boolean;
}

/**
 * The disaster's time zone and declaration day, for the checks that count days
 * (src/domain/calendar.ts). Either is null for a disaster created before
 * migration 024 whose calendar nobody has set (scripts/db/set-disaster-calendar.ts).
 */
export async function loadDisasterCalendar(s: DisasterSession): Promise<DisasterCalendar> {
  const result = await s.client.query<{ time_zone: string | null; declared_on: string | null }>(
    'SELECT time_zone, declared_on::text AS declared_on FROM disasters WHERE id = $1', [s.disasterId]);
  const row = result.rows[0];
  if (!row) throw new Error(`disaster ${s.disasterId} could not be read`);
  return { timeZone: row.time_zone, declaredOn: row.declared_on };
}

/** Loads units with their geofence flags worked out by PostGIS from the disaster's boundaries. */
export async function loadUnits(s: DisasterSession, onlyUnitId?: string): Promise<Unit[]> {
  const result = await s.client.query<UnitRow>(
    `SELECT u.id, u.disaster_id, ST_Y(u.location) AS lat, ST_X(u.location) AS lon, u.bedrooms, u.monthly_rent_cents,
            u.fmr_cents, u.pets_allowed, u.accessibility, u.program_fit, u.status, u.rent_approval_granted,
            u.last_confirmed_at, u.utilities_included, u.available_from::text AS available_from, u.min_lease_months,
            ST_Covers(d.declared_area, u.location) AS inside_declared_area,
            ST_Covers(d.commute_perimeter, u.location) AS inside_commute_perimeter
       FROM units u JOIN disasters d ON d.id = u.disaster_id
      WHERE $1::uuid IS NULL OR u.id = $1
      ORDER BY u.id`,
    [onlyUnitId ?? null],
  );
  return result.rows.map((r) => ({
    id: r.id,
    disasterId: r.disaster_id,
    location: { lat: r.lat, lon: r.lon },
    bedrooms: r.bedrooms,
    monthlyRentCents: r.monthly_rent_cents,
    fmrCents: r.fmr_cents,
    petsAllowed: r.pets_allowed,
    accessibility: r.accessibility,
    programFit: r.program_fit,
    status: r.status,
    rentApprovalGranted: r.rent_approval_granted,
    lastConfirmedAt: r.last_confirmed_at,
    utilitiesIncluded: r.utilities_included,
    availableFrom: r.available_from,
    minLeaseMonths: r.min_lease_months,
    insideDeclaredArea: r.inside_declared_area,
    insideCommutePerimeter: r.inside_commute_perimeter,
  }));
}

/** Every household in the disaster, whether or not it is still waiting for a unit. */
export async function loadHouseholds(s: DisasterSession, onlyCaseId?: string): Promise<Household[]> {
  const result = await s.client.query<{
    disaster_id: string;
    case_id: string;
    household_size: number;
    required_accessibility: Household['requiredAccessibility'];
    pets: Household['pets'];
    anchors: Household['anchors'];
    priority_tier: number;
    registered_at: Date;
  }>('SELECT * FROM households WHERE $1::text IS NULL OR case_id = $1 ORDER BY case_id', [onlyCaseId ?? null]);
  return result.rows.map((r) => ({
    caseId: r.case_id,
    disasterId: r.disaster_id,
    householdSize: r.household_size,
    requiredAccessibility: r.required_accessibility,
    pets: r.pets,
    anchors: r.anchors,
    priorityTier: r.priority_tier,
    registeredAt: r.registered_at,
  }));
}

/** Why a household was not in a match run: it has a unit held or leased, or a person closed it. */
export interface HouseholdLeftOut {
  caseId: string;
  why: 'held' | 'leased' | 'closed';
}

/** The households a match run leaves out, and why. A closed household that still has a placement is listed as closed. */
export async function loadHouseholdsLeftOut(s: DisasterSession): Promise<HouseholdLeftOut[]> {
  const result = await s.client.query<{ case_id: string; why: HouseholdLeftOut['why'] }>(
    `SELECT h.case_id, CASE WHEN h.closed_at IS NOT NULL THEN 'closed' ELSE p.state END AS why
       FROM households h
       LEFT JOIN placements p ON p.disaster_id = h.disaster_id AND p.case_id = h.case_id AND p.state IN ('held', 'leased')
      WHERE h.closed_at IS NOT NULL OR p.id IS NOT NULL
      ORDER BY h.case_id`,
  );
  return result.rows.map((r) => ({ caseId: r.case_id, why: r.why }));
}

/**
 * Every pair matching is not to propose, and why:
 *
 *   - declined: the unit was offered to the household and the offer was declined;
 *   - unanswered: holds of the unit for the household ran out with nobody
 *     acting as often as the settings of the latest such hold allow
 *     (maxUnansweredHolds, src/placement/policy.ts).
 *
 * A placement a person has taken back (placement_clearances) counts for
 * neither. `only` narrows the answer to one pair.
 */
export async function loadDeclinedPairs(s: DisasterSession, only?: { caseId: string; unitId: string }): Promise<DeclinedPair[]> {
  const result = await s.client.query<{ case_id: string; unit_id: string; why: 'declined' | 'unanswered' }>(
    `WITH counted AS (
       SELECT p.case_id, p.unit_id,
              count(*) FILTER (WHERE p.state = 'declined') AS declined,
              count(*) FILTER (WHERE p.state = 'expired') AS expired,
              (array_agg(p.policy ->> 'maxUnansweredHolds' ORDER BY p.closed_at DESC, p.id) FILTER (WHERE p.state = 'expired'))[1] AS most
         FROM placements p
        WHERE p.state IN ('declined', 'expired')
          AND NOT EXISTS (SELECT FROM placement_clearances c WHERE c.placement_id = p.id)
          AND ($1::text IS NULL OR (p.case_id = $1 AND p.unit_id = $2::uuid))
        GROUP BY p.case_id, p.unit_id)
     SELECT case_id, unit_id, CASE WHEN declined > 0 THEN 'declined' ELSE 'unanswered' END AS why
       FROM counted
      WHERE declined > 0 OR expired >= most::int
      ORDER BY case_id, unit_id`,
    [only?.caseId ?? null, only?.unitId ?? null],
  );
  return result.rows.map((r) => ({ caseId: r.case_id, unitId: r.unit_id, why: r.why }));
}

/**
 * Runs the matching engine over this disaster and stores the result with the
 * policy, clock and exact inputs used, so it can be reproduced.
 *
 * A household with a unit held or leased, or one a person has closed, is left
 * out: it is not waiting. A pair that was declined, or left unanswered too
 * often, is not proposed. Both lists are stored with the run's inputs, and so
 * is the disaster's calendar as it stood (`disaster`: time zone and
 * declaration day). A run stored before migration 024 has no `disaster` and
 * is reproduced by giving the engine none.
 *
 * Refuses to run while a hold has run out and not been ended: that hold's unit
 * would be left out and its household too, though neither is spoken for any
 * longer. Use matchAfterExpiry (src/placement/match.ts), which ends them first.
 */
/** What a run looks things up with before it starts, for a policy that needs them. */
export interface MatchTools {
  /** Drive times, for a policy that measures them (src/routing). */
  router?: Router;
  /** School districts, for a policy that checks them (src/schools). */
  districts?: DistrictLookup;
}

export async function runAndRecordMatch(
  s: DisasterSession,
  policy: MatchingPolicy,
  now: Date,
  options: MatchTools = {},
): Promise<{ runId: string; run: MatchRun }> {
  const overdue = await s.client.query<{ n: number }>(`SELECT count(*)::int AS n FROM placements WHERE state = 'held' AND expires_at <= $1`, [now]);
  if (overdue.rows[0]!.n > 0) {
    throw new Error(`${overdue.rows[0]!.n} hold(s) had run out by ${now.toISOString()} and have not been ended. End them first (matchAfterExpiry in src/placement/match.ts).`);
  }
  const units = await loadUnits(s);
  const leftOut = await loadHouseholdsLeftOut(s);
  const notWaiting = new Set(leftOut.map((h) => h.caseId));
  const households = (await loadHouseholds(s)).filter((h) => !notWaiting.has(h.caseId));
  const declined = await loadDeclinedPairs(s);
  const disaster = await loadDisasterCalendar(s);
  // Drive times are asked for while the run's data is held, for the pairs that qualify only, and kept with the run.
  // So are school districts, for a policy that checks them.
  if (policy.travel === 'drive_time' && !options.router) throw new Error('This policy measures drive time, and no routing service was given.');
  if (policy.checkSchoolDistricts && !options.districts) throw new Error('This policy checks school districts, and no school district boundaries were given.');
  const pairs = policy.travel === 'drive_time' || policy.checkSchoolDistricts ? pairsNeedingTimes(households, units, policy, now, declined, disaster) : [];
  let drive: DriveTimes | undefined;
  if (policy.travel === 'drive_time') drive = await driveTimesFor(options.router!, pairs, policy);
  let schools: SchoolDistricts | undefined;
  if (policy.checkSchoolDistricts) schools = await schoolDistrictsFor(options.districts!, pairs);
  const run = runMatch(households, units, policy, now, declined, disaster, drive, schools);

  const inputs = JSON.stringify({ units, households, declined, leftOut, disaster, ...(drive ? { drive } : {}), ...(schools ? { schools } : {}) });
  const inserted = await s.client.query<{ id: string }>(
    `INSERT INTO match_runs (disaster_id, policy_version, policy, clock, inputs, inputs_sha256, units_considered, actor)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
    [
      s.disasterId, policy.version, JSON.stringify(policy), now, inputs,
      createHash('sha256').update(inputs).digest('hex'), run.unitsConsidered, s.actor,
    ],
  );
  const runId = inserted.rows[0]!.id;
  if (run.outcomes.length > 0) {
    await s.client.query(
      `INSERT INTO match_results (run_id, disaster_id, case_id, unit_id, outcome, explanation)
       SELECT $1, $2, r.case_id, r.unit_id, r.outcome, r.explanation
         FROM jsonb_to_recordset($3::jsonb) AS r(case_id text, unit_id uuid, outcome text, explanation jsonb)`,
      [
        runId,
        s.disasterId,
        JSON.stringify(run.outcomes.map((o) => ({ case_id: o.caseId, unit_id: o.unitId, outcome: o.outcome, explanation: o }))),
      ],
    );
  }
  await audit(s, 'match.run', 'match_run', runId, {
    policyVersion: policy.version,
    households: households.length,
    householdsLeftOut: leftOut.length,
    units: units.length,
    proposed: run.outcomes.filter((o) => o.outcome === 'proposed').length,
  });
  return { runId, run };
}
