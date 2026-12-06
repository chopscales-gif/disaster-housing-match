import { parseArgs } from 'node:util';
import pg from 'pg';
import { DEFAULT_POLICY } from '../../src/domain/policy.js';
import { landlordEntryAdapter } from '../../src/intake/adapters/landlord-entry.js';
import { resoAdapter } from '../../src/intake/adapters/reso.js';
import { createTigerGeocoder } from '../../src/intake/geocoding/tiger.js';
import { ingestRecord, type IntakeResult } from '../../src/intake/pipeline.js';
import { reconcileSource, type ReconcileResult } from '../../src/intake/reconcile.js';
import { syntheticResoRecord } from '../../src/intake/synthetic/reso-feed.js';
import { answerVacancyRequest, DEFAULT_VACANCY_REQUEST_POLICY, requestDueConfirmations } from '../../src/intake/vacancy.js';
import { confirmLease, declineHold, expireHolds, extendHold, placeHold } from '../../src/placement/placements.js';
import { DEFAULT_PLACEMENT_POLICY } from '../../src/placement/policy.js';
import { createDataSource, createDisaster, registerHousehold, runAndRecordMatch, withDisaster } from '../../src/registry/repository.js';
import { generateSynthetic } from '../../src/synthetic/generate.js';

/**
 * A made-up disaster run through every built part of the system, in the
 * development database. SYNTHETIC DATA ONLY: no real listing, landlord or
 * household appears. Three records use the street addresses of public
 * buildings so that address lookup runs on real streets.
 *
 *   1. npm run e2e:synthetic -- --stage setup --disaster SYN-E2E-0001
 *   2. npm run fmr:load -- --disaster SYN-E2E-0001 --release data/hud/fy2027-fmr.json --actor "<name>"
 *   3. npm run e2e:synthetic -- --stage run --disaster SYN-E2E-0001
 *   4. npm run review:serve -- --disaster SYN-E2E-0001 --actor "<name>"
 *
 * Needs DATABASE_URL (the owner); stage "run" also needs GEOCODER_DATABASE_URL.
 * Step 4 needs SERVICE_DATABASE_URL (a service login, see src/review/README.md). Nothing
 * here can be undone: units and history are never deleted. Use a declaration
 * number that is plainly not a real one.
 */
const { values } = parseArgs({ options: { stage: { type: 'string' }, disaster: { type: 'string' } } });
const databaseUrl = process.env['DATABASE_URL'];
const geocoderUrl = process.env['GEOCODER_DATABASE_URL'];
if ((values.stage !== 'setup' && values.stage !== 'run') || !values.disaster?.startsWith('SYN-') || !databaseUrl || (values.stage === 'run' && !geocoderUrl)) {
  console.error('Usage: npm run e2e:synthetic -- --stage <setup|run> --disaster <declaration number starting SYN->');
  console.error('DATABASE_URL must be set, and GEOCODER_DATABASE_URL for stage "run".');
  process.exit(1);
}
const declarationNumber = values.disaster;

/** Downtown Salt Lake City. The declared area reaches about 17 km each way, the commute perimeter about 33 km. */
const CENTER = { lat: 40.76, lon: -111.89 };
const NOW = new Date('2026-11-21T18:00:00Z');
const ACTOR = 'synthetic end-to-end run';
const hours = (n: number) => new Date(NOW.getTime() + n * 3_600_000);

const pool = new pg.Pool({ connectionString: databaseUrl });

async function setup(): Promise<void> {
  const data = generateSynthetic({ seed: 1, disasterId: 'unused', households: 0, units: 0, now: NOW, center: CENTER });
  const id = await createDisaster(pool, {
    declarationNumber,
    name: 'SYNTHETIC end-to-end trial (not a real disaster)',
    declaredArea: data.declaredArea,
    commutePerimeter: data.commutePerimeter,
    // Made up, like the rest: the area is drawn around Salt Lake City, and the declaration is a week before the run's clock.
    timeZone: 'America/Denver',
    declaredOn: '2026-11-14',
  });
  console.log(`Created synthetic disaster ${declarationNumber} (${id}). Now load the rent limits, then run stage "run".`);
}

