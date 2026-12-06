-- Two units that are one dwelling, made one again (src/review/decisions.ts,
-- mergeUnits).
--
-- A reviewer who says a record is a different unit from the units it could
-- be (migration 016) is believed for good, and the record usually becomes a
-- unit of its own. When that was wrong, one dwelling is two units: offered
-- twice, with its sources split between them. Taking the decision back alone
-- would change nothing, because the record already has its own unit. What
-- fixes it is a merge: every record of the duplicate unit is taken off it and
-- joined to the other, through intake, as a reviewer's "same unit" would be,
-- and the duplicate is withdrawn.
--
--   unit_merges                    one row per merge: from which unit, into
--                                  which, by whom and why. Append-only.
--   unit_distinction_withdrawals   the "different unit" decisions the merge
--                                  took back, so the records can be joined to
--                                  the unit again.
--
-- And one more review decision, 'merged', shaped as 'restored' is: it names
-- the unit merged into; the merge row names the other.

CREATE TABLE unit_merges (
  id             bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  disaster_id    uuid NOT NULL,
  from_unit_id   uuid NOT NULL,
  into_unit_id   uuid NOT NULL,
  note           text NOT NULL CHECK (btrim(note) <> '' AND length(note) <= 2000),
  actor          text NOT NULL CHECK (btrim(actor) <> ''),
  at             timestamptz NOT NULL DEFAULT now(),
  -- The transaction that made the merge: only it may take the registering link off the unit merged away.
  xact           xid8 NOT NULL DEFAULT pg_current_xact_id(),
  FOREIGN KEY (disaster_id, from_unit_id) REFERENCES units (disaster_id, id),
  FOREIGN KEY (disaster_id, into_unit_id) REFERENCES units (disaster_id, id),
  UNIQUE (disaster_id, id),
  -- A unit is merged away once.
  UNIQUE (disaster_id, from_unit_id),
  CHECK (from_unit_id <> into_unit_id)
);
CREATE INDEX unit_merges_into ON unit_merges (disaster_id, into_unit_id);
CREATE TRIGGER unit_merges_no_change BEFORE UPDATE OR DELETE ON unit_merges
  FOR EACH ROW EXECUTE FUNCTION refuse_change();
CREATE TRIGGER unit_merges_no_truncate BEFORE TRUNCATE ON unit_merges
  FOR EACH STATEMENT EXECUTE FUNCTION refuse_change();
ALTER TABLE unit_merges ENABLE ROW LEVEL SECURITY;
CREATE POLICY unit_merges_own_disaster ON unit_merges TO dlth_app
  USING (disaster_id = current_disaster_id()) WITH CHECK (disaster_id = current_disaster_id());
GRANT SELECT, INSERT ON unit_merges TO dlth_app;

-- A unit merged away stops holding its claim on the record it was registered
-- from, so that record can register a unit again if a reviewer later
-- separates it from the unit it was merged into. It keeps everything else,
-- including which record that was (units.source_id, units.source_ref).
ALTER TABLE units ADD COLUMN merged_into uuid;
ALTER TABLE units ADD CONSTRAINT units_merged_into_fkey FOREIGN KEY (disaster_id, merged_into) REFERENCES units (disaster_id, id);
ALTER TABLE units DROP CONSTRAINT units_disaster_id_source_id_source_ref_key;
CREATE UNIQUE INDEX units_registered_from ON units (disaster_id, source_id, source_ref) WHERE merged_into IS NULL;

-- Set once, only by the transaction that recorded the merge, and only to the
-- unit that merge names.
CREATE FUNCTION units_guard_merged_into() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.merged_into IS NOT DISTINCT FROM OLD.merged_into THEN
    RETURN NEW;
  END IF;
  IF OLD.merged_into IS NOT NULL OR NOT EXISTS (
       SELECT 1 FROM unit_merges m
        WHERE m.disaster_id = NEW.disaster_id AND m.from_unit_id = NEW.id AND m.into_unit_id = NEW.merged_into
          AND m.xact = pg_current_xact_id()) THEN
    RAISE EXCEPTION 'units.merged_into is set once, by the merge that names it' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER units_guard_merged_into BEFORE UPDATE OF merged_into ON units
  FOR EACH ROW EXECUTE FUNCTION units_guard_merged_into();

