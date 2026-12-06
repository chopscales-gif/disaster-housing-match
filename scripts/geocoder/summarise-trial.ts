import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { DEFAULT_GEOCODE_POLICY } from '../../src/intake/geocoding/geocoder.js';

/**
 * Prints the figures quoted in docs/research/geocoder-accuracy-trial.md from a
 * results file written by accuracy-trial.ts.
 *
 *   npm run geocoder:trial:summary -- docs/research/geocoder-trial-results.json
 */
interface Result {
  county: string | null;
  gridStreet: boolean;
  hasUnit: boolean;
  outcome: 'matched' | 'refused' | 'not testable';
  reason: string | null;
  rating: number | null;
  errorMeters: number | null;
  countyChanged: boolean | null;
  milliseconds: number | null;
  refusedGuessErrorMeters: number | null;
  directionCase: 'left off' | 'swapped' | null;
  /** Absent in results written before the direction rule changed. */
  directionLeftOff?: boolean | null;
}

const file = process.argv[2];
if (!file) {
  console.error('Usage: npm run geocoder:trial:summary -- <results file>');
  process.exit(1);
}
const results = (JSON.parse(await readFile(path.resolve(file), 'utf8')) as { results: Result[] }).results;

/** Linear interpolation between the two nearest ranks. */
function quantile(values: readonly number[], p: number): number {
  const v = [...values].sort((a, b) => a - b);
  const k = (v.length - 1) * p;
  const lo = Math.floor(k);
  return v[lo]! + (v[Math.ceil(k)]! - v[lo]!) * (k - lo);
}
const share = (part: number, whole: number) => `${part} of ${whole} (${((100 * part) / whole).toFixed(1)}%)`;
/** Wilson 95% interval for a share. */
function interval(part: number, whole: number): string {
  const z = 1.96;
  const p = part / whole;
  const denominator = 1 + (z * z) / whole;
  const centre = (p + (z * z) / (2 * whole)) / denominator;
  const half = (z * Math.sqrt((p * (1 - p)) / whole + (z * z) / (4 * whole * whole))) / denominator;
  return `${(100 * (centre - half)).toFixed(1)} to ${(100 * (centre + half)).toFixed(1)}%`;
}
function distances(label: string, meters: readonly number[]): void {
  if (meters.length === 0) return console.log(`${label}: none`);
  const over = (limit: number) => share(meters.filter((m) => m > limit).length, meters.length);
  const at = (p: number) => Math.round(quantile(meters, p));
  console.log(
    `${label}: n=${meters.length}; median ${at(0.5)} m, 90th ${at(0.9)} m, 95th ${at(0.95)} m, 99th ${at(0.99)} m, worst ${Math.round(Math.max(...meters))} m; ` +
      `over 100 m ${over(100)}, over 250 m ${over(250)}, over 1 km ${over(1000)}`,
  );
}
const tally = <T>(items: readonly T[], key: (item: T) => string): [string, number][] => {
  const counts = new Map<string, number>();
  for (const item of items) counts.set(key(item), (counts.get(key(item)) ?? 0) + 1);
  return [...counts].sort((a, b) => b[1] - a[1]);
};

const testable = results.filter((r) => r.outcome !== 'not testable');
const matched = testable.filter((r) => r.outcome === 'matched');
const refused = testable.filter((r) => r.outcome === 'refused');
const accepted = matched.filter((r) => r.rating! <= DEFAULT_GEOCODE_POLICY.maxRating);

console.log(`Address points: ${results.length}. Not testable: ${results.length - testable.length} (${tally(results.filter((r) => r.outcome === 'not testable'), (r) => r.reason!).map(([k, n]) => `${k}: ${n}`).join('; ')}).`);
console.log(`\nAccepted under the rules in use (score limit ${DEFAULT_GEOCODE_POLICY.maxRating}): ${share(accepted.length, testable.length)}, 95% interval ${interval(accepted.length, testable.length)}`);
distances('Distance from the known point, accepted', accepted.map((r) => r.errorMeters!));
console.log(`Accepted and placed in a different county: ${accepted.filter((r) => r.countyChanged).length}`);
distances('  accepted with every typed direction in the match', accepted.filter((r) => !r.directionLeftOff).map((r) => r.errorMeters!));
distances('  accepted with a typed direction left off the match', accepted.filter((r) => r.directionLeftOff).map((r) => r.errorMeters!));

console.log('\nScores of the matches that passed every other rule:');
console.log(`  ${tally(matched, (r) => String(r.rating)).sort((a, b) => Number(a[0]) - Number(b[0])).map(([k, n]) => `${k}: ${n}`).join(', ')}`);
for (const limit of [0, 5, 10, 15, 20]) {
  const under = matched.filter((r) => r.rating! <= limit);
  distances(`  score limit ${limit}, accepted ${share(under.length, testable.length)}`, under.map((r) => r.errorMeters!));
}

console.log('\nRefusals, and how far the refused best guess was from the known point:');
for (const [reason, count] of tally(refused, (r) => r.reason!)) {
  distances(`  ${reason} (${share(count, testable.length)})`, refused.filter((r) => r.reason === reason && r.refusedGuessErrorMeters !== null).map((r) => r.refusedGuessErrorMeters!));
}
const leftOff = refused.filter((r) => r.directionCase === 'left off');
distances('  direction left off the match', leftOff.map((r) => r.refusedGuessErrorMeters!));
distances('    of those, named streets', leftOff.filter((r) => !r.gridStreet).map((r) => r.refusedGuessErrorMeters!));
distances('    of those, numbered (grid) streets', leftOff.filter((r) => r.gridStreet).map((r) => r.refusedGuessErrorMeters!));
distances('  direction swapped for another', refused.filter((r) => r.directionCase === 'swapped').map((r) => r.refusedGuessErrorMeters!));

console.log('\nWhat the rules in use would give if every remaining refusal for a direction left off the match were allowed:');
for (const [label, extra] of [['on any street', leftOff], ['on named streets only', leftOff.filter((r) => !r.gridStreet)]] as const) {
  const all = [...accepted.map((r) => r.errorMeters!), ...extra.map((r) => r.refusedGuessErrorMeters!)];
  distances(`  ${label}, accepted ${share(all.length, testable.length)}`, all);
}

console.log('\nAccepted under the rules in use, by kind of address:');
const METRO = new Set(['49035', '49049', '49011', '49057']); // Salt Lake, Utah, Davis, Weber
const groups: [string, (r: Result) => boolean][] = [
  ['Salt Lake, Utah, Davis and Weber counties', (r) => METRO.has(r.county ?? '')],
  ['the other 25 counties', (r) => !METRO.has(r.county ?? '')],
  ['numbered (grid) streets', (r) => r.gridStreet],
  ['named streets', (r) => !r.gridStreet],
  ['address point has a unit number', (r) => r.hasUnit],
  ['address point has no unit number', (r) => !r.hasUnit],
];
for (const [label, test] of groups) {
  const base = testable.filter(test);
  const ok = accepted.filter(test);
  distances(`  ${label}, accepted ${share(ok.length, base.length)}`, ok.map((r) => r.errorMeters!));
}

const times = testable.map((r) => r.milliseconds!);
console.log(`\nLookup time: median ${quantile(times, 0.5)} ms, 95th ${Math.round(quantile(times, 0.95))} ms, 99th ${Math.round(quantile(times, 0.99))} ms, slowest ${Math.max(...times)} ms (4 lookups at a time on a laptop).`);
