import { gallery, photoPicker, thumb } from '../../ui/photos.js';
import { shell } from '../../ui/shell.js';
import { ACCESSIBILITY_FEATURES } from '../../domain/types.js';
import { FURNISHED_LEVELS, PROPERTY_TYPES, UTILITIES } from '../../domain/details.js';
import { PET_TYPES } from '../../domain/types.js';
import { CONTACT_CHANNELS } from '../../intake/canonical.js';
import { html, type Safe } from '../../review/screen/html.js';
import { formatDollars, formatTime } from '../../review/screen/pages.js';
import {
  ATTESTATION, CHANNEL_LABELS, FEATURE_LABELS, FURNISHED_LABELS, PET_LABELS, STATE_CODES, TYPE_LABELS, USE_CHOICES, UTILITY_LABELS,
  type FormErrors, type OwnerFormValues,
  MAX_PHOTOS,
} from '../form.js';
import { COLUMNS, MAX_ROWS } from '../spreadsheet.js';
import type { OwnerStatus, OwnerUnit, SheetResult } from '../units.js';
import type { SheetProblem } from '../spreadsheet.js';

/**
 * The pages of the owner screen. Pure functions from data to text.
 *
 * Written for a property owner or manager who has never dealt with FEMA, on a
 * phone as often as not. Nothing internal is shown: no reasons intake gave,
 * no values other sources gave, nothing about any household.
 */

export interface OwnerPageContext {
  disaster: { declarationNumber: string; name: string };
  /** The signed-in account's identifier at the identity provider: only to show which demo seat is in use. Never shown. */
  subject?: string;
  /** Sent back with every form, so another site cannot submit one. */
  csrfToken: string;
}

export const STATUS_TEXT: Readonly<Record<OwnerStatus, { label: string; explain: string }>> = {
  on_offer: { label: 'On offer', explain: 'FEMA may offer this unit to a household. You will be contacted before anyone moves in.' },
  confirm: { label: 'Please confirm it is still available', explain: 'FEMA offers a unit only when its owner has said recently that it is still available. Use "Still available" below if it is.' },
  paused: { label: 'Paused: please confirm', explain: 'Another listing of this unit says it is no longer available, so FEMA is not offering it. If it is still available, use "Still available" below.' },
  set_aside: { label: 'Set aside by FEMA', explain: 'FEMA is holding this unit for a household. You may be contacted about it. Please do not let it to anyone else meanwhile.' },
  leased: { label: 'Leased through FEMA', explain: 'This unit is leased through FEMA.' },
  withdrawn: { label: 'Withdrawn', explain: 'This unit is not offered. To offer it again, add it as a new unit.' },
  checking: { label: 'Being checked', explain: 'FEMA staff need to look at this unit before it can be offered. You do not need to do anything. You may be contacted.' },
  not_direct_lease: {
    label: 'Not offered under Direct Lease',
    explain: 'FEMA\'s Direct Lease program uses property not usually available to the general public, such as vacation rentals, corporate housing and second homes. This unit is not offered under it.',
  },
};

/** Messages shown after an action. Chosen by key, so nothing from the address bar reaches the page. */
export const OWNER_NOTICES = {
  offered: 'Thank you. Your unit has been received.',
  saved: 'Your changes have been received.',
  unchanged: 'Nothing had changed, so nothing was updated.',
  confirmed: 'Thank you. FEMA has your confirmation that the unit is still available.',
  withdrawn: 'The unit has been withdrawn.',
  waiting: 'What you sent has been received. FEMA staff need to look at it before it is used. You do not need to do anything.',
} as const;
export type OwnerNoticeKey = keyof typeof OWNER_NOTICES;

export const OWNER_SIGN_IN_NOTICES = {
  'signed-out': 'You have signed out.',
  idle: 'You were signed out because the page had not been used for a while. Anything you had typed and not sent was not saved.',
  expired: 'You were signed out because it has been too long since you last signed in.',
} as const;
export type OwnerSignInNoticeKey = keyof typeof OWNER_SIGN_IN_NOTICES;

type Message = { kind: 'done' | 'alert' | 'info'; text: string };

const OWNER_TABS = [{ href: '/', label: 'Your units' }, { href: '/units/new', label: 'Offer a unit' }, { href: '/upload', label: 'Send a spreadsheet' }] as const;
const OWNER_TAB_OF: Readonly<Record<string, string>> = { 'Your units': '/', 'Offer a unit': '/units/new', 'Send a spreadsheet': '/upload' };

