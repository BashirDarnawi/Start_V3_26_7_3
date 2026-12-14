#!/usr/bin/env node
/**
 * Bug hunt round 5, src/09-api-auth.js.
 *
 * 14. Since round 3 the request time limit covers the whole body, but opening a record's photos (Edit,
 *     the photo viewers) and the full-record reloads after a conflict kept the 15 s set when the limit
 *     ended at the headers. A receipt or ad with several photos on a slow link was cut off mid-download
 *     on every tap, so it could not be opened for Edit at all. A full record of a photo collection now
 *     gets the 90 s media budget (as Ads Studio creatives and photo uploads already do); a body that
 *     stalls still ends at that limit; records of other collections keep 15 s.
 * 15. The users list handed out its cached row objects. state.users held them, a permission toggle
 *     changed the cached row in place, and when the server refused the save, the reload asked for by
 *     the failure was served from the cache: the refused grant stayed on screen, and the next toggle
 *     got a false "Changed by another manager". Callers now get copies.
 * 16. A full load (manual Sync) read the 30 s users cache: a driver created on another device moments
 *     earlier stayed missing although the app said "Data refreshed successfully". The full load now
 *     reads past the cache; when that read fails, the last list still covers it, as before.
 *
 * Loads the authoritative src/ files (the startup manifest), never the generated bundles.
 * Run: node scripts/bughunt/r5-09_api_auth.test.js
 */
'use strict';
const assert = require('node:assert/strict');
const loadBrowserSource = require('../helpers/load-browser-source.js');

let failures = 0;
async function check(name, fn) {
  try { await fn(); console.log(`ok - ${name}`); }
  catch (e) { failures += 1; console.log(`FAIL - ${name}\n  ${e && e.message ? e.message : e}`); }
}
const plain = value => JSON.parse(JSON.stringify(value));
// Lets every pending promise chain (apiFetch, apiJson, the debounced PATCH) run to its next await.
const drain = async () => { for (let i = 0; i < 12; i += 1) await new Promise(resolve => setImmediate(resolve)); };

function fixture() {
  const { sandbox, state, run } = loadBrowserSource();
  Object.assign(sandbox, { AbortController, DOMException });
  sandbox.showNotification = () => {};
  sandbox.render = () => {};
  state.language = 'en';
  state.serverMode = true;
  return { sandbox, state, run };
}

// A hand-driven clock in place of the helper's no-op timers.
function installClock(sandbox) {
  let nextId = 1;
  const timers = new Map();
  sandbox.setTimeout = (fn, ms) => { const id = nextId++; timers.set(id, { fn, ms }); return id; };
  sandbox.clearTimeout = id => { timers.delete(id); };
  return {
    limits: () => [...timers.values()].map(timer => timer.ms),
    fire(ms) {
      for (const [id, timer] of [...timers]) {
        if (timer.ms === ms) { timers.delete(id); timer.fn(); }
      }
    }
  };
}

// A response whose headers arrived; the body is read by text().
function response(textImpl, status = 200) {
  return {
    ok: status >= 200 && status < 300, status, statusText: status === 200 ? 'OK' : 'Error', bodyUsed: false,
    headers: { get: () => null },
    text: textImpl
  };
}
// A body that arrives only when deliver() is called, or fails when the request is aborted.
function slowBody(opts, json, onStart) {
  return () => new Promise((resolve, reject) => {
    onStart(() => resolve(JSON.stringify(json)));
    opts.signal.addEventListener('abort', () => {
      const error = new Error('The operation was aborted');
      error.name = 'AbortError';
      reject(error);
    });
  });
}

const PHOTOS = [0, 1, 2, 3].map(i => `data:image/jpeg;base64,${'QUJD'.repeat(16)}${i}`);
function receiptHydrationFixture() {
  const f = fixture();
  const clock = installClock(f.sandbox);
  // The list row is lean: its four photos stay on the server until the receipt is opened.
  f.state.receipts = [{ id: 'r1', _lastModified: 5, _mediaOmitted: true, _photoCount: 4 }];
  const io = { deliver: null, urls: [] };
  f.sandbox.fetch = async (url, opts) => {
    io.urls.push(url);
    return response(slowBody(opts, { id: 'r1', lastModified: 5, data: { id: 'r1', _lastModified: 5, photos: PHOTOS } }, d => { io.deliver = d; }));
  };
  const out = { outcome: 'pending', value: null, error: null };
  f.sandbox.ensureEntityMediaLoaded('receipts', 'r1')
    .then(value => { out.outcome = 'resolved'; out.value = value; }, error => { out.outcome = 'rejected'; out.error = error; });
  return { ...f, clock, io, out };
}

