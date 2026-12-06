import type { GeoPoint, UnitStatus } from '../domain/types.js';
import type { DisasterSession } from '../registry/repository.js';
import { addressKey, buildingKey, directionFreeKey, hasUnitDesignator } from './address.js';
import type { CanonicalListing } from './canonical.js';
import { checkMerge, type Compared, type MergeChecks } from './merge-checks.js';

/**
 * The units a record that is not yet joined to anything could be, and what
 * intake does about them (docs/design/sourcing-and-dedup.md, step 4).
 *
 * A held unit is a candidate for a record in one of two ways:
 *
 *   unit      one of the unit's sources gives exactly the record's address:
 *             street, unit designator and ZIP Code;
 *   building  the street and ZIP Code are the same, and one side names a unit
 *             within the building where the other names none. "12 Oak St" and
 *             "12 Oak St Apt 4" may be one unit described two ways, or two of
 *             the units in one building.
 *   direction the address is the same once street directions are taken out:
 *             "1021 E Garfield Ave" and "1021 Garfield Ave". Treated as a
 *             building-level candidate is: a person decides when nothing
 *             compared differs, and the record registers on its own when
 *             something does (as "1430 E 900 S" and "1430 W 900 S", far apart).
 *
 * A unit a reviewer has said this record is not is never a candidate again.
 *
 * Intake joins a record to a unit by itself only at the first level, only when
 * every check passes, only when exactly one unit qualifies, and only when the
 * record's own source is not already showing that unit on offer under another
 * identifier. A source lists a unit once: two of its listings on offer at one
 * address are more likely two units (a duplex whose owner gave no unit
 * numbers) than one. Once the source has said the first is gone, a second
 * identifier is a relisting and joins. Everything else that could be the same
 * unit goes to a person. The one thing not sent to
 * a person is a building-level candidate that fails a check: a building with
 * forty units would otherwise send every record for it to review.
 *
 * The same reading of the candidates is used by intake, by the review screen
 * and by the two review decisions, so what a reviewer is shown is what intake
 * acted on.
 */
export interface Candidate {
  unitId: string;
  status: UnitStatus;
  addressText: string;
  level: 'unit' | 'building' | 'direction';
  /** The unit was registered from the same source as the record, under another identifier. */
  sameSource: boolean;
  /**
   * The unit was registered on the same source people enter units into, by a
   * different account from the one that sent the record: a second person
   * claiming the home, not the same owner listing it twice.
   */
  otherAccount: boolean;
  /**
   * The record's own source holds another listing for this unit that it still
   * shows as on offer. For a source people enter units into, only a listing
   * the record's own account entered counts: another account's is a different
   * question, answered in intake ("who may enter a unit").
   */
  sameSourceOnOffer: boolean;
  /** How far the record's map location is from the unit's. Null when the record has no location to compare. */
  distanceMeters: number | null;
  /** The record checked against the unit as it stands. */
  checks: MergeChecks;
  /**
   * The record cannot be registered as a new unit while this candidate stands:
   * every unit-level candidate, and a building-level one that fails no check.
   */
  blocking: boolean;
}

/** What the record says, for comparing. */
export interface RecordFacts extends Compared {
  sourceId: string;
  sourceRef: string;
  /** The account that entered the record, where the source is one people enter units into. Otherwise null. */
  entryAccountId: string | null;
  /** The record's address as a comparison key (see address.ts). */
  addressKey: string;
  /** Where the record is on the map. Null when it has an address only and was not placed. */
  location: GeoPoint | null;
}

/** What a listing says, for comparing, with the map location it is to be compared at. */
export function factsOf(sourceId: string, listing: CanonicalListing, location: GeoPoint | null, entryAccountId: string | null): RecordFacts {
  return {
    sourceId, sourceRef: listing.sourceRef, entryAccountId, addressKey: addressKey(listing.address), location,
    bedrooms: listing.bedrooms, bathrooms: listing.details.bathrooms, livingAreaSqft: listing.details.livingAreaSqft, monthlyRentCents: listing.monthlyRentCents,
  };
}

