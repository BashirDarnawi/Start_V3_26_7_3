#!/usr/bin/env node
// Bug hunt round 3, src/15b-clothes.js: the order form no longer drops a typed "Amount paid" when the
// payment status is left on Not Paid, and no longer saves "Partially Paid" with nothing paid.
// Runs the authoritative src/ files (main manifest plus the lazy clothes.js sources), never the bundles.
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

// Saves the order form: two pieces at 100 LYD (total 200), the given status and typed amount.
async function save({ status, paid, editing = null }) {
  const fx = loadBrowserSource();
  for (const file of manifest.lazy['clothes.js']) {
    vm.runInContext(fs.readFileSync(path.join(root, 'src', file), 'utf8'), fx.sandbox, { filename: `src/${file}` });
  }
  const { sandbox, state } = fx;
  const notes = [];
  sandbox.showNotification = (title, message, type) => { notes.push(type); };
  state.clothesProducts = [{ id: 'p1', name: 'Dress', costUSD: 5, variants: [{ color: 'Red', size: 'M', qty: 10 }], createdBy: 'admin' }];
  state.clothesOrders = editing ? [editing] : [];
  const fields = {
    'clothes-order-customer': 'Sara', 'clothes-order-phone': '', 'clothes-order-fee': '0', 'clothes-order-paystatus': status,
    'clothes-order-paid': paid, 'clothes-order-method': '', 'clothes-order-note': '', 'clothes-order-editing-id': editing ? editing.id : ''
  };
  sandbox.document.getElementById = id => (id in fields ? { value: fields[id] } : null);
  sandbox.clothesCanUse = () => true;
  sandbox.getVisibleClothesProducts = () => state.clothesProducts;
  sandbox.getVisibleClothesOrders = () => state.clothesOrders;
  sandbox.isServerModeEnabled = () => true;
  const sent = [];
  sandbox.apiMutateClothesOrder = async request => { sent.push([request.action, request.data.paymentStatus, request.data.amountPaidLYD]); return {}; };
  sandbox.applyClothesOrderMutationResponse = () => {};
  vm.runInContext("_clothesTempOrderLines = [{ productId: 'p1', color: 'Red', size: 'M', qty: 2, priceLYD: '100' }];", sandbox);
  const result = await sandbox.saveClothesOrderFromModal();
  return { result, sent: copy(sent), errors: notes.filter(type => type === 'error').length };
}

function stored(paymentStatus, amountPaidLYD) {
  return { id: 'o1', orderNo: 7, customerName: 'Sara', status: 'New', paymentStatus, amountPaidLYD, deliveryFeeLYD: 0,
    lines: [{ productId: 'p1', color: 'Red', size: 'M', qty: 2, priceLYD: 100, costUSDAtSale: 5 }], stockDeducted: true, _lastModified: 4, createdBy: 'admin' };
}

(async () => {
  check('new order: 50 typed with the status left on Not Paid is refused, nothing is sent',
    await save({ status: 'Not Paid', paid: '50' }), { result: false, sent: [], errors: 1 });
  check('new order: Partially Paid with no amount is refused, nothing is sent',
    await save({ status: 'Partially Paid', paid: '' }), { result: false, sent: [], errors: 1 });
  check('edit of a Not Paid order: a typed amount with the status still Not Paid is refused',
    await save({ status: 'Not Paid', paid: '50', editing: stored('Not Paid', 0) }), { result: false, sent: [], errors: 1 });
  check('edit: Partially Paid with the amount cleared is refused',
    await save({ status: 'Partially Paid', paid: '', editing: stored('Partially Paid', 50) }), { result: false, sent: [], errors: 1 });

  // What already worked keeps working.
  check('new order: Not Paid with no amount saves',
    await save({ status: 'Not Paid', paid: '' }), { result: true, sent: [['create', 'Not Paid', 0]], errors: 0 });
  check('new order: Partially Paid with 50 saves',
    await save({ status: 'Partially Paid', paid: '50' }), { result: true, sent: [['create', 'Partially Paid', 50]], errors: 0 });
  check('new order: Paid saves the total',
    await save({ status: 'Paid', paid: '' }), { result: true, sent: [['create', 'Paid', 200]], errors: 0 });
  check('edit: switching a partial order to Not Paid, amount untouched, still clears the payment',
    await save({ status: 'Not Paid', paid: '50', editing: stored('Partially Paid', 50) }), { result: true, sent: [['update', 'Not Paid', 0]], errors: 0 });
  check('edit: an old Partially Paid record with 0 paid still saves as it is',
    await save({ status: 'Partially Paid', paid: '0', editing: stored('Partially Paid', 0) }), { result: true, sent: [['update', 'Partially Paid', 0]], errors: 0 });

  if (failed) { console.log(`\n${failed} check(s) failed`); process.exit(1); }
  console.log('\nall checks passed');
})().catch(error => { console.error(error); process.exit(1); });
