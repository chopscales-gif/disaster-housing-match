# Security checks, backups and restore

Built 2026-11-27. Covers the checks that run on every push, the database backup and restore, and what each one proves and does not. Synthetic data only.

## Checks on every push

`.github/workflows/ci.yml` runs three jobs on every push to `main`, every pull request, every Monday morning (so new advisories are seen without a push), and on demand. The token can only read the repository. Each action is pinned to the full commit of its release, and each scanner image to its digest, so a changed tag cannot change what runs.

| Check | Tool | Fails the run when | What it does not prove |
|---|---|---|---|
| Types | `tsc` (TypeScript 7.0.2), strict settings in `tsconfig.json` | any type error | that the types match the data in the database (rows are cast, not checked) |
| Lint | oxlint 1.92.0 with type-aware rules (`.oxlintrc.json`) | any finding | it is not a security scanner; see "Lint rules" below |
| Unit tests | vitest, 615 tests | any failure | anything that needs a database |
| Integration tests | vitest, 584 tests against the database image built from `docker/db.Dockerfile` | any failure | the geocoder, routing and school-district tests skip in CI: their data (about 2 GB of Census and OpenStreetMap files) is not loaded there. Run them locally with `REQUIRE_GEOCODER=1 REQUIRE_SCHOOL_DISTRICTS=1` |
| Package signatures | `npm audit signatures` | a package without a valid registry signature | that the package's code is safe, only that the registry served what its publisher uploaded |
| npm vulnerabilities | `npm audit` (GitHub advisories) and osv-scanner 2.7.0 (OSV.dev) | any known vulnerability, any severity | vulnerabilities not yet published |
| Software bill of materials | `npm sbom`, CycloneDX 1.5 | never; it is a record | the database image's packages (the image scan lists them) |
| Database image vulnerabilities | osv-scanner 2.7.0 | never; reported only (see below) | |
| Secrets | gitleaks 8.30.1, every commit, no network | any credential-like string | secrets encoded or split so no rule matches |

Every run keeps its reports for 90 days as build artifacts: test results (JUnit XML and the full output of every integration test), the database log, the vulnerability reports and the bills of materials. A test that fails once in many runs (two such failures were seen, cause unknown, before these checks existed) will now leave its full output behind.

Install scripts never run: CI installs with `npm ci --ignore-scripts`.

CI uses Node 22.23.5 (`.node-version`). The development machine ran 22.13.0 on 2026-11-27, which misses nine security releases; it should be upgraded to match. Node 22 reaches end of life on 2027-04-30.

### Run them locally

```
npm run typecheck
npm run lint
npm test
npm run test:integration
npm run security:secrets                                  # history and working files
npm run security:vulnerabilities -- femahousingsolution-db  # npm packages, then the image
npm run security:sbom                                     # reports/sbom/
```

Reports go to `reports/`, which git ignores.

### Lint rules

TypeScript 7 is not supported by typescript-eslint (it accepts TypeScript below 6.1 as of 2026-11-27), so the lint is oxlint, whose type-aware rules run on the TypeScript 7 compiler. It runs every rule in oxlint's "correctness" group, plus rules chosen for the bugs this code could have: promises not awaited or used where a value is expected (`no-floating-promises`, `no-misused-promises`, `await-thenable`), values turned into text as `[object Object]` (`no-base-to-string`, `restrict-template-expressions`), sorting without a comparison, switches that miss a case, `any`, `eval` and loose equality (`!= null` is allowed: it means null or undefined).

On first run it found 28 findings. None was a live bug. Changed for the better:

- The owner form's text fields are now typed so that only fields holding text can be passed, where before the accessibility answers (an object) could have been, and would have printed as `[object Object]`.
- A unit change's description now writes "not stated" for a missing value instead of "null", and an object as JSON.
- A test's stand-in network call read a request object as text; it now reads its address.
- Test sorts now say how they compare.

Three are marked as deliberate where they occur: two patterns that match control characters on purpose, and the load test's wrapper of the database client.

Not turned on: the rules that find casts the compiler cannot check (126 places, nearly all database rows cast to their row type). Checking rows against a schema as they are read would close that; it is not built.

## Against NIST's Secure Software Development Framework

