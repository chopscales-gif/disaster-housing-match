# Accessibility scan of the review screen

First run 2026-11-21. Run again 2026-11-22 after staff sign-in was added, a third time that day after the unit page gained its table of sources, a fourth after the record page gained the units a record may be and the same-unit and different-unit forms, and a fifth after the queue gained its list of paused units and the unit page its restore form. A sixth on 2026-11-23 after the location check. Internal note.

**This is an automated scan. It is not a Section 508 or WCAG conformance test.** Automated tools find only the failures a program can detect, and many requirements need a person's judgement. Nobody has yet used the screen with a keyboard alone, with a screen reader, with speech input or at high zoom.

## How it was run

    npm run auth:local-provider
    npm run review:serve -- --disaster SYN-E2E-0001 --issuer http://127.0.0.1:54481 --client-id dlth-review-local
    npm run review:a11y -- --url http://127.0.0.1:54480 --stranger 2 --out docs/research/accessibility-scan-results.json

- axe-core 4.14.1 in Chrome 158, driven by `scripts/review/accessibility-scan.ts`.
- Rules tagged WCAG 2.0 A and AA, 2.1 A and AA, and 2.2 AA, plus axe's best-practice rules (reported as advice, not failures).
- Nine pages: Sign in, Sign in with a "session ended" notice, the page a person with no access is turned away with, Waiting for review, Decisions made, one rejected record, one unit, a not-found page, and Signed out. Each at 1280 pixels wide and at 320 pixels wide (the WCAG reflow width). The scan signs in through the stand-in identity provider as a made-up reviewer. The stand-in provider's own page is not ours to ship and is not scanned.
- Against the synthetic disaster `SYN-E2E-0001`.

## What it found, and what was changed

| Finding | Change |
|---|---|
| The "synthetic data" notice was outside every page landmark (advice). | Moved inside the page header. |
| A label on the record-contents block that axe could not confirm is allowed there. | The block is now a named, focusable region. |
| At 320 pixels the whole page scrolled sideways because of the tables. | Each table now scrolls inside its own labelled, keyboard-focusable region. |

After the changes: no WCAG failure on any of the ten scans, no advice items, no page scrolling sideways.

The 2026-11-22 run, with the sign-in pages and the signed-in header added: no WCAG failure on any of the eighteen scans, no advice items, no page scrolling sideways. Nothing needed changing.

The third run (2026-11-22, `--unit` added to scan a unit two sources carry, besides the first on the queue): no WCAG failure on any of the twenty scans, no advice items, no page scrolling sideways. The new table of sources has eleven columns and scrolls inside its own region at both widths. Whether eleven columns can be followed with a screen reader is a question for a person.

The fourth run (2026-11-22, `--record` added to scan a rejected record that may be a unit already held, besides the first on the queue; run with `--stranger 2 --unit <a unit two sources carry> --record <that record>`): no WCAG failure on any of the twenty-two scans, no advice items, no page scrolling sideways. The record scanned could be one held unit, so the page had the table comparing the two and both forms. A record that could be several units, where the reviewer picks one with a radio button, was not in the synthetic disaster and has not been scanned in a browser; its markup is covered only by the page tests.

The fifth run (2026-11-22, against `SYN-E2E-0002`, which has paused units; same options as the fourth): no WCAG failure on any of the twenty-four scans, no advice items, no page scrolling sideways. The first paused unit on the queue was scanned with its restore form. The restore form's refusals (a blank reason, a unit no longer paused) were not seen in a browser; they are covered only by the screen's tests. `docs/research/accessibility-scan-results.json` holds this run.

The sixth run (2026-11-23, after intake began comparing a map location sent with a record with the record's address; against a new synthetic disaster on a throwaway copy of the development database; run twice with the fourth run's options): no WCAG failure on any of the twenty-four scans in either run, no advice items, no page scrolling sideways. Between them the two runs read both rejected records whose location was in doubt, each with the form for giving a location by hand, a unit whose sent location agreed with its address and a unit whose sent location could not be confirmed. The page that asks the reviewer to confirm a location was not scanned in a browser: it is reached only by sending the form, and the scan sends none. Its new rows are covered only by the screen's tests.

