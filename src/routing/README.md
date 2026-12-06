# Routing

Drive times for matching, from an OSRM routing service built from OpenStreetMap road data. Built 2026-11-24 for Utah only. The user decided to build it ahead of FEMA's answer on distance or travel time (FEMA question 6).

## How a drive-time run works

1. The matching policy says `travel: 'drive_time'` (`src/domain/policy.ts`). Straight-line distance stays the default.
2. Before the run, the engine lists every household and unit pair that meets every requirement (`pairsNeedingTimes` in `src/matching/engine.ts`).
3. For each key place a household depends on (an anchor the policy weights above zero), the routing service is asked the drive time to each of the household's qualifying units (`driveTimesFor` in `drive-times.ts`, OSRM's table service, up to 999 units a request).
4. The engine scores each pair by the weighted average drive time, in seconds, instead of straight-line meters. Each accessibility feature a household did not ask for counts as `unneededAccessibilityFeatureSeconds` (150 by default on the staff screen) instead of 2,000 meters.
5. A unit with no road route from a key place the household depends on is not proposed; the run counts it under `no_route`.
6. The times, and what gave them (engine, profile, road data and its SHA-256), are kept with the run (`match_runs.inputs.drive`), so the run can be reproduced exactly without the service.

The engine stays pure: it is handed the times and never calls the service.

## The service

- **Engine:** OSRM v26.11.0 (released 2026-11-01), the image pinned by digest in `docker-compose.yml` and `scripts/routing/prepare.sh`. Car profile (the engine's own `car.lua`), multi-level Dijkstra.
- **Data:** the OpenStreetMap Utah extract from Geofabrik, (c) OpenStreetMap contributors, under the Open Database Licence (ODbL 1.0). Anything shown or published from it must say so. Each build writes the file's address, date, size and SHA-256 to `data/osrm/SOURCE.txt`. `data/osrm/` is not committed (760 MB).
- **Build:** `bash scripts/routing/prepare.sh`, then `docker compose --profile routing up -d routing`. It listens on 127.0.0.1:54500.
- **Staff screen:** `npm run review:serve -- ... --travel drive_time [--routing-url http://127.0.0.1:54500]`. The screen refuses to start with a drive-time policy and no service.

## Checked

From the Utah State Capitol to Salt Lake City International Airport: 14.5 km, 21 minutes by the service's car profile. A run on a synthetic Salt Lake disaster proposed the unit nearer by road, kept the times, and was reproduced exactly from what was kept (`test/integration/routing.test.ts`, which skips when the service is not running).

## What is not built

- **Any state but Utah.** Each state is another extract and build.
- **Traffic, time of day, transit, walking.** The car profile's speeds are free-flow and conservative; real trips can be faster or slower.
- **Roads closed by the disaster.** The road data is OpenStreetMap's as of the extract date. A closed bridge is still a route until the data is rebuilt from an extract that shows it closed.
- **The caseworker's shortlist by drive time** (`rankUnitsForHousehold` still ranks in a straight line).
- **School attendance zones.** No current data exists. A unit in a different school district from a household's school is flagged instead (`src/schools/README.md`).
