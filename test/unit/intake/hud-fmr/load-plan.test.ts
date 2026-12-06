import { describe, expect, it } from 'vitest';
import type { HudFmrArea } from '../../../../src/intake/hud-fmr/county-file.js';
import { planFmrLoad } from '../../../../src/intake/hud-fmr/load.js';
import { parseRelease, type FmrRelease } from '../../../../src/intake/hud-fmr/release.js';

const RATES = [80_000, 90_000, 110_000, 150_000, 180_000];

function area(code: string, name: string, counties: string[], towns: [county: string, town: string][] = []): HudFmrArea {
  return {
    hudAreaCode: code,
    name,
    metropolitan: code.startsWith('METRO'),
    ratesCents: RATES,
    parts: [
      ...counties.map((countyFips) => ({ state: 'XX', countyFips, subdivisionFips: null, label: `County ${countyFips}` })),
      ...towns.map(([countyFips, town]) => ({ state: 'XX', countyFips, subdivisionFips: town, label: `Town ${town}` })),
    ],
  };
}

const OGDEN = area('METRO36260M36260', 'Ogden, UT MSA', ['49011', '49029', '49057']);
const LOGAN = area('METRO30860M30860', 'Logan, UT-ID MSA', ['49005', '16041']);
const BEAVER = area('NCNTY49001N49001', 'Beaver County, UT', ['49001']);
const ST_LOUIS = area('METRO41180M41180', 'St. Louis, MO-IL HUD Metro FMR Area', ['29056', '29071']);
const CRAWFORD = area('NCNTY29055N29055', 'Crawford County, MO', ['29055']);
const SAMOA = area('NCNTY60999N60999', 'American Samoa', ['60999']);
const CARROLL = area('NCNTY33003N33003', 'Carroll County, NH', [], [['33003', '34500']]);
const AREAS = [OGDEN, LOGAN, BEAVER, ST_LOUIS, CRAWFORD, SAMOA, CARROLL];
const KNOWN = new Set(['49011', '49029', '49057', '49005', '16041', '49001', '29055', '29071', '33003', '60010']);

function release(overrides: Partial<FmrRelease> = {}): FmrRelease {
  return parseRelease({
    fiscalYear: 2027,
    file: 'FY27_FMRs.xlsx',
    sha256: 'a'.repeat(64),
    publishedAt: 'https://www.huduser.gov/portal/datasets/fmr.html',
    retrievedOn: '2026-11-21',
    notInEffect: [],
    notInEffectSource: null,
    countyParts: [{ code: '29056', partOf: '29055', note: 'Sullivan city.' }],
    noCountyBoundary: [{ code: '60999', note: 'One row for the territory.' }],
    ...overrides,
  });
}

const plan = (perimeterCounties: string[], overrides: Partial<FmrRelease> = {}, areas = AREAS, knownCounties = KNOWN) =>
  planFmrLoad({ areas, release: release(overrides), perimeterCounties, knownCounties });
const codes = (areas: HudFmrArea[]) => areas.map((a) => a.hudAreaCode);

