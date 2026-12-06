import path from 'node:path';
import pg from 'pg';
import { connectIdentityProvider } from '../../src/auth/identity-provider.js';
import { startLocalIdentityProvider } from '../../src/auth/local-identity-provider.js';
import { startAdminScreen } from '../../src/admin/screen/server.js';
import { assertRestrictedConnection } from '../../src/db/restricted.js';
import { migrate } from '../../src/db/migrate.js';
import { DEFAULT_POLICY } from '../../src/domain/policy.js';
import { createTigerGeocoder } from '../../src/intake/geocoding/tiger.js';
import { startOwnerScreen } from '../../src/owner/screen/server.js';
import { asLogin, makeServiceLogin } from '../../src/demo/logins.js';
import { DEMO_PEOPLE, seedDisaster } from '../../src/demo/seed.js';
import { startReviewScreen } from '../../src/review/screen/server.js';

/**
 * The whole system on this machine, with a made-up disaster already under way,
 * in one command and with nothing to download but the database image:
 *
 *   npm run db:up
 *   npm run showcase
 *
 * It makes a fresh database, dlth_showcase, on the local Docker database
 * (dropping the one an earlier showcase left), loads a story into it through
 * the same intake every real record goes through, and starts the staff, owner
 * and administrator screens with a stand-in sign-in. Ctrl-C stops everything;
 * the database is kept until the next showcase replaces it.
 *
 * SYNTHETIC DATA ONLY. The addresses are made up; the map points are spread
 * over Salt Lake City so distances mean something. The rent limits are HUD's
 * FY 2027 Fair Market Rents for the Salt Lake City metro area, drawn as one
 * box over the showcase area. Without the 1.3 GB of street data
 * (scripts/geocoder/load-tiger.sh), a unit offered on the owner screen cannot
 * be placed from its address, so it waits for a reviewer; and distance is
 * measured in a straight line, not by road.
 *
 * With GEOCODER_DATABASE_URL set to a database the street data is loaded
 * into, addresses typed on the owner screen and the household form are placed
 * on the map as they would be anywhere else.
 *
 * Needs DATABASE_URL for the local owner, or the default of docker-compose.yml.
 */

const OWNER_URL = process.env['DATABASE_URL'] ?? 'postgres://dlth:dlth_local_only@localhost:54417/dlth';
const DB = 'dlth_showcase';
const PORTS = { staff: 54480, provider: 54481, owner: 54490, admin: 54470 };
const CLIENT_ID = 'dlth-showcase';
const ownerUrl = (database: string) => {
  const url = new URL(OWNER_URL);
  url.pathname = `/${database}`;
  return url.toString();
};

async function freshDatabase(): Promise<void> {
  const admin = new pg.Client({ connectionString: OWNER_URL });
  await admin.connect();
  try {
    await admin.query(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`);
    await admin.query(`CREATE DATABASE ${DB}`);
  } finally {
    await admin.end();
  }
}

async function main(): Promise<void> {
  console.log('Making a fresh showcase database...');
  await freshDatabase();
  const owner = new pg.Pool({ connectionString: ownerUrl(DB) });
  const closers: (() => Promise<void>)[] = [async () => owner.end()];
  const shutDown = async () => {
    for (const close of closers.reverse()) await close().catch(() => undefined);
  };
  try {
    await migrate(owner, path.resolve(import.meta.dirname, '../../db/migrations'));
    const servicePassword = await makeServiceLogin(owner, 'dlth_showcase_service', 'dlth_service');
    const adminPassword = await makeServiceLogin(owner, 'dlth_showcase_admin', 'dlth_admin_service');

    const idp = await startLocalIdentityProvider({ port: PORTS.provider, clientId: CLIENT_ID, people: DEMO_PEOPLE.map(({ subject, name, email }) => ({ subject, name, email })) });
    closers.push(() => idp.close());
    console.log('Owners offer their homes, caseworkers register households and run the match...');
    const { disasterId, ownerSourceId: ownerSource } = await seedDisaster(owner, {
      declarationNumber: 'SYN-SHOWCASE', name: 'Showcase: a made-up flood in Salt Lake City (synthetic, not a real disaster)', issuer: idp.issuer,
    });

    const geocoderUrl = process.env['GEOCODER_DATABASE_URL'];
    const geocoder = geocoderUrl ? createTigerGeocoder({ connectionString: geocoderUrl }) : undefined;
    if (geocoder) closers.push(() => geocoder.close());
    const street = geocoder ? { geocoder, places: geocoder } : {};
    const service = new pg.Pool({ connectionString: asLogin(ownerUrl(DB), 'dlth_showcase_service', servicePassword) });
    const adminService = new pg.Pool({ connectionString: asLogin(ownerUrl(DB), 'dlth_showcase_admin', adminPassword) });
    closers.push(async () => service.end(), async () => adminService.end());
    // The screens run as they would anywhere: on logins row-level security holds back, never the owner's.
    await assertRestrictedConnection(service);
    await assertRestrictedConnection(adminService, 'dlth_admin');
    const provider = await connectIdentityProvider({ issuer: idp.issuer, clientId: CLIENT_ID, maxSignInAgeSeconds: 12 * 3600 });
    const staff = await startReviewScreen({ pool: service, disasterId, identityProvider: provider, port: PORTS.staff, ...street });
    closers.push(() => staff.close());
    const owners = await startOwnerScreen({ pool: service, disasterId, sourceId: ownerSource, identityProvider: provider, vacancyMaxAgeHours: DEFAULT_POLICY.vacancyMaxAgeHours, port: PORTS.owner, ...street });
    closers.push(() => owners.close());
    const admin = await startAdminScreen({ pool: adminService, disasterId, identityProvider: provider, port: PORTS.admin });
    closers.push(() => admin.close());
    for (const screen of [staff, owners, admin]) idp.allow(`${screen.url}sign-in/callback`, `${screen.url}signed-out`);

    console.log(`
The showcase is running. SYNTHETIC DATA ONLY. Ctrl-C stops it.

Sign-in is a stand-in that asks for no password: choose who you are on its page.

  Staff screen          ${staff.url}
    Riley Reviewer      decides what intake could not (a home offered twice, written two ways, is waiting)
    Casey Caseworker    registers households, runs the match, holds homes, records leases
  Owner screen          ${owners.url}
    Olivia Owner, Omar Owner or Pat Property Manager: their homes, offering more, changing or withdrawing one
  Administrator screen  ${admin.url}
    Avery Administrator gives and takes away the reviewer and caseworker roles

${geocoder ? 'Street data is loaded: typed addresses are placed on the map.' : `Without street data a home offered on the owner screen cannot be placed from its address,
so it waits for the reviewer, and a household's places are given as coordinates.`}
Walkthrough: docs/walkthrough/README.md
`);
    for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => void shutDown().then(() => process.exit(0)));
  } catch (error) {
    await shutDown();
    throw error;
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