/** A page for someone not signed in (src/ui/shell.ts). */
function frame(title: string, body: Safe, message?: Message): string {
  return shell({ title, screen: 'Owner screen', ...(message ? { message } : {}), body });
}

export function ownerLayout(ctx: OwnerPageContext, title: string, body: Safe, message?: Message): string {
  return shell({
    title, screen: 'Owner screen', place: ctx.disaster.name, tabs: OWNER_TABS, ...(OWNER_TAB_OF[title] ? { here: OWNER_TAB_OF[title] } : {}),
    person: { name: 'Signed in', role: 'Owner or property manager', csrfToken: ctx.csrfToken, ...(ctx.subject ? { subject: ctx.subject } : {}) },
    ...(message ? { message } : {}), body,
  });
}

function publicFrame(title: string, body: Safe, message?: Message): string {
  return frame(title, body, message);
}

export function ownerSignInPage(disaster: { declarationNumber: string; name: string }, reason?: OwnerSignInNoticeKey): string {
  const body = html`
<p>If you own or manage a vacation rental, corporate housing or a second home in the area of disaster ${disaster.declarationNumber} (${disaster.name}), you can offer it here for FEMA to lease for people whose homes were damaged.</p>
<p>You sign in through an identity provider. This site never asks for a password and never sees one.</p>
<p><a class="action" href="/sign-in/start">Sign in</a></p>`;
  return publicFrame('Sign in', body, reason ? { kind: reason === 'signed-out' ? 'done' : 'info', text: OWNER_SIGN_IN_NOTICES[reason] } : undefined);
}

/**
 * The page a vacancy request's link opens. Needs no sign-in: the person asked
 * may be a listing agent with no account. Shows only the address. The form
 * token is worked out from the link's own token.
 */
export function answerPage(address: string, formToken: string, error?: string): string {
  const body = html`
<p>FEMA offers a unit to a household only when its owner or manager has said recently that it is still available.</p>
<p>Is <strong>${address}</strong> still available to lease?</p>
<form class="decision" method="post" novalidate>
<input type="hidden" name="csrf" value="${formToken}">
<fieldset>
<legend>Your answer</legend>
<label><input type="radio" name="answer" value="yes" required> Yes, it is still available</label>
<label><input type="radio" name="answer" value="no" required> No, it is no longer available</label>
</fieldset>
<button type="submit">Send answer</button>
</form>
<p class="hint">"No" takes the unit off FEMA's list. To offer it again later, sign in and offer it as a new unit.</p>`;
  return publicFrame('Is your unit still available?', body, error ? { kind: 'alert', text: error } : undefined);
}

export function answerDonePage(stillVacant: boolean): string {
  return publicFrame('Thank you', html`<p>${stillVacant
    ? 'FEMA has your answer that the unit is still available.'
    : 'FEMA has your answer that the unit is no longer available. It has been taken off FEMA\'s list.'}</p>`);
}

export function answerClosedPage(text: string): string {
  return publicFrame('Nothing to answer', html`<p>${text}</p>`);
}

export function ownerPublicMessage(title: string, text: string): string {
  return publicFrame(title, html`<p>${text}</p><p><a href="/sign-in">Go to sign-in</a></p>`);
}

export function ownerMessage(ctx: OwnerPageContext, title: string, text: string): string {
  return ownerLayout(ctx, title, html`<p>${text}</p><p><a href="/">Back to your units</a></p>`);
}

const unitHref = (submissionId: string) => `/units/${encodeURIComponent(submissionId)}`;

/** The colour of each standing, as a dot beside its words. */
const STATUS_TONE: Readonly<Record<OwnerStatus, string>> = {
  on_offer: 's-good', confirm: 's-fair', paused: 's-fair', set_aside: 's-held', leased: 's-leased', withdrawn: 's-gone', checking: 's-fair', not_direct_lease: 's-gone',
};

