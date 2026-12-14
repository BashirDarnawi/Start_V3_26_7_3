#!/usr/bin/env node
// Round 5, src/12f-today.js (Daily summary):
//  #93 "The same money, in dollars" and "The same debt, in dollars" called the dollar total the same money
//      as the dinar total, though a receipt with dinars and no dollars adds nothing to it (800 LYD read as
//      $100). The dollar figures are named for what they are, and a counted note names the rows that add
//      nothing to them. Nothing is converted.
//  #95 Desktop Chrome and Edge send a change for every digit typed into a date box. Each one redrew the
//      screen or put the shown day back in the box, so a year could never be typed and "15" landed on the
//      1st. A typed day is now applied on Enter or when the box is left, a calendar pick at once, and a
//      year before 1900 (a year still being typed) is never a day.
//  #96 After midnight, with nothing redrawn, the money download and "Previous day" read the new day, not
//      the day still on screen ("Nothing to download" beside listed receipts; Previous stayed put).
// Loads the authoritative src/ fragments (main manifest, then the two lazy files), never a bundle.
// Run: node scripts/bughunt/r5-12f_today.test.js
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
// A scenario that throws (a function the fix adds is missing) is a failure, not a crash.
function scenario(name, fn) {
  try { fn(); } catch (error) { check(`${name} (threw)`, false, String(error && error.message || error)); }
}

function fixture() {
  const f = loadBrowserSource();
  f.run(src('12e-tracking-core.js'));
  f.run(src('12f-today.js'));
  // The app escapes through a DOM node; the sandbox has none.
  f.run("Security.escapeHtml = s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\"/g, '&quot;').replace(/'/g, '&#39;')");
  f.notes = [];
  f.sandbox.showNotification = (title, body, kind) => { f.notes.push({ title, body, kind }); };
  f.renders = 0;
  f.sandbox.render = () => { f.renders += 1; };
  f.files = [];
  f.sandbox.downloadFile = (content, name, type) => { f.files.push({ content, name, type }); return true; };
  f.state.currentView = 'today';
  f.state.currentUser = { id: 'admin', name: 'Owner', role: 'Admin', permissions: {} };
  f.state.users = [f.state.currentUser];
  f.state.customers = [{ id: 'c1', name: 'Mona Trading', createdBy: 'admin' }, { id: 'c2', name: 'Salem Shop', createdBy: 'admin' }];
  f.state.walletTransactions = [];
  f.today = f.sandbox.getTodayDateString();
  f.shift = days => f.sandbox.trackingShiftDay(f.today, days);
  f.draw = () => String(f.sandbox.renderTodayView());
  f.show = day => { f.run(`_today.day = ${JSON.stringify(day === f.today ? '' : day)}`); return f.draw(); };
  return f;
}
// A moment on a local calendar day, as the server stores it.
const at = (dayKey, hour = 12, minute = 0) => { const [y, m, d] = dayKey.split('-').map(Number); return new Date(y, m - 1, d, hour, minute).toISOString(); };
const section = (html, id) => { const start = html.indexOf(`data-today-section="${id}"`); if (start < 0) return ''; const end = html.indexOf('</section>', start); return html.slice(start, end); };
const paid = (id, day, lyd, usd, extra = {}) => ({ id, customerId: 'c1', status: 'Paid', isPaid: true, amountLocal: lyd, amountUSD: usd, exchangeRate: 5, createdAt: at(day), finalReceiptNo: `S${id.replace(/\D/g, '') || 1}`, paymentMethod: 'Cash (LYD)', createdBy: 'admin', ...extra });
const unpaid = (id, day, lyd, usd, extra = {}) => ({ id, customerId: 'c2', status: 'Not Paid', isPaid: false, amountLocal: lyd, amountUSD: usd, exchangeRate: 5, createdAt: at(day), tempReceiptNo: `T${id.replace(/\D/g, '') || 1}`, createdBy: 'admin', ...extra });

// The date box as the page holds it: a value, focus, and blur checks that run when the test says so.
function withBox(f, value) {
  f.box = { id: 'today-day', value };
  f.boxInPage = true;
  f.sandbox.document.getElementById = id => (id === 'today-day' && f.boxInPage ? f.box : null);
  f.focus = el => { f.sandbox.document.activeElement = el; };
  f.timers = [];
  f.sandbox.setTimeout = fn => { f.timers.push(fn); return f.timers.length; };
  f.flush = () => f.timers.splice(0).forEach(fn => fn());
  // What Chrome does for one key: keydown first, then the new value, then a change event.
  f.type = (key, value) => { f.sandbox.todayDayKey(key, f.box.value); f.box.value = value; f.sandbox.todaySetDay(value); };
  return f;
}

