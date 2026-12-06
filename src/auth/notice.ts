/**
 * What frames every page a person signs in to (the staff, owner and
 * administrator screens): the line at the top, the program's name, and in the
 * hosted demo the seats to switch between and the footer's honesty notes. The
 * hosted demo sets all of it (src/demo/server.ts); everything else keeps the
 * plain defaults. src/ui/shell.ts draws it.
 */
export interface Seat {
  /** What the seat is, for example "Caseworker". */
  label: string;
  /** Who sits in it. */
  person: string;
  /** The sign-in identifier of the person, so the seat in use can be shown on screens that keep no names. */
  subject: string;
  /** A path on any screen; the screen moves it under its own path, like every other link. */
  href: string;
}

export interface SiteNotice {
  text: string;
  /** A link after the text. `href` is a path on the screen, moved under its base path like every other link. */
  link?: { href: string; label: string };
  /** The program's name in the masthead, in place of the screen's own name. */
  brand?: string;
  seats?: readonly Seat[];
  /** Lines at the foot of every page. */
  footer?: readonly string[];
}

let notice: SiteNotice = { text: 'Synthetic data only.' };

export function siteNotice(): SiteNotice {
  return notice;
}

export function setSiteNotice(next: SiteNotice): void {
  if (!next.text.trim()) throw new Error('The notice cannot be empty.');
  notice = next;
}
