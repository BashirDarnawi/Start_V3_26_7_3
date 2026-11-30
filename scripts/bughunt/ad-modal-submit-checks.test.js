#!/usr/bin/env node
// Bug hunt f04a (ad-modal-submit-checks): the Edit Ad save checks refused edits
// that the form showed as fine and the server accepts, and the edit history
// logged a funding change that never happened.
//   - Not Paid + Driver: the due-credit check did not add back the ad's own D#
//     share, so an unchanged edit was refused once that share was larger than
//     the receipt's free credit (src-main-66#2, src-main-70#1).
//   - Mixed Not Paid + In Shop: the paid-funds add-back read the stored []
//     mirror (`[] || rows`) and added back nothing (src-main-70#2).
//   - A Paid ad the company covered in full (company rows, no receipt row)
//     could never be saved again: "link at least one receipt" (src-main-70#3).
//   - History compared the emptied `allocations` with the stored rows, so a
//     link-only edit of a Not Paid ad with paid funds logged "-> 0" (src-main-70#4).
// Every check drives the real form helpers and handleModalSubmit from src/
// (main manifest) in a VM. Run: node scripts/bughunt/ad-modal-submit-checks.test.js
'use strict';
const assert = require('node:assert/strict');
const loadBrowserSource = require('../helpers/load-browser-source.js');

let failed = 0;
async function check(name, fn) {
  try {
    await fn();
    console.log(`  PASS  ${name}`);
  } catch (error) {
    failed += 1;
    console.log(`  FAIL  ${name}\n        ${String(error && error.message || error).split('\n').join('\n        ')}`);
  }
}
const plain = value => JSON.parse(JSON.stringify(value));

// One open Edit Ad form: the elements the ad form reads, the save boundary
// stubbed (server: saveAdThroughAtomicServer, local: updateRecord).
function adForm({ server = true } = {}) {
  const f = loadBrowserSource();
  const { sandbox, state, run } = f;
  sandbox.console = { ...sandbox.console, error() {} };
  run("Security.escapeHtml = s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\"/g, '&quot;')");
  const elements = new Map();
  const el = (id, value = '') => {
    if (!elements.has(id)) {
      elements.set(id, {
        id, value, dataset: {}, style: {}, textContent: '', innerHTML: '', disabled: false,
        classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
        setAttribute() {}, getAttribute() { return null; }, querySelector() { return null; }, querySelectorAll() { return []; }
      });
    }
    return elements.get(id);
  };
  // The receipt picker behaves like a <select>: the option marked "selected" becomes its value.
  let pickerHtml = '';
  elements.set('ad-temp-receipt-id', {
    id: 'ad-temp-receipt-id', value: '', dataset: {}, style: {},
    classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
    get innerHTML() { return pickerHtml; },
    set innerHTML(html) {
      pickerHtml = String(html);
      const selected = /<option value="([^"]*)" selected>/.exec(pickerHtml);
      this.value = selected ? selected[1] : '';
    }
  });
  sandbox.document.getElementById = id => elements.get(id) || null;
  const links = ['https://fb.example/ad'];
  sandbox.document.querySelectorAll = selector => (selector === '.ad-link-input' ? links.map(value => ({ value })) : []);
  const notes = [];
  const sent = [];
  const logs = [];
  sandbox.showNotification = (title, message, type) => notes.push({ title, message, type });
  sandbox.isServerModeEnabled = () => server;
  sandbox.closeModal = () => { state.activeModal = null; };
  sandbox.addLog = (action, type, id, text) => logs.push(text);
  sandbox.saveAdThroughAtomicServer = async (action, id, version, data) => { sent.push(plain(data)); return data; };
  sandbox.updateRecord = async (collection, id, data) => { sent.push(plain(data)); return true; };
  state.pages = [{ id: 'p1', name: 'Page', customerId: 'c1', customerIds: ['c1'] }];
  state.currentUser = { id: 'admin', name: 'Admin', role: 'Admin', permissions: {} };
  state.users = [state.currentUser];

  const open = (ad, fields, otherAds = []) => {
    state.ads = [...otherAds, ad];
    state.modalData = ad;
    state.activeModal = 'ad';
    state.tempAdPhotos = [];
    state.tempAdPhotosDirty = false;
    state.tempMergeFunding = null;
    state.tempMixedReceiptTargetUSD = null;
    sandbox.initAdFunding(ad);
    el('modal-form');
    for (const id of ['ad-temp-receipt-link', 'ad-linked-receipt-id', 'ad-temp-receipt-hint', 'ad-delivery-person',
      'ad-due-amount-section', 'ad-merge-funds-toggle', 'ad-due-available', 'ad-due-amount-to-use', 'ad-unpaid-financial',
      'ad-driver-budget-rate', 'ad-due-summary', 'ad-merged-paid-funds', 'ad-merged-funding-list', 'ad-merged-funding-summary',
      'ad-linked-receipt-change', 'ad-linked-receipt-label', 'ad-linked-receipt-help', 'ad-due-title', 'ad-due-amount-label']) el(id);
    for (const [id, value] of Object.entries(fields)) el(id).value = value;
  };
  const save = async () => {
    notes.length = 0;
    sent.length = 0;
    await sandbox.handleModalSubmit();
    const errors = notes.filter(note => note.type === 'error' || note.type === 'warning');
    return { errors, sent: sent.slice() };
  };
  return { ...f, el, links, notes, sent, logs, open, save };
}

