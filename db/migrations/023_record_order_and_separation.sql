-- Two things intake and review could not do until now
-- (src/intake/README.md, src/review/README.md).
--
--   1. Tell an older record from a newer one. Records were applied in the
--      order they arrived, so a record a source sent late, or sent twice,
--      was applied over a newer one. A record now keeps the time its source
--      says it last changed it, where the source says so, and intake does not
--      apply a record that is older by that time than one already received
--      under the same identifier.
--   2. Undo a wrong merge. A record joined to a unit it is not could never be
--      taken off it: nothing could remove a link. A reviewer can now separate
--      a joined record from a unit. What the link held is kept, the unit is
--      worked out again without it, and the pair is remembered as different
--      units so that intake does not join them again.

-- 1. When the source says it last changed the record. Null for a source that
--    does not say, for a record that could not be read, for a time that was
--    not believed (later than the moment the record was received), and for
--    every record stored before this migration.
ALTER TABLE raw_records ADD COLUMN source_modified_at timestamptz;

-- 2. A link that a reviewer took off a unit. Append-only. `link` is the row
--    of unit_sources exactly as it stood, so nothing the link held is lost.
--    The reviewer's reason is on the decision that names this row.
CREATE TABLE unit_source_separations (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  disaster_id  uuid NOT NULL REFERENCES disasters (id),
  unit_id      uuid NOT NULL,
  source_id    uuid NOT NULL REFERENCES data_sources (id),
  source_ref   text NOT NULL,
  link         jsonb NOT NULL CHECK (jsonb_typeof(link) = 'object'),
  actor        text NOT NULL CHECK (btrim(actor) <> ''),
  decided_at   timestamptz NOT NULL DEFAULT now(),
  -- The transaction that wrote the row. A link can be removed only by the
  -- transaction that recorded its separation (see unit_sources_guard_delete).
  xact         xid8 NOT NULL DEFAULT pg_current_xact_id(),
  UNIQUE (disaster_id, id),
  FOREIGN KEY (disaster_id, unit_id) REFERENCES units (disaster_id, id)
);
CREATE INDEX unit_source_separations_unit ON unit_source_separations (disaster_id, unit_id);

CREATE TRIGGER unit_source_separations_no_change BEFORE UPDATE OR DELETE ON unit_source_separations
  FOR EACH ROW EXECUTE FUNCTION refuse_change();
CREATE TRIGGER unit_source_separations_no_truncate BEFORE TRUNCATE ON unit_source_separations
  FOR EACH STATEMENT EXECUTE FUNCTION refuse_change();

ALTER TABLE unit_source_separations ENABLE ROW LEVEL SECURITY;
CREATE POLICY unit_source_separations_own_disaster ON unit_source_separations TO dlth_app
  USING (disaster_id = current_disaster_id()) WITH CHECK (disaster_id = current_disaster_id());
-- Read only. A row is written by separate_unit_source() below and by nothing else.
GRANT SELECT ON unit_source_separations TO dlth_app;

-- 3. Removing a link. Nobody, the owner included, removes a link unless it is
--    not the one its unit was registered from and the same transaction
--    recorded the separation. The record a unit was registered from is the
--    unit: its address and location are the unit's, so it is never removed.
CREATE FUNCTION unit_sources_guard_delete() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM units u
              WHERE u.disaster_id = OLD.disaster_id AND u.id = OLD.unit_id
                AND u.source_id = OLD.source_id AND u.source_ref = OLD.source_ref) THEN
    RAISE EXCEPTION 'unit % was registered from this record; its link is never removed', OLD.unit_id USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM unit_source_separations p
                  WHERE p.disaster_id = OLD.disaster_id AND p.unit_id = OLD.unit_id
                    AND p.source_id = OLD.source_id AND p.source_ref = OLD.source_ref
                    AND p.xact = pg_current_xact_id() AND p.decided_at = now()) THEN
    RAISE EXCEPTION 'a link is removed only together with the record of its separation' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN OLD;
END
$$;
CREATE TRIGGER unit_sources_guard_delete BEFORE DELETE ON unit_sources
  FOR EACH ROW EXECUTE FUNCTION unit_sources_guard_delete();
CREATE TRIGGER unit_sources_no_truncate BEFORE TRUNCATE ON unit_sources
  FOR EACH STATEMENT EXECUTE FUNCTION refuse_change();

-- The application role still has no right to delete from any table. It takes
-- a link off a unit through this function, which runs with the owner's rights
-- and does exactly one thing: keeps the link as it stood, then removes it.
-- It works only inside the caller's own disaster.
CREATE FUNCTION separate_unit_source(p_unit uuid, p_source uuid, p_ref text, p_actor text) RETURNS bigint
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  disaster uuid := public.current_disaster_id();
  separation bigint;
