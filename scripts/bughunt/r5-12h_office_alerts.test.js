#!/usr/bin/env node
/**
 * Bug hunt round 5, src/12h-office-alerts.js (the Alerts screen).
 *
 * #107 / #115 (same bug) "Show older" wiped the warning of a first page that could not be read again. A
 *     re-read of the first page failed ("This list may be out of date."), the person pressed Show older, and
 *     that read cleared the error as it started: the warning and its half-minute retry were gone, the older
 *     rows switched the 5-minute re-read off, and the out-of-date first page was never read again. An older
 *     read now keeps a first-page error (drawn again when it ends, retried after 30 s), and a failed older
 *     page does not replace it either.
 * #108 On "All", acknowledging an alert of a kind the Admin switched off lowered "Open (n)", although the
 *     server never counted that kind (the pulse then saw no change, so nothing corrected it). The local
 *     decrement is now made on the Open list only, whose rows are all counted; on All the count follows the
 *     pulse.
 * #109 / #114 (same bug) An acknowledge answered after the person switched Open/All was dropped: no "Alert
 *     acknowledged", no count refresh, and the All list read meanwhile could show the alert open with a live
 *     Acknowledge button (a second press got "This alert changed ... nothing was done"). A failure after the
 *     switch was silent. The acknowledge now belongs to the sign-in: its row waits on either list, its answer
 *     lands on the list shown (a read of it that began before is repeated), the person is told and the count
 *     is read again.
 * #110 / #117 / #120 (same bug) An account that may open Alerts but may see no kind of alert (receipts.viewOwn
 *     only, a cashier with receipts.view but no customers.viewBalance, a Delivery account given receipts) was
 *     told "No check has run yet.": the server withholds lastCheckAt from such an account. It is now told that
 *     it may not see any kind of alert.
 * #111 "Ends today / tomorrow" came from the daysLeft the last check stored, so until the next check (hours
 *     with a long interval, for good with the checks off) an ad that ended yesterday still "ends today" and
 *     one that ends today "ends tomorrow". The days are now counted from the end date to today.
 * #112 After a failed "Show older" the list stopped honouring the stale mark and the 5-minute re-read: an
 *     alert the pulse saw never reached the screen. A failed older page now leaves the first page's re-read
 *     rules as they are.
 * #113 An older-page answer cleared the stale mark (its count matched the pulse's), and its count passed for
 *     the list's own, so a newly raised alert stayed off the first page under "Open (n+1)". Only a first-page
 *     read clears the mark now, and an older page whose count moved marks the first page out of date.
 * #116 While the settings were read again (after a 409, a save with no answer, Try again), an edit switched
 *     Save on, but a press did nothing. Save now stays off during that read, as the drawn button does.
 *
 * Loads the authoritative src/ files (the main manifest, then the lazy 12e and 12h on top), never the
 * generated bundles. The server is a stubbed apiJson built to the contract in .tmp/tracking/spec.md (3a).
 *
 * Run: node scripts/bughunt/r5-12h_office_alerts.test.js
 */
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const loadBrowserSource = require('../helpers/load-browser-source.js');

const root = path.resolve(__dirname, '../..');
const src = file => fs.readFileSync(path.join(root, 'src', file), 'utf8');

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
const tick = () => new Promise(resolve => setImmediate(resolve));
const settle = async () => { for (let i = 0; i < 10; i += 1) await tick(); };
const deferred = () => { const d = {}; d.promise = new Promise((resolve, reject) => { d.resolve = resolve; d.reject = reject; }); return d; };
const offline = () => new TypeError('Failed to fetch');
const httpError = (status, detail) => Object.assign(new Error(detail), { status, payload: { detail } });
const text = html => String(html).replace(/<[^>]+>/g, ' ').replace(/[⁦⁧⁩]/g, '').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
const count = (html, needle) => String(html).split(needle).length - 1;
const tabCount = html => (String(html).match(/data-office-alerts-count>\((\d+)\)/) || [])[1];

