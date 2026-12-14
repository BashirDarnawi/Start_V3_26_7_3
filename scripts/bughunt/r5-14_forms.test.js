/**
 * Round-5 regression checks for src/14-forms.js.
 *
 * Drives the REAL src/ functions (scripts/helpers/load-browser-source.js) on small fake DOMs: the
 * receipt form's save, the new-receipt customer warning, the auto-number generator, the ad modal's
 * funding helpers and the money box. Only the network edge is stubbed.
 *
 *  #45 Edit Receipt keeps a Paid receipt's money when its untouched row has no Rate 2 (left by the
 *      old split editor) and sends that row back exactly as stored, so the next edit keeps it too.
 *  #46 The new-receipt warning shows what the customer still owes (net of company money and of cash
 *      a driver already collected), with the receipt's own LYD figure.
 *  #47 Escape on the warning takes "choose another customer" wherever the focus is: the receipt form
 *      under it stays open.
 *  #48 A delivered (D#) receipt's paper number never advances the S auto-number series.
 *  #49 An untouched Not Paid In-Shop receipt that the server grew or released keeps its stored debt.
 *  #50 A legacy delivered, still unpaid receipt measures the committed floor against the debt it keeps.
 *  #51 Relinking a stopped or company-covered In-Shop ad targets the budget the customer funds.
 *  #52 A merged paid row with no receipt counts nowhere (Save drops it).
 *  #53 "Use Full Credit" on a Driver ad leaves room for the company money already on it.
 *  #54 A value pasted over a comma-typed amount is never joined into thousands.
 *
 * Run: node scripts/bughunt/r5-14_forms.test.js
 */
const assert = require('node:assert/strict');
const vm = require('node:vm');
const loadBrowserSource = require('../helpers/load-browser-source.js');

