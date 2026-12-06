import type { FeedConfig } from './config.js';

/**
 * Reads one full set of active listings from a RESO Web API: a token by
 * OAuth2 client credentials, then pages of the resource, following
 * @odata.nextLink. Every page must come from the service root's own origin.
 *
 * It never throws for something the feed did: it says how far it got and
 * why it stopped, so the run can be recorded as incomplete and nothing is
 * paused on the strength of a half-read set.
 */

export interface FetchedPage { records: Record<string, unknown>[] }

export type FetchOutcome =
  | { complete: true; pages: number; records: number }
  | { complete: false; pages: number; records: number; reason: string };

/** Largest response accepted, per page. */
const MAX_PAGE_BYTES = 20 * 1024 * 1024;

async function readJson(res: Response): Promise<unknown> {
  const length = Number(res.headers.get('content-length') ?? '0');
  if (length > MAX_PAGE_BYTES) throw new Error(`the response is ${length} bytes, more than ${MAX_PAGE_BYTES}`);
  const text = await res.text();
  if (text.length > MAX_PAGE_BYTES) throw new Error(`the response is more than ${MAX_PAGE_BYTES} characters`);
  return JSON.parse(text);
}

export async function getToken(config: FeedConfig, secret: string, fetchFn: typeof fetch = fetch): Promise<string> {
  const body = new URLSearchParams({ grant_type: 'client_credentials', client_id: config.clientId, client_secret: secret, ...(config.scope ? { scope: config.scope } : {}) });
  const res = await fetchFn(config.tokenUrl, {
    method: 'POST', body, headers: { Accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(config.timeoutSeconds * 1000),
  });
  if (!res.ok) throw new Error(`the token endpoint answered ${res.status}`);
  const json = (await readJson(res)) as { access_token?: unknown; token_type?: unknown };
  if (typeof json.access_token !== 'string' || !json.access_token) throw new Error('the token endpoint gave no access token');
  if (typeof json.token_type === 'string' && json.token_type.toLowerCase() !== 'bearer') throw new Error(`the token endpoint gave a ${json.token_type} token, not a bearer token`);
  return json.access_token;
}

/** The first page's address: the market's filter, and only listings on offer. */
export function firstPageUrl(config: FeedConfig): URL {
  const url = new URL(`${config.serviceRoot.replace(/\/+$/, '')}/${config.resource}`);
  url.searchParams.set('$filter', `(${config.filter}) and StandardStatus eq 'Active'`);
  url.searchParams.set('$top', String(config.pageSize));
  return url;
}

/**
 * Calls `onPage` with each page, in order, and says whether the set was read
 * to its end. `onPage` may throw to stop the run; that is reported as the
 * reason, not thrown on.
 */
export async function readFullSet(
  config: FeedConfig,
  token: string,
  onPage: (page: FetchedPage) => Promise<void>,
  fetchFn: typeof fetch = fetch,
): Promise<FetchOutcome> {
  const origin = new URL(config.serviceRoot).origin;
  let next: URL | null = firstPageUrl(config);
  let pages = 0;
  let records = 0;
  const stop = (reason: string): FetchOutcome => ({ complete: false, pages, records, reason });
  while (next) {
    if (pages >= config.maxPages) return stop(`more than ${config.maxPages} pages; the set was not read to its end`);
    if (next.origin !== origin) return stop(`the next page is at ${next.origin}, not the service's own address`);
    let json: { value?: unknown; '@odata.nextLink'?: unknown };
    try {
      const res = await fetchFn(next, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(config.timeoutSeconds * 1000) });
      if (!res.ok) return stop(`page ${pages + 1} answered ${res.status}`);
      json = (await readJson(res)) as typeof json;
    } catch (error) {
      return stop(`page ${pages + 1} could not be read: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (!Array.isArray(json.value)) return stop(`page ${pages + 1} has no list of records`);
    const page = json.value.filter((r): r is Record<string, unknown> => typeof r === 'object' && r !== null && !Array.isArray(r));
    if (page.length !== json.value.length) return stop(`page ${pages + 1} has entries that are not records`);
    try {
      await onPage({ records: page });
    } catch (error) {
      return stop(`page ${pages + 1} could not be taken in: ${error instanceof Error ? error.message : String(error)}`);
    }
    pages += 1;
    records += page.length;
    const link = json['@odata.nextLink'];
    if (link === undefined || link === null) {
      next = null;
    } else if (typeof link !== 'string') {
      return stop(`page ${pages} gave a next page that is not an address`);
    } else {
      try {
        next = new URL(link, next);
      } catch {
        return stop(`page ${pages} gave a next page that is not an address`);
      }
      if (config.pauseMs > 0) await new Promise((resolve) => setTimeout(resolve, config.pauseMs));
    }
  }
  return { complete: true, pages, records };
}
