import { html, type Safe } from '../../review/screen/html.js';
import { gallery, thumb } from '../../ui/photos.js';
import { familyWork } from './family.js';
import { formatDollars, formatTime, layout, type PageContext } from '../../review/screen/pages.js';
import { BOARD_PAGE, type Board, type FamilyWork, type HouseholdView, type OpenPlacement, type PlacementView, type UnitFacts, type WaitingHousehold } from '../board.js';
import { REASON_MAX_LENGTH, type Decliner, type PlacementState } from '../placements.js';
import type { PlacementPolicy } from '../policy.js';

/** The pages a caseworker uses. Pure functions from data to text: no database, no network. */

/** Messages shown after something was done. Chosen by key, so nothing from the address bar reaches the page. */
export const PLACEMENT_NOTICES = {
  matched: 'The match was run. Every waiting family\'s proposal was worked out afresh.',
  held: 'The home is held for the family. Talk to the family and the landlord, then record the lease once it is signed.',
  extended: 'The hold was given more time.',
  released: 'The hold was released. The unit is no longer set aside and the household is waiting again.',
  declined: 'The decline was recorded. The unit is no longer set aside, the household is waiting again, and this unit will not be proposed to it again unless someone allows that.',
  leased: 'The lease was recorded.',
  'lease-ended': 'The end of the lease was recorded. The unit is no longer set aside.',
  allowed: 'This unit may be proposed to this household again, from the next match run.',
  'household-closed': 'The household was closed. It is left out of matching until someone reopens it.',
  'household-reopened': 'The household was reopened. It is waiting again, from the next match run.',
  'household-registered': 'The household was registered and given to you. Run the match to find it a home.',
  assigned: 'The family was given to its new caseworker.',
  'taken-on': 'The family is one of yours now.',
  watching: 'Watching started. New homes that fit this family will show on your Alerts tab.',
  'watch-stopped': 'Watching stopped. What it found stays on record.',
  read: 'Marked as read.',
} as const;
export type PlacementNoticeKey = keyof typeof PLACEMENT_NOTICES;

/** A hold with less than this left is marked on the list. For the eye only: it changes nothing about the hold. */
export const SOON_HOURS = 24;

const DECLINER_LABELS: Readonly<Record<Decliner, string>> = { household: 'The household', landlord: 'The landlord', fema: 'FEMA' };

/** 44 CFR 206.110(c), as read on 2026-11-23. Shown wherever a household's own refusal is recorded or counted. */
const REFUSAL_RULE = 'An applicant is expected to accept the first offer of housing assistance; unwarranted refusal of assistance may result in the forfeiture of future housing assistance.';

function stateLabel(p: { state: PlacementState; declinedBy: Decliner | null }): string {
  switch (p.state) {
    case 'held': return 'Held';
    case 'leased': return 'Leased';
    case 'declined': return `Declined by ${p.declinedBy === 'fema' ? 'FEMA' : `the ${p.declinedBy}`}`;
    case 'released': return 'Released';
    case 'expired': return 'Ran out with nobody acting';
    case 'unit_withdrawn': return 'Closed because the unit was withdrawn';
    case 'ended': return 'Lease ended';
  }
}

/** How long until a time, or how long since, in the largest two units. */
export function timeLeft(until: Date, now: Date): string {
  const span = (ms: number) => {
    const minutes = Math.floor(ms / 60_000);
    const d = Math.floor(minutes / 1440);
    const h = Math.floor((minutes % 1440) / 60);
    const m = minutes % 60;
    return d > 0 ? `${d} d ${h} h` : h > 0 ? `${h} h ${m} min` : `${m} min`;
  };
  const ms = until.getTime() - now.getTime();
  return ms > 0 ? span(ms) : `Ran out ${span(-ms)} ago`;
}

