# Intake

Takes listing records from each source and gets them into the unit registry. Sources are licensed data feeds, APIs and direct landlord entry. Synthetic data only so far.

## Path of one record (`pipeline.ts`, `ingestRecord`)

1. The source's adapter converts the record to the canonical listing, reads it as a removal, or says why it can do neither.
2. From a source people enter units into? It must name the signed-in account that sent it, and a submission already held must belong to that account ("Who may enter, change and withdraw a unit" below). Otherwise reject for review.
3. A removal, or a record this source sent before? Follow "Records that arrive again" below and stop.
4. No map location on the record? Work it out from the address (geocoding, below). If the address cannot be placed with confidence, reject for review. A map location on the record? Compare it with the record's own address ("A map location sent with a record", below). If the two disagree, reject for review.
5. Could the record be a unit already held? Find every held unit it could be taken for and decide ("One unit from several sources" below). Exactly one unit at the same address passing every check: join the record to it, work the unit out again from all its sources and stop: updated, or duplicate if nothing changed. Anything else that could be the same unit: reject for review. Nothing that could: carry on.
6. Look up the Fair Market Rent for the location and bedroom count, from the newest fiscal year in force on the day of processing (a fiscal year starts October 1 of the year before, US Eastern). No area, more than one, or only a year that has not started: reject.
7. Classify program fit from the property's use.
8. Find or add the landlord contact, register the unit, and record the vacancy confirmation if the landlord gave one.

Every record is stored in `raw_records` with the outcome and the reason, whichever step it stopped at. It is stored twice: as the JSON text intake wrote, and as jsonb for searching. The checksum is of the text and the database checks it, so it can be recomputed from the row. The text is ours; the bytes the source sent are not kept, because intake is handed a record that has already been read. A record the database cannot hold (a NUL or a broken character) is rejected with a note in its place.

Records under one identifier, and records for one street address whatever unit they name, are taken one at a time (`lockSourceRecord`, `lockAddressKey` in `store.ts`), so two arriving together cannot both register the unit.

| Outcome | Meaning |
|---|---|
| accepted | A new unit was registered. |
| duplicate | The unit is already held and the record changes nothing. |
| updated | The record changed a unit that is already held. |
| removed | The landlord who registered the unit withdrew it. |
| paused | A source said the unit is gone. It is off offer until its owner or manager confirms it is still vacant, or a reviewer restores it. |
| ignored | Nothing changed and nobody needs to look. |
| rejected | Nothing changed and a person needs to look. Names the unit when it concerns one. |

## What is kept with a unit

- The address in parts (street line, unit, city, state, ZIP) as well as in one line.
- The converted listing as last applied, only for a source whose `data_sources.keep_converted_listing` is true. Off by default: for a feed, the licence decides whether our converted copy may outlive the raw payload. Turn it on for landlord entry.
- For a geocoded unit, the acceptance rules in force when it was placed.
- Ten details as fields of their own (`domain/details.ts`): bathrooms (halves allowed), living area in square feet, date available, shortest lease in months, furnished, utilities in the rent, parking spaces, floor level, property type, year built. Each is empty when the source did not state it. Empty never means "no". These are kept for every source, like bedrooms and rent. Matching does not use them yet.
- Everything else the source sent, exactly as sent, in `units.source_extra`. Only for a source whose `keep_converted_listing` is true, the same flag as the converted listing. Nothing reads it.

What each adapter puts in `source_extra`:

- Landlord entry: any field the form does not define, at any depth.
- RESO feed: every field the adapter does not read, plus every field it reads only by interpreting it (pets, accessibility features, the bathroom counts, living area and its unit, lease term, furnished, what the owner pays, parking, property subtype, date available, year built, the one-line address). Agent fields are included only when no contact could be made from them.

How the RESO adapter reads the details (checked against Data Dictionary 1.7, 2.0 and 2.1; see `docs/research/reso-and-fmr-verification.md`). A detail it cannot read with certainty stays empty, and the record is never refused over one.

