import { randomBytes } from 'node:crypto';
import path from 'node:path';
import pg from 'pg';
import { grantAccess } from '../../src/auth/admin.js';
import { connectIdentityProvider } from '../../src/auth/identity-provider.js';
import { startLocalIdentityProvider } from '../../src/auth/local-identity-provider.js';
import { startAdminScreen } from '../../src/admin/screen/server.js';
import { assertRestrictedConnection } from '../../src/db/restricted.js';
import { migrate } from '../../src/db/migrate.js';
import { DEFAULT_POLICY } from '../../src/domain/policy.js';
import { landlordEntryAdapter } from '../../src/intake/adapters/landlord-entry.js';
import { ingestRecord } from '../../src/intake/pipeline.js';
import { createFmrArea } from '../../src/intake/store.js';
import { createTigerGeocoder } from '../../src/intake/geocoding/tiger.js';
import { startOwnerScreen } from '../../src/owner/screen/server.js';
import { matchAfterExpiry } from '../../src/placement/match.js';
import { createDataSource, createDisaster, registerHousehold, withDisaster, type Box } from '../../src/registry/repository.js';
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
const CENTER = { lat: 40.76, lon: -111.89 };
const box = (half: number): Box => ({ minLat: CENTER.lat - half, maxLat: CENTER.lat + half, minLon: CENTER.lon - half, maxLon: CENTER.lon + half });
/** HUD FY 2027 Fair Market Rents, Salt Lake City, UT HUD Metro FMR Area: studio to four bedrooms, in dollars. */
const SALT_LAKE_FMR_DOLLARS = [1202, 1349, 1615, 2143, 2439];

const PEOPLE = [
  { subject: 'showcase-admin', name: 'Avery Administrator', email: 'admin@example.invalid' },
  { subject: 'showcase-reviewer', name: 'Riley Reviewer', email: 'reviewer@example.invalid' },
  { subject: 'showcase-caseworker', name: 'Casey Caseworker', email: 'caseworker@example.invalid' },
  { subject: 'showcase-owner-1', name: 'Olivia Owner', email: 'owner1@example.invalid' },
  { subject: 'showcase-owner-2', name: 'Omar Owner', email: 'owner2@example.invalid' },
  { subject: 'showcase-manager', name: 'Pat Property Manager', email: 'manager@example.invalid' },
  { subject: 'showcase-stranger', name: 'Sam Stranger (no access)', email: 'stranger@example.invalid' },
] as const;

interface Home {
  owner: 3 | 4 | 5;
  id: string;
  line1: string;
  unit?: string;
  zip: string;
  at: [number, number];
  bedrooms: number;
  rent: number;
  use: 'vacation_rental' | 'corporate_housing' | 'second_home' | 'general_rental';
  pets?: ('dog' | 'cat')[];
  access?: Record<string, boolean>;
  utilities?: ('electricity' | 'gas' | 'water' | 'sewer' | 'trash')[];
}

/** Made-up addresses at real points in Salt Lake City. */
const HOMES: Home[] = [
  { owner: 3, id: 'OO-1', line1: '1720 S Sample St', unit: 'Unit 12', zip: '84105', at: [40.7330, -111.8712], bedrooms: 2, rent: 1650, use: 'vacation_rental', pets: ['dog', 'cat'],
    access: { zero_step_entry: true, roll_in_shower: true, door_32in_clear: true, grab_bars: true, ground_floor_or_elevator: true }, utilities: ['water', 'sewer', 'trash'] },
  { owner: 3, id: 'OO-2', line1: '1245 E Example Ave', zip: '84105', at: [40.7228, -111.8552], bedrooms: 3, rent: 1950, use: 'vacation_rental', pets: ['dog'] },
  { owner: 3, id: 'OO-3', line1: '875 E Synthetic Cir', zip: '84106', at: [40.7124, -111.8667], bedrooms: 4, rent: 2350, use: 'second_home' },
  { owner: 4, id: 'OM-1', line1: '340 E Placeholder Ave', unit: 'Apt 4', zip: '84111', at: [40.7502, -111.8805], bedrooms: 1, rent: 1250, use: 'corporate_housing' },
  { owner: 4, id: 'OM-2', line1: '1068 E Demo Ave', zip: '84106', at: [40.7095, -111.8590], bedrooms: 3, rent: 1900, use: 'vacation_rental', pets: ['cat'] },
  { owner: 4, id: 'OM-3', line1: '1600 E Ficticia Ave', zip: '84108', at: [40.7552, -111.8420], bedrooms: 2, rent: 3400, use: 'vacation_rental' },
  { owner: 5, id: 'PM-1', line1: '2150 S Model St', zip: '84106', at: [40.7232, -111.8540], bedrooms: 2, rent: 1700, use: 'corporate_housing', access: { zero_step_entry: true, ramp: true } },
  { owner: 5, id: 'PM-2', line1: '1356 W Trial Ave', zip: '84116', at: [40.7782, -111.9305], bedrooms: 3, rent: 1800, use: 'vacation_rental', pets: ['dog', 'cat'] },
  { owner: 5, id: 'PM-3', line1: '1021 E Specimen Ave', zip: '84105', at: [40.7310, -111.8590], bedrooms: 2, rent: 1600, use: 'vacation_rental' },
  { owner: 5, id: 'PM-4', line1: '455 N Mockup St', zip: '84103', at: [40.7790, -111.8880], bedrooms: 0, rent: 1150, use: 'corporate_housing' },
];

