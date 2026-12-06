import { randomUUID } from 'node:crypto';
import { landlordEntryAdapter } from '../intake/adapters/landlord-entry.js';
import { formatAddress } from '../intake/canonical.js';
import type { Geocoder, PlaceLookup } from '../intake/geocoding/geocoder.js';
import { ingestRecord, type IntakeResult } from '../intake/pipeline.js';
import { SENT_AGAIN } from '../intake/store.js';
import type { DisasterSession } from '../registry/repository.js';
import { submissionFrom, valuesFromSubmission, type FormErrors, type OwnerFormValues } from './form.js';
import type { SheetRow } from './spreadsheet.js';
import type { OwnerAccount } from './sessions.js';

/**
 * An owner's units, as the owner screen shows them, and the three things an
 * owner can do to one: change it, confirm it is still available, withdraw it.
 *
 * Everything an owner does is a record sent through intake under their own
 * account, exactly as any other owner-entry record. Nothing here writes to
 * the registry itself, so the account rule, the joining checks, the rent
 * limit and the review queue all apply unchanged.
 *
 * An owner is shown only what they sent and where it stands. Values another
 * source gave the same unit are never shown: a feed's licence may not allow
 * it, and they are not the owner's to see.
 */

/**
 * Where a unit stands, in the owner's terms.
 *   on_offer          FEMA may offer it to a household
 *   confirm           on offer, but FEMA needs the owner to say it is still available
 *   paused            a listing source says it is gone; it is off offer until the owner says it is not
 *   set_aside         a caseworker is holding it for a household
 *   leased            leased through FEMA
 *   withdrawn         no longer offered
 *   checking          FEMA staff are looking at it before it can be used
 *   not_direct_lease  registered, but not a kind of property Direct Lease uses
 */
export type OwnerStatus = 'on_offer' | 'confirm' | 'paused' | 'set_aside' | 'leased' | 'withdrawn' | 'checking' | 'not_direct_lease';

export interface OwnerUnit {
  submissionId: string;
  /** The address as the owner last entered it, or null if no record of theirs can be read. */
  address: string | null;
  status: OwnerStatus;
  /** True when the unit is registered and the owner's latest record is waiting for FEMA staff. */
  changeWaiting: boolean;
  /** True when FEMA staff looked at the owner's latest change to a registered unit and did not apply it. */
  changeTurnedDown: boolean;
  firstSentAt: Date;
  lastSentAt: Date;
  /** When the owner last confirmed the unit available, through any route. */
  lastConfirmedAt: Date | null;
  /** The photographs the owner chose, as they last sent them. */
  photos: string[];
}

export interface OwnerScreenContext {
  /** The owner-entry source this screen sends records to. */
  sourceId: string;
  account: OwnerAccount;
  /** How recent a confirmation must be for a unit to be offered (MatchingPolicy.vacancyMaxAgeHours). */
  vacancyMaxAgeHours: number;
  /** How many units one account may have that are not withdrawn. Past this, offering another is refused. */
  maxOpenUnitsPerAccount: number;
  geocoder?: Geocoder;
  places?: PlaceLookup;
}

/** Something an owner asked for that cannot be done. The message is safe to show them. */
export class OwnerRefused extends Error {}

interface Row {
  source_ref: string;
  first_sent_at: Date;
  last_sent_at: Date;
  latest_outcome: string;
  latest_decided: boolean;
  latest_payload: unknown;
  listing_payload: unknown;
  unit_id: string | null;
  unit_status: string | null;
  program_fit: string | null;
  last_confirmed_at: Date | null;
}

/**
 * Every submission this account has sent to this source, newest first. A
 * submission's unit is the one its link names, and only when the link is this
 * account's: a record joined to a unit under another account's submission
 * does not make the unit this owner's.
 */
