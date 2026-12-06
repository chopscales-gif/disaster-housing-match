-- Any source saying a unit is gone pauses it, and a listing that drops out of
-- a source's complete run counts as that source saying so
-- (docs/design/sourcing-and-dedup.md, step 5 "Availability" and step 6).
--
-- Until now only the source a unit was registered from could take it off
-- offer, and that withdrew it outright. A source joined later saying "gone"
-- changed nothing about whether the unit was offered to a household. And a
-- feed that simply stopped sending a listing was never noticed. From here on:
--
--   - a unit has a fifth status, paused: a source has said it is gone and
--     nobody entitled to has answered. A paused unit is not matched. Only the
--     owner's or manager's confirmation dated after the source's word, or a
--     reviewer, puts it back;
--   - the unit keeps the time of the latest "gone" nobody has answered, so a
--     unit that was held or leased when the source spoke is paused when it
--     would otherwise come back on offer;
--   - a reviewer's decision to put a paused unit back is a decision like any
--     other, with a reason;
--   - each reconciliation run of a source is recorded, whether or not it was
--     applied.

-- 1. The status, and the time of the latest "gone" that nobody has answered.
ALTER TABLE units
  DROP CONSTRAINT units_status_check,
  ADD CONSTRAINT units_status_check CHECK (status IN ('available', 'paused', 'held', 'leased', 'withdrawn')),
  -- When a source last said the unit is gone, by the time its record was
  -- received, if no owner or manager confirmation dated later and no reviewer
  -- has answered it. Null when there is nothing unanswered.
  ADD COLUMN unanswered_gone_at timestamptz,
  -- An available unit has nothing unanswered, and a paused unit always says
  -- what it is paused for. A held, leased or withdrawn unit may carry either.
  ADD CONSTRAINT units_unanswered_gone_check CHECK (
    (status <> 'available' OR unanswered_gone_at IS NULL)
    AND (status <> 'paused' OR unanswered_gone_at IS NOT NULL));

-- Units as they stand today. A unit on offer, held or leased with a source
-- that has said it is gone, and no landlord confirmation dated after that, is
-- in exactly the state the new rule describes: the marker is set, and a unit
-- that was available is paused. A withdrawn unit is left alone: relisting is
-- its way back and clears the question.
CREATE TEMPORARY TABLE said_gone_017 ON COMMIT DROP AS
SELECT u.disaster_id, u.id AS unit_id, u.status, g.gone_at
  FROM units u
  JOIN LATERAL (
         SELECT max(l.last_said_gone_at) AS gone_at
           FROM unit_sources l
          WHERE l.disaster_id = u.disaster_id AND l.unit_id = u.id AND NOT l.offered) g ON g.gone_at IS NOT NULL
 WHERE u.status IN ('available', 'held', 'leased')
   AND NOT EXISTS (
         SELECT 1 FROM vacancy_confirmations c
          WHERE c.disaster_id = u.disaster_id AND c.unit_id = u.id AND c.still_vacant AND c.confirmed_at > g.gone_at);

UPDATE units u
   SET unanswered_gone_at = g.gone_at,
       status = CASE WHEN u.status = 'available' THEN 'paused' ELSE u.status END,
       updated_at = now()
  FROM said_gone_017 g
 WHERE u.disaster_id = g.disaster_id AND u.id = g.unit_id;

INSERT INTO unit_status_events (disaster_id, unit_id, from_status, to_status, reason, actor)
SELECT disaster_id, unit_id, 'available', 'paused',
       'a source had said the unit is gone and no landlord confirmation is dated after it (rule introduced by migration 017)',
       'migration 017'
  FROM said_gone_017
 WHERE status = 'available'
 ORDER BY unit_id;

INSERT INTO audit_log (disaster_id, actor, action, entity, entity_id, detail)
SELECT disaster_id, 'migration 017', 'unit.status_changed', 'unit', unit_id::text,
       jsonb_build_object('from', 'available', 'to', 'paused', 'reason', 'a source had said the unit is gone', 'saidGoneAt', gone_at)
  FROM said_gone_017
 WHERE status = 'available'
 ORDER BY unit_id;

