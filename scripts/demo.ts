/**
 * Runs the matching engine on synthetic data and prints a summary. No database
 * needed. Usage: npm run demo -- [households] [units] [seed]
 */
import { DEFAULT_POLICY } from '../src/domain/policy.js';
import { runMatch } from '../src/matching/engine.js';
import { generateSynthetic } from '../src/synthetic/generate.js';

const [households = 1300, units = 1500, seed = 1] = process.argv.slice(2).map(Number);
const now = new Date('2026-11-21T12:00:00Z');
const data = generateSynthetic({ seed, disasterId: 'synthetic-disaster', households, units, now });

const started = performance.now();
const run = runMatch(data.households, data.units, DEFAULT_POLICY, now);
const seconds = (performance.now() - started) / 1000;

const count = (outcome: string) => run.outcomes.filter((o) => o.outcome === outcome).length;
console.log(`SYNTHETIC DATA. ${households} households, ${units} units, seed ${seed}, policy ${run.policyVersion}.`);
console.log(`Matched in ${seconds.toFixed(2)} s.`);
console.log(`  proposed:          ${count('proposed')}`);
console.log(`  waiting, scarcity: ${count('waiting_scarcity')}`);
console.log(`  no eligible unit:  ${count('no_eligible_unit')}`);

for (const outcome of ['proposed', 'waiting_scarcity', 'no_eligible_unit'] as const) {
  const sample = run.outcomes.find((o) => o.outcome === outcome);
  if (!sample) continue;
  console.log(`\nExample (${outcome}), ${sample.caseId}: ${sample.summary}`);
  if (sample.checks) for (const c of sample.checks) console.log(`  [${c.passed ? 'pass' : 'FAIL'}] ${c.detail}`);
  else console.log(`  Units failing each requirement: ${JSON.stringify(sample.rejections)}`);
}
