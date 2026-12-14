#!/usr/bin/env node
/**
 * Bug hunt round 5, src/12-views.js.
 *
 * 21. An access change picked up by live sync ran a plain render(), whose same-view path swapped only the
 *     view: the sidebar kept its old lines and a user on "No access" stayed locked until a reload. The
 *     frame key now carries the access, and staff on "No access" move to the first screen they may open.
 * 22. A Canceled or Lost receipt, or an unpaid delivery that was canceled, showed its amount as ads credit
 *     "left" / "Available balance", although no ad can be funded from it.
 * 23. The Receipts "Not collected" quick filter and count listed Canceled, Lost and Destroyed receipts that
 *     never held money. Transfer-ins and receipts that held money before they were canceled stay listed.
 * 24. Analytics "Available Balance" and "Used" left out a legacy paid receipt that has isPaid:true only.
 * 25. The Cancel button on a Deliveries card was drawn for every account, and its dialog let a Read Only
 *     account cancel a delivery (releasing the ads' due funding in local mode).
 * 26. The Deliveries (and Receipts) search matched the digits of any term against phone keys, so "D1891"
 *     listed every 091 customer's job.
 * 27. A Check Stuck answer that arrived after sign-out still opened its dialog over the login screen.
 * 28. Check Stuck printed the hours the user typed, not the 720-hour cap the check used.
 * 29. The Reconciliation card said "Unknown customer" although the ad carries the stamped customerName.
 * 99. The open customer card wrote Paid/Spent LYD with toFixed on the raw total: 12.325 read 12.32 while
 *     the closed row, the balance and the statement read 12.33.
 *
 * Loads the authoritative src/ files (the main manifest), never the generated bundles.
 *
 * Run: node scripts/bughunt/r5-12_views.test.js
 */
'use strict';
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const loadBrowserSource = require('../helpers/load-browser-source.js');

const root = path.resolve(__dirname, '../..');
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

// ---- 21: the real render() (the loader stubs it) over a minimal #app ----
function renderFixture(user, view) {
  const f = fixture(user);
  const src = fs.readFileSync(path.join(root, 'src/12-views.js'), 'utf8');
  const start = src.indexOf('\nfunction render() {');
  f.run(src.slice(start, src.indexOf('\n}\n', start) + 2));
  const box = { querySelectorAll: () => [], innerHTML: '' };
  const app = {
    writes: 0, html: '', offsetHeight: 800, style: { setProperty() {}, removeProperty() {} }, classList: { add() {}, remove() {} },
    get innerHTML() { return this.html; }, set innerHTML(value) { this.html = String(value); this.writes += 1; },
    querySelector: sel => (sel === '#workspace-view-content' && app.html.includes('id="workspace-view-content"') ? box : null)
  };
  f.sandbox.document.getElementById = id => (id === 'app' ? app : null);
  f.sandbox.renderSyncStatus = () => {};
  f.sandbox.preloadAdminToolsForCurrentUser = () => {};
  f.run('IconQueue.schedule = () => {}');
  f.state.serverMode = true;
  f.sandbox.isServerModeEnabled = () => true;
  f.state.customers = [];
  f.state.currentView = view;
  // Live sync's refresh replaces the current user and upserts it into state.users.
  const grant = permissions => { f.state.currentUser = { ...f.state.currentUser, permissions }; f.state.users = [f.state.currentUser]; };
  const sidebar = () => app.html.split('<main')[0];
  return { f, app, grant, sidebar, draw: () => f.run('render()') };
}

// ---- 22/23/26: receipts ----
const receipt = (id, extra) => ({ id, recordType: 'receipt', customerId: 'c1', amountUSD: 100, amountLocal: 700, exchangeRate: 7, paymentMethod: 'Cash (LYD)',
  payments: [], transfers: [], createdAt: '2026-11-10T10:00:00Z', ...extra });
