import type { ParseResult, SourceAdapter } from '../intake/adapters/adapter.js';
import { adapterForFormat } from '../intake/adapters/index.js';
import { formatAddress, type Address } from '../intake/canonical.js';
import type { Geocoder, PlaceFacts, PlaceLookup } from '../intake/geocoding/geocoder.js';
import { checkSuppliedLocation, LOCATION_IN_DOUBT, type LocationCheck } from '../intake/geocoding/location-check.js';
import { ingestRecord, unlinkRecord, type IntakeOptions, type IntakeResult } from '../intake/pipeline.js';
import type { GeoPoint, ProgramFit } from '../domain/types.js';
import { addressKey, buildingKey } from '../intake/address.js';
import { factsOf, findCandidates, rememberDistinct } from '../intake/candidates.js';
import { entryAccountIdOfRecord, entryAccountOfRecord, findHeldRecord, loadLinks, lockAddressKey, lockSourceRecord, newestRecordUnder, sentAgainCopyOf, separateLink, type EntryAccount } from '../intake/store.js';
import { audit as auditEntity, changeUnitStatus, decideProgramFit, type DisasterSession } from '../registry/repository.js';
import { getRecord, type RecordView } from './queue.js';

/**
 * What a reviewer may do. Twelve things, and nothing else:
 *
 *   close a rejected record, saying why nothing more is needed;
 *   put a rejected record through intake again, unchanged, under today's rules and data;
 *   give the map location of a rejected record whose address the street data
 *     cannot place, or whose own map location is in doubt, and put it through
 *     intake with that location;
 *   put a withdrawn unit back on offer, on the strength of a rejected record
 *     that offers it again, and put that record through intake;
 *   say a rejected record is a unit already held, and join it to that unit;
 *   say a rejected record is none of the held units it could be taken for,
 *     and put it through intake, which then leaves those units out;
 *   set the program fit of an available unit;
 *   put a paused unit back on offer, saying why the source that said it was
 *     gone should not be believed;
 *   take a record off a unit it was wrongly joined to, and put it through
 *     intake as a unit of its own;
 *   apply a record its source changed earlier than one already received,
 *     which says something not received before, saying why it should stand;
 *   vouch for the account that sent a new unit held back for want of a vouch;
 *   merge a unit into another that is the same dwelling, taking back the
 *     "different unit" decisions that kept them apart.
 *
 * A reviewer cannot edit a record, move a unit that is already registered,
 * apply a record intake refused for what it says, withdraw a unit, or change the status of a held or leased unit. Each of those is a rule nobody has agreed yet.
 * Every decision is one append-only row and one audit entry, written in the
 * same transaction as what it changed.
 */

/** A decision that cannot be made, with a reason fit to show the reviewer. */
export class ReviewRefused extends Error {
  override readonly name = 'ReviewRefused';
}

export const NOTE_MAX_LENGTH = 2000;

function cleanNote(note: string): string {
  const cleaned = note.trim();
  if (!cleaned) throw new ReviewRefused('A reason is required.');
  if (cleaned.length > NOTE_MAX_LENGTH) throw new ReviewRefused(`The reason is too long (${cleaned.length} characters; the most is ${NOTE_MAX_LENGTH}).`);
  return cleaned;
}

const UNIQUE_VIOLATION = '23505';

async function audit(s: DisasterSession, action: string, entityId: string, detail: object): Promise<void> {
  await s.client.query(
    'INSERT INTO audit_log (disaster_id, actor, action, entity, entity_id, detail) VALUES ($1, $2, $3, $4, $5, $6)',
    [s.disasterId, s.actor, action, 'raw_record', entityId, JSON.stringify(detail)],
  );
}

/** The record, if it is one a reviewer can still decide. */
async function openRecord(s: DisasterSession, rawRecordId: string): Promise<RecordView> {
  const record = await getRecord(s, rawRecordId);
  if (!record) throw new ReviewRefused('That record is not in this disaster.');
  if (record.outcome !== 'rejected') throw new ReviewRefused(`That record was ${record.outcome}, not rejected. There is nothing to decide.`);
  if (record.decision) throw new ReviewRefused(`That record was already decided by ${record.decision.actor}.`);
  return record;
}

/** Two reviewers deciding the same record at once: the second is refused. */
async function decideOnce<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    const e = error as { code?: string; constraint?: string };
    if (e.code === UNIQUE_VIOLATION && e.constraint === 'review_decisions_once_per_record') {
      throw new ReviewRefused('That record was decided by someone else a moment ago.');
    }
    throw error;
  }
}

/** Marks a rejected record as needing nothing further. Changes nothing else. */
export async function closeRecord(s: DisasterSession, rawRecordId: string, note: string): Promise<void> {
  const reason = cleanNote(note);
  await openRecord(s, rawRecordId);
  await decideOnce(() =>
    s.client.query(
      `INSERT INTO review_decisions (disaster_id, decision, raw_record_id, note, actor) VALUES ($1, 'closed', $2, $3, $4)`,
      [s.disasterId, rawRecordId, reason, s.actor],
    ));
  await audit(s, 'review.record_closed', rawRecordId, { note: reason });
}

/**
 * Why a rejected record cannot be put through intake again, or null if it can.
 * A record the source has sent again since is never re-run: intake treats
 * whatever it is given as the source's latest word, so re-running the older
 * record would put stale facts over newer ones.
 */
export function retryBlock(record: Pick<RecordView, 'purged' | 'format' | 'later' | 'outOfOrder'>): string | null {
  const blocked = runBlock(record);
  if (blocked) return blocked;
  // Intake would only set it aside again. Applying it is a decision of its own, with a reason.
  if (record.outOfOrder) return 'Its source changed this record earlier than one already received. It can be applied all the same, or closed.';
  return null;
}

function runBlock(record: Pick<RecordView, 'purged' | 'format' | 'later'>): string | null {
  if (record.purged) return "The record's contents were removed when the source's retention period ran out.";
  if (!adapterForFormat(record.format)) return `Nothing here can read the format "${record.format}" any more.`;
  if (record.later) return `The source has sent this record again since (${record.later.outcome}). Only its newest record can be run.`;
  return null;
}

