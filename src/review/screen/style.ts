/** The screen's one stylesheet, served from its own address so the page needs no inline styles. */
export const STYLESHEET = `
:root { color-scheme: light; }
* { box-sizing: border-box; }
body { margin: 0; font: 16px/1.5 system-ui, -apple-system, "Segoe UI", Roboto, Helvetica, Arial, sans-serif; color: #1b1b1b; background: #fff; }
a { color: #005ea2; }
a:visited { color: #54278f; }
a:focus, button:focus, input:focus, textarea:focus, pre:focus, .scroll:focus { outline: 3px solid #2491ff; outline-offset: 2px; }
.skip { position: absolute; left: -999px; top: 0; background: #fff; padding: 8px 12px; }
.skip:focus { left: 8px; top: 8px; z-index: 1; }
.notice { background: #1b1b1b; color: #fff; margin: 0; padding: 6px 16px; font-size: 14px; }
.top { background: #162e51; color: #fff; padding: 12px 16px; }
.top p { margin: 0; }
.top .title { font-size: 20px; font-weight: 700; }
.top a { color: #fff; }
nav ul { list-style: none; margin: 8px 0 0; padding: 0; display: flex; flex-wrap: wrap; gap: 20px; }
main { max-width: 1100px; margin: 0 auto; padding: 16px; }
h1 { font-size: 28px; line-height: 1.2; margin: 8px 0 12px; }
h2 { font-size: 21px; margin: 28px 0 8px; }
table { border-collapse: collapse; width: 100%; margin: 8px 0 16px; }
/* A wide table scrolls inside its own box, so the page itself never scrolls sideways. */
/* Positioned, so that text hidden for screen readers inside a wide table is clipped with the table and does not widen the page. */
.scroll { position: relative; overflow-x: auto; margin: 8px 0 16px; }
.scroll table { margin: 0; }
caption { text-align: left; font-weight: 700; padding: 4px 0; }
th, td { border: 1px solid #a9aeb1; padding: 6px 8px; text-align: left; vertical-align: top; }
thead th { background: #f0f0f0; }
dl { display: grid; grid-template-columns: fit-content(40%) minmax(0, 1fr); gap: 4px 16px; margin: 8px 0 16px; }
@media (max-width: 600px) { dl { grid-template-columns: minmax(0, 1fr); } dd { margin-bottom: 8px; } }
dt { font-weight: 700; }
dd { margin: 0; overflow-wrap: anywhere; }
pre { background: #f0f0f0; border: 1px solid #a9aeb1; padding: 12px; overflow: auto; max-height: 480px; font-size: 14px; }
form.decision { border: 1px solid #a9aeb1; padding: 12px 16px; margin: 12px 0; max-width: 720px; }
form.decision h3 { margin: 0 0 4px; font-size: 18px; }
label { display: block; font-weight: 700; margin-top: 8px; }
fieldset { border: 0; padding: 0; margin: 8px 0; }
legend { font-weight: 700; padding: 0; }
fieldset label { font-weight: 400; margin-top: 4px; }
textarea { width: 100%; min-height: 84px; font: inherit; padding: 6px; border: 1px solid #565c65; }
input[type=text] { display: block; width: 14em; max-width: 100%; font: inherit; padding: 6px; border: 1px solid #565c65; }
button { font: inherit; font-weight: 700; margin-top: 10px; padding: 8px 16px; border: 0; border-radius: 4px; background: #005ea2; color: #fff; cursor: pointer; }
form.inline { margin: 0; }
form.inline button { margin-top: 0; padding: 4px 12px; }
/* Read out by a screen reader and not shown: what tells one row's button from the next. */
.sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
.signout { margin-top: 8px; display: flex; flex-wrap: wrap; align-items: center; gap: 8px 16px; }
.signout button { margin-top: 0; padding: 4px 12px; background: #fff; color: #162e51; }
a.action, a.action:visited { display: inline-block; font-weight: 700; padding: 8px 16px; border-radius: 4px; background: #005ea2; color: #fff; text-decoration: none; }
.hint { color: #454545; margin: 2px 0; }
.alert { border-left: 8px solid #b50909; background: #f4e3db; padding: 10px 14px; margin: 12px 0; }
.done { border-left: 8px solid #00a91c; background: #ecf3ec; padding: 10px 14px; margin: 12px 0; }
.info { border-left: 8px solid #00bde3; background: #e7f6f8; padding: 10px 14px; margin: 12px 0; }
.empty { color: #454545; font-style: italic; }
select { display: block; font: inherit; padding: 6px; border: 1px solid #565c65; max-width: 100%; }
form.decision.wide { max-width: 900px; }
fieldset.anchor { border: 1px solid #a9aeb1; padding: 8px 12px; margin: 12px 0; }
.field-error { color: #b50909; font-weight: 700; margin: 2px 0; }
.has-error { border-left: 4px solid #b50909; padding-left: 8px; }
[aria-invalid=true] { border: 2px solid #b50909; }
`;
