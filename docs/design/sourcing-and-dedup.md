# Listing sourcing and dedup layer: design

Internal design note, 2026-11-21. Status: **designed, not built**, except where a line says "built". Written from the project brief of 2026-11-21.

## 1. Where this departs from the brief, and why

| Brief | This design | Reason |
|---|---|---|
| One connector for MLS through an aggregator; pilot with UtahRealEstate.com | One record format (RESO), one connection and one licence per MLS. The Utah pilot connects to URE's own interface. | URE runs its own interface and is not on MLS Grid. Every platform checked requires each MLS to approve each licence. The saving is in the adapter (built), not in the licensing. |
| Rental-data APIs, corporate housing and vacation rental platforms are the primary feed | Primary: vacation rental and corporate housing **managers**, connected through their own management software with their consent, and direct owner entry. Secondary: MLS and rental-data APIs. | Airbnb licenses no inventory out. Vrbo's partner feed withholds the street address until a booking. Rental-data APIs carry mostly ordinary rentals, which IAPPG excludes from Direct Lease, and none states a licence chain for its listings. |
| Normalize with USPS standardization | The standardiser is a replaceable step. Today: our own normalisation plus Census street data (built). USPS-based standardisation only under a licence that covers a non-mailing use. | The USPS API terms limit use to mailing and shipping and bar building a database from responses. Whether licensed CASS software may be used this way is not confirmed. |
| Confirm a match with bedrooms, baths, square footage, rent within 10%, photo similarity | Those checks can **block** an automatic merge and send the pair to a person. They never cause one. A rent difference is recorded and shown but does not block. Photos are a reviewer's aid only. | A wrong merge hides a real unit. Sources quote rent on different bases (nightly, monthly, with or without fees). Photos are often syndicated copies, and many licences restrict keeping them. |
| Owner wins rent and availability; MLS wins physical attributes | Kept, with two changes: accessibility follows evidence strength, not source; and a "no longer available" from **any** source pauses the unit until the owner confirms. | An agent's tick-box should not override a landlord's structured answers or an inspection. A stale owner record should not outvote a source that says the unit is leased. |
| A unit active in several sources is a strong vacancy signal | It orders who is asked first. It never replaces the landlord's confirmation. A unit **dropping out** of one source triggers an immediate confirmation request. | Sources syndicate one original listing, so three sightings can be one stale record. Disagreement between sources carries more information than agreement. |

Kept as stated: no n8n, rule-based matching, hosting boundary open, rent limit at 200 percent of HUD FMR, no stock Rekognition for accessibility, partner unnamed.

## 2. Sources

| Tier | Source | How it arrives | Who must agree | State |
|---|---|---|---|---|
| Primary | Direct owner or manager entry | Portal form | The owner | Built 2026-11-23: pages and owner sign-in (`src/owner/`, migration 025). Never run against a real identity provider. |
| Primary | Vacation rental and corporate housing managers | A spreadsheet on the owner screen, or the manager API with a key per manager or per software | Each manager; the software vendor's API terms | Built 2026-11-24 (`src/manager/`). No vendor has built to the API. |
| Primary | FEMA's property finders | Same form as owner entry, entered by the finder | FEMA | Designed. |
| Secondary | MLS | RESO Web API, one connection per MLS | Each MLS; government use is not a standard licence type | Adapter built on made-up records. No licence. |
| Secondary | Rental-data APIs | Vendor API | The vendor, and proof of the vendor's own right to license | Designed. Not to be used until the vendor shows its licence chain. |

Rules for every source:

- A source is switched on per disaster only when its licence is on file: permitted use, retention period, whether photos and contact details may be kept. Retention and purge are built.
- An MLS record cannot show that a property is a vacation rental, corporate apartment or second home (no RESO field says so). It enters as an ordinary rental, flagged for Rental Assistance referral, unless a primary source or a reviewer establishes otherwise. Built.
- MLS adds value in two ways: it corroborates physical details of a unit a primary source supplied, and it shows what ordinary supply exists for a housing market analysis.
- Markets are added one at a time. A licence cannot be negotiated in the week after a disaster, so markets must be licensed before they are needed. Owner entry needs no licence and is the surge channel.

## 3. Dedup pipeline

**Step 1. Standardise and locate.** Each record's address is standardised and placed on the map. The match key is street number, street, unit and 5-digit ZIP. Built with our own normalisation and Census street data; a licensed postal standardiser can replace the first half without changing anything after it.

**Step 2. Find candidates.** Records with the same key. Also, as candidates for review only: the same key with the unit missing on one side (a building-level record against a unit-level one).

**Step 3. Check.** In order:

