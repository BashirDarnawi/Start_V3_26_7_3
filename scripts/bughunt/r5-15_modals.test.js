#!/usr/bin/env node
// Bug hunt round 5, src/15-modals.js.
//  #55 Edit Receipt opened an old Not Paid delivery job (D#, driver, deliveryStatus 'Needs Delivery', no
//      statusDetail.notPaidCollection) as In Shop: an untouched Save stored deliveryStatus 'Office' and no
//      driver, so the job left the driver's queue and the Deliveries screen. An explicit Office and the states
//      the save already keeps (Delivered, In Progress, Canceled) still open In Shop, so their Save is not refused.
//  #56 Local relink/settle re-pointed the stop/refund baselines only when exactly one receipt was NEW. A
//      move onto a receipt that already funds the ad kept naming the released receipt (the server retargets
//      since 4794cb7), so a later stop-spend correction or refund undo put money on the wrong receipt.
//  #57 The ad mutation fingerprint blanked topUps[].date: after a failed top-up save, a Save that only
//      corrected the day reused the stale attempt and stored the old day, saying "Top-ups saved".
//  #58 Edit Ad sent status 'Active' for an old ad stored without a status: the server answers 405 ("Ad
//      status changes require their dedicated workflow") to every save of that ad.
//  #59 A same-day ad's Days 0 (or an empty Days box) was left out of the request, so the server kept the
//      old duration ("Duration: 5 days" for a one-day ad, Days 5 when Edit Ad reopened).
//  #60 Deleting a customer left a page that names it only in the old scalar customerId (as a merge reply
//      installs it) still owned by the deleted customer.
// Loads the authoritative src/ fragments (never the generated bundles). Exits 1 on any failed check.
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
    console.log(`  FAIL  ${name}\n        ${String(error && error.message || error).split('\n').join('\n        ')}`);
  }
}
const plain = value => JSON.parse(JSON.stringify(value));
const ESCAPE = "Security.escapeHtml = s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\"/g, '&quot;')";
const DRIVER = { id: 'drv1', role: 'Delivery', name: 'Driver', permissions: {} };

// A form field the save code reads and writes.
function field(id, value = '') {
  return { id, value: String(value), dataset: {}, style: {}, disabled: false, readOnly: false, checked: false, placeholder: '',
    textContent: '', innerHTML: '', isConnected: true, closest: () => null, querySelector: () => null, querySelectorAll: () => [],
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false }, setAttribute() {}, getAttribute: () => null,
    addEventListener() {}, focus() {}, remove() {} };
}
// What renderModal drew (the fake document keeps no tree): every created element's innerHTML.
function draw(f) {
  const made = [];
  const makeElement = f.sandbox.document.createElement;
  f.sandbox.document.createElement = tag => { const el = makeElement(tag); el.innerHTML = ''; made.push(el); return el; };
  f.sandbox.updateUrlParams = () => {};
  f.sandbox.renderModal();
  f.sandbox.document.createElement = makeElement;
  return made.map(el => String(el.innerHTML || '')).join('\n');
}
const inputValue = (html, id) => {
  const match = new RegExp(`id="${id}"[^>]*?value="([^"]*)"`).exec(html);
  return match ? match[1] : null;
};

