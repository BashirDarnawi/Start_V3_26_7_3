#!/usr/bin/env node
/**
 * Bughunt regression (src-main-68#1): the New User form defaults the role to Employee.
 *
 * The role <select> marked no option `selected` for a new user. A browser then
 * picks the first option that is not disabled. USER_ROLES starts with 'Admin',
 * and only a non-admin editor gets that option disabled, so for an Admin the
 * form held 'Admin'. The role card still read "Employee", and Ads Studio's
 * "Customer login" still showed the "Ads Studio customer" access preset. But
 * Create User posted role 'Admin' with permissions {}: a full Admin account for
 * an outside customer, because presets apply only to Employee. Edit had the
 * same hole: a stored role in another case ('delivery') matched no option, so
 * an Admin's Save sent role 'Admin'.
 *
 * Drives the real openers (showUserModal, openAdsStudioCustomerAccount from the
 * lazy studio.js sources, editUser), the real renderModal and the real
 * handleModalSubmit from the authoritative src/ fragments. It applies the HTML
 * selectedness rule to the rendered <select> to find the value a browser would
 * submit, and presses Create/Save with exactly that value.
 *
 * Run: node scripts/bughunt/new-user-role-default.test.js
 */
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const loadBrowserSource = require('../helpers/load-browser-source.js');

const root = path.resolve(__dirname, '../..');
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'src/manifest.json'), 'utf8'));
const { sandbox, state, run } = loadBrowserSource();
// Ads Studio's "Customer login" button lives in the lazy studio.js bundle.
for (const file of manifest.lazy['studio.js']) {
  vm.runInContext(fs.readFileSync(path.join(root, 'src', file), 'utf8'), sandbox, { filename: `src/${file}` });
}
// URL bookkeeping is not under test (it needs URLSearchParams, which the VM lacks).
sandbox.updateUrlParams = () => {};

const ADMIN = { id: 'admin', name: 'Owner', email: 'owner@example.com', role: 'Admin', permissions: {} };
const TEMPLATES = run('PERMISSION_TEMPLATES');
const plain = value => JSON.parse(JSON.stringify(value));
const sameJson = (a, b) => JSON.stringify(plain(a)) === JSON.stringify(plain(b));

// Element stub that keeps what renderModal writes to innerHTML. textContent ->
// innerHTML escapes like a browser: Security.escapeHtml reads it back.
function makeElement() {
  const el = {
    id: '', className: '', value: '', style: {}, dataset: {},
    classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
    appendChild() {}, remove() {}, setAttribute() {}, getAttribute() { return null; },
    addEventListener() {}, removeEventListener() {}, focus() {}, contains() { return false; },
    querySelector() { return null; }, querySelectorAll() { return []; }
  };
  let text = '';
  let html = '';
  Object.defineProperty(el, 'textContent', {
    get: () => text,
    set: v => { text = String(v); html = text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }
  });
  Object.defineProperty(el, 'innerHTML', {
    get: () => html,
    set: v => { html = String(v); text = html.replace(/<[^>]*>/g, ''); }
  });
  return el;
}

function resetSession(user = ADMIN) {
  state.currentUser = plain(user);
  state.users = [state.currentUser];
  state.activeModal = null;
  state.modalData = null;
  state.serverMode = true;  // server mode: Create/Save go through the captured API calls
  state.language = 'en';
  sandbox.window._newUserAccessPreset = '';
}

// Open the form through `open` and return the dialog's HTML. What the opener
// set (activeModal, modalData, the access preset) stays for the submit.
function renderedForm(open) {
  const created = [];
  const originalCreate = sandbox.document.createElement;
  sandbox.document.createElement = () => { const el = makeElement(); created.push(el); return el; };
  try { open(); } finally { sandbox.document.createElement = originalCreate; }
  const modal = created.find(el => el.id === 'app-modal');
  if (!modal) throw new Error('the user form did not render');
  return modal.innerHTML;
}

function selectTag(html, id) {
  const start = html.indexOf(`<select id="${id}"`);
  return start < 0 ? '' : html.slice(start, html.indexOf('>', start) + 1);
}

function selectOptions(html, id) {
  const start = html.indexOf(`<select id="${id}"`);
  if (start < 0) return null;
  const body = html.slice(start, html.indexOf('</select>', start));
  return [...body.matchAll(/<option\b([^>]*)>/g)].map(match => {
    const attrs = match[1];
    const bare = attrs.replace(/"[^"]*"/g, '""');  // never read "selected" inside a quoted value
    return {
      value: (attrs.match(/\bvalue="([^"]*)"/) || [])[1],
      selected: /\bselected\b/.test(bare),
      disabled: /\bdisabled\b/.test(bare)
    };
  });
}

// HTML selectedness for a single-choice <select>: the last option marked
// `selected` wins; with none marked, the browser takes the first option that
// is not disabled. A disabled <select> still reports that option as its value.
function browserChosen(html, id) {
  const options = selectOptions(html, id);
  if (!options) return null;
  const marked = options.filter(o => o.selected);
  if (marked.length) return marked[marked.length - 1].value;
  const firstEnabled = options.find(o => !o.disabled);
  return firstEnabled ? firstEnabled.value : null;
}

