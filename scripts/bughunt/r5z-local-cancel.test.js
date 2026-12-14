/**
 * r5z: local mode releases the ads' due funding when the receipt form cancels a receipt or marks it Lost (owner-approved
 * 2026-12-11), the way the server's receipt PATCH does (server/main.py canceled_due_source -> _financial_release_canceled_due).
 * The shared helper releaseCanceledDeliveryDueFunding (src/15-modals.js) now has the server's semantics, so a driver's local
 * delivery cancel gains them too.
 *
 * Drives the REAL src/ (scripts/helpers/load-browser-source.js): the receipt form's open path and _saveReceiptFromModalInner
 * on a small fake DOM with the REAL updateRecord in local mode, both delivery cancels, Edit Ad (handleModalSubmit), the local
 * Stop dialog (confirmStopAd) and the local unsettle planner.
 *
 * SERVER_SHAPES is the REAL server's answer, not a hand-written expectation: each ad shape was stored raw, its receipt
 * PATCHed on the in-memory FastAPI app (Canceled and Lost; a D# receipt Canceled and deliveryStatus Canceled) and the ad
 * read back, as the verifiers' server_cancel.py does (scratch: .tmp/bughunt/scratch/r5z-local-cancel/server_shapes.py).
 * Every action left the same ad, so each shape has one expectation.
 *
 *  #1 every ad shape: the local form cancel (Canceled and Lost) and the driver's delivery cancel leave it as the server does,
 *     including the old LYD figure's history entry and log row, and no customer balance moves
 *  #2 a D# receipt canceled from the receipt form; both local delivery-cancel callers still close and say what was released
 *  #3 follow-on flows: Edit Ad saves again; a later stop correction puts no debt on the canceled receipt; a Paid co-funding
 *     receipt can be turned back to Not Paid
 *  #4 the committed floor of a local move into Canceled/Lost leaves the released due out, as server mode does; every other
 *     case is unchanged
 *  #5 server mode is untouched: the client writes no ad and never runs the local release
 *  #6 a release that fails part-way is told, in English and Arabic, with what is left, and never as a failed save
 *  #7 a local close (Canceled or Lost) of a receipt that still pays ads from its paid pool, or that transferred money out,
 *     is refused with the server's own 409 wording ("A funded or transferred receipt must remain paid"); due and company
 *     money never block it, and server mode is unchanged
 *  #8 a receipt older local code already closed while it still paid ads or had a transfer out is not refused on a re-save
 *     (only a move into Canceled/Lost is): its refund can be marked done, a Lost receipt's money recorded, a phone fixed
 *
 * Run: node scripts/bughunt/r5z-local-cancel.test.js
 */
const assert = require('node:assert/strict');
const loadBrowserSource = require('../helpers/load-browser-source.js');

// Values built inside the vm sandbox carry the sandbox realm's prototypes: compare plain JSON copies.
const plain = value => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));
const sortKeys = v => (Array.isArray(v) ? v.map(sortKeys) : v && typeof v === 'object'
  ? Object.fromEntries(Object.keys(v).sort().map(k => [k, sortKeys(v[k])])) : v);
const sorted = value => (value === undefined ? undefined : sortKeys(plain(value)));
const clone = value => JSON.parse(JSON.stringify(value));
const plainEscape = value => (value === null || value === undefined ? '' : String(value)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;'));
const LATIN = /[A-Za-z]/;
// The receipt form's outer catch (a save that threw), in English and Arabic.
const SAVE_FAILED = /Failed to save receipt|فشل حفظ الوصل/;

// ---------- runner ----------
const results = [];
async function check(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`  PASS  ${name}`);
  } catch (error) {
    results.push({ name, ok: false });
    console.log(`  FAIL  ${name}\n        ${String((error && error.message) || error).split('\n').join('\n        ')}`);
  }
}

// ---------- the real server's answers (ids: R office receipt, R2 another, P a Paid receipt, D a D# receipt, A the ad) ----------
const FIELDS = ['dueAllocations', 'dueAmountToUseUSD', 'dueAmountToUseLYD', 'refundDueLegacyLYD', 'receiptId', 'linkedDeliveryReceiptId',
  'stopAllocationBaseline', 'refundDueBaseline', 'receiptAllocations', 'companyFundingAllocations', 'editCount'];
