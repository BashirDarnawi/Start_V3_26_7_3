#!/usr/bin/env node
// Bug hunt round 5, src/13-filters-helpers.js, run against the authoritative src/ fragments.
//
// #34 The pooled-rate LYD fallback for an old paid ad stored without allocation arrays never ran:
//     load normalization adds empty arrays, so the ad's LYD cost was priced at today's default rate
//     and a customer settled in dollars showed a false LYD balance that moved with that rate.
// #35 editAd, manageRefund and saveRefund checked own-ad permission against creatorId only (the
//     top-up and photo gates preferred a stale creatorId): the server authorizes created_by first.
// #36 Mark Delivered took the server's 0.001 "no rate" placeholder as the receipt's own rate, so a
//     dollar collection was recorded as 0.001 x the dollars in LYD. A stored junk 1 stays the seed:
//     the server's completion truth converts dollar rows priced at it back at the debt's own ratio.
// #38 The main-photo picker ignored every tap once a live-sync delta replaced the loaded ad with a
//     newer row that carries no photos: it now redraws from that row instead of returning silently.
// #39 Mark Delivered on a receipt the office was paid for mid-delivery showed the gross debt,
//     pre-filled the office's payment as the driver's collection, and (local mode) a save of the
//     true 0 erased the office payment.
// #40 Save Split Payments renumbered a receipt whose methods did not change (a Sadad paper 5521 -> E1).
// #41 Switching a Cash receipt's rows to LTT kept its paper number, so the S counter jumped (S8001).
//
// Run: node scripts/bughunt/r5-13_filters_helpers.test.js   (exits 1 when any check fails)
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
const escape = "Security.escapeHtml = s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\"/g, '&quot;')";

// ---------- #34 ----------
// An old customer: $110 paid as 1100 LYD (rate 10); an ad from before allocations existed, $100 spent, no
// payment fields (reads as paid), no receipt link, no stored LYD or rate, no allocation arrays.
function legacyCustomer({ ad = {}, receipts } = {}) {
  const f = loadBrowserSource();
  const { state, run } = f;
  state.defaultExchangeRate = 7;
  state.receipts = receipts || [{ id: 'r1', customerId: 'c1', status: 'Paid', isPaid: true, amountUSD: 110, amountLocal: 1100, exchangeRate: 10, createdAt: '2025-01-01' }];
  state.ads = [{ id: 'a1', customerId: 'c1', status: 'Completed', amountUSD: 100, spentUSD: 100, startDate: '2025-01-02', ...ad }];
  run('migrateOldDataFormats({ persist: false, numberRecords: false })');
  const stats = () => run('getCustomerStats("c1")');
  const indexed = () => { f.sandbox.__idx = run('buildCustomerStatsIndex()'); return run('getCustomerStats("c1", __idx)'); };
  return { ...f, stats, indexed };
}

// ---------- #35 ----------
// A Sales Agent (ads: view, viewOwn, add, editOwn; viewPhotos so the main-photo gate reaches the creator check).
// The server sends created_by as createdBy; creatorId comes only from the stored data: a1 has none, a2 kept a
// stale one (server/test_legacy_ad_creator.py's shape).
function ownAdFixture(userId) {
  const f = loadBrowserSource();
  const { sandbox, state } = f;
  const agent = { id: userId, role: 'Staff', permissions: { ads: ['view', 'viewOwn', 'add', 'editOwn', 'viewPhotos'] } };
  state.currentUser = agent;
  state.users = [agent];
  const base = { customerId: 'c1', amountUSD: 20, isPaid: true, paymentStatus: 'paid', status: 'Active', recordType: 'ad',
    receiptAllocations: [], dueAllocations: [], _lastModified: 5 };
  state.ads = [{ id: 'a1', ...base, createdBy: 'u1' }, { id: 'a2', ...base, createdBy: 'u1', creatorId: 'u9' }];
  const notes = [];
  sandbox.showNotification = (title, message, type) => notes.push({ title, message, type });
  sandbox.renderModal = () => {};
  sandbox.updateUrlParams = () => {};
  const denied = () => notes.filter(n => /Access Denied/.test(n.title)).length;
  return { ...f, notes, denied };
}

