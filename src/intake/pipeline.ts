import { randomUUID } from 'node:crypto';
import type { GeoPoint } from '../domain/types.js';
import { haversineMeters } from '../matching/geo.js';
import { deriveMaster, sameValues, type Link, type Master, type SourceClass } from '../registry/master.js';
import {
  changeUnitStatus, recordSaidGone, recordVacancyConfirmation, registerUnit, saveValueOrigins, updateUnitFromSource, type DisasterSession, type NewUnit, type UnitChange,
} from '../registry/repository.js';
import type { Removal, SourceAdapter } from './adapters/adapter.js';
import { addressKey, buildingKey, hasUnitDesignator } from './address.js';
import { chooseAmong, factsOf, findCandidates, rememberDistinct, type Candidate } from './candidates.js';
import { formatAddress, type CanonicalListing, type Contact } from './canonical.js';
import type { Geocoder, PlaceLookup } from './geocoding/geocoder.js';
import { checkSuppliedLocation, type LocationCheck } from './geocoding/location-check.js';
import { checkMerge, DEFAULT_MERGE_POLICY } from './merge-checks.js';
import { classifyProgramFit } from './program-fit.js';
import {
  accountMustWait, addLink, enteredByAnother, findFmr, findHeldRecord, findLandlord, findOrCreateEntryAccount, findOrCreateLandlord, loadHeldUnit, loadLinks,
  lockAddressKey, lockSourceRecord, markLinkGone, newestRecordUnder, saveKeptListing, overruledRecordReceived, saveRawRecord, sameRecordReceived, sameRejectionBefore, SENT_AGAIN, timeToFollow, separateLink, setAsideVacancy, sourceClassOf, sourceKeepsListing, touchLink, unstorableReason,
  type EntryAccount, type HeldUnit, type LinkStatement, type RawRecordInput,
} from './store.js';
import { describeChange, diffMaster, statedBy } from './updates.js';

/**
 * Two records with the same address key are the same unit only if their map
 * locations are this close. Farther apart, one of them is wrong and a person
 * must look.
 */
export const SAME_UNIT_MAX_METERS = DEFAULT_MERGE_POLICY.sameUnitMaxMeters;

export interface IntakeResult {
  rawRecordId: string;
  /**
   * accepted   a new unit was registered
   * duplicate  the unit is already held and the record changes nothing about it
   * updated    the record changed a unit that was already held
   * removed    the landlord withdrew the unit
   * paused     a source said the unit is gone, and it is off offer until its
   *            owner or manager confirms it or a reviewer restores it
   * ignored    the unit was not changed and nobody needs to look
   * rejected   nothing changed and a person needs to look
   */
  outcome: RawRecordInput['outcome'];
  /** The unit the record concerns, when there is one. */
  unitId: string | null;
  /** Plain-language account of what happened and why. */
  detail: string;
  /**
   * Set when the record was the same as one already turned away, and was set
   * aside instead of being queued again: whether that earlier copy is still
   * waiting for a reviewer or has been decided. For the sender, a copy of
   * something still waiting is still waiting.
   */
  sameAsEarlier?: 'waiting' | 'decided';
}

export interface IntakeOptions {
  /**
   * The signed-in account that sent the record. Required for an owner-entry
   * source: a record without one is rejected, and so is a record under a
   * submission that belongs to another account. Whatever signed the person in
   * gives this; intake does not check it. Giving it for any other kind of
   * source is a mistake in the caller and stops the record.
   */
  enteredBy?: EntryAccount;
  /**
   * Used for records that arrive with an address but no map location, and,
   * together with `places`, to check a map location that came with a record
   * against the record's own address (see geocoding/location-check.ts).
   */
  geocoder?: Geocoder;
  /**
   * What the street data has at a point. With a geocoder, a new listing's own
   * map location is checked before it is used, and one in doubt is rejected
   * for a person. Without both, a location that came with a record is used as
   * it is and the unit carries no check.
   */
  places?: PlaceLookup;
  /**
   * The date whose rent limits apply. Defaults to the moment the record is
   * processed, not when it arrived, so a record run again later gets the
   * limit in force when it is run.
   */
  rentAsOf?: Date;
  /**
   * A map location a reviewer gave, for a record that arrived with an address
   * only or whose own map location is in doubt. It is used in place of the
   * geocoder and of the record's own location, and the unit records that a
   * person placed it. Only review sets this (see review/decisions.ts), and
   * only for a new listing: giving it for a record under an identifier already
   * held, or for one whose own location is not in doubt, is a mistake in the
   * caller and stops the record.
   */
  placement?: { location: GeoPoint };
  /**
   * A reviewer has said the record is this unit. The record is joined to it
   * whatever the checks say, and what the checks said is kept with the link
   * together with who decided. The unit must be one the record could be taken
   * for (see candidates.ts), and the record must not be joined to anything
   * yet. A record with no map location of its own is still looked up when a
   * geocoder is given, so that the distance is kept with the link, but an
   * address that cannot be placed does not stop the join: the reviewer decided
   * knowing the record had no location.
   * Only review sets this (see review/decisions.ts).
   */
  sameUnit?: { unitId: string };
  /**
   * A reviewer has said to apply the record although its source changed it
   * earlier than the record it has to follow. The record is not measured
   * against that one, and once stored it is the record the next has to
   * follow. The record must in fact be older: asking this for one that is not
   * is a mistake in the caller and stops the record.
   * Only review sets this (see review/decisions.ts).
   */
  applyOlder?: boolean;
}

/**
 * What may be kept for a source that allows it: our converted copy of the
 * listing, and separately everything the source sent that we have no field for.
 */
function kept(listing: CanonicalListing): { listing: Record<string, unknown>; sourceExtra: Record<string, unknown> } {
  const { extra, ...converted } = listing;
  return { listing: converted, sourceExtra: extra };
}

/**
 * A unit that is on offer, or would be but for a source's unanswered "gone".
 * Records change these units. A unit that is held, leased or withdrawn keeps
 * the values it had, and a person decides.
 */
const takesUpdates = (unit: Pick<HeldUnit, 'status'>): boolean => unit.status === 'available' || unit.status === 'paused';

const day = (at: Date) => at.toISOString().slice(0, 10);

/**
 * What to say about a paused unit a record was just applied to. A record that
 * carries the landlord's word that the unit is vacant, received after the
 * source's "gone", answers it (see registry recordVacancyConfirmation).
 * Nothing else a record says lifts a pause, not even the source that said
 * "gone" offering the unit again.
 */
