-- Owner sign-in: the sessions an owner's or manager's browser holds on the
-- owner screen (src/owner).
--
-- An owner is an entry account (migration 019): the identity provider that
-- vouched for them and its identifier for them, and nothing else. Unlike
-- staff, an owner needs no grant: anyone the provider vouches for may enter
-- units, and intake's account rule decides what each may change. So a
-- session here names an entry account, and starting one needs only that the
-- account exists in this disaster.
--
-- As for staff, the browser holds a random token and only its SHA-256 is
-- kept, a session is never deleted, and once ended it never changes.
--   signed_out  the person signed out
--   idle        nothing was asked of the screen for longer than the policy allows
--   expired     the sign-in itself is older than the policy allows
--   replaced    the same browser signed in again

CREATE TABLE owner_sessions (
  id                bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  disaster_id       uuid NOT NULL REFERENCES disasters (id),
  entry_account_id  uuid NOT NULL,
  token_sha256      bytea NOT NULL UNIQUE CHECK (octet_length(token_sha256) = 32),
  -- When the identity provider says the person proved who they are.
  authenticated_at  timestamptz NOT NULL,
  started_at        timestamptz NOT NULL,
  last_used_at      timestamptz NOT NULL,
  ended_at          timestamptz,
  end_reason        text CHECK (end_reason IN ('signed_out', 'idle', 'expired', 'replaced')),
  FOREIGN KEY (disaster_id, entry_account_id) REFERENCES entry_accounts (disaster_id, id),
  CHECK ((ended_at IS NULL) = (end_reason IS NULL)),
  CHECK (authenticated_at <= started_at),
  CHECK (last_used_at >= started_at),
  CHECK (ended_at IS NULL OR ended_at >= last_used_at)
);
CREATE INDEX owner_sessions_open_idx ON owner_sessions (disaster_id, entry_account_id) WHERE ended_at IS NULL;

CREATE FUNCTION owner_sessions_guard() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP <> 'UPDATE' THEN
    RAISE EXCEPTION 'owner_sessions: % is not allowed', TG_OP USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF OLD.ended_at IS NOT NULL THEN
    RAISE EXCEPTION 'owner_sessions: a session that has ended cannot be changed' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF (NEW.id, NEW.disaster_id, NEW.entry_account_id, NEW.token_sha256, NEW.authenticated_at, NEW.started_at)
     IS DISTINCT FROM (OLD.id, OLD.disaster_id, OLD.entry_account_id, OLD.token_sha256, OLD.authenticated_at, OLD.started_at) THEN
    RAISE EXCEPTION 'owner_sessions: only the time last used and the ending can be set' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NEW.last_used_at < OLD.last_used_at THEN
    RAISE EXCEPTION 'owner_sessions: the time last used cannot go backwards' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER owner_sessions_guard BEFORE UPDATE OR DELETE ON owner_sessions
  FOR EACH ROW EXECUTE FUNCTION owner_sessions_guard();
CREATE TRIGGER owner_sessions_no_truncate BEFORE TRUNCATE ON owner_sessions
  FOR EACH STATEMENT EXECUTE FUNCTION refuse_change();

ALTER TABLE owner_sessions ENABLE ROW LEVEL SECURITY;
CREATE POLICY owner_sessions_read ON owner_sessions FOR SELECT TO dlth_app
  USING (disaster_id = current_disaster_id());
CREATE POLICY owner_sessions_change ON owner_sessions FOR UPDATE TO dlth_app
  USING (disaster_id = current_disaster_id()) WITH CHECK (disaster_id = current_disaster_id());
CREATE POLICY owner_sessions_start ON owner_sessions FOR INSERT TO dlth_app
  WITH CHECK (disaster_id = current_disaster_id());

GRANT SELECT, INSERT ON owner_sessions TO dlth_app;
GRANT UPDATE (last_used_at, ended_at, end_reason) ON owner_sessions TO dlth_app;
