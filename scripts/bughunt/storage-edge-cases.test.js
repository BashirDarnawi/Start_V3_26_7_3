#!/usr/bin/env node
'use strict';
// Bug hunt group u4-storage-edge-cases: local storage double failures (src/06-persistence.js).
//   u4-storage-edge-cases#1  IndexedDB refused a start-up write AND localStorage refused the snapshot
//                            (it kept every collection, even with 0 logs): the stale marked snapshot
//                            stayed, and at the next start replaced a change a flush had written to
//                            IndexedDB in between. The fix must still keep a change IndexedDB refused.
//   u4-storage-edge-cases#2  (not a bug) the quota fallback trims only logs: the hidden-row list may be
//                            the only copy of those records, so it is never dropped to fit preferences
// The authoritative main-manifest sources run in a vm sandbox (load-browser-source.js); the real
// saveState() is re-evaluated over its stub. IndexedDB is a Map behind loadCollectionFromIndexedDB /
// saveCollectionToIndexedDB; a "launch" is a fresh sandbox sharing that Map and the saved snapshot.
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

function fixture() {
  const f = loadBrowserSource();
  const at = persistenceSrc.indexOf('function saveState() {');
  f.run(persistenceSrc.slice(at, persistenceSrc.indexOf('\n}\n', at) + 2));
  f.notes = [];
  f.sandbox.showNotification = (title, message, type) => { f.notes.push({ title, message, type }); };
  f.sandbox.console.error = () => {};
  f.sandbox.console.warn = () => {};
  for (const name of f.run('PERSISTED_COLLECTIONS')) f.state[name] = [];
  f.state.currentUser = null;
  f.state.logs = [];
  return f;
}
const snapshotOf = f => JSON.parse(f.sandbox.localStorage.getItem('albayan_complete_state') || 'null');

// localStorage refuses a snapshot longer than `limit` characters.
function quotaStorage(f, limit) {
  const ls = f.sandbox.localStorage;
  const setItem = ls.setItem;
  ls.setItem = (key, value) => {
    if (key === 'albayan_complete_state' && String(value).length > limit) {
      throw Object.assign(new Error('The quota has been exceeded.'), { name: 'QuotaExceededError' });
    }
    return setItem(key, value);
  };
}

// One page load in init()'s local order. refuse(name) makes IndexedDB refuse that collection's write.
async function launch({ snapshot, store, refuse = () => false, limit = Infinity }) {
  const f = fixture();
  f.sandbox.localStorage.setItem('albayan_complete_state', JSON.stringify(snapshot));
  if (limit !== Infinity) quotaStorage(f, limit);
  f.sandbox.loadCollectionFromIndexedDB = async name => (store.has(name) ? plain(store.get(name)) : null);
  f.sandbox.saveCollectionToIndexedDB = async (name, rows) => {
    if (refuse(name)) return false;
    store.set(name, plain(rows));
    return true;
  };
  f.run('db = {}');
  const legacy = f.sandbox.loadState();
  await f.sandbox.loadCollectionsFromStorage(legacy);
  return { f, state: f.state };
}

const ADMIN = { id: 'user_1700000000000_admin', name: 'Owner', email: 'owner@example.com', role: 'Admin', passwordHash: 'h', salt: 's', passwordAlgo: 'pbkdf2-sha256', passwordIterations: 1 };
const AD_OLD = { id: 'ad_1700000000000_old', amountUSD: 10 };
const AD_NEW = { id: 'ad_1700000000001_new', amountUSD: 20 };
const CUSTOMERS = Array.from({ length: 300 }, (_, i) => ({ id: `cust_1700000000000_${i}`, name: `Customer ${i} ${'n'.repeat(200)}`, phones: [] }));
const C_ADDED = { id: 'cust_1700000000999_added', name: 'Added after start-up', phones: [] };
const PAGE_OLD = { id: 'page_1700000000000_old', name: 'Old page' };
const PAGE_NEW = { id: 'page_1700000000001_new', name: 'New page' };

