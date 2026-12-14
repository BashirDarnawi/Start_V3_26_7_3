#!/usr/bin/env node
// Bug hunt round 5, src/07-i18n-render-core.js.
//   r5-07#11  The same message WITHOUT an action, shown while an identical one WITH an action was still on screen,
//             pulsed the earlier toast and kept its Undo, which belongs to another record. Clothes: shipment A
//             Ordered -> Shipped offers Undo; within 8 s shipment B is un-received to Shipped (asked first, no Undo).
//             The only toast on screen still offered Undo, and pressing it moved shipment A back to Ordered.
//             Orders the same: New -> On the way offers Undo, Canceled -> On the way (asked first) does not.
//             Now an identical toast is reused only when neither copy offers an action.
// Uses the real showNotification and undoAction (startup files) and the real Clothes status steps (lazy clothes.js).
// Run: node scripts/bughunt/r5-07_i18n_render_core.test.js
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const loadBrowserSource = require('../helpers/load-browser-source.js');

const root = path.resolve(__dirname, '../..');
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'src/manifest.json'), 'utf8'));

let failed = 0;
async function check(name, fn) {
  try {
    await fn();
    console.log(`ok   - ${name}`);
  } catch (error) {
    failed += 1;
    console.log(`FAIL - ${name}\n       ${String(error && error.stack || error).split('\n').slice(0, 3).join('\n       ')}`);
  }
}
function assert(cond, message) { if (!cond) throw new Error(message || 'assertion failed'); }
const settle = () => new Promise(resolve => setImmediate(resolve));

// The real showNotification drawing into a stand-in #notification-container. With clothes: true the lazy
// clothes.js sources run on top, in local mode.
function page({ clothes = false, language = 'en' } = {}) {
  const f = loadBrowserSource();
  const { sandbox, state, run } = f;
  if (clothes) {
    for (const file of manifest.lazy['clothes.js']) {
      vm.runInContext(fs.readFileSync(path.join(root, 'src', file), 'utf8'), sandbox, { filename: `src/${file}` });
    }
  }
  run('Security').escapeHtml = s => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  delete sandbox.showNotification;  // the helper's stub hides the real one; the context still holds it
  state.language = language;
  const timers = [];
  sandbox.setTimeout = (fn, ms) => { if (ms >= 1000) timers.push(ms); return 1; };  // the toast's own timers only
  const container = { children: [], appendChild(node) { this.children.push(node); node.parent = this; } };
  const getElementById = sandbox.document.getElementById;
  sandbox.document.getElementById = id => (id === 'notification-container' ? container : getElementById(id));
  sandbox.document.createElement = () => {
    const classes = new Set();
    const node = {
      dataset: {}, attrs: {}, innerHTML: '', offsetWidth: 0, parent: null, pressed: null, removed: false,
      classList: { add: (...c) => c.forEach(x => classes.add(x)), remove: (...c) => c.forEach(x => classes.delete(x)), contains: c => classes.has(c) },
      setAttribute(key, value) { this.attrs[key] = String(value); },
      querySelector(selector) {
        return selector === '.notification-action' && node.innerHTML.includes('class="notification-action"')
          ? { addEventListener: (type, fn) => { if (type === 'click') node.pressed = fn; } } : null;
      },
      remove() {
        node.removed = true;
        if (node.parent) node.parent.children = node.parent.children.filter(x => x !== node);
        node.parent = null;
      }
    };
    Object.defineProperty(node, 'className', { set(v) { classes.clear(); String(v).split(/\s+/).filter(Boolean).forEach(c => classes.add(c)); }, get() { return [...classes].join(' '); } });
    return node;
  };
  const toasts = () => container.children;
  const withUndo = () => toasts().filter(node => node.innerHTML.includes('class="notification-action"'));
  return { ...f, timers, toasts, withUndo, show: (...args) => run('showNotification')(...args) };
}

// Local Clothes: the real status steps, with the stock question answered yes (the helper's appConfirm).
function clothesPage(language) {
  const t = page({ clothes: true, language });
  const { sandbox, state } = t;
  sandbox.isServerModeEnabled = () => false;
  sandbox.clothesCanUse = () => true;
  sandbox.getVisibleClothesProducts = () => state.clothesProducts;
  sandbox.getVisibleClothesShipments = () => state.clothesShipments;
  sandbox.getVisibleClothesOrders = () => state.clothesOrders;
  sandbox.updateRecord = async (list, id, updates) => { Object.assign(list.find(row => row.id === id), updates); return true; };
  state.clothesProducts = [{ id: 'p1', name: 'Dress', costUSD: 5, variants: [{ color: 'Red', size: 'M', qty: 10 }], createdBy: 'admin' }];
  const line = { productId: 'p1', color: 'Red', size: 'M', qty: 2, unitCostUSD: 5, priceLYD: 100 };
  state.clothesShipments = [
    { id: 'sA', ref: 'A', status: 'Ordered', stockApplied: false, lines: [{ ...line }], createdBy: 'admin' },
    { id: 'sB', ref: 'B', status: 'Received', stockApplied: true, lines: [{ ...line }], createdBy: 'admin' }
  ];
  state.clothesOrders = [
    { id: 'oA', orderNo: 1, customerName: 'Sara', status: 'New', stockDeducted: true, paymentStatus: 'Not Paid', amountPaidLYD: 0, deliveryFeeLYD: 0, lines: [{ ...line, deductedQty: 2 }], createdBy: 'admin' },
    { id: 'oB', orderNo: 2, customerName: 'Huda', status: 'Canceled', stockDeducted: false, paymentStatus: 'Not Paid', amountPaidLYD: 0, deliveryFeeLYD: 0, lines: [{ ...line }], createdBy: 'admin' }
  ];
  return t;
}