// ---------- #55 ----------
const LEGACY_JOB = {
  id: 'r12', recordType: 'receipt', customerId: 'c1', createdBy: 'admin', status: 'Not Paid', isPaid: false,
  deliveryStatus: 'Needs Delivery', deliveryPersonId: 'drv1', tempReceiptNo: 'D12', deliveryPlaceName: 'Hay Andalus',
  amountUSD: 20, amountLocal: 100, exchangeRate: 5, debtAmountUSD: 20, debtAmountLocal: 100, transfers: [], _lastModified: 3,
  payments: [{ method: 'Cash (LYD)', amount: 100, rate: 1, rate2: 5, collectionType: 'delivery', deliveryPersonId: 'drv1' }]
};
function receiptApp(record) {
  const f = loadBrowserSource();
  f.run(ESCAPE);
  f.sandbox.console = { ...f.sandbox.console, error() {}, warn() {} };
  f.state.users = [f.state.currentUser, DRIVER];
  f.state.customers = [{ id: 'c1', name: 'Customer One', phones: ['0912345678'] }];
  f.state.receipts = [record];
  f.state.activeModal = 'receipt';
  f.state.modalData = record;
  return f;
}
function renderReceipt(record) {
  const f = receiptApp(record);
  return { f, html: draw(f) };
}
// Save the form as rendered (no field touched), the way the post-render step leaves it.
async function saveAsRendered(record) {
  const { f, html } = renderReceipt(record);
  const selectedDriver = (/<select id="notpaid-delivery-person"[\s\S]*?<\/select>/.exec(html) || [''])[0];
  const fields = {
    'receipt-editing-id': record.id, 'receipt-customer-id': 'c1', 'receipt-phone-search': '0912345678',
    'receipt-status': inputValue(html, 'receipt-status'), 'paid-collection-value': inputValue(html, 'paid-collection-value'),
    'notpaid-collection-value': inputValue(html, 'notpaid-collection-value'),
    'notpaid-delivery-person': (/<option value="([^"]*)" selected>/.exec(selectedDriver) || ['', ''])[1],
    'receipt-serial': inputValue(html, 'receipt-serial'), 'receipt-delivery-place': inputValue(html, 'receipt-delivery-place'),
    'receipt-quoted-delivery-fee': inputValue(html, 'receipt-quoted-delivery-fee') || '0'
  };
  const els = new Map(Object.entries(fields).map(([id, value]) => [id, field(id, value ?? '')]));
  f.sandbox.document.getElementById = id => els.get(id) || els.set(id, field(id)).get(id);
  const payment = record.payments[0];
  const row = field('');
  const cells = { '.payment-method': payment.method, '.payment-amount': payment.amount, '.payment-rate1': payment.rate,
    '.payment-rate2': payment.rate2, '.collection-type': payment.collectionType, '.delivery-person': payment.deliveryPersonId };
  for (const sel of Object.keys(cells)) cells[sel] = Object.assign(field('', cells[sel]), { closest: () => row });
  row.querySelector = sel => cells[sel] || null;
  f.sandbox.document.querySelectorAll = sel => (sel === '.payment-split-item' ? [row] : []);
  f.sandbox.document.querySelector = () => null;
  const notes = [];
  const saved = [];
  f.sandbox.showNotification = (title, message, type) => notes.push({ title, message, type });
  f.sandbox.updateRecord = async (array, id, data) => { saved.push(plain(data)); return true; };
  f.sandbox.requireReceiptCustomerRiskAcknowledgement = () => false;
  f.sandbox.addLog = () => {};
  f.sandbox.clearUrlParams = () => {};
  f.sandbox.showDeliveryWhatsAppPrompt = () => {};
  f.run("updateReceiptStatusUI(document.getElementById('receipt-status').value)");
  await f.run('_saveReceiptFromModalInner()');
  return { saved, notes };
}

