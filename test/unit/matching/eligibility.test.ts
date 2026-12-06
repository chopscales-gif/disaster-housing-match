import { describe, expect, it } from 'vitest';
import type { DisasterCalendar } from '../../../src/domain/calendar.js';
import { DEFAULT_POLICY, type MatchingPolicy } from '../../../src/domain/policy.js';
import type { Household, Unit } from '../../../src/domain/types.js';
import { evaluateEligibility, rentToFmrBp, requiredBedrooms, unitEligibility, type CheckCode } from '../../../src/matching/eligibility.js';
import { generateSynthetic } from '../../../src/synthetic/generate.js';
import { household, NOW, unit } from './fixtures.js';

/** A made-up disaster in Utah, declared three weeks before NOW. */
const CALENDAR: DisasterCalendar = { timeZone: 'America/Denver', declaredOn: '2026-11-01' };

function evaluate(h: Household, u: Unit, policy: MatchingPolicy = DEFAULT_POLICY, calendar: DisasterCalendar | undefined = CALENDAR) {
  return evaluateEligibility(h, u, policy, NOW, calendar);
}

function failed(h: Household, u: Unit, policy: MatchingPolicy = DEFAULT_POLICY): CheckCode[] {
  return evaluate(h, u, policy)
    .checks.filter((c) => !c.passed)
    .map((c) => c.code);
}

describe('baseline', () => {
  it('passes every check and reports all eleven', () => {
    const result = evaluate(household(), unit());
    expect(result.eligible).toBe(true);
    expect(result.flags).toEqual([]);
    expect(result.checks.map((c) => c.code)).toEqual([
      'same_disaster',
      'unit_available',
      'program_fit',
      'vacancy_confirmed',
      'location',
      'bedrooms',
      'accessibility',
      'pets',
      'rent',
      'move_in_date',
      'lease_term',
    ]);
  });

  it('lists every failed requirement, not just the first', () => {
    const u = unit({ status: 'leased', bedrooms: 1, programFit: 'undetermined', disasterId: 'disaster-b' });
    expect(failed(household(), u)).toEqual(['same_disaster', 'unit_available', 'program_fit', 'bedrooms']);
  });
});

describe('disaster separation', () => {
  it('never offers a unit from another disaster', () => {
    expect(failed(household(), unit({ disasterId: 'disaster-b' }))).toEqual(['same_disaster']);
  });
});

describe('status and program fit', () => {
  it.each(['paused', 'held', 'leased', 'withdrawn'] as const)('rejects a %s unit', (status) => {
    expect(failed(household(), unit({ status }))).toEqual(['unit_available']);
  });

  it.each(['rental_assistance_referral', 'undetermined'] as const)('rejects a unit classified %s', (programFit) => {
    expect(failed(household(), unit({ programFit }))).toEqual(['program_fit']);
  });
});

describe('vacancy confirmation', () => {
  const hoursAgo = (h: number) => new Date(NOW.getTime() - h * 3_600_000);

  it('rejects a unit the landlord never confirmed', () => {
    expect(failed(household(), unit({ lastConfirmedAt: null }))).toEqual(['vacancy_confirmed']);
  });

  it('accepts a confirmation exactly at the age limit', () => {
    expect(evaluate(household(), unit({ lastConfirmedAt: hoursAgo(72) })).eligible).toBe(true);
  });

  it('rejects a confirmation one second past the age limit', () => {
    const stale = new Date(hoursAgo(72).getTime() - 1000);
    expect(failed(household(), unit({ lastConfirmedAt: stale }))).toEqual(['vacancy_confirmed']);
  });

  it('rejects a confirmation dated in the future', () => {
    expect(failed(household(), unit({ lastConfirmedAt: hoursAgo(-1) }))).toEqual(['vacancy_confirmed']);
  });
});