function landlordRecord(n: number, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const uses = ['vacation_rental', 'corporate_housing', 'second_home', 'general_rental', 'vacation_rental', 'unknown'] as const;
  const bedrooms = [1, 2, 2, 3, 3, 4][n % 6]!;
  return {
    submissionId: `SYN-LL-${n}`,
    address: { line1: `${100 + n} Synthetic Way`, unit: n % 3 === 0 ? `${n}` : null, city: 'Salt Lake City', state: 'UT', postalCode: '84111' },
    // Spread over the declared area on a fixed pattern.
    location: { lat: Number((CENTER.lat - 0.1 + (n % 5) * 0.05).toFixed(6)), lon: Number((CENTER.lon - 0.1 + (n % 4) * 0.06).toFixed(6)) },
    bedrooms,
    monthlyRentDollars: 1200 + bedrooms * 450 + (n % 4) * 150,
    petsAllowed: n % 2 === 0 ? ['dog', 'cat'] : [],
    propertyUse: uses[n % uses.length],
    accessibilityAnswers: n % 4 === 0 ? { zero_step_entry: true, door_32in_clear: true, ground_floor_or_elevator: true } : {},
    contact: { displayName: `Synthetic Landlord ${n}`, email: `landlord${n}@example.invalid`, phone: null, preferredChannel: 'email' },
    vacantNow: true,
    bathrooms: 1 + (n % 2) * 0.5,
    furnished: 'furnished',
    // On or before the day of the run: a unit that cannot be moved into yet is not offered (domain/policy.ts moveInWithinDays).
    availableFrom: '2026-11-15',
    ...overrides,
  };
}

