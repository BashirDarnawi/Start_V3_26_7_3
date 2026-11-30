#!/usr/bin/env node
/**
 * Bug hunt f03 (src-main-65#2, src-main-68#5, src-main-68#3, src-main-69#3, src-main-68#6,
 * src-main-60#3): the customer pickers read customer.phones raw.
 *
 *  - getReceiptPhoneRows gave its name-only row only when phones was MISSING. Every load path
 *    (migrateOldDataFormats after a full load, normalizeLegacyCollectionRecords on a live-sync
 *    delta) turns a missing phones into [], so customers whose contacts the server strips (staff
 *    without View contacts, e.g. the stock Accountant) and legacy phoneNumber-only customers got
 *    no row at all: the Accountant could not create a receipt ("Please select a customer by
 *    phone"), and Edit Receipt opened with a blank customer name.
 *  - Object entries ({number, label} / {value}) went into the receipt picker, the Edit Receipt
 *    pre-fill, the ad form's "Create delivery receipt" shortcut and the page form's customer
 *    picker as objects: shown, and saved as the receipt's phone, as "[object Object]" (live sync
 *    keeps null-prototype copies, for which the same code throws a TypeError instead).
 *  - The duplicate logic took any digit string as a phone identity; the server's
 *    _canonical_customer_phone only counts keys of 7 to 15 digits, so "0" and "000" made false
 *    duplicate groups, blocked saves and offered merges the server refuses with 409.
 *
 * Loads the authoritative src/ files (the main manifest), never the generated bundles. Prints
 * each check; exits 1 when one fails.
 *
 * Run: node scripts/bughunt/receipt-customer-phones.test.js
 */
'use strict';
const assert = require('node:assert/strict');
const nodeCrypto = require('node:crypto');
const loadBrowserSource = require('../helpers/load-browser-source.js');

