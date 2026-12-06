-- One master record per unit, worked out from every source record that carries it
-- (docs/design/sourcing-and-dedup.md, step 5).
--
-- Until now a unit was whatever its first source said, and a later source was
-- only noted as a link. From here on:
--
--   - every source record that carries a unit has a link, the first one included;
--   - each link holds what that source itself says about the unit, when it first
--     said it, when the source last offered the unit and when it last said the
--     unit was gone;
--   - the unit's values are worked out from its links by a fixed order of
--     priority per field, and the unit records which link each value came from.
--
-- The order of priority depends on what kind of source a record came from, so
-- every data source now says which it is.

-- 1. What kind of source this is, for priority and for counting sightings.
--
--    owner_entry      typed in by the owner or manager, or by a FEMA property finder
--    manager_sync     read from a manager's own software on the manager's account
--    mls              a multiple listing service feed
--    rental_data_api  a vendor's collection of listings, origin not stated
--
-- Sources registered before this are given the class that is trusted least
-- unless their kind already settles it. Nothing is lost by that: a feed set too
-- low is outranked, never wrongly believed. Whoever runs the system sets the
-- real class when a licence is on file.
ALTER TABLE data_sources ADD COLUMN source_class text;
UPDATE data_sources
   SET source_class = CASE WHEN kind IN ('landlord_entry', 'fema_property_finder') THEN 'owner_entry' ELSE 'rental_data_api' END;
ALTER TABLE data_sources
  ALTER COLUMN source_class SET NOT NULL,
  ADD CONSTRAINT data_sources_source_class_check
    CHECK (source_class IN ('owner_entry', 'manager_sync', 'mls', 'rental_data_api')),
  ADD CONSTRAINT data_sources_entry_class_check
    CHECK (kind NOT IN ('landlord_entry', 'fema_property_finder') OR source_class = 'owner_entry');

-- 2. What each link holds.
ALTER TABLE unit_sources
  -- What this source says about the unit, as of its latest record that was
  -- applied: the same facts a unit holds, and no more. Null only for a link
  -- made before this was kept; such a link says nothing until its source sends
  -- the record again.
  ADD COLUMN stated                jsonb CHECK (jsonb_typeof(stated) = 'object'),
  -- When the source first sent these values as they stand, and in which record.
  -- A record that repeats them changes neither.
  ADD COLUMN stated_at             timestamptz,
  ADD COLUMN stated_raw_record_id  uuid,
  -- The contact this source gave for the unit, if it gave one.
  ADD COLUMN landlord_id           uuid,
  -- When this source last offered the unit, and when it last said the unit was
  -- no longer on offer: the times its records were received.
  -- From here on first_seen_at is likewise the time the first record was
  -- received. On links made earlier it is the time the link was written.
  ADD COLUMN last_seen_active_at   timestamptz,
  ADD COLUMN last_said_gone_at     timestamptz,
  -- The source's present word: true if the last of its records to be applied
  -- offered the unit, false if it said the unit was gone. Kept apart from the
  -- two times because records are applied in the order they arrive, and two
  -- records can carry the same time. A link whose word is "gone" decides none
  -- of the unit's values.
  ADD COLUMN offered               boolean NOT NULL DEFAULT true,
  -- For a link made to a unit that already existed: the checks that were made
  -- before linking, with the values compared and the rules in force.
  ADD COLUMN linked_on             jsonb CHECK (jsonb_typeof(linked_on) = 'object'),
  ADD CONSTRAINT unit_sources_stated_together CHECK ((stated IS NULL) = (stated_at IS NULL)),
  ADD CONSTRAINT unit_sources_stated_record CHECK (stated_raw_record_id IS NULL OR stated IS NOT NULL),
  ADD FOREIGN KEY (disaster_id, landlord_id) REFERENCES landlords (disaster_id, id),
  -- Checked when the transaction ends: intake writes the link before the raw
  -- record's own row, because the row records the outcome and is written last.
  ADD CONSTRAINT unit_sources_stated_record_fkey
    FOREIGN KEY (disaster_id, stated_raw_record_id) REFERENCES raw_records (disaster_id, id) DEFERRABLE INITIALLY DEFERRED;

CREATE INDEX unit_sources_unit ON unit_sources (disaster_id, unit_id);

-- Links that already exist came from second and later sources. Their values
-- were never kept, so `stated` stays null. Their times come from the records.
-- Until now such a source saying "gone" was set aside and not told apart from
-- other records that were set aside, so these links are taken as still offered.
-- They decide nothing either way while `stated` is null.
UPDATE unit_sources l
   SET last_seen_active_at = coalesce(
         (SELECT max(r.received_at) FROM raw_records r
           WHERE r.disaster_id = l.disaster_id AND r.source_id = l.source_id AND r.source_ref = l.source_ref
             AND r.unit_id = l.unit_id AND r.outcome IN ('accepted', 'duplicate', 'updated')),
         l.first_seen_at);

-- The source each unit was registered from becomes a link like any other. What
-- it states is the unit as it stands, because until now that source alone
-- decided every value.
INSERT INTO unit_sources (disaster_id, unit_id, source_id, source_ref, first_seen_at, stated, stated_at, stated_raw_record_id,
                          landlord_id, last_seen_active_at, last_said_gone_at, offered)
