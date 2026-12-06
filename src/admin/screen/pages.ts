import { siteNotice } from '../../auth/notice.js';
import { html, type Safe } from '../../review/screen/html.js';
import { formatTime } from '../../review/screen/pages.js';
import type { AccessRow, GrantForm, RefusedSignIn, UnitLimit } from '../access.js';

/** The pages of the administrator screen. Pure functions from data to text. */

export interface AdminPageContext {
  disaster: { declarationNumber: string; name: string };
  signedInAs: string;
  csrfToken: string;
}

export const ADMIN_NOTICES = {
  granted: 'The role was given. The person can sign in to the staff screen now.',
  already: 'The person already had that role. Nothing changed.',
  revoked: 'The role was taken away. If it was their last staff role here, their open sessions on the staff screen have ended.',
  'not-held': 'The person did not hold that role. Nothing changed.',
  limit: 'The owner account\'s unit limit was set.',
} as const;
export type AdminNoticeKey = keyof typeof ADMIN_NOTICES;

export const ADMIN_SIGN_IN_NOTICES = {
  'signed-out': 'You have signed out of this screen.',
  idle: 'You were signed out because the screen had not been used for a while.',
  expired: 'You were signed out because it has been too long since you last proved who you are.',
  revoked: 'Your administrator access to this disaster has been taken away.',
} as const;
export type AdminSignInNoticeKey = keyof typeof ADMIN_SIGN_IN_NOTICES;

const ROLE_LABELS: Readonly<Record<string, string>> = { reviewer: 'Reviewer', caseworker: 'Caseworker', administrator: 'Administrator' };

type Message = { kind: 'done' | 'alert' | 'info'; text: string };

