import { z } from 'zod';
import type { MatchingPolicy } from '../../domain/policy.js';
import type { Address } from '../../intake/canonical.js';
import type { GeocodeResult } from '../../intake/geocoding/geocoder.js';
import { registerHousehold, type DisasterSession, type MatchTools } from '../../registry/repository.js';
import { messagePage, type PageContext } from '../../review/screen/pages.js';
import { caseIdForRef, getBoard, getFamilyWork, getHomeView, getHouseholdView, getPlacementView } from '../board.js';
import { assignHousehold, listFamilies } from '../caseload.js';
import { listAlerts, markAlertsSeen, startWatch, stopWatch, unseenAlertCount } from '../watch.js';
import { alertsPage, homePage, myFamiliesPage } from './family.js';
import { matchAfterExpiry } from '../match.js';
import {
  allowPairAgain, closeHousehold, confirmLease, declineHold, DECLINERS, endLease, extendHold, placeHold, PlacementRefused, releaseHold, reopenHousehold,
  type Decliner,
} from '../placements.js';
import type { PlacementPolicy } from '../policy.js';
import { boardPage, holdPage, householdPage, PLACEMENT_NOTICES, type HoldAction, type HouseholdFormState, type PlacementNoticeKey } from './pages.js';
import { blankHouseholdForm, checkAnchorAreas, householdRequestFrom, householdValuesFrom, locateAnchors, registerHouseholdPage } from './register.js';

/**
 * The caseworker's addresses, and what each does. The server that owns the
 * session, the form checks and the role check hands a request here once all
 * three have passed (src/review/screen/server.ts).
 *
 * A household is named in an address by its random ref, never by its case ID.
 */

export interface PlacementEnv {
  ctx: PageContext;
  /** Drive times and school districts, for a matching policy that needs them. */
  tools: MatchTools;
  /** Reads, as the signed-in person. */
  session<T>(work: (s: DisasterSession) => Promise<T>): Promise<T>;
  /** Changes, as the signed-in person, with the session checked again in the same transaction. */
  change<T>(work: (s: DisasterSession) => Promise<T>): Promise<T>;
  /** Ends every hold that has run out and checks every watch, under the system's name and not the signed-in person's. */
  expire(): Promise<void>;
  now(): Date;
  matchingPolicy: MatchingPolicy;
  placementPolicy: PlacementPolicy;
  /** Turns the address of a place a household needs to stay near into a map location. Without it, places are given as coordinates. */
  geocode?: (address: Address) => Promise<GeocodeResult>;
}

/** What to answer. Null, where one is returned, means there is nothing at that address. */
export type Answer = { redirect: string } | { status: number; body: string };

const UUID = z.uuid();
const isId = (text: string | undefined): text is string => UUID.safeParse(text).success;

const HOLD_ACTIONS: readonly string[] = ['extend', 'release', 'decline', 'lease', 'end-lease', 'allow-again'] satisfies readonly HoldAction[];
const HOUSEHOLD_ACTIONS: readonly string[] = ['close', 'reopen', 'assign', 'watch', 'unwatch'];

/** Whether the screen's placement area covers this address. Decides which role a request needs. */
export function isPlacementArea(parts: readonly string[]): boolean {
  return parts[0] === 'placements' || parts[0] === 'households' || parts[0] === 'homes' || parts[0] === 'alerts';
}

/** Whether a form may be sent to this address. Asked before the form is read. */
export function isPlacementPost(parts: readonly string[]): boolean {
  if (parts[0] === 'placements') {
    if (parts.length === 2) return parts[1] === 'match' || parts[1] === 'hold';
    return parts.length === 3 && isId(parts[1]) && HOLD_ACTIONS.includes(parts[2]!);
  }
  if (parts[0] === 'alerts') return (parts.length === 2 && parts[1] === 'seen-all') || (parts.length === 3 && isId(parts[1]) && parts[2] === 'seen');
  if (parts[0] === 'households' && parts.length === 2) return parts[1] === 'new';
  return parts[0] === 'households' && parts.length === 3 && isId(parts[1]) && HOUSEHOLD_ACTIONS.includes(parts[2]!);
}

/** The pages a match may be run from and come back to. Anything else goes to All households. */
const MATCH_BACK = /^\/(households(\/[0-9a-f-]{36})?|homes\/[0-9a-f-]{36}\?for=[0-9a-f-]{36})$/;

const noticeFor = (given: string | null): PlacementNoticeKey | undefined =>
  given !== null && Object.hasOwn(PLACEMENT_NOTICES, given) ? (given as PlacementNoticeKey) : undefined;

