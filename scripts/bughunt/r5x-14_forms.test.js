/**
 * Cross-file review (r5x) regression checks for src/14-forms.js.
 *
 * Drives the REAL src/ receipt form (scripts/helpers/load-browser-source.js): the modal's open path
 * (_fillReceiptFormRows, renderReceiptFinancials) and _saveReceiptFromModalInner on a small fake DOM.
 * Only the network edge (updateRecord) is stubbed.
 *
 *  #0 The server grows and releases an unpaid In-Shop receipt's debt, never its plannedPayments. A plan
 *     that no longer adds up to the stored debt opens resized to it, so settling (Paid), Canceled and Lost
 *     start from the debt: a grown receipt is no longer refused, a released one no longer over-collects.
 *  #2 Edit Receipt echoes an old status spelling ('Cancelled', 'unpaid', 'pending'): the save keeps the
 *     receipt's stored paid flag instead of the default true, so a never-paid receipt never becomes money.
 *  #4 The committed floor of a move into Canceled or Lost leaves out this receipt's due rows (the server
 *     releases them before it measures the pot), and an unpaid delivered receipt is measured against the
 *     debt it keeps, as the server reads it. Local mode measures it the same way: since r5z its cancel
 *     releases the due rows too (scripts/bughunt/r5z-local-cancel.test.js).
 *
 * Run: node scripts/bughunt/r5x-14_forms.test.js
 */
const assert = require('node:assert/strict');
const loadBrowserSource = require('../helpers/load-browser-source.js');

// Values built inside the vm sandbox carry the sandbox realm's prototypes: compare plain JSON copies.
const plain = value => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));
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

// ---------- fake DOM (the r5-14_forms.test.js element) ----------
function makeElement(id = '', tag = 'div') {
  const classes = new Set();
  let value = '';
  const el = {
    id, tagName: tag.toUpperCase(), className: '', style: {}, dataset: {}, disabled: false, readOnly: false, checked: false,
    isConnected: true, textContent: '', innerHTML: '',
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
    setAttribute() {}, getAttribute: () => null, removeAttribute() {}, closest: () => null,
    querySelector: () => null, querySelectorAll: () => [], addEventListener() {}, removeEventListener() {},
    appendChild() {}, remove() { el.isConnected = false; }, focus() {}, scrollIntoView() {}
  };
  Object.defineProperty(el, 'value', { get: () => value, set: v => { value = String(v ?? ''); } });
  return el;
}

// The rows exactly as the template renders them for the rows the form was filled with.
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

// Edit Receipt on `stored`: the modal's open path (src/15-modals.js renderModal), then the user's edits and Save.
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
  const filled = sandbox._fillReceiptFormRows(state.modalData);
  const shown = renderedRows(sandbox, filled);
  const rows = edit(shown);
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
  return { ...fixture, shown, rows, notes, saved, save, describe: () => JSON.stringify(notes.map(n => `${n.type}: ${n.title} - ${n.message}`)) };
}
const historyFields = patch => (patch.editHistory || []).slice(-1).flatMap(event => event.changes.map(change => change.field));
const refused = form => form.notes.find(n => n.title === 'Not possible');

// ---------- fixtures ----------
// Server mode: R was saved with a plan of 970 LYD at 9.7 = $100; a Not Paid In-Shop ad grew it to $150 (the
// server rewrites amountUSD / amountLocal / debt fields, never plannedPayments).
const shopReceipt = (extra = {}) => ({
  id: 'r0', recordType: 'receipt', customerId: 'c1', createdBy: 'admin', _lastModified: 7,
  status: 'Not Paid', isPaid: false, deliveryStatus: 'Office', isReceivedInOffice: false,
  statusDetail: { notPaidCollection: 'office', paidCollection: 'office' }, serialNumber: '', finalReceiptNo: '', tempReceiptNo: '', receiptType: '',
  amountUSD: 150, amountLocal: 1455, exchangeRate: 9.7, paymentMethod: 'Cash (LYD)',
  phoneNumber: '0912345678', createdAt: '2026-10-01T10:00:00.000Z', transfers: [], payments: [],
  plannedPayments: [{ method: 'Cash (LYD)', amount: 970, rate: 1, rate2: 9.7, collectionType: 'office', deliveryPersonId: '' }],
  ...extra
});
const shopAd = (usedUSD, extra = {}) => ({ id: 'a0', recordType: 'ad', customerId: 'c1', status: 'Active', amountUSD: usedUSD, exchangeRate: 9.7,
  paymentStatus: 'not_paid', isPaid: false, collectionMethod: 'in_shop', receiptId: 'r0', receiptAllocations: [],
  dueAllocations: [{ receiptId: 'r0', amountUSD: usedUSD }], ...extra });