const SERVER_SHAPES = {
  shop_live: {"on": "R", "ad": {"amountUSD": 30, "collectionMethod": "in_shop", "dueAllocations": [{"amountUSD": 30, "receiptId": "R"}], "dueAmountToUseLYD": 0, "dueAmountToUseUSD": 30, "exchangeRate": 5, "isPaid": false, "paymentStatus": "not_paid", "receiptAllocations": [], "receiptId": "R", "status": "Active"}, "after": {"dueAllocations": [], "dueAmountToUseUSD": 0, "dueAmountToUseLYD": 0, "receiptId": "", "receiptAllocations": []}, "trail": null},
  shop_rowless_usd: {"on": "R", "ad": {"amountUSD": 25, "collectionMethod": "in_shop", "dueAmountToUseUSD": 25, "exchangeRate": 5, "isPaid": false, "paymentStatus": "not_paid", "receiptId": "R", "status": "Active"}, "after": {"dueAllocations": [], "dueAmountToUseUSD": 0, "dueAmountToUseLYD": 0, "receiptId": ""}, "trail": null},
  shop_rowless_priced_lyd: {"on": "R", "ad": {"amountUSD": 10, "collectionMethod": "in_shop", "dueAmountToUseLYD": 50, "dueAmountToUseUSD": 0, "exchangeRate": 5, "isPaid": false, "paymentStatus": "not_paid", "receiptId": "R", "status": "Active"}, "after": {"dueAllocations": [], "dueAmountToUseUSD": 0, "dueAmountToUseLYD": 0, "receiptId": ""}, "trail": null},
  shop_unpriced_lyd: {"on": "R", "ad": {"amountUSD": 10, "collectionMethod": "in_shop", "dueAllocations": [], "dueAmountToUseLYD": 50, "dueAmountToUseUSD": 0, "editCount": 1, "editHistory": [{"changes": [{"field": "Status", "from": "Draft", "to": "Active"}], "editedAt": "2026-10-01T10:00:00Z", "editedBy": "Office Admin"}], "exchangeRate": 0.001, "isPaid": false, "paymentStatus": "not_paid", "receiptId": "R", "status": "Active"}, "after": {"dueAllocations": [], "dueAmountToUseUSD": 0, "dueAmountToUseLYD": 0, "receiptId": "", "editCount": 2}, "trail": [{"field": "Old LYD Debt", "from": "50.00 LYD", "to": "0.00 LYD"}, {"field": "Old LYD Debt Release Reason", "from": "—", "to": "Receipt canceled or lost"}]},
  shop_stop_zero: {"on": "R", "ad": {"amountUSD": 30, "collectionMethod": "in_shop", "dueAllocations": [], "dueAmountToUseUSD": 0, "exchangeRate": 5, "isPaid": false, "paymentStatus": "not_paid", "receiptAllocations": [], "receiptId": "R", "spentUSD": 0, "status": "Stopped", "stopAllocationBaseline": {"due": [{"amountUSD": 30, "receiptId": "R"}], "dueLegacy": 0, "dueLegacyReceiptId": "", "merged": [], "paymentStatus": "not_paid", "receipt": []}}, "after": {"dueAllocations": [], "dueAmountToUseUSD": 0, "dueAmountToUseLYD": 0, "receiptId": "", "stopAllocationBaseline": {"due": [], "dueLegacy": 0, "dueLegacyReceiptId": "", "merged": [], "paymentStatus": "not_paid", "receipt": []}, "receiptAllocations": []}, "trail": null},
  shop_stop_legacy: {"on": "R", "ad": {"amountUSD": 10, "collectionMethod": "in_shop", "dueAmountToUseLYD": 0, "dueAmountToUseUSD": 0, "exchangeRate": 5, "isPaid": false, "paymentStatus": "not_paid", "receiptId": "R", "spentUSD": 0, "status": "Stopped", "stopAllocationBaseline": {"due": [], "dueLegacy": 10, "dueLegacyReceiptId": "R", "merged": [], "receipt": []}}, "after": {"dueAllocations": [], "dueAmountToUseUSD": 0, "dueAmountToUseLYD": 0, "receiptId": "", "stopAllocationBaseline": {"due": [], "dueLegacy": 0, "dueLegacyReceiptId": "", "merged": [], "receipt": []}}, "trail": null},
  shop_stop_legacy_noid: {"on": "R", "ad": {"amountUSD": 10, "collectionMethod": "in_shop", "dueAmountToUseLYD": 0, "dueAmountToUseUSD": 0, "exchangeRate": 5, "isPaid": false, "paymentStatus": "not_paid", "receiptId": "R", "spentUSD": 0, "status": "Stopped", "stopAllocationBaseline": {"due": [], "dueLegacy": 10, "merged": [], "receipt": []}}, "after": {"dueAllocations": [], "dueAmountToUseUSD": 0, "dueAmountToUseLYD": 0, "receiptId": "", "stopAllocationBaseline": {"due": [], "dueLegacy": 0, "dueLegacyReceiptId": "", "merged": [], "receipt": []}}, "trail": null},
  shop_full_refund: {"on": "R", "ad": {"amountUSD": 10, "collectionMethod": "in_shop", "dueAllocations": [], "exchangeRate": 5, "isPaid": false, "paymentStatus": "not_paid", "receiptAllocations": [], "receiptId": "R", "refundAllocationBaseline": [], "refundAmount": 10, "refundDueBaseline": [{"amountUSD": 10, "receiptId": "R"}], "refundStatus": "Refunded", "refundType": "Full", "status": "Active"}, "after": {"dueAllocations": [], "dueAmountToUseUSD": 0, "dueAmountToUseLYD": 0, "receiptId": "", "refundDueBaseline": [], "receiptAllocations": []}, "trail": null},
  shop_refund_lyd_stash: {"on": "R", "ad": {"amountUSD": 10, "collectionMethod": "in_shop", "dueAllocations": [], "dueAmountToUseLYD": 0, "dueAmountToUseUSD": 0, "exchangeRate": 0.001, "isPaid": false, "paymentStatus": "not_paid", "receiptId": "R", "refundAmount": 10, "refundDueLegacyLYD": 50, "refundStatus": "Refunded", "refundType": "Full", "status": "Active"}, "after": {"dueAllocations": [], "dueAmountToUseUSD": 0, "dueAmountToUseLYD": 0, "receiptId": "", "editCount": 1}, "trail": [{"field": "Old LYD Debt", "from": "50.00 LYD", "to": "0.00 LYD"}, {"field": "Old LYD Debt Release Reason", "from": "—", "to": "Receipt canceled or lost"}]},
  shop_twin_lyd: {"on": "R", "ad": {"amountUSD": 10, "collectionMethod": "in_shop", "dueAllocations": [], "dueAmountToUseLYD": 50, "dueAmountToUseUSD": 0, "exchangeRate": 0.001, "isPaid": false, "paymentStatus": "not_paid", "receiptId": "R", "spentUSD": 10, "status": "Stopped", "stopAllocationBaseline": {"due": [{"amountUSD": 10, "receiptId": "R"}], "dueLegacy": 0, "merged": [], "receipt": []}}, "after": {"dueAllocations": [], "dueAmountToUseUSD": 0, "dueAmountToUseLYD": 0, "receiptId": "", "stopAllocationBaseline": {"due": [], "dueLegacy": 0, "dueLegacyReceiptId": "", "merged": [], "receipt": []}, "editCount": 1}, "trail": [{"field": "Old LYD Debt", "from": "50.00 LYD", "to": "0.00 LYD"}, {"field": "Old LYD Debt Release Reason", "from": "—", "to": "Receipt canceled or lost"}]},
  shop_co_funded: {"on": "R", "ad": {"amountUSD": 100, "collectionMethod": "in_shop", "dueAllocations": [{"amountUSD": 60, "receiptId": "R"}], "dueAmountToUseUSD": 60, "exchangeRate": 5, "isPaid": false, "paymentStatus": "not_paid", "receiptAllocations": [{"amountUSD": 40, "receiptId": "P"}], "receiptId": "R", "status": "Active"}, "after": {"dueAllocations": [], "dueAmountToUseUSD": 0, "dueAmountToUseLYD": 0, "receiptId": "", "receiptAllocations": [{"amountUSD": 40, "receiptId": "P"}]}, "trail": null},
  shop_company: {"on": "R", "ad": {"amountUSD": 30, "collectionMethod": "in_shop", "companyFundingAllocations": [{"amountUSD": 20, "receiptId": "R"}], "dueAllocations": [{"amountUSD": 10, "receiptId": "R"}], "dueAmountToUseUSD": 10, "exchangeRate": 5, "isPaid": false, "paymentStatus": "not_paid", "receiptAllocations": [], "receiptId": "R", "status": "Active"}, "after": {"dueAllocations": [], "dueAmountToUseUSD": 0, "dueAmountToUseLYD": 0, "receiptId": "", "receiptAllocations": [], "companyFundingAllocations": [{"amountUSD": 20, "receiptId": "R"}]}, "trail": null},
  shop_zero_row_mirror: {"on": "R", "ad": {"amountUSD": 25, "collectionMethod": "in_shop", "dueAllocations": [{"amountUSD": 0, "receiptId": "R2"}], "dueAmountToUseUSD": 25, "exchangeRate": 5, "isPaid": false, "paymentStatus": "not_paid", "receiptId": "R", "status": "Active"}, "after": {"dueAllocations": [{"amountUSD": 0, "receiptId": "R2"}], "dueAmountToUseUSD": 25, "receiptId": "R"}, "trail": null},
  other_receipt: {"on": "R", "ad": {"amountUSD": 20, "collectionMethod": "in_shop", "dueAllocations": [{"amountUSD": 20, "receiptId": "R2"}], "dueAmountToUseUSD": 20, "exchangeRate": 5, "isPaid": false, "paymentStatus": "not_paid", "receiptId": "R2", "status": "Active"}, "after": {"dueAllocations": [{"amountUSD": 20, "receiptId": "R2"}], "dueAmountToUseUSD": 20, "receiptId": "R2"}, "trail": null},
  driver_live: {"on": "D", "ad": {"amountUSD": 40, "collectionMethod": "driver", "dueAllocations": [{"amountUSD": 40, "receiptId": "D"}], "dueAmountToUseUSD": 40, "exchangeRate": 5, "isPaid": false, "linkedDeliveryReceiptId": "D", "mergedPaidAllocations": [], "paymentStatus": "not_paid", "receiptAllocations": [], "receiptId": "D", "status": "Active"}, "after": {"dueAllocations": [], "dueAmountToUseUSD": 0, "dueAmountToUseLYD": 0, "receiptId": "D", "linkedDeliveryReceiptId": "D", "receiptAllocations": []}, "trail": null},
  driver_oldest_rowless: {"on": "D", "ad": {"amountUSD": 40, "collectionMethod": "driver", "dueAmountToUseLYD": 200, "dueAmountToUseUSD": 0, "exchangeRate": 5, "isPaid": false, "paymentStatus": "not_paid", "receiptId": "D", "status": "Active"}, "after": {"dueAllocations": [], "dueAmountToUseUSD": 0, "dueAmountToUseLYD": 0, "receiptId": "D"}, "trail": null},
  driver_two_receipts: {"on": "D", "ad": {"amountUSD": 30, "collectionMethod": "driver", "dueAllocations": [{"amountUSD": 20, "receiptId": "D"}, {"amountUSD": 10, "receiptId": "R2"}], "dueAmountToUseUSD": 30, "exchangeRate": 5, "isPaid": false, "linkedDeliveryReceiptId": "D", "paymentStatus": "not_paid", "receiptId": "D", "status": "Active"}, "after": {"dueAllocations": [{"amountUSD": 10, "receiptId": "R2"}], "dueAmountToUseUSD": 0, "dueAmountToUseLYD": 0, "receiptId": "D", "linkedDeliveryReceiptId": "D"}, "trail": null},
  driver_unpriced_lyd: {"on": "D", "ad": {"amountUSD": 10, "collectionMethod": "driver", "dueAllocations": [], "dueAmountToUseLYD": 50, "dueAmountToUseUSD": 0, "exchangeRate": 0.001, "isPaid": false, "linkedDeliveryReceiptId": "D", "paymentStatus": "not_paid", "receiptId": "D", "status": "Active"}, "after": {"dueAllocations": [], "dueAmountToUseUSD": 0, "dueAmountToUseLYD": 0, "receiptId": "D", "linkedDeliveryReceiptId": "D", "editCount": 1}, "trail": [{"field": "Old LYD Debt", "from": "50.00 LYD", "to": "0.00 LYD"}, {"field": "Old LYD Debt Release Reason", "from": "—", "to": "Receipt canceled or lost"}]},
  driver_stop_zero: {"on": "D", "ad": {"amountUSD": 80, "collectionMethod": "driver", "dueAllocations": [], "exchangeRate": 5, "isPaid": false, "linkedDeliveryReceiptId": "D", "mergedPaidAllocations": [], "paymentStatus": "not_paid", "receiptAllocations": [], "receiptId": "D", "spentUSD": 0, "status": "Stopped", "stopAllocationBaseline": {"due": [{"amountUSD": 80, "receiptId": "D"}], "dueLegacy": 0, "dueLegacyReceiptId": "", "merged": [], "receipt": []}}, "after": {"dueAllocations": [], "dueAmountToUseUSD": 0, "dueAmountToUseLYD": 0, "receiptId": "D", "linkedDeliveryReceiptId": "D", "stopAllocationBaseline": {"due": [], "dueLegacy": 0, "dueLegacyReceiptId": "", "merged": [], "receipt": []}, "receiptAllocations": []}, "trail": null},
  paid_linked_mirror: {"on": "D", "ad": {"amountUSD": 40, "dueAmountToUseUSD": 40, "isPaid": true, "linkedDeliveryReceiptId": "D", "paymentStatus": "paid", "receiptAllocations": [], "status": "Active"}, "after": {"dueAllocations": [], "dueAmountToUseUSD": 0, "dueAmountToUseLYD": 0, "linkedDeliveryReceiptId": "D", "receiptAllocations": []}, "trail": null},
  paid_stale_mirror: {"on": "D", "ad": {"amountUSD": 40, "collectionMethod": "driver", "dueAmountToUseUSD": 40, "isPaid": true, "paymentStatus": "paid", "receiptAllocations": [], "receiptId": "D", "spentUSD": 40, "status": "Active"}, "after": {"dueAmountToUseUSD": 40, "receiptId": "D", "receiptAllocations": []}, "trail": null},
};

