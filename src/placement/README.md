# Placements

A unit set aside for a household, and what became of it. Built 2026-11-23 (migrations 021 and 022). Synthetic data only.

A match run proposes a unit for a household and changes nothing. A placement is what a person does with a proposal.

## The life of a placement

```
proposal ──hold──▶ held ──lease signed──▶ leased ──lease ends──▶ ended
                    │                        │
                    ├─ declined              └─ unit withdrawn
                    ├─ released
                    ├─ expired
                    └─ unit withdrawn
```

| Step | Function (`placements.ts`) | Unit becomes | Household | May this pair be proposed again |
|---|---|---|---|---|
| Hold a proposed unit | `placeHold` | held | Left out of matching | |
| Give a hold more time | `extendHold` | stays held | Left out | |
| Lease signed | `confirmLease` | leased | Left out | |
| Household, landlord or FEMA says no | `declineHold` | available | Waiting again | No, until a person allows it |
| End a hold for any other reason | `releaseHold` | available | Waiting again | Yes |
| The hold's time runs out | `expireHolds` | available | Waiting again | Yes, until it has happened as often as `maxUnansweredHolds` allows; then no, until a person allows it |
| Take back a decline, or holds that ran out | `allowPairAgain` | | | Yes, from the next match run |
| The unit is withdrawn under a hold or lease | (registry, `changeUnitStatus`) | withdrawn | Waiting again | The unit is gone |
| Lease ends | `endLease` | available, or withdrawn when the caller says it cannot be offered again (sold, taken back, unfit) | Waiting again, or closed. The caller must say which. | Yes, while the unit is on offer |
| Household no longer needs housing | `closeHousehold` | | Left out of matching until reopened | |
| Undo a closure | `reopenHousehold` | | Waiting again | |

"Available" above becomes "paused" when a source said the unit was gone while it was held or leased and its landlord has not answered (see `src/intake/README.md`).

Every step but the first needs a reason. Every step writes a row in `placement_events` (or `placement_clearances`), an audit entry, and the unit's status change, in one transaction. Every function takes the time as an argument, as matching does.

## Placing a hold

`placeHold(session, { caseId, unitId }, policy, now)` holds the unit the newest match run proposes for that household. The caller names the unit it saw, not a run. Time has passed since the run, so the proposal is checked again and refused if:

- no match has been run, or the newest run did not include the household;
- the newest run proposes a different unit for the household, or none. Someone has run the match since the caller looked;
- the household has been closed, or already has a unit held or leased;
- the pair was declined, or left unanswered as often as the settings allow, and nobody has allowed it again;
- the unit fails any eligibility check now, under the policy the run used. That includes its status, and its vacancy confirmation having gone stale since the run.

A refusal says what failed. Two people taking up the same proposal at the same moment: one gets the hold, the other is refused.

A new match run no longer throws away the work of someone who was looking at the older one. If the new run proposes the same unit for the household, the hold goes through. If it proposes another, the hold is refused and the page shows the new proposals.

A proposal whose hold was released or ran out can be taken up again without another run, while it is still the newest run's proposal and the unit still passes every check.

## Settings (`policy.ts`)

| Setting | Default | Screen option |
|---|---|---|
| A hold lasts | 72 hours | `--hold-hours` |
| One extension adds | 72 hours, from the later of the time the hold runs out and the time of the extension | `--extension-hours` |
| Extensions allowed | 2 | `--max-extensions` |
| Holds of one unit for one household that may run out unanswered before the pair stops being proposed | 2 | `--max-unanswered-holds` |

Version `placement-2026-11-23.2`. A placement keeps the settings it was placed under, so changing them does not move a hold already running.

None of the four numbers has a source. FEMA's Individual Assistance Program and Policy Guide (v1.1, amended July 2025) and 44 CFR 206.110 to 206.117 were read for one on 2026-11-23 and give no time for an applicant to answer an offer and no time a unit is kept for one. They are FEMA's to set, which is why each is a start-up option and not a constant. They are in `docs/ASSUMPTIONS.md` with how each can be wrong.

## Holds that run out

The staff screen ends every hold whose time is up:

- on a timer, every 60 seconds while the screen is running (`holdExpiryEverySeconds`; zero turns it off);
- before it shows any placement page;
- before a match is run from it (`matchAfterExpiry` in `match.ts`, in the same transaction as the run).

Each is recorded under the name `system: hold expiry`, not under whoever happened to open the page. `runAndRecordMatch` refuses to run while an overdue hold has not been ended, so no caller can produce a run that leaves a free unit out.

While no screen is running for a disaster, nothing ends its holds. For that there is:

```
npm run placement:expire -- --disaster <declaration number> --actor "<name>"
```

Between a hold's time running out and the next tick (60 seconds at most while the screen runs), it can still be extended or turned into a lease. After the tick it cannot: the unit is back on offer, and a lease signed in time but recorded late needs a new hold.

## Taking back a decline or unanswered holds

`allowPairAgain(session, placementId, reason, now)` is for a decline recorded by mistake, a "no" whose reason has gone, or a household that could not be reached. Named by any one declined or expired placement of the pair, it clears every decline and every expiry of that unit for that household that still counts. The placements themselves do not change: each cleared one gets a row in `placement_clearances` saying who, when and why. From the next match run the pair is treated as never offered.

## What matching does with placements

`runAndRecordMatch` (registry) leaves out every household with a unit held or leased and every closed household, and gives the engine the pairs it must not propose, each with why: `declined` or `unanswered`. Such a pair fails a check (`not_declined` or `not_left_unanswered`), so the household's result says why that unit was not offered. The households left out and the excluded pairs are stored with the run's inputs, so a run can still be reproduced from what was stored.

