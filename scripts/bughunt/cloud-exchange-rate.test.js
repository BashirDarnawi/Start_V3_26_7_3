// Bughunt regression f13-cloud-exchange-rate: the legacy cloud pull and the default exchange rate.
// Local mode with the legacy cloud sync on: startCloudSync pulls every 5 s, while the remote copy moves
// only on Push Now. mergeCloudData copied the remote's bare defaultExchangeRate over this device's own,
// so a rate just set here went back to the remote's older one on the next pull (the new row stayed the
// newest in the history), and 0, a negative number or text from the remote became the rate. The rate in
// use must follow the merged history's newest live row, as on a server load and a live-sync delta.
// Runs the authoritative src/ fragments (not the generated bundles) with a stubbed fetch: no network.
'use strict';
const assert = require('node:assert/strict');
const loadBrowserSource = require('../helpers/load-browser-source.js');

let passed = 0;
let failed = 0;
const clone = value => JSON.parse(JSON.stringify(value));
const drain = async () => { for (let i = 0; i < 12; i += 1) await new Promise(resolve => setImmediate(resolve)); };
async function check(name, fn) {
  try {
    await fn();
    passed += 1; console.log(`  PASS  ${name}`);
  } catch (error) { failed += 1; console.error(`  FAIL  ${name}\n${error.stack || error}`); }
}

const rateRow = (id, rate, day, extra = {}) => ({
  id, rate, date: `2026-11-${String(day).padStart(2, '0')}T09:00:00.000Z`, userId: 'admin', _lastModified: 1000 + day, _deleted: false, ...extra
});
const emptyStore = extra => ({ ads: [], receipts: [], customers: [], pages: [], logs: [], updatedAt: 1, ...extra });

// One local-mode device with the legacy cloud sync on. The stubbed endpoint answers a GET with
// { record: <store> } as JSONBin does, and a PUT (Push Now) replaces the store.
function cloudDevice({ localRates, localRate, store }) {
  const f = loadBrowserSource();
  f.state.cloudConfig = { enabled: true, endpoint: 'https://cloud.example.test/b/1', apiKey: 'test-key' };
  f.state.exchangeRateHistory = clone(localRates);
  f.state.defaultExchangeRate = localRate;
  const cloud = { store: clone(store), puts: [] };
  f.sandbox.fetch = async (url, options = {}) => {
    if (options.method === 'PUT') {
      cloud.store = JSON.parse(options.body); cloud.puts.push(cloud.store);
      return { ok: true, json: async () => ({}) };
    }
    return { ok: true, json: async () => ({ record: clone(cloud.store) }) };
  };
  // A throw inside the merge is caught by pullFromCloud and only shows as status 'error'; a check that
  // the rate "stayed" would then pass for the wrong reason, so every pull must report success.
  const pull = async () => {
    await f.sandbox.pullFromCloud();
    assert.equal(f.state.cloudSyncStatus, 'success', 'the pull must succeed');
  };
  const newestLiveRow = () => f.state.exchangeRateHistory.filter(row => row && !row._deleted)
    .sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime())[0];
  return { ...f, cloud, pull, newestLiveRow };
}

// The remote store holds 5.00 (pushed earlier); this device then sets today's rate to 7.25 in Settings.
async function deviceAfterLocalRateChange() {
  const device = cloudDevice({
    localRates: [rateRow('rate_old', 5, 1)], localRate: 5,
    store: emptyStore({ defaultExchangeRate: 5, exchangeRateHistory: [rateRow('rate_old', 5, 1)] })
  });
  await device.sandbox.updateExchangeRate('7.25');
  assert.equal(device.state.defaultExchangeRate, 7.25, 'setup: the Settings change took');
  assert.equal(device.newestLiveRow().rate, 7.25, 'setup: the new rate row is the newest');
  return device;
}

