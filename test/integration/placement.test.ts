import path from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate } from '../../src/db/migrate.js';
import { NO_DETAILS } from '../../src/domain/details.js';
import { DEFAULT_POLICY } from '../../src/domain/policy.js';
import { runMatch } from '../../src/matching/engine.js';
import { caseIdForRef, getBoard, getHouseholdView, getPlacementView } from '../../src/placement/board.js';
import { matchAfterExpiry } from '../../src/placement/match.js';
import {
  allowPairAgain,
  closeHousehold,
  confirmLease,
  declineHold,
  endLease,
  expireHolds,
  extendHold,
  getPlacement,
  listPlacementEvents,
  listPlacements,
  placeHold,
  PlacementRefused,
  releaseHold,
  reopenHousehold,
  type Placement,
} from '../../src/placement/placements.js';
import { DEFAULT_PLACEMENT_POLICY } from '../../src/placement/policy.js';
import {
  changeUnitStatus,
  createDataSource,
  createDisaster,
  recordSaidGone,
  recordVacancyConfirmation,
  registerHousehold,
  registerUnit,
  runAndRecordMatch,
  withDisaster,
  type DisasterSession,
} from '../../src/registry/repository.js';
import { CALENDAR, dropTestDatabase } from '../support/database.js';

/**
 * Runs against the local Docker database (npm run db:up). Each run works in a
 * fresh throwaway database so it never touches other data. Every household and
 * unit is made up.
 */
const ADMIN_URL = process.env['DATABASE_URL'] ?? 'postgres://dlth:dlth_local_only@localhost:54417/dlth';
const NOW = new Date('2026-11-21T12:00:00Z');
const hours = (n: number) => new Date(NOW.getTime() + n * 3_600_000);
const dbName = `dlth_test_placement_${Date.now()}`;
const BOX = { minLat: 34, maxLat: 36, minLon: -91, maxLon: -89 };

let admin: pg.Pool;
let pool: pg.Pool;
let sourceId: string;
let scenes = 0;

beforeAll(async () => {
  admin = new pg.Pool({ connectionString: ADMIN_URL });
  await admin.query(`CREATE DATABASE ${dbName}`);
  const url = new URL(ADMIN_URL);
  url.pathname = `/${dbName}`;
  pool = new pg.Pool({ connectionString: url.toString() });
  await migrate(pool, path.resolve(import.meta.dirname, '../../db/migrations'));
  sourceId = await createDataSource(pool, { name: 'synthetic-placement', kind: 'synthetic', sourceClass: 'rental_data_api' });
});

afterAll(async () => {
  await pool?.end();
  await dropTestDatabase(admin, dbName);
  await admin?.end();
});

interface Scene {
  disaster: string;
  /** Unit IDs, nearest to the households first. */
  units: string[];
  /** Case IDs, the first registered first. */
  cases: string[];
  as: <T>(work: (s: DisasterSession) => Promise<T>) => Promise<T>;
  match: (at?: Date) => Promise<{ runId: string; proposed: Map<string, string | null> }>;
  unitStatus: (unitId: string) => Promise<string>;
}

/** A disaster of its own with `units` two-bedroom units, each confirmed vacant six hours ago, and `households` households of three. */
async function scene(units: number, households: number): Promise<Scene> {
  scenes += 1;
  const disaster = await createDisaster(pool, { declarationNumber: `DR-PLACE-${scenes}`, name: `Synthetic placement ${scenes}`, declaredArea: BOX, commutePerimeter: BOX, ...CALENDAR });
  const as = <T>(work: (s: DisasterSession) => Promise<T>) => withDisaster(pool, disaster, 'caseworker-1', work);
  const unitIds: string[] = [];
  const cases: string[] = [];
  await as(async (s) => {
    for (let i = 0; i < units; i += 1) {
      const { id } = await registerUnit(s, {
        sourceId, sourceRef: `unit-${i}`, addressText: `${i + 1} Synthetic Street`, location: { lat: 35 + (i + 1) * 0.05, lon: -90 },
        bedrooms: 2, monthlyRentCents: 150_000, fmrCents: 150_000, petsAllowed: [], accessibility: {}, programFit: 'direct_lease', rentApprovalGranted: 'none',
      });
      await recordVacancyConfirmation(s, { unitId: id, stillVacant: true, channel: 'portal', confirmedAt: hours(-6) });
      unitIds.push(id);
    }
    for (let i = 0; i < households; i += 1) {
      const caseId = `case-${scenes}-${i}`;
      await registerHousehold(s, {
        caseId, householdSize: 3, requiredAccessibility: [], pets: [], anchors: [{ kind: 'work', location: { lat: 35, lon: -90 } }],
        priorityTier: 1, registeredAt: new Date(Date.UTC(2026, 10, 1 + i)),
      });
      cases.push(caseId);
    }
  });
  return {
    disaster, units: unitIds, cases, as,
    match: async (at = NOW) => {
      const { runId, run } = await as((s) => runAndRecordMatch(s, DEFAULT_POLICY, at));
      return { runId, proposed: new Map(run.outcomes.map((o) => [o.caseId, o.unitId])) };
    },
    unitStatus: async (unitId) => (await pool.query<{ status: string }>('SELECT status FROM units WHERE id = $1', [unitId])).rows[0]!.status,
  };
}

/** One unit held for one household. */
async function held(units = 1, households = 1): Promise<Scene & { placement: Placement; runId: string }> {
  const sc = await scene(units, households);
  const { runId } = await sc.match();
  const placement = await sc.as((s) => placeHold(s, { caseId: sc.cases[0]!, unitId: sc.units[0]! }, DEFAULT_PLACEMENT_POLICY, NOW));
  return { ...sc, placement, runId };
}

