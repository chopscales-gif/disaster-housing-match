-- The same home written with and without a street direction ("1021 E Garfield
-- Ave" and "1021 Garfield Ave") had two address keys, so intake never compared
-- them and registered the home twice: two units, each offerable to a different
-- household. Each link now also carries its address key with the directions
-- taken out of the street part (N, S, E, W, NE, NW, SE, SW as words of their
-- own), and intake looks for units under that key too
-- (src/intake/candidates.ts). Taking directions out also folds "1430 E 900 S"
-- with "1430 W 900 S", which are different homes far apart; such a pair fails
-- the distance check and is registered as two units, as a building-level
-- candidate that fails a check is. The same is worked out in TypeScript by
-- directionFreeKey in src/intake/address.ts; the two must agree.
ALTER TABLE unit_sources
  ADD COLUMN direction_free_key text GENERATED ALWAYS AS (
    btrim(regexp_replace(' ' || split_part(address_key, '|', 1) || ' ', ' ((N|S|E|W|NE|NW|SE|SW) )+', ' ', 'g'))
    || '|' || split_part(address_key, '|', 2) || '|' || split_part(address_key, '|', 3)
  ) STORED;
CREATE INDEX unit_sources_direction_free_key ON unit_sources (disaster_id, direction_free_key);
