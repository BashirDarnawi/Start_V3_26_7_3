#!/usr/bin/env node
// Control Center (owner dashboard) regressions, group f14b-control-center:
//  - src-main-58#2: "N ads need setup" counted ads its "Open ads" button never lists.
//  - src-main-58#3: "Open receipts" / "Open ads" / the Meta "Review" lines kept an earlier search,
//    customer, receipt link or date filter, so the list was not the one counted.
//  - src-main-58#7: controlCenterLyd drew a negative amount with the minus on the wrong side in Arabic.
// Loads the authoritative src/ fragments (main manifest, then the admin-tools lazy files), never a bundle.
const fs = require('fs');
const path = require('path');
const loadBrowserSource = require('../helpers/load-browser-source.js');

const root = path.resolve(__dirname, '../..');
let failed = 0;
function check(name, ok, detail = '') {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${!ok && detail ? ` -- ${detail}` : ''}`);
  if (!ok) failed += 1;
}

function fixture() {
  const f = loadBrowserSource();
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'src/manifest.json'), 'utf8'));
  for (const file of manifest.lazy['admin-tools.js']) f.run(fs.readFileSync(path.join(root, 'src', file), 'utf8'));
  f.run("_controlCenter.loadedAt = Date.now(); _controlCenter.userId = 'admin';");
  f.sandbox.loadControlCenterStatus = async () => {};
  // The fake DOM has no innerHTML escaping; the screens' renderers need a real one.
  f.run("Security.escapeHtml = s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\"/g, '&quot;')");
  f.sandbox.getCurrentProfitabilitySnapshot = () => ({ unpricedSpendUSD: 0, knownGrossProfitLYD: 0 });
  f.sandbox.navigateTo = view => { f.state.currentView = view; };
  const day = 86400000, iso = ms => new Date(Date.now() + ms).toISOString();
  f.state.customers = [{ id: 'c1', name: 'One' }, { id: 'c2', name: 'Two' }];
  f.state.receipts = [
    { id: 'r1', customerId: 'c1', status: 'Not Paid', isPaid: false, amountUSD: 10, amountLocal: 50, exchangeRate: 5, createdAt: iso(-5 * day), deliveryStatus: 'Office' },
    { id: 'r2', customerId: 'c1', status: 'Not Paid', isPaid: false, amountUSD: 20, amountLocal: 100, exchangeRate: 5, createdAt: iso(-4 * day), deliveryStatus: 'Office' },
    { id: 'r3', customerId: 'c2', status: 'Not Paid', isPaid: false, amountUSD: 30, amountLocal: 150, exchangeRate: 5, createdAt: iso(-3 * day), deliveryStatus: 'Office' },
    { id: 'r4', customerId: 'c2', status: 'Paid', isPaid: true, amountUSD: 40, amountLocal: 200, exchangeRate: 5, createdAt: iso(-2 * day), collectionDate: iso(-2 * day), deliveryStatus: 'Office' }
  ];
  f.state.ads = [
    // Stored shapes the Ads screen treats as complete: a legacy ad that only carries isPaid, an ad with no customer, a $0 ad.
    { id: 'a_legacy', customerId: 'c1', amountUSD: 20, isPaid: true, status: 'Completed', startDate: iso(-30 * day), endDate: iso(-20 * day), reconciled: true },
    { id: 'a_nocust', amountUSD: 15, paymentStatus: 'Paid', status: 'Active', startDate: iso(0), endDate: iso(5 * day) },
    { id: 'a_zero', customerId: 'c2', amountUSD: 0, paymentStatus: 'Paid', status: 'Active', startDate: iso(0), endDate: iso(5 * day), receiptIds: ['r4'] },
    // The one ad the Ads screen's "Needs setup" lists: a Meta import staff have not completed.
    { id: 'a_draft', pageId: 'p1', paymentStatus: 'pending_setup', isPaid: false, metaImportState: 'needs_completion', status: 'Active', startDate: iso(0), endDate: iso(5 * day) },
    { id: 'a_fail', customerId: 'c2', amountUSD: 25, paymentStatus: 'Paid', status: 'Active', startDate: iso(0), endDate: iso(5 * day), metaSyncErrorCode: 'token_expired' }
  ];
  return f;
}

function lines(f) {
  const groups = f.sandbox.getControlCenterAttention(f.sandbox.getControlCenterToday(), null);
  return Object.fromEntries(groups.flatMap(group => group.lines).map(line => [line.id, line]));
}
const receiptsListed = f => Number((String(f.run('renderReceiptsView()')).match(/id="receipts-count"[^>]*>(\d+)/) || [])[1]);
const adsListed = f => f.run('getFilteredAds()').map(ad => ad.id);

// ---- src-main-58#2: the "ads need setup" count is the length of the list "Open ads" opens.
{
  const f = fixture();
  const line = lines(f)['ads-setup'];
  const count = line ? line.count : 0;
  f.state.currentView = 'control-center';
  f.run(line ? line.open : "controlCenterOpenAds('setup')");
  const listed = adsListed(f);
  check('#2 "ads need setup" counts only what "Open ads" lists', count === listed.length, `line says ${count}, list shows ${listed.length} [${listed.join(',')}]`);
  check('#2 the list is the Meta draft', listed.length === 1 && listed[0] === 'a_draft', JSON.stringify(listed));
  check('#2 the Ads screen "Needs setup" filter is what opens', f.state.currentView === 'ads' && f.state.adFilters.payment === 'pending_setup');
  // A legacy isPaid-only ad still reads as paid (it is not rewritten to satisfy the dashboard).
  check('#2 a legacy isPaid-only ad still reads as paid', f.sandbox.getAdPaymentState(f.state.ads[0]) === 'paid' && !('paymentStatus' in f.state.ads[0]));
  // Nothing needs setup: no line.
  const g = fixture();
  g.state.ads = g.state.ads.filter(ad => ad.id !== 'a_draft');
  check('#2 without a Meta draft there is no "ads need setup" line', !lines(g)['ads-setup'], JSON.stringify(lines(g)['ads-setup'] && lines(g)['ads-setup'].count));
}

// ---- src-main-58#3: "Open receipts" drops every earlier search/filter, so the list is as long as the count.
{
  const f = fixture();
  const count = lines(f)['receipts-unpaid'].count;
  // Left over from earlier work: a customer's receipts, one exact receipt, a search and the dropdowns.
  Object.assign(f.state, { receiptCustomerFilter: 'c2', receiptRecordFilter: 'r3', receiptSearch: 'left over', receiptDateFilter: 'today',
    receiptDebtFilter: 'any-debt', receiptCollectedFilter: 'not-collected', receiptPaymentFilter: 'LYD' });
  f.state.currentView = 'control-center';
  f.run(lines(f)['receipts-unpaid'].open);
  check('#3 "Open receipts" opens Receipts', f.state.currentView === 'receipts');
  check('#3 the customer and receipt links are dropped (the address carries no ?customer= / ?receipt=)',
    !f.state.receiptCustomerFilter && !f.state.receiptRecordFilter && JSON.stringify(f.sandbox.viewUrlParamsFor('receipts')) === '{"customer":null,"receipt":null}',
    JSON.stringify({ customer: f.state.receiptCustomerFilter, receipt: f.state.receiptRecordFilter }));
  check('#3 the search and the date/debt/collected/payment dropdowns are dropped',
    f.state.receiptSearch === '' && f.state.receiptDateFilter === 'all' && f.state.receiptDebtFilter === 'all' && f.state.receiptCollectedFilter === 'all' && f.state.receiptPaymentFilter === 'all',
    JSON.stringify({ s: f.state.receiptSearch, d: f.state.receiptDateFilter, debt: f.state.receiptDebtFilter, c: f.state.receiptCollectedFilter, p: f.state.receiptPaymentFilter }));
  const listed = receiptsListed(f);
  check('#3 the Receipts list is as long as "receipts are unpaid" said', listed === count, `line says ${count}, list shows ${listed}`);
}

// ---- src-main-58#3: "Open ads" and the Meta "Review" lines drop an earlier Ads search and receipt link.
{
  const f = fixture();
  const all = lines(f);
  const count = all['ads-setup'] ? all['ads-setup'].count : 0;
  f.state.adSearch = 'left over'; f.state.adReceiptFilter = 'r4';
  f.run(all['ads-setup'] ? all['ads-setup'].open : "controlCenterOpenAds('setup')");
  check('#3 "Open ads" drops the earlier search and receipt link', f.state.adSearch === '' && f.state.adReceiptFilter === '' && JSON.stringify(f.sandbox.viewUrlParamsFor('ads')) === '{"receipt":null}',
    JSON.stringify({ search: f.state.adSearch, receipt: f.state.adReceiptFilter }));
  check('#3 the "ads need setup" list is as long as the count', adsListed(f).length === count && count === 1, `count ${count}, list ${adsListed(f).length}`);

  for (const id of ['meta-retry']) {
    const line = all[id];
    f.state.adSearch = 'left over'; f.state.adReceiptFilter = 'r4'; f.state.adFilters = { status: 'Stopped', payment: 'paid', page: 'p9' };
    f.state.currentView = 'control-center';
    f.run(line.open);
    const listed = adsListed(f);
    check(`#3 the "${id}" Review line opens every ad (no earlier search, receipt link or dropdown)`,
      f.state.currentView === 'ads' && f.state.adSearch === '' && f.state.adReceiptFilter === '' && f.state.adFilters.status === 'all' && f.state.adFilters.payment === 'all' && f.state.adFilters.page === 'all' && listed.includes('a_fail'),
      JSON.stringify({ open: line.open, search: f.state.adSearch, receipt: f.state.adReceiptFilter, filters: f.state.adFilters, listed }));
  }
  // The duplicate-link line uses the same button (its fixture needs two ads on one Meta ad).
  const d = fixture();
  d.state.ads.push({ id: 'a_dup', customerId: 'c2', amountUSD: 20, paymentStatus: 'Paid', status: 'Active', metaSyncErrorCode: 'duplicate_link' });
  const dup = lines(d)['meta-duplicates'];
  d.state.adSearch = 'left over'; d.state.adReceiptFilter = 'r4';
  d.run(dup.open);
  check('#3 the "meta-duplicates" Review line drops the earlier search and receipt link', d.state.adSearch === '' && d.state.adReceiptFilter === '' && adsListed(d).includes('a_dup'), dup.open);

  // The month check's "ads still running" line opens the same clean list.
  const open = f.run('CONTROL_CENTER_BLOCKER_OPEN.ads_still_running[0]');
  f.state.adSearch = 'left over'; f.state.adReceiptFilter = 'r4'; f.state.adFilters = { status: 'Stopped', payment: 'paid', page: 'p9' };
  f.run(open);
  check('#3 the month check "ads still running" opens every ad', f.state.adSearch === '' && f.state.adReceiptFilter === '' && f.state.adFilters.status === 'all' && f.state.currentView === 'ads', open);
}

