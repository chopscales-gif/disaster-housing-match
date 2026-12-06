import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import pg from 'pg';
import { startAdminScreen } from '../../src/admin/screen/server.js';
import { connectIdentityProvider, isLoopback } from '../../src/auth/identity-provider.js';
import { DEFAULT_SESSION_POLICY } from '../../src/auth/policy.js';
import { assertRestrictedConnection, findDisasterId } from '../../src/db/restricted.js';

/**
 * Opens the administrator screen for one disaster, where an administrator
 * gives and takes away the reviewer and caseworker roles.
 *
 *   npm run admin:serve -- --disaster DR-0000 --issuer <identity provider address> --client-id <id>
 *
 * Only a person with the administrator role on the disaster gets in. That
 * role is given only on the owner's login: npm run auth:grant -- --role administrator ...
 * Options as for npm run review:serve: --client-key, --acr (required with a
 * public address), --prompt, --auth-time-from-userinfo, --public-url, --port
 * (default 54470).
 *
 * Needs ADMIN_DATABASE_URL: a login that is a member of dlth_admin_service and
 * nothing more (npm run db:service-login -- --name <name> --admin). The screen
 * will not start on a login that can also act as the application.
 */
const { values } = parseArgs({
  options: {
    disaster: { type: 'string' },
    issuer: { type: 'string' },
    'client-id': { type: 'string' },
    'client-key': { type: 'string' },
    acr: { type: 'string', multiple: true },
    prompt: { type: 'string' },
    'auth-time-from-userinfo': { type: 'boolean', default: false },
    'public-url': { type: 'string' },
    port: { type: 'string', default: '54470' },
  },
});
const databaseUrl = process.env['ADMIN_DATABASE_URL'];
const port = Number(values.port);
if (!values.disaster || !values.issuer || !values['client-id'] || !databaseUrl || !Number.isInteger(port) || port < 1 || port > 65535) {
  console.error('Usage: npm run admin:serve -- --disaster <declaration number> --issuer <identity provider address> --client-id <id>');
  console.error('         [--client-key <PEM file>] [--acr <value>]... [--prompt <value>] [--auth-time-from-userinfo] [--public-url <https address>] [--port <port>]');
  console.error('ADMIN_DATABASE_URL must be set to a login that is a member of dlth_admin_service (npm run db:service-login -- --admin).');
  process.exit(1);
}
const publicAddress = values['public-url'] ? new URL(values['public-url']) : null;
if (publicAddress && !isLoopback(publicAddress)) {
  const issuer = new URL(values.issuer);
  const missing = [
    ...(issuer.protocol !== 'https:' || isLoopback(issuer) ? ['an identity provider that is not on this machine (--issuer)'] : []),
    ...(values['client-key'] ? [] : ['the screen\'s key (--client-key)']),
    ...(values.acr?.length ? [] : ['the strength of sign-in required (--acr)']),
  ];
  if (missing.length) {
    console.error(`A screen with a public address needs ${missing.join(', and ')}.`);
    process.exit(1);
  }
}

const pool = new pg.Pool({ connectionString: databaseUrl });
pool.on('error', (error) => console.error(`Database connection lost: ${error.message}`));
try {
  await assertRestrictedConnection(pool, 'dlth_admin');
  const disasterId = await findDisasterId(pool, values.disaster);
  if (!disasterId) throw new Error(`No disaster with declaration number ${values.disaster}.`);
  const identityProvider = await connectIdentityProvider({
    issuer: values.issuer, clientId: values['client-id'], maxSignInAgeSeconds: DEFAULT_SESSION_POLICY.maxHoursSinceSignIn * 3600,
    authTimeFromUserInfo: values['auth-time-from-userinfo'],
    ...(values['client-key'] ? { privateKeyPem: readFileSync(values['client-key'], 'utf8') } : {}),
    ...(values.acr?.length ? { requestAcr: values.acr, acceptAcr: values.acr } : {}),
    ...(values.prompt ? { prompt: values.prompt } : {}),
  });
  const screen = await startAdminScreen({ pool, disasterId, identityProvider, port, ...(values['public-url'] ? { publicUrl: values['public-url'] } : {}) });
  console.log(`Administrator screen for ${values.disaster}: ${screen.url}`);
  console.log(`Sign-in is through ${identityProvider.issuer}. The provider must be told it may send people back to ${screen.url}sign-in/callback${identityProvider.signOutOrigin ? ` and ${screen.url}signed-out` : ''}.`);
  if (!values.acr?.length) console.log('No --acr: the screen accepts whatever strength of sign-in the provider allows.');
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.once(signal, () => {
      void screen.close().then(() => pool.end());
    });
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
  await pool.end();
}
