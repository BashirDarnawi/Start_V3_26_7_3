#!/usr/bin/env node
// Bug hunt round 5, cross-file review, src/12g-statement.js (the Customer statement, view `statement`):
//  #15 Desktop Chrome and Edge send a change for every digit typed into a date box ("0002-10-05",
//      "0020-10-05", "0202-10-05" on the way to 2026). The From / To day boxes applied each one and redrew
//      the page, which replaced the box being typed in: a year typed into an empty box set the period to
//      the year 202, a retyped year dropped the period at its first digit, and the second digit of a day
//      went into another part of the new box. Round 5 fixed the same bug only in the Daily summary (#95).
//      As there, a day typed into a period box is now applied on Enter or when the box is left, a day
//      picked from the calendar at once, and a year before 1900 (a year still being typed) is never a day.
// The boxes are driven through the handlers the page draws on them, fired the way a browser fires them,
// and render() redraws them the way the app's render() does (src/12-views.js).
// Loads the authoritative src/ fragments (main manifest, then the two lazy files), never a bundle.
// Run: node scripts/bughunt/r5x-12g_statement.test.js
'use strict';
const fs = require('fs');
const path = require('path');
const loadBrowserSource = require('../helpers/load-browser-source.js');

process.env.TZ = 'Africa/Tripoli';
const root = path.resolve(__dirname, '../..');
const src = file => fs.readFileSync(path.join(root, 'src', file), 'utf8');
let failed = 0;
function check(name, ok, detail = '') {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${!ok && detail ? ` -- ${detail}` : ''}`);
  if (!ok) failed += 1;
}
// A scenario that throws is a failure, not a crash.
function scenario(name, fn) {
  try { fn(); } catch (error) { check(`${name} (threw)`, false, String(error && error.message || error)); }
}

// A fixed local noon in October 2026: the same calendar day in every time zone.
const day = n => new Date(2026, 9, n, 12).toISOString();
const FROM = 'statement-from';
const TO = 'statement-to';
const receipt = n => ({ id: `r${n}`, customerId: 'c1', serialNumber: `S${n}`, status: 'Paid', isPaid: true, amountUSD: 10, amountLocal: 50, exchangeRate: 5, payments: [], transfers: [], createdAt: day(n), createdBy: 'admin' });

// An attribute as the browser reads it.
const unescapeAttr = text => text.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
const attrOf = (tag, name) => { const m = tag.match(new RegExp(`\\s${name}="([^"]*)"`)); return m ? unescapeAttr(m[1]) : ''; };
const boxTag = (html, id) => (html.match(new RegExp(`<input type="date" id="${id}"[^>]*>`)) || [''])[0];
const countLine = html => (html.match(/data-statement-count>([^<]*)</) || [])[1] || '';

// What the app's render() does to the page: the same HTML leaves the page alone; otherwise the boxes are
// new elements holding the drawn value, a typed value survives only where the drawn value did not change,
// and the box that had the focus gets it back by its id.
function draw(f) {
  const html = String(f.sandbox.renderStatementView());
  if (html === f.html) return;
  f.html = html;
  const doc = f.sandbox.document;
  const focused = doc.activeElement && doc.activeElement.id;
  const boxes = {};
  for (const id of [FROM, TO]) {
    const tag = boxTag(html, id);
    if (!tag) continue;
    const drawn = attrOf(tag, 'value');
    const old = f.boxes[id];
    boxes[id] = {
      id, tagName: 'INPUT', type: 'date', defaultValue: drawn,
      value: old && old.value !== old.defaultValue && old.defaultValue === drawn ? old.value : drawn,
      on: { change: attrOf(tag, 'onchange'), keydown: attrOf(tag, 'onkeydown'), blur: attrOf(tag, 'onblur') }
    };
  }
  f.boxes = boxes;
  if (focused === FROM || focused === TO) doc.activeElement = boxes[focused] || null;
}

function fixture() {
  const f = loadBrowserSource();
  f.run(src('12e-tracking-core.js'));
  f.run(src('12g-statement.js'));
  // The app escapes through a DOM node; the sandbox has none.
  f.run("Security.escapeHtml = s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\"/g, '&quot;').replace(/'/g, '&#39;')");
  f.files = [];
  f.sandbox.downloadFile = (content, name) => { f.files.push({ content, name }); return true; };
  const s = f.state;
  s.defaultExchangeRate = 5;
  s.customers = [{ id: 'c1', name: 'Mona', phones: [], joinDate: day(1) }];
  s.receipts = [receipt(3), receipt(5), receipt(7), receipt(15)];
  s.ads = [];
  s.pages = [];
  s.currentView = 'statement';
  // The clock the page reads (Date.now), moved on by the test.
  f.sandbox.__later = 0;
  f.run('(() => { const real = Date.now.bind(Date); Date.now = () => real() + __later; })()');
  // The page: its two boxes, the focus, and the checks a blur leaves for a moment later.
  f.boxes = {};
  f.html = '';
  f.sandbox.document.activeElement = null;
  f.sandbox.document.getElementById = id => f.boxes[id] || null;
  f.timers = [];
  f.sandbox.setTimeout = fn => { f.timers.push(fn); return f.timers.length; };
  f.flush = () => { while (f.timers.length) f.timers.splice(0).forEach(fn => fn()); };
  f.renders = 0;
  f.sandbox.render = () => { f.renders += 1; draw(f); };
  f.run("_statementCustomerId = 'c1'");
  draw(f);
  return f;
}

