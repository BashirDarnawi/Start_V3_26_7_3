#!/usr/bin/env node
// Bug hunt round 5 cross-file review (r5x), src/15-modals.js, run against the authoritative src/ fragments
// (scripts/helpers/load-browser-source.js) on a small fake DOM. Only the network edge is stubbed.
//
// #5 A Not Paid In-Shop ad paid partly from P ($40) whose unpaid receipt R ($60) the company covered in full
//    (its due row became a company row; receiptId stays R): Edit Ad preselected R with a 0.00 budget and refused
//    every Save ("Enter the ad budget from the unpaid receipt."). The only way out was to clear R, which sends
//    receiptId "" and, since round 5 (#128), saves: the link the server now keeps (#129) was dropped, and a later
//    stop or refund below the company share got 409. The covered receipt now stays linked (dueAllocations [],
//    receiptId R), and the budget stays the stored one, as the server's kept-debt branch keeps it. The form must
//    have loaded the ad's paid rows first: where the picker never loads them, Save still refuses, so it never
//    drops them.
// #6 The "Set old debt rate" button read creatorId first. Round 5 (#35) moved Edit Ad to the server's order
//    (createdBy, then creatorId), so on a stale-creator ad (createdBy u1, creatorId u9) the editOwn creator u1
//    opened Edit Ad but got no button, and the server refused every Not Paid save for the old debt.
// #8 An In-Shop save stored amountUSD = due + paid rows, without the company money on the ad: an unchanged edit
//    or a relink cut a $100 budget (due $70 + company $30) to $70 (local mode; a later Paid settle then asked
//    for $40, not the customer's $70) and logged a false "Amount (USD) $100.00 -> $70.00" in server mode.
// #9 A local relink of a Not Paid In-Shop ad with no due row stamped receiptId with its first PAID receipt; the
//    next Edit Ad save was refused ("This receipt is now Paid ..."). As the server: a paid row is the link of a
//    Paid ad only, and a Not Paid ad keeps the receipt its company rows sit on.
//
// Run: node scripts/bughunt/r5x-15_modals.test.js   (exits 1 when any check fails)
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

// ---------- fake DOM (the harness of r5-14_forms.test.js) ----------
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
  sandbox.document.getElementById = id => dom.get(id) || null;
  const t = {
    sandbox, state, notes, sent,
    el: id => { const node = dom.get(id); if (!node) throw new Error(`fake DOM has no #${id}`); return node; },
    stored: id => plain(state.ads.find(ad => ad.id === id)),
    open(id) {
      const ad = state.ads.find(row => row.id === id);
      const paymentStatus = sandbox.getAdPaymentState(ad);
      dom = buildAdFormDom({ ...ad, __paymentStatus: paymentStatus });
      state.activeModal = 'ad';
      state.modalData = ad;
      Object.assign(state, { tempAdFunding: null, tempMergeFunding: null, tempMixedReceiptTargetUSD: null,
        tempAdPhotos: [], tempAdPhotosDirty: false, tempAdPrimaryPhotoDirty: false });
      sandbox.initAdFunding(ad);
      sandbox.selectAdPage(ad.pageId, true);
      sandbox.selectAdCustomer(ad.customerId, true);
      sandbox.setAdPaymentStatus(paymentStatus);
    },
    pick(receiptId) {
      t.el('ad-temp-receipt-id').value = receiptId;
      assert.equal(t.el('ad-temp-receipt-id').value, receiptId, `fixture: ${receiptId} is offered`);
      sandbox.onAdTempReceiptChange(receiptId);
    },
    async save() {
      notes.length = 0;
      await sandbox.handleModalSubmit();
      return notes.filter(note => note.type === 'error' || note.type === 'warning').map(note => note.message);
    }
  };
  return t;
}

