#!/usr/bin/env node
/**
 * Bug hunt round 5 cross-file review, src/12d-manager-shell.js.
 *
 * #14 Collect picked a customer's oldest unpaid receipt from every Not Paid receipt. Two kinds keep Not Paid
 *     after they stop being a debt: a delivery the driver canceled (deliveryStatus Canceled) and a receipt
 *     the company covered in full (customerOutstandingUSD 0). Round 5 moved the statement's unpaid count
 *     (#97, statementUnpaidCount) and the server's receipt_overdue alert (#104, _receipt_debt_fact) to the
 *     debt rule, so Collect was the only reader left that counted them: a customer owing $30 since 5 days
 *     showed "#D17 · 45 days" in red, and the dashboard, the staff Home "Needs you" line and "Remind all
 *     overdue" called them overdue, while the statement said "Unpaid receipts: 1" and no alert was raised.
 *     With one real debt and one canceled delivery, "Collect" opened the receipts list instead of the
 *     real receipt's form. Collect now keeps only receipts that are still owed, by the statement's rule.
 *
 * Loads the authoritative src/ files (the main manifest, then the lazy 12g statement and 12b dashboard on
 * top), never the generated bundles.
 *
 * Run: node scripts/bughunt/r5x-12d_manager_shell.test.js
 */
'use strict';
process.env.TZ = 'Africa/Tripoli';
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
const DAY = 86400000;
const ago = days => new Date(Date.now() - days * DAY).toISOString();
const plainEscape = value => String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#039;');
const admin = { id: 'admin', name: 'Owner', role: 'Admin', permissions: {} };

// An unpaid in-shop receipt (rate 5).
const shopReceipt = (id, customerId, serialNumber, usd, days, extra = {}) => ({ id, recordType: 'receipt', customerId, serialNumber, amountUSD: usd, amountLocal: usd * 5, exchangeRate: 5,
  status: 'Not Paid', isPaid: false, deliveryStatus: 'Office', statusDetail: { notPaidCollection: 'in_shop' }, payments: [], transfers: [], createdBy: 'admin', createdAt: ago(days), ...extra });
// A driver delivery (D#), unpaid; the cancel flows only set deliveryStatus Canceled and keep Not Paid.
const deliveryReceipt = (id, customerId, tempReceiptNo, usd, days, deliveryStatus, extra = {}) => ({ id, recordType: 'receipt', customerId, tempReceiptNo, receiptType: 'DELIVERY', amountUSD: usd, amountLocal: usd * 5,
  exchangeRate: 5, status: 'Not Paid', isPaid: false, deliveryStatus, statusDetail: { notPaidCollection: 'delivery' }, payments: [], transfers: [], createdBy: 'admin', createdAt: ago(days), ...extra });

// The finding's two customers.
const findingReceipts = () => [
  shopReceipt('s200', 'c1', 'S200', 30, 5),
  deliveryReceipt('d17', 'c1', 'D17', 50, 45, 'Canceled', { deliveryCancelReason: 'Customer refused', deliveryCancelledAt: ago(45), deliveryCancelledBy: 'driver1' }),
  shopReceipt('s300', 'c2', 'S300', 20, 3),
  // Covered in full by the company: the coverage route keeps it Not Paid.
  shopReceipt('s100', 'c2', 'S100', 40, 60, { companyCoveredUSD: 40, customerOutstandingUSD: 0 })
];

function fixture(receipts = findingReceipts()) {
  const f = loadBrowserSource();
  f.run(src('12g-statement.js'));
  f.run(src('12b-control-center.js'));
  f.run('Security').escapeHtml = plainEscape;
  f.state.currentUser = admin;
  f.state.users = [admin];
  f.state.language = 'en';
  f.state.defaultExchangeRate = 5;
  f.state.customers = [
    { id: 'c1', name: 'Mona Trading', phones: ['0912345678'], createdBy: 'admin' },
    { id: 'c2', name: 'Tripoli Sweets', phones: ['0923456789'], createdBy: 'admin' }
  ];
  f.state.receipts = receipts;
  f.state.ads = [];
  f.notes = [];
  f.sandbox.showNotification = (title, message, type) => { f.notes.push({ title, message, type }); };
  f.opens = [];
  f.sandbox.window.open = url => { f.opens.push(url); return { opener: {} }; };
  f.sandbox.isPackagedMobileApp = () => false;
  return f;
}
const rowsById = f => new Map(f.sandbox.shellDebtorRows().map(row => [String(row.customer.id), row]));
const summary = row => JSON.stringify({ ageDays: row.ageDays, overdue: row.overdue, number: row.number, unpaid: row.unpaid.map(r => r.id) });

