import { describe, expect, it } from 'vitest';
import { PROPERTY_USES } from '../../../src/intake/canonical.js';
import { classifyProgramFit } from '../../../src/intake/program-fit.js';

describe('classifyProgramFit', () => {
  it('puts property not typically available to the public under Direct Lease', () => {
    for (const use of ['vacation_rental', 'corporate_housing', 'second_home'] as const) {
      expect(classifyProgramFit(use).programFit).toBe('direct_lease');
    }
  });

  it('refers ordinary rentals to Rental Assistance', () => {
    expect(classifyProgramFit('general_rental').programFit).toBe('rental_assistance_referral');
  });

  it('leaves unknown use for a person to decide', () => {
    expect(classifyProgramFit('unknown').programFit).toBe('undetermined');
  });

  it('gives a reason for every use', () => {
    for (const use of PROPERTY_USES) expect(classifyProgramFit(use).reason.length).toBeGreaterThan(10);
  });
});