CREATE INDEX units_paused ON units (disaster_id, unanswered_gone_at) WHERE status = 'paused';

-- 2. One more outcome for a raw record:
--   paused  a source said the unit is gone and the unit was taken off offer
--           until its owner or manager confirms, or a reviewer restores it
ALTER TABLE raw_records
  DROP CONSTRAINT raw_records_outcome_check,
  DROP CONSTRAINT raw_records_unit_check,
  ADD CONSTRAINT raw_records_outcome_check
    CHECK (outcome IN ('accepted', 'duplicate', 'updated', 'removed', 'paused', 'ignored', 'rejected')),
  ADD CONSTRAINT raw_records_unit_check
    CHECK (outcome NOT IN ('accepted', 'duplicate', 'updated', 'removed', 'paused') OR unit_id IS NOT NULL);

-- 3. One more decision:
--   restored  a paused unit was put back on offer on a person's word, with
--             the reason. No record is involved.
ALTER TABLE review_decisions
  DROP CONSTRAINT review_decisions_decision_check,
  DROP CONSTRAINT review_decisions_shape_check,
  ADD CONSTRAINT review_decisions_decision_check
    CHECK (decision IN ('closed', 'retried', 'program_fit', 'placed', 'relisted', 'same_unit', 'different_unit', 'restored')),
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
    OR
    (decision = 'restored'
       AND raw_record_id IS NULL AND result_raw_record_id IS NULL AND unit_id IS NOT NULL
       AND program_fit_from IS NULL AND program_fit_to IS NULL AND note IS NOT NULL
       AND placed_lat IS NULL AND placed_lon IS NULL AND placed_evidence IS NULL)
  );

-- 4. Reconciliation runs. A run is a source's full set of identifiers at one
--    moment, compared with the listings we hold from it. Every run is kept,
--    whatever came of it:
--   applied     each listing missing from the set was treated as the source
--               saying "gone"
--   incomplete  the source did not deliver its full set, so nothing was done
--   refused     so many listings were missing that the set itself is in
--               doubt, so nothing was done and a person must look
-- The identifiers themselves are not kept, only how many there were and a
-- checksum of them in sorted order, one per line.
CREATE TABLE source_runs (
  id                  bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  disaster_id         uuid NOT NULL REFERENCES disasters (id),
  source_id           uuid NOT NULL REFERENCES data_sources (id),
  started_at          timestamptz NOT NULL,
  finished_at         timestamptz NOT NULL,
  complete            boolean NOT NULL,
  identifier_count    integer NOT NULL CHECK (identifier_count >= 0),
  identifiers_sha256  text NOT NULL CHECK (identifiers_sha256 ~ '^[0-9a-f]{64}$'),
  -- Listings from this source on offer when the run was compared.
  offered_before      integer NOT NULL CHECK (offered_before >= 0),
  -- Of those, how many the run did not carry.
  missing             integer NOT NULL CHECK (missing >= 0 AND missing <= offered_before),
  result              text NOT NULL CHECK (result IN ('applied', 'incomplete', 'refused')),
  detail              text NOT NULL CHECK (btrim(detail) <> ''),
  actor               text NOT NULL CHECK (btrim(actor) <> ''),
  recorded_at         timestamptz NOT NULL DEFAULT now(),
  CHECK (finished_at >= started_at),
  CHECK (result <> 'applied' OR complete),
  CHECK ((result = 'incomplete') = (NOT complete))
);
CREATE INDEX source_runs_source ON source_runs (disaster_id, source_id, started_at);

CREATE TRIGGER source_runs_no_change BEFORE UPDATE OR DELETE ON source_runs
  FOR EACH ROW EXECUTE FUNCTION refuse_change();
CREATE TRIGGER source_runs_no_truncate BEFORE TRUNCATE ON source_runs
  FOR EACH STATEMENT EXECUTE FUNCTION refuse_change();

ALTER TABLE source_runs ENABLE ROW LEVEL SECURITY;
CREATE POLICY source_runs_own_disaster ON source_runs TO dlth_app
  USING (disaster_id = current_disaster_id()) WITH CHECK (disaster_id = current_disaster_id());
GRANT SELECT, INSERT ON source_runs TO dlth_app;
