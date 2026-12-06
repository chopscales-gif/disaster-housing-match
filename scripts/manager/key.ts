import { parseArgs } from 'node:util';
import pg from 'pg';
import { findDisasterId } from '../../src/db/restricted.js';
import { issueManagerKey, listManagerKeys, revokeManagerKey } from '../../src/manager/keys.js';

/**
 * Keys for the manager API, on the owner's login (DATABASE_URL).
 *
 *   npm run manager:key -- issue  --disaster DR-0000 --source "<software or manager name>" --holder "<who the key is for>" --by "Your Name"
 *   npm run manager:key -- revoke --key-id <n> --by "Your Name"
 *   npm run manager:key -- list   --disaster DR-0000
 *
 * The key is printed once, when it is issued. Pass it to its holder by a route
 * you trust; it cannot be shown again, only revoked and replaced.
 */
const [command, ...rest] = process.argv.slice(2);
const { values } = parseArgs({ args: rest, options: { disaster: { type: 'string' }, source: { type: 'string' }, holder: { type: 'string' }, by: { type: 'string' }, 'key-id': { type: 'string' } } });
const databaseUrl = process.env['DATABASE_URL'];
const usage = () => {
  console.error('Usage: npm run manager:key -- issue --disaster <n> --source <name> --holder <who> --by <you> | revoke --key-id <n> --by <you> | list --disaster <n>');
  process.exit(1);
};
if (!databaseUrl || !['issue', 'revoke', 'list'].includes(command ?? '')) usage();
const pool = new pg.Pool({ connectionString: databaseUrl });
try {
  if (command === 'revoke') {
    if (!values['key-id'] || !/^\d{1,15}$/.test(values['key-id']) || !values.by) usage();
    console.log((await revokeManagerKey(pool, { keyId: Number(values['key-id']), by: values.by! })) ? 'Revoked.' : 'No standing key with that number. Nothing changed.');
  } else {
    if (!values.disaster) usage();
    const disasterId = await findDisasterId(pool, values.disaster!);
    if (!disasterId) throw new Error(`No disaster with declaration number ${values.disaster}.`);
    if (command === 'list') {
      for (const k of await listManagerKeys(pool, disasterId)) console.log(`${k.id}\t${k.source}\t${k.holder}\tissued by ${k.created_by} ${k.created_at.toISOString()}${k.revoked_at ? `\trevoked ${k.revoked_at.toISOString()}` : ''}`);
    } else {
      if (!values.source || !values.holder || !values.by) usage();
      const issued = await issueManagerKey(pool, { disasterId, sourceName: values.source!, holder: values.holder!, by: values.by! });
      console.log(`Key ${issued.keyId} for ${values.holder}, data source ${issued.sourceId}. It is shown this once:\n${issued.key}`);
    }
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally {
  await pool.end();
}