| Detail | Read from | Left empty when |
|---|---|---|
| bathrooms | BathroomsFull plus half of BathroomsHalf | BathroomsFull is missing, or the record reports three-quarter, one-quarter or partial baths. BathroomsTotalInteger is not used: it counts a half bath as one. |
| living area | LivingArea | LivingAreaUnits is not "Square Feet". The standard names no default unit. |
| date available | AvailabilityDate | Not a plain date. |
| shortest lease | LeaseTerm: Month To Month is 1, then 3, 6, 9, 12, 24 Months | Negotiable, None, Other, Renewal Option, Short Term Lease, Weekly, local values. |
| furnished | Furnished | Negotiable, local values. |
| utilities in the rent | OwnerPays: Electricity, Gas, Water, Sewer, Trash Collection, Internet | The list has All Utilities, Other or See Remarks. |
| parking spaces | ParkingTotal | Not a whole number from 0 to 50. |
| floor level | Not read | Always. EntryLevel does not say which number is the ground floor. |
| property type | PropertySubType | Not a standard dwelling type. |
| year built | YearBuilt | Not a whole year. |

## One unit from several sources

A unit is linked to every source record that carries it (`unit_sources`), the record it was registered from included. Each link holds what that source itself says (`stated`), the record that said it, when the source was first seen, when it last offered the unit and when it last said the unit was gone. The unit's own values are worked out from its links (`src/registry/master.ts`, `deriveMaster`), and `units.value_origins` records which link each value came from. The same links always give the same unit. `npm run db:check-links` works every unit out again and reports any that differs, and any link filed under an address its source does not state.

Every data source has a class (`data_sources.source_class`): `owner_entry`, `manager_sync`, `mls` or `rental_data_api`. The class decides whose word is taken:

| Value | Whose word |
|---|---|
| Rent, pets, lease length, date available, furnished, utilities, parking, property use | Owner entry, manager sync, MLS, rental-data API |
| Bedrooms, bathrooms, living area, year built, property type, floor | MLS, manager sync, owner entry, rental-data API. For each detail, the first source in that order that states it. |
| Contact | The first in the owner-entry order that gave one |
| Accessibility, per feature | The strongest evidence, whoever states it. A finding already held stays unless matched or outranked, so it outlives the record that carried it. |
| Address | The record the unit was registered from |
| Map location | Fixed when the unit is registered |

Within one class the statement made most recently wins. A link whose source has said the unit is gone decides nothing. A link made before migration 015 has no values kept and decides nothing until its source sends the record again.

**Which held units a record could be** (`candidates.ts`). Every link keeps the address its own source gave, as a comparison key (`unit_sources.address_key`, STREET|UNIT|ZIP), so a unit is found under any address one of its sources uses. A held unit is a candidate for a record at one of two levels:

| Level | When | What intake does by itself |
|---|---|---|
| Unit | One of the unit's sources gives exactly the record's street, unit designator and ZIP. | Joins when exactly one such unit passes every check below, is not withdrawn, and is not still on offer from the record's own source under another identifier. Otherwise rejects for review: one that fails a check, one that is withdrawn, one its own source already lists, or several the record fits equally. |
| Building | Same street and ZIP, and one side names a unit where the other names none ("12 Oak St" against "12 Oak St Apt 4"). | Never joins. If nothing that could be compared differs, rejects for review. If a check fails, registers the record as its own unit and says so in the outcome. |

**A source lists a unit once.** A record whose own source still shows the unit on offer under another identifier is not joined: it is more likely a second unit at an address that names no unit numbers than the same unit listed twice, and merging two units loses one. It is rejected for review, where a person says same unit or different unit. For a source people enter units into, "its own source" means the same account: a second account entering an address another account entered is already rejected under the account rule. Once the source has said the first listing is gone, a new identifier at the address joins as before, which is how a listing that was re-keyed carries on.

Two records that both name a unit, and name different ones, are never compared. A unit a reviewer has said the record is not (`unit_distinctions`) is never a candidate for that source record again, unless a merge took that decision back (`unit_distinction_withdrawals`, migration 028). The same reading of the candidates is used by intake, by the review screen and by the review decisions (`findCandidates`, `chooseAmong`).

**Joining a record to a unit another record produced** (`applyNewLink`, `merge-checks.ts`). The checks:

| Check | Rule | If it fails |
|---|---|---|
| Location | Within 250 m | Rejected for review, not joined |
| Bedrooms | Equal | Rejected for review, not joined |
| Bathrooms | Equal where both state them | Rejected for review, not joined |
| Living area | Within 10% where both state it | Rejected for review, not joined |
| Rent | More than 10% apart | Joined. The difference is in the record's outcome and on the unit page. |