/**
 * Why a rejected record cannot be applied late, or null if it can. Only a
 * record intake set aside as older than one already received can be, and only
 * while nothing has arrived in order under its identifier since.
 */
export function lateBlock(record: Pick<RecordView, 'purged' | 'format' | 'later' | 'outOfOrder'>): string | null {
  if (!record.outOfOrder) return 'Intake did not set this record aside as older than one already received.';
  return runBlock(record);
}

type Readable = Extract<ParseResult, { ok: true }>;

/**
 * The stored record, read again and safe to run: nothing newer has arrived
 * under its identifier, and nothing can until this transaction ends.
 */
async function readyToRun(
  s: DisasterSession,
  record: RecordView,
  late = false,
): Promise<{ adapter: SourceAdapter; payload: unknown; parsed: Readable; sender: { enteredBy?: EntryAccount } }> {
  const blocked = late ? lateBlock(record) : retryBlock(record);
  if (blocked) throw new ReviewRefused(blocked);
  const adapter = adapterForFormat(record.format)!;

  // A record stored without the source's identifier (unreadable when it
  // arrived) is checked again here, now that the identifier can be read.
  // Run from the text the record arrived as, so the new record is the same to the byte.
  // A record stored before the text was kept is run from the database's copy.
  const payload: unknown = record.payloadText === null ? record.payload : JSON.parse(record.payloadText);
  const parsed = adapter.parse(payload);
  if (!parsed.ok) throw new ReviewRefused(`The record still cannot be read: ${parsed.reasons.join('; ')}`);
  const sourceRef = parsed.kind === 'removal' ? parsed.removal.sourceRef : parsed.listing.sourceRef;
  // Wait for any record under this identifier that is arriving right now, so the check below sees it.
  await lockSourceRecord(s, record.sourceId, sourceRef);
  const later = await s.client.query(
    `SELECT 1 FROM raw_records l, raw_records me
      WHERE me.id = $1 AND l.disaster_id = me.disaster_id AND l.source_id = me.source_id AND l.source_ref = $2
        AND l.arrival_no > me.arrival_no
        AND NOT l.out_of_order
        AND NOT ${sentAgainCopyOf('l', 'me')}
      LIMIT 1`,
    [record.id, sourceRef],
  );
  if (later.rows.length > 0) throw new ReviewRefused('The source has sent this record again since. Only its newest record can be run.');
  // The record runs again as the account that sent it. A reviewer running a
  // record does not make it theirs, or anyone else's: a record that named no
  // account still names none, and intake turns it away as it would on arrival.
  const enteredBy = await entryAccountOfRecord(s, record.id);
  return { adapter, payload, parsed, sender: enteredBy ? { enteredBy } : {} };
}

/**
 * Puts a rejected record through intake again exactly as it was received, with
 * its original time of receipt. Use it when what stopped the record has since
 * changed: rent data or street data was loaded, or the unit it concerns is
 * available again. The result is a new raw record with its own decision, which
 * may be another rejection.
 */
export async function retryRecord(s: DisasterSession, rawRecordId: string, options: IntakeOptions = {}): Promise<IntakeResult> {
  const record = await openRecord(s, rawRecordId);
  const { adapter, payload, sender } = await readyToRun(s, record);

  const result = await ingestRecord(s, record.sourceId, adapter, payload, record.receivedAt, { ...options, ...sender });
  await decideOnce(() =>
    s.client.query(
      `INSERT INTO review_decisions (disaster_id, decision, raw_record_id, result_raw_record_id, actor) VALUES ($1, 'retried', $2, $3, $4)`,
      [s.disasterId, rawRecordId, result.rawRecordId, s.actor],
    ));
  await audit(s, 'review.record_retried', rawRecordId, { resultRawRecordId: result.rawRecordId, outcome: result.outcome });
  return result;
}

/**
 * Vouches for the account that sent a record held back because its source
 * makes new accounts wait (migration 027), and runs the record again. The
 * vouch stands for every later record of the account. Other records of the
 * account already waiting are not run here: each is run again by itself.
 *
 * What the reviewer has looked at is theirs to say in the reason. Nothing
 * here checks ownership: no source of ownership records is connected.
 */
export async function vouchForAccount(s: DisasterSession, rawRecordId: string, note: string, options: IntakeOptions = {}): Promise<IntakeResult> {
  const reason = cleanNote(note);
  const record = await openRecord(s, rawRecordId);
  if (!record.accountWaits) throw new ReviewRefused('This record is not held back for want of a vouch. There is no account to vouch for here.');
  const { adapter, payload, sender } = await readyToRun(s, record);
  const account = await s.client.query<{ entry_account_id: string }>('SELECT entry_account_id FROM raw_records WHERE id = $1', [rawRecordId]);
  const accountId = account.rows[0]!.entry_account_id;
  try {
    await s.client.query(
      'INSERT INTO entry_account_vouches (disaster_id, entry_account_id, raw_record_id, note, actor) VALUES ($1, $2, $3, $4, $5)',
      [s.disasterId, accountId, rawRecordId, reason, s.actor],
    );
  } catch (error) {
    if ((error as { code?: string }).code === UNIQUE_VIOLATION) throw new ReviewRefused('Someone vouched for this account a moment ago. Run the record again instead.');
    throw error;
  }
  const result = await ingestRecord(s, record.sourceId, adapter, payload, record.receivedAt, { ...options, ...sender });
  await decideOnce(() =>
    s.client.query(
      `INSERT INTO review_decisions (disaster_id, decision, raw_record_id, result_raw_record_id, note, actor) VALUES ($1, 'vouched', $2, $3, $4, $5)`,
      [s.disasterId, rawRecordId, result.rawRecordId, reason, s.actor],
    ));
  await audit(s, 'review.account_vouched', rawRecordId, { entryAccountId: accountId, resultRawRecordId: result.rawRecordId, outcome: result.outcome, note: reason });
  return result;
}

