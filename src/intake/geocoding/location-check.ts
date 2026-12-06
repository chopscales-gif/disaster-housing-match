import type { GeoPoint } from '../../domain/types.js';
import { haversineMeters } from '../../matching/geo.js';
import type { Address } from '../canonical.js';
import { TYPED_STREET_SEARCH_METERS, type GeocodeResult, type Geocoder, type NearbyStreet, type PlaceFacts, type PlaceLookup } from './geocoder.js';

/**
 * Checking a map location that came with a record.
 *
 * A feed or a landlord may send coordinates with a listing. They are usually
 * better than anything worked out from the address: on the building, not on
 * the street in front of it. They can also be plainly wrong (a transposed
 * digit, the listing office instead of the unit, a default point for the
 * city), and a wrong point puts the unit in the wrong rent area and at the
 * wrong distance from a household. So a point that came with a record is
 * compared with the record's own address before it is used.
 *
 *   1. Where the street data can place the address (the same lookup, under the
 *      same rules, as for a record with no location), the two points must be
 *      within policy.maxMetersFromAddress. Closer: the record's point is used.
 *      Farther: one of the two is wrong, and a person looks.
 *   2. Where it cannot, the point must at least be in the state the address
 *      names. In another state, or in none: a person looks.
 *   3. Then, if a road with the address's street name is within
 *      TYPED_STREET_SEARCH_METERS of the point, the point agrees with the
 *      address as far as the street.
 *   4. Otherwise nothing more can be said. The street is most often missing
 *      from the street data (docs/research/geocoder-accuracy-trial.md), which
 *      is also what a wrong point looks like. The point is used and the unit
 *      says its location is unconfirmed.
 *
 * The check reports what it compared, and that is kept with the unit.
 */
export interface LocationCheckPolicy {
  version: string;
  /** A record's point farther than this from where the street data places its address is in doubt. */
  maxMetersFromAddress: number;
}

/**
 * The distance is a choice. In the geocoder trial 0.2% to 0.4% of accepted
 * street matches were more than 1 km from the address point, and 2% to 2.8%
 * more than 250 m (more for buildings with unit numbers). At 1,000 m a correct
 * point is sent to a person about three times in a thousand. A point less than
 * that from its address is not caught.
 */
export const DEFAULT_LOCATION_CHECK_POLICY: LocationCheckPolicy = {
  version: 'location-check-2026-11-23',
  maxMetersFromAddress: 1000,
};

export interface LocationCheck {
  /** agrees: use it. unconfirmed: use it, and say that nothing could confirm it. doubt: a person looks. */
  result: 'agrees' | 'unconfirmed' | 'doubt';
  /** What the point was compared with: where the street data places the address, the street the address names, or the state only. */
  basis: 'address' | 'street' | 'state';
  /** What was found, in words, for the record's reason. */
  detail: string;
  /** Where the street data places the address. Null when it cannot. */
  addressLocation: GeoPoint | null;
  /** The address the street data matched, as it writes it. */
  matchedAddress: string | null;
  /** From the record's point to addressLocation, in whole meters. */
  metersFromAddress: number | null;
  /** Why the street data could not place the address. Null when it could. */
  geocoderRefusal: string | null;
  /** The state and county whose outlines cover the point. Null when not looked up, or when none does. */
  state: string | null;
  county: string | null;
  /** The road with the address's street name nearest the point, if one is within TYPED_STREET_SEARCH_METERS. */
  street: NearbyStreet | null;
  /** The reference data, for example "TIGER/Line 2025". Null when the street data had nothing to say. */
  data: string | null;
  policyVersion: string;
}

/** Every reason a point is in doubt starts with this, so that review can tell such a rejection from any other. */
export const LOCATION_IN_DOUBT = 'The map location sent with the record is in doubt:';

/**
 * Judges a record's point from what the street data says. `facts` is what the
 * street data has at the point, and is only read when the address could not be
 * placed. Pure.
 */
export function judgeLocation(
  location: GeoPoint,
  address: Pick<Address, 'state'>,
  placed: GeocodeResult,
  facts: PlaceFacts | null,
  policy: LocationCheckPolicy = DEFAULT_LOCATION_CHECK_POLICY,
): LocationCheck {
  const blank = {
    addressLocation: null, matchedAddress: null, metersFromAddress: null, geocoderRefusal: null,
    state: null, county: null, street: null, data: null, policyVersion: policy.version,
  };
  if (placed.ok) {
    const meters = Math.round(haversineMeters(location, placed.location));
    const found = { ...blank, addressLocation: placed.location, matchedAddress: placed.matchedAddress, metersFromAddress: meters, data: placed.data };
    return meters > policy.maxMetersFromAddress
      ? {
        ...found, result: 'doubt', basis: 'address',
        detail: `${LOCATION_IN_DOUBT} it is ${meters} m from where the street data places the address ("${placed.matchedAddress}", ${placed.data}). More than ${policy.maxMetersFromAddress} m apart, one of the two is wrong.`,
      }
      : {
        ...found, result: 'agrees', basis: 'address',
        detail: `The map location sent with the record is ${meters} m from where the street data places the address ("${placed.matchedAddress}", ${placed.data}).`,
      };
  }
  if (!facts) throw new Error('the address could not be placed, and what the street data has at the point was not looked up');
  const at = { ...blank, geocoderRefusal: placed.reason, state: facts.state, county: facts.county, street: facts.typedStreet, data: facts.data };
  const wanted = address.state.toUpperCase();
  if (facts.state === null) {
    return { ...at, result: 'doubt', basis: 'state', detail: `${LOCATION_IN_DOUBT} it is not in any state or territory, and the address is in ${wanted}.` };
  }
  if (facts.state !== wanted) {
    return {
      ...at, result: 'doubt', basis: 'state',
      detail: `${LOCATION_IN_DOUBT} it is in ${facts.state}${facts.county ? ` (${facts.county})` : ''}, and the address is in ${wanted}.`,
    };
  }
  const where = `in ${facts.state}${facts.county ? ` (${facts.county})` : ''}`;
  if (facts.typedStreet) {
    return {
      ...at, result: 'agrees', basis: 'street',
      detail: `The street data could not place the address, so the map location sent with the record was compared with the street: ${facts.typedStreet.name} is ${facts.typedStreet.meters} m from it, ${where} (${facts.data}).`,
    };
  }
  const why = !facts.streetDataLoaded
    ? `street data for ${facts.state} is not loaded`
    : facts.typedStreetName
      ? `no road named "${facts.typedStreetName}" is within ${TYPED_STREET_SEARCH_METERS} m of it in the street data (${facts.data})`
      : 'no street name could be read from the address';
  return {
    ...at, result: 'unconfirmed', basis: 'state',
    detail: `The map location sent with the record is ${where}, as the address says. Nothing more could confirm it: the street data could not place the address, and ${why}.`,
  };
}

export interface LocationCheckTools {
  geocoder: Geocoder;
  places: PlaceLookup;
}

/** Looks up what is needed and judges the point. Reads only. Throws if the street data cannot be reached. */
export async function checkSuppliedLocation(
  tools: LocationCheckTools,
  location: GeoPoint,
  address: Address,
  policy: LocationCheckPolicy = DEFAULT_LOCATION_CHECK_POLICY,
): Promise<LocationCheck> {
  const placed = await tools.geocoder.geocode(address);
  return judgeLocation(location, address, placed, placed.ok ? null : await tools.places.whatIsAt(location, address), policy);
}
