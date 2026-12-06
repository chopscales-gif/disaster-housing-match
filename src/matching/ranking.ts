import type { MatchingPolicy } from '../domain/policy.js';
import type { AnchorKind, Household, Unit } from '../domain/types.js';
import { haversineMeters } from './geo.js';
import { driveKey, type DriveTimes } from './travel.js';

export interface AnchorDistance {
  kind: AnchorKind;
  meters: number;
  weight: number;
  /** Drive time in whole seconds, when the run measures drive time. Null where no route was found. */
  seconds?: number | null;
}

export interface Proximity {
  /**
   * Weighted average straight-line distance from the unit to the household's
   * anchors, in whole meters. Lower is better. Zero when the household has no
   * anchor that the policy weights above zero.
   */
  costMeters: number;
  anchors: AnchorDistance[];
  /**
   * Weighted average drive time to the anchors, in whole seconds, when the run
   * measures drive time (policy.travel). Null when an anchor the policy
   * weights above zero has no route to the unit: the unit cannot be reached
   * from somewhere the household depends on.
   */
  costSeconds?: number | null;
}

export function proximity(household: Household, unit: Unit, policy: MatchingPolicy, drive?: DriveTimes): Proximity {
  const driving = policy.travel === 'drive_time';
  const anchors: AnchorDistance[] = household.anchors.map((anchor, i) => ({
    kind: anchor.kind,
    meters: Math.round(haversineMeters(anchor.location, unit.location)),
    weight: policy.anchorWeights[anchor.kind],
    ...(driving ? { seconds: drive?.seconds[driveKey(household.caseId, i, unit.id)] ?? null } : {}),
  }));
  let weighted = 0;
  let weightedSeconds = 0;
  let totalWeight = 0;
  let unreachable = false;
  for (const a of anchors) {
    weighted += a.meters * a.weight;
    totalWeight += a.weight;
    if (driving && a.weight > 0) {
      if (a.seconds === null || a.seconds === undefined) unreachable = true;
      else weightedSeconds += a.seconds * a.weight;
    }
  }
  const costMeters = totalWeight > 0 ? Math.round(weighted / totalWeight) : 0;
  if (!driving) return { costMeters, anchors };
  return { costMeters, anchors, costSeconds: unreachable ? null : totalWeight > 0 ? Math.round(weightedSeconds / totalWeight) : 0 };
}
