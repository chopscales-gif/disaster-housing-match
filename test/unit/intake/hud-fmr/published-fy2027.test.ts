import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { parseCountyFile, type HudFmrArea } from '../../../../src/intake/hud-fmr/county-file.js';
import { planFmrLoad } from '../../../../src/intake/hud-fmr/load.js';
import { openRelease, type FmrRelease } from '../../../../src/intake/hud-fmr/release.js';
import { readWorkbook } from '../../../../src/intake/hud-fmr/xlsx.js';

/**
 * Reads the real FY 2027 file HUD published (data/hud/FY27_FMRs.xlsx) through
 * the same code the loader uses.
 *
 * The Utah figures below were typed from a different HUD publication, the
 * "FY 2027 Schedule of Metropolitan & Non-Metropolitan Fair Market Rents"
 * (data/hud/FY2027_FMR_Schedule.pdf), not from the workbook. So this checks
 * our reading of the workbook against HUD's own printed table. Whole dollars
 * for zero to four bedrooms.
 */
const UTAH_SCHEDULE: Record<string, [number, number, number, number, number]> = {
  // Metropolitan areas, by county of the area within Utah.
  'Cache County': [961, 967, 1265, 1752, 2104], // Logan, UT-ID MSA
  'Davis County': [1184, 1251, 1591, 2132, 2550], // Ogden, UT MSA
  'Morgan County': [1184, 1251, 1591, 2132, 2550],
  'Weber County': [1184, 1251, 1591, 2132, 2550],
  'Juab County': [1186, 1192, 1363, 1887, 2278], // Provo-Orem-Lehi, UT MSA
  'Utah County': [1186, 1192, 1363, 1887, 2278],
  'Salt Lake County': [1202, 1349, 1615, 2143, 2439], // Salt Lake City, UT HMFA
  'Washington County': [1258, 1267, 1657, 2172, 2703], // St. George, UT MSA
  'Tooele County': [873, 878, 1149, 1514, 1920], // Tooele County, UT HMFA
  // Non-metropolitan counties.
  'Beaver County': [860, 937, 1149, 1369, 1554],
  'Box Elder County': [770, 947, 1097, 1519, 1834],
  'Carbon County': [730, 808, 1014, 1277, 1616],
  'Daggett County': [867, 945, 1158, 1561, 1916],
  'Duchesne County': [821, 895, 1097, 1402, 1534],
  'Emery County': [759, 931, 1014, 1319, 1678],
  'Garfield County': [759, 931, 1014, 1371, 1678],
  'Grand County': [1104, 1173, 1475, 2042, 2465],
  'Iron County': [869, 875, 1144, 1584, 1912],
  'Kane County': [1165, 1190, 1557, 1855, 2576],
  'Millard County': [806, 823, 1077, 1491, 1546],
  'Piute County': [867, 945, 1158, 1561, 1916],
  'Rich County': [867, 945, 1158, 1561, 1916],
  'San Juan County': [780, 797, 1042, 1373, 1573],
  'Sanpete County': [857, 875, 1145, 1364, 1505],
  'Sevier County': [785, 912, 1049, 1409, 1414],
  'Summit County': [1851, 1899, 2153, 2890, 3599],
  'Uintah County': [759, 829, 1014, 1346, 1695],
  'Wasatch County': [1284, 1575, 1715, 2375, 2867],
  'Wayne County': [766, 834, 1023, 1219, 1693],
};

let release: FmrRelease;
let areas: HudFmrArea[];

beforeAll(async () => {
  const opened = await openRelease(path.resolve(import.meta.dirname, '../../../../data/hud/fy2027-fmr.json'));
  release = opened.release;
  areas = parseCountyFile(readWorkbook(opened.workbook), release.fiscalYear);
});

describe('the published FY 2027 file', () => {
  it('reads as 2,606 areas made of 4,764 counties and towns', () => {
    expect(areas).toHaveLength(2606);
    expect(areas.reduce((sum, a) => sum + a.parts.length, 0)).toBe(4764);
  });

  it('gives every Utah county the rents printed in HUD’s schedule', () => {
    const utah = areas.flatMap((a) => a.parts.filter((p) => p.state === 'UT').map((p) => [p.label, a.ratesCents.map((c) => c / 100)] as const));
    expect(Object.fromEntries(utah)).toEqual(UTAH_SCHEDULE);
    expect(utah).toHaveLength(29);
  });

  it('keeps an area that crosses a state line whole', () => {
    const logan = areas.find((a) => a.name === 'Logan, UT-ID MSA')!;
    expect(logan.parts.map((p) => `${p.state} ${p.countyFips}`).sort()).toEqual(['ID 16041', 'UT 49005']);
  });

  it('has towns only in the six New England states', () => {
    const townStates = new Set(areas.flatMap((a) => a.parts.filter((p) => p.subdivisionFips !== null).map((p) => p.state)));
    expect([...townStates].sort()).toEqual(['CT', 'MA', 'ME', 'NH', 'RI', 'VT']);
  });

  it('agrees with its release about held-back areas and odd county codes', () => {
    // Every Utah county is a real county, so the plan runs with Utah alone as the boundary data
    // only if the release accounts for everything else it is asked about.
    const everyCounty = new Set(areas.flatMap((a) => a.parts.map((p) => p.countyFips)));
    for (const odd of [...release.countyParts, ...release.noCountyBoundary]) everyCounty.delete(odd.code);
    const plan = planFmrLoad({ areas, release, perimeterCounties: ['49035', '49045', '06111', '29055', '29071', '33013'], knownCounties: everyCounty });
    expect(plan.toLoad.map((a) => a.name)).toEqual(['Salt Lake City, UT HUD Metro FMR Area', 'Tooele County, UT HUD Metro FMR Area']);
    expect(plan.notLoaded.map((n) => n.what)).toEqual([
      'Oxnard-Thousand Oaks-Ventura, CA MSA (METRO37100M37100)',
      'Crawford County, MO (NCNTY29055N29055)',
      'St. Louis, MO-IL HUD Metro FMR Area (METRO41180M41180)',
      'county 33013',
    ]);
    expect(release.notInEffect).toHaveLength(13);
  });
});