// openDebtorCollection with the form, the status tab and the receipts list recorded (as test-review-regressions r6 C n=9/19).
function recordCollect(f) {
  const calls = [];
  f.sandbox.editReceipt = async id => { calls.push(['edit', id]); f.state.activeModal = 'receipt'; f.state.modalData = f.state.receipts.find(r => r.id === id); };
  f.sandbox.setReceiptStatus = (tab, status) => calls.push(['status', status]);
  f.sandbox.openCustomerReceipts = cid => { calls.push(['list', cid]); return true; };
  f.sandbox.document.querySelector = selector => (selector === '#receipt-status-tabs button[data-status="Paid"]' ? { dataset: { status: 'Paid' } } : null);
  return calls;
}

(async () => {
  await check('#14 Collect: the age and number come from the receipt still owed, not a canceled delivery or a receipt the company covered in full (before: #D17 · 45 days and #S100 · 60 days, overdue)', () => {
    const f = fixture();
    const rows = rowsById(f);
    assert.equal(rows.size, 2, 'both customers owe money');
    const c1 = rows.get('c1'), c2 = rows.get('c2');
    // The money was right before and stays right.
    assert.ok(near(c1.dueLyd, 150) && near(c1.dueUsd, 30) && near(c2.dueLyd, 100) && near(c2.dueUsd, 20), JSON.stringify([c1.dueLyd, c1.dueUsd, c2.dueLyd, c2.dueUsd]));
    assert.ok(c1.ageDays === 5 && c1.overdue === false && c1.number === 'S200', summary(c1));
    assert.ok(c2.ageDays === 3 && c2.overdue === false && c2.number === 'S300', summary(c2));
    const html = String(f.sandbox.renderCollectView());
    assert.ok(html.includes('2 customers · 0 overdue'), (/\d+ customers? · \d+ overdue/.exec(html) || ['no header'])[0]);
    assert.ok(html.includes('<bdi>#S200</bdi>') && html.includes('<bdi>#S300</bdi>'), 'each row names its real debt');
    assert.ok(!html.includes('#D17') && !html.includes('#S100') && !html.includes('text-rose-600 font-bold'), 'no red age for a receipt that owes nothing');
  });

  await check('#14 the same receipts as the statement\'s "Unpaid receipts" (statementUnpaidCount, the overdue alert\'s rule) for every customer', () => {
    const f = fixture();
    const index = f.sandbox.buildCustomerStatsIndex();
    for (const row of f.sandbox.shellDebtorRows(index)) {
      const id = String(row.customer.id);
      const statement = f.sandbox.statementUnpaidCount(index.receiptsByCustomer.get(id) || []);
      assert.equal(row.unpaid.length, statement, `${id}: Collect holds ${row.unpaid.length} unpaid receipt(s), the statement counts ${statement}`);
    }
  });

  await check('#14 the dashboard, the staff Home "Needs you" line and "Remind all overdue" no longer call these customers overdue', () => {
    const f = fixture();
    // Owner dashboard (12b countControlCenterToday): its overdue line is Collect's "Overdue" filter.
    const today = f.sandbox.countControlCenterToday();
    assert.equal(today.overdue, 0, `dashboard overdue: ${today.overdue}`);
    assert.ok(near(today.owedLyd, 250), `the owed total is unchanged: ${today.owedLyd}`);
    // Reminders: the "Remind all overdue (n)" button, and a tap opens nobody.
    const reminders = String(f.sandbox.renderRemindersView());
    assert.ok(reminders.includes('Remind all overdue (0)'), (/Remind all overdue \(\d+\)/.exec(reminders) || ['no button'])[0]);
    f.sandbox.remindAllOverdue();
    assert.equal(f.opens.length, 0, `WhatsApp opened for ${JSON.stringify(f.opens)}`);
    // Staff Home: no "customers are overdue" line.
    f.state.currentUser = { id: 'emp', name: 'Sara', role: 'Employee', permissions: { receipts: ['view'], customers: ['view', 'viewBalance'] } };
    f.state.users = [admin, f.state.currentUser];
    const needs = String(f.sandbox.shellHomeNeeds(f.sandbox.buildCustomerStatsIndex()));
    assert.ok(!needs.includes('data-attention="overdue"'), (/data-attention="overdue".*?<strong>[^<]*/.exec(needs) || [''])[0]);
  });

  await check('#14 "Collect" on a customer with one real debt and a canceled delivery opens that receipt\'s form with Paid chosen (before: the receipts list)', async () => {
    const f = fixture();
    let calls = recordCollect(f);
    await f.sandbox.openDebtorCollection('c1');
    assert.deepEqual(calls, [['edit', 's200'], ['status', 'Paid']]);
    calls = recordCollect(f);
    await f.sandbox.openDebtorCollection('c2');
    assert.deepEqual(calls, [['edit', 's300'], ['status', 'Paid']], 'the receipt covered in full is not a second debt');
  });

  await check('#14 unchanged: a debt still owed stays overdue (part covered, a live delivery, a driver\'s underpaid completion, an old receipt with no amount)', async () => {
    const f = fixture([
      // Covered in part: the customer still owes $30 of it.
      shopReceipt('p1', 'c1', 'P1', 40, 45, { companyCoveredUSD: 10, customerOutstandingUSD: 30 }),
      // A delivery still on its way (no coverage fields): the status decides.
      deliveryReceipt('d5', 'c2', 'D5', 20, 40, 'Needs Delivery'),
      // The driver collected $70 of $100 and $30 is still outstanding.
      deliveryReceipt('d9', 'c3', 'D9', 70, 50, 'Delivered', { amountLocal: 350, debtAmountUSD: 100, debtAmountLocal: 500, amountCollectedFromCustomer: 350, paymentResult: 'UNDERPAID', deliveredAt: ago(2), customerOutstandingUSD: 30 }),
      // An old receipt with no amount and no coverage fields: an unknown amount is not zero.
      { id: 'o1', recordType: 'receipt', customerId: 'c4', serialNumber: 'O1', status: 'Not Paid', isPaid: false, payments: [], transfers: [], createdAt: ago(70) }
    ]);
    f.state.customers.push({ id: 'c3', name: 'Medina Coffee', createdBy: 'admin' }, { id: 'c4', name: 'Old Shop', createdBy: 'admin' });
    // c3's $100 ad ran on the delivery's due credit; c4's debt is an unpaid ad, and its no-amount receipt is the open receipt Collect dates it by.
    f.state.ads = [
      { id: 'a3', recordType: 'ad', customerId: 'c3', amountUSD: 100, amountLocal: 500, exchangeRate: 5, spentUSD: 100, status: 'Active', paymentStatus: 'not_paid', isPaid: false,
        collectionMethod: 'in_shop', receiptId: 'd9', receiptAllocations: [], dueAllocations: [{ receiptId: 'd9', amountUSD: 100 }], dueAmountToUseUSD: 100, createdAt: ago(50) },
      { id: 'a4', recordType: 'ad', customerId: 'c4', amountUSD: 10, spentUSD: 10, exchangeRate: 5, amountLocal: 50, status: 'Completed', paymentStatus: 'not_paid', isPaid: false,
        collectionMethod: 'in_shop', receiptAllocations: [], dueAllocations: [], createdAt: ago(70) }
    ];
    const rows = rowsById(f);
    assert.ok(rows.get('c1') && rows.get('c1').overdue && rows.get('c1').ageDays === 45 && rows.get('c1').number === 'P1', rows.get('c1') && summary(rows.get('c1')));
    assert.ok(rows.get('c2') && rows.get('c2').overdue && rows.get('c2').number === 'D5', rows.get('c2') && summary(rows.get('c2')));
    assert.ok(rows.get('c3') && rows.get('c3').overdue && rows.get('c3').number === 'D9', rows.get('c3') && summary(rows.get('c3')));
    assert.ok(rows.get('c4') && rows.get('c4').overdue && rows.get('c4').number === 'O1', rows.get('c4') && summary(rows.get('c4')));
    // Collect on the part-covered receipt still opens its form; a driver's receipt still opens the list.
    let calls = recordCollect(f);
    await f.sandbox.openDebtorCollection('c1');
    assert.deepEqual(calls, [['edit', 'p1'], ['status', 'Paid']]);
    calls = recordCollect(f);
    await f.sandbox.openDebtorCollection('c2');
    assert.deepEqual(calls, [['list', 'c2']]);
    assert.equal(f.state.receiptStatusFilter, 'not_paid');
  });

  await check('#14 a customer whose only debt is an ad left by a canceled delivery stays listed with that balance, with no open receipt (as the statement and the alert read it)', () => {
    const f = fixture([deliveryReceipt('d17', 'c1', 'D17', 50, 45, 'Canceled', { deliveryCancelReason: 'Customer refused', deliveryCancelledAt: ago(40) })]);
    f.state.customers = [f.state.customers[0]];
    f.state.ads = [{ id: 'a1', recordType: 'ad', customerId: 'c1', amountUSD: 50, spentUSD: 50, exchangeRate: 5, amountLocal: 250, status: 'Completed', paymentStatus: 'not_paid', isPaid: false,
      collectionMethod: 'delivery', linkedDeliveryReceiptId: 'd17', receiptAllocations: [], dueAllocations: [], createdAt: ago(45) }];
    const rows = f.sandbox.shellDebtorRows();
    assert.equal(rows.length, 1, 'the ad debt keeps the customer in Collect');
    assert.ok(near(rows[0].dueUsd, 50) && near(rows[0].dueLyd, 250), JSON.stringify([rows[0].dueUsd, rows[0].dueLyd]));
    assert.ok(rows[0].ageDays === null && rows[0].overdue === false && rows[0].number === '', summary(rows[0]));
    assert.equal(f.sandbox.statementUnpaidCount(f.state.receipts), 0);
    assert.ok(String(f.sandbox.renderCollectView()).includes('no open receipt'));
  });

  console.log(failed ? `\n${failed} check(s) failed` : '\nall checks passed');
  process.exit(failed ? 1 : 0);
})().catch(error => { console.error(error); process.exit(2); });