// The fake document has no innerHTML: plain escaping, with the same String() coercion as the real
// Security.escapeHtml (a plain object becomes "[object Object]", a null-prototype one throws).
const plainEscape = value => (value === null || value === undefined ? '' : String(value)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;'));

function fakeClassList() {
  const set = new Set();
  return { add: (...names) => names.forEach(n => set.add(n)), remove: (...names) => names.forEach(n => set.delete(n)), contains: n => set.has(n), toggle() {} };
}

// A form field. Like a browser <input>, whatever is assigned to .value is kept as String(value).
function fakeInput(id, initial = '') {
  let text = String(initial);
  return {
    id, dataset: {}, style: {}, disabled: false, readOnly: false, checked: false, placeholder: '', title: '', textContent: '',
    innerHTML: '', isConnected: true, classList: fakeClassList(),
    get value() { return text; },
    set value(next) { text = next === null ? '' : String(next); },
    closest: () => null, querySelector: () => null, querySelectorAll: () => [], setAttribute() {}, getAttribute: () => null,
    addEventListener() {}, removeEventListener() {}, focus() {}, contains: () => false, appendChild() {},
    remove() { this.isConnected = false; }
  };
}

const PAYMENT = { method: 'Cash (LYD)', amount: 700, rate1: 1, rate2: 7 };

// The app with the forms' fields as fake inputs (made on first use), timers held until flush(),
// and saves captured. `user` receives `run` so a stock template can be read from the app itself.
function openApp({ user = null, customers = [], receipts = [], modalData = null, activeModal = 'receipt', fields = {}, payment = null } = {}) {
  const fixture = loadBrowserSource();
  const { sandbox, state, run } = fixture;
  sandbox.crypto.getRandomValues = value => nodeCrypto.webcrypto.getRandomValues(value);
  run('Security').escapeHtml = plainEscape;
  state.serverMode = true;
  state.currentUser = user ? user(run) : { id: 'admin', role: 'Admin', name: 'Office Admin', permissions: {} };
  state.users = [state.currentUser, { id: 'drv1', role: 'Delivery', name: 'Driver', permissions: {} }];
  state.customers = customers;
  state.receipts = receipts;
  state.activeModal = activeModal;
  state.modalData = modalData;
  const els = new Map(Object.entries({
    'receipt-editing-id': modalData?.id || '', 'receipt-customer-id': modalData?.customerId || '', 'receipt-status': 'Paid',
    'paid-collection-value': 'office', 'notpaid-collection-value': 'office', 'receipt-quoted-delivery-fee': '0', ...fields
  }).map(([id, value]) => [id, fakeInput(id, value)]));
  const field = id => els.get(id) || els.set(id, fakeInput(id)).get(id);
  sandbox.document.getElementById = field;
  const rows = [];
  if (payment) {
    const row = fakeInput('');
    const cells = { '.payment-method': payment.method, '.payment-amount': payment.amount, '.payment-rate1': payment.rate1,
      '.payment-rate2': payment.rate2, '.collection-type': 'office', '.delivery-person': '', '.payment-r1-display': '', '.payment-r2-display': '' };
    for (const sel of Object.keys(cells)) cells[sel] = Object.assign(fakeInput(''), { value: String(cells[sel]), closest: () => row });
    row.querySelector = sel => cells[sel] || null;
    rows.push(row);
  }
  sandbox.document.querySelectorAll = sel => (sel === '.payment-split-item' ? rows : []);
  sandbox.document.querySelector = () => null;
  // Every element the app creates, so the dialog renderModal drew can be read back.
  const made = [];
  const createElement = sandbox.document.createElement;
  sandbox.document.createElement = tag => { const el = createElement(tag); made.push(el); return el; };
  const timers = [];
  sandbox.setTimeout = fn => { timers.push(fn); return timers.length; };
  const notes = [];
  const saved = [];
  const posted = [];
  sandbox.showNotification = (title, message, type) => notes.push({ title, message, type });
  sandbox.updateRecord = async (array, id, record) => { saved.push(record); return true; };
  sandbox.apiCreateEntity = async (collection, record) => { posted.push(record); return { id: record.id, data: { ...record } }; };
  sandbox.requireReceiptCustomerRiskAcknowledgement = () => false;
  sandbox.addLog = () => {};
  sandbox.clearUrlParams = () => {};
  const flush = () => { while (timers.length) timers.shift()(); };
  const dialogHtml = () => made.map(el => String(el.innerHTML || '')).join('\n');
  return { ...fixture, field, notes, saved, posted, flush, dialogHtml };
}

const accountant = run => ({ id: 'acct', role: 'Employee', name: 'Accountant', permissions: run('PERMISSION_TEMPLATES').accountant.permissions });

// The customer rows GET /api/collections/customers returns to a role without customers.viewContacts:
// server/entity_projection.py removes every contact field (phones, phone, phoneNumber).
const redactedCustomers = () => [
  { id: 'customers_916bccf7', name: 'Picker Cust 5e521363', platform: 'Facebook', _lastModified: 1790910631467, _created: 1790910631467,
    createdBy: 'user_9394', createdByName: 'admin', _deleted: false },
  { id: 'customers_other', name: 'Other Cust', platform: 'Instagram', _deleted: false }
];

// Object-shaped entries: the merged shape server/test_customer_duplicates.py keeps.
const objectPhoneCustomers = () => [
  { id: 'c-obj', name: 'Metadata Keeper', platform: 'Facebook', phones: [{ number: '0943217654', label: 'Main', verified: true }, { value: '0923334455', label: 'Shop' }] }
];

const storedReceipt = (customerId, phoneNumber, extra = {}) => ({ id: 'r9', recordType: 'receipt', customerId, status: 'Paid', isPaid: true,
  serialNumber: '4521', finalReceiptNo: '4521', amountUSD: 100, amountLocal: 700, exchangeRate: 7,
  payments: [{ method: 'Cash (LYD)', amount: 700, rate: 1, rate2: 7, collectionType: 'office' }],
  ...(phoneNumber === undefined ? {} : { phoneNumber }), createdBy: 'admin', createdAt: '2026-09-01T10:00:00.000Z', _lastModified: 5, ...extra });

const rowsOf = f => Array.from(f.run('invalidateReceiptPhoneRows(); getReceiptPhoneRows()'), row => [String(row.customer.id), row.phone]);

const checks = [];
function check(name, fn) { checks.push([name, fn]); }

// ---------------------------------------------------------------------------------------------
// src-main-65#2: the receipt picker after the real load path, for staff without View contacts
// ---------------------------------------------------------------------------------------------

check('src-main-65#2: after the full-load migration the stock Accountant gets one name-only row per customer', () => {
  const f = openApp({ user: accountant, customers: redactedCustomers() });
  assert.equal(f.run('can')('customers', 'viewContacts'), false, 'the stock Accountant has no View contacts');
  assert.equal(f.run('can')('receipts', 'add'), true, 'and may create receipts');
  f.run('migrateOldDataFormats()');  // serverLoadAllData runs this after every full load (09-api-auth.js)
  assert.equal(f.run('JSON.stringify(state.customers.map(c => c.phones))'), '[[],[]]', 'the load path makes the missing phones []');
  assert.deepEqual(rowsOf(f), [['customers_916bccf7', ''], ['customers_other', '']], 'before: no row at all, so no customer could be picked');
});

check('src-main-65#2: a customer arriving by live sync (applyServerDelta) is pickable by name too', () => {
  const f = openApp({ user: accountant, customers: [] });
  f.run('applyServerDelta')('customers', redactedCustomers());
  assert.equal(f.run('JSON.stringify(state.customers.map(c => c.phones))'), '[[],[]]', 'the delta path makes the missing phones []');
  // New records join the collection in the delta's own order (newest first): compare as a set.
  assert.deepEqual(rowsOf(f).sort(), [['customers_916bccf7', ''], ['customers_other', '']], 'before: no row at all');
});

check('src-main-65#2: the Accountant types a name, picks the customer and saves a new receipt', async () => {
  const f = openApp({ user: accountant, customers: redactedCustomers(), fields: { 'receipt-serial': '12345' }, payment: PAYMENT });
  f.run('migrateOldDataFormats()');
  f.field('receipt-phone-search').value = 'Picker';
  f.run('showReceiptPhoneDropdown()');
  const dropdown = f.field('receipt-phone-dropdown');
  assert.ok(!dropdown.classList.contains('hidden') && dropdown.innerHTML.includes('Picker Cust 5e521363'), 'before: the dropdown stayed hidden');
  assert.ok(dropdown.innerHTML.includes('data-phone="" data-customer-id="customers_916bccf7"') && !dropdown.innerHTML.includes('Other Cust'), dropdown.innerHTML);
  assert.equal(f.run("selectReceiptPhone('', 'customers_916bccf7')"), true);  // the row's onclick
  assert.equal(f.field('receipt-customer-name').value, 'Picker Cust 5e521363');
  await f.run('_saveReceiptFromModalInner()');
  assert.equal(f.posted.length, 1, `before: "Please select a customer by phone" — ${JSON.stringify(f.notes)}`);
  assert.equal(f.posted[0].customerId, 'customers_916bccf7');
  assert.equal(f.posted[0].phoneNumber, '');
});

check('src-main-65#2: the name-only rows keep the typed-customer guard: picked A, then typed B\'s name without tapping B, is refused', async () => {
  const f = openApp({ user: accountant, customers: redactedCustomers(), fields: { 'receipt-serial': '12345' }, payment: PAYMENT });
  f.run('migrateOldDataFormats()');
  assert.equal(f.run("selectReceiptPhone('', 'customers_916bccf7')"), true);
  f.field('receipt-phone-search').value = 'Other Cust';
  await f.run('_saveReceiptFromModalInner()');
  assert.equal(f.posted.length, 0, 'saved under the customer picked first');
  assert.deepEqual(f.notes.map(note => [note.title, note.message]), [['Different customer', 'This belongs to "Other Cust". Pick them from the list.']]);
});

check('src-main-65#2: Edit Receipt shows the customer\'s name for the Accountant, and Save leaves the hidden phone stored', async () => {
  // The receipt comes without its phone too: receipts are contact-redacted for this role.
  const receipt = storedReceipt('customers_916bccf7', undefined, { createdBy: 'acct' });
  const f = openApp({ user: accountant, customers: redactedCustomers(), receipts: [receipt], modalData: receipt,
    fields: { 'receipt-serial': '4521' }, payment: PAYMENT });
  f.run('migrateOldDataFormats()');
  f.sandbox.renderModal();
  f.flush();
  assert.equal(f.field('receipt-customer-name').value, 'Picker Cust 5e521363', 'before: blank');
  assert.equal(f.field('receipt-customer-id').value, 'customers_916bccf7');
  assert.equal(f.field('receipt-phone-search').value, '');
  await f.run('_saveReceiptFromModalInner()');
  assert.equal(f.saved.length, 1, JSON.stringify(f.notes));
  assert.ok(!('phoneNumber' in f.saved[0]), 'the stored phone is left alone');
});

check('unchanged: staff who see contacts still get one row per stored phone, in stored order', () => {
  const f = openApp({ customers: [{ id: 'c1', name: 'Customer One', platform: 'Facebook', phones: ['0912345678', '0923456789'] }] });
  f.run('migrateOldDataFormats()');
  assert.deepEqual(rowsOf(f), [['c1', '0912345678'], ['c1', '0923456789']]);
});

// ---------------------------------------------------------------------------------------------
// src-main-68#5: a legacy customer stored with only phoneNumber
// ---------------------------------------------------------------------------------------------

check('src-main-68#5: a customer stored with only phoneNumber is listed under that number after the load path', () => {
  const f = openApp({ customers: [
    { id: 'c-legacy', name: 'Legacy Number', platform: 'Facebook', phoneNumber: '0912345678' },
    { id: 'c-ok', name: 'Modern', platform: 'Instagram', phones: ['0923456789'] }
  ] });
  f.run('migrateOldDataFormats()');
  assert.equal(f.run('JSON.stringify(state.customers[0].phones)'), '[]', 'the migration ignores phoneNumber');
  assert.deepEqual(rowsOf(f), [['c-legacy', '0912345678'], ['c-ok', '0923456789']], 'before: [["c-ok","0923456789"]] only');
  for (const typed of ['0912345678', 'Legacy']) {
    f.field('receipt-phone-search').value = typed;
    f.run('showReceiptPhoneDropdown()');
    const dropdown = f.field('receipt-phone-dropdown');
    assert.ok(!dropdown.classList.contains('hidden') && dropdown.innerHTML.includes('data-phone="0912345678" data-customer-id="c-legacy"'),
      `typing ${typed}: before, nothing was listed`);
  }
  assert.equal(f.run("selectReceiptPhone('0912345678', 'c-legacy')"), true);
  assert.equal(f.field('receipt-customer-name').value, 'Legacy Number');
});

// ---------------------------------------------------------------------------------------------
// src-main-68#3 / src-main-69#3: object phone entries in the receipt picker and Edit Receipt
// ---------------------------------------------------------------------------------------------

check('src-main-68#3: object phone entries are picker rows of text in the New Receipt dialog', () => {
  const f = openApp({ customers: objectPhoneCustomers() });
  f.run('migrateOldDataFormats()');
  assert.deepEqual(rowsOf(f), [['c-obj', '0943217654'], ['c-obj', '0923334455']], 'before: the rows held the objects');
  f.sandbox.renderModal();  // New Receipt: its first list comes from the same rows
  f.flush();
  const dialog = f.dialogHtml();
  assert.ok(dialog.includes('data-phone="0943217654" data-customer-id="c-obj"'), 'the number is in the dialog\'s list');
  assert.ok(!dialog.includes('[object Object]'), 'before: data-phone="[object Object]" and a row reading [object Object]');
});

check('src-main-68#3: picking an object-shaped phone fills the number, and the new receipt saves it, never "[object Object]"', async () => {
  const f = openApp({ customers: objectPhoneCustomers(), fields: { 'receipt-serial': '12345' }, payment: PAYMENT });
  f.run('migrateOldDataFormats()');
  f.field('receipt-phone-search').value = '0943217654';
  f.run('showReceiptPhoneDropdown()');
  const html = f.field('receipt-phone-dropdown').innerHTML;
  assert.ok(!html.includes('[object Object]'), `before: ${html.trim().slice(0, 160)}`);
  const picked = /data-phone="([^"]*)" data-customer-id="c-obj"/.exec(html);
  assert.ok(picked, 'the customer is listed');
  f.run('selectReceiptPhone')(picked[1], 'c-obj');  // what the row's onclick passes: this.dataset.phone
  assert.equal(f.field('receipt-phone-search').value, '0943217654');
  await f.run('_saveReceiptFromModalInner()');
  assert.equal(f.posted.length, 1, JSON.stringify(f.notes));
  assert.equal(f.posted[0].phoneNumber, '0943217654', 'before: the receipt stored "[object Object]"');
});

