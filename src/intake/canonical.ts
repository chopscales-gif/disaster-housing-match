import { z } from 'zod';
import { detailsSchema } from '../domain/details.js';
import { ACCESSIBILITY_FEATURES, EVIDENCE_LEVELS, PET_TYPES } from '../domain/types.js';

/**
 * The one listing format every source is converted to. An adapter's only job is
 * to turn its source's payload into this shape. Everything after the adapter
 * (rent limits, program fit, duplicates, registration) works on this alone.
 */

/**
 * How the property is ordinarily used. This drives program fit: Direct Lease
 * draws on property not typically available to the general public.
 */
export const PROPERTY_USES = ['vacation_rental', 'corporate_housing', 'second_home', 'general_rental', 'unknown'] as const;
export type PropertyUse = (typeof PROPERTY_USES)[number];

export const CONTACT_CHANNELS = ['text', 'email'] as const;
export type ContactChannel = (typeof CONTACT_CHANNELS)[number];

const text = z.string().trim().min(1);

/**
 * A mailing address with no home behind it: P.O. Box, Post Office Box, PO Bx,
 * and, followed by a number, POB and Box ("POB 12", "Box 55"). A street named
 * Box ("Box Elder St") has no number after the word, so it is not caught.
 */
export const PO_BOX = /^\s*(p\.?\s*o\.?\s*b(o)?x\b|post\s+office\s+box\b|(pob|box)\s*#?\s*\d)/i;

export const addressSchema = z.object({
  line1: text.refine((line) => !PO_BOX.test(line), 'a P.O. box is a mailing address, not a home that can be lived in'),
  unit: text.nullable(),
  city: text,
  state: z.string().regex(/^[A-Z]{2}$/, 'two-letter state code'),
  postalCode: z.string().regex(/^\d{5}(-\d{4})?$/, 'ZIP or ZIP+4'),
});
export type Address = z.infer<typeof addressSchema>;

/** The landlord or manager who confirms vacancy. A business contact, not a survivor. */
export const contactSchema = z
  .object({
    displayName: text,
    email: z.email().nullable(),
    /** Digits only, with country code, for example 15551234567. */
    phone: z.string().regex(/^\d{11,15}$/).nullable(),
    preferredChannel: z.enum(CONTACT_CHANNELS),
  })
  .refine((c) => (c.preferredChannel === 'email' ? c.email !== null : c.phone !== null), {
    message: 'the preferred channel needs a matching email or phone',
  });
export type Contact = z.infer<typeof contactSchema>;

export const canonicalListingSchema = z.object({
  /** The source's own identifier for this record. Stable across re-sends. */
  sourceRef: text,
  address: addressSchema,
  /** Null when the source gave only an address. Intake then works the location out (see geocoding/). */
  location: z.object({ lat: z.number().min(-90).max(90), lon: z.number().min(-180).max(180) }).nullable(),
  bedrooms: z.number().int().min(0).max(20),
  monthlyRentCents: z.number().int().positive(),
  petsAllowed: z.array(z.enum(PET_TYPES)),
  accessibility: z.partialRecord(
    z.enum(ACCESSIBILITY_FEATURES),
    z.object({ present: z.boolean(), evidence: z.enum(EVIDENCE_LEVELS) }),
  ),
  propertyUse: z.enum(PROPERTY_USES),
  contact: contactSchema.nullable(),
  /** True only when the landlord personally stated the unit is vacant in this submission. */
  landlordStatedVacant: z.boolean(),
  details: detailsSchema,
  /**
   * Every field of the source's record that the adapter has no place for,
   * exactly as sent. Nothing reads it; it is held so nothing is lost.
   */
  extra: z.record(z.string(), z.unknown()),
});
export type CanonicalListing = z.infer<typeof canonicalListingSchema>;

/** A unit as its source wrote it already says what it is: "Apt 4", "Suite 2", "#4". A bare "4" does not. */
const NAMES_ITSELF = /^(#|(apt|apartment|unit|ste|suite)\b)/i;

export function formatAddress(a: Address): string {
  const unit = a.unit?.trim();
  return `${a.line1}${unit ? ` ${NAMES_ITSELF.test(unit) ? unit : `Unit ${unit}`}` : ''}, ${a.city}, ${a.state} ${a.postalCode}`;
}
