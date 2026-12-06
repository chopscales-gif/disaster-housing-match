import { z } from 'zod';
import { FURNISHED_LEVELS, PROPERTY_TYPES, UTILITIES } from '../domain/details.js';
import { ACCESSIBILITY_FEATURES, PET_TYPES, type AccessibilityFeature } from '../domain/types.js';
import { phoneDigits } from '../intake/adapters/adapter.js';
import { CONTACT_CHANNELS, PO_BOX, PROPERTY_USES } from '../intake/canonical.js';
import { photosNamed } from '../ui/photos.js';

/**
 * The owner's form, read from what the browser sent and turned into a
 * landlord-entry record (src/intake/adapters/landlord-entry.ts). Pure: no
 * database, no network.
 *
 * Every check here gives the owner a plain reason next to the field. Intake
 * checks the record again; this only saves the owner a round trip and keeps
 * intake's technical wording off the page.
 *
 * The wording of every label is ours. FEMA has not reviewed it
 * (docs/ASSUMPTIONS.md, "Owner screen").
 */

/**
 * What the owner says by ticking the box. A statement, not proof: nothing
 * checks that the person owns or manages the unit. The wording is a
 * placeholder for FEMA to set, and the version is kept with every record so a
 * later change of wording does not blur what an earlier owner agreed to.
 */
export const ATTESTATION = {
  version: 'placeholder-2026-11-23',
  text: 'I own or manage this unit and have the right to let it. What I have entered is true to the best of my knowledge.',
} as const;

export const USE_CHOICES: readonly { value: (typeof PROPERTY_USES)[number]; label: string }[] = [
  { value: 'vacation_rental', label: 'Vacation rental' },
  { value: 'corporate_housing', label: 'Corporate housing' },
  { value: 'second_home', label: 'A second home' },
  { value: 'general_rental', label: 'An ordinary rental, offered to anyone' },
  { value: 'unknown', label: 'Something else, or not sure' },
];

export const FEATURE_LABELS: Readonly<Record<AccessibilityFeature, string>> = {
  zero_step_entry: 'An entrance with no steps',
  ramp: 'A ramp to the entrance',
  ground_floor_or_elevator: 'The unit is on the ground floor, or reached by an elevator',
  single_story: 'All rooms are on one level',
  door_32in_clear: 'Every doorway is at least 32 inches wide when the door is open',
  roll_in_shower: 'A shower with no curb or step to cross',
  grab_bars: 'Grab bars by the toilet and in the bath or shower',
  accessible_kitchen: 'A kitchen a person in a wheelchair can use',
  accessible_bathroom: 'A bathroom a person in a wheelchair can use',
};

export const PET_LABELS: Readonly<Record<(typeof PET_TYPES)[number], string>> = { dog: 'Dogs', cat: 'Cats', other: 'Other pets' };
export const UTILITY_LABELS: Readonly<Record<(typeof UTILITIES)[number], string>> = {
  electricity: 'Electricity', gas: 'Gas', water: 'Water', sewer: 'Sewer', trash: 'Trash collection', internet: 'Internet',
};
export const FURNISHED_LABELS: Readonly<Record<(typeof FURNISHED_LEVELS)[number], string>> = { furnished: 'Furnished', partially: 'Partly furnished', unfurnished: 'Unfurnished' };
export const TYPE_LABELS: Readonly<Record<(typeof PROPERTY_TYPES)[number], string>> = {
  house: 'House', apartment: 'Apartment', condo: 'Condominium', townhouse: 'Townhouse', duplex: 'Duplex', manufactured_home: 'Manufactured home', other: 'Other',
};
export const CHANNEL_LABELS: Readonly<Record<(typeof CONTACT_CHANNELS)[number], string>> = { text: 'Text message', email: 'Email' };

/** The states, the District of Columbia and the territories, by their postal codes. */
export const STATE_CODES = [
  'AL', 'AK', 'AZ', 'AR', 'CA', 'CO', 'CT', 'DE', 'DC', 'FL', 'GA', 'HI', 'ID', 'IL', 'IN', 'IA', 'KS', 'KY', 'LA', 'ME', 'MD', 'MA', 'MI', 'MN', 'MS', 'MO',
  'MT', 'NE', 'NV', 'NH', 'NJ', 'NM', 'NY', 'NC', 'ND', 'OH', 'OK', 'OR', 'PA', 'RI', 'SC', 'SD', 'TN', 'TX', 'UT', 'VT', 'VA', 'WA', 'WV', 'WI', 'WY',
  'AS', 'GU', 'MP', 'PR', 'VI',
] as const;