function frame(title: string, top: Safe, body: Safe, message?: Message): string {
  return html`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} | Staff access</title>
<link rel="stylesheet" href="/style.css">
</head>
<body>
<a class="skip" href="#main">Skip to main content</a>
<header>
<p class="notice">${siteNotice().text}${siteNotice().link ? html` <a href="${siteNotice().link!.href}">${siteNotice().link!.label}</a>` : ''}</p>
<div class="top">
<p class="title">Staff access</p>
${top}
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

export function adminLayout(ctx: AdminPageContext, title: string, body: Safe, message?: Message): string {
  return frame(title, html`<p>${ctx.disaster.declarationNumber}: ${ctx.disaster.name}</p>
<form class="signout" method="post" action="/sign-out">
<p>Signed in as ${ctx.signedInAs}. Every change you make is recorded under your name.</p>
<input type="hidden" name="csrf" value="${ctx.csrfToken}">
<button type="submit">Sign out</button>
</form>`, body, message);
}

export function adminSignInPage(reason?: AdminSignInNoticeKey): string {
  return frame('Sign in', html``, html`
<p>This screen is for administrators of this disaster. It gives and takes away the reviewer and caseworker roles. It never asks for a password.</p>
<p><a class="action" href="/sign-in/start">Sign in</a></p>`, reason ? { kind: reason === 'signed-out' ? 'done' : 'info', text: ADMIN_SIGN_IN_NOTICES[reason] } : undefined);
}

export function adminPublicMessage(title: string, text: string): string {
  return frame(title, html``, html`<p>${text}</p><p><a href="/sign-in">Go to sign-in</a></p>`);
}

export function adminNoAccessPage(): string {
  return frame('No access', html``, html`<p>You proved who you are, but you are not an administrator of this disaster. Nothing was changed, and the attempt has been recorded.</p><p><a href="/sign-in">Back to sign-in</a></p>`);
}

export function adminMessage(ctx: AdminPageContext, title: string, text: string): string {
  return adminLayout(ctx, title, html`<p>${text}</p><p><a href="/">Back to staff access</a></p>`);
}

export function accessPage(
  ctx: AdminPageContext,
  rows: readonly AccessRow[],
  refused: readonly RefusedSignIn[],
  state: { notice?: AdminNoticeKey; error?: string; form?: Partial<GrantForm>; limitForm?: { accountId: string; maxOpenUnits: string; reason: string } } = {},
  limits: readonly UnitLimit[] = [],
): string {
  const standing = rows.filter((r) => r.revokedAt === null);
  const past = rows.filter((r) => r.revokedAt !== null);
  const f = state.form ?? {};
  const message: Message | undefined = state.error ? { kind: 'alert', text: state.error } : state.notice ? { kind: 'done', text: ADMIN_NOTICES[state.notice] } : undefined;
  const body = html`
<h2 id="standing">Who has access now</h2>
${standing.length === 0 ? html`<p class="empty">No one.</p>` : html`<div class="scroll" role="region" aria-labelledby="standing" tabindex="0"><table aria-labelledby="standing">
<thead><tr><th scope="col">Name</th><th scope="col">Role</th><th scope="col">Given by</th><th scope="col">Since</th><th scope="col">Take away</th></tr></thead>
<tbody>${standing.map((r) => html`<tr>
<td>${r.displayName}<br><span class="hint">${r.issuer}<br>${r.subject}</span></td>
<td>${ROLE_LABELS[r.role] ?? r.role}</td>
<td>${r.grantedBy}</td>
<td>${formatTime(r.grantedAt)}</td>
<td>${r.role === 'administrator'
    ? html`<span class="hint">Only on the command line</span>`
    : html`<form class="inline" method="post" action="/revoke">
<input type="hidden" name="csrf" value="${ctx.csrfToken}">
<input type="hidden" name="account" value="${r.accountId}">
<input type="hidden" name="role" value="${r.role}">
<label><input type="checkbox" name="sure" value="yes" required> I mean it<span class="sr"> for ${r.displayName}, ${ROLE_LABELS[r.role]}</span></label>
<button type="submit">Take away<span class="sr"> ${ROLE_LABELS[r.role]} from ${r.displayName}</span></button>
</form>`}</td>
</tr>`)}</tbody>
</table></div>`}

<h2>Give a role</h2>
<form class="decision" method="post" action="/grant">
<p class="hint">Name the person by what their identity provider calls them: the provider's address and their identifier there. The staff screen shows both to anyone it turns away, and the people it turned away recently are listed below. By giving a role you vouch that the identifier is the person you name. You cannot give yourself a role.</p>
<input type="hidden" name="csrf" value="${ctx.csrfToken}">
<label for="issuer">Identity provider</label>
<input type="text" id="issuer" name="issuer" value="${f.issuer ?? ''}" autocomplete="off">
<label for="subject">Their identifier there</label>
<input type="text" id="subject" name="subject" value="${f.subject ?? ''}" autocomplete="off">
<label for="displayName">Name their decisions are recorded under</label>
<input type="text" id="displayName" name="displayName" value="${f.displayName ?? ''}" autocomplete="off">
<fieldset>
<legend>Role</legend>
<label><input type="radio" name="role" value="reviewer"${f.role === 'reviewer' ? html` checked` : ''}> Reviewer: decides what enters the inventory</label>
<label><input type="radio" name="role" value="caseworker"${f.role === 'caseworker' ? html` checked` : ''}> Caseworker: holds units for households</label>
</fieldset>
<button type="submit">Give role</button>
</form>

<h2 id="refused">Turned away recently</h2>
${refused.length === 0 ? html`<p class="empty">No one.</p>` : html`<div class="scroll" role="region" aria-labelledby="refused" tabindex="0"><table aria-labelledby="refused">
<thead><tr><th scope="col">When</th><th scope="col">Name and email the provider gave</th><th scope="col">Provider and identifier</th><th scope="col">Why</th></tr></thead>
<tbody>${refused.map((r) => html`<tr>
<td>${formatTime(r.at)}</td>
<td>${r.name ?? 'Not given'}<br><span class="hint">${r.email ?? ''}</span></td>
<td>${r.issuer ?? 'Not known'}<br><span class="hint">${r.subject ?? ''}</span></td>
<td>${r.reason}</td>
</tr>`)}</tbody>
</table></div>`}
<p class="hint">The name and email are what the provider said. They decide nothing: check them with the person before giving a role.</p>

<h2 id="limits">Owner accounts allowed more units</h2>
<p class="hint">The owner screen lets one account offer a few units. A manager with more gives you the account number their screen shows. Set a higher number only once you know who they are.</p>
${limits.length === 0 ? html`<p class="empty">None.</p>` : html`<div class="scroll" role="region" aria-labelledby="limits" tabindex="0"><table aria-labelledby="limits">
<thead><tr><th scope="col">Account</th><th scope="col">Units</th><th scope="col">Why</th><th scope="col">Set by</th></tr></thead>
<tbody>${limits.map((l) => html`<tr><td>${l.accountId}</td><td>${l.maxOpenUnits}</td><td>${l.reason}</td><td>${l.actor}, ${formatTime(l.at)}</td></tr>`)}</tbody>
</table></div>`}
<form class="decision" method="post" action="/limit">
<h3>Set an owner account's unit limit</h3>
<input type="hidden" name="csrf" value="${ctx.csrfToken}">
<label for="accountId">Account number</label>
<input type="text" id="accountId" name="accountId" value="${state.limitForm?.accountId ?? ''}" autocomplete="off">
<label for="maxOpenUnits">Units it may offer</label>
<input type="text" id="maxOpenUnits" name="maxOpenUnits" inputmode="numeric" value="${state.limitForm?.maxOpenUnits ?? ''}" autocomplete="off">
<label for="limit-reason">Who they are, and how you know</label>
<textarea id="limit-reason" name="reason">${state.limitForm?.reason ?? ''}</textarea>
<button type="submit">Set limit</button>
</form>

<h2 id="past">Access taken away</h2>
${past.length === 0 ? html`<p class="empty">None.</p>` : html`<div class="scroll" role="region" aria-labelledby="past" tabindex="0"><table aria-labelledby="past">
<thead><tr><th scope="col">Name</th><th scope="col">Role</th><th scope="col">Given</th><th scope="col">Taken away</th></tr></thead>
<tbody>${past.map((r) => html`<tr><td>${r.displayName}</td><td>${ROLE_LABELS[r.role] ?? r.role}</td><td>${r.grantedBy}, ${formatTime(r.grantedAt)}</td><td>${r.revokedBy ?? ''}, ${r.revokedAt ? formatTime(r.revokedAt) : ''}</td></tr>`)}</tbody>
</table></div>`}`;
  return adminLayout(ctx, 'Staff access', body, message);
}
