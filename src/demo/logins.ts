import { randomBytes } from 'node:crypto';
import type pg from 'pg';

/**
 * A login that is a member of one service group and nothing more, as
 * npm run db:service-login makes, with a new random password each time.
 * For the showcase and the demo on this machine; a hosted demo's logins are
 * made once and their passwords kept by the host. Returns the password.
 */
export async function makeServiceLogin(owner: pg.Pool, name: string, group: 'dlth_service' | 'dlth_admin_service'): Promise<string> {
  if (!/^[a-z][a-z0-9_]{2,40}$/.test(name)) throw new Error(`"${name}" is not a name a login may take.`);
  const password = randomBytes(18).toString('base64url');
  const exists = (await owner.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [name])).rowCount;
  await owner.query(`${exists ? 'ALTER' : 'CREATE'} ROLE ${name} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '${password}'`);
  await owner.query(`GRANT ${group} TO ${name}`);
  return password;
}

/** The same address with another login and password. */
export function asLogin(url: string, name: string, password: string): string {
  const u = new URL(url);
  u.username = name;
  u.password = password;
  return u.toString();
}