const NOW = Date.now();
const HOUR = 3600000;
const ID = letter => `oal_${letter.repeat(40)}`;
const alertRow = (letter, kind, relatedType, relatedId, details, more = {}) => ({
  id: ID(letter), kind, relatedType, relatedId, details, firstAt: NOW - 5 * HOUR, lastAt: NOW - HOUR,
  resolvedAt: null, acknowledgedAt: null, acknowledgedBy: null, version: 1, ...more
});
const stuck = letter => alertRow(letter, 'delivery_stuck', 'receipts', 'r1', { receiptId: 'r1', hours: 50 });
const acked = row => ({ ...row, acknowledgedAt: NOW, acknowledgedBy: 'admin', version: (row.version || 1) + 1 });
const stillOpen = a => !a.acknowledgedAt && !a.resolvedAt;
const listAnswer = (alerts, more = {}) => ({ alerts, nextBefore: null, openCount: alerts.filter(stillOpen).length, channelConfigured: false, lastCheckAt: NOW - 10 * 60000, enabled: true, ...more });
const settingsAnswer = (version = 4) => ({
  settings: { enabled: true, kinds: { delivery_stuck: true, ad_ending: true, receipt_overdue: true, ad_refund_large: true, receipt_unsettled: true }, deliveryStuckHours: 48, adEndingDays: 1, receiptOverdueDays: 30, refundLargeUSD: 100, sendToChannel: false, checkEveryMinutes: 15 },
  version, channelConfigured: false
});
const admin = { id: 'admin', name: 'Owner', role: 'Admin', permissions: {} };
const employee = permissions => ({ id: 'emp1', name: 'Sara', role: 'Employee', permissions });

// The app with the Alerts screen loaded, in server mode, on the alerts view, as an Admin.
function fixture() {
  const f = loadBrowserSource();
  f.run("Security.escapeHtml = s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\"/g, '&quot;').replace(/'/g, '&#39;')");
  f.run(src('12e-tracking-core.js'));
  f.run(src('12h-office-alerts.js'));
  f.sandbox.console.warn = () => {};
  f.sandbox.isServerModeEnabled = () => true;
  f.sandbox.window.__albayanInitSettled = true;
  f.notes = [];
  f.sandbox.showNotification = (title, body, kind) => { f.notes.push({ title, body, kind }); };
  f.sandbox.navigateTo = () => {};
  f.state.currentView = 'alerts';
  f.state.currentUser = { ...admin };
  f.state.users = [f.state.currentUser, { id: 'emp1', name: 'Sara', role: 'Employee', permissions: {} }];
  f.state.customers = [{ id: 'c1', name: 'Mona Trading', createdBy: 'admin' }];
  f.state.receipts = [{ id: 'r1', customerId: 'c1', finalReceiptNo: 'S120', status: 'Not Paid', deliveryStatus: 'In Progress', createdBy: 'admin' }];
  f.state.ads = [{ id: 'a1', customerId: 'c1', metaAdName: 'Ramadan offer', status: 'Active', createdBy: 'admin' }];
  // The server, to the contract. Routes are tried newest first; the pulse answers f.pulse.
  f.calls = [];
  f.routes = [];
  f.pulse = { openCount: 0 };
  f.on = (method, start, reply) => f.routes.unshift({ method, start, reply });
  f.sandbox.apiJson = (pathname, options = {}) => {
    const method = options.method || 'GET';
    f.calls.push({ method, path: pathname, body: options.body });
    if (pathname === '/api/office-alerts/pulse') return Promise.resolve({ ...f.pulse });
    const route = f.routes.find(r => r.method === method && pathname.startsWith(r.start));
    if (!route) return Promise.reject(new Error(`unexpected ${method} ${pathname}`));
    try { return Promise.resolve(typeof route.reply === 'function' ? route.reply(pathname, options) : route.reply); } catch (error) { return Promise.reject(error); }
  };
  f.on('GET', '/api/office-alerts/settings', () => settingsAnswer());
  f.reads = () => f.calls.filter(call => call.method === 'GET' && call.path.startsWith('/api/office-alerts?'));
  f.firstReads = () => f.reads().filter(call => !call.path.includes('before='));
  f.olderReads = () => f.reads().filter(call => call.path.includes('before='));
  f.pulses = () => f.calls.filter(call => call.path === '/api/office-alerts/pulse');
  // The app redraws the screen it is on.
  f.html = '';
  let renders = 0;
  f.sandbox.render = () => {
    renders += 1;
    if (renders > 300) throw new Error('the screen kept redrawing itself');
    if (f.state.currentView === 'alerts') f.html = f.sandbox.renderOfficeAlertsView();
  };
  f.draw = () => { f.html = f.sandbox.renderOfficeAlertsView(); return f.html; };
  f.list = () => f.run('_officeAlertsList');
  f.settings = () => f.run('_officeAlertsSettings');
  f.row = letter => { const at = f.html.indexOf(`data-alert-id="${ID(letter)}"`); return at < 0 ? '' : f.html.slice(at, f.html.indexOf('</li>', at)); };
  // The first page and the older page answer f.first / f.older, which a test swaps as it goes.
  f.paged = () => f.on('GET', '/api/office-alerts?', pathname => (pathname.includes('before=') ? f.older(pathname) : f.first(pathname)));
  // The menus already count what the list will count, as after a startup pulse.
  f.counted = n => { f.pulse = { openCount: n }; f.run(`_officeAlerts.open = ${n}; _officeAlerts.read = true`); };
  return f;
}