const words = (code: string) => code.replaceAll('_', ' ');
/** The engine names a unit by its ID in its sentence; a person reading the page about that home needs "This home". */
/** The name of whoever did something, without the account number it is recorded under. */
export const personOf = (actor: string) => actor.replace(/ \(staff [0-9a-f-]{36}\)$/, '');
export const readable = (summary: string) => summary.replace(/^Unit [0-9a-f-]{36} /, 'This home ');
const list = (items: readonly string[], none: string) => (items.length === 0 ? none : items.map(words).join(', '));
const hoursText = (n: number) => `${n} hour${n === 1 ? '' : 's'}`;

function reasonField(id: string, label: string, draft: string, hint: string): Safe {
  return html`<label for="${id}">${label}</label>
<p class="hint" id="${id}-hint">${hint} Do not put survivor names or case details here.</p>
<textarea id="${id}" name="reason" required maxlength="${REASON_MAX_LENGTH}" aria-describedby="${id}-hint">${draft}</textarea>`;
}

function shown(total: number, listed: number): Safe | '' {
  return total > listed ? html`<p class="info">Showing the first ${BOARD_PAGE} of ${total}.</p>` : '';
}

function waitingWhy(w: WaitingHousehold): string {
  switch (w.why) {
    case 'not_in_run': return 'Not in the newest match run: registered, reopened, or back from a hold or a lease since. Run the match.';
    case 'proposal_gone': return 'The unit the newest match run proposed is no longer on offer. Run the match.';
    default: return readable(w.summary ?? '');
  }
}

function openTable(rows: readonly OpenPlacement[], labelledBy: string, now: Date, leases: boolean): Safe {
  return html`<div class="scroll" role="region" aria-labelledby="${labelledBy}" tabindex="0"><table aria-labelledby="${labelledBy}">
<thead><tr><th scope="col">Unit</th><th scope="col">Household</th>${leases
    ? html`<th scope="col">Lease recorded</th>`
    : html`<th scope="col">Runs out</th><th scope="col">Time left</th><th scope="col">Extended</th>`}<th scope="col">Held since</th></tr></thead>
<tbody>
${rows.map(({ placement: p, householdRef, addressText, needsChecking, photos }) => html`<tr>
<td><div class="home">${thumb(photos)}<div><a href="/placements/${p.id}">${addressText}</a>${needsChecking ? html` <strong>Check with the landlord: see the unit's page.</strong>` : ''}</div></div></td>
<td><a href="/households/${householdRef}">${p.caseId}</a></td>
${leases
    ? html`<td>${p.leasedAt ? formatTime(p.leasedAt) : ''}</td>`
    : html`<td>${formatTime(p.expiresAt)}</td>
<td>${p.expiresAt.getTime() - now.getTime() < SOON_HOURS * 3_600_000 ? html`<strong>${timeLeft(p.expiresAt, now)}</strong>` : timeLeft(p.expiresAt, now)}</td>
<td>${p.extensions} of ${p.policy.maxExtensions}</td>`}
<td>${formatTime(p.heldAt)}</td>
</tr>`)}
</tbody>
</table></div>`;
}

/** The board's map: proposed, held and leased homes, and each proposed household's damaged home (rounded) joined to its home. */
function boardMap(board: Board): Safe | '' {
  const points: { lat: number; lon: number; kind: string; label: string; href?: string }[] = [];
  const lines: [number, number][][] = [];
  for (const p of board.proposals.rows) {
    points.push({ ...p.at, kind: 'home', label: `${p.addressText}: proposed for ${p.caseId}`, href: `/households/${p.householdRef}` });
    if (p.home) {
      points.push({ ...p.home, kind: 'family', label: `Damaged home of ${p.caseId} (to about 100 m)` });
      lines.push([[p.home.lon, p.home.lat], [p.at.lon, p.at.lat]]);
    }
  }
  for (const r of board.holds.rows) points.push({ ...r.at, kind: 'held', label: `${r.addressText}: held for ${r.placement.caseId}`, href: `/placements/${r.placement.id}` });
  for (const r of board.leases.rows) points.push({ ...r.at, kind: 'leased', label: `${r.addressText}: leased to ${r.placement.caseId}`, href: `/placements/${r.placement.id}` });
  if (points.length === 0) return '';
  return html`<p class="sr">Map of the proposed, held and leased homes, and the damaged homes of the households they are proposed for.</p>
<div class="map tall" data-points="${JSON.stringify(points)}" data-lines="${JSON.stringify(lines)}"></div>
<p class="legend"><span class="k-home">Proposed home</span><span class="k-family">Household's damaged home</span><span class="k-held">Held</span><span class="k-leased">Leased</span></p>`;
}

