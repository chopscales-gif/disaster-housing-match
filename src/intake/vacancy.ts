import { recordVacancyConfirmation, type DisasterSession } from '../registry/repository.js';
import type { SourceClass } from '../registry/master.js';
import type { ContactChannel } from './canonical.js';
import { askedBecause, compareDue, independentSightings, type AskedBecause, type DueUnit, type SightingLink } from './sightings.js';

/**
 * Keeps vacancy confirmations fresh. Matching will not offer a unit whose
 * confirmation is stale, so intake asks the landlord again before that happens.
 *
 * This module decides who to ask, in what order, and records the request. It
 * does not send anything: src/messaging reads the queue (listOpenRequests)
 * and delivers the text or email, through a stand-in sender only so far.
 */
export interface VacancyRequestPolicy {
  version: string;
  /** Ask again once the last confirmation is older than this. Keep it below the matching policy's age limit. */
  askWhenOlderThanHours: number;
  /** How long the landlord has to answer before another request may go out. */
  requestExpiresAfterHours: number;
  /** How long a source showing a unit on offer counts as a sighting of it (see sightings.ts). */
  sightingCountsForHours: number;
}

export const DEFAULT_VACANCY_REQUEST_POLICY: VacancyRequestPolicy = {
  version: 'vacancy-request-2026-11-22',
  askWhenOlderThanHours: 48,
  requestExpiresAfterHours: 24,
  sightingCountsForHours: 168,
};

export interface VacancyRequest {
  id: number;
  unitId: string;
  landlordId: string;
  channel: ContactChannel;
  expiresAt: Date;
  /** Why the landlord is asked. Null only for a request made before migration 018. */
  askedBecause: AskedBecause | null;
  /** How many independent kinds of source showed the unit on offer when the request was made. Null as above. */
  independentSightings: number | null;
}

/**
 * Creates one request for each available, paused or held unit that has a
 * landlord contact, whose confirmation is missing or ageing, and that has no
 * request still open. A unit a source has said is gone is asked about however
 * fresh its confirmation is, and even while an ordinary request for it is
 * open: the landlord's answer is what settles it. Safe to run as often as you
 * like: it never asks twice for the same reason while a request is open.
 *
 * The requests are made, and returned, in the order they should be worked
 * (compareDue in sightings.ts): units a source has said are gone first, then
 * units more independent kinds of source show on offer. Each request keeps
 * why it was made and that count.
 *
 * A unit with no landlord contact is never asked about. If it is paused, only
 * a reviewer can restore it (see review/decisions.ts).
 */