describe('placing a hold', () => {
  it('holds the proposed unit for the household until the stated time, and records it', async () => {
    const sc = await scene(2, 1);
    const { runId, proposed } = await sc.match();
    expect(proposed.get(sc.cases[0]!)).toBe(sc.units[0]);

    const p = await sc.as((s) => placeHold(s, { caseId: sc.cases[0]!, unitId: sc.units[0]! }, DEFAULT_PLACEMENT_POLICY, hours(1)));
    expect(p).toMatchObject({
      caseId: sc.cases[0], unitId: sc.units[0], runId, state: 'held', heldAt: hours(1), expiresAt: hours(73),
      extensions: 0, leasedAt: null, closedAt: null, declinedBy: null, policy: DEFAULT_PLACEMENT_POLICY, createdBy: 'caseworker-1',
    });
    expect(await sc.unitStatus(sc.units[0]!)).toBe('held');
    expect(await sc.unitStatus(sc.units[1]!)).toBe('available');

    expect(await sc.as((s) => listPlacementEvents(s, p.id))).toEqual([
      { fromState: null, toState: 'held', reason: `held from match run ${runId}`, actor: 'caseworker-1', at: hours(1), expiresAt: hours(73) },
    ]);
    const audit = await pool.query("SELECT actor, action, detail FROM audit_log WHERE entity = 'placement' AND entity_id = $1", [p.id]);
    expect(audit.rows).toHaveLength(1);
    expect(audit.rows[0]).toMatchObject({ actor: 'caseworker-1', action: 'placement.held', detail: { caseId: sc.cases[0], unitId: sc.units[0], policyVersion: DEFAULT_PLACEMENT_POLICY.version } });
    const status = await pool.query('SELECT from_status, to_status, reason FROM unit_status_events WHERE unit_id = $1 ORDER BY id DESC LIMIT 1', [sc.units[0]]);
    expect(status.rows[0]).toMatchObject({ from_status: 'available', to_status: 'held' });
    expect(status.rows[0].reason).toContain(p.id);
  });

  it('leaves a household with a hold out of the next match run, and does not propose its unit to anyone', async () => {
    const sc = await scene(1, 2);
    const first = await sc.match();
    expect([...first.proposed]).toEqual([[sc.cases[0], sc.units[0]], [sc.cases[1], null]]);
    await sc.as((s) => placeHold(s, { caseId: sc.cases[0]!, unitId: sc.units[0]! }, DEFAULT_PLACEMENT_POLICY, NOW));

    const second = await sc.match();
    expect([...second.proposed]).toEqual([[sc.cases[1], null]]);
    const stored = await pool.query('SELECT inputs FROM match_runs WHERE id = $1', [second.runId]);
    expect(stored.rows[0].inputs.leftOut).toEqual([{ caseId: sc.cases[0], why: 'held' }]);
    expect(stored.rows[0].inputs.households.map((h: { caseId: string }) => h.caseId)).toEqual([sc.cases[1]]);
    const audit = await pool.query("SELECT detail FROM audit_log WHERE action = 'match.run' AND entity_id = $1", [second.runId]);
    expect(audit.rows[0].detail).toMatchObject({ households: 1, householdsLeftOut: 1 });
  });

  it('takes up a proposal the newest run still makes, though a run was made since the person looked', async () => {
    const sc = await scene(1, 1);
    await sc.match();
    const newest = await sc.match(hours(1));
    const p = await sc.as((s) => placeHold(s, { caseId: sc.cases[0]!, unitId: sc.units[0]! }, DEFAULT_PLACEMENT_POLICY, hours(2)));
    expect(p).toMatchObject({ state: 'held', runId: newest.runId });
  });

  it('refuses when the newest run proposes a different unit, or none', async () => {
    const sc = await scene(2, 2);
    const old = await sc.match();
    expect([...old.proposed]).toEqual([[sc.cases[0], sc.units[0]], [sc.cases[1], sc.units[1]]]);
    await sc.as((s) => changeUnitStatus(s, sc.units[0]!, 'withdrawn', 'landlord rented it elsewhere'));
    const newest = await sc.match(hours(1));
    expect([...newest.proposed]).toEqual([[sc.cases[0], sc.units[1]], [sc.cases[1], null]]);

    // What each person still has on their page is the old run's proposal.
    await expect(sc.as((s) => placeHold(s, { caseId: sc.cases[0]!, unitId: sc.units[0]! }, DEFAULT_PLACEMENT_POLICY, hours(2))))
      .rejects.toThrow(/proposes a different unit for household .*Nothing was held/);
    await expect(sc.as((s) => placeHold(s, { caseId: sc.cases[1]!, unitId: sc.units[1]! }, DEFAULT_PLACEMENT_POLICY, hours(2))))
      .rejects.toThrow(/proposes no unit for household/);
    expect(await sc.unitStatus(sc.units[1]!)).toBe('available');
    expect(await sc.as((s) => listPlacements(s))).toEqual([]);
  });

  it('refuses when no match has been run, and a household or a unit that is not there', async () => {
    const sc = await scene(1, 2);
    const hold = (request: { caseId: string; unitId: string }) => sc.as((s) => placeHold(s, request, DEFAULT_PLACEMENT_POLICY, NOW));
    await expect(hold({ caseId: sc.cases[0]!, unitId: sc.units[0]! })).rejects.toThrow(/No match has been run/);
    await sc.match();
    await expect(hold({ caseId: sc.cases[0]!, unitId: 'not-a-unit' })).rejects.toThrow(PlacementRefused);
    await expect(hold({ caseId: sc.cases[0]!, unitId: '00000000-0000-4000-8000-000000000000' })).rejects.toThrow(/proposes a different unit/);
    await expect(hold({ caseId: 'case-nobody', unitId: sc.units[0]! })).rejects.toThrow(/did not include household case-nobody/);
    await expect(hold({ caseId: sc.cases[1]!, unitId: sc.units[0]! })).rejects.toThrow(/proposes no unit/);
  });

  it('refuses a household and a unit from another disaster', async () => {
    const mine = await scene(1, 1);
    const theirs = await scene(1, 1);
    await theirs.match();
    await mine.match();
    await expect(mine.as((s) => placeHold(s, { caseId: theirs.cases[0]!, unitId: theirs.units[0]! }, DEFAULT_PLACEMENT_POLICY, NOW))).rejects.toThrow(/did not include household/);
    await expect(mine.as((s) => placeHold(s, { caseId: mine.cases[0]!, unitId: theirs.units[0]! }, DEFAULT_PLACEMENT_POLICY, NOW))).rejects.toThrow(/proposes a different unit/);
    expect(await theirs.unitStatus(theirs.units[0]!)).toBe('available');
  });

  it('checks the unit again, and refuses when its vacancy confirmation has gone stale since the run', async () => {
    const sc = await scene(1, 1);
    await sc.match();
    await expect(sc.as((s) => placeHold(s, { caseId: sc.cases[0]!, unitId: sc.units[0]! }, DEFAULT_PLACEMENT_POLICY, hours(80))))
      .rejects.toThrow(/no longer fits this household.*Run the match again/s);
    expect(await sc.unitStatus(sc.units[0]!)).toBe('available');
    expect(await sc.as((s) => listPlacements(s))).toEqual([]);
  });

  it('refuses when the unit has been withdrawn since the run', async () => {
    const sc = await scene(1, 1);
    await sc.match();
    await sc.as((s) => changeUnitStatus(s, sc.units[0]!, 'withdrawn', 'landlord rented it elsewhere'));
    await expect(sc.as((s) => placeHold(s, { caseId: sc.cases[0]!, unitId: sc.units[0]! }, DEFAULT_PLACEMENT_POLICY, NOW))).rejects.toThrow(/no longer fits/);
  });

  it('refuses a second hold for a household that has one, and a hold for a closed household', async () => {
    const sc = await held(2, 2);
    await expect(sc.as((s) => placeHold(s, { caseId: sc.cases[0]!, unitId: sc.units[0]! }, DEFAULT_PLACEMENT_POLICY, NOW))).rejects.toThrow(/already has a unit held/);

    await sc.as((s) => closeHousehold(s, sc.cases[1]!, 'moved in with family', NOW));
    await expect(sc.as((s) => placeHold(s, { caseId: sc.cases[1]!, unitId: sc.units[1]! }, DEFAULT_PLACEMENT_POLICY, NOW))).rejects.toThrow(/was closed on/);
    expect(await sc.unitStatus(sc.units[1]!)).toBe('available');
  });

  it('lets only one of two people hold the same proposal at once', async () => {
    const sc = await scene(1, 1);
    await sc.match();
    const attempt = () => sc.as((s) => placeHold(s, { caseId: sc.cases[0]!, unitId: sc.units[0]! }, DEFAULT_PLACEMENT_POLICY, NOW));
    const results = await Promise.allSettled([attempt(), attempt(), attempt()]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    for (const r of results) if (r.status === 'rejected') expect(r.reason).toBeInstanceOf(PlacementRefused);
    expect(await sc.as((s) => listPlacements(s, { open: true }))).toHaveLength(1);
  });

  it('refuses invalid settings', async () => {
    const sc = await scene(1, 1);
    await sc.match();
    const hold = (policy: typeof DEFAULT_PLACEMENT_POLICY) => sc.as((s) => placeHold(s, { caseId: sc.cases[0]!, unitId: sc.units[0]! }, policy, NOW));
    await expect(hold({ ...DEFAULT_PLACEMENT_POLICY, holdHours: 0 })).rejects.toThrow(/holdHours/);
    await expect(hold({ ...DEFAULT_PLACEMENT_POLICY, maxUnansweredHolds: 0 })).rejects.toThrow(/maxUnansweredHolds/);
  });
});

describe('extending a hold', () => {
  it('adds the stated time, as often as the settings allow and no more', async () => {
    const sc = await held();
    const once = await sc.as((s) => extendHold(s, sc.placement.id, 'landlord needs two more days for repairs', hours(10)));
    expect(once).toMatchObject({ state: 'held', expiresAt: hours(144), extensions: 1 });
    const twice = await sc.as((s) => extendHold(s, sc.placement.id, 'inspection moved', hours(20)));
    expect(twice).toMatchObject({ expiresAt: hours(216), extensions: 2 });
    await expect(sc.as((s) => extendHold(s, sc.placement.id, 'once more', hours(30)))).rejects.toThrow(/extended 2 times, the most allowed/);

    const events = await sc.as((s) => listPlacementEvents(s, sc.placement.id));
    expect(events.map((e) => [e.fromState, e.toState, e.reason, e.expiresAt])).toEqual([
      [null, 'held', `held from match run ${sc.runId}`, hours(72)],
      ['held', 'held', 'landlord needs two more days for repairs', hours(144)],
      ['held', 'held', 'inspection moved', hours(216)],
    ]);
    expect(await sc.unitStatus(sc.units[0]!)).toBe('held');
  });

  it('counts from the time of the extension when the hold has already run out', async () => {
    const sc = await held();
    const p = await sc.as((s) => extendHold(s, sc.placement.id, 'household reached after the deadline', hours(80)));
    expect(p.expiresAt).toEqual(hours(152));
  });

  it('needs a reason, and a hold', async () => {
    const sc = await held();
    await expect(sc.as((s) => extendHold(s, sc.placement.id, '   ', NOW))).rejects.toThrow(/reason is required/);
    await expect(sc.as((s) => extendHold(s, sc.placement.id, 'x'.repeat(2001), NOW))).rejects.toThrow(/too long/);
    await sc.as((s) => releaseHold(s, sc.placement.id, 'placed by mistake', hours(1)));
    await expect(sc.as((s) => extendHold(s, sc.placement.id, 'more time', hours(2)))).rejects.toThrow(/is released\. Only a hold can be extended/);
  });

  it('uses the settings the hold was placed under', async () => {
    const sc = await scene(1, 1);
    await sc.match();
    const p = await sc.as((s) => placeHold(s, { caseId: sc.cases[0]!, unitId: sc.units[0]! }, { version: 'short', holdHours: 24, extensionHours: 12, maxExtensions: 0, maxUnansweredHolds: 2 }, NOW));
    expect(p.expiresAt).toEqual(hours(24));
    await expect(sc.as((s) => extendHold(s, p.id, 'more time', hours(1)))).rejects.toThrow(/cannot be extended/);
  });
});

describe('ending a hold', () => {
  it('release puts the unit back on offer, and the next run may propose the same unit again', async () => {
    const sc = await held();
    const p = await sc.as((s) => releaseHold(s, sc.placement.id, 'placed for the wrong household', hours(2)));
    expect(p).toMatchObject({ state: 'released', closedAt: hours(2), declinedBy: null });
    expect(await sc.unitStatus(sc.units[0]!)).toBe('available');
    const next = await sc.match();
    expect(next.proposed.get(sc.cases[0]!)).toBe(sc.units[0]);
    const again = await sc.as((s) => placeHold(s, { caseId: sc.cases[0]!, unitId: sc.units[0]! }, DEFAULT_PLACEMENT_POLICY, hours(3)));
    expect(again.state).toBe('held');
    expect(await sc.as((s) => listPlacements(s, { caseId: sc.cases[0]! }))).toHaveLength(2);
  });

  it('decline puts the unit back on offer and the pair is not proposed again', async () => {
    const sc = await held(2, 2);
    const p = await sc.as((s) => declineHold(s, sc.placement.id, 'household', 'too far from the children\'s school', hours(2)));
    expect(p).toMatchObject({ state: 'declined', declinedBy: 'household', closedAt: hours(2) });
    expect(await sc.unitStatus(sc.units[0]!)).toBe('available');

    // The old proposal cannot be taken up again.
    await expect(sc.as((s) => placeHold(s, { caseId: sc.cases[0]!, unitId: sc.units[0]! }, DEFAULT_PLACEMENT_POLICY, hours(3)))).rejects.toThrow(/offer was declined/);

    // The household is matched again, to the other unit; the declined unit goes to the other household.
    const next = await sc.match();
    expect([...next.proposed]).toEqual([[sc.cases[0], sc.units[1]], [sc.cases[1], sc.units[0]]]);
    const stored = await pool.query('SELECT inputs FROM match_runs WHERE id = $1', [next.runId]);
    expect(stored.rows[0].inputs.declined).toEqual([{ caseId: sc.cases[0], unitId: sc.units[0], why: 'declined' }]);

    // The run can be reproduced from what was stored, declined pairs included.
    const full = await pool.query('SELECT policy, clock, inputs FROM match_runs WHERE id = $1', [next.runId]);
    const revive = (key: string, value: unknown) =>
      (key === 'registeredAt' || key === 'lastConfirmedAt') && typeof value === 'string' ? new Date(value) : value;
    const inputs = JSON.parse(JSON.stringify(full.rows[0].inputs), revive);
    const replay = runMatch(inputs.households, inputs.units, full.rows[0].policy, full.rows[0].clock, inputs.declined, inputs.disaster);
    expect(replay.outcomes.map((o) => [o.caseId, o.unitId])).toEqual([...next.proposed]);
    expect(runMatch(inputs.households, inputs.units, full.rows[0].policy, full.rows[0].clock, [], inputs.disaster).outcomes[0]!.unitId).toBe(sc.units[0]);
  });

  it('a household that declined the only unit is told why nothing fits', async () => {
    const sc = await held();
    await sc.as((s) => declineHold(s, sc.placement.id, 'landlord', 'landlord will not rent to this program', hours(2)));
    const { runId, run } = await sc.as((s) => runAndRecordMatch(s, DEFAULT_POLICY, hours(3)));
    expect(run.outcomes[0]).toMatchObject({ outcome: 'no_eligible_unit', rejections: { not_declined: 1 } });
    const stored = await pool.query('SELECT outcome, unit_id FROM match_results WHERE run_id = $1', [runId]);
    expect(stored.rows).toEqual([{ outcome: 'no_eligible_unit', unit_id: null }]);
  });

  it('expiry ends only the holds that have run out, and the pair may be proposed again', async () => {
    const sc = await scene(3, 3);
    await sc.match();
    const hold = (i: number, at: Date) => sc.as((s) => placeHold(s, { caseId: sc.cases[i]!, unitId: sc.units[i]! }, DEFAULT_PLACEMENT_POLICY, at));
    const early = await hold(0, NOW);
    const extended = await hold(1, NOW);
    const late = await hold(2, hours(10));
    await sc.as((s) => extendHold(s, extended.id, 'waiting on the landlord', hours(5)));

    expect(await sc.as((s) => expireHolds(s, hours(71)))).toEqual([]);
    const expired = await sc.as((s) => expireHolds(s, hours(72)));
    expect(expired.map((p) => [p.id, p.state, p.closedAt])).toEqual([[early.id, 'expired', hours(72)]]);
    expect(await sc.unitStatus(early.unitId)).toBe('available');
    expect(await sc.unitStatus(extended.unitId)).toBe('held');
    expect(await sc.unitStatus(late.unitId)).toBe('held');
    const events = await sc.as((s) => listPlacementEvents(s, early.id));
    expect(events.at(-1)).toMatchObject({ fromState: 'held', toState: 'expired', at: hours(72), expiresAt: null });
    expect(events.at(-1)!.reason).toContain('nobody had acted');

    expect(await sc.as((s) => expireHolds(s, hours(72)))).toEqual([]);
    const next = await sc.match(hours(60));
    expect([...next.proposed]).toEqual([[sc.cases[0], early.unitId]]);
  });

  it('a hold that has run out still holds until something ends it', async () => {
    const sc = await held();
    const next = await sc.match(hours(60));
    expect(next.proposed.size).toBe(0);
    expect(await sc.unitStatus(sc.units[0]!)).toBe('held');
    const leased = await sc.as((s) => confirmLease(s, sc.placement.id, 'lease signed on paper', hours(75)));
    expect(leased.state).toBe('leased');
  });

  it('a match is not run over a hold that has run out and not been ended', async () => {
    const sc = await held(1, 2);
    await expect(sc.match(hours(72))).rejects.toThrow(/1 hold\(s\) had run out by .* and have not been ended/);
    expect(await sc.unitStatus(sc.units[0]!)).toBe('held');
    const runs = await pool.query('SELECT count(*)::int AS n FROM match_runs WHERE disaster_id = $1', [sc.disaster]);
    expect(runs.rows[0].n).toBe(1);

    // The way to run it: end what has run out, then match, in one transaction.
    await sc.as((s) => recordVacancyConfirmation(s, { unitId: sc.units[0]!, stillVacant: true, channel: 'portal', confirmedAt: hours(70) }));
    const { run, expired } = await sc.as((s) => matchAfterExpiry(s, DEFAULT_POLICY, hours(72)));
    expect(expired.map((p) => [p.id, p.state])).toEqual([[sc.placement.id, 'expired']]);
    // Both households are waiting again, and the unit is on offer to them in order.
    expect(run.outcomes.map((o) => [o.caseId, o.unitId])).toEqual([[sc.cases[0], sc.units[0]], [sc.cases[1], null]]);
  });

  it('matchAfterExpiry ends nothing when the match cannot be recorded', async () => {
    const sc = await held();
    await expect(sc.as((s) => matchAfterExpiry(s, { ...DEFAULT_POLICY, version: '' }, hours(72)))).rejects.toThrow();
    expect((await sc.as((s) => getPlacement(s, sc.placement.id)))!.state).toBe('held');
    expect(await sc.unitStatus(sc.units[0]!)).toBe('held');
  });

  it('leaves the unit paused, not on offer, when a source said it was gone during the hold', async () => {
    const sc = await held();
    await sc.as((s) => recordSaidGone(s, sc.units[0]!, hours(1), 'the feed stopped listing it'));
    await sc.as((s) => releaseHold(s, sc.placement.id, 'household found other housing', hours(2)));
    expect(await sc.unitStatus(sc.units[0]!)).toBe('paused');
    const audit = await pool.query("SELECT detail FROM audit_log WHERE action = 'placement.released' AND entity_id = $1", [sc.placement.id]);
    expect(audit.rows[0].detail).toMatchObject({ unitNow: 'paused' });
  });

  it('refuses to end a placement twice', async () => {
    const sc = await held();
    await sc.as((s) => declineHold(s, sc.placement.id, 'fema', 'failed the habitability inspection', hours(1)));
    await expect(sc.as((s) => releaseHold(s, sc.placement.id, 'again', hours(2)))).rejects.toThrow(/declined by FEMA\. Only a hold can be released/);
    await expect(sc.as((s) => declineHold(s, sc.placement.id, 'household', 'again', hours(2)))).rejects.toThrow(PlacementRefused);
    await expect(sc.as((s) => confirmLease(s, sc.placement.id, 'again', hours(2)))).rejects.toThrow(PlacementRefused);
    await expect(sc.as((s) => releaseHold(s, 'not-an-id', 'x', hours(2)))).rejects.toThrow(/not in this disaster/);
  });
});

describe('leases and households', () => {
  it('records the lease, and keeps the household out of matching while it runs', async () => {
    const sc = await held(1, 2);
    const p = await sc.as((s) => confirmLease(s, sc.placement.id, 'lease signed', hours(30)));
    expect(p).toMatchObject({ state: 'leased', leasedAt: hours(30), closedAt: null, expiresAt: hours(72) });
    expect(await sc.unitStatus(sc.units[0]!)).toBe('leased');

    expect(await sc.as((s) => expireHolds(s, hours(500)))).toEqual([]);
    const next = await sc.match(hours(31));
    expect([...next.proposed]).toEqual([[sc.cases[1], null]]);
    const stored = await pool.query('SELECT inputs FROM match_runs WHERE id = $1', [next.runId]);
    expect(stored.rows[0].inputs.leftOut).toEqual([{ caseId: sc.cases[0], why: 'leased' }]);
    await expect(sc.as((s) => extendHold(s, p.id, 'more time', hours(32)))).rejects.toThrow(/is leased\. Only a hold/);
    await expect(sc.as((s) => closeHousehold(s, sc.cases[0]!, 'done', hours(32)))).rejects.toThrow(/has a lease\. End the lease first/);
  });

  it('ending a lease closes a household that no longer needs housing', async () => {
    const sc = await held();
    await sc.as((s) => confirmLease(s, sc.placement.id, 'lease signed', hours(30)));
    const p = await sc.as((s) => endLease(s, sc.placement.id, { reason: 'home repaired', householdStillNeedsHousing: false }, hours(4000)));
    expect(p).toMatchObject({ state: 'ended', closedAt: hours(4000), leasedAt: hours(30) });
    expect(await sc.unitStatus(sc.units[0]!)).toBe('available');
    const household = await pool.query('SELECT closed_at, closed_reason, closed_by FROM households WHERE case_id = $1', [sc.cases[0]]);
    expect(household.rows[0]).toMatchObject({ closed_at: hours(4000), closed_by: 'caseworker-1' });
    expect(household.rows[0].closed_reason).toContain('home repaired');

    await sc.as((s) => recordVacancyConfirmation(s, { unitId: sc.units[0]!, stillVacant: true, channel: 'portal', confirmedAt: hours(4000) }));
    const next = await sc.match(hours(4001));
    expect(next.proposed.size).toBe(0);
    const stored = await pool.query('SELECT inputs FROM match_runs WHERE id = $1', [next.runId]);
    expect(stored.rows[0].inputs.leftOut).toEqual([{ caseId: sc.cases[0], why: 'closed' }]);
  });

  it('ending a lease puts a household that still needs housing back among those waiting', async () => {
    const sc = await held(2, 1);
    await sc.as((s) => confirmLease(s, sc.placement.id, 'lease signed', hours(30)));
    await sc.as((s) => endLease(s, sc.placement.id, { reason: 'landlord sold the building', householdStillNeedsHousing: true }, hours(40)));
    const next = await sc.match(hours(41));
    expect(next.proposed.get(sc.cases[0]!)).toBeTruthy();
    await expect(sc.as((s) => endLease(s, sc.placement.id, { reason: 'again', householdStillNeedsHousing: true }, hours(42)))).rejects.toThrow(/Only a lease can be ended/);
  });

  it('a lease ended because the unit is gone withdraws the unit, and it is not proposed to anyone again', async () => {
    const sc = await held(2, 1);
    await sc.as((s) => confirmLease(s, sc.placement.id, 'lease signed', hours(30)));
    await sc.as((s) => endLease(s, sc.placement.id, { reason: 'landlord sold the building', householdStillNeedsHousing: true, unitStillOffered: false }, hours(40)));
    expect((await pool.query('SELECT status FROM units WHERE id = $1', [sc.placement.unitId])).rows[0].status).toBe('withdrawn');
    expect((await pool.query("SELECT state FROM placements WHERE id = $1", [sc.placement.id])).rows[0].state).toBe('ended');
    const next = await sc.match(hours(41));
    expect([...next.proposed.values()]).not.toContain(sc.placement.unitId);
  });

  it('only a lease can be ended', async () => {
    const sc = await held();
    await expect(sc.as((s) => endLease(s, sc.placement.id, { reason: 'x', householdStillNeedsHousing: true }, hours(1)))).rejects.toThrow(/is a hold\. Only a lease can be ended/);
  });

  it('closes and reopens a household, with a reason each time', async () => {
    const sc = await scene(1, 1);
    await expect(sc.as((s) => closeHousehold(s, 'case-nobody', 'x', NOW))).rejects.toThrow(/not in this disaster/);
    await expect(sc.as((s) => closeHousehold(s, sc.cases[0]!, ' ', NOW))).rejects.toThrow(/reason is required/);
    await expect(sc.as((s) => reopenHousehold(s, sc.cases[0]!, 'x'))).rejects.toThrow(/is not closed/);

    await sc.as((s) => closeHousehold(s, sc.cases[0]!, 'found housing on their own', NOW));
    await expect(sc.as((s) => closeHousehold(s, sc.cases[0]!, 'again', NOW))).rejects.toThrow(/already closed/);
    expect((await sc.match()).proposed.size).toBe(0);

    await sc.as((s) => reopenHousehold(s, sc.cases[0]!, 'closed in error'));
    expect((await sc.match()).proposed.get(sc.cases[0]!)).toBe(sc.units[0]);
    const audit = await pool.query("SELECT action FROM audit_log WHERE entity = 'household' AND entity_id = $1 ORDER BY id", [sc.cases[0]]);
    expect(audit.rows.map((r) => r.action)).toEqual(['household.registered', 'household.closed', 'household.reopened']);
  });

  it('refuses to close a household that has a unit held for it', async () => {
    const sc = await held();
    await expect(sc.as((s) => closeHousehold(s, sc.cases[0]!, 'done', NOW))).rejects.toThrow(/Release the hold first/);
  });
});

describe('a unit withdrawn under a placement', () => {
  it('ends the hold when the landlord says the unit is no longer vacant', async () => {
    const sc = await held(1, 1);
    await withDisaster(pool, sc.disaster, 'landlord-portal', (s) =>
      recordVacancyConfirmation(s, { unitId: sc.units[0]!, stillVacant: false, channel: 'portal', confirmedAt: hours(5) }));
    expect(await sc.unitStatus(sc.units[0]!)).toBe('withdrawn');
    const p = await sc.as((s) => getPlacement(s, sc.placement.id));
    expect(p).toMatchObject({ state: 'unit_withdrawn', declinedBy: null });
    expect(p!.closedAt).not.toBeNull();
    const events = await sc.as((s) => listPlacementEvents(s, sc.placement.id));
    expect(events.at(-1)).toMatchObject({ fromState: 'held', toState: 'unit_withdrawn', actor: 'landlord-portal' });
    expect(events.at(-1)!.reason).toContain('no longer vacant');
    const audit = await pool.query("SELECT actor FROM audit_log WHERE action = 'placement.unit_withdrawn' AND entity_id = $1", [sc.placement.id]);
    expect(audit.rows).toEqual([{ actor: 'landlord-portal' }]);

    // The household is waiting again.
    const next = await sc.match(hours(6));
    expect([...next.proposed]).toEqual([[sc.cases[0], null]]);
  });

  it('ends the lease when a leased unit is withdrawn', async () => {
    const sc = await held();
    await sc.as((s) => confirmLease(s, sc.placement.id, 'lease signed', hours(30)));
    await sc.as((s) => changeUnitStatus(s, sc.units[0]!, 'withdrawn', 'building condemned'));
    const p = await sc.as((s) => getPlacement(s, sc.placement.id));
    expect(p).toMatchObject({ state: 'unit_withdrawn', leasedAt: hours(30) });
    expect((await sc.match(hours(31))).proposed.has(sc.cases[0]!)).toBe(true);
  });

});

describe('taking back a decline or an unanswered hold', () => {
  it('lets a declined pair be proposed and held again, once, with a reason', async () => {
    const sc = await held();
    await sc.as((s) => declineHold(s, sc.placement.id, 'household', 'entered against the wrong household', hours(2)));
    expect((await sc.match(hours(3))).proposed.get(sc.cases[0]!)).toBeNull();
    expect((await sc.as((s) => getPlacementView(s, sc.placement.id)))!).toMatchObject({ clearance: null, pairExcluded: 'declined' });

    await expect(sc.as((s) => allowPairAgain(s, sc.placement.id, '  ', hours(4)))).rejects.toThrow(PlacementRefused);
    expect(await sc.as((s) => allowPairAgain(s, sc.placement.id, 'the decline was entered by mistake', hours(4)))).toBe(1);

    // The placement itself is unchanged: it is still a decline, and its history says so.
    const view = (await sc.as((s) => getPlacementView(s, sc.placement.id)))!;
    expect(view.placement).toMatchObject({ state: 'declined', declinedBy: 'household' });
    expect(view.clearance).toEqual({ reason: 'the decline was entered by mistake', actor: 'caseworker-1', at: hours(4) });
    expect(view.pairExcluded).toBeNull();
    const logged = await pool.query(`SELECT actor, detail FROM audit_log WHERE action = 'placement.pair_allowed_again' AND entity_id = $1`, [sc.placement.id]);
    expect(logged.rows).toEqual([{ actor: 'caseworker-1', detail: {
      caseId: sc.cases[0], unitId: sc.units[0], reason: 'the decline was entered by mistake', placements: [sc.placement.id],
    } }]);

    const next = await sc.match(hours(5));
    expect(next.proposed.get(sc.cases[0]!)).toBe(sc.units[0]);
    const stored = await pool.query('SELECT inputs FROM match_runs WHERE id = $1', [next.runId]);
    expect(stored.rows[0].inputs.declined).toEqual([]);
    const again = await sc.as((s) => placeHold(s, { caseId: sc.cases[0]!, unitId: sc.units[0]! }, DEFAULT_PLACEMENT_POLICY, hours(5)));
    expect(again.state).toBe('held');

    await expect(sc.as((s) => allowPairAgain(s, sc.placement.id, 'again', hours(6)))).rejects.toThrow(/already taken back/);
    // A second decline of the same pair counts afresh.
    await sc.as((s) => declineHold(s, again.id, 'household', 'saw it and said no', hours(7)));
    expect((await sc.match(hours(8))).proposed.get(sc.cases[0]!)).toBeNull();
  });

  it('refuses for a placement that keeps nothing from being proposed, or is not there', async () => {
    const sc = await held();
    const allow = (id: string) => sc.as((s) => allowPairAgain(s, id, 'reason', hours(1)));
    await expect(allow(sc.placement.id)).rejects.toThrow(/is a hold\. Only a declined or expired one/);
    await sc.as((s) => releaseHold(s, sc.placement.id, 'done', hours(1)));
    await expect(allow(sc.placement.id)).rejects.toThrow(/Only a declined or expired one/);
    await expect(allow('not-a-placement')).rejects.toThrow(/not in this disaster/);

    const other = await held();
    await other.as((s) => declineHold(s, other.placement.id, 'landlord', 'no', hours(1)));
    await expect(allow(other.placement.id)).rejects.toThrow(/not in this disaster/);
    expect((await other.match(hours(2))).proposed.get(other.cases[0]!)).toBeNull();
  });

  it('the database keeps a clearance to closed placements, once each, for good', async () => {
    const sc = await held();
    const insert = `INSERT INTO placement_clearances (placement_id, disaster_id, reason, actor, at) VALUES ($1, $2, 'r', 'a', now())`;
    await expect(pool.query(insert, [sc.placement.id, sc.disaster])).rejects.toThrow(/is held and has nothing to take back/);
    await sc.as((s) => declineHold(s, sc.placement.id, 'household', 'no', hours(1)));
    await sc.as((s) => allowPairAgain(s, sc.placement.id, 'mistake', hours(2)));
    await expect(pool.query(insert, [sc.placement.id, sc.disaster])).rejects.toThrow(/placement_clearances_pkey/);
    await expect(pool.query('DELETE FROM placement_clearances WHERE placement_id = $1', [sc.placement.id])).rejects.toThrow(/append-only/);
    await expect(pool.query(`UPDATE placement_clearances SET reason = 'x' WHERE placement_id = $1`, [sc.placement.id])).rejects.toThrow(/append-only/);
    await expect(sc.as((s) => s.client.query('DELETE FROM placement_clearances'))).rejects.toThrow(/permission denied/);

    const other = await scene(1, 1);
    expect((await other.as((s) => s.client.query('SELECT 1 FROM placement_clearances'))).rows).toEqual([]);
    await expect(other.as((s) => s.client.query(insert, [sc.placement.id, sc.disaster]))).rejects.toThrow(/is not there and has nothing to take back/);
  });
});

describe('holds that run out with nobody answering', () => {
  /** Holds unit 0 for household 0 at `at`, lets the hold run out, and matches again an hour after it has. */
  async function holdAndLetRunOut(sc: Scene, at: Date, policy = DEFAULT_PLACEMENT_POLICY) {
    const placement = await sc.as((s) => placeHold(s, { caseId: sc.cases[0]!, unitId: sc.units[0]! }, policy, at));
    const after = new Date(placement.expiresAt.getTime() + 3_600_000);
    await sc.as((s) => recordVacancyConfirmation(s, { unitId: sc.units[0]!, stillVacant: true, channel: 'portal', confirmedAt: new Date(after.getTime() - 3_600_000) }));
    const { runId, run, expired } = await sc.as((s) => matchAfterExpiry(s, DEFAULT_POLICY, after));
    expect(expired.map((p) => p.id)).toEqual([placement.id]);
    return { placement, runId, outcome: run.outcomes.find((o) => o.caseId === sc.cases[0])!, at: after };
  }

  it('stops proposing the pair after as many as the settings allow, and says why', async () => {
    const sc = await scene(1, 1);
    await sc.match();
    const first = await holdAndLetRunOut(sc, NOW);
    expect(first.outcome).toMatchObject({ outcome: 'proposed', unitId: sc.units[0] });
    expect((await sc.as((s) => getPlacementView(s, first.placement.id)))!.pairExcluded).toBeNull();

    const second = await holdAndLetRunOut(sc, first.at);
    expect(second.outcome).toMatchObject({ outcome: 'no_eligible_unit', unitId: null, rejections: { not_left_unanswered: 1 } });
    const stored = await pool.query('SELECT inputs FROM match_runs WHERE id = $1', [second.runId]);
    expect(stored.rows[0].inputs.declined).toEqual([{ caseId: sc.cases[0], unitId: sc.units[0], why: 'unanswered' }]);
    expect((await sc.as((s) => getPlacementView(s, second.placement.id)))!.pairExcluded).toBe('unanswered');
    expect(await sc.unitStatus(sc.units[0]!)).toBe('available');

    // The household's page names the unit and the placement to take back.
    const ref = (await sc.as((s) => getBoard(s))).waiting.rows[0]!.householdRef;
    const household = (await sc.as((s) => getHouseholdView(s, ref)))!;
    expect(household.excluded).toEqual([{ unitId: sc.units[0], addressText: '1 Synthetic Street', why: 'unanswered', placementId: second.placement.id }]);
    expect(household.declinedByHousehold).toBe(0);

    // Taking it back clears every hold of the pair that counted, so the count starts again.
    expect(await sc.as((s) => allowPairAgain(s, first.placement.id, 'the household was in hospital and could not answer', hours(200)))).toBe(2);
    await sc.as((s) => recordVacancyConfirmation(s, { unitId: sc.units[0]!, stillVacant: true, channel: 'portal', confirmedAt: hours(200) }));
    expect((await sc.match(hours(201))).proposed.get(sc.cases[0]!)).toBe(sc.units[0]);
    const third = await holdAndLetRunOut(sc, hours(201));
    expect(third.outcome).toMatchObject({ outcome: 'proposed', unitId: sc.units[0] });
  });

  it('does not count a hold a person released, nor one of another unit or household', async () => {
    const sc = await scene(2, 2);
    await sc.match();
    const first = await holdAndLetRunOut(sc, NOW);
    const released = await sc.as((s) => placeHold(s, { caseId: sc.cases[0]!, unitId: sc.units[0]! }, DEFAULT_PLACEMENT_POLICY, first.at));
    await sc.as((s) => releaseHold(s, released.id, 'landlord asked for a day', new Date(first.at.getTime() + 3_600_000)));
    const next = await sc.match(new Date(first.at.getTime() + 2 * 3_600_000));
    expect(next.proposed.get(sc.cases[0]!)).toBe(sc.units[0]);
    expect((await sc.as((s) => getPlacementView(s, first.placement.id)))!.pairExcluded).toBeNull();
  });

  it('takes the number from the settings of the newest hold that ran out', async () => {
    const sc = await scene(1, 1);
    await sc.match();
    const once = await holdAndLetRunOut(sc, NOW, { ...DEFAULT_PLACEMENT_POLICY, version: 'strict', maxUnansweredHolds: 1 });
    expect(once.outcome).toMatchObject({ outcome: 'no_eligible_unit', rejections: { not_left_unanswered: 1 } });
    await expect(sc.as((s) => placeHold(s, { caseId: sc.cases[0]!, unitId: sc.units[0]! }, DEFAULT_PLACEMENT_POLICY, once.at)))
      .rejects.toThrow(/proposes no unit/);
  });

  it('a hold placed under settings from before the number existed never stops a pair', async () => {
    const sc = await scene(1, 1);
    await sc.match();
    for (let i = 0, at = NOW; i < 3; i += 1) {
      const placed = await sc.as((s) => placeHold(s, { caseId: sc.cases[0]!, unitId: sc.units[0]! }, DEFAULT_PLACEMENT_POLICY, at));
      // As migration 021 stored them.
      await pool.query(`ALTER TABLE placements DISABLE TRIGGER placements_guard`);
      try {
        await pool.query(`UPDATE placements SET policy = policy - 'maxUnansweredHolds' WHERE id = $1`, [placed.id]);
      } finally {
        await pool.query(`ALTER TABLE placements ENABLE TRIGGER placements_guard`);
      }
      at = new Date(placed.expiresAt.getTime() + 3_600_000);
      await sc.as((s) => recordVacancyConfirmation(s, { unitId: sc.units[0]!, stillVacant: true, channel: 'portal', confirmedAt: at }));
      const { run } = await sc.as((s) => matchAfterExpiry(s, DEFAULT_POLICY, at));
      expect(run.outcomes[0]).toMatchObject({ outcome: 'proposed', unitId: sc.units[0] });
    }
  });
});

describe('what a caseworker reads', () => {
  it('shows every waiting household as not yet matched before any run', async () => {
    const sc = await scene(1, 2);
    const board = await sc.as((s) => getBoard(s));
    expect(board.run).toBeNull();
    expect(board.proposals).toEqual({ total: 0, rows: [] });
    expect(board.waiting.rows.map((w) => [w.caseId, w.why, w.summary])).toEqual([[sc.cases[0], 'not_in_run', null], [sc.cases[1], 'not_in_run', null]]);
    expect(board.holds).toEqual({ total: 0, rows: [] });
    expect(board.leases).toEqual({ total: 0, rows: [] });
  });

  it('sorts each household into proposed, waiting, held or leased, and says why it waits', async () => {
    const sc = await scene(3, 4);
    const { runId } = await sc.match();
    let board = await sc.as((s) => getBoard(s));
    expect(board.run).toMatchObject({ id: runId, clock: NOW, actor: 'caseworker-1', policyVersion: DEFAULT_POLICY.version });
    expect(board.proposals.total).toBe(3);
    expect(board.proposals.rows.map((p) => [p.caseId, p.unitId, p.addressText, p.bedrooms, p.monthlyRentCents])).toEqual([
      [sc.cases[0], sc.units[0], '1 Synthetic Street', 2, 150_000],
      [sc.cases[1], sc.units[1], '2 Synthetic Street', 2, 150_000],
      [sc.cases[2], sc.units[2], '3 Synthetic Street', 2, 150_000],
    ]);
    expect(board.proposals.rows[0]!.summary).not.toBe('');
    expect(board.waiting.rows.map((w) => [w.caseId, w.why])).toEqual([[sc.cases[3], 'waiting_scarcity']]);
    expect(board.waiting.rows[0]!.summary).not.toBeNull();

    // One is held, one is leased, one proposal's unit goes, and a household arrives.
    const holdFor = (i: number) => sc.as((s) => placeHold(s, { caseId: sc.cases[i]!, unitId: sc.units[i]! }, DEFAULT_PLACEMENT_POLICY, NOW));
    const heldOne = await holdFor(0);
    const leasedOne = await holdFor(1);
    await sc.as((s) => confirmLease(s, leasedOne.id, 'lease signed', hours(1)));
    await sc.as((s) => changeUnitStatus(s, sc.units[2]!, 'withdrawn', 'landlord rented it elsewhere'));
    await sc.as((s) => registerHousehold(s, {
      caseId: `${sc.cases[0]}-late`, householdSize: 2, requiredAccessibility: [], pets: [], anchors: [], priorityTier: 1, registeredAt: hours(1),
    }));

    board = await sc.as((s) => getBoard(s));
    expect(board.proposals).toEqual({ total: 0, rows: [] });
    expect(board.waiting.total).toBe(3);
    expect(board.waiting.rows.map((w) => [w.caseId, w.why])).toEqual([
      [sc.cases[2], 'proposal_gone'], [sc.cases[3], 'waiting_scarcity'], [`${sc.cases[0]}-late`, 'not_in_run'],
    ]);
    expect(board.holds.total).toBe(1);
    expect(board.holds.rows.map((h) => [h.placement.id, h.placement.caseId, h.addressText])).toEqual([[heldOne.id, sc.cases[0], '1 Synthetic Street']]);
    expect(board.leases.rows.map((l) => [l.placement.id, l.placement.state, l.addressText])).toEqual([[leasedOne.id, 'leased', '2 Synthetic Street']]);

    // A closed household is on no list.
    await sc.as((s) => closeHousehold(s, sc.cases[3]!, 'found housing with family', hours(2)));
    board = await sc.as((s) => getBoard(s));
    expect(board.waiting.rows.map((w) => w.caseId)).toEqual([sc.cases[2], `${sc.cases[0]}-late`]);
  });

  it('lists holds soonest to run out first', async () => {
    const sc = await scene(2, 2);
    await sc.match();
    const a = await sc.as((s) => placeHold(s, { caseId: sc.cases[0]!, unitId: sc.units[0]! }, DEFAULT_PLACEMENT_POLICY, hours(2)));
    const b = await sc.as((s) => placeHold(s, { caseId: sc.cases[1]!, unitId: sc.units[1]! }, DEFAULT_PLACEMENT_POLICY, hours(1)));
    expect((await sc.as((s) => getBoard(s))).holds.rows.map((h) => h.placement.id)).toEqual([b.id, a.id]);
  });

  it('names a household by a random ref, never its case ID, and only inside its own disaster', async () => {
    const sc = await held(1, 2);
    const other = await scene(1, 1);
    const refs = await pool.query<{ case_id: string; ref: string }>('SELECT case_id, ref FROM households WHERE disaster_id = $1 ORDER BY case_id', [sc.disaster]);
    expect(refs.rows.map((r) => r.case_id)).toEqual(sc.cases);
    expect(new Set(refs.rows.map((r) => r.ref)).size).toBe(2);
    for (const r of refs.rows) expect(r.ref).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);

    const ref = refs.rows[0]!.ref;
    expect(await sc.as((s) => caseIdForRef(s, ref))).toBe(sc.cases[0]);
    expect(await sc.as((s) => caseIdForRef(s, sc.cases[0]!))).toBeNull();
    expect(await sc.as((s) => caseIdForRef(s, '00000000-0000-4000-8000-000000000000'))).toBeNull();
    expect(await other.as((s) => caseIdForRef(s, ref))).toBeNull();
    expect(await other.as((s) => getHouseholdView(s, ref))).toBeNull();
    expect(await sc.as((s) => getHouseholdView(s, 'not-a-ref'))).toBeNull();
    expect((await sc.as((s) => getBoard(s))).holds.rows[0]!.householdRef).toBe(ref);
    // A ref never changes, whoever asks.
    await expect(sc.as((s) => s.client.query('UPDATE households SET ref = gen_random_uuid()'))).rejects.toThrow(/ref does not change/);
    await expect(pool.query('UPDATE households SET ref = gen_random_uuid() WHERE disaster_id = $1', [sc.disaster])).rejects.toThrow(/ref does not change/);
    await sc.as((s) => closeHousehold(s, sc.cases[1]!, 'still closes', hours(1)));
  });

  it('shows a placement with its unit, its landlord, what the match said and everything done to it', async () => {
    const sc = await held();
    await sc.as((s) => extendHold(s, sc.placement.id, 'waiting on the landlord', hours(5)));
    const view = (await sc.as((s) => getPlacementView(s, sc.placement.id)))!;
    expect(view.placement).toMatchObject({ id: sc.placement.id, state: 'held', extensions: 1 });
    expect(view.unit).toMatchObject({
      id: sc.units[0], addressText: '1 Synthetic Street', bedrooms: 2, monthlyRentCents: 150_000, fmrCents: 150_000, status: 'held',
      petsAllowed: [], utilitiesIncluded: null, landlord: null,
    });
    expect(view.unit.lastConfirmedAt).toEqual(hours(-6));
    expect(view.proposal.runClock).toEqual(NOW);
    expect(view.proposal.summary).not.toBe('');
    expect(view.proposal.checks.length).toBeGreaterThan(0);
    expect(view.proposal.checks.every((c) => c.passed)).toBe(true);
    expect(view.proposal.flags.map((f) => f.code)).toEqual(['rent_may_exclude_utilities']);
    expect(view.events.map((e) => [e.fromState, e.toState])).toEqual([[null, 'held'], ['held', 'held']]);
    expect(view).toMatchObject({ clearance: null, pairExcluded: null });

    expect(await sc.as((s) => getPlacementView(s, '00000000-0000-4000-8000-000000000000'))).toBeNull();
    const other = await scene(1, 1);
    expect(await other.as((s) => getPlacementView(s, sc.placement.id))).toBeNull();
  });

  it('shows a household with its needs, its history newest first and what it has declined', async () => {
    const sc = await held(2, 1);
    const ref = (await sc.as((s) => getBoard(s))).holds.rows[0]!.householdRef;
    await sc.as((s) => declineHold(s, sc.placement.id, 'household', 'too far from work', hours(2)));
    await sc.match(hours(3));
    const second = await sc.as((s) => placeHold(s, { caseId: sc.cases[0]!, unitId: sc.units[1]! }, DEFAULT_PLACEMENT_POLICY, hours(3)));

    let view = (await sc.as((s) => getHouseholdView(s, ref)))!;
    expect(view).toMatchObject({
      caseId: sc.cases[0], ref, householdSize: 3, requiredAccessibility: [], pets: [], anchors: [{ kind: 'work', lat: 35, lon: -90 }], priorityTier: 1, closed: null,
      declinedByHousehold: 1,
    });
    expect(view.placements.map((p) => [p.id, p.state, p.declinedBy, p.addressText, p.cleared])).toEqual([
      [second.id, 'held', null, '2 Synthetic Street', false],
      [sc.placement.id, 'declined', 'household', '1 Synthetic Street', false],
    ]);
    expect(view.excluded).toEqual([{ unitId: sc.units[0], addressText: '1 Synthetic Street', why: 'declined', placementId: sc.placement.id }]);
    // The page is given the household's places rounded to about 100 m, never the exact point.
    expect(JSON.stringify(view)).not.toContain('"location"');
    for (const a of view.anchors) for (const n of [a.lat, a.lon]) expect(Math.round(n * 1000) / 1000).toBe(n);

    await sc.as((s) => allowPairAgain(s, sc.placement.id, 'entered by mistake', hours(4)));
    await sc.as((s) => releaseHold(s, second.id, 'starting over', hours(4)));
    await sc.as((s) => closeHousehold(s, sc.cases[0]!, 'moved out of state', hours(5)));
    view = (await sc.as((s) => getHouseholdView(s, ref)))!;
    expect(view.excluded).toEqual([]);
    expect(view.declinedByHousehold).toBe(0);
    expect(view.placements.map((p) => p.cleared)).toEqual([false, true]);
    expect(view.closed).toEqual({ at: hours(5), reason: 'moved out of state', by: 'caseworker-1' });
  });
});