describe('planFmrLoad', () => {
  it('loads each area that has a county on the perimeter, once, whole, in a fixed order', () => {
    const result = plan(['49057', '49011', '49005', '49057']);
    expect(codes(result.toLoad)).toEqual(['METRO30860M30860', 'METRO36260M36260']);
    expect(result.toLoad[0]!.parts.map((p) => p.countyFips)).toEqual(['49005', '16041']);
    expect(result.notLoaded).toEqual([]);
  });

  it('loads nothing that is off the perimeter', () => {
    expect(plan(['49001']).toLoad).toEqual([BEAVER]);
    const none = plan([]);
    expect([none.toLoad, none.notLoaded]).toEqual([[], []]);
  });

  it('holds back an area the release says is not in force, and says why', () => {
    const result = plan(['49011', '49001'], {
      notInEffect: [{ hudAreaCode: OGDEN.hudAreaCode, name: OGDEN.name, reason: 'FY 2026 rents remain in effect.' }],
    });
    expect(codes(result.toLoad)).toEqual(['NCNTY49001N49001']);
    expect(result.notLoaded).toEqual([
      { what: 'Ogden, UT MSA (METRO36260M36260)', reason: 'The FY 2027 rents are not in force here: FY 2026 rents remain in effect.' },
    ]);
  });

  it('does not load a county in a state where areas are built from towns', () => {
    const result = plan(['33003', '49001']);
    expect(codes(result.toLoad)).toEqual(['NCNTY49001N49001']);
    expect(result.notLoaded).toEqual([
      { what: 'county 33003', reason: 'HUD builds rent areas from towns in this state, and the town outlines are not loaded (scripts/fmr/load-boundaries.sh).' },
    ]);
  });

  const withOutlines = (perimeterCounties: string[], perimeterTowns: string[], overrides: Partial<FmrRelease> = {}, knownTowns = new Set(['3300334500']), knownPlaces = new Set(['2971440'])) =>
    planFmrLoad({ areas: AREAS, release: release(overrides), perimeterCounties, knownCounties: KNOWN, subCounty: { perimeterTowns, knownTowns, knownPlaces } });

  it('with town outlines, loads an area through its towns on the perimeter, drawn from the towns', () => {
    const result = withOutlines(['33003'], ['3300334500']);
    expect(codes(result.toLoad)).toEqual(['NCNTY33003N33003']);
    expect(result.pieces.get('NCNTY33003N33003')).toEqual([{ kind: 'town', town: '3300334500' }]);
    expect(result.notLoaded).toEqual([]);
  });

  it('with town outlines, still refuses an area with a town the outlines lack', () => {
    const result = withOutlines([], ['3300334500'], {}, new Set());
    expect(result.toLoad).toEqual([]);
    expect(result.notLoaded[0]!.reason).toMatch(/no town 3300334500/);
  });

  it('draws both sides of a county split by a city, when the release names the city', () => {
    const result = withOutlines(['29055', '29071'], [], { countyParts: [{ code: '29056', partOf: '29055', note: 'Sullivan city.', place: '2971440' }] });
    expect(codes(result.toLoad)).toEqual(['METRO41180M41180', 'NCNTY29055N29055']);
    expect(result.pieces.get('NCNTY29055N29055')).toEqual([{ kind: 'countyOutside', county: '29055', place: '2971440' }]);
    expect(result.pieces.get('METRO41180M41180')).toEqual([{ kind: 'countyInPlace', county: '29055', place: '2971440' }, { kind: 'county', county: '29071' }]);
  });

  it('draws a territory HUD gives one row from its Census counties, when the release says so', () => {
    const result = withOutlines(['60010'], [], { noCountyBoundary: [{ code: '60999', note: 'One row for the territory.', wholeState: '60' }] });
    expect(codes(result.toLoad)).toEqual(['NCNTY60999N60999']);
    expect(result.pieces.get('NCNTY60999N60999')).toEqual([{ kind: 'state', state: '60' }]);
  });

  it('loads neither side of a county that is split between two areas', () => {
    const result = plan(['29055', '29071']);
    expect(result.toLoad).toEqual([]);
    expect(result.notLoaded.map((n) => n.what)).toEqual(['Crawford County, MO (NCNTY29055N29055)', 'St. Louis, MO-IL HUD Metro FMR Area (METRO41180M41180)']);
    expect(result.notLoaded[0]!.reason).toMatch(/County 29055 is split between rent areas/);
    expect(result.notLoaded[1]!.reason).toMatch(/a piece of county 29055/);
  });

  it('says so when the HUD file has no area for a county on the perimeter', () => {
    expect(plan(['60010']).notLoaded).toEqual([{ what: 'county 60010', reason: 'The HUD file has no rent area for this county.' }]);
  });

  it('stops when the HUD file has a county the boundary data lacks and the release does not explain', () => {
    expect(() => plan(['49001'], {}, [...AREAS, area('NCNTY49999N49999', 'New County, UT', ['49999'])])).toThrow(
      /county 49999 is in the HUD file but not in the boundary data/,
    );
    expect(() => plan(['49001'], { countyParts: [], noCountyBoundary: [] })).toThrow(/county 29056[\s\S]*county 60999/);
  });

  it('stops when the release names an area or county the HUD file does not have', () => {
    expect(() => plan([], { notInEffect: [{ hudAreaCode: 'METRO00000M00000', name: 'Nowhere', reason: 'x' }] })).toThrow(
      /holds back area METRO00000M00000, which is not in the HUD file/,
    );
    expect(() => plan([], { noCountyBoundary: [{ code: '78999', note: 'x' }] })).toThrow(/county code 78999, which is not a whole-county row/);
    expect(() => plan([], { countyParts: [{ code: '29056', partOf: '29999', note: 'x' }] })).toThrow(/county code 29999/);
  });

  it('stops when the release holds back an area under a different name than the HUD file uses', () => {
    expect(() => plan([], { notInEffect: [{ hudAreaCode: OGDEN.hudAreaCode, name: 'Ogden-Clearfield, UT MSA', reason: 'x' }] })).toThrow(
      /the release calls METRO36260M36260 "Ogden-Clearfield, UT MSA", the HUD file calls it "Ogden, UT MSA"/,
    );
  });

  it('stops when the release says a code is not a county but the boundary data has it', () => {
    expect(() => plan([], {}, AREAS, new Set([...KNOWN, '60999']))).toThrow(/says 60999 is not a county, but the boundary data has it/);
  });
});

describe('parseRelease', () => {
  it('refuses a checksum that is not one, a file with a folder in it, and unknown fields', () => {
    expect(() => release({ sha256: 'abc' })).toThrow(/sha256/);
    expect(() => release({ file: '../FY27_FMRs.xlsx' })).toThrow(/file/);
    expect(() => parseRelease({ ...release(), extra: true })).toThrow(/not valid/);
  });

  it('refuses the same area or county code listed twice', () => {
    const held = { hudAreaCode: 'A', name: 'A', reason: 'x' };
    expect(() => release({ notInEffect: [held, held] })).toThrow(/A is listed more than once/);
    expect(() => release({ noCountyBoundary: [{ code: '29056', note: 'x' }] })).toThrow(/29056 is listed more than once/);
  });
});