function pauseNote(unit: HeldUnit, saysVacant: boolean, receivedAt: Date): string {
  if (unit.status !== 'paused') return '';
  return saysVacant && unit.unansweredGoneAt !== null && receivedAt > unit.unansweredGoneAt
    ? ' The landlord says the unit is vacant, after a source said it was gone, so it is on offer again.'
    : ' The unit stays paused: a source has said it is gone, and its owner or manager has not confirmed it since.';
}

/**
 * How far ahead of the moment a record was received its source's own time may
 * be and still be believed. Clocks on two systems differ a little. A time
 * further ahead than this would hold back every later record until it passed.
 */
/** Why a new unit from an account no reviewer has vouched for was held back. The review screen offers the vouch on such a record. */
export const ACCOUNT_WAITS = 'This source makes a new account\'s units wait until a reviewer vouches for the account, and no one has vouched for the account that sent this record.';

export const SOURCE_CLOCK_TOLERANCE_MS = 5 * 60 * 1000;

type Finish = (outcome: IntakeResult['outcome'], unitId: string | null, detail: string) => Promise<IntakeResult>;

interface Arrival {
  s: DisasterSession;
  sourceId: string;
  sourceClass: SourceClass;
  /** The account that sent the record. Null for every source but an owner-entry one. */
  entryAccountId: string | null;
  /** The identifier the raw record will be stored under, so that what the record changes can name it. */
  rawRecordId: string;
  receivedAt: Date;
  rentAsOf: Date;
  finish: Finish;
}

/**
 * Takes one record exactly as a source sent it and carries it through to the
 * registry. Whatever the outcome, the raw record is kept with the decision, so
 * nothing a source sends disappears without trace.
 */