// ---------- fake DOM (the r5x-14_forms.test.js element) ----------
function makeElement(id = '', tag = 'div') {
  const classes = new Set();
  let value = '';
  let html = '';
  const el = {
    id, tagName: tag.toUpperCase(), className: '', style: {}, dataset: {}, disabled: false, readOnly: false, checked: false,
    isConnected: true, textContent: '',
    classList: {
      add: (...names) => names.forEach(name => classes.add(name)),
      remove: (...names) => names.forEach(name => classes.delete(name)),
      toggle: (name, force) => {
        const on = force === undefined ? !classes.has(name) : !!force;
        if (on) classes.add(name); else classes.delete(name);
        return on;
      },
      contains: name => classes.has(name)
    },
    setAttribute() {}, getAttribute: () => null, removeAttribute() {}, closest: () => null,
    querySelector: () => null, querySelectorAll: () => [], addEventListener() {}, removeEventListener() {},
    appendChild() {}, remove() { el.isConnected = false; }, focus() {}, scrollIntoView() {}
  };
  Object.defineProperty(el, 'value', { get: () => value, set: v => { value = String(v ?? ''); } });
  // A <select>'s value follows the option its options HTML marks selected (the Edit Ad receipt picker).
  Object.defineProperty(el, 'innerHTML', {
    get: () => html,
    set: v => {
      html = String(v);
      if (id !== 'ad-temp-receipt-id') return;
      const options = [...html.matchAll(/<option\s+value="([^"]*)"([^>]*)>/g)];
      const chosen = options.find(m => /\bselected\b/.test(m[2])) || options[0];
      value = chosen ? chosen[1] : '';
    }
  });
  return el;
}
function paymentRow(cellsByClass) {
  const row = makeElement('');
  const cells = {};
  for (const [sel, value] of Object.entries(cellsByClass)) {
    const cell = makeElement('', 'input');
    cell.value = value;
    cell.closest = () => row;
    cells[sel] = cell;
  }
  row.querySelector = sel => cells[sel] || null;
  return row;
}

