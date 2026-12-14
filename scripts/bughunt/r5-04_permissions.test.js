#!/usr/bin/env node
/**
 * Bug hunt round 5, src/04-permissions.js.
 *
 * #7 Nobody signed in counted as the internal 'system' account. hasPermission() opened with
 *    `if (!userId || userId === 'system') return true;`, and currentUserHasPermission() passes
 *    state.currentUser?.id, so with no session every check passed: can(), canManageUsersAction(),
 *    canActOnRecord(), canOpenWorkspaceView() and the get*VisibleToCurrentUser() helpers granted
 *    everything. In local mode the collections are in memory on the login screen, so Ctrl/Cmd+K there
 *    listed customers with their phone numbers, receipts, pages and ads, offered "Add new customer",
 *    and a ?modal= history entry reopened a customer form over the login screen. A missing id now has
 *    no permission; the 'system' id, admins and every signed-in permission keep working as before.
 *
 * Loads the authoritative src/ files (the main manifest), never the generated bundles.
 *
 * Run: node scripts/bughunt/r5-04_permissions.test.js
 */
'use strict';
const assert = require('node:assert/strict');
const loadBrowserSource = require('../helpers/load-browser-source.js');

let failed = 0;
function check(name, fn) {
  try {
    fn();
    console.log(`ok - ${name}`);
  } catch (error) {
    failed += 1;
    console.log(`not ok - ${name}\n  ${String(error && error.message || error).split('\n').join('\n  ')}`);
  }
}

// Values made in the sandbox realm carry its prototypes; compare them as plain JSON.
const plain = value => JSON.parse(JSON.stringify(value));

const ADMIN = { id: 'admin', name: 'Owner', role: 'Admin', permissions: {} };
const EMP = { id: 'emp1', name: 'Staff', role: 'Employee', permissions: { customers: ['viewOwn', 'add'] } };

// A local-mode device with its workspace in memory, as on the login screen after startup or sign-out.
function fixture(currentUser) {
  const fx = loadBrowserSource();
  const { sandbox, state } = fx;
  state.serverMode = false;
  state.users = [ADMIN, EMP].map(u => ({ ...u, permissions: { ...u.permissions } }));
  state.currentUser = currentUser ? state.users.find(u => u.id === currentUser.id) : null;
  state.customers = [
    { id: 'c1', name: 'Ahmed Salem', phone: '0912345678', phones: ['0912345678'], createdBy: 'emp1' },
    { id: 'c2', name: 'Ahmad Other', phone: '0923456789', createdBy: 'admin' }
  ];
  state.receipts = [{ id: 'r1', recordType: 'receipt', customerId: 'c1', finalReceiptNo: 'R-1001', status: 'Paid', createdBy: 'emp1' }];
  state.pages = [{ id: 'p1', name: 'Ahlan Page', createdBy: 'emp1' }];
  state.ads = [{ id: 'a1', customerId: 'c1', pageId: 'p1', serialNumber: 'AD-1', createdBy: 'emp1', creatorId: 'emp1' }];
  state.logs = [{ id: 'l1', userId: 'admin', action: 'create', date: new Date().toISOString() }];
  const notes = [];
  sandbox.showNotification = (title, message) => notes.push(`${title}: ${message}`);
  return { ...fx, notes };
}