/**
 * Applies a record intake set aside because its source changed it earlier
 * than one already received, and which says something not received before.
 * Use it when the record is the source's true latest word all the same: a
 * correction the source stamped with an old time, or a newer record that was
 * itself the mistake. The record goes through intake exactly as it was
 * received, is not measured against the record it was older than, and becomes
 * the record the next one has to follow. The result is a new raw record with
 * its own decision, which may be a rejection for another reason.
 *
 * Where two such records are waiting under one identifier, the one its source
 * changed later is decided first: applying the earlier one would leave the
 * later one unable to be run.
 */
export async function applyLateRecord(s: DisasterSession, rawRecordId: string, note: string, options: IntakeOptions = {}): Promise<IntakeResult> {
  const reason = cleanNote(note);
  const record = await openRecord(s, rawRecordId);
  const { adapter, payload, sender } = await readyToRun(s, record, true);
  const waiting = await s.client.query<{ source_modified_at: Date }>(
    `SELECT o.source_modified_at FROM raw_records o, raw_records me
      WHERE me.id = $1 AND o.id <> me.id AND o.disaster_id = me.disaster_id AND o.source_id = me.source_id AND o.source_ref = me.source_ref
        AND o.out_of_order AND o.outcome = 'rejected' AND o.source_modified_at > me.source_modified_at
        AND NOT EXISTS (SELECT 1 FROM review_decisions d WHERE d.raw_record_id = o.id)
      ORDER BY o.source_modified_at DESC LIMIT 1`,
    [rawRecordId],
  );
  if (waiting.rows[0]) {
    throw new ReviewRefused(`Another record from this source under the same identifier is waiting too, and its source changed it later (${waiting.rows[0].source_modified_at.toISOString()}). Decide that one first.`);
  }

  const result = await ingestRecord(s, record.sourceId, adapter, payload, record.receivedAt, { ...options, ...sender, applyOlder: true });
  await decideOnce(() =>
    s.client.query(
      `INSERT INTO review_decisions (disaster_id, decision, raw_record_id, result_raw_record_id, note, actor) VALUES ($1, 'applied_late', $2, $3, $4, $5)`,
      [s.disasterId, rawRecordId, result.rawRecordId, reason, s.actor],
    ));
  await audit(s, 'review.record_applied_late', rawRecordId, { resultRawRecordId: result.rawRecordId, outcome: result.outcome, resultUnitId: result.unitId, note: reason });
  return result;
}

/**
 * Placing a record on the map by hand.
 *
 * About one cleanly typed address in four cannot be placed from the street
 * data (docs/research/geocoder-accuracy-trial.md), most often because the
 * street is not in it. Those units are real, so a reviewer may give the
 * location. A hand-typed point can be wrong in ways no rule here can see, so:
 *
 *   - it is only taken where the street data fails. If the address can now be
 *     placed automatically, that is what happens instead;
 *   - the point must be in the state the address names;
 *   - the reviewer is first shown what the street data has at the point (the
 *     county, the streets nearby, the street the address names) and where the
 *     point lies against the disaster's areas, and must then confirm;
 *   - the reviewer must say where the coordinates came from;
 *   - the point, the reason and what was shown are kept with the decision, and
 *     the unit records that a person placed it.
 *
 * The same is offered for a record that came with a map location intake put
 * in doubt (intake/geocoding/location-check.ts): the record's point and the
 * street data disagree, no rule can say which is right, and a person can.
 * There the reviewer is also shown the record's own point, why it is in doubt
 * and where the street data places the address, and may give either of those
 * points or a third. That the street data can place the address does not
 * stop this placement: it is one of the two answers that disagree.
 *
 * After that the record goes through intake as usual, so it can still be
 * rejected: no rent area at the point, or an existing unit at the same address
 * too far away.
 */

/** Coordinates with fewer decimal places than this are refused: three places is a city block, four is about 11 meters. */
export const COORDINATE_MIN_DECIMALS = 4;

/** What a reviewer typed. Text, as it came from the form. */
export interface PlacementInput {
  lat: string;
  lon: string;
  note: string;
}

export interface PlacementTools {
  geocoder: Geocoder;
  places: PlaceLookup;
}

/** Where a point lies against the areas FEMA set for the disaster. */
export type PlacementZone = 'declared_area' | 'commute_perimeter' | 'outside';

/** What the reviewer is shown before confirming, and what is kept with the decision. */
export interface PlacementCheck {
  address: Address;
  addressText: string;
  location: GeoPoint;
  note: string;
  /** Why the address could not be placed automatically, in the geocoder's words. Null when it can be, which only happens for a record whose own location is in doubt. */
  geocoderRefusal: string | null;
  /** The map location the record came with and why it is in doubt. Null for a record that came with none. */
  supplied: { location: GeoPoint; check: LocationCheck } | null;
  /** What the street data has at the point the reviewer gave. */
  facts: PlaceFacts;
  zone: PlacementZone;
}

function parseCoordinate(text: string, name: 'Latitude' | 'Longitude', limit: number): number {
  const typed = text.trim();
  if (!typed) throw new ReviewRefused(`${name} is required.`);
  if (!/^[+-]?\d{1,3}\.\d+$/.test(typed)) {
    throw new ReviewRefused(`${name} must be in decimal degrees, for example ${name === 'Latitude' ? '40.7756' : '-111.8881'}.`);
  }
  if (typed.split('.')[1]!.length < COORDINATE_MIN_DECIMALS) {
    throw new ReviewRefused(`${name} needs at least ${COORDINATE_MIN_DECIMALS} decimal places. Fewer cannot tell one building from the next.`);
  }
  const value = Number(typed);
  if (!Number.isFinite(value) || Math.abs(value) > limit) throw new ReviewRefused(`${name} must be between -${limit} and ${limit}.`);
  return value;
}

/** Reads the two coordinates a reviewer typed. Refuses anything that is not a precise point on the globe. */
export function parseCoordinates(lat: string, lon: string): GeoPoint {
  return { lat: parseCoordinate(lat, 'Latitude', 90), lon: parseCoordinate(lon, 'Longitude', 180) };
}

/**
 * Why a rejected record cannot be placed by hand, or null if it may be tried.
 * Reads only the record itself and intake's reason for rejecting it. Whether
 * the street data can now place the address, whether the record's own location
 * is still in doubt, and whether a unit is already held for the record, are
 * checked when the reviewer asks.
 */
