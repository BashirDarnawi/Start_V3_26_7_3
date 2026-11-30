#!/usr/bin/env node
// Bug hunt f21-clothes: the Clothes System's "Record payment" box, shipment retries,
// the stock stepper and the delete error wording. Runs the authoritative src/ files
// (main manifest plus the lazy clothes.js sources), never the generated bundles.
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const loadBrowserSource = require('../helpers/load-browser-source.js');

const root = path.resolve(__dirname, '../..');
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'src/manifest.json'), 'utf8'));

function fixture() {
  const fx = loadBrowserSource();
  for (const file of manifest.lazy['clothes.js']) {
    vm.runInContext(fs.readFileSync(path.join(root, 'src', file), 'utf8'), fx.sandbox, { filename: `src/${file}` });
  }
  // The helper's random source fills every byte with 1, so two "random" ids made in the same
  // millisecond are equal. Count instead: every new id differs, and a reused key is a real reuse.
  let counter = 0;
  fx.sandbox.crypto.getRandomValues = array => { counter += 1; for (let i = 0; i < array.length; i += 1) array[i] = (counter >> ((i % 4) * 8)) & 255; return array; };
  const notes = [];
  fx.sandbox.showNotification = (title, message, type) => { notes.push({ title: String(title), message: String(message), type }); };
  fx.sandbox.updateClothesOrdersFiltered = () => {};
  fx.sandbox.updateClothesShipmentsFiltered = () => {};
  fx.sandbox.updateClothesProductsFiltered = () => {};
  return { ...fx, notes };
}

const copy = value => JSON.parse(JSON.stringify(value ?? null));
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

// ---- Record payment ----------------------------------------------------------
function order(paymentStatus, paid, qty, more = {}) {
  return { id: 'o1', orderNo: 7, customerName: 'Sara', status: 'New', paymentStatus, amountPaidLYD: paid, deliveryFeeLYD: 0,
    paidAt: '2026-11-01T10:00:00.000Z', lines: [{ productId: 'p1', qty, priceLYD: 75 }], _lastModified: 4, createdBy: 'admin', ...more };
}

async function recordPayment(start, typed, { serverMode = true, whileOpen = null } = {}) {
  const { sandbox, state, notes } = fixture();
  state.clothesOrders = [start];
  const sent = [], patched = [];
  sandbox.appPrompt = async () => { if (whileOpen) whileOpen(state); return typed; };
  sandbox.isServerModeEnabled = () => serverMode;
  sandbox.apiMutateClothesOrder = async request => { sent.push([request.action, request.paymentStatus, copy(request.data), request.expectedLastModified]); return {}; };
  sandbox.applyClothesOrderMutationResponse = () => {};
  sandbox.updateRecord = async (array, id, updates) => { patched.push(copy(updates)); return true; };
  await sandbox.recordClothesOrderPayment('o1');
  return { sent, patched, notes: notes.map(n => `${n.title}: ${n.message}`) };
}

