# Owner screen

Where a property owner or manager offers a unit for one disaster, changes it, confirms it is still available, or withdraws it. Built 2026-11-23 (migration 025). Synthetic data only. Never run against a real identity provider.

## How it works

1. **The owner signs in** through an identity provider with OpenID Connect, the same code staff sign-in uses (`src/auth/identity-provider.ts`). No password is held or seen.
2. **No one has to give them access.** The first sign-in makes an entry account (migration 019): the provider's issuer and its identifier for the person, nothing more. A session is a row in `owner_sessions` (migration 025), separate from staff sessions: an owner's session opens nothing on the staff screen.
3. **Everything an owner does is a record sent through intake** under their own account, with the landlord-entry adapter, as any owner-entry record is (`units.ts`). Nothing here writes to the registry itself. The account rule, the joining checks, the rent limit, program fit and the review queue all apply unchanged.

| The owner | What is sent to intake |
|---|---|
| Offers a unit | The form as a landlord-entry record, under a new submission id the screen makes (a UUID) |
| Changes details | The whole form again, under the same submission id |
| Says it is still available | Their own latest record sent again, marked "vacant now". Intake takes that as a vacancy confirmation, and as the answer to a source that said the unit was gone. |
| Withdraws it | A withdrawal of the submission, with their reason if they give one. Must tick that they mean it. |

## Limits on an account

- **Open units.** One account may have at most 10 units that are not withdrawn (`--max-units`, `DEFAULT_MAX_OPEN_UNITS_PER_ACCOUNT`), unless an administrator has set another number for it (migration 030). Past that, offering another is refused and nothing is sent to intake. A withdrawn unit frees its place. The home page shows the owner their account number and limit. Our choice: enough for a small owner or manager, too few to fill the review queue. A manager with more is for the connection to managers' software, which is not built, and FEMA's property finders would need a higher limit on a screen of their own.
- **New accounts wait for a reviewer** (migration 027), where the source says so: `npm run owner:source -- --name ... --new-accounts-wait`. A new unit from an account no reviewer has vouched for is rejected for review, not registered. The owner sees "Being checked". On the record's page a reviewer can vouch for the account, with what satisfied them; the record is run again, and the account's later units go through as usual. The vouch cannot be taken back. A withdrawal never waits, and neither does a change to a unit already registered. Off unless the source is made with it, because it slows the surge; there is no command to change it later.

## Answering a vacancy request

A vacancy request's message carries a one-time link to `/answer/<token>` on this screen (`src/messaging/README.md`). That page needs no sign-in, shows only the unit's address, and takes yes or no once.

## What an owner sees

Only their own submissions, found by `raw_records.entry_account_id`, and a unit only through a link that is theirs (`unit_sources.entry_account_id`). Another owner's unit is "not found", for viewing and for every action.

Only what they sent. Values another source gave the same unit are never shown: a feed's licence may not allow it, and they are not the owner's. Intake's reasons are never shown either: they can name another account, and they are written for staff. The owner sees one of these:

| Status | When |
|---|---|
| On offer | Available, classified Direct Lease, confirmed within the matching policy's vacancy age (72 hours) |
| Please confirm it is still available | The same, with no confirmation that recent |
| Paused: please confirm | A source said the unit is gone |
| Set aside by FEMA | A caseworker holds it for a household. Nothing about the household is shown. |
| Leased through FEMA | Leased |
| Withdrawn | Withdrawn |
| Being checked | Not registered yet (intake rejected the record for a person), or program fit not decided |
| Not offered under Direct Lease | Classified as a Rental Assistance referral |

"Your latest change is being checked" is added when the unit is registered and the owner's latest record was rejected for review, for example a change to a unit that is held.

## The form (`form.ts`)

Every field is checked with a plain reason before anything is sent, and the form comes back with what was typed. Intake checks the record again.

- **The statement.** A box the owner must tick: that they own or manage the unit and may let it, and what they entered is true. It is a statement, not proof. Its wording is a placeholder for FEMA, and its text and version go into every record (`attestation`). The raw record keeps it; `units.source_extra` keeps it too for a source that keeps converted listings, as the one `npm run owner:source` makes does.
- **Accessibility.** Yes, no or not sure for each feature. "Not sure" is the default and is stored as unknown, never as no. A yes is recorded as the landlord's word (`landlord_attested`), which matching flags for inspection.
- **The wording of every label is ours.** FEMA has not reviewed it. The accessibility labels in particular describe features in plain words and do not quote UFAS or the ADA standards.

## Sign-in through Login.gov

Login.gov is the likely provider for owners. Its documentation (read 2026-11-23, developers.login.gov) shapes four settings of `npm run owner:serve`:

- `--auth-time-from-userinfo`: Login.gov's identity token leaves out the time of sign-in; its userinfo response gives it. Without this setting every Login.gov sign-in is refused. With it, `max_age` is not sent, since Login.gov does not document it.
- `--prompt select_account`: Login.gov requires it.
- `--acr urn:acr.login.gov:auth-only` (email, password and a second factor, no identity check) or `urn:acr.login.gov:verified` (identity verified). Which one owners need is FEMA's decision.
- `--client-key`: private_key_jwt, which Login.gov prefers for web applications.

Production use needs an interagency agreement between FEMA and Login.gov and an address on an authorized system. Neither exists. The stand-in provider has a mode that behaves as Login.gov documents (`authTimeOnlyInUserInfo`); the tests use it. That is not a test against Login.gov.

## Commands

```
npm run owner:source -- --name "Owner entry, DR-0000"      # as the owner (DATABASE_URL); prints the source id
npm run owner:serve  -- --disaster DR-0000 --source <id> --issuer <provider> --client-id <id> [--acr ...] [--prompt ...] [--auth-time-from-userinfo]
npm run owner:a11y                                          # accessibility scan, in a throwaway database
```

`owner:serve` needs `SERVICE_DATABASE_URL` (`npm run db:service-login`). With `GEOCODER_DATABASE_URL` set, units are placed on the map from their address; without it every new unit waits for a reviewer.

## Files

| File | What it does |
|---|---|
| `sessions.ts` | Owner accounts and sessions. |
| `form.ts` | The form, read and checked, and turned into a landlord-entry record; and back, for changing a unit. Pure. |
| `units.ts` | The owner's units and where each stands; offering, changing, confirming and withdrawing, each through intake. |
| `screen/pages.ts` | The pages. Pure. |
| `screen/server.ts` | The web server. Shares the staff screen's guards (`src/auth/web.ts`) and stylesheet. |
| `db/migrations/025_owner_sessions.sql` | `owner_sessions` and its rules. |

## What is not built

- **Proof that a person may let the unit.** No source of ownership records is connected, and none covers the country. What exists is the statement, and, where a source is set to make new accounts wait, a reviewer's vouch (below). Without the vouch a false unit is caught, if at all, by a reviewer or at inspection.
- **A limit on how often an account may offer.** The number of open units is limited (below); the rate is not.
- **Showing a signed-in owner their open vacancy requests.** They answer on the message's link. "Still available" records a confirmation, and a confirmation made after a request takes that request off the queue (`listOpenRequests`), but the request itself is not recorded as answered.
- **Languages other than English.**
- **Owners with units in more than one disaster** sign in to each disaster's screen separately.
- **A manager with many units** sends a spreadsheet, or their software sends units through the manager API (`src/manager/README.md`).
- **Photos and documents.**

How this can go wrong is in `docs/ASSUMPTIONS.md` under "Owner screen".
