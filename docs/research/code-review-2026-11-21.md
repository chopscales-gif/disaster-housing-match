# Independent code review

2026-11-21. Internal note. Two reviews of everything built so far, each by a reviewer that had not written the code: one for correctness, one for security. Neither found anything critical. This note lists what they found and what was done. "Fixed" means changed and covered by a test. "Decision" means it is FEMA's or ours to decide and is written up in `docs/ASSUMPTIONS.md`, not changed.

A review reads code. It is not a penetration test, a NIST SP 800-53 assessment or a load test, and none of those has been done.

## Correctness

| # | Finding | What was done |
|---|---|---|
| 1 | Two sources sending the same address at the same moment registered the dwelling twice. | Fixed. Intake now makes records for one address wait for each other. Test removes the lock and fails, so the lock is what prevents it. |
| 2 | One source sending the same record twice at once: the second was recorded as "accepted" though it stored nothing. | Fixed the same way, per record identifier. A guard also stops intake if a registration ever creates nothing. |
| 3 | An unchanged re-send for a withdrawn unit was called a duplicate, and a withdrawn unit relisted under a new identifier was linked as a duplicate. Either way a unit coming back on the market was lost silently. | Fixed. Both now go to review. The message says whether it was the same source or another. |
| 4 | The RESO adapter ignored StreetDirPrefix and StreetDirSuffix, so "210 E 400 S" and "210 W 400 S" read as one address. | Fixed. Both fields checked against the Data Dictionary 2.0 pages. |
| 5 | Review could run an old record again while the source was sending a newer one. | Fixed. The check now waits for any record arriving under the same identifier. No concurrency test for this one. |
| 6 | A unit with no bedroom (a studio) is never offered to anyone. | Decision. A test now records the behaviour. |
| 7 | Rent areas were grouped by name across fiscal years, so an area HUD renamed would have matched two areas and rejected every unit in it. | Fixed. The newest fiscal year covering the place is used alone. Whether a rent takes effect on a date is a Decision. |
| 8 | A matching policy with a misspelt evidence level, an unknown program fit, a missing anchor weight or a non-boolean setting was accepted. | Fixed. A policy that would match unclassified units is also refused. |
| 9 | The checksum on a raw record is of the text we wrote, and the database keeps the record in a form that does not preserve key order or number spelling. "Stored exactly as received" was not literally true. | Wording corrected. Decision on whether to keep the exact bytes. |
| 10 | A landlord's ten-digit phone was refused while a feed's was accepted. A malformed agent email rejected the whole feed listing. | Fixed. One rule for both: ten digits is read as a United States number. A malformed agent contact is left out and the listing taken. |
| 11 | A withdrawal's identifier was not trimmed the way a listing's is. | Fixed. |
| 12 | Two units from one new landlord arriving together ended in a database error for one of them. | Fixed. |
| 13 | Two vacancy checks at once could ask a landlord twice. | Fixed. |
| 14 | Geocoder: equal-scoring candidates came back in no fixed order. Street type (St, Ave) is not compared. | Order fixed. Street type is a Decision: the trial did not separate it out. |
| 15 | "No" in a street line was read as a unit marker, so "100 No Temple St" lost its street name. | Fixed. |
| 16 | A change to a unit could name a record from another disaster. A vacancy answer could name a request about another unit. | Fixed in migration 009. No stored row broke either rule. |
| 17 | README and assumptions wording stronger than the code. | Corrected. |
| 18 | A form over the size limit gets a dropped connection, not an error page. | Left. Harmless, noted here. |
| 19 | The migrator created its table before taking its lock. No handler for a dropped idle database connection. | Fixed. |

## Security

| # | Finding | What was done |
|---|---|---|
| 1 | `Referrer-Policy: no-referrer` made every form fail in a real browser. | Fixed (found by the end-to-end run as well). |
| 2 | The screen looks up the disaster as the database owner. Row-level security is not forced for the owner. | Decision: production must connect as a restricted login role. Already listed under security limits. |
| 3 | No audit entry for a new landlord, a link from a second source, or a purge of raw payloads. The audit table accepted a blank name. A name of only spaces was accepted. | Fixed. Administrative setup (new disaster, new data source, hand-entered rent area) still writes no audit entry: noted. |
| 4 | A dropped idle database connection would have stopped the screen. It ignored SIGTERM. | Fixed. |
| 5 | A record containing a NUL character or a broken character made the insert fail, and the record left no trace. | Fixed. It is rejected, with a note kept in its place. The contents are not kept. |
| 6 | Same as correctness 16. | Fixed. |
| 7 | Data sources are shared by all disasters, not scoped to one. | Left. By design: a feed serves many disasters. Noted. |
| 8 | Census street data is downloaded with no checksum. | Not fixed. Census publishes none for these files that we have found. Noted. |
| 9 | The database image is `postgres:17-bookworm` with no digest. npm ranges use carets (the lock file pins them). | Not fixed. Belongs with the build pipeline, which was not part of this work. Noted. |
| 10 | The development database password is in the tracked compose file. | Left. Local only, bound to the loopback address, synthetic data. Must not be reused. |
| 11 | Table lookups by a value from a record could hit built-in names such as `constructor`. | Fixed in the three places found. |
| 12 | The Excel reader has no size limits. | Left. It reads one file pinned by checksum. Noted. |

## Tests added

Records arriving at the same moment (same record, same address, same landlord, two vacancy checks); a withdrawn unit offered again four ways; unstorable records; audit entries for landlords, links and purges; a renamed rent area; RESO directions, malformed agent contact and trimmed identifiers; ten-digit phones; invalid policies; a studio; "No" in a street line.

Unit tests: 316. Integration tests: 178. All pass.

## What a review like this misses

- It was done by reading. Anything that only shows under load, over days, or with real feed data was not seen.
- The reviewers were models, not people. A person with federal security assessment experience has not looked.
- The fixes above were not themselves reviewed a second time.

## Decisions made afterwards (2026-11-21)

The findings marked "Decision" above were decided the same day. Each is recorded, with its basis and how it can be wrong, in `docs/ASSUMPTIONS.md`.

| Finding | What was decided |
|---|---|
| A studio is never offered | A studio may house up to two people, flagged for staff to confirm. `studioMaxPersons`, 0 to switch off. |
| Whether a rent takes effect on a date | A fiscal year's rents are used from October 1 (US Eastern) of the year before, judged at the time intake processes the record. |
| Whether to keep the exact bytes of a raw record | The text intake wrote is kept and the database checks the checksum against it (migration 010). Transport bytes are still not kept. |
| The screen looks up the disaster as the owner | A service login role with no table rights of its own (migration 011); the screen refuses to start on anything stronger. |
| Geocoder direction rule (from the accuracy trial) | A direction left off a named street is accepted when no second place has that number and street name. Tested on a second sample. |