SELECT u.disaster_id, u.id, u.source_id, u.source_ref, u.created_at,
       jsonb_build_object(
         'address', CASE WHEN u.address_line1 IS NULL THEN NULL ELSE jsonb_build_object(
           'line1', u.address_line1, 'unit', u.address_unit, 'city', u.city, 'state', u.state, 'postalCode', u.postal_code) END,
         'addressText', u.address_text,
         'bedrooms', u.bedrooms,
         'monthlyRentCents', u.monthly_rent_cents,
         'petsAllowed', to_jsonb(u.pets_allowed),
         'accessibility', u.accessibility,
         'propertyUse', u.property_use,
         'details', jsonb_build_object(
           'bathrooms', u.bathrooms, 'livingAreaSqft', u.living_area_sqft, 'availableFrom', u.available_from,
           'minLeaseMonths', u.min_lease_months, 'furnished', u.furnished, 'utilitiesIncluded', to_jsonb(u.utilities_included),
           'parkingSpaces', u.parking_spaces, 'floorLevel', u.floor_level, 'propertyType', u.property_type, 'yearBuilt', u.year_built)),
       coalesce(applied.received_at, u.created_at),
       applied.id,
       u.landlord_id,
       coalesce(seen.at, u.created_at),
       gone.at,
       NOT (gone.no IS NOT NULL AND gone.no > coalesce(seen.no, 0))
  FROM units u
  LEFT JOIN LATERAL (
    SELECT r.id, r.received_at FROM raw_records r
     WHERE r.disaster_id = u.disaster_id AND r.source_id = u.source_id AND r.source_ref = u.source_ref
       AND r.unit_id = u.id AND r.outcome IN ('accepted', 'updated')
     ORDER BY r.arrival_no DESC LIMIT 1) applied ON true
  LEFT JOIN LATERAL (
    SELECT max(r.received_at) AS at, max(r.arrival_no) AS no FROM raw_records r
     WHERE r.disaster_id = u.disaster_id AND r.source_id = u.source_id AND r.source_ref = u.source_ref
       AND r.unit_id = u.id AND r.outcome IN ('accepted', 'duplicate', 'updated')) seen ON true
  LEFT JOIN LATERAL (
    SELECT max(r.received_at) AS at, max(r.arrival_no) AS no FROM raw_records r
     WHERE r.disaster_id = u.disaster_id AND r.source_id = u.source_id AND r.source_ref = u.source_ref
       AND r.unit_id = u.id AND r.outcome = 'removed') gone ON true;

-- The links just written point at raw records, and that is checked when the
-- transaction ends. Check it now: a table cannot be altered while it has
-- checks waiting.
SET CONSTRAINTS unit_sources_stated_record_fkey IMMEDIATE;

ALTER TABLE unit_sources ALTER COLUMN last_seen_active_at SET NOT NULL;

-- 3. Where each of a unit's values came from: for each field, the link whose
--    statement is in use, the record that carried it and when it was received.
--    A field nobody states has no entry. Accessibility is kept per feature
--    ("accessibility.ramp"), because each feature is decided separately.
ALTER TABLE units
  ADD COLUMN value_origins jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(value_origins) = 'object');

-- Until now every value came from the source that registered the unit. An
-- inspection finding is the one exception: no source record can state one, so
-- it is given no origin here.
UPDATE units u
   SET value_origins = coalesce((
         SELECT jsonb_object_agg(f.field, jsonb_build_object(
                  'sourceId', l.source_id, 'sourceRef', l.source_ref, 'rawRecordId', l.stated_raw_record_id,
                  'at', to_char(l.stated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')))
           FROM unit_sources l,
                LATERAL (
                  SELECT v.field FROM (VALUES
                    ('addressText', true), ('bedrooms', true), ('monthlyRentCents', true), ('petsAllowed', true), ('propertyUse', true),
                    ('landlordId', u.landlord_id IS NOT NULL), ('bathrooms', u.bathrooms IS NOT NULL),
                    ('livingAreaSqft', u.living_area_sqft IS NOT NULL), ('availableFrom', u.available_from IS NOT NULL),
                    ('minLeaseMonths', u.min_lease_months IS NOT NULL), ('furnished', u.furnished IS NOT NULL),
                    ('utilitiesIncluded', u.utilities_included IS NOT NULL), ('parkingSpaces', u.parking_spaces IS NOT NULL),
                    ('floorLevel', u.floor_level IS NOT NULL), ('propertyType', u.property_type IS NOT NULL),
                    ('yearBuilt', u.year_built IS NOT NULL)) AS v(field, held)
                   WHERE v.held
                  UNION ALL
                  SELECT 'accessibility.' || a.key FROM jsonb_each(u.accessibility) a WHERE a.value ->> 'evidence' <> 'inspected'
                ) f
          WHERE l.disaster_id = u.disaster_id AND l.unit_id = u.id AND l.source_id = u.source_id AND l.source_ref = u.source_ref), '{}');

-- The application may now bring a link up to date. It still cannot move a link
-- to another unit, change who it belongs to, or rewrite what was checked when
-- it was made.
GRANT UPDATE (stated, stated_at, stated_raw_record_id, landlord_id, last_seen_active_at, last_said_gone_at, offered) ON unit_sources TO dlth_app;
