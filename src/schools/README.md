# Schools

Tells staff when a proposed unit is in a different school district from a household's school. Built 2026-11-24 for Utah. Synthetic data only.

## Why districts and not attendance zones

The request was school attendance zones. We built school districts instead, for two reasons.

1. **No current attendance-zone data exists.**
   - The only national collection is the NCES School Attendance Boundary Survey. It covers school years 2013-14 and 2015-16 only. NCES calls it "an experimental survey" and limits its use to research: the boundaries must be confirmed with each district (https://nces.ed.gov/programs/edge/sabs).
   - Utah publishes no statewide attendance zones. The Utah Geospatial Resource Center publishes districts and school locations; zones would have to come from each of the 41 districts.
2. **The law makes the school a child already attends matter more than the zone.**
   - Under the McKinney-Vento Act, a child who lacks a fixed, regular and adequate home stays at their school of origin unless that is against their best interest. Staying is presumed best, and the parent's wishes come first (42 U.S.C. 11432(g)(3)(A) and (B)).
   - Transport to that school is provided on the parent's request. When the family lives in another district, the two districts agree how to share its cost, or share it equally (42 U.S.C. 11432(g)(1)(J)(iii)(II)).
   - So a unit outside the school's zone does not take a child from their school. A unit in another district means two districts must arrange transport, and the family and both districts' homeless education liaisons should know before placement.

Whether a child in FEMA-provided housing is covered by McKinney-Vento is the school district's decision, case by case. The Education Department's guidance says so for children displaced by disasters, and does not mention FEMA housing (Non-Regulatory Guidance, 2016, updated 2018, question F-5). The flag therefore says a child "may be able to" stay, never that they can.

## How a run uses it

1. The matching policy says `checkSchoolDistricts: true` (`src/domain/policy.ts`). Without it, school districts are not looked at.
2. Before the run, for each household with a key place of kind `school`, the districts of the school and of every unit the household qualifies for are looked up (`schoolDistrictsFor` in `districts.ts`). Nothing else is looked up.
3. When a unit is proposed, the engine compares the districts (`schoolDistrictFlags` in `src/matching/schools.ts`). It raises one of two flags:
   - `school_in_other_district` names both districts and the statute, and asks staff to tell the family and both liaisons.
   - `school_district_not_known` means the unit or the school lies in no district the loaded boundaries hold, for example a state not loaded.
4. The flags never block a match and never change which unit is proposed. Distance or drive time to the school already counts in the ranking, like any key place.
5. The districts, and the files they came from with their SHA-256, are kept with the run (`match_runs.inputs.schools`), so the run is reproduced exactly without the boundaries.

Where a state has separate elementary and secondary districts, a unit that differs in either is flagged. The household record holds no grades, so the engine cannot tell which one matters for the child.

## The data

- **Census TIGER/Line 2026 school districts.** These are the boundaries for school year 2025-26, the same ones NCES publishes as EDGE SY 2025-26. Federal data, public domain. Each district's GEOID is its NCES agency number.
- **Utah:** `tl_2026_49_unsd.zip`, 1,873,331 bytes, SHA-256 `d57fadf1e03a6e231ca695fed5572e7a4aab2c0702652eb306a6170f5ebec889`. It holds 41 unified districts. Utah has no separate elementary or secondary districts, so the Census Bureau publishes no file for them.
- **Load:** `bash scripts/schools/load-districts.sh <empty directory> [state FIPS ...]`. This loads schema `school_districts` in the geocoder database. Every state's three kinds are asked for; a kind a state does not have is skipped and reported.
- **Staff screen:** `npm run review:serve -- ... --check-school-districts`, with `GEOCODER_DATABASE_URL` set. The screen refuses to start if no boundaries are loaded.

## Checked

- The Utah State Capitol lies in Salt Lake City School District, and West Valley City in Granite School District. Las Vegas lies in none loaded.
- A synthetic household whose child attends school near the University of Utah was proposed a unit in West Valley City. The unit was flagged as being in Granite, with the school in Salt Lake City. The run was then reproduced from what was kept (`test/integration/school-districts.test.ts`, which skips when Utah is not loaded).

## What is not built

- **Attendance zones,** for the reasons above. If FEMA wants them for a disaster, they would come from that disaster's districts, one by one. Each must be dated and confirmed with the district, because zones change from year to year.
- **Charter schools.** A charter school is its own district (local education agency), but the flag places it in the district its building sits in. Telling them apart needs the school itself, not just its location: the NCES school directory, or Utah's school list with its agency numbers. Until then, staff should check when the school is a charter.
- **The school's own name.** The household's key place is a location, not a named school. The flag names districts only.
- **States other than Utah.** Loading another state is one command.
- **District boundary changes during a disaster.** Utah certifies changes under Utah Code 53G-3-203. The loaded files are those of the Census Bureau's 2026 release.
