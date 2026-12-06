import { describe, expect, it } from 'vitest';
import { SOURCE_CLASSES } from '../../../src/registry/master.js';
import {
  askedBecause, compareDue, independentSightings, originGroup, sightedBy, type DueUnit, type SightedUnit, type SightingLink,
} from '../../../src/intake/sightings.js';

const NOW = new Date('2026-11-22T12:00:00Z');
const ago = (hours: number) => new Date(NOW.getTime() - hours * 3_600_000);
const WEEK = 168;
const link = (sourceClass: SightingLink['sourceClass'], overrides: Partial<SightingLink> = {}): SightingLink =>
  ({ sourceClass, offered: true, lastSeenActiveAt: ago(1), landlordId: null, ...overrides });
const unit = (links: SightingLink[], overrides: Partial<SightedUnit> = {}): SightedUnit => ({ landlordId: 'L1', lastConfirmedAt: null, links, ...overrides });

describe('where a source\'s listings come from', () => {
  it('groups the owner and the manager together, an MLS apart, and a rental-data API nowhere', () => {
    expect(SOURCE_CLASSES.map((c) => [c, originGroup(c)])).toEqual([
      ['owner_entry', 'direct'], ['manager_sync', 'direct'], ['mls', 'mls'], ['rental_data_api', null],
    ]);
  });
});

describe('independent sightings of a unit', () => {
  it('counts each group once, however many of its sources show the unit', () => {
    expect(independentSightings(unit([]), NOW, WEEK)).toBe(0);
    expect(sightedBy(unit([link('owner_entry')]), NOW, WEEK)).toEqual(['direct']);
    expect(sightedBy(unit([link('owner_entry'), link('manager_sync')]), NOW, WEEK)).toEqual(['direct']);
    expect(sightedBy(unit([link('mls'), link('mls')]), NOW, WEEK)).toEqual(['mls']);
    expect(sightedBy(unit([link('mls'), link('manager_sync')]), NOW, WEEK)).toEqual(['direct', 'mls']);
  });

  it('never counts a rental-data API', () => {
    expect(independentSightings(unit([link('rental_data_api'), link('rental_data_api')]), NOW, WEEK)).toBe(0);
    expect(independentSightings(unit([link('rental_data_api'), link('mls')]), NOW, WEEK)).toBe(1);
  });

  it('does not count a source that has said the unit is gone', () => {
    expect(independentSightings(unit([link('mls', { offered: false }), link('owner_entry')]), NOW, WEEK)).toBe(1);
  });

  it('counts a source only if it showed the unit on offer within the period', () => {
    expect(independentSightings(unit([link('mls', { lastSeenActiveAt: ago(WEEK) })]), NOW, WEEK)).toBe(1);
    expect(independentSightings(unit([link('mls', { lastSeenActiveAt: ago(WEEK + 1) })]), NOW, WEEK)).toBe(0);
    expect(independentSightings(unit([link('mls', { lastSeenActiveAt: ago(30) })]), NOW, 24)).toBe(0);
    // A time after "now" is not a sighting as of now.
    expect(independentSightings(unit([link('mls', { lastSeenActiveAt: ago(-1) })]), NOW, WEEK)).toBe(0);
  });

  it('counts an owner who has confirmed the unit vacant within the period, though they typed it in long before', () => {
    const old = link('owner_entry', { lastSeenActiveAt: ago(500), landlordId: 'L1' });
    expect(independentSightings(unit([old]), NOW, WEEK)).toBe(0);
    expect(independentSightings(unit([old], { lastConfirmedAt: ago(500) }), NOW, WEEK)).toBe(0);
    expect(independentSightings(unit([old], { lastConfirmedAt: ago(40) }), NOW, WEEK)).toBe(1);
  });

  it('takes a confirmation only from the contact that source gave, and only for the owner or manager', () => {
    const confirmed = { lastConfirmedAt: ago(40) };
    // The unit's contact is somebody else: a listing agent, say.
    expect(independentSightings(unit([link('owner_entry', { lastSeenActiveAt: ago(500), landlordId: 'L2' })], confirmed), NOW, WEEK)).toBe(0);
    expect(independentSightings(unit([link('owner_entry', { lastSeenActiveAt: ago(500) })], confirmed), NOW, WEEK)).toBe(0);
    // An agent's confirmation does not make a quiet MLS feed a sighting.
    expect(independentSightings(unit([link('mls', { lastSeenActiveAt: ago(500), landlordId: 'L1' })], confirmed), NOW, WEEK)).toBe(0);
    // Nor does it bring back a source that said the unit is gone.
    expect(independentSightings(unit([link('owner_entry', { offered: false, landlordId: 'L1' })], confirmed), NOW, WEEK)).toBe(0);
  });

  it('refuses a period that is not positive', () => {
    expect(() => sightedBy(unit([]), NOW, 0)).toThrow(/positive/);
    expect(() => sightedBy(unit([]), NOW, Number.NaN)).toThrow(/positive/);
  });
});

