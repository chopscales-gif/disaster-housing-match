import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { Transform } from 'node:stream';
import type pg from 'pg';

/** What a backup directory holds, written beside the encrypted files. Holds no data, only counts and checksums. */
export interface Manifest {
  format: 'dlth-backup-1';
  createdAt: string;
  serverVersion: string;
  /** Fingerprint of the OpenPGP key the files are encrypted to. Only its private key can read them. */
  encryptedTo: string;
  globals: FileEntry;
  databases: DatabaseEntry[];
}

export interface FileEntry {
  file: string;
  /** SHA-256 of the file as stored (encrypted). Checked before anything is decrypted. */
  storedSha256: string;
  storedBytes: number;
  /** SHA-256 of the dump before encryption. Checked as it is decrypted. */
  plainSha256: string;
}

export interface DatabaseEntry extends FileEntry {
  name: string;
  /** Every table's rows and contents, read in the same snapshot the dump was taken from. */
  tables: Record<string, TableFacts>;
  /**
   * Rows of tables that belong to an extension, which pg_dump leaves out
   * (CREATE EXTENSION makes them again with the extension's own rows), copied
   * in the same snapshot. Absent when the database has none with rows.
   */
  extensionTables?: FileEntry & { tables: string[] };
  /** schema_migrations as it stood, when the database has one. */
  migrations: { filename: string; sha256: string }[];
}

/** A pass-through stream that hashes what goes through it. */
export function sha256Tap(): { stream: Transform; digest: () => string } {
  const hash = createHash('sha256');
  let done: string | null = null;
  const stream = new Transform({
    transform(chunk: Buffer, _enc, callback) {
      hash.update(chunk);
      callback(null, chunk);
    },
  });
  return { stream, digest: () => (done ??= hash.digest('hex')) };
}

/** SHA-256 of a file on disk. */
export async function hashFile(file: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

/** Runs a program to the end. Rejects with its standard error if it exits non-zero. */
export function exited(child: ReturnType<typeof spawn>, what: string): Promise<void> {
  let stderr = '';
  child.stderr?.on('data', (d: Buffer) => { stderr += d.toString(); });
  return new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`${what} exited ${code}: ${stderr.trim().slice(0, 2000)}`))));
  });
}

/**
 * A table's row count and a checksum of its contents: the sum of a 64-bit
 * hash of each row's text. Order does not matter, so it can be compared
 * across servers; a changed, lost or added row changes it.
 */
export interface TableFacts { rows: number; hash: string }

/** Every ordinary and partitioned table outside the system schemas. */
export async function tableFacts(client: pg.PoolClient | pg.Client): Promise<Record<string, TableFacts>> {
  const tables = await client.query<{ name: string }>(
    `SELECT format('%I.%I', n.nspname, c.relname) AS name
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relkind IN ('r', 'p')
        AND n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg\\_toast%'
      ORDER BY 1`,
  );
  const facts: Record<string, TableFacts> = {};
  for (const t of tables.rows) {
    // ONLY: a partitioned table's rows are counted in its partitions, once.
    const r = await client.query<{ n: string; h: string }>(`SELECT count(*) AS n, coalesce(sum(hashtextextended(t::text, 0)), 0)::text AS h FROM ONLY ${t.name} t`);
    facts[t.name] = { rows: Number(r.rows[0]!.n), hash: r.rows[0]!.h };
  }
  return facts;
}

/** Tables that belong to an extension and that pg_dump does not dump in full. */
export async function extensionTablesNotDumped(client: pg.PoolClient | pg.Client): Promise<string[]> {
  const r = await client.query<{ name: string }>(
    `SELECT format('%I.%I', n.nspname, c.relname) AS name
       FROM pg_depend d
       JOIN pg_extension x ON d.refclassid = 'pg_extension'::regclass AND d.refobjid = x.oid
       JOIN pg_class c ON d.classid = 'pg_class'::regclass AND d.objid = c.oid
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE d.deptype = 'e' AND c.relkind = 'r'
        AND NOT EXISTS (SELECT 1 FROM unnest(x.extconfig, x.extcondition) AS cfg(oid, cond) WHERE cfg.oid = c.oid AND coalesce(cfg.cond, '') = '')
      ORDER BY 1`,
  );
  return r.rows.map((row) => row.name);
}

export async function migrationsOf(client: pg.PoolClient | pg.Client): Promise<{ filename: string; sha256: string }[]> {
  const exists = await client.query("SELECT to_regclass('public.schema_migrations') IS NOT NULL AS yes");
  if (!(exists.rows[0] as { yes: boolean }).yes) return [];
  const r = await client.query<{ filename: string; sha256: string }>('SELECT filename, sha256 FROM schema_migrations ORDER BY filename');
  return r.rows;
}

/** The same server, another database. */
export function urlFor(base: string, database: string): string {
  const u = new URL(base);
  u.pathname = `/${database}`;
  return u.toString();
}

/** Reads `--name value` options. Every name must be one of `known`. */
export function readOptions(argv: string[], known: readonly string[]): Map<string, string> {
  const options = new Map<string, string>();
  for (let i = 0; i < argv.length; i += 2) {
    const name = argv[i]!;
    const value = argv[i + 1];
    if (!name.startsWith('--') || !known.includes(name.slice(2)) || value === undefined) {
      throw new Error(`Unknown or incomplete option "${name}". Options: ${known.map((k) => `--${k}`).join(' ')}`);
    }
    options.set(name.slice(2), value);
  }
  return options;
}
