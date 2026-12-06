import { describe, expect, it } from 'vitest';
import { assertValidPolicy, DEFAULT_POLICY, type MatchingPolicy } from '../../../src/domain/policy.js';
import { canTransition } from '../../../src/domain/status.js';
import { unneededAccessibility } from '../../../src/matching/eligibility.js';
import { comparePriority, rankUnitsForHousehold, runMatch } from '../../../src/matching/engine.js';
import { haversineMeters } from '../../../src/matching/geo.js';
import { proximity } from '../../../src/matching/ranking.js';
import { generateSynthetic } from '../../../src/synthetic/generate.js';
import { household, NOW, unit } from './fixtures.js';

const at = (lat: number, lon: number) => ({ lat, lon });

describe('haversineMeters', () => {
  it('is zero for the same point and symmetric', () => {
    expect(haversineMeters(at(35, -90), at(35, -90))).toBe(0);
    expect(haversineMeters(at(35, -90), at(36, -91))).toBeCloseTo(haversineMeters(at(36, -91), at(35, -90)), 6);
  });

  it('measures one degree of latitude as about 111.2 km', () => {
    expect(haversineMeters(at(35, -90), at(36, -90))).toBeCloseTo(111_195, -1);
  });

  it('measures a quarter of the equator', () => {
    expect(haversineMeters(at(0, 0), at(0, 90))).toBeCloseTo(10_007_557, -1);
  });
});

describe('proximity', () => {
  it('is zero with no anchors', () => {
    expect(proximity(household(), unit(), DEFAULT_POLICY)).toEqual({ costMeters: 0, anchors: [] });
  });

  it('averages anchor distances by weight', () => {
    const h = household({
      anchors: [
        { kind: 'school', location: at(35, -90) },
        { kind: 'work', location: at(36, -90) },
      ],
    });
    const even = proximity(h, unit(), DEFAULT_POLICY);
    expect(even.costMeters).toBe(Math.round(even.anchors[1]!.meters / 2));

    const schoolOnly = { ...DEFAULT_POLICY, anchorWeights: { ...DEFAULT_POLICY.anchorWeights, work: 0 } };
    expect(proximity(h, unit(), schoolOnly).costMeters).toBe(0);
  });
});

