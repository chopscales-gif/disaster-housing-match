-- Four gaps left by earlier work, closed
-- (docs/ASSUMPTIONS.md, src/intake/README.md, src/review/README.md).
--
--   1. A vacancy confirmation that arrived through a record later taken off a
--      unit stayed on the unit: nothing said which record carried it. A
--      confirmation now names its record, and separating a record sets aside
--      the confirmations and requests that belonged to it.
--   2. "Can be moved into today" was decided on the UTC calendar, which is
--      tomorrow's date in the evening anywhere in the United States. A
--      disaster now says which time zone its days are counted in.
--   3. A stated minimum lease was weighed against a number of months, not
--      against the end of assistance, because the declaration date was not
--      kept. A disaster now says the day it was declared.
--   4. A record its source changed earlier than one already received was set
--      aside without anyone seeing it. One that says something not received
--      before now goes to a reviewer, who may apply it or close it.

-- 1. Which record carried a confirmation -------------------------------------

-- The record a confirmation arrived in. Null for an answer to a request, and
-- for every confirmation stored before this migration. The record is stored
-- at the end of the transaction that reads it, so the check waits until then.
ALTER TABLE vacancy_confirmations
  ADD COLUMN raw_record_id uuid,
  ADD CONSTRAINT vacancy_confirmations_raw_record_fkey
    FOREIGN KEY (disaster_id, raw_record_id) REFERENCES raw_records (disaster_id, id) DEFERRABLE INITIALLY DEFERRED,
  -- A confirmation came in a record or answered a request, never both.
  ADD CONSTRAINT vacancy_confirmations_one_carrier CHECK (raw_record_id IS NULL OR request_id IS NULL),
  ADD CONSTRAINT vacancy_confirmations_disaster_id_unit_id_id_key UNIQUE (disaster_id, unit_id, id);
CREATE INDEX vacancy_confirmations_unit ON vacancy_confirmations (disaster_id, unit_id, confirmed_at);

ALTER TABLE unit_source_separations
  ADD CONSTRAINT unit_source_separations_disaster_id_unit_id_id_key UNIQUE (disaster_id, unit_id, id);

-- A confirmation, or a request for one, that no longer counts for its unit
-- because the record it belonged to was taken off the unit. Append-only. The
-- confirmation and the request stay exactly as they were written; this row is
-- what says they are not this unit's. Each row names the separation that set
-- it aside, and all three are about the same unit.
CREATE TABLE vacancy_set_asides (
  id               bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  disaster_id      uuid NOT NULL REFERENCES disasters (id),
  unit_id          uuid NOT NULL,
  separation_id    bigint NOT NULL,
  confirmation_id  bigint,
  request_id       bigint,
  at               timestamptz NOT NULL DEFAULT now(),
  CHECK ((confirmation_id IS NULL) <> (request_id IS NULL)),
  FOREIGN KEY (disaster_id, unit_id, separation_id) REFERENCES unit_source_separations (disaster_id, unit_id, id),
  FOREIGN KEY (disaster_id, unit_id, confirmation_id) REFERENCES vacancy_confirmations (disaster_id, unit_id, id),
  FOREIGN KEY (disaster_id, unit_id, request_id) REFERENCES vacancy_requests (disaster_id, unit_id, id)
);
-- Set aside once.
CREATE UNIQUE INDEX vacancy_set_asides_confirmation ON vacancy_set_asides (confirmation_id) WHERE confirmation_id IS NOT NULL;
CREATE UNIQUE INDEX vacancy_set_asides_request ON vacancy_set_asides (request_id) WHERE request_id IS NOT NULL;
CREATE INDEX vacancy_set_asides_unit ON vacancy_set_asides (disaster_id, unit_id);

-- Nothing is set aside except by the transaction that recorded the separation
-- it names, so a set-aside cannot be added to a separation after the fact.
CREATE FUNCTION vacancy_set_asides_guard() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM unit_source_separations p
                  WHERE p.id = NEW.separation_id AND p.xact = pg_current_xact_id()) THEN
    RAISE EXCEPTION 'a confirmation or request is set aside only together with the separation it names' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER vacancy_set_asides_guard BEFORE INSERT ON vacancy_set_asides
  FOR EACH ROW EXECUTE FUNCTION vacancy_set_asides_guard();
CREATE TRIGGER vacancy_set_asides_no_change BEFORE UPDATE OR DELETE ON vacancy_set_asides
  FOR EACH ROW EXECUTE FUNCTION refuse_change();
CREATE TRIGGER vacancy_set_asides_no_truncate BEFORE TRUNCATE ON vacancy_set_asides
  FOR EACH STATEMENT EXECUTE FUNCTION refuse_change();