// A handler the page drew, run the way a browser runs it: `this` is the box, `event` the event.
function fire(f, id, type, extra = {}) {
  const box = f.boxes[id];
  const code = box && box.on[type];
  if (!code) return;
  f.sandbox.__box = box;
  f.sandbox.__event = { type, target: box, ...extra };
  f.run(`(function (event) { ${code} }).call(__box, __event)`);
}
// One key as Chrome handles it: keydown, then the box takes the key, then a change if its value moved.
function key(f, id, name, value) {
  fire(f, id, 'keydown', { key: name });
  const box = f.boxes[id];
  if (value === undefined || box.value === value) return;
  box.value = value;
  fire(f, id, 'change');
}
// A day picked from the calendar: no key, only the change.
function pick(f, id, value) {
  f.boxes[id].value = value;
  fire(f, id, 'change');
}
const focus = (f, id) => { f.sandbox.document.activeElement = id ? f.boxes[id] : { id: 'elsewhere', tagName: 'BUTTON' }; };
// Leaving the box: it blurs, and the focus is somewhere else when the page looks a moment later.
function leave(f, id) { focus(f, null); fire(f, id, 'blur'); f.flush(); }
const from = f => f.run('_statement.from');
const to = f => f.run('_statement.to');

// ---- #15 a year typed into an empty box (the finding's example) ----------------------------------
scenario('#15 a year into an empty box', () => {
  const f = fixture();
  check('#15 the page starts with every date', countLine(f.html) === '4 rows, every date', countLine(f.html));
  focus(f, FROM);
  // 10/05/2026 typed into an empty box: month and day give no value until the year has a digit.
  for (const name of ['1', '0', '0', '5']) key(f, FROM, name, '');
  const seen = [];
  for (const [name, value] of [['2', '0002-10-05'], ['0', '0020-10-05'], ['2', '0202-10-05'], ['6', '2026-10-05']]) {
    key(f, FROM, name, value);
    seen.push(`${value}: from '${from(f)}', ${f.renders} draw(s), "${countLine(f.html)}"`);
  }
  check('#15 typing the year applies nothing and redraws nothing (no period on the year 202)',
    f.renders === 0 && from(f) === '' && countLine(f.html) === '4 rows, every date', seen.join(' | '));
  check('#15 the box keeps the day being typed, and the focus', f.boxes[FROM].value === '2026-10-05' && f.sandbox.document.activeElement === f.boxes[FROM], f.boxes[FROM].value);
  key(f, FROM, 'Enter');
  check('#15 Enter applies the typed day, with one draw', from(f) === '2026-10-05' && f.renders === 1 && countLine(f.html) === '3 of 4 rows, from 5 Oct 2026', `from '${from(f)}', ${f.renders} draw(s), "${countLine(f.html)}"`);
  check('#15 the box shows the day applied', f.boxes[FROM].value === '2026-10-05', f.boxes[FROM].value);
});

// ---- #15 retyping the year of a period that is set ------------------------------------------------
scenario('#15 retyping a year', () => {
  const f = fixture();
  focus(f, FROM);
  pick(f, FROM, '2026-10-05');
  check('#15 a day picked from the calendar is applied at once', from(f) === '2026-10-05' && f.renders === 1 && countLine(f.html) === '3 of 4 rows, from 5 Oct 2026', `from '${from(f)}', ${f.renders} draw(s)`);
  // 2025 typed over the year part.
  const kept = [];
  for (const [name, value] of [['2', '0002-10-05'], ['0', '0020-10-05'], ['2', '0202-10-05'], ['5', '2025-10-05']]) {
    key(f, FROM, name, value);
    kept.push(`'${from(f)}'`);
  }
  check('#15 the period is not dropped at the first digit of the year, nor moved while typing',
    kept.every(value => value === "'2026-10-05'") && f.renders === 1 && countLine(f.html) === '3 of 4 rows, from 5 Oct 2026', `${kept.join(', ')}; ${f.renders} draw(s)`);
  // While the typed day waits, the file carries the period on screen.
  f.sandbox.statementDownloadCsv();
  const lines = (f.files[0] ? f.files[0].content : '').trim().split('\n').slice(1);
  check('#15 meanwhile the file carries the rows of the period on screen', lines.length === 3 && !lines.some(line => line.includes(',Receipt,"S3",')), lines.join(' / '));
  leave(f, FROM);
  check('#15 leaving the box applies the typed day', from(f) === '2025-10-05' && f.renders === 2 && countLine(f.html) === '4 of 4 rows, from 5 Oct 2025', `from '${from(f)}', ${f.renders} draw(s), "${countLine(f.html)}"`);
  leave(f, FROM);
  check('#15 leaving it again with nothing typed draws nothing more', f.renders === 2, `${f.renders} draw(s)`);
});