export function ownerHomePage(ctx: OwnerPageContext, units: readonly OwnerUnit[], notice: OwnerNoticeKey | undefined, account: { accountId: string; limit: number }): string {
  const list = units.length === 0
    ? html`<p class="empty">You have not offered any units yet.</p>`
    : html`<div class="scroll" role="region" aria-labelledby="units-caption" tabindex="0"><table class="stack">
<caption id="units-caption">Units you have offered, most recent first</caption>
<thead><tr><th scope="col">Address</th><th scope="col">Where it stands</th><th scope="col">Last sent</th></tr></thead>
<tbody>${units.map((u) => html`<tr>
<td><div class="home">${thumb(u.photos)}<div><a href="${unitHref(u.submissionId)}">${u.address ?? 'Address no longer readable'}</a></div></div></td>
<td><span class="status ${STATUS_TONE[u.status]}">${STATUS_TEXT[u.status].label}</span>${u.changeWaiting ? html`<br><span class="hint">Your latest change is being checked.</span>` : ''}${u.changeTurnedDown ? html`<br><span class="hint">Your latest change was not applied.</span>` : ''}</td>
<td>${formatTime(u.lastSentAt)}</td>
</tr>`)}</tbody>
</table></div>`;
  const open = units.filter((u) => u.status !== 'withdrawn').length;
  const body = html`
<div class="toolbar"><a class="action" href="/units/new">Offer a unit</a> <a href="/upload">or send a spreadsheet of many</a></div>
${list}
<p class="hint">You offer ${open} of the ${account.limit} units your account may offer. Your account number is <strong>${account.accountId}</strong>: give it to FEMA if you manage more units than that.</p>`;
  return ownerLayout(ctx, 'Your units', body, notice ? { kind: 'done', text: OWNER_NOTICES[notice] } : undefined);
}

export function ownerUnitPage(ctx: OwnerPageContext, unit: OwnerUnit, values: OwnerFormValues | null, state: { notice?: OwnerNoticeKey; error?: string; reason?: string } = {}): string {
  const status = STATUS_TEXT[unit.status];
  const open = unit.status !== 'withdrawn';
  const fact = (label: string, value: string | Safe) => html`<dt>${label}</dt><dd>${value === '' ? html`<span class="empty">Not given</span>` : value}</dd>`;
  const details = values
    ? html`<dl>
${fact('How the property is used', USE_CHOICES.find((c) => c.value === values.use)?.label ?? values.use)}
${fact('Bedrooms', values.bedrooms === '0' ? '0 (studio)' : values.bedrooms)}
${fact('Bathrooms', values.bathrooms)}
${fact('Monthly rent', values.rent ? formatDollars(Math.round(Number(values.rent) * 100)) : '')}
${fact('Available from', values.availableFrom)}
${fact('Shortest lease', values.minLease ? `${values.minLease} months` : '')}
${fact('Pets accepted', values.pets.map((p) => PET_LABELS[p as keyof typeof PET_LABELS] ?? p).join(', ') || 'None')}
${fact('Accessibility', ACCESSIBILITY_FEATURES.filter((f) => values.access[f] === 'yes').map((f) => FEATURE_LABELS[f]).join('; ') || 'None said')}
${fact('Contact', `${values.contactName}, by ${CHANNEL_LABELS[values.channel as keyof typeof CHANNEL_LABELS] ?? values.channel}`)}
</dl>`
    : html`<p class="empty">What you entered for this unit can no longer be read.</p>`;
  const message: Message | undefined = state.error ? { kind: 'alert', text: state.error } : state.notice ? { kind: 'done', text: OWNER_NOTICES[state.notice] } : undefined;
  const confirmable = open && unit.status !== 'leased' && unit.status !== 'set_aside';
  const body = html`
<p class="${unit.status === 'confirm' || unit.status === 'paused' ? 'info' : 'status-note info'}"><strong>${status.label}.</strong> ${status.explain}</p>
${values ? gallery(values.photos) : ''}
${unit.changeWaiting ? html`<p class="info">Your latest change is being checked by FEMA staff before it is used. Until then, FEMA uses what you sent before it.</p>` : ''}
${unit.changeTurnedDown ? html`<p class="info">FEMA staff looked at your latest change and did not apply it. FEMA still uses what you sent before it, not the details shown below. If the change matters, for example to the rent of a unit set aside for a household, contact FEMA before sending it again.</p>` : ''}
<p>Last sent ${formatTime(unit.lastSentAt)}.${unit.lastConfirmedAt ? html` Last confirmed available ${formatTime(unit.lastConfirmedAt)}.` : ''}</p>
<h2>What you entered</h2>
${details}
${confirmable ? html`
<form class="decision" method="post" action="${unitHref(unit.submissionId)}/confirm">
<h3>Still available?</h3>
<p class="hint">Use this whenever FEMA asks, or whenever the unit is still free to let. It sends nothing else.</p>
<input type="hidden" name="csrf" value="${ctx.csrfToken}">
<button type="submit">Still available</button>
</form>` : ''}
${open ? html`<p><a class="action" href="${unitHref(unit.submissionId)}/change">Change details</a></p>
${unit.status === 'set_aside' || unit.status === 'leased' ? html`<p class="hint">This unit is ${unit.status === 'leased' ? 'leased' : 'set aside for a household'}. A change you send now is checked by FEMA staff before it is used.</p>` : ''}
<form class="decision" method="post" action="${unitHref(unit.submissionId)}/withdraw">
<h3>Withdraw this unit</h3>
${unit.status === 'set_aside' ? html`<p class="hint">FEMA is holding this unit for a household. Withdrawing it ends that.</p>` : ''}
<input type="hidden" name="csrf" value="${ctx.csrfToken}">
<label for="reason">Why, if you want to say (optional)</label>
<textarea id="reason" name="reason" maxlength="500">${state.reason ?? ''}</textarea>
<fieldset><legend class="sr">Confirm</legend>
<label><input type="checkbox" name="sure" value="yes"> I want to withdraw this unit</label>
</fieldset>
<button type="submit">Withdraw</button>
</form>` : ''}
<p><a href="/">Back to your units</a></p>`;
  return ownerLayout(ctx, unit.address ?? 'Your unit', body, message);
}

