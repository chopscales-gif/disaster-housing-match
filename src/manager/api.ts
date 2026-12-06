import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type pg from 'pg';
import { z } from 'zod';
import { LOOPBACK, screenOrigin } from '../auth/web.js';
import { managerSyncAdapter } from '../intake/adapters/manager-sync.js';
import type { Geocoder, PlaceLookup } from '../intake/geocoding/geocoder.js';
import { ingestRecord, type IntakeResult } from '../intake/pipeline.js';
import { reconcileSource } from '../intake/reconcile.js';
import { audit, withDisaster, type DisasterSession } from '../registry/repository.js';
import { hashManagerKey } from './keys.js';

/**
 * The manager API: where a manager's software sends its units (migration 030,
 * src/manager/README.md). JSON over HTTPS behind a proxy; this server listens
 * on this machine only.
 *
 *   GET  /v1/units            the units this key's source has sent, and where each stands
 *   POST /v1/units            up to 500 units; each is the owner form's record, with "id" for the manager's own identifier
 *   POST /v1/units/withdraw   { "ids": [...] }
 *   POST /v1/full-set         { "ids": [...], "startedAt": "<when the manager's software read its list>" }:
 *                             every unit the manager has on offer; one held but missing is paused
 *
 * Every unit goes through intake as any other record, under the key's data
 * source. A key works for one disaster. Cookies are never set or read, and no
 * cross-site request is allowed (no CORS headers), so a browser page elsewhere
 * cannot use a key it does not hold.
 */

export interface ManagerApiOptions {
  pool: pg.Pool;
  port: number;
  publicUrl?: string;
  geocoder?: Geocoder;
  places?: PlaceLookup;
  /** Requests one key may make per minute. Default 60. */
  requestsPerMinute?: number;
  onError?: (error: unknown) => void;
  clock?: () => Date;
}

export interface ManagerApi { url: string; close(): Promise<void> }

const MAX_BODY_BYTES = 5 * 1024 * 1024;
export const MAX_UNITS_PER_REQUEST = 500;
const ID = z.string().regex(/^[A-Za-z0-9._-]{1,100}$/, 'letters, digits, dot, dash or underscore, up to 100');
const HEADERS = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'" } as const;

/** What a unit's outcome is called here. Intake's own reasons are not sent: they can name another source. */
function outcomeWord(r: IntakeResult): string {
  // Sent again while the same record still waits: it is still waiting.
  if (r.sameAsEarlier === 'waiting') return 'waiting_for_review';
  switch (r.outcome) {
    case 'accepted': return 'received';
    case 'updated': return 'changed';
    case 'duplicate': case 'ignored': return 'unchanged';
    case 'removed': return 'withdrawn';
    case 'paused': return 'withdrawn';
    default: return 'waiting_for_review';
  }
}