function markedRoles(html) {
  return (selectOptions(html, 'user-role') || []).filter(o => o.selected).map(o => o.value);
}

function roleCardTitle(html) {
  const match = html.match(/<div id="role-title"[^>]*>([\s\S]*?)<\/div>/);
  return match ? match[1].trim() : null;
}

// Press Create User / Save with the given field values. Fields left out keep
// no element (the form code falls back exactly as it would without them).
async function submitUserForm(values) {
  const fields = { 'user-name': 'Shop Customer', 'user-email': 'customer@example.com', 'user-password': 'LongEnough123', ...values };
  const elements = {};
  for (const [id, value] of Object.entries(fields)) {
    if (value === undefined || value === null) continue;
    const el = makeElement();
    el.id = id;
    el.value = value;
    elements[id] = el;
  }
  const calls = { created: [], updated: [], notices: [] };
  const saved = {};
  const stub = (name, fn) => { saved[name] = sandbox[name]; sandbox[name] = fn; };
  const originalGet = sandbox.document.getElementById;
  sandbox.document.getElementById = id => elements[id] || null;
  stub('apiCreateUser', async payload => { calls.created.push(plain(payload)); return { id: 'u-new', ...plain(payload) }; });
  stub('apiUpdateUser', async (id, payload) => { calls.updated.push({ id, payload: plain(payload) }); return { id, ...plain(payload) }; });
  stub('showNotification', (...args) => calls.notices.push(args));
  stub('closeModal', () => {});
  stub('markCollectionDirty', () => {});
  try {
    await sandbox.handleModalSubmit();
  } finally {
    sandbox.document.getElementById = originalGet;
    Object.assign(sandbox, saved);
  }
  return calls;
}