const unpaidShopReceipt = (id, amountUSD, extra = {}) => ({
  id, recordType: 'receipt', customerId: 'c1', amountUSD, amountLocal: amountUSD * 5, debtAmountUSD: amountUSD,
  debtAmountLocal: amountUSD * 5, exchangeRate: 5, status: 'Not Paid', isPaid: false, deliveryStatus: 'Office', serialNumber: '',
  finalReceiptNo: '', statusDetail: { notPaidCollection: 'office' }, payments: [], transfers: [], _lastModified: 1000,
  createdAt: '2026-10-02T00:00:00.000Z', ...extra
});
const paidReceipt = (id, amountUSD) => ({
  id, recordType: 'receipt', customerId: 'c1', amountUSD, amountLocal: amountUSD * 5, exchangeRate: 5, status: 'Paid', isPaid: true,
  deliveryStatus: 'Office', serialNumber: `S${id}`, finalReceiptNo: '', payments: [{ method: 'Cash (USD)', amount: amountUSD, rate: 1, rate2: 1 }],
  transfers: [], _lastModified: 1000, createdAt: '2026-10-01T00:00:00.000Z'
});
const shopAd = extra => ({
  id: 'adC', recordType: 'ad', customerId: 'c1', pageId: 'pg1', createdBy: 'admin', paymentStatus: 'not_paid', isPaid: false,
  collectionMethod: 'in_shop', status: 'Active', refundType: 'None', deliveryStatus: 'Office', exchangeRate: 5, linkedDeliveryReceiptId: '',
  mergedPaidAllocations: [], hasMergedPaidFunds: false, dueAmountToUseLYD: 0, adLinks: [], collectionPayments: [], topUps: [],
  startDate: '2026-11-01T00:00:00.000Z', endDate: '2026-11-08T00:00:00.000Z', days: 7, editHistory: [], _lastModified: 2000, ...extra
});
// #5: $100 = $40 paid from P + $60 owed on R; the company covered R in full (the due row became a company row).
const coveredAd = extra => shopAd({ amountUSD: 100, amountLocal: 500, receiptId: 'R', receiptAllocations: [{ receiptId: 'P', amountUSD: 40 }],
  receiptIds: ['P'], fundingReceiptId: 'P', dueAllocations: [], dueAmountToUseUSD: 0,
  companyFundingAllocations: [{ receiptId: 'R', amountUSD: 60 }], companyFundedUSD: 60, ...extra });
const coveredReceipts = () => [paidReceipt('P', 40), unpaidShopReceipt('R', 60, { companyCoveredUSD: 60, customerOutstandingUSD: 0 })];
// #8: $100 = $70 owed on U1 + $30 the company covered there.
const partlyCoveredAd = () => shopAd({ amountUSD: 100, amountLocal: 500, initialAmountUSD: 100, receiptId: 'U1', receiptAllocations: [],
  receiptIds: [], fundingReceiptId: '', dueAllocations: [{ receiptId: 'U1', amountUSD: 70 }], dueAmountToUseUSD: 70,
  companyFundingAllocations: [{ receiptId: 'U1', amountUSD: 30 }], companyFundedUSD: 30 });
const partlyCoveredReceipts = () => [unpaidShopReceipt('U1', 100, { companyCoveredUSD: 30, customerOutstandingUSD: 70 }),
  unpaidShopReceipt('U2', 80, { createdAt: '2026-10-05T00:00:00.000Z' })];

