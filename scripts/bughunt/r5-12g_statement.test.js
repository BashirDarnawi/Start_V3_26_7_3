#!/usr/bin/env node
/**
 * Bug hunt round 5, src/12g-statement.js (the Customer statement, view `statement`).
 *
 * #97  "Unpaid receipts: N" counted every Not Paid receipt, so a receipt nobody owes was counted and sent
 *      to the customer: a delivery the driver canceled (it keeps Not Paid, getReceiptDebtType releases its
 *      debt) and a receipt the company covered in full (customerOutstandingUSD 0, still Not Paid). The page
 *      and the WhatsApp text said "Balance: Settled" and then "Unpaid receipts: 1". The count now takes the
 *      receipts that are still a debt, as the Office alert counts them (its button opens this page): the
 *      debt type is not 'none', and a receipt with coverage fields whose customer share is 0 is left out
 *      (the dashboard's and the month close's rule). An old receipt with no amount stays counted.
 * #98  A receipt priced as USD x rate (Sadad, LTT: no stored LYD) can land on half a cent. The row kept
 *      12.325, the page rounded it to 12.33 LYD (shellLyd) and the CSV wrote 12.32 (toFixed). The row's
 *      LYD is now kept in cents, so the page and the file carry the same figure.
 * #100 Each letter typed in the picker's search box called render(), which replaced the whole view and
 *      the focused box with it. The box now waits for a pause (the other search boxes' way) and only the
 *      list (#statement-picker-results) is swapped, so the box stays in the page.
 * #101 The picker built the full customer stats index on every draw and never used it (the 'newest'
 *      order reads only the customer's dates). It builds none now.
 * #102 Picking a customer kept the picker's scroll position, so the statement opened scrolled past the
 *      name, the balance and the actions. Picking (and "Change customer") now asks for the view's scroll
 *      reset, as navigation does.
 * #103 West of UTC a row showed one day while the period filter and the CSV placed it on the next: the
 *      label read a plain day stored as midnight UTC (the ad form's start day) as a UTC instant. The row
 *      now draws row.day, the calendar day the filter and the CSV use.
 *
 * Loads the authoritative src/ fragments (the main manifest, then the two lazy files this screen needs),
 * never a generated bundle.
 *
 * Run: node scripts/bughunt/r5-12g_statement.test.js
 */
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const loadBrowserSource = require('../helpers/load-browser-source.js');

const root = path.resolve(__dirname, '../..');
const src = file => fs.readFileSync(path.join(root, 'src', file), 'utf8');
let failed = 0;
async function check(name, fn) {
  try {
    await fn();
    console.log(`ok - ${name}`);
  } catch (error) {
    failed += 1;
    console.log(`not ok - ${name}\n  ${String(error && error.message || error).split('\n').join('\n  ')}`);
  }
}
function expect(ok, message) { if (!ok) throw new Error(message); }

// A fixed local noon in October 2026: the same calendar day in every time zone.
const day = n => new Date(2026, 9, n, 12).toISOString();

function fixture() {
  const f = loadBrowserSource();
  f.run(src('12e-tracking-core.js'));
  f.run(src('12g-statement.js'));
  // The app escapes through a DOM node; the sandbox has none.
  f.run("Security.escapeHtml = s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\"/g, '&quot;').replace(/'/g, '&#39;')");
  f.notes = [];
  f.sandbox.showNotification = (title, body, kind) => { f.notes.push({ title, body, kind }); };
  f.renders = 0;
  f.sandbox.render = () => { f.renders += 1; };
  f.opened = [];
  f.sandbox.window.open = url => { f.opened.push(url); return {}; };
  f.files = [];
  f.sandbox.downloadFile = (content, name) => { f.files.push({ content, name }); return true; };
  // Timers wait until the test runs them; a cleared one never runs.
  f.timers = new Map();
  let seq = 0;
  f.sandbox.setTimeout = (fn, ms) => { seq += 1; f.timers.set(seq, { fn, ms }); return seq; };
  f.sandbox.clearTimeout = id => { f.timers.delete(id); };
  f.runTimers = () => { for (const [id, timer] of [...f.timers]) { f.timers.delete(id); timer.fn(); } };
  const s = f.state;
  s.defaultExchangeRate = 5;
  s.users = [s.currentUser, { id: 'driver1', name: 'Driver', role: 'Delivery', permissions: {} }];
  s.customers = [];
  s.receipts = [];
  s.ads = [];
  s.pages = [];
  return f;
}

