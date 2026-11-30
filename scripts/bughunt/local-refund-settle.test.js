#!/usr/bin/env node
// Local-mode refund and terminal settle must follow the server's money rules (_financial_apply_refund,
// _financial_apply_relink + settled_relink_stop_baseline). Every check drives the real code paths from src/
// (confirmStopAd, saveRefund, handleModalSubmit) in a local workspace; nothing re-implements the math.
//   src-main-63#3  a refund of a Stopped ad works from its spend, and undo restores status and spend
//   src-main-63#4  a mixed Not Paid + In Shop ad returns the unpaid promise before paid credit
//   src-main-69#5  a terminal settle is refused while a refund is active
//   src-main-69#4  a terminal settle converts the stop baseline, so a spend correction charges the paid receipt
'use strict';

const loadBrowserSource = require('../helpers/load-browser-source.js');

let passed = 0;
let failed = 0;
function check(name, condition, detail) {
  if (condition) {
    passed++;
    console.log(`  PASS  ${name}`);
  } else {
    failed++;
    console.log(`  FAIL  ${name}${detail ? `\n        ${detail}` : ''}`);
  }
}

const cents = value => Math.round(Number(value || 0) * 100);
const near = (a, b) => cents(a) === cents(b);
// Funding rows as "receipt:amount" (zero rows dropped, sorted) so two pools compare exactly.
const funded = list => (Array.isArray(list) ? list : [])
  .filter(row => row && cents(row.amountUSD) > 0)
  .map(row => `${row.receiptId}:${(cents(row.amountUSD) / 100).toFixed(2)}`)
  .sort()
  .join(',');
const show = value => JSON.stringify(value);

const START = '2026-11-01T00:00:00.000Z';
const END = '2026-11-10T00:00:00.000Z';

function paidReceipt(id, amountUSD) {
  return {
    id, recordType: 'receipt', customerId: 'c1', createdBy: 'admin', status: 'Paid', isPaid: true,
    amountUSD, amountLocal: amountUSD * 5, exchangeRate: 5, serialNumber: id, finalReceiptNo: id,
    deliveryStatus: 'Office', isReceivedInOffice: true, statusDetail: { paidCollection: 'office' },
    payments: [{ method: 'Cash (LYD)', amount: amountUSD * 5, rate: 1, rate2: 5, collectionType: 'office' }],
    transfers: [], _lastModified: 1
  };
}

function unpaidShopReceipt(id, amountUSD) {
  return {
    id, recordType: 'receipt', customerId: 'c1', createdBy: 'admin', status: 'Not Paid', isPaid: false,
    amountUSD, amountLocal: amountUSD * 5, exchangeRate: 5, serialNumber: id, deliveryStatus: 'Office',
    statusDetail: { notPaidCollection: 'office' }, payments: [],
    plannedPayments: [{ method: 'Cash (LYD)', amount: amountUSD * 5, rate: 1, rate2: 5, collectionType: 'office' }],
    transfers: [], _lastModified: 1
  };
}

function baseAd(fields) {
  return {
    recordType: 'ad', customerId: 'c1', pageId: 'pg1', creatorId: 'admin', createdBy: 'admin',
    status: 'Active', refundType: 'None', exchangeRate: 5, topUps: [], adLinks: [],
    receiptAllocations: [], dueAllocations: [], mergedPaidAllocations: [],
    startDate: START, endDate: END, _lastModified: 10,
    ...fields
  };
}

