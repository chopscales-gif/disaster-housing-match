-- Unit registry, households, match records and audit log.
--
-- Separation: every row belongs to one disaster. The application role can only
-- see rows for the disaster named in the transaction setting app.disaster_id.
-- With no setting, it sees nothing.
--
-- History: audit_log, unit_status_events, vacancy_confirmations, match_runs and
-- match_results are append-only. Updates, deletes and truncates are refused.

CREATE EXTENSION IF NOT EXISTS postgis;

DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'dlth_app') THEN
    CREATE ROLE dlth_app NOLOGIN;
  END IF;
END
$$;

CREATE FUNCTION current_disaster_id() RETURNS uuid
LANGUAGE sql STABLE
AS $$ SELECT NULLIF(current_setting('app.disaster_id', true), '')::uuid $$;

CREATE FUNCTION refuse_change() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION '% is append-only: % is not allowed', TG_TABLE_NAME, TG_OP
    USING ERRCODE = 'insufficient_privilege';
END
$$;

CREATE TABLE disasters (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  declaration_number  text NOT NULL UNIQUE,
  name                text NOT NULL,
  declared_area       geometry(MultiPolygon, 4326) NOT NULL,
  commute_perimeter   geometry(MultiPolygon, 4326) NOT NULL,
  created_at          timestamptz NOT NULL DEFAULT now(),
  CHECK (ST_IsValid(declared_area)),
  CHECK (ST_IsValid(commute_perimeter))
);

-- Where a unit record came from and the licence that permits holding it.
CREATE TABLE data_sources (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name                text NOT NULL UNIQUE,
  kind                text NOT NULL CHECK (kind IN ('landlord_entry', 'fema_property_finder', 'licensed_feed', 'synthetic')),
  licence_reference   text,
  licence_expires_on  date,
  created_at          timestamptz NOT NULL DEFAULT now(),
  -- A licensed feed cannot be registered without naming its licence.
  CHECK (kind <> 'licensed_feed' OR licence_reference IS NOT NULL)
);

CREATE TABLE units (
  id                     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  disaster_id            uuid NOT NULL REFERENCES disasters (id),
  source_id              uuid NOT NULL REFERENCES data_sources (id),
  source_ref             text NOT NULL,
  address_text           text NOT NULL,
  location               geometry(Point, 4326) NOT NULL,
  bedrooms               integer NOT NULL CHECK (bedrooms BETWEEN 0 AND 20),
  monthly_rent_cents     integer NOT NULL CHECK (monthly_rent_cents > 0),
  fmr_cents              integer NOT NULL CHECK (fmr_cents > 0),
  pets_allowed           text[] NOT NULL DEFAULT '{}' CHECK (pets_allowed <@ ARRAY['dog', 'cat', 'other']),
  accessibility          jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(accessibility) = 'object'),
  program_fit            text NOT NULL DEFAULT 'undetermined'
                           CHECK (program_fit IN ('direct_lease', 'rental_assistance_referral', 'undetermined')),
  status                 text NOT NULL DEFAULT 'available'
                           CHECK (status IN ('available', 'held', 'leased', 'withdrawn')),
  rent_approval_granted  text NOT NULL DEFAULT 'none' CHECK (rent_approval_granted IN ('none', 'regional', 'headquarters')),
  last_confirmed_at      timestamptz,
  created_at             timestamptz NOT NULL DEFAULT now(),
  updated_at             timestamptz NOT NULL DEFAULT now(),
  UNIQUE (disaster_id, id),
  -- The same record from the same source is stored once per disaster.
  UNIQUE (disaster_id, source_id, source_ref)
);
CREATE INDEX units_location_idx ON units USING gist (location);

CREATE TABLE unit_status_events (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  disaster_id  uuid NOT NULL,
  unit_id      uuid NOT NULL,
  from_status  text,
  to_status    text NOT NULL,
  reason       text NOT NULL,
  actor        text NOT NULL,
  at           timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (disaster_id, unit_id) REFERENCES units (disaster_id, id)
);

CREATE TABLE vacancy_confirmations (
  id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  disaster_id   uuid NOT NULL,
  unit_id       uuid NOT NULL,
  still_vacant  boolean NOT NULL,
  channel       text NOT NULL CHECK (channel IN ('text', 'email', 'portal', 'phone')),
  confirmed_at  timestamptz NOT NULL,
  recorded_at   timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (disaster_id, unit_id) REFERENCES units (disaster_id, id)
);

