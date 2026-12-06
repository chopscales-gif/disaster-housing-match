import { html, type Safe } from '../../review/screen/html.js';
import { formatDollars, formatTime, layout, type PageContext } from '../../review/screen/pages.js';
import { cover, gallery, thumb } from '../../ui/photos.js';
import type { FamilyWork, FittingHome, HomeView, HouseholdView } from '../board.js';
import type { FamilyRow } from '../caseload.js';
import type { WatchAlert } from '../watch.js';
import { WATCH_DISTANCES_KM } from '../watch.js';
import { personOf, readable, timeLeft, unitFacts } from './pages.js';

/**
 * A caseworker's own pages: My families, one family's homes, one home, and
 * Alerts. Pure functions from data to text: no database, no network.
 */

const csrfField = (ctx: PageContext) => html`<input type="hidden" name="csrf" value="${ctx.csrfToken}">`;
const km = (meters: number) => `${meters % 1000 === 0 ? meters / 1000 : (meters / 1000).toFixed(1)} km`;
const words = (code: string) => code.replaceAll('_', ' ');
const PLACE_LABEL: Readonly<Record<string, string>> = { damaged_dwelling: 'Damaged home', school: 'School', work: 'Work', medical: 'Medical care', other: 'Another place' };
const placeLabel = (kind: string) => PLACE_LABEL[kind] ?? words(kind);

/** A family in a few words: how many, its pets, what it needs. */
export function familyFacts(f: { householdSize: number; pets: readonly string[]; requiredAccessibility: readonly string[] }): string {
  const parts = [`${f.householdSize} ${f.householdSize === 1 ? 'person' : 'people'}`];
  if (f.pets.length) parts.push(f.pets.map((p) => (p === 'other' ? 'another pet' : `a ${p}`)).join(' and '));
  if (f.requiredAccessibility.length) parts.push(`needs ${f.requiredAccessibility.map(words).join(', ')}`);
  return parts.join(', ');
}

/** Runs the match, and comes back to `back` (this page) afterwards. */
function runMatchForm(ctx: PageContext, back: string): Safe {
  return html`<form class="inline" method="post" action="/placements/match">${csrfField(ctx)}<input type="hidden" name="back" value="${back}"><button class="primary" type="submit">Run the match</button></form>`;
}

function standing(row: FamilyRow, now: Date): Safe {
  switch (row.standing) {
    case 'proposed': return html`<span class="status s-good">Home proposed</span><span class="meta">Look at it, then hold it.</span>`;
    case 'held': return html`<span class="status s-held">Home held</span><span class="meta">${row.holdExpiresAt ? `Runs out in ${timeLeft(row.holdExpiresAt, now)}` : ''}</span>`;
    case 'leased': return html`<span class="status s-leased">Housed</span><span class="meta">The lease is recorded.</span>`;
    case 'closed': return html`<span class="status s-gone">Closed</span>`;
    case 'waiting_scarcity': return html`<span class="status s-fair">Waiting</span><span class="meta">The homes that fit went to families ahead.</span>`;
    case 'no_eligible_unit': return html`<span class="status s-poor">Waiting</span><span class="meta">No home fits yet.</span>`;
    case 'not_in_run': return html`<span class="status s-fair">New since the last match</span><span class="meta">Run the match to find it a home.</span>`;
    case 'proposal_gone': return html`<span class="status s-fair">Proposed home was taken</span><span class="meta">Run the match again.</span>`;
  }
}

function homeCell(row: FamilyRow): Safe {
  if (!row.home) return html`<span class="meta">None yet</span>`;
  const href = row.home.placementId ? `/placements/${row.home.placementId}` : `/homes/${row.home.unitId}?for=${row.ref}`;
  return html`<div class="home"><a href="${href}" tabindex="-1" aria-hidden="true">${thumb(row.home.photos)}</a><div><a class="address" href="${href}">${row.home.addressText}</a></div></div>`;
}