describe('location', () => {
  it('accepts a unit in the commute perimeter when policy allows it', () => {
    expect(evaluate(household(), unit({ insideDeclaredArea: false })).eligible).toBe(true);
  });

  it('rejects a commute-perimeter unit when policy forbids it', () => {
    const policy = { ...DEFAULT_POLICY, allowCommutePerimeter: false };
    expect(failed(household(), unit({ insideDeclaredArea: false }), policy)).toEqual(['location']);
  });

  it('rejects a unit outside both areas', () => {
    expect(failed(household(), unit({ insideDeclaredArea: false, insideCommutePerimeter: false }))).toEqual(['location']);
  });
});

describe('bedrooms', () => {
  it.each([
    [1, 1],
    [2, 1],
    [3, 2],
    [4, 2],
    [5, 3],
    [8, 4],
  ])('household of %i needs %i bedroom(s) at two persons per bedroom', (size, bedrooms) => {
    expect(requiredBedrooms(size, DEFAULT_POLICY)).toBe(bedrooms);
  });

  it('rejects a unit one bedroom short and accepts one that is larger than needed', () => {
    expect(failed(household({ householdSize: 5 }), unit({ bedrooms: 2 }))).toEqual(['bedrooms']);
    expect(evaluate(household({ householdSize: 1 }), unit({ bedrooms: 4 })).eligible).toBe(true);
  });

  // Our reading, for FEMA to confirm (docs/ASSUMPTIONS.md).
  it('offers a studio to one or two people, with a flag, and to no larger household', () => {
    for (const householdSize of [1, 2]) {
      const result = evaluate(household({ householdSize }), unit({ bedrooms: 0 }));
      expect(result.eligible).toBe(true);
      expect(result.flags.map((f) => f.code)).toEqual(['studio_unit']);
    }
    const three = evaluate(household({ householdSize: 3 }), unit({ bedrooms: 0 }));
    expect(three.checks.filter((c) => !c.passed).map((c) => c.code)).toEqual(['bedrooms']);
    expect(three.flags).toEqual([]);
  });

  it('follows the policy on studios: one person only, or never', () => {
    const single = { ...DEFAULT_POLICY, studioMaxPersons: 1 };
    expect(evaluate(household({ householdSize: 1 }), unit({ bedrooms: 0 }), single).eligible).toBe(true);
    expect(failed(household({ householdSize: 2 }), unit({ bedrooms: 0 }), single)).toEqual(['bedrooms']);
    const never = { ...DEFAULT_POLICY, studioMaxPersons: 0 };
    expect(failed(household({ householdSize: 1 }), unit({ bedrooms: 0 }), never)).toEqual(['bedrooms']);
  });

  it('never offers a studio under a policy stored before the studio setting existed', () => {
    const { studioMaxPersons: _dropped, ...old } = DEFAULT_POLICY;
    expect(failed(household({ householdSize: 1 }), unit({ bedrooms: 0 }), old as typeof DEFAULT_POLICY)).toEqual(['bedrooms']);
  });

  it('does not flag a unit that has a bedroom', () => {
    expect(evaluate(household({ householdSize: 2 }), unit({ bedrooms: 1 })).flags).toEqual([]);
  });

  it('follows the policy when the occupancy rule changes', () => {
    const policy = { ...DEFAULT_POLICY, maxPersonsPerBedroom: 1 };
    expect(failed(household({ householdSize: 3 }), unit({ bedrooms: 2 }), policy)).toEqual(['bedrooms']);
  });
});

