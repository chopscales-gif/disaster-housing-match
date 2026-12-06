/**
 * The checks made before a record from one source is joined to a unit that
 * another record already produced (docs/design/sourcing-and-dedup.md, step 4).
 * Pure: no database.
 *
 * A record reaches these checks only when its address, unit designator and ZIP
 * Code match the unit's exactly. The checks can only stop a join: a record that
 * fails one is sent to a person and nothing is joined. A difference in rent
 * never stops a join, because two sources quoting different rents for one unit
 * is ordinary. It is recorded and shown.
 *
 * The numbers are a choice, not a finding (see docs/ASSUMPTIONS.md).
 */
export interface MergePolicy {
  version: string;
  /** Two records for one address are the same unit only if their map locations are this close. */
  sameUnitMaxMeters: number;
  /** Living areas are taken to agree when they differ by no more than this share of the larger. */
  livingAreaTolerance: number;
  /** A rent difference above this share of the higher rent is recorded for a person to see. */
  rentNoteTolerance: number;
}

export const DEFAULT_MERGE_POLICY: MergePolicy = {
  version: 'merge-2026-11-22',
  sameUnitMaxMeters: 250,
  livingAreaTolerance: 0.1,
  rentNoteTolerance: 0.1,
};

/** The facts compared. A null means that side does not state it. */
export interface Compared {
  bedrooms: number;
  bathrooms: number | null;
  livingAreaSqft: number | null;
  monthlyRentCents: number;
}

export interface Check {
  check: 'location' | 'bedrooms' | 'bathrooms' | 'livingArea';
  /** not_compared: one side or both do not state it, so there was nothing to compare. */
  result: 'agrees' | 'differs' | 'not_compared';
  unit: number | null;
  record: number | null;
}

/** What is kept with the link: every check, the values compared and the rules in force. */
export interface MergeChecks {
  policyVersion: string;
  checks: Check[];
  rent: { unitCents: number; recordCents: number; apart: boolean };
  /** Why the record cannot be joined to the unit, in plain words. Empty when it can. */
  failures: string[];
  /** Set when a person decided in review that this is the same unit, whatever the checks said: who. */
  decidedBy?: string;
  /**
   * With `decidedBy`: where the record itself put the unit, if it said. A
   * record joined on a person's word may lie further from the unit than the
   * checks allow, so later records from its source are measured from here.
   */
  recordLocation?: { lat: number; lon: number };
}

export function checkMerge(unit: Compared, record: Compared, distanceMeters: number | null, policy: MergePolicy = DEFAULT_MERGE_POLICY): MergeChecks {
  const checks: Check[] = [];
  const failures: string[] = [];
  const compare = (check: Check['check'], u: number | null, r: number | null, agrees: (u: number, r: number) => boolean, failure: (u: number, r: number) => string) => {
    if (u === null || r === null) {
      checks.push({ check, result: 'not_compared', unit: u, record: r });
      return;
    }
    const ok = agrees(u, r);
    checks.push({ check, result: ok ? 'agrees' : 'differs', unit: u, record: r });
    if (!ok) failures.push(failure(u, r));
  };

  // For the location, what is kept is how far the record is from the unit.
  // A null distance means the record has no map location to compare.
  if (distanceMeters === null) {
    checks.push({ check: 'location', result: 'not_compared', unit: 0, record: null });
  } else {
    const near = distanceMeters <= policy.sameUnitMaxMeters;
    checks.push({ check: 'location', result: near ? 'agrees' : 'differs', unit: 0, record: distanceMeters });
    if (!near) failures.push(`the map locations are ${distanceMeters} m apart`);
  }
  compare('bedrooms', unit.bedrooms, record.bedrooms, (u, r) => u === r, (u, r) => `the unit's bedroom count is ${u} and the record says ${r}`);
  compare('bathrooms', unit.bathrooms, record.bathrooms, (u, r) => u === r, (u, r) => `the unit's bathroom count is ${u} and the record says ${r}`);
  compare(
    'livingArea', unit.livingAreaSqft, record.livingAreaSqft,
    (u, r) => Math.abs(u - r) <= policy.livingAreaTolerance * Math.max(u, r),
    (u, r) => `the unit's living area is ${u} sq ft and the record says ${r}`,
  );

  const higher = Math.max(unit.monthlyRentCents, record.monthlyRentCents);
  const apart = Math.abs(unit.monthlyRentCents - record.monthlyRentCents) > policy.rentNoteTolerance * higher;
  return { policyVersion: policy.version, checks, rent: { unitCents: unit.monthlyRentCents, recordCents: record.monthlyRentCents, apart }, failures };
}