The federal reference for how software should be built is NIST SP 800-218, the Secure Software Development Framework (SSDF), version 1.1, February 2022 (https://nvlpubs.nist.gov/nistpubs/SpecialPublications/NIST.SP.800-218.pdf). Version 1.2 (SP 800-218 Rev. 1) was an initial public draft on 2025-12-17 and is not final; the numbers below are version 1.1's.

Federal policy on it changed in 2026. OMB memorandum M-26-05 (2026-01-23) rescinded M-22-18 and M-23-16, which had required agencies to collect a signed attestation from each software producer. Agencies "may choose to use" the attestation form; it is no longer required. M-26-05 keeps the software inventory, points agencies to SP 800-218, and lets an agency require a software bill of materials by contract (https://www.whitehouse.gov/wp-content/uploads/2026/01/M-26-05-Adopting-a-Risk-based-Approach-to-Software-and-Hardware-Security.pdf). CISA's form, if FEMA asks for it, is signed by the producer's chief executive or an employee they designate.

What the checks here give as evidence, task by task. This is evidence toward those tasks, not an assessment, and not a claim that any task is met:

| SSDF task | Evidence here |
|---|---|
| PO.3.2 Follow recommended security practices for tools and toolchains | CI token can only read; actions pinned to commits, scanners to digests; no install scripts run |
| PO.4.1, PO.4.2 Define criteria for security checks and gather the information | the "fails the run when" column above; reports kept 90 days |
| PS.1.1 Protect all forms of code from unauthorized access and tampering | private repository; secret scan of every commit (branch protection and signed commits are not set up) |
| PS.3.2 Provenance data for all components, e.g. an SBOM | CycloneDX bills of materials on every run |
| PW.4.4 Verify third-party components comply throughout their life cycles | registry signature check, two vulnerability databases, on every run; the database image scanned |
| PW.7.2 Perform code review or analysis and triage what is found | type-aware lint and strict types on every run; one code review by reading (`docs/research/code-review-2026-11-21.md`) |
| PW.8.2 Test executable code and record the results | 1,199 unit and integration tests, results kept as JUnit files |
| RV.1.1 Gather information on vulnerabilities in the software and its components | vulnerability scans on every push and every Monday |

Not covered at all: threat modeling, penetration testing, testing the running screens from outside, signing what is released, and a written vulnerability response process.

## The database image

The image the development database and CI run on had 1,113 known vulnerabilities on Debian 12 (55 critical) by osv-scanner on 2026-11-27. Updating every package removed 4. On Debian 13 the same image has 791 (29 critical). The image was moved to Debian 13. Debian 12's full support ended on 2026-07-11; it now has long-term support only, to 2028-06-30 (https://www.debian.org/releases/bookworm/). Debian 13 has full support to 2028-08-09.

| Image | Critical | High | Medium | Low | Not scored |
|---|---|---|---|---|---|
| Debian 12, as built 2026-11-22 | 55 | 366 | 477 | 110 | 105 |
| Debian 12, every package updated | 55 | 362 | 477 | 110 | 105 |
| Debian 13, every package updated (now used) | 29 | 299 | 302 | 82 | 79 |

Every critical finding on Debian 13 is in a Debian package with no fixed version published: curl's library, gdal and hdf5 (which PostGIS needs for raster data), glibc, libxml2, tiff and cyrus-sasl. One glibc entry is CVE-2019-1010022, which glibc's maintainers dispute as a security issue. The base image's `gosu` is built with Go 1.24.6, which has published Go advisories. Updating packages cannot fix any of these until Debian publishes fixes, so the scan reports and does not fail.

What this means:

- **The image is for development and testing on synthetic data.** It listens on 127.0.0.1 only.
- **Where the system runs for FEMA is FEMA's decision** (still open). A managed PostgreSQL service with PostGIS, patched by its provider, would replace this image. If FEMA wants the database run as a container, the image needs its own work: PostGIS built without the raster libraries, and a base image with fewer packages.
- The scan runs on every push, so the numbers are seen as they change.

## Backups

```
npm run db:backup -- --out <new directory> --recipient-file <OpenPGP public key> [--databases dlth,dlth_geocoder]
npm run db:restore -- --from <backup directory>
```

Both need `DATABASE_URL` for an owner login. `--container` names the database container (default `femahousingsolution-db-1`); pg_dump and pg_restore run inside it, so their version is the server's.

**What a backup holds.** For each database, a pg_dump of one read-only snapshot. In the same snapshot: every table's row count and a checksum of its contents, the applied migrations, and the rows of any table that belongs to an extension, which pg_dump leaves out. The roles, with their password hashes, from `pg_dumpall --globals-only`.

**Encryption.** Every dump is encrypted with gpg to one OpenPGP public key as it is written. Nothing unencrypted is written to disk. Only the holder of the matching private key can restore. `manifest.json` beside the files holds counts and checksums only.

**What a restore checks.**

1. Before decrypting anything: every file's SHA-256 and size against the manifest. One changed byte stops the restore.
2. That the target does not already hold any of the databases with tables in it. A new server's empty first database is replaced.
3. While decrypting: that the decrypted bytes are the bytes that were dumped.
4. After restoring: every table's row count and content checksum, and the applied migrations, against the manifest. Any difference exits 1.
5. Each restored database is analyzed, so the planner has statistics.

### The restore drill, 2026-11-27

The development database was backed up and restored into a new server on Debian 13, then the development database itself was moved the same way. The Debian 12 data stays in its old Docker volume.

| | Backup | Restore |
|---|---|---|
| `dlth` (37 tables, 9,899 rows) | 0.6 s, 2.5 MB encrypted | 1.3 s |
| `dlth_geocoder` (53 tables, 2,233,721 rows) | 54 s, 687 MB encrypted | 54 s |
| Whole run | 55 s | 60 s |

After the move: every table's rows and checksums matched, `db:check-links` found nothing different, and all 615 unit and 584 integration tests passed, with the geocoder and school-district tests required to run.

The drill found two faults, both fixed before the move:

1. **Rows lost.** The geocoder extension keeps our loader profile in its own table, `tiger.loader_platform`, and pg_dump leaves such tables out. The first restore came back one row short there. It also brought back three Census tables switched on for loading that we had switched off. The row counts could not show that, because the number of rows was the same. The backup now copies those tables in the same snapshot, and the check compares contents as well as counts.
2. **Twenty-five seconds per address.** pg_restore leaves the planner no statistics. Until the restored geocoder was analyzed, one address took 25.5 s; after, 0.2 s. A geocoder test timed out on it. The restore now analyzes each database.

### What is not built

- **Point-in-time recovery.** A backup is a snapshot. Restoring loses everything after it, so nightly backups could lose up to a day. Recovery to the minute needs the database's write-ahead log archived continuously: a managed service's own backups, or a tool such as pgBackRest. Which one depends on where the system runs.
- **A schedule, a second site and retention.** Nothing runs backups on a timer, copies them elsewhere or deletes old ones.
- **Key custody.** Losing the private key loses every backup made to it. Who holds it, where, and how it is recovered are decisions for whoever runs the system. The drill used a throwaway key.
- **Size.** The checksum reads every row of every table, on another connection while the dump runs. That fits the geocoder's 2.2 million rows inside the dump's 54 s. A database many times larger would need the checksums sampled or taken from the dump instead.