async function main() {
  // ---------------------------------------------------------------- u4-storage-edge-cases#1
  await section('IndexedDB and localStorage both refuse at start-up', async () => {
    // A session without IndexedDB: its marked snapshot is the newest copy of ads and customers.
    const s1 = fixture();
    s1.run('db = null');
    s1.state.users = [plain(ADMIN)];
    s1.state.ads = [plain(AD_NEW), plain(AD_OLD)];
    s1.state.customers = plain(CUSTOMERS);
    s1.sandbox.saveState();
    const snapshot1 = snapshotOf(s1);
    check('u4-storage-edge-cases#1 (setup): the offline snapshot is marked newest', !!snapshot1._collectionsInline);

    // localStorage now refuses a snapshot holding the customers; one holding only the ads fits.
    const customersSize = JSON.stringify(snapshot1.customers).length;
    const limit = JSON.stringify(snapshot1).length - Math.floor(customersSize / 2);
    const store = new Map([['ads', [AD_OLD]], ['customers', plain(CUSTOMERS)], ['users', [ADMIN]]]);
    let refuseAds = true;
    const two = await launch({ snapshot: snapshot1, store, refuse: name => refuseAds && name === 'ads', limit });
    check('u4-storage-edge-cases#1 (kept): the session holds the newest ads', same(ids(two.state.ads), [AD_NEW.id, AD_OLD.id]));
    check('u4-storage-edge-cases#1 (kept): the customers were written at start-up', store.get('customers').length === CUSTOMERS.length);

    // A change to customers: the flush writes it to IndexedDB (ads are still refused).
    two.state.customers = [plain(C_ADDED)].concat(two.state.customers);
    two.f.sandbox.markCollectionDirty('customers');
    await two.f.sandbox.flushDirtyCollections();
    check('u4-storage-edge-cases#1 (kept): IndexedDB holds the added customer', ids(store.get('customers'))[0] === C_ADDED.id);
    const snapshot2 = snapshotOf(two.f) || {};
    check('u4-storage-edge-cases#1: the snapshot keeps the unwritten ads, marked newest',
      same(ids(snapshot2.ads), [AD_NEW.id, AD_OLD.id]) && !!snapshot2._collectionsInline,
      JSON.stringify({ ads: ids(snapshot2.ads), marker: snapshot2._collectionsInline }));
    check('u4-storage-edge-cases#1: ...and holds no copy of the customers IndexedDB writes',
      !('customers' in snapshot2), `customers in snapshot: ${Array.isArray(snapshot2.customers) ? snapshot2.customers.length : 'none'}`);

    const three = await launch({ snapshot: snapshot2, store: new Map(store) });
    check('u4-storage-edge-cases#1: the next start keeps the customer the flush wrote',
      ids(three.state.customers)[0] === C_ADDED.id && three.state.customers.length === CUSTOMERS.length + 1,
      `first: ${ids(three.state.customers)[0]}, count: ${three.state.customers.length}`);
    check('u4-storage-edge-cases#1 (kept): ...and the newest ads from the snapshot', same(ids(three.state.ads), [AD_NEW.id, AD_OLD.id]));

    // Once the ads are written too, the snapshot lets every copy go.
    refuseAds = false;
    await two.f.sandbox.flushDirtyCollections();
    const snapshot3 = snapshotOf(two.f) || {};
    check('u4-storage-edge-cases#1 (kept): once written, no collection and no marker stay in the snapshot',
      !('ads' in snapshot3) && !('customers' in snapshot3) && !snapshot3._collectionsInline);
  });

  await section('IndexedDB refuses a change after start-up', async () => {
    // IndexedDB near its quota: it always refuses the ads, writes the customers at start-up, then
    // refuses them once the collection grows (and refuses the pages).
    const s1 = fixture();
    s1.run('db = null');
    s1.state.users = [plain(ADMIN)];
    s1.state.ads = [plain(AD_NEW), plain(AD_OLD)];
    s1.state.customers = plain(CUSTOMERS.slice(0, 5));
    s1.state.pages = [plain(PAGE_OLD)];
    s1.sandbox.saveState();
    const snapshot1 = snapshotOf(s1);
    const store = new Map([['ads', [AD_OLD]], ['customers', plain(CUSTOMERS.slice(0, 5))], ['pages', [PAGE_OLD]], ['users', [ADMIN]]]);
    let grown = false;
    const two = await launch({ snapshot: snapshot1, store, refuse: name => name === 'ads' || (grown && (name === 'customers' || name === 'pages')) });
    grown = true;
    two.state.customers = [plain(C_ADDED)].concat(two.state.customers);
    two.f.sandbox.markCollectionDirty('customers');
    two.f.sandbox.saveState();  // the action's own save, before the debounced flush
    await two.f.sandbox.flushDirtyCollections();
    two.f.sandbox.saveState();
    const snapshot2 = snapshotOf(two.f) || {};
    check('u4-storage-edge-cases#1 (kept): IndexedDB refused the added customer', !ids(store.get('customers')).includes(C_ADDED.id));
    check('u4-storage-edge-cases#1: the snapshot keeps the customers whose write was refused, marked',
      ids(snapshot2.customers)[0] === C_ADDED.id && !!snapshot2._collectionsInline,
      `customers in snapshot: ${Array.isArray(snapshot2.customers) ? snapshot2.customers.length : 'none'}`);
    const three = await launch({ snapshot: snapshot2, store: new Map(store) });
    check('u4-storage-edge-cases#1: the next start keeps the customer IndexedDB refused',
      ids(three.state.customers).includes(C_ADDED.id), `count: ${three.state.customers.length}`);

    // One flush writes a change and has another refused: its own snapshot save keeps the refused one.
    grown = false;
    await two.f.sandbox.flushDirtyCollections();  // the retry writes the customers
    grown = true;
    const before = store.get('customers').length;
    two.state.customers = two.state.customers.slice(1);
    two.state.pages = [plain(PAGE_NEW)].concat(two.state.pages);
    let pass = 0;
    const save = two.f.sandbox.saveCollectionToIndexedDB;
    two.f.sandbox.saveCollectionToIndexedDB = async (name, rows) => (name === 'customers' && pass++ === 0 ? (store.set(name, plain(rows)), true) : save(name, rows));
    two.f.sandbox.markCollectionDirty('customers');
    two.f.sandbox.markCollectionDirty('pages');
    two.f.sandbox.saveState();
    await two.f.sandbox.flushDirtyCollections();
    const snapshot3 = snapshotOf(two.f) || {};
    check('u4-storage-edge-cases#1 (kept): the flush wrote the customers and IndexedDB refused the page',
      store.get('customers').length === before - 1 && !ids(store.get('pages')).includes(PAGE_NEW.id));
    check('u4-storage-edge-cases#1: that flush\'s snapshot keeps the refused page and drops the written customers',
      ids(snapshot3.pages)[0] === PAGE_NEW.id && !('customers' in snapshot3) && !!snapshot3._collectionsInline,
      JSON.stringify({ pages: ids(snapshot3.pages), customers: Array.isArray(snapshot3.customers) ? snapshot3.customers.length : 'none' }));
    const four = await launch({ snapshot: snapshot3, store: new Map(store) });
    check('u4-storage-edge-cases#1: the next start keeps the refused page and the written customers',
      ids(four.state.pages)[0] === PAGE_NEW.id && four.state.customers.length === before - 1,
      JSON.stringify({ pages: ids(four.state.pages), customers: four.state.customers.length }));
  });

  await section('without IndexedDB every collection stays in the snapshot', async () => {
    const f = fixture();
    f.run('db = null');
    f.state.users = [plain(ADMIN)];
    f.state.ads = [plain(AD_NEW)];
    f.state.customers = [plain(C_ADDED)];
    f.sandbox.saveState();
    const saved = snapshotOf(f) || {};
    check('u4-storage-edge-cases#1 (kept): a snapshot saved without IndexedDB keeps every collection, marked',
      same(ids(saved.ads), [AD_NEW.id]) && same(ids(saved.customers), [C_ADDED.id]) && same(ids(saved.users), [ADMIN.id]) && !!saved._collectionsInline);
  });

  // ---------------------------------------------------------------- u4-storage-edge-cases#2 (not a bug)
  await section('a hidden-row list over the quota', async () => {
    const f = fixture();
    f.run('db = {}');
    f.state.language = 'en';
    f.sandbox.saveState();
    const before = f.sandbox.localStorage.getItem('albayan_complete_state');
    const hidden = { receipts: Array.from({ length: 50 }, (_, i) => ({ record: { id: `bad id ${i}`, note: 'x'.repeat(500) }, reason: 'Invalid identifier' })) };
    f.state._quarantinedUnsafeRecords = plain(hidden);
    f.state.language = 'ar';
    quotaStorage(f, before.length + 1000);
    f.sandbox.saveState();
    const saved = snapshotOf(f) || {};
    check('u4-storage-edge-cases#2 (kept): the fallback never drops the hidden rows to fit (the previous snapshot stays)',
      f.sandbox.localStorage.getItem('albayan_complete_state') === before && saved.language === 'en');
  });

  if (failures > 0) {
    console.log(`\n${failures} check(s) failed`);
    process.exit(1);
  }
  console.log('\nAll storage edge-case checks passed');
}

main().catch(error => { console.error(error); process.exit(1); });
