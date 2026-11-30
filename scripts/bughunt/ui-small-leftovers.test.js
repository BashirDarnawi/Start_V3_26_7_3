#!/usr/bin/env node
// Bug hunt u7-ui-small-leftovers: small UI leftovers noticed by reviewers. Runs the authoritative
// src/ files (main manifest plus the lazy clothes.js sources), never the generated bundles.
//   #3  The customer card dropped a legacy profileLinks stored as one string (Edit Customer shows it).
//   #4  The Deliveries search and card ignored the receipt's stamped customerName, so a role that
//       cannot load customers saw "Unknown" and could not find a job by its customer's name.
//   #5  Clothes "Record payment" prefilled the amount paid, which is refused when it is above the
//       order total (a Paid order edited down): saving the box as shown failed.
// Run: node scripts/bughunt/ui-small-leftovers.test.js
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const loadBrowserSource = require('../helpers/load-browser-source.js');

const root = path.resolve(__dirname, '../..');
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'src/manifest.json'), 'utf8'));
const plainEscape = value => String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#039;');

let failed = 0;
async function check(name, fn) {
  try {
    await fn();
    console.log(`ok   ${name}`);
  } catch (error) {
    failed += 1;
    console.log(`FAIL ${name}\n     ${String(error && error.message || error)}`);
  }
}
function assert(cond, message) { if (!cond) throw new Error(message || 'assertion failed'); }

function fixture(user, { clothes = false } = {}) {
  const f = loadBrowserSource();
  if (clothes) {
    for (const file of manifest.lazy['clothes.js']) {
      vm.runInContext(fs.readFileSync(path.join(root, 'src', file), 'utf8'), f.sandbox, { filename: `src/${file}` });
    }
  }
  f.run('Security').escapeHtml = plainEscape;
  f.state.currentUser = user;
  f.state.users = [user];
  f.state.language = 'en';
  return f;
}
const admin = { id: 'admin', name: 'Owner', role: 'Admin', permissions: {} };

