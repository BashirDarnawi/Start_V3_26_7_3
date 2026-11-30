#!/usr/bin/env node
// Bug hunt group f20-receipt-edit-floor, run against the authoritative src/ fragments.
//
// src-main-66#1: the receipt form (and the Manage Split Payments editor, the same
// floor) refused any total below what ads and transfers already use. That usage
// counts the company-covered rows on the receipt, but a settled covered receipt
// stores only the CUSTOMER's cash in amountUSD, so the floor compared customer
// cash against gross usage: every edit of such a receipt was refused, even one
// that changed no money. getReceiptUsageStats and the server's capacity reader
// (_financial_due_total) both count the covered share in a paid receipt's pot.
//
// src-main-66#4: a NEW "Existing Balance" receipt saved as Not Paid + Delivery
// in server mode was sent as CARRIED_BALANCE, because the build looked at the
// D-number the server had not issued yet. The server only fills an EMPTY type,
// so the tag was stored for good and the cash the driver collects later was
// left out of sales and "Collected this month".
//
// Exits 1 when any check fails.
'use strict';

const assert = require('node:assert/strict');
const nodeCrypto = require('node:crypto');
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

function fakeClassList() {
  const set = new Set();
  return { add: (...names) => names.forEach(n => set.add(n)), remove: (...names) => names.forEach(n => set.delete(n)),
    contains: n => set.has(n), toggle(name, force) { if (force === undefined ? !set.has(name) : force) set.add(name); else set.delete(name); } };
}

function el(id, value = '') {
  return { id, value: String(value), dataset: {}, style: {}, disabled: false, readOnly: false, checked: false, placeholder: '',
    title: '', textContent: '', innerHTML: '', isConnected: true, classList: fakeClassList(), closest: () => null,
    querySelector: () => null, querySelectorAll: () => [], setAttribute() {}, getAttribute: () => null,
    addEventListener() {}, focus() {}, remove() { this.isConnected = false; } };
}

// The receipt form, driven through its real status and save code. `fields` are the
// rendered form's values by id; `rows` its payment rows. Saves are captured.
function receiptForm({ serverMode = false, carried = false, receipts = [], ads = [], editing = null, fields = {}, rows = [] } = {}) {
  const fixture = loadBrowserSource();
  const { sandbox, state, run } = fixture;
  sandbox.crypto.getRandomValues = v => nodeCrypto.webcrypto.getRandomValues(v);
  state.serverMode = serverMode;
  state.users = [state.currentUser, { id: 'drv1', role: 'Delivery', name: 'Driver', permissions: {} }];
  state.customers = [{ id: 'c1', name: 'Customer One', phones: ['0912345678'] }];
  state.receipts = receipts;
  state.ads = ads;
  state.activeModal = 'receipt';
  state.modalData = editing;
  run(`_newReceiptCarried = ${carried ? 'true' : 'false'}`);
  const els = new Map(Object.entries({
    'receipt-editing-id': editing ? editing.id : '', 'receipt-customer-id': 'c1', 'receipt-phone-search': '',
    'receipt-status': 'Paid', 'paid-collection-value': 'office', 'notpaid-collection-value': 'office',
    'receipt-serial': '', 'receipt-delivery-place': '', 'receipt-quoted-delivery-fee': '0', ...fields
  }).map(([id, value]) => [id, el(id, value)]));
  sandbox.document.getElementById = id => els.get(id) || els.set(id, el(id)).get(id);
  const rowEls = rows.map(r => {
    const row = el('');
    const cells = { '.payment-method': r.method, '.payment-amount': r.amount, '.payment-rate1': r.rate1, '.payment-rate2': r.rate2,
      '.collection-type': r.collectionType || 'office', '.delivery-person': r.deliveryPersonId || '' };
    for (const sel of Object.keys(cells)) cells[sel] = Object.assign(el(''), { value: String(cells[sel]), closest: () => row });
    row.querySelector = sel => cells[sel] || null;
    return row;
  });
  sandbox.document.querySelectorAll = sel => (sel === '.payment-split-item' ? rowEls : []);
  sandbox.document.querySelector = () => null;
  const notes = [];
  sandbox.showNotification = (title, message, type) => notes.push({ title, message, type });
  const saved = [];
  sandbox.updateRecord = async (array, id, record) => { saved.push(record); return true; };
  const added = [];
  sandbox.addRecord = async (array, record) => { added.push(record); array.unshift(record); return true; };
  // POST /api/collections/receipts as main.py stores it: a temp delivery receipt sent without a
  // D-number gets the next one, and ONLY an empty type becomes DELIVERY_TEMP.
  const posted = [];
  sandbox.apiCreateEntity = async (collection, record) => {
    posted.push(JSON.parse(JSON.stringify(record)));
    const row = JSON.parse(JSON.stringify(record));
    const isTemp = row.status === 'Not Paid' && (row.statusDetail?.notPaidCollection === 'delivery' || row.deliveryStatus === 'Needs Delivery');
    if (isTemp && !row.tempReceiptNo) {
      row.tempReceiptNo = 'D41';
      row.receiptType = row.receiptType || 'DELIVERY_TEMP';
    }
    return { id: row.id, data: { ...row, _lastModified: 2 } };
  };
  sandbox.requireReceiptCustomerRiskAcknowledgement = () => false;
  sandbox.addLog = () => {};
  sandbox.clearUrlParams = () => {};
  sandbox.showDeliveryWhatsAppPrompt = () => {};
  return { ...fixture, notes, saved, added, posted, field: id => sandbox.document.getElementById(id) };
}

