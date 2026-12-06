import { timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import { isLoopback } from './identity-provider.js';

/**
 * What every screen people sign in to shares: the address it is reached at,
 * the check that a form came from one of its own pages, and the headers sent
 * with every answer. Used by the staff screen (src/review/screen) and the
 * owner screen (src/owner).
 */

export const LOOPBACK = '127.0.0.1';
export const MAX_FORM_BYTES = 16 * 1024;

export const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  // Not 'no-referrer': under that policy a browser sends "Origin: null" with
  // the screen's own forms, and formRefusal turns every one away. The only
  // link that leaves is to the identity provider, and 'same-origin' sends it
  // no referrer.
  'Referrer-Policy': 'same-origin',
  'Cache-Control': 'no-store',
} as const;

/**
 * The address a screen is reached at. Plain http is accepted for the
 * loopback address only, where nothing crosses a network.
 */
export function screenOrigin(publicUrl: string | undefined, port: number): URL {
  if (publicUrl === undefined) return new URL(`http://${LOOPBACK}:${port}`);
  const url = new URL(publicUrl);
  if (url.pathname !== '/' || url.search || url.hash || url.username || url.password) throw new Error('The public address must be an origin only: no path, query or sign-in details.');
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLoopback(url))) throw new Error('The public address must be https.');
  return new URL(url.origin);
}

/**
 * A screen mounted under a path of its own, so that several share one address
 * (the hosted demo, src/demo). The screen is written as if it stood at the
 * root: these move what it sends under the path, and take the path off what
 * it receives. Empty means mounted at the root, and changes nothing.
 */
export function checkBasePath(basePath: string | undefined): string {
  if (basePath === undefined || basePath === '') return '';
  if (!/^(\/[A-Za-z0-9_-]+)+$/.test(basePath)) throw new Error('basePath must be a path like /d/abc/staff: letters, digits, dashes, underscores, no slash at the end.');
  return basePath;
}

/**
 * The page with every link, form and source that names a path on this screen
 * moved under the base path. The shared files under /assets/ are not the
 * screen's and stay where they are.
 */