describe('accessibility', () => {
  const needsEntry = household({ requiredAccessibility: ['zero_step_entry'] });

  it('treats a feature the unit says nothing about as unmet', () => {
    expect(failed(needsEntry, unit())).toEqual(['accessibility']);
  });

  it('rejects a feature reported absent, even when inspected', () => {
    const u = unit({ accessibility: { zero_step_entry: { present: false, evidence: 'inspected' } } });
    expect(failed(needsEntry, u)).toEqual(['accessibility']);
  });

  it.each(['unverified', 'prescreened'] as const)('does not count a feature supported only by %s evidence', (evidence) => {
    const u = unit({ accessibility: { zero_step_entry: { present: true, evidence } } });
    expect(failed(needsEntry, u)).toEqual(['accessibility']);
  });

  it('accepts a landlord-attested feature but flags it for inspection', () => {
    const u = unit({ accessibility: { zero_step_entry: { present: true, evidence: 'landlord_attested' } } });
    const result = evaluate(needsEntry, u);
    expect(result.eligible).toBe(true);
    expect(result.flags.map((f) => f.code)).toEqual(['accessibility_inspection_required']);
  });

  it('accepts an inspected feature with no flag', () => {
    const u = unit({ accessibility: { zero_step_entry: { present: true, evidence: 'inspected' } } });
    expect(evaluate(needsEntry, u)).toMatchObject({ eligible: true, flags: [] });
  });

  it('requires every listed feature', () => {
    const h = household({ requiredAccessibility: ['zero_step_entry', 'roll_in_shower'] });
    const u = unit({ accessibility: { zero_step_entry: { present: true, evidence: 'inspected' } } });
    const result = evaluate(h, u);
    expect(result.eligible).toBe(false);
    expect(result.checks.find((c) => c.code === 'accessibility')?.detail).toContain('roll in shower (unknown)');
  });

  it('can be tightened to inspected-only by policy', () => {
    const policy = { ...DEFAULT_POLICY, minAccessibilityEvidence: 'inspected' as const };
    const u = unit({ accessibility: { zero_step_entry: { present: true, evidence: 'landlord_attested' } } });
    expect(failed(needsEntry, u, policy)).toEqual(['accessibility']);
  });
});

describe('pets', () => {
  it('rejects a unit that does not take one of the household pets', () => {
    const h = household({ pets: ['dog', 'cat'] });
    expect(failed(h, unit({ petsAllowed: ['cat'] }))).toEqual(['pets']);
    expect(evaluate(h, unit({ petsAllowed: ['cat', 'dog'] })).eligible).toBe(true);
  });

  it('does not reject a no-pets unit for a household without pets', () => {
    expect(evaluate(household(), unit({ petsAllowed: [] })).eligible).toBe(true);
  });
});

describe('rent', () => {
  const fmrCents = 150_000;

  it('needs no approval at exactly 100% of Fair Market Rent', () => {
    expect(evaluate(household(), unit({ monthlyRentCents: 150_000, fmrCents }))).toMatchObject({ eligible: true, flags: [] });
  });

  it('flags regional approval one cent above 100%', () => {
    const result = evaluate(household(), unit({ monthlyRentCents: 150_001, fmrCents }));
    expect(result.eligible).toBe(true);
    expect(result.flags.map((f) => f.code)).toEqual(['rent_requires_regional_approval']);
  });

  it('drops the flag once regional approval is on file', () => {
    const u = unit({ monthlyRentCents: 200_000, fmrCents, rentApprovalGranted: 'regional' });
    expect(evaluate(household(), u)).toMatchObject({ eligible: true, flags: [] });
  });

  it('allows exactly 200% with a regional flag', () => {
    const result = evaluate(household(), unit({ monthlyRentCents: 300_000, fmrCents }));
    expect(result.eligible).toBe(true);
    expect(result.flags.map((f) => f.code)).toEqual(['rent_requires_regional_approval']);
  });

  it('rejects one cent above 200% without headquarters approval', () => {
    expect(failed(household(), unit({ monthlyRentCents: 300_001, fmrCents }))).toEqual(['rent']);
    expect(failed(household(), unit({ monthlyRentCents: 300_001, fmrCents, rentApprovalGranted: 'regional' }))).toEqual(['rent']);
  });

  it('accepts rent above 200% when headquarters approval is on file', () => {
    const u = unit({ monthlyRentCents: 400_000, fmrCents, rentApprovalGranted: 'headquarters' });
    expect(evaluate(household(), u)).toMatchObject({ eligible: true, flags: [] });
  });

  it('rounds the ratio up so a limit is never understated', () => {
    expect(rentToFmrBp(unit({ monthlyRentCents: 300_001, fmrCents }))).toBe(20_001);
  });
});