The checks, the values compared and the rules in force are kept on the link (`linked_on`). A record that passes is joined and the unit is worked out again. If the unit is held, leased or withdrawn and joining would change it, the record is rejected for review and not joined.

A reviewer can join a record whatever the checks said (`src/review/README.md`). The link then also keeps who decided (`linked_on.decidedBy`) and where the record itself put the unit (`linked_on.recordLocation`). The unit's own location does not move.

## Records that arrive again

Every raw record is stored with the source's own identifier for it (`source_ref`, empty when the record could not be read) and its order of arrival, so review can tell whether a source has sent a record again since.

**Which record is newer** (`ingestRecord`, migration 023). A source may state when it last changed a record; the RESO adapter reads `ModificationTimestamp`, and owner entry states none. The time is kept in `raw_records.source_modified_at`.

- A record whose time is earlier than the time of the record it has to follow changes nothing and is marked `out_of_order` (migration 024). The record to follow is the last one to arrive under the same source and identifier, in the same disaster, that carries a time and was not itself marked. A rejected record counts.
  - The same record, to the byte, as one already received: outcome `ignored`. A replay.
  - Anything else: outcome `rejected`, so it waits in the review queue. It is the only copy of what the source said then, and may be a correction stamped with an old time, an old "gone" or an old offer. A reviewer applies it with a reason (`applyOlder`, used only by `applyLateRecord` in `src/review/decisions.ts`) or closes it.
- A record applied that way becomes the record to follow. The record it was applied over, sent again unchanged, is stored as `ignored` and marked; anything the source changes afterwards is taken as usual.
- A marked record is never "the newest" under its identifier and nothing that arrives later is measured against it.
- Equal times, or no time on either record: the order of arrival decides, as it did before.
- A time with no `Z` or offset is taken as not stated. So is anything that is not a timestamp. The record is still taken, and the outcome's detail quotes what was sent (first 80 characters).
- A time more than 5 minutes after the moment of receipt is not believed and not kept; the outcome's detail says so, and the record is ordered by arrival.
- Review is not blocked by a late record: "sent again since" does not count a marked record (`src/review/README.md`).

How this goes wrong is in `docs/ASSUMPTIONS.md`: nothing in RESO promises the time never moves backwards, so the late record with new content is a person's call, and a source that sends out of order makes work.

**A source sends a record it sent before** (`applyResend`):

- A different address from the one this source gave before, or a location more than 250 m from the unit's: rejected for review. The unit is never moved and the address is not geocoded again. For a link a reviewer made, the distance is measured from where that source's record put the unit when it was joined, since that may itself be more than 250 m from the unit.
- A link made before migration 015 is put through the joining checks the first time its source restates it.
- The unit is available or paused: the link takes what the record says and the unit is worked out again from all its links. Each changed field is written to `unit_changes` with the value before and after (append-only). A paused unit stays paused whatever the record says, including the source that said "gone" offering it again. The one exception: an owner-entry record that says "vacant now", received after the source's "gone", is the landlord's confirmation and puts the unit back on offer. When the record changes what the source says but another source outranks it on every point, the outcome is duplicate and says so.
- The unit is held, leased or withdrawn and the record would change it: rejected for review. The link keeps what it said before.
- A leased or withdrawn unit whose landlord says "vacant now": rejected for review.
- The unit is withdrawn and nothing differs: rejected for review. The source is offering a unit that was taken back. A reviewer can relist it from that record (`src/review/README.md`).
- Nothing differs otherwise: duplicate. A landlord's "vacant now" is still recorded as a vacancy confirmation.
- A changed property use changes the program fit, unless a reviewer has set the fit (`program_fit_reviewed`). Then the stated use is updated and the fit stays.

How values change (`updates.ts`, `diffMaster`, no database):

- Bedroom count changes: the rent limit is looked up again.
- Rent rises, or the rent limit falls: an approval to exceed the limit is taken back to "none".
- A detail no source that still offers the unit states goes back to empty, with the old value in the history.
- A different contact: the unit moves to that landlord record. The old landlord record is not edited. A contact is only created when the record is applied.
- `source_extra` and the kept listing follow the record the unit was registered from, for a source whose `keep_converted_listing` is true. No history: feeds change timestamps on every send.

