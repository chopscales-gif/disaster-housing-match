import { z } from 'zod';
import { DETAIL_FIELDS, detailsSchema, type UnitDetails } from '../domain/details.js';
import {
  ACCESSIBILITY_FEATURES, EVIDENCE_LEVELS, PET_TYPES, type AccessibilityFeature, type AccessibilityFinding, type PetType,
} from '../domain/types.js';

/**
 * One master record per unit, worked out from every source record that carries
 * it (docs/design/sourcing-and-dedup.md, step 5). Pure: no database.
 *
 * A unit is linked to each source record that carries it. Each link holds what
 * that source itself says. The unit's values are chosen from its links field by
 * field, in a fixed order of priority that depends on what kind of source each
 * link belongs to. The same links always give the same unit, with one stated
 * exception: an accessibility finding is only ever replaced by evidence at
 * least as strong, so a finding outlives the record that carried it.
 *
 * The orders below are a choice, not a finding (see docs/ASSUMPTIONS.md).
 */

/** What kind of source a record came from. Stored on the data source. */
export const SOURCE_CLASSES = ['owner_entry', 'manager_sync', 'mls', 'rental_data_api'] as const;
export type SourceClass = (typeof SOURCE_CLASSES)[number];

/**
 * Whose word is taken for the terms of the offer: the rent, what the rent
 * covers, pets, lease length, move-in date, parking, how the property is used
 * and who to contact. The owner or manager sets these, so their own entry
 * comes first.
 */
export const OFFER_ORDER: readonly SourceClass[] = ['owner_entry', 'manager_sync', 'mls', 'rental_data_api'];

/**
 * Whose word is taken for what the unit physically is: bedrooms, bathrooms,
 * living area, year built, property type and floor. An MLS record is entered by
 * an agent against the property record, so it comes first.
 */
export const PHYSICAL_ORDER: readonly SourceClass[] = ['mls', 'manager_sync', 'owner_entry', 'rental_data_api'];

const OFFER_DETAILS = ['availableFrom', 'minLeaseMonths', 'furnished', 'utilitiesIncluded', 'parkingSpaces'] as const satisfies readonly (keyof UnitDetails)[];
const PHYSICAL_DETAILS = ['bathrooms', 'livingAreaSqft', 'yearBuilt', 'propertyType', 'floorLevel'] as const satisfies readonly (keyof UnitDetails)[];

const PROPERTY_USES = ['vacation_rental', 'corporate_housing', 'second_home', 'general_rental', 'unknown'] as const;
type PropertyUse = (typeof PROPERTY_USES)[number];

const addressSchema = z.object({
  line1: z.string().min(1),
  unit: z.string().min(1).nullable(),
  city: z.string().min(1),
  state: z.string().regex(/^[A-Z]{2}$/),
  postalCode: z.string().regex(/^\d{5}(-\d{4})?$/),
});
type Address = z.infer<typeof addressSchema>;

type Accessibility = Partial<Record<AccessibilityFeature, AccessibilityFinding>>;

/** What one source says about a unit: the facts a unit holds, and no more. */
export const sourceValuesSchema = z.object({
  /** Null for a unit entered without its address in parts. */
  address: addressSchema.nullable(),
  addressText: z.string().min(1),
  bedrooms: z.number().int().min(0).max(20),
  monthlyRentCents: z.number().int().positive(),
  petsAllowed: z.array(z.enum(PET_TYPES)),
  accessibility: z.partialRecord(z.enum(ACCESSIBILITY_FEATURES), z.object({ present: z.boolean(), evidence: z.enum(EVIDENCE_LEVELS) })),
  propertyUse: z.enum(PROPERTY_USES),
  details: detailsSchema,
});
export type SourceValues = z.infer<typeof sourceValuesSchema>;

const sorted = <T extends string>(values: readonly T[]) => [...new Set(values)].sort();

/** Accessibility with its features in a fixed order, so two equal sets compare equal. */
export function orderedAccessibility(a: Accessibility): Accessibility {
  const out: Accessibility = {};
  for (const feature of (Object.keys(a) as AccessibilityFeature[]).sort()) {
    const f = a[feature]!;
    out[feature] = { present: f.present, evidence: f.evidence };
  }
  return out;
}