export async function requestDueConfirmations(
  s: DisasterSession,
  policy: VacancyRequestPolicy,
  now: Date,
): Promise<VacancyRequest[]> {
  if (!(policy.askWhenOlderThanHours > 0) || !(policy.requestExpiresAfterHours > 0) || !(policy.sightingCountsForHours > 0)) {
    throw new Error('vacancy request policy hours must be positive');
  }
  // One run at a time per disaster. Two runs together would each see no open request and both ask.
  await s.client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`dlth:vacancy-requests:${s.disasterId}`]);
  const due = await s.client.query<{
    id: string; landlord_id: string; channel: ContactChannel; status: DueUnit['status']; last_confirmed_at: Date | null; unanswered_gone_at: Date | null;
  }>(
    `SELECT u.id, l.id AS landlord_id, l.preferred_channel AS channel, u.status, u.last_confirmed_at, u.unanswered_gone_at
       FROM units u
       JOIN landlords l ON l.id = u.landlord_id
      WHERE u.status IN ('available', 'paused', 'held')
        AND (u.last_confirmed_at IS NULL OR u.last_confirmed_at < $1::timestamptz - make_interval(hours => $2)
             OR u.unanswered_gone_at IS NOT NULL)
        AND NOT EXISTS (
              SELECT 1 FROM vacancy_requests r
               WHERE r.unit_id = u.id
                 AND r.expires_at > $1
                 AND NOT EXISTS (SELECT 1 FROM vacancy_confirmations c WHERE c.request_id = r.id)
                 -- A request that went with a separated record was sent to someone
                 -- who is not this unit's contact. It does not stand in for asking.
                 AND NOT EXISTS (SELECT 1 FROM vacancy_set_asides a WHERE a.request_id = r.id)
                 -- An open request made for another reason does not stand in for
                 -- the one a source's "gone" calls for: that one goes out at once.
                 AND (u.unanswered_gone_at IS NULL OR r.asked_because = 'said_gone'))
      ORDER BY u.id`,
    [now, policy.askWhenOlderThanHours],
  );
  if (due.rows.length === 0) return [];

  const links = await s.client.query<{ unit_id: string; source_class: SourceClass; offered: boolean; last_seen_active_at: Date; landlord_id: string | null }>(
    `SELECT k.unit_id, d.source_class, k.offered, k.last_seen_active_at, k.landlord_id
       FROM unit_sources k
       JOIN data_sources d ON d.id = k.source_id
      WHERE k.unit_id = ANY ($1::uuid[])`,
    [due.rows.map((r) => r.id)],
  );
  const linksOf = new Map<string, SightingLink[]>();
  for (const k of links.rows) {
    const list = linksOf.get(k.unit_id) ?? [];
    list.push({ sourceClass: k.source_class, offered: k.offered, lastSeenActiveAt: k.last_seen_active_at, landlordId: k.landlord_id });
    linksOf.set(k.unit_id, list);
  }
  const queue = due.rows
    .map((r) => {
      const unit: DueUnit = {
        unitId: r.id, status: r.status, unansweredGoneAt: r.unanswered_gone_at, lastConfirmedAt: r.last_confirmed_at,
        independentSightings: independentSightings(
          { landlordId: r.landlord_id, lastConfirmedAt: r.last_confirmed_at, links: linksOf.get(r.id) ?? [] }, now, policy.sightingCountsForHours,
        ),
      };
      return { unit, landlordId: r.landlord_id, channel: r.channel, because: askedBecause(unit) };
    })
    .sort((a, b) => compareDue(a.unit, b.unit));

  // One statement, so the requests take their identifiers in queue order.
  const result = await s.client.query<{ id: string; unit_id: string }>(
    `INSERT INTO vacancy_requests (disaster_id, unit_id, landlord_id, channel, requested_at, expires_at, asked_because, independent_sightings)
     SELECT $1, q.unit_id, q.landlord_id, q.channel, $2::timestamptz, $2::timestamptz + make_interval(hours => $3), q.because, q.sightings
       FROM unnest($4::uuid[], $5::uuid[], $6::text[], $7::text[], $8::smallint[]) WITH ORDINALITY AS q (unit_id, landlord_id, channel, because, sightings, place)
      ORDER BY q.place
     RETURNING id, unit_id`,
    [
      s.disasterId, now, policy.requestExpiresAfterHours,
      queue.map((q) => q.unit.unitId), queue.map((q) => q.landlordId), queue.map((q) => q.channel), queue.map((q) => q.because),
      queue.map((q) => q.unit.independentSightings),
    ],
  );
  const idOf = new Map(result.rows.map((r) => [r.unit_id, Number(r.id)]));
  const expiresAt = new Date(now.getTime() + policy.requestExpiresAfterHours * 3_600_000);
  const counts: Record<AskedBecause, number> = { said_gone: 0, never_confirmed: 0, confirmation_ageing: 0 };
  for (const q of queue) counts[q.because] += 1;
  await s.client.query(
    'INSERT INTO audit_log (disaster_id, actor, action, entity, entity_id, detail) VALUES ($1, $2, $3, $4, $5, $6)',
    [s.disasterId, s.actor, 'vacancy.requests_created', 'disaster', s.disasterId, JSON.stringify({ count: queue.length, because: counts, policyVersion: policy.version })],
  );
  return queue.map((q) => {
    const id = idOf.get(q.unit.unitId);
    if (id === undefined) throw new Error(`no vacancy request was made for unit ${q.unit.unitId}`);
    return {
      id, unitId: q.unit.unitId, landlordId: q.landlordId, channel: q.channel, expiresAt,
      askedBecause: q.because, independentSightings: q.unit.independentSightings,
    };
  });
}

/**
 * The queue a sender, or a person with a phone, works from: every request
 * still open at `now` (not expired, not answered), first to be worked first.
 * Requests about a unit a source has said is gone come first, oldest first.
 * Then requests for units more independent kinds of source showed on offer,
 * then older requests. A request made before migration 018 says neither and
 * is read as an ordinary request with no sightings.
 *
 * Left out, because there is nothing left to ask: a request for a unit that
 * is no longer available, paused or held; a request the unit's contact has
 * made moot by confirming, either way, since it was made; a request
 * followed by a newer one for the same unit; and a request that went with a
 * record separated from the unit (migration 024), which was sent to a contact
 * who is not the unit's. A confirmation that went with such a record makes
 * nothing moot.
 */