// Presses every action still on screen, then lets the Undo it ran finish.
async function pressAll(t) {
  for (const node of t.withUndo()) node.pressed && node.pressed();
  await settle();
  await settle();
}

(async () => {
  await check('r5-07#11 an identical message without an action replaces one that offers Undo: no Undo is left on screen', async () => {
    const t = page();
    const ran = [];
    t.show('Updated', 'Shipment status is now: Shipped', 'success', t.sandbox.undoAction(() => ran.push('A')));
    const first = t.toasts()[0];
    assert(t.withUndo().length === 1, 'the first message offers Undo');
    t.show('Updated', 'Shipment status is now: Shipped', 'success', null);
    assert(t.toasts().length === 1, `one message on screen, not ${t.toasts().length}`);
    assert(first.removed && t.toasts()[0] !== first, 'the earlier message (and its Undo) is gone');
    assert(t.withUndo().length === 0, 'the message on screen offers no Undo');
    assert(JSON.stringify(t.timers) === '[8000,5000]', `the new message keeps the plain 5 s: ${JSON.stringify(t.timers)}`);
    await pressAll(t);
    assert(ran.length === 0, `no earlier Undo ran: ${JSON.stringify(ran)}`);
  });

  await check('r5-07#11 unchanged: the same plain message again is pulsed, not stacked; with an action it still replaces', async () => {
    const t = page();
    t.show('Error', 'Enter the amount', 'error');
    const first = t.toasts()[0];
    t.show('Error', 'Enter the amount', 'error');
    assert(t.toasts().length === 1 && t.toasts()[0] === first && !first.removed, 'the same element is reused');
    assert(first.classList.contains('notification-pulse'), 'and pulsed');
    const ran = [];
    t.show('Collected', 'Recorded 700.00 LYD', 'success', t.sandbox.undoAction(() => ran.push('first')));
    t.show('Collected', 'Recorded 700.00 LYD', 'success', t.sandbox.undoAction(() => ran.push('second')));
    assert(t.toasts().length === 2 && t.withUndo().length === 1, 'one Collected message, with one Undo');
    // A different message never touches the one that offers Undo.
    t.show('Saved', 'Receipt saved', 'success');
    assert(t.toasts().length === 3 && t.withUndo().length === 1, 'a different message is stacked beside it');
    await pressAll(t);
    assert(JSON.stringify(ran) === '["second"]', `the newer Undo runs, once: ${JSON.stringify(ran)}`);
  });

  for (const language of ['en', 'ar']) {
    await check(`r5-07#11 Clothes shipments (${language}): after B is un-received to the status A just took, no Undo on screen moves A back`, async () => {
      const t = clothesPage(language);
      const { sandbox, state } = t;
      const shipment = id => state.clothesShipments.find(s => s.id === id);
      await sandbox.setClothesShipmentStatus('sA', 'Shipped');
      assert(shipment('sA').status === 'Shipped' && t.withUndo().length === 1, 'A moved and its message offers Undo');
      await sandbox.setClothesShipmentStatus('sB', 'Shipped');
      assert(shipment('sB').status === 'Shipped' && shipment('sB').stockApplied === false, 'B was un-received');
      assert(t.toasts().length === 1, `one message on screen, not ${t.toasts().length}`);
      assert(t.withUndo().length === 0, 'the message for B offers no Undo');
      await pressAll(t);
      assert(shipment('sA').status === 'Shipped', `shipment A stays Shipped, not ${shipment('sA').status}`);
      assert(shipment('sB').status === 'Shipped', 'shipment B unchanged');
    });
  }

  await check('r5-07#11 Clothes orders: after B is taken back from Canceled to the status A just took, no Undo on screen moves A back', async () => {
    const t = clothesPage('en');
    const { sandbox, state } = t;
    const order = id => state.clothesOrders.find(o => o.id === id);
    await sandbox.setClothesOrderStatus('oA', 'On the way');
    assert(order('oA').status === 'On the way' && t.withUndo().length === 1, 'A moved and its message offers Undo');
    await sandbox.setClothesOrderStatus('oB', 'On the way');
    assert(order('oB').status === 'On the way' && order('oB').stockDeducted === true, 'B took its stock again');
    assert(t.toasts().length === 1 && t.withUndo().length === 0, 'one message on screen, without Undo');
    await pressAll(t);
    assert(order('oA').status === 'On the way', `order A stays On the way, not ${order('oA').status}`);
  });

  // What already worked keeps working: A's own Undo, while its message is on screen, still takes A back.
  await check('r5-07#11 unchanged: Undo on A\'s own message still moves shipment A back', async () => {
    const t = clothesPage('en');
    await t.sandbox.setClothesShipmentStatus('sA', 'Shipped');
    await pressAll(t);
    assert(t.state.clothesShipments.find(s => s.id === 'sA').status === 'Ordered', 'A is back to Ordered');
  });

  if (failed) { console.log(`\n${failed} check(s) failed`); process.exit(1); }
  console.log('\nall checks passed');
})().catch(error => { console.error(error); process.exit(1); });
