#!/usr/bin/env node
// Bug hunt round 5, src/01b-mobile-runtime.js.
//   r5-01b#4  A local workspace on a phone browser (the frontend-only deployment, or the first-visit local
//             fallback) got the "No internet ... saving and syncing need a connection" banner when the phone
//             went offline, then "cannot reach the server" once it was back online, and no Retry ever cleared
//             it. A signed-in local user whose server came back also got a red "Sync failed" badge (and a
//             raised failStreak) from a server sync that local mode never runs.
// Uses the real setupMobileRuntime, its offline/online listeners, retryMobileConnection and serverLiveSyncTick.
// Run: node scripts/bughunt/r5-01b_mobile_runtime.test.js
'use strict';
const loadBrowserSource = require('../helpers/load-browser-source.js');

let failed = 0;
async function check(name, fn) {
  try {
    await fn();
    console.log(`ok   - ${name}`);
  } catch (error) {
    failed += 1;
    console.log(`FAIL - ${name}\n       ${String(error && error.stack || error).split('\n').slice(0, 3).join('\n       ')}`);
  }
}
function assert(cond, message) { if (!cond) throw new Error(message || 'assertion failed'); }
const settle = () => new Promise(resolve => setImmediate(resolve));

// An iPhone browser booted like init(): setupMobileRuntime runs before the mode is known (serverMode still
// its default false), then init either shows the notice (server mode) or removes it (local mode).
async function phone({ serverMode, signedIn = true, health = false, online = true }) {
  const f = loadBrowserSource();
  const { sandbox, state, run } = f;
  sandbox.navigator.userAgent = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Mobile/15E148';
  run('Platform._cache = null');
  const nodes = new Map();
  const doc = sandbox.document;
  const make = doc.createElement;
  doc.getElementById = id => nodes.get(id) || null;
  doc.createElement = tag => {
    const el = make(tag);
    el.remove = () => { if (nodes.get(el.id) === el) nodes.delete(el.id); };
    return el;
  };
  doc.body.appendChild = el => { if (el.id) nodes.set(el.id, el); };
  const listeners = {};
  sandbox.window.addEventListener = (type, fn) => { (listeners[type] = listeners[type] || []).push(fn); };
  const t = { ...f, nodes, health, reloads: 0 };
  sandbox.window.location.reload = () => { t.reloads += 1; };
  sandbox.setupAdaptiveViewport = () => {};
  sandbox.setupAppLoginDeepLinks = async () => {};
  sandbox.apiHealthCheck = async () => t.health;
  sandbox.console.warn = () => {};
  if (!signedIn) state.currentUser = null;
  sandbox.navigator.onLine = online;
  assert(run('connectivityUiEnabled()') === true && run('isPackagedMobileApp()') === false, 'fixture is a phone browser');
  await sandbox.setupMobileRuntime();
  state.serverMode = serverMode;  // init's mode decision, then its notice call (17-init.js)
  if (state.serverMode) sandbox.updateMobileServerReachability(online && health);
  else sandbox.removeMobileConnectivityNotice();
  t.fire = async type => {
    sandbox.navigator.onLine = type !== 'offline';
    for (const fn of listeners[type] || []) fn();
    await settle();
  };
  t.notice = () => nodes.get('mobile-connectivity-notice') || null;
  t.noticeText = () => String(t.notice()?.innerHTML || '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
  t.badge = () => nodes.get('sync-status-indicator')?.dataset?.status || '';
  t.failStreak = () => run('_serverLiveSync.failStreak');
  return t;
}

(async () => {
  // Case (a): the frontend-only deployment (no /api/health), so every health check fails.
  await check('r5-01b#4 local workspace: going offline draws no "saving and syncing need a connection" banner', async () => {
    for (const signedIn of [true, false]) {
      const t = await phone({ serverMode: false, signedIn });
      await t.fire('offline');
      assert(t.notice() === null, `no offline banner in local mode (signedIn=${signedIn}): ${t.noticeText().slice(0, 140)}`);
    }
  });

  await check('r5-01b#4 local workspace without a backend: back online, and every Retry, leaves no "cannot reach the server" banner', async () => {
    for (const signedIn of [true, false]) {
      const t = await phone({ serverMode: false, signedIn, health: false });
      await t.fire('offline');
      await t.fire('online');
      assert(t.notice() === null, `no banner after the connection returns (signedIn=${signedIn}): ${t.noticeText().slice(0, 140)}`);
      await t.sandbox.retryMobileConnection();
      await t.sandbox.retryMobileConnection();
      assert(t.notice() === null, `no banner after two Retry presses (signedIn=${signedIn})`);
      assert(t.reloads === 0, 'nothing reloads while the backend is missing');
    }
  });

  // Case (b): first-visit local fallback, a local admin signed in, and the server is up again.
  await check('r5-01b#4 signed-in local fallback with the server back: no "Sync failed" badge, no failStreak, no banner', async () => {
    const t = await phone({ serverMode: false, signedIn: true, health: true });
    await t.fire('offline');
    await t.fire('online');
    assert(t.badge() !== 'error', `no red "Sync failed" badge (badge=${t.badge()})`);
    assert(t.failStreak() === 0, `failStreak stays 0 (was ${t.failStreak()})`);
    assert(t.notice() === null, `no "cannot reach the server" banner: ${t.noticeText().slice(0, 140)}`);
    assert((await t.sandbox.retryMobileConnection()) === true, 'Retry reports the connection is fine');
    assert(t.failStreak() === 0 && t.badge() !== 'error', 'Retry adds no failure');
    assert(t.reloads === 0, 'the signed-in local user is not reloaded');
  });

  // Guards: what the fix must keep.
  await check('guard: a signed-out local fallback still reloads once the server answers (re-runs mode detection)', async () => {
    const t = await phone({ serverMode: false, signedIn: false, health: true });
    await t.fire('offline');
    await t.fire('online');
    assert(t.reloads === 1, `reloads once (got ${t.reloads})`);
    assert(t.notice() === null, 'no banner');
  });

  await check('guard: server mode on a phone browser keeps the offline and unreachable banners, and clears them on recovery', async () => {
    const t = await phone({ serverMode: true, signedIn: true, health: false });
    assert(t.noticeText().includes('cannot reach the server'), 'init draws the banner for an unreachable server');
    await t.fire('offline');
    assert(t.noticeText().includes('No internet connection'), 'offline banner in server mode');
    await t.fire('online');
    assert(t.noticeText().includes('cannot reach the server'), 'back online with the server down: unreachable banner');
    t.health = true;
    t.sandbox.serverLiveSyncTick = async () => {};
    assert((await t.sandbox.retryMobileConnection()) === true, 'Retry succeeds once the server answers');
    assert(t.notice() === null, 'the banner is gone after a good sync');
  });

  await check('guard: server mode offline at boot still gets the banner from init once the mode is known', async () => {
    const t = await phone({ serverMode: true, signedIn: true, health: false, online: false });
    assert(t.noticeText().includes('No internet connection'), `boot banner in server mode: ${t.noticeText().slice(0, 140)}`);
  });

  if (failed) { console.log(`\n${failed} check(s) failed`); process.exit(1); }
  console.log('\nall checks passed');
})().catch(error => { console.error(error); process.exit(1); });
