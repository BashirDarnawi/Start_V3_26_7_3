// Bug hunt f16 (delivery flows): regression checks against the authoritative src/ fragments, never the
// generated bundles. Node built-ins only; prints every check and exits 1 when any fails.
//   src-main-62#2  Mark Delivered whose first reply was lost: the re-send's 409 "Delivery is already
//                  'Delivered'" ended on "Failed to save delivery" for a collection the server committed.
//   src-main-62#4  A job reassigned while the form was open: the driver may not re-read it (403), so the
//                  "reassigned" branch never ran and a raw "Forbidden" stayed on the open form.
//   src-main-61#2  updateDeliveryStatus refused a receipt editor the statuses deliveryStatusChoices offers
//                  them and the server accepts.
//   src-main-62#1  Customer-level company coverage offered the spend of an old-format (rowless) ad linked to
//                  a receipt, which the server always refuses: load normalization had added the empty
//                  allocation arrays the client rule tested.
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
    console.log(`  FAIL  ${name}\n        ${String((error && error.message) || error).split('\n').join('\n        ')}`);
  }
}
const plain = value => JSON.parse(JSON.stringify(value));
const drain = async () => { for (let i = 0; i < 8; i += 1) await new Promise(resolve => setImmediate(resolve)); };
const httpError = (status, detail) => Object.assign(new Error(detail), { status, payload: { detail } });

const ADMIN = { id: 'admin', name: 'Admin', role: 'Admin', permissions: {} };
const DRIVER = { id: 'drv1', name: 'Ali', role: 'Delivery', permissions: { deliveries: ['viewOwn', 'accept', 'complete', 'markCollected'] } };
// The proof photo is a real-sized data URL, so apiPatchEntity treats the body as a photo save (one retry).
const PHOTO = `data:image/jpeg;base64,${'A'.repeat(64)}`;

