import type pg from 'pg';
import { z } from 'zod';
import type { CountyBoundaries, Piece } from './boundaries.js';
import type { HudFmrArea } from './county-file.js';
import type { FmrRelease } from './release.js';

/**
 * Loads HUD's published Fair Market Rents for one disaster.
 *
 * What gets loaded: every rent area that has a county touching the disaster's
 * commute perimeter. Each is loaded whole, including counties outside the
 * perimeter and in other states, with its outline drawn from county outlines.
 *
 * With town and city outlines loaded (scripts/fmr/load-boundaries.sh), every
 * area that has a town touching the perimeter is loaded too, drawn from its
 * towns; a piece of a county the release ties to a city is drawn as the county
 * inside the city, and the rest of that county as the county outside it; and a
 * territory HUD gives one row is drawn from every county Census data has for it.
 *
 * What does not get loaded, and is written into the load record instead:
 * - areas the release says this file's rents are not in force for
 * - without town outlines, areas in states where HUD builds areas from towns
 *   (the six New England states), and a town the outlines do not hold
 * - areas that include a piece of a county, or a code that is not a county,
 *   that the release does not say how to draw
 *
 * A unit in a place that was not loaded finds no rent area and is rejected by
 * intake. That is the intended result: no rent limit is better than a wrong one.
 */

export interface NotLoaded {
  what: string;
  reason: string;
}

export interface FmrLoadPlan {
  toLoad: HudFmrArea[];
  /** How each area to load is drawn, by HUD area code. */
  pieces: Map<string, Piece[]>;
  notLoaded: NotLoaded[];
}

const TOWN_STATE = 'HUD builds rent areas from towns in this state, and the town outlines are not loaded (scripts/fmr/load-boundaries.sh).';

/**
 * Decides what to load. Touches nothing: it is given the areas read from the
 * HUD file, the release, the counties that touch the perimeter, and every
 * county the boundary data knows.
 *
 * Throws when the release, the HUD file and the boundary data do not agree
 * with each other, because then none of them can be trusted for this load.
 */