// The Manage Split Payments editor opened on stored receipt r1.
function splitEditor({ stored, ads = [], rows = [] }) {
  const fixture = loadBrowserSource();
  const { sandbox, state } = fixture;
  state.receipts = [stored];
  state.ads = ads;
  state.modalData = stored;
  const rowEls = rows.map(r => {
    const cells = { '.split-method': r.method, '.split-amount': r.amount, '.split-rate': r.rate1, '.split-rate2': r.rate2,
      '.split-collection': r.collectionType || 'office', '.split-delivery-person': r.deliveryPersonId || '' };
    return { querySelector: sel => (sel in cells ? { value: String(cells[sel]) } : null) };
  });
  sandbox.document.getElementById = id => (id === 'split-payments-receipt-id' ? { value: stored.id } : null);
  sandbox.document.querySelectorAll = sel => (sel === '.split-payment-item' ? rowEls : []);
  const notes = [];
  sandbox.showNotification = (title, message, type) => notes.push({ title, message, type });
  sandbox.closeModal = () => {};
  const saved = [];
  sandbox.updateRecord = async (array, id, record) => { saved.push(record); return true; };
  return { ...fixture, notes, saved };
}

const notPossible = notes => notes.filter(n => n.title === 'Not possible');
const describeNotes = notes => JSON.stringify(notes.map(n => `${n.type}: ${n.title} - ${n.message}`));

// A D# delivery receipt for a $100 debt (rate 5) funds a $100 driver ad; an admin covered $40 from
// company funds and the driver then collected the customer's 300 LYD. This is what the server stores
// (test_rowless_driver_ad_coverage_lands_as_company_funding has the same shape).
const coveredDelivered = () => ({
  id: 'r1', recordType: 'receipt', customerId: 'c1', createdBy: 'admin', _lastModified: 1,
  status: 'Paid', isPaid: true, deliveryStatus: 'Delivered', deliveryPersonId: 'drv1', isReceivedInOffice: false,
  tempReceiptNo: 'D5', serialNumber: '777', finalReceiptNo: '777', receiptType: 'DELIVERY_TEMP',
  statusDetail: { paidCollection: 'delivery', paidDeliveryPersonId: 'drv1', notPaidCollection: 'delivery' },
  amountUSD: 60, amountLocal: 300, exchangeRate: 5, debtAmountUSD: 100, debtAmountLocal: 500,
  companyCoveredUSD: 40, companyCoverageCount: 1, customerOutstandingUSD: 0, deliveryPlaceName: 'Hay Andalus',
  payments: [{ method: 'Cash (LYD)', amount: 300, rate: 1, rate2: 5, collectionType: 'delivery', deliveryPersonId: 'drv1' }]
});
const coveredDriverAd = () => ({
  id: 'a1', recordType: 'ad', customerId: 'c1', status: 'Active', amountUSD: 100, spentUSD: 100, exchangeRate: 5,
  paymentStatus: 'paid', isPaid: true, collectionMethod: 'driver', linkedDeliveryReceiptId: 'r1',
  receiptAllocations: [{ receiptId: 'r1', amountUSD: 60 }], dueAllocations: [],
  companyFundingAllocations: [{ receiptId: 'r1', amountUSD: 40 }]
});
const deliveredFields = { 'receipt-status': 'Paid', 'paid-collection-value': 'delivery', 'paid-delivery-person': 'drv1', 'receipt-serial': '777' };
const deliveredRow = { method: 'Cash (LYD)', amount: 300, rate1: 1, rate2: 5, collectionType: 'delivery', deliveryPersonId: 'drv1' };

