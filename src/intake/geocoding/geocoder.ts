import type { GeoPoint } from '../../domain/types.js';
import { haversineMeters } from '../../matching/geo.js';
import type { Address } from '../canonical.js';

/**
 * Turns a street address into a map location. Used only for records that
 * arrive without one (a landlord types an address, not coordinates).
 *
 * A geocoder always returns its best guess, and a wrong location is worse than
 * none: it puts the unit in the wrong rent area and the wrong distance from a
 * household. So a match is only taken when it agrees with what was typed (see
 * judgeCandidates). Anything else is refused with a reason and goes to a person.
 */
export interface Geocoder {
  /** Throws if the geocoder cannot be reached. A refusal is a result, not an error. */
  geocode(address: Address): Promise<GeocodeResult>;
}

/**
 * What the street data shows at a point on the map. Used when a reviewer gives
 * a location by hand, so that they and anyone reading later can see whether the
 * point is where the address says it is. It reports; it does not decide.
 */
export interface PlaceLookup {
  /** Throws if the street data cannot be reached. */
  whatIsAt(location: GeoPoint, address: Address): Promise<PlaceFacts>;
}

/** Named streets farther from the point than this are not listed as nearby. */
export const NEARBY_STREET_METERS = 200;
/** How far from the point the street named in the address is looked for. */
export const TYPED_STREET_SEARCH_METERS = 1000;

export interface NearbyStreet {
  name: string;
  /** Distance from the point to the nearest part of the street, in whole meters. */
  meters: number;
}

export interface PlaceFacts {
  /** The state whose outline covers the point, as two letters. Null when no state's does. */
  state: string | null;
  /** The county or equivalent whose outline covers the point, for example "Salt Lake County". */
  county: string | null;
  /** Whether street data for that state is loaded. When it is not, the street lists below are empty for want of data. */
  streetDataLoaded: boolean;
  /** Up to five named roads within NEARBY_STREET_METERS, nearest first. */
  streetsNearby: NearbyStreet[];
  /** The street name read from the typed address. Null when none could be read. */
  typedStreetName: string | null;
  /** The nearest road within TYPED_STREET_SEARCH_METERS whose name contains typedStreetName. Null when there is none. */
  typedStreet: NearbyStreet | null;
  /** The reference data, for example "TIGER/Line 2025". */
  data: string;
}

export type GeocodeResult =
  | {
      ok: true;
      location: GeoPoint;
      /** The geocoder's own score. 0 is an exact match; higher is looser. */
      rating: number;
      /** The address the geocoder matched, as it writes it. */
      matchedAddress: string;
      /** The reference data the location came from, for example "TIGER/Line 2025". */
      data: string;
      /** The acceptance rules this match passed. */
      policy: GeocodePolicy;
      /** A direction that was typed is missing from the match, and the match was taken under directionLeftOffNamedStreet. */
      directionLeftOff: boolean;
    }
  | { ok: false; reason: string };

/** The parts of a street address that must agree between what was typed and what was matched. */
export interface AddressParts {
  houseNumber: number | null;
  preDirection: string | null;
  streetName: string | null;
  postDirection: string | null;
  zip: string | null;
  state: string | null;
}

export interface GeocodeCandidate {
  parts: AddressParts;
  location: GeoPoint;
  rating: number;
  matchedAddress: string;
}

export interface GeocodePolicy {
  /** Refuse a match the geocoder scores looser than this. */
  maxRating: number;
  /** Two equally scored matches farther apart than this mean the address is ambiguous. */
  maxTieSpreadMeters: number;
  /**
   * What to do when a typed direction is missing from the match on a street
   * with a name ("2002 E Sylvan Ave" matched to "2002 Sylvan Ave"). The street
   * data often leaves the direction off such streets. "accept_if_only_place"
   * takes the match unless the geocoder offers a second place, farther away
   * than maxTieSpreadMeters, for the same house number and street name. A
   * direction changed for another, or missing on a numbered street
   * ("400 S"), is always refused. Absent means "refuse".
   */
  directionLeftOffNamedStreet?: 'refuse' | 'accept_if_only_place';
}

