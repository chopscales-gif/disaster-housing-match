-- Tightens rules the code already followed, so the database refuses what the
-- code should never send. Found in the code review of 2026-11-21. No row in
-- the development database broke any of them.

-- Every audit entry names who acted. The code required a name; the table did not.
ALTER TABLE audit_log ADD CONSTRAINT audit_log_actor_check CHECK (btrim(actor) <> '');

-- A change to a unit names the record that caused it, and that record must
-- belong to the same disaster as the unit.
ALTER TABLE unit_changes
  ADD CONSTRAINT unit_changes_disaster_id_raw_record_id_fkey
    FOREIGN KEY (disaster_id, raw_record_id) REFERENCES raw_records (disaster_id, id),
  DROP CONSTRAINT unit_changes_raw_record_id_fkey;

-- A landlord's answer that names a request must be about the unit the request
-- asked about.
ALTER TABLE vacancy_requests
  ADD CONSTRAINT vacancy_requests_disaster_id_unit_id_id_key UNIQUE (disaster_id, unit_id, id);
ALTER TABLE vacancy_confirmations
  ADD CONSTRAINT vacancy_confirmations_request_same_unit_fkey
    FOREIGN KEY (disaster_id, unit_id, request_id) REFERENCES vacancy_requests (disaster_id, unit_id, id);