export function boardPage(
  ctx: PageContext, board: Board, policy: PlacementPolicy, now: Date, state: { done?: PlacementNoticeKey; error?: string } = {},
): string {
  const message = state.error ? { kind: 'alert' as const, text: state.error } : state.done ? { kind: 'done' as const, text: PLACEMENT_NOTICES[state.done] } : undefined;
  const body = html`
<p class="lede">Every household in the disaster at once, for a supervisor or for running the match. To work one family at a time, open My families.</p>
<p class="hint">The match shares the homes out among all the waiting households together, highest priority first, so that one home is never proposed to two. It proposes and changes nothing: a home is set aside only when a person holds it.</p>
<div class="toolbar">
<form class="inline" method="post" action="/placements/match">
<input type="hidden" name="csrf" value="${ctx.csrfToken}">
<button class="primary" type="submit">Run the match</button>
</form>
<p class="hint">${board.run
    ? `The proposals below come from the newest match run, made ${formatTime(board.run.clock)} by ${personOf(board.run.actor)}. Running it again works them out afresh from the units and households as they stand now; it changes no hold and no lease.`
    : 'No match has been run in this disaster.'}</p>
</div>
${boardMap(board)}

<h2 id="proposals">Proposed units (${board.proposals.total})</h2>
<p class="hint">In matching order. A hold lasts ${hoursText(policy.holdHours)} and can be given ${hoursText(policy.extensionHours)} more, ${policy.maxExtensions} time${policy.maxExtensions === 1 ? '' : 's'} at most. A hold that runs out with nobody acting ends by itself and the unit goes back on offer.</p>
${shown(board.proposals.total, board.proposals.rows.length)}
${board.proposals.rows.length === 0
    ? html`<p class="empty">No proposals are waiting to be taken up.</p>`
    : html`<div class="scroll" role="region" aria-labelledby="proposals" tabindex="0"><table aria-labelledby="proposals">
<thead><tr><th scope="col">Household</th><th scope="col">Unit</th><th scope="col">Bedrooms</th><th scope="col">Monthly rent</th><th scope="col">Check before the unit is used</th><th scope="col">Hold</th></tr></thead>
<tbody>
${board.proposals.rows.map((p) => html`<tr>
<td><a href="/households/${p.householdRef}">${p.caseId}</a></td>
<td><div class="home"><a href="/homes/${p.unitId}?for=${p.householdRef}" tabindex="-1" aria-hidden="true">${thumb(p.photos)}</a><div><a class="address" href="/homes/${p.unitId}?for=${p.householdRef}">${p.addressText}</a></div></div></td>
<td>${p.bedrooms}</td>
<td>${formatDollars(p.monthlyRentCents)}</td>
<td>${p.flags.length === 0 ? 'Nothing flagged' : html`<details><summary>${p.flags.length === 1 ? '1 thing' : `${p.flags.length} things`} to check</summary><ul>${p.flags.map((f) => html`<li>${f.detail}</li>`)}</ul></details>`}</td>
<td><form class="inline" method="post" action="/placements/hold">
<input type="hidden" name="csrf" value="${ctx.csrfToken}">
<input type="hidden" name="household" value="${p.householdRef}">
<input type="hidden" name="unit" value="${p.unitId}">
<button type="submit">Hold<span class="sr"> ${p.addressText} for household ${p.caseId}</span></button>
</form></td>
</tr>`)}
</tbody>
</table></div>`}

<h2 id="waiting">Households waiting with no proposal (${board.waiting.total})</h2>
${shown(board.waiting.total, board.waiting.rows.length)}
${board.waiting.rows.length === 0
    ? html`<p class="empty">None.</p>`
    : html`<div class="scroll" role="region" aria-labelledby="waiting" tabindex="0"><table aria-labelledby="waiting">
<thead><tr><th scope="col">Household</th><th scope="col">Priority tier</th><th scope="col">Registered</th><th scope="col">Why there is no proposal</th></tr></thead>
<tbody>
${board.waiting.rows.map((w) => html`<tr>
<td><a href="/households/${w.householdRef}">${w.caseId}</a></td>
<td>${w.priorityTier}</td>
<td>${formatTime(w.registeredAt)}</td>
<td>${waitingWhy(w)}</td>
</tr>`)}
</tbody>
</table></div>`}

<h2 id="holds">Units held (${board.holds.total})</h2>
<p class="hint">Soonest to run out first. A time left in bold is under ${SOON_HOURS} hours.</p>
${shown(board.holds.total, board.holds.rows.length)}
${board.holds.rows.length === 0 ? html`<p class="empty">No unit is held.</p>` : openTable(board.holds.rows, 'holds', now, false)}

<h2 id="leases">Units leased (${board.leases.total})</h2>
${shown(board.leases.total, board.leases.rows.length)}
${board.leases.rows.length === 0 ? html`<p class="empty">No lease has been recorded.</p>` : openTable(board.leases.rows, 'leases', now, true)}`;
  return layout(ctx, 'All households', body, message);
}