// ---- Mark Delivered (submitReceiptDeliveryCompletion) in server mode, as the driver's phone runs it ----
function completionFixture({ language = 'en', user = DRIVER, finalNo = '88002' } = {}) {
  const f = loadBrowserSource();
  const { sandbox, state, run } = f;
  state.language = language;
  state.serverMode = true;
  sandbox.isServerModeEnabled = () => true;
  run('RenderQueue.schedule = () => {};');
  state.currentUser = user;
  state.users = [DRIVER, ADMIN];
  state.customers = [{ id: 'c1', name: 'Customer' }];
  const job = {
    id: 'r2', recordType: 'receipt', customerId: 'c1', createdBy: 'admin', status: 'Not Paid', isPaid: false,
    amountUSD: 50, amountLocal: 250, exchangeRate: 5, tempReceiptNo: 'D12', receiptType: 'DELIVERY_TEMP',
    deliveryStatus: 'In Progress', deliveryPersonId: 'drv1', statusDetail: { notPaidCollection: 'delivery' },
    payments: [], transfers: [], _lastModified: 1001
  };
  state.receipts = [{ ...job }];
  // What the driver typed: 250 LYD collected, a 10 LYD fee, final receipt no. 88002.
  run("getPaymentTotalsFromDom = () => ({ totalR1: 250, totalR2: 0 }); _readDeliveryFeeLyd = () => 10; _readDeliveryFeePaidBy = () => 'customer'; _readDeliveryPaymentRows = () => [{ method: 'Cash (LYD)', amount: 250, rate: 1, rate2: 0 }];");
  const removed = [];
  const field = (id, value = '') => ({ id, value, dataset: { imageData: PHOTO, receiptId: 'r2' }, disabled: false, remove() { removed.push(id); } });
  const els = {};
  for (const [id, value] of [['delivery-final-receipt-no', finalNo], ['delivery-receipt-image-data'], ['delivery-driver-notes'],
    ['delivery-fee-method', 'Cash (LYD)'], ['delivery-complete-submit'], ['delivery-complete-modal']]) els[id] = field(id, value);
  sandbox.document.getElementById = id => els[id] || null;
  const notes = [];
  sandbox.showNotification = (title, message, type) => notes.push({ title, message, type });
  sandbox.refreshAdsAfterReceiptServerCascade = async () => ({ consistent: true, source: 'server', updated: 0 });
  const draftKey = run("_deliveryDraftKey('r2')");
  sandbox.localStorage.setItem(draftKey, JSON.stringify({ lastMod: 1001, savedAt: Date.now(), finalNo }));
  const reads = [];
  const sent = [];  // every completion body that left the phone
  return {
    ...f, job, els, notes, removed, draftKey, reads, sent,
    // The server's copy once THIS completion committed: the body as sent (its deliveryHistory is kept as
    // sent) plus the server-truth fields (canonical number, the sent amounts as numbers).
    committed: (extra = {}) => ({ ...job, ...plain(sent[sent.length - 1] || {}), deliveryStatus: 'Delivered', status: 'Paid', isPaid: true,
      finalReceiptNo: '88002', serialNumber: '88002', amountCollectedFromCustomer: 250, actualDeliveryFeeCollected: 10, deliveryFeeCollected: 10,
      paymentResult: 'PAID_EXACT', _lastModified: 1002, ...extra }),
    // The office recorded the completion itself meanwhile: its own trail row, number and amounts.
    officeCompleted: ({ number = '77001', amount = 200 } = {}) => ({ ...job, deliveryStatus: 'Delivered', status: 'Paid', isPaid: true,
      finalReceiptNo: number, serialNumber: number, amountCollectedFromCustomer: amount, actualDeliveryFeeCollected: 10, deliveryFeeCollected: 10,
      deliveryHistory: [{ ts: '2026-11-30T08:00:00.000Z', userId: 'admin', action: 'DELIVERED', tempReceiptNo: 'D12', finalReceiptNo: number,
        amountCollectedFromCustomer: amount, actualDeliveryFeeCollected: 10, deliveryFeePaidBy: 'customer' }], _lastModified: 1002 }),
    refuse(status, detail) { sandbox.apiPatchEntity = async (collection, id, updates) => { sent.push(updates); throw httpError(status, detail); }; },
    serverReads(answer) { sandbox.apiGetEntity = async (collection, id) => { reads.push(`${collection}/${id}`); return answer(); }; },
    async submit() { await sandbox.submitReceiptDeliveryCompletion('r2'); await drain(); },
    draft: () => sandbox.localStorage.getItem(draftKey),
    modalClosed: () => removed.includes('delivery-complete-modal'),
  };
}

// ---- The Deliveries screen's status picker (updateDeliveryStatus) ----
function pickerFixture(user) {
  const f = loadBrowserSource();
  const { sandbox, state, run } = f;
  run('RenderQueue.schedule = () => {};');
  state.currentUser = user;
  state.users = [user, ADMIN, DRIVER];
  state.customers = [{ id: 'c1', name: 'Customer' }];
  const job = (id, deliveryStatus, extra = {}) => ({ id, recordType: 'receipt', customerId: 'c1', createdBy: 'admin', tempReceiptNo: `D${id}`,
    status: 'Not Paid', isPaid: false, statusDetail: { notPaidCollection: 'delivery' }, deliveryStatus, amountUSD: 10, amountLocal: 50,
    exchangeRate: 5, payments: [], transfers: [], createdAt: '2026-09-01', ...extra });
  const notes = [];
  sandbox.showNotification = (title, message, type) => notes.push({ title, message, type });
  const saved = [];
  sandbox.updateRecord = async (list, id, updates) => { saved.push([id, updates.deliveryStatus]); return true; };
  const cancelForms = [];
  sandbox.openDeliveryCancelModal = id => cancelForms.push(id);
  return {
    ...f, job, notes, saved, cancelForms,
    async pick(id, status) { await sandbox.updateDeliveryStatus(id, status); await drain(); },
    denied: () => notes.filter(n => /Access Denied/.test(n.title)),
  };
}

