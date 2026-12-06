import { createHash } from 'node:crypto';
import type pg from 'pg';
import type { UnitDetails } from '../domain/details.js';
import type { GeoPoint, UnitStatus } from '../domain/types.js';
import { fixedForm, type Link, type Origins, type SourceClass, type SourceValues } from '../registry/master.js';
import { audit, boxWkt, type Box, type DisasterSession } from '../registry/repository.js';
import type { Address, Contact } from './canonical.js';
import { fiscalYearInForce, fmrForBedrooms } from './fmr.js';
import type { MergeChecks } from './merge-checks.js';
import type { HeldListing } from './updates.js';

/** Database access used only by intake. Everything here runs inside a DisasterSession. */

export type FmrLookup =
  | { ok: true; fmrCents: number; areaId: string; areaName: string; fiscalYear: number }
  | { ok: false; reason: string };

/**
 * Makes records that could collide wait for each other. Intake reads before it
 * writes (is this record held? is this address held?), and two records arriving
 * at the same moment would otherwise both read "no" and both write. The lock is
 * held until the record's transaction ends, and whoever waited then reads what
 * the first one wrote.
 *
 * Always taken in the same order (run, then record, then address), so two
 * records cannot each hold what the other is waiting for.
 */
async function waitTurn(s: DisasterSession, what: string): Promise<void> {
  await s.client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`dlth:intake:${s.disasterId}:${what}`]);
}

/** One record at a time per source record. Take it before reading what is held for the record. */
export const lockSourceRecord = (s: DisasterSession, sourceId: string, sourceRef: string): Promise<void> =>
  waitTurn(s, `record:${sourceId}:${sourceRef}`);

/** One reconciliation run at a time per source. Take it before any record of the run. */
export const lockSourceRun = (s: DisasterSession, sourceId: string): Promise<void> => waitTurn(s, `run:${sourceId}`);

/** One record at a time per address. Take it before looking for units at the address. */
export const lockAddressKey = (s: DisasterSession, key: string): Promise<void> => waitTurn(s, `address:${key}`);

/**
 * The rent limit at a location on a date, from the latest fiscal year in force
 * on that date that has an area covering it. A fiscal year that has not
 * started is never used, so rents loaded ahead of October 1 wait until then.
 * An area HUD renames or regroups from one year to the next is
 * therefore read from the newer year alone, and a place the newer year leaves
 * out (an area HUD is re-checking) still gets the older year's rent. Of the
 * loads of HUD data for one fiscal year only the newest counts, so a revised
 * HUD file takes over from the one before it (see hud-fmr/load.ts).
 *
 * Not handled: an area HUD re-checks can get its new rents on a later date
 * than October 1. Load such an area only once its rents are in force (the
 * loader's notInEffect list leaves it out until then).
 */
export async function findFmr(s: DisasterSession, location: GeoPoint, bedrooms: number, asOf: Date): Promise<FmrLookup> {
  const inForce = fiscalYearInForce(asOf);
  const result = await s.client.query<{ id: string; name: string; fiscal_year: number; rates_cents: number[] }>(
    `WITH covering AS (
       SELECT a.id, a.name, a.fiscal_year, a.rates_cents
         FROM fmr_areas a
        WHERE ST_Covers(a.area, ST_SetSRID(ST_MakePoint($1, $2), 4326))
          AND (a.load_id IS NULL
               OR a.load_id = (SELECT max(l.id) FROM fmr_loads l WHERE l.disaster_id = a.disaster_id AND l.fiscal_year = a.fiscal_year)))
     SELECT id, name, fiscal_year, rates_cents FROM covering
      WHERE fiscal_year = (SELECT coalesce(max(fiscal_year) FILTER (WHERE fiscal_year <= $3), min(fiscal_year)) FROM covering)
      ORDER BY name, id`,
    [location.lon, location.lat, inForce],
  );
  if (result.rows.length === 0) return { ok: false, reason: 'No Fair Market Rent area covers this location.' };
  const year = result.rows[0]!.fiscal_year;
  if (year > inForce) {
    return {
      ok: false,
      reason: `The only Fair Market Rent loaded for this location is for fiscal year ${year}, which is not in force until October 1, ${year - 1}.`,
    };
  }
  if (result.rows.length > 1) {
    return { ok: false, reason: `Location falls in more than one Fair Market Rent area (${result.rows.map((r) => r.name).join(', ')}).` };
  }
  const area = result.rows[0]!;
  return { ok: true, fmrCents: fmrForBedrooms(area.rates_cents, bedrooms), areaId: area.id, areaName: area.name, fiscalYear: area.fiscal_year };
}

/**
 * The unit this source record is linked to, if any. `registered` is true when
 * the unit was registered from this record, false when the record was joined
 * to a unit another record had already produced. `addressKey` is the address
 * this record gave when it was linked. `joinedAt` is where the record put the
 * unit when a reviewer joined it, if a reviewer did and the record said.
 * `lastSeenActiveAt` is when this source last sent the record as on offer.
 * `entryAccountId` is the account the submission belongs to, for an
 * owner-entry record linked since accounts were kept.
 */