check('src-main-68#3: the same entries delivered by live sync (null-prototype copies) list their numbers instead of throwing', () => {
  const f = openApp({ customers: [] });
  f.run('applyServerDelta')('customers', objectPhoneCustomers());
  assert.equal(Object.getPrototypeOf(f.state.customers[0].phones[0]), null, 'live sync keeps a null-prototype copy');
  f.field('receipt-phone-search').value = 'Metadata';
  f.run('showReceiptPhoneDropdown()');  // before: TypeError: Cannot convert object to primitive value
  const html = f.field('receipt-phone-dropdown').innerHTML;
  assert.ok(html.includes('data-phone="0943217654"') && html.includes('data-phone="0923334455"'), html);
});

check('src-main-69#3: Edit Receipt keeps the receipt\'s own phone for a customer with object entries; an untouched Save stores it unchanged', async () => {
  const customers = [{ id: 'c-wa', name: 'WhatsApp Keeper', platform: 'Facebook', phones: [{ number: '0923456789', label: 'WhatsApp' }] }];
  const receipt = storedReceipt('c-wa', '0923456789');
  const f = openApp({ customers, receipts: [receipt], modalData: receipt, fields: { 'receipt-serial': '4521' }, payment: PAYMENT });
  f.sandbox.renderModal();
  f.flush();
  assert.equal(f.field('receipt-phone-search').value, '0923456789', 'before: "[object Object]"');
  assert.equal(f.field('receipt-customer-name').value, 'WhatsApp Keeper');
  await f.run('_saveReceiptFromModalInner()');
  assert.equal(f.saved.length, 1, JSON.stringify(f.notes));
  assert.equal(f.saved[0].phoneNumber, '0923456789', 'before: the untouched Save stored "[object Object]"');
});

