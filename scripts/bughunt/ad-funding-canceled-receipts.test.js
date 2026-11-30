#!/usr/bin/env node
// Regression for bug group f04c-ad-funding-canceled-receipts
// (src-main-66#3, src-main-66#5).
//
// A Canceled / Lost / Destroyed receipt is closed. It can keep isPaid:true
// (the receipt form keeps it when the receipt held money before it was
// canceled, and a Lost receipt resolved as paid keeps it too), and a canceled
// D# job keeps the driver's "In Progress" delivery status. Neither makes it
// money an ad may spend or owe against: the server refuses both
// (_financial_validate_paid_receipts, _financial_validate_due_receipt).
//
// The ad form used to offer such receipts as paid credit and as pending D#
// receipts (auto-selecting a canceled D# for a new driver ad), and local mode
// saved an ad funded from refunded money. Runs against the src/ fragments,
// never the generated bundles.
'use strict';

const loadBrowserSource = require('../helpers/load-browser-source.js');

const { sandbox, state } = loadBrowserSource();

let failures = 0;
function check(name, condition, detail = '') {
  if (condition) {
    console.log(`ok - ${name}`);
  } else {
    failures += 1;
    console.log(`not ok - ${name}${detail ? ` -- ${detail}` : ''}`);
  }
}
function attempt(name, fn) {
  try {
    return fn();
  } catch (error) {
    check(name, false, `threw: ${error && error.stack ? error.stack.split('\n').slice(0, 3).join(' | ') : error}`);
    return undefined;
  }
}

// ---- minimal DOM -----------------------------------------------------------
// Security.escapeHtml sets textContent on a scratch element and reads back
// innerHTML; emulate the browser's escaping so option labels render.
sandbox.document.createElement = () => {
  let text = '';
  return {
    style: {}, dataset: {}, classList: { add() {}, remove() {}, toggle() {} },
    setAttribute() {}, appendChild() {}, remove() {},
    get textContent() { return text; },
    set textContent(value) { text = String(value); },
    get innerHTML() { return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); },
    set innerHTML(value) { text = String(value).replace(/<[^>]*>/g, ''); }
  };
};

// A <select> stub that behaves like the browser after innerHTML is set: its
// value becomes the option marked `selected`, otherwise the first option.
function makeElement(id, value = '') {
  let html = '';
  const isSelect = id === 'ad-temp-receipt-id';
  return {
    id,
    value,
    textContent: '',
    dataset: {},
    disabled: false,
    classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
    get innerHTML() { return html; },
    set innerHTML(next) {
      html = String(next);
      if (!isSelect) return;
      const options = [...html.matchAll(/<option\s+value="([^"]*)"([^>]*)>/g)];
      const chosen = options.find(match => /\bselected\b/.test(match[2])) || options[0];
      this.value = chosen ? chosen[1] : '';
    }
  };
}
function installDom(values) {
  const nodes = new Map();
  for (const [id, value] of Object.entries(values)) nodes.set(id, makeElement(id, value));
  sandbox.document.getElementById = id => nodes.get(id) || null;
  sandbox.document.querySelectorAll = () => [];
  return nodes;
}

