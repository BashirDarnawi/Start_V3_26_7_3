/**
 * Round-3 regression checks for src/14-forms.js.
 *
 * Drives the REAL src/ functions on a small fake DOM (the ad modal's ids, and the
 * receipt form's ids for the number check). Only the network edge is stubbed.
 *
 *  #1 An edit moved onto an auto-numbered method whose new app number another
 *     cashier just took saves with the next free number (it used to stop on a
 *     read-only "number already exists" on every Save). An edit that keeps its
 *     own stored number still stops.
 *  #2 In-Shop "Use all" fills what the receipt has available now, not a larger
 *     amount typed earlier, and the Available line shows no stale new debt.
 *  #3 "Remove Paid Receipt Funds" on a paid + unpaid In-Shop ad moves the paid
 *     share onto the unpaid receipt, so the due amount matches the budget.
 *
 * Run: node scripts/bughunt/r3-14_forms.test.js
 */
const assert = require('node:assert/strict');
const loadBrowserSource = require('../helpers/load-browser-source.js');

// Values built inside the vm sandbox carry the sandbox realm's prototypes,
// which deepStrictEqual rejects: compare plain JSON copies.
const plain = value => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));

// ---------- fake DOM ----------
function makeElement(id = '', tag = 'div', hidden = false) {
  const classes = new Set(hidden ? ['hidden'] : []);
  const attrs = new Map();
  let text = '';
  let html = '';
  let value = '';
  let options = [];
  const isSelect = tag === 'select';
  // A <select> takes only a value one of its options carries, like a browser.
  const syncSelectFromHtml = () => {
    options = [...html.matchAll(/<option\b([^>]*)>/g)].map(match => ({
      value: (match[1].match(/value="([^"]*)"/) || [])[1] ?? '',
      selected: /\sselected\b/.test(match[1])
    }));
    const picked = options.find(option => option.selected) || options[0];
    value = picked ? picked.value : '';
  };
  const el = {
    id, tagName: tag.toUpperCase(), className: '', style: {}, dataset: {}, disabled: false,
    classList: {
      add: (...names) => names.forEach(name => classes.add(name)),
      remove: (...names) => names.forEach(name => classes.delete(name)),
      toggle: (name, force) => {
        const on = force === undefined ? !classes.has(name) : !!force;
        if (on) classes.add(name); else classes.delete(name);
        return on;
      },
      contains: name => classes.has(name)
    },
    setAttribute: (key, val) => attrs.set(key, String(val)),
    getAttribute: key => (attrs.has(key) ? attrs.get(key) : null),
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener() {}, removeEventListener() {}, appendChild() {}, remove() {},
    focus() {}, scrollIntoView() {}, getBoundingClientRect: () => ({ top: 0 }), scrollBy() {}
  };
  // Security.escapeHtml sets textContent and reads innerHTML back, exactly
  // like a browser element: emulate the escaping.
  Object.defineProperty(el, 'textContent', {
    get: () => text,
    set: v => {
      text = String(v);
      html = text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    }
  });
  Object.defineProperty(el, 'innerHTML', {
    get: () => html,
    set: v => {
      html = String(v);
      text = html.replace(/<[^>]*>/g, '');
      if (isSelect) syncSelectFromHtml();
    }
  });
  Object.defineProperty(el, 'value', {
    get: () => value,
    set: v => {
      const next = String(v ?? '');
      value = !isSelect || options.some(option => option.value === next) ? next : '';
    }
  });
  return el;
}

