#!/usr/bin/env node
// Tracking screens, the shared groundwork (2026-12-10):
//  - src/12e-tracking-core.js: the day helpers and the dispatcher of the three lazy views;
//  - the startup side: routes, who may open the views, the loading card, the Statement opener,
//    the open-alerts count (officeAlertsPulse) and its reset at sign-out;
//  - the admin backup tools moved to admin-tools.js: the stubs with the old names load it first.
// Loads the authoritative src/ fragments (main manifest, then lazy files as a test needs them).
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
const tick = () => new Promise(resolve => setImmediate(resolve));

function fixture() {
  const f = loadBrowserSource();
  f.notes = [];
  f.sandbox.showNotification = (title, body, kind, action) => { f.notes.push({ title, body, kind, action }); };
  f.renders = 0;
  f.sandbox.render = () => { f.renders += 1; };
  f.sandbox.window.__albayanInitSettled = true;
  // The app escapes through a DOM node; the sandbox has none.
  f.run("Security.escapeHtml = s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\"/g, '&quot;').replace(/'/g, '&#39;')");
  return f;
}
const employee = permissions => ({ id: 'emp1', name: 'Sara', role: 'Employee', permissions });

(async () => {
  // ---- 1. day helpers -------------------------------------------------------------------------
  {
    const f = fixture();
    f.run(src('12e-tracking-core.js'));
    const key = v => f.sandbox.trackingDayKey(v);
    check('a plain day is that calendar day', key('2026-11-19') === '2026-11-19');
    check('a day written as midnight UTC is that calendar day', key('2026-11-19T00:00:00.000Z') === '2026-11-19' && key('2026-11-19T00:00:00Z') === '2026-11-19');
    const local = new Date(2026, 10, 19, 23, 30);
    check('a real timestamp falls on its local day', key(local.toISOString()) === '2026-11-19', key(local.toISOString()));
    check('milliseconds and Date objects are read', key(local.getTime()) === '2026-11-19' && key(local) === '2026-11-19');
    check('nothing readable gives an empty key', key('') === '' && key(null) === '' && key(undefined) === '' && key('not a date') === '');
    check('an impossible plain day is refused, not rolled over', key('2026-02-31') === '', key('2026-02-31'));
    const shift = (d, n) => f.sandbox.trackingShiftDay(d, n);
    check('the next day crosses a month end', shift('2026-11-30', 1) === '2026-12-01', shift('2026-11-30', 1));
    check('the day before crosses a year start', shift('2027-01-01', -1) === '2026-12-31', shift('2027-01-01', -1));
    check('a bad day key shifts to nothing', shift('yesterday', 1) === '');
    const time = v => f.sandbox.trackingTime(v);
    check('sorting time: a plain day is its local midnight', time('2026-11-19') === new Date(2026, 10, 19).getTime());
    check('sorting time: unreadable values sort first', time('') === 0 && time('junk') === 0 && time(null) === 0);
    check('sorting time: a timestamp keeps its moment', time(local.toISOString()) === local.getTime());
  }

  // ---- 2. routes and who may open the views -------------------------------------------------
  {
    const f = fixture();
    const paths = f.run('VIEW_TO_PATH');
    check('the three views have addresses', paths.today === '/today' && paths.alerts === '/alerts' && paths.statement === '/statement');
    const main = fs.readFileSync(path.join(root, 'server/main.py'), 'utf8');
    check('the server serves the app on those addresses', ['"/today"', '"/alerts"', '"/statement"'].every(p => main.includes(p)));
    const may = (user, view) => f.sandbox.userCanAccessView(user, view);
    check('receipts view opens the summary and the alerts', may(employee({ receipts: ['view'] }), 'today') && may(employee({ receipts: ['viewOwn'] }), 'alerts'));
    check('without receipts neither opens', !may(employee({ customers: ['view'] }), 'today') && !may(employee({ customers: ['view'] }), 'alerts'));
    check('customers view opens the statement page', may(employee({ customers: ['view'] }), 'statement') && !may(employee({ receipts: ['view'] }), 'statement'));
    check('an Admin opens all three', ['today', 'alerts', 'statement'].every(v => may({ id: 'a', role: 'Admin', permissions: {} }, v)));
    check('they are not platform-admin-only views', ['today', 'alerts', 'statement'].every(v => !f.run('PLATFORM_ADMIN_ONLY_VIEWS').has(v)));
    f.state.currentUser = employee({ receipts: ['view'] });
    check('the shell offers Daily summary and Alerts with receipts view', f.sandbox.shellCanOpen('today') && f.sandbox.shellCanOpen('alerts'));
    f.state.currentUser = { id: 'd1', name: 'Driver', role: 'Delivery', permissions: {} };
    check('a driver is offered neither', !f.sandbox.shellCanOpen('today') && !f.sandbox.shellCanOpen('alerts'));
    f.state.language = 'ar';
    check('the views are titled in Arabic', f.sandbox.getWorkspaceViewTitle('today') === 'ملخص اليوم' && f.sandbox.getWorkspaceViewTitle('alerts') === 'التنبيهات' && f.sandbox.getWorkspaceViewTitle('statement') === 'كشف حساب');
  }

  // ---- 3. the view before and after the bundle is here -----------------------------------------
  {
    const f = fixture();
    let asked = 0;
    f.sandbox.ensureAdminToolsLoaded = () => { asked += 1; return Promise.resolve(); };
    f.sandbox.preloadAdminToolsForCurrentUser = () => {};
    f.state.currentView = 'today';
    const card = f.sandbox.renderView();
    check('before the bundle: the bundle is asked for and a loading card is drawn', asked === 1 && card.includes('Loading…') && !card.includes('Control Center'), card.slice(0, 200));
    f.run("_adminToolsBundleState = 'failed'");
    const failedCard = f.sandbox.renderView();
    check('a failed download says this screen (not the Control Center) and offers Retry', failedCard.includes("Couldn't load this screen") && failedCard.includes('retryAdminToolsLoad()'));
    f.state.currentView = 'control-center';
    check('the Control Center keeps its own words', f.sandbox.renderView().includes("Couldn't load the Control Center"));
    check('the bundle redraws these views on arrival and on failure',
      ['today', 'alerts', 'statement'].every(v => f.run('_ADMIN_TOOLS_VIEWS').has(v) && f.run('_ADMIN_TOOLS_CARD_VIEWS').has(v)));
    f.run(src('12e-tracking-core.js'));
    const drawn = [];
    f.sandbox.renderTodayView = () => { drawn.push('today'); return 'T'; };
    f.sandbox.renderStatementView = () => { drawn.push('statement'); return 'S'; };
    f.sandbox.renderOfficeAlertsView = () => { drawn.push('alerts'); return 'A'; };
    const out = ['today', 'statement', 'alerts'].map(v => { f.state.currentView = v; return f.sandbox.renderView(); });
    check('with the bundle each view draws its own screen', out.join('') === 'TSA' && drawn.join() === 'today,statement,alerts', drawn.join());
    const resets = [];
    f.sandbox.todayReset = () => resets.push('today');
    f.sandbox.statementReset = () => resets.push('statement');
    f.sandbox.officeAlertsReset = () => resets.push('alerts');
    f.sandbox.trackingReset();
    check('trackingReset clears all three screens', resets.join() === 'today,statement,alerts');
  }

  // ---- 4. the Statement opener and the customer row button -----------------------------------
  {
    const f = fixture();
    const went = [];
    f.sandbox.navigateTo = view => { went.push(view); };
    f.sandbox.openCustomerStatement('c"1');
    check('the opener keeps the id as data and goes to the statement', f.run('_statementCustomerId') === 'c"1' && went.join() === 'statement');
    const customer = { id: 'c"1', name: 'Mona', platform: 'Phone' };
    f.state.customers = [customer];
    const stats = f.sandbox.getCustomerStats(customer.id, f.sandbox.buildCustomerStatsIndex());  // the card's own figures
    const row = meta => f.sandbox.shellCustomerRow(customer, stats, '', meta);
    const withBalance = row({ canSeeBalance: true });
    check('the customer row offers Statement to a person who may see balances',
      withBalance.includes('data-record-action="customerStatement"') && withBalance.includes('onclick="openCustomerStatement(this.dataset.recordId)"') && withBalance.includes('data-record-id="c&quot;1"'), withBalance.slice(0, 300));
    check('and not without the balance permission', !row({ canSeeBalance: false }).includes('customerStatement'));
    f.state.currentUser = employee({ customers: ['view', 'viewBalance'] });
    check('nor without the receipts screen', !row({ canSeeBalance: true }).includes('customerStatement'));
  }

  // ---- 5. the open-alerts count -----------------------------------------------------------------
  {
    const f = fixture();
    const calls = [];
    let answer = { openCount: 2 };
    f.sandbox.apiJson = async (pathname, options) => { calls.push(`${options?.method} ${pathname}`); if (answer instanceof Error) throw answer; return answer; };
    const pulse = () => f.sandbox.officeAlertsPulse();
    const count = () => f.run('_officeAlerts.open');
    await pulse();
    check('local mode never asks the server', calls.length === 0);
    f.sandbox.isServerModeEnabled = () => true;
    f.state.currentView = 'more';
    await pulse();
    check('the first read stores the count without a toast and redraws the More page', count() === 2 && f.notes.length === 0 && f.renders === 1 && calls[0] === 'GET /api/office-alerts/pulse', JSON.stringify([count(), f.notes, f.renders, calls]));
    await pulse();
    check('an unchanged count does nothing', f.renders === 1 && f.notes.length === 0);
    answer = { openCount: 5 };
    const seen = [];
    f.sandbox.officeAlertsOnPulse = open => seen.push(open);
    await pulse();
    const note = f.notes[0];
    check('a grown count tells the person, offers Open and tells the alerts screen',
      count() === 5 && f.notes.length === 1 && note.kind === 'warning' && note.body === '5 alerts are open.' && note.action && note.action.label === 'Open' && seen.join() === '5', JSON.stringify(f.notes));
    const went = [];
    f.sandbox.navigateTo = view => went.push(view);
    note.action.run();
    check('the toast opens the alerts', went.join() === 'alerts');
    answer = { openCount: 1 };
    await pulse();
    check('a smaller count is stored without a toast', count() === 1 && f.notes.length === 1 && seen.join() === '5,1');
    f.state.currentView = 'alerts';
    answer = { openCount: 3 };
    await pulse();
    check('on the alerts screen itself there is no toast, only a redraw', count() === 3 && f.notes.length === 1);
    answer = new Error('offline');
    await pulse();
    check('a failed read keeps the last count and frees the next read', count() === 3 && f.run('_officeAlerts.busy') === false);
    answer = { openCount: 'x' };
    await pulse();
    check('an unreadable count is zero, never NaN', count() === 0);
    // a slow answer for a person who signed out meanwhile is dropped
    let release;
    f.sandbox.apiJson = () => new Promise(resolve => { release = resolve; });
    const slow = pulse();
    await tick();
    const second = pulse();
    await second;
    check('one read at a time', f.run('_officeAlerts.busy') === true);
    f.state.currentUser = { id: 'other', role: 'Admin', permissions: {} };
    release({ openCount: 9 });
    await slow;
    check("another account never gets the first one's count", count() === 0 && f.run('_officeAlerts.busy') === false);
    // a driver and a person without receipts never ask
    const quiet = fixture();
    quiet.sandbox.isServerModeEnabled = () => true;
    let asked = 0;
    quiet.sandbox.apiJson = async () => { asked += 1; return { openCount: 4 }; };
    quiet.state.currentUser = { id: 'd1', role: 'Delivery', permissions: {} };
    await quiet.sandbox.officeAlertsPulse();
    quiet.state.currentUser = employee({ customers: ['view'] });
    await quiet.sandbox.officeAlertsPulse();
    check('a driver and a person without receipts never ask', asked === 0);
  }

  // ---- 6. menus show the count; sign-out forgets it ----------------------------------------------
  {
    const f = fixture();
    f.run('_officeAlerts.open = 4');
    const tiles = f.sandbox.shellMoreTiles();
    const ids = tiles.map(t => t.id);
    check('More lists Daily summary and Alerts', ids.includes('today') && ids.includes('alerts'), ids.join());
    check('the Alerts tile carries the open count', tiles.find(t => t.id === 'alerts').sub === '4 open');
    f.state.language = 'ar';
    check('in Arabic too', f.sandbox.shellMoreTiles().find(t => t.id === 'alerts').sub === '4 مفتوحة');
    f.state.language = 'en';
    f.state.currentUser = employee({ receipts: ['view'] });
    const needs = f.sandbox.shellHomeNeeds(f.sandbox.buildCustomerStatsIndex());
    check('the staff Home lists the open alerts', needs.includes('data-attention="alerts"') && needs.includes('alerts are open') && needs.includes("navigateTo('alerts')"), needs.slice(0, 300));
    f.run('_officeAlerts.open = 0');
    check('and not when none is open', !f.sandbox.shellHomeNeeds(f.sandbox.buildCustomerStatsIndex()).includes('data-attention="alerts"'));
    f.run("_officeAlerts.open = 7; _statementCustomerId = 'c1'");
    let reset = 0;
    f.sandbox.trackingReset = () => { reset += 1; };
    f.sandbox.resetAuthenticatedServerCaches();
    check('sign-out forgets the count, the statement customer and the screens', f.run('_officeAlerts.open') === 0 && f.run('_officeAlerts.read') === false && f.run('_statementCustomerId') === '' && reset === 1);
    const sidebar = (() => { f.state.currentUser = { id: 'admin', name: 'Owner', role: 'Admin', permissions: {} }; f.state.currentView = 'receipts'; return f.sandbox.renderSidebar(); })();
    check('the sidebar lists both in Operations', sidebar.includes("navigateTo('today')") && sidebar.includes("navigateTo('alerts')") && !sidebar.includes("navigateTo('statement')"));
    const liveSync = src('10-live-sync.js');
    check('the count is read with the users refresh, never awaited and never on its own timer',
      liveSync.includes('    officeAlertsPulse();  // not awaited') && !/setInterval\([^)]*officeAlertsPulse/.test(liveSync) && !src('12b0-admin-tools-loader.js').includes('setInterval('));
  }

  // ---- 7. the admin backup tools behind their old names ---------------------------------------
  {
    const f = fixture();
    let loads = 0;
    f.sandbox.ensureAdminToolsLoaded = async () => { loads += 1; };
    await f.sandbox.exportData();
    check('without the bundle the press says so instead of doing nothing', loads === 1 && f.notes.length === 1 && f.notes[0].kind === 'error' && f.notes[0].body.includes("Couldn't load this tool"), JSON.stringify(f.notes));
    f.run("_adminToolsBundleState = 'failed'; _adminToolsLastFailureAt = Date.now()");
    await f.sandbox.runDataIntegrityAudit();
    check('a press retries a failed download at once (no cooldown wait)', f.run('_adminToolsBundleState') === 'unloaded' && f.run('_adminToolsLastFailureAt') === 0 && loads === 2);
    const ran = [];
    f.sandbox.exportDataNow = async () => { ran.push('export'); return 'done'; };
    f.sandbox.downloadFullServerBackupNow = async button => { ran.push(['full', button]); };
    f.sandbox.runDataIntegrityAuditNow = async () => { ran.push('audit'); };
    f.notes.length = 0;
    const button = { id: 'b' };
    const result = await f.sandbox.exportData();
    await f.sandbox.downloadFullServerBackup(button);
    await f.sandbox.runDataIntegrityAudit();
    check('with the bundle each old name runs its tool, with its argument', result === 'done' && ran[0] === 'export' && ran[1][0] === 'full' && ran[1][1] === button && ran[2] === 'audit' && f.notes.length === 0, JSON.stringify(ran));
    const actions = src('16-actions-io.js');
    const backup = src('16c-admin-backup.js');
    check('the tools themselves left the startup bundle', !actions.includes('/api/admin/backup/full') && !actions.includes('/api/admin/data-integrity') && backup.includes('/api/admin/backup/full') && backup.includes('/api/admin/data-integrity'));
    check('each tool still refuses a non-admin first', (backup.match(/if \(!isCurrentUserAdmin\(\)\)/g) || []).length >= 3);
    const manifest = JSON.parse(src('manifest.json'));
    check('the new files ship in admin-tools.js, never at startup',
      ['12e-tracking-core.js', '12f-today.js', '12g-statement.js', '12h-office-alerts.js', '16c-admin-backup.js'].every(file => manifest.lazy['admin-tools.js'].includes(file) && !manifest.files.includes(file)));
    // the real tool, loaded on top: a non-admin is refused
    const real = fixture();
    real.run(backup);
    real.state.currentUser = employee({ settings: ['view', 'edit'] });
    await real.sandbox.exportDataNow();
    check('the real export refuses a non-admin', real.notes.length === 1 && real.notes[0].kind === 'error', JSON.stringify(real.notes));
  }

  if (failed) { console.error(`\n${failed} check(s) failed`); process.exit(1); }
  console.log('\nAll tracking groundwork checks passed.');
})().catch(error => { console.error(error); process.exit(1); });