const settleFields = { 'receipt-status': 'Paid', 'paid-collection-value': 'office', 'receipt-serial': '9001' };
const notPaidShopFields = { 'receipt-status': 'Not Paid', 'notpaid-collection-value': 'office', 'receipt-phone-search': '0923456789' };
const cancelFields = { 'receipt-status': 'Canceled', 'status-cancel-refund-action': 'undecided', 'receipt-serial': '9001' };

// The r5 #50 fixture: an older D# receipt (no plannedPayments), debt 500 LYD = $50; the driver's underpaid
// completion left the collected 300 LYD row. A Not Paid Driver ad holds $45 of its due credit.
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
const driverAd50 = (extra = {}) => ({ id: 'a50', recordType: 'ad', customerId: 'c1', status: 'Active', amountUSD: 45, exchangeRate: 10,
  paymentStatus: 'not_paid', isPaid: false, collectionMethod: 'driver', linkedDeliveryReceiptId: 'r50',
  receiptAllocations: [], dueAllocations: [{ receiptId: 'r50', amountUSD: 45 }], ...extra });

// A receipt an old writer stored under an old status spelling, with 700 LYD rows at 7 ($100).
const legacyStatusReceipt = (status, extra = {}) => ({
  id: 'rL', recordType: 'receipt', customerId: 'c1', createdBy: 'admin', _lastModified: 5,
  status, isPaid: false, deliveryStatus: 'Office', statusDetail: {}, serialNumber: '777', finalReceiptNo: '777',
  tempReceiptNo: '', receiptType: '', amountUSD: 100, amountLocal: 700, exchangeRate: 7, paymentMethod: 'Cash (LYD)',
  phoneNumber: '0912345678', createdAt: '2026-06-01T10:00:00.000Z', transfers: [],
  payments: [{ method: 'Cash (LYD)', amount: 700, rate: 1, rate2: 7 }],
  ...extra
});
const legacyEcho = (status, extra) => receiptForm({ stored: legacyStatusReceipt(status, extra),
  fields: { 'receipt-status': status, 'receipt-serial': '777', 'receipt-phone-search': '0923456789' } });