// ---- Customer-level company coverage (getCustomerCoverableAdDebt) ----
function coverageFixture() {
  const f = loadBrowserSource();
  const { state, run } = f;
  run('RenderQueue.schedule = () => {};');
  state.currentUser = ADMIN;
  state.users = [ADMIN];
  state.defaultExchangeRate = 9.7;
  state.customers = [{ id: 'c1', name: 'Customer', createdBy: 'admin' }];
  // The A7b shape of scripts/test-money.js: an unpaid In-Shop receipt and the old-format ad it was opened for.
  const shop = { id: 'r_shop', recordType: 'receipt', customerId: 'c1', createdBy: 'admin', amountUSD: 30, amountLocal: 291, exchangeRate: 9.7,
    status: 'Not Paid', isPaid: false, deliveryStatus: 'Office', statusDetail: { notPaidCollection: 'office' }, payments: [], transfers: [],
    createdAt: '2026-09-01', _lastModified: 5 };
  // As the server stores it: no receiptAllocations, dueAllocations or companyFundingAllocations at all.
  const rowlessAd = (extra = {}) => ({ id: 'ad_shop', recordType: 'ad', customerId: 'c1', createdBy: 'admin', amountUSD: 30, spentUSD: 30,
    exchangeRate: 9.7, status: 'Stopped', paymentStatus: 'not_paid', isPaid: false, collectionMethod: 'in_shop', receiptId: 'r_shop',
    dueAmountToUseUSD: 0, createdAt: '2026-09-01', _lastModified: 10, ...extra });
  state.receipts = [{ ...shop }];
  state.ads = [];
  return {
    ...f, shop, rowlessAd,
    adDebt: () => f.sandbox.getCustomerCoverableAdDebt('c1').totalUSD,
    // The customer card's "company funds" amount (src/12-views.js): coverable receipts + receipt-less ad debt.
    cardTotal: () => {
      const statsIndex = f.sandbox.buildCustomerStatsIndex();
      const receipts = (statsIndex.receiptsByCustomer.get('c1') || []).filter(r => f.sandbox._isReceiptEligibleForCompanyCoverage(r));
      const receiptUSD = receipts.reduce((sum, r) => sum + f.sandbox._getCompanyCoverableOutstandingUSD(r), 0);
      return Math.round((receiptUSD + f.sandbox.getCustomerCoverableAdDebt('c1', statsIndex).totalUSD) * 100) / 100;
    },
  };
}

