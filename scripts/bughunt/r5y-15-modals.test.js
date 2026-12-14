#!/usr/bin/env node
// Bug hunt round 5 follow-up (r5y), src/15-modals.js, run against the authoritative src/ fragments
// (scripts/helpers/load-browser-source.js) on a small fake DOM. Only the network edge is stubbed.
//
// Some Not Paid In-Shop ads keep their debt with no stored Financial Details rows: the debt stayed after its unpaid
// receipt was canceled (server) or deleted (local), the company covered it, or an older server edit stripped a manual
// ad's rows. Edit Ad opens such an ad with one round-trip row, amountLocal at the ad's rate, and priced it with the
// creation rounding (each row rounded up, plus one cent on a total with cents): $60.37 at 4.83 is 291.59 LYD, priced
// $60.39. An untouched save sent a phantom amountAdjustments growth row (+0.02) and a false
// "Amount (USD) $60.37 -> $60.39" history entry. Local mode also stored $60.39 as the debt. Server mode kept the debt
// (round 5 r5x #7, server/r5x_kept_debt_rows.py rows_echo_budget) but stored the phantom row and the history entry as
// sent, and again on every later save. Edit Ad now uses the server's rule: rows whose exact value rounded down to the
// cent is at most the kept budget, and whose price is at least it, keep the budget. Typed amounts still set it.
// Only for an ad the server's kept-debt branch takes (main._financial_derive_ad): stored Not Paid + In Shop with no due
// row and no debt link on receiptId (none, its company-coverage link, or its own paid row with no old due mirror on it).
// Any other receiptId (an old dueAmountToUseUSD mirror, a receiptId with nothing on it) goes to the server's plain branch,
// which stores the rows' price: the form must log that growth, as it did before this fix.
//
// Run: node scripts/bughunt/r5y-15-modals.test.js   (exits 1 when any check fails)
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
    console.log(`  FAIL  ${name}\n        ${String(error && error.stack || error).split('\n').slice(0, 6).join('\n        ')}`);
  }
}
// Values built inside the vm sandbox carry its realm's prototypes: compare plain JSON copies.
const plain = value => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));
const ESCAPE = "Security.escapeHtml = s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\"/g, '&quot;')";
const lastChanges = record => ((record.editHistory || []).slice(-1)[0]?.changes || []).map(change => change.field);

// ---------- fake DOM (the harness of r5x-15_modals.test.js) ----------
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
    isConnected: true,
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
    closest: () => null, querySelector: () => null, querySelectorAll: () => [],
    addEventListener() {}, removeEventListener() {}, appendChild() {}, remove() { el.isConnected = false; },
    focus() {}, scrollIntoView() {}, getBoundingClientRect: () => ({ top: 0 }), scrollBy() {}, setSelectionRange() {}
  };
  Object.defineProperty(el, 'textContent', {
    get: () => txt,
    set: v => { txt = String(v); html = txt.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }
  });
  Object.defineProperty(el, 'innerHTML', {
    get: () => html,
    set: v => { html = String(v); txt = html.replace(/<[^>]*>/g, ''); if (isSelect) syncSelectFromHtml(); }
  });
  Object.defineProperty(el, 'value', {
    get: () => value,
    set: v => { const next = String(v ?? ''); value = !isSelect || options.some(option => option.value === next) ? next : ''; }
  });
  return el;
}