(async () => {
  console.log('r5x src/15-modals.js');

  // ---------- #5 ----------
  await check('#5 an untouched Edit Ad save of a fully company-covered In-Shop ad keeps its covered receipt linked', async () => {
    const t = adForm();
    t.state.receipts = coveredReceipts();
    t.state.ads = [coveredAd()];
    t.open('adC');
    assert.equal(t.el('ad-linked-receipt-id').value, 'R', 'fixture: the form opens on R');
    assert.equal(t.el('ad-due-amount-to-use').value, '0.00', 'fixture: R has no budget left to type');
    t.el('ad-end-date').value = '2026-11-20';
    const errors = await t.save();
    assert.deepEqual(errors, [], 'before: "Enter the ad budget from the unpaid receipt." (clearing R was the only way to save)');
    assert.equal(t.sent.length, 1);
    assert.equal(t.sent[0].receiptId, 'R', 'the server keeps the link only when the request keeps receiptId');
    assert.deepEqual(t.sent[0].dueAllocations, [], 'no due row: the server keeps the stored budget (kept-debt branch)');
    assert.deepEqual(t.sent[0].receiptAllocations, [{ receiptId: 'P', amountUSD: 40 }], 'the paid row is kept');
    assert.deepEqual(lastChanges(t.sent[0]), ['End Date'], 'only the end date changed: no Amount or funding row');
  });

  await check('#5 the same ad with no paid rows (the company covered the whole $100) keeps its link too', async () => {
    const t = adForm();
    t.state.receipts = [unpaidShopReceipt('R', 100, { companyCoveredUSD: 100, customerOutstandingUSD: 0 })];
    t.state.ads = [coveredAd({ receiptAllocations: [], receiptIds: [], fundingReceiptId: '',
      companyFundingAllocations: [{ receiptId: 'R', amountUSD: 100 }], companyFundedUSD: 100 })];
    t.open('adC');
    const errors = await t.save();
    assert.deepEqual(errors, [], 'before: "Enter the ad budget from the unpaid receipt."');
    assert.equal(t.sent[0].receiptId, 'R');
    assert.deepEqual(t.sent[0].receiptAllocations, []);
  });

  await check('#5 a smaller paid row keeps the link and the stored $100 budget, as the server\'s kept debt (no false Amount row)', async () => {
    const t = adForm();
    t.state.receipts = coveredReceipts();
    t.state.ads = [coveredAd()];
    t.open('adC');
    t.sandbox.updateAdMergeFundingAmount(0, '30');
    const errors = await t.save();
    assert.deepEqual(errors, [], 'before: "Enter the ad budget from the unpaid receipt."');
    assert.equal(t.sent[0].receiptId, 'R');
    assert.deepEqual(t.sent[0].receiptAllocations, [{ receiptId: 'P', amountUSD: 30 }]);
    assert.ok(!lastChanges(t.sent[0]).includes('Amount (USD)'), `the server keeps $100: ${JSON.stringify(t.sent[0].editHistory)}`);
    assert.ok(lastChanges(t.sent[0]).includes('Receipt Funding'));
  });

  await check('#5 local mode: once the paid rows are loaded, the save keeps R, the paid row and the $100 budget', async () => {
    const t = adForm({ serverMode: false });
    t.state.receipts = [...coveredReceipts(), unpaidShopReceipt('U3', 50)];
    t.state.ads = [coveredAd()];
    t.open('adC');
    // Local mode lists only receipts with room: R opens as "not eligible", but as the ad's own covered receipt
    // its paid rows load at once (integration of the 15-modals review's #5 variant).
    assert.deepEqual((t.state.tempMergeFunding?.allocations || []).map(row => [row.receiptId, Number(row.amountUSD)]), [['P', 40]], 'the paid rows are loaded on open');
    t.pick('U3');
    t.pick('R');
    const errors = await t.save();
    assert.deepEqual(errors, [], 'before: "Enter the ad budget from the unpaid receipt."');
    const ad = t.stored('adC');
    assert.equal(ad.receiptId, 'R');
    assert.deepEqual(ad.receiptAllocations, [{ receiptId: 'P', amountUSD: 40 }]);
    assert.deepEqual(ad.dueAllocations, []);
    assert.equal(ad.amountUSD, 100, 'the paid $40 + the company\'s $60');
    assert.deepEqual(ad.companyFundingAllocations, [{ receiptId: 'R', amountUSD: 60 }]);
  });

  await check('#5 local mode: the covered receipt loads its paid rows, so Save keeps the link and the paid $40 (before: Save refused)', async () => {
    const t = adForm({ serverMode: false });
    t.state.receipts = coveredReceipts();
    t.state.ads = [coveredAd()];
    t.open('adC');
    assert.deepEqual(await t.save(), []);
    const ad = t.stored('adC');
    assert.equal(ad.receiptId, 'R', 'the covered receipt stays linked');
    assert.deepEqual(ad.receiptAllocations, [{ receiptId: 'P', amountUSD: 40 }], 'the paid row is never dropped');
  });

  await check('#5 server mode: a covered receipt that is not reusable (no collection type) still loads its paid rows, so Save keeps R and the paid $40', async () => {
    const t = adForm();
    t.state.receipts = [paidReceipt('P', 40), unpaidShopReceipt('R', 60, { companyCoveredUSD: 60, customerOutstandingUSD: 0, statusDetail: {} })];
    t.state.ads = [coveredAd()];
    t.open('adC');
    assert.deepEqual(await t.save(), []);
    assert.equal(t.sent.length, 1);
    assert.equal(t.sent[0].receiptId, 'R', 'the link the server keeps (round 5 #129)');
    assert.deepEqual(t.sent[0].receiptAllocations, [{ receiptId: 'P', amountUSD: 40 }], 'the paid row is kept');
  });

  await check('#5 unchanged: clearing the covered receipt still unlinks it (receiptId ""), the way to delete that receipt', async () => {
    const t = adForm();
    t.state.receipts = coveredReceipts();
    t.state.ads = [coveredAd()];
    t.open('adC');
    t.sandbox.onAdTempReceiptChange('');
    assert.deepEqual(await t.save(), []);
    assert.equal(t.sent[0].receiptId, '', 'the server honours an explicit "" and drops the link');
    assert.deepEqual(t.sent[0].receiptAllocations, [{ receiptId: 'P', amountUSD: 40 }], 'the loaded paid row is kept');
  });

  await check('#5 unchanged: an emptied budget is still refused on a receipt with a due row left, or with no company money', async () => {
    for (const ad of [
      coveredAd({ amountUSD: 90, amountLocal: 450, dueAllocations: [{ receiptId: 'R', amountUSD: 20 }], dueAmountToUseUSD: 20,
        companyFundingAllocations: [{ receiptId: 'R', amountUSD: 30 }], companyFundedUSD: 30 }),
      coveredAd({ dueAllocations: [{ receiptId: 'R', amountUSD: 60 }], dueAmountToUseUSD: 60, companyFundingAllocations: [], companyFundedUSD: 0 })
    ]) {
      const t = adForm();
      t.state.receipts = [paidReceipt('P', 40), unpaidShopReceipt('R', 60, ad.companyFundedUSD ? { companyCoveredUSD: 30 } : {})];
      t.state.ads = [ad];
      t.open('adC');
      t.el('ad-due-amount-to-use').value = '';
      assert.deepEqual(await t.save(), ['Enter the ad budget from the unpaid receipt.'], JSON.stringify(ad.companyFundingAllocations));
      assert.equal(t.sent.length, 0);
    }
  });

  // ---------- #6 ----------
  // An old ad: 50 LYD owed on R with no rate. The server sends createdBy (created_by, u1) beside a stale creatorId (u9).
  const oldDebtAd = extra => ({
    id: 'adA', recordType: 'ad', customerId: 'c1', pageId: 'pg1', createdBy: 'u1', creatorId: 'u9', status: 'Active', amountUSD: 10,
    paymentStatus: 'not_paid', isPaid: false, collectionMethod: 'in_shop', receiptId: 'R', linkedDeliveryReceiptId: '',
    receiptAllocations: [], dueAllocations: [], mergedPaidAllocations: [], dueAmountToUseUSD: 0, dueAmountToUseLYD: 50,
    startDate: '2026-11-01T00:00:00.000Z', endDate: '2026-11-08T00:00:00.000Z', editHistory: [], _lastModified: 5, ...extra
  });
  // The Sales Agent preset (src/04-permissions.js): own ads only, no ads.edit.
  const salesAgent = id => ({ id, name: id, role: 'Employee', permissions: { ads: ['view', 'viewOwn', 'add', 'editOwn'] } });
  const renderOldDebt = (user, ad) => {
    const f = loadBrowserSource();
    f.run(ESCAPE);
    f.sandbox.console = { ...f.sandbox.console, error() {}, warn() {} };
    Object.assign(f.state, { serverMode: true, defaultExchangeRate: 0, currentUser: user, users: [user] });
    f.state.pages = [{ id: 'pg1', name: 'Page', customerIds: ['c1'] }];
    f.state.receipts = [unpaidShopReceipt('R', 100, { serialNumber: 'S-1', debtAmountUSD: undefined, debtAmountLocal: undefined })];
    f.state.ads = [ad];
    f.state.activeModal = 'ad';
    f.state.modalData = ad;
    f.sandbox.initAdFunding(ad);
    const made = [];
    const create = f.sandbox.document.createElement;
    f.sandbox.document.createElement = tag => { const el = create(tag); el.innerHTML = ''; made.push(el); return el; };
    f.sandbox.updateUrlParams = () => {};
    f.sandbox.renderModal();
    const html = made.map(el => String(el.innerHTML || '')).join('\n');
    assert.ok(html.includes('data-section="old-lyd-debt"'), 'fixture: the old-debt notice is shown');
    return html.includes('data-action="set-old-lyd-debt-rate"');
  };
  await check('#6 the "Set old debt rate" button follows the server\'s creator order: createdBy, then creatorId', () => {
    assert.equal(renderOldDebt(salesAgent('u1'), oldDebtAd()), true, 'before: hidden from u1, the editOwn creator who can open Edit Ad');
    assert.equal(renderOldDebt(salesAgent('u9'), oldDebtAd()), false, 'before: shown to the stale creatorId u9, whom the server refuses (403)');
    const noCreatedBy = oldDebtAd();
    delete noCreatedBy.createdBy;
    assert.equal(renderOldDebt(salesAgent('u9'), noCreatedBy), true, 'with no createdBy the creatorId still counts');
  });

  // ---------- #8 ----------
  await check('#8 local mode: an unchanged Edit Ad save of a partly company-covered In-Shop ad keeps its $100 budget', async () => {
    const t = adForm({ serverMode: false });
    t.state.receipts = partlyCoveredReceipts();
    t.state.ads = [partlyCoveredAd()];
    t.open('adC');
    assert.equal(t.el('ad-due-amount-to-use').value, '70.00', 'fixture: the customer\'s $70 on U1');
    assert.deepEqual(await t.save(), []);
    const ad = t.stored('adC');
    assert.equal(ad.amountUSD, 100, 'before: 70 (the company\'s $30 left the budget)');
    assert.equal(ad.amountLocal, 500);
    assert.equal(ad.initialAmountUSD, 100);
    assert.ok(!lastChanges(ad).includes('Amount (USD)'), 'before: "Amount (USD) $100.00 -> $70.00"');
    // Marking it Paid asks for the customer's $70 again (before: $40, undercharging the customer by $30).
    t.state.modalData = t.state.ads[0];
    assert.equal(t.sandbox.getOriginalUnpaidAdBudgetUSD(), 70);
  });

  await check('#8 local mode: relinking the due from U1 to U2 keeps the $100 budget', async () => {
    const t = adForm({ serverMode: false });
    t.state.receipts = partlyCoveredReceipts();
    t.state.ads = [partlyCoveredAd()];
    t.open('adC');
    t.pick('U2');
    assert.equal(t.el('ad-due-amount-to-use').value, '70.00', 'fixture: the relink keeps the customer\'s $70');
    assert.deepEqual(await t.save(), []);
    const ad = t.stored('adC');
    assert.deepEqual(ad.dueAllocations, [{ receiptId: 'U2', amountUSD: 70 }]);
    assert.equal(ad.receiptId, 'U2');
    assert.equal(ad.amountUSD, 100, 'before: 70');
  });

  await check('#8 server mode: an unchanged save sends no false "Amount (USD) $100.00 -> $70.00" history row', async () => {
    const t = adForm();
    t.state.receipts = partlyCoveredReceipts();
    t.state.ads = [partlyCoveredAd()];
    t.open('adC');
    t.el('ad-end-date').value = '2026-11-20';
    assert.deepEqual(await t.save(), []);
    assert.deepEqual(t.sent[0].dueAllocations, [{ receiptId: 'U1', amountUSD: 70 }]);
    assert.deepEqual(lastChanges(t.sent[0]), ['End Date'], `before: Amount (USD) and Amount (LYD) rows: ${JSON.stringify(t.sent[0].editHistory)}`);
  });

  await check('#8 unchanged: an In-Shop ad without company money keeps due + paid rows as its budget', async () => {
    const t = adForm({ serverMode: false });
    t.state.receipts = [paidReceipt('P', 40), unpaidShopReceipt('U1', 100)];
    t.state.ads = [shopAd({ amountUSD: 70, amountLocal: 350, receiptId: 'U1', receiptAllocations: [{ receiptId: 'P', amountUSD: 40 }],
      dueAllocations: [{ receiptId: 'U1', amountUSD: 30 }], dueAmountToUseUSD: 30 })];
    t.open('adC');
    assert.deepEqual(await t.save(), []);
    assert.equal(t.stored('adC').amountUSD, 70);
  });

  // ---------- #9 ----------
  // A stopped Not Paid In-Shop ad that kept its debt after its unpaid receipt was canceled: paid P $20, no due row.
  const keptDebtAd = extra => shopAd({ id: 'adK', status: 'Stopped', amountUSD: 30, amountLocal: 150, spentUSD: 30, receiptId: '',
    receiptAllocations: [{ receiptId: 'P', amountUSD: 20 }], receiptIds: ['P'], fundingReceiptId: 'P', dueAllocations: [],
    dueAmountToUseUSD: 0, ...extra });
  const relink = async (ad, pools) => {
    const f = loadBrowserSource();
    f.state.ads = [ad];
    f.state.receipts = ['P', 'P2'].map(id => paidReceipt(id, 100)).concat(['R', 'U1', 'U2', 'D1'].map(id => unpaidShopReceipt(id, 100)));
    const written = [];
    f.sandbox.updateRecord = async (array, id, data) => { written.push(plain(data)); return true; };
    assert.equal(await f.sandbox.applyLocalReceiptRelink(ad, pools), true);
    return written[0];
  };
  await check('#9 a local relink of a Not Paid In-Shop ad with no due row stores receiptId "" (as the server), not its paid receipt', async () => {
    const updates = await relink(keptDebtAd(), { paid: [{ receiptId: 'P2', amountUSD: 20 }], due: [] });
    assert.deepEqual(updates.receiptAllocations, [{ receiptId: 'P2', amountUSD: 20 }]);
    assert.equal(updates.receiptId, '', 'before: "P2", a Paid receipt the next Edit Ad save refused as "now Paid"');
  });

  await check('#9 ...and keeps the covered receipt when the ad\'s company rows sit on it (company rows never move)', async () => {
    const ad = keptDebtAd({ amountUSD: 100, amountLocal: 500, spentUSD: 100, receiptId: 'R', receiptAllocations: [{ receiptId: 'P', amountUSD: 40 }],
      companyFundingAllocations: [{ receiptId: 'R', amountUSD: 60 }], companyFundedUSD: 60 });
    const updates = await relink(ad, { paid: [{ receiptId: 'P2', amountUSD: 40 }], due: [] });
    assert.equal(updates.receiptId, 'R', 'before: "P2" (the server keeps R since #129)');
  });

  await check('#9 a Paid ad still takes its first paid receipt, a due relink its due receipt, a Driver ad its D#; a Won\'t Pay ad none (as the server)', async () => {
    const paid = keptDebtAd({ paymentStatus: 'paid', isPaid: true, collectionMethod: '', receiptId: 'P' });
    assert.equal((await relink(paid, { paid: [{ receiptId: 'P2', amountUSD: 20 }], due: [] })).receiptId, 'P2');
    const due = keptDebtAd({ receiptId: 'U1', receiptAllocations: [], receiptIds: [], fundingReceiptId: '',
      dueAllocations: [{ receiptId: 'U1', amountUSD: 30 }], dueAmountToUseUSD: 30 });
    assert.equal((await relink(due, { paid: [], due: [{ receiptId: 'U2', amountUSD: 30 }] })).receiptId, 'U2');
    const driver = keptDebtAd({ collectionMethod: 'driver', linkedDeliveryReceiptId: 'D1', receiptId: 'D1',
      mergedPaidAllocations: [{ receiptId: 'P', amountUSD: 20 }], hasMergedPaidFunds: true });
    assert.equal((await relink(driver, { paid: [{ receiptId: 'P2', amountUSD: 20 }], due: [] })).receiptId, 'D1');
    const wontPay = keptDebtAd({ paymentStatus: 'wont_pay', receiptId: 'P' });
    assert.equal((await relink(wontPay, { paid: [{ receiptId: 'P2', amountUSD: 20 }], due: [] })).receiptId, '', 'as the server: no paid-row link');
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
