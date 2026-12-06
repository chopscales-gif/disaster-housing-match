-- Review: a person looks at the records intake could not take and at units
-- whose program fit no rule could settle, and what they decide is kept.

-- The order records arrived in, and the source's own identifier for each, so a
-- reviewer can see whether the source has sent the same record again since.
-- source_ref is NULL when the record could not be read, and for every record
-- stored before this migration.
ALTER TABLE raw_records
  ADD COLUMN arrival_no  bigint GENERATED ALWAYS AS IDENTITY,
  ADD COLUMN source_ref  text,
  ADD CONSTRAINT raw_records_arrival_no_key UNIQUE (arrival_no),
  ADD CONSTRAINT raw_records_disaster_id_id_key UNIQUE (disaster_id, id);
CREATE INDEX raw_records_source_ref_idx ON raw_records (source_id, source_ref, arrival_no) WHERE source_ref IS NOT NULL;
CREATE INDEX raw_records_rejected_idx ON raw_records (disaster_id, arrival_no) WHERE outcome = 'rejected';

-- True once a person has set the unit's program fit. A later record from the
-- source then no longer changes it.
ALTER TABLE units ADD COLUMN program_fit_reviewed boolean NOT NULL DEFAULT false;
CREATE INDEX units_undetermined_idx ON units (disaster_id, created_at) WHERE program_fit = 'undetermined';

-- What a reviewer decided, one row per decision. Append-only.
--   closed       a rejected record needs nothing further (the note says why)
--   retried      a rejected record was put through intake again; the result is
--                the new raw record named here
--   program_fit  a unit's program fit was set by a person
CREATE TABLE review_decisions (
  id                    bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  disaster_id           uuid NOT NULL REFERENCES disasters (id),
  decision              text NOT NULL CHECK (decision IN ('closed', 'retried', 'program_fit')),
  raw_record_id         uuid,
  result_raw_record_id  uuid,
  unit_id               uuid,
  program_fit_from      text CHECK (program_fit_from IN ('direct_lease', 'rental_assistance_referral', 'undetermined')),
  program_fit_to        text CHECK (program_fit_to IN ('direct_lease', 'rental_assistance_referral')),
  -- The reviewer's reason. Required except for a retry, where intake's own
  -- account of the new record is the reason.
  note                  text CHECK (note IS NULL OR (btrim(note) <> '' AND length(note) <= 2000)),
  actor                 text NOT NULL CHECK (btrim(actor) <> ''),
  decided_at            timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (disaster_id, raw_record_id) REFERENCES raw_records (disaster_id, id),
  FOREIGN KEY (disaster_id, result_raw_record_id) REFERENCES raw_records (disaster_id, id),
  FOREIGN KEY (disaster_id, unit_id) REFERENCES units (disaster_id, id),
  CHECK (
    (decision = 'closed'
       AND raw_record_id IS NOT NULL AND result_raw_record_id IS NULL AND unit_id IS NULL
       AND program_fit_from IS NULL AND program_fit_to IS NULL AND note IS NOT NULL)
    OR
    (decision = 'retried'
       AND raw_record_id IS NOT NULL AND result_raw_record_id IS NOT NULL AND result_raw_record_id <> raw_record_id
       AND unit_id IS NULL AND program_fit_from IS NULL AND program_fit_to IS NULL)
    OR
    (decision = 'program_fit'
       AND raw_record_id IS NULL AND result_raw_record_id IS NULL AND unit_id IS NOT NULL
       AND program_fit_from IS NOT NULL AND program_fit_to IS NOT NULL AND program_fit_from <> program_fit_to
       AND note IS NOT NULL)
  )
);
-- A rejected record is decided once.
CREATE UNIQUE INDEX review_decisions_once_per_record ON review_decisions (raw_record_id) WHERE raw_record_id IS NOT NULL;
CREATE INDEX review_decisions_unit_idx ON review_decisions (unit_id, id) WHERE unit_id IS NOT NULL;
CREATE INDEX review_decisions_recent_idx ON review_decisions (disaster_id, id);

CREATE TRIGGER review_decisions_no_change BEFORE UPDATE OR DELETE ON review_decisions
  FOR EACH ROW EXECUTE FUNCTION refuse_change();
CREATE TRIGGER review_decisions_no_truncate BEFORE TRUNCATE ON review_decisions
  FOR EACH STATEMENT EXECUTE FUNCTION refuse_change();

ALTER TABLE review_decisions ENABLE ROW LEVEL SECURITY;
CREATE POLICY review_decisions_own_disaster ON review_decisions TO dlth_app
  USING (disaster_id = current_disaster_id()) WITH CHECK (disaster_id = current_disaster_id());
GRANT SELECT, INSERT ON review_decisions TO dlth_app;