check('src-main-69#3: a receipt taken on the customer\'s second (object) number keeps it, in its own spelling; another number falls back to the first one as text', () => {
  const customers = [{ id: 'c-two', name: 'Two Numbers', platform: 'Facebook', phones: [{ number: '0923456789' }, { value: '0943217654' }] }];
  const open = phoneNumber => {
    const receipt = storedReceipt('c-two', phoneNumber);
    const f = openApp({ customers, receipts: [receipt], modalData: receipt, fields: { 'receipt-serial': '4521' } });
    f.sandbox.renderModal();
    f.flush();
    return f.field('receipt-phone-search').value;
  };
  assert.equal(open('0943217654'), '0943217654', 'before: "[object Object]"');
  assert.equal(open('+218 94 321 7654'), '+218 94 321 7654', 'the same number in another spelling is the receipt\'s own');
  assert.equal(open('0910000000'), '0923456789', 'not one of theirs: the customer\'s first number, as text');
});

check('the ad form\'s "Create delivery receipt" shortcut fills an object-shaped phone as text, and a phoneless customer by name', () => {
  const open = customer => {
    const f = openApp({ customers: [customer], activeModal: 'ad', fields: { 'ad-customer-id': customer.id } });
    f.run('migrateOldDataFormats()');
    f.run('openTempDeliveryReceiptFromAd()');
    f.flush();
    return [f.field('receipt-customer-id').value, f.field('receipt-customer-name').value, f.field('receipt-phone-search').value];
  };
  assert.deepEqual(open(objectPhoneCustomers()[0]), ['c-obj', 'Metadata Keeper', '0943217654'], 'before: the phone box read "[object Object]"');
  assert.deepEqual(open({ id: 'c-none', name: 'No Number', platform: 'Facebook' }), ['c-none', 'No Number', ''],
    'before: a customer without a phone was not selected at all');
});

