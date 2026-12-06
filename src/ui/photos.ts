import { readFileSync } from 'node:fs';
import path from 'node:path';
import { html, type Safe } from '../review/screen/html.js';

/**
 * The home photographs (public/assets/photos): stock images under the Unsplash
 * Licence, each in a set for one of the demo's homes or in the gallery owners
 * choose from. A home carries the names of its photographs (what its owner
 * chose); this turns them into pictures with their descriptions. A name not in
 * the catalogue is not shown.
 */
export interface Photo {
  file: string;
  small: string;
  set: string;
  room: string;
  alt: string;
}

const CATALOGUE = path.resolve(import.meta.dirname, '../../public/assets/photos/photos.json');
const byName = new Map<string, Photo>();
try {
  for (const p of JSON.parse(readFileSync(CATALOGUE, 'utf8')) as Photo[]) byName.set(p.file.replace(/\.jpg$/, ''), p);
} catch {
  // No catalogue: no photographs, and every home shows its placeholder.
}

/** The photographs with these names, in order, that the catalogue has. */
export function photosNamed(names: readonly string[]): Photo[] {
  return names.map((n) => byName.get(n)).filter((p): p is Photo => p !== undefined);
}

/** The names of one set (a demo home's, or "gallery"). */
export function setNames(set: string): string[] {
  return [...byName.entries()].filter(([, p]) => p.set === set).map(([name]) => name);
}

const src = (file: string) => `/assets/photos/${file}`;

/** A lead photograph with up to three more beside it. Nothing when the home has none. */
export function gallery(names: readonly string[]): Safe | '' {
  const [lead, ...more] = photosNamed(names);
  if (!lead) return html`<p class="empty">No photographs were sent with this home.</p>`;
  // Each photograph opens full size.
  return html`<div class="gallery">
<a class="lead" href="${src(lead.file)}" target="_blank" rel="noopener"><img src="${src(lead.file)}" alt="${lead.alt}" width="1600" height="1200"><span class="sr"> (opens full size)</span></a>
${more.length ? html`<div class="more">${more.slice(0, 3).map((p) => html`<a href="${src(p.file)}" target="_blank" rel="noopener"><img src="${src(p.small)}" alt="${p.alt}" width="560" height="420" loading="lazy"><span class="sr"> (opens full size)</span></a>`)}</div>` : ''}
${more.length > 3 ? html`<p class="hint">${more.length - 3} more: ${more.slice(3).map((p, i) => html`${i ? ', ' : ''}<a href="${src(p.file)}" target="_blank" rel="noopener">${p.room}</a>`)}.</p>` : ''}
</div>`;
}

/** A small photograph for the head of a row; a plain tile when the home has none. */
export function thumb(names: readonly string[]): Safe {
  const [first] = photosNamed(names);
  return first
    ? html`<img class="thumb" src="${src(first.small)}" alt="" width="560" height="420" loading="lazy">`
    : html`<span class="thumb thumb-none" aria-hidden="true"></span>`;
}

/** A card's photograph: the first, larger than a thumbnail; a plain tile when the home has none. */
export function cover(names: readonly string[]): Safe {
  const [first] = photosNamed(names);
  return first
    ? html`<img class="cover" src="${src(first.small)}" alt="" width="560" height="420" loading="lazy">`
    : html`<span class="cover thumb-none" aria-hidden="true"></span>`;
}

/** Checkboxes with pictures, for an owner choosing a new home's photographs. */
export function photoPicker(field: string, chosen: readonly string[]): Safe {
  // The gallery, and any photograph the unit already carries from outside it (a demo home's own set).
  const names = [...chosen.filter((n) => byName.has(n) && byName.get(n)!.set !== 'gallery'), ...setNames('gallery')];
  return html`<div class="pick">${names.map((name) => {
    const p = byName.get(name)!;
    return html`<label><input type="checkbox" name="${field}" value="${name}"${chosen.includes(name) ? html` checked` : ''}><img src="${src(p.small)}" alt="${p.alt}" width="560" height="420"></label>`;
  })}</div>`;
}

/** Whether every name is a gallery photograph an owner may choose. */
export function areGalleryPhotos(names: readonly string[]): boolean {
  return names.every((n) => byName.get(n)?.set === 'gallery');
}
