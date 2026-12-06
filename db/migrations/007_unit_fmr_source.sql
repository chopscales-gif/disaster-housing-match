-- Each unit records which Fair Market Rent area its rent limit was read from.
-- The area row carries the name, the fiscal year, the rates and, for loaded
-- areas, the load (fmr_areas.load_id), so the limit can be traced to the HUD
-- file it came from.
--
-- NULL for units registered before this, and for units not registered through
-- intake, whose limit was supplied by the caller.

ALTER TABLE fmr_areas ADD CONSTRAINT fmr_areas_disaster_id_id_key UNIQUE (disaster_id, id);

ALTER TABLE units
  ADD COLUMN fmr_area_id uuid,
  ADD CONSTRAINT units_fmr_area_fkey FOREIGN KEY (disaster_id, fmr_area_id) REFERENCES fmr_areas (disaster_id, id);
CREATE INDEX units_fmr_area_idx ON units (fmr_area_id) WHERE fmr_area_id IS NOT NULL;

-- A rent area that units point at must keep saying what it said. Rent areas
-- are now added and never changed or removed, by anyone. A correction is a new
-- load (or, for hand-entered areas, a later fiscal year).
CREATE TRIGGER fmr_areas_no_change BEFORE UPDATE OR DELETE ON fmr_areas
  FOR EACH ROW EXECUTE FUNCTION refuse_change();
CREATE TRIGGER fmr_areas_no_truncate BEFORE TRUNCATE ON fmr_areas
  FOR EACH STATEMENT EXECUTE FUNCTION refuse_change();
