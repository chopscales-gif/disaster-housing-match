import type pg from 'pg';
import { grantAccess } from '../../src/auth/admin.js';
import { connectIdentityProvider, type IdentityProvider, type IdentityProviderOptions } from '../../src/auth/identity-provider.js';
import { startLocalIdentityProvider, type LocalIdentityProvider, type LocalIdentityProviderOptions, type LocalPerson } from '../../src/auth/local-identity-provider.js';
import { actorFor, type StaffRole } from '../../src/auth/sessions.js';
import { startReviewScreen, type ReviewScreen, type ReviewScreenOptions } from '../../src/review/screen/server.js';

/**
 * A review screen for tests, with the stand-in identity provider behind it and
 * one person already given access and signed in.
 */

export const CLIENT_ID = 'dlth-review-test';
/** The first has access. The others exist at the provider and have been given nothing. */
export const PEOPLE: readonly LocalPerson[] = [
  { subject: 'subject-reviewer', name: 'Name The Provider Uses', email: 'reviewer@example.invalid' },
  { subject: 'subject-second', name: 'Second Person', email: 'second@example.invalid' },
  { subject: 'subject-stranger', name: 'Stranger', email: 'stranger@example.invalid' },
];
export const REVIEWER_NAME = 'Screen Reviewer';

/** Enough of a browser to sign in: it follows nothing by itself and keeps cookies the way a browser would. */
export class TestBrowser {
  readonly cookies = new Map<string, string>();
  /** The last Set-Cookie lines seen, as sent. */
  lastSetCookies: string[] = [];

  constructor(private readonly base: string) {}

  async fetch(pathOrUrl: string, init: { method?: string; fields?: Record<string, string>; headers?: Record<string, string> } = {}): Promise<Response> {
    const cookie = [...this.cookies].map(([name, value]) => `${name}=${value}`).join('; ');
    const res = await fetch(new URL(pathOrUrl, this.base), {
      method: init.method ?? (init.fields ? 'POST' : 'GET'),
      ...(init.fields ? { body: new URLSearchParams(init.fields) } : {}),
      headers: { ...(cookie ? { Cookie: cookie } : {}), ...init.headers },
      redirect: 'manual',
    });
    const set = res.headers.getSetCookie();
    if (set.length) this.lastSetCookies = set;
    for (const line of set) {
      const [pair, ...attributes] = line.split(';').map((part) => part.trim());
      const at = pair!.indexOf('=');
      const name = pair!.slice(0, at);
      const value = pair!.slice(at + 1);
      if (!value || attributes.some((a) => a.toLowerCase() === 'max-age=0')) this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
    return res;
  }

  get = (pathname: string, headers: Record<string, string> = {}) => this.fetch(pathname, { headers });

  /** Sends a form with a file, as a browser does for <input type="file">. */
  async postFile(pathname: string, fields: Record<string, string>, file: { field: string; name: string; text: string }, headers: Record<string, string> = {}): Promise<Response> {
    const body = new FormData();
    for (const [k, v] of Object.entries(fields)) body.append(k, v);
    body.append(file.field, new Blob([file.text], { type: 'text/csv' }), file.name);
    const cookie = [...this.cookies].map(([name, value]) => `${name}=${value}`).join('; ');
    return fetch(new URL(pathname, this.base), { method: 'POST', body, headers: { ...(cookie ? { Cookie: cookie } : {}), ...headers }, redirect: 'manual' });
  }
  post = (pathname: string, fields: Record<string, string>, headers: Record<string, string> = {}) => this.fetch(pathname, { fields, headers });

  /** Sends a form whose fields may repeat, as ticked checkboxes do. */
  async postBody(pathname: string, body: URLSearchParams, headers: Record<string, string> = {}): Promise<Response> {
    const cookie = [...this.cookies].map(([name, value]) => `${name}=${value}`).join('; ');
    return fetch(new URL(pathname, this.base), { method: 'POST', body, headers: { ...(cookie ? { Cookie: cookie } : {}), ...headers }, redirect: 'manual' });
  }

  /** Starts a sign-in and stops at the provider's page of people. Returns that page's address and text. */
  async startSignIn(): Promise<{ at: string; page: string }> {
    const start = await this.get('/sign-in/start');
    if (start.status !== 303) throw new Error(`sign-in start answered ${start.status}`);
    const at = start.headers.get('location')!;
    const res = await this.fetch(at);
    return { at, page: await res.text() };
  }

  /** Chooses a person at the provider and returns the address it sends the browser back to, without going there. */
  async choose(started: { at: string; page: string }, person: number | 'none'): Promise<string> {
    const link = new RegExp(`href="(/authorize/choose\\?request=[^"&]+&amp;person=${person})"`).exec(started.page);
    if (!link) throw new Error('the provider did not offer that person');
    const chosen = await this.fetch(new URL(link[1]!.replace('&amp;', '&'), started.at).href);
    if (chosen.status !== 303) throw new Error(`the provider answered ${chosen.status}`);
    return chosen.headers.get('location')!;
  }

  /** The whole sign-in. Returns what the screen answered when the provider sent the browser back. */
  async signIn(person = 0): Promise<Response> {
    return this.fetch(await this.choose(await this.startSignIn(), person));
  }

  /** The token this session's forms carry, read from a page. */
  async formToken(pathname = '/'): Promise<string> {
    const page = await (await this.get(pathname)).text();
    const found = /name="csrf" value="([^"]+)"/.exec(page);
    if (!found) throw new Error(`no form token on ${pathname}`);
    return found[1]!;
  }
}

