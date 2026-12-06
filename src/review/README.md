# Review

A person looks at what intake could not settle, and what they decide is kept.

Three things wait for review:

- **Rejected records.** Intake stored them with a reason and changed nothing.
- **Available units with no program fit.** The landlord did not state the property's use. These units are registered but never matched.
- **Paused units.** A source said the unit is gone and its owner or manager has not confirmed it since. Listed longest paused first. They need nobody's decision: the landlord's answer puts them back. They are shown so a person can act when the source is wrong.

## What a reviewer can do (`decisions.ts`)

| Decision | What it does | Needs a reason |
|---|---|---|
| Close a rejected record | Nothing changes. The record leaves the queue. | Yes |
| Run a rejected record again | The stored record goes through intake unchanged, with its original time of receipt, under the rules and data in place now. The result is a new raw record, linked to the old one. It may be rejected again, in which case the new record waits in the queue. | No. Intake's account of the new record is the reason. |
| Give a map location | For a rejected listing with no registered unit that has an address and no location, and that the street data still cannot place; or one whose own location intake put in doubt, while it still is. The reviewer types coordinates and where they came from, is shown what the street data has at that point, and confirms. The stored record then goes through intake unchanged with that location. The unit records `location_source = reviewer_placed`. The result may be another rejection. | Yes: where the coordinates came from |
| Say it is the same unit | For a rejected listing that is not yet joined to a unit and that intake stopped because it could be one already held. The reviewer picks the unit. The stored record goes through intake unchanged and is joined to that unit whatever the checks said. If intake would not join it (the unit is held, leased or withdrawn and the record would change it, or the unit is no longer one the record could be), nothing changes and the reviewer is told why. | Yes: what shows it is the same unit |
| Say it is a different unit | For the same records. Every unit the record could be taken for is remembered as not this record, for good, and the stored record goes through intake unchanged. It is registered as its own unit unless intake rejects it for another reason, in which case the new record waits in the queue and the decision still stands. | Yes: what shows it is a different unit |
| Take a joined record off a unit | For a unit that carries more than one record, any record but the one the unit was registered from. The link is kept as it stood, the unit is worked out again from the records that are left, the pair is remembered as different units, and the record goes through intake as a unit of its own. Refused, with nothing changed, when the unit is held, leased or withdrawn and would change. | Yes: what shows it is a different unit |
| Relist a withdrawn unit | For a rejected listing that concerns a withdrawn unit. The unit becomes available, with the reason in its status history, and the stored record goes through intake unchanged. If intake would still reject the record, nothing changes and the reviewer is told why. | Yes: what shows the unit is on offer again |
| Apply an older record | For a rejected record intake set aside because its source changed it earlier than one already received, and which says something not received before. The stored record goes through intake unchanged, is not measured against the later-stamped record, and what it says replaces what that record said. It becomes the record the source's next one is measured against. Refused once the source has sent anything in order since, and while another such record with a later time is waiting. Every other way of running the record is refused: it is applied or closed. | Yes: why it should stand over the later one |
| Restore a paused unit | The unit becomes available again and the unanswered "gone" is cleared. Refused unless the unit is paused. It is not a vacancy confirmation: the unit is matched only once the landlord's confirmation is recent enough. If a source says the unit is gone again, it is paused again. | Yes: why the source is believed wrong |
| Merge a unit into another | For two available or paused units that are one dwelling, typically after a wrong "different unit". Every record of the unit merged away is taken off it (each removal recorded as a separation) and joined to the other through intake on the reviewer's word, the "different unit" decisions between them are taken back, and the unit merged away is withdrawn and gives up its claim on its registering record (`units.merged_into`, migration 028). The other unit keeps its address and map location. All or nothing: a record that cannot be run again or joined stops the whole merge. | Yes: what shows they are one dwelling |
| Vouch for an account | For a new unit held back because its source makes new accounts wait and no reviewer has vouched for the account that sent it (migration 027, `src/owner/README.md`). Records the vouch, for good, and runs the record again. The account's later units go through as usual; its other records already waiting are run again one at a time. | Yes: what satisfied the reviewer |
| Set program fit | An available unit becomes Direct Lease or Rental Assistance referral. From then on a record from the source does not change its program fit. Can be decided again to correct a mistake. | Yes |

