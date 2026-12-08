#!/usr/bin/env node
// Bug hunt round 3, src/16b-old-lyd-debt.js, run against the authoritative src/ fragments (startup
// manifest, then the admin-tools lazy files, where the dialog ships).
//
// Local (no-server) mode. Two old Not Paid ads on one already-Paid receipt each kept their debt only as
// dinars, with no stored exchange rate. Pricing either one ran the local settle planner over EVERY ad on
// the receipt, and the planner threw "Stored funding exchange rate is invalid" on the sibling. The dialog
// showed only the generic failure and never offered "Release without recording", so both debts were stuck
// for good. The server plans this one ad alone and counts a sibling's unpriced figure as $0.
//
// Exits 1 when any check fails.
'use strict';

const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const loadBrowserSource = require('../helpers/load-browser-source.js');

const root = path.resolve(__dirname, '..', '..');
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'src', 'manifest.json'), 'utf8'));
const plain = value => JSON.parse(JSON.stringify(value));

let failures = 0;
async function check(name, fn) {
  try {
    await fn();
    console.log(`  PASS  ${name}`);
  } catch (error) {
    failures += 1;
    console.log(`  FAIL  ${name}\n        ${String(error && error.stack || error).split('\n').slice(0, 6).join('\n        ')}`);
  }
}

// A Paid office receipt: $100 = 500 LYD at rate 5.
const paidReceipt = () => ({
  id: 'R', recordType: 'receipt', customerId: 'c1', serialNumber: 'S-1', status: 'Paid', isPaid: true,
  amountUSD: 100, amountLocal: 500, exchangeRate: 5, deliveryStatus: 'Office', payments: [], transfers: [], _lastModified: 3
});
// 50 LYD owed on receipt R: no dollar row, no USD mirror; `rate` is the stored exchangeRate (absent when undefined).
const unpricedAd = (id, rate) => {
  const ad = {
    id, recordType: 'ad', customerId: 'c1', pageId: 'p1', creatorId: 'admin', status: 'Active', amountUSD: 10,
    paymentStatus: 'not_paid', isPaid: false, collectionMethod: 'in_shop', receiptId: 'R', linkedDeliveryReceiptId: '',
    receiptAllocations: [], dueAllocations: [], mergedPaidAllocations: [], dueAmountToUseUSD: 0, dueAmountToUseLYD: 50,
    startDate: '2026-11-01T00:00:00.000Z', endDate: '2026-11-08T00:00:00.000Z', editHistory: [], editCount: 0, _lastModified: 5
  };
  if (rate !== undefined) ad.exchangeRate = rate;
  return ad;
};

function fixture(ads) {
  const f = loadBrowserSource();
  const { sandbox, state, run } = f;
  for (const file of manifest.lazy['admin-tools.js']) run(fs.readFileSync(path.join(root, 'src', file), 'utf8'));
  sandbox.console = { ...sandbox.console, error() {}, warn() {} };
  state.serverMode = false;
  state.language = 'en';
  state.defaultExchangeRate = 0;  // nothing may price an old debt by guessing
  state.currentUser = { id: 'admin', name: 'Admin', role: 'Admin', permissions: {} };
  state.users = [state.currentUser];
  state.customers = [{ id: 'c1', name: 'Customer One', balance: 0, _lastModified: 1 }];
  state.pages = [{ id: 'p1', name: 'Page', customerIds: ['c1'], metaPageId: '1234567890', _lastModified: 1 }];
  state.receipts = [paidReceipt()];
  state.ads = ads;
  sandbox.showNotification = () => {};
  return { ...f, ad: id => state.ads.find(row => row && row.id === id) };
}

(async () => {
  console.log('r3-16b_old_lyd_debt');

  for (const [label, rate] of [['missing', undefined], ['blank', ''], ['null', null], ['0', 0]]) {
    await check(`a sibling's unpriced debt with a ${label} rate does not block pricing on a Paid receipt`, async () => {
      const f = fixture([unpricedAd('adA', rate), unpricedAd('adB', rate)]);
      const siblingBefore = JSON.stringify(f.ad('adB'));
      await f.sandbox.applyLocalOldLydDebt(f.ad('adA'), { rate: 5, expectedRecordMinorUSD: 1000 });
      const ad = f.ad('adA');
      assert.deepEqual(plain(ad.receiptAllocations), [{ receiptId: 'R', amountUSD: 10 }]);
      assert.deepEqual(plain(ad.dueAllocations), []);
      assert.equal(ad.dueAmountToUseLYD, 0);
      assert.equal(JSON.stringify(f.ad('adB')), siblingBefore, 'pricing one ad changed its sibling');
      assert.equal(f.sandbox.getAdUnpricedLydDebtReceiptId(f.ad('adB')), 'R', 'the sibling lost its own old debt');
      // The sibling is then priced the same way.
      await f.sandbox.applyLocalOldLydDebt(f.ad('adB'), { rate: 5, expectedRecordMinorUSD: 1000 });
      assert.deepEqual(plain(f.ad('adB').receiptAllocations), [{ receiptId: 'R', amountUSD: 10 }]);
      assert.equal(f.ad('adB').dueAmountToUseLYD, 0);
    });
  }

  await check('a refused paid conversion still leaves every ad as it was', async () => {
    const f = fixture([unpricedAd('adA'), unpricedAd('adB')]);
    f.state.receipts[0].amountUSD = 5;  // no room for $10
    const before = JSON.stringify(f.state.ads);
    await assert.rejects(() => f.sandbox.applyLocalOldLydDebt(f.ad('adA'), { rate: 5, expectedRecordMinorUSD: 1000 }), /insufficient/i);
    assert.equal(JSON.stringify(f.state.ads), before);
  });

  if (failures) {
    console.log(`\n${failures} check(s) failed`);
    process.exit(1);
  }
  console.log('\nAll checks passed');
})();