async function board(env: PlacementEnv, status: number, state: { done?: PlacementNoticeKey; error?: string }): Promise<Answer> {
  await freshen(env);
  const now = env.now();
  return { status, body: boardPage(env.ctx, await env.session(getBoard), env.placementPolicy, now, state) };
}

/** Ends what has run out, checks the watches, and counts this person's unread alerts for the tab. */
async function freshen(env: PlacementEnv): Promise<void> {
  await env.expire();
  if (env.ctx.accountId) env.ctx.alerts = await env.session((s) => unseenAlertCount(s, env.ctx.accountId!));
}

async function families(env: PlacementEnv, message?: { kind: 'done' | 'alert'; text: string }): Promise<string> {
  await freshen(env);
  const [mine, nobody] = await env.session(async (s) => [env.ctx.accountId ? await listFamilies(s, env.ctx.accountId) : { total: 0, rows: [] }, await listFamilies(s, null)] as const);
  return myFamiliesPage(env.ctx, mine, nobody, env.now(), message);
}

async function familyPage(env: PlacementEnv, ref: string, status: number, state: HouseholdFormState): Promise<Answer | null> {
  const page = await env.session(async (s) => {
    const view = await getHouseholdView(s, ref);
    if (!view) return null;
    return householdPage(env.ctx, view, state, await getFamilyWork(s, view.caseId, env.matchingPolicy, env.now()));
  });
  return page === null ? null : { status, body: page };
}

export async function placementGet(env: PlacementEnv, parts: readonly string[], notice: string | null, forRef: string | null = null): Promise<Answer | null> {
  const done = noticeFor(notice);
  const doneMessage = done ? { kind: 'done' as const, text: PLACEMENT_NOTICES[done] } : undefined;
  if (parts.length === 1 && parts[0] === 'placements') return board(env, 200, done ? { done } : {});
  if (parts.length === 1 && parts[0] === 'households') return { status: 200, body: await families(env, doneMessage) };
  if (parts.length === 1 && parts[0] === 'alerts') {
    await freshen(env);
    const alerts = await env.session((s) => (env.ctx.accountId ? listAlerts(s, env.ctx.accountId) : Promise.resolve([])));
    return { status: 200, body: alertsPage(env.ctx, alerts, doneMessage) };
  }
  if (parts.length === 2 && parts[0] === 'households' && parts[1] === 'new') {
    return { status: 200, body: registerHouseholdPage(env.ctx, blankHouseholdForm(), { canGeocode: env.geocode !== undefined }) };
  }
  if (parts.length !== 2 || !isId(parts[1])) return null;
  const id = parts[1];
  // What has run out is ended before anything is shown, so no page offers a form for a hold that is over.
  await freshen(env);
  if (parts[0] === 'homes') {
    const view = await env.session((s) => getHomeView(s, id, forRef, env.matchingPolicy, env.now()));
    if (!view) return null;
    // Looking at a home a watch found for one of your families is reading that alert.
    const accountId = env.ctx.accountId;
    if (view.family && accountId) {
      const caseId = view.family.caseId;
      const read = await env.change((s) => markAlertsSeen(s, accountId, null, env.now(), { caseId, unitId: id }));
      if (read > 0) env.ctx.alerts = Math.max(0, (env.ctx.alerts ?? 0) - read);
    }
    return { status: 200, body: homePage(env.ctx, view, doneMessage) };
  }
  if (parts[0] === 'placements') {
    const view = await env.session((s) => getPlacementView(s, id));
    return view ? { status: 200, body: holdPage(env.ctx, view, env.now(), done ? { done } : {}) } : null;
  }
  if (parts[0] === 'households') return familyPage(env, id, 200, done ? { done } : {});
  return null;
}

