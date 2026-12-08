#!/usr/bin/env node
/**
 * Bug hunt f05: receipt usage money on screen.
 *
 * - A Not Paid debt receipt's due capacity (getDeliveryReceiptDueUsage) never offers more than the
 *   server honours: the smaller of what the ad save lets ads reserve (_financial_due_total: the
 *   receipt's own USD figure first) and what the driver's exact collection credits
 *   (apply_delivery_completion_truth: the LYD at the receipt's own rate). Never $0 for a Rate 1 = 0
 *   plan, LYD / 0.001 or a guessed rate (src-main-50#1, lens-money-parity#2).
 * - Cent sums with float residue must not badge a fully used receipt "Partially Used"
 *   (src-main-50#4), nor refuse the full balance the transfer modal pre-fills (src-main-69#6).
 * - The receipt card's "linked / unassigned" customer debt must not count company-covered rows
 *   (src-main-55#2).
 * - The stuck-deliveries modal prices the full local receipt, never the server's money-less
 *   projection (src-main-56#5).
 * - A Paid receipt is never "uncollected" (tile, Control Center, CSV) (src-main-56#1).
 *
 * Runs the authoritative src/ fragments (not the generated bundles). Node built-ins only.
 * The expected capacities are the server's, read for the same record: "before" from
 * server/financial_core._financial_due_total, "after" from _financial_due_total of what
 * server/settlement_truth.apply_delivery_completion_truth stores when the driver collects exactly
 * the LYD of main._financial_delivery_collection_target. server/test_bug_hunt_receipt_due_capacity.py
 * completes the full-credit ads below through the real API.
 */
const path = require('path');
const loadBrowserSource = require('../helpers/load-browser-source.js');