/** Every candidate for the record, unit-level first, then nearest first. Reads only. */
export async function findCandidates(s: DisasterSession, record: RecordFacts): Promise<Candidate[]> {
  const result = await s.client.query<{
    id: string; status: UnitStatus; address_text: string; source_id: string; bedrooms: number; bathrooms: number | null;
    living_area_sqft: number | null; monthly_rent_cents: number; same_key: boolean; other_street: boolean; registering_account: string | null; distance: number | null; on_offer_here: boolean;
  }>(
    // The links at this address are found first, through the address indexes only, and units are joined to
    // them by id. Left to itself the planner may start from every unit in the disaster while its statistics
    // still say the tables are small, which a surge outruns: measured at 58 ms a call with 500 units
    // (docs/research/load-test.md).
    `WITH near AS MATERIALIZED (
       SELECT l.unit_id, l.address_key FROM unit_sources l WHERE l.address_key = $1
       UNION ALL
       SELECT l.unit_id, l.address_key FROM unit_sources l
        WHERE l.building_key = $2 AND (split_part(l.address_key, '|', 2) <> '') <> $3::boolean
       UNION ALL
       SELECT l.unit_id, l.address_key FROM unit_sources l
        WHERE l.direction_free_key = $9 AND l.address_key <> $1),
     hits AS MATERIALIZED (
       SELECT unit_id, bool_or(address_key = $1) AS same_key, bool_and(split_part(address_key, '|', 1) <> split_part($1, '|', 1)) AS other_street
         FROM near GROUP BY unit_id)
     SELECT u.id, u.status, u.address_text, u.source_id, u.bedrooms, u.bathrooms, u.living_area_sqft, u.monthly_rent_cents,
            h.same_key, h.other_street,
            (SELECT k.entry_account_id FROM unit_sources k
              WHERE k.disaster_id = u.disaster_id AND k.unit_id = u.id AND k.source_id = u.source_id AND k.source_ref = u.source_ref) AS registering_account,
            EXISTS (SELECT 1 FROM unit_sources o
                     WHERE o.disaster_id = u.disaster_id AND o.unit_id = u.id
                       AND o.source_id = $6 AND o.source_ref <> $7 AND o.offered
                       AND o.entry_account_id IS NOT DISTINCT FROM $8::uuid) AS on_offer_here,
            CASE WHEN $4::float8 IS NULL THEN NULL
                 ELSE ST_Distance(u.location::geography, ST_SetSRID(ST_MakePoint($4::float8, $5::float8), 4326)::geography) END AS distance
       FROM hits h
       -- Each unit is fetched by its id from the links found, never the other way round. LIMIT 1 (an id is
       -- one unit) also keeps the planner from unfolding this into a join it may start from the units side.
       CROSS JOIN LATERAL (SELECT * FROM units WHERE units.id = h.unit_id LIMIT 1) u
      WHERE NOT EXISTS (
              SELECT 1 FROM unit_distinctions d
               WHERE d.disaster_id = u.disaster_id AND d.unit_id = u.id AND d.source_id = $6 AND d.source_ref = $7
                 -- A decision a merge took back no longer stands (migration 028).
                 AND NOT EXISTS (SELECT 1 FROM unit_distinction_withdrawals w WHERE w.distinction_id = d.id))
      ORDER BY same_key DESC, distance NULLS LAST, u.id`,
    [
      record.addressKey, buildingKey(record.addressKey), hasUnitDesignator(record.addressKey),
      record.location?.lon ?? null, record.location?.lat ?? null, record.sourceId, record.sourceRef, record.entryAccountId,
      directionFreeKey(record.addressKey),
    ],
  );
  return result.rows.map((r) => {
    const distanceMeters = r.distance === null ? null : Math.round(r.distance);
    const checks = checkMerge(
      { bedrooms: r.bedrooms, bathrooms: r.bathrooms, livingAreaSqft: r.living_area_sqft, monthlyRentCents: r.monthly_rent_cents },
      { bedrooms: record.bedrooms, bathrooms: record.bathrooms, livingAreaSqft: record.livingAreaSqft, monthlyRentCents: record.monthlyRentCents },
      distanceMeters,
    );
    const level = r.same_key ? 'unit' as const : r.other_street ? 'direction' as const : 'building' as const;
    return {
      unitId: r.id, status: r.status, addressText: r.address_text, level, sameSource: r.source_id === record.sourceId,
      otherAccount: r.source_id === record.sourceId && record.entryAccountId !== null && r.registering_account !== null && r.registering_account !== record.entryAccountId,
      sameSourceOnOffer: r.on_offer_here, distanceMeters, checks,
      blocking: level === 'unit' || checks.failures.length === 0,
    };
  });
}

/** Remembers that a person said this source record is not that unit. */
export async function rememberDistinct(
  s: DisasterSession,
  pair: { unitId: string; sourceId: string; sourceRef: string; rawRecordId: string },
): Promise<void> {
  await s.client.query(
    `INSERT INTO unit_distinctions (disaster_id, unit_id, source_id, source_ref, raw_record_id, actor) VALUES ($1, $2, $3, $4, $5, $6)`,
    [s.disasterId, pair.unitId, pair.sourceId, pair.sourceRef, pair.rawRecordId, s.actor],
  );
}

export type Choice =
  /** No held unit stands in the way. `differing` are building-level candidates that were compared and fail a check. */
  | { kind: 'register'; differing: Candidate[] }
  /** Join the record to this unit. `forced` when a person decided it, whatever the checks say. */
  | { kind: 'join'; candidate: Candidate; forced: boolean }
  /** Nothing is done and a person looks. `unitId` is set when the question is about one unit. */
  | { kind: 'review'; unitId: string | null; detail: string };

