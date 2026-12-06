# Open source survey

Date: 2026-11-21. Internal note.

What this is: a shortlist of open source code and designs we could reuse, one
section per gap in the build. Nothing here has been adopted or installed.

How it was made: three research passes read licences, release dates and
documentation at the source on 2026-11-21. Items marked **not verified** rest
on a secondary source or could not be opened. One pass also ran our assignment
code against outside solvers; those figures are a single run on one machine.

Each entry says what we would take and how it loses.

## Findings that change the plan

1. **RESO's own code is not open source in the usual sense.** Its tools and
   reference metadata are under the RESO end user licence, which has
   indemnification and trademark terms. Counsel reads it before we take any.
2. **No library does strict-priority placement.** Solvers cover only the
   lowest-distance step. Our assignment code stays.
3. **Notify.gov is gone.** Its repositories were archived 2026-08-20. The
   reported service end date of 2025-06-09 is not verified at the source.
4. **Amazon Pinpoint support ended 2026-10-30.** Text messaging moves to AWS
   End User Messaging, email to SES.
5. **Login.gov needs an agency agreement for production.** We cannot sign up
   ourselves. FEMA has to be the partner.
6. **The public HUD rent map layer looks a year stale.** Last edited
   2025-09-30; FY 2027 rents took effect 2026-10-01.
7. **PostGIS 3.7.0 no longer bundles the TIGER geocoder or the address
   standardizer.** Versions 3.5 and 3.6 still do.
8. **CDKTF is archived and Terraform is under a Business Source License.**
   OpenTofu is MPL-2.0.
9. **Several government repositories have no licence file.** Public domain is
   presumed, not declared. Ask counsel before copying code from them.

## Intake

### Address parsing and normalising

| Candidate | Licence | Take | How it loses |
|---|---|---|---|
| usaddress-scourgify | MIT | Port its abbreviation tables (directions, street types, unit types, known oddities) into `src/intake/address.ts` as data | Python; we port tables, so upstream fixes do not reach us |
| libpostal | MIT code | Run as a sidecar for parsing free-text addresses | Model is about 1.8 GB and trained on OpenStreetMap and OpenAddresses data, a licence question; the Node binding hides failed native builds |
| PostGIS address_standardizer | MIT-style | In-database standardising | Rules-based; no longer bundled from PostGIS 3.7.0 |

Recommendation: port the scourgify tables first. Our address key already folds
the same things with a smaller table.

### Geocoding

| Candidate | Licence | Take | How it loses |
|---|---|---|---|
| PostGIS TIGER geocoder | GPL-2.0-or-later (database extension) | Self-hosted, in our database, Census street data | Estimates along the street range, not the building; weak for rural addresses and new construction; pin PostGIS 3.5 or 3.6 |
| Pelias | MIT | Better matching | Needs Elasticsearch and about six services |
| Nominatim | GPL-3.0, OpenStreetMap data | Alternative | One Massachusetts study: 91.9% match against 95.1% for Census |
| Census Geocoder API | hosted service | Reference for a trial only | Sends addresses outside our boundary |

Recommendation: TIGER geocoder. Nobody has measured any of these on rental
listing addresses, so a trial on a few hundred labelled addresses comes first.

### Duplicate detection

| Candidate | Licence | Take | How it loses |
|---|---|---|---|
| Our address key plus 250 m rule | ours | Keep as the deterministic path | Misses misspellings and missing unit numbers |
| Splink 5.0.0 | MIT | Probabilistic matching for records the key misses, routed to a person | Python; produces a score, which needs a threshold and a review queue; Postgres parity not verified |

Dropped: Zingg (AGPL-3.0, needs Spark), dedupe (low activity). The RESO
Universal Property Identifier needs a parcel number and does not identify a
unit.

### HUD Fair Market Rent data

No open source loader exists. We write one: load HUD's area polygons with
ogr2ogr and check the rates against HUD's FY 2027 files. Small Area FMRs are
set by ZIP code in designated metro areas, which our single-area lookup does
not model yet. The HUD User API was not verified.

### RESO feeds

Write a thin client of our own using `odata-query` (MIT). The RESO TypeScript
client is the alternative once counsel has read the RESO licence.

## Matching

### Assignment

Keep `src/matching/assignment.ts`. Use libraries only to check it.

Measured on 401 random problems plus one of 1,300 by 1,500:

- The set of placed households matched an independent check on all 401.
- Total cost matched SciPy, HiGHS and OR-Tools on every problem.
- Other solvers chose a different equal-cost arrangement in 9 to 26 percent of
  tie-heavy problems. Swapping the solver would break replay of stored runs.

| Candidate | Licence | Take | How it loses |
|---|---|---|---|
| fast-check 4.10.3 | MIT | Randomised property tests in vitest | Default generators rarely produce ties; shape them |
| SciPy linear_sum_assignment | BSD-3-Clause | Cost cross-check | Python in CI; compare cost only, never the arrangement |
| highs (HiGHS in WebAssembly) | MIT | Second cross-check in Node | 3.3 s at full size; tests only |

Not recommended: OR-Tools (no official Node binding), glpk.js (GPL-3.0),
Timefold (markets itself as an AI solver).