async function rows(s: DisasterSession, sourceId: string, accountId: string, onlyRef?: string): Promise<Row[]> {
  const result = await s.client.query<Row>(
    `WITH mine AS (
       SELECT r.id, r.source_ref, r.arrival_no, r.received_at, r.outcome, r.payload
         FROM raw_records r
        WHERE r.source_id = $1 AND r.entry_account_id = $2 AND r.source_ref IS NOT NULL
          AND ($3::text IS NULL OR r.source_ref = $3)
          -- A copy intake set aside because the same record is already with a reviewer says nothing new.
          -- Left in, it would hide that record, and the owner would be told the wrong thing about where it stands.
          AND NOT (r.outcome = 'ignored' AND starts_with(r.detail, '${SENT_AGAIN}'))
     )
     SELECT m.source_ref,
            min(m.received_at) AS first_sent_at,
            max(m.received_at) AS last_sent_at,
            (array_agg(m.outcome ORDER BY m.arrival_no DESC))[1] AS latest_outcome,
            (array_agg(EXISTS (SELECT 1 FROM review_decisions d WHERE d.raw_record_id = m.id) ORDER BY m.arrival_no DESC))[1] AS latest_decided,
            (array_agg(m.payload ORDER BY m.arrival_no DESC))[1] AS latest_payload,
            (array_agg(m.payload ORDER BY m.arrival_no DESC) FILTER (WHERE m.payload IS NOT NULL AND NOT (m.payload ? 'withdraw')))[1] AS listing_payload,
            l.unit_id, u.status AS unit_status, u.program_fit, u.last_confirmed_at
       FROM mine m
       LEFT JOIN unit_sources l ON l.source_id = $1 AND l.source_ref = m.source_ref AND l.entry_account_id = $2
       LEFT JOIN units u ON u.id = l.unit_id
      GROUP BY m.source_ref, l.unit_id, u.status, u.program_fit, u.last_confirmed_at
      ORDER BY max(m.arrival_no) DESC`,
    [sourceId, accountId, onlyRef ?? null],
  );
  return result.rows;
}

function statusOf(row: Row, now: Date, maxAgeHours: number): OwnerStatus {
  const latest = row.latest_payload as { withdraw?: unknown } | null;
  const withdrew = latest !== null && typeof latest === 'object' && latest.withdraw === true;
  if (row.unit_id === null) return withdrew ? 'withdrawn' : 'checking';
  // The owner's own last word on this submission was to withdraw it, and that was taken. Whatever became of the
  // unit since (a reviewer relisting it from a newer submission, another source still offering it), this
  // submission is no longer theirs on offer, and it does not count against their limit.
  if (withdrew && row.latest_outcome !== 'rejected') return 'withdrawn';
  switch (row.unit_status) {
    case 'withdrawn': return 'withdrawn';
    case 'leased': return 'leased';
    case 'held': return 'set_aside';
    case 'paused': return 'paused';
    default:
      if (row.program_fit === 'undetermined') return 'checking';
      if (row.program_fit !== 'direct_lease') return 'not_direct_lease';
      return row.last_confirmed_at !== null && now.getTime() - row.last_confirmed_at.getTime() <= maxAgeHours * 3_600_000 ? 'on_offer' : 'confirm';
  }
}

function toUnit(row: Row, now: Date, maxAgeHours: number): OwnerUnit {
  const values = valuesFromSubmission(row.listing_payload);
  return {
    submissionId: row.source_ref,
    address: values
      ? formatAddress({ line1: values.line1, unit: values.unit || null, city: values.city, state: values.state, postalCode: values.zip })
      : null,
    status: statusOf(row, now, maxAgeHours),
    changeWaiting: row.unit_id !== null && row.latest_outcome === 'rejected' && !row.latest_decided,
    changeTurnedDown: row.unit_id !== null && row.latest_outcome === 'rejected' && row.latest_decided,
    firstSentAt: row.first_sent_at,
    lastSentAt: row.last_sent_at,
    lastConfirmedAt: row.unit_id === null ? null : row.last_confirmed_at,
    photos: values?.photos ?? [],
  };
}

