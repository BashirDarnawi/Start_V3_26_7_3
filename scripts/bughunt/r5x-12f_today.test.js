#!/usr/bin/env node
// Bug hunt round 5 cross-file review (r5x), src/12f-today.js (Daily summary):
//  #16 The money list's file wrote each receipt's LYD as shellReceiptLyd(receipt).toFixed(2) on the raw
//      value, while the page row rounds half-up to cents first (shellLyd), and so, since round 5's #98,
//      does the customer statement's file. A receipt priced as USD x rate (a Sadad, LTT or Bank Transfer
//      (LYD) payment stores amountLocal 0 and keeps the typed Rate 2 as exchangeRate) can land on half a
//      cent stored as a double just under it: 1.70 x 7.25 = 12.325 showed 12.33 LYD on the page and in
//      the statement's file, and 12.32 in this file. The file now writes the cents the page shows.
//      Nothing stored, no total, no balance and no dollar cell changes.
// Loads the authoritative src/ fragments (main manifest, then the lazy files 12e, 12f and 12g in the
// manifest's order), never a bundle.
// Run: node scripts/bughunt/r5x-12f_today.test.js   (exits 1 when any check fails)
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
  try { fn(); } catch (error) { check(`${name} (threw)`, false, String(error && error.stack || error).split('\n').slice(0, 4).join(' | ')); }
}

function fixture() {
  const f = loadBrowserSource();
  for (const file of ['12e-tracking-core.js', '12f-today.js', '12g-statement.js']) f.run(src(file));
  // The app escapes through a DOM node; the sandbox has none.
  f.run("Security.escapeHtml = s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\"/g, '&quot;').replace(/'/g, '&#39;')");
  f.notes = [];
  f.sandbox.showNotification = (title, body, kind) => { f.notes.push({ title, body, kind }); };
  f.files = [];
  f.sandbox.downloadFile = (content, name, type) => { f.files.push({ content, name, type }); return true; };
  f.state.currentView = 'today';
  f.state.currentUser = { id: 'admin', name: 'Owner', role: 'Admin', permissions: {} };
  f.state.users = [f.state.currentUser];
  f.state.customers = [{ id: 'c1', name: 'Mona Trading', phones: [], createdBy: 'admin' }];
  f.state.walletTransactions = [];
  f.state.defaultExchangeRate = 5;
  f.today = f.sandbox.getTodayDateString();
  f.day = f.sandbox.trackingShiftDay(f.today, -1);
  f.run(`_today.day = ${JSON.stringify(f.day)}`);
  f.draw = () => String(f.sandbox.renderTodayView());
  // The last downloaded Daily summary file, as cells: every cell is quoted by csvCell.
  f.todayCsv = () => {
    f.files.length = 0;
    f.sandbox.todayExportCsv();
    const file = f.files[0];
    if (!file) throw new Error(`no file was downloaded: ${JSON.stringify(f.notes)}`);
    return file.content.replace(/^\ufeff/, '').trim().split('\n').slice(1).map(line => line.slice(1, -1).split('","'));
  };
  return f;
}
// A moment on a local calendar day, as the server stores it.
const at = (dayKey, hour = 12) => { const [y, m, d] = dayKey.split('-').map(Number); return new Date(y, m - 1, d, hour).toISOString(); };
const paidReceipt = (id, number, day, fields) => ({
  id, customerId: 'c1', finalReceiptNo: number, status: 'Paid', isPaid: true, createdAt: at(day), createdBy: 'admin', payments: [], transfers: [], ...fields
});
// The LYD each money-in row of the page shows, by receipt id, as the plain number a file holds
// ("10,275.69 LYD" -> "10275.69"; a row with no LYD -> null).
function pageLyds(html) {
  const lyds = new Map();
  for (const row of html.matchAll(/<li data-today-money="([^"]+)">([\s\S]*?)<\/li>/g)) {
    const match = row[2].match(/([\d,]+\.\d{2}) LYD/);
    lyds.set(row[1], match ? match[1].replace(/,/g, '') : null);
  }
  return lyds;
}

