import pg from 'pg';
import type { GeoPoint } from '../../domain/types.js';
import type { Address } from '../canonical.js';
import {
  DEFAULT_GEOCODE_POLICY,
  GEOCODE_CANDIDATES,
  judgeCandidates,
  NEARBY_STREET_METERS,
  TYPED_STREET_SEARCH_METERS,
  type AddressParts,
  type GeocodeCandidate,
  type GeocodePolicy,
  type GeocodeResult,
  type Geocoder,
  type NearbyStreet,
  type PlaceFacts,
  type PlaceLookup,
} from './geocoder.js';

/**
 * Geocoder backed by the PostGIS TIGER geocoder and Census TIGER/Line street
 * data, held in its own database (see scripts/geocoder/load-tiger.sh). Nothing
 * leaves our own systems: the address is looked up locally.
 *
 * What to know about it:
 * - It places a house number by its position along a street's number range.
 *   The point is on the street, near the building, not on it.
 * - It only knows streets in the states and counties that were loaded.
 * - It only knows streets that existed when that TIGER year was published.
 */

interface Row {
  t_number: number | null;
  t_pre: string | null;
  t_street: string | null;
  t_post: string | null;
  t_zip: string | null;
  t_state: string | null;
  tiger_year: number;
  state_loaded: boolean;
  rating: number | null;
  m_number: number | null;
  m_pre: string | null;
  m_street: string | null;
  m_post: string | null;
  m_zip: string | null;
  m_state: string | null;
  matched: string | null;
  lat: number | null;
  lon: number | null;
}

/** The geocoder's reference data is NAD83; the registry stores WGS84. */
const LOOKUP = `
  WITH typed AS (SELECT tiger.normalize_address($1) AS a)
  SELECT (t.a).address AS t_number, (t.a).predirabbrev AS t_pre, (t.a).streetname AS t_street,
         (t.a).postdirabbrev AS t_post, (t.a).zip AS t_zip, (t.a).stateabbrev AS t_state,
         (SELECT tiger_year FROM tiger.loader_variables) AS tiger_year,
         EXISTS (SELECT 1 FROM public.geocoder_loads l WHERE l.state = $2) AS state_loaded,
         g.rating, (g.addy).address AS m_number, (g.addy).predirabbrev AS m_pre, (g.addy).streetname AS m_street,
         (g.addy).postdirabbrev AS m_post, (g.addy).zip AS m_zip, (g.addy).stateabbrev AS m_state,
         tiger.pprint_addy(g.addy) AS matched,
         ST_Y(ST_Transform(g.geomout, 4326)) AS lat, ST_X(ST_Transform(g.geomout, 4326)) AS lon
    FROM typed t
    LEFT JOIN LATERAL tiger.geocode(t.a, ${GEOCODE_CANDIDATES}) g ON true
   ORDER BY g.rating NULLS LAST, matched, lat, lon`;

/**
 * What the street data shows at a point. $1 lon, $2 lat (WGS84), $3 the typed
 * address, $4 and $5 the half-width and half-height in degrees of a box that
 * reaches TYPED_STREET_SEARCH_METERS from the point, $6 and $7 the two
 * distances in meters. The box lets the index find the roads; the distances
 * are then measured on the ground.
 */
const AT_POINT = `
  WITH p AS (SELECT ST_Transform(ST_SetSRID(ST_MakePoint($1, $2), 4326), 4269) AS g),
  typed AS (SELECT (tiger.normalize_address($3)).streetname AS street),
  roads AS (
    SELECT e.fullname AS name, min(ST_Distance(e.the_geom::geography, p.g::geography)) AS meters
      FROM tiger.edges e, p
     WHERE e.the_geom && ST_Expand(p.g, $4::float8, $5::float8) AND e.roadflg = 'Y' AND btrim(e.fullname) <> ''
     GROUP BY e.fullname
  ),
  st AS (SELECT s.stusps FROM tiger.state s, p WHERE ST_Covers(s.the_geom, p.g) ORDER BY s.stusps LIMIT 1)
  SELECT (SELECT stusps FROM st) AS state,
         (SELECT c.namelsad FROM tiger.county c, p WHERE ST_Covers(c.the_geom, p.g) ORDER BY c.cntyidfp LIMIT 1) AS county,
         EXISTS (SELECT 1 FROM public.geocoder_loads l WHERE l.state = (SELECT stusps FROM st)) AS state_loaded,
         (SELECT tiger_year FROM tiger.loader_variables) AS tiger_year,
         (SELECT street FROM typed) AS typed_street,
         (SELECT coalesce(json_agg(json_build_object('name', n.name, 'meters', round(n.meters)) ORDER BY n.meters, n.name), '[]'::json)
            FROM (SELECT name, meters FROM roads WHERE meters <= $6::float8 ORDER BY meters, name LIMIT 5) n) AS nearby,
         (SELECT json_build_object('name', r.name, 'meters', round(r.meters))
            FROM roads r, typed t
           WHERE r.meters <= $7::float8 AND btrim(t.street) <> ''
             AND (' ' || upper(r.name) || ' ') LIKE
                 ('% ' || replace(replace(replace(upper(btrim(t.street)), '\\', '\\\\'), '%', '\\%'), '_', '\\_') || ' %')
           ORDER BY r.meters, r.name
           LIMIT 1) AS typed_road`;