BEGIN
  IF disaster IS NULL THEN
    RAISE EXCEPTION 'no disaster is set for this transaction' USING ERRCODE = 'insufficient_privilege';
  END IF;
  INSERT INTO public.unit_source_separations (disaster_id, unit_id, source_id, source_ref, link, actor)
  SELECT l.disaster_id, l.unit_id, l.source_id, l.source_ref, to_jsonb(l), p_actor
    FROM public.unit_sources l
   WHERE l.disaster_id = disaster AND l.unit_id = p_unit AND l.source_id = p_source AND l.source_ref = p_ref
     FOR UPDATE
  RETURNING id INTO separation;
  IF separation IS NULL THEN
    RAISE EXCEPTION 'that record is not linked to unit % in this disaster', p_unit USING ERRCODE = 'no_data_found';
  END IF;
  DELETE FROM public.unit_sources l
   WHERE l.disaster_id = disaster AND l.unit_id = p_unit AND l.source_id = p_source AND l.source_ref = p_ref;
  RETURN separation;
END
$$;
REVOKE ALL ON FUNCTION separate_unit_source(uuid, uuid, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION separate_unit_source(uuid, uuid, text, text) TO dlth_app;

-- 4. One more decision:
--   separated  a record that had been joined to a unit was taken off it, with
--              the reason. It names the unit and the separation, and the
--              record intake wrote when the separated record was run again,
--              if it could be run.
ALTER TABLE review_decisions
  ADD COLUMN separation_id bigint,
  ADD FOREIGN KEY (disaster_id, separation_id) REFERENCES unit_source_separations (disaster_id, id);
CREATE UNIQUE INDEX review_decisions_once_per_separation ON review_decisions (separation_id) WHERE separation_id IS NOT NULL;

ALTER TABLE review_decisions
  DROP CONSTRAINT review_decisions_decision_check,
  DROP CONSTRAINT review_decisions_shape_check,
  ADD CONSTRAINT review_decisions_decision_check
    CHECK (decision IN ('closed', 'retried', 'program_fit', 'placed', 'relisted', 'same_unit', 'different_unit', 'restored', 'separated')),
  ADD CONSTRAINT review_decisions_shape_check CHECK (
    (decision = 'closed'
       AND raw_record_id IS NOT NULL AND result_raw_record_id IS NULL AND unit_id IS NULL
       AND program_fit_from IS NULL AND program_fit_to IS NULL AND note IS NOT NULL
       AND placed_lat IS NULL AND placed_lon IS NULL AND placed_evidence IS NULL AND separation_id IS NULL)
    OR
    (decision = 'retried'
       AND raw_record_id IS NOT NULL AND result_raw_record_id IS NOT NULL AND result_raw_record_id <> raw_record_id
       AND unit_id IS NULL AND program_fit_from IS NULL AND program_fit_to IS NULL
       AND placed_lat IS NULL AND placed_lon IS NULL AND placed_evidence IS NULL AND separation_id IS NULL)
    OR
    (decision = 'program_fit'
       AND raw_record_id IS NULL AND result_raw_record_id IS NULL AND unit_id IS NOT NULL
       AND program_fit_from IS NOT NULL AND program_fit_to IS NOT NULL AND program_fit_from <> program_fit_to
       AND note IS NOT NULL
       AND placed_lat IS NULL AND placed_lon IS NULL AND placed_evidence IS NULL AND separation_id IS NULL)
    OR
    (decision = 'placed'
       AND raw_record_id IS NOT NULL AND result_raw_record_id IS NOT NULL AND result_raw_record_id <> raw_record_id
       AND unit_id IS NULL AND program_fit_from IS NULL AND program_fit_to IS NULL AND note IS NOT NULL
       AND placed_lat IS NOT NULL AND placed_lon IS NOT NULL AND placed_evidence IS NOT NULL AND separation_id IS NULL)
    OR
    (decision IN ('relisted', 'same_unit')
       AND raw_record_id IS NOT NULL AND result_raw_record_id IS NOT NULL AND result_raw_record_id <> raw_record_id
       AND unit_id IS NOT NULL AND program_fit_from IS NULL AND program_fit_to IS NULL AND note IS NOT NULL
       AND placed_lat IS NULL AND placed_lon IS NULL AND placed_evidence IS NULL AND separation_id IS NULL)
    OR
    (decision = 'different_unit'
       AND raw_record_id IS NOT NULL AND result_raw_record_id IS NOT NULL AND result_raw_record_id <> raw_record_id
       AND unit_id IS NULL AND program_fit_from IS NULL AND program_fit_to IS NULL AND note IS NOT NULL
       AND placed_lat IS NULL AND placed_lon IS NULL AND placed_evidence IS NULL AND separation_id IS NULL)
    OR
    (decision = 'restored'
       AND raw_record_id IS NULL AND result_raw_record_id IS NULL AND unit_id IS NOT NULL
       AND program_fit_from IS NULL AND program_fit_to IS NULL AND note IS NOT NULL
       AND placed_lat IS NULL AND placed_lon IS NULL AND placed_evidence IS NULL AND separation_id IS NULL)
    OR
    (decision = 'separated'
       AND raw_record_id IS NULL AND unit_id IS NOT NULL AND separation_id IS NOT NULL
       AND program_fit_from IS NULL AND program_fit_to IS NULL AND note IS NOT NULL
       AND placed_lat IS NULL AND placed_lon IS NULL AND placed_evidence IS NULL)
  );

-- A separation remembers the pair as different units (unit_distinctions), so
-- that intake never joins them again. For those rows raw_record_id is the
-- record the link last spoke through, not a rejected record a reviewer decided.