describe('what the rent covers', () => {
  const codes = (u: Unit) => evaluate(household(), u).flags.map((f) => f.code);

  it('raises nothing when the rent covers every utility Fair Market Rent counts', () => {
    expect(codes(unit({ utilitiesIncluded: ['electricity', 'gas', 'water', 'sewer', 'trash'] }))).toEqual([]);
    expect(codes(unit({ utilitiesIncluded: ['electricity', 'gas', 'water', 'sewer', 'trash', 'internet'] }))).toEqual([]);
  });

  it('flags a rent that leaves a utility to the household, and names it', () => {
    const result = evaluate(household(), unit({ utilitiesIncluded: ['water', 'sewer', 'trash'] }));
    expect(result.eligible).toBe(true);
    expect(result.flags.map((f) => f.code)).toEqual(['rent_may_exclude_utilities']);
    expect(result.flags[0]!.detail).toContain('electricity, gas');
    expect(codes(unit({ utilitiesIncluded: [] }))).toEqual(['rent_may_exclude_utilities']);
  });

  it('does not count internet, which Fair Market Rent leaves out', () => {
    expect(codes(unit({ utilitiesIncluded: ['electricity', 'gas', 'water', 'sewer', 'trash'] }))).toEqual([]);
    const result = evaluate(household(), unit({ utilitiesIncluded: ['internet'] }));
    expect(result.flags[0]!.detail).not.toContain('internet,');
  });

  it('flags a unit whose source did not say', () => {
    const result = evaluate(household(), unit({ utilitiesIncluded: null }));
    expect(result.eligible).toBe(true);
    expect(result.flags.map((f) => f.code)).toEqual(['rent_may_exclude_utilities']);
    expect(result.flags[0]!.detail).toContain('did not say');
  });

  it('never fails a unit, and stands beside the approval flag', () => {
    const result = evaluate(household(), unit({ monthlyRentCents: 200_000, fmrCents: 150_000, utilitiesIncluded: null }));
    expect(result.eligible).toBe(true);
    expect(result.flags.map((f) => f.code).sort()).toEqual(['rent_may_exclude_utilities', 'rent_requires_regional_approval']);
  });
});