describe('runMatch', () => {
  it('proposes the nearer unit and explains it', () => {
    const h = household({ anchors: [{ kind: 'school', location: at(35, -90) }] });
    const near = unit({ id: 'unit-near', location: at(35.01, -90) });
    const far = unit({ id: 'unit-far', location: at(35.2, -90) });
    const run = runMatch([h], [far, near], DEFAULT_POLICY, NOW);

    expect(run).toMatchObject({ policyVersion: DEFAULT_POLICY.version, clock: NOW.toISOString(), unitsConsidered: 2 });
    const outcome = run.outcomes[0]!;
    expect(outcome).toMatchObject({ outcome: 'proposed', unitId: 'unit-near', eligibleUnitCount: 2 });
    expect(outcome.checks?.every((c) => c.passed)).toBe(true);
    expect(outcome.summary).toContain('unit-near');
  });

  it('says why when nothing fits, counting units per failed requirement', () => {
    const h = household({ householdSize: 7, pets: ['dog'] });
    const run = runMatch([h], [unit({ id: 'a' }), unit({ id: 'b', bedrooms: 4 })], DEFAULT_POLICY, NOW);
    expect(run.outcomes[0]).toMatchObject({
      outcome: 'no_eligible_unit',
      unitId: null,
      eligibleUnitCount: 0,
      rejections: { bedrooms: 1, pets: 2 },
    });
  });

  it('gives a scarce unit to the higher tier, then the earlier registration', () => {
    const tier2 = household({ caseId: 'case-tier2', priorityTier: 2, registeredAt: new Date('2026-10-01T00:00:00Z') });
    const tier1Late = household({ caseId: 'case-tier1-late', registeredAt: new Date('2026-11-10T00:00:00Z') });
    const tier1Early = household({ caseId: 'case-tier1-early', registeredAt: new Date('2026-11-02T00:00:00Z') });
    const run = runMatch([tier2, tier1Late, tier1Early], [unit()], DEFAULT_POLICY, NOW);

    expect(run.outcomes.map((o) => [o.caseId, o.outcome])).toEqual([
      ['case-tier1-early', 'proposed'],
      ['case-tier1-late', 'waiting_scarcity'],
      ['case-tier2', 'waiting_scarcity'],
    ]);
  });

  it('never proposes one unit to two households', () => {
    const data = generateSynthetic({ seed: 7, disasterId: 'd', households: 120, units: 60, now: NOW });
    const run = runMatch(data.households, data.units, DEFAULT_POLICY, NOW);
    const proposed = run.outcomes.flatMap((o) => (o.unitId === null ? [] : [o.unitId]));
    expect(proposed.length).toBeGreaterThan(0);
    expect(new Set(proposed).size).toBe(proposed.length);
  });

  it('gives the same result regardless of input order', () => {
    const data = generateSynthetic({ seed: 11, disasterId: 'd', households: 80, units: 70, now: NOW });
    const forward = runMatch(data.households, data.units, DEFAULT_POLICY, NOW);
    const reversed = runMatch([...data.households].reverse(), [...data.units].reverse(), DEFAULT_POLICY, NOW);
    expect(reversed).toEqual(forward);
  });

  it('proposes only units that pass every check, on synthetic data', () => {
    const data = generateSynthetic({ seed: 3, disasterId: 'd', households: 150, units: 200, now: NOW });
    const run = runMatch(data.households, data.units, DEFAULT_POLICY, NOW);
    expect(run.outcomes).toHaveLength(150);
    for (const o of run.outcomes) {
      if (o.outcome === 'proposed') {
        expect(o.checks?.every((c) => c.passed)).toBe(true);
      } else {
        expect(o.unitId).toBeNull();
        expect(o.eligibleUnitCount === 0).toBe(o.outcome === 'no_eligible_unit');
      }
    }
  });

  it('never proposes a unit to a household that declined it, and says why', () => {
    const h = household();
    const run = runMatch([h], [unit({ id: 'a' })], DEFAULT_POLICY, NOW, [{ caseId: h.caseId, unitId: 'a' }]);
    expect(run.outcomes[0]).toMatchObject({ outcome: 'no_eligible_unit', unitId: null, eligibleUnitCount: 0, rejections: { not_declined: 1 } });
  });

  it('does not propose a unit whose holds for the household ran out unanswered, and says that and not "declined"', () => {
    const h = household();
    const run = runMatch([h], [unit({ id: 'a' })], DEFAULT_POLICY, NOW, [{ caseId: h.caseId, unitId: 'a', why: 'unanswered' }]);
    expect(run.outcomes[0]).toMatchObject({ outcome: 'no_eligible_unit', unitId: null, rejections: { not_left_unanswered: 1 } });
    expect(run.outcomes[0]!.rejections).not.toHaveProperty('not_declined');
  });

  it('calls a pair declined when it is listed both ways, whichever comes first', () => {
    const h = household();
    const both = [{ caseId: h.caseId, unitId: 'a', why: 'unanswered' as const }, { caseId: h.caseId, unitId: 'a', why: 'declined' as const }];
    for (const pairs of [both, [...both].reverse()]) {
      expect(runMatch([h], [unit({ id: 'a' })], DEFAULT_POLICY, NOW, pairs).outcomes[0]!.rejections).toEqual({ not_declined: 1 });
    }
  });

  it('proposes the next unit to a household that declined the nearest, and the declined unit to someone else', () => {
    const near = unit({ id: 'near', location: at(35.1, -90) });
    const far = unit({ id: 'far', location: at(35.4, -90) });
    const first = household({ caseId: 'case-1', anchors: [{ kind: 'work', location: at(35, -90) }] });
    const second = household({ caseId: 'case-2', registeredAt: new Date('2026-11-05T00:00:00Z'), anchors: [{ kind: 'work', location: at(35, -90) }] });

    const before = runMatch([first, second], [near, far], DEFAULT_POLICY, NOW);
    expect(before.outcomes.map((o) => [o.caseId, o.unitId])).toEqual([['case-1', 'near'], ['case-2', 'far']]);

    const after = runMatch([first, second], [near, far], DEFAULT_POLICY, NOW, [{ caseId: 'case-1', unitId: 'near' }]);
    expect(after.outcomes.map((o) => [o.caseId, o.unitId])).toEqual([['case-1', 'far'], ['case-2', 'near']]);
    expect(after.outcomes.every((o) => o.checks?.every((c) => c.passed))).toBe(true);
  });

  it('ignores a declined pair that names nobody in the run, and gives the same result with none', () => {
    const data = generateSynthetic({ seed: 5, disasterId: 'd', households: 40, units: 40, now: NOW });
    const plain = runMatch(data.households, data.units, DEFAULT_POLICY, NOW);
    expect(runMatch(data.households, data.units, DEFAULT_POLICY, NOW, [])).toEqual(plain);
    expect(runMatch(data.households, data.units, DEFAULT_POLICY, NOW, [{ caseId: 'nobody', unitId: 'nothing' }])).toEqual(plain);
  });

  it('rejects duplicate IDs and malformed records', () => {
    expect(() => runMatch([household(), household()], [], DEFAULT_POLICY, NOW)).toThrow(/duplicate household/);
    expect(() => runMatch([], [unit(), unit()], DEFAULT_POLICY, NOW)).toThrow(/duplicate unit/);
    expect(() => runMatch([household({ householdSize: 0 })], [], DEFAULT_POLICY, NOW)).toThrow(/householdSize/);
    expect(() => runMatch([], [unit({ fmrCents: 0 })], DEFAULT_POLICY, NOW)).toThrow(/fmrCents/);
  });
});

