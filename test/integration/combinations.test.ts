import path from 'node:path';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate } from '../../src/db/migrate.js';
import { DEFAULT_POLICY, type MatchingPolicy } from '../../src/domain/policy.js';
import type { UnitStatus } from '../../src/domain/types.js';
import { matchAfterExpiry } from '../../src/placement/match.js';
import {
  allowPairAgain,
  closeHousehold,
  confirmLease,
  declineHold,
  endLease,
  expireHolds,
  extendHold,
  placeHold,
  PlacementRefused,
  releaseHold,
  reopenHousehold,
  type Decliner,
  type PlacementState,
} from '../../src/placement/placements.js';
import { DEFAULT_PLACEMENT_POLICY, type PlacementPolicy } from '../../src/placement/policy.js';
import {
  changeUnitStatus,
  createDataSource,
  createDisaster,
  loadDeclinedPairs,
  loadHouseholdsLeftOut,
  recordVacancyConfirmation,
  registerHousehold,
  registerUnit,
  runAndRecordMatch,
  withDisaster,
  type DisasterSession,
} from '../../src/registry/repository.js';
import { CALENDAR, dropTestDatabase } from '../support/database.js';

/**
 * The life of a placement, every sequence of actions up to four long, from a
 * fresh proposal, checked after every step against a model written from the
 * table in src/placement/README.md.
 *
 * Two households and two units. H1 (tier 1) lives by U1 and H2 (tier 2) by U2,
 * so a fresh run proposes U1 to H1 and U2 to H2. Every action is a caseworker's
 * act on H1 (or on the unit of H1's latest placement); H2 shows what the next
 * match does with whatever H1 gives up.
 *
 * How it is run. Each sequence of accepted actions up to three long is
 * replayed in a disaster of its own, every step committed. From there each of
 * the fifteen actions is tried as the next step inside a transaction that is
 * rolled back, and checked: whether it was accepted or refused, the unit and
 * placement agreeing (the deferred check is forced with SET CONSTRAINTS ALL
 * IMMEDIATE), the household's waiting or closed state, the pairs matching must
 * not propose, and what the next match run (tried too, and rolled back)
 * proposes. A refused action is checked to change nothing at all, so a
 * sequence with a refused step in it reaches the same state as the same
 * sequence without that step, which is run.
 */
const ADMIN_URL = process.env['DATABASE_URL'] ?? 'postgres://dlth:dlth_local_only@localhost:54417/dlth';
const T0 = new Date('2026-11-21T12:00:00Z');
const MINUTE = 60_000;
const HOUR = 3_600_000;
const dbName = `dlth_test_combinations_${Date.now()}`;
const BOX = { minLat: 34, maxLat: 36, minLon: -91, maxLon: -89 };
/** Vacancy kept fresh through every clock a sequence reaches, so the rules under test are the placement's own. */
const MATCHING: MatchingPolicy = { ...DEFAULT_POLICY, version: 'combinations-lifecycle', vacancyMaxAgeHours: 24 * 365 };
const TIGHT: PlacementPolicy = { version: 'combinations-tight', holdHours: 1, extensionHours: 1, maxExtensions: 1, maxUnansweredHolds: 1 };

let admin: pg.Pool;
let pool: pg.Pool;
let sourceId: string;
let disasters = 0;

beforeAll(async () => {
  admin = new pg.Pool({ connectionString: ADMIN_URL });
  await admin.query(`CREATE DATABASE ${dbName}`);
  const url = new URL(ADMIN_URL);
  url.pathname = `/${dbName}`;
  pool = new pg.Pool({ connectionString: url.toString(), max: 12 });
  await migrate(pool, path.resolve(import.meta.dirname, '../../db/migrations'));
  sourceId = await createDataSource(pool, { name: 'synthetic-combinations', kind: 'synthetic', sourceClass: 'rental_data_api' });
});

afterAll(async () => {
  await pool?.end();
  await dropTestDatabase(admin, dbName);
  await admin?.end();
});

// ---------------------------------------------------------------------------
// The model

const ACTIONS = [
  'hold', 'extend', 'release', 'decline:household', 'decline:landlord', 'decline:fema', 'lease',
  'end lease:still needs housing', 'end lease:housed', 'time runs out', 'expire', 'allow again', 'close household', 'reopen household',
  'withdraw unit', 'match',
] as const;
type Action = (typeof ACTIONS)[number];
type UnitName = 'U1' | 'U2';
type CaseName = 'H1' | 'H2';
const UNITS: UnitName[] = ['U1', 'U2'];
const CASES: CaseName[] = ['H1', 'H2'];

