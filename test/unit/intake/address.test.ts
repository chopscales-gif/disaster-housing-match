import { describe, expect, it } from 'vitest';
import { addressKey, buildingKey, directionFreeKey, hasUnitDesignator } from '../../../src/intake/address.js';
import { formatAddress, type Address } from '../../../src/intake/canonical.js';

const base: Address = { line1: '12 Oak Street', unit: null, city: 'Exampleville', state: 'TN', postalCode: '38000' };
const key = (overrides: Partial<Address>) => addressKey({ ...base, ...overrides });

describe('addressKey', () => {
  it('ignores case, punctuation and suffix spelling', () => {
    expect(key({ line1: '12 oak st.' })).toBe(key({}));
    expect(key({ line1: '12  OAK   STREET' })).toBe(key({}));
  });

  it('folds directions', () => {
    expect(key({ line1: '12 North Oak Street' })).toBe(key({ line1: '12 N Oak St' }));
  });

  it('does not read "No" in the street line as a unit, since it may be North', () => {
    expect(key({ line1: '100 No Temple St' })).not.toBe(key({ line1: '100 No Main St' }));
    expect(key({ line1: '100 No Temple St' })).toBe('100 NO TEMPLE ST||38000');
    expect(key({ unit: 'No. 4' })).toBe(key({ unit: '4' }));
    expect(key({ unit: 'Number 4' })).toBe(key({ unit: '4' }));
  });

  it('does not mistake a word named like a built-in for a suffix', () => {
    expect(key({ line1: '12 Constructor Street' })).toBe('12 CONSTRUCTOR ST||38000');
  });

  it('treats a unit written in the street line the same as a separate unit', () => {
    const separate = key({ unit: '4B' });
    expect(key({ line1: '12 Oak Street Apt 4B' })).toBe(separate);
    expect(key({ line1: '12 Oak St #4B' })).toBe(separate);
    expect(key({ unit: 'Unit 4-B' })).toBe(separate);
  });

  it('keeps different units, numbers and ZIP codes apart', () => {
    expect(key({ unit: '4A' })).not.toBe(key({ unit: '4B' }));
    expect(key({ unit: '4' })).not.toBe(key({}));
    expect(key({ line1: '14 Oak Street' })).not.toBe(key({}));
    expect(key({ postalCode: '38001' })).not.toBe(key({}));
  });

  it('ignores the ZIP+4 extension', () => {
    expect(key({ postalCode: '38000-1234' })).toBe(key({}));
  });

  it('does not fold different street names that share a suffix word', () => {
    expect(key({ line1: '12 Oak Avenue' })).not.toBe(key({}));
  });
});

describe('buildingKey and hasUnitDesignator', () => {
  it('drops the unit designator and keeps the street and ZIP Code', () => {
    expect(buildingKey('500 ELM AVE|2|38000')).toBe('500 ELM AVE|38000');
    expect(buildingKey('500 ELM AVE||38000')).toBe('500 ELM AVE|38000');
  });

  it('says whether a key names a unit within the building', () => {
    expect(hasUnitDesignator('500 ELM AVE|2|38000')).toBe(true);
    expect(hasUnitDesignator('500 ELM AVE||38000')).toBe(false);
  });

  it('refuses anything that is not a key', () => {
    expect(() => buildingKey('500 ELM AVE|38000')).toThrow();
    expect(() => buildingKey('A|B|C|D')).toThrow();
  });
});

describe('directionFreeKey', () => {
  const key = (line1: string, unit: string | null = null) => addressKey({ line1, unit, city: 'Salt Lake City', state: 'UT', postalCode: '84105' });

  it('is the same for an address with and without its street directions', () => {
    expect(directionFreeKey(key('1021 E Garfield Ave'))).toBe(directionFreeKey(key('1021 Garfield Avenue')));
    expect(directionFreeKey(key('1430 East 900 South'))).toBe(directionFreeKey(key('1430 900 S')));
    expect(directionFreeKey(key('1430 E 900 S'))).toBe('1430 900|  |84105'.replace('|  |', '||'));
  });

  it('keeps the unit and the ZIP Code, and folds opposite directions too (the distance check tells those apart)', () => {
    expect(directionFreeKey(key('12 N Oak St', 'Apt 4'))).toBe('12 OAK ST|4|84105');
    expect(directionFreeKey(key('1430 E 900 S'))).toBe(directionFreeKey(key('1430 W 900 S')));
  });

  it('drops a direction even where it is the street\'s name, and leaves words that only begin like one', () => {
    expect(directionFreeKey(key('5 Northwest Pkwy'))).toBe('5 PKWY||84105');
    expect(directionFreeKey(key('5 Newport Way'))).toBe('5 NEWPORT WAY||84105');
  });
});

describe('an address written out for a person to read', () => {
  const at = (unit: string | null = null) => formatAddress({ ...base, unit });

  it('says "Unit" before a bare unit number and nothing before one that names itself', () => {
    expect(at()).toBe('12 Oak Street, Exampleville, TN 38000');
    expect(at('4')).toBe('12 Oak Street Unit 4, Exampleville, TN 38000');
    expect(at('B')).toBe('12 Oak Street Unit B, Exampleville, TN 38000');
    expect(at('Apt 4')).toBe('12 Oak Street Apt 4, Exampleville, TN 38000');
    expect(at('unit 4')).toBe('12 Oak Street unit 4, Exampleville, TN 38000');
    expect(at('Suite 2')).toBe('12 Oak Street Suite 2, Exampleville, TN 38000');
    expect(at('#4')).toBe('12 Oak Street #4, Exampleville, TN 38000');
    // A unit that only begins like a designator is still a bare one.
    expect(at('Unity')).toBe('12 Oak Street Unit Unity, Exampleville, TN 38000');
    expect(at('  ')).toBe('12 Oak Street, Exampleville, TN 38000');
  });
});