// Every ad-modal id these flows read, in the template's initial state
// (src/15-modals.js, the ad modal markup).
function buildAdFormDom({ paymentStatus, collectionMethod, customerId, linkedReceiptId, pageId, driverBudget }) {
  const dom = new Map();
  const add = (id, { tag = 'div', hidden = false, value, text } = {}) => {
    const el = makeElement(id, tag, hidden);
    if (value !== undefined) el.value = value;
    if (text !== undefined) el.textContent = text;
    dom.set(id, el);
    return el;
  };
  for (const id of ['ad-pay-status-paid', 'ad-pay-status-not-paid', 'ad-pay-status-wont', 'ad-collect-shop', 'ad-collect-driver']) add(id);
  add('ad-payment-status', { tag: 'input', value: paymentStatus });
  add('ad-collection-method', { tag: 'input', value: collectionMethod || '' });
  add('ad-customer-id', { tag: 'input', value: customerId || '' });
  add('ad-page', { tag: 'input', value: pageId || '' });
  add('ad-not-paid-options', { hidden: paymentStatus !== 'not_paid' });
  add('ad-receipt-funding-section', { hidden: paymentStatus !== 'paid' });
  add('ad-unpaid-financial', { hidden: paymentStatus === 'paid' });
  add('ad-driver-settlement-hint', { hidden: true });
  add('ad-collection-details', { hidden: !collectionMethod });
  add('ad-driver-budget-section', { hidden: collectionMethod !== 'driver' });
  add('ad-driver-select', { hidden: true });
  add('ad-driver-budget-usd', { tag: 'input', value: driverBudget || '' });
  add('ad-driver-budget-rate', { tag: 'input', value: '5' });
  add('ad-driver-budget-summary');
  add('ad-temp-receipt-link', { hidden: true });
  add('ad-temp-receipt-id', { tag: 'select' }).innerHTML = '<option value="">Select pending receipt...</option>';
  add('ad-temp-receipt-hint');
  add('ad-linked-receipt-label');
  add('ad-linked-receipt-help', { hidden: true });
  add('ad-linked-receipt-change', { hidden: true });
  add('ad-linked-receipt-id', { tag: 'input', value: linkedReceiptId || '' });
  add('ad-delivery-person', { tag: 'select' });
  add('ad-due-amount-section', { hidden: true });
  add('ad-due-title');
  add('ad-due-available', { text: 'Available: $0.00' });
  add('ad-due-amount-label');
  add('ad-due-amount-to-use', { tag: 'input' });
  add('ad-due-summary');
  add('ad-merge-funds-toggle', { hidden: true });
  add('ad-merge-icon', { tag: 'i' }).setAttribute('data-lucide', 'plus-circle');
  add('ad-merge-text', { tag: 'span', text: 'Add Paid Receipt Funds' });
  add('ad-merged-paid-funds', { hidden: true });
  add('ad-merged-funding-list');
  add('ad-merged-funding-summary');
  add('ad-start-date', { tag: 'input', value: '2026-11-01' });
  add('ad-end-date', { tag: 'input', value: '2026-11-08' });
  return dom;
}