export async function findHeldRecord(
  s: DisasterSession,
  sourceId: string,
  sourceRef: string,
): Promise<{ unitId: string; registered: boolean; addressKey: string | null; joinedAt: GeoPoint | null; lastSeenActiveAt: Date | null; entryAccountId: string | null } | null> {
  const result = await s.client.query<{
    unit_id: string; registered: boolean; address_key: string | null; lat: number | null; lon: number | null; last_seen_active_at: Date | null;
    entry_account_id: string | null;
  }>(
    `SELECT l.unit_id, (u.source_id = l.source_id AND u.source_ref = l.source_ref) AS registered, l.address_key, l.last_seen_active_at, l.entry_account_id,
            (l.linked_on #>> '{recordLocation,lat}')::float8 AS lat, (l.linked_on #>> '{recordLocation,lon}')::float8 AS lon
       FROM unit_sources l JOIN units u ON u.disaster_id = l.disaster_id AND u.id = l.unit_id
      WHERE l.source_id = $1 AND l.source_ref = $2`,
    [sourceId, sourceRef],
  );
  const row = result.rows[0];
  if (!row) return null;
  const joinedAt = row.lat !== null && row.lon !== null ? { lat: row.lat, lon: row.lon } : null;
  return {
    unitId: row.unit_id, registered: row.registered, addressKey: row.address_key, joinedAt, lastSeenActiveAt: row.last_seen_active_at,
    entryAccountId: row.entry_account_id,
  };
}

export interface HeldUnit extends HeldListing {
  status: UnitStatus;
  /** When a source last said the unit is gone, if nobody has answered that yet (see registry recordSaidGone). */
  unansweredGoneAt: Date | null;
  /** The latest time the owner or manager confirmed the unit vacant. */
  lastConfirmedAt: Date | null;
  /** A person set the program fit in review. A record from the source no longer changes it. */
  programFitReviewed: boolean;
  addressKey: string | null;
  location: GeoPoint;
  /** The address in parts. Null for a unit entered without them. */
  address: Address | null;
  /** Which link each of the unit's values came from (see registry/master.ts). */
  origins: Origins;
}

/**
 * Reads a unit as it stands and locks it until the record is finished with.
 * Without `lock` it only reads, for showing a person what a record would do.
 */
export async function loadHeldUnit(s: DisasterSession, unitId: string, lock = true): Promise<HeldUnit> {
  const result = await s.client.query<{
    status: UnitStatus; address_key: string | null; lat: number; lon: number; address_text: string; bedrooms: number;
    monthly_rent_cents: number; fmr_cents: number; fmr_area_id: string | null; pets_allowed: HeldListing['petsAllowed']; accessibility: HeldListing['accessibility'];
    property_use: HeldListing['propertyUse']; program_fit: HeldListing['programFit']; program_fit_reviewed: boolean;
    rent_approval_granted: HeldListing['rentApprovalGranted']; landlord_id: string | null;
    bathrooms: number | null; living_area_sqft: number | null; available_from: string | null; min_lease_months: number | null;
    furnished: UnitDetails['furnished']; utilities_included: UnitDetails['utilitiesIncluded']; parking_spaces: number | null;
    floor_level: number | null; property_type: UnitDetails['propertyType']; year_built: number | null;
    address_line1: string | null; address_unit: string | null; city: string | null; state: string | null; postal_code: string | null;
    value_origins: Origins; unanswered_gone_at: Date | null; last_confirmed_at: Date | null;
  }>(
    `SELECT status, address_key, ST_Y(location) AS lat, ST_X(location) AS lon, address_text, bedrooms, monthly_rent_cents,
            fmr_cents, fmr_area_id, pets_allowed, accessibility, property_use, program_fit, rent_approval_granted, landlord_id,
            bathrooms, living_area_sqft, available_from::text AS available_from, min_lease_months, furnished,
            utilities_included, parking_spaces, floor_level, property_type, year_built, program_fit_reviewed,
            address_line1, address_unit, city, state, postal_code, value_origins, unanswered_gone_at, last_confirmed_at
       FROM units WHERE id = $1${lock ? ' FOR UPDATE' : ''}`,
    [unitId],
  );
  const r = result.rows[0];
  if (!r) throw new Error(`unit ${unitId} not found in this disaster`);
  return {
    status: r.status, unansweredGoneAt: r.unanswered_gone_at, lastConfirmedAt: r.last_confirmed_at, programFitReviewed: r.program_fit_reviewed, addressKey: r.address_key, location: { lat: r.lat, lon: r.lon }, addressText: r.address_text,
    bedrooms: r.bedrooms, monthlyRentCents: r.monthly_rent_cents, fmrCents: r.fmr_cents, fmrAreaId: r.fmr_area_id, petsAllowed: r.pets_allowed,
    accessibility: r.accessibility, propertyUse: r.property_use, programFit: r.program_fit,
    rentApprovalGranted: r.rent_approval_granted, landlordId: r.landlord_id,
    address: r.address_line1 === null ? null : { line1: r.address_line1, unit: r.address_unit, city: r.city!, state: r.state!, postalCode: r.postal_code! },
    origins: r.value_origins,
    details: {
      bathrooms: r.bathrooms, livingAreaSqft: r.living_area_sqft, availableFrom: r.available_from,
      minLeaseMonths: r.min_lease_months, furnished: r.furnished, utilitiesIncluded: r.utilities_included,
      parkingSpaces: r.parking_spaces, floorLevel: r.floor_level, propertyType: r.property_type, yearBuilt: r.year_built,
    },
  };
}

