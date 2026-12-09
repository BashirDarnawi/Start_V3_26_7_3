/**
 * Round-4 regression checks for src/14-forms.js.
 *
 * Drives the REAL src/ functions on a small fake DOM (the ad modal's ids), the
 * same harness as r3-14_forms.test.js. Only the network edge is stubbed.
 *
 *  #1 Picking another page of the SAME customer keeps a Not Paid + In Shop ad's
 *     merged paid funds (receipt credit belongs to the customer, not the page),
 *     so Save stores the budget the form shows. A page that changes the
 *     customer still clears them.
 *  #2 The In-Shop budget line ("Paid + debt = budget") is redrawn when merged
 *     paid rows change and no paid + unpaid target is set, so it shows the
 *     budget Save stores.
 *
 * Run: node scripts/bughunt/r4-14_forms.test.js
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


const summaryText = h => h.el('ad-due-summary').textContent;

(async () => {
  console.log('r4 src/14-forms.js regression checks');

  // ===== #1 =====
  await check('#1 another page of the same customer keeps the merged paid funds, and Save stores the shown budget', async () => {
    const h = harness();
    const ad = seedMixedShop(h.state);
    h.state.pages.push({ id: 'pg2', name: 'Page Two', customerIds: ['c1'] });
    h.open(ad);
    assert.deepEqual(h.mergeRows(), [['P501', 4.63]], 'fixture: the saved paid share is merged');
    assert.equal(h.el('ad-due-amount-to-use').value, '0.37', 'fixture: the unpaid share is due');
    // The click handler's call: data-record-action="select-ad-page" -> selectAdPage(recordId).
    h.sandbox.selectAdPage('pg2');
    assert.equal(h.el('ad-page').value, 'pg2');
    assert.equal(h.el('ad-customer-id').value, 'c1');
    assert.equal(h.state.tempMergeFunding.enabled, true, 'the paid funds were turned off by a page change');
    assert.deepEqual(h.mergeRows(), [['P501', 4.63]]);
    assert.equal(h.el('ad-due-amount-to-use').value, '0.37');
    const sent = await h.save();
    assert.equal(sent.data.pageId, 'pg2');
    // The server derives the budget from these rows: $4.63 paid + $0.37 due = the $5.00 shown.
    assert.deepEqual(sent.data.receiptAllocations, [{ receiptId: 'P501', amountUSD: 4.63 }],
      `receiptAllocations sent: ${JSON.stringify(sent.data.receiptAllocations)}`);
    assert.deepEqual(sent.data.dueAllocations, [{ receiptId: 'U9', amountUSD: 0.37 }]);
  });

  await check('#1 a page whose customer is different still clears the merged paid funds', async () => {
    const h = harness();
    const ad = seedMixedShop(h.state);
    h.state.customers.push({ id: 'c2', name: 'Customer Two' });
    h.state.pages.push({ id: 'pg3', name: 'Page Three', customerIds: ['c2'] });
    h.open(ad);
    assert.deepEqual(h.mergeRows(), [['P501', 4.63]]);
    h.sandbox.selectAdPage('pg3');
    assert.equal(h.el('ad-customer-id').value, 'c2');
    assert.equal(h.state.tempMergeFunding.enabled, false);
    assert.deepEqual(h.mergeRows(), []);
  });

  // ===== #2 =====
  await check('#2 adding paid receipt funds with no mixed target redraws the In-Shop budget line', async () => {
    const h = harness();
    h.state.customers = [{ id: 'c1', name: 'Customer One' }];
    h.state.pages = [{ id: 'pg1', name: 'Page One', customerIds: ['c1'] }];
    h.state.receipts = [paidReceipt('P1', 'c1', 100), unpaidShopReceipt('U50', 'c1', 50)];
    h.state.ads = [];
    h.open(null, { customerId: 'c1', pageId: 'pg1' });
    h.sandbox.setAdPaymentStatus('not_paid');
    h.sandbox.setAdCollectionMethod('in_shop');
    h.el('ad-temp-receipt-id').value = 'U50';
    h.sandbox.onAdTempReceiptChange('U50');
    assert.equal(h.state.tempMixedReceiptTargetUSD, null, 'fixture: no paid + unpaid target');
    assert.equal(h.el('ad-due-amount-to-use').value, '50.00');
    assert.match(summaryText(h), /Paid: \$0\.00 \+ debt: \$50\.00 = budget: \$50\.00/);
    h.sandbox.addAdFundingAllocationForMerge();
    h.sandbox.updateAdMergeFundingReceipt(0, 'P1');
    h.sandbox.updateAdMergeFundingAmount(0, '20');
    assert.match(summaryText(h), /Paid: \$20\.00 \+ debt: \$50\.00 = budget: \$70\.00/, summaryText(h));
    const sent = await h.save();
    // The server derives the budget from the rows sent: $20 paid + $50 due = the $70 shown.
    assert.deepEqual(sent.data.receiptAllocations, [{ receiptId: 'P1', amountUSD: 20 }],
      `receiptAllocations sent: ${JSON.stringify(sent.data.receiptAllocations)}`);
    assert.deepEqual(sent.data.dueAllocations, [{ receiptId: 'U50', amountUSD: 50 }],
      `dueAllocations sent: ${JSON.stringify(sent.data.dueAllocations)}`);
    // Removing the row brings the line back too.
    h.sandbox.removeAdMergeFundingAllocation(0);
    assert.match(summaryText(h), /Paid: \$0\.00 \+ debt: \$50\.00 = budget: \$50\.00/, summaryText(h));
  });

  await check('#2 turning off a saved mixed ad\'s paid funds redraws the budget line (Arabic too)', async () => {
    for (const language of ['en', 'ar']) {
      const h = harness({ language });
      h.open(seedMixedShop(h.state));
      assert.equal(h.state.tempMixedReceiptTargetUSD, null, 'fixture: an edit opens with no target');
      h.sandbox.updateAdDueSummary();
      assert.match(summaryText(h), /\$4\.63.*\$0\.37.*\$5\.00/);
      h.sandbox.toggleMergePaidFunds();
      assert.equal(h.state.tempMergeFunding.enabled, false);
      assert.equal(h.el('ad-due-amount-to-use').value, '0.37', 'with no target the due amount is left as typed');
      assert.match(summaryText(h), /\$0\.00.*\$0\.37.*\$0\.37/, `${language}: ${summaryText(h)}`);
      assert.doesNotMatch(summaryText(h), /\$5\.00/);
    }
  });

  const failed = results.filter(r => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  if (failed.length) process.exit(1);
})();
