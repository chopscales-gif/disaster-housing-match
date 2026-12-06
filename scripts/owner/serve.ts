import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import pg from 'pg';
import { connectIdentityProvider, isLoopback } from '../../src/auth/identity-provider.js';
import { DEFAULT_SESSION_POLICY } from '../../src/auth/policy.js';
import { assertRestrictedConnection, findDisasterId } from '../../src/db/restricted.js';
import { DEFAULT_POLICY } from '../../src/domain/policy.js';
import { createTigerGeocoder } from '../../src/intake/geocoding/tiger.js';
import { startOwnerScreen } from '../../src/owner/screen/server.js';

/**
 * Opens the owner screen for one disaster: where owners and managers offer
 * units, change them, confirm them and withdraw them.
 *
 *   npm run owner:serve -- --disaster DR-0000 --source <owner-entry source id> --issuer <identity provider address> --client-id <id>
 *
 * Anyone the identity provider vouches for can sign in. Options:
 *
 *   --client-key <file>          This screen's private key (PEM, RSA 2048 or more), registered with the provider.
 *   --acr <value>                Ask the provider for this assurance level, and refuse a sign-in that did not meet it.
 *                                For Login.gov, urn:acr.login.gov:auth-only (sign-in only) or
 *                                urn:acr.login.gov:verified (identity verified). Which one is FEMA's to decide.
 *   --prompt <value>             Sent as the prompt parameter. Login.gov requires select_account.
 *   --auth-time-from-userinfo    Read the time of sign-in from the userinfo endpoint. Login.gov needs this.
 *   --public-url <url>           The https address people reach the screen at, behind a proxy.
 *   --max-units <n>              Units one account may offer that are not withdrawn. Default 10.
 *   --port <port>                Default 54490.
 *
 * Needs SERVICE_DATABASE_URL (npm run db:service-login). With
 * GEOCODER_DATABASE_URL set, a unit is placed on the map from its address;
 * without it, every new unit waits for a reviewer to place it.
 *
 * The source is made once, on the owner's login: npm run owner:source.
 */
const { values } = parseArgs({
  options: {
    disaster: { type: 'string' },
    source: { type: 'string' },
    issuer: { type: 'string' },
    'client-id': { type: 'string' },
    'client-key': { type: 'string' },
    acr: { type: 'string', multiple: true },
    prompt: { type: 'string' },
    'auth-time-from-userinfo': { type: 'boolean', default: false },
    'public-url': { type: 'string' },
    port: { type: 'string', default: '54490' },
    'max-units': { type: 'string' },
  },
});

const databaseUrl = process.env['SERVICE_DATABASE_URL'];
const geocoderUrl = process.env['GEOCODER_DATABASE_URL'];
const port = Number(values.port);
if (!values.disaster || !values.source || !values.issuer || !values['client-id'] || !databaseUrl || !Number.isInteger(port) || port < 1 || port > 65535) {
  console.error('Usage: npm run owner:serve -- --disaster <declaration number> --source <owner-entry source id> --issuer <identity provider address> --client-id <id>');
  console.error('         [--client-key <PEM file>] [--acr <value>]... [--prompt <value>] [--auth-time-from-userinfo] [--public-url <https address>] [--port <port>]');
  console.error('SERVICE_DATABASE_URL must be set to a login that is a member of dlth_service (npm run db:service-login).');
  process.exit(1);
}

const publicAddress = values['public-url'] ? new URL(values['public-url']) : null;
if (publicAddress && !isLoopback(publicAddress)) {
  const issuer = new URL(values.issuer);
  const missing = [
    ...(issuer.protocol !== 'https:' || isLoopback(issuer) ? ['an identity provider that is not on this machine (--issuer)'] : []),
    ...(values['client-key'] ? [] : ['the screen\'s key (--client-key)']),
    ...(values.acr?.length ? [] : ['the strength of sign-in required (--acr)']),
  ];
  if (missing.length) {
    console.error(`A screen with a public address needs ${missing.join(', and ')}.`);
    process.exit(1);
  }
}

const pool = new pg.Pool({ connectionString: databaseUrl });
pool.on('error', (error) => console.error(`Database connection lost: ${error.message}`));
const geocoder = geocoderUrl ? createTigerGeocoder({ connectionString: geocoderUrl }) : undefined;
const shutDown = async () => {
  await geocoder?.close();
  await pool.end();
};
try {
  await assertRestrictedConnection(pool);
  const disasterId = await findDisasterId(pool, values.disaster);
  if (!disasterId) throw new Error(`No disaster with declaration number ${values.disaster}.`);
  const identityProvider = await connectIdentityProvider({
    issuer: values.issuer,
    clientId: values['client-id'],
    maxSignInAgeSeconds: DEFAULT_SESSION_POLICY.maxHoursSinceSignIn * 3600,
    authTimeFromUserInfo: values['auth-time-from-userinfo'],
    ...(values['client-key'] ? { privateKeyPem: readFileSync(values['client-key'], 'utf8') } : {}),
    ...(values.acr?.length ? { requestAcr: values.acr, acceptAcr: values.acr } : {}),
    ...(values.prompt ? { prompt: values.prompt } : {}),
  });
  const screen = await startOwnerScreen({
    pool, disasterId, sourceId: values.source, identityProvider, port, vacancyMaxAgeHours: DEFAULT_POLICY.vacancyMaxAgeHours,
    ...(values['max-units'] !== undefined ? { maxOpenUnitsPerAccount: Number(values['max-units']) } : {}),
    ...(values['public-url'] ? { publicUrl: values['public-url'] } : {}),
    ...(geocoder ? { geocoder, places: geocoder } : {}),
  });
  console.log(`Owner screen for ${values.disaster}: ${screen.url}`);
  console.log(`Sign-in is through ${identityProvider.issuer}. The provider must be told it may send people back to ${screen.url}sign-in/callback${identityProvider.signOutOrigin ? ` and ${screen.url}signed-out` : ''}.`);
  if (!values.acr?.length) console.log('No --acr: the screen accepts whatever strength of sign-in the provider allows.');
  if (!geocoder) console.log('GEOCODER_DATABASE_URL is not set: every new unit waits for a reviewer to place it on the map.');
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.once(signal, () => {
      void screen.close().then(shutDown);
    });
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
  await shutDown();
}
