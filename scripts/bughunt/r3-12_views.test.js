#!/usr/bin/env node
/**
 * Bug hunt round 3, src/12-views.js.
 *
 * 1. A search box that was typed in and then cleared kept its old text. Typing redraws only parts of the
 *    view (swapViewParts), so the box stayed "dirty" against its first default; the Clear button's render()
 *    emits that same default again and the dirty-field restore put the text back. Now swapViewParts makes
 *    the text the new default when the draw would emit that same text (the state holds it), so a later
 *    render() that emits something else wins. A box whose text the draw does not emit stays dirty.
 * 2. Local mode (no server): Audit "Cleanup" and Deliveries "Check Stuck" always called the server and
 *    failed. Cleanup is now hidden and says so without asking; Check Stuck reads this device's receipts.
 *
 * Loads the authoritative src/ files (the main manifest), never the generated bundles.
 *
 * Run: node scripts/bughunt/r3-12_views.test.js
 */
'use strict';
const assert = require('node:assert/strict');
const loadBrowserSource = require('../helpers/load-browser-source.js');

let failed = 0;
async function check(name, fn) {
  try {
    await fn();
    console.log(`ok - ${name}`);
  } catch (error) {
    failed += 1;
    console.log(`not ok - ${name}\n  ${String(error && error.message || error).split('\n').join('\n  ')}`);
  }
}

const { sandbox, state, run } = loadBrowserSource();
const doc = sandbox.document;
// The test page has no real elements for the app's HTML escaper to write into.
run("Security.escapeHtml = s => String(s ?? '')");

