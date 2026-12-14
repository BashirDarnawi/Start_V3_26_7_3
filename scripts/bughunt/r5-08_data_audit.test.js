#!/usr/bin/env node
// Bug hunt round 5, src/08-data-audit.js, run against the authoritative src/ fragments (startup manifest),
// never a built bundle. Local (no-server) mode throughout.
//
// #12 planLocalReceiptDebtAdUpdates (the local /unsettle) refused "owes another receipt" only for a due ROW
//     on another receipt. An old rowless ad keeps that debt as the scalar mirror (dueAmountToUseUSD, or its
//     LYD at a trusted ad rate) on its legacy receipt (In-Shop receiptId, Driver linkedDeliveryReceiptId,
//     oldest Driver receiptId). Changing a Paid receipt that part-funds such an ad to Not Paid rewrote the ad
//     onto that receipt and erased the other receipt's debt. The server refuses it since round 4
//     (server/main.py, legacy_due_id); the local twin now throws the same refusal.
// #13 _localLegacyDueMinor threw "Stored funding exchange rate is invalid" on a missing, null, blank, 0 or
//     junk ad rate, so local mode could not mark the linked receipt Paid, nor edit it once Paid. Like the
//     server's _financial_legacy_lyd_due_minor it now reads every untrusted rate (also above 1000) as $0.
//
// Run: node scripts/bughunt/r5-08_data_audit.test.js (exits 1 when any check fails)
'use strict';

const assert = require('node:assert/strict');
const loadBrowserSource = require('../helpers/load-browser-source.js');

const OWES_ANOTHER = 'A receipt funding an ad that owes another receipt must remain paid';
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

// An office receipt of customer c1 at rate 5.
const receipt = (id, extra = {}) => ({
  id, recordType: 'receipt', customerId: 'c1', serialNumber: `S-${id}`, status: 'Not Paid', isPaid: false,
  amountUSD: 20, amountLocal: 100, exchangeRate: 5, deliveryStatus: 'Office', statusDetail: { notPaidCollection: 'office' },
  payments: [], transfers: [], _lastModified: 3, ...extra
});
const paid = (id, extra = {}) => receipt(id, { status: 'Paid', isPaid: true, ...extra });

function fixture({ ads, receipts }) {
  const f = loadBrowserSource();
  const { sandbox, state } = f;
  sandbox.console = { ...sandbox.console, error() {}, warn() {} };
  state.serverMode = false;
  state.language = 'en';
  state.defaultExchangeRate = 0;  // nothing may price an old debt by guessing
  state.currentUser = { id: 'admin', name: 'Admin', role: 'Admin', permissions: {} };
  state.users = [state.currentUser];
  state.customers = [{ id: 'c1', name: 'Customer One', balance: 0, _lastModified: 1 }];
  state.receipts = receipts;
  state.ads = ads;
  const notes = [];
  sandbox.showNotification = (title, message, type) => notes.push({ title, message, type });
  const ad = id => state.ads.find(row => row && row.id === id);
  const rec = id => state.receipts.find(row => row && row.id === id);
  return { ...f, notes, ad, rec };
}

console.log('r5-08_data_audit');

