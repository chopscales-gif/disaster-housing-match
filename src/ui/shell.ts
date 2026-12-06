import { siteNotice } from '../auth/notice.js';
import { html, type Safe } from '../review/screen/html.js';

/**
 * The frame of every page on every screen: the pale strip (what this is, and
 * in the hosted demo the seats to switch between), the masthead (the
 * program's mark and name, the screen, the person and signing out), the
 * screen's tabs, the page, and the foot. One frame, so the staff, owner and
 * administrator screens read as one product. Pure: no database, no network.
 */

export interface ShellOptions {
  /** The page's own title, shown as its heading and first in the browser's title. */
  title: string;
  /** The screen, for example "Staff screen": under the program's name, and last in the browser's title. */
  screen: string;
  /** The disaster, shown in the masthead. Left out on pages for someone not signed in. */
  place?: string;
  /** The screen's sections, in order. `here` is the href of the one this page belongs to. */
  tabs?: readonly { href: string; label: string }[];
  here?: string;
  /** Who is signed in, and the form token their sign-out sends. */
  person?: { name: string; role: string; csrfToken: string; subject?: string };
  message?: { kind: 'done' | 'alert' | 'info'; text: string };
  body: Safe;
  /** For a page whose heading is drawn by the body (the demo's front page). */
  noHeading?: boolean;
  /** For a page that is not on a screen (the demo's own pages), where the seats' links would lead nowhere. */
  noSeats?: boolean;
}

/** The program's mark: a roof over water. Drawn with attributes, not inline styles, which the screens' policy refuses. */
export const MARK = html`<svg viewBox="0 0 40 40" aria-hidden="true" focusable="false"><rect width="40" height="40" rx="11" fill="#17859a"/><path d="M10.5 20.5 20 12l9.5 8.5V28h-19z" fill="none" stroke="#ffffff" stroke-width="2.4" stroke-linejoin="round"/><path d="M16.5 28v-4.5h7V28" fill="none" stroke="#ffffff" stroke-width="2.2" stroke-linejoin="round"/><path d="M7 32.5c2.6 0 2.6-1.8 5.2-1.8s2.6 1.8 5.2 1.8 2.6-1.8 5.2-1.8 2.6 1.8 5.2 1.8 2.6-1.8 5.2-1.8" fill="none" stroke="#bfe8ef" stroke-width="2" stroke-linecap="round"/></svg>`;

export function shell(o: ShellOptions): string {
  const n = siteNotice();
  const brand = n.brand ?? o.screen;
  const seatInUse = (seat: { person: string; subject: string }) =>
    o.person !== undefined && (seat.person === o.person.name || (o.person.subject !== undefined && seat.subject === o.person.subject));
  // A screen that keeps no names (the owner screen) shows the demo seat's name when the person is in one.
  // The map's script and styles load only on a page that draws a map.
  const hasMap = o.body.value.includes('class="map');
  const shownName = o.person ? (n.seats?.find((s) => o.person?.subject !== undefined && s.subject === o.person.subject)?.person ?? o.person.name) : '';
  return html`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${o.title} | ${brand}${n.brand ? ` ${o.screen.toLowerCase()}` : ''}</title>
<link rel="icon" href="/assets/icon.svg" type="image/svg+xml">
<link rel="stylesheet" href="/style.css">
${hasMap ? html`<link rel="stylesheet" href="/assets/vendor/maplibre-gl.css">
<script type="module" src="/assets/map.js"></script>` : ''}
</head>
<body>
<a class="skip" href="#main">Skip to main content</a>
<div class="strip"><div class="wrap">
<p class="notice">${n.text}${n.link ? html` <a class="back" href="${n.link.href}">${n.link.label}</a>` : ''}</p>
${n.seats?.length && !o.noSeats
    ? html`<ul class="seats" aria-label="Switch seat"><li class="seats-label">Seat</li>${n.seats.map((s) => html`<li><a href="${s.href}"${seatInUse(s) ? html` aria-current="true"` : ''} title="${s.person}">${s.label}</a></li>`)}</ul>`
    : ''}
</div></div>
<header class="masthead">
<div class="wrap">
<a class="wordmark" href="/">${MARK}<span><span class="name">${brand}</span><span class="place">${n.brand ? o.screen : ''}${n.brand && o.place ? ', ' : ''}${o.place ?? ''}</span></span></a>
${o.person
    ? html`<div class="who"><p class="person"><b>${shownName}</b><span>${o.person.role}</span></p>
<form class="signout" method="post" action="/sign-out"><input type="hidden" name="csrf" value="${o.person.csrfToken}"><button type="submit">Sign out</button></form></div>`
    : ''}
</div>
${o.tabs?.length
    ? html`<nav class="tabs" aria-label="Sections"><ul class="wrap">${o.tabs.map((t) => html`<li><a href="${t.href}"${t.href === o.here ? html` aria-current="page"` : ''}>${t.label}</a></li>`)}</ul></nav>`
    : ''}
</header>
<main id="main" class="wrap">
${o.message ? html`<div class="${o.message.kind}" role="${o.message.kind === 'alert' ? 'alert' : 'status'}"><p>${o.message.text}</p></div>` : ''}
${o.noHeading ? '' : html`<h1>${o.title}</h1>`}
${o.body}
</main>
<footer class="foot"><div class="wrap">${(n.footer ?? ['Synthetic data only. No real survivor, owner or listing is in this system.']).map((line) => html`<p>${line}</p>`)}</div></footer>
</body>
</html>
`.value;
}