**A source says a unit is gone** (`applyRemoval`). A landlord sends `{ submissionId, withdraw: true, reason? }`. A feed sends the lease listing with any status other than Active. A listing missing from a source's full run counts the same ("A listing that drops out", below).

Only its landlord withdraws a unit: by withdrawing the record it was registered from, or another submission of the same owner account on the same source (a unit withdrawn, offered again as a new submission and relisted by a reviewer). Another account's withdrawal is a "gone" like any other.

| Unit is | Landlord withdraws the registering record | Any other "gone" |
|---|---|---|
| available | withdrawn (removed) | paused |
| paused | withdrawn (removed) | stays paused; the time of the latest "gone" moves forward |
| held | withdrawn, hold ends (removed) | status stays; the "gone" is kept and pauses the unit when the hold ends |
| leased | rejected for review | status stays; the "gone" is kept and pauses the unit if it comes back on offer |
| already withdrawn | ignored | ignored |

"Any other gone" is a feed that stops offering the unit (whether or not the unit was registered from it), a listing missing from a full run, and a landlord withdrawing a record that was joined to a unit somebody else registered.

- The source's link is marked gone with the time. Its word is no longer taken and the unit is worked out again without it. For a held or leased unit that would change a value, the record is rejected for review and nothing is kept, not even the "gone".
- **Paused** is a status of its own (migration 017). A paused unit is never matched. `units.unanswered_gone_at` holds when the latest "gone" was received. The database refuses an available unit that carries one and a paused unit without one, and nothing but a source's word pauses a unit (`recordSaidGone` in `src/registry/repository.ts`).
- What puts a paused unit back: its owner or manager answering "still vacant" to a vacancy request, dated after the "gone" (`vacancy.ts`); an owner-entry record saying "vacant now", received after it; or a reviewer (`src/review/README.md`). An answer dated before the "gone" does not. An answer of "no longer vacant" withdraws the unit.
- A vacancy request is due at once for a paused unit, and for a held unit carrying a "gone", without waiting for the 48 hours. A unit with no contact is never asked; only a reviewer can restore it.
- A "gone" received before the landlord's latest confirmation has already been answered: the link is marked and the status does not change. This happens only when an old record is run again in review.

A record nobody holds: ignored.

**A reviewer takes a record off a unit** (`unlinkRecord` in `pipeline.ts`, called by `separateRecord` in `src/review/decisions.ts`). The link is removed by the database function `separate_unit_source`, which first copies it whole into `unit_source_separations`. The application role has no right to delete from any table, and the table refuses a delete from anyone, the owner included, unless the same transaction wrote the separation; the link a unit was registered from is never removed. The pair is written to `unit_distinctions`, so intake does not join the record to that unit again. The unit is then worked out from the links that are left, with each change in `unit_changes`. If none of them still offers the unit, the unit takes what they last said and is paused.

## A listing that drops out (`reconcile.ts`, `reconcileSource`)

Most feeds stop sending a listing instead of saying it was removed. `reconcileSource` is handed one full run of a source: when the run began and finished, whether the source delivered its whole set, and the source's identifier for every listing it has on offer. It compares that with the listings held from the source as on offer in this disaster, and puts each missing one through intake as that source saying "gone" (`adapters/reconciliation.ts`), which pauses the unit as above. The raw record of each says which run it was missing from.

| Result | When | What changes |
|---|---|---|
| applied | The run is complete and not missing too much | Each missing listing is treated as "gone" |
| incomplete | The caller says the source did not deliver its whole set | Nothing |
| refused | Complete, but missing more than 5 listings and more than 20% of those held as on offer | Nothing, until a person applies it (`allowLargeDrop`) |

- A listing first seen, or last seen on offer, after the run began is left alone.
- A run that began before one already applied for the source is refused with an error. So is a run for an owner-entry source: there is no full set, and silence from an owner is what the vacancy check is for.
- Every run is one append-only row in `source_runs` (count and checksum of the identifiers, not the identifiers) and one audit entry, in the same transaction as what it changed.
- A listing an applied run does carry is marked as seen on offer at the time the run began. An incomplete or refused run marks nothing.
- Nothing fetches a run and nothing schedules one. Whatever talks to a feed hands the set in. Neither is built.

## The vacancy queue (`vacancy.ts`, `sightings.ts`)

