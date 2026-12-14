#!/usr/bin/env node
/**
 * Bug hunt round 5, src/15b-clothes.js (the Clothes System).
 *
 * #61 clothesParsePromptMoney read a comma decimal with a leading zero as thousands: "0,500" (half a dinar
 *     typed dinar,dirham style; "٠،٥٠٠" on an Arabic keyboard) became 500, so "Record payment" on a 750 LYD
 *     order saved 500 paid while "0.500" was refused. Thousands never start with 0 now (round 4's rule in its
 *     twin studioParseAmount, 15g): such text is refused, "1,500" and "0,5" still read as before.
 * #62 A version 409 on an order edit re-reads the order and reloads the form. When the re-read came back after
 *     Cancel and another form opened (Edit order B, New order), that form was redrawn as "Edit order A" with
 *     A's lines, version and id, and its typing was lost; a Save then updated A. The fresh copy is still
 *     stored, but the form is reloaded only while A's own form is open (updateRecord's rule).
 *
 * Loads the authoritative src/ fragments (the main manifest, then the lazy clothes.js sources), never a
 * generated bundle.
 *
 * Run: node scripts/bughunt/r5-15b_clothes.test.js
 */
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const loadBrowserSource = require('../helpers/load-browser-source.js');

const root = path.resolve(__dirname, '../..');
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'src/manifest.json'), 'utf8'));