/** One field's error, said where the field is and tied to it for screen readers. */
const errorFor = (errors: FormErrors, field: keyof FormErrors) =>
  errors[field] ? html`<p class="field-error" id="${field}-error"><span class="sr">Error: </span>${errors[field]}</p>` : '';
const described = (errors: FormErrors, field: keyof FormErrors, hint?: string) => {
  const ids = [...(hint ? [hint] : []), ...(errors[field] ? [`${field}-error`] : [])];
  return html`${ids.length ? html` aria-describedby="${ids.join(' ')}"` : ''}${errors[field] ? html` aria-invalid="true"` : ''}`;
};

/** The form's fields that hold one line of text. */
type TextField = { [K in keyof OwnerFormValues]: OwnerFormValues[K] extends string ? K : never }[keyof OwnerFormValues];

function textField(values: OwnerFormValues, errors: FormErrors, field: TextField, label: string, options: { type?: string; required?: boolean; hint?: string; inputmode?: string; autocomplete?: string; size?: 'short' | 'long' } = {}): Safe {
  const hintId = options.hint ? `${field}-hint` : undefined;
  return html`<div class="field${errors[field] ? ' has-error' : ''}">
<label for="${field}">${label}${options.required ? '' : html` <span class="optional">(optional)</span>`}</label>
${options.hint ? html`<p class="hint" id="${hintId}">${options.hint}</p>` : ''}
${errorFor(errors, field)}
<input class="${options.size ?? ''}" type="${options.type ?? 'text'}" id="${field}" name="${field}" value="${values[field]}"${options.required ? html` required` : ''}${options.inputmode ? html` inputmode="${options.inputmode}"` : ''}${options.autocomplete ? html` autocomplete="${options.autocomplete}"` : ''}${described(errors, field, hintId)}>
</div>`;
}

function selectField(values: OwnerFormValues, errors: FormErrors, field: TextField, label: string, choices: readonly { value: string; label: string }[], required: boolean): Safe {
  const current = values[field];
  return html`<div class="field${errors[field] ? ' has-error' : ''}">
<label for="${field}">${label}${required ? '' : html` <span class="optional">(optional)</span>`}</label>
${errorFor(errors, field)}
<select id="${field}" name="${field}"${required ? html` required` : ''}${described(errors, field)}>
<option value="">${required ? 'Choose' : 'Not saying'}</option>
${choices.map((c) => html`<option value="${c.value}"${c.value === current ? html` selected` : ''}>${c.label}</option>`)}
</select>
</div>`;
}

const ORDER: readonly (keyof FormErrors)[] = [
  'line1', 'city', 'state', 'zip', 'use', 'bedrooms', 'bathrooms', 'rent', 'livingArea', 'availableFrom', 'minLease', 'furnished', 'propertyType',
  'yearBuilt', 'parking', 'floor', 'utilities', 'pets', 'photos', 'contactName', 'email', 'phone', 'channel', 'attest',
];