/** Whether our converted copy of this source's listings may be kept with the unit. */
export async function sourceKeepsListing(s: DisasterSession, sourceId: string): Promise<boolean> {
  const result = await s.client.query<{ keep: boolean }>('SELECT keep_converted_listing AS keep FROM data_sources WHERE id = $1', [sourceId]);
  if (!result.rows[0]) throw new Error(`data source ${sourceId} is not registered`);
  return result.rows[0].keep;
}

/**
 * Replaces what is held of the registering source's latest record: our
 * converted copy of it, and the fields it sent that we have no place for. Only
 * for a source that allows this to be kept. No history is kept here: feeds
 * change fields such as timestamps on every send, and the raw records hold
 * each version until they are purged.
 */
export async function saveKeptListing(
  s: DisasterSession,
  unitId: string,
  kept: { listing: Record<string, unknown>; sourceExtra: Record<string, unknown> },
): Promise<void> {
  await s.client.query(
    `UPDATE units SET listing = $1::jsonb, source_extra = $2::jsonb
      WHERE id = $3 AND (listing IS DISTINCT FROM $1::jsonb OR source_extra IS DISTINCT FROM $2::jsonb)`,
    [JSON.stringify(kept.listing), JSON.stringify(kept.sourceExtra), unitId],
  );
}

/**
 * Every source record that carries the unit, with what each says. Read after
 * the unit is locked (see loadHeldUnit): whoever changes a unit's links holds
 * that lock, so the links cannot change underneath.
 */
export async function loadLinks(s: DisasterSession, unitId: string): Promise<Link[]> {
  const result = await s.client.query<{
    source_id: string; source_ref: string; source_class: SourceClass; registered: boolean; offered: boolean;
    stated: unknown; stated_at: Date | null; stated_raw_record_id: string | null; landlord_id: string | null;
  }>(
    `SELECT l.source_id, l.source_ref, ds.source_class, (u.source_id = l.source_id AND u.source_ref = l.source_ref) AS registered,
            l.offered, l.stated, l.stated_at, l.stated_raw_record_id, l.landlord_id
       FROM unit_sources l
       JOIN data_sources ds ON ds.id = l.source_id
       JOIN units u ON u.disaster_id = l.disaster_id AND u.id = l.unit_id
      WHERE l.unit_id = $1
      ORDER BY l.source_id, l.source_ref`,
    [unitId],
  );
  return result.rows.map((r) => ({
    sourceId: r.source_id, sourceRef: r.source_ref, sourceClass: r.source_class, registered: r.registered, active: r.offered,
    stated: r.stated === null ? null : fixedForm(r.stated), statedAt: r.stated_at, rawRecordId: r.stated_raw_record_id, landlordId: r.landlord_id,
  }));
}

/** What kind of source this is when its word is weighed against another's. */
export async function sourceClassOf(s: DisasterSession, sourceId: string): Promise<SourceClass> {
  const result = await s.client.query<{ source_class: SourceClass }>('SELECT source_class FROM data_sources WHERE id = $1', [sourceId]);
  if (!result.rows[0]) throw new Error(`data source ${sourceId} is not registered`);
  return result.rows[0].source_class;
}

export interface LinkStatement {
  sourceId: string;
  sourceRef: string;
  stated: SourceValues;
  /** The record that carried these values, and when it was received. */
  rawRecordId: string;
  receivedAt: Date;
  landlordId: string | null;
  /** The account that sent the record, for an owner-entry source. Kept when the link is made and never changed after. */
  entryAccountId: string | null;
}

/**
 * Joins a record to a unit another record already produced, keeping what this
 * source says, the address it gave (as its comparison key) and the checks that
 * were made before joining.
 */
export async function addLink(s: DisasterSession, unitId: string, link: LinkStatement, addressKey: string, checks: MergeChecks): Promise<void> {
  await s.client.query(
    `INSERT INTO unit_sources (disaster_id, unit_id, source_id, source_ref, stated, stated_at, stated_raw_record_id, landlord_id, first_seen_at, last_seen_active_at, linked_on, address_key, entry_account_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $6, $6, $9, $10, $11)`,
    [
      s.disasterId, unitId, link.sourceId, link.sourceRef, JSON.stringify(fixedForm(link.stated)), link.receivedAt, link.rawRecordId, link.landlordId,
      JSON.stringify(checks), addressKey, link.entryAccountId,
    ],
  );
  await audit(s, 'unit.source_linked', 'unit', unitId, {
    sourceId: link.sourceId, sourceRef: link.sourceRef, rawRecordId: link.rawRecordId, policyVersion: checks.policyVersion, rentApart: checks.rent.apart,
    ...(checks.decidedBy ? { decidedBy: checks.decidedBy, failures: checks.failures } : {}),
  });
}

/**
 * A linked source offered the unit again. With `restated`, the record says
 * something different from the source's last one, so what the link holds is
 * replaced; otherwise only the time it was last seen moves. Either way the
 * source's present word is that the unit is on offer.
 */