export type HoldAction = 'extend' | 'release' | 'decline' | 'lease' | 'end-lease' | 'allow-again';

export interface HoldFormState {
  done?: PlacementNoticeKey;
  /** Why the last attempt was refused, the form it was sent from, and what had been typed and chosen there. */
  error?: string;
  sent?: HoldAction;
  reason?: string;
  by?: string;
  needs?: string;
  offer?: string;
}

/** What a caseworker needs to know of a home to offer it and to reach its landlord. */
export function unitFacts(ctx: PageContext, unit: UnitFacts): Safe {
  const features = Object.entries(unit.accessibility).filter(([, finding]) => finding?.present);
  return html`<dl>
<dt>Address</dt><dd>${ctx.roles.includes('reviewer') ? html`<a href="/units/${unit.id}">${unit.addressText}</a>` : unit.addressText}</dd>
<dt>Status now</dt><dd>${unit.status}</dd>
<dt>Bedrooms</dt><dd>${unit.bedrooms}</dd>
<dt>Monthly rent asked</dt><dd>${formatDollars(unit.monthlyRentCents)}</dd>
<dt>HUD Fair Market Rent</dt><dd>${formatDollars(unit.fmrCents)}. It counts rent and utilities together.</dd>
<dt>Utilities the rent covers</dt><dd>${unit.utilitiesIncluded === null ? 'The source did not say' : list(unit.utilitiesIncluded, 'None')}</dd>
<dt>Can be moved into from</dt><dd>${unit.availableFrom ?? 'The source did not say'}</dd>
<dt>Shortest lease the owner states</dt><dd>${unit.minLeaseMonths === null ? 'The source did not say' : `${unit.minLeaseMonths} month${unit.minLeaseMonths === 1 ? '' : 's'}`}</dd>
<dt>Pets allowed</dt><dd>${list(unit.petsAllowed, 'None')}. A service or assistance animal is not a pet.</dd>
<dt>Accessibility features claimed</dt><dd>${features.length === 0 ? 'None on record' : features.map(([feature, finding]) => `${words(feature)} (${words(finding!.evidence)})`).join(', ')}</dd>
<dt>Vacancy last confirmed</dt><dd>${unit.lastConfirmedAt ? formatTime(unit.lastConfirmedAt) : 'Never'}</dd>
<dt>Landlord</dt><dd>${unit.landlord ? [unit.landlord.displayName, unit.landlord.phone, unit.landlord.email].filter(Boolean).join(', ') : 'No contact on file'}</dd>
</dl>`;
}

