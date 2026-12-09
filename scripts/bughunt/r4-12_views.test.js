#!/usr/bin/env node
/**
 * Bug hunt round 4, src/12-views.js.
 *
 * 1. Delivery Details offered an "Unassigned" driver choice. assignDelivery ignores an empty driver, so
 *    picking it saved nothing and still closed the dialog as if the driver had been removed. A job with a
 *    listed driver now has no such choice; a job without one shows it only as a disabled label, and the
 *    dialog closes only for a real driver.
 * 2. A Deliveries driver filter pointing at a deleted or re-roled driver kept filtering the log while the
 *    select read "All Drivers" (re-picking it fired no change). The view now resets that filter.
 * 3. Delivery Details, the Cancel dialog and the Check Stuck list showed "Unknown" for a customer whose
 *    record the role cannot load, although the receipt carries customerName and the card shows it.
 *
 * Loads the authoritative src/ files (the main manifest), never the generated bundles.
 *
 * Run: node scripts/bughunt/r4-12_views.test.js
 */
'use strict';
const assert = require('node:assert/strict');
const loadBrowserSource = require('../helpers/load-browser-source.js');

let failed = 0;
async function check(name, fn) {
  try {
    await fn();
    console.log(`ok - ${name}`);
  } catch (error) {
    failed += 1;
    console.log(`not ok - ${name}\n  ${String(error && error.message || error).split('\n').join('\n  ')}`);
  }
}

const plainEscape = value => String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#039;');
const admin = { id: 'admin', name: 'Owner', role: 'Admin', permissions: {} };
const ali = { id: 'drv', name: 'Ali', role: 'Delivery', permissions: {} };
const omar = { id: 'drv2', name: 'Omar', role: 'Delivery', permissions: {} };

function fixture(user, users) {
  const f = loadBrowserSource();
  f.run('Security').escapeHtml = plainEscape;
  f.state.currentUser = user;
  f.state.users = users || [user];
  f.state.language = 'en';
  f.state.defaultExchangeRate = 7;
  f.sandbox.render = () => {};
  return f;
}
const job = (id, extra) => ({ id, recordType: 'receipt', receiptType: 'DELIVERY', needsDelivery: true, customerId: 'c1', customerName: 'Ahmed Salem',
  amountUSD: 100, amountLocal: 700, exchangeRate: 7, status: 'Not Paid', isPaid: false, deliveryStatus: 'In Progress', deliveryPersonId: 'drv',
  tempReceiptNo: 'D-' + id, payments: [], transfers: [], createdAt: '2026-11-10T10:00:00Z', acceptedDate: '2026-11-10T11:00:00Z', ...extra });

// The first element a call creates (the app modal), with the HTML the call put in it.
function modalHtml(f, code) {
  const doc = f.sandbox.document;
  const make = doc.createElement;
  let modal = null;
  doc.createElement = tag => { const el = make(tag); if (!modal) modal = el; return el; };
  try { f.run(code); } finally { doc.createElement = make; }
  return String(modal && modal.innerHTML || '');
}
const driverSelect = html => {
  const at = html.indexOf('assignDelivery(');
  if (at < 0) return '';
  const start = html.lastIndexOf('<select', at);
  return html.slice(start, html.indexOf('</select>', at));
};

