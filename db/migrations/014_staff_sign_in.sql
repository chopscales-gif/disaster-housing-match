-- Staff sign-in: who a signed-in person is, which disasters they may work on,
-- and the sessions their browsers hold.
--
-- No password is stored here or anywhere else in this system. A person proves
-- who they are to an identity provider, which tells us only an issuer and a
-- subject. An account is that pair plus the name an administrator vouched for.
--
-- The application role can read accounts and grants and cannot change them.
-- Access is given and taken away by an administrator on the owner's login
-- (scripts/auth), so a screen that was taken over could not grant itself more.

-- A person who may be given access. Not tied to one disaster.
CREATE TABLE staff_accounts (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- The identity provider that vouches for this person, and its own name for them.
  issuer        text NOT NULL CHECK (btrim(issuer) <> '' AND length(issuer) <= 500),
  subject       text NOT NULL CHECK (btrim(subject) <> '' AND length(subject) <= 255),
  -- The name decisions are recorded under. Set by an administrator, never
  -- taken from what the person or the identity provider says at sign-in.
  display_name  text NOT NULL CHECK (btrim(display_name) <> '' AND length(display_name) <= 200),
  -- The name the administrator gave for themselves, and the database login
  -- they were on. The first is their word; the second is not.
  created_by    text NOT NULL CHECK (btrim(created_by) <> ''),
  created_login text NOT NULL DEFAULT session_user,
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (issuer, subject)
);

-- An account is never deleted and never comes to mean a different person.
-- Only the name on record can be corrected.
CREATE FUNCTION staff_accounts_guard() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.created_login := session_user;
    RETURN NEW;
  END IF;
  IF TG_OP <> 'UPDATE' THEN
    RAISE EXCEPTION 'staff_accounts: % is not allowed', TG_OP USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF (NEW.id, NEW.issuer, NEW.subject, NEW.created_by, NEW.created_login, NEW.created_at)
     IS DISTINCT FROM (OLD.id, OLD.issuer, OLD.subject, OLD.created_by, OLD.created_login, OLD.created_at) THEN
    RAISE EXCEPTION 'staff_accounts: only the name on record can be changed' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER staff_accounts_guard BEFORE INSERT OR UPDATE OR DELETE ON staff_accounts
  FOR EACH ROW EXECUTE FUNCTION staff_accounts_guard();
CREATE TRIGGER staff_accounts_no_truncate BEFORE TRUNCATE ON staff_accounts
  FOR EACH STATEMENT EXECUTE FUNCTION refuse_change();

-- An account's access to one disaster. Taking access away keeps the row.
--   reviewer  may use the review screen and record decisions on it
CREATE TABLE staff_grants (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  disaster_id  uuid NOT NULL REFERENCES disasters (id),
  account_id   uuid NOT NULL REFERENCES staff_accounts (id),
  role         text NOT NULL CHECK (role IN ('reviewer')),
  -- As on accounts: the name the administrator gave, and the login they were on.
  granted_by    text NOT NULL CHECK (btrim(granted_by) <> ''),
  granted_login text NOT NULL DEFAULT session_user,
  granted_at    timestamptz NOT NULL DEFAULT now(),
  revoked_by    text CHECK (revoked_by IS NULL OR btrim(revoked_by) <> ''),
  revoked_login text,
  revoked_at    timestamptz,
  CHECK ((revoked_by IS NULL) = (revoked_at IS NULL)),
  CHECK ((revoked_login IS NULL) = (revoked_at IS NULL)),
  CHECK (revoked_at IS NULL OR revoked_at >= granted_at)
);

-- A grant is never deleted. It can be taken away once and never put back:
-- giving access again is a new grant, with its own record of who gave it.
CREATE FUNCTION staff_grants_guard() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.revoked_at IS NOT NULL THEN
      RAISE EXCEPTION 'staff_grants: a grant cannot begin already taken away' USING ERRCODE = 'insufficient_privilege';
    END IF;
    NEW.granted_login := session_user;
    RETURN NEW;
  END IF;
  IF TG_OP <> 'UPDATE' THEN
    RAISE EXCEPTION 'staff_grants: % is not allowed', TG_OP USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF OLD.revoked_at IS NOT NULL THEN
    RAISE EXCEPTION 'staff_grants: a grant that was taken away cannot be changed' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF (NEW.id, NEW.disaster_id, NEW.account_id, NEW.role, NEW.granted_by, NEW.granted_login, NEW.granted_at)
     IS DISTINCT FROM (OLD.id, OLD.disaster_id, OLD.account_id, OLD.role, OLD.granted_by, OLD.granted_login, OLD.granted_at)
     OR NEW.revoked_at IS NULL THEN
    RAISE EXCEPTION 'staff_grants: the only change allowed is taking the grant away' USING ERRCODE = 'insufficient_privilege';
  END IF;
  NEW.revoked_login := session_user;
  RETURN NEW;
END
$$;
CREATE TRIGGER staff_grants_guard BEFORE INSERT OR UPDATE OR DELETE ON staff_grants
  FOR EACH ROW EXECUTE FUNCTION staff_grants_guard();
