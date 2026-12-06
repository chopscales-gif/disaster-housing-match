/**
 * The line at the top of every page a person signs in to: the staff, owner
 * and administrator screens. The hosted demo replaces it with one saying what
 * the demo is and is not, and a link back to the visitor's copy
 * (src/demo/server.ts); everything else keeps this.
 */
export interface SiteNotice {
  text: string;
  /** A link after the text. `href` is a path on the screen, moved under its base path like every other link. */
  link?: { href: string; label: string };
}

let notice: SiteNotice = { text: 'Synthetic data only.' };

export function siteNotice(): SiteNotice {
  return notice;
}

export function setSiteNotice(next: SiteNotice): void {
  if (!next.text.trim()) throw new Error('The notice cannot be empty.');
  notice = next;
}