function receiptsView(receipts, setup) {
  const f = fixture(admin);
  f.state.customers = [{ id: 'c1', name: 'Ahmed Salem' }];
  f.state.receipts = receipts;
  if (setup) setup(f);
  return { f, html: String(f.run('renderReceiptsView()')) };
}
// The list row's "Available balance" fact and the card's "... left" figure, for one receipt.
function credit(html, id) {
  const card = html.indexOf(`data-receipt-card="true" data-receipt-id="${id}"`);
  assert.ok(card > 0, `receipt ${id} is listed`);
  const facts = html.slice(html.lastIndexOf('<dl class="workspace-record-facts">', card), card);
  return {
    available: (facts.match(/<dt>Available balance<\/dt><dd><span dir="ltr">([^<]*)<\/span>/) || [])[1],
    left: (html.slice(card, card + 4000).match(/spent • <span class="font-semibold text-blue-600">([^<]*)<\/span> left <span class="text-slate-400">\(([^)]*)\)/) || []).slice(1).join(' | ')
  };
}
const listedReceipts = html => Array.from(html.matchAll(/data-receipt-card="true" data-receipt-id="([^"]+)"/g), m => m[1]);
const chipCount = (html, words) => Number((html.match(new RegExp(`>${words}<b>(\\d+)</b></button>`)) || [])[1]);

// ---- 25/26/27/28: deliveries ----
const job = (id, extra) => ({ id, recordType: 'receipt', receiptType: 'DELIVERY', needsDelivery: true, customerId: 'c1', customerName: 'Ahmed Salem',
  amountUSD: 100, amountLocal: 700, exchangeRate: 7, status: 'Not Paid', isPaid: false, statusDetail: { notPaidCollection: 'delivery' },
  deliveryStatus: 'Needs Delivery', deliveryPersonId: 'drv', tempReceiptNo: 'D-' + id, payments: [], transfers: [], createdBy: 'admin',
  createdAt: '2026-11-10T10:00:00Z', ...extra });
const driver = { id: 'drv', name: 'Ali', role: 'Delivery', permissions: {} };
const employee = (id, permissions) => ({ id, name: id, role: 'Employee', permissions });
function cancelDialog(f, id) {
  const made = [];
  const notes = [];
  const doc = f.sandbox.document;
  const make = doc.createElement;
  doc.createElement = tag => { const el = make(tag); made.push(el); return el; };
  f.sandbox.showNotification = (...args) => notes.push(args.join(' | '));
  try { f.sandbox.openDeliveryCancelModal(id); } finally { doc.createElement = make; }
  return { opened: made.some(el => el.id === 'delivery-cancel-modal'), notes };
}
const hasCancelButton = (html, id) => html.includes(`onclick="openDeliveryCancelModal('${id}')"`);
const listedJobs = html => Array.from(html.matchAll(/data-delivery-record="([^"]+)"/g), m => m[1]).sort();

// Runs checkStuckDeliveries; returns what it appended to the page and the dialog's HTML.
async function stuckCheck(f, typed) {
  f.sandbox.appPrompt = async () => typed;
  const appended = [];
  const notes = [];
  f.sandbox.showNotification = (...args) => notes.push(args.join(' | '));
  f.sandbox.document.body.appendChild = el => appended.push(el);
  await f.sandbox.checkStuckDeliveries();
  return { appended, notes, html: String(appended[0]?.innerHTML || '') };
}