(async () => {
  // ---------------------------------------------------------------- #12

  // Ad A (the finding's shape): $50, $30 paid from R1, $20 still owed on R2 as the scalar mirror only.
  const oldShopAd = (extra = {}) => ({
    id: 'adA', recordType: 'ad', customerId: 'c1', status: 'Active', amountUSD: 50,
    paymentStatus: 'not_paid', isPaid: false, collectionMethod: 'in_shop', receiptId: 'R2', linkedDeliveryReceiptId: '',
    receiptAllocations: [{ receiptId: 'R1', amountUSD: 30 }], dueAllocations: [], dueAmountToUseUSD: 20, _lastModified: 5, ...extra
  });
  const blockedShapes = [
    ['In-Shop, USD mirror on R2', oldShopAd()],
    ['In-Shop, LYD mirror on R2 at a trusted ad rate', oldShopAd({ dueAmountToUseUSD: 0, dueAmountToUseLYD: 100, exchangeRate: 5 })],
    ['oldest Driver row (receiptId only)', oldShopAd({ collectionMethod: 'driver', receiptId: 'R2', linkedDeliveryReceiptId: '' })],
    ['Driver with an empty dueAllocations array', oldShopAd({ collectionMethod: 'driver', receiptId: 'R2', linkedDeliveryReceiptId: 'R2' })],
    ['no dueAllocations key at all', (() => { const ad = oldShopAd(); delete ad.dueAllocations; return ad; })()]
  ];
  for (const [label, shape] of blockedShapes) {
    await check(`#12 a local unsettle of R1 keeps the old debt R2 holds as the scalar mirror (${label})`, async () => {
      const f = fixture({ ads: [shape], receipts: [paid('R1', { amountUSD: 30, amountLocal: 150 }), receipt('R2')] });
      const before = JSON.stringify(f.ad('adA'));
      const usedBefore = f.sandbox.getDeliveryReceiptDueUsage('R2').usedDueUSD;
      assert.equal(usedBefore, 20);
      assert.throws(() => f.sandbox.planLocalReceiptDebtAdUpdates('R1'), error => error.message === OWES_ANOTHER);
      const saved = await f.sandbox.updateRecord(f.state.receipts, 'R1', { status: 'Not Paid' });
      assert.equal(saved, false, 'the unsettle went through');
      assert.equal(JSON.stringify(f.ad('adA')), before, 'a refused unsettle changed the ad');
      assert.equal(f.rec('R1').status, 'Paid');
      assert.equal(f.sandbox.getDeliveryReceiptDueUsage('R2').usedDueUSD, 20, 'R2 lost the debt');
      assert.deepEqual(f.notes.map(note => [note.title, note.type]), [['Receipt conversion blocked', 'error']]);
    });
  }

  await check('#12 the refusal is narrow: with no mirror owed on R2 the unsettle still converts (as the server)', async () => {
    const none = fixture({ ads: [oldShopAd({ dueAmountToUseUSD: 0 })], receipts: [paid('R1', { amountUSD: 30 }), receipt('R2')] });
    assert.equal(await none.sandbox.updateRecord(none.state.receipts, 'R1', { status: 'Not Paid' }), true, JSON.stringify(none.notes));
    assert.deepEqual(plain(none.ad('adA').dueAllocations), [{ receiptId: 'R1', amountUSD: 30 }]);
    assert.equal(none.ad('adA').receiptId, 'R1');
    // An unpriced LYD mirror on R2 keeps its own u1#3 refusal, which names the ad.
    const unpriced = fixture({ ads: [oldShopAd({ dueAmountToUseUSD: 0, dueAmountToUseLYD: 100 })], receipts: [paid('R1', { amountUSD: 30 }), receipt('R2')] });
    assert.throws(() => unpriced.sandbox.planLocalReceiptDebtAdUpdates('R1'), error => error.message === `${OWES_ANOTHER}: adA`);
  });

  // ---------------------------------------------------------------- #13

  await check('#13 _localLegacyDueMinor reads every untrusted ad rate as $0 and never throws (_financial_legacy_lyd_due_minor)', () => {
    const f = fixture({ ads: [], receipts: [] });
    const minor = rate => {
      const ad = { dueAmountToUseLYD: 500 };
      if (rate !== 'missing') ad.exchangeRate = rate;
      return f.sandbox._localLegacyDueMinor(ad);
    };
    for (const rate of ['missing', undefined, null, '', '  ', 0, '0', -5, 'abc', true, false, NaN, Infinity, [5], 1, '1.0', 0.001, 0.0005, 1000.5]) {
      assert.equal(minor(rate), 0, `rate ${JSON.stringify(rate)}`);
    }
    assert.equal(minor(5), 10000);
    assert.equal(minor('5'), 10000);
    assert.equal(minor(' 5 '), 10000);
    assert.equal(minor(1000), 50);
    assert.equal(f.sandbox._localLegacyDueMinor({ dueAmountToUseUSD: 20, exchangeRate: null }), 2000);
    // Junk money amounts still refuse, as _financial_minor does.
    for (const lyd of ['abc', -1, true]) {
      assert.throws(() => f.sandbox._localLegacyDueMinor({ dueAmountToUseLYD: lyd, exchangeRate: 5 }), /Stored funding amount is invalid/);
    }
  });

  for (const rate of ['missing', null, '', 0]) {
    await check(`#13 a local receipt with an old LYD-only ad debt is marked Paid (ad rate ${JSON.stringify(rate)}), the debt is never converted`, async () => {
      const ad = {
        id: 'a1', recordType: 'ad', customerId: 'c1', status: 'Active', amountUSD: 100,
        paymentStatus: 'not_paid', isPaid: false, collectionMethod: 'in_shop', receiptId: 'r1', linkedDeliveryReceiptId: '',
        receiptAllocations: [], dueAllocations: [], dueAmountToUseUSD: 0, dueAmountToUseLYD: 500, _lastModified: 5
      };
      if (rate !== 'missing') ad.exchangeRate = rate;
      const f = fixture({ ads: [ad], receipts: [receipt('r1', { amountUSD: 100, amountLocal: 500 })] });
      const before = JSON.stringify(f.ad('a1'));
      const saved = await f.sandbox.updateRecord(f.state.receipts, 'r1', { status: 'Paid' });
      assert.equal(saved, true, JSON.stringify(f.notes));
      assert.equal(f.rec('r1').status, 'Paid');
      assert.equal(JSON.stringify(f.ad('a1')), before, 'the settle converted an unpriced mirror');
    });
  }

  await check('#13 a Paid local receipt stays editable while a Paid ad linking it keeps a leftover LYD figure with no rate', async () => {
    const leftover = {
      id: 'a2', recordType: 'ad', customerId: 'c1', status: 'Active', amountUSD: 10,
      paymentStatus: 'paid', isPaid: true, collectionMethod: '', receiptId: 'r1', linkedDeliveryReceiptId: 'r1',
      receiptAllocations: [{ receiptId: 'r1', amountUSD: 10 }], dueAllocations: [], dueAmountToUseUSD: 0, dueAmountToUseLYD: 500, _lastModified: 5
    };
    const f = fixture({ ads: [leftover], receipts: [paid('r1', { amountUSD: 100, amountLocal: 500 })] });
    const saved = await f.sandbox.updateRecord(f.state.receipts, 'r1', { notes: 'checked' });
    assert.equal(saved, true, JSON.stringify(f.notes));
    assert.equal(f.rec('r1').notes, 'checked');
    // The capacity check still counts the ad's paid row.
    assert.equal(f.sandbox._localAdCommittedMinor(leftover, 'r1'), 1000);
  });

  if (failures) {
    console.log(`\n${failures} check(s) failed`);
    process.exit(1);
  }
  console.log('\nall checks passed');
})();
