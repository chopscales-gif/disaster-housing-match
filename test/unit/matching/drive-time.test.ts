import { describe, expect, it } from 'vitest';
import { DEFAULT_POLICY, type MatchingPolicy } from '../../../src/domain/policy.js';
import { pairsNeedingTimes, runMatch } from '../../../src/matching/engine.js';
import { proximity } from '../../../src/matching/ranking.js';
import { driveKey, type DriveTimes } from '../../../src/matching/travel.js';
import { household, NOW, unit } from './fixtures.js';

const DRIVE: MatchingPolicy = { ...DEFAULT_POLICY, version: 'drive-test', travel: 'drive_time', unneededAccessibilityFeatureSeconds: 150 };
const HOME = { kind: 'work' as const, location: { lat: 35, lon: -90 } };
// Unit near is closer in a straight line; unit far is closer by road (a bridge, say).
const near = unit({ id: 'unit-near', location: { lat: 35.01, lon: -90 } });
const far = unit({ id: 'unit-far', location: { lat: 35.03, lon: -90 } });
const h = household({ anchors: [HOME] });
const times = (entries: Record<string, number | null>): DriveTimes => ({ label: 'synthetic', seconds: entries });

describe('drive time', () => {
  it('is measured only when the policy says so, and then needs the times', () => {
    expect(proximity(h, near, DEFAULT_POLICY).costSeconds).toBeUndefined();
    expect(() => runMatch([h], [near], DRIVE, NOW)).toThrow(/needs drive times/);
  });

  it('scores a unit by the weighted drive time to the household\'s key places', () => {
    const p = proximity(h, near, DRIVE, times({ [driveKey('case-1', 0, 'unit-near')]: 600 }));
    expect(p.costSeconds).toBe(600);
    expect(p.anchors[0]).toMatchObject({ kind: 'work', seconds: 600 });
  });

  it('proposes the unit nearer by road even when it is farther in a straight line', () => {
    const drive = times({ [driveKey('case-1', 0, 'unit-near')]: 1500, [driveKey('case-1', 0, 'unit-far')]: 400 });
    const run = runMatch([h], [near, far], DRIVE, NOW, [], undefined, drive);
    expect(run.outcomes[0]).toMatchObject({ outcome: 'proposed', unitId: 'unit-far' });
    expect(run.outcomes[0]!.summary).toMatch(/averages 7 min by car/);
    // In a straight line the same run proposes the other.
    expect(runMatch([h], [near, far], DEFAULT_POLICY, NOW).outcomes[0]!.unitId).toBe('unit-near');
  });

  it('does not propose a unit with no road route from a key place, and says so', () => {
    const drive = times({ [driveKey('case-1', 0, 'unit-near')]: null });
    const run = runMatch([h], [near], DRIVE, NOW, [], undefined, drive);
    expect(run.outcomes[0]).toMatchObject({ outcome: 'no_eligible_unit', rejections: { no_route: 1 } });
  });

  it('counts an unneeded accessibility feature as seconds of drive time', () => {
    const accessible = unit({ id: 'unit-ramp', location: { lat: 35.01, lon: -90 }, accessibility: { ramp: { present: true, evidence: 'inspected' } } });
    const drive = times({ [driveKey('case-1', 0, 'unit-ramp')]: 300, [driveKey('case-1', 0, 'unit-far')]: 400 });
    // 300 s plus 150 for the ramp it does not need is more than 400 s: the plain unit is proposed, and the ramp kept free.
    expect(runMatch([h], [accessible, far], DRIVE, NOW, [], undefined, drive).outcomes[0]!.unitId).toBe('unit-far');
  });

  it('asks for times only for the pairs that meet every requirement', () => {
    const tooSmall = unit({ id: 'unit-studio', bedrooms: 0 });
    expect(pairsNeedingTimes([h], [near, tooSmall], DRIVE, NOW).map((p) => p.unit.id)).toEqual(['unit-near']);
  });
});