export function placementBlock(record: Pick<RecordView, 'purged' | 'format' | 'later' | 'outOfOrder' | 'payload' | 'detail'>): string | null {
  const blocked = retryBlock(record);
  if (blocked) return blocked;
  const parsed = adapterForFormat(record.format)!.parse(record.payload);
  if (!parsed.ok) return 'The record cannot be read, so it has no address to place.';
  if (parsed.kind !== 'listing') return 'The record withdraws a unit. It has no location to give.';
  if (parsed.listing.location && !record.detail.startsWith(LOCATION_IN_DOUBT)) return 'The record came with its own map location, and intake did not put it in doubt.';
  return null;
}

async function inspectPlacement(
  s: DisasterSession,
  record: RecordView,
  parsed: Readable,
  input: PlacementInput,
  tools: PlacementTools,
): Promise<PlacementCheck> {
  const note = cleanNote(input.note);
  const location = parseCoordinates(input.lat, input.lon);
  if (parsed.kind !== 'listing') throw new ReviewRefused('The record withdraws a unit. It has no location to give.');
  const listing = parsed.listing;
  if (await findHeldRecord(s, record.sourceId, listing.sourceRef)) {
    throw new ReviewRefused('A unit is already registered for this record. A record does not move a registered unit.');
  }

  let geocoderRefusal: string | null;
  let supplied: PlacementCheck['supplied'] = null;
  if (listing.location) {
    const check = await checkSuppliedLocation(tools, listing.location, listing.address);
    if (check.result !== 'doubt') {
      throw new ReviewRefused('The record came with its own map location, and the street data does not put it in doubt now. Run the record again instead of placing it by hand.');
    }
    supplied = { location: listing.location, check };
    geocoderRefusal = check.geocoderRefusal;
  } else {
    const found = await tools.geocoder.geocode(listing.address);
    if (found.ok) {
      throw new ReviewRefused(
        `The street data can now place this address ("${found.matchedAddress}"). Run the record again instead of placing it by hand.`,
      );
    }
    geocoderRefusal = found.reason;
  }
  const facts = await tools.places.whatIsAt(location, listing.address);
  if (facts.state === null) throw new ReviewRefused('That point is not in any state or territory. Check the coordinates, and the sign of the longitude.');
  if (facts.state !== listing.address.state.toUpperCase()) {
    throw new ReviewRefused(`That point is in ${facts.state}${facts.county ? ` (${facts.county})` : ''}, and the address is in ${listing.address.state}. Check the coordinates.`);
  }
  const zone = await s.client.query<{ declared: boolean; perimeter: boolean }>(
    `SELECT ST_Covers(declared_area, p) AS declared, ST_Covers(commute_perimeter, p) AS perimeter
       FROM disasters, ST_SetSRID(ST_MakePoint($2, $3), 4326) AS p
      WHERE id = $1`,
    [s.disasterId, location.lon, location.lat],
  );
  const z = zone.rows[0];
  if (!z) throw new Error(`disaster ${s.disasterId} not found`);
  return {
    address: listing.address, addressText: formatAddress(listing.address), location, note, geocoderRefusal, supplied, facts,
    zone: z.declared ? 'declared_area' : z.perimeter ? 'commute_perimeter' : 'outside',
  };
}

/**
 * What a reviewer is shown before they confirm a location: where the point is
 * and what the street data has there. Changes nothing. Refuses a location that
 * cannot be taken at all.
 */
export async function checkPlacement(s: DisasterSession, rawRecordId: string, input: PlacementInput, tools: PlacementTools): Promise<PlacementCheck> {
  const record = await openRecord(s, rawRecordId);
  const { parsed } = await readyToRun(s, record);
  return inspectPlacement(s, record, parsed, input, tools);
}

/**
 * Puts a rejected record through intake with the location the reviewer gave.
 * Every check made for the preview is made again here, because the street
 * data, the record or the unit may have changed since the reviewer looked.
 */
export async function placeRecord(s: DisasterSession, rawRecordId: string, input: PlacementInput, tools: PlacementTools, options: Pick<IntakeOptions, 'rentAsOf'> = {}): Promise<IntakeResult> {
  const record = await openRecord(s, rawRecordId);
  const { adapter, payload, parsed, sender } = await readyToRun(s, record);
  const check = await inspectPlacement(s, record, parsed, input, tools);

  const result = await ingestRecord(s, record.sourceId, adapter, payload, record.receivedAt, { ...options, ...sender, ...tools, placement: { location: check.location } });
  const evidence = {
    address: check.addressText, geocoderRefusal: check.geocoderRefusal, zone: check.zone, ...check.facts,
    // For a record that came with a location: that point, and what put it in doubt.
    ...(check.supplied ? { suppliedLocation: check.supplied.location, suppliedCheck: check.supplied.check } : {}),
  };
  await decideOnce(() =>
    s.client.query(
      `INSERT INTO review_decisions (disaster_id, decision, raw_record_id, result_raw_record_id, note, actor, placed_lat, placed_lon, placed_evidence)
       VALUES ($1, 'placed', $2, $3, $4, $5, $6, $7, $8)`,
      [s.disasterId, rawRecordId, result.rawRecordId, check.note, s.actor, check.location.lat, check.location.lon, JSON.stringify(evidence)],
    ));
  await audit(s, 'review.record_placed', rawRecordId, {
    resultRawRecordId: result.rawRecordId, outcome: result.outcome, unitId: result.unitId, location: check.location, note: check.note, evidence,
  });
  return result;
}

/**
 * Relisting a withdrawn unit.
 *
 * Intake never brings a withdrawn unit back by itself: any offer of one is
 * rejected for a person to look at, because a stale feed offering a unit its
 * landlord took back looks exactly like a unit that is on the market again.
 * The reviewer decides which it is and says what that rests on. Then:
 *
 *   - the unit becomes available, with the reviewer's reason in its status
 *     history;
 *   - the record that offered it goes through intake unchanged, so whatever it
 *     changes is applied under the usual rules. The unit is worked out again
 *     from every source that still offers it, this record's among them. A
 *     source that has said the unit is gone is left out, so if that was the
 *     source the unit was registered from, the unit comes back saying what the
 *     others say. Its address and map location stay as registered;
 *   - if intake would still reject the record, nothing happens at all. A unit
 *     is never left relisted on the strength of a record that was not taken.
 *
 * Relisting is not the landlord confirming vacancy. Unless the record itself
 * carries the landlord's word, the unit is not matched until the landlord
 * answers a vacancy check.
 */