// ---------- #58 / #59: Edit Ad through the real handleModalSubmit, server mode ----------
function adApp(ad) {
  const f = loadBrowserSource();
  const { sandbox, state, run } = f;
  run(ESCAPE);
  sandbox.console = { ...sandbox.console, error() {}, warn() {} };
  let seed = 0;
  sandbox.crypto.getRandomValues = arr => { for (let i = 0; i < arr.length; i += 1) arr[i] = (seed++ * 37 + i) & 255; return arr; };
  Object.assign(state, {
    serverMode: true,
    customers: [{ id: 'c1', name: 'Customer', createdBy: 'admin', _lastModified: 1 }],
    pages: [{ id: 'pg1', name: 'Page', customerIds: ['c1'], _lastModified: 1 }],
    receipts: [{ id: 'r1', recordType: 'receipt', customerId: 'c1', status: 'Paid', isPaid: true, amountUSD: 200, amountLocal: 1000,
      exchangeRate: 5, serialNumber: '1001', paymentMethod: 'Cash (LYD)', payments: [], transfers: [], _lastModified: 1 }],
    ads: [ad]
  });
  const notes = [];
  const sent = [];
  let dom = {};
  sandbox.showNotification = (title, message, type) => notes.push({ title, message, type });
  sandbox.closeModal = () => { state.activeModal = null; state.modalData = null; };
  sandbox.document.getElementById = id => (Object.prototype.hasOwnProperty.call(dom, id) ? dom[id] : null);
  let version = 1790000000000;
  // /api/ads/mutate for an ordinary edit (server/main.py _financial_derive_ad): a requested status that differs
  // from the RAW stored one is refused; otherwise the request is merged over the row and an empty status becomes Active.
  sandbox.apiMutateAd = async payload => {
    sent.push(plain(payload));
    const existing = state.ads.find(row => row.id === payload.adId);
    const requested = String(payload.data.status || '');
    if (requested && requested !== String(existing.status || '')) {
      throw Object.assign(new Error('Ad status changes require their dedicated workflow'), { status: 405 });
    }
    const saved = { ...existing, ...payload.data, status: existing.status || 'Active' };
    version += 1000;
    return { ad: { id: payload.adId, data: { ...saved, id: payload.adId, _lastModified: version }, lastModified: version }, updatedReceipts: [] };
  };
  const current = () => state.ads.find(row => row.id === ad.id);
  async function editAd(values) {
    state.activeModal = 'ad';
    state.modalData = current();
    Object.assign(state, { tempAdPhotos: [], tempAdPhotosDirty: false, tempAdPrimaryPhotoDirty: false,
      tempAdFunding: { allocations: [{ receiptId: 'r1', amountUSD: current().amountUSD }] } });
    dom = {};
    for (const [id, value] of Object.entries({ 'ad-payment-status': 'paid', 'ad-collection-method': '', 'ad-linked-receipt-id': '',
      'ad-page': 'pg1', 'ad-customer-id': 'c1', ...values })) dom[id] = field(id, value);
    notes.length = 0;
    await run('handleModalSubmit()');
    return notes.filter(note => note.type === 'error' || note.type === 'warning');
  }
  function reopen() {
    state.activeModal = 'ad';
    state.modalData = current();
    dom = {};
    return draw(f);
  }
  return { ...f, sent, notes, current, editAd, reopen };
}
const paidAd = extra => ({
  id: 'adX', recordType: 'ad', creatorId: 'admin', createdBy: 'admin', customerId: 'c1', pageId: 'pg1', status: 'Active',
  paymentStatus: 'paid', isPaid: true, collectionMethod: '', refundType: 'None', exchangeRate: 5, deliveryStatus: 'Office',
  amountUSD: 20, amountLocal: 100, receiptAllocations: [{ receiptId: 'r1', amountUSD: 20 }], dueAllocations: [],
  mergedPaidAllocations: [], receiptIds: ['r1'], fundingReceiptId: 'r1', receiptId: 'r1', adLinks: [],
  startDate: '2026-07-01T00:00:00.000Z', endDate: '2026-07-06T00:00:00.000Z', days: 5, topUps: [], editHistory: [],
  _lastModified: 1790000000000, ...extra
});
const DATES = { 'ad-start-date': '2026-07-01', 'ad-end-date': '2026-07-06', 'ad-days': '5' };