// An Open list on screen: a first page of two (a, b), one more open alert (c) on the older page.
async function twoPages() {
  const f = fixture();
  f.paged();
  f.page1 = [stuck('a'), stuck('b')];
  f.first = () => listAnswer(f.page1, { nextBefore: 'c2', openCount: 3 });
  f.older = () => listAnswer([stuck('c')], { openCount: 3 });
  f.counted(3);
  f.draw();
  await settle();
  assert.equal(count(f.html, '<li data-alert-id='), 2, 'the first page is on screen');
  assert.ok(f.html.includes('onclick="officeAlertsOlder()"'), 'with Show older under it');
  return f;
}

(async () => {
  // ---- #107 / #115 ------------------------------------------------------------------------------
  await check('#107/#115 Show older keeps the warning of a first page that could not be read again, and its retry', async () => {
    const f = await twoPages();
    f.first = () => { throw offline(); };
    f.sandbox.officeAlertsRefresh();
    await settle();
    assert.ok(f.html.includes('data-office-alerts-problem="again"'), 'the failed re-read says the list may be out of date');
    // "Show older" is still drawn under the rows: the person presses it, and it works.
    f.sandbox.officeAlertsOlder();
    await settle();
    assert.equal(count(f.html, '<li data-alert-id='), 3, 'the older row is added under the first ones');
    assert.ok(f.html.includes('data-office-alerts-problem="again"') && f.html.includes('This list may be out of date.') && f.html.includes('onclick="officeAlertsRetry()"'),
      `the warning and its Try again are gone: ${text(f.html).slice(0, 300)}`);
    const n = f.firstReads().length;
    f.draw();
    assert.equal(f.firstReads().length, n, 'within half a minute of the failure a draw still asks nothing (no loop)');
    // Later, a draw reads the first page again by itself, without Refresh.
    f.page1 = [stuck('n'), stuck('a'), stuck('b')];
    f.first = () => listAnswer(f.page1, { nextBefore: 'c2', openCount: 4 });
    f.pulse = { openCount: 4 };
    f.run('_officeAlertsList.failedAt = Date.now() - 600000; _officeAlertsList.loadedAt = Date.now() - 600000');
    f.draw();
    await settle();
    assert.equal(f.firstReads().length, n + 1, 'the out-of-date first page was never read again');
    assert.ok(f.html.includes(`data-alert-id="${ID('n')}"`) && !f.html.includes('data-office-alerts-problem'), text(f.html).slice(0, 300));
  });

  await check('#107/#115 the finding: a re-read after a pulse fails, Show older works, and the new alert still reaches the screen', async () => {
    const f = await twoPages();
    // A new alert is raised: the startup pulse counts 4, marks the list stale and redraws; that re-read fails.
    f.first = () => { throw offline(); };
    f.older = () => listAnswer([stuck('c')], { openCount: 4 });
    f.pulse = { openCount: 4 };
    await f.sandbox.officeAlertsPulse();
    await settle();
    assert.ok(f.html.includes('data-office-alerts-problem="again"'), 'the failed re-read is said');
    f.sandbox.officeAlertsOlder();
    await settle();
    assert.equal(count(f.html, '<li data-alert-id='), 3);
    assert.ok(f.html.includes('data-office-alerts-problem="again"'), `the screen no longer says it may be out of date: ${text(f.html).slice(0, 300)}`);
    f.first = () => listAnswer([stuck('n'), stuck('a'), stuck('b')], { nextBefore: 'c2', openCount: 4 });
    f.run('_officeAlertsList.failedAt = Date.now() - 600000; _officeAlertsList.loadedAt = Date.now() - 600000');
    const n = f.firstReads().length;
    f.draw();
    await settle();
    assert.equal(f.firstReads().length, n + 1, 'the list never read itself again');
    assert.ok(f.html.includes(`data-alert-id="${ID('n')}"`), 'the new alert is on screen');
  });

  await check('#107/#115 a failed Show older leaves that warning in place, and Try again reads the first page', async () => {
    const f = await twoPages();
    f.first = () => { throw offline(); };
    f.older = () => { throw offline(); };
    f.sandbox.officeAlertsRefresh();
    await settle();
    f.sandbox.officeAlertsOlder();
    await settle();
    assert.ok(f.html.includes('data-office-alerts-problem="again"') && f.html.includes('This list may be out of date.'),
      `the first page's warning was replaced: ${text(f.html).slice(0, 300)}`);
    f.first = () => listAnswer([stuck('a'), stuck('b')], { nextBefore: 'c2', openCount: 3 });
    const first = f.firstReads().length;
    const older = f.olderReads().length;
    f.sandbox.officeAlertsRetry();
    await settle();
    assert.equal(f.firstReads().length, first + 1, 'Try again reads the first page');
    assert.equal(f.olderReads().length, older, 'not the older one');
    assert.ok(!f.html.includes('data-office-alerts-problem'));
  });

  // ---- #108 -------------------------------------------------------------------------------------
  await check('#108 on All, acknowledging an alert of a switched-off kind leaves "Open (n)" at the server count', async () => {
    const f = fixture();
    // receipt_unsettled is switched off: the server lists its old alert on All, but its count leaves it out.
    const counted = [stuck('a'), stuck('b'), stuck('c')];
    const off = alertRow('e', 'receipt_unsettled', 'receipts', 'r1', { receiptId: 'r1', byUserId: 'emp1' });
    let all = [...counted, off];
    let serverOpen = 3;
    f.on('GET', '/api/office-alerts?', pathname => (pathname.includes('status=all') ? listAnswer(all, { openCount: serverOpen }) : listAnswer(all.filter(a => a.kind !== 'receipt_unsettled' && stillOpen(a)), { openCount: serverOpen })));
    f.counted(3);
    f.draw();
    await settle();
    f.sandbox.officeAlertsSetFilter('all');
    await settle();
    assert.equal(tabCount(f.html), '3');
    assert.ok(f.row('e').includes('data-alert-ack'), 'the switched-off kind is drawn open, with Acknowledge');
    f.on('POST', '/api/office-alerts/', () => ({ alert: acked(off) }));
    all = [...counted, acked(off)];
    await f.sandbox.officeAlertsAck(ID('e'));
    await settle();
    assert.ok(f.row('e').includes('data-alert-state="acknowledged"'), 'the row is acknowledged');
    assert.equal(f.list().openCount, 3, 'the server still counts 3');
    assert.equal(tabCount(f.html), '3', `the tab says Open (${tabCount(f.html)}) while the server counts 3`);
    // A counted alert acknowledged on All: the count follows the server, through the pulse.
    all = [acked(counted[0]), counted[1], counted[2], acked(off)];
    serverOpen = 2;
    f.pulse = { openCount: 2 };
    f.on('POST', '/api/office-alerts/', () => ({ alert: acked(counted[0]) }));
    await f.sandbox.officeAlertsAck(ID('a'));
    await settle();
    assert.equal(tabCount(f.html), '2', `the tab says Open (${tabCount(f.html)})`);
    assert.equal(f.run('_officeAlerts.open'), 2);
    assert.ok(f.row('a').includes('data-alert-state="acknowledged"'));
  });

  await check('#108 still: on Open the count drops at once with the row', async () => {
    const f = fixture();
    f.on('GET', '/api/office-alerts?', () => listAnswer([stuck('a'), stuck('b'), stuck('c')]));
    f.counted(3);
    f.draw();
    await settle();
    f.pulse = { openCount: 2 };
    f.on('POST', '/api/office-alerts/', () => ({ alert: acked(stuck('a')) }));
    const reads = f.reads().length;
    await f.sandbox.officeAlertsAck(ID('a'));
    await settle();
    assert.equal(tabCount(f.html), '2');
    assert.equal(count(f.html, '<li data-alert-id='), 2);
    assert.equal(f.reads().length, reads, 'and the list is not read again for it');
  });

  // ---- #109 / #114 ------------------------------------------------------------------------------
  await check('#109/#114 an acknowledge answered after Open/All is told, refreshes the count and lands on the list shown', async () => {
    const f = fixture();
    const a = stuck('a'), b = stuck('b');
    let written = false;
    const rows = () => (written ? [acked(a), b] : [a, b]);
    f.on('GET', '/api/office-alerts?', pathname => (pathname.includes('status=all') ? listAnswer(rows()) : listAnswer(rows().filter(stillOpen))));
    f.counted(2);
    f.draw();
    await settle();
    const ack = deferred();
    f.on('POST', '/api/office-alerts/', () => ack.promise);
    const going = f.sandbox.officeAlertsAck(ID('a'));
    // All is tapped before the acknowledge is answered, and its read is answered before the acknowledge is written.
    f.sandbox.officeAlertsSetFilter('all');
    await settle();
    assert.equal(f.list().filter, 'all');
    assert.ok(f.row('a').includes('disabled aria-busy="true"'), `All offers a second Acknowledge while the first is on its way: ${f.row('a')}`);
    const pulses = f.pulses().length;
    written = true;
    f.pulse = { openCount: 1 };
    ack.resolve({ alert: acked(a) });
    await going;
    await settle();
    assert.deepEqual(f.notes.map(note => note.title), ['Alert acknowledged'], 'the person is told');
    assert.ok(f.pulses().length > pulses && f.run('_officeAlerts.open') === 1, `the count in the menus stays ${f.run('_officeAlerts.open')}`);
    assert.ok(f.row('a').includes('data-alert-state="acknowledged"') && !f.row('a').includes('data-alert-ack'), `All still shows the alert open: ${text(f.row('a'))}`);
    assert.equal(tabCount(f.html), '1');
  });

  await check('#109/#114 an All read on its way when that answer arrives is not shown: it is read again', async () => {
    const f = fixture();
    const a = stuck('a'), b = stuck('b');
    f.on('GET', '/api/office-alerts?', () => listAnswer([a, b]));
    // The startup count stays at 2 (another alert was raised meanwhile): nothing but this rule protects the list.
    f.counted(2);
    f.draw();
    await settle();
    const ack = deferred();
    f.on('POST', '/api/office-alerts/', () => ack.promise);
    const slowAll = deferred();
    let allReply = () => slowAll.promise;
    f.on('GET', '/api/office-alerts?status=all', () => allReply());
    const going = f.sandbox.officeAlertsAck(ID('a'));
    f.sandbox.officeAlertsSetFilter('all');
    const n = f.firstReads().length;
    ack.resolve({ alert: acked(a) });
    await going;
    await settle();
    allReply = () => listAnswer([acked(a), b]);
    slowAll.resolve(listAnswer([a, b]));   // the old picture, read before the acknowledge was written
    await settle();
    assert.equal(f.firstReads().length, n + 1, 'the old picture was shown instead of being read again');
    assert.ok(f.row('a').includes('data-alert-state="acknowledged"'), `the alert is drawn open: ${text(f.row('a'))}`);
    assert.deepEqual(f.notes.map(note => note.title), ['Alert acknowledged']);
  });

  await check('#109/#114 a refusal answered after Open/All is told, and the row can be pressed again', async () => {
    const f = fixture();
    f.on('GET', '/api/office-alerts?', () => listAnswer([stuck('a'), stuck('b')]));
    f.counted(2);
    f.draw();
    await settle();
    const ack = deferred();
    f.on('POST', '/api/office-alerts/', () => ack.promise);
    const going = f.sandbox.officeAlertsAck(ID('a'));
    f.sandbox.officeAlertsSetFilter('all');
    await settle();
    ack.reject(httpError(403, 'You may not acknowledge this alert'));
    await going;
    await settle();
    assert.equal(f.notes.length, 1, 'the refusal is silent');
    assert.equal(f.notes[0].kind, 'error');
    assert.equal(f.notes[0].body, 'You may not acknowledge this alert');
    assert.ok(f.row('a').includes('data-alert-ack') && !f.row('a').includes('aria-busy'), 'its Acknowledge is offered again');
  });

  await check('#109/#114 the other way: pressed on All, answered on Open, the row leaves Open and the count drops once', async () => {
    const f = fixture();
    const a = stuck('a'), b = stuck('b');
    let written = false;
    const rows = () => (written ? [acked(a), b] : [a, b]);
    f.on('GET', '/api/office-alerts?', pathname => (pathname.includes('status=all') ? listAnswer(rows()) : listAnswer(rows().filter(stillOpen))));
    f.counted(2);
    f.draw();
    await settle();
    f.sandbox.officeAlertsSetFilter('all');
    await settle();
    const ack = deferred();
    f.on('POST', '/api/office-alerts/', () => ack.promise);
    const going = f.sandbox.officeAlertsAck(ID('a'));
    // Open is tapped before the acknowledge is answered, and its read is answered before the acknowledge is written.
    f.sandbox.officeAlertsSetFilter('open');
    await settle();
    assert.ok(f.row('a').includes('disabled aria-busy="true"'), `Open offers a second Acknowledge while the first is on its way: ${f.row('a')}`);
    written = true;
    f.pulse = { openCount: 1 };
    const reads = f.reads().length;
    ack.resolve({ alert: acked(a) });
    await going;
    await settle();
    assert.deepEqual(f.notes.map(note => note.title), ['Alert acknowledged'], 'the person is told');
    assert.equal(f.row('a'), '', `Open still lists the acknowledged alert: ${text(f.row('a'))}`);
    assert.equal(tabCount(f.html), '1');
    assert.equal(f.run('_officeAlerts.open'), 1);
    assert.equal(f.reads().length, reads, 'Open is not read again for it: the row and the count were already right');
  });

  await check('#109/#114 still: an acknowledge answered after sign-out (with a filter switch before it) touches nothing', async () => {
    const f = fixture();
    f.on('GET', '/api/office-alerts?', () => listAnswer([stuck('a')]));
    f.counted(1);
    f.draw();
    await settle();
    const ack = deferred();
    f.on('POST', '/api/office-alerts/', () => ack.promise);
    const going = f.sandbox.officeAlertsAck(ID('a'));
    f.sandbox.officeAlertsSetFilter('all');
    await settle();
    f.state.currentUser = null;
    f.sandbox.trackingReset();
    const pulses = f.pulses().length;
    ack.resolve({ alert: acked(stuck('a')) });
    await going;
    await settle();
    assert.equal(f.notes.length, 0);
    assert.equal(f.pulses().length, pulses);
    assert.equal(f.list().rows.length, 0);
    assert.equal(f.list().acking.size, 0);
  });

  // ---- #110 / #117 / #120 -------------------------------------------------------------------------
  await check('#110/#117/#120 an account that may see no kind of alert is not told "No check has run yet."', async () => {
    const accounts = [
      employee({ receipts: ['viewOwn'] }),
      employee({ receipts: ['view'], customers: ['view'] }),
      { id: 'emp1', name: 'Sara', role: 'Delivery', permissions: { receipts: ['view'], ads: ['view'], deliveries: ['view', 'assign'] } }
    ];
    for (const user of accounts) {
      const f = fixture();
      f.state.currentUser = user;
      f.state.users[1] = user;
      // The server's answer to an account that may see no kind: the check time withheld, `enabled` still sent.
      f.on('GET', '/api/office-alerts?', () => ({ alerts: [], nextBefore: null, openCount: 0, channelConfigured: false, lastCheckAt: null, enabled: true }));
      f.draw();
      await settle();
      assert.equal(f.run("shellCanOpen('alerts')"), true, 'the account opens the Alerts screen');
      const words = text(f.html);
      assert.ok(!words.includes('No check has run yet.'), `${user.role} ${JSON.stringify(user.permissions)}: ${words.slice(0, 300)}`);
      assert.ok(words.includes('This account may not see any kind of alert.'), words.slice(0, 300));
      f.state.language = 'ar';
      const ar = text(f.draw());
      assert.ok(!ar.includes('لم يُجرَ أي فحص بعد.') && ar.includes('لا يحق لهذا الحساب رؤية أي نوع من التنبيهات.'), ar.slice(0, 300));
      assert.ok(!/USD|LYD/.test(ar));
      assert.equal(f.calls.filter(call => call.path.includes('/settings')).length, 0, 'no settings are asked for');
    }
  });

  await check('#110/#117/#120 still: an account that may see a kind, on a server that never checked, is told so', async () => {
    const accounts = [
      admin,
      employee({ receipts: ['view'], deliveries: ['assign'] }),
      employee({ receipts: ['viewOwn'], ads: ['view'] }),
      employee({ receipts: ['view'], customers: ['view', 'viewBalance'] })
    ];
    for (const user of accounts) {
      const f = fixture();
      f.state.currentUser = { ...user };
      f.state.users[0] = f.state.currentUser;
      f.on('GET', '/api/office-alerts?', () => listAnswer([], { lastCheckAt: null }));
      f.draw();
      await settle();
      const words = text(f.html);
      assert.ok(words.includes('No check has run yet.') && !words.includes('may not see any kind of alert'), `${JSON.stringify(user.permissions)}: ${words.slice(0, 300)}`);
    }
  });

  // ---- #111 -------------------------------------------------------------------------------------
  await check('#111 "ends today / tomorrow" is counted from the end date, not from the daysLeft of the last check', async () => {
    const f = fixture();
    const day = n => f.run(`trackingShiftDay(getTodayDateString(), ${n})`);
    const ad = (letter, endDate, daysLeft) => alertRow(letter, 'ad_ending', 'ads', 'a1', { adId: 'a1', endDate, daysLeft });
    f.on('GET', '/api/office-alerts?', () => listAnswer([
      ad('a', day(-1), 0),   // raised by yesterday's check ("ends today" then); no check has run since
      ad('b', day(0), 1),    // raised yesterday ("ends tomorrow" then): it ends today
      ad('c', day(1), 1),
      ad('d', day(3), 3),
      ad('e', 'soon', 2)     // an end date that cannot be read: the server's own figure
    ]));
    f.draw();
    await settle();
    const line = letter => text(f.row(letter));
    assert.ok(!line('a').includes('ends today') && line('a').includes('The ad "Ramadan offer" was about to end.') && line('a').includes(`End date: ${f.sandbox.fmtDay(day(-1))}`), line('a'));
    assert.ok(line('b').includes('The ad "Ramadan offer" ends today.') && !line('b').includes('tomorrow'), line('b'));
    assert.ok(line('c').includes('The ad "Ramadan offer" ends tomorrow.'), line('c'));
    assert.ok(line('d').includes('The ad "Ramadan offer" ends in 3 days.'), line('d'));
    assert.ok(line('e').includes('The ad "Ramadan offer" ends in 2 days.'), line('e'));
    assert.equal(count(f.html, 'data-alert-ack'), 5, 'each is still open and can be acknowledged');
    f.state.language = 'ar';
    f.draw();
    assert.ok(line('a').includes('كان يوشك على الانتهاء.') && !line('a').includes('ينتهي اليوم'), line('a'));
    assert.ok(line('b').includes('ينتهي اليوم.') && !line('b').includes('غداً'), line('b'));
    assert.ok(line('c').includes('ينتهي غداً.'), line('c'));
  });

  // ---- #112 -------------------------------------------------------------------------------------
  await check('#112 after a failed Show older, a pulse that saw a new alert still gets the first page read again', async () => {
    const f = await twoPages();
    f.older = () => { throw offline(); };
    f.sandbox.officeAlertsOlder();
    await settle();
    assert.ok(f.html.includes('data-office-alerts-problem="older"'), 'the failed older read is said');
    const n = f.firstReads().length;
    f.draw();
    assert.equal(f.firstReads().length, n, 'with nothing new, a draw asks nothing');
    // A new alert: the startup pulse counts 4, marks the list stale and redraws.
    f.first = () => listAnswer([stuck('n'), stuck('a'), stuck('b')], { nextBefore: 'c2', openCount: 4 });
    f.pulse = { openCount: 4 };
    await f.sandbox.officeAlertsPulse();
    await settle();
    assert.equal(f.firstReads().length, n + 1, 'the stale mark was ignored');
    assert.ok(f.html.includes(`data-alert-id="${ID('n')}"`) && tabCount(f.html) === '4', text(f.html).slice(0, 300));
  });

  await check('#112 after a failed Show older, a list five minutes old is read again on a draw', async () => {
    const f = await twoPages();
    f.older = () => { throw offline(); };
    f.sandbox.officeAlertsOlder();
    await settle();
    f.run('_officeAlertsList.loadedAt = Date.now() - 600000; _officeAlertsList.failedAt = Date.now() - 600000');
    const n = f.firstReads().length;
    f.draw();
    await settle();
    assert.equal(f.firstReads().length, n + 1, 'the five-minute re-read was off although no older page is open');
    assert.ok(!f.html.includes('data-office-alerts-problem'));
  });

  await check('#112 still: Try again after a failed Show older asks for the older page', async () => {
    const f = await twoPages();
    f.older = () => { throw offline(); };
    f.sandbox.officeAlertsOlder();
    await settle();
    f.older = () => listAnswer([stuck('c')], { openCount: 3 });
    const older = f.olderReads().length;
    f.sandbox.officeAlertsRetry();
    await settle();
    assert.equal(f.olderReads().length, older + 1);
    assert.equal(count(f.html, '<li data-alert-id='), 3);
  });

  // ---- #113 -------------------------------------------------------------------------------------
  await check('#113 a pulse during Show older: the older answer does not clear the stale mark, the first page is read again', async () => {
    const f = await twoPages();
    const olderGate = deferred();
    f.older = () => olderGate.promise;
    f.sandbox.officeAlertsOlder();
    // While it is on its way the server raises an alert, and the startup pulse counts 4.
    f.first = () => listAnswer([stuck('n'), stuck('a'), stuck('b')], { nextBefore: 'c2', openCount: 4 });
    f.pulse = { openCount: 4 };
    await f.sandbox.officeAlertsPulse();
    assert.equal(f.list().stale, true, 'the pulse marked the list stale');
    const n = f.firstReads().length;
    olderGate.resolve(listAnswer([stuck('c')], { openCount: 4 }));
    await settle();
    assert.equal(f.firstReads().length, n + 1, 'the older answer cleared the stale mark');
    assert.ok(f.html.includes(`data-alert-id="${ID('n')}"`) && tabCount(f.html) === '4', 'the new alert is on screen under Open (4)');
  });

  await check('#113 an older page counted after a new alert: its count does not pass for the list\'s own, the first page is read again', async () => {
    const f = await twoPages();
    // An alert is raised before Show older is pressed, and no pulse ran since.
    f.first = () => listAnswer([stuck('n'), stuck('a'), stuck('b')], { nextBefore: 'c2', openCount: 4 });
    f.older = () => listAnswer([stuck('c')], { openCount: 4 });
    f.pulse = { openCount: 4 };
    const n = f.firstReads().length;
    f.sandbox.officeAlertsOlder();
    await settle();
    assert.equal(f.firstReads().length, n + 1, 'the first page was not read again');
    assert.ok(f.html.includes(`data-alert-id="${ID('n')}"`), `the new alert is missing under Open (${tabCount(f.html)})`);
  });

  await check('#113 a 409 during Show older: "The list was read again." is true', async () => {
    const f = await twoPages();
    const olderGate = deferred();
    f.older = () => olderGate.promise;
    f.sandbox.officeAlertsOlder();
    f.on('POST', '/api/office-alerts/', () => { throw httpError(409, 'The alert changed. Reload and try again.'); });
    await f.sandbox.officeAlertsAck(ID('a'));
    assert.ok(f.notes.length === 1 && f.notes[0].body.includes('The list was read again.'));
    const n = f.firstReads().length;
    olderGate.resolve(listAnswer([stuck('c')], { openCount: 3 }));
    await settle();
    assert.equal(f.firstReads().length, n + 1, 'nothing was read again');
  });

  await check('#112/#113 a re-read asked for during Show older still happens when that older page fails', async () => {
    const f = await twoPages();
    const olderGate = deferred();
    f.older = () => olderGate.promise;
    f.sandbox.officeAlertsOlder();
    // "Check now", a 409 or a settings save while the older page is on its way.
    f.sandbox.officeAlertsReadAgain();
    f.first = () => listAnswer([stuck('n'), stuck('a'), stuck('b')], { nextBefore: 'c2', openCount: 3 });
    const n = f.firstReads().length;
    olderGate.reject(offline());
    await settle();
    assert.equal(f.firstReads().length, n + 1, 'the re-read was lost with the failed older page');
    assert.ok(f.html.includes(`data-alert-id="${ID('n')}"`) && !f.html.includes('data-office-alerts-problem'), text(f.html).slice(0, 300));
  });

  await check('#113 still: an older page with the same count stays under the first one and asks nothing more', async () => {
    const f = await twoPages();
    const n = f.firstReads().length;
    f.sandbox.officeAlertsOlder();
    await settle();
    assert.equal(count(f.html, '<li data-alert-id='), 3);
    assert.equal(f.list().older, true);
    assert.equal(f.list().stale, false);
    f.draw();
    await settle();
    assert.equal(f.firstReads().length, n, 'no first-page read');
    assert.equal(f.pulses().length, 0, 'no pulse asked');
  });

  // ---- #116 -------------------------------------------------------------------------------------
  await check('#116 while the settings are read again, an edit keeps Save off (a press there did nothing)', async () => {
    const f = fixture();
    f.on('GET', '/api/office-alerts?', () => listAnswer([]));
    f.draw();
    await settle();
    assert.equal(f.settings().loaded, true);
    // The two elements officeAlertsSettingsTouched sets without a redraw.
    const save = { disabled: true };
    const hint = { classList: { toggle() {} } };
    f.sandbox.document.getElementById = id => (id === 'office-alerts-save' ? save : id === 'office-alerts-unsaved' ? hint : null);
    f.sandbox.officeAlertsSetField('deliveryStuckHours', '72');
    assert.equal(save.disabled, false, 'a change turns Save on');
    // Another Admin saved meanwhile: 409, and the latest settings are read again (slowly).
    const slow = deferred();
    f.on('GET', '/api/office-alerts/settings', () => slow.promise);
    f.on('PUT', '/api/office-alerts/settings', () => { throw httpError(409, 'The alert settings changed; read them again'); });
    await f.sandbox.officeAlertsSaveSettings();
    await settle();
    assert.equal(f.settings().reading, true, 'the settings are being read again');
    assert.ok(/id="office-alerts-save"[^>]* disabled/.test(f.html), 'the drawn Save is off');
    f.sandbox.officeAlertsSetField('adEndingDays', '3');
    assert.equal(save.disabled, true, 'an edit during the read switched Save on, and a press would do nothing');
    const puts = f.calls.filter(call => call.method === 'PUT').length;
    await f.sandbox.officeAlertsSaveSettings();
    assert.equal(f.calls.filter(call => call.method === 'PUT').length, puts, 'nothing is sent during the read');
    slow.resolve(settingsAnswer(9));
    await settle();
    assert.equal(f.settings().reading, false);
    assert.ok(/id="office-alerts-save"[^>]* class="management-button is-primary">Save settings/.test(f.html), 'after the read Save is on, the changes kept');
    f.sandbox.officeAlertsSetField('adEndingDays', '4');
    assert.equal(save.disabled, false, 'and an edit then keeps it on');
  });

  if (failed) {
    console.log(`\n${failed} check(s) failed`);
    process.exit(1);
  }
  console.log('\nall checks passed');
})().catch(error => { console.error(error); process.exit(1); });