export function planFmrLoad(input: {
  areas: readonly HudFmrArea[];
  release: FmrRelease;
  perimeterCounties: readonly string[];
  knownCounties: ReadonlySet<string>;
  /** Present when the boundary data holds towns and cities as well as counties. */
  subCounty?: { perimeterTowns: readonly string[]; knownTowns: ReadonlySet<string>; knownPlaces: ReadonlySet<string> };
}): FmrLoadPlan {
  const { areas, release, knownCounties } = input;
  const byCode = new Map(areas.map((area) => [area.hudAreaCode, area]));
  const areaOfCounty = new Map<string, HudFmrArea>();
  const areaOfTown = new Map<string, HudFmrArea>();
  const townStates = new Set<string>();
  for (const area of areas) {
    for (const part of area.parts) {
      if (part.subdivisionFips === null) areaOfCounty.set(part.countyFips, area);
      else {
        townStates.add(part.countyFips.slice(0, 2));
        areaOfTown.set(part.countyFips + part.subdivisionFips, area);
      }
    }
  }
  const sub = input.subCounty;

  const pieces = new Map(release.countyParts.map((c) => [c.code, c]));
  const splitCounties = new Map(release.countyParts.map((c) => [c.partOf, c]));
  const notCounties = new Map(release.noCountyBoundary.map((c) => [c.code, c]));

  const disagreements: string[] = [];
  for (const held of release.notInEffect) {
    const area = byCode.get(held.hudAreaCode);
    if (!area) disagreements.push(`the release holds back area ${held.hudAreaCode}, which is not in the HUD file`);
    else if (area.name !== held.name) disagreements.push(`the release calls ${held.hudAreaCode} "${held.name}", the HUD file calls it "${area.name}"`);
  }
  for (const code of [...pieces.keys(), ...notCounties.keys(), ...splitCounties.keys()]) {
    if (!areaOfCounty.has(code)) disagreements.push(`the release names county code ${code}, which is not a whole-county row in the HUD file`);
  }
  for (const code of [...pieces.keys(), ...notCounties.keys()]) {
    if (knownCounties.has(code)) disagreements.push(`the release says ${code} is not a county, but the boundary data has it`);
  }
  for (const code of areaOfCounty.keys()) {
    if (!knownCounties.has(code) && !pieces.has(code) && !notCounties.has(code)) {
      disagreements.push(`county ${code} is in the HUD file but not in the boundary data, and the release does not explain it`);
    }
  }
  if (disagreements.length > 0) throw new Error(`The release, the HUD file and the boundary data do not agree:\n- ${disagreements.join('\n- ')}`);

  const heldBack = new Map(release.notInEffect.map((a) => [a.hudAreaCode, a]));
  /** How the area is drawn, or why it cannot be. */
  const drawing = (area: HudFmrArea): Piece[] | string => {
    const held = heldBack.get(area.hudAreaCode);
    if (held) return `The FY ${release.fiscalYear} rents are not in force here: ${held.reason}`;
    const drawn: Piece[] = [];
    for (const part of area.parts) {
      if (part.subdivisionFips !== null) {
        const town = part.countyFips + part.subdivisionFips;
        if (!sub) return TOWN_STATE;
        if (!sub.knownTowns.has(town)) return `The town outlines have no town ${town} (${part.label}).`;
        drawn.push({ kind: 'town', town });
        continue;
      }
      const piece = pieces.get(part.countyFips);
      if (piece) {
        if (!sub || !piece.place || !sub.knownPlaces.has(piece.place)) return `Includes ${part.label}, a piece of county ${piece.partOf}, which county outlines cannot draw: ${piece.note}`;
        drawn.push({ kind: 'countyInPlace', county: piece.partOf, place: piece.place });
        continue;
      }
      const split = splitCounties.get(part.countyFips);
      if (split) {
        if (!sub || !split.place || !sub.knownPlaces.has(split.place)) return `County ${part.countyFips} is split between rent areas, which county outlines cannot draw: ${split.note}`;
        drawn.push({ kind: 'countyOutside', county: part.countyFips, place: split.place });
        continue;
      }
      const notCounty = notCounties.get(part.countyFips);
      if (notCounty) {
        const state = notCounty.wholeState;
        if (!state || ![...knownCounties].some((c) => c.startsWith(state))) return `Code ${part.countyFips} is not a county in the boundary data: ${notCounty.note}`;
        drawn.push({ kind: 'state', state });
        continue;
      }
      drawn.push({ kind: 'county', county: part.countyFips });
    }
    return drawn;
  };

  const toLoad = new Map<string, HudFmrArea>();
  const drawn = new Map<string, Piece[]>();
  const notLoaded = new Map<string, NotLoaded>();
  const consider = (area: HudFmrArea) => {
    if (toLoad.has(area.hudAreaCode) || notLoaded.has(area.hudAreaCode)) return;
    const how = drawing(area);
    if (typeof how === 'string') notLoaded.set(area.hudAreaCode, { what: `${area.name} (${area.hudAreaCode})`, reason: how });
    else {
      toLoad.set(area.hudAreaCode, area);
      drawn.set(area.hudAreaCode, how);
    }
  };
  for (const county of [...new Set(input.perimeterCounties)].sort()) {
    const area = areaOfCounty.get(county);
    if (area) {
      consider(area);
      continue;
    }
    // A county in a town state is found through its towns, below, when town outlines are loaded.
    if (townStates.has(county.slice(0, 2)) && sub) continue;
    // A territory HUD gives one row: each of its Census counties touches the perimeter and belongs to that row.
    const territory = [...notCounties.values()].find((c) => c.wholeState && county.startsWith(c.wholeState));
    if (territory && areaOfCounty.get(territory.code)) {
      consider(areaOfCounty.get(territory.code)!);
      continue;
    }
    const reason = townStates.has(county.slice(0, 2)) ? TOWN_STATE : 'The HUD file has no rent area for this county.';
    notLoaded.set(`county ${county}`, { what: `county ${county}`, reason });
  }
  for (const town of [...new Set(sub?.perimeterTowns ?? [])].sort()) {
    const area = areaOfTown.get(town);
    // Towns HUD does not name are Census water areas with no subdivision ("County subdivisions not defined").
    if (area) consider(area);
  }
  const byHudCode = (a: HudFmrArea, b: HudFmrArea): number => (a.hudAreaCode < b.hudAreaCode ? -1 : 1);
  return { toLoad: [...toLoad.values()].sort(byHudCode), pieces: drawn, notLoaded: [...notLoaded.values()] };
}

export interface FmrLoadResult {
  loadId: string;
  boundaryData: string;
  loaded: { name: string; hudAreaCode: string; counties: string[] }[];
  notLoaded: NotLoaded[];
  /** The earlier load for the same fiscal year that this one takes over from, if any. */
  replacedLoadId: string | null;
}

/**
 * Administrative setup, run as the database owner. Everything is written in
 * one transaction with its audit entry, or not at all.
 *
 * A second load for the same disaster and fiscal year is refused unless
 * `replace` is set. Replacing is for a revised HUD file: lookups use the newest
 * load only, and the earlier one stays on record.
 */
