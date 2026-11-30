#!/usr/bin/env node
// Bug hunt group w07-data-audit-records, run against the authoritative src/ fragments.
//
// lens-concurrency-transactions#3: addRecord's rollback removed whatever row held the new id. When live
// sync had already installed the committed server copy while the POST was in flight (a native timeout
// that may have committed), the rollback deleted that copy from the list.
//
// src-main-50#2: a plain edit queued behind an in-flight receipt settle sent the slot's _lastModified as
// its baseline. The settle reply is refused when it looks older than the queued edit's optimistic
// client stamp, so the queued PATCH sent that client stamp and got a false 409.
//
// src-main-50#3: the settle/unsettle "Already saved" check compared the sent values with the stored row
// using plain JSON.stringify: unrounded rates (the server stores 4 dp) and reordered nested keys
// always mismatched, so the user's own committed save was reported as another user's change.
//
// src-main-50#5: addAuditLog's category/severity maps are keyed lowercase; addRecord/updateRecord/
// deleteRecord log 'Create'/'Update'/'Delete', so their entries fell back to general/info.
//
// Exits 1 when any check fails.
'use strict';

const assert = require('node:assert/strict');
const nodeCrypto = require('node:crypto');
const loadBrowserSource = require('../helpers/load-browser-source.js');

let failures = 0;
async function check(name, fn) {
  try {
    await fn();
    console.log(`  PASS  ${name}`);
  } catch (error) {
    failures += 1;
    console.log(`  FAIL  ${name}\n        ${String(error && error.message || error).split('\n').join('\n        ')}`);
  }
}

function fixture({ serverMode = true } = {}) {
  const f = loadBrowserSource();
  f.sandbox.crypto.getRandomValues = v => nodeCrypto.webcrypto.getRandomValues(v);
  f.state.serverMode = serverMode;
  f.notes = [];
  f.sandbox.showNotification = (title, message, type) => f.notes.push({ title, message, type });
  return f;
}

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const flush = async () => { for (let i = 0; i < 20; i += 1) await Promise.resolve(); };

