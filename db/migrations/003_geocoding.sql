-- Geocoding: where a unit's map location came from.
--
-- A location either arrived with the record (source_supplied) or was worked
-- out from the typed address (geocoded). For a geocoded location the row keeps
-- the geocoder's score, the address it matched and the reference data used, so
-- a reviewer can see how the unit was placed.

ALTER TABLE units
  ADD COLUMN location_source          text NOT NULL DEFAULT 'source_supplied'
    CHECK (location_source IN ('source_supplied', 'geocoded')),
  ADD COLUMN geocode_rating           integer CHECK (geocode_rating >= 0),
  ADD COLUMN geocode_matched_address  text,
  ADD COLUMN geocode_data             text,
  ADD CHECK (
    (location_source = 'geocoded'
       AND geocode_rating IS NOT NULL AND geocode_matched_address IS NOT NULL AND geocode_data IS NOT NULL)
    OR
    (location_source = 'source_supplied'
       AND geocode_rating IS NULL AND geocode_matched_address IS NULL AND geocode_data IS NULL)
  );