// ---- #93 the dollar total is not called the same money as the dinar total ------------------------
scenario('#93', () => {
  const f = fixture();
  const day = f.shift(-1);
  f.state.receipts = [
    { id: 'm1', customerId: 'c1', status: 'Paid', isPaid: true, amountLocal: 300, createdAt: at(day, 9) },              // old: dinars only
    paid('m2', day, 500, 100, { createdAt: at(day, 10) }),
    { id: 'm3', customerId: 'c1', isPaid: true, createdAt: at(day, 11) },                                               // old: no amount at all
    { id: 'm4', customerId: 'c2', status: 'Paid', amountUSD: 40, exchangeRate: 6, createdAt: at(day, 12) },             // old: dollars only, at its rate
    { id: 'n1', customerId: 'c2', status: 'Not Paid', isPaid: false, amountLocal: 500, exchangeRate: 1, createdAt: at(day, 13) },  // a rate of 1: the old placeholder, never converted
    unpaid('n2', day, 500, 100, { createdAt: at(day, 14) })
  ];
  const html = f.show(day);
  const money = section(html, 'money');
  const sum = f.sandbox.todayMoneyIn(day);
  check('#93 the money card keeps both totals of the Home card\'s rule', Math.abs(sum.lyd - 1040) < 1e-9 && Math.abs(sum.usd - 140) < 1e-9 && money.includes('1,040.00 LYD') && money.includes('$140.00'), money.slice(0, 700));
  check('#93 the dollar total is not called "the same money"', !money.includes('The same money') && money.includes('<span>Recorded in dollars</span><strong><bdi>$140.00</bdi>'), money.slice(0, 700));
  check('#93 a counted note names the receipts with dinars and no dollars (the blank one has its own note)',
    money.includes('data-today-no-usd') && money.includes('Receipts here with no dollar amount: 1. They add nothing to the dollar total.') && money.includes('no recorded amount: 1.'), money.slice(0, 1400));
  const rowOf = id => { const start = money.indexOf(`data-today-money="${id}"`); return start < 0 ? '' : money.slice(start, money.indexOf('</li>', start)); };
  check('#93 nothing is converted: the dinar-only receipt still shows no dollars', rowOf('m1').includes('300.00 LYD') && !rowOf('m1').includes('$'), rowOf('m1'));
  const card = section(html, 'receipts');
  const debt = card.slice(card.indexOf('data-today-new-debt'));
  check('#93 the new-debt block keeps both totals of the cards', debt.includes('1,000.00 LYD') && debt.includes('$100.00') && debt.includes('on 2 of 2'), debt.slice(0, 700));
  check('#93 the debt in dollars is not called "the same debt"', !card.includes('The same debt') && debt.includes('<span>Customers owe, in dollars</span><strong><bdi>$100.00</bdi>'), debt.slice(0, 700));
  check('#93 a counted note names the debts with no dollar amount', card.includes('data-today-debt-no-usd') && card.includes('Debts here with no dollar amount: 1. They add nothing to the dollar total.'), debt.slice(0, 900));
  f.state.language = 'ar';
  const ar = f.show(day);
  check('#93 Arabic: the same words, never "the same money / debt"',
    !ar.includes('المبلغ نفسه بالدولار') && !ar.includes('الدين نفسه بالدولار') && ar.includes('المسجّل بالدولار') && ar.includes('دين العملاء بالدولار')
    && ar.includes('وصولات هنا بلا مبلغ بالدولار: 1.') && ar.includes('ديون هنا بلا مبلغ بالدولار: 1.') && !/USD/.test(ar), (ar.match(/.{40}بالدولار.{40}/g) || []).join(' | '));
  // The debt note explains a money total: without the Home card's money gate neither is shown; the rows stay.
  f.state.language = 'en';
  const staffUser = { id: 'emp1', name: 'Sara', role: 'Employee', permissions: { receipts: ['view'] } };
  f.state.users = [f.state.currentUser, staffUser];
  f.state.currentUser = staffUser;
  const staff = f.show(day);
  const staffCard = section(staff, 'receipts');
  check('#93 without the money gate: no dollar note, no debt total and no debt note; the debt rows stay',
    !section(staff, 'money') && !staff.includes('data-today-no-usd') && !staffCard.includes('data-today-new-debt') && !staffCard.includes('data-today-debt-no-usd')
    && staffCard.includes('data-today-debt="n1"') && staffCard.includes('data-today-debt="n2"'), staffCard.slice(0, 900));
  // A day where every row has its dollars needs no note.
  const all = fixture();
  all.state.receipts = [paid('m2', day, 500, 100), unpaid('n2', day, 500, 100)];
  const plain = all.show(day);
  check('#93 no note where every row carries dollars', !plain.includes('data-today-no-usd') && !plain.includes('data-today-debt-no-usd') && plain.includes('Recorded in dollars') && plain.includes('Customers owe, in dollars'));
});

