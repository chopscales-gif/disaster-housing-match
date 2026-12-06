import type { UnitStatus } from './types.js';

/**
 * A withdrawn or leased unit can come back only as available, never straight
 * to held. A paused unit is never held or leased: it goes back on offer, or it
 * is withdrawn.
 */
const ALLOWED: Readonly<Record<UnitStatus, readonly UnitStatus[]>> = {
  available: ['paused', 'held', 'withdrawn'],
  paused: ['available', 'withdrawn'],
  held: ['available', 'leased', 'withdrawn'],
  leased: ['available', 'withdrawn'],
  withdrawn: ['available'],
};

export function canTransition(from: UnitStatus, to: UnitStatus): boolean {
  return ALLOWED[from].includes(to);
}
