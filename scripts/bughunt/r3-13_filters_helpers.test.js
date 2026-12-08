#!/usr/bin/env node
// Bug hunt round 3, src/13-filters-helpers.js, run against the authoritative src/ fragments.
//
// #1 Ads search took the digits of ANY term as a phone fragment: "ramadan 2026" also matched
//    every ad whose phone holds 2026. Only a phone-like term gives digits now (the Customers
//    search rule, _phoneLikeSearchDigits).
// #2 Delivery completion with the pre-filled proof (the receipt's first attachment) stored that
//    photo twice and pushed the sixth attachment out of the 6-photo cap.
// #3 Undo on the "Collected" message after "Edit Amount" erased the earlier collection instead
//    of restoring it; "not collected" also left collectedPayments/collectedMatchesReceipt behind.
//
// Run: node scripts/bughunt/r3-13_filters_helpers.test.js   (exits 1 when any check fails)
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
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

const plain = value => JSON.parse(JSON.stringify(value));

// ---------- #1 ----------
function adsFor(term) {
  const { state, run } = loadBrowserSource();
  state.customers = [{ id: 'c1', name: 'Customer' }];
  state.ads = [
    { id: 'ad-phone', customerId: 'c1', phoneNumber: '0912026555', metaCampaignName: 'Summer sale' },
    { id: 'ad-name', customerId: 'c1', phoneNumber: '0925550000', metaCampaignName: 'Ramadan 2026' }
  ];
  state.adSearch = term;
  return plain(run('getFilteredAds()')).map(ad => ad.id).sort();
}

// ---------- #3 ----------
function collectionFixture(receipt) {
  const fixture = loadBrowserSource();
  const { sandbox, state } = fixture;
  state.receipts = [receipt];
  const notices = [];
  const writes = [];
  sandbox.showNotification = (title, message, type, action) => notices.push({ title, message, type, action });
  sandbox.updateRecord = async (array, id, updates) => {
    writes.push(plain(updates));
    Object.assign(array.find(r => r.id === id), plain(updates));
    return true;
  };
  sandbox._closeUrlTrackedOverlay = () => {};
  return { ...fixture, notices, writes };
}

(async () => {
  await check('#1 a name-plus-number term does not match an unrelated ad by its phone digits', () => {
    assert.deepEqual(adsFor('ramadan 2026'), ['ad-name']);
  });
  await check('#1 a phone typed in any spelling still finds the ad', () => {
    assert.deepEqual(adsFor('0912026555'), ['ad-phone']);
    assert.deepEqual(adsFor('+218 91 202 6555'), ['ad-phone']);
    assert.deepEqual(adsFor('2026'), ['ad-name', 'ad-phone']);
  });

  await check('#2 a pre-filled proof is stored once and the sixth attachment is kept', () => {
    const { run } = loadBrowserSource();
    const build = run('typeof _deliveryProofPhotos === "function" ? _deliveryProofPhotos : null');
    assert.ok(build, '_deliveryProofPhotos is missing');
    const six = ['p0', 'p1', 'p2', 'p3', 'p4', 'p5'];
    assert.deepEqual(plain(build('p0', six)), six);
    assert.deepEqual(plain(build('p0', ['p0', 'p1'])), ['p0', 'p1']);
    // A new proof still goes first and the cap still holds; missing/odd inputs are safe.
    assert.deepEqual(plain(build('new', six)), ['new', 'p0', 'p1', 'p2', 'p3', 'p4']);
    assert.deepEqual(plain(build('new', ['', null, 'p1'])), ['new', 'p1']);
    assert.deepEqual(plain(build('new', undefined)), ['new']);
  });
  await check('#2 both saves of the delivery completion build photos that way', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', '..', 'src', '13-filters-helpers.js'), 'utf8');
    const body = (src.split('async function submitReceiptDeliveryCompletion(receiptId) {')[1] || '').split('\nasync function ')[0];
    assert.ok(body.includes('photos: _deliveryProofPhotos(imgData, receipt.photos)'));
    assert.ok(body.includes('updates.photos = _deliveryProofPhotos(imgData, full.photos)'));
    assert.ok(!/\[imgData, \.\.\./.test(body), 'an unguarded [imgData, ...photos] is still there');
  });

  await check('#3 Undo after "Edit Amount" brings the earlier collection back', async () => {
    const before = {
      collected: true, collectedAmount: 300, collectedPayments: [{ method: 'Cash (LYD)', amount: 300 }],
      collectedMatchesReceipt: false, collectedAt: '2026-01-05T10:00:00.000Z', collectedBy: 'u7'
    };
    const { state, run, sandbox, notices } = collectionFixture({ id: 'r1', amountLocal: 500, amountUSD: 100, ...plain(before) });
    sandbox.__rows = [{ method: 'Cash (LYD)', amount: 500 }];
    assert.equal(await run('_saveReceiptCollection(state.receipts[0], __rows, 500, true)'), true);
    assert.equal(state.receipts[0].collectedAmount, 500);
    const undo = notices[notices.length - 1].action;
    assert.ok(undo && typeof undo.run === 'function', 'the Collected message has no Undo');
    await undo.run();
    const after = plain(state.receipts[0]);
    for (const key of Object.keys(before)) assert.deepEqual(after[key], before[key], key);
  });
  await check('#3 Undo of an edit on an old record (amount only) keeps it collected', async () => {
    const { state, run, sandbox, notices } = collectionFixture({ id: 'r1', amountLocal: 500, amountUSD: 100, collected: true, collectedAmount: 300 });
    sandbox.__rows = [{ method: 'Cash (LYD)', amount: 500 }];
    await run('_saveReceiptCollection(state.receipts[0], __rows, 500, true)');
    await notices[notices.length - 1].action.run();
    const after = plain(state.receipts[0]);
    assert.equal(after.collected, true);
    assert.equal(after.collectedAmount, 300);
    assert.ok(!after.collectedPayments && !after.collectedMatchesReceipt && !after.collectedAt && !after.collectedBy);
  });
  await check('#3 Undo of a first collection still marks the receipt not collected, with no leftovers', async () => {
    const { state, run, sandbox, notices, writes } = collectionFixture({ id: 'r1', amountLocal: 500, amountUSD: 100 });
    sandbox.__rows = [{ method: 'Cash (LYD)', amount: 500 }];
    await run('_saveReceiptCollection(state.receipts[0], __rows, 500, true)');
    await notices[notices.length - 1].action.run();
    const after = plain(state.receipts[0]);
    assert.equal(after.collected, false);
    for (const key of ['collectedAmount', 'collectedPayments', 'collectedMatchesReceipt', 'collectedAt', 'collectedBy']) {
      assert.equal(after[key], null, key);
      assert.ok(key in writes[writes.length - 1], `${key} is not cleared`);
    }
  });

  if (failures) {
    console.error(`${failures} check(s) failed.`);
    process.exit(1);
  }
  console.log('All checks passed.');
})();
