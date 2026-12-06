# Geocoder accuracy trial

First run 2026-11-21. Rerun the same day after the direction rule changed, on the first sample and on a second one. Internal note.

## What was asked

Intake works out a map location for a landlord's unit from its typed address, using the PostGIS TIGER geocoder over Census TIGER/Line 2025 street data. Two things had never been measured: how often a real address is accepted, and how far an accepted location is from the real place.

The first run answered both, and showed that one rule (a typed direction must appear in the match) refused about one address in five, most of them correct. That rule was then changed. This note reports the rule now in use, and keeps the first run's figures as the baseline.

## How it was measured

- Two samples of 3,000 address points, each drawn at random from Utah Address Points (Utah Geospatial Resource Center, CC BY 4.0), 1,504,364 points, layer last edited 2026-11-19. See `data/ugrc/README.md`. Six points are in both, so the two are not fully independent.
- Each address was written the way the point records it (number, direction, street, type, city, UT, ZIP, no unit number) and looked up with the same code intake uses.
- The score limit was lifted for the run, so the effect of any limit can be read from one set of results. Every other acceptance rule ran as in production.
- The error is the straight-line distance between the geocoder's location and the address point.
- For each refusal the trial also recorded where the geocoder's best guess was, to show what the rule kept out.
- Points with no city in the source were not tested: 260 in sample 1 (8.7%) and 285 in sample 2 (9.5%). Figures are out of the 2,740 and 2,715 that were.

To repeat it:

    npm run geocoder:trial -- --sample data/ugrc/utah-address-sample.json --out <new results file>
    npm run geocoder:trial:summary -- <results file>

| Results file | Sample | Rules |
|---|---|---|
| `geocoder-trial-results.json` | 1 | Baseline: every typed direction must be in the match |
| `geocoder-trial-2-sample-1.json` | 1 | Rule in use |
| `geocoder-trial-2-sample-2.json` | 2 | Rule in use |

Every figure below is printed by the summary script from one of these files.

## The direction rule, before and after

Utah writes a grid direction in front of nearly every address (2002 E Sylvan Ave). The Census data often does not carry it on named streets, so the match comes back as "2002 Sylvan Ave". The baseline rule refused all of those: 579 of 2,740 addresses (21.1%).

The baseline run split them into three cases:

| Case | Count | Median distance | Over 250 m | Over 1 km |
|---|---|---|---|---|
| Direction swapped for another (W 400 S matched to W 400 N) | 58 | 720 m | 69.0% | 39.7% |
| Direction left off the match, named street | 482 | 33 m | 3.3% | 0.6% |
| Direction left off the match, numbered street | 39 | 38 m | 23.1% | 10.3% |

A swap is nearly always a wrong place. A direction left off a numbered street is dangerous, because the direction is part of the street's identity there. A direction left off a named street is nearly always the right place, with one kind of exception: the same number and street name existing somewhere else. The worst case in sample 1 was 72 S Main St in Helper, matched to a Main St 26 km away in the same ZIP code.

**The rule in use** (`judgeCandidates` in `src/intake/geocoding/geocoder.ts`). A match that leaves off a typed direction is taken only when all of these hold:

1. The match has no direction in that position. A different direction is always refused.
2. The typed street name is not a number. On a grid street the direction is never dropped.
3. Among the geocoder's ten best candidates, no other one has the same house number and street name more than 100 m from the best. If one does, the address names two places and is refused.

Everything else is as before. The setting is `directionLeftOffNamedStreet` in the geocoding policy. A unit placed this way says so in intake's reason for accepting it.

## How the change was tested

The rule was worked out on sample 1. Before sample 2 was drawn, a bar was set for the addresses the change newly accepts: no more than 5% over 250 m from the address point and no more than 1% over 1 km. Sample 2 (seed 20261122) was then drawn and run.

| Addresses accepted with a direction left off | Sample 1 | Sample 2 |
|---|---|---|
| Count | 445 | 429 |
| Median | 31 m | 32 m |
| 90th percentile | 101 m | 104 m |
| 95th percentile | 162 m | 157 m |
| 99th percentile | 344 m | 382 m |
| Worst | 966 m | 1,297 m |
| Over 250 m | 11 (2.5%) | 11 (2.6%) |
| Over 1 km | 0 | 1 (0.2%) |

The bar was met on both. These addresses are no less accurate than the ones accepted with every direction present (sample 1: median 30 m, 2.8% over 250 m; sample 2: median 31 m, 1.9% over 250 m).

