import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import pg from 'pg';
import { connectIdentityProvider, isLoopback } from '../../src/auth/identity-provider.js';
import { DEFAULT_SESSION_POLICY } from '../../src/auth/policy.js';
import { assertValidPolicy, DEFAULT_POLICY, type AccessibleUnitPriority, type MatchingPolicy } from '../../src/domain/policy.js';
import { assertRestrictedConnection, findDisasterId } from '../../src/db/restricted.js';
import { createTigerGeocoder } from '../../src/intake/geocoding/tiger.js';
import { assertValidPlacementPolicy, DEFAULT_PLACEMENT_POLICY, type PlacementPolicy } from '../../src/placement/policy.js';
import { startReviewScreen } from '../../src/review/screen/server.js';
import { createOsrmRouter } from '../../src/routing/osrm.js';
import { createDistrictLookup } from '../../src/schools/districts.js';

/** What gives the drive times, from the record scripts/routing/prepare.sh wrote. */
function routingLabel(): string {
  try {
    return readFileSync('data/osrm/SOURCE.txt', 'utf8').trim().split('\n').join('; ');
  } catch {
    throw new Error('data/osrm/SOURCE.txt is missing: build the routing data first (bash scripts/routing/prepare.sh).');
  }
}

/**
 * Opens the staff screen for one disaster: the review pages for reviewers and
 * the placement pages for caseworkers.
 *
 *   npm run review:serve -- --disaster DR-0000 --issuer <identity provider address> --client-id <id>
 *
 * People sign in through the identity provider, and only those an
 * administrator has given access (npm run auth:grant) get in. Options:
 *
 *   --client-key <file>  This screen's private key (PEM, RSA 2048 or more),
 *                        whose public half is registered with the provider.
 *                        Without it the screen is a public client using PKCE.
 *   --acr <value>        Refuse a sign-in unless the provider says it met this
 *                        assurance level. May be given more than once. The
 *                        same values are asked for in the request.
 *   --prompt <value>     Sent as the prompt parameter, for a provider that needs it.
 *   --auth-time-from-userinfo  Read the time of sign-in from the provider's
 *                        userinfo endpoint, for a provider whose identity
 *                        token leaves it out (Login.gov documents this).
 *   --public-url <url>   The https address people reach the screen at, when it
 *                        sits behind a proxy. The screen itself always listens
 *                        on this machine only. With a public address,
 *                        --client-key and --acr are required and the provider
 *                        cannot be one on this machine.
 *   --port <port>        Default 54480.
 *
 * How holds placed from this screen behave. Each is FEMA's to set; the
 * defaults are ours (docs/ASSUMPTIONS.md). A hold keeps the settings it was
 * placed under, so changing one here moves no hold already running.
 *
 *   --hold-hours <n>            A hold runs out this long after it is placed. Default 72.
 *   --extension-hours <n>       One extension adds this much. Default 72.
 *   --max-extensions <n>        How many times a hold may be extended. Default 2.
 *   --max-unanswered-holds <n>  After this many holds of one unit for one
 *                               household have run out with nobody acting, the
 *                               unit is not proposed to it again until a
 *                               person allows it. Default 2.
 *
 * How a match run from this screen treats accessible units (FEMA's guide
 * gives them to households that need them first; how firmly is FEMA's to say):
 *
 *   --accessible-unit-priority <none|within_tier|ahead_of_tier>
 *                               Where a household with accessibility
 *                               requirements stands when units are scarce:
 *                               by tier and registration only; ahead of others
 *                               in its tier; or ahead of every tier. Default
 *                               within_tier.
 *   --travel <straight_line|drive_time>  How distance to a household's key
 *                               places is measured. drive_time needs the
 *                               routing service (scripts/routing/prepare.sh,
 *                               docker compose --profile routing up -d routing).
 *                               Default straight_line.
 *   --routing-url <url>         The routing service. Default http://127.0.0.1:54500.
 *   --unneeded-feature-seconds <n>  In drive_time, the seconds each unneeded
 *                               accessibility feature counts as. Default 150.
 *   --unneeded-feature-meters <n>  Each accessibility feature a household did
 *                               not ask for counts as this many meters of
 *                               added distance when choosing its unit. Zero
 *                               switches it off. Default 2000.
 *   --check-school-districts    Flag a proposed unit that is in a different
 *                               school district from a household's school, or
 *                               whose district cannot be found. Needs
 *                               GEOCODER_DATABASE_URL with the boundaries
 *                               loaded (scripts/schools/load-districts.sh).
 *
 * While the screen runs it ends holds that have run out, every minute. While
 * it is stopped nothing does: use npm run placement:expire.
 *
 * For local development, npm run auth:local-provider starts a stand-in
 * provider; use the issuer and client id it prints.
 *
 * Needs SERVICE_DATABASE_URL: a login that is a member of dlth_service and
 * nothing more (npm run db:service-login makes one for local development).
 * The screen will not start on the owner's login or any other that row-level
 * security does not hold back. With GEOCODER_DATABASE_URL set, a record that
 * was rejected for want of a map location can be run again.
 */