// ---- fixtures ---------------------------------------------------------------
const CID = 'c1';
function paidReceipts() {
  return [
    { id: 'rPaid', customerId: CID, serialNumber: '7003', status: 'Paid', isPaid: true, amountUSD: 10, amountLocal: 50, exchangeRate: 5, deliveryStatus: 'Office', createdAt: '2026-11-03T10:00:00Z', transfers: [] },
    // Paid receipt later canceled with a FULL refund: isPaid stays true.
    { id: 'rCanceled', customerId: CID, serialNumber: '7001', status: 'Canceled', isPaid: true, amountUSD: 50, amountLocal: 250, exchangeRate: 5, deliveryStatus: 'Office', statusDetail: { refundAction: 'full', refundStatus: 'refunded' }, createdAt: '2026-11-05T10:00:00Z', transfers: [] },
    // Lost receipt resolved as paid: isPaid stays true.
    { id: 'rLost', customerId: CID, serialNumber: '7002', status: 'Lost', isPaid: true, amountUSD: 20, amountLocal: 100, exchangeRate: 5, deliveryStatus: 'Office', statusDetail: { lostResolution: 'paid' }, createdAt: '2026-11-04T10:00:00Z', transfers: [] },
    { id: 'rDestroyed', customerId: CID, serialNumber: '7004', status: 'Destroyed', isPaid: true, amountUSD: 15, amountLocal: 75, exchangeRate: 5, deliveryStatus: 'Office', createdAt: '2026-11-02T10:00:00Z', transfers: [] },
    // Historical spelling of Canceled (getReceiptPaymentState reads it as canceled).
    { id: 'rCancelledOld', customerId: CID, serialNumber: '7005', status: 'Cancelled', isPaid: true, amountUSD: 12, amountLocal: 60, exchangeRate: 5, createdAt: '2026-11-01T10:00:00Z', transfers: [] },
    // Must stay spendable: legacy isPaid-only receipt and a Paid transfer-in.
    { id: 'rLegacyPaid', customerId: CID, serialNumber: '7006', isPaid: true, amountUSD: 8, amountLocal: 40, exchangeRate: 5, createdAt: '2026-10-30T10:00:00Z', transfers: [] },
    { id: 'rTransferIn', customerId: CID, receiptType: 'TRANSFER_IN', status: 'Paid', isPaid: true, amountUSD: 6, amountLocal: 30, exchangeRate: 5, createdAt: '2026-10-29T10:00:00Z', transfers: [] },
    // Never spendable: ordinary unpaid receipt.
    { id: 'rNotPaid', customerId: CID, serialNumber: '7007', status: 'Not Paid', isPaid: false, amountUSD: 9, amountLocal: 45, exchangeRate: 5, deliveryStatus: 'Office', statusDetail: { notPaidCollection: 'office' }, createdAt: '2026-10-28T10:00:00Z', transfers: [] }
  ];
}
function deliveryReceipts() {
  return [
    { id: 'dOpen', customerId: CID, tempReceiptNo: 'D8', receiptType: 'DELIVERY_TEMP', status: 'Not Paid', isPaid: false, amountUSD: 0, amountLocal: 500, debtAmountLocal: 500, exchangeRate: 5, deliveryStatus: 'Needs Delivery', deliveryPersonId: 'driver1', deliveryPlaceName: 'Old Town', statusDetail: { notPaidCollection: 'delivery' }, createdAt: '2026-11-01T10:00:00Z', transfers: [] },
    // The office canceled D9 while the driver had it In Progress: the form
    // keeps the driver-owned delivery status, so it still LOOKS pending.
    { id: 'dCanceled', customerId: CID, tempReceiptNo: 'D9', receiptType: 'DELIVERY_TEMP', status: 'Canceled', isPaid: false, amountUSD: 0, amountLocal: 500, debtAmountLocal: 500, exchangeRate: 5, deliveryStatus: 'In Progress', deliveryPersonId: 'driver1', deliveryPlaceName: 'New Town', statusDetail: { notPaidCollection: 'delivery' }, createdAt: '2026-11-03T10:00:00Z', transfers: [] },
    { id: 'dLost', customerId: CID, tempReceiptNo: 'D10', receiptType: 'DELIVERY_TEMP', status: 'Lost', isPaid: false, amountUSD: 0, amountLocal: 500, debtAmountLocal: 500, exchangeRate: 5, deliveryStatus: 'In Progress', deliveryPersonId: 'driver1', createdAt: '2026-11-02T10:00:00Z', transfers: [] },
    // Paid while the driver is still on the way: the server accepts it, so
    // the picker must keep offering it (no mismatch in the other direction).
    { id: 'dPaidInProgress', customerId: CID, tempReceiptNo: 'D11', receiptType: 'DELIVERY_TEMP', status: 'Paid', isPaid: true, amountUSD: 100, amountLocal: 500, exchangeRate: 5, deliveryStatus: 'In Progress', deliveryPersonId: 'driver1', createdAt: '2026-10-30T10:00:00Z', transfers: [] }
  ];
}
const officeUnpaidReceipt = () => ({
  id: 'rOffice', customerId: CID, serialNumber: '7010', status: 'Not Paid', isPaid: false,
  amountUSD: 30, amountLocal: 150, exchangeRate: 5, deliveryStatus: 'Office',
  statusDetail: { notPaidCollection: 'office' }, createdAt: '2026-11-06T10:00:00Z', transfers: []
});

