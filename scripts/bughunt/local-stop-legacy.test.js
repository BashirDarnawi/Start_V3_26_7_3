#!/usr/bin/env node
'use strict';
// Bug hunt f07b-local-stop-legacy. Runs against the src/ fragments (not script.js):
//   src-main-74#1  a local stop correction read a Stopped ad's MISSING spentUSD as $0 (the old ads-table
//                  status dropdown stopped ads without the stop flow, so their receipts still hold the whole
//                  budget), so correcting the spend charged the receipt more instead of returning the rest;
//   src-main-74#2  the Stop dialog (and the Edit Ad stopped summary) showed such an ad as "Spent $0.00 /
//                  Returned $X" and prefilled 0.00, which released the whole budget on Update;
//   src-main-74#3  a local stop correction never rescaled the rowless legacy dueAmountToUseUSD debt;
//   src-main-70#5  a budget-growing Edit Ad retried after a lost answer got a new idempotency key (the growth
//                  row's date was in the request fingerprint), so the server answered a false 409.
const assert = require('node:assert/strict');
const loadBrowserSource = require('../helpers/load-browser-source.js');

const ESCAPE = "Security.escapeHtml = s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\"/g, '&quot;')";
const realWait = ms => new Promise(resolve => setTimeout(resolve, ms));
const plain = value => JSON.parse(JSON.stringify(value));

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

// A paid ad stopped by the old ads-table dropdown: status only, no spentUSD, its $100 still on receipt r1.
const legacyStoppedAd = (extra = {}) => ({
  id: 'ad_legacy', recordType: 'ad', status: 'Stopped', customerId: 'c1', pageId: 'p1', creatorId: 'admin',
  amountUSD: 100, paymentStatus: 'paid', isPaid: true,
  receiptAllocations: [{ receiptId: 'r1', amountUSD: 100 }], dueAllocations: [], mergedPaidAllocations: [],
  startDate: '2026-09-01T00:00:00.000Z', endDate: '2026-09-10T00:00:00.000Z', _lastModified: 2, ...extra
});
const paidReceipt = () => ({ id: 'r1', recordType: 'receipt', status: 'Paid', isPaid: true, customerId: 'c1', amountUSD: 500, _lastModified: 3 });

// An In-Shop Not Paid ad from before dueAllocations: its debt lives only in dueAmountToUseUSD.
const legacyShopAd = (extra = {}) => ({
  id: 'ad_shop', recordType: 'ad', status: 'Active', customerId: 'c1', creatorId: 'admin',
  amountUSD: 10, paymentStatus: 'not_paid', isPaid: false, collectionMethod: 'in_shop', receiptId: 'rShop',
  dueAmountToUseUSD: 10, startDate: '2026-09-01T00:00:00.000Z', endDate: '2026-09-10T00:00:00.000Z', _lastModified: 2, ...extra
});
const shopReceipt = () => ({
  id: 'rShop', recordType: 'receipt', status: 'Not Paid', isPaid: false, customerId: 'c1', amountUSD: 10, amountLocal: 50,
  exchangeRate: 5, statusDetail: { notPaidCollection: 'office' }, deliveryStatus: 'Office', _lastModified: 3
});

// Local mode (the server is never asked) with the Stop dialog and Reconciliation inputs the code reads.
function stopFixture({ ads, receipts, migrate = false }) {
  const fixture = loadBrowserSource();
  const { sandbox, state, run } = fixture;
  run(ESCAPE);
  state.serverMode = false;
  state.customers = [{ id: 'c1', name: 'Customer', balance: 0, _lastModified: 1 }];
  state.pages = [{ id: 'p1', name: 'Page', customerIds: ['c1'], metaPageId: '1234567890', _lastModified: 1 }];
  state.receipts = receipts;
  state.ads = ads;
  if (migrate) sandbox.migrateOldDataFormats({ records: state, collections: ['ads'], persist: false, numberRecords: false });
  const htmls = [];
  const nodes = { 'stop-ad-customer-informed': { checked: false, disabled: false }, 'stop-ad-submit': { disabled: false } };
  const setSpent = value => {
    nodes['stop-ad-spent'] = { value: String(value) };
    for (const ad of state.ads) {
      nodes[`reconciliation-spent-${ad.id}`] = { value: String(value) };
      nodes[`reconciliation-informed-${ad.id}`] = { checked: false, disabled: false };
    }
  };
  setSpent('');
  sandbox.document.body.insertAdjacentHTML = (where, html) => { htmls.push(html); };
  sandbox.document.getElementById = id => (id === 'stop-ad-modal'
    ? (htmls.length ? { remove() {}, dataset: { v: String(state.ads[0]?._lastModified ?? '') } } : null)
    : (nodes[id] || null));
  const notes = [];
  sandbox.showNotification = (title, message, type) => notes.push({ title, message, type });
  const ad = id => state.ads.find(row => row.id === id);
  const remaining = id => run(`getReceiptUsageStats(state.receipts.find(r => r.id === ${JSON.stringify(id)})).remainingUSD`);
  const committedMinor = (adId, receiptId) => sandbox._localAdCommittedMinor(ad(adId), receiptId);
  const stop = async (adId, spent, source) => {
    setSpent(spent);
    await sandbox.confirmStopAd(adId, source);
    return ad(adId);
  };
  return { ...fixture, htmls, nodes, notes, setSpent, ad, remaining, committedMinor, stop };
}