/** A survivor household, as a caseworker would register it after the interview. Coordinates only: no address is kept. */
const HOUSEHOLDS = [
  { caseId: 'SYN-2026-000101', householdSize: 4, priorityTier: 2, pets: ['dog'] as const, needs: [] as const,
    anchors: [{ kind: 'damaged_dwelling', at: [40.7350, -111.8600] }, { kind: 'school', at: [40.7330, -111.8560] }] },
  { caseId: 'SYN-2026-000102', householdSize: 1, priorityTier: 2, pets: [] as const, needs: ['zero_step_entry', 'roll_in_shower'] as const,
    anchors: [{ kind: 'damaged_dwelling', at: [40.7280, -111.8650] }, { kind: 'medical', at: [40.7700, -111.8380] }] },
  { caseId: 'SYN-2026-000103', householdSize: 6, priorityTier: 2, pets: [] as const, needs: [] as const,
    anchors: [{ kind: 'damaged_dwelling', at: [40.7250, -111.8650] }, { kind: 'work', at: [40.7608, -111.8910] }] },
  { caseId: 'SYN-2026-000104', householdSize: 2, priorityTier: 1, pets: [] as const, needs: [] as const,
    anchors: [{ kind: 'damaged_dwelling', at: [40.7480, -111.8740] }] },
  { caseId: 'SYN-2026-000105', householdSize: 3, priorityTier: 3, pets: ['cat'] as const, needs: [] as const,
    anchors: [{ kind: 'damaged_dwelling', at: [40.7380, -111.8540] }] },
  { caseId: 'SYN-2026-000106', householdSize: 5, priorityTier: 2, pets: [] as const, needs: [] as const,
    anchors: [{ kind: 'damaged_dwelling', at: [40.7790, -111.9200] }] },
];

