import { z } from 'zod';
import type { UnitDetails } from '../../domain/details.js';
import type { AccessibilityFeature, AccessibilityFinding, PetType } from '../../domain/types.js';
import { contactSchema } from '../canonical.js';
import { phoneDigits, reasonsFrom, toCanonical, unreadFields, type ParseResult, type SourceAdapter, type SourceChangeTime } from './adapter.js';

/**
 * A listing record that uses RESO Data Dictionary field names, the standard
 * most MLS feeds follow. Field names and lookup values were checked against
 * Data Dictionary 2.0 and 2.1 (see docs/research/reso-and-fmr-verification.md).
 * It has only been run against synthetic records in this repository. A real
 * licensed feed will differ in which optional fields it fills and in local
 * lookup values, and needs its own check before use.
 *
 * What this adapter decides:
 * - Only active lease listings are read. A lease listing with any other status
 *   is a removal: the listing is not on offer now. A record that is not a lease
 *   listing is refused with a reason.
 * - An MLS lease listing is offered to the general public, so the property use
 *   is general_rental. That makes it a Rental Assistance referral, not Direct
 *   Lease (see program-fit.ts).
 * - Accessibility claims in a feed are marketing text nobody has checked, so
 *   they are recorded as 'unverified'.
 * - A feed never counts as the landlord confirming vacancy.
 * - The Data Dictionary has no rent field for residential leases and does not
 *   say what period ListPrice covers. Reading it as monthly rent is common
 *   practice, not a RESO rule. If the record states a payment period
 *   (LeaseAmountFrequency, Data Dictionary 2.1) other than monthly, it is refused.
 * - The listing agent's contact is optional. An email or phone that is not
 *   well formed is left out, and the listing is still taken.
 * - The optional details (bathrooms, living area and so on) never cause a
 *   record to be refused. A value that cannot be read with certainty is left
 *   as "not stated".
 * - ModificationTimestamp is read as the time the source last changed the
 *   record, on listings and removals alike, so that intake can tell an older
 *   record from a newer one. It is taken only when it is an ISO 8601 date and
 *   time that says its offset from UTC ("Z" or "+00:00", the two forms the
 *   RESO Web API Core examples show). One with no offset could mean any time
 *   zone, so it is treated as not stated, and so is one that cannot be read.
 *   A missing or unreadable timestamp never causes a record to be refused.
 *   RESO does not promise that the value never goes backwards, or say which
 *   changes move it (see docs/research/reso-and-fmr-verification.md).
 * - Nothing the feed sends is dropped. Every field this adapter does not read,
 *   and every field it reads only by interpreting it, is passed on exactly as
 *   sent (see HELD_AS_SENT). Whether that may be kept is the source's licence
 *   to decide, not this adapter's.
 */
const recordSchema = z.object({
  ListingKey: z.string().min(1),
  StandardStatus: z.string(),
  PropertyType: z.string(),
  ListPrice: z.number().positive(),
  BedroomsTotal: z.number(),
  Latitude: z.number(),
  Longitude: z.number(),
  UnparsedAddress: z.string().nullish(),
  StreetNumber: z.string().nullish(),
  StreetDirPrefix: z.string().nullish(),
  StreetName: z.string().nullish(),
  StreetSuffix: z.string().nullish(),
  StreetDirSuffix: z.string().nullish(),
  UnitNumber: z.string().nullish(),
  City: z.string(),
  StateOrProvince: z.string(),
  PostalCode: z.string(),
  PetsAllowed: z.array(z.string()).nullish(),
  AccessibilityFeatures: z.array(z.string()).nullish(),
  ListAgentFullName: z.string().nullish(),
  ListAgentEmail: z.string().nullish(),
  ListAgentPreferredPhone: z.string().nullish(),
  LeaseAmountFrequency: z.string().nullish(),
  // Optional details. Any shape is accepted here and checked field by field below.
  BathroomsFull: z.unknown().optional(),
  BathroomsHalf: z.unknown().optional(),
  BathroomsThreeQuarter: z.unknown().optional(),
  BathroomsOneQuarter: z.unknown().optional(),
  BathroomsPartial: z.unknown().optional(),
  LivingArea: z.unknown().optional(),
  LivingAreaUnits: z.unknown().optional(),
  AvailabilityDate: z.unknown().optional(),
  LeaseTerm: z.unknown().optional(),
  Furnished: z.unknown().optional(),
  OwnerPays: z.unknown().optional(),
  ParkingTotal: z.unknown().optional(),
  PropertySubType: z.unknown().optional(),
  YearBuilt: z.unknown().optional(),
});
type ResoRecord = z.infer<typeof recordSchema>;