export async function ingestRecord(
  s: DisasterSession,
  sourceId: string,
  adapter: SourceAdapter,
  payload: unknown,
  receivedAt: Date,
  options: IntakeOptions = {},
): Promise<IntakeResult> {
  let sourceRef: string | null = null;
  let stored = payload;
  let sourceModifiedAt: Date | null = null;
  let outOfOrder = false;
  let appliedLate = false;
  let orderNote = '';
  const rawRecordId = randomUUID();
  const sourceClass = await sourceClassOf(s, sourceId);
  if (options.enteredBy && sourceClass !== 'owner_entry') throw new Error('an account was named for a record from a source that people do not enter units into');
  const entryAccountId = options.enteredBy ? await findOrCreateEntryAccount(s, options.enteredBy) : null;
  const finish: Finish = async (outcome, unitId, detail) => {
    // Sent again unchanged and turned away for the same reason as before: kept, and not put in front of a reviewer a second time.
    // A record a reviewer runs again keeps the time it first arrived (newestRecordUnder skips set-aside copies), so it is not caught here.
    let sameAsEarlier: IntakeResult['sameAsEarlier'];
    if (outcome === 'rejected' && sourceRef !== null && !('notStored' in (stored as object))) {
      const before = await sameRejectionBefore(s, sourceId, sourceRef, payload, receivedAt);
      if (before && before.detail === detail + orderNote) {
        outcome = 'ignored';
        sameAsEarlier = before.decided ? 'decided' : 'waiting';
        detail = `${SENT_AGAIN} as the copy received ${before.receivedAt.toISOString().slice(0, 10)}, which ${before.decided ? 'a reviewer has already decided' : 'is waiting for a reviewer'}. Not sent to review again. The reason: ${detail}`;
      }
    }
    await saveRawRecord(s, { id: rawRecordId, sourceId, sourceRef, format: adapter.format, receivedAt, payload: stored, outcome, unitId, detail: detail + orderNote, entryAccountId, sourceModifiedAt, outOfOrder });
    return { rawRecordId, outcome, unitId, detail: detail + orderNote, ...(sameAsEarlier ? { sameAsEarlier } : {}) };
  };
  const arrival: Arrival = { s, sourceId, sourceClass, entryAccountId, rawRecordId, receivedAt, rentAsOf: options.rentAsOf ?? new Date(), finish };

  // A record the database cannot hold is refused before anything reads it, and
  // a note is kept in its place so that it still leaves a trace.
  const unstorable = unstorableReason(payload);
  if (unstorable) {
    stored = { notStored: unstorable };
    return finish('rejected', null, `Record could not be stored, so its contents were not kept: ${unstorable} The source must send it again.`);
  }

  const parsed = adapter.parse(payload);
  if (!parsed.ok) return finish('rejected', null, `Record could not be read: ${parsed.reasons.join('; ')}`);
  sourceRef = parsed.kind === 'removal' ? parsed.removal.sourceRef : parsed.listing.sourceRef;
  // From here to the end of the transaction, no other record under this identifier is read or applied.
  await lockSourceRecord(s, sourceId, sourceRef);
  const held = await findHeldRecord(s, sourceId, sourceRef);

  // Records are applied in the order they arrive, except that a record its
  // source changed earlier than the one it has to follow under the same
  // identifier is not applied: it was sent late, or sent again. One that is
  // the same to the byte as a record already received is set aside. One that
  // says something not received before is the only copy of whatever the
  // source said then, so a person looks at it: it may be a correction the
  // source stamped wrongly. The source's time is believed only if it is not
  // later than the moment the record arrived. A record with the same time as
  // the one it follows is applied as before (review runs a stored record
  // again), and a record with no time is taken in arrival order.
  if (parsed.sourceModifiedAt) {
    if (parsed.sourceModifiedAt.getTime() > receivedAt.getTime() + SOURCE_CLOCK_TOLERANCE_MS) {
      orderNote = ` The source says it changed the record at ${parsed.sourceModifiedAt.toISOString()}, which is after the record was received (${receivedAt.toISOString()}), so that time was not kept and the record was taken in the order it arrived.`;
    } else {
      sourceModifiedAt = parsed.sourceModifiedAt;
      const follows = await timeToFollow(s, sourceId, sourceRef);
      const older = follows !== null && sourceModifiedAt < follows;
      if (options.applyOlder) {
        appliedLate = true;
        if (!older) throw new Error('a record was to be applied although older than the one it follows, and it is not older');
        orderNote = ` The source changed this record at ${sourceModifiedAt.toISOString()}, earlier than a record already received (${follows.toISOString()}). A reviewer said to apply it all the same.`;
      } else if (older) {
        outOfOrder = true;
        const said = `The source changed this record at ${sourceModifiedAt.toISOString()}, and a record it changed later (${follows.toISOString()}) was received before this one. An older record is not applied over a newer one.`;
        const before = await sameRecordReceived(s, sourceId, sourceRef, payload);
        return before
          ? finish('ignored', held?.unitId ?? null, `${said} The same record was received before, on ${before.receivedAt.toISOString()}. Nothing was applied.`)
          : finish('rejected', held?.unitId ?? null, `${said} This one says something that was not received before. Nothing was applied. Needs review.`);
      } else if (follows !== null) {
        // A reviewer applied an older record over this very one. Sent again unchanged, it is not the source's new word.
        const overruled = await overruledRecordReceived(s, sourceId, sourceRef, payload);
        if (overruled) {
          outOfOrder = true;
          return finish('ignored', held?.unitId ?? null,
            `The same record was received before, on ${overruled.toISOString()}, and a reviewer has since applied an older record over it. It is not applied again unless the source changes it. Nothing was applied.`);
        }
      }
    }
  } else if (parsed.sourceModifiedAtUnread !== undefined) {
    orderNote = ` The source's time of change (${parsed.sourceModifiedAtUnread}) could not be read, so the record was taken in the order it arrived.`;
  }
  if (options.applyOlder && !appliedLate) throw new Error('a record was to be applied although older than the one it follows, and it carries no time that was believed');

  // A unit is entered, changed or withdrawn only by a signed-in account, and a
  // submission belongs to the account that first entered it. A link made
  // before accounts were kept belongs to nobody a record can show itself to be.
  if (sourceClass === 'owner_entry') {
    if (entryAccountId === null) {
      return finish('rejected', held?.unitId ?? null, 'The record does not say which account sent it. A unit is entered, changed or withdrawn only by a signed-in account. Nothing was applied. Needs review.');
    }
    if (held && held.entryAccountId !== entryAccountId) {
      return finish('rejected', held.unitId, held.entryAccountId === null
        ? 'This submission was entered before accounts were kept, so nothing shows it belongs to the account that sent this record. Nothing was applied. Needs review.'
        : 'This submission belongs to another account than the one that sent this record. Nothing was applied. Needs review.');
    }
    // A new unit from an account no reviewer has vouched for waits, where its source says so (migration 027).
    // A withdrawal never waits, and neither does a change to a submission already registered.
    if (parsed.kind === 'listing' && !held && (await accountMustWait(s, sourceId, entryAccountId))) {
      return finish('rejected', null, `${ACCOUNT_WAITS} Nothing was applied. Needs review.`);
    }
  }

  if (options.placement && (parsed.kind !== 'listing' || held)) {
    throw new Error('a map location was given by hand for a record that does not need one');
  }
  if (options.sameUnit && (parsed.kind !== 'listing' || held || options.placement)) {
    throw new Error('a record was said to be a held unit, and it is not one that can be joined to a unit');
  }
  if (parsed.kind === 'removal') return applyRemoval(arrival, parsed.removal);
  const listing = parsed.listing;

  if (held) return applyResend(arrival, held, listing);

  // A location that came with the record is checked against the record's own
  // address where the street data is set up, and one in doubt stops the record
  // for a person. A record a reviewer has said is a held unit is not checked:
  // the reviewer decided with the record's location in front of them, and how
  // far it is from the unit is kept with the link.
  let locationCheck: LocationCheck | undefined;
  if (listing.location && options.geocoder && options.places && !options.sameUnit) {
    locationCheck = await checkSuppliedLocation({ geocoder: options.geocoder, places: options.places }, listing.location, listing.address);
  }
  if (options.placement && listing.location && locationCheck?.result !== 'doubt') {
    throw new Error('a map location was given by hand for a record whose own location is not in doubt');
  }
  if (locationCheck?.result === 'doubt' && !options.placement) {
    return finish('rejected', null, `${locationCheck.detail} Nothing was registered. Needs review.`);
  }
  // Otherwise the location is worked out from the address, and only a match
  // that agrees with what was typed is taken. A location a reviewer gave
  // stands in for that lookup, and for a location of the record's own that is
  // in doubt.
  const placedByReviewer = options.placement !== undefined;
  let location = options.placement?.location ?? listing.location ?? null;
  let geocode: { rating: number; matchedAddress: string; data: string; policy: Record<string, unknown> } | undefined;
  let directionLeftOff = false;
  if (!location) {
    const found = options.geocoder ? await options.geocoder.geocode(listing.address) : null;
    if (found?.ok) {
      location = found.location;
      geocode = { rating: found.rating, matchedAddress: found.matchedAddress, data: found.data, policy: { ...found.policy } };
      directionLeftOff = found.directionLeftOff;
    } else if (!options.sameUnit) {
      return finish('rejected', null, found
        ? `The address could not be placed on the map: ${found.reason} Needs review.`
        : 'The record has no map location and no geocoder is set up. Needs review.');
    }
  }

  const key = addressKey(listing.address);
  // Two records for one street address arriving together: the second waits here
  // and then finds the first one's unit. The whole building is taken, because a
  // record that names no unit number is compared with the ones that do.
  await lockAddressKey(s, buildingKey(key));
  const candidates = await findCandidates(s, factsOf(sourceId, listing, location, entryAccountId));
  const choice = chooseAmong(candidates, hasUnitDesignator(key), options.sameUnit?.unitId);
  if (choice.kind === 'review') return finish('rejected', choice.unitId, choice.detail);
  if (choice.kind === 'join') return applyNewLink(arrival, choice.candidate, choice.forced, listing, key);
  // Only a record a reviewer joined to a unit comes this far without a location, and that one never registers.
  if (!location) throw new Error('a record with no map location reached registration');

  const fmr = await findFmr(s, location, listing.bedrooms, arrival.rentAsOf);
  if (!fmr.ok) return finish('rejected', null, fmr.reason);

  const fit = classifyProgramFit(listing.propertyUse);
  const landlordId = listing.contact ? await findOrCreateLandlord(s, listing.contact) : undefined;
  const keepListing = await sourceKeepsListing(s, sourceId);

  const { id: unitId, created } = await registerUnit(s, {
    sourceId,
    sourceRef: listing.sourceRef,
    addressText: formatAddress(listing.address),
    location,
    bedrooms: listing.bedrooms,
    monthlyRentCents: listing.monthlyRentCents,
    fmrCents: fmr.fmrCents,
    fmrAreaId: fmr.areaId,
    petsAllowed: listing.petsAllowed,
    accessibility: listing.accessibility,
    programFit: fit.programFit,
    rentApprovalGranted: 'none',
    addressKey: key,
    propertyUse: listing.propertyUse,
    address: listing.address,
    details: listing.details,
    ...(landlordId ? { landlordId } : {}),
    ...(entryAccountId ? { entryAccountId } : {}),
    ...(geocode ? { geocode } : {}),
    ...(placedByReviewer ? { placedByReviewer } : {}),
    ...(locationCheck && !placedByReviewer ? { locationCheck: keptCheck(locationCheck) } : {}),
    ...(keepListing ? kept(listing) : {}),
    rawRecordId,
    statedAt: receivedAt,
  });
  // The lock on the record's identifier rules this out. If it happens anyway,
  // stop: saying "registered" for a record that registered nothing would be false.
  if (!created) throw new Error(`unit ${unitId} was registered for this record by something else while it was being read`);

  if (listing.landlordStatedVacant) {
    await recordVacancyConfirmation(s, { unitId, stillVacant: true, channel: 'portal', confirmedAt: receivedAt, rawRecordId });
  }

  const noDirection = directionLeftOff ? ' The street data leaves off the direction; no other place has that number and street name.' : '';
  const placed = geocode
    ? ` Placed on the map from the address (${geocode.data}, matched "${geocode.matchedAddress}").${noDirection}`
    : placedByReviewer
      ? ` Placed on the map by hand at ${location.lat}, ${location.lon} by ${s.actor}.${locationCheck ? ' The location sent with the record was in doubt and was not used.' : ''}`
      : locationCheck
        ? ` ${locationCheck.detail}`
        : '';
  // Units at the same street address that were compared and are not this one. Said, so the choice can be checked.
  const differing = choice.differing.length === 0
    ? ''
    : ` Registered as its own unit: ${choice.differing.length} unit(s) held at the same street address ${hasUnitDesignator(key) ? 'with no unit number' : 'with a unit number'} differ from it (${choice.differing.slice(0, 3).map((c) => `unit ${c.unitId}: ${c.checks.failures.join('; ')}`).join('. ')}${choice.differing.length > 3 ? `. And ${choice.differing.length - 3} more` : ''}).`;
  return finish('accepted', unitId, `Registered. ${fit.reason} Fair Market Rent area: ${fmr.areaName}, FY ${fmr.fiscalYear}.${placed}${differing}`);
}