Each decision is one append-only row in `review_decisions` and one audit entry, in the same transaction as what it changed. A rejected record is decided once: the database refuses a second decision, so two reviewers cannot both act on it.

A record from a source people enter units into runs again as the account that sent it, not as the reviewer. So running a record again does not get past the account rule (`src/intake/README.md`, "Who may enter, change and withdraw a unit"): a record that named no account, or one sent under another account's submission, is rejected again and can only be closed. A record rejected because another account entered the unit at that address is joined by "Say it is the same unit", or registered apart by "different unit".

A record cannot be run again when:

- its contents were removed under the source's retention period;
- it still cannot be read;
- the source has sent a later record under the same identifier. Running the older record would put stale facts over newer ones. "Later" means arrived later and not set aside by intake as older than the record it followed (`raw_records.out_of_order`), so an old record the source delivered late does not block the newest one;
- intake set it aside as older than a record already received. Intake would only set it aside again, so it has its own decision, "Apply an older record".

### Giving a map location

About one cleanly typed Utah address in four was refused by the geocoder in the trial. Those units are real, so a reviewer may place them. Because a typed point can be wrong in ways no rule sees, the decision is hedged:

- Coordinates are decimal degrees with at least four decimal places.
- It is refused if the geocoder now accepts the address (run the record again instead), if the point is outside the state the address names or outside every state, if a unit is already registered for the record, or if the record cannot be run again.
- Before anything changes, the reviewer sees the state and county at the point, named roads within 200 m, the nearest road within 1,000 m with the street name from the address, the geocoder's reason for refusing, and where the point lies against the declared area and commuting perimeter. These are shown, not enforced: the street is often missing from the data, which is why the address failed in the first place.
- Every check is made again when the reviewer confirms.
- The decision row keeps the point (`placed_lat`, `placed_lon`), the reason and what was shown (`placed_evidence`). The audit entry `review.record_placed` carries the same.
- The record that goes through intake is the source's own, to the byte. The location is not written into it.

A record that came with a location intake put in doubt (`src/intake/README.md`, "A map location sent with a record") is placed the same way. The reviewer is also shown the record's own point, why it is in doubt, where the street data places the address, and how far each is from the point they gave. They may give either point or a third. That the street data can place the address does not stop the placement here: it is one of the two answers that disagree. `placed_evidence` also keeps the record's point and the check (`suppliedLocation`, `suppliedCheck`). If the street data no longer puts the location in doubt, placement is refused and the record is run again instead.

The street facts come from `PlaceLookup.whatIsAt` in `src/intake/geocoding/`. A screen started without `GEOCODER_DATABASE_URL` offers no placement.

### Same unit or different unit

A record is stopped here when its address is one a held unit already has and a check failed, when it fits two or more held units equally, or when it gives a street address with no unit number where a unit with a number is held (or the other way round) and nothing compared differs. Intake never settles these by itself and never joins on a score.

- The record's page lists every unit the record could be taken for (`candidatesOf` in `queue.ts`): the unit, its status, whether the address matches to the unit or only to the building, each check with both values, the rent on both sides, and what joining would change on the unit. It reads the same candidates intake acted on.
- The location shown is the record's own. A record with an address only is not geocoded for the page, so its location shows as not compared; it is geocoded when the decision is made.
- "Same unit" joins the record to the chosen unit. The link keeps every check as it came out, who decided, and where the record put the unit. The unit's values are then worked out from all its sources as usual, so the unit may change. Its address and map location do not.
- "Same unit" is refused, and nothing at all is kept, when the unit is held or leased and the record would change it, or when the unit is withdrawn. A withdrawn unit comes back only by relisting, which joins the record whatever the checks said and records the reviewer in the same way.
- "Different unit" must name exactly the units the page showed. If the set has changed since, nothing changes and the reviewer looks again.
- "Different unit" is taken back only by merging the two units ("Merge a unit into another", below). `unit_distinctions` is append-only; a merge records which decisions it took back (`unit_distinction_withdrawals`), and after that the same pair can be decided again. While a decision stands, the database refuses a second one for the same record and unit.
- Both decisions keep the record, the result and the reason. "Same unit" also keeps the unit. The audit entries are `review.record_same_unit` and `review.record_different_unit`; a join made on a reviewer's word also shows in `unit.source_linked` with `decidedBy`.