// The ad modal's fields, as its template renders them (src/15-modals.js renderModal).
function buildAdFormDom(ad) {
  const dom = new Map();
  const add = (id, { tag = 'div', hidden = false, value, text } = {}) => {
    const el = makeElement(id, tag, hidden);
    if (value !== undefined) el.value = value;
    if (text !== undefined) el.textContent = text;
    dom.set(id, el);
    return el;
  };
  const paymentStatus = ad.__paymentStatus;
  const collectionMethod = ad.collectionMethod || '';
  for (const id of ['ad-pay-status-paid', 'ad-pay-status-not-paid', 'ad-pay-status-wont', 'ad-collect-shop', 'ad-collect-driver']) add(id);
  add('ad-payment-status', { tag: 'input', value: paymentStatus });
  add('ad-collection-method', { tag: 'input', value: collectionMethod });
  add('ad-customer-id', { tag: 'input', value: ad.customerId });
  add('ad-page', { tag: 'input', value: ad.pageId });
  add('ad-not-paid-options', { hidden: paymentStatus !== 'not_paid' });
  add('ad-receipt-funding-section', { hidden: paymentStatus !== 'paid' });
  add('ad-unpaid-financial', { hidden: paymentStatus === 'paid' });
  add('ad-driver-settlement-hint', { hidden: true });
  add('ad-collection-details', { hidden: !collectionMethod });
  add('ad-driver-budget-section', { hidden: collectionMethod !== 'driver' });
  add('ad-driver-select', { hidden: true });
  add('ad-driver-budget-usd', { tag: 'input', value: Number(ad.amountUSD || 0) > 0 ? Number(ad.amountUSD).toFixed(2) : '' });
  add('ad-driver-budget-rate', { tag: 'input', value: '5' });
  add('ad-driver-budget-summary');
  add('ad-temp-receipt-link', { hidden: true });
  add('ad-temp-receipt-id', { tag: 'select' }).innerHTML = '<option value="">Select pending receipt...</option>';
  add('ad-temp-receipt-hint');
  add('ad-linked-receipt-label');
  add('ad-linked-receipt-help', { hidden: true });
  add('ad-linked-receipt-change', { hidden: true });
  add('ad-linked-receipt-id', { tag: 'input', value: ad.linkedDeliveryReceiptId || ad.receiptId || '' });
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
  add('ad-days', { tag: 'input', value: '7' });
  return dom;
}

// Edit Ad, through the real open path and the real handleModalSubmit. Server mode records what reached
// /api/ads/mutate; local mode stores through the real updateRecord.
function adForm({ serverMode = true } = {}) {
  const { sandbox, state, run } = loadBrowserSource();
  run(ESCAPE);
  sandbox.console = { ...sandbox.console, error() {}, warn() {} };
  Object.assign(state, { serverMode, language: 'en', defaultExchangeRate: 5 });
  state.currentUser = { id: 'admin', name: 'Admin', role: 'Admin', permissions: {} };
  state.users = [state.currentUser];
  state.customers = [{ id: 'c1', name: 'Customer One' }];
  state.pages = [{ id: 'pg1', name: 'Page One', customerIds: ['c1'] }];
  const notes = [];
  const sent = [];
  sandbox.showNotification = (title, message, type) => notes.push({ title, message, type });
  sandbox.addLog = () => {};
  sandbox.addAuditLog = () => {};
  sandbox.closeModal = () => {};
  sandbox.render = () => {};
  sandbox.saveAdThroughAtomicServer = async (action, adId, expectedLastModified, data) => {
    sent.push(plain(data));
    return { id: adId, ...data };
  };
  sandbox.document.createElement = tag => makeElement('', String(tag || 'div').toLowerCase());
  let dom = new Map();
  let rowEls = [];
  sandbox.document.getElementById = id => dom.get(id) || null;
  sandbox.document.querySelectorAll = selector => (selector === '.payment-split-item' ? rowEls : []);
  const t = {
    sandbox, state, notes, sent,
    el: id => { const node = dom.get(id); if (!node) throw new Error(`fake DOM has no #${id}`); return node; },
    stored: id => plain(state.ads.find(ad => ad.id === id)),
    open(id) {
      const ad = state.ads.find(row => row.id === id);
      const paymentStatus = sandbox.getAdPaymentState(ad);
      dom = buildAdFormDom({ ...ad, __paymentStatus: paymentStatus });
      rowEls = [];
      state.activeModal = 'ad';
      state.modalData = ad;
      Object.assign(state, { tempAdFunding: null, tempMergeFunding: null, tempMixedReceiptTargetUSD: null,
        tempAdPhotos: [], tempAdPhotosDirty: false, tempAdPrimaryPhotoDirty: false });
      sandbox.initAdFunding(ad);
      sandbox.selectAdPage(ad.pageId, true);
      sandbox.selectAdCustomer(ad.customerId, true);
      sandbox.setAdPaymentStatus(paymentStatus);
    },
    // The Financial Details rows, for both readers: getReceiptPaymentData (the container) and getPaymentTotalsFromDom.
    rows(rows) {
      rowEls = rows.map(r => {
        const row = makeElement('', 'div');
        const cells = {};
        for (const [selector, value] of Object.entries({
          '.payment-method': r.method, '.payment-amount': r.amount, '.payment-rate1': r.rate1, '.payment-rate2': r.rate2,
          '.collection-type': r.collectionType || 'office', '.delivery-person': ''
        })) {
          cells[selector] = makeElement('', 'input');
          cells[selector].value = value;
        }
        row.querySelector = selector => cells[selector] || null;
        return row;
      });
      const container = makeElement('receipt-payments-container');
      container.querySelectorAll = selector => (selector === '.payment-split-item' ? rowEls : []);
      dom.set('receipt-payments-container', container);
    },
    totalUSD: () => sandbox.getPaymentTotalsFromDom().totalR2,
    async save() {
      notes.length = 0;
      await sandbox.handleModalSubmit();
      return notes.filter(note => note.type === 'error' || note.type === 'warning').map(note => note.message);
    }
  };
  return t;
}

