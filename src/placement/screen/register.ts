import { ACCESSIBILITY_FEATURES, ANCHOR_KINDS, PET_TYPES, type AccessibilityFeature, type AnchorKind, type GeoPoint, type PetType } from '../../domain/types.js';
import type { Address } from '../../intake/canonical.js';
import type { GeocodeResult } from '../../intake/geocoding/geocoder.js';
import { STATE_CODES } from '../../owner/form.js';
import { html, type Safe } from '../../review/screen/html.js';
import { layout, type PageContext } from '../../review/screen/pages.js';

/**
 * Registering a household from the staff screen. A caseworker interviews the
 * survivor and enters what matching needs: the case ID from the system of
 * record, how many people, the accessibility features they need, their pets,
 * the places they need to stay near, and the priority tier FEMA gave them.
 *
 * Nothing else is asked for, and nothing else is kept (src/domain/types.ts):
 * no name, contact detail or demographic field. The page says so.
 *
 * A place is given as a street address, which the screen's geocoder turns into
 * a map location under the same rules as a landlord's address, or as a
 * latitude and longitude when the geocoder refuses it or the screen has none.
 */

/** How many places a household may name on the form. */
export const ANCHOR_ROWS = 3;
/** A case ID from the system of record: letters, digits and dashes, with at least one digit (a name has none). */
const CASE_ID = /^(?=.*\d)[A-Za-z0-9][A-Za-z0-9-]{0,39}$/;
/** Written the way a Social Security number is. Refused, so one cannot be kept by mistake in place of a case ID. */
const SSN_SHAPE = /^\d{3}-\d{2}-\d{4}$/;
/** A location typed by hand needs this many decimal places, about 11 m, as for a reviewer placing a record. */
const COORDINATE = /^-?\d{1,3}\.\d{4,}$/;
export const MAX_PRIORITY_TIER = 99;

const ANCHOR_LABELS: Readonly<Record<AnchorKind, string>> = {
  damaged_dwelling: 'The damaged home',
  school: 'A school',
  work: 'A place of work',
  medical: 'Medical care',
  other: 'Somewhere else',
};
const PET_LABELS: Readonly<Record<PetType, string>> = { dog: 'Dog', cat: 'Cat', other: 'Another kind of pet' };
const words = (code: string) => code.replaceAll('_', ' ');

export interface AnchorValues { kind: string; line1: string; city: string; state: string; zip: string; lat: string; lon: string }

/** What the caseworker typed, as typed. Every field is text, so a refused form can be shown again exactly. */
export interface HouseholdFormValues {
  caseId: string;
  size: string;
  tier: string;
  accessibility: string[];
  pets: string[];
  anchors: AnchorValues[];
}

export type HouseholdFormErrors = Partial<Record<string, string>>;

export function blankHouseholdForm(): HouseholdFormValues {
  return {
    caseId: '', size: '', tier: '', accessibility: [], pets: [],
    anchors: Array.from({ length: ANCHOR_ROWS }, () => ({ kind: '', line1: '', city: '', state: '', zip: '', lat: '', lon: '' })),
  };
}

export function householdValuesFrom(form: URLSearchParams): HouseholdFormValues {
  const get = (name: string) => form.get(name) ?? '';
  return {
    caseId: get('caseId'),
    size: get('size'),
    tier: get('tier'),
    accessibility: form.getAll('accessibility'),
    pets: form.getAll('pets'),
    anchors: Array.from({ length: ANCHOR_ROWS }, (_, i) => ({
      kind: get(`a${i}-kind`), line1: get(`a${i}-line1`), city: get(`a${i}-city`), state: get(`a${i}-state`), zip: get(`a${i}-zip`), lat: get(`a${i}-lat`), lon: get(`a${i}-lon`),
    })),
  };
}

/** A place to stay near, before it has a map location: either an address to look up or a point given by hand. */
export type AnchorRequest = { row: number; kind: AnchorKind } & ({ address: Address } | { location: GeoPoint });

export interface HouseholdRequest {
  caseId: string;
  householdSize: number;
  priorityTier: number;
  requiredAccessibility: AccessibilityFeature[];
  pets: PetType[];
  anchors: AnchorRequest[];
}

const isOneOf = <T extends string>(list: readonly T[], value: string): value is T => (list as readonly string[]).includes(value);