interface AtPointRow {
  state: string | null;
  county: string | null;
  state_loaded: boolean;
  tiger_year: number;
  typed_street: string | null;
  nearby: NearbyStreet[];
  typed_road: NearbyStreet | null;
}

const QUERY_CANCELED = '57014';

export interface TigerGeocoder extends Geocoder, PlaceLookup {
  close(): Promise<void>;
}

export function createTigerGeocoder(options: {
  connectionString: string;
  policy?: GeocodePolicy;
  /** A lookup that runs longer than this is refused, not waited for. */
  timeoutMs?: number;
}): TigerGeocoder {
  const policy = options.policy ?? DEFAULT_GEOCODE_POLICY;
  const pool = new pg.Pool({
    connectionString: options.connectionString,
    statement_timeout: options.timeoutMs ?? 10_000,
    // The geocoder's functions call each other without a schema name.
    options: '-c search_path=public,tiger',
  });
  // An idle connection the database drops must not take the process down. The next lookup opens a new one.
  pool.on('error', (error) => console.error(`Geocoder database connection lost: ${error.message}`));

  return {
    async geocode(address: Address): Promise<GeocodeResult> {
      const text = `${address.line1}, ${address.city}, ${address.state} ${address.postalCode.slice(0, 5)}`;
      let rows: Row[];
      try {
        rows = (await pool.query<Row>(LOOKUP, [text, address.state])).rows;
      } catch (error) {
        if ((error as { code?: string }).code === QUERY_CANCELED) {
          return { ok: false, reason: 'The street lookup took too long for this address.' };
        }
        throw error;
      }
      const first = rows[0]!;
      if (!first.state_loaded) return { ok: false, reason: `Street data for ${address.state} is not loaded.` };

      const typed: AddressParts = {
        houseNumber: first.t_number, preDirection: first.t_pre, streetName: first.t_street,
        postDirection: first.t_post, zip: first.t_zip, state: first.t_state,
      };
      const candidates: GeocodeCandidate[] = rows
        .filter((r) => r.rating !== null && r.lat !== null && r.lon !== null)
        .map((r) => ({
          parts: {
            houseNumber: r.m_number, preDirection: r.m_pre, streetName: r.m_street,
            postDirection: r.m_post, zip: r.m_zip, state: r.m_state,
          },
          location: { lat: r.lat!, lon: r.lon! },
          rating: r.rating!,
          matchedAddress: r.matched ?? '',
        }));

      const verdict = judgeCandidates(typed, candidates, policy);
      if (!verdict.ok) return verdict;
      const { location, rating, matchedAddress } = verdict.candidate;
      return { ok: true, location, rating, matchedAddress, data: `TIGER/Line ${first.tiger_year}`, policy, directionLeftOff: verdict.directionLeftOff };
    },
    async whatIsAt(location: GeoPoint, address: Address): Promise<PlaceFacts> {
      const text = `${address.line1}, ${address.city}, ${address.state} ${address.postalCode.slice(0, 5)}`;
      // A degree of longitude shrinks toward the poles. The floor keeps the box finite there.
      const metersPerDegreeLon = 111_320 * Math.max(Math.cos((location.lat * Math.PI) / 180), 0.01);
      const row = (
        await pool.query<AtPointRow>(AT_POINT, [
          location.lon, location.lat, text,
          TYPED_STREET_SEARCH_METERS / metersPerDegreeLon, TYPED_STREET_SEARCH_METERS / 110_574,
          NEARBY_STREET_METERS, TYPED_STREET_SEARCH_METERS,
        ])
      ).rows[0]!;
      const typedStreetName = row.typed_street?.trim() || null;
      return {
        state: row.state, county: row.county, streetDataLoaded: row.state_loaded, streetsNearby: row.nearby,
        typedStreetName, typedStreet: row.typed_road, data: `TIGER/Line ${row.tiger_year}`,
      };
    },
    close: () => pool.end(),
  };
}