### Ideas worth taking

- **Seeded lottery for ties.** One lottery number per household from a seed
  stored with the run, in place of ID order. Removes ID-order bias and stays
  replayable. Source: Abdulkadiroglu, Pathak and Roth (2009), a school-choice
  result, so the setting differs from ours.
- **Declined offers.** Re-run with the declined pair forbidden and current
  offers kept as fixed placements.
- **A table of the nine checks** (id, citation, threshold, evidence level)
  driving both code and tests.
- **Andersson and Ehlers (2020)**, refugees to landlords in Sweden: the closest
  published design to ours. No code found.

No published code was found for GeoMatch or Annie MOORE. Both are
prediction-based and would conflict with staying rule-based.

HUD's coordinated entry priority notice CPD-16-11 was withdrawn by CPD-2025-06
on 2025-11-21. Do not cite it as current.

### Travel time

| Candidate | Licence | Take | How it loses |
|---|---|---|---|
| OSRM | BSD-2-Clause | Self-hosted sidecar, pinned map extract recorded with each run | Matrix endpoint capped at 100 locations by default; road closures need an offline rebuild |
| pgRouting | GPL-2.0 | Closures as rows in our database | Licence review; speed not measured |
| Valhalla | MIT | Per-request exclusions | Larger footprint; matrix behaviour not verified |

All use OpenStreetMap data, whose share-alike licence needs a legal read
before travel times go to FEMA. Nothing was benchmarked.

### Rules engines

None helps for nine fixed checks. json-rules-engine, OPA, DMN and Catala all
add a dependency and no assurance. OpenFisca and PolicyEngine are AGPL-3.0.

## Federal building blocks

### User interface and accessibility

- **USWDS 3.14.0** (CC0 with font and icon notices) and **react-uswds 13.0.1**
  (Apache-2.0). Loses: the published accessibility report covers 44 components
  of version 3.11.0, and USWDS states that using it "does not guarantee an
  accessible service". Section 508 testing stays our work.
- **axe-core** (MPL-2.0) for automated checks in CI. It does not replace manual
  testing.
- The VA design system source is no longer public. Do not depend on it.

### Sign-in

**Login.gov** as a relying party over OpenID Connect with `private_key_jwt`.
The sandbox is free. Loses: production needs an agency agreement; it verifies
a person, not a business, so landlord-to-property authorisation is ours to
build; there is no maintained Node sample. Whether a private company can
partner directly is not verified.

### Text and email

Build a thin module on **AWS End User Messaging** (two-way text) and **SES**,
borrowing the template and delivery-status model from the Notify code
(MIT and CC0). Loses: 10DLC registration in GovCloud is not verified and has
carrier lead time; opt-out handling is ours.

### Audit and tamper evidence

- **Hash chain in Postgres plus signed checkpoints stored outside the
  database**, the pattern AWS CloudTrail uses for its digest files. No
  reference implementation exists to adopt; we write it and its verifier.
  Loses: a chain alone is defeated by anyone with database write access who
  recomputes later hashes, which is what the outside checkpoint closes.
- **pgaudit 17.2** (PostgreSQL licence) alongside, for statement logging.
  It is not tamper evidence.
- Avoid: immudb (Business Source License), QLDB (retired), Trillian
  (maintenance mode).

### Compliance

**NIST OSCAL** catalog for SP 800-53 Rev 5.2.0 (public domain) with
**compliance-trestle** (Apache-2.0) in CI. Loses: writing control narratives
is heavy work, and we do not know FEMA's authorisation path. FedRAMP's 2026
material is not OSCAL-first.

### Housing and disaster projects

- **Bloom Housing** (Apache-2.0, TypeScript, Postgres): design reference for
  the landlord portal, unit status, accessibility priority types and snapshot
  history. Loses: built for affordable-housing lotteries; tenancy enforced in
  application code, weaker than our row-level security.
- **OpenFEMA API**: aggregate disaster and housing assistance data, no key.
  No unit or household data.
- FEMA publishes no Direct Lease code.

### Infrastructure

- **Truss Terraform modules** (BSD-3-Clause) for logging, config and private
  buckets, copied and adapted. Loses: uneven maintenance; OpenTofu
  compatibility not tested.
- **AWS Landing Zone Accelerator** (Apache-2.0) only if a multi-account
  baseline is in scope. May overlap with what a teaming partner provides.

## Questions for counsel

1. RESO end user licence: may we use the reference metadata and client?
2. OpenStreetMap share-alike: does it reach travel times or geocodes we hand
   to FEMA?
3. libpostal's model, trained on share-alike data.
4. GPL database extensions (PostGIS, pgRouting) used over SQL.
5. Government repositories with no licence file.

## Not verified

- GovCloud availability of: PostGIS versions, pgaudit, 10DLC registration,
  S3 Object Lock, KMS signing.
- HUD User API content (site blocked automated reading).
- Login.gov eligibility for a private company.
- Notify.gov and QLDB end dates at the primary source.
- Accuracy of any address or geocoding tool on rental listing addresses.
- Routing speed, determinism and closure rebuild time.