// ---------- #36 / #39 (delivery completion) ----------
const PHOTO = `data:image/jpeg;base64,${'A'.repeat(64)}`;
function completionFixture(receipt, { serverMode = false } = {}) {
  const f = loadBrowserSource();
  const { sandbox, state, run } = f;
  run(escape);
  run('RenderQueue.schedule = () => {};');
  state.serverMode = serverMode;
  state.customers = [{ id: 'c1', name: 'Ali' }];
  state.receipts = [{ id: 'r1', recordType: 'receipt', customerId: 'c1', createdBy: 'admin', tempReceiptNo: 'D1', receiptType: 'DELIVERY_TEMP',
    deliveryStatus: 'In Progress', deliveryPersonId: 'admin', transfers: [], _lastModified: 7, ...receipt }];
  const notes = [];
  sandbox.showNotification = (title, message, type) => notes.push({ title, message, type });
  return { ...f, notes };
}
// What the driver typed on the open form: `collected` LYD in one Cash (LYD) row, no fee, number 88002.
function typed(f, collected) {
  const { sandbox, run } = f;
  run(`getPaymentTotalsFromDom = () => ({ totalR1: ${collected}, totalR2: 0 }); _readDeliveryFeeLyd = () => 0; _readDeliveryFeePaidBy = () => 'customer';`);
  run(`_readDeliveryPaymentRows = () => ${collected > 0 ? `[{ method: 'Cash (LYD)', amount: ${collected}, rate: 1, rate2: 5 }]` : '[]'};`);
  const field = value => ({ value, dataset: { imageData: PHOTO, receiptId: 'r1' }, disabled: false, remove() {} });
  const els = { 'delivery-final-receipt-no': field('88002'), 'delivery-receipt-image-data': field(''), 'delivery-driver-notes': field(''),
    'delivery-fee-method': field('Cash (LYD)'), 'delivery-complete-submit': field(''), 'delivery-complete-modal': field('') };
  sandbox.document.getElementById = id => els[id] || null;
}
// The office settled it while the driver had it: Paid (office), its payment row, delivery still In Progress.
const paidInOffice = { status: 'Paid', isPaid: true, amountUSD: 100, amountLocal: 500, exchangeRate: 5, debtAmountLocal: 500, debtAmountUSD: 100,
  statusDetail: { notPaidCollection: 'delivery', paidCollection: 'office' },
  payments: [{ method: 'Cash (LYD)', amount: 500, rate: 1, rate2: 5, collectionType: 'office' }], paymentMethod: 'Cash (LYD)' };
const MONEY_FIELDS = ['paymentResult', 'overpaidAmount', 'remainingDue', 'amountLocal', 'amountUSD', 'status', 'isPaid', 'payments', 'paymentMethod'];

// ---------- #40 / #41 (Save Split Payments) ----------
// Manage Split Payments open on stored receipt `id` with these rows on screen; returns the PATCH (or null).
async function splitSave(receipts, id, rows) {
  const f = loadBrowserSource();
  const { sandbox, state, run } = f;
  state.receipts = receipts.map(r => ({ recordType: 'receipt', customerId: 'c1', createdBy: 'admin', status: 'Paid', isPaid: true,
    deliveryStatus: 'Office', transfers: [], _lastModified: 1, ...r }));
  const dom = rows.map(row => {
    const values = { '.split-method': row.method, '.split-amount': String(row.amount), '.split-rate': String(row.rate),
      '.split-rate2': String(row.rate2), '.split-collection': row.collectionType || 'office', '.split-delivery-person': '' };
    return { querySelector: sel => (sel in values ? { value: values[sel] } : null) };
  });
  sandbox.document.getElementById = elId => (elId === 'split-payments-receipt-id' ? { value: id } : null);
  sandbox.document.querySelectorAll = sel => (sel === '.split-payment-item' ? dom : []);
  const notes = [];
  sandbox.showNotification = (title, message, type) => notes.push({ title, message, type });
  sandbox.closeModal = () => {};
  const saved = [];
  sandbox.updateRecord = async (array, recordId, record) => { saved.push(plain(record)); return true; };
  await run('saveSplitPayments()');
  return { patch: saved[0] || null, notes, run, state };
}

