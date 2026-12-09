#!/usr/bin/env node
// Bug hunt round 4, src/13-filters-helpers.js, run against the authoritative src/ fragments.
//
// #1 The Refund dialog is drawn from the ad as opened (state.modalData), but Save sent the LIVE ad's
//    version: after a colleague's refund synced in, Save was accepted and silently replaced or undid
//    it. Save now sends the opened version (as saveTopUps), and a version conflict reloads the ad
//    into the open dialog so the current refund is seen before saving again.
// #2 Customer-level company coverage ignored the paid rows an old Driver ad keeps only in
//    mergedPaidAllocations, so it offered company money for dollars the customer already paid
//    (the client half; the server's ad_funded_minor reads the same fallback).
//
// Run: node scripts/bughunt/r4-13_filters_helpers.test.js   (exits 1 when any check fails)
'use strict';

const assert = require('node:assert/strict');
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

// ---------- #1 ----------
// Admin A opened the dialog on version 100 (no refund); a colleague's Partial $50 synced in as 200.
function refundFixture({ serverMode, form }) {
  const fixture = loadBrowserSource();
  const { sandbox, state } = fixture;
  const opened = {
    id: 'ad1', customerId: 'c1', status: 'Active', amountUSD: 100, amountLocal: 500,
    receiptAllocations: [{ receiptId: 'r1', amountUSD: 100 }], _lastModified: 100
  };
  const live = {
    ...opened, status: 'Canceled', refundType: 'Partial', refundAmount: 50, refundStatus: 'Pending',
    preRefundStatus: 'Active', spentUSD: 50,
    refundAllocationBaseline: [{ receiptId: 'r1', amountUSD: 100 }],
    receiptAllocations: [{ receiptId: 'r1', amountUSD: 50 }], _lastModified: 200
  };
  state.serverMode = serverMode;
  state.ads = [live];
  state.activeModal = 'refund';
  state.modalData = opened;
  const fields = { 'refund-type': form.type, 'refund-amount': String(form.amount || 0), 'refund-status': 'Pending' };
  sandbox.document.getElementById = id => (id in fields ? { value: fields[id] } : null);
  const calls = { server: [], local: [], notices: [], rendered: 0, closed: 0 };
  sandbox.showNotification = (title, message, type) => calls.notices.push({ title, message, type });
  sandbox.renderModal = () => { calls.rendered += 1; };
  sandbox.closeModal = () => { calls.closed += 1; };
  sandbox.buildServerAdMutationData = updates => updates;
  return { ...fixture, calls, opened, live };
}

(async () => {
  await check('#1 a server refund save is checked against the version the dialog was opened on', async () => {
    const { sandbox, run, calls } = refundFixture({ serverMode: true, form: { type: 'None' } });
    sandbox.saveAdThroughAtomicServer = async (action, adId, expected) => { calls.server.push(expected); return {}; };
    await run('saveRefund()');
    assert.deepEqual(calls.server, [100], 'the live version was sent, so the server could not refuse the stale dialog');
  });

  await check('#1 a version conflict reloads the ad into the open dialog and says so', async () => {
    const { sandbox, state, run, calls, live } = refundFixture({ serverMode: true, form: { type: 'Partial', amount: 20 } });
    sandbox.saveAdThroughAtomicServer = async () => {
      throw Object.assign(new Error('Conflict: record was modified'), { status: 409 });
    };
    sandbox.apiGetEntity = async () => ({ id: 'ad1', data: live, lastModified: 200 });
    sandbox.applyValidatedServerEntityBatch = () => [live];
    await run('saveRefund()');
    assert.equal(calls.closed, 0, 'the dialog closed as if the refund was saved');
    assert.equal(state.modalData, state.ads[0], 'the dialog still holds the ad as first opened');
    assert.equal(state.modalData.refundType, 'Partial');
    assert.equal(state.modalData.refundAmount, 50);
    assert.ok(calls.rendered >= 1, 'the dialog was not redrawn');
    const notice = calls.notices[calls.notices.length - 1];
    assert.equal(notice.type, 'warning');
    assert.match(notice.message, /latest version/);
    // The colleague's refund is untouched.
    assert.equal(state.ads[0].refundAmount, 50);
  });

  await check('#1 the write-through save (server mode off) carries the opened version too', async () => {
    const { sandbox, run, calls } = refundFixture({ serverMode: false, form: { type: 'None' } });
    sandbox.updateRecord = async (array, id, updates, expected) => { calls.local.push(expected); return true; };
    await run('saveRefund()');
    assert.deepEqual(calls.local, [100]);
  });

  await check('#1 a dialog whose snapshot has no version still saves against the live ad', async () => {
    const { sandbox, state, run, calls } = refundFixture({ serverMode: true, form: { type: 'None' } });
    delete state.modalData._lastModified;
    sandbox.saveAdThroughAtomicServer = async (action, adId, expected) => { calls.server.push(expected); return {}; };
    await run('saveRefund()');
    assert.deepEqual(calls.server, [200]);
  });

  // ---------- #2 ----------
  const coverable = ad => {
    const { state, run } = loadBrowserSource();
    state.receipts = [{ id: 'D1', customerId: 'c1', status: 'Paid', isPaid: true, amountUSD: 0 }];
    state.ads = [{
      id: 'ad1', customerId: 'c1', status: 'Stopped', amountUSD: 100, spentUSD: 100,
      paymentStatus: 'Not Paid', isPaid: false, collectionMethod: 'driver', linkedDeliveryReceiptId: 'D1',
      receiptAllocations: [], dueAllocations: [], ...ad
    }];
    assert.equal(run('getAdPaymentState(state.ads[0])'), 'not_paid', 'fixture: the ad must read as Not Paid');
    return run('getCustomerCoverableAdDebt("c1").totalUSD');
  };
  await check('#2 an old Driver ad\'s merged-only paid rows count as funding in the coverable gap', () => {
    assert.equal(coverable({ mergedPaidAllocations: [{ receiptId: 'R1', amountUSD: 40 }] }), 60);
  });
  await check('#2 real paid rows still win over the merged copy, and a plain ad is unchanged', () => {
    assert.equal(coverable({
      receiptAllocations: [{ receiptId: 'R1', amountUSD: 30 }],
      mergedPaidAllocations: [{ receiptId: 'R1', amountUSD: 40 }]
    }), 70);
    assert.equal(coverable({}), 100);
    // Only Driver ads kept paid rows there (the server's ad_funded_minor rule).
    assert.equal(coverable({
      collectionMethod: 'in_shop', linkedDeliveryReceiptId: '',
      mergedPaidAllocations: [{ receiptId: 'R1', amountUSD: 40 }]
    }), 100);
  });

  if (failures) {
    console.error(`${failures} check(s) failed.`);
    process.exit(1);
  }
  console.log('All checks passed.');
})();
