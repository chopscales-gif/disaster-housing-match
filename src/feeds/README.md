# Feeds

Fetches a licensed listing feed into intake, on a schedule, and runs the drop-out comparison after each run. Built 2026-11-24. **It has only ever fetched from the stand-in on this machine.** No real feed, and no licence, exists.

## A run (`run.ts`, `runFeed`)

1. A token from the feed's token endpoint by OAuth2 client credentials (`reso-client.ts`). The secret comes from an environment variable the feed file names, never from the file.
2. The resource is read page by page, filtered to the market (the operator's OData filter) and to listings on offer (`StandardStatus eq 'Active'` is always added), following `@odata.nextLink`. A next page on any other address than the service's own is refused.
3. Each record goes through intake with the RESO adapter, one transaction per record, so one bad record does not stop the rest and a run that stops part way keeps what it took in.
4. The set of identifiers read goes to `reconcileSource` (`src/intake/README.md`, "A listing that drops out"), saying whether the whole set was read. Only a complete run can pause a unit; a run missing more than a fifth of what is held waits for a person.

A run is incomplete, and pauses nothing, when: no token; a page answers with an error or cannot be read; a page has no list of records; more pages than the limit; a next page elsewhere; intake itself fails.

## What may be fetched

- The data source must be a **licensed feed**, which the database holds only with a licence reference, or a **synthetic** one at an address on this machine.
- A source people enter units into is never fetched.
- Every address must be https, except one on this machine.

The licence itself is not checked by anything: whoever writes the feed file says the licence allows this use.

## The feed file (`config.ts`)

```json
{
  "sourceId": "<data_sources.id>",
  "serviceRoot": "https://api.example-mls.com/reso/odata",
  "resource": "Property",
  "tokenUrl": "https://api.example-mls.com/oauth/token",
  "clientId": "<client id>",
  "clientSecretEnv": "MLS_CLIENT_SECRET",
  "filter": "PropertyType eq 'Residential Lease' and PostalCode in ('84101','84102')",
  "pageSize": 200,
  "maxPages": 500,
  "timeoutSeconds": 30,
  "pauseMs": 250
}
```

## Commands

```
npm run feed:fetch -- --disaster DR-0000 --config <feed file> [--every-minutes 60]
npm run raw:purge [-- --every-minutes 60]
```

`feed:fetch` needs `SERVICE_DATABASE_URL`. `raw:purge` removes the contents of raw records whose source's retention period has passed, in every disaster, on the owner's login. Until it runs nothing is removed, whatever a licence says.

## The stand-in (`local-reso-server.ts`)

Serves made-up records on this machine: a client credentials token endpoint and the resource paged with `$top` and `@odata.nextLink`. It does not evaluate the operator's filter, only the status. Tests can make a page fail.

## What is not built

- **Fetching only what changed** (`ModificationTimestamp gt ...`). Every run reads the whole set, which is what the drop-out comparison needs. For a large market a changed-only run between full runs would cost less; the MLS's limits decide.
- **Refreshing a token** that expires during a long run. The run stops, incomplete.
- **Media** (photos), **open houses** and any resource but one.
- **More than one feed per process,** and anything that tells a person a run was incomplete or refused. The command prints it; nothing else sees it.
- **A test against any real MLS.** Each MLS differs in filter fields, page limits and rate limits.

How this can go wrong is in `docs/ASSUMPTIONS.md` under "Feeds".
