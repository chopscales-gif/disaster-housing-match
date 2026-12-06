# Managers

Two ways for a manager with many units to get them in without typing each one. Built 2026-11-24 (migration 030). Synthetic data only.

## A spreadsheet, on the owner screen

A signed-in owner or manager sends a CSV file of up to 500 units (`src/owner/spreadsheet.ts`, the page at `/upload`). The page offers a template with one made-up row.

- **Each row is the owner's form.** It is checked exactly as the form checks it, and the problems are named by column. Rows with problems are not sent; the rest are.
- **The manager's own unit identifier is required.** The unit is sent under the submission `sheet-<account>-<identifier>`, so sending the file again changes those units instead of adding new ones, and two managers' identifiers never meet.
- **One tick of the owner statement covers the file.** It is kept with every record, as on the form.
- **The account's unit limit applies across the file.** The owner screen allows 10 open units an account. An administrator can raise it for a named account (below). Rows past the limit are not sent, and the results page says so.
- **One transaction.** If anything fails part way, nothing from the file is kept, and the file can be sent again.
- The results page lists every row: received, changes received, nothing had changed, waiting for FEMA staff, not sent (limit), not sent (withdrawn before). Intake's own reasons are not shown, as everywhere on the owner screen.

### Raising an account's limit

The owner screen shows each owner their account number. On the administrator screen (`src/admin/README.md`) an administrator enters that number, the number of units, and who the manager is and how they know (`entry_account_limits`). The latest setting stands. The administrator role can read owner account numbers and set limits; it still reads no unit or record.

## The API, for a manager's software (`api.ts`)

| Request | What it does |
|---|---|
| `GET /v1/units` | The units this key's source has sent, with each unit's status |
| `POST /v1/units` | `{ "units": [ ... ] }`, 1 to 500. Each unit is the owner form's record (`src/intake/adapters/landlord-entry.ts`), with `"id"` for the manager's own identifier. Each comes back `received`, `changed`, `unchanged`, `waiting_for_review`, or `invalid` with the problems. |
| `POST /v1/units/withdraw` | `{ "ids": [ ... ] }`. Each comes back `withdrawn` or `not_known`. |
| `POST /v1/full-set` | `{ "ids": [ ... ], "startedAt": "<when the list was read>" }`: every unit the manager has on offer. A unit held from this source and missing from the list is paused (the drop-out comparison, `src/intake/README.md`); more than a fifth at once waits for a person. |

- **A key per manager or per piece of software,** made on the owner's login with `npm run manager:key -- issue`. Each key has its own data source (kind `manager_api`, class `manager_sync`) and sends into one disaster. It is printed once; only its SHA-256 is kept. Revoking it (`npm run manager:key -- revoke`) stops it at the next request. Keys are never deleted.
- **Every unit goes through intake** under the key's source, stored as format `manager-sync-v1`, including units it rejects, so nothing sent disappears without trace. On rent and availability an owner's own entry outranks a manager's software; on physical details an MLS does (`src/registry/master.ts`).
- **Limits:** 60 requests a minute per key (`--per-minute`), 5 MB per request, 500 units per request, JSON only.
- **No cookies and no cross-site access.** A browser page on another site cannot call the API with a key it does not hold.
- The API runs as its own process (`npm run manager:serve`), on the service login, on this machine only; it needs a proxy in front that ends TLS.

## What is not built

- **A test with any real manager's software.** The record format is ours; no vendor has built to it.
- **Signed requests, or keys that expire by themselves.** A key works until it is revoked.
- **A page where a manager sees their key's activity,** or where an administrator issues keys. Keys are issued on the command line.
- **Rate limits that survive a restart** or are shared between two API processes.
- **Photos and documents.**

How this can go wrong is in `docs/ASSUMPTIONS.md` under "Managers".
