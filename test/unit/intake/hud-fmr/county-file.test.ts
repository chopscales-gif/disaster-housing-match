import { describe, expect, it } from 'vitest';
import { dataSheetName, HudFileError, parseCountyFile } from '../../../../src/intake/hud-fmr/county-file.js';
import type { Sheet } from '../../../../src/intake/hud-fmr/xlsx.js';

const HEADER = ['stusps', 'state', 'hud_area_code', 'countyname', 'county_town_name', 'metro', 'hud_area_name', 'fips', 'pop2024', 'fmr_0', 'fmr_1', 'fmr_2', 'fmr_3', 'fmr_4'];
const OGDEN = ['UT', '49', 'METRO36260M36260'];
const OGDEN_REST = ['1', 'Ogden, UT MSA'];
const OGDEN_RENTS = ['1184', '1251', '1591', '2132', '2550'];
const DAVIS = [...OGDEN, 'Davis County', '', ...OGDEN_REST, '4901199999', '370924', ...OGDEN_RENTS];
const WEBER = [...OGDEN, 'Weber County', '', ...OGDEN_REST, '4905799999', '269648', ...OGDEN_RENTS];
const BEAVER = ['UT', '49', 'NCNTY49001N49001', 'Beaver County', '', '0', 'Beaver County, UT', '4900199999', '7273', '860', '937', '1149', '1369', '1554'];
const TOWN = ['NH', '33', 'NCNTY33003N33003', 'Carroll County', "Hart's Location town", '0', 'Carroll County, NH', '3300334500', '49', '1103', '1212', '1566', '2168', '2551'];

function descriptions(year = 2027): Sheet {
  return [
    ['Field_Name', 'Description'],
    ['stusps', 'State Postal Code'],
    ...[0, 1, 2, 3, 4].map((n) => [`fmr_${n}`, `FY ${year} ${n}-Bedroom Fair Market Rent`]),
  ];
}

function book(rows: Sheet, options: { header?: (string | null)[]; sheet?: string; descriptions?: Sheet | null } = {}): Map<string, Sheet> {
  const sheets = new Map<string, Sheet>([[options.sheet ?? 'FY27_FMRs', [options.header ?? HEADER, ...rows]]]);
  if (options.descriptions !== null) sheets.set('Field_Descriptions', options.descriptions ?? descriptions());
  return sheets;
}

/** A copy of a row with one column replaced. */
const withCell = (row: (string | null)[], column: string, value: string | null): (string | null)[] =>
  row.map((cell, index) => (HEADER[index] === column ? value : cell));

function problemsOf(run: () => unknown): readonly string[] {
  try {
    run();
  } catch (error) {
    if (error instanceof HudFileError) return error.problems;
    throw error;
  }
  throw new Error('the file was accepted');
}

describe('dataSheetName', () => {
  it('names the sheet for the fiscal year', () => {
    expect(dataSheetName(2027)).toBe('FY27_FMRs');
    expect(dataSheetName(2105)).toBe('FY05_FMRs');
  });
});

