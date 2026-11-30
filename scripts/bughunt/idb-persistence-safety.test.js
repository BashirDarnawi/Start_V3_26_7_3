#!/usr/bin/env node
'use strict';
// Bug hunt group f08a-idb-persistence-safety: local-mode storage safety (src/03-storage-idb.js,
// src/06-persistence.js).
//   src-main-46#1           an IndexedDB open that ends in an error at start-up was not inconclusive:
//                           first-run setup was offered over the intact stored workspace, and that
//                           session's snapshot, marked newest, replaced the stored users and customers
//   lens-sync-persistence#1 a protected collection dropped every later change while the app said it was
//                           saved: one stored row with an old id froze its whole collection in every
//                           session, and after a connection loss at start-up the partial array was marked
//                           newest and replaced the intact stored rows at the next start
//   lens-sync-persistence#2 the quota fallback snapshot kept a short list of keys: the local recovery key,
//                           the mode override and the server markers were dropped on every later save
//   src-main-48#2           a refused start-up write of the snapshot's newest copy was ignored, and the next
//                           saveState() dropped the only saved copy from the snapshot
// Repair round: a marked snapshot from the build before this fix (an open error or a connection loss
// at start-up, every unread array empty beside an older hidden-row list) must never let those hidden
// rows replace a stored collection, at once or through an inconclusive boot's first snapshot; a
// collection adopted after the connection died at start-up stays in the snapshot until it is written;
// an incomplete-collection list an older build saved again is not honored under another marker.
// The authoritative main-manifest sources run in a vm sandbox (load-browser-source.js); the real
// saveState() and render() are re-evaluated over its stubs. IndexedDB is a Map behind
// loadCollectionFromIndexedDB / saveCollectionToIndexedDB; a "launch" is a fresh sandbox sharing that
// Map and the saved snapshot, run in init()'s local order. Exits 1 on any failed check.

const fs = require('fs');
const path = require('path');
const loadBrowserSource = require('../helpers/load-browser-source.js');

const SRC = path.resolve(__dirname, '../../src');
const persistenceSrc = fs.readFileSync(path.join(SRC, '06-persistence.js'), 'utf8');
const viewsSrc = fs.readFileSync(path.join(SRC, '12-views.js'), 'utf8');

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

// load-browser-source stubs saveState and render: put the real ones back from src.
function realFunction(f, source, signature) {
  const at = source.indexOf(signature);
  if (at < 0) throw new Error(`${signature} not found`);
  f.run(source.slice(at, source.indexOf('\n}\n', at) + 2));
}

function fixture({ withRender = false } = {}) {
  const f = loadBrowserSource();
  realFunction(f, persistenceSrc, 'function saveState() {');
  f.notes = [];
  f.sandbox.showNotification = (title, message, type) => { f.notes.push({ title, message, type }); };
  f.sandbox.console.error = () => {};  // the failing opens and refused writes log on purpose
  f.sandbox.console.warn = () => {};
  for (const name of f.run('PERSISTED_COLLECTIONS')) f.state[name] = [];
  f.state.currentUser = null;
  f.state.logs = [];
  if (withRender) {
    realFunction(f, viewsSrc, 'function render() {');
    f.app = {
      innerHTML: '', style: { setProperty() {}, removeProperty() {} }, dataset: {}, offsetHeight: 0, scrollHeight: 0,
      classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
      querySelector: () => null, querySelectorAll: () => [], setAttribute() {}, getAttribute: () => null,
      getBoundingClientRect: () => ({ top: 0, left: 0, width: 0, height: 0 })
    };
    f.sandbox.document.getElementById = id => (id === 'app' ? f.app : null);
  }
  return f;
}
const snapshotOf = f => JSON.parse(f.sandbox.localStorage.getItem('albayan_complete_state') || 'null');
// The sandbox's timers never fire (no background work); start-up's sanitize pass yields on one per
// 500 rows, so only that pass gets a working setTimeout.
async function sanitizeForRendering(f) {
  const timers = f.sandbox.setTimeout;
  f.sandbox.setTimeout = fn => { setImmediate(fn); return 0; };
  try { await f.sandbox.sanitizeAllCollectionsForRendering(); } finally { f.sandbox.setTimeout = timers; }
}

// One page load in init()'s local order, against `store` (the device's IndexedDB) and `snapshot`
// (its localStorage). refuse(name) makes IndexedDB refuse that collection's write.
async function launch({ snapshot = null, store = new Map(), open = true, cookie = false, refuse = () => false, inconclusive, withRender = false } = {}) {
  const f = fixture({ withRender });
  if (cookie) f.sandbox.document.cookie = 'albayan_had_data=1';
  if (snapshot) f.sandbox.localStorage.setItem('albayan_complete_state', JSON.stringify(snapshot));
  const writes = [];
  f.sandbox.loadCollectionFromIndexedDB = async name => (store.has(name) ? plain(store.get(name)) : null);
  f.sandbox.saveCollectionToIndexedDB = async (name, rows) => {
    if (refuse(name, f)) return false;
    store.set(name, plain(rows));
    writes.push(name);
    return true;
  };
  f.run(open ? 'db = {}' : 'db = null');
  if (inconclusive !== undefined) f.sandbox.window.__albayanIdbOpenInconclusive = inconclusive;
  const legacy = f.sandbox.loadState();
  await f.sandbox.loadCollectionsFromStorage(legacy);
  return { f, state: f.state, store, writes };
}

