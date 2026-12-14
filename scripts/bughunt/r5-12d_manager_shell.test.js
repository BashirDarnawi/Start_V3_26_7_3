#!/usr/bin/env node
/**
 * Bug hunt round 5, src/12d-manager-shell.js.
 *
 * #32 WhatsApp reminders tried only the customer's FIRST phone. The customer form needs just one usable
 *     phone, so a customer saved as ['3334455', '0912345678'] (a 7-digit landline first, then a mobile)
 *     got "Phone number not readable" on Remind, and Remind all counted them under "no usable phone
 *     number" on every tap, although the second number opens https://wa.me/218912345678. Both now use
 *     the first number WhatsApp can open; "No phone number" stays for a customer with no number at all.
 * #33 Home "Collected this month", "vs last month", the receipt count and "Ad spend" read a stored day
 *     ('YYYY-MM-DD', or the ad form's 'YYYY-MM-DDT00:00:00.000Z') as UTC midnight, so on a device west of
 *     UTC a record dated the 1st fell into the month before (the Daily summary, trackingDayKey, puts it on
 *     the 1st). A stored day is now that local calendar day, as trackingDayKey reads it.
 * #94 The current month had no end (monthStart .. Infinity): money, receipts and ads dated after this
 *     month (a device clock running ahead) counted in "Collected this month" now and in every later month,
 *     and the Daily summary's days never added up to it. The month now ends at the next month's local start.
 *
 * Loads the authoritative src/ files (the main manifest, then the lazy 12e and 12f on top for the Daily
 * summary's day sums), never the generated bundles.
 *
 * Run: node scripts/bughunt/r5-12d_manager_shell.test.js
 */
'use strict';
const assert = require('node:assert/strict');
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
const near = (a, b) => Math.abs(a - b) < 1e-6;
const pad = n => String(n).padStart(2, '0');
const DAY = 86400000;
const plainEscape = value => String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#039;');
const admin = { id: 'admin', name: 'Owner', role: 'Admin', permissions: {} };

function fixture() {
  const f = loadBrowserSource();
  f.run('Security').escapeHtml = plainEscape;
  f.state.currentUser = admin;
  f.state.users = [admin];
  f.state.language = 'en';
  f.state.defaultExchangeRate = 5;
  f.state.customers = [{ id: 'c1', name: 'Mona Trading', createdBy: 'admin' }];
  f.state.receipts = [];
  f.state.ads = [];
  f.notes = [];
  f.sandbox.showNotification = (title, message, type) => { f.notes.push({ title, message, type }); };
  f.opens = [];
  f.sandbox.window.open = url => { f.opens.push(url); return { opener: {} }; };
  f.sandbox.isPackagedMobileApp = () => false;
  return f;
}

// ---- #32: a debtor 60 days overdue, run through the real Collect rows ----
function debtorFixture(phones) {
  const f = fixture();
  f.state.customers = [{ id: 'c1', name: 'Overdue Debtor', phones, createdBy: 'admin' }];
  f.state.receipts = [{ id: 'r1', recordType: 'receipt', customerId: 'c1', amountUSD: 140, amountLocal: 700, exchangeRate: 5, status: 'Not Paid', isPaid: false,
    statusDetail: { notPaidCollection: 'in_shop' }, payments: [], transfers: [], tempReceiptNo: 'T1', createdBy: 'admin',
    createdAt: new Date(Date.now() - 60 * DAY).toISOString() }];
  const rows = f.sandbox.shellDebtorRows();
  assert.ok(rows.length === 1 && rows[0].overdue === true && near(rows[0].dueLyd, 700), `fixture: one overdue debtor owing 700 LYD (${JSON.stringify(rows.map(r => [r.overdue, r.dueLyd]))})`);
  return f;
}
const reminderLog = f => JSON.parse(f.sandbox.localStorage.getItem('albayan_debt_reminders_v1:admin') || '{}');

