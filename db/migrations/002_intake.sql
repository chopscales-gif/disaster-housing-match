-- Intake: raw records as received, landlord contacts, Fair Market Rent areas,
-- cross-source links and vacancy confirmation requests.

-- How long a source's raw payloads may be kept. NULL means no limit was agreed.
ALTER TABLE data_sources ADD COLUMN raw_retention_days integer CHECK (raw_retention_days > 0);

-- The landlord or manager who confirms vacancy. Business contact details only.
CREATE TABLE landlords (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  disaster_id        uuid NOT NULL REFERENCES disasters (id),
  display_name       text NOT NULL,
  email              text,
  phone              text,
  preferred_channel  text NOT NULL CHECK (preferred_channel IN ('text', 'email')),
  created_at         timestamptz NOT NULL DEFAULT now(),
  UNIQUE (disaster_id, id),
  CHECK ((preferred_channel = 'email' AND email IS NOT NULL) OR (preferred_channel = 'text' AND phone IS NOT NULL))
);
CREATE UNIQUE INDEX landlords_email_idx ON landlords (disaster_id, email) WHERE email IS NOT NULL;
CREATE UNIQUE INDEX landlords_phone_idx ON landlords (disaster_id, phone) WHERE phone IS NOT NULL AND email IS NULL;

ALTER TABLE units
  ADD COLUMN address_key   text,
  ADD COLUMN property_use  text NOT NULL DEFAULT 'unknown'
    CHECK (property_use IN ('vacation_rental', 'corporate_housing', 'second_home', 'general_rental', 'unknown')),
  ADD COLUMN landlord_id   uuid,
  ADD FOREIGN KEY (disaster_id, landlord_id) REFERENCES landlords (disaster_id, id);
CREATE INDEX units_address_key_idx ON units (disaster_id, address_key);

-- A second or later source that supplied a unit the registry already holds.
CREATE TABLE unit_sources (
  disaster_id    uuid NOT NULL,
  unit_id        uuid NOT NULL,
  source_id      uuid NOT NULL REFERENCES data_sources (id),
  source_ref     text NOT NULL,
  first_seen_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (disaster_id, source_id, source_ref),
  FOREIGN KEY (disaster_id, unit_id) REFERENCES units (disaster_id, id)
);

-- HUD Fair Market Rent areas that overlap a disaster, with monthly rates in
-- cents for zero to four bedrooms, in that order.
CREATE TABLE fmr_areas (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  disaster_id   uuid NOT NULL REFERENCES disasters (id),
  name          text NOT NULL,
  fiscal_year   integer NOT NULL CHECK (fiscal_year BETWEEN 2000 AND 2100),
  area          geometry(MultiPolygon, 4326) NOT NULL CHECK (ST_IsValid(area)),
  rates_cents   integer[] NOT NULL CHECK (cardinality(rates_cents) = 5 AND 0 < ALL (rates_cents)),
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (disaster_id, name, fiscal_year)
);
CREATE INDEX fmr_areas_area_idx ON fmr_areas USING gist (area);

-- Every record exactly as the source sent it, with what intake decided.
-- The payload is removed when purge_after passes; the rest of the row stays.
CREATE TABLE raw_records (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  disaster_id     uuid NOT NULL REFERENCES disasters (id),
  source_id       uuid NOT NULL REFERENCES data_sources (id),
  format          text NOT NULL,
  received_at     timestamptz NOT NULL,
  payload         jsonb,
  payload_sha256  text NOT NULL,
  outcome         text NOT NULL CHECK (outcome IN ('accepted', 'duplicate', 'rejected')),
  unit_id         uuid,
  detail          text NOT NULL,
  purge_after     timestamptz,
  purged_at       timestamptz,
  FOREIGN KEY (disaster_id, unit_id) REFERENCES units (disaster_id, id),
  CHECK ((outcome = 'rejected') = (unit_id IS NULL)),
  CHECK ((payload IS NULL) = (purged_at IS NOT NULL))
);
CREATE INDEX raw_records_purge_idx ON raw_records (purge_after) WHERE purged_at IS NULL;

-- A request to a landlord to confirm a unit is still vacant. This table is the
-- queue a sender reads from. Append-only: the answer is a vacancy_confirmations
-- row that names the request.
CREATE TABLE vacancy_requests (
  id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  disaster_id   uuid NOT NULL,
  unit_id       uuid NOT NULL,
  landlord_id   uuid NOT NULL,
  channel       text NOT NULL CHECK (channel IN ('text', 'email')),
  requested_at  timestamptz NOT NULL,
  expires_at    timestamptz NOT NULL,
  UNIQUE (disaster_id, id),
  FOREIGN KEY (disaster_id, unit_id) REFERENCES units (disaster_id, id),
  FOREIGN KEY (disaster_id, landlord_id) REFERENCES landlords (disaster_id, id),
  CHECK (expires_at > requested_at)
);
CREATE INDEX vacancy_requests_unit_idx ON vacancy_requests (unit_id, expires_at);

ALTER TABLE vacancy_confirmations
  ADD COLUMN request_id bigint,
  ADD FOREIGN KEY (disaster_id, request_id) REFERENCES vacancy_requests (disaster_id, id);

-- A request can be answered once.
CREATE UNIQUE INDEX vacancy_confirmations_request_idx ON vacancy_confirmations (request_id) WHERE request_id IS NOT NULL;

CREATE TRIGGER vacancy_requests_no_change BEFORE UPDATE OR DELETE ON vacancy_requests
  FOR EACH ROW EXECUTE FUNCTION refuse_change();
CREATE TRIGGER vacancy_requests_no_truncate BEFORE TRUNCATE ON vacancy_requests
  FOR EACH STATEMENT EXECUTE FUNCTION refuse_change();

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['landlords', 'unit_sources', 'fmr_areas', 'raw_records', 'vacancy_requests']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY %I ON %I TO dlth_app USING (disaster_id = current_disaster_id()) WITH CHECK (disaster_id = current_disaster_id())',
      t || '_own_disaster', t);
  END LOOP;
END
$$;

GRANT SELECT ON fmr_areas TO dlth_app;
GRANT SELECT, INSERT, UPDATE ON landlords TO dlth_app;
-- Raw records are written once by the application. Only the owner's purge job changes them.
GRANT SELECT, INSERT ON unit_sources, raw_records, vacancy_requests TO dlth_app;