const dates = { 'ad-start-date': '2026-11-01', 'ad-end-date': '2026-11-08', 'ad-days': '7', 'ad-page': 'p1', 'ad-customer-id': 'c1' };
const baseAd = (extra) => ({
  recordType: 'ad', customerId: 'c1', pageId: 'p1', status: 'Active', deliveryStatus: 'Office', exchangeRate: 10,
  adLinks: ['https://fb.example/ad'], adLink: 'https://fb.example/ad', startDate: '2026-11-01T00:00:00.000Z',
  endDate: '2026-11-08T00:00:00.000Z', days: 7, topUps: [], editHistory: [], editCount: 0, _lastModified: 7, ...extra
});
// A pending, driver-assigned delivery receipt: totalUSD of debt at rate 10.
const deliveryReceipt = (id, totalUSD) => ({
  id, recordType: 'receipt', customerId: 'c1', tempReceiptNo: id, status: 'Not Paid', isPaid: false, deliveryStatus: 'Pending',
  deliveryPersonId: 'drv1', amountUSD: totalUSD, amountLocal: totalUSD * 10, debtAmountUSD: totalUSD, debtAmountLocal: totalUSD * 10,
  exchangeRate: 10, payments: [], transfers: [], _lastModified: 3
});
const paidReceipt = (id, serial, totalUSD) => ({
  id, recordType: 'receipt', customerId: 'c1', serialNumber: serial, status: 'Paid', isPaid: true, deliveryStatus: 'Office',
  amountUSD: totalUSD, amountLocal: totalUSD * 5, exchangeRate: 5, payments: [], transfers: [], _lastModified: 2
});
const driverAd = (id, budgetUSD, dueUSD, extra = {}) => baseAd({
  id, paymentStatus: 'not_paid', isPaid: false, collectionMethod: 'driver', amountUSD: budgetUSD, amountLocal: budgetUSD * 10,
  linkedDeliveryReceiptId: 'D1', receiptId: 'D1', receiptAllocations: [], mergedPaidAllocations: [], hasMergedPaidFunds: false,
  receiptIds: [], fundingReceiptId: '', dueAllocations: [{ receiptId: 'D1', amountUSD: dueUSD }], dueAmountToUseUSD: dueUSD, ...extra
});
const driverFields = budget => ({ 'ad-payment-status': 'not_paid', 'ad-collection-method': 'driver', 'ad-driver-budget-usd': String(budget), ...dates });