Nothing is decided about a household that declines. 44 CFR 206.110(c) says an applicant is expected to accept the first offer and that unwarranted refusal may forfeit future assistance. Whether a refusal was unwarranted is FEMA's decision. The household's page counts the declines the household itself made, quotes the rule, and the household is still matched.

## The caseworker's pages (`screen/`, `board.ts`)

Served by the staff screen (`src/review/screen/server.ts`, `npm run review:serve`) to people given the caseworker role (`npm run auth:grant -- --role caseworker`). A reviewer who is not a caseworker cannot open them, and a caseworker who is not a reviewer cannot open the review pages; each refused attempt is recorded (`auth.not_permitted`). One person can hold both roles.

| Address | What it is |
|---|---|
| `/placements` | The newest run's proposals with a Hold button each, households waiting with no proposal and why, units held (soonest to run out first, under 24 hours in bold), units leased. A button runs the match. |
| `/placements/<id>` | One placement: the unit's rent, Fair Market Rent, utilities the rent covers, pets, accessibility claims, last vacancy confirmation and landlord contact; why it was proposed and what to check; its history; and the forms for what can be done next. |
| `/households/new` | Register a household: the caseworker interviews the survivor and enters the case ID from the system of record, the number of people, accessibility features needed, pets, up to three places to stay near (an address placed by the screen's geocoder, or a latitude and longitude), and the priority tier. Nothing personal is asked for or kept. A case ID already registered in the disaster is refused. |
| `/households/<ref>` | What matching holds of a household, its placements, the units not proposed to it and why, and the form to close or reopen it. |

A household is named in an address by a random `ref` (`households.ref`), never by its case ID, so no case ID reaches a browser history, a proxy log or the audit rows for refused requests. The ref cannot be changed. Case IDs appear in page text.

Each list shows at most 200 rows and says how many there are in all.

| File | What it holds |
|---|---|
| `placements.ts` | Every change to a placement or a household's closure. |
| `policy.ts` | The four settings and the arithmetic of a hold's time. |
| `match.ts` | `matchAfterExpiry`: end overdue holds, then run the match. |
| `board.ts` | What the pages read. Changes nothing. |
| `screen/routes.ts` | The addresses, and what each does. |
| `screen/pages.ts` | The pages. Pure functions from data to text. |
| `screen/register.ts` | The household registration form: its checks, address lookup for the places, and its page. |

## A caseworker's families, and watching for homes (migration 035)

Built 2026-12-06. A caseworker works one family at a time; the match still shares the homes out among every waiting family together, so that priority counts and no home is proposed twice.

- **Who works which family** (`caseload.ts`). `households.assigned_to` names one caseworker on the disaster. Registering a family gives it to the caseworker who registered it; anyone with the caseworker role can take a family on or give it to another caseworker. Each change is audited (`household.assigned`). It decides whose list a family is on, not who may act on it.
- **Homes that fit** (`unitsFittingHousehold` in `src/matching/engine.ts`). Every home on offer that passes every check for one family, with the same declined pairs a run leaves out, nearest first, straight-line distances. A home that fits is not a home the family will be proposed: the run decides that.
- **Watches** (`watch.ts`). A caseworker asks to be told when a new home fits a family within 2, 5, 10 or 20 km of every place it gave. The homes that fit when the watch starts are recorded as known and never shown as news. `checkWatches` runs with hold expiry (the screen's timer, and before every caseworker page) under `system: watch check`: a home that starts to fit is recorded once; one that stops fitting is marked gone, and if it fits again it is news again. A watch stops by itself when its family is closed or has a home held or leased. Nobody is sent anything: the family's caseworker sees the homes on the Alerts tab, and opening a home from it marks it read.

| Address | What it is |
|---|---|
| `/households` | My families: the caseworker's own families, where each stands and its home; the families nobody has taken on. |
| `/households/<ref>` | One family: the home proposed for it, the other homes that fit, a map, why other homes do not fit, its watch, then what is below. |
| `/homes/<unit>?for=<ref>` | One home, without holding it: photographs, map, distances to the family's places, its facts, and a Hold button only when the newest run proposes it to that family. |
| `/alerts` | The homes watches found for this caseworker's families. |
| `/placements` | All households: the whole disaster at once, as before. |

Checking every watch loads every home and every watched family, once a minute and before each caseworker page. That is nothing at the demo's size; for thousands of watched families it would want the check moved to the timer alone.

## What the database enforces

- A placement can only be made for a pair a match run proposed (foreign key to `match_results`), and a run proposes a unit to one household.
- One open placement (held or leased) per unit, and one per household.
- A unit and its placement agree, both ways: a held unit has a held placement and a leased unit a leased one, and a unit cannot be made held or leased without one. Checked when the transaction ends. Withdrawing a unit closes its placement.
- A placement moves forward only. A hold changes only by being extended. A closed placement never changes. Nothing is deleted.
- The application cannot change which household, unit or run a placement is for, when it began, or its settings.
- A clearance can be written only for a declined or expired placement, once, and is never changed or deleted.
- A household's ref never changes.
- Row-level security per disaster, as everywhere else.

## What is not built

- Any warning that a hold is about to run out beyond the bold time on the list. Nobody is sent anything, for holds or for watches.
- Telling the household or the landlord anything.
- Offering a household more than one unit at a time, or a waiting list for a unit.
- Lease terms, dates or documents. `leased` records that a person said the lease was signed, and when.
- E-signature and handoff to case management.
- Changing a household's needs after registration.
- Any decision about a household that refuses offers. The screen counts and shows; FEMA decides.
- Paging past the first 200 rows of a list.