function resetState() {
  state.serverMode = false;
  state.language = 'en';
  state.customers = [{ id: CID, name: 'Customer' }];
  state.pages = [{ id: 'p1', name: 'Page', customerId: CID }];
  state.users = [state.currentUser, { id: 'driver1', name: 'Driver', role: 'Delivery' }];
  state.receipts = [...paidReceipts(), ...deliveryReceipts(), officeUnpaidReceipt()];
  state.ads = [];
  state.modalData = null;
  state.activeModal = null;
  state.tempAdFunding = { allocations: [] };
  state.tempMergeFunding = { allocations: [], enabled: false };
  state.tempMixedReceiptTargetUSD = null;
  state.tempAdPhotos = [];
  state.tempAdPhotosDirty = false;
  state.tempAdPrimaryPhotoIndex = 0;
  state.tempAdPrimaryPhotoDirty = false;
}
const ids = list => (list || []).map(r => r.id).sort();
const CLOSED_PAID = ['rCanceled', 'rLost', 'rDestroyed', 'rCancelledOld'];
const SPENDABLE_PAID = ['rLegacyPaid', 'rPaid', 'rTransferIn'];

// ---- src-main-66#3: paid-credit pickers ----------------------------------------
resetState();
attempt('getReceiptsForAd runs', () => {
  const offered = ids(sandbox.getReceiptsForAd(CID, 'p1'));
  check('Paid ad funding picker does not offer Canceled/Lost/Destroyed receipts (any spelling)',
    CLOSED_PAID.every(id => !offered.includes(id)), `offered: ${offered.join(', ')}`);
  check('Paid ad funding picker still offers Paid, legacy isPaid-only and transfer-in receipts',
    SPENDABLE_PAID.every(id => offered.includes(id)) && !offered.includes('rNotPaid'), `offered: ${offered.join(', ')}`);
});

attempt('getPaidReceiptsForMerge runs', () => {
  const offered = ids(sandbox.getPaidReceiptsForMerge(CID));
  check('Merged paid-funds picker does not offer Canceled/Lost/Destroyed receipts (any spelling)',
    CLOSED_PAID.every(id => !offered.includes(id)), `offered: ${offered.join(', ')}`);
  check('Merged paid-funds picker still offers Paid, legacy isPaid-only and transfer-in receipts',
    SPENDABLE_PAID.every(id => offered.includes(id)) && !offered.includes('rNotPaid'), `offered: ${offered.join(', ')}`);
});

attempt('getAdMixedReceiptFundingPlan runs', () => {
  for (const closedId of ['rCanceled', 'rLost']) {
    resetState();
    state.tempAdFunding = { allocations: [{ receiptId: closedId, amountUSD: '80' }] };
    const plan = sandbox.getAdMixedReceiptFundingPlan(CID);
    check(`"Use Paid + Unpaid" refuses a ${closedId.slice(1)} receipt as paid credit`,
      plan && plan.ok === false && plan.reason === 'invalid_paid_receipt', JSON.stringify(plan));
  }
  resetState();
  state.tempAdFunding = { allocations: [{ receiptId: 'rPaid', amountUSD: '15' }] };
  const plan = sandbox.getAdMixedReceiptFundingPlan(CID);
  check('"Use Paid + Unpaid" still splits a Paid receipt into paid part + unpaid difference',
    plan && plan.ok === true && plan.paidTotal === 10 && plan.shortfall === 5
      && plan.paidRows.length === 1 && plan.paidRows[0].receiptId === 'rPaid', JSON.stringify(plan));
});

