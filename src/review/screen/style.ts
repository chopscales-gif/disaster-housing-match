/**
 * The one stylesheet every screen serves (staff, owner, administrator, and the
 * hosted demo's own pages), from its own address so a page needs no inline
 * styles. The design follows the portfolio's console design system: light,
 * raised white sheets on a softly washed page, Figtree for text and Lexend for
 * titles, one brand colour (teal) used for marks and the primary action, and
 * colour elsewhere only where it carries a meaning. Rules: no uppercase mini
 * labels, no pills (a state is a dot and words), no coloured stripe down a
 * card's edge, no grid of small bordered cards, sentence case. docs/design-system.md.
 */
export const STYLESHEET = `
@font-face { font-family: "Figtree"; src: url("/assets/fonts/figtree-latin-wght-normal.woff2") format("woff2"); font-weight: 300 900; font-display: swap; }
@font-face { font-family: "Lexend"; src: url("/assets/fonts/lexend-latin-wght-normal.woff2") format("woff2"); font-weight: 300 800; font-display: swap; }

:root {
  color-scheme: light;
  --page: linear-gradient(180deg, #e6f2f4 0, #f3f9fa 14rem, #ffffff 32rem);
  --ink: #fbfdfd;
  --panel: #ffffff;
  --raise: #eef5f7;
  --line: #e2eaee;
  --rule: #cdd9df;
  --control: #7d8e98;
  --text: #182630;
  --dim: #46565f;
  --faint: #5d6d76;
  --brand: #17859a;
  --signal: #11677a;
  --signal-hover: #0d5868;
  --tint: #dff0f3;
  --bar: #b9dfe6;
  --good: #19704a;
  --fair: #8a5a00;
  --poor: #b4213f;
  --held: #11677a;
  --leased: #3a5bc7;
  --paused: #8a5a00;
  --gone: #66727a;
  --shadow-sm: 0 1px 2px rgba(16, 52, 64, 0.07);
  --shadow-md: 0 1px 2px rgba(16, 52, 64, 0.05), 0 10px 28px -14px rgba(16, 52, 64, 0.22);
  --shadow-lg: 0 2px 4px rgba(16, 52, 64, 0.06), 0 18px 44px -14px rgba(16, 52, 64, 0.3);
  --shadow-signal: 0 1px 2px rgba(10, 60, 72, 0.25), 0 8px 18px -8px rgba(17, 103, 122, 0.55);
  --surface-signal: linear-gradient(180deg, #16788c 0%, #0f6175 100%);
  --sans: "Figtree", ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif;
  --display: "Lexend", "Figtree", ui-sans-serif, system-ui, sans-serif;
}
* { box-sizing: border-box; }
html { background: #fff; }
body { margin: 0; font: 400 0.9375rem/1.55 var(--sans); font-variant-numeric: tabular-nums; color: var(--text); background: var(--page) no-repeat, #fff; -webkit-font-smoothing: antialiased; }
img { max-width: 100%; display: block; }
a { color: inherit; text-decoration: underline; text-decoration-color: var(--rule); text-underline-offset: 3px; }
a:hover { text-decoration-color: currentColor; }
a:focus-visible, button:focus-visible, input:focus-visible, select:focus-visible, textarea:focus-visible, summary:focus-visible, .scroll:focus-visible, pre:focus-visible { outline: 3px solid var(--signal); outline-offset: 2px; border-radius: 6px; }
.skip { position: absolute; left: -999px; top: 0; background: #fff; padding: 8px 12px; border-radius: 8px; }
.skip:focus { left: 8px; top: 8px; z-index: 10; }
.sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
code { font-size: 0.875em; background: var(--raise); border-radius: 6px; padding: 0.1em 0.35em; }

/* The shell: a pale demo strip, the masthead with the wordmark and the person, the screen's tabs. */
.wrap { max-width: 78rem; margin: 0 auto; padding-left: 1rem; padding-right: 1rem; }
@media (min-width: 64rem) { .wrap { padding-left: 2rem; padding-right: 2rem; } }
.strip { background: var(--tint); color: var(--text); font-size: 0.8125rem; }
.strip .wrap { display: flex; flex-wrap: wrap; align-items: center; gap: 0.25rem 1rem; padding-top: 0.5rem; padding-bottom: 0.5rem; }
.strip .notice { margin: 0; }
.strip .notice strong { font-weight: 600; }
.seats { display: flex; flex-wrap: wrap; align-items: center; gap: 0.25rem; margin: 0 0 0 auto; padding: 0.125rem; list-style: none; background: rgba(255, 255, 255, 0.7); border: 1px solid var(--bar); border-radius: 999px; }
.seats li { margin: 0; }
.seats a { display: block; padding: 0.25rem 0.75rem; border-radius: 999px; text-decoration: none; font-weight: 500; color: var(--dim); }
.seats a:hover { color: var(--text); background: #fff; }
.seats a[aria-current="true"] { background: #fff; color: var(--text); box-shadow: var(--shadow-sm); font-weight: 600; }
.seats .seats-label { padding: 0 0.5rem 0 0.625rem; color: var(--faint); }
.strip .back { font-weight: 600; }
.masthead { background: rgba(255, 255, 255, 0.82); border-bottom: 1px solid var(--line); }
.masthead .wrap { display: flex; flex-wrap: wrap; align-items: center; gap: 0.75rem 1.5rem; padding-top: 0.875rem; padding-bottom: 0.875rem; }
.wordmark { display: inline-flex; align-items: center; gap: 0.75rem; text-decoration: none; color: var(--text); }
.wordmark svg { width: 2.25rem; height: 2.25rem; flex: none; }
.wordmark .name { display: block; font: 600 1.0625rem/1.2 var(--display); letter-spacing: -0.015em; }
.wordmark .place { display: block; font-size: 0.8125rem; color: var(--faint); }
.who { margin-left: auto; display: flex; flex-wrap: wrap; align-items: center; gap: 0.25rem 1rem; }
.who .person { text-align: right; line-height: 1.3; }
.who .person b { display: block; font-weight: 600; }
.who .person span { font-size: 0.8125rem; color: var(--faint); }
.who form { margin: 0; }
.tabs { border-top: 1px solid var(--line); }
.tabs ul { display: flex; gap: 1.5rem; margin: 0 auto; padding-top: 0; padding-bottom: 0; list-style: none; overflow-x: auto; }
.tabs a { display: inline-block; padding: 0.75rem 0 0.6875rem; border-bottom: 2px solid transparent; text-decoration: none; color: var(--dim); font-weight: 500; white-space: nowrap; }
.tabs a:hover { color: var(--text); }
.tabs a[aria-current="page"] { color: var(--text); border-bottom-color: var(--brand); font-weight: 600; }
main { display: block; padding-top: 2rem; padding-bottom: 3.5rem; }
@media (min-width: 64rem) { main { padding-top: 2.75rem; } }
.foot { border-top: 1px solid var(--line); color: var(--faint); font-size: 0.8125rem; }
.foot .wrap { padding-top: 1.25rem; padding-bottom: 2rem; }
.foot p { margin: 0.25rem 0; max-width: 72ch; }

/* Type. */
h1, .title { font: 600 clamp(1.75rem, 1.35rem + 1.4vw, 2.375rem)/1.12 var(--display); letter-spacing: -0.025em; margin: 0 0 0.75rem; text-wrap: balance; }
.lede, main > h1 + p { max-width: 68ch; font-size: 1.0625rem; color: var(--dim); }
h2 { font: 600 1.0625rem/1.3 var(--display); letter-spacing: -0.015em; margin: 2.25rem 0 0.75rem; padding-bottom: 0.75rem; border-bottom: 1px solid var(--line); }
h3 { font: 600 1rem/1.3 var(--display); letter-spacing: -0.01em; margin: 0 0 0.375rem; }
p { margin: 0.5rem 0; }
.hint { color: var(--faint); font-size: 0.875rem; margin: 0.25rem 0; max-width: 72ch; }
.empty { color: var(--faint); }
.label { font-size: 0.8125rem; color: var(--faint); }

/* Sheets: one per group of like things. Forms that decide something are sheets of their own. */
.panel, form.decision, .scroll, dl.facts { background: var(--panel); border: 1px solid var(--line); border-radius: 18px; box-shadow: var(--shadow-md); }
.panel { padding: 1.25rem 1.5rem; margin: 1rem 0; }
.panel > h2:first-child { margin-top: 0; }
form.decision { padding: 1.25rem 1.5rem 1.375rem; margin: 1rem 0; max-width: 46rem; }
form.decision.wide { max-width: 60rem; }
form.decision h3 { margin-bottom: 0.25rem; }
.grid-2 { display: grid; gap: 1.25rem; }
@media (min-width: 64rem) { .grid-2 { grid-template-columns: minmax(0, 1fr) 24rem; align-items: start; } }

/* Key and value lists. */
dl { display: grid; grid-template-columns: fit-content(40%) minmax(0, 1fr); gap: 0; margin: 0.75rem 0 1.25rem; }
dl > dt, dl > dd { padding: 0.5625rem 0; border-bottom: 1px solid var(--line); margin: 0; }
dl > dt { padding-right: 1.5rem; color: var(--faint); font-size: 0.875rem; font-weight: 400; }
dl > dd { overflow-wrap: anywhere; }
dl > dt:last-of-type, dl > dd:last-of-type { border-bottom: 0; }
dl.facts { padding: 0.5rem 1.5rem; }
@media (max-width: 40rem) { dl { grid-template-columns: minmax(0, 1fr); } dl > dt { border-bottom: 0; padding-bottom: 0; } dl > dd { padding-top: 0.125rem; } }

/* Tables: grey sentence-case headers, hairline rows; a wide one scrolls inside its own sheet. */
.scroll { position: relative; overflow-x: auto; margin: 0.75rem 0 1.25rem; padding: 0.25rem 1.25rem; }
table { border-collapse: collapse; width: 100%; }
th { text-align: left; padding: 0.625rem 1rem 0.625rem 0; border-bottom: 1px solid var(--rule); font-size: 0.8125rem; font-weight: 500; color: var(--faint); white-space: nowrap; vertical-align: bottom; }
td { padding: 0.75rem 1rem 0.75rem 0; border-bottom: 1px solid var(--line); vertical-align: top; }
tr:last-child > td { border-bottom: 0; }
th:last-child, td:last-child { padding-right: 0; }
/* A row's own heading reads like its cells: at the top, wrapping. */
tbody th { vertical-align: top; white-space: normal; font-size: inherit; font-weight: 600; color: var(--text); min-width: 12rem; padding: 0.75rem 1rem 0.75rem 0; border-bottom: 1px solid var(--line); }
tr:last-child > th { border-bottom: 0; }
td ul { margin: 0; padding-left: 1.1rem; }
td ul li + li { margin-top: 0.25rem; }
caption { text-align: left; font-weight: 600; padding: 0.5rem 0; }

/* Forms. */
label { display: block; font-weight: 500; margin-top: 0.875rem; }
fieldset { border: 0; padding: 0; margin: 0.875rem 0 0; min-width: 0; }
legend { font-weight: 600; padding: 0; }
fieldset label { font-weight: 400; margin-top: 0.375rem; display: flex; gap: 0.5rem; align-items: baseline; }
fieldset label input { flex: none; }
input[type=text], input[type=email], input[type=tel], input[type=date], input[type=number], input[type=file], select, textarea {
  display: block; width: 100%; max-width: 28rem; margin-top: 0.3125rem; font: inherit; color: var(--text);
  padding: 0.5625rem 0.75rem; background: #fff; border: 1px solid var(--control); border-radius: 10px;
}
textarea { max-width: 100%; min-height: 6rem; }
input[type=file] { padding: 0.5rem; }
input[type=checkbox], input[type=radio] { width: 1.05rem; height: 1.05rem; accent-color: var(--signal); }
input.long { max-width: 36rem; }
input.short { max-width: 9rem; }
.optional { font-weight: 400; color: var(--faint); }
.field { margin: 0.75rem 0; }
.has-error { border-radius: 12px; background: #fdf3f5; padding: 0.25rem 0.75rem 0.75rem; margin-left: -0.75rem; margin-right: -0.75rem; }
.field-error { color: var(--poor); font-weight: 600; margin: 0.375rem 0 0; }
[aria-invalid=true] { border: 2px solid var(--poor); }
fieldset.anchor { border: 1px solid var(--line); border-radius: 14px; padding: 0.75rem 1rem 1rem; margin: 1rem 0; }
fieldset.anchor legend { padding: 0 0.375rem; }

/* Buttons: a neutral pill, and the one primary action in teal. */
button, a.action, .btn { display: inline-flex; align-items: center; justify-content: center; gap: 0.4rem; margin-top: 1rem; padding: 0.5625rem 1.125rem;
  border-radius: 999px; border: 1px solid var(--rule); background: #fff; box-shadow: var(--shadow-sm); font: 600 0.9375rem/1.2 var(--sans); color: var(--text);
  text-decoration: none; cursor: pointer; transition: border-color 0.11s, background 0.11s; }
button:hover, a.action:hover, .btn:hover { border-color: var(--control); }
button:active, a.action:active { transform: translateY(1px); box-shadow: none; }
button.primary, a.action, .btn-signal { background: var(--surface-signal); border-color: transparent; color: #fff; box-shadow: var(--shadow-signal); }
button.primary:hover, a.action:hover, .btn-signal:hover { border-color: transparent; filter: brightness(1.07); }
form.inline { margin: 0; }
form.inline button { margin-top: 0; padding: 0.375rem 0.875rem; }
.who button { margin-top: 0; padding: 0.375rem 0.875rem; font-size: 0.875rem; }

/* Messages after something was done, and notes. Tinted rounded boxes, no stripe. */
.done, .alert, .info, .note, .status-note { border-radius: 14px; padding: 0.75rem 1rem; margin: 1rem 0; }
.done { background: #e6f3ec; }
.alert { background: #fbe9ed; }
.info, .note { background: var(--raise); }
.done > p, .alert > p, .info > p { margin: 0.25rem 0; }
.done::before, .alert::before { content: ""; float: left; width: 0.5rem; height: 0.5rem; border-radius: 50%; margin: 0.5rem 0.625rem 0 0; }
.done::before { background: var(--good); }
.alert::before { background: var(--poor); }

/* A state said in words, with a dot in its colour. */
.status { display: inline-flex; align-items: baseline; gap: 0.4rem; font-weight: 600; white-space: nowrap; }
.status::before { content: ""; width: 0.5rem; height: 0.5rem; flex: none; border-radius: 50%; background: currentColor; }
.s-good { color: var(--good); } .s-fair { color: var(--fair); } .s-poor { color: var(--poor); }
.s-held { color: var(--held); } .s-leased { color: var(--leased); } .s-paused { color: var(--paused); } .s-gone { color: var(--gone); }

/* Home photos: a lead photo with thumbnails, and a small photo at the head of a row. */
.gallery { display: grid; gap: 0.5rem; margin: 0.75rem 0 1.5rem; }
.gallery img { width: 100%; height: auto; object-fit: cover; border-radius: 14px; background: var(--raise); }
.gallery a { display: block; border-radius: 14px; }
.gallery a:hover img { filter: brightness(1.05); }
.gallery .lead { aspect-ratio: 4 / 3; min-width: 0; }
.gallery .lead img { width: 100%; height: 100%; }
.gallery .more { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 0.5rem; }
.gallery .more img { aspect-ratio: 4 / 3; border-radius: 10px; }
.gallery .more a { border-radius: 10px; }
.gallery > .hint { grid-column: 1 / -1; margin: 0; }
/* Wide: the lead beside a column of three. 3:1 makes the column about as tall as the lead; the lead fills what is left. */
@media (min-width: 48rem) { .gallery { grid-template-columns: minmax(0, 3fr) minmax(0, 1fr); } .gallery .more { grid-template-columns: minmax(0, 1fr); align-content: start; } }
.thumb { display: block; width: 6rem; height: auto; aspect-ratio: 4 / 3; object-fit: cover; border-radius: 10px; background: var(--raise); }
.thumb-none { display: block; background: var(--raise) linear-gradient(135deg, var(--tint), var(--raise)); }
.home { display: grid; grid-template-columns: 6rem minmax(0, 1fr); gap: 0.875rem; align-items: start; }
.home .address { font-weight: 600; }
.home .meta { color: var(--faint); font-size: 0.875rem; }
.credit { color: var(--faint); font-size: 0.8125rem; margin-top: -0.75rem; }
.pick { display: grid; grid-template-columns: repeat(auto-fill, minmax(9rem, 1fr)); gap: 0.625rem; margin-top: 0.5rem; }
.pick label { display: block; margin: 0; position: relative; font-weight: 400; }
.pick input { position: absolute; top: 0.5rem; left: 0.5rem; }
.pick img { display: block; width: 100%; height: auto; aspect-ratio: 4 / 3; object-fit: cover; border-radius: 10px; border: 2px solid transparent; }
.pick input:checked + img { border-color: var(--signal); }
table.answers th, table.answers td { vertical-align: middle; }

/* Maps: drawn light, in a rounded sheet; markers carry a white edge. */
.map { height: 24rem; border-radius: 18px; overflow: hidden; border: 1px solid var(--line); box-shadow: var(--shadow-md); background: #eef2f4; margin: 0.75rem 0 1.25rem; }
.map.tall { height: 30rem; }
.legend { display: flex; flex-wrap: wrap; gap: 0.5rem 1.25rem; font-size: 0.8125rem; color: var(--dim); margin: -0.5rem 0 1rem; }
.legend span::before { content: ""; display: inline-block; width: 0.625rem; height: 0.625rem; border-radius: 50%; border: 2px solid #fff; box-shadow: 0 0 0 1px rgba(0,0,0,0.15); margin-right: 0.375rem; vertical-align: -1px; }
.legend .k-home::before { background: #17859a; } .legend .k-held::before { background: #0d4f5e; } .legend .k-leased::before { background: #3a5bc7; }
.legend .k-family::before { background: #c2410c; } .legend .k-place::before { background: #f59e0b; }
.maplibregl-ctrl-attrib { font-size: 11px; }

/* The caseworker's board and a hold. */
.toolbar { display: flex; flex-wrap: wrap; align-items: center; gap: 0.75rem 1rem; margin: 1.25rem 0 1rem; }
.toolbar .btn, .toolbar button { margin-top: 0; }
.toolbar .hint { flex: 1 1 22rem; margin: 0; }
td form.inline button { background: var(--surface-signal); border-color: transparent; color: #fff; box-shadow: var(--shadow-signal); }
details summary { cursor: pointer; color: var(--dim); font-weight: 500; }
details[open] summary { margin-bottom: 0.375rem; }
.hold-top { margin: 0.5rem 0 1rem; }
@media (min-width: 64rem) { .hold-top { grid-template-columns: minmax(0, 1.15fr) minmax(0, 1fr); } }
.hold-top .gallery { margin: 0; grid-template-columns: minmax(0, 1fr); }
.hold-top .gallery .more { grid-template-columns: repeat(3, minmax(0, 1fr)); }
.hold-top .map { height: 22rem; margin: 0; }
.hold-top .legend { margin: 0.625rem 0 0; }

/* A caseworker's families and homes: cards of homes, a family's standing, a panel beside the photographs. */
.cards { display: grid; grid-template-columns: repeat(auto-fill, minmax(15rem, 1fr)); gap: 1rem; margin: 0.75rem 0 1.25rem; padding: 0; list-style: none; }
.card { display: flex; flex-direction: column; margin: 0; background: var(--panel); border: 1px solid var(--line); border-radius: 16px; box-shadow: var(--shadow-md); overflow: hidden; }
.card > a { display: block; }
.cover { display: block; width: 100%; height: auto; aspect-ratio: 4 / 3; object-fit: cover; background: var(--raise); }
.card-body { display: flex; flex-direction: column; gap: 0.25rem; padding: 0.75rem 1rem 1rem; }
.address { font-weight: 600; }
a.address { text-decoration-color: var(--rule); }
.address.big { font: 600 1.25rem/1.3 var(--display); margin: 0 0 0.25rem; }
.meta { display: block; color: var(--faint); font-size: 0.875rem; }
.note-line { margin-top: 0.375rem; font-size: 0.875rem; font-weight: 500; color: var(--signal); }
.standing { display: flex; flex-direction: column; gap: 0.125rem; }
.panel.pad { padding: 1.25rem 1.5rem; }
.panel.pad > p:first-child { margin-top: 0; }
.panel.pad .toolbar { margin-bottom: 0.25rem; }
form.give { display: inline-flex; align-items: center; gap: 0.5rem; }
form.give select { margin: 0; width: auto; }
details.why { margin: 0 0 1rem; }
.legend .k-other::before { background: #7d8e98; }
td .meta, td form.inline { margin-top: 0.25rem; }

/* A list of homes on a phone: each row stacks into a block, so an address is not squeezed into a one-word column. */
@media (max-width: 40rem) {
  table.stack thead { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
  table.stack, table.stack tbody, table.stack tr, table.stack td { display: block; width: 100%; }
  table.stack tr { padding: 0.875rem 0; border-bottom: 1px solid var(--line); }
  table.stack tr:last-child { border-bottom: 0; }
  table.stack td { border: 0; padding: 0.25rem 0; }
  table.stack caption { display: block; }
}

/* The demo's own front pages. */
.hero { display: grid; gap: 2rem; align-items: center; padding: 1rem 0 0.5rem; }
@media (min-width: 64rem) { .hero { grid-template-columns: minmax(0, 1.05fr) minmax(0, 1fr); } }
.hero h1 { font-size: clamp(2.1rem, 1.6rem + 2vw, 3.1rem); }
.hero .lede { font-size: 1.125rem; }
.hero img { border-radius: 22px; aspect-ratio: 4 / 3; object-fit: cover; box-shadow: var(--shadow-lg); }
.screens { display: grid; gap: 1rem; margin: 1.5rem 0 0; padding: 0; list-style: none; }
@media (min-width: 56rem) { .screens { grid-template-columns: repeat(3, minmax(0, 1fr)); } }
.screens li { margin: 0; }
.screens a { display: block; height: 100%; padding: 1.25rem 1.5rem; text-decoration: none; background: var(--panel); border: 1px solid var(--line); border-radius: 18px; box-shadow: var(--shadow-md); transition: box-shadow 0.15s, transform 0.15s; }
.screens a:hover { box-shadow: var(--shadow-lg); transform: translateY(-1px); }
.screens b { display: block; font: 600 1.125rem/1.3 var(--display); }
.screens span { display: block; color: var(--dim); margin-top: 0.375rem; }
.screens .as { color: var(--faint); font-size: 0.875rem; margin-top: 0.75rem; }
.steps { counter-reset: step; list-style: none; padding: 0; margin: 0.5rem 0; }
.steps li { counter-increment: step; position: relative; padding: 0.625rem 0 0.625rem 2.5rem; border-bottom: 1px solid var(--line); }
.steps li:last-child { border-bottom: 0; }
.steps li::before { content: counter(step); position: absolute; left: 0; top: 0.625rem; width: 1.75rem; height: 1.75rem; border-radius: 50%; background: var(--tint); color: var(--signal); font-weight: 600; display: grid; place-items: center; font-size: 0.875rem; }
.people { list-style: none; padding: 0; margin: 1rem 0; display: grid; gap: 0.625rem; max-width: 34rem; }
.people a.action { margin: 0; min-width: 14rem; justify-content: flex-start; }
.people li { display: flex; flex-wrap: wrap; align-items: center; gap: 0.25rem 1rem; }
`;
