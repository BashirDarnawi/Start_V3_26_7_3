// Bug hunt round 2 (f11b-refresh-normalization): lists installed outside the driver poll.
// src-main-53#1: the driver poll skipped any download equal to the payload IT installed last, so lists
//   that Refresh, a manual Sync or the ads refresh installed stayed when the server went back to that
//   payload (a job unassigned or deleted again): the job stayed on the driver's list for good.
// src-main-56#2: Refresh installed raw receipts and customers (no phones[] for an old {phone}
//   customer, 'IN-PROGRESS' instead of 'In Progress'), and the next poll did not repair them.
// src-main-62#3: the ads refresh after a delivery completion or cancel installed raw old-format ads,
//   so the same customer showed other money until the next full reload.
// Authoritative src/ fragments in a vm sandbox; a fake server, no network, no real data.
const assert = require('node:assert/strict');
const loadBrowserSource = require('../helpers/load-browser-source.js');

let passed = 0;
let failed = 0;
async function check(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  PASS  ${name}`);
  } catch (error) {
    failed += 1;
    console.error(`  FAIL  ${name}\n${error && error.stack ? error.stack : error}`);
  }
}
const plain = value => JSON.parse(JSON.stringify(value));
// The test DOM has no innerHTML: render with a plain escaper (as scripts/test-review-regressions.js does).
const plainEscape = value => (value === null || value === undefined ? '' : String(value)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;'));

// A driver's phone against a fake server, as driverSyncFixture in scripts/test-sync-persistence-work.js.
function driverFixture() {
  const f = loadBrowserSource();
  f.sandbox.isServerModeEnabled = () => true;
  f.state.serverMode = true;
  f.sandbox.__renders = [];
  f.run('SERVER_API.liveSyncEnabled = true; SERVER_API.liveSyncConcurrency = 4; _serverLiveSync.lastUsersSyncAt = Date.now();'
    + ' RenderQueue.schedule = reason => { globalThis.__renders.push(reason); };');
  f.sandbox.refreshServerDataCompatibility = async () => null;
  // The permissions of the app's own "Delivery Driver" preset.
  const driver = { id: 'drv1', name: 'Driver', role: 'Delivery',
    permissions: { deliveries: ['viewOwn', 'accept', 'complete', 'markCollected'], ads: ['viewOwn'], customers: ['viewOwn', 'viewContacts'] } };
  f.state.currentUser = driver; f.state.users = [driver];
  f.state.ads = []; f.state.receipts = []; f.state.customers = [];
  f.sandbox.refreshCurrentUserPermissions = async () => false;
  f.sandbox.updateSyncIndicator = () => {};
  f.sandbox.__now = Date.UTC(2026, 9, 2, 9, 0, 0);
  f.run('Date.now = () => globalThis.__now;');
  let version = 1000;
  // held: while an array, list reads answer late (each pushes its release); the rows are those of the call.
  const server = { ads: [], receipts: [], customers: [], held: null };
  server.put = (collection, row) => {
    version += 1;
    server[collection] = server[collection].filter(old => old.id !== row.id).concat({ ...row, _lastModified: version });
  };
  server.drop = (collection, id) => { server[collection] = server[collection].filter(row => row.id !== id); };
  const newest = rows => rows.reduce((max, row) => Math.max(max, row._lastModified), 0);
  f.sandbox.apiJson = async requestPath => {
    if (requestPath.startsWith('/api/sync/watermarks')) {
      return { watermarks: { ads: newest(server.ads), receipts: newest(server.receipts), customers: newest(server.customers) }, dataCompatibilityVersion: 3 };
    }
    if (requestPath.startsWith('/api/users')) return [driver];
    const url = new URL(`http://test${requestPath}`);
    const collection = decodeURIComponent(url.pathname.split('/')[3]);
    const rows = Array.isArray(server[collection]) ? server[collection] : [];  // nothing else is visible to a driver here
    const page = rows.map((row, i) => ({ id: row.id, data: { ...row }, createdAt: 1000 + i, lastModified: row._lastModified, deleted: false }))
      .reverse().slice(0, Number(url.searchParams.get('limit')));
    if (server.held) return new Promise(resolve => server.held.push(() => resolve(page)));
    return page;
  };
  const job = (id, deliveryStatus, extra = {}) => ({ id, recordType: 'receipt', customerId: 'c1', deliveryPersonId: 'drv1', deliveryStatus,
    status: 'Not Paid', isPaid: false, amountUSD: 10, amountLocal: 50, exchangeRate: 5, statusDetail: { notPaidCollection: 'delivery' },
    createdAt: '2026-10-01T08:00:00.000Z', ...extra });
  for (let i = 1; i <= 3; i += 1) {
    server.put('customers', { id: `c${i}`, name: `Customer ${i}`, phones: [`091000000${i}`] });
    server.put('receipts', job(`r${i}`, 'Delivered', { customerId: `c${i}`, status: 'Paid', isPaid: true }));
  }
  server.put('ads', { id: 'a1', customerId: 'c1', amountUSD: 20, receiptAllocations: [], dueAllocations: [], createdAt: '2026-10-01T08:00:00.000Z' });
  // One poll, as the 3 s timer runs it.
  const tick = async () => { const result = await f.sandbox.serverLiveSyncOnce(); f.sandbox.__now += 3000; return result; };
  const ids = collection => Array.from(f.state[collection], row => row.id).sort();
  const serverIds = collection => server[collection].map(row => row.id).sort();
  // Polls for at most two minutes while the row is still on the phone.
  const pollWhileListed = async (collection, id) => {
    for (let i = 0; i < 40 && f.state[collection].some(row => row.id === id); i += 1) await tick();
  };
  return { ...f, server, job, tick, ids, serverIds, pollWhileListed, renders: f.sandbox.__renders };
}

