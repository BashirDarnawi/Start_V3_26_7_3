#!/usr/bin/env node
// Bug hunt f06-client-top-ups (lens-dates-time#2, src-main-63#2, src-main-69#7).
//
// 1. A stored initialAmountUSD of 0 is a real top-up base. Edit Ad stores it when the budget comes down
//    to the top-up total or below (the client rebase and the server's _financial_derive_ad both clamp
//    at 0). saveTopUps, the live preview and the Manage Top-ups header read
//    `initialAmountUSD || amountUSD`, so the 0 fell back to amountUSD, which already holds every
//    top-up, and the next top-up counted them twice. The server (base = initialAmountUSD when it is
//    not None, else amount minus the stored top-ups) refused the save with "Top-up allocations do not
//    match the server total"; local mode saved the inflated amount and charged the receipt for it.
// 2. saveTopUps leaves initialAmountUSD/initialEndDate on the ad after its last top-up is removed, but
//    Edit Ad rebased them only while the ad had top-ups. An edit made after that was undone by the next
//    top-up: the end date in both modes, the amount and the receipt money in local mode.
//
// Runs the authoritative src/ fragments (not the generated bundles) in the node vm harness.
// Exits 1 when any check fails.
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

const DAY = 86400000;
const cents = value => Math.round(value * 100) / 100;
const sum = (rows, key) => cents((rows || []).reduce((total, row) => total + (parseFloat(row && row[key]) || 0), 0));
const day = iso => String(iso || '').slice(0, 10);
const topUp = (amount, extendDays, note) => ({ date: '2026-11-02T00:00:00.000Z', amount, extendDays, note });

// The rules /api/ads/mutate applies (server/main.py), so a server-mode check sees what the server would
// store or refuse. Ordinary edit (_financial_derive_ad): the request is merged over the stored row, the
// amount comes from the paid allocations and initialAmountUSD is derived (a sent one is ignored), every
// other sent field (initialEndDate included) is kept. Top-up: base = initialAmountUSD when it is not
// None, else max(amount - stored top-ups, 0); the allocations must equal base + the new top-ups; the
// end date is (initialEndDate or endDate) + the new list's extension days.
function serverOrdinaryEdit(existing, data) {
  const saved = { ...existing, ...data };
  saved.amountUSD = sum(saved.receiptAllocations, 'amountUSD');
  saved.initialAmountUSD = Math.max(0, cents(saved.amountUSD - sum(saved.topUps, 'amount')));
  return saved;
}
function serverTopUp(existing, data) {
  const base = existing.initialAmountUSD !== undefined && existing.initialAmountUSD !== null
    ? cents(parseFloat(existing.initialAmountUSD) || 0)
    : Math.max(0, cents((parseFloat(existing.amountUSD) || 0) - sum(existing.topUps, 'amount')));
  const expected = cents(base + sum(data.topUps, 'amount'));
  if (sum(data.receiptAllocations, 'amountUSD') !== expected) {
    throw Object.assign(new Error('Top-up allocations do not match the server total'), { status: 400 });
  }
  const saved = { ...existing, ...data, amountUSD: expected, initialAmountUSD: base };
  const baseEnd = existing.initialEndDate || existing.endDate;
  if (baseEnd) {
    const days = (data.topUps || []).reduce((total, t) => total + (parseInt(t.extendDays, 10) || 0), 0);
    saved.initialEndDate = new Date(baseEnd).toISOString();
    saved.endDate = new Date(new Date(baseEnd).getTime() + days * DAY).toISOString();
  }
  return saved;
}