export function holdPage(ctx: PageContext, view: PlacementView, now: Date, state: HoldFormState = {}): string {
  const { placement: p, unit } = view;
  const message = state.error ? { kind: 'alert' as const, text: state.error } : state.done ? { kind: 'done' as const, text: PLACEMENT_NOTICES[state.done] } : undefined;
  const draft = (action: HoldAction) => (state.sent === action ? state.reason ?? '' : '');
  const csrf = html`<input type="hidden" name="csrf" value="${ctx.csrfToken}">`;

  let forms: Safe;
  if (p.state === 'held') {
    forms = html`
<form class="decision" method="post" action="/placements/${p.id}/lease">
<h3>Record the lease</h3>
<p class="hint">Use this once the lease is signed. The unit becomes leased and the household is housed. This screen holds no lease document: it records that you said so, and when.</p>
${csrf}
${reasonField('lease-reason', 'What shows the lease is signed', draft('lease'), 'Required. Say who told you or where the signed lease is kept, so someone can check it later.')}
<button class="primary" type="submit">Record the lease</button>
</form>
${p.extensions < p.policy.maxExtensions
    ? html`<form class="decision" method="post" action="/placements/${p.id}/extend">
<h3>Give the hold more time</h3>
<p class="hint">Adds ${hoursText(p.policy.extensionHours)}, counted from when the hold runs out. This hold has been extended ${p.extensions} of ${p.policy.maxExtensions} time${p.policy.maxExtensions === 1 ? '' : 's'}.</p>
${csrf}
${reasonField('extend-reason', 'Why more time is needed', draft('extend'), 'Required.')}
<button type="submit">Extend the hold</button>
</form>`
    : html`<p class="info">This hold cannot be given more time: it has been extended ${p.extensions} of ${p.policy.maxExtensions} time${p.policy.maxExtensions === 1 ? '' : 's'}.</p>`}
<form class="decision" method="post" action="/placements/${p.id}/decline">
<h3>Record that someone said no</h3>
<p class="hint">The unit goes back on offer and the household is waiting again. This unit is not proposed to this household again unless someone later allows it.</p>
<p class="hint">When the household itself says no: 44 CFR 206.110(c) says "${REFUSAL_RULE}" Recording a decline here decides nothing about that. It is FEMA's decision.</p>
${csrf}
<fieldset>
<legend>Who said no</legend>
${(['household', 'landlord', 'fema'] as const).map((by) => html`<label><input type="radio" name="by" value="${by}" required${state.sent === 'decline' && state.by === by ? html` checked` : ''}> ${DECLINER_LABELS[by]}${by === 'fema' ? ', for example a failed inspection' : ''}</label>`)}
</fieldset>
${reasonField('decline-reason', 'The reason given', draft('decline'), 'Required.')}
<button type="submit">Record the decline</button>
</form>
<form class="decision" method="post" action="/placements/${p.id}/release">
<h3>Release the hold</h3>
<p class="hint">For a reason that says nothing against this unit for this household, for example a hold placed by mistake. The unit goes back on offer, the household is waiting again, and the unit may be proposed to it again.</p>
${csrf}
${reasonField('release-reason', 'Why the hold is released', draft('release'), 'Required.')}
<button type="submit">Release the hold</button>
</form>`;
  } else if (p.state === 'leased') {
    forms = html`
<form class="decision" method="post" action="/placements/${p.id}/end-lease">
<h3>Record that the lease has ended</h3>
<p class="hint">Say whether the unit can be offered again, and whether the household still needs a unit: one that has moved to permanent housing must not be matched again, and one whose lease fell through must be.</p>
${csrf}
<fieldset>
<legend>Does the household still need a unit through this program?</legend>
<label><input type="radio" name="needs" value="yes" required${state.sent === 'end-lease' && state.needs === 'yes' ? html` checked` : ''}> Yes. It is waiting again.</label>
<label><input type="radio" name="needs" value="no" required${state.sent === 'end-lease' && state.needs === 'no' ? html` checked` : ''}> No. Close the household.</label>
</fieldset>
<fieldset>
<legend>Can the unit be offered to another household?</legend>
<label><input type="radio" name="offer" value="yes" required${state.sent === 'end-lease' && state.offer === 'yes' ? html` checked` : ''}> Yes. It goes back on offer.</label>
<label><input type="radio" name="offer" value="no" required${state.sent === 'end-lease' && state.offer === 'no' ? html` checked` : ''}> No. It is sold, taken back by its owner, or not fit to live in. Withdraw it.</label>
</fieldset>
${reasonField('end-reason', 'Why the lease ended', draft('end-lease'), 'Required.')}
<button type="submit">Record the end of the lease</button>
</form>`;
  } else if (view.clearance) {
    forms = html`<p class="info">${view.clearance.actor} said on ${formatTime(view.clearance.at)} that this no longer counts against the unit for this household: ${view.clearance.reason}</p>`;
  } else if ((p.state === 'declined' || p.state === 'expired') && view.pairExcluded) {
    forms = html`
<form class="decision" method="post" action="/placements/${p.id}/allow-again">
<h3>Allow this unit to be proposed to this household again</h3>
<p class="hint">${view.pairExcluded === 'declined'
    ? 'Matching does not propose this unit to this household because an offer of it was declined.'
    : 'Matching does not propose this unit to this household because holds of it ran out with nobody acting.'} Use this when that was recorded by mistake or no longer holds. Every decline and every hold that ran out for this unit and this household stops counting. The record of them stays.</p>
${csrf}
${reasonField('allow-reason', 'Why it may be proposed again', draft('allow-again'), 'Required.')}
<button type="submit">Allow it again</button>
</form>`;
  } else {
    forms = html`<p class="empty">This placement is closed. Nothing more can be done to it.</p>`;
  }

  const open = p.state === 'held' || p.state === 'leased';
  const warnings = open ? html`${unit.saidGoneAt
    ? html`<div class="alert"><p><strong>A source said on ${formatTime(unit.saidGoneAt)} that this unit is no longer available, and the landlord has not answered that.</strong> Call the landlord before ${p.state === 'held' ? 'recording a lease' : 'relying on this lease'}. If the unit is gone, ${p.state === 'held' ? 'record that the landlord said no' : 'record the end of the lease'}.</p></div>`
    : ''}${unit.waitingForReview.length > 0
    ? html`<div class="alert"><p><strong>The unit's sources have sent ${unit.waitingForReview.length === 1 ? 'a change that is' : `${unit.waitingForReview.length} changes that are`} waiting for a reviewer and not yet applied.</strong> The details below are the ones in force. Check with the landlord before ${p.state === 'held' ? 'recording a lease' : 'relying on them'}:</p>
<ul>${unit.waitingForReview.map((w) => html`<li>${formatTime(w.receivedAt)}, ${w.source}: ${w.detail}</li>`)}</ul></div>`
    : ''}` : '';
  const placeLabel: Readonly<Record<string, string>> = { damaged_dwelling: 'Damaged home', school: 'School', work: 'Work', medical: 'Medical care', other: 'Another place' };
  const points = [
    { ...unit.at, kind: p.state === 'leased' ? 'leased' : p.state === 'held' ? 'held' : 'home', label: unit.addressText },
    ...view.places.map((a) => ({ lat: a.lat, lon: a.lon, kind: a.kind === 'damaged_dwelling' ? 'family' : 'place', label: `${placeLabel[a.kind] ?? a.kind} of ${p.caseId} (to about 100 m)` })),
  ];
  const lines = view.places.map((a) => [[a.lon, a.lat], [unit.at.lon, unit.at.lat]]);
  const body = html`
<p><a href="/households/${view.householdRef}">Back to ${p.caseId}</a></p>
${warnings}
<div class="grid-2 hold-top">
<div>${gallery(unit.photos)}</div>
<div><p class="sr">Map of this unit and the places the household needs to stay near.</p>
<div class="map" data-points="${JSON.stringify(points)}" data-lines="${JSON.stringify(lines)}"></div>
<p class="legend"><span class="k-held">This unit</span><span class="k-family">Damaged home</span><span class="k-place">School, work or medical care</span></p></div>
</div>
<dl>
<dt>State</dt><dd>${stateLabel(p)}</dd>
<dt>Household</dt><dd><a href="/households/${view.householdRef}">${p.caseId}</a></dd>
<dt>Held since</dt><dd>${formatTime(p.heldAt)}, by ${personOf(p.createdBy)}</dd>
${p.state === 'held' ? html`<dt>Runs out</dt><dd>${formatTime(p.expiresAt)} (${timeLeft(p.expiresAt, now)}${p.expiresAt.getTime() > now.getTime() ? ' left' : ''})</dd>` : ''}
<dt>Extended</dt><dd>${p.extensions} of ${p.policy.maxExtensions} time${p.policy.maxExtensions === 1 ? '' : 's'}</dd>
${p.leasedAt ? html`<dt>Lease recorded</dt><dd>${formatTime(p.leasedAt)}</dd>` : ''}
${p.closedAt ? html`<dt>Closed</dt><dd>${formatTime(p.closedAt)}</dd>` : ''}
</dl>

<h2 id="unit">The unit</h2>
${unitFacts(ctx, unit)}

<h2 id="why">Why this unit was proposed</h2>
<p>From the match run made ${formatTime(view.proposal.runClock)}. ${readable(view.proposal.summary)}</p>
${view.proposal.flags.length === 0 ? '' : html`<p>Check before the unit is used:</p><ul>${view.proposal.flags.map((f) => html`<li>${f.detail}</li>`)}</ul>`}

<h2 id="actions">What can be done</h2>
${forms}

<h2 id="events">What has happened</h2>
<div class="scroll" role="region" aria-labelledby="events" tabindex="0"><table aria-labelledby="events">
<thead><tr><th scope="col">When</th><th scope="col">Who</th><th scope="col">What</th><th scope="col">Reason</th><th scope="col">Then ran out</th></tr></thead>
<tbody>
${view.events.map((e) => html`<tr><td>${formatTime(e.at)}</td><td>${personOf(e.actor)}</td><td>${e.fromState === null ? 'held' : e.fromState === e.toState ? 'extended' : words(e.toState)}</td><td>${e.reason}</td><td>${e.expiresAt ? formatTime(e.expiresAt) : ''}</td></tr>`)}
</tbody>
</table></div>`;
  return layout(ctx, `${stateLabel(p)}: ${unit.addressText}`, body, message);
}