describe('accessible units', () => {
  const attested = { present: true, evidence: 'landlord_attested' } as const;
  const rollIn = unit({ id: 'roll-in', accessibility: { roll_in_shower: attested } });
  const early = new Date('2026-11-02T00:00:00Z');
  const late = new Date('2026-11-10T00:00:00Z');
  const needs = (overrides: Parameters<typeof household>[0] = {}) => household({ caseId: 'case-needs', requiredAccessibility: ['roll_in_shower'], registeredAt: late, ...overrides });
  const plain = (overrides: Parameters<typeof household>[0] = {}) => household({ caseId: 'case-plain', registeredAt: early, ...overrides });
  const { accessibleUnitPriority: _priority, ...BEFORE_PRIORITY } = DEFAULT_POLICY;
  const { unneededAccessibilityFeatureMeters: _meters, ...BEFORE_METERS } = DEFAULT_POLICY;
  const withPriority = (accessibleUnitPriority: NonNullable<MatchingPolicy['accessibleUnitPriority']>): MatchingPolicy => ({ ...DEFAULT_POLICY, accessibleUnitPriority });
  const result = (run: ReturnType<typeof runMatch>) => Object.fromEntries(run.outcomes.map((o) => [o.caseId, o.unitId]));

  it('counts the features a unit has that the household did not ask for, by evidence the policy accepts', () => {
    const u = unit({ accessibility: {
      roll_in_shower: attested, grab_bars: { present: true, evidence: 'inspected' },
      ramp: { present: true, evidence: 'unverified' }, single_story: { present: false, evidence: 'inspected' },
    } });
    expect(unneededAccessibility(household(), u, DEFAULT_POLICY)).toEqual(['roll_in_shower', 'grab_bars']);
    expect(unneededAccessibility(household({ requiredAccessibility: ['grab_bars'] }), u, DEFAULT_POLICY)).toEqual(['roll_in_shower']);
    expect(unneededAccessibility(household(), u, { ...DEFAULT_POLICY, minAccessibilityEvidence: 'inspected' })).toEqual(['grab_bars']);
    expect(unneededAccessibility(household(), unit(), DEFAULT_POLICY)).toEqual([]);
  });

  it('by default gives the only accessible unit to the household that needs it, ahead of an earlier registration in its tier', () => {
    const run = runMatch([plain(), needs()], [rollIn], DEFAULT_POLICY, NOW);
    expect(result(run)).toEqual({ 'case-needs': 'roll-in', 'case-plain': null });
    expect(run.outcomes[0]!.flags.map((f) => f.code)).toEqual(['accessibility_inspection_required']);
  });

  it('by default still follows the tier, and flags the proposal for a person to decide', () => {
    const run = runMatch([plain(), needs({ priorityTier: 2 }), needs({ caseId: 'case-needs-2', priorityTier: 3 })], [rollIn], DEFAULT_POLICY, NOW);
    expect(result(run)).toEqual({ 'case-plain': 'roll-in', 'case-needs': null, 'case-needs-2': null });
    const proposed = run.outcomes.find((o) => o.caseId === 'case-plain')!;
    expect(proposed.flags.map((f) => f.code)).toEqual(['accessible_unit_needed_by_waiting_household']);
    expect(proposed.flags[0]!.detail).toContain('2 waiting household(s)');
    expect(proposed.summary).toContain('Decide who is offered it');
    const waiting = run.outcomes.find((o) => o.caseId === 'case-needs')!;
    expect(waiting).toMatchObject({ outcome: 'waiting_scarcity', eligibleUnitCount: 1 });
    expect(waiting.summary).toContain('1 of them went to a household with no accessibility requirements');
  });

  it('puts the household that needs the unit ahead of every tier when the policy says so', () => {
    const run = runMatch([plain(), needs({ priorityTier: 2 })], [rollIn], withPriority('ahead_of_tier'), NOW);
    expect(result(run)).toEqual({ 'case-needs': 'roll-in', 'case-plain': null });
    expect(run.outcomes.flatMap((o) => o.flags.map((f) => f.code))).not.toContain('accessible_unit_needed_by_waiting_household');
  });

  it.each([['none', withPriority('none')], ['a policy stored before the setting existed', BEFORE_PRIORITY]])('goes by tier and registration alone under %s, and flags it', (_name, policy) => {
    const run = runMatch([plain(), needs()], [rollIn], policy, NOW);
    expect(result(run)).toEqual({ 'case-plain': 'roll-in', 'case-needs': null });
    expect(run.outcomes[0]!.flags.map((f) => f.code)).toEqual(['accessible_unit_needed_by_waiting_household']);
  });

  it('does not flag a unit no waiting household could use, or two households that both have requirements', () => {
    const noOneWaits = runMatch([plain()], [rollIn], DEFAULT_POLICY, NOW);
    expect(noOneWaits.outcomes[0]!.flags).toEqual([]);
    // The waiting household needs a ramp, which the unit lacks.
    const cannotUse = runMatch([plain(), needs({ requiredAccessibility: ['ramp'] })], [rollIn], DEFAULT_POLICY, NOW);
    expect(cannotUse.outcomes.find((o) => o.caseId === 'case-plain')!.flags).toEqual([]);
    const bothNeed = runMatch([needs({ caseId: 'case-a', registeredAt: early }), needs({ caseId: 'case-b' })], [rollIn], DEFAULT_POLICY, NOW);
    expect(bothNeed.outcomes.flatMap((o) => o.flags.map((f) => f.code))).toEqual(['accessibility_inspection_required']);
  });

  it('orders households as the policy says', () => {
    const a = plain({ priorityTier: 1 });
    const b = needs({ priorityTier: 2 });
    const c = needs({ caseId: 'case-needs-same-tier', priorityTier: 1 });
    const order = (mode?: 'none' | 'within_tier' | 'ahead_of_tier') => [a, b, c].sort((x, y) => comparePriority(x, y, mode)).map((h) => h.caseId);
    expect(order()).toEqual(['case-plain', 'case-needs-same-tier', 'case-needs']);
    expect(order('none')).toEqual(['case-plain', 'case-needs-same-tier', 'case-needs']);
    expect(order('within_tier')).toEqual(['case-needs-same-tier', 'case-plain', 'case-needs']);
    expect(order('ahead_of_tier')).toEqual(['case-needs-same-tier', 'case-needs', 'case-plain']);
  });

  describe('where a household with no requirements is placed', () => {
    // One degree of latitude is about 111.2 km, so 0.01 is about 1.1 km.
    const h = plain({ anchors: [{ kind: 'school', location: at(35, -90) }] });
    const nearAccessible = unit({ id: 'near-accessible', location: at(35, -90), accessibility: { roll_in_shower: attested } });
    const meters = (unneededAccessibilityFeatureMeters: number): MatchingPolicy => ({ ...DEFAULT_POLICY, unneededAccessibilityFeatureMeters });

    it('is the plain unit when it is nearer than the setting allows for, leaving the accessible one free', () => {
      const plainUnit = unit({ id: 'plain-1km', location: at(35.01, -90) });
      const run = runMatch([h], [nearAccessible, plainUnit], DEFAULT_POLICY, NOW);
      expect(run.outcomes[0]).toMatchObject({ unitId: 'plain-1km', flags: [] });
      // The distance reported is the real one. The added distance only chooses.
      expect(run.outcomes[0]!.proximity!.costMeters).toBe(1112);
    });

    it('is the accessible unit when the plain one is farther than that', () => {
      const plainUnit = unit({ id: 'plain-3km', location: at(35.03, -90) });
      expect(runMatch([h], [nearAccessible, plainUnit], DEFAULT_POLICY, NOW).outcomes[0]!.unitId).toBe('near-accessible');
      expect(runMatch([h], [nearAccessible, plainUnit], meters(4_000), NOW).outcomes[0]!.unitId).toBe('plain-3km');
    });

    it.each([['zero', meters(0)], ['a policy stored before the setting existed', BEFORE_METERS]])('is the nearest unit under %s', (_name, policy) => {
      const plainUnit = unit({ id: 'plain-1km', location: at(35.01, -90) });
      expect(runMatch([h], [nearAccessible, plainUnit], policy, NOW).outcomes[0]!.unitId).toBe('near-accessible');
    });

    it('counts each feature, so the unit with more of them is the one kept free', () => {
      const two = unit({ id: 'two-features', location: at(35, -90), accessibility: { roll_in_shower: attested, grab_bars: attested } });
      const one = unit({ id: 'one-feature', location: at(35.01, -90), accessibility: { grab_bars: attested } });
      expect(runMatch([h], [two, one], DEFAULT_POLICY, NOW).outcomes[0]!.unitId).toBe('one-feature');
    });

    it('does not count a feature the household asked for', () => {
      const asks = needs({ anchors: h.anchors });
      const plainUnit = unit({ id: 'plain-1km', location: at(35.01, -90), accessibility: { roll_in_shower: attested } });
      expect(runMatch([asks], [nearAccessible, plainUnit], DEFAULT_POLICY, NOW).outcomes[0]!.unitId).toBe('near-accessible');
    });

    it('is still the accessible unit when there is no other: nothing is left empty', () => {
      expect(runMatch([h], [nearAccessible], DEFAULT_POLICY, NOW).outcomes[0]!.unitId).toBe('near-accessible');
    });
  });

  it('places as many households under every setting, and never fewer with requirements than without the rule', () => {
    const data = generateSynthetic({ seed: 5, disasterId: 'd', households: 150, units: 90, now: NOW });
    const count = (policy: MatchingPolicy) => {
      const run = runMatch(data.households, data.units, policy, NOW);
      const placed = new Set(run.outcomes.filter((o) => o.outcome === 'proposed').map((o) => o.caseId));
      return { placed: placed.size, inNeed: data.households.filter((x) => x.requiredAccessibility.length > 0 && placed.has(x.caseId)).length };
    };
    const off = count({ ...DEFAULT_POLICY, accessibleUnitPriority: 'none', unneededAccessibilityFeatureMeters: 0 });
    const within = count(DEFAULT_POLICY);
    const ahead = count(withPriority('ahead_of_tier'));
    expect(off.placed).toBeGreaterThan(0);
    expect(within.placed).toBe(off.placed);
    expect(ahead.placed).toBe(off.placed);
    expect(within.inNeed).toBeGreaterThanOrEqual(off.inNeed);
    expect(ahead.inNeed).toBeGreaterThanOrEqual(within.inNeed);
  });
});