/**
 * The same values in one fixed form: keys in a fixed order, lists sorted and
 * without repeats. Two statements are equal exactly when their fixed forms are
 * the same JSON text. Also checks the values, so use it on anything read back
 * from the database.
 */
export function fixedForm(values: unknown): SourceValues {
  const v = sourceValuesSchema.parse(values);
  const details = {} as Record<keyof UnitDetails, unknown>;
  for (const field of DETAIL_FIELDS) details[field] = field === 'utilitiesIncluded' && v.details.utilitiesIncluded ? sorted(v.details.utilitiesIncluded) : v.details[field];
  return {
    address: v.address ? { line1: v.address.line1, unit: v.address.unit, city: v.address.city, state: v.address.state, postalCode: v.address.postalCode } : null,
    addressText: v.addressText,
    bedrooms: v.bedrooms,
    monthlyRentCents: v.monthlyRentCents,
    petsAllowed: sorted(v.petsAllowed),
    accessibility: orderedAccessibility(v.accessibility),
    propertyUse: v.propertyUse,
    details: details as UnitDetails,
  };
}

export const sameValues = (a: SourceValues, b: SourceValues): boolean => JSON.stringify(fixedForm(a)) === JSON.stringify(fixedForm(b));

/** One source record that carries the unit. */
export interface Link {
  sourceId: string;
  sourceRef: string;
  sourceClass: SourceClass;
  /** The unit was registered from this record. Its address is the unit's address. */
  registered: boolean;
  /** The source's latest word is that the unit is on offer. A link that last said "gone" decides nothing. */
  active: boolean;
  /** Null for a link made before each source's values were kept. Such a link decides nothing. */
  stated: SourceValues | null;
  /** When the source first sent these values as they stand. */
  statedAt: Date | null;
  /** The record that carried them. Null for a unit entered without a record. */
  rawRecordId: string | null;
  /** The contact this source gave, if any. */
  landlordId: string | null;
}

/** Where one of a unit's values came from. */
export interface Origin {
  sourceId: string;
  sourceRef: string;
  rawRecordId: string | null;
  /** When the record that carried the value was received. */
  at: string;
}
export type Origins = Record<string, Origin>;

/** The parts of a unit that its links decide. */
export interface Master {
  addressText: string;
  address: Address | null;
  bedrooms: number;
  monthlyRentCents: number;
  petsAllowed: PetType[];
  accessibility: Accessibility;
  propertyUse: PropertyUse;
  landlordId: string | null;
  details: UnitDetails;
  /** For each value above that some source states: which link it came from. Accessibility is per feature. */
  origins: Origins;
}

/** What the unit holds now of the things that can outlive the record that stated them. */
export interface Standing {
  addressText: string;
  address: Address | null;
  accessibility: Accessibility;
  landlordId: string | null;
  origins: Origins;
}

type Speaking = Link & { stated: SourceValues; statedAt: Date };

const rank = (finding: AccessibilityFinding) => EVIDENCE_LEVELS.indexOf(finding.evidence);
const originOf = (l: Speaking): Origin => ({ sourceId: l.sourceId, sourceRef: l.sourceRef, rawRecordId: l.rawRecordId, at: l.statedAt.toISOString() });

/**
 * Links in the order their word is taken: by class, then the statement made
 * most recently, then by identifier so that the order never depends on how the
 * links happened to be read.
 */
function inOrder(links: readonly Speaking[], order: readonly SourceClass[]): Speaking[] {
  return [...links].sort((a, b) =>
    order.indexOf(a.sourceClass) - order.indexOf(b.sourceClass)
    || b.statedAt.getTime() - a.statedAt.getTime()
    || (a.sourceId < b.sourceId ? -1 : a.sourceId > b.sourceId ? 1 : 0)
    || (a.sourceRef < b.sourceRef ? -1 : a.sourceRef > b.sourceRef ? 1 : 0));
}

