# Load test, 2026-11-24

How fast matching and intake are on synthetic data, on one development machine. **Not a production measurement.** Apple M3 Pro, 11 cores, 18 GB, Node 22.13, PostgreSQL 17 with PostGIS in Docker Desktop on the same machine. A server, a network between the program and the database, and real records all change these numbers.

## Matching (`npm run load:matching`)

The engine alone: eligibility, priority and assignment, as `runMatch` does them. No database. Synthetic households and units from `src/synthetic/generate.ts` (seed 1). Each size run once.

| Households | Units | Seconds | Proposed | Waiting (scarcity) | No eligible unit | Heap after (MB) |
|---|---|---|---|---|---|---|
| 500 | 600 | 0.4 | 112 | 366 | 22 | 10 |
| 1,000 | 1,200 | 1.2 | 232 | 743 | 25 | 14 |
| 2,000 | 2,400 | 5.2 | 434 | 1,498 | 68 | 21 |
| 4,000 | 4,800 | 26.4 | 864 | 3,070 | 66 | 71 |
| 8,000 | 9,600 | 161.5 | 1,739 | 6,211 | 50 | 94 |

Time grows much faster than size: about five to six times for each doubling. The assignment step uses the Hungarian method (`src/matching/assignment.ts`), whose cost grows with the cube of the problem's size. A disaster with tens of thousands of waiting households in one run would take hours.

### Where the time went

A profile of the 4,000-household run (22 s) found the assignment step was only about a quarter of it. Most went to the eligibility checks, which wrote a plain-language reason for every one of 19 million household and unit pairs, though only the reasons for proposed units are ever read. And most units fail a check that depends on the unit alone: in this synthetic data only 864 of 4,800 units, and 1,739 of 9,600, can be offered to anyone.

Splitting a run into groups of households that share no unit was measured and set aside: in this data every household with an eligible unit falls in one group (1,932 of 2,000, 7,950 of 8,000). Households in one metropolitan area compete for the same units.

### Three changes, each leaving every result exactly as it was (2026-11-24)

1. **A unit's own checks are made once per run,** not once per household: availability, program fit, vacancy, location, rent, move-in date and lease term (`unitEligibility` in `src/matching/eligibility.ts`). The same code gives the same checks.
2. **Counting does not write reasons.** While the engine counts which units pass for each household, the household's own checks decide exactly as before and skip the wording. The unit proposed is checked again with every reason written. A test runs both ways on 54,000 pairs and requires the same decision on every check.
3. **The assignment looks only where it can go.** Step 2 leaves out units no placed household may take, and step 1 stops searching through units that an earlier failed search proved no later one can get through. Neither changes any choice. A test compares the new assignment with a copy of the previous one, kept unchanged in `test/unit/matching/assignment-before-narrowing.ts`, on 3,000 random problems full of ties, and requires the same unit for every household.

Before and after, the full output of 18 runs (three synthetic disasters, three policies, with and without the disaster's calendar, with declined pairs) was hashed: every hash is identical. A run stored before these changes is reproduced exactly.

### After the changes

| Households | Units | Seconds | Before | Proposed | Waiting (scarcity) | No eligible unit | Heap after (MB) |
|---|---|---|---|---|---|---|---|
| 500 | 600 | 0.1 | 0.4 | 112 | 366 | 22 | 13 |
| 1,000 | 1,200 | 0.3 | 1.2 | 232 | 743 | 25 | 14 |
| 2,000 | 2,400 | 1.3 | 5.2 | 434 | 1,498 | 68 | 26 |
| 4,000 | 4,800 | 5.9 | 26.4 | 864 | 3,070 | 66 | 71 |
| 8,000 | 9,600 | 28.1 | 161.5 | 1,739 | 6,211 | 50 | 106 |
| 16,000 | 19,200 | 146.0 | not run | 3,365 | 12,635 | 0 | 343 |
| 32,000 | 38,400 | 887.7 | not run | 6,737 | 25,263 | 0 | 137 |

The same households are proposed as before at every size measured before. Time still grows about five times for each doubling: a run of 32,000 households takes about 15 minutes on this machine. Beyond that, a run has to be limited in size, for example by priority tier or by area, and that changes which household gets which unit. That is a policy choice for FEMA, not a speed fix.

The "proposed" share is low because the synthetic generator makes most units fail at least one requirement for most households. It says nothing about real supply.

## Intake (`npm run load:intake`)

New listing records from a synthetic feed, each with its own address and map point, through intake one record per transaction as a feed run sends them; then the same records again, unchanged, which is most of a daily feed run. A fresh throwaway database; each worker count on its own new disaster in the same database, one after another.

### Before the fix

| Workers | New records per second | Same records again, per second |
|---|---|---|
| 1 | 94 | 153 |
| 4 | 47 | 454 |
| 8 | 36 | 567 |

New records got slower with more workers and as the tables grew. Timing every statement from the program's side (`LOAD_TIME_STATEMENTS=1`) showed one statement taking 299 of the run's seconds: the query that looks for units the incoming record could be (`findCandidates` in `src/intake/candidates.ts`). While the database's statistics still said the tables were small, which a surge outruns, the planner started from every unit in the disaster and checked addresses last: 58 ms a call with 500 units in the disaster, growing with every unit.

### The fix

The query now finds the links at the record's address first, through the address indexes only, and fetches each unit by its id from those links. Its results are unchanged; every test of intake, review and merging passed before and after.

### After the fix

| Workers | New records per second | Same records again, per second |
|---|---|---|
| 1 | 148 | 206 |
| 4 | 349 | 276 |
| 8 | 469 | 444 |

The candidate query now averages about 1 ms. No one statement dominates: the time is spread across the twenty or so statements each record needs, and the commits.

At 150 to 470 records a second, a feed of 10,000 listings takes about half a minute to a minute.

## What this does not cover

- A server, a network, or a database not on the same machine.
- Real feeds, whose records are larger and less regular.
- The screens under many users at once.
- The vacancy sender, the feed fetcher's network time, and the geocoder (each record here came with its own map point).
- Memory and time for a disaster with hundreds of thousands of records.
- Any run on hardware like what FEMA would host it on.
