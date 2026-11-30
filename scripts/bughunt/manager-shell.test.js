// Bug hunt w08 (manager shell): regression checks against the authoritative src/ fragments, never the
// generated bundles. Node built-ins only; prints every check and exits 1 when any fails.
//   src-main-59#1  Collect a debt: with the Overdue chip on, the card paired the all-debtors total with the
//                  filtered customer count ("3,000 LYD · 1 customer").
//   src-main-59#2  More tiles: "N active" missed status-less (old) ads the Ads screen counts as Active, and
//                  "N pending" missed old unpaid delivery jobs with no deliveryStatus the Deliveries screen counts.
'use strict';
const assert = require('node:assert/strict');
const loadBrowserSource = require('../helpers/load-browser-source.js');

let failures = 0;
function check(name, fn) {
  try {
    fn();
    console.log(`  PASS  ${name}`);
  } catch (error) {
    failures += 1;
    console.log(`  FAIL  ${name}\n        ${String((error && error.message) || error).split('\n').join('\n        ')}`);
  }
}

// ---- Collect a debt header ----
function collectFixture(language) {
  const f = loadBrowserSource();
  f.state.language = language;
  // The stub DOM has no innerHTML, which Security.escapeHtml reads back.
  f.run("Security.escapeHtml = s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\"/g, '&quot;')");
  f.run('shellCanCollect = () => true; can = () => false;');
  // Three debtors: one overdue owing 500 LYD, two recent owing 1,000 and 1,500 LYD.
  f.sandbox.__rows = [
    { customer: { id: 'c1', name: 'Old Debtor' }, unpaid: [], oldest: 1, ageDays: 40, dueLyd: 500, dueUsd: 100, overdue: true, number: '' },
    { customer: { id: 'c2', name: 'Recent A' }, unpaid: [], oldest: 2, ageDays: 3, dueLyd: 1000, dueUsd: 200, overdue: false, number: '' },
    { customer: { id: 'c3', name: 'Recent B' }, unpaid: [], oldest: 3, ageDays: 5, dueLyd: 1500, dueUsd: 300, overdue: false, number: '' }
  ];
  f.run('shellDebtorRows = () => __rows.map(r => ({ ...r }));');
  return f;
}

check('Collect a debt: the Overdue chip keeps the card count on every debtor, matching its total (en)', () => {
  const f = collectFixture('en');
  f.run("_collectFilter = 'overdue';");
  const html = f.run('renderCollectView()');
  assert.match(html, /3 customers · 1 overdue/);
  assert.doesNotMatch(html, /1 customer · 1 overdue/);
  // The list below still follows the chip: only the overdue debtor is listed.
  assert.match(html, /openDebtorCollection\('c1'\)/);
  assert.doesNotMatch(html, /openDebtorCollection\('c2'\)/);
});

check('Collect a debt: the Overdue chip keeps the card count on every debtor (ar)', () => {
  const f = collectFixture('ar');
  f.run("_collectFilter = 'overdue';");
  const html = f.run('renderCollectView()');
  assert.match(html, /3 عملاء · 1 متأخر/);
  assert.doesNotMatch(html, /عميل واحد · 1 متأخر/);
});

check('Collect a debt: the All chip still reads 3 customers · 1 overdue', () => {
  const f = collectFixture('en');
  f.run("_collectFilter = 'all';");
  const html = f.run('renderCollectView()');
  assert.match(html, /3 customers · 1 overdue/);
});

// ---- More tiles ----
function moreFixture() {
  const f = loadBrowserSource();
  f.state.language = 'en';
  f.state.ads = [
    { id: 'a1', customerId: 'c1', amountUSD: 10 },                       // old ad: no status field
    { id: 'a2', customerId: 'c1', amountUSD: 10, status: 'Active' },
    { id: 'a3', customerId: 'c1', amountUSD: 10, status: 'Completed' }
  ];
  f.state.receipts = [
    // old unpaid delivery job: no deliveryStatus
    { id: 'r1', recordType: 'receipt', customerId: 'c1', status: 'Not Paid', statusDetail: { notPaidCollection: 'delivery' } },
    { id: 'r2', recordType: 'receipt', customerId: 'c1', status: 'Not Paid', deliveryStatus: 'In Progress', statusDetail: { notPaidCollection: 'delivery' } },
    { id: 'r3', recordType: 'receipt', customerId: 'c1', status: 'Paid', deliveryStatus: 'Delivered' },
    { id: 'r4', recordType: 'receipt', customerId: 'c1', status: 'Not Paid', statusDetail: { notPaidCollection: 'office' } },
    { id: 'r5', recordType: 'receipt', customerId: 'c1', status: 'Paid', deliveryStatus: 'Office' }
  ];
  return f;
}
const tileSub = (f, id) => (f.run('shellMoreTiles()').find(t => t.id === id) || {}).sub;

check('More tiles: an ad with no status counts as active, as on the Ads screen', () => {
  const f = moreFixture();
  const screenActive = f.state.ads.filter(ad => String(ad.status || 'Active') === 'Active').length;
  assert.equal(screenActive, 2);
  assert.equal(tileSub(f, 'ads'), '2 active');
});

check('More tiles: an old unpaid delivery job with no deliveryStatus counts as pending, as on the Deliveries screen', () => {
  const f = moreFixture();
  const stats = f.run('getDeliveryStats(getDeliveryRows())');
  assert.equal(stats.pendingDelivery + stats.inProgress, 2);
  assert.equal(tileSub(f, 'deliveries'), '2 pending');
});

check('More tiles: stored records are left exactly as they were (no status filled in)', () => {
  const f = moreFixture();
  f.run('shellMoreTiles()');
  assert.equal(f.state.ads[0].status, undefined);
  assert.equal(f.state.receipts[0].deliveryStatus, undefined);
});

if (failures) {
  console.log(`\n${failures} check(s) failed`);
  process.exit(1);
}
console.log('\nAll manager-shell checks passed');
