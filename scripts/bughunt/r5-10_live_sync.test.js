#!/usr/bin/env node
/**
 * Bug hunt round 5, src/10-live-sync.js.
 *
 * #17 Narrowed access kept the Alerts list that was read with the old access. When live sync saw that
 *     an account lost access (an Admin demoted to Employee, a removed permission or scope),
 *     reloadServerDataForAccessChange closed the sensitive UI and purged the collections, but never the
 *     office-alerts list or the Admin's settings card (src/12h-office-alerts.js). Acknowledged Admin-only
 *     rows do not count as open, so the open count often stays the same: officeAlertsPulse then marks
 *     nothing stale, officeAlertsKeepSession compares only the user id, and with older pages open the
 *     5-minute re-read never fires. So the Employee kept seeing the full refund amount and the
 *     "changed from Paid back to Not Paid" event that the server no longer lists to them, and a list
 *     read sent as Admin could still land after the change. closeSensitiveAuthenticatedUi (sign-out,
 *     session expiry, narrowed access) now also calls officeAlertsReset(): the next draw reads the list
 *     again with the new access, and an answer to the old list is dropped.
 *
 * Loads the authoritative src/ files (the main manifest, then the lazy 12e and 12h on top), never the
 * generated bundles. The server is a stubbed apiJson that applies server/office_alerts.py visible_kinds.
 *
 * Run: node scripts/bughunt/r5-10_live_sync.test.js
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
const deferred = () => { const d = {}; d.promise = new Promise(resolve => { d.resolve = resolve; }); return d; };

const NOW = Date.now();
const HOUR = 3600000;
const ID = letter => `oal_${letter.repeat(40)}`;
const alertRow = (letter, kind, relatedType, relatedId, details, more = {}) => ({
  id: ID(letter), kind, relatedType, relatedId, details, firstAt: NOW - 5 * HOUR, lastAt: NOW - HOUR,
  resolvedAt: null, acknowledgedAt: null, acknowledgedBy: null, version: 1, ...more
});
const acked = { acknowledgedAt: NOW - HOUR, acknowledgedBy: 'u1', version: 2 };
// One open delivery_stuck (counted for both roles) and the two Admin-only kinds, already acknowledged,
// so the open count is 1 before and after the demotion. The second one is on the older page.
const FIRST = [
  alertRow('a', 'delivery_stuck', 'receipts', 'r1', { receiptId: 'r1', hours: 50 }),
  alertRow('d', 'ad_refund_large', 'ads', 'a2', { adId: 'a2', refundAmountUSD: 500, refundType: 'Full' }, acked)
];
const OLDER = [alertRow('e', 'receipt_unsettled', 'receipts', 'r1', { receiptId: 'r1', byUserId: 'emp1' }, acked)];
const SETTINGS = {
  settings: { enabled: true, kinds: { delivery_stuck: true, ad_refund_large: true, receipt_unsettled: true }, deliveryStuckHours: 48, refundLargeUSD: 100, checkEveryMinutes: 15 },
  version: 3, channelConfigured: false
};
const ADMIN = { id: 'u1', name: 'Manager', role: 'Admin', permissions: {} };
// Still opens the Alerts screen (receipts.view); the server now lists delivery_stuck only to it.
const DEMOTED = { id: 'u1', name: 'Manager', role: 'Employee', permissions: { receipts: ['view'], deliveries: ['assign'] } };
const isOpen = a => !a.acknowledgedAt && !a.resolvedAt;

function fixture({ bundle = true, user = ADMIN } = {}) {
  const f = loadBrowserSource();
  f.run("Security.escapeHtml = s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\"/g, '&quot;').replace(/'/g, '&#39;')");
  if (bundle) { f.run(src('12e-tracking-core.js')); f.run(src('12h-office-alerts.js')); }
  f.sandbox.console.warn = () => {};
  f.sandbox.isServerModeEnabled = () => true;
  f.sandbox.window.__albayanInitSettled = true;
  f.sandbox.navigateTo = () => {};
  f.sandbox.serverLoadAllData = async () => ({ failed: [], forbidden: [] });
  f.state.currentView = 'alerts';
  f.state.currentUser = JSON.parse(JSON.stringify(user));
  f.state.users = [f.state.currentUser, { id: 'emp1', name: 'Sara', role: 'Employee', permissions: {} }];
  f.state.receipts = [{ id: 'r1', customerId: 'c1', finalReceiptNo: 'S120', status: 'Not Paid', createdBy: 'u1' }];
  f.state.ads = [{ id: 'a2', customerId: 'c1', metaAdName: 'Winter sale', createdBy: 'u1' }];
  // The server answers every read as the account is NOW (visible_kinds: Admin all, this Employee
  // delivery_stuck only). f.hold, when set, holds the next list answer until it is resolved.
  const visible = rows => (String(f.state.currentUser?.role).toLowerCase() === 'admin' ? rows : rows.filter(a => a.kind === 'delivery_stuck'));
  f.lists = [];
  f.hold = null;
  f.sandbox.apiJson = pathname => {
    const openCount = visible(FIRST.concat(OLDER)).filter(isOpen).length;
    if (pathname === '/api/office-alerts/pulse') return Promise.resolve({ openCount });
    if (pathname.startsWith('/api/office-alerts/settings')) return Promise.resolve(JSON.parse(JSON.stringify(SETTINGS)));
    if (pathname.startsWith('/api/office-alerts?')) {
      const all = pathname.includes('status=all');
      const older = pathname.includes('&before=');
      f.lists.push({ all, older, role: f.state.currentUser.role });
      const answer = { alerts: visible(older ? OLDER : FIRST).filter(a => all || isOpen(a)), nextBefore: older ? null : 'c1', openCount, channelConfigured: false, lastCheckAt: NOW - 60000, enabled: true };
      const gate = f.hold;
      f.hold = null;
      return gate ? gate.promise.then(() => answer) : Promise.resolve(answer);
    }
    return Promise.reject(new Error(`unexpected ${pathname}`));
  };
  f.html = '';
  let renders = 0;
  f.sandbox.render = () => {
    renders += 1;
    if (renders > 200) throw new Error('the screen kept redrawing itself');
    if (f.state.currentView === 'alerts') f.html = f.sandbox.renderOfficeAlertsView();
  };
  f.draw = () => { f.html = f.sandbox.renderOfficeAlertsView(); return f.html; };
  f.kinds = () => [...f.html.matchAll(/data-alert-kind="([^"]+)"/g)].map(m => m[1]);
  // What a live-sync users refresh does (10-live-sync.js, serverLiveSyncOnce): the pulse first, then
  // refreshCurrentUserPermissions takes the new access from /me, then reloadServerDataForAccessChange,
  // then a redraw.
  f.accessChange = async next => {
    const before = f.run('Security.sanitizeObject(state.currentUser || {})');
    f.state.currentUser = JSON.parse(JSON.stringify(next));
    f.state.users[0] = f.state.currentUser;
    const result = await f.sandbox.reloadServerDataForAccessChange(before, () => false);
    f.sandbox.render();
    await settle();
    return result;
  };
  return f;
}

(async () => {
  await check('#17 an Admin demoted to Employee stops seeing the Admin-only alerts the list read as Admin ("All", older pages open, the same open count)', async () => {
    const f = fixture();
    await f.sandbox.officeAlertsPulse();
    f.draw();
    await settle();
    f.sandbox.officeAlertsSetFilter('all');
    await settle();
    f.sandbox.officeAlertsOlder();
    await settle();
    assert.deepEqual(f.kinds(), ['delivery_stuck', 'ad_refund_large', 'receipt_unsettled'], 'as Admin the list holds both Admin-only rows');
    assert.ok(f.html.includes('full refund of') && f.html.includes('changed from Paid back to Not Paid'), 'as Admin the Admin-only sentences are drawn');
    assert.equal(f.run('_officeAlertsSettings.loaded'), true, 'as Admin the settings card was read');
    assert.equal(f.run('_officeAlertsList.older'), true, 'older pages are open, so the 5-minute re-read is off');
    const reads = f.lists.length;
    // The users refresh: the pulse finds the same count, so nothing is marked stale.
    await f.sandbox.officeAlertsPulse();
    assert.equal(f.run('_officeAlertsList.stale'), false, 'the pulse (same count) marked nothing stale');
    await f.accessChange(DEMOTED);
    assert.equal(f.run('isCurrentUserAdmin()'), false);
    assert.equal(f.run("shellCanOpen('alerts')"), true, 'the demoted account still opens the Alerts screen');
    assert.ok(f.lists.length > reads, `the list was read again with the new access (reads ${reads} -> ${f.lists.length})`);
    assert.equal(f.lists[f.lists.length - 1].role, 'Employee');
    assert.ok(!f.html.includes('data-alert-kind="ad_refund_large"') && !f.html.includes('data-alert-kind="receipt_unsettled"'),
      `an Admin-only row is still drawn: ${f.kinds().join(', ')}`);
    assert.ok(!f.html.includes('full refund of') && !f.html.includes('changed from Paid back to Not Paid'), 'the Admin-only sentences are gone');
    assert.deepEqual(f.kinds(), ['delivery_stuck'], 'the list shows what the server lists to the account now');
    assert.equal(f.run('_officeAlertsSettings.loaded'), false, 'the settings read as Admin are forgotten');
    assert.equal(f.run('_officeAlertsSettings.server'), null);
  });

  await check('#17 a list read sent as Admin and answered after the demotion is dropped, and the list is read again with the new access', async () => {
    const f = fixture();
    await f.sandbox.officeAlertsPulse();
    f.draw();
    await settle();
    const slow = deferred();
    f.hold = slow;
    f.sandbox.officeAlertsSetFilter('all');   // asked as Admin; the answer is on its way
    assert.equal(f.lists[f.lists.length - 1].role, 'Admin');
    await f.accessChange(DEMOTED);
    slow.resolve();
    await settle();
    f.sandbox.render();
    await settle();
    const rows = f.run('_officeAlertsList.rows.map(row => row.kind)');
    assert.deepEqual(Array.from(rows), ['delivery_stuck'], `the list kept: ${Array.from(rows).join(', ')}`);
    assert.ok(!f.html.includes('data-alert-kind="ad_refund_large"'), `an Admin-only row is drawn: ${f.kinds().join(', ')}`);
    assert.equal(f.lists[f.lists.length - 1].role, 'Employee', 'the last read was made with the new access');
  });

  await check('#17 still: a pure grant keeps the alerts list on screen and asks nothing more', async () => {
    const f = fixture({ user: DEMOTED });
    await f.sandbox.officeAlertsPulse();
    f.draw();
    await settle();
    const list = f.run('_officeAlertsList');
    const reads = f.lists.length;
    assert.deepEqual(f.kinds(), ['delivery_stuck']);
    await f.accessChange({ ...DEMOTED, permissions: { receipts: ['view', 'edit'], deliveries: ['assign'] } });
    assert.equal(f.run('_officeAlertsList') === list, true, 'the grant replaced the list');
    assert.equal(f.lists.length, reads, 'the grant read the list again');
    assert.deepEqual(f.kinds(), ['delivery_stuck']);
  });

  await check('#17 still: without the admin-tools bundle a narrowing runs to the end (the reset is skipped quietly)', async () => {
    const f = fixture({ bundle: false });
    assert.equal(f.run('typeof officeAlertsReset'), 'undefined');
    f.state.activeModal = 'receipt';
    f.state.modalData = { id: 'r1' };
    const before = f.run('Security.sanitizeObject(state.currentUser || {})');
    f.state.currentUser = JSON.parse(JSON.stringify(DEMOTED));
    const result = await f.sandbox.reloadServerDataForAccessChange(before, () => false);
    assert.deepEqual(JSON.parse(JSON.stringify(result)), { failed: [], forbidden: [] }, 'the reload ran');
    assert.equal(f.state.activeModal, null, 'the sensitive UI was still closed');
  });

  console.log(failed ? `\n${failed} check(s) failed` : '\nall checks passed');
  process.exit(failed ? 1 : 0);
})().catch(error => { console.error(error); process.exit(2); });