/**
 * Why a rejected record cannot be used to relist a unit, or null if it may be
 * tried. Reads only what the record page already holds; the unit's status is
 * read again, under a lock, when the reviewer decides.
 */
export function relistBlock(record: Pick<RecordView, 'purged' | 'format' | 'later' | 'outOfOrder' | 'payload' | 'unit'>): string | null {
  if (!record.unit) return 'The record does not concern a registered unit.';
  if (record.unit.status !== 'withdrawn') return `The unit is ${record.unit.status}, not withdrawn.`;
  const blocked = retryBlock(record);
  if (blocked) return blocked;
  const parsed = adapterForFormat(record.format)!.parse(record.payload);
  if (!parsed.ok) return 'The record cannot be read, so it offers nothing.';
  if (parsed.kind !== 'listing') return 'The record withdraws a unit. It does not offer one.';
  return null;
}

/**
 * Makes the withdrawn unit a rejected record concerns available again, then
 * puts that record through intake. All or nothing: if intake rejects the
 * record again, the unit stays withdrawn and the record stays on the queue.
 */
export async function relistRecord(s: DisasterSession, rawRecordId: string, note: string, options: IntakeOptions = {}): Promise<IntakeResult> {
  const reason = cleanNote(note);
  const record = await openRecord(s, rawRecordId);
  const blocked = relistBlock(record);
  if (blocked) throw new ReviewRefused(blocked);
  const { adapter, payload, parsed, sender } = await readyToRun(s, record);
  const unitId = record.unitId!;
  // A record not yet joined to the unit is joined by this decision: saying the
  // record offers the unit again is saying it is that unit. So a check that
  // fails does not stop it. What the checks said is kept with the link.
  const linked = parsed.kind === 'listing' && (await findHeldRecord(s, record.sourceId, parsed.listing.sourceRef)) !== null;
  const run: IntakeOptions = linked ? options : { ...options, sameUnit: { unitId } };

  // The status may have changed since the page was shown. Whoever holds this lock decides.
  const unit = await s.client.query<{ status: string }>('SELECT status FROM units WHERE id = $1 FOR UPDATE', [unitId]);
  const status = unit.rows[0]?.status;
  if (status !== 'withdrawn') {
    throw new ReviewRefused(`The unit is ${status ?? 'gone'} now, not withdrawn.${status === 'available' ? ' Run the record again instead.' : ''}`);
  }

  await s.client.query('SAVEPOINT relist');
  await changeUnitStatus(s, unitId, 'available', `relisted in review: ${reason}`);
  const result = await ingestRecord(s, record.sourceId, adapter, payload, record.receivedAt, { ...run, ...sender });
  if (result.outcome === 'rejected') {
    await s.client.query('ROLLBACK TO SAVEPOINT relist');
    throw new ReviewRefused(`Nothing was changed. With the unit available again, intake would still reject this record: ${result.detail}`);
  }
  if (result.unitId !== unitId) throw new Error(`relisting unit ${unitId}: the record went to unit ${result.unitId ?? 'none'} instead`);
  await s.client.query('RELEASE SAVEPOINT relist');

  await decideOnce(() =>
    s.client.query(
      `INSERT INTO review_decisions (disaster_id, decision, raw_record_id, result_raw_record_id, unit_id, note, actor)
       VALUES ($1, 'relisted', $2, $3, $4, $5, $6)`,
      [s.disasterId, rawRecordId, result.rawRecordId, unitId, reason, s.actor],
    ));
  await audit(s, 'review.unit_relisted', rawRecordId, { unitId, resultRawRecordId: result.rawRecordId, outcome: result.outcome, note: reason });
  return result;
}

/**
 * The same unit, or a different one.
 *
 * Intake joins a record to a held unit by itself only when the address is
 * exactly the same, every check passes and one unit qualifies. Anything else
 * that might be a held unit is rejected for a person: a check failed, several
 * units qualify, or the street address is the same and only one side gives a
 * unit number. The reviewer is shown each such unit beside the record and says
 * one of two things.
 *
 * "The same unit": the record is joined to the unit the reviewer names,
 * whatever the checks said. What they said, and who decided, is kept with the
 * link. From then on the record's source is one of the unit's sources like any
 * other, and the unit is worked out again from all of them. All or nothing: if
 * intake still refuses (the unit is held or leased and the record would change
 * it, or the unit is no longer one the record could be taken for), nothing
 * changes. A withdrawn unit is not joined this way: relisting is the way back.
 *
 * "A different unit": every unit the record could be taken for is remembered
 * as not being this record's unit, for this source's identifier, for good.
 * The record then goes through intake, which leaves those units out, so it is
 * registered as a unit of its own unless something else stops it. The decision
 * stands even if intake rejects the record again for another reason.
 *
 * A wrong "same" mixes two units' facts under the priority order. It is
 * undone by separating the record from the unit (see separateRecord). A wrong
 * "different" holds one unit twice, and cannot be undone from this screen.
 */

/** The listing a rejected record carries, if it is one that could be joined to a unit or told apart from one. */
async function unjoinedListing(s: DisasterSession, record: RecordView, parsed: Readable) {
  if (parsed.kind !== 'listing') throw new ReviewRefused('The record withdraws a unit. It does not describe one.');
  if (await findHeldRecord(s, record.sourceId, parsed.listing.sourceRef)) {
    throw new ReviewRefused('This record is already joined to a unit. Run it again instead.');
  }
  return parsed.listing;
}

/**
 * Joins a rejected record to the held unit a reviewer says it is, by putting
 * the record through intake with that word.
 */