export async function listOpenRequests(s: DisasterSession, now: Date, limit = 200): Promise<VacancyRequest[]> {
  if (!Number.isInteger(limit) || limit < 1) throw new Error('the limit must be a whole number of 1 or more');
  const result = await s.client.query<{
    id: string; unit_id: string; landlord_id: string; channel: ContactChannel; expires_at: Date; asked_because: AskedBecause | null; independent_sightings: number | null;
  }>(
    `SELECT r.id, r.unit_id, r.landlord_id, r.channel, r.expires_at, r.asked_because, r.independent_sightings
       FROM vacancy_requests r
       JOIN units u ON u.id = r.unit_id
      WHERE r.expires_at > $1 AND r.requested_at <= $1
        AND u.status IN ('available', 'paused', 'held')
        AND NOT EXISTS (SELECT 1 FROM vacancy_set_asides a WHERE a.request_id = r.id)
        AND NOT EXISTS (SELECT 1 FROM vacancy_confirmations c
                         WHERE c.unit_id = r.unit_id AND (c.request_id = r.id OR c.confirmed_at >= r.requested_at)
                           AND NOT EXISTS (SELECT 1 FROM vacancy_set_asides a WHERE a.confirmation_id = c.id))
        AND NOT EXISTS (SELECT 1 FROM vacancy_requests newer
                         WHERE newer.unit_id = r.unit_id AND newer.id > r.id
                           AND NOT EXISTS (SELECT 1 FROM vacancy_set_asides a WHERE a.request_id = newer.id))
      ORDER BY (r.asked_because IS NOT DISTINCT FROM 'said_gone') DESC,
               CASE WHEN r.asked_because = 'said_gone' THEN 0 ELSE -coalesce(r.independent_sightings, 0) END,
               r.requested_at, r.id
      LIMIT $2`,
    [now, limit],
  );
  return result.rows.map((r) => ({
    id: Number(r.id), unitId: r.unit_id, landlordId: r.landlord_id, channel: r.channel, expiresAt: r.expires_at,
    askedBecause: r.asked_because, independentSightings: r.independent_sightings === null ? null : Number(r.independent_sightings),
  }));
}

/**
 * Records a landlord's answer to a request. The answer is applied to the unit
 * the request was about, whatever the caller believes. A request can be
 * answered once (the database enforces this too). A late answer (after the request expired) is still taken,
 * because it is still what the landlord said and when they said it.
 *
 * A request that went with a record separated from its unit is refused: it
 * was sent to a contact who is not the unit's, and their answer says nothing
 * about it.
 */
export async function answerVacancyRequest(
  s: DisasterSession,
  input: { requestId: number; stillVacant: boolean; answeredAt: Date; deliveryId?: number },
): Promise<{ unitId: string }> {
  const request = await s.client.query<{ unit_id: string; channel: ContactChannel; requested_at: Date; answered: boolean; set_aside: boolean }>(
    `SELECT r.unit_id, r.channel, r.requested_at,
            EXISTS (SELECT 1 FROM vacancy_confirmations c WHERE c.request_id = r.id) AS answered,
            EXISTS (SELECT 1 FROM vacancy_set_asides a WHERE a.request_id = r.id) AS set_aside
       FROM vacancy_requests r WHERE r.id = $1`,
    [input.requestId],
  );
  const row = request.rows[0];
  if (!row) throw new Error(`vacancy request ${input.requestId} not found`);
  if (row.answered) throw new Error(`vacancy request ${input.requestId} was already answered`);
  if (row.set_aside) {
    throw new Error(`vacancy request ${input.requestId} was sent to the contact of a record that has since been separated from the unit, so its answer is not taken for that unit`);
  }
  if (input.answeredAt < row.requested_at) throw new Error('an answer cannot be earlier than its request');
  await recordVacancyConfirmation(s, {
    unitId: row.unit_id,
    stillVacant: input.stillVacant,
    channel: row.channel,
    confirmedAt: input.answeredAt,
    requestId: input.requestId,
    ...(input.deliveryId !== undefined ? { deliveryId: input.deliveryId } : {}),
  });
  return { unitId: row.unit_id };
}