A caution on the word "holdout". Sample 2 was looked at under two versions of rule 3: first with a 250 m distance while exploring, then with the 100 m now in use, which is stricter and refuses more. It was not used to choose anything else. It is strong evidence, but it is not a single untouched run.

## What it found, under the rule in use

**1. About three in four real addresses are accepted.**

| | Baseline, sample 1 | Rule in use, sample 1 | Rule in use, sample 2 |
|---|---|---|---|
| Accepted | 1,600 of 2,740 (58.4%) | 2,043 of 2,740 (74.6%) | 2,033 of 2,715 (74.9%) |
| 95% interval | 56.5 to 60.2% | 72.9 to 76.2% | 73.2 to 76.5% |

The other one in four go to a reviewer.

**2. Accepted locations are close, with a thin tail that is not. The change did not widen the tail.**

| Distance from the address point | Baseline, sample 1 | Rule in use, sample 1 | Rule in use, sample 2 |
|---|---|---|---|
| Median | 30 m | 30 m | 31 m |
| 90th percentile | 121 m | 117 m | 119 m |
| 95th percentile | 179 m | 178 m | 171 m |
| 99th percentile | 421 m | 416 m | 351 m |
| Worst | 5,699 m | 5,699 m | 11,940 m |
| Over 100 m | 209 (13.1%) | 257 (12.6%) | 261 (12.8%) |
| Over 250 m | 45 (2.8%) | 56 (2.7%) | 41 (2.0%) |
| Over 1 km | 6 (0.4%) | 6 (0.3%) | 4 (0.2%) |

No accepted address in either sample was placed in a different county from its address point. Both worst cases are matches with every direction present, which the baseline rule also accepts. The 11.9 km one in sample 2 shows that the rules that did not change still let a rare bad match through.

**3. The score limit does nothing.** Once a match has passed the agreement rules, its score was never above 20, which is the limit. A stricter limit loses matches without making the rest more accurate: in sample 1 a limit of 0 accepts 37.3% with a median of 30 m and 2.1% over 250 m. The agreement rules are what protect accuracy.

**4. What is still refused, and how far off the refused guess was.**

| Refusal | Sample 1 | Median distance of the refused guess | Sample 2 | Median distance |
|---|---|---|---|---|
| Different house number | 470 (17.2%) | 2,835 m | 451 (16.6%) | 3,422 m |
| Different direction | 101 (3.7%) | 151 m | 110 (4.1%) | 197 m |
| Different street name | 52 (1.9%) | 120 m | 49 (1.8%) | 235 m |
| Direction left off, and a second place has that number and street name | 37 (1.4%) | 45 m | 18 (0.7%) | 30 m |
| Different ZIP code | 34 (1.2%) | 25,874 m | 41 (1.5%) | 63,585 m |
| No street match | 3 (0.1%) | no guess | 10 (0.4%) | no guess |
| Matches two places equally well | 0 | | 3 (0.1%) | 158 m |

"Different house number" is mostly streets the Census data does not have. The geocoder then answers with another street, or with the middle of the city.

"Different direction" is now two groups. Swaps: 56 in sample 1 (median 725 m, 69.6% over 250 m) and 63 in sample 2 (median 986 m, 74.6% over 250 m). Directions left off that the rule still refuses: 45 and 47, of which 37 and 41 are numbered streets.

The remaining 8 and 6 are all state highways (9945 N HWY 38, 1922 S HWY 40 STE 27). The address reader takes the highway number as the street name, so rule 2 treats them as numbered streets and refuses them. That is the right outcome: one of them (1922 S HWY 40, Heber City) was 5,484 m off. It happens because of how the name is read, not because the rule knows about highways.

"A second place" is rule 3 at work. Most of what it refuses is in fact correct (median 45 m and 30 m), and it is what keeps out the 26 km Main St case, which appears in both samples (72 S Main St and 22 N Main St, both in Helper). It costs about one address in a hundred to do that.

**5. What is left to gain from the direction rule is small.** Allowing every remaining left-off direction on any street would raise acceptance to 76.2% in sample 1 and 76.6% in sample 2, and would let in the numbered-street and highway cases. Not done.

**6. It is weaker outside the cities, and less exact for buildings with units.**

