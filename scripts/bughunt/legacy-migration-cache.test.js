// Bug hunt f08b-legacy-migration-cache, against the authoritative src/ fragments (never the
// generated bundles). Synthetic browser state only: no server, network, credentials or user data.
//   src-main-48#1  the legacy due-row migration divided by the 0.001 sentinel or an unset "1" rate
//   src-main-48#3  a reload restored serverLogsLoadedAt without the server audit trail it describes
//   src-main-48#4  the session plan catalog outlived its session in the localStorage snapshot
'use strict';
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const loadBrowserSource = require('../helpers/load-browser-source.js');

const root = path.resolve(__dirname, '..', '..');
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'src', 'manifest.json'), 'utf8'));
const persistenceSrc = fs.readFileSync(path.join(root, 'src', '06-persistence.js'), 'utf8');

let passed = 0;
let failed = 0;
async function check(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  PASS  ${name}`);
  } catch (error) {
    failed += 1;
    console.log(`  FAIL  ${name}\n        ${String((error && error.message) || error).split('\n').join('\n        ')}`);
  }
}
const plain = value => JSON.parse(JSON.stringify(value));
const settle = async () => { for (let i = 0; i < 20; i += 1) await Promise.resolve(); };

// load-browser-source stubs saveState: the snapshot checks re-evaluate the real one from src/.
function withRealSaveState(f) {
  const at = persistenceSrc.indexOf('function saveState() {');
  assert.ok(at >= 0, 'saveState() not found in src/06-persistence.js');
  f.run(persistenceSrc.slice(at, persistenceSrc.indexOf('\n}\n', at) + 2));
  return f;
}
const snapshotOf = f => JSON.parse(f.sandbox.localStorage.getItem('albayan_complete_state') || 'null');
// A server-mode page that has been working for a while, then saves its snapshot (any edit, sync or pagehide).
function savedSession(prepare) {
  const f = withRealSaveState(loadBrowserSource());
  f.sandbox.isServerModeEnabled = () => true;
  prepare(f.state);
  f.sandbox.saveState();
  const saved = snapshotOf(f);
  assert.ok(saved, 'saveState() wrote no snapshot');
  return saved;
}
// A signed-in server-mode page, as the app runs it after startup.
function signedInServerPage(f) {
  f.state.currentUser = { id: 'admin', role: 'Admin', permissions: {} };
  f.sandbox.isServerModeEnabled = () => true;
  f.run('RenderQueue.schedule = () => {};');
  return f;
}
// The next page load in the same browser: a fresh page, the saved snapshot, then the real loadState().
// (loadState() drops a user without a live session; the reloaded page signs back in with its cookie.)
function reloadWith(snapshot) {
  const next = loadBrowserSource();
  next.sandbox.localStorage.setItem('albayan_complete_state', JSON.stringify(snapshot));
  next.sandbox.loadState();
  return signedInServerPage(next);
}

// ---------- src-main-48#1: legacy due rows never divide by an untrusted rate ----------
// The rowless shape of server/test_deep_scan_round12.py: a Driver ad that owes 500 LYD to delivery receipt r1.
const legacyAd = (rate, extra = {}) => ({ id: 'a1', paymentStatus: 'not_paid', collectionMethod: 'driver',
  linkedDeliveryReceiptId: 'r1', dueAmountToUseLYD: 500, dueAmountToUseUSD: 0, exchangeRate: rate, ...extra });
// 500 LYD at 5: the customer owes $100 on it.
const deliveryReceipt = () => ({ id: 'r1', status: 'Not Paid', isPaid: false, amountLocal: 500, amountUSD: 0,
  exchangeRate: 5, editCount: 0, editHistory: [] });
// The server stores a rate of 0 (or below) as 0.001; old builds defaulted an unknown rate to 1.
const UNTRUSTED_RATES = [0.001, '0.001', 0.0005, 1, '1', '1.0'];

async function bug1() {
  for (const rate of UNTRUSTED_RATES) {
    await check(`#1 rate ${JSON.stringify(rate)}: a live legacy row gets no invented due row and keeps its LYD mirror`, () => {
      const f = loadBrowserSource();
      f.state.defaultExchangeRate = 99;
      const ad = legacyAd(rate);
      f.sandbox.normalizeLegacyCollectionRecords('ads', [ad]);
      assert.deepEqual(plain(ad.dueAllocations), [], `stored due rows: ${JSON.stringify(ad.dueAllocations)}`);
      assert.equal(ad.dueAmountToUseLYD, 500);
      assert.equal(ad.exchangeRate, rate);
    });
  }

  await check('#1 local boot migration: the receipt\'s used due stays $100 at 0.001 and 1 (before: $500,000 and $500)', () => {
    for (const rate of [0.001, 1]) {
      const f = loadBrowserSource();
      f.state.receipts = [deliveryReceipt()];
      f.state.ads = [legacyAd(rate)];
      const before = f.sandbox.getDeliveryReceiptDueUsage('r1').usedDueUSD;
      assert.equal(before, 100, `rate ${rate}: the reader before any migration`);
      f.sandbox.migrateOldDataFormats();
      const after = f.sandbox.getDeliveryReceiptDueUsage('r1');
      assert.equal(after.usedDueUSD, before, `rate ${rate}: the migration moved used due from $${before} to $${after.usedDueUSD}`);
      assert.deepEqual(plain(f.state.ads[0].dueAllocations), [], `rate ${rate}: stored due rows`);
      assert.equal(after.remainingDueUSD, 0);
    }
  });

  await check('#1 server mode: a live delta of the rowless 0.001 ad stays rowless, so the cache agrees with the server', () => {
    const f = loadBrowserSource();
    f.sandbox.isServerModeEnabled = () => true;
    f.run('RenderQueue.schedule = () => {};');
    f.state.receipts = [deliveryReceipt()];
    f.sandbox.applyServerDelta('ads', [legacyAd(0.001, { _lastModified: 10 })]);
    const ad = f.state.ads.find(row => row && row.id === 'a1');
    assert.ok(ad, 'the delta row was not applied');
    assert.deepEqual(plain(ad.dueAllocations), [], `stored due rows: ${JSON.stringify(ad.dueAllocations)}`);
    assert.equal(f.sandbox.getDeliveryReceiptDueUsage('r1').usedDueUSD, 100);
  });

  await check('#1 unchanged: a trusted saved rate still converts, a saved USD mirror is used as is, existing rows are kept', () => {
    const f = loadBrowserSource();
    f.state.defaultExchangeRate = 99;
    const trusted = legacyAd('9.7', { id: 'a_trusted', dueAmountToUseLYD: 97 });
    const atFive = legacyAd(5, { id: 'a_five' });
    const direct = legacyAd(0.001, { id: 'a_direct', dueAmountToUseUSD: 40 });
    const rows = legacyAd(0.001, { id: 'a_rows', dueAllocations: [{ receiptId: 'r1', amountUSD: 12.5 }] });
    f.sandbox.normalizeLegacyCollectionRecords('ads', [trusted, atFive, direct, rows]);
    assert.deepEqual(plain(trusted.dueAllocations), [{ receiptId: 'r1', amountUSD: 10 }]);
    assert.deepEqual(plain(atFive.dueAllocations), [{ receiptId: 'r1', amountUSD: 100 }]);
    assert.deepEqual(plain(direct.dueAllocations), [{ receiptId: 'r1', amountUSD: 40 }]);
    assert.deepEqual(plain(rows.dueAllocations), [{ receiptId: 'r1', amountUSD: 12.5 }]);
  });
}

