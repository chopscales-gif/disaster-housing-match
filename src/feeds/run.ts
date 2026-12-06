import type pg from 'pg';
import { resoAdapter } from '../intake/adapters/reso.js';
import type { Geocoder, PlaceLookup } from '../intake/geocoding/geocoder.js';
import { ingestRecord, type IntakeResult } from '../intake/pipeline.js';
import { reconcileSource, type ReconcileResult } from '../intake/reconcile.js';
import { withDisaster } from '../registry/repository.js';
import type { FeedConfig } from './config.js';
import { getToken, readFullSet, type FetchOutcome } from './reso-client.js';

/**
 * One run of one feed for one disaster: read the set of listings on offer,
 * put every record through intake, then hand the set to reconcileSource,
 * saying whether it was read to its end.
 *
 * Each record goes through intake in a transaction of its own, so one bad
 * record does not hold up the rest and a run that stops part way keeps what it
 * took in. The comparison is its own transaction at the end. A run that did
 * not read the whole set is recorded as incomplete and pauses nothing.
 *
 * The data source must be a licensed feed (which the database will not hold
 * without a licence reference), or a synthetic one at an address on this
 * machine.
 */

export interface FeedRun {
  startedAt: Date;
  finishedAt: Date;
  fetch: FetchOutcome;
  /** How many records intake gave each outcome. */
  outcomes: Record<string, number>;
  /** Null when the run could not start: no token, or the source is not one a feed may write to. */
  reconcile: ReconcileResult | null;
}

export async function runFeed(
  pool: pg.Pool,
  disasterId: string,
  config: FeedConfig,
  secret: string,
  options: { geocoder?: Geocoder; places?: PlaceLookup; fetchFn?: typeof fetch; clock?: () => Date } = {},
): Promise<FeedRun> {
  const clock = options.clock ?? (() => new Date());
  const actor = 'system: feed';
  const startedAt = clock();
  const source = await withDisaster(pool, disasterId, actor, async (s) =>
    (await s.client.query<{ kind: string; source_class: string; name: string }>('SELECT kind, source_class, name FROM data_sources WHERE id = $1', [config.sourceId])).rows[0]);
  if (!source) throw new Error(`data source ${config.sourceId} is not registered`);
  if (source.source_class === 'owner_entry') throw new Error('a source people enter units into is not a feed');
  const local = ['127.0.0.1', 'localhost', '[::1]'].includes(new URL(config.serviceRoot).hostname);
  if (source.kind !== 'licensed_feed' && !(source.kind === 'synthetic' && local)) {
    throw new Error(`data source "${source.name}" is ${source.kind}. Only a licensed feed, or a synthetic one on this machine, is fetched.`);
  }

  const outcomes: Record<string, number> = {};
  const identifiers: string[] = [];
  let fetched: FetchOutcome;
  try {
    const token = await getToken(config, secret, options.fetchFn);
    fetched = await readFullSet(config, token, async (page) => {
      for (const record of page.records) {
        const key = record['ListingKey'];
        if (typeof key === 'string' && key) identifiers.push(key);
        let result: IntakeResult;
        try {
          result = await withDisaster(pool, disasterId, actor, (s) => ingestRecord(s, config.sourceId, resoAdapter, record, clock(), {
            ...(options.geocoder ? { geocoder: options.geocoder } : {}), ...(options.places ? { places: options.places } : {}),
          }));
        } catch (error) {
          // Intake stores even a record it rejects. A failure here is the database or the code: stop, so the run is incomplete.
          throw new Error(`intake failed on ${typeof key === 'string' ? key : 'a record'}: ${error instanceof Error ? error.message : String(error)}`);
        }
        outcomes[result.outcome] = (outcomes[result.outcome] ?? 0) + 1;
      }
    }, options.fetchFn);
  } catch (error) {
    fetched = { complete: false, pages: 0, records: 0, reason: `no token: ${error instanceof Error ? error.message : String(error)}` };
  }
  const finishedAt = clock();
  const reconcile = await withDisaster(pool, disasterId, actor, (s) =>
    reconcileSource(s, { sourceId: config.sourceId, startedAt, finishedAt, complete: fetched.complete, identifiers }));
  return { startedAt, finishedAt, fetch: fetched, outcomes, reconcile };
}