// ---- #7: nobody signed in has no permission ----
{
  const { run, state, notes, sandbox } = fixture(null);

  check('#7 hasPermission refuses a missing user id (undefined, null, empty)', () => {
    assert.deepEqual(
      [run("hasPermission(undefined, 'customers', 'view')"), run("hasPermission(null, 'customers', 'view')"), run("hasPermission('', 'customers', 'view')")],
      [false, false, false]);
  });

  check('#7 signed out: can, currentUserHasPermission, canManageUsersAction, canActOnRecord and canOpenWorkspaceView refuse', () => {
    assert.deepEqual({
      view: run("currentUserHasPermission('customers', 'view')"),
      contacts: run("can('customers', 'viewContacts')"),
      add: run("can('customers', 'add')"),
      users: run("canManageUsersAction('add')"),
      // a record without a creator also matches `undefined === state.currentUser?.id` on the "own" path
      record: run("canActOnRecord('customers', 'edit', undefined)"),
      screen: run("canOpenWorkspaceView('customers')")
    }, { view: false, contacts: false, add: false, users: false, record: false, screen: false });
  });

  check('#7 signed out: the visible-record helpers and the audit trail return nothing', () => {
    assert.deepEqual({
      customers: run('getCustomersVisibleToCurrentUser().length'),
      receipts: run('getReceiptsVisibleToCurrentUser().length'),
      ads: run('getAdsVisibleToCurrentUser().length'),
      pages: run('getPagesVisibleToCurrentUser().length'),
      logs: run('getVisibleAuditLogs().length')
    }, { customers: 0, receipts: 0, ads: 0, pages: 0, logs: 0 });
  });

  check('#7 signed out: the Ctrl/Cmd+K palette finds no customer, phone, receipt, page or ad', () => {
    const found = run("buildCommandPaletteCommands('ah')").map(c => `${c.label} | ${c.description || ''}`);
    assert.ok(!found.some(row => /Ahmed|Ahmad|Ahlan|0912345678|R-1001|AD-1/.test(row)), JSON.stringify(found));
    assert.ok(!run("buildCommandPaletteCommands('0912')").some(c => /Customer|Receipt/.test(String(c.description || ''))));
  });

  check('#7 signed out: the palette offers no "Add new" action, only appearance, language and log out', () => {
    assert.deepEqual(plain(run("buildCommandPaletteCommands('')").map(c => c.id)), ['dark-mode', 'language', 'logout']);
  });

  check('#7 signed out: Add customer and a restored ?modal=customer link open nothing', () => {
    // An opener that lets the form through gets as far as drawing it, so the assertions below decide.
    Object.assign(sandbox, { URLSearchParams, renderModal() {} });
    run('showCustomerModal()');
    assert.equal(state.activeModal, null, 'showCustomerModal opened the form');
    run("editCustomer('c1')");  // what restoreModalFromUrl calls for ?modal=customer&id=c1
    assert.equal(state.activeModal, null, 'editCustomer opened the customer form');
    assert.equal(state.modalData, null);
    assert.equal(notes.length, 2, JSON.stringify(notes));
    assert.ok(notes.every(note => note.startsWith('Access Denied')), JSON.stringify(notes));
  });
}

// ---- what keeps working ----
{
  const { run } = fixture(null);
  check("#7 the internal 'system' id still has every permission", () => {
    assert.equal(run("hasPermission('system', 'customers', 'delete')"), true);
  });
}
{
  const { run } = fixture(ADMIN);
  check('#7 a signed-in Admin still sees everything, the phone number included', () => {
    assert.equal(run("can('users', 'managePermissions')"), true);
    assert.equal(run('getCustomersVisibleToCurrentUser().length'), 2);
    const found = run("buildCommandPaletteCommands('ahmed')").map(c => `${c.label} | ${c.description || ''}`);
    assert.ok(found.includes('Ahmed Salem | Customer • 0912345678'), JSON.stringify(found));
    assert.ok(run("buildCommandPaletteCommands('')").some(c => c.id === 'add-customer'));
  });
}
{
  const { run, state } = fixture(EMP);
  check('#7 a signed-in employee keeps exactly their own permissions', () => {
    assert.deepEqual({
      add: run("currentUserHasPermission('customers', 'add')"),
      view: run("currentUserHasPermission('customers', 'view')"),
      contacts: run("can('customers', 'viewContacts')"),
      own: plain(run('getCustomersVisibleToCurrentUser().map(c => c.id)')),
      receipts: run('getReceiptsVisibleToCurrentUser().length')
    }, { add: true, view: false, contacts: false, own: ['c1'], receipts: 0 });
  });
  check('#7 a permission-less stub in state.users still falls back to the signed-in map', () => {
    state.users = [{ id: 'emp1', name: 'Staff', role: 'Employee' }];
    state.currentUser = { ...EMP, permissions: { ...EMP.permissions } };
    assert.equal(run("currentUserHasPermission('customers', 'add')"), true);
    assert.equal(run("hasPermission('emp1', 'customers', 'delete')"), false);
  });
}

if (failed) {
  console.log(`\n${failed} check(s) failed`);
  process.exit(1);
}
console.log('\nall checks passed');