const realEscape = "Security.escapeHtml = s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\"/g, '&quot;')";
const visible = html => String(html || '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
const near = (a, b) => Math.abs(Number(a) - Number(b)) < 0.0001;

let failed = 0;
let passed = 0;
async function check(label, fn) {
  try {
    await fn();
    passed++;
    console.log(`PASS ${label}`);
  } catch (error) {
    failed++;
    console.log(`FAIL ${label}\n     ${error && error.message ? error.message : error}`);
  }
}
function expect(condition, message) {
  if (!condition) throw new Error(message);
}

function fresh() {
  const loaded = loadBrowserSource();
  loaded.run(realEscape);
  loaded.state.language = 'en';
  loaded.state.defaultExchangeRate = 9.7;  // today's rate: a rate-less receipt must never borrow it
  loaded.state.customers = [{ id: 'c1', name: 'Ali' }, { id: 'c2', name: 'Target Customer' }];
  return loaded;
}

// A Not Paid delivery (D#) receipt as the receipt form stores it.
function deliveryDebt(id, fields) {
  return {
    id, recordType: 'receipt', customerId: 'c1', tempReceiptNo: 'D5', receiptType: 'DELIVERY_TEMP',
    status: 'Not Paid', isPaid: false, statusDetail: { notPaidCollection: 'delivery' },
    deliveryStatus: 'In Progress', deliveryPersonId: 'drv', payments: [], transfers: [],
    createdAt: '2026-11-01T10:00:00Z', ...fields
  };
}

(async () => {
  console.log('--- src-main-50#1 / lens-money-parity#2: D# due capacity never offers more than the server honours ---');

  // One 700 row at Rate 2 = 9.7 as the receipt form saves a temp D receipt: 700 / 9.7 = 72.1649 is
  // ceiled to 72.17 and the total gains its extra cent, so $72.18. Rate 1 decides the LYD stored.
  const CASH_700 = { amountUSD: 72.18, debtAmountUSD: 72.18, amountLocal: 700, debtAmountLocal: 700, exchangeRate: 9.7,
    paymentMethod: 'Cash (LYD)', plannedPayments: [{ method: 'Cash (LYD)', amount: 700, rate: 1, rate2: 9.7, collectionType: 'delivery' }] };
  const BANK_700 = { amountUSD: 72.18, debtAmountUSD: 72.18, amountLocal: 0, debtAmountLocal: 0, exchangeRate: 9.7,
    paymentMethod: 'Bank Transfer (LYD)', plannedPayments: [{ method: 'Bank Transfer (LYD)', amount: 700, rate: 0, rate2: 9.7, collectionType: 'delivery' }] };

  // [label, receipt fields, server capacity before collection, server capacity after an EXACT collection
  // (null: no completion is left to run)]. The ad form must offer the smaller: the ad save accepts up
  // to "before", but a Driver ad holding more than "after" strands the exact completion with a 409.
  const capacityCases = [
    ['Cash (LYD) 700 at 9.7: promises $72.18, but an exact 700 LYD credits $72.16', CASH_700, 72.18, 72.16],
    ['Cash (LYD) 1000 at Rate 2 = 7: promises $142.87, but an exact 1000 LYD credits $142.86',
      { amountUSD: 142.87, debtAmountUSD: 142.87, amountLocal: 1000, debtAmountLocal: 1000, exchangeRate: 7 }, 142.87, 142.86],
    ['one Libyana row (Rate 1 0.70, Rate 2 13.857): this server credits an exact 700 LYD as $50.52 of $72.18',
      { amountUSD: 72.18, debtAmountUSD: 72.18, amountLocal: 700, debtAmountLocal: 700, exchangeRate: 13.857 }, 72.18, 50.52],
    ['Bank Transfer (LYD) at Rate 1 = 0 (no LYD stored): $72.18, not $0', BANK_700, 72.18, 72.18],
    ['the same plan with a blank Rate 2 (stored as the 0.001 sentinel): $72.18, not $0',
      { ...BANK_700, exchangeRate: 0.001 }, 72.18, 72.18],
    ['legacy 0.001 sentinel rate with a USD figure: $142.87, not $1,000,000',
      { amountUSD: 142.87, debtAmountUSD: 142.87, amountLocal: 1000, debtAmountLocal: 1000, exchangeRate: 0.001 }, 142.87, 142.87],
    ['legacy 0.001 sentinel rate and no USD figure: $0, never LYD / 0.001',
      { amountUSD: 0, amountLocal: 1000, exchangeRate: 0.001 }, 0, 0],
    ['no stored rate, USD figure $100: never 500 LYD / today\'s 9.7',
      { amountUSD: 100, amountLocal: 500 }, 100, 100],
    ['no stored rate and no USD figure: $0, never a guessed rate',
      { amountLocal: 500 }, 0, 0],
    ['an unset rate of exactly 1 and no USD figure: $0, never 500 LYD as $500',
      { amountUSD: 0, amountLocal: 500, exchangeRate: 1 }, 0, 500],
    ['a rate of exactly 1 beside a USD figure: the USD figure, never 970 LYD as $970',
      { amountUSD: 100, debtAmountUSD: 100, amountLocal: 970, debtAmountLocal: 970, exchangeRate: 1 }, 100, 970],
    ['a rate above 1000 converts nothing: the USD figure',
      { amountUSD: 100, debtAmountUSD: 100, amountLocal: 970, debtAmountLocal: 970, exchangeRate: 1500 }, 100, 100],
    ['no USD figure, trusted rate: debtAmountLocal (not amountLocal) / rate, half-up to the cent',
      { debtAmountLocal: 1000, amountLocal: 1400, exchangeRate: 7 }, 142.86, 142.86],
    ['an explicit debtAmountUSD of 0 converts the LYD debt (the server reads amountUSD only when debtAmountUSD is missing)',
      { debtAmountUSD: 0, amountUSD: 100, debtAmountLocal: 500, exchangeRate: 10 }, 50, 50],
    ['an older row with debtAmountLocal only: the ad save reads amountUSD ($100), an exact 500 LYD at 10 credits $50',
      { amountUSD: 100, amountLocal: 1000, debtAmountLocal: 500, exchangeRate: 10 }, 100, 50],
    ['the same row with no rate: an exact collection credits $0 (its debt has no USD), so nothing is offered',
      { amountUSD: 100, amountLocal: 1000, debtAmountLocal: 500 }, 100, 0],
    ['the same row at the 0.001 sentinel: $0 too, never 500 LYD / 0.001',
      { amountUSD: 100, amountLocal: 1000, debtAmountLocal: 500, exchangeRate: 0.001 }, 100, 0],
    ['a USD debt with no LYD debt: the completion rebuilds the LYD from that debt, not from a smaller amountLocal',
      { debtAmountUSD: 50, amountUSD: 100, amountLocal: 300, exchangeRate: 10 }, 50, 50],
    ['a USD figure under LYD / rate stays the USD figure',
      { amountUSD: 60, debtAmountUSD: 60, amountLocal: 700, debtAmountLocal: 700, exchangeRate: 9.7 }, 60, 72.16],
    ['legacy Delivered receipt with an office marker: its debt ($100), not the collected amountUSD ($40)',
      { statusDetail: { notPaidCollection: 'office' }, tempReceiptNo: '', receiptType: '', deliveryStatus: 'Delivered',
        amountUSD: 40, amountLocal: 400, debtAmountUSD: 100, debtAmountLocal: 1000, exchangeRate: 10 }, 100, null],
    ['open office receipt keeps its promised amountUSD',
      { statusDetail: { notPaidCollection: 'office' }, tempReceiptNo: '', receiptType: '', deliveryStatus: 'Office',
        amountUSD: 30, amountLocal: 291, debtAmountUSD: 31, exchangeRate: 9.7 }, 30, null],
    ['a collected (Paid) receipt is worth what was collected',
      { status: 'Paid', isPaid: true, deliveryStatus: 'Delivered', amountUSD: 70, amountLocal: 700, debtAmountUSD: 100, debtAmountLocal: 1000, exchangeRate: 10 }, 70, null]
  ];
  for (const [label, fields, before, after] of capacityCases) {
    const offered = after == null ? before : Math.min(before, after);
    await check(`${label} (offers $${offered.toFixed(2)})`, () => {
      const { sandbox, state } = fresh();
      const receipt = deliveryDebt('r_cap', fields);
      state.receipts = [receipt];
      state.ads = [];
      const usage = sandbox.getDeliveryReceiptDueUsage(receipt);
      const server = `the ad save accepts $${before.toFixed(2)}${after == null ? '' : `, an exact collection credits $${after.toFixed(2)}`}`;
      expect(near(usage.totalDueUSD, offered), `totalDueUSD ${usage.totalDueUSD}: ${server}`);
      expect(near(usage.remainingDueUSD, offered), `remainingDueUSD ${usage.remainingDueUSD}: ${server}`);
    });
  }

  // The real ad form for a new Driver ad: onAdTempReceiptChange sets the Planned Spend cap
  // (dataset.maxDue), "Use Full Credit" (useAllDueAmount) fills it, typing more is capped
  // (onAdDueAmountChange), and saveAd refuses a due above the receipt's remainingDueUSD + 0.005.
  function adFormFullCredit(receiptFields) {
    const { sandbox, state } = fresh();
    const receipt = deliveryDebt('r_form', receiptFields);
    state.receipts = [receipt];
    state.ads = [];
    state.modalData = null;
    const el = (value = '') => ({ value, dataset: {}, textContent: '', innerHTML: '', disabled: false, style: {},
      classList: { add() {}, remove() {}, toggle() {}, contains: () => false }, querySelector: () => null, querySelectorAll: () => [] });
    const fields = {
      'ad-collection-method': el('driver'), 'ad-payment-status': el('not_paid'), 'ad-customer-id': el('c1'),
      'ad-linked-receipt-id': el(), 'ad-temp-receipt-id': el('r_form'), 'ad-temp-receipt-hint': el(),
      'ad-delivery-person': el(), 'ad-due-amount-section': el(), 'ad-merge-funds-toggle': el(), 'ad-due-available': el(),
      'ad-due-amount-to-use': el(), 'ad-unpaid-financial': el(), 'ad-driver-budget-rate': el(), 'ad-driver-budget-usd': el()
    };
    sandbox.document.getElementById = id => fields[id] || null;
    const dueInput = fields['ad-due-amount-to-use'];
    sandbox.onAdTempReceiptChange('r_form');
    const maxDue = dueInput.dataset.maxDue;
    sandbox.useAllDueAmount();
    const filled = dueInput.value;
    dueInput.value = '999';
    sandbox.onAdDueAmountChange();
    const capped = dueInput.value;
    const remaining = Math.max(Number(sandbox.getDeliveryReceiptDueUsage(receipt).remainingDueUSD) || 0, 0);
    return { maxDue, filled, capped, saveRefuses: amount => amount > remaining + 0.005 };
  }

  await check('a full-credit Driver ad still completes on an exact collection: Cash (LYD) 700 at 9.7 fills $72.16, what the exact 700 LYD credits', () => {
    const form = adFormFullCredit(CASH_700);
    expect(form.maxDue === '72.16', `Planned Spend cap ${form.maxDue}`);
    expect(form.filled === '72.16', `Use Full Credit filled ${form.filled}`);
    expect(form.capped === '72.16', `typing more was capped at ${form.capped}`);
    expect(!form.saveRefuses(72.16), 'saveAd refuses the full $72.16');
    expect(form.saveRefuses(72.17) && form.saveRefuses(72.18), 'saveAd takes more than the exact collection credits');
    // After the exact 700 LYD completion the server's capacity is Paid amountUSD = half-up(70000 / 9.7)
    // = 7216 cents; main.py refuses the completion (409) when the ads' committed due is above it.
    expect(Math.round(Number(form.filled) * 100) <= 7216, `the $${form.filled} ad would strand the exact completion`);
  });

  await check('a Bank Transfer (LYD) plan (Rate 1 = 0) fills its whole $72.18: an exact collection of the rebuilt 700.15 LYD credits it back', () => {
    const form = adFormFullCredit(BANK_700);
    expect(form.maxDue === '72.18', `Planned Spend cap ${form.maxDue} (at $0 the due section stayed hidden)`);
    expect(form.filled === '72.18', `Use Full Credit filled ${form.filled}`);
    expect(!form.saveRefuses(72.18) && form.saveRefuses(72.19), 'saveAd must take $72.18 and refuse $72.19');
    // half-up(half-up(7218 x 9.7) / 9.7) = half-up(70015 / 9.7) = 7218 cents.
    expect(Math.round(Number(form.filled) * 100) <= 7218, `the $${form.filled} ad would strand the exact completion`);
  });

  await check('what other ads hold comes off the offer: $142.86 less a $42.87 row and a 70 LYD legacy mirror ($10 at the receipt\'s rate 7) leaves $89.99, display rate unchanged', () => {
    const { sandbox, state } = fresh();
    const receipt = deliveryDebt('r_draw', { amountUSD: 142.87, debtAmountUSD: 142.87, amountLocal: 1000, debtAmountLocal: 1000, exchangeRate: 7 });
    state.receipts = [receipt];
    state.ads = [
      { id: 'ad_rows', recordType: 'ad', customerId: 'c1', amountUSD: 42.87, status: 'Active', paymentStatus: 'not_paid', isPaid: false,
        collectionMethod: 'driver', linkedDeliveryReceiptId: 'r_draw', receiptAllocations: [], dueAllocations: [{ receiptId: 'r_draw', amountUSD: 42.87 }] },
      // A legacy rowless ad holding 70 LYD of the promise: priced at the receipt's own rate 7 = $10.
      { id: 'ad_legacy', recordType: 'ad', customerId: 'c1', amountUSD: 10, status: 'Active', paymentStatus: 'not_paid', isPaid: false,
        collectionMethod: 'driver', linkedDeliveryReceiptId: 'r_draw', dueAmountToUseLYD: 70 }
    ];
    const usage = sandbox.getDeliveryReceiptDueUsage(receipt);
    expect(near(usage.usedDueUSD, 52.87), `usedDueUSD ${usage.usedDueUSD}, expected 42.87 + 10`);
    expect(Math.abs(usage.remainingDueUSD - 89.99) < 0.005, `remainingDueUSD ${usage.remainingDueUSD}, expected $89.99`);
    expect(usage.exchangeRate === 7, `display rate ${usage.exchangeRate}, expected the receipt's 7`);
    // saveAd's check (Due > available + 0.005 refuses): everything left passes, a cent more does not.
    expect(!(89.99 > usage.remainingDueUSD + 0.005) && 90 > usage.remainingDueUSD + 0.005, 'saveAd must take $89.99 and refuse $90.00');
  });

  await check('a rate-less receipt still reports today\'s rate for the LYD display (only the capacity stopped guessing)', () => {
    const { sandbox, state } = fresh();
    const receipt = deliveryDebt('r_norate', { amountUSD: 100, amountLocal: 970 });
    state.receipts = [receipt];
    state.ads = [];
    expect(sandbox.getDeliveryReceiptDueUsage(receipt).exchangeRate === 9.7, 'the display rate changed');
  });

  console.log('\n--- src-main-50#4: a fully used receipt reads "Fully Used" despite float residue ---');

  const paidReceipt = (id, amountUSD) => ({ id, recordType: 'receipt', customerId: 'c1', amountUSD, amountLocal: Math.round(amountUSD * 970) / 100,
    exchangeRate: 9.7, status: 'Paid', isPaid: true, deliveryStatus: 'Office', payments: [], transfers: [], createdAt: '2026-11-01T10:00:00Z' });
  const paidAd = (id, receiptId, amountUSD) => ({ id, recordType: 'ad', customerId: 'c1', amountUSD, spentUSD: amountUSD, status: 'Completed',
    paymentStatus: 'paid', isPaid: true, receiptAllocations: [{ receiptId, amountUSD }], dueAllocations: [] });

  await check('$124.29 funding $78.53 + $45.76 is Fully Used (the sum is 124.28999999999999)', () => {
    const { sandbox, state } = fresh();
    state.receipts = [paidReceipt('p_full', 124.29)];
    state.ads = [paidAd('a1', 'p_full', 78.53), paidAd('a2', 'p_full', 45.76)];
    const usage = sandbox.getReceiptUsageStats('p_full');
    expect(usage.usageStatus === 'Fully Used', `usageStatus "${usage.usageStatus}" with remainingUSD ${usage.remainingUSD}`);
  });

  await check('a real remainder stays Partially Used and an untouched receipt Unused', () => {
    const { sandbox, state } = fresh();
    state.receipts = [paidReceipt('p_part', 100), paidReceipt('p_new', 50)];
    state.ads = [paidAd('a1', 'p_part', 99.99)];
    expect(sandbox.getReceiptUsageStats('p_part').usageStatus === 'Partially Used', 'one cent left must read Partially Used');
    expect(sandbox.getReceiptUsageStats('p_new').usageStatus === 'Unused', 'an untouched receipt must read Unused');
  });

  console.log('\n--- src-main-69#6: the transfer modal\'s pre-filled full balance is accepted ---');

  async function transfer(receiptAmount, allocated, typed) {
    const { sandbox, state } = fresh();
    state.receipts = [paidReceipt('p_src', receiptAmount)];
    state.ads = allocated > 0 ? [paidAd('a_src', 'p_src', allocated)] : [];
    state.modalData = state.receipts[0];
    // What the modal shows and pre-fills: getReceiptUsageStats().remainingUSD.toFixed(2).
    const prefill = sandbox.getReceiptUsageStats('p_src').remainingUSD.toFixed(2);
    const fields = { 'transfer-target-customer': { value: 'c2' }, 'transfer-amount-usd': { value: typed ?? prefill }, 'transfer-note': { value: '' } };
    sandbox.document.getElementById = id => fields[id] || null;
    const notes = [];
    sandbox.showNotification = (title, message, kind) => notes.push({ title, message, kind });
    sandbox.addRecord = async (list, record) => { list.push(record); return true; };
    sandbox.updateRecord = async (list, id, patch) => { Object.assign(list.find(row => row.id === id), patch); return true; };
    sandbox.deleteRecord = async () => true;
    sandbox.addLog = () => {};
    sandbox.closeModal = () => {};
    await sandbox.saveReceiptTransfer();
    return { prefill, notes, state };
  }

  await check('$2.00 with $1.12 used: the shown and pre-filled $0.88 transfers (remaining is 0.8799999999999999)', async () => {
    const { prefill, notes, state } = await transfer(2, 1.12);
    expect(prefill === '0.88', `pre-filled ${prefill}`);
    expect(!notes.some(note => /exceeds available/i.test(note.message)), `refused: ${notes.map(note => note.message).join(' | ')}`);
    const target = state.receipts.find(row => row.receiptType === 'TRANSFER_IN');
    expect(target && target.amountUSD === 0.88, 'no $0.88 transfer receipt was created');
    expect(near(state.receipts.find(row => row.id === 'p_src').transfers[0]?.amountUSD, 0.88), 'the source did not record the transfer');
  });

  await check('a cent more than the balance is still refused, and a half-cent remainder is never rounded up', async () => {
    const over = await transfer(2, 1.12, '0.89');
    expect(over.notes.some(note => /exceeds available/i.test(note.message)), 'transferring $0.89 of $0.88 was accepted');
    const halfCent = await transfer(1, 0.125, '0.88');  // a legacy fractional allocation leaves 0.875
    expect(halfCent.notes.some(note => /exceeds available/i.test(note.message)), 'transferring $0.88 of $0.875 was accepted');
  });

  console.log('\n--- src-main-55#2: the receipt card splits customer debt without company-covered rows ---');

  function renderCoveredReceipt(dueUSD, companyUSD, coverage = true) {
    const { sandbox, state } = fresh();
    state.receipts = [{
      id: 'R', recordType: 'receipt', customerId: 'c1', amountUSD: 100, amountLocal: 700, debtAmountUSD: 100, debtAmountLocal: 700,
      exchangeRate: 7, status: 'Not Paid', isPaid: false, deliveryStatus: 'Office', statusDetail: { notPaidCollection: 'office' },
      payments: [], transfers: [], createdAt: '2026-11-01T10:00:00Z',
      ...(coverage ? { companyCoveredUSD: companyUSD, customerOutstandingUSD: 100 - companyUSD, companyCoverageCount: 1 } : {})
    }];
    // Exactly what plan_company_debt_coverage leaves: covered dollars moved off the ad's due row.
    state.ads = [{
      id: 'ad1', recordType: 'ad', customerId: 'c1', amountUSD: dueUSD + companyUSD, amountLocal: (dueUSD + companyUSD) * 7, exchangeRate: 7,
      status: 'Active', paymentStatus: 'not_paid', isPaid: false, collectionMethod: 'in_shop', receiptId: 'R',
      receiptAllocations: [], dueAllocations: [{ receiptId: 'R', amountUSD: dueUSD }], dueAmountToUseUSD: dueUSD,
      ...(companyUSD ? { companyFundingAllocations: [{ receiptId: 'R', amountUSD: companyUSD }], companyFundedUSD: companyUSD, customerDueUSD: dueUSD } : {})
    }];
    return visible(sandbox.renderReceiptsView());
  }

  await check('$100 receipt, ad due $20 + company $30, owes $70: $20.00 linked, $50.00 unassigned (350.00 LYD)', () => {
    const text = renderCoveredReceipt(20, 30);
    const line = (text.match(/Ad debt: [^)]*\)/) || [''])[0];
    expect(line === 'Ad debt: $20.00 linked • $50.00 unassigned (350.00 LYD)', `card shows "${line}"`);
    expect(/Debt linked to ads \$20\.00/.test(text), `shell row: ${(text.match(/Debt linked to ads \S+/) || [''])[0]}`);
    expect(/Unassigned debt \$50\.00/.test(text), `shell row: ${(text.match(/Unassigned debt \S+/) || [''])[0]}`);
  });

  await check('fully assigned (due $70 + company $30): $70.00 linked, $0.00 unassigned', () => {
    const text = renderCoveredReceipt(70, 30);
    expect(/Ad debt: \$70\.00 linked • \$0\.00 unassigned/.test(text), `card shows "${(text.match(/Ad debt: [^)]*\)/) || [''])[0]}"`);
  });

  await check('without coverage the split is unchanged ($50 linked of $100: $50.00 unassigned)', () => {
    const text = renderCoveredReceipt(50, 0, false);
    expect(/Ad debt: \$50\.00 linked • \$50\.00 unassigned/.test(text), `card shows "${(text.match(/Ad debt: [^)]*\)/) || [''])[0]}"`);
  });

  console.log('\n--- src-main-56#5: the stuck-deliveries modal prices the full local receipt ---');

  async function stuckModal(setup, rows) {
    const { sandbox, state } = fresh();
    setup(state);
    sandbox.appPrompt = async () => '72';
    sandbox.apiJson = async () => ({ ok: true, stuck_count: rows.length, hours_threshold: 72, stuck_deliveries: rows });
    sandbox.isServerModeEnabled = () => true;  // the rows below are the server's answer
    let modal = null;
    sandbox.document.createElement = () => {
      modal = { style: {}, dataset: {}, classList: { add() {}, remove() {} }, remove() {}, setAttribute() {}, querySelector: () => null, querySelectorAll: () => [] };
      return modal;
    };
    sandbox.document.body.appendChild = () => {};
    const notes = [];
    sandbox.showNotification = (title, message) => notes.push(`${title}: ${message}`);
    await sandbox.checkStuckDeliveries();
    expect(modal && modal.innerHTML, `no modal was shown (${notes.join(' | ')})`);
    return visible(modal.innerHTML);
  }
  // Exactly the server row of POST /api/deliveries/check-stuck (server/delivery_ops.py).
  const serverRow = (id, money) => ({ id, tempReceiptNo: id.toUpperCase(), finalReceiptNo: null, deliveryPersonId: 'drv',
    acceptedDate: '2026-11-01T10:00:00Z', hoursStuck: 300, ...(money ? { customerId: 'c1', ...money } : {}) });

  await check('$100 / 500 LYD with $60 company-covered shows the 200.00 LYD left to collect, not 500.00', async () => {
    const text = await stuckModal(state => {
      state.receipts = [deliveryDebt('d7', { amountUSD: 100, amountLocal: 500, debtAmountUSD: 100, debtAmountLocal: 500, exchangeRate: 5,
        companyCoveredUSD: 60, customerOutstandingUSD: 40, companyCoverageCount: 1 })];
    }, [serverRow('d7', { amountLocal: 500, amountUSD: 100 })]);
    expect(/Amount: 200\.00 LYD/.test(text), `modal shows ${(text.match(/Amount: \S+ LYD/g) || ['no amount']).join(', ')}`);
  });

  await check('a dispatcher without receipts.view (the server withholds money) sees no made-up "0.00 LYD"', async () => {
    const text = await stuckModal(state => {
      state.currentUser = { id: 'dispatcher', role: 'Employee', permissions: { deliveries: ['view', 'assign'] } };
      state.users = [state.currentUser];
      state.receipts = [];
    }, [serverRow('d9', null)]);
    expect(/D9/.test(text), 'the stuck row itself is missing');
    expect(!/0\.00 LYD/.test(text) && !/Amount:/.test(text), `modal shows "${(text.match(/Amount:[^V]*/) || [''])[0]}"`);
  });

  await check('a row whose receipt is not loaded here keeps the amount the server sent', async () => {
    const text = await stuckModal(state => { state.receipts = []; }, [serverRow('d8', { amountLocal: 350, amountUSD: 70 })]);
    expect(/Amount: 350\.00 LYD/.test(text), `modal shows ${(text.match(/Amount: \S+ LYD/g) || ['no amount']).join(', ')}`);
  });

  console.log('\n--- src-main-56#1: a Paid receipt is never counted as uncollected ---');

  function seedDeliveries(state) {
    state.receipts = [
      // Paid in the office while a driver held the job (the form keeps the driver-owned In Progress).
      deliveryDebt('paid_office', { tempReceiptNo: 'D1', status: 'Paid', isPaid: true, amountUSD: 100, amountLocal: 500, exchangeRate: 5 }),
      // ...and the driver's later completion: Delivered, Paid, nothing collected, no remainingDue.
      deliveryDebt('paid_done', { tempReceiptNo: 'D2', status: 'Paid', isPaid: true, deliveryStatus: 'Delivered', amountUSD: 100, amountLocal: 500,
        debtAmountUSD: 100, debtAmountLocal: 500, amountCollectedFromCustomer: 0, exchangeRate: 5 }),
      // Paid by delivery with a Rate 1 = 0 method (Sadad): no LYD stored.
      deliveryDebt('paid_sadad', { tempReceiptNo: 'D3', status: 'Paid', isPaid: true, deliveryStatus: 'Delivered', amountUSD: 40, amountLocal: 0,
        exchangeRate: 5, paymentMethod: 'Sadad' }),
      // Genuinely owed.
      deliveryDebt('owed', { tempReceiptNo: 'D4', amountUSD: 50, amountLocal: 250, debtAmountUSD: 50, debtAmountLocal: 250, exchangeRate: 5 })
    ];
    state.ads = [];
  }

  await check('Paid receipts with no remainingDue owe 0 LYD; the owed job still owes 250', () => {
    const { sandbox, state } = fresh();
    seedDeliveries(state);
    const owed = Object.fromEntries(state.receipts.map(row => [row.id, sandbox._getOutstandingDueLocal(row)]));
    expect(owed.paid_office === 0 && owed.paid_done === 0 && owed.paid_sadad === 0, `paid rows owe ${JSON.stringify(owed)}`);
    expect(near(owed.owed, 250), `the owed job owes ${owed.owed}`);
  });

  await check('the Uncollected Value tile (and Control Center) reads 250, not 1,450', () => {
    const { sandbox, state } = fresh();
    seedDeliveries(state);
    const stats = sandbox.getDeliveryStats(sandbox.getDeliveryRows());
    expect(near(stats.uncollectedLYD, 250), `uncollectedLYD ${stats.uncollectedLYD}`);
  });

  await check('the CSV "Remaining Due" column is 0 for every Paid receipt', () => {
    const { sandbox, state } = fresh();
    seedDeliveries(state);
    let csv = '';
    sandbox.downloadFile = content => { csv = String(content); return true; };
    sandbox.exportDeliveryReport();
    const rows = csv.replace(/^﻿/, '').trim().split('\n');
    const header = rows[0].split(',');
    const column = header.indexOf('Remaining Due');
    expect(column >= 0 && rows.length === 5, `unexpected CSV:\n${csv}`);
    const remaining = rows.slice(1).map(row => Number(row.split(',')[column]));
    expect(remaining.filter(value => value === 0).length === 3 && remaining.some(value => near(value, 250)),
      `Remaining Due column: ${remaining.join(', ')}`);
  });

  console.log(`\n${passed} passed, ${failed} failed (${path.basename(__filename)})`);
  process.exit(failed ? 1 : 0);
})().catch(error => {
  console.error(error);
  process.exit(1);
});