const ADMIN = { id: 'admin', name: 'Admin', role: 'Admin', permissions: {} };
const employee = permissions => ({ id: 'emp1', name: 'Employee', role: 'Employee', permissions });
// A server for the full load: every collection empty, and /api/users from `server.users`.
function fullLoadFixture(server, { patchStatus = 503, usersStatus = () => 200 } = {}) {
  const f = fixture();
  f.state.currentUser = { ...ADMIN };
  f.state.users = [f.state.currentUser];
  f.sandbox.apiGetSyncWatermarks = async () => null;
  f.sandbox.apiLoadCollectionAll = async () => [];
  f.sandbox.queueNativeReminderSync = () => {};
  const io = { usersReads: 0, patches: [], notices: [] };
  f.sandbox.showNotification = (title, message, type) => io.notices.push({ title, message, type });
  f.sandbox.fetch = async (url, opts) => {
    if (url === '/api/users' && opts.method === 'GET') {
      io.usersReads += 1;
      const status = usersStatus();
      return response(async () => (status === 200 ? JSON.stringify(server.users) : '{"detail":"Not Found"}'), status);
    }
    if (url === '/api/users/emp1' && opts.method === 'PATCH') {
      io.patches.push(JSON.parse(opts.body));
      return response(async () => '{"detail":"Service Unavailable"}', patchStatus);
    }
    return response(async () => '{}');
  };
  return { ...f, io };
}
const rowOf = (rows, id) => (Array.isArray(rows) ? rows : []).find(u => u && u.id === id);