export async function startManagerApi(options: ManagerApiOptions): Promise<ManagerApi> {
  const { pool } = options;
  const clock = options.clock ?? (() => new Date());
  const onError = options.onError ?? ((error: unknown) => console.error(error));
  const perMinute = options.requestsPerMinute ?? 60;
  if (options.publicUrl !== undefined) screenOrigin(options.publicUrl, 0);
  let origin = new URL(`http://${LOOPBACK}`);
  /** Requests per key in the current minute. Kept in memory: one process per API. */
  const windows = new Map<string, { minute: number; count: number }>();

  const json = (res: ServerResponse, status: number, body: unknown) => {
    const text = JSON.stringify(body);
    res.writeHead(status, { ...HEADERS, 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(text) });
    res.end(text);
  };
  const fail = (res: ServerResponse, status: number, error: string) => json(res, status, { error });

  async function readJson(req: IncomingMessage): Promise<unknown> {
    if ((req.headers['content-type'] ?? '').split(';')[0]!.trim().toLowerCase() !== 'application/json') throw new HttpError(415, 'Send the body as application/json.');
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      size += (chunk as Buffer).length;
      if (size > MAX_BODY_BYTES) throw new HttpError(413, `The body is larger than ${MAX_BODY_BYTES / 1024 / 1024} MB.`);
      chunks.push(chunk as Buffer);
    }
    try {
      return JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      throw new HttpError(400, 'The body is not JSON.');
    }
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.headers.host !== origin.host) return fail(res, 421, 'This server only answers to its own address.');
    const url = new URL(req.url ?? '/', origin);
    const auth = req.headers.authorization ?? '';
    const key = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
    if (!/^dlthm_[A-Za-z0-9_-]{43}$/.test(key)) return fail(res, 401, 'Send your key as "Authorization: Bearer <key>".');
    const hash = hashManagerKey(key);
    const disasterId = (await pool.query<{ id: string | null }>('SELECT manager_key_disaster($1) AS id', [hash])).rows[0]?.id ?? null;
    if (!disasterId) return fail(res, 401, 'The key is not known, or has been revoked.');
    const keyRow = await withDisaster(pool, disasterId, 'system: manager api', async (s) =>
      (await s.client.query<{ id: string; source_id: string }>('SELECT id, source_id FROM manager_api_keys WHERE key_sha256 = $1 AND revoked_at IS NULL', [hash])).rows[0]);
    if (!keyRow) return fail(res, 401, 'The key is not known, or has been revoked.');
    const minute = Math.floor(clock().getTime() / 60_000);
    const w = windows.get(keyRow.id);
    if (w && w.minute === minute && w.count >= perMinute) {
      res.setHeader('Retry-After', String(60 - (Math.floor(clock().getTime() / 1000) % 60)));
      return fail(res, 429, `More than ${perMinute} requests this minute. Wait and send again.`);
    }
    windows.set(keyRow.id, { minute, count: w && w.minute === minute ? w.count + 1 : 1 });
    if (windows.size > 10_000) windows.clear();

    const actor = `manager api (key ${keyRow.id})`;
    const asKey = <T>(work: (s: DisasterSession) => Promise<T>) => withDisaster(pool, disasterId, actor, work);
    const tools = { ...(options.geocoder ? { geocoder: options.geocoder } : {}), ...(options.places ? { places: options.places } : {}) };
    const route = `${req.method} ${url.pathname}`;

    if (route === 'GET /v1/units') {
      const units = await asKey(async (s) => (await s.client.query<{ source_ref: string; status: string; offered: boolean }>(
        'SELECT l.source_ref, u.status, l.offered FROM unit_sources l JOIN units u ON u.id = l.unit_id WHERE l.source_id = $1 ORDER BY l.source_ref', [keyRow.source_id],
      )).rows);
      return json(res, 200, { units: units.map((u) => ({ id: u.source_ref, status: u.status, offered: u.offered })) });
    }
    if (route === 'POST /v1/units') {
      const body = z.strictObject({ units: z.array(z.looseObject({ id: ID })).min(1).max(MAX_UNITS_PER_REQUEST) }).safeParse(await readJson(req));
      if (!body.success) return fail(res, 400, `Send { "units": [ ... ] } with 1 to ${MAX_UNITS_PER_REQUEST} units, each with an "id": ${body.error.issues[0]?.message ?? ''}`);
      const ids = body.data.units.map((u) => u.id);
      if (new Set(ids).size !== ids.length) return fail(res, 400, 'An id appears twice in one request.');
      const now = clock();
      const results: { id: string; result: string; problems?: string[] }[] = [];
      for (const unit of body.data.units) {
        const { id, ...rest } = unit;
        const payload = { ...rest, submissionId: id };
        const parsed = managerSyncAdapter.parse(payload);
        // Stored and decided by intake either way, so nothing sent disappears without trace.
        const r = await asKey((s) => ingestRecord(s, keyRow.source_id, managerSyncAdapter, payload, now, tools));
        results.push(parsed.ok ? { id, result: outcomeWord(r) } : { id, result: 'invalid', problems: parsed.reasons });
      }
      await asKey((s) => audit(s, 'manager_api.units', 'manager_api_key', keyRow.id, { count: results.length }));
      return json(res, 200, { results });
    }
    if (route === 'POST /v1/units/withdraw') {
      const body = z.strictObject({ ids: z.array(ID).min(1).max(MAX_UNITS_PER_REQUEST) }).safeParse(await readJson(req));
      if (!body.success) return fail(res, 400, `Send { "ids": [ ... ] } with 1 to ${MAX_UNITS_PER_REQUEST} ids.`);
      const now = clock();
      const results = [];
      for (const id of body.data.ids) {
        const r = await asKey((s) => ingestRecord(s, keyRow.source_id, managerSyncAdapter, { submissionId: id, withdraw: true }, now, tools));
        results.push({ id, result: r.outcome === 'ignored' && !r.sameAsEarlier ? 'not_known' : outcomeWord(r) });
      }
      return json(res, 200, { results });
    }
    if (route === 'POST /v1/full-set') {
      const body = z.strictObject({ ids: z.array(ID).max(50_000), startedAt: z.iso.datetime({ offset: true }) }).safeParse(await readJson(req));
      if (!body.success) return fail(res, 400, 'Send { "ids": [ ... ], "startedAt": "<ISO 8601 time>" }.');
      const startedAt = new Date(body.data.startedAt);
      const now = clock();
      if (startedAt > now) return fail(res, 400, 'startedAt is in the future.');
      try {
        const run = await asKey((s) => reconcileSource(s, { sourceId: keyRow.source_id, startedAt, finishedAt: now, complete: true, identifiers: body.data.ids }));
        return json(res, 200, { result: run.result, held: run.offeredBefore, missing: run.missing, detail: run.result === 'refused' ? 'More than a fifth of your units would be paused at once, so nothing was changed. If those units really are gone, withdraw them by id (POST /v1/units/withdraw), then send the full set again.' : undefined });
      } catch (error) {
        if (error instanceof Error && /already applied/.test(error.message)) return fail(res, 409, 'A newer full set was already applied. Send the list as it is now.');
        throw error;
      }
    }
    return fail(res, 404, 'No such address.');
  }

  const server: Server = createServer((req, res) => {
    handle(req, res).catch((error: unknown) => {
      if (error instanceof HttpError) return fail(res, error.status, error.message);
      onError(error);
      if (res.headersSent) return res.destroy();
      fail(res, 500, 'Something went wrong. What was received before the failure was kept; send the request again.');
    });
  });
  server.headersTimeout = 10_000;
  server.requestTimeout = 120_000;
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port, LOOPBACK, () => {
      server.off('error', reject);
      resolve();
    });
  });
  origin = screenOrigin(options.publicUrl, (server.address() as AddressInfo).port);
  return {
    url: `${origin.origin}/`,
    close: () => new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
      server.closeAllConnections();
    }),
  };
}

class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}
