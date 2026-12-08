#!/usr/bin/env node
/**
 * Bug hunt round 3, src/09-api-auth.js.
 *
 * 1. Request time limit ended at the response headers. In a web browser fetch() settles when the
 *    headers arrive; apiFetch then cancelled its timer and apiJson read the body with no limit. A
 *    body that stalled after the headers never ended: live sync stayed "in flight" and the tab
 *    stopped receiving other users' changes. Now apiFetch reads the body while the timer (and the
 *    navigation abort) can still cancel it.
 * 2. A reply row the request did not itself edit (an ad funded by a settled receipt, company
 *    coverage, customer merge, stop-ad receipts, Meta sync rows) took this device's loaded photos
 *    whatever its version. When another user had replaced the photo in between, the old photo was
 *    shown as the new revision's. Now only an unchanged version keeps the loaded photos; otherwise
 *    the row stays lean and loads its photos again when opened.
 *
 * Loads the authoritative src/ files (the startup manifest), never the generated bundles.
 * Run: node scripts/bughunt/r3-09_api_auth.test.js
 */
'use strict';
const loadBrowserSource = require('../helpers/load-browser-source.js');

let failures = 0;
async function check(name, fn) {
  try { await fn(); console.log(`ok - ${name}`); }
  catch (e) { failures += 1; console.log(`FAIL - ${name}\n  ${e && e.message ? e.message : e}`); }
}
function assert(cond, message) { if (!cond) throw new Error(message); }
const flush = async () => { for (let i = 0; i < 50; i += 1) await Promise.resolve(); };

function fixture() {
  const { sandbox, state, run } = loadBrowserSource();
  Object.assign(sandbox, { AbortController, DOMException });
  sandbox.showNotification = () => {};
  sandbox.render = () => {};
  state.language = 'en';
  return { sandbox, state, run };
}

// A hand-driven clock in place of the helper's no-op timers.
function installClock(sandbox) {
  let nextId = 1;
  const timers = new Map();
  sandbox.setTimeout = (fn, ms) => { const id = nextId++; timers.set(id, { fn, ms }); return id; };
  sandbox.clearTimeout = id => { timers.delete(id); };
  return {
    pending: () => [...timers.values()],
    fire(ms) {
      for (const [id, timer] of [...timers]) {
        if (timer.ms === ms) { timers.delete(id); timer.fn(); }
      }
    }
  };
}

// A response whose headers arrived; the body is read by text().
function response(textImpl) {
  return {
    ok: true, status: 200, statusText: 'OK', bodyUsed: false,
    headers: { get: () => null },
    text: textImpl
  };
}

function settleFixture({ localVersion, replyVersion }) {
  const f = fixture();
  f.run('SERVER_API.enabled = true');
  f.state.receipts = [{ id: 'r1', _lastModified: 5 }];
  f.state.ads = [{ id: 'ad1', _lastModified: localVersion, adPhotos: ['data:image/png;base64,OLD'], _mediaOmitted: false }];
  f.sandbox.fetch = async () => response(async () => JSON.stringify({
    receipt: { id: 'r1', lastModified: 6, data: { id: 'r1', _lastModified: 6 } },
    updatedAds: [{ id: 'ad1', lastModified: replyVersion, data: { id: 'ad1', _lastModified: replyVersion, _mediaOmitted: true, _photoCount: 1 } }]
  }));
  return f;
}