describe('accessible units', () => {
  /** One unit with a roll-in shower; a tier 1 household with no requirements and a tier 2 household that needs the shower. */
  async function oneAccessibleUnit(): Promise<Scene> {
    const sc = await scene(0, 1);
    await sc.as(async (s) => {
      const { id } = await registerUnit(s, {
        sourceId, sourceRef: 'roll-in', addressText: '1 Synthetic Street', location: { lat: 35.05, lon: -90 },
        bedrooms: 2, monthlyRentCents: 150_000, fmrCents: 150_000, petsAllowed: [], programFit: 'direct_lease', rentApprovalGranted: 'none',
        accessibility: { roll_in_shower: { present: true, evidence: 'landlord_attested' } },
      });
      await recordVacancyConfirmation(s, { unitId: id, stillVacant: true, channel: 'portal', confirmedAt: hours(-6) });
      sc.units.push(id);
      await registerHousehold(s, {
        caseId: `${sc.cases[0]}-needs`, householdSize: 3, requiredAccessibility: ['roll_in_shower'], pets: [], anchors: [],
        priorityTier: 2, registeredAt: new Date(Date.UTC(2026, 10, 2)),
      });
      sc.cases.push(`${sc.cases[0]}-needs`);
    });
    return sc;
  }

  it('stores the settings with the run, and shows the caseworker the flag before and after the hold', async () => {
    const sc = await oneAccessibleUnit();
    const { runId, proposed } = await sc.match();
    expect(proposed).toEqual(new Map([[sc.cases[0], sc.units[0]], [sc.cases[1], null]]));
    const stored = await pool.query<{ policy: Record<string, unknown> }>('SELECT policy FROM match_runs WHERE id = $1', [runId]);
    expect(stored.rows[0]!.policy).toMatchObject({ accessibleUnitPriority: 'within_tier', unneededAccessibilityFeatureMeters: 2000 });

    const board = await sc.as((s) => getBoard(s));
    expect(board.proposals.rows[0]!.flags.map((f) => f.code)).toContain('accessible_unit_needed_by_waiting_household');
    const placement = await sc.as((s) => placeHold(s, { caseId: sc.cases[0]!, unitId: sc.units[0]! }, DEFAULT_PLACEMENT_POLICY, NOW));
    const view = (await sc.as((s) => getPlacementView(s, placement.id)))!;
    expect(view.proposal.flags.find((f) => f.code === 'accessible_unit_needed_by_waiting_household')!.detail).toContain('1 waiting household(s)');
  });

  it('proposes the unit to the household that needs it when the policy puts it ahead of every tier', async () => {
    const sc = await oneAccessibleUnit();
    const { run } = await sc.as((s) => runAndRecordMatch(s, { ...DEFAULT_POLICY, version: 'ahead', accessibleUnitPriority: 'ahead_of_tier' }, NOW));
    expect(new Map(run.outcomes.map((o) => [o.caseId, o.unitId]))).toEqual(new Map([[sc.cases[1], sc.units[0]], [sc.cases[0], null]]));
    await sc.as((s) => placeHold(s, { caseId: sc.cases[1]!, unitId: sc.units[0]! }, DEFAULT_PLACEMENT_POLICY, NOW));
    expect(await sc.unitStatus(sc.units[0]!)).toBe('held');
  });

  it('still holds a proposal of a run stored before the settings existed', async () => {
    const sc = await oneAccessibleUnit();
    const { accessibleUnitPriority: _a, unneededAccessibilityFeatureMeters: _m, ...old } = DEFAULT_POLICY;
    await sc.as((s) => runAndRecordMatch(s, { ...old, version: 'default-2026-11-21b' }, NOW));
    await sc.as((s) => placeHold(s, { caseId: sc.cases[0]!, unitId: sc.units[0]! }, DEFAULT_PLACEMENT_POLICY, NOW));
    expect(await sc.unitStatus(sc.units[0]!)).toBe('held');
  });
});