async function paymentChecks() {
  // src-main-72#1: a Paid order edited down holds 150 against a 75 total ("Owed back 75").
  // The customer got 75 back; typing the total must record exactly 75.
  let r = await recordPayment(order('Paid', 150, 1), '75');
  check('72#1 server: typing the total on an over-paid order sends the typed amount', r.sent, [['payment', 'Partially Paid', { amountPaidLYD: 75 }, 4]]);
  check('72#1 server: and says it is Paid', r.notes, ['Updated: Payment status is now: Paid']);
  r = await recordPayment(order('Paid', 150, 1), '75.00', { serverMode: false });
  check('72#1 local: the record is written at exactly the total', r.patched, [{ paymentStatus: 'Paid', amountPaidLYD: 75, paidAt: '2026-11-01T10:00:00.000Z' }]);
  // Unchanged behaviour around it.
  check('unchanged: an order Paid at exactly its total, typed the total, sends nothing', (await recordPayment(order('Paid', 150, 2), '150')).sent, []);
  check('unchanged: a partly paid order typed the total sends a bare Paid', (await recordPayment(order('Partially Paid', 50, 2), '150')).sent, [['payment', 'Paid', {}, 4]]);
  check('unchanged: a lower amount on a Paid order is a partial', (await recordPayment(order('Paid', 150, 2), '100')).sent, [['payment', 'Partially Paid', { amountPaidLYD: 100 }, 4]]);

  // src-main-72#2: the total is raised by a colleague (live sync) while the box is open.
  // 150 typed against the shown 150 total is a partial of the new 225 total, never "paid in full".
  const raise = state => { state.clothesOrders[0] = order('Not Paid', 0, 3, { _lastModified: 5 }); };
  r = await recordPayment(order('Not Paid', 0, 2), '150', { whileOpen: raise });
  check('72#2 server: a total raised while the box was open keeps the rest owed', r.sent, [['payment', 'Partially Paid', { amountPaidLYD: 150 }, 5]]);
  r = await recordPayment(order('Not Paid', 0, 2), '150', { serverMode: false, whileOpen: raise });
  check('72#2 local: a total raised while the box was open keeps the rest owed', r.patched, [{ paymentStatus: 'Partially Paid', amountPaidLYD: 150 }]);
  // Lowered to 75 while open: 150 is now more than the total and is refused, not recorded as Paid.
  const lower = state => { state.clothesOrders[0] = order('Not Paid', 0, 1, { _lastModified: 5 }); };
  r = await recordPayment(order('Not Paid', 0, 2), '150', { whileOpen: lower });
  check('72#2: a total lowered under the typed amount is refused', [r.sent, r.notes], [[], ['Invalid amount: Enter an amount between zero and the total.']]);
  // Deleted while open: nothing is sent.
  r = await recordPayment(order('Not Paid', 0, 2), '150', { whileOpen: state => { state.clothesOrders = []; } });
  check('72#2: an order deleted while the box was open sends nothing', r.sent, []);
}

// ---- Shipment status / delete retries ------------------------------------------
async function shipmentChecks() {
  const { sandbox, state, notes } = fixture();
  state.clothesShipments = [
    { id: 's1', ref: 'SHP-1', status: 'Ordered', lines: [], _lastModified: 10, createdBy: 'admin' },
    { id: 's2', ref: 'SHP-2', status: 'Ordered', lines: [], _lastModified: 20, createdBy: 'admin' }
  ];
  sandbox.isServerModeEnabled = () => true;
  const keys = [];
  let lose = true;
  sandbox.apiMutateClothesShipment = async request => {
    keys.push(`${request.action}:${request.shipmentId}:${request.idempotencyKey}`);
    if (lose) throw new TypeError('Failed to fetch');  // committed on the server, answer lost
    return {};
  };
  sandbox.applyClothesShipmentMutationResponse = () => {};
  await sandbox.setClothesShipmentStatus('s1', 'Shipped');
  await sandbox.setClothesShipmentStatus('s1', 'Shipped');
  check('71#1: a status retry after a lost answer reuses its key (the server replays it)', keys.length === 2 && keys[0] === keys[1], true);
  check('71#1: the key is a real idempotency key', /^status:s1:.{8,120}$/.test(keys[0] || ''), true);
  lose = false;
  await sandbox.setClothesShipmentStatus('s1', 'Shipped');
  check('71#1: the successful retry still uses the same key', keys[2] === keys[0], true);
  await sandbox.setClothesShipmentStatus('s1', 'Shipped');
  check('71#1: after a success the next press is a new attempt', keys.length === 4 && keys[3] !== keys[0], true);
  // A different shipment or status is a different request with its own key.
  await sandbox.setClothesShipmentStatus('s2', 'Shipped');
  check('71#1: another shipment has its own key', keys[4] !== keys[3], true);

  keys.length = 0; lose = true; notes.length = 0;
  await sandbox.deleteClothesShipment('s2', true);
  await sandbox.deleteClothesShipment('s2', true);
  check('71#1: a delete retry after a lost answer reuses its key', keys.length === 2 && keys[0] === keys[1] && keys[0].startsWith('delete:s2:'), true);

  // src-main-71#3: the lost-answer message for a delete talks about a delete, not a form.
  check('71#3 shipment delete, connection lost: delete wording', notes[0], { title: 'Connection problem',
    message: 'Failed to delete shipment: the server did not answer, so the delete could not be confirmed and may have gone through. Check the list before trying again.', type: 'error' });
  notes.length = 0;
  sandbox.apiMutateClothesShipment = async () => { throw Object.assign(new Error('Shipment not found'), { status: 404 }); };
  await sandbox.deleteClothesShipment('s2', true);
  check('71#3 shipment delete refused: titled as a delete', notes[0] && notes[0].title, 'Shipment Not Deleted');
  state.language = 'ar'; notes.length = 0;
  await sandbox.deleteClothesShipment('s2', true);
  check('71#3 shipment delete refused (Arabic): titled as a delete', notes[0] && notes[0].title, 'تعذّر حذف الشحنة');
  state.language = 'en'; notes.length = 0;
  // The save wording is kept for a status change (it is a save).
  sandbox.apiMutateClothesShipment = async () => { throw Object.assign(new Error('Conflict: shipment has changed'), { status: 409 }); };
  await sandbox.setClothesShipmentStatus('s2', 'Shipped');
  check('unchanged: a refused status change is still "Shipment Not Saved"', notes[0] && notes[0].title, 'Shipment Not Saved');
}

