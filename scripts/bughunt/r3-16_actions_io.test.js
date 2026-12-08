#!/usr/bin/env node
'use strict';
// Bug hunt round 3, src/16-actions-io.js. Runs against the src/ fragments (not script.js):
//   r3-16#1  local mode, first stop of a PARTLY funded ad (Not Paid + Driver, $100 budget with only $60 of
//            receipt funding): the stop returned the unspent BUDGET share (50/60) instead of keeping the
//            SPEND, so a $50 spend left only $10 on the receipt, and the customer balance got $50 back from
//            a $60 pool. A later $1 correction then re-charged the receipt $41.
const assert = require('node:assert/strict');
const loadBrowserSource = require('../helpers/load-browser-source.js');

const ESCAPE = "Security.escapeHtml = s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\"/g, '&quot;')";
const plain = value => JSON.parse(JSON.stringify(value));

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

const driverAd = (funded, extra = {}) => ({
  id: 'ad1', recordType: 'ad', status: 'Active', customerId: 'c1', pageId: 'p1', creatorId: 'admin',
  amountUSD: 100, paymentStatus: 'not_paid', isPaid: false, collectionMethod: 'driver',
  receiptAllocations: [{ receiptId: 'r1', amountUSD: funded }], dueAllocations: [],
  mergedPaidAllocations: [{ receiptId: 'r1', amountUSD: funded }],
  startDate: '2026-09-01T00:00:00.000Z', endDate: '2026-09-10T00:00:00.000Z', _lastModified: 2, ...extra
});
const paidReceipt = () => ({ id: 'r1', recordType: 'receipt', status: 'Paid', isPaid: true, customerId: 'c1', amountUSD: 500, _lastModified: 3 });

function stopFixture(ads) {
  const fixture = loadBrowserSource();
  const { sandbox, state, run } = fixture;
  run(ESCAPE);
  state.serverMode = false;
  state.customers = [{ id: 'c1', name: 'Customer', balance: 0, _lastModified: 1 }];
  state.pages = [{ id: 'p1', name: 'Page', customerIds: ['c1'], metaPageId: '1234567890', _lastModified: 1 }];
  state.receipts = [paidReceipt()];
  state.ads = ads;
  const nodes = { 'stop-ad-customer-informed': { checked: false, disabled: false }, 'stop-ad-submit': { disabled: false } };
  sandbox.document.body.insertAdjacentHTML = () => {};
  sandbox.document.getElementById = id => (id === 'stop-ad-modal'
    ? { remove() {}, dataset: { v: String(state.ads[0]?._lastModified ?? '') } }
    : (nodes[id] || null));
  const notes = [];
  sandbox.showNotification = (title, message, type) => notes.push({ title, message, type });
  const ad = () => state.ads.find(row => row.id === 'ad1');
  const stop = async spent => {
    nodes['stop-ad-spent'] = { value: String(spent) };
    await sandbox.confirmStopAd('ad1');
    return ad();
  };
  const remaining = () => run("getReceiptUsageStats(state.receipts.find(r => r.id === 'r1')).remainingUSD");
  return { ...fixture, notes, stop, remaining };
}

(async () => {
  console.log('r3-16_actions_io (bug hunt round 3)');

  await check('r3-16#1: first stop of a $100 ad funded with $60, spent $50, keeps $50 on the receipt and returns $10', async () => {
    const t = stopFixture([driverAd(60)]);
    const saved = await t.stop('50');
    assert.equal(saved.status, 'Stopped', JSON.stringify(t.notes));
    assert.deepEqual(plain(saved.receiptAllocations), [{ receiptId: 'r1', amountUSD: 50 }],
      'before: the receipt kept only $10 for a $50 spend');
    assert.deepEqual(plain(saved.mergedPaidAllocations), [{ receiptId: 'r1', amountUSD: 50 }]);
    assert.equal(t.state.customers[0].balance, 10, 'only the $10 of funding that was released goes back');
    assert.ok(t.notes.some(n => n.type === 'success' && n.message.includes('$10.00 returned')), JSON.stringify(t.notes));
  });

  await check('r3-16#1: a later $1 correction (50 -> 51) moves the receipt and the balance by $1, not $41', async () => {
    const t = stopFixture([driverAd(60)]);
    await t.stop('50');
    const before = t.remaining();
    const saved = await t.stop('51');
    assert.deepEqual(plain(saved.receiptAllocations), [{ receiptId: 'r1', amountUSD: 51 }]);
    assert.ok(Math.abs(before - t.remaining() - 1) < 0.005, `receipt charged ${before - t.remaining()} for a $1 correction`);
    assert.equal(t.state.customers[0].balance, 9);
  });

  await check('r3-16#1: a spend above the funding keeps every funded cent and returns nothing; corrections above it move no balance', async () => {
    const t = stopFixture([driverAd(60)]);
    let saved = await t.stop('80');
    assert.deepEqual(plain(saved.receiptAllocations), [{ receiptId: 'r1', amountUSD: 60 }]);
    assert.equal(t.state.customers[0].balance, 0, 'before: $20 that was never paid was returned to the balance');
    saved = await t.stop('70');
    assert.deepEqual(plain(saved.receiptAllocations), [{ receiptId: 'r1', amountUSD: 60 }]);
    assert.equal(t.state.customers[0].balance, 0);
    saved = await t.stop('40');
    assert.deepEqual(plain(saved.receiptAllocations), [{ receiptId: 'r1', amountUSD: 40 }]);
    assert.equal(t.state.customers[0].balance, 20);
  });

  await check('r3-16#1 control: a fully funded ad is unchanged (spent $40 of $100 returns $60; 40 -> 55 uses $15)', async () => {
    const t = stopFixture([driverAd(100)]);
    let saved = await t.stop('40');
    assert.deepEqual(plain(saved.receiptAllocations), [{ receiptId: 'r1', amountUSD: 40 }]);
    assert.equal(t.state.customers[0].balance, 60);
    saved = await t.stop('55');
    assert.deepEqual(plain(saved.receiptAllocations), [{ receiptId: 'r1', amountUSD: 55 }]);
    assert.equal(t.state.customers[0].balance, 45);
  });

  await check('r3-16#1 control: company money that tops the funding up to the budget is not "partly funded" (spent $50 keeps $10)', async () => {
    const t = stopFixture([driverAd(60, { companyDirectCoverageUSD: 40 })]);
    const saved = await t.stop('50');
    assert.equal(saved.status, 'Stopped', JSON.stringify(t.notes));
    assert.deepEqual(plain(saved.receiptAllocations), [{ receiptId: 'r1', amountUSD: 10 }],
      'company money is spent first, as on the server: the customer funding keeps only $10');
    assert.equal(t.state.customers[0].balance, 50);
  });

  await check('r3-16#1: company money plus part funding ($20 + $60 of $100), spent $50, keeps the $30 the customer spent', async () => {
    const t = stopFixture([driverAd(60, { companyDirectCoverageUSD: 20 })]);
    const saved = await t.stop('50');
    assert.equal(saved.status, 'Stopped', JSON.stringify(t.notes));
    assert.deepEqual(plain(saved.receiptAllocations), [{ receiptId: 'r1', amountUSD: 30 }]);
    assert.equal(t.state.customers[0].balance, 30);
  });

  if (failures) {
    console.log(`r3-16_actions_io: ${failures} check(s) failed`);
    process.exit(1);
  }
  console.log('r3-16_actions_io: all checks passed');
})().catch(error => {
  console.error(error);
  process.exit(1);
});