async function run(): Promise<void> {
  const disaster = await pool.query<{ id: string }>('SELECT id FROM disasters WHERE declaration_number = $1', [declarationNumber]);
  const disasterId = disaster.rows[0]?.id;
  if (!disasterId) throw new Error(`No disaster with declaration number ${declarationNumber}. Run stage "setup" first.`);
  const geocoder = createTigerGeocoder({ connectionString: geocoderUrl! });
  const log: { step: string; result: IntakeResult }[] = [];

  try {
    const landlordSource = await createDataSource(pool, { name: `Synthetic landlord entry (${declarationNumber})`, kind: 'landlord_entry', sourceClass: 'owner_entry' });
    const feedSource = await createDataSource(pool, {
      name: `Synthetic listing feed (${declarationNumber})`, kind: 'synthetic', sourceClass: 'mls',
      licenceReference: 'Synthetic. No licence: made-up records.', rawRetentionDays: 30, keepConvertedListing: true,
    });

    // One record, one transaction, as intake is meant to be called.
    // Each made-up landlord has an account of their own, as if a sign-in in
    // front of intake had vouched for them. Nothing that signs an owner in is
    // built: the account is simply stated here.
    const accountOf = (payload: unknown, owner?: string) => ({
      issuer: 'https://owner-sign-in.synthetic.invalid',
      subject: owner ?? `owner-of-${(payload as { submissionId: string }).submissionId}`,
    });
    const landlord = async (step: string, payload: unknown, at: Date, owner?: string) => {
      const result = await withDisaster(pool, disasterId, ACTOR, (s) =>
        ingestRecord(s, landlordSource, landlordEntryAdapter, payload, at, { geocoder, places: geocoder, enteredBy: accountOf(payload, owner) }));
      log.push({ step, result });
      return result;
    };
    const feed = async (step: string, payload: unknown, at: Date) => {
      const result = await withDisaster(pool, disasterId, ACTOR, (s) => ingestRecord(s, feedSource, resoAdapter, payload, at, { geocoder, places: geocoder }));
      log.push({ step, result });
      return result;
    };

    // 1. Landlord submissions that arrive with a map location.
    for (let n = 1; n <= 18; n++) await landlord('landlord, located', landlordRecord(n), hours(-30 + n));

    // 2. Landlord submissions with an address only. Public buildings, so the lookup runs on real streets.
    const publicBuildings = [
      ['350 N State St', '84103'], // Utah State Capitol
      ['451 S State St', '84111'], // Salt Lake City and County Building
      ['210 E 400 S', '84111'], // Salt Lake City Public Library
    ] as const;
    for (const [i, [line1, postalCode]] of publicBuildings.entries()) {
      await landlord('landlord, address only', landlordRecord(30 + i, {
        address: { line1, unit: `SYN-${i + 1}`, city: 'Salt Lake City', state: 'UT', postalCode }, location: null, propertyUse: 'corporate_housing',
      }), hours(-10 + i));
    }

    // A submission that sends coordinates is checked against its own address. Two of the
    // public buildings again, so the comparison runs on real streets: one with coordinates
    // on the building, and one with coordinates about 5 km east of it.
    await landlord('landlord, located, coordinates at the address', landlordRecord(34, {
      address: { line1: '350 N State St', unit: 'SYN-5', city: 'Salt Lake City', state: 'UT', postalCode: '84103' },
      location: { lat: 40.7774, lon: -111.8882 }, propertyUse: 'corporate_housing',
    }), hours(-7));
    await landlord('landlord, located, coordinates 5 km from the address', landlordRecord(35, {
      address: { line1: '451 S State St', unit: 'SYN-6', city: 'Salt Lake City', state: 'UT', postalCode: '84111' },
      location: { lat: 40.7604, lon: -111.8277 }, propertyUse: 'corporate_housing',
    }), hours(-7));

    // 3. Records that should not get through.
    await landlord('landlord, misspelt street', landlordRecord(40, {
      address: { line1: '350 N Stat St', unit: null, city: 'Salt Lake City', state: 'UT', postalCode: '84103' }, location: null,
    }), hours(-6));
    await landlord('landlord, house number not on the street', landlordRecord(41, {
      address: { line1: '99999 S State St', unit: null, city: 'Salt Lake City', state: 'UT', postalCode: '84111' }, location: null,
    }), hours(-6));
    await landlord('landlord, unreadable (negative bedrooms, bad state)', landlordRecord(42, {
      bedrooms: -1, address: { line1: '142 Synthetic Way', unit: null, city: 'Salt Lake City', state: 'Utah', postalCode: '84111' },
    }), hours(-6));
    await landlord('landlord, outside every rent area (Nevada)', landlordRecord(43, { location: { lat: 39.5, lon: -116.0 } }), hours(-6));
    await landlord('landlord, same address as unit 5 but far from it', landlordRecord(44, {
      address: landlordRecord(5)['address'], location: { lat: CENTER.lat + 0.13, lon: CENTER.lon + 0.13 },
    }), hours(-6));

    // 4. A landlord changes a unit, and another takes theirs back.
    await landlord('landlord, re-sent with a new rent', landlordRecord(2, { monthlyRentDollars: 1999 }), hours(-5));
    await landlord('landlord, re-sent unchanged', landlordRecord(3), hours(-5));
    await landlord('landlord, withdrawal', { submissionId: 'SYN-LL-4', withdraw: true, reason: 'synthetic: let to someone else' }, hours(-5));
    // Someone signed in as another account tries to take a unit off offer that is not theirs. Nothing changes.
    await landlord('another account, withdrawal of a unit it did not enter', { submissionId: 'SYN-LL-5', withdraw: true, reason: 'synthetic: not theirs to withdraw' }, hours(-5), 'owner-of-SYN-LL-9');

    // 5. A listing feed.
    const feedRecord = (n: number, overrides: Record<string, unknown> = {}) => syntheticResoRecord(n, {
      Latitude: Number((CENTER.lat - 0.12 + n * 0.02).toFixed(6)), Longitude: Number((CENTER.lon + 0.11 - n * 0.02).toFixed(6)),
      StreetName: 'Madeup', City: 'Salt Lake City', StateOrProvince: 'UT', PostalCode: '84111', ...overrides,
    });
    for (let n = 1; n <= 10; n++) await feed('feed, new listing', feedRecord(n), hours(-20 + n));
    await feed('feed, price change', feedRecord(1, { ListPrice: 1777 }), hours(-4));
    await feed('feed, listing closed', feedRecord(2, { StandardStatus: 'Closed' }), hours(-4));
    await feed('feed, for-sale listing', feedRecord(11, { PropertyType: 'Residential' }), hours(-4));
    await feed('feed, no coordinates', feedRecord(12, { Latitude: null, Longitude: null }), hours(-4));
    // The feed lists a unit a landlord already entered (same address, same place).
    // The first record agrees on what the unit is and is joined to it. The second,
    // under another identifier, gives a different bedroom count and is not.
    const twin = landlordRecord(6) as { address: { line1: string; unit: string | null }; location: { lat: number; lon: number }; bedrooms: number };
    const twinAddress = {
      StreetNumber: '106', StreetName: 'Synthetic', StreetSuffix: 'Way', UnitNumber: twin.address.unit, Latitude: twin.location.lat, Longitude: twin.location.lon,
    };
    await feed('feed, unit a landlord already entered', feedRecord(13, { ...twinAddress, BedroomsTotal: twin.bedrooms }), hours(-4));
    await feed('feed, same address as a landlord\'s unit but another bedroom count', feedRecord(14, { ...twinAddress, BedroomsTotal: twin.bedrooms + 1 }), hours(-4));

    // 5b. The feed's full set of listings, compared with what is held from it.
    // The first run broke off part way and counts for nothing. The second is
    // complete and no longer carries listing 3, which is the feed saying it is gone.
    const stillListed = [1, 4, 5, 6, 7, 8, 9, 10, 13, 14].map((n) => feedRecord(n)['ListingKey'] as string);
    const runs: { step: string; result: ReconcileResult }[] = [];
    const reconcile = async (step: string, complete: boolean, identifiers: string[], startedAt: Date) => {
      const result = await withDisaster(pool, disasterId, ACTOR, (s) =>
        reconcileSource(s, { sourceId: feedSource, startedAt, finishedAt: new Date(startedAt.getTime() + 60_000), complete, identifiers }));
      runs.push({ step, result });
    };
    await reconcile('feed, full run that broke off', false, stillListed.slice(0, 4), hours(-3));
    await reconcile('feed, complete full run without listing 3', true, stillListed, hours(-2));

    // 6. Households: case ID and needs only.
    const synthetic = generateSynthetic({ seed: 7, disasterId, households: 15, units: 0, now: NOW, center: CENTER });
    await withDisaster(pool, disasterId, ACTOR, async (s) => {
      for (const h of synthetic.households) {
        await registerHousehold(s, {
          caseId: h.caseId, householdSize: h.householdSize, requiredAccessibility: [...h.requiredAccessibility], pets: [...h.pets],
          anchors: h.anchors.map((a) => ({ kind: a.kind, location: a.location })), priorityTier: h.priorityTier, registeredAt: h.registeredAt,
        });
      }
    });

    // 7. Match, then ask landlords whether their units are still vacant, two days on.
    const match = await withDisaster(pool, disasterId, ACTOR, (s) => runAndRecordMatch(s, DEFAULT_POLICY, NOW));
    const asked = await withDisaster(pool, disasterId, ACTOR, (s) => requestDueConfirmations(s, DEFAULT_VACANCY_REQUEST_POLICY, hours(49)));
    // The requests come back in queue order: units a source said are gone first. The landlord of
    // the unit the full run paused does not answer, so it stays paused. Every other paused unit's
    // landlord answers "still vacant", which puts it back on offer. Of the ordinary requests, the
    // first five are answered, the first of them "no longer vacant".
    const leftPaused = runs.at(-1)!.result.records[0]?.unitId;
    const saidGone = asked.filter((request) => request.askedBecause === 'said_gone' && request.unitId !== leftPaused);
    const ordinary = asked.filter((request) => request.askedBecause !== 'said_gone').slice(0, 5);
    const answered = [...saidGone, ...ordinary];
    for (const request of answered) {
      const stillVacant = request !== ordinary[0];
      await withDisaster(pool, disasterId, ACTOR, (s) => answerVacancyRequest(s, { requestId: request.id, stillVacant, answeredAt: hours(50) }));
    }
    const rematch = await withDisaster(pool, disasterId, ACTOR, (s) => runAndRecordMatch(s, DEFAULT_POLICY, hours(51)));

    // 8. Staff take up the first four proposals an hour later. One lease is signed, one household
    // says no, one hold is extended and one is left alone until it runs out.
    const taken = rematch.run.outcomes.filter((o) => o.outcome === 'proposed').slice(0, 4);
    const holds = [];
    for (const proposal of taken) {
      holds.push(await withDisaster(pool, disasterId, ACTOR, (s) => placeHold(s, { caseId: proposal.caseId, unitId: proposal.unitId! }, DEFAULT_PLACEMENT_POLICY, hours(52))));
    }
    const [toLease, toDecline, toExtend, toExpire] = holds;
    if (toLease) await withDisaster(pool, disasterId, ACTOR, (s) => confirmLease(s, toLease.id, 'synthetic: lease signed', hours(54)));
    if (toDecline) await withDisaster(pool, disasterId, ACTOR, (s) => declineHold(s, toDecline.id, 'household', 'synthetic: too far from work', hours(55)));
    if (toExtend) await withDisaster(pool, disasterId, ACTOR, (s) => extendHold(s, toExtend.id, 'synthetic: landlord asked for more time', hours(55)));
    const third = await withDisaster(pool, disasterId, ACTOR, (s) => runAndRecordMatch(s, DEFAULT_POLICY, hours(56)));
    const expired = await withDisaster(pool, disasterId, ACTOR, (s) => expireHolds(s, hours(125)));

    console.log('SYNTHETIC DATA. Intake, one line per record:');
    for (const { step, result } of log) console.log(`  [${result.outcome}] ${step}: ${result.detail}`);
    const count = (outcomes: readonly { outcome: string }[]) => {
      const counts: Record<string, number> = {};
      for (const o of outcomes) counts[o.outcome] = (counts[o.outcome] ?? 0) + 1;
      return JSON.stringify(counts);
    };
    console.log('\nThe feed\'s full runs:');
    for (const { step, result } of runs) {
      console.log(`  [${result.result}] ${step}: ${result.detail}`);
      for (const r of result.records) console.log(`      [${r.outcome}] ${r.detail}`);
    }
    console.log(`\nIntake outcomes: ${count(log.map((l) => l.result))}`);
    console.log(`Households registered: ${synthetic.households.length}`);
    console.log(`First match (${match.run.unitsConsidered} units considered): ${count(match.run.outcomes)}`);
    const because = (reason: string) => asked.filter((request) => request.askedBecause === reason).length;
    const sightings = (n: number) => asked.filter((request) => request.independentSightings === n).length;
    console.log(`Vacancy requests made two days on: ${asked.length} (a source said the unit is gone: ${because('said_gone')}; never confirmed: ${because('never_confirmed')}; confirmation ageing: ${because('confirmation_ageing')})`);
    console.log(`  by independent sightings of the unit: two ${sightings(2)}, one ${sightings(1)}, none ${sightings(0)}`);
    console.log(`  answered: ${answered.length} (one "no longer vacant")`);
    console.log(`Second match, 51 hours on (${rematch.run.unitsConsidered} units considered): ${count(rematch.run.outcomes)}`);
    console.log(`Holds placed 52 hours on, from the second match: ${holds.length}`);
    if (toLease) console.log(`  household ${toLease.caseId}: lease signed`);
    if (toDecline) {
      const next = third.run.outcomes.find((o) => o.caseId === toDecline.caseId);
      console.log(`  household ${toDecline.caseId}: declined the unit, which went back on offer; the third match ${next?.unitId ? `proposed a different unit: ${next.unitId !== toDecline.unitId}` : `proposed none (${next?.outcome})`}`);
    }
    if (toExtend) console.log(`  household ${toExtend.caseId}: hold extended once`);
    if (toExpire) console.log(`  household ${toExpire.caseId}: nobody acted`);
    console.log(`Third match, 56 hours on (${third.run.unitsConsidered} units considered, ${third.run.outcomes.length} households waiting): ${count(third.run.outcomes)}`);
    console.log(`Holds that had run out 125 hours on: ${expired.length}${expired.some((p) => p.id === toExpire?.id) ? ' (the one nobody acted on)' : ''}`);
    const placements = await pool.query<{ state: string; n: number }>('SELECT state, count(*)::int AS n FROM placements WHERE disaster_id = $1 GROUP BY state ORDER BY state', [disasterId]);
    console.log(`Placements at the end: ${placements.rows.map((r) => `${r.n} ${r.state}`).join(', ')}`);
    const statuses = await pool.query<{ status: string; n: number }>('SELECT status, count(*)::int AS n FROM units WHERE disaster_id = $1 GROUP BY status ORDER BY status', [disasterId]);
    console.log(`Units at the end: ${statuses.rows.map((r) => `${r.n} ${r.status}`).join(', ')}`);
  } finally {
    await geocoder.close();
  }
}

try {
  await (values.stage === 'setup' ? setup() : run());
} finally {
  await pool.end();
}
