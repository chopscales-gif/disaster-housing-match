import { parseArgs } from 'node:util';
import pg from 'pg';
import { grantAccess, listAccess, revokeAccess } from '../../src/auth/admin.js';
import { ALL_ROLES, type AnyRole } from '../../src/auth/sessions.js';

/**
 * Gives, takes away and lists staff access to one disaster.
 *
 *   npm run auth:grant  -- --disaster DR-0000 --role reviewer --issuer <provider address> --subject <their identifier there> --name "Their Name" --by "Your Name"
 *   npm run auth:revoke -- --disaster DR-0000 --account <account id> --by "Your Name"
 *   npm run auth:list   -- --disaster DR-0000
 *
 * A role is one of three. A reviewer decides what enters the inventory. A
 * caseworker runs the match and holds units for households. An administrator
 * gives and takes away those two roles on the administrator screen
 * (npm run admin:serve), and is given only here. Give a person more than one
 * by granting each. Taking access away here ends every role the account has
 * in the disaster.
 *
 * Needs DATABASE_URL for the owner. A screen's own login cannot do any of
 * this: it can read accounts and grants and cannot change them.
 *
 * A person is named by the issuer and subject their identity provider gives
 * them, never by email. Someone who signs in without access is shown both
 * values to pass on, and auth:list shows the latest sign-ins turned away. The
 * name you give is the name their decisions are recorded under: you are
 * vouching that this subject is that person.
 */
const [command, ...rest] = process.argv.slice(2);
const { values } = parseArgs({
  args: rest,
  options: {
    disaster: { type: 'string' }, issuer: { type: 'string' }, subject: { type: 'string' },
    name: { type: 'string' }, account: { type: 'string' }, by: { type: 'string' }, role: { type: 'string' },
  },
});
const url = process.env['DATABASE_URL'];
const usage = () => {
  console.error(`Usage: npm run auth:grant -- --disaster <declaration number> --role <${ALL_ROLES.join(', ')}> --issuer <address> --subject <identifier> --name <their name> --by <your name>`);
  console.error('       npm run auth:revoke -- --disaster <declaration number> --account <account id> --by <your name>');
  console.error('       npm run auth:list -- --disaster <declaration number>');
  console.error('DATABASE_URL must be set to the owner.');
  process.exit(1);
};
if (!url || !values.disaster || !['grant', 'revoke', 'list'].includes(command ?? '')) usage();

/** What is printed may have come from anyone who reached the sign-in page. Nothing in it may move the cursor or start a line of its own. */
// oxlint-disable-next-line no-control-regex -- removing control characters is the point
const plain = (value: string | null) => (value ?? 'not given').replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, ' ').slice(0, 400);

const owner = new pg.Pool({ connectionString: url });
try {
  const found = await owner.query<{ id: string }>('SELECT id FROM disasters WHERE declaration_number = $1', [values.disaster]);
  const disasterId = found.rows[0]?.id;
  if (!disasterId) throw new Error(`No disaster with declaration number ${values.disaster}.`);

  if (command === 'grant') {
    if (!values.issuer || !values.subject || !values.name || !values.by || !(ALL_ROLES as readonly string[]).includes(values.role ?? '')) usage();
    const role = values.role as AnyRole;
    const result = await grantAccess(owner, { disasterId, issuer: values.issuer!, subject: values.subject!, displayName: values.name!, role, by: values.by! });
    console.log(result.granted
      ? `${result.displayName} is now a ${role} in ${values.disaster}. Account ${result.accountId}.`
      : `${result.displayName} was already a ${role} in ${values.disaster}. Nothing changed. Account ${result.accountId}.`);
    if (!result.accountCreated && result.displayName !== values.name!.trim()) {
      console.log(`This person already has an account under the name "${result.displayName}". That name was kept, because earlier decisions are recorded under it.`);
    }
  } else if (command === 'revoke') {
    if (!values.account || !values.by) usage();
    const ended = await revokeAccess(owner, { disasterId, accountId: values.account!, by: values.by! });
    console.log(ended ? `Access to ${values.disaster} taken away, every role. Any session that account had open there has ended.` : 'That account had no access to take away. Nothing changed.');
  } else {
    const { access, refused } = await listAccess(owner, disasterId);
    console.log(`Access to ${values.disaster}:`);
    if (access.length === 0) console.log('  No one.');
    for (const a of access) {
      console.log(`  ${a.revokedAt ? 'ENDED ' : ''}${plain(a.displayName)} (${a.role}), account ${a.accountId}`);
      console.log(`    issuer ${plain(a.issuer)}, subject ${plain(a.subject)}`);
      console.log(`    given by ${plain(a.grantedBy)} (database login ${plain(a.grantedLogin)}) at ${a.grantedAt.toISOString()}${a.revokedAt ? `; taken away by ${plain(a.revokedBy)} (database login ${plain(a.revokedLogin)}) at ${a.revokedAt.toISOString()}` : ''}`);
    }
    console.log('Latest sign-ins turned away:');
    if (refused.length === 0) console.log('  None.');
    for (const r of refused) {
      console.log(`  ${r.at.toISOString()}: ${plain(r.reason)}`);
      // What the person's provider said about them. Check it with the person before granting anything on the strength of it.
      if (r.subject) console.log(`    issuer ${plain(r.issuer)}, subject ${plain(r.subject)}, name ${plain(r.name)}, email ${plain(r.email)}`);
    }
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally {
  await owner.end();
}
