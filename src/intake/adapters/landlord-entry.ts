import { z } from 'zod';
import { ACCESSIBILITY_FEATURES, PET_TYPES, type AccessibilityFeature, type AccessibilityFinding } from '../../domain/types.js';
import { FURNISHED_LEVELS, PROPERTY_TYPES, UTILITIES } from '../../domain/details.js';
import { CONTACT_CHANNELS, PROPERTY_USES } from '../canonical.js';
import { phoneDigits, reasonsFrom, toCanonical, unreadFields, type ParseResult, type SourceAdapter } from './adapter.js';

/**
 * A unit submitted directly by its landlord or manager. This is our own form,
 * so the shape is ours to define.
 *
 * A landlord types an address, not coordinates, so the map location is
 * usually absent. Intake then works it out from the address (see geocoding/).
 *
 * A landlord changes a unit by sending the submission again under the same
 * submissionId, and takes it back with a withdrawal. A withdrawal carries
 * nothing else: a record that both describes a unit and withdraws it is refused.
 *
 * Anything in a submission that this form has no field for is passed on as
 * sent, so a newer form talking to older code loses nothing.
 */
const withdrawalSchema = z.strictObject({
  // Trimmed, as a listing's identifier is, so a withdrawal finds the unit it names.
  submissionId: z.string().trim().min(1),
  withdraw: z.literal(true),
  reason: z.string().trim().min(1).max(500).nullish(),
});

const submissionSchema = z.object({
  submissionId: z.string().min(1),
  address: z.object({
    line1: z.string(),
    unit: z.string().nullish(),
    city: z.string(),
    state: z.string(),
    postalCode: z.string(),
  }),
  location: z.object({ lat: z.number(), lon: z.number() }).nullish(),
  bedrooms: z.number(),
  /** Whole dollars and cents, for example 1850 or 1850.50. */
  monthlyRentDollars: z.number().positive(),
  petsAllowed: z.array(z.enum(PET_TYPES)),
  propertyUse: z.enum(PROPERTY_USES),
  /** The landlord's yes or no for each feature they answered. Unanswered features stay unknown. */
  accessibilityAnswers: z.partialRecord(z.enum(ACCESSIBILITY_FEATURES), z.boolean()),
  contact: z.object({
    displayName: z.string(),
    email: z.string().nullish(),
    phone: z.string().nullish(),
    preferredChannel: z.enum(CONTACT_CHANNELS),
  }),
  /** The landlord ticked "this unit is vacant and ready now". */
  vacantNow: z.boolean(),
  // Optional details. Left out or null means the landlord did not say.
  /** Halves allowed: 1.5 is one full and one half bathroom. */
  bathrooms: z.number().nullish(),
  livingAreaSqft: z.number().nullish(),
  /** The first day a household could move in, as YYYY-MM-DD. */
  availableFrom: z.string().nullish(),
  /** The shortest lease the landlord will sign. */
  minLeaseMonths: z.number().nullish(),
  furnished: z.enum(FURNISHED_LEVELS).nullish(),
  /** Utilities covered by the rent. An empty list means none are. */
  utilitiesIncluded: z.array(z.enum(UTILITIES)).nullish(),
  parkingSpaces: z.number().nullish(),
  /** The floor the unit's entrance is on. 1 is the ground floor. */
  floorLevel: z.number().nullish(),
  propertyType: z.enum(PROPERTY_TYPES).nullish(),
  yearBuilt: z.number().nullish(),
});

export const landlordEntryAdapter: SourceAdapter = {
  format: 'landlord-entry-v1',
  parse(payload: unknown): ParseResult {
    if (typeof payload === 'object' && payload !== null && 'withdraw' in payload) {
      const withdrawal = withdrawalSchema.safeParse(payload);
      if (!withdrawal.success) return { ok: false, reasons: reasonsFrom(withdrawal.error) };
      const said = withdrawal.data.reason ? `: ${withdrawal.data.reason}` : '';
      return {
        ok: true,
        kind: 'removal',
        removal: { sourceRef: withdrawal.data.submissionId, reason: `the landlord withdrew the unit${said}`, byLandlord: true },
      };
    }

    const parsed = submissionSchema.safeParse(payload);
    if (!parsed.success) return { ok: false, reasons: reasonsFrom(parsed.error) };
    const s = parsed.data;

    const accessibility: Partial<Record<AccessibilityFeature, AccessibilityFinding>> = {};
    for (const [feature, present] of Object.entries(s.accessibilityAnswers) as [AccessibilityFeature, boolean][]) {
      accessibility[feature] = { present, evidence: 'landlord_attested' };
    }

    return toCanonical({
      sourceRef: s.submissionId,
      address: {
        line1: s.address.line1,
        unit: s.address.unit?.trim() || null,
        city: s.address.city,
        state: s.address.state.trim().toUpperCase(),
        postalCode: s.address.postalCode.trim(),
      },
      location: s.location ?? null,
      bedrooms: s.bedrooms,
      monthlyRentCents: Math.round(s.monthlyRentDollars * 100),
      petsAllowed: [...new Set(s.petsAllowed)],
      accessibility,
      propertyUse: s.propertyUse,
      contact: {
        displayName: s.contact.displayName,
        email: s.contact.email?.trim().toLowerCase() || null,
        phone: s.contact.phone ? phoneDigits(s.contact.phone) : null,
        preferredChannel: s.contact.preferredChannel,
      },
      landlordStatedVacant: s.vacantNow,
      details: {
        bathrooms: s.bathrooms ?? null,
        livingAreaSqft: s.livingAreaSqft ?? null,
        availableFrom: s.availableFrom ?? null,
        minLeaseMonths: s.minLeaseMonths ?? null,
        furnished: s.furnished ?? null,
        utilitiesIncluded: s.utilitiesIncluded ? [...new Set(s.utilitiesIncluded)].sort() : null,
        parkingSpaces: s.parkingSpaces ?? null,
        floorLevel: s.floorLevel ?? null,
        propertyType: s.propertyType ?? null,
        yearBuilt: s.yearBuilt ?? null,
      },
      extra: unreadFields(payload, submissionSchema),
    });
  },
};