-- Matching needs only. No name, Social Security number, contact detail or
-- demographic field belongs in this table.
CREATE TABLE households (
  disaster_id             uuid NOT NULL REFERENCES disasters (id),
  case_id                 text NOT NULL,
  household_size          integer NOT NULL CHECK (household_size BETWEEN 1 AND 30),
  required_accessibility  text[] NOT NULL DEFAULT '{}',
  pets                    text[] NOT NULL DEFAULT '{}' CHECK (pets <@ ARRAY['dog', 'cat', 'other']),
  anchors                 jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(anchors) = 'array'),
  priority_tier           integer NOT NULL,
  registered_at           timestamptz NOT NULL,
  created_at              timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (disaster_id, case_id)
);

CREATE TABLE match_runs (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  disaster_id       uuid NOT NULL REFERENCES disasters (id),
  policy_version    text NOT NULL,
  policy            jsonb NOT NULL,
  clock             timestamptz NOT NULL,
  -- The exact units and households the run saw, so it can be reproduced later.
  inputs            jsonb NOT NULL,
  inputs_sha256     text NOT NULL,
  units_considered  integer NOT NULL,
  actor             text NOT NULL,
  created_at        timestamptz NOT NULL DEFAULT now(),
  UNIQUE (disaster_id, id)
);

CREATE TABLE match_results (
  run_id       uuid NOT NULL,
  disaster_id  uuid NOT NULL,
  case_id      text NOT NULL,
  unit_id      uuid,
  outcome      text NOT NULL CHECK (outcome IN ('proposed', 'waiting_scarcity', 'no_eligible_unit')),
  explanation  jsonb NOT NULL,
  PRIMARY KEY (run_id, case_id),
  FOREIGN KEY (disaster_id, run_id) REFERENCES match_runs (disaster_id, id),
  FOREIGN KEY (disaster_id, case_id) REFERENCES households (disaster_id, case_id),
  FOREIGN KEY (disaster_id, unit_id) REFERENCES units (disaster_id, id),
  CHECK ((outcome = 'proposed') = (unit_id IS NOT NULL))
);

CREATE TABLE audit_log (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  at           timestamptz NOT NULL DEFAULT now(),
  disaster_id  uuid NOT NULL REFERENCES disasters (id),
  actor        text NOT NULL,
  action       text NOT NULL,
  entity       text NOT NULL,
  entity_id    text NOT NULL,
  detail       jsonb NOT NULL DEFAULT '{}'
);
CREATE INDEX audit_log_disaster_at_idx ON audit_log (disaster_id, at);

-- Append-only enforcement.
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['audit_log', 'unit_status_events', 'vacancy_confirmations', 'match_runs', 'match_results']
  LOOP
    EXECUTE format('CREATE TRIGGER %I BEFORE UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION refuse_change()', t || '_no_change', t);
    EXECUTE format('CREATE TRIGGER %I BEFORE TRUNCATE ON %I FOR EACH STATEMENT EXECUTE FUNCTION refuse_change()', t || '_no_truncate', t);
  END LOOP;
END
$$;

-- Per-disaster separation for the application role.
ALTER TABLE disasters ENABLE ROW LEVEL SECURITY;
CREATE POLICY disasters_own ON disasters FOR SELECT TO dlth_app USING (id = current_disaster_id());

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['units', 'unit_status_events', 'vacancy_confirmations', 'households', 'match_runs', 'match_results', 'audit_log']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY %I ON %I TO dlth_app USING (disaster_id = current_disaster_id()) WITH CHECK (disaster_id = current_disaster_id())',
      t || '_own_disaster', t);
  END LOOP;
END
$$;

-- Least privilege: the application role gets only what each table needs.
GRANT USAGE ON SCHEMA public TO dlth_app;
GRANT SELECT ON disasters, data_sources TO dlth_app;
GRANT SELECT, INSERT, UPDATE ON units, households TO dlth_app;
GRANT SELECT, INSERT ON unit_status_events, vacancy_confirmations, match_runs, match_results, audit_log TO dlth_app;
