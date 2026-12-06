import { ACCESSIBILITY_FEATURES } from '../domain/types.js';
import { EMPTY_FORM, submissionFrom, type FormErrors, type OwnerFormValues } from './form.js';

/**
 * A spreadsheet of units, as a manager exports it from their own software and
 * saves as CSV. Each row is read into the owner's form (form.ts) and checked
 * exactly as the form is, so a unit from a file and a unit typed in are the
 * same record. Pure: no database.
 *
 * The manager's own identifier for each unit is required: sending the file
 * again with the same identifier changes that unit instead of adding another.
 */

export const MAX_ROWS = 500;
const MAX_FIELD = 200;

const USE_WORDS: Readonly<Record<string, string>> = {
  vacation_rental: 'vacation_rental', corporate_housing: 'corporate_housing', second_home: 'second_home',
  ordinary_rental: 'general_rental', other: 'unknown',
};
const PET_WORDS: Readonly<Record<string, string>> = { dogs: 'dog', cats: 'cat', other: 'other' };
const FURNITURE_WORDS: Readonly<Record<string, string>> = { furnished: 'furnished', partly: 'partially', unfurnished: 'unfurnished' };

/** The columns, in the template's order. Required ones are marked. */
export const COLUMNS: readonly { name: string; required: boolean; help: string }[] = [
  { name: 'your_unit_id', required: true, help: 'Your own identifier for the unit: letters, digits, dot, dash or underscore, up to 100. Send it again to change the unit.' },
  { name: 'street_address', required: true, help: 'For example 12 Main Street' },
  { name: 'unit', required: false, help: 'Apartment, suite or unit' },
  { name: 'city', required: true, help: '' },
  { name: 'state', required: true, help: 'Two letters, for example UT' },
  { name: 'zip', required: true, help: 'Five digits' },
  { name: 'property_use', required: true, help: 'vacation_rental, corporate_housing, second_home, ordinary_rental or other' },
  { name: 'bedrooms', required: true, help: '0 for a studio' },
  { name: 'bathrooms', required: false, help: '1.5 for one full and one half' },
  { name: 'monthly_rent', required: true, help: 'Dollars, for example 1850' },
  { name: 'living_area_sqft', required: false, help: '' },
  { name: 'available_from', required: false, help: 'YYYY-MM-DD; empty if free now' },
  { name: 'shortest_lease_months', required: false, help: '' },
  { name: 'furniture', required: false, help: 'furnished, partly or unfurnished' },
  { name: 'building_type', required: false, help: 'house, apartment, condo, townhouse, duplex, manufactured_home or other' },
  { name: 'year_built', required: false, help: '' },
  { name: 'parking_spaces', required: false, help: '' },
  { name: 'entrance_floor', required: false, help: '1 for the ground floor' },
  { name: 'utilities_included', required: false, help: 'Separated by semicolons: electricity;gas;water;sewer;trash;internet, or none' },
  { name: 'pets_accepted', required: false, help: 'Separated by semicolons: dogs;cats;other' },
  ...ACCESSIBILITY_FEATURES.map((f) => ({ name: `access_${f}`, required: false, help: 'yes, no, or empty if not sure' })),
  { name: 'contact_name', required: true, help: 'The name FEMA should ask for' },
  { name: 'contact_email', required: false, help: 'Needed when ask_by is email' },
  { name: 'contact_phone', required: false, help: 'Needed when ask_by is text' },
  { name: 'ask_by', required: true, help: 'email or text' },
  { name: 'empty_now', required: false, help: 'yes if it could be moved into today' },
];