attempt('renderAdFundingList runs', () => {
  resetState();
  const savedAd = {
    id: 'adPaid', recordType: 'ad', customerId: CID, pageId: 'p1', paymentStatus: 'paid', isPaid: true,
    amountUSD: 50, status: 'Active', receiptAllocations: [{ receiptId: 'rCanceled', amountUSD: 50 }]
  };
  state.ads = [savedAd];
  state.modalData = savedAd;
  state.tempAdFunding = { allocations: [{ receiptId: 'rCanceled', amountUSD: 50 }] };
  const nodes = installDom({ 'ad-funding-list': '', 'ad-customer-id': CID, 'ad-page': 'p1', 'ad-payment-status': 'paid' });
  sandbox.renderAdFundingList();
  const html = nodes.get('ad-funding-list').innerHTML;
  const canceledOption = (html.match(/<option value="rCanceled"[^>]*>[^<]*<\/option>/) || [''])[0];
  check('Editing an ad whose receipt was canceled keeps that link visible, labelled unavailable',
    /selected/.test(canceledOption) && /current link unavailable/.test(canceledOption), canceledOption || 'option missing');
  check('...and still lists the real Paid receipt as the replacement',
    /<option value="rPaid"/.test(html));
});

// ---- src-main-66#5: pending D# picker ---------------------------------------
resetState();
attempt('getPendingTempDeliveryReceiptsForCustomer runs', () => {
  const pending = sandbox.getPendingTempDeliveryReceiptsForCustomer(CID).map(r => r.id);
  check('Pending D# picker drops Canceled and Lost receipts that still read In Progress',
    !pending.includes('dCanceled') && !pending.includes('dLost'), `pending: ${pending.join(', ')}`);
  check('Pending D# picker keeps the open D# and a Paid one still In Progress (newest first)',
    pending.join(',') === 'dOpen,dPaidInProgress', `pending: ${pending.join(', ')}`);
});

function driverPickerDom() {
  return installDom({
    'ad-payment-status': 'not_paid', 'ad-collection-method': 'driver', 'ad-customer-id': CID,
    'ad-temp-receipt-link': '', 'ad-temp-receipt-id': '', 'ad-linked-receipt-id': '',
    'ad-temp-receipt-hint': '', 'ad-linked-receipt-label': '', 'ad-linked-receipt-help': '',
    'ad-due-title': '', 'ad-due-amount-label': ''
  });
}
const realOnTempReceiptChange = sandbox.onAdTempReceiptChange;
attempt('refreshAdTempReceiptOptions (new ad) runs', () => {
  resetState();
  const nodes = driverPickerDom();
  let picked = null;
  sandbox.onAdTempReceiptChange = id => { picked = String(id || ''); };
  sandbox.refreshAdTempReceiptOptions();
  const html = nodes.get('ad-temp-receipt-id').innerHTML;
  check('New driver ad auto-selects the open D#, not the newer canceled one',
    picked === 'dOpen' && nodes.get('ad-temp-receipt-id').value === 'dOpen', `picked: ${picked}`);
  check('Canceled and Lost D# receipts are not listed as options',
    !/value="dCanceled"/.test(html) && !/value="dLost"/.test(html));
});

attempt('refreshAdTempReceiptOptions (saved ad) runs', () => {
  resetState();
  state.modalData = {
    id: 'adDriver', recordType: 'ad', customerId: CID, pageId: 'p1', paymentStatus: 'not_paid',
    collectionMethod: 'driver', linkedDeliveryReceiptId: 'dCanceled', amountUSD: 40, status: 'Active'
  };
  state.ads = [state.modalData];
  const nodes = driverPickerDom();
  let picked = null;
  sandbox.onAdTempReceiptChange = id => { picked = String(id || ''); };
  sandbox.refreshAdTempReceiptOptions();
  const html = nodes.get('ad-temp-receipt-id').innerHTML;
  const own = (html.match(/<option value="dCanceled"[^>]*>[^<]*<\/option>/) || [''])[0];
  check('A saved ad keeps its own (now canceled) D# selected — never silently re-linked',
    picked === 'dCanceled', `picked: ${picked}`);
  check('...and that option is labelled as no longer pending', /no longer pending/.test(own), own || 'option missing');
});
sandbox.onAdTempReceiptChange = realOnTempReceiptChange;

