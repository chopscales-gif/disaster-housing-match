-- Loading HUD's published Fair Market Rents.
--
-- Each run of the loader is recorded, with the HUD file it read (name and
-- checksum), the boundary data the areas were drawn from, and every area or
-- county it could not load and why. An area row points at the load that made
-- it, so any rent decision can be traced to a published file.
--
-- HUD revises some areas' rents during a fiscal year. A later load for the
-- same disaster and fiscal year replaces the earlier one for lookups. Nothing
-- is deleted: the earlier load and its areas stay as the record of what was in
-- force before.

CREATE TABLE fmr_loads (
  id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  disaster_id     uuid NOT NULL REFERENCES disasters (id),
  fiscal_year     integer NOT NULL CHECK (fiscal_year BETWEEN 2000 AND 2100),
  -- The HUD file the rents were read from.
  source_file     text NOT NULL,
  source_sha256   text NOT NULL CHECK (source_sha256 ~ '^[0-9a-f]{64}$'),
  source_url      text NOT NULL,
  -- The data the area outlines were built from, for example "Census TIGER/Line 2025 counties".
  boundary_data   text NOT NULL,
  -- What was inside the disaster's commute perimeter but not loaded:
  -- [{"what": "...", "reason": "..."}].
  not_loaded      jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(not_loaded) = 'array'),
  loaded_by       text NOT NULL CHECK (loaded_by <> ''),
  loaded_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (disaster_id, id)
);
CREATE INDEX fmr_loads_disaster_year_idx ON fmr_loads (disaster_id, fiscal_year, id);

CREATE TRIGGER fmr_loads_no_change BEFORE UPDATE OR DELETE ON fmr_loads
  FOR EACH ROW EXECUTE FUNCTION refuse_change();
CREATE TRIGGER fmr_loads_no_truncate BEFORE TRUNCATE ON fmr_loads
  FOR EACH STATEMENT EXECUTE FUNCTION refuse_change();

ALTER TABLE fmr_loads ENABLE ROW LEVEL SECURITY;
CREATE POLICY fmr_loads_own_disaster ON fmr_loads TO dlth_app
  USING (disaster_id = current_disaster_id()) WITH CHECK (disaster_id = current_disaster_id());
GRANT SELECT ON fmr_loads TO dlth_app;

-- Areas made by the loader carry the load, HUD's own area code, and the
-- counties (state and county FIPS, five digits) the outline was built from.
-- Areas entered by hand have none of the three.
ALTER TABLE fmr_areas
  ADD COLUMN load_id        bigint,
  ADD COLUMN hud_area_code  text,
  ADD COLUMN county_fips    text[],
  ADD FOREIGN KEY (disaster_id, load_id) REFERENCES fmr_loads (disaster_id, id),
  ADD CHECK ((load_id IS NULL) = (hud_area_code IS NULL) AND (load_id IS NULL) = (county_fips IS NULL)),
  ADD CHECK (county_fips IS NULL OR cardinality(county_fips) > 0);

-- The same area can now appear once per load. By hand it is still once only.
ALTER TABLE fmr_areas DROP CONSTRAINT fmr_areas_disaster_id_name_fiscal_year_key;
ALTER TABLE fmr_areas
  ADD CONSTRAINT fmr_areas_once_per_load UNIQUE NULLS NOT DISTINCT (disaster_id, name, fiscal_year, load_id);
