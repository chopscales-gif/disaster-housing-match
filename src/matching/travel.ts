/**
 * Drive times from a household's key places to units, worked out before a run
 * by a routing service (src/routing) and handed to the engine, which stays
 * pure. Kept with the run, so a run can be reproduced without the service.
 */
export interface DriveTimes {
  /** What gave the times: the routing engine, its profile and the road data, with the data's checksum. */
  label: string;
  /** Whole seconds by key (driveKey). Null where the service found no route. A pair not asked about is missing. */
  seconds: Readonly<Record<string, number | null>>;
}

/** One household anchor to one unit. Anchors are numbered in the order the household lists them. */
export const driveKey = (caseId: string, anchorIndex: number, unitId: string): string => `${caseId}#${anchorIndex}>${unitId}`;