// The rows exactly as the template renders them for the rows the form was filled with.
function renderedRows(sandbox, filled) {
  const html = sandbox.renderReceiptFinancials(filled, filled, []);
  const all = re => [...html.matchAll(re)].map(m => m[1]);
  const selects = [...html.matchAll(/<select class="payment-method[^"]*"[^>]*>([\s\S]*?)<\/select>/g)].map(m => m[1]);
  const methods = selects.map(body => ((/<option value="([^"]*)" selected>/.exec(body) || /<option value="([^"]*)"/.exec(body)) || [])[1]);
  const amounts = all(/class="payment-amount[^"]*" value="([^"]*)"/g);
  const rate1 = all(/class="payment-rate1[^"]*" value="([^"]*)"/g);
  const rate2 = all(/class="payment-rate2[^"]*" value="([^"]*)"/g);
  const types = all(/class="collection-type" value="([^"]*)"/g);
  return methods.map((method, i) => ({ method, amount: amounts[i], rate1: rate1[i], rate2: rate2[i], collectionType: types[i] }));
}

// ---------- records ----------
const officeReceipt = (id = 'R', extra = {}) => ({
  id, recordType: 'receipt', customerId: 'c1', createdBy: 'admin', _lastModified: 7,
  status: 'Not Paid', isPaid: false, deliveryStatus: 'Office', isReceivedInOffice: false,
  statusDetail: { notPaidCollection: 'office', paidCollection: 'office' }, serialNumber: '', finalReceiptNo: '', tempReceiptNo: '', receiptType: '',
  amountUSD: 100, amountLocal: 500, exchangeRate: 5, paymentMethod: 'Cash (LYD)',
  phoneNumber: '0912345678', createdAt: '2026-10-01T10:00:00.000Z', transfers: [], payments: [],
  plannedPayments: [{ method: 'Cash (LYD)', amount: 500, rate: 1, rate2: 5, collectionType: 'office', deliveryPersonId: '' }],
  ...extra
});
const paidReceipt = (extra = {}) => ({
  id: 'P', recordType: 'receipt', customerId: 'c1', createdBy: 'admin', _lastModified: 5, status: 'Paid', isPaid: true,
  deliveryStatus: 'Office', isReceivedInOffice: true, serialNumber: '123', finalReceiptNo: '123', tempReceiptNo: '', receiptType: '',
  amountUSD: 100, amountLocal: 500, exchangeRate: 5, statusDetail: { paidCollection: 'office' }, createdAt: '2026-09-01T10:00:00.000Z',
  payments: [{ method: 'Cash (LYD)', amount: 500, rate: 1, rate2: 5, collectionType: 'office' }], transfers: [],
  ...extra
});
// A pending D# delivery receipt (the verifiers' driver.js receipt, at rate 5).
const deliveryReceipt = (extra = {}) => ({
  id: 'D', recordType: 'receipt', customerId: 'c1', createdBy: 'admin', _lastModified: 9,
  status: 'Not Paid', isPaid: false, deliveryStatus: 'Needs Delivery', deliveryPersonId: 'drv1', isReceivedInOffice: false,
  tempReceiptNo: 'D5', serialNumber: '', finalReceiptNo: '', receiptType: 'DELIVERY_TEMP',
  statusDetail: { notPaidCollection: 'delivery', paidCollection: 'delivery' }, deliveryPlaceName: 'Hay Andalus', quotedDeliveryFee: 10,
  amountUSD: 100, amountLocal: 500, exchangeRate: 5, debtAmountUSD: 100, debtAmountLocal: 500,
  phoneNumber: '0912345678', createdAt: '2026-07-01T10:00:00.000Z', transfers: [], payments: [],
  plannedPayments: [{ method: 'Cash (LYD)', amount: 500, rate: 1, rate2: 5, collectionType: 'delivery', deliveryPersonId: 'drv1' }],
  ...extra
});
const allReceipts = () => [officeReceipt('R'), officeReceipt('R2'), paidReceipt(), deliveryReceipt()];
const ad = (data, extra = {}) => ({ id: 'A', recordType: 'ad', customerId: 'c1', pageId: 'p1', creatorId: 'admin', createdBy: 'admin',
  startDate: '2026-11-10', endDate: '2026-11-17', days: 7, _lastModified: 2, ...clone(data), ...extra });
const shopAd = (extra = {}) => ad(SERVER_SHAPES.shop_live.ad, { amountUSD: 100, dueAllocations: [{ receiptId: 'R', amountUSD: 100 }], dueAmountToUseUSD: 100, ...extra });

const cancelFields = { 'receipt-status': 'Canceled', 'status-cancel-refund-action': 'undecided', 'receipt-serial': '9001' };
const lostFields = { 'receipt-status': 'Lost', 'status-lost-resolution': 'empty', 'receipt-serial': '9003' };

// ---------- fixture: local mode (the REAL updateRecord) unless serverMode ----------
function fixture({ receipts = allReceipts(), ads = [], serverMode = false, language = 'en', failAd = null } = {}) {
  const loaded = loadBrowserSource();
  const { sandbox, state, run } = loaded;
  run('Security').escapeHtml = plainEscape;
  Object.assign(state, { serverMode, language, defaultExchangeRate: 5 });
  state.currentUser = { id: 'admin', role: 'Admin', permissions: {}, name: 'Office Admin' };
  state.users = [state.currentUser, { id: 'drv1', role: 'Delivery', name: 'Driver', permissions: {} }];
  state.customers = [{ id: 'c1', name: 'Customer One', phones: ['0912345678'], _lastModified: 1 }];
  state.pages = [{ id: 'p1', name: 'Page', customerId: 'c1', customerIds: ['c1'], metaPageId: '1234567890', _lastModified: 1 }];
  state.receipts = clone(receipts);
  state.ads = clone(ads);
  const notes = [];
  const writes = [];
  const logs = [];
  let releaseCalls = 0;
  sandbox.showNotification = (title, message, type) => notes.push({ title, message, type });
  sandbox.addLog = (...args) => logs.push(plain(args));
  sandbox.requireReceiptCustomerRiskAcknowledgement = () => false;
  sandbox.clearUrlParams = () => {};
  const realUpdate = sandbox.updateRecord;
  // Every write is recorded; local mode runs the real updateRecord, server mode stops at the network edge.
  sandbox.updateRecord = function (array, id, updates, expected) {
    const collection = array === state.ads ? 'ads' : array === state.receipts ? 'receipts' : 'other';
    writes.push({ collection, id, updates: plain(updates) });
    if (collection === 'ads' && failAd === id) return Promise.resolve(false);  // the device could not write this ad
    return serverMode ? Promise.resolve(true) : realUpdate.call(this, array, id, updates, expected);
  };
  const realRelease = sandbox.releaseCanceledDeliveryDueFunding;
  sandbox.releaseCanceledDeliveryDueFunding = function (...args) { releaseCalls += 1; return realRelease.apply(this, args); };
  return {
    ...loaded, notes, writes, logs,
    releaseCalls: () => releaseCalls,
    ad: id => state.ads.find(row => row.id === id),
    receipt: id => state.receipts.find(row => row.id === id),
    describe: () => JSON.stringify(notes.map(n => `${n.type}: ${n.title} - ${n.message}`)),
    refused: () => notes.find(n => n.title === 'Not possible'),
    failure: () => notes.find(n => n.type === 'error' && /Funding not released|تعذر تحرير التمويل/.test(n.title))
  };
}

// The real Edit Receipt form save, as the modal opened it (renderModal's _fillReceiptFormRows + template rows).
async function saveReceipt(f, receiptId, fields, edit = rows => rows) {
  const { sandbox, state, run } = f;
  state.activeModal = 'receipt';
  state.modalData = state.receipts.find(r => r.id === receiptId);
  const rows = edit(renderedRows(sandbox, sandbox._fillReceiptFormRows(state.modalData)));
  const els = new Map(Object.entries({
    'receipt-editing-id': receiptId, 'receipt-customer-id': 'c1', 'receipt-phone-search': '0912345678',
    'receipt-status': 'Paid', 'paid-collection-value': 'office', 'notpaid-collection-value': 'office',
    'receipt-serial': '', 'receipt-quoted-delivery-fee': '0', ...fields
  }).map(([id, value]) => { const el = makeElement(id, 'input'); el.value = value; return [id, el]; }));
  sandbox.document.getElementById = id => els.get(id) || els.set(id, makeElement(id, 'input')).get(id);
  const rowEls = rows.map(r => paymentRow({ '.payment-method': r.method, '.payment-amount': r.amount, '.payment-rate1': r.rate1,
    '.payment-rate2': r.rate2, '.collection-type': r.collectionType || 'office' }));
  sandbox.document.querySelectorAll = sel => (sel === '.payment-split-item' ? rowEls : []);
  sandbox.document.querySelector = () => null;
  await run('_saveReceiptFromModalInner()');
}

// A driver's local delivery cancel: submitDeliveryCancel (12-views.js) or submitReceiptDeliveryCancel (13-filters-helpers.js).
async function cancelDelivery(f, caller = 'submitDeliveryCancel') {
  const removed = [];
  f.sandbox.document.getElementById = id => (id === 'delivery-cancel-reason' ? { value: 'Customer moved away' }
    : /^delivery-(cancel|complete)-modal$/.test(id) ? { remove() { removed.push(id); } } : null);
  if (caller === 'submitDeliveryCancel') await f.sandbox.submitDeliveryCancel('receipt', 'D');
  else await f.sandbox.submitReceiptDeliveryCancel('D');
  return removed;
}

// The real local Stop dialog (confirmStopAd), as scripts/bughunt/local-stop-legacy.test.js drives it.
async function stopAd(f, adId, spent) {
  const { sandbox, state } = f;
  const nodes = { 'stop-ad-customer-informed': { checked: false, disabled: false }, 'stop-ad-submit': { disabled: false }, 'stop-ad-spent': { value: String(spent) } };
  sandbox.document.body.insertAdjacentHTML = () => {};
  sandbox.document.getElementById = id => (id === 'stop-ad-modal'
    ? { remove() {}, dataset: { v: String(state.ads.find(a => a.id === adId)?._lastModified ?? '') } }
    : (nodes[id] || null));
  await sandbox.confirmStopAd(adId, 'modal');
  return state.ads.find(a => a.id === adId);
}

function assertLikeServer(f, shape, label) {
  const row = f.ad('A');
  for (const field of FIELDS) assert.deepEqual(sorted(row[field]), sorted(shape.after[field]), `${label}: ${field}`);
  const released = f.logs.filter(entry => entry[3] === 'Old LYD debt released');
  if (shape.trail) {
    const last = row.editHistory[row.editHistory.length - 1];
    assert.deepEqual(plain(last.changes), shape.trail, `${label}: the old LYD figure's history entry`);
    assert.equal(last.editedBy, 'Office Admin', `${label}: the history names who closed the receipt`);
    assert.deepEqual(released.map(entry => [entry[2], entry[4].trigger, entry[4].releaseReason, entry[4].lydMinor]), [['A', 'receiptCancel', 'receipt_closed', 5000]], label);
  } else {
    assert.equal((row.editHistory || []).length, (shape.ad.editHistory || []).length, `${label}: an edit-history entry was added`);
    assert.equal(released.length, 0, `${label}: an old-debt log row was written`);
  }
  assert.equal(f.failure(), undefined, `${label}: ${f.describe()}`);
}

(async () => {
  console.log('r5z local receipt cancel releases the ads\' due funding (src/15-modals.js, src/14-forms.js)');

  // ===== #1 =====
  await check('#1 every In-Shop/office ad shape: the local form cancel (Canceled and Lost) leaves the ad as the server PATCH does', async () => {
    for (const [name, shape] of Object.entries(SERVER_SHAPES).filter(([, s]) => s.on === 'R')) {
      for (const fields of [cancelFields, lostFields]) {
        const label = `${name} ${fields['receipt-status']}`;
        const f = fixture({ ads: [ad(shape.ad)] });
        await saveReceipt(f, 'R', fields);
        assert.equal(f.receipt('R').status, fields['receipt-status'], `${label}: ${f.describe()}`);
        assert.ok(f.notes.some(n => n.title === 'Updated'), `${label}: ${f.describe()}`);
        assertLikeServer(f, shape, label);
        assert.equal(f.state.activeModal, null, `${label}: the form stayed open`);
        // The release moves no money: the balance is the one the closed receipt gives with the ad left as it was.
        const released = f.state.ads[0], balance = f.sandbox.getCustomerStats('c1').balanceUSD;
        f.state.ads[0] = ad(shape.ad);
        assert.equal(balance, f.sandbox.getCustomerStats('c1').balanceUSD, `${label}: the release moved the customer's balance`);
        f.state.ads[0] = released;
      }
    }
  });

  await check('#1 every Driver/D# ad shape: the form cancel of the D# receipt and the driver\'s delivery cancel leave the ad as the server does', async () => {
    for (const [name, shape] of Object.entries(SERVER_SHAPES).filter(([, s]) => s.on === 'D')) {
      const viaForm = fixture({ ads: [ad(shape.ad)] });
      await saveReceipt(viaForm, 'D', { ...cancelFields, 'receipt-serial': '12345' });
      assert.equal(viaForm.receipt('D').status, 'Canceled', `${name} form: ${viaForm.describe()}`);
      assertLikeServer(viaForm, shape, `${name} form`);
      const viaDriver = fixture({ ads: [ad(shape.ad)] });
      await cancelDelivery(viaDriver);
      assert.equal(viaDriver.receipt('D').deliveryStatus, 'Canceled', `${name} driver: ${viaDriver.describe()}`);
      assertLikeServer(viaDriver, shape, `${name} driver`);
    }
  });

  await check('#1 the local release leaves company rows, paid rows and other receipts\' rows alone, and never writes a deleted ad', async () => {
    const f = fixture({ ads: [
      shopAd({ companyFundingAllocations: [{ receiptId: 'R', amountUSD: 20 }], receiptAllocations: [{ receiptId: 'P', amountUSD: 10 }] }),
      ad(SERVER_SHAPES.shop_live.ad, { id: 'GONE', _deleted: true }),
      ad(SERVER_SHAPES.other_receipt.ad, { id: 'OTHER' })
    ] });
    const touched = await f.sandbox.releaseCanceledDeliveryDueFunding('R');
    assert.equal(touched, 1);
    assert.deepEqual(f.writes.map(w => w.id), ['A']);
    assert.deepEqual(sorted(f.ad('A').companyFundingAllocations), [{ amountUSD: 20, receiptId: 'R' }]);
    assert.deepEqual(sorted(f.ad('A').receiptAllocations), [{ amountUSD: 10, receiptId: 'P' }]);
    assert.deepEqual(sorted(f.ad('GONE').dueAllocations), [{ amountUSD: 30, receiptId: 'R' }]);
    assert.deepEqual(sorted(f.ad('OTHER').dueAllocations), [{ amountUSD: 20, receiptId: 'R2' }]);
  });

  await check('#1 (guard) junk money on the closed receipt\'s rows never keeps its link or blocks the cancel', async () => {
    // The server refuses such a cancel (400); a closed receipt owes nothing at any amount, so locally its rows go.
    const f = fixture({ ads: [shopAd({ dueAllocations: [{ receiptId: 'R', amountUSD: 'abc' }, { receiptId: 'R2', amountUSD: -5 }] })] });
    await saveReceipt(f, 'R', cancelFields);
    assert.equal(f.receipt('R').status, 'Canceled', f.describe());
    assert.deepEqual(plain(f.ad('A').dueAllocations), [{ receiptId: 'R2', amountUSD: -5 }]);
    assert.equal(f.ad('A').receiptId, '');
    assert.equal(f.failure(), undefined, f.describe());
  });

  // ===== #2 =====
  await check('#2 a D# delivery receipt canceled from the receipt form releases its Driver ad (the verifiers\' driver.js)', async () => {
    const f = fixture({ ads: [ad(SERVER_SHAPES.driver_live.ad, { amountUSD: 45, dueAllocations: [{ receiptId: 'D', amountUSD: 45 }], dueAmountToUseUSD: 45 })] });
    await saveReceipt(f, 'D', { ...cancelFields, 'receipt-serial': '12345' });
    assert.equal(f.receipt('D').status, 'Canceled', f.describe());
    assert.deepEqual([plain(f.ad('A').dueAllocations), f.ad('A').dueAmountToUseUSD, f.ad('A').linkedDeliveryReceiptId], [[], 0, 'D']);
    assert.equal(f.sandbox.getDeliveryReceiptDueUsage(f.receipt('D')).usedDueUSD, 0, 'before: the canceled D# still held $45 of due');
  });

  await check('#2 both local delivery-cancel callers still close and name the released funding, now with the server\'s semantics', async () => {
    // A Driver ad stopped at $0: only its frozen stop baseline leans on the D# receipt, which the old local release missed.
    const views = fixture({ ads: [ad(SERVER_SHAPES.driver_stop_zero.ad)] });
    const viewsRemoved = await cancelDelivery(views, 'submitDeliveryCancel');
    assert.deepEqual(sorted(views.ad('A').stopAllocationBaseline.due), [], 'before: the baseline kept $80 of due on the canceled delivery');
    assert.ok(views.notes.some(n => n.type === 'warning' && /Funding of 1 ad\(s\)/.test(n.message)), views.describe());
    assert.ok(views.notes.some(n => n.title === 'Canceled') && viewsRemoved.includes('delivery-cancel-modal'), views.describe());
    const helpers = fixture({ ads: [ad(SERVER_SHAPES.driver_stop_zero.ad)] });
    const helpersRemoved = await cancelDelivery(helpers, 'submitReceiptDeliveryCancel');
    assert.deepEqual(sorted(helpers.ad('A').stopAllocationBaseline.due), []);
    assert.ok(helpers.notes.some(n => n.type === 'warning' && /funding of 1 ad\(s\)/.test(n.message)), helpers.describe());
    assert.ok(helpersRemoved.includes('delivery-cancel-modal'), helpers.describe());
    // Nothing on the receipt: the plain success, and no ad write.
    const none = fixture({ ads: [ad(SERVER_SHAPES.other_receipt.ad)] });
    await cancelDelivery(none, 'submitReceiptDeliveryCancel');
    assert.deepEqual(none.writes.map(w => w.collection), ['receipts']);
    assert.ok(none.notes.some(n => n.type === 'success' && n.message === 'Delivery canceled'), none.describe());
  });

  // ===== #3 =====
  await check('#3 after the local form cancel, Edit Ad saves the ad again (before: "Selected receipt is not a valid unpaid In-Shop receipt.")', async () => {
    const f = fixture({ ads: [shopAd()] });
    await saveReceipt(f, 'R', cancelFields);
    const { sandbox, state } = f;
    f.notes.length = 0;
    Object.assign(state, { activeModal: 'ad', modalData: state.ads[0], tempAdFunding: { allocations: [] }, tempMergeFunding: { allocations: [], enabled: false },
      tempMixedReceiptTargetUSD: null, tempAdPhotos: [], tempAdPhotosDirty: false, tempAdPrimaryPhotoIndex: 0, tempAdPrimaryPhotoDirty: false });
    const els = new Map(Object.entries({ 'ad-payment-status': 'not_paid', 'ad-collection-method': 'in_shop', 'ad-customer-id': 'c1', 'ad-temp-receipt-link': '',
      'ad-temp-receipt-id': '', 'ad-linked-receipt-id': '', 'ad-temp-receipt-hint': '', 'ad-linked-receipt-label': '', 'ad-linked-receipt-help': '',
      'ad-due-title': '', 'ad-due-amount-label': '', 'ad-due-amount-to-use': '', 'ad-page': 'p1', 'ad-start-date': '2026-11-10', 'ad-end-date': '2026-11-17',
      'ad-days': '7', 'ad-status': 'Active' }).map(([id, value]) => { const el = makeElement(id, 'input'); el.value = value; return [id, el]; }));
    sandbox.document.getElementById = id => els.get(id) || null;
    // The form's financial rows show the ad's $100 budget (500 LYD at 5).
    const row = paymentRow({ '.payment-method': 'Cash (LYD)', '.payment-amount': '500', '.payment-rate1': '1', '.payment-rate2': '5', '.collection-type': 'office' });
    sandbox.document.querySelectorAll = sel => (sel === '.payment-split-item' ? [row] : []);
    sandbox.refreshAdTempReceiptOptions();
    assert.equal(els.get('ad-linked-receipt-id').value, '', 'before: the picker kept the canceled receipt selected');
    sandbox.closeModal = () => {};
    f.writes.length = 0;
    await sandbox.handleModalSubmit();
    assert.ok(!f.notes.some(n => n.title === 'Validation'), f.describe());
    assert.deepEqual(f.writes.map(w => [w.collection, w.id]), [['ads', 'A']], f.describe());
    assert.deepEqual([f.ad('A').receiptId, plain(f.ad('A').dueAllocations), f.ad('A').amountUSD, f.ad('A').paymentStatus], ['', [], 100, 'not_paid']);
  });

  await check('#3 a later stop correction puts no debt on the canceled receipt (before: due {R, 60}, then {R, 80})', async () => {
    const f = fixture({ receipts: [officeReceipt('R')], ads: [shopAd()] });
    await saveReceipt(f, 'R', cancelFields);
    let stopped = await stopAd(f, 'A', '60');
    assert.deepEqual([stopped.status, stopped.spentUSD, plain(stopped.dueAllocations), stopped.receiptId], ['Stopped', 60, [], ''], f.describe());
    stopped = await stopAd(f, 'A', '80');
    assert.deepEqual([stopped.spentUSD, plain(stopped.dueAllocations), stopped.dueAmountToUseUSD], [80, [], 0], f.describe());
    assert.equal(f.sandbox.getReceiptUsageStats(f.receipt('R')).usedUSD, 0, 'the canceled receipt still reads as funding the ad');
    assert.equal(f.sandbox.getCustomerStats('c1').balanceUSD, -80, 'the stopped spend is still the customer\'s debt');
  });

  await check('#3 a Paid receipt that co-funds the ad can be turned back to Not Paid (before: "...must remain paid")', async () => {
    const f = fixture({ receipts: [officeReceipt('R', { amountUSD: 60, amountLocal: 300,
      plannedPayments: [{ method: 'Cash (LYD)', amount: 300, rate: 1, rate2: 5, collectionType: 'office', deliveryPersonId: '' }] }), paidReceipt({ amountUSD: 40, amountLocal: 200,
      payments: [{ method: 'Cash (LYD)', amount: 200, rate: 1, rate2: 5, collectionType: 'office' }] })],
    ads: [shopAd({ receiptAllocations: [{ receiptId: 'P', amountUSD: 40 }], dueAllocations: [{ receiptId: 'R', amountUSD: 60 }], dueAmountToUseUSD: 60 })] });
    await saveReceipt(f, 'R', cancelFields);
    assert.equal(f.receipt('R').status, 'Canceled', f.describe());
    const plans = f.sandbox.planLocalReceiptDebtAdUpdates('P', { ...f.receipt('P'), status: 'Not Paid', isPaid: false });
    assert.equal(plans.length, 1);
    assert.deepEqual(sorted(plans[0].data.dueAllocations), [{ amountUSD: 40, receiptId: 'P' }]);
  });

  // ===== #4 =====
  await check('#4 a local cancel below the due is measured after the release, as in server mode (before: refused "$100.00 ... $50.00")', async () => {
    const f = fixture({ ads: [shopAd()] });
    await saveReceipt(f, 'R', cancelFields, rows => rows.map(r => ({ ...r, amount: '250' })));
    assert.equal(f.refused(), undefined, f.describe());
    assert.deepEqual([f.receipt('R').status, f.receipt('R').amountUSD, plain(f.ad('A').dueAllocations), f.ad('A').receiptId], ['Canceled', 50, [], '']);
    // Lost too.
    const lost = fixture({ ads: [shopAd()] });
    await saveReceipt(lost, 'R', lostFields, rows => rows.map(r => ({ ...r, amount: '250' })));
    assert.deepEqual([lost.receipt('R').status, plain(lost.ad('A').dueAllocations)], ['Lost', []], lost.describe());
  });

  await check('#4 (guard) a local Not Paid edit still counts the due, and so does a re-save of a receipt already closed (no release, as the server)', async () => {
    const notPaid = fixture({ ads: [shopAd()] });
    await saveReceipt(notPaid, 'R', { 'receipt-status': 'Not Paid', 'notpaid-collection-value': 'office' }, rows => rows.map(r => ({ ...r, amount: '400' })));
    assert.ok(notPaid.refused() && notPaid.refused().message.includes('$100.00') && notPaid.refused().message.includes('$80.00'), notPaid.describe());
    assert.deepEqual(notPaid.writes, []);
    // A receipt canceled before this release existed still has the ad's $100 due on it: Canceled -> Canceled releases nothing.
    const leftover = () => fixture({ receipts: [officeReceipt('R', { status: 'Canceled', serialNumber: '9001', finalReceiptNo: '9001',
      statusDetail: { notPaidCollection: 'office', refundAction: 'undecided' } })], ads: [shopAd()] });
    const lower = leftover();
    await saveReceipt(lower, 'R', cancelFields, rows => rows.map(r => ({ ...r, amount: '250' })));
    assert.ok(lower.refused() && lower.refused().message.includes('$100.00') && lower.refused().message.includes('$50.00'), lower.describe());
    const same = leftover();
    await saveReceipt(same, 'R', { ...cancelFields, 'receipt-phone-search': '0912345678' });
    assert.deepEqual(same.writes.map(w => w.collection), ['receipts'], same.describe());
    assert.equal(same.releaseCalls(), 0);
    assert.deepEqual(sorted(same.ad('A').dueAllocations), [{ amountUSD: 100, receiptId: 'R' }]);
  });

  await check('#4 a delivered unpaid D# receipt closed locally holds the debt it keeps, as in server mode; other local cases are unchanged', async () => {
    // r5 #50's receipt: debt 500 LYD = $50, the driver collected 300 LYD ($30); $40 the company covered sits on it.
    const delivered = (extra = {}) => deliveryReceipt({ deliveryStatus: 'Delivered', deliveredAt: '2026-07-02T10:00:00.000Z', serialNumber: '12345',
      finalReceiptNo: '12345', amountUSD: 30, amountLocal: 300, exchangeRate: 10, debtAmountUSD: 50, debtAmountLocal: 500, customerOutstandingUSD: 20,
      paymentResult: 'UNDERPAID', amountCollectedFromCustomer: 300, remainingDue: 200, plannedPayments: undefined,
      payments: [{ method: 'Cash (LYD)', amount: 300, rate: 1, rate2: 10, collectionType: 'delivery', deliveryPersonId: 'drv1' }], ...extra });
    const covered = ad(SERVER_SHAPES.driver_live.ad, { amountUSD: 40, exchangeRate: 10, dueAllocations: [], dueAmountToUseUSD: 0,
      companyFundingAllocations: [{ receiptId: 'D', amountUSD: 40 }] });
    const cancel = fixture({ receipts: [delivered()], ads: [covered] });
    cancel.state.defaultExchangeRate = 10;
    await saveReceipt(cancel, 'D', { ...cancelFields, 'receipt-serial': '12345' });
    assert.equal(cancel.refused(), undefined, `before: refused ("$40.00 ... cannot go down to $30.00") - ${cancel.describe()}`);
    assert.equal(cancel.receipt('D').status, 'Canceled');
    assert.deepEqual(sorted(cancel.ad('A').companyFundingAllocations), [{ amountUSD: 40, receiptId: 'D' }], 'company money is never released');
    // Already Canceled: a re-save is still measured against the $30 collected, as before.
    const again = fixture({ receipts: [delivered({ status: 'Canceled', statusDetail: { notPaidCollection: 'delivery', refundAction: 'undecided' } })], ads: [covered] });
    again.state.defaultExchangeRate = 10;
    await saveReceipt(again, 'D', { ...cancelFields, 'receipt-serial': '12345' });
    assert.ok(again.refused() && again.refused().message.includes('$40.00') && again.refused().message.includes('$30.00'), again.describe());
    // A local Not Paid edit still reads the $50 debt it keeps (r5 #50).
    const notPaid = fixture({ receipts: [delivered()], ads: [covered] });
    notPaid.state.defaultExchangeRate = 10;
    await saveReceipt(notPaid, 'D', { 'receipt-status': 'Not Paid', 'notpaid-collection-value': 'delivery', 'receipt-serial': 'D5',
      'receipt-delivery-place': 'Hay Andalus', 'receipt-quoted-delivery-fee': '10' });
    assert.equal(notPaid.refused(), undefined, notPaid.describe());
    assert.deepEqual([notPaid.receipt('D').debtAmountUSD, notPaid.receipt('D').amountUSD], [50, 30]);
  });

  // ===== #5 =====
  await check('#5 server mode: the form cancel sends only the receipt; the client writes no ad and runs no local release', async () => {
    for (const fields of [cancelFields, lostFields]) {
      const f = fixture({ serverMode: true, ads: [shopAd(), ad(SERVER_SHAPES.driver_live.ad, { id: 'DRV' })] });
      await saveReceipt(f, 'R', fields);
      assert.deepEqual(f.writes.map(w => [w.collection, w.id, w.updates.status]), [['receipts', 'R', fields['receipt-status']]], f.describe());
      assert.equal(f.releaseCalls(), 0);
      assert.deepEqual(sorted(f.ad('A').dueAllocations), [{ amountUSD: 100, receiptId: 'R' }]);
      assert.equal(f.ad('A').receiptId, 'R');
    }
    // Its floor is unchanged: the released due is left out there as before.
    const lower = fixture({ serverMode: true, ads: [shopAd()] });
    await saveReceipt(lower, 'R', cancelFields, rows => rows.map(r => ({ ...r, amount: '250' })));
    assert.deepEqual(lower.writes.map(w => [w.collection, w.updates.amountUSD]), [['receipts', 50]], lower.describe());
  });

  // ===== #6 =====
  await check('#6 a release that fails part-way names what is left (English): the receipt stays saved, the first ad released', async () => {
    const second = shopAd({ id: 'B', amountUSD: 40, dueAllocations: [{ receiptId: 'R', amountUSD: 40 }], dueAmountToUseUSD: 40 });
    const f = fixture({ ads: [shopAd({ amountUSD: 60, dueAllocations: [{ receiptId: 'R', amountUSD: 60 }], dueAmountToUseUSD: 60 }), second], failAd: 'B' });
    await saveReceipt(f, 'R', cancelFields);
    assert.equal(f.receipt('R').status, 'Canceled');
    assert.deepEqual(plain(f.ad('A').dueAllocations), [], 'the first ad was not released');
    assert.deepEqual(sorted(f.ad('B').dueAllocations), [{ amountUSD: 40, receiptId: 'R' }]);
    const failure = f.failure();
    assert.ok(failure, `no failure message: ${f.describe()}`);
    assert.equal(failure.title, 'Funding not released');
    assert.equal(failure.message, "Saved, but 1 ad(s) still use this receipt's funding. Open each one and replace the receipt.");
    assert.ok(f.notes.findIndex(n => n.title === 'Updated') < f.notes.indexOf(failure), 'the failure must come after the save\'s success');
    assert.equal(f.state.activeModal, null, 'the saved form stayed open');
    // The release's rethrow stops at the form (its .catch): the saved receipt is never also called a failed save.
    assert.ok(!f.notes.some(n => SAVE_FAILED.test(n.message)), `the saved receipt was reported as not saved: ${f.describe()}`);
    // The first ad failing leaves both.
    const both = fixture({ ads: [shopAd({ amountUSD: 60, dueAllocations: [{ receiptId: 'R', amountUSD: 60 }], dueAmountToUseUSD: 60 }), second], failAd: 'A' });
    await saveReceipt(both, 'R', cancelFields);
    assert.ok(both.failure() && both.failure().message.startsWith('Saved, but 2 ad(s)'), both.describe());
    assert.ok(!both.notes.some(n => SAVE_FAILED.test(n.message)), `the saved receipt was reported as not saved: ${both.describe()}`);
  });

  await check('#6 the failure message in Arabic, and through a driver\'s delivery cancel', async () => {
    const f = fixture({ language: 'ar', ads: [shopAd()], failAd: 'A' });
    await saveReceipt(f, 'R', cancelFields);
    const failure = f.failure();
    assert.ok(failure, f.describe());
    assert.equal(failure.title, 'تعذر تحرير التمويل');
    assert.equal(failure.message, 'حُفظ، لكن 1 إعلان(ات) ما زالت تستخدم تمويل هذا الوصل. افتح كلاً منها واستبدل الوصل.');
    assert.ok(!LATIN.test(failure.title + failure.message), 'Arabic text with Latin letters (never "USD")');
    assert.ok(!f.notes.some(n => SAVE_FAILED.test(n.message)), `the saved receipt was reported as not saved: ${f.describe()}`);
    // The driver cancel: the delivery stays canceled, the user is told, and the cancel's own success never claims a release.
    const driver = fixture({ ads: [ad(SERVER_SHAPES.driver_live.ad)], failAd: 'A' });
    await cancelDelivery(driver, 'submitReceiptDeliveryCancel');
    assert.equal(driver.receipt('D').deliveryStatus, 'Canceled');
    assert.ok(driver.failure() && driver.failure().message.startsWith('Saved, but 1 ad(s)'), driver.describe());
    assert.ok(!driver.notes.some(n => n.title === 'Canceled'), driver.describe());
  });

  // ===== #7 =====
  // The server refuses these with 409 "A funded or transferred receipt must remain paid" (server/main.py, primary_used or
  // outgoing on a receipt that is no longer transferable); the client shows describe409's wording for it in both modes.
  const MUST_STAY_PAID = 'This receipt funds ads or transfers, so it must remain paid.';
  const paidAd = (extra = {}) => ad({ amountUSD: 40, isPaid: true, paymentStatus: 'paid', collectionMethod: 'in_shop', exchangeRate: 5, status: 'Active',
    receiptAllocations: [{ receiptId: 'P', amountUSD: 40 }], dueAllocations: [], fundingReceiptId: 'P', receiptId: 'P' }, extra);
  const onP = fields => ({ ...fields, 'receipt-serial': '123' });
  const refusedToStayPaid = (f, label) => {
    const note = f.notes.find(n => n.message === MUST_STAY_PAID);
    assert.ok(note && note.type === 'error' && note.title === 'Not possible', `${label}: ${f.describe()}`);
    assert.deepEqual(f.writes, [], `${label}: the refused close wrote something`);
    assert.equal(f.state.activeModal, 'receipt', `${label}: the refused form closed`);
  };

  await check('#7 a local close of a Paid receipt that still pays an ad from its paid pool is refused, as the server\'s 409 (before: saved, $40 of the ad stayed on the closed receipt)', async () => {
    for (const fields of [cancelFields, lostFields, { ...lostFields, 'status-lost-resolution': 'paid' }]) {
      const label = `${fields['receipt-status']} ${fields['status-lost-resolution'] || fields['status-cancel-refund-action']}`;
      const f = fixture({ ads: [paidAd()] });
      await saveReceipt(f, 'P', onP(fields));
      refusedToStayPaid(f, label);
      assert.deepEqual([f.receipt('P').status, f.receipt('P').isPaid, sorted(f.ad('A').receiptAllocations)], ['Paid', true, [{ amountUSD: 40, receiptId: 'P' }]], label);
      assert.equal(f.releaseCalls(), 0, label);
    }
    // An old-format paid ad with no funding rows charges its whole spend to the receipt it names (as the server's fallback does).
    const legacy = fixture({ ads: [ad({ amountUSD: 25, spentUSD: 25, isPaid: true, paymentStatus: 'paid', status: 'Active', fundingReceiptId: 'P' })] });
    await saveReceipt(legacy, 'P', onP(cancelFields));
    refusedToStayPaid(legacy, 'a rowless paid ad');
    // Only a move into Canceled/Lost is refused: a receipt older code closed while it still paid the ad re-saves (#8), or reopens as Paid.
    const closedP = () => fixture({ receipts: [officeReceipt('R'), paidReceipt({ status: 'Canceled', statusDetail: { paidCollection: 'office', refundAction: 'undecided' } })], ads: [paidAd()] });
    const resave = closedP();
    await saveReceipt(resave, 'P', onP(cancelFields));
    assert.equal(resave.refused(), undefined, `a re-save of the closed receipt was refused: ${resave.describe()}`);
    assert.deepEqual([resave.receipt('P').status, resave.writes.map(w => w.collection), resave.releaseCalls()], ['Canceled', ['receipts'], 0], resave.describe());
    const reopen = closedP();
    await saveReceipt(reopen, 'P', onP({ 'receipt-status': 'Paid' }));
    assert.deepEqual([reopen.receipt('P').status, reopen.receipt('P').isPaid, reopen.state.activeModal], ['Paid', true, null], reopen.describe());
  });

  await check('#7 a local close of a Paid receipt that transferred money out is refused too, in English and Arabic (before: saved, the other customer kept $30 from a closed receipt)', async () => {
    const withTransfer = () => [officeReceipt('R'), paidReceipt({ transfers: [{ id: 't1', toCustomerId: 'c2', toReceiptId: 'TIN', amountUSD: 30, amountLocal: 150,
      date: '2026-10-02T10:00:00.000Z', note: '' }] })];
    const f = fixture({ receipts: withTransfer() });
    await saveReceipt(f, 'P', onP(cancelFields));
    refusedToStayPaid(f, 'a transfer out');
    assert.deepEqual([f.receipt('P').status, f.receipt('P').isPaid], ['Paid', true]);
    const ar = fixture({ receipts: withTransfer(), language: 'ar' });
    await saveReceipt(ar, 'P', onP(lostFields));
    const note = ar.notes.find(n => n.type === 'error');
    assert.deepEqual(note && [note.title, note.message], ['غير ممكن', 'هذا الوصل يموّل إعلانات أو تحويلات، لذا يجب أن يبقى مدفوعاً.'], ar.describe());
    assert.ok(!LATIN.test(note.title + note.message), 'Arabic text with Latin letters (never "USD")');
    assert.deepEqual(ar.writes, []);
  });

  await check('#7 (guard) due and company money never block the close, and server mode leaves the refusal to the server', async () => {
    // A Paid receipt one ad only owes due on, and the company covered another's share of: the server closes it (the parity
    // harness's paid_rcpt_due and paid_rcpt_company shapes).
    const owed = shopAd({ amountUSD: 30, dueAllocations: [{ receiptId: 'P', amountUSD: 30 }], dueAmountToUseUSD: 30, receiptId: 'P' });
    const covered = paidAd({ id: 'B', amountUSD: 20, receiptAllocations: [], companyFundingAllocations: [{ receiptId: 'P', amountUSD: 20 }] });
    const f = fixture({ ads: [owed, covered] });
    await saveReceipt(f, 'P', onP(cancelFields));
    assert.ok(!f.notes.some(n => n.message === MUST_STAY_PAID) && f.notes.some(n => n.title === 'Updated'), f.describe());
    assert.equal(f.receipt('P').status, 'Canceled');
    assert.deepEqual([plain(f.ad('A').dueAllocations), f.ad('A').receiptId, sorted(f.ad('B').companyFundingAllocations)], [[], '', [{ amountUSD: 20, receiptId: 'P' }]]);
    // Server mode sends the close as before: the server answers it (its 409 is shown with the same words).
    const server = fixture({ serverMode: true, ads: [paidAd()] });
    await saveReceipt(server, 'P', onP(cancelFields));
    assert.deepEqual(server.writes.map(w => [w.collection, w.id, w.updates.status]), [['receipts', 'P', 'Canceled']], server.describe());
    assert.ok(!server.notes.some(n => n.message === MUST_STAY_PAID), server.describe());
  });

  // ===== #8 =====
  // Before #7 the local form closed such receipts (the r5z base did). #7's refusal was gated on the closed status, so every
  // later save of one was refused: its pending refund could not be marked done and Liquidity kept it as owed.
  await check('#8 a receipt older local code closed while it still paid an ad re-saves: the refund is marked done and Liquidity stops owing it (before: refused "...must remain paid", $60 still owed)', async () => {
    const withP = (extra, ads = [paidAd()]) => fixture({ receipts: [officeReceipt('R'), paidReceipt(extra)], ads });
    const liability = f => f.sandbox.getLiquiditySnapshot().liabilityUSD;
    const saved = (f, label) => {
      assert.equal(f.refused(), undefined, `${label}: refused - ${f.describe()}`);
      assert.ok(f.notes.some(n => n.title === 'Updated'), `${label}: ${f.describe()}`);
      // A re-save releases and rewrites nothing: only the receipt is written and the ad keeps its paid row.
      assert.deepEqual([f.writes.map(w => w.collection), f.releaseCalls(), f.state.activeModal], [['receipts'], 0, null], label);
      if (f.ad('A')) assert.deepEqual(sorted(f.ad('A').receiptAllocations), [{ amountUSD: 40, receiptId: 'P' }], label);
    };
    const refund = withP({ status: 'Canceled', statusDetail: { paidCollection: 'office', refundAction: 'full', refundStatus: 'pending' } });
    assert.equal(liability(refund), 60);
    await saveReceipt(refund, 'P', onP({ ...cancelFields, 'status-cancel-refund-action': 'full', 'status-cancel-refund-status': 'refunded' }));
    saved(refund, 'refund done');
    assert.deepEqual([refund.receipt('P').status, refund.receipt('P').isPaid, refund.receipt('P').statusDetail.refundStatus], ['Canceled', true, 'refunded']);
    assert.equal(liability(refund), 0, 'the refund handed back is still owed to the customer');
    // A re-save that only fixes the phone.
    const phone = withP({ status: 'Canceled', statusDetail: { paidCollection: 'office', refundAction: 'undecided' } });
    await saveReceipt(phone, 'P', onP({ ...cancelFields, 'receipt-phone-search': '0911111111' }));
    saved(phone, 'phone fix');
    assert.deepEqual([phone.receipt('P').status, phone.receipt('P').phoneNumber], ['Canceled', '0911111111']);
    // Lost as empty, then the money turns up.
    const lost = withP({ status: 'Lost', statusDetail: { paidCollection: 'office', lostResolution: 'empty' } });
    await saveReceipt(lost, 'P', onP({ ...lostFields, 'status-lost-resolution': 'paid' }));
    saved(lost, 'Lost money found');
    assert.deepEqual([lost.receipt('P').status, lost.receipt('P').statusDetail.lostResolution], ['Lost', 'paid']);
    // Canceled with a $30 transfer out and a partial refund pending.
    const transfer = withP({ status: 'Canceled', statusDetail: { paidCollection: 'office', refundAction: 'partial', refundStatus: 'pending' },
      transfers: [{ id: 't1', toCustomerId: 'c2', toReceiptId: 'TIN', amountUSD: 30, amountLocal: 150, date: '2026-10-02T10:00:00.000Z', note: '' }] }, []);
    assert.equal(liability(transfer), 70);
    await saveReceipt(transfer, 'P', onP({ ...cancelFields, 'status-cancel-refund-action': 'partial', 'status-cancel-refund-status': 'refunded' }));
    saved(transfer, 'transfer out, refund done');
    assert.deepEqual([transfer.receipt('P').statusDetail.refundStatus, liability(transfer)], ['refunded', 0]);
    // (guard) A move into Canceled of the same receipt while Paid is still refused (#7).
    const reclose = withP({});
    await saveReceipt(reclose, 'P', onP(cancelFields));
    refusedToStayPaid(reclose, 'a new close');
  });

  const failed = results.filter(r => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  process.exit(failed.length ? 1 : 0);
})().catch(error => {
  console.error(error);
  process.exit(1);
});