| Check | Rule | If it fails |
|---|---|---|
| Location | Within 250 m (built) | Review |
| Unit designator | Both present and equal, or both absent | Review |
| Bedrooms | Equal where both state them | Review |
| Bathrooms | Equal where both state them | Review |
| Square footage | Within 10 percent where both state it | Review |
| Rent | Within 10 percent where both state it | Merge allowed; the difference is recorded and shown |
| Photos | Fixed perceptual hash, where the licence allows keeping photos | Never decides; shown to the reviewer |

A value one side does not state is not a disagreement. The record of the merge lists which checks could be made. Every threshold is a policy setting with its basis recorded, like the existing ones.

**Step 4. Decide.** All checks that could be made pass: the record is linked to the unit automatically, unless the record's own source still shows that unit on offer under another identifier. A source lists a unit once, so that record is more likely a second unit at the address, and it goes to review (built 2026-11-23). Any fails: the pair goes to the review queue, where a person records "same unit" or "different unit" with a reason. A "different unit" decision is remembered so the pair is not asked again. Nothing is merged on a score.

**Step 5. One master record.** A unit is linked to every source record that carries it. Each link holds that source's own values, when it was first seen, when it was last seen active, and when it last said the unit was gone. The unit's values are worked out from the links by the priority table, and each value keeps the source, record and time it came from. The same links always produce the same unit.

| Field | Order of priority |
|---|---|
| Rent | Owner or manager entry, manager sync, MLS, rental-data API. The rent limit test uses the winning rent. |
| Availability | Any source saying the unit is gone pauses it. Only the owner's or manager's confirmation, or a reviewer, puts it back. (built, migration 017) |
| Bedrooms, bathrooms, square footage, year built, property type | MLS, manager sync, owner entry, rental-data API |
| Accessibility features | Strongest evidence wins, whatever the source: inspection, then documents or photos, then a landlord's statement, then listing remarks |
| Property use (program fit) | Owner or manager statement; a reviewer's decision is final (built) |
| Contact | Owner or manager |
| Location | Fixed when the unit is registered. A disagreement goes to review. (built) A location a source sends is compared with the record's own address first; one far from it goes to review. (built, migration 020) |

**Step 6. Notice a listing that drops out.** Most feeds stop sending a listing instead of marking it removed. Each source is reconciled on a schedule against the full set of identifiers it currently holds. A listing missing from a complete run counts as that source saying "gone". An incomplete or failed run counts as nothing. (The comparison is built, migration 017, with a guard the brief did not have: a complete run missing more than 5 listings and more than 20% of those held is refused until a person applies it. Fetching and the schedule are not built.)

## 4. Vacancy signal

- Rule unchanged (built): a unit reaches a caseworker only with a landlord or manager confirmation inside the period FEMA sets (72 hours in the build).
- Sources are grouped by origin: owner or manager direct, MLS, rental-data API. Two sightings count as independent only across groups, and a rental-data API never counts, because its origin is not stated.
- Independent sightings put a unit earlier in the confirmation queue. A source dropping the unit, or two sources disagreeing, sends a confirmation request at once and pauses the unit.
- Built 2026-11-22 (migration 018), with these readings. There are two groups that can count, direct and MLS, so a unit has 0, 1 or 2 independent sightings. A source counts while it has shown the unit on offer within 168 hours; a direct source also counts while its contact has confirmed the unit within that time. Units a source has said are gone come first in the queue whatever their sightings. "Disagreeing" is read as disagreeing on availability.
- A manager's booking calendar, where the sync provides it, is direct evidence that a unit is taken for given dates.

## 5. AI policy

Every rule above is a fixed, human-written rule, including the perceptual hash. OMB M-25-21 excludes "systems whose behavior is defined only by human-defined rules" from its definition of AI, and also says no system is "too simple to qualify". The determination is FEMA's. A learned image-similarity model would be AI and is not used.

## 6. What is built against this design