describe('why a landlord is asked', () => {
  it('says a source said the unit is gone before anything else', () => {
    expect(askedBecause({ unansweredGoneAt: ago(1), lastConfirmedAt: null })).toBe('said_gone');
    expect(askedBecause({ unansweredGoneAt: ago(1), lastConfirmedAt: ago(2) })).toBe('said_gone');
    expect(askedBecause({ unansweredGoneAt: null, lastConfirmedAt: null })).toBe('never_confirmed');
    expect(askedBecause({ unansweredGoneAt: null, lastConfirmedAt: ago(60) })).toBe('confirmation_ageing');
  });
});

describe('the order of the queue', () => {
  const due = (unitId: string, overrides: Partial<DueUnit> = {}): DueUnit =>
    ({ unitId, status: 'available', unansweredGoneAt: null, lastConfirmedAt: ago(60), independentSightings: 1, ...overrides });
  const order = (units: DueUnit[]) => [...units].sort(compareDue).map((u) => u.unitId);

  it('puts units a source has said are gone first, paused before held, longest waiting first', () => {
    expect(order([
      due('two-sightings', { independentSightings: 2 }),
      due('held-gone', { status: 'held', unansweredGoneAt: ago(30) }),
      due('paused-later', { status: 'paused', unansweredGoneAt: ago(2), independentSightings: 2 }),
      due('paused-first', { status: 'paused', unansweredGoneAt: ago(9), independentSightings: 0 }),
    ])).toEqual(['paused-first', 'paused-later', 'held-gone', 'two-sightings']);
  });

  it('then more independent sightings before fewer', () => {
    expect(order([
      due('none', { independentSightings: 0, lastConfirmedAt: null }),
      due('one', { independentSightings: 1 }),
      due('two', { independentSightings: 2, lastConfirmedAt: ago(49) }),
    ])).toEqual(['two', 'one', 'none']);
    expect(order([
      due('gone-one', { status: 'paused', unansweredGoneAt: ago(5), independentSightings: 1 }),
      due('gone-two', { status: 'paused', unansweredGoneAt: ago(5), independentSightings: 2 }),
    ])).toEqual(['gone-two', 'gone-one']);
  });

  it('then never confirmed, then the oldest confirmation, then the unit id', () => {
    expect(order([
      due('b', { lastConfirmedAt: ago(50) }),
      due('a', { lastConfirmedAt: ago(50) }),
      due('older', { lastConfirmedAt: ago(90) }),
      due('never', { lastConfirmedAt: null }),
    ])).toEqual(['never', 'older', 'a', 'b']);
  });

  it('gives the same order whatever order the units arrive in', () => {
    const units = [
      due('a', { independentSightings: 2 }), due('b', { status: 'paused', unansweredGoneAt: ago(3) }), due('c', { lastConfirmedAt: null }),
      due('d', { independentSightings: 0 }), due('e', { status: 'held', unansweredGoneAt: ago(3) }), due('f'),
    ];
    const expected = order(units);
    expect(order([...units].reverse())).toEqual(expected);
    expect(expected).toEqual(['b', 'e', 'a', 'c', 'f', 'd']);
    for (const u of units) expect(compareDue(u, u)).toBe(0);
  });
});
