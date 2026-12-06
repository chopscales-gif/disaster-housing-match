-- A reviewer may put a withdrawn unit back on offer, on the strength of a
-- rejected record that offers it again.

-- A fifth decision:
--   relisted  a withdrawn unit was made available again and the rejected record
--             that offered it was put through intake; the result is the new raw
--             record named here, and the unit is the one named here
-- The reviewer's reason says what shows the unit is on offer again.
ALTER TABLE review_decisions
  DROP CONSTRAINT review_decisions_decision_check,
  DROP CONSTRAINT review_decisions_shape_check,
  ADD CONSTRAINT review_decisions_decision_check
    CHECK (decision IN ('closed', 'retried', 'program_fit', 'placed', 'relisted')),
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
    (decision = 'relisted'
       AND raw_record_id IS NOT NULL AND result_raw_record_id IS NOT NULL AND result_raw_record_id <> raw_record_id
       AND unit_id IS NOT NULL AND program_fit_from IS NULL AND program_fit_to IS NULL AND note IS NOT NULL
       AND placed_lat IS NULL AND placed_lon IS NULL AND placed_evidence IS NULL)
  );
