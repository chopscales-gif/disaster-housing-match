# Disaster housing match

[![checks](https://github.com/chopscales-gif/disaster-housing-match/actions/workflows/ci.yml/badge.svg)](https://github.com/chopscales-gif/disaster-housing-match/actions/workflows/ci.yml)

A working system for finding temporary homes for households displaced by a disaster. Owners and property managers offer homes; the system checks each one (map location, HUD rent limits, program fit, duplicates across sources); reviewers decide what it cannot; caseworkers register displaced households, and the system proposes the best home for each by priority, needs and drive time. A person makes every decision that matters, and every decision is recorded under their name.

It models FEMA's Direct Lease temporary housing program, and was built in response to FEMA's public 2026 request for information on modernizing how Direct Lease housing is found. **It is a portfolio project: not affiliated with, endorsed by, or used by FEMA.** All data in it is synthetic.

![The caseworker's board: proposals, holds and leases](docs/walkthrough/images/08-caseworker-board.png)

**[Try the live demo](https://disaster-housing-match.vercel.app)**: your own private copy of a made-up flood, every screen, no sign-up. Or **[read the walkthrough with screenshots](docs/walkthrough/README.md)**: a home from a landlord's offer to a family's lease.

Built by [Hayden Huelskamp](https://haydenhuelskamp.com).

## Try it

Needs Node 22 and Docker.

```
npm ci
npm run db:up        # PostgreSQL 17 + PostGIS in Docker, on localhost:54417
npm run showcase     # every screen, with a made-up disaster already under way
```

The showcase prints the address of each screen. Sign-in is a local stand-in that asks you to choose who you are: a reviewer, a caseworker, an owner or the administrator. Nothing leaves your machine.

Without a database:

```
npm test             # the matching engine and every pure module
npm run demo         # 1,300 synthetic households against 1,500 synthetic units
```

With the database: `npm run test:integration` (intake, registry, review, placements, screens, sign-in, against throwaway databases).

Address lookup from Census street data (about 1.3 GB for Utah) and drive times from OpenStreetMap are optional extras, loaded by `scripts/geocoder/load-tiger.sh` and `scripts/routing/prepare.sh`; their tests are skipped until they are loaded.

### The hosted demo

The live demo is the same code as a Vercel function on a Neon PostgreSQL database (`src/demo/`): each visitor gets a seeded copy of their own, walled off from the others by the same per-disaster rules as real disasters; sign-in is a no-password chooser; every page says it is a demo and not FEMA; and every copy is cleared nightly. `npm run demo:serve` runs the same thing on your machine. `scripts/demo/setup-hosted.ts` sets up a Neon database and the Vercel settings once, printing no secret. On the hosted copy distance is measured in a straight line: the drive-time service does not run on Vercel. The demo is dressed as a made-up program, Wasatch Emergency Housing, modelled on FEMA's Direct Lease program; a seat bar at the top switches between the caseworker, reviewer, owner, property manager and administrator.

## What is in it

- **Intake from four kinds of source**: an owner screen with a form and a spreadsheet upload, an API for property managers' software, and licensed MLS feeds (RESO Web API). Every record goes through the same checks, and a home offered by several sources becomes one unit whose every value records where it came from.
- **A review queue** for whatever intake cannot be sure of: an address the map data cannot place, a home that may already be listed, a property whose program fit is unclear. Intake never guesses.
- **Matching**: eleven eligibility rules, priority order, and a minimum-cost assignment of homes to households by drive time to each household's key places (damaged home, school, work, medical care), keeping accessible homes for those who need them. Every proposal explains itself and is reproducible from what was stored.
- **Placements**: holds that run out, extensions, declines, leases and lease ends, all checked against the latest match and enforced by the database.
- **A caseworker's own families**: each caseworker works one family at a time, seeing the home proposed for it, every other home that fits and whose it is, and can open any home to look at it without holding it. They can ask to be told when a new home fits a family within a chosen distance; it shows on their Alerts tab. The match underneath still shares homes out among every waiting family together, so priority counts and no home is proposed twice.
- **Staff sign-in** through OpenID Connect, with per-disaster roles given and taken away on an administrator screen.
- **Data protection**: row-level security per disaster, separate database logins per screen, append-only history and an audit log of every decision. No survivor name or contact detail is ever stored.

## How it was tested

- **More than 1,200 automated tests**, run on every push: unit tests, and integration tests against a real PostgreSQL/PostGIS database.
- **A combinations sweep** of the matching rules: every setting alone, every pair, and full combinations where rules interact (660 policies, about a million household and unit pairs), each checked against an independent re-implementation written only for testing. And every sequence of up to four placement actions, about 140,000, each checked for a consistent state.
- **A role-played disaster.** Separate agents played the caseworker, displaced survivors interviewed in character, landlords, a property manager, the MLS, a reviewer and an administrator, each on its own complete copy of the system; others attacked it as careless and hostile users. Every problem found was fixed, given a test, and re-checked on a fresh copy.
- **Accessibility**: automated WCAG 2.2 AA scans of every page state at desktop and phone width, with no failures. Not yet a full Section 508 test: no person has used it with a screen reader.
- **Supply chain**: dependency audit and signatures, a vulnerability scan, a secret scan of the whole history and a software bill of materials on every push (`docs/security/README.md`).

What it does not do, and every value it had to choose without FEMA's guidance, with how each can be wrong: [`docs/ASSUMPTIONS.md`](docs/ASSUMPTIONS.md).

## Built with

TypeScript on Node.js; PostgreSQL 17 with PostGIS; the PostGIS geocoder over US Census TIGER/Line street data; OSRM over OpenStreetMap for drive times; HUD Fair Market Rents; Census school district boundaries; MapLibre GL JS over a self-hosted Protomaps basemap; OpenID Connect (openid-client); Vitest; oxlint; Docker; GitHub Actions.

## Repository layout

| Path | What it is |
|---|---|
| `src/feeds/` | Fetches a licensed RESO Web API feed into intake on a schedule, and runs the drop-out comparison after each run. A stand-in feed for development. Has its own `README.md`. |
| `src/intake/` | Gets listings from each source into the registry: adapters, geocoding, duplicate detection, rent limit lookup, program fit, vacancy checks. Has its own `README.md`. |
| `src/domain/` | Types, the matching policy and its defaults, unit status rules. |
| `src/matching/` | The engine. Pure functions, no database or network. `eligibility.ts` decides whether a unit may be offered and why. `ranking.ts` scores distance. `assignment.ts` places households by priority. `engine.ts` ties them together. |
| `src/placement/` | Holding a proposed unit for a household, and what becomes of the hold: extended, leased, declined, released, expired. Closing a household. Has its own `README.md`. |
| `src/admin/` | The administrator screen: gives and takes away the reviewer and caseworker roles, on a database role that reads no housing data. Has its own `README.md`. |
| `src/owner/` | The owner screen: an owner or manager signs in, offers a unit, changes it, confirms it is still available or withdraws it, each as a record through intake. Has its own `README.md`. |
| `src/manager/` | For managers with many units: keys for the manager API, and the API itself (a spreadsheet upload is on the owner screen). Has its own `README.md`. |
| `src/messaging/` | Sends vacancy requests to landlords by email or text (a stand-in that writes to a file; nothing is sent) and takes their answers on a one-time link. Has its own `README.md`. |
| `src/routing/` | Drive times for matching from an OSRM service built from OpenStreetMap Utah data; worked out before a run for qualifying pairs only, and kept with the run. Has its own `README.md`. |
| `src/schools/` | Looks up the school districts of units and of households' schools from Census boundaries before a run, so a proposal in a different district from a household's school is flagged. Utah loaded. Has its own `README.md`. |
| `src/review/` | The review queue and the staff screen: a person closes or re-runs rejected records and sets program fit for units no rule could classify. The same screen serves the caseworker's placement pages. Staff sign in through an identity provider (`src/auth/README.md`). Has its own `README.md`. |
| `src/registry/` | Database access. Every call runs inside `withDisaster`, which scopes it to one disaster and one actor. |
| `src/db/` | Applies migrations, and the start-up check that a service is not connected as a login row-level security cannot hold back (`restricted.ts`). |
| `src/synthetic/` | Seeded synthetic data generator. |
| `db/migrations/` | Schema. Applied files are never edited; add a new one. |
| `scripts/backup/` | Encrypted backup of the databases and a restore that proves itself complete (`npm run db:backup`, `npm run db:restore`). See `docs/security/README.md`. |
| `scripts/security/` | Secret scan, vulnerability scan and software bill of materials (`npm run security:secrets`, `security:vulnerabilities`, `security:sbom`). |
| `.github/workflows/ci.yml` | The checks run on every push: types, lint, unit and integration tests, dependency signatures and vulnerabilities, secrets, bill of materials. What each proves is in `docs/security/README.md`. |
| `scripts/admin/` | Starts the administrator screen (`npm run admin:serve`) and scans it for accessibility failures in a throwaway database (`npm run admin:a11y`). |
| `scripts/load/` | Load tests on synthetic data: the matching engine as a disaster grows (`npm run load:matching`), and intake's records per second in a throwaway database (`npm run load:intake`). Results in `docs/research/load-test.md`. |
| `scripts/manager/` | Issues, revokes and lists manager API keys (`npm run manager:key`) and starts the API (`npm run manager:serve`). |
| `scripts/owner/` | Makes the owner-entry source (`npm run owner:source`), starts the owner screen (`npm run owner:serve`) and scans it for accessibility failures in a throwaway database (`npm run owner:a11y`). |
| `scripts/routing/` | Downloads the OpenStreetMap Utah extract and builds the routing files (`bash scripts/routing/prepare.sh`). |
| `scripts/schools/` | Loads Census school district boundaries into the geocoder database (`bash scripts/schools/load-districts.sh`). |
| `scripts/vacancy/` | Makes due vacancy requests and sends them (`npm run vacancy:send`). |
| `scripts/review/` | Starts the review screen (`npm run review:serve`) and scans it for accessibility failures (`npm run review:a11y`). |
| `scripts/placement/` | Ends holds that have run out (`npm run placement:expire`), for when no staff screen is running. A running screen does it every minute. |
| `scripts/db/` | Makes a local service login (`npm run db:service-login`). Sets a disaster's time zone and declaration day, with a reason, audited (`npm run db:disaster-calendar`). |
| `scripts/feeds/` | Fetches a feed (`npm run feed:fetch`). |
| `scripts/geocoder/` | Loads Census street data into the separate geocoder database, and runs the accuracy trial (`npm run geocoder:trial`). |
| `scripts/showcase/` | Starts every screen with a made-up disaster already loaded (`npm run showcase`). |
| `scripts/e2e/` | Runs a made-up disaster through every built part (`npm run e2e:synthetic`). |
| `data/hud/` | HUD's rent file and the release file that pins it. |
| `data/ugrc/` | The two Utah address samples used by the geocoder trial, with their licence. |
| `docs/walkthrough/` | The walkthrough with screenshots. |
| `docs/ASSUMPTIONS.md` | Policy values we chose, how matching can go wrong, and what is not built. Read this before relying on a result. |
| `docs/security/` | The checks on every push and what each proves, the database image's known vulnerabilities and how they are handled, backups and the restore drill. |
| `docs/research/` | Sources checked for the build (RESO field names, HUD rent rule, open source survey), and results: the geocoder accuracy trial, the end-to-end run, the accessibility scan and the code review. |
| `test/unit/<layer>/` | Tests that need no database, one folder per source folder. |
| `test/integration/` | Tests against the local database, one file per layer. |

## How a match is decided

1. **Filter.** A unit is offered to a household only if it passes all eleven requirements: same disaster, available, classified for Direct Lease, vacancy recently confirmed by the landlord, inside the declared area or commute perimeter, enough bedrooms, every required accessibility feature, pets accepted, rent within limits, can be moved into by the day of the run, and no stated minimum lease above 18 months. A unit whose source gives no move-in date or no minimum lease passes those two. Every requirement is evaluated every time, so a rejection lists all its reasons.
2. **Place.** Households are taken in priority order (FEMA's tier, then households with accessibility requirements, then earliest registration). Each is placed if that is possible without displacing anyone ahead of it.
3. **Arrange.** Among all ways of housing exactly those households, the engine picks the lowest total distance to each household's key places. Each accessibility feature a household did not ask for counts as added distance, so accessible units are left free when another unit is near enough. A proposal that gives such a unit to a household with no requirements while one with requirements waits is flagged for a person to decide.

A household with a unit held or leased, or one a person has closed, is not in the run. A unit a household was offered and declined fails one more requirement for that household and is never proposed to it again.

The result is a proposal with reasons. FEMA staff select occupants: a person turns a proposal into a hold (`src/placement/README.md`).

Every number used comes from `MatchingPolicy`. Each stored run keeps the policy, the clock, a copy of the inputs with its checksum, and every outcome. A test runs the engine again from what was stored and gets the same outcomes. There is no command that does this for a chosen run yet.

## Data and licences

The code is under the MIT licence (`LICENSE`). Data in `data/`: HUD's Fair Market Rent files are US government works; the Utah address samples in `data/ugrc/` are from the Utah Geospatial Resource Center under CC BY 4.0 (see its README). Street data, OpenStreetMap extracts and school district boundaries are downloaded by the scripts, not kept here: OpenStreetMap data is (c) OpenStreetMap contributors, ODbL 1.0. The demo's map of central Salt Lake City (`public/assets/map/`) is a Protomaps basemap build of that data. The home photographs in `public/assets/photos/` are stock images under the Unsplash Licence, credited one by one in `public/assets/photos/CREDITS.md`; no home in the demo is the one pictured. The fonts (Figtree, Lexend, from Fontsource) are under the SIL Open Font License, and the map library in `public/assets/vendor/` is MapLibre GL JS under BSD-3-Clause, committed unchanged from its npm package (see its SOURCE.txt).

No real survivor data and no real listing data belongs in this repository or its databases.
