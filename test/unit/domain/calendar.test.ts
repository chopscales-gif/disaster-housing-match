import { describe, expect, it } from 'vitest';
import { addDays, addMonths, assertCalendarDay, assertTimeZone, assertValidCalendar, localDay, utcDay } from '../../../src/domain/calendar.js';

describe('a calendar day', () => {
  it('is a real day written YYYY-MM-DD', () => {
    for (const day of ['2026-11-21', '2028-02-29', '2000-01-01']) expect(() => assertCalendarDay(day)).not.toThrow();
    for (const day of ['2026-02-30', '2027-02-29', '2026-13-01', '2026-1-1', '21/11/2026', '2026-11-21T00:00:00Z', '', ' 2026-11-21']) {
      expect(() => assertCalendarDay(day)).toThrow(/is not a calendar day/);
    }
  });

  it('adds days across months, years and a leap day', () => {
    expect(addDays('2026-11-21', 0)).toBe('2026-11-21');
    expect(addDays('2026-11-21', 45)).toBe('2027-01-05');
    expect(addDays('2028-02-28', 1)).toBe('2028-02-29');
    expect(addDays('2027-02-28', 1)).toBe('2027-03-01');
  });

  it('adds months, ending on the last day of a shorter month', () => {
    expect(addMonths('2026-11-01', 18)).toBe('2028-05-01');
    expect(addMonths('2026-08-31', 18)).toBe('2028-02-29');
    expect(addMonths('2026-08-31', 6)).toBe('2027-02-28');
    expect(addMonths('2026-01-31', 1)).toBe('2026-02-28');
    expect(addMonths('2026-12-15', 1)).toBe('2027-01-15');
    expect(addMonths('2026-05-31', 0)).toBe('2026-05-31');
  });
});

describe('a time zone', () => {
  it('is a region and place', () => {
    for (const zone of ['America/Denver', 'America/Chicago', 'Pacific/Guam', 'America/Puerto_Rico', 'America/Indiana/Indianapolis']) {
      expect(() => assertTimeZone(zone)).not.toThrow();
    }
  });

  it('is not an abbreviation, an offset, or a name nobody knows', () => {
    for (const zone of ['MST', 'UTC', 'Mountain', '-07:00', 'Etc/GMT+7', 'Etc/UTC', 'posix/America/Denver', 'America/Nowhere', '']) {
      expect(() => assertTimeZone(zone)).toThrow(/is not a region and place/);
    }
    expect(() => assertValidCalendar({ timeZone: 'MST', declaredOn: null })).toThrow();
    expect(() => assertValidCalendar({ timeZone: null, declaredOn: '2026-02-30' })).toThrow();
    expect(() => assertValidCalendar({ timeZone: null, declaredOn: null })).not.toThrow();
  });
});

describe('the day it is somewhere', () => {
  it('follows the zone, daylight saving included', () => {
    expect(localDay(new Date('2026-11-22T06:59:59Z'), 'America/Denver')).toBe('2026-11-21');
    expect(localDay(new Date('2026-11-22T07:00:00Z'), 'America/Denver')).toBe('2026-11-22');
    expect(localDay(new Date('2026-07-02T05:59:59Z'), 'America/Denver')).toBe('2026-07-01');
    expect(localDay(new Date('2026-07-02T06:00:00Z'), 'America/Denver')).toBe('2026-07-02');
    // Arizona keeps standard time all year.
    expect(localDay(new Date('2026-07-02T06:30:00Z'), 'America/Phoenix')).toBe('2026-07-01');
    expect(localDay(new Date('2026-11-21T14:30:00Z'), 'Pacific/Guam')).toBe('2026-11-22');
    expect(localDay(new Date('2026-12-31T23:30:00Z'), 'America/New_York')).toBe('2026-12-31');
    expect(localDay(new Date('2027-01-01T04:59:59Z'), 'America/New_York')).toBe('2026-12-31');
    expect(localDay(new Date('2027-01-01T05:00:00Z'), 'America/New_York')).toBe('2027-01-01');
  });

  it('gives the same answer asked twice, and a different one for another zone at the same instant', () => {
    const instant = new Date('2026-11-22T01:30:00Z');
    expect(localDay(instant, 'America/Denver')).toBe('2026-11-21');
    expect(localDay(instant, 'America/Denver')).toBe('2026-11-21');
    expect(localDay(instant, 'Pacific/Guam')).toBe('2026-11-22');
    expect(utcDay(instant)).toBe('2026-11-22');
  });

  it('refuses a zone it does not know and a date that is not one', () => {
    expect(() => localDay(new Date('2026-11-22T01:30:00Z'), 'Mountain')).toThrow(/is not a region and place/);
    expect(() => localDay(new Date('nonsense'), 'America/Denver')).toThrow(/not a valid date/);
  });
});