### Taking a record off a unit

Intake joins records on rules and a reviewer joins them on judgment; either can be wrong. Two different dwellings joined as one unit take values from both sources and are offered once. The unit page has the form whenever the unit carries a record other than the one it was registered from.

- The reviewer picks the record and gives the reason. It works for a link intake made and for one a reviewer made.
- The record the unit was registered from cannot be taken off. The unit's address and map location are that record's. Separate the other record instead.
- The link is copied whole into `unit_source_separations` (append-only) and removed, in one step, by the database function `separate_unit_source`. Nothing else can remove a link (`src/intake/README.md`).
- The unit is worked out again from the records left. If none still offers it, it takes what they last said and is paused, with `the only record still offering the unit was separated from it` in its status history.
- Refused, and nothing kept, when the unit is held, leased or withdrawn and the separation would change it.
- The pair goes into `unit_distinctions`, then the separated record's latest stored version goes through intake unchanged. It usually registers as a unit of its own. It may be rejected, and then waits in the queue. It is not run when its contents cannot be read or were purged, or when its source's last word under that identifier is that the listing is gone.
- What the record brought about vacancy goes with it (migration 024). A confirmation names the record it arrived in (`vacancy_confirmations.raw_record_id`), and every confirmation that arrived in a record under the separated identifier is set aside: a row in `vacancy_set_asides` (append-only) says it no longer counts for this unit. The confirmation itself is not changed or removed. A confirmation stored before migration 024 names no record; it is set aside when it came by the same route at exactly the moment a record under the identifier was received for this unit.
- When the contact the separated record gave is the contact of nothing left on the unit, the requests for a confirmation sent to that contact are set aside too, with their answers. A set-aside request leaves the vacancy queue and cannot be answered.
- The unit's latest confirmation is worked out again from what is left. If a record left on the unit had said "gone" and only a confirmation now set aside had answered it, the "gone" is unanswered again: an available unit is paused, and a held or leased one is paused when it next comes back on offer.
- Not undone: a "no longer vacant" that went with the record withdrew the unit, and setting the answer aside does not bring the unit back. A withdrawn unit that the separation would change cannot be separated at all (see above), so the order is: relist the unit from a record that offers it, then separate the wrong record. The screen says when such an answer was set aside. A unit paused because the separated record said "gone" stays paused until its contact confirms it or a reviewer restores it.
- The audit entry carries `confirmationsSetAside`, `requestsSetAside`, `saidNotVacantSetAside` and `goneUnanswered`, and `unit.vacancy_set_aside` records the same on the unit.
- The decision row names the unit, the separation and the result of the run, if there was one. The audit entry is `review.record_separated`. Two reviewers cannot both separate the same record: the second is told it is not joined to the unit.

### Relisting a withdrawn unit

Intake never brings a withdrawn unit back by itself. Every offer of one is rejected for review: the same record again from its source, a changed record, or the same address under another identifier or from another source. A stale feed looks the same as a unit that is back on the market, so a person decides.

- The form appears on a rejected record whose unit is withdrawn. It shows why and when the unit was withdrawn, says so when the record was received before the withdrawal, and says what the record will change.
- The record goes through intake under the usual rules: it is joined to the unit if it is not already, and the unit is worked out again from every source that still offers it. A source that has said the unit is gone is left out, so a unit its first source withdrew comes back saying what the others say. Its address and map location stay as registered.
- The status change and the run through intake happen together or not at all (`relistRecord` uses a savepoint). The unit's status is read again under a lock, so two reviewers cannot both relist it; the second is told to run their record again instead.
- The decision row names the record, the result and the unit. The audit entry is `review.unit_relisted`, and the unit's status history carries `relisted in review: <reason>`.
- Relisting is not a vacancy confirmation. The unit is not matched until its confirmation is fresh.

### Restoring a paused unit

