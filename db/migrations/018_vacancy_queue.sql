-- The order of the vacancy confirmation queue
-- (docs/design/sourcing-and-dedup.md, section 4 "Vacancy signal").
--
-- Until now a vacancy request said who to ask and nothing about why or how
-- soon. Whatever sends requests, and any person working them by phone, could
-- not tell a unit a source has said is gone from one whose confirmation is
-- merely getting old. From here on each request keeps:
--
--   - why the landlord is being asked;
--   - how many independent kinds of source were showing the unit on offer
--     when the request was made. Sources are grouped by where a listing comes
--     from: the owner or manager directly (owner entry, manager sync), or an
--     MLS. Two sources in one group are one sighting. A rental-data API never
--     counts, because it does not say where its listings come from. So the
--     count is 0, 1 or 2.
--
-- The queue is read in this order: units a source has said are gone, then
-- more independent sightings before fewer, then older requests first
-- (src/intake/vacancy.ts listOpenRequests).

ALTER TABLE vacancy_requests
  -- said_gone            a source said the unit is gone and nobody entitled to
  --                      has answered: ask at once
  -- never_confirmed      the unit has no vacancy confirmation
  -- confirmation_ageing  the last confirmation is getting old
  ADD COLUMN asked_because text
    CHECK (asked_because IN ('said_gone', 'never_confirmed', 'confirmation_ageing')),
  ADD COLUMN independent_sightings smallint
    CHECK (independent_sightings BETWEEN 0 AND 2),
  ADD CONSTRAINT vacancy_requests_queue_together
    CHECK ((asked_because IS NULL) = (independent_sightings IS NULL));

-- Requests made before this migration say neither, and the table is
-- append-only, so they stay that way. Every request from here on must say
-- both: NOT VALID leaves the old rows alone and checks each new one.
ALTER TABLE vacancy_requests
  ADD CONSTRAINT vacancy_requests_queue_recorded
    CHECK (asked_because IS NOT NULL AND independent_sightings IS NOT NULL) NOT VALID;

CREATE INDEX vacancy_requests_queue ON vacancy_requests (disaster_id, expires_at);
