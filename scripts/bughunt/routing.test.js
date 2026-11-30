#!/usr/bin/env node
// Bug hunt w04-routing (src-main-49#5, src-main-49#2, src-main-75#4, src-main-75#3).
//  1. openAddress pushed a second identical history entry when the section was already on screen
//     (the Clothes sidebar's current line): the next Back press did nothing.
//  2. Command palette results kept an earlier relationship filter (receipt customer/record, ad
//     receipt, page owner), so the found record was filtered out of its list.
//  3. A Delivery-role driver without deliveries permissions reloading /deliveries was sent to
//     /delivery by init() (and by the sign-in restore), though the router and nav allow the tab.
//  4. A ?sys_connect= link was dropped by init()'s address rewrite before it was read, so a
//     signed-in local user got no confirmation and sync never turned on.
// Loads the authoritative src/ fragments (never the generated bundles). Exits 1 on any failed check.
const loadBrowserSource = require('../helpers/load-browser-source.js');

let failures = 0;
function check(name, ok, detail = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok || !detail ? '' : ` -- ${detail}`}`);
  if (!ok) failures += 1;
}

// History as an entry list with an index, so duplicate entries are visible.
function addressBar(sandbox, url) {
  const loc = sandbox.window.location;
  const move = next => {
    const u = new URL(String(next), 'http://localhost');
    loc.pathname = u.pathname; loc.search = u.search; loc.href = u.href;
  };
  const history = {
    entries: [], index: -1, state: null,
    replaceState(value, _title, next) { move(next); this.state = value; this.entries[this.index] = loc.pathname + loc.search; },
    pushState(value, _title, next) {
      move(next); this.state = value;
      this.entries = this.entries.slice(0, this.index + 1);
      this.entries.push(loc.pathname + loc.search); this.index += 1;
    },
    back() {}, go() {}
  };
  sandbox.URLSearchParams = URLSearchParams;
  sandbox.window.history = history;
  history.pushState(null, '', url);
  return history;
}

// The real init() in local mode with a stored session for `user`.
async function bootLocal({ user, url }) {
  const fixture = loadBrowserSource();
  const { sandbox, state, run } = fixture;
  const history = addressBar(sandbox, url);
  state.users = [user];
  state.currentUser = null;
  state.serverModeOverride = 'local';
  const asked = [];
  Object.assign(sandbox, {
    initIndexedDB: async () => null, loadState: () => null, apiHealthCheck: async () => false,
    setupMobileRuntime: async () => {}, updateMobileServerReachability() {}, removeMobileConnectivityNotice() {},
    setMobileColdStartBlocked() {}, sanitizeAllCollectionsForRendering: async () => {}, migrateOldDataFormats() {},
    ensureUsersHavePasswordHashes: async () => {}, maybeShowLocalDataDurabilityReminder() {},
    appConfirm: async message => { asked.push(message); return true; },
    atob: value => Buffer.from(String(value), 'base64').toString('binary'), URL,
    startCloudSync() {}  // no network: the test reads state.cloudConfig
  });
  run('SessionManager').getSession = () => (user ? { userId: user.id } : null);
  try { await run('init()'); } catch (error) { check(`init() ran for ${url}`, false, error && error.stack); }
  return { ...fixture, history, asked };
}

(async () => {
  // ---- 1. openAddress on the address already shown ----
  {
    const { sandbox, run } = loadBrowserSource();
    const history = addressBar(sandbox, '/clothes-system?tab=dashboard');
    run("openAddress('clothes-system', 'tab=orders')");
    check('openAddress: a new section pushes its own entry',
      JSON.stringify(history.entries) === JSON.stringify(['/clothes-system?tab=dashboard', '/clothes-system?tab=orders']),
      JSON.stringify(history.entries));
    run("openAddress('clothes-system', 'tab=orders')");
    check('openAddress: the section already on screen adds no duplicate entry',
      JSON.stringify(history.entries) === JSON.stringify(['/clothes-system?tab=dashboard', '/clothes-system?tab=orders']),
      JSON.stringify(history.entries));
    check('openAddress: the current entry still carries {view}', history.state && history.state.view === 'clothes-system',
      JSON.stringify(history.state));
  }

  // ---- 2. Palette results clear the relationship filters ----
  {
    const { sandbox, state, run } = loadBrowserSource();
    addressBar(sandbox, '/receipts?customer=cust_a');
    state.customers = [{ id: 'cust_a', name: 'Ahmed' }, { id: 'cust_b', name: 'Basma Omar' }];
    state.receipts = [{ id: 'rcpt_b1', customerId: 'cust_b', finalReceiptNo: '2050' }];
    state.pages = [{ id: 'pg_1', name: 'Zahra Store', ownerId: 'cust_b' }];
    state.ads = [{ id: 'ad_b', customerId: 'cust_b', serialNumber: 'B-88', pageId: 'pg_1' }];
    const pick = (term, prefix) => run('getCommandPaletteEntityCommands')(term).find(item => item.id.startsWith(prefix));

    state.currentView = 'receipts';
    state.receiptCustomerFilter = 'cust_a';
    state.receiptRecordFilter = 'rcpt_a1';
    const receipt = pick('2050', 'entity-receipt-');
    check('palette: receipt 2050 is found', !!receipt);
    if (receipt) receipt.action();
    check('palette receipt: the customer and record links are cleared',
      state.receiptCustomerFilter === '' && state.receiptRecordFilter === '' && state.receiptSearch === '2050',
      `customer=${state.receiptCustomerFilter} record=${state.receiptRecordFilter} search=${state.receiptSearch}`);
    check('palette receipt: the address carries no stale customer link',
      !/customer=|receipt=/.test(sandbox.window.location.search), sandbox.window.location.search);

    state.adReceiptFilter = 'rcpt_a1';
    const ad = pick('B-88', 'entity-ad-');
    check('palette: ad B-88 is found', !!ad);
    if (ad) ad.action();
    check('palette ad: the receipt link is cleared', state.adReceiptFilter === '' && state.adSearch === 'B-88',
      `adReceiptFilter=${state.adReceiptFilter} adSearch=${state.adSearch}`);
    const listed = run('getFilteredAds')().map(item => item.id);
    check('palette ad: the found ad is listed', listed.includes('ad_b'), JSON.stringify(listed));

    state.pageOwnerFilter = 'needs-owner';
    const page = pick('Zahra', 'entity-page-');
    check('palette: page Zahra Store is found', !!page);
    if (page) page.action();
    check('palette page: the owner filter is reset', state.pageOwnerFilter === 'all' && state.pageSearch === 'Zahra Store',
      `pageOwnerFilter=${state.pageOwnerFilter} pageSearch=${state.pageSearch}`);
  }

  // ---- 3. A driver reloading /deliveries stays there ----
  const driver = { id: 'drv1', role: 'Delivery', name: 'Driver', permissions: { ads: ['viewOwn'] } };
  {
    const { state, sandbox } = await bootLocal({ user: driver, url: '/deliveries' });
    check('driver reload on /deliveries stays on Deliveries', state.currentView === 'deliveries',
      `view=${state.currentView} address=${sandbox.window.location.pathname}`);
    check('driver reload keeps the /deliveries address', sandbox.window.location.pathname === '/deliveries',
      sandbox.window.location.pathname);
  }
  {
    const { run } = loadBrowserSource();
    check('sign-in restore: a driver may open deliveries', run('getAllowedPostLoginView')(driver, 'deliveries') === 'deliveries');
    check('sign-in restore: a driver may open the delivery dashboard', run('getAllowedPostLoginView')(driver, 'delivery-dashboard') === 'delivery-dashboard');
    const employee = { id: 'e1', role: 'Employee', permissions: { ads: ['viewOwn'] } };
    check('sign-in restore: an employee without permission still may not open deliveries', run('getAllowedPostLoginView')(employee, 'deliveries') === null);
  }

  // ---- 4. sys_connect with a signed-in local session ----
  const link = Buffer.from(JSON.stringify({ endpoint: 'https://sync.example.com/b/123', apiKey: 'k-123' })).toString('base64');
  const admin = { id: 'admin', role: 'Admin', name: 'Admin', permissions: {} };
  {
    const { state, sandbox, history, asked } = await bootLocal({ user: admin, url: `/settings?sys_connect=${encodeURIComponent(link)}` });
    check('sys_connect signed in: the confirmation is asked', asked.length === 1, `asked=${asked.length}`);
    check('sys_connect signed in: sync is enabled after the confirmation',
      !!(state.cloudConfig && state.cloudConfig.enabled && state.cloudConfig.endpoint === 'https://sync.example.com/b/123'),
      JSON.stringify(state.cloudConfig));
    check('sys_connect signed in: the link is gone from the address', !/sys_connect/.test(sandbox.window.location.search),
      sandbox.window.location.search);
    check('sys_connect signed in: no duplicate history entry', history.entries.length === 1, JSON.stringify(history.entries));
  }
  {
    const { state, asked } = await bootLocal({ user: null, url: `/?sys_connect=${encodeURIComponent(link)}` });
    check('sys_connect signed out: still asked and enabled', asked.length === 1 && !!(state.cloudConfig && state.cloudConfig.enabled),
      `asked=${asked.length} config=${JSON.stringify(state.cloudConfig)}`);
  }

  if (failures) {
    console.log(`\n${failures} check(s) failed.`);
    process.exit(1);
  }
  console.log('\nAll routing checks passed.');
})().catch(error => { console.error(error); process.exit(1); });