// ---- src-main-58#7: a negative LYD amount keeps its minus before the digits in Arabic.
{
  const f = fixture();
  const R = '⁧', L = '⁦', E = '⁩';
  f.state.language = 'ar';
  const negative = f.run('controlCenterLyd(-1730)');
  check('#7 Arabic negative LYD: the signed number is its own left-to-right piece', negative === `${R}${L}-1,730.00${E} د.ل${E}`, JSON.stringify(negative));
  check('#7 Arabic negative LYD matches fmtLyd and analyticsLyd', negative === f.run('analyticsLyd(-1730)') && negative === f.run('fmtLyd(-1730)'),
    JSON.stringify([negative, f.run('analyticsLyd(-1730)'), f.run('fmtLyd(-1730)')]));
  check('#7 Arabic positive LYD is unchanged', f.run('controlCenterLyd(2240)') === `${R}2,240.00 د.ل${E}`, JSON.stringify(f.run('controlCenterLyd(2240)')));
  f.state.language = 'en';
  check('#7 English is unchanged', f.run('controlCenterLyd(-1730)') === '-1,730.00 LYD' && f.run('controlCenterLyd(2240)') === '2,240.00 LYD');
}

console.log(failed ? `\n${failed} check(s) failed` : '\nall checks passed');
process.exit(failed ? 1 : 0);
