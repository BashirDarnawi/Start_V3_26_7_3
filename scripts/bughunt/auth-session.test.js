#!/usr/bin/env node
/**
 * Bughunt regressions, group w02-auth-session (all low):
 *
 * 1. src-main-51#3 / lens-api-contract#1: a 429 from /api/auth/app-login/exchange
 *    or /handoff armed the PASSWORD-login cooldown (the bucket was picked with
 *    endpoint.includes('login')), so apiLogin refused locally for up to 15 min
 *    without ever asking the server.
 * 2. src-main-52#1: after the active-session handoff ("Continue to the app",
 *    the web session is kept) the return-screen marker stayed on window, so a
 *    later sign-out drew "You are signed in" for the old user instead of the
 *    login form.
 * 3. src-main-53#2: a manual sync (or the startup load) that finished while
 *    logout awaited apiLogout() restarted the poller, and it outlived sign-out.
 * 4. src-main-53#3: the logout audit entry stored an HTML-escaped name; the
 *    views escape again, so "O'Brien & Sons" showed as entities.
 * 5. src-main-75#2: local-mode init() restored a sessionStorage session for a
 *    soft-deleted user (_deleted: true), with all of that user's permissions.
 *
 * Drives the real functions from the authoritative src/ fragments.
 * Run: node scripts/bughunt/auth-session.test.js
 */
'use strict';
const loadHarness = require('../helpers/load-browser-source.js');

