#!/usr/bin/env node
/**
 * Regression checks for group f14a-analytics-profit (src/12a-analytics-profit.js):
 *   lens-money-parity#3  a receipt-funded paid ad is priced at the receipt's saved LYD
 *                        (amountLocal / amountUSD), not at a Libyana/Madar row's Rate 2.
 *   src-main-58#1        the Collection Status breakdown hides the collected/outstanding
 *                        amounts from a user without analytics.viewSensitive, as the card does.
 *   src-main-58#4        "View outstanding receipts" clears stale receipt filters first.
 *   src-main-58#5        paid spend without a sale rate stays out of Known gross profit.
 *   src-main-58#6        a written-off loss is explained even when it is the only item.
 * Loads the authoritative src/ fragments (main manifest + the admin-tools lazy list).
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const loadBrowserSource = require('../helpers/load-browser-source.js');

const root = path.resolve(__dirname, '..', '..');
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'src', 'manifest.json'), 'utf8'));

function load() {
  const env = loadBrowserSource();
  for (const file of manifest.lazy['admin-tools.js']) {
    vm.runInContext(fs.readFileSync(path.join(root, 'src', file), 'utf8'), env.sandbox, { filename: `src/${file}` });
  }
  return env;
}

let failed = 0;
function check(name, fn) {
  try { fn(); console.log(`  PASS  ${name}`); }
  catch (error) { failed += 1; console.log(`  FAIL  ${name}\n        ${error.message}`); }
}
function near(actual, expected, label, epsilon = 0.01) {
  if (!(Math.abs(Number(actual) - Number(expected)) <= epsilon)) throw new Error(`${label}: expected ${expected}, received ${actual}`);
}
function assert(condition, message) { if (!condition) throw new Error(message); }

console.log('analytics-profit regression checks');

check('lens-money-parity#3: a single-row Libyana receipt prices its funded ad at the saved 700 LYD, not at Rate 2', () => {
  const { sandbox, state } = load();
  // 1000 Libyana at Rate 1 0.70 and Rate 2 13.857: amountUSD 72.18, amountLocal 700, exchangeRate = Rate 2.
  state.receipts = [{ id: 'lib-1', status: 'Paid', isPaid: true, amountUSD: 72.18, amountLocal: 700, exchangeRate: 13.857 }];
  const snapshot = sandbox.buildAdProfitabilitySnapshot(
    [{ id: 'lot', purchaseDate: '2026-01-05', amountUSD: 1000, rateLYD: 9.5 }],
    [{ id: 'ad-lib', status: 'Stopped', stoppedAt: '2026-01-20T10:00:00Z', spentUSD: 72.18, paymentStatus: 'paid', isPaid: true,
       amountUSD: 72.18, amountLocal: 700, exchangeRate: 9.7, receiptAllocations: [{ receiptId: 'lib-1', amountUSD: 72.18 }] }]
  );
  const row = snapshot.rowsByAdId.get('ad-lib');
  near(row.saleRateLYD, 700 / 72.18, 'sale rate', 0.0001);
  near(snapshot.paidRevenueLYD, 700, 'recognized revenue');
  near(snapshot.knownGrossProfitLYD, 700 - 72.18 * 9.5, 'known profit');
});

check('lens-money-parity#3: a Rate-1-0 receipt (amountLocal 0) still prices at its exchangeRate', () => {
  const { sandbox, state } = load();
  state.receipts = [{ id: 'bank-1', status: 'Paid', isPaid: true, amountUSD: 100, amountLocal: 0, exchangeRate: 9.6 }];
  const snapshot = sandbox.buildAdProfitabilitySnapshot(
    [{ id: 'lot', purchaseDate: '2026-01-05', amountUSD: 1000, rateLYD: 9 }],
    [{ id: 'ad-bank', status: 'Stopped', stoppedAt: '2026-01-20T10:00:00Z', spentUSD: 100, paymentStatus: 'paid', isPaid: true,
       amountUSD: 100, amountLocal: 970, exchangeRate: 9.7, receiptAllocations: [{ receiptId: 'bank-1', amountUSD: 100 }] }]
  );
  near(snapshot.rowsByAdId.get('ad-bank').saleRateLYD, 9.6, 'sale rate');
});

check('src-main-58#5: paid spend without a sale rate stays out of Known gross profit, as the panel says', () => {
  const { sandbox, state } = load();
  state.receipts = [];
  const snapshot = sandbox.buildAdProfitabilitySnapshot(
    [{ id: 'lot', purchaseDate: '2026-01-01', amountUSD: 1000, rateLYD: 9 }],
    [
      { id: 'priced', status: 'Stopped', stoppedAt: '2026-01-10T10:00:00Z', spentUSD: 100, isPaid: true, paymentStatus: 'paid', amountUSD: 100, amountLocal: 970, exchangeRate: 9.7 },
      { id: 'legacy', status: 'Stopped', stoppedAt: '2026-01-11T10:00:00Z', spentUSD: 200, isPaid: true, paymentStatus: 'paid', amountUSD: 200 }
    ]
  );
  const legacy = snapshot.rowsByAdId.get('legacy');
  near(legacy.costLYD, 1800, 'the legacy dollars still leave the FIFO lots');
  near(snapshot.inventoryUSD, 700, 'inventory after both ads');
  near(legacy.knownProfitLYD, 0, 'legacy row profit');
  near(snapshot.missingSaleRateUSD, 200, 'listed as missing sale rate');
  near(snapshot.knownGrossProfitLYD, 70, 'known gross profit');
  near(snapshot.paidCostLYD, 900, 'Facebook cost matches the priced revenue');
  near(snapshot.paidCoveredUSD, 100, 'priced paid spend');
  near(snapshot.paidRevenueLYD - snapshot.paidCostLYD, snapshot.knownGrossProfitLYD, 'revenue minus dollar cost adds up');
});

check('src-main-58#6: a written-off loss is explained when it is the only item, without the "stay out of profit" line', () => {
  const { sandbox, state } = load();
  state.receipts = [];
  const snapshot = sandbox.buildAdProfitabilitySnapshot(
    [{ id: 'lot-w', purchaseDate: '2026-01-05', amountUSD: 1000, rateLYD: 9 }],
    [
      { id: 'lost-ad', status: 'Stopped', stoppedAt: '2026-01-20T10:00:00Z', spentUSD: 300, paymentStatus: 'wont_pay', amountUSD: 300, amountLocal: 2910 },
      { id: 'paid-ad', status: 'Stopped', stoppedAt: '2026-01-21T10:00:00Z', spentUSD: 100, paymentStatus: 'paid', isPaid: true, amountUSD: 100, amountLocal: 970, exchangeRate: 9.7 }
    ]
  );
  assert(snapshot.writtenOffSpendUSD === 300 && snapshot.unpaidSpendUSD === 0 && snapshot.unpricedSpendUSD === 0 && snapshot.missingSaleRateUSD === 0, 'fixture: written-off is the only item');
  for (const isAr of [false, true]) {
    const html = String(sandbox.renderProfitabilityPanel(snapshot, isAr));
    const writtenOff = isAr ? 'إنفاق مشطوب' : 'written-off spend';
    const stayOut = isAr ? 'مستبعدة من الربح' : 'stay out of profit';
    assert(html.includes(writtenOff), `${isAr ? 'Arabic' : 'English'} panel never mentions written-off spend`);
    assert(!html.includes(stayOut), `${isAr ? 'Arabic' : 'English'} panel says a counted loss stays out of profit`);
  }
  // With an excluded item listed, the closing sentence is still there.
  const withUnpaid = { ...snapshot, unpaidSpendUSD: 10 };
  assert(String(sandbox.renderProfitabilityPanel(withUnpaid, false)).includes('stay out of profit'), 'the exclusion sentence vanished for unpaid spend');
});

function breakdownEnv(analyticsPermissions) {
  const env = load();
  const { sandbox, state } = env;
  state.currentUser = { id: 'u-mgr', name: 'Manager', role: 'Employee', permissions: { analytics: analyticsPermissions } };
  state.users = [state.currentUser];
  const nodes = [];
  sandbox.document.createElement = () => ({ style: {}, innerHTML: '', remove() { const i = nodes.indexOf(this); if (i >= 0) nodes.splice(i, 1); }, focus() {} });
  sandbox.document.body.appendChild = node => { nodes.push(node); return node; };
  sandbox.document.getElementById = id => nodes.find(node => node.id === id) || null;
  const today = new Date();
  today.setHours(10, 0, 0, 0);
  const yesterday = new Date(today.getTime() - 24 * 3600 * 1000);
  state.receipts = [
    { id: 'r-col', receiptDate: today.toISOString(), amountUSD: 1234, amountLocal: 12340, status: 'Paid', isPaid: true, collected: true },
    { id: 'r-out', receiptDate: yesterday.toISOString(), amountUSD: 4321, amountLocal: 43210, status: 'Paid', isPaid: true, collected: false }
  ];
  return { ...env, nodes };
}

check('src-main-58#1: viewFinancials without viewSensitive opens Collection Status with counts only, no amounts', () => {
  const { sandbox, nodes } = breakdownEnv(['view', 'export', 'viewFinancials']);
  assert(sandbox.can('analytics', 'viewFinancials') && !sandbox.can('analytics', 'viewSensitive'), 'fixture: Manager-template analytics rights');
  sandbox.openAnalyticsBreakdown('collection-status');
  const dialog = nodes.find(node => node.id === 'analytics-breakdown-dialog');
  assert(dialog, 'the dialog did not open');
  const html = String(dialog.innerHTML);
  assert(!/1,234|4,321/.test(html), 'collected/outstanding amounts leaked into the dialog');
  assert(!html.includes('>Collected<') && !html.includes('>Outstanding<'), 'Collected/Outstanding money columns are still drawn');
  assert(html.includes('Records') && html.includes('View outstanding receipts'), 'counts and the outstanding-receipts button should stay');
});

check('src-main-58#1: with viewSensitive the same dialog still shows the amounts', () => {
  const { sandbox, nodes } = breakdownEnv(['view', 'export', 'viewFinancials', 'viewSensitive']);
  sandbox.openAnalyticsBreakdown('collection-status');
  const html = String(nodes.find(node => node.id === 'analytics-breakdown-dialog')?.innerHTML || '');
  assert(html.includes('1,234') && html.includes('4,321') && html.includes('Outstanding'), 'amounts missing for a viewSensitive user');
});

check('src-main-58#4: "View outstanding receipts" clears stale filters and lists every not-collected receipt', () => {
  const { sandbox, state } = load();
  let navigated = '';
  sandbox.navigateTo = view => { navigated = view; };
  state.receiptStatusFilter = 'unpaid';
  state.receiptPaymentFilter = 'cash';
  state.receiptDateFilter = 'today';
  state.receiptDebtFilter = 'any-debt';
  state.receiptSearch = 'old search';
  state.receiptCustomerFilter = 'c-stale';
  state.receiptRecordFilter = 'r-stale';
  sandbox.openOutstandingReceiptsFromAnalytics();
  assert(navigated === 'receipts', 'did not open Receipts');
  assert(state.receiptCollectedFilter === 'not-collected', 'collected filter not set');
  for (const [key, expected] of [['receiptStatusFilter', 'all'], ['receiptPaymentFilter', 'all'], ['receiptDateFilter', 'all'], ['receiptDebtFilter', 'all']]) {
    assert(state[key] === expected, `${key} kept the stale value ${JSON.stringify(state[key])}`);
  }
  assert(!state.receiptSearch && !state.receiptCustomerFilter && !state.receiptRecordFilter, 'search/customer/record filters kept');
});

if (failed) {
  console.error(`\nanalytics-profit: ${failed} check(s) failed`);
  process.exit(1);
}
console.log('\nanalytics-profit: all checks passed');
