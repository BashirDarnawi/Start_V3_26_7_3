#!/usr/bin/env node
// Bug hunt round 3, src/08-data-audit.js, run against the authoritative src/ fragments.
//
// getAdLegacyDueMirrorUSD screened the 0.001 sentinel and the unset "1" on the ad's own rate but not on
// the fallback receipt rate. A Not Paid delivery receipt stored with rate 0.001 (the server clamps a
// blank rate up to that) and a rowless old ad holding only dueAmountToUseLYD = 500 gave
// 500 / 0.001 = $500,000 "used" on the receipt, and a receipt rate of 1 read 500 LYD as $500.
//
// Exits 1 when any check fails.
'use strict';

const assert = require('node:assert/strict');
const loadBrowserSource = require('../helpers/load-browser-source.js');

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

function fixture({ receiptRate, adRate, defaultRate = 5 }) {
  const f = loadBrowserSource();
  f.state.defaultExchangeRate = defaultRate;
  const receipt = {
    id: 'rec_1', receiptNumber: 'R1', isDelivery: true, isPaid: false, deliveryStatus: 'pending',
    amountUSD: 100, amountLYD: 500, debtAmountUSD: 100, exchangeRate: receiptRate,
  };
  const ad = {
    id: 'ad_1', isPaid: false, collectionMethod: 'driver', linkedDeliveryReceiptId: 'rec_1',
    dueAmountToUseLYD: 500, amountUSD: 100,
  };
  if (adRate !== undefined) ad.exchangeRate = adRate;
  f.state.receipts = [receipt];
  f.state.ads = [ad];
  return { ...f, receipt, ad };
}

console.log('r3-08_data_audit');

for (const adRate of [undefined, 1, 0.001]) {
  check(`a receipt rate of 0.001 never prices the old LYD mirror (ad rate ${adRate})`, () => {
    const { run, ad } = fixture({ receiptRate: 0.001, adRate });
    // Falls through to the office default rate (5): 500 / 5 = 100, never 500 / 0.001.
    assert.equal(run('getAdLegacyDueMirrorUSD')(ad, 'rec_1', 0.001), 100);
  });
}

check('a receipt rate of 1 never reads the dinars as dollars', () => {
  const { run, ad } = fixture({ receiptRate: 1 });
  assert.equal(run('getAdLegacyDueMirrorUSD')(ad, 'rec_1', 1), 100);
});

check('with no usable rate anywhere the mirror is 0, as on the server', () => {
  const { run, ad } = fixture({ receiptRate: 0.001, defaultRate: 0 });
  assert.equal(run('getAdLegacyDueMirrorUSD')(ad, 'rec_1', 0.001), 0);
  assert.equal(run('getAdLegacyDueMirrorUSD')(ad, 'rec_1', 1), 0);
});

check('the receipt card totals no longer show $500,000 used', () => {
  const { run } = fixture({ receiptRate: 0.001 });
  const due = run('getDeliveryReceiptDueUsage')('rec_1');
  assert.ok(due.usedDueUSD <= 100, `usedDueUSD was ${due.usedDueUSD}`);
  const usage = run('getReceiptUsageStats')('rec_1');
  assert.ok(usage.usedUSD <= 100, `usedUSD was ${usage.usedUSD}`);
});

check('a real receipt rate is still the fallback (test-money A4b), and a trusted ad rate still wins', () => {
  const { run, ad } = fixture({ receiptRate: 10 });
  assert.equal(run('getAdLegacyDueMirrorUSD')(ad, 'rec_1', 10), 50);
  assert.equal(run('getAdLegacyDueMirrorUSD')({ ...ad, exchangeRate: 4 }, 'rec_1', 10), 125);
  assert.equal(run('getAdLegacyDueMirrorUSD')({ ...ad, dueAmountToUseUSD: 20 }, 'rec_1', 0.001), 20);
});

if (failures) {
  console.log(`\n${failures} check(s) failed`);
  process.exit(1);
}
console.log('\nAll checks passed');