`requestDueConfirmations` decides which landlords to ask whether a unit is still vacant, and records one request for each. `listOpenRequests` gives the sender the requests still worth sending, in the same order. Sending, and answering on a link, are in `src/messaging/README.md` (stand-in sender only).

**Independent sightings.** Sources are grouped by where their listings come from: the owner or manager directly (`owner_entry`, `manager_sync`), and an MLS (`mls`). A rental-data API belongs to no group, because it does not say where its listings came from. A unit's independent sightings are the number of groups with at least one source showing it on offer now: 0, 1 or 2. Two sources in one group count once.

A source shows a unit on offer when its link is offered and it last showed the unit within 168 hours (`sightingCountsForHours`). An owner or manager types a unit in once and does not send it again, so their source also counts when the contact it gave is the unit's contact and that contact confirmed the unit vacant within the same period. A listing agent's confirmation does not make a quiet MLS feed count: the feed has to show the listing, in a record or in an applied full run.

**Order.** The earlier a request, the sooner it should go out.

1. Units a source has said are gone: paused units, then held units carrying a "gone", longest waiting first.
2. Then more independent sightings before fewer.
3. Then units never confirmed, then the oldest confirmation, then the unit id.

Each request keeps why it was made (`said_gone`, `never_confirmed`, `confirmation_ageing`) and the number of sightings at that moment (migration 018). Requests made before migration 018 have neither. Request identifiers within one call rise in queue order.

- A source saying a unit is gone makes a `said_gone` request due at once, even while an ordinary request for the unit is open. The unit then has two open requests; `listOpenRequests` gives only the newer one. An answer to either counts.
- `listOpenRequests` leaves out a request that has expired, has been answered, was made before a later confirmation of the unit by any route, or is for a unit that is no longer available, paused or held.
- "Two sources disagreeing" in the design is read as disagreeing on whether the unit is on offer. One of them has then said "gone", which pauses the unit and makes the request due. Sources disagreeing on a value such as rent is a matter for the merge checks and review, not for the landlord.

## Who may enter, change and withdraw a unit (`pipeline.ts`, `store.ts` `findOrCreateEntryAccount`)

An owner's word decides a unit's rent and whether it is vacant, and outranks every feed. So a record for an owner-entry source counts only with the account that sent it.

- **The account.** Whatever stands in front of intake signs the person in and passes `enteredBy`: the identity provider that vouched for them (issuer) and its identifier for the person (subject). Intake keeps the pair in `entry_accounts`, once per disaster, and nothing else about the person. Intake does not check the sign-in. Nothing that signs an owner in is built.
- **Every record keeps its account** (`raw_records.entry_account_id`), including one that cannot be read.
- **No account, no effect.** An owner-entry record without `enteredBy` is rejected for review.
- **A submission belongs to the account that first entered it** (`unit_sources.entry_account_id`, set when the link is made; the application cannot change it). A later record under the same submission identifier from any other account is rejected for review and changes nothing: no new rent, no "vacant now", no withdrawal.
- **Two accounts are not joined to one unit by a record.** An owner-entry record for the address of a unit another account entered is rejected for review. A reviewer's "same unit" joins it, and the account is then one of the unit's sources. The same account entering an address twice is joined as before, and so is an owner entering a unit a feed supplied, or a feed carrying a unit an owner entered.
- **`enteredBy` for any other kind of source** is a mistake in the caller and throws. So does an issuer or subject that is empty or too long.
- **Review runs a record again as the account that sent it**, never as the reviewer. A record that named no account still names none.
- **A link made before migration 019 has no account**, so no record under it is applied and no other account's record is joined to its unit. In the development database that is every owner-entered unit of the two synthetic disasters made before 019. Vacancy answers and reviewers still act on those units.

What this does not do: an account shows who sent a record, not that they own the unit. Contacts (`landlords`) are not tied to accounts. An account cannot be closed, and a submission cannot be moved to another account.

## Files

