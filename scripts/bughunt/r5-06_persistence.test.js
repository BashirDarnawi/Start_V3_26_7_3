#!/usr/bin/env node
'use strict';
// Bug hunt round 5, src/06-persistence.js (local mode, the localStorage snapshot beside IndexedDB):
//   #8  since b9f7dac a marked snapshot can hold only the collections IndexedDB had not written. A boot
//       whose IndexedDB open was inconclusive adopted it, showed the left-out collections empty, saved a
//       change to one of them as the newest copy without a warning, and the next normal start wrote that
//       one-row copy over the whole stored collection.
//   #9  a collection the marked snapshot held as its newest copy was still read from IndexedDB at start-up.
//       A failed read (a missing chunk, or a dead iOS handle) flagged it and skipped the adoption, so the
//       final save dropped it from the snapshot: the reload the warning asked for lost the offline edits.
//   #10 a mid-session reopen saved the snapshot without its collections and marker before any IndexedDB
//       write succeeded: an edit made while the connection was gone was then in memory only, and a refused
//       flush or a page killed before the write lost it.
// The authoritative main-manifest sources run in a vm sandbox (load-browser-source.js); the real
// saveState() is re-evaluated over its stub. IndexedDB is a Map behind loadCollectionFromIndexedDB /
// saveCollectionToIndexedDB (or the real ones over a dead handle); a "launch" is a fresh sandbox sharing
// that Map and the saved snapshot, run in init()'s local order. Exits 1 on any failed check.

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
const settle = async () => { for (let i = 0; i < 12; i += 1) await new Promise(resolve => setImmediate(resolve)); };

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
const partialOf = snapshot => ((snapshot && snapshot._collectionsInlinePartial) || {}).names || [];
// indexedDB.open that answers only when the test says so.
function fakeOpen(f) {
  const opens = [];
  f.sandbox.indexedDB = f.sandbox.window.indexedDB = { open: () => { const request = {}; opens.push(request); return request; } };
  return opens;
}