describe('move-in date', () => {
  // NOW is 2026-11-21T12:00:00Z.
  it('offers a unit whose source gave no date', () => {
    const result = evaluate(household(), unit({ availableFrom: null }));
    expect(result.eligible).toBe(true);
    expect(result.checks.find((c) => c.code === 'move_in_date')!.detail).toContain('did not say');
  });

  it('offers a unit that can be moved into on the day of the run or before', () => {
    expect(failed(household(), unit({ availableFrom: '2026-11-21' }))).toEqual([]);
    expect(failed(household(), unit({ availableFrom: '2025-01-01' }))).toEqual([]);
    expect(evaluate(household(), unit({ availableFrom: '2026-11-21' })).flags).toEqual([]);
  });

  it('does not offer a unit that cannot be moved into yet', () => {
    const result = evaluate(household(), unit({ availableFrom: '2026-11-22' }));
    expect(result.eligible).toBe(false);
    expect(result.checks.filter((c) => !c.passed).map((c) => c.code)).toEqual(['move_in_date']);
    expect(result.checks.find((c) => c.code === 'move_in_date')!.detail).toContain('2026-11-22');
  });

  it('offers and flags a unit that opens inside the days the policy allows, and no later', () => {
    const policy = { ...DEFAULT_POLICY, moveInWithinDays: 14 };
    const inside = evaluate(household(), unit({ availableFrom: '2026-12-05' }), policy);
    expect(inside.eligible).toBe(true);
    expect(inside.flags.map((f) => f.code)).toEqual(['move_in_date_ahead']);
    expect(inside.flags[0]!.detail).toContain('2026-12-05');
    expect(failed(household(), unit({ availableFrom: '2026-12-06' }), policy)).toEqual(['move_in_date']);
  });

  it('counts days across a month and a year', () => {
    const policy = { ...DEFAULT_POLICY, moveInWithinDays: 45 };
    // 45 days after 2026-11-21 is 2027-01-05.
    expect(failed(household(), unit({ availableFrom: '2027-01-05' }), policy)).toEqual([]);
    expect(failed(household(), unit({ availableFrom: '2027-01-06' }), policy)).toEqual(['move_in_date']);
  });

  const at = (instant: string, availableFrom: string, calendar?: DisasterCalendar) => {
    const now = new Date(instant);
    return evaluateEligibility(household(), unit({ availableFrom, lastConfirmedAt: now }), DEFAULT_POLICY, now, calendar);
  };

  it('counts the day of the run where the disaster is, not in UTC', () => {
    // 6:30 in the evening of 21 November in Utah is already 22 November in UTC.
    const evening = '2026-11-22T01:30:00Z';
    const tomorrow = at(evening, '2026-11-22', CALENDAR);
    expect(tomorrow.eligible).toBe(false);
    expect(tomorrow.checks.find((c) => c.code === 'move_in_date')!.detail)
      .toBe('Unit cannot be moved into until 2026-11-22; the policy offers only units that can be moved into now.');
    expect(at(evening, '2026-11-21', CALENDAR).eligible).toBe(true);
    // Midnight in Utah is 07:00 UTC in winter and 06:00 UTC in summer.
    expect(at('2026-11-22T06:59:59Z', '2026-11-22', CALENDAR).eligible).toBe(false);
    expect(at('2026-11-22T07:00:00Z', '2026-11-22', CALENDAR).eligible).toBe(true);
    expect(at('2026-07-02T05:59:59Z', '2026-07-02', CALENDAR).eligible).toBe(false);
    expect(at('2026-07-02T06:00:00Z', '2026-07-02', CALENDAR).eligible).toBe(true);
    // The same instant is a different day in a disaster west of the date line.
    expect(at(evening, '2026-11-22', { timeZone: 'Pacific/Guam', declaredOn: '2026-11-01' }).eligible).toBe(true);
    expect(at(evening, '2026-11-22', { timeZone: 'Pacific/Honolulu', declaredOn: '2026-11-01' }).eligible).toBe(false);
  });

  it('counts the allowed days from the local day of the run', () => {
    const policy = { ...DEFAULT_POLICY, moveInWithinDays: 14 };
    const now = new Date('2026-11-22T01:30:00Z');
    const on = (availableFrom: string) => evaluateEligibility(household(), unit({ availableFrom, lastConfirmedAt: now }), policy, now, CALENDAR);
    expect(on('2026-12-05').eligible).toBe(true);
    expect(on('2026-12-06').checks.find((c) => c.code === 'move_in_date')!.detail).toContain('by 2026-12-05 (14 day(s) from the run)');
  });

  it('counts in UTC, and says so, for a disaster with no time zone recorded', () => {
    const noZone = { timeZone: null, declaredOn: '2026-11-01' };
    const result = at('2026-11-22T01:30:00Z', '2026-11-22', noZone);
    expect(result.eligible).toBe(true);
    expect(result.checks.find((c) => c.code === 'move_in_date')!.detail)
      .toBe('Unit can be moved into (from 2026-11-22). No time zone is recorded for this disaster, so the day of the run was counted in UTC.');
    expect(at('2026-11-21T23:59:59Z', '2026-11-22', noZone).checks.find((c) => c.code === 'move_in_date')!.detail).toContain('counted in UTC');
  });

  it('counts in UTC with the wording it always had when given no calendar, as a run stored before disasters kept one was made', () => {
    expect(at('2026-11-21T23:59:59Z', '2026-11-22').eligible).toBe(false);
    const result = at('2026-11-22T00:00:00Z', '2026-11-22');
    expect(result.eligible).toBe(true);
    expect(result.checks.find((c) => c.code === 'move_in_date')!.detail).toBe('Unit can be moved into (from 2026-11-22).');
  });

  it('refuses a time zone it does not know, and never falls back to another', () => {
    for (const timeZone of ['Mountain', 'MST', 'America/Nowhere', 'Etc/GMT+7', '-07:00', '']) {
      expect(() => at('2026-11-22T01:30:00Z', '2026-11-22', { timeZone, declaredOn: '2026-11-01' })).toThrow(/is not a region and place/);
    }
  });
});

