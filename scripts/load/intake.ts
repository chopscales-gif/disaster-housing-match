/**
 * Measures how fast intake takes listing records, on synthetic feed records,
 * in a throwaway database on the local server, on this machine.
 *
 *   npm run load:intake [-- --records 2000 --workers 1,4,8]
 *
 * For each number of workers: a fresh disaster, then that many workers
 * sending new records at once, each record in its own transaction as a feed
 * run sends them, each with its own map location so no street data is needed.
 * Then the same records again, unchanged, which is what most of a daily feed
 * run is. Prints a table to paste into docs/research/load-test.md.
 *
 * Needs DATABASE_URL (the owner's login on the local server). Drops the
 * throwaway database at the end.
 */
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import pg from 'pg';
import { migrate } from '../../src/db/migrate.js';
import { resoAdapter } from '../../src/intake/adapters/reso.js';
import { ingestRecord } from '../../src/intake/pipeline.js';
import { createFmrArea } from '../../src/intake/store.js';
import { syntheticResoRecord } from '../../src/intake/synthetic/reso-feed.js';
import { createDataSource, createDisaster, withDisaster } from '../../src/registry/repository.js';

const { values } = parseArgs({ options: { records: { type: 'string', default: '2000' }, workers: { type: 'string', default: '1,4,8' } } });
const count = Number(values.records);
const workerCounts = values.workers.split(',').map(Number);
const adminUrl = process.env['DATABASE_URL'];
if (!adminUrl || !['localhost', '127.0.0.1'].includes(new URL(adminUrl).hostname) || !(count > 0) || workerCounts.some((w) => !(w >= 1))) {
  console.error('Usage: npm run load:intake [-- --records <n> --workers <n,n>]   (DATABASE_URL: the owner\'s login on a server on this machine)');
  process.exit(1);
}

const dbName = `dlth_test_load_${Date.now()}`;
const admin = new pg.Pool({ connectionString: adminUrl });
await admin.query(`CREATE DATABASE ${dbName}`);
const url = new URL(adminUrl);
url.pathname = `/${dbName}`;
// LOAD_LOG_SLOW_MS: have the throwaway database log every statement slower than this, to find what limits the rate.
const slowMs = process.env['LOAD_LOG_SLOW_MS'];
if (slowMs !== undefined && /^\d+$/.test(slowMs)) await admin.query(`ALTER DATABASE ${dbName} SET log_min_duration_statement = ${slowMs}`);
const pool = new pg.Pool({ connectionString: url.toString(), max: Math.max(...workerCounts) + 2 });
// LOAD_TIME_STATEMENTS=1: total the time each statement takes, as the program sees it, and print the slowest.
const timed = new Map<string, { ms: number; calls: number }>();
if (process.env['LOAD_TIME_STATEMENTS'] === '1') {
  // oxlint-disable-next-line unbound-method -- wrapped below and always called with the client as this
  const original = pg.Client.prototype.query;
  pg.Client.prototype.query = function (this: pg.Client, ...args: unknown[]) {
    const text = typeof args[0] === 'string' ? args[0] : (args[0] as { text?: string }).text ?? '';
    const key = text.replace(/\s+/g, ' ').slice(0, 90);
    const started = performance.now();
    const done = () => {
      const t = timed.get(key) ?? { ms: 0, calls: 0 };
      t.ms += performance.now() - started;
      t.calls += 1;
      timed.set(key, t);
    };
    const result = (original as (...a: unknown[]) => unknown).apply(this, args);
    if (result && typeof (result as Promise<unknown>).then === 'function') (result as Promise<unknown>).then(done, done);
    return result;
  } as typeof original;
}
try {
  await migrate(pool, path.resolve(import.meta.dirname, '../../db/migrations'));
  const source = await createDataSource(pool, { name: 'synthetic load feed', kind: 'synthetic', sourceClass: 'mls', rawRetentionDays: 30 });
  // A grid of made-up listings, each its own street address and point, inside one rent area.
  const records = Array.from({ length: count }, (_, i) => syntheticResoRecord(i + 1, {
    StreetNumber: String(1000 + i), StreetName: `Load ${Math.floor(i / 100)}`,
    Latitude: 35 + (i % 100) * 0.002, Longitude: -90 - Math.floor(i / 100) * 0.002,
    ModificationTimestamp: '2026-11-20T12:00:00Z',
  }));
  const box = { minLat: 34.5, maxLat: 36, minLon: -92, maxLon: -89.5 };

  const send = async (disasterId: string, workers: number) => {
    const outcomes = new Map<string, number>();
    let next = 0;
    const started = performance.now();
    await Promise.all(Array.from({ length: workers }, async () => {
      for (let i = next++; i < records.length; i = next++) {
        const r = await withDisaster(pool, disasterId, 'system: load test', (s) => ingestRecord(s, source, resoAdapter, records[i], new Date()));
        outcomes.set(r.outcome, (outcomes.get(r.outcome) ?? 0) + 1);
      }
    }));
    const seconds = (performance.now() - started) / 1000;
    return { seconds, outcomes: [...outcomes].map(([k, n]) => `${n} ${k}`).join(', ') };
  };

  console.log(`Node ${process.version}, ${os.cpus()[0]?.model ?? 'unknown CPU'} x${os.cpus().length}, ${(os.totalmem() / 2 ** 30).toFixed(0)} GB, PostgreSQL on this machine (Docker), ${count} records`);
  console.log('| Workers | New records: seconds | per second | outcomes | Same again: seconds | per second | outcomes |');
  console.log('|---|---|---|---|---|---|---|');
  for (const [n, workers] of workerCounts.entries()) {
    const disasterId = await createDisaster(pool, { declarationNumber: `DR-LOAD-${n + 1}`, name: 'Synthetic load test', declaredArea: box, commutePerimeter: box, timeZone: 'America/Chicago', declaredOn: '2026-11-01' });
    await createFmrArea(pool, { disasterId, name: 'Synthetic FMR Area', fiscalYear: 2027, area: box, ratesCents: [80_000, 90_000, 110_000, 150_000, 180_000] });
    // The database's own maintenance gathers table statistics as tables grow; a load test outruns it. LOAD_ANALYZE=1 gathers them first.
    if (process.env['LOAD_ANALYZE'] === '1') await pool.query('ANALYZE');
    const first = await send(disasterId, workers);
    const again = await send(disasterId, workers);
    console.log(`| ${workers} | ${first.seconds.toFixed(1)} | ${(count / first.seconds).toFixed(0)} | ${first.outcomes} | ${again.seconds.toFixed(1)} | ${(count / again.seconds).toFixed(0)} | ${again.outcomes} |`);
  }
  if (timed.size) {
    console.log('\nSlowest statements, total time as the program saw it:');
    for (const [q, t] of [...timed].sort((x, y) => y[1].ms - x[1].ms).slice(0, 10)) console.log(`${t.ms.toFixed(0).padStart(8)} ms ${String(t.calls).padStart(6)} calls  ${q}`);
  }
} finally {
  await pool.end();
  await admin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
  await admin.end();
}