export async function loadFmr(
  pool: pg.Pool,
  boundaries: CountyBoundaries,
  input: { disasterId: string; release: FmrRelease; areas: readonly HudFmrArea[]; actor: string; replace?: boolean },
): Promise<FmrLoadResult> {
  const { disasterId, release } = input;
  if (!z.uuid().safeParse(disasterId).success) throw new Error('disasterId must be a UUID');
  if (!input.actor) throw new Error('actor is required');

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // One load at a time for a disaster.
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended('fmr_load:' || $1, 0))", [disasterId]);

    const disaster = await client.query<{ perimeter: string }>(
      "SELECT encode(ST_AsEWKB(commute_perimeter), 'hex') AS perimeter FROM disasters WHERE id = $1",
      [disasterId],
    );
    if (!disaster.rows[0]) throw new Error(`disaster ${disasterId} does not exist`);

    const byHand = await client.query('SELECT 1 FROM fmr_areas WHERE disaster_id = $1 AND load_id IS NULL LIMIT 1', [disasterId]);
    if (byHand.rows.length > 0) {
      throw new Error('This disaster has rent areas that were entered by hand. Loaded and hand-entered areas cannot be mixed.');
    }
    const earlier = await client.query<{ id: string; source_file: string }>(
      'SELECT id::text, source_file FROM fmr_loads WHERE disaster_id = $1 AND fiscal_year = $2 ORDER BY id DESC LIMIT 1',
      [disasterId, release.fiscalYear],
    );
    const replaced = earlier.rows[0] ?? null;
    if (replaced && !input.replace) {
      throw new Error(
        `FY ${release.fiscalYear} rents were already loaded for this disaster (load ${replaced.id}, from ${replaced.source_file}). ` +
          'To take over from that load with a revised file, ask for a replacement.',
      );
    }

    const sub = boundaries.subCounty;
    const plan = planFmrLoad({
      areas: input.areas,
      release,
      perimeterCounties: await boundaries.countiesTouching(disaster.rows[0].perimeter),
      knownCounties: await boundaries.allCounties(),
      ...(sub ? {
        subCounty: {
          perimeterTowns: await sub.townsTouching(disaster.rows[0].perimeter), knownTowns: await sub.allTowns(), knownPlaces: await sub.allPlaces(),
        },
      } : {}),
    });
    if (plan.toLoad.length === 0) {
      throw new Error(`Nothing can be loaded for this disaster:\n- ${plan.notLoaded.map((n) => `${n.what}: ${n.reason}`).join('\n- ') || 'no county touches its commute perimeter'}`);
    }

    const boundaryData = await boundaries.describe();
    const load = await client.query<{ id: string }>(
      `INSERT INTO fmr_loads (disaster_id, fiscal_year, source_file, source_sha256, source_url, boundary_data, not_loaded, loaded_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id::text`,
      [disasterId, release.fiscalYear, release.file, release.sha256, release.publishedAt, boundaryData, JSON.stringify(plan.notLoaded), input.actor],
    );
    const loadId = load.rows[0]!.id;

    const loaded: FmrLoadResult['loaded'] = [];
    for (const area of plan.toLoad) {
      // The codes HUD lists the area by: five digits for a county, ten for a town.
      const counties = area.parts.map((part) => part.countyFips + (part.subdivisionFips ?? '')).sort();
      const pieces = plan.pieces.get(area.hudAreaCode)!;
      const plain = pieces.every((p) => p.kind === 'county');
      const outline = plain ? await boundaries.outline(pieces.map((p) => (p as { county: string }).county)) : await sub!.outlinePieces(pieces);
      await client.query(
        `INSERT INTO fmr_areas (disaster_id, name, fiscal_year, area, rates_cents, load_id, hud_area_code, county_fips)
         VALUES ($1, $2, $3, ST_GeomFromEWKB(decode($4, 'hex')), $5, $6, $7, $8)`,
        [disasterId, area.name, release.fiscalYear, outline, area.ratesCents, loadId, area.hudAreaCode, counties],
      );
      loaded.push({ name: area.name, hudAreaCode: area.hudAreaCode, counties });
    }

    await client.query(
      'INSERT INTO audit_log (disaster_id, actor, action, entity, entity_id, detail) VALUES ($1, $2, $3, $4, $5, $6)',
      [
        disasterId, input.actor, 'fmr.loaded', 'fmr_load', loadId,
        JSON.stringify({
          fiscalYear: release.fiscalYear, sourceFile: release.file, sourceSha256: release.sha256, boundaryData,
          areasLoaded: loaded.length, notLoaded: plan.notLoaded.length, replacedLoadId: replaced?.id ?? null,
        }),
      ],
    );
    await client.query('COMMIT');
    return { loadId, boundaryData, loaded, notLoaded: plan.notLoaded, replacedLoadId: replaced?.id ?? null };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}