const ownerUrl = (database: string) => {
  const url = new URL(OWNER_URL);
  url.pathname = `/${database}`;
  return url.toString();
};
const asLogin = (name: string, password: string) => {
  const url = new URL(ownerUrl(DB));
  url.username = name;
  url.password = password;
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

/** A login that is a member of one service group and nothing more, as npm run db:service-login makes. */
async function serviceLogin(owner: pg.Pool, name: string, group: 'dlth_service' | 'dlth_admin_service'): Promise<string> {
  const password = randomBytes(18).toString('base64url');
  const exists = (await owner.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [name])).rowCount;
  await owner.query(`${exists ? 'ALTER' : 'CREATE'} ROLE ${name} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '${password}'`);
  await owner.query(`GRANT ${group} TO ${name}`);
  return password;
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
    const servicePassword = await serviceLogin(owner, 'dlth_showcase_service', 'dlth_service');
    const adminPassword = await serviceLogin(owner, 'dlth_showcase_admin', 'dlth_admin_service');

    const disasterId = await createDisaster(owner, {
      declarationNumber: 'SYN-SHOWCASE',
      name: 'Showcase: a made-up flood in Salt Lake City (synthetic, not a real disaster)',
      declaredArea: box(0.15), commutePerimeter: box(0.3), timeZone: 'America/Denver', declaredOn: new Date().toISOString().slice(0, 10),
    });
    await createFmrArea(owner, {
      disasterId, name: 'Salt Lake City, UT HUD Metro FMR Area (FY 2027 rates, drawn as one box for the showcase)', fiscalYear: 2027,
      area: box(0.3), ratesCents: SALT_LAKE_FMR_DOLLARS.map((d) => d * 100),
    });
    const ownerSource = await createDataSource(owner, { name: 'Owner entry, SYN-SHOWCASE', kind: 'landlord_entry', sourceClass: 'owner_entry', keepConvertedListing: true });

    const idp = await startLocalIdentityProvider({ port: PORTS.provider, clientId: CLIENT_ID, people: [...PEOPLE] });
    closers.push(() => idp.close());
    const account = (person: number) => ({ issuer: idp.issuer, subject: PEOPLE[person]!.subject });

    console.log('Owners offer their homes...');
    const now = Date.now();
    for (const [i, h] of HOMES.entries()) {
      const payload = {
        submissionId: h.id,
        address: { line1: h.line1, unit: h.unit ?? null, city: 'Salt Lake City', state: 'UT', postalCode: h.zip },
        location: { lat: h.at[0], lon: h.at[1] },
        bedrooms: h.bedrooms, monthlyRentDollars: h.rent, petsAllowed: h.pets ?? [], propertyUse: h.use,
        accessibilityAnswers: h.access ?? {}, utilitiesIncluded: h.utilities ?? null,
        contact: { displayName: PEOPLE[h.owner]!.name, email: PEOPLE[h.owner]!.email, phone: null, preferredChannel: 'email' },
        vacantNow: true, bathrooms: h.bedrooms > 2 ? 2 : 1, availableFrom: new Date(now - 86_400_000).toISOString().slice(0, 10),
      };
      await withDisaster(owner, disasterId, 'showcase setup', (s) =>
        ingestRecord(s, ownerSource, landlordEntryAdapter, payload, new Date(now - (HOMES.length - i) * 60_000), { enteredBy: account(h.owner) }));
    }
    // The same home again from a second owner, with the street direction left off: a question for the reviewer.
    await withDisaster(owner, disasterId, 'showcase setup', (s) => ingestRecord(s, ownerSource, landlordEntryAdapter, {
      submissionId: 'OM-4', address: { line1: '1021 Specimen Ave', unit: null, city: 'Salt Lake City', state: 'UT', postalCode: '84105' },
      location: { lat: 40.7310, lon: -111.8591 }, bedrooms: 2, monthlyRentDollars: 1600, petsAllowed: [], propertyUse: 'vacation_rental', accessibilityAnswers: {},
      contact: { displayName: PEOPLE[4].name, email: PEOPLE[4].email, phone: null, preferredChannel: 'email' }, vacantNow: true,
    }, new Date(now - 30_000), { enteredBy: account(4) }));

    console.log('Caseworkers register households and run the match...');
    await withDisaster(owner, disasterId, 'Casey Caseworker (showcase setup)', async (s) => {
      for (const [i, h] of HOUSEHOLDS.entries()) {
        await registerHousehold(s, {
          caseId: h.caseId, householdSize: h.householdSize, priorityTier: h.priorityTier, pets: [...h.pets], requiredAccessibility: [...h.needs],
          anchors: h.anchors.map((a) => ({ kind: a.kind as 'damaged_dwelling', location: { lat: a.at[0]!, lon: a.at[1]! } })),
          registeredAt: new Date(now - (HOUSEHOLDS.length - i) * 600_000),
        });
      }
      await matchAfterExpiry(s, DEFAULT_POLICY, new Date(), {});
    });

    for (const [role, person] of [['administrator', 0], ['reviewer', 1], ['caseworker', 2]] as const) {
      await grantAccess(owner, { disasterId, issuer: idp.issuer, subject: PEOPLE[person].subject, displayName: PEOPLE[person].name, role, by: 'showcase setup' });
    }

    const geocoderUrl = process.env['GEOCODER_DATABASE_URL'];
    const geocoder = geocoderUrl ? createTigerGeocoder({ connectionString: geocoderUrl }) : undefined;
    if (geocoder) closers.push(() => geocoder.close());
    const street = geocoder ? { geocoder, places: geocoder } : {};
    const service = new pg.Pool({ connectionString: asLogin('dlth_showcase_service', servicePassword) });
    const adminService = new pg.Pool({ connectionString: asLogin('dlth_showcase_admin', adminPassword) });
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
