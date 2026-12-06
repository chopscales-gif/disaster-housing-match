-- Managers with many units (src/manager): a spreadsheet upload on the owner
-- screen, and an API their software can send units to.
--
-- 1. An owner account's unit limit can be raised. The owner screen allows 10
--    open units per account unless an administrator has set another number
--    for that account here, with the reason. The latest row stands.
--
-- 2. A manager's software sends units under a data source of its own, of
--    class manager_sync and kind manager_api, with a key. The key is shown
--    once when it is made; only its SHA-256 is kept. A key is taken away by
--    marking it revoked; nothing is deleted.

-- 1. Unit limits -------------------------------------------------------------
CREATE TABLE entry_account_limits (
  id                bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  disaster_id       uuid NOT NULL,
  entry_account_id  uuid NOT NULL,
  max_open_units    integer NOT NULL CHECK (max_open_units BETWEEN 1 AND 5000),
  reason            text NOT NULL CHECK (btrim(reason) <> '' AND length(reason) <= 2000),
  actor             text NOT NULL CHECK (btrim(actor) <> ''),
  at                timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (disaster_id, entry_account_id) REFERENCES entry_accounts (disaster_id, id)
);
CREATE INDEX entry_account_limits_account ON entry_account_limits (disaster_id, entry_account_id, id);
CREATE TRIGGER entry_account_limits_no_change BEFORE UPDATE OR DELETE ON entry_account_limits
  FOR EACH ROW EXECUTE FUNCTION refuse_change();
CREATE TRIGGER entry_account_limits_no_truncate BEFORE TRUNCATE ON entry_account_limits
  FOR EACH STATEMENT EXECUTE FUNCTION refuse_change();
ALTER TABLE entry_account_limits ENABLE ROW LEVEL SECURITY;
-- The owner screen reads limits; the administrator screen sets them.
CREATE POLICY entry_account_limits_app ON entry_account_limits FOR SELECT TO dlth_app USING (disaster_id = current_disaster_id());
CREATE POLICY entry_account_limits_admin_read ON entry_account_limits FOR SELECT TO dlth_admin USING (disaster_id = current_disaster_id());
CREATE POLICY entry_account_limits_admin_set ON entry_account_limits FOR INSERT TO dlth_admin WITH CHECK (disaster_id = current_disaster_id());
GRANT SELECT ON entry_account_limits TO dlth_app;
GRANT SELECT, INSERT ON entry_account_limits TO dlth_admin;
-- The administrator names an account by the number the owner screen shows its owner; it must exist in this disaster.
CREATE POLICY entry_accounts_admin_read ON entry_accounts FOR SELECT TO dlth_admin USING (disaster_id = current_disaster_id());
GRANT SELECT ON entry_accounts TO dlth_admin;

-- 2. Manager API keys --------------------------------------------------------
ALTER TABLE data_sources DROP CONSTRAINT data_sources_kind_check;
ALTER TABLE data_sources ADD CONSTRAINT data_sources_kind_check CHECK (kind IN ('landlord_entry', 'fema_property_finder', 'licensed_feed', 'synthetic', 'manager_api'));
ALTER TABLE data_sources ADD CONSTRAINT data_sources_manager_api_class CHECK (kind <> 'manager_api' OR source_class = 'manager_sync');

CREATE TABLE manager_api_keys (
  id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  source_id     uuid NOT NULL REFERENCES data_sources (id),
  -- The disaster the key sends units into.
  disaster_id   uuid NOT NULL REFERENCES disasters (id),
  key_sha256    bytea NOT NULL UNIQUE CHECK (octet_length(key_sha256) = 32),
  -- Who the key is for, in words, and who made it.
  holder        text NOT NULL CHECK (btrim(holder) <> '' AND length(holder) <= 200),
  created_by    text NOT NULL CHECK (btrim(created_by) <> ''),
  created_login text NOT NULL DEFAULT session_user,
  created_at    timestamptz NOT NULL DEFAULT now(),
  revoked_by    text,
  revoked_at    timestamptz,
  CHECK ((revoked_by IS NULL) = (revoked_at IS NULL))
);
-- A key is never deleted; the only change is taking it away, once.
CREATE FUNCTION manager_api_keys_guard() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.created_login := session_user;
    RETURN NEW;
  END IF;
  IF TG_OP <> 'UPDATE' THEN
    RAISE EXCEPTION 'manager_api_keys: % is not allowed', TG_OP USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF OLD.revoked_at IS NOT NULL OR NEW.revoked_at IS NULL
     OR (NEW.id, NEW.source_id, NEW.disaster_id, NEW.key_sha256, NEW.holder, NEW.created_by, NEW.created_login, NEW.created_at)
        IS DISTINCT FROM (OLD.id, OLD.source_id, OLD.disaster_id, OLD.key_sha256, OLD.holder, OLD.created_by, OLD.created_login, OLD.created_at) THEN
    RAISE EXCEPTION 'manager_api_keys: the only change allowed is taking the key away, once' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER manager_api_keys_guard BEFORE INSERT OR UPDATE OR DELETE ON manager_api_keys
  FOR EACH ROW EXECUTE FUNCTION manager_api_keys_guard();
CREATE TRIGGER manager_api_keys_no_truncate BEFORE TRUNCATE ON manager_api_keys
  FOR EACH STATEMENT EXECUTE FUNCTION refuse_change();
ALTER TABLE manager_api_keys ENABLE ROW LEVEL SECURITY;
-- The API server reads keys to check them; it makes none and takes none away.
CREATE POLICY manager_api_keys_read ON manager_api_keys FOR SELECT TO dlth_app USING (disaster_id = current_disaster_id());
GRANT SELECT ON manager_api_keys TO dlth_app;

-- The API server learns which disaster a key belongs to before it can set one,
-- so this looks a key up by its hash alone and says only that.
CREATE FUNCTION manager_key_disaster(p_sha256 bytea) RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$ SELECT disaster_id FROM public.manager_api_keys WHERE key_sha256 = p_sha256 AND revoked_at IS NULL $$;
REVOKE ALL ON FUNCTION manager_key_disaster(bytea) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION manager_key_disaster(bytea) TO dlth_service;