/** Call only where isPlacementPost said yes. */
export async function placementPost(env: PlacementEnv, parts: readonly string[], form: URLSearchParams): Promise<Answer | null> {
  const reason = form.get('reason') ?? '';

  if (parts[0] === 'placements' && parts.length === 2) {
    try {
      if (parts[1] === 'match') {
        await env.expire();
        // A hold can run out between the line above and this one. Then it is ended here, under the name of whoever ran the match.
        await env.change((s) => matchAfterExpiry(s, env.matchingPolicy, env.now(), env.tools));
        // Back to the page the match was run from: a caseworker working one family stays with it.
        const back = form.get('back') ?? '';
        if (MATCH_BACK.test(back)) return { redirect: `${back}${back.includes('?') ? '&' : '?'}notice=matched` };
        return { redirect: '/placements?notice=matched' };
      }
      const household = form.get('household') ?? '';
      const unitId = form.get('unit') ?? '';
      if (!isId(household) || !isId(unitId)) throw new PlacementRefused('The form did not say which unit to hold for which household. Open the page again.');
      const placed = await env.change(async (s) => {
        const caseId = await caseIdForRef(s, household);
        if (caseId === null) throw new PlacementRefused('That household is not in this disaster.');
        return placeHold(s, { caseId, unitId }, env.placementPolicy, env.now());
      });
      return { redirect: `/placements/${placed.id}?notice=held` };
    } catch (error) {
      if (!(error instanceof PlacementRefused)) throw error;
      // A second click on the same Hold button: the first one held it. Show that hold, not a refusal that reads as if something went wrong.
      const household = form.get('household') ?? '';
      const unitId = form.get('unit') ?? '';
      if (parts[1] === 'hold' && isId(household) && isId(unitId)) {
        const same = await env.session(async (s) => (await s.client.query<{ id: string }>(
          `SELECT p.id FROM placements p JOIN households h ON h.case_id = p.case_id AND h.disaster_id = p.disaster_id
            WHERE h.ref = $1 AND p.unit_id = $2 AND p.state = 'held'`, [household, unitId])).rows[0]?.id);
        if (same) return { redirect: `/placements/${same}?notice=held` };
      }
      return board(env, 409, { error: error.message });
    }
  }

  if (parts[0] === 'households' && parts[1] === 'new') return registerPost(env, form);

  const id = parts[1]!;
  const action = parts[2]!;

  if (parts[0] === 'alerts') {
    const accountId = env.ctx.accountId;
    if (accountId) await env.change((s) => markAlertsSeen(s, accountId, parts[1] === 'seen-all' ? null : parts[1]!, env.now()));
    return { redirect: '/alerts?notice=read' };
  }

  if (parts[0] === 'households') {
    const kmText = form.get('km') ?? '';
    try {
      const done = await env.change(async (s): Promise<PlacementNoticeKey | null> => {
        const caseId = await caseIdForRef(s, id);
        if (caseId === null) return null;
        switch (action) {
          case 'close': await closeHousehold(s, caseId, reason, env.now()); return 'household-closed';
          case 'reopen': await reopenHousehold(s, caseId, reason); return 'household-reopened';
          case 'assign': {
            const to = form.get('to') ?? '';
            if (!isId(to)) throw new PlacementRefused('Choose who to give this family to.');
            await assignHousehold(s, caseId, to);
            return to === env.ctx.accountId ? 'taken-on' : 'assigned';
          }
          case 'watch':
            if (!env.ctx.accountId) throw new PlacementRefused('Only a signed-in caseworker can watch for homes.');
            await startWatch(s, { caseId, km: Number(kmText), accountId: env.ctx.accountId }, env.matchingPolicy, env.now());
            return 'watching';
          default:
            await stopWatch(s, caseId, 'Stopped by the caseworker.', env.now());
            return 'watch-stopped';
        }
      });
      if (!done) return null;
      // Taking a family on from the list goes back to the list.
      if (done === 'taken-on' && form.get('back') === 'list') return { redirect: '/households?notice=taken-on' };
      return { redirect: `/households/${id}?notice=${done}` };
    } catch (error) {
      if (!(error instanceof PlacementRefused)) throw error;
      await freshen(env);
      return familyPage(env, id, 409, { error: error.message, reason, km: kmText });
    }
  }

  const by = form.get('by') ?? '';
  const needs = form.get('needs') ?? '';
  const offer = form.get('offer') ?? '';
  try {
    const now = env.now();
    switch (action as HoldAction) {
      case 'extend':
        await env.change((s) => extendHold(s, id, reason, now));
        return { redirect: `/placements/${id}?notice=extended` };
      case 'release':
        await env.change((s) => releaseHold(s, id, reason, now));
        return { redirect: `/placements/${id}?notice=released` };
      case 'decline':
        if (!(DECLINERS as readonly string[]).includes(by)) throw new PlacementRefused('Choose who said no.');
        await env.change((s) => declineHold(s, id, by as Decliner, reason, now));
        return { redirect: `/placements/${id}?notice=declined` };
      case 'lease':
        await env.change((s) => confirmLease(s, id, reason, now));
        return { redirect: `/placements/${id}?notice=leased` };
      case 'end-lease':
        if (needs !== 'yes' && needs !== 'no') throw new PlacementRefused('Say whether the household still needs a unit.');
        if (offer !== 'yes' && offer !== 'no') throw new PlacementRefused('Say whether the unit can be offered to another household.');
        await env.change((s) => endLease(s, id, { reason, householdStillNeedsHousing: needs === 'yes', unitStillOffered: offer === 'yes' }, now));
        return { redirect: `/placements/${id}?notice=lease-ended` };
      case 'allow-again':
        await env.change((s) => allowPairAgain(s, id, reason, now));
        return { redirect: `/placements/${id}?notice=allowed` };
    }
  } catch (error) {
    if (!(error instanceof PlacementRefused)) throw error;
    // Nothing was changed. Show the page again with the reason and what was typed.
    const view = await env.session((s) => getPlacementView(s, id));
    if (!view) return { status: 404, body: messagePage(env.ctx, 'Not found', 'There is nothing at that address in this disaster.') };
    return { status: 409, body: holdPage(env.ctx, view, env.now(), { error: error.message, sent: action as HoldAction, reason, by, needs, offer }) };
  }
}