function wholeIn(text: string, min: number, max: number): number | null {
  const t = text.trim();
  if (!/^\d+$/.test(t)) return null;
  const n = Number(t);
  return n >= min && n <= max ? n : null;
}

/** Checks the form. Says what is wrong field by field, or gives what to register. Looks nothing up. */
export function householdRequestFrom(values: HouseholdFormValues): { ok: true; request: HouseholdRequest } | { ok: false; errors: HouseholdFormErrors } {
  const errors: HouseholdFormErrors = {};
  const caseId = values.caseId.trim();
  if (SSN_SHAPE.test(caseId)) errors.caseId = 'This looks like a Social Security number. Enter the case ID from the system of record instead. A Social Security number must never be kept here.';
  else if (!CASE_ID.test(caseId)) errors.caseId = 'Enter the case ID from the system of record: letters, digits and dashes, up to 40 characters, with at least one digit. Never a name.';
  const householdSize = wholeIn(values.size, 1, 30);
  if (householdSize === null) errors.size = 'Enter the number of people, from 1 to 30.';
  const priorityTier = wholeIn(values.tier, 0, MAX_PRIORITY_TIER);
  if (priorityTier === null) errors.tier = `Enter the priority tier FEMA gave the household, a whole number from 0 to ${MAX_PRIORITY_TIER}.`;
  const accessibility = [...new Set(values.accessibility)];
  if (!accessibility.every((a) => isOneOf(ACCESSIBILITY_FEATURES, a))) errors.accessibility = 'Choose from the list.';
  const pets = [...new Set(values.pets)];
  if (!pets.every((p) => isOneOf(PET_TYPES, p))) errors.pets = 'Choose from the list.';

  const anchors: AnchorRequest[] = [];
  values.anchors.forEach((a, row) => {
    const typed = [a.line1, a.city, a.state, a.zip, a.lat, a.lon].some((v) => v.trim() !== '');
    if (a.kind === '') {
      if (typed) errors[`a${row}-kind`] = 'Say what this place is, or clear the row.';
      return;
    }
    if (!isOneOf(ANCHOR_KINDS, a.kind)) {
      errors[`a${row}-kind`] = 'Choose from the list.';
      return;
    }
    const lat = a.lat.trim();
    const lon = a.lon.trim();
    const addressTyped = [a.line1, a.city, a.state, a.zip].some((v) => v.trim() !== '');
    if ((lat !== '' || lon !== '') && addressTyped) {
      errors[`a${row}-lat`] = 'Give the address or the latitude and longitude, not both: clear one of them.';
      return;
    }
    if (lat !== '' || lon !== '') {
      if (!COORDINATE.test(lat) || Number(lat) < -90 || Number(lat) > 90) errors[`a${row}-lat`] = 'Enter the latitude in degrees with at least four decimal places, for example 40.7608.';
      if (!COORDINATE.test(lon) || Number(lon) < -180 || Number(lon) > 180) errors[`a${row}-lon`] = 'Enter the longitude in degrees with at least four decimal places, for example -111.8910.';
      if (!errors[`a${row}-lat`] && !errors[`a${row}-lon`]) anchors.push({ row, kind: a.kind, location: { lat: Number(lat), lon: Number(lon) } });
      return;
    }
    const state = a.state.trim().toUpperCase();
    const zip = a.zip.trim();
    if (!a.line1.trim()) errors[`a${row}-line1`] = 'Enter the street address, or give the latitude and longitude instead.';
    if (!a.city.trim()) errors[`a${row}-city`] = 'Enter the city or town.';
    if (!isOneOf(STATE_CODES, state)) errors[`a${row}-state`] = 'Enter the two-letter state code, for example UT.';
    if (!/^\d{5}(-\d{4})?$/.test(zip)) errors[`a${row}-zip`] = 'Enter a five-digit ZIP code, for example 84101.';
    if (a.line1.trim() && a.city.trim() && isOneOf(STATE_CODES, state) && /^\d{5}(-\d{4})?$/.test(zip)) {
      anchors.push({ row, kind: a.kind, address: { line1: a.line1.trim(), unit: null, city: a.city.trim(), state, postalCode: zip } });
    }
  });
  const homes = values.anchors.filter((a) => a.kind === 'damaged_dwelling').length;
  if (homes === 0) errors['a0-kind'] ??= 'Give the damaged home as one of the places. Matching measures from it, and a household without it would be placed as if distance did not matter.';
  if (homes > 1) errors['a0-kind'] ??= 'Give the damaged home once.';
  if (Object.keys(errors).length > 0) return { ok: false, errors };
  return { ok: true, request: { caseId, householdSize: householdSize!, priorityTier: priorityTier!, requiredAccessibility: accessibility as AccessibilityFeature[], pets: pets as PetType[], anchors } };
}