// The finding's receipts: USD x rate with no stored LYD, a stored LYD with sub-cent digits, a large one
// (the page writes a thousands separator, the file never does), and two rows that must not change.
function dayOfReceipts(f) {
  const day = f.day;
  f.state.receipts = [
    // Sadad: amountLocal 0, the typed Rate 2 kept as exchangeRate. 1.70 x 7.25 = 12.325 (just under, as a double).
    paidReceipt('r1', 'S1', day, { amountUSD: 1.70, amountLocal: 0, exchangeRate: 7.25, paymentMethod: 'Sadad', createdAt: at(day, 9) }),
    // LTT: 2.10 x 6.85 = 14.385.
    paidReceipt('r2', 'S2', day, { amountUSD: 2.10, amountLocal: 0, exchangeRate: 6.85, paymentMethod: 'LTT', createdAt: at(day, 10) }),
    // A stored LYD with sub-cent digits: 17.75 units x 0.70 (12.424999999999999 as a double).
    paidReceipt('r3', 'S3', day, { amountUSD: 1.75, amountLocal: 17.75 * 0.7, exchangeRate: 7.1, paymentMethod: 'Cash (LYD)', createdAt: at(day, 11) }),
    // Bank Transfer (LYD): 1500.10 x 6.85 = 10275.685.
    paidReceipt('r4', 'S4', day, { amountUSD: 1500.10, amountLocal: 0, exchangeRate: 6.85, paymentMethod: 'Bank Transfer (LYD)', createdAt: at(day, 12) }),
    // An old receipt with no amount at all: empty cells, never 0.
    { id: 'r5', customerId: 'c1', serialNumber: 'S5', isPaid: true, createdAt: at(day, 13) },
    // Whole amounts.
    paidReceipt('r6', 'S6', day, { amountUSD: 100, amountLocal: 500, exchangeRate: 5, paymentMethod: 'Cash (LYD)', createdAt: at(day, 14) })
  ];
}

// ---- #16 the file writes the LYD the page shows -----------------------------------------------------
scenario('#16 the finding', () => {
  const f = fixture();
  dayOfReceipts(f);
  const html = f.draw();
  const page = pageLyds(html);
  const rows = f.todayCsv();
  const line = number => (rows.find(cells => cells[1] === number) || []).join('|');
  const day = f.day;
  check('#16 a Sadad receipt, 1.70 x 7.25 with no stored LYD, is 12.33 in the file, as on the page (not 12.32)',
    page.get('r1') === '12.33' && line('S1') === `${day}|S1|Mona Trading|12.33|1.70|Sadad|`, `page ${page.get('r1')}, file ${line('S1')}`);
  check('#16 every half-cent LYD is written as the page shows it, with no thousands separator; the dollars, an empty amount and whole amounts are unchanged',
    page.get('r2') === '14.39' && page.get('r3') === '12.43' && page.get('r4') === '10275.69' && html.includes('10,275.69 LYD')
      && line('S2') === `${day}|S2|Mona Trading|14.39|2.10|LTT|`
      && line('S3') === `${day}|S3|Mona Trading|12.43|1.75|Cash (LYD)|`
      && line('S4') === `${day}|S4|Mona Trading|10275.69|1500.10|Bank Transfer (LYD)|`
      && line('S5') === `${day}|S5|Mona Trading||||`
      && line('S6') === `${day}|S6|Mona Trading|500.00|100.00|Cash (LYD)|`
      && rows.length === 6, `page ${JSON.stringify([...page])}; file ${rows.map(cells => cells.join('|')).join(' / ')}`);
  // The file's digits do not depend on the language; the Arabic page shows the same cents.
  f.state.language = 'ar';
  const ar = f.todayCsv();
  const arHtml = f.draw();
  const lydOf = (cellsList, number) => (cellsList.find(cells => cells[1] === number) || [])[3];
  check('#16 the Arabic file writes the same cents as the Arabic page (12.33, 14.39, 12.43, 10275.69)',
    lydOf(ar, 'S1') === '12.33' && lydOf(ar, 'S2') === '14.39' && lydOf(ar, 'S3') === '12.43' && lydOf(ar, 'S4') === '10275.69'
      && arHtml.includes('12.33 د.ل') && arHtml.includes('10,275.69 د.ل'),
    JSON.stringify(['S1', 'S2', 'S3', 'S4'].map(number => lydOf(ar, number))));
});