const duplicateMessage = (existing: string) =>
  `A household with case ID ${existing} is already registered in this disaster (case IDs are the same whatever the letter case). Find it on the placements page; do not register it twice.`;

/** Postgres: a row with this key is already there. */
const UNIQUE_VIOLATION = '23505';

/**
 * Registers a household from the caseworker's form. The case ID is checked
 * against the disaster first, so the usual answer to a second registration is
 * a plain refusal; two people registering the same case ID in the same instant
 * meet the database's key instead, and get the same refusal.
 */
async function registerPost(env: PlacementEnv, form: URLSearchParams): Promise<Answer> {
  const values = householdValuesFrom(form);
  const canGeocode = env.geocode !== undefined;
  const refuse = (state: { errors?: Record<string, string | undefined>; error?: string }): Answer =>
    ({ status: 409, body: registerHouseholdPage(env.ctx, values, { ...state, canGeocode }) });
  const checked = householdRequestFrom(values);
  if (!checked.ok) return refuse({ errors: checked.errors });
  const request = checked.request;
  const already = await env.session(async (s) =>
    (await s.client.query<{ case_id: string }>('SELECT case_id FROM households WHERE upper(btrim(case_id)) = upper($1)', [request.caseId])).rows[0]?.case_id);
  if (already !== undefined) return refuse({ errors: { caseId: duplicateMessage(already) } });
  // Looked up before the transaction, so no lock is held while the street data is read.
  const located = await locateAnchors(request.anchors, env.geocode ?? null);
  if (!located.ok) return refuse({ errors: located.errors });
  const outside = await env.session((s) => checkAnchorAreas(located.anchors, async (p) => {
    const row = await s.client.query<{ declared: boolean; commute: boolean }>(
      `SELECT ST_Covers(declared_area, ST_SetSRID(ST_MakePoint($2, $1), 4326)) AS declared,
              ST_Covers(commute_perimeter, ST_SetSRID(ST_MakePoint($2, $1), 4326)) AS commute
       FROM disasters WHERE id = $3`, [p.lat, p.lon, s.disasterId]);
    return { insideDeclaredArea: row.rows[0]?.declared ?? false, insideCommutePerimeter: row.rows[0]?.commute ?? false };
  }));
  if (Object.keys(outside).length > 0) return refuse({ errors: outside });
  try {
    const ref = await env.change(async (s) => {
      await registerHousehold(s, {
        caseId: request.caseId,
        householdSize: request.householdSize,
        requiredAccessibility: request.requiredAccessibility,
        pets: request.pets,
        anchors: located.anchors.map(({ kind, location }) => ({ kind, location })),
        priorityTier: request.priorityTier,
        registeredAt: env.now(),
      });
      // The caseworker who registers a family works it, unless they give it to someone else.
      if (env.ctx.accountId) await assignHousehold(s, request.caseId, env.ctx.accountId);
      const row = await s.client.query<{ ref: string }>('SELECT ref FROM households WHERE case_id = $1', [request.caseId]);
      return row.rows[0]!.ref;
    });
    return { redirect: `/households/${ref}?notice=household-registered` };
  } catch (error) {
    if ((error as { code?: string }).code !== UNIQUE_VIOLATION) throw error;
    return refuse({ errors: { caseId: duplicateMessage(request.caseId) } });
  }
}