export async function touchLink(s: DisasterSession, unitId: string, link: LinkStatement, restated: boolean): Promise<void> {
  const updated = restated
    ? await s.client.query(
        `UPDATE unit_sources
            SET stated = $3, stated_at = $4, stated_raw_record_id = $5, landlord_id = $6,
                last_seen_active_at = GREATEST(last_seen_active_at, $4), offered = true
          WHERE source_id = $1 AND source_ref = $2 AND unit_id = $7`,
        [link.sourceId, link.sourceRef, JSON.stringify(fixedForm(link.stated)), link.receivedAt, link.rawRecordId, link.landlordId, unitId],
      )
    : await s.client.query(
        `UPDATE unit_sources SET last_seen_active_at = GREATEST(last_seen_active_at, $3), offered = true
          WHERE source_id = $1 AND source_ref = $2 AND unit_id = $4`,
        [link.sourceId, link.sourceRef, link.receivedAt, unitId],
      );
  if (updated.rowCount !== 1) throw new Error(`no link to unit ${unitId} for this record`);
  if (restated) {
    await audit(s, 'unit.source_restated', 'unit', unitId, { sourceId: link.sourceId, sourceRef: link.sourceRef, rawRecordId: link.rawRecordId });
  }
}

/** A linked source said the unit is no longer on offer. Its link decides none of the unit's values from here on. */
export async function markLinkGone(
  s: DisasterSession,
  unitId: string,
  gone: { sourceId: string; sourceRef: string; rawRecordId: string; receivedAt: Date; reason: string },
): Promise<void> {
  const updated = await s.client.query(
    `UPDATE unit_sources SET last_said_gone_at = GREATEST(coalesce(last_said_gone_at, $3), $3), offered = false
      WHERE source_id = $1 AND source_ref = $2 AND unit_id = $4`,
    [gone.sourceId, gone.sourceRef, gone.receivedAt, unitId],
  );
  if (updated.rowCount !== 1) throw new Error(`no link to unit ${unitId} for this record`);
  await audit(s, 'unit.source_said_gone', 'unit', unitId, {
    sourceId: gone.sourceId, sourceRef: gone.sourceRef, rawRecordId: gone.rawRecordId, reason: gone.reason,
  });
}

/**
 * Takes a link off its unit, keeping the link as it stood (see migration 023).
 * The database does both or neither, and refuses the link a unit was
 * registered from. Returns the id of the kept separation.
 */
export async function separateLink(s: DisasterSession, unitId: string, sourceId: string, sourceRef: string): Promise<string> {
  const result = await s.client.query<{ id: string }>('SELECT separate_unit_source($1, $2, $3, $4)::text AS id', [unitId, sourceId, sourceRef, s.actor]);
  return result.rows[0]!.id;
}

/** A stored record as far as running it again needs. */
export interface StoredRecord {
  id: string;
  format: string;
  receivedAt: Date;
  payload: unknown;
  payloadText: string | null;
  purged: boolean;
}

/**
 * The source's latest word under an identifier: the record that arrived last,
 * leaving out any that intake found its source had changed earlier than the
 * record it had to follow. Null when nothing is stored.
 */
export async function newestRecordUnder(s: DisasterSession, sourceId: string, sourceRef: string): Promise<StoredRecord | null> {
  const result = await s.client.query<{ id: string; format: string; received_at: Date; payload: unknown; payload_text: string | null; purged: boolean }>(
    `SELECT r.id, r.format, r.received_at, r.payload, r.payload_text, r.purged_at IS NOT NULL AS purged
       FROM raw_records r
      WHERE r.source_id = $1 AND r.source_ref = $2
        AND NOT r.out_of_order
        -- A copy set aside as the same as one already turned away is that one: run the first, with its own arrival time.
        AND NOT (r.outcome = 'ignored' AND starts_with(r.detail, '${SENT_AGAIN}'))
      ORDER BY r.arrival_no DESC
      LIMIT 1`,
    [sourceId, sourceRef],
  );
  const r = result.rows[0];
  return r ? { id: r.id, format: r.format, receivedAt: r.received_at, payload: r.payload, payloadText: r.payload_text, purged: r.purged } : null;
}

/** What went with a record that was taken off a unit (see setAsideVacancy). */
export interface VacancySetAside {
  /** Confirmations that no longer count for the unit. */
  confirmations: number;
  /** Requests for a confirmation that are no longer the unit's. */
  requests: number;
  /** One of the confirmations said the unit was no longer vacant. Setting it aside does not bring a withdrawn unit back. */
  saidNotVacant: boolean;
  /** A source's "gone" that only a confirmation now set aside had answered: when it was said. Null when there is none. */
  unansweredGoneAt: Date | null;
}

/**
 * Sets aside what a separated record brought to its unit about vacancy, in the
 * transaction that recorded the separation (migration 024). Nothing is
 * removed: each confirmation and request stays as it was written, and a row
 * says it is no longer this unit's.
 *
 *   - Every confirmation that arrived in a record under the separated
 *     identifier. One stored before confirmations named their record is taken
 *     to be such a confirmation when it came by the same route (portal, no
 *     request) at exactly the moment a record under the identifier was
 *     received for this unit.
 *   - With `landlordGone`, the contact the separated record gave, who is the
 *     contact of no record left on the unit: every request for this unit that
 *     was sent to them, and their answers. They were asked about a unit that
 *     is not theirs.
 *
 * The unit's latest confirmation is then worked out again from what is left.
 * The caller holds the lock on the unit.
 */