async function main() {
  await check('a body that stalls after the headers is cancelled by the request time limit', async () => {
    const f = fixture();
    const clock = installClock(f.sandbox);
    let signal = null;
    f.sandbox.fetch = async (url, opts) => {
      signal = opts.signal;
      // Headers are here; the body never completes unless the request is aborted.
      return response(() => new Promise((resolve, reject) => {
        opts.signal.addEventListener('abort', () => {
          const error = new Error('The operation was aborted');
          error.name = 'AbortError';
          reject(error);
        });
      }));
    };
    let outcome = 'pending';
    let caught = null;
    f.sandbox.apiJson('/api/sync/watermarks', { method: 'GET' }, { timeoutMs: 15000 })
      .then(() => { outcome = 'resolved'; }, e => { outcome = 'rejected'; caught = e; });
    await flush();
    assert(signal, 'fetch was not called');
    assert(outcome === 'pending', `the request ended before the time limit (${outcome})`);
    assert(clock.pending().some(timer => timer.ms === 15000),
      'the 15 s timer was cancelled at the headers: nothing can end a stalled body');
    clock.fire(15000);
    await flush();
    assert(signal.aborted === true, 'the time limit did not abort the request');
    assert(outcome === 'rejected', `the stalled body still hangs after the time limit (${outcome})`);
    assert(caught && caught.name === 'AbortError', `expected a timeout (AbortError), got ${caught && caught.name}`);
  });

  await check('a write whose body stalls after the headers is not sent a second time', async () => {
    const f = fixture();
    const clock = installClock(f.sandbox);
    let sends = 0;
    f.sandbox.fetch = async (url, opts) => {
      sends += 1;
      return response(() => new Promise((resolve, reject) => {
        opts.signal.addEventListener('abort', () => {
          const error = new Error('The operation was aborted');
          error.name = 'AbortError';
          reject(error);
        });
      }));
    };
    let caught = null;
    f.sandbox.withRetry(() => f.sandbox.apiJson('/api/collections/receipts', { method: 'POST', body: { id: 'r9' } }, { timeoutMs: 15000 }))
      .catch(e => { caught = e; });
    await flush();
    clock.fire(15000);
    await flush();
    assert(caught && caught.name === 'AbortError' && caught.noRetry === true, 'the stalled write did not end as a no-retry timeout');
    assert(sends === 1, `the answered write was sent ${sends} times`);
  });

  await check('a complete body is returned as before and the timer is cancelled afterwards', async () => {
    const f = fixture();
    const clock = installClock(f.sandbox);
    let reads = 0;
    f.sandbox.fetch = async () => response(async () => { reads += 1; return '{"ads":7}'; });
    const data = await f.sandbox.apiJson('/api/sync/watermarks', { method: 'GET' }, { timeoutMs: 15000 });
    assert(data && data.ads === 7, `wrong parsed body: ${JSON.stringify(data)}`);
    assert(reads === 1, `the body was read ${reads} times`);
    assert(!clock.pending().some(timer => timer.ms === 15000), 'the request timer was left armed after the body');
    const resp = await f.sandbox.apiFetch('/api/admin/data-integrity', {}, { timeoutMs: 120000 });
    const viaJson = await resp.json();
    assert(viaJson && viaJson.ads === 7, 'response.json() no longer returns the body to a direct apiFetch caller');
    assert(await resp.text() === '{"ads":7}', 'response.text() no longer returns the body');
  });

  await check('a funded ad changed by someone else does not get this device\'s old photo', async () => {
    const f = settleFixture({ localVersion: 1, replyVersion: 3 });
    const result = await f.sandbox.apiSettleReceipt({ receiptId: 'r1', idempotencyKey: 'k1', expectedLastModified: 5, data: {} });
    const ad = result.updatedAds[0].data;
    assert(!Object.prototype.hasOwnProperty.call(ad, 'adPhotos'), `old photo bytes were attached to the newer revision: ${JSON.stringify(ad.adPhotos)}`);
    assert(ad._mediaOmitted === true, 'the newer revision was marked as holding its photos');
    assert(f.sandbox.isEntityMediaHydrated('ads', ad) === false, 'the row must load its photos again when opened');
  });

  await check('a funded ad still at the loaded version keeps its loaded photo', async () => {
    const f = settleFixture({ localVersion: 3, replyVersion: 3 });
    const result = await f.sandbox.apiSettleReceipt({ receiptId: 'r1', idempotencyKey: 'k1', expectedLastModified: 5, data: {} });
    const ad = result.updatedAds[0].data;
    assert(Array.isArray(ad.adPhotos) && ad.adPhotos[0] === 'data:image/png;base64,OLD', 'the same-version photo was dropped');
    assert(ad._mediaOmitted === false, 'the same-version row is not marked as holding its photos');
  });

  await check('the receipt the request itself edited still keeps the photo it just sent', async () => {
    const f = settleFixture({ localVersion: 1, replyVersion: 3 });
    f.sandbox.fetch = async () => response(async () => JSON.stringify({
      receipt: { id: 'r1', lastModified: 6, data: { id: 'r1', _lastModified: 6, _mediaOmitted: true, _photoCount: 1 } },
      updatedAds: []
    }));
    const result = await f.sandbox.apiSettleReceipt({
      receiptId: 'r1', idempotencyKey: 'k2', expectedLastModified: 5, data: { photos: ['data:image/png;base64,NEW'] }
    });
    const receipt = result.receipt.data;
    assert(Array.isArray(receipt.photos) && receipt.photos[0] === 'data:image/png;base64,NEW', 'the edited receipt lost the photo this request saved');
  });

  if (failures) { console.log(`\n${failures} check(s) failed`); process.exit(1); }
  console.log('\nall checks passed');
}
main().catch(e => { console.error(e); process.exit(1); });
