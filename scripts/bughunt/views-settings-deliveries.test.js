#!/usr/bin/env node
// Bug hunt group f15b-views-settings-deliveries: regressions in src/12-views.js
// (and one twin in src/13-filters-helpers.js) found by the deep scan.
//   src-main-57#2  Settings crashed on a legacy exchange-rate row (rate null or text).
//   src-main-56#3  The Ads table could not mark an ad whose page was deleted.
//   src-main-56#4  Delivery Details offered a no-op "Mark Collected" for a delivered,
//                  underpaid job and hid "Office Handover".
//   src-main-56#6  The driver's edit-history chip called the ad-only history.
//   src-main-57#1  A double tap on "Confirm Cancel" sent two cancel PATCHes.
//   src-main-57#3  The audit summary missed the local trail's 'Create'/'Update'.
//   lens-dates-time#3  Audit and permissions export files were named with the UTC day.
// Run: node scripts/bughunt/views-settings-deliveries.test.js
process.env.TZ = 'Africa/Tripoli';
const loadBrowserSource = require('../helpers/load-browser-source.js');

let failed = 0;
const results = [];
async function check(name, fn) {
  try {
    await fn();
    results.push(`ok   - ${name}`);
  } catch (error) {
    failed += 1;
    results.push(`FAIL - ${name}\n       ${String(error && error.stack || error).split('\n').slice(0, 3).join('\n       ')}`);
  }
}
function assert(cond, message) { if (!cond) throw new Error(message || 'assertion failed'); }
const plainEscape = value => String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#039;');
const text = html => String(html).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();

function fixture(user) {
  const f = loadBrowserSource();
  f.run('Security').escapeHtml = plainEscape;
  if (user) { f.state.currentUser = user; f.state.users = [user]; }
  f.state.language = 'en';
  return f;
}
const admin = { id: 'admin', name: 'Owner', role: 'Admin', permissions: {} };