export async function setAsideVacancy(
  s: DisasterSession,
  unitId: string,
  separationId: string,
  sourceId: string,
  sourceRef: string,
  landlordGone: string | null,
): Promise<VacancySetAside> {
  const result = await s.client.query<{ confirmations: number; requests: number; said_not_vacant: boolean | null; vacant: number; latest: Date | null }>(
    `WITH reqs AS (
       SELECT q.id FROM vacancy_requests q
        WHERE q.unit_id = $1::uuid AND q.landlord_id = $5::uuid
          AND NOT EXISTS (SELECT 1 FROM vacancy_set_asides a WHERE a.request_id = q.id)
     ), confs AS (
       SELECT c.id, c.still_vacant, c.confirmed_at FROM vacancy_confirmations c
        WHERE c.unit_id = $1::uuid
          AND NOT EXISTS (SELECT 1 FROM vacancy_set_asides a WHERE a.confirmation_id = c.id)
          AND (c.request_id IN (SELECT id FROM reqs)
               OR EXISTS (SELECT 1 FROM raw_records r WHERE r.id = c.raw_record_id AND r.source_id = $3::uuid AND r.source_ref = $4)
               OR (c.raw_record_id IS NULL AND c.request_id IS NULL AND c.channel = 'portal'
                   AND EXISTS (SELECT 1 FROM raw_records r
                                WHERE r.source_id = $3::uuid AND r.source_ref = $4 AND r.unit_id = $1::uuid AND r.received_at = c.confirmed_at)))
     ), written AS (
       INSERT INTO vacancy_set_asides (disaster_id, unit_id, separation_id, confirmation_id, request_id)
       SELECT $6::uuid, $1::uuid, $2::bigint, id, NULL::bigint FROM confs
       UNION ALL
       SELECT $6::uuid, $1::uuid, $2::bigint, NULL::bigint, id FROM reqs
       RETURNING 1
     )
     SELECT (SELECT count(*) FROM confs)::int AS confirmations, (SELECT count(*) FROM reqs)::int AS requests,
            (SELECT bool_or(NOT still_vacant) FROM confs) AS said_not_vacant,
            (SELECT count(*) FROM confs WHERE still_vacant)::int AS vacant,
            (SELECT max(confirmed_at) FROM confs WHERE still_vacant) AS latest,
            (SELECT count(*) FROM written)::int AS written`,
    [unitId, separationId, sourceId, sourceRef, landlordGone, s.disasterId],
  );
  const row = result.rows[0]!;
  let unansweredGoneAt: Date | null = null;
  if (row.vacant > 0) {
    // Only a confirmation makes this column, so what is left of them is what it should say.
    const left = await s.client.query<{ latest: Date | null }>(
      `UPDATE units u
          SET last_confirmed_at = (SELECT max(c.confirmed_at) FROM vacancy_confirmations c
                                    WHERE c.unit_id = u.id AND c.still_vacant
                                      AND NOT EXISTS (SELECT 1 FROM vacancy_set_asides a WHERE a.confirmation_id = c.id)),
              updated_at = now()
        WHERE u.id = $1
       RETURNING last_confirmed_at AS latest`,
      [unitId],
    );
    // The same reading as migration 017: a record left on the unit that says
    // "gone" is answered only by a confirmation later than it.
    const gone = await s.client.query<{ at: Date | null }>('SELECT max(last_said_gone_at) AS at FROM unit_sources WHERE unit_id = $1 AND NOT offered', [unitId]);
    const saidAt = gone.rows[0]?.at ?? null;
    const latestLeft = left.rows[0]?.latest ?? null;
    if (saidAt !== null && row.latest !== null && row.latest > saidAt && !(latestLeft !== null && latestLeft > saidAt)) unansweredGoneAt = saidAt;
  }
  if (row.confirmations > 0 || row.requests > 0) {
    await audit(s, 'unit.vacancy_set_aside', 'unit', unitId, {
      separationId, sourceId, sourceRef, confirmations: row.confirmations, requests: row.requests, saidNotVacant: row.said_not_vacant === true,
      ...(landlordGone ? { landlordId: landlordGone } : {}),
    });
  }
  return { confirmations: row.confirmations, requests: row.requests, saidNotVacant: row.said_not_vacant === true, unansweredGoneAt };
}

/**
 * A person signed in to enter units: the identity provider that vouched for
 * them and its identifier for the person. Intake is told this by whatever
 * signed them in. It does not check it.
 */
export interface EntryAccount {
  issuer: string;
  subject: string;
}

/**
 * Finds the account, and adds it if this is the first record it has sent in
 * this disaster. Two first records arriving together: the second insert waits
 * for the first, adds nothing, and the account the first one added is used.
 */