async function main() {
  console.log('src-main-62#2  Mark Delivered whose reply was lost');

  await check('one tap on a weak network: the photo save commits, its reply is lost, withRetry re-sends it and the server answers 409 "Delivery is already \'Delivered\'": the driver sees success, the form closes, the draft is cleared and the job shows Delivered', async () => {
    const f = completionFixture();
    const calls = [];
    f.sandbox.apiJson = async (path, options) => {
      calls.push(`${options?.method || 'GET'} ${path}`);
      f.sent.push(options?.body?.data);
      if (calls.length === 1) throw Object.assign(new Error('The operation was aborted.'), { name: 'AbortError' });
      throw httpError(409, "Delivery is already 'Delivered'");
    };
    f.serverReads(() => ({ id: 'r2', data: f.committed() }));
    const noTimers = f.sandbox.setTimeout;
    f.sandbox.setTimeout = fn => { fn(); return 1; };  // withRetry's backoff runs at once
    try { await f.submit(); } finally { f.sandbox.setTimeout = noTimers; }
    assert.equal(calls.filter(call => call.startsWith('PATCH /api/collections/receipts/r2')).length, 2, `the PATCH was not re-sent automatically: ${JSON.stringify(calls)}`);
    assert.deepEqual(f.notes.map(n => [n.title, n.message, n.type]), [['Delivered', 'Delivery completed and saved', 'success']],
      `before: a refusal toast on a committed collection: ${JSON.stringify(f.notes)}`);
    assert.ok(f.modalClosed(), 'the completion form stayed open');
    assert.equal(f.draft(), null, 'the draft was kept');
    assert.equal(f.state.receipts[0].deliveryStatus, 'Delivered', 'the job still shows In Progress');
    assert.equal(f.state.receipts[0]._lastModified, 1002, 'the server copy was not installed');
  });

  await check('Arabic: the same lost reply reads "تم التوصيل", never "فشل حفظ التوصيل"', async () => {
    const f = completionFixture({ language: 'ar' });
    f.refuse(409, "Delivery is already 'Delivered'");
    f.serverReads(() => ({ id: 'r2', data: f.committed() }));
    await f.submit();
    assert.deepEqual(f.notes.map(n => [n.title, n.message, n.type]), [['تم التوصيل', 'تم إكمال التوصيل وحفظه', 'success']], JSON.stringify(f.notes));
    assert.ok(f.modalClosed());
  });

  await check('the driver\'s own save on a receipt paid in the office: the server zeroed the record\'s collected amount, and it is still "saved"', async () => {
    const f = completionFixture();
    f.refuse(409, "Delivery is already 'Delivered'");
    f.serverReads(() => ({ id: 'r2', data: f.committed({ amountCollectedFromCustomer: 0 }) }));
    await f.submit();
    assert.deepEqual(f.notes.map(n => [n.title, n.message]), [['Delivered', 'Delivery completed and saved']], JSON.stringify(f.notes));
  });

  await check('a completion the office recorded meanwhile is not called "saved" (even on the same paper number): the driver is told it was already completed and that this entry was not saved; the form closes on the server copy', async () => {
    for (const office of [{ number: '77001', amount: 200 }, { number: '88002', amount: 250 }]) {
      const f = completionFixture();
      f.refuse(409, "Delivery is already 'Delivered'");
      f.serverReads(() => ({ id: 'r2', data: f.officeCompleted(office) }));
      await f.submit();
      assert.equal(f.notes.length, 1, JSON.stringify(f.notes));
      const [note] = f.notes;
      assert.notEqual(note.message, 'Delivery completed and saved', `the office's completion was reported as this driver's save: ${JSON.stringify(office)}`);
      assert.equal(note.title, 'Already delivered');
      assert.equal(note.type, 'warning');
      assert.equal(note.message, `This delivery was already completed (final receipt no. ${office.number}), so what you entered now was not saved.`);
      assert.ok(f.modalClosed(), 'the form stayed open on a finished job');
      assert.equal(f.state.receipts[0].finalReceiptNo, office.number, 'the server copy was not installed');
      assert.equal(f.state.receipts[0].deliveryStatus, 'Delivered');
      assert.equal(f.draft(), null);
    }
  });

  await check('Arabic: the office\'s completion reads in Arabic with the stored number', async () => {
    const f = completionFixture({ language: 'ar' });
    f.refuse(409, "Delivery is already 'Delivered'");
    f.serverReads(() => ({ id: 'r2', data: f.officeCompleted() }));
    await f.submit();
    assert.equal(f.notes.length, 1, JSON.stringify(f.notes));
    assert.equal(f.notes[0].title, 'تم التوصيل مسبقاً');
    assert.ok(f.notes[0].message.includes('77001') && !/[A-Za-z]/.test(f.notes[0].message), f.notes[0].message);
  });

  await check('guard: the refusal never rebases the form ("Receipt changed") and keeps today\'s refusal when the re-read is not Delivered or fails', async () => {
    for (const answer of [() => ({ id: 'r2', data: { ...completionFixture().job, _lastModified: 1003 } }), () => { throw new TypeError('Failed to fetch'); }]) {
      const f = completionFixture();
      f.refuse(409, "Delivery is already 'Delivered'");
      f.serverReads(answer);
      await f.submit();
      assert.deepEqual(f.notes.map(n => [n.title, n.type]), [['Not Allowed', 'error']], JSON.stringify(f.notes));
      assert.ok(f.notes[0].message.startsWith('Failed to save delivery: '), f.notes[0].message);
      assert.ok(!f.modalClosed(), 'the form closed without a Delivered server copy');
      assert.equal(f.els['delivery-complete-submit'].disabled, false);
      assert.equal(f.state.receipts[0].deliveryStatus, 'In Progress');
    }
  });

  await check('guard: a version conflict on a finished job still re-reads and succeeds; "number already exists" still asks for the right number without a re-read', async () => {
    let f = completionFixture();
    f.refuse(409, 'Conflict: record has changed');
    f.serverReads(() => ({ id: 'r2', data: f.committed() }));
    await f.submit();
    assert.deepEqual(f.notes.map(n => n.message), ['Delivery completed and saved']);
    f = completionFixture();
    f.refuse(409, 'finalReceiptNo already exists');
    f.serverReads(() => ({ id: 'r2', data: f.committed() }));
    await f.submit();
    assert.deepEqual(f.notes.map(n => n.title), ['Receipt number already used']);
    assert.deepEqual(f.reads, [], 'a rule refusal was re-read');
  });

  console.log('src-main-62#4  A job reassigned while the form was open');

  await check('the office reassigned the job: the PATCH and the follow-up read both answer 403 "Forbidden"; the driver is told it was reassigned, the form closes, the draft is cleared and the job leaves their list', async () => {
    const f = completionFixture();
    f.refuse(403, 'Forbidden');
    f.serverReads(() => { throw httpError(403, 'Forbidden'); });
    await f.submit();
    assert.deepEqual(f.notes.map(n => [n.title, n.message, n.type]), [['Not Allowed', 'This delivery was reassigned to another driver.', 'error']],
      `before: "Failed to save delivery: Forbidden" on an open form: ${JSON.stringify(f.notes)}`);
    assert.ok(f.modalClosed(), 'the form stayed open');
    assert.equal(f.draft(), null, 'the draft was kept');
    assert.deepEqual(f.state.receipts.map(r => r.id), [], 'the job someone else now holds stayed in the driver\'s list');
  });

  await check('Arabic: "تم تحويل هذا التوصيل إلى سائق آخر." instead of "فشل حفظ التوصيل: Forbidden"', async () => {
    const f = completionFixture({ language: 'ar' });
    f.refuse(403, 'Forbidden');
    f.serverReads(() => { throw httpError(403, 'Forbidden'); });
    await f.submit();
    assert.deepEqual(f.notes.map(n => [n.title, n.message]), [['غير مسموح', 'تم تحويل هذا التوصيل إلى سائق آخر.']], JSON.stringify(f.notes));
  });

  await check('a job deleted meanwhile (the re-read answers 404) closes the form the same way, saying it was deleted', async () => {
    for (const [language, expected] of [['en', 'This delivery was deleted by an admin.'], ['ar', 'تم حذف هذا التوصيل من الإدارة.']]) {
      const f = completionFixture({ language });
      f.refuse(400, 'Receipt delivery is already finalized');
      f.serverReads(() => { throw httpError(404, 'Not found'); });
      await f.submit();
      assert.deepEqual(f.notes.map(n => n.message), [expected], JSON.stringify(f.notes));
      assert.ok(f.modalClosed());
      assert.deepEqual(f.state.receipts.map(r => r.id), []);
    }
  });

  await check('guard: a re-read that fails for any other reason, or an admin\'s refusal, keeps today\'s refusal toast and the open form', async () => {
    for (const [user, readError] of [[DRIVER, new TypeError('Failed to fetch')], [DRIVER, httpError(500, 'Internal Server Error')], [ADMIN, httpError(403, 'Forbidden')]]) {
      const f = completionFixture({ user });
      f.refuse(403, 'Forbidden');
      f.serverReads(() => { throw readError; });
      await f.submit();
      assert.deepEqual(f.notes.map(n => [n.title, n.message]), [['Not Allowed', 'Failed to save delivery: Forbidden']], `${user.role}: ${JSON.stringify(f.notes)}`);
      assert.ok(!f.modalClosed(), 'the form closed without the server saying the job left this driver');
      assert.equal(f.els['delivery-complete-submit'].disabled, false);
      assert.deepEqual(f.state.receipts.map(r => r.id), ['r2'], 'a job was dropped on an inconclusive read');
    }
  });

  console.log('src-main-61#2  Record editors and the statuses the picker offers');

  const editor = { id: 'ed1', name: 'Editor', role: 'Employee', permissions: { receipts: ['view', 'edit'], deliveries: ['view'] } };
  await check('an editor of the receipt with no deliveries.* grant is offered every status and may set In Progress, Canceled (the reason form), Office and Needs Delivery, as the server allows', async () => {
    const f = pickerFixture(editor);
    f.state.receipts = [f.job('d1', 'Needs Delivery'), f.job('d2', 'Needs Delivery'), f.job('d3', 'Needs Delivery'), f.job('d4', 'Office')];
    assert.deepEqual([...f.sandbox.deliveryStatusChoices(f.state.receipts[0])], ['Needs Delivery', 'In Progress', 'Delivered', 'Canceled', 'Office']);
    await f.pick('d1', 'In Progress');
    await f.pick('d2', 'Canceled');
    await f.pick('d3', 'Office');
    await f.pick('d4', 'Needs Delivery');
    assert.deepEqual(f.denied(), [], `before: every choice ended in "Access Denied": ${JSON.stringify(f.notes)}`);
    assert.deepEqual(f.saved, [['d1', 'In Progress'], ['d3', 'Office'], ['d4', 'Needs Delivery']]);
    assert.deepEqual(f.cancelForms, ['d2'], 'Canceled did not open the reason form');
  });

  await check('an editOwn holder may do the same on a receipt they created, and is still refused on someone else\'s', async () => {
    const own = { id: 'own1', name: 'Own', role: 'Employee', permissions: { receipts: ['view', 'editOwn'], deliveries: ['view'] } };
    const f = pickerFixture(own);
    f.state.receipts = [f.job('o1', 'Needs Delivery', { createdBy: 'own1' }), f.job('o2', 'Needs Delivery')];
    await f.pick('o1', 'In Progress');
    assert.deepEqual(f.saved, [['o1', 'In Progress']], JSON.stringify(f.notes));
    await f.pick('o2', 'In Progress');
    assert.deepEqual(f.saved, [['o1', 'In Progress']], 'someone else\'s receipt was changed');
    assert.equal(f.denied().length, 1);
  });

  await check('guard: without an edit right or a grant, and for a driver who is not assigned (even holding receipts.edit), the picker\'s moves stay refused; Delivered stays on the driver\'s proof flow', async () => {
    const viewer = { id: 'v1', name: 'Viewer', role: 'Employee', permissions: { receipts: ['view'], deliveries: ['view'] } };
    let f = pickerFixture(viewer);
    f.state.receipts = [f.job('d1', 'Needs Delivery')];
    for (const status of ['In Progress', 'Canceled', 'Office']) await f.pick('d1', status);
    assert.deepEqual(f.saved, []);
    assert.deepEqual(f.cancelForms, []);
    assert.equal(f.notes.length, 3, JSON.stringify(f.notes));
    const oddDriver = { ...DRIVER, id: 'drv2', permissions: { receipts: ['view', 'edit'], deliveries: [] } };
    f = pickerFixture(oddDriver);
    f.state.receipts = [f.job('d1', 'Needs Delivery', { deliveryPersonId: 'drv1' })];
    await f.pick('d1', 'In Progress');
    await f.pick('d1', 'Canceled');
    assert.deepEqual(f.saved, []);
    assert.deepEqual(f.cancelForms, []);
    assert.equal(f.denied().length, 2, JSON.stringify(f.notes));
    f = pickerFixture(editor);
    f.state.receipts = [f.job('d1', 'In Progress', { deliveryPersonId: 'drv1' })];
    await f.pick('d1', 'Delivered');
    assert.deepEqual(f.saved, []);
    assert.deepEqual(f.notes.map(n => n.message), ['Only the assigned delivery driver can mark this delivery as Delivered.']);
  });

  console.log('src-main-62#1  Customer coverage and old-format linked ads');

  await check('the stored (rowless) shape offers no customer-level ad debt, as the server', async () => {
    const f = coverageFixture();
    f.state.ads = [f.rowlessAd()];
    assert.equal(f.adDebt(), 0);
  });

  await check('after the full-load normalization (migrateOldDataFormats) the app still offers $0, and the customer card shows the receipt\'s $30 once, not $60', async () => {
    const f = coverageFixture();
    f.state.ads = [f.rowlessAd()];
    f.sandbox.migrateOldDataFormats();
    assert.ok(Array.isArray(f.state.ads[0].receiptAllocations) && Array.isArray(f.state.ads[0].dueAllocations), 'normalization no longer adds the arrays');
    assert.equal(f.adDebt(), 0, 'before: $30 offered; the server answers 409 "Customer ad debt changed" every time');
    assert.equal(f.cardTotal(), 30, 'the customer card counted the same dollars twice');
  });

  await check('a live-sync delta and the device cache (IndexedDB) keep the same answer; a later server copy stored with arrays is coverable again', async () => {
    const f = coverageFixture();
    f.sandbox.applyServerDelta('ads', [f.rowlessAd()]);
    assert.equal(f.adDebt(), 0, 'live-sync delta row');
    f.state.ads = plain(f.state.ads);  // the cached copy reloaded at startup
    f.sandbox.migrateOldDataFormats();
    assert.equal(f.adDebt(), 0, 'reloaded from the device cache');
    // The server now stores arrays on this row (has_arrays): it offers the $30, and so must the app.
    f.sandbox.applyServerDelta('ads', [f.rowlessAd({ receiptAllocations: [], dueAllocations: [], _lastModified: 11 })]);
    assert.equal(f.adDebt(), 30, 'a stale client marker hid debt the server offers');
  });

  await check('guard: a modern ad stored with arrays and a receipt link stays coverable; the client-only marker is never sent to the server', async () => {
    const f = coverageFixture();
    f.state.ads = [f.rowlessAd({ receiptAllocations: [], dueAllocations: [] })];
    f.sandbox.migrateOldDataFormats();
    assert.equal(f.adDebt(), 30);
    f.state.ads = [f.rowlessAd()];
    f.sandbox.migrateOldDataFormats();
    f.state.serverMode = true;
    f.sandbox.isServerModeEnabled = () => true;
    const sent = [];
    f.sandbox.apiPatchEntity = async (collection, id, updates) => { sent.push(plain(updates)); return { id, data: { ...f.rowlessAd(), _lastModified: 12 } }; };
    assert.equal(await f.sandbox.updateRecord(f.state.ads, 'ad_shop', { ...f.state.ads[0], notes: 'called the customer' }), true);
    assert.equal(sent.length, 1);
    assert.ok(!Object.keys(sent[0]).some(key => /legacy|rowless/i.test(key)), `a client-only marker reached the server: ${Object.keys(sent[0])}`);
  });

  console.log(failures ? `\n${failures} check(s) FAILED` : '\nAll delivery-flow checks passed');
  process.exit(failures ? 1 : 0);
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