async function main() {
  console.log('Ad save checks (bug hunt f04a)');

  // ---- src-main-66#2 / src-main-70#1: Not Paid + Driver due credit ----
  for (const server of [true, false]) {
    await check(`Driver (${server ? 'server' : 'local'} mode): an unchanged edit whose own $60 is more than the D#'s free $40 saves`, async () => {
      const t = adForm({ server });
      t.state.receipts = [deliveryReceipt('D1', 100)];
      t.open(driverAd('adD', 80, 60), driverFields(80));
      t.sandbox.refreshAdTempReceiptOptions();
      assert.equal(t.el('ad-linked-receipt-id').value, 'D1');
      assert.equal(t.el('ad-due-amount-to-use').value, '60.00', 'the form prefills the saved due share');
      assert.match(t.el('ad-due-available').textContent, /^Available: \$100\.00/, 'the form offers the receipt with this ad\'s own $60 back');
      assert.equal(t.sandbox.getDeliveryReceiptDueUsage('D1').remainingDueUSD, 40);
      const { errors, sent } = await t.save();
      assert.deepEqual(errors, [], 'before: "Due credit spend ($60.00) exceeds available ($40.00)."');
      assert.equal(sent.length, 1);
      assert.deepEqual(sent[0].dueAllocations, [{ receiptId: 'D1', amountUSD: 60 }]);
      assert.equal(sent[0].linkedDeliveryReceiptId, 'D1');
    });
  }
  await check('Driver: an ad that uses its whole D# ($100 of $100) re-saves (only the end date changes)', async () => {
    const t = adForm();
    t.state.receipts = [deliveryReceipt('D1', 100)];
    t.open(driverAd('adD', 100, 100), { ...driverFields(100), 'ad-end-date': '2026-11-10', 'ad-days': '9' });
    t.sandbox.refreshAdTempReceiptOptions();
    const { errors, sent } = await t.save();
    assert.deepEqual(errors, [], 'before: "Due credit spend ($100.00) exceeds available ($0.00)."');
    assert.equal(sent.length, 1);
    assert.deepEqual(sent[0].dueAllocations, [{ receiptId: 'D1', amountUSD: 100 }]);
  });
  await check('Driver: the receipt picker labels the ad\'s own D# with its share added back, as the due panel does', async () => {
    const t = adForm();
    t.state.receipts = [deliveryReceipt('D1', 100)];
    t.open(driverAd('adD', 80, 60), driverFields(80));
    t.sandbox.refreshAdTempReceiptOptions();
    assert.match(t.el('ad-temp-receipt-id').innerHTML, /D1 • \$100\.00 available/, `before: "D1 • $40.00 available"; got ${t.el('ad-temp-receipt-id').innerHTML}`);
  });
  await check('Driver: asking more than the own share plus the free credit is still refused', async () => {
    const t = adForm();
    t.state.receipts = [deliveryReceipt('D1', 100)];
    t.open(driverAd('adD', 120, 60), driverFields(120));
    t.sandbox.refreshAdTempReceiptOptions();
    t.el('ad-due-amount-to-use').value = '100.01';
    const { errors, sent } = await t.save();
    assert.equal(sent.length, 0);
    assert.deepEqual(errors.map(note => note.message), ['Due credit spend ($100.01) exceeds available ($100.00).']);
  });
  await check('Driver: relinking onto another D# gets no add-back from the old one', async () => {
    const t = adForm();
    const other = driverAd('adX', 30, 30, { linkedDeliveryReceiptId: 'D2', receiptId: 'D2', dueAllocations: [{ receiptId: 'D2', amountUSD: 30 }] });
    t.state.receipts = [deliveryReceipt('D1', 100), deliveryReceipt('D2', 50)];
    t.open(driverAd('adD', 80, 60), driverFields(80), [other]);
    t.sandbox.refreshAdTempReceiptOptions();
    t.sandbox.onAdTempReceiptChange('D2');
    assert.equal(t.el('ad-due-amount-to-use').value, '60.00', 'a relink keeps the old due share');
    const { errors, sent } = await t.save();
    assert.equal(sent.length, 0);
    assert.deepEqual(errors.map(note => note.message), ['Due credit spend ($60.00) exceeds available ($20.00).']);
  });

  // ---- src-main-70#2: mixed Not Paid + In Shop (paid rows only in receiptAllocations) ----
  const mixedShop = server => {
    const t = adForm({ server });
    t.state.receipts = [
      paidReceipt('rcpt_paid', '1001', 10),
      { id: 'U', recordType: 'receipt', customerId: 'c1', serialNumber: '2001', status: 'Not Paid', isPaid: false, deliveryStatus: 'Office',
        amountUSD: 0.37, amountLocal: 1.85, debtAmountUSD: 0.37, debtAmountLocal: 1.85, exchangeRate: 5,
        statusDetail: { notPaidCollection: 'office' }, payments: [], transfers: [], _lastModified: 2 }
    ];
    const other = baseAd({ id: 'adO', paymentStatus: 'paid', isPaid: true, collectionMethod: '', amountUSD: 5.37, exchangeRate: 5,
      receiptAllocations: [{ receiptId: 'rcpt_paid', amountUSD: 5.37 }], dueAllocations: [], mergedPaidAllocations: [] });
    // As the server stores a "Use Paid $4.63 + Unpaid $0.37" ad: the paid row only in receiptAllocations.
    const ad = baseAd({ id: 'adS', paymentStatus: 'not_paid', isPaid: false, collectionMethod: 'in_shop', amountUSD: 5, amountLocal: 25,
      exchangeRate: 5, receiptId: 'U', linkedDeliveryReceiptId: '', receiptAllocations: [{ receiptId: 'rcpt_paid', amountUSD: 4.63 }],
      mergedPaidAllocations: [], hasMergedPaidFunds: false, receiptIds: ['rcpt_paid'], fundingReceiptId: 'rcpt_paid',
      dueAllocations: [{ receiptId: 'U', amountUSD: 0.37 }], dueAmountToUseUSD: 0.37 });
    t.open(ad, { 'ad-payment-status': 'not_paid', 'ad-collection-method': 'in_shop', ...dates }, [other]);
    t.sandbox.onAdTempReceiptChange('U');
    return t;
  };
  for (const server of [true, false]) {
    await check(`Mixed In Shop (${server ? 'server' : 'local'} mode): an unchanged edit whose paid part holds the receipt's last $4.63 saves`, async () => {
      const t = mixedShop(server);
      assert.deepEqual(plain(t.state.tempMergeFunding), { enabled: true, allocations: [{ receiptId: 'rcpt_paid', amountUSD: '4.63' }] });
      assert.equal(t.el('ad-due-amount-to-use').value, '0.37');
      assert.equal(t.sandbox.getReceiptUsageStats(t.state.receipts[0]).remainingUSD, 0);
      assert.match(t.el('ad-merged-funding-list').innerHTML, /Available: <span[^>]*>\$4\.63</, 'the form offers the $4.63 back');
      t.links[0] = 'https://fb.example/changed';
      const { errors, sent } = await t.save();
      assert.deepEqual(errors, [], 'before: "Merged spend ($4.63) exceeds available balance ($0.00) for receipt 1001."');
      assert.equal(sent.length, 1);
      assert.deepEqual(sent[0].receiptAllocations, [{ receiptId: 'rcpt_paid', amountUSD: 4.63 }]);
      assert.deepEqual(sent[0].dueAllocations, [{ receiptId: 'U', amountUSD: 0.37 }]);
      assert.deepEqual(sent[0].mergedPaidAllocations, [], 'In Shop keeps no merged mirror');
      assert.deepEqual(Array.from(sent[0].editHistory.at(-1).changes, change => change.field), ['Ad Links']);
    });
  }
  await check('Mixed In Shop: drawing more than the receipt holds for this ad is still refused', async () => {
    const t = mixedShop(true);
    t.state.tempMergeFunding.allocations[0].amountUSD = '5.00';
    const { errors, sent } = await t.save();
    assert.equal(sent.length, 0);
    assert.deepEqual(errors.map(note => note.message), ['Merged spend ($5.00) exceeds available balance ($4.63) for receipt 1001.']);
  });

  // ---- src-main-70#3: a Paid ad funded only by the company ----
  const coveredReceipt = { id: 'r2001', recordType: 'receipt', customerId: 'c1', serialNumber: '2001', status: 'Not Paid', isPaid: false,
    deliveryStatus: 'Office', amountUSD: 50, amountLocal: 250, exchangeRate: 5, statusDetail: { notPaidCollection: 'office' },
    companyCoveredUSD: 50, customerOutstandingUSD: 0, payments: [], transfers: [], _lastModified: 2 };
  const paidFields = { 'ad-payment-status': 'paid', 'ad-collection-method': '', ...dates };
  for (const server of [true, false]) {
    await check(`Company-covered (${server ? 'server' : 'local'} mode): a fully covered debt settles to Paid with no receipt, and its next edit saves too`, async () => {
      const t = adForm({ server });
      t.state.receipts = [coveredReceipt];
      const debt = baseAd({ id: 'adC', paymentStatus: 'not_paid', isPaid: false, collectionMethod: 'in_shop', amountUSD: 50, amountLocal: 250,
        exchangeRate: 5, receiptId: 'r2001', receiptAllocations: [], mergedPaidAllocations: [], dueAllocations: [], dueAmountToUseUSD: 0,
        companyFundingAllocations: [{ receiptId: 'r2001', amountUSD: 50 }], companyFundedUSD: 50 });
      t.open(debt, paidFields);
      const settle = await t.save();
      assert.deepEqual(settle.errors, [], 'the settle itself was already allowed');
      assert.equal(settle.sent.length, 1);
      assert.equal(settle.sent[0].paymentStatus, 'paid');
      assert.deepEqual(settle.sent[0].receiptAllocations, []);
      // The record as the server stores it: Paid, no receipt row, the company rows kept.
      const settled = { ...debt, ...settle.sent[0], amountUSD: 50, amountLocal: 250, isPaid: true, companyFundingAllocations: debt.companyFundingAllocations,
        companyFundedUSD: 50, collectionDate: '2026-11-02T00:00:00.000Z', _lastModified: 8 };
      t.open(settled, paidFields);
      t.links[0] = 'https://fb.example/changed';
      const edit = await t.save();
      assert.deepEqual(edit.errors, [], 'before: "Please link at least one receipt to fund this ad."');
      assert.equal(edit.sent.length, 1);
      assert.equal(edit.sent[0].paymentStatus, 'paid');
      assert.deepEqual(edit.sent[0].receiptAllocations, []);
      assert.deepEqual(edit.sent[0].adLinks, ['https://fb.example/changed']);
      if (!server) assert.equal(edit.sent[0].amountUSD, 50, 'the budget keeps the company part');
    });
  }
  await check('Company-covered: a Paid ad that still holds a customer receipt row cannot be emptied to none', async () => {
    const t = adForm();
    t.state.receipts = [coveredReceipt, paidReceipt('P', '1002', 20)];
    const ad = baseAd({ id: 'adM', paymentStatus: 'paid', isPaid: true, collectionMethod: '', amountUSD: 50, amountLocal: 250, exchangeRate: 5,
      receiptId: 'P', receiptAllocations: [{ receiptId: 'P', amountUSD: 20 }], mergedPaidAllocations: [], dueAllocations: [],
      companyFundingAllocations: [{ receiptId: 'r2001', amountUSD: 30 }], companyFundedUSD: 30 });
    t.open(ad, paidFields);
    t.state.tempAdFunding = { allocations: [] };
    const { errors, sent } = await t.save();
    assert.equal(sent.length, 0);
    assert.deepEqual(errors.map(note => note.message), ['Please link at least one receipt to fund this ad.']);
  });
  await check('Company-covered: a partly covered debt still cannot settle with no receipt', async () => {
    const t = adForm();
    t.state.receipts = [coveredReceipt];
    const ad = baseAd({ id: 'adP', paymentStatus: 'not_paid', isPaid: false, collectionMethod: 'in_shop', amountUSD: 50, amountLocal: 250,
      exchangeRate: 5, receiptId: 'r2001', receiptAllocations: [], mergedPaidAllocations: [], dueAllocations: [{ receiptId: 'r2001', amountUSD: 20 }],
      companyFundingAllocations: [{ receiptId: 'r2001', amountUSD: 30 }], companyFundedUSD: 30 });
    t.open(ad, paidFields);
    t.state.tempAdFunding = { allocations: [] };
    const { errors, sent } = await t.save();
    assert.equal(sent.length, 0);
    assert.deepEqual(errors.map(note => note.message), ['Please link at least one receipt to fund this ad.']);
  });

  // ---- src-main-70#4: the edit history compares the rows the save stores ----
  // Not Paid + Driver: $20 merged from paid receipt 1001 (its whole balance) + $30 due on D1.
  const mergedDriver = () => {
    const t = adForm();
    t.state.receipts = [deliveryReceipt('D1', 100), paidReceipt('rcpt_paid', '1001', 20)];
    t.open(driverAd('adH', 50, 30, { receiptAllocations: [{ receiptId: 'rcpt_paid', amountUSD: 20 }],
      mergedPaidAllocations: [{ receiptId: 'rcpt_paid', amountUSD: 20 }], hasMergedPaidFunds: true, receiptIds: ['rcpt_paid'],
      fundingReceiptId: 'rcpt_paid' }), driverFields(50));
    t.sandbox.refreshAdTempReceiptOptions();
    return t;
  };
  await check('History: a link-only edit of a Not Paid ad with paid funds records no "Receipt Funding" change', async () => {
    const t = mergedDriver();
    assert.deepEqual(plain(t.state.tempMergeFunding), { enabled: true, allocations: [{ receiptId: 'rcpt_paid', amountUSD: '20' }] });
    t.links.push('https://fb.example/second');
    const { errors, sent } = await t.save();
    assert.deepEqual(errors, []);
    assert.equal(sent.length, 1);
    assert.deepEqual(sent[0].receiptAllocations, [{ receiptId: 'rcpt_paid', amountUSD: 20 }], 'the paid rows are saved unchanged');
    const changes = sent[0].editHistory.at(-1).changes;
    assert.deepEqual(Array.from(changes, change => change.field), ['Ad Links'],
      `before: also "Receipt Funding: 1 allocation(s) • $20.00 -> 0 allocation(s) • $0.00"; got ${JSON.stringify(changes)}`);
    assert.deepEqual(t.logs, ['Updated ad with 1 receipt link(s)']);
  });
  await check('History: a real change of the paid rows is recorded with the rows that are saved', async () => {
    const t = mergedDriver();
    t.state.tempMergeFunding.allocations[0].amountUSD = '15';
    const { errors, sent } = await t.save();
    assert.deepEqual(errors, []);
    assert.equal(sent.length, 1);
    assert.deepEqual(sent[0].receiptAllocations, [{ receiptId: 'rcpt_paid', amountUSD: 15 }]);
    assert.deepEqual(plain(sent[0].editHistory.at(-1).changes.filter(change => change.field === 'Receipt Funding')), [
      { field: 'Receipt Funding', from: '1 allocation(s) • $20.00', to: '1 allocation(s) • $15.00' }
    ]);
  });
  await check('History: the create log counts the paid rows a new Not Paid ad saves', async () => {
    const t = adForm();
    t.state.receipts = [deliveryReceipt('D1', 100), paidReceipt('rcpt_paid', '1001', 20)];
    t.open(driverAd('ignored', 50, 30), driverFields(50));
    t.state.ads = [];
    t.state.modalData = null;
    t.state.tempAdFunding = { allocations: [] };
    t.state.tempMergeFunding = { enabled: true, allocations: [{ receiptId: 'rcpt_paid', amountUSD: '20' }] };
    t.el('ad-linked-receipt-id').value = 'D1';
    t.el('ad-due-amount-to-use').value = '30';
    const { errors, sent } = await t.save();
    assert.deepEqual(errors, []);
    assert.equal(sent.length, 1);
    assert.deepEqual(sent[0].receiptAllocations, [{ receiptId: 'rcpt_paid', amountUSD: 20 }]);
    assert.deepEqual(t.logs, ['Created ad with 1 receipt link(s)'], 'before: "Created ad with 0 receipt link(s)"');
  });

  console.log(failed ? `${failed} check(s) failed.` : 'All ad save checks passed.');
  process.exit(failed ? 1 : 0);
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
