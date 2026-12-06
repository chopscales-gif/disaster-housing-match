import type { MatchingPolicy } from '../domain/policy.js';
import type { Household, Unit } from '../domain/types.js';
import { driveKey, type DriveTimes } from '../matching/travel.js';
import type { Router } from './osrm.js';

/**
 * Asks the routing service for the drive time from each key place a household
 * depends on (an anchor the policy weights above zero) to each unit the
 * household qualifies for, and nothing else.
 */
export async function driveTimesFor(router: Router, pairs: readonly { household: Household; unit: Unit }[], policy: MatchingPolicy): Promise<DriveTimes> {
  const byAnchor = new Map<string, { household: Household; index: number; units: Unit[] }>();
  for (const { household, unit } of pairs) {
    household.anchors.forEach((anchor, index) => {
      if (policy.anchorWeights[anchor.kind] <= 0) return;
      const key = `${household.caseId}#${index}`;
      const entry = byAnchor.get(key) ?? { household, index, units: [] };
      entry.units.push(unit);
      byAnchor.set(key, entry);
    });
  }
  const seconds: Record<string, number | null> = {};
  for (const { household, index, units } of byAnchor.values()) {
    const times = await router.durations(household.anchors[index]!.location, units.map((u) => u.location));
    units.forEach((unit, i) => { seconds[driveKey(household.caseId, index, unit.id)] = times[i]!; });
  }
  return { label: router.label, seconds };
}