interface ModelPlacement {
  unit: UnitName;
  state: PlacementState;
  extensions: number;
  expiresAt: number;
  declinedBy: Decliner | null;
  cleared: boolean;
}

interface Model {
  clock: number;
  unit: Record<UnitName, UnitStatus>;
  closed: Record<CaseName, boolean>;
  /** H1's placements, oldest first. */
  placements: ModelPlacement[];
  /** The newest run's proposals, for the households in it. */
  newest: Map<CaseName, UnitName | null>;
}

const clone = (m: Model): Model => ({
  clock: m.clock, unit: { ...m.unit }, closed: { ...m.closed }, placements: m.placements.map((p) => ({ ...p })), newest: new Map(m.newest),
});
const latest = (m: Model) => m.placements.at(-1);
const open = (m: Model) => m.placements.find((p) => p.state === 'held' || p.state === 'leased');

/** Why matching must not propose H1 a unit, if it must not: README, "What matching does with placements". */
function excluded(m: Model, unit: UnitName, policy: PlacementPolicy): 'declined' | 'unanswered' | null {
  const counting = m.placements.filter((p) => p.unit === unit && !p.cleared);
  if (counting.some((p) => p.state === 'declined')) return 'declined';
  return counting.filter((p) => p.state === 'expired').length >= policy.maxUnansweredHolds ? 'unanswered' : null;
}

function waiting(m: Model, c: CaseName): boolean {
  return !m.closed[c] && !(c === 'H1' && open(m));
}

/** What a match run proposes: strict priority (H1 before H2) on who, then the nearest arrangement. */
function expectedRun(m: Model, policy: PlacementPolicy): Map<CaseName, UnitName | null> {
  const cases = CASES.filter((c) => waiting(m, c));
  const free = UNITS.filter((u) => m.unit[u] === 'available');
  const may = (c: CaseName, u: UnitName) => c === 'H2' || excluded(m, u, policy) === null;
  const far = (c: CaseName, u: UnitName) => (c === 'H1') === (u === 'U1') ? 1 : 20;
  const found: { best: { placed: string; cost: number; pick: (UnitName | null)[] } | null } = { best: null };
  const options = (c: CaseName) => [null, ...free.filter((u) => may(c, u))];
  const tryPick = (pick: (UnitName | null)[]) => {
    const used = pick.filter((u) => u !== null);
    if (new Set(used).size !== used.length) return;
    // Who first, by priority: a household ahead placed beats any placing of those behind it.
    const placed = pick.map((u) => (u === null ? '0' : '1')).join('');
    const cost = pick.reduce((sum, u, i) => sum + (u === null ? 0 : far(cases[i]!, u)), 0);
    const best = found.best;
    if (!best || placed > best.placed || (placed === best.placed && cost < best.cost)) found.best = { placed, cost, pick };
  };
  if (cases.length === 0) tryPick([]);
  else if (cases.length === 1) for (const a of options(cases[0]!)) tryPick([a]);
  else for (const a of options(cases[0]!)) for (const b of options(cases[1]!)) tryPick([a, b]);
  return new Map(cases.map((c, i) => [c, found.best!.pick[i]!]));
}

/** Ends, in the model, a hold whose time is up: what matchAfterExpiry does before a run. */
function expireDue(m: Model): void {
  const o = open(m);
  if (o?.state === 'held' && o.expiresAt <= m.clock) {
    o.state = 'expired';
    m.unit[o.unit] = 'available';
  }
}

