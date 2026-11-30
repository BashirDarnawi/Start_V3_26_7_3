#!/usr/bin/env node
'use strict';
// Bug hunt u2-client-money-leftovers. Runs against the src/ fragments (not script.js):
//   #1  getReceiptGrossCollectionTarget divided a LYD-only receipt by the server's 0.001 placeholder
//       rate (or an unset 1): 500 LYD became a $500,000 target (the server's _financial_due_total
//       converts only at a trusted rate);
//   #2  the new-receipt risk warning fell back to that target for such a receipt and warned $500,000;
//   #3  (not a bug, guarded) the local legacy LYD due readers never convert at an untrusted rate.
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

const { state, run, sandbox } = loadBrowserSource();
const notPaidLyd = extra => ({
  id: 'r1', recordType: 'receipt', status: 'Not Paid', isPaid: false, customerId: 'c1',
  amountUSD: 0, amountLocal: 500, _lastModified: 1, ...extra
});

check('#1 a LYD-only receipt on the 0.001 placeholder rate gets no USD target', () => {
  const target = sandbox.getReceiptGrossCollectionTarget(notPaidLyd({ exchangeRate: 0.001 }), []);
  assert.equal(target.amountUSD, 0);
  assert.equal(target.amountLocal, 500);
});

check('#1 a LYD-only frozen debt on an unset rate 1 gets no USD target', () => {
  const target = sandbox.getReceiptGrossCollectionTarget(
    notPaidLyd({ amountLocal: 0, debtAmountLocal: 500, exchangeRate: 1 }), []);
  assert.equal(target.amountUSD, 0);
  assert.equal(target.amountLocal, 500);
});

check('#1 the net collection target follows the gross one', () => {
  const target = sandbox.getReceiptCollectionTarget(notPaidLyd({ exchangeRate: 0.001, companyCoveredUSD: 10 }), []);
  assert.equal(target.amountUSD, 0);
});

check('#1 a real receipt rate still converts LYD, and USD still prices LYD', () => {
  assert.equal(sandbox.getReceiptGrossCollectionTarget(notPaidLyd({ exchangeRate: 5 }), []).amountUSD, 100);
  const usdOnly = sandbox.getReceiptGrossCollectionTarget(notPaidLyd({ amountUSD: 100, amountLocal: 0, exchangeRate: 7 }), []);
  assert.equal(usdOnly.amountUSD, 100);
  assert.equal(usdOnly.amountLocal, 700);
});

check('#1 a receipt with no stored rate keeps the workspace-rate fallback', () => {
  state.defaultExchangeRate = 5;
  assert.equal(sandbox.getReceiptGrossCollectionTarget(notPaidLyd({}), []).amountUSD, 100);
});

check('#2 the new-receipt warning does not warn $500,000 for 500 LYD on the placeholder rate', () => {
  state.receipts = [notPaidLyd({ exchangeRate: 0.001, deliveryStatus: 'pending' })];
  state.ads = [];
  const amount = run('_receiptCustomerRiskDebtUSD(state.receipts[0])');
  assert.ok(amount < 1000, `warned $${amount}`);
  const notices = sandbox.getReceiptCustomerRiskNotices('c1');
  assert.ok(notices.every(notice => notice.amountUSD < 1000), JSON.stringify(notices.map(n => n.amountUSD)));
});

check('#2 a real debt is still warned', () => {
  state.receipts = [notPaidLyd({ exchangeRate: 5 })];
  assert.equal(run('_receiptCustomerRiskDebtUSD(state.receipts[0])'), 100);
});

check('#3 (guard) the local legacy LYD due mirror never converts at 0.001 or 1', () => {
  assert.equal(run('_localLegacyDueMinor({ dueAmountToUseLYD: 500, exchangeRate: 0.001 })'), 0);
  assert.equal(run('_localLegacyDueMinor({ dueAmountToUseLYD: 500, exchangeRate: 1 })'), 0);
  assert.equal(run('_localLegacyDueMinor({ dueAmountToUseLYD: 500, exchangeRate: 5 })'), 10000);
});

check('#3 (guard) migrateOldDataFormats writes no due row from a placeholder rate', () => {
  const ad = {
    id: 'ad1', recordType: 'ad', customerId: 'c1', status: 'Active', paymentStatus: 'not_paid', isPaid: false,
    collectionMethod: 'driver', linkedDeliveryReceiptId: 'r1', amountUSD: 100, receiptAllocations: [],
    dueAmountToUseLYD: 500, exchangeRate: 0.001
  };
  sandbox.migrateOldDataFormats({ records: { ads: [ad] }, collections: ['ads'], persist: false, numberRecords: false });
  assert.deepEqual(JSON.parse(JSON.stringify(ad.dueAllocations)), []);
});

if (failures) {
  console.log(`\n${failures} check(s) failed`);
  process.exit(1);
}
console.log('\nAll client money leftovers checks passed');