export interface HouseholdFormState {
  done?: PlacementNoticeKey;
  error?: string;
  reason?: string;
  /** The distance last chosen on the watch form. */
  km?: string;
}

/** One family's page. With `work`, it opens with what the caseworker works the family from (src/placement/screen/family.ts). */
export function householdPage(ctx: PageContext, view: HouseholdView, state: HouseholdFormState = {}, work?: FamilyWork): string {
  const message = state.error ? { kind: 'alert' as const, text: state.error } : state.done ? { kind: 'done' as const, text: PLACEMENT_NOTICES[state.done] } : undefined;
  const open = view.placements.find((p) => p.state === 'held' || p.state === 'leased');
  const csrf = html`<input type="hidden" name="csrf" value="${ctx.csrfToken}">`;
  const body = html`
<p class="hint">This screen holds what matching needs and nothing else: no name, no contact detail. The household's file is in the system of record under this case ID.</p>
${work ? familyWork(ctx, view, work, state.km) : ''}
<h2 id="about">About this family</h2>
<dl>
<dt>Now</dt><dd>${view.closed
    ? `Closed ${formatTime(view.closed.at)} by ${view.closed.by}: ${view.closed.reason}`
    : open ? html`<a href="/placements/${open.id}">${open.state === 'held' ? 'A unit is held for it' : 'It has a lease'}</a>` : 'Waiting for a unit'}</dd>
<dt>People</dt><dd>${view.householdSize}</dd>
<dt>Accessibility features required</dt><dd>${list(view.requiredAccessibility, 'None')}</dd>
<dt>Pets</dt><dd>${list(view.pets, 'None')}</dd>
<dt>Places it needs to stay near</dt><dd>${view.anchors.length === 0 ? 'None given' : html`<ul>${view.anchors.map((a) => html`<li>${words(a.kind)}, near ${a.lat.toFixed(3)}, ${a.lon.toFixed(3)}</li>`)}</ul>`}</dd>
<dt>Priority tier</dt><dd>${view.priorityTier}</dd>
<dt>Registered</dt><dd>${formatTime(view.registeredAt)}</dd>
</dl>
${view.anchors.length && !work
    ? html`<p class="sr">Map of the places this household needs to stay near, each to about 100 metres.</p>
<div class="map" data-points="${JSON.stringify(view.anchors.map((x) => ({ lat: x.lat, lon: x.lon, kind: x.kind === 'damaged_dwelling' ? 'family' : 'place', label: `${words(x.kind)} (to about 100 m)` })))}" data-lines="[]"></div>
<p class="legend"><span class="k-family">Damaged home</span><span class="k-place">School, work or medical care</span></p>`
    : ''}
${view.declinedByHousehold > 0
    ? html`<div class="info"><p>This household has itself declined ${view.declinedByHousehold} offer${view.declinedByHousehold === 1 ? '' : 's'} recorded here. 44 CFR 206.110(c) says "${REFUSAL_RULE}" Whether a refusal was warranted is FEMA's decision. This screen does not decide it, and the household is still matched.</p></div>`
    : ''}