/**
 * Fields the adapter reads by interpreting them, so the canonical listing does
 * not carry everything they said. They are passed on as sent, next to the
 * fields the adapter does not read at all.
 */
const HELD_AS_SENT = [
  'UnparsedAddress', 'PetsAllowed', 'AccessibilityFeatures',
  'BathroomsFull', 'BathroomsHalf', 'BathroomsThreeQuarter', 'BathroomsOneQuarter', 'BathroomsPartial',
  'LivingArea', 'LivingAreaUnits', 'AvailabilityDate', 'LeaseTerm', 'Furnished', 'OwnerPays', 'ParkingTotal',
  'PropertySubType', 'YearBuilt',
] as const satisfies readonly (keyof ResoRecord)[];
const AGENT_FIELDS = ['ListAgentFullName', 'ListAgentEmail', 'ListAgentPreferredPhone'] as const;

/** All a record needs for us to see it is no longer on offer. A feed may send little else with it. */
const statusSchema = z.object({
  // Trimmed, as a listing's identifier is, so a removal finds the unit it names.
  ListingKey: z.string().trim().min(1),
  StandardStatus: z.string().min(1),
  PropertyType: z.string().nullish(),
});

const LEASE_PROPERTY_TYPE = 'Residential Lease';
const ACTIVE_STATUS = 'Active';

/** Values that qualify the answer so much that we cannot say which pets are accepted. */
const PET_CONDITIONS = new Set(['Call', 'Breed Restrictions', 'Number Limit', 'Size Limit', 'See Remarks']);

/**
 * Reads the PetsAllowed list. RESO defines "Yes" as "All pets are allowed".
 * Any condition (call first, see remarks, breed, size or number limits) means
 * we do not know, and the unit is recorded as accepting no pets until a person
 * asks. "Birds OK" (2.1) and local values are ignored.
 */
function petsFrom(values: readonly string[]): PetType[] {
  if (values.includes('No') || values.some((v) => PET_CONDITIONS.has(v))) return [];
  const pets = new Set<PetType>();
  if (values.includes('Yes')) { pets.add('dog'); pets.add('cat'); pets.add('other'); }
  if (values.includes('Dogs OK')) pets.add('dog');
  if (values.includes('Cats OK')) pets.add('cat');
  return [...pets];
}

/** Only values whose meaning lines up with one of our features. Everything else is ignored. */
const ACCESSIBILITY_VALUES: Readonly<Record<string, AccessibilityFeature>> = {
  'Accessible Approach with Ramp': 'ramp',
  'Accessible Kitchen': 'accessible_kitchen',
  'Accessible Full Bath': 'accessible_bathroom',
};

/**
 * The street line. The direction before the street name and the one after it
 * are separate fields in the Data Dictionary (StreetDirPrefix, StreetDirSuffix).
 * Without them "210 E 400 S" and "210 W 400 S" would read as one address.
 */
function line1From(r: ResoRecord): string {
  const parts = [r.StreetNumber, r.StreetDirPrefix, r.StreetName, r.StreetSuffix, r.StreetDirSuffix]
    .map((p) => p?.trim())
    .filter(Boolean);
  if (r.StreetNumber?.trim() && r.StreetName?.trim()) return parts.join(' ');
  // Fall back to the single-line address, keeping only the street part.
  return r.UnparsedAddress?.split(',')[0]?.trim() ?? '';
}

/** The agent's phone, or null when it is not a usable number. */
function agentPhone(value: string | null | undefined): string | null {
  const digits = phoneDigits(value ?? '');
  return contactSchema.shape.phone.safeParse(digits).success ? digits : null;
}

/** The agent's email, or null when it is not well formed. */
function agentEmail(value: string | null | undefined): string | null {
  const email = value?.trim().toLowerCase() || null;
  return email !== null && contactSchema.shape.email.safeParse(email).success ? email : null;
}

/** A whole number within the range, or null. */
function whole(value: unknown, min: number, max: number): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max ? value : null;
}

const absentOrZero = (value: unknown) => value === undefined || value === null || value === 0;

/**
 * Full bathrooms plus half a bathroom for each half bath. Worked out only from
 * BathroomsFull and BathroomsHalf, and only when the record reports no
 * three-quarter, one-quarter or "partial" bathrooms, which our number cannot
 * express. BathroomsTotalInteger is not used: RESO defines it as a simple
 * count in which a half bath counts as one.
 */
