#!/usr/bin/env node
// Bug hunt round 5 cross-review, src/13-filters-helpers.js, run against the authoritative src/ fragments.
//
// #1 A local-mode Mark Delivered saved different money than the server's settlement truth for the same
//    completion. On a receipt whose stored rate is not LYD per USD (a one-row Libyana/Madar plan stores
//    that row's Rate 2, 13.857 units per USD; imported data can carry the junk rate 1), every dinar row's
//    Rate 2 is seeded with that stored rate. So 700 LYD cash on a $72.18 / 700 LYD Libyana plan was
//    credited $50.53 (the server stores $72.18), and 485 LYD on a $50 / 485 LYD rate-1 receipt $485 (the
//    server stores $50). No local completion stored customerOutstandingUSD, which the server always
//    stores, so after a partial payment the receipt card's Customer debt, the Collect target and the
//    Deliveries "To collect" kept the gross debt. The form's dollar figure was wrong in server mode too
//    ("700.00 LYD ($50.53)"). Local mode now stores what server/settlement_truth.py stores, including the
//    collected LYD and the payment rows #3 made it store (a dollar row priced at 13.857 in the debt's LYD).
//    The collected LYD is also judged in whole piasters, as the server rounds it first: an exact $49.83 at
//    7.1234 (354.959022 LYD against the stored 354.96) was "UNDERPAID", and saved Not Paid in local mode.
//
// Every expected figure below is the server's own output for the same rows: apply_delivery_completion_truth
// called with the same receipt, collected amount, payment rows and collection target.
// Run: node scripts/bughunt/r5x-13_filters_helpers.test.js   (exits 1 when any check fails)
'use strict';

const assert = require('node:assert/strict');
const loadBrowserSource = require('../helpers/load-browser-source.js');

let failures = 0;
async function check(name, fn) {
  try {
    await fn();
    console.log(`  PASS  ${name}`);
  } catch (error) {
    failures += 1;
    console.log(`  FAIL  ${name}\n        ${String(error && error.message || error).split('\n').join('\n        ')}`);
  }
}
const plain = value => JSON.parse(JSON.stringify(value));
const near = (actual, expected, label, tolerance = 0.000001) =>
  assert.ok(Math.abs(Number(actual) - expected) <= tolerance, `${label}: expected ${expected}, got ${JSON.stringify(actual)}`);
const PHOTO = `data:image/jpeg;base64,${'A'.repeat(64)}`;

// A receipt planned as ONE Libyana row: the form stored that row's Rate 2 (Libyana units per USD) as the
// receipt's exchangeRate; the debt is $72.18 / 700 LYD, a debt ratio of 9.698 LYD per USD.
const LIBYANA = { status: 'Not Paid', isPaid: false, amountUSD: 72.18, amountLocal: 700, debtAmountUSD: 72.18, debtAmountLocal: 700,
  exchangeRate: 13.857, statusDetail: { notPaidCollection: 'delivery' },
  plannedPayments: [{ method: 'Libyana', amount: 1000, rate: 0.7, rate2: 13.857, collectionType: 'delivery' }] };
// Imported data: the junk rate 1 on a $50 / 485 LYD debt (9.7 LYD per USD).
const RATE_ONE = { status: 'Not Paid', isPaid: false, amountUSD: 50, amountLocal: 485, exchangeRate: 1, statusDetail: { notPaidCollection: 'delivery' },
  plannedPayments: [{ method: 'Cash (USD)', amount: 50, rate: 1, rate2: 1, collectionType: 'delivery' }] };
// An ordinary receipt: its stored rate is LYD per USD.
const ORDINARY = { status: 'Not Paid', isPaid: false, amountUSD: 100, amountLocal: 500, exchangeRate: 5, statusDetail: { notPaidCollection: 'delivery' }, payments: [] };
// Rows exactly as the open form seeds them: a dinar row at Rate 1 = 1, a dollar row at Rate 1 = the receipt's own rate,
// and Rate 2 = the receipt's own rate on both.
const cash = (amount, stored) => ({ method: 'Cash (LYD)', amount, rate: 1, rate2: stored });
const dollars = (amount, stored) => ({ method: 'Cash (USD)', amount, rate: stored, rate2: stored });