-- The link a unit was registered from is never removed (migration 023),
-- except from a unit being merged away, by the transaction that recorded the
-- merge. Every other rule of the guard stands.
CREATE OR REPLACE FUNCTION unit_sources_guard_delete() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM units u
              WHERE u.disaster_id = OLD.disaster_id AND u.id = OLD.unit_id
                AND u.source_id = OLD.source_id AND u.source_ref = OLD.source_ref)
     AND NOT EXISTS (SELECT 1 FROM unit_merges m
                      WHERE m.disaster_id = OLD.disaster_id AND m.from_unit_id = OLD.unit_id
                        AND m.xact = pg_current_xact_id()) THEN
    RAISE EXCEPTION 'unit % was registered from this record; its link is never removed', OLD.unit_id USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM unit_source_separations p
                  WHERE p.disaster_id = OLD.disaster_id AND p.unit_id = OLD.unit_id
                    AND p.source_id = OLD.source_id AND p.source_ref = OLD.source_ref
                    AND p.xact = pg_current_xact_id() AND p.decided_at = now()) THEN
    RAISE EXCEPTION 'a link is removed only together with the record of its separation' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN OLD;
END
$$;

-- A "different unit" pair could be decided once, because the pair was the
-- table's key. Once a merge takes a pair back, a reviewer must be able to say
-- it again (the merge itself may prove wrong). So each decision gets its own
-- id, and a pair stands while it has a decision nobody has taken back.
ALTER TABLE unit_distinctions DROP CONSTRAINT unit_distinctions_pkey;
ALTER TABLE unit_distinctions ADD COLUMN id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY;
ALTER TABLE unit_distinctions ADD CONSTRAINT unit_distinctions_disaster_id_id_key UNIQUE (disaster_id, id);
CREATE INDEX unit_distinctions_pair ON unit_distinctions (disaster_id, source_id, source_ref, unit_id);

CREATE TABLE unit_distinction_withdrawals (
  distinction_id bigint PRIMARY KEY,
  disaster_id    uuid NOT NULL,
  merge_id       bigint NOT NULL,
  at             timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (disaster_id, distinction_id) REFERENCES unit_distinctions (disaster_id, id),
  FOREIGN KEY (disaster_id, merge_id) REFERENCES unit_merges (disaster_id, id)
);
CREATE TRIGGER unit_distinction_withdrawals_no_change BEFORE UPDATE OR DELETE ON unit_distinction_withdrawals
  FOR EACH ROW EXECUTE FUNCTION refuse_change();
CREATE TRIGGER unit_distinction_withdrawals_no_truncate BEFORE TRUNCATE ON unit_distinction_withdrawals
  FOR EACH STATEMENT EXECUTE FUNCTION refuse_change();
ALTER TABLE unit_distinction_withdrawals ENABLE ROW LEVEL SECURITY;
CREATE POLICY unit_distinction_withdrawals_own_disaster ON unit_distinction_withdrawals TO dlth_app
  USING (disaster_id = current_disaster_id()) WITH CHECK (disaster_id = current_disaster_id());
GRANT SELECT, INSERT ON unit_distinction_withdrawals TO dlth_app;

-- Still one standing decision per record and unit: a second is refused while
-- the first stands. Only after a merge takes it back can it be decided again.
CREATE FUNCTION unit_distinctions_one_standing() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM unit_distinctions d
              WHERE d.disaster_id = NEW.disaster_id AND d.source_id = NEW.source_id AND d.source_ref = NEW.source_ref AND d.unit_id = NEW.unit_id
                AND NOT EXISTS (SELECT 1 FROM unit_distinction_withdrawals w WHERE w.distinction_id = d.id)) THEN
    RAISE EXCEPTION 'unit_distinctions: this record is already said to be a different unit from that unit' USING ERRCODE = 'unique_violation';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER unit_distinctions_one_standing BEFORE INSERT ON unit_distinctions
  FOR EACH ROW EXECUTE FUNCTION unit_distinctions_one_standing();

