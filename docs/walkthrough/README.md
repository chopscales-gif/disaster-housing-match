# Walkthrough: from a landlord's offer to a family's lease

This is a working system for finding temporary homes for households displaced by a disaster, modelled on FEMA's Direct Lease program. Owners and property managers offer homes. Staff check what comes in. Caseworkers register displaced households and the system proposes the best home for each. A person makes every decision that matters.

It is a portfolio project. It is not affiliated with, endorsed by, or used by FEMA. Every household, owner, address and unit in these screenshots is made up; the map points are spread over Salt Lake City so that distances mean something.

The screenshots are of the running system, started with `npm run showcase` (see the [README](../../README.md)): three owners have offered ten homes, one of them a second time under a different spelling, and a caseworker has registered six households and run the match. Before the screenshots, the caseworker held two homes and recorded one lease. You can run the same thing on your own machine in a minute, or [try the live demo](https://disaster-housing-match.vercel.app), where each visitor gets a private copy.

## 1. An owner offers a home

Owners sign in and offer a home on a form. They can also upload a spreadsheet, and management companies can connect their own software through an API. Every offer, whichever way it arrives, goes through the same intake checks: the address is placed on the map from US Census street data, the rent is compared with HUD's Fair Market Rent for that area and bedroom count, and the kind of property decides which program it fits.

![The offer form](images/02-owner-offer-form.png)

The owner sees only their own homes and, in plain words, where each one stands.

![An owner's homes](images/01-owner-units.png)

![One home, as its owner sees it](images/03-owner-unit.png)

## 2. A reviewer decides what intake could not

Intake never guesses. When it cannot be sure, the record waits for a person: an address the map data cannot place, a home that may already be listed under another source, a property whose program fit is unclear.

![The review queue](images/04-reviewer-queue.png)

Here the same home arrived twice, once written "1021 E Specimen Ave" and once "1021 Specimen Ave", from two different owner accounts. Intake would not join them by itself; it shows the reviewer both, side by side, and asks.

![Is this the same home?](images/05-reviewer-same-home.png)

## 3. A caseworker registers a displaced household

After an interview, the caseworker enters only what matching needs: a case ID from the system of record, how many people, the accessibility features they need, pets, and the places they need to stay near (the damaged home, a school, a workplace, medical care). No name, contact detail or other personal information is asked for or kept.

![Registering a household](images/06-caseworker-register.png)

Careless entries are caught before they cost anyone a home. Here the minus sign has been left off a longitude, which would put the family's home in northern China:

![A mistake caught](images/07-caseworker-register-refused.png)

## 4. The match, holds and leases

The match proposes one home for each household, in priority order, by drive time over the real road network where the routing data is loaded (straight-line distance otherwise, as in the showcase), flagging anything a caseworker must check first: a rent above the limit that needs approval, utilities the rent may not cover, accessibility features not yet inspected, a school in a different district. The match changes nothing by itself. A unit is set aside only when a caseworker holds it.

![The caseworker's board](images/08-caseworker-board.png)

A hold lasts a set time and can be extended, released, declined by the household, the landlord or FEMA, or turned into a lease. The page shows everything about the home and why it was proposed.

![A held home](images/09-caseworker-hold.png)

![A leased home](images/10-caseworker-lease.png)

![A household's record](images/11-caseworker-household.png)

## 5. Who may do what

An administrator gives and takes away the reviewer and caseworker roles for each disaster. Access taken away ends the person's session at their next click, and every decision anywhere in the system is recorded under the name of the person who made it.

![The administrator's screen](images/12-admin.png)

Every screen works at phone width.

<p>
<img src="images/13-phone-board.png" alt="The caseworker's board on a phone" width="300">
<img src="images/14-phone-owner.png" alt="An owner's homes on a phone" width="300">
</p>

## How it was tested

Beyond the automated suites, the system was put through a role-played disaster. Separate agents played the caseworker, displaced survivors (interviewed in character), landlords, a property manager, the MLS feed, a reviewer and an administrator, each on its own complete copy of the system. Others attacked it as careless and hostile users. Every problem they found was fixed and then re-checked on a fresh copy.

- **Matching rules**: every setting alone, every pair of settings, and full combinations wherever rules interact. That is 660 policies and about a million household and unit pairs, each checked against an independent re-implementation of the rules written only for testing.
- **Holds and leases**: every sequence of up to four actions (hold, extend, release, decline, lease, end the lease, let a hold run out, close or reopen a household, withdraw the home, run the match again), about 140,000 sequences, each checked for a consistent state.
- **Access**: every role against every page and form; forged and replayed sessions, missing or stolen form tokens, requests from other sites. All refused, with nothing changed.
- **Accessibility**: automated WCAG 2.2 AA scans of every page state at desktop and phone width, with no failures. This is not a full Section 508 test: no person has yet used it with a screen reader.

## How it is built

TypeScript on Node.js, PostgreSQL with PostGIS, in Docker.

- Address lookup: the PostGIS geocoder over US Census TIGER/Line street data, with its matches accepted only when they agree with what was typed.
- Drive times: OSRM over OpenStreetMap data for Utah.
- Rent limits: HUD's Fair Market Rents, loaded from HUD's published files.
- School districts: US Census school district boundaries.
- Sign-in: OpenID Connect (built and tested to work with Login.gov's documented behaviour), with per-disaster roles.
- Data protection: row-level security per disaster in the database, append-only history and an audit log of every decision.

About 17,000 lines of application code, 32 database migrations and about 17,000 lines of tests (more than 1,200 tests).

## What it does not do

The known limits, and the reasoning behind each value the system had to choose without FEMA's guidance, are written down in [`docs/ASSUMPTIONS.md`](../ASSUMPTIONS.md). Among them:

- It sends no real messages. Messages to owners go to a local outbox.
- It has never run against a real identity provider, a real MLS feed or real management software.
- A household's needs cannot be edited after registration.
- Some downtown Salt Lake City addresses (Main Street among them) cannot be placed by the third-party geocoder. A reviewer places those by hand.
