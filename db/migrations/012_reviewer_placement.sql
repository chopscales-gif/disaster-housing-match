-- A reviewer may give the map location of a record that arrived with an
-- address only and that the street data could not place. The unit says its
-- location came from a person, and the decision keeps the point, the
-- reviewer's reason and what the street data showed at that point.

-- Where a unit's location came from now has a third answer. A location a
-- reviewer gave carries no geocoder score, matched address or reference data.
ALTER TABLE units
  DROP CONSTRAINT units_location_source_check,
  DROP CONSTRAINT units_check,
  ADD CONSTRAINT units_location_source_check
    CHECK (location_source IN ('source_supplied', 'geocoded', 'reviewer_placed')),
  ADD CONSTRAINT units_geocode_fields_check CHECK (
    (location_source = 'geocoded'
       AND geocode_rating IS NOT NULL AND geocode_matched_address IS NOT NULL AND geocode_data IS NOT NULL)
    OR
    (location_source IN ('source_supplied', 'reviewer_placed')
       AND geocode_rating IS NULL AND geocode_matched_address IS NULL AND geocode_data IS NULL)
  );

-- A fourth decision:
--   placed  a rejected record that had no map location was put through intake
--           again with a location the reviewer gave; the result is the new raw
--           record named here
-- placed_evidence is what the street data showed at the point when the
-- reviewer confirmed it: the state and county there, the streets nearby, and
-- why the address could not be placed automatically.
ALTER TABLE review_decisions
  ADD COLUMN placed_lat       double precision CHECK (placed_lat BETWEEN -90 AND 90),
  ADD COLUMN placed_lon       double precision CHECK (placed_lon BETWEEN -180 AND 180),
  ADD COLUMN placed_evidence  jsonb CHECK (jsonb_typeof(placed_evidence) = 'object'),
  DROP CONSTRAINT review_decisions_decision_check,
  DROP CONSTRAINT review_decisions_check,
  ADD CONSTRAINT review_decisions_decision_check
    CHECK (decision IN ('closed', 'retried', 'program_fit', 'placed')),
  ADD CONSTRAINT review_decisions_shape_check CHECK (
    (decision = 'closed'
       AND raw_record_id IS NOT NULL AND result_raw_record_id IS NULL AND unit_id IS NULL
       AND program_fit_from IS NULL AND program_fit_to IS NULL AND note IS NOT NULL
       AND placed_lat IS NULL AND placed_lon IS NULL AND placed_evidence IS NULL)
    OR
    (decision = 'retried'
       AND raw_record_id IS NOT NULL AND result_raw_record_id IS NOT NULL AND result_raw_record_id <> raw_record_id
       AND unit_id IS NULL AND program_fit_from IS NULL AND program_fit_to IS NULL
       AND placed_lat IS NULL AND placed_lon IS NULL AND placed_evidence IS NULL)
    OR
    (decision = 'program_fit'
       AND raw_record_id IS NULL AND result_raw_record_id IS NULL AND unit_id IS NOT NULL
       AND program_fit_from IS NOT NULL AND program_fit_to IS NOT NULL AND program_fit_from <> program_fit_to
       AND note IS NOT NULL
       AND placed_lat IS NULL AND placed_lon IS NULL AND placed_evidence IS NULL)
    OR
    (decision = 'placed'
       AND raw_record_id IS NOT NULL AND result_raw_record_id IS NOT NULL AND result_raw_record_id <> raw_record_id
       AND unit_id IS NULL AND program_fit_from IS NULL AND program_fit_to IS NULL AND note IS NOT NULL
       AND placed_lat IS NOT NULL AND placed_lon IS NOT NULL AND placed_evidence IS NOT NULL)
  );
