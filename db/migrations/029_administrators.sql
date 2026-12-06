-- The administrator screen (src/admin): giving and taking away staff access
-- from a web page instead of the command line.
--
-- Until now access was given only on the database owner's login, which can
-- read and change everything. The screen runs as a role that can do much
-- less than that:
--
--   dlth_admin           can read the disaster, its grants and the accounts
--                        that hold them, keep its own sessions, write audit
--                        entries, and give or take away the reviewer and
--                        caseworker roles on the one disaster it is set to,
--                        through two functions. It reads no unit, record,
--                        household or placement, and it cannot become dlth_app.
--   dlth_admin_service   the login role an administrator screen connects as:
--                        it can become dlth_admin and nothing else.
--
-- A third staff role, administrator, is granted per disaster. It opens the
-- administrator screen only. No administrator can give or take away the
-- administrator role, from the screen or the database role: that stays on the
-- owner's login (npm run auth:grant), so a screen that was taken over cannot
-- make more administrators or remove the ones who would notice.
--
-- A staff session now says which screen it belongs to, so a session begun on
-- one screen is never accepted by the other.

DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'dlth_admin') THEN
    CREATE ROLE dlth_admin NOLOGIN;
  END IF;
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'dlth_admin_service') THEN
    CREATE ROLE dlth_admin_service NOLOGIN;
  END IF;
END
$$;
GRANT dlth_admin TO dlth_admin_service WITH INHERIT FALSE, SET TRUE;
GRANT USAGE ON SCHEMA public TO dlth_admin, dlth_admin_service;
GRANT EXECUTE ON FUNCTION disaster_id_for(text) TO dlth_admin_service;

-- 1. The role, and which screen a session is on.
ALTER TABLE staff_grants DROP CONSTRAINT staff_grants_role_check;
ALTER TABLE staff_grants ADD CONSTRAINT staff_grants_role_check CHECK (role IN ('reviewer', 'caseworker', 'administrator'));

ALTER TABLE staff_sessions ADD COLUMN screen text NOT NULL DEFAULT 'staff' CHECK (screen IN ('staff', 'admin'));
-- The guard keeps every column but the use and the ending as they were; the screen is one of them.
CREATE OR REPLACE FUNCTION staff_sessions_guard() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP <> 'UPDATE' THEN
    RAISE EXCEPTION 'staff_sessions: % is not allowed', TG_OP USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF OLD.ended_at IS NOT NULL THEN
    RAISE EXCEPTION 'staff_sessions: a session that has ended cannot be changed' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF (NEW.id, NEW.disaster_id, NEW.account_id, NEW.token_sha256, NEW.authenticated_at, NEW.started_at, NEW.screen)
     IS DISTINCT FROM (OLD.id, OLD.disaster_id, OLD.account_id, OLD.token_sha256, OLD.authenticated_at, OLD.started_at, OLD.screen) THEN
    RAISE EXCEPTION 'staff_sessions: only the time last used and the ending can be set' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NEW.last_used_at < OLD.last_used_at THEN
    RAISE EXCEPTION 'staff_sessions: the time last used cannot go backwards' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END
$$;

-- A staff screen's session needs a reviewer or caseworker grant here; an administrator screen's, an administrator grant.
DROP POLICY staff_sessions_start ON staff_sessions;
CREATE POLICY staff_sessions_start ON staff_sessions FOR INSERT TO dlth_app
  WITH CHECK (
    disaster_id = current_disaster_id() AND screen = 'staff'
    AND EXISTS (SELECT FROM staff_grants g
                 WHERE g.account_id = staff_sessions.account_id AND g.disaster_id = staff_sessions.disaster_id
                   AND g.revoked_at IS NULL AND g.role IN ('reviewer', 'caseworker'))
  );

-- 2. What the administrator role may read and keep.
CREATE POLICY disasters_admin ON disasters FOR SELECT TO dlth_admin USING (id = current_disaster_id());
CREATE POLICY staff_grants_admin_read ON staff_grants FOR SELECT TO dlth_admin USING (disaster_id = current_disaster_id());
CREATE POLICY staff_accounts_admin_read ON staff_accounts FOR SELECT TO dlth_admin
  USING (EXISTS (SELECT FROM staff_grants g WHERE g.account_id = staff_accounts.id AND g.disaster_id = current_disaster_id()));
CREATE POLICY staff_sessions_admin_read ON staff_sessions FOR SELECT TO dlth_admin USING (disaster_id = current_disaster_id());
CREATE POLICY staff_sessions_admin_change ON staff_sessions FOR UPDATE TO dlth_admin
  USING (disaster_id = current_disaster_id()) WITH CHECK (disaster_id = current_disaster_id());
CREATE POLICY staff_sessions_admin_start ON staff_sessions FOR INSERT TO dlth_admin
  WITH CHECK (
    disaster_id = current_disaster_id() AND screen = 'admin'
    AND EXISTS (SELECT FROM staff_grants g
                 WHERE g.account_id = staff_sessions.account_id AND g.disaster_id = staff_sessions.disaster_id
                   AND g.revoked_at IS NULL AND g.role = 'administrator')
  );
CREATE POLICY audit_log_admin ON audit_log FOR INSERT TO dlth_admin WITH CHECK (disaster_id = current_disaster_id());

GRANT SELECT ON disasters, staff_grants, staff_accounts TO dlth_admin;
GRANT SELECT, INSERT ON staff_sessions TO dlth_admin;
GRANT UPDATE (last_used_at, ended_at, end_reason) ON staff_sessions TO dlth_admin;
GRANT INSERT ON audit_log TO dlth_admin;