describe('lease term', () => {
  it('offers a unit whose source stated no minimum lease', () => {
    const result = evaluate(household(), unit({ minLeaseMonths: null }));
    expect(result.eligible).toBe(true);
    expect(result.flags).toEqual([]);
  });

  it('offers a month-to-month unit with nothing to confirm', () => {
    const result = evaluate(household(), unit({ minLeaseMonths: 1 }));
    expect(result.eligible).toBe(true);
    expect(result.flags).toEqual([]);
  });

  it('offers and flags a stated minimum up to the limit', () => {
    for (const months of [2, 12, 17]) {
      const result = evaluate(household(), unit({ minLeaseMonths: months }));
      expect(result.eligible).toBe(true);
      expect(result.flags.map((f) => f.code)).toEqual(['minimum_lease_stated']);
      expect(result.flags[0]!.detail).toContain(`${months} months`);
    }
  });

  // Declared 2026-11-01, so 18 months of assistance end on 2028-05-01. The run is on 2026-11-21.
  it('flags a minimum lease that could not end before assistance does, with both days', () => {
    const result = evaluate(household(), unit({ minLeaseMonths: 18 }));
    expect(result.eligible).toBe(true);
    expect(result.flags.map((f) => f.code)).toEqual(['minimum_lease_stated', 'minimum_lease_past_assistance']);
    expect(result.flags[1]!.detail).toBe(
      'The owner states a minimum lease of 18 month(s). A lease starting on the day of the run (2026-11-21) could not end before 2028-05-21, '
      + 'which is after the 18 months of assistance counted from the declaration on 2026-11-01 end on 2028-05-01. Confirm before leasing.');
  });

  it('weighs the lease against the day assistance ends, to the day', () => {
    const flagged = (months: number, declaredOn: string, now = NOW) =>
      evaluateEligibility(household(), unit({ minLeaseMonths: months, lastConfirmedAt: now }), DEFAULT_POLICY, now, { timeZone: 'America/Denver', declaredOn })
        .flags.some((f) => f.code === 'minimum_lease_past_assistance');
    // Declared on the day of the run: an 18-month minimum ends on the last day of assistance.
    expect(flagged(18, '2026-11-21')).toBe(false);
    expect(flagged(18, '2026-11-20')).toBe(true);
    // Late in the assistance period even a single month does not fit.
    expect(flagged(1, '2025-06-21')).toBe(false);
    expect(flagged(1, '2025-06-20')).toBe(true);
    expect(flagged(1, '2024-01-01')).toBe(true);
    // The day of the run is the local one: in the evening of 21 November in Utah it is not yet the 22nd.
    expect(flagged(18, '2026-11-21', new Date('2026-11-22T01:30:00Z'))).toBe(false);
    expect(flagged(18, '2026-11-21', new Date('2026-11-22T07:00:00Z'))).toBe(true);
  });

  it('ends a month on its last day where the same day does not exist', () => {
    const detail = (declaredOn: string, months: number, now: Date) =>
      evaluateEligibility(household(), unit({ minLeaseMonths: months, lastConfirmedAt: now }), DEFAULT_POLICY, now, { timeZone: 'America/Denver', declaredOn })
        .flags.find((f) => f.code === 'minimum_lease_past_assistance')?.detail;
    // 18 months after 31 August 2026 is 29 February 2028, a leap year.
    expect(detail('2026-08-31', 16, NOW)).toContain('end on 2028-02-29');
    // Six months after 31 August 2027 is 29 February 2028.
    expect(detail('2026-03-01', 6, new Date('2027-08-31T18:00:00Z'))).toContain('could not end before 2028-02-29');
  });

  it('says so when the declaration day is not recorded, for any stated minimum', () => {
    for (const calendar of [{ timeZone: 'America/Denver', declaredOn: null }, undefined]) {
      const one = evaluateEligibility(household(), unit({ minLeaseMonths: 1 }), DEFAULT_POLICY, NOW, calendar);
      expect(one.eligible).toBe(true);
      expect(one.flags.map((f) => f.code)).toEqual(['minimum_lease_past_assistance']);
      expect(one.flags[0]!.detail).toContain('The day this disaster was declared is not recorded');
      expect(evaluateEligibility(household(), unit({ minLeaseMonths: 6 }), DEFAULT_POLICY, NOW, calendar).flags.map((f) => f.code))
        .toEqual(['minimum_lease_stated', 'minimum_lease_past_assistance']);
      expect(evaluateEligibility(household(), unit({ minLeaseMonths: null }), DEFAULT_POLICY, NOW, calendar).flags).toEqual([]);
    }
  });

  it('does not weigh the lease against assistance under a policy stored before that setting existed', () => {
    const { assistanceMonths: _a, ...before } = DEFAULT_POLICY;
    expect(evaluate(household(), unit({ minLeaseMonths: 18 }), before).flags.map((f) => f.code)).toEqual(['minimum_lease_stated']);
    expect(evaluate(household(), unit({ minLeaseMonths: 1 }), before, undefined).flags).toEqual([]);
  });

  it('does not offer a unit whose minimum lease is above the limit', () => {
    const result = evaluate(household(), unit({ minLeaseMonths: 19 }));
    expect(result.checks.filter((c) => !c.passed).map((c) => c.code)).toEqual(['lease_term']);
    expect(result.flags).toEqual([]);
    expect(failed(household(), unit({ minLeaseMonths: 12 }), { ...DEFAULT_POLICY, maxMinLeaseMonths: 6 })).toEqual(['lease_term']);
  });
});