// ---- #15 two digits of a day, in the To box -------------------------------------------------------
scenario('#15 two digits of a day', () => {
  const f = fixture();
  focus(f, TO);
  pick(f, TO, '2026-10-07');
  // "15" typed into the day part: Chrome reports the 1st after "1" and the 15th after "5".
  key(f, TO, '1', '2026-10-01');
  check('#15 the first digit of a day is not applied as the 1st', to(f) === '2026-10-07' && f.renders === 1 && f.boxes[TO].value === '2026-10-01', `to '${to(f)}', ${f.renders} draw(s)`);
  key(f, TO, '5', '2026-10-15');
  // The window losing focus blurs the box but leaves it focused: the typing is not over.
  fire(f, TO, 'blur');
  f.flush();
  check('#15 the window losing focus does not apply a half-typed day', to(f) === '2026-10-07' && f.renders === 1, `to '${to(f)}', ${f.renders} draw(s)`);
  leave(f, TO);
  check('#15 leaving the box applies the day typed in it, the 15th', to(f) === '2026-10-15' && f.renders === 2 && countLine(f.html) === '4 of 4 rows, up to 15 Oct 2026', `to '${to(f)}', ${f.renders} draw(s), "${countLine(f.html)}"`);
});

// ---- #15 a live-sync redraw while typing ----------------------------------------------------------
scenario('#15 a redraw while typing', () => {
  const f = fixture();
  focus(f, FROM);
  pick(f, FROM, '2026-10-05');
  key(f, FROM, '1', '2026-10-01');
  // Live sync brings a receipt: render() replaces the box (the old one blurs) and focuses its new copy.
  fire(f, FROM, 'blur');
  f.state.receipts.push(receipt(9));
  f.sandbox.render();
  f.flush();
  check('#15 a redraw that replaces the box does not apply the half-typed day', from(f) === '2026-10-05' && countLine(f.html) === '4 of 5 rows, from 5 Oct 2026', `from '${from(f)}', "${countLine(f.html)}"`);
  check('#15 the new box keeps the typing and the focus', f.boxes[FROM].value === '2026-10-01' && f.sandbox.document.activeElement === f.boxes[FROM], f.boxes[FROM].value);
  key(f, FROM, '5', '2026-10-15');
  key(f, FROM, 'Enter');
  check('#15 and the typing goes on in the new box', from(f) === '2026-10-15' && countLine(f.html) === '1 of 5 rows, from 15 Oct 2026', `from '${from(f)}', "${countLine(f.html)}"`);
});

// ---- #15 the calendar ------------------------------------------------------------------------------
scenario('#15 the calendar', () => {
  const f = fixture();
  focus(f, FROM);
  key(f, FROM, 'ArrowLeft');
  f.sandbox.__later += 5000;
  pick(f, FROM, '2026-10-07');
  check('#15 a pick some seconds after a key is applied at once', from(f) === '2026-10-07' && f.renders === 1, `from '${from(f)}', ${f.renders} draw(s)`);
  // A key in one box does not hold back a pick in the other.
  key(f, FROM, 'Tab');
  focus(f, TO);
  pick(f, TO, '2026-10-15');
  check('#15 a key in the From box does not hold back a pick in the To box', to(f) === '2026-10-15' && f.renders === 2 && countLine(f.html) === '2 of 4 rows, 7 Oct 2026 to 15 Oct 2026', `to '${to(f)}', ${f.renders} draw(s), "${countLine(f.html)}"`);
});