// One fixture per check: a paid ad funded by receipt r1 ($200), an Admin, and either local mode or
// server mode answered by the rules above.
function fixture(ad, { serverMode = false } = {}) {
  const loaded = loadBrowserSource();
  const { sandbox, state, run } = loaded;
  run("Security.escapeHtml = s => String(s ?? '')");
  sandbox.URLSearchParams = URLSearchParams;
  sandbox.console = { ...sandbox.console, error() {} };
  let seed = 0;
  sandbox.crypto.getRandomValues = arr => { for (let i = 0; i < arr.length; i += 1) arr[i] = (seed++ * 37 + i) & 255; return arr; };
  Object.assign(state, {
    serverMode,
    currentUser: { id: 'admin', role: 'Admin', name: 'Admin', permissions: {} },
    customers: [{ id: 'c1', name: 'Customer', createdBy: 'admin', _lastModified: 1 }],
    pages: [{ id: 'pg1', name: 'Page', customerIds: ['c1'], _lastModified: 1 }],
    receipts: [{ id: 'r1', recordType: 'receipt', customerId: 'c1', status: 'Paid', isPaid: true, amountUSD: 200, amountLocal: 1000,
      exchangeRate: 5, serialNumber: '1001', paymentMethod: 'Cash (LYD)', payments: [], transfers: [], _lastModified: 1 }],
    ads: [ad]
  });
  state.users = [state.currentUser];
  const notes = [];
  const sent = [];
  let dom = {};
  sandbox.showNotification = (title, message, type) => notes.push({ title, message, type });
  sandbox.closeModal = () => { state.activeModal = null; state.modalData = null; };
  sandbox.updateUrlParams = () => {};
  sandbox.document.getElementById = id => (Object.prototype.hasOwnProperty.call(dom, id) ? dom[id] : null);
  let version = 1790000000000;
  sandbox.apiMutateAd = async payload => {
    sent.push(JSON.parse(JSON.stringify(payload)));
    const existing = state.ads.find(row => row.id === payload.adId);
    const saved = 'topUps' in payload.data ? serverTopUp(existing, payload.data) : serverOrdinaryEdit(existing, payload.data);
    version += 1000;
    return { ad: { id: payload.adId, data: { ...saved, id: payload.adId, _lastModified: version }, lastModified: version }, updatedReceipts: [] };
  };
  const ad0 = () => state.ads.find(row => row.id === ad.id);
  // Manage Top-ups with this complete working list, then Save.
  async function saveTopUps(list) {
    state.activeModal = 'top-ups';
    state.modalData = ad0();
    dom = {};
    run(`tempTopUps = ${JSON.stringify(list)}`);
    await run('saveTopUps()');
  }
  // Edit Ad with these receipt rows and end date, through the real handleModalSubmit.
  async function editAd({ allocations, endDate }) {
    state.activeModal = 'ad';
    state.modalData = ad0();
    Object.assign(state, { tempAdPhotos: [], tempAdPhotosDirty: false, tempAdPrimaryPhotoDirty: false, tempAdFunding: { allocations } });
    const field = value => ({ value, dataset: {}, classList: { add() {}, remove() {}, contains: () => false } });
    dom = {
      'ad-payment-status': field('paid'), 'ad-collection-method': field(''), 'ad-linked-receipt-id': field(''),
      'ad-start-date': field('2026-11-01'), 'ad-end-date': field(endDate), 'ad-days': field(''),
      'ad-page': field('pg1'), 'ad-customer-id': field('c1')
    };
    await run('handleModalSubmit()');
  }
  // What the Manage Top-ups modal draws (the fake document keeps no tree).
  function drawTopUpsModal(list) {
    const made = [];
    const makeElement = sandbox.document.createElement;
    sandbox.document.createElement = tag => { const el = makeElement(tag); made.push(el); return el; };
    state.activeModal = 'top-ups';
    state.modalData = ad0();
    dom = {};
    run(`tempTopUps = ${JSON.stringify(list)}`);
    sandbox.renderModal();
    sandbox.document.createElement = makeElement;
    return made.map(el => String(el.innerHTML || '')).join('\n');
  }
  // The live preview while an amount is typed in Add New Top-up.
  function typedPreview(list, typedAmount) {
    state.activeModal = 'top-ups';
    state.modalData = ad0();
    run(`tempTopUps = ${JSON.stringify(list)}`);
    const shown = { textContent: '' };
    dom = { 'topup-amount': { value: String(typedAmount) }, 'topup-extend-days': { value: '' }, 'topup-preview-new': shown };
    sandbox._refreshTopUpPreview();
    dom = {};
    return shown.textContent;
  }
  const errors = () => notes.filter(note => note.type === 'error' || note.type === 'warning');
  const used = () => run("getReceiptUsageStats(state.receipts[0]).usedUSD");
  return { ...loaded, notes, sent, ad: ad0, saveTopUps, editAd, drawTopUpsModal, typedPreview, errors, used };
}