async function main() {
  console.log('f11b-refresh-normalization regressions');

  await check('src-main-53#1: a job that Refresh pulled in, then unassigned by the office, leaves the driver list on the next polls', async () => {
    const f = driverFixture();
    await f.tick();  // the first poll installs r1..r3
    f.server.put('receipts', f.job('r9', 'Needs Delivery'));  // the office assigns r9 to this driver...
    await f.sandbox.refreshDeliveryDashboard();  // ...and the driver taps Refresh before a poll ran
    assert.ok(f.ids('receipts').includes('r9'), 'Refresh shows the new job');
    f.server.drop('receipts', 'r9');  // wrong driver: the office unassigns it; the payload is the first poll's again
    await f.pollWhileListed('receipts', 'r9');
    assert.deepEqual(f.ids('receipts'), f.serverIds('receipts'), 'before: r9 stayed on the driver list after two minutes of polls');
    // The signature still spares identical polls a re-render (dropdowns snapped shut every 3 s).
    f.renders.length = 0;
    for (let i = 0; i < 25; i += 1) await f.tick();  // 75 s: watermark-gated ticks and one forced full download
    assert.deepEqual(f.renders.filter(reason => reason === 'liveSync(delivery)'), [], 'an unchanged payload re-renders nothing');
  });

  await check('src-main-53#1: a poll that finishes while Refresh is still loading leaves no signature that keeps the Refresh lists', async () => {
    const f = driverFixture();
    await f.tick();
    f.server.put('receipts', f.job('r9', 'Needs Delivery'));
    f.server.held = [];
    const refreshing = f.sandbox.refreshDeliveryDashboard();  // its reads see r9 but answer late (weak network)
    const held = f.server.held;
    f.server.held = null;
    f.server.drop('receipts', 'r9');
    await f.tick();  // meanwhile a poll downloads the lists without r9 and finishes
    held.forEach(release => release());
    await refreshing;  // the late answer installs r9
    assert.ok(f.ids('receipts').includes('r9'), 'the late Refresh answer installed r9');
    await f.pollWhileListed('receipts', 'r9');
    assert.deepEqual(f.ids('receipts'), f.serverIds('receipts'), 'before: r9 stayed on the driver list for good');
  });

  await check('src-main-53#1: lists installed by a manual Sync are replaced when the office unassigns a job before the next poll', async () => {
    const f = driverFixture();
    await f.tick();
    f.server.put('receipts', f.job('r9', 'Needs Delivery'));
    let unassigned = false;
    // The office unassigns r9 the moment the Sync's download has landed, before the restarted poller's first poll.
    f.sandbox.forceFullRender = () => { if (!unassigned) { unassigned = true; f.server.drop('receipts', 'r9'); } };
    await f.sandbox.manualSyncData();
    assert.ok(unassigned && f.ids('receipts').includes('r9'), 'the Sync installed r9');
    const firstPoll = f.run('_serverLiveSync.tickPromise');
    if (firstPoll) await firstPoll;
    await f.pollWhileListed('receipts', 'r9');
    assert.deepEqual(f.ids('receipts'), f.serverIds('receipts'), 'before: r9 stayed on the driver list for good');
  });

  await check('src-main-53#1: ads installed by the ads refresh after a delivery change are replaced by the driver poll as well', async () => {
    const f = driverFixture();
    await f.tick();
    f.server.put('ads', { id: 'a9', customerId: 'c2', amountUSD: 15, receiptAllocations: [], dueAllocations: [], createdAt: '2026-10-01T09:00:00.000Z' });
    const result = await f.sandbox.refreshAdsAfterReceiptServerCascade({ id: 'r1', status: 'Paid', isPaid: true });
    assert.equal(result.source, 'server');
    assert.ok(f.ids('ads').includes('a9'), 'the ads refresh installed a9');
    f.server.drop('ads', 'a9');
    await f.pollWhileListed('ads', 'a9');
    assert.deepEqual(f.ids('ads'), f.serverIds('ads'), 'before: a9 stayed in the driver\'s ads for good');
  });

  await check('src-main-56#2: after Refresh an old customer phone and old delivery-status spellings read as after a normal load', async () => {
    const f = driverFixture();
    f.run('Security').escapeHtml = plainEscape;
    // Shapes scripts/test-legacy-data.js keeps supported: a customer saved before phones[] existed, old status spellings.
    f.server.put('customers', { id: 'c7', name: 'Old Shop', phone: '0912345678' });
    f.server.put('receipts', f.job('r7', 'IN-PROGRESS', { customerId: 'c7' }));
    f.server.put('receipts', f.job('r8', 'needs_delivery', { customerId: 'c7' }));
    const card = id => (String(f.sandbox.renderDeliveryDashboard()).split(`data-driver-job="${id}"`)[1] || '').split('</article>')[0];
    const read = () => ({
      phones: (phones => (phones === undefined ? 'missing' : plain(phones)))(f.state.customers.find(row => row.id === 'c7').phones),
      statuses: ['r7', 'r8'].map(id => f.state.receipts.find(row => row.id === id).deliveryStatus),
      markDelivered: card('r7').includes('onclick="openReceiptDeliveryCompletionModal(\'r7\')"'),
      accept: card('r8').includes('onclick="acceptDelivery(\'r8\')"'),
      call: card('r7').includes('href="tel:0912345678"'),
      noPhone: card('r7').includes('No phone')
    });
    const expected = { phones: ['0912345678'], statuses: ['In Progress', 'Needs Delivery'], markDelivered: true, accept: true, call: true, noPhone: false };
    await f.tick();  // a normal load: the poll's replace normalizes
    assert.deepEqual(read(), expected, 'the normal load shows the call link and the job buttons');
    await f.sandbox.refreshDeliveryDashboard();
    assert.deepEqual(read(), expected, 'before: "No phone", no Mark delivered or Accept, raw status after Refresh');
    await f.tick(); await f.tick();
    assert.deepEqual(read(), expected, 'the next polls keep it');
  });

  await check('src-main-62#3: the ads refresh after a delivery completion or cancel shows old-format ads exactly as a normal load does', async () => {
    const f = loadBrowserSource();
    f.sandbox.isServerModeEnabled = () => true;
    f.state.serverMode = true;
    f.state.defaultExchangeRate = 5;
    f.state.customers = [{ id: 'c1', name: 'Customer', phones: [] }];
    f.state.pages = [{ id: 'p1', name: 'Page', customerIds: ['c1'] }];
    f.state.receipts = [{ id: 'r1', customerId: 'c1', status: 'Paid', isPaid: true, amountUSD: 100, amountLocal: 500, exchangeRate: 5,
      createdAt: '2026-03-01T00:00:00.000Z', _lastModified: 40 }];
    // Old-format rows as the server stores them: customer/page instead of customerId/pageId, no allocation
    // arrays, startDate only, and an old delivery-status spelling.
    const serverAds = () => [
      { id: 'old_paid_ad', customer: 'c1', amountUSD: 100, spentUSD: 100, exchangeRate: 9, paymentStatus: 'paid', isPaid: true,
        status: 'Completed', startDate: '2026-03-01T00:00:00.000Z', _lastModified: 50 },
      { id: 'old_job_ad', customer: 'c1', page: 'p1', amountUSD: 30, exchangeRate: 7, paymentStatus: 'not_paid', isPaid: false,
        status: 'Active', deliveryStatus: 'in_progress', startDate: '2026-03-02T00:00:00.000Z', _lastModified: 51 }
    ];
    const normalLoad = serverAds();
    f.sandbox.normalizeLegacyCollectionRecords('ads', normalLoad);  // what login, Sync, deltas and the driver poll install
    const expected = plain(normalLoad);
    f.state.ads = normalLoad;
    const before = f.sandbox.getCustomerStats('c1');
    f.sandbox.apiLoadCollectionAll = async (collection, options) => {
      assert.ok(collection === 'ads' && options && options.forceRefresh === true);
      return serverAds();
    };
    const result = await f.sandbox.refreshAdsAfterReceiptServerCascade({ id: 'r2', customerId: 'c1', status: 'Not Paid', isPaid: false, deliveryStatus: 'Canceled' });
    assert.equal(result.source, 'server');
    const job = f.state.ads.find(ad => ad.id === 'old_job_ad');
    assert.deepEqual({ customerId: job.customerId, pageId: job.pageId, createdAt: job.createdAt, deliveryStatus: job.deliveryStatus },
      { customerId: 'c1', pageId: 'p1', createdAt: '2026-03-02T00:00:00.000Z', deliveryStatus: 'In Progress' }, 'before: raw customer/page, no createdAt, \'in_progress\'');
    assert.deepEqual(plain(f.state.ads), expected, 'the installed ads are the normal load\'s');
    const after = f.sandbox.getCustomerStats('c1');
    assert.deepEqual({ balanceLYD: after.balanceLYD, totalSpentLYD: after.totalSpentLYD }, { balanceLYD: before.balanceLYD, totalSpentLYD: before.totalSpentLYD },
      'before: the same customer\'s balance moved (-610 LYD to -210 LYD) with no data change');
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed > 0) process.exitCode = 1;
}

main().catch(error => { console.error(error); process.exitCode = 1; });
