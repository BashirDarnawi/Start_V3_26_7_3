#!/usr/bin/env node
// Bug hunt round 5, src/03-storage-idb.js
//   #6 idbAtomicWrite promised "all commit or none" but never aborted its transaction when put() threw
//      synchronously (Firefox <= 135 refuses an oversized value that way; also DataCloneError). By the
//      spec such a throw does not abort, so the chunks queued before it committed: a refused chunked save
//      left a new chunk 0 under the old meta and old later chunks. The row count still matched, so the
//      next launch loaded the mix without a corruption flag and rows saved earlier were silently gone.
// Runs the authoritative src/ files through the shared loader, never the bundles. IndexedDB is a small
// fake that follows the spec points that matter here: requests run later, in order; a transaction commits
// once nothing is pending; a put() that throws leaves the transaction active; abort() drops every write.
'use strict';
const loadBrowserSource = require('../helpers/load-browser-source.js');

let failed = 0;
function check(name, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}`);
  if (!ok) {
    failed += 1;
    console.log(`     expected: ${JSON.stringify(expected)}`);
    console.log(`     actual:   ${JSON.stringify(actual)}`);
  }
}

const domError = (name, message) => Object.assign(new Error(message || name), { name });
const settle = async () => { for (let i = 0; i < 20; i += 1) await new Promise(resolve => setImmediate(resolve)); };

// One appData store. refuse(value) returns the error put() throws synchronously for that value, or null.
function fakeIndexedDB() {
  const rows = new Map();
  const fake = { rows, refuse: () => null };
  fake.database = {
    transaction() {
      const queue = [];
      const writes = [];
      let active = true;
      const tx = { error: null, oncomplete: null, onerror: null, onabort: null };
      const request = run => {
        if (!active) throw domError('TransactionInactiveError');
        const req = { result: undefined, error: null, onsuccess: null, onerror: null };
        queue.push([req, run]);
        return req;
      };
      setImmediate(() => {
        while (active && queue.length) {
          const [req, run] = queue.shift();
          req.result = run();
          if (req.onsuccess) req.onsuccess({ target: req });
        }
        if (!active) return;
        active = false;
        for (const [key, value] of writes) { if (value === undefined) rows.delete(key); else rows.set(key, value); }
        if (tx.oncomplete) tx.oncomplete({ target: tx });
      });
      tx.objectStore = () => ({
        put(value) {
          const error = fake.refuse(value);
          if (error) throw error; // rethrown to the caller; the transaction stays active
          const copy = structuredClone(value);
          return request(() => { writes.push([copy.key, copy]); return copy.key; });
        },
        delete(key) { return request(() => { writes.push([key, undefined]); }); },
        get(key) { return request(() => (rows.has(key) ? structuredClone(rows.get(key)) : undefined)); }
      });
      tx.abort = () => {
        if (!active) throw domError('InvalidStateError');
        active = false;
        const pending = queue.splice(0);
        setImmediate(() => {
          for (const [req] of pending) { req.error = domError('AbortError'); if (tx.onerror) tx.onerror({ target: req }); }
          if (tx.onabort) tx.onabort({ target: tx });
        });
      };
      return tx;
    }
  };
  return fake;
}

function setup() {
  const fx = loadBrowserSource();
  fx.sandbox.console.error = () => {}; // refused writes log on purpose
  fx.sandbox.console.warn = () => {};
  const fake = fakeIndexedDB();
  fx.sandbox.__fakeDb = fake.database;
  fx.run('db = __fakeDb; STORAGE_CONFIG.CHUNK_SIZE = 2');
  return { fx, fake };
}
const receipts = (prefix, n) => Array.from({ length: n }, (_, i) => ({ id: `${prefix}${i}`, amountUSD: i + 1 }));
const ids = rows => Array.from(rows || [], row => row && row.id);
const storeCopy = fake => JSON.stringify([...fake.rows.entries()].sort(([a], [b]) => (a < b ? -1 : 1)));
const tooLarge = () => domError('UnknownError', 'The serialized value is too large (size=300000000 bytes, max=267386880 bytes).');

(async () => {
  // #6 A chunked save whose second chunk put() throws keeps the previous generation whole.
  {
    const { fx, fake } = setup();
    const saved = receipts('r', 6); // three chunks of two
    check('#6 setup: the first chunked save commits', await fx.sandbox.saveCollectionToIndexedDB('receipts', saved), true);
    await settle();
    const before = storeCopy(fake);
    // Two new receipts are unshifted: r0 and r1 slide into chunk 1, which the browser now refuses.
    fake.refuse = value => (value.type === 'collection_chunk' && value.index === 1 ? tooLarge() : null);
    const result = await fx.sandbox.saveCollectionToIndexedDB('receipts', receipts('n', 2).concat(saved));
    await settle();
    check('#6 the refused save reports false', result, false);
    check('#6 nothing of the refused save commits (no new chunk 0 under the old meta)', storeCopy(fake) === before, true);
    fake.refuse = () => null;
    let loaded = null;
    let loadError = null;
    try { loaded = await fx.sandbox.loadCollectionFromIndexedDB('receipts'); } catch (error) { loadError = error.message; }
    check('#6 the next launch loads every receipt saved before, none silently dropped', { ids: ids(loaded), loadError }, { ids: ids(saved), loadError: null });
    check('#6 the collection is not flagged incomplete', fx.sandbox.isCollectionCorrupted('receipts'), false);
    // (kept) the write queue is not stuck: the next save that fits commits whole.
    const next = receipts('n', 2).concat(saved);
    check('#6 (kept) the next save that fits commits', await fx.sandbox.saveCollectionToIndexedDB('receipts', next), true);
    await settle();
    check('#6 (kept) ...and loads back whole', ids(await fx.sandbox.loadCollectionFromIndexedDB('receipts')), ids(next));
  }

  // #6 idbAtomicWrite itself: a put that throws rolls back the puts queued before it, and the caller gets
  // the original error (not the abort's), so a synchronous quota refusal still marks the quota as hit.
  {
    const { fx, fake } = setup();
    fake.rows.set('keep', { key: 'keep', data: [1] });
    fake.refuse = value => (value.key === 'second' ? domError('DataCloneError', 'could not be cloned') : null);
    let rejected = null;
    try { await fx.sandbox.idbAtomicWrite([{ key: 'first', data: [1] }, { key: 'second', data: [2] }], ['keep']); } catch (error) { rejected = error.name; }
    await settle();
    check('#6 idbAtomicWrite rejects with the put error', rejected, 'DataCloneError');
    check('#6 ...and commits none of its puts or deletes', [...fake.rows.keys()], ['keep']);

    fake.refuse = value => (value.type === 'collection_chunk' && value.index === 2 ? domError('QuotaExceededError', 'quota') : null);
    check('#6 (kept) a synchronous quota refusal returns false', await fx.sandbox.saveCollectionToIndexedDB('ads', receipts('a', 6)), false);
    await settle();
    check('#6 (kept) ...marks the quota as hit (the original error reaches the caller)', fx.run('_idbQuotaHit'), true);
    check('#6 ...and writes no chunk', [...fake.rows.keys()], ['keep']);
  }

  if (failed) { console.log(`\n${failed} check(s) failed`); process.exit(1); }
  console.log('\nall checks passed');
})().catch(error => { console.error(error); process.exit(1); });