const show = (f, id) => { f.run(`_statementCustomerId = ${JSON.stringify(id)}`); return f.sandbox.renderStatementView(); };
const unpaidLine = html => (html.match(/data-statement-unpaid>([^<]*)</) || [])[1];
const whatsAppText = (f, id) => { show(f, id); f.sandbox.statementSendWhatsApp(); return decodeURIComponent(f.opened[f.opened.length - 1].split('text=')[1]); };
const rowHtml = (html, id) => { const at = html.indexOf(`data-record-id="${id}"`); return at < 0 ? '' : html.slice(at, html.indexOf('</tr>', at)); };

// The inner HTML of the element carrying id="..." (nested tags of the same name counted), or null.
function innerOf(html, id) {
  const open = new RegExp(`<([a-z]+)\\b[^>]*\\sid="${id}"[^>]*>`).exec(html);
  if (!open) return null;
  const tag = open[1];
  const re = new RegExp(`<${tag}\\b[^>]*>|</${tag}>`, 'g');
  re.lastIndex = open.index + open[0].length;
  let depth = 1;
  let m;
  while ((m = re.exec(html))) {
    depth += m[0][1] === '/' ? -1 : 1;
    if (!depth) return html.slice(open.index + open[0].length, m.index);
  }
  return null;
}

// Office receipts and deliveries for #97. Every customer here is Settled or owes exactly one receipt.
function debtFixture() {
  const f = fixture();
  f.state.customers = [
    { id: 'c_cov', name: 'Covered', phones: [], joinDate: day(1) },
    { id: 'c_can', name: 'Canceled', phones: [], joinDate: day(2) },
    { id: 'c_two', name: 'Two', phones: [], joinDate: day(3) },
    { id: 'c_part', name: 'Part', phones: [], joinDate: day(4) },
    { id: 'c_old', name: 'Old', phones: [], joinDate: day(5) }
  ];
  const office = (id, customerId, extra) => ({ id, customerId, serialNumber: id.toUpperCase(), status: 'Not Paid', isPaid: false, deliveryStatus: 'Office', statusDetail: { notPaidCollection: 'office' }, exchangeRate: 5, payments: [], transfers: [], createdAt: day(6), createdBy: 'admin', ...extra });
  const canceledDelivery = (id, customerId) => ({ id, customerId, tempReceiptNo: id.toUpperCase(), status: 'Not Paid', isPaid: false, deliveryStatus: 'Canceled', deliveryPersonId: 'driver1', statusDetail: { notPaidCollection: 'delivery' }, amountUSD: 40, amountLocal: 200, exchangeRate: 5, payments: [], transfers: [], createdAt: day(7), createdBy: 'admin' });
  f.state.receipts = [
    // What server/company_debt_coverage.py writes when the company covers the whole debt: the status stays Not Paid.
    office('r_cov', 'c_cov', { amountUSD: 50, amountLocal: 250, companyCoveredUSD: 50, customerOutstandingUSD: 0 }),
    // The driver canceled the delivery: the status stays Not Paid, the debt is released.
    canceledDelivery('r_can', 'c_can'),
    // One real debt beside a canceled delivery.
    office('r_owed', 'c_two', { amountUSD: 30, amountLocal: 150 }),
    canceledDelivery('r_can2', 'c_two'),
    // Covered in part: the customer still owes 30 of it.
    office('r_part', 'c_part', { amountUSD: 50, amountLocal: 250, companyCoveredUSD: 20, customerOutstandingUSD: 30 }),
    // An old receipt with no amount at all: unknown, not zero.
    { id: 'r_old', customerId: 'c_old', status: 'Pending' }
  ];
  return f;
}