export async function findOrCreateEntryAccount(s: DisasterSession, who: EntryAccount): Promise<string> {
  const plain = (v: unknown, max: number) => typeof v === 'string' && v.trim() !== '' && v.length <= max;
  if (!plain(who.issuer, 500) || !plain(who.subject, 255)) throw new Error('an entry account needs an issuer and a subject');
  const find = () => s.client.query<{ id: string }>('SELECT id FROM entry_accounts WHERE issuer = $1 AND subject = $2', [who.issuer, who.subject]);
  const existing = (await find()).rows[0]?.id;
  if (existing) return existing;
  const inserted = await s.client.query<{ id: string }>(
    'INSERT INTO entry_accounts (disaster_id, issuer, subject) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING RETURNING id',
    [s.disasterId, who.issuer, who.subject],
  );
  const id = inserted.rows[0]?.id;
  if (id) {
    // Who the account is stays out of the audit log, as a landlord's contact details do.
    await audit(s, 'entry_account.registered', 'entry_account', id);
    return id;
  }
  const added = (await find()).rows[0]?.id;
  if (!added) throw new Error('the entry account could not be added or found');
  return added;
}

/**
 * Whether a new listing from this account waits for a reviewer: its source
 * is set to make new accounts wait (migration 027) and no reviewer has
 * vouched for the account.
 */
export async function accountMustWait(s: DisasterSession, sourceId: string, entryAccountId: string): Promise<boolean> {
  const result = await s.client.query<{ waits: boolean }>(
    `SELECT d.new_accounts_wait AND NOT EXISTS (SELECT 1 FROM entry_account_vouches v WHERE v.entry_account_id = $2) AS waits
       FROM data_sources d WHERE d.id = $1`,
    [sourceId, entryAccountId],
  );
  return result.rows[0]?.waits === true;
}

/** The account that sent a stored record, if it named one. For running the record again in review. */
export async function entryAccountOfRecord(s: DisasterSession, rawRecordId: string): Promise<EntryAccount | null> {
  const result = await s.client.query<EntryAccount>(
    'SELECT a.issuer, a.subject FROM raw_records r JOIN entry_accounts a ON a.id = r.entry_account_id WHERE r.id = $1',
    [rawRecordId],
  );
  return result.rows[0] ?? null;
}

/** The id of the account that sent a stored record, if it named one. */
export async function entryAccountIdOfRecord(s: DisasterSession, rawRecordId: string): Promise<string | null> {
  const result = await s.client.query<{ entry_account_id: string | null }>('SELECT entry_account_id FROM raw_records WHERE id = $1', [rawRecordId]);
  return result.rows[0]?.entry_account_id ?? null;
}

/**
 * Whether anyone but this account has entered the unit: an owner-entry link
 * that belongs to another account, or to none because it was made before
 * accounts were kept.
 */
export async function enteredByAnother(s: DisasterSession, unitId: string, entryAccountId: string): Promise<boolean> {
  const result = await s.client.query(
    `SELECT 1 FROM unit_sources l JOIN data_sources ds ON ds.id = l.source_id
      WHERE l.unit_id = $1 AND ds.source_class = 'owner_entry' AND l.entry_account_id IS DISTINCT FROM $2
      LIMIT 1`,
    [unitId, entryAccountId],
  );
  return result.rows.length > 0;
}

/** Finds the landlord by email, or by phone when there is no email. */
export async function findLandlord(s: DisasterSession, contact: Contact): Promise<string | null> {
  const existing = contact.email
    ? await s.client.query<{ id: string }>('SELECT id FROM landlords WHERE email = $1', [contact.email])
    : await s.client.query<{ id: string }>('SELECT id FROM landlords WHERE phone = $1 AND email IS NULL', [contact.phone]);
  return existing.rows[0]?.id ?? null;
}

/**
 * Finds the landlord, and adds them if new. Two records from one new landlord
 * arriving together both find nobody: the second insert then waits for the
 * first, adds nothing, and the landlord the first one added is used.
 */
export async function findOrCreateLandlord(s: DisasterSession, contact: Contact): Promise<string> {
  const existing = await findLandlord(s, contact);
  if (existing) return existing;
  const inserted = await s.client.query<{ id: string }>(
    `INSERT INTO landlords (disaster_id, display_name, email, phone, preferred_channel)
     VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING RETURNING id`,
    [s.disasterId, contact.displayName, contact.email, contact.phone, contact.preferredChannel],
  );
  const id = inserted.rows[0]?.id;
  if (id) {
    // The contact details themselves stay out of the audit log.
    await audit(s, 'landlord.registered', 'landlord', id);
    return id;
  }
  const added = await findLandlord(s, contact);
  if (!added) throw new Error('the landlord could not be added or found');
  return added;
}

export interface RawRecordInput {
  /** Chosen by the caller before the record is read, so that what the record changes can name it. */
  id: string;
  sourceId: string;
  /** The source's own identifier for the record. Null when the record could not be read. */
  sourceRef: string | null;
  format: string;
  receivedAt: Date;
  payload: unknown;
  outcome: 'accepted' | 'duplicate' | 'updated' | 'removed' | 'paused' | 'ignored' | 'rejected';
  unitId: string | null;
  detail: string;
  /** The account that sent the record, for an owner-entry source that named one. */
  entryAccountId?: string | null;
  /** When the source says it last changed the record, if it says so and the time was believed. */
  sourceModifiedAt?: Date | null;
  /** The source changed the record earlier than the record it had to follow, so it was not applied. */
  outOfOrder?: boolean;
}