(async () => {
  // ---- 1. "Unassigned" in Delivery Details ----
  await check('Details: a job with a driver offers no empty "Unassigned" choice', () => {
    const f = fixture(admin, [admin, ali, omar]);
    f.state.customers = [{ id: 'c1', name: 'Ahmed Salem' }];
    f.state.receipts = [job('r1')];
    const select = driverSelect(modalHtml(f, "showDeliveryDetails('r1')"));
    assert.ok(select, 'the admin gets the driver select');
    assert.ok(!/<option value=""/.test(select), `an empty driver option is offered: ${select.replace(/\s+/g, ' ')}`);
    assert.match(select, /<option value="drv" selected>Ali<\/option>/);
    assert.match(select, /<option value="drv2"\s*>Omar<\/option>/, 'another driver can still be picked');
  });

  await check('Details: a job with no driver shows "Unassigned" only as a disabled label, in Arabic too', () => {
    const f = fixture(admin, [admin, ali]);
    f.state.customers = [{ id: 'c1', name: 'Ahmed Salem' }];
    f.state.receipts = [job('r1', { deliveryPersonId: '', deliveryStatus: 'Needs Delivery' })];
    const select = driverSelect(modalHtml(f, "showDeliveryDetails('r1')"));
    assert.match(select, /<option value="" selected disabled>Unassigned<\/option>/);
    f.state.language = 'ar';
    assert.match(driverSelect(modalHtml(f, "showDeliveryDetails('r1')")), /<option value="" selected disabled>غير مُعيَّن<\/option>/);
  });

  await check('Details: the driver select closes the dialog only for a real driver', () => {
    const f = fixture(admin, [admin, ali]);
    f.state.customers = [];
    f.state.receipts = [job('r1')];
    const select = driverSelect(modalHtml(f, "showDeliveryDetails('r1')"));
    const handler = (select.match(/onchange="([^"]*)"/) || [])[1] || '';
    const calls = [];
    const fire = value => {
      const el = { value, closest: () => ({ remove: () => calls.push('closed') }) };
      new Function('assignDelivery', handler).call(el, (id, userId) => calls.push(`assign:${id}:${userId}`));
    };
    fire('');
    assert.deepEqual(calls, [], 'an empty value saves nothing and leaves the dialog open');
    fire('drv2');
    assert.deepEqual(calls, ['assign:r1:drv2', 'closed']);
  });

  // ---- 2. Stale driver filter ----
  const deliveriesView = (users, driver) => {
    const f = fixture(admin, users);
    f.state.currentView = 'deliveries';
    f.state.customers = [{ id: 'c1', name: 'Ahmed Salem' }];
    f.state.receipts = [job('r1', { deliveryPersonId: 'drv' }), job('r2', { deliveryPersonId: 'drv2' }), job('r3', { deliveryPersonId: '', deliveryStatus: 'Needs Delivery' })];
    f.state.deliveryFilter = { status: 'all', driver, search: '' };
    const html = String(f.run('renderDeliveriesView()'));
    return { f, html, ids: Array.from(html.matchAll(/data-delivery-record="([^"]+)"/g), m => m[1]).sort() };
  };

  await check('Deliveries: a filter on a deleted driver is reset, so the log matches the "All Drivers" the select shows', () => {
    const { f, ids } = deliveriesView([admin, { ...ali, _deleted: true }, omar], 'drv');
    assert.deepEqual(ids, ['r1', 'r2', 'r3'], 'every job is listed again');
    assert.equal(f.state.deliveryFilter.driver, 'all', 'the stale filter is cleared in the state');
    assert.equal(f.state.deliveryFilter.status, 'all', 'the other filters are kept');
  });

  await check('Deliveries: a filter on a driver who was given another role is reset too', () => {
    const { f, ids } = deliveriesView([admin, { ...ali, role: 'Employee' }, omar], 'drv');
    assert.deepEqual(ids, ['r1', 'r2', 'r3']);
    assert.equal(f.state.deliveryFilter.driver, 'all');
  });

  await check('Deliveries: a filter on a live driver still filters and stays selected', () => {
    const { f, html, ids } = deliveriesView([admin, ali, omar], 'drv2');
    assert.deepEqual(ids, ['r2']);
    assert.equal(f.state.deliveryFilter.driver, 'drv2');
    assert.match(html, /<option value="drv2" selected>Omar<\/option>/);
  });

  // ---- 3. The stamped customer name ----
  // A role with deliveries rights but no customers.view: the server sends no customer records.
  await check('Details: the heading and avatar use the receipt\'s stamped customer name', () => {
    const f = fixture(admin, [admin, ali]);
    f.state.customers = [];
    f.state.receipts = [job('r1')];
    const html = modalHtml(f, "showDeliveryDetails('r1')");
    assert.match(html, /<h3[^>]*>Ahmed Salem<\/h3>/);
    assert.ok(!html.includes('Unknown'), 'no "Unknown"');
    assert.match(html, /shadow-lg">\s*A\s*<\/div>/, 'the avatar shows the initial, not "?"');
  });

  await check('Details: a loaded customer record still wins; with neither it reads "Unknown"', () => {
    const f = fixture(admin, [admin, ali]);
    f.state.customers = [{ id: 'c1', name: 'Medina Coffee' }];
    f.state.receipts = [job('r1'), job('r2', { customerId: 'gone', customerName: '' })];
    assert.match(modalHtml(f, "showDeliveryDetails('r1')"), /<h3[^>]*>Medina Coffee<\/h3>/);
    const none = modalHtml(f, "showDeliveryDetails('r2')");
    assert.match(none, /<h3[^>]*>Unknown<\/h3>/);
    assert.match(none, /shadow-lg">\s*\?\s*<\/div>/);
  });

  await check('Cancel dialog: names the customer from the receipt', () => {
    const f = fixture(admin, [admin, ali]);
    f.state.customers = [];
    f.state.receipts = [job('r1')];
    const html = modalHtml(f, "openDeliveryCancelModal('r1')");
    assert.ok(html.includes('Cancel Delivery'), 'the dialog opened');
    assert.ok(html.includes('Ahmed Salem'), 'the stamped name is shown');
    assert.ok(!html.includes('Unknown'), 'no "Unknown"');
  });

  await check('Check Stuck list: names the customer from the local receipt', async () => {
    const f = fixture(admin, [admin, ali]);
    f.state.serverMode = true;
    f.sandbox.isServerModeEnabled = () => true;
    f.state.customers = [];
    f.state.receipts = [job('r1')];
    f.sandbox.appPrompt = async () => '72';
    f.sandbox.showNotification = () => {};
    // The server row carries no customer name.
    f.sandbox.apiJson = async () => ({ stuck_count: 1, stuck_deliveries: [{ id: 'r1', customerId: 'c1', deliveryPersonId: 'drv', tempReceiptNo: 'D-r1', hoursStuck: 90 }] });
    const doc = f.sandbox.document;
    const make = doc.createElement, get = doc.getElementById;
    let modal = null;
    doc.getElementById = id => (id === 'app-modal' ? null : get.call(doc, id));
    doc.createElement = tag => { const el = make(tag); if (!modal) modal = el; return el; };
    try { await f.sandbox.checkStuckDeliveries(); } finally { doc.createElement = make; doc.getElementById = get; }
    const html = String(modal && modal.innerHTML || '');
    assert.ok(html.includes('90h stuck'), 'the list opened');
    assert.ok(html.includes('Ahmed Salem'), 'the stamped name is shown');
    assert.ok(!html.includes('Unknown'), 'no "Unknown"');
  });

  if (failed) { console.log(`\n${failed} check(s) failed`); process.exit(1); }
  console.log('\nall checks passed');
})();
