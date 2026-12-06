import { createHash, randomBytes } from 'node:crypto';
import type pg from 'pg';
import { formatAddress, type Address } from '../intake/canonical.js';
import { answerVacancyRequest, listOpenRequests } from '../intake/vacancy.js';
import { audit, withDisaster, type DisasterSession } from '../registry/repository.js';
import { composeVacancyRequest } from './compose.js';
import type { MessageSender } from './sender.js';

/**
 * Sends the open vacancy requests of one disaster, and takes the answers
 * landlords give on the links in them.
 *
 * Each attempt is written down, with the token's hash, in its own
 * transaction before the message is handed to the sender, and its result in
 * another after. A request is sent at most once: one already sent, or with an
 * attempt whose result is unknown, is not sent again. A failed attempt is
 * tried again on a later run, up to `maxAttempts`.
 */

export interface DeliveryPolicy {
  version: string;
  /** How long a link answers its request, from when it is sent. */
  linkValidHours: number;
  /** Failed attempts allowed for one request before it is left for a person. */
  maxAttempts: number;
}

export const DEFAULT_DELIVERY_POLICY: DeliveryPolicy = {
  version: 'delivery-2026-11-24',
  // As long as a confirmation stays fresh enough to match on (MatchingPolicy.vacancyMaxAgeHours).
  linkValidHours: 72,
  maxAttempts: 3,
};

export interface DeliveryRun {
  /** Requests handed to the sender and accepted by it. */
  sent: number;
  /** Requests the sender refused this time. */
  failed: number;
  /** Requests skipped: already sent, an attempt's result unknown, attempts used up, or no usable contact. */
  skipped: { alreadySent: number; resultUnknown: number; attemptsUsedUp: number; noContact: number };
}

export function hashLinkToken(token: string): Buffer {
  return createHash('sha256').update(token).digest();
}

const SENDER_ACTOR = 'system: vacancy sender';

interface Prepared { deliveryId: number; token: string; channel: 'text' | 'email'; to: string; address: string; linkExpiresAt: Date }

/**
 * Writes down one attempt, or says why the request is not sent. Locks the
 * request's deliveries so two runs together cannot both send it.
 */