(async () => {
  console.log('r5x src/14-forms.js regression checks');

  // ===== #0 =====
  await check('#0 settling an ad-grown unpaid In-Shop receipt starts from its $150 debt, not the stale $100 plan', async () => {
    const form = receiptForm({ stored: shopReceipt(), ads: [shopAd(150)], fields: settleFields });
    assert.equal(form.shown[0].amount, '1455', 'before: the form showed the stale 970 LYD plan');
    const patch = await form.save();
    assert.ok(patch, `before: refused ("cannot go down to $100.00 ... stop the ads") - ${form.describe()}`);
    assert.deepEqual([patch.status, patch.isPaid, patch.amountUSD, patch.amountLocal, patch.exchangeRate], ['Paid', true, 150, 1455, 9.7]);
    assert.deepEqual(patch.payments.map(p => [p.method, p.amount, p.rate, p.rate2]), [['Cash (LYD)', 1455, 1, 9.7]]);
    assert.equal(form.state.receipts[0].plannedPayments[0].amount, 970, 'opening the form rewrote the stored plan');
  });

  await check('#0 settling a released receipt collects its $120 debt, not the $170 plan', async () => {
    // Staff once raised R to $170 through the form (rows 1649 LYD); a stop then released it to $120.
    const stored = shopReceipt({ amountUSD: 120, amountLocal: 1164,
      plannedPayments: [{ method: 'Cash (LYD)', amount: 1649, rate: 1, rate2: 9.7, collectionType: 'office', deliveryPersonId: '' }] });
    const form = receiptForm({ stored, ads: [shopAd(40)], fields: settleFields });
    const patch = await form.save();
    assert.ok(patch, form.describe());
    assert.deepEqual([patch.amountUSD, patch.amountLocal, patch.payments[0].amount], [120, 1164, 1164], 'before: 170 / 1649 / 1649 (485 LYD over the debt)');
  });

  await check('#0 a two-row stale plan is resized in proportion, its methods and rates kept, and Lost starts from the debt', async () => {
    const stored = shopReceipt({ plannedPayments: [
      { method: 'Cash (LYD)', amount: 485, rate: 1, rate2: 9.7, collectionType: 'office', deliveryPersonId: '' },
      { method: 'Cash (USD)', amount: 50, rate: 9.7, rate2: 9.7, collectionType: 'office', deliveryPersonId: '' }] });
    const form = receiptForm({ stored, ads: [shopAd(150)], fields: { ...cancelFields, 'receipt-status': 'Lost', 'status-lost-resolution': 'empty' } });
    assert.deepEqual(form.shown.map(r => [r.method, r.amount, r.rate1, r.rate2]), [['Cash (LYD)', '727.5', '1', '9.7'], ['Cash (USD)', '75', '9.7', '9.7']]);
    const patch = await form.save();
    assert.ok(patch, form.describe());
    assert.deepEqual([patch.status, patch.isPaid, patch.amountUSD, patch.amountLocal], ['Lost', false, 150, 1455]);
  });

  await check('#0 an untouched Not Paid save of a resized receipt keeps the stored $150 debt (#49) and stores the plan the form showed', async () => {
    const form = receiptForm({ stored: shopReceipt(), ads: [shopAd(150)], fields: notPaidShopFields });
    const patch = await form.save();
    assert.ok(patch, form.describe());
    assert.deepEqual([patch.amountUSD, patch.amountLocal, patch.exchangeRate], [150, 1455, 9.7]);
    assert.deepEqual(patch.plannedPayments.map(p => [p.method, p.amount, p.rate, p.rate2]), [['Cash (LYD)', 1455, 1, 9.7]], 'before: the stale 970 LYD plan');
    assert.ok(!historyFields(patch).some(field => /Amount|Exchange/.test(field)), JSON.stringify(historyFields(patch)));
  });

  await check('#0 (guard) a plan that adds up within the form\'s rounding opens and saves exactly as stored', async () => {
    // 700 LYD at 9.7 = $72.18 (ceil + house cent); an old build's ceil left 291 LYD at 9.7 as $30.02.
    for (const [amount, usd] of [[700, 72.18], [291, 30.02]]) {
      const stored = shopReceipt({ amountUSD: usd, amountLocal: amount,
        plannedPayments: [{ method: 'Cash (LYD)', amount, rate: 1, rate2: 9.7, collectionType: 'office', deliveryPersonId: '' }] });
      const form = receiptForm({ stored, fields: notPaidShopFields });
      assert.equal(form.shown[0].amount, String(amount), `${amount} LYD was resized`);
      const patch = await form.save();
      assert.ok(patch, form.describe());
      assert.deepEqual([patch.amountUSD, patch.amountLocal, patch.plannedPayments[0].amount], [usd, amount, amount]);
      assert.deepEqual(historyFields(patch), ['Phone Number']);
    }
  });

  await check('#0 (guard) a delivery receipt\'s plan, and a plan with no Rate 2, are never resized', async () => {
    const dRows = [{ method: 'Cash (LYD)', amount: 500, rate: 1, rate2: 10, collectionType: 'delivery', deliveryPersonId: 'drv1' }];
    const delivered = { ...legacyDelivered(), plannedPayments: dRows };
    const fixture = loadBrowserSource();
    fixture.state.defaultExchangeRate = 7;
    assert.deepEqual(plain(fixture.sandbox._fillReceiptFormRows(delivered)).map(p => p.amount), [500], 'the collected $30 resized the $50 delivery plan');
    const noRate = shopReceipt({ plannedPayments: [{ method: 'Cash (LYD)', amount: 970, rate: 1 }] });
    assert.deepEqual(plain(fixture.sandbox._fillReceiptFormRows(noRate)).map(p => p.amount), [970], 'a plan priced at a guessed rate was resized');
  });

  await check('#0 (guard) the amount the cashier types wins over the resized plan', async () => {
    const form = receiptForm({ stored: shopReceipt(), ads: [shopAd(100)], fields: settleFields, edit: rows => rows.map(r => ({ ...r, amount: '1000' })) });
    const patch = await form.save();
    assert.ok(patch, form.describe());
    assert.deepEqual([patch.amountUSD, patch.amountLocal, patch.payments[0].amount], [103.11, 1000, 1000]);
  });

  // ===== #2 =====
  await check('#2 a phone-only edit of a never-paid legacy \'Cancelled\' receipt keeps it unpaid (no paid credit, no collection date)', async () => {
    const form = legacyEcho('Cancelled');
    const patch = await form.save();
    assert.ok(patch, form.describe());
    assert.deepEqual([patch.status, patch.isPaid, patch.isReceivedInOffice, patch.collectionDate], ['Cancelled', false, false, ''],
      'before: isPaid true, isReceivedInOffice true and collectionDate = now ($100 of paid credit)');
  });

  await check('#2 a legacy \'unpaid\' or \'pending\' debt stays a debt after an untouched edit', async () => {
    for (const status of ['unpaid', 'pending', 'Pending']) {
      const form = legacyEcho(status);
      const patch = await form.save();
      assert.ok(patch, `${status}: ${form.describe()}`);
      assert.deepEqual([patch.status, patch.isPaid, patch.collectionDate], [status, false, ''], `${status}: before: isPaid true (collected, spendable money)`);
    }
  });

  await check('#2 (guard) a legacy row stored as paid stays paid, and a lower-case \'paid\' is paid', async () => {
    for (const [status, extra] of [['unpaid', { isPaid: true }], ['Cancelled', { isPaid: true }], ['paid', { isPaid: undefined }]]) {
      const form = legacyEcho(status, extra);
      const patch = await form.save();
      assert.ok(patch, `${status}: ${form.describe()}`);
      assert.equal(patch.isPaid, true, `${status} ${JSON.stringify(extra)}`);
    }
  });

  // ===== #4 =====
  await check('#4 Canceled and Lost of a legacy underpaid delivery are not refused: the server releases the ad\'s $45 due first', async () => {
    for (const fields of [cancelFields, { ...cancelFields, 'receipt-status': 'Lost', 'status-lost-resolution': 'empty' },
      { ...cancelFields, 'receipt-status': 'Lost', 'status-lost-resolution': 'paid' }]) {
      const form = receiptForm({ stored: legacyDelivered(), ads: [driverAd50()], fields: { ...fields, 'receipt-serial': '12345' }, defaultRate: 10 });
      const patch = await form.save();
      assert.ok(patch, `${fields['receipt-status']} ${fields['status-lost-resolution'] || ''}: before: refused ("$45.00 ... cannot go down to $30.00") - ${form.describe()}`);
      assert.equal(patch.status, fields['receipt-status']);
      assert.equal(patch.debtAmountUSD, 50);
    }
  });

  await check('#4 a canceled underpaid delivery is measured against the $50 debt it keeps, as the server reads it', async () => {
    // $40 the company covered stays on the receipt after the cancel (only due rows are released).
    const covered = driverAd50({ dueAllocations: [], companyFundingAllocations: [{ receiptId: 'r50', amountUSD: 40 }] });
    const form = receiptForm({ stored: legacyDelivered(), ads: [covered], fields: { ...cancelFields, 'receipt-serial': '12345' }, defaultRate: 10 });
    const patch = await form.save();
    assert.ok(patch, `before: refused ("$40.00 ... cannot go down to $30.00") - ${form.describe()}`);
  });

  await check('#4 canceling an ad-grown In-Shop receipt with lower rows is measured after the release of its $150 due', async () => {
    const form = receiptForm({ stored: shopReceipt(), ads: [shopAd(150)], fields: cancelFields, edit: rows => rows.map(r => ({ ...r, amount: '970' })) });
    const patch = await form.save();
    assert.ok(patch, `before: refused ("$150.00 ... cannot go down to $100.00") - ${form.describe()}`);
    assert.deepEqual([patch.status, patch.isPaid, patch.amountUSD], ['Canceled', false, 100]);
  });

  await check('#4 (guard) company money stays counted on a cancel, and a Not Paid edit still counts the due', async () => {
    const coveredAd = shopAd(30, { companyFundingAllocations: [{ receiptId: 'r0', amountUSD: 120 }] });
    const cancel = receiptForm({ stored: shopReceipt(), ads: [coveredAd], fields: cancelFields, edit: rows => rows.map(r => ({ ...r, amount: '970' })) });
    assert.equal(await cancel.save(), undefined, 'a cancel below the $120 the company covered was saved');
    assert.ok(refused(cancel) && refused(cancel).message.includes('$100.00'), cancel.describe());
    const notPaid = receiptForm({ stored: shopReceipt(), ads: [shopAd(150)], fields: notPaidShopFields, edit: rows => rows.map(r => ({ ...r, amount: '800' })) });
    assert.equal(await notPaid.save(), undefined, 'a Not Paid plan below the used $150 was saved');
    assert.ok(refused(notPaid) && refused(notPaid).message.includes('$150.00') && refused(notPaid).message.includes('$82.49'), notPaid.describe());
  });

  await check('#4 local mode releases the due on a cancel too (r5z), so its floor leaves it out as server mode does', async () => {
    // After the receipt save the local form releases the ads' due rows (releaseCanceledDeliveryDueFunding): saved[1] is that ad write.
    const local = form => { form.state.serverMode = false; return form; };
    for (const fields of [cancelFields, { ...cancelFields, 'receipt-status': 'Lost', 'status-lost-resolution': 'empty' }]) {
      const delivered = local(receiptForm({ stored: legacyDelivered(), ads: [driverAd50()], fields: { ...fields, 'receipt-serial': '12345' }, defaultRate: 10 }));
      await delivered.save();
      assert.ok(!refused(delivered) && delivered.saved[0], `${fields['receipt-status']}: before: refused ("$45.00 ... cannot go down to $30.00") - ${delivered.describe()}`);
      assert.deepEqual([delivered.saved[0].status, delivered.saved[0].debtAmountUSD, delivered.saved[1].dueAllocations], [fields['receipt-status'], 50, []]);
    }
    const shop = local(receiptForm({ stored: shopReceipt({ amountUSD: 100, amountLocal: 970 }), ads: [shopAd(100)], fields: cancelFields,
      edit: rows => rows.map(r => ({ ...r, amount: '485' })) }));
    await shop.save();
    assert.ok(!refused(shop), `before: refused ("$100.00 ... cannot go down to $50.00") - ${shop.describe()}`);
    assert.deepEqual([shop.saved[0].status, shop.saved[0].amountUSD, shop.saved[1].dueAllocations, shop.saved[1].receiptId], ['Canceled', 50, [], '']);
    // A local Not Paid edit of the delivered receipt still reads the $50 debt it keeps (r5 #50).
    const notPaid = local(receiptForm({ stored: legacyDelivered(), ads: [driverAd50()], defaultRate: 10, fields: { 'receipt-status': 'Not Paid',
      'notpaid-collection-value': 'delivery', 'receipt-serial': 'D5', 'receipt-delivery-place': 'Hay Andalus', 'receipt-quoted-delivery-fee': '10',
      'receipt-phone-search': '0923456789' } }));
    const kept = await notPaid.save();
    assert.ok(kept, notPaid.describe());
    assert.deepEqual([kept.debtAmountUSD, kept.amountUSD], [50, 30]);
  });

  const failed = results.filter(r => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  process.exit(failed.length ? 1 : 0);
})().catch(error => {
  console.error(error);
  process.exit(1);
});
