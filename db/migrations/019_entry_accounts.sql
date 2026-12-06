-- Binding an owner's records to the account that entered them
-- (docs/design/sourcing-and-dedup.md, section 7 "Trust").
--
-- Until now a record sent under a known submission identifier was taken as
-- the word of whoever entered that unit. Anyone able to send a record to an
-- owner-entry source could change another owner's rent, say their unit is
-- vacant, or withdraw it. From here on:
--
--   - whatever stands in front of intake signs a person in and tells intake
--     who they are: the identity provider that vouched for them and its
--     identifier for the person. Intake keeps that as an entry account. It
--     keeps no name, email or other detail of the person;
--   - every raw record from an owner-entry source names the account that
--     sent it;
--   - a submission belongs to the account whose record first linked it to a
--     unit. A later record under the same identifier from any other account
--     changes nothing and waits for a person;
--   - an owner-entry record that would join a unit another account entered
--     is not joined until a reviewer says it is the same unit.
--
-- Intake does not check the sign-in itself. It records what it is told, and
-- nothing that signs an owner in is built yet.

CREATE TABLE entry_accounts (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  disaster_id  uuid NOT NULL REFERENCES disasters (id),
  -- The identity provider that vouched for the person, and its identifier for
  -- them. The same two values staff sign-in keeps (migration 014).
  issuer       text NOT NULL CHECK (btrim(issuer) <> '' AND length(issuer) <= 500),
  subject      text NOT NULL CHECK (btrim(subject) <> '' AND length(subject) <= 255),
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (disaster_id, id),
  UNIQUE (disaster_id, issuer, subject)
);

CREATE TRIGGER entry_accounts_no_change BEFORE UPDATE OR DELETE ON entry_accounts
  FOR EACH ROW EXECUTE FUNCTION refuse_change();
CREATE TRIGGER entry_accounts_no_truncate BEFORE TRUNCATE ON entry_accounts
  FOR EACH STATEMENT EXECUTE FUNCTION refuse_change();

ALTER TABLE entry_accounts ENABLE ROW LEVEL SECURITY;
CREATE POLICY entry_accounts_own_disaster ON entry_accounts TO dlth_app
  USING (disaster_id = current_disaster_id()) WITH CHECK (disaster_id = current_disaster_id());
GRANT SELECT, INSERT ON entry_accounts TO dlth_app;

-- The account a submission belongs to. Null for a link from any other kind of
-- source, and for an owner-entry link made before this migration: nothing
-- shows whose those are, so no record changes them (src/intake/pipeline.ts).
-- The application is not granted UPDATE on this column: a link's account is
-- set when the link is made and never moves.
ALTER TABLE unit_sources
  ADD COLUMN entry_account_id uuid,
  ADD FOREIGN KEY (disaster_id, entry_account_id) REFERENCES entry_accounts (disaster_id, id);

-- The account that sent a record. Null for a record from any other kind of
-- source, and for every record stored before this migration.
ALTER TABLE raw_records
  ADD COLUMN entry_account_id uuid,
  ADD FOREIGN KEY (disaster_id, entry_account_id) REFERENCES entry_accounts (disaster_id, id);
