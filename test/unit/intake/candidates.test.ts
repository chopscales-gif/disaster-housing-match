import { describe, expect, it } from 'vitest';
import { chooseAmong, type Candidate } from '../../../src/intake/candidates.js';
import { checkMerge, type Compared } from '../../../src/intake/merge-checks.js';

const facts = (o: Partial<Compared> = {}): Compared => ({ bedrooms: 2, bathrooms: 1, livingAreaSqft: 900, monthlyRentCents: 100_000, ...o });

/** A candidate whose unit holds `unit`, for a record that says the default facts. */
function candidate(unitId: string, level: Candidate['level'], o: Partial<Candidate> & { unit?: Partial<Compared>; meters?: number | null } = {}): Candidate {
  const { unit, meters = 10, ...rest } = o;
  const checks = checkMerge(facts(unit), facts(), meters);
  return {
    unitId, status: 'available', addressText: '12 Oak St', level, sameSource: false, otherAccount: false, sameSourceOnOffer: false, distanceMeters: meters, checks,
    blocking: level === 'unit' || checks.failures.length === 0, ...rest,
  };
}

describe('chooseAmong', () => {
  it('registers a record nothing held could be', () => {
    expect(chooseAmong([], false)).toEqual({ kind: 'register', differing: [] });
  });

  it('joins the one unit at exactly the same address when every check passes', () => {
    const one = candidate('u1', 'unit');
    expect(chooseAmong([one], true)).toEqual({ kind: 'join', candidate: one, forced: false });
  });

  it('does not join the one unit at the address while the record\'s own source still shows it on offer under another identifier', () => {
    const one = candidate('u1', 'unit', { sameSource: true, sameSourceOnOffer: true });
    const choice = chooseAmong([one], false);
    expect(choice).toMatchObject({ kind: 'review', unitId: 'u1' });
    expect(choice.kind === 'review' && choice.detail).toContain('this source still shows on offer under another identifier. A source lists a unit once, so this may be a second unit at the address. Not joined. Needs review.');
    // A person who says it is the same unit is taken at their word.
    expect(chooseAmong([one], false, 'u1')).toEqual({ kind: 'join', candidate: one, forced: true });
    // The source's other listing is gone: a second identifier is a relisting.
    const gone = candidate('u1', 'unit', { sameSource: true });
    expect(chooseAmong([gone], false)).toEqual({ kind: 'join', candidate: gone, forced: false });
  });

  it('sends a record to a person when the one unit at its address fails a check, naming the unit and the failure', () => {
    const choice = chooseAmong([candidate('u1', 'unit', { unit: { bedrooms: 3 } })], true);
    expect(choice).toMatchObject({ kind: 'review', unitId: 'u1' });
    expect(choice.kind === 'review' && choice.detail).toContain("it may not be the same unit: the unit's bedroom count is 3 and the record says 2. Not joined. Needs review.");
  });

  it('goes by the checks and not the order when a far unit and a near one share the address', () => {
    const far = candidate('far', 'unit', { meters: 4000 });
    const near = candidate('near', 'unit');
    expect(chooseAmong([far, near], true)).toEqual({ kind: 'join', candidate: near, forced: false });
  });

  it('never picks between two units that both pass', () => {
    const choice = chooseAmong([candidate('u1', 'unit'), candidate('u2', 'unit')], true);
    expect(choice).toMatchObject({ kind: 'review', unitId: null });
    expect(choice.kind === 'review' && choice.detail).toContain('Same address as 2 units (u1, u2), and nothing compared tells them apart.');
  });

  it('names no unit when several share the address and all fail', () => {
    const choice = chooseAmong([candidate('u1', 'unit', { unit: { bedrooms: 3 } }), candidate('u2', 'unit', { meters: 900 })], true);
    expect(choice).toMatchObject({ kind: 'review', unitId: null });
    expect(choice.kind === 'review' && choice.detail).toContain('it may be none of them: unit u1:');
  });

  it('does not join a withdrawn unit by itself', () => {
    const choice = chooseAmong([candidate('u1', 'unit', { status: 'withdrawn' })], true);
    expect(choice).toMatchObject({ kind: 'review', unitId: 'u1' });
    expect(choice.kind === 'review' && choice.detail).toContain('is withdrawn. It may be on offer again.');
  });

  it('never joins at building level by itself: a like unit goes to a person', () => {
    const choice = chooseAmong([candidate('u1', 'building')], true);
    expect(choice).toMatchObject({ kind: 'review', unitId: 'u1' });
    expect(choice.kind === 'review' && choice.detail).toBe(
      'Unit u1 is held at the same street address with no unit number, and this record gives one. Nothing that could be compared differs, so it may be the same unit. Not registered. Needs review.',
    );
    const several = chooseAmong([candidate('u1', 'building'), candidate('u2', 'building')], false);
    expect(several).toMatchObject({ kind: 'review', unitId: null });
    expect(several.kind === 'review' && several.detail).toContain('2 units (u1, u2) are held at the same street address with a unit number, and this record gives none.');
  });

  it('registers a record when the units in its building all differ from it, and says which they were', () => {
    const other = candidate('u1', 'building', { unit: { bedrooms: 1 } });
    expect(chooseAmong([other], true)).toEqual({ kind: 'register', differing: [other] });
  });

  it('prefers the unit at exactly the address to anything at building level', () => {
    const exact = candidate('u1', 'unit');
    expect(chooseAmong([exact, candidate('u2', 'building')], true)).toEqual({ kind: 'join', candidate: exact, forced: false });
  });

  it("joins on a reviewer's word whatever the checks say, but only to a unit the record could be taken for", () => {
    const failing = candidate('u1', 'unit', { unit: { bedrooms: 3 } });
    expect(chooseAmong([failing, candidate('u2', 'unit')], true, 'u1')).toEqual({ kind: 'join', candidate: failing, forced: true });
    const unlike = candidate('u3', 'building', { unit: { bedrooms: 1 } });
    expect(chooseAmong([unlike], true, 'u3')).toMatchObject({ kind: 'review', unitId: null });
    expect(chooseAmong([failing], true, 'elsewhere')).toMatchObject({ kind: 'review', unitId: null });
  });

  it('names at most five units in a message', () => {
    const many = Array.from({ length: 7 }, (_, i) => candidate(`u${i}`, 'unit'));
    const choice = chooseAmong(many, true);
    expect(choice.kind === 'review' && choice.detail).toContain('(u0, u1, u2, u3, u4 and 2 more)');
  });
});
