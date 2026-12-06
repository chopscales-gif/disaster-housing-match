-- Keeping more of what a source sends, and applying what it sends later:
-- changed records and removals.

-- Whether we may keep our converted copy of a source's listings after its raw
-- payload is purged. A licence decides this for a feed, so the default is no.
ALTER TABLE data_sources ADD COLUMN keep_converted_listing boolean NOT NULL DEFAULT false;

ALTER TABLE units
  -- The address in parts. NULL for units registered before this migration or
  -- entered another way than intake.
  ADD COLUMN address_line1   text,
  ADD COLUMN address_unit    text,
  ADD COLUMN city            text,
  ADD COLUMN state           text CHECK (state ~ '^[A-Z]{2}$'),
  ADD COLUMN postal_code     text CHECK (postal_code ~ '^\d{5}(-\d{4})?$'),
  -- The converted listing as last applied, for sources that allow it.
  ADD COLUMN listing         jsonb CHECK (jsonb_typeof(listing) = 'object'),
  -- The acceptance rules in force when the address was placed on the map.
  ADD COLUMN geocode_policy  jsonb CHECK (jsonb_typeof(geocode_policy) = 'object'),
  ADD CHECK ((address_line1 IS NULL) = (city IS NULL) AND (city IS NULL) = (state IS NULL) AND (state IS NULL) = (postal_code IS NULL)),
  ADD CHECK (address_unit IS NULL OR address_line1 IS NOT NULL),
  ADD CHECK (geocode_policy IS NULL OR location_source = 'geocoded');
CREATE INDEX units_postal_code_idx ON units (disaster_id, postal_code);

-- More outcomes for a raw record:
--   updated  the record changed a unit this source supplied earlier
--   removed  the source withdrew the unit
--   ignored  nothing changed and nobody needs to look
-- A rejected record may now name the unit it concerns, for the reviewer.
ALTER TABLE raw_records
  DROP CONSTRAINT raw_records_outcome_check,
  DROP CONSTRAINT raw_records_check,
  ADD CONSTRAINT raw_records_outcome_check
    CHECK (outcome IN ('accepted', 'duplicate', 'updated', 'removed', 'ignored', 'rejected')),
  ADD CONSTRAINT raw_records_unit_check
    CHECK (outcome NOT IN ('accepted', 'duplicate', 'updated', 'removed') OR unit_id IS NOT NULL);

-- Every change a later record made to a unit, one row per field, with the value
-- before and after. Append-only.
CREATE TABLE unit_changes (
  id             bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  disaster_id    uuid NOT NULL,
  unit_id        uuid NOT NULL,
  source_id      uuid NOT NULL REFERENCES data_sources (id),
  raw_record_id  uuid NOT NULL REFERENCES raw_records (id),
  field          text NOT NULL,
  -- NULL when the field had no value, for example no landlord on file.
  old_value      jsonb,
  new_value      jsonb,
  -- When the source's record was received.
  changed_at     timestamptz NOT NULL,
  recorded_at    timestamptz NOT NULL DEFAULT now(),
  actor          text NOT NULL,
  FOREIGN KEY (disaster_id, unit_id) REFERENCES units (disaster_id, id),
  CHECK (old_value IS DISTINCT FROM new_value)
);
CREATE INDEX unit_changes_unit_idx ON unit_changes (unit_id, id);

CREATE TRIGGER unit_changes_no_change BEFORE UPDATE OR DELETE ON unit_changes
  FOR EACH ROW EXECUTE FUNCTION refuse_change();
CREATE TRIGGER unit_changes_no_truncate BEFORE TRUNCATE ON unit_changes
  FOR EACH STATEMENT EXECUTE FUNCTION refuse_change();

ALTER TABLE unit_changes ENABLE ROW LEVEL SECURITY;
CREATE POLICY unit_changes_own_disaster ON unit_changes TO dlth_app
  USING (disaster_id = current_disaster_id()) WITH CHECK (disaster_id = current_disaster_id());
GRANT SELECT, INSERT ON unit_changes TO dlth_app;
