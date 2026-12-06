import { siteNotice } from '../../auth/notice.js';
import type { StaffRole } from '../../auth/sessions.js';
import type { ProgramFit } from '../../domain/types.js';
import { COORDINATE_MIN_DECIMALS, NOTE_MAX_LENGTH, lateBlock, placementBlock, relistBlock, retryBlock, type PlacementCheck, type PlacementInput } from '../decisions.js';
import { NEARBY_STREET_METERS, TYPED_STREET_SEARCH_METERS } from '../../intake/geocoding/geocoder.js';
import { LOCATION_IN_DOUBT } from '../../intake/geocoding/location-check.js';
import { haversineMeters } from '../../matching/geo.js';
import { DEFAULT_MERGE_POLICY, type Check } from '../../intake/merge-checks.js';
import { QUEUE_PAGE, type Decision, type PausedUnit, type RecordCandidate, type RecordView, type RejectedRecord, type UndeterminedUnit, type UnitView } from '../queue.js';
import { html, type Safe } from './html.js';

/** The pages of the review screen. Pure functions from data to text: no database, no network. */

export interface PageContext {
  disaster: { declarationNumber: string; name: string };
  /** What every decision this person makes is recorded under: their name and their account. */
  actor: string;
  /** The signed-in person's name, as the administrator who gave them access wrote it. */
  signedInAs: string;
  /** Sent back with every form, so another site cannot submit one. It belongs to this person's session. */
  csrfToken: string;
  /** Whether this screen has the street data a hand-given location is checked against. */
  canPlace?: boolean;
  /** What this person may do here. The navigation offers only that. */
  roles: readonly StaffRole[];
}

/** Messages shown after a decision. Chosen by key, so nothing from the address bar reaches the page. */
export const NOTICES = {
  closed: 'The record was closed.',
  retried: 'The record was run through intake again. This is the result.',
  placed: 'The record was run through intake with the location you gave. This is the result.',
  relisted: 'The unit is available again and the record was run through intake. This is the result.',
  same: 'The record was joined to the unit you chose. This is the result.',
  different: 'Your decision was recorded and the record was run through intake. This is the result.',
  late: 'The record was applied although its source changed it earlier than one already received. This is the result.',
  merged: 'The other unit was merged into this one: its records are joined here and it is withdrawn.',
  vouched: 'You vouched for the account and the record was run through intake again. This is the result. Other units of this account that were waiting can now be run again.',
  fit: 'The program fit was set.',
  restored: 'The unit is on offer again. It is matched only once its vacancy confirmation is recent enough.',
  separated: 'The record was taken off this unit, and the unit was worked out again from the records that are left. The decision below links to what intake did with the separated record.',
  separated_vacancy: 'The record was taken off this unit, and the unit was worked out again from the records that are left. A vacancy confirmation or a request for one went with the record and no longer counts for this unit, so the unit is matched only once its own contact confirms it. The decision below links to what intake did with the separated record.',
  separated_not_vacant: 'The record was taken off this unit, and the unit was worked out again from the records that are left. A "no longer vacant" answer went with the record and no longer counts for this unit. The status of the unit is not changed by this: if the unit is still withdrawn because of that answer, relist it from a record that offers it. The decision below links to what intake did with the separated record.',
} as const;
export type NoticeKey = keyof typeof NOTICES;

const FIT_LABELS: Readonly<Record<ProgramFit, string>> = {
  direct_lease: 'Direct Lease',
  rental_assistance_referral: 'Rental Assistance referral',
  undetermined: 'Undetermined',
};

const USE_LABELS: Readonly<Record<string, string>> = {
  vacation_rental: 'Vacation rental',
  corporate_housing: 'Corporate housing',
  second_home: 'Second home',
  general_rental: 'Ordinary rental',
  unknown: 'Not stated',
};