describe('move-in date and lease length', () => {
  /** One household and one unit that states the given move-in date and shortest lease. */
  async function unitStating(details: { availableFrom?: string | null; minLeaseMonths?: number | null }): Promise<Scene> {
    const sc = await scene(0, 1);
    await sc.as(async (s) => {
      const { id } = await registerUnit(s, {
        sourceId, sourceRef: 'stated', addressText: '1 Synthetic Street', location: { lat: 35.05, lon: -90 },
        bedrooms: 2, monthlyRentCents: 150_000, fmrCents: 150_000, petsAllowed: [], accessibility: {}, programFit: 'direct_lease', rentApprovalGranted: 'none',
        details: { ...NO_DETAILS, availableFrom: details.availableFrom ?? null, minLeaseMonths: details.minLeaseMonths ?? null },
      });
      await recordVacancyConfirmation(s, { unitId: id, stillVacant: true, channel: 'portal', confirmedAt: hours(-6) });
      sc.units.push(id);
    });
    return sc;
  }
  const outcome = async (sc: Scene, policy = DEFAULT_POLICY) => (await sc.as((s) => runAndRecordMatch(s, policy, NOW))).run.outcomes[0]!;

  it('does not propose a unit that cannot be moved into yet, and says why', async () => {
    const sc = await unitStating({ availableFrom: '2026-11-22' });
    const result = await outcome(sc);
    expect(result.unitId).toBeNull();
    expect(result.rejections).toEqual({ move_in_date: 1 });
  });

  it('proposes a unit that can be moved into on the day of the run', async () => {
    const sc = await unitStating({ availableFrom: '2026-11-21' });
    expect((await outcome(sc)).unitId).toBe(sc.units[0]);
  });

  it('proposes a unit a few days ahead under a policy that allows it, with a flag the caseworker sees', async () => {
    const sc = await unitStating({ availableFrom: '2026-11-25' });
    const result = await outcome(sc, { ...DEFAULT_POLICY, version: 'ahead-7', moveInWithinDays: 7 });
    expect(result.unitId).toBe(sc.units[0]);
    expect(result.flags.map((f) => f.code)).toContain('move_in_date_ahead');
    const board = await sc.as((s) => getBoard(s));
    expect(board.proposals.rows[0]!.flags.map((f) => f.code)).toContain('move_in_date_ahead');
  });

  it('does not propose a unit whose shortest lease is longer than the policy allows', async () => {
    const sc = await unitStating({ minLeaseMonths: 24 });
    const result = await outcome(sc);
    expect(result.unitId).toBeNull();
    expect(result.rejections).toEqual({ lease_term: 1 });
  });

  it('proposes a unit with a twelve-month minimum, flags it, and shows both facts on the placement', async () => {
    const sc = await unitStating({ availableFrom: '2026-11-01', minLeaseMonths: 12 });
    const result = await outcome(sc);
    expect(result.unitId).toBe(sc.units[0]);
    expect(result.flags.map((f) => f.code)).toContain('minimum_lease_stated');
    const placement = await sc.as((s) => placeHold(s, { caseId: sc.cases[0]!, unitId: sc.units[0]! }, DEFAULT_PLACEMENT_POLICY, NOW));
    const view = (await sc.as((s) => getPlacementView(s, placement.id)))!;
    expect(view.unit).toMatchObject({ availableFrom: '2026-11-01', minLeaseMonths: 12 });
  });

  it('refuses a hold when the move-in date or the lease has changed since the run so that the unit no longer fits', async () => {
    for (const change of [`available_from = '2027-02-01'`, 'min_lease_months = 36']) {
      const sc = await unitStating({});
      await sc.match();
      await pool.query(`UPDATE units SET ${change} WHERE id = $1`, [sc.units[0]]);
      await expect(sc.as((s) => placeHold(s, { caseId: sc.cases[0]!, unitId: sc.units[0]! }, DEFAULT_PLACEMENT_POLICY, NOW)))
        .rejects.toThrow(/no longer fits this household/);
      expect(await sc.unitStatus(sc.units[0]!)).toBe('available');
    }
  });

  // The test disasters count their days in America/Chicago and were declared on 2026-11-01.
  it('counts the day of the run where the disaster is: in the evening there, tomorrow has not come', async () => {
    const evening = new Date('2026-11-22T02:00:00Z'); // 8 pm on 21 November in the disaster's zone
    const sc = await unitStating({ availableFrom: '2026-11-22' });
    const { runId, run } = await sc.as((s) => runAndRecordMatch(s, DEFAULT_POLICY, evening));
    expect(run.outcomes[0]).toMatchObject({ unitId: null, rejections: { move_in_date: 1 } });
    // The run keeps the calendar it counted by.
    const stored = await pool.query('SELECT inputs FROM match_runs WHERE id = $1', [runId]);
    expect(stored.rows[0].inputs.disaster).toEqual(CALENDAR);
    // After midnight there, the unit is proposed and can be held.
    const morning = new Date('2026-11-22T06:00:00Z');
    expect((await sc.as((s) => runAndRecordMatch(s, DEFAULT_POLICY, morning))).run.outcomes[0]!.unitId).toBe(sc.units[0]);
    await sc.as((s) => placeHold(s, { caseId: sc.cases[0]!, unitId: sc.units[0]! }, DEFAULT_PLACEMENT_POLICY, morning));
    expect(await sc.unitStatus(sc.units[0]!)).toBe('held');
  });

  it('refuses a hold in the evening on a unit that cannot be moved into until the next local day', async () => {
    const evening = new Date('2026-11-22T02:00:00Z');
    const sc = await unitStating({ availableFrom: '2026-11-21' });
    await sc.match(evening);
    await pool.query(`UPDATE units SET available_from = '2026-11-22' WHERE id = $1`, [sc.units[0]]);
    await expect(sc.as((s) => placeHold(s, { caseId: sc.cases[0]!, unitId: sc.units[0]! }, DEFAULT_PLACEMENT_POLICY, evening)))
      .rejects.toThrow(/Unit cannot be moved into until 2026-11-22/);
  });

  it('flags a minimum lease that could not end before assistance does, naming the day assistance ends', async () => {
    const sc = await unitStating({ minLeaseMonths: 18 });
    const result = await outcome(sc);
    expect(result.unitId).toBe(sc.units[0]);
    expect(result.flags.map((f) => f.code)).toEqual(expect.arrayContaining(['minimum_lease_stated', 'minimum_lease_past_assistance']));
    expect(result.flags.find((f) => f.code === 'minimum_lease_past_assistance')!.detail).toContain('declaration on 2026-11-01 end on 2028-05-01');
    const board = await sc.as((s) => getBoard(s));
    expect(board.proposals.rows[0]!.flags.map((f) => f.code)).toContain('minimum_lease_past_assistance');
    // Twelve months fits inside the eighteen.
    const fits = await unitStating({ minLeaseMonths: 12 });
    expect((await outcome(fits)).flags.map((f) => f.code)).not.toContain('minimum_lease_past_assistance');
  });

  it('a run stored before the settings existed did not look at either, and its proposal can still be held', async () => {
    const sc = await unitStating({ availableFrom: '2027-03-01', minLeaseMonths: 36 });
    const { moveInWithinDays: _d, maxMinLeaseMonths: _m, assistanceMonths: _a, ...old } = DEFAULT_POLICY;
    const result = await outcome(sc, { ...old, version: 'default-2026-11-23' });
    expect(result.unitId).toBe(sc.units[0]);
    await sc.as((s) => placeHold(s, { caseId: sc.cases[0]!, unitId: sc.units[0]! }, DEFAULT_PLACEMENT_POLICY, NOW));
    expect(await sc.unitStatus(sc.units[0]!)).toBe('held');
  });
});

