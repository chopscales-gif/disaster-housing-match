import { describe, expect, it } from 'vitest';
import {
  DEFAULT_GEOCODE_POLICY,
  judgeCandidates,
  type AddressParts,
  type GeocodeCandidate,
} from '../../../src/intake/geocoding/geocoder.js';

const typed: AddressParts = {
  houseNumber: 350, preDirection: 'N', streetName: 'State', postDirection: null, zip: '84103', state: 'UT',
};

function candidate(overrides: Partial<AddressParts> = {}, rating = 0, location = { lat: 40.77556, lon: -111.88809 }): GeocodeCandidate {
  const parts = { ...typed, ...overrides };
  return { parts, location, rating, matchedAddress: `${parts.houseNumber} ${parts.preDirection ?? ''} ${parts.streetName} St`, };
}

const judge = (t: AddressParts, c: GeocodeCandidate[]) => judgeCandidates(t, c, DEFAULT_GEOCODE_POLICY);

describe('judging geocoder candidates', () => {
  it('takes a match that agrees with what was typed', () => {
    const best = candidate();
    expect(judge(typed, [best, candidate({ houseNumber: 98 }, 9)])).toEqual({ ok: true, candidate: best, directionLeftOff: false });
  });

  it('ignores letter case and spacing when comparing', () => {
    expect(judge({ ...typed, streetName: ' state ', state: 'ut' }, [candidate()]).ok).toBe(true);
  });

  it('allows a direction the geocoder adds, but not one it changes', () => {
    expect(judge({ ...typed, preDirection: null }, [candidate({}, 2)]).ok).toBe(true);
    expect(judge(typed, [candidate({ preDirection: 'S' }, 2)]).ok).toBe(false);
    expect(judge({ ...typed, postDirection: 'W' }, [candidate({ postDirection: 'E' })]).ok).toBe(false);
  });

  describe('a typed direction the match leaves off', () => {
    const sylvan: AddressParts = { ...typed, houseNumber: 2002, preDirection: 'E', streetName: 'Sylvan' };
    const bare = (rating = 0, location = { lat: 40.72, lon: -111.83 }, overrides: Partial<AddressParts> = {}) =>
      candidate({ ...sylvan, preDirection: null, ...overrides }, rating, location);

    it('is taken on a named street when the geocoder offers no other place, and says so', () => {
      const best = bare(2);
      expect(judge(sylvan, [best])).toEqual({ ok: true, candidate: best, directionLeftOff: true });
      expect(judge({ ...sylvan, preDirection: null, postDirection: 'E' }, [candidate({ ...sylvan, preDirection: null, postDirection: null })]))
        .toMatchObject({ ok: true, directionLeftOff: true });
    });

    it('is refused when another place has the same number and street name, whatever its score', () => {
      const verdict = judge(sylvan, [bare(2), bare(14, { lat: 40.95, lon: -111.83 })]);
      expect(verdict.ok).toBe(false);
      if (!verdict.ok) expect(verdict.reason).toContain('another place with that number and street name');
    });

    it('is not put off by a nearby copy of the same place, another number or another street', () => {
      const others = [bare(3, { lat: 40.7201, lon: -111.83 }), bare(9, { lat: 40.95, lon: -111.83 }, { houseNumber: 2000 }), bare(9, { lat: 40.95, lon: -111.83 }, { streetName: 'Sylvia' })];
      expect(judge(sylvan, [bare(2), ...others])).toMatchObject({ ok: true, directionLeftOff: true });
    });

    it('is refused on a numbered street, where the direction is part of which street it is', () => {
      const grid: AddressParts = { ...typed, houseNumber: 210, preDirection: 'E', streetName: '400', postDirection: 'S' };
      expect(judge(grid, [candidate({ ...grid, postDirection: null })]).ok).toBe(false);
      expect(judge(grid, [candidate({ ...grid, preDirection: null })]).ok).toBe(false);
    });

    it('is refused when one direction is left off and the other is changed', () => {
      const both: AddressParts = { ...sylvan, postDirection: 'S' };
      expect(judge(both, [candidate({ ...both, preDirection: null, postDirection: 'N' })]).ok).toBe(false);
    });

    it('is refused under rules that do not allow it, including rules stored before the choice existed', () => {
      expect(judgeCandidates(sylvan, [bare()], { ...DEFAULT_GEOCODE_POLICY, directionLeftOffNamedStreet: 'refuse' }).ok).toBe(false);
      expect(judgeCandidates(sylvan, [bare()], { maxRating: 20, maxTieSpreadMeters: 100 }).ok).toBe(false);
    });

    it('still has to pass the score limit and the two-places rule', () => {
      expect(judge(sylvan, [bare(DEFAULT_GEOCODE_POLICY.maxRating + 1)]).ok).toBe(false);
    });
  });

  it.each([
    ['a different house number', { houseNumber: 398 }, 'house number'],
    ['no house number on the match', { houseNumber: null }, 'house number'],
    ['a different street', { streetName: 'Nora' }, 'street name'],
    ['a different ZIP code', { zip: '84111' }, 'ZIP code'],
    ['a different state', { state: 'ID' }, 'state'],
  ])('refuses %s even when the score is good', (_name, overrides, word) => {
    const verdict = judge(typed, [candidate(overrides, 0)]);
    expect(verdict.ok).toBe(false);
    if (!verdict.ok) expect(verdict.reason).toContain(word);
  });

  it('refuses a match scored looser than the limit, and takes one at the limit', () => {
    expect(judge(typed, [candidate({}, DEFAULT_GEOCODE_POLICY.maxRating)]).ok).toBe(true);
    expect(judge(typed, [candidate({}, DEFAULT_GEOCODE_POLICY.maxRating + 1)]).ok).toBe(false);
  });

  it('refuses an address with no house number or no match at all', () => {
    expect(judge({ ...typed, houseNumber: null }, [candidate()]).ok).toBe(false);
    expect(judge(typed, []).ok).toBe(false);
  });

  it('refuses two equally scored matches in different places', () => {
    const far = candidate({}, 0, { lat: 40.79, lon: -111.88809 });
    const verdict = judge(typed, [candidate(), far]);
    expect(verdict.ok).toBe(false);
    if (!verdict.ok) expect(verdict.reason).toContain('two places');
  });

  it('takes equally scored matches that are the same place', () => {
    const near = candidate({}, 0, { lat: 40.7756, lon: -111.88809 });
    expect(judge(typed, [candidate(), near]).ok).toBe(true);
  });
});
