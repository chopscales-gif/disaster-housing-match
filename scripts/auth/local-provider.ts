import { parseArgs } from 'node:util';
import { startLocalIdentityProvider } from '../../src/auth/local-identity-provider.js';

/**
 * Local development only: starts the stand-in identity provider, so the
 * review screen's sign-in can be used on this machine without a real one.
 *
 *   npm run auth:local-provider -- --screen http://127.0.0.1:54480
 *
 * It asks for no password. Whoever opens it chooses one of three made-up
 * people. It listens on this machine only and the review screen accepts a
 * provider without https only when it is on this machine.
 */
const { values } = parseArgs({
  options: { port: { type: 'string', default: '54481' }, screen: { type: 'string', default: 'http://127.0.0.1:54480' }, client: { type: 'string', default: 'dlth-review-local' } },
});
const port = Number(values.port);
const screen = new URL(values.screen).origin;
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  console.error('Usage: npm run auth:local-provider -- [--port <port>] [--screen <review screen address>] [--client <client id>]');
  process.exit(1);
}
const provider = await startLocalIdentityProvider({
  port,
  clientId: values.client,
  people: [
    { subject: 'local-0001', name: 'Synthetic Reviewer One', email: 'reviewer.one@example.invalid' },
    { subject: 'local-0002', name: 'Synthetic Reviewer Two', email: 'reviewer.two@example.invalid' },
    { subject: 'local-0003', name: 'Synthetic Person Without Access', email: 'no.access@example.invalid' },
  ],
});
provider.allow(`${screen}/sign-in/callback`, `${screen}/signed-out`);
console.log(`Stand-in identity provider: ${provider.issuer} (client id ${values.client}). Not a real one. Ctrl-C to stop.`);
console.log(`It sends people back to ${screen} only.`);
console.log(`Give a made-up person access with: npm run auth:grant -- --disaster <number> --role <reviewer or caseworker> --issuer ${provider.issuer} --subject local-0001 --name "Synthetic Reviewer One" --by "Your Name"`);
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => void provider.close());
