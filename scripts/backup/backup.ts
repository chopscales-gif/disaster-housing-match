import { spawn, spawnSync } from 'node:child_process';
import { createWriteStream, mkdirSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import pg from 'pg';
import { exited, extensionTablesNotDumped, hashFile, tableFacts, type DatabaseEntry, type FileEntry, type Manifest, migrationsOf, readOptions, sha256Tap, urlFor } from './common.js';

/**
 * Backs up the databases, encrypted, with what is needed to prove a restore
 * complete.
 *
 *   npm run db:backup -- --out <new directory> --recipient-file <public key> \
 *     [--container femahousingsolution-db-1] [--databases dlth,dlth_geocoder]
 *
 * DATABASE_URL names the server (an owner login). For each database a
 * read-only snapshot is opened; pg_dump (inside the container, so its version
 * is the server's) dumps that snapshot, and every table's rows are counted in
 * the same snapshot. The roles and their password hashes are dumped too.
 *
 * Every dump is encrypted to one OpenPGP public key as it is written. Nothing
 * unencrypted touches the disk. Only the holder of the matching private key
 * can restore. manifest.json, beside the files, holds counts and checksums
 * only, so restore.ts can check the files before decrypting them and the
 * restored databases after.
 */
const options = readOptions(process.argv.slice(2), ['out', 'recipient-file', 'container', 'databases']);
const url = process.env['DATABASE_URL'];
const out = options.get('out');
const recipientFile = options.get('recipient-file');
const container = options.get('container') ?? 'femahousingsolution-db-1';
const databases = (options.get('databases') ?? 'dlth').split(',').filter(Boolean);
if (!url || !out || !recipientFile) {
  console.error('Usage: DATABASE_URL=... npm run db:backup -- --out <new directory> --recipient-file <public key> [--container <name>] [--databases dlth,dlth_geocoder]');
  process.exit(2);
}

let existing: string[] = [];
try {
  existing = readdirSync(out);
} catch {
  // Does not exist: made below.
}
if (existing.length > 0) {
  console.error(`${out} is not empty. A backup goes into a new directory.`);
  process.exit(2);
}
mkdirSync(out, { recursive: true, mode: 0o700 });

const shown = spawnSync('gpg', ['--batch', '--with-colons', '--show-keys', recipientFile], { encoding: 'utf8' });
const fingerprint = shown.stdout.split('\n').find((l) => l.startsWith('fpr:'))?.split(':')[9];
if (shown.status !== 0 || !fingerprint) {
  console.error(`${recipientFile} is not an OpenPGP public key gpg can read: ${shown.stderr.trim()}`);
  process.exit(2);
}
const user = decodeURIComponent(new URL(url).username);

/** Runs `command` in the container, with `input` on its standard input, and writes its output, encrypted, to `file`. */
async function dumpEncrypted(command: string[], file: string, input?: string): Promise<FileEntry> {
  const target = path.join(out!, file);
  const dump = spawn('docker', ['exec', '-i', container, ...command], { stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'] });
  if (input !== undefined) dump.stdin!.end(input);
  const gpg = spawn('gpg', ['--batch', '--yes', '--no-tty', '--trust-model', 'always', '--compress-algo', 'none', '--recipient-file', recipientFile!, '--encrypt', '--output', '-'], { stdio: ['pipe', 'pipe', 'pipe'] });
  const plain = sha256Tap();
  const finished = Promise.all([
    exited(dump, command[0]!),
    exited(gpg, 'gpg'),
    pipeline(dump.stdout!, plain.stream, gpg.stdin),
    pipeline(gpg.stdout, createWriteStream(target, { mode: 0o600 })),
  ]);
  await finished;
  return { file, storedSha256: await hashFile(target), storedBytes: statSync(target).size, plainSha256: plain.digest() };
}

const started = Date.now();
const admin = new pg.Client({ connectionString: url });
await admin.connect();
const serverVersion = ((await admin.query('SHOW server_version')).rows[0] as { server_version: string }).server_version;
await admin.end();

const entries: DatabaseEntry[] = [];
for (const name of databases) {
  const t0 = Date.now();
  const client = new pg.Client({ connectionString: urlFor(url, name) });
  await client.connect();
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const snapshot = ((await client.query('SELECT pg_export_snapshot() AS s')).rows[0] as { s: string }).s;
    const dumping = dumpEncrypted(['pg_dump', '-U', user, '-d', name, '--format', 'custom', '--snapshot', snapshot], `${name}.dump.gpg`);
    const tables = await tableFacts(client);
    const migrations = await migrationsOf(client);
    const file = await dumping;
    const entry: DatabaseEntry = { name, ...file, tables, migrations };
    const owned = (await extensionTablesNotDumped(client)).filter((t) => (tables[t]?.rows ?? 0) > 0);
    if (owned.length > 0) {
      // psql writes a script that, run after pg_restore, puts these tables back as they are now.
      const script = [
        'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;',
        `SET TRANSACTION SNAPSHOT '${snapshot}';`,
        "\\echo 'BEGIN;'",
        ...owned.flatMap((t) => [`\\echo 'DELETE FROM ${t};'`, `\\echo 'COPY ${t} FROM stdin;'`, `COPY ${t} TO STDOUT;`, "\\echo '\\\\.'"]),
        "\\echo 'COMMIT;'",
        'COMMIT;',
      ].join('\n');
      const copied = await dumpEncrypted(['psql', '-X', '-q', '-U', user, '-d', name, '-v', 'ON_ERROR_STOP=1'], `${name}.extension-tables.sql.gpg`, script + '\n');
      entry.extensionTables = { ...copied, tables: owned };
    }
    await client.query('COMMIT');
    entries.push(entry);
    const rows = Object.values(tables).reduce((a, b) => a + b.rows, 0);
    console.log(`${name}: ${Object.keys(tables).length} tables, ${rows} rows, ${(file.storedBytes / 1e6).toFixed(1)} MB encrypted, ${((Date.now() - t0) / 1000).toFixed(1)} s`);
  } finally {
    await client.end();
  }
}
const globals = await dumpEncrypted(['pg_dumpall', '-U', user, '--globals-only'], 'globals.sql.gpg');

const manifest: Manifest = { format: 'dlth-backup-1', createdAt: new Date(started).toISOString(), serverVersion, encryptedTo: fingerprint, globals, databases: entries };
writeFileSync(path.join(out, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', { mode: 0o600 });
console.log(`Backup in ${out}, encrypted to ${fingerprint}, ${((Date.now() - started) / 1000).toFixed(1)} s.`);
