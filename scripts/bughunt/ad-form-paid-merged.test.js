/**
 * Regression checks for the ad form's paid / merged paid-funds handling
 * (bug-hunt group f04b-ad-form-paid-merged).
 *
 * Drives the REAL src/ functions (setAdPaymentStatus, setAdCollectionMethod,
 * refreshAdTempReceiptOptions, onAdTempReceiptChange, reflectMergeFundingUI,
 * selectAdCustomer, useAllDueAmount, handleModalSubmit, ...) on a small fake
 * DOM that carries the ad modal's ids. Only the network edge
 * (saveAdThroughAtomicServer) and the closing/logging tail are stubbed.
 *
 *  #1 Paid then Not Paid on a mixed In-Shop ad must bring its paid rows back
 *     (Save used to send only the due part and shrink the ad).
 *  #2 A reset of the merged funds (customer change) must close the merged
 *     section, and a row added to the merged list must be saved.
 *  #3 The merged paid-funds picker accepts a paid D# receipt that has a final
 *     number even when its deliveryStatus stayed 'Office'.
 *  #5 'Use Full Credit' in In-Shop mode is not capped by the hidden Driver
 *     budget field (Driver mode keeps its cap).
 *  #6 The mixed In-Shop due status line is translated in the Arabic UI.
 *
 * Run: node scripts/bughunt/ad-form-paid-merged.test.js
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

(async () => {
  console.log('ad-form-paid-merged regression checks');

  // ===== src-main-67#1 =====
  await check('#1 a mixed In-Shop ad opens with its paid + due funding ($4.63 + $0.37)', async () => {
    const h = harness();
    h.open(seedMixedShop(h.state));
    assert.deepEqual(h.mergeRows(), [['P501', 4.63]]);
    assert.equal(h.state.tempMergeFunding.enabled, true);
    assert.equal(h.el('ad-due-amount-to-use').value, '0.37');
    assert.match(h.el('ad-due-summary').textContent, /Paid: \$4\.63 \+ debt: \$0\.37 = budget: \$5\.00/);
    assert.equal(h.hidden('ad-merged-paid-funds'), false);
  });

  await check('#1 Paid still folds the paid + due rows into the Paid list (forward settle unchanged)', async () => {
    const h = harness();
    const ad = seedMixedShop(h.state);
    // The customer paid the unpaid receipt: settling the whole mixed ad as Paid is now valid.
    Object.assign(h.state.receipts.find(r => r.id === 'U9'), { status: 'Paid', isPaid: true, serialNumber: '9', statusDetail: {} });
    h.open(ad);
    assert.equal(h.el('ad-due-amount-to-use').value, '0.37');
    h.sandbox.setAdPaymentStatus('paid');
    const rows = plain((h.state.tempAdFunding?.allocations || []).map(row => [row.receiptId, Number(row.amountUSD)]));
    assert.deepEqual(rows, [['P501', 4.63], ['U9', 0.37]]);
    assert.equal(h.state.tempMergeFunding.enabled, false, 'merged rows stayed active while the ad is Paid');
    assert.deepEqual(h.mergeRows(), []);
    assert.equal(h.state.tempMixedReceiptTargetUSD, null);
    // saveState persists state.tempMergeFunding: the Not Paid rows set aside
    // for the way back must not ride inside it.
    assert.ok(!JSON.stringify(h.state.tempMergeFunding).includes('P501'),
      `set-aside rows were stored in state: ${JSON.stringify(h.state.tempMergeFunding)}`);
    const sent = await h.save();
    assert.equal(sent.data.paymentStatus, 'paid');
    assert.deepEqual(sent.data.receiptAllocations, [{ receiptId: 'P501', amountUSD: 4.63 }, { receiptId: 'U9', amountUSD: 0.37 }]);
  });

  await check('#1 Paid -> Not Paid -> In Shop brings back the paid row and the $5.00 budget', async () => {
    const h = harness();
    h.open(seedMixedShop(h.state));
    h.sandbox.setAdPaymentStatus('paid');
    h.sandbox.setAdPaymentStatus('not_paid');
    h.sandbox.setAdCollectionMethod('in_shop');
    assert.equal(h.el('ad-linked-receipt-id').value, 'U9', 'the saved unpaid receipt was not re-linked');
    assert.equal(h.el('ad-due-amount-to-use').value, '0.37');
    assert.deepEqual(h.mergeRows(), [['P501', 4.63]], `paid row lost: ${JSON.stringify(h.state.tempMergeFunding)}`);
    assert.equal(h.state.tempMergeFunding.enabled, true);
    assert.match(h.el('ad-due-summary').textContent, /Paid: \$4\.63 \+ debt: \$0\.37 = budget: \$5\.00/,
      `summary was: ${h.el('ad-due-summary').textContent}`);
    assert.equal(h.hidden('ad-merged-paid-funds'), false);
    assert.equal(h.el('ad-merge-text').textContent, 'Remove Paid Receipt Funds');
    assert.match(h.el('ad-merged-funding-summary').textContent, /\$4\.63/);
  });

  await check('#1 Save after Paid -> Not Paid -> In Shop keeps P501 $4.63 + U9 $0.37 (no shrink to $0.37)', async () => {
    for (const serverMode of [true, false]) {
      const h = harness({ serverMode });
      h.open(seedMixedShop(h.state));
      h.sandbox.setAdPaymentStatus('paid');
      h.sandbox.setAdPaymentStatus('not_paid');
      h.sandbox.setAdCollectionMethod('in_shop');
      if (serverMode) {
        // The server derives the amount from the rows (paid + due), so the rows are what it keeps.
        const sent = await h.save();
        assert.equal(sent.action, 'update');
        assert.deepEqual(sent.data.receiptAllocations, [{ receiptId: 'P501', amountUSD: 4.63 }],
          `receiptAllocations sent: ${JSON.stringify(sent.data.receiptAllocations)}`);
        assert.deepEqual(sent.data.dueAllocations, [{ receiptId: 'U9', amountUSD: 0.37 }]);
        const amountChange = (sent.data.editHistory || []).flatMap(row => row.changes || [])
          .find(change => change.field === 'Amount (USD)');
        assert.equal(amountChange, undefined, `the save changed the ad amount: ${JSON.stringify(amountChange)}`);
      } else {
        await h.sandbox.handleModalSubmit();
        const stored = plain(h.state.ads.find(ad => ad.id === 'ad_mixed'));
        assert.equal(stored.amountUSD, 5, `local mode stored amountUSD ${stored.amountUSD}; notices ${JSON.stringify(h.notes)}`);
        assert.deepEqual(stored.receiptAllocations, [{ receiptId: 'P501', amountUSD: 4.63 }]);
      }
    }
  });

  await check("#1 Paid -> Won't Pay -> Not Paid -> In Shop also brings back the paid row", async () => {
    const h = harness();
    h.open(seedMixedShop(h.state));
    h.sandbox.setAdPaymentStatus('paid');
    h.sandbox.setAdPaymentStatus('wont_pay');
    h.sandbox.setAdPaymentStatus('not_paid');
    h.sandbox.setAdCollectionMethod('in_shop');
    assert.deepEqual(h.mergeRows(), [['P501', 4.63]], `paid row lost: ${JSON.stringify(h.state.tempMergeFunding)}`);
    assert.match(h.el('ad-due-summary').textContent, /budget: \$5\.00/);
  });

  await check('#1 a new ad built by "Use Paid + Unpaid" keeps its paid row and $5 target across a Paid detour', async () => {
    const h = harness();
    h.state.customers = [{ id: 'c1', name: 'Customer One' }];
    h.state.pages = [{ id: 'pg1', name: 'Page One', customerIds: ['c1'] }];
    h.state.receipts = [paidReceipt('P463', 'c1', 4.63), unpaidShopReceipt('U37', 'c1', 0.37)];
    h.state.ads = [];
    h.open(null, { customerId: 'c1', pageId: 'pg1' });
    h.state.tempAdFunding = { allocations: [{ receiptId: 'P463', amountUSD: 5 }] };
    h.sandbox.startAdMixedReceiptFunding();
    assert.deepEqual(h.mergeRows(), [['P463', 4.63]]);
    assert.equal(h.state.tempMixedReceiptTargetUSD, 5);
    assert.equal(h.el('ad-due-amount-to-use').value, '0.37');

    h.sandbox.setAdPaymentStatus('paid');
    h.sandbox.setAdPaymentStatus('not_paid');
    h.sandbox.setAdCollectionMethod('in_shop');
    // A new ad has no saved link: the user picks the unpaid receipt again.
    h.el('ad-temp-receipt-id').value = 'U37';
    h.sandbox.onAdTempReceiptChange('U37');
    assert.deepEqual(h.mergeRows(), [['P463', 4.63]], `paid row lost: ${JSON.stringify(h.state.tempMergeFunding)}`);
    assert.equal(h.state.tempMixedReceiptTargetUSD, 5, 'the intended $5 budget was lost');
    assert.equal(h.el('ad-due-amount-to-use').value, '0.37');
    const sent = await h.save();
    assert.equal(sent.action, 'create');
    assert.deepEqual(sent.data.receiptAllocations, [{ receiptId: 'P463', amountUSD: 4.63 }]);
    assert.deepEqual(sent.data.dueAllocations, [{ receiptId: 'U37', amountUSD: 0.37 }]);
  });

  await check("#1 an explicit 'Remove Paid Receipt Funds' stays removed across the Paid detour", async () => {
    const h = harness();
    h.open(seedMixedShop(h.state));
    h.sandbox.toggleMergePaidFunds();
    assert.deepEqual(h.mergeRows(), []);
    h.sandbox.setAdPaymentStatus('paid');
    h.sandbox.setAdPaymentStatus('not_paid');
    h.sandbox.setAdCollectionMethod('in_shop');
    assert.deepEqual(h.mergeRows(), [], 'the removed paid row came back');
    assert.equal(h.state.tempMergeFunding.enabled, false);
    assert.equal(h.hidden('ad-merged-paid-funds'), true);
    assert.match(h.el('ad-due-summary').textContent, /budget: \$0\.37/);
  });

  await check('#1 the set-aside rows never reach the next ad form (closeModal resets the merged funds)', async () => {
    const h = harness();
    h.open(seedMixedShop(h.state));
    h.sandbox.setAdPaymentStatus('paid');
    // Cancel, then New Ad for the same customer: open() leaves the merged
    // funds as closeModal / browser Back / logout do (null).
    h.open(null, { customerId: 'c1', pageId: 'pg1' });
    h.sandbox.setAdPaymentStatus('not_paid');
    h.sandbox.setAdCollectionMethod('in_shop');
    h.el('ad-temp-receipt-id').value = 'U9';
    h.sandbox.onAdTempReceiptChange('U9');
    assert.deepEqual(h.mergeRows(), [], `the previous ad's paid row leaked: ${JSON.stringify(h.state.tempMergeFunding)}`);
    assert.equal(h.state.tempMixedReceiptTargetUSD, null);
    assert.equal(h.hidden('ad-merged-paid-funds'), true);
  });

  await check('#1/#2 a customer change during the Paid detour drops the set-aside rows and closes the section', async () => {
    const h = harness();
    h.open(seedMixedShop(h.state, { secondCustomer: true }));
    assert.equal(h.hidden('ad-merged-paid-funds'), false);
    h.sandbox.setAdPaymentStatus('paid');
    h.sandbox.selectAdCustomer('c2');
    h.sandbox.setAdPaymentStatus('not_paid');
    h.sandbox.setAdCollectionMethod('in_shop');
    assert.deepEqual(h.mergeRows(), [], "the previous customer's paid row came back");
    assert.equal(h.state.tempMergeFunding.enabled, false);
    assert.equal(h.state.tempMixedReceiptTargetUSD, null);
    assert.equal(h.hidden('ad-merged-paid-funds'), true, 'merged section stayed open after the reset');
    assert.equal(h.el('ad-merge-text').textContent, 'Add Paid Receipt Funds');
  });

  // ===== src-main-67#2 =====
  await check('#2 a customer change closes the merged section and resets its toggle', async () => {
    const h = harness();
    seedTwoCustomerDriver(h.state);
    h.open(null, { customerId: 'c1', pageId: 'pg2' });
    h.sandbox.setAdPaymentStatus('not_paid');
    h.sandbox.setAdCollectionMethod('driver');
    assert.equal(h.el('ad-linked-receipt-id').value, 'D1r');
    h.sandbox.toggleMergePaidFunds();
    h.sandbox.addAdFundingAllocationForMerge();
    h.sandbox.updateAdMergeFundingReceipt(0, 'P1');
    h.sandbox.updateAdMergeFundingAmount(0, '10');
    assert.equal(h.hidden('ad-merged-paid-funds'), false);
    assert.equal(h.el('ad-merge-text').textContent, 'Remove Paid Receipt Funds');

    h.sandbox.selectAdCustomer('c2');
    assert.equal(h.el('ad-linked-receipt-id').value, 'D2r');
    assert.deepEqual(h.mergeRows(), []);
    assert.equal(h.hidden('ad-merged-paid-funds'), true, 'merged section stayed open after the reset');
    assert.equal(h.el('ad-merge-text').textContent, 'Add Paid Receipt Funds');
    assert.equal(h.el('ad-merge-icon').getAttribute('data-lucide'), 'plus-circle');
  });

  await check('#2 the Add/Remove toggle still opens, closes and clears the merged rows (English and Arabic)', async () => {
    for (const language of ['en', 'ar']) {
      const h = harness({ language });
      seedTwoCustomerDriver(h.state);
      h.open(null, { customerId: 'c1', pageId: 'pg2' });
      h.sandbox.setAdPaymentStatus('not_paid');
      h.sandbox.setAdCollectionMethod('driver');
      h.sandbox.toggleMergePaidFunds();
      assert.equal(h.state.tempMergeFunding.enabled, true);
      h.sandbox.addAdFundingAllocationForMerge();
      h.sandbox.updateAdMergeFundingReceipt(0, 'P1');
      h.sandbox.updateAdMergeFundingAmount(0, '10');
      assert.equal(h.hidden('ad-merged-paid-funds'), false);
      assert.equal(h.el('ad-merge-icon').getAttribute('data-lucide'), 'minus-circle');
      assert.equal(h.el('ad-merge-text').textContent, language === 'ar' ? 'إزالة أموال الوصولات المدفوعة' : 'Remove Paid Receipt Funds');
      assert.match(h.el('ad-merged-funding-list').innerHTML, /<option value="P1" selected>/);
      h.sandbox.toggleMergePaidFunds();
      assert.equal(h.state.tempMergeFunding.enabled, false);
      assert.deepEqual(h.mergeRows(), []);
      assert.equal(h.hidden('ad-merged-paid-funds'), true);
      assert.equal(h.el('ad-merge-icon').getAttribute('data-lucide'), 'plus-circle');
      assert.equal(h.el('ad-merge-text').textContent, language === 'ar' ? 'إضافة أموال وصولات مدفوعة' : 'Add Paid Receipt Funds');
      h.sandbox.toggleMergePaidFunds();
      assert.equal(h.hidden('ad-merged-paid-funds'), false);
      assert.deepEqual(h.mergeRows(), [], 'reopening brought cleared rows back');
    }
  });

  await check('#2 a row added to the merged list is saved (adding a row turns the merge on)', async () => {
    const h = harness();
    seedTwoCustomerDriver(h.state);
    h.open(null, { customerId: 'c1', pageId: 'pg2' });
    h.sandbox.setAdPaymentStatus('not_paid');
    h.sandbox.setAdCollectionMethod('driver');
    h.sandbox.toggleMergePaidFunds();
    h.sandbox.addAdFundingAllocationForMerge();
    h.sandbox.updateAdMergeFundingReceipt(0, 'P1');
    h.sandbox.updateAdMergeFundingAmount(0, '10');
    h.sandbox.selectAdCustomer('c2');
    // '+ Add Receipt' in the merged list, which stayed on screen after the reset.
    h.sandbox.addAdFundingAllocationForMerge();
    h.sandbox.updateAdMergeFundingReceipt(0, 'P2');
    h.sandbox.updateAdMergeFundingAmount(0, '10');
    assert.equal(h.state.tempMergeFunding.enabled, true, 'the added row sits in a disabled merge, which Save ignores');
    assert.equal(h.hidden('ad-merged-paid-funds'), false);
    assert.equal(h.el('ad-merge-text').textContent, 'Remove Paid Receipt Funds');
    h.el('ad-driver-budget-usd').value = '40';
    const sent = await h.save();
    assert.equal(sent.action, 'create');
    assert.equal(sent.data.customerId, 'c2');
    assert.deepEqual(sent.data.mergedPaidAllocations, [{ receiptId: 'P2', amountUSD: 10 }],
      `mergedPaidAllocations sent: ${JSON.stringify(sent.data.mergedPaidAllocations)}`);
  });

  // ===== src-main-67#3 =====
  const seedMergePicker = h => {
    h.state.customers = [{ id: 'c1', name: 'Customer One' }, { id: 'c9', name: 'Other' }];
    h.state.receipts = [
      // D5 paid in the office: Paid, final number S42, deliveryStatus still Office.
      paidReceipt('r_d5', 'c1', 50, { tempReceiptNo: 'D5', receiptType: 'DELIVERY_TEMP', serialNumber: 'S42', finalReceiptNo: 'S42', deliveryStatus: 'Office' }),
      // A legacy D# with no receiptType, delivered.
      paidReceipt('r_d6', 'c1', 20, { tempReceiptNo: 'D6', serialNumber: '77', finalReceiptNo: '77', deliveryStatus: 'Delivered' }),
      // A D# with no final number is not paid credit yet.
      paidReceipt('r_d7', 'c1', 20, { tempReceiptNo: 'D7', serialNumber: '', finalReceiptNo: '', deliveryStatus: 'Office' }),
      paidReceipt('r_600', 'c1', 30, { serialNumber: '600' }),
      unpaidShopReceipt('r_unpaid', 'c1', 10),
      paidReceipt('r_other', 'c9', 30, { serialNumber: '601' })
    ];
    h.state.ads = [];
  };
  const ids = list => plain(list.map(r => r.id)).sort();

  await check('#3 the merged picker offers a paid D# with a final number whose deliveryStatus is Office', async () => {
    const h = harness({ serverMode: false });
    seedMergePicker(h);
    const merge = ids(h.sandbox.getPaidReceiptsForMerge('c1'));
    assert.deepEqual(merge, ['r_600', 'r_d5', 'r_d6'], `merged picker offered ${JSON.stringify(merge)}`);
    assert.deepEqual(merge, ids(h.sandbox.getReceiptsForAd('c1')), 'merged picker and Paid picker disagree');
  });

  await check('#3 a merged row on that receipt renders selected, with its Available line', async () => {
    const h = harness({ serverMode: false });
    seedMergePicker(h);
    h.open(null, { customerId: 'c1' });
    h.state.tempMergeFunding = { enabled: true, allocations: [{ receiptId: 'r_d5', amountUSD: '20' }] };
    h.sandbox.renderAdMergedFundingList();
    const listHtml = h.el('ad-merged-funding-list').innerHTML;
    assert.match(listHtml, /<option value="r_d5" selected>/, 'the saved row shows "Select..." instead of its receipt');
    assert.match(listHtml, /Available: <span[^>]*>\$50\.00</, 'the saved row lost its "Available" line');
  });

  await check('#3 the merged picker still refuses unpaid, unnumbered D# and other customers\' receipts', async () => {
    const h = harness({ serverMode: false });
    seedMergePicker(h);
    const merge = ids(h.sandbox.getPaidReceiptsForMerge('c1'));
    for (const refused of ['r_d7', 'r_unpaid', 'r_other']) assert.ok(!merge.includes(refused), `${refused} was offered`);
    assert.deepEqual(plain(h.sandbox.getPaidReceiptsForMerge('')), []);
  });

  // ===== src-main-67#5 =====
  await check("#5 'Use Full Credit' on an In-Shop edit fills the receipt's full credit, not the old budget", async () => {
    const h = harness({ serverMode: false });
    h.state.customers = [{ id: 'c1', name: 'Customer One' }];
    h.state.pages = [{ id: 'pg1', name: 'Page One', customerIds: ['c1'] }];
    h.state.receipts = [unpaidShopReceipt('U100', 'c1', 100)];
    const ad = {
      id: 'ad_shop50', recordType: 'ad', customerId: 'c1', pageId: 'pg1', status: 'Active',
      paymentStatus: 'not_paid', collectionMethod: 'in_shop', amountUSD: 50, exchangeRate: 5,
      receiptId: 'U100', receiptAllocations: [], mergedPaidAllocations: [],
      dueAllocations: [{ receiptId: 'U100', amountUSD: 50 }], _lastModified: 3000
    };
    h.state.ads = [ad];
    h.open(ad);
    assert.equal(h.el('ad-due-amount-to-use').value, '50.00');
    assert.equal(Number(h.el('ad-due-amount-to-use').dataset.maxDue), 100);
    assert.equal(h.el('ad-driver-budget-usd').value, '50.00', 'fixture: the hidden Driver field holds the old amount');
    h.sandbox.useAllDueAmount();
    assert.equal(h.el('ad-due-amount-to-use').value, '100.00');
  });

  await check("#5 'Use Full Credit' on a new In-Shop ad ignores a budget typed in Driver mode", async () => {
    const h = harness({ serverMode: false });
    h.state.customers = [{ id: 'c1', name: 'Customer One' }];
    h.state.pages = [{ id: 'pg1', name: 'Page One', customerIds: ['c1'] }];
    h.state.receipts = [unpaidShopReceipt('U100', 'c1', 100)];
    h.state.ads = [];
    h.open(null, { customerId: 'c1', pageId: 'pg1' });
    h.sandbox.setAdPaymentStatus('not_paid');
    h.sandbox.setAdCollectionMethod('driver');
    h.el('ad-driver-budget-usd').value = '30';
    h.sandbox.setAdCollectionMethod('in_shop');
    h.el('ad-temp-receipt-id').value = 'U100';
    h.sandbox.onAdTempReceiptChange('U100');
    h.el('ad-due-amount-to-use').value = '';
    h.sandbox.onAdDueAmountChange();
    h.sandbox.useAllDueAmount();
    assert.equal(h.el('ad-due-amount-to-use').value, '100.00');
  });

  await check("#5 Driver mode keeps its budget cap ('Use Full Credit' = budget - merged)", async () => {
    const h = harness();
    seedTwoCustomerDriver(h.state);
    h.open(null, { customerId: 'c1', pageId: 'pg2' });
    h.sandbox.setAdPaymentStatus('not_paid');
    h.sandbox.setAdCollectionMethod('driver');
    h.el('ad-driver-budget-usd').value = '30';
    h.sandbox.toggleMergePaidFunds();
    h.sandbox.addAdFundingAllocationForMerge();
    h.sandbox.updateAdMergeFundingReceipt(0, 'P1');
    h.sandbox.updateAdMergeFundingAmount(0, '10');
    assert.equal(Number(h.el('ad-due-amount-to-use').dataset.maxDue), 40);
    h.sandbox.useAllDueAmount();
    assert.equal(h.el('ad-due-amount-to-use').value, '20.00');
  });

  // ===== src-main-67#6 =====
  await check('#6 the mixed In-Shop due status line is Arabic in the Arabic UI', async () => {
    const h = harness({ language: 'ar' });
    seedArabicMixed(h);
    assert.match(h.el('ad-due-available').textContent, /^المتاح: /);
    const f = v => h.sandbox.fmtUsd(v);

    h.sandbox.updateAdMergeFundingAmount(0, '4');
    assert.equal(h.el('ad-due-amount-to-use').value, '6.00');
    const growing = h.el('ad-due-available').textContent;
    assert.equal(growing, `المتاح: ${f(1)} • دين جديد: ${f(5)} • الإجمالي الجديد: ${f(6)}`, `status line was: ${growing}`);

    h.sandbox.updateAdMergeFundingAmount(0, '9.50');
    const covered = h.el('ad-due-available').textContent;
    assert.equal(covered, `المتاح: ${f(1)}`, `status line was: ${covered}`);
  });

  await check('#6 the same status line stays English in the English UI', async () => {
    const h = harness({ language: 'en' });
    seedArabicMixed(h);
    h.sandbox.updateAdMergeFundingAmount(0, '4');
    assert.equal(h.el('ad-due-available').textContent, 'Available: $1.00 • New debt: $5.00 • New total: $6.00');
    h.sandbox.updateAdMergeFundingAmount(0, '9.50');
    assert.equal(h.el('ad-due-available').textContent, 'Available: $1.00');
  });

  const failed = results.filter(result => !result.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  process.exit(failed.length ? 1 : 0);
})().catch(error => {
  console.error(error);
  process.exit(1);
});
