-- A person decides whether a record is a unit already held, and the answer
-- "different" is remembered (docs/design/sourcing-and-dedup.md, step 4).
--
-- Until now a record whose address matched a held unit but failed a check
-- stayed on the review queue with no way forward except to close it, and a
-- record that named a building without a unit number was never compared with
-- the numbered units held in that building. From here on:
--
--   - every link keeps the address its own source gave, as a comparison key,
--     so a unit can be found under any address one of its sources uses;
--   - a reviewer can say a rejected record is the same unit as one that is
--     held, or a different unit from every one it could be taken for;
--   - "different" is kept per source record and unit, and intake never offers
--     that unit for that record again.

-- 1. The address each source gave for the unit, as intake's comparison key
--    (src/intake/address.ts): street, unit designator and ZIP Code, in the
--    form STREET|UNIT|ZIP. Null only where the unit itself has no key.
ALTER TABLE unit_sources
  ADD COLUMN address_key  text,
  -- The key without the unit designator, in the form STREET|ZIP: the same for
  -- every unit at one street address.
  ADD COLUMN building_key text GENERATED ALWAYS AS (split_part(address_key, '|', 1) || '|' || split_part(address_key, '|', 3)) STORED;

-- Every link made so far was made because its record's key equalled the
-- unit's, so the unit's key is exactly the key each of its sources gave.
UPDATE unit_sources l
   SET address_key = u.address_key
  FROM units u
 WHERE u.disaster_id = l.disaster_id AND u.id = l.unit_id;

-- Rewriting the links queues the check that each still points at a raw record,
-- which otherwise waits for the transaction to end. Make it now: a table
-- cannot be indexed while it has checks waiting.
SET CONSTRAINTS unit_sources_stated_record_fkey IMMEDIATE;

CREATE INDEX unit_sources_address_key ON unit_sources (disaster_id, address_key);
CREATE INDEX unit_sources_building_key ON unit_sources (disaster_id, building_key);

-- 2. Pairs a reviewer has said are different units: this source record is not
--    that unit. Append-only. The decision is the one made on the rejected
--    record named here.
CREATE TABLE unit_distinctions (
  disaster_id    uuid NOT NULL REFERENCES disasters (id),
  unit_id        uuid NOT NULL,
  source_id      uuid NOT NULL REFERENCES data_sources (id),
  source_ref     text NOT NULL,
  raw_record_id  uuid NOT NULL,
  actor          text NOT NULL CHECK (btrim(actor) <> ''),
  decided_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (disaster_id, source_id, source_ref, unit_id),
  FOREIGN KEY (disaster_id, unit_id) REFERENCES units (disaster_id, id),
  FOREIGN KEY (disaster_id, raw_record_id) REFERENCES raw_records (disaster_id, id)
);
CREATE INDEX unit_distinctions_unit ON unit_distinctions (disaster_id, unit_id);
CREATE INDEX unit_distinctions_record ON unit_distinctions (disaster_id, raw_record_id);

CREATE TRIGGER unit_distinctions_no_change BEFORE UPDATE OR DELETE ON unit_distinctions
  FOR EACH ROW EXECUTE FUNCTION refuse_change();
CREATE TRIGGER unit_distinctions_no_truncate BEFORE TRUNCATE ON unit_distinctions
  FOR EACH STATEMENT EXECUTE FUNCTION refuse_change();

ALTER TABLE unit_distinctions ENABLE ROW LEVEL SECURITY;
CREATE POLICY unit_distinctions_own_disaster ON unit_distinctions TO dlth_app
  USING (disaster_id = current_disaster_id()) WITH CHECK (disaster_id = current_disaster_id());
GRANT SELECT, INSERT ON unit_distinctions TO dlth_app;

-- 3. Two more decisions:
--   same_unit       a rejected record was joined to the unit named here on a
--                   person's word, whatever the checks said; the result is the
--                   new raw record named here
--   different_unit  a rejected record was said to be none of the units it could
--                   be taken for (they are in unit_distinctions under this
--                   record) and was put through intake; the result is the new
--                   raw record named here
-- The reviewer's reason is required for both.
ALTER TABLE review_decisions
  DROP CONSTRAINT review_decisions_decision_check,
  DROP CONSTRAINT review_decisions_shape_check,
  ADD CONSTRAINT review_decisions_decision_check
    CHECK (decision IN ('closed', 'retried', 'program_fit', 'placed', 'relisted', 'same_unit', 'different_unit')),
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
    OR
    (decision IN ('relisted', 'same_unit')
       AND raw_record_id IS NOT NULL AND result_raw_record_id IS NOT NULL AND result_raw_record_id <> raw_record_id
       AND unit_id IS NOT NULL AND program_fit_from IS NULL AND program_fit_to IS NULL AND note IS NOT NULL
       AND placed_lat IS NULL AND placed_lon IS NULL AND placed_evidence IS NULL)
    OR
    (decision = 'different_unit'
       AND raw_record_id IS NOT NULL AND result_raw_record_id IS NOT NULL AND result_raw_record_id <> raw_record_id
       AND unit_id IS NULL AND program_fit_from IS NULL AND program_fit_to IS NULL AND note IS NOT NULL
       AND placed_lat IS NULL AND placed_lon IS NULL AND placed_evidence IS NULL)
  );
