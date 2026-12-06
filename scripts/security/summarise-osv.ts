import { readFileSync } from 'node:fs';

/**
 * Summarises an osv-scanner JSON report: findings by severity, and the
 * packages with the most critical and high findings.
 *
 *   npx tsx scripts/security/summarise-osv.ts <report.json>
 *
 * Severity is the CVSS base score OSV gives (critical 9 and up, high 7, medium
 * 4, low below 4). "Not scored" means the advisory carries no score.
 */
interface Report {
  results?: {
    packages?: {
      package: { name: string; version?: string; ecosystem?: string };
      groups?: { ids: string[]; max_severity?: string }[];
    }[];
  }[];
}

const file = process.argv[2];
if (!file) {
  console.error('Usage: npx tsx scripts/security/summarise-osv.ts <report.json>');
  process.exit(2);
}
const text = readFileSync(file, 'utf8').trim();
const report = (text ? JSON.parse(text) : {}) as Report;

const LEVELS = ['critical', 'high', 'medium', 'low', 'not scored'] as const;
type Level = (typeof LEVELS)[number];
const level = (score: string | undefined): Level => {
  const s = Number(score);
  if (!score || Number.isNaN(s)) return 'not scored';
  return s >= 9 ? 'critical' : s >= 7 ? 'high' : s >= 4 ? 'medium' : 'low';
};

const totals = new Map<Level, number>(LEVELS.map((l) => [l, 0]));
const serious = new Map<string, number>();
for (const result of report.results ?? []) {
  for (const p of result.packages ?? []) {
    for (const g of p.groups ?? []) {
      const l = level(g.max_severity);
      totals.set(l, totals.get(l)! + 1);
      if (l === 'critical' || l === 'high') {
        const key = `${p.package.ecosystem ?? ''} ${p.package.name} ${p.package.version ?? ''}`.trim();
        serious.set(key, (serious.get(key) ?? 0) + 1);
      }
    }
  }
}
const all = [...totals.values()].reduce((a, b) => a + b, 0);
if (all === 0) {
  console.log('No known vulnerabilities.');
} else {
  console.log(`${all} known vulnerabilities: ${LEVELS.map((l) => `${totals.get(l)} ${l}`).join(', ')}.`);
  const top = [...serious.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 15);
  if (top.length > 0) {
    console.log('Packages with the most critical and high findings:');
    for (const [name, n] of top) console.log(`  ${n}  ${name}`);
  }
}