// ---- #16 the rows that reach the file another way write the page's cents too ----------------------
// An old receipt with no LYD and no rate of its own is priced at the default rate (shellReceiptLyd, the
// Home card's rule); a delivery the driver collected part of is a row with a note and split methods.
scenario('#16 the variants', () => {
  const f = fixture();
  f.state.defaultExchangeRate = 7.25;
  const day = f.day;
  f.state.receipts = [
    // Dollars only, no amountLocal and no exchangeRate: 1.70 x 7.25 (the default rate) = 12.325.
    { id: 'v1', customerId: 'c1', serialNumber: 'V1', isPaid: true, amountUSD: 1.70, createdAt: at(day, 9) },
    // Delivered part paid (UNDERPAID), two methods: 2.10 x 6.85 = 14.385.
    { id: 'v2', customerId: 'c1', finalReceiptNo: 'V2', status: 'Not Paid', isPaid: false, deliveredAt: at(day, 10), paymentResult: 'UNDERPAID',
      amountUSD: 2.10, amountLocal: 0, exchangeRate: 6.85, payments: [{ method: 'Sadad' }, { method: 'Cash (LYD)' }], createdAt: at(day, 8), createdBy: 'admin' }
  ];
  const page = pageLyds(f.draw());
  const rows = f.todayCsv();
  const line = number => (rows.find(cells => cells[1] === number) || []).join('|');
  check('#16 an old receipt priced at the default rate (1.70 x 7.25) is 12.33 in the file, as on the page',
    page.get('v1') === '12.33' && line('V1') === `${day}|V1|Mona Trading|12.33|1.70||`, `page ${page.get('v1')}, file ${line('V1')}`);
  check('#16 a part-paid delivery the driver collected (2.10 x 6.85) is 14.39 in the file, as on the page, with its note',
    page.get('v2') === '14.39' && line('V2') === `${day}|V2|Mona Trading|14.39|2.10|Sadad + Cash (LYD)|part paid, collected by the driver` && rows.length === 2,
    `page ${page.get('v2')}, file ${rows.map(cells => cells.join('|')).join(' / ')}`);
});

// ---- #16 the Daily summary's file and the statement's file agree on the same receipt --------------
scenario('#16 the two files', () => {
  const f = fixture();
  dayOfReceipts(f);
  const today = f.todayCsv();
  // The customer statement's file for the same customer (round 5's #98 put it in cents).
  f.files.length = 0;
  f.run("_statementCustomerId = 'c1'");
  f.sandbox.statementDownloadCsv();
  const statement = (f.files[0] ? f.files[0].content : '').split('\n');
  const statementLyd = number => (statement.find(line => line.includes(`,Receipt,"${number}",`)) || '').split(',')[7];
  const todayLyd = number => (today.find(cells => cells[1] === number) || [])[3];
  const pairs = ['S1', 'S2', 'S3', 'S4', 'S6'].map(number => [number, todayLyd(number), statementLyd(number)]);
  check('#16 the Daily summary file and the statement file write the same LYD for the same receipt (12.33 in both)',
    pairs.every(([, a, b]) => a !== undefined && a === b) && todayLyd('S1') === '12.33', JSON.stringify(pairs));
});

// ---- #16 a sweep: every money-in row's LYD cell is the figure its page row shows ------------------
scenario('#16 the sweep', () => {
  const f = fixture();
  const receipts = [];
  // Every cent from $0.01 to $20.00 at three rates people type, no stored LYD (the Sadad / LTT shape).
  for (const rate of [7.25, 6.85, 7.1]) {
    for (let cents = 1; cents <= 2000; cents += 1) {
      const n = receipts.length + 1;
      receipts.push(paidReceipt(`w${n}`, `W${n}`, f.day, { amountUSD: cents / 100, amountLocal: 0, exchangeRate: rate, paymentMethod: 'Sadad' }));
    }
  }
  f.state.receipts = receipts;
  // The sweep holds the case: USD x rate whose raw toFixed is a cent away from its half-up cents.
  const halfCent = receipts.filter(r => (r.amountUSD * r.exchangeRate).toFixed(2) !== (Math.round(r.amountUSD * r.exchangeRate * 100) / 100).toFixed(2)).length;
  const page = pageLyds(f.draw());
  const csv = new Map(f.todayCsv().map(cells => [cells[1], cells[3]]));
  const mismatched = receipts.filter(r => !page.get(r.id) || csv.get(r.finalReceiptNo) !== page.get(r.id));
  check(`#16 all ${receipts.length} rows: the file's LYD is the page's LYD (the sweep has ${halfCent} half-cent rows)`,
    halfCent > 0 && page.size === receipts.length && csv.size === receipts.length && mismatched.length === 0,
    `${mismatched.length} differ, e.g. ${mismatched.slice(0, 4).map(r => `$${r.amountUSD} x ${r.exchangeRate}: page ${page.get(r.id)}, file ${csv.get(r.finalReceiptNo)}`).join('; ')}`);
});

if (failed) { console.error(`\n${failed} check(s) failed`); process.exit(1); }
console.log('\nAll r5x daily summary checks passed.');