describe('a policy stored before the move-in and lease settings existed', () => {
  const { moveInWithinDays: _d, maxMinLeaseMonths: _m, assistanceMonths: _a, ...old } = DEFAULT_POLICY;

  it('makes neither check, so its runs are reproduced as they were', () => {
    const result = evaluate(household(), unit({ availableFrom: '2030-01-01', minLeaseMonths: 60 }), old);
    expect(result.eligible).toBe(true);
    expect(result.flags).toEqual([]);
    expect(result.checks.map((c) => c.code)).not.toContain('move_in_date');
    expect(result.checks.map((c) => c.code)).not.toContain('lease_term');
    expect(result.checks).toHaveLength(9);
  });

  it('reads a unit stored without either value as not said', () => {
    const { availableFrom: _a, minLeaseMonths: _l, ...stored } = unit();
    expect(evaluate(household(), stored as Unit).eligible).toBe(true);
  });
});

describe('counting without the words', () => {
  it('decides every check exactly as explaining does, on every pair of a synthetic disaster under three policies', () => {
    const data = generateSynthetic({ seed: 7, disasterId: 'synthetic-explain', households: 120, units: 150, now: NOW });
    const policies: MatchingPolicy[] = [
      DEFAULT_POLICY,
      { ...DEFAULT_POLICY, version: 'inspected-only', minAccessibilityEvidence: 'inspected', studioMaxPersons: 0 },
      { ...DEFAULT_POLICY, version: 'loose', minAccessibilityEvidence: 'unverified', vacancyMaxAgeHours: 10_000 },
    ];
    let pairs = 0;
    for (const policy of policies) {
      for (const h of data.households) {
        for (const u of data.units) {
          const unitPart = unitEligibility(u, policy, NOW);
          const told = evaluateEligibility(h, u, policy, NOW, undefined, unitPart, true);
          const counted = evaluateEligibility(h, u, policy, NOW, undefined, unitPart, false);
          expect(counted.checks.map((c) => [c.code, c.passed])).toEqual(told.checks.map((c) => [c.code, c.passed]));
          expect(counted.eligible).toBe(told.eligible);
          expect(counted.flags).toEqual([]);
          pairs += 1;
        }
      }
    }
    expect(pairs).toBe(3 * 120 * 150);
  });
});