// The Financial Details rows exactly as the real Edit Ad template (renderModal) draws them for `ad`.
function renderedRows(ad) {
  const f = loadBrowserSource();
  f.run(ESCAPE);
  f.sandbox.console = { ...f.sandbox.console, error() {}, warn() {} };
  Object.assign(f.state, { serverMode: true, language: 'en', defaultExchangeRate: 5 });
  f.state.currentUser = { id: 'admin', name: 'Admin', role: 'Admin', permissions: {} };
  f.state.users = [f.state.currentUser];
  f.state.customers = [{ id: 'c1', name: 'Customer One' }];
  f.state.pages = [{ id: 'pg1', name: 'Page One', customerIds: ['c1'] }];
  f.state.ads = [ad];
  f.state.activeModal = 'ad';
  f.state.modalData = ad;
  const made = [];
  const create = f.sandbox.document.createElement;
  f.sandbox.document.createElement = tag => { const el = create(tag); el.innerHTML = ''; made.push(el); return el; };
  f.sandbox.updateUrlParams = () => {};
  f.sandbox.renderModal();
  const html = made.map(el => String(el.innerHTML || '')).join('\n');
  const start = html.indexOf('id="receipt-financial-section"');
  assert.ok(start >= 0, 'fixture: Edit Ad draws the Financial Details');
  return html.slice(start).split('payment-split-item').slice(1).map(chunk => {
    const select = (/<select class="payment-method[\s\S]*?<\/select>/.exec(chunk) || [''])[0];
    const value = cls => (new RegExp(`class="${cls}[^"]*"[^>]*value="([^"]*)"`).exec(chunk) || [])[1];
    return { method: (/<option value="([^"]*)" selected>/.exec(select) || [])[1], amount: value('payment-amount'),
      rate1: value('payment-rate1'), rate2: value('payment-rate2'), collectionType: value('collection-type') };
  }).filter(row => row.amount !== undefined);
}

// A Not Paid In-Shop ad that kept its debt with no receipt, no due row and no stored rows (the shape the server stores
// after its unpaid receipt is canceled: server/test_bug_hunt_r5x_main.py).
const keptAd = extra => ({
  id: 'adK', recordType: 'ad', customerId: 'c1', pageId: 'pg1', createdBy: 'admin', creatorId: 'admin',
  createdAt: '2026-10-01T00:00:00.000Z', paymentStatus: 'not_paid', isPaid: false, collectionMethod: 'in_shop', status: 'Active',
  refundType: 'None', deliveryStatus: 'Office', deliveryPersonId: '', exchangeRate: 4.83, linkedDeliveryReceiptId: '', receiptId: '',
  receiptAllocations: [], receiptIds: [], fundingReceiptId: '', dueAllocations: [], dueAmountToUseUSD: 0, dueAmountToUseLYD: 0,
  mergedPaidAllocations: [], hasMergedPaidFunds: false, adLinks: [], collectionPayments: [], paymentMethod: '', topUps: [],
  amountUSD: 60.37, amountLocal: 291.59, initialAmountUSD: 60.37, startDate: '2026-11-01T00:00:00.000Z',
  endDate: '2026-11-08T00:00:00.000Z', days: 7, editHistory: [], _lastModified: 2000, ...extra
});
const keptAt = (amountUSD, exchangeRate, amountLocal) => keptAd({ amountUSD, initialAmountUSD: amountUSD, exchangeRate, amountLocal });
const lydRow = (amount, rate2) => ({ method: 'Cash (LYD)', amount: String(amount), rate1: '1', rate2: String(rate2), collectionType: 'office' });

