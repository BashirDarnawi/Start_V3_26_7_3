#!/usr/bin/env node
/**
 * Bug hunt round 4, src/16-actions-io.js.
 *
 * 1. Reconciliation card: a live-sync redraw kept the typed spend and the tick, but drew the "I told the
 *    customer" box from the SAVED spend, so it came back disabled (and the sentence, the remaining amount
 *    and the button went back to their defaults). Save reads "checked and not disabled", so the tick was
 *    dropped without a word. render() now calls captureReconciliationEdits() before the swap and the
 *    function it returns after it: the preview runs again from the typed spend, and the user's tick stays
 *    when the box is still open and the remaining amount is the one they saw.
 *
 * Loads the authoritative src/ files (the main manifest), never the generated bundles.
 *
 * Run: node scripts/bughunt/r4-16_actions_io.test.js
 */
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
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

const { sandbox, state } = loadBrowserSource();
const doc = sandbox.document;

// One reconciliation card as renderReconciliationView draws it from the saved ad (the defaults).
function drawCard(ad, spentDefault) {
  const id = ad.id;
  const informed = ad.remainingCustomerInformed === true;
  const remaining = spentDefault === '' ? null : Math.max(ad.amountUSD - Number(spentDefault), 0);
  const words = sandbox.reconciliationWords(remaining, 'Customer', false);
  return {
    [`reconciliation-spent-${id}`]: { id: `reconciliation-spent-${id}`, type: 'text', value: spentDefault, defaultValue: spentDefault },
    [`reconciliation-informed-${id}`]: {
      id: `reconciliation-informed-${id}`, type: 'checkbox',
      checked: informed, defaultChecked: informed,
      disabled: informed || remaining === null || remaining <= 0
    },
    [`reconciliation-remaining-${id}`]: { textContent: remaining === null ? '—' : sandbox.fmtUsd(remaining) },
    [`reconciliation-result-${id}`]: { textContent: words[0], dataset: { customer: 'Customer' } },
    [`reconciliation-submit-label-${id}`]: { textContent: words[1], dataset: {} },
    [`reconciliation-informed-help-${id}`]: { textContent: '' }
  };
}

// The page: `live` is what getElementById finds; the container lists the spend inputs.
let live = {};
doc.getElementById = id => live[id] || null;
const container = {
  querySelectorAll: () => Object.values(live).filter(el => String(el.id || '').startsWith('reconciliation-spent-'))
};

// What render() does around the swap (src/12-views.js): note dirty fields, redraw, put them back where
// the default is unchanged, then run the reconciliation restore.
function liveSyncRedraw(nextCards) {
  const dirty = [];
  Object.values(live).forEach(el => {
    if (!el.id) return;
    if (el.type === 'checkbox') {
      if (el.checked !== el.defaultChecked) dirty.push({ id: el.id, checked: el.checked, defChecked: el.defaultChecked, kind: 'check' });
    } else if (el.value !== el.defaultValue) dirty.push({ id: el.id, value: el.value, def: el.defaultValue, kind: 'text' });
  });
  const restore = sandbox.captureReconciliationEdits(container);
  live = nextCards;
  dirty.forEach(s => {
    const el = live[s.id];
    if (!el) return;
    if (s.kind === 'check') { if (el.defaultChecked === s.defChecked) el.checked = s.checked; }
    else if (el.defaultValue === s.def) el.value = s.value;
  });
  restore();
}

function type(id, text) {
  live[`reconciliation-spent-${id}`].value = text;
  sandbox.updateReconciliationPreview(id);
}

// The exact reading confirmStopAd makes of the box.
const saveWouldConfirm = id => {
  const box = live[`reconciliation-informed-${id}`];
  return box.checked === true && box.disabled !== true;
};