// Values built inside the vm sandbox carry the sandbox realm's prototypes: compare plain JSON copies.
const plain = value => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));
// Money pieces carry bidi isolates; the checks read the text without them.
const text = value => String(value).replace(/[⁦-⁩]/g, '').replace(/<[^>]*>/g, '');
const plainEscape = value => (value === null || value === undefined ? '' : String(value)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;'));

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

// ---------- fake DOM ----------
function makeElement(id = '', tag = 'div', hidden = false) {
  const classes = new Set(hidden ? ['hidden'] : []);
  const attrs = new Map();
  let txt = '';
  let html = '';
  let value = '';
  let options = [];
  const isSelect = tag === 'select';
  const syncSelectFromHtml = () => {
    options = [...html.matchAll(/<option\b([^>]*)>/g)].map(match => ({
      value: (match[1].match(/value="([^"]*)"/) || [])[1] ?? '',
      selected: /\sselected\b/.test(match[1])
    }));
    const picked = options.find(option => option.selected) || options[0];
    value = picked ? picked.value : '';
  };
  const el = {
    id, tagName: tag.toUpperCase(), className: '', style: {}, dataset: {}, disabled: false, readOnly: false, checked: false,
    isConnected: true, listeners: [],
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
    removeAttribute: key => attrs.delete(key),
    closest: () => null,
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener(type, fn, capture) { el.listeners.push({ type, fn, capture: !!capture }); },
    removeEventListener() {}, appendChild() {}, remove() { el.isConnected = false; },
    focus() {}, scrollIntoView() {}, getBoundingClientRect: () => ({ top: 0 }), scrollBy() {}, setSelectionRange() {}
  };
  Object.defineProperty(el, 'textContent', {
    get: () => txt,
    set: v => {
      txt = String(v);
      html = txt.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    }
  });
  Object.defineProperty(el, 'innerHTML', {
    get: () => html,
    set: v => {
      html = String(v);
      txt = html.replace(/<[^>]*>/g, '');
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

// ---------- receipt form (Edit Receipt, its real open values and save) ----------
// The rows exactly as the template renders them for these stored rows (renderReceiptFinancials).
function renderedRows(sandbox, filled) {
  const html = sandbox.renderReceiptFinancials(filled, filled, []);
  const all = re => [...html.matchAll(re)].map(m => m[1]);
  const selects = [...html.matchAll(/<select class="payment-method[^"]*"[^>]*>([\s\S]*?)<\/select>/g)].map(m => m[1]);
  const methods = selects.map(body => ((/<option value="([^"]*)" selected>/.exec(body) || /<option value="([^"]*)"/.exec(body)) || [])[1]);
  const amounts = all(/class="payment-amount[^"]*" value="([^"]*)"/g);
  const rate1 = all(/class="payment-rate1[^"]*" value="([^"]*)"/g);
  const rate2 = all(/class="payment-rate2[^"]*" value="([^"]*)"/g);
  const types = all(/class="collection-type" value="([^"]*)"/g);
  return methods.map((method, i) => ({ method, amount: amounts[i], rate1: rate1[i], rate2: rate2[i], collectionType: types[i] }));
}

function receiptForm({ stored, receipts = [stored], ads = [], fields = {}, edit = rows => rows, defaultRate = 7 }) {
  const fixture = loadBrowserSource();
  const { sandbox, state, run } = fixture;
  run('Security').escapeHtml = plainEscape;
  state.serverMode = true;
  state.defaultExchangeRate = defaultRate;
  state.currentUser = { id: 'admin', role: 'Admin', permissions: {}, name: 'Office Admin' };
  state.users = [state.currentUser, { id: 'drv1', role: 'Delivery', name: 'Driver', permissions: {} }];
  state.customers = [{ id: 'c1', name: 'Customer One', platform: 'Facebook', phones: ['0912345678', '0923456789'] }];
  state.receipts = receipts.map(r => JSON.parse(JSON.stringify(r)));
  state.ads = ads.map(a => JSON.parse(JSON.stringify(a)));
  state.activeModal = 'receipt';
  state.modalData = state.receipts.find(r => r.id === stored.id);
  // The modal's open path (src/15-modals.js): remember the rows, render them, then the user's edits.
  const filled = sandbox._fillReceiptFormRows(state.modalData);
  const rows = edit(renderedRows(sandbox, filled));
  const els = new Map(Object.entries({
    'receipt-editing-id': stored.id, 'receipt-customer-id': 'c1', 'receipt-phone-search': '0912345678',
    'receipt-status': 'Paid', 'paid-collection-value': 'office', 'notpaid-collection-value': 'office',
    'receipt-serial': '', 'receipt-quoted-delivery-fee': '0', ...fields
  }).map(([id, value]) => { const el = makeElement(id, 'input'); el.value = value; return [id, el]; }));
  sandbox.document.getElementById = id => els.get(id) || els.set(id, makeElement(id, 'input')).get(id);
  const rowEls = rows.map(r => {
    const row = makeElement('');
    const cells = { '.payment-method': r.method, '.payment-amount': r.amount, '.payment-rate1': r.rate1, '.payment-rate2': r.rate2,
      '.collection-type': r.collectionType || 'office', '.payment-r1-display': '', '.payment-r2-display': '' };
    for (const sel of Object.keys(cells)) {
      const cell = makeElement('', 'input');
      cell.value = cells[sel];
      cell.closest = () => row;
      cells[sel] = cell;
    }
    row.querySelector = sel => cells[sel] || null;
    return row;
  });
  sandbox.document.querySelectorAll = sel => (sel === '.payment-split-item' ? rowEls : []);
  sandbox.document.querySelector = () => null;
  const notes = [];
  sandbox.showNotification = (title, message, type) => notes.push({ title, message, type });
  const saved = [];
  sandbox.updateRecord = async (array, id, record) => { saved.push(plain(record)); return true; };
  sandbox.requireReceiptCustomerRiskAcknowledgement = () => false;
  sandbox.addLog = () => {};
  sandbox.clearUrlParams = () => {};
  const save = async () => {
    await run('_saveReceiptFromModalInner()');
    return saved[saved.length - 1];
  };
  return { ...fixture, rows, notes, saved, save, describe: () => JSON.stringify(notes.map(n => `${n.type}: ${n.title} - ${n.message}`)) };
}
const historyFields = patch => (patch.editHistory || []).slice(-1).flatMap(event => event.changes.map(change => change.field));

// ---------- ad modal (the harness of r4-14_forms.test.js) ----------
function buildAdFormDom({ paymentStatus, collectionMethod, customerId, linkedReceiptId, pageId, driverBudget }) {
  const dom = new Map();
  const add = (id, { tag = 'div', hidden = false, value, text: t } = {}) => {
    const el = makeElement(id, tag, hidden);
    if (value !== undefined) el.value = value;
    if (t !== undefined) el.textContent = t;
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

function adHarness() {
  const { sandbox, state, run } = loadBrowserSource();
  state.serverMode = true;
  state.language = 'en';
  state.defaultExchangeRate = 5;
  state.currentUser = { id: 'admin', name: 'Admin', role: 'Admin', permissions: {} };
  state.users = [state.currentUser, { id: 'drv1', name: 'Driver', role: 'Delivery', permissions: {} }];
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
    // The ad modal's open path (the template + its init in src/15-modals.js).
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
    pick(receiptId) {
      h.el('ad-temp-receipt-id').value = receiptId;
      assert.equal(h.el('ad-temp-receipt-id').value, receiptId, `fixture: #${receiptId} is offered`);
      sandbox.onAdTempReceiptChange(receiptId);
    },
    save: async () => {
      const before = saved.length;
      await sandbox.handleModalSubmit();
      const errors = notes.filter(note => note.type === 'error' || note.type === 'warning');
      assert.equal(saved.length, before + 1, `Save did not reach the server; notices: ${JSON.stringify(errors)}`);
      return plain(saved[saved.length - 1]);
    }
  };
  return h;
}
const unpaidShopReceipt = (id, customerId, amountUSD, extra = {}) => ({
  id, recordType: 'receipt', customerId, amountUSD, amountLocal: amountUSD * 5,
  debtAmountUSD: amountUSD, debtAmountLocal: amountUSD * 5, exchangeRate: 5,
  status: 'Not Paid', isPaid: false, deliveryStatus: 'Office', serialNumber: '', finalReceiptNo: '',
  statusDetail: { notPaidCollection: 'office' }, payments: [], transfers: [],
  _lastModified: 1000, createdAt: '2026-10-02T00:00:00.000Z', ...extra
});
const pendingDeliveryReceipt = (id, customerId, amountUSD, extra = {}) => ({
  id, recordType: 'receipt', customerId, amountUSD, amountLocal: amountUSD * 5,
  debtAmountUSD: amountUSD, debtAmountLocal: amountUSD * 5, exchangeRate: 5,
  status: 'Not Paid', isPaid: false, deliveryStatus: 'Needs Delivery', tempReceiptNo: 'D1', receiptType: 'DELIVERY_TEMP',
  serialNumber: '', finalReceiptNo: '', deliveryPersonId: 'drv1',
  statusDetail: { notPaidCollection: 'delivery' }, payments: [], transfers: [],
  plannedPayments: [{ method: 'Cash (LYD)', amount: amountUSD * 5, rate: 1, rate2: 5, collectionType: 'delivery', deliveryPersonId: 'drv1' }],
  _lastModified: 1000, createdAt: '2026-10-02T00:00:00.000Z', ...extra
});
function seedCustomer(state, receipts, ads = []) {
  state.customers = [{ id: 'c1', name: 'Customer One' }];
  state.pages = [{ id: 'pg1', name: 'Page One', customerIds: ['c1'] }];
  state.receipts = receipts;
  state.ads = ads;
}
const adBase = extra => ({
  recordType: 'ad', customerId: 'c1', pageId: 'pg1', paymentStatus: 'not_paid', isPaid: false,
  startDate: '2026-11-01T00:00:00.000Z', endDate: '2026-11-08T00:00:00.000Z', _lastModified: 2000,
  receiptAllocations: [], mergedPaidAllocations: [], ...extra
});

// ---------- document key listeners (registered at load: recorded here) ----------
function loadWithDocumentListeners() {
  const listeners = [];
  const original = vm.runInContext;
  vm.runInContext = function (code, context, options) {
    if (context && context.document && !context.__keysRecorded) {
      context.__keysRecorded = true;
      context.document.addEventListener = (type, fn, capture) => listeners.push({ type, fn, capture: !!(capture && (capture === true || capture.capture)) });
    }
    return original.call(this, code, context, options);
  };
  try {
    return { ...loadBrowserSource(), listeners };
  } finally {
    vm.runInContext = original;
  }
}
// A keydown reaching the document: its capture listeners in order, then (unless stopped) its bubbling ones.
function pressKey(listeners, init) {
  let stopped = false;
  const event = { ...init, target: init.target, defaultPrevented: false,
    preventDefault() { event.defaultPrevented = true; }, stopPropagation() { stopped = true; }, stopImmediatePropagation() { stopped = true; } };
  for (const phase of [true, false]) {
    for (const listener of listeners.filter(l => l.type === 'keydown' && l.capture === phase)) {
      if (stopped) return event;
      listener.fn(event);
    }
  }
  return event;
}

(async () => {
  console.log('r5 src/14-forms.js regression checks');

  // ===== #45 =====
  // An office Paid receipt last saved by the pre-July-2026 split editor: its row has no Rate 2.
  const legacySplitReceipt = () => ({
    id: 'r45', recordType: 'receipt', customerId: 'c1', createdBy: 'admin', _lastModified: 5,
    status: 'Paid', isPaid: true, deliveryStatus: 'Office', isReceivedInOffice: true,
    statusDetail: { paidCollection: 'office' }, serialNumber: '12345', finalReceiptNo: '12345', tempReceiptNo: '', receiptType: '',
    amountUSD: 30, amountLocal: 300, exchangeRate: 10, paymentMethod: 'Cash (LYD)', phoneNumber: '0912345678',
    collectionDate: '2026-06-01T10:00:00.000Z', createdAt: '2026-06-01T10:00:00.000Z', transfers: [],
    payments: [{ method: 'Cash (LYD)', amount: 300, rate: 1 }]
  });
  const paidFields = serial => ({ 'receipt-status': 'Paid', 'paid-collection-value': 'office', 'receipt-serial': serial, 'receipt-phone-search': '0923456789' });

  await check('#45 a phone-only edit keeps the money of a Paid receipt whose row has no Rate 2, and its row as stored', async () => {
    const stored = legacySplitReceipt();
    const form = receiptForm({ stored, fields: paidFields('12345') });
    assert.equal(form.rows[0].rate2, '7', 'fixture: the form fills the missing Rate 2 with the market rate');
    const patch = await form.save();
    assert.ok(patch, `not saved: ${form.describe()}`);
    assert.deepEqual([patch.amountUSD, patch.amountLocal, patch.exchangeRate], [30, 300, 10], 'before: re-priced at the market rate as 42.87 / 300 / 7');
    assert.deepEqual(patch.payments, stored.payments, 'before: the row went back with the market Rate 2');
    assert.deepEqual(historyFields(patch), ['Phone Number']);
    // The next phone-only edit, with the market rate moved again, still keeps the money.
    const second = receiptForm({ stored: { ...stored, ...patch }, fields: { ...paidFields('12345'), 'receipt-phone-search': '0912345678' }, defaultRate: 6 });
    const again = await second.save();
    assert.ok(again, `not saved: ${second.describe()}`);
    assert.deepEqual([again.amountUSD, again.amountLocal, again.exchangeRate], [30, 300, 10], 'before: the second edit re-priced the row at 6');
    assert.deepEqual(again.payments, stored.payments);
  });

  await check('#45 a Bank Transfer (LYD) row stored with Rate 1 = 7 and no Rate 2 keeps $1000 / 0 LYD / 7', async () => {
    const stored = { ...legacySplitReceipt(), amountUSD: 1000, amountLocal: 0, exchangeRate: 7, paymentMethod: 'Bank Transfer (LYD)',
      serialNumber: 'B5', finalReceiptNo: 'B5', payments: [{ method: 'Bank Transfer (LYD)', amount: 7000, rate: 7 }] };
    const form = receiptForm({ stored, fields: paidFields('B5'), defaultRate: 6.9 });
    const patch = await form.save();
    assert.ok(patch, `not saved: ${form.describe()}`);
    assert.deepEqual([patch.amountUSD, patch.amountLocal, patch.exchangeRate], [1000, 0, 7], 'before: 1014.51 / 49000 / 6.9');
    assert.deepEqual(patch.payments, stored.payments);
  });

  await check('#45 (guard) a Rate 2 the office really types is an edit: the money follows it', async () => {
    const stored = legacySplitReceipt();
    const form = receiptForm({ stored, fields: paidFields('12345'), edit: rows => rows.map(r => ({ ...r, rate2: '12' })) });
    const patch = await form.save();
    assert.ok(patch, `not saved: ${form.describe()}`);
    assert.deepEqual([patch.amountUSD, patch.exchangeRate, patch.payments[0].rate2], [25, 12, 12]);
  });

  // ===== #46 =====
  function riskFixture(receipts, ads = []) {
    const fixture = loadBrowserSource();
    const { state } = fixture;
    fixture.run('Security').escapeHtml = plainEscape;
    state.defaultExchangeRate = 7;
    state.customers = [{ id: 'c1', name: 'Risk Customer', platform: 'Facebook', phones: ['0910000000'] }];
    state.receipts = receipts.map(r => ({ recordType: 'receipt', customerId: 'c1', transfers: [], createdAt: '2026-11-01T00:00:00Z', ...r }));
    state.ads = ads;
    return fixture;
  }
  const notices = receipts => Object.fromEntries(riskFixture(receipts).sandbox.getReceiptCustomerRiskNotices('c1').map(n => [n.receipt.id, n.cents]));
  const shopDebt = { status: 'Not Paid', isPaid: false, deliveryStatus: 'Office', statusDetail: { notPaidCollection: 'office' }, amountUSD: 100, amountLocal: 700, exchangeRate: 7 };
  const delivery = { status: 'Not Paid', isPaid: false, statusDetail: { notPaidCollection: 'delivery' } };

  await check('#46 a debt the company covered in full raises no warning; a partly covered one warns the rest', async () => {
    assert.deepEqual(notices([{ id: 'full', ...shopDebt, companyCoveredUSD: 100, customerOutstandingUSD: 0 }]), {}, 'before: "Still unpaid $100.00"');
    assert.deepEqual(notices([{ id: 'part', ...shopDebt, companyCoveredUSD: 60, customerOutstandingUSD: 40 }]), { part: 4000 }, 'before: $100.00');
    assert.deepEqual(notices([{ id: 'nofield', ...shopDebt, companyCoveredUSD: 60 }]), { nofield: 4000 }, 'covered with no stored outstanding');
  });

  await check('#46 an underpaid delivery warns what the customer still owes, not its whole debt', async () => {
    assert.deepEqual(notices([{ id: 'under', ...delivery, deliveryStatus: 'Delivered', deliveredAt: '2026-11-02T00:00:00Z', amountUSD: 30, amountLocal: 300,
      debtAmountUSD: 50, debtAmountLocal: 500, exchangeRate: 10, customerOutstandingUSD: 20 }]), { under: 2000 }, 'before: $50.00');
  });

  await check('#46 a debt row shows the receipt\'s own LYD (500 LYD on the 0.001 placeholder rate, 70 LYD on a Libyana plan)', async () => {
    const { sandbox, state } = riskFixture([
      { id: 'sen', ...delivery, deliveryStatus: 'Needs Delivery', amountUSD: 71.43, amountLocal: 500, exchangeRate: 0.001 },
      { id: 'lib', ...delivery, deliveryStatus: 'Needs Delivery', amountUSD: 14.3, amountLocal: 70, debtAmountUSD: 14.3, debtAmountLocal: 70, exchangeRate: 7 }
    ]);
    const list = sandbox.getReceiptCustomerRiskNotices('c1');
    const html = text(sandbox._receiptCustomerRiskSectionHtml('debt', list, false));
    assert.match(html, /\$71\.43 • 500\.00 LYD/, `before: $71.43 • 0.07 LYD - ${html}`);
    assert.match(html, /\$14\.30 • 70\.00 LYD/, `before: $14.30 • 100.10 LYD - ${html}`);
    // Arabic too.
    state.language = 'ar';
    const ar = text(sandbox._receiptCustomerRiskSectionHtml('debt', list, true));
    assert.ok(ar.includes('500.00 د.ل') && ar.includes('70.00 د.ل') && !ar.includes('0.07'), ar);
  });

  await check('#46 (guard) a plain debt and a zero-value driver receipt with a linked ad still warn', async () => {
    assert.deepEqual(notices([{ id: 'plain', ...shopDebt }]), { plain: 10000 });
    const { sandbox } = riskFixture([{ id: 'zero', ...delivery, deliveryStatus: 'Needs Delivery', amountUSD: 0, amountLocal: 0, exchangeRate: 7 }],
      [{ id: 'ad1', customerId: 'c1', amountUSD: 20, paymentStatus: 'not_paid', collectionMethod: 'driver', linkedDeliveryReceiptId: 'zero' }]);
    assert.deepEqual(Object.fromEntries(sandbox.getReceiptCustomerRiskNotices('c1').map(n => [n.receipt.id, n.cents])), { zero: 2000 });
  });

  // ===== #47 =====
  await check('#47 Escape with the focus outside the warning takes "choose another customer" and keeps the receipt form', async () => {
    const fixture = loadWithDocumentListeners();
    const { sandbox, state, run, listeners } = fixture;
    run('Security').escapeHtml = plainEscape;
    state.language = 'en';
    state.activeModal = 'receipt';
    state.customers = [{ id: 'c1', name: 'Risk Customer', platform: 'Facebook', phones: ['0912345678'] }];
    state.receipts = [{ id: 'd1', recordType: 'receipt', customerId: 'c1', serialNumber: '', tempReceiptNo: 'D9', status: 'Not Paid', isPaid: false,
      statusDetail: { notPaidCollection: 'office' }, deliveryStatus: 'Office', amountUSD: 20, amountLocal: 140, exchangeRate: 7, payments: [], transfers: [] }];
    state.ads = [];
    const dom = new Map();
    for (const [id, value] of Object.entries({ 'app-modal': '', 'receipt-editing-id': '', 'receipt-customer-id': 'c1', 'receipt-customer-name': 'Risk Customer', 'receipt-phone-search': '0912345678' })) {
      const el = makeElement(id, 'input');
      el.value = value;
      dom.set(id, el);
    }
    sandbox.document.getElementById = id => dom.get(id) || null;
    sandbox.document.createElement = tag => makeElement('', tag);
    sandbox.document.body.appendChild = el => { el.isConnected = true; el.remove = () => { dom.delete(el.id); el.isConnected = false; }; dom.set(el.id, el); };
    let closed = 0;
    let palette = 0;
    sandbox.closeModal = () => { closed += 1; };
    sandbox.toggleCommandPalette = () => { palette += 1; };
    assert.equal(sandbox.showReceiptCustomerRiskWarning('c1'), true, 'fixture: the warning opens');
    assert.ok(dom.has('receipt-customer-risk-warning'));
    // A click on the backdrop left the focus on the page: Ctrl+K opens nothing behind the warning.
    const body = sandbox.document.body;
    pressKey(listeners, { key: 'k', ctrlKey: true, target: body });
    assert.equal(palette, 0, 'before: the command palette opened behind the warning');
    assert.ok(dom.has('receipt-customer-risk-warning'));
    const escape = pressKey(listeners, { key: 'Escape', target: body });
    assert.equal(closed, 0, 'before: the document Escape closed the receipt form under the warning (everything typed was lost)');
    assert.ok(escape.defaultPrevented);
    assert.ok(!dom.has('receipt-customer-risk-warning'), 'the warning is closed');
    assert.deepEqual([dom.get('receipt-customer-id').value, dom.get('receipt-phone-search').value], ['', ''], 'the risky customer is cleared');
    // With the warning gone, Escape is the form's again.
    pressKey(listeners, { key: 'Escape', target: body });
    assert.equal(closed, 1, 'Escape with no warning still reaches the form');
  });

  await check('#47 (guard) a question box opened above the warning keeps its own Escape', async () => {
    const { sandbox, listeners } = loadWithDocumentListeners();
    const dom = new Map([['receipt-customer-risk-warning', makeElement('receipt-customer-risk-warning')], ['app-ask', makeElement('app-ask')]]);
    sandbox.document.getElementById = id => dom.get(id) || null;
    let canceled = 0;
    sandbox.cancelReceiptCustomerRiskWarning = () => { canceled += 1; };
    sandbox.closeModal = () => {};
    const event = pressKey(listeners.filter(l => l.capture), { key: 'Escape', target: sandbox.document.body });
    assert.equal(canceled, 0);
    assert.equal(event.defaultPrevented, false);
  });

  // ===== #48 =====
  await check('#48 a delivered receipt paid in Libyana credit keeps its paper number out of the S series', async () => {
    const { sandbox, state } = loadBrowserSource();
    const office = (id, serialNumber, method, extra = {}) => ({ id, recordType: 'receipt', customerId: 'c1', status: 'Paid', isPaid: true,
      deliveryStatus: 'Office', serialNumber, paymentMethod: method, payments: [{ method, amount: 100, rate: 0.7, rate2: 7 }], ...extra });
    state.receipts = [
      office('s43', 'S43', 'Libyana'),
      office('d7', '45873', 'Libyana', { deliveryStatus: 'Delivered', tempReceiptNo: 'D7', receiptType: 'DELIVERY_TEMP' }),
      office('old', '23456', 'Madar', { deliveryStatus: 'Delivered' })
    ];
    assert.equal(sandbox.getNextAutoSerialNumber('Libyana'), 'S44', 'before: S45874');
    assert.equal(sandbox.getNextAutoSerialNumber('LTT'), 'S44');
    // A real legacy S number (an office receipt numbered before the prefix existed) still counts.
    state.receipts.push(office('legacy', '50', 'LTT'));
    assert.equal(sandbox.getNextAutoSerialNumber('Madar'), 'S51');
  });

  // ===== #49 =====
  // Server mode: R was saved with a plan of 970 LYD at 9.7 = $100; a Not Paid In-Shop ad grew it to $150
  // (the server rewrites the amount and debt fields, never plannedPayments).
  const grownShopReceipt = (extra = {}) => ({
    id: 'r49', recordType: 'receipt', customerId: 'c1', createdBy: 'admin', _lastModified: 7,
    status: 'Not Paid', isPaid: false, deliveryStatus: 'Office', isReceivedInOffice: false,
    statusDetail: { notPaidCollection: 'office', paidCollection: 'office' }, serialNumber: '', finalReceiptNo: '', tempReceiptNo: '', receiptType: '',
    amountUSD: 150, amountLocal: 1455, debtAmountUSD: 150, debtAmountLocal: 1455, exchangeRate: 9.7, paymentMethod: 'Cash (LYD)',
    phoneNumber: '0912345678', createdAt: '2026-10-01T10:00:00.000Z', transfers: [], payments: [],
    plannedPayments: [{ method: 'Cash (LYD)', amount: 970, rate: 1, rate2: 9.7, collectionType: 'office', deliveryPersonId: '' }],
    ...extra
  });
  const shopAd = usedUSD => ({ id: 'a49', recordType: 'ad', customerId: 'c1', status: 'Active', amountUSD: usedUSD, exchangeRate: 9.7,
    paymentStatus: 'not_paid', isPaid: false, collectionMethod: 'in_shop', receiptId: 'r49', receiptAllocations: [],
    dueAllocations: [{ receiptId: 'r49', amountUSD: usedUSD }] });
  const notPaidShopFields = { 'receipt-status': 'Not Paid', 'notpaid-collection-value': 'office', 'receipt-phone-search': '0923456789' };

  await check('#49 a phone-only edit of an ad-grown unpaid In-Shop receipt saves and keeps its $150 debt', async () => {
    const stored = grownShopReceipt();
    const form = receiptForm({ stored, ads: [shopAd(150)], fields: notPaidShopFields });
    const patch = await form.save();
    assert.ok(patch, `before: refused - ${form.describe()}`);
    assert.deepEqual([patch.amountUSD, patch.amountLocal, patch.exchangeRate], [150, 1455, 9.7]);
    assert.ok(!historyFields(patch).some(field => /Amount|Exchange/.test(field)), JSON.stringify(historyFields(patch)));
  });

  await check('#49 after a release, an untouched edit never raises the customer\'s debt again', async () => {
    // Staff once raised R to $170 through the form (rows 1649 LYD); a stop then released it to $120.
    const stored = grownShopReceipt({ amountUSD: 120, amountLocal: 1164, debtAmountUSD: 120, debtAmountLocal: 1164,
      plannedPayments: [{ method: 'Cash (LYD)', amount: 1649, rate: 1, rate2: 9.7, collectionType: 'office', deliveryPersonId: '' }] });
    const form = receiptForm({ stored, ads: [shopAd(40)], fields: notPaidShopFields });
    const patch = await form.save();
    assert.ok(patch, form.describe());
    assert.deepEqual([patch.amountUSD, patch.amountLocal], [120, 1164], 'before: 170 / 1649 (the released $50 came back as a staff raise)');
  });

  await check('#49 (guard) a plan the office really retypes is an edit: the debt follows it', async () => {
    const stored = grownShopReceipt();
    const form = receiptForm({ stored, ads: [shopAd(150)], fields: notPaidShopFields, edit: rows => rows.map(r => ({ ...r, amount: '1649' })) });
    const patch = await form.save();
    assert.ok(patch, form.describe());
    assert.deepEqual([patch.amountUSD, patch.amountLocal, patch.plannedPayments[0].amount], [170, 1649, 1649]);
  });

  // ===== #50 =====
  // An older D# receipt (no plannedPayments): debt 500 LYD = $50; the driver's underpaid completion
  // left the collected 300 LYD row. A Not Paid Driver ad holds $45 of its due credit.
  const legacyDelivered = () => ({
    id: 'r50', recordType: 'receipt', customerId: 'c1', createdBy: 'admin', _lastModified: 9,
    status: 'Not Paid', isPaid: false, deliveryStatus: 'Delivered', deliveredAt: '2026-07-02T10:00:00.000Z', deliveryPersonId: 'drv1',
    isReceivedInOffice: false, tempReceiptNo: 'D5', serialNumber: '12345', finalReceiptNo: '12345', receiptType: 'DELIVERY_TEMP',
    statusDetail: { notPaidCollection: 'delivery', paidCollection: 'delivery' }, deliveryPlaceName: 'Hay Andalus', quotedDeliveryFee: 10,
    amountUSD: 30, amountLocal: 300, exchangeRate: 10, debtAmountUSD: 50, debtAmountLocal: 500, customerOutstandingUSD: 20,
    paymentResult: 'UNDERPAID', amountCollectedFromCustomer: 300, remainingDue: 200,
    phoneNumber: '0912345678', createdAt: '2026-07-01T10:00:00.000Z', transfers: [],
    payments: [{ method: 'Cash (LYD)', amount: 300, rate: 1, rate2: 10, collectionType: 'delivery', deliveryPersonId: 'drv1' }]
  });
  const driverAd50 = { id: 'a50', recordType: 'ad', customerId: 'c1', status: 'Active', amountUSD: 45, exchangeRate: 10,
    paymentStatus: 'not_paid', isPaid: false, collectionMethod: 'driver', linkedDeliveryReceiptId: 'r50',
    receiptAllocations: [], dueAllocations: [{ receiptId: 'r50', amountUSD: 45 }] };
  const deliveredFields = { 'receipt-status': 'Not Paid', 'notpaid-collection-value': 'delivery', 'notpaid-delivery-person': 'drv1',
    'receipt-serial': '12345', 'receipt-delivery-place': 'Hay Andalus', 'receipt-quoted-delivery-fee': '10', 'receipt-phone-search': '0923456789' };
  const saveDelivered = async edit => {
    const form = receiptForm({ stored: legacyDelivered(), ads: [driverAd50], fields: deliveredFields, edit, defaultRate: 10 });
    form.run('initReceiptSerialOnOpen()');
    form.run("updateReceiptStatusUI('Not Paid')");
    return { form, patch: await form.save() };
  };

  await check('#50 a phone-only edit of a legacy underpaid delivery is measured against the $50 debt it keeps', async () => {
    const { form, patch } = await saveDelivered();
    assert.ok(patch, `before: refused ($45 used, "cannot go down to $30") - ${form.describe()}`);
    assert.deepEqual([patch.debtAmountUSD, patch.debtAmountLocal, patch.amountUSD, patch.amountLocal], [50, 500, 30, 300]);
    assert.deepEqual(historyFields(patch), ['Phone Number']);
  });

  await check('#50 (guard) a retyped plan below the used $45 is still refused', async () => {
    const { form, patch } = await saveDelivered(rows => rows.map(r => ({ ...r, amount: '400' })));
    assert.equal(patch, undefined, 'a $40 plan was saved under $45 of used credit');
    assert.ok(form.notes.some(n => n.title === 'Not possible' && n.message.includes('$45.00') && n.message.includes('$40.00')), form.describe());
  });

  // ===== #51 =====
  await check('#51 relinking a stopped In-Shop ad keeps its $1.24 committed debt as the target, and Save relinks it', async () => {
    const h = adHarness();
    const ad = adBase({ id: 'ad_stop', collectionMethod: 'in_shop', status: 'Stopped', amountUSD: 9, amountLocal: 45, exchangeRate: 5,
      spentUSD: 1.24, receiptId: 'U1', linkedDeliveryReceiptId: '', dueAllocations: [{ receiptId: 'U1', amountUSD: 1.24 }] });
    seedCustomer(h.state, [unpaidShopReceipt('U1', 'c1', 1.24), unpaidShopReceipt('U2', 'c1', 5)], [ad]);
    h.open(ad);
    h.pick('U2');
    assert.equal(h.el('ad-due-amount-to-use').value, '1.24');
    assert.equal(h.state.tempMixedReceiptTargetUSD, 1.24, 'before: the stopped ad\'s old $9.00 budget');
    const sent = await h.save();
    assert.deepEqual(sent.data.dueAllocations, [{ receiptId: 'U2', amountUSD: 1.24 }], JSON.stringify(sent.data));
    assert.ok(!h.notes.some(n => /does not cover the full difference/.test(n.message)), JSON.stringify(h.notes));
  });

  await check('#51 relinking a company-covered In-Shop ad targets the customer\'s $70, and no rebalance bills the company\'s $30 again', async () => {
    const h = adHarness();
    const ad = adBase({ id: 'ad_cov', collectionMethod: 'in_shop', status: 'Active', amountUSD: 100, amountLocal: 500, exchangeRate: 5,
      receiptId: 'U1', linkedDeliveryReceiptId: '', dueAllocations: [{ receiptId: 'U1', amountUSD: 70 }],
      companyFundingAllocations: [{ receiptId: 'U1', amountUSD: 30 }] });
    seedCustomer(h.state, [unpaidShopReceipt('U1', 'c1', 100, { companyCoveredUSD: 30 }), unpaidShopReceipt('U2', 'c1', 80)], [ad]);
    h.open(ad);
    h.pick('U2');
    assert.equal(h.state.tempMixedReceiptTargetUSD, 70, 'before: the whole $100 budget');
    // Opening and closing "Add Paid Receipt Funds" rebalances the due amount against the target.
    h.sandbox.toggleMergePaidFunds();
    h.sandbox.toggleMergePaidFunds();
    assert.equal(h.el('ad-due-amount-to-use').value, '70.00', 'before: the due grew to 100.00 (the company\'s $30 billed again)');
    const sent = await h.save();
    assert.deepEqual(sent.data.dueAllocations, [{ receiptId: 'U2', amountUSD: 70 }], JSON.stringify(sent.data));
    assert.ok(!sent.data.unpaidReceiptDebtIncrease, `no new debt: ${JSON.stringify(sent.data.unpaidReceiptDebtIncrease)}`);
  });

  // ===== #52 =====
  await check('#52 a merged paid row left on "Select..." counts in no total, as Save drops it', async () => {
    const h = adHarness();
    seedCustomer(h.state, [unpaidShopReceipt('U50', 'c1', 50)]);
    h.open(null, { customerId: 'c1', pageId: 'pg1' });
    h.sandbox.setAdPaymentStatus('not_paid');
    h.sandbox.setAdCollectionMethod('in_shop');
    h.pick('U50');
    h.sandbox.addAdFundingAllocationForMerge();
    h.sandbox.updateAdMergeFundingAmount(0, '20');
    assert.match(text(h.el('ad-merged-funding-summary').innerHTML), /Total from Paid Receipts\s*\$0\.00/, 'before: $20.00');
    assert.match(text(h.el('ad-due-summary').innerHTML), /Paid: \$0\.00 \+ debt: \$50\.00 = budget: \$50\.00/, `before: budget $70.00 - ${text(h.el('ad-due-summary').innerHTML)}`);
    const sent = await h.save();
    assert.deepEqual(sent.data.dueAllocations, [{ receiptId: 'U50', amountUSD: 50 }]);
    assert.deepEqual(sent.data.receiptAllocations || [], []);
  });

  await check('#52 "Use Full Credit" on a Driver ad does not count a receipt-less paid row as funding', async () => {
    const h = adHarness();
    seedCustomer(h.state, [pendingDeliveryReceipt('D1', 'c1', 100)]);
    h.open(null, { customerId: 'c1', pageId: 'pg1' });
    h.sandbox.setAdPaymentStatus('not_paid');
    h.sandbox.setAdCollectionMethod('driver');
    h.el('ad-driver-budget-usd').value = '70';
    h.pick('D1');
    h.sandbox.addAdFundingAllocationForMerge();
    h.sandbox.updateAdMergeFundingAmount(0, '20');
    h.sandbox.useAllDueAmount();
    assert.equal(h.el('ad-due-amount-to-use').value, '70.00', 'before: 50.00 (the dropped $20 was left as customer debt)');
  });

  // ===== #53 =====
  await check('#53 "Use Full Credit" on a Driver ad with company money fills the amount Save accepts', async () => {
    const h = adHarness();
    const ad = adBase({ id: 'ad_drv', collectionMethod: 'driver', status: 'Active', amountUSD: 100, amountLocal: 500, exchangeRate: 5,
      linkedDeliveryReceiptId: 'D1', receiptId: '', dueAllocations: [{ receiptId: 'D1', amountUSD: 70 }],
      companyFundingAllocations: [{ receiptId: 'D1', amountUSD: 30 }] });
    seedCustomer(h.state, [pendingDeliveryReceipt('D1', 'c1', 300, { companyCoveredUSD: 30 })], [ad]);
    h.open(ad);
    if (h.el('ad-temp-receipt-id').value !== 'D1') h.pick('D1');
    assert.ok(Number(h.el('ad-due-amount-to-use').dataset.maxDue) > 100, `fixture: D1 has spare credit (${h.el('ad-due-amount-to-use').dataset.maxDue})`);
    h.sandbox.useAllDueAmount();
    assert.equal(h.el('ad-due-amount-to-use').value, '70.00', 'before: 100.00, which Save refuses ($130 over a $100 budget)');
    const sent = await h.save();
    assert.deepEqual(sent.data.dueAllocations, [{ receiptId: 'D1', amountUSD: 70 }], JSON.stringify(sent.data));
  });

  // ===== #54 =====
  await check('#54 a three-decimal amount pasted over a comma-typed one keeps its decimal point', async () => {
    const { sandbox } = loadBrowserSource();
    const box = () => ({ value: '', selectionStart: 0, setSelectionRange() {} });
    const type = (input, keys, decimals) => { for (const key of keys) { input.value += key; input.selectionStart = input.value.length; sandbox.sanitizeMoneyInput(input, decimals); } return input.value; };
    const paste = (input, value, decimals) => { input.value = value; input.selectionStart = value.length; sandbox.sanitizeMoneyInput(input, decimals); return input.value; };
    const a = box();
    assert.equal(type(a, '4,5'), '4.5');
    assert.equal(paste(a, '3.250'), '3.25', 'before: 3250 (1000x)');
    const b = box();
    type(b, '4,5');
    assert.equal(paste(b, '4.500'), '4.50', 'before: 4500');
    const c = box();
    type(c, '12,50');
    assert.equal(paste(c, '150.000'), '150.00', 'before: 150000');
    // Typed key by key, "1,000" is still one thousand, a comma is still a decimal mark, and deleting forgets it.
    for (const [keys, expected] of [['1,000', '1000'], ['10,000', '10000'], ['1,250.50', '1250.50'], ['1,000,000', '1000000'], ['12,5', '12.5'], ['0,125', '0.12']]) {
      assert.equal(type(box(), keys), expected, `typed ${keys}`);
    }
    assert.equal(type(box(), '6,905', 4), '6.905');
    // A key deleted at the end is still typing: "1,5", Backspace, "000" is one thousand.
    const e = box();
    type(e, '1,5');
    e.value = '1.';
    e.selectionStart = 2;
    sandbox.sanitizeMoneyInput(e, 2);
    assert.equal(type(e, '000'), '1000');
    const d = box();
    for (const value of ['1', '1,', '1.0', '1', '1.', '1.2', '1.25', '1.250']) { d.value = value; sandbox.sanitizeMoneyInput(d, 2); }
    assert.equal(d.value, '1.25');
  });

  const failed = results.filter(r => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  if (failed.length) process.exit(1);
})();