// ---- #15 a year before 1900, and an emptied box ----------------------------------------------------
scenario('#15 a year before 1900', () => {
  const f = fixture();
  // From code, with no box focused (the way a phone's picker arrives): applied at once, years checked.
  f.sandbox.statementSetFrom('0202-10-05');
  check('#15 a year before 1900 is no period day', from(f) === '' && countLine(f.html) === '4 rows, every date', `from '${from(f)}', "${countLine(f.html)}"`);
  f.sandbox.statementSetFrom('2026-10-05');
  f.sandbox.statementSetFrom('1899-12-31');
  check('#15 nor does it move a period that is set', from(f) === '2026-10-05' && f.boxes[FROM].value === '2026-10-05', `from '${from(f)}'`);
  f.sandbox.statementSetTo('1900-01-01');
  check('#15 1900 and after are days', to(f) === '1900-01-01', `to '${to(f)}'`);

  const g = fixture();
  focus(g, FROM);
  pick(g, FROM, '2026-10-05');
  for (const [name, value] of [['2', '0002-10-05'], ['0', '0020-10-05'], ['2', '0202-10-05']]) key(g, FROM, name, value);
  key(g, FROM, 'Enter');
  check('#15 Enter on a half-typed year keeps the period and puts its day back in the box',
    from(g) === '2026-10-05' && g.boxes[FROM].value === '2026-10-05' && countLine(g.html) === '3 of 4 rows, from 5 Oct 2026', `from '${from(g)}', box '${g.boxes[FROM].value}', "${countLine(g.html)}"`);
  // The year part emptied, then the box left: that end of the period is gone, as the empty box says.
  key(g, FROM, 'Backspace', '');
  leave(g, FROM);
  check('#15 an emptied box is no limit', from(g) === '' && g.boxes[FROM].value === '' && countLine(g.html) === '4 rows, every date', `from '${from(g)}', box '${g.boxes[FROM].value}', "${countLine(g.html)}"`);
});

// ---- #15 leaving one box for the other -------------------------------------------------------------
scenario('#15 from one box to the other', () => {
  const f = fixture();
  focus(f, FROM);
  key(f, FROM, '1', '0001-10-05');
  key(f, FROM, '9', '0019-10-05');
  key(f, FROM, '9', '0199-10-05');
  key(f, FROM, '9', '1999-10-05');
  key(f, FROM, '2', '0002-10-05');
  key(f, FROM, '0', '0020-10-05');
  key(f, FROM, '2', '0202-10-05');
  key(f, FROM, '6', '2026-10-05');
  // Tab (or a click) into the To box: the From box blurs and the To box has the focus.
  key(f, FROM, 'Tab');
  focus(f, TO);
  fire(f, FROM, 'blur');
  f.flush();
  check('#15 leaving the From box for the To box applies the day typed in From',
    from(f) === '2026-10-05' && f.renders === 1 && countLine(f.html) === '3 of 4 rows, from 5 Oct 2026', `from '${from(f)}', ${f.renders} draw(s), "${countLine(f.html)}"`);
  check('#15 and the focus is in the redrawn To box', f.sandbox.document.activeElement === f.boxes[TO], String(f.sandbox.document.activeElement && f.sandbox.document.activeElement.id));
  pick(f, TO, '2026-10-07');
  check('#15 a day then picked in the To box is applied at once', to(f) === '2026-10-07' && countLine(f.html) === '2 of 4 rows, 5 Oct 2026 to 7 Oct 2026', `to '${to(f)}', "${countLine(f.html)}"`);
});

// ---- #15 the drawn boxes, and sign-out -------------------------------------------------------------
scenario('#15 the drawn boxes', () => {
  const f = fixture();
  for (const [id, which, setter] of [[FROM, 'from', 'statementSetFrom'], [TO, 'to', 'statementSetTo']]) {
    const tag = boxTag(f.html, id);
    // Only the box's own literal, the key's name and the box's value: never a stored value (spec: literal
    // arguments, this.value, this.checked, this.dataset.*; event.key as in the Daily summary's box).
    check(`#15 the ${id} box sends its changes, its keys and its blur, with no stored value in them`,
      attrOf(tag, 'onchange') === `${setter}(this.value)`
      && attrOf(tag, 'onkeydown') === `statementPeriodKey('${which}', event.key, this.value)`
      && attrOf(tag, 'onblur') === `statementPeriodLeave('${which}')`, tag);
  }
});

scenario('#15 sign-out', () => {
  const f = fixture();
  focus(f, FROM);
  key(f, FROM, '1', '2026-10-01');   // a key, and a day waiting in the box
  f.sandbox.trackingReset();          // sign-out
  f.run("_statementCustomerId = 'c1'");
  f.sandbox.render();
  focus(f, FROM);
  pick(f, FROM, '2026-10-05');
  check('#15 sign-out forgets the keys of the last account: the next one\'s pick is applied at once', from(f) === '2026-10-05', `from '${from(f)}'`);
});

if (failed) { console.error(`${failed} check(s) failed`); process.exit(1); }
console.log('all ok');