(async () => {
  // ---------------------------------------------------------------- src-main-57#2
  await check('src-main-57#2 Settings draws with a legacy rate row (null / text / missing) and lists the newest live rows first', () => {
    const f = fixture(admin);
    f.state.exchangeRateHistory = [
      { id: 'rate_old', rate: null, date: '2024-01-01T10:00:00.000Z', userId: 'admin' },
      { id: 'rate_text', rate: '6.10', date: '2024-02-01T10:00:00.000Z', userId: 'admin' },
      { id: 'rate_new', rate: 6.5, date: '2026-11-01T10:00:00.000Z', userId: 'admin' },
      { id: 'rate_gone', rate: 9.99, date: '2026-11-02T10:00:00.000Z', userId: 'admin', _deleted: true },
      { id: 'rate_none', date: '2023-05-01T10:00:00.000Z', userId: 'admin' }
    ];
    let html = '';
    try { html = String(f.run('renderSettingsView()')); } catch (error) { throw new Error(`renderSettingsView threw: ${error && error.message}`); }
    const table = (html.split('Rate History (Last 10)')[1] || '').split('</table>')[0];
    const rates = Array.from(table.matchAll(/font-mono font-bold text-emerald-600">([^<]*)<\/td>/g), m => m[1]);
    assert(JSON.stringify(rates) === JSON.stringify(['6.50', '6.10', '—', '—']), `rates shown newest first, deleted row left out, unreadable rate as a dash: ${JSON.stringify(rates)}`);
    assert(!table.includes('NaN') && !table.includes('9.99'), 'no NaN and no deleted row');
    assert(JSON.stringify(f.state.exchangeRateHistory.map(r => r.rate)) === JSON.stringify([null, '6.10', 6.5, 9.99, undefined]), 'stored rows are untouched');
  });

  // ---------------------------------------------------------------- src-main-56#3
  await check('src-main-56#3 Ads table: an ad on a deleted page keeps the page name and gets the "Deleted" mark', () => {
    const f = fixture(admin);
    f.state.currentView = 'ads';
    f.state.customers = [{ id: 'c1', name: 'Medina Coffee' }];
    f.state.pages = [
      { id: 'p_old', name: 'Shop Page', category: 'Retail', _deleted: true },
      { id: 'p_new', name: 'Shop Page', category: 'Retail' }
    ];
    f.state.ads = [
      { id: 'ad_hand', customerId: 'c1', pageId: 'p_old', amountUSD: 10, status: 'Active', isPaid: true, createdAt: '2026-11-10T10:00:00Z', date: '2026-11-10' },
      { id: 'ad_live', customerId: 'c1', pageId: 'p_new', amountUSD: 12, status: 'Active', isPaid: true, createdAt: '2026-11-11T10:00:00Z', date: '2026-11-11' }
    ];
    const html = String(f.run('renderAdsView()'));
    const summaries = html.split('data-role="meta-page-summary"').slice(1).map(part => part.split('</td>')[0]);
    assert(summaries.length === 2, `both ads show a page: ${summaries.length} page summaries (a deleted page rendered "-")`);
    const deleted = summaries.filter(s => />Deleted<\/div>/.test(s));
    assert(deleted.length === 1 && text(deleted[0]).includes('Shop Page'), 'exactly one row (the deleted page\'s ad) carries the Deleted mark with the page name');
    assert(deleted[0].includes('text-slate-500') && !deleted[0].includes('text-indigo-700'), 'the deleted page name is greyed, not live-styled');
    // The page filter still lists live pages only.
    const filter = (html.split('</select>').find(part => part.includes('All Pages') || part.includes("value=\"p_new\"")) || '');
    assert(filter.includes('value="p_new"') && !filter.includes('value="p_old"'), 'the page filter offers no deleted page');
  });

  // ---------------------------------------------------------------- src-main-56#4
  const detailsFixture = (receipt) => {
    const f = fixture(admin);
    f.state.customers = [{ id: 'c1', name: 'Medina Coffee' }];
    f.state.receipts = [receipt];
    let modal = null;
    const doc = f.sandbox.document;
    const make = doc.createElement;
    doc.createElement = tag => { const el = make(tag); if (!modal) modal = el; return el; };
    f.run(`showDeliveryDetails(${JSON.stringify(receipt.id)})`);
    doc.createElement = make;
    return String(modal && modal.innerHTML || '');
  };
  await check('src-main-56#4 Delivery Details: a delivered, underpaid job offers Office Handover, not a no-op Mark Collected', () => {
    const html = detailsFixture({ id: 'r_under', customerId: 'c1', recordType: 'receipt', receiptType: 'DELIVERY', amountUSD: 100, amountLocal: 500, exchangeRate: 5,
      status: 'Not Paid', isPaid: false, deliveryStatus: 'Delivered', paymentResult: 'UNDERPAID', amountCollectedFromCustomer: 450, deliveryPersonId: 'drv', payments: [], transfers: [] });
    assert(!html.includes('markAsCollected('), 'no Mark Collected for a Delivered job (markAsCollected ignores it)');
    assert(html.includes("markOfficeHandover('r_under')"), 'Office Handover is offered for the cash the driver holds');
  });
  await check('src-main-56#4 Delivery Details: an open unpaid job still offers Mark Collected; a canceled one offers neither', () => {
    const open = detailsFixture({ id: 'r_open', customerId: 'c1', recordType: 'receipt', amountUSD: 100, amountLocal: 500, exchangeRate: 5,
      status: 'Not Paid', isPaid: false, deliveryStatus: 'In Progress', deliveryPersonId: 'drv', payments: [], transfers: [] });
    assert(open.includes("markAsCollected('r_open')") && !open.includes('markOfficeHandover('), 'open job: Mark Collected only');
    const canceled = detailsFixture({ id: 'r_cxl', customerId: 'c1', recordType: 'receipt', amountUSD: 100, amountLocal: 500, exchangeRate: 5,
      status: 'Not Paid', isPaid: false, deliveryStatus: 'Canceled', payments: [], transfers: [] });
    assert(!canceled.includes('markAsCollected(') && !canceled.includes('markOfficeHandover('), 'canceled job: neither action');
    const paid = detailsFixture({ id: 'r_paid', customerId: 'c1', recordType: 'receipt', amountUSD: 100, amountLocal: 500, exchangeRate: 5,
      status: 'Paid', isPaid: true, deliveryStatus: 'Delivered', amountCollectedFromCustomer: 500, payments: [], transfers: [] });
    assert(paid.includes("markOfficeHandover('r_paid')") && !paid.includes('markAsCollected('), 'paid delivered job: Office Handover, as before');
  });

  // ---------------------------------------------------------------- src-main-56#6
  await check('src-main-56#6 driver dashboard: the edit-history chip opens the receipt history, and only for a holder of receipts.viewHistory', () => {
    const driver = { id: 'drv', name: 'Ali', role: 'Delivery', permissions: { deliveries: ['viewOwn', 'accept', 'complete', 'markCollected'], ads: ['viewOwn'], customers: ['viewOwn', 'viewContacts'] } };
    const f = fixture(driver);
    f.sandbox.isServerModeEnabled = () => true;
    f.state.currentView = 'delivery-dashboard';
    f.state.customers = [{ id: 'c1', name: 'Medina Coffee', phones: ['0911111111'] }];
    f.state.receipts = [{ id: 'r1', recordType: 'receipt', customerId: 'c1', amountUSD: 100, amountLocal: 500, exchangeRate: 5, status: 'Not Paid', isPaid: false,
      receiptType: 'DELIVERY', tempReceiptNo: 'D1', deliveryStatus: 'Needs Delivery', deliveryPersonId: 'drv', payments: [], transfers: [],
      editHistory: [{ date: '2026-11-20T10:00:00Z', changes: { amountLocal: { from: 400, to: 500 } } }], createdAt: '2026-11-20T09:00:00Z' }];
    const card = () => (String(f.run('renderDeliveryDashboard()')).split('data-driver-job="r1"')[1] || '').split('</article>')[0];
    const plain = card();
    assert(!plain.includes('showAdEditHistory('), 'never the ad-only history for a receipt');
    assert(!plain.includes('showReceiptEditHistory('), 'the Delivery Driver preset (no receipts.viewHistory) gets no chip it cannot open');
    driver.permissions.receipts = ['viewHistory'];
    const allowed = card();
    assert(/<button type="button" onclick="showReceiptEditHistory\('r1'\)"><i data-lucide="history"><\/i>1<\/button>/.test(allowed), `with receipts.viewHistory the chip opens the receipt history: ${allowed.match(/driver-job-tags[^]*?<\/div>/)?.[0]}`);
  });

  // ---------------------------------------------------------------- src-main-57#1
  await check('src-main-57#1 submitDeliveryCancel: a double tap sends one cancel and appends one CANCELLED_BY_DRIVER entry', async () => {
    const f = fixture(admin);
    f.state.receipts = [{ id: 'r9', recordType: 'receipt', customerId: 'c1', deliveryStatus: 'In Progress', deliveryPersonId: 'drv',
      deliveryHistory: [{ ts: '2026-11-20T10:00:00Z', action: 'ASSIGNED' }], payments: [], transfers: [] }];
    const reasonBox = { value: 'Customer not answering' };
    f.sandbox.document.getElementById = id => (id === 'delivery-cancel-reason' ? reasonBox : null);
    f.sandbox.releaseCanceledDeliveryDueFunding = async () => 0;
    const calls = [];
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    f.sandbox.updateRecord = async (array, id, patch) => {
      calls.push(patch);
      // Optimistic paint, as the real updateRecord does before the server replies.
      const row = array.find(r => r.id === id);
      Object.assign(row, patch);
      await gate;
      return true;
    };
    const first = f.sandbox.submitDeliveryCancel('receipt', 'r9');
    const second = f.sandbox.submitDeliveryCancel('receipt', 'r9');
    release();
    await Promise.all([first, second]);
    assert(calls.length === 1, `cancel PATCHes sent: ${calls.length}`);
    const actions = f.state.receipts[0].deliveryHistory.map(h => h.action);
    assert(JSON.stringify(actions) === JSON.stringify(['ASSIGNED', 'CANCELLED_BY_DRIVER']), `history: ${JSON.stringify(actions)}`);
    // The key is released afterwards: a later cancel (e.g. after a failed save) is not locked out.
    await f.sandbox.submitDeliveryCancel('receipt', 'r9');
    assert(calls.length === 2, 'the in-flight key is released when the first cancel finishes');
    // An empty reason never leaves the key stuck.
    reasonBox.value = '';
    await f.sandbox.submitDeliveryCancel('receipt', 'r9');
    reasonBox.value = 'again';
    await f.sandbox.submitDeliveryCancel('receipt', 'r9');
    assert(calls.length === 3, 'a validation stop releases the key too');
  });

  // ---------------------------------------------------------------- src-main-57#3
  const auditFacts = (logs, serverMode) => {
    const f = fixture(admin);
    f.state.currentView = 'audit';
    f.sandbox.refreshServerAuditLogs = () => {};
    if (serverMode) { f.sandbox.isServerModeEnabled = () => true; f.state.serverLogs = logs; } else { f.state.logs = logs; }
    const html = String(f.run('renderAuditView()'));
    return Array.from((html.split('class="audit-facts"')[1] || '').split('</dl>')[0].matchAll(/<dt>([^<]*)<\/dt><dd>([^<]*)<\/dd>/g), m => `${m[1]} ${m[2]}`);
  };
  const log = (id, action, resourceId, minute = 0) => ({ id, action, resourceId, date: new Date(Date.UTC(2026, 10, 20, 10, minute)).toISOString(), userId: 'admin', userName: 'Owner', category: 'data', severity: 'info', description: `${action} ${resourceId}`, metadata: {} });
  await check('src-main-57#3 audit summary counts the local trail\'s Create/Update like create/update, once per save', () => {
    // A customer created, edited and deleted through addRecord/updateRecord/deleteRecord (capitalized only).
    const local = auditFacts([log('l3', 'Delete', 'cust_1', 3), log('l2', 'Update', 'cust_1', 2), log('l1', 'Create', 'cust_1', 1)]);
    assert(JSON.stringify(local) === JSON.stringify(['Records available to you 3', 'Creates 1', 'Updates 1', 'Deletes 1']), JSON.stringify(local));
    // A form save writes both spellings for the same record: one create, two edits, not two creates and four edits.
    const form = auditFacts([
      log('f1', 'Create', 'receipt_1', 1), log('f2', 'create', 'receipt_1', 1),
      log('f3', 'Update', 'receipt_1', 2), log('f4', 'update', 'receipt_1', 2),
      log('f5', 'Update', 'receipt_1', 3), log('f6', 'update', 'receipt_1', 3)
    ]);
    assert(JSON.stringify(form) === JSON.stringify(['Records available to you 6', 'Creates 1', 'Updates 2', 'Deletes 0']), JSON.stringify(form));
  });

  // ---------------------------------------------------------------- lens-dates-time#3
  await check('lens-dates-time#3 audit and permissions export files are named with the local (Tripoli) day', async () => {
    const f = fixture(admin);
    const fixed = Date.parse('2026-11-22T00:30:00+02:00');  // 00:30 local on 22 Nov = 22:30 UTC on 21 Nov
    const RealDate = f.run('Date');
    const FrozenDate = class extends RealDate {
      constructor(...args) { if (args.length) super(...args); else super(fixed); }
      static now() { return fixed; }
    };
    const names = [];
    f.sandbox.downloadFile = (content, name) => { names.push(name); return true; };
    f.sandbox.loadAuditLogsForExport = async () => [log('a1', 'create', 'x')];
    f.state.users = [admin, { id: 'u2', name: 'Sara Ali', role: 'Employee', permissions: {} }];
    f.sandbox.Date = FrozenDate;
    try {
      await f.sandbox.exportAuditLogs('csv');
      await f.sandbox.exportAuditLogs('json');
      await f.sandbox.backupAuditLogs();
      f.sandbox.exportUserPermissions('u2');
    } finally {
      f.sandbox.Date = RealDate;
    }
    const expected = ['audit-logs-2026-11-22.csv', 'audit-logs-2026-11-22.json', 'audit-logs-backup-2026-11-22.json', 'permissions-sara-ali-2026-11-22.json'];
    assert(JSON.stringify(names) === JSON.stringify(expected), `file names: ${JSON.stringify(names)}`);
  });

  for (const line of results) console.log(line);
  console.log(failed ? `\n${failed} check(s) FAILED` : `\nall ${results.length} checks passed`);
  process.exit(failed ? 1 : 0);
})().catch(error => { console.error(error); process.exit(1); });
