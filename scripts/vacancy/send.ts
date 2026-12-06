import { parseArgs } from 'node:util';
import pg from 'pg';
import { assertRestrictedConnection, findDisasterId } from '../../src/db/restricted.js';
import { DEFAULT_VACANCY_REQUEST_POLICY, requestDueConfirmations } from '../../src/intake/vacancy.js';
import { DEFAULT_DELIVERY_POLICY, sendOpenRequests } from '../../src/messaging/deliver.js';
import { outboxSender } from '../../src/messaging/sender.js';
import { withDisaster } from '../../src/registry/repository.js';

/**
 * Asks landlords whether their units are still available: makes the requests
 * that are due (src/intake/vacancy.ts), then sends every open request not
 * already sent, each with a link to answer on the owner screen.
 *
 *   npm run vacancy:send -- --disaster DR-0000 --answer-url <owner screen address> --outbox <directory> [--limit 200] [--every-minutes 15]
 *
 * The only sender is the stand-in outbox: each message is written to
 * <directory>/outbox.jsonl and nothing leaves this machine. Use it only with
 * made-up landlords. With --every-minutes it runs again on that interval
 * until stopped; one run at a time.
 *
 * Needs SERVICE_DATABASE_URL (npm run db:service-login).
 */
const { values } = parseArgs({
  options: {
    disaster: { type: 'string' },
    'answer-url': { type: 'string' },
    outbox: { type: 'string' },
    limit: { type: 'string', default: '200' },
    'every-minutes': { type: 'string' },
  },
});
const databaseUrl = process.env['SERVICE_DATABASE_URL'];
const limit = Number(values.limit);
const every = values['every-minutes'] === undefined ? null : Number(values['every-minutes']);
if (!values.disaster || !values['answer-url'] || !values.outbox || !databaseUrl || !Number.isInteger(limit) || limit < 1 || (every !== null && !(every >= 1))) {
  console.error('Usage: npm run vacancy:send -- --disaster <declaration number> --answer-url <owner screen address> --outbox <directory> [--limit <n>] [--every-minutes <n>]');
  console.error('SERVICE_DATABASE_URL must be set to a login that is a member of dlth_service (npm run db:service-login).');
  process.exit(1);
}

const pool = new pg.Pool({ connectionString: databaseUrl });
pool.on('error', (error) => console.error(`Database connection lost: ${error.message}`));
try {
  await assertRestrictedConnection(pool);
  const disasterId = await findDisasterId(pool, values.disaster);
  if (!disasterId) throw new Error(`No disaster with declaration number ${values.disaster}.`);
  const sender = outboxSender(values.outbox);
  const once = async () => {
    const now = new Date();
    const made = await withDisaster(pool, disasterId, 'system: vacancy requests', (s) => requestDueConfirmations(s, DEFAULT_VACANCY_REQUEST_POLICY, now));
    const run = await sendOpenRequests(pool, disasterId, sender, { answerUrl: values['answer-url']!, now, limit, policy: DEFAULT_DELIVERY_POLICY });
    const k = run.skipped;
    console.log(`${now.toISOString()} ${made.length} request(s) made; ${run.sent} sent, ${run.failed} failed; skipped ${k.alreadySent} already sent, ${k.resultUnknown} with a result unknown, ${k.attemptsUsedUp} out of attempts, ${k.noContact} with no contact.`);
  };
  await once();
  if (every !== null) {
    let running: Promise<void> | null = null;
    const timer = setInterval(() => {
      if (running) return;
      running = once().catch((error: unknown) => console.error(error instanceof Error ? error.message : error)).finally(() => { running = null; });
    }, every * 60_000);
    for (const signal of ['SIGINT', 'SIGTERM'] as const) {
      process.once(signal, () => {
        clearInterval(timer);
        void Promise.resolve(running).then(() => pool.end());
      });
    }
  } else {
    await pool.end();
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
  await pool.end();
}
