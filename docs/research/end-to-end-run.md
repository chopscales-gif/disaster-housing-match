# End-to-end run on a synthetic disaster

Run 2026-11-21 in the development database. Internal note. Synthetic data only: no real listing, landlord or household. Three records used the street addresses of public buildings so that address lookup ran on real streets.

## What was run

Disaster `SYN-E2E-0001`, centred on downtown Salt Lake City. Steps, as listed at the top of `scripts/e2e/synthetic-disaster.ts`:

    npm run e2e:synthetic -- --stage setup --disaster SYN-E2E-0001
    npm run fmr:load -- --disaster SYN-E2E-0001 --release data/hud/fy2027-fmr.json --actor "<name>"
    npm run e2e:synthetic -- --stage run --disaster SYN-E2E-0001
    npm run review:serve -- --disaster SYN-E2E-0001 --actor "<name>"

Since this run, the last step needs `SERVICE_DATABASE_URL` (a service login, see `src/review/README.md`) where it used `DATABASE_URL`, and the direction rule and rent-year rule have changed (`docs/ASSUMPTIONS.md`). The run below was not repeated after those changes.

The run cannot be repeated under the same declaration number: units and history are never deleted. Use a new number starting `SYN-`.

## What happened

| Step | Result |
|---|---|
| Rent data | HUD FY 2027 county file loaded for the disaster (1 load). |
| Intake | 30 accepted, 8 rejected, 2 updated, 2 duplicate, 2 removed. |
| Households | 15 registered (case ID and needs only). |
| First match | 13 proposed, 1 with no eligible unit, 1 waiting because units ran out. |
| Vacancy check | 28 requests created, 6 answered. |
| Second match, 51 hours later | 8 proposed, 1 with no eligible unit, 6 waiting. Units whose landlords had not answered were no longer offered. |

Then the review screen, clicked through by hand in Chrome:

| Decision | Result |
|---|---|
| Close a rejected record, with a reason | Left the queue. Shown under "Decisions made". |
| Run a rejected record again | New record created and linked. Rejected again for the same reason, and back on the queue. |
| Set program fit on an undetermined unit | Changed to Direct Lease. Left the queue. |

The database afterwards held 3 review decisions under the reviewer's name, and an audit entry for each of them and for every step above (30 units registered, 15 households, 2 match runs, 28 vacancy confirmations requested, 3 status changes, 2 updates from a source).

## What it found

1. **Every form on the review screen was refused in a real browser.** The pages sent `Referrer-Policy: no-referrer`, which makes Chrome send `Origin: null` with a form, and the screen refuses a form whose origin is not its own. The tests had not caught it because they do not run a browser. Fixed (`same-origin`), with a test for the header.
2. **A correct address was rejected.** "210 E 400 S" is a real Salt Lake City address. The geocoder's best match was "210 S 400 E", a different place, and the direction rule refused it. Refusing was right. The cost is that the record waits for a person who cannot place it by hand. Running it again changed nothing. See the geocoder trial for how often this happens.
3. Nothing else failed. Counts at each step matched what the script set up.

## What this run does not show

- **One small made-up disaster.** 44 records and 15 households. It says nothing about speed or behaviour at the size of a real disaster.
- **Every record was written by us** to exercise a known path. A real feed and real landlords will send things nobody thought of.
- **One person clicked through one browser (Chrome) once.** No keyboard-only pass, no screen reader, no other browser.
- **No sender exists**, so vacancy requests were answered by the script, not by a landlord.
- **It ran before the fixes from the code review of the same day** (`code-review-2026-11-21.md`). Those are covered by the automated tests, not by a second run.