let failed = 0;
async function check(name, fn) {
  resetSession();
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

(async () => {
  console.log('\n=== Users > Add User: the role defaults to Employee ===');

  await check('Add User marks Employee, and only Employee, as the selected role', async () => {
    const html = renderedForm(() => sandbox.showUserModal());
    const marked = markedRoles(html);
    assert(marked.length === 1 && marked[0] === 'Employee', `options marked selected: ${JSON.stringify(marked)}`);
    const chosen = browserChosen(html, 'user-role');
    assert(chosen === 'Employee', `a browser submits role "${chosen}"`);
  });

  await check('Add User: the role select and the role card agree', async () => {
    const html = renderedForm(() => sandbox.showUserModal());
    const chosen = browserChosen(html, 'user-role');
    const card = roleCardTitle(html);
    assert(card === 'Employee', `role card reads "${card}"`);
    assert(chosen === card, `the select submits "${chosen}" while the card reads "${card}"`);
  });

  await check('Add User, Create pressed without touching Role: POST role Employee with the Sales employee preset', async () => {
    const html = renderedForm(() => sandbox.showUserModal());
    const { created, notices } = await submitUserForm({
      'user-role': browserChosen(html, 'user-role'),
      'user-access-preset': browserChosen(html, 'user-access-preset')
    });
    assert(created.length === 1, `expected one POST /api/users, got ${created.length} (${JSON.stringify(notices)})`);
    assert(created[0].role === 'Employee', `POST /api/users sent role "${created[0].role}" with permissions ${JSON.stringify(created[0].permissions)}`);
    assert(sameJson(created[0].permissions, TEMPLATES.salesAgent.permissions), `permissions sent: ${JSON.stringify(created[0].permissions)}`);
  });

  console.log('\n=== Ads Studio > Customer login ===');

  await check('Customer login opens with role Employee beside the Ads Studio customer preset', async () => {
    const html = renderedForm(() => sandbox.openAdsStudioCustomerAccount());
    const role = browserChosen(html, 'user-role');
    const preset = browserChosen(html, 'user-access-preset');
    assert(preset === 'adsStudioCustomer', `access preset is "${preset}"`);
    assert(role === 'Employee', `a browser submits role "${role}" beside the "${preset}" preset`);
    assert(roleCardTitle(html) === 'Employee', `role card reads "${roleCardTitle(html)}"`);
  });

  await check('Customer login, Create pressed without touching Role: POST role Employee with own-campaigns-only access', async () => {
    const html = renderedForm(() => sandbox.openAdsStudioCustomerAccount());
    const { created, notices } = await submitUserForm({
      'user-role': browserChosen(html, 'user-role'),
      'user-access-preset': browserChosen(html, 'user-access-preset')
    });
    assert(created.length === 1, `expected one POST /api/users, got ${created.length} (${JSON.stringify(notices)})`);
    assert(created[0].role === 'Employee', `POST /api/users sent role "${created[0].role}" with permissions ${JSON.stringify(created[0].permissions)}: the outside customer gets that role`);
    assert(sameJson(created[0].permissions, TEMPLATES.adsStudioCustomer.permissions), `permissions sent: ${JSON.stringify(created[0].permissions)}`);
  });

  console.log('\n=== Other editors and deliberate role choices keep working ===');

  await check('a users.add holder (no Admin option) gets Employee, Admin stays disabled', async () => {
    resetSession({ id: 'mgr', name: 'Mona', email: 'mona@example.com', role: 'Employee', permissions: { users: ['view', 'add'] } });
    const html = renderedForm(() => sandbox.showUserModal());
    const admin = (selectOptions(html, 'user-role') || []).find(o => o.value === 'Admin');
    assert(admin && admin.disabled, 'the Admin role is offered to a non-admin');
    assert(browserChosen(html, 'user-role') === 'Employee', `a browser submits role "${browserChosen(html, 'user-role')}"`);
    assert(roleCardTitle(html) === 'Employee', `role card reads "${roleCardTitle(html)}"`);
  });

  await check('an Admin can still create an Admin or a Delivery driver by picking that role', async () => {
    let html = renderedForm(() => sandbox.showUserModal());
    assert(!/\bdisabled\b/.test(selectTag(html, 'user-role')), 'the role select is locked for an Admin');
    assert(!(selectOptions(html, 'user-role') || []).some(o => o.disabled), 'an Admin lost a role option');
    let calls = await submitUserForm({ 'user-role': 'Admin', 'user-access-preset': browserChosen(html, 'user-access-preset') });
    assert(calls.created.length === 1 && calls.created[0].role === 'Admin', `Admin create: ${JSON.stringify(calls.created)}`);
    assert(sameJson(calls.created[0].permissions, {}), `an Admin was sent explicit permissions: ${JSON.stringify(calls.created[0].permissions)}`);
    resetSession();
    html = renderedForm(() => sandbox.showUserModal());
    calls = await submitUserForm({ 'user-role': 'Delivery', 'user-access-preset': browserChosen(html, 'user-access-preset') });
    assert(calls.created.length === 1 && calls.created[0].role === 'Delivery', `Delivery create: ${JSON.stringify(calls.created)}`);
    assert(sameJson(calls.created[0].permissions, TEMPLATES.deliveryDriver.permissions), 'a Delivery driver did not get the driver template');
  });

  console.log('\n=== Edit User keeps the stored role ===');

  await check('editing keeps each stored role selected (Admin, Employee, Delivery), and the card matches', async () => {
    const cards = { Admin: 'Full Administrator', Employee: 'Employee', Delivery: 'Delivery Driver' };
    for (const role of ['Admin', 'Employee', 'Delivery']) {
      resetSession();
      const target = { id: `u-${role}`, name: role, email: `${role.toLowerCase()}@example.com`, role, permissions: {} };
      state.users = [state.currentUser, target];
      const html = renderedForm(() => sandbox.editUser(target.id));
      const chosen = browserChosen(html, 'user-role');
      assert(chosen === role, `stored ${role}, a browser submits "${chosen}"`);
      assert(roleCardTitle(html) === cards[role], `stored ${role}, the card reads "${roleCardTitle(html)}"`);
    }
  });

  await check('a stored role in another case ("delivery") stays Delivery, never Admin', async () => {
    const target = { id: 'u-legacy', name: 'Driver', email: 'driver@example.com', role: 'delivery', permissions: {} };
    state.users = [state.currentUser, target];
    const html = renderedForm(() => sandbox.editUser(target.id));
    const chosen = browserChosen(html, 'user-role');
    assert(chosen === 'Delivery', `stored "delivery", a browser submits "${chosen}"`);
    assert(roleCardTitle(html) === 'Delivery Driver', `the card reads "${roleCardTitle(html)}"`);
  });

  await check('saving a stored "employee" without touching Role never promotes the account to Admin', async () => {
    const target = { id: 'u-legacy-emp', name: 'Clerk', email: 'clerk@example.com', role: 'employee', permissions: { ads: ['view'] } };
    state.users = [state.currentUser, target];
    const html = renderedForm(() => sandbox.editUser(target.id));
    const { updated, notices } = await submitUserForm({
      'user-name': target.name, 'user-email': target.email, 'user-password': '',
      'user-role': browserChosen(html, 'user-role')
    });
    assert(updated.length === 1, `expected one PATCH /api/users, got ${updated.length} (${JSON.stringify(notices)})`);
    const payload = updated[0].payload;
    assert(!('role' in payload) || String(payload.role).toLowerCase() === 'employee',
      `PATCH sent role "${payload.role}" with permissions ${JSON.stringify(payload.permissions)}`);
    assert(!('permissions' in payload), `PATCH rewrote the permissions: ${JSON.stringify(payload.permissions)}`);
  });

  console.log(failed ? `\n${failed} check(s) FAILED` : '\nAll checks passed');
  process.exit(failed ? 1 : 0);
})().catch(error => {
  console.error(error);
  process.exit(1);
});