/** What is kept with a unit of the check its own location passed: everything but the sentence, which is in the record's reason. */
function keptCheck({ detail: _detail, result, ...kept }: LocationCheck): NonNullable<NewUnit['locationCheck']> {
  if (result === 'doubt') throw new Error('a record whose own map location is in doubt reached registration');
  return { result, ...kept };
}

/** Stands in for a landlord a record names who is not on file yet. They are only added once the record is applied. */
const NEW_LANDLORD = 'a landlord not yet on file';

/** The contact a record gives for the unit: on file, new, or none. */
async function landlordOf(s: DisasterSession, contact: Contact | null): Promise<string | null> {
  if (!contact) return null;
  return (await findLandlord(s, contact)) ?? NEW_LANDLORD;
}

type Worked =
  | { ok: true; master: Master | null; changes: UnitChange[]; fitKept: string }
  | { ok: false; reason: string };

/**
 * Works out the unit from its links as they would stand, and what that would
 * change. Nothing is written. A null master means no source has anything to
 * say, and the unit stays as it is.
 */
async function workOut(
  { s, rentAsOf }: Pick<Arrival, 's' | 'rentAsOf'>,
  unit: HeldUnit,
  links: readonly Link[],
  /** What outlives the record that stated it. The unit's own, unless a link is being taken off the unit. */
  standing: Pick<HeldUnit, 'accessibility' | 'landlordId' | 'origins'> = unit,
): Promise<Worked> {
  const master = deriveMaster(links, {
    addressText: unit.addressText, address: unit.address, accessibility: standing.accessibility, landlordId: standing.landlordId, origins: standing.origins,
  });
  if (!master) return { ok: true, master: null, changes: [], fitKept: '' };

  // The rent limit and where it came from stay as they were unless the bedroom count changes.
  let fmrCents = unit.fmrCents;
  let fmrAreaId = unit.fmrAreaId;
  if (master.bedrooms !== unit.bedrooms) {
    const fmr = await findFmr(s, unit.location, master.bedrooms, rentAsOf);
    if (!fmr.ok) return { ok: false, reason: `The bedroom count changed and the rent limit could not be looked up: ${fmr.reason}` };
    fmrCents = fmr.fmrCents;
    fmrAreaId = fmr.areaId;
  }
  // The program fit is only worked out again when the stated use changes, and
  // never once a person has set it in review.
  const useChanged = master.propertyUse !== unit.propertyUse;
  const programFit = useChanged && !unit.programFitReviewed ? classifyProgramFit(master.propertyUse).programFit : unit.programFit;
  const fitKept = useChanged && unit.programFitReviewed ? ` Program fit was set in review and stays ${unit.programFit}.` : '';
  return { ok: true, master, changes: diffMaster(unit, master, { fmrCents, fmrAreaId, programFit }), fitKept };
}

/** Adds the landlord a record names, if they are new, and puts them where the stand-in was. */
async function nameLandlord(s: DisasterSession, contact: Contact | null, statement: LinkStatement, worked: Worked & { ok: true }): Promise<void> {
  if (statement.landlordId !== NEW_LANDLORD) return;
  const landlordId = await findOrCreateLandlord(s, contact!);
  statement.landlordId = landlordId;
  if (worked.master?.landlordId === NEW_LANDLORD) worked.master.landlordId = landlordId;
  for (const change of worked.changes) if (change.field === 'landlordId' && change.to === NEW_LANDLORD) change.to = landlordId;
}

/** Writes what was worked out. The raw record is already stored, and the caller has decided the changes may be applied. */
async function settle({ s, sourceId, rawRecordId, receivedAt }: Arrival, unitId: string, worked: Worked & { ok: true }): Promise<void> {
  if (worked.master) await saveValueOrigins(s, unitId, worked.master.origins, worked.master.address);
  if (worked.changes.length > 0) {
    await updateUnitFromSource(s, { unitId, sourceId, rawRecordId, changedAt: receivedAt, changes: worked.changes });
  }
}

type Plan =
  | { ok: true; statement: LinkStatement; worked: Worked & { ok: true }; summary: string }
  | { ok: false; reason: string };

/**
 * What joining a record to a held unit would do: what the record's link would
 * hold, and what the unit would become once it is worked out from all its
 * links. Nothing is written. Refuses a join that would change a unit that is
 * held, leased or withdrawn: a person decides about those.
 */
