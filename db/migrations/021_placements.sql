-- Placements: a unit held for a household, and what became of the hold
-- (src/placement/README.md).
--
-- Until now a match run proposed a unit for a household and nothing followed.
-- No table said a unit had been set aside for anyone, so the next run proposed
-- the same unit again; a household that had been housed stayed in every later
-- run; and a household that said no to a unit was proposed the same unit
-- again. From here on:
--
--   - a person turns a proposal into a hold. The unit becomes held and is off
--     offer, for that household, until a stated time;
--   - a hold ends in one of five ways: the lease is signed, the offer is
--     declined, a person releases it, its time runs out, or the unit is
--     withdrawn under it. All but the first put the household back among
--     those waiting, and all but the first and last put the unit back on offer;
--   - a unit a household declined, or that was declined for them, is never
--     proposed to that household again;
--   - a household with a hold or a lease is left out of matching, and so is a
--     household a person has closed because it no longer needs housing.
--
-- The lengths (how long a hold lasts, how often it may be extended) are
-- settings kept with each placement, not part of this schema.

-- 1. A household that no longer needs housing through this program.
ALTER TABLE households
  -- Null while the household is looking for, or living in, a unit found here.
  ADD COLUMN closed_at      timestamptz,
  ADD COLUMN closed_reason  text CHECK (btrim(closed_reason) <> '' AND length(closed_reason) <= 2000),
  ADD COLUMN closed_by      text CHECK (btrim(closed_by) <> ''),
  ADD CONSTRAINT households_closed_together
    CHECK ((closed_at IS NULL) = (closed_reason IS NULL) AND (closed_at IS NULL) = (closed_by IS NULL));

-- 2. A hold can only be placed on a pair a match run proposed, and a run
--    proposes a unit to one household.
ALTER TABLE match_results
  ADD CONSTRAINT match_results_proposal_key UNIQUE (disaster_id, run_id, case_id, unit_id);
CREATE UNIQUE INDEX match_results_one_household_per_unit ON match_results (run_id, unit_id) WHERE unit_id IS NOT NULL;

-- 3. The placement.
CREATE TABLE placements (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  disaster_id  uuid NOT NULL REFERENCES disasters (id),
  case_id      text NOT NULL,
  unit_id      uuid NOT NULL,
  -- The match run that proposed this unit to this household.
  run_id       uuid NOT NULL,
  --   held            the unit is set aside for the household until expires_at
  --   leased          the lease is signed
  --   declined        the household, the landlord or FEMA said no to this pair
  --   released        a person ended the hold for any other reason
  --   expired         the hold's time ran out and nobody had acted
  --   unit_withdrawn  the unit was withdrawn while held or leased
  --   ended           the lease ended
  state        text NOT NULL DEFAULT 'held'
                 CHECK (state IN ('held', 'leased', 'declined', 'released', 'expired', 'unit_withdrawn', 'ended')),
  held_at      timestamptz NOT NULL,
  -- When the hold runs out, or ran out, or would have. Not moved by leasing.
  expires_at   timestamptz NOT NULL,
  extensions   integer NOT NULL DEFAULT 0 CHECK (extensions >= 0),
  leased_at    timestamptz,
  closed_at    timestamptz,
  declined_by  text CHECK (declined_by IN ('household', 'landlord', 'fema')),
  -- The settings in force when the hold was placed (src/placement/policy.ts).
  policy       jsonb NOT NULL CHECK (jsonb_typeof(policy) = 'object' AND policy ->> 'version' IS NOT NULL),
  created_by   text NOT NULL CHECK (btrim(created_by) <> ''),
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (disaster_id, id),
  FOREIGN KEY (disaster_id, run_id, case_id, unit_id) REFERENCES match_results (disaster_id, run_id, case_id, unit_id),
  CHECK (expires_at > held_at),
  CHECK ((state IN ('held', 'leased')) = (closed_at IS NULL)),
  CHECK ((state = 'declined') = (declined_by IS NOT NULL)),
  CHECK (state NOT IN ('leased', 'ended') OR leased_at IS NOT NULL),
  CHECK (leased_at IS NULL OR state IN ('leased', 'ended', 'unit_withdrawn'))
);

-- A unit is set aside for one household at a time, and a household has one
-- unit at a time.
CREATE UNIQUE INDEX placements_one_open_per_unit ON placements (disaster_id, unit_id) WHERE state IN ('held', 'leased');
CREATE UNIQUE INDEX placements_one_open_per_household ON placements (disaster_id, case_id) WHERE state IN ('held', 'leased');
-- The pairs never to propose again.
CREATE INDEX placements_declined ON placements (disaster_id, case_id, unit_id) WHERE state = 'declined';
-- The holds that have run out.
CREATE INDEX placements_held_until ON placements (disaster_id, expires_at) WHERE state = 'held';

