-- A reviewer vouching for an owner's account before its units go live
-- (src/owner/README.md, docs/ASSUMPTIONS.md "Owner screen").
--
-- Anyone who signs in can offer a unit. Nothing checks that they may let it,
-- and no national source of ownership records exists to check against. What
-- can be done is to have a person look at a new account's first unit before
-- any of its units is registered. That slows the surge, so it is a switch per
-- source, off unless turned on:
--
--   data_sources.new_accounts_wait  a new listing from an owner-entry account
--                                   no reviewer has vouched for is rejected for
--                                   review, not registered
--
-- A reviewer who is satisfied vouches for the account, with the reason. The
-- vouch is for good: the account's later units go through as usual. Records
-- already waiting are run again one at a time, by the decision or by "run again".

ALTER TABLE data_sources
  ADD COLUMN new_accounts_wait boolean NOT NULL DEFAULT false;

CREATE TABLE entry_account_vouches (
  id                bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  disaster_id       uuid NOT NULL,
  entry_account_id  uuid NOT NULL,
  -- The waiting record the reviewer looked at.
  raw_record_id     uuid NOT NULL,
  note              text NOT NULL CHECK (btrim(note) <> '' AND length(note) <= 2000),
  actor             text NOT NULL CHECK (btrim(actor) <> ''),
  at                timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (disaster_id, entry_account_id) REFERENCES entry_accounts (disaster_id, id),
  FOREIGN KEY (disaster_id, raw_record_id) REFERENCES raw_records (disaster_id, id),
  UNIQUE (disaster_id, entry_account_id)
);
CREATE TRIGGER entry_account_vouches_no_change BEFORE UPDATE OR DELETE ON entry_account_vouches
  FOR EACH ROW EXECUTE FUNCTION refuse_change();
CREATE TRIGGER entry_account_vouches_no_truncate BEFORE TRUNCATE ON entry_account_vouches
  FOR EACH STATEMENT EXECUTE FUNCTION refuse_change();
ALTER TABLE entry_account_vouches ENABLE ROW LEVEL SECURITY;
CREATE POLICY entry_account_vouches_own_disaster ON entry_account_vouches TO dlth_app
  USING (disaster_id = current_disaster_id()) WITH CHECK (disaster_id = current_disaster_id());
GRANT SELECT, INSERT ON entry_account_vouches TO dlth_app;

-- One more decision:
--   vouched  a reviewer vouched for the account that sent a waiting record,
--            and the record was run again. Shaped as applied_late is.
ALTER TABLE review_decisions
  DROP CONSTRAINT review_decisions_decision_check,
  DROP CONSTRAINT review_decisions_shape_check,
  ADD CONSTRAINT review_decisions_decision_check
    CHECK (decision IN ('closed', 'retried', 'program_fit', 'placed', 'relisted', 'same_unit', 'different_unit', 'restored', 'separated', 'applied_late', 'vouched')),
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
