/**
 * The line at the top of every page a person signs in to: the staff, owner
 * and administrator screens. The hosted demo replaces it with one saying what
 * the demo is and is not (src/demo/server.ts); everything else keeps this.
 */
let notice = 'Synthetic data only.';

export function siteNotice(): string {
  return notice;
}

export function setSiteNotice(text: string): void {
  if (!text.trim()) throw new Error('The notice cannot be empty.');
  notice = text;
}