ALTER TABLE vacancy_set_asides ENABLE ROW LEVEL SECURITY;
CREATE POLICY vacancy_set_asides_own_disaster ON vacancy_set_asides TO dlth_app
  USING (disaster_id = current_disaster_id()) WITH CHECK (disaster_id = current_disaster_id());
GRANT SELECT, INSERT ON vacancy_set_asides TO dlth_app;

-- 2 and 3. A disaster's calendar ----------------------------------------------

-- time_zone   the IANA name of the zone the disaster's days are counted in,
--             for example America/Denver. One zone for the whole disaster.
-- declared_on the day the disaster was declared. Assistance is counted from it.
-- Both are null for a disaster created before this migration, until someone
-- sets them (scripts/db/set-disaster-calendar.ts). Every disaster created or
-- changed from now on has both (NOT VALID leaves the older rows as they are).
ALTER TABLE disasters
  ADD COLUMN time_zone text,
  ADD COLUMN declared_on date,
  ADD CONSTRAINT disasters_calendar_known CHECK (time_zone IS NOT NULL AND declared_on IS NOT NULL) NOT VALID;

-- A zone is a region and a place the database knows. Abbreviations and fixed
-- offsets (the Etc names among them) are refused: they do not follow daylight
-- saving time. So are the posix/ and right/ copies some systems carry.
CREATE FUNCTION disasters_check_time_zone() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.time_zone IS NOT NULL
     AND (NEW.time_zone NOT LIKE '%/%' OR NEW.time_zone ~* '^(Etc|posix|right)/' OR NOT EXISTS (SELECT 1 FROM pg_timezone_names z WHERE z.name = NEW.time_zone)) THEN
    RAISE EXCEPTION 'time zone "%" is not a region and place this database knows (for example America/Denver)', NEW.time_zone USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER disasters_check_time_zone BEFORE INSERT OR UPDATE OF time_zone ON disasters
  FOR EACH ROW EXECUTE FUNCTION disasters_check_time_zone();

-- 4. A record older than one already received --------------------------------

-- True for a record whose source changed it earlier than the record it had to
-- follow, as intake found when the record arrived, and for a record sent
-- again unchanged after a reviewer applied an older one over it. Such a
-- record is not the source's latest word: it never counts as the newest
-- record under its identifier, and a record that arrives after it is not
-- measured against it.
ALTER TABLE raw_records
  ADD COLUMN out_of_order boolean NOT NULL DEFAULT false,
  ADD CONSTRAINT raw_records_out_of_order_check
    CHECK (NOT out_of_order OR (source_modified_at IS NOT NULL AND outcome IN ('ignored', 'rejected')));

-- Records stored since migration 023. Intake ignored exactly these: a record
-- with a time earlier than the latest time received before it.
UPDATE raw_records r
   SET out_of_order = true
 WHERE r.outcome = 'ignored' AND r.source_modified_at IS NOT NULL
   AND EXISTS (SELECT 1 FROM raw_records e
                WHERE e.disaster_id = r.disaster_id AND e.source_id = r.source_id AND e.source_ref = r.source_ref
                  AND e.arrival_no < r.arrival_no AND e.source_modified_at > r.source_modified_at);

-- One more decision:
--   applied_late  a record its source changed earlier than one already
--                 received was applied all the same, on a reviewer's word,
--                 with the reason. It names the record and the record intake
--                 wrote when it was applied.
ALTER TABLE review_decisions
  DROP CONSTRAINT review_decisions_decision_check,
  DROP CONSTRAINT review_decisions_shape_check,
  ADD CONSTRAINT review_decisions_decision_check
    CHECK (decision IN ('closed', 'retried', 'program_fit', 'placed', 'relisted', 'same_unit', 'different_unit', 'restored', 'separated', 'applied_late')),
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
    (decision IN ('different_unit', 'applied_late')
       AND raw_record_id IS NOT NULL AND result_raw_record_id IS NOT NULL AND result_raw_record_id <> raw_record_id
       AND unit_id IS NULL AND program_fit_from IS NULL AND program_fit_to IS NULL AND note IS NOT NULL
       AND placed_lat IS NULL AND placed_lon IS NULL AND placed_evidence IS NULL AND separation_id IS NULL)
    OR
    (decision = 'restored'
       AND raw_record_id IS NULL AND result_raw_record_id IS NULL AND unit_id IS NOT NULL
       AND program_fit_from IS NULL AND program_fit_to IS NULL AND note IS NOT NULL
       AND placed_lat IS NULL AND placed_lon IS NULL AND placed_evidence IS NULL AND separation_id IS NULL)
    OR
    (decision = 'separated'
       AND raw_record_id IS NULL AND unit_id IS NOT NULL AND separation_id IS NOT NULL
       AND program_fit_from IS NULL AND program_fit_to IS NULL AND note IS NOT NULL
       AND placed_lat IS NULL AND placed_lon IS NULL AND placed_evidence IS NULL)
  );