(async () => {
  console.log('r5 src/15-modals.js');

  // ---------- #55 ----------
  await check('#55 an old pending delivery job (no notPaidCollection) opens with Delivery chosen and its driver shown', () => {
    const { html } = renderReceipt({ ...LEGACY_JOB });
    assert.equal(inputValue(html, 'notpaid-collection-value'), 'delivery', 'before: office');
    assert.match(html, /selectNotPaidCollection\('delivery'\)" class="[^"]*from-emerald-500/, 'the Delivery button is the highlighted one');
    assert.doesNotMatch(html, /selectNotPaidCollection\('office'\)" class="[^"]*from-blue-500/, 'In Shop is not highlighted');
    assert.match(html, /id="notpaid-delivery-person-section" class=" mt-3/, 'the driver section is visible');
  });
  await check('#55 an untouched Save of that job keeps it a pending delivery with its driver', async () => {
    const { saved, notes } = await saveAsRendered({ ...LEGACY_JOB });
    assert.equal(saved.length, 1, JSON.stringify(notes));
    assert.equal(saved[0].deliveryStatus, 'Needs Delivery', 'before: Office');
    assert.equal(saved[0].deliveryPersonId, 'drv1', 'before: the driver was cleared');
    assert.equal(saved[0].statusDetail.notPaidCollection, 'delivery');
  });
  await check('#55 an unknown old deliveryStatus (Pending), or none with a driver (the driver\'s own list), counts as awaiting delivery too', () => {
    assert.equal(inputValue(renderReceipt({ ...LEGACY_JOB, deliveryStatus: 'Pending', deliveryPersonId: '' }).html, 'notpaid-collection-value'), 'delivery');
    assert.equal(inputValue(renderReceipt({ ...LEGACY_JOB, deliveryStatus: '' }).html, 'notpaid-collection-value'), 'delivery');
  });
  await check('#55 an explicit Office (as Remove mission leaves an old job) and the driver-owned states keep In Shop; an untouched Save goes through', async () => {
    const removed = { ...LEGACY_JOB, deliveryStatus: 'Office', deliveryPersonId: '', statusDetail: {} };
    assert.equal(inputValue(renderReceipt(removed).html, 'notpaid-collection-value'), 'office', 'Delivery would undo the removal');
    const jobs = [removed, ...['Delivered', 'In Progress', 'Canceled'].map(deliveryStatus =>
      ({ ...LEGACY_JOB, deliveryStatus, deliveryPersonId: deliveryStatus === 'Canceled' ? '' : 'drv1', deliveryPlaceName: '' }))];
    for (const job of jobs) {
      const { saved, notes } = await saveAsRendered(job);
      // As Delivery, a canceled job with no driver or a delivered one with no place could not be saved at all.
      assert.equal(saved.length, 1, `${job.deliveryStatus}: ${JSON.stringify(notes)}`);
      assert.equal(saved[0].deliveryStatus, job.deliveryStatus);
      assert.equal(saved[0].deliveryPersonId, job.deliveryPersonId);
    }
  });
  await check('#55 an old In Shop debt, a stored In Shop choice and a Paid delivery receipt keep In Shop as the Not Paid default', () => {
    const shop = { ...LEGACY_JOB, deliveryStatus: 'Office', deliveryPersonId: '', tempReceiptNo: '', serialNumber: '' };
    assert.equal(inputValue(renderReceipt(shop).html, 'notpaid-collection-value'), 'office');
    const chosen = { ...LEGACY_JOB, statusDetail: { notPaidCollection: 'office' } };
    const chosenHtml = renderReceipt(chosen).html;
    assert.equal(inputValue(chosenHtml, 'notpaid-collection-value'), 'office', 'a stored choice always wins');
    assert.match(chosenHtml, /id="notpaid-delivery-person-section" class="hidden/);
    const paid = { ...LEGACY_JOB, status: 'Paid', isPaid: true, deliveryStatus: 'Delivered' };
    assert.equal(inputValue(renderReceipt(paid).html, 'notpaid-collection-value'), 'office');
    assert.equal(inputValue(renderReceipt({ ...LEGACY_JOB, statusDetail: { notPaidCollection: 'delivery' } }).html, 'notpaid-collection-value'), 'delivery');
  });

  // ---------- #56 ----------
  // Ad A ($50) funded R1 $30 + R2 $20, stopped at $40 (rows shrunk to R1 24 / R2 16), then relinked onto R2 alone.
  const stoppedAd = () => ({
    id: 'adA', recordType: 'ad', customerId: 'c1', status: 'Stopped', paymentStatus: 'paid', isPaid: true, amountUSD: 50, spentUSD: 40,
    receiptAllocations: [{ receiptId: 'R1', amountUSD: 24 }, { receiptId: 'R2', amountUSD: 16 }], dueAllocations: [], mergedPaidAllocations: [],
    stopAllocationBaseline: { receipt: [{ receiptId: 'R1', amountUSD: 30 }, { receiptId: 'R2', amountUSD: 20 }], due: [], merged: [], dueLegacy: 0 },
    refundAllocationBaseline: [{ receiptId: 'R1', amountUSD: 30 }, { receiptId: 'R2', amountUSD: 20 }]
  });
  const allOnR2 = [{ receiptId: 'R2', amountUSD: 30 }, { receiptId: 'R2', amountUSD: 20 }];
  await check('#56 a relink onto a receipt that already funds the ad re-points the stop and refund baselines (as the server)', () => {
    const f = loadBrowserSource();
    const updates = plain(f.sandbox._relinkBaselineUpdates(stoppedAd(), { paid: [{ receiptId: 'R2', amountUSD: 40 }], due: [] }));
    assert.ok(updates.stopAllocationBaseline, 'before: {} (the baselines still named the released R1)');
    assert.deepEqual(updates.stopAllocationBaseline.receipt, allOnR2);
    assert.deepEqual(updates.refundAllocationBaseline, allOnR2);
  });
  await check('#56 the local relink stores those baselines', async () => {
    const f = loadBrowserSource();
    const ad = stoppedAd();
    f.state.ads = [ad];
    f.state.receipts = ['R1', 'R2'].map(id => ({ id, recordType: 'receipt', customerId: 'c1', status: 'Paid', isPaid: true, amountUSD: 100 }));
    const stored = [];
    f.sandbox.updateRecord = async (array, id, data) => { stored.push(plain(data)); return true; };
    assert.equal(await f.sandbox.applyLocalReceiptRelink(ad, { paid: [{ receiptId: 'R2', amountUSD: 40 }], due: [] }), true);
    assert.deepEqual(stored[0].receiptAllocations, [{ receiptId: 'R2', amountUSD: 40 }]);
    assert.deepEqual(stored[0].stopAllocationBaseline.receipt, allOnR2);
    assert.deepEqual(stored[0].refundAllocationBaseline, allOnR2);
  });
  await check('#56 unchanged: one new receipt still takes the baseline; two receipts left keep it (as the server)', () => {
    const f = loadBrowserSource();
    const moved = plain(f.sandbox._relinkBaselineUpdates(stoppedAd(), { paid: [{ receiptId: 'R2', amountUSD: 16 }, { receiptId: 'R3', amountUSD: 24 }], due: [] }));
    assert.deepEqual(moved.stopAllocationBaseline.receipt, [{ receiptId: 'R3', amountUSD: 30 }, { receiptId: 'R2', amountUSD: 20 }]);
    const three = { ...stoppedAd(), receiptAllocations: [{ receiptId: 'R1', amountUSD: 10 }, { receiptId: 'R2', amountUSD: 15 }, { receiptId: 'R3', amountUSD: 15 }] };
    assert.deepEqual(plain(f.sandbox._relinkBaselineUpdates(three, { paid: [{ receiptId: 'R2', amountUSD: 20 }, { receiptId: 'R3', amountUSD: 20 }], due: [] })), {});
  });

  // ---------- #57 ----------
  await check('#57 after a failed top-up save, a Save that only corrects the day sends the new day under a new key', async () => {
    const f = loadBrowserSource();
    const { sandbox, state, run } = f;
    run(ESCAPE);
    sandbox.console = { ...sandbox.console, error() {} };
    let seed = 0;
    sandbox.crypto.getRandomValues = arr => { for (let i = 0; i < arr.length; i += 1) arr[i] = (seed++ * 37 + i) & 255; return arr; };
    const ad = paidAd({ id: 'adT', amountUSD: 100, amountLocal: 500, receiptAllocations: [{ receiptId: 'r1', amountUSD: 100 }] });
    Object.assign(state, { serverMode: true, ads: [ad],
      receipts: [{ id: 'r1', recordType: 'receipt', customerId: 'c1', status: 'Paid', isPaid: true, amountUSD: 200, amountLocal: 1000,
        exchangeRate: 5, serialNumber: '1001', payments: [], transfers: [], _lastModified: 1 }] });
    const notes = [];
    sandbox.showNotification = (title, message, type) => notes.push({ title, message, type });
    sandbox.closeModal = () => { state.activeModal = null; };
    const dom = { 'topup-amount': field('topup-amount', '20'), 'topup-date': field('topup-date', '2026-12-11'),
      'topup-extend-days': field('topup-extend-days', ''), 'topup-note': field('topup-note', 'Top-up') };
    sandbox.document.getElementById = id => dom[id] || null;
    const sent = [];
    let answer = 'network';
    sandbox.apiMutateAd = async payload => {
      sent.push(plain(payload));
      if (answer === 'network') throw new TypeError('Failed to fetch');
      return { ad: { id: payload.adId, data: { ...ad, ...payload.data, id: payload.adId, _lastModified: ad._lastModified + 1 } }, updatedReceipts: [] };
    };
    state.activeModal = 'top-ups';
    state.modalData = ad;
    run('tempTopUps = []');
    await run('saveTopUps()');
    assert.equal(sent.length, 1);
    assert.equal(notes.at(-1).title, 'Top-ups Not Saved');
    dom['topup-date'].value = '2026-12-10';
    answer = 'ok';
    await run('saveTopUps()');
    assert.equal(sent.length, 2);
    assert.equal(sent[1].data.topUps[0].date, '2026-12-10T00:00:00.000Z', 'before: the old day 2026-12-11 was resent');
    assert.notEqual(sent[1].idempotencyKey, sent[0].idempotencyKey, 'before: the first attempt (and its key) was replayed');
    assert.equal(sent[1].expectedLastModified, ad._lastModified, 'the version is unchanged: a first save that went through answers 409');
  });
  await check('#57 a retry keeps its attempt when only press-time stamps differ (empty date box, growth row, history); any changed day is a new one', () => {
    const f = loadBrowserSource();
    const data = stamp => ({ topUps: [{ date: '2026-12-01T00:00:00.000Z', amount: 10 }, { date: `2026-12-11T09:30:${stamp}.000Z`, amount: 20 }],
      amountAdjustments: [{ delta: 5, date: `2026-12-11T09:30:${stamp}.000Z` }], editHistory: [{ editedAt: `2026-12-11T09:30:${stamp}.000Z`, changes: [] }] });
    const first = f.sandbox.getAdMutationAttempt('update', 'adT', 7, data('12'));
    assert.equal(f.sandbox.getAdMutationAttempt('update', 'adT', 7, data('15')), first);
    // A retry past UTC midnight (02:00 in Tripoli): a new key would answer a false 409 "add your top-up again".
    const pastMidnight = { ...data('15'), topUps: [data('15').topUps[0], { date: '2026-12-12T00:00:03.000Z', amount: 20 }] };
    assert.equal(f.sandbox.getAdMutationAttempt('update', 'adT', 7, pastMidnight), first, 'an empty box\'s press time on the next day');
    const otherDay = f.sandbox.getAdMutationAttempt('update', 'adT', 7, { ...data('15'), topUps: [{ date: '2026-12-02T00:00:00.000Z', amount: 10 }, data('15').topUps[1]] });
    assert.notEqual(otherDay, first, 'an older top-up\'s day is data too');
  });

  // ---------- #58 ----------
  await check('#58 Edit Ad on an old ad stored without a status saves (no guessed status, no history row)', async () => {
    const legacy = paidAd();
    delete legacy.status;
    const t = adApp(legacy);
    const errors = await t.editAd({ ...DATES });
    assert.deepEqual(errors.map(note => note.message), [], 'before: "Ad status changes require their dedicated workflow" (405)');
    assert.equal(t.sent.length, 1);
    assert.equal('status' in t.sent[0].data, false, 'before: status "Active" was sent');
    assert.equal(t.current().status, 'Active', 'the server stamps Active on the saved row');
    assert.ok(!(t.sent[0].data.editHistory || []).some(entry => entry.changes.some(change => change.field === 'Ad Status')), 'no "Ad Status: Active -> Active" row');
  });
  await check('#58 unchanged: an ad with a status still echoes it', async () => {
    const t = adApp(paidAd({ status: 'Active' }));
    const errors = await t.editAd({ ...DATES });
    assert.deepEqual(errors, []);
    assert.equal(t.sent[0].data.status, 'Active');
  });

  // ---------- #59 ----------
  await check('#59 shortening an ad to one day (Days 0) sends days 0 and Edit Ad reopens with 0', async () => {
    const t = adApp(paidAd());
    const errors = await t.editAd({ 'ad-start-date': '2026-07-01', 'ad-end-date': '2026-07-01', 'ad-days': '0' });
    assert.deepEqual(errors, []);
    assert.equal(t.sent[0].data.days, 0, 'before: days was left out and the server kept 5');
    assert.equal(t.current().days, 0);
    assert.equal(inputValue(t.reopen(), 'ad-days'), '0', 'before: Days 5 beside identical dates');
  });
  await check('#59 an empty Days box sends null, and Edit Ad reopens with the days the dates give', async () => {
    const t = adApp(paidAd());
    await t.editAd({ 'ad-start-date': '2026-07-01', 'ad-end-date': '2026-07-03', 'ad-days': '' });
    assert.equal(Object.prototype.hasOwnProperty.call(t.sent[0].data, 'days'), true, 'before: left out');
    assert.equal(t.sent[0].data.days, null);
    assert.equal(inputValue(t.reopen(), 'ad-days'), '2');
  });
  await check('#59 a typed duration is sent as typed (unchanged); a stray negative is sent as the 0 the end date already shows', async () => {
    const t = adApp(paidAd());
    await t.editAd({ 'ad-start-date': '2026-07-01', 'ad-end-date': '2026-07-08', 'ad-days': '7' });
    assert.equal(t.sent[0].data.days, 7);
    const n = adApp(paidAd());
    await n.editAd({ 'ad-start-date': '2026-07-01', 'ad-end-date': '2026-07-01', 'ad-days': '-3' });
    assert.equal(n.sent[0].data.days, 0);
  });

  // ---------- #60 ----------
  await check('#60 deleting a customer unlinks a page that names it only in the old scalar customerId', async () => {
    const f = loadBrowserSource();
    f.state.customers = [{ id: 'c1', name: 'Gone' }, { id: 'c2', name: 'Kept' }];
    f.state.pages = [
      { id: 'p1', name: 'Merged page', customerId: 'c1', _lastModified: 1 },
      { id: 'p2', name: 'Shared page', customerIds: ['c1', 'c2'], _lastModified: 1 },
      { id: 'p3', name: 'Other page', customerId: 'c2', _lastModified: 1 }
    ];
    await f.sandbox.deleteCustomer('c1');
    assert.equal(f.state.customers.find(c => c.id === 'c1')._deleted, true, 'the customer is deleted');
    const page = id => f.state.pages.find(p => p.id === id);
    assert.deepEqual(plain(f.sandbox.getPageCustomerIds(page('p1'))), [], 'before: still owned by the deleted c1');
    assert.deepEqual(plain(page('p1').customerIds), [], 'the written array replaces the old scalar');
    assert.deepEqual(plain(page('p2').customerIds), ['c2']);
    assert.deepEqual(plain(f.sandbox.getPageCustomerIds(page('p3'))), ['c2'], 'another customer\'s page is untouched');
    assert.equal(page('p3').customerIds, undefined);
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