function harness({ serverMode = true, language = 'en' } = {}) {
  const { sandbox, state, run } = loadBrowserSource();
  state.serverMode = serverMode;
  state.language = language;
  state.defaultExchangeRate = 5;
  state.currentUser = { id: 'admin', name: 'Admin', role: 'Admin', permissions: {} };
  state.users = [state.currentUser];
  const notes = [];
  const saved = [];
  sandbox.showNotification = (title, message, type) => notes.push({ title, message, type });
  sandbox.addLog = () => {};
  sandbox.addAuditLog = () => {};
  sandbox.closeModal = () => {};
  sandbox.render = () => {};
  sandbox.saveAdThroughAtomicServer = async (action, adId, expectedLastModified, data) => {
    saved.push({ action, adId, expectedLastModified, data });
    return { id: adId || 'ad_new', ...data };
  };
  sandbox.document.createElement = tag => makeElement('', String(tag || 'div').toLowerCase());
  let dom = new Map();
  sandbox.document.getElementById = id => dom.get(id) || null;
  const h = {
    sandbox, state, run, notes, saved,
    el: id => {
      const node = dom.get(id);
      if (!node) throw new Error(`fake DOM has no #${id}`);
      return node;
    },
    hidden: id => h.el(id).classList.contains('hidden'),
    // The ad modal's open path (the template + its setTimeout init in
    // src/15-modals.js): template values, initAdFunding, page and customer
    // with preserved funding, then the payment status.
    open(ad, { customerId = ad?.customerId || '', pageId = ad?.pageId || '' } = {}) {
      const adData = ad || {};
      const paymentStatus = sandbox.getAdPaymentState(adData);
      dom = buildAdFormDom({
        paymentStatus,
        collectionMethod: adData.collectionMethod || '',
        customerId,
        pageId,
        linkedReceiptId: adData.linkedDeliveryReceiptId || adData.receiptId || '',
        driverBudget: Number(adData.amountUSD || 0) > 0 ? Number(adData.amountUSD).toFixed(2) : ''
      });
      state.activeModal = 'ad';
      state.modalData = ad || null;
      // What closeModal (and Back, logout) leave behind for the next form.
      state.tempAdFunding = null;
      state.tempMergeFunding = null;
      state.tempMixedReceiptTargetUSD = null;
      sandbox.initAdFunding(adData);
      if (pageId) {
        sandbox.selectAdPage(pageId, state.modalData !== null);
        if (adData.customerId) sandbox.selectAdCustomer(adData.customerId, true);
      }
      sandbox.setAdPaymentStatus(paymentStatus);
    },
    mergeRows: () => plain((state.tempMergeFunding?.allocations || [])
      .map(row => [String(row.receiptId), Number(row.amountUSD)])),
    save: async () => {
      const before = saved.length;
      await sandbox.handleModalSubmit();
      const errors = notes.filter(note => note.type === 'error');
      assert.equal(saved.length, before + 1, `Save did not reach the server; notices: ${JSON.stringify(errors)}`);
      return plain(saved[saved.length - 1]);
    }
  };
  return h;
}