// A fresh local workspace per scenario, with the DOM inputs each real flow reads.
function workspace({ receipts, ads }) {
  const fx = loadBrowserSource();
  const { sandbox, state, run } = fx;
  state.serverMode = false;
  state.customers = [{ id: 'c1', name: 'Customer', createdBy: 'admin' }];
  state.pages = [{ id: 'pg1', name: 'Page', customerIds: ['c1'] }];
  state.receipts = receipts;
  state.ads = ads;
  const notes = [];
  sandbox.showNotification = (title, message, type) => notes.push({ title, message, type });
  sandbox.renderModal = () => {};
  sandbox.updateUrlParams = () => {};
  sandbox.closeModal = () => { state.activeModal = null; state.modalData = null; };
  sandbox.document.querySelector = () => null;
  let dom = {};
  sandbox.document.getElementById = id => (Object.prototype.hasOwnProperty.call(dom, id) ? dom[id] : null);
  const input = value => ({ value: String(value), checked: false, disabled: true, dataset: {}, classList: { add() {}, remove() {} } });
  const setDom = values => {
    dom = {};
    for (const [key, value] of Object.entries(values)) dom[key] = input(value);
  };
  const ad = id => state.ads.find(row => row.id === id);
  const receipt = id => state.receipts.find(row => row.id === id);
  const usedUSD = id => run('getReceiptUsageStats')(receipt(id)).usedUSD;
  const spendUSD = id => run('getAdSpendUSD')(ad(id));

  // Manage Refund -> Save Refund, exactly as the modal submits it.
  async function refund(id, type, amount, status = 'Refunded') {
    state.activeModal = 'refund';
    state.modalData = ad(id);
    setDom({ 'refund-type': type, 'refund-amount': amount, 'refund-status': status });
    await run('saveRefund()');
  }
  // Stop Ad / Edit Stop Details with the final spend.
  async function stop(id, spentUSD) {
    setDom({ 'stop-ad-spent': spentUSD, 'stop-ad-customer-informed': '' });
    await run(`confirmStopAd(${JSON.stringify(id)})`);
  }
  // Edit Ad -> Paid, funded from paid receipt rows: the terminal SETTLE goes through handleModalSubmit.
  async function settle(id, allocations) {
    state.activeModal = 'ad';
    state.modalData = ad(id);
    state.tempAdPhotos = [];
    state.tempAdPhotosDirty = false;
    state.tempAdPrimaryPhotoDirty = false;
    state.tempAdFunding = { allocations: allocations.map(row => ({ ...row })) };
    setDom({
      'ad-payment-status': 'paid', 'ad-collection-method': '', 'ad-linked-receipt-id': '',
      'ad-start-date': START.slice(0, 10), 'ad-end-date': END.slice(0, 10), 'ad-days': '9',
      'ad-page': 'pg1', 'ad-customer-id': 'c1'
    });
    notes.length = 0;
    await run('handleModalSubmit()');
  }
  return { ...fx, notes, ad, receipt, usedUSD, spendUSD, refund, stop, settle };
}

