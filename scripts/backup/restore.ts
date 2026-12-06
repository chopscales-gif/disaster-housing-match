import { spawn } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import pg from 'pg';
import { exited, hashFile, tableFacts, type FileEntry, type Manifest, migrationsOf, readOptions, sha256Tap, urlFor } from './common.js';

/**
 * Restores a backup made by backup.ts into a server that does not yet hold
 * its databases, then proves the restore complete.
 *
 *   npm run db:restore -- --from <backup directory> [--container <target container>]
 *
 * DATABASE_URL names the target server (an owner login). The private key
 * must be in gpg's keyring (GNUPGHOME selects which).
 *
 * Refuses before changing anything if any stored file differs from the
 * manifest, or if the target already holds one of the databases with a
 * table in it. An empty database of the same name, as a new server makes for
 * its first login, is dropped and made again from the backup.
 *
 * Each database is analyzed once restored, so the planner has statistics.
 * Afterwards every table's rows, a checksum of its contents and the applied
 * migrations are compared with the manifest. Exits 1 on any difference.
 */
const options = readOptions(process.argv.slice(2), ['from', 'container']);
const url = process.env['DATABASE_URL'];
const from = options.get('from');
const container = options.get('container') ?? 'femahousingsolution-db-1';
if (!url || !from) {
  console.error('Usage: DATABASE_URL=<target> npm run db:restore -- --from <backup directory> [--container <name>]');
  process.exit(2);
}
const manifest = JSON.parse(readFileSync(path.join(from, 'manifest.json'), 'utf8')) as Manifest;
if (manifest.format !== 'dlth-backup-1') throw new Error(`Unknown backup format "${String(manifest.format)}".`);
const user = decodeURIComponent(new URL(url).username);
const started = Date.now();

// 1. Every stored file is the one the backup wrote.
for (const entry of [manifest.globals, ...manifest.databases.flatMap((d) => (d.extensionTables ? [d, d.extensionTables] : [d]))]) {
  const file = path.join(from, entry.file);
  if ((await hashFile(file)) !== entry.storedSha256 || statSync(file).size !== entry.storedBytes) {
    console.error(`${entry.file} is not the file the backup wrote. Nothing was restored.`);
    process.exit(1);
  }
}
console.log(`Files match the manifest (backup of ${manifest.createdAt}, PostgreSQL ${manifest.serverVersion}).`);

// 2. The target does not hold the data already.
const admin = new pg.Client({ connectionString: urlFor(url, 'postgres') });
await admin.connect();
const toDrop: string[] = [];
for (const db of manifest.databases) {
  const there = await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [db.name]);
  if (there.rowCount === 0) continue;
  const probe = new pg.Client({ connectionString: urlFor(url, db.name) });
  await probe.connect();
  const tables = await tableFacts(probe);
  await probe.end();
  if (Object.keys(tables).length > 0) {
    console.error(`The target already has database ${db.name} with tables in it. Nothing was restored.`);
    process.exit(1);
  }
  toDrop.push(db.name);
}
const roles = new Set((await admin.query<{ rolname: string }>('SELECT rolname FROM pg_roles')).rows.map((r) => r.rolname));

/** Decrypts `entry` into `command` run in the container, checking the plain bytes against the manifest. */
async function decryptInto(entry: FileEntry, command: string[], edit?: (text: string) => string): Promise<void> {
  const gpg = spawn('gpg', ['--batch', '--no-tty', '--quiet', '--decrypt', path.join(from!, entry.file)], { stdio: ['ignore', 'pipe', 'pipe'] });
  const target = spawn('docker', ['exec', '-i', container, ...command], { stdio: ['pipe', 'pipe', 'pipe'] });
  target.stdout.resume();
  const plain = sha256Tap();
  if (edit) {
    // Small (roles only): read whole, check, edit, then send.
    const chunks: Buffer[] = [];
    await Promise.all([exited(gpg, 'gpg'), pipeline(gpg.stdout, plain.stream, async (source: AsyncIterable<Buffer>) => {
      for await (const c of source) chunks.push(c);
    })]);
    if (plain.digest() !== entry.plainSha256) throw new Error(`${entry.file} decrypted to something other than what was backed up.`);
    target.stdin.end(edit(Buffer.concat(chunks).toString('utf8')));
    await exited(target, command[0]!);
    return;
  }
  await Promise.all([exited(gpg, 'gpg'), exited(target, command[0]!), pipeline(gpg.stdout, plain.stream, target.stdin)]);
  if (plain.digest() !== entry.plainSha256) throw new Error(`${entry.file} decrypted to something other than what was backed up.`);
}

// 3. Roles first: the databases' owners and grants name them. A role the target
// already has (its first login) is altered, not made again.
await decryptInto(manifest.globals, ['psql', '-U', user, '-d', 'postgres', '-v', 'ON_ERROR_STOP=1', '-q'], (sql) =>
  sql.split('\n').filter((line) => {
    const made = /^CREATE ROLE ("?)([^";]+)\1;$/.exec(line);
    return !(made && roles.has(made[2]!));
  }).join('\n'));
console.log('Roles restored.');

// 4. Each database, made again from its dump with its own settings and grants.
for (const db of manifest.databases) {
  const t0 = Date.now();
  if (toDrop.includes(db.name)) await admin.query(`DROP DATABASE ${pg.escapeIdentifier(db.name)} WITH (FORCE)`);
  await decryptInto(db, ['pg_restore', '-U', user, '-d', 'postgres', '--create', '--exit-on-error']);
  if (db.extensionTables) {
    await decryptInto(db.extensionTables, ['psql', '-X', '-q', '-U', user, '-d', db.name, '-v', 'ON_ERROR_STOP=1']);
  }
  // pg_restore leaves the planner no statistics. Until ANALYZE, the geocoder's
  // queries took 25 s instead of 0.2 s in the drill (docs/security/README.md).
  const analyze = new pg.Client({ connectionString: urlFor(url, db.name) });
  await analyze.connect();
  await analyze.query('ANALYZE');
  await analyze.end();
  console.log(`${db.name}: restored in ${((Date.now() - t0) / 1000).toFixed(1)} s.`);
}
await admin.end();

// 5. Proof: the same rows in every table, the same migrations.
let faults = 0;
for (const db of manifest.databases) {
  const client = new pg.Client({ connectionString: urlFor(url, db.name) });
  await client.connect();
  const tables = await tableFacts(client);
  const migrations = await migrationsOf(client);
  await client.end();
  const names = new Set([...Object.keys(db.tables), ...Object.keys(tables)]);
  for (const name of names) {
    const before = db.tables[name];
    const after = tables[name];
    if (before?.rows !== after?.rows || before?.hash !== after?.hash) {
      faults++;
      const say = (f: typeof before) => (f ? `${f.rows} rows (checksum ${f.hash})` : 'absent');
      console.error(`${db.name} ${name}: ${say(before)} backed up, ${say(after)} restored.`);
    }
  }
  if (JSON.stringify(migrations) !== JSON.stringify(db.migrations)) {
    faults++;
    console.error(`${db.name}: applied migrations differ from the backup's.`);
  }
  const rows = Object.values(tables).reduce((a, b) => a + b.rows, 0);
  console.log(`${db.name}: ${names.size} tables, ${rows} rows, ${migrations.length} migrations${faults ? '' : ', all as backed up'}.`);
}
console.log(`${faults === 0 ? 'Restore complete' : `Restore has ${faults} difference(s)`} in ${((Date.now() - started) / 1000).toFixed(1)} s.`);
process.exit(faults === 0 ? 0 : 1);