export function myFamiliesPage(ctx: PageContext, mine: { total: number; rows: FamilyRow[] }, unassigned: { total: number; rows: FamilyRow[] }, now: Date, message?: { kind: 'done' | 'alert'; text: string }): string {
  const body = html`
<p class="lede">The families you are finding homes for. Open one to see the home proposed for it, the other homes that fit, and to be told when a new one comes up.</p>
<div class="toolbar">
${runMatchForm(ctx, '/households')}
<p class="hint">The match shares the homes out among every waiting family at once, highest priority first, and proposes one home for each. Run it after a family is registered or a home comes up. It holds nothing.</p>
</div>

<h2 id="mine">Your families (${mine.total})</h2>
${mine.rows.length === 0
    ? html`<p class="empty">No family has been given to you yet. Take one on below, or register one.</p>`
    : html`<div class="scroll" role="region" aria-labelledby="mine" tabindex="0"><table class="stack" aria-labelledby="mine">
<thead><tr><th scope="col">Family</th><th scope="col">Where things stand</th><th scope="col">Home</th><th scope="col">Watching for homes</th></tr></thead>
<tbody>
${mine.rows.map((r) => html`<tr>
<td><a class="address" href="/households/${r.ref}">${r.caseId}</a><span class="meta">${familyFacts(r)}</span></td>
<td><div class="standing">${standing(r, now)}</div></td>
<td>${homeCell(r)}</td>
<td>${r.watchingMeters === null ? html`<span class="meta">Not watching for homes</span>` : html`Watching within ${km(r.watchingMeters)}${r.newAlerts ? html`<br><a href="/alerts"><strong>${r.newAlerts} new</strong></a>` : ''}`}</td>
</tr>`)}
</tbody>
</table></div>`}

<h2 id="unassigned">Families nobody has taken on (${unassigned.total})</h2>
${unassigned.rows.length === 0
    ? html`<p class="empty">None. Every waiting family has a caseworker.</p>`
    : html`<div class="scroll" role="region" aria-labelledby="unassigned" tabindex="0"><table class="stack" aria-labelledby="unassigned">
<thead><tr><th scope="col">Family</th><th scope="col">Where things stand</th><th scope="col">Take on</th></tr></thead>
<tbody>
${unassigned.rows.map((r) => html`<tr>
<td><a class="address" href="/households/${r.ref}">${r.caseId}</a><span class="meta">${familyFacts(r)}</span></td>
<td><div class="standing">${standing(r, now)}</div></td>
<td><form class="inline" method="post" action="/households/${r.ref}/assign">${csrfField(ctx)}<input type="hidden" name="to" value="${ctx.accountId ?? ''}"><input type="hidden" name="back" value="list"><button type="submit">Take on<span class="sr"> ${r.caseId}</span></button></form></td>
</tr>`)}
</tbody>
</table></div>`}`;
  return layout(ctx, 'My families', body, message);
}

/** A home as a card: its photo, address, size, rent and distance, and a line on whose it is. */
function homeCard(ref: string, f: FittingHome, note: Safe | string): Safe {
  const href = `/homes/${f.unitId}?for=${ref}`;
  return html`<li class="card">
<a href="${href}" tabindex="-1" aria-hidden="true">${cover(f.photos)}</a>
<div class="card-body">
<a class="address" href="${href}">${f.addressText}</a>
<span class="meta">${f.bedrooms === 0 ? 'Studio' : `${f.bedrooms} bedroom${f.bedrooms === 1 ? '' : 's'}`}, ${formatDollars(f.monthlyRentCents)} a month</span>
<span class="meta">${km(f.farthestMeters)} from the family's farthest place</span>
${note ? html`<span class="note-line">${note}</span>` : ''}
</div>
</li>`;
}