function bathroomsFrom(r: ResoRecord): number | null {
  const full = whole(r.BathroomsFull, 0, 20);
  const half = absentOrZero(r.BathroomsHalf) ? 0 : whole(r.BathroomsHalf, 0, 20);
  if (full === null || half === null) return null;
  if (![r.BathroomsThreeQuarter, r.BathroomsOneQuarter, r.BathroomsPartial].every(absentOrZero)) return null;
  const total = full + half / 2;
  return total <= 20 ? total : null;
}

/** RESO's LivingArea names no unit. It is read only when LivingAreaUnits says square feet. */
function livingAreaFrom(r: ResoRecord): number | null {
  if (r.LivingAreaUnits !== 'Square Feet' || typeof r.LivingArea !== 'number' || !Number.isFinite(r.LivingArea)) return null;
  return whole(Math.round(r.LivingArea), 1, 100_000);
}

/**
 * The standard LeaseTerm values that state a length. Negotiable, None, Other,
 * Renewal Option, Short Term Lease and Weekly state none we can use. "3 Months"
 * and "9 Months" are Data Dictionary 2.1.
 */
const LEASE_TERM_MONTHS: Readonly<Record<string, number>> = {
  'Month To Month': 1, '3 Months': 3, '6 Months': 6, '9 Months': 9, '12 Months': 12, '24 Months': 24,
};

const FURNISHED_VALUES: Readonly<Record<string, NonNullable<UnitDetails['furnished']>>> = {
  Furnished: 'furnished', Partially: 'partially', Unfurnished: 'unfurnished',
};

type Utility = NonNullable<UnitDetails['utilitiesIncluded']>[number];
const OWNER_PAYS_UTILITIES: Readonly<Record<string, Utility>> = {
  Electricity: 'electricity', Gas: 'gas', Water: 'water', Sewer: 'sewer', 'Trash Collection': 'trash', Internet: 'internet',
};
/** With any of these in the list we cannot say which utilities the rent covers. */
const OWNER_PAYS_UNCLEAR = new Set(['All Utilities', 'Other', 'See Remarks']);

/** What the owner pays, as the utilities the rent covers. Other expenses in the list (taxes, repairs) are not utilities. */
function utilitiesFrom(value: unknown): Utility[] | null {
  if (!Array.isArray(value) || value.some((v) => typeof v !== 'string' || OWNER_PAYS_UNCLEAR.has(v))) return null;
  const utilities = new Set<Utility>();
  for (const v of value as string[]) {
    const utility = Object.hasOwn(OWNER_PAYS_UTILITIES, v) ? OWNER_PAYS_UTILITIES[v] : undefined;
    if (utility) utilities.add(utility);
  }
  return [...utilities].sort();
}

/**
 * Standard PropertySubType values that are dwellings. One we have a name for
 * maps to it; the rest are 'other'. A value that is not a standard dwelling
 * type (a local value, or Office, Retail and the like) is left as not stated.
 */
const PROPERTY_SUB_TYPES: Readonly<Record<string, NonNullable<UnitDetails['propertyType']>>> = {
  'Single Family Residence': 'house',
  Apartment: 'apartment',
  Condominium: 'condo',
  Townhouse: 'townhouse',
  Duplex: 'duplex',
  'Manufactured Home': 'manufactured_home',
  'Manufactured On Land': 'manufactured_home',
  Cabin: 'other',
  'Mobile Home': 'other',
  'Own Your Own': 'other',
  Quadruplex: 'other',
  'Stock Cooperative': 'other',
  Triplex: 'other',
};

const lookup = <T>(table: Readonly<Record<string, T>>, value: unknown): T | null =>
  typeof value === 'string' && Object.hasOwn(table, value) ? table[value]! : null;

function detailsFrom(r: ResoRecord): UnitDetails {
  return {
    bathrooms: bathroomsFrom(r),
    livingAreaSqft: livingAreaFrom(r),
    availableFrom: z.iso.date().safeParse(r.AvailabilityDate).data ?? null,
    minLeaseMonths: lookup(LEASE_TERM_MONTHS, r.LeaseTerm),
    furnished: lookup(FURNISHED_VALUES, r.Furnished),
    utilitiesIncluded: utilitiesFrom(r.OwnerPays),
    parkingSpaces: whole(r.ParkingTotal, 0, 50),
    // RESO's EntryLevel does not say which number is the ground floor, so it is not read.
    floorLevel: null,
    propertyType: lookup(PROPERTY_SUB_TYPES, r.PropertySubType),
    yearBuilt: whole(r.YearBuilt, 1600, 2100),
  };
}