// ---------- src-main-48#3: a reloaded Audit Logs screen fetches the trail again ----------
async function bug3() {
  const auditRow = id => ({ id, date: new Date().toISOString(), action: 'login', userId: 'admin' });
  const auditSession = () => savedSession(state => {
    state.serverLogs = [auditRow('l1')];
    state.serverLogsLoadedAt = Date.now();  // fetched a moment ago
    state.serverLogsComplete = true;
  });

  await check('#3 the snapshot leaves out the trail\'s load time and completeness along with the trail', () => {
    const saved = auditSession();
    assert.equal('serverLogs' in saved, false, 'the trail itself is server-owned and refetched');
    assert.equal('serverLogsLoadedAt' in saved, false, `snapshot kept serverLogsLoadedAt=${saved.serverLogsLoadedAt} without the trail`);
    assert.equal('serverLogsComplete' in saved, false, `snapshot kept serverLogsComplete=${saved.serverLogsComplete} without the trail`);
  });

  await check('#3 a reload within 15 s of the last fetch asks the server for the trail', async () => {
    const next = reloadWith(auditSession());
    let fetches = 0;
    next.sandbox.apiListAuditLogs = async () => { fetches += 1; return [auditRow('l2')]; };
    await next.sandbox.refreshServerAuditLogs();
    assert.equal(fetches, 1, 'the reloaded screen made no request');
    assert.deepEqual(Array.from(next.sandbox.getVisibleAuditLogs(), row => row.id), ['l2'], 'the reloaded screen shows no entries');
  });

  await check('#3 a snapshot an older build saved (load time kept, trail dropped) still fetches after the reload', async () => {
    const next = reloadWith({ language: 'en', theme: 'light', currentView: 'audit', _storageVersion: 2,
      serverLogsLoadedAt: Date.now(), serverLogsComplete: true });
    let fetches = 0;
    next.sandbox.apiListAuditLogs = async () => { fetches += 1; return [auditRow('l2')]; };
    await next.sandbox.refreshServerAuditLogs();
    assert.equal(fetches, 1, 'the restored load time suppressed the fetch');
    assert.equal(next.state.serverLogs.length, 1);
  });

  await check('#3 unchanged: within one session the 15-second throttle still holds', async () => {
    const page = signedInServerPage(loadBrowserSource());
    let fetches = 0;
    page.sandbox.apiListAuditLogs = async () => { fetches += 1; return [auditRow('l2')]; };
    await page.sandbox.refreshServerAuditLogs();
    await page.sandbox.refreshServerAuditLogs();
    assert.equal(fetches, 1);
    assert.equal(page.state.serverLogs.length, 1);
  });
}