// Security.escapeHtml relies on the browser's textContent -> innerHTML escaping.
function loadBrowserSource() {
  const fixture = loadHarness();
  const make = fixture.sandbox.document.createElement;
  fixture.sandbox.document.createElement = (...args) => {
    const node = make(...args);
    let text = '';
    Object.defineProperty(node, 'textContent', { get: () => text, set: v => { text = String(v); } });
    Object.defineProperty(node, 'innerHTML', { get: () => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'), set() {} });
    return node;
  };
  return fixture;
}

let failed = 0;
function check(name, ok, detail = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${!ok && detail ? ` -- ${detail}` : ''}`);
  if (!ok) failed += 1;
}
const settle = () => new Promise(resolve => setImmediate(resolve));
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
function response(status, body, headers = {}) {
  return { status, ok: status >= 200 && status < 300, headers: { get: k => headers[k] ?? null }, text: async () => JSON.stringify(body) };
}

(async () => {
  // ---- 1. App-login 429s do not lock password login ----
  {
    const { sandbox, run } = loadBrowserSource();
    const sent = [];
    sandbox.apiFetch = async (path) => {
      sent.push(path);
      if (path.includes('/app-login/')) return response(429, { detail: 'Too many attempts.' }, { 'Retry-After': '900' });
      return response(200, { ok: true });
    };
    for (const path of ['/api/auth/app-login/exchange', '/api/auth/app-login/handoff']) {
      run("_rateLimitCooldown.login = { until: 0, retryAfter: 0 }");
      let status = 0;
      try { await run(`apiJson(${JSON.stringify(path)}, { method: 'POST', body: {} })`); } catch (e) { status = e.status; }
      const login = run("isRateLimited('login')");
      check(`429 from ${path} does not arm the password-login cooldown`, status === 429 && login.limited === false, JSON.stringify(login));
      sent.length = 0;
      let reached = false;
      try { await run("apiJson('/api/auth/login', { method: 'POST', body: {} })"); reached = true; } catch (_) {}
      check(`password login after a ${path} 429 still reaches the server`, reached && sent.includes('/api/auth/login'), JSON.stringify(sent));
    }
    // The password-login 429 itself still arms the cooldown (R5 in test-session-regressions relies on it).
    run("_rateLimitCooldown.login = { until: 0, retryAfter: 0 }");
    sandbox.apiFetch = async () => response(429, { detail: 'Too many login attempts.' }, { 'Retry-After': '120' });
    try { await run("apiJson('/api/auth/login', { method: 'POST', body: {} })"); } catch (_) {}
    check('429 from /api/auth/login still arms the login cooldown', run("isRateLimited('login')").limited === true);
  }

  // ---- 2. Active-session handoff marker does not survive sign-out ----
  {
    const { sandbox, state, run } = loadBrowserSource();
    const request = { state: 'aaaa', challenge: 'bbbb', platform: 'ios' };
    const handoffs = [];
    sandbox.getPendingAppLoginRequest = () => request;
    sandbox.clearPendingAppLoginRequest = () => {};
    sandbox.apiAppLoginHandoff = async (challenge, platform, consume) => { handoffs.push(!!consume); return 'CCCC'; };
    state.currentUser = { id: 'u1', name: 'Staff One', role: 'Employee', permissions: {} };
    await run('albayanConfirmAppHandoff()');
    check('active-session handoff keeps the web session (consumeSession false)', handoffs[0] === false, JSON.stringify(handoffs));
    check('the fallback "Open the Albayan app" code is still kept', run('window.__albayanAppLoginReturn && window.__albayanAppLoginReturn.code') === 'CCCC');
    state.currentUser = null;  // signed out / expired later in that tab
    const html = String(run('renderLogin()'));
    check('after sign-out the login screen is not "You are signed in"', !html.includes('You are signed in') && !html.includes('Staff One'),
      html.slice(0, 200).replace(/\s+/g, ' '));
    check('after sign-out the login screen has the password form', /type="password"/.test(html));

    // Fresh-login handoff (consumeSession true): the return screen stays through stray renders.
    const fresh = loadBrowserSource();
    Object.assign(fresh.sandbox, {
      getPendingAppLoginRequest: () => request, clearPendingAppLoginRequest: () => {},
      apiAppLoginHandoff: async () => 'DDDD'
    });
    fresh.state.currentUser = null;
    await fresh.run("maybeCompleteAppLoginHandoff({ id: 'u2', name: 'Fresh User' }, true)");
    const freshHtml = String(fresh.run('renderLogin()'));
    check('fresh-login handoff: a stray render still shows the return screen', freshHtml.includes('You are signed in') && freshHtml.includes('Fresh User'));
  }

  // ---- 3. A sync finishing during logout does not leave the poller running ----
  {
    const { sandbox, state, run } = loadBrowserSource();
    const intervals = new Set();
    let nextId = 100;
    sandbox.setInterval = () => { const id = nextId++; intervals.add(id); return id; };
    sandbox.clearInterval = id => { intervals.delete(id); };
    state.serverModeOverride = 'server';
    state.serverMode = true;
    state.currentUser = { id: 'admin', name: 'Admin', role: 'Admin', permissions: {} };
    run('SERVER_API.liveSyncEnabled = true');
    const load = deferred();
    const logout = deferred();
    Object.assign(sandbox, {
      serverLoadAllData: () => load.promise,
      apiLogout: () => logout.promise,
      updateSyncIndicator() {}, clearSyncIndicator() {}, cancelPendingRequests() {},
      showSessionTransitionOverlay: () => ({ remove() {} }),
      flushPendingUserUpdates: () => null,
      wipeAuthenticatedServerDataFromClient: async () => {},
      activateAnonymousServerCollectionStorage() {}
    });
    check('setup: server mode is on', run('isServerModeEnabled()') === true);
    const syncing = run('manualSyncData()');
    const signingOut = run('handleLogout()');
    await settle(); await settle();
    load.resolve({ failed: [] });      // the reload finishes while apiLogout is still waiting
    await syncing;
    await settle();
    logout.resolve(true);
    await signingOut;
    await settle();
    check('setup: signed out', state.currentUser === null);
    check('no poller timer outlives sign-out', run('_serverLiveSync.timer') == null && intervals.size === 0,
      `timer=${run('_serverLiveSync.timer')} intervals=${intervals.size} startedFor=${run('_serverLiveSync.startedForUserId')}`);
  }

  // ---- 4. Logout audit entry stores the raw name ----
  {
    const { sandbox, state, run } = loadBrowserSource();
    Object.assign(sandbox, { showSessionTransitionOverlay: () => ({ remove() {} }), clearSyncIndicator() {} });
    state.serverModeOverride = 'local';
    state.serverMode = false;
    state.currentUser = { id: 'u9', name: "O'Brien & Sons", role: 'Employee', permissions: {} };
    state.users = [state.currentUser];
    state.logs = [];
    await run('handleLogout()');
    const entry = (state.logs || []).find(l => l.action === 'Logout');
    check('logout audit description holds the raw name', entry && entry.description === "User O'Brien & Sons logged out",
      entry && entry.description);
  }

  // ---- 5. Local-mode session restore skips a soft-deleted user ----
  for (const deleted of [true, false]) {
    const { sandbox, state, run } = loadBrowserSource();
    const users = [
      { id: 'admin', name: 'Owner', email: 'owner@example.com', role: 'Admin', permissions: {} },
      { id: 'emp_1', name: 'Employee', email: 'emp@example.com', role: 'Employee',
        permissions: { receipts: ['view', 'add', 'edit', 'delete'] }, ...(deleted ? { _deleted: true } : {}) }
    ];
    const STOP = new Error('stop after session restore');
    Object.assign(sandbox, {
      initIndexedDB: async () => null, loadState: () => null, apiHealthCheck: async () => false,
      setupMobileRuntime: async () => {}, activateLocalCollectionStorage() {},
      loadCollectionsFromStorage: async () => { state.users = users.map(u => ({ ...u })); },
      sanitizeAllCollectionsForRendering: async () => {}, migrateOldDataFormats() {},
      ensureUsersHavePasswordHashes: async () => {}, maybeShowLocalDataDurabilityReminder() {},
      setupUrlRouting: () => { throw STOP; }
    });
    state.serverModeOverride = 'local';
    state.currentUser = null;
    run("SessionManager.createSession('emp_1')");
    let error = null;
    try { await run('init()'); } catch (e) { error = e; }
    check(`setup (${deleted ? 'deleted' : 'active'} user): init() ran to the session restore`, error === STOP, String(error && error.stack || error));
    if (deleted) {
      check('a deleted user is not signed back in', state.currentUser === null, JSON.stringify(state.currentUser));
      check("the deleted user's stale session is dropped", run('SessionManager.getSession()') === null);
    } else {
      check('an active user is still restored', state.currentUser && state.currentUser.id === 'emp_1');
    }
  }

  console.log(failed ? `\n${failed} check(s) failed` : '\nAll auth/session checks passed');
  process.exit(failed ? 1 : 0);
})().catch(error => { console.error(error); process.exit(1); });
