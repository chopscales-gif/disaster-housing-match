import pg from 'pg';
import { grantAccess } from '../auth/admin.js';
import { DEFAULT_POLICY } from '../domain/policy.js';
import { landlordEntryAdapter } from '../intake/adapters/landlord-entry.js';
import { ingestRecord } from '../intake/pipeline.js';
import { createFmrArea } from '../intake/store.js';
import { assignHousehold } from '../placement/caseload.js';
import { matchAfterExpiry } from '../placement/match.js';
import { checkWatches, startWatch, WATCH_ACTOR } from '../placement/watch.js';
import { createDataSource, createDisaster, registerHousehold, withDisaster, type Box } from '../registry/repository.js';
import { setNames } from '../ui/photos.js';

/**
 * The made-up disaster the showcase (scripts/showcase/start.ts) and the hosted
 * demo (src/demo/server.ts) start from: owners have offered eleven homes and one
 * of them a second time under another spelling, a caseworker has registered
 * six households and works four of them, the match has been run, and since
 * then a home has come up for the family the caseworker is watching for.
 * Everything goes through the
 * same intake and registry every real record does.
 *
 * SYNTHETIC DATA ONLY. The addresses are made up; the map points are spread
 * over Salt Lake City so distances mean something. The rent limits are HUD's
 * FY 2027 Fair Market Rents for the Salt Lake City metro area, drawn as one
 * box over the area.
 */

export const CENTER = { lat: 40.76, lon: -111.89 };
const box = (half: number): Box => ({ minLat: CENTER.lat - half, maxLat: CENTER.lat + half, minLon: CENTER.lon - half, maxLon: CENTER.lon + half });
/** HUD FY 2027 Fair Market Rents, Salt Lake City, UT HUD Metro FMR Area: studio to four bedrooms, in dollars. */
const SALT_LAKE_FMR_DOLLARS = [1202, 1349, 1615, 2143, 2439];

/** The made-up people of the story. Their order is fixed: the homes below name their owners by position. */
export const DEMO_PEOPLE = [
  { subject: 'showcase-admin', name: 'Avery Administrator', email: 'admin@example.invalid', role: 'Gives and takes away the reviewer and caseworker roles' },
  { subject: 'showcase-reviewer', name: 'Riley Reviewer', email: 'reviewer@example.invalid', role: 'Decides what intake could not' },
  { subject: 'showcase-caseworker', name: 'Casey Caseworker', email: 'caseworker@example.invalid', role: 'Registers households, runs the match, holds homes, records leases' },
  { subject: 'showcase-owner-1', name: 'Olivia Owner', email: 'owner1@example.invalid', role: 'Owns three homes on offer' },
  { subject: 'showcase-owner-2', name: 'Omar Owner', email: 'owner2@example.invalid', role: 'Owns three homes on offer' },
  { subject: 'showcase-manager', name: 'Pat Property Manager', email: 'manager@example.invalid', role: 'Manages four homes on offer' },
  { subject: 'showcase-stranger', name: 'Sam Stranger', email: 'stranger@example.invalid', role: 'Has been given nothing: see what is refused' },
] as const;
const PEOPLE = DEMO_PEOPLE;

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


/** The families given to Casey Caseworker. The others wait under "Families nobody has taken on". */
const CASEY_FAMILIES = ['SYN-2026-000101', 'SYN-2026-000102', 'SYN-2026-000103', 'SYN-2026-000105'];
/** The family Casey watches for homes, and for which a home comes up after the watch begins. */
const WATCHED_FAMILY = 'SYN-2026-000103';

export interface SeedOptions {
  declarationNumber: string;
  name: string;
  /** The identity provider the people sign in through. Their staff roles are given under it. */
  issuer: string;
  now?: Date;
}

export interface Seeded {
  disasterId: string;
  /** The owner-entry source the owner screen stores records under. */
  ownerSourceId: string;
}