(async () => {
  // ---- #3 ----
  await check('#3 the customer card shows a legacy profileLinks stored as one string', () => {
    const f = fixture(admin);
    f.state.currentView = 'customers';
    f.state.customers = [{ id: 'c1', name: 'Legacy', createdBy: 'admin', phones: ['0922222222'], profileLinks: 'https://facebook.com/legacy' }];
    const html = String(f.run('renderCustomersView()'));
    assert(/<a href="https:\/\/facebook\.com\/legacy"[^>]*>https:\/\/facebook\.com\/legacy<\/a>/.test(html), 'the link is not on the card');
  });
  await check('#3 unchanged: array links each show, and no links show nothing', () => {
    const f = fixture(admin);
    f.state.currentView = 'customers';
    f.state.customers = [
      { id: 'c1', name: 'Modern', createdBy: 'admin', profileLinks: ['https://facebook.com/a', 'https://facebook.com/b'] },
      { id: 'c2', name: 'None', createdBy: 'admin', profileLinks: '' }
    ];
    const html = String(f.run('renderCustomersView()'));
    assert(html.includes('>https://facebook.com/a</a>') && html.includes('>https://facebook.com/b</a>'), 'array links missing');
    assert((html.match(/text-indigo-600 hover:text-indigo-700 text-xs block truncate/g) || []).length === 2, 'an empty value drew a link');
  });

  // ---- #4 ----
  function deliveries(user, customers, search) {
    const f = fixture(user);
    f.state.currentView = 'deliveries';
    f.sandbox.render = () => {};
    f.state.defaultExchangeRate = 7;
    f.state.customers = customers;
    const job = (n, customerId, customerName) => ({ id: 'r' + n, customerId, customerName, amountUSD: 100, amountLocal: 700, exchangeRate: 7, status: 'Not Paid', isPaid: false, needsDelivery: true, receiptType: 'DELIVERY', tempReceiptNo: 'D' + n, deliveryStatus: 'Needs Delivery', deliveryPersonId: '', createdAt: '2026-11-1' + n + 'T10:00:00Z' });
    f.state.receipts = [job(1, 'c1', 'Medina Coffee'), job(2, 'c2', 'Tripoli Sweets')];
    f.state.deliveryFilter = { search };
    const html = String(f.run('renderDeliveriesView()'));
    return { html, ids: Array.from(html.matchAll(/data-delivery-record="([^"]+)"/g), m => m[1]) };
  }
  const dispatcher = { id: 'disp', name: 'Desk', role: 'Employee', permissions: { deliveries: ['view'] } };
  await check('#4 without the customer records, the search finds a job by its stamped customer name', () => {
    assert(JSON.stringify(deliveries(dispatcher, [], 'tripoli').ids) === '["r2"]', `found ${JSON.stringify(deliveries(dispatcher, [], 'tripoli').ids)}`);
  });
  await check('#4 and the card names that customer instead of "Unknown"', () => {
    const { html } = deliveries(dispatcher, [], '');
    const card = (html.split('data-delivery-record="r1"')[1] || '').split('</header>')[0];
    assert(card.includes('<h3>Medina Coffee</h3>'), card.replace(/\s+/g, ' ').slice(0, 400));
  });
  await check('#4 unchanged: the loaded customer record still wins over the stamp', () => {
    const customers = [{ id: 'c1', name: 'Medina Roastery', phones: ['0911111111'] }, { id: 'c2', name: 'Tripoli Sweets', phones: ['0922222222'] }];
    assert(JSON.stringify(deliveries(admin, customers, 'roastery').ids) === '["r1"]', 'the record name was not searched');
    const card = (deliveries(admin, customers, '').html.split('data-delivery-record="r1"')[1] || '').split('</header>')[0];
    assert(card.includes('<h3>Medina Roastery</h3>'), 'the record name is not on the card');
  });

  // ---- #5 ----
  async function recordPayment(paid, qty, paymentStatus) {
    const f = fixture(admin, { clothes: true });
    const notes = [], sent = [];
    let prefill = null;
    f.sandbox.showNotification = (title, message) => { notes.push(`${title}: ${message}`); };
    f.sandbox.updateClothesOrdersFiltered = () => {};
    f.sandbox.isServerModeEnabled = () => true;
    f.sandbox.apiMutateClothesOrder = async request => { sent.push([request.paymentStatus, JSON.parse(JSON.stringify(request.data))]); return {}; };
    f.sandbox.applyClothesOrderMutationResponse = () => {};
    // Saves the box as it was shown.
    f.sandbox.appPrompt = async (message, value) => { prefill = value; return value; };
    f.state.clothesOrders = [{ id: 'o1', orderNo: 7, customerName: 'Sara', status: 'Delivered', paymentStatus, amountPaidLYD: paid, deliveryFeeLYD: 0,
      paidAt: '2026-11-01T10:00:00.000Z', lines: [{ productId: 'p1', qty, priceLYD: 75 }], _lastModified: 4, createdBy: 'admin' }];
    await f.sandbox.recordClothesOrderPayment('o1');
    return { prefill, notes, sent };
  }
  await check('#5 a Paid order edited down (150 paid, total 75): the box offers the total and saving it is accepted', async () => {
    const r = await recordPayment(150, 1, 'Paid');
    assert(r.prefill === '75.00', `prefill ${r.prefill}`);
    assert(!r.notes.some(n => n.startsWith('Invalid amount')), r.notes.join(' | '));
    assert(JSON.stringify(r.sent) === JSON.stringify([['Partially Paid', { amountPaidLYD: 75 }]]), JSON.stringify(r.sent));
  });
  await check('#5 unchanged: an amount within the total is prefilled as it is', async () => {
    const r = await recordPayment(50, 2, 'Partially Paid');
    assert(r.prefill === '50.00', `prefill ${r.prefill}`);
    assert(r.sent.length === 0 && r.notes.length === 0, `${JSON.stringify(r.sent)} ${r.notes.join(' | ')}`);
  });

  console.log(failed ? `\n${failed} check(s) failed` : '\nAll checks passed');
  process.exit(failed ? 1 : 0);
})().catch(error => { console.error(error); process.exit(1); });
