import type { SourceClass } from '../registry/master.js';

/**
 * Independent sightings of a unit (docs/design/sourcing-and-dedup.md,
 * section 4). No database.
 *
 * A sighting is a source showing the unit on offer. Two sightings are
 * independent only when they come from different places, so sources are
 * grouped by where a listing comes from:
 *
 *   direct  the owner or manager, through our own form or a manager's software
 *   mls     a multiple listing service, entered by a listing agent
 *
 * Two sources in one group are one sighting: two MLS feeds usually carry the
 * same agent's listing. A rental-data API belongs to no group and never
 * counts, because it does not say where its listings come from, and that is
 * often one of the other two.
 */
export type OriginGroup = 'direct' | 'mls';

export function originGroup(sourceClass: SourceClass): OriginGroup | null {
  switch (sourceClass) {
    case 'owner_entry':
    case 'manager_sync':
      return 'direct';
    case 'mls':
      return 'mls';
    case 'rental_data_api':
      return null;
  }
}

/** What one source's link says, as far as sightings go. */
export interface SightingLink {
  sourceClass: SourceClass;
  /** False once the source has said the unit is gone. */
  offered: boolean;
  /** When the source last showed the unit on offer: a record, or a full run that carried it. */
  lastSeenActiveAt: Date;
  /** The contact this source gave for the unit, if any. */
  landlordId: string | null;
}

export interface SightedUnit {
  /** The contact the unit's vacancy requests go to. */
  landlordId: string | null;
  /** When that contact last confirmed the unit vacant. */
  lastConfirmedAt: Date | null;
  links: readonly SightingLink[];
}

/**
 * The groups showing the unit on offer at `now`.
 *
 * A link counts when its source still offers the unit and showed it on offer
 * within the last `countsForHours`. An owner types a unit in once and then
 * answers vacancy requests, so a direct link also counts when the contact it
 * gave is the unit's contact and that contact confirmed the unit vacant within
 * the same period.
 */
export function sightedBy(unit: SightedUnit, now: Date, countsForHours: number): OriginGroup[] {
  if (!(countsForHours > 0)) throw new Error('the period a sighting counts for must be positive');
  const since = now.getTime() - countsForHours * 3_600_000;
  const recent = (at: Date | null) => at !== null && at.getTime() >= since && at.getTime() <= now.getTime();
  const groups = new Set<OriginGroup>();
  for (const link of unit.links) {
    if (!link.offered) continue;
    const group = originGroup(link.sourceClass);
    if (group === null) continue;
    const confirmedByItsContact = group === 'direct' && link.landlordId !== null && link.landlordId === unit.landlordId && recent(unit.lastConfirmedAt);
    if (recent(link.lastSeenActiveAt) || confirmedByItsContact) groups.add(group);
  }
  return [...groups].sort();
}

export const independentSightings = (unit: SightedUnit, now: Date, countsForHours: number): number => sightedBy(unit, now, countsForHours).length;

export const ASKED_BECAUSE = ['said_gone', 'never_confirmed', 'confirmation_ageing'] as const;
export type AskedBecause = (typeof ASKED_BECAUSE)[number];

/** A unit due a vacancy request, as far as its place in the queue goes. */
export interface DueUnit {
  unitId: string;
  status: 'available' | 'paused' | 'held';
  /** When a source last said the unit is gone, if nobody has answered that. */
  unansweredGoneAt: Date | null;
  lastConfirmedAt: Date | null;
  independentSightings: number;
}

export function askedBecause(unit: Pick<DueUnit, 'unansweredGoneAt' | 'lastConfirmedAt'>): AskedBecause {
  if (unit.unansweredGoneAt !== null) return 'said_gone';
  return unit.lastConfirmedAt === null ? 'never_confirmed' : 'confirmation_ageing';
}

/**
 * The order requests are made in, first to be asked first:
 *
 *   1. units a source has said are gone, the paused ones before the held ones
 *      (a paused unit is one a household could have today), longest waiting
 *      first;
 *   2. then more independent sightings before fewer: a unit two kinds of
 *      source show on offer is the likeliest to be confirmed;
 *   3. then units never confirmed, then the oldest confirmation first;
 *   4. then by unit id, so the order is always the same.
 *
 * Within the units said to be gone, sightings come after the wait: the source
 * that said "gone" no longer counts, so the number says less there.
 */
export function compareDue(a: DueUnit, b: DueUnit): number {
  const gone = (u: DueUnit) => (u.unansweredGoneAt === null ? 2 : u.status === 'paused' ? 0 : 1);
  if (gone(a) !== gone(b)) return gone(a) - gone(b);
  if (a.unansweredGoneAt !== null && b.unansweredGoneAt !== null && a.unansweredGoneAt.getTime() !== b.unansweredGoneAt.getTime()) {
    return a.unansweredGoneAt.getTime() - b.unansweredGoneAt.getTime();
  }
  if (a.independentSightings !== b.independentSightings) return b.independentSightings - a.independentSightings;
  const confirmed = (u: DueUnit) => (u.lastConfirmedAt === null ? Number.NEGATIVE_INFINITY : u.lastConfirmedAt.getTime());
  if (confirmed(a) !== confirmed(b)) return confirmed(a) < confirmed(b) ? -1 : 1;
  return a.unitId < b.unitId ? -1 : a.unitId > b.unitId ? 1 : 0;
}