(async () => {
  console.log('data-audit-records');

  await check('addRecord keeps the committed copy live sync installed while the POST was in flight', async () => {
    const { sandbox, state, run } = fixture();
    state.pages = [];
    const create = deferred();
    sandbox.apiCreateEntity = () => create.promise;
    const saved = run('addRecord')(state.pages, { id: 'page_new', name: 'New page' });
    assert.equal(state.pages.length, 1, 'optimistic row inserted');
    const serverStamp = state.pages[0]._lastModified + 5000;
    const applied = run('applyServerDelta')('pages', [{ ...state.pages[0], _lastModified: serverStamp }]);
    assert.equal(applied, true, 'live sync replaced the optimistic row');
    const abort = new Error('timeout'); abort.name = 'AbortError'; abort.noRetry = true;
    create.reject(abort);
    await saved;
    assert.equal(state.pages.length, 1, 'the committed server copy must survive the rollback');
    assert.equal(state.pages[0]._lastModified, serverStamp);
  });

  await check('addRecord still rolls back its own optimistic row on failure', async () => {
    const { sandbox, state, run } = fixture();
    state.pages = [];
    sandbox.apiCreateEntity = async () => { const e = new Error('boom'); e.status = 500; throw e; };
    const ok = await run('addRecord')(state.pages, { id: 'page_fail', name: 'Fails' });
    assert.equal(ok, false);
    assert.equal(state.pages.length, 0);
  });

  await check('an edit queued behind a settle sends the settle reply\'s server stamp, not its client stamp', async () => {
    const { sandbox, state, run } = fixture();
    state.receipts = [{ id: 'receipt_q1', customerId: 'c1', status: 'Not Paid', isPaid: false, amountUSD: 100, _lastModified: 1000 }];
    const settle = deferred();
    sandbox.apiSettleReceipt = () => settle.promise;
    const sentExpected = [];
    sandbox.apiPatchEntity = async (collection, id, updates, expected) => {
      sentExpected.push(expected);
      if (expected !== serverStamp) { const e = new Error('Conflict: record has changed'); e.status = 409; throw e; }
      // The server merges onto its stored (settled) row.
      const data = { id, customerId: 'c1', status: 'Paid', isPaid: true, amountUSD: 100, ...updates, _lastModified: serverStamp + 10 };
      return { id, data, lastModified: serverStamp + 10 };
    };
    sandbox.apiGetEntity = async (collection, id) => ({ id, data: { ...state.receipts.find(r => r.id === id) } });
    const updateRecord = run('updateRecord');
    const a = updateRecord(state.receipts, 'receipt_q1', { status: 'Paid' }, 1000);
    const b = updateRecord(state.receipts, 'receipt_q1', { isReceivedInOffice: true });
    const clientStamp = state.receipts[0]._lastModified;
    var serverStamp = clientStamp - 300;  // the server committed the settle just before the tap
    settle.resolve({
      receipt: { id: 'receipt_q1', lastModified: serverStamp,
        data: { id: 'receipt_q1', customerId: 'c1', status: 'Paid', isPaid: true, amountUSD: 100, _lastModified: serverStamp } },
      updatedAds: []
    });
    assert.equal(await a, true);
    const okB = await b;
    assert.deepEqual(sentExpected, [serverStamp], `queued PATCH sent ${sentExpected} (client stamp ${clientStamp})`);
    assert.equal(okB, true);
    assert.equal(state.receipts[0].isReceivedInOffice, true);
    assert.equal(state.receipts[0].status, 'Paid');
  });

  await check('an edit queued behind a plain PATCH still uses that PATCH\'s echoed stamp', async () => {
    const { sandbox, state, run } = fixture();
    state.pages = [{ id: 'page_p1', name: 'One', _lastModified: 1000 }];
    const first = deferred();
    const sentExpected = [];
    let calls = 0;
    sandbox.apiPatchEntity = (collection, id, updates, expected) => {
      sentExpected.push(expected);
      calls += 1;
      if (calls === 1) return first.promise;
      return Promise.resolve({ id, data: { ...state.pages[0], ...updates, _lastModified: 3000 }, lastModified: 3000 });
    };
    const updateRecord = run('updateRecord');
    const a = updateRecord(state.pages, 'page_p1', { name: 'Two' }, 1000);
    const b = updateRecord(state.pages, 'page_p1', { name: 'Three' });
    first.resolve({ id: 'page_p1', data: { id: 'page_p1', name: 'Two', _lastModified: 2000 }, lastModified: 2000 });
    assert.equal(await a, true);
    assert.equal(await b, true);
    assert.deepEqual(sentExpected, [1000, 2000]);
    assert.equal(state.pages[0].name, 'Three');
  });

  async function retriedSettle(sentUpdates, storedRow) {
    const { sandbox, state, run, notes } = fixture();
    state.receipts = [{ id: 'receipt_s1', customerId: 'c1', status: 'Not Paid', isPaid: false, amountUSD: 213.8, _lastModified: 1000 }];
    sandbox.apiSettleReceipt = async () => { const e = new Error('Conflict: receipt has changed'); e.status = 409; throw e; };
    sandbox.apiGetEntity = async (collection, id) => ({ id, data: { id, customerId: 'c1', ...storedRow, _lastModified: 2000 } });
    const ok = await run('updateRecord')(state.receipts, 'receipt_s1', sentUpdates, 1000);
    await flush();
    return { ok, notes };
  }

  await check('"Already saved" compares the sent rate as the server stores it (4 dp)', async () => {
    const { notes } = await retriedSettle(
      { status: 'Paid', amountUSD: 213.8, exchangeRate: 7.015902712815715 },
      { status: 'Paid', isPaid: true, amountUSD: 213.8, exchangeRate: 7.0159 }
    );
    assert.deepEqual(notes.map(n => n.title), ['Already saved']);
  });

  await check('"Already saved" ignores the key order of nested objects', async () => {
    const { notes } = await retriedSettle(
      { status: 'Paid', amountUSD: 213.8, payments: [{ method: 'cash', amount: 1000, rate: 7 }] },
      { status: 'Paid', isPaid: true, amountUSD: 213.8, payments: [{ rate: 7, amount: 1000, method: 'cash' }] }
    );
    assert.deepEqual(notes.map(n => n.title), ['Already saved']);
  });

  await check('a real difference still shows the conflict warning', async () => {
    const { notes } = await retriedSettle(
      { status: 'Paid', amountUSD: 213.8, exchangeRate: 7.02 },
      { status: 'Paid', isPaid: true, amountUSD: 213.8, exchangeRate: 7.0159 }
    );
    assert.deepEqual(notes.map(n => n.title), ['Conflict']);
  });

  await check('record create/update/delete audit entries are classified data, delete as warning', async () => {
    const { state, run } = fixture({ serverMode: false });
    state.receipts = [];
    await run('addRecord')(state.receipts, { id: 'receipt_a1', customerId: 'c1', status: 'Not Paid', amountUSD: 10 });
    await run('updateRecord')(state.receipts, 'receipt_a1', { notes: 'x' });
    await run('deleteRecord')(state.receipts, 'receipt_a1');
    run('addAuditLog')('Login', 'admin', 'Signed in');
    const byAction = Object.fromEntries(state.logs.map(l => [l.action, [l.category, l.severity]]));
    assert.deepEqual(byAction.Create, ['data', 'info']);
    assert.deepEqual(byAction.Update, ['data', 'info']);
    assert.deepEqual(byAction.Delete, ['data', 'warning']);
    assert.deepEqual(byAction.Login, ['auth', 'info']);
  });

  if (failures) {
    console.log(`${failures} check(s) failed`);
    process.exit(1);
  }
  console.log('All checks passed');
})().catch(error => { console.error(error); process.exit(1); });