// ---- save path (local mode, the real handleModalSubmit) ----------------------
function submitAd({ collectionMethod, linkedReceiptId, driverBudgetUSD = '', dueUSD = '', merged = [], targetUSD = null }) {
  resetState();
  state.activeModal = 'ad';
  state.tempMergeFunding = { enabled: merged.length > 0, allocations: merged.map(row => ({ ...row })) };
  state.tempMixedReceiptTargetUSD = targetUSD;
  installDom({
    'ad-payment-status': 'not_paid', 'ad-collection-method': collectionMethod,
    'ad-linked-receipt-id': linkedReceiptId, 'ad-driver-budget-usd': driverBudgetUSD,
    'ad-driver-budget-rate': '5', 'ad-due-amount-to-use': dueUSD, 'ad-page': 'p1',
    'ad-customer-id': CID, 'ad-start-date': '2026-11-10', 'ad-end-date': '2026-11-17', 'ad-days': '7'
  });
  const notes = [];
  const saved = [];
  sandbox.showNotification = (title, message, type) => { notes.push({ title, message, type }); };
  sandbox.addRecord = async (collection, record) => { saved.push(record); collection.push(record); return true; };
  sandbox.addLog = () => {};
  sandbox.addAuditLog = () => {};
  sandbox.closeModal = () => {};
  return Promise.resolve(sandbox.handleModalSubmit()).then(() => ({ notes, saved }));
}
const describe = ({ notes, saved }) => `saved=${JSON.stringify(saved.map(ad => ({ receiptAllocations: ad.receiptAllocations, linked: ad.linkedDeliveryReceiptId })))} notes=${JSON.stringify(notes)}`;

(async () => {
  try {
    const shop = await submitAd({
      collectionMethod: 'in_shop', linkedReceiptId: 'rOffice', dueUSD: '30',
      merged: [{ receiptId: 'rCanceled', amountUSD: '50' }], targetUSD: 80
    });
    check('Local save refuses Not Paid + In Shop funded by a canceled receipt\'s refunded money',
      shop.saved.length === 0 && shop.notes.some(n => n.type === 'error'), describe(shop));

    const driverMerged = await submitAd({
      collectionMethod: 'driver', linkedReceiptId: 'dOpen', driverBudgetUSD: '80',
      merged: [{ receiptId: 'rLost', amountUSD: '20' }]
    });
    check('Local save refuses Not Paid + Driver with a Lost receipt merged in as paid funds',
      driverMerged.saved.length === 0 && driverMerged.notes.some(n => n.type === 'error'), describe(driverMerged));

    const driverClosed = await submitAd({ collectionMethod: 'driver', linkedReceiptId: 'dCanceled', driverBudgetUSD: '40' });
    check('Local save refuses a driver ad linked to a canceled D# that still reads In Progress',
      driverClosed.saved.length === 0 && driverClosed.notes.some(n => n.type === 'error'), describe(driverClosed));

    // Controls: the same flows with eligible receipts still save.
    const shopOk = await submitAd({
      collectionMethod: 'in_shop', linkedReceiptId: 'rOffice', dueUSD: '30',
      merged: [{ receiptId: 'rPaid', amountUSD: '10' }], targetUSD: 40
    });
    check('Control: Not Paid + In Shop with a real Paid receipt merged in still saves',
      shopOk.saved.length === 1 && JSON.stringify(shopOk.saved[0].receiptAllocations) === JSON.stringify([{ receiptId: 'rPaid', amountUSD: 10 }]), describe(shopOk));

    const driverOk = await submitAd({
      collectionMethod: 'driver', linkedReceiptId: 'dOpen', driverBudgetUSD: '40',
      merged: [{ receiptId: 'rPaid', amountUSD: '10' }]
    });
    check('Control: driver ad on the open D# with a Paid receipt merged in still saves',
      driverOk.saved.length === 1 && driverOk.saved[0].linkedDeliveryReceiptId === 'dOpen', describe(driverOk));
  } catch (error) {
    check('save-path checks ran', false, `threw: ${error && error.stack ? error.stack.split('\n').slice(0, 3).join(' | ') : error}`);
  }

  console.log(failures ? `\n${failures} check(s) failed` : '\nAll checks passed');
  process.exit(failures ? 1 : 0);
})();