const supplier = (c: Candidate) => (c.sameSource ? 'this source under another identifier' : 'another source');
/** The most units a message names. The review screen lists them all. */
const NAMED_AT_MOST = 5;
const named = (cs: readonly Candidate[]) =>
  cs.slice(0, NAMED_AT_MOST).map((c) => c.unitId).join(', ') + (cs.length > NAMED_AT_MOST ? ` and ${cs.length - NAMED_AT_MOST} more` : '');

/**
 * What intake does with a record, given its candidates. Pure.
 *
 * `sameAs` is a unit a reviewer has said the record is. It must be a candidate
 * that stands in the record's way; the checks then stop nothing.
 */
export function chooseAmong(candidates: readonly Candidate[], recordHasUnitDesignator: boolean, sameAs?: string): Choice {
  if (sameAs !== undefined) {
    const chosen = candidates.find((c) => c.unitId === sameAs && c.blocking);
    return chosen
      ? { kind: 'join', candidate: chosen, forced: true }
      : { kind: 'review', unitId: null, detail: `Unit ${sameAs} is not a unit this record could be taken for. Nothing was changed. Needs review.` };
  }

  const exact = candidates.filter((c) => c.level === 'unit');
  if (exact.length > 0) {
    const passing = exact.filter((c) => c.checks.failures.length === 0);
    if (passing.length === 1) {
      const one = passing[0]!;
      // A unit that was withdrawn and is now offered again, under a new
      // identifier or by another source, may be back on the market. Linking it
      // silently would lose it, so a person looks.
      if (one.status === 'withdrawn') {
        return {
          kind: 'review', unitId: one.unitId,
          detail: `Same address as unit ${one.unitId}, which was supplied by ${supplier(one)} and is withdrawn. It may be on offer again. Nothing was changed. Needs review.`,
        };
      }
      // One source, two identifiers, both on offer at one address: the source
      // is describing two listings, and nothing compared says they are one.
      if (one.sameSourceOnOffer) {
        return {
          kind: 'review', unitId: one.unitId,
          detail: `Same address as unit ${one.unitId}, which this source still shows on offer under another identifier. A source lists a unit once, so this may be a second unit at the address. Not joined. Needs review.`,
        };
      }
      return { kind: 'join', candidate: one, forced: false };
    }
    if (passing.length > 1) {
      return {
        kind: 'review', unitId: null,
        detail: `Same address as ${passing.length} units (${named(passing)}), and nothing compared tells them apart. Not joined. Needs review.`,
      };
    }
    if (exact.length === 1) {
      const one = exact[0]!;
      return {
        kind: 'review', unitId: one.unitId,
        detail: `Same address as unit ${one.unitId}, already supplied by ${supplier(one)}, but it may not be the same unit: ${one.checks.failures.join('; ')}. Not joined. Needs review.`,
      };
    }
    return {
      kind: 'review', unitId: null,
      detail: `Same address as ${exact.length} units, but it may be none of them: ${exact.slice(0, NAMED_AT_MOST).map((c) => `unit ${c.unitId}: ${c.checks.failures.join('; ')}`).join('. ')}${exact.length > NAMED_AT_MOST ? `. And ${exact.length - NAMED_AT_MOST} more` : ''}. Not joined. Needs review.`,
    };
  }

  const building = candidates.filter((c) => c.level !== 'unit');
  const directions = building.filter((c) => c.level === 'direction' && c.blocking);
  if (directions.length > 0) {
    return {
      kind: 'review', unitId: directions.length === 1 ? directions[0]!.unitId : null,
      detail: `${directions.length === 1 ? `Unit ${directions[0]!.unitId} is` : `${directions.length} units (${named(directions)}) are`} held at an address that differs from this record's only in its street directions (one is missing, or they are opposite). Nothing that could be compared differs, so it may be the same unit. Not registered. Needs review.`,
    };
  }
  const alike = building.filter((c) => c.blocking);
  if (alike.length > 0) {
    const theirs = recordHasUnitDesignator ? 'with no unit number' : 'with a unit number';
    const ours = recordHasUnitDesignator ? 'gives one' : 'gives none';
    return {
      kind: 'review', unitId: alike.length === 1 ? alike[0]!.unitId : null,
      detail: `${alike.length === 1 ? `Unit ${alike[0]!.unitId} is` : `${alike.length} units (${named(alike)}) are`} held at the same street address ${theirs}, and this record ${ours}. Nothing that could be compared differs, so it may be the same unit. Not registered. Needs review.`,
    };
  }
  return { kind: 'register', differing: building };
}