ALTER TABLE review_decisions
  DROP CONSTRAINT review_decisions_decision_check,
  DROP CONSTRAINT review_decisions_shape_check,
  ADD CONSTRAINT review_decisions_decision_check
    CHECK (decision IN ('closed', 'retried', 'program_fit', 'placed', 'relisted', 'same_unit', 'different_unit', 'restored', 'separated', 'applied_late', 'vouched', 'merged')),
  ADD CONSTRAINT review_decisions_shape_check CHECK (
    (decision = 'closed'
       AND raw_record_id IS NOT NULL AND result_raw_record_id IS NULL AND unit_id IS NULL
       AND program_fit_from IS NULL AND program_fit_to IS NULL AND note IS NOT NULL
       AND placed_lat IS NULL AND placed_lon IS NULL AND placed_evidence IS NULL AND separation_id IS NULL)
    OR
    (decision = 'retried'
       AND raw_record_id IS NOT NULL AND result_raw_record_id IS NOT NULL AND result_raw_record_id <> raw_record_id
       AND unit_id IS NULL AND program_fit_from IS NULL AND program_fit_to IS NULL
       AND placed_lat IS NULL AND placed_lon IS NULL AND placed_evidence IS NULL AND separation_id IS NULL)
    OR
    (decision = 'program_fit'
       AND raw_record_id IS NULL AND result_raw_record_id IS NULL AND unit_id IS NOT NULL
       AND program_fit_from IS NOT NULL AND program_fit_to IS NOT NULL AND program_fit_from <> program_fit_to
       AND note IS NOT NULL
       AND placed_lat IS NULL AND placed_lon IS NULL AND placed_evidence IS NULL AND separation_id IS NULL)
    OR
    (decision = 'placed'
       AND raw_record_id IS NOT NULL AND result_raw_record_id IS NOT NULL AND result_raw_record_id <> raw_record_id
       AND unit_id IS NULL AND program_fit_from IS NULL AND program_fit_to IS NULL AND note IS NOT NULL
       AND placed_lat IS NOT NULL AND placed_lon IS NOT NULL AND placed_evidence IS NOT NULL AND separation_id IS NULL)
    OR
    (decision IN ('relisted', 'same_unit')
       AND raw_record_id IS NOT NULL AND result_raw_record_id IS NOT NULL AND result_raw_record_id <> raw_record_id
       AND unit_id IS NOT NULL AND program_fit_from IS NULL AND program_fit_to IS NULL AND note IS NOT NULL
       AND placed_lat IS NULL AND placed_lon IS NULL AND placed_evidence IS NULL AND separation_id IS NULL)
    OR
    (decision IN ('different_unit', 'applied_late', 'vouched')
       AND raw_record_id IS NOT NULL AND result_raw_record_id IS NOT NULL AND result_raw_record_id <> raw_record_id
       AND unit_id IS NULL AND program_fit_from IS NULL AND program_fit_to IS NULL AND note IS NOT NULL
       AND placed_lat IS NULL AND placed_lon IS NULL AND placed_evidence IS NULL AND separation_id IS NULL)
    OR
    (decision IN ('restored', 'merged')
       AND raw_record_id IS NULL AND result_raw_record_id IS NULL AND unit_id IS NOT NULL
       AND program_fit_from IS NULL AND program_fit_to IS NULL AND note IS NOT NULL
       AND placed_lat IS NULL AND placed_lon IS NULL AND placed_evidence IS NULL AND separation_id IS NULL)
    OR
    (decision = 'separated'
       AND raw_record_id IS NULL AND unit_id IS NOT NULL AND separation_id IS NOT NULL
       AND program_fit_from IS NULL AND program_fit_to IS NULL AND note IS NOT NULL
       AND placed_lat IS NULL AND placed_lon IS NULL AND placed_evidence IS NULL)
  );