-- A placement moves forward only, and a closed one never changes.
CREATE FUNCTION placements_guard() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF OLD.closed_at IS NOT NULL THEN
    RAISE EXCEPTION 'placement % is closed (%) and cannot change', OLD.id, OLD.state USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NOT ((OLD.state = 'held' AND NEW.state IN ('held', 'leased', 'declined', 'released', 'expired', 'unit_withdrawn'))
       OR (OLD.state = 'leased' AND NEW.state IN ('ended', 'unit_withdrawn'))) THEN
    RAISE EXCEPTION 'placement % cannot go from % to %', OLD.id, OLD.state, NEW.state USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.state = 'held' AND NOT (NEW.expires_at > OLD.expires_at AND NEW.extensions = OLD.extensions + 1) THEN
    RAISE EXCEPTION 'placement %: a hold changes only by being extended', OLD.id USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.state <> 'held' AND (NEW.expires_at <> OLD.expires_at OR NEW.extensions <> OLD.extensions) THEN
    RAISE EXCEPTION 'placement %: the length of a hold does not change when it ends', OLD.id USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER placements_guard BEFORE UPDATE ON placements FOR EACH ROW EXECUTE FUNCTION placements_guard();
CREATE TRIGGER placements_no_delete BEFORE DELETE ON placements FOR EACH ROW EXECUTE FUNCTION refuse_change();
CREATE TRIGGER placements_no_truncate BEFORE TRUNCATE ON placements FOR EACH STATEMENT EXECUTE FUNCTION refuse_change();

-- 4. Everything that happened to a placement, in order.
CREATE TABLE placement_events (
  id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  disaster_id   uuid NOT NULL,
  placement_id  uuid NOT NULL,
  -- Null for the event that placed the hold. Equal to to_state for an extension.
  from_state    text,
  to_state      text NOT NULL,
  reason        text NOT NULL CHECK (btrim(reason) <> '' AND length(reason) <= 2000),
  actor         text NOT NULL CHECK (btrim(actor) <> ''),
  -- When it happened, by the clock of whoever did it.
  at            timestamptz NOT NULL,
  -- When the hold runs out after this event. Null once the hold has ended.
  expires_at    timestamptz,
  recorded_at   timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (disaster_id, placement_id) REFERENCES placements (disaster_id, id)
);
CREATE INDEX placement_events_placement ON placement_events (disaster_id, placement_id, id);
CREATE TRIGGER placement_events_no_change BEFORE UPDATE OR DELETE ON placement_events
  FOR EACH ROW EXECUTE FUNCTION refuse_change();
CREATE TRIGGER placement_events_no_truncate BEFORE TRUNCATE ON placement_events
  FOR EACH STATEMENT EXECUTE FUNCTION refuse_change();

-- 5. A unit and its open placement always agree. Checked when the transaction
--    ends, so the two may be changed in either order inside it.
--
--    The other direction is not enforced: a unit may be held or leased with no
--    placement. Units registered that way before this migration exist in test
--    data, and the registry can still be told to hold one directly.
CREATE FUNCTION placements_agree_with_unit() RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  found text;
  open_state text;
BEGIN
  IF TG_TABLE_NAME = 'placements' THEN
    -- Judge the row as it stands now, not as it stood when this was queued.
    SELECT p.state, u.status INTO open_state, found
      FROM placements p JOIN units u ON u.disaster_id = p.disaster_id AND u.id = p.unit_id
     WHERE p.id = NEW.id AND p.state IN ('held', 'leased');
    IF open_state IS NOT NULL AND found <> open_state THEN
      RAISE EXCEPTION 'placement % is % but its unit is %', NEW.id, open_state, found USING ERRCODE = 'check_violation';
    END IF;
  ELSE
    SELECT p.state, u.status INTO open_state, found
      FROM units u JOIN placements p ON p.disaster_id = u.disaster_id AND p.unit_id = u.id AND p.state IN ('held', 'leased')
     WHERE u.id = NEW.id;
    IF open_state IS NOT NULL AND found <> open_state THEN
      RAISE EXCEPTION 'unit % is % but a placement of it is %', NEW.id, found, open_state USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NULL;
END
$$;
CREATE CONSTRAINT TRIGGER placements_agree_with_unit AFTER INSERT OR UPDATE ON placements
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION placements_agree_with_unit();
CREATE CONSTRAINT TRIGGER units_agree_with_placement AFTER UPDATE OF status ON units
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION placements_agree_with_unit();

-- 6. Separation and rights, as for every other table.
ALTER TABLE placements ENABLE ROW LEVEL SECURITY;
CREATE POLICY placements_own_disaster ON placements TO dlth_app
  USING (disaster_id = current_disaster_id()) WITH CHECK (disaster_id = current_disaster_id());
ALTER TABLE placement_events ENABLE ROW LEVEL SECURITY;
CREATE POLICY placement_events_own_disaster ON placement_events TO dlth_app
  USING (disaster_id = current_disaster_id()) WITH CHECK (disaster_id = current_disaster_id());

GRANT SELECT, INSERT ON placements, placement_events TO dlth_app;
-- What a placement was made from never changes: the household, the unit, the
-- run, when the hold began and the settings it began under.
GRANT UPDATE (state, expires_at, extensions, leased_at, closed_at, declined_by) ON placements TO dlth_app;