/** Reads CSV text (RFC 4180: commas, double quotes, CRLF or LF). Throws with a plain reason. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  let i = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  const endField = () => {
    if (field.length > MAX_FIELD) throw new Error(`Row ${rows.length + 1} has a value longer than ${MAX_FIELD} characters.`);
    row.push(field);
    field = '';
  };
  const endRow = () => {
    endField();
    if (row.some((v) => v.trim() !== '')) rows.push(row);
    row = [];
    if (rows.length > MAX_ROWS + 1) throw new Error(`The file has more than ${MAX_ROWS} units. Send it in parts.`);
  };
  for (; i < text.length; i += 1) {
    const c = text[i]!;
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else quoted = false;
      } else field += c;
    } else if (c === '"') {
      if (field !== '') throw new Error(`Row ${rows.length + 1} has a quote in the middle of a value.`);
      quoted = true;
    } else if (c === ',') endField();
    else if (c === '\n') endRow();
    else if (c === '\r') {
      if (text[i + 1] !== '\n') endRow();
    } else field += c;
  }
  if (quoted) throw new Error('The file ends inside a quoted value.');
  if (field !== '' || row.length > 0) endRow();
  return rows;
}

export interface SheetRow {
  /** Line in the file, counting the header as 1. */
  line: number;
  yourId: string;
  values: OwnerFormValues;
}

export interface SheetProblem { line: number; yourId: string; problems: string[] }

/** Each data row as the owner's form, or what is wrong with the file or the row. */
export function readSheet(text: string): { ok: true; rows: SheetRow[]; problems: SheetProblem[] } | { ok: false; reason: string } {
  let table: string[][];
  try {
    table = parseCsv(text);
  } catch (error) {
    return { ok: false, reason: (error as Error).message };
  }
  const header = table[0]?.map((h) => h.trim().toLowerCase());
  if (!header) return { ok: false, reason: 'The file is empty.' };
  const known = new Set(COLUMNS.map((c) => c.name));
  const unknown = header.filter((h) => !known.has(h));
  if (unknown.length) return { ok: false, reason: `The file has columns this page does not know: ${unknown.join(', ')}. Start from the template.` };
  const missing = COLUMNS.filter((c) => c.required && !header.includes(c.name)).map((c) => c.name);
  if (missing.length) return { ok: false, reason: `The file is missing required columns: ${missing.join(', ')}.` };
  if (new Set(header).size !== header.length) return { ok: false, reason: 'A column name appears twice.' };
  if (table.length === 1) return { ok: false, reason: 'The file has a header row and no units.' };

  const rows: SheetRow[] = [];
  const problems: SheetProblem[] = [];
  const seen = new Set<string>();
  table.slice(1).forEach((cells, index) => {
    const line = index + 2;
    const cell = (name: string) => (cells[header.indexOf(name)] ?? '').trim();
    const yourId = cell('your_unit_id');
    const rowProblems: string[] = [];
    if (cells.length > header.length) rowProblems.push('it has more values than the header has columns');
    if (!/^[A-Za-z0-9._-]{1,100}$/.test(yourId)) rowProblems.push('your_unit_id must be letters, digits, dot, dash or underscore, up to 100');
    else if (seen.has(yourId)) rowProblems.push(`your_unit_id ${yourId} appears more than once in the file`);
    seen.add(yourId);
    const list = (name: string, words: Readonly<Record<string, string>>, label: string) => {
      const raw = cell(name).toLowerCase();
      if (!raw) return [];
      return raw.split(';').map((w) => w.trim()).filter(Boolean).map((w) => {
        if (!Object.hasOwn(words, w)) rowProblems.push(`${label} does not know "${w}"`);
        return words[w] ?? w;
      });
    };
    const utilitiesRaw = cell('utilities_included').toLowerCase();
    const access: OwnerFormValues['access'] = {};
    for (const f of ACCESSIBILITY_FEATURES) {
      const v = cell(`access_${f}`).toLowerCase();
      if (v === 'yes' || v === 'no') access[f] = v;
      else if (v !== '') rowProblems.push(`access_${f} must be yes, no or empty`);
    }
    const use = cell('property_use').toLowerCase();
    const furniture = cell('furniture').toLowerCase();
    const values: OwnerFormValues = {
      ...EMPTY_FORM,
      line1: cell('street_address'), unit: cell('unit'), city: cell('city'), state: cell('state'), zip: cell('zip'),
      use: Object.hasOwn(USE_WORDS, use) ? USE_WORDS[use]! : use,
      bedrooms: cell('bedrooms'), bathrooms: cell('bathrooms'), rent: cell('monthly_rent'), livingArea: cell('living_area_sqft'),
      availableFrom: cell('available_from'), minLease: cell('shortest_lease_months'),
      furnished: Object.hasOwn(FURNITURE_WORDS, furniture) ? FURNITURE_WORDS[furniture]! : furniture,
      propertyType: cell('building_type').toLowerCase(), yearBuilt: cell('year_built'), parking: cell('parking_spaces'), floor: cell('entrance_floor'),
      utilities: utilitiesRaw === 'none' ? [] : utilitiesRaw.split(';').map((w) => w.trim()).filter(Boolean),
      utilitiesNone: utilitiesRaw === 'none',
      pets: list('pets_accepted', PET_WORDS, 'pets_accepted'), access,
      contactName: cell('contact_name'), email: cell('contact_email'), phone: cell('contact_phone'), channel: cell('ask_by').toLowerCase(),
      vacantNow: cell('empty_now').toLowerCase() === 'yes',
      // The file carries the owner's one statement, ticked on the page for the whole file.
      attest: true,
    };
    if (yourId === TEMPLATE_EXAMPLE.your_unit_id && cell('street_address').toLowerCase() === TEMPLATE_EXAMPLE.street_address.toLowerCase()) {
      rowProblems.push('This is the template\'s made-up example row. Delete it from the file.');
    }
    const checked = submissionFrom(values, 'check-only');
    if (!checked.ok) {
      rowProblems.push(...Object.entries(checked.errors).map(([field, message]) =>
        `${COLUMN_OF[field as keyof FormErrors] ?? field}: ${field === 'state' ? 'Use the two-letter state code, for example UT.' : message}`));
    }
    if (rowProblems.length) problems.push({ line, yourId, problems: rowProblems });
    else rows.push({ line, yourId, values });
  });
  return { ok: true, rows, problems };
}