describe('rankUnitsForHousehold', () => {
  it('lists eligible units nearest first and honours the limit', () => {
    const h = household({ anchors: [{ kind: 'work', location: at(35, -90) }] });
    const units = [
      unit({ id: 'c', location: at(35.3, -90) }),
      unit({ id: 'a', location: at(35.1, -90) }),
      unit({ id: 'leased', status: 'leased' }),
      unit({ id: 'b', location: at(35.2, -90) }),
    ];
    expect(rankUnitsForHousehold(h, units, DEFAULT_POLICY, NOW).map((r) => r.unitId)).toEqual(['a', 'b', 'c']);
    expect(rankUnitsForHousehold(h, units, DEFAULT_POLICY, NOW, 2).map((r) => r.unitId)).toEqual(['a', 'b']);
  });
});

describe('policy validation', () => {
  it('accepts the default policy', () => {
    expect(() => assertValidPolicy(DEFAULT_POLICY)).not.toThrow();
  });

  it.each([
    { maxPersonsPerBedroom: 0 },
    { studioMaxPersons: -1 },
    { studioMaxPersons: 1.5 },
    { studioMaxPersons: 3 },
    { headquartersApprovalAboveFmrBp: 5_000 },
    { vacancyMaxAgeHours: 0 },
    { eligibleProgramFits: [] },
    { version: '' },
    { anchorWeights: { ...DEFAULT_POLICY.anchorWeights, school: -1 } },
    { anchorWeights: { ...DEFAULT_POLICY.anchorWeights, school: '1' } },
    { anchorWeights: { school: 1 } },
    { anchorWeights: { ...DEFAULT_POLICY.anchorWeights, church: 1 } },
    { minAccessibilityEvidence: 'none' },
    { minAccessibilityEvidence: 'constructor' },
    { eligibleProgramFits: ['direct_lease', 'anything'] },
    { eligibleProgramFits: ['undetermined'] },
    { allowCommutePerimeter: 'no' },
    { accessibleUnitPriority: 'always' },
    { accessibleUnitPriority: null },
    { unneededAccessibilityFeatureMeters: -1 },
    { unneededAccessibilityFeatureMeters: 1.5 },
    { unneededAccessibilityFeatureMeters: 1_000_001 },
    { unneededAccessibilityFeatureMeters: '2000' },
    { moveInWithinDays: -1 },
    { moveInWithinDays: 1.5 },
    { moveInWithinDays: 366 },
    { moveInWithinDays: null },
    { maxMinLeaseMonths: 0 },
    { maxMinLeaseMonths: 121 },
    { maxMinLeaseMonths: '18' },
  ])('rejects %o', (override) => {
    expect(() => assertValidPolicy({ ...DEFAULT_POLICY, ...override } as unknown as MatchingPolicy)).toThrow(/Invalid matching policy/);
  });

  it('accepts a policy stored before the accessible-unit settings existed', () => {
    const { accessibleUnitPriority: _a, unneededAccessibilityFeatureMeters: _m, ...old } = DEFAULT_POLICY;
    expect(() => assertValidPolicy(old)).not.toThrow();
  });

  it('accepts a policy stored before the move-in and lease settings existed', () => {
    const { moveInWithinDays: _d, maxMinLeaseMonths: _m, assistanceMonths: _a, ...old } = DEFAULT_POLICY;
    expect(() => assertValidPolicy(old)).not.toThrow();
  });

  it('accepts a policy stored before the lease was weighed against the end of assistance', () => {
    const { assistanceMonths: _a, ...old } = DEFAULT_POLICY;
    expect(() => assertValidPolicy(old)).not.toThrow();
  });

  it('refuses months of assistance that are not a whole number from 1 to 120, or that have no lease check to go with', () => {
    for (const assistanceMonths of [0, -1, 1.5, 121, Number.NaN]) {
      expect(() => assertValidPolicy({ ...DEFAULT_POLICY, assistanceMonths })).toThrow(/assistanceMonths must be a whole number from 1 to 120/);
    }
    const { maxMinLeaseMonths: _m, ...noLease } = DEFAULT_POLICY;
    expect(() => assertValidPolicy(noLease)).toThrow(/assistanceMonths needs maxMinLeaseMonths/);
  });

  it('names every problem, not just the first', () => {
    const bad = { ...DEFAULT_POLICY, minAccessibilityEvidence: 'none', allowCommutePerimeter: 'no' } as unknown as MatchingPolicy;
    expect(() => assertValidPolicy(bad)).toThrow(/minAccessibilityEvidence.*allowCommutePerimeter/);
  });
});