| File | What it does |
|---|---|
| `canonical.ts` | The one validated listing format every source is converted to. The details schema is in `src/domain/details.ts`. |
| `adapters/adapter.ts` | What an adapter must do. Adapters never touch the database or network. |
| `adapters/landlord-entry.ts` | Our own submission form. Answers count as landlord attested. |
| `adapters/index.ts` | Finds the adapter for a stored record's format, so review can run a record again. |
| `adapters/reconciliation.ts` | Reads "missing from a full run" as the source saying the listing is gone. |
| `reconcile.ts` | Compares a source's full run with what is held from it, records the run, and puts each missing listing through intake. |
| `adapters/reso.ts` | Feeds using RESO Data Dictionary field names. Active lease listings; any other status is a removal. |
| `address.ts` | Address comparison key for spotting the same unit from two sources, and the same key without the unit designator. |
| `candidates.ts` | The held units a record could be, and what intake does about them. The decision itself uses no database. |
| `geocoding/geocoder.ts` | What a geocoder must do, and the rules for when its answer may be used. |
| `geocoding/tiger.ts` | The geocoder we run ourselves, on Census TIGER/Line street data. |
| `geocoding/location-check.ts` | Compares a map location that came with a record with the record's own address. The judgement itself uses no database. |
| `program-fit.ts` | Direct Lease, Rental Assistance referral, or undetermined, with the reason. |
| `fmr.ts` | Fair Market Rent for a bedroom count, including HUD's rule above four bedrooms. |
| `updates.ts` | What a record states as a source's word, and the difference between a unit and what its links now give. |
| `merge-checks.ts` | The checks made before a record is joined to a unit another record produced. No database. |
| `links-check.ts` | Works every unit out again from its links and reports any that differs, and any link filed under an address other than the one its source states. |
| `pipeline.ts` | The steps above, in one transaction per record, and the rule for which account may speak for a submission. |
| `store.ts` | Intake's database access, the FMR area setup and the raw-payload purge. |
| `hud-fmr/xlsx.ts` | Reads cell values out of an Excel workbook. |
| `hud-fmr/county-file.ts` | Reads and checks HUD's county-level rent file, grouping its rows into rent areas. |
| `hud-fmr/release.ts` | The release file that pins a HUD workbook by checksum and carries what a person read from HUD's documents. |
| `hud-fmr/boundaries.ts` | County outlines, from the Census data the geocoder holds. |
| `hud-fmr/load.ts` | Decides what to load for a disaster and writes it, with a load record and audit entry. |
| `sightings.ts` | Which groups of sources show a unit on offer, why a landlord is asked, and the order of the queue. No database. |
| `vacancy.ts` | Decides which landlords are due a vacancy check and in what order, records requests and answers, and lists the open requests for a sender. Does not send anything. |
| `synthetic/reso-feed.ts` | Made-up feed records for tests. |

## Geocoding

A landlord types an address, not coordinates. The geocoder turns the address into a map location using Census TIGER/Line street data held in our own database (`dlth_geocoder`), so no address is sent to an outside service.

A geocoder always offers its best guess, and it scores some wrong guesses well. Asked for 9999 N State St, it returns 398 N State St with a score of 10. So `judgeCandidates` takes a match only when all of these hold:

- the house number, street name, ZIP code and state are the ones typed (street type, such as St or Ave, is not compared)
- a direction that was typed (N, S, E, W) has not changed to another
- a typed direction is missing from the match only on a street whose name is not a number, and only when none of the ten best candidates has that house number and street name more than 100 m away
- the geocoder's score is 20 or better (0 is exact)
- no second match scores the same from a different place

Measured on two samples of Utah addresses, 2,740 and 2,715 (`docs/research/geocoder-accuracy-trial.md`): 74.6% and 74.9% accepted, accepted locations a median 30 m and 31 m from the address point. The score limit never decided a case; the agreement rules did. Utah's street data often leaves the direction off a named street, which is why the fourth rule exists; requiring every direction accepted 58.4%.

Anything else is rejected with the reason and the closest match, for a person to look at. A unit placed this way records `location_source = geocoded`, the score, the matched address and the data year.

A reviewer can give the location of a record rejected here (`src/review/README.md`). Intake takes that location through `IntakeOptions.placement`, records `location_source = reviewer_placed` with no geocoder fields, and applies every later step as usual. Intake refuses the option for a record whose own location is not in doubt (next section), that withdraws a unit, or that is about a unit already registered.

### A map location sent with a record

A feed sends coordinates with every listing, and a landlord may. They are usually better than a geocoded point, which is on the street and not on the building. They can also be plainly wrong: a transposed digit, the listing office, a default point for the city. A wrong point puts the unit in the wrong rent area and at the wrong distance from a household. So when intake is given the street data (`IntakeOptions.geocoder` and `places`), a new listing's own location is compared with its own address before it is used (`geocoding/location-check.ts`):