// Opens Edit Ad on `ad` with the rows the real template draws for it (or `rows`, as typed), ready to save.
function edit(ad, { serverMode, rows } = {}) {
  const t = adForm({ serverMode });
  t.state.receipts = [];
  t.state.ads = [ad];
  t.open(ad.id);
  t.rows(rows || renderedRows(ad));
  return t;
}

// [budget, rate, amountLocal as the server stores it, the creation price of its round-trip row]
const CASES = [
  [60.37, 4.83, 291.59, 60.39],
  [20.38, 5, 101.9, 20.39],
  [20.37, 5, 101.85, 20.38],  // 101.85 / 5 is 20.369999999999997 in floating point
  [25.5, 7.15, 182.33, 25.52]
];

(async () => {
  console.log('r5y src/15-modals.js');

  await check('server mode: an untouched Edit Ad save of a kept In-Shop debt with no stored rows sends no growth row and no Amount history', async () => {
    for (const [budget, rate, local, priced] of CASES) {
      const label = `$${budget} at ${rate}`;
      const ad = keptAt(budget, rate, local), rows = renderedRows(ad);
      assert.deepEqual(rows, [lydRow(local, rate)], `${label}: fixture: Edit Ad opens with one round-trip row`);
      const t = edit(ad, { serverMode: true, rows });
      assert.equal(t.totalUSD(), priced, `${label}: fixture: the form prices that row with the creation rounding`);
      assert.deepEqual(await t.save(), [], label);
      assert.equal(t.sent.length, 1, label);
      assert.equal(t.sent[0].amountAdjustments, undefined,
        `${label}: before: a phantom growth row of ${(priced - budget).toFixed(2)}: ${JSON.stringify(t.sent[0].amountAdjustments)}`);
      assert.deepEqual(lastChanges(t.sent[0]), [], `${label}: before: "Amount (USD) $${budget} -> $${priced}" and "Amount (LYD)"`);
      assert.deepEqual(t.sent[0].collectionPayments.map(row => [row.method, row.amount, row.rate, row.rate2]), [['Cash (LYD)', local, 1, rate]],
        `${label}: the rows still go, and the server keeps the budget for them (rows_echo_budget)`);
    }
  });

  await check('local mode: the same untouched save keeps the debt to the cent (before: it grew by 1-2 cents)', async () => {
    for (const [budget, rate, local, priced] of CASES) {
      const label = `$${budget} at ${rate}`;
      const t = edit(keptAt(budget, rate, local), { serverMode: false });
      assert.deepEqual(await t.save(), [], label);
      const ad = t.stored('adK');
      assert.equal(ad.amountUSD, budget, `${label}: before: ${priced}`);
      assert.equal(ad.amountLocal, local, label);
      assert.equal(ad.initialAmountUSD, budget, label);
      assert.equal(ad.amountAdjustments, undefined, `${label}: before: a growth row`);
      assert.deepEqual(lastChanges(ad), [], label);
    }
  });

  await check('server mode: a later untouched save (the server kept $60.37 and stored the round-trip row) adds no phantom row either', async () => {
    const stored = keptAd({ collectionPayments: [{ method: 'Cash (LYD)', amount: 291.59, rate: 1, rate2: 4.83, collectionType: 'office', deliveryPersonId: '' }],
      paymentMethod: 'Cash (LYD)', editCount: 1, _lastModified: 3000 });
    const t = edit(stored, { serverMode: true });
    assert.equal(t.totalUSD(), 60.39, 'fixture: the stored row prices $60.39');
    assert.deepEqual(await t.save(), []);
    assert.equal(t.sent[0].amountAdjustments, undefined, 'before: another {delta: 0.02} on every save');
    assert.deepEqual(lastChanges(t.sent[0]), []);
  });

  await check('local mode, end to end: deleting the linked unpaid receipt keeps the debt, and its untouched save keeps $60.37', async () => {
    const t = adForm({ serverMode: false });
    t.state.receipts = [{
      id: 'R', recordType: 'receipt', customerId: 'c1', amountUSD: 60.37, amountLocal: 291.59, debtAmountUSD: 60.37, debtAmountLocal: 291.59,
      exchangeRate: 4.83, status: 'Not Paid', isPaid: false, deliveryStatus: 'Office', serialNumber: '7001', finalReceiptNo: '',
      statusDetail: { notPaidCollection: 'office' }, payments: [], transfers: [], createdAt: '2026-10-02T00:00:00.000Z'
    }];
    // As the In-Shop save stores an ad linked to R: budget = due, R's rate, no rows (the linked-receipt branch empties them).
    t.state.ads = [keptAd({ receiptId: 'R', dueAllocations: [{ receiptId: 'R', amountUSD: 60.37 }], dueAmountToUseUSD: 60.37 })];
    await t.sandbox.deleteReceipt('R');
    const left = t.stored('adK');
    assert.deepEqual([left.amountUSD, left.receiptId, left.dueAllocations, left.collectionPayments], [60.37, '', [], []],
      'fixture: the debt is kept with no receipt, no due row and no rows');
    t.open('adK');
    t.rows(renderedRows(left));
    assert.equal(t.totalUSD(), 60.39, 'fixture: the round-trip row prices $60.39');
    assert.deepEqual(await t.save(), []);
    const ad = t.stored('adK');
    assert.deepEqual([ad.amountUSD, ad.amountLocal, ad.amountAdjustments], [60.37, 291.59, undefined], 'before: 60.39, 291.68, [{delta: 0.02}]');
  });

  await check('server mode: a kept debt whose receiptId is its company-coverage link or its own paid row (the server\'s kept-debt branch) keeps its budget too', async () => {
    // _financial_shop_coverage_link, and the paid-row stamp _financial_shop_debt_link reads as no link: the server keeps
    // $60.37 for the round-trip row. The picker shows no receipt at save (R not loaded; P unlinked, as Save requires).
    const paid = { id: 'P', recordType: 'receipt', customerId: 'c1', amountUSD: 10, amountLocal: 48.3, exchangeRate: 4.83, status: 'Paid',
      isPaid: true, deliveryStatus: 'Office', serialNumber: '7002', payments: [], transfers: [], createdAt: '2026-10-02T00:00:00.000Z' };
    for (const [label, ad, receipts] of [
      ['company-coverage link', keptAd({ receiptId: 'R', companyFundingAllocations: [{ receiptId: 'R', amountUSD: 10 }] }), []],
      ['own paid row', keptAd({ receiptId: 'P', receiptAllocations: [{ receiptId: 'P', amountUSD: 10 }], receiptIds: ['P'], fundingReceiptId: 'P' }), [paid]]
    ]) {
      const t = adForm({ serverMode: true });
      t.state.receipts = receipts;
      t.state.ads = [ad];
      t.open(ad.id);
      t.sandbox.onAdTempReceiptChange('');
      t.rows(renderedRows(ad));
      assert.deepEqual(await t.save(), [], label);
      assert.equal(t.sent[0].amountAdjustments, undefined, `${label}: before: a phantom growth row: ${JSON.stringify(t.sent[0].amountAdjustments)}`);
      assert.ok(!lastChanges(t.sent[0]).includes('Amount (USD)'), `${label}: before: "Amount (USD) $60.37 -> $60.39"`);
    }
  });

  // ---------- unchanged ----------
  await check('unchanged: a typed amount still sets the debt, with a growth row when it grows (both modes)', async () => {
    for (const serverMode of [true, false]) {
      const up = edit(keptAd(), { serverMode, rows: [lydRow(300, 4.83)] });
      assert.deepEqual(await up.save(), []);
      const raised = serverMode ? up.sent[0] : up.stored('adK');
      if (!serverMode) assert.equal(raised.amountUSD, 62.13, '300 LYD at 4.83, priced as at creation');
      assert.deepEqual(raised.amountAdjustments.map(row => row.delta), [1.76], `serverMode=${serverMode}`);
      assert.ok(lastChanges(raised).includes('Amount (USD)'), `serverMode=${serverMode}`);

      const down = edit(keptAd(), { serverMode, rows: [lydRow(250, 4.83)] });
      assert.deepEqual(await down.save(), []);
      const lowered = serverMode ? down.sent[0] : down.stored('adK');
      if (!serverMode) assert.equal(lowered.amountUSD, 51.77);
      assert.equal(lowered.amountAdjustments, undefined, 'a lower debt is never logged as growth');
      assert.ok(lastChanges(lowered).includes('Amount (USD)'), `serverMode=${serverMode}`);
    }
  });

  await check('unchanged: rows worth exactly one cent more are a raise, as on the server (exact value rounded down, past float residue)', async () => {
    // $20.36 at 5 (101.80 LYD). 101.85 LYD is exactly $20.37 (101.85 / 5 = 20.369999999999997 in floating point), so its
    // value rounded down is $20.37, above the budget: the server sets $20.38, the creation price, and so does the form.
    for (const serverMode of [true, false]) {
      const t = edit(keptAt(20.36, 5, 101.8), { serverMode, rows: [lydRow('101.85', 5)] });
      assert.deepEqual(await t.save(), []);
      const saved = serverMode ? t.sent[0] : t.stored('adK');
      if (!serverMode) assert.equal(saved.amountUSD, 20.38);
      assert.deepEqual(saved.amountAdjustments.map(row => row.delta), [0.02], `serverMode=${serverMode}`);
    }
  });

  await check('unchanged: an ad that still owes through its receipt\'s due row, unlinked in this save, is priced as the server\'s plain branch prices it', async () => {
    // The server keeps the budget only on its kept-debt branch (no stored due row): here it stores the rows' price, $60.39.
    const t = adForm({ serverMode: true });
    t.state.receipts = [{
      id: 'R', recordType: 'receipt', customerId: 'c1', amountUSD: 60.37, amountLocal: 291.59, debtAmountUSD: 60.37, debtAmountLocal: 291.59,
      exchangeRate: 4.83, status: 'Not Paid', isPaid: false, deliveryStatus: 'Office', serialNumber: '', finalReceiptNo: '',
      statusDetail: { notPaidCollection: 'office' }, payments: [], transfers: [], _lastModified: 1000, createdAt: '2026-10-02T00:00:00.000Z'
    }];
    const linked = keptAd({ receiptId: 'R', dueAllocations: [{ receiptId: 'R', amountUSD: 60.37 }], dueAmountToUseUSD: 60.37 });
    t.state.ads = [linked];
    t.open('adK');
    t.sandbox.onAdTempReceiptChange('');
    t.rows(renderedRows(linked));
    assert.deepEqual(await t.save(), []);
    assert.equal(t.sent[0].receiptId, '');
    assert.deepEqual(t.sent[0].dueAllocations, []);
    assert.deepEqual(t.sent[0].amountAdjustments.map(row => row.delta), [0.02], 'the client logs what the server stores');
  });

  await check('unchanged: a debt still linked through receiptId with no due row (an old dueAmountToUseUSD mirror, or nothing on it) is priced as the server\'s plain branch prices it', async () => {
    // _financial_shop_debt_link names it, so the server skips its kept-debt branch and stores the rows' price, $60.39:
    // the form logs that growth (it logged nothing, and the server grew the debt with no growth row and no history).
    const mirror = { receiptId: 'R', dueAmountToUseUSD: 60.37 };
    for (const [label, extra] of [['old due mirror', mirror], ['receiptId with nothing on it', { receiptId: 'R' }],
      ['old due mirror on its own paid row', { receiptId: 'P', receiptAllocations: [{ receiptId: 'P', amountUSD: 10 }], dueAmountToUseUSD: 50.37 }]]) {
      const t = edit(keptAd(extra), { serverMode: true });  // its receipt is not loaded: the picker shows none at save
      assert.equal(t.el('ad-linked-receipt-id').value, '', `${label}: fixture`);
      assert.deepEqual(await t.save(), [], label);
      assert.deepEqual(t.sent[0].amountAdjustments?.map(row => row.delta), [0.02], `${label}: the client logs what the server stores`);
      assert.ok(lastChanges(t.sent[0]).includes('Amount (USD)'), label);
    }
    // The same old link, its receipt loaded and unlinked in this save.
    const t = adForm({ serverMode: true });
    t.state.receipts = [{
      id: 'R', recordType: 'receipt', customerId: 'c1', amountUSD: 60.37, amountLocal: 291.59, debtAmountUSD: 60.37, debtAmountLocal: 291.59,
      exchangeRate: 4.83, status: 'Not Paid', isPaid: false, deliveryStatus: 'Office', serialNumber: '', finalReceiptNo: '',
      statusDetail: { notPaidCollection: 'office' }, payments: [], transfers: [], _lastModified: 1000, createdAt: '2026-10-02T00:00:00.000Z'
    }];
    const linked = keptAd(mirror);
    t.state.ads = [linked];
    t.open('adK');
    assert.equal(t.el('ad-linked-receipt-id').value, 'R', 'fixture: the form opens on its receipt');
    t.sandbox.onAdTempReceiptChange('');
    t.rows(renderedRows(linked));
    assert.deepEqual(await t.save(), []);
    assert.equal(t.sent[0].receiptId, '');
    assert.deepEqual(t.sent[0].amountAdjustments?.map(row => row.delta), [0.02], 'unlinked: the client logs what the server stores');
  });

  await check('unchanged: an ad changed to Not Paid + In Shop in this save (from Won\'t Pay, or from Driver) is priced as the server\'s plain branch prices it', async () => {
    // Only an ad that already is a Not Paid In-Shop debt reaches the server's kept-debt branch.
    for (const [label, extra] of [["Won't Pay", { paymentStatus: 'wont_pay' }], ['Driver', { collectionMethod: 'driver' }]]) {
      const ad = keptAd(extra);
      const t = adForm({ serverMode: true });
      t.state.receipts = [];
      t.state.ads = [ad];
      t.open('adK');
      t.sandbox.setAdPaymentStatus('not_paid');
      t.sandbox.setAdCollectionMethod('in_shop');
      t.rows(renderedRows(ad));
      assert.deepEqual(await t.save(), [], label);
      assert.deepEqual([t.sent[0].paymentStatus, t.sent[0].collectionMethod], ['not_paid', 'in_shop'], `${label}: fixture`);
      assert.deepEqual(t.sent[0].amountAdjustments.map(row => row.delta), [0.02], `${label}: the client logs what the server stores`);
    }
  });

  await check('unchanged: a New Ad still prices its Financial Details with the creation rounding', async () => {
    const t = adForm({ serverMode: false });
    t.state.receipts = [];
    t.state.ads = [keptAd({ id: 'adSeed' })];
    t.open('adSeed');  // the same form fields, then a New Ad on them
    t.state.modalData = null;
    t.state.ads = [];
    t.rows([lydRow(291.59, 4.83)]);
    assert.deepEqual(await t.save(), []);
    assert.equal(t.state.ads.length, 1, 'the new ad is stored');
    assert.equal(t.state.ads[0].amountUSD, 60.39, 'a new ad has no stored budget to keep');
  });

  if (failures) {
    console.log(`\n${failures} check(s) failed`);
    process.exit(1);
  }
  console.log('\nAll checks passed');
})().catch(error => {
  console.error(error);
  process.exit(1);
});