(async () => {
  // ---- #97 the unpaid count ----
  await check('#97 a receipt the company covered in full is not an unpaid receipt: page and WhatsApp say 0 beside Settled', () => {
    const f = debtFixture();
    const html = show(f, 'c_cov');
    expect(html.includes('>Settled</span>'), 'the fixture customer is not Settled');
    expect(unpaidLine(html) === 'Unpaid receipts: 0', `page: ${unpaidLine(html)}`);
    const text = whatsAppText(f, 'c_cov');
    expect(text.endsWith('Balance: Settled\nUnpaid receipts: 0'), `WhatsApp text: ${JSON.stringify(text)}`);
  });

  await check('#97 a delivery the driver canceled is not an unpaid receipt', () => {
    const f = debtFixture();
    const html = show(f, 'c_can');
    expect(html.includes('>Settled</span>'), 'the fixture customer is not Settled');
    expect(unpaidLine(html) === 'Unpaid receipts: 0', `page: ${unpaidLine(html)}`);
    expect(whatsAppText(f, 'c_can').endsWith('Balance: Settled\nUnpaid receipts: 0'), 'WhatsApp text');
    // The row itself still shows its stored Not Paid status (a deliberate choice of the screen).
    expect(rowHtml(html, 'r_can').includes('Not Paid'), 'the row lost its stored status');
  });

  await check('#97 a debtor with one owed receipt and one canceled delivery has 1 unpaid receipt, not 2', () => {
    const f = debtFixture();
    const html = show(f, 'c_two');
    expect(html.includes('>Owes</span>'), 'the fixture customer does not owe');
    expect(unpaidLine(html) === 'Unpaid receipts: 1', `page: ${unpaidLine(html)}`);
    expect(whatsAppText(f, 'c_two').endsWith('Unpaid receipts: 1'), 'WhatsApp text');
    f.state.language = 'ar';
    expect(unpaidLine(show(f, 'c_two')) === 'وصولات غير مدفوعة: 1', 'Arabic page');
  });

  await check('#97 the count is the Office alert\'s: Not Paid, still a debt, the customer\'s share not settled', () => {
    const f = debtFixture();
    const counted = f.state.receipts.filter(r => f.sandbox.statementUnpaidCount([r]) === 1).map(r => r.id);
    expect(counted.join() === 'r_owed,r_part,r_old', counted.join());
    // Covered only in part, the customer still owes; an old receipt with no amount is unknown, not zero.
    expect(unpaidLine(show(f, 'c_part')) === 'Unpaid receipts: 1', `part: ${unpaidLine(show(f, 'c_part'))}`);
    expect(unpaidLine(show(f, 'c_old')) === 'Unpaid receipts: 1', `old: ${unpaidLine(show(f, 'c_old'))}`);
    // Paid, canceled, transferred-in and deleted receipts never count.
    const others = [
      { id: 'p', status: 'Paid', isPaid: true, amountUSD: 5 },
      { id: 'x', status: 'Canceled', amountUSD: 5 },
      { id: 't', receiptType: 'TRANSFER_IN', status: 'Not Paid', amountUSD: 5 },
      { id: 'd', status: 'Not Paid', amountUSD: 5, _deleted: true }
    ];
    expect(f.sandbox.statementUnpaidCount(others) === 0, 'a receipt that is no debt was counted');
    expect(f.sandbox.statementUnpaidCount(null) === 0 && f.sandbox.statementUnpaidCount([null]) === 0, 'no list');
  });

  // ---- #98 the CSV's LYD is the page's LYD ----
  await check('#98 a receipt priced as USD x rate: the CSV writes the LYD the page shows (12.33, not 12.32)', () => {
    const f = fixture();
    f.state.customers = [{ id: 'c_sadad', name: 'Sadad', phones: [], joinDate: day(1) }];
    f.state.receipts = [
      // Sadad / LTT / Bank Transfer (LYD): amountLocal 0, the typed Rate 2 kept as exchangeRate.
      { id: 'r_sadad', customerId: 'c_sadad', serialNumber: 'S1', status: 'Paid', isPaid: true, amountUSD: 1.70, amountLocal: 0, exchangeRate: 7.25, payments: [], transfers: [], createdAt: day(2), createdBy: 'admin' },
      // A stored LYD with sub-cent digits (17.75 units x 0.70).
      { id: 'r_units', customerId: 'c_sadad', serialNumber: 'S2', status: 'Paid', isPaid: true, amountUSD: 1.75, amountLocal: 17.75 * 0.7, exchangeRate: 7.1, payments: [], transfers: [], createdAt: day(3), createdBy: 'admin' }
    ];
    const html = show(f, 'c_sadad');
    const pageLyd = id => (rowHtml(html, id).match(/data-statement-lyd><bdi>([^<]*)<\/bdi>/) || [])[1];
    expect(pageLyd('r_sadad') === '12.33 LYD', `page: ${pageLyd('r_sadad')}`);
    expect(pageLyd('r_units') === '12.43 LYD', `page: ${pageLyd('r_units')}`);
    f.sandbox.statementDownloadCsv();
    const lines = f.files[0].content.split('\n');
    const csvLyd = number => (lines.find(line => line.includes(`,Receipt,"${number}",`)) || '').split(',')[7];
    expect(csvLyd('S1') === '12.33', `CSV S1: ${csvLyd('S1')} (${lines.join(' / ')})`);
    expect(csvLyd('S2') === '12.43', `CSV S2: ${csvLyd('S2')}`);
    // The dollars were already the same on both.
    expect(lines.some(line => line.includes(',Receipt,"S1",') && line.includes(',1.70,12.33,')), lines.join(' / '));
  });

  // ---- #100 typing in the picker ----
  await check('#100 typing does not redraw the view; one swap of the list follows a pause, the box stays in the page', () => {
    const f = fixture();
    f.state.customers = [
      { id: 'c1', name: 'Mona', phones: [], joinDate: day(1) },
      { id: 'c2', name: 'Morad', phones: [], joinDate: day(2) },
      { id: 'c3', name: 'Ali', phones: [], joinDate: day(3) }
    ];
    f.state.currentView = 'statement';
    const first = f.sandbox.renderStatementView();
    const results = innerOf(first, 'statement-picker-results');
    expect(results !== null, 'the picker has no #statement-picker-results part to swap');
    expect(!results.includes('id="statement-search"') && first.includes('id="statement-search"'), 'the search box sits inside the swapped part');
    expect(['c1', 'c2', 'c3'].every(id => results.includes(`data-record-id="${id}"`)), 'the customers are not inside the swapped part');

    // A document with the picker on it: the box being typed in and the list.
    const box = { id: 'statement-search', type: 'search', value: '', defaultValue: '' };
    const list = { id: 'statement-picker-results', innerHTML: results };
    const doc = f.sandbox.document;
    doc.getElementById = id => ({ 'statement-search': box, 'statement-picker-results': list })[id] || null;
    doc.activeElement = box;
    doc.createElement = tag => {
      let html = '';
      return tag !== 'template' ? {} : {
        set innerHTML(value) { html = String(value); },
        get innerHTML() { return html; },
        content: {
          querySelector: selector => { const inner = innerOf(html, selector.replace(/^#/, '')); return inner === null ? null : { innerHTML: inner }; },
          querySelectorAll: () => [...html.matchAll(/<input\b[^>]*\sid="([^"]*)"[^>]*\svalue="([^"]*)"/g)].map(m => ({ id: m[1], defaultValue: m[2] }))
        }
      };
    };
    const swaps = [];
    const realSwap = f.sandbox.swapViewParts;
    f.sandbox.swapViewParts = (view, draw, ids) => { swaps.push({ view, draw, ids }); return realSwap(view, draw, ids); };

    box.value = 'm'; f.sandbox.statementSearch(box.value);
    box.value = 'mo'; f.sandbox.statementSearch(box.value);
    expect(f.renders === 0, `typing called render() ${f.renders} time(s)`);
    expect(swaps.length === 0, 'the list was swapped before the pause');
    const pending = [...f.timers.values()];
    expect(pending.length === 1 && pending[0].ms >= 60 && pending[0].ms <= 120, `pending timers: ${JSON.stringify(pending.map(t => t.ms))}`);
    f.runTimers();
    expect(swaps.length === 1 && swaps[0].view === 'statement' && swaps[0].draw === f.sandbox.renderStatementView && swaps[0].ids.join() === 'statement-picker-results', JSON.stringify(swaps.map(s => [s.view, s.ids])));
    expect(f.renders === 0, 'the swap fell back to a whole render()');
    expect(list.innerHTML.includes('data-record-id="c1"') && list.innerHTML.includes('data-record-id="c2"') && !list.innerHTML.includes('data-record-id="c3"'), 'the swapped list is not the search\'s result');
    expect(doc.getElementById('statement-search') === box && box.value === 'mo' && doc.activeElement === box, 'the box was replaced or lost its text');
  });

  await check('#100 picking a customer, or signing out, during the pause drops the late list swap', () => {
    const f = fixture();
    f.state.customers = [{ id: 'c1', name: 'Mona', phones: [], joinDate: day(1) }];
    f.state.currentView = 'statement';
    let swaps = 0;
    f.sandbox.swapViewParts = () => { swaps += 1; };
    f.sandbox.statementSearch('mo');
    expect(f.timers.size === 1 && f.renders === 0, `typing: ${f.timers.size} pending swap(s), ${f.renders} render(s)`);
    f.sandbox.statementPick('c1');
    expect(f.timers.size === 0, 'the pending swap survived the pick');
    f.sandbox.statementSearch('x');
    expect(f.timers.size === 1, 'typing again left no pending swap');
    f.sandbox.statementReset();
    expect(f.timers.size === 0, 'the pending swap survived the sign-out');
    f.runTimers();
    expect(swaps === 0, `late swaps: ${swaps}`);
  });

  // ---- #101 no stats index in the picker ----
  await check('#101 the picker builds no customer stats index; the numbers stay the Customers screen\'s', () => {
    const f = fixture();
    f.state.customers = [
      { id: 'c1', name: 'First', phones: [], joinDate: day(1) },
      { id: 'c2', name: 'Second', phones: [], joinDate: day(2), _created: new Date(2026, 9, 9).getTime() },
      { id: 'c3', name: 'Third', phones: [], joinDate: day(3) }
    ];
    const realBuild = f.sandbox.buildCustomerStatsIndex;
    let builds = 0;
    f.sandbox.buildCustomerStatsIndex = (...args) => { builds += 1; return realBuild(...args); };
    const html = f.sandbox.renderStatementView();
    expect(html.includes('data-statement="picker"'), 'not the picker');
    expect(builds === 0, `the picker built the stats index ${builds} time(s)`);
    // Newest first by _created, else joinDate: Second (#3), Third (#2), First (#1).
    const number = name => (html.match(new RegExp(`${name}</span><span[^>]*><bdi>#(\\d+)</bdi>`)) || [])[1];
    expect(number('Second') === '3' && number('Third') === '2' && number('First') === '1', `${number('Second')} ${number('Third')} ${number('First')}`);
    // The customer page still builds its one index for the card's figures.
    builds = 0;
    show(f, 'c1');
    expect(builds === 1, `the statement built the index ${builds} time(s)`);
  });

  // ---- #102 the scroll position ----
  await check('#102 picking a customer and "Change customer" open the page at its top; the period boxes keep the scroll', () => {
    const f = fixture();
    f.state.customers = [{ id: 'c1', name: 'Mona', phones: [], joinDate: day(1) }];
    const resetAtRender = [];
    f.sandbox.render = () => { resetAtRender.push(f.run('_resetScrollOnNextRender')); f.run('_resetScrollOnNextRender = false'); };
    f.sandbox.statementPick('c1');
    expect(resetAtRender.length === 1 && resetAtRender[0] === true, `pick: ${JSON.stringify(resetAtRender)}`);
    f.sandbox.statementChange();
    expect(resetAtRender.length === 2 && resetAtRender[1] === true, `change: ${JSON.stringify(resetAtRender)}`);
    f.sandbox.statementPick('c1');
    f.sandbox.statementSetFrom('2026-10-01');
    f.sandbox.statementClearPeriod();
    expect(resetAtRender.slice(3).every(flag => flag === false) && resetAtRender.length === 5, `period: ${JSON.stringify(resetAtRender)}`);
    // A refused pick changes nothing and asks for nothing.
    f.sandbox.statementPick('nobody');
    expect(resetAtRender.length === 5 && f.run('_resetScrollOnNextRender') === false, 'a refused pick asked for a scroll reset');
  });

  // ---- #103 the row's day west of UTC ----
  // The same page in a zone west of UTC and in the office's own zone (where both readings already agreed).
  await check('#103 a plain day stored as midnight UTC is drawn as the day the period filter and the CSV use, west of UTC too', () => {
    const savedTz = process.env.TZ;
    try {
      for (const zone of ['America/New_York', 'Africa/Tripoli']) {
        process.env.TZ = zone;
        const f = fixture();
        f.state.customers = [{ id: 'c1', name: 'Mona', phones: [], joinDate: day(1) }];
        f.state.receipts = [
          { id: 'r1', customerId: 'c1', serialNumber: 'S1', status: 'Paid', isPaid: true, amountUSD: 10, amountLocal: 50, exchangeRate: 5, payments: [], transfers: [], createdAt: '2026-10-05T00:00:00.000Z', createdBy: 'admin' },
          { id: 'r_bad', customerId: 'c1', serialNumber: 'S9', status: 'Paid', isPaid: true, amountUSD: 1, amountLocal: 5, exchangeRate: 5, payments: [], transfers: [], createdAt: 'not a date', createdBy: 'admin' }
        ];
        // The ad form saves its date box as new Date('YYYY-MM-DD').toISOString().
        f.state.ads = [{ id: 'a1', customerId: 'c1', metaAdName: 'Sale', amountUSD: 5, status: 'Active', paymentStatus: 'paid', startDate: '2026-10-06T00:00:00.000Z', createdBy: 'admin' }];
        const dayOf = (html, id) => (rowHtml(html, id).match(/data-statement-day><bdi>([^<]*)<\/bdi>/) || [])[1];
        let html = show(f, 'c1');
        expect(dayOf(html, 'r1') === '5 Oct 2026', `${zone} receipt row: ${dayOf(html, 'r1')}`);
        expect(dayOf(html, 'a1') === '6 Oct 2026', `${zone} ad row: ${dayOf(html, 'a1')}`);
        expect(dayOf(html, 'r_bad') === 'No date', `${zone} undated row: ${dayOf(html, 'r_bad')}`);
        f.sandbox.statementSetFrom('2026-10-05');
        f.sandbox.statementSetTo('2026-10-05');
        html = f.sandbox.renderStatementView();
        expect(html.includes('1 of 3 rows, 5 Oct 2026 to 5 Oct 2026') && dayOf(html, 'r1') === '5 Oct 2026' && !rowHtml(html, 'a1'), `${zone} period 5 Oct: ${dayOf(html, 'r1')}`);
        f.sandbox.statementDownloadCsv();
        expect(f.files[0].content.split('\n')[1].startsWith('"Mona","2026-10-05",Receipt,"S1",'), `${zone} CSV: ${f.files[0].content.split('\n')[1]}`);
        f.state.language = 'ar';
        expect(dayOf(f.sandbox.renderStatementView(), 'r1') === f.sandbox.fmtDay('2026-10-05'), `${zone} Arabic row day`);
      }
    } finally {
      if (savedTz === undefined) delete process.env.TZ; else process.env.TZ = savedTz;
    }
  });

  if (failed) { console.error(`${failed} check(s) failed`); process.exit(1); }
  console.log('all ok');
})().catch(error => { console.error(error); process.exit(1); });