| What the street data says | Result | What intake does |
|---|---|---|
| It places the address, 1,000 m or less from the record's point | Agrees, by address | Uses the record's point. |
| It places the address more than 1,000 m from the record's point | In doubt | Rejects for review. |
| It cannot place the address, and the point is in another state than the address names, or in none | In doubt | Rejects for review. |
| It cannot place the address, and a road with the address's street name is within 1,000 m of the point | Agrees, by street | Uses the record's point. |
| It cannot place the address, and nothing else can be compared (the street is not in the data, or the state's streets are not loaded) | Unconfirmed | Uses the record's point and says so. |

The unit always keeps the record's point, never the geocoded one. What was compared is kept in `units.location_check` (result, basis, distances, matched address, data year, rule version) and said in the record's outcome. The column is null for a location that was geocoded or given by a reviewer, for a unit registered before migration 020, and for a record taken in without street data. A reviewer can give the location of a record rejected here; the unit is then `reviewer_placed` and the decision keeps both points.

Not checked: a record a source sends again (a unit's location is fixed when it is registered), and a record a reviewer has said is a held unit.

The same street data answers what is at a point (`whatIsAt` in `geocoding/tiger.ts`): the state and county whose Census outlines cover it, the named roads within 200 m, and the nearest road within 1,000 m whose name contains the street name read from an address. It reports only. Roads are known only for loaded states.

The street data is loaded per state by `scripts/geocoder/load-tiger.sh` (see the top of that file). Utah is loaded locally. The geocoder tests in `test/integration/geocoder.test.ts` are skipped on a machine without it; set `REQUIRE_GEOCODER=1` to make that a failure. The connection defaults to the local database and can be set with `GEOCODER_DATABASE_URL`.

## Fair Market Rent data

Rent limits come from HUD's published county-level file, loaded for one disaster at a time:

    npm run fmr:load -- --disaster <declaration number> --release data/hud/fy2027-fmr.json --actor "<your name>"

It needs `DATABASE_URL` (the registry, as its owner) and `GEOCODER_DATABASE_URL` (for county outlines).

- The release file (`data/hud/fy2027-fmr.json`) names HUD's workbook and its SHA-256 checksum. A workbook that does not match is refused. See `data/hud/README.md`.
- The workbook is checked row by row before anything is written: fiscal year, column names, codes, whole-dollar rents, and that every row of an area agrees on its name and rents.
- Every rent area with a county touching the disaster's commute perimeter is loaded whole, drawn from county outlines. An area's counties outside the perimeter, or in another state, come with it. With town and city outlines loaded (`bash scripts/fmr/load-boundaries.sh <empty folder>`), New England areas are drawn from their towns, the county HUD splits by a city from the county inside and outside that city, and a territory HUD gives one row from all its Census counties (the release file says which city and which territory).
- What cannot be loaded is not guessed. It is listed in the command's output and kept in the load record (`fmr_loads.not_loaded`) with the reason: areas HUD is re-checking, and, without the town and city outlines, town-based states and the split county. Units there are rejected for having no rent area.
- Each load is a permanent row in `fmr_loads` (file, checksum, source page, outline data, who, when) with an audit entry. A second load for the same fiscal year is refused unless `--replace` is given; then the newest load is the one lookups use and the earlier one stays on record.
- Each unit registered through intake keeps the rent area its limit was read from (`units.fmr_area_id`). Rent areas are never changed or removed, so `units` joined to `fmr_areas` and `fmr_loads` answers which area, fiscal year, rates and HUD file gave a unit its limit.

The loader's tests read the real FY 2027 file and check all 29 Utah counties against HUD's printed schedule (`test/unit/intake/hud-fmr/published-fy2027.test.ts`), then load it against real county outlines and look up public buildings (`test/integration/fmr-load.test.ts`; that part is skipped without the geocoder database).

## Adding a source

Write one adapter in `adapters/` that returns a canonical listing through `toCanonical`, with everything it does not carry in `extra` (`unreadFields` finds the fields a schema does not name), add unit tests in `test/unit/intake/`, and register the source in `data_sources` with its licence reference, agreed retention period and whether the converted listing may be kept. Nothing else changes.

Limits and assumptions are in `docs/ASSUMPTIONS.md`.