// ---- #33 / #94: the current month in the device's own zone ----
function monthDays() {
  const now = new Date();
  const y = now.getFullYear(), m = now.getMonth();
  const key = (yy, mm, dd) => { const d = new Date(yy, mm, dd); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
  return { y, m, first: key(y, m, 1), prevFirst: key(y, m - 1, 1), nextFirst: key(y, m + 1, 1), last: new Date(y, m + 1, 0).getDate(), key };
}
function trackingFixture() {
  const f = fixture();
  f.run(src('12e-tracking-core.js'));
  f.run(src('12f-today.js'));
  return f;
}
// The Daily summary's day totals over every day of the current month (the spec's required equality).
function daySums(f, receipts) {
  const { y, m, last, key } = monthDays();
  let lyd = 0, usd = 0;
  for (let d = 1; d <= last; d += 1) {
    const one = f.sandbox.todayMoneyIn(key(y, m, d), receipts);
    lyd += one.lyd; usd += one.usd;
  }
  return { lyd, usd };
}
const kpiValue = (html, label) => { const match = new RegExp(`>${label}</span>\\s*<span class="shell-kpi-value[^>]*>([^<]*)<`).exec(html); return match ? match[1] : null; };

(async () => {
  // ================= #32 =================
  await check('#32 Remind: a customer whose first phone cannot be used is reminded on the second (before: "Phone number not readable")', () => {
    const f = debtorFixture(['3334455', '0912345678']);
    f.sandbox.remindDebtor('c1');
    assert.equal(f.opens.length, 1, `WhatsApp opened ${f.opens.length} time(s); notes: ${JSON.stringify(f.notes)}`);
    assert.ok(f.opens[0].startsWith('https://wa.me/218912345678?text='), f.opens[0]);
    assert.ok(!f.notes.some(n => n.type === 'warning'), JSON.stringify(f.notes));
    assert.ok(Number(reminderLog(f).c1) > 0, 'the reminder is stamped');
  });

  await check('#32 Remind all: that overdue customer is opened, not skipped as having "no usable phone number"', () => {
    const f = debtorFixture(['3334455', '0912345678']);
    f.sandbox.remindAllOverdue();
    assert.equal(f.opens.length, 1, `WhatsApp opened ${f.opens.length} time(s); notes: ${JSON.stringify(f.notes)}`);
    assert.ok(f.opens[0].startsWith('https://wa.me/218912345678?text='), f.opens[0]);
    assert.ok(!f.notes.some(n => /Skipped/.test(n.message)), JSON.stringify(f.notes));
    // Next tap: reminded in the last day, so nobody is left.
    f.notes.length = 0;
    f.sandbox.remindAllOverdue();
    assert.equal(f.opens.length, 1);
    assert.ok(f.notes.length === 1 && f.notes[0].title === 'All reminded', JSON.stringify(f.notes));
  });

  await check('#32 unchanged: only unusable numbers still say "not readable" and are skipped; no number at all says "No phone number"', () => {
    const bad = debtorFixture(['3334455', '0912345']);
    bad.sandbox.remindDebtor('c1');
    assert.equal(bad.opens.length, 0);
    assert.ok(bad.notes.length === 1 && bad.notes[0].title === 'Phone number not readable', JSON.stringify(bad.notes));
    bad.notes.length = 0;
    bad.sandbox.remindAllOverdue();
    assert.equal(bad.opens.length, 0);
    assert.ok(bad.notes.length === 1 && bad.notes[0].message.includes('Skipped 1 '), JSON.stringify(bad.notes));
    assert.deepEqual(reminderLog(bad), {}, 'an unreachable customer is never stamped');
    const none = debtorFixture([]);
    none.sandbox.remindDebtor('c1');
    assert.equal(none.opens.length, 0);
    assert.ok(none.notes.length === 1 && none.notes[0].title === 'No phone number', JSON.stringify(none.notes));
    // A usable first number is still the one used.
    const both = debtorFixture(['0923456789', '0912345678']);
    both.sandbox.remindDebtor('c1');
    assert.ok(both.opens.length === 1 && both.opens[0].startsWith('https://wa.me/218923456789?text='), JSON.stringify(both.opens));
  });

  // ================= #33 =================
  const dayRows = () => {
    const { first, prevFirst } = monthDays();
    return [
      // An old-format receipt: only a plain startDate, on the 1st of this month.
      { id: 'old', customerId: 'c1', status: 'Paid', isPaid: true, amountLocal: 500, amountUSD: 100, exchangeRate: 5, startDate: first },
      { id: 'new', customerId: 'c1', status: 'Paid', isPaid: true, amountLocal: 70, amountUSD: 14, exchangeRate: 5, createdAt: new Date().toISOString() },
      // Last month's base: a plain day on the 1st of last month.
      { id: 'prev', customerId: 'c1', status: 'Paid', isPaid: true, amountLocal: 1140, amountUSD: 228, exchangeRate: 5, startDate: prevFirst }
    ];
  };

  await check('#33 west of UTC: a receipt dated the 1st (plain day) counts in "Collected this month" and last month\'s 1st in "vs last month"', () => {
    process.env.TZ = 'America/New_York';
    const f = trackingFixture();
    const month = f.sandbox.shellMonthCollected(dayRows());
    assert.ok(near(month.collectedLyd, 570) && near(month.collectedUsd, 114), `collected ${month.collectedLyd} LYD / ${month.collectedUsd} USD, expected 570 / 114`);
    assert.equal(month.pct, -50, 'vs last month: 570 against 1,140');
    const days = daySums(f, dayRows());
    assert.ok(near(days.lyd, month.collectedLyd) && near(days.usd, month.collectedUsd), `the Daily summary's days add up to ${days.lyd} / ${days.usd}`);
  });

  await check('#33 west of UTC: Home counts a receipt written on the 1st and an ad the form dated the 1st (T00:00:00.000Z)', () => {
    process.env.TZ = 'America/New_York';
    const f = trackingFixture();
    const { first } = monthDays();
    const ads = [{ id: 'a1', customerId: 'c1', status: 'Completed', amountUSD: 50, spentUSD: 50, startDate: `${first}T00:00:00.000Z` },
      // The same day written without milliseconds is that day too (trackingDayKey reads both).
      { id: 'a2', customerId: 'c1', status: 'Completed', amountUSD: 25, spentUSD: 25, startDate: `${first}T00:00:00Z` }];
    const hero = String(f.sandbox.renderManagerHomeHero(dayRows(), ads, true));
    assert.equal(kpiValue(hero, 'Ad spend'), '$75.00');
    assert.equal(kpiValue(hero, 'Receipts'), '2', 'the receipts written this month: the plain-day one on the 1st and today\'s');
    assert.ok(hero.includes('570.00 LYD'), 'the hero figure');
  });

  await check('#33 unchanged east of UTC (the office, Africa/Tripoli)', () => {
    process.env.TZ = 'Africa/Tripoli';
    const f = trackingFixture();
    const { first } = monthDays();
    const month = f.sandbox.shellMonthCollected(dayRows());
    assert.ok(near(month.collectedLyd, 570) && near(month.collectedUsd, 114) && month.pct === -50, JSON.stringify([month.collectedLyd, month.collectedUsd, month.pct]));
    const hero = String(f.sandbox.renderManagerHomeHero(dayRows(), [{ id: 'a1', status: 'Completed', amountUSD: 50, spentUSD: 50, startDate: `${first}T00:00:00.000Z` }], true));
    assert.equal(kpiValue(hero, 'Ad spend'), '$50.00');
  });

  // ================= #94 =================
  await check('#94 money dated after this month (a clock running ahead) is not "Collected this month", and the days add up to the month', () => {
    process.env.TZ = 'Africa/Tripoli';
    const f = trackingFixture();
    const { y, m } = monthDays();
    const receipts = [
      { id: 'p1', customerId: 'c1', status: 'Paid', isPaid: true, amountLocal: 2000, amountUSD: 400, exchangeRate: 5, createdAt: new Date().toISOString(), collectionDate: new Date(Date.now() + 365 * DAY).toISOString() },
      { id: 'p2', customerId: 'c1', status: 'Paid', isPaid: true, amountLocal: 500, amountUSD: 100, exchangeRate: 5, createdAt: new Date().toISOString() },
      // The last evening of this month is still this month.
      { id: 'p3', customerId: 'c1', status: 'Paid', isPaid: true, amountLocal: 30, amountUSD: 6, exchangeRate: 5, createdAt: new Date(y, m + 1, 0, 23, 30).toISOString() }
    ];
    const month = f.sandbox.shellMonthCollected(receipts);
    assert.ok(near(month.collectedLyd, 530) && near(month.collectedUsd, 106), `collected ${month.collectedLyd} LYD / ${month.collectedUsd} USD, expected 530 / 106`);
    const days = daySums(f, receipts);
    assert.ok(near(days.lyd, month.collectedLyd) && near(days.usd, month.collectedUsd), `the Daily summary's days add up to ${days.lyd} / ${days.usd}`);
  });

  await check('#94 Home: a receipt written and an ad starting next month are not counted this month', () => {
    process.env.TZ = 'Africa/Tripoli';
    const f = trackingFixture();
    const { y, m, nextFirst } = monthDays();
    const receipts = [
      { id: 'w1', customerId: 'c1', status: 'Not Paid', isPaid: false, amountLocal: 100, amountUSD: 20, exchangeRate: 5, createdAt: new Date().toISOString() },
      { id: 'w2', customerId: 'c1', status: 'Not Paid', isPaid: false, amountLocal: 100, amountUSD: 20, exchangeRate: 5, createdAt: new Date(y, m + 1, 1, 12).toISOString() }
    ];
    const ads = [
      { id: 'a1', customerId: 'c1', status: 'Completed', amountUSD: 40, spentUSD: 40, startDate: new Date().toISOString() },
      { id: 'a2', customerId: 'c1', status: 'Completed', amountUSD: 30, spentUSD: 30, startDate: `${nextFirst}T00:00:00.000Z` }
    ];
    const hero = String(f.sandbox.renderManagerHomeHero(receipts, ads, true));
    assert.equal(kpiValue(hero, 'Receipts'), '1');
    assert.equal(kpiValue(hero, 'Ad spend'), '$40.00');
  });

  process.env.TZ = 'Africa/Tripoli';
  console.log(failed ? `\n${failed} check(s) failed` : '\nall checks passed');
  process.exit(failed ? 1 : 0);
})().catch(error => { console.error(error); process.exit(2); });