// The completion form open on receipt r1 (In Progress, assigned to the admin) with `rows` typed in, read through the
// real getPaymentTotalsFromDom and _readDeliveryPaymentRows. Local mode saves through the real updateRecord.
function openForm(receipt, rows, { serverMode = false, ads = [] } = {}) {
  const f = loadBrowserSource();
  const { sandbox, state, run } = f;
  run('RenderQueue.schedule = () => {};');
  state.serverMode = serverMode;
  state.customers = [{ id: 'c1', name: 'Ali' }];
  state.ads = ads;
  state.receipts = [{ id: 'r1', recordType: 'receipt', customerId: 'c1', createdBy: 'admin', tempReceiptNo: 'D1', receiptType: 'DELIVERY_TEMP',
    deliveryStatus: 'In Progress', deliveryPersonId: 'admin', transfers: [], _lastModified: 7, createdAt: '2026-12-01T10:00:00.000Z', ...receipt }];
  const notes = [];
  sandbox.showNotification = (title, message, type) => notes.push({ title, message, type });
  const rowEl = row => {
    const values = { '.payment-method': row.method, '.payment-amount': String(row.amount), '.payment-rate1': String(row.rate), '.payment-rate2': String(row.rate2) };
    return { querySelector: sel => (sel in values ? { value: values[sel] } : null) };
  };
  const field = value => ({ value, textContent: '', dataset: { imageData: PHOTO, receiptId: 'r1' }, disabled: false, remove() {} });
  const els = {
    'delivery-final-receipt-no': field('88002'), 'delivery-receipt-image-data': field(''), 'delivery-driver-notes': field(''),
    'delivery-fee-method': field('Cash (LYD)'), 'delivery-fee-amount': field('0'), 'delivery-complete-submit': field(''),
    'delivery-complete-modal': field(''), 'delivery-collected-total': field(''), 'delivery-fee-compare': field(''), 'delivery-debt-compare': field(''),
    'delivery-collected-payments': { querySelectorAll: sel => (sel === '.payment-split-item' ? rows.map(rowEl) : []) }
  };
  sandbox.document.getElementById = id => els[id] || null;
  run("_deliveryCompletionOpen = { id: 'r1', lastMod: 7 }");
  const shown = () => { run('updateReceiptDeliveryCompletionComputed()'); return { total: els['delivery-collected-total'].textContent, verdict: els['delivery-debt-compare'].textContent }; };
  const submit = async () => { await run("submitReceiptDeliveryCompletion('r1')"); return plain(state.receipts[0]); };
  return { ...f, notes, shown, submit };
}

