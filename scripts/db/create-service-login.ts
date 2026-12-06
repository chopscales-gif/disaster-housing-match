import { parseArgs } from 'node:util';
import pg from 'pg';

/**
 * Local development only: creates (or resets the password of) a login a
 * service can run under. It is a member of dlth_service and nothing more, or,
 * with --admin, of dlth_admin_service and nothing more (the administrator
 * screen's login, migration 029). One login is never both.
 *
 *   SERVICE_LOGIN_PASSWORD=<password> npm run db:service-login -- --name dlth_review
 *   SERVICE_LOGIN_PASSWORD=<password> npm run db:service-login -- --name dlth_access --admin
 *
 * Needs DATABASE_URL for a role that may create roles (the local owner). The
 * password is read from the environment so it is not left in shell history.
 * It is sent to the database inside the statement, so it can appear in the
 * database's statement log. Do not use this against a shared or production
 * database: there, logins come from the platform's own identity service.
 */
const { values } = parseArgs({ options: { name: { type: 'string' }, admin: { type: 'boolean', default: false } } });
const group = values.admin ? 'dlth_admin_service' : 'dlth_service';
const otherGroup = values.admin ? 'dlth_service' : 'dlth_admin_service';
const url = process.env['DATABASE_URL'];
const password = process.env['SERVICE_LOGIN_PASSWORD'];
if (!values.name || !/^[a-z][a-z0-9_]{2,40}$/.test(values.name) || !url || !password || password.length < 12) {
  console.error('Usage: SERVICE_LOGIN_PASSWORD=<12 or more characters> npm run db:service-login -- --name <lower_case_name>');
  console.error('DATABASE_URL must be set to the local owner.');
  process.exit(1);
}
if (['dlth', 'dlth_app', 'dlth_service', 'dlth_admin', 'dlth_admin_service', 'postgres'].includes(values.name)) {
  console.error(`"${values.name}" is not a name a service login may take.`);
  process.exit(1);
}

const client = new pg.Client({ connectionString: url });
await client.connect();
try {
  const name = client.escapeIdentifier(values.name);
  const exists = await client.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [values.name]);
  const rights = 'LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS';
  await client.query(`${exists.rows[0] ? 'ALTER' : 'CREATE'} ROLE ${name} ${rights} PASSWORD ${client.escapeLiteral(password)}`);
  const inOther = await client.query('SELECT 1 FROM pg_auth_members m JOIN pg_roles g ON g.oid = m.roleid JOIN pg_roles u ON u.oid = m.member WHERE g.rolname = $1 AND u.rolname = $2', [otherGroup, values.name]);
  if (inOther.rows[0]) throw new Error(`"${values.name}" is already a member of ${otherGroup}. A login serves one kind of screen; make another.`);
  await client.query(`GRANT ${group} TO ${name}`);
  console.log(`${exists.rows[0] ? 'Reset' : 'Created'} login "${values.name}", a member of ${group}.`);
} finally {
  await client.end();
}
