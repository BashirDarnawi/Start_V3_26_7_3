#!/usr/bin/env node
'use strict';
// Bug hunt round 5, cross-file review of its fixes, src/06-persistence.js (local mode: the localStorage
// snapshot beside IndexedDB):
//   #10 after a mid-session reopen, a snapshot too big for localStorage left the last marked one on disk: the
//       one saved while the connection was gone, holding every collection. IndexedDB went on writing the
//       other collections, and the next launch adopted that old copy of each and wrote it over the newer
//       stored one (a customer added after the reopen was gone). The same when the connection drops again
//       during the flush after the reopen: that recovery save runs without IndexedDB and did not fit either.
//   #12 start-up no longer reads a collection the marked snapshot holds as newest, so nothing checked the
//       stored chunk count before resave(). The writer loops up to it: an invalid one (Infinity, beyond
//       2^53) froze start-up on 'Loading local data…' at every launch.
// The authoritative main-manifest sources run in a vm sandbox (load-browser-source.js); the real
// saveState() is re-evaluated over its stub. For #10 IndexedDB is a Map behind loadCollectionFromIndexedDB /
// saveCollectionToIndexedDB; a "launch" is a fresh sandbox sharing that Map and the saved snapshot, run in
// init()'s local order. For #12 the real reader and writer run over a small spec-like fake IndexedDB.
// Exits 1 on any failed check.

const fs = require('fs');
const path = require('path');
const loadBrowserSource = require('../helpers/load-browser-source.js');

const persistenceSrc = fs.readFileSync(path.resolve(__dirname, '../../src/06-persistence.js'), 'utf8');

