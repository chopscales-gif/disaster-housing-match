-- The role a running service logs in under.
--
-- Until now the only way to run the application was to connect as the role
-- that owns the tables. The owner is not held back by row-level security, so
-- one query outside withDisaster() could read every disaster.
--
-- A service login is a member of dlth_service. It can do two things: become
-- dlth_app inside a transaction (which is what withDisaster() does), and look
-- up a disaster's id from its declaration number. Outside dlth_app it has no
-- right to any table.
--
-- Logins are not created here. A migration must not hold a password. See
-- scripts/db/create-service-login.ts for local development.
DO $$
BEGIN
  -- Roles belong to the whole server, not one database.
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'dlth_service') THEN
    CREATE ROLE dlth_service NOLOGIN;
  END IF;
END
$$;

-- May switch to dlth_app; does not hold dlth_app's rights without switching.
GRANT dlth_app TO dlth_service WITH INHERIT FALSE, SET TRUE;
GRANT USAGE ON SCHEMA public TO dlth_service;

-- Runs with the owner's rights so a service can find its disaster before it
-- has a disaster to scope to. Declaration numbers are public; the id alone
-- opens nothing that dlth_app could not already reach.
CREATE FUNCTION disaster_id_for(declaration text) RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$ SELECT id FROM public.disasters WHERE declaration_number = declaration $$;

REVOKE ALL ON FUNCTION disaster_id_for(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION disaster_id_for(text) TO dlth_service;