// One page load in init()'s local order. refuse(name, f) makes IndexedDB refuse that write; broken maps a
// collection to the rows a failed read still returns (the real reader flags it first). A whole write
// replaces every chunk, so it repairs the read.
async function launch({ snapshot = null, store = new Map(), broken = new Map(), open = true, inconclusive, refuse = () => false } = {}) {
  const f = fixture();
  if (snapshot) f.sandbox.localStorage.setItem('albayan_complete_state', JSON.stringify(snapshot));
  f.sandbox.loadCollectionFromIndexedDB = async name => {
    if (broken.has(name)) {
      f.sandbox.markCollectionCorrupted(name);
      throw Object.assign(new Error(`IndexedDB collection "${name}" is incomplete`), { code: 'IDB_COLLECTION_CORRUPT', partialData: plain(broken.get(name)) });
    }
    return store.has(name) ? plain(store.get(name)) : null;
  };
  f.sandbox.saveCollectionToIndexedDB = async (name, rows) => {
    if (refuse(name, f)) return false;
    store.set(name, plain(rows));
    broken.delete(name);
    return true;
  };
  f.run(open ? 'db = {}' : 'db = null');
  if (inconclusive !== undefined) f.sandbox.window.__albayanIdbOpenInconclusive = inconclusive;
  await f.sandbox.loadCollectionsFromStorage(f.sandbox.loadState());
  // init(): an inconclusive open freezes every collection after the load.
  if (!open && inconclusive === true) for (const name of f.run('PERSISTED_COLLECTIONS')) f.sandbox.markCollectionCorrupted(name);
  f.sandbox.window.__albayanInitSettled = true;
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

const ADMIN = { id: 'user_1700000000000_admin', name: 'Owner', email: 'owner@example.com', role: 'Admin', passwordHash: 'h', salt: 's', passwordAlgo: 'pbkdf2-sha256', passwordIterations: 1 };
const CUSTOMERS = Array.from({ length: 5 }, (_, i) => ({ id: `cust_1700000000000_${i}`, name: `Customer ${i}`, phones: [] }));
const C_NEW = { id: 'cust_1700000009999_new', name: 'Typed during the inconclusive boot', phones: [] };
const R1 = { id: 'receipt_1700000000000_r1', amountUSD: 10 };
const R2 = { id: 'receipt_1700000000001_r2', amountUSD: 20 };
const R3 = { id: 'receipt_1700000000002_r3', amountUSD: 30 };
const PAGE = { id: 'page_1700000000000_p1', name: 'First page' };

async function main() {
  // ---------------------------------------------------------------- #8
  await section('an inconclusive boot adopts a snapshot that holds only some collections', async () => {
    const store = new Map();
    const snapshot0 = offlineSnapshot({ users: [ADMIN], customers: CUSTOMERS });
    // IndexedDB opens but refuses the users write (quota); it writes the customers.
    const a = await launch({ snapshot: snapshot0, store, refuse: name => name === 'users' });
    const snapshotA = snapshotOf(a.f) || {};
    check('#8 (setup): the snapshot keeps only the refused users, marked newest, and IndexedDB holds the 5 customers',
      !!snapshotA._collectionsInline && Array.isArray(snapshotA.users) && !('customers' in snapshotA) && (store.get('customers') || []).length === 5,
      JSON.stringify({ marked: !!snapshotA._collectionsInline, keys: Object.keys(snapshotA).filter(k => k === 'users' || k === 'customers') }));

    // The next open is inconclusive (no answer, blocked or an error).
    const b = await launch({ snapshot: snapshotA, store, open: false, inconclusive: true });
    check('#8 (kept): the inconclusive boot still adopts the snapshot\'s newest users', same(ids(b.state.users), [ADMIN.id]), JSON.stringify(ids(b.state.users)));
    await b.f.sandbox.addRecord(b.state.customers, plain(C_NEW));
    check('#8: a change to a collection the snapshot left out warns that it is not saved',
      b.f.notes.some(n => n.title === 'Changes Not Saved' && /customers/.test(n.message)), JSON.stringify(b.f.notes.map(n => n.title)));
    const snapshotB = snapshotOf(b.f) || {};
    check('#8: ...and the snapshot names that copy incomplete', partialOf(snapshotB).includes('customers'),
      JSON.stringify({ marked: !!snapshotB._collectionsInline, partial: partialOf(snapshotB) }));

    const c = await launch({ snapshot: snapshotB, store });
    check('#8: the next normal start keeps the 5 stored customers', same(ids(c.state.customers), ids(CUSTOMERS)), JSON.stringify(ids(c.state.customers)));
    check('#8: ...and never writes the one-row copy over them', same(ids(store.get('customers')), ids(CUSTOMERS)), JSON.stringify(ids(store.get('customers'))));
    check('#8 (kept): ...and keeps the users', same(ids(c.state.users), [ADMIN.id]));
  });

  await section('an inconclusive boot adopts a snapshot that holds every collection', async () => {
    // A snapshot saved without IndexedDB holds every collection: an empty one there really is empty.
    const store = new Map([['users', [ADMIN]], ['customers', CUSTOMERS], ['pages', []]]);
    const snapshot0 = offlineSnapshot({ users: [ADMIN], customers: CUSTOMERS });
    const b = await launch({ snapshot: snapshot0, store, open: false, inconclusive: true });
    await b.f.sandbox.addRecord(b.state.pages, plain(PAGE));
    check('#8 (kept): the first row of a collection that snapshot holds empty raises no warning', !b.f.notes.some(n => n.title === 'Changes Not Saved'),
      JSON.stringify(b.f.notes.map(n => n.title)));
    const c = await launch({ snapshot: snapshotOf(b.f), store });
    check('#8 (kept): ...and the next normal start keeps it', same(ids(c.state.pages), [PAGE.id]) && same(ids(store.get('pages')), [PAGE.id]),
      JSON.stringify({ memory: ids(c.state.pages), stored: ids(store.get('pages')) }));
  });

  // ---------------------------------------------------------------- #9
  await section('the IndexedDB read of the snapshot\'s newest copy fails at start-up', async () => {
    const snapshot1 = offlineSnapshot({ users: [ADMIN], receipts: [R1, R2, R3] });
    // IndexedDB holds the older [R1, R2] and its receipts copy is missing a chunk: only R1 reads.
    const store = new Map([['users', [ADMIN]], ['receipts', [R1, R2]]]);
    const broken = new Map([['receipts', [R1]]]);
    const two = await launch({ snapshot: snapshot1, store, broken });
    check('#9 (kept): the session holds the newest receipts', same(ids(two.state.receipts), [R1.id, R2.id, R3.id]), JSON.stringify(ids(two.state.receipts)));
    check('#9: the failed read neither protects nor warns about the snapshot\'s newest copy',
      !two.f.sandbox.isCollectionCorrupted('receipts') && !two.f.notes.some(n => /receipts/.test(n.message)), JSON.stringify(two.f.notes.map(n => n.message)));
    check('#9: ...and the newest copy is written to IndexedDB', same(ids(store.get('receipts')), [R1.id, R2.id, R3.id]), JSON.stringify(ids(store.get('receipts'))));
    const three = await launch({ snapshot: snapshotOf(two.f), store, broken });
    check('#9: a reload keeps the newest receipts', same(ids(three.state.receipts), [R1.id, R2.id, R3.id]), JSON.stringify(ids(three.state.receipts)));

    // The same, while IndexedDB also refuses the write (quota): the snapshot keeps the newest copy.
    const refusedStore = new Map([['users', [ADMIN]], ['receipts', [R1, R2]]]);
    const stillBroken = new Map([['receipts', [R1]]]);
    const refused = await launch({ snapshot: snapshot1, store: refusedStore, broken: stillBroken, refuse: name => name === 'receipts' });
    const kept = snapshotOf(refused.f) || {};
    check('#9: a refused write keeps the newest receipts in the snapshot, marked and not named incomplete',
      same(ids(kept.receipts), [R1.id, R2.id, R3.id]) && !!kept._collectionsInline && !partialOf(kept).includes('receipts'),
      JSON.stringify({ receipts: ids(kept.receipts), marked: !!kept._collectionsInline, partial: partialOf(kept) }));
    const again = await launch({ snapshot: kept, store: refusedStore, broken: stillBroken, refuse: name => name === 'receipts' });
    check('#9: ...so the reload the warning asks for still has them', same(ids(again.state.receipts), [R1.id, R2.id, R3.id]), JSON.stringify(ids(again.state.receipts)));
  });

  await section('every IndexedDB transaction throws at start-up (a dead iOS handle)', async () => {
    const snapshot1 = offlineSnapshot({ users: [ADMIN], receipts: [R1, R3] });
    // The real reader and writer over a handle whose every transaction throws.
    const two = fixture();
    two.sandbox.localStorage.setItem('albayan_complete_state', JSON.stringify(snapshot1));
    const opens = fakeOpen(two);
    two.run('db = { transaction() { throw Object.assign(new Error("Connection to Indexed Database server lost"), { name: "InvalidStateError" }); } }');
    await two.sandbox.loadCollectionsFromStorage(two.sandbox.loadState());
    const kept = snapshotOf(two) || {};
    check('#9: the snapshot keeps the newest receipts, marked and not named incomplete',
      same(ids(kept.receipts), [R1.id, R3.id]) && !!kept._collectionsInline && !partialOf(kept).includes('receipts'),
      JSON.stringify({ receipts: ids(kept.receipts), marked: !!kept._collectionsInline, partial: partialOf(kept) }));
    check('#9: ...the dead handle is dropped and a new connection is asked for', two.run('db') === null && opens.length === 1, `opens: ${opens.length}`);
    const store = new Map([['users', [ADMIN]], ['receipts', [R1]]]);
    const three = await launch({ snapshot: kept, store });
    check('#9: the next launch keeps the receipt added while IndexedDB was gone',
      same(ids(three.state.receipts), [R1.id, R3.id]) && same(ids(store.get('receipts')), [R1.id, R3.id]), JSON.stringify(ids(store.get('receipts'))));
  });

  // ---------------------------------------------------------------- #10
  await section('iOS closes the connection mid-session and the reopen succeeds', async () => {
    const store = new Map([['users', [ADMIN]], ['receipts', [R1]]]);
    let refuse = false;
    const f = fixture();
    const opens = fakeOpen(f);
    f.run('db = null');
    const boot = f.sandbox.initIndexedDB();
    const database = { objectStoreNames: { contains: () => true }, close() {} };
    opens[0].onsuccess({ target: { result: database } });
    await boot;
    f.sandbox.loadCollectionFromIndexedDB = async name => (store.has(name) ? plain(store.get(name)) : null);
    f.sandbox.saveCollectionToIndexedDB = async (name, rows) => { if (refuse) return false; store.set(name, plain(rows)); return true; };
    await f.sandbox.loadCollectionsFromStorage(f.sandbox.loadState());
    f.sandbox.window.__albayanInitSettled = true;
    database.onclose();  // 03-storage-idb.js: db = null, and a new connection is asked for
    check('#10 (setup): the connection is dropped and a reopen is asked for', f.run('db') === null && opens.length === 2);
    await f.sandbox.addRecord(f.state.receipts, plain(R2));
    check('#10 (kept): while the connection is gone the snapshot holds the receipt, marked newest',
      same(ids((snapshotOf(f) || {}).receipts), [R2.id, R1.id]) && !!(snapshotOf(f) || {})._collectionsInline);

    refuse = true;  // the new connection refuses the write (quota)
    opens[1].onsuccess({ target: { result: { objectStoreNames: { contains: () => true }, close() {} } } });
    await settle();
    const afterReopen = snapshotOf(f) || {};
    check('#10: the reopen keeps the receipt in the snapshot, marked, until a flush writes it',
      same(ids(afterReopen.receipts), [R2.id, R1.id]) && !!afterReopen._collectionsInline,
      JSON.stringify({ receipts: ids(afterReopen.receipts), marked: !!afterReopen._collectionsInline }));
    await f.sandbox.flushDirtyCollections();
    const afterRefusal = snapshotOf(f) || {};
    check('#10: ...and keeps it after the flush is refused', same(ids(afterRefusal.receipts), [R2.id, R1.id]) && !!afterRefusal._collectionsInline,
      JSON.stringify(ids(afterRefusal.receipts)));
    const next = await launch({ snapshot: afterRefusal, store: new Map(store) });
    check('#10: so a reload keeps the receipt added while the connection was gone', same(ids(next.state.receipts), [R2.id, R1.id]), JSON.stringify(ids(next.state.receipts)));

    refuse = false;
    await f.sandbox.flushDirtyCollections();  // the retry
    const written = snapshotOf(f) || {};
    check('#10 (kept): once a flush writes everything, the snapshot lets every copy and the marker go',
      same(ids(store.get('receipts')), [R2.id, R1.id]) && !('receipts' in written) && !('users' in written) && !written._collectionsInline,
      JSON.stringify(Object.keys(written).filter(k => k === 'receipts' || k === 'users' || k.startsWith('_collections'))));
  });

  await section('a flush meets a dead connection and its own reopen succeeds', async () => {
    const store = new Map([['users', [ADMIN]], ['receipts', [R1]]]);
    let dead = false;
    const one = await launch({ store, refuse: (name, f) => { if (!dead) return false; f.run('_idbConnectionLost = true'); return true; } });
    const opens = fakeOpen(one.f);
    dead = true;
    await one.f.sandbox.addRecord(one.state.receipts, plain(R2));
    await one.f.sandbox.flushDirtyCollections();
    check('#10 (setup): the flush drops the dead handle and asks for a new connection', one.f.run('db') === null && opens.length === 1, `opens: ${opens.length}`);
    dead = false;
    opens[0].onsuccess({ target: { result: { objectStoreNames: { contains: () => true }, close() {} } } });
    await settle();
    const afterReopen = snapshotOf(one.f) || {};
    check('#10: after the reopen the snapshot still holds the receipt, marked, before any write',
      same(ids(afterReopen.receipts), [R2.id, R1.id]) && !!afterReopen._collectionsInline,
      JSON.stringify({ receipts: ids(afterReopen.receipts), marked: !!afterReopen._collectionsInline }));
    // The page is killed before the debounced flush writes it.
    const next = await launch({ snapshot: afterReopen, store: new Map(store) });
    check('#10: ...so a page killed before the write keeps the receipt', same(ids(next.state.receipts), [R2.id, R1.id]), JSON.stringify(ids(next.state.receipts)));
  });

  console.log(failures ? `\n${failures} check(s) failed` : '\nAll checks passed');
  process.exit(failures ? 1 : 0);
}

main().catch(error => { console.error(error); process.exit(1); });