(async () => {
  await check('#1 local: 700 LYD cash on a one-row Libyana plan saves $72.18 as the server does (was $50.53), and its row backs those dollars', async () => {
    const form = openForm(LIBYANA, [cash(700, 13.857)]);
    const saved = await form.submit();
    assert.equal(form.notes.pop()?.title, 'Delivered', JSON.stringify(form.notes));
    assert.deepEqual([saved.status, saved.paymentResult, saved.amountLocal, saved.amountCollectedFromCustomer], ['Paid', 'PAID_EXACT', 700, 700]);
    assert.equal(saved.amountUSD, 72.18, 'before: $50.53 (700 / the seeded Rate 2 13.857); the customer lost $21.65 of ads credit');
    assert.equal(saved.customerOutstandingUSD, 0, 'the server always stores what is still owed');
    // The server rewrites the row's Rate 2 to the debt ratio (700 / 72.18): a later edit of the row re-derives $72.18, not $50.53.
    near(saved.payments[0].rate2, 700 / 72.18, 'Cash (LYD) Rate 2', 1e-9);
    assert.deepEqual([saved.payments[0].method, saved.payments[0].amount, saved.payments[0].rate], ['Cash (LYD)', 700, 1]);
    // The driver's trail keeps what was typed.
    assert.equal(saved.deliveryHistory.pop().amountCollectedFromCustomer, 700);
  });

  await check('#1 local: 485 LYD cash on a rate-1 receipt saves $50 (was $485: $435 of credit minted); the customer\'s credit is the $50 paid', async () => {
    const form = openForm(RATE_ONE, [cash(485, 1)]);
    assert.equal(form.run('getCustomerStats("c1")').balanceUSD, -50, 'fixture: the customer owes the $50 receipt');
    const saved = await form.submit();
    assert.deepEqual([saved.status, saved.paymentResult, saved.amountLocal], ['Paid', 'PAID_EXACT', 485], JSON.stringify(form.notes));
    assert.equal(saved.amountUSD, 50, 'before: $485');
    near(saved.payments[0].rate2, 9.7, 'Cash (LYD) Rate 2 (before: 1)', 1e-9);
    assert.equal(form.run('getCustomerStats("c1")').balanceUSD, 50, 'before: $485 of ads credit for a $50 payment');
    // Dollars on the same receipt: $50 at Rate 1 = 1 is the whole debt, and the stored LYD is the debt's (#3), not 50.
    const usd = await openForm(RATE_ONE, [dollars(50, 1)]).submit();
    assert.deepEqual([usd.amountUSD, usd.amountLocal, usd.amountCollectedFromCustomer, usd.paymentResult], [50, 485, 485, 'PAID_EXACT'], 'before: amountCollectedFromCustomer 50');
    assert.deepEqual([usd.payments[0].rate, usd.payments[0].rate2], [9.7, 9.7], 'the dollar row in the debt\'s LYD (before: 1 / 1)');
  });

  await check('#1 local: a partial completion stores what the customer still owes, so the debt shown and collected is the rest, not the gross', async () => {
    // $51 of dollar cash on the Libyana plan (Rate 1 = 13.857): the server stores 21.18 still owed.
    const form = openForm(LIBYANA, [dollars(51, 13.857)]);
    const saved = await form.submit();
    assert.deepEqual([saved.status, saved.paymentResult, saved.amountUSD, saved.amountLocal], ['Not Paid', 'UNDERPAID', 51, 494.6], JSON.stringify(form.notes));
    near(saved.remainingDue, 205.4, 'remainingDue', 0.000001);
    assert.equal(saved.customerOutstandingUSD, 21.18, 'before: not stored');
    const target = plain(form.run('getReceiptCollectionTarget(state.receipts[0])'));
    assert.equal(target.amountUSD, 21.18, 'the card\'s Customer debt, the Collect target and Deliveries "To collect" (before: the gross $72.18)');
    near(target.amountLocal, 205.4, 'that debt in LYD (before: 700)', 0.005);
    // Every local partial completion, not only these receipts: 300 of a $100 / 500 LYD debt leaves $40.
    const ordinary = openForm(ORDINARY, [cash(300, 5)]);
    const rest = await ordinary.submit();
    assert.deepEqual([rest.paymentResult, rest.amountUSD, rest.remainingDue, rest.customerOutstandingUSD], ['UNDERPAID', 60, 200, 40], 'before: no customerOutstandingUSD');
    assert.equal(ordinary.run('getReceiptCollectionTarget(state.receipts[0])').amountUSD, 40, 'before: $100');
    assert.deepEqual(rest.payments.map(p => [p.rate, p.rate2]), [[1, 5]], 'an ordinary receipt\'s rows are saved as typed');
    // Nothing collected: the whole debt is still owed.
    const none = await openForm(LIBYANA, []).submit();
    assert.deepEqual([none.paymentResult, none.amountUSD, none.customerOutstandingUSD], ['UNDERPAID', 0, 72.18]);
  });

  await check('#1 local: an exact $72.18 in dollars stores the server\'s figures: $72.18, 700 LYD collected, the dollar row in the debt\'s LYD', async () => {
    const saved = await openForm(LIBYANA, [dollars(72.18, 13.857)]).submit();
    assert.deepEqual([saved.status, saved.paymentResult, saved.amountLocal, saved.customerOutstandingUSD], ['Paid', 'PAID_EXACT', 700, 0]);
    assert.equal(saved.amountUSD, 72.18, 'before: $72.19 (the rows\' rounding, not the server\'s)');
    assert.equal(saved.amountCollectedFromCustomer, 700, 'before: 1000.19826, beside amountLocal 700');
    assert.deepEqual([saved.payments[0].rate, saved.payments[0].rate2], [9.698, 9.698], 'before: 13.857 / 13.857 (the row read 1,000.20 LYD)');
    near(saved.deliveryHistory.pop().amountCollectedFromCustomer, 72.18 * 13.857, 'the trail keeps the typed LYD');
    // Mixed: $50 of dollars (Rate 1 = 13.857) and 100 LYD cash.
    const mixed = await openForm(LIBYANA, [dollars(50, 13.857), cash(100, 13.857)]).submit();
    assert.deepEqual([mixed.amountUSD, mixed.amountLocal, mixed.amountCollectedFromCustomer, mixed.customerOutstandingUSD], [60.31, 584.9, 584.9, 11.87]);
    assert.deepEqual([mixed.payments[0].rate, mixed.payments[0].rate2], [9.698, 9.698]);
    near(mixed.payments[1].rate2, 700 / 72.18, 'the dinar row\'s Rate 2', 1e-9);
    // A company-covered share ($20 of the $72.18): the customer's 300 LYD and what they still owe.
    const covered = await openForm({ ...LIBYANA, companyCoveredUSD: 20 }, [cash(300, 13.857)]).submit();
    assert.deepEqual([covered.paymentResult, covered.amountUSD, covered.customerOutstandingUSD], ['UNDERPAID', 30.93, 21.25], 'before: $21.66, no outstanding');
    near(covered.remainingDue, 206.04, 'remainingDue', 0.000001);
  });

  await check('#1 local: with a Driver ad holding the $72.18 due, the 700 LYD cash completion is saved and funds the ad (was refused)', async () => {
    const ad = { id: 'a1', recordType: 'ad', customerId: 'c1', createdBy: 'admin', status: 'Active', amountUSD: 72.18, exchangeRate: 13.857,
      isPaid: false, paymentStatus: 'not_paid', collectionMethod: 'driver', linkedDeliveryReceiptId: 'r1', receiptId: 'r1',
      receiptAllocations: [], dueAllocations: [{ receiptId: 'r1', amountUSD: 72.18 }], _lastModified: 3 };
    const form = openForm(LIBYANA, [cash(700, 13.857)], { ads: [ad] });
    const saved = await form.submit();
    assert.ok(!form.notes.some(n => n.type === 'error'), `before: "Paid receipt balance is insufficient for all linked ads": ${JSON.stringify(form.notes)}`);
    assert.deepEqual([saved.status, saved.amountUSD, saved.deliveryStatus], ['Paid', 72.18, 'Delivered']);
    const funded = plain(form.state.ads[0]);
    assert.deepEqual([funded.paymentStatus, funded.receiptAllocations, funded.dueAllocations], ['paid', [{ receiptId: 'r1', amountUSD: 72.18 }], []]);
  });

  await check('#1 the collected LYD is judged in whole piasters, as the server judges it: an exact payment is never "UNDERPAID (0.00 LYD remaining)"', async () => {
    // Exactly $49.83 at the receipt's whole rate 7.1234 is 354.959022 LYD; the debt is stored as 354.96. The server
    // rounds the collected LYD to the piaster first: PAID_EXACT, Paid. Before, local mode saved Not Paid with 0.000978 LYD owed.
    const fourDecimals = { status: 'Not Paid', isPaid: false, amountUSD: 49.83, amountLocal: 354.96, exchangeRate: 7.1234, statusDetail: { notPaidCollection: 'delivery' }, payments: [] };
    const exact = openForm(fourDecimals, [dollars(49.83, 7.1234)]);
    assert.equal(exact.shown().verdict, 'Payment: PAID EXACT', 'before: "Payment: UNDERPAID (0.00 LYD remaining)"');
    const saved = await exact.submit();
    assert.deepEqual([saved.status, saved.paymentResult, saved.remainingDue, saved.amountLocal, saved.customerOutstandingUSD], ['Paid', 'PAID_EXACT', 0, 354.96, 0], 'before: Not Paid, UNDERPAID 0.000978');
    near(saved.deliveryHistory.pop().amountCollectedFromCustomer, 354.959022, 'the driver\'s trail keeps the typed LYD');
    // On a rate-1 receipt: 507.14 Libyana units at 0.70 are 354.998 LYD of a $50 / 355 LYD debt.
    const units = await openForm({ ...RATE_ONE, amountLocal: 355 }, [{ method: 'Libyana', amount: 507.14, rate: 0.7, rate2: 1 }]).submit();
    assert.deepEqual([units.status, units.paymentResult, units.amountUSD, units.amountLocal, units.customerOutstandingUSD], ['Paid', 'PAID_EXACT', 50, 355, 0], 'before: Not Paid, UNDERPAID 0.002');
    // The server's request sanitizer rounds amountCollectedFromCustomer to the piaster (round(x, 2)) before the truth runs.
    assert.equal(units.amountCollectedFromCustomer, 355, 'the LYD the server stores (round(354.998, 2)), not the raw 354.998');
    near(units.payments[0].rate2, 7.1 / 0.7, 'the Libyana row\'s Rate 2 backs its dollars', 1e-9);
    // The collected LYD is rounded as the debt is (getReceiptCollectionTarget: Math.round(x * 100) / 100). The local receipt
    // form stores a plan's raw LYD: 135.05 Libyana units at 0.70 plus 42.97 LYD is 137.505, read as a 137.51 debt, so the
    // same rows collected must read 137.51 too (toFixed(2) reads 137.50: "UNDERPAID", Not Paid on an exact collection).
    const plan = [{ method: 'Libyana', amount: 135.05, rate: 0.7, rate2: 5 }, cash(42.97, 5)];
    const planned = await openForm({ ...ORDINARY, amountUSD: 27.5, amountLocal: 135.05 * 0.7 + 42.97, plannedPayments: plan }, plan).submit();
    assert.deepEqual([planned.status, planned.paymentResult, planned.remainingDue, planned.amountLocal], ['Paid', 'PAID_EXACT', 0, 137.51]);
  });

  await check('#1 the form shows the dollars the server credits and the LYD it stores (server and local mode)', async () => {
    for (const serverMode of [false, true]) {
      const label = serverMode ? 'server mode' : 'local mode';
      assert.equal(openForm(LIBYANA, [cash(700, 13.857)], { serverMode }).shown().total, '700.00 LYD ($72.18)', `${label}: before "700.00 LYD ($50.53)"`);
      assert.equal(openForm(RATE_ONE, [cash(485, 1)], { serverMode }).shown().total, '485.00 LYD ($50.00)', `${label}: before "485.00 LYD ($485.00)"`);
      const exact = openForm(LIBYANA, [dollars(72.18, 13.857)], { serverMode }).shown();
      assert.deepEqual([exact.total, exact.verdict], ['700.00 LYD ($72.18)', 'Payment: PAID EXACT'], `${label}: before "1,000.20 LYD ($72.19)"`);
      const partial = openForm(LIBYANA, [dollars(51, 13.857)], { serverMode }).shown();
      assert.deepEqual([partial.total, partial.verdict], ['494.60 LYD ($51.00)', 'Payment: UNDERPAID (205.40 LYD remaining)'], `${label}: before "706.71 LYD ($51.00)"`);
    }
    // An ordinary receipt keeps the rows' own figures.
    assert.equal(openForm(ORDINARY, [cash(300, 5)]).shown().total, '300.00 LYD ($60.00)');
    assert.equal(openForm({ ...ORDINARY, exchangeRate: 9.7, amountLocal: 970 }, [cash(700, 9.7)]).shown().total, '700.00 LYD ($72.18)', 'the rows\' rounding, unchanged');
  });

  await check('#1 server mode sends the typed rows and the typed LYD (the server re-prices them) and never customerOutstandingUSD (it refuses it)', async () => {
    const form = openForm(LIBYANA, [dollars(51, 13.857)], { serverMode: true });
    const sent = [];
    form.sandbox.apiPatchEntity = async (collection, id, updates) => { sent.push(plain(updates)); return { data: { ...form.state.receipts[0], ...updates, _lastModified: 8 } }; };
    form.sandbox.refreshAdsAfterReceiptServerCascade = async () => ({ consistent: true });
    await form.submit();
    assert.equal(sent.length, 1, JSON.stringify(form.notes));
    assert.ok(!('customerOutstandingUSD' in sent[0]), 'the server answers a sent customerOutstandingUSD with 405 "Company coverage fields are server-controlled"');
    near(sent[0].amountCollectedFromCustomer, 51 * 13.857, 'the typed LYD: the server finds the priced dollars in it');
    assert.deepEqual(sent[0].payments.map(p => [p.method, p.amount, p.rate, p.rate2]), [['Cash (USD)', 51, 13.857, 13.857]], 'the typed rows');
    assert.equal(sent[0].amountUSD, 51, 'the dollars it sends are the server\'s');
    const rateOne = openForm(RATE_ONE, [cash(485, 1)], { serverMode: true });
    rateOne.sandbox.apiPatchEntity = async (collection, id, updates) => { sent.push(plain(updates)); return { data: { ...rateOne.state.receipts[0], ...updates, _lastModified: 8 } }; };
    rateOne.sandbox.refreshAdsAfterReceiptServerCascade = async () => ({ consistent: true });
    await rateOne.submit();
    assert.equal(sent[1].amountUSD, 50, 'before: $485 in the request (the server re-derives it)');
    assert.deepEqual(sent[1].payments.map(p => p.rate2), [1], 'the typed Rate 2 goes to the server unchanged');
  });

  if (failures) { console.error(`\n${failures} check(s) failed`); process.exit(1); }
  console.log('All checks passed.');
})();