/** What a home that failed each check is, said of one home and of several. */
const REJECTION_WORDS: Readonly<Record<string, readonly [string, string]>> = {
  unit_available: ['is not on offer now', 'are not on offer now'],
  program_fit: ['is not cleared for this program yet', 'are not cleared for this program yet'],
  vacancy_confirmed: ['has not had its vacancy confirmed recently', 'have not had their vacancy confirmed recently'],
  location: ['is outside the area homes are offered in', 'are outside the area homes are offered in'],
  bedrooms: ['has too few bedrooms', 'have too few bedrooms'],
  accessibility: ['lacks an accessibility feature the family needs', 'lack an accessibility feature the family needs'],
  pets: ["does not allow the family's pets", "do not allow the family's pets"],
  rent: ['asks more rent than the program allows', 'ask more rent than the program allows'],
  move_in_date: ['cannot be moved into soon enough', 'cannot be moved into soon enough'],
  lease_term: ['asks for a longer lease than the program allows', 'ask for a longer lease than the program allows'],
  not_declined: ['was offered to this family before and declined', 'were offered to this family before and declined'],
  not_left_unanswered: ['was held for this family before and the holds ran out', 'were held for this family before and the holds ran out'],
  no_route: ['has no road route from a place the family depends on', 'have no road route from a place the family depends on'],
};

function watchSection(ctx: PageContext, view: HouseholdView, work: FamilyWork, draftKm?: string): Safe {
  if (!work.waiting) {
    return html`<p class="hint">Homes are watched for only while a family is waiting for one.</p>`;
  }
  if (work.watch) {
    const w = work.watch;
    const current = w.found.filter((a) => a.goneAt === null);
    return html`<div class="info"><p>You will be told on the Alerts tab when a new home fits this family within ${km(w.maxMeters)} of every place it needs to stay near. Started ${formatTime(w.startedAt)} by ${personOf(w.startedBy)}. The family is not contacted: you decide what to do.</p></div>
${current.length === 0 ? html`<p class="empty">Nothing new has come up since the watch began.</p>` : html`<p>Found since the watch began:</p>
<ul class="cards">${current.map((a) => homeCard(view.ref, { unitId: a.unitId, addressText: a.addressText, bedrooms: a.bedrooms, monthlyRentCents: a.monthlyRentCents, photos: a.photos, at: { lat: 0, lon: 0 }, farthestMeters: a.meters, flags: [], proposedFor: null }, `Found ${formatTime(a.foundAt)}`))}</ul>`}
<form class="inline" method="post" action="/households/${view.ref}/unwatch">${csrfField(ctx)}<button type="submit">Stop watching</button></form>`;
  }
  return html`<form class="decision" method="post" action="/households/${view.ref}/watch">
<h3>Tell me when a new home fits this family</h3>
<p class="hint">A home that is offered, freed up or changed later, and fits every need of this family, shows on your Alerts tab. Homes that fit now are listed above already. The family is not contacted.</p>
${csrfField(ctx)}
<label for="watch-km">Within this distance of every place the family needs to stay near</label>
<select id="watch-km" name="km">${WATCH_DISTANCES_KM.map((d) => html`<option value="${String(d)}"${String(d) === (draftKm ?? '5') ? html` selected` : ''}>${d} km</option>`)}</select>
<button type="submit">Start watching</button>
</form>`;
}