async function planJoin(
  a: Pick<Arrival, 's' | 'sourceId' | 'rawRecordId' | 'receivedAt' | 'rentAsOf'> & Partial<Pick<Arrival, 'entryAccountId'>>,
  unit: HeldUnit,
  links: readonly Link[],
  listing: CanonicalListing,
): Promise<Plan> {
  const { s, sourceId, rawRecordId, receivedAt } = a;
  const statement: LinkStatement = {
    sourceId, sourceRef: listing.sourceRef, stated: statedBy(listing), rawRecordId, receivedAt, landlordId: await landlordOf(s, listing.contact),
    entryAccountId: a.entryAccountId ?? null,
  };
  const joined: Link = {
    sourceId, sourceRef: listing.sourceRef, sourceClass: await sourceClassOf(s, sourceId), registered: false, active: true,
    stated: statement.stated, statedAt: receivedAt, rawRecordId, landlordId: statement.landlordId,
  };
  const worked = await workOut(a, unit, [...links, joined]);
  if (!worked.ok) return worked;
  const summary = worked.changes.map(describeChange).join('; ');
  if (!takesUpdates(unit)) {
    if (worked.changes.length > 0) return { ok: false, reason: `The unit is ${unit.status} and joining this record would change it (${summary}).` };
    if (listing.landlordStatedVacant && unit.status !== 'held') return { ok: false, reason: `The unit is ${unit.status} and the landlord now says it is vacant.` };
  }
  return { ok: true, statement, worked, summary };
}

/**
 * For the review screen: what joining this record to that unit would change,
 * in words, or why it cannot be joined as things stand. Reads only.
 */
export async function previewJoin(
  s: DisasterSession,
  record: { sourceId: string; receivedAt: Date; listing: CanonicalListing },
  unitId: string,
  rentAsOf: Date = new Date(),
): Promise<{ changes: string[]; blocked: string | null }> {
  const unit = await loadHeldUnit(s, unitId, false);
  const links = await loadLinks(s, unitId);
  const plan = await planJoin({ s, sourceId: record.sourceId, rawRecordId: randomUUID(), receivedAt: record.receivedAt, rentAsOf }, unit, links, record.listing);
  if (!plan.ok) return { changes: [], blocked: plan.reason };
  return { changes: plan.worked.changes.map(describeChange), blocked: null };
}

/**
 * A record that may be a unit already held, from a source record not yet
 * joined to that unit. Before it is joined, what it says is checked against
 * the unit (see merge-checks.ts). A record that fails a check is left for a
 * person, unless a person has already decided it is the same unit (`forced`).
 * A record that is joined keeps what it says with its link, and the unit is
 * worked out again from all its links, so a source whose word ranks higher for
 * a field now decides that field.
 *
 * An owner-entry record is not joined to a unit another account entered: an
 * owner's word decides the rent and whether the unit is vacant, so a second
 * account's record would speak for the first one's unit. A person decides,
 * and a reviewer's "same unit" joins it.
 *
 * A unit that is held or leased is not changed by a record: a person decides.
 */
async function applyNewLink(a: Arrival, candidate: Candidate, forced: boolean, listing: CanonicalListing, key: string): Promise<IntakeResult> {
  const { s, receivedAt, finish } = a;
  const unitId = candidate.unitId;
  const supplier = candidate.sameSource ? 'this source under another identifier' : 'another source';
  // Read again under the lock: the unit may have changed since the candidates were read.
  const unit = await loadHeldUnit(s, unitId);
  const links = await loadLinks(s, unitId);

  const checks = checkMerge(
    { bedrooms: unit.bedrooms, bathrooms: unit.details.bathrooms, livingAreaSqft: unit.details.livingAreaSqft, monthlyRentCents: unit.monthlyRentCents },
    { bedrooms: listing.bedrooms, bathrooms: listing.details.bathrooms, livingAreaSqft: listing.details.livingAreaSqft, monthlyRentCents: listing.monthlyRentCents },
    candidate.distanceMeters,
  );
  const anotherAccount = a.entryAccountId !== null && (await enteredByAnother(s, unitId, a.entryAccountId));
  if (anotherAccount && !forced) {
    return finish('rejected', unitId, `Same address as unit ${unitId}, which another account entered. Two accounts are not joined to one unit without a person deciding. Not joined. Needs review.`);
  }
  if (forced) {
    checks.decidedBy = s.actor;
    if (listing.location) checks.recordLocation = listing.location;
    // The same rule the review screen applies before asking (see relistRecord for the way back).
    if (unit.status === 'withdrawn') return finish('rejected', unitId, `Unit ${unitId} is withdrawn. A record is not joined to a withdrawn unit. Nothing was changed. Needs review.`);
  } else if (checks.failures.length > 0 || unit.status === 'withdrawn') {
    // Only possible if the unit changed between the two reads.
    return finish('rejected', unitId, checks.failures.length > 0
      ? `Same address as unit ${unitId}, already supplied by ${supplier}, but it may not be the same unit: ${checks.failures.join('; ')}. Not joined. Needs review.`
      : `Same address as unit ${unitId}, which was supplied by ${supplier} and is withdrawn. It may be on offer again. Nothing was changed. Needs review.`);
  }

  const plan = await planJoin(a, unit, links, listing);
  if (!plan.ok) return finish('rejected', unitId, `Same address as unit ${unitId}, already supplied by ${supplier}. ${plan.reason} Not joined. Needs review.`);
  const { statement, worked, summary } = plan;

  const rentNote = checks.rent.apart
    ? ` The rent in this record (${dollars(checks.rent.recordCents)}) and the unit's (${dollars(checks.rent.unitCents)}) are more than ${DEFAULT_MERGE_POLICY.rentNoteTolerance * 100}% apart.`
    : '';
  const updated = worked.changes.length > 0 ? ` Updated: ${summary}.${worked.fitKept}` : '';
  const how = forced
    ? `Joined to unit ${unitId}, already supplied by ${supplier}: ${s.actor} decided in review that it is the same unit${checks.failures.length > 0 ? `, although ${checks.failures.join('; ')}` : ''}.${anotherAccount ? ' Another account had entered the unit.' : ''}`
    : `Same address as unit ${unitId}, already supplied by ${supplier}. Linked, not added again.`;
  const result = await finish(worked.changes.length > 0 ? 'updated' : 'duplicate', unitId, `${how}${updated}${rentNote}${pauseNote(unit, listing.landlordStatedVacant, receivedAt)}`);
  await nameLandlord(s, listing.contact, statement, worked);
  await addLink(s, unitId, statement, key, checks);
  await settle(a, unitId, worked);
  if (listing.landlordStatedVacant) await recordVacancyConfirmation(s, { unitId, stillVacant: true, channel: 'portal', confirmedAt: receivedAt, rawRecordId: a.rawRecordId });
  return result;
}