function paidAd(fields) {
  return {
    id: 'adX', recordType: 'ad', creatorId: 'admin', createdBy: 'admin', customerId: 'c1', pageId: 'pg1', status: 'Active',
    paymentStatus: 'paid', isPaid: true, collectionMethod: '', refundType: 'None', exchangeRate: 5, deliveryStatus: 'Office',
    dueAllocations: [], mergedPaidAllocations: [], receiptIds: ['r1'], fundingReceiptId: 'r1', receiptId: 'r1',
    adLinks: [], startDate: '2026-11-01T00:00:00.000Z', endDate: '2026-11-10T00:00:00.000Z', topUps: [], _lastModified: 1790000000000,
    ...fields,
    amountLocal: cents((fields.amountUSD || 0) * 5)
  };
}

(async () => {
  console.log('client top-ups (f06):');

  // ---- 1. A $0 base is a base ----
  await check('local: an Edit Ad down to the top-up total stores a $0 base; the next +$10 top-up saves $60 and charges r1 $10, not $60', async () => {
    const t = fixture(paidAd({ amountUSD: 20, receiptAllocations: [{ receiptId: 'r1', amountUSD: 20 }] }));
    const t50 = topUp(50, 0, 'T50');
    await t.saveTopUps([t50]);
    assert.equal(t.ad().amountUSD, 70, 'setup: the first top-up makes the ad $70');
    await t.editAd({ allocations: [{ receiptId: 'r1', amountUSD: 50 }], endDate: '2026-11-10' });
    assert.equal(t.ad().amountUSD, 50, 'setup: Edit Ad brought the ad to $50');
    assert.equal(t.ad().initialAmountUSD, 0, 'setup: the Edit Ad rebase stores a $0 base (50 - the $50 top-up)');
    assert.equal(t.used(), 50);
    t.notes.length = 0;
    await t.saveTopUps([t50, topUp(10, 0, 'T10')]);
    assert.deepEqual(t.errors(), [], 'no refusal');
    assert.equal(t.ad().amountUSD, 60, 'before the fix: the $0 base read as missing gave 50 + 50 + 10 = $110');
    assert.equal(t.ad().initialAmountUSD, 0, 'the $0 base stays $0 (it was rewritten to $50)');
    assert.deepEqual(t.ad().receiptAllocations.map(a => [a.receiptId, a.amountUSD]), [['r1', 60]]);
    assert.equal(t.used(), 60, 'receipt r1 is charged only the new $10');
    assert.ok(t.notes.some(note => note.type === 'success' && note.message.includes('$60.00')), JSON.stringify(t.notes));
  });

  await check('server: a +$10 top-up on an ad the server stores with a $0 base sends allocations equal to the server total ($60), so it is not refused', async () => {
    const t = fixture(paidAd({ amountUSD: 50, initialAmountUSD: 0, topUps: [topUp(50, 0, 'T50')], initialEndDate: '2026-11-10T00:00:00.000Z',
      receiptAllocations: [{ receiptId: 'r1', amountUSD: 50 }] }), { serverMode: true });
    await t.saveTopUps([topUp(50, 0, 'T50'), topUp(10, 0, 'T10')]);
    assert.equal(t.sent.length, 1);
    assert.equal(sum(t.sent[0].data.receiptAllocations, 'amountUSD'), 60, 'before the fix: allocations of $110, refused with "Top-up allocations do not match the server total"');
    assert.deepEqual(t.errors(), [], JSON.stringify(t.notes));
    assert.equal(t.ad().amountUSD, 60);
    assert.equal(t.ad().initialAmountUSD, 0);
  });

  await check('the Manage Top-ups header and the live preview start from the $0 base', async () => {
    const t = fixture(paidAd({ amountUSD: 50, initialAmountUSD: 0, topUps: [topUp(50, 0, 'T50')], initialEndDate: '2026-11-10T00:00:00.000Z',
      receiptAllocations: [{ receiptId: 'r1', amountUSD: 50 }] }));
    const html = t.drawTopUpsModal([topUp(50, 0, 'T50')]);
    assert.ok(html.includes('Original: $0.00'), `before the fix: "Original: $50.00" - ${(html.match(/Original:[^<]*<span[^>]*>[^<]*/) || [''])[0]}`);
    assert.ok(html.includes('<span id="topup-preview-new">$50.00</span>'), (html.match(/Original:[^<]*<span[^>]*>[^<]*/) || [''])[0]);
    assert.equal(t.typedPreview([topUp(50, 0, 'T50')], 10), '$60.00', 'before the fix: the typed $10 previewed $110.00');
  });

  await check('an older ad with top-ups but no stored base: the base is its amount minus its top-ups, as on the server', async () => {
    const legacy = () => paidAd({ amountUSD: 70, topUps: [topUp(20, 0, 'T20')], receiptAllocations: [{ receiptId: 'r1', amountUSD: 70 }] });
    const local = fixture(legacy());
    await local.saveTopUps([topUp(20, 0, 'T20'), topUp(10, 0, 'T10')]);
    assert.equal(local.ad().amountUSD, 80, 'before the fix: the $70 amount (top-up included) was the base, giving $100');
    assert.equal(local.ad().initialAmountUSD, 50);
    assert.equal(local.used(), 80);
    const server = fixture(legacy(), { serverMode: true });
    await server.saveTopUps([topUp(20, 0, 'T20'), topUp(10, 0, 'T10')]);
    assert.equal(sum(server.sent[0].data.receiptAllocations, 'amountUSD'), 80, 'the server expects max(70 - 20, 0) + 30');
    assert.deepEqual(server.errors(), [], JSON.stringify(server.notes));
  });

  await check('unchanged: a positive base still adds every top-up, and removing one gives its money back to the receipt', async () => {
    const t = fixture(paidAd({ amountUSD: 70, initialAmountUSD: 50, topUps: [topUp(20, 3, 'T20')], initialEndDate: '2026-11-10T00:00:00.000Z',
      endDate: '2026-11-13T00:00:00.000Z', receiptAllocations: [{ receiptId: 'r1', amountUSD: 70 }] }));
    await t.saveTopUps([topUp(20, 3, 'T20'), topUp(5, 1, 'T5')]);
    assert.equal(t.ad().amountUSD, 75);
    assert.equal(day(t.ad().endDate), '2026-11-14');
    await t.saveTopUps([]);
    assert.equal(t.ad().amountUSD, 50);
    assert.equal(t.ad().initialAmountUSD, 50);
    assert.equal(day(t.ad().endDate), '2026-11-10');
    assert.equal(t.used(), 50);
  });

  // ---- 2. A base left after the last top-up was removed ----
  await check('local: top-up, remove it, Edit Ad to $80 ending Nov 20, then +$5/+3 days gives $85 ending Nov 23 (no $25 back to the receipt)', async () => {
    const t = fixture(paidAd({ amountUSD: 50, receiptAllocations: [{ receiptId: 'r1', amountUSD: 50 }] }));
    await t.saveTopUps([topUp(10, 5, 'T1')]);
    assert.equal(t.ad().amountUSD, 60);
    await t.saveTopUps([]);
    assert.deepEqual([t.ad().amountUSD, day(t.ad().endDate), t.ad().topUps.length], [50, '2026-11-10', 0], 'setup: the top-up is removed');
    await t.editAd({ allocations: [{ receiptId: 'r1', amountUSD: 80 }], endDate: '2026-11-20' });
    assert.deepEqual([t.ad().amountUSD, day(t.ad().endDate), t.used()], [80, '2026-11-20', 80], 'setup: the edit is saved');
    t.notes.length = 0;
    await t.saveTopUps([topUp(5, 3, 'T2')]);
    assert.deepEqual(t.errors(), [], JSON.stringify(t.notes));
    assert.equal(t.ad().amountUSD, 85, 'before the fix: $55, the edit undone');
    assert.equal(day(t.ad().endDate), '2026-11-23', 'before the fix: Nov 13, the edit undone');
    assert.deepEqual(t.ad().receiptAllocations.map(a => [a.receiptId, a.amountUSD]), [['r1', 85]], 'before the fix: r1 went from $80 down to $55');
    assert.equal(t.used(), 85);
  });

  await check('server: top-up, remove it, Edit Ad to end Nov 20, then +$5/+3 days ends Nov 23, not Nov 13 (the edit sends the rebased initialEndDate)', async () => {
    const t = fixture(paidAd({ amountUSD: 50, initialAmountUSD: 50, receiptAllocations: [{ receiptId: 'r1', amountUSD: 50 }] }), { serverMode: true });
    await t.saveTopUps([topUp(10, 5, 'T1')]);
    await t.saveTopUps([]);
    assert.deepEqual([t.ad().amountUSD, day(t.ad().endDate), day(t.ad().initialEndDate), t.ad().topUps.length], [50, '2026-11-10', '2026-11-10', 0],
      'setup: the server keeps the base after the top-up is removed');
    await t.editAd({ allocations: [{ receiptId: 'r1', amountUSD: 80 }], endDate: '2026-11-20' });
    assert.deepEqual([t.ad().amountUSD, day(t.ad().endDate)], [80, '2026-11-20'], `setup: the edit is saved ${JSON.stringify(t.notes)}`);
    await t.saveTopUps([topUp(5, 3, 'T2')]);
    assert.deepEqual(t.errors(), [], JSON.stringify(t.notes));
    assert.equal(t.ad().amountUSD, 85);
    assert.equal(day(t.ad().endDate), '2026-11-23', 'before the fix: the server built Nov 10 + 3 days, undoing the edit');
    const edit = t.sent[2].data;
    assert.ok(!('topUps' in edit), 'the third request is the Edit Ad save');
    assert.equal(edit.initialEndDate, '2026-11-20T00:00:00.000Z', 'the edit carries the rebased base end (the server keeps a sent one)');
    assert.ok(!('initialAmountUSD' in edit), 'the server derives initialAmountUSD itself');
  });

  await check('unchanged: an ad that never had a top-up gets no initialEndDate from Edit Ad (nothing to rebase)', async () => {
    // A server-written ad always carries initialAmountUSD (the server derives it on every save).
    const t = fixture(paidAd({ amountUSD: 50, initialAmountUSD: 50, receiptAllocations: [{ receiptId: 'r1', amountUSD: 50 }] }), { serverMode: true });
    await t.editAd({ allocations: [{ receiptId: 'r1', amountUSD: 60 }], endDate: '2026-11-20' });
    assert.equal(t.sent.length, 1, JSON.stringify(t.notes));
    assert.ok(!('initialEndDate' in t.sent[0].data), JSON.stringify(t.sent[0].data.initialEndDate));
    const local = fixture(paidAd({ amountUSD: 50, receiptAllocations: [{ receiptId: 'r1', amountUSD: 50 }] }));
    await local.editAd({ allocations: [{ receiptId: 'r1', amountUSD: 60 }], endDate: '2026-11-20' });
    assert.equal(local.ad().amountUSD, 60);
    assert.ok(!('initialEndDate' in local.ad()) && !('initialAmountUSD' in local.ad()), JSON.stringify([local.ad().initialAmountUSD, local.ad().initialEndDate]));
  });

  if (failures) {
    console.log(`client top-ups: ${failures} check(s) failed`);
    process.exit(1);
  }
  console.log('client top-ups: all checks passed');
})().catch(error => {
  console.error(error);
  process.exit(1);
});