// ---------------------------------------------------------------------------------------------
// src-main-68#6: the page form's customer picker (and the ad form's selected customer)
// ---------------------------------------------------------------------------------------------

check('src-main-68#6: the page form\'s customer picker shows the number of a customer with object phone entries', () => {
  const f = openApp({ customers: objectPhoneCustomers(), activeModal: 'page' });
  f.sandbox.renderModal();
  f.flush();
  const dialog = f.dialogHtml();
  assert.ok(dialog.includes('Facebook • 0943217654'), 'the first number is shown');
  assert.ok(!dialog.includes('[object Object]'), 'before: "Facebook • [object Object]"');
  f.run('showPageCustomerDropdown()');
  const dropdown = f.field('page-customer-dropdown');
  assert.ok(dropdown.innerHTML.includes('Facebook • 0943217654') && !dropdown.innerHTML.includes('[object Object]'), dropdown.innerHTML);
  for (const typed of ['Metadata', '0923334455']) {
    f.field('page-customer-search').value = typed;
    f.run('filterPageCustomersNow()');
    assert.ok(!dropdown.classList.contains('hidden') && dropdown.innerHTML.includes('Facebook • 0943217654') && !dropdown.innerHTML.includes('[object Object]'),
      `typing ${typed}: ${dropdown.innerHTML}`);
  }
  f.field('page-customer-search').value = 'object';
  f.run('filterPageCustomersNow()');
  assert.ok(dropdown.classList.contains('hidden'), 'before: "object" matched every customer with object phone entries');
});

