// Bug hunt f09a (Users > Permissions Manager): how a permission change reaches the server, and what the
// screen counts.
//
// - src-main-51#1  A save's reply was painted over the user even while a newer change for the same user
//                  was waiting (the manager ticked a box while the PATCH was on its way). The next tick
//                  rebuilt the map from the reverted copy, the waiting batch's base still matched the
//                  server, and a grant or a revoke was silently lost while its box showed the choice.
// - src-main-61#3  The same reply-over-newer-edit, seen with the newer batch already SENT: the reply
//                  reverted it locally, so the next batch named a stale base and met a false
//                  "Changed by another manager", which dropped that tick.
// - src-main-51#2  Every caller waiting for a user's save was answered by the FIRST PATCH that landed:
//                  Clear All said "Cleared" when an earlier toggle landed, before the clear was even sent.
// - src-main-47#3  A user whose stored map still holds retired names (settings.backup, restore, clearData,
//                  auditLogs.backup, granted before July 2026) could not be edited one box at a time: the
//                  whole map went back and the server refused it, 400 "Unknown permission: settings.backup".
//                  A delegated manager was refused locally and could not reset or re-role that colleague.
// - src-main-47#2  The granted/total counter (Users card, Permissions Manager) counted those retired names,
//                  so it said 11/98 while 7 boxes were ticked; a module header said 6/3 and offered "Select All".
//
// Standalone: node scripts/bughunt/user-permission-saves.test.js (exit code 1 on any failed check).
// The startup sources come from src/manifest.json through load-browser-source. Timers are a hand-turned
// clock and the server is a Map held here, with the real server's rules: an unknown permission name is
// a 400, an expectedPermissions that is not the stored map (order and empty modules aside) is a 409.
'use strict';

const loadBrowserSource = require('../helpers/load-browser-source.js');