export type Unlinked =
  | {
      ok: true;
      separationId: string;
      /** What taking the record off changed about the unit, in words. */
      changes: string[];
      /** The stored record the unit's history names for those changes: the one the link last spoke through. */
      rawRecordId: string;
      /** The unit was on offer and was taken off it: no record that is left offers it, or a "gone" is unanswered again (see `goneUnanswered`). */
      paused: boolean;
      /** How many vacancy confirmations went with the record: they no longer count for the unit. */
      confirmationsSetAside: number;
      /** How many requests for a confirmation went with the record: they were sent to its contact, who is not the unit's. */
      requestsSetAside: number;
      /** One of those confirmations said the unit was no longer vacant. The unit is not brought back by this: relist it if it should be. */
      saidNotVacantSetAside: boolean;
      /** A record left on the unit had said "gone", and only a confirmation that went with the separated record had answered it. It is unanswered again. */
      goneUnanswered: boolean;
    }
  | { ok: false; reason: string };

/**
 * Takes a record off a unit it was wrongly joined to. For review only: a
 * person has decided the record is a different unit.
 *
 * The link is kept as it stood and removed, and the unit is worked out again
 * from the links that are left. What only the separated record stated goes
 * with it: an accessibility finding or a contact that came from it does not
 * stay on the unit, although such values otherwise outlive their record. If
 * every record that is left has said "gone", the unit goes back to what those
 * records last said and is taken off offer, as it would have been had the
 * separated record never been joined. The pair is remembered as different
 * units, so intake does not join them again.
 *
 * Not done:
 *   - The record a unit was registered from cannot be taken off it. The unit's
 *     address and map location are that record's. Separate the other record.
 *   - A unit that is held, leased or withdrawn is not changed. If taking the
 *     record off would change it, nothing is done.
 *
 * What the record brought about vacancy goes with it too (see store
 * setAsideVacancy): the confirmations that arrived in it, and, when the
 * contact it gave is no longer the contact of anything on the unit, the
 * requests sent to that contact and their answers. The unit's latest
 * confirmation is worked out again without them. If one of them was all that
 * answered a "gone" from a record that is left, the "gone" is unanswered
 * again and the unit is paused.
 *
 * Still not done: a "no longer vacant" that went with the record withdrew the
 * unit, and setting it aside does not bring the unit back. The result says so,
 * and a reviewer relists the unit if it should be on offer.
 *
 * The separated record is not put through intake here. The caller does that.
 */
export async function unlinkRecord(s: DisasterSession, unitId: string, sourceId: string, sourceRef: string, rentAsOf: Date = new Date()): Promise<Unlinked> {
  await lockSourceRecord(s, sourceId, sourceRef);
  const held = await findHeldRecord(s, sourceId, sourceRef);
  if (!held || held.unitId !== unitId) return { ok: false, reason: 'That record is not joined to this unit.' };
  if (held.registered) {
    return { ok: false, reason: 'The unit was registered from this record, so its address and map location are this record\'s. Separate the other record instead.' };
  }
  // The same order as a record arriving: the record, then the address, then the unit.
  const key = held.addressKey ?? (await loadHeldUnit(s, unitId, false)).addressKey;
  if (key) await lockAddressKey(s, buildingKey(key));
  const unit = await loadHeldUnit(s, unitId);
  const links = await loadLinks(s, unitId);
  const mine = links.find((l) => l.sourceId === sourceId && l.sourceRef === sourceRef);
  if (!mine) throw new Error(`the link to unit ${unitId} for this record could not be read`);
  const left = links.filter((l) => l !== mine);

  const fromMine = (key: string) => unit.origins[key]?.sourceId === sourceId && unit.origins[key]?.sourceRef === sourceRef;
  const standing = {
    accessibility: Object.fromEntries(Object.entries(unit.accessibility).filter(([feature]) => !fromMine(`accessibility.${feature}`))),
    landlordId: fromMine('landlordId') ? null : unit.landlordId,
    origins: Object.fromEntries(Object.entries(unit.origins).filter(([field]) => !fromMine(field))),
  };
  const offered = left.some((l) => l.active && l.stated !== null && l.statedAt !== null);
  // With nothing left on offer, the unit is what the records that are left last said.
  let worked = await workOut({ s, rentAsOf }, unit, offered ? left : left.map((l): Link => ({ ...l, active: true })), standing);
  if (!worked.ok) return { ok: false, reason: `${worked.reason} Nothing was changed.` };
  if (!worked.master) {
    if (Object.keys(unit.origins).some(fromMine)) {
      return { ok: false, reason: 'No other record states this unit\'s values, so the unit cannot be worked out without this record. Nothing was changed.' };
    }
    worked = { ok: true, master: null, changes: [], fitKept: '' };
  }
  const changes = worked.changes.map(describeChange);
  if (!takesUpdates(unit) && worked.changes.length > 0) {
    return { ok: false, reason: `The unit is ${unit.status}, and taking this record off it would change it (${changes.join('; ')}). Nothing was changed.` };
  }
  const rawRecordId = mine.rawRecordId ?? (await newestRecordUnder(s, sourceId, sourceRef))?.id;
  if (!rawRecordId) return { ok: false, reason: 'No stored record is left for this link, so the change could not be traced to one. Nothing was changed.' };

  const separationId = await separateLink(s, unitId, sourceId, sourceRef);
  const now = new Date();
  if (worked.master) await saveValueOrigins(s, unitId, worked.master.origins, worked.master.address);
  if (worked.changes.length > 0) await updateUnitFromSource(s, { unitId, sourceId, rawRecordId, changedAt: now, changes: worked.changes });
  const known = await s.client.query(
    `SELECT 1 FROM unit_distinctions d WHERE d.unit_id = $1 AND d.source_id = $2 AND d.source_ref = $3
        AND NOT EXISTS (SELECT 1 FROM unit_distinction_withdrawals w WHERE w.distinction_id = d.id)`,
    [unitId, sourceId, sourceRef],
  );
  if (known.rows.length === 0) await rememberDistinct(s, { unitId, sourceId, sourceRef, rawRecordId });
  // The contact the record gave goes with it unless something left on the unit names them too.
  const landlordAfter = worked.master ? worked.master.landlordId : unit.landlordId;
  const landlordGone = mine.landlordId !== null && mine.landlordId !== landlordAfter && !left.some((l) => l.landlordId === mine.landlordId) ? mine.landlordId : null;
  const setAside = await setAsideVacancy(s, unitId, separationId, sourceId, sourceRef, landlordGone);
  let paused = false;
  if (!offered && mine.active && unit.status !== 'withdrawn') {
    // A held or leased unit keeps its status and is paused when it would next come back on offer.
    const after = await recordSaidGone(s, unitId, now, 'the only record still offering the unit was separated from it');
    paused = unit.status === 'available' && after.status === 'paused';
  } else if (setAside.unansweredGoneAt !== null && unit.status !== 'withdrawn') {
    const after = await recordSaidGone(s, unitId, setAside.unansweredGoneAt,
      'a source had said the unit is gone, and the vacancy confirmation that answered it went with a record separated from the unit');
    if (after.answered) throw new Error(`unit ${unitId}: a "gone" left unanswered by a separation reads as answered`);
    paused = unit.status === 'available' && after.status === 'paused';
  }
  return {
    ok: true, separationId, changes, rawRecordId, paused,
    confirmationsSetAside: setAside.confirmations, requestsSetAside: setAside.requests, saidNotVacantSetAside: setAside.saidNotVacant,
    goneUnanswered: setAside.unansweredGoneAt !== null && unit.status !== 'withdrawn',
  };
}