// An office receipt for a $100 debt (500 LYD at 5) behind a $100 unpaid in-shop ad; the company
// covered $40 of it, so the customer still owes $60 (300 LYD). Not Paid: amountUSD is the gross.
const coveredOffice = () => ({
  id: 'r1', recordType: 'receipt', customerId: 'c1', createdBy: 'admin', _lastModified: 1,
  status: 'Not Paid', isPaid: false, deliveryStatus: 'Office', isReceivedInOffice: false,
  statusDetail: { notPaidCollection: 'office', paidCollection: 'office' }, serialNumber: '', finalReceiptNo: '', tempReceiptNo: '',
  amountUSD: 100, amountLocal: 500, exchangeRate: 5, companyCoveredUSD: 40, companyCoverageCount: 1, customerOutstandingUSD: 60,
  payments: [], plannedPayments: [{ method: 'Cash (LYD)', amount: 500, rate: 1, rate2: 5, collectionType: 'office' }]
});
const coveredInShopAd = () => ({
  id: 'a1', recordType: 'ad', customerId: 'c1', status: 'Active', amountUSD: 100, spentUSD: 100, exchangeRate: 5,
  paymentStatus: 'not_paid', isPaid: false, collectionMethod: 'in_shop', receiptId: 'r1',
  receiptAllocations: [], dueAllocations: [{ receiptId: 'r1', amountUSD: 60 }],
  companyFundingAllocations: [{ receiptId: 'r1', amountUSD: 40 }]
});
const officeRow = amount => ({ method: 'Cash (LYD)', amount, rate1: 1, rate2: 5, collectionType: 'office' });