Intake pauses a unit when any source says it is gone (`src/intake/README.md`). The list of paused units shows which source said so and when, how many sources still offer the unit, and whether the landlord has been asked since or has no contact on file. The unit page of a paused unit has the form for restoring it.

- The decision row names the unit and the reason, no record. The audit entry is `review.unit_restored`, and the status history carries `restored in review: <reason>`.
- The unit's status is read under a lock, so two reviewers cannot both restore it.
- A held or leased unit carrying a "gone" cannot be restored: there is nothing to restore until it comes back on offer, when it is paused.

The unit page shows the status history, every source that carries the unit with what each says and when, and beside each value the source and record it was taken from. It says so when sources that offer the unit are more than 10% apart on the rent.

A reviewer cannot edit a record, move a unit that is already registered, take the record a unit was registered from off it, take back a "different unit" decision, withdraw a unit, pause a unit, or change the status of a held or leased unit. See "What is not built" in `docs/ASSUMPTIONS.md`.

## The screen (`screen/`)

```
# once, as the owner (DATABASE_URL): make a login the screen may run under
SERVICE_LOGIN_PASSWORD=<12 or more characters> npm run db:service-login -- --name dlth_review

# local development: a stand-in identity provider, and access for one of its made-up people
npm run auth:local-provider
npm run auth:grant -- --disaster <declaration number> --role reviewer --issuer http://127.0.0.1:54481 --subject local-0001 --name "Synthetic Reviewer One" --by "<your name>"
# the same again with --role caseworker gives that person the placement pages too (src/placement/README.md)

export SERVICE_DATABASE_URL=postgres://dlth_review:<that password>@localhost:<port>/dlth
export GEOCODER_DATABASE_URL=...   # optional: lets records that need a map location be run again
npm run review:serve -- --disaster <declaration number> --issuer http://127.0.0.1:54481 --client-id dlth-review-local
```

The screen will not start on the owner's login, or on any login that row-level security does not hold back (`src/db/restricted.ts`). The login above can read no table until it takes the application role for one disaster, which every query here does.

It prints an address on `127.0.0.1` (port 54480 unless `--port` is given). One run serves one disaster.

**Everyone signs in.** The screen sends each person to an identity provider and lets in only those an administrator has given access to this disaster. Every decision is recorded under that person's name and account. Sessions end after 30 minutes unused or 12 hours after sign-in, and at once when access is taken away. How it works, and the commands for giving access, are in `src/auth/README.md`.

Before sign-in a person can reach only the sign-in pages and the stylesheet, and those pages say nothing about the disaster. A form sent without a session changes nothing and says so.

With a real provider, give the screen a key the provider knows (`--client-key`), require the strength of sign-in FEMA sets (`--acr`), and tell it its public https address (`--public-url`). The screen itself always listens on `127.0.0.1`; a proxy that ends TLS must sit in front of it and pass the Host header through unchanged. That arrangement has been tested only by sending the screen the requests a proxy would. See "Staff sign-in" in `docs/ASSUMPTIONS.md` for what has not been tried.

The screen also guards against another web page open in the same browser: a request must name this server in its Host header, and a form must carry a token only this session's pages contain and must not come from another site. Everything shown is escaped (`screen/html.ts`), because records and reasons are untrusted text. Pages load nothing from anywhere else and run no scripts.

The pages use plain accessible HTML (headings, labelled fields, table headers, a skip link, visible focus). An automated scan (`npm run review:a11y`, results in `docs/research/accessibility-scan.md`) finds no WCAG 2.2 AA failures, on these pages and the caseworker's. They have **not** been tested against Section 508 by a person with a keyboard or screen reader, and do not use the U.S. Web Design System. Run the scan again after changing a page.

## Files

| File | What it does |
|---|---|
| `queue.ts` | What a reviewer reads: the three lists, one record, one unit, recent decisions. Changes nothing. |
| `decisions.ts` | The twelve decisions and the rules for when each is refused. |
| `screen/html.ts` | Builds page text so that every inserted value is escaped. |
| `screen/pages.ts` | The pages. Pure functions from data to text. |
| `screen/style.ts` | The stylesheet. |
| `screen/server.ts` | The web server: sign-in routes, the session check on every request, and the request checks. |
| `scripts/review/serve.ts` | Starts the screen. |