// ---------- fixtures ----------
const paidReceipt = (id, customerId, amountUSD, extra = {}) => ({
  id, recordType: 'receipt', customerId, amountUSD, amountLocal: amountUSD * 5, exchangeRate: 5,
  status: 'Paid', isPaid: true, deliveryStatus: 'Office', serialNumber: id.replace(/\D/g, '') || '1',
  transfers: [], createdAt: '2026-10-01T00:00:00.000Z', ...extra
});
// A reusable Not Paid - In Shop receipt (server mode can grow its debt).
const unpaidShopReceipt = (id, customerId, amountUSD, extra = {}) => ({
  id, recordType: 'receipt', customerId, amountUSD, amountLocal: amountUSD * 5,
  debtAmountUSD: amountUSD, debtAmountLocal: amountUSD * 5, exchangeRate: 5,
  status: 'Not Paid', isPaid: false, deliveryStatus: 'Office',
  statusDetail: { notPaidCollection: 'office' }, payments: [], transfers: [],
  _lastModified: 1000, createdAt: '2026-10-02T00:00:00.000Z', ...extra
});
// The shape the server stores for a mixed In-Shop debt ad
// (server/test_backend_security_hardening.py::test_in_shop_ad_can_mix_paid_credit_with_unpaid_receipt_debt):
// paid rows in receiptAllocations, the unpaid share in dueAllocations,
// receiptId = the unpaid receipt and an empty mergedPaidAllocations.
const mixedShopAd = () => ({
  id: 'ad_mixed', recordType: 'ad', customerId: 'c1', pageId: 'pg1',
  paymentStatus: 'not_paid', collectionMethod: 'in_shop', status: 'Active',
  amountUSD: 5, amountLocal: 25, exchangeRate: 5,
  receiptId: 'U9', linkedDeliveryReceiptId: '',
  receiptAllocations: [{ receiptId: 'P501', amountUSD: 4.63 }],
  mergedPaidAllocations: [],
  dueAllocations: [{ receiptId: 'U9', amountUSD: 0.37 }],
  startDate: '2026-11-01T00:00:00.000Z', endDate: '2026-11-08T00:00:00.000Z',
  _lastModified: 2000
});
function seedMixedShop(state, { secondCustomer = false } = {}) {
  state.customers = [{ id: 'c1', name: 'Customer One' }];
  if (secondCustomer) state.customers.push({ id: 'c2', name: 'Customer Two' });
  state.pages = [{ id: 'pg1', name: 'Page One', customerIds: state.customers.map(c => c.id) }];
  // P501 keeps spare balance, so the save's merged-capacity check passes on its
  // own (that check's add-back of the ad's own rows is another group's fix).
  state.receipts = [paidReceipt('P501', 'c1', 50), unpaidShopReceipt('U9', 'c1', 0.37)];
  if (secondCustomer) state.receipts.push(paidReceipt('P777', 'c2', 50), unpaidShopReceipt('U77', 'c2', 3));
  const ad = mixedShopAd();
  state.ads = [ad];
  return ad;
}
const seedTwoCustomerDriver = state => {
  state.customers = [{ id: 'c1', name: 'Customer One' }, { id: 'c2', name: 'Customer Two' }];
  state.pages = [{ id: 'pg2', name: 'Shared Page', customerIds: ['c1', 'c2'] }];
  const delivery = (id, customerId, no) => ({
    id, recordType: 'receipt', customerId, tempReceiptNo: no, receiptType: 'DELIVERY_TEMP',
    amountUSD: 0, amountLocal: 0, debtAmountLocal: 200, exchangeRate: 5,
    status: 'Not Paid', isPaid: false, deliveryStatus: 'In Progress', deliveryPersonId: 'drv1',
    statusDetail: { notPaidCollection: 'delivery' }, transfers: [], createdAt: '2026-10-03T00:00:00.000Z'
  });
  state.receipts = [
    delivery('D1r', 'c1', 'D1'), delivery('D2r', 'c2', 'D2'),
    paidReceipt('P1', 'c1', 50), paidReceipt('P2', 'c2', 50)
  ];
  state.ads = [];
};
const seedArabicMixed = h => {
  h.state.customers = [{ id: 'c1', name: 'Customer One' }];
  h.state.pages = [{ id: 'pg1', name: 'Page One', customerIds: ['c1'] }];
  h.state.receipts = [paidReceipt('P5', 'c1', 50), unpaidShopReceipt('U1', 'c1', 1)];
  h.state.ads = [];
  h.open(null, { customerId: 'c1', pageId: 'pg1' });
  h.sandbox.setAdPaymentStatus('not_paid');
  h.sandbox.setAdCollectionMethod('in_shop');
  // The Paid form's "unpaid receipt for the difference" state: $5 paid of a $10 budget.
  h.state.tempMergeFunding = { enabled: true, allocations: [{ receiptId: 'P5', amountUSD: '5' }] };
  h.state.tempMixedReceiptTargetUSD = 10;
  h.el('ad-temp-receipt-id').value = 'U1';
  h.sandbox.onAdTempReceiptChange('U1');
};

// ---------- runner ----------
const results = [];
async function check(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`  PASS  ${name}`);
  } catch (error) {
    results.push({ name, ok: false });
    console.log(`  FAIL  ${name}\n        ${String((error && error.message) || error).split('\n').join('\n        ')}`);
  }
}

