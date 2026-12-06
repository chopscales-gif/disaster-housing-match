-- A map location that came with a record is checked against the record's own
-- address before it is used (src/intake/geocoding/location-check.ts).
--
-- Until now such a point was used as it was. From here on it is compared with
-- where the street data places the address, or, where the street data cannot
-- place it, with the state and the street the address names. A point in doubt
-- stops the record for a person, who may give the location by hand: the
-- decision is the existing 'placed' one, and the unit then says a reviewer
-- placed it. A point that passes is kept with what it was compared with.

ALTER TABLE units
  -- What the check found for a location that came with the record:
  --   result  agrees       the point is near where the street data places the
  --                        address, or near the street the address names
  --           unconfirmed  the point is in the state the address names and
  --                        nothing more could be compared
  --   basis   address, street or state: what the point was compared with
  -- together with the distances, the matched address and the reference data.
  -- Null for a location worked out from the address or given by a reviewer,
  -- for a unit registered before this migration, and for one registered with
  -- no street data set up. A point in doubt never registers a unit, so 'doubt'
  -- is not a value here.
  ADD COLUMN location_check jsonb
    CHECK (location_check IS NULL OR (
      location_source = 'source_supplied'
      AND jsonb_typeof(location_check) = 'object'
      AND location_check ->> 'result' IN ('agrees', 'unconfirmed')
      AND location_check ->> 'basis' IN ('address', 'street', 'state')
      AND (location_check ->> 'result' <> 'unconfirmed' OR location_check ->> 'basis' = 'state')
      AND location_check ->> 'policyVersion' IS NOT NULL));

-- The units whose location nothing could confirm, for anyone who wants to go through them.
CREATE INDEX units_location_unconfirmed ON units (disaster_id, id) WHERE location_check ->> 'result' = 'unconfirmed';