/** Everything in the record that the canonical listing does not fully carry, exactly as sent. */
function extraFrom(payload: unknown, r: ResoRecord, contactCarried: boolean): Record<string, unknown> {
  const sent = payload as Record<string, unknown>;
  const entries = Object.entries(unreadFields(payload, recordSchema));
  for (const field of [...HELD_AS_SENT, ...(contactCarried ? [] : AGENT_FIELDS)]) {
    if (r[field] !== undefined && r[field] !== null) entries.push([field, sent[field]]);
  }
  return Object.fromEntries(entries);
}

/**
 * When the source says it last changed the record, if it says so in a form
 * that names one moment. The field is not in recordSchema, so it also travels
 * on with the listing exactly as sent. Something sent there that does not
 * name one moment (a date alone, a time with no offset) is reported as unread.
 */
function modifiedAt(payload: unknown): SourceChangeTime {
  const sent = (payload as Record<string, unknown>)['ModificationTimestamp'];
  if (sent === undefined || sent === null) return {};
  const read = z.iso.datetime({ offset: true }).safeParse(sent);
  const at = read.success ? new Date(read.data) : null;
  if (at === null || Number.isNaN(at.getTime())) return { sourceModifiedAtUnread: (JSON.stringify(sent) ?? '').slice(0, 80) };
  return { sourceModifiedAt: at };
}

export const resoAdapter: SourceAdapter = {
  format: 'reso-data-dictionary',
  parse(payload: unknown): ParseResult {
    const status = statusSchema.safeParse(payload);
    if (!status.success) return { ok: false, reasons: reasonsFrom(status.error) };
    const { ListingKey, StandardStatus, PropertyType } = status.data;
    const modified = modifiedAt(payload);
    if (PropertyType != null && PropertyType !== LEASE_PROPERTY_TYPE) {
      return { ok: false, reasons: [`PropertyType is "${PropertyType}": only "${LEASE_PROPERTY_TYPE}" listings are taken`] };
    }
    if (StandardStatus !== ACTIVE_STATUS) {
      return {
        ok: true,
        kind: 'removal',
        removal: { sourceRef: ListingKey, reason: `the feed reports StandardStatus "${StandardStatus}"`, byLandlord: false },
        ...modified,
      };
    }

    const parsed = recordSchema.safeParse(payload);
    if (!parsed.success) return { ok: false, reasons: reasonsFrom(parsed.error) };
    const r = parsed.data;

    if (r.LeaseAmountFrequency && r.LeaseAmountFrequency !== 'Monthly') {
      return { ok: false, reasons: [`LeaseAmountFrequency is "${r.LeaseAmountFrequency}": only monthly rents are taken`] };
    }

    const accessibility: Partial<Record<AccessibilityFeature, AccessibilityFinding>> = {};
    for (const value of r.AccessibilityFeatures ?? []) {
      const feature = lookup(ACCESSIBILITY_VALUES, value);
      if (feature) accessibility[feature] = { present: true, evidence: 'unverified' };
    }

    const email = agentEmail(r.ListAgentEmail);
    const phone = agentPhone(r.ListAgentPreferredPhone);
    const name = r.ListAgentFullName?.trim();
    const contact =
      name && (email || phone)
        ? { displayName: name, email, phone, preferredChannel: email ? ('email' as const) : ('text' as const) }
        : null;

    const listing = toCanonical({
      sourceRef: r.ListingKey,
      address: {
        line1: line1From(r),
        unit: r.UnitNumber?.trim() || null,
        city: r.City,
        state: r.StateOrProvince.trim().toUpperCase(),
        postalCode: r.PostalCode.trim(),
      },
      location: { lat: r.Latitude, lon: r.Longitude },
      bedrooms: r.BedroomsTotal,
      // Taken as monthly rent in dollars. See the note at the top of this file.
      monthlyRentCents: Math.round(r.ListPrice * 100),
      petsAllowed: petsFrom(r.PetsAllowed ?? []),
      accessibility,
      propertyUse: 'general_rental',
      contact,
      landlordStatedVacant: false,
      details: detailsFrom(r),
      extra: extraFrom(payload, r, contact !== null),
    });
    return listing.ok ? { ...listing, ...modified } : listing;
  },
};