/** Makes the disaster and its story. Needs the database owner: it makes a disaster and grants roles. */
export async function seedDisaster(owner: pg.Pool, options: SeedOptions): Promise<Seeded> {
  const nowDate = options.now ?? new Date();
  const now = nowDate.getTime();
  const disasterId = await createDisaster(owner, {
    declarationNumber: options.declarationNumber, name: options.name,
    declaredArea: box(0.15), commutePerimeter: box(0.3), timeZone: 'America/Denver', declaredOn: nowDate.toISOString().slice(0, 10),
  });
  await createFmrArea(owner, {
    disasterId, name: 'Salt Lake City, UT HUD Metro FMR Area (FY 2027 rates, drawn as one box)', fiscalYear: 2027,
    area: box(0.3), ratesCents: SALT_LAKE_FMR_DOLLARS.map((d) => d * 100),
  });
  const ownerSourceId = await createDataSource(owner, { name: `Owner entry, ${options.declarationNumber}`, kind: 'landlord_entry', sourceClass: 'owner_entry', keepConvertedListing: true });
  const account = (person: number) => ({ issuer: options.issuer, subject: PEOPLE[person]!.subject });
  for (const [i, h] of HOMES.entries()) {
    const payload = {
      submissionId: h.id,
      address: { line1: h.line1, unit: h.unit ?? null, city: 'Salt Lake City', state: 'UT', postalCode: h.zip },
      location: { lat: h.at[0], lon: h.at[1] },
      bedrooms: h.bedrooms, monthlyRentDollars: h.rent, petsAllowed: h.pets ?? [], propertyUse: h.use,
      accessibilityAnswers: h.access ?? {}, utilitiesIncluded: h.utilities ?? null,
      contact: { displayName: PEOPLE[h.owner]!.name, email: PEOPLE[h.owner]!.email, phone: null, preferredChannel: 'email' },
      vacantNow: true, bathrooms: h.bedrooms > 2 ? 2 : 1, availableFrom: new Date(now - 86_400_000).toISOString().slice(0, 10),
      // The home's own stock photographs (public/assets/photos), kept with it as an owner's chosen photographs are.
      photos: setNames(h.id),
    };
    await withDisaster(owner, disasterId, 'demo setup', (s) =>
      ingestRecord(s, ownerSourceId, landlordEntryAdapter, payload, new Date(now - (HOMES.length - i) * 60_000), { enteredBy: account(h.owner) }));
  }
  // The same home again from a second owner, with the street direction left off: a question for the reviewer.
  await withDisaster(owner, disasterId, 'demo setup', (s) => ingestRecord(s, ownerSourceId, landlordEntryAdapter, {
    submissionId: 'OM-4', address: { line1: '1021 Specimen Ave', unit: null, city: 'Salt Lake City', state: 'UT', postalCode: '84105' },
    location: { lat: 40.7310, lon: -111.8591 }, bedrooms: 2, monthlyRentDollars: 1600, petsAllowed: [], propertyUse: 'vacation_rental', accessibilityAnswers: {},
    contact: { displayName: PEOPLE[4].name, email: PEOPLE[4].email, phone: null, preferredChannel: 'email' }, vacantNow: true,
    // The same rooms, photographed once.
    photos: setNames('PM-3'),
  }, new Date(now - 30_000), { enteredBy: account(4) }));

  await withDisaster(owner, disasterId, 'Casey Caseworker (demo setup)', async (s) => {
    for (const [i, h] of HOUSEHOLDS.entries()) {
      await registerHousehold(s, {
        caseId: h.caseId, householdSize: h.householdSize, priorityTier: h.priorityTier, pets: [...h.pets], requiredAccessibility: [...h.needs],
        anchors: h.anchors.map((a) => ({ kind: a.kind as 'damaged_dwelling', location: { lat: a.at[0]!, lon: a.at[1]! } })),
        registeredAt: new Date(now - (HOUSEHOLDS.length - i) * 600_000),
      });
    }
    await matchAfterExpiry(s, DEFAULT_POLICY, nowDate, {});
  });

  for (const [role, person] of [['administrator', 0], ['reviewer', 1], ['caseworker', 2]] as const) {
    await grantAccess(owner, { disasterId, issuer: options.issuer, subject: PEOPLE[person].subject, displayName: PEOPLE[person].name, role, by: 'demo setup' });
  }

  // Casey works four of the families; two wait for someone to take them on.
  const casey = (await owner.query<{ id: string }>('SELECT id FROM staff_accounts WHERE issuer = $1 AND subject = $2', [options.issuer, PEOPLE[2].subject])).rows[0]!.id;
  await withDisaster(owner, disasterId, 'Casey Caseworker (demo setup)', async (s) => {
    for (const caseId of CASEY_FAMILIES) await assignHousehold(s, caseId, casey);
    // Casey asked to be told of new homes for the family of six, and then an owner offered one.
    await startWatch(s, { caseId: WATCHED_FAMILY, km: 5, accountId: casey }, DEFAULT_POLICY, new Date(now - 5 * 60_000));
  });
  await withDisaster(owner, disasterId, 'demo setup', (s) => ingestRecord(s, ownerSourceId, landlordEntryAdapter, {
    submissionId: 'OO-4', address: { line1: '1180 E Prototype Ave', unit: null, city: 'Salt Lake City', state: 'UT', postalCode: '84105' },
    location: { lat: 40.7425, lon: -111.8735 }, bedrooms: 4, monthlyRentDollars: 2250, petsAllowed: [], propertyUse: 'second_home', accessibilityAnswers: {},
    utilitiesIncluded: ['water', 'sewer', 'trash'],
    contact: { displayName: PEOPLE[3].name, email: PEOPLE[3].email, phone: null, preferredChannel: 'email' }, vacantNow: true, bathrooms: 2,
    availableFrom: new Date(now - 86_400_000).toISOString().slice(0, 10),
    // Chosen from the owners' gallery, as an owner offering a home on the owner screen does.
    photos: setNames('gallery').slice(0, 4),
  }, new Date(now - 2 * 60_000), { enteredBy: account(3) }));
  await withDisaster(owner, disasterId, WATCH_ACTOR, (s) => checkWatches(s, DEFAULT_POLICY, nowDate));
  return { disasterId, ownerSourceId };
}
