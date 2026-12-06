# HUD Fair Market Rent files

Public HUD data, kept exactly as downloaded. Do not open and re-save the workbook: the loader checks its checksum and will refuse a changed file.

Source: https://www.huduser.gov/portal/datasets/fmr.html (choose the year, then the Data and Documents tabs). HUD's site refuses automated requests, so download in a browser.

| File | What it is | SHA-256 |
|---|---|---|
| `FY27_FMRs.xlsx` | "County Level Data", FY 2027. The file the loader reads. | 423d1c6f8ef285a0fec63526768245396ec6fca0c9a086f21f709cc0ac89d1b7 |
| `FY2027_FMR_Schedule.pdf` | HUD's printed schedule. The tests' Utah figures were typed from it. | fc10e5c5d598e4bec2176795dc88c85271c61548b526a617306c84d42de7b68e |
| `Reevaluation-Requests-FY27-FMRs.pdf` | Areas where FY 2026 rents remain in effect, as of October 1, 2026. | 0e1c974df9388d7273be2de3679adb855db3ed1c3e9954babd4dfdc174220062 |
| `fy2027-fmr.json` | Our release file: pins the workbook and lists what a person read from the documents, including how to draw the split county (the Census place code of Sullivan city, 2971440) and the two territories HUD gives one row (all Census counties of state 60 and 69). | written by us |

Downloaded 2026-11-21.

## When HUD publishes a change

HUD has said it will list by January 15, 2027 the areas that sent no survey data, and post revised rents in April 2027.

1. Download the new file or document into this folder under a new name. Keep the old ones.
2. Write a new release file beside it (copy `fy2027-fmr.json`), with the new file name, checksum (`shasum -a 256 <file>`), date, and the held-back list as HUD's current document states it. Area names must be spelled as the workbook spells them.
3. Run `npm test`. Update `test/unit/intake/hud-fmr/published-fy2027.test.ts` from HUD's printed schedule if rents changed.
4. Reload each disaster with `npm run fmr:load -- ... --replace`.
