import type { Household, Unit } from '../domain/types.js';
import type { Flag } from './eligibility.js';

export const DISTRICT_KINDS = ['unified', 'elementary', 'secondary'] as const;
export type DistrictKind = (typeof DISTRICT_KINDS)[number];

/** A school district, as the Census Bureau's boundaries give it. */
export interface SchoolDistrict {
  kind: DistrictKind;
  /** State code and NCES local education agency number, for example 4900030. */
  geoid: string;
  name: string;
}

/**
 * The school districts of the units and of the households' schools, looked up
 * before a run (src/schools) and handed to the engine, which stays pure. Kept
 * with the run, so a run can be reproduced without the boundaries.
 */
export interface SchoolDistricts {
  /** What gave the districts: the boundary files, their school year and checksums. */
  label: string;
  /** By unit ID. An empty list: the unit lies in no district the boundaries hold. */
  units: Readonly<Record<string, readonly SchoolDistrict[]>>;
  /** By schoolKey, for each key place of kind school. An empty list as for units. */
  schools: Readonly<Record<string, readonly SchoolDistrict[]>>;
}

/** One household's key place of kind school. Key places are numbered in the order the household lists them. */
export const schoolKey = (caseId: string, anchorIndex: number): string => `${caseId}#${anchorIndex}`;

const names = (districts: readonly SchoolDistrict[]): string => districts.map((d) => d.name).join(' and ');

/**
 * The flags a unit raises for a household's schools, under a policy that
 * checks school districts. They never block a match: a child displaced from
 * home may be able to stay at the school they attend wherever the family
 * lives, and whether they can is for the school district, not for us.
 *
 * A unit is in another district when, for some kind of district the school
 * lies in, the unit does not lie in the same one. Where a state has separate
 * elementary and secondary districts, a unit that differs in only one of them
 * is flagged, though it may not matter for the child's grade: the record does
 * not hold grades, and saying too much here costs a phone call, saying too
 * little a child's way to school.
 */
export function schoolDistrictFlags(household: Household, unit: Unit, districts: SchoolDistricts): Flag[] {
  const schools = household.anchors.flatMap((a, i) => (a.kind === 'school' ? [i] : []));
  if (schools.length === 0) return [];
  const atUnit = districts.units[unit.id] ?? [];
  const unknown: number[] = [];
  const other: { place: number; school: readonly SchoolDistrict[] }[] = [];
  schools.forEach((anchorIndex, n) => {
    const atSchool = districts.schools[schoolKey(household.caseId, anchorIndex)] ?? [];
    if (atSchool.length === 0 || atUnit.length === 0) {
      unknown.push(n);
      return;
    }
    const differs = atSchool.some((s) => !atUnit.some((u) => u.kind === s.kind && u.geoid === s.geoid));
    if (differs) other.push({ place: n, school: atSchool });
  });
  const which = (n: number) => (schools.length === 1 ? "the household's school" : `the household's school ${n + 1}`);
  const flags: Flag[] = [];
  if (other.length > 0) {
    flags.push({
      code: 'school_in_other_district',
      detail:
        `This unit is in ${names(atUnit)}; ${other.map((o) => `${which(o.place)} is in ${names(o.school)}`).join(', and ')}. ` +
        'A child displaced from home may be able to stay at the school they attend, with transportation; when they live in another district, ' +
        'the two districts agree how to share its cost, or share it equally (McKinney-Vento Act, 42 U.S.C. 11432(g)(1)(J)(iii)). ' +
        "Tell the family, and the homeless education liaison of each district, before placement.",
    });
  }
  if (unknown.length > 0) {
    flags.push({
      code: 'school_district_not_known',
      detail:
        `The school district of ${atUnit.length === 0 ? 'this unit' : unknown.map(which).join(' and ')} is not in the boundaries this run used (${districts.label}). ` +
        'Find it before placement: a child may be able to stay at the school they attend, and the districts concerned arrange the transportation.',
    });
  }
  return flags;
}
