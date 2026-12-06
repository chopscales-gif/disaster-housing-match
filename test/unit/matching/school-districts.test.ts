import { describe, expect, it } from 'vitest';
import { DEFAULT_POLICY, type MatchingPolicy } from '../../../src/domain/policy.js';
import type { GeoPoint } from '../../../src/domain/types.js';
import { runMatch } from '../../../src/matching/engine.js';
import { schoolKey, type SchoolDistrict, type SchoolDistricts } from '../../../src/matching/schools.js';
import { schoolDistrictsFor, type DistrictLookup } from '../../../src/schools/districts.js';
import { household, NOW, unit } from './fixtures.js';

const CHECK: MatchingPolicy = { ...DEFAULT_POLICY, version: 'school-test', checkSchoolDistricts: true };
const NORTH: SchoolDistrict = { kind: 'unified', geoid: '9900001', name: 'North Synthetic School District' };
const SOUTH: SchoolDistrict = { kind: 'unified', geoid: '9900002', name: 'South Synthetic School District' };
const SCHOOL = { kind: 'school' as const, location: { lat: 35, lon: -90 } };
const WORK = { kind: 'work' as const, location: { lat: 35.1, lon: -90 } };
const withSchool = household({ anchors: [WORK, SCHOOL] });
const districts = (units: Record<string, SchoolDistrict[]>, schools: Record<string, SchoolDistrict[]>): SchoolDistricts => ({ label: 'synthetic boundaries', units, schools });
const flagsOf = (run: ReturnType<typeof runMatch>) => run.outcomes[0]!.flags.map((f) => f.code);

describe('school districts', () => {
  it('are looked at only when the policy says so, and then are needed', () => {
    expect(flagsOf(runMatch([withSchool], [unit()], DEFAULT_POLICY, NOW))).toEqual([]);
    expect(() => runMatch([withSchool], [unit()], CHECK, NOW)).toThrow(/needs the districts/);
  });

  it('raise nothing when the unit is in the school\'s district', () => {
    const run = runMatch([withSchool], [unit()], CHECK, NOW, [], undefined, undefined, districts({ 'unit-1': [NORTH] }, { [schoolKey('case-1', 1)]: [NORTH] }));
    expect(flagsOf(run)).toEqual([]);
  });

  it('flag a unit in another district, naming both, and still propose it', () => {
    const run = runMatch([withSchool], [unit()], CHECK, NOW, [], undefined, undefined, districts({ 'unit-1': [SOUTH] }, { [schoolKey('case-1', 1)]: [NORTH] }));
    expect(run.outcomes[0]).toMatchObject({ outcome: 'proposed', unitId: 'unit-1' });
    expect(flagsOf(run)).toEqual(['school_in_other_district']);
    const detail = run.outcomes[0]!.flags[0]!.detail;
    expect(detail).toMatch(/This unit is in South Synthetic School District; the household's school is in North Synthetic School District\./);
    expect(detail).toMatch(/42 U\.S\.C\. 11432\(g\)\(1\)\(J\)\(iii\)/);
    expect(run.outcomes[0]!.summary).toMatch(/Before placement: This unit is in South/);
  });

  it('never change which unit is proposed', () => {
    const near = unit({ id: 'unit-near', location: { lat: 35.01, lon: -90 } });
    const far = unit({ id: 'unit-far', location: { lat: 35.2, lon: -90 } });
    const d = districts({ 'unit-near': [SOUTH], 'unit-far': [NORTH] }, { [schoolKey('case-1', 1)]: [NORTH] });
    expect(runMatch([withSchool], [near, far], CHECK, NOW, [], undefined, undefined, d).outcomes[0]!.unitId).toBe(
      runMatch([withSchool], [near, far], DEFAULT_POLICY, NOW).outcomes[0]!.unitId,
    );
  });

  it('say so when a district cannot be found', () => {
    const noUnit = runMatch([withSchool], [unit()], CHECK, NOW, [], undefined, undefined, districts({ 'unit-1': [] }, { [schoolKey('case-1', 1)]: [NORTH] }));
    expect(flagsOf(noUnit)).toEqual(['school_district_not_known']);
    expect(noUnit.outcomes[0]!.flags[0]!.detail).toMatch(/The school district of this unit is not in the boundaries this run used \(synthetic boundaries\)/);
    const noSchool = runMatch([withSchool], [unit()], CHECK, NOW, [], undefined, undefined, districts({ 'unit-1': [NORTH] }, {}));
    expect(noSchool.outcomes[0]!.flags[0]!.detail).toMatch(/The school district of the household's school is not/);
  });

  it('look only at key places that are schools, and name each school when there are several', () => {
    expect(flagsOf(runMatch([household({ anchors: [WORK] })], [unit()], CHECK, NOW, [], undefined, undefined, districts({}, {})))).toEqual([]);
    const two = household({ anchors: [SCHOOL, WORK, SCHOOL] });
    const run = runMatch([two], [unit()], CHECK, NOW, [], undefined, undefined, districts({ 'unit-1': [NORTH] }, { [schoolKey('case-1', 0)]: [NORTH], [schoolKey('case-1', 2)]: [SOUTH] }));
    expect(run.outcomes[0]!.flags[0]!.detail).toMatch(/the household's school 2 is in South Synthetic School District\./);
  });

  it('flag a unit that differs in one of separate elementary and secondary districts', () => {
    const elemA: SchoolDistrict = { kind: 'elementary', geoid: '9900010', name: 'A Elementary District' };
    const elemB: SchoolDistrict = { kind: 'elementary', geoid: '9900011', name: 'B Elementary District' };
    const high: SchoolDistrict = { kind: 'secondary', geoid: '9900020', name: 'Union High District' };
    const run = runMatch([withSchool], [unit()], CHECK, NOW, [], undefined, undefined, districts({ 'unit-1': [elemB, high] }, { [schoolKey('case-1', 1)]: [elemA, high] }));
    expect(flagsOf(run)).toEqual(['school_in_other_district']);
    expect(run.outcomes[0]!.flags[0]!.detail).toMatch(/This unit is in B Elementary District and Union High District/);
  });

  it('are kept with the run and reproduce it', () => {
    const d = districts({ 'unit-1': [SOUTH] }, { [schoolKey('case-1', 1)]: [NORTH] });
    const first = runMatch([withSchool], [unit()], CHECK, NOW, [], undefined, undefined, d);
    const again = runMatch([withSchool], [unit()], CHECK, NOW, [], undefined, undefined, JSON.parse(JSON.stringify(d)));
    expect(again).toEqual(first);
  });
});

describe('looking up school districts', () => {
  it('asks only about the schools of households that have one and the units they qualify for', async () => {
    const asked: GeoPoint[][] = [];
    const lookup: DistrictLookup = {
      describe: async () => 'fake boundaries',
      districtsAt: async (points) => {
        asked.push([...points]);
        return points.map((p) => (p.lat === 35 ? [NORTH] : [SOUTH]));
      },
      close: async () => {},
    };
    const noSchool = household({ caseId: 'case-2', anchors: [WORK] });
    const a = unit({ id: 'unit-a', location: { lat: 35.5, lon: -90 } });
    const b = unit({ id: 'unit-b', location: { lat: 36, lon: -90 } });
    const found = await schoolDistrictsFor(lookup, [{ household: withSchool, unit: a }, { household: noSchool, unit: b }]);
    expect(asked).toEqual([[SCHOOL.location, a.location]]);
    expect(found).toEqual({ label: 'fake boundaries', schools: { [schoolKey('case-1', 1)]: [NORTH] }, units: { 'unit-a': [SOUTH] } });
  });
});