/** What the owner typed, as typed. Every field is text, so a refused form can be shown again exactly. */
export interface OwnerFormValues {
  line1: string; unit: string; city: string; state: string; zip: string;
  use: string;
  bedrooms: string; bathrooms: string; rent: string; livingArea: string;
  availableFrom: string; minLease: string; furnished: string; propertyType: string; yearBuilt: string; parking: string; floor: string;
  utilities: string[]; utilitiesNone: boolean;
  pets: string[];
  access: Partial<Record<AccessibilityFeature, 'yes' | 'no'>>;
  contactName: string; email: string; phone: string; channel: string;
  vacantNow: boolean;
  attest: boolean;
  /** The photographs chosen for the unit (names in public/assets/photos). Shown with the unit; matching does not read them. */
  photos: string[];
}

export const EMPTY_FORM: OwnerFormValues = {
  line1: '', unit: '', city: '', state: '', zip: '', use: '',
  bedrooms: '', bathrooms: '', rent: '', livingArea: '',
  availableFrom: '', minLease: '', furnished: '', propertyType: '', yearBuilt: '', parking: '', floor: '',
  utilities: [], utilitiesNone: false, pets: [], access: {},
  contactName: '', email: '', phone: '', channel: '', vacantNow: false, attest: false, photos: [],
};

/** The most photographs one unit carries. */
export const MAX_PHOTOS = 6;

/** Longest text accepted in any one field. */
const MAX_TEXT = 200;

export function readOwnerForm(form: URLSearchParams): OwnerFormValues {
  const one = (name: string) => (form.get(name) ?? '').slice(0, MAX_TEXT);
  const access: OwnerFormValues['access'] = {};
  for (const feature of ACCESSIBILITY_FEATURES) {
    const answer = form.get(`access_${feature}`);
    if (answer === 'yes' || answer === 'no') access[feature] = answer;
  }
  return {
    line1: one('line1'), unit: one('unit'), city: one('city'), state: one('state'), zip: one('zip'), use: one('use'),
    bedrooms: one('bedrooms'), bathrooms: one('bathrooms'), rent: one('rent'), livingArea: one('livingArea'),
    availableFrom: one('availableFrom'), minLease: one('minLease'), furnished: one('furnished'), propertyType: one('propertyType'),
    yearBuilt: one('yearBuilt'), parking: one('parking'), floor: one('floor'),
    utilities: form.getAll('utilities').slice(0, UTILITIES.length + 1), utilitiesNone: form.get('utilitiesNone') === 'yes',
    pets: form.getAll('pets').slice(0, PET_TYPES.length + 1), access,
    contactName: one('contactName'), email: one('email'), phone: one('phone'), channel: one('channel'),
    vacantNow: form.get('vacantNow') === 'yes', attest: form.get('attest') === 'yes',
    photos: [...new Set(form.getAll('photos'))].slice(0, MAX_PHOTOS + 1),
  };
}

export type FormErrors = Partial<Record<keyof OwnerFormValues | `access_${AccessibilityFeature}`, string>>;

const isOneOf = <T extends string>(list: readonly T[], value: string): value is T => (list as readonly string[]).includes(value);

/** A whole number from the text, or undefined when the text is not one, or null when it is empty. */
function whole(text: string, min: number, max: number): number | null | undefined {
  const t = text.trim();
  if (t === '') return null;
  if (!/^-?\d+$/.test(t)) return undefined;
  const n = Number(t);
  return n >= min && n <= max ? n : undefined;
}

/**
 * The record the form makes, or what is wrong with it. The submission id is
 * the screen's, never the owner's: it names the unit for as long as the owner
 * offers it.
 */