export async function listOwnerUnits(s: DisasterSession, c: OwnerScreenContext, now: Date): Promise<OwnerUnit[]> {
  return (await rows(s, c.sourceId, c.account.id)).map((row) => toUnit(row, now, c.vacancyMaxAgeHours));
}

/** One of this owner's submissions, with the form as they last filled it in. Null if it is not theirs. */
export async function getOwnerUnit(s: DisasterSession, c: OwnerScreenContext, submissionId: string, now: Date): Promise<{ unit: OwnerUnit; values: OwnerFormValues | null } | null> {
  const row = (await rows(s, c.sourceId, c.account.id, submissionId))[0];
  if (!row) return null;
  return { unit: toUnit(row, now, c.vacancyMaxAgeHours), values: valuesFromSubmission(row.listing_payload) };
}

const send = (s: DisasterSession, c: OwnerScreenContext, payload: unknown, now: Date): Promise<IntakeResult> =>
  ingestRecord(s, c.sourceId, landlordEntryAdapter, payload, now, {
    enteredBy: { issuer: c.account.issuer, subject: c.account.subject },
    ...(c.geocoder ? { geocoder: c.geocoder } : {}),
    ...(c.places ? { places: c.places } : {}),
    rentAsOf: now,
  });

export type FormOutcome = { ok: true; submissionId: string; result: IntakeResult } | { ok: false; errors: FormErrors };

/**
 * A new unit. The screen gives it its submission id: the id its form carried,
 * so that the same form sent twice (a double click) makes one unit and the
 * second send is answered with the first.
 */
export async function offerUnit(s: DisasterSession, c: OwnerScreenContext, values: OwnerFormValues, now: Date, submissionId: string = randomUUID()): Promise<FormOutcome> {
  const made = submissionFrom(values, submissionId);
  if (!made.ok) return made;
  // One account at a time, so two offers sent together cannot both pass the count.
  await s.client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`dlth:owner-offers:${c.account.id}`]);
  if ((await rows(s, c.sourceId, c.account.id, submissionId)).length > 0) {
    return { ok: true, submissionId, result: { rawRecordId: '', outcome: 'duplicate', unitId: null, detail: 'This form was already sent; its unit was not made twice.' } };
  }
  const open = (await listOwnerUnits(s, c, now)).filter((u) => u.status !== 'withdrawn').length;
  if (open >= (await unitLimit(s, c))) {
    throw new OwnerRefused(`You already offer ${open} units, the most one account can offer here. Withdraw one you no longer offer, or ask FEMA about offering more. Nothing was sent.`);
  }
  return { ok: true, submissionId, result: await send(s, c, made.payload, now) };
}

async function mustBeMine(s: DisasterSession, c: OwnerScreenContext, submissionId: string, now: Date) {
  const found = await getOwnerUnit(s, c, submissionId, now);
  if (!found) throw new OwnerRefused('That unit is not one you have entered.');
  return found;
}

/** The whole form again, under the same submission. */
export async function changeUnit(s: DisasterSession, c: OwnerScreenContext, submissionId: string, values: OwnerFormValues, now: Date): Promise<FormOutcome> {
  const found = await mustBeMine(s, c, submissionId, now);
  if (found.unit.status === 'withdrawn') throw new OwnerRefused('This unit is withdrawn. To offer it again, add it as a new unit.');
  const made = submissionFrom(values, submissionId);
  if (!made.ok) return made;
  return { ok: true, submissionId, result: await send(s, c, made.payload, now) };
}

/**
 * The owner's word that the unit is still available: their own latest record
 * sent again, saying so. Intake takes an owner-entry record that says
 * "vacant now" as a confirmation, and as the answer to a source that said
 * the unit was gone.
 */