async function main() {
  console.log('cloud-exchange-rate: the legacy cloud pull keeps the newest live rate row as the default rate');

  await check('the first pull and the 5-second pull keep a rate just set on this device (the remote still holds 5.00)', async () => {
    const device = await deviceAfterLocalRateChange();
    const timers = [];
    device.sandbox.setInterval = (fn, ms) => { timers.push({ fn, ms }); return 1; };
    device.sandbox.startCloudSync();  // schedules the 5-second pull and runs one at once
    await drain();
    assert.equal(device.state.cloudSyncStatus, 'success', 'the first pull ran');
    assert.equal(device.state.defaultExchangeRate, 7.25, 'before: the first pull put back the remote 5.00');
    assert.equal(timers.length, 1);
    assert.equal(timers[0].ms, 5000);
    assert.equal(timers[0].fn, device.sandbox.pullFromCloud, 'the timer runs the same pull');
    await timers[0].fn();
    assert.equal(device.state.cloudSyncStatus, 'success');
    assert.equal(device.state.defaultExchangeRate, 7.25, 'before: every 5-second pull put back 5.00');
    assert.deepEqual(device.state.exchangeRateHistory.map(row => row.rate).sort(), [5, 7.25], 'both rows stay in the history');
    assert.equal(device.newestLiveRow().rate, device.state.defaultExchangeRate, 'the rate in use matches the newest history row');
  });

  await check('Push Now after those pulls uploads the rate set on this device, so the change is not lost', async () => {
    const device = await deviceAfterLocalRateChange();
    await device.pull();
    await device.sandbox.pushToCloud();
    assert.equal(device.cloud.puts.length, 1);
    assert.equal(device.cloud.puts[0].defaultExchangeRate, 7.25, 'before: the push uploaded the stale 5.00');
    assert.ok(device.cloud.puts[0].exchangeRateHistory.some(row => row.rate === 7.25), 'the new rate row is uploaded');
  });

  await check('a newer rate pushed from another device is still followed; an older row that arrives late does not move it', async () => {
    const device = cloudDevice({
      localRates: [rateRow('rate_old', 5, 1)], localRate: 5,
      store: emptyStore({ defaultExchangeRate: 6.4, exchangeRateHistory: [rateRow('rate_old', 5, 1), rateRow('rate_b', 6.4, 3)] })
    });
    await device.pull();
    assert.equal(device.state.defaultExchangeRate, 6.4, 'the other device\'s newer rate becomes the default');
    // A device that set 5.90 on day 2 pushes later: its row is older than the 6.40 of day 3.
    device.cloud.store = emptyStore({ defaultExchangeRate: 5.9, exchangeRateHistory: [rateRow('rate_old', 5, 1), rateRow('rate_b', 6.4, 3), rateRow('rate_c', 5.9, 2)] });
    await device.pull();
    assert.equal(device.state.exchangeRateHistory.length, 3, 'the late row joins the history');
    assert.equal(device.state.defaultExchangeRate, 6.4, 'before: the remote scalar 5.90 won although its row is older');
  });

  await check('an old payload carrying only defaultExchangeRate (no history) does not put back an older rate over this device\'s newest row', async () => {
    const device = cloudDevice({
      localRates: [rateRow('rate_new', 7.25, 5), rateRow('rate_old', 5, 1)], localRate: 7.25,
      store: { defaultExchangeRate: 5 }
    });
    await device.pull();
    assert.equal(device.state.defaultExchangeRate, 7.25, 'before: the scalar with no time replaced 7.25 by 5.00');
  });

  await check('0, a negative number, text, null, an empty string or "Infinity" from the remote never becomes the rate', async () => {
    for (const junk of [0, -3, 'abc', null, '', 'Infinity']) {
      // With rate rows on both sides, the history decides.
      const withRows = cloudDevice({
        localRates: [rateRow('rate_old', 5, 1)], localRate: 5,
        store: emptyStore({ defaultExchangeRate: junk, exchangeRateHistory: [rateRow('rate_old', 5, 1)] })
      });
      await withRows.pull();
      assert.equal(withRows.state.defaultExchangeRate, 5, `before: a remote rate of ${JSON.stringify(junk)} was taken`);
      // With no rate row anywhere, the remote scalar is the only candidate and is refused.
      const noRows = cloudDevice({ localRates: [], localRate: 5, store: emptyStore({ defaultExchangeRate: junk, exchangeRateHistory: [] }) });
      await noRows.pull();
      assert.equal(noRows.state.defaultExchangeRate, 5, `before: a remote rate of ${JSON.stringify(junk)} was taken`);
      // The receipt form pre-fills state.defaultExchangeRate.toFixed(2): text or null made it throw.
      assert.equal(noRows.state.defaultExchangeRate.toFixed(2), '5.00');
    }
  });

  await check('a deleted or unusable newest row from the remote never sets the rate: the newest live row does', async () => {
    const device = cloudDevice({
      localRates: [rateRow('rate_new', 7.25, 5), rateRow('rate_old', 5, 1)], localRate: 7.25,
      store: emptyStore({ defaultExchangeRate: 9, exchangeRateHistory: [rateRow('rate_old', 5, 1), rateRow('rate_gone', 9, 8, { _deleted: true })] })
    });
    await device.pull();
    assert.equal(device.state.exchangeRateHistory.length, 3, 'the tombstone stays in the array');
    assert.equal(device.state.defaultExchangeRate, 7.25, 'before: the deleted row\'s 9.00 became the rate');
    device.cloud.store = emptyStore({ defaultExchangeRate: 0, exchangeRateHistory: [rateRow('rate_bad', 0, 9)] });
    await device.pull();
    assert.equal(device.state.defaultExchangeRate, 7.25, 'before: 0 became the rate; a refused newest row leaves the rate in use');
  });

  await check('with no rate row on either side, a valid remote rate still reaches this device, as a number', async () => {
    // A new install (rate 0) joining a store that was pushed before any rate was set in Settings.
    const fresh = cloudDevice({ localRates: [], localRate: 0, store: emptyStore({ defaultExchangeRate: 6.8, exchangeRateHistory: [] }) });
    await fresh.pull();
    assert.equal(fresh.state.defaultExchangeRate, 6.8);
    const text = cloudDevice({ localRates: [], localRate: 0, store: { defaultExchangeRate: '6.8' } });
    await text.pull();
    assert.equal(text.state.defaultExchangeRate, 6.8, 'before: the text "6.8" was stored as the rate');
  });

  await check('the record lists still merge last-write-wins, and accounts are never taken from the remote', async () => {
    const device = cloudDevice({
      localRates: [rateRow('rate_old', 5, 1)], localRate: 5,
      store: emptyStore({
        defaultExchangeRate: 5, exchangeRateHistory: [rateRow('rate_old', 5, 1)],
        customers: [
          { id: 'cust_1', name: 'Remote newer', _lastModified: 200 },
          { id: 'cust_2', name: 'Remote older', _lastModified: 250 },
          { id: 'cust_3', name: 'Remote only', _lastModified: 50 }
        ],
        users: [{ id: 'intruder', name: 'Remote account', role: 'Admin' }]
      })
    });
    device.state.customers = [
      { id: 'cust_1', name: 'Local older', _lastModified: 100 },
      { id: 'cust_2', name: 'Local newer', _lastModified: 300 }
    ];
    const usersBefore = clone(device.state.users);
    await device.pull();
    const names = Object.fromEntries(device.state.customers.map(row => [row.id, row.name]));
    assert.deepEqual(names, { cust_1: 'Remote newer', cust_2: 'Local newer', cust_3: 'Remote only' });
    assert.deepEqual(clone(device.state.users), usersBefore);
  });

  console.log(`\n${passed} cloud exchange-rate checks passed; ${failed} failed.`);
  process.exit(failed ? 1 : 0);
}

main().catch(error => { console.error(error); process.exit(1); });