async function prepare(
  s: DisasterSession, requestId: number, sender: MessageSender, policy: DeliveryPolicy, now: Date,
): Promise<Prepared | keyof DeliveryRun['skipped']> {
  await s.client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`dlth:vacancy-delivery:${requestId}`]);
  const past = await s.client.query<{ outcome: string | null }>('SELECT outcome FROM vacancy_deliveries WHERE request_id = $1', [requestId]);
  if (past.rows.some((r) => r.outcome === 'sent')) return 'alreadySent';
  if (past.rows.some((r) => r.outcome === null)) return 'resultUnknown';
  if (past.rows.length >= policy.maxAttempts) return 'attemptsUsedUp';
  const facts = await s.client.query<{ channel: 'text' | 'email'; email: string | null; phone: string | null; address: Address | null; address_line: string | null }>(
    `SELECT r.channel, l.email, l.phone,
            CASE WHEN u.address_line1 IS NULL THEN NULL
                 ELSE jsonb_build_object('line1', u.address_line1, 'unit', u.address_unit, 'city', u.city, 'state', u.state, 'postalCode', u.postal_code) END AS address,
            u.address_text AS address_line
       FROM vacancy_requests r
       JOIN landlords l ON l.id = r.landlord_id
       JOIN units u ON u.id = r.unit_id
      WHERE r.id = $1`,
    [requestId],
  );
  const f = facts.rows[0];
  if (!f) throw new Error(`vacancy request ${requestId} not found`);
  const to = f.channel === 'email' ? f.email : f.phone;
  if (!to) return 'noContact';
  const address = f.address ? formatAddress(f.address) : (f.address_line ?? 'your unit');
  const token = randomBytes(32).toString('base64url');
  const linkExpiresAt = new Date(now.getTime() + policy.linkValidHours * 3_600_000);
  const inserted = await s.client.query<{ id: string }>(
    `INSERT INTO vacancy_deliveries (disaster_id, request_id, channel, destination, sender, token_sha256, link_expires_at, attempted_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
    [s.disasterId, requestId, f.channel, to, sender.name, hashLinkToken(token), linkExpiresAt, now],
  );
  const deliveryId = Number(inserted.rows[0]!.id);
  // The destination stays out of the audit log, as every landlord contact detail does.
  await audit(s, 'vacancy.delivery_attempted', 'vacancy_request', String(requestId), { deliveryId, channel: f.channel, sender: sender.name, policyVersion: policy.version });
  return { deliveryId, token, channel: f.channel, to, address, linkExpiresAt };
}

/**
 * Sends every open request (listOpenRequests, in its order) that has not been
 * sent, up to `limit`. `answerUrl` is the owner screen's address; the link is
 * `<answerUrl>answer/<token>`.
 */
export async function sendOpenRequests(
  pool: pg.Pool,
  disasterId: string,
  sender: MessageSender,
  options: { answerUrl: string; now: Date; limit?: number; policy?: DeliveryPolicy },
): Promise<DeliveryRun> {
  const policy = options.policy ?? DEFAULT_DELIVERY_POLICY;
  if (!(policy.linkValidHours > 0) || !Number.isInteger(policy.maxAttempts) || policy.maxAttempts < 1) throw new Error('delivery policy values must be positive');
  const base = new URL(options.answerUrl);
  if (base.pathname !== '/' || base.search || base.hash) throw new Error('answerUrl must be the owner screen\'s origin, with no path');
  const run: DeliveryRun = { sent: 0, failed: 0, skipped: { alreadySent: 0, resultUnknown: 0, attemptsUsedUp: 0, noContact: 0 } };
  const asSender = <T>(work: (s: DisasterSession) => Promise<T>) => withDisaster(pool, disasterId, SENDER_ACTOR, work);
  const { requests, declarationNumber } = await asSender(async (s) => ({
    requests: await listOpenRequests(s, options.now, options.limit ?? 200),
    declarationNumber: (await s.client.query<{ declaration_number: string }>('SELECT declaration_number FROM disasters WHERE id = $1', [s.disasterId])).rows[0]!.declaration_number,
  }));
  for (const request of requests) {
    const prepared = await asSender((s) => prepare(s, request.id, sender, policy, options.now));
    if (typeof prepared === 'string') {
      run.skipped[prepared] += 1;
      continue;
    }
    const message = composeVacancyRequest({
      channel: prepared.channel, to: prepared.to, address: prepared.address, link: new URL(`/answer/${prepared.token}`, base).href,
      linkExpiresAt: prepared.linkExpiresAt, declarationNumber,
    });
    let result: Awaited<ReturnType<MessageSender['send']>>;
    try {
      result = await sender.send(message);
    } catch (error) {
      result = { ok: false, reason: `the sender failed: ${error instanceof Error ? error.message : String(error)}` };
    }
    await asSender(async (s) => {
      await s.client.query(
        'UPDATE vacancy_deliveries SET outcome = $2, finished_at = $3, provider_ref = $4, failure = $5 WHERE id = $1',
        [prepared.deliveryId, result.ok ? 'sent' : 'failed', new Date(Math.max(Date.now(), options.now.getTime())), result.ok ? result.providerRef.slice(0, 200) : null, result.ok ? null : result.reason.slice(0, 500)],
      );
      await audit(s, result.ok ? 'vacancy.delivery_sent' : 'vacancy.delivery_failed', 'vacancy_request', String(request.id), { deliveryId: prepared.deliveryId });
    });
    if (result.ok) run.sent += 1;
    else run.failed += 1;
  }
  return run;
}

/** What the answer page shows. Null when the token answers nothing. */
export interface AnswerLink {
  deliveryId: number;
  requestId: number;
  address: string;
  /** Set when the request already has an answer, through any route. */
  answered: boolean;
  /** The link has lapsed. */
  expired: boolean;
}

export async function findAnswerLink(s: DisasterSession, token: string, now: Date): Promise<AnswerLink | null> {
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return null;
  const found = await s.client.query<{ id: string; request_id: string; link_expires_at: Date; outcome: string | null; answered: boolean; address: Address | null; address_line: string | null }>(
    `SELECT d.id, d.request_id, d.link_expires_at, d.outcome,
            EXISTS (SELECT 1 FROM vacancy_confirmations c WHERE c.request_id = d.request_id) AS answered,
            CASE WHEN u.address_line1 IS NULL THEN NULL
                 ELSE jsonb_build_object('line1', u.address_line1, 'unit', u.address_unit, 'city', u.city, 'state', u.state, 'postalCode', u.postal_code) END AS address,
            u.address_text AS address_line
       FROM vacancy_deliveries d
       JOIN vacancy_requests r ON r.id = d.request_id
       JOIN units u ON u.id = r.unit_id
      WHERE d.token_sha256 = $1`,
    [hashLinkToken(token)],
  );
  const row = found.rows[0];
  // A link from an attempt the sender refused never reached anyone.
  if (!row || row.outcome === 'failed') return null;
  return {
    deliveryId: Number(row.id), requestId: Number(row.request_id),
    address: row.address ? formatAddress(row.address) : (row.address_line ?? 'your unit'),
    answered: row.answered, expired: row.link_expires_at.getTime() <= now.getTime(),
  };
}

/** Why an answer on a link was not taken. The message is safe to show. */
export class AnswerRefused extends Error {}

/** Takes the landlord's yes or no, once, through the request's own rules (answerVacancyRequest). */
export async function answerByLink(s: DisasterSession, token: string, stillVacant: boolean, now: Date): Promise<void> {
  // One answer at a time per link, so two clicks together cannot both pass the check below.
  await s.client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`dlth:vacancy-answer:${hashLinkToken(token).toString('hex')}`]);
  const link = await findAnswerLink(s, token, now);
  if (!link) throw new AnswerRefused('This link does not answer anything. It may have been typed wrongly.');
  if (link.expired) throw new AnswerRefused('This link has lapsed. FEMA will ask again if it still needs to know.');
  if (link.answered) throw new AnswerRefused('This question has already been answered. Thank you.');
  try {
    await answerVacancyRequest(s, { requestId: link.requestId, stillVacant, answeredAt: now, deliveryId: link.deliveryId });
  } catch (error) {
    // A request sent to a contact whose record was later taken off the unit (migration 024).
    if (error instanceof Error && /separated/.test(error.message)) throw new AnswerRefused('This question no longer applies to you. Thank you.');
    throw error;
  }
}