-- 3. Giving and taking away a role: the only changes the administrator role
-- can make to access, each confined to the disaster set for the transaction
-- and to the two roles an administrator may manage. Both run with the owner's
-- rights and do exactly what they say.

-- Gives a role, making the account if this is the first time the person is named.
-- p_by is the administrator's account id: the name on record is theirs, from the grant that lets them in.
CREATE FUNCTION admin_grant_role(p_issuer text, p_subject text, p_display_name text, p_role text, p_by uuid)
-- Named so as not to be read as the grants table's own account_id inside the function.
RETURNS TABLE (given_account uuid, account_created boolean, granted boolean)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  disaster uuid := public.current_disaster_id();
  by_name text;
  made boolean := false;
  added boolean := false;
  account uuid;
BEGIN
  IF disaster IS NULL THEN
    RAISE EXCEPTION 'no disaster is set for this transaction' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_role NOT IN ('reviewer', 'caseworker') THEN
    RAISE EXCEPTION 'an administrator can give only the reviewer and caseworker roles' USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT a.display_name INTO by_name FROM public.staff_accounts a
    JOIN public.staff_grants g ON g.account_id = a.id AND g.disaster_id = disaster AND g.role = 'administrator' AND g.revoked_at IS NULL
   WHERE a.id = p_by;
  IF by_name IS NULL THEN
    RAISE EXCEPTION 'the account giving access is not an administrator of this disaster' USING ERRCODE = 'insufficient_privilege';
  END IF;
  INSERT INTO public.staff_accounts (issuer, subject, display_name, created_by)
  VALUES (p_issuer, p_subject, p_display_name, by_name || ' (staff ' || p_by || ')')
  ON CONFLICT (issuer, subject) DO NOTHING
  RETURNING id INTO account;
  made := account IS NOT NULL;
  IF account IS NULL THEN
    SELECT a.id INTO account FROM public.staff_accounts a WHERE a.issuer = p_issuer AND a.subject = p_subject;
  END IF;
  IF account = p_by THEN
    RAISE EXCEPTION 'an administrator cannot give themselves a role' USING ERRCODE = 'insufficient_privilege';
  END IF;
  INSERT INTO public.staff_grants (disaster_id, account_id, role, granted_by)
  VALUES (disaster, account, p_role, by_name || ' (staff ' || p_by || ')')
  ON CONFLICT (disaster_id, account_id, role) WHERE revoked_at IS NULL DO NOTHING;
  added := FOUND;
  RETURN QUERY SELECT account, made, added;
END
$$;

-- Takes one role away, and ends the account's sessions on the staff screen if it holds no staff role here after.
CREATE FUNCTION admin_revoke_role(p_account uuid, p_role text, p_by uuid)
RETURNS TABLE (revoked boolean, sessions_ended bigint[])
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  disaster uuid := public.current_disaster_id();
  by_name text;
  ended bigint[] := '{}';
  did boolean;
BEGIN
  IF disaster IS NULL THEN
    RAISE EXCEPTION 'no disaster is set for this transaction' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_role NOT IN ('reviewer', 'caseworker') THEN
    RAISE EXCEPTION 'an administrator can take away only the reviewer and caseworker roles' USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT a.display_name INTO by_name FROM public.staff_accounts a
    JOIN public.staff_grants g ON g.account_id = a.id AND g.disaster_id = disaster AND g.role = 'administrator' AND g.revoked_at IS NULL
   WHERE a.id = p_by;
  IF by_name IS NULL THEN
    RAISE EXCEPTION 'the account taking access away is not an administrator of this disaster' USING ERRCODE = 'insufficient_privilege';
  END IF;
  UPDATE public.staff_grants SET revoked_at = now(), revoked_by = by_name || ' (staff ' || p_by || ')'
   WHERE disaster_id = disaster AND account_id = p_account AND role = p_role AND revoked_at IS NULL;
  did := FOUND;
  IF did AND NOT EXISTS (SELECT 1 FROM public.staff_grants g
                          WHERE g.disaster_id = disaster AND g.account_id = p_account AND g.revoked_at IS NULL AND g.role IN ('reviewer', 'caseworker')) THEN
    WITH e AS (
      UPDATE public.staff_sessions SET ended_at = GREATEST(last_used_at, now()), end_reason = 'revoked'
       WHERE disaster_id = disaster AND account_id = p_account AND screen = 'staff' AND ended_at IS NULL
      RETURNING id)
    SELECT coalesce(array_agg(id), '{}') INTO ended FROM e;
  END IF;
  RETURN QUERY SELECT did, ended;
END
$$;

-- The sign-ins the staff screen turned away, for an administrator to act on.
-- Only those rows of the audit log: the administrator role reads nothing else in it.
CREATE FUNCTION admin_refused_sign_ins(p_limit integer)
RETURNS TABLE (at timestamptz, detail jsonb)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  SELECT l.at, l.detail FROM public.audit_log l
   WHERE l.disaster_id = public.current_disaster_id() AND l.action = 'auth.sign_in_refused'
   ORDER BY l.id DESC LIMIT least(greatest(p_limit, 0), 200)
$$;

REVOKE ALL ON FUNCTION admin_grant_role(text, text, text, text, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION admin_revoke_role(uuid, text, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION admin_refused_sign_ins(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION admin_grant_role(text, text, text, text, uuid) TO dlth_admin;
GRANT EXECUTE ON FUNCTION admin_revoke_role(uuid, text, uuid) TO dlth_admin;
GRANT EXECUTE ON FUNCTION admin_refused_sign_ins(integer) TO dlth_admin;
