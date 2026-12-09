#!/usr/bin/env node
// Bug hunt round 4, src/11-routing-cloud.js, run against the authoritative src/ fragment.
//
// #1 Escape in the photo preview (or the main-photo picker) opened above a receipt/ad form also
//    closed the form underneath: the overlay's own listener closed the overlay, the same key press
//    then bubbled to the document shortcut handler, where state.activeModal was still set, so
//    closeModal() ran and discarded everything typed and the attached photos. A capture-phase
//    handler now takes that Escape, so one press closes only the top layer.
//
// The keyboard section of the source file is evaluated on a small document that dispatches a key
// press the way a browser does: document capture listeners, the focused overlay's own listener,
// then document bubble listeners.
//
// Run: node scripts/bughunt/r4-11_routing_cloud.test.js   (exits 1 when any check fails)
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

let failures = 0;
function check(name, fn) {
  try {
    fn();
    console.log(`  PASS  ${name}`);
  } catch (error) {
    failures += 1;
    console.log(`  FAIL  ${name}\n        ${String(error && error.message || error).split('\n').join('\n        ')}`);
  }
}

const source = fs.readFileSync(path.resolve(__dirname, '../../src/11-routing-cloud.js'), 'utf8');
const from = source.indexOf('function executeCommand(');
const to = source.indexOf('// CLOUD SYNC (Simplified)');
assert.ok(from > 0 && to > from, 'the keyboard section of src/11-routing-cloud.js was found');
const keyboardSection = source.slice(from, to);

// overlays: ids of the body overlays that are open. ownListeners: what each overlay's own keydown
// listener does on Escape (as in src/13-filters-helpers.js: it only closes itself).
function fixture({ activeModal = 'receipt', overlays = [], commandPaletteOpen = false } = {}) {
  const open = new Set(overlays);
  const calls = [];
  const listeners = [];
  const closers = {
    'receipt-photo-viewer': 'closeReceiptPhotoViewer',
    'ad-primary-photo-picker': 'closeAdPrimaryPhotoPicker'
  };
  const sandbox = {
    state: { activeModal, commandPaletteOpen },
    window: {},
    document: {
      activeElement: null,
      addEventListener: (type, fn, options) => listeners.push({ type, fn, capture: options === true || !!(options && options.capture) }),
      getElementById: id => (open.has(id) ? { id, remove: () => open.delete(id) } : null),
      querySelector: () => null,
      querySelectorAll: () => []
    },
    closeModal: () => { calls.push('closeModal'); sandbox.state.activeModal = null; },
    toggleCommandPalette: () => { calls.push('toggleCommandPalette'); sandbox.state.commandPaletteOpen = !sandbox.state.commandPaletteOpen; },
    closeCustomerPagesDialog: () => { calls.push('closeCustomerPagesDialog'); open.delete('customer-pages-dialog'); }
  };
  for (const [id, name] of Object.entries(closers)) sandbox[name] = () => { calls.push(name); open.delete(id); };
  vm.createContext(sandbox);
  vm.runInContext(keyboardSection, sandbox, { filename: 'src/11-routing-cloud.js (keyboard section)' });

  function press(key, focusedOverlay = null) {
    const event = {
      key, ctrlKey: false, metaKey: false, defaultPrevented: false, stopped: false, stoppedNow: false,
      preventDefault() { this.defaultPrevented = true; },
      stopPropagation() { this.stopped = true; },
      stopImmediatePropagation() { this.stopped = true; this.stoppedNow = true; }
    };
    const runPhase = capture => {
      for (const listener of listeners) {
        if (event.stoppedNow) break;
        if (listener.type === 'keydown' && listener.capture === capture) listener.fn(event);
      }
    };
    runPhase(true);
    // The overlay's own listener (target phase): it closes itself and does not stop the event.
    if (!event.stopped && focusedOverlay && open.has(focusedOverlay) && key === 'Escape') sandbox[closers[focusedOverlay]]();
    if (!event.stopped) runPhase(false);
    return event;
  }
  return { sandbox, calls, open, press };
}

check('#1 Escape in the photo preview above a form closes the preview and keeps the form', () => {
  const { sandbox, calls, open, press } = fixture({ activeModal: 'receipt', overlays: ['receipt-photo-viewer'] });
  const event = press('Escape', 'receipt-photo-viewer');
  assert.equal(open.has('receipt-photo-viewer'), false, 'the preview closed');
  assert.deepEqual(calls, ['closeReceiptPhotoViewer'], 'only the preview was closed, once');
  assert.equal(sandbox.state.activeModal, 'receipt', 'the form underneath stays open');
  assert.equal(event.defaultPrevented, true);
});

check('#1 the same holds when focus is not inside the preview', () => {
  const { sandbox, calls, press } = fixture({ activeModal: 'ad', overlays: ['receipt-photo-viewer'] });
  press('Escape', null);
  assert.deepEqual(calls, ['closeReceiptPhotoViewer']);
  assert.equal(sandbox.state.activeModal, 'ad');
});

check('#1 Escape in the main-photo picker above a dialog closes only the picker', () => {
  const { sandbox, calls, open, press } = fixture({ activeModal: 'ad', overlays: ['ad-primary-photo-picker'] });
  press('Escape', 'ad-primary-photo-picker');
  assert.equal(open.has('ad-primary-photo-picker'), false);
  assert.deepEqual(calls, ['closeAdPrimaryPhotoPicker']);
  assert.equal(sandbox.state.activeModal, 'ad');
});

check('#1 a second Escape, with no overlay left, closes the form as before', () => {
  const { sandbox, calls, press } = fixture({ activeModal: 'receipt', overlays: ['receipt-photo-viewer'] });
  press('Escape', 'receipt-photo-viewer');
  press('Escape', null);
  assert.deepEqual(calls, ['closeReceiptPhotoViewer', 'closeModal']);
  assert.equal(sandbox.state.activeModal, null);
});

check('#1 the question box above the preview keeps its own Escape', () => {
  const { calls, open, press } = fixture({ activeModal: null, overlays: ['receipt-photo-viewer', 'app-ask'] });
  const event = press('Escape', null);
  assert.equal(open.has('receipt-photo-viewer'), true, 'the preview is not closed under an open question');
  assert.deepEqual(calls, []);
  assert.equal(event.stoppedNow, false, 'the key is left for the question box');
});

check('#1 other keys in the preview are not swallowed (arrows still change the photo)', () => {
  const { calls, open, press } = fixture({ activeModal: 'receipt', overlays: ['receipt-photo-viewer'] });
  const event = press('ArrowLeft', 'receipt-photo-viewer');
  assert.equal(event.stopped, false);
  assert.equal(open.has('receipt-photo-viewer'), true);
  assert.deepEqual(calls, []);
});

if (failures) {
  console.log(`\n${failures} check(s) failed`);
  process.exit(1);
}
console.log('\nAll checks passed');