const { values } = parseArgs({
  options: {
    disaster: { type: 'string' },
    issuer: { type: 'string' },
    'client-id': { type: 'string' },
    'client-key': { type: 'string' },
    acr: { type: 'string', multiple: true },
    prompt: { type: 'string' },
    'auth-time-from-userinfo': { type: 'boolean', default: false },
    'public-url': { type: 'string' },
    port: { type: 'string', default: '54480' },
    'hold-hours': { type: 'string' },
    'extension-hours': { type: 'string' },
    'max-extensions': { type: 'string' },
    'max-unanswered-holds': { type: 'string' },
    'accessible-unit-priority': { type: 'string' },
    'unneeded-feature-meters': { type: 'string' },
    travel: { type: 'string' },
    'routing-url': { type: 'string', default: 'http://127.0.0.1:54500' },
    'unneeded-feature-seconds': { type: 'string' },
    'check-school-districts': { type: 'boolean', default: false },
  },
});

/** The defaults, with whatever was given on the command line in place of them. Named for what changed, so each hold records which settings it ran under. */
function placementPolicyFrom(given: typeof values): PlacementPolicy {
  const number = (text: string | undefined, otherwise: number) => (text === undefined ? otherwise : Number(text));
  const d = DEFAULT_PLACEMENT_POLICY;
  const policy = {
    version: d.version,
    holdHours: number(given['hold-hours'], d.holdHours),
    extensionHours: number(given['extension-hours'], d.extensionHours),
    maxExtensions: number(given['max-extensions'], d.maxExtensions),
    maxUnansweredHolds: number(given['max-unanswered-holds'], d.maxUnansweredHolds),
  };
  const changed = policy.holdHours !== d.holdHours || policy.extensionHours !== d.extensionHours || policy.maxExtensions !== d.maxExtensions || policy.maxUnansweredHolds !== d.maxUnansweredHolds;
  if (changed) policy.version = `${d.version}+hold${policy.holdHours}h-ext${policy.extensionHours}h-x${policy.maxExtensions}-unanswered${policy.maxUnansweredHolds}`;
  assertValidPlacementPolicy(policy);
  return policy;
}
/** The same for the rules a match run uses, so each run records which it ran under. */
function matchingPolicyFrom(given: typeof values): MatchingPolicy {
  const d = DEFAULT_POLICY;
  const policy: MatchingPolicy = {
    ...d,
    accessibleUnitPriority: (given['accessible-unit-priority'] ?? d.accessibleUnitPriority ?? 'none') as AccessibleUnitPriority,
    unneededAccessibilityFeatureMeters: given['unneeded-feature-meters'] === undefined ? (d.unneededAccessibilityFeatureMeters ?? 0) : Number(given['unneeded-feature-meters']),
    ...(given.travel === 'drive_time' ? {
      travel: 'drive_time' as const,
      unneededAccessibilityFeatureSeconds: given['unneeded-feature-seconds'] === undefined ? (d.unneededAccessibilityFeatureSeconds ?? 150) : Number(given['unneeded-feature-seconds']),
    } : given.travel !== undefined && given.travel !== 'straight_line' ? { travel: given.travel as never } : {}),
    ...(given['check-school-districts'] ? { checkSchoolDistricts: true } : {}),
  };
  if (policy.accessibleUnitPriority !== d.accessibleUnitPriority || policy.unneededAccessibilityFeatureMeters !== d.unneededAccessibilityFeatureMeters || policy.travel === 'drive_time' || policy.checkSchoolDistricts) {
    policy.version = `${d.version}+accessible-${policy.accessibleUnitPriority}-feature${policy.unneededAccessibilityFeatureMeters}m${policy.travel === 'drive_time' ? `-drive-feature${policy.unneededAccessibilityFeatureSeconds}s` : ''}${policy.checkSchoolDistricts ? '-school-districts' : ''}`;
  }
  assertValidPolicy(policy);
  return policy;
}
let placementPolicy: PlacementPolicy;
let matchingPolicy: MatchingPolicy;
try {
  placementPolicy = placementPolicyFrom(values);
  matchingPolicy = matchingPolicyFrom(values);
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
}
const databaseUrl = process.env['SERVICE_DATABASE_URL'];
const geocoderUrl = process.env['GEOCODER_DATABASE_URL'];
const port = Number(values.port);
if (!values.disaster || !values.issuer || !values['client-id'] || !databaseUrl || !Number.isInteger(port) || port < 1 || port > 65535) {
  console.error('Usage: npm run review:serve -- --disaster <declaration number> --issuer <identity provider address> --client-id <id>');
  console.error('         [--client-key <PEM file>] [--acr <value>]... [--prompt <value>] [--auth-time-from-userinfo] [--public-url <https address>] [--port <port>]');
  console.error('         [--hold-hours <n>] [--extension-hours <n>] [--max-extensions <n>] [--max-unanswered-holds <n>]');
  console.error('         [--accessible-unit-priority <none|within_tier|ahead_of_tier>] [--unneeded-feature-meters <n>]');
  console.error('         [--travel <straight_line|drive_time>] [--routing-url <url>] [--unneeded-feature-seconds <n>] [--check-school-districts]');
  console.error('SERVICE_DATABASE_URL must be set to a login that is a member of dlth_service (npm run db:service-login).');
  process.exit(1);
}
if (matchingPolicy.checkSchoolDistricts && !geocoderUrl) {
  console.error('--check-school-districts needs GEOCODER_DATABASE_URL, the database the school district boundaries are loaded into.');
  process.exit(1);
}

