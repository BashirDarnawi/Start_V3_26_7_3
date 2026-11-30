#!/usr/bin/env node
/**
 * Bughunt regression (u6-users-permissions-io): permission export/import and legacy role case.
 *
 * #1 exportUserPermissions wrote the raw stored map and importUserPermissions sent the file's map
 *    unfiltered. A legacy user whose row still holds a retired name (settings.backup) exported a file
 *    the server refuses with 400 "Unknown permission: settings.backup", yet the import toasted
 *    "Imported" before the server answered. A non-admin manager was refused locally instead
 *    ("Cannot grant ... settings.backup") although no box offers that name.
 * #2 Edit User compared the role case-sensitively: a stored 'delivery' shows as Delivery, so Save sent
 *    role 'Delivery'. The server counts that as a role change (exact compare) and needs
 *    users.changeRole plus the takeover guard: a delegated manager editing only the name got 403.
 *
 * Drives the real functions from the authoritative src/ fragments.
 * Run: node scripts/bughunt/users-permissions-io.test.js
 */
'use strict';
const loadBrowserSource = require('../helpers/load-browser-source.js');

const plain = value => JSON.parse(JSON.stringify(value));
const ADMIN = { id: 'admin', name: 'Owner', email: 'owner@example.com', role: 'Admin', permissions: {} };
const LEGACY_MAP = { settings: ['view', 'backup'], ads: ['view', 'add'] };

let failed = 0;
async function check(name, fn) {
  try {
    await fn();
    console.log(`  PASS  ${name}`);
  } catch (error) {
    failed++;
    console.log(`  FAIL  ${name}\n        ${error.message}`);
  }
}
function assert(condition, message) {
  if (!condition) throw new Error(message);
}
const settle = () => new Promise(resolve => setImmediate(resolve));

// The server's normalize_permissions: any unknown module/name is a 400 for the whole map.
function serverRefusal(f, permissions) {
  for (const [module, list] of Object.entries(permissions || {})) {
    for (const action of list) {
      if (!f.sandbox.isKnownPermission(module, action)) return `Unknown permission: ${module}.${action}`;
    }
  }
  return '';
}

function permissionsFixture(currentUser = ADMIN, { serverAnswers } = {}) {
  const f = loadBrowserSource();
  const pickers = [], readers = [], notices = [], sent = [], downloads = [];
  f.state.serverMode = true;
  f.state.currentUser = plain(currentUser);
  f.state.users = [f.state.currentUser, { id: 'legacy', name: 'Legacy Clerk', email: 'clerk@example.com', role: 'Employee', permissions: plain(LEGACY_MAP) }];
  f.sandbox.isServerModeEnabled = () => true;
  f.sandbox.document.createElement = () => { const input = { click() {} }; pickers.push(input); return input; };
  f.sandbox.FileReader = function () { readers.push(this); this.readAsText = () => {}; };
  f.sandbox.showNotification = (...args) => notices.push(args);
  f.sandbox.markCollectionDirty = () => {};
  f.sandbox.flushDirtyCollections = async () => {};
  f.sandbox.addAuditLog = () => {};
  f.sandbox.refreshPermissionsModalUi = () => {};
  f.sandbox.downloadFile = (content, name) => { downloads.push({ content, name }); return true; };
  // The PATCH as the server answers it: a refused map toasts the error and resolves false.
  f.sandbox.scheduleServerUserUpdate = (uid, updates) => {
    sent.push(plain(updates));
    const refusal = serverAnswers === 'refuse' ? 'Forbidden' : serverRefusal(f, updates.permissions);
    if (refusal) { notices.push(['Server Error', `Failed to save user changes: ${refusal}`, 'error']); return Promise.resolve(false); }
    return Promise.resolve(true);
  };
  const importFile = async (value) => {
    f.sandbox.importUserPermissions('legacy');
    pickers.at(-1).onchange({ target: { files: [{ size: 100 }] } });
    readers.at(-1).onload({ target: { result: typeof value === 'string' ? value : JSON.stringify(value) } });
    await settle();
  };
  const toasts = kind => notices.filter(n => n[2] === kind).map(n => `${n[0]}: ${n[1]}`);
  return { ...f, pickers, readers, notices, sent, downloads, importFile, toasts };
}