const previousEntry = html => {
  const m = html.match(/Previous Entry:[\s\S]*?Spent: <span[^>]*>([^<]*)<\/span>[\s\S]*?Remaining Returned: <span[^>]*>([^<]*)<\/span>/);
  return m ? [m[1], m[2]] : null;
};
const prefilledSpend = html => (html.match(/id="stop-ad-spent"\s*value="([^"]*)"/) || [])[1];

(async () => {
  console.log('local-stop-legacy (bug hunt f07b)');

  await check('src-main-74#1: the legacy record is what the app already reads as fully spent and asks to reconcile', async () => {
    const t = stopFixture({ ads: [legacyStoppedAd()], receipts: [paidReceipt()] });
    assert.equal(t.sandbox.getAdSpendUSD(t.ad('ad_legacy')), 100, 'getAdSpendUSD');
    assert.equal(t.remaining('r1'), 400, 'the $100 budget is still taken from r1');
    assert.equal(t.sandbox.isAdReadyForReconciliation(t.ad('ad_legacy'), '2026-11-29T12:00:00'), true, 'listed for reconciliation');
    assert.equal(t.sandbox.isAdReconciliationDone(t.ad('ad_legacy')), false, 'not reconciled yet');
  });

  for (const source of ['modal', 'reconciliation']) {
    await check(`src-main-74#1: correcting a legacy Stopped ad without spentUSD to $40 returns $60 (${source === 'modal' ? 'Stop dialog' : 'Reconciliation card'})`, async () => {
      const t = stopFixture({ ads: [legacyStoppedAd()], receipts: [paidReceipt()] });
      if (source === 'modal') t.sandbox.stopAd('ad_legacy');
      const saved = await t.stop('ad_legacy', '40', source);
      assert.deepEqual(plain(saved.receiptAllocations), [{ receiptId: 'r1', amountUSD: 40 }],
        'before: the allocation grew to $140, a $100 ad charging $140 of the receipt');
      assert.equal(saved.spentUSD, 40);
      assert.equal(t.remaining('r1'), 460, 'receipt r1 must get the unspent $60 back');
      assert.equal(t.state.customers[0].balance, 60, 'the customer balance must rise by the unspent $60');
      assert.ok(t.notes.some(n => n.type === 'success' && n.message.includes('$60.00 returned')), JSON.stringify(t.notes));
      // The rows were never shrunk, so they are the baseline later corrections re-plan from.
      assert.deepEqual(plain(saved.stopAllocationBaseline.receipt), [{ receiptId: 'r1', amountUSD: 100 }]);
    });
  }

  await check('src-main-74#1: later corrections re-plan from the full budget (40 -> 0 -> 50), as the server does', async () => {
    const t = stopFixture({ ads: [legacyStoppedAd()], receipts: [paidReceipt()] });
    await t.stop('ad_legacy', '40');
    let saved = await t.stop('ad_legacy', '0');
    assert.deepEqual(plain(saved.receiptAllocations), [{ receiptId: 'r1', amountUSD: 0 }]);
    assert.equal(t.state.customers[0].balance, 100);
    saved = await t.stop('ad_legacy', '50');
    assert.deepEqual(plain(saved.receiptAllocations), [{ receiptId: 'r1', amountUSD: 50 }],
      'an increase after a $0 correction must re-charge the receipt');
    assert.equal(t.remaining('r1'), 450);
    assert.equal(t.state.customers[0].balance, 50);
  });

  await check('src-main-74#1 control: a saved spend keeps its meaning (an explicit $0 is $0; an old saved spend has no baseline)', async () => {
    const zero = stopFixture({
      ads: [legacyStoppedAd({ spentUSD: 0, receiptAllocations: [{ receiptId: 'r1', amountUSD: 0 }],
        stopAllocationBaseline: { receipt: [{ receiptId: 'r1', amountUSD: 100 }], due: [], merged: [], dueLegacy: 0 } })],
      receipts: [paidReceipt()]
    });
    let saved = await zero.stop('ad_legacy', '40');
    assert.deepEqual(plain(saved.receiptAllocations), [{ receiptId: 'r1', amountUSD: 40 }]);
    assert.equal(zero.state.customers[0].balance, -40, 'raising an explicit $0 spend to $40 uses $40');

    const old = stopFixture({ ads: [legacyStoppedAd({ spentUSD: 100 })], receipts: [paidReceipt()] });
    saved = await old.stop('ad_legacy', '40');
    assert.deepEqual(plain(saved.receiptAllocations), [{ receiptId: 'r1', amountUSD: 40 }]);
    assert.equal(old.state.customers[0].balance, 60);
    assert.equal(saved.stopAllocationBaseline, undefined, 'rows already shrunk by an old saved stop are not a baseline');
  });

  await check('src-main-74#2: the Stop dialog shows a legacy Stopped ad as fully spent and prefills the whole budget', async () => {
    const t = stopFixture({ ads: [legacyStoppedAd()], receipts: [paidReceipt()] });
    t.sandbox.stopAd('ad_legacy');
    const html = t.htmls[0] || '';
    assert.ok(html.includes('Edit Stop Details'), 'the dialog did not open as Edit Stop Details');
    assert.deepEqual(previousEntry(html), ['$100.00', '$0.00'], 'before: "Spent $0.00 / Remaining Returned $100.00", a refund that never happened');
    assert.equal(prefilledSpend(html), '100.00', 'before: prefilled 0.00, so Update released the whole budget');
    // Controls: an Active ad's first stop still starts at 0.00; a saved stop still shows its own spend.
    t.state.ads = [legacyStoppedAd({ status: 'Active' })];
    t.sandbox.stopAd('ad_legacy');
    assert.equal(prefilledSpend(t.htmls[1] || ''), '0.00');
    t.state.ads = [legacyStoppedAd({ spentUSD: 47 })];
    t.sandbox.stopAd('ad_legacy');
    assert.deepEqual(previousEntry(t.htmls[2] || ''), ['$47.00', '$53.00']);
    assert.equal(prefilledSpend(t.htmls[2] || ''), '47.00');
  });

  await check('src-main-74#2: in server mode, Update with the untouched prefill sends the whole budget, not $0', async () => {
    const t = stopFixture({ ads: [legacyStoppedAd()], receipts: [paidReceipt()] });
    t.sandbox.stopAd('ad_legacy');
    const bodies = [];
    t.sandbox.isServerModeEnabled = () => true;
    t.sandbox.apiStopAd = async (id, body) => { bodies.push(body); throw new Error('stop here'); };
    t.setSpent(prefilledSpend(t.htmls[0] || ''));
    await t.sandbox.confirmStopAd('ad_legacy');
    assert.equal(bodies.length, 1);
    assert.equal(bodies[0].spentMinorUSD, 10000, 'before: spentMinorUSD 0 released the $100 budget of an ad that ran');
  });

  await check('src-main-74#2: the Edit Ad stopped summary reads the legacy ad as fully spent, nothing returned', async () => {
    const t = stopFixture({ ads: [legacyStoppedAd()], receipts: [paidReceipt()] });
    const made = [];
    const makeElement = t.sandbox.document.createElement;
    t.sandbox.document.createElement = tag => { const el = makeElement(tag); made.push(el); return el; };
    t.state.activeModal = 'ad';
    t.state.modalData = t.ad('ad_legacy');
    t.sandbox.initAdFunding(t.state.modalData);
    t.sandbox.renderModal();
    const html = made.map(el => String(el.innerHTML || '')).join('\n');
    const at = html.indexOf('data-section="stopped-ad-accounting"');
    assert.ok(at >= 0, 'the stopped-accounting summary did not render');
    const panel = html.slice(at, at + 5000);
    const tile = label => (panel.match(new RegExp(`${label}</div>\\s*<div class="[^"]*">([^<]*)</div>`)) || [])[1];
    assert.equal(tile('Final actual spend'), '$100.00', 'before: $0.00');
    assert.equal(tile('Balance returned'), '$0.00', 'before: $100.00 shown as returned');
  });

  await check('src-main-74#3: a rowless legacy In-Shop debt follows each stop correction (6 -> 0 -> 4, the server contract)', async () => {
    const t = stopFixture({ ads: [legacyShopAd()], receipts: [shopReceipt()], migrate: true });
    assert.deepEqual(plain(t.ad('ad_shop').dueAllocations), [], 'migration keeps this shape rowless');
    let saved = await t.stop('ad_shop', '6');
    assert.equal(saved.dueAmountToUseUSD, 6);
    assert.equal(t.committedMinor('ad_shop', 'rShop'), 600);
    saved = await t.stop('ad_shop', '0');
    assert.equal(saved.dueAmountToUseUSD, 0, 'before: the $6 debt stayed reserved on the unpaid shop receipt');
    assert.equal(t.committedMinor('ad_shop', 'rShop'), 0);
    assert.equal(t.sandbox.getDeliveryReceiptDueUsage('rShop').remainingDueUSD, 10);
    saved = await t.stop('ad_shop', '4');
    assert.equal(saved.dueAmountToUseUSD, 4, 'before: still $6');
    assert.equal(t.committedMinor('ad_shop', 'rShop'), 400);
    assert.ok(t.state.logs.some(row => row.resourceId === 'rShop' && /^Ad ad_shop updated - used additional \$4\.00 from delivery receipt due balance$/.test(row.description)),
      'the debt taken again has no audit entry on the shop receipt');
  });

  await check('src-main-74#3: a stale LYD half of the legacy debt never re-locks the receipt after a stop to $0', async () => {
    const edited = stopFixture({ ads: [legacyShopAd({ dueAmountToUseLYD: 50, exchangeRate: 5 })], receipts: [shopReceipt()], migrate: true });
    await edited.stop('ad_shop', '6');
    const saved = await edited.stop('ad_shop', '0');
    assert.equal(saved.dueAmountToUseLYD, 0);
    assert.equal(edited.committedMinor('ad_shop', 'rShop'), 0, 'the LYD half brought the $10 debt back');

    const first = stopFixture({ ads: [legacyShopAd({ dueAmountToUseLYD: 50, exchangeRate: 5 })], receipts: [shopReceipt()], migrate: true });
    await first.stop('ad_shop', '0');
    assert.equal(first.committedMinor('ad_shop', 'rShop'), 0, 'before: a first stop at $0 left the LYD half holding $10');

    // With due rows the rows are the truth: once they are all zero the readers fall back to the mirror.
    const delivery = { id: 'rDel', recordType: 'receipt', status: 'Not Paid', isPaid: false, customerId: 'c1', amountUSD: 10, amountLocal: 50,
      debtAmountLocal: 50, exchangeRate: 5, deliveryStatus: 'Assigned', _lastModified: 3 };
    const rows = stopFixture({
      ads: [legacyShopAd({ id: 'ad_drv', collectionMethod: 'driver', receiptId: '', linkedDeliveryReceiptId: 'rDel',
        dueAllocations: [{ receiptId: 'rDel', amountUSD: 10 }], dueAmountToUseLYD: 50, exchangeRate: 5 })],
      receipts: [delivery]
    });
    await rows.stop('ad_drv', '0');
    assert.equal(rows.committedMinor('ad_drv', 'rDel'), 0, 'before: zeroed due rows let the LYD half hold $10 on the delivery');
  });

  await check('src-main-74#3: re-taking legacy debt is checked against the shop receipt, and never lands on a canceled one', async () => {
    const other = { id: 'ad_other', recordType: 'ad', status: 'Active', customerId: 'c1', creatorId: 'admin', amountUSD: 4,
      paymentStatus: 'not_paid', isPaid: false, collectionMethod: 'in_shop', receiptId: 'rShop', receiptAllocations: [],
      dueAllocations: [{ receiptId: 'rShop', amountUSD: 4 }], dueAmountToUseUSD: 4, _lastModified: 2 };
    const full = stopFixture({ ads: [legacyShopAd(), other], receipts: [shopReceipt()], migrate: true });
    await full.stop('ad_shop', '6');
    full.notes.length = 0;
    const kept = await full.stop('ad_shop', '8');
    assert.ok(full.notes.some(n => n.type === 'error' && /due credit only has \$0\.00 left \(needs \$2\.00 more\)/.test(n.message)),
      'before: the extra $2 of debt was never taken, so the shop receipt was never checked: ' + JSON.stringify(full.notes));
    assert.equal(kept.spentUSD, 6, 'a refused correction changes nothing');
    assert.equal(kept.dueAmountToUseUSD, 6);

    const canceled = stopFixture({ ads: [legacyShopAd()], receipts: [shopReceipt()], migrate: true });
    await canceled.stop('ad_shop', '6');
    await canceled.sandbox.releaseCanceledDeliveryDueFunding('rShop');
    canceled.state.receipts[0].status = 'Canceled';
    const after = await canceled.stop('ad_shop', '4');
    assert.equal(after.spentUSD, 4);
    assert.equal(after.dueAmountToUseUSD, 0, 'debt was put back on a canceled receipt');
  });

  await check('src-main-70#5: the growth row\'s date stays out of the Edit Ad request identity; its amount stays in', async () => {
    const { sandbox } = loadBrowserSource();
    let n = 0;  // distinct random bytes, so distinct attempts get distinct keys
    sandbox.crypto.getRandomValues = arr => { for (let i = 0; i < arr.length; i += 1) arr[i] = (n++ * 37 + i) & 255; return arr; };
    const data = date => ({ customerId: 'c1', receiptAllocations: [{ receiptId: 'r1', amountUSD: 60 }], amountAdjustments: [{ delta: 10, date }] });
    const first = sandbox.getAdMutationAttempt('update', 'ad_grow', 7, data('2026-11-30T10:00:00.040Z'));
    const retry = sandbox.getAdMutationAttempt('update', 'ad_grow', 7, data('2026-11-30T10:00:00.051Z'));
    assert.equal(retry, first, 'before: a new attempt and idempotency key for the same Save');
    const other = sandbox.getAdMutationAttempt('update', 'ad_grow', 7, { ...data('2026-11-30T10:00:00.040Z'), amountAdjustments: [{ delta: 15, date: '2026-11-30T10:00:00.040Z' }] });
    assert.notEqual(other.idempotencyKey, first.idempotencyKey, 'a different growth amount is a different request');
    sandbox.completeAdMutationAttempt(other);
  });

  await check('src-main-70#5: a budget-growing Edit Ad retried after a lost answer replays instead of a false "changed on another device"', async () => {
    const fixture = loadBrowserSource();
    const { sandbox, state } = fixture;
    sandbox.URLSearchParams = URLSearchParams;
    sandbox.console = { ...sandbox.console, error() {} };
    let n = 0;
    sandbox.crypto.getRandomValues = arr => { for (let i = 0; i < arr.length; i += 1) arr[i] = (n++ * 37 + i) & 255; return arr; };
    const photo = `data:image/jpeg;base64,${'A'.repeat(64)}`;
    const ad = {
      id: 'ad_1', recordType: 'ad', customerId: 'cust_1', pageId: 'page_1', amountUSD: 50, amountLocal: 250, exchangeRate: 5,
      paymentStatus: 'paid', collectionMethod: '', status: 'Active', deliveryStatus: 'Office', deliveryPersonId: '',
      receiptAllocations: [{ receiptId: 'rcpt_1', amountUSD: 50 }], receiptIds: ['rcpt_1'], fundingReceiptId: 'rcpt_1', receiptId: 'rcpt_1',
      dueAllocations: [], mergedPaidAllocations: [], adLinks: ['https://fb.example/ad'], adLink: 'https://fb.example/ad', adPhotos: [photo],
      topUps: [], startDate: '2026-09-20T00:00:00.000Z', endDate: '2026-09-27T00:00:00.000Z', days: 7, editHistory: [],
      createdBy: 'user_a', creatorId: 'user_a', _lastModified: 1790000000000
    };
    Object.assign(state, {
      serverMode: true, currentUser: { id: 'user_a', role: 'Admin', name: 'Staff A', permissions: {} },
      customers: [{ id: 'cust_1', name: 'Customer One', _lastModified: 1000 }],
      pages: [{ id: 'page_1', name: 'Page One', customerIds: ['cust_1'], _lastModified: 1000 }],
      receipts: [{ id: 'rcpt_1', customerId: 'cust_1', status: 'Paid', isPaid: true, amountUSD: 100, amountLocal: 500, exchangeRate: 5,
        serialNumber: '1001', paymentMethod: 'Cash (LYD)', payments: [], transfers: [], _lastModified: 1000 }],
      ads: [ad], activeModal: 'ad', modalData: ad
    });
    state.users = [state.currentUser];
    sandbox.initAdFunding(ad);
    state.tempAdPhotos = [photo];
    state.tempAdPhotosDirty = false;
    state.tempAdFunding.allocations[0].amountUSD = 60;  // the budget grows from $50 to $60
    const fields = { 'ad-payment-status': 'paid', 'ad-collection-method': '', 'ad-linked-receipt-id': '', 'ad-start-date': '2026-09-20',
      'ad-end-date': '2026-09-27', 'ad-days': '7', 'ad-page': 'page_1', 'ad-customer-id': 'cust_1' };
    const form = { id: 'modal-form', dataset: {} };
    sandbox.document.getElementById = id => (id === 'modal-form' ? (state.activeModal ? form : null) : (id in fields ? { id, value: fields[id], dataset: {} } : null));
    sandbox.document.querySelectorAll = sel => (sel === '.ad-link-input' ? [{ value: 'https://fb.example/ad' }] : []);
    const notes = [];
    sandbox.showNotification = (title, message, type) => notes.push({ title, message, type });
    sandbox.renderModal = () => {};
    sandbox.apiGetEntity = async () => { throw new TypeError('Load failed'); };
    // What each Save built: proves the second press really stamped a new growth date.
    const builtDates = [];
    const fingerprint = sandbox.getAdMutationFingerprint;
    sandbox.getAdMutationFingerprint = (action, adId, version, data) => {
      builtDates.push((data.amountAdjustments || []).map(row => row.date).join(','));
      return fingerprint(action, adId, version, data);
    };
    // The server as _ad_mutation_atomic orders it: a known key replays before the version check.
    const sent = [];
    let committed = null;
    sandbox.apiMutateAd = async payload => {
      sent.push(plain(payload));
      if (!committed) {
        const version = ad._lastModified + 1;
        committed = { key: payload.idempotencyKey, ad: { id: payload.adId, data: { ...ad, ...payload.data, id: payload.adId, _lastModified: version }, lastModified: version } };
        throw new TypeError('Load failed');  // committed, but the answer never arrived
      }
      if (payload.idempotencyKey === committed.key) return { ad: committed.ad, updatedReceipts: [] };
      throw Object.assign(new Error('Conflict: ad has changed'), { status: 409 });
    };
    await sandbox.handleModalSubmit();
    assert.equal(sent.length, 1);
    assert.equal(state.activeModal, 'ad', 'the lost answer keeps the form open');
    await realWait(5);  // the second press happens in a later millisecond
    await sandbox.handleModalSubmit();
    assert.equal(builtDates.length, 2);
    assert.notEqual(builtDates[1], builtDates[0], 'precondition: the second Save stamped a new growth date');
    assert.equal(sent.length, 2);
    assert.equal(sent[1].idempotencyKey, sent[0].idempotencyKey, 'before: a new idempotency key, so the server answered 409');
    assert.equal(state.activeModal, null, 'the replayed Save closes the form');
    assert.ok(!notes.some(n => /changed on another device/.test(n.message)), 'before: a false "changed on another device": ' + JSON.stringify(notes));
    assert.ok(notes.some(n => n.type === 'success'), JSON.stringify(notes));
    assert.deepEqual(plain(state.ads[0].amountAdjustments).map(row => row.delta), [10], 'exactly one growth row');
  });

  if (failures) {
    console.log(`local-stop-legacy: ${failures} check(s) failed`);
    process.exit(1);
  }
  console.log('local-stop-legacy: all checks passed');
})().catch(error => {
  console.error(error);
  process.exit(1);
});
