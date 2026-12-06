import { z } from 'zod';
import { UTILITIES } from './types.js';

export const FURNISHED_LEVELS = ['furnished', 'partially', 'unfurnished'] as const;
export { UTILITIES };
export const PROPERTY_TYPES = ['house', 'apartment', 'condo', 'townhouse', 'duplex', 'manufactured_home', 'other'] as const;

/**
 * What a listing says about a unit beyond the facts matching uses today. Each
 * is null when the source did not state it. Null never means "no" or "none".
 *
 * The list is our own choice of what a caseworker is likely to ask about. It
 * has not been checked against FEMA's forms (see docs/ASSUMPTIONS.md).
 */
export const detailsSchema = z.object({
  /** Halves allowed: 1.5 is one full and one half bathroom. */
  bathrooms: z.number().min(0).max(20).multipleOf(0.5).nullable(),
  livingAreaSqft: z.number().int().positive().max(100_000).nullable(),
  /** The first day a household could move in, as YYYY-MM-DD. */
  availableFrom: z.iso.date().nullable(),
  /** The shortest lease the landlord will sign. */
  minLeaseMonths: z.number().int().min(1).max(120).nullable(),
  furnished: z.enum(FURNISHED_LEVELS).nullable(),
  /** Utilities covered by the rent. An empty list means none are. */
  utilitiesIncluded: z.array(z.enum(UTILITIES)).nullable(),
  parkingSpaces: z.number().int().min(0).max(50).nullable(),
  /** The floor the unit's entrance is on. 1 is the ground floor. */
  floorLevel: z.number().int().min(-5).max(200).nullable(),
  propertyType: z.enum(PROPERTY_TYPES).nullable(),
  yearBuilt: z.number().int().min(1600).max(2100).nullable(),
});
export type UnitDetails = z.infer<typeof detailsSchema>;
export const DETAIL_FIELDS = Object.keys(detailsSchema.shape) as (keyof UnitDetails)[];

export const NO_DETAILS: UnitDetails = {
  bathrooms: null, livingAreaSqft: null, availableFrom: null, minLeaseMonths: null, furnished: null,
  utilitiesIncluded: null, parkingSpaces: null, floorLevel: null, propertyType: null, yearBuilt: null,
};
