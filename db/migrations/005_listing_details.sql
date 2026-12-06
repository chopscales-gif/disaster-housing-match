-- More of what a listing says about the unit, as fields that can be searched
-- and matched on, plus everything else the source sent that we have no field for.
-- Every detail is NULL when the source did not state it.

ALTER TABLE units
  -- Halves allowed: 1.5 is one full and one half bathroom.
  ADD COLUMN bathrooms          double precision CHECK (bathrooms BETWEEN 0 AND 20 AND bathrooms * 2 = floor(bathrooms * 2)),
  ADD COLUMN living_area_sqft   integer CHECK (living_area_sqft BETWEEN 1 AND 100000),
  -- The first day a household could move in.
  ADD COLUMN available_from     date,
  -- The shortest lease the landlord will sign.
  ADD COLUMN min_lease_months   integer CHECK (min_lease_months BETWEEN 1 AND 120),
  ADD COLUMN furnished          text CHECK (furnished IN ('furnished', 'partially', 'unfurnished')),
  -- Utilities covered by the rent. An empty list means none are; NULL means not stated.
  ADD COLUMN utilities_included text[] CHECK (utilities_included <@ ARRAY['electricity', 'gas', 'water', 'sewer', 'trash', 'internet']),
  ADD COLUMN parking_spaces     integer CHECK (parking_spaces BETWEEN 0 AND 50),
  -- The floor the unit's entrance is on. 1 is the ground floor.
  ADD COLUMN floor_level        integer CHECK (floor_level BETWEEN -5 AND 200),
  ADD COLUMN property_type      text CHECK (property_type IN ('house', 'apartment', 'condo', 'townhouse', 'duplex', 'manufactured_home', 'other')),
  ADD COLUMN year_built         integer CHECK (year_built BETWEEN 1600 AND 2100),
  -- Every part of the source's latest record that intake has no named field
  -- for, exactly as sent. Nothing reads it; it is held so nothing is lost. Kept
  -- only for sources that allow it (data_sources.keep_converted_listing), NULL
  -- otherwise.
  ADD COLUMN source_extra       jsonb CHECK (jsonb_typeof(source_extra) = 'object');