(async () => {
  console.log('src-main-66#1: the receipt edit floor counts the company-covered share of a paid receipt');

  await check('the usage reader the floor uses sees the covered receipt as fully used, with a $100 pot (precondition)', async () => {
    const { sandbox, state } = receiptForm({ receipts: [coveredDelivered()], ads: [coveredDriverAd()] });
    const usage = sandbox.getReceiptUsageStats(state.receipts[0]);
    assert.equal(usage.usedUSD, 100);
    assert.equal(usage.totalUSD, 100, 'amountUSD 60 + companyCoveredUSD 40');
    assert.equal(usage.remainingUSD, 0);
  });

  await check('a settled covered delivery receipt saves an edit that changes no money (a new phone number)', async () => {
    const stored = coveredDelivered();
    const form = receiptForm({ receipts: [stored], ads: [coveredDriverAd()], editing: stored,
      fields: { ...deliveredFields, 'receipt-phone-search': '0923456789' }, rows: [deliveredRow] });
    await form.run('_saveReceiptFromModalInner()');
    assert.deepEqual(notPossible(form.notes), [], `before: refused - ${describeNotes(form.notes)}`);
    assert.equal(form.saved.length, 1, describeNotes(form.notes));
    assert.equal(form.saved[0].amountUSD, 60, 'the stored customer cash is kept');
    assert.equal(form.saved[0].phoneNumber, '0923456789');
  });

  await check('settling a covered office receipt with the customer\'s net cash (300 LYD) saves', async () => {
    const stored = coveredOffice();
    const form = receiptForm({ receipts: [stored], ads: [coveredInShopAd()], editing: stored,
      fields: { 'receipt-status': 'Paid', 'paid-collection-value': 'office', 'receipt-serial': '555' }, rows: [officeRow(300)] });
    await form.run('_saveReceiptFromModalInner()');
    assert.deepEqual(notPossible(form.notes), [], `before: refused - ${describeNotes(form.notes)}`);
    assert.equal(form.saved.length, 1, describeNotes(form.notes));
    assert.equal(form.saved[0].status, 'Paid');
    assert.equal(form.saved[0].amountUSD, 60);
  });

  await check('a real cut below the committed money is still refused; the message shows the whole pot and the company share', async () => {
    const stored = coveredDelivered();
    const form = receiptForm({ receipts: [stored], ads: [coveredDriverAd()], editing: stored,
      fields: deliveredFields, rows: [{ ...deliveredRow, amount: 250 }] });
    await form.run('_saveReceiptFromModalInner()');
    assert.equal(form.saved.length, 0, 'customer cash $50 + company $40 = $90 is below the $100 the ad uses');
    const [note] = notPossible(form.notes);
    assert.ok(note, describeNotes(form.notes));
    assert.ok(note.message.includes('$100.00') && note.message.includes('$90.00') && note.message.includes('$40.00'), note.message);
  });

  await check('the same refusal reads in Arabic with the pot and the company share', async () => {
    const stored = coveredDelivered();
    const form = receiptForm({ receipts: [stored], ads: [coveredDriverAd()], editing: stored,
      fields: deliveredFields, rows: [{ ...deliveredRow, amount: 250 }] });
    form.state.language = 'ar';
    await form.run('_saveReceiptFromModalInner()');
    assert.equal(form.saved.length, 0);
    const note = form.notes.find(n => n.title === 'غير ممكن');
    assert.ok(note, describeNotes(form.notes));
    const text = note.message.replace(/[⁦-⁩]/g, '');  // amounts carry direction marks in Arabic
    assert.ok(text.includes('لا يمكن خفض الإجمالي إلى $90.00 (منها $40.00 غطّتها الشركة)'), text);
  });

  await check('an uncovered paid receipt keeps the exact floor and message; a no-op edit still saves', async () => {
    const stored = { id: 'r1', recordType: 'receipt', customerId: 'c1', createdBy: 'admin', _lastModified: 1, status: 'Paid', isPaid: true,
      deliveryStatus: 'Office', serialNumber: '123', finalReceiptNo: '123', amountUSD: 100, amountLocal: 500, exchangeRate: 5,
      statusDetail: { paidCollection: 'office' }, payments: [{ method: 'Cash (LYD)', amount: 500, rate: 1, rate2: 5, collectionType: 'office' }] };
    const ad = { id: 'a1', recordType: 'ad', customerId: 'c1', status: 'Active', amountUSD: 100, spentUSD: 100, paymentStatus: 'paid', isPaid: true,
      receiptAllocations: [{ receiptId: 'r1', amountUSD: 100 }], dueAllocations: [] };
    const cut = receiptForm({ receipts: [stored], ads: [ad], editing: stored, fields: { 'receipt-serial': '123' }, rows: [officeRow(400)] });
    await cut.run('_saveReceiptFromModalInner()');
    assert.equal(cut.saved.length, 0);
    const [note] = notPossible(cut.notes);
    assert.ok(note, describeNotes(cut.notes));
    assert.ok(note.message.includes('the total cannot go down to $80.00. Free the money first'), note.message);
    assert.ok(!/compan/i.test(note.message), note.message);
    const same = receiptForm({ receipts: [{ ...stored }], ads: [ad], editing: stored, fields: { 'receipt-serial': '123' }, rows: [officeRow(500)] });
    await same.run('_saveReceiptFromModalInner()');
    assert.equal(same.saved.length, 1, describeNotes(same.notes));
  });

  await check('a covered receipt that stays Not Paid keeps the gross floor (its amountUSD already holds the company share)', async () => {
    const stored = coveredOffice();
    const form = receiptForm({ receipts: [stored], ads: [coveredInShopAd()], editing: stored,
      fields: { 'receipt-status': 'Not Paid', 'notpaid-collection-value': 'office' }, rows: [officeRow(300)] });
    await form.run('_saveReceiptFromModalInner()');
    assert.equal(form.saved.length, 0, 'a $60 plan for a debt whose ad uses $100 must stay refused');
    assert.equal(notPossible(form.notes).length, 1, describeNotes(form.notes));
  });

  await check('Manage Split Payments: a no-op save on a settled covered receipt goes through', async () => {
    const editor = splitEditor({ stored: coveredDelivered(), ads: [coveredDriverAd()], rows: [deliveredRow] });
    await editor.run('saveSplitPayments()');
    assert.deepEqual(notPossible(editor.notes), [], `before: refused - ${describeNotes(editor.notes)}`);
    assert.equal(editor.saved.length, 1, describeNotes(editor.notes));
    assert.equal(editor.saved[0].amountUSD, 60);
  });

  await check('Manage Split Payments: rows cut below the committed money are still refused, with the pot in the message', async () => {
    const editor = splitEditor({ stored: coveredDelivered(), ads: [coveredDriverAd()], rows: [{ ...deliveredRow, amount: 250 }] });
    await editor.run('saveSplitPayments()');
    assert.equal(editor.saved.length, 0);
    const [note] = notPossible(editor.notes);
    assert.ok(note, describeNotes(editor.notes));
    assert.ok(note.message.includes('$100.00') && note.message.includes('$90.00') && note.message.includes('$40.00'), note.message);
  });

  console.log('src-main-66#4: a new Existing Balance delivery receipt is never tagged CARRIED_BALANCE');

  const deliveryFields = { 'receipt-status': 'Not Paid', 'notpaid-collection-value': 'delivery', 'notpaid-delivery-person': 'drv1',
    'receipt-delivery-place': 'Hay Andalus', 'receipt-quoted-delivery-fee': '10' };
  const deliveryRow = { method: 'Cash (LYD)', amount: 500, rate1: 1, rate2: 5, collectionType: 'delivery', deliveryPersonId: 'drv1' };

  await check('server mode: an Existing Balance Not Paid + Delivery receipt is sent untagged and stored as DELIVERY_TEMP', async () => {
    const form = receiptForm({ serverMode: true, carried: true, fields: deliveryFields, rows: [deliveryRow] });
    form.run("updateReceiptStatusUI('Not Paid')");
    assert.equal(form.field('receipt-serial').value, '', 'server mode: the D-number is issued by the server');
    await form.run('_saveReceiptFromModalInner()');
    assert.equal(form.posted.length, 1, describeNotes(form.notes));
    assert.equal(form.posted[0].tempReceiptNo, '');
    assert.equal(form.posted[0].receiptType, '', 'before: CARRIED_BALANCE, which the server keeps for good');
    const row = form.state.receipts.find(r => r.id === form.posted[0].id);
    assert.ok(row, 'the server row is listed');
    assert.equal(row.tempReceiptNo, 'D41');
    assert.equal(row.receiptType, 'DELIVERY_TEMP');
    // A retry after a lost reply still recognises that row as its own.
    assert.equal(form.run('receiptCreateRetryMatches')(row, form.posted[0]), true);
  });

  await check('local mode: the same receipt takes its device D-number and DELIVERY_TEMP (unchanged)', async () => {
    const form = receiptForm({ carried: true, fields: deliveryFields, rows: [deliveryRow] });
    form.run("updateReceiptStatusUI('Not Paid')");
    await form.run('_saveReceiptFromModalInner()');
    assert.equal(form.added.length, 1, describeNotes(form.notes));
    assert.match(form.added[0].tempReceiptNo, /^D\d+$/);
    assert.equal(form.added[0].receiptType, 'DELIVERY_TEMP');
  });

  await check('server mode: an Existing Balance Paid office receipt is still tagged CARRIED_BALANCE', async () => {
    const form = receiptForm({ serverMode: true, carried: true, fields: { 'receipt-serial': '4521' }, rows: [officeRow(500)] });
    await form.run('_saveReceiptFromModalInner()');
    assert.equal(form.posted.length, 1, describeNotes(form.notes));
    assert.equal(form.posted[0].receiptType, 'CARRIED_BALANCE');
  });

  await check('server mode: an Existing Balance Not Paid office receipt is still tagged CARRIED_BALANCE', async () => {
    const form = receiptForm({ serverMode: true, carried: true,
      fields: { 'receipt-status': 'Not Paid', 'notpaid-collection-value': 'office' }, rows: [officeRow(500)] });
    form.run("updateReceiptStatusUI('Not Paid')");
    await form.run('_saveReceiptFromModalInner()');
    assert.equal(form.posted.length, 1, describeNotes(form.notes));
    assert.equal(form.posted[0].receiptType, 'CARRIED_BALANCE');
  });

  await check('server mode: a normal new delivery receipt is sent untagged (unchanged)', async () => {
    const form = receiptForm({ serverMode: true, fields: deliveryFields, rows: [deliveryRow] });
    form.run("updateReceiptStatusUI('Not Paid')");
    await form.run('_saveReceiptFromModalInner()');
    assert.equal(form.posted.length, 1, describeNotes(form.notes));
    assert.equal(form.posted[0].receiptType, '');
  });

  if (failures) {
    console.log(`\n${failures} check(s) failed`);
    process.exit(1);
  }
  console.log('\nAll receipt edit floor checks passed');
})().catch(error => {
  console.error(error);
  process.exit(1);
});
