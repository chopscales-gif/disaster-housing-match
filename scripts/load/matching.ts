/**
 * Measures how long the matching engine takes as a disaster grows, on
 * synthetic data, on this machine. No database.
 *
 *   npm run load:matching [-- --stop-after-seconds 300]
 *
 * Sizes double from 500 households and 600 units. Each size runs once, in
 * this process; the run stops after the first size that takes longer than the
 * limit. Prints a table to paste into docs/research/load-test.md.
 *
 * What this measures is the engine alone: eligibility, priority and the
 * assignment, as runMatch does them. Not the database, not the screen, not
 * the network. A different machine gives different numbers.
 */
import os from 'node:os';
import { parseArgs } from 'node:util';
import { DEFAULT_POLICY } from '../../src/domain/policy.js';
import { runMatch } from '../../src/matching/engine.js';
import { generateSynthetic } from '../../src/synthetic/generate.js';

const { values } = parseArgs({ options: { 'stop-after-seconds': { type: 'string', default: '300' } } });
const limit = Number(values['stop-after-seconds']);
const now = new Date('2026-11-21T12:00:00Z');

console.log(`Node ${process.version}, ${os.cpus()[0]?.model ?? 'unknown CPU'} x${os.cpus().length}, ${(os.totalmem() / 2 ** 30).toFixed(0)} GB, policy ${DEFAULT_POLICY.version}`);
console.log('| Households | Units | Seconds | Proposed | Waiting (scarcity) | No eligible unit | Heap after (MB) |');
console.log('|---|---|---|---|---|---|---|');
for (let households = 500, units = 600; ; households *= 2, units *= 2) {
  const data = generateSynthetic({ seed: 1, disasterId: 'synthetic-load', households, units, now });
  const started = performance.now();
  const run = runMatch(data.households, data.units, DEFAULT_POLICY, now);
  const seconds = (performance.now() - started) / 1000;
  const count = (outcome: string) => run.outcomes.filter((o) => o.outcome === outcome).length;
  const heap = process.memoryUsage().heapUsed / 2 ** 20;
  console.log(`| ${households.toLocaleString('en-US')} | ${units.toLocaleString('en-US')} | ${seconds.toFixed(1)} | ${count('proposed')} | ${count('waiting_scarcity')} | ${count('no_eligible_unit')} | ${heap.toFixed(0)} |`);
  if (seconds > limit) {
    console.log(`Stopped: the last size took more than ${limit} s.`);
    break;
  }
  if (households >= 64_000) break;
}