let failed = 0;
function check(name, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}`);
  if (!ok) {
    failed += 1;
    console.log(`     expected: ${JSON.stringify(expected)}`);
    console.log(`     actual:   ${JSON.stringify(actual)}`);
  }
}
const copy = value => JSON.parse(JSON.stringify(value ?? null));

function fixture() {
  const fx = loadBrowserSource();
  for (const file of manifest.lazy['clothes.js']) {
    vm.runInContext(fs.readFileSync(path.join(root, 'src', file), 'utf8'), fx.sandbox, { filename: `src/${file}` });
  }
  const notes = [];
  fx.sandbox.showNotification = (title, message, type) => { notes.push({ title: String(title), message: String(message), type }); };
  fx.sandbox.updateClothesOrdersFiltered = () => {};
  fx.sandbox.updateUrlParams = () => {};
  fx.sandbox.clearUrlParams = () => {};  // closeModal's URL clean-up (the sandbox has no URLSearchParams)
  return { ...fx, notes };
}

// ---- #61 a zero-led comma amount is refused, not read as hundreds -----------------------------------------

function parsed(sandbox, typed) {
  const value = sandbox.clothesParsePromptMoney(typed);
  return Number.isNaN(value) ? 'refused' : value;
}

function unpaid(totalLYD) {
  return { id: 'o1', orderNo: 7, customerName: 'Sara', status: 'New', paymentStatus: 'Not Paid', amountPaidLYD: 0, deliveryFeeLYD: 0,
    lines: [{ productId: 'p1', qty: 1, priceLYD: totalLYD }], _lastModified: 4, createdBy: 'admin' };
}

// Types `typed` into the order's "Record payment" box (or the Partially Paid box) and reports what was saved.
async function pay(typed, { totalLYD = 750, serverMode = true, box = 'record' } = {}) {
  const { sandbox, state, notes } = fixture();
  state.clothesOrders = [unpaid(totalLYD)];
  const sent = [], patched = [];
  sandbox.appPrompt = async () => typed;
  sandbox.isServerModeEnabled = () => serverMode;
  sandbox.apiMutateClothesOrder = async request => { sent.push([request.paymentStatus, copy(request.data)]); return {}; };
  sandbox.applyClothesOrderMutationResponse = () => {};
  sandbox.updateRecord = async (array, id, updates) => { patched.push([updates.paymentStatus, updates.amountPaidLYD]); return true; };
  if (box === 'record') await sandbox.recordClothesOrderPayment('o1');
  else await sandbox.setClothesOrderPayment('o1', 'Partially Paid');
  return { saved: serverMode ? sent : patched, errors: notes.filter(n => n.type === 'error').map(n => n.title) };
}

async function zeroLedCommaChecks() {
  const { sandbox } = fixture();
  // Each of these read as hundreds (or thousands) before: "0,500" was 500, "0,500.50" 500.5, "0,500,000" 500000.
  const zeroLed = ['0,500', '0,125', '00,750', '000,125', '٠،٥٠٠', '٠٬٥٠٠', '0،500', '٠,٥٠٠', '0,500.50', '0,500.', '0,500,000'];
  check('#61 a comma amount whose first group starts with 0 is refused (as "0.500" is)',
    zeroLed.map(typed => [typed, parsed(sandbox, typed)]), zeroLed.map(typed => [typed, 'refused']));
  check('#61 "0.500" was already refused; "0,000" is refused too, as studioParseAmount refuses it',
    [parsed(sandbox, '0.500'), parsed(sandbox, '0,000')], ['refused', 'refused']);
  // What already worked keeps working.
  const kept = [['1,500', 1500], ['1,250.50', 1250.5], ['١٬٢٥٠', 1250], ['10,000', 10000], ['100,000.5', 100000.5], ['1,000,000', 1000000],
    ['0,5', 0.5], ['0,50', 0.5], ['٠،٥', 0.5], ['12,5', 12.5], ['0.5', 0.5], ['0', 0], ['750', 750], [' ‏750.5 ', 750.5]];
  check('#61 unchanged: thousands led by 1-9 and short comma decimals read as before',
    kept.map(([typed]) => [typed, parsed(sandbox, typed)]), kept);
  check('#61 unchanged: unclear text stays refused',
    ['1.500,00', '12,5.5', '1,5000', '1 500', '12.345', '1,2,3', '-5', 'abc'].map(typed => parsed(sandbox, typed)),
    ['refused', 'refused', 'refused', 'refused', 'refused', 'refused', 'refused', 'refused']);

  // The scenario: a 750 LYD order, nothing paid, "Record payment" typed half a dinar with a comma.
  check('#61 server: "0,500" in Record payment saves nothing (before: Partially Paid 500)',
    await pay('0,500'), { saved: [], errors: ['Invalid amount'] });
  check('#61 server: Arabic "٠،٥٠٠" in Record payment saves nothing',
    await pay('٠،٥٠٠'), { saved: [], errors: ['Invalid amount'] });
  check('#61 local: "0,500" in Record payment writes nothing',
    await pay('0,500', { serverMode: false }), { saved: [], errors: ['Invalid amount'] });
  check('#61 server: "0,500" in the Partially Paid box saves nothing',
    await pay('0,500', { box: 'partial' }), { saved: [], errors: ['Invalid amount'] });
  check('#61 server: on a 500 LYD order "0,500" no longer marks it Paid in full',
    await pay('0,500', { totalLYD: 500 }), { saved: [], errors: ['Invalid amount'] });
  // What already worked keeps working.
  check('#61 unchanged: "0,5" records half a dinar',
    await pay('0,5'), { saved: [['Partially Paid', { amountPaidLYD: 0.5 }]], errors: [] });
  check('#61 unchanged: "1,500" on a 2,000 LYD order records 1500',
    await pay('1,500', { totalLYD: 2000 }), { saved: [['Partially Paid', { amountPaidLYD: 1500 }]], errors: [] });
  check('#61 unchanged (local): "1,500" in the Partially Paid box writes 1500',
    await pay('1,500', { totalLYD: 2000, serverMode: false, box: 'partial' }), { saved: [['Partially Paid', 1500]], errors: [] });
}

// ---- #62 a late 409 re-read reloads only the order's own form ---------------------------------------------

function storedOrder(id, version, qty, customerName) {
  return { id, orderNo: id === 'oA' ? 1 : 2, customerName, customerPhone: '', status: 'New', paymentStatus: 'Not Paid', amountPaidLYD: 0,
    deliveryFeeLYD: 0, lines: [{ productId: 'p1', color: 'Red', size: 'M', qty, priceLYD: 100, costUSDAtSale: 5 }],
    stockDeducted: true, _lastModified: version, createdBy: 'admin' };
}

// Server mode. Edit order A is saved and the server answers a version 409. While the re-read of A is in
// flight, `meanwhile` runs (the user cancels and opens another form, or nothing). Reports which form is open
// afterwards and with what lines and version.
async function conflictWhile(meanwhile) {
  const { sandbox, state, run, notes } = fixture();
  state.clothesProducts = [{ id: 'p1', name: 'Dress', costUSD: 5, variants: [{ color: 'Red', size: 'M', qty: 10 }], createdBy: 'admin' }];
  state.clothesOrders = [storedOrder('oA', 6, 2, 'Ahmed'), storedOrder('oB', 9, 1, 'Mona')];
  sandbox.isServerModeEnabled = () => true;
  const renders = [];
  sandbox.renderModal = () => { renders.push(state.activeModal ? (state.modalData ? state.modalData.id : 'new') : 'none'); };
  sandbox.editClothesOrder('oA');
  renders.length = 0;
  const fields = {
    'clothes-order-customer': 'Ahmed', 'clothes-order-phone': '', 'clothes-order-fee': '0', 'clothes-order-paystatus': 'Not Paid',
    'clothes-order-paid': '', 'clothes-order-method': '', 'clothes-order-note': '', 'clothes-order-editing-id': 'oA'
  };
  sandbox.document.getElementById = id => (id in fields ? { value: fields[id] } : null);
  const sent = [];
  sandbox.apiMutateClothesOrder = async request => {
    sent.push([request.action, request.orderId, request.expectedLastModified]);
    throw Object.assign(new Error('Conflict: order has changed'), { status: 409 });
  };
  sandbox.apiGetEntity = async (collection, id) => {
    meanwhile(sandbox);
    return { data: { ...storedOrder('oA', 7, 3, 'Ahmed'), id } };  // a colleague raised A to 3 pieces
  };
  const saved = await sandbox.saveClothesOrderFromModal();
  return {
    saved,
    sent,
    modal: state.activeModal,
    data: state.modalData ? state.modalData.id : null,
    version: run('_clothesOrderEditBaseline'),
    lines: copy(run('_clothesTempOrderLines')).map(l => `${l.productId || '-'} x${l.qty}`),
    storedA: state.clothesOrders.find(o => o.id === 'oA')._lastModified,
    renders,
    conflictToast: notes.some(n => n.type === 'error')
  };
}

async function conflictReloadChecks() {
  check('#62 Edit order B opened during the re-read keeps B (before: redrawn as order A with A\'s lines and version)',
    await conflictWhile(sandbox => { sandbox.closeModal(); sandbox.editClothesOrder('oB'); }),
    { saved: false, sent: [['update', 'oA', 6]], modal: 'clothes-order', data: 'oB', version: 9, lines: ['p1 x1'], storedA: 7, renders: ['oB'], conflictToast: true });
  check('#62 New order opened during the re-read stays a new order',
    await conflictWhile(sandbox => { sandbox.closeModal(); sandbox.showClothesOrderModal(); }),
    { saved: false, sent: [['update', 'oA', 6]], modal: 'clothes-order', data: null, version: 0, lines: ['- x1'], storedA: 7, renders: ['new'], conflictToast: true });
  check('#62 a form closed during the re-read stays closed and keeps no order as modal data',
    await conflictWhile(sandbox => { sandbox.closeModal(); }),
    { saved: false, sent: [['update', 'oA', 6]], modal: null, data: null, version: 6, lines: [], storedA: 7, renders: [], conflictToast: true });
  // What already worked keeps working: A's own form, still open, takes the colleague's lines and version.
  check('#62 unchanged: A\'s form still open is reloaded with the fresh lines and version',
    await conflictWhile(() => {}),
    { saved: false, sent: [['update', 'oA', 6]], modal: 'clothes-order', data: 'oA', version: 7, lines: ['p1 x3'], storedA: 7, renders: ['oA'], conflictToast: true });
  check('#62 unchanged: Edit order A reopened during the re-read is reloaded too (its copy was the stale one)',
    await conflictWhile(sandbox => { sandbox.closeModal(); sandbox.editClothesOrder('oA'); }),
    { saved: false, sent: [['update', 'oA', 6]], modal: 'clothes-order', data: 'oA', version: 7, lines: ['p1 x3'], storedA: 7, renders: ['oA', 'oA'], conflictToast: true });
}

(async () => {
  await zeroLedCommaChecks();
  await conflictReloadChecks();
  if (failed) { console.log(`\n${failed} check(s) failed`); process.exit(1); }
  console.log('\nall checks passed');
})().catch(error => { console.error(error); process.exit(1); });
