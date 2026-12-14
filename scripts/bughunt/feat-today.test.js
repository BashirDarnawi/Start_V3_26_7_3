#!/usr/bin/env node
// Daily summary (view `today`, src/12f-today.js), 2026-12-10. One calendar day on one screen:
//  1. money that came in: the Home card's "Collected this month" rule for one day. THE test of this
//     file: over a month of receipts, the day totals of every day add up to shellMonthCollected();
//  2. receipts written that day by state, and "new debt" as the receipt card prices it;
//  3. ads started / ended, and what waits for reconciliation now;
//  4. deliveries delivered / canceled, what is open and stuck now, money only with deliveries.viewStats;
//  5. the wallet's rows of the day (Admin);
//  6. Print and the money list as a file.
// Each section only for a person who may see it; the screen never writes.
// Loads the authoritative src/ fragments (main manifest, then the two lazy files), never a bundle.
const fs = require('fs');
const path = require('path');
const loadBrowserSource = require('../helpers/load-browser-source.js');

const root = path.resolve(__dirname, '../..');
const src = file => fs.readFileSync(path.join(root, 'src', file), 'utf8');
let failed = 0;
function check(name, ok, detail = '') {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${!ok && detail ? ` -- ${detail}` : ''}`);
  if (!ok) failed += 1;
}
const near = (a, b) => Math.abs(a - b) < 1e-6;
const pad = n => String(n).padStart(2, '0');

const ADMIN = { id: 'admin', name: 'Owner', role: 'Admin', permissions: {} };
const DRIVER = { id: 'drv1', name: 'Driver One', role: 'Delivery', permissions: { deliveries: ['viewOwn'], receipts: ['viewOwn'] } };
const DRIVER2 = { id: 'drv2', name: 'Driver Two', role: 'Delivery', permissions: { deliveries: ['viewOwn'] } };
const employee = (permissions, id = 'emp1') => ({ id, name: 'Sara', role: 'Employee', permissions });

function fixture() {
  const f = loadBrowserSource();
  f.run(src('12e-tracking-core.js'));
  f.run(src('12f-today.js'));
  // The app escapes through a DOM node; the sandbox has none.
  f.run("Security.escapeHtml = s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\"/g, '&quot;').replace(/'/g, '&#39;')");
  f.notes = [];
  f.sandbox.showNotification = (title, body, kind) => { f.notes.push({ title, body, kind }); };
  f.renders = 0;
  f.sandbox.render = () => { f.renders += 1; };
  f.files = [];
  f.sandbox.downloadFile = (content, name, type) => { f.files.push({ content, name, type }); return true; };
  f.went = [];
  f.sandbox.navigateTo = view => { f.went.push(view); };
  f.state.currentView = 'today';
  f.state.customers = [
    { id: 'c1', name: 'Mona Trading', createdBy: 'admin' },
    { id: 'c2', name: 'Salem <b>Shop</b>', createdBy: 'admin' },
    { id: 'c3', name: '=HYPERLINK("x")', createdBy: 'emp1' }
  ];
  f.state.pages = [{ id: 'p1', name: 'Mona Page', customerId: 'c1' }];
  f.state.walletTransactions = [];
  f.as = user => { f.state.currentUser = user; f.state.users = [ADMIN, DRIVER, DRIVER2, ...(user.id === 'admin' || user.id === 'drv1' || user.id === 'drv2' ? [] : [user])]; };
  f.as(ADMIN);
  f.today = f.sandbox.getTodayDateString();
  f.shift = days => f.sandbox.trackingShiftDay(f.today, days);
  f.draw = () => String(f.sandbox.renderTodayView());
  f.show = day => { f.run(`_today.day = ${JSON.stringify(day === f.today ? '' : day)}`); return f.draw(); };
  return f;
}
// A moment on a local calendar day, as the server stores it.
const at = (dayKey, hour = 12, minute = 0) => { const [y, m, d] = dayKey.split('-').map(Number); return new Date(y, m - 1, d, hour, minute).toISOString(); };
const section = (html, id) => { const start = html.indexOf(`data-today-section="${id}"`); if (start < 0) return ''; const end = html.indexOf('</section>', start); return html.slice(start, end); };
const paid = (id, day, lyd, usd, extra = {}) => ({ id, customerId: 'c1', status: 'Paid', isPaid: true, amountLocal: lyd, amountUSD: usd, exchangeRate: 5, createdAt: at(day), finalReceiptNo: `S${id.replace(/\D/g, '') || 1}`, paymentMethod: 'Cash (LYD)', createdBy: 'admin', ...extra });
const unpaid = (id, day, lyd, usd, extra = {}) => ({ id, customerId: 'c2', status: 'Not Paid', isPaid: false, amountLocal: lyd, amountUSD: usd, exchangeRate: 5, createdAt: at(day), tempReceiptNo: `T${id.replace(/\D/g, '') || 1}`, createdBy: 'admin', ...extra });

// A month of receipts: every kind the Home card's rule tells apart, on several days.
function monthReceipts(firstPlainDay) {
  const now = new Date();
  const y = now.getFullYear(), m = now.getMonth();
  const dayKey = d => `${y}-${pad(m + 1)}-${pad(d)}`;
  const last = new Date(y, m + 1, 0).getDate();
  const before = new Date(y, m, 0);
  const beforeKey = `${before.getFullYear()}-${pad(before.getMonth() + 1)}-${pad(before.getDate())}`;
  const rows = [
    // counted
    paid('r1', dayKey(1), 1000, 200, { createdAt: at(dayKey(1), 0, 30) }),                 // just after midnight on the 1st (the day before in UTC, east of it)
    paid('r2', dayKey(2), 510.5, 100.1),
    paid('r3', dayKey(2), 250, 50, { payments: [{ method: 'Cash (LYD)', amount: 100 }, { method: 'Bank Transfer', amount: 150 }], paymentMethod: 'Split Payment' }),
    { id: 'r4', customerId: 'c1', status: 'Paid', amountLocal: 300, startDate: dayKey(5) },                                  // old: a plain day, no createdAt, no dollars
    { id: 'r5', customer: 'c2', isPaid: true, amountUSD: 40, exchangeRate: 6, createdAt: at(dayKey(5), 9) },                 // old: no status word, no dinars (40 x 6)
    { id: 'r6', customerId: 'c1', isPaid: true, createdAt: at(dayKey(7), 9) },                                               // old: no amount at all
    { id: 'r7', customerId: 'c1', status: 'paid', amountLocal: '125.25', amountUSD: '25.05', createdAt: at(dayKey(7), 15) }, // old spelling, amounts as text
    unpaid('r8', dayKey(3), 350, 70, { deliveredAt: at(dayKey(9), 18), paymentResult: 'UNDERPAID', deliveryStatus: 'Delivered', debtAmountUSD: 100 }),  // a driver's part payment
    paid('r9', beforeKey, 800, 160, { isPaid: true, deliveredAt: at(dayKey(3), 11), deliveryStatus: 'Delivered' }),          // written last month, money came on the 3rd
    paid('r10', dayKey(last), 90, 18, { createdAt: at(dayKey(last), 23, 30) }),                                              // the last evening of the month
    paid('r11', dayKey(10), 60, 12, { collectionDate: dayKey(12) }),                                                         // written on the 10th, collected on the 12th (a plain day): money of the 12th
    paid('r12', dayKey(14), 45, 9, { createdAt: `${dayKey(14)}T00:00:00.000Z` }),                                            // a day written as midnight UTC
    // not counted
    unpaid('r20', dayKey(2), 700, 140),
    { id: 'r21', customerId: 'c1', status: 'Pending', amountLocal: 80, amountUSD: 16, createdAt: at(dayKey(2)) },            // old spelling of not paid
    paid('r22', dayKey(4), 400, 80, { receiptType: 'TRANSFER_IN' }),
    paid('r23', dayKey(4), 900, 180, { receiptType: 'CARRIED_BALANCE' }),
    paid('r24', dayKey(6), 500, 100, { status: 'Canceled' }),
    paid('r25', dayKey(6), 500, 100, { status: 'Cancelled' }),
    paid('r26', dayKey(6), 500, 100, { status: 'Lost' }),
    paid('r27', dayKey(6), 500, 100, { status: 'Destroyed' }),
    paid('r28', dayKey(8), 500, 100, { _deleted: true }),
    paid('r29', beforeKey, 640, 128, { createdAt: at(beforeKey, 23, 30) }),                                                  // the last evening of the month before
    paid('r30', dayKey(11), 77, 15.4, { collectedAt: at(beforeKey, 10) }),                                                   // reconciled earlier than written: the money is older
    paid('r31', dayKey(11), 33, 6.6, { createdAt: 'not a date' }),
    { id: 'r32', customerId: 'c1', amountLocal: 10, amountUSD: 2, createdAt: at(dayKey(11)) }                                // no status and no isPaid: unknown
  ];
  if (firstPlainDay) rows.push({ id: 'r13', customerId: 'c2', status: 'Paid', amountLocal: 210, amountUSD: 42, startDate: dayKey(1) });  // a plain day on the 1st
  return { rows, dayKey, last };
}

(async () => {
  // ---- 1. REQUIRED: the days of the month add up to the Home card's month ---------------------
  // Africa/Tripoli is the office; the others check that the day boundary is the device's own.
  // West of UTC the Home card reads a PLAIN day on the 1st ("2026-12-01", no time) as the evening
  // before, i.e. the month before, while every screen writes that date as the 1st: that one row is
  // left out there (see the notes of the feature).
  for (const zone of ['Africa/Tripoli', 'UTC', 'Asia/Dubai', 'Pacific/Auckland', 'America/New_York']) {
    process.env.TZ = zone;
    const f = fixture();
    const east = new Date().getTimezoneOffset() <= 0;
    const { rows, dayKey, last } = monthReceipts(east);
    f.state.receipts = rows;
    const visible = f.sandbox.getReceiptsVisibleToCurrentUser();
    const month = f.sandbox.shellMonthCollected(visible);
    let lyd = 0, usd = 0, count = 0;
    const perDay = {};
    for (let d = 1; d <= last; d += 1) {
      const one = f.sandbox.todayMoneyIn(dayKey(d));
      lyd += one.lyd; usd += one.usd; count += one.rows.length;
      if (one.rows.length) perDay[d] = one.rows.map(r => r.id).join('+');
    }
    const expectedLyd = 1000 + 510.5 + 250 + 300 + 240 + 0 + 125.25 + 350 + 800 + 90 + 60 + 45 + (east ? 210 : 0);
    const expectedUsd = 200 + 100.1 + 50 + 0 + 40 + 0 + 25.05 + 70 + 160 + 18 + 12 + 9 + (east ? 42 : 0);
    check(`[${zone}] the days of the month add up to "Collected this month" in dinars`, near(lyd, month.collectedLyd), `${lyd} vs ${month.collectedLyd}`);
    check(`[${zone}] and in dollars`, near(usd, month.collectedUsd), `${usd} vs ${month.collectedUsd}`);
    check(`[${zone}] the sums are the fixture's own (nothing counted twice, nothing dropped)`, near(lyd, expectedLyd) && near(usd, expectedUsd) && count === (east ? 13 : 12), `${lyd}/${expectedLyd} ${usd}/${expectedUsd} ${count} ${JSON.stringify(perDay)}`);
    check(`[${zone}] each receipt sits on the day its money came`,
      perDay[2] === 'r2+r3' && perDay[3] === 'r9' && perDay[5] === 'r4+r5' && perDay[7] === 'r6+r7' && perDay[9] === 'r8' && perDay[12] === 'r11' && perDay[14] === 'r12' && perDay[last] === 'r10' && String(perDay[1] || '').split('+').includes('r1'), JSON.stringify(perDay));
    check(`[${zone}] with no explicit list the screen reads the receipts this person may see`, near(f.sandbox.todayMoneyIn(dayKey(2)).lyd, 760.5));
    check(`[${zone}] no day gives nothing (never every undated receipt)`, f.sandbox.todayMoneyIn('').rows.length === 0);
  }
  process.env.TZ = 'Africa/Tripoli';

  // ---- 2. section 1 on the screen ---------------------------------------------------------------
  {
    const f = fixture();
    const day = f.shift(-2);
    f.state.receipts = [
      paid('r1', day, 1000, 200, { createdAt: at(day, 9) }),
      paid('r2', day, 250, 50, { createdAt: at(day, 10), customerId: 'c2', payments: [{ method: 'Cash (LYD)' }, { method: 'Bank Transfer' }], paymentMethod: 'Split Payment' }),
      unpaid('r3', f.shift(-5), 350, 70, { deliveredAt: at(day, 18), paymentResult: 'UNDERPAID', deliveryStatus: 'Delivered' }),
      { id: 'r4', customerId: 'c1', isPaid: true, createdAt: at(day, 20) },
      { id: 'r"5', customerId: 'gone', customerName: 'Walk-in', status: 'Paid', amountLocal: 40, createdAt: at(day, 21), serialNumber: 'S5' },
      unpaid('r6', day, 700, 140),
      paid('r7', day, 400, 80, { receiptType: 'TRANSFER_IN' }),
      paid('r8', day, 900, 180, { receiptType: 'CARRIED_BALANCE' }),
      paid('r9', f.shift(-1), 5000, 1000)
    ];
    const before = JSON.stringify([f.state.receipts, f.state.ads, f.state.customers]);
    const html = f.show(day);
    const money = section(html, 'money');
    const sum = f.sandbox.todayMoneyIn(day);
    check('the day totals are on the screen, dinars and dollars side by side', near(sum.lyd, 1640) && near(sum.usd, 320) && money.includes('1,640.00 LYD') && money.includes('$320.00'), money.slice(0, 600));
    check('they are written by the app\'s money writers', money.includes(f.sandbox.shellLyd(sum.lyd)) && money.includes(f.sandbox.shellUsd(sum.usd)));
    const rowOf = id => { const start = money.indexOf(`data-today-money="${id}"`); return start < 0 ? '' : money.slice(start, money.indexOf('</li>', start)); };
    check('a row shows the number, the customer, both amounts and how it was paid',
      rowOf('r1').includes('<bdi>#S1</bdi>') && rowOf('r1').includes('Mona Trading') && rowOf('r1').includes('1,000.00 LYD') && rowOf('r1').includes('$200.00') && rowOf('r1').includes('Cash (LYD)'), rowOf('r1'));
    check('a split payment names its real methods, not the container', rowOf('r2').includes('Cash (LYD)') && rowOf('r2').includes('Bank Transfer') && !rowOf('r2').includes('Split Payment'), rowOf('r2'));
    check('a stored name is escaped', rowOf('r2').includes('Salem &lt;b&gt;Shop&lt;/b&gt;') && !money.includes('<b>Shop</b>'));
    check('a driver\'s part payment is listed on the day it was collected and says so', rowOf('r3').includes('part paid, collected by the driver') && rowOf('r3').includes('350.00 LYD') && rowOf('r3').includes('is-warning'), rowOf('r3'));
    check('an old receipt with no amount says "not recorded", never 0', rowOf('r4').includes('amount not recorded') && !rowOf('r4').includes('0.00') && money.includes('data-today-blank-amounts') && money.includes('no recorded amount: 1'), rowOf('r4'));
    check('an old receipt with dinars only shows no made-up dollars', rowOf('r&quot;5').includes('40.00 LYD') && !rowOf('r&quot;5').includes('$') && rowOf('r&quot;5').includes('Walk-in'), rowOf('r&quot;5'));
    check('a row opens the receipt the way the other lists do, the id kept as data',
      rowOf('r&quot;5').includes('data-record-id="r&quot;5"') && rowOf('r1').includes('onclick="openReceiptRecord(this.dataset.recordId)"') && !/onclick="[^"]*\('r/.test(money), rowOf('r&quot;5'));
    check('unpaid, transferred, carried-over and other days\' receipts are not money of the day', ['r6', 'r7', 'r8', 'r9'].every(id => !rowOf(id)));
    check('the rows are in the order the money came', money.indexOf('data-today-money="r1"') < money.indexOf('data-today-money="r2"') && money.indexOf('data-today-money="r2"') < money.indexOf('data-today-money="r3"'));
    check('drawing the screen changes no record', JSON.stringify([f.state.receipts, f.state.ads, f.state.customers]) === before);
    // local mode and server mode draw the same day from state
    const local = f.show(day);
    f.sandbox.isServerModeEnabled = () => true;
    check('server mode and local mode draw the same day', f.show(day) === local);
  }

  // ---- 3. who sees the money --------------------------------------------------------------------
  {
    const f = fixture();
    const day = f.shift(-1);
    f.state.receipts = [
      paid('r1', day, 1000, 200, { createdBy: 'emp1' }),
      paid('r2', day, 300, 60, { createdBy: 'admin' }),
      unpaid('r3', day, 700, 140, { createdBy: 'emp1' })
    ];
    f.as(employee({ receipts: ['view', 'export'] }));
    let html = f.show(day);
    check('without analytics.viewFinancials there is no money section', !section(html, 'money') && !html.includes('Money that came in') && !html.includes('1,300.00'));
    check('nor a total of the new debt, nor the money file', !html.includes('data-today-new-debt') && !html.includes('todayExportCsv()'));
    check('the receipts of the day are still counted for them', section(html, 'receipts').includes('data-today-receipt-counts'));
    f.as(employee({ receipts: ['view'], analytics: ['view', 'viewFinancials'] }));
    html = f.show(day);
    check('with it the money section is there (the Home card\'s own gate)', section(html, 'money').includes('1,300.00 LYD') && section(html, 'money').includes('$260.00'));
    check('the money file needs receipts.export as well', !html.includes('todayExportCsv()'));
    f.as(employee({ receipts: ['viewOwn'], analytics: ['viewFinancials'] }));
    html = f.show(day);
    check('a person who sees only their own receipts gets only those, and is told', section(html, 'money').includes('1,000.00 LYD') && !section(html, 'money').includes('1,300.00') && section(html, 'money').includes('Only the receipts you may see are counted.'));
    f.as(ADMIN);
    check('the Admin is not told that', !section(f.show(day), 'money').includes('Only the receipts you may see'));
    // nothing at all
    f.as(employee({ customers: ['view'] }));
    const none = f.show(day);
    check('a person who may see no section gets the no-access text', none.includes('No access') && !none.includes('data-today-section') && !none.includes('today-day'));
    f.state.language = 'ar';
    check('in Arabic too', f.draw().includes('لا توجد صلاحية'));
  }

  // ---- 4. receipts written that day and the new debt --------------------------------------------
  {
    const f = fixture();
    const day = f.shift(-1);
    f.state.receipts = [
      paid('r1', day, 1000, 200),
      paid('r2', day, 400, 80, { receiptType: 'TRANSFER_IN' }),                             // written that day: counted as a receipt, never as money
      unpaid('r3', day, 700, 140),                                                           // in-shop debt
      unpaid('r4', day, 500, 100, { companyCoveredUSD: 40, statusDetail: { notPaidCollection: 'delivery' }, deliveryStatus: 'Needs Delivery' }),  // the company paid 40 of it
      unpaid('r5', day, 300, 60, { deliveryStatus: 'Canceled', statusDetail: { notPaidCollection: 'delivery' } }),  // a canceled delivery: not paid, but its debt is released
      { id: 'r6', customerId: 'c1', status: 'Pending', amountLocal: 50, startDate: day },   // old: plain day, old word
      paid('r7', day, 10, 2, { status: 'Canceled' }),
      paid('r8', day, 10, 2, { status: 'Lost' }),
      { id: 'r9', customerId: 'c1', amountLocal: 20, createdAt: at(day) },                  // no state at all
      unpaid('r10', f.shift(-2), 999, 199),
      paid('r11', f.shift(-3), 999, 199, { deliveredAt: at(day) })                          // paid that day, written earlier
    ];
    const html = f.show(day);
    const card = section(html, 'receipts');
    const tiles = card.slice(card.indexOf('data-today-receipt-counts'), card.indexOf('New debt'));
    const tile = label => { const m = tiles.match(new RegExp(`<span>${label}</span><strong><bdi>(\\d+)</bdi>`)); return m ? Number(m[1]) : null; };
    check('the receipts written that day are counted by their state now', tile('Written') === 9 && tile('Paid') === 2 && tile('Not paid') === 4 && tile('Canceled or lost') === 2 && tile('State not recorded') === 1, tiles);
    check('the split follows getReceiptPaymentState', f.state.receipts.filter(r => f.sandbox.trackingDayKey(r.createdAt || r.startDate) === day).filter(r => f.sandbox.getReceiptPaymentState(r) === 'not_paid').length === tile('Not paid'));
    check('the new debt is the count of the not paid ones', card.includes('data-today-debt-count') && card.includes('still not paid: 4.'));
    const target = id => f.run(`getReceiptCollectionTarget(state.receipts.find(r => r.id === '${id}'), buildReceiptUsageAdIndex(state.ads).get('${id}') || [])`);
    const rowOf = id => { const start = card.indexOf(`data-today-debt="${id}"`); return start < 0 ? '' : card.slice(start, card.indexOf('</li>', start)); };
    check('each row shows the receipt card\'s own "Customer owes"', ['r3', 'r4', 'r6'].every(id => rowOf(id).includes(`Customer owes ${f.sandbox.shellLyd(target(id).amountLocal)}`)), rowOf('r4'));
    check('money the company covered is not asked of the customer again', near(target('r4').amountUSD, 60) && rowOf('r4').includes('300.00 LYD') && rowOf('r4').includes('$60.00'), rowOf('r4'));
    check('a canceled delivery is listed as not paid but shows no debt', !!rowOf('r5') && !rowOf('r5').includes('Customer owes'), rowOf('r5'));
    const owedLyd = ['r3', 'r4', 'r6'].reduce((sum, id) => sum + target(id).amountLocal, 0);
    const owedUsd = ['r3', 'r4', 'r6'].reduce((sum, id) => sum + target(id).amountUSD, 0);
    const debt = card.slice(card.indexOf('data-today-new-debt'));
    check('the total is the sum of those card figures and says how many carry one', debt.includes(f.sandbox.shellLyd(owedLyd)) && debt.includes(f.sandbox.shellUsd(owedUsd)) && debt.includes('on 3 of 4'), debt.slice(0, 500));
    check('a debt row opens its receipt', rowOf('r3').includes('data-record-id="r3"') && rowOf('r3').includes('openReceiptRecord(this.dataset.recordId)'));
    check('a receipt of another day is not listed', !rowOf('r10'));
    const quiet = fixture();
    quiet.state.receipts = [paid('r1', day, 10, 2)];
    const plain = section(quiet.show(day), 'receipts');
    check('with every state known there is no "not recorded" tile, and no debt block without a debt', !plain.includes('State not recorded') && !plain.includes('New debt'));
  }

  // ---- 5. ads ---------------------------------------------------------------------------------------
  {
    const f = fixture();
    const day = f.today;
    const yesterday = f.shift(-1);
    const ad = (id, extra) => ({ id, customerId: 'c1', pageId: 'p1', status: 'Active', amountUSD: 50, isPaid: true, startDate: f.shift(-10), endDate: f.shift(10), creatorId: 'admin', ...extra });
    f.state.ads = [
      ad('a1', { startDate: day }),
      ad('a2', { startDate: at(day, 8), customerId: 'gone', customerName: 'Old Name', metaAdName: 'Winter <i>sale</i>', metaPageName: 'Meta Page', pageId: '' }),
      ad('a3', { endDate: day }),
      ad('a4', { endDate: f.shift(5), status: 'Stopped', stoppedAt: at(day, 14) }),               // stopped today, before its planned end
      ad('a5', { endDate: day, status: 'Canceled' }),                                             // canceled: it did not "end" today
      ad('a6', { endDate: day, startDate: day, metaAdId: 'm6', metaEffectiveStatus: 'ACTIVE' }),  // Meta still runs it with no end time
      ad('a7', { startDate: day, _deleted: true }),
      { id: 'a8', recordType: 'receipt', startDate: day, endDate: day },                          // a receipt row kept in the ads list
      ad('a9', { endDate: f.shift(-3), spentUSD: 20 }),                                           // ended 3 days ago, spend saved, customer not told: waiting
      ad('a10', { endDate: f.shift(-3), spentUSD: 50 }),                                          // ended, nothing left: done
      ad('a11', { endDate: yesterday, creatorId: 'emp1', createdBy: 'emp1' }),                    // ended yesterday: waiting from today
      ad('a12', {})                                                                               // no dates touched
    ];
    f.state.ads.find(a => a.id === 'a12').startDate = '';
    let html = f.show(day);
    let card = section(html, 'ads');
    const ids = (kind, text = card) => Array.from(text.matchAll(new RegExp(`data-today-ad-${kind}="([^"]+)"`, 'g'))).map(m => m[1]).join();
    check('the ads that started that day are listed (the Reconciliation screen\'s start day)', ids('started') === 'a1,a2,a6', ids('started'));
    check('the ads that ended that day are listed (its end or stop day); a canceled or still-running one is not', ids('ended') === 'a3,a4', ids('ended'));
    check('the same days as the screen\'s own readers', f.state.ads.filter(a => !a._deleted && a.recordType !== 'receipt').every(a => {
      const start = f.sandbox.getAdReconciliationStartDay(a);
      return (ids('started').split(',').includes(a.id)) === (!!start && f.sandbox.trackingDayKey(start) === day);
    }));
    check('a row names the customer, the ad and the page; stored words are escaped',
      card.includes('Mona Trading') && card.includes('Page: Mona Page') && card.includes('Old Name') && card.includes('Winter &lt;i&gt;sale&lt;/i&gt;') && card.includes('Page: Meta Page') && !card.includes('<i>sale</i>'), card.slice(0, 900));
    const waitingNow = f.run('getVisibleRecords(state.ads).filter(ad => isAdReadyForReconciliation(ad) && !isAdReconciliationDone(ad)).length');
    const line = card.slice(card.indexOf('data-today-now="reconciliation"'));
    check('today: the ads waiting for reconciliation, as many as that screen lists, with a button to it',
      waitingNow === 2 && line.includes(`<bdi>${waitingNow}</bdi>`) && line.includes('finished ads are waiting for reconciliation') && line.includes("navigateTo('reconciliation')"), `${waitingNow} ${line.slice(0, 300)}`);
    card = section(f.show(yesterday), 'ads');
    check('a past day lists its own ads and no "now" line', ids('ended', card) === 'a11' && !card.includes('data-today-now'), card.slice(0, 400));
    // permissions
    f.as(employee({ receipts: ['view'] }));
    check('without the Ads screen there is no ads section', !section(f.show(day), 'ads') && !f.draw().includes('data-today-ad-'));
    f.as(employee({ receipts: ['view'], ads: ['view'] }));
    card = section(f.show(day), 'ads');
    check('with Ads but not Reconciliation the day is shown without the waiting line', ids('started', card) === 'a1,a2,a6' && !card.includes('data-today-now'));
    f.as(employee({ receipts: ['view'], ads: ['view'], analytics: ['view'] }));
    check('with both the line is there', section(f.show(day), 'ads').includes('data-today-now="reconciliation"'));
    f.as(employee({ receipts: ['view'], ads: ['viewOwn'], analytics: ['view'] }));
    card = section(f.show(yesterday), 'ads');
    check('a person who sees only their own ads gets only those', ids('ended', card) === 'a11', ids('ended', card));
    check('and no waiting count that could differ from the list its button opens', !section(f.show(day), 'ads').includes('data-today-now'));
  }

  // ---- 6. deliveries ---------------------------------------------------------------------------------
  {
    const f = fixture();
    const day = f.today;
    const yesterday = f.shift(-1);
    const job = (id, extra) => unpaid(id, f.shift(-4), 500, 100, { statusDetail: { notPaidCollection: 'delivery' }, deliveryStatus: 'Needs Delivery', deliveryPersonId: 'drv1', ...extra });
    const [yy, ym, yd] = yesterday.split('-').map(Number);
    f.state.receipts = [
      job('d1', { deliveryStatus: 'Delivered', deliveredAt: at(day, 10), status: 'Paid', isPaid: true, amountCollectedFromCustomer: 500, deliveryFeeCollected: 15 }),
      job('d2', { deliveryStatus: 'Delivered', deliveredAt: at(day, 11), status: 'Paid', isPaid: true, amountCollectedFromCustomer: 300, isReceivedInOffice: true, deliveryFeeCollected: 10, deliveryPersonId: 'drv2' }),
      job('d3', { deliveryStatus: 'Canceled', deliveryCancelledAt: at(day, 12) }),                                   // new rows: an ISO string
      job('d4', { deliveryStatus: 'Canceled', deliveryCancelledAt: new Date(yy, ym - 1, yd, 16).getTime() }),         // older rows: milliseconds
      job('d5', { deliveryStatus: 'Canceled', deliveryCancelledAt: String(new Date(yy, ym - 1, yd, 17).getTime()) }), // the same kept as text
      job('d6', { deliveryStatus: 'Needs Delivery', deliveredAt: at(day, 9) }),                                      // reopened after a delivery: not a delivery of the day
      job('d7', { deliveryStatus: 'Needs Delivery', deliveryPersonId: '' }),                                         // waiting for a driver
      job('d8', { deliveryStatus: 'In Progress', acceptedDate: new Date(Date.now() - 80 * 3600 * 1000).toISOString() }),  // stuck (80 h)
      job('d9', { deliveryStatus: 'In Progress', acceptedDate: new Date(Date.now() - 2 * 3600 * 1000).toISOString(), deliveryPersonId: 'drv2' }),
      job('d10', { deliveryStatus: 'Delivered', deliveredAt: at(yesterday, 10), status: 'Paid', isPaid: true, amountCollectedFromCustomer: 120 }),
      job('d11', { deliveryStatus: 'Delivered', status: 'Paid', isPaid: true }),                                     // old: delivered, no time kept
      { id: 'd12', customerId: 'c1', status: 'Not Paid', statusDetail: { notPaidCollection: 'delivery' }, amountLocal: 75, createdAt: at(f.shift(-2)) }  // old: a delivery job with no deliveryStatus
    ];
    let card = section(f.show(day), 'deliveries');
    const ids = (kind, text = card) => Array.from(text.matchAll(new RegExp(`data-today-delivery-${kind}="([^"]+)"`, 'g'))).map(m => m[1]).join();
    check('delivered that day: the jobs delivered then and still delivered', ids('delivered') === 'd1,d2', ids('delivered'));
    check('canceled that day: the ISO time of new rows', ids('canceled') === 'd3', ids('canceled'));
    const past = section(f.show(yesterday), 'deliveries');
    check('canceled that day: the milliseconds of older rows, as a number or as text', ids('canceled', past) === 'd4,d5' && ids('delivered', past) === 'd10', `${ids('canceled', past)} / ${ids('delivered', past)}`);
    check('a past day has no "open now" block', !past.includes('data-today-now') && !past.includes('Open jobs now'));
    const stats = f.run('getDeliveryStats(getDeliveryRows())');
    const nowBlock = card.slice(card.indexOf('data-today-now="deliveries"'));
    const tile = (label, text = nowBlock) => { const m = text.match(new RegExp(`<span>${label}</span><strong><bdi>([^<]*)</bdi>`)); return m ? m[1] : null; };
    check('today: what is open now is the Deliveries screen\'s own counters',
      Number(tile('Pending Assignment')) === stats.pendingAssignment && Number(tile('Pending Delivery')) === stats.pendingDelivery && Number(tile('In Progress')) === stats.inProgress
      && stats.pendingAssignment === 2 && stats.pendingDelivery === 3 && stats.inProgress === 2, `${JSON.stringify(stats)} ${nowBlock.slice(0, 400)}`);
    check('and its own money tiles, for a person with deliveries.viewStats', tile('Uncollected Value') === f.sandbox.fmtLyd(stats.uncollectedLYD) && tile('Driver Cash Value') === f.sandbox.fmtLyd(stats.driverCashLYD), nowBlock.slice(0, 900));
    const stuck = f.run('_localStuckDeliveries(72).stuck_count');
    const stuckLine = card.slice(card.indexOf('data-today-now="stuck"'));
    check('stuck now: the existing local check at its 72 hours, with a button to Deliveries', stuck === 1 && stuckLine.includes('<bdi>1</bdi>') && stuckLine.includes('delivery has been in progress for more than 72 hours') && stuckLine.includes("navigateTo('deliveries')"), stuckLine.slice(0, 300));
    const dayStats = f.run(`getDeliveryStats(getDeliveryRows().filter(d => d.id === 'd1' || d.id === 'd2'))`);
    check('the day\'s money comes from the same totals function, on that day\'s jobs',
      tile('Delivery fees collected', card) === f.sandbox.fmtLyd(dayStats.feesCollectedLYD) && dayStats.feesCollectedLYD === 25 && tile('Cash still with drivers', card) === f.sandbox.fmtLyd(dayStats.driverCashLYD) && dayStats.driverCashLYD === 500 && card.includes("From 1 of this day's deliveries"), card.slice(0, 900));
    check('a delivered row names the driver and what was collected', card.includes('Driver: Driver One') && card.includes('Collected 500.00 LYD') && card.includes('Driver: Driver Two'));
    // without deliveries.viewStats: counts, no money
    f.as(employee({ receipts: ['view'], deliveries: ['view'] }));
    card = section(f.show(day), 'deliveries');
    check('without deliveries.viewStats there is no delivery money', ids('delivered') === 'd1,d2' && !card.includes('LYD') && !card.includes('Delivery fees collected') && !card.includes('Uncollected Value') && card.includes('Pending Assignment'), card.slice(0, 600));
    check('nor the stuck check, which is for the Admin and the person who assigns drivers', !card.includes('data-today-now="stuck"'));
    f.as(employee({ receipts: ['view'], deliveries: ['view', 'assign'] }));
    check('with deliveries.assign the stuck line is there', section(f.show(day), 'deliveries').includes('data-today-now="stuck"'));
    f.as(employee({ receipts: ['view'] }));
    check('without the Deliveries screen there is no deliveries section', !section(f.show(day), 'deliveries') && !f.draw().includes('data-today-delivery-'));
    // a driver holding receipts.viewOwn: own jobs only
    f.as(DRIVER);
    card = section(f.show(day), 'deliveries');
    check('a driver sees only their own jobs', ids('delivered') === 'd1' && !card.includes('Driver Two'), ids('delivered'));
  }

  // ---- 7. wallet ------------------------------------------------------------------------------------
  {
    const f = fixture();
    const day = f.shift(-1);
    f.state.walletTransactions = [
      { id: 'w1', type: 'credit', amountMinor: 10000, currency: 'LYD', fromUserId: null, toUserId: 'drv1', status: 'posted', createdAt: at(day, 9) },
      { id: 'w2', type: 'credit', amountMinor: 5000, currency: 'USD', fromUserId: null, toUserId: 'drv2', status: 'posted', createdAt: at(day, 10) },
      { id: 'w3', type: 'reversal', amountMinor: 10000, currency: 'LYD', fromUserId: 'drv1', toUserId: 'system', status: 'posted', createdAt: at(day, 11) },
      { id: 'w4', type: 'transfer', amount: 12.5, fromUserId: 'drv1', toUserId: 'drv2', createdAt: at(day, 12) },   // old: major units, no currency (the ledger's default)
      { id: 'w5', type: 'transfer', fromUserId: 'drv1', toUserId: 'drv2', createdAt: at(day, 13) },                 // no amount at all
      { id: 'w6', type: 'credit', amountMinor: 77700, currency: 'LYD', toUserId: 'drv1', createdAt: at(f.shift(-2), 9) },
      { id: 'w7', type: 'credit', amountMinor: 88800, currency: 'LYD', toUserId: 'drv1', createdAt: at(day, 9), _deleted: true }
    ];
    let card = section(f.show(day), 'wallet');
    const tiles = card.slice(card.indexOf('data-today-wallet-kinds'), card.indexOf('data-today-list="wallet"'));
    const tile = label => { const m = tiles.match(new RegExp(`<span>${label}</span><strong><bdi>(\\d+)</bdi>`)); return m ? Number(m[1]) : null; };
    check('the wallet rows of the day are counted, and by kind', tile('Entries') === 5 && tile('Wallet top-up') === 2 && tile('Reversal') === 1 && tile('Transfer') === 2, tiles);
    const rowOf = id => { const start = card.indexOf(`data-today-wallet="${id}"`); return start < 0 ? '' : card.slice(start, card.indexOf('</li>', start)); };
    check('each row carries its own amount in its own currency', rowOf('w1').includes('100.00 LYD') && rowOf('w2').includes('$50.00') && rowOf('w3').includes('100.00 LYD') && rowOf('w4').includes('12.50 LYD'), rowOf('w4'));
    check('the amount is the Wallet page\'s own writing', rowOf('w2').includes(f.sandbox.walletShow(5000, 'USD')) && rowOf('w1').includes(f.sandbox.walletShow(f.sandbox.walletTxAmountMinor(f.state.walletTransactions[0]), 'LYD')));
    check('a row with no amount says so', rowOf('w5').includes('amount not recorded') && !rowOf('w5').includes('0.00'));
    check('a row says who gave and who got', rowOf('w1').includes('<bdi>System</bdi> → <bdi>Driver One</bdi>') && rowOf('w3').includes('<bdi>Driver One</bdi> → <bdi>System</bdi>'), rowOf('w1'));
    check('no amount is added to another: neither across currencies nor a top-up to its reversal', !/1[25]0\.00|200\.00|212\.50|162\.50/.test(card), card.match(/\d[\d,]*\.\d\d/g).join());
    check('rows of other days and deleted rows are left out', !rowOf('w6') && !rowOf('w7') && !card.includes('777.00') && !card.includes('888.00'));
    f.state.walletTransactions = Array.from({ length: 23 }, (_, i) => ({ id: `x${i}`, type: 'credit', amountMinor: 100, currency: 'LYD', toUserId: 'drv1', createdAt: at(day, 9, i) }));
    card = section(f.show(day), 'wallet');
    check('a long day lists twenty rows and says how many more the Wallet holds', (card.match(/data-today-wallet="/g) || []).length === 20 && card.includes('3 more entries are in the Wallet.') && card.includes("navigateTo('wallet')"));
    f.as(employee({ receipts: ['view'], analytics: ['viewFinancials'], deliveries: ['view', 'viewStats'], ads: ['view'] }));
    check('only the Admin sees the wallet section', !section(f.show(day), 'wallet') && !f.draw().includes('data-today-wallet'));
  }

  // ---- 8. the day: default, box, previous / next, never after today ---------------------------
  {
    const f = fixture();
    let html = f.draw();
    check('the screen opens on today', html.includes(`data-today-day="${f.today}"`) && f.run('_today.day') === '');
    check('the date box has its id, shows the day and stops at today', html.includes(`<input type="date" id="today-day" class="management-input" value="${f.today}" max="${f.today}" onchange="todaySetDay(this.value)" onkeydown="todayDayKey(event.key, this.value)" onblur="todayDayLeave()">`), html.slice(html.indexOf('<input'), html.indexOf('<input') + 260));
    check('every field of the screen has an id', (html.match(/<(input|select|textarea)\b[^>]*>/g) || []).every(tag => /\sid="[^"]+"/.test(tag)));
    const controls = html.slice(html.indexOf('data-today-controls'), html.indexOf('</div>', html.indexOf('data-today-controls')));
    check('on today "Next day" and "Today" are switched off', /onclick="todayShiftDay\(1\)"[^>]* disabled>/.test(controls) && /onclick="todayGoToday\(\)"[^>]* disabled>/.test(controls) && !/onclick="todayShiftDay\(-1\)"[^>]* disabled>/.test(controls), controls);
    f.sandbox.todayShiftDay(1);
    check('there is no day after today', f.draw().includes(`data-today-day="${f.today}"`));
    f.sandbox.todayShiftDay(-1);
    check('"Previous day" goes one day back and redraws', f.draw().includes(`data-today-day="${f.shift(-1)}"`) && f.renders >= 1);
    html = f.draw();
    check('on a past day both buttons work', !/ disabled>/.test(html.slice(html.indexOf('data-today-controls'), html.indexOf('data-today-actions'))));
    f.sandbox.todayShiftDay(-1);
    f.sandbox.todayShiftDay(1);
    check('"Next day" comes back one day', f.draw().includes(`data-today-day="${f.shift(-1)}"`));
    f.sandbox.todaySetDay('2026-01-15');
    check('the box picks a day', f.draw().includes('data-today-day="2026-01-15"') && f.draw().includes('15 Jan 2026'));
    f.sandbox.todaySetDay('');
    f.sandbox.todaySetDay('junk');
    f.sandbox.todaySetDay('2026-02-31');
    f.sandbox.todaySetDay('<img src=x>');
    check('an emptied or unreadable box keeps the day on screen', f.draw().includes('data-today-day="2026-01-15"'));
    f.sandbox.todaySetDay(f.sandbox.trackingShiftDay(f.today, 3));
    check('a day after today is today', f.draw().includes(`data-today-day="${f.today}"`) && f.run('_today.day') === '');
    f.sandbox.todaySetDay('2026-01-15');
    f.sandbox.todayGoToday();
    check('"Today" returns to today', f.draw().includes(`data-today-day="${f.today}"`));
    f.run("_today.day = '2999-01-01'");
    check('a stored day after today is never drawn', f.draw().includes(`data-today-day="${f.today}"`));
    f.sandbox.todaySetDay('2026-01-15');
    f.sandbox.trackingReset();
    check('sign-out clears the day (trackingReset -> todayReset)', f.run('_today.day') === '' && typeof f.sandbox.todayReset === 'function');
    f.state.currentView = 'today';
    check('the view is drawn through the tracking dispatcher', String(f.sandbox.renderView()).includes('today-workspace'));
  }

  // ---- 9. an empty day ----------------------------------------------------------------------------
  {
    const f = fixture();
    const day = f.shift(-3);
    let html = f.show(day);
    check('an empty day says plainly that nothing was recorded', html.includes('data-today-empty') && html.includes('Nothing was recorded on this day.') && !html.includes('data-today-section'), html.slice(0, 300));
    f.state.receipts = [unpaid('d1', f.shift(-6), 500, 100, { statusDetail: { notPaidCollection: 'delivery' }, deliveryStatus: 'Needs Delivery' })];
    html = f.show(f.today);
    check('today with nothing recorded still shows what is open right now', html.includes('data-today-empty') && section(html, 'deliveries').includes('data-today-now="deliveries"') && !section(html, 'money') && !section(html, 'receipts'));
    html = f.show(day);
    check('a past empty day shows nothing else', html.includes('data-today-empty') && !html.includes('data-today-section'));
    f.state.receipts.push(paid('r1', day, 10, 2));
    html = f.show(day);
    check('a day with one record shows every section the person may see, each with its own plain words',
      !html.includes('data-today-empty') && section(html, 'ads').includes('No ad started or ended on this day.') && section(html, 'deliveries').includes('No delivery was completed or canceled on this day.') && section(html, 'wallet').includes('No wallet entry was posted on this day.'));
  }

  // ---- 10. Arabic -------------------------------------------------------------------------------------
  {
    const f = fixture();
    const day = f.shift(-1);
    f.state.receipts = [
      paid('r1', day, 1000, 200, { paymentMethod: 'Cash (USD)' }),
      unpaid('r2', day, 700, 140),
      unpaid('d1', f.shift(-4), 500, 100, { statusDetail: { notPaidCollection: 'delivery' }, deliveryStatus: 'Delivered', deliveredAt: at(day), amountCollectedFromCustomer: 500, deliveryPersonId: 'drv1' })
    ];
    f.state.ads = [{ id: 'a1', customerId: 'c1', pageId: 'p1', status: 'Active', startDate: day, endDate: f.shift(9), isPaid: true }];
    f.state.walletTransactions = [{ id: 'w1', type: 'credit', amountMinor: 5000, currency: 'USD', toUserId: 'drv1', createdAt: at(day) }];
    f.state.language = 'ar';
    const html = f.show(day);
    check('Arabic: the screen is right-to-left and titled in Arabic', html.includes('dir="rtl"') && html.includes('ملخص اليوم') && html.includes('المبالغ المُحصَّلة') && html.includes('الوصولات المكتوبة') && html.includes('الإعلانات') && html.includes('التوصيل') && html.includes('المحفظة'));
    check('Arabic: amounts are the app\'s Arabic writing', html.includes(f.sandbox.shellLyd(1000)) && html.includes('د.ل') && html.includes(f.sandbox.shellUsd(200)));
    check('Arabic: no "USD" and no "LYD" on the screen', !/USD|LYD/.test(html), (html.match(/.{30}(USD|LYD).{10}/) || [''])[0]);
    check('Arabic: no English sentence is left', !/Money that came in|Receipts written|Previous day|Next day|Nothing was recorded|Customer owes|Open jobs now|Delivered|Entries|Print/.test(html));
    check('Arabic: the stored method and state words are translated by the app\'s own readers', html.includes('نقدي ($)') && html.includes(f.sandbox.trStatus('Active')));
    check('Arabic: Previous points right and Next points left', /todayShiftDay\(-1\)"[^>]*><i data-lucide="chevron-right"/.test(html) && /<i data-lucide="chevron-left"[^>]*><\/i><\/button>\s*<button type="button" onclick="todayGoToday\(\)"/.test(html));
    check('Arabic: the date is written by fmtDay', html.includes(f.sandbox.fmtDay(day)));
  }

  // ---- 11. Print and the money list as a file ---------------------------------------------------
  {
    const f = fixture();
    const day = f.shift(-1);
    f.state.receipts = [
      paid('r1', day, 1000, 200, { createdAt: at(day, 9), customerId: 'c3' }),
      unpaid('r2', f.shift(-5), 350, 70, { deliveredAt: at(day, 18), paymentResult: 'UNDERPAID', deliveryStatus: 'Delivered' }),
      { id: 'r3', customerId: 'c1', isPaid: true, createdAt: at(day, 20), serialNumber: 'S3' },
      { id: 'r4', customerId: 'c1', status: 'Paid', amountLocal: 40, createdAt: at(day, 21), payments: [{ method: 'Cash (LYD)' }, { method: 'Bank Transfer' }] },
      unpaid('r5', day, 700, 140)
    ];
    let html = f.show(day);
    const actions = html.slice(html.indexOf('data-today-actions'));
    check('Print and the money file are offered', actions.includes('onclick="printCurrentPage()"') && actions.includes('onclick="todayExportCsv()"'));
    check('the lists are text, so they are printed (print hides every button)', !/<button[^>]*data-today-money/.test(html) && /<li data-today-money="r1">/.test(html) && html.includes('class="management-button-row no-print" data-today-controls'));
    const before = JSON.stringify([f.state.receipts, f.state.ads, f.state.customers]);
    f.sandbox.todayExportCsv();
    const file = f.files[0] || { content: '', name: '' };
    const lines = file.content.replace(/^\ufeff/, '').trim().split('\n');
    check('the file starts with a BOM, carries the day in its name and is a CSV', file.content.charCodeAt(0) === 0xfeff && file.name === `daily-money-in-${day}.csv` && file.type === 'text/csv;charset=utf-8', JSON.stringify([file.name, file.type]));
    check('one line per money-in receipt of the day, under a header', lines.length === 5 && lines[0] === '"Day","Receipt number","Customer","Amount (LYD)","Amount ($)","Paid by","Note"', lines.join(' | '));
    check('a line carries the day, number, customer, both amounts and the method', lines[1] === `"${day}","S1","'=HYPERLINK(""x"")","1000.00","200.00","Cash (LYD)",""`, lines[1]);
    check('a name that starts like a formula is made harmless by csvCell', lines[1].includes(`"'=HYPERLINK`));
    check('a part payment says so', lines[2] === `"${day}","T2","Salem <b>Shop</b>","350.00","70.00","","part paid, collected by the driver"`, lines[2]);
    check('an amount the receipt does not have is an empty cell, never 0', lines[3] === `"${day}","S3","Mona Trading","","","",""` && lines[4] === `"${day}","","Mona Trading","40.00","","Cash (LYD) + Bank Transfer",""`, `${lines[3]} | ${lines[4]}`);
    check('the download is announced and changes no record', f.notes.length === 1 && f.notes[0].kind === 'success' && JSON.stringify([f.state.receipts, f.state.ads, f.state.customers]) === before, JSON.stringify(f.notes));
    f.state.language = 'ar';
    f.files.length = 0;
    f.sandbox.todayExportCsv();
    check('the Arabic file has Arabic headings and no "USD"', f.files[0].content.includes('"المبلغ ($)"') && f.files[0].content.includes('"العميل"') && !/USD/.test(f.files[0].content));
    f.state.language = 'en';
    // an empty day
    f.files.length = 0; f.notes.length = 0;
    f.run(`_today.day = ${JSON.stringify(f.shift(-9))}`);
    f.sandbox.todayExportCsv();
    check('an empty day downloads nothing and says why', f.files.length === 0 && f.notes.length === 1 && f.notes[0].kind === 'warning');
    // permissions
    f.run(`_today.day = ${JSON.stringify(day)}`);
    f.as(employee({ receipts: ['view'], analytics: ['viewFinancials'] }));
    f.files.length = 0; f.notes.length = 0;
    html = f.draw();
    f.sandbox.todayExportCsv();
    check('without receipts.export: no button, and the function refuses', html.includes('printCurrentPage()') && !html.includes('todayExportCsv()') && f.files.length === 0 && f.notes[0]?.kind === 'error', JSON.stringify(f.notes));
    f.as(employee({ receipts: ['view', 'export'] }));
    f.files.length = 0; f.notes.length = 0;
    f.sandbox.todayExportCsv();
    check('with receipts.export but without the money gate the function refuses too', f.files.length === 0 && f.notes[0]?.kind === 'error');
    f.as(employee({ receipts: ['view', 'export'], analytics: ['viewFinancials'] }));
    check('with both the button is there', f.draw().includes('todayExportCsv()'));
    // the packaged app: neither can work
    f.as(ADMIN);
    f.sandbox.cannotPrintOrDownload = () => true;
    html = f.draw();
    check('where printing and downloads cannot work, both buttons are hidden', !html.includes('printCurrentPage()') && !html.includes('todayExportCsv()') && !html.includes('data-today-actions') && html.includes('data-today-controls'));
  }

  // ---- 12. the file keeps the project's source rules ---------------------------------------------
  {
    const source = src('12f-today.js');
    const code = source.split('\n').filter(line => !/^\s*\/\//.test(line)).join('\n');
    check('no native dialog, timer or hand-made date or number text', !/\b(alert|confirm|prompt)\(/.test(code) && !/setInterval\(/.test(code) && !/toLocale(Date|Time)?String\(/.test(code));
    check('it never writes: no save, no record change, no server call', !/saveState|addRecord|updateRecord|apiJson|apiFetch|fetch\(|\.push\(\{|state\.(receipts|ads|customers|walletTransactions)\s*=/.test(code));
    check('a record id is never put inside a handler', !/onclick="[^"]*\$\{/.test(code), (code.match(/onclick="[^"]*\$\{[^"]*"/) || [''])[0]);
    const handlers = Array.from(code.matchAll(/onclick="([^"]+)"/g)).map(m => m[1]);
    check('handlers call only this file\'s functions or existing ones, with literal arguments or the element\'s own data',
      handlers.length >= 8 && handlers.every(h => /^(todayShiftDay\(-?1\)|todayGoToday\(\)|todayExportCsv\(\)|printCurrentPage\(\)|openReceiptRecord\(this\.dataset\.recordId\)|navigateTo\('(ads|deliveries|reconciliation|wallet)'\))$/.test(h)), handlers.join(' ; '));
    check('Arabic text never says "USD"', source.split('\n').filter(line => /[\u0600-\u06ff]/.test(line)).every(line => !/USD/.test(line.replace(/'[^'\u0600-\u06ff]*'/g, ''))));
    const globals = Array.from(source.matchAll(/^(?:async )?function (\w+)|^(?:let|const|var) (\w+)/gm)).map(m => m[1] || m[2]);
    check('every global of the file carries the today prefix', globals.length > 10 && globals.every(name => /^(today[A-Z]|_today$|TODAY_|renderTodayView$)/.test(name)), globals.join());
    const others = JSON.parse(src('manifest.json'));
    const rest = [...others.files, ...Object.values(others.lazy).flat()].filter(file => file !== '12f-today.js').map(src).join('\n');
    check('and none of them exists anywhere else in the app', globals.every(name => !new RegExp(`(?:function|let|const|var) ${name.replace('$', '\\$')}\\b`).test(rest)), globals.filter(name => new RegExp(`(?:function|let|const|var) ${name}\\b`).test(rest)).join());
  }

  if (failed) { console.error(`\n${failed} check(s) failed`); process.exit(1); }
  console.log('\nAll daily summary checks passed.');
})().catch(error => { console.error(error); process.exit(1); });