export function formatTime(at: Date): string {
  return `${at.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

export function formatDollars(cents: number): string {
  return `$${(cents / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

const CLASS_LABELS: Readonly<Record<UnitView['links'][number]['sourceClass'], string>> = {
  owner_entry: 'Owner or manager entry',
  manager_sync: "Manager's software",
  mls: 'MLS feed',
  rental_data_api: 'Rental-data API',
};

const useLabel = (use: string) => (Object.hasOwn(USE_LABELS, use) ? USE_LABELS[use]! : use);

/** The frame every signed-in page shares. The navigation lists only what this person's roles let them open. */
export function layout(ctx: PageContext, title: string, body: Safe, message?: { kind: 'done' | 'alert'; text: string }): string {
  const reviewer = ctx.roles.includes('reviewer');
  const caseworker = ctx.roles.includes('caseworker');
  return html`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} | Housing review | ${ctx.disaster.declarationNumber}</title>
<link rel="stylesheet" href="/style.css">
</head>
<body>
<a class="skip" href="#main">Skip to main content</a>
<header>
<p class="notice">${siteNotice().text}${siteNotice().link ? html` <a href="${siteNotice().link!.href}">${siteNotice().link!.label}</a>` : ''}</p>
<div class="top">
<p class="title">Housing review</p>
<p>${ctx.disaster.declarationNumber}: ${ctx.disaster.name}</p>
<nav aria-label="Main"><ul>${reviewer ? html`<li><a href="/">Waiting for review</a></li><li><a href="/decisions">Decisions made</a></li>` : ''}${caseworker ? html`<li><a href="/placements">Placements</a></li>` : ''}</ul></nav>
<form class="signout" method="post" action="/sign-out">
<p>Signed in as ${ctx.signedInAs}. Every decision you make is recorded under your name.</p>
<input type="hidden" name="csrf" value="${ctx.csrfToken}">
<button type="submit">Sign out</button>
</form>
</div>
</header>
<main id="main">
${message ? html`<div class="${message.kind}" role="${message.kind === 'alert' ? 'alert' : 'status'}"><p>${message.text}</p></div>` : ''}
<h1>${title}</h1>
${body}
</main>
</body>
</html>
`.value;
}

const notice = (key: NoticeKey | undefined) => (key ? { kind: 'done' as const, text: NOTICES[key] } : undefined);

function shown(total: number, listed: number): Safe | '' {
  return total > listed ? html`<p class="info">Showing the oldest ${QUEUE_PAGE} of ${total}. The rest appear as these are decided.</p>` : '';
}

export function queuePage(
  ctx: PageContext,
  open: { total: number; records: RejectedRecord[] },
  undetermined: { total: number; units: UndeterminedUnit[] },
  paused: { total: number; units: PausedUnit[] },
  done?: NoticeKey,
): string {
  const body = html`
<p>Nothing on this page reaches a household until a person decides it. Oldest first.</p>

<h2 id="records">Records intake rejected (${open.total})</h2>
${shown(open.total, open.records.length)}
${open.records.length === 0
    ? html`<p class="empty">No rejected records are waiting.</p>`
    : html`<div class="scroll" role="region" aria-labelledby="records" tabindex="0"><table aria-labelledby="records">
<thead><tr><th scope="col">Received</th><th scope="col">Source</th><th scope="col">Why it was rejected</th><th scope="col">Unit</th><th scope="col">Since then</th></tr></thead>
<tbody>
${open.records.map((r) => html`<tr>
<td><a href="/records/${r.id}">${formatTime(r.receivedAt)}</a></td>
<td>${r.sourceName}</td>
<td>${r.detail}</td>
<td>${r.unitId ? html`<a href="/units/${r.unitId}">View unit</a>` : 'None'}</td>
<td>${r.later ? `Sent again ${formatTime(r.later.receivedAt)}: ${r.later.outcome}` : r.purged ? 'Contents removed' : ''}</td>
</tr>`)}
</tbody>
</table></div>`}

<h2 id="units">Units with no program fit (${undetermined.total})</h2>
<p class="hint">These units are registered and available, but are never matched until someone says which program they fit.</p>
${shown(undetermined.total, undetermined.units.length)}
${undetermined.units.length === 0
    ? html`<p class="empty">No units are waiting for a program fit.</p>`
    : html`<div class="scroll" role="region" aria-labelledby="units" tabindex="0"><table aria-labelledby="units">
<thead><tr><th scope="col">Address</th><th scope="col">Bedrooms</th><th scope="col">Monthly rent</th><th scope="col">Rent limit</th><th scope="col">Stated use</th><th scope="col">Source</th><th scope="col">Registered</th></tr></thead>
<tbody>
${undetermined.units.map((u) => html`<tr>
<td><a href="/units/${u.id}">${u.addressText}</a></td>
<td>${u.bedrooms}</td>
<td>${formatDollars(u.monthlyRentCents)}</td>
<td>${formatDollars(u.fmrCents)}</td>
<td>${useLabel(u.propertyUse)}</td>
<td>${u.sourceName}</td>
<td>${formatTime(u.registeredAt)}</td>
</tr>`)}
</tbody>
</table></div>`}

<h2 id="paused">Units paused because a source said they are gone (${paused.total})</h2>
<p class="hint">These units are not matched. Each comes back on offer when its owner or manager confirms it is still vacant. Restore one here only when you have reason to believe the source is wrong. Longest paused first.</p>
${shown(paused.total, paused.units.length)}
${paused.units.length === 0
    ? html`<p class="empty">No units are paused.</p>`
    : html`<div class="scroll" role="region" aria-labelledby="paused" tabindex="0"><table aria-labelledby="paused">
<thead><tr><th scope="col">Address</th><th scope="col">Bedrooms</th><th scope="col">Said gone</th><th scope="col">By</th><th scope="col">Sources still offering it</th><th scope="col">Vacancy last confirmed</th><th scope="col">Landlord</th></tr></thead>
<tbody>
${paused.units.map((u) => html`<tr>
<td><a href="/units/${u.id}">${u.addressText}</a></td>
<td>${u.bedrooms}</td>
<td>${formatTime(u.saidGoneAt)}</td>
<td>${u.goneSources.length === 0 ? 'A source that now offers it again' : u.goneSources.join(', ')}</td>
<td>${u.stillOffering}</td>
<td>${u.lastConfirmedAt ? formatTime(u.lastConfirmedAt) : 'Never'}</td>
<td>${u.noContact ? 'No contact on file: only a reviewer can restore it' : u.asked ? 'Asked, no answer yet' : 'Not asked yet'}</td>
</tr>`)}
</tbody>
</table></div>`}`;
  return layout(ctx, 'Waiting for review', body, notice(done));
}

function describeDecision(d: Decision): Safe {
  switch (d.decision) {
    case 'closed':
      return html`Closed a <a href="/records/${d.rawRecordId}">rejected record</a>`;
    case 'retried':
      return html`Ran a <a href="/records/${d.rawRecordId}">rejected record</a> through intake again (<a href="/records/${d.resultRawRecordId}">result</a>)`;
    case 'placed':
      return html`Gave the map location ${d.placed!.lat}, ${d.placed!.lon} for a <a href="/records/${d.rawRecordId}">rejected record</a> and ran it through intake (<a href="/records/${d.resultRawRecordId}">result</a>)`;
    case 'relisted':
      return html`Put a withdrawn <a href="/units/${d.unitId}">unit</a> back on offer because of a <a href="/records/${d.rawRecordId}">rejected record</a>, and ran that record through intake (<a href="/records/${d.resultRawRecordId}">result</a>)`;
    case 'same_unit':
      return html`Said a <a href="/records/${d.rawRecordId}">rejected record</a> is the same unit as a <a href="/units/${d.unitId}">unit already held</a>, and joined it to that unit (<a href="/records/${d.resultRawRecordId}">result</a>)`;
    case 'different_unit':
      return html`Said a <a href="/records/${d.rawRecordId}">rejected record</a> is a different unit from every held unit it could be taken for, and ran it through intake (<a href="/records/${d.resultRawRecordId}">result</a>)`;
    case 'applied_late':
      return html`Applied a <a href="/records/${d.rawRecordId}">record</a> although its source changed it earlier than one already received (<a href="/records/${d.resultRawRecordId}">result</a>)`;
    case 'vouched':
      return html`Vouched for the account that sent a <a href="/records/${d.rawRecordId}">held-back record</a>, and ran it through intake (<a href="/records/${d.resultRawRecordId}">result</a>)`;
    case 'merged':
      return html`Merged another unit, the same dwelling, into this <a href="/units/${d.unitId}">unit</a>`;
    case 'restored':
      return html`Put a paused <a href="/units/${d.unitId}">unit</a> back on offer after a source had said it was gone`;
    case 'separated':
      return html`Took the record ${d.separated!.sourceName} (${d.separated!.sourceRef}) off a <a href="/units/${d.unitId}">unit</a> it had been joined to${d.resultRawRecordId
        ? html`, and ran it through intake as a unit of its own (<a href="/records/${d.resultRawRecordId}">result</a>)`
        : '. It was not run through intake: its contents could not be read, or its source had last said the listing is gone'}`;
    case 'program_fit':
      return html`Set the program fit of a <a href="/units/${d.unitId}">unit</a> from ${FIT_LABELS[d.programFitFrom!]} to ${FIT_LABELS[d.programFitTo!]}`;
  }
}

function decisionsTable(decisions: readonly Decision[], labelledBy: string): Safe {
  return html`<div class="scroll" role="region" aria-labelledby="${labelledBy}" tabindex="0"><table aria-labelledby="${labelledBy}">
<thead><tr><th scope="col">When</th><th scope="col">Who</th><th scope="col">What</th><th scope="col">Reason given</th></tr></thead>
<tbody>
${decisions.map((d) => html`<tr><td>${formatTime(d.decidedAt)}</td><td>${d.actor}</td><td>${describeDecision(d)}</td><td>${d.note ?? ''}</td></tr>`)}
</tbody>
</table></div>`;
}

export function decisionsPage(ctx: PageContext, decisions: readonly Decision[]): string {
  const body = html`
<p id="recent">The latest ${QUEUE_PAGE} decisions, newest first. Decisions cannot be edited or removed.</p>
${decisions.length === 0 ? html`<p class="empty">No decisions have been made yet.</p>` : decisionsTable(decisions, 'recent')}`;
  return layout(ctx, 'Decisions made', body);
}

function noteField(id: string, label: string, draft: string, hint = 'Required. Write it for someone reading the record later.'): Safe {
  return html`<label for="${id}">${label}</label>
<p class="hint" id="${id}-hint">${hint} Do not put survivor names or case details here.</p>
<textarea id="${id}" name="note" required maxlength="${NOTE_MAX_LENGTH}" aria-describedby="${id}-hint">${draft}</textarea>`;
}

export interface FormState {
  /** Why the last attempt was refused. */
  error?: string;
  /** What the reviewer had typed, so a refusal does not lose it. */
  note?: string;
  done?: NoticeKey;
  /** What the reviewer had typed into the map location form. */
  place?: PlacementInput;
  /** What the reviewer had typed as the reason for relisting. */
  relistNote?: string;
  /** What the reviewer had typed, and the unit chosen, when saying the record is a held unit. */
  sameNote?: string;
  sameUnit?: string;
  /** What the reviewer had typed as the reason the record is a different unit. */
  differentNote?: string;
  /** What the reviewer had typed as the reason for applying an older record. */
  lateNote?: string;
  /** What the reviewer had typed as the reason for vouching for an account. */
  vouchNote?: string;
  /** What the reviewer had typed as the reason for restoring a paused unit. */
  restoreNote?: string;
  /** What the reviewer had typed, and the unit chosen, when merging this unit into another. */
  mergeNote?: string;
  mergeInto?: string;
  /** What the reviewer had typed, and the record chosen, when taking a record off a unit. */
  separateNote?: string;
  separateLink?: string;
}

/** How the form names one of a unit's records: the source's id, a colon, and the source's identifier for the record. */
export const linkValue = (link: { sourceId: string; sourceRef: string }): string => `${link.sourceId}:${link.sourceRef}`;

function relistForm(ctx: PageContext, record: RecordView, draft: string): Safe | '' {
  // Offered only for a record that can be run and that offers a unit which is withdrawn.
  if (relistBlock(record)) return '';
  const unit = record.unit!;
  const last = unit.lastStatusChange;
  return html`<form class="decision" method="post" action="/records/${record.id}/relist">
<h3>Put the unit back on offer</h3>
<p class="hint">The <a href="/units/${record.unitId}">unit</a> at ${unit.addressText} is withdrawn. Use this only when you have reason to believe it is on the market again. The unit becomes available and this record then goes through intake. If intake would still reject the record, nothing changes.</p>
<dl>
<dt>Why the unit is withdrawn</dt><dd>${last && last.to === 'withdrawn' ? `${last.reason} (${last.actor}, ${formatTime(last.at)})` : 'Not recorded: the unit was withdrawn when it was registered.'}</dd>
<dt>This record was received</dt><dd>${formatTime(record.receivedAt)}${last && last.to === 'withdrawn' && record.receivedAt < last.at ? '. That is before the unit was withdrawn, so the record by itself does not show the unit is back.' : ''}</dd>
<dt>What the record will change</dt><dd>${unit.suppliedByThisRecord
    ? 'It is the record the unit was registered from. Its source is taken as offering the unit again.'
    : 'It comes from a different source or identifier than the unit was registered from. If it is not yet joined to the unit, relisting joins it: you are saying this record is that unit, so a difference between them does not stop it, and any difference is kept with the link.'} The unit is then worked out again from every source that still offers it, each value from the source that ranks first for it. A source that has said the unit is gone is left out. The unit is withdrawn now with ${unit.bedrooms} bedroom(s) at ${formatDollars(unit.monthlyRentCents)} a month. The address and map location do not change.</dd>
</dl>
<p class="hint">Relisting is not the landlord confirming the unit is vacant. Unless the record carries the landlord's own word, the unit is not matched until the landlord answers a vacancy check.</p>
<input type="hidden" name="csrf" value="${ctx.csrfToken}">
${noteField('relist-note', 'What shows the unit is on offer again', draft, 'Required. Say who or what told you, for example the landlord by phone, so someone can check it later.')}
<button type="submit">Relist unit and run record</button>
</form>`;
}

const CHECK_LABELS: Readonly<Record<Check['check'], string>> = {
  location: 'Map location', bedrooms: 'Bedrooms', bathrooms: 'Bathrooms', livingArea: 'Living area',
};

/** One compared fact: what the unit holds, what the record says, and whether they agree. */
function comparedCell(c: RecordCandidate, check: Check['check']): string {
  const found = c.checks.checks.find((k) => k.check === check);
  if (!found) return 'Not compared';
  if (check === 'location') {
    return found.record === null
      ? 'Not compared: the record has no map location of its own'
      : `${found.record} m apart${found.result === 'differs' ? ' (differs)' : ''}`;
  }
  const unit = check === 'livingArea' ? ' sq ft' : '';
  const say = (v: number | null) => (v === null ? 'not stated' : `${v}${unit}`);
  return `Unit: ${say(found.unit)}. Record: ${say(found.record)}.${found.result === 'differs' ? ' (differs)' : found.result === 'not_compared' ? ' Not compared.' : ''}`;
}

const shortId = (id: string) => id.slice(0, 8);

/**
 * The held units a rejected record could be taken for, side by side with the
 * record, and the two things a reviewer can say about them.
 */
function candidatesSection(ctx: PageContext, record: RecordView, state: FormState): Safe | '' {
  const candidates = record.candidates;
  if (candidates.length === 0) return '';
  const joinable = candidates.filter((c) => c.joinBlocked === null);
  return html`<h3 id="candidates">Units this record may be</h3>
<p class="hint">Intake did not register this record as a new unit, because it may be ${candidates.length === 1 ? 'the unit below, which is already held' : 'one of the units below, which are already held'}. Compare them, then say whether it is the same unit or a different one. "Differs" marks a fact intake would not join on by itself. A difference in rent alone never stops a join.</p>
<div class="scroll" role="region" aria-labelledby="candidates" tabindex="0"><table aria-labelledby="candidates">
<thead><tr><th scope="col">Unit</th><th scope="col">Why it may be this record</th><th scope="col">${CHECK_LABELS.location}</th><th scope="col">${CHECK_LABELS.bedrooms}</th><th scope="col">${CHECK_LABELS.bathrooms}</th><th scope="col">${CHECK_LABELS.livingArea}</th><th scope="col">Monthly rent</th><th scope="col">If the record is joined to it</th></tr></thead>
<tbody>
${candidates.map((c) => html`<tr>
<th scope="row"><a href="/units/${c.unitId}">${c.addressText}</a> (${shortId(c.unitId)}, ${c.status})</th>
<td>${c.level === 'unit' ? 'One of its sources gives exactly this address.' : c.level === 'direction' ? 'The same address once street directions are left out: the two differ only in their directions (N, S, E or W), one giving a direction the other does not, or opposite ones.' : 'Same street address and ZIP Code. Only one of the two gives a unit number.'}${c.otherAccount ? ' It was entered on this same source by a different account: someone else also says they own or manage this home.' : c.sameSource ? ' It was registered from this same source under another identifier.' : ''}${c.sameSourceOnOffer ? ' This source still shows the unit on offer under another identifier, so the record may be a second unit at the address.' : ''}</td>
<td>${comparedCell(c, 'location')}</td>
<td>${comparedCell(c, 'bedrooms')}</td>
<td>${comparedCell(c, 'bathrooms')}</td>
<td>${comparedCell(c, 'livingArea')}</td>
<td>Unit: ${formatDollars(c.checks.rent.unitCents)}. Record: ${formatDollars(c.checks.rent.recordCents)}.${c.checks.rent.apart ? ` More than ${DEFAULT_MERGE_POLICY.rentNoteTolerance * 100}% apart.` : ''}</td>
<td>${c.status === 'withdrawn'
    ? 'The unit is withdrawn. If this record shows it is on offer again, use "Put the unit back on offer" where it is offered below.'
    : c.joinBlocked !== null
      ? html`<strong>Cannot be joined:</strong> ${c.joinBlocked}`
      : c.changes.length === 0
        ? 'Nothing about the unit changes. The record becomes one more source for it.'
        : `The unit changes: ${c.changes.join('; ')}.`}</td>
</tr>`)}
</tbody>
</table></div>
<form class="decision" method="post" action="/records/${record.id}/same-unit">
<h3>It is the same unit</h3>
<p class="hint">The record is joined to the unit you choose, whatever differs between them, and what differed is kept with the link under your name. The unit is then worked out again from all its sources, as the table says. This cannot be undone from this screen: a wrong answer mixes the facts of two units.</p>
<input type="hidden" name="csrf" value="${ctx.csrfToken}">
${joinable.length === 0
    ? html`<p><strong>Not possible:</strong> none of these units can take the record as things stand. The table says why for each.</p>`
    : html`<fieldset>
<legend>The record is this unit</legend>
${joinable.map((c) => html`<label><input type="radio" name="unit" value="${c.unitId}" required${state.sameUnit === c.unitId || joinable.length === 1 ? html` checked` : ''}> ${c.addressText} (${shortId(c.unitId)})</label>`)}
</fieldset>
${noteField('same-note', 'What shows it is the same unit', state.sameNote ?? '', 'Required. Say what you checked, for example the landlord by phone or the county parcel record, so someone can check it later.')}
<button type="submit">Join record to this unit</button>`}
</form>
<form class="decision" method="post" action="/records/${record.id}/different-unit">
<h3>It is a different unit</h3>
<p class="hint">${candidates.length === 1 ? 'The unit above is' : `All ${candidates.length} units above are`} remembered as not being this record's unit, and intake will not offer ${candidates.length === 1 ? 'it' : 'them'} for this record again. The record then goes through intake and is registered as a unit of its own unless something else stops it. This cannot be undone from this screen: a wrong answer holds one unit twice.</p>
<input type="hidden" name="csrf" value="${ctx.csrfToken}">
${candidates.map((c) => html`<input type="hidden" name="units" value="${c.unitId}">`)}
${noteField('different-note', 'What shows it is a different unit', state.differentNote ?? '', 'Required. Say what you checked, for example the landlord by phone or the county parcel record, so someone can check it later.')}
<button type="submit">${candidates.length === 1 ? 'Record is a different unit' : 'Record is none of these units'}</button>
</form>`;
}

const LOCATION_SOURCES: Readonly<Record<string, string>> = {
  geocoded: 'worked out from the address',
  source_supplied: 'supplied by the source',
  reviewer_placed: 'given by a reviewer',
};

/** For a location that came with the record: what comparing it with the record's address found. */
function locationChecked(unit: Pick<UnitView, 'locationSource' | 'locationCheck'>): string {
  if (unit.locationSource !== 'source_supplied') return '';
  const c = unit.locationCheck;
  if (!c) return '; not checked against the address';
  if (c.basis === 'address') return `; ${c.metersFromAddress} m from where the street data places the address`;
  if (c.basis === 'street' && c.street) return `; the street data could not place the address, and ${c.street.name} is ${c.street.meters} m from the point`;
  return '; unconfirmed: it is in the state the address names, and the street data could confirm nothing more';
}

function placeForm(ctx: PageContext, record: RecordView, draft: PlacementInput | undefined): Safe | '' {
  const blocked = placementBlock(record);
  // Offered only for a record that can be run and has an address with no location of its own, or with one intake put in doubt.
  if (blocked) return '';
  const doubted = record.detail.startsWith(LOCATION_IN_DOUBT);
  return html`<form class="decision" method="post" action="/records/${record.id}/place">
<h3>Give its map location</h3>
<p class="hint">${doubted
    ? 'The map location sent with this record does not agree with its address, and no rule can say which is right. You give the coordinates of the building: the ones the record sent if you have checked they are right, or others. You are shown both points and what the street data has at yours, and you confirm before anything changes. The record then goes through intake with your location.'
    : 'For an address the street data cannot place. You give the coordinates of the building, you are shown what the street data has at that point, and you confirm before anything changes. The record then goes through intake with that location.'}</p>
<input type="hidden" name="csrf" value="${ctx.csrfToken}">
${!ctx.canPlace
      ? html`<p><strong>Not possible:</strong> this screen was started without street data, so a location cannot be checked.</p>`
      : html`<label for="place-lat">Latitude</label>
<p class="hint" id="place-lat-hint">Decimal degrees with at least ${COORDINATE_MIN_DECIMALS} decimal places, for example 40.7756.</p>
<input type="text" id="place-lat" name="lat" required inputmode="decimal" autocomplete="off" value="${draft?.lat ?? ''}" aria-describedby="place-lat-hint">
<label for="place-lon">Longitude</label>
<p class="hint" id="place-lon-hint">Decimal degrees with at least ${COORDINATE_MIN_DECIMALS} decimal places. West of Greenwich is negative, for example -111.8881.</p>
<input type="text" id="place-lon" name="lon" required inputmode="decimal" autocomplete="off" value="${draft?.lon ?? ''}" aria-describedby="place-lon-hint">
${noteField('place-note', 'Where the coordinates came from', draft?.note ?? '', 'Required. Name the source, for example the county assessor parcel map or the landlord by phone, so someone can check it later.')}
<button type="submit">Check this location</button>`}
</form>`;
}

const ZONES: Readonly<Record<PlacementCheck['zone'], string>> = {
  declared_area: 'Inside the declared area.',
  commute_perimeter: 'Outside the declared area, inside the commuting perimeter.',
  outside: 'Outside the commuting perimeter. The unit can be registered, but it will not be matched in this disaster.',
};

/** What the reviewer sees between giving coordinates and the record being run. Nothing has changed yet. */
export function placementPage(ctx: PageContext, record: RecordView, check: PlacementCheck, input: PlacementInput): string {
  const f = check.facts;
  const body = html`
<p>Nothing has changed yet. Compare what the street data has at this point with the address, then confirm or go back.</p>
<dl>
<dt>Address in the record</dt><dd>${check.addressText}</dd>
<dt>Location you gave</dt><dd>${check.location.lat}, ${check.location.lon}</dd>
<dt>Where the coordinates came from</dt><dd>${check.note}</dd>
${check.supplied
    ? html`<dt>Location sent with the record</dt><dd>${check.supplied.location.lat}, ${check.supplied.location.lon} (${Math.round(haversineMeters(check.supplied.location, check.location))} m from the location you gave)</dd>
<dt>Why that location is in doubt</dt><dd>${check.supplied.check.detail}</dd>
<dt>Where the street data places the address</dt><dd>${check.supplied.check.addressLocation
      ? `${check.supplied.check.addressLocation.lat}, ${check.supplied.check.addressLocation.lon} (${Math.round(haversineMeters(check.supplied.check.addressLocation, check.location))} m from the location you gave)`
      : `Nowhere: ${check.geocoderRefusal ?? 'it could not place the address.'}`}</dd>`
    : html`<dt>Why the address was not placed automatically</dt><dd>${check.geocoderRefusal ?? ''}</dd>`}
<dt>State at that point</dt><dd>${f.state ?? 'None'}</dd>
<dt>County at that point</dt><dd>${f.county ?? 'None found'}</dd>
<dt>Named streets within ${NEARBY_STREET_METERS} meters</dt><dd>${!f.streetDataLoaded
    ? 'Not known: street data for this state is not loaded.'
    : f.streetsNearby.length === 0
      ? 'None. The point is not near any named road in the street data.'
      : f.streetsNearby.map((r) => `${r.name} (${r.meters} m)`).join(', ')}</dd>
<dt>The street the address names</dt><dd>${!f.typedStreetName
    ? 'No street name could be read from the address.'
    : !f.streetDataLoaded
      ? `"${f.typedStreetName}". Not known whether it is near: street data for this state is not loaded.`
      : f.typedStreet
        ? `"${f.typedStreetName}": ${f.typedStreet.name} is ${f.typedStreet.meters} meters from the point.`
        : `"${f.typedStreetName}": no road with that name is within ${TYPED_STREET_SEARCH_METERS} meters of the point in the street data. That is expected when the street is missing from the data, and it is also what a wrong point looks like.`}</dd>
<dt>The disaster's areas</dt><dd>${ZONES[check.zone]}</dd>
<dt>Street data</dt><dd>${f.data}</dd>
</dl>
<form class="decision" method="post" action="/records/${record.id}/place">
<h2>Confirm the location</h2>
<p class="hint">The record goes through intake with this location, and the unit will show that ${ctx.actor} placed it by hand. Intake can still reject it. This cannot be undone from this screen.</p>
<input type="hidden" name="csrf" value="${ctx.csrfToken}">
<input type="hidden" name="lat" value="${input.lat}">
<input type="hidden" name="lon" value="${input.lon}">
<input type="hidden" name="note" value="${input.note}">
<input type="hidden" name="confirm" value="yes">
<button type="submit">Use this location</button>
</form>
<p><a href="/records/${record.id}">Go back without changing anything</a></p>`;
  return layout(ctx, 'Check the location', body);
}

/** Offered only for a new unit held back because no reviewer has vouched for the account that sent it. */
function vouchForm(ctx: PageContext, record: RecordView, draft: string): Safe | '' {
  if (!record.accountWaits) return '';
  const blocked = retryBlock(record);
  return html`<form class="decision" method="post" action="/records/${record.id}/vouch">
<h3>Vouch for the account that sent it</h3>
<p class="hint">This source holds back a new account's units until a reviewer vouches for the account. Vouch only if you are satisfied the person may let this unit, for example after speaking to them or checking a record of ownership. The vouch stands for every unit this account offers later, and cannot be taken back from this screen. Other units of this account already waiting are not run by this: run each again.</p>
<input type="hidden" name="csrf" value="${ctx.csrfToken}">
${blocked
    ? html`<p><strong>Not possible:</strong> ${blocked}</p>`
    : html`${noteField('vouch-note', 'What satisfied you', draft, 'Required. Say what you checked and how, so someone can check it later.')}
<button type="submit">Vouch and run the record</button>`}
</form>`;
}

/** Offered only for a record intake set aside as older than one already received. */
function lateForm(ctx: PageContext, record: RecordView, draft: string): Safe | '' {
  if (!record.outOfOrder) return '';
  const blocked = lateBlock(record);
  return html`<form class="decision" method="post" action="/records/${record.id}/apply-late">
<h3>Apply it all the same</h3>
<p class="hint">The source changed this record earlier than one already received, and it says something that was not received before. Compare it with the other records under the same identifier, listed below. Apply it only if it is the true latest word of the source, for example a correction the source stamped with an old time. It then goes through intake unchanged and what it says replaces what the later record said. This cannot be undone from this screen. If the later record is right, close this one instead.</p>
<input type="hidden" name="csrf" value="${ctx.csrfToken}">
${blocked
    ? html`<p><strong>Not possible:</strong> ${blocked}</p>`
    : html`${noteField('late-note', 'Why this record should stand over the later one', draft, 'Required. Say who or what told you, for example the source by phone, so someone can check it later.')}
<button type="submit">Apply this record</button>`}
</form>`;
}

export function recordPage(ctx: PageContext, record: RecordView, state: FormState = {}): string {
  const blocked = retryBlock(record);
  const canDecide = record.outcome === 'rejected' && !record.decision;
  const message = state.error ? { kind: 'alert' as const, text: state.error } : notice(state.done);
  const body = html`
<dl>
<dt>Outcome</dt><dd>${record.outcome}</dd>
<dt>Intake's account</dt><dd>${record.detail}</dd>
<dt>Received</dt><dd>${formatTime(record.receivedAt)}</dd>
<dt>Source changed it</dt><dd>${record.sourceModifiedAt ? formatTime(record.sourceModifiedAt) : 'Not said, or not believed'}${record.outOfOrder ? ' (earlier than a record already received)' : ''}</dd>
<dt>Source</dt><dd>${record.sourceName}</dd>
<dt>Source's identifier</dt><dd>${record.sourceRef ?? 'Not known: the record could not be read'}</dd>
<dt>Format</dt><dd>${record.format}</dd>
<dt>Unit</dt><dd>${record.unitId ? html`<a href="/units/${record.unitId}">View unit</a>` : 'None'}</dd>
<dt>Contents kept until</dt><dd>${record.purged ? 'Already removed' : record.purgeAfter ? formatTime(record.purgeAfter) : 'No limit set for this source'}</dd>
</dl>

${record.decision
    ? html`<h2 id="decided">Decision</h2>${decisionsTable([record.decision], 'decided')}`
    : ''}

${canDecide
    ? html`<h2>Decide this record</h2>
<form class="decision" method="post" action="/records/${record.id}/retry">
<h3>Run it through intake again</h3>
<p class="hint">The record goes through unchanged, under the rules and data in place now. Use this when what stopped it has changed, for example rent data or street data has been loaded, or the unit is available again.</p>
<input type="hidden" name="csrf" value="${ctx.csrfToken}">
${blocked ? html`<p><strong>Not possible:</strong> ${blocked}</p>` : html`<button type="submit">Run again</button>`}
</form>
<form class="decision" method="post" action="/records/${record.id}/close">
<h3>Close it</h3>
<p class="hint">Nothing changes. The record leaves the queue and your reason is kept with it.</p>
<input type="hidden" name="csrf" value="${ctx.csrfToken}">
${noteField('close-note', 'Why nothing more is needed', state.note ?? '')}
<button type="submit">Close record</button>
</form>
${vouchForm(ctx, record, state.vouchNote ?? '')}
${lateForm(ctx, record, state.lateNote ?? '')}
${candidatesSection(ctx, record, state)}
${placeForm(ctx, record, state.place)}
${relistForm(ctx, record, state.relistNote ?? '')}`
    : ''}

<h2>What the source sent</h2>
${record.purged
    ? html`<p class="empty">The contents were removed when the source's retention period ran out.</p>`
    : html`<pre tabindex="0" role="region" aria-label="Record contents">${JSON.stringify(record.payload, null, 2)}</pre>`}

<h2 id="same">Other records from this source under the same identifier</h2>
${record.sameRef.length === 0
    ? html`<p class="empty">None.</p>`
    : html`<div class="scroll" role="region" aria-labelledby="same" tabindex="0"><table aria-labelledby="same">
<thead><tr><th scope="col">Received</th><th scope="col">Arrived</th><th scope="col">Source changed it</th><th scope="col">Outcome</th><th scope="col">Intake's account</th></tr></thead>
<tbody>
${record.sameRef.map((o) => html`<tr><td><a href="/records/${o.id}">${formatTime(o.receivedAt)}</a></td><td>${o.later ? 'After this one' : 'Before this one'}</td><td>${o.sourceModifiedAt ? formatTime(o.sourceModifiedAt) : 'Not said'}${o.outOfOrder ? ' (set aside as older)' : ''}</td><td>${o.outcome}</td><td>${o.detail}</td></tr>`)}
</tbody>
</table></div>`}`;
  return layout(ctx, record.outcome === 'rejected' ? 'Rejected record' : 'Record', body, message);
}

/** The same dwelling as another unit: what it was merged with, and the form to merge it. */
function mergeSection(ctx: PageContext, unit: UnitView, state: FormState): Safe {
  const history = html`${unit.mergedInto ? html`<p class="info">This unit was merged into <a href="/units/${unit.mergedInto}">another unit</a>, the same dwelling, and withdrawn.</p>` : ''}
${unit.mergedFrom.length ? html`<p>Merged into this unit: ${unit.mergedFrom.map((id, i) => html`${i ? ', ' : ''}<a href="/units/${id}">unit ${id.slice(0, 8)}</a>`)}.</p>` : ''}`;
  if (unit.status !== 'available' && unit.status !== 'paused') return html`<h2>Same dwelling as another unit</h2>${history}<p><strong>Not possible to merge:</strong> the unit is ${unit.status}.</p>`;
  const typed = state.mergeInto && !unit.keptApartFrom.some((u) => u.id === state.mergeInto) ? state.mergeInto : '';
  return html`<h2>Same dwelling as another unit</h2>
${history}
<form class="decision" method="post" action="/units/${unit.id}/merge">
<h3>Merge this unit into another</h3>
<p class="hint">Use this when this unit and another are one dwelling, for example after a record was wrongly said to be a different unit. Every record of this unit is joined to the other unit on your word, this unit is withdrawn, and any "different unit" decision between them is taken back. The other unit keeps its own address and map location. All or nothing: if any record cannot be joined, nothing changes. It cannot be undone from this screen, though a record can be separated again afterwards.</p>
<input type="hidden" name="csrf" value="${ctx.csrfToken}">
<fieldset>
<legend>Merge into</legend>
${unit.keptApartFrom.length
    ? unit.keptApartFrom.map((u) => html`<label><input type="radio" name="into" value="${u.id}"${state.mergeInto === u.id ? html` checked` : ''}> <a href="/units/${u.id}">${u.addressText}</a> (${u.status}), which a reviewer said a record of this unit is not</label>`)
    : html`<p class="hint">No reviewer has said a record of this unit is a different unit. Give the other unit's id.</p>`}
<label for="merge-into-id">Or another unit's id</label>
<input type="text" id="merge-into-id" name="intoId" value="${typed}" autocomplete="off">
</fieldset>
${noteField('merge-note', 'What shows they are one dwelling', state.mergeNote ?? '', 'Required. Say what you checked, for example the landlord by phone or the county parcel record, so someone can check it later.')}
<button type="submit">Merge into the unit chosen</button>
</form>`;
}

export function unitPage(ctx: PageContext, unit: UnitView, state: FormState & { fit?: string } = {}): string {
  const message = state.error ? { kind: 'alert' as const, text: state.error } : notice(state.done);
  /** Which source a value was taken from, after the value. Nothing for a value no source states. */
  const from = (field: string): Safe | '' => {
    const o = unit.origins[field];
    if (!o) return '';
    return o.rawRecordId
      ? html` <span class="hint">from ${o.sourceName} (${o.sourceRef}), <a href="/records/${o.rawRecordId}">record received ${formatTime(o.at)}</a></span>`
      : html` <span class="hint">from ${o.sourceName} (${o.sourceRef}), ${formatTime(o.at)}</span>`;
  };
  const rentsApart = unit.links.some((l) => l.offered && l.rentApart);
  const separable = unit.links.filter((l) => !l.registered);
  const choices = (['direct_lease', 'rental_assistance_referral'] as const).filter((fit) => fit !== unit.programFit);
  const body = html`
<dl>
<dt>Address</dt><dd>${unit.addressText}${from('addressText')}</dd>
<dt>Status</dt><dd>${unit.status}${unit.status === 'withdrawn'
    ? '. It can be put back on offer from a rejected record that offers it again, listed below.'
    : unit.status === 'paused'
      ? '. A source has said it is gone, so it is not matched until its owner or manager confirms it is still vacant, or a reviewer restores it below.'
      : ''}</dd>
${unit.unansweredGoneAt
    ? html`<dt>Said gone, not yet answered</dt><dd>${formatTime(unit.unansweredGoneAt)}${unit.status === 'held' || unit.status === 'leased' ? `. The unit is ${unit.status}, so nothing changed then. If it comes back on offer it will be paused until its owner or manager confirms it is still vacant.` : ''}</dd>`
    : ''}
<dt>Program fit</dt><dd>${FIT_LABELS[unit.programFit]}${unit.programFitReviewed ? ' (set in review)' : unit.programFit === 'undetermined' ? '' : ' (from the stated use)'}</dd>
<dt>Stated use</dt><dd>${useLabel(unit.propertyUse)}${from('propertyUse')}</dd>
<dt>Bedrooms</dt><dd>${unit.bedrooms}${from('bedrooms')}</dd>
<dt>Monthly rent</dt><dd>${formatDollars(unit.monthlyRentCents)}${from('monthlyRentCents')}</dd>
<dt>Rent limit</dt><dd>${formatDollars(unit.fmrCents)}${unit.fmrArea ? ` (${unit.fmrArea.name}, FY ${unit.fmrArea.fiscalYear})` : ' (rent area not recorded)'}</dd>
<dt>Map location</dt><dd>${unit.location.lat.toFixed(5)}, ${unit.location.lon.toFixed(5)} (${LOCATION_SOURCES[unit.locationSource] ?? unit.locationSource}${locationChecked(unit)})</dd>
<dt>Vacancy last confirmed</dt><dd>${unit.lastConfirmedAt ? formatTime(unit.lastConfirmedAt) : 'Never'}</dd>
<dt>Registered from</dt><dd>${unit.sourceName} (${unit.sourceRef})</dd>
<dt>Registered</dt><dd>${formatTime(unit.registeredAt)}</dd>
<dt>Contact</dt><dd>${unit.landlord ? [unit.landlord.displayName, unit.landlord.email, unit.landlord.phone].filter(Boolean).join(', ') : 'None on file'}${unit.landlord ? from('landlordId') : ''}</dd>
</dl>

<h2 id="unit-sources">Sources that carry this unit</h2>
<p class="hint">Each value of the unit is taken from one source. For rent and the other terms of the offer the order is owner or manager entry, manager's software, MLS feed, rental-data API. For bedrooms and what the unit physically is, the MLS feed comes first. A source that has said the unit is gone decides nothing.</p>
${unit.links.length === 0
    ? html`<p class="empty">None recorded.</p>`
    : html`<div class="scroll" role="region" aria-labelledby="unit-sources" tabindex="0"><table aria-labelledby="unit-sources">
<thead><tr><th scope="col">Source</th><th scope="col">Kind</th><th scope="col">Its latest word</th><th scope="col">Bedrooms</th><th scope="col">Rent</th><th scope="col">Bathrooms</th><th scope="col">Living area</th><th scope="col">Said in</th><th scope="col">First seen</th><th scope="col">Last offered</th><th scope="col">Last said gone</th></tr></thead>
<tbody>
${unit.links.map((l) => html`<tr><td>${l.sourceName} (${l.sourceRef})${l.registered ? ', registered the unit' : ''}</td><td>${CLASS_LABELS[l.sourceClass]}</td><td>${l.offered ? 'Offers the unit' : 'Says it is gone'}</td>${l.stated
    ? html`<td>${l.stated.bedrooms}</td><td>${formatDollars(l.stated.monthlyRentCents)}${l.rentApart ? ' (differs)' : ''}</td><td>${l.stated.bathrooms ?? 'Not stated'}</td><td>${l.stated.livingAreaSqft === null ? 'Not stated' : `${l.stated.livingAreaSqft} sq ft`}</td>`
    : html`<td colspan="4">Not kept: joined before each source's values were kept. It decides nothing until it sends the record again.</td>`}<td>${l.statedAt === null ? 'Not kept' : l.statedRecordId ? html`<a href="/records/${l.statedRecordId}">record received ${formatTime(l.statedAt)}</a>` : formatTime(l.statedAt)}</td><td>${formatTime(l.firstSeenAt)}</td><td>${formatTime(l.lastSeenActiveAt)}</td><td>${l.lastSaidGoneAt ? formatTime(l.lastSaidGoneAt) : 'Never'}</td></tr>`)}
</tbody>
</table></div>`}
${rentsApart ? html`<p><strong>The sources do not agree on the rent.</strong> A rent marked "differs" is more than ${DEFAULT_MERGE_POLICY.rentNoteTolerance * 100}% from the unit's rent of ${formatDollars(unit.monthlyRentCents)}. The unit's rent is the one from the source that ranks first.</p>` : ''}

${separable.length === 0
    ? ''
    : html`<form class="decision" method="post" action="/units/${unit.id}/separate">
<h3>Take a record off this unit</h3>
<p class="hint">Use this when a record in the table above is a different unit and was joined to this one by mistake. The unit is worked out again from the records that are left, and what only the separated record said goes with it. The separated record is then run through intake as a unit of its own, and is never joined to this unit again. The record the unit was registered from cannot be taken off: if that is the one that does not belong, take off the others. A vacancy confirmation that came through the separated record is not taken back. Nothing is done if the unit is held, leased or withdrawn and taking the record off would change it.</p>
<input type="hidden" name="csrf" value="${ctx.csrfToken}">
<fieldset>
<legend>The record that is a different unit</legend>
${separable.map((l) => html`<label><input type="radio" name="link" value="${linkValue(l)}" required${state.separateLink === linkValue(l) || separable.length === 1 ? html` checked` : ''}> ${l.sourceName} (${l.sourceRef})</label>`)}
</fieldset>
${noteField('separate-note', 'What shows it is a different unit', state.separateNote ?? '', 'Required. Say what you checked, for example the landlord by phone or the county parcel record, so someone can check it later.')}
<button type="submit">Take record off unit</button>
</form>`}

${unit.status === 'paused'
    ? html`<h2>Paused</h2>
<form class="decision" method="post" action="/units/${unit.id}/restore">
<h3>Put the unit back on offer</h3>
<p class="hint">Use this only when you have reason to believe the source that said the unit is gone is wrong about it, for example the landlord told you by phone that it is still vacant. The table above shows which source said so and when. Restoring is not the landlord confirming the unit is vacant: the unit is matched only once its vacancy confirmation is recent enough. If a source says the unit is gone again, it is paused again.</p>
<input type="hidden" name="csrf" value="${ctx.csrfToken}">
${noteField('restore-note', 'What shows the unit is still on offer', state.restoreNote ?? '', 'Required. Say who or what told you, so someone can check it later.')}
<button type="submit">Restore unit</button>
</form>`
    : ''}

${mergeSection(ctx, unit, state)}

<h2>Program fit</h2>
<p class="hint">FEMA policy limits Direct Lease to property not typically available to the general public, such as corporate apartments, vacation rentals and second homes (IAPPG v1.1 Amended, Ch. 3 V.H). This system treats an ordinary rental as a Rental Assistance referral. FEMA has not confirmed that reading.</p>
${unit.status !== 'available'
    ? html`<p><strong>Not possible:</strong> the unit is ${unit.status}. Program fit can only be set while a unit is available.</p>`
    : html`<form class="decision" method="post" action="/units/${unit.id}/program-fit">
<h3>${unit.programFit === 'undetermined' ? 'Set the program fit' : 'Change the program fit'}</h3>
<p class="hint">After this, a record from the source no longer changes the program fit of this unit.</p>
<input type="hidden" name="csrf" value="${ctx.csrfToken}">
<fieldset>
<legend>This unit fits</legend>
${choices.map((fit) => html`<label><input type="radio" name="fit" value="${fit}" required${state.fit === fit || choices.length === 1 ? html` checked` : ''}> ${FIT_LABELS[fit]}</label>`)}
</fieldset>
${noteField('fit-note', 'What this rests on', state.note ?? '')}
<button type="submit">Set program fit</button>
</form>`}

<h2 id="unit-decisions">Decisions about this unit</h2>
${unit.decisions.length === 0 ? html`<p class="empty">None.</p>` : decisionsTable(unit.decisions, 'unit-decisions')}

<h2 id="unit-status">Status history</h2>
${unit.statusChanges.length === 0
    ? html`<p class="empty">The status has not changed since the unit was registered.</p>`
    : html`<div class="scroll" role="region" aria-labelledby="unit-status" tabindex="0"><table aria-labelledby="unit-status">
<thead><tr><th scope="col">When</th><th scope="col">Who</th><th scope="col">Change</th><th scope="col">Reason</th></tr></thead>
<tbody>
${unit.statusChanges.map((c) => html`<tr><td>${formatTime(c.at)}</td><td>${c.actor}</td><td>${c.from ? `${c.from} to ${c.to}` : c.to}</td><td>${c.reason}</td></tr>`)}
</tbody>
</table></div>`}

<h2 id="unit-records">Records received about this unit</h2>
${unit.records.length === 0
    ? html`<p class="empty">None. The unit was not registered through intake.</p>`
    : html`<div class="scroll" role="region" aria-labelledby="unit-records" tabindex="0"><table aria-labelledby="unit-records">
<thead><tr><th scope="col">Received</th><th scope="col">Source</th><th scope="col">Outcome</th><th scope="col">Intake's account</th></tr></thead>
<tbody>
${unit.records.map((r) => html`<tr><td><a href="/records/${r.id}">${formatTime(r.receivedAt)}</a></td><td>${r.sourceName}</td><td>${r.outcome}</td><td>${r.detail}</td></tr>`)}
</tbody>
</table></div>`}`;
  return layout(ctx, 'Unit', body, message);
}

export function messagePage(ctx: PageContext, title: string, text: string): string {
  const back = ctx.roles.includes('reviewer') ? html`<a href="/">Back to what is waiting for review</a>` : html`<a href="/placements">Back to placements</a>`;
  return layout(ctx, title, html`<p>${text}</p><p>${back}</p>`);
}

/** Pages for someone who is not signed in. They show nothing about the disaster or what is in it. */
function publicLayout(title: string, body: Safe, message?: { kind: 'done' | 'alert' | 'info'; text: string }): string {
  return html`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} | Housing review</title>
<link rel="stylesheet" href="/style.css">
</head>
<body>
<a class="skip" href="#main">Skip to main content</a>
<header>
<p class="notice">${siteNotice().text}${siteNotice().link ? html` <a href="${siteNotice().link!.href}">${siteNotice().link!.label}</a>` : ''}</p>
<div class="top">
<p class="title">Housing review</p>
</div>
</header>
<main id="main">
${message ? html`<div class="${message.kind}" role="${message.kind === 'alert' ? 'alert' : 'status'}"><p>${message.text}</p></div>` : ''}
<h1>${title}</h1>
${body}
</main>
</body>
</html>
`.value;
}

/** Why someone is being shown the sign-in page. Chosen by key, so nothing from the address bar reaches the page. */
export const SIGN_IN_NOTICES = {
  'signed-out': 'You have signed out of this screen.',
  idle: 'You were signed out because the screen had not been used for a while. Anything you had typed and not sent was not saved.',
  expired: 'You were signed out because it has been too long since you last proved who you are.',
  revoked: 'Your access to this disaster has been taken away. If that is a mistake, ask an administrator.',
} as const;
export type SignInNoticeKey = keyof typeof SIGN_IN_NOTICES;

export function signInPage(reason?: SignInNoticeKey): string {
  const body = html`
<p>This screen is for staff who have been given access to this disaster. You sign in through your organization's identity provider. This screen never asks for a password and never sees one.</p>
<p><a class="action" href="/sign-in/start">Sign in</a></p>`;
  return publicLayout('Sign in', body, reason ? { kind: reason === 'signed-out' ? 'done' : 'info', text: SIGN_IN_NOTICES[reason] } : undefined);
}

/** For someone the identity provider vouches for, but whom no administrator has given access. */
export function noAccessPage(who: { issuer: string; subject: string }): string {
  const body = html`
<p>You proved who you are, but no one has given you access to this disaster on this screen. Nothing was changed, and the attempt has been recorded.</p>
<p>If you should have access, give an administrator these two values. They identify you to this screen.</p>
<dl>
<dt>Identity provider</dt><dd>${who.issuer}</dd>
<dt>Your identifier there</dt><dd>${who.subject}</dd>
</dl>
<p><a href="/sign-in">Back to sign-in</a></p>`;
  return publicLayout('No access', body);
}

export function publicMessagePage(title: string, text: string): string {
  return publicLayout(title, html`<p>${text}</p><p><a href="/sign-in">Go to sign-in</a></p>`);
}