/** `offerId` names the unit a new-unit form will make, so the same form sent twice makes one unit (src/owner/units.ts, offerUnit). */
export function ownerFormPage(ctx: OwnerPageContext, mode: { kind: 'new'; offerId: string } | { kind: 'change'; submissionId: string; address: string | null }, values: OwnerFormValues, errors: FormErrors = {}): string {
  const listed = ORDER.filter((f) => errors[f]);
  const summary = listed.length
    ? html`<div class="alert error-summary" role="alert" tabindex="-1">
<h2>There is a problem</h2>
<ul>${listed.map((f) => html`<li><a href="#${f === 'utilities' ? 'utilities-first' : f === 'pets' ? 'pets-first' : f === 'channel' ? 'channel-first' : f === 'use' ? 'use-first' : f}">${errors[f]}</a></li>`)}</ul>
</div>`
    : '';
  const action = mode.kind === 'new' ? '/units' : `${unitHref(mode.submissionId)}/change`;
  const radioGroup = (field: 'use' | 'channel', legend: string, choices: readonly { value: string; label: string }[]) => html`<fieldset class="field${errors[field] ? ' has-error' : ''}"${errors[field] ? html` aria-describedby="${field}-error"` : ''}>
<legend>${legend}</legend>
${errorFor(errors, field)}
${choices.map((c, i) => html`<label><input type="radio" name="${field}" value="${c.value}"${i === 0 ? html` id="${field}-first"` : ''}${values[field] === c.value ? html` checked` : ''} required> ${c.label}</label>`)}
</fieldset>`;
  const checkGroup = (field: 'utilities' | 'pets', legend: string, choices: readonly { value: string; label: string }[], extra?: Safe) => html`<fieldset class="field${errors[field] ? ' has-error' : ''}"${errors[field] ? html` aria-describedby="${field}-error"` : ''}>
<legend>${legend}</legend>
${errorFor(errors, field)}
${choices.map((c, i) => html`<label><input type="checkbox" name="${field}" value="${c.value}"${i === 0 ? html` id="${field}-first"` : ''}${values[field].includes(c.value) ? html` checked` : ''}> ${c.label}</label>`)}
${extra ?? ''}
</fieldset>`;

  const body = html`
${summary}
<p>Fields marked optional can be left empty. Everything else is needed before FEMA can offer the unit.</p>
<form class="owner" method="post" action="${action}" novalidate>
<input type="hidden" name="csrf" value="${ctx.csrfToken}">
${mode.kind === 'new' ? html`<input type="hidden" name="offer" value="${mode.offerId}">` : ''}

<h2>Where it is</h2>
${textField(values, errors, 'line1', 'Street address', { required: true, autocomplete: 'address-line1', size: 'long' })}
${textField(values, errors, 'unit', 'Apartment, suite or unit', { autocomplete: 'address-line2' })}
${textField(values, errors, 'city', 'City or town', { required: true, autocomplete: 'address-level2' })}
${selectField(values, errors, 'state', 'State', STATE_CODES.map((c) => ({ value: c, label: c })), true)}
${textField(values, errors, 'zip', 'ZIP code', { required: true, inputmode: 'numeric', autocomplete: 'postal-code', size: 'short' })}

<h2>What it is</h2>
${radioGroup('use', 'How is the property used now?', USE_CHOICES)}
${textField(values, errors, 'bedrooms', 'Bedrooms', { required: true, inputmode: 'numeric', hint: 'Enter 0 for a studio.', size: 'short' })}
${textField(values, errors, 'bathrooms', 'Bathrooms', { inputmode: 'decimal', hint: 'Use .5 for a half bathroom, for example 1.5.', size: 'short' })}
${textField(values, errors, 'livingArea', 'Living area in square feet', { inputmode: 'numeric', size: 'short' })}
${selectField(values, errors, 'propertyType', 'Type of building', PROPERTY_TYPES.map((t) => ({ value: t, label: TYPE_LABELS[t] })), false)}
${textField(values, errors, 'yearBuilt', 'Year built', { inputmode: 'numeric', size: 'short' })}
${textField(values, errors, 'floor', 'Floor the entrance is on', { inputmode: 'numeric', hint: '1 is the ground floor.', size: 'short' })}
${selectField(values, errors, 'furnished', 'Furniture', FURNISHED_LEVELS.map((f) => ({ value: f, label: FURNISHED_LABELS[f] })), false)}
${textField(values, errors, 'parking', 'Parking spaces', { inputmode: 'numeric', size: 'short' })}

<h2>Rent and terms</h2>
${textField(values, errors, 'rent', 'Monthly rent in dollars', { required: true, inputmode: 'decimal', size: 'short' })}
${checkGroup('utilities', 'Utilities included in the rent (optional)', UTILITIES.map((u) => ({ value: u, label: UTILITY_LABELS[u] })),
    html`<label><input type="checkbox" name="utilitiesNone" value="yes"${values.utilitiesNone ? html` checked` : ''}> None are included</label>`)}
${textField(values, errors, 'availableFrom', 'First day someone could move in', { type: 'date', hint: 'Leave empty if it is free now.' })}
${textField(values, errors, 'minLease', 'Shortest lease you will sign, in months', { inputmode: 'numeric', size: 'short' })}
${checkGroup('pets', 'Pets you accept (optional)', PET_TYPES.map((p) => ({ value: p, label: PET_LABELS[p] })))}

<h2>Accessibility</h2>
<p class="hint">Answer only what you know. "Not sure" is a fine answer: FEMA checks before anyone who needs a feature moves in.</p>
<div class="scroll" role="region" aria-labelledby="answers-caption" tabindex="0"><table class="answers">
<caption id="answers-caption">Does the unit have this?</caption>
<thead><tr><th scope="col">Feature</th><th scope="col">Yes</th><th scope="col">No</th><th scope="col">Not sure</th></tr></thead>
<tbody>${ACCESSIBILITY_FEATURES.map((f) => html`<tr>
<th scope="row" id="feature-${f}">${FEATURE_LABELS[f]}</th>
${(['yes', 'no', ''] as const).map((answer) => html`<td><input type="radio" name="access_${f}" value="${answer}" aria-labelledby="feature-${f} answer-${answer || 'unsure'}"${(values.access[f] ?? '') === answer ? html` checked` : ''}></td>`)}
</tr>`)}</tbody>
</table></div>
<p class="sr"><span id="answer-yes">Yes</span><span id="answer-no">No</span><span id="answer-unsure">Not sure</span></p>

<h2>Photographs</h2>
<fieldset class="field${errors.photos ? ' has-error' : ''}"${errors.photos ? html` aria-describedby="photos-error"` : ''}>
<legend>Choose up to ${MAX_PHOTOS} that show the unit (optional)</legend>
<p class="hint">This demo offers a gallery of stock photographs instead of an upload. The first one you choose leads.</p>
${errors.photos ? html`<p class="field-error" id="photos-error"><span class="sr">Error: </span>${errors.photos}</p>` : ''}
${photoPicker('photos', values.photos)}
</fieldset>

<h2>How FEMA reaches you</h2>
${textField(values, errors, 'contactName', 'Name to ask for', { required: true, autocomplete: 'name', size: 'long' })}
${textField(values, errors, 'email', 'Email', { type: 'email', autocomplete: 'email', size: 'long' })}
${textField(values, errors, 'phone', 'Mobile phone', { type: 'tel', autocomplete: 'tel' })}
${radioGroup('channel', 'How should FEMA ask whether the unit is still available?', CONTACT_CHANNELS.map((c) => ({ value: c, label: CHANNEL_LABELS[c] })))}

<h2>Before you send</h2>
<fieldset class="field">
<legend class="sr">Availability</legend>
<label><input type="checkbox" name="vacantNow" value="yes"${values.vacantNow ? html` checked` : ''}> The unit is empty and could be moved into today</label>
</fieldset>
<fieldset class="field${errors.attest ? ' has-error' : ''}"${errors.attest ? html` aria-describedby="attest-error"` : ''}>
<legend class="sr">Your statement</legend>
${errorFor(errors, 'attest')}
<label><input type="checkbox" id="attest" name="attest" value="yes" required> ${ATTESTATION.text}</label>
</fieldset>
<button type="submit">${mode.kind === 'new' ? 'Offer this unit' : 'Send changes'}</button>
</form>
<p><a href="${mode.kind === 'new' ? '/' : unitHref(mode.submissionId)}">Cancel</a></p>`;
  const title = mode.kind === 'new' ? 'Offer a unit' : `Change details${mode.address ? `: ${mode.address}` : ''}`;
  return ownerLayout(ctx, title, body, undefined);
}