export interface TestScreen {
  screen: ReviewScreen;
  idp: LocalIdentityProvider;
  provider: IdentityProvider;
  /** Signed in as the person who has access. */
  browser: TestBrowser;
  accountId: string;
  /** What that person's decisions are recorded under. */
  actor: string;
  /** A browser with no cookies. */
  newBrowser(): TestBrowser;
  close(): Promise<void>;
}

export async function startTestScreen(
  owner: pg.Pool,
  disasterId: string,
  options: {
    screen?: Partial<Omit<ReviewScreenOptions, 'pool' | 'disasterId' | 'identityProvider'>>;
    idp?: Partial<Omit<LocalIdentityProviderOptions, 'port' | 'clientId' | 'people'>>;
    provider?: Partial<Omit<IdentityProviderOptions, 'issuer' | 'clientId'>>;
    /** False leaves the browser signed out. */
    signIn?: boolean;
    /** What the first person may do. Default: reviewer only. */
    roles?: readonly StaffRole[];
  } = {},
): Promise<TestScreen> {
  const idp = await startLocalIdentityProvider({ port: 0, clientId: CLIENT_ID, people: PEOPLE, ...options.idp });
  let screen: ReviewScreen | undefined;
  try {
    const provider = await connectIdentityProvider({ issuer: idp.issuer, clientId: CLIENT_ID, maxSignInAgeSeconds: 12 * 3600, ...options.provider });
    screen = await startReviewScreen({ pool: owner, disasterId, identityProvider: provider, port: 0, ...options.screen });
    const base = screen.url;
    idp.allow(`${base}sign-in/callback`, `${base}signed-out`);
    let granted!: Awaited<ReturnType<typeof grantAccess>>;
    for (const role of options.roles ?? (['reviewer'] as const)) {
      granted = await grantAccess(owner, {
        disasterId, issuer: idp.issuer, subject: PEOPLE[0]!.subject, displayName: REVIEWER_NAME, role, by: 'Test Administrator',
      });
    }
    const browser = new TestBrowser(base);
    if (options.signIn !== false) {
      const back = await browser.signIn(0);
      if (back.status !== 303) throw new Error(`sign-in answered ${back.status}: ${await back.text()}`);
    }
    const started = screen;
    return {
      screen, idp, provider, browser, accountId: granted.accountId,
      actor: actorFor({ id: granted.accountId, displayName: REVIEWER_NAME }),
      newBrowser: () => new TestBrowser(base),
      close: async () => {
        await started.close();
        await idp.close();
      },
    };
  } catch (error) {
    await screen?.close();
    await idp.close();
    throw error;
  }
}
