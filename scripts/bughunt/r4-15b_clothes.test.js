#!/usr/bin/env node
// Bug hunt round 4, src/15b-clothes.js: in local mode, editing a clothes order saves a changed customer
// name (updateRecord drops customerName as a receipts/ads creation stamp, so the order form writes it).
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

function stored() {
  return { id: 'o1', orderNo: 7, customerName: 'Ahmed', customerPhone: '091', status: 'New', paymentStatus: 'Not Paid', amountPaidLYD: 0,
    deliveryFeeLYD: 0, lines: [{ productId: 'p1', color: 'Red', size: 'M', qty: 2, priceLYD: 100, costUSDAtSale: 5 }],
    stockDeducted: true, _lastModified: 4, createdBy: 'admin', createdAt: '2026-01-01T00:00:00.000Z' };
}

// Local mode: edits the stored order through the order form with the given name and phone.
async function edit({ name, phone }) {
  const fx = loadBrowserSource();
  for (const file of manifest.lazy['clothes.js']) {
    vm.runInContext(fs.readFileSync(path.join(root, 'src', file), 'utf8'), fx.sandbox, { filename: `src/${file}` });
  }
  const { sandbox, state } = fx;
  const notes = [];
  sandbox.showNotification = (title, message, type) => { notes.push(type); };
  state.clothesProducts = [{ id: 'p1', name: 'Dress', costUSD: 5, variants: [{ color: 'Red', size: 'M', qty: 8 }], createdBy: 'admin' }];
  state.clothesOrders = [stored()];
  const fields = {
    'clothes-order-customer': name, 'clothes-order-phone': phone, 'clothes-order-fee': '0', 'clothes-order-paystatus': 'Not Paid',
    'clothes-order-paid': '', 'clothes-order-method': '', 'clothes-order-note': '', 'clothes-order-editing-id': 'o1'
  };
  sandbox.document.getElementById = id => (id in fields ? { value: fields[id] } : null);
  sandbox.clothesCanUse = () => true;
  sandbox.getVisibleClothesProducts = () => state.clothesProducts;
  sandbox.getVisibleClothesOrders = () => state.clothesOrders;
  sandbox.isServerModeEnabled = () => false;
  vm.runInContext("_clothesTempOrderLines = [{ productId: 'p1', color: 'Red', size: 'M', qty: 2, priceLYD: '100' }];", sandbox);
  const result = await sandbox.saveClothesOrderFromModal();
  const order = state.clothesOrders.find(o => o.id === 'o1');
  return { result, count: state.clothesOrders.length, name: order.customerName, phone: order.customerPhone, orderNo: order.orderNo,
    createdAt: order.createdAt, stock: state.clothesProducts[0].variants[0].qty, errors: notes.filter(type => type === 'error').length };
}

(async () => {
  check('local edit: the changed customer name is saved with the rest of the form',
    await edit({ name: 'Ahmad Ali', phone: '092' }),
    { result: true, count: 1, name: 'Ahmad Ali', phone: '092', orderNo: 7, createdAt: '2026-01-01T00:00:00.000Z', stock: 8, errors: 0 });
  // What already worked keeps working.
  check('local edit: an unchanged name stays, other fields still save',
    await edit({ name: 'Ahmed', phone: '093' }),
    { result: true, count: 1, name: 'Ahmed', phone: '093', orderNo: 7, createdAt: '2026-01-01T00:00:00.000Z', stock: 8, errors: 0 });
  check('local edit: an empty name is still refused and nothing changes',
    await edit({ name: '  ', phone: '094' }),
    { result: false, count: 1, name: 'Ahmed', phone: '091', orderNo: 7, createdAt: '2026-01-01T00:00:00.000Z', stock: 8, errors: 1 });

  if (failed) { console.log(`\n${failed} check(s) failed`); process.exit(1); }
  console.log('\nall checks passed');
})().catch(error => { console.error(error); process.exit(1); });