/**
 * Works the unit out from its links. Returns null when no link has anything to
 * say (every source has said "gone", or none had its values kept): the unit
 * then stays as it is.
 *
 * Field by field:
 *   rent, pets, lease terms, parking, property use   first in OFFER_ORDER
 *   bedrooms, bathrooms, living area, year built,
 *     property type, floor                           first in PHYSICAL_ORDER that states it
 *   contact                                          first in OFFER_ORDER that gave one; otherwise as it stands
 *   address                                          the record the unit was registered from; otherwise as it stands
 *   accessibility, per feature                       strongest evidence, whoever states it; what the unit
 *                                                    already holds stays unless matched or outranked
 *
 * A detail no link states is "not stated". The location is not here at all: it
 * is fixed when the unit is registered.
 */
export function deriveMaster(links: readonly Link[], standing: Standing): Master | null {
  const speaking = links.filter((l): l is Speaking => l.active && l.stated !== null && l.statedAt !== null);
  if (speaking.length === 0) return null;
  const offer = inOrder(speaking, OFFER_ORDER);
  const physical = inOrder(speaking, PHYSICAL_ORDER);
  const origins: Origins = {};

  const terms = offer[0]!;
  const build = physical[0]!;
  origins['monthlyRentCents'] = origins['petsAllowed'] = origins['propertyUse'] = originOf(terms);
  origins['bedrooms'] = originOf(build);

  const details = {} as Record<keyof UnitDetails, unknown>;
  for (const field of DETAIL_FIELDS) details[field] = null;
  const pick = (fields: readonly (keyof UnitDetails)[], order: readonly Speaking[]) => {
    for (const field of fields) {
      const from = order.find((l) => l.stated.details[field] !== null);
      if (!from) continue;
      details[field] = from.stated.details[field];
      origins[field] = originOf(from);
    }
  };
  pick(OFFER_DETAILS, offer);
  pick(PHYSICAL_DETAILS, physical);

  let landlordId = standing.landlordId;
  const contact = offer.find((l) => l.landlordId !== null);
  if (contact) {
    landlordId = contact.landlordId;
    origins['landlordId'] = originOf(contact);
  } else if (standing.origins['landlordId']) origins['landlordId'] = standing.origins['landlordId'];

  let addressText = standing.addressText;
  let address = standing.address;
  const registered = speaking.find((l) => l.registered);
  if (registered) {
    addressText = registered.stated.addressText;
    address = registered.stated.address;
    origins['addressText'] = originOf(registered);
  } else if (standing.origins['addressText']) origins['addressText'] = standing.origins['addressText'];

  const accessibility: Accessibility = {};
  for (const feature of ACCESSIBILITY_FEATURES) {
    const key = `accessibility.${feature}`;
    let best: AccessibilityFinding | undefined;
    let from: Origin | undefined;
    // Last in the offer order first, so that on equal evidence the first in the order is the one left standing.
    for (const l of [...offer].reverse()) {
      const finding = l.stated.accessibility[feature];
      if (finding && (!best || rank(finding) >= rank(best))) { best = finding; from = originOf(l); }
    }
    const held = standing.accessibility[feature];
    if (held && (!best || rank(held) > rank(best))) { best = held; from = standing.origins[key]; }
    if (!best) continue;
    accessibility[feature] = { present: best.present, evidence: best.evidence };
    if (from) origins[key] = from;
  }

  return {
    addressText, address,
    bedrooms: build.stated.bedrooms,
    monthlyRentCents: terms.stated.monthlyRentCents,
    petsAllowed: sorted(terms.stated.petsAllowed),
    accessibility: orderedAccessibility(accessibility),
    propertyUse: terms.stated.propertyUse,
    landlordId,
    details: details as UnitDetails,
    origins,
  };
}

/** Origins with their keys in a fixed order, for comparing and for storing. */
export function orderedOrigins(origins: Origins): Origins {
  const out: Origins = {};
  for (const key of Object.keys(origins).sort()) {
    const o = origins[key]!;
    out[key] = { sourceId: o.sourceId, sourceRef: o.sourceRef, rawRecordId: o.rawRecordId, at: o.at };
  }
  return out;
}