// The receipt form at Save, as scripts/test-review-regressions.js (concurrency-idempotency-4) builds it.
function receiptForm({ editingId, method, serial }) {
  const { sandbox, state } = loadBrowserSource();
  state.serverMode = true;
  state.currentUser = { id: 'admin', role: 'Admin', name: 'Admin', permissions: {} };
  state.users = [state.currentUser];
  state.customers = [{ id: 'cust_1', name: 'Customer One', phones: ['0912345678'] }, { id: 'cust_2', name: 'Customer Two', phones: ['0923456789'] }];
  const el = props => ({ style: {}, dataset: {}, classList: { add() {}, remove() {}, contains() { return false; } }, focus() {}, ...props });
  const cells = { '.payment-method': method, '.payment-amount': '100', '.payment-rate1': '1', '.payment-rate2': '9.7', '.collection-type': 'office' };
  const row = el({ querySelector: sel => (sel in cells ? el({ value: cells[sel] }) : null) });
  sandbox.document.querySelectorAll = sel => (sel === '.payment-split-item' ? [row] : []);
  const ids = {
    'receipt-editing-id': el({ value: editingId }), 'receipt-customer-id': el({ value: 'cust_1' }), 'receipt-status': el({ value: 'Paid' }),
    'receipt-serial': el({ value: serial, readOnly: true }), 'receipt-serial-error': el({}), 'paid-collection-value': el({ value: 'office' }),
    'receipt-phone-search': el({ value: '0912345678' })
  };
  sandbox.document.getElementById = id => ids[id] || null;
  sandbox.requireReceiptCustomerRiskAcknowledgement = () => false;
  const dialogs = [];
  const notes = [];
  sandbox.showDuplicateReceiptWarning = number => dialogs.push(number);
  sandbox.showNotification = (title, message) => notes.push(`${title}: ${message}`);
  // The number check runs before the network; whatever the save does after it is not under test.
  // (An edit goes on to steps that wait on the stubbed timers, so the wait is bounded.)
  const save = () => Promise.race([
    Promise.resolve().then(() => sandbox._saveReceiptFromModalInner()).catch(() => {}),
    new Promise(resolve => setTimeout(resolve, 300))
  ]);
  return { sandbox, state, ids, dialogs, notes, save };
}
const paidRow = (id, customerId, serialNumber, method) => ({
  id, recordType: 'receipt', customerId, status: 'Paid', isPaid: true, paymentMethod: method, deliveryStatus: 'Office',
  payments: [{ method, amount: 100, rate: 1, rate2: 9.7 }], serialNumber, amountUSD: 10.31, amountLocal: 100,
  exchangeRate: 9.7, _lastModified: 2
});

// A new Not Paid + In Shop ad on a reusable unpaid receipt with $20 available (server mode).
function shopDebtForm() {
  const h = harness();
  h.state.customers = [{ id: 'c1', name: 'Customer One' }];
  h.state.pages = [{ id: 'pg1', name: 'Page One', customerIds: ['c1'] }];
  h.state.receipts = [unpaidShopReceipt('U20', 'c1', 20)];
  h.state.ads = [];
  h.open(null, { customerId: 'c1', pageId: 'pg1' });
  h.sandbox.setAdPaymentStatus('not_paid');
  h.sandbox.setAdCollectionMethod('in_shop');
  h.el('ad-temp-receipt-id').value = 'U20';
  h.sandbox.onAdTempReceiptChange('U20');
  return h;
}
const type = (h, amount) => {
  h.el('ad-due-amount-to-use').value = amount;
  h.sandbox.onAdDueAmountChange();
};

