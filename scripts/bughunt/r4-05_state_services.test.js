#!/usr/bin/env node
// Bug hunt round 4, src/05-state-services.js: in local mode a member's own "Cancel subscription" (and the
// 30-day expiry) really removes access. The local purchase also wrote the service into the old
// user.subscriptions list; cancel could not strip it (updateRecord drops that field for non-admins), so the
// old entry kept the service open forever.
// Runs the authoritative src/ files through the shared loader, never the bundles.
'use strict';
const loadBrowserSource = require('../helpers/load-browser-source.js');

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

const DAY = 24 * 60 * 60 * 1000;
function row(id, over = {}) {
  return { id, userId: 'emp1', serviceId: 'clothes_system', status: 'active',
    startedAt: new Date(Date.now() - DAY).toISOString(), expiresAt: new Date(Date.now() + 29 * DAY).toISOString(),
    priceMinor: 1000, currency: 'USD', createdBy: 'emp1', _lastModified: 1, _deleted: false, ...over };
}

// A local-mode app signed in as a member; `separate` gives currentUser its own copy of the stored user.
function setup({ rows, legacy, separate = false }) {
  const fx = loadBrowserSource();
  const { sandbox, state, run } = fx;
  const stored = { id: 'emp1', name: 'Emp', role: 'Employee', permissions: {}, subscriptions: legacy.slice() };
  state.users = [{ id: 'admin', role: 'Admin', permissions: {} }, stored];
  state.currentUser = separate ? { ...stored, subscriptions: legacy.slice() } : stored;
  state.serviceSubscriptions = rows;
  let saves = 0;
  sandbox.saveState = () => { saves += 1; };
  sandbox.addAuditLog = () => {};
  return { fx, state, run, stored, saves: () => saves };
}

(async () => {
  // 1) Cancel by the member: the old list entry goes, and access goes with it.
  {
    const t = setup({ rows: [row('sub_1')], legacy: ['clothes_system', 'other_service'] });
    check('before cancel the member has access', t.run("hasSubscription('clothes_system')"), true);
    const result = await t.run("SUBSCRIPTIONS.cancel('emp1', 'clothes_system')");
    check('cancel succeeds', result, true);
    check('the ledger row is canceled', t.state.serviceSubscriptions[0].status, 'canceled');
    check('the old list no longer holds the canceled service, other entries stay', t.stored.subscriptions, ['other_service']);
    check('the change is saved', t.saves() > 0, true);
    check('after cancel the member has no access', t.run("hasSubscription('clothes_system')"), false);
    check('an unrelated old-list entry still grants access', t.run("hasSubscription('other_service')"), true);
  }

  // 2) The signed-in user object is a separate copy of the stored user: both are cleaned.
  {
    const t = setup({ rows: [row('sub_1')], legacy: ['clothes_system'], separate: true });
    await t.run("SUBSCRIPTIONS.cancel('emp1', 'clothes_system')");
    check('stored user cleaned', t.stored.subscriptions, []);
    check('signed-in copy cleaned', t.state.currentUser.subscriptions, []);
  }

  // 3) Expiry: the 30 days ran out, nobody pressed Cancel; the old entry must not keep the service open.
  {
    const t = setup({ rows: [row('sub_1', { expiresAt: new Date(Date.now() - DAY).toISOString() })], legacy: ['clothes_system'] });
    check('an expired ledger row ends access despite the old entry', t.run("hasSubscription('clothes_system')"), false);
  }

  // 4) Old records keep working: an old-list grant with no ledger row still opens the service.
  {
    const t = setup({ rows: [], legacy: ['clothes_system'] });
    check('old-list grant without a ledger row still grants access', t.run("hasSubscription('clothes_system')"), true);
    const other = setup({ rows: [row('sub_x', { userId: 'someone_else', status: 'canceled' })], legacy: ['clothes_system'] });
    check('another user\'s ledger row does not remove this user\'s old grant', other.run("hasSubscription('clothes_system')"), true);
    const deleted = setup({ rows: [row('sub_d', { status: 'canceled', _deleted: true })], legacy: ['clothes_system'] });
    check('a deleted ledger row does not remove the old grant', deleted.run("hasSubscription('clothes_system')"), true);
  }

  // 5) An active ledger row grants access with or without the old entry; an admin always has access.
  {
    const t = setup({ rows: [row('sub_1')], legacy: [] });
    check('active ledger row grants access', t.run("hasSubscription('clothes_system')"), true);
    t.state.currentUser = t.state.users[0];
    check('admin has access', t.run("hasSubscription('clothes_system')"), true);
  }

  if (failed) { console.log(`\n${failed} check(s) failed`); process.exit(1); }
  console.log('\nall checks passed');
})().catch(error => { console.error(error); process.exit(1); });