// ---- #95 typing in the date box ------------------------------------------------------------------
scenario('#95 the year', () => {
  const f = withBox(fixture(), '');
  const day = `${f.shift(-40).slice(0, 8)}10`;   // the 10th of a month that has passed: a day in every year
  const [, mm, dd] = day.split('-');
  f.run(`_today.day = ${JSON.stringify(day)}`);
  f.box.value = day;
  f.focus(f.box);
  // The change events Chrome sends while a year (2020) is typed into the year part (measured in the finding).
  let kept = true;
  for (const [key, value] of [['2', `0002-${mm}-${dd}`], ['0', `0020-${mm}-${dd}`], ['2', `0202-${mm}-${dd}`], ['0', `2020-${mm}-${dd}`]]) {
    f.type(key, value);
    if (f.box.value !== value) kept = false;
  }
  check('#95 typing a year neither redraws nor puts the shown day back in the box', f.renders === 0 && kept && f.run('_today.day') === day, `renders ${f.renders}, box ${f.box.value}, day ${f.run('_today.day')}`);
  f.sandbox.todayDayKey('Enter', f.box.value);
  check('#95 Enter applies the typed day', f.run('_today.day') === `2020-${mm}-${dd}` && f.renders === 1, `${f.run('_today.day')} ${f.renders}`);
  // Enter on an emptied box: the day on screen stays and comes back into the box (decisions.md).
  f.type('Backspace', '');
  f.sandbox.todayDayKey('Enter', f.box.value);
  check('#95 Enter on an emptied box keeps the day and puts it back in the box', f.run('_today.day') === `2020-${mm}-${dd}` && f.box.value === `2020-${mm}-${dd}`, f.box.value);
});

scenario('#95 two digits', () => {
  const f = withBox(fixture(), '');
  const month = f.shift(-45).slice(0, 8);   // "YYYY-MM-" of a month that has passed
  f.box.value = f.today;
  f.focus(f.box);
  // "15" typed into the day part: Chrome reports the 1st after "1" and the 15th after "5".
  f.type('1', `${month}01`);
  check('#95 the first digit of a day is not applied as the 1st', f.renders === 0 && f.run('_today.day') === '' && f.box.value === `${month}01`, `renders ${f.renders}, day ${f.run('_today.day')}`);
  f.type('5', `${month}15`);
  // The window losing focus blurs the box but leaves it focused: the typing is not over.
  f.sandbox.todayDayLeave();
  f.flush();
  check('#95 the window losing focus does not apply a half-typed day', f.renders === 0 && f.run('_today.day') === '');
  // Leaving the box applies what it holds.
  f.focus(null);
  f.sandbox.todayDayLeave();
  f.flush();
  check('#95 leaving the box applies the day typed in it, the 15th', f.run('_today.day') === `${month}15` && f.renders === 1, `${f.run('_today.day')} ${f.renders}`);
  f.sandbox.todayDayLeave();
  f.flush();
  check('#95 leaving it again with nothing typed draws nothing more', f.renders === 1);
});

scenario('#95 a redraw while typing', () => {
  const f = withBox(fixture(), '');
  const month = f.shift(-45).slice(0, 8);
  f.box.value = f.today;
  f.focus(f.box);
  f.type('1', `${month}01`);
  // A live-sync redraw replaces the box (the old one blurs) and gives the focus to its new copy.
  f.sandbox.todayDayLeave();
  f.box = { id: 'today-day', value: `${month}01` };
  f.focus(f.box);
  f.flush();
  check('#95 a redraw that replaces the box does not apply the half-typed day', f.renders === 0 && f.run('_today.day') === '');
  f.type('5', `${month}15`);
  f.sandbox.todayDayKey('Enter', f.box.value);
  check('#95 and the typing goes on in the new box', f.run('_today.day') === `${month}15`, f.run('_today.day'));
});