/** Applies an action to the model. Returns false when the action must be refused, leaving the model as it was. */
function step(m: Model, action: Action, policy: PlacementPolicy): boolean {
  const last = latest(m);
  const held = last?.state === 'held' ? last : undefined;
  switch (action) {
    case 'hold': {
      const unit = m.newest.get('H1');
      if (!unit || m.closed.H1 || open(m) || excluded(m, unit, policy) !== null || m.unit[unit] !== 'available') return false;
      m.unit[unit] = 'held';
      m.placements.push({ unit, state: 'held', extensions: 0, expiresAt: m.clock + policy.holdHours * HOUR, declinedBy: null, cleared: false });
      return true;
    }
    case 'extend':
      if (!held || held.extensions >= policy.maxExtensions) return false;
      held.extensions += 1;
      held.expiresAt = Math.max(held.expiresAt, m.clock) + policy.extensionHours * HOUR;
      return true;
    case 'release':
    case 'decline:household':
    case 'decline:landlord':
    case 'decline:fema':
      if (!held) return false;
      held.state = action === 'release' ? 'released' : 'declined';
      held.declinedBy = action === 'release' ? null : (action.slice('decline:'.length) as Decliner);
      m.unit[held.unit] = 'available';
      return true;
    case 'lease':
      if (!held) return false;
      held.state = 'leased';
      m.unit[held.unit] = 'leased';
      return true;
    case 'end lease:still needs housing':
    case 'end lease:housed':
      if (last?.state !== 'leased') return false;
      last.state = 'ended';
      m.unit[last.unit] = 'available';
      if (action === 'end lease:housed') m.closed.H1 = true;
      return true;
    case 'time runs out':
      // The hold's time passes and nobody has ended it yet: no screen ran.
      if (!held) return false;
      m.clock = Math.max(m.clock, held.expiresAt + MINUTE);
      return true;
    case 'expire':
      // The clock moves to the moment the hold runs out, if it is not past it already, and the hold is ended.
      if (!held) return false;
      m.clock = Math.max(m.clock, held.expiresAt);
      held.state = 'expired';
      m.unit[held.unit] = 'available';
      return true;
    case 'allow again': {
      const target = [...m.placements].reverse().find((p) => p.state === 'declined' || p.state === 'expired');
      if (!target) return false;
      const pair = m.placements.filter((p) => p.unit === target.unit && (p.state === 'declined' || p.state === 'expired') && !p.cleared);
      if (pair.length === 0) return false;
      for (const p of pair) p.cleared = true;
      return true;
    }
    case 'close household':
      if (m.closed.H1 || open(m)) return false;
      m.closed.H1 = true;
      return true;
    case 'reopen household':
      if (!m.closed.H1) return false;
      m.closed.H1 = false;
      return true;
    case 'withdraw unit': {
      const unit = last?.unit ?? 'U1';
      if (m.unit[unit] === 'withdrawn') return false;
      m.unit[unit] = 'withdrawn';
      const o = open(m);
      if (o && o.unit === unit) o.state = 'unit_withdrawn';
      return true;
    }
    case 'match':
      expireDue(m);
      m.newest = expectedRun(m, policy);
      return true;
  }
}

// ---------------------------------------------------------------------------
// The system

interface World {
  disaster: string;
  ids: Record<UnitName, string>;
  cases: Record<CaseName, string>;
  name: Record<string, UnitName>;
}

/** A fresh disaster: the two units and two households, and a first match run proposing U1 to H1 and U2 to H2. */
async function freshWorld(): Promise<World> {
  disasters += 1;
  const disaster = await createDisaster(pool, { declarationNumber: `DR-COMBO-${disasters}`, name: `Synthetic combinations ${disasters}`, declaredArea: BOX, commutePerimeter: BOX, ...CALENDAR });
  const cases = { H1: `SYN-2026-${String(disasters).padStart(5, '0')}1`, H2: `SYN-2026-${String(disasters).padStart(5, '0')}2` };
  const ids = await withDisaster(pool, disaster, 'caseworker-combo', async (s) => {
    const out = {} as Record<UnitName, string>;
    for (const [n, lat] of [['U1', 35.01], ['U2', 35.2]] as const) {
      const { id } = await registerUnit(s, {
        sourceId, sourceRef: `${disasters}-${n}`, addressText: `${n} Synthetic Street`, location: { lat, lon: -90 },
        bedrooms: 2, monthlyRentCents: 150_000, fmrCents: 150_000, petsAllowed: [], accessibility: {}, programFit: 'direct_lease', rentApprovalGranted: 'none',
      });
      await recordVacancyConfirmation(s, { unitId: id, stillVacant: true, channel: 'portal', confirmedAt: new Date(T0.getTime() - 6 * HOUR) });
      out[n] = id;
    }
    for (const [c, lat, tier] of [['H1', 35.0, 1], ['H2', 35.21, 2]] as const) {
      await registerHousehold(s, {
        caseId: cases[c], householdSize: 3, requiredAccessibility: [], pets: [], anchors: [{ kind: 'work', location: { lat, lon: -90 } }],
        priorityTier: tier, registeredAt: new Date('2026-11-01T00:00:00Z'),
      });
    }
    return out;
  });
  const { run } = await withDisaster(pool, disaster, 'caseworker-combo', (s) => runAndRecordMatch(s, MATCHING, T0));
  const world: World = { disaster, ids, cases, name: { [ids.U1]: 'U1', [ids.U2]: 'U2' } };
  expect(run.outcomes.map((o) => [o.caseId, o.unitId])).toEqual([[cases.H1, ids.U1], [cases.H2, ids.U2]]);
  return world;
}

