#!/usr/bin/env node
// Bug hunt group w01-views-home-receipts: regressions in src/12-views.js found by the deep scan.
//   src-main-54#1  render() wrote a picked file's C:\fakepath value back onto the new file input:
//                  the browser throws, so icons, sync status and the rest of the restore were skipped.
//   src-main-55#1  Home showed the receipts total ("Remaining (vs receipts)") and Top Customers spend
//                  to a user without analytics.viewFinancials.
//   src-main-55#3  Home's progress rows printed money as bare numbers ("1,234.5 / 1,334.5").
//   src-main-55#4  Customer card numbers counted only the loaded page, so they changed on Load more.
//   src-main-55#5  Receipt cards showed collect, transfer, split-payment and history buttons that a
//                  view-only user's click only answers with "Access Denied".
// Run: node scripts/bughunt/views-home-receipts.test.js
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
const employee = permissions => ({ id: 'emp1', name: 'Staff', role: 'Employee', permissions });

(async () => {
  // ---------------------------------------------------------------- src-main-54#1
  await check('src-main-54#1 a same-view render with a picked file keeps going: no InvalidStateError, icons and sync status run, a typed field is restored', () => {
    const f = fixture(admin);
    const { sandbox, run, state } = f;
    delete sandbox.render;  // the helper's stub hides the real render(); the context still holds it
    const realRender = run('render');
    // A spec-shaped input: a file input's value can only be set to ''.
    const input = (id, type, value, defaultValue) => {
      const el = { id, type, tagName: 'INPUT', defaultValue, checked: false, defaultChecked: false, _v: value, focus() {} };
      Object.defineProperty(el, 'value', {
        get() { return this._v; },
        set(v) {
          if (this.type === 'file' && v !== '') throw new Error("InvalidStateError: Failed to set the 'value' property on 'HTMLInputElement'");
          this._v = v;
        }
      });
      return el;
    };
    const before = [input('studio-wallet-receipt-1', 'file', 'C:\\fakepath\\receipt.jpg', ''), input('later-amount', 'text', '150', '')];
    const after = { 'studio-wallet-receipt-1': input('studio-wallet-receipt-1', 'file', '', ''), 'later-amount': input('later-amount', 'text', '', '') };
    const viewContainer = { _html: '', querySelectorAll: sel => (sel.startsWith('input[id]') ? before : []) };
    Object.defineProperty(viewContainer, 'innerHTML', { get() { return this._html; }, set(v) { this._html = v; } });
    const app = { offsetHeight: 800, style: { setProperty() {}, removeProperty() {} }, classList: { add() {}, remove() {} },
      innerHTML: 'x', querySelector: sel => (sel === '#workspace-view-content' ? viewContainer : null), querySelectorAll: () => [] };
    sandbox.document.getElementById = id => (id === 'app' ? app : (after[id] || null));
    const errors = [];
    sandbox.console.error = (...args) => errors.push(args.map(String).join(' '));
    let icons = 0;
    let syncStatus = 0;
    run('IconQueue').schedule = () => { icons += 1; };
    sandbox.renderSyncStatus = () => { syncStatus += 1; };
    sandbox.renderView = () => '<div>busy: Sending the photo…</div>';
    state.currentView = 'customers';
    run("_lastRenderedView = 'customers'; _lastRenderedUserId = 'admin'; _lastFrameTab = ''; _lastViewHTML = '<div>before</div>'; _renderInProgress = false;");
    realRender();
    assert(errors.length === 0, `before: render() logged ${JSON.stringify(errors)}`);
    assert(icons === 1 && syncStatus === 1, `icons scheduled ${icons}, sync status ${syncStatus}`);
    assert(after['later-amount'].value === '150', `the typed amount after the file input is restored: "${after['later-amount'].value}"`);
    assert(after['studio-wallet-receipt-1'].value === '', 'the new file input stays empty');
    assert(viewContainer.innerHTML.includes('Sending the photo'), 'the new HTML is in');
  });

  // ---------------------------------------------------------------- src-main-55#1 / #3
  function homeFixture(user) {
    const f = fixture(user);
    f.state.currentView = 'analytics';
    f.state.customers = [{ id: 'c1', name: 'Cust One', createdBy: 'admin' }];
    f.state.receipts = [
      { id: 'r1', customerId: 'c1', status: 'Paid', amountUSD: 1234.5, amountLocal: 6172.5, exchangeRate: 5, createdBy: 'admin', createdAt: '2026-11-01T10:00:00.000Z' },
      { id: 'r2', customerId: 'c1', status: 'Not Paid', amountUSD: 100, amountLocal: 500, exchangeRate: 5, createdBy: 'admin', createdAt: '2026-11-02T10:00:00.000Z' }
    ];
    f.state.ads = [{ id: 'a1', customerId: 'c1', amountUSD: 250, status: 'Active', createdBy: 'admin', createdAt: '2026-11-03T10:00:00.000Z' }];
    return f;
  }
  const progressRow = (html, label) => {
    const at = html.indexOf(`>${label}</span>`);
    if (at < 0) return null;
    return text(html.slice(at + label.length + 8, html.indexOf('</div>', at)));
  };

  await check('src-main-55#1 Home without analytics.viewFinancials shows no receipts total and no customer spend', () => {
    for (const perms of [['view'], ['view', 'viewSensitive']]) {
      const f = homeFixture(employee({ analytics: perms, receipts: ['view'], customers: ['view'], ads: ['view'] }));
      const html = String(f.run('renderAnalyticsView()'));
      assert(html.includes('Receipts &amp; Transfers') || html.includes('Receipts & Transfers'), 'the counts panel still shows');
      assert(!html.includes('Receipts Volume'), 'the KPI is hidden (as before)');
      assert(!html.includes('Remaining (vs receipts)'), `before (${perms}): ${progressRow(html, 'Remaining (vs receipts)')}`);
      assert(!/1,334\.5|1334\.5/.test(html), `the receipts total is nowhere on the page (${perms})`);
      assert(!html.includes('Top Customers (Spend)'), `before (${perms}): Top Customers spend shown`);
      assert(html.includes('Delivery completion'), 'the delivery count row stays');
    }
  });

  await check('src-main-55#1 an admin and a viewFinancials+viewSensitive user still see both', () => {
    for (const user of [admin, employee({ analytics: ['view', 'viewFinancials', 'viewSensitive'], receipts: ['view'], customers: ['view'], ads: ['view'] })]) {
      const html = String(homeFixture(user).run('renderAnalyticsView()'));
      assert(html.includes('Remaining (vs receipts)'), `${user.role}: Remaining row`);
      assert(html.includes('Top Customers (Spend)'), `${user.role}: Top Customers`);
    }
  });

  await check('src-main-55#3 Home progress rows write money as $ with two decimals; the delivery row stays a count', () => {
    const html = String(homeFixture(admin).run('renderAnalyticsView()'));
    const rows = {
      collected: progressRow(html, 'Collected (Receipts)'),
      pending: progressRow(html, 'Pending (Receipts)'),
      adRevenue: progressRow(html, 'Ad Revenue (all time)'),
      remaining: progressRow(html, 'Remaining (vs receipts)'),
      delivery: progressRow(html, 'Delivery completion')
    };
    assert(rows.collected === '$1,234.50 / $1,334.50', `before: ${JSON.stringify(rows)}`);
    assert(rows.pending === '$100.00 / $1,334.50', `pending: ${rows.pending}`);
    assert(rows.adRevenue === '$250.00 / $250.00', `ad revenue: ${rows.adRevenue}`);
    assert(rows.remaining === '$100.00 / $1,334.50', `remaining: ${rows.remaining}`);
    assert(rows.delivery === '0 / 1', `delivery count: ${rows.delivery}`);
  });

  await check('src-main-55#3 with no receipts a money row never prints an invented $1.00 total', () => {
    const f = homeFixture(admin);
    f.state.receipts = [];
    f.state.ads = [];
    const html = String(f.run('renderAnalyticsView()'));
    assert(progressRow(html, 'Collected (Receipts)') === '$0.00 / $0.00', progressRow(html, 'Collected (Receipts)'));
    assert(progressRow(html, 'Remaining (vs receipts)') === '$0.00 / $0.00', progressRow(html, 'Remaining (vs receipts)'));
    assert(!html.includes('NaN'), 'no NaN');
  });

  // ---------------------------------------------------------------- src-main-55#4
  await check('src-main-55#4 customer numbers count the whole filtered list, so Load more never renumbers a card', () => {
    const f = fixture(admin);
    f.state.currentView = 'customers';
    f.state.customerSearch = '';
    f.state.customerSort = 'newest';
    f.state.customerFinancialFilter = 'all';
    f.state.customers = Array.from({ length: 60 }, (_, i) => ({
      id: `c${i + 1}`, name: `Customer ${i + 1}`, createdBy: 'admin',
      _created: Date.UTC(2026, 0, 1) + i * 86400000, joinDate: new Date(Date.UTC(2026, 0, 1) + i * 86400000).toISOString()
    }));
    // Each card: <div class="glass-panel … transition-transform" data-customer-id="cN"> … dir="ltr">#N</span>
    const numbers = html => {
      const map = {};
      for (const m of String(html).matchAll(/transition-transform" data-customer-id="([^"]+)">[\s\S]*?dir="ltr">#(\d+)<\/span>/g)) map[m[1]] = Number(m[2]);
      return map;
    };
    const page1 = String(f.run('renderCustomersView()'));
    const n1 = numbers(page1);
    assert(Object.keys(n1).length === 50, `found the 50 cards of page 1: ${Object.keys(n1).length}`);
    assert(n1.c60 === 60, `before: the newest of 60 customers is #${n1.c60}`);
    assert(n1.c11 === 11 && !Object.values(n1).includes(1), `before: c11 is #${n1.c11} and #1 is on page 1`);
    f.run('_customersShowLimit += CUSTOMERS_PAGE_SIZE');
    const page2 = String(f.run('renderCustomersView()'));
    const ids2 = Array.from(page2.matchAll(/dir="ltr">#(\d+)<\/span>/g), m => Number(m[1]));
    assert(ids2.length === 60 && ids2[0] === 60 && ids2[59] === 1, `after Load more: ${ids2.length} cards, first #${ids2[0]}, last #${ids2[59]}`);
    const page1Nums = Array.from(page1.matchAll(/dir="ltr">#(\d+)<\/span>/g), m => Number(m[1]));
    assert(JSON.stringify(page1Nums) === JSON.stringify(ids2.slice(0, page1Nums.length)), 'the first page keeps its numbers');
  });

  // ---------------------------------------------------------------- src-main-55#5
  function receiptsFixture(user) {
    const f = fixture(user);
    f.state.currentView = 'receipts';
    f.state.customers = [{ id: 'c1', name: 'Cust One', createdBy: 'admin' }, { id: 'c2', name: 'Cust Two', createdBy: 'admin' }];
    f.state.receipts = [{
      id: 'r1', customerId: 'c1', status: 'Paid', amountUSD: 100, amountLocal: 500, exchangeRate: 5, paymentMethod: 'cash',
      payments: [{ method: 'cash', amount: 500 }], collected: true, collectedAmount: 500, collectedAt: '2026-11-02T10:00:00.000Z', collectedBy: 'admin',
      createdBy: 'admin', createdAt: '2026-11-01T10:00:00.000Z', updatedAt: '2026-11-03T10:00:00.000Z',
      editHistory: [{ at: '2026-11-03T10:00:00.000Z', by: 'admin', changes: {} }],
      transfers: [{ id: 't1', toCustomerId: 'c2', amountUSD: 10, date: '2026-11-04T10:00:00.000Z' }]
    }];
    return f;
  }
  const deadHandlers = ['manageSplitPayments(', 'openCollectReceiptModal(', 'uncollectReceipt(', 'showReceiptTransferModal(', 'showReceiptTransferHistory(', 'showReceiptEditHistory('];

  await check('src-main-55#5 a view-only receipts user gets no collect, transfer, split-payment or history buttons', () => {
    const html = String(receiptsFixture(employee({ receipts: ['view'], customers: ['view'] })).run('renderReceiptsView()'));
    assert(html.includes('id="receipts-grid"') && html.includes('r1'), 'the receipt card is drawn');
    const shown = deadHandlers.filter(h => html.includes(`onclick="${h}`) || html.includes(`onclick="${h.replace('(', '(\'')}`));
    assert(shown.length === 0, `before: dead buttons ${JSON.stringify(shown)}`);
    assert(/1 edit\b/.test(text(html)), 'the edit count is still shown, as plain text');
    assert(text(html).includes('Edited:'), 'the Edited date stays');
  });

  await check('src-main-55#5 each button comes back with exactly the permission its handler checks; an admin sees all', () => {
    const cases = [
      [{ receipts: ['view', 'markCollected'] }, ['openCollectReceiptModal(', 'uncollectReceipt(']],
      [{ receipts: ['view', 'transfer'] }, ['showReceiptTransferModal(']],
      [{ receipts: ['view', 'viewHistory'] }, ['showReceiptTransferHistory(', 'showReceiptEditHistory(']],
      [{ receipts: ['view', 'edit'] }, ['manageSplitPayments(']]
    ];
    for (const [perms, expected] of cases) {
      const html = String(receiptsFixture(employee({ ...perms, customers: ['view'] })).run('renderReceiptsView()'));
      const shown = deadHandlers.filter(h => html.includes(h));
      assert(JSON.stringify(shown.sort()) === JSON.stringify(expected.slice().sort()), `${JSON.stringify(perms)} shows ${JSON.stringify(shown)}`);
    }
    const html = String(receiptsFixture(admin).run('renderReceiptsView()'));
    const shown = deadHandlers.filter(h => html.includes(h));
    assert(shown.length === deadHandlers.length, `admin sees ${JSON.stringify(shown)}`);
  });

  results.forEach(line => console.log(line));
  console.log(failed ? `\n${failed} check(s) failed` : '\nall checks passed');
  process.exit(failed ? 1 : 0);
})();