export async function sameUnitRecord(s: DisasterSession, rawRecordId: string, unitId: string, note: string, options: IntakeOptions = {}): Promise<IntakeResult> {
  const reason = cleanNote(note);
  const record = await openRecord(s, rawRecordId);
  const { adapter, payload, parsed, sender } = await readyToRun(s, record);
  await unjoinedListing(s, record, parsed);

  await s.client.query('SAVEPOINT same_unit');
  const result = await ingestRecord(s, record.sourceId, adapter, payload, record.receivedAt, { ...options, ...sender, sameUnit: { unitId } });
  if (result.outcome === 'rejected') {
    await s.client.query('ROLLBACK TO SAVEPOINT same_unit');
    throw new ReviewRefused(`Nothing was changed. The record could not be joined to that unit: ${result.detail}`);
  }
  if (result.unitId !== unitId) throw new Error(`joining a record to unit ${unitId}: the record went to unit ${result.unitId ?? 'none'} instead`);
  await s.client.query('RELEASE SAVEPOINT same_unit');

  await decideOnce(() =>
    s.client.query(
      `INSERT INTO review_decisions (disaster_id, decision, raw_record_id, result_raw_record_id, unit_id, note, actor)
       VALUES ($1, 'same_unit', $2, $3, $4, $5, $6)`,
      [s.disasterId, rawRecordId, result.rawRecordId, unitId, reason, s.actor],
    ));
  await audit(s, 'review.record_same_unit', rawRecordId, { unitId, resultRawRecordId: result.rawRecordId, outcome: result.outcome, note: reason });
  return result;
}

/**
 * Remembers that a rejected record is none of the held units it could be taken
 * for, and puts it through intake. `shownUnitIds` are the units the reviewer
 * was shown: if the units the record could be taken for are no longer exactly
 * those, nothing is done and the reviewer looks again.
 */
export async function differentUnitRecord(
  s: DisasterSession,
  rawRecordId: string,
  shownUnitIds: readonly string[],
  note: string,
  options: IntakeOptions = {},
): Promise<IntakeResult> {
  const reason = cleanNote(note);
  const record = await openRecord(s, rawRecordId);
  const { adapter, payload, parsed, sender } = await readyToRun(s, record);
  const listing = await unjoinedListing(s, record, parsed);

  // From here no unit can be registered or joined at this street address until the transaction ends.
  await lockAddressKey(s, buildingKey(addressKey(listing.address)));
  // Compared as the reviewer saw it: at the record's own map location, if it has one.
  const standing = (await findCandidates(s, factsOf(record.sourceId, listing, listing.location ?? null, await entryAccountIdOfRecord(s, record.id)))).filter((c) => c.blocking);
  if (standing.length === 0) throw new ReviewRefused('There is no held unit this record could be taken for any more. Run the record again instead.');
  const shown = new Set(shownUnitIds);
  if (shown.size !== standing.length || standing.some((c) => !shown.has(c.unitId))) {
    throw new ReviewRefused('The units this record could be taken for have changed since the page was shown. Nothing was changed. Look at them again.');
  }
  const unitIds = standing.map((c) => c.unitId);
  for (const unitId of unitIds) {
    await rememberDistinct(s, { unitId, sourceId: record.sourceId, sourceRef: listing.sourceRef, rawRecordId });
  }

  const result = await ingestRecord(s, record.sourceId, adapter, payload, record.receivedAt, { ...options, ...sender });
  await decideOnce(() =>
    s.client.query(
      `INSERT INTO review_decisions (disaster_id, decision, raw_record_id, result_raw_record_id, note, actor) VALUES ($1, 'different_unit', $2, $3, $4, $5)`,
      [s.disasterId, rawRecordId, result.rawRecordId, reason, s.actor],
    ));
  await audit(s, 'review.record_different_unit', rawRecordId, {
    unitIds, resultRawRecordId: result.rawRecordId, outcome: result.outcome, resultUnitId: result.unitId, note: reason,
  });
  return result;
}

export const REVIEW_PROGRAM_FITS = ['direct_lease', 'rental_assistance_referral'] as const satisfies readonly ProgramFit[];
export type ReviewProgramFit = (typeof REVIEW_PROGRAM_FITS)[number];

/**
 * Sets which program an available unit fits, with the reviewer's reason. From
 * then on a record from the source does not change it. A reviewer can decide
 * again to correct a mistake, while the unit is still available.
 */
export async function setProgramFit(s: DisasterSession, unitId: string, to: ReviewProgramFit, note: string): Promise<void> {
  const reason = cleanNote(note);
  if (!REVIEW_PROGRAM_FITS.includes(to)) throw new ReviewRefused('Choose Direct Lease or Rental Assistance referral.');
  const unit = await s.client.query<{ status: string; program_fit: ProgramFit }>('SELECT status, program_fit FROM units WHERE id = $1 FOR UPDATE', [unitId]);
  const current = unit.rows[0];
  if (!current) throw new ReviewRefused('That unit is not in this disaster.');
  if (current.status !== 'available') {
    throw new ReviewRefused(`The unit is ${current.status}. Program fit can only be set while a unit is available.`);
  }
  if (current.program_fit === to) throw new ReviewRefused('The unit already has that program fit.');

  const { from } = await decideProgramFit(s, unitId, to, reason);
  await s.client.query(
    `INSERT INTO review_decisions (disaster_id, decision, unit_id, program_fit_from, program_fit_to, note, actor)
     VALUES ($1, 'program_fit', $2, $3, $4, $5, $6)`,
    [s.disasterId, unitId, from, to, reason, s.actor],
  );
}

/**
 * Puts a paused unit back on offer on the reviewer's word, with the reason.
 *
 * A unit is paused because a source said it is gone and its owner or manager
 * has not confirmed it since (see registry recordSaidGone). The reviewer is
 * saying that source should not be believed here. That is not a landlord's
 * confirmation: the unit's last confirmation stays what it was, so the unit
 * still reaches a caseworker only when that is recent enough. And the source
 * stays marked as no longer offering the unit until it offers it again.
 *
 * A source that says "gone" again later pauses the unit again.
 */