/** Added to the staff screen's stylesheet for the owner's form. */
/** What the owner screen adds to the shared stylesheet (src/review/screen/style.ts). */
export const OWNER_STYLES = `
table.answers td { text-align: center; }
table.answers input { width: 1.375rem; height: 1.375rem; }
`;

export function uploadPage(ctx: OwnerPageContext, account: { accountId: string; limit: number }, error?: string): string {
  const body = html`
<p>If you manage many units, you can send them as one spreadsheet saved as CSV, up to ${MAX_ROWS} units at a time. Each unit is checked as the form checks it. Send the file again later with the same unit identifiers to change those units.</p>
<p><a href="/upload/template.csv">Download the template</a> (CSV, one made-up example row). Your account may offer ${account.limit} units; to offer more, give FEMA your account number, ${account.accountId}.</p>
<form class="decision" method="post" action="/upload" enctype="multipart/form-data" novalidate>
<input type="hidden" name="csrf" value="${ctx.csrfToken}">
<label for="sheet">Spreadsheet (CSV)</label>
<input type="file" id="sheet" name="sheet" accept=".csv,text/csv" required>
<fieldset class="field">
<legend class="sr">Your statement</legend>
<label><input type="checkbox" id="attest" name="attest" value="yes" required> For every unit in this file: ${ATTESTATION.text}</label>
</fieldset>
<button type="submit">Send the spreadsheet</button>
</form>
<h2 id="columns">Columns</h2>
<div class="scroll" role="region" aria-labelledby="columns" tabindex="0"><table aria-labelledby="columns">
<thead><tr><th scope="col">Column</th><th scope="col">Needed</th><th scope="col">What to put</th></tr></thead>
<tbody>${COLUMNS.map((c) => html`<tr><td><code>${c.name}</code></td><td>${c.required ? 'Yes' : 'No'}</td><td>${c.help}</td></tr>`)}</tbody>
</table></div>`;
  return ownerLayout(ctx, 'Send a spreadsheet', body, error ? { kind: 'alert', text: error } : undefined);
}