(async () => {
  // ---- 21 ----
  await check('21: a grant picked up on "No access" opens the first screen the user may open and redraws the frame', () => {
    const r = renderFixture(employee('emp1', {}), 'no-access');
    r.draw();
    assert.equal(r.f.state.currentView, 'no-access');
    assert.ok(r.sidebar().includes('frame-locked'), 'the account starts locked');
    r.grant({ receipts: ['view'], customers: ['view'] });
    r.draw();
    assert.equal(r.f.state.currentView, 'customers', 'before: the No access card stayed up');
    assert.ok(!r.sidebar().includes('frame-locked'), 'before: "No access granted" stayed in the sidebar');
    assert.match(r.sidebar(), /navigateTo\('receipts'\)/, 'the new Receipts line is drawn');
  });

  await check('21: a grant on a normal screen redraws the frame, though the screen itself is unchanged', () => {
    const r = renderFixture(employee('emp1', { customers: ['view'] }), 'customers');
    r.draw();
    assert.ok(!/navigateTo\('ads'\)/.test(r.sidebar()));
    const writes = r.app.writes;
    r.grant({ customers: ['view'], ads: ['view'] });
    r.draw();
    assert.equal(r.f.state.currentView, 'customers');
    assert.ok(r.app.writes > writes, 'before: the identical view HTML skipped every write');
    assert.match(r.sidebar(), /navigateTo\('ads'\)/, 'the new Ads line is drawn');
    // A revoke takes the line away again.
    r.grant({ customers: ['view'] });
    r.draw();
    assert.ok(!/navigateTo\('ads'\)/.test(r.sidebar()), 'a revoked line goes');
  });

  await check('21: an unchanged access keeps the identical live-sync redraw a true no-op (key order too)', () => {
    const r = renderFixture(employee('emp1', { customers: ['view'], ads: ['view'] }), 'customers');
    r.draw();
    const writes = r.app.writes;
    r.draw();
    r.grant({ ads: ['view'], customers: ['view'] });   // the iPhone app reorders the map
    r.draw();
    // After a reload the user comes from /api/auth/me without subscriptions; the first refresh stores [].
    r.f.state.currentUser = { ...r.f.state.currentUser, subscriptions: [] };
    r.draw();
    assert.equal(r.app.writes, writes, 'nothing is written when nothing changed (before: the first refresh after a reload redrew the frame)');
  });

  await check('21: staff with no access stay on "No access"; an Admin who opens it stays there', () => {
    const none = renderFixture(employee('emp1', {}), 'no-access');
    none.draw();
    none.draw();
    assert.equal(none.f.state.currentView, 'no-access');
    assert.ok(none.sidebar().includes('frame-locked'));
    const owner = renderFixture(admin, 'no-access');
    owner.draw();
    assert.equal(owner.f.state.currentView, 'no-access', 'the design check opens every destination as an Admin');
  });

  // ---- 22 ----
  await check('22: a Canceled, a Lost receipt and a canceled unpaid delivery show no credit left', () => {
    const { html } = receiptsView([
      receipt('r_cancel', { status: 'Canceled', isPaid: false }),
      receipt('r_lost', { status: 'Lost', amountUSD: 50, amountLocal: 350 }),
      receipt('r_refunded', { status: 'Canceled', isPaid: true }),
      receipt('r_deliv', { status: 'Not Paid', isPaid: false, amountUSD: 30, amountLocal: 210, tempReceiptNo: 'D12', deliveryPersonId: 'drv',
        statusDetail: { notPaidCollection: 'delivery' }, deliveryStatus: 'Canceled' })
    ]);
    for (const id of ['r_cancel', 'r_lost', 'r_refunded', 'r_deliv']) {
      assert.deepEqual(credit(html, id), { available: '$0.00', left: '$0.00 | 0.00 LYD' }, `${id}: before, its whole amount read as spendable credit`);
    }
  });

  await check('22: paid receipts keep their credit (a legacy isPaid-only one and a transfer-in too)', () => {
    const { html } = receiptsView([
      receipt('r_paid', { status: 'Paid', isPaid: true }),
      receipt('r_legacy', { isPaid: true, amountUSD: 40, amountLocal: 280 }),
      receipt('r_in', { status: 'Paid', isPaid: true, receiptType: 'TRANSFER_IN', amountUSD: 20, amountLocal: 140 })
    ]);
    assert.deepEqual(credit(html, 'r_paid'), { available: '$100.00', left: '$100.00 | 700.00 LYD' });
    assert.deepEqual(credit(html, 'r_legacy'), { available: '$40.00', left: '$40.00 | 280.00 LYD' });
    assert.deepEqual(credit(html, 'r_in'), { available: '$20.00', left: '$20.00 | 140.00 LYD' });
  });

  // ---- 23 ----
  const collection = [
    receipt('r_done', { status: 'Paid', isPaid: true, collected: true }),
    receipt('r_open', { status: 'Paid', isPaid: true, collected: false }),
    receipt('r_cancel', { status: 'Canceled', isPaid: false, collected: false }),
    receipt('r_lost', { status: 'Lost', isPaid: false, collected: false }),
    receipt('r_torn', { status: 'Destroyed', isPaid: false }),
    receipt('r_in', { status: 'Paid', isPaid: true, receiptType: 'TRANSFER_IN', collected: false }),
    receipt('r_held', { status: 'Canceled', isPaid: true, collected: false }),
    receipt('r_lostpaid', { status: 'Lost', isPaid: true, collected: false })
  ];
  await check('23: "Not collected" leaves out Canceled, Lost and Destroyed receipts that never held money; its count is its list', () => {
    const { html } = receiptsView(collection, f => { f.state.receiptCollectedFilter = 'not-collected'; });
    assert.deepEqual(listedReceipts(html).sort(), ['r_held', 'r_in', 'r_lostpaid', 'r_open'], 'before: r_cancel, r_lost and r_torn were listed too');
    assert.equal(chipCount(html, 'Not collected'), 4, 'before: the chip said 7');
  });

  await check('23: "Collected" is unchanged', () => {
    const { html } = receiptsView(collection, f => { f.state.receiptCollectedFilter = 'collected'; });
    assert.deepEqual(listedReceipts(html), ['r_done']);
  });

  // ---- 24 ----
  await check('24: Analytics Available Balance and Used count a legacy receipt paid by isPaid alone', () => {
    const f = fixture(admin);
    f.state.customers = [{ id: 'c1', name: 'Old Customer' }];
    f.state.receipts = [receipt('r_legacy', { isPaid: true }), receipt('r_refunded', { status: 'Canceled', isPaid: true, amountUSD: 60 })];
    f.state.ads = [{ id: 'a1', recordType: 'ad', customerId: 'c1', amountUSD: 30, status: 'Active', paymentStatus: 'paid', isPaid: true,
      receiptAllocations: [{ receiptId: 'r_legacy', amountUSD: 30 }], fundingReceiptId: 'r_legacy', startDate: '2026-11-10', endDate: '2026-11-20', createdAt: '2026-11-10T10:00:00Z' }];
    const html = String(f.run('renderAnalyticsView()'));
    const tile = html.slice(html.indexOf('Available Balance'), html.indexOf('Available Balance') + 300);
    assert.match(tile, /text-2xl font-bold text-slate-800 dark:text-white">\$70\.00</, `before: $0.00 — ${tile.replace(/\s+/g, ' ')}`);
    assert.match(tile, /Used: \$30\.00 \/ Paid: \$100\.00/, 'Used counts the ad, beside the same card\'s Paid; the canceled receipt stays out');
  });

  // ---- 25 ----
  await check('25: a Read Only account gets no Cancel button, and the dialog refuses it', () => {
    const viewer = employee('viewer', { deliveries: ['view'], receipts: ['view'] });
    const f = fixture(viewer, [admin, viewer, driver]);
    f.state.receipts = [job('r1')];
    f.state.ads = [{ id: 'a1', recordType: 'ad', customerId: 'c1', amountUSD: 50, status: 'Active', linkedDeliveryReceiptId: 'r1', dueAllocations: [{ receiptId: 'r1', amountUSD: 50 }] }];
    assert.ok(!hasCancelButton(String(f.run('renderDeliveriesView(true)')), 'r1'), 'before: Cancel on every active card');
    const dialog = cancelDialog(f, 'r1');
    assert.equal(dialog.opened, false, 'before: the dialog opened and its Confirm canceled the delivery');
    assert.ok(dialog.notes.some(note => note.startsWith('Access Denied')), dialog.notes.join('; '));
    assert.equal(f.state.receipts[0].deliveryStatus, 'Needs Delivery');
    assert.equal(f.state.ads[0].dueAllocations.length, 1);
  });

  await check('25: deliveries.assign, edit rights on the record and the driver on their own job still cancel', () => {
    for (const user of [employee('dispatcher', { deliveries: ['view', 'assign'], receipts: ['view'] }), employee('editor', { deliveries: ['view'], receipts: ['view', 'edit'] }), driver, admin]) {
      const f = fixture(user, [admin, driver, user]);
      f.state.receipts = [job('r1')];
      assert.ok(hasCancelButton(String(f.run('renderDeliveriesView(true)')), 'r1'), `${user.id}: the Cancel button`);
      assert.equal(cancelDialog(f, 'r1').opened, true, `${user.id}: the dialog opens`);
    }
    const other = fixture(driver, [admin, driver]);
    other.state.receipts = [job('r2', { deliveryPersonId: 'drv2' })];
    assert.equal(cancelDialog(other, 'r2').opened, false, 'a driver still cannot cancel another driver\'s job');
  });

  // ---- 26 ----
  const phoneJobs = [
    job('r1', { tempReceiptNo: 'D1891', phoneNumber: '0925551234', deliveryStatus: 'In Progress' }),
    job('r2', { tempReceiptNo: 'D2001', phoneNumber: '0913456789', deliveryStatus: 'In Progress' }),
    job('r3', { tempReceiptNo: 'D2002', phoneNumber: '0917654321', deliveryStatus: 'In Progress' })
  ];
  await check('26: the Deliveries search finds a receipt number without matching its digits against phones', () => {
    const f = fixture(admin, [admin, driver]);
    f.state.receipts = phoneJobs;
    const search = term => { f.state.deliveryFilter = { status: 'all', driver: 'all', search: term }; return listedJobs(String(f.run('renderDeliveriesView(true)'))); };
    assert.deepEqual(search('D1891'), ['r1'], 'before: every 091 job was listed');
    assert.deepEqual(search('#D1891'), ['r1']);
    assert.deepEqual(search('D2189'), [], 'before: every Libyan mobile matched');
    // A phone search still finds the job in any spelling.
    assert.deepEqual(search('0913456789'), ['r2']);
    assert.deepEqual(search('+218 91 345 6789'), ['r2']);
    assert.deepEqual(search('1891'), ['r1', 'r2', 'r3'], 'a bare digit term is still a phone search (every 091 key holds 1891)');
  });

  await check('26: the Receipts search does the same', () => {
    const { html } = receiptsView(phoneJobs.map(r => ({ ...r })), f => { f.state.receiptSearch = 'D1891'; });
    assert.deepEqual(listedReceipts(html), ['r1'], 'before: r2 and r3 were listed by their phones');
    const phone = receiptsView(phoneJobs.map(r => ({ ...r })), f => { f.state.receiptSearch = '0917654321'; });
    assert.deepEqual(listedReceipts(phone.html), ['r3']);
  });

  // ---- 27 ----
  const stuckRow = { id: 'r1', customerId: 'c1', deliveryPersonId: 'drv', tempReceiptNo: 'D-r1', hoursStuck: 90, amountLocal: 700 };
  await check('27: an answer that arrives after sign-out opens nothing over the login screen', async () => {
    const f = fixture(admin, [admin, driver]);
    f.state.serverMode = true;
    f.sandbox.isServerModeEnabled = () => true;
    f.state.receipts = [job('r1', { deliveryStatus: 'In Progress' })];
    f.sandbox.apiJson = async () => { f.state.currentUser = null; return { stuck_count: 1, hours_threshold: 72, stuck_deliveries: [stuckRow] }; };
    const out = await stuckCheck(f, '72');
    assert.equal(out.appended.length, 0, 'before: the Stuck Deliveries dialog was appended to the page');
    assert.deepEqual(out.notes, []);
  });

  await check('27: an answer for another account (signed in meanwhile) opens nothing either; the same session still sees it', async () => {
    const f = fixture(admin, [admin, driver]);
    f.state.serverMode = true;
    f.sandbox.isServerModeEnabled = () => true;
    f.sandbox.apiJson = async () => { f.state.currentUser = { id: 'admin2', role: 'Admin', permissions: {} }; return { stuck_count: 1, hours_threshold: 72, stuck_deliveries: [stuckRow] }; };
    assert.equal((await stuckCheck(f, '72')).appended.length, 0);
    f.state.currentUser = admin;
    f.sandbox.apiJson = async () => ({ stuck_count: 1, hours_threshold: 72, stuck_deliveries: [stuckRow] });
    const out = await stuckCheck(f, '72');
    assert.ok(out.html.includes('90h stuck') && out.html.includes('1 found (> 72 hours)'), out.html.slice(0, 300));
  });

  // ---- 28 ----
  await check('28: Check Stuck names the 720-hour cap the check used, not a larger number typed (local mode, both languages)', async () => {
    const f = fixture(admin, [admin, driver]);
    f.sandbox.isServerModeEnabled = () => false;
    f.state.receipts = [job('r1', { deliveryStatus: 'In Progress', acceptedDate: new Date(Date.now() - 800 * 3600 * 1000).toISOString() })];
    const out = await stuckCheck(f, '1000');
    assert.ok(out.html.includes('800h stuck'), 'the 800-hour job is listed');
    assert.ok(out.html.includes('1 found (> 720 hours)'), `before: "> 1000 hours" above an 800-hour row — ${out.html.match(/found[^<]*/)}`);
    f.state.language = 'ar';
    assert.ok((await stuckCheck(f, '1000')).html.includes('تم العثور على 1 (أكثر من 720 ساعة)'));
    f.state.language = 'en';
    assert.ok((await stuckCheck(f, '72')).html.includes('1 found (> 72 hours)'), 'a typed value under the cap is shown as typed');
  });

  await check('28: server mode shows the threshold the server reports; an answer without one shows the typed hours', async () => {
    const f = fixture(admin, [admin, driver]);
    f.state.serverMode = true;
    f.sandbox.isServerModeEnabled = () => true;
    f.sandbox.apiJson = async () => ({ stuck_count: 1, hours_threshold: 720, stuck_deliveries: [{ ...stuckRow, hoursStuck: 800 }] });
    assert.ok((await stuckCheck(f, '1000')).html.includes('1 found (> 720 hours)'));
    f.sandbox.apiJson = async () => ({ stuck_count: 0, hours_threshold: 720, stuck_deliveries: [] });
    assert.deepEqual((await stuckCheck(f, '1000')).notes, ['All Good! | No deliveries stuck for more than 720 hours | success']);
    f.sandbox.apiJson = async () => ({ stuck_count: 1, stuck_deliveries: [stuckRow] });
    assert.ok((await stuckCheck(f, '96')).html.includes('1 found (> 96 hours)'));
  });

  // ---- 29 ----
  const stoppedAd = extra => ({ id: 'ad_1', recordType: 'ad', status: 'Stopped', customerId: 'cust_9', customerName: 'Ahmed Salem', amountUSD: 50, spentUSD: 30,
    stoppedAt: '2026-12-01T10:00:00Z', startDate: '2026-11-25', endDate: '2026-12-05', paymentStatus: 'paid', createdBy: 'admin', ...extra });
  const reconCard = f => {
    const html = String(f.run('renderReconciliationView()'));
    const result = html.match(/id="reconciliation-result-ad_1" class="ops-reconciliation-result" data-customer="([^"]*)">([^<]*)</) || [];
    return { heading: (html.match(/<h2>([^<]*)<\/h2>/) || [])[1], customer: result[1], sentence: result[2] };
  };
  await check('29: the Reconciliation card names the customer from the ad\'s stamp when the record is not loaded', () => {
    const f = fixture(admin);
    f.state.customers = [];   // a role without customers.view gets no customer rows
    f.state.ads = [stoppedAd()];
    assert.deepEqual(reconCard(f), { heading: 'Ahmed Salem', customer: 'Ahmed Salem', sentence: '$20.00 goes back to Ahmed Salem.' }, 'before: "Unknown customer" and "the customer"');
    f.state.language = 'ar';
    assert.match(reconCard(f).sentence, /^يعود إلى Ahmed Salem مبلغ .*\$20\.00/);
  });

  await check('29: a loaded customer record still wins; with neither the card says "Unknown customer"', () => {
    const f = fixture(admin);
    f.state.customers = [{ id: 'cust_9', name: 'Medina Coffee' }];
    f.state.ads = [stoppedAd()];
    assert.equal(reconCard(f).heading, 'Medina Coffee');
    f.state.customers = [];
    f.state.ads = [stoppedAd({ customerName: '' })];
    assert.deepEqual(reconCard(f), { heading: 'Unknown customer', customer: 'the customer', sentence: '$20.00 goes back to the customer.' });
  });

  // ---- 99 ----
  await check('99: the open customer card writes Paid and Spent LYD to the cent as the row, the balance and the statement do', () => {
    const f = fixture(admin);
    f.state.customers = [{ id: 'c1', name: 'Sadad Shop', phones: ['0911111111'] }];
    // A Sadad receipt stores amountLocal 0: its LYD value is 1.70 x 7.25 = 12.325, a double just under the half cent.
    f.state.receipts = [receipt('r1', { status: 'Paid', isPaid: true, amountUSD: 1.7, amountLocal: 0, exchangeRate: 7.25, paymentMethod: 'Sadad' })];
    f.state.ads = [{ id: 'a1', recordType: 'ad', customerId: 'c1', amountUSD: 1.7, status: 'Active', paymentStatus: 'paid', isPaid: true,
      receiptAllocations: [{ receiptId: 'r1', amountUSD: 1.7 }], fundingReceiptId: 'r1', exchangeRate: 7.25, startDate: '2026-11-10', endDate: '2026-11-20', createdAt: '2026-11-10T10:00:00Z' }];
    const cells = Array.from(String(f.run('renderCustomersGrid(state.customers)')).matchAll(/customer-money-cell[^>]*>([^<]*)</g), m => m[1]);
    assert.deepEqual(cells.slice(0, 3), ['12.33', '12.33', '+0.00'], 'before: Spent 12.32 and Paid 12.32 beside a 12.33 row');
    assert.equal(f.run("shellLyd(getCustomerStats('c1').totalPaidLYD)"), '12.33 LYD', 'the closed row and the statement figure');
  });

  if (failed) { console.log(`\n${failed} check(s) failed`); process.exit(1); }
  console.log('\nall checks passed');
})();