CREATE TRIGGER staff_grants_no_truncate BEFORE TRUNCATE ON staff_grants
  FOR EACH STATEMENT EXECUTE FUNCTION refuse_change();
-- One standing grant per account, disaster and role.
CREATE UNIQUE INDEX staff_grants_standing_idx ON staff_grants (disaster_id, account_id, role) WHERE revoked_at IS NULL;
CREATE INDEX staff_grants_account_idx ON staff_grants (account_id);

-- A signed-in browser. The browser holds a random token; only its SHA-256 is
-- kept, so a copy of this table signs nobody in.
--   signed_out  the person signed out
--   idle        nothing was asked of the screen for longer than the policy allows
--   expired     the sign-in itself is older than the policy allows
--   revoked     the account's access to the disaster was taken away
--   replaced    the same browser signed in again
CREATE TABLE staff_sessions (
  id                bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  disaster_id       uuid NOT NULL REFERENCES disasters (id),
  account_id        uuid NOT NULL REFERENCES staff_accounts (id),
  token_sha256      bytea NOT NULL UNIQUE CHECK (octet_length(token_sha256) = 32),
  -- When the identity provider says the person proved who they are.
  authenticated_at  timestamptz NOT NULL,
  started_at        timestamptz NOT NULL,
  last_used_at      timestamptz NOT NULL,
  ended_at          timestamptz,
  end_reason        text CHECK (end_reason IN ('signed_out', 'idle', 'expired', 'revoked', 'replaced')),
  CHECK ((ended_at IS NULL) = (end_reason IS NULL)),
  -- A sign-in dated after the session began would never reach the limit counted from it.
  CHECK (authenticated_at <= started_at),
  CHECK (last_used_at >= started_at),
  CHECK (ended_at IS NULL OR ended_at >= last_used_at)
);
CREATE INDEX staff_sessions_open_idx ON staff_sessions (disaster_id, account_id) WHERE ended_at IS NULL;

-- A session is never deleted, and once ended it is never changed.
CREATE FUNCTION staff_sessions_guard() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP <> 'UPDATE' THEN
    RAISE EXCEPTION 'staff_sessions: % is not allowed', TG_OP USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF OLD.ended_at IS NOT NULL THEN
    RAISE EXCEPTION 'staff_sessions: a session that has ended cannot be changed' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF (NEW.id, NEW.disaster_id, NEW.account_id, NEW.token_sha256, NEW.authenticated_at, NEW.started_at)
     IS DISTINCT FROM (OLD.id, OLD.disaster_id, OLD.account_id, OLD.token_sha256, OLD.authenticated_at, OLD.started_at) THEN
    RAISE EXCEPTION 'staff_sessions: only the time last used and the ending can be set' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NEW.last_used_at < OLD.last_used_at THEN
    RAISE EXCEPTION 'staff_sessions: the time last used cannot go backwards' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER staff_sessions_guard BEFORE UPDATE OR DELETE ON staff_sessions
  FOR EACH ROW EXECUTE FUNCTION staff_sessions_guard();
CREATE TRIGGER staff_sessions_no_truncate BEFORE TRUNCATE ON staff_sessions
  FOR EACH STATEMENT EXECUTE FUNCTION refuse_change();

-- Per-disaster separation, as everywhere else. An account is visible only
-- from a disaster it has (or had) a grant on.
ALTER TABLE staff_grants ENABLE ROW LEVEL SECURITY;
CREATE POLICY staff_grants_own_disaster ON staff_grants FOR SELECT TO dlth_app
  USING (disaster_id = current_disaster_id());

ALTER TABLE staff_sessions ENABLE ROW LEVEL SECURITY;
CREATE POLICY staff_sessions_read ON staff_sessions FOR SELECT TO dlth_app
  USING (disaster_id = current_disaster_id());
CREATE POLICY staff_sessions_change ON staff_sessions FOR UPDATE TO dlth_app
  USING (disaster_id = current_disaster_id()) WITH CHECK (disaster_id = current_disaster_id());
-- A session can only be started for an account with a standing grant here.
CREATE POLICY staff_sessions_start ON staff_sessions FOR INSERT TO dlth_app
  WITH CHECK (
    disaster_id = current_disaster_id()
    AND EXISTS (SELECT FROM staff_grants g
                 WHERE g.account_id = staff_sessions.account_id AND g.disaster_id = staff_sessions.disaster_id AND g.revoked_at IS NULL)
  );

ALTER TABLE staff_accounts ENABLE ROW LEVEL SECURITY;
CREATE POLICY staff_accounts_granted_here ON staff_accounts FOR SELECT TO dlth_app
  USING (EXISTS (SELECT FROM staff_grants g WHERE g.account_id = staff_accounts.id AND g.disaster_id = current_disaster_id()));

GRANT SELECT ON staff_accounts, staff_grants TO dlth_app;
GRANT SELECT, INSERT ON staff_sessions TO dlth_app;
GRANT UPDATE (last_used_at, ended_at, end_reason) ON staff_sessions TO dlth_app;