const SHEET_OUTCOME_TEXT: Readonly<Record<SheetResult['outcome'], string>> = {
  offered: 'Received',
  changed: 'Changes received',
  unchanged: 'Nothing had changed',
  waiting: 'Received; FEMA staff need to look at it first',
  over_limit: 'Not sent: your account has reached its limit',
  withdrawn_before: 'Not sent: you withdrew this unit. Use a new identifier to offer it again',
};

export function uploadResultPage(ctx: OwnerPageContext, fileName: string, results: readonly SheetResult[], problems: readonly SheetProblem[]): string {
  const sent = results.filter((r) => r.outcome !== 'over_limit' && r.outcome !== 'withdrawn_before').length;
  const body = html`
<p>${sent} of ${results.length + problems.length} rows were sent.${problems.length ? html` ${problems.length} ${problems.length === 1 ? 'row had a problem and was' : 'rows had problems and were'} not sent: fix ${problems.length === 1 ? 'it' : 'them'} and send the file again. Rows already received are not received twice.` : ''}</p>
${problems.length ? html`<h2 id="problems">Rows not sent</h2>
<div class="scroll" role="region" aria-labelledby="problems" tabindex="0"><table aria-labelledby="problems">
<thead><tr><th scope="col">Line</th><th scope="col">Your identifier</th><th scope="col">What is wrong</th></tr></thead>
<tbody>${problems.map((p) => html`<tr><td>${p.line}</td><td>${p.yourId}</td><td>${p.problems.join('; ')}</td></tr>`)}</tbody>
</table></div>` : ''}
${results.length ? html`<h2 id="results">Rows sent</h2>
<div class="scroll" role="region" aria-labelledby="results" tabindex="0"><table aria-labelledby="results">
<thead><tr><th scope="col">Line</th><th scope="col">Your identifier</th><th scope="col">Result</th></tr></thead>
<tbody>${results.map((r) => html`<tr><td>${r.line}</td><td>${r.submissionId && r.outcome !== 'over_limit' ? html`<a href="/units/${encodeURIComponent(r.submissionId)}">${r.yourId}</a>` : r.yourId}</td><td>${SHEET_OUTCOME_TEXT[r.outcome]}</td></tr>`)}</tbody>
</table></div>` : ''}
<p><a href="/">Back to your units</a></p>`;
  return ownerLayout(ctx, `Spreadsheet ${fileName || 'sent'}`, body);
}