/** The top of a family's page: its caseworker, its home or what it is waiting for, the homes that fit, a map, and its watch. */
export function familyWork(ctx: PageContext, view: HouseholdView, work: FamilyWork, draftKm?: string): Safe {
  const mine = work.assignedTo !== null && work.assignedTo.id === ctx.accountId;
  const others = work.caseworkers.filter((c) => c.id !== work.assignedTo?.id);
  const assignment = html`<p class="lede">${familyFacts(view)}${view.pets.length || view.requiredAccessibility.length ? '' : ', no pets and no accessibility needs'}. Priority tier ${view.priorityTier}.</p>
<div class="toolbar">
<p class="hint">${work.assignedTo === null ? 'Nobody has taken this family on.' : mine ? 'This is one of your families.' : html`This family is ${work.assignedTo.name}'s.`}</p>
${!mine && ctx.accountId ? html`<form class="inline" method="post" action="/households/${view.ref}/assign">${csrfField(ctx)}<input type="hidden" name="to" value="${ctx.accountId}"><button type="submit">Take on this family</button></form>` : ''}
${others.length > 0 && work.assignedTo !== null ? html`<form class="inline give" method="post" action="/households/${view.ref}/assign">${csrfField(ctx)}<label class="sr" for="give-to">Give this family to</label><select id="give-to" name="to">${others.map((c) => html`<option value="${c.id}">${c.name}</option>`)}</select><button type="submit">Give to them</button></form>` : ''}
</div>`;

  const p = work.proposal;
  const proposalBlock = !work.waiting ? '' : p
    ? html`<h2 id="proposed">The home proposed for this family</h2>
<div class="grid-2 hold-top">
<div>${gallery(p.photos)}</div>
<div class="panel pad">
<p class="address big"><a href="/homes/${p.unitId}?for=${view.ref}">${p.addressText}</a></p>
<p class="meta">${p.bedrooms === 0 ? 'Studio' : `${p.bedrooms} bedroom${p.bedrooms === 1 ? '' : 's'}`}, ${formatDollars(p.monthlyRentCents)} a month, ${km(p.farthestMeters)} from the family's farthest place.</p>
<p>${readable(p.summary).split(' Before placement:')[0]}</p>
${p.flags.length ? html`<p>Check before anyone moves in:</p><ul>${p.flags.map((f) => html`<li>${f.detail}</li>`)}</ul>` : html`<p class="meta">Nothing flagged to check.</p>`}
<div class="toolbar">
<form class="inline" method="post" action="/placements/hold">${csrfField(ctx)}<input type="hidden" name="household" value="${view.ref}"><input type="hidden" name="unit" value="${p.unitId}"><button class="primary" type="submit">Hold this home</button></form>
<a class="btn" href="/homes/${p.unitId}?for=${view.ref}">Look at the home</a>
</div>
<p class="hint">Holding sets the home aside for this family while you talk to them and the landlord. Nothing is signed.</p>
</div>
</div>`
    : html`<h2 id="proposed">No home is proposed for this family</h2>
<div class="info"><p>${work.run === null ? 'This family was registered, reopened or came back from a hold after the last match. Run the match to find it a home.'
      : work.run.outcome === 'proposed' ? 'The home the last match proposed is no longer on offer. Run the match again.'
        : readable(work.run.summary)}</p></div>
<div class="toolbar">${runMatchForm(ctx, `/households/${view.ref}`)}</div>`;

  const others2 = work.fits.filter((f) => f.proposedFor !== 'this');
  const fitsBlock = !work.waiting ? '' : html`<h2 id="fits">Other homes that fit this family (${others2.length})</h2>
<p class="hint">Every home on offer that meets all of this family's needs, nearest first. One home goes to one family: a home the match proposed for another family cannot be held for this one.</p>
${others2.length === 0 ? html`<p class="empty">No other home fits this family now.${work.watch ? '' : ' Watch for new ones below.'}</p>` : html`<ul class="cards">${others2.map((f) => homeCard(view.ref, f, f.proposedFor === 'other' ? 'Proposed for another family' : 'Not proposed to anyone yet'))}</ul>`}
${p && others2.some((f) => f.proposedFor === null) ? html`<div class="toolbar">${runMatchForm(ctx, `/households/${view.ref}`)}<p class="hint">A home that is not proposed to anyone came up after the last match. Run the match to share it out.</p></div>` : ''}`;

  const points = [
    ...view.anchors.map((a) => ({ lat: a.lat, lon: a.lon, kind: a.kind === 'damaged_dwelling' ? 'family' : 'place', label: `${placeLabel(a.kind)} (to about 100 m)` })),
    ...(p ? [{ ...p.at, kind: 'home', label: `${p.addressText}: proposed`, href: `/homes/${p.unitId}?for=${view.ref}` }] : []),
    ...others2.map((f) => ({ ...f.at, kind: 'other', label: f.addressText, href: `/homes/${f.unitId}?for=${view.ref}` })),
  ];
  const homePoint = view.anchors.find((a) => a.kind === 'damaged_dwelling');
  const lines = p && homePoint ? [[[homePoint.lon, homePoint.lat], [p.at.lon, p.at.lat]]] : [];
  const mapBlock = points.length ? html`<p class="sr">Map of this family's places and the homes that fit it.</p>
<div class="map" data-points="${JSON.stringify(points)}" data-lines="${JSON.stringify(lines)}"></div>
<p class="legend">${p ? html`<span class="k-home">Proposed home</span>` : ''}${others2.length ? html`<span class="k-other">Other homes that fit</span>` : ''}<span class="k-family">Damaged home</span><span class="k-place">School, work or medical care</span></p>` : '';

  const rejections = Object.entries(work.run?.rejections ?? {}).filter(([code, n]) => n > 0 && REJECTION_WORDS[code]);
  const ruledOut = work.waiting && work.run && rejections.length ? html`<details class="why"><summary>Why other homes do not fit</summary>
<p class="hint">From the last match, ${formatTime(work.run.clock)}. A home can fail more than one.</p>
<ul>${rejections.map(([code, n]) => html`<li>${n} home${n === 1 ? '' : 's'} ${REJECTION_WORDS[code]![n === 1 ? 0 : 1]}</li>`)}</ul></details>` : '';

  return html`${assignment}
${proposalBlock}
${fitsBlock}
${mapBlock}
${ruledOut}
<h2 id="watch">Watch for new homes</h2>
${watchSection(ctx, view, work, draftKm)}`;
}

/** One home, for a caseworker who wants to look at it: photos, map, facts, and what can be done with it for the family they came from. */
export function homePage(ctx: PageContext, view: HomeView, message?: { kind: 'done' | 'alert'; text: string }): string {
  const { unit, family } = view;
  const csrf = csrfField(ctx);
  let standingNote: Safe;
  if (view.placement) {
    standingNote = html`<div class="info"><p>This home is ${view.placement.state} for <a href="/households/${view.placement.ref}">${view.placement.caseId}</a>. <a href="/placements/${view.placement.id}">Open the ${view.placement.state === 'held' ? 'hold' : 'lease'}</a>.</p></div>`;
  } else if (family?.isTheirProposal) {
    standingNote = html`<div class="done"><p>The last match proposed this home for ${family.caseId}.</p>
<div class="toolbar"><form class="inline" method="post" action="/placements/hold">${csrf}<input type="hidden" name="household" value="${family.ref}"><input type="hidden" name="unit" value="${unit.id}"><button class="primary" type="submit">Hold this home for ${family.caseId}</button></form></div></div>`;
  } else if (view.proposedFor) {
    standingNote = html`<div class="info"><p>The last match proposed this home for ${view.proposedFor.caseId}. One home goes to one family.</p></div>`;
  } else if (family?.fits) {
    standingNote = html`<div class="info"><p>This home fits ${family.caseId}, and the last match did not propose it to anyone: it came up since, or became free. Run the match, and it may be proposed to this family or to another one.</p>
<div class="toolbar">${runMatchForm(ctx, `/homes/${unit.id}?for=${family.ref}`)}</div></div>`;
  } else if (unit.status !== 'available') {
    standingNote = html`<div class="info"><p>This home is not on offer now (${words(unit.status)}).</p></div>`;
  } else {
    standingNote = html`<div class="info"><p>${family ? `This home does not fit ${family.caseId}: it fails at least one of the family's needs or the program's rules.` : 'Not proposed to anyone in the last match.'}</p></div>`;
  }
  const points = [
    { ...unit.at, kind: 'home', label: unit.addressText },
    ...(family ? family.points.map((a) => ({ lat: a.lat, lon: a.lon, kind: a.kind === 'damaged_dwelling' ? 'family' : 'place', label: `${placeLabel(a.kind)} of ${family.caseId} (to about 100 m)` })) : []),
  ];
  const lines = (family?.points ?? []).map((a) => [[a.lon, a.lat], [unit.at.lon, unit.at.lat]]);
  const body = html`
${family ? html`<p><a href="/households/${family.ref}">Back to ${family.caseId}</a></p>` : ''}
${standingNote}
<div class="grid-2 hold-top">
<div>${gallery(unit.photos)}</div>
<div><p class="sr">Map of this home${family ? ' and the places the family needs to stay near' : ''}.</p>
<div class="map" data-points="${JSON.stringify(points)}" data-lines="${JSON.stringify(lines)}"></div>
<p class="legend"><span class="k-home">This home</span>${family ? html`<span class="k-family">Damaged home</span><span class="k-place">School, work or medical care</span>` : ''}</p></div>
</div>
${family ? html`<h2 id="distances">How far it is for ${family.caseId}</h2>
${family.places.length === 0 ? html`<p class="empty">The family gave no places.</p>` : html`<dl>${family.places.map((pl) => html`<dt>${placeLabel(pl.kind)}</dt><dd>${km(pl.meters)} in a straight line</dd>`)}</dl>`}
${family.fits && family.flags.length ? html`<p>Check before anyone moves in:</p><ul>${family.flags.map((f) => html`<li>${f.detail}</li>`)}</ul>` : ''}` : ''}
<h2 id="unit">The home</h2>
${unitFacts(ctx, unit)}`;
  return layout(ctx, `Home: ${unit.addressText}`, body, message);
}

export function alertsPage(ctx: PageContext, alerts: WatchAlert[], message?: { kind: 'done' | 'alert'; text: string }): string {
  const unseen = alerts.filter((a) => a.seenAt === null && a.goneAt === null).length;
  const body = html`
<p class="lede">New homes that fit your families. Each came up after you started watching for that family. Nobody else has been told: open the home or the family to act.</p>
${unseen > 0 ? html`<div class="toolbar"><form class="inline" method="post" action="/alerts/seen-all">${csrfField(ctx)}<button type="submit">Mark all as read</button></form></div>` : ''}
${alerts.length === 0
    ? html`<p class="empty">Nothing yet. Start watching from a family's page, and homes that come up for it later appear here.</p>`
    : html`<div class="scroll" role="region" aria-labelledby="found" tabindex="0"><table class="stack" aria-labelledby="found">
<caption id="found">Homes found (${alerts.length})</caption>
<thead><tr><th scope="col">Home</th><th scope="col">For</th><th scope="col">Found</th><th scope="col">Now</th></tr></thead>
<tbody>
${alerts.map((a) => html`<tr>
<td><div class="home"><a href="/homes/${a.unitId}?for=${a.householdRef}" tabindex="-1" aria-hidden="true">${thumb(a.photos)}</a><div><a class="address" href="/homes/${a.unitId}?for=${a.householdRef}">${a.addressText}</a><span class="meta">${a.bedrooms === 0 ? 'Studio' : `${a.bedrooms} bedroom${a.bedrooms === 1 ? '' : 's'}`}, ${formatDollars(a.monthlyRentCents)} a month, ${km(a.meters)} from the farthest place</span></div></div></td>
<td><a href="/households/${a.householdRef}">${a.caseId}</a></td>
<td>${formatTime(a.foundAt)}</td>
<td>${a.goneAt ? html`<span class="status s-gone">No longer fits</span>`
      : a.seenAt ? html`<span class="status s-held">Read</span>`
        : html`<span class="status s-good">New</span><form class="inline" method="post" action="/alerts/${a.id}/seen">${csrfField(ctx)}<button type="submit">Mark as read<span class="sr"> ${a.addressText}</span></button></form>`}</td>
</tr>`)}
</tbody>
</table></div>`}`;
  return layout(ctx, 'Alerts', body, message);
}