<h2 id="excluded">Units not proposed to this household (${view.excluded.length})</h2>
${view.excluded.length === 0
    ? html`<p class="empty">None. No decline, and no run of unanswered holds, keeps any unit from this household.</p>`
    : html`<div class="scroll" role="region" aria-labelledby="excluded" tabindex="0"><table aria-labelledby="excluded">
<thead><tr><th scope="col">Unit</th><th scope="col">Why</th><th scope="col">To allow it again</th></tr></thead>
<tbody>
${view.excluded.map((x) => html`<tr><td>${x.addressText}</td><td>${x.why === 'declined' ? 'An offer of it was declined' : 'Holds of it ran out with nobody acting'}</td><td><a href="/placements/${x.placementId}">Open the placement<span class="sr"> of ${x.addressText}</span></a></td></tr>`)}
</tbody>
</table></div>`}

<h2 id="actions">What can be done</h2>
${view.closed
    ? html`<form class="decision" method="post" action="/households/${view.ref}/reopen">
<h3>Reopen the household</h3>
<p class="hint">The household is waiting again, from the next match run.</p>
${csrf}
${reasonField('reopen-reason', 'Why it is reopened', state.reason ?? '', 'Required.')}
<button type="submit">Reopen the household</button>
</form>`
    : open
      ? html`<p class="info">This household cannot be closed while ${open.state === 'held' ? 'a unit is held for it. Release the hold first.' : 'it has a lease. Record the end of the lease first.'}</p>`
      : html`<form class="decision" method="post" action="/households/${view.ref}/close">
<h3>Close the household</h3>
<p class="hint">Use this when the household no longer needs a unit through this program. It is left out of every match run until someone reopens it.</p>
${csrf}
${reasonField('close-reason', 'Why it no longer needs a unit', state.reason ?? '', 'Required.')}
<button type="submit">Close the household</button>
</form>`}

<h2 id="history">Units held for this household (${view.placements.length})</h2>
${view.placements.length === 0
    ? html`<p class="empty">None yet.</p>`
    : html`<div class="scroll" role="region" aria-labelledby="history" tabindex="0"><table aria-labelledby="history">
<thead><tr><th scope="col">Held</th><th scope="col">Unit</th><th scope="col">What became of it</th><th scope="col">Closed</th></tr></thead>
<tbody>
${view.placements.map((p) => html`<tr><td><a href="/placements/${p.id}">${formatTime(p.heldAt)}</a></td><td>${p.addressText}</td><td>${stateLabel(p)}${p.cleared ? '. Since taken back: it no longer counts' : ''}</td><td>${p.closedAt ? formatTime(p.closedAt) : ''}</td></tr>`)}
</tbody>
</table></div>`}`;
  return layout(ctx, `Household ${view.caseId}`, body, message);
}
