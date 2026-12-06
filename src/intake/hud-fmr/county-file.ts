import type { Sheet } from './xlsx.js';

/**
 * HUD's "County Level Data" workbook for one fiscal year, read into rent areas.
 *
 * Layout, as published for FY 2027 (FY27_FMRs.xlsx): one sheet named for the
 * year with one row per county, or per town in the six New England states, and
 * a second sheet describing the columns. Every row carries the code and name
 * of the rent area it belongs to and that area's rents in whole dollars. Rows
 * of the same area repeat the same rents.
 *
 * The whole file is checked before anything is returned. If any row is not
 * what this expects, the file is refused with the list of problems: a file
 * that is partly understood is not used.
 */

/** One county, or one New England town, inside a rent area. */
export interface HudAreaPart {
  /** Two-letter state or territory code. */
  state: string;
  /** State and county FIPS codes together, five digits. */
  countyFips: string;
  /** County subdivision FIPS code, five digits, when the row is a town. Null when it is a whole county. */
  subdivisionFips: string | null;
  /** The county or town as HUD names it. */
  label: string;
}

export interface HudFmrArea {
  /** HUD's own code for the area, for example METRO41620M41620. */
  hudAreaCode: string;
  name: string;
  metropolitan: boolean;
  /** Monthly rents in cents for zero to four bedrooms, in that order. */
  ratesCents: number[];
  parts: HudAreaPart[];
}

export class HudFileError extends Error {
  constructor(readonly problems: readonly string[]) {
    super(`HUD file refused:\n- ${problems.join('\n- ')}`);
    this.name = 'HudFileError';
  }
}

const DESCRIPTIONS_SHEET = 'Field_Descriptions';
const RENT_COLUMNS = ['fmr_0', 'fmr_1', 'fmr_2', 'fmr_3', 'fmr_4'] as const;
const COLUMNS = ['stusps', 'state', 'hud_area_code', 'countyname', 'county_town_name', 'metro', 'hud_area_name', 'fips', ...RENT_COLUMNS] as const;
type Column = (typeof COLUMNS)[number];

/** A whole county is marked by this in place of a county subdivision code. */
const WHOLE_COUNTY = '99999';
/** Above any rent HUD has published; a larger figure means the column is not monthly dollars. */
const MAX_RENT_DOLLARS = 50_000;
const MAX_PROBLEMS_LISTED = 25;

export function dataSheetName(fiscalYear: number): string {
  return `FY${String(fiscalYear % 100).padStart(2, '0')}_FMRs`;
}

export function parseCountyFile(workbook: ReadonlyMap<string, Sheet>, fiscalYear: number): HudFmrArea[] {
  const problems: string[] = [];
  const sheetName = dataSheetName(fiscalYear);
  const sheet = workbook.get(sheetName);
  const descriptions = workbook.get(DESCRIPTIONS_SHEET);
  if (!sheet) problems.push(`no sheet named ${sheetName}; sheets are: ${[...workbook.keys()].join(', ')}`);
  if (!descriptions) problems.push(`no sheet named ${DESCRIPTIONS_SHEET}`);
  if (!sheet || !descriptions) throw new HudFileError(problems);

  // The rent columns carry no year in their names, so the year is confirmed from HUD's own description of each.
  for (const [index, column] of RENT_COLUMNS.entries()) {
    const expected = `FY ${fiscalYear} ${index}-Bedroom Fair Market Rent`;
    const described = descriptions.find((row) => row[0] === column)?.[1];
    if (described !== expected) problems.push(`${column} is described as "${described ?? 'nothing'}", expected "${expected}"`);
  }

  const header = sheet[0] ?? [];
  const position = new Map<Column, number>();
  for (const column of COLUMNS) {
    const found = header.flatMap((cell, index) => (cell === column ? [index] : []));
    if (found.length === 1) position.set(column, found[0]!);
    else problems.push(`expected one column named ${column}, found ${found.length}`);
  }
  if (problems.length > 0) throw new HudFileError(problems);

  const areas = new Map<string, HudFmrArea>();
  const seenFips = new Set<string>();
  const seenNames = new Map<string, string>();

  for (const [index, row] of sheet.entries()) {
    if (index === 0) continue;
    const line = index + 1;
    const cell = (column: Column): string => (row[position.get(column)!] ?? '').trim();
    const bad = (message: string): void => {
      problems.push(`row ${line}: ${message}`);
    };
    const before = problems.length;

    const state = cell('stusps');
    const stateFips = cell('state');
    const code = cell('hud_area_code');
    const name = cell('hud_area_name');
    const fips = cell('fips');
    const metro = cell('metro');
    if (!/^[A-Z]{2}$/.test(state)) bad(`state "${state}" is not a two-letter code`);
    if (!/^\d{2}$/.test(stateFips)) bad(`state FIPS "${stateFips}" is not two digits`);
    if (code === '') bad('no HUD area code');
    if (name === '') bad('no HUD area name');
    if (metro !== '0' && metro !== '1') bad(`metro is "${metro}", expected 0 or 1`);
    if (!/^\d{10}$/.test(fips)) bad(`fips "${fips}" is not ten digits`);
    else if (!fips.startsWith(stateFips)) bad(`fips ${fips} does not start with the state FIPS ${stateFips}`);
    else if (seenFips.has(fips)) bad(`fips ${fips} appears more than once`);

    const ratesCents: number[] = [];
    for (const column of RENT_COLUMNS) {
      const text = cell(column);
      if (!/^[1-9]\d*$/.test(text) || Number(text) > MAX_RENT_DOLLARS) bad(`${column} is "${text}", expected whole dollars`);
      else ratesCents.push(Number(text) * 100);
    }
    if (problems.length > before) continue;
    seenFips.add(fips);

    const subdivision = fips.slice(5);
    const part: HudAreaPart = {
      state,
      countyFips: fips.slice(0, 5),
      subdivisionFips: subdivision === WHOLE_COUNTY ? null : subdivision,
      label: (subdivision === WHOLE_COUNTY ? '' : cell('county_town_name')) || cell('countyname'),
    };
    if (part.label === '') bad('no county or town name');

    const area = areas.get(code);
    if (!area) {
      const sameName = seenNames.get(name);
      if (sameName !== undefined) bad(`area name "${name}" is used by both ${sameName} and ${code}`);
      seenNames.set(name, code);
      areas.set(code, { hudAreaCode: code, name, metropolitan: metro === '1', ratesCents, parts: [part] });
      continue;
    }
    if (area.name !== name) bad(`area ${code} is named "${name}" here and "${area.name}" earlier`);
    if (area.metropolitan !== (metro === '1')) bad(`area ${code} is metropolitan in one row and not in another`);
    if (area.ratesCents.some((rate, i) => rate !== ratesCents[i])) bad(`area ${code} has different rents here than earlier`);
    area.parts.push(part);
  }

  if (areas.size === 0 && problems.length === 0) problems.push('the sheet has no rows');
  if (problems.length > 0) {
    const listed = problems.slice(0, MAX_PROBLEMS_LISTED);
    if (problems.length > listed.length) listed.push(`and ${problems.length - listed.length} more`);
    throw new HudFileError(listed);
  }
  return [...areas.values()];
}