const dollars = (cents: number) => `$${(cents / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/**
 * A record that is already joined to a unit has arrived again. What it says
 * replaces what its link held, and the unit is worked out again from all its
 * links. Whatever that changes is applied to an available or paused unit and
 * kept as history. A unit that is held, leased or withdrawn is not changed by a
 * record: a person decides.
 *
 * The unit only changes where this source's word is the one taken (see
 * registry/master.ts). Where another source ranks higher for a field, what
 * this record says is kept with its link and the unit stays as it is.
 *
 * The map location is never moved by a re-sent record, and the address is not
 * looked up again. For the source the unit was registered from, our copy of
 * its record follows the latest one (see saveKeptListing).
 */
async function applyResend(a: Arrival, held: NonNullable<Awaited<ReturnType<typeof findHeldRecord>>>, listing: CanonicalListing): Promise<IntakeResult> {
  const { s, sourceId, rawRecordId, receivedAt, finish } = a;
  const unitId = held.unitId;
  const unit = await loadHeldUnit(s, unitId);
  const links = await loadLinks(s, unitId);
  const mine = links.find((l) => l.sourceId === sourceId && l.sourceRef === listing.sourceRef);
  if (!mine) throw new Error(`the link to unit ${unitId} for this record could not be read`);
  const review = (what: string) => finish('rejected', unitId, `${what} Nothing was applied. Needs review.`);

  // Compared with the address this source gave before, which is not always the
  // unit's: a record a reviewer joined to a unit may name it differently.
  if (addressKey(listing.address) !== (held.addressKey ?? unit.addressKey)) {
    return review(`The re-sent record gives a different address ("${formatAddress(listing.address)}") from the one it gave before, for the unit at "${unit.addressText}".`);
  }
  let moved = 0;
  if (listing.location) {
    // A record a reviewer joined may lie further from the unit than the checks
    // allow. What matters then is that its source has not moved it since.
    moved = Math.round(haversineMeters(held.joinedAt ?? unit.location, listing.location));
    if (moved > SAME_UNIT_MAX_METERS) {
      return review(held.joinedAt
        ? `The re-sent record puts the unit ${moved} m from where the same source put it when a reviewer joined it to this unit.`
        : `The re-sent record puts the unit ${moved} m from where it was registered.`);
    }
  }

  const statement: LinkStatement = {
    sourceId, sourceRef: listing.sourceRef, stated: statedBy(listing), rawRecordId, receivedAt, landlordId: await landlordOf(s, listing.contact),
    entryAccountId: a.entryAccountId,
  };
  // A record joined before each source's values were kept was never checked
  // against the unit. It is checked the first time its values are kept.
  if (mine.stated === null) {
    const checks = checkMerge(
      { bedrooms: unit.bedrooms, bathrooms: unit.details.bathrooms, livingAreaSqft: unit.details.livingAreaSqft, monthlyRentCents: unit.monthlyRentCents },
      { bedrooms: listing.bedrooms, bathrooms: listing.details.bathrooms, livingAreaSqft: listing.details.livingAreaSqft, monthlyRentCents: listing.monthlyRentCents },
      moved,
    );
    if (checks.failures.length > 0) {
      return review(`This record was joined to the unit before what each source says was kept, and it may not be the same unit: ${checks.failures.join('; ')}.`);
    }
  }
  const restated = mine.stated === null || !sameValues(mine.stated, statement.stated) || mine.landlordId !== statement.landlordId;

  // An available or paused unit is always worked out again, so that it says what
  // its links say. One that is held, leased or withdrawn keeps the values it had,
  // and is worked out only when the record brings news: it says something this
  // source has not said, or the source had said the unit was gone.
  let worked: Worked & { ok: true } = { ok: true, master: null, changes: [], fitKept: '' };
  if (restated || !mine.active || takesUpdates(unit)) {
    const next = links.map((l): Link => (l === mine
      ? { ...l, active: true, landlordId: statement.landlordId, ...(restated ? { stated: statement.stated, statedAt: receivedAt, rawRecordId } : {}) }
      : l));
    const result = await workOut(a, unit, next);
    if (!result.ok) return review(result.reason);
    worked = result;
  }
  const summary = worked.changes.map(describeChange).join('; ');
  const saysVacant = listing.landlordStatedVacant;

  if (!takesUpdates(unit)) {
    const contradicts = saysVacant && unit.status !== 'held';
    if (worked.changes.length > 0) return review(`The unit is ${unit.status} and the re-sent record changes it (${summary}).`);
    if (contradicts) return review(`The unit is ${unit.status} and the landlord now says it is vacant.`);
    // The source a unit was registered from, offering a unit that is withdrawn,
    // is saying the unit is back. A held or leased unit's listing commonly
    // stays up, so that is not news.
    if (unit.status === 'withdrawn' && held.registered) return review('The unit is withdrawn and its source is offering it again.');
  }

  const detail = worked.changes.length > 0
    ? `Updated: ${summary}.${worked.fitKept}`
    : restated
      ? 'This source already supplied this record. What it says has changed and is kept with its link. Nothing about the unit changed: where it differs, another source or stronger evidence decides.'
      : 'This source already supplied this record. Nothing in it has changed.';
  const result = await finish(worked.changes.length > 0 ? 'updated' : 'duplicate', unitId, `${detail}${pauseNote(unit, saysVacant, receivedAt)}`);
  await nameLandlord(s, listing.contact, statement, worked);
  await touchLink(s, unitId, statement, restated);
  await settle(a, unitId, worked);
  // The record stands, so what we hold of it follows it, whatever the unit's status: nothing reads it.
  if (held.registered && (await sourceKeepsListing(s, sourceId))) await saveKeptListing(s, unitId, kept(listing));
  if (saysVacant) await recordVacancyConfirmation(s, { unitId, stillVacant: true, channel: 'portal', confirmedAt: receivedAt, rawRecordId });
  return result;
}

/**
 * The source says a record is no longer offered.
 *
 * The landlord personally withdrawing the unit, through the record the unit
 * was registered from or another submission of the same owner account on the
 * same source, withdraws it: an available, paused or held unit. A leased unit
 * is left for a person.
 *
 * Anything else is a source saying "gone", and that never withdraws a unit. It
 * is recorded on the source's link, which from then on decides none of the
 * unit's values, so a value it decided falls to the next source. And the unit
 * is paused: off offer until its owner or manager confirms it is still
 * vacant, or a reviewer restores it. That holds whichever source speaks, the
 * one the unit was registered from included, and it holds for a landlord's
 * withdrawal that arrives through a record of another account joined to the
 * unit later: the account that sent it is known, but an account shows who sent
 * a record, not that they are the unit's landlord.
 *
 * A held or leased unit is not paused now. A listing commonly changes status
 * because of our own placement. The source's word is kept, and the unit is
 * paused when it would next come back on offer (see registry
 * changeUnitStatus). If leaving the source out would change such a unit's
 * values, nothing is done and a person looks.
 */
async function applyRemoval(a: Arrival, removal: Removal): Promise<IntakeResult> {
  const { s, sourceId, rawRecordId, receivedAt, finish } = a;
  const held = await findHeldRecord(s, sourceId, removal.sourceRef);
  if (!held) return finish('ignored', null, `No unit is held for this record (${removal.reason}). Nothing to withdraw.`);
  const unitId = held.unitId;
  const unit = await loadHeldUnit(s, unitId);
  const links = await loadLinks(s, unitId);
  const mine = links.find((l) => l.sourceId === sourceId && l.sourceRef === removal.sourceRef);
  if (!mine) throw new Error(`the link to unit ${unitId} for this record could not be read`);
  const gone = { sourceId, sourceRef: removal.sourceRef, rawRecordId, receivedAt, reason: removal.reason };

  if (removal.notSeenSince && held.lastSeenActiveAt !== null && held.lastSeenActiveAt > removal.notSeenSince) {
    return finish('ignored', unitId, `The source sent this listing as on offer on ${held.lastSeenActiveAt.toISOString()}, after the run it was missing from began. Nothing changed.`);
  }

  // The landlord's own word: through the record the unit was registered from,
  // or through another submission of the same owner account on the same
  // source. The second is a unit its owner withdrew, offered again as a new
  // submission, and a reviewer relisted: the new submission is only joined, and
  // without this its withdrawal would be taken for a source saying "gone", and
  // a unit held for a household would stay held.
  const sameOwner = !held.registered && removal.byLandlord && held.entryAccountId !== null
    && (await s.client.query(
      `SELECT 1 FROM units u JOIN unit_sources r ON r.disaster_id = u.disaster_id AND r.unit_id = u.id AND r.source_id = u.source_id AND r.source_ref = u.source_ref
        WHERE u.id = $1 AND u.source_id = $2 AND r.entry_account_id = $3`, [unitId, sourceId, held.entryAccountId])).rowCount! > 0;
  if (removal.byLandlord && (held.registered || sameOwner)) {
    const withdraw = async (note: string) => {
      await changeUnitStatus(s, unitId, 'withdrawn', `source withdrew the record: ${removal.reason}`);
      const result = await finish('removed', unitId, `Withdrawn: ${removal.reason}.${note}`);
      await markLinkGone(s, unitId, gone);
      return result;
    };
    switch (unit.status) {
      case 'available':
        return withdraw('');
      case 'paused':
        return withdraw(' The unit was paused because a source had said it was gone.');
      case 'held':
        return withdraw(' The unit was held for a household, so that hold has ended.');
      case 'leased':
        return finish('rejected', unitId, `The unit is leased and its landlord has withdrawn it (${removal.reason}). Nothing was changed. Needs review.`);
      case 'withdrawn': {
        const result = await finish('ignored', unitId, `Already withdrawn (${removal.reason}). Nothing changed.`);
        if (mine.active) await markLinkGone(s, unitId, gone);
        return result;
      }
    }
  }

  const said = `This source no longer offers the unit (${removal.reason}).`;
  if (unit.status === 'withdrawn') {
    const result = await finish('ignored', unitId, `${said} The unit is already withdrawn. Nothing changed.`);
    if (mine.active) await markLinkGone(s, unitId, gone);
    return result;
  }
  if (!mine.active) return finish('ignored', unitId, `This source had already said it no longer offers the unit (${removal.reason}). Nothing changed.`);

  const worked = await workOut(a, unit, links.map((l): Link => (l === mine ? { ...l, active: false } : l)));
  if (!worked.ok) return finish('rejected', unitId, `${said} ${worked.reason} Nothing was changed. Needs review.`);
  const summary = worked.changes.map(describeChange).join('; ');
  if (!takesUpdates(unit) && worked.changes.length > 0) {
    return finish('rejected', unitId, `${said} The unit is ${unit.status}, and leaving this source out would change it (${summary}). Nothing was changed. Needs review.`);
  }
  const updated = worked.changes.length > 0 ? ` Its word is no longer taken. Updated: ${summary}.${worked.fitKept}` : '';
  // The owner or manager confirming the unit vacant after this was received has
  // already answered it. Only a record run again in review arrives that late.
  const answered = unit.lastConfirmedAt !== null && unit.lastConfirmedAt > receivedAt;

  let outcome: IntakeResult['outcome'] = worked.changes.length > 0 ? 'updated' : 'ignored';
  let effect: string;
  if (answered) {
    effect = ` Its owner or manager confirmed the unit vacant on ${day(unit.lastConfirmedAt!)}, after this was received, so the unit's status does not change.`;
  } else if (unit.status === 'available') {
    outcome = 'paused';
    effect = ' The unit is paused: it is not offered to a household until its owner or manager confirms it is still vacant, or a reviewer restores it.';
  } else if (unit.status === 'paused') {
    effect = ' The unit was already paused, and stays paused.';
  } else {
    effect = ` The unit is ${unit.status}, so its status does not change now. If it comes back on offer it will be paused until its owner or manager confirms it is still vacant.`;
  }
  const result = await finish(outcome, unitId, `${said}${updated}${effect}`);
  await markLinkGone(s, unitId, gone);
  await settle(a, unitId, worked);
  const after = await recordSaidGone(s, unitId, receivedAt, `a source said the unit is gone: ${removal.reason}`);
  // The unit is locked, so what was just said about it must be what happened.
  if (after.answered !== answered || (outcome === 'paused') !== (unit.status === 'available' && after.status === 'paused')) {
    throw new Error(`unit ${unitId}: the record was stored as ${outcome} and the unit is ${after.status}`);
  }
  return result;
}