(async () => {
  await check('render() captures reconciliation edits before the swap and restores them after the dirty fields', () => {
    const views = fs.readFileSync(path.join(__dirname, '../../src/12-views.js'), 'utf8');
    const capture = views.indexOf('captureReconciliationEdits(viewContainer)');
    const swap = views.indexOf('viewContainer.innerHTML = newViewHTML;');
    const restore = views.indexOf('_reconciliationRestore();');
    assert.ok(capture > 0 && swap > capture, 'captured before the swap');
    assert.ok(restore > swap, 'restored after the swap');
    assert.ok(restore > views.indexOf('_dirtyFields.forEach', swap), 'restored after the dirty fields are back');
  });

  await check('no saved spend: typed spend and tick survive a redraw, and Save reads the tick', () => {
    const ad = { id: 'a1', amountUSD: 50, customerId: 'c1' };
    state.ads = [ad];
    live = drawCard(ad, '');
    assert.equal(live['reconciliation-informed-a1'].disabled, true, 'drawn disabled');
    type('a1', '30');
    assert.equal(live['reconciliation-informed-a1'].disabled, false, 'typing a lower spend opens the box');
    live['reconciliation-informed-a1'].checked = true;
    const sentence = live['reconciliation-result-a1'].textContent;
    const label = live['reconciliation-submit-label-a1'].textContent;

    liveSyncRedraw(drawCard(ad, ''));

    assert.equal(live['reconciliation-spent-a1'].value, '30');
    assert.equal(live['reconciliation-informed-a1'].disabled, false, 'the box is open again');
    assert.equal(saveWouldConfirm('a1'), true, 'Save sends the confirmation');
    assert.equal(live['reconciliation-remaining-a1'].textContent, sandbox.fmtUsd(20));
    assert.equal(live['reconciliation-result-a1'].textContent, sentence, 'the sentence follows the typed spend');
    assert.equal(live['reconciliation-submit-label-a1'].textContent, label, 'so does the button');
  });

  await check('a redraw before the tick leaves the box open, not ticked', () => {
    const ad = { id: 'a2', amountUSD: 50, customerId: 'c1' };
    state.ads = [ad];
    live = drawCard(ad, '');
    type('a2', '30');
    liveSyncRedraw(drawCard(ad, ''));
    assert.equal(live['reconciliation-informed-a2'].disabled, false);
    assert.equal(live['reconciliation-informed-a2'].checked, false, 'never ticked for the user');
  });

  await check('an earlier confirmation: a re-tick for a new remainder survives the redraw', () => {
    const ad = { id: 'a3', amountUSD: 50, spentUSD: 40, remainingCustomerInformed: true, customerId: 'c1' };
    state.ads = [ad];
    live = drawCard(ad, '40.00');
    assert.equal(live['reconciliation-informed-a3'].disabled, true, 'drawn ticked and disabled');
    type('a3', '30');
    assert.equal(live['reconciliation-informed-a3'].checked, false, 'a new remainder needs a new tick');
    live['reconciliation-informed-a3'].checked = true; // equals the default again: not a dirty field
    liveSyncRedraw(drawCard(ad, '40.00'));
    assert.equal(saveWouldConfirm('a3'), true);
  });

  await check('the tick is not kept when the remaining amount changed under it', () => {
    const ad = { id: 'a4', amountUSD: 50, customerId: 'c1' };
    state.ads = [ad];
    live = drawCard(ad, '');
    type('a4', '30');
    live['reconciliation-informed-a4'].checked = true;
    const changed = { ...ad, amountUSD: 60 }; // the budget was edited on another device
    state.ads = [changed];
    liveSyncRedraw(drawCard(changed, ''));
    assert.equal(live['reconciliation-remaining-a4'].textContent, sandbox.fmtUsd(30), 'the preview shows the new remainder');
    assert.equal(live['reconciliation-informed-a4'].disabled, false);
    assert.equal(live['reconciliation-informed-a4'].checked, false, 'the customer was told 20, not 30');
  });

  await check('a redraw that emits another spend wins: no preview from the old typed text, no tick', () => {
    const ad = { id: 'a5', amountUSD: 50, customerId: 'c1' };
    state.ads = [ad];
    live = drawCard(ad, '');
    type('a5', '30');
    live['reconciliation-informed-a5'].checked = true;
    const synced = { ...ad, spentUSD: 50 }; // Meta synced the full spend meanwhile
    state.ads = [synced];
    liveSyncRedraw(drawCard(synced, '50.00'));
    assert.equal(live['reconciliation-spent-a5'].value, '50.00');
    assert.equal(live['reconciliation-informed-a5'].disabled, true, 'left as drawn');
    assert.equal(saveWouldConfirm('a5'), false);
  });

  await check('untouched cards and a card that left the list are left alone', () => {
    const ad = { id: 'a6', amountUSD: 50, customerId: 'c1' };
    const gone = { id: 'a7', amountUSD: 50, customerId: 'c1' };
    state.ads = [ad, gone];
    live = { ...drawCard(ad, ''), ...drawCard(gone, '') };
    type('a7', '10');
    const next = drawCard(ad, '');
    const before = JSON.stringify(next);
    liveSyncRedraw(next);
    assert.equal(JSON.stringify(live), before, 'nothing typed in a6: drawn as is; a7 is gone without an error');
  });

  if (failed) {
    console.log(`\n${failed} check(s) failed`);
    process.exit(1);
  }
  console.log('\nall checks passed');
})();