describe('what the database refuses', () => {
  it('a unit and its open placement cannot be left disagreeing', async () => {
    const sc = await held();
    await expect(sc.as((s) => changeUnitStatus(s, sc.units[0]!, 'available', 'put back by hand'))).rejects.toThrow(/but a placement of it is held/);
    await expect(sc.as((s) => changeUnitStatus(s, sc.units[0]!, 'leased', 'leased by hand'))).rejects.toThrow(/but a placement of it is held/);
    expect(await sc.unitStatus(sc.units[0]!)).toBe('held');
    await expect(sc.as((s) => s.client.query(`UPDATE placements SET state = 'leased', leased_at = now() WHERE id = $1`, [sc.placement.id])))
      .rejects.toThrow(/is held but a placement of it is leased/);
    expect((await sc.as((s) => getPlacement(s, sc.placement.id)))!.state).toBe('held');
  });

  it('a unit cannot be held or leased with no placement saying for which household', async () => {
    const sc = await scene(1, 1);
    await expect(sc.as((s) => changeUnitStatus(s, sc.units[0]!, 'held', 'held by hand'))).rejects.toThrow(/is held and no placement says for which household/);
    expect(await sc.unitStatus(sc.units[0]!)).toBe('available');
    // Nor by the owner, nor by going around the function.
    await expect(pool.query(`UPDATE units SET status = 'leased' WHERE id = $1`, [sc.units[0]])).rejects.toThrow(/no placement says for which household/);
    expect(await sc.unitStatus(sc.units[0]!)).toBe('available');

    // Nor may a placement close and leave its unit set aside.
    const h = await held();
    await expect(pool.query(`UPDATE placements SET state = 'released', closed_at = now() WHERE id = $1`, [h.placement.id])).rejects.toThrow(/no placement says for which household/);
    expect((await h.as((s) => getPlacement(s, h.placement.id)))!.state).toBe('held');
  });

  it('one open placement for a unit, and one for a household', async () => {
    const sc = await held(3, 3);
    const copy = (caseId: string, unitId: string) => pool.query(
      `INSERT INTO placements (disaster_id, case_id, unit_id, run_id, held_at, expires_at, policy, created_by)
       VALUES ($1, $2, $3, $4, now(), now() + interval '1 hour', '{"version":"x"}', 'tester')`,
      [sc.disaster, caseId, unitId, sc.runId],
    );
    await expect(copy(sc.cases[0]!, sc.units[0]!)).rejects.toThrow(/placements_one_open_per/);
    // A pair no run proposed.
    await expect(copy(sc.cases[1]!, sc.units[2]!)).rejects.toThrow(/foreign key/);
  });

  it('a placement moves forward only, is never deleted, and keeps what it was made from', async () => {
    const sc = await held();
    await expect(sc.as((s) => s.client.query('UPDATE placements SET case_id = case_id WHERE id = $1', [sc.placement.id]))).rejects.toThrow(/permission denied/);
    await expect(sc.as((s) => s.client.query('DELETE FROM placements WHERE id = $1', [sc.placement.id]))).rejects.toThrow(/permission denied/);
    await expect(pool.query('DELETE FROM placements WHERE id = $1', [sc.placement.id])).rejects.toThrow(/append-only/);
    await expect(pool.query('UPDATE placements SET expires_at = expires_at - interval \'1 hour\' WHERE id = $1', [sc.placement.id])).rejects.toThrow(/changes only by being extended/);
    await expect(pool.query(`UPDATE placements SET state = 'ended', closed_at = now(), leased_at = now() WHERE id = $1`, [sc.placement.id])).rejects.toThrow(/cannot go from held to ended/);

    await sc.as((s) => releaseHold(s, sc.placement.id, 'done', hours(1)));
    await expect(pool.query(`UPDATE placements SET state = 'held', closed_at = NULL WHERE id = $1`, [sc.placement.id])).rejects.toThrow(/is closed \(released\) and cannot change/);
    await expect(pool.query('UPDATE placement_events SET reason = reason WHERE placement_id = $1', [sc.placement.id])).rejects.toThrow(/append-only/);
  });

  it('a placement in another disaster cannot be seen or changed', async () => {
    const mine = await held();
    const other = await scene(1, 1);
    expect(await other.as((s) => getPlacement(s, mine.placement.id))).toBeNull();
    expect(await other.as((s) => listPlacements(s))).toEqual([]);
    expect(await other.as((s) => listPlacementEvents(s, mine.placement.id))).toEqual([]);
    await expect(other.as((s) => releaseHold(s, mine.placement.id, 'not mine', NOW))).rejects.toThrow(/not in this disaster/);
    expect(await other.as((s) => expireHolds(s, hours(1000)))).toEqual([]);
    expect((await mine.as((s) => getPlacement(s, mine.placement.id)))!.state).toBe('held');
  });

  it('a match run proposes a unit to one household only', async () => {
    const sc = await held();
    await sc.as((s) => registerHousehold(s, {
      caseId: 'case-late', householdSize: 3, requiredAccessibility: [], pets: [], anchors: [], priorityTier: 1, registeredAt: NOW,
    }));
    await expect(pool.query(
      `INSERT INTO match_results (disaster_id, run_id, case_id, unit_id, outcome, explanation) VALUES ($1, $2, 'case-late', $3, 'proposed', '{}')`,
      [sc.disaster, sc.runId, sc.units[0]],
    )).rejects.toThrow(/match_results_one_household_per_unit/);
  });
});