async function main() {
  // ---- 14 ----
  await check('14: a receipt with four photos that needs 20 s to download still opens (it was cut off at 15 s)', async () => {
    const f = receiptHydrationFixture();
    await drain();
    assert.ok(f.io.deliver, 'the photo download did not start');
    assert.deepEqual(f.io.urls, ['/api/collections/receipts/r1']);
    f.clock.fire(15000);  // 15 s into a slow download that is still moving
    await drain();
    assert.equal(f.out.outcome, 'pending', `the photo download was cut off at 15 s (${f.out.error && f.out.error.name})`);
    f.io.deliver();  // the last bytes arrive at about 20 s
    await drain();
    assert.equal(f.out.outcome, 'resolved', `the receipt did not open: ${f.out.error && f.out.error.message}`);
    assert.deepEqual(plain(f.out.value.photos), PHOTOS, 'the opened receipt lacks its photos');
    assert.deepEqual(plain(f.state.receipts[0].photos), PHOTOS, 'the list row was not given its photos');
  });

  await check('14: a photo download that stalls still ends, at the 90 s media limit', async () => {
    const f = receiptHydrationFixture();
    await drain();
    assert.deepEqual(f.clock.limits(), [90000], `the photo download has limit ${JSON.stringify(f.clock.limits())}, not the 90 s media budget`);
    f.clock.fire(90000);
    await drain();
    assert.equal(f.out.outcome, 'rejected', 'a stalled photo download never ended');
    assert.equal(f.out.error && f.out.error.name, 'AbortError');
  });

  await check('14: a full-record reload of a photo collection gets the media budget; other records keep 15 s', async () => {
    const limitOf = async (collection, options) => {
      const f = fixture();
      const clock = installClock(f.sandbox);
      f.sandbox.fetch = async () => response(() => new Promise(() => {}));
      f.sandbox.apiGetEntity(collection, 'x1', options).catch(() => {});
      await drain();
      return clock.limits();
    };
    for (const collection of ['ads', 'receipts', 'pages', 'clothesProducts', 'adCampaignRequests']) {
      assert.deepEqual(await limitOf(collection), [90000], `${collection}: a conflict reload of the full record was cut off at 15 s`);
    }
    for (const collection of ['customers', 'walletTransactions', 'clothesOrders']) {
      assert.deepEqual(await limitOf(collection), [15000], `${collection}: a record without photos keeps 15 s`);
    }
    assert.deepEqual(await limitOf('ads', { timeoutMs: 5000 }), [5000], 'a caller\'s own limit still wins');
  });

  // ---- 15 ----
  await check('15: a users-list row changed in place does not change what the cached list returns next', async () => {
    const server = { users: [ADMIN, employee({ receipts: ['view'] })] };
    const f = fullLoadFixture(server, { usersStatus: () => (f.io.usersReads > 1 ? 404 : 200) });
    const first = await f.sandbox.apiListUsersForUi();
    rowOf(first, 'emp1').permissions = { receipts: ['view', 'delete'] };  // what the permission editors do
    const cached = await f.sandbox.apiListUsersForUi();
    assert.equal(f.io.usersReads, 1, 'the second read inside 30 s should come from the cache');
    assert.deepEqual(plain(rowOf(cached, 'emp1').permissions), { receipts: ['view'] }, 'the cache returned the change made in place');
    // The stale copy that covers a failed read is not shared either.
    rowOf(cached, 'emp1').permissions = { receipts: ['view', 'delete'] };
    f.run('_usersListCache.timestamp = 0');
    const stale = await f.sandbox.apiListUsersForUi();
    assert.equal(f.io.usersReads, 2, 'an expired cache should be read again');
    assert.deepEqual(plain(rowOf(stale, 'emp1').permissions), { receipts: ['view'] }, 'the stale copy returned the change made in place');
  });

  await check('15: a permission grant the server refused leaves the screen at the reload the failure asks for', async () => {
    const server = { users: [ADMIN, employee({ receipts: ['view'] })] };
    const f = fullLoadFixture(server);
    const clock = installClock(f.sandbox);
    assert.deepEqual(plain(await f.sandbox.serverLoadAllData()), { failed: [], forbidden: [] });
    assert.deepEqual(plain(rowOf(f.state.users, 'emp1').permissions), { receipts: ['view'] });
    f.sandbox.togglePermission('emp1', 'receipts', 'delete', true);
    assert.deepEqual(plain(rowOf(f.state.users, 'emp1').permissions.receipts), ['view', 'delete'], 'the toggle shows at once');
    clock.fire(700);  // the debounced PATCH goes out; the server is restarting (503)
    await drain();
    assert.equal(f.io.patches.length, 1, 'the PATCH was not sent');
    assert.ok(f.io.notices.some(n => /Failed to save user changes/.test(n.message)), 'the refusal was not reported');
    assert.equal(f.run('_serverLiveSync.lastUsersSyncAt'), 0, 'the failure no longer asks for a users reload');
    // The real live-sync tick the failure asks for: its users step runs inside the 30 s cache window.
    f.run('SERVER_API.liveSyncEnabled = true; RenderQueue.schedule = () => {};');
    f.sandbox.refreshServerDataCompatibility = async () => null;
    f.sandbox.refreshCurrentUserPermissions = async () => false;
    f.sandbox.apiLoadCollectionSince = async () => [];
    const before = f.io.usersReads;
    assert.equal((await f.sandbox.serverLiveSyncOnce()).ok, true, 'the live-sync tick failed');
    assert.equal(f.io.usersReads, before, 'the reload inside 30 s should come from the cache');
    assert.deepEqual(plain(rowOf(f.state.users, 'emp1').permissions), { receipts: ['view'] },
      'the reload put the grant the server refused back on screen');
  });

  // ---- 16 ----
  await check('16: a full load (manual Sync) shows a driver created on another device moments earlier', async () => {
    const server = { users: [ADMIN] };
    const f = fullLoadFixture(server);
    assert.deepEqual(plain(await f.sandbox.serverLoadAllData()), { failed: [], forbidden: [] });
    assert.equal(f.io.usersReads, 1);
    server.users = [ADMIN, { id: 'drv9', name: 'New Driver', role: 'Delivery', permissions: {} }];
    // manualSyncData empties the collection caches and runs the same full load.
    assert.deepEqual(plain(await f.sandbox.serverLoadAllData()), { failed: [], forbidden: [] });
    assert.equal(f.io.usersReads, 2, 'the Sync answered the users list from the 30 s cache');
    assert.ok(rowOf(f.state.users, 'drv9'), 'the new driver is missing after "Data refreshed successfully"');
  });

  await check('16: when the full load cannot read the users list, the last list still covers it, as before', async () => {
    const server = { users: [ADMIN, { id: 'drv1', name: 'Driver', role: 'Delivery', permissions: {} }] };
    const f = fullLoadFixture(server, { usersStatus: () => (f.io.usersReads > 1 ? 404 : 200) });
    assert.deepEqual(plain(await f.sandbox.serverLoadAllData()), { failed: [], forbidden: [] });
    f.state.users = [f.state.currentUser];
    assert.deepEqual(plain(await f.sandbox.serverLoadAllData()), { failed: [], forbidden: [] }, 'a failed users read now fails the Sync');
    assert.ok(rowOf(f.state.users, 'drv1'), 'the last users list was not used');
  });

  if (failures) { console.log(`\n${failures} check(s) failed`); process.exit(1); }
  console.log('\nall checks passed');
}
main().catch(e => { console.error(e); process.exit(1); });