export function submissionFrom(values: OwnerFormValues, submissionId: string): { ok: true; payload: Record<string, unknown> } | { ok: false; errors: FormErrors } {
  const errors: FormErrors = {};
  const need = (field: keyof OwnerFormValues, value: string, message: string) => {
    if (!value.trim()) errors[field] = message;
  };
  need('line1', values.line1, 'Enter the street address.');
  if (PO_BOX.test(values.line1)) errors.line1 = 'Enter the street address of the home itself. A P.O. box is a mailing address, not a home.';
  need('city', values.city, 'Enter the city or town.');
  const state = values.state.trim().toUpperCase();
  if (!isOneOf(STATE_CODES, state)) errors.state = 'Choose the state.';
  const zip = values.zip.trim();
  if (!/^\d{5}(-\d{4})?$/.test(zip)) errors.zip = 'Enter a five-digit ZIP code, for example 84101.';
  if (!isOneOf(PROPERTY_USES, values.use)) errors.use = 'Say how the property is used.';

  const bedrooms = whole(values.bedrooms, 0, 20);
  if (bedrooms === null || bedrooms === undefined) errors.bedrooms = 'Enter the number of bedrooms, from 0 for a studio to 20.';
  const bathText = values.bathrooms.trim();
  const bathrooms = bathText === '' ? null : /^\d{1,2}(\.[05])?$/.test(bathText) ? Number(bathText) : undefined;
  if (bathrooms === undefined || (bathrooms !== null && bathrooms > 20)) errors.bathrooms = 'Enter bathrooms as a number, using .5 for a half bathroom, for example 1.5.';
  const rentText = values.rent.trim().replace(/^\$/, '').replace(/,/g, '');
  const rent = /^\d{1,6}(\.\d{1,2})?$/.test(rentText) ? Number(rentText) : NaN;
  if (!(rent > 0 && rent <= 100_000)) errors.rent = 'Enter the monthly rent in dollars, for example 1850 or 1850.50.';
  const livingArea = whole(values.livingArea, 1, 100_000);
  if (livingArea === undefined) errors.livingArea = 'Enter the living area as a whole number of square feet, or leave it empty.';

  const availableFrom = values.availableFrom.trim();
  if (availableFrom && !z.iso.date().safeParse(availableFrom).success) errors.availableFrom = 'Enter a date as YYYY-MM-DD, or leave it empty.';
  const minLease = whole(values.minLease, 1, 120);
  if (minLease === undefined) errors.minLease = 'Enter the shortest lease as a whole number of months from 1 to 120, or leave it empty.';
  if (values.furnished && !isOneOf(FURNISHED_LEVELS, values.furnished)) errors.furnished = 'Choose one, or leave it empty.';
  if (values.propertyType && !isOneOf(PROPERTY_TYPES, values.propertyType)) errors.propertyType = 'Choose one, or leave it empty.';
  const yearBuilt = whole(values.yearBuilt, 1600, 2100);
  if (yearBuilt === undefined) errors.yearBuilt = 'Enter a four-digit year, or leave it empty.';
  const parking = whole(values.parking, 0, 50);
  if (parking === undefined) errors.parking = 'Enter a whole number from 0 to 50, or leave it empty.';
  const floor = whole(values.floor, -5, 200);
  if (floor === undefined) errors.floor = 'Enter the floor as a whole number, 1 for the ground floor, or leave it empty.';

  const utilities = [...new Set(values.utilities)];
  if (!utilities.every((u) => isOneOf(UTILITIES, u))) errors.utilities = 'Choose from the list.';
  if (values.utilitiesNone && utilities.length > 0) errors.utilities = 'You ticked "None" and also named utilities. Choose one or the other.';
  const pets = [...new Set(values.pets)];
  if (!pets.every((p) => isOneOf(PET_TYPES, p))) errors.pets = 'Choose from the list.';

  need('contactName', values.contactName, 'Enter the name FEMA should ask for.');
  const email = values.email.trim().toLowerCase();
  if (email && !z.email().safeParse(email).success) errors.email = 'Enter an email address, for example name@example.com.';
  const phone = values.phone.trim() ? phoneDigits(values.phone) : '';
  if (phone && !/^\d{11,15}$/.test(phone)) errors.phone = 'Enter a phone number with its area code, for example 801 555 0100.';
  if (!isOneOf(CONTACT_CHANNELS, values.channel)) errors.channel = 'Choose how FEMA should ask you whether the unit is still available.';
  else if (values.channel === 'email' && !email) errors.email = 'You chose email: enter the address.';
  else if (values.channel === 'text' && !phone) errors.phone = 'You chose text messages: enter the phone number.';

  if (!values.attest) errors.attest = 'Tick the box to confirm this, or the unit cannot be offered.';
  if (values.photos.length > MAX_PHOTOS) errors.photos = `Choose at most ${MAX_PHOTOS} photographs.`;
  else if (photosNamed(values.photos).length !== values.photos.length) errors.photos = 'Choose photographs from the ones shown.';
  if (Object.keys(errors).length > 0) return { ok: false, errors };

  return {
    ok: true,
    payload: {
      submissionId,
      address: { line1: values.line1.trim(), unit: values.unit.trim() || null, city: values.city.trim(), state, postalCode: zip },
      bedrooms,
      monthlyRentDollars: rent,
      petsAllowed: pets,
      propertyUse: values.use,
      accessibilityAnswers: Object.fromEntries(Object.entries(values.access).map(([feature, answer]) => [feature, answer === 'yes'])),
      contact: { displayName: values.contactName.trim(), email: email || null, phone: phone || null, preferredChannel: values.channel },
      vacantNow: values.vacantNow,
      bathrooms, livingAreaSqft: livingArea, availableFrom: availableFrom || null, minLeaseMonths: minLease,
      furnished: values.furnished || null, utilitiesIncluded: values.utilitiesNone ? [] : utilities.length ? utilities.sort() : null,
      parkingSpaces: parking, floorLevel: floor, propertyType: values.propertyType || null, yearBuilt,
      // Not fields the adapter reads, so intake keeps them with the record as sent (units.source_extra).
      attestation: { version: ATTESTATION.version, text: ATTESTATION.text },
      ...(values.photos.length ? { photos: values.photos } : {}),
    },
  };
}