let failures = 0;
function check(name, ok, detail = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`);
  if (!ok) {
    failures += 1;
    if (detail) console.log(`      ${detail}`);
  }
}
async function section(name, fn) {
  try { await fn(); } catch (error) { check(`${name} (ran to the end)`, false, error && error.stack); }
}

const plain = value => JSON.parse(JSON.stringify(value));
const ids = rows => Array.from(rows || [], row => row && row.id);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const settle = async () => { for (let i = 0; i < 20; i += 1) await new Promise(resolve => setImmediate(resolve)); };

function fixture() {
  const f = loadBrowserSource();
  const at = persistenceSrc.indexOf('function saveState() {');
  f.run(persistenceSrc.slice(at, persistenceSrc.indexOf('\n}\n', at) + 2));
  f.notes = [];
  f.sandbox.showNotification = (title, message, type) => { f.notes.push({ title, message, type }); };
  f.sandbox.console.error = () => {};  // refused writes and failed reads log on purpose
  f.sandbox.console.warn = () => {};
  for (const name of f.run('PERSISTED_COLLECTIONS')) f.state[name] = [];
  f.state.currentUser = null;
  f.state.logs = [];
  return f;
}
const snapshotOf = f => JSON.parse(f.sandbox.localStorage.getItem('albayan_complete_state') || 'null');
// indexedDB.open that answers only when the test says so.
function fakeOpen(f) {
  const opens = [];
  f.sandbox.indexedDB = f.sandbox.window.indexedDB = { open: () => { const request = {}; opens.push(request); return request; } };
  return opens;
}
const openDatabase = () => ({ objectStoreNames: { contains: () => true }, close() {} });
// localStorage refuses any value longer than `limit` (the origin's quota), as Safari and Chrome do.
function quota(f, limit) {
  const realSet = f.sandbox.localStorage.setItem;
  f.sandbox.localStorage.setItem = (key, value) => {
    if (String(value).length > limit) throw Object.assign(new Error('The quota has been exceeded.'), { name: 'QuotaExceededError' });
    return realSet(key, value);
  };
}

// One page load in init()'s local order, over the shared Map; every write is accepted.
async function launch({ snapshot, store }) {
  const f = fixture();
  if (snapshot) f.sandbox.localStorage.setItem('albayan_complete_state', JSON.stringify(snapshot));
  f.sandbox.loadCollectionFromIndexedDB = async name => (store.has(name) ? plain(store.get(name)) : null);
  f.sandbox.saveCollectionToIndexedDB = async (name, rows) => { store.set(name, plain(rows)); return true; };
  f.run('db = {}');
  await f.sandbox.loadCollectionsFromStorage(f.sandbox.loadState());
  return { f, state: f.state, store };
}

// A session without IndexedDB (iOS dropped it, the reopen stalled): its snapshot is the newest copy.
function offlineSnapshot(collections) {
  const f = fixture();
  f.run('db = null');
  for (const [name, rows] of Object.entries(collections)) f.state[name] = plain(rows);
  f.sandbox.saveState();
  return snapshotOf(f);
}

// A session that loaded IndexedDB, then iOS dropped the connection and the reopen stalls (opens[1]).
async function sessionThatLosesItsConnection(store, refuse) {
  const f = fixture();
  const opens = fakeOpen(f);
  f.run('db = null');
  const boot = f.sandbox.initIndexedDB();
  const database = openDatabase();
  opens[0].onsuccess({ target: { result: database } });
  await boot;
  f.sandbox.loadCollectionFromIndexedDB = async name => (store.has(name) ? plain(store.get(name)) : null);
  f.sandbox.saveCollectionToIndexedDB = async (name, rows) => {
    if (refuse(name)) return false;
    store.set(name, plain(rows));
    return true;
  };
  await f.sandbox.loadCollectionsFromStorage(f.sandbox.loadState());
  f.sandbox.window.__albayanInitSettled = true;
  database.onclose();  // 03-storage-idb.js: db = null, and a new connection is asked for
  return { f, opens };
}

const ADMIN = { id: 'user_1700000000000_admin', name: 'Owner', email: 'owner@example.com', role: 'Admin', passwordHash: 'h', salt: 's', passwordAlgo: 'pbkdf2-sha256', passwordIterations: 1 };
const C0 = { id: 'cust_1700000000000_c0', name: 'C0', phones: [] };
const C1 = { id: 'cust_1700000000001_c1', name: 'C1, added while the connection was gone', phones: [] };
const C1B = { id: 'cust_1700000000003_c1b', name: 'C1b, added after the reopen', phones: [] };
const C2 = { id: 'cust_1700000000002_c2', name: 'C2, added after the reopen', phones: [] };
const R1 = { id: 'receipt_1700000000000_r1', amountUSD: 10 };
const R_GAP = { id: 'receipt_1700000000001_gap', amountUSD: 20 };
// A receipt photo is stored in the record as image data: with it the snapshot no longer fits localStorage.
const BIG = { id: 'receipt_1700000000009_big', amountUSD: 5, photos: ['data:image/jpeg;base64,' + 'A'.repeat(200000)] };
const LIMIT = 150000;
const AD1 = { id: 'ad_1700000000001_a1', amountUSD: 10 };
const AD2 = { id: 'ad_1700000000002_a2', amountUSD: 20 };
const AD3 = { id: 'ad_1700000000003_a3', amountUSD: 30 };

// ------------------------------------------------------------------ #12: a spec-like IndexedDB (appData)
const domError = (name, message) => Object.assign(new Error(message || name), { name });
function fakeIndexedDB() {
  const rows = new Map();
  const fake = { rows };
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
        put(value) { const copy = structuredClone(value); return request(() => { writes.push([copy.key, copy]); return copy.key; }); },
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

// A launch whose marked snapshot holds the newest ads (saved without IndexedDB) over a store whose ads meta
// carries `chunkCount` (or an older copy the real writer saved). Chunks of 2 rows keep the layouts small.
async function bootOverStoredAds({ chunkCount, olderAds = null, newestAds = [AD1, AD2, AD3] }) {
  const f = fixture();
  const fake = fakeIndexedDB();
  f.sandbox.__fakeDb = fake.database;
  f.run('db = __fakeDb; STORAGE_CONFIG.CHUNK_SIZE = 2');
  if (olderAds) await f.sandbox.saveCollectionToIndexedDB('ads', plain(olderAds));
  const metaKey = f.run("getCollectionMetaKey('ads')");
  if (chunkCount !== undefined) fake.rows.set(metaKey, { key: metaKey, type: 'collection_meta', collection: 'ads', chunkSize: 2, chunkCount, recordCount: 4, updatedAt: 1 });
  // The writer asks for one key per old chunk it deletes: stop a runaway loop here (a browser has no such stop).
  f.run(`(() => {
    const real = getCollectionChunkKey;
    globalThis.__adsChunkKeys = 0;
    getCollectionChunkKey = function (name, ...rest) {
      if (name === 'ads' && ++globalThis.__adsChunkKeys > 200000) throw new Error('RUNAWAY');
      return real(name, ...rest);
    };
  })()`);
  f.sandbox.localStorage.setItem('albayan_complete_state', JSON.stringify(offlineSnapshot({ users: [ADMIN], ads: newestAds })));
  const started = Date.now();
  await f.sandbox.loadCollectionsFromStorage(f.sandbox.loadState());
  await settle();
  const boot = {
    f, fake, metaKey, ms: Date.now() - started, chunkKeys: f.run('__adsChunkKeys'),
    protectedAds: f.sandbox.isCollectionCorrupted('ads'),
    warned: f.notes.some(n => n.title === 'Data Safety Warning' && /"ads"/.test(n.message)),
    memory: ids(f.state.ads), stored: null, storedError: null
  };
  // Read back only a copy the reader accepts (it reads every chunk of a huge but safe count too).
  if (chunkCount === undefined || chunkCount <= 1000) {
    try { boot.stored = ids(await f.sandbox.loadCollectionFromIndexedDB('ads')); } catch (error) { boot.storedError = error.code || error.message; }
  }
  return boot;
}

async function main() {
  // ---------------------------------------------------------------- #10
  await section('after a mid-session reopen the snapshot no longer fits localStorage', async () => {
    const store = new Map([['users', [ADMIN]], ['receipts', [R1]], ['customers', [C0]]]);
    let refuseReceipts = false;
    const { f, opens } = await sessionThatLosesItsConnection(store, name => refuseReceipts && name === 'receipts');
    await f.sandbox.addRecord(f.state.customers, plain(C1));
    await f.sandbox.addRecord(f.state.receipts, plain(R_GAP));
    const s1 = snapshotOf(f) || {};
    check('#10 (setup): while the connection is gone the snapshot holds every collection, marked newest',
      !!s1._collectionsInline && same(ids(s1.customers), [C1.id, C0.id]) && same(ids(s1.receipts), [R_GAP.id, R1.id]) && Array.isArray(s1.users));

    quota(f, LIMIT);
    await f.sandbox.addRecord(f.state.receipts, plain(BIG));  // too big for the snapshot: it stays as it was
    refuseReceipts = true;                                    // ...and IndexedDB refuses that big write (quota)
    opens[1].onsuccess({ target: { result: openDatabase() } });  // the reopen succeeds: recover() saves at once
    await settle();
    const afterReopen = snapshotOf(f) || {};
    check('#10 (kept): before any IndexedDB write the refused save leaves the whole marked snapshot (its edits\' only copy)',
      !!afterReopen._collectionsInline && same(ids(afterReopen.customers), [C1.id, C0.id]) && same(ids(afterReopen.receipts), [R_GAP.id, R1.id]),
      JSON.stringify({ marked: !!afterReopen._collectionsInline, customers: ids(afterReopen.customers), receipts: ids(afterReopen.receipts) }));

    await f.sandbox.flushDirtyCollections();  // writes every collection but the receipts
    const afterFlush = snapshotOf(f) || {};
    check('#10: once IndexedDB wrote the customers and users, the snapshot left on disk no longer holds them',
      !('customers' in afterFlush) && !('users' in afterFlush),
      JSON.stringify(Object.keys(afterFlush).filter(key => f.run('PERSISTED_COLLECTIONS').includes(key))));
    check('#10 (kept): ...and keeps the unwritten receipts copy (with the receipt added while the connection was gone), marked',
      !!afterFlush._collectionsInline && same(ids(afterFlush.receipts), [R_GAP.id, R1.id]),
      JSON.stringify({ marked: !!afterFlush._collectionsInline, receipts: ids(afterFlush.receipts) }));

    await f.sandbox.addRecord(f.state.customers, plain(C2));
    await f.sandbox.flushDirtyCollections();
    check('#10 (setup): IndexedDB holds the customer added after the reopen', same(ids(store.get('customers')), [C2.id, C1.id, C0.id]),
      JSON.stringify(ids(store.get('customers'))));

    const next = await launch({ snapshot: snapshotOf(f), store: new Map(store) });
    check('#10: the next launch keeps the customer added after the reopen', same(ids(next.state.customers), [C2.id, C1.id, C0.id]),
      JSON.stringify(ids(next.state.customers)));
    check('#10: ...and never writes the old snapshot copy over the stored customers', same(ids(next.store.get('customers')), [C2.id, C1.id, C0.id]),
      JSON.stringify(ids(next.store.get('customers'))));
    check('#10 (kept): ...and still has the receipt added while the connection was gone, from the snapshot',
      same(ids(next.state.receipts), [R_GAP.id, R1.id]) && same(ids(next.store.get('receipts')), [R_GAP.id, R1.id]),
      JSON.stringify({ memory: ids(next.state.receipts), stored: ids(next.store.get('receipts')) }));
  });

  await section('a collection IndexedDB wrote is changed again before the snapshot save that follows the flush', async () => {
    const store = new Map([['users', [ADMIN]], ['receipts', [R1]], ['customers', [C0]]]);
    let refuseReceipts = false;
    let editDuringFlush = null;
    const { f, opens } = await sessionThatLosesItsConnection(store, name => {
      if (name === 'customers' && editDuringFlush) Promise.resolve().then(editDuringFlush);
      return refuseReceipts && name === 'receipts';
    });
    await f.sandbox.addRecord(f.state.customers, plain(C1));
    quota(f, LIMIT);
    await f.sandbox.addRecord(f.state.receipts, plain(BIG));
    refuseReceipts = true;
    opens[1].onsuccess({ target: { result: openDatabase() } });
    await settle();
    await f.sandbox.addRecord(f.state.customers, plain(C1B));  // after the reopen; the snapshot cannot take it
    // While the flush writes the other collections, one more customer lands: customers is due again.
    editDuringFlush = () => { editDuringFlush = null; return f.sandbox.addRecord(f.state.customers, plain(C2)); };
    await f.sandbox.flushDirtyCollections();
    check('#10 (setup): IndexedDB holds the customer added after the reopen', ids(store.get('customers')).includes(C1B.id),
      JSON.stringify(ids(store.get('customers'))));
    const onDisk = snapshotOf(f) || {};
    check('#10: the snapshot left on disk drops its older customers copy although customers is due again',
      !('customers' in onDisk), JSON.stringify(ids(onDisk.customers)));
    // The page is killed before the next flush.
    const next = await launch({ snapshot: onDisk, store: new Map(store) });
    check('#10: so a launch right after keeps the customer IndexedDB had written', ids(next.state.customers).includes(C1B.id),
      JSON.stringify(ids(next.state.customers)));
  });

  await section('the connection drops again while the flush after the reopen runs', async () => {
    // The flush writes the customers, then iOS closes the new connection: its recovery save runs without
    // IndexedDB and does not fit either. The page is killed before the next reopen answers.
    const store = new Map([['users', [ADMIN]], ['receipts', [R1]], ['customers', [C0]]]);
    let refuseReceipts = false;
    let dropOn = null;
    const { f, opens } = await sessionThatLosesItsConnection(store, name => {
      if (name === dropOn) { dropOn = null; throw Object.assign(new Error('Connection to Indexed Database server lost'), { name: 'InvalidStateError' }); }
      return refuseReceipts && name === 'receipts';
    });
    await f.sandbox.addRecord(f.state.customers, plain(C1));
    await f.sandbox.addRecord(f.state.receipts, plain(R_GAP));
    quota(f, LIMIT);
    await f.sandbox.addRecord(f.state.receipts, plain(BIG));
    refuseReceipts = true;
    opens[1].onsuccess({ target: { result: openDatabase() } });
    await settle();
    await f.sandbox.addRecord(f.state.customers, plain(C2));
    dropOn = 'pages';  // written after the customers
    await f.sandbox.flushDirtyCollections();
    check('#10 (setup): IndexedDB holds the customer added after the reopen, and the connection is gone again',
      same(ids(store.get('customers')), [C2.id, C1.id, C0.id]) && f.run('db === null') && opens.length === 3,
      JSON.stringify({ stored: ids(store.get('customers')), db: f.run('db === null ? null : "open"'), opens: opens.length }));
    const onDisk = snapshotOf(f) || {};
    check('#10: a save without IndexedDB that does not fit also drops the copies IndexedDB wrote since',
      !('customers' in onDisk), JSON.stringify(ids(onDisk.customers)));
    check('#10 (kept): ...keeps the unwritten receipts copy, marked, and still warns that storage is full',
      !!onDisk._collectionsInline && same(ids(onDisk.receipts), [R_GAP.id, R1.id]) && f.notes.some(n => n.title === 'Storage Full'),
      JSON.stringify({ marked: !!onDisk._collectionsInline, receipts: ids(onDisk.receipts), notes: f.notes.map(n => n.title) }));
    const next = await launch({ snapshot: onDisk, store: new Map(store) });
    check('#10: so the next launch keeps the customer added after the reopen, in memory and stored',
      same(ids(next.state.customers), [C2.id, C1.id, C0.id]) && same(ids(next.store.get('customers')), [C2.id, C1.id, C0.id]),
      JSON.stringify({ memory: ids(next.state.customers), stored: ids(next.store.get('customers')) }));
  });

  await section('IndexedDB refuses a changed collection while the snapshot holds its newer copy', async () => {
    // Start-up adopts the snapshot's newest receipts but IndexedDB refuses them: saves keep a marked snapshot.
    const store = new Map([['users', [ADMIN]], ['receipts', [R1]], ['customers', [C0]]]);
    let refuseCustomers = false;
    const f = fixture();
    f.sandbox.localStorage.setItem('albayan_complete_state', JSON.stringify(offlineSnapshot({ users: [ADMIN], receipts: [R_GAP, R1], customers: [C0] })));
    f.sandbox.loadCollectionFromIndexedDB = async name => (store.has(name) ? plain(store.get(name)) : null);
    f.sandbox.saveCollectionToIndexedDB = async (name, rows) => {
      if (name === 'receipts' || (refuseCustomers && name === 'customers')) return false;
      store.set(name, plain(rows));
      return true;
    };
    f.run('db = {}');
    await f.sandbox.loadCollectionsFromStorage(f.sandbox.loadState());
    f.sandbox.window.__albayanInitSettled = true;
    refuseCustomers = true;  // the device fills up: IndexedDB refuses the customers too
    await f.sandbox.addRecord(f.state.customers, plain(C1B));
    await f.sandbox.flushDirtyCollections();
    const held = snapshotOf(f) || {};
    check('#10 (setup): the marked snapshot holds the customer IndexedDB refused', !!held._collectionsInline && same(ids(held.customers), [C1B.id, C0.id]),
      JSON.stringify({ marked: !!held._collectionsInline, customers: ids(held.customers) }));
    // localStorage is full too: the next save does not fit, not even without its audit-log lines.
    f.state.logs = [];
    f.sandbox.saveState();
    quota(f, JSON.stringify(snapshotOf(f)).length + 20);
    await f.sandbox.addRecord(f.state.customers, plain({ ...C2, name: 'C2, a save that no longer fits localStorage' }));
    const onDisk = snapshotOf(f) || {};
    check('#10 (setup): that save was refused', !ids(onDisk.customers).includes(C2.id), JSON.stringify(ids(onDisk.customers)));
    const next = await launch({ snapshot: onDisk, store: new Map(store) });
    check('#10 (kept): a save that no longer fits keeps the snapshot\'s copy of a collection IndexedDB never wrote since',
      same(ids(next.state.customers), [C1B.id, C0.id]), JSON.stringify(ids(next.state.customers)));
  });

  // ---------------------------------------------------------------- #12
  for (const [label, chunkCount] of [['Infinity', Infinity], ['2^53 + 2', 2 ** 53 + 2], ['Number.MAX_VALUE', Number.MAX_VALUE], ["the string '1e300'", '1e300'], ['2^40', 2 ** 40]]) {
    await section(`the stored ads meta holds chunkCount ${label}`, async () => {
      const boot = await bootOverStoredAds({ chunkCount });
      check(`#12: start-up never loops over a stored chunkCount of ${label}`, boot.chunkKeys === 0, `chunk keys asked for: ${boot.chunkKeys}, ${boot.ms} ms`);
      check(`#12: ...the stored ads are protected and the Data Safety Warning names them (${label})`, boot.protectedAds && boot.warned,
        JSON.stringify({ protected: boot.protectedAds, notes: boot.f.notes.map(n => n.title) }));
      check(`#12 (kept): ...this session still shows the snapshot's newest ads (${label})`, same(boot.memory, [AD1.id, AD2.id, AD3.id]), JSON.stringify(boot.memory));
      const meta = boot.fake.rows.get(boot.metaKey);
      check(`#12 (kept): ...and nothing is written over the stored copy (${label})`, !!meta && meta.chunkCount === chunkCount && boot.fake.rows.size === 1 + [...boot.fake.rows.keys()].filter(k => !/^collection:ads/.test(k)).length,
        JSON.stringify([...boot.fake.rows.keys()].filter(k => /^collection:ads/.test(k))));
    });
  }

  await section('the stored ads copy is valid', async () => {
    // An older five-row copy in three chunks: the newest copy (two chunks) replaces it whole.
    const chunked = await bootOverStoredAds({ olderAds: [AD3, AD2, AD1, { id: 'ad_1700000000004_a4' }, { id: 'ad_1700000000005_a5' }] });
    check('#12 (kept): a valid chunked copy is replaced by the snapshot\'s newest one, unprotected and without a warning',
      same(chunked.stored, [AD1.id, AD2.id, AD3.id]) && !chunked.protectedAds && !chunked.warned && chunked.storedError === null,
      JSON.stringify({ stored: chunked.stored, error: chunked.storedError, protected: chunked.protectedAds, warned: chunked.warned }));
    // A large count a real workspace could hold (1000 chunks) is still cleaned up and written.
    const large = await bootOverStoredAds({ chunkCount: 1000 });
    check('#12 (kept): a large but possible chunk count is still written over', same(large.stored, [AD1.id, AD2.id, AD3.id]) && !large.protectedAds,
      JSON.stringify({ stored: large.stored, error: large.storedError, protected: large.protectedAds, chunkKeys: large.chunkKeys }));
    const none = await bootOverStoredAds({});
    check('#12 (kept): with no stored copy the newest one is written', same(none.stored, [AD1.id, AD2.id, AD3.id]) && !none.protectedAds,
      JSON.stringify({ stored: none.stored, error: none.storedError }));
  });

  console.log(failures ? `\n${failures} check(s) failed` : '\nAll checks passed');
  process.exit(failures ? 1 : 0);
}

main().catch(error => { console.error(error); process.exit(1); });