function freshModel(): Model {
  return { clock: T0.getTime(), unit: { U1: 'available', U2: 'available' }, closed: { H1: false, H2: false }, placements: [], newest: new Map([['H1', 'U1'], ['H2', 'U2']]) };
}

/** A transaction as the application, the way withDisaster opens one, that is always rolled back. */
async function rolledBack<T>(disaster: string, work: (s: DisasterSession) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SET LOCAL ROLE dlth_app');
    await client.query("SELECT set_config('app.disaster_id', $1, true)", [disaster]);
    return await work({ client, disasterId: disaster, actor: 'caseworker-combo' });
  } finally {
    await client.query('ROLLBACK').catch(() => undefined);
    client.release();
  }
}

async function h1Placements(s: DisasterSession, w: World) {
  const rows = await s.client.query<{ id: string; unit_id: string; state: PlacementState; extensions: number; expires_at: Date; declined_by: Decliner | null; cleared: boolean }>(
    `SELECT p.id, p.unit_id, p.state, p.extensions, p.expires_at, p.declined_by,
            EXISTS (SELECT FROM placement_clearances c WHERE c.placement_id = p.id) AS cleared
       FROM placements p WHERE p.case_id = $1 ORDER BY p.held_at, p.id`,
    [w.cases.H1],
  );
  return rows.rows;
}

/** Does one action to the real system, as the screen would. */
async function act(s: DisasterSession, w: World, action: Action, now: Date, policy: PlacementPolicy): Promise<void> {
  const mine = await h1Placements(s, w);
  const last = mine.at(-1);
  const lastId = last?.id ?? randomUUID();
  switch (action) {
    case 'hold': {
      const newest = await s.client.query<{ unit_id: string | null }>(
        `SELECT r.unit_id FROM match_results r WHERE r.run_id = (SELECT id FROM match_runs ORDER BY created_at DESC, id DESC LIMIT 1) AND r.case_id = $1`, [w.cases.H1]);
      // The unit the caseworker sees proposed, or the one first proposed if the newest run proposes none.
      await placeHold(s, { caseId: w.cases.H1, unitId: newest.rows[0]?.unit_id ?? w.ids.U1 }, policy, now);
      return;
    }
    case 'extend': await extendHold(s, lastId, 'household asked for more time', now); return;
    case 'release': await releaseHold(s, lastId, 'held by mistake', now); return;
    case 'decline:household':
    case 'decline:landlord':
    case 'decline:fema':
      await declineHold(s, lastId, action.slice('decline:'.length) as Decliner, 'said no', now);
      return;
    case 'lease': await confirmLease(s, lastId, 'lease signed', now); return;
    case 'end lease:still needs housing':
    case 'end lease:housed':
      await endLease(s, lastId, { reason: 'lease over', householdStillNeedsHousing: action === 'end lease:still needs housing' }, now);
      return;
    case 'time runs out':
      // Nothing is done to the system: only its clock, which the next step is given, moves on.
      if (last?.state !== 'held') throw new PlacementRefused('no hold to run out');
      return;
    case 'expire': {
      const held = last?.state === 'held' ? last : undefined;
      const expired = await expireHolds(s, held ? new Date(Math.max(now.getTime(), held.expires_at.getTime())) : now);
      if (expired.length === 0) throw new PlacementRefused('nothing to expire');
      return;
    }
    case 'allow again': {
      const target = [...mine].reverse().find((p) => p.state === 'declined' || p.state === 'expired');
      await allowPairAgain(s, target?.id ?? lastId, 'decline recorded by mistake', now);
      return;
    }
    case 'close household': await closeHousehold(s, w.cases.H1, 'moved in with family', now); return;
    case 'reopen household': await reopenHousehold(s, w.cases.H1, 'needs housing again'); return;
    case 'withdraw unit': {
      const unitId = last?.unit_id ?? w.ids.U1;
      const status = await s.client.query<{ status: UnitStatus }>('SELECT status FROM units WHERE id = $1', [unitId]);
      // The registry refuses withdrawn to withdrawn with a plain error; the screen does not offer it.
      if (status.rows[0]!.status === 'withdrawn') throw new PlacementRefused('already withdrawn');
      await changeUnitStatus(s, unitId, 'withdrawn', 'landlord rented it elsewhere');
      return;
    }
    case 'match': await matchAfterExpiry(s, MATCHING, now); return;
  }
}