const storedSchema = z.looseObject({
  address: z.looseObject({ line1: z.string(), unit: z.string().nullish(), city: z.string(), state: z.string(), postalCode: z.string() }),
  bedrooms: z.number(), monthlyRentDollars: z.number(), petsAllowed: z.array(z.string()), propertyUse: z.string(),
  accessibilityAnswers: z.record(z.string(), z.boolean()),
  contact: z.looseObject({ displayName: z.string(), email: z.string().nullish(), phone: z.string().nullish(), preferredChannel: z.string() }),
  vacantNow: z.boolean(),
  bathrooms: z.number().nullish(), livingAreaSqft: z.number().nullish(), availableFrom: z.string().nullish(), minLeaseMonths: z.number().nullish(),
  furnished: z.string().nullish(), utilitiesIncluded: z.array(z.string()).nullish(), parkingSpaces: z.number().nullish(),
  floorLevel: z.number().nullish(), propertyType: z.string().nullish(), yearBuilt: z.number().nullish(),
  photos: z.array(z.string()).nullish(),
});

/**
 * The form filled in from a record the owner sent before, for changing it.
 * The box is never ticked for them: each record carries its own statement.
 * Null when the record is not one this form could have made.
 */
export function valuesFromSubmission(payload: unknown): OwnerFormValues | null {
  const parsed = storedSchema.safeParse(payload);
  if (!parsed.success) return null;
  const p = parsed.data;
  const text = (v: number | string | null | undefined) => (v === null || v === undefined ? '' : String(v));
  const access: OwnerFormValues['access'] = {};
  for (const feature of ACCESSIBILITY_FEATURES) {
    const answer = p.accessibilityAnswers[feature];
    if (answer !== undefined) access[feature] = answer ? 'yes' : 'no';
  }
  return {
    line1: p.address.line1, unit: p.address.unit ?? '', city: p.address.city, state: p.address.state, zip: p.address.postalCode, use: p.propertyUse,
    bedrooms: text(p.bedrooms), bathrooms: text(p.bathrooms), rent: text(p.monthlyRentDollars), livingArea: text(p.livingAreaSqft),
    availableFrom: text(p.availableFrom), minLease: text(p.minLeaseMonths), furnished: text(p.furnished), propertyType: text(p.propertyType),
    yearBuilt: text(p.yearBuilt), parking: text(p.parkingSpaces), floor: text(p.floorLevel),
    utilities: p.utilitiesIncluded ?? [], utilitiesNone: Array.isArray(p.utilitiesIncluded) && p.utilitiesIncluded.length === 0,
    pets: p.petsAllowed, access,
    contactName: p.contact.displayName, email: p.contact.email ?? '', phone: p.contact.phone ?? '', channel: p.contact.preferredChannel,
    vacantNow: false, attest: false, photos: p.photos ?? [],
  };
}