/** Which column a form field comes from, for saying where a problem is. */
const COLUMN_OF: Partial<Record<keyof FormErrors, string>> = {
  line1: 'street_address', city: 'city', state: 'state', zip: 'zip', use: 'property_use', bedrooms: 'bedrooms', bathrooms: 'bathrooms',
  rent: 'monthly_rent', livingArea: 'living_area_sqft', availableFrom: 'available_from', minLease: 'shortest_lease_months', furnished: 'furniture',
  propertyType: 'building_type', yearBuilt: 'year_built', parking: 'parking_spaces', floor: 'entrance_floor', utilities: 'utilities_included',
  pets: 'pets_accepted', contactName: 'contact_name', email: 'contact_email', phone: 'contact_phone', channel: 'ask_by',
};

/** The template's made-up example row. A file that still carries it has its row refused. */
const TEMPLATE_EXAMPLE: Readonly<Record<string, string>> & { your_unit_id: string; street_address: string } = {
  your_unit_id: 'CABIN-12', street_address: '12 Example Lane', city: 'Exampleville', state: 'UT', zip: '84000', property_use: 'vacation_rental',
  bedrooms: '2', bathrooms: '1.5', monthly_rent: '1850', utilities_included: 'water;trash', pets_accepted: 'dogs', access_ramp: 'yes',
  contact_name: 'Example Manager', contact_email: 'manager@example.invalid', ask_by: 'email', empty_now: 'yes',
};

/** The template: the header and one made-up example row. */
export function templateCsv(): string {
  const example = TEMPLATE_EXAMPLE;
  const quote = (v: string) => (/[",\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
  return `${COLUMNS.map((c) => c.name).join(',')}\r\n${COLUMNS.map((c) => quote(example[c.name] ?? '')).join(',')}\r\n`;
}