scenario('#95 the calendar', () => {
  const f = withBox(fixture(), '');
  const day = f.shift(-20);
  f.box.value = f.today;
  f.focus(f.box);
  f.box.value = day;
  f.sandbox.todaySetDay(day);   // a day picked from the calendar: no key before it
  check('#95 a day picked from the calendar is applied at once', f.run('_today.day') === day && f.renders === 1, `${f.run('_today.day')} ${f.renders}`);
  f.type('1', f.shift(-30));
  f.run('_today.keyAt = Date.now() - 5000');
  const later = f.shift(-25);
  f.box.value = later;
  f.sandbox.todaySetDay(later);   // picked a few seconds after typing
  check('#95 a pick some seconds after typing is applied at once too', f.run('_today.day') === later, f.run('_today.day'));
});

scenario('#95 a year before 1900', () => {
  const f = fixture();
  const day = f.shift(-2);
  f.run(`_today.day = ${JSON.stringify(day)}`);
  f.sandbox.todaySetDay('0202-12-05');
  f.sandbox.todaySetDay('1899-12-31');
  check('#95 a year before 1900 is never a day to show', f.run('_today.day') === day, f.run('_today.day'));
  f.sandbox.todaySetDay('1900-01-01');
  check('#95 1900 and after are days', f.run('_today.day') === '1900-01-01');
});

scenario('#95 the drawn box', () => {
  const f = fixture();
  const html = f.draw();
  const tag = (html.match(/<input type="date" id="today-day"[^>]*>/) || [''])[0];
  check('#95 the date box sends its keys and its blur', tag.includes('onchange="todaySetDay(this.value)"') && tag.includes('onkeydown="todayDayKey(event.key, this.value)"') && tag.includes('onblur="todayDayLeave()"'), tag);
});

// ---- #96 after midnight the buttons act on the day still drawn -----------------------------------
scenario('#96', () => {
  const f = fixture();
  const drawnDay = f.shift(-1);    // "today" when the screen was drawn
  let clock = drawnDay;
  f.sandbox.getTodayDateString = () => clock;
  f.state.receipts = [paid('r1', drawnDay, 300, 60, { createdAt: at(drawnDay, 20) })];
  f.run("_today.day = ''");
  const html = f.draw();
  check('#96 the screen is drawn on its "today", with that day\'s money', html.includes(`data-today-day="${drawnDay}"`) && html.includes('data-today-money="r1"'));
  clock = f.today;                 // midnight passes; nothing draws the screen again
  f.sandbox.todayExportCsv();
  const file = f.files[0] || { name: '', content: '' };
  check('#96 the money list downloaded after midnight is the day on screen', f.files.length === 1 && file.name === `daily-money-in-${drawnDay}.csv` && file.content.includes(`"${drawnDay}","S1","Mona Trading","300.00","60.00"`) && !f.notes.some(n => n.kind === 'warning'), JSON.stringify([file.name, f.notes]));
  f.sandbox.todayShiftDay(-1);
  check('#96 "Previous day" goes back one day from the day on screen', f.run('_today.day') === f.sandbox.trackingShiftDay(drawnDay, -1), f.run('_today.day'));
  // Drawn again, the screen and its buttons are on the new day.
  f.run("_today.day = ''");
  f.draw();
  f.files.length = 0; f.notes.length = 0;
  f.sandbox.todayExportCsv();
  check('#96 once drawn again, the download is the new day', f.files.length === 0 && f.notes.length === 1 && f.notes[0].kind === 'warning', JSON.stringify(f.notes));
  f.sandbox.todayShiftDay(-1);
  check('#96 and "Previous day" goes back from it', f.run('_today.day') === drawnDay, f.run('_today.day'));
  f.sandbox.trackingReset();
  check('#96 sign-out forgets the drawn day', f.run('_today.drawn') === '' && f.run('_today.day') === '');
});

if (failed) { console.error(`\n${failed} check(s) failed`); process.exit(1); }
console.log('\nAll round-5 daily summary checks passed.');