export interface LocatedAnchor { row: number; kind: AnchorKind; location: GeoPoint; fromAddress: boolean }

/**
 * Gives every place a map location. An address the geocoder refuses, or any
 * address when there is no geocoder, is an error on that row: the caseworker
 * checks it or gives the point by hand.
 */
export async function locateAnchors(
  anchors: readonly AnchorRequest[], geocode: ((address: Address) => Promise<GeocodeResult>) | null,
): Promise<{ ok: true; anchors: LocatedAnchor[] } | { ok: false; errors: HouseholdFormErrors }> {
  const errors: HouseholdFormErrors = {};
  const located: LocatedAnchor[] = [];
  for (const a of anchors) {
    if ('location' in a) {
      located.push({ row: a.row, kind: a.kind, location: a.location, fromAddress: false });
      continue;
    }
    if (!geocode) {
      errors[`a${a.row}-line1`] = 'This screen was started without street data, so an address cannot be looked up. Give the latitude and longitude instead.';
      continue;
    }
    const found = await geocode(a.address);
    if (found.ok) located.push({ row: a.row, kind: a.kind, location: found.location, fromAddress: true });
    else errors[`a${a.row}-line1`] = `The address could not be placed on the map: ${found.reason} Check it, or give the latitude and longitude instead.`;
  }
  return Object.keys(errors).length > 0 ? { ok: false, errors } : { ok: true, anchors: located };
}

function fieldError(errors: HouseholdFormErrors, field: string): Safe | '' {
  return errors[field] ? html`<p class="field-error" id="${field}-error"><span class="sr">Error: </span>${errors[field]}</p>` : '';
}

function described(errors: HouseholdFormErrors, field: string, hint?: string): Safe {
  const ids = [hint, errors[field] ? `${field}-error` : undefined].filter(Boolean);
  return html`${ids.length ? html` aria-describedby="${ids.join(' ')}"` : ''}${errors[field] ? html` aria-invalid="true"` : ''}`;
}

function textField(errors: HouseholdFormErrors, field: string, label: string, value: string, hint?: string, extra: Safe | '' = ''): Safe {
  return html`<div class="field${errors[field] ? ' has-error' : ''}">
<label for="${field}">${label}</label>
${hint ? html`<p class="hint" id="${field}-hint">${hint}</p>` : ''}
${fieldError(errors, field)}
<input type="text" id="${field}" name="${field}" value="${value}"${described(errors, field, hint ? `${field}-hint` : undefined)}${extra}>
</div>`;
}

function anchorRow(errors: HouseholdFormErrors, a: AnchorValues, row: number): Safe {
  const f = (name: string) => `a${row}-${name}`;
  return html`<fieldset class="anchor">
<legend>Place ${row + 1}</legend>
<div class="field${errors[f('kind')] ? ' has-error' : ''}">
<label for="${f('kind')}">What it is</label>
${fieldError(errors, f('kind'))}
<select id="${f('kind')}" name="${f('kind')}"${described(errors, f('kind'))}>
<option value=""${a.kind === '' ? html` selected` : ''}>No place in this row</option>
${ANCHOR_KINDS.map((k) => html`<option value="${k}"${a.kind === k ? html` selected` : ''}>${ANCHOR_LABELS[k]}</option>`)}
</select>
</div>
${textField(errors, f('line1'), 'Street address', a.line1, undefined, html` autocomplete="off"`)}
${textField(errors, f('city'), 'City or town', a.city)}
${textField(errors, f('state'), 'State', a.state, undefined, html` maxlength="2"`)}
${textField(errors, f('zip'), 'ZIP code', a.zip, undefined, html` inputmode="numeric"`)}
<p class="hint">Or, if the address cannot be found, the map location:</p>
${textField(errors, f('lat'), 'Latitude', a.lat, undefined, html` inputmode="decimal"`)}
${textField(errors, f('lon'), 'Longitude', a.lon, undefined, html` inputmode="decimal"`)}
</fieldset>`;
}