// A screen people reach over a network must use a real provider, prove itself to it, and say how strong a sign-in it requires.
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
// An idle connection the database drops must not take the screen down. The next request opens a new one.
pool.on('error', (error) => console.error(`Database connection lost: ${error.message}`));
const geocoder = geocoderUrl ? createTigerGeocoder({ connectionString: geocoderUrl }) : undefined;
const districts = matchingPolicy.checkSchoolDistricts && geocoderUrl ? createDistrictLookup({ connectionString: geocoderUrl }) : undefined;
const shutDown = async () => {
  await districts?.close();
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
  const router = matchingPolicy.travel === 'drive_time'
    ? createOsrmRouter({ baseUrl: values['routing-url']!, label: routingLabel() })
    : undefined;
  // Refuse to start, rather than fail at the first match, when no boundaries are loaded.
  const districtsLabel = districts ? await districts.describe() : undefined;
  const screen = await startReviewScreen({
    pool, disasterId, identityProvider, port, placementPolicy, matchingPolicy, ...(router ? { router } : {}), ...(districts ? { districts } : {}),
    ...(values['public-url'] ? { publicUrl: values['public-url'] } : {}),
    ...(geocoder ? { geocoder, places: geocoder } : {}),
  });
  console.log(`Staff screen for ${values.disaster}: ${screen.url}`);
  console.log(`A match run here puts households with accessibility requirements ${{ none: 'in no special place', within_tier: 'ahead of others in their tier', ahead_of_tier: 'ahead of every tier' }[matchingPolicy.accessibleUnitPriority ?? 'none']}, and counts each accessibility feature a household did not ask for as ${matchingPolicy.unneededAccessibilityFeatureMeters ?? 0} m of added distance (policy ${matchingPolicy.version}).`);
  console.log(`Holds placed here last ${placementPolicy.holdHours} hours, can be extended ${placementPolicy.maxExtensions} time(s) by ${placementPolicy.extensionHours} hours, and a unit stops being proposed to a household after ${placementPolicy.maxUnansweredHolds} hold(s) of it ran out unanswered. Holds that have run out are ended every minute while this screen runs.`);
  console.log(`Sign-in is through ${identityProvider.issuer}. The provider must be told it may send people back to ${screen.url}sign-in/callback${identityProvider.signOutOrigin ? ` and ${screen.url}signed-out` : ''}.`);
  console.log(`Sessions end after ${DEFAULT_SESSION_POLICY.idleMinutes} minutes unused or ${DEFAULT_SESSION_POLICY.maxHoursSinceSignIn} hours after sign-in. Ctrl-C to stop.`);
  if (!values['client-key']) console.log('No --client-key: the screen does not prove itself to the provider. Acceptable on this machine; not for a real provider.');
  if (!values.acr?.length) console.log('No --acr: the screen accepts whatever strength of sign-in the provider allows.');
  if (districtsLabel) console.log(`A proposed unit in a different school district from a household's school is flagged, by ${districtsLabel}.`);
  if (!geocoder) console.log('GEOCODER_DATABASE_URL is not set: records that need a map location cannot be run again or placed by hand.');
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