(async () => {
  // ---- 1. swapViewParts ----
  await check('a scoped swap makes the typed search text the default, so a later Clear render wins', () => {
    const live = {
      'receipts-grid': { id: 'receipts-grid', innerHTML: 'old' },
      'receipt-search-input': { id: 'receipt-search-input', type: 'search', value: 'abc', defaultValue: '' },
      'note-box': { id: 'note-box', type: 'text', value: 'half typed', defaultValue: '' },
      'spaced-search': { id: 'spaced-search', type: 'search', value: 'ali ', defaultValue: '' },
      'other-box': { id: 'other-box', type: 'text', value: 'mine', defaultValue: 'old' },
      'pick-file': { id: 'pick-file', type: 'file', value: 'C:\\fakepath\\a.png', defaultValue: '' },
      'tick': { id: 'tick', type: 'checkbox', value: 'on', defaultValue: 'x' }
    };
    // What the fresh draw holds: the search box with the state's text, the others as first drawn.
    const drawn = [
      { id: 'receipt-search-input', defaultValue: 'abc' },
      { id: 'note-box', defaultValue: '' },
      { id: 'spaced-search', defaultValue: 'ali' },
      { id: 'other-box', defaultValue: 'changed elsewhere' },
      { id: 'pick-file', defaultValue: 'C:\\fakepath\\a.png' },
      { id: 'tick', defaultValue: 'on' }
    ];
    const oldGet = doc.getElementById, oldCreate = doc.createElement;
    doc.getElementById = id => live[id] || null;
    doc.createElement = () => ({
      innerHTML: '',
      content: {
        querySelector: sel => (sel === '#receipts-grid' ? { innerHTML: 'new' } : null),
        querySelectorAll: () => drawn
      }
    });
    try {
      state.currentView = 'receipts';
      sandbox.swapViewParts('receipts', () => '<x>', ['receipts-grid']);
    } finally {
      doc.getElementById = oldGet; doc.createElement = oldCreate;
    }
    assert.equal(live['receipts-grid'].innerHTML, 'new', 'the grid is swapped');
    assert.equal(live['receipt-search-input'].defaultValue, 'abc', 'the search text is now the default (no longer dirty)');
    assert.equal(live['receipt-search-input'].value, 'abc');
    assert.equal(live['note-box'].defaultValue, '', 'text the draw does not emit stays dirty, so a live-sync redraw still keeps it');
    // The state keeps the search trimmed (a phone keyboard adds a space after a word).
    assert.equal(live['spaced-search'].defaultValue, 'ali', 'the default is the trimmed text the state holds, so a Clear (\'\') wins');
    assert.equal(live['spaced-search'].value, 'ali ', 'the typed text itself is untouched');
    assert.equal(live['other-box'].defaultValue, 'old', 'an unfocused box with unrelated typed text is left alone');
    assert.equal(live['pick-file'].defaultValue, '', 'a file box is left alone');
    assert.equal(live['tick'].defaultValue, 'x', 'a checkbox is left alone');
  });

  // ---- 2. Local mode ----
  const notes = [];
  sandbox.showNotification = (title, message, type) => notes.push({ title, message, type });
  let apiCalls = [];
  sandbox.apiJson = async (url) => { apiCalls.push(url); throw new Error('no server'); };
  let asked = 0;
  sandbox.appPrompt = async () => { asked += 1; return '72'; };
  sandbox.appConfirm = async () => { asked += 1; return true; };

  await check('local mode: Cleanup never asks, never calls the server, and says why', async () => {
    state.serverMode = false;
    state.logs = [{ id: 'l1', date: '2020-01-01T00:00:00Z', action: 'create' }];
    notes.length = 0; apiCalls = []; asked = 0;
    await sandbox.cleanupAuditLogs();
    assert.deepEqual(apiCalls, [], 'no server call');
    assert.equal(asked, 0, 'no "cannot be undone" question for something that cannot run');
    assert.equal(notes.length, 1);
    assert.equal(notes[0].type, 'info');
    assert.equal(state.logs.length, 1, 'local logs untouched');
    state.language = 'ar';
    notes.length = 0;
    await sandbox.cleanupAuditLogs();
    assert.match(notes[0].message, /[\u0600-\u06FF]/, 'Arabic text in Arabic');
    state.language = 'en';
  });

  await check('local mode: the Audit view draws no Cleanup button; server mode draws it', () => {
    state.serverMode = false;
    assert.ok(!sandbox.renderAuditView().includes('cleanupAuditLogs()'), 'hidden in local mode');
    state.serverMode = true;
    assert.ok(sandbox.renderAuditView().includes('cleanupAuditLogs()'), 'shown in server mode');
    state.serverMode = false;
  });

  const HOUR = 3600000;
  const now = Date.parse('2026-12-08T12:00:00Z');
  const ago = h => new Date(now - h * HOUR).toISOString();
  const receipts = () => [
    { id: 'r-old', deliveryStatus: 'In Progress', acceptedDate: ago(100), deliveryPersonId: 'd1', customerId: 'c1', tempReceiptNo: 'T1' },
    { id: 'r-new', deliveryStatus: 'In Progress', acceptedDate: ago(10), deliveryPersonId: 'd1' },
    { id: 'r-created', deliveryStatus: 'In Progress', createdAt: ago(200), deliveryPersonId: 'd2' },
    { id: 'r-done', deliveryStatus: 'Delivered', acceptedDate: ago(500) },
    { id: 'r-gone', deliveryStatus: 'In Progress', acceptedDate: ago(500), _deleted: true },
    { id: 'r-undated', deliveryStatus: 'In Progress' }
  ];

  await check('local stuck list: In Progress past the threshold, by accepted time or else created time', () => {
    state.receipts = receipts();
    const result = sandbox._localStuckDeliveries(72, now);
    assert.deepEqual(Array.from(result.stuck_deliveries, d => d.id), ['r-old', 'r-created']);
    assert.equal(result.stuck_count, 2);
    assert.equal(result.stuck_deliveries[0].hoursStuck, 100);
    assert.equal(result.stuck_deliveries[0].customerId, 'c1');
    assert.equal(sandbox._localStuckDeliveries(5, now).stuck_count, 3, 'a lower threshold finds the 10-hour one too');
    assert.equal(sandbox._localStuckDeliveries(300, now).stuck_count, 0);
  });

  await check('local stuck list: a driver sees only their own', () => {
    state.receipts = receipts();
    const admin = state.currentUser;
    state.currentUser = { id: 'd2', role: 'Delivery', permissions: {} };
    try {
      assert.deepEqual(Array.from(sandbox._localStuckDeliveries(72, now).stuck_deliveries, d => d.id), ['r-created']);
    } finally { state.currentUser = admin; }
  });

  await check('local mode: Check Stuck does not call the server and reports no failure', async () => {
    state.serverMode = false;
    state.receipts = [{ id: 'r-new', deliveryStatus: 'In Progress', acceptedDate: new Date().toISOString() }];
    notes.length = 0; apiCalls = [];
    await sandbox.checkStuckDeliveries();
    assert.deepEqual(apiCalls, [], 'no server call');
    assert.equal(notes.length, 1);
    assert.equal(notes[0].type, 'success', `expected "All Good", got: ${notes[0].title} ${notes[0].message}`);
  });

  await check('server mode: Check Stuck still asks the server', async () => {
    state.serverMode = true;
    notes.length = 0; apiCalls = [];
    await sandbox.checkStuckDeliveries();
    assert.deepEqual(apiCalls, ['/api/deliveries/check-stuck']);
    assert.equal(notes[0].type, 'error');
    state.serverMode = false;
  });

  if (failed) { console.log(`\n${failed} check(s) failed`); process.exit(1); }
  console.log('\nall checks passed');
})();