/**
 * Checked against two samples of Utah addresses with known locations
 * (docs/research/geocoder-accuracy-trial.md). The score limit never decided a
 * case there: every match that passed the agreement rules scored 20 or better.
 * The direction rule was chosen on the first sample and confirmed on the
 * second. Not measured in any other state.
 */
export const DEFAULT_GEOCODE_POLICY: GeocodePolicy = {
  maxRating: 20,
  maxTieSpreadMeters: 100,
  directionLeftOffNamedStreet: 'accept_if_only_place',
};

/** How many candidates to ask the geocoder for. The direction rule looks through all of them for a second place. */
export const GEOCODE_CANDIDATES = 10;

const same = (a: string | null, b: string | null) => (a ?? '').trim().toUpperCase() === (b ?? '').trim().toUpperCase();

/**
 * Decides whether the geocoder's best candidate may be used. Candidates must be
 * ordered best first. The score alone is not enough: the geocoder will move an
 * out-of-range house number to the end of the street, or swap North for South,
 * and still report a good score. So the house number, street name, ZIP and
 * state must be the ones typed, and a direction that was typed must not change.
 * A direction the geocoder adds ("350 State St" to "350 N State St") is allowed.
 * A typed direction the match leaves off is taken only under
 * policy.directionLeftOffNamedStreet.
 */
export function judgeCandidates(
  typed: AddressParts,
  candidates: readonly GeocodeCandidate[],
  policy: GeocodePolicy,
): { ok: true; candidate: GeocodeCandidate; directionLeftOff: boolean } | { ok: false; reason: string } {
  if (typed.houseNumber === null) return { ok: false, reason: 'The address has no house number.' };
  const best = candidates[0];
  if (!best) return { ok: false, reason: 'No street match was found for this address.' };

  const refuse = (what: string) => ({ ok: false as const, reason: `Closest street match is "${best.matchedAddress}", ${what}.` });
  if (best.parts.houseNumber !== typed.houseNumber) return refuse('which has a different house number');
  if (!same(best.parts.streetName, typed.streetName)) return refuse('which has a different street name');
  if (!same(best.parts.zip, typed.zip)) return refuse('which has a different ZIP code');
  if (!same(best.parts.state, typed.state)) return refuse('which is in a different state');
  let directionLeftOff = false;
  for (const [wanted, got] of [[typed.preDirection, best.parts.preDirection], [typed.postDirection, best.parts.postDirection]] as const) {
    if (!wanted?.trim() || same(got, wanted)) continue;
    const numberedStreet = /^\d+$/.test((typed.streetName ?? '').trim());
    if (got?.trim() || numberedStreet || policy.directionLeftOffNamedStreet !== 'accept_if_only_place') {
      return refuse('which has a different direction');
    }
    directionLeftOff = true;
  }
  if (directionLeftOff) {
    // The direction is what tells two streets of one name apart. Without it, a second place for the same number and name means we cannot tell.
    const other = candidates.find(
      (c, i) =>
        i > 0 && c.parts.houseNumber === typed.houseNumber && same(c.parts.streetName, typed.streetName) &&
        haversineMeters(c.location, best.location) > policy.maxTieSpreadMeters,
    );
    if (other) {
      return refuse(`which leaves off the direction, and "${other.matchedAddress}" is another place with that number and street name`);
    }
  }
  if (best.rating > policy.maxRating) return refuse(`which is too loose a match (score ${best.rating}, limit ${policy.maxRating})`);

  const rival = candidates.find(
    (c, i) => i > 0 && c.rating === best.rating && haversineMeters(c.location, best.location) > policy.maxTieSpreadMeters,
  );
  if (rival) {
    return { ok: false, reason: `The address matches two places equally well: "${best.matchedAddress}" and "${rival.matchedAddress}".` };
  }
  return { ok: true, candidate: best, directionLeftOff };
}