export async function restoreUnit(s: DisasterSession, unitId: string, note: string): Promise<void> {
  const reason = cleanNote(note);
  const unit = await s.client.query<{ status: string; unanswered_gone_at: Date | null }>(
    'SELECT status, unanswered_gone_at FROM units WHERE id = $1 FOR UPDATE',
    [unitId],
  );
  const current = unit.rows[0];
  if (!current) throw new ReviewRefused('That unit is not in this disaster.');
  if (current.status !== 'paused') throw new ReviewRefused(`The unit is ${current.status}, not paused. There is nothing to restore.`);

  const reached = await changeUnitStatus(s, unitId, 'available', `restored in review: ${reason}`);
  if (reached !== 'available') throw new Error(`unit ${unitId} was restored and is ${reached}`);
  await s.client.query(
    `INSERT INTO review_decisions (disaster_id, decision, unit_id, note, actor) VALUES ($1, 'restored', $2, $3, $4)`,
    [s.disasterId, unitId, reason, s.actor],
  );
  await auditEntity(s, 'review.unit_restored', 'unit', unitId, { saidGoneAt: current.unanswered_gone_at, note: reason });
}

export interface Separated {
  /** What taking the record off changed about the unit, in words. */
  changes: string[];
  /** The unit was on offer and was taken off it: no record that is left offers it, or a source's "gone" is unanswered again. */
  paused: boolean;
  /** How many vacancy confirmations went with the record and no longer count for the unit. */
  confirmationsSetAside: number;
  /** How many requests for a confirmation went with the record. */
  requestsSetAside: number;
  /** One of those confirmations said the unit was no longer vacant. The unit is not brought back by the separation. */
  saidNotVacantSetAside: boolean;
  /** A "gone" from a record left on the unit is unanswered again, because what answered it went with the record. */
  goneUnanswered: boolean;
  /** What intake did with the separated record when it was run again. Null if it was not run. */
  rerun: IntakeResult | null;
  /** Why the separated record was not run again, when it was not. */
  notRun: string | null;
}

/**
 * Takes a record off a unit it was wrongly joined to, with the reviewer's
 * reason, whether intake joined it or a reviewer did. This is how a wrong
 * "same unit" is undone.
 *
 * The unit is worked out again from the records that are left, and the pair is
 * remembered as different units (see intake unlinkRecord for what is and is
 * not done). The source's newest record under the identifier is then put
 * through intake as it was received, so that the unit it really describes is
 * registered. That may end in another rejection, or may not be possible (the
 * record's contents were removed, or the source's last word was that the
 * listing is gone). The separation stands either way, and the result says
 * which.
 *
 * Where a unit carries three records and the one it was registered from is the
 * odd one out, the other two are each separated: the registering record stays.
 */
export async function separateRecord(
  s: DisasterSession,
  unitId: string,
  sourceId: string,
  sourceRef: string,
  note: string,
  options: IntakeOptions = {},
): Promise<Separated> {
  const reason = cleanNote(note);
  const unit = await s.client.query('SELECT 1 FROM units WHERE id = $1', [unitId]);
  if (unit.rows.length === 0) throw new ReviewRefused('That unit is not in this disaster.');
  const unlinked = await unlinkRecord(s, unitId, sourceId, sourceRef, options.rentAsOf);
  if (!unlinked.ok) throw new ReviewRefused(unlinked.reason);

  // The record lock is held, so nothing newer can arrive under the identifier before this ends.
  let rerun: IntakeResult | null = null;
  let notRun: string | null = null;
  const newest = await newestRecordUnder(s, sourceId, sourceRef);
  const adapter = newest ? adapterForFormat(newest.format) : undefined;
  if (!newest) notRun = 'No stored record is left under its identifier.';
  else if (newest.purged) notRun = "The record's contents were removed when the source's retention period ran out. It is registered when its source sends it again.";
  else if (!adapter) notRun = `Nothing here can read the format "${newest.format}" any more.`;
  else {
    const payload: unknown = newest.payloadText === null ? newest.payload : JSON.parse(newest.payloadText);
    const parsed = adapter.parse(payload);
    if (!parsed.ok) notRun = `The record cannot be read: ${parsed.reasons.join('; ')}`;
    else if (parsed.kind !== 'listing') notRun = "The source's last word under this identifier is that the listing is gone, so there is no unit to register.";
    else {
      const enteredBy = await entryAccountOfRecord(s, newest.id);
      rerun = await ingestRecord(s, sourceId, adapter, payload, newest.receivedAt, { ...options, ...(enteredBy ? { enteredBy } : {}) });
      if (rerun.unitId === unitId && rerun.outcome !== 'rejected') throw new Error(`separating a record from unit ${unitId}: intake joined it to the unit again`);
    }
  }

  await s.client.query(
    `INSERT INTO review_decisions (disaster_id, decision, unit_id, separation_id, result_raw_record_id, note, actor)
     VALUES ($1, 'separated', $2, $3, $4, $5, $6)`,
    [s.disasterId, unitId, unlinked.separationId, rerun?.rawRecordId ?? null, reason, s.actor],
  );
  await auditEntity(s, 'review.record_separated', 'unit', unitId, {
    sourceId, sourceRef, separationId: unlinked.separationId, rawRecordId: unlinked.rawRecordId, changes: unlinked.changes, paused: unlinked.paused,
    confirmationsSetAside: unlinked.confirmationsSetAside, requestsSetAside: unlinked.requestsSetAside, saidNotVacantSetAside: unlinked.saidNotVacantSetAside,
    goneUnanswered: unlinked.goneUnanswered, resultRawRecordId: rerun?.rawRecordId ?? null, resultOutcome: rerun?.outcome ?? null,
    resultUnitId: rerun?.unitId ?? null, notRun, note: reason,
  });
  return {
    changes: unlinked.changes, paused: unlinked.paused, confirmationsSetAside: unlinked.confirmationsSetAside, requestsSetAside: unlinked.requestsSetAside,
    saidNotVacantSetAside: unlinked.saidNotVacantSetAside, goneUnanswered: unlinked.goneUnanswered, rerun, notRun,
  };
}

