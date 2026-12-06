/**
 * A disaster's calendar: the time zone its days are counted in and the day it
 * was declared (migration 024). Days are YYYY-MM-DD strings, which compare in
 * calendar order as text.
 */

/** What matching is told about a disaster. Either may be null for a disaster created before migration 024. */
export interface DisasterCalendar {
  /** IANA name, for example America/Denver. */
  timeZone: string | null;
  /** The day the disaster was declared, YYYY-MM-DD. */
  declaredOn: string | null;
}

const DAY = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Throws unless `day` is a real calendar day written YYYY-MM-DD. */
export function assertCalendarDay(day: string): void {
  const parts = DAY.exec(day);
  const date = parts ? new Date(Date.UTC(Number(parts[1]), Number(parts[2]) - 1, Number(parts[3]))) : null;
  if (!date || Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== day) {
    throw new Error(`"${day}" is not a calendar day written YYYY-MM-DD`);
  }
}

/**
 * Throws unless `zone` is a region and place, for example America/Denver. An
 * abbreviation or a fixed offset is refused: it does not follow daylight
 * saving time. The database refuses the same (disasters_check_time_zone).
 */
export function assertTimeZone(zone: string): void {
  let known = zone.includes('/') && !/^(Etc|posix|right)\//i.test(zone);
  if (known) {
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: zone });
    } catch {
      known = false;
    }
  }
  if (!known) throw new Error(`time zone "${zone}" is not a region and place (for example America/Denver)`);
}

const formatters = new Map<string, Intl.DateTimeFormat>();
// A match run asks the same question for every pair, so the last answer is kept.
let last: { ms: number; timeZone: string; day: string } | null = null;

/** The calendar day it is in `timeZone` at `instant`. Throws on a zone that is not known: it never falls back to another zone. */
export function localDay(instant: Date, timeZone: string): string {
  const ms = instant.getTime();
  if (Number.isNaN(ms)) throw new Error('the instant is not a valid date');
  if (last && last.ms === ms && last.timeZone === timeZone) return last.day;
  let formatter = formatters.get(timeZone);
  if (!formatter) {
    assertTimeZone(timeZone);
    formatter = new Intl.DateTimeFormat('en-US', { timeZone, calendar: 'gregory', numberingSystem: 'latn', year: 'numeric', month: '2-digit', day: '2-digit' });
    formatters.set(timeZone, formatter);
  }
  const parts = formatter.formatToParts(instant);
  const part = (type: string) => parts.find((p) => p.type === type)!.value;
  const day = `${part('year').padStart(4, '0')}-${part('month')}-${part('day')}`;
  assertCalendarDay(day);
  last = { ms, timeZone, day };
  return day;
}

/** Throws unless what a calendar says is usable: a known zone and a real day, where each is given. */
export function assertValidCalendar(calendar: DisasterCalendar): void {
  if (calendar.timeZone !== null) assertTimeZone(calendar.timeZone);
  if (calendar.declaredOn !== null) assertCalendarDay(calendar.declaredOn);
}

/** The UTC calendar day of `instant`. */
export function utcDay(instant: Date): string {
  return new Date(Date.UTC(instant.getUTCFullYear(), instant.getUTCMonth(), instant.getUTCDate())).toISOString().slice(0, 10);
}

/** The calendar day `days` after `day`. */
export function addDays(day: string, days: number): string {
  assertCalendarDay(day);
  const [y, m, d] = day.split('-').map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

/**
 * The same day of the month `months` later. Where that month is shorter, its
 * last day: eighteen months after 31 August is the last day of February.
 */
export function addMonths(day: string, months: number): string {
  assertCalendarDay(day);
  const [y, m, d] = day.split('-').map(Number) as [number, number, number];
  const first = new Date(Date.UTC(y, m - 1 + months, 1));
  const last = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate();
  return new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth(), Math.min(d, last))).toISOString().slice(0, 10);
}