let failures = 0;
async function check(name, body) {
  try {
    await body();
    console.log(`ok   ${name}`);
  } catch (error) {
    failures++;
    console.log(`FAIL ${name}\n     ${error && error.message ? error.message : error}`);
  }
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

const plain = value => JSON.parse(JSON.stringify(value));
const flush = () => new Promise(resolve => setImmediate(resolve));
const escapeHtml = value => (value === null || value === undefined ? '' : String(value)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;'));
// The server's _grants(): order and empty modules never matter.
const grants = map => JSON.stringify(Object.keys(map || {}).filter(k => (map[k] || []).length).sort()
  .map(k => [k, [...new Set(map[k])].sort()]));

const ADMIN = { id: 'admin', name: 'Owner', role: 'Admin', email: 'owner@example.com', permissions: {} };
const TARGET = 'u-emp';
const RETIRED = ['settings.backup', 'settings.restore', 'settings.clearData', 'auditLogs.backup'];
// Granted by the old Full Administrator template; the server still stores and returns them raw.
const LEGACY_MAP = {
  settings: ['view', 'edit', 'manageExchangeRate', 'backup', 'restore', 'clearData'],
  auditLogs: ['view', 'viewOwn', 'export', 'clear', 'backup'],
  receipts: ['view']
};

// A Permissions Manager session in server mode. `server.perms` is the target's stored map. Each PATCH is
// decided when it is sent (in send order, as the server sees them) and answered only when the test says.
function session({ actor = ADMIN, perms = {} } = {}) {
  const fixture = loadBrowserSource();
  const { sandbox, state, run } = fixture;
  run('Security').escapeHtml = escapeHtml;  // the fake document has no innerHTML
  const allow = Object.fromEntries(Object.entries(run('PERMISSION_MODULES')).map(([k, cfg]) => [k, new Set(Object.keys(cfg.permissions))]));
  state.currentUser = plain(actor);
  state.users = [state.currentUser, { id: TARGET, name: 'Sara', role: 'Employee', email: 'sara@example.com', permissions: plain(perms) }];
  state.language = 'en';

  const clock = new Map();
  let timerId = 0;
  sandbox.setTimeout = (fn, ms) => { clock.set(++timerId, { fn, ms }); return timerId; };
  sandbox.clearTimeout = id => { clock.delete(id); };
  sandbox.isServerModeEnabled = () => true;
  sandbox.markCollectionDirty = () => {};
  sandbox.flushDirtyCollections = async () => {};
  sandbox.addAuditLog = () => {};
  sandbox.updateUrlParams = () => {};
  run('IconQueue').schedule = () => {};
  const notes = [];
  sandbox.showNotification = (title, message, type) => { notes.push({ title: String(title), message: String(message || ''), type }); };

  const server = { perms: plain(perms), failNext: null };
  const stored = () => ({ id: TARGET, name: 'Sara', role: 'Employee', email: 'sara@example.com', permissions: plain(server.perms) });
  const httpError = (status, detail) => Object.assign(new Error(detail), { status });
  const decide = (body) => {
    if (server.failNext) { const error = server.failNext; server.failNext = null; throw error; }
    if (body.permissions !== undefined) {
      const normalized = {};
      for (const [module, list] of Object.entries(body.permissions || {})) {  // normalize_permissions
        if (!allow[module]) throw httpError(400, `Unknown permission module: ${module}`);
        if (!Array.isArray(list)) throw httpError(400, `Permissions for ${module} must be a list`);
        for (const action of list) if (!allow[module].has(action)) throw httpError(400, `Unknown permission: ${module}.${action}`);
        if (list.length) normalized[module] = [...new Set(list)];
      }
      if (String(state.currentUser.role) !== 'Admin') {  // _ensure_actor_can_grant_permissions
        for (const [module, list] of Object.entries(normalized)) {
          for (const action of list) if (!(state.currentUser.permissions[module] || []).includes(action)) throw httpError(403, `Cannot grant a permission you do not hold: ${module}.${action}`);
        }
      }
      if (body.expectedPermissions !== undefined && grants(body.expectedPermissions) !== grants(server.perms)) {
        throw httpError(409, 'Conflict: this user was changed by someone else');
      }
      server.perms = normalized;
    }
    return stored();
  };
  const requests = [];
  sandbox.apiUpdateUser = (id, body) => {
    const sent = plain(body);
    let outcome;
    try { outcome = { ok: true, value: decide(sent) }; } catch (error) { outcome = { ok: false, error }; }
    let answer;
    const promise = new Promise((resolve, reject) => { answer = () => (outcome.ok ? resolve(outcome.value) : reject(outcome.error)); });
    requests.push({ body: sent, outcome, answer: async () => { answer(); await flush(); } });
    return promise;
  };
  sandbox.apiListUsersForUi = async () => [stored()];

  const pending = run('_serverUserUpdate');
  // The 700 ms debounce runs out: the batch is sent (and stays on its way until answered).
  const send = async () => {
    const id = pending.timers.get(TARGET);
    const timer = clock.get(id);
    assert(timer, 'no change is waiting to be sent');
    clock.delete(id);
    timer.fn();
    await flush();
    return requests[requests.length - 1];
  };
  const local = () => state.users.find(u => u && u.id === TARGET).permissions;
  return { ...fixture, notes, server, requests, send, local, tick: (mk, pk, on) => sandbox.togglePermission(TARGET, mk, pk, on) };
}

(async () => {
  await check('src-main-51#1: a box unticked while the previous save is on its way stays revoked on the server (the reply never repaints it)', async () => {
    const s = session({ perms: { receipts: ['view', 'add', 'delete'] } });
    s.tick('receipts', 'add', false);
    const first = await s.send();
    s.tick('receipts', 'delete', false);           // while the first PATCH is in flight
    await first.answer();
    assert(!(s.local().receipts || []).includes('delete'), 'before: the first reply put receipts.delete back on screen: ' + JSON.stringify(s.local()));
    s.tick('receipts', 'edit', true);              // within the second batch's debounce
    const second = await s.send();
    assert(!second.body.permissions.receipts.includes('delete'), 'before: the second PATCH sent the revoked receipts.delete back: ' + JSON.stringify(second.body));
    await second.answer();
    assert(grants(s.server.perms) === grants({ receipts: ['view', 'edit'] }), 'the server should hold receipts view+edit, holds ' + JSON.stringify(s.server.perms));
    assert(grants(s.local()) === grants(s.server.perms), 'the screen and the server disagree: ' + JSON.stringify(s.local()));
    assert(!s.notes.some(n => n.type === 'error' || n.type === 'warning'), 'unexpected notice: ' + JSON.stringify(s.notes));
  });

  await check('src-main-51#1: a box ticked while the previous save is on its way stays granted on the server', async () => {
    const s = session({ perms: {} });
    s.tick('receipts', 'view', true);
    const first = await s.send();
    s.tick('receipts', 'add', true);
    await first.answer();
    s.tick('receipts', 'edit', true);
    const second = await s.send();
    await second.answer();
    assert(grants(s.server.perms) === grants({ receipts: ['view', 'add', 'edit'] }), 'before: the receipts.add grant was silently lost: ' + JSON.stringify(s.server.perms));
    assert(grants(s.local()) === grants(s.server.perms), 'the screen and the server disagree: ' + JSON.stringify(s.local()));
  });

  await check('src-main-61#3: an older reply arriving after a newer batch was sent reverts nothing, so the next tick saves without a false "Changed by another manager"', async () => {
    const s = session({ perms: { receipts: ['view', 'delete'] } });
    s.tick('ads', 'view', true);
    const first = await s.send();
    s.tick('receipts', 'delete', false);
    const second = await s.send();                 // both PATCHes on their way
    await first.answer();
    assert(!(s.local().receipts || []).includes('delete'), 'before: the first reply put the revoked receipts.delete back on screen: ' + JSON.stringify(s.local()));
    s.tick('pages', 'view', true);
    await second.answer();
    assert((s.local().pages || []).includes('view'), 'before: the second reply took pages.view off the screen while it was waiting: ' + JSON.stringify(s.local()));
    const third = await s.send();
    assert(grants(third.body.expectedPermissions) === grants({ receipts: ['view'], ads: ['view'] }), 'the third batch named a stale base: ' + JSON.stringify(third.body.expectedPermissions));
    await third.answer();
    assert(!s.notes.some(n => n.title === 'Changed by another manager'), 'before: a false "Changed by another manager": ' + JSON.stringify(s.notes));
    assert(grants(s.server.perms) === grants({ receipts: ['view'], ads: ['view'], pages: ['view'] }), 'the server should hold every tick, holds ' + JSON.stringify(s.server.perms));
    assert(grants(s.local()) === grants(s.server.perms), 'the screen and the server disagree: ' + JSON.stringify(s.local()));
  });

  await check('src-main-61#3: replies answered out of order: the older one never repaints over the newer one', async () => {
    const s = session({ perms: { receipts: ['view'] } });
    s.tick('receipts', 'add', true);
    const first = await s.send();
    s.tick('receipts', 'edit', true);
    const second = await s.send();
    await second.answer();                          // the newer reply comes back first
    await first.answer();
    assert(grants(s.local()) === grants({ receipts: ['view', 'add', 'edit'] }), 'the older reply took receipts.edit off the screen: ' + JSON.stringify(s.local()));
    assert(grants(s.local()) === grants(s.server.perms), 'the screen and the server disagree: ' + JSON.stringify(s.server.perms));
  });

  await check('src-main-51#2: Clear All says "Cleared" only when the clear itself landed, not when an earlier toggle did', async () => {
    const s = session({ perms: { receipts: ['view'] } });
    const cleared = () => s.notes.some(n => n.title === 'Cleared');
    s.tick('receipts', 'add', true);
    const toggle = await s.send();
    await s.sandbox.clearAllPermissions(TARGET, 1); // confirmed while the toggle's PATCH is in flight
    await toggle.answer();
    assert(!cleared(), 'before: "Cleared" was shown when the earlier toggle landed, and the clear was not even sent');
    s.server.failNext = Object.assign(new Error('Network request failed'), { status: 0 });
    const clear = await s.send();
    await clear.answer();
    assert(!cleared(), 'before: "Cleared" was shown for a clear the server never took');
    assert(s.notes.some(n => n.title === 'Server Error'), 'the refused clear raised no error: ' + JSON.stringify(s.notes));

    // The other way round: the toggle is refused, the clear lands, and the clear says so.
    const t = session({ perms: { receipts: ['view'] } });
    t.server.failNext = Object.assign(new Error('Network request failed'), { status: 0 });
    t.tick('receipts', 'add', true);
    const refused = await t.send();
    await t.sandbox.clearAllPermissions(TARGET, 1);
    await refused.answer();
    const landed = await t.send();
    await landed.answer();
    assert(JSON.stringify(t.server.perms) === '{}', 'the clear did not reach the server: ' + JSON.stringify(t.server.perms));
    assert(t.notes.some(n => n.title === 'Cleared'), 'before: the clear landed but the earlier refusal had already answered it "not saved": ' + JSON.stringify(t.notes));
  });

  await check('src-main-51#2: a change queued behind a 409 is dropped with it, and its caller hears "not saved" (it never waits forever)', async () => {
    const s = session({ perms: { receipts: ['view'] } });
    s.tick('receipts', 'add', true);
    s.server.perms = { receipts: ['view', 'export'] };  // another manager saved first
    const stale = await s.send();
    let answer = 'none';
    s.sandbox.scheduleServerUserUpdate(TARGET, { permissions: {} }).then(ok => { answer = ok; });
    await stale.answer();
    await flush();
    assert(answer === false, 'the queued change was answered ' + JSON.stringify(answer));
    assert(s.notes.some(n => n.title === 'Changed by another manager'), 'no conflict notice: ' + JSON.stringify(s.notes));
    assert(grants(s.local()) === grants({ receipts: ['view', 'export'] }), 'the server copy did not replace the stale one: ' + JSON.stringify(s.local()));
    assert(s.requests.length === 1, 'the change queued on the stale screen was still sent');
  });

  await check('src-main-47#3: a box ticked for a user whose stored map holds retired names saves (they are left out; the base stays the stored map)', async () => {
    const s = session({ perms: LEGACY_MAP });
    s.tick('receipts', 'add', true);
    const toggle = await s.send();
    await toggle.answer();
    const sent = Object.entries(toggle.body.permissions).flatMap(([mk, list]) => list.map(pk => `${mk}.${pk}`));
    assert(!sent.some(name => RETIRED.includes(name)), 'before: the PATCH sent retired names: ' + sent.filter(name => RETIRED.includes(name)).join(', '));
    assert(grants(toggle.body.expectedPermissions) === grants(LEGACY_MAP), 'the base is not the stored map the screen showed: ' + JSON.stringify(toggle.body.expectedPermissions));
    assert(toggle.outcome.ok, 'before: the server refused the toggle: ' + (toggle.outcome.error && toggle.outcome.error.message));
    assert(!s.notes.some(n => n.type === 'error'), 'an error was shown: ' + JSON.stringify(s.notes));
    assert(grants(s.server.perms) === grants({ settings: ['view', 'edit', 'manageExchangeRate'], auditLogs: ['view', 'viewOwn', 'export', 'clear'], receipts: ['view', 'add'] }),
      'the server lost or kept the wrong grants: ' + JSON.stringify(s.server.perms));

    // Settings > Edit Settings unticked: that module's own list carried retired names too.
    const m = session({ perms: LEGACY_MAP });
    m.tick('settings', 'edit', false);
    const revoke = await m.send();
    await revoke.answer();
    assert(revoke.outcome.ok, 'before: unticking a box in a module with retired names was refused: ' + (revoke.outcome.error && revoke.outcome.error.message));
    assert(grants({ settings: m.server.perms.settings || [] }) === grants({ settings: ['view', 'manageExchangeRate'] }), 'settings saved wrong: ' + JSON.stringify(m.server.perms));

    // "Select All" on a module.
    const a = session({ perms: LEGACY_MAP });
    a.sandbox.toggleModulePermissions(TARGET, 'pages', true);
    const all = await a.send();
    await all.answer();
    assert(all.outcome.ok, 'before: Select All was refused: ' + (all.outcome.error && all.outcome.error.message));
    assert((a.server.perms.pages || []).length === 5 && (a.server.perms.receipts || []).includes('view'), 'Select All saved wrong: ' + JSON.stringify(a.server.perms));
  });

  await check('src-main-47#3: a delegated manager holding every current grant edits such a user, and may reset or re-role them (the server ignores retired names)', async () => {
    const probe = loadBrowserSource();
    const everyGrant = Object.fromEntries(Object.entries(probe.run('PERMISSION_MODULES')).map(([k, cfg]) => [k, Object.keys(cfg.permissions)]));
    const manager = { id: 'mgr', name: 'Mona', role: 'Employee', email: 'mona@example.com', permissions: everyGrant };
    const s = session({ actor: manager, perms: LEGACY_MAP });
    s.tick('receipts', 'add', true);
    assert(!s.notes.some(n => n.title === 'Not allowed'), 'before: refused locally: ' + JSON.stringify(s.notes.filter(n => n.title === 'Not allowed')));
    const toggle = await s.send();
    await toggle.answer();
    assert(toggle.outcome.ok, 'the server refused the manager\'s toggle: ' + (toggle.outcome.error && toggle.outcome.error.message));
    const legacy = { id: 'u-legacy', name: 'Old', role: 'Employee', permissions: plain(LEGACY_MAP) };
    assert(s.sandbox._targetOutranksEditor(legacy) === false, 'before: the role change is locked for a colleague whose only "extra" grants are retired names');
    assert(s.sandbox._targetOutranksEditor(legacy, true) === false, 'before: the password reset is locked for that colleague');
    // A real grant the manager lacks still locks both (the server refuses them too).
    const limited = session({ actor: { ...manager, permissions: { users: ['view', 'managePermissions', 'changeRole', 'resetPassword'], receipts: ['view'] } } });
    assert(limited.sandbox._targetOutranksEditor(legacy) === true && limited.sandbox._targetOutranksEditor(legacy, true) === true,
      'a colleague holding settings.view/edit the manager lacks is no longer protected');
  });

  await check('src-main-47#2: granted/total counts the boxes that can be ticked (no retired, no repeated names); a module reads 3/3 and offers "Deselect All"', async () => {
    const s = session({ perms: { settings: LEGACY_MAP.settings, auditLogs: LEGACY_MAP.auditLogs } });
    const summary = s.sandbox.getPermissionSummary({ settings: LEGACY_MAP.settings, auditLogs: LEGACY_MAP.auditLogs });
    assert(summary.total === 98, 'the catalog changed size: ' + summary.total);
    assert(summary.granted === 7, 'before: counted retired names: ' + summary.granted + '/98');
    assert(s.sandbox.getPermissionSummary({ receipts: ['view', 'view', 'add'], ads: 'view' }).granted === 2, 'a repeated or malformed entry was counted');
    assert(s.sandbox.getPermissionSummary(null).granted === 0, 'an absent map is not 0 granted');

    // The Permissions Manager as drawn, then redrawn in place.
    const nodes = new Map();
    const node = selector => { if (!nodes.has(selector)) nodes.set(selector, { textContent: '', style: {}, dataset: {}, className: '', setAttribute() {} }); return nodes.get(selector); };
    let modal = null;
    s.sandbox.document.createElement = () => ({ id: '', style: {}, dataset: {}, className: '', innerHTML: '', remove() {}, querySelector: node, querySelectorAll: () => [] });
    s.sandbox.document.body.appendChild = el => { if (el && el.id === 'app-modal') modal = el; };
    s.sandbox.document.getElementById = id => (id === 'app-modal' ? modal : null);
    s.sandbox.showPermissionsModal(TARGET);
    const html = String(modal && modal.innerHTML);
    assert(/id="perm-summary-count"[^>]*>7\/98</.test(html), 'before: the drawn counter is not 7/98: ' + (html.match(/id="perm-summary-count"[^>]*>[^<]*</) || [''])[0]);
    assert(/id="perm-module-count-settings"[^>]*>3\/3</.test(html), 'before: the Settings header is not 3/3: ' + (html.match(/id="perm-module-count-settings"[^>]*>[^<]*</) || [''])[0]);
    const settingsButton = (html.split('id="perm-module-toggle-settings"')[1] || '').split('</button>')[0];
    assert(settingsButton.includes('Deselect All') && settingsButton.includes(", false)"), 'before: Settings offers "Select All" with all 3 boxes ticked: ' + settingsButton.replace(/\s+/g, ' ').slice(0, 200));
    s.sandbox.refreshPermissionsModalUi(TARGET);
    assert(node('#perm-summary-count').textContent === '7/98', 'before: the redrawn counter reads ' + node('#perm-summary-count').textContent);
    assert(node('#perm-module-count-settings').textContent === '3/3', 'before: the redrawn Settings header reads ' + node('#perm-module-count-settings').textContent);
    assert(node('#perm-module-toggle-settings').textContent === 'Deselect All', 'before: the redrawn Settings button reads ' + node('#perm-module-toggle-settings').textContent);
    assert(node('#perm-module-count-auditLogs').textContent === '4/4', 'the redrawn Audit Logs header reads ' + node('#perm-module-count-auditLogs').textContent);
  });

  console.log(failures ? `\n${failures} check(s) failed.` : '\nAll checks passed.');
  process.exit(failures ? 1 : 0);
})();