async function orderDeleteChecks() {
  const { sandbox, state, notes } = fixture();
  state.clothesOrders = [order('Not Paid', 0, 1, { stockDeducted: false })];
  sandbox.isServerModeEnabled = () => true;
  sandbox.apiMutateClothesOrder = async () => { throw new TypeError('Failed to fetch'); };
  await sandbox.deleteClothesOrder('o1', 'Delete this order?');
  check('71#3 order delete, connection lost: delete wording', notes[0], { title: 'Connection problem',
    message: 'Failed to delete order: the server did not answer, so the delete could not be confirmed and may have gone through. Check the list before trying again.', type: 'error' });
  notes.length = 0;
  sandbox.apiMutateClothesOrder = async () => { throw Object.assign(new Error('Order not found'), { status: 404 }); };
  await sandbox.deleteClothesOrder('o1', 'Delete this order?');
  check('71#3 order delete refused: titled as a delete', notes[0] && notes[0].title, 'Order Not Deleted');
  state.language = 'ar'; notes.length = 0;
  await sandbox.deleteClothesOrder('o1', 'هل تريد حذف هذا الطلب؟');
  check('71#3 order delete refused (Arabic): titled as a delete', notes[0] && notes[0].title, 'تعذّر حذف الطلب');
  state.language = 'en'; notes.length = 0;
  // The one-argument helpers keep the save wording (status, payment and form saves call them so).
  sandbox.showClothesOrderMutationError(new TypeError('Failed to fetch'));
  check('unchanged: the order helper alone still speaks of a save', /^Failed to save order: /.test(notes[0] && notes[0].message), true);
}

// ---- Stock stepper ------------------------------------------------------------
async function stepperChecks() {
  const tap = async (qty, delta) => {
    const { sandbox, state } = fixture();
    state.clothesProducts = [{ id: 'p1', name: 'Shirt', createdBy: 'admin', _lastModified: 2000, variants: [{ color: 'Red', size: 'M', qty }] }];
    const writes = [];
    sandbox.updateRecord = async (array, id, updates) => { writes.push(copy(updates.variants)); return true; };
    await sandbox.adjustClothesVariantQty('p1', 'Red', 'M', delta);
    return writes;
  };
  check('71#2: "-" on a sold-out chip writes nothing', await tap(0, -1), []);
  check('unchanged: "-" on 1 writes 0', await tap(1, -1), [[{ color: 'Red', size: 'M', qty: 0 }]]);
  check('unchanged: "+" on 0 writes 1', await tap(0, 1), [[{ color: 'Red', size: 'M', qty: 1 }]]);
  check('"-" on a malformed negative count still writes it back as 0', await tap(-2, -1), [[{ color: 'Red', size: 'M', qty: 0 }]]);
}

(async () => {
  await paymentChecks();
  await shipmentChecks();
  await orderDeleteChecks();
  await stepperChecks();
  console.log(failed ? `\n${failed} check(s) failed` : '\nall checks passed');
  process.exit(failed ? 1 : 0);
})().catch(error => { console.error(error); process.exit(1); });