The seventh run (2026-11-23, after the caseworker's pages were added; against `SYN-E2E-0003` on the development database; `--placement` added to scan named placements). Two passes. A person with both roles (`--person 0 --stranger 2`, with a declined and an expired placement named): 34 scans, no WCAG failure, no advice, no sideways scroll at 320 px. A person with the caseworker role only (`--person 1`): 18 scans, no WCAG failure. Scanned for the first time: the placements page, a household's page, a hold, a lease, a declined and an expired placement, the placement not-found page, and the "Not yours to open" page shown to a person without the role for an area. The first pass of this run found the placements page scrolling sideways at 320 px: text hidden for screen readers inside a wide table was positioned against the page and not the table's scroll region. Fixed in `screen/style.ts` (`.scroll { position: relative }`) and scanned again clean. The results file holds the both-roles pass.

Not scanned in a browser in this run: any page shown again after a refused form (the reason given and what was typed), a household's page with units not proposed to it, the close and reopen forms after use, and a placement's page after a decline was taken back. The scan's page loads are real requests: they end holds that have run out and its turned-away visits write audit rows.

## What the scan could not decide

Colour contrast for some table cells at 320 pixels. Those cells are partly outside the visible part of their scrolling region, so axe could not measure them. The stylesheet sets one text colour on one background for all table cells (#1b1b1b on #ffffff), which is well above the 4.5 to 1 minimum, but that is our reading of the stylesheet, not a measurement by the tool.

## What is still needed before any accessibility claim

- A person working every page and every form with the keyboard only.
- A person using it with a screen reader (at least JAWS or NVDA on Windows and VoiceOver on macOS).
- 200% and 400% zoom, and Windows high-contrast mode.
- Error messages and the "decision refused" path checked by a person. The scan only saw pages in their normal state.
- What happens to a person when a session ends while they are part-way through a form. They are told nothing was saved and lose what they typed; nobody has judged that against WCAG 2.2.1 (timing adjustable), which asks that a person be warned and able to extend a time limit. The limits come from the security guidance, and the two have not been reconciled.
- The screen is not built on the U.S. Web Design System.
- A scan result goes stale whenever a page changes. Run it again after any change to `src/review/screen/`.

## Owner screen

Scanned 2026-11-23 (`npm run owner:a11y`; results in `docs/research/owner-accessibility-scan-results.json`, axe-core 4.14.1, Chrome 158). The scan is self-contained: it makes a throwaway database, a made-up disaster, the stand-in identity provider and an owner screen, offers two made-up units through the form in the browser as an owner would, and drops the database.

Twelve pages, each at 1280 and 320 CSS pixels wide (twenty-four scans): sign-in, sign-in after an idle session, the list of units empty and with units, the form empty and sent back with every error, a unit just offered, a unit that needs confirming, the change form, a refused withdrawal, not found, and signed out. Result: no WCAG A or AA failure, no advice items, no page scrolling sideways.

Run again 2026-11-24 with the vacancy request answer page added (a request sent through the stand-in outbox, its link opened as a landlord would): the page, the page sent with no choice, the thank-you page and the already-answered page, sixteen pages and thirty-two scans in all. Same result. The results file holds this run.

Not seen in a browser: a unit set aside, leased, paused or withdrawn (their wording is covered by `test/integration/owner-screen.test.ts`). Not tried at all: a screen reader, keyboard-only use, a real phone, 200% and 400% zoom. Passing this scan is not Section 508 conformance. Run it again after any change to `src/owner/screen/`.

## Administrator screen

Scanned 2026-11-24 (`npm run admin:a11y`; results in `docs/research/admin-accessibility-scan-results.json`). Self-contained, as the owner scan is. Four pages at 1280 and 320 CSS pixels: sign-in, the access page with a reviewer and a refused sign-in on it, the same page after a grant sent empty, and signed out.

The first run failed one rule at 320 pixels: the access table scrolled inside a box a keyboard could not reach (scrollable-region-focusable). The box was given a role, a label and a place in the tab order, as the staff screen's tables have, and the owner screen's two tables were given the same. After that: no WCAG failure, no advice items, no page scrolling sideways. At 320 pixels the tool could not decide colour contrast for table cells scrolled out of view; those cells are in the body text colour, which passes where the tool can measure it. Recorded as undecided.