const ADMIN = { id: 'user_1700000000000_admin', name: 'Owner', email: 'owner@example.com', role: 'Admin', passwordHash: 'h', salt: 's', passwordAlgo: 'pbkdf2-sha256', passwordIterations: 1 };
const CLERK = { id: 'user_1700000000001_clerk', name: 'Clerk', email: 'clerk@example.com', role: 'Employee', passwordHash: 'h2', salt: 's2', passwordAlgo: 'pbkdf2-sha256', passwordIterations: 1 };
const customers = n => Array.from({ length: n }, (_, i) => ({ id: `cust_1700000000000_${i}`, name: `Customer ${i}`, phones: [] }));

// A marked snapshot from a session without IndexedDB holding `receipts` (and `list` as its hidden-row list).
function offlineReceipts(receipts, list) {
  const f = fixture();
  f.run('db = null');
  f.state.users = [plain(ADMIN)];
  f.state.receipts = plain(receipts);
  if (list) f.state._quarantinedUnsafeRecords = plain(list);
  f.sandbox.saveState();
  return snapshotOf(f);
}

async function main() {
  // ---------------------------------------------------------------- src-main-46#1
  await section('open error at start-up', async () => {
    const f = fixture();
    const opens = [];
    f.sandbox.indexedDB = f.sandbox.window.indexedDB = { open: () => { const request = {}; opens.push(request); return request; } };
    f.run('db = null');
    const boot = f.sandbox.initIndexedDB();
    opens[0].onerror({ target: { error: Object.assign(new Error('Internal error opening backing store for indexedDB.open.'), { name: 'UnknownError' }) } });
    check('src-main-46#1 (kept): a start-up open that ends in an error continues without IndexedDB', (await boot) === null && f.run('db') === null);
    check('src-main-46#1: ...and is inconclusive (the stored workspace is only unreadable now)',
      f.sandbox.window.__albayanIdbOpenInconclusive === true, `flag: ${f.sandbox.window.__albayanIdbOpenInconclusive}`);

    const g = fixture();
    g.sandbox.indexedDB = g.sandbox.window.indexedDB = { open: () => { throw Object.assign(new Error('Access to the IndexedDB API is denied in this context.'), { name: 'SecurityError' }); } };
    g.run('db = null');
    const thrown = await g.sandbox.initIndexedDB();
    check('src-main-46#1: a start-up open that throws at once is inconclusive too',
      thrown === null && g.sandbox.window.__albayanIdbOpenInconclusive === true, `flag: ${g.sandbox.window.__albayanIdbOpenInconclusive}`);

    const h = fixture();
    const reopens = [];
    h.sandbox.indexedDB = h.sandbox.window.indexedDB = { open: () => { const request = {}; reopens.push(request); return request; } };
    h.sandbox.window.__albayanIdbOpenInconclusive = false;
    const reopen = h.sandbox.initIndexedDB(() => {});
    reopens[0].onerror({ target: { error: new Error('reopen failed') } });
    check('src-main-46#1 (kept): a mid-session reopen that fails is NOT inconclusive (memory holds the whole workspace)',
      (await reopen) === null && h.sandbox.window.__albayanIdbOpenInconclusive === false);
  });

  await section('three launches around an open error', async () => {
    // Launch 1 opened IndexedDB: the workspace lives there; the snapshot has preferences only.
    const store = new Map([['users', [ADMIN, CLERK]], ['customers', customers(6)]]);
    const first = fixture();
    first.run('db = {}');
    first.state.users = plain([ADMIN, CLERK]);
    first.state.customers = customers(6);
    first.sandbox.saveState();
    const snapshot1 = snapshotOf(first);

    // Launch 2: indexedDB.open fires `error`.
    const second = fixture({ withRender: true });
    second.sandbox.document.cookie = String(first.sandbox.document.cookie || '');
    second.sandbox.localStorage.setItem('albayan_complete_state', JSON.stringify(snapshot1));
    const opens = [];
    second.sandbox.indexedDB = second.sandbox.window.indexedDB = { open: () => { const request = {}; opens.push(request); return request; } };
    second.run('db = null');
    const boot = second.sandbox.initIndexedDB();
    opens[0].onerror({ target: { error: Object.assign(new Error('An internal error was encountered in the Indexed Database server'), { name: 'UnknownError' }) } });
    await boot;
    await second.sandbox.loadCollectionsFromStorage(second.sandbox.loadState());
    second.sandbox.render();
    check('src-main-46#1: with the saved-data cookie the start screen is the storage notice, not first-run setup',
      second.app.innerHTML.includes('acknowledgeStorageLoss()') && !second.app.innerHTML.includes('first-run-form'),
      second.app.innerHTML.includes('first-run-form') ? 'first-run setup was shown' : 'no notice');
    check('src-main-46#1: ...in words that fit an error (the storage could not be opened), not only a silent open',
      second.app.innerHTML.includes('could not be opened') && !second.app.innerHTML.includes('did not respond'));

    // Someone continues anyway and creates an admin and one customer in this session.
    second.state.users.push({ ...ADMIN, id: 'user_1700000000009_new', email: 'new@example.com' });
    second.state.customers.unshift({ id: 'cust_1700000000009_walkin', name: 'Walk-in', phones: [] });
    second.sandbox.saveState();
    const snapshot2 = snapshotOf(second);
    check('src-main-46#1: that session never marks its snapshot as the newest copy', !snapshot2._collectionsInline,
      `_collectionsInline: ${snapshot2._collectionsInline}`);

    // Launch 3: IndexedDB opens again.
    const third = await launch({ snapshot: snapshot2, store, cookie: true });
    check('src-main-46#1: the next launch keeps the stored users', same(ids(third.state.users), [ADMIN.id, CLERK.id]), JSON.stringify(ids(third.state.users)));
    check('src-main-46#1: ...and the stored customers', third.state.customers.length === 6 && store.get('customers').length === 6,
      `memory ${third.state.customers.length}, stored ${store.get('customers').length}`);
    check('src-main-46#1: ...and writes nothing over them', !third.writes.includes('users') && !third.writes.includes('customers'), JSON.stringify(third.writes));
  });

  await section('a device whose IndexedDB always fails', async () => {
    // A fresh device (no cookie) whose every open errors still gets first-run setup and keeps its data.
    const store = new Map();
    const first = await launch({ open: false, inconclusive: true, withRender: true });
    first.f.sandbox.render();
    check('src-main-46#1 (kept): a fresh device whose IndexedDB always fails still gets first-run setup', first.f.app.innerHTML.includes('first-run-form'));
    first.state.users.push(plain(ADMIN));
    first.state.customers.unshift(...customers(2));
    first.f.sandbox.saveState();
    const again = await launch({ snapshot: snapshotOf(first.f), open: false, inconclusive: true });
    check('src-main-46#1 (kept): ...its next failing launch loads its data from the snapshot',
      same(ids(again.state.users), [ADMIN.id]) && again.state.customers.length === 2);
    const works = await launch({ snapshot: snapshotOf(again.f), store, inconclusive: false });
    check('src-main-46#1 (kept): ...and a launch where IndexedDB works moves it there',
      same(ids(store.get('users')), [ADMIN.id]) && (store.get('customers') || []).length === 2 && works.state.customers.length === 2);
  });

  // ---------------------------------------------------------------- lens-sync-persistence#1
  const GOOD = { id: 'receipt_1700000000000_abc', customerId: 'cust_1700000000000_0', amountUSD: 10, amountLocal: 50, exchangeRate: 5 };
  const LEGACY = { id: 'legacy receipt 7', customerId: 'cust_1700000000000_0', amountUSD: 7, note: 'imported <before> the id rule' };
  const NEW = { id: 'receipt_1700000000001_new', customerId: 'cust_1700000000000_0', amountUSD: 25, amountLocal: 125, exchangeRate: 5 };

  await section('a stored row with an old id', async () => {
    const store = new Map([['users', [ADMIN]], ['customers', customers(1)], ['receipts', [GOOD, LEGACY]]]);
    const one = await launch({ store });
    await sanitizeForRendering(one.f);
    one.f.sandbox.window.__albayanInitSettled = true;
    check('lens-sync-persistence#1 (kept): the row with an unsafe id is hidden from every screen', same(ids(one.state.receipts), [GOOD.id]));
    check('lens-sync-persistence#1: ...and the user is told it is hidden and kept, not to restore a backup',
      one.f.notes.some(n => /hidden/i.test(n.message) && /receipts/.test(n.message) && !/restore/i.test(n.message)),
      JSON.stringify(one.f.notes.map(n => n.message)));
    const added = await one.f.sandbox.addRecord(one.state.receipts, plain(NEW));
    const edited = await one.f.sandbox.updateRecord(one.state.receipts, GOOD.id, { amountUSD: 11, amountLocal: 55 });
    await one.f.sandbox.flushDirtyCollections();
    const stored = store.get('receipts') || [];
    check('lens-sync-persistence#1: a receipt added after start-up is saved', added === true && ids(stored).includes(NEW.id), JSON.stringify(ids(stored)));
    check('lens-sync-persistence#1: an edit after start-up is saved', edited === true && (stored.find(r => r.id === GOOD.id) || {}).amountUSD === 11,
      JSON.stringify(stored.find(r => r.id === GOOD.id)));
    check('lens-sync-persistence#1 (kept): the hidden row stays saved, exactly as it was read',
      same(stored.find(r => r.id === LEGACY.id), LEGACY), JSON.stringify(stored.find(r => r.id === LEGACY.id)));
    check('lens-sync-persistence#1 (kept): nothing claims an unsaved change there', !one.f.notes.some(n => n.title === 'Changes Not Saved'));

    const two = await launch({ store });
    await sanitizeForRendering(two.f);
    check('lens-sync-persistence#1: after a reload the new receipt and the edit are there',
      same(ids(two.state.receipts), [NEW.id, GOOD.id]) && two.state.receipts[1].amountUSD === 11, JSON.stringify(ids(two.state.receipts)));
    const hidden = (two.state._quarantinedUnsafeRecords || {}).receipts || [];
    check('lens-sync-persistence#1 (kept): ...and the old row is hidden again, kept for export', same(ids(hidden.map(q => q.record)), [LEGACY.id]));

    // Mid-session iOS drops the connection: the snapshot becomes the newest copy of the collections.
    two.f.sandbox.window.__albayanInitSettled = true;
    two.f.run('db = null');
    await two.f.sandbox.addRecord(two.state.receipts, { ...plain(NEW), id: 'receipt_1700000000002_late' });
    const three = await launch({ snapshot: snapshotOf(two.f), store });
    const after = store.get('receipts') || [];
    check('lens-sync-persistence#1: the next launch takes the snapshot\'s receipts and still keeps the hidden row',
      ids(after).includes('receipt_1700000000002_late') && ids(after).includes(LEGACY.id), JSON.stringify(ids(after)));
    await sanitizeForRendering(three.f);
    check('lens-sync-persistence#1 (kept): ...hidden again there', !ids(three.state.receipts).includes(LEGACY.id) && ids(three.state.receipts).includes('receipt_1700000000002_late'));
  });

  await section('hidden rows in a snapshot written by the build before this fix', async () => {
    // That build kept the hidden rows only in the snapshot's list once a write of the shorter array had
    // left them out of IndexedDB: they are put back, hidden again, and written back with the next save.
    const before = fixture();
    before.state._quarantinedUnsafeRecords = { receipts: [{ record: plain(LEGACY), reason: 'Unsafe identifier at receipts[1].id' }] };
    before.run('db = {}');
    before.sandbox.saveState();
    const store = new Map([['users', [ADMIN]], ['receipts', [GOOD]]]);
    const one = await launch({ snapshot: snapshotOf(before), store });
    await sanitizeForRendering(one.f);
    const hidden = (one.state._quarantinedUnsafeRecords || {}).receipts || [];
    check('lens-sync-persistence#1 (kept): a row kept only in an older snapshot\'s list is hidden again, not lost',
      same(ids(one.state.receipts), [GOOD.id]) && same(ids(hidden.map(q => q.record)), [LEGACY.id]), JSON.stringify(ids(hidden.map(q => q.record))));
    await one.f.sandbox.addRecord(one.state.receipts, plain(NEW));
    await one.f.sandbox.flushDirtyCollections();
    check('lens-sync-persistence#1: ...and the next save writes it back to IndexedDB',
      same(ids(store.get('receipts')), [NEW.id, GOOD.id, LEGACY.id]), JSON.stringify(ids(store.get('receipts'))));

    // An older build could save the arrays before hiding the rows, beside a list that already named them.
    const raw = offlineReceipts([GOOD, LEGACY], { receipts: [{ record: plain(LEGACY), reason: 'Unsafe identifier' }] });
    const two = await launch({ snapshot: raw, store: new Map([['users', [ADMIN]]]) });
    await sanitizeForRendering(two.f);
    check('lens-sync-persistence#1 (kept): a row both in the array and in the list is hidden once, never doubled',
      ((two.state._quarantinedUnsafeRecords || {}).receipts || []).length === 1 && same(ids(two.store.get('receipts')), [GOOD.id, LEGACY.id]),
      JSON.stringify(ids(two.store.get('receipts'))));
  });

  await section('a marked snapshot the build before this fix saved without reading the collections', async () => {
    // That build marked the snapshot of a boot whose IndexedDB open ended in an error (not inconclusive
    // there) and of a boot that lost the connection before reading receipts: every collection it did
    // not read is an empty array, beside the hidden-row list an earlier session left in state.
    const R2 = { id: 'receipt_1700000000000_r2', customerId: 'cust_1700000000000_0', amountUSD: 20 };
    const AD = { id: 'ad_1700000000000_a1', amountUSD: 3 };
    const names = fixture().run('PERSISTED_COLLECTIONS');
    const previousBuild = (arrays = {}) => {
      const snapshot = { language: 'en', theme: 'light', logs: [], _storageVersion: 2, _collectionsInline: 1790000000000,
        _quarantinedUnsafeRecords: { receipts: [{ record: plain(LEGACY), reason: 'Unsafe identifier at receipts[2].id' }] } };
      for (const name of names) snapshot[name] = plain(arrays[name] || []);
      return snapshot;
    };
    const storedReceipts = [GOOD, R2, LEGACY];

    const afterError = await launch({ snapshot: previousBuild(), store: new Map([['users', [ADMIN]], ['receipts', storedReceipts]]) });
    check('lens-sync-persistence#1 (kept): after that build\'s open-error boot, the next launch keeps the stored receipts',
      same(ids(afterError.state.receipts), ids(storedReceipts)) && same(ids(afterError.store.get('receipts')), ids(storedReceipts)),
      JSON.stringify({ memory: ids(afterError.state.receipts), stored: ids(afterError.store.get('receipts')) }));
    check('lens-sync-persistence#1 (kept): ...and writes nothing over them',
      !afterError.writes.includes('receipts') && !afterError.writes.includes('users'), JSON.stringify(afterError.writes));
    await sanitizeForRendering(afterError.f);
    check('lens-sync-persistence#1 (kept): ...the old row hidden again there', same(ids(afterError.state.receipts), [GOOD.id, R2.id]));

    const lost = previousBuild({ users: [ADMIN], ads: [AD] });  // users and ads were read before the loss
    const afterLoss = await launch({ snapshot: lost, store: new Map([['users', [ADMIN]], ['ads', [AD]], ['receipts', storedReceipts]]) });
    check('lens-sync-persistence#1 (kept): after that build\'s connection loss, the next launch keeps the stored receipts',
      !afterLoss.writes.includes('receipts') && same(ids(afterLoss.store.get('receipts')), ids(storedReceipts)),
      JSON.stringify({ writes: afterLoss.writes, stored: ids(afterLoss.store.get('receipts')) }));

    // An inconclusive boot that takes that snapshot (its ads are the newest copy) saves it again before
    // the sanitize pass, and an app closed right then leaves only that save behind.
    const store = new Map([['users', [ADMIN]], ['ads', [AD]], ['receipts', storedReceipts]]);
    const unread = await launch({ snapshot: lost, store, open: false, inconclusive: true });
    const first = snapshotOf(unread.f) || {};
    check('lens-sync-persistence#1 (kept): an inconclusive boot never saves the hidden rows alone as the newest receipts',
      !(first._collectionsInline && Array.isArray(first.receipts) && first.receipts.length > 0),
      JSON.stringify({ marked: !!first._collectionsInline, receipts: ids(first.receipts) }));
    check('lens-sync-persistence#1 (kept): ...while its hidden-row list keeps the old row',
      same(ids(((first._quarantinedUnsafeRecords || {}).receipts || []).map(q => q.record)), [LEGACY.id]));
    const next = await launch({ snapshot: first, store });
    check('lens-sync-persistence#1 (kept): ...so the launch after it keeps the stored receipts',
      same(ids(next.store.get('receipts')), ids(storedReceipts)), JSON.stringify(ids(next.store.get('receipts'))));
  });

  await section('connection lost while start-up reads the collections', async () => {
    const R1 = { id: 'receipt_1700000000000_r1', amountUSD: 10 };
    const R2 = { id: 'receipt_1700000000000_r2', amountUSD: 20 };
    const store = new Map([['ads', [{ id: 'ad_1700000000000_a1' }]], ['receipts', [R1, R2]], ['customers', customers(2)], ['users', [ADMIN]]]);
    const f = fixture();
    f.run('db = {}');
    f.sandbox.loadCollectionFromIndexedDB = async name => {
      if (name === 'receipts') {
        // iOS closes the connection during this read: the real reader flags the collection and reports it unreadable.
        f.run('db = null');
        f.sandbox.markCollectionCorrupted('receipts');
        throw Object.assign(new Error('IndexedDB collection "receipts" could not be read'), { code: 'IDB_COLLECTION_CORRUPT', unreadable: true });
      }
      return store.has(name) ? plain(store.get(name)) : null;
    };
    f.sandbox.saveCollectionToIndexedDB = async () => { throw new Error('no write expected without a connection'); };
    await f.sandbox.loadCollectionsFromStorage(f.sandbox.loadState());
    const toast = f.notes.find(n => n.title === 'Data Safety Warning' && /receipts/.test(n.message));
    check('lens-sync-persistence#1: the start-up warning says to reload first (the stored copy is intact)',
      !!toast && /reload/i.test(toast.message), toast ? toast.message : 'no warning');
    f.sandbox.window.__albayanInitSettled = true;
    f.notes.length = 0;
    const added = await f.sandbox.addRecord(f.state.receipts, { id: 'receipt_1700000000003_new', amountUSD: 30 });
    check('lens-sync-persistence#1: a change to the unread collection is reported as not saved',
      added === true && f.notes.some(n => n.type === 'warning' && /receipts/.test(n.message) && /cannot be saved/i.test(n.message)),
      JSON.stringify(f.notes));
    const next = await launch({ snapshot: snapshotOf(f), store });
    check('lens-sync-persistence#1: the next launch keeps the intact stored receipts', same(ids(next.state.receipts), [R1.id, R2.id]), JSON.stringify(ids(next.state.receipts)));
    check('lens-sync-persistence#1: ...and never writes the partial copy over them',
      !next.writes.includes('receipts') && same(ids(store.get('receipts')), [R1.id, R2.id]), JSON.stringify(ids(store.get('receipts'))));
    check('lens-sync-persistence#1 (kept): a collection read before the loss still takes the snapshot copy',
      same(ids(next.state.ads), ['ad_1700000000000_a1']));

    // An older build keeps that list in state and saves it again beside a marker of its own: here after
    // a session that read receipts in full and then added R3 while IndexedDB was gone (mid-session).
    const R3 = { id: 'receipt_1700000000000_r3', amountUSD: 30 };
    const lossSnapshot = snapshotOf(f);
    const olderBuild = { ...lossSnapshot, receipts: [R3, R1, R2], _collectionsInline: lossSnapshot._collectionsInline + 60000 };
    const later = await launch({ snapshot: olderBuild, store });
    check('lens-sync-persistence#1 (kept): a list saved again under another marker is not honored: that newest copy wins',
      same(ids(later.state.receipts), [R3.id, R1.id, R2.id]) && same(ids(store.get('receipts')), [R3.id, R1.id, R2.id]),
      JSON.stringify({ memory: ids(later.state.receipts), stored: ids(store.get('receipts')) }));
  });

  await section('a collection that loaded incomplete stays protected', async () => {
    const f = fixture();
    f.run('db = {}');
    const writes = [];
    f.sandbox.saveCollectionToIndexedDB = async name => { writes.push(name); return true; };
    f.sandbox.markCollectionCorrupted('receipts');
    f.sandbox.markCollectionDirty('receipts');
    f.sandbox.markCollectionDirty('ads');
    await f.sandbox.flushDirtyCollections();
    check('lens-sync-persistence#1 (kept): a collection with a missing chunk is still never written', same(writes, ['ads']), JSON.stringify(writes));
  });

  // ---------------------------------------------------------------- lens-sync-persistence#2
  const quotaStorage = (f, limit) => {
    const ls = f.sandbox.localStorage;
    const setItem = ls.setItem;
    ls.setItem = (key, value) => {
      if (key === 'albayan_complete_state' && String(value).length > limit) {
        throw Object.assign(new Error('The quota has been exceeded.'), { name: 'QuotaExceededError' });
      }
      return setItem(key, value);
    };
  };
  const bigLogs = () => Array.from({ length: 500 }, (_, i) => ({ id: `log_${i}`, action: 'Update', resourceId: GOOD.id, details: `edit ${'x'.repeat(1000)}` }));

  await section('quota fallback snapshot (local mode)', async () => {
    const f = fixture();
    f.run('db = {}');
    quotaStorage(f, 200000);
    Object.assign(f.state, {
      language: 'ar', theme: 'dark', currentView: 'receipts', defaultExchangeRate: 5.1,
      localRecovery: { hash: 'recovery-hash', salt: 'recovery-salt', algo: 'pbkdf2-sha256', iterations: 1, createdAt: 1 },
      serverModeOverride: 'local', serverWorkspaceKnown: false, serverBaseUrl: 'https://team.example', _storageLossAcknowledged: true,
      users: [plain(ADMIN)], receipts: [plain(GOOD)], logs: bigLogs()
    });
    f.sandbox.saveState();
    const saved = snapshotOf(f) || {};
    check('lens-sync-persistence#2: over the quota, the snapshot keeps the local recovery key', same(saved.localRecovery, f.state.localRecovery), JSON.stringify(Object.keys(saved)));
    check('lens-sync-persistence#2: ...the mode override, the server address and the storage-loss choice',
      saved.serverModeOverride === 'local' && saved.serverBaseUrl === 'https://team.example' && saved._storageLossAcknowledged === true);
    check('lens-sync-persistence#2 (kept): ...the preferences, with fewer logs and no collections',
      saved.language === 'ar' && saved.theme === 'dark' && saved.currentView === 'receipts' && saved.defaultExchangeRate === 5.1 &&
      Array.isArray(saved.logs) && saved.logs.length <= 50 && !('receipts' in saved) && !('users' in saved));
    const next = fixture();
    next.sandbox.localStorage.setItem('albayan_complete_state', JSON.stringify(saved));
    next.sandbox.loadState();
    check('lens-sync-persistence#2: after a reload "Forgot password" still has the recovery key, and the local override holds',
      same(next.state.localRecovery, f.state.localRecovery) && next.state.serverModeOverride === 'local');
  });

  await section('quota fallback snapshot (server mode)', async () => {
    const f = fixture();
    f.run('db = {}');
    quotaStorage(f, 200000);
    Object.assign(f.state, { serverMode: true, serverWorkspaceKnown: true, serverBaseUrl: 'https://team.example', logs: bigLogs() });
    f.sandbox.saveState();
    const saved = snapshotOf(f) || {};
    check('lens-sync-persistence#2: a server-mode snapshot over the quota keeps its server markers',
      saved.serverMode === true && saved.serverWorkspaceKnown === true && saved.serverBaseUrl === 'https://team.example', JSON.stringify(Object.keys(saved)));
  });

  await section('quota without IndexedDB', async () => {
    const f = fixture();
    f.run('db = null');
    f.state.users = [plain(ADMIN)];
    f.sandbox.saveState();
    const before = f.sandbox.localStorage.getItem('albayan_complete_state');
    quotaStorage(f, 10);
    f.state.receipts = [plain(GOOD)];
    f.sandbox.saveState();
    check('lens-sync-persistence#2 (kept): without IndexedDB the previous snapshot stays untouched and the user is warned',
      f.sandbox.localStorage.getItem('albayan_complete_state') === before && f.notes.some(n => n.title === 'Storage Full'));
  });

  // ---------------------------------------------------------------- src-main-48#2
  const AD_OLD = { id: 'ad_1700000000000_old', amountUSD: 10 };
  const AD_NEW = { id: 'ad_1700000000001_new', amountUSD: 20 };
  // A session without IndexedDB (iOS dropped it and the reopen stalled): its snapshot is the newest copy.
  const offlineSnapshot = ({ marked = true } = {}) => {
    const f = fixture();
    f.run('db = null');
    f.sandbox.window.__albayanIdbOpenInconclusive = !marked;
    f.state.users = [plain(ADMIN)];
    f.state.ads = [plain(AD_NEW), plain(AD_OLD)];
    f.sandbox.saveState();
    return snapshotOf(f);
  };

  await section('the start-up write of the newest copy is refused', async () => {
    const snapshot1 = offlineSnapshot();
    const store = new Map([['ads', [AD_OLD]], ['users', [ADMIN]]]);
    let refuse = true;
    const two = await launch({ snapshot: snapshot1, store, refuse: () => refuse });
    const snapshot2 = snapshotOf(two.f) || {};
    check('src-main-48#2 (kept): the session holds the newest ads', same(ids(two.state.ads), [AD_NEW.id, AD_OLD.id]));
    check('src-main-48#2: a refused start-up write keeps the ads in the snapshot, marked newest',
      same(ids(snapshot2.ads), [AD_NEW.id, AD_OLD.id]) && !!snapshot2._collectionsInline, `ads: ${JSON.stringify(ids(snapshot2.ads))}, marker: ${snapshot2._collectionsInline}`);
    check('src-main-48#2: ...and queues them for the retrying flush', two.f.run("idbSync.dirty.has('ads')") === true);
    two.f.sandbox.flushPersistenceNow();
    await settle();
    const three = await launch({ snapshot: snapshotOf(two.f), store: new Map(store) });
    check('src-main-48#2: a reload while IndexedDB still refuses keeps the newest ads', same(ids(three.state.ads), [AD_NEW.id, AD_OLD.id]), JSON.stringify(ids(three.state.ads)));
    refuse = false;
    await two.f.sandbox.flushDirtyCollections();
    const snapshot3 = snapshotOf(two.f) || {};
    check('src-main-48#2: once a flush writes them, IndexedDB holds the newest ads', same(ids(store.get('ads')), [AD_NEW.id, AD_OLD.id]));
    check('src-main-48#2 (kept): ...and the snapshot lets its copy go (no stale newest copy left behind)',
      !('ads' in snapshot3) && !snapshot3._collectionsInline, JSON.stringify(Object.keys(snapshot3).filter(k => k === 'ads' || k.startsWith('_collections'))));
  });

  await section('the first copy of a collection IndexedDB never held is refused', async () => {
    const snapshot1 = offlineSnapshot({ marked: false });  // an unmarked snapshot that holds the collections
    const store = new Map();
    const two = await launch({ snapshot: snapshot1, store, refuse: () => true });
    const snapshot2 = snapshotOf(two.f) || {};
    check('src-main-48#2: a refused first write keeps the collection in the snapshot', same(ids(snapshot2.ads), [AD_NEW.id, AD_OLD.id]), JSON.stringify(ids(snapshot2.ads)));
    const three = await launch({ snapshot: snapshot2, store });
    check('src-main-48#2: ...so the next launch still has it, and saves it', same(ids(three.state.ads), [AD_NEW.id, AD_OLD.id]) && same(ids(store.get('ads')), [AD_NEW.id, AD_OLD.id]));
  });

  await section('a dead connection during the start-up write', async () => {
    const snapshot1 = offlineSnapshot();
    const store = new Map([['ads', [AD_OLD]], ['users', [ADMIN]], ['receipts', [GOOD]]]);
    const opens = [];
    const two = await launch({
      snapshot: snapshot1, store,
      refuse: (name, f) => {
        if (!f.sandbox.indexedDB) f.sandbox.indexedDB = f.sandbox.window.indexedDB = { open: () => { const request = {}; opens.push(request); return request; } };
        f.run('_idbConnectionLost = true');  // what saveCollectionToIndexedDB sets on InvalidStateError
        return true;
      }
    });
    check('src-main-48#2: the dead handle is dropped (snapshot mode) and a new connection is asked for', two.f.run('db') === null && opens.length === 1, `opens: ${opens.length}`);
    two.f.sandbox.window.__albayanInitSettled = true;
    await two.f.sandbox.addRecord(two.state.receipts, plain(NEW));
    const snapshot2 = snapshotOf(two.f) || {};
    check('src-main-48#2: the snapshot keeps the newest ads, marked newest', same(ids(snapshot2.ads), [AD_NEW.id, AD_OLD.id]) && !!snapshot2._collectionsInline);
    const three = await launch({ snapshot: snapshot2, store });
    check('src-main-48#2: the next launch keeps the newest ads', same(ids(three.state.ads), [AD_NEW.id, AD_OLD.id]) && same(ids(store.get('ads')), [AD_NEW.id, AD_OLD.id]));
    check('lens-sync-persistence#1 (kept): ...and the receipts it never read stay as stored', same(ids(three.state.receipts), [GOOD.id]) && same(ids(store.get('receipts')), [GOOD.id]),
      JSON.stringify(ids(store.get('receipts'))));
  });

  await section('a collection taken from the snapshot after the connection died at start-up', async () => {
    // The snapshot is the newest copy of ads and customers. The ads write meets a dead handle, so
    // customers (later in the order) is taken from the snapshot with no write at all.
    const C_OLD = { id: 'cust_1700000000000_old', name: 'Old', phones: [] };
    const C_NEW = { id: 'cust_1700000000001_new', name: 'New', phones: [] };
    const s1 = fixture();
    s1.run('db = null');
    s1.state.users = [plain(ADMIN)];
    s1.state.ads = [plain(AD_NEW), plain(AD_OLD)];
    s1.state.customers = [plain(C_NEW), plain(C_OLD)];
    s1.sandbox.saveState();
    const store = new Map([['ads', [AD_OLD]], ['customers', [C_OLD]], ['users', [ADMIN]]]);
    const opens = [];
    let phase = 'start-up', dead = false;
    const two = await launch({
      snapshot: snapshotOf(s1), store,
      refuse: (name, f) => {
        if (phase === 'start-up' && (dead || name === 'ads')) {
          dead = true;  // a dead handle refuses every write until a new connection opens
          if (!f.sandbox.indexedDB) f.sandbox.indexedDB = f.sandbox.window.indexedDB = { open: () => { const request = {}; opens.push(request); return request; } };
          f.run('_idbConnectionLost = true');
          return true;
        }
        return phase === 'reopened' && name === 'customers';  // the new connection refuses customers (quota)
      }
    });
    check('src-main-48#2 (kept): the session holds the newest customers', same(ids(two.state.customers), [C_NEW.id, C_OLD.id]));
    check('src-main-48#2: after start-up the snapshot still holds the customers nothing wrote',
      same(ids((snapshotOf(two.f) || {}).customers), [C_NEW.id, C_OLD.id]), JSON.stringify(ids((snapshotOf(two.f) || {}).customers)));
    check('src-main-48#2: ...and a new connection is asked for', opens.length === 1, `opens: ${opens.length}`);
    if (opens.length !== 1) return;
    // The new connection opens: initIndexedDB's own success path runs the recovery (mark all, save).
    phase = 'reopened';
    opens[0].onsuccess({ target: { result: { close() {} } } });
    await settle();
    check('src-main-48#2 (kept): ...and the new connection is adopted', two.f.run('db') !== null && two.f.run("idbSync.dirty.has('customers')"));
    await two.f.sandbox.flushDirtyCollections();
    const snapshot2 = snapshotOf(two.f) || {};
    check('src-main-48#2 (kept): the first flush on it writes the newest ads', same(ids(store.get('ads')), [AD_NEW.id, AD_OLD.id]));
    check('src-main-48#2: while customers is refused there, the snapshot keeps it, marked newest',
      same(ids(snapshot2.customers), [C_NEW.id, C_OLD.id]) && !!snapshot2._collectionsInline,
      JSON.stringify({ customers: ids(snapshot2.customers), marker: snapshot2._collectionsInline }));
    const three = await launch({ snapshot: snapshot2, store: new Map(store) });
    check('src-main-48#2: ...so a launch before the retry succeeds keeps the newest customers',
      same(ids(three.state.customers), [C_NEW.id, C_OLD.id]) && same(ids(three.store.get('customers')), [C_NEW.id, C_OLD.id]),
      JSON.stringify(ids(three.state.customers)));
    phase = 'healthy';
    await two.f.sandbox.flushDirtyCollections();  // the retry
    const snapshot3 = snapshotOf(two.f) || {};
    check('src-main-48#2 (kept): once the retry writes customers, the snapshot lets the copies go',
      same(ids(store.get('customers')), [C_NEW.id, C_OLD.id]) && !('customers' in snapshot3) && !snapshot3._collectionsInline,
      JSON.stringify(Object.keys(snapshot3).filter(k => k === 'customers' || k.startsWith('_collections'))));
  });

  await section('receipts kept in ads[] by an old version', async () => {
    const OLD_RECEIPT = { id: 'receipt_1600000000000_inads', recordType: 'receipt', amountUSD: 5 };
    const store = new Map([['ads', [AD_OLD, OLD_RECEIPT]], ['receipts', [GOOD]], ['users', [ADMIN]]]);
    const two = await launch({ store, refuse: name => name === 'receipts' });
    check('src-main-48#2: when the receipts write is refused, ads[] is not rewritten without the moved receipt',
      ids(store.get('ads')).includes(OLD_RECEIPT.id), JSON.stringify(ids(store.get('ads'))));
    check('src-main-48#2: ...and the receipts are queued for the retrying flush', two.f.run("idbSync.dirty.has('receipts')") === true);
    const three = await launch({ snapshot: snapshotOf(two.f), store });
    check('src-main-48#2: the next launch still has the moved receipt', ids(three.state.receipts).includes(OLD_RECEIPT.id) && !ids(three.state.ads).includes(OLD_RECEIPT.id),
      JSON.stringify({ receipts: ids(three.state.receipts), ads: ids(three.state.ads) }));
  });

  await section('another tab holds the writer lock', async () => {
    const snapshot1 = offlineSnapshot();
    const store = new Map([['ads', [AD_OLD]]]);
    const f = fixture();
    f.sandbox.localStorage.setItem('albayan_complete_state', JSON.stringify(snapshot1));
    f.run('db = {}');
    f.sandbox.loadCollectionFromIndexedDB = async name => (store.has(name) ? plain(store.get(name)) : null);
    f.sandbox.saveCollectionToIndexedDB = async () => false;  // refused because another tab writes
    const legacy = f.sandbox.loadState();
    f.sandbox.isAnotherTabWriter = () => true;
    await f.sandbox.loadCollectionsFromStorage(legacy);
    check('src-main-48#2 (kept): a write another tab refused is no failure: nothing queued, the snapshot untouched',
      f.run('idbSync.dirty.size') === 0 && same(snapshotOf(f), snapshot1));
  });

  console.log(failures ? `\n${failures} check(s) failed` : '\nAll checks passed');
  process.exit(failures ? 1 : 0);
}

main().catch(error => { console.error(error); process.exit(1); });