check('src-main-68#6: the page picker draws live-synced (null-prototype) entries instead of throwing', () => {
  const f = openApp({ customers: [], activeModal: 'page' });
  f.run('applyServerDelta')('customers', objectPhoneCustomers());
  f.run('showPageCustomerDropdown()');  // before: TypeError: Cannot convert object to primitive value
  assert.ok(f.field('page-customer-dropdown').innerHTML.includes('Facebook • 0943217654'));
  f.field('page-customer-search').value = 'Metadata';
  f.run('filterPageCustomersNow()');
  assert.ok(f.field('page-customer-dropdown').innerHTML.includes('Facebook • 0943217654'));
});

check('src-main-68#6: the ad form shows the auto-selected customer\'s number, not "[object Object]"', () => {
  const f = openApp({ customers: objectPhoneCustomers(), activeModal: 'ad' });
  f.state.pages = [{ id: 'page_1', name: 'Page One', customerIds: ['c-obj'] }];
  f.run('selectAdPage')('page_1');
  const html = f.field('ad-customer-display').innerHTML;
  assert.ok(html.includes('Facebook • 0943217654') && !html.includes('[object Object]'), `before: ${html.replace(/\s+/g, ' ').trim().slice(0, 200)}`);
  assert.equal(f.field('ad-customer-id').value, 'c-obj');
});

// ---------------------------------------------------------------------------------------------
// src-main-60#3: the duplicate logic counts a phone as an identity only when the server does
// ---------------------------------------------------------------------------------------------

// [value, what server/main.py _canonical_customer_phone returns for it] (computed with server.main).
const SERVER_KEYS = [
  ['0', ''], ['000', ''], ['00', ''], ['0000000', ''], ['123456', ''], ['123-456', ''], ['218', ''], ['218123', ''],
  ['1234567890123456', ''], ['N/A', ''], ['1234567', '1234567'], ['2181234', '2181234'], ['123456789012345', '123456789012345'],
  ['0912345678', '218912345678'], ['+218 91 234 5678', '218912345678'], ['00218-91-234-5678', '218912345678'],
  ['021 333 4455', '218213334455'], [{ number: '0943217654', label: 'Main' }, '218943217654']
];