// ---------- src-main-48#4: the plan catalog is fetched once per session ----------
async function bug4() {
  const plan = priceMinor => ({ id: 'svc:ad_maker', serviceIds: ['ad_maker'], priceMinor, currency: 'LYD', durationDays: 30 });
  const planSession = () => savedSession(state => { state.subscriptionPlans = [plan(5000)]; });
  // The admin raised the price after the first session.
  const serveCatalog = next => {
    const calls = { count: 0 };
    next.sandbox.apiGetSubscriptionPlans = async () => { calls.count += 1; return { plans: [plan(7000)] }; };
    return calls;
  };

  await check('#4 the snapshot leaves out the session plan catalog', () => {
    const saved = planSession();
    assert.equal('subscriptionPlans' in saved, false, `snapshot kept ${JSON.stringify(saved.subscriptionPlans)}`);
  });

  await check('#4 a later session asks for today\'s catalog before the hub shows a price (before: 50.00 LYD, no request)', async () => {
    const next = reloadWith(planSession());
    const calls = serveCatalog(next);
    assert.equal(next.sandbox.hubPlanForService('ad_maker'), null, 'until the catalog loads the hub says "Subscribe"');
    next.sandbox.hubEnsurePlansLoaded();
    await settle();
    assert.equal(calls.count, 1, 'no catalog request in the new session');
    assert.equal(next.sandbox.hubPlanForService('ad_maker')?.priceMinor, 7000);
  });

  await check('#4 the Studio wallet "Plan price" top-up preset offers today\'s price in a later session', async () => {
    const next = reloadWith(planSession());
    for (const file of manifest.lazy['studio.js']) next.run(fs.readFileSync(path.join(root, 'src', file), 'utf8'));
    next.sandbox.studioWalletRedraw = () => {};
    const calls = serveCatalog(next);
    next.sandbox.studioWalletPlanPriceMinor();
    await settle();
    assert.equal(calls.count, 1, 'no catalog request in the new session');
    assert.equal(next.sandbox.studioWalletPlanPriceMinor(), 7000);
  });

  await check('#4 a catalog an older build saved is not restored into the next session', async () => {
    const next = reloadWith({ language: 'en', theme: 'light', _storageVersion: 2, subscriptionPlans: [plan(5000)] });
    const calls = serveCatalog(next);
    assert.equal(next.sandbox.hubPlanForService('ad_maker'), null, 'the old snapshot\'s price came back');
    assert.equal((await next.sandbox.refreshSubscriptionPlans())[0]?.priceMinor, 7000);
    assert.equal(calls.count, 1);
  });

  await check('#4 unchanged: within one session the catalog is fetched once, and the paywall still forces a fresh one', async () => {
    const page = signedInServerPage(loadBrowserSource());
    const calls = serveCatalog(page);
    await page.sandbox.refreshSubscriptionPlans();
    await page.sandbox.refreshSubscriptionPlans();
    assert.equal(calls.count, 1);
    await page.sandbox.refreshSubscriptionPlans(true);
    assert.equal(calls.count, 2);
  });
}

async function main() {
  console.log('legacy-migration-cache (bug hunt f08b)');
  await bug1();
  await bug3();
  await bug4();
  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed) process.exit(1);
}

main().catch(error => {
  console.error(error && error.stack ? error.stack : error);
  process.exit(1);
});