export function underBase(html: string, basePath: string): string {
  return basePath ? html.replace(/\b(href|action|src|data-src)="\/(?!\/|assets\/)/g, `$1="${basePath}/`) : html;
}

/** The files every screen's pages load in the browser: fonts, the map and its library, home photos (public/assets). */
const ASSETS = path.resolve(import.meta.dirname, '../../public/assets');
const ASSET_TYPES: Readonly<Record<string, string>> = {
  '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json', '.woff2': 'font/woff2', '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml',
  '.mvt': 'application/vnd.mapbox-vector-tile', '.pbf': 'application/x-protobuf', '.txt': 'text/plain; charset=utf-8',
};

/**
 * Answers a GET for /assets/... from public/assets, or says it is not one.
 * Only plain names under that folder, of the types above; never a path that
 * climbs out. On the hosted demo the host serves these itself, before any
 * screen is asked.
 */
export async function serveAsset(pathname: string, res: ServerResponse, headers: Record<string, string>): Promise<boolean> {
  if (!pathname.startsWith('/assets/')) return false;
  let rel: string;
  try {
    rel = decodeURIComponent(pathname.slice('/assets/'.length));
  } catch {
    rel = '';
  }
  const type = ASSET_TYPES[path.extname(rel)];
  // Checked after decoding, so an encoded ".." cannot climb out either.
  if (!type || !/^[A-Za-z0-9 ._@/-]+$/.test(rel) || rel.split('/').some((p) => p === '..' || p === '' || p.startsWith('.'))) {
    res.writeHead(404, { ...headers, 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not found.\n');
    return true;
  }
  try {
    const body = await readFile(path.join(ASSETS, rel));
    res.writeHead(200, { ...headers, 'Content-Type': type, 'Content-Length': body.length, 'Cache-Control': 'public, max-age=86400' });
    res.end(body);
  } catch {
    res.writeHead(404, { ...headers, 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not found.\n');
  }
  return true;
}

/** A redirect to a path on this screen, moved under the base path. An address on another site is left as it is. */
export function locationUnderBase(to: string, basePath: string): string {
  return basePath && to.startsWith('/') && !to.startsWith('//') ? `${basePath}${to}` : to;
}

/**
 * The request's address with the base path taken off, or null when it is not
 * under the base path at all (and so not this screen's).
 */
export function pathWithoutBase(requestUrl: string, basePath: string): string | null {
  if (!basePath) return requestUrl;
  if (requestUrl === basePath) return '/';
  if (!requestUrl.startsWith(`${basePath}/`) && !requestUrl.startsWith(`${basePath}?`)) return null;
  const rest = requestUrl.slice(basePath.length);
  return rest.startsWith('?') ? `/${rest}` : rest;
}

/**
 * What a screen's pages may load: their own stylesheet, fonts, images and
 * scripts (the map and its library, public/assets), map tiles fetched from the
 * site itself, and the map's worker. Nothing from another site, nothing
 * inline. `signOutOrigin` is where a sign-out form may send the person.
 */
export function screenPolicy(signOutOrigin: string | null): string {
  return [
    "default-src 'none'", "style-src 'self'", "script-src 'self'", "img-src 'self' data: blob:", "font-src 'self'",
    "connect-src 'self'", "worker-src 'self' blob:", `form-action 'self'${signOutOrigin ? ` ${signOutOrigin}` : ''}`,
    "base-uri 'none'", "frame-ancestors 'none'",
  ].join('; ');
}

/** Why a form submission is not trusted, or null if it is. */
export function formRefusal(
  headers: { origin?: string | undefined; secFetchSite?: string | undefined; contentType?: string | undefined },
  token: string | null,
  expected: { origin: string; token: string },
  /** The one content type the form may be sent as. A file upload is sent as multipart/form-data. */
  as: 'application/x-www-form-urlencoded' | 'multipart/form-data' = 'application/x-www-form-urlencoded',
): string | null {
  if (headers.origin !== undefined && headers.origin !== expected.origin) return 'The form came from another site.';
  if (headers.secFetchSite !== undefined && headers.secFetchSite !== 'same-origin') return 'The form came from another site.';
  if ((headers.contentType ?? '').split(';')[0]!.trim().toLowerCase() !== as) return 'The form was not sent as a form.';
  const given = Buffer.from(token ?? '');
  const wanted = Buffer.from(expected.token);
  if (given.length !== wanted.length || !timingSafeEqual(given, wanted)) return 'The form is out of date. Go back, reload the page and try again.';
  return null;
}

/**
 * The sign-ins a screen has started and not yet seen come back, by their
 * state, with when each lapses. A return is accepted once, and only for a
 * state in here, so a made-up or replayed return costs the identity provider
 * nothing and writes nothing. Kept in memory: restarting the screen makes
 * anyone part-way through signing in start again. Past `max` in progress the
 * oldest is forgotten and must be started again.
 */
export function signInTracker(lapseMinutes: number, max = 10_000) {
  const inProgress = new Map<string, number>();
  return {
    remember(state: string, now: Date): void {
      for (const [known, lapses] of inProgress) {
        // Insertion order is age order, so the lapsed ones are at the front.
        if (lapses > now.getTime()) break;
        inProgress.delete(known);
      }
      if (inProgress.size >= max) inProgress.delete(inProgress.keys().next().value!);
      inProgress.set(state, now.getTime() + lapseMinutes * 60_000);
    },
    /** True once, for a sign-in this screen started and that has not lapsed. */
    take(state: string, now: Date): boolean {
      const lapses = inProgress.get(state);
      inProgress.delete(state);
      return lapses !== undefined && lapses >= now.getTime();
    },
  };
}

export class FormTooLarge extends Error {}

/** A form that is not one this screen sent. */
export class FormUnreadable extends Error {}

export interface MultipartForm {
  /** Text fields, by name. */
  fields: Map<string, string>;
  /** Files, by field name: the name the browser gave the file and its bytes. */
  files: Map<string, { filename: string; data: Buffer }>;
}

/**
 * Reads a multipart/form-data body (RFC 7578), strictly: at most `maxParts`
 * parts, each named once, a boundary from the Content-Type header, the whole
 * body under `maxBytes`. Anything else is refused, not guessed at. Used only
 * for a file a person chooses on one of our own pages.
 */
export async function readMultipart(req: IncomingMessage, maxBytes: number, maxParts = 8): Promise<MultipartForm> {
  const type = req.headers['content-type'] ?? '';
  const match = /^multipart\/form-data;\s*boundary=(?:"([^"]{1,70})"|([^\s;]{1,70}))\s*$/i.exec(type);
  if (!match) throw new FormUnreadable('The form was not sent as a file upload.');
  const boundary = Buffer.from(`--${match[1] ?? match[2]}`);
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > maxBytes) throw new FormTooLarge();
    chunks.push(chunk as Buffer);
  }
  const body = Buffer.concat(chunks);
  const form: MultipartForm = { fields: new Map(), files: new Map() };
  let at = body.indexOf(boundary);
  if (at !== 0) throw new FormUnreadable('The upload does not begin with its boundary.');
  for (let parts = 0; ; parts += 1) {
    at += boundary.length;
    if (body.subarray(at, at + 2).toString() === '--') return form;
    if (body.subarray(at, at + 2).toString() !== '\r\n') throw new FormUnreadable('The upload is not laid out as expected.');
    if (parts >= maxParts) throw new FormUnreadable('The upload has more parts than this page sends.');
    const headerEnd = body.indexOf('\r\n\r\n', at + 2);
    if (headerEnd < 0) throw new FormUnreadable('A part of the upload has no end to its headers.');
    const headers = body.subarray(at + 2, headerEnd).toString('utf8');
    const next = body.indexOf(Buffer.concat([Buffer.from('\r\n'), boundary]), headerEnd + 4);
    if (next < 0) throw new FormUnreadable('A part of the upload has no end.');
    const data = body.subarray(headerEnd + 4, next);
    const disposition = /^content-disposition:\s*form-data;\s*name="([^"]{1,50})"(?:;\s*filename="([^"]{0,255})")?\s*$/im.exec(headers);
    if (!disposition) throw new FormUnreadable('A part of the upload does not say what it is.');
    const name = disposition[1]!;
    if (form.fields.has(name) || form.files.has(name)) throw new FormUnreadable(`The upload names "${name}" twice.`);
    if (disposition[2] !== undefined) form.files.set(name, { filename: disposition[2], data: Buffer.from(data) });
    else form.fields.set(name, data.toString('utf8'));
    at = next + 2;
  }
}

export async function readForm(req: IncomingMessage, maxBytes = MAX_FORM_BYTES): Promise<URLSearchParams> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > maxBytes) throw new FormTooLarge();
    chunks.push(chunk as Buffer);
  }
  return new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
}