/**
 * The time a record has to follow: when the source says it changed the last
 * record received in order under the identifier, among those that carry a
 * time, whatever became of it. Null when none does. A rejected record counts:
 * it is the source's newer word, waiting for a person, and an older record is
 * not applied past it. A record that was itself found out of order does not
 * count, and neither does anything received before a record a reviewer
 * applied late: that record is the one the next has to follow.
 */
export async function timeToFollow(s: DisasterSession, sourceId: string, sourceRef: string): Promise<Date | null> {
  const result = await s.client.query<{ latest: Date }>(
    `SELECT source_modified_at AS latest FROM raw_records
      WHERE source_id = $1 AND source_ref = $2 AND source_modified_at IS NOT NULL AND NOT out_of_order
      ORDER BY arrival_no DESC LIMIT 1`,
    [sourceId, sourceRef],
  );
  return result.rows[0]?.latest ?? null;
}

/**
 * Whether this exact record was received before a reviewer applied an older
 * record over it: the time it was received, or null. Such a record sent again
 * is what the reviewer already decided against, so it is not applied a second
 * time. Anything else the source sends, with any time, is new and is taken
 * as usual.
 */
export async function overruledRecordReceived(s: DisasterSession, sourceId: string, sourceRef: string, payload: unknown): Promise<Date | null> {
  const result = await s.client.query<{ received_at: Date }>(
    `SELECT b.received_at
       FROM raw_records b
       JOIN review_decisions d ON d.decision = 'applied_late' AND d.disaster_id = b.disaster_id
       JOIN raw_records x ON x.id = d.result_raw_record_id
      WHERE b.source_id = $1 AND b.source_ref = $2 AND b.payload_sha256 = $3
        AND x.source_id = $1 AND x.source_ref = $2
        AND x.arrival_no > b.arrival_no AND b.source_modified_at > x.source_modified_at
      ORDER BY b.arrival_no LIMIT 1`,
    [sourceId, sourceRef, sealed(payload).sha256],
  );
  return result.rows[0]?.received_at ?? null;
}

/** The text a record is stored as, and the checksum of it. */
function sealed(payload: unknown): { text: string; sha256: string } {
  const text = JSON.stringify(payload ?? null);
  return { text, sha256: createHash('sha256').update(text).digest('hex') };
}

/**
 * The first record received under the identifier that is the same as this
 * one to the byte, as intake stores it. Null when this is the first time the
 * source has said exactly this. The checksum of a record outlives its
 * contents, so a record removed under the source's retention period still
 * counts as received.
 */
/**
 * The newest record already received under this identifier, if it is the same
 * to the byte as this one, was turned away, and arrived before `before`. For a
 * source that sends what it has on every run, so that one listing intake
 * cannot take does not put a new item in front of a reviewer every hour.
 */
export async function sameRejectionBefore(
  s: DisasterSession, sourceId: string, sourceRef: string, payload: unknown, before: Date,
): Promise<{ id: string; receivedAt: Date; detail: string; decided: boolean } | null> {
  const result = await s.client.query<{ id: string; received_at: Date; detail: string; payload_sha256: string; outcome: string; decided: boolean }>(
    `SELECT r.id, r.received_at, r.detail, r.payload_sha256, r.outcome,
            EXISTS (SELECT 1 FROM review_decisions d WHERE d.raw_record_id = r.id) AS decided
       FROM raw_records r WHERE r.source_id = $1 AND r.source_ref = $2 AND r.received_at < $3
      ORDER BY r.arrival_no DESC LIMIT 1`,
    [sourceId, sourceRef, before],
  );
  const newest = result.rows[0];
  const sha256 = sealed(payload).sha256;
  if (!newest || newest.payload_sha256 !== sha256) return null;
  if (newest.outcome === 'rejected') return { id: newest.id, receivedAt: newest.received_at, detail: newest.detail, decided: newest.decided };
  // Copies set aside by this very rule lead back to the copy that was turned away.
  if (newest.outcome !== 'ignored' || !newest.detail.startsWith(SENT_AGAIN)) return null;
  const first = await s.client.query<{ id: string; received_at: Date; detail: string; decided: boolean }>(
    `SELECT r.id, r.received_at, r.detail, EXISTS (SELECT 1 FROM review_decisions d WHERE d.raw_record_id = r.id) AS decided
       FROM raw_records r WHERE r.source_id = $1 AND r.source_ref = $2 AND r.payload_sha256 = $3 AND r.outcome = 'rejected'
      ORDER BY r.arrival_no DESC LIMIT 1`,
    [sourceId, sourceRef, sha256],
  );
  const r = first.rows[0];
  return r ? { id: r.id, receivedAt: r.received_at, detail: r.detail, decided: r.decided } : null;
}

/** How a record set aside by sameRejectionBefore's rule begins its detail. */
export const SENT_AGAIN = 'Sent again unchanged, and turned away for the same reason';

/**
 * SQL: raw record `later` is only a copy of raw record `earlier` that intake
 * set aside under sameRejectionBefore's rule. Such a copy says nothing new, so
 * review does not count it as the source's newer word: the copy in the queue
 * stays the one a reviewer decides.
 */
