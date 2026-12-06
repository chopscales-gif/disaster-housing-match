-- A case ID names one household in a disaster however its letters are
-- written. The staff screen's registration page (src/placement/screen/
-- register.ts) refused "SYN-2026-000101" a second time but took
-- "syn-2026-000101" as a new household, so one family could hold two units.
-- The key already on households (disaster_id, case_id) stays; this one is on
-- the case ID with its letters made capitals and the spaces at either end
-- taken off, so the database refuses the second spelling whoever sends it.
CREATE UNIQUE INDEX households_case_id_any_case ON households (disaster_id, upper(btrim(case_id)));