export async function confirmAvailable(s: DisasterSession, c: OwnerScreenContext, submissionId: string, now: Date): Promise<IntakeResult> {
  const found = await mustBeMine(s, c, submissionId, now);
  if (found.unit.status === 'withdrawn') throw new OwnerRefused('This unit is withdrawn. To offer it again, add it as a new unit.');
  const row = (await rows(s, c.sourceId, c.account.id, submissionId))[0]!;
  if (row.listing_payload === null || typeof row.listing_payload !== 'object') {
    throw new OwnerRefused('What you entered for this unit can no longer be read. Use "Change details" to enter it again.');
  }
  return send(s, c, { ...(row.listing_payload as Record<string, unknown>), vacantNow: true }, now);
}

/** Takes the unit back. */
export async function withdrawUnit(s: DisasterSession, c: OwnerScreenContext, submissionId: string, reason: string, now: Date): Promise<IntakeResult> {
  const found = await mustBeMine(s, c, submissionId, now);
  if (found.unit.status === 'withdrawn') throw new OwnerRefused('This unit is already withdrawn.');
  const said = reason.trim().slice(0, 500);
  return send(s, c, { submissionId, withdraw: true, ...(said ? { reason: said } : {}) }, now);
}

/**
 * How many units this account may have that are not withdrawn: the latest
 * limit an administrator set for it (migration 030), or the screen's own.
 */
export async function unitLimit(s: DisasterSession, c: OwnerScreenContext): Promise<number> {
  const set = await s.client.query<{ max_open_units: number }>(
    'SELECT max_open_units FROM entry_account_limits WHERE entry_account_id = $1 ORDER BY id DESC LIMIT 1', [c.account.id],
  );
  return set.rows[0]?.max_open_units ?? c.maxOpenUnitsPerAccount;
}

/** The submission a spreadsheet row is sent under: the account's own, so two managers' identifiers never meet. */
export const sheetSubmissionId = (accountId: string, yourId: string) => `sheet-${accountId}-${yourId}`;

export type SheetOutcome = 'offered' | 'changed' | 'unchanged' | 'waiting' | 'over_limit' | 'withdrawn_before';
export interface SheetResult { line: number; yourId: string; outcome: SheetOutcome; submissionId: string | null }

/**
 * Sends each row of a spreadsheet through intake under this account, in one
 * transaction: a row whose identifier the account sent before changes that
 * unit; a new one is offered, while the account is under its limit. Rows with
 * problems never get here (spreadsheet.ts).
 */
export async function sendSheet(s: DisasterSession, c: OwnerScreenContext, rows: readonly SheetRow[], now: Date): Promise<SheetResult[]> {
  await s.client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`dlth:owner-offers:${c.account.id}`]);
  const units = await listOwnerUnits(s, c, now);
  const byId = new Map(units.map((u) => [u.submissionId, u]));
  let open = units.filter((u) => u.status !== 'withdrawn').length;
  const limit = await unitLimit(s, c);
  const results: SheetResult[] = [];
  for (const row of rows) {
    const submissionId = sheetSubmissionId(c.account.id, row.yourId);
    const held = byId.get(submissionId);
    if (held?.status === 'withdrawn') {
      results.push({ line: row.line, yourId: row.yourId, outcome: 'withdrawn_before', submissionId });
      continue;
    }
    if (!held) {
      if (open >= limit) {
        results.push({ line: row.line, yourId: row.yourId, outcome: 'over_limit', submissionId: null });
        continue;
      }
      open += 1;
    }
    const made = submissionFrom(row.values, submissionId);
    if (!made.ok) throw new Error(`row ${row.line} passed the spreadsheet check and failed the form check`);
    const result = await send(s, c, made.payload, now);
    const outcome: SheetOutcome = result.outcome === 'rejected' || result.sameAsEarlier === 'waiting' ? 'waiting'
      : !held ? 'offered'
      : result.outcome === 'duplicate' || result.outcome === 'ignored' ? 'unchanged' : 'changed';
    results.push({ line: row.line, yourId: row.yourId, outcome, submissionId });
  }
  return results;
}
