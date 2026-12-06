import type { ProgramFit } from '../domain/types.js';
import type { PropertyUse } from './canonical.js';

export interface ProgramFitDecision {
  programFit: ProgramFit;
  reason: string;
}

/**
 * Classifies a unit under FEMA's Direct Lease policy (IAPPG v1.1 Amended,
 * Ch. 3 V.H), which limits Direct Lease to property "not typically available
 * to the general public (i.e., corporate apartments, vacation rentals, and
 * second homes)" and excludes units obtainable with Rental Assistance.
 *
 * The policy publishes no test for "typically available", so this goes only on
 * the stated use of the property. Anything unclear is left undetermined for a
 * person to decide. Undetermined units are never matched.
 */
export function classifyProgramFit(propertyUse: PropertyUse): ProgramFitDecision {
  switch (propertyUse) {
    case 'vacation_rental':
      return { programFit: 'direct_lease', reason: 'Vacation rental: not typically available to the general public.' };
    case 'corporate_housing':
      return { programFit: 'direct_lease', reason: 'Corporate housing: not typically available to the general public.' };
    case 'second_home':
      return { programFit: 'direct_lease', reason: 'Second home: not typically available to the general public.' };
    case 'general_rental':
      return {
        programFit: 'rental_assistance_referral',
        reason: 'Ordinary rental offered to the general public: refer for Rental Assistance rather than Direct Lease.',
      };
    case 'unknown':
      return { programFit: 'undetermined', reason: 'Property use not stated: needs review before it can be offered.' };
  }
}