(async () => {
  // ---------- #34 ----------
  await check('#34 an old paid rowless ad is priced at the customer\'s pooled paid rate after load normalization (plain and indexed)', () => {
    const { state, run, stats, indexed } = legacyCustomer();
    assert.equal(state.ads[0]._legacyRowless, true, 'fixture: the load marks the ad as stored without arrays');
    assert.ok(Array.isArray(state.ads[0].receiptAllocations), 'fixture: the load added the arrays');
    for (const s of [stats(), indexed()]) {
      assert.equal(s.balanceUSD, 10);
      assert.equal(s.totalSpentLYD, 1000, `before: 700 (today's rate 7), got ${s.totalSpentLYD}`);
      assert.equal(s.balanceLYD, 100, `before: +400.00 LYD, got ${s.balanceLYD}`);
    }
    assert.deepEqual(plain(run('customerBalanceView(getCustomerStats("c1"))')), { sign: 1, usd: 10, lyd: 100 });
    // Nothing about the customer changed: today's rate must not move the LYD balance.
    state.defaultExchangeRate = 7.5;
    assert.equal(stats().balanceLYD, 100, 'before: +250 after the admin changed the default rate');
  });

  await check('#34 a USD-settled legacy customer shows no LYD balance either', () => {
    const { stats } = legacyCustomer({
      receipts: [{ id: 'r1', customerId: 'c1', status: 'Paid', isPaid: true, amountUSD: 100, amountLocal: 1000, exchangeRate: 10, createdAt: '2025-01-01' }]
    });
    const s = stats();
    assert.deepEqual([s.balanceUSD, s.totalSpentLYD, s.balanceLYD], [0, 1000, 0], `before: LYD balance +300 beside $0.00 (got ${JSON.stringify([s.balanceUSD, s.totalSpentLYD, s.balanceLYD])})`);
  });

  await check('#34 a modern ad saved with empty arrays still uses its own rate, and a sub-cent paid residue never prices the spend', () => {
    // Modern (stored with arrays, so no marker): unchanged, the ad/debt rate.
    const modern = legacyCustomer({ ad: { paymentStatus: 'paid', isPaid: true, receiptAllocations: [], dueAllocations: [] } });
    assert.equal(modern.state.ads[0]._legacyRowless, undefined);
    assert.equal(modern.stats().totalSpentLYD, 700);
    // Paid $0.1 + $0.2 and transferred $0.3 out: float residue (4.4e-17 USD, -4.4e-16 LYD) is no pooled rate.
    const residue = legacyCustomer({
      receipts: [
        { id: 'r1', customerId: 'c1', status: 'Paid', isPaid: true, amountUSD: 0.1, amountLocal: 0.7, exchangeRate: 7, createdAt: '2025-01-01',
          transfers: [{ amountUSD: 0.3, amountLocal: 2.1 }] },
        { id: 'r2', customerId: 'c1', status: 'Paid', isPaid: true, amountUSD: 0.2, amountLocal: 1.4, exchangeRate: 7, createdAt: '2025-01-01' }
      ]
    });
    const s = residue.stats();
    assert.ok(s.totalPaidUSD > 0 && s.totalPaidUSD < 1e-9, `fixture: a positive float residue (${s.totalPaidUSD})`);
    assert.equal(s.totalSpentLYD, 700, `the residue's ratio priced the spend: ${s.totalSpentLYD}`);
  });

  // ---------- #35 ----------
  await check('#35 an editOwn user opens Edit on the older ads the server says they created (createdBy first)', async () => {
    const { run, state, denied, notes } = ownAdFixture('u1');
    await run("editAd('a1')");
    assert.equal(state.activeModal, 'ad', `createdBy-only ad: ${JSON.stringify(notes)}`);
    state.activeModal = null;
    await run("editAd('a2')");
    assert.equal(state.activeModal, 'ad', 'stale creatorId u9: the real creator was locked out');
    assert.equal(denied(), 0);
  });

  await check('#35 the stale creatorId no longer opens a form the server refuses (edit, refund, top-up, main photo)', async () => {
    const { sandbox, run, state, denied } = ownAdFixture('u9');
    await run("editAd('a2')");
    run("manageRefund('a2')");
    run("manageTopUps('a2')");
    await run("openAdPrimaryPhotoPicker('a2')");
    assert.equal(state.activeModal, null, `a form opened for u9: ${state.activeModal}`);
    assert.equal(denied(), 4);
    // Defense in depth: a restored refund dialog cannot save for u9 either.
    state.modalData = state.ads[1];
    let sent = 0;
    sandbox.saveAdThroughAtomicServer = async () => { sent += 1; return {}; };
    sandbox.updateRecord = async () => { sent += 1; return true; };
    await run('saveRefund()');
    assert.equal(sent, 0);
    assert.equal(denied(), 5);
  });

  await check('#35 the creator opens Refund and Top-ups on their createdBy-only ad and the refund save passes the gate', async () => {
    const { sandbox, run, state, denied, notes } = ownAdFixture('u1');
    run("manageRefund('a1')");
    assert.equal(state.activeModal, 'refund', JSON.stringify(notes));
    state.activeModal = null;
    run("manageTopUps('a2')");
    assert.equal(state.activeModal, 'top-ups', JSON.stringify(notes));
    state.activeModal = 'refund';
    state.modalData = state.ads[0];
    const fields = { 'refund-type': 'None', 'refund-amount': '0', 'refund-status': 'Pending' };
    sandbox.document.getElementById = id => (id in fields ? { value: fields[id] } : null);
    sandbox.buildServerAdMutationData = updates => updates;
    sandbox.closeModal = () => {};
    let saved = 0;
    sandbox.updateRecord = async () => { saved += 1; return true; };
    await run('saveRefund()');
    assert.equal(denied(), 0, JSON.stringify(notes));
    assert.equal(saved, 1, 'the refund save stopped at the permission gate');
  });

  // ---------- #36 ----------
  await check('#36 a receipt stored at the 0.001 placeholder seeds today\'s rate, never 0.001; a stored 1 stays the seed the server re-prices', () => {
    for (const exchangeRate of [0.001, '0.001']) {
      const f = completionFixture({ status: 'Not Paid', isPaid: false, amountUSD: 0, amountLocal: 710, exchangeRate, payments: [] });
      f.state.defaultExchangeRate = 7.1;
      f.run("_deliveryCompletionOpen = { id: 'r1', lastMod: 7 }");
      assert.equal(f.run('_deliveryReceiptRate()'), 7.1, `rate ${exchangeRate}: before ${exchangeRate}`);
      // Switching the row to Cash (USD): Rate 1 converts $100 at 7.1 (before: 0.10 LYD).
      assert.equal(f.run("_deliveryDefaultRate1('Cash (USD)')"), 7.1);
      const row = String(f.run("_deliveryPaymentRowHtml({ method: 'Cash (LYD)' })"));
      assert.match(row, /class="payment-rate2[^"]*"[^>]*value="7\.1"/, 'the seeded Rate 2 is today\'s rate');
    }
    // A real stored rate is still the receipt's own (the server credits at it).
    const real = completionFixture({ status: 'Not Paid', isPaid: false, amountUSD: 100, amountLocal: 950, exchangeRate: 9.5, payments: [] });
    real.state.defaultExchangeRate = 7.1;
    real.run("_deliveryCompletionOpen = { id: 'r1', lastMod: 7 }");
    assert.equal(real.run('_deliveryReceiptRate()'), 9.5);
    assert.equal(real.run("_deliveryDefaultRate1('Cash (USD)')"), 9.5);
    // The junk 1 (validate_exchange_rate) on a $50 / 485 LYD debt: server/settlement_truth.py credits a dollar row
    // priced at 1 as its dollars at the debt's 9.7 (PAID_EXACT). Seeded at today's 7.1, $50 was saved UNDERPAID 130 LYD.
    const junk = completionFixture({ status: 'Not Paid', isPaid: false, amountUSD: 50, amountLocal: 485, exchangeRate: 1, payments: [] });
    junk.state.defaultExchangeRate = 7.1;
    junk.run("_deliveryCompletionOpen = { id: 'r1', lastMod: 7 }");
    assert.equal(junk.run("_deliveryDefaultRate1('Cash (USD)')"), 1, 'a stored 1 must stay the dollar row\'s seed');
  });

  // ---------- #38 ----------
  await check('#38 a tap after a live-sync delta dropped the photos redraws the picker from the new row; the next tap saves', async () => {
    const f = loadBrowserSource();
    const { sandbox, state, run } = f;
    run(escape);
    state.serverMode = true;
    const photos = ['/p/a.jpg', '/p/b.jpg', '/p/c.jpg'];
    // The newer revision the poll installed: list-shaped, no photos (mergeMatchingVersionInlineMedia).
    state.ads = [{ id: 'ad1', customerId: 'c1', createdBy: 'admin', status: 'Active', _mediaOmitted: true, _photoCount: 3, _lastModified: 20 }];
    const full = { ...state.ads[0], adPhotos: photos, _mediaOmitted: false };
    delete full._photoCount;
    const loads = [];
    sandbox.ensureEntityMediaLoaded = async (collection, id) => { loads.push(`${collection}/${id}`); state.ads[0] = full; return full; };
    const saves = [];
    sandbox.updateRecord = async (array, id, updates, expected) => { saves.push({ id, updates: plain(updates), expected }); return true; };
    const drawn = [];
    sandbox.document.body.appendChild = el => drawn.push(el);
    const notes = [];
    sandbox.showNotification = (title, message, type) => notes.push({ title, message, type });
    await run("setAdPrimaryPhoto('ad1', 1)");
    assert.deepEqual(saves, [], 'a photo was picked blind against the new revision');
    assert.deepEqual(loads, ['ads/ad1'], 'before: the tap returned silently, nothing reloaded the photos');
    assert.equal(drawn.length, 1, 'the picker was redrawn from the current row');
    assert.equal(drawn[0].id, 'ad-primary-photo-picker');
    assert.equal((String(drawn[0].innerHTML).match(/data-primary-photo-index=/g) || []).length, 3);
    // The tap on the redrawn picker saves against the row it was drawn from.
    await run("setAdPrimaryPhoto('ad1', 1)");
    assert.deepEqual(saves, [{ id: 'ad1', updates: { primaryAdPhotoIndex: 1 }, expected: 20 }]);
    assert.equal(notes.pop()?.title, 'Main photo selected');
  });

  // ---------- #39 ----------
  await check('#39 Mark Delivered on a receipt paid in the office shows nothing to collect and does not pre-fill the office payment', async () => {
    const f = completionFixture(paidInOffice);
    const made = [];
    const realCreate = f.sandbox.document.createElement;
    f.sandbox.document.createElement = tag => { const el = realCreate(tag); made.push(el); return el; };
    await f.run("openReceiptDeliveryCompletionModal('r1')");
    const modal = made.find(el => el.id === 'delivery-complete-modal');
    assert.ok(modal, `the dialog was not built: ${JSON.stringify(f.notes)}`);
    const html = String(modal.innerHTML);
    assert.match(html, /id="delivery-complete-debt"[^>]*>0\.00 LYD</, 'before: "Debt due: 500.00 LYD"');
    const amounts = [...html.matchAll(/class="payment-amount[^"]*"[^>]*value="([^"]*)"/g)].map(m => m[1]);
    assert.deepEqual(amounts, [''], `before: the office's 500 pre-filled as collected (${JSON.stringify(amounts)})`);
    // The driver collects nothing: PAID EXACT, never "UNDERPAID (500 remaining)".
    const nodes = { 'delivery-complete-modal': { dataset: { receiptId: 'r1' } }, 'delivery-collected-total': {}, 'delivery-fee-compare': {}, 'delivery-debt-compare': {} };
    f.sandbox.document.getElementById = id => nodes[id] || null;
    f.run('getPaymentTotalsFromDom = () => ({ totalR1: 0, totalR2: 0 }); _readDeliveryFeeLyd = () => 0;');
    f.run('updateReceiptDeliveryCompletionComputed()');
    assert.equal(nodes['delivery-debt-compare'].textContent, 'Payment: PAID EXACT');
  });

  await check('#39 local mode: completing an office-paid receipt keeps its payment; the driver holds nothing', async () => {
    for (const [receipt, label] of [[paidInOffice, 'both flags'], [{ ...paidInOffice, isPaid: undefined }, 'status only'], [{ ...paidInOffice, status: undefined }, 'isPaid only']]) {
      const f = completionFixture(receipt);
      typed(f, 0);
      const saved = [];
      f.sandbox.updateRecord = async (array, id, updates) => { saved.push(plain(updates)); return true; };
      await f.run("submitReceiptDeliveryCompletion('r1')");
      assert.equal(saved.length, 1, `${label}: ${JSON.stringify(f.notes)}`);
      const sent = saved[0];
      for (const key of MONEY_FIELDS) assert.ok(!(key in sent), `${label}: ${key} was written (${JSON.stringify(sent[key])}); before: amounts 0, payments []`);
      assert.equal(sent.amountCollectedFromCustomer, 0);
      assert.equal(sent.deliveryStatus, 'Delivered');
      assert.equal(sent.finalReceiptNo, '88002');
    }
  });

  await check('#39 server mode sends the same office-paid completion; a Not Paid receipt still sends its collection', async () => {
    const f = completionFixture(paidInOffice, { serverMode: true });
    typed(f, 500);
    const sent = [];
    f.sandbox.apiPatchEntity = async (collection, id, updates) => { sent.push(plain(updates)); return { data: { ...f.state.receipts[0], ...updates, _lastModified: 8 } }; };
    f.sandbox.refreshAdsAfterReceiptServerCascade = async () => ({ consistent: true });
    await f.run("submitReceiptDeliveryCompletion('r1')");
    assert.equal(sent.length, 1, JSON.stringify(f.notes));
    for (const key of MONEY_FIELDS) assert.ok(!(key in sent[0]), `${key} sent`);
    assert.equal(sent[0].amountCollectedFromCustomer, 0, 'the office holds the money, not the driver');
    assert.equal(sent[0].deliveryHistory.pop().amountCollectedFromCustomer, 500, 'the trail keeps what was typed');
    // Guard: a Not Paid delivery is unchanged.
    const unpaid = completionFixture({ status: 'Not Paid', isPaid: false, amountUSD: 100, amountLocal: 500, exchangeRate: 5, payments: [],
      statusDetail: { notPaidCollection: 'delivery' } });
    typed(unpaid, 500);
    const saved = [];
    unpaid.sandbox.updateRecord = async (array, id, updates) => { saved.push(plain(updates)); return true; };
    await unpaid.run("submitReceiptDeliveryCompletion('r1')");
    assert.deepEqual([saved[0].status, saved[0].isPaid, saved[0].amountLocal, saved[0].amountCollectedFromCustomer, saved[0].paymentResult],
      ['Paid', true, 500, 500, 'PAID_EXACT']);
  });

  // ---------- #40 ----------
  const sadad = { id: 'rS', serialNumber: '5521', finalReceiptNo: '5521', paymentMethod: 'Sadad', amountUSD: 100, amountLocal: 500, exchangeRate: 5,
    deliveryStatus: 'Delivered', payments: [{ method: 'Sadad', amount: 500, rate: 1, rate2: 5, collectionType: 'delivery' }] };
  await check('#40 an untouched Save Split Payments keeps a paper number (Sadad 5521, legacy Bank Transfer 9876)', async () => {
    const one = await splitSave([sadad], 'rS', sadad.payments);
    assert.ok(one.patch, JSON.stringify(one.notes));
    assert.ok(!('serialNumber' in one.patch) && !('finalReceiptNo' in one.patch), `before: renumbered to ${one.patch.serialNumber}`);
    assert.deepEqual([one.patch.amountUSD, one.patch.amountLocal], [100, 500]);
    // A second row with the same method is no method change either.
    const two = await splitSave([sadad], 'rS', [{ ...sadad.payments[0], amount: 300 }, { ...sadad.payments[0], amount: 200 }]);
    assert.ok(two.patch && !('serialNumber' in two.patch), JSON.stringify(two.patch));
    const bank = { id: 'rB', serialNumber: '9876', finalReceiptNo: '9876', paymentMethod: 'Bank Transfer', amountUSD: 100, amountLocal: 0, exchangeRate: 5,
      payments: [{ method: 'Bank Transfer', amount: 500, rate: 0, rate2: 5, collectionType: 'bank' }] };
    const legacy = await splitSave([bank], 'rB', bank.payments);
    assert.ok(legacy.patch && !('serialNumber' in legacy.patch), `before: B1 (${JSON.stringify(legacy.patch)})`);
  });

  await check('#40 a real method change still takes the new group\'s number, and a blank number is still filled', async () => {
    const cash = { id: 'rC', serialNumber: '1234', finalReceiptNo: '1234', paymentMethod: 'Cash (LYD)', amountUSD: 100, amountLocal: 500, exchangeRate: 5,
      payments: [{ method: 'Cash (LYD)', amount: 500, rate: 1, rate2: 5, collectionType: 'office' }] };
    const moved = await splitSave([cash], 'rC', [{ method: 'Bank Transfer (LYD)', amount: 500, rate: 1, rate2: 5, collectionType: 'bank' }]);
    assert.deepEqual([moved.patch?.serialNumber, moved.patch?.finalReceiptNo], ['B1', 'B1'], JSON.stringify(moved.notes));
    const blank = await splitSave([{ ...sadad, id: 'rE', serialNumber: '', finalReceiptNo: '' }], 'rE', sadad.payments);
    assert.equal(blank.patch?.serialNumber, 'E1');
  });

  // ---------- #41 ----------
  await check('#41 a Cash paper number moved to LTT takes the next S number, so the S counter never jumps to S8001', async () => {
    const s40 = { id: 'r40', serialNumber: 'S40', finalReceiptNo: 'S40', paymentMethod: 'LTT', amountUSD: 10, amountLocal: 0, exchangeRate: 5,
      payments: [{ method: 'LTT', amount: 50, rate: 0, rate2: 5, collectionType: 'office' }] };
    const cash = { id: 'rC', serialNumber: '8000', finalReceiptNo: '8000', paymentMethod: 'Cash (LYD)', amountUSD: 100, amountLocal: 500, exchangeRate: 5,
      payments: [{ method: 'Cash (LYD)', amount: 500, rate: 1, rate2: 5, collectionType: 'office' }] };
    const { patch, notes, run, state } = await splitSave([s40, cash], 'rC', [{ method: 'LTT', amount: 500, rate: 0, rate2: 5, collectionType: 'office' }]);
    assert.ok(patch, JSON.stringify(notes));
    assert.deepEqual([patch.serialNumber, patch.finalReceiptNo], ['S41', 'S41'], `before: kept 8000 (${patch.serialNumber})`);
    Object.assign(state.receipts[1], patch);
    assert.equal(run("getNextAutoSerialNumber('Libyana')"), 'S42', 'before: S8001');
  });

  await check('#41 a stored S-group receipt with an old bare-digit number keeps it when moved within the group', async () => {
    const ltt = { id: 'rL', serialNumber: '700', finalReceiptNo: '700', paymentMethod: 'LTT', amountUSD: 10, amountLocal: 0, exchangeRate: 5,
      payments: [{ method: 'LTT', amount: 50, rate: 0, rate2: 5, collectionType: 'office' }] };
    const { patch, notes } = await splitSave([ltt], 'rL', [{ method: 'Libyana', amount: 50, rate: 0.7, rate2: 5, collectionType: 'office' }]);
    assert.ok(patch, JSON.stringify(notes));
    assert.ok(!('serialNumber' in patch), `renumbered to ${patch.serialNumber}`);
  });

  if (failures) {
    console.error(`${failures} check(s) failed.`);
    process.exit(1);
  }
  console.log('All checks passed.');
})();