/** Everything a step could change. */
async function fingerprint(s: DisasterSession): Promise<string> {
  const q = async (sql: string) => JSON.stringify((await s.client.query(sql)).rows);
  return [
    await q('SELECT id, status, unanswered_gone_at FROM units ORDER BY id'),
    await q('SELECT * FROM placements ORDER BY id'),
    await q('SELECT case_id, closed_at, closed_reason FROM households ORDER BY case_id'),
    await q('SELECT placement_id FROM placement_clearances ORDER BY placement_id'),
    await q('SELECT (SELECT count(*) FROM placement_events) AS events, (SELECT count(*) FROM audit_log) AS audit, (SELECT count(*) FROM unit_status_events) AS statuses, (SELECT count(*) FROM match_runs) AS runs'),
  ].join('\n');
}

/** The system against the model, after a step. */
async function compare(s: DisasterSession, w: World, m: Model, policy: PlacementPolicy, at: string): Promise<void> {
  // A unit and its open placement agree: the deferred check, made now.
  await s.client.query('SET CONSTRAINTS ALL IMMEDIATE');
  await s.client.query('SET CONSTRAINTS ALL DEFERRED');

  const units = await s.client.query<{ id: string; status: UnitStatus }>('SELECT id, status FROM units');
  expect(Object.fromEntries(units.rows.map((u) => [w.name[u.id], u.status])), `${at}: unit status`).toEqual(m.unit);
  const mine = await h1Placements(s, w);
  expect(mine.map((p) => ({
    unit: w.name[p.unit_id], state: p.state, extensions: p.extensions, expiresAt: p.expires_at.getTime(), declinedBy: p.declined_by, cleared: p.cleared,
  })), `${at}: H1's placements`).toEqual(m.placements);
  const households = await s.client.query<{ case_id: string; closed: boolean }>('SELECT case_id, closed_at IS NOT NULL AS closed FROM households');
  expect(Object.fromEntries(households.rows.map((h) => [h.case_id === w.cases.H1 ? 'H1' : 'H2', h.closed])), `${at}: closed`).toEqual(m.closed);

  // Who the next run leaves out, and why; and the pairs it must not propose.
  const o = open(m);
  const leftOut = m.closed.H1 ? [{ caseId: w.cases.H1, why: 'closed' }] : o ? [{ caseId: w.cases.H1, why: o.state }] : [];
  expect(await loadHouseholdsLeftOut(s), `${at}: households left out`).toEqual(leftOut);
  const pairs = UNITS.flatMap((u) => {
    const why = excluded(m, u, policy);
    return why ? [{ caseId: w.cases.H1, unitId: w.ids[u], why }] : [];
  }).sort((a, b) => (a.unitId < b.unitId ? -1 : 1));
  expect(await loadDeclinedPairs(s), `${at}: pairs not to propose`).toEqual(pairs);

  // What the next match run would propose: holds whose time is up are ended first.
  const later = clone(m);
  later.clock += MINUTE;
  expireDue(later);
  await s.client.query('SAVEPOINT next_run');
  const { run } = await matchAfterExpiry(s, MATCHING, new Date(later.clock));
  const want = expectedRun(later, policy);
  expect(new Map(run.outcomes.map((x) => [x.caseId === w.cases.H1 ? 'H1' : 'H2', x.unitId === null ? null : w.name[x.unitId]!])), `${at}: next run`).toEqual(want);
  // Each pair not to propose fails its own check in the run, whatever else the unit fails.
  const h1 = run.outcomes.find((x) => x.caseId === w.cases.H1);
  if (h1) {
    for (const [code, why] of [['not_declined', 'declined'], ['not_left_unanswered', 'unanswered']] as const) {
      expect(h1.rejections[code] ?? 0, `${at}: next run says why (${code})`).toBe(UNITS.filter((u) => excluded(later, u, policy) === why).length);
    }
  }
  await s.client.query('ROLLBACK TO SAVEPOINT next_run');
}

