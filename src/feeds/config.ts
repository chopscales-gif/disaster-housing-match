import { z } from 'zod';
import { isLoopback } from '../auth/identity-provider.js';

/**
 * How to reach one licensed feed, read from a file the operator keeps outside
 * the repository. The secret is never in the file: the file names the
 * environment variable that holds it.
 *
 * Written for the RESO Web API (OData, OAuth2 client credentials), the
 * standard US MLS feeds follow. Each MLS still differs in its filter fields
 * and limits; this has only ever run against the stand-in in
 * local-reso-server.ts.
 */
export const feedConfigSchema = z.strictObject({
  /** The data source records are stored under (data_sources.id). */
  sourceId: z.uuid(),
  /** The Web API's service root, for example https://api.example-mls.com/reso/odata. https, except on this machine. */
  serviceRoot: z.url(),
  /** Usually Property. */
  resource: z.string().regex(/^[A-Za-z]+$/).default('Property'),
  tokenUrl: z.url(),
  clientId: z.string().min(1),
  /** The name of the environment variable holding the client secret. */
  clientSecretEnv: z.string().regex(/^[A-Z][A-Z0-9_]*$/),
  scope: z.string().optional(),
  /**
   * The OData filter for this market, for example
   * "PropertyType eq 'Residential Lease' and PostalCode in ('84101','84102')".
   * The fetcher adds "StandardStatus eq 'Active'": a full run is the set on offer.
   */
  filter: z.string().min(1).max(2000),
  pageSize: z.number().int().min(1).max(1000).default(200),
  /** A run that would need more pages than this stops and is incomplete. */
  maxPages: z.number().int().min(1).max(10_000).default(500),
  timeoutSeconds: z.number().int().min(1).max(300).default(30),
  /** Pause between pages, to stay inside the MLS's rate limit. */
  pauseMs: z.number().int().min(0).max(60_000).default(250),
});
export type FeedConfig = z.infer<typeof feedConfigSchema>;

/** Every address must be https, except one on this machine, for the stand-in. */
export function checkFeedAddresses(config: FeedConfig): void {
  for (const [name, value] of [['serviceRoot', config.serviceRoot], ['tokenUrl', config.tokenUrl]] as const) {
    const url = new URL(value);
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLoopback(url))) throw new Error(`${name} must be https.`);
    if (url.username || url.password) throw new Error(`${name} must not carry a user name or password.`);
  }
}

export function parseFeedConfig(text: string): FeedConfig {
  const config = feedConfigSchema.parse(JSON.parse(text));
  checkFeedAddresses(config);
  return config;
}