check('src-main-60#3: a value is a duplicate of a stored one exactly when the server would call it the same phone', () => {
  const f = openApp();
  for (const [value, serverKey] of SERVER_KEYS) {
    if (serverKey) assert.equal(f.run('normalizeCustomerPhoneKey')(value), serverKey, `${JSON.stringify(value)}: the canonical key matches the server's`);
    f.state.customers = [{ id: 'owner', name: 'Owner', phones: [value] }];
    const hit = f.run('checkDuplicatePhone')([value]);
    assert.equal(hit ? hit.customerId : null, serverKey ? 'owner' : null,
      `${JSON.stringify(value)}: server key "${serverKey}" — before, every digit string blocked the save as a duplicate`);
  }
});

check('src-main-60#3: "0", "000" and "123456" make no duplicate group, block no save and offer no merge the server refuses', () => {
  const f = openApp();
  f.state.customers = [
    { id: 'c_a', name: 'Legacy A', phones: ['0'] },
    { id: 'c_b', name: 'Legacy B', phones: ['000'] },
    { id: 'c_c', name: 'Legacy C', phones: ['123456'] },
    { id: 'c_d', name: 'Legacy D', phones: ['123-456'] },
    { id: 'cust_x', name: 'Customer X', phones: ['0912345678', '0'] }
  ];
  const groups = f.run('findDuplicateCustomerGroups(state.customers)');
  assert.deepEqual(Array.from(groups, group => Array.from(group.customers, c => c.id)), [],
    'before: [c_a, c_b, cust_x] grouped by "0" and [c_c, c_d] by "123456" (Duplicate badges, a merge the server refuses with 409)');
  const blocked = f.run('checkDuplicatePhone')(['0923456789', '0']);
  assert.equal(blocked, null, `before: blocked — "${blocked && blocked.phone}" is already linked to ${blocked && blocked.customerName}`);
  const y = { id: 'cust_y', name: 'Customer Y', phones: ['0923456789', '0'] };
  assert.deepEqual(Array.from(f.run('customerMergeSharedKeys')(f.state.customers[4], y)), [], 'before: ["0"], so the merge request went out');
});

check('unchanged: real duplicates are still found in every spelling and stored shape', () => {
  const f = openApp();
  f.state.customers = [
    { id: 'm1', name: 'Modern', phones: ['0912345678', '0'] },
    { id: 'm2', name: 'Legacy scalar', phone: '+218 91 234 5678' },
    { id: 'm3', name: 'Object entry', phones: [{ number: '00218 91 234 5678' }] }
  ];
  const groups = f.run('findDuplicateCustomerGroups(state.customers)');
  assert.equal(groups.length, 1);
  assert.deepEqual(Array.from(groups[0].customers, c => c.id).sort(), ['m1', 'm2', 'm3']);
  assert.deepEqual(Array.from(groups[0].sharedPhoneKeys), ['218912345678'], 'the junk "0" is not listed as shared');
  assert.equal(f.run('checkDuplicatePhone')(['00218-91-234-5678'], 'm1')?.customerId, 'm2');
  assert.deepEqual(Array.from(f.run('customerMergeSharedKeys')(f.state.customers[0], f.state.customers[2])), ['218912345678']);
});

(async () => {
  let failed = 0;
  for (const [name, fn] of checks) {
    try {
      await fn();
      console.log(`  ok    ${name}`);
    } catch (error) {
      failed += 1;
      console.log(`  FAIL  ${name}\n        ${String(error && error.message ? error.message : error).split('\n').join('\n        ')}`);
    }
  }
  console.log(failed ? `\n${failed} of ${checks.length} checks failed.` : `\nAll ${checks.length} checks passed.`);
  process.exit(failed ? 1 : 0);
})();