interface Node {
  path: Action[];
}

const describePath = (p: readonly Action[]) => (p.length === 0 ? '(fresh proposal)' : p.join(' > '));

/**
 * Replays `path` in a fresh disaster, committing each step, then tries every
 * action as the next step and checks it. Returns the actions accepted.
 */
async function explore(node: Node, policy: PlacementPolicy, counts: { tried: number; accepted: number; refused: number }): Promise<Action[]> {
  const w = await freshWorld();
  const m = freshModel();
  for (const a of node.path) {
    m.clock += MINUTE;
    const now = new Date(m.clock);
    expect(step(m, a, policy), `replay ${describePath(node.path)}`).toBe(true);
    await withDisaster(pool, w.disaster, 'caseworker-combo', (s) => act(s, w, a, now, policy));
  }
  const accepted: Action[] = [];
  for (const a of ACTIONS) {
    const at = `${describePath([...node.path, a])}`;
    const next = clone(m);
    next.clock += MINUTE;
    const now = new Date(next.clock);
    const allowed = step(next, a, policy);
    await rolledBack(w.disaster, async (s) => {
      const before = await fingerprint(s);
      await s.client.query('SAVEPOINT step');
      let refusal: unknown = null;
      try {
        await act(s, w, a, now, policy);
      } catch (error) {
        refusal = error;
      }
      if (refusal !== null && !(refusal instanceof PlacementRefused)) throw new Error(`${at}: failed with an error that is not a refusal: ${refusal instanceof Error ? refusal.message : JSON.stringify(refusal)}`, { cause: refusal });
      expect(refusal === null, `${at}: accepted (model says ${allowed ? 'accept' : 'refuse'}; system said ${refusal === null ? 'yes' : (refusal as Error).message})`).toBe(allowed);
      if (refusal !== null) {
        // Refused: nothing at all changed, not even before the refusal was found.
        expect(await fingerprint(s), `${at}: a refused action changed something`).toBe(before);
        await compare(s, w, m, policy, at);
      } else {
        await compare(s, w, next, policy, at);
      }
    });
    counts.tried++;
    if (allowed) {
      counts.accepted++;
      accepted.push(a);
    } else counts.refused++;
  }
  return accepted;
}

async function sweep(policy: PlacementPolicy, depth: number, concurrency: number) {
  const counts = { tried: 0, accepted: 0, refused: 0, disasters: 0 };
  let level: Node[] = [{ path: [] }];
  for (let d = 0; d < depth; d++) {
    const nextLevel: Node[] = [];
    let i = 0;
    const worker = async () => {
      while (i < level.length) {
        const node = level[i++]!;
        counts.disasters++;
        const accepted = await explore(node, policy, counts);
        if (d + 1 < depth) for (const a of accepted) nextLevel.push({ path: [...node.path, a] });
      }
    };
    await Promise.all(Array.from({ length: concurrency }, worker));
    // A stable order, whatever order the workers finished in.
    level = nextLevel.sort((a, b) => (a.path.join('>') < b.path.join('>') ? -1 : 1));
  }
  return counts;
}

/** Four by default; COMBINATIONS_DEPTH=5 runs every sequence of five (about 90 s on a laptop). */
const DEPTH = Number(process.env['COMBINATIONS_DEPTH'] ?? 4);
const allSequences = (n: number) => Array.from({ length: n }, (_, k) => ACTIONS.length ** (k + 1)).reduce((a, b) => a + b, 0);

describe(`every sequence of placement actions up to ${DEPTH} long, from a fresh proposal`, { timeout: 900_000 }, () => {
  for (const policy of [DEFAULT_PLACEMENT_POLICY, TIGHT]) {
    it(`under ${policy.version} (hold ${policy.holdHours} h, ${policy.maxExtensions} extension(s), ${policy.maxUnansweredHolds} unanswered hold(s))`, async () => {
      const started = Date.now();
      const counts = await sweep(policy, DEPTH, 8);
      console.info(
        `${policy.version}: ${allSequences(DEPTH)} sequences of up to ${DEPTH} actions; ${counts.tried} run directly ` +
        `(${counts.accepted} accepted last steps, ${counts.refused} refused), the rest reduced to those by refusals that changed nothing; ` +
        `${counts.disasters} disasters; ${((Date.now() - started) / 1000).toFixed(1)} s`,
      );
    });
  }
});
