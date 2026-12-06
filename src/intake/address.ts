import type { Address } from './canonical.js';

/**
 * Builds a comparison key so the same physical unit arriving from two sources
 * can be recognised. Two addresses with the same key are treated as the same
 * unit only if their map locations also agree (see pipeline.ts).
 *
 * This is deliberately conservative. It folds case, punctuation, common street
 * suffixes, directions and unit designators. It does not correct spelling or
 * consult a postal database, so some true duplicates will be missed.
 */

const SUFFIXES: Readonly<Record<string, string>> = {
  STREET: 'ST', AVENUE: 'AVE', BOULEVARD: 'BLVD', DRIVE: 'DR', ROAD: 'RD', LANE: 'LN', COURT: 'CT',
  PLACE: 'PL', CIRCLE: 'CIR', TERRACE: 'TER', PARKWAY: 'PKWY', HIGHWAY: 'HWY', TRAIL: 'TRL', WAY: 'WAY',
  NORTH: 'N', SOUTH: 'S', EAST: 'E', WEST: 'W', NORTHEAST: 'NE', NORTHWEST: 'NW', SOUTHEAST: 'SE', SOUTHWEST: 'SW',
};

const UNIT_WORDS = new Set(['APT', 'APARTMENT', 'UNIT', 'STE', 'SUITE']);
/**
 * Also dropped from the unit field ("No. 4"). Not looked for in the street
 * line, where "No" is as likely to be North ("100 No Temple St") and cutting
 * the line there would fold different streets into one key.
 */
const UNIT_FIELD_WORDS = new Set([...UNIT_WORDS, 'NO', 'NUMBER']);

function tokens(value: string): string[] {
  return value
    .toUpperCase()
    .replace(/#/g, ' UNIT ')
    .replace(/[^A-Z0-9 ]/g, ' ')
    .split(/\s+/)
    .filter(Boolean);
}

/**
 * The key without its unit designator, in the form STREET|ZIP: the same for
 * every unit at one street address. The database works out the same thing for
 * each link (unit_sources.building_key).
 */
export function buildingKey(key: string): string {
  const parts = key.split('|');
  if (parts.length !== 3) throw new Error(`not an address key: ${key}`);
  return `${parts[0]}|${parts[2]}`;
}

const DIRECTIONS = new Set(['N', 'S', 'E', 'W', 'NE', 'NW', 'SE', 'SW']);

/**
 * The key with the street's directions taken out: the same for "1021 E
 * Garfield Ave" and "1021 Garfield Ave". It also folds "1430 E 900 S" with
 * "1430 W 900 S", so it only finds homes to compare; the comparison (distance
 * among the rest) decides. The database works out the same thing for each
 * link (unit_sources.direction_free_key, migration 032).
 */
export function directionFreeKey(key: string): string {
  const parts = key.split('|');
  if (parts.length !== 3) throw new Error(`not an address key: ${key}`);
  return `${parts[0]!.split(' ').filter((t) => t !== '' && !DIRECTIONS.has(t)).join(' ')}|${parts[1]}|${parts[2]}`;
}

/** Whether the key names a unit within its building ("Apt 4"), or only the street address. */
export function hasUnitDesignator(key: string): boolean {
  return key.split('|')[1] !== '';
}

export function addressKey(address: Address): string {
  const street: string[] = [];
  let unit = address.unit ? tokens(address.unit).filter((t) => !UNIT_FIELD_WORDS.has(t)).join('') : '';

  const line = tokens(address.line1);
  for (let i = 0; i < line.length; i++) {
    const token = line[i]!;
    // A unit written into the street line ("12 Oak St Apt 4") moves to the unit part.
    if (UNIT_WORDS.has(token) && i > 0) {
      if (!unit) unit = line.slice(i + 1).join('');
      break;
    }
    street.push(Object.hasOwn(SUFFIXES, token) ? SUFFIXES[token]! : token);
  }
  return `${street.join(' ')}|${unit}|${address.postalCode.slice(0, 5)}`;
}