describe('unit status transitions', () => {
  it('allows the leasing path and blocks shortcuts', () => {
    expect(canTransition('available', 'held')).toBe(true);
    expect(canTransition('held', 'leased')).toBe(true);
    expect(canTransition('available', 'leased')).toBe(false);
    expect(canTransition('withdrawn', 'held')).toBe(false);
    expect(canTransition('held', 'held')).toBe(false);
  });

  it('lets a paused unit only come back or be withdrawn, and pauses only a unit on offer', () => {
    expect(canTransition('available', 'paused')).toBe(true);
    expect(canTransition('paused', 'available')).toBe(true);
    expect(canTransition('paused', 'withdrawn')).toBe(true);
    expect(canTransition('paused', 'held')).toBe(false);
    expect(canTransition('paused', 'leased')).toBe(false);
    for (const from of ['held', 'leased', 'withdrawn'] as const) expect(canTransition(from, 'paused')).toBe(false);
  });
});

describe('synthetic data', () => {
  it('is identical for the same seed and different for another', () => {
    const options = { disasterId: 'd', households: 20, units: 20, now: NOW };
    expect(generateSynthetic({ seed: 1, ...options })).toEqual(generateSynthetic({ seed: 1, ...options }));
    expect(generateSynthetic({ seed: 2, ...options })).not.toEqual(generateSynthetic({ seed: 1, ...options }));
  });
});