/**
 * Merges one unit into another that is the same dwelling, for when a
 * "different unit" decision, or intake, made one dwelling two units.
 *
 * Every record linked to the unit merged away is taken off it and run
 * through intake again, joined to the other unit as a reviewer's "same unit"
 * joins it: whatever the checks say, recorded as this reviewer's word. The
 * "different unit" decisions between those records and the other unit are
 * taken back first, or intake would not offer the unit. The unit merged away
 * is withdrawn, and keeps its history and its vacancy confirmations: the
 * unit it was merged into is matched only once its own confirmation is fresh.
 *
 * All or nothing. Refused, with nothing changed, when either unit is held,
 * leased or withdrawn, when a record cannot be run again (its contents
 * purged, or its source's last word is that it is gone), or when intake will
 * not join a record to the other unit. Such a record can be separated first.
 */
export async function mergeUnits(s: DisasterSession, fromUnitId: string, intoUnitId: string, note: string, options: IntakeOptions = {}): Promise<{ mergeId: number; results: IntakeResult[] }> {
  const reason = cleanNote(note);
  if (fromUnitId === intoUnitId) throw new ReviewRefused('A unit cannot be merged into itself.');
  // Both units, in a fixed order so two merges between the same pair cannot deadlock.
  const units = await s.client.query<{ id: string; status: string }>('SELECT id, status FROM units WHERE id = ANY ($1::uuid[]) ORDER BY id FOR UPDATE', [[fromUnitId, intoUnitId]]);
  const from = units.rows.find((u) => u.id === fromUnitId);
  const into = units.rows.find((u) => u.id === intoUnitId);
  if (!from || !into) throw new ReviewRefused('That unit is not in this disaster.');
  for (const [unit, which] of [[from, 'The unit to merge away'], [into, 'The unit to merge into']] as const) {
    if (unit.status !== 'available' && unit.status !== 'paused') throw new ReviewRefused(`${which} is ${unit.status}. Only available or paused units can be merged. Nothing was changed.`);
  }

  const links = await loadLinks(s, fromUnitId);
  if (links.length === 0) throw new ReviewRefused('The unit to merge away carries no records. Nothing was changed.');
  // Every record must be runnable before anything changes. Joined records first, the one the unit was registered from last.
  const runs: { sourceId: string; sourceRef: string; adapter: SourceAdapter; payload: unknown; receivedAt: Date; enteredBy: EntryAccount | null }[] = [];
  for (const link of [...links].sort((a, b) => Number(a.registered) - Number(b.registered))) {
    await lockSourceRecord(s, link.sourceId, link.sourceRef);
    const newest = await newestRecordUnder(s, link.sourceId, link.sourceRef);
    const adapter = newest ? adapterForFormat(newest.format) : undefined;
    const name = `The record ${link.sourceRef}`;
    if (!newest || newest.purged || !adapter) throw new ReviewRefused(`${name} cannot be run again: its contents are gone or cannot be read. Separate it first. Nothing was changed.`);
    const payload: unknown = newest.payloadText === null ? newest.payload : JSON.parse(newest.payloadText);
    const parsed = adapter.parse(payload);
    if (!parsed.ok || parsed.kind !== 'listing') throw new ReviewRefused(`${name} cannot be run again: its source's last word is not a listing. Separate it first. Nothing was changed.`);
    runs.push({ sourceId: link.sourceId, sourceRef: link.sourceRef, adapter, payload, receivedAt: newest.receivedAt, enteredBy: await entryAccountOfRecord(s, newest.id) });
  }

  await s.client.query('SAVEPOINT merge_units');
  const merge = await s.client.query<{ id: string }>(
    'INSERT INTO unit_merges (disaster_id, from_unit_id, into_unit_id, note, actor) VALUES ($1, $2, $3, $4, $5) RETURNING id',
    [s.disasterId, fromUnitId, intoUnitId, reason, s.actor],
  );
  const mergeId = Number(merge.rows[0]!.id);
  // The unit merged away gives up its claim on its registering record before that record is run again (migration 028).
  await s.client.query('UPDATE units SET merged_into = $2 WHERE id = $1', [fromUnitId, intoUnitId]);
  const takenBack = await s.client.query<{ id: string }>(
    `INSERT INTO unit_distinction_withdrawals (distinction_id, disaster_id, merge_id)
     SELECT d.id, d.disaster_id, $3 FROM unit_distinctions d
      WHERE d.unit_id = $1 AND (d.source_id, d.source_ref) IN (SELECT l.source_id, l.source_ref FROM unit_sources l WHERE l.unit_id = $2)
        AND NOT EXISTS (SELECT 1 FROM unit_distinction_withdrawals w WHERE w.distinction_id = d.id)
     RETURNING distinction_id AS id`,
    [intoUnitId, fromUnitId, mergeId],
  );
  const results: IntakeResult[] = [];
  for (const run of runs) {
    await separateLink(s, fromUnitId, run.sourceId, run.sourceRef);
    const result = await ingestRecord(s, run.sourceId, run.adapter, run.payload, run.receivedAt, {
      ...options, ...(run.enteredBy ? { enteredBy: run.enteredBy } : {}), sameUnit: { unitId: intoUnitId },
    });
    if (result.outcome === 'rejected' || result.unitId !== intoUnitId) {
      await s.client.query('ROLLBACK TO SAVEPOINT merge_units');
      throw new ReviewRefused(`Nothing was changed. The record ${run.sourceRef} could not be joined to the unit to merge into: ${result.detail}`);
    }
    results.push(result);
  }
  await changeUnitStatus(s, fromUnitId, 'withdrawn', `merged into unit ${intoUnitId} by a reviewer: the same dwelling`);
  await s.client.query('RELEASE SAVEPOINT merge_units');

  await s.client.query(
    `INSERT INTO review_decisions (disaster_id, decision, unit_id, note, actor) VALUES ($1, 'merged', $2, $3, $4)`,
    [s.disasterId, intoUnitId, reason, s.actor],
  );
  await auditEntity(s, 'review.units_merged', 'unit', intoUnitId, {
    mergeId, fromUnitId, records: runs.map((r) => ({ sourceId: r.sourceId, sourceRef: r.sourceRef })),
    resultRawRecordIds: results.map((r) => r.rawRecordId), distinctionsTakenBack: takenBack.rows.map((r) => Number(r.id)), note: reason,
  });
  return { mergeId, results };
}