describe('parseCountyFile', () => {
  it('groups rows into areas, with rents in cents', () => {
    expect(parseCountyFile(book([DAVIS, BEAVER, WEBER]), 2027)).toEqual([
      {
        hudAreaCode: 'METRO36260M36260',
        name: 'Ogden, UT MSA',
        metropolitan: true,
        ratesCents: [118_400, 125_100, 159_100, 213_200, 255_000],
        parts: [
          { state: 'UT', countyFips: '49011', subdivisionFips: null, label: 'Davis County' },
          { state: 'UT', countyFips: '49057', subdivisionFips: null, label: 'Weber County' },
        ],
      },
      {
        hudAreaCode: 'NCNTY49001N49001',
        name: 'Beaver County, UT',
        metropolitan: false,
        ratesCents: [86_000, 93_700, 114_900, 136_900, 155_400],
        parts: [{ state: 'UT', countyFips: '49001', subdivisionFips: null, label: 'Beaver County' }],
      },
    ]);
  });

  it('reads a New England town as a part of a county', () => {
    const [area] = parseCountyFile(book([TOWN]), 2027);
    expect(area!.parts).toEqual([{ state: 'NH', countyFips: '33003', subdivisionFips: '34500', label: "Hart's Location town" }]);
  });

  it('names a whole county by its county name even when the town column is filled', () => {
    const [area] = parseCountyFile(book([withCell(BEAVER, 'county_town_name', 'Something else')]), 2027);
    expect(area!.parts[0]!.label).toBe('Beaver County');
  });

  it('finds columns by name, not by position', () => {
    const reversed = (row: (string | null)[]) => [...row].reverse();
    expect(parseCountyFile(book([reversed(BEAVER)], { header: reversed(HEADER) }), 2027)).toHaveLength(1);
  });

  it('refuses a workbook for another fiscal year', () => {
    expect(problemsOf(() => parseCountyFile(book([BEAVER]), 2026))[0]).toMatch(/no sheet named FY26_FMRs/);
    expect(problemsOf(() => parseCountyFile(book([BEAVER], { descriptions: descriptions(2026) }), 2027))[0]).toMatch(
      /fmr_0 is described as "FY 2026 0-Bedroom Fair Market Rent"/,
    );
  });

  it('refuses a workbook without the column descriptions', () => {
    expect(problemsOf(() => parseCountyFile(book([BEAVER], { descriptions: null }), 2027))).toEqual(['no sheet named Field_Descriptions']);
  });

  it('refuses a missing or repeated column', () => {
    expect(problemsOf(() => parseCountyFile(book([], { header: HEADER.filter((h) => h !== 'fips') }), 2027))).toEqual([
      'expected one column named fips, found 0',
    ]);
    expect(problemsOf(() => parseCountyFile(book([], { header: [...HEADER, 'fmr_2'] }), 2027))).toEqual(['expected one column named fmr_2, found 2']);
  });

  it.each([
    ['fmr_2', '1149.5', /row 2: fmr_2 is "1149.5", expected whole dollars/],
    ['fmr_2', '0', /fmr_2 is "0"/],
    ['fmr_2', null, /fmr_2 is ""/],
    ['fmr_0', '1.2E3', /fmr_0 is "1.2E3"/],
    ['fmr_4', '500000', /fmr_4 is "500000"/],
    ['fips', '49001', /fips "49001" is not ten digits/],
    ['fips', '4800199999', /does not start with the state FIPS 49/],
    ['state', '4', /state FIPS "4" is not two digits/],
    ['stusps', 'Utah', /state "Utah" is not a two-letter code/],
    ['metro', 'yes', /metro is "yes"/],
    ['hud_area_code', '', /no HUD area code/],
    ['hud_area_name', null, /no HUD area name/],
    ['countyname', '', /no county or town name/],
  ])('refuses a row whose %s is %j', (column, value, expected) => {
    expect(problemsOf(() => parseCountyFile(book([withCell(BEAVER, column, value)]), 2027)).join('\n')).toMatch(expected);
  });

  it('refuses the same county twice', () => {
    expect(problemsOf(() => parseCountyFile(book([BEAVER, BEAVER]), 2027))).toEqual(['row 3: fips 4900199999 appears more than once']);
  });

  it('refuses an area whose rows disagree about its rents, name or kind', () => {
    expect(problemsOf(() => parseCountyFile(book([DAVIS, withCell(WEBER, 'fmr_3', '2133')]), 2027))).toEqual([
      'row 3: area METRO36260M36260 has different rents here than earlier',
    ]);
    expect(problemsOf(() => parseCountyFile(book([DAVIS, withCell(WEBER, 'hud_area_name', 'Ogden')]), 2027))[0]).toMatch(/is named "Ogden" here/);
    expect(problemsOf(() => parseCountyFile(book([DAVIS, withCell(WEBER, 'metro', '0')]), 2027))[0]).toMatch(/metropolitan in one row/);
  });

  it('refuses one name used by two areas', () => {
    expect(problemsOf(() => parseCountyFile(book([DAVIS, withCell(BEAVER, 'hud_area_name', 'Ogden, UT MSA')]), 2027))[0]).toMatch(
      /area name "Ogden, UT MSA" is used by both METRO36260M36260 and NCNTY49001N49001/,
    );
  });

  it('refuses a sheet with no rows', () => {
    expect(problemsOf(() => parseCountyFile(book([]), 2027))).toEqual(['the sheet has no rows']);
  });

  it('lists every problem, up to a limit', () => {
    const rows = Array.from({ length: 40 }, (_, i) => withCell(withCell(BEAVER, 'fips', `49${String(i).padStart(3, '0')}99999`), 'fmr_1', 'x'));
    const problems = problemsOf(() => parseCountyFile(book(rows), 2027));
    expect(problems).toHaveLength(26);
    expect(problems.at(-1)).toBe('and 15 more');
  });
});