async function main() {
  console.log('\nsrc-main-63#3  refund of a Stopped ad works from its spend; undo restores status and spend');
  {
    const w = workspace({
      receipts: [paidReceipt('r1', 100)],
      ads: [baseAd({ id: 'adS', amountUSD: 100, amountLocal: 500, paymentStatus: 'paid', isPaid: true,
        receiptAllocations: [{ receiptId: 'r1', amountUSD: 100 }], receiptIds: ['r1'], fundingReceiptId: 'r1', receiptId: 'r1' })]
    });
    await w.stop('adS', 30);
    const stopped = w.ad('adS');
    check('pre-condition: the local stop keeps the $100 budget and records $30 of spend on r1',
      stopped.status === 'Stopped' && near(stopped.spentUSD, 30) && funded(stopped.receiptAllocations) === 'r1:30.00',
      show({ status: stopped.status, spentUSD: stopped.spentUSD, paid: stopped.receiptAllocations }));

    await w.refund('adS', 'Partial', 10);
    let a = w.ad('adS');
    check('a $10 partial refund leaves $20 of spend (the server records 20), not $90 from the budget',
      a.status === 'Canceled' && near(a.refundAmount, 10) && near(a.spentUSD, 20) && near(w.spendUSD('adS'), 20),
      show({ status: a.status, refundAmount: a.refundAmount, spentUSD: a.spentUSD, spend: w.spendUSD('adS') }));
    check('the receipt allocation and the spend agree: r1 holds $20',
      funded(a.receiptAllocations) === 'r1:20.00' && near(w.usedUSD('r1'), 20),
      show({ paid: a.receiptAllocations, r1Used: w.usedUSD('r1') }));
    check('the refund remembers the status and spend from before it (preRefundStatus / preRefundSpentUSD)',
      a.preRefundStatus === 'Stopped' && near(a.preRefundSpentUSD, 30),
      show({ preRefundStatus: a.preRefundStatus, preRefundSpentUSD: a.preRefundSpentUSD }));

    await w.refund('adS', 'Partial', 10, 'Pending');
    a = w.ad('adS');
    check('re-saving the same refund changes no money (idempotent)',
      near(a.spentUSD, 20) && funded(a.receiptAllocations) === 'r1:20.00' && a.preRefundStatus === 'Stopped' && near(a.preRefundSpentUSD, 30),
      show({ spentUSD: a.spentUSD, paid: a.receiptAllocations, preRefundStatus: a.preRefundStatus }));

    await w.refund('adS', 'Partial', 5);
    a = w.ad('adS');
    check('changing the refund to $5 works from the pre-refund spend: $25 left',
      near(a.spentUSD, 25) && funded(a.receiptAllocations) === 'r1:25.00',
      show({ spentUSD: a.spentUSD, paid: a.receiptAllocations }));

    await w.refund('adS', 'Partial', 50);
    a = w.ad('adS');
    check('a refund larger than the spend is capped at the $30 the ad still holds',
      near(a.refundAmount, 30) && near(a.spentUSD, 0) && funded(a.receiptAllocations) === '',
      show({ refundAmount: a.refundAmount, spentUSD: a.spentUSD, paid: a.receiptAllocations }));

    await w.refund('adS', 'Full', 100);  // the modal pre-fills Full with the budget
    a = w.ad('adS');
    check('a Full refund returns the $30 spend, not the $100 budget',
      a.refundType === 'Full' && near(a.refundAmount, 30) && near(a.spentUSD, 0) && funded(a.receiptAllocations) === '',
      show({ refundType: a.refundType, refundAmount: a.refundAmount, spentUSD: a.spentUSD }));

    await w.refund('adS', 'None', 0, 'Pending');
    a = w.ad('adS');
    check('undo returns the ad to Stopped (the server restores preRefundStatus), not Canceled',
      a.status === 'Stopped' && a.refundType === 'None',
      show({ status: a.status, refundType: a.refundType }));
    check('undo restores the $30 spend instead of clearing it (spend no longer reads as the $100 budget)',
      near(a.spentUSD, 30) && near(w.spendUSD('adS'), 30) && funded(a.receiptAllocations) === 'r1:30.00' && near(w.usedUSD('r1'), 30),
      show({ spentUSD: a.spentUSD, spend: w.spendUSD('adS'), paid: a.receiptAllocations, r1Used: w.usedUSD('r1') }));
    check('undo clears the refund baselines and the pre-refund stamps',
      a.refundAllocationBaseline == null && a.refundDueBaseline == null && a.preRefundStatus === undefined && a.preRefundSpentUSD === undefined,
      show({ refundAllocationBaseline: a.refundAllocationBaseline, preRefundStatus: a.preRefundStatus, preRefundSpentUSD: a.preRefundSpentUSD }));
  }

  {
    const w = workspace({
      receipts: [paidReceipt('r1', 100)],
      ads: [baseAd({ id: 'adA', amountUSD: 100, amountLocal: 500, paymentStatus: 'paid', isPaid: true,
        receiptAllocations: [{ receiptId: 'r1', amountUSD: 100 }], receiptIds: ['r1'], fundingReceiptId: 'r1', receiptId: 'r1' })]
    });
    await w.refund('adA', 'Partial', 10, 'Pending');
    let a = w.ad('adA');
    check('a live ad still refunds against its whole amount: $10 of $100 leaves $90',
      near(a.spentUSD, 90) && funded(a.receiptAllocations) === 'r1:90.00',
      show({ spentUSD: a.spentUSD, paid: a.receiptAllocations }));
    check('the live ad\'s refund remembers it was Active (and had no recorded spend)',
      a.preRefundStatus === 'Active' && a.preRefundSpentUSD === undefined,
      show({ preRefundStatus: a.preRefundStatus, preRefundSpentUSD: a.preRefundSpentUSD }));
    await w.refund('adA', 'None', 0);
    a = w.ad('adA');
    check('undoing a live ad\'s refund makes it Active again and lets it be topped up',
      a.status === 'Active' && w.run('_isAdToppable')(a) === true && a.spentUSD === undefined && funded(a.receiptAllocations) === 'r1:100.00',
      show({ status: a.status, toppable: w.run('_isAdToppable')(a), spentUSD: a.spentUSD, paid: a.receiptAllocations }));
  }

  {
    const w = workspace({
      receipts: [paidReceipt('r1', 100)],
      ads: [baseAd({ id: 'adN', amountUSD: 100, amountLocal: 500, paymentStatus: 'paid', isPaid: true,
        receiptAllocations: [{ receiptId: 'r1', amountUSD: 100 }], receiptIds: ['r1'], fundingReceiptId: 'r1', receiptId: 'r1' })]
    });
    await w.stop('adN', 30);
    await w.refund('adN', 'None', 0, 'Pending');
    const a = w.ad('adN');
    check('saving "None" on a never-refunded Stopped ad keeps its $30 spend (the server keeps it)',
      a.status === 'Stopped' && near(a.spentUSD, 30) && near(w.spendUSD('adN'), 30) && funded(a.receiptAllocations) === 'r1:30.00',
      show({ status: a.status, spentUSD: a.spentUSD, spend: w.spendUSD('adN'), paid: a.receiptAllocations }));
  }

  {
    // Old format, inserted raw: refunded before the pre-refund stamps existed (spend derived from the budget).
    const w = workspace({
      receipts: [paidReceipt('r1', 100)],
      ads: [baseAd({ id: 'adL', amountUSD: 100, amountLocal: 500, paymentStatus: 'paid', isPaid: true, status: 'Canceled',
        spentUSD: 90, refundType: 'Partial', refundAmount: 10, refundStatus: 'Pending', canceledBy: 'admin',
        receiptAllocations: [{ receiptId: 'r1', amountUSD: 90 }], refundAllocationBaseline: [{ receiptId: 'r1', amountUSD: 100 }] })]
    });
    await w.refund('adL', 'Partial', 10, 'Refunded');
    let a = w.ad('adL');
    check('old-format refund: a re-save rebuilds from its stored refund (spend + refund), changing no money',
      near(a.spentUSD, 90) && near(a.refundAmount, 10) && funded(a.receiptAllocations) === 'r1:90.00' && a.refundStatus === 'Refunded',
      show({ spentUSD: a.spentUSD, refundAmount: a.refundAmount, paid: a.receiptAllocations, refundStatus: a.refundStatus }));
    await w.refund('adL', 'None', 0);
    a = w.ad('adL');
    check('old-format refund: undo restores its funding; with no saved pre-refund status it stays Canceled, as on the server',
      funded(a.receiptAllocations) === 'r1:100.00' && a.spentUSD === undefined && a.status === 'Canceled' && a.refundAllocationBaseline == null,
      show({ paid: a.receiptAllocations, spentUSD: a.spentUSD, status: a.status }));
  }

  {
    // Server mode: the server applies these rules itself, so the request it receives stays as it was.
    const w = workspace({
      receipts: [paidReceipt('r1', 100)],
      ads: [baseAd({ id: 'adV', amountUSD: 100, amountLocal: 500, paymentStatus: 'paid', isPaid: true, status: 'Stopped',
        spentUSD: 30, manualSpentOverride: true, receiptAllocations: [{ receiptId: 'r1', amountUSD: 30 }], receiptIds: ['r1'] })]
    });
    w.state.serverMode = true;
    const sent = [];
    w.sandbox.saveAdThroughAtomicServer = async (action, id, version, data) => { sent.push(data); return w.ad(id); };
    await w.refund('adV', 'Partial', 50);
    const data = sent[0] || {};
    check('server mode still sends the typed refund capped at the budget (the server refuses more than the spend)',
      sent.length === 1 && data.refundType === 'Partial' && near(data.refundAmount, 50),
      show({ calls: sent.length, refundType: data.refundType, refundAmount: data.refundAmount }));
    check('server mode never sends the local pre-refund stamps or spend (the server keeps its own)',
      !('preRefundStatus' in data) && !('preRefundSpentUSD' in data) && !('spentUSD' in data),
      show(Object.keys(data)));
  }

  console.log('\nsrc-main-63#4  a mixed Not Paid + In Shop ad returns the unpaid promise before paid credit');
  {
    const w = workspace({
      receipts: [paidReceipt('rp', 4.63), unpaidShopReceipt('ru', 0.37)],
      ads: [baseAd({ id: 'adM', amountUSD: 5, amountLocal: 25, paymentStatus: 'not_paid', isPaid: false, collectionMethod: 'in_shop',
        receiptAllocations: [{ receiptId: 'rp', amountUSD: 4.63 }], receiptIds: ['rp'], fundingReceiptId: 'rp',
        dueAllocations: [{ receiptId: 'ru', amountUSD: 0.37 }], dueAmountToUseUSD: 0.37, receiptId: 'ru' })]
    });
    await w.refund('adM', 'Partial', 0.5, 'Pending');
    let a = w.ad('adM');
    check('a $0.50 refund releases all $0.37 of debt and only $0.13 of paid credit (the server: paid 4.50, due 0)',
      funded(a.receiptAllocations) === 'rp:4.50' && funded(a.dueAllocations) === '' && near(a.dueAmountToUseUSD, 0),
      show({ paid: a.receiptAllocations, due: a.dueAllocations, dueAmountToUseUSD: a.dueAmountToUseUSD }));
    check('the unpaid receipt holds nothing for the ad any more; the paid receipt frees $0.13',
      near(w.usedUSD('ru'), 0) && near(w.usedUSD('rp'), 4.5),
      show({ ruUsed: w.usedUSD('ru'), rpUsed: w.usedUSD('rp') }));
    await w.refund('adM', 'Partial', 0.5, 'Refunded');
    a = w.ad('adM');
    check('re-saving the mixed refund changes no money',
      funded(a.receiptAllocations) === 'rp:4.50' && funded(a.dueAllocations) === '',
      show({ paid: a.receiptAllocations, due: a.dueAllocations }));
    await w.refund('adM', 'None', 0);
    a = w.ad('adM');
    check('undo puts back both the paid credit and the unpaid promise',
      funded(a.receiptAllocations) === 'rp:4.63' && funded(a.dueAllocations) === 'ru:0.37' && near(a.dueAmountToUseUSD, 0.37),
      show({ paid: a.receiptAllocations, due: a.dueAllocations, dueAmountToUseUSD: a.dueAmountToUseUSD }));
  }

  {
    // A Not Paid + Driver ad keeps paid-first (the server's mixed rule is In Shop only).
    const delivery = {
      ...unpaidShopReceipt('rd', 0.37), tempReceiptNo: 'D1', deliveryStatus: 'Delivered', statusDetail: { notPaidCollection: 'delivery' }
    };
    const w = workspace({
      receipts: [paidReceipt('rp', 4.63), delivery],
      ads: [baseAd({ id: 'adD', amountUSD: 5, amountLocal: 25, paymentStatus: 'not_paid', isPaid: false, collectionMethod: 'driver',
        receiptAllocations: [{ receiptId: 'rp', amountUSD: 4.63 }], mergedPaidAllocations: [{ receiptId: 'rp', amountUSD: 4.63 }],
        hasMergedPaidFunds: true, receiptIds: ['rp'], fundingReceiptId: 'rp', dueAllocations: [{ receiptId: 'rd', amountUSD: 0.37 }],
        dueAmountToUseUSD: 0.37, linkedDeliveryReceiptId: 'rd', receiptId: 'rd' })]
    });
    await w.refund('adD', 'Partial', 0.5, 'Pending');
    const a = w.ad('adD');
    check('a Not Paid + Driver ad still returns paid credit first (paid 4.13, due 0.37)',
      funded(a.receiptAllocations) === 'rp:4.13' && funded(a.dueAllocations) === 'rd:0.37',
      show({ paid: a.receiptAllocations, due: a.dueAllocations }));
  }

  console.log('\nsrc-main-69#5  a terminal settle is refused while a refund is active');
  {
    const w = workspace({
      receipts: [unpaidShopReceipt('U', 50), paidReceipt('P', 100)],
      ads: [baseAd({ id: 'adR', amountUSD: 50, amountLocal: 250, paymentStatus: 'not_paid', isPaid: false, collectionMethod: 'in_shop',
        dueAllocations: [{ receiptId: 'U', amountUSD: 50 }], dueAmountToUseUSD: 50, receiptId: 'U', receiptIds: [] })]
    });
    await w.refund('adR', 'Partial', 30, 'Pending');
    let a = w.ad('adR');
    check('pre-condition: the refund leaves $20 of debt on U and a frozen due baseline',
      a.refundType === 'Partial' && funded(a.dueAllocations) === 'U:20.00' && funded(a.refundDueBaseline) === 'U:50.00',
      show({ refundType: a.refundType, due: a.dueAllocations, refundDueBaseline: a.refundDueBaseline }));
    const settleUpdates = { ...a, paymentStatus: 'paid', isPaid: true, collectionMethod: '',
      receiptAllocations: [{ receiptId: 'P', amountUSD: 20 }], dueAllocations: [] };
    check('computeTerminalSettlePools refuses a refund-active ad (the server: "cannot change the ad payment status")',
      w.run('computeTerminalSettlePools')(a, settleUpdates) === null,
      show(w.run('computeTerminalSettlePools')(a, settleUpdates)));

    await w.settle('adR', [{ receiptId: 'P', amountUSD: 20 }]);
    a = w.ad('adR');
    check('Edit Ad -> Paid on the refunded ad is refused and changes nothing',
      w.notes.some(note => note.title === 'Ad Finished') && a.paymentStatus === 'not_paid' && funded(a.dueAllocations) === 'U:20.00'
        && funded(a.receiptAllocations) === '' && near(w.usedUSD('P'), 0),
      show({ notes: w.notes.map(note => note.title), payment: a.paymentStatus, paid: a.receiptAllocations, due: a.dueAllocations, pUsed: w.usedUSD('P') }));

    await w.refund('adR', 'None', 0);
    a = w.ad('adR');
    check('the refund undo afterwards charges nothing to P (no $70 drawn for a $50 ad)',
      near(w.usedUSD('P'), 0) && funded(a.dueAllocations) === 'U:50.00' && funded(a.receiptAllocations) === '' && a.status === 'Active',
      show({ pUsed: w.usedUSD('P'), paid: a.receiptAllocations, due: a.dueAllocations, status: a.status }));
  }

  {
    const w = workspace({
      receipts: [unpaidShopReceipt('U', 50), paidReceipt('P', 100)],
      ads: [baseAd({ id: 'adT', amountUSD: 50, amountLocal: 250, paymentStatus: 'not_paid', isPaid: false, collectionMethod: 'in_shop',
        status: 'Active', dueAllocations: [{ receiptId: 'U', amountUSD: 50 }], dueAmountToUseUSD: 50, receiptId: 'U', receiptIds: [] })]
    });
    const live = w.ad('adT');
    const updates = { ...live, paymentStatus: 'paid', isPaid: true, collectionMethod: '',
      receiptAllocations: [{ receiptId: 'P', amountUSD: 50 }], dueAllocations: [] };
    check('computeTerminalSettlePools refuses a live (non-terminal status) ad, as the server does',
      w.run('computeTerminalSettlePools')(live, updates) === null,
      show(w.run('computeTerminalSettlePools')(live, updates)));
  }

  console.log('\nsrc-main-69#4  a terminal settle converts the stop baseline to the paid receipt');
  {
    const w = workspace({
      receipts: [unpaidShopReceipt('U', 50), paidReceipt('P', 100)],
      ads: [baseAd({ id: 'adB', amountUSD: 50, amountLocal: 250, paymentStatus: 'not_paid', isPaid: false, collectionMethod: 'in_shop',
        dueAllocations: [{ receiptId: 'U', amountUSD: 50 }], dueAmountToUseUSD: 50, receiptId: 'U', receiptIds: [] })]
    });
    await w.stop('adB', 20);
    let a = w.ad('adB');
    check('pre-condition: the local stop at $20 leaves due U 20 and a due baseline of U 50',
      a.status === 'Stopped' && funded(a.dueAllocations) === 'U:20.00' && funded(a.stopAllocationBaseline?.due) === 'U:50.00',
      show({ status: a.status, due: a.dueAllocations, baseline: a.stopAllocationBaseline }));

    await w.settle('adB', [{ receiptId: 'P', amountUSD: 20 }]);
    a = w.ad('adB');
    check('pre-condition: the settle on the non-refunded Stopped ad is accepted (paid P 20, U released)',
      a.paymentStatus === 'paid' && funded(a.receiptAllocations) === 'P:20.00' && funded(a.dueAllocations) === '' && near(w.usedUSD('U'), 0),
      show({ notes: w.notes.map(note => note.title), payment: a.paymentStatus, paid: a.receiptAllocations, due: a.dueAllocations }));
    const baseline = a.stopAllocationBaseline || {};
    check('the settle moves the stop baseline to the paid pool, as the server\'s settled_relink_stop_baseline: receipt P 50, due empty',
      funded(baseline.receipt) === 'P:50.00' && funded(baseline.due) === '' && funded(baseline.merged) === ''
        && cents(baseline.dueLegacy) === 0 && baseline.paymentStatus === 'paid',
      show(baseline));

    await w.stop('adB', 30);
    a = w.ad('adB');
    check('correcting the final spend to $30 charges the paid receipt: P holds $30 (it was zeroed)',
      near(a.spentUSD, 30) && a.paymentStatus === 'paid' && funded(a.receiptAllocations) === 'P:30.00' && near(w.usedUSD('P'), 30),
      show({ spentUSD: a.spentUSD, payment: a.paymentStatus, paid: a.receiptAllocations, pUsed: w.usedUSD('P') }));
    await w.stop('adB', 10);
    a = w.ad('adB');
    check('a downward correction to $10 leaves P holding $10, never $0',
      near(a.spentUSD, 10) && funded(a.receiptAllocations) === 'P:10.00' && near(w.usedUSD('P'), 10) && funded(a.dueAllocations) === '',
      show({ spentUSD: a.spentUSD, paid: a.receiptAllocations, due: a.dueAllocations, pUsed: w.usedUSD('P') }));
  }

  {
    // Two paid receipts for a partly spent ad: the original split is unknown, so the baseline is never invented.
    const w = workspace({
      receipts: [unpaidShopReceipt('U', 50), paidReceipt('P1', 100), paidReceipt('P2', 100)],
      ads: [baseAd({ id: 'adU', amountUSD: 50, amountLocal: 250, paymentStatus: 'not_paid', isPaid: false, collectionMethod: 'in_shop',
        dueAllocations: [{ receiptId: 'U', amountUSD: 50 }], dueAmountToUseUSD: 50, receiptId: 'U', receiptIds: [] })]
    });
    await w.stop('adU', 20);
    const before = JSON.stringify(w.ad('adU').stopAllocationBaseline);
    await w.settle('adU', [{ receiptId: 'P1', amountUSD: 12 }, { receiptId: 'P2', amountUSD: 8 }]);
    const a = w.ad('adU');
    check('pre-condition: the settle onto two paid receipts is accepted',
      a.paymentStatus === 'paid' && funded(a.receiptAllocations) === 'P1:12.00,P2:8.00',
      show({ notes: w.notes.map(note => note.title), payment: a.paymentStatus, paid: a.receiptAllocations }));
    check('an uncertain split (two receipts, partly spent) leaves the stop baseline as it was',
      JSON.stringify(a.stopAllocationBaseline) === before,
      `before ${before} after ${JSON.stringify(a.stopAllocationBaseline)}`);
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
