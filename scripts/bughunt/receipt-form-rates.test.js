#!/usr/bin/env node
// Bug-hunt group f02-receipt-form-rates: the receipt form's rates and numbers, driven through the
// real src/ functions (scripts/helpers/load-browser-source.js), never the generated bundles.
//   src-main-65#5  a Rate 1 the server stored as its 0.001 zero-rate sentinel reopens as 0
//   src-main-65#7  a method change refills the market rate unrounded (6.875 stayed 6.875, not 6.88)
//   src-main-61#1  a delivery row switched to a dollar method converts at the receipt's full rate
//   src-main-65#4  the new-receipt debt warning reads the debt USD first, as the server does
//   src-main-65#8  a saved receipt whose method goes away and comes back keeps its own number
// Exits 1 when any check fails.
const loadBrowserSource = require('../helpers/load-browser-source.js');

const results = [];
async function check(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`PASS  ${name}`);
  } catch (error) {
    results.push({ name, ok: false });
    console.log(`FAIL  ${name}\n      ${error && error.message ? error.message : error}`);
  }
}
function assert(condition, message) {
  if (!condition) throw new Error(message);
}
function same(actual, expected, message) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) throw new Error(`${message}: expected ${e}, got ${a}`);
}

const plainEscape = value => (value === null || value === undefined ? '' : String(value)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;'));
const classList = () => {
  const set = new Set();
  return { add: (...n) => n.forEach(x => set.add(x)), remove: (...n) => n.forEach(x => set.delete(x)), contains: n => set.has(n), toggle() {} };
};
const element = (id = '', value = '') => ({
  id, value: String(value), dataset: {}, style: {}, disabled: false, readOnly: false, checked: false, placeholder: '', title: '',
  textContent: '', innerHTML: '', isConnected: true, classList: classList(), closest: () => null, querySelector: () => null,
  querySelectorAll: () => [], setAttribute() {}, getAttribute: () => null, removeAttribute() {}, addEventListener() {}, focus() {},
  remove() { this.isConnected = false; }
});

function fixture() {
  const fx = loadBrowserSource();
  fx.run('Security').escapeHtml = plainEscape;
  const notes = [];
  fx.sandbox.showNotification = (title, message, type) => notes.push({ title, message, type });
  return { ...fx, notes };
}

// One payment row of the receipt form / delivery modal: { '.payment-method': 'Cash (LYD)', ... } -> a row element.
function paymentRow(cells) {
  const row = element();
  const els = {};
  for (const [sel, value] of Object.entries(cells)) els[sel] = Object.assign(element('', value), { closest: () => row });
  row.querySelector = sel => els[sel] || null;
  return row;
}

// The values renderReceiptFinancials writes into each payment card (what the opened form shows).
function renderedRows(html) {
  const values = cls => [...html.matchAll(new RegExp(`class="${cls}[ "][^>]*?value="([^"]*)"`, 'g'))].map(m => m[1]);
  const methods = [...html.matchAll(/<select class="payment-method[\s\S]*?<\/select>/g)]
    .map(m => (m[0].match(/<option value="([^"]*)" selected>/) || [])[1]);
  const amounts = values('payment-amount');
  const rate1 = values('payment-rate1');
  const rate2 = values('payment-rate2');
  const types = values('collection-type');
  return methods.map((method, i) => ({ method, amount: amounts[i], rate1: rate1[i], rate2: rate2[i], collectionType: types[i] }));
}

// The receipt form opened on a stored receipt (rows exactly as the modal renders them), with saves captured.
function openReceiptForm(stored, { receipts = [stored], fields = {} } = {}) {
  const fx = fixture();
  const { sandbox, state, run } = fx;
  state.serverMode = true;
  state.currentUser = { id: 'admin', role: 'Admin', permissions: {}, name: 'Office Admin' };
  state.users = [state.currentUser];
  state.customers = [{ id: 'c1', name: 'Customer One', platform: 'Facebook', phones: ['0912345678', '0923456789'] }];
  state.receipts = receipts;
  state.activeModal = 'receipt';
  state.modalData = stored;
  state.defaultExchangeRate = 7;
  const els = new Map(Object.entries({
    'receipt-editing-id': stored.id, 'receipt-customer-id': stored.customerId, 'receipt-status': stored.status,
    'paid-collection-value': 'office', 'notpaid-collection-value': 'office', 'receipt-quoted-delivery-fee': '0',
    'receipt-serial': stored.serialNumber || '', 'receipt-phone-search': stored.phoneNumber || '', ...fields
  }).map(([id, value]) => [id, element(id, value)]));
  sandbox.document.getElementById = id => els.get(id) || els.set(id, element(id)).get(id);
  const filled = run('_fillReceiptFormRows')(stored);
  const shown = renderedRows(String(run('renderReceiptFinancials')(filled, filled, [])));
  const rows = shown.map(r => paymentRow({ '.payment-method': r.method, '.payment-amount': r.amount, '.payment-rate1': r.rate1,
    '.payment-rate2': r.rate2, '.collection-type': r.collectionType, '.payment-r1-display': '', '.payment-r2-display': '' }));
  sandbox.document.querySelectorAll = sel => (sel === '.payment-split-item' ? rows : []);
  sandbox.document.querySelector = () => null;
  const saved = [];
  sandbox.updateRecord = async (array, id, record) => { saved.push(record); return true; };
  sandbox.requireReceiptCustomerRiskAcknowledgement = () => false;
  sandbox.addLog = () => {};
  sandbox.clearUrlParams = () => {};
  return { ...fx, shown, saved, field: id => sandbox.document.getElementById(id) };
}

(async () => {
  console.log('\n=== src-main-65#5: the server\'s 0.001 zero-rate sentinel reads as Rate 1 = 0 ===');

  // What POST /api/collections/receipts stores for a Paid Bank Transfer (LYD) 7000 at Rate 1 0 / Rate 2 7:
  // sanitize_json clamps every numeric "rate" up to MIN_EXCHANGE_RATE.
  const bankRow = { method: 'Bank Transfer (LYD)', amount: 7000, rate: 0.001, rate2: 7, collectionType: 'office', deliveryPersonId: '' };
  const bankReceipt = {
    id: 'rb1', recordType: 'receipt', customerId: 'c1', status: 'Paid', isPaid: true, deliveryStatus: 'Office', serialNumber: 'B5',
    finalReceiptNo: 'B5', paymentMethod: 'Bank Transfer (LYD)', amountUSD: 1000, amountLocal: 0, exchangeRate: 7, phoneNumber: '0912345678',
    statusDetail: { paidCollection: 'office' }, payments: [bankRow], plannedPayments: [], transfers: [], editHistory: [],
    createdAt: '2026-11-01T10:00:00.000Z', startDate: '2026-11-01T10:00:00.000Z', endDate: '2026-11-01T10:00:00.000Z', _lastModified: 100
  };

  await check('paymentRate1Value reads the stored 0.001 sentinel (number or text) as 0', () => {
    const { sandbox } = fixture();
    same(sandbox.paymentRate1Value(bankRow), 0, 'Bank Transfer (LYD) row stored with rate 0.001');
    same(sandbox.paymentRate1Value({ method: 'Sadad', rate: '0.001' }), 0, 'Sadad row with rate "0.001"');
    same(sandbox.paymentRate1Value({ method: 'LTT', rate: 0.0005 }), 0, 'LTT row below the sentinel');
  });

  await check('paymentRate1Value keeps every real rate, a stored 0 and the missing-rate defaults', () => {
    const { sandbox, state } = fixture();
    state.defaultExchangeRate = 5.5;
    same(sandbox.paymentRate1Value({ method: 'Sadad', rate: 0 }), 0, 'stored 0');
    same(sandbox.paymentRate1Value({ method: 'Libyana', rate: 0.7 }), 0.7, 'Libyana 0.70');
    same(sandbox.paymentRate1Value({ method: 'Madar', rate: '0.75' }), '0.75', 'Madar "0.75" as typed');
    same(sandbox.paymentRate1Value({ method: 'Cash (LYD)', rate: 1 }), 1, 'Cash (LYD) 1');
    same(sandbox.paymentRate1Value({ method: 'Cash (USD)', rate: 7.1234 }), 7.1234, 'a dollar row at 7.1234');
    same(sandbox.paymentRate1Value({ method: 'Sadad' }), 0, 'missing rate, zero-rate method');
    same(sandbox.paymentRate1Value({ method: 'Cash (LYD)', rate: '' }), 1, 'blank rate, Cash (LYD)');
    same(sandbox.paymentRate1Value({ method: 'Libyana', rate: null }), 0.7, 'null rate, Libyana');
  });

  await check('the reopened form shows Rate 1 = 0 for the stored sentinel row (was 0.001)', () => {
    const form = openReceiptForm(bankReceipt);
    same(form.shown.map(r => [r.method, r.amount, r.rate1, r.rate2]), [['Bank Transfer (LYD)', '7000', '0', '7']], 'rendered row');
  });

  await check('re-saving the reopened receipt (phone edit) keeps amountLocal 0 and records only the phone (was amountLocal 7)', async () => {
    const form = openReceiptForm(bankReceipt);
    form.run('initReceiptSerialOnOpen()');
    form.field('receipt-phone-search').value = '0923456789';
    await form.run('_saveReceiptFromModalInner()');
    assert(form.saved.length === 1, `nothing saved: ${JSON.stringify(form.notes)}`);
    const sent = form.saved[0];
    same([sent.amountLocal, sent.amountUSD, sent.exchangeRate, sent.serialNumber], [0, 1000, 7, 'B5'], 'saved money and number');
    same(Array.from(sent.editHistory.slice(-1)[0].changes, c => c.field), ['Phone Number'], 'edit history of the phone edit');
  });

  // A split: the sentinel bank row plus 700 LYD cash (stored amountLocal 700, amountUSD 1100).
  const splitReceipt = {
    ...bankReceipt, id: 'rs1', serialNumber: '12851', finalReceiptNo: '12851', paymentMethod: 'Split Payment', amountUSD: 1100, amountLocal: 700,
    exchangeRate: 0.6364, payments: [bankRow, { method: 'Cash (LYD)', amount: 700, rate: 1, rate2: 7, collectionType: 'office', deliveryPersonId: '' }]
  };

  await check('re-saving a split keeps amountLocal 700 and its 700/1100 rate (was 707 and 707/1100)', async () => {
    const form = openReceiptForm(splitReceipt);
    form.run('initReceiptSerialOnOpen()');
    form.field('receipt-phone-search').value = '0923456789';
    await form.run('_saveReceiptFromModalInner()');
    assert(form.saved.length === 1, `nothing saved: ${JSON.stringify(form.notes)}`);
    const sent = form.saved[0];
    same([sent.amountLocal, sent.amountUSD], [700, 1100], 'saved money');
    assert(Math.abs(sent.exchangeRate - 700 / 1100) < 1e-9, `exchangeRate ${sent.exchangeRate}, expected 700/1100`);
    assert(!sent.editHistory.slice(-1)[0].changes.some(c => c.field === 'Payments' || c.field === 'Amount (LYD)'),
      `untouched rows were recorded as an edit: ${JSON.stringify(sent.editHistory.slice(-1)[0].changes)}`);
  });

  await check('Mark Collected and the receipt card count the sentinel row as 0 LYD (was 7 LYD)', () => {
    const { sandbox, state, run } = fixture();
    run("Security.escapeHtml = s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\"/g, '&quot;')");
    state.customers = [{ id: 'c1', name: 'Ali' }];
    state.receipts = [splitReceipt];
    same(Array.from(run('_receiptCollectionBreakdown')(splitReceipt), r => [r.method, r.amount]), [['Cash (LYD)', 700]], 'collection breakdown');
    const html = String(sandbox.renderReceiptsView());
    assert(/Total Paid:<\/span><span>700\.00 LYD/.test(html), 'the receipt card\'s Total Paid is not 700.00 LYD');
    assert(!html.includes('@ 0.001'), 'the receipt card shows the sentinel as "@ 0.001"');
    assert(html.includes('@ 1<'), 'the cash row lost its "@ 1" rate');
  });

  console.log('\n=== src-main-65#7: a method change refills the market rate unrounded ===');

  function methodSwitch(marketRate, start) {
    const fx = fixture();
    fx.state.defaultExchangeRate = marketRate;
    fx.sandbox.updateReceiptTotals = () => {};
    const row = paymentRow({ '.payment-method': start.method, '.payment-rate1': start.rate1, '.payment-rate2': start.rate2 });
    const to = method => {
      const select = row.querySelector('.payment-method');
      select.value = method;
      fx.sandbox.onPaymentMethodChange(select);
      return [row.querySelector('.payment-rate1').value, row.querySelector('.payment-rate2').value];
    };
    return { ...fx, to };
  }

  await check('Cash (LYD) -> USDT -> Cash (LYD) at market rate 6.875 refills Rate 2 = 6.875 (was 6.88)', () => {
    const form = methodSwitch(6.875, { method: 'Cash (LYD)', rate1: '1', rate2: '6.875' });
    same(form.to('USDT'), ['0.00', '0'], 'USDT');
    same(form.to('Cash (LYD)'), ['1.00', '6.875'], 'back to Cash (LYD)');
    same(form.to('Libyana'), ['0.70', '6.875'], 'Libyana keeps the typed Rate 2');
  });

  await check('a legacy method that defaults Rate 1 to the market rate gets 7.1234, not 7.12', () => {
    const form = methodSwitch(7.1234, { method: 'Cash (LYD)', rate1: '1', rate2: '7.1234' });
    same(form.to('Moamalat'), ['7.1234', '7.1234'], 'legacy method');
  });

  await check('a two-decimal market rate still reads as before (9.70, 0.00, 1.00, 0.75)', () => {
    const form = methodSwitch(9.7, { method: 'Cash (LYD)', rate1: '1', rate2: '' });
    same(form.to('Madar'), ['0.75', '9.70'], 'Madar with an empty Rate 2');
    same(form.to('Bank Transfer (USD)'), ['0.00', '0'], 'Bank Transfer (USD)');
    same(form.to('Transfer Office'), ['1.00', '9.70'], 'Transfer Office');
  });

  await check('the split editor refills Rate 2 = 6.875 after a dollar method (was 6.88)', () => {
    const { sandbox, state } = fixture();
    state.defaultExchangeRate = 6.875;
    const fields = { '.split-method': element('', 'USDT'), '.split-rate': element('', '1'), '.split-rate2': element('', '6.875') };
    const row = { querySelector: sel => fields[sel] || null };
    fields['.split-method'].closest = () => row;
    sandbox.onSplitMethodChange(fields['.split-method']);
    same([fields['.split-rate'].value, fields['.split-rate2'].value], ['0.00', '0'], 'USDT');
    fields['.split-method'].value = 'Cash (LYD)';
    sandbox.onSplitMethodChange(fields['.split-method']);
    same([fields['.split-rate'].value, fields['.split-rate2'].value], ['1.00', '6.875'], 'Cash (LYD)');
  });

  console.log('\n=== src-main-61#1: a delivery row switched to a dollar method converts at the receipt\'s full rate ===');

  function deliveryRow(receiptRate) {
    const fx = fixture();
    const { sandbox, state, run } = fx;
    state.defaultExchangeRate = 7;
    state.receipts = [{ id: 'd1', recordType: 'receipt', customerId: 'c1', status: 'Not Paid', isPaid: false, deliveryStatus: 'Needs Delivery',
      statusDetail: { notPaidCollection: 'delivery' }, deliveryPersonId: 'drv1', tempReceiptNo: 'D7', exchangeRate: receiptRate,
      amountUSD: 100, debtAmountUSD: 100, payments: [], plannedPayments: [] }];
    run("_deliveryCompletionOpen = { id: 'd1', lastMod: 0 }");
    sandbox.updateReceiptDeliveryCompletionComputed = () => {};
    // The modal's first row: Cash (LYD), as _deliveryPaymentRowHtml seeds it.
    const row = paymentRow({ '.payment-method': 'Cash (LYD)', '.payment-amount': '', '.payment-rate1': '1', '.payment-rate2': String(receiptRate) });
    const to = method => {
      const select = row.querySelector('.payment-method');
      select.value = method;
      sandbox.onDeliveryPaymentMethodChange(select);
      return row.querySelector('.payment-rate1').value;
    };
    // The driver types the dollars collected; the modal compares amount x Rate 1 with the debt.
    const result = amount => {
      row.querySelector('.payment-amount').value = String(amount);
      const collected = run('getPaymentTotalsFromDom')({ querySelectorAll: sel => (sel === '.payment-split-item' ? [row] : []) }).totalR1;
      return run('compareDebt')(run('getReceiptCollectionTarget')(state.receipts[0]).amountLocal, collected).paymentResult;
    };
    return { ...fx, to, result };
  }

  await check('receipt rate 7.1234: Cash (USD) gets Rate 1 = 7.1234 and $100 pays the $100 debt exactly (was 7.12, UNDERPAID)', () => {
    const d = deliveryRow(7.1234);
    same(d.to('Cash (USD)'), '7.1234', 'Rate 1 after the switch');
    same(d.result(100), 'PAID_EXACT', 'payment result for $100');
  });

  await check('receipt rate 7.125: USDT gets Rate 1 = 7.125 and $100 is PAID_EXACT (was 7.13, OVERPAID)', () => {
    const d = deliveryRow(7.125);
    same(d.to('USDT'), '7.125', 'Rate 1 after the switch');
    same(d.result(100), 'PAID_EXACT', 'payment result for $100');
  });

  await check('delivery Rate 1 still reads 1.00 / 0.70 / 0.75 / 7.15, never 0', () => {
    const d = deliveryRow(7.15);
    same(d.to('Bank Transfer (USD)'), '7.15', 'Bank Transfer (USD) at 7.15');
    same(d.to('Cash (LYD)'), '1.00', 'Cash (LYD)');
    same(d.to('Libyana'), '0.70', 'Libyana');
    same(d.to('Madar'), '0.75', 'Madar');
    same(d.to('Sadad'), '1.00', 'Sadad (LYD, 1:1)');
  });

  console.log('\n=== src-main-65#4: the new-receipt debt warning reads the debt USD first, as the server does ===');

  function riskNotices(receipts, ads = []) {
    const { sandbox, state } = fixture();
    state.defaultExchangeRate = 7;
    state.customers = [{ id: 'c1', name: 'Risk Customer', platform: 'Facebook', phones: ['0910000000'] }];
    state.receipts = receipts.map(r => ({ recordType: 'receipt', customerId: 'c1', transfers: [], createdAt: '2026-11-01T00:00:00Z', ...r }));
    state.ads = ads;
    return Object.fromEntries(sandbox.getReceiptCustomerRiskNotices('c1').map(n => [n.receipt.id, n.cents]));
  }
  const delivery = { status: 'Not Paid', isPaid: false, deliveryStatus: 'Needs Delivery', statusDetail: { notPaidCollection: 'delivery' } };

  await check('a Libyana-planned delivery debt (14.30 USD, 70 LYD at Rate 2 7) warns $14.30, not $10.00', () => {
    same(riskNotices([{ id: 'lib', ...delivery, amountUSD: 14.3, amountLocal: 70, exchangeRate: 7, debtAmountUSD: 14.3, debtAmountLocal: 70 }]),
      { lib: 1430 }, 'notice cents');
  });

  await check('a debt stored with the 0.001 sentinel rate warns $71.43, not $500,000', () => {
    same(riskNotices([{ id: 'sen', ...delivery, amountUSD: 71.43, amountLocal: 500, exchangeRate: 0.001 }]), { sen: 7143 }, 'notice cents');
  });

  await check('Cash (LYD) 100 at 7 warns $14.30 as the receipt card does, not $14.29', () => {
    same(riskNotices([{ id: 'cash', ...delivery, amountUSD: 14.3, amountLocal: 100, exchangeRate: 7, debtAmountUSD: 14.3, debtAmountLocal: 100 }]),
      { cash: 1430 }, 'notice cents');
  });

  await check('a legacy Delivered receipt with an office marker warns its gross debt, not its collected cash', () => {
    same(riskNotices([{ id: 'leg', status: 'Not Paid', isPaid: false, deliveryStatus: 'Delivered', statusDetail: { notPaidCollection: 'office' },
      amountUSD: 30, amountLocal: 300, debtAmountUSD: 50, debtAmountLocal: 500, exchangeRate: 10 }]), { leg: 5000 }, 'notice cents');
  });

  await check('LYD with no USD still converts at a trusted rate; an office debt still reads its amountUSD', () => {
    same(riskNotices([
      { id: 'lyd', ...delivery, amountUSD: 0, amountLocal: 500, exchangeRate: 10 },
      { id: 'off', status: 'Not Paid', isPaid: false, deliveryStatus: 'Office', statusDetail: { notPaidCollection: 'office' }, amountUSD: 30, amountLocal: 300, exchangeRate: 10 }
    ]), { lyd: 5000, off: 3000 }, 'notice cents');
  });

  await check('a zero-value driver receipt still warns the debt on its linked ad', () => {
    same(riskNotices([{ id: 'zero', ...delivery, amountUSD: 0, amountLocal: 0, exchangeRate: 7 }],
      [{ id: 'ad1', customerId: 'c1', amountUSD: 20, paymentStatus: 'not_paid', collectionMethod: 'driver', linkedDeliveryReceiptId: 'zero' }]),
    { zero: 2000 }, 'notice cents');
  });

  console.log('\n=== src-main-65#8: a saved receipt whose method goes away and comes back keeps its own number ===');

  function serialForm({ receipts, modalData, serial }) {
    const fx = fixture();
    const { sandbox, state } = fx;
    state.receipts = receipts;
    state.modalData = modalData;
    const els = { 'receipt-serial': element('receipt-serial', serial), 'receipt-status': element('receipt-status', 'Paid') };
    sandbox.document.getElementById = id => els[id] || null;
    const rows = methods => {
      const list = methods.map(m => paymentRow({ '.payment-method': m }));
      sandbox.document.querySelectorAll = sel => (sel === '.payment-split-item' ? list : []);
      sandbox.syncReceiptSerialWithPaymentMethods({ reissue: true });
      return els['receipt-serial'].value;
    };
    return { ...fx, rows, open: methods => {
      const list = methods.map(m => paymentRow({ '.payment-method': m }));
      sandbox.document.querySelectorAll = sel => (sel === '.payment-split-item' ? list : []);
      sandbox.initReceiptSerialOnOpen();
      return els['receipt-serial'].value;
    } };
  }
  const paid = (id, method, serialNumber, extra = {}) => ({ id, recordType: 'receipt', customerId: 'c1', status: 'Paid', isPaid: true,
    paymentMethod: method, serialNumber, payments: [{ method, amount: 100, rate: 1, rate2: 7 }], ...extra });

  await check('saved B5: Bank Transfer (LYD) -> Sadad -> Bank Transfer (LYD) gives B5 back (was B6)', () => {
    const b5 = paid('r5', 'Bank Transfer (LYD)', 'B5');
    const form = serialForm({ receipts: [paid('r4', 'Bank Transfer (LYD)', 'B4'), b5], modalData: b5, serial: 'B5' });
    same(form.open(['Bank Transfer (LYD)']), 'B5', 'opened');
    same(form.rows(['Sadad']), 'E1', 'after Sadad');
    same(form.rows(['Bank Transfer (LYD)']), 'B5', 'back to Bank Transfer (LYD)');
    same(form.rows(['Bank Transfer (USD)']), 'B5', 'same group');
  });

  await check('saved B5: adding a Cash row clears the number, removing it gives B5 back (was B6)', () => {
    const b5 = paid('r5', 'Bank Transfer (LYD)', 'B5');
    const form = serialForm({ receipts: [paid('r4', 'Bank Transfer (LYD)', 'B4'), b5], modalData: b5, serial: 'B5' });
    same(form.rows(['Bank Transfer (LYD)', 'Cash (LYD)']), '', 'with a Cash row');
    same(form.rows(['Bank Transfer (LYD)']), 'B5', 'Cash row removed');
  });

  await check('a saved legacy S receipt "4" keeps 4 after a detour through Sadad', () => {
    const s4 = paid('r1', 'Libyana', '4');
    const form = serialForm({ receipts: [paid('r0', 'LTT', 'S7'), s4], modalData: s4, serial: '4' });
    same(form.rows(['Sadad']), 'E1', 'after Sadad');
    same(form.rows(['Madar']), '4', 'back in the S group');
  });

  await check('a real method change still re-issues from the new group; a paper number is never restored into a group', () => {
    const b5 = paid('r5', 'Bank Transfer (LYD)', 'B5');
    const moved = serialForm({ receipts: [paid('e2', 'Sadad', 'E2'), b5], modalData: b5, serial: 'B5' });
    same(moved.rows(['USDT']), 'E3', 'B5 moved to USDT');
    const cash = paid('rc', 'Cash (LYD)', '12851');
    const paper = serialForm({ receipts: [paid('r4', 'Bank Transfer (LYD)', 'B4'), cash], modalData: cash, serial: '12851' });
    same(paper.rows(['Libyana']), 'S1', 'paper 12851 switched to Libyana');
    same(paper.rows(['Bank Transfer (LYD)']), 'B5', 'then Bank Transfer (LYD)');
    const fresh = serialForm({ receipts: [paid('r4', 'Bank Transfer (LYD)', 'B4')], modalData: null, serial: '' });
    same(fresh.rows(['Sadad']), 'E1', 'new receipt, Sadad');
    same(fresh.rows(['Bank Transfer (LYD)']), 'B5', 'new receipt, Bank Transfer (LYD)');
  });

  const failed = results.filter(r => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  process.exit(failed.length ? 1 : 0);
})().catch(error => {
  console.error(error);
  process.exit(1);
});