| Kind of address | Sample 1 accepted | Median | Over 250 m | Sample 2 accepted | Median | Over 250 m |
|---|---|---|---|---|---|---|
| Salt Lake, Utah, Davis and Weber counties | 77.3% of 2,066 | 30 m | 2.1% | 78.1% of 2,126 | 30 m | 1.8% |
| The other 25 counties | 66.0% of 674 | 33 m | 5.2% | 63.3% of 589 | 36 m | 2.9% |
| Numbered (grid) streets | 79.4% of 1,221 | 28 m | 2.1% | 79.0% of 1,184 | 30 m | 2.0% |
| Named streets | 70.7% of 1,519 | 33 m | 3.4% | 71.7% of 1,531 | 32 m | 2.0% |
| Address point has a unit number | 77.9% of 621 | 62 m | 6.6% | 77.3% of 687 | 57 m | 3.6% |
| Address point has no unit number | 73.6% of 2,119 | 25 m | 1.5% | 74.1% of 2,028 | 26 m | 1.5% |

Named streets were accepted 41.5% of the time under the baseline. Rental units are mostly in buildings with unit numbers, so that row is the closest of these to what intake will see. A large complex has one street address and buildings spread across the site, so the point on the street is farther from any one unit.

**7. Lookups are fast, with rare slow ones.** Median 10 ms, 95th percentile 39 ms, slowest 6.7 seconds (sample 1) and 4.6 seconds (sample 2), on a laptop with four lookups running at a time. The production limit is 10 seconds. Intake now asks the geocoder for ten candidates where it asked for three. On sample 1 the median stayed at 10 ms and the 95th percentile went from 34 ms to 39 ms.

## How the rule in use can be wrong

- **A street that runs both ways from a centre line, stored without directions.** On Main St or Center St the same house number can exist north and south of the centre. If the Census data has one undirected stretch of street, the geocoder gives one location, there is no second candidate for rule 3 to see, and the unit can be placed at the mirror address. The worst left-off case in sample 1 is this: 474 W Center St, Marysvale, 966 m. That point is one of the six in both samples. The worst in sample 2 is 1360 E Telegraph St, Washington (1,297 m); why it is off was not looked into.
- **A second place the geocoder does not list.** Rule 3 sees only the ten best candidates. A same-named street ranked eleventh or lower, or one missing from the Census data, is not seen.
- **Two places within 100 m of each other** are treated as one. That is deliberate (two sides of a street, a divided road) but it is a choice.
- **Other states.** The rule rests on a Utah habit: directions written on every address and often absent from the street data. Where directions are rare and meaningful (N Main St and S Main St as different streets in the data), rule 1 and rule 3 still apply, but nothing here measures how well.

If any of these proves too costly, set `directionLeftOffNamedStreet` to `refuse` in the geocoding policy. That restores the baseline rule exactly.

## What this means for values we chose

- **Same-unit distance (250 m).** Intake treats two records as possibly the same unit only when they are within 250 m. 2.7% and 2.0% of accepted geocoded locations are more than 250 m from the address point (6.6% and 3.6% for addresses with unit numbers). A geocoded landlord record and a feed record with its own coordinates for the same address can therefore fall outside 250 m. Intake then rejects the later record for review ("the map locations are N m apart"). Nothing wrong is stored, but a person has to look. The trial does not say what the right distance is, because it did not measure how far apart two different units at one address are.
- **Boundaries.** A unit within a few hundred metres of the declared area's edge or a rent area's edge can be placed on the wrong side. No county changed in either sample, but 6,000 points is too few to rule it out, and declared areas are not always whole counties.
- **Reviewer load.** About one in four landlord addresses would need a person. The reviewer cannot place a unit on the map by hand, so those units stay out until that exists.

## What this trial does not show

- **Utah only.** Utah's grid addresses are unusual. Acceptance and accuracy in another state can be better or worse, and must be measured there before landlord entry opens for a disaster in it.
- **Clean addresses only.** Every address was written as the address authority writes it. Landlords misspell, abbreviate and leave parts out. Real acceptance will be lower than 75%.
- **Address points are not rental units**, and the samples are even across all points, so they lean to single-family homes in the Wasatch Front.
- **The truth has errors.** UGRC calls the points mapping grade. Some of the largest distances may be a misplaced address point and not a geocoder error. They were not checked one by one.
- **Points with no city were left out.** They are mostly outside city limits, where the geocoder is likely to do worse.
- **Straight-line distance to a point**, which may be on the building, the lot or the entrance.
- **One TIGER year, one state, two samples from the same layer on the same day.** The intervals quoted cover sampling error only.