export function registerHouseholdPage(ctx: PageContext, values: HouseholdFormValues, state: { errors?: HouseholdFormErrors; error?: string; canGeocode: boolean }): string {
  const errors = state.errors ?? {};
  const count = Object.keys(errors).length;
  const message = state.error
    ? { kind: 'alert' as const, text: state.error }
    : count > 0 ? { kind: 'alert' as const, text: `The household was not registered. ${count === 1 ? 'One answer needs' : `${count} answers need`} changing; each is marked below.` } : undefined;
  const checks = (field: 'accessibility' | 'pets', legend: string, hint: string, choices: readonly { value: string; label: string }[], chosen: readonly string[]) => html`<fieldset class="field${errors[field] ? ' has-error' : ''}"${errors[field] ? html` aria-describedby="${field}-error"` : ''}>
<legend>${legend}</legend>
<p class="hint">${hint}</p>
${fieldError(errors, field)}
${choices.map((c) => html`<label><input type="checkbox" name="${field}" value="${c.value}"${chosen.includes(c.value) ? html` checked` : ''}> ${c.label}</label>`)}
</fieldset>`;
  const body = html`
<p>Enter what matching needs to find this household a unit. The household is matched from the next match run.</p>
<div class="info"><p>Do not enter a name, phone number, email address, Social Security number or any other personal detail. This screen keeps none of them. The household's file stays in the system of record, under its case ID.</p></div>
<form class="decision wide" method="post" action="/households/new" novalidate>
<input type="hidden" name="csrf" value="${ctx.csrfToken}">
${textField(errors, 'caseId', 'Case ID', values.caseId, 'From the system of record, exactly as it is written there.', html` autocomplete="off" spellcheck="false"`)}
${textField(errors, 'size', 'Number of people in the household', values.size, undefined, html` inputmode="numeric"`)}
${textField(errors, 'tier', 'Priority tier', values.tier, 'As FEMA assigned it. Lower numbers are matched first.', html` inputmode="numeric"`)}
${checks('accessibility', 'Accessibility features someone in the household needs', 'A unit is proposed only if it is recorded as having every feature ticked here. Leave all unticked if none is needed.', ACCESSIBILITY_FEATURES.map((a) => ({ value: a, label: words(a).replace(/^./, (c) => c.toUpperCase()).replace('32in', '32-inch') })), values.accessibility)}
${checks('pets', 'Pets', 'A service or assistance animal is not a pet. Do not tick anything for one: a unit that allows no pets must still be offered.', PET_TYPES.map((p) => ({ value: p, label: PET_LABELS[p] })), values.pets)}
<h2 id="places">Places the household needs to stay near</h2>
<p class="hint">Up to ${ANCHOR_ROWS}. Units far from these are proposed last, or not at all, under the matching settings in force.${state.canGeocode ? ' An address is placed on the map from street data; if it cannot be, give the latitude and longitude.' : ' This screen has no street data, so give each place as a latitude and longitude.'}</p>
${values.anchors.map((a, row) => anchorRow(errors, a, row))}
<button type="submit">Register the household</button>
</form>`;
  return layout(ctx, 'Register a household', body, message);
}

/**
 * Where a place may be. The damaged home must be inside the declared area,
 * and every other place inside the commute perimeter, which is the farthest
 * any unit is drawn from: a place outside it can only be a mistake (a sign
 * left off, coordinates from elsewhere) or somewhere no unit could be near.
 */
export type PlaceCheck = (location: GeoPoint) => Promise<{ insideDeclaredArea: boolean; insideCommutePerimeter: boolean }>;

export async function checkAnchorAreas(
  anchors: readonly LocatedAnchor[], check: PlaceCheck,
): Promise<HouseholdFormErrors> {
  const errors: HouseholdFormErrors = {};
  for (const a of anchors) {
    const where = await check(a.location);
    const at = `${a.location.lat.toFixed(4)}, ${a.location.lon.toFixed(4)}`;
    const field = `a${a.row}-${a.fromAddress ? 'line1' : 'lat'}`;
    if (a.kind === 'damaged_dwelling' && !where.insideDeclaredArea) {
      errors[field] = `The damaged home is placed at ${at}, which is outside this disaster's declared area. Check the address or the coordinates (a minus sign left off a longitude is a common slip).`;
    } else if (!where.insideCommutePerimeter) {
      errors[field] = `This place is at ${at}, outside the area this disaster's units are drawn from. Check the address or the coordinates, or leave the place out.`;
    }
  }
  return errors;
}