(async () => {
  console.log('r3 src/14-forms.js regression checks');

  // ===== #1 =====
  await check('#1 an edit moved to Bank Transfer takes the next free number when its new B number was just used', async () => {
    const method = 'Bank Transfer';
    const probe = receiptForm({ editingId: '', method, serial: '' });
    assert.equal(probe.sandbox.getAutoSerialPrefix(method), 'B', 'fixture: Bank Transfer is the B group');
    const f = receiptForm({ editingId: 'r_cash', method, serial: 'B6' });
    f.state.receipts = [paidRow('r_cash', 'cust_1', '12851', 'Cash'), paidRow('r_b5', 'cust_2', 'B5', method)];
    assert.equal(f.sandbox.getNextAutoSerialNumber(method), 'B6', 'fixture: the form was given B6');
    // Another cashier's new Bank Transfer receipt took B6 and arrived by live sync.
    f.state.receipts.push(paidRow('r_b6', 'cust_2', 'B6', method));
    await f.save();
    assert.deepEqual(f.dialogs, [], 'the read-only number stopped the Save as a duplicate');
    assert.equal(f.ids['receipt-serial'].value, 'B7');
    assert.ok(f.notes.includes('Receipt number changed: Receipt number changed to B7 (B6 was just used by another receipt).'), f.notes.join(' | '));
  });

  await check('#1 an edit that keeps its own stored app number is never renumbered', async () => {
    const method = 'Bank Transfer';
    const f = receiptForm({ editingId: 'r_own', method, serial: 'B6' });
    // An old duplicate: two stored receipts share B6. The edit must not quietly move to B7.
    f.state.receipts = [paidRow('r_own', 'cust_1', 'B6', method), paidRow('r_b6', 'cust_2', 'B6', method)];
    await f.save();
    assert.deepEqual(f.dialogs, ['B6']);
    assert.equal(f.ids['receipt-serial'].value, 'B6');
    assert.ok(!f.notes.some(note => note.startsWith('Receipt number changed')), f.notes.join(' | '));
  });

  // ===== #2 =====
  await check('#2 In-Shop "Use all" after typing a larger amount fills the $20 the receipt has, with no new debt', async () => {
    const h = shopDebtForm();
    const due = h.el('ad-due-amount-to-use');
    type(h, '100');
    assert.equal(due.dataset.debtIncreaseAmount, '80.00', 'fixture: typing $100 offers $80 new debt');
    h.sandbox.useAllDueAmount();
    assert.equal(due.value, '20.00');
    assert.equal(Number(due.dataset.maxDue), 20);
    assert.equal(due.dataset.debtIncreaseAmount, '0.00');
    assert.equal(h.el('ad-due-available').textContent, 'Available: $20.00');
  });

  await check('#2 the In-Shop maximum follows the amount typed now, not a larger earlier one', async () => {
    const h = shopDebtForm();
    const due = h.el('ad-due-amount-to-use');
    type(h, '100');
    assert.equal(Number(due.dataset.maxDue), 100);
    type(h, '5');
    assert.equal(due.value, '5');
    assert.equal(Number(due.dataset.maxDue), 20);
    assert.equal(due.dataset.debtIncreaseAmount, '0.00');
    // Typing past the receipt again still grows the debt on purpose.
    type(h, '30');
    assert.equal(due.value, '30');
    assert.equal(due.dataset.debtIncreaseAmount, '10.00');
    assert.match(h.el('ad-due-available').textContent, /New debt: \$10\.00/);
  });

  // ===== #3 =====
  await check('#3 "Remove Paid Receipt Funds" on a paid + unpaid In-Shop ad moves the paid share to the unpaid receipt', async () => {
    const h = harness();
    h.open(seedMixedShop(h.state));
    h.state.tempMixedReceiptTargetUSD = 5;
    assert.deepEqual(h.mergeRows(), [['P501', 4.63]]);
    assert.equal(h.el('ad-due-amount-to-use').value, '0.37');
    h.sandbox.toggleMergePaidFunds();
    assert.equal(h.state.tempMergeFunding.enabled, false);
    assert.deepEqual(h.mergeRows(), []);
    const due = h.el('ad-due-amount-to-use');
    assert.equal(due.value, '5.00', 'the due amount stayed at the old difference while the budget is still $5');
    assert.equal(Number(due.value), Number(h.state.tempMixedReceiptTargetUSD));
    assert.match(h.el('ad-due-available').textContent, /New debt: \$4\.63/);
    const sent = await h.save();
    assert.deepEqual(sent.data.dueAllocations, [{ receiptId: 'U9', amountUSD: 5 }],
      `dueAllocations sent: ${JSON.stringify(sent.data.dueAllocations)}`);
    assert.deepEqual(sent.data.receiptAllocations, []);
  });

  const failed = results.filter(r => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  if (failed.length) process.exit(1);
})();
