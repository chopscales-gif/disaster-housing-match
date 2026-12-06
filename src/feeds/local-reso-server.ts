import { randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

/**
 * A stand-in RESO Web API for development and tests. NOT a real MLS: it
 * serves whatever made-up records it is given, on this machine only. It
 * speaks enough of the Web API for the fetcher to run unchanged: a client
 * credentials token endpoint, and the resource paged with $top and
 * @odata.nextLink. It does not evaluate $filter beyond keeping records whose
 * StandardStatus is Active, which is all the fetcher relies on.
 */

export interface LocalResoServer {
  serviceRoot: string;
  tokenUrl: string;
  /** Replace the records served. */
  setRecords(records: Record<string, unknown>[]): void;
  /** Tests only: make the page after this many fail with this status. */
  failAfterPages(pages: number | null, status?: number): void;
  /** What the last page requests asked for, for tests to check. */
  readonly requests: { path: string; filter: string | null; authorization: string | null }[];
  close(): Promise<void>;
}

export async function startLocalResoServer(options: { clientId: string; clientSecret: string; port?: number }): Promise<LocalResoServer> {
  let records: Record<string, unknown>[] = [];
  let failAfter: number | null = null;
  let failStatus = 500;
  const tokens = new Set<string>();
  const requests: LocalResoServer['requests'] = [];
  let origin = '';
  const json = (res: ServerResponse, status: number, body: unknown) => {
    const text = JSON.stringify(body);
    res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(text) });
    res.end(text);
  };
  async function body(req: IncomingMessage): Promise<URLSearchParams> {
    let text = '';
    for await (const chunk of req) text += chunk;
    return new URLSearchParams(text);
  }
  const server = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? '/', origin);
      if (req.method === 'POST' && url.pathname === '/token') {
        const form = await body(req);
        if (form.get('grant_type') !== 'client_credentials' || form.get('client_id') !== options.clientId || form.get('client_secret') !== options.clientSecret) {
          return json(res, 401, { error: 'invalid_client' });
        }
        const token = randomBytes(24).toString('base64url');
        tokens.add(token);
        return json(res, 200, { access_token: token, token_type: 'Bearer', expires_in: 3600 });
      }
      if (req.method === 'GET' && url.pathname === '/odata/Property') {
        const authorization = req.headers.authorization ?? null;
        requests.push({ path: url.pathname + url.search, filter: url.searchParams.get('$filter'), authorization });
        if (!authorization?.startsWith('Bearer ') || !tokens.has(authorization.slice(7))) return json(res, 401, { error: 'invalid_token' });
        const top = Number(url.searchParams.get('$top') ?? '100');
        const skip = Number(url.searchParams.get('$skip') ?? '0');
        const page = Math.floor(skip / top);
        if (failAfter !== null && page >= failAfter) return json(res, failStatus, { error: 'synthetic failure' });
        const active = records.filter((r) => r['StandardStatus'] === 'Active');
        const value = active.slice(skip, skip + top);
        const next = skip + top < active.length ? `${origin}/odata/Property?$top=${top}&$skip=${skip + top}` : undefined;
        return json(res, 200, { value, ...(next ? { '@odata.nextLink': next } : {}) });
      }
      return json(res, 404, { error: 'not found' });
    })().catch(() => {
      if (!res.headersSent) json(res, 500, { error: 'server_error' });
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port ?? 0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    serviceRoot: `${origin}/odata`,
    tokenUrl: `${origin}/token`,
    setRecords(next) { records = next; },
    failAfterPages(pages, status = 500) { failAfter = pages; failStatus = status; },
    requests,
    close: () => new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
      server.closeAllConnections();
    }),
  };
}
