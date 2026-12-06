-- A caseworker's own families, and homes watched for on their behalf.
--
--   1. A household is given to one caseworker, who works it. Null until
--      someone takes it on. Giving it to another caseworker is an UPDATE of
--      this column, recorded in the audit log by the application.
--   2. A watch: a caseworker asks to be told when a home that fits a family
--      comes up within a distance of every place the family needs to stay
--      near. One open watch per household. A watch is stopped, never deleted.
--   3. What a watch found: one row per home each time it starts to fit. A home
--      that already fitted when the watch began is recorded as known and is
--      never shown as new. A home that stops fitting (taken, withdrawn,
--      changed) is marked gone; if it fits again later, that is a new row,
--      and news again.

-- 1.
ALTER TABLE households ADD COLUMN assigned_to uuid REFERENCES staff_accounts (id);
CREATE INDEX households_assigned_idx ON households (disaster_id, assigned_to);

-- 2.
CREATE TABLE household_watches (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  disaster_id     uuid NOT NULL REFERENCES disasters (id),
  case_id         text NOT NULL,
  -- Straight-line distance from the home to the family's farthest place, at most.
  max_meters      integer NOT NULL CHECK (max_meters BETWEEN 500 AND 100000),
  started_at      timestamptz NOT NULL,
  started_by      text NOT NULL CHECK (btrim(started_by) <> ''),
  stopped_at      timestamptz,
  stopped_by      text CHECK (btrim(stopped_by) <> ''),
  stopped_reason  text CHECK (btrim(stopped_reason) <> '' AND length(stopped_reason) <= 2000),
  FOREIGN KEY (disaster_id, case_id) REFERENCES households (disaster_id, case_id),
  UNIQUE (disaster_id, id),
  CHECK ((stopped_at IS NULL) = (stopped_by IS NULL) AND (stopped_at IS NULL) = (stopped_reason IS NULL)),
  CHECK (stopped_at IS NULL OR stopped_at >= started_at)
);
CREATE UNIQUE INDEX household_watches_one_open ON household_watches (disaster_id, case_id) WHERE stopped_at IS NULL;

-- 3.
CREATE TABLE watch_alerts (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  disaster_id     uuid NOT NULL REFERENCES disasters (id),
  watch_id        uuid NOT NULL,
  unit_id         uuid NOT NULL,
  found_at        timestamptz NOT NULL,
  -- The home already fitted when the watch began: the caseworker could see it then.
  known_at_start  boolean NOT NULL,
  -- From the home to the family's farthest place, when it was found.
  meters          integer NOT NULL CHECK (meters >= 0),
  seen_at         timestamptz,
  gone_at         timestamptz,
  FOREIGN KEY (disaster_id, watch_id) REFERENCES household_watches (disaster_id, id),
  FOREIGN KEY (disaster_id, unit_id) REFERENCES units (disaster_id, id),
  CHECK (seen_at IS NULL OR seen_at >= found_at),
  CHECK (gone_at IS NULL OR gone_at >= found_at)
);
CREATE UNIQUE INDEX watch_alerts_one_current ON watch_alerts (watch_id, unit_id) WHERE gone_at IS NULL;
CREATE INDEX watch_alerts_unseen_idx ON watch_alerts (disaster_id, watch_id) WHERE seen_at IS NULL AND NOT known_at_start;

-- Separation and rights, as for every other table.
ALTER TABLE household_watches ENABLE ROW LEVEL SECURITY;
CREATE POLICY household_watches_own_disaster ON household_watches TO dlth_app
  USING (disaster_id = current_disaster_id()) WITH CHECK (disaster_id = current_disaster_id());
ALTER TABLE watch_alerts ENABLE ROW LEVEL SECURITY;
CREATE POLICY watch_alerts_own_disaster ON watch_alerts TO dlth_app
  USING (disaster_id = current_disaster_id()) WITH CHECK (disaster_id = current_disaster_id());

GRANT SELECT, INSERT ON household_watches, watch_alerts TO dlth_app;
-- What a watch asked for, and what an alert found, never change: only stopping one and reading or losing the other.
GRANT UPDATE (stopped_at, stopped_by, stopped_reason) ON household_watches TO dlth_app;
GRANT UPDATE (seen_at, gone_at) ON watch_alerts TO dlth_app;
