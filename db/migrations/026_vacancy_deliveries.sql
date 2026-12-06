-- Sending vacancy requests (src/messaging).
--
-- A vacancy request (migration 002, 018) says who to ask about which unit.
-- Until now nothing sent it. A delivery is one attempt to send one request
-- to its landlord, by text or email, with a link the landlord answers on.
--
-- Sending is outside the database, so an attempt is written down before the
-- message leaves and its result after. An attempt whose result was never
-- written (the sender stopped in between) stays unknown and is never retried
-- by itself: the landlord may already have the message, and two messages for
-- one request are worse than none. A person decides.
--
-- The link carries a random token. Only its SHA-256 is kept, so a copy of
-- this table answers nothing. A token answers its request once, until it
-- lapses.

CREATE TABLE vacancy_deliveries (
  id             bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  disaster_id    uuid NOT NULL,
  request_id     bigint NOT NULL,
  channel        text NOT NULL CHECK (channel IN ('text', 'email')),
  -- The address or number the message went to, as it was when sent. The
  -- landlord's business contact, not a survivor's.
  destination    text NOT NULL CHECK (btrim(destination) <> '' AND length(destination) <= 320),
  -- Which sender carried it, for example 'stand-in outbox'.
  sender         text NOT NULL CHECK (btrim(sender) <> '' AND length(sender) <= 100),
  token_sha256   bytea NOT NULL UNIQUE CHECK (octet_length(token_sha256) = 32),
  link_expires_at timestamptz NOT NULL,
  attempted_at   timestamptz NOT NULL,
  -- Written once, after the sender answers.
  outcome        text CHECK (outcome IN ('sent', 'failed')),
  finished_at    timestamptz,
  provider_ref   text CHECK (provider_ref IS NULL OR length(provider_ref) <= 200),
  failure        text CHECK (failure IS NULL OR length(failure) <= 500),
  FOREIGN KEY (disaster_id, request_id) REFERENCES vacancy_requests (disaster_id, id),
  CHECK (link_expires_at > attempted_at),
  CHECK ((outcome IS NULL) = (finished_at IS NULL)),
  CHECK (finished_at IS NULL OR finished_at >= attempted_at),
  CHECK (outcome IS DISTINCT FROM 'failed' OR failure IS NOT NULL),
  CHECK (outcome IS DISTINCT FROM 'sent' OR failure IS NULL)
);
CREATE INDEX vacancy_deliveries_request ON vacancy_deliveries (disaster_id, request_id);
-- A request is sent successfully at most once, and has at most one attempt waiting for its result.
CREATE UNIQUE INDEX vacancy_deliveries_sent_once ON vacancy_deliveries (request_id) WHERE outcome = 'sent';
CREATE UNIQUE INDEX vacancy_deliveries_one_open ON vacancy_deliveries (request_id) WHERE outcome IS NULL;

-- Never deleted. The result is written once and nothing else ever changes.
CREATE FUNCTION vacancy_deliveries_guard() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP <> 'UPDATE' THEN
    RAISE EXCEPTION 'vacancy_deliveries: % is not allowed', TG_OP USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF OLD.outcome IS NOT NULL THEN
    RAISE EXCEPTION 'vacancy_deliveries: the result of an attempt is written once' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF (NEW.id, NEW.disaster_id, NEW.request_id, NEW.channel, NEW.destination, NEW.sender, NEW.token_sha256, NEW.link_expires_at, NEW.attempted_at)
     IS DISTINCT FROM (OLD.id, OLD.disaster_id, OLD.request_id, OLD.channel, OLD.destination, OLD.sender, OLD.token_sha256, OLD.link_expires_at, OLD.attempted_at) THEN
    RAISE EXCEPTION 'vacancy_deliveries: only the result can be written' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER vacancy_deliveries_guard BEFORE UPDATE OR DELETE ON vacancy_deliveries
  FOR EACH ROW EXECUTE FUNCTION vacancy_deliveries_guard();
CREATE TRIGGER vacancy_deliveries_no_truncate BEFORE TRUNCATE ON vacancy_deliveries
  FOR EACH STATEMENT EXECUTE FUNCTION refuse_change();

ALTER TABLE vacancy_deliveries ENABLE ROW LEVEL SECURITY;
CREATE POLICY vacancy_deliveries_own_disaster ON vacancy_deliveries TO dlth_app
  USING (disaster_id = current_disaster_id()) WITH CHECK (disaster_id = current_disaster_id());
GRANT SELECT, INSERT ON vacancy_deliveries TO dlth_app;
GRANT UPDATE (outcome, finished_at, provider_ref, failure) ON vacancy_deliveries TO dlth_app;

-- Which delivery an answer came through, for an answer given on the link.
ALTER TABLE vacancy_confirmations
  ADD COLUMN delivery_id bigint REFERENCES vacancy_deliveries (id);