// --- Edit User form helpers (render the real form, submit it with the value a browser holds) ---
function makeElement() {
  const el = {
    id: '', className: '', value: '', style: {}, dataset: {},
    classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
    appendChild() {}, remove() {}, setAttribute() {}, getAttribute() { return null; },
    addEventListener() {}, removeEventListener() {}, focus() {}, contains() { return false; },
    querySelector() { return null; }, querySelectorAll() { return []; }
  };
  let html = '';
  Object.defineProperty(el, 'innerHTML', { get: () => html, set: v => { html = String(v); } });
  Object.defineProperty(el, 'textContent', { get: () => html.replace(/<[^>]*>/g, ''), set: v => { html = String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); } });
  return el;
}

function chosenRole(html) {
  const start = html.indexOf('<select id="user-role"');
  const body = html.slice(start, html.indexOf('</select>', start));
  const options = [...body.matchAll(/<option\b([^>]*)>/g)].map(m => {
    const bare = m[1].replace(/"[^"]*"/g, '""');
    return { value: (m[1].match(/\bvalue="([^"]*)"/) || [])[1], selected: /\bselected\b/.test(bare), disabled: /\bdisabled\b/.test(bare) };
  });
  const marked = options.filter(o => o.selected);
  return marked.length ? marked.at(-1).value : (options.find(o => !o.disabled) || {}).value;
}

async function editAndSave(editor, target, { role } = {}) {
  const f = loadBrowserSource();
  f.sandbox.updateUrlParams = () => {};
  f.state.serverMode = true;
  f.state.currentUser = plain(editor);
  f.state.users = [f.state.currentUser, plain(target)];
  const created = [];
  const originalCreate = f.sandbox.document.createElement;
  f.sandbox.document.createElement = () => { const el = makeElement(); created.push(el); return el; };
  try { f.sandbox.editUser(target.id); } finally { f.sandbox.document.createElement = originalCreate; }
  const modal = created.find(el => el.id === 'app-modal');
  if (!modal) throw new Error('the user form did not render');
  const shown = chosenRole(modal.innerHTML);
  const fields = { 'user-name': `${target.name} Renamed`, 'user-email': target.email, 'user-password': '', 'user-role': role || shown };
  const elements = {};
  for (const [id, value] of Object.entries(fields)) { const el = makeElement(); el.id = id; el.value = value; elements[id] = el; }
  const updated = [], notices = [];
  f.sandbox.document.getElementById = id => elements[id] || null;
  f.sandbox.apiUpdateUser = async (id, payload) => { updated.push(plain(payload)); return { id, ...plain(payload) }; };
  f.sandbox.showNotification = (...args) => notices.push(args);
  f.sandbox.closeModal = () => {};
  f.sandbox.markCollectionDirty = () => {};
  await f.sandbox.handleModalSubmit();
  return { shown, updated, notices };
}

(async () => {
  console.log('\n=== #1 Permission export/import with a retired name on the stored row ===');

  await check('export writes only names a box offers (no settings.backup)', async () => {
    const f = permissionsFixture();
    f.sandbox.exportUserPermissions('legacy');
    assert(f.downloads.length === 1, `downloads: ${f.downloads.length}`);
    const file = JSON.parse(f.downloads[0].content);
    assert(JSON.stringify(file.permissions) === JSON.stringify({ settings: ['view'], ads: ['view', 'add'] }), `exported permissions: ${JSON.stringify(file.permissions)}`);
  });

  await check('importing an old file holding settings.backup sends a map the server accepts, then says Imported', async () => {
    const f = permissionsFixture();
    await f.importFile({ userId: 'legacy', permissions: LEGACY_MAP });
    assert(f.sent.length === 1, `PATCHes: ${f.sent.length}`);
    assert(!serverRefusal(f, f.sent[0].permissions), `sent ${JSON.stringify(f.sent[0].permissions)}: server answers 400 (${serverRefusal(f, f.sent[0].permissions)})`);
    assert(f.toasts('error').length === 0, `errors: ${JSON.stringify(f.toasts('error'))}`);
    assert(f.toasts('success').some(t => t.startsWith('Imported')), `success toasts: ${JSON.stringify(f.toasts('success'))}`);
    assert(JSON.stringify(f.state.users[1].permissions) === JSON.stringify({ settings: ['view'], ads: ['view', 'add'] }), `stored: ${JSON.stringify(f.state.users[1].permissions)}`);
  });

  await check('a server refusal of the import never also shows "Imported"', async () => {
    const f = permissionsFixture(ADMIN, { serverAnswers: 'refuse' });
    await f.importFile({ permissions: { ads: ['view'] } });
    assert(f.toasts('error').length === 1, `errors: ${JSON.stringify(f.toasts('error'))}`);
    assert(!f.toasts('success').some(t => t.startsWith('Imported')), `false success: ${JSON.stringify(f.toasts('success'))}`);
  });

  await check('a non-admin manager holding every offered name imports the old file (not refused for settings.backup)', async () => {
    const manager = { id: 'mgr', name: 'Mona', email: 'mona@example.com', role: 'Employee', permissions: { users: ['view', 'managePermissions'], settings: ['view'], ads: ['view', 'add'] } };
    const f = permissionsFixture(manager);
    await f.importFile({ permissions: LEGACY_MAP });
    assert(f.toasts('error').length === 0, `errors: ${JSON.stringify(f.toasts('error'))}`);
    assert(f.sent.length === 1 && !serverRefusal(f, f.sent[0].permissions), `sent: ${JSON.stringify(f.sent)}`);
  });

  await check('a file whose permissions is not an object changes nothing and says the file is invalid', async () => {
    const f = permissionsFixture();
    await f.importFile({ permissions: 'everything' });
    assert(f.sent.length === 0, `PATCH sent: ${JSON.stringify(f.sent)}`);
    assert(JSON.stringify(f.state.users[1].permissions) === JSON.stringify(LEGACY_MAP), `stored map changed: ${JSON.stringify(f.state.users[1].permissions)}`);
    assert(f.toasts('error').some(t => /Invalid permissions file/.test(t)), `errors: ${JSON.stringify(f.toasts('error'))}`);
  });

  await check('a normal file still imports as before', async () => {
    const f = permissionsFixture();
    await f.importFile({ permissions: { receipts: ['view'], ads: ['viewOwn'] } });
    assert(f.sent.length === 1 && JSON.stringify(f.sent[0].permissions) === JSON.stringify({ receipts: ['view'], ads: ['viewOwn'] }), `sent: ${JSON.stringify(f.sent)}`);
    assert(f.toasts('success').some(t => t.startsWith('Imported')), `success toasts: ${JSON.stringify(f.toasts('success'))}`);
  });

  console.log('\n=== #2 Edit User: a stored role in another letter case is no role change ===');

  const driver = { id: 'drv', name: 'Driver', email: 'driver@example.com', role: 'delivery', permissions: { deliveries: ['viewOwn', 'accept', 'complete', 'markCollected'] } };
  // The server's test is exact: requested_role != existing role means users.changeRole and the takeover guard.
  const sendsRoleChange = (payload, stored) => 'role' in payload && payload.role !== stored;

  await check('a users.edit + users.changeRole manager renaming a stored "delivery" driver sends no role change', async () => {
    const manager = { id: 'mgr', name: 'Mona', email: 'mona@example.com', role: 'Employee', permissions: { users: ['view', 'edit', 'changeRole'] } };
    const { shown, updated, notices } = await editAndSave(manager, driver);
    assert(shown === 'Delivery', `the form shows "${shown}"`);
    assert(updated.length === 1, `PATCHes: ${updated.length} (${JSON.stringify(notices)})`);
    assert(!sendsRoleChange(updated[0], driver.role), `PATCH ${JSON.stringify(updated[0])}: the server answers 403 (role change on a driver holding grants the manager lacks)`);
    assert(!('permissions' in updated[0]), `permissions rewritten: ${JSON.stringify(updated[0].permissions)}`);
  });

  await check('an Admin saving a stored "admin" account sends neither a role change nor an empty permission map', async () => {
    const legacyAdmin = { id: 'adm2', name: 'Second', email: 'second@example.com', role: 'admin', permissions: {} };
    const { updated } = await editAndSave(ADMIN, legacyAdmin);
    assert(updated.length === 1 && !sendsRoleChange(updated[0], legacyAdmin.role) && !('permissions' in updated[0]), `PATCH ${JSON.stringify(updated[0])}`);
  });

  await check('a real role change (delivery -> Employee) is still sent with the role the form opened on', async () => {
    const { updated } = await editAndSave(ADMIN, driver, { role: 'Employee' });
    assert(updated.length === 1 && updated[0].role === 'Employee' && updated[0].expectedRole === 'delivery', `PATCH ${JSON.stringify(updated[0])}`);
  });

  console.log(failed ? `\n${failed} check(s) FAILED` : '\nAll checks passed');
  process.exit(failed ? 1 : 0);
})().catch(error => {
  console.error(error);
  process.exit(1);
});