| Part | Built today | To build |
|---|---|---|
| Sources | Owner-entry and RESO adapters | Manager-sync adapter; per-source licence record beyond retention; scheduling |
| Match key | Own normalisation, 5-digit ZIP | Replaceable standardiser |
| Checks | Location, bedrooms, bathrooms, square footage; rent difference recorded and shown (migration 015). Unit designator present on one side only: compared as a building-level candidate (migration 016) | Photo aid |
| Links | Every source record linked, with its own values, the record that stated them, first seen, last seen active, last said gone (migration 015) | |
| Priority | Per-field priority by source class, with the origin of each value kept and shown in review; `npm run db:check-links` checks that every unit says what its links say (migration 015). Any source saying "gone" pauses the unit; the landlord's confirmation or a reviewer puts it back (migration 017) | Origins shown outside review |
| Review | Conflicts are rejected to review; a reviewer can close, run again, or record "same unit" or "different unit" with a reason; "different" pairs are remembered and never offered again (migration 016); a reviewer can restore a paused unit (migration 017) | Taking back a "different unit" decision; separating a record joined in error |
| Drop-outs | A feed's non-active status, and a listing missing from a full run handed to `reconcileSource`, each pause the unit. Every run is recorded (migration 017) | Fetching each source's full set; the schedule; showing a person a refused or incomplete run |
| Vacancy | Confirmation rule and its record. A request is due at once for a paused unit (migration 017). The queue is ordered by independent sightings, each request keeps why it was made and its count, and a sender can list the open requests in order (migration 018) | Sending messages and receiving replies; the schedule; a manager's booking calendar |
| Trust | Staff sign in (migration 014). An owner-entered record is bound to the account intake is told sent it: a submission belongs to the account that first entered it, another account's record under it changes nothing, and two accounts are joined to one unit only by a reviewer (migration 019) | Owner sign-in against a real provider; checking a right to let the unit; closing an account; moving a submission between accounts; sign-in for feeds |

This replaces first-source-wins and is a rebuild of intake and the registry, not a patch. Staff sign-in took migration 014. The rebuild starts at 015, in slices: (1) links, priority and checks, built 2026-11-22; (2) the "same unit / different unit" decision, remembered pairs and building-level candidates, built 2026-11-22; (3) pausing on any "gone" and drop-out reconciliation, built 2026-11-22; (4) vacancy ordering by independent sightings, built 2026-11-22; (5) binding an owner's account to their source, built 2026-11-22 (migration 019).

## 7. How this design can be wrong

- **A merged unit is a composite no source ever stated.** If the origin of each value is not shown everywhere the unit is shown, a caseworker cannot tell whose rent or whose bedroom count they are reading.
- **MLS may be wrong on physical details.** Agent-entered fields are not measured. The priority order is a choice, not a finding.
- **More goes to review.** The address trial already sent about one record in four to a person. Every check added sends more.
- **Remembered "different unit" decisions can go stale** when a building is renumbered. As built they cannot be taken back at all.
- **Built departure from step 2: a building-level candidate that fails a check is not sent to review.** It is registered as its own unit. Sending it would put every record for a forty-unit building in front of a person. The cost is a missed duplicate when the two records describe one unit and disagree on, say, the bedroom count.
- **A reviewer's "same unit" overrides every check.** That is the point of it, and it is also how two different units become one on one person's word. The checks as they came out, and who decided, stay on the link.
- **Reconciliation can pause good units** if a feed's "complete" run is not complete. Pausing, not withdrawing, limits the harm, and a run missing a large share is refused. The guard's numbers (5 listings, 20%) are a guess.
- **Built departures from step 5.** Only the landlord withdrawing the record a unit was registered from withdraws it; every other "gone" pauses. A "gone" for a held or leased unit does not pause it then, but when it would come back on offer. The source that said "gone" offering the unit again does not lift the pause. For a unit registered from a feed, the contact who can lift it is the listing agent.
- **Ordering by sightings favours units listed in several places.** When fewer requests can be sent than are due, a unit only its owner entered is asked after every unit an MLS also carries. The 168 hours a sighting counts for is a guess, and a manager who also lists on the MLS counts as two.
- **The primary tier depends on managers agreeing one by one.** That is slower than a feed and may not reach enough units after a catastrophic disaster.
- **Owner-entered rent wins.** An owner can enter a rent up to the limit whatever an MLS record says. The difference is shown, not blocked.
- **The same-source rule assumes a source keeps one identifier per listing.** A source that issues a new identifier while the old one is still on offer sends every such listing to review. No real feed has been seen, so how common that is is unknown.
- **The location check catches only a point more than 1,000 m from its address,** and for about one address in four can compare only a street or a state. See `docs/ASSUMPTIONS.md`, "How intake can go wrong".
- **Nothing here has met real feed data.** Before any threshold is called final: one licensed feed in one market, with missed and false merges counted by hand against a sample a person has resolved.
- **Trust.** Staff sign in (migration 014). An owner-entered record is bound to an account (migration 019), and intake records the account it is told. The owner screen (2026-11-23) is what tells it, after a sign-in through an identity provider. An account shows who sent a record, not that they may let the unit.

## 8. Open, to be confirmed

- URE: licence terms, whether a government or non-broker use can be licensed, fees, lease listing coverage.
- USPS: whether licensed address data or CASS software may be used with no mailing purpose.
- API terms of each manager software vendor; whether a manager's consent is enough.
- Any rental-data vendor's right to license its listings for this use.
- FEMA: which housing stock Direct Lease may draw on; who may decide two records are one unit; how old a confirmation may be.
