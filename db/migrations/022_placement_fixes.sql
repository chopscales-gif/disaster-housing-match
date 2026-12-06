-- Placements, second part: what migration 021 left open
-- (src/placement/README.md).
--
--   1. A second staff role, caseworker, for the people who place holds. A
--      reviewer decides what enters the inventory; a caseworker decides which
--      household a unit is held for. One person may hold both.
--   2. A name for a household that is not its case ID, for the screen's
--      addresses, so a case ID never appears in an address, a browser's
--      history or a proxy's log.
--   3. Taking back a closed placement's effect on matching. A decline keeps
--      the pair from ever being proposed again, and so does a hold that ran
--      out unanswered often enough. Until now neither could be undone.
--   4. A unit that is held or leased must have a placement saying for whom.
--      Migration 021 enforced only the other direction.

-- 1. The caseworker role.
ALTER TABLE staff_grants DROP CONSTRAINT staff_grants_role_check;
ALTER TABLE staff_grants ADD CONSTRAINT staff_grants_role_check CHECK (role IN ('reviewer', 'caseworker'));

-- 2. A household's name in addresses. Random, and says nothing about the household.
ALTER TABLE households ADD COLUMN ref uuid NOT NULL DEFAULT gen_random_uuid();
ALTER TABLE households ADD CONSTRAINT households_ref_key UNIQUE (disaster_id, ref);
-- It never changes: a link to a household that someone kept must go on meaning that household.
CREATE FUNCTION households_keep_ref() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.ref IS DISTINCT FROM OLD.ref THEN
    RAISE EXCEPTION 'a household''s ref does not change' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER households_keep_ref BEFORE UPDATE ON households FOR EACH ROW EXECUTE FUNCTION households_keep_ref();

-- 3. A person's word that a declined or expired placement no longer counts
--    against its pair. The placement itself is closed and never changes; this
--    is a separate fact about it, recorded once and never removed.
CREATE TABLE placement_clearances (
  placement_id  uuid PRIMARY KEY,
  disaster_id   uuid NOT NULL,
  reason        text NOT NULL CHECK (btrim(reason) <> '' AND length(reason) <= 2000),
  actor         text NOT NULL CHECK (btrim(actor) <> ''),
  -- When it was decided, by the clock of whoever decided it.
  at            timestamptz NOT NULL,
  recorded_at   timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (disaster_id, placement_id) REFERENCES placements (disaster_id, id)
);
CREATE FUNCTION placement_clearances_guard() RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  found text;
BEGIN
  SELECT state INTO found FROM placements WHERE id = NEW.placement_id AND disaster_id = NEW.disaster_id;
  IF found IS NULL OR found NOT IN ('declined', 'expired') THEN
    RAISE EXCEPTION 'placement % is % and has nothing to take back', NEW.placement_id, coalesce(found, 'not there') USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER placement_clearances_guard BEFORE INSERT ON placement_clearances
  FOR EACH ROW EXECUTE FUNCTION placement_clearances_guard();
CREATE TRIGGER placement_clearances_no_change BEFORE UPDATE OR DELETE ON placement_clearances
  FOR EACH ROW EXECUTE FUNCTION refuse_change();
CREATE TRIGGER placement_clearances_no_truncate BEFORE TRUNCATE ON placement_clearances
  FOR EACH STATEMENT EXECUTE FUNCTION refuse_change();

ALTER TABLE placement_clearances ENABLE ROW LEVEL SECURITY;
CREATE POLICY placement_clearances_own_disaster ON placement_clearances TO dlth_app
  USING (disaster_id = current_disaster_id()) WITH CHECK (disaster_id = current_disaster_id());
GRANT SELECT, INSERT ON placement_clearances TO dlth_app;

-- 4. A unit and its placement agree in both directions. A unit that is held or
--    leased with no placement is set aside for nobody: no hold runs out on it
--    and nothing ever puts it back on offer.
DO $$
DECLARE
  orphans integer;
BEGIN
  SELECT count(*) INTO orphans
    FROM units u
   WHERE u.status IN ('held', 'leased')
     AND NOT EXISTS (SELECT FROM placements p WHERE p.disaster_id = u.disaster_id AND p.unit_id = u.id AND p.state = u.status);
  IF orphans > 0 THEN
    RAISE EXCEPTION '% unit(s) are held or leased with no placement. Make each available or withdrawn, or record its placement, then run this migration again.', orphans;
  END IF;
END
$$;

CREATE OR REPLACE FUNCTION placements_agree_with_unit() RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  target uuid;
  unit_status text;
  open_state text;
BEGIN
  -- Judge the unit and its placement as they stand now, when the transaction
  -- ends, not as they stood when this was queued.
  -- Two statements, not one CASE: a row of one table has no field of the other's.
  IF TG_TABLE_NAME = 'placements' THEN
    target := NEW.unit_id;
  ELSE
    target := NEW.id;
  END IF;
  SELECT status INTO unit_status FROM units WHERE id = target;
  SELECT state INTO open_state FROM placements WHERE unit_id = target AND state IN ('held', 'leased');
  IF open_state IS NOT NULL AND unit_status IS DISTINCT FROM open_state THEN
    RAISE EXCEPTION 'unit % is % but a placement of it is %', target, unit_status, open_state USING ERRCODE = 'check_violation';
  END IF;
  IF open_state IS NULL AND unit_status IN ('held', 'leased') THEN
    RAISE EXCEPTION 'unit % is % and no placement says for which household', target, unit_status USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END
$$;
-- A unit may not begin held or leased either.
DROP TRIGGER units_agree_with_placement ON units;
CREATE CONSTRAINT TRIGGER units_agree_with_placement AFTER INSERT OR UPDATE OF status ON units
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION placements_agree_with_unit();