export const sentAgainCopyOf = (later: string, earlier: string): string =>
  `(${later}.outcome = 'ignored' AND ${later}.payload_sha256 = ${earlier}.payload_sha256 AND starts_with(${later}.detail, '${SENT_AGAIN}'))`;

export async function sameRecordReceived(s: DisasterSession, sourceId: string, sourceRef: string, payload: unknown): Promise<{ id: string; receivedAt: Date } | null> {
  const result = await s.client.query<{ id: string; received_at: Date }>(
    'SELECT id, received_at FROM raw_records WHERE source_id = $1 AND source_ref = $2 AND payload_sha256 = $3 ORDER BY arrival_no LIMIT 1',
    [sourceId, sourceRef, sealed(payload).sha256],
  );
  const r = result.rows[0];
  return r ? { id: r.id, receivedAt: r.received_at } : null;
}

/**
 * Why a record cannot be stored at all, or null if it can. The database cannot
 * hold a NUL character or half of a two-part character anywhere in a record.
 * Without this check such a record would make the insert fail, and the record
 * would leave no trace.
 */
export function unstorableReason(payload: unknown): string | null {
  // oxlint-disable-next-line no-control-regex -- finding NUL and lone surrogates is the point
  const BROKEN = /\u0000|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
  const seen = new Set<object>();
  const bad = (value: unknown): boolean => {
    if (typeof value === 'string') return BROKEN.test(value);
    if (typeof value !== 'object' || value === null) return false;
    if (seen.has(value)) return true;
    seen.add(value);
    return Array.isArray(value) ? value.some(bad) : Object.entries(value).some(([k, v]) => BROKEN.test(k) || bad(v));
  };
  try {
    if (bad(payload)) return 'It contains a character that cannot be stored (a NUL or a broken character), or refers to itself.';
    JSON.stringify(payload ?? null);
    return null;
  } catch {
    return 'It cannot be written as JSON.';
  }
}

/**
 * Stores the record as intake received it. The purge date comes from the
 * source's agreed retention.
 *
 * The record is kept twice: as the JSON text written here, and as jsonb for
 * searching. The checksum is of the text, and the database refuses a row
 * whose text and checksum disagree, so the checksum can be recomputed by
 * anyone who reads the row. The text is what intake wrote for the record it
 * was handed. It is not the bytes the source put on the wire.
 */
export async function saveRawRecord(s: DisasterSession, input: RawRecordInput): Promise<string> {
  const { text, sha256 } = sealed(input.payload);
  const result = await s.client.query<{ id: string }>(
    `INSERT INTO raw_records (id, disaster_id, source_id, format, received_at, payload, payload_text, payload_sha256, outcome, unit_id, detail, source_ref, purge_after, entry_account_id, source_modified_at, out_of_order)
     SELECT $11, $1, ds.id, $3, $4, $5::text::jsonb, $5::text, $6, $7, $8, $9, $10, $4::timestamptz + make_interval(days => ds.raw_retention_days), $12, $13, $14
       FROM data_sources ds WHERE ds.id = $2
     RETURNING id`,
    [
      s.disasterId, input.sourceId, input.format, input.receivedAt, text,
      sha256, input.outcome, input.unitId, input.detail, input.sourceRef, input.id,
      input.entryAccountId ?? null, input.sourceModifiedAt ?? null, input.outOfOrder ?? false,
    ],
  );
  if (!result.rows[0]) throw new Error(`data source ${input.sourceId} is not registered`);
  return result.rows[0].id;
}

/** Administrative setup, run as the database owner. Rates are cents for zero to four bedrooms. */
export async function createFmrArea(
  pool: pg.Pool,
  input: { disasterId: string; name: string; fiscalYear: number; area: Box; ratesCents: readonly number[] },
): Promise<string> {
  const result = await pool.query<{ id: string }>(
    `INSERT INTO fmr_areas (disaster_id, name, fiscal_year, area, rates_cents)
     VALUES ($1, $2, $3, ST_GeomFromText($4, 4326), $5) RETURNING id`,
    [input.disasterId, input.name, input.fiscalYear, boxWkt(input.area), [...input.ratesCents]],
  );
  return result.rows[0]!.id;
}

/**
 * Removes raw payloads whose retention has run out, keeping the row, its
 * checksum and the decision. Run as the database owner on a schedule. Each
 * disaster that lost payloads gets one audit entry saying how many, written in
 * the same statement.
 */
export async function purgeExpiredRawRecords(pool: pg.Pool, now: Date): Promise<number> {
  const result = await pool.query<{ purged: string }>(
    `WITH purged AS (
       UPDATE raw_records SET payload = NULL, payload_text = NULL, purged_at = $1 WHERE purged_at IS NULL AND purge_after <= $1
       RETURNING disaster_id),
     logged AS (
       INSERT INTO audit_log (disaster_id, actor, action, entity, entity_id, detail)
       SELECT disaster_id, 'system: raw record purge', 'raw_records.purged', 'disaster', disaster_id::text,
              jsonb_build_object('count', count(*), 'retentionEndedOnOrBefore', $1::timestamptz)
         FROM purged GROUP BY disaster_id)
     SELECT count(*) AS purged FROM purged`,
    [now],
  );
  return Number(result.rows[0]!.purged);
}
