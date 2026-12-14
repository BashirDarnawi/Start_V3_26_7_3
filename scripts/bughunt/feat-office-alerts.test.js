#!/usr/bin/env node
// Office alerts, the client (2026-12-10): src/12h-office-alerts.js (the "alerts" view) and its one line
// on the owner dashboard (src/12b-control-center.js, getControlCenterAttention).
//  - the list: reading, empty, failed with Try again, loaded, Show older, Open / All, an unreadable answer;
//  - what each kind says in English and Arabic, with and without the record on this device;
//  - Acknowledge (done, 409, no answer), the stale mark from the startup pulse, sign-out;
//  - local mode, the Admin's settings card (ranges, save, 409, the channel line, Check now, 429);
//  - the source rules of the file (handlers, ids, dialogs, timers, Arabic, names).
// Loads the authoritative src/ fragments (main manifest, then the lazy files a test needs), never a bundle.
// The server is a stubbed apiJson built to the contract in .tmp/tracking/spec.md (3a).
const fs = require('fs');
const path = require('path');
const loadBrowserSource = require('../helpers/load-browser-source.js');

const root = path.resolve(__dirname, '../..');
const src = file => fs.readFileSync(path.join(root, 'src', file), 'utf8');
const SOURCE = src('12h-office-alerts.js');
let failed = 0;
function check(name, ok, detail = '') {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${!ok && detail ? ` -- ${String(detail).slice(0, 700)}` : ''}`);
  if (!ok) failed += 1;
}
const tick = () => new Promise(resolve => setImmediate(resolve));
const settle = async () => { for (let i = 0; i < 8; i += 1) await tick(); };
const deferred = () => { const d = {}; d.promise = new Promise((resolve, reject) => { d.resolve = resolve; d.reject = reject; }); return d; };
const httpError = (status, detail, extra = {}) => Object.assign(new Error(detail), { status, payload: { detail } }, extra);
const offline = () => Object.assign(new TypeError('Failed to fetch'), {});
const text = html => String(html).replace(/<[^>]+>/g, ' ').replace(/[\u2066\u2067\u2069]/g, '').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
const count = (html, needle) => String(html).split(needle).length - 1;

const RENDER_LIMIT = 300;
let runaway = false;
const NOW = Date.now();
const HOUR = 3600000;
const DAY = 24 * HOUR;
// "Ends today / tomorrow" is counted from the end date to today (r5 #111), so the ad rows end on days counted from now.
const dayKey = shift => { const now = new Date(NOW); const day = new Date(now.getFullYear(), now.getMonth(), now.getDate() + shift, 12); return `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, '0')}-${String(day.getDate()).padStart(2, '0')}`; };
const TODAY = dayKey(0);
const TOMORROW = dayKey(1);
const ID = letter => `oal_${letter.repeat(40)}`;
const alertRow = (letter, kind, relatedType, relatedId, details, more = {}) => ({
  id: ID(letter), kind, relatedType, relatedId, details, firstAt: NOW - 5 * HOUR, lastAt: NOW - HOUR,
  resolvedAt: null, acknowledgedAt: null, acknowledgedBy: null, version: 1, ...more
});
const sample = () => [
  alertRow('a', 'delivery_stuck', 'receipts', 'r1', { receiptId: 'r1', hours: 53, driverId: 'driver1' }),
  alertRow('b', 'ad_ending', 'ads', 'a1', { adId: 'a1', endDate: TOMORROW, daysLeft: 1 }),
  alertRow('c', 'receipt_overdue', 'customers', 'c1', { customerId: 'c1', receiptId: 'r2', days: 45, unpaidCount: 3 }),
  alertRow('d', 'ad_refund_large', 'ads', 'a2', { adId: 'a2', refundAmountUSD: 150, refundType: 'Partial' }),
  alertRow('e', 'receipt_unsettled', 'receipts', 'r1', { receiptId: 'r1', byUserId: 'emp1' })
];
const stillOpen = a => !!a && typeof a === 'object' && !a.acknowledgedAt && !a.resolvedAt;
const listAnswer = (alerts, more = {}) => ({ alerts, nextBefore: null, openCount: alerts.filter(stillOpen).length, channelConfigured: false, lastCheckAt: NOW - 10 * 60000, enabled: true, ...more });
const settingsAnswer = (more = {}, version = 4, channelConfigured = false) => ({
  settings: {
    enabled: true,
    kinds: { delivery_stuck: true, ad_ending: true, receipt_overdue: true, ad_refund_large: true, receipt_unsettled: false },
    deliveryStuckHours: 48, adEndingDays: 1, receiptOverdueDays: 30, refundLargeUSD: 100, sendToChannel: false, checkEveryMinutes: 15, ...more
  },
  version, channelConfigured
});

// The app with the Alerts screen loaded, in server mode, on the alerts view, as an Admin.
function fixture({ allLazy = false } = {}) {
  const f = loadBrowserSource();
  f.run("Security.escapeHtml = s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\"/g, '&quot;').replace(/'/g, '&#39;')");
  f.before = name => f.run(`typeof ${name}`);
  f.taken = Object.fromEntries([...SOURCE.matchAll(/^(?:async )?function ([A-Za-z0-9_]+)/gm)].map(m => [m[1], f.run(`typeof ${m[1]}`)]));
  if (allLazy) {
    const manifest = JSON.parse(src('manifest.json'));
    for (const file of manifest.lazy['admin-tools.js']) f.run(src(file));
  } else {
    f.run(src('12e-tracking-core.js'));
    f.run(SOURCE);
  }
  f.sandbox.console.warn = () => {};
  f.sandbox.isServerModeEnabled = () => true;
  f.sandbox.window.__albayanInitSettled = true;
  f.notes = [];
  f.sandbox.showNotification = (title, body, kind) => { f.notes.push({ title, body, kind }); };
  f.went = [];
  f.sandbox.navigateTo = view => { f.went.push(view); };
  f.state.currentView = 'alerts';
  f.state.currentUser = { id: 'admin', name: 'Owner', role: 'Admin', permissions: {} };
  f.state.users = [f.state.currentUser, { id: 'emp1', name: 'Sara', role: 'Employee', permissions: {} }, { id: 'driver1', name: 'Ali', role: 'Delivery', permissions: {} }];
  f.state.customers = [{ id: 'c1', name: 'Mona Trading', createdBy: 'admin' }, { id: 'c2', name: 'Other Shop', createdBy: 'emp2' }];
  f.state.pages = [{ id: 'p1', name: 'Shop Page' }];
  f.state.receipts = [
    { id: 'r1', customerId: 'c1', finalReceiptNo: 'S120', status: 'Not Paid', deliveryStatus: 'In Progress', deliveryPersonId: 'driver1', createdBy: 'admin', createdAt: new Date(NOW - 3 * DAY).toISOString() },
    // an old-format row: only a temporary number, no status fields
    { id: 'r2', customerId: 'c1', tempReceiptNo: 'D7', createdBy: 'emp2' }
  ];
  f.state.ads = [
    { id: 'a1', customerId: 'c1', metaAdName: 'Ramadan offer', status: 'Active', createdBy: 'admin' },
    // an old-format ad: no name, only its page
    { id: 'a2', pageId: 'p1', createdBy: 'emp2' },
    { id: 'a3', createdBy: 'admin' },
    { id: 'rx', recordType: 'receipt', metaAdName: 'not an ad', createdBy: 'admin' }
  ];
  // The server, to the contract. Routes are tried newest first.
  f.calls = [];
  f.routes = [];
  f.pulse = { openCount: 0 };
  f.on = (method, start, reply) => f.routes.unshift({ method, start, reply });
  f.sandbox.apiJson = (pathname, options = {}, timeout = {}) => {
    const method = options.method || 'GET';
    f.calls.push({ method, path: pathname, body: options.body, options, timeout });
    if (pathname === '/api/office-alerts/pulse') return Promise.resolve(f.pulse);
    const route = f.routes.find(r => r.method === method && pathname.startsWith(r.start));
    if (!route) return Promise.reject(new Error(`unexpected ${method} ${pathname}`));
    try { return Promise.resolve(typeof route.reply === 'function' ? route.reply(pathname, options) : route.reply); } catch (error) { return Promise.reject(error); }
  };
  f.asked = start => f.calls.filter(call => call.path.startsWith(start));
  f.lists = () => f.calls.filter(call => call.method === 'GET' && call.path.startsWith('/api/office-alerts?'));
  // The app redraws the screen it is on.
  f.html = '';
  f.renders = 0;
  // A screen that keeps asking and redrawing by itself is stopped here and reported at the end.
  f.sandbox.render = () => { f.renders += 1; if (f.renders > RENDER_LIMIT) { runaway = true; return; } if (f.state.currentView === 'alerts') f.html = f.sandbox.renderOfficeAlertsView(); };
  f.draw = () => { f.html = f.sandbox.renderOfficeAlertsView(); return f.html; };
  f.list = () => f.run('_officeAlertsList');
  f.settings = () => f.run('_officeAlertsSettings');
  f.on('GET', '/api/office-alerts/settings', () => settingsAnswer());
  return f;
}
const employee = permissions => ({ id: 'emp1', name: 'Sara', role: 'Employee', permissions });
const opened = async (alerts, more = {}) => {
  const f = fixture();
  // The menus already count what the list will count, as after a startup pulse.
  f.pulse = { openCount: alerts.filter(stillOpen).length };
  f.run(`_officeAlerts.open = ${f.pulse.openCount}; _officeAlerts.read = true`);
  f.on('GET', '/api/office-alerts?', () => listAnswer(alerts, more));
  f.draw();
  await settle();
  return f;
};

(async () => {
  // ---- 1. the list states ---------------------------------------------------------------------
  {
    const f = fixture();
    const gate = deferred();
    f.on('GET', '/api/office-alerts?', () => gate.promise);
    const first = f.draw();
    check('the first draw asks the server once and says it is reading', f.lists().length === 1 && first.includes('data-office-alerts-state="reading"') && first.includes('Reading the alerts…'), first.slice(0, 300));
    check('the read asks for the open alerts, twenty at a time, with a time limit', f.lists()[0].path === '/api/office-alerts?status=open&limit=20' && f.lists()[0].timeout.timeoutMs > 0 && f.lists()[0].options.navigationAbort === false, JSON.stringify(f.lists()[0]));
    f.draw(); f.draw();
    f.sandbox.officeAlertsRefresh();
    check('draws and Refresh during a read do not ask again (single flight)', f.lists().length === 1);
    check('while reading, Refresh is switched off and nothing says "no alerts"', /data-office-alerts-refresh disabled/.test(f.html) && !f.html.includes('data-office-alerts-state="empty"'));
    gate.resolve(listAnswer([]));
    await settle();
    check('an empty answer says there are no open alerts', f.html.includes('data-office-alerts-state="empty"') && f.html.includes('No open alerts') && !f.html.includes('Reading the alerts…'), text(f.html).slice(0, 300));
    check('the answer redrew the screen by itself', f.renders >= 1);
    check('the card says when the server last checked and when the list was read', f.html.includes(`Last check: ${f.sandbox.fmtDay(NOW - 10 * 60000, true)}`) && f.html.includes('List read: '));
    f.draw();
    check('a list that is here is not asked for again on the next draw', f.lists().length === 1);
  }
  {
    // failed, with Try again
    const f = fixture();
    let answer = () => { throw httpError(503, 'The server is busy or restarting (HTTP 503). Try again in a moment.'); };
    f.on('GET', '/api/office-alerts?', () => answer());
    f.draw();
    await settle();
    check('a failed read shows the problem and Try again, never "Reading…" and never "no alerts"',
      f.html.includes('data-office-alerts-problem="first"') && f.html.includes('Could not read the alerts.') && f.html.includes('The server is busy or restarting (HTTP 503)') && f.html.includes('onclick="officeAlertsRetry()"')
      && !f.html.includes('Reading the alerts…') && !f.html.includes('data-office-alerts-state="empty"'), text(f.html).slice(0, 400));
    f.draw(); f.draw();
    check('after a failure a draw does not ask again by itself', f.lists().length === 1);
    answer = () => listAnswer(sample());
    f.sandbox.officeAlertsRetry();
    check('Try again asks at once and the screen says it is reading', f.lists().length === 2 && f.html.includes('Reading the alerts…'));
    await settle();
    check('and the list arrives', count(f.html, '<li data-alert-id=') === 5 && !f.html.includes('data-office-alerts-problem'));
    // no answer at all
    const g = fixture();
    g.on('GET', '/api/office-alerts?', () => { throw offline(); });
    g.draw();
    await settle();
    check('no connection is said in plain words', g.html.includes('Could not reach the server. Check the connection and try again.'));
    g.run('_officeAlertsList.failedAt = Date.now() - 31000');
    g.draw();
    check('half a minute after a failure the next draw asks again', g.lists().length === 2);
    // an answer that is not a list is not "no alerts"
    const h = fixture();
    h.on('GET', '/api/office-alerts?', () => ({ ok: true }));
    h.draw();
    await settle();
    check('an answer without a list is a problem, not an empty list', h.html.includes('The server answer could not be read.') && !h.html.includes('data-office-alerts-state="empty"') && h.html.includes('officeAlertsRetry()'));
    // Arabic
    const a = fixture();
    a.state.language = 'ar';
    a.on('GET', '/api/office-alerts?', () => { throw httpError(500, 'Some new English refusal'); });
    a.draw();
    await settle();
    check('in Arabic an unknown server sentence is never shown raw', a.html.includes('تعذّرت قراءة التنبيهات.') && a.html.includes('حاول مرة أخرى') && !a.html.includes('Some new English refusal'), text(a.html).slice(0, 300));
  }
  {
    // loaded, Show older, All / Open
    const f = fixture();
    const page1 = sample().slice(0, 2);
    const page2 = [sample()[1], sample()[2], sample()[3]];  // the server repeats one row across pages
    let olderAnswer = () => listAnswer(page2, { nextBefore: null, openCount: 5 });
    f.pulse = { openCount: 5 };
    f.on('GET', '/api/office-alerts?', pathname => (pathname.includes('before=') ? olderAnswer() : listAnswer(page1, { nextBefore: 'cur 1/+', openCount: 5 })));
    f.draw();
    await settle();
    check('a loaded page shows its rows, the open count and Show older', count(f.html, '<li data-alert-id=') === 2 && f.html.includes('data-office-alerts-count>(5)') && f.html.includes('onclick="officeAlertsOlder()"') && f.html.includes('Show older'), text(f.html).slice(0, 300));
    const gate = deferred();
    olderAnswer = () => gate.promise;
    f.sandbox.officeAlertsOlder();
    f.sandbox.officeAlertsOlder();
    const olderCalls = f.lists().filter(call => call.path.includes('before='));
    check('Show older sends the cursor, encoded, once', olderCalls.length === 1 && olderCalls[0].path === '/api/office-alerts?status=open&limit=20&before=cur%201%2F%2B', JSON.stringify(olderCalls.map(c => c.path)));
    check('while older rows are read the button waits and the rows stay', /data-office-alerts-older disabled/.test(f.html) && count(f.html, '<li data-alert-id=') === 2 && f.html.includes('Reading…'));
    gate.resolve(listAnswer(page2, { nextBefore: null, openCount: 5 }));
    await settle();
    check('older rows are added under the first ones, none twice, and the button leaves', count(f.html, '<li data-alert-id=') === 4 && count(f.html, ID('b')) === 2 && !f.html.includes('officeAlertsOlder()'), String(count(f.html, '<li data-alert-id=')));
    // a failed older read keeps what is on screen
    const g = fixture();
    g.on('GET', '/api/office-alerts?', pathname => { if (pathname.includes('before=')) throw offline(); return listAnswer(page1, { nextBefore: 'c2' }); });
    g.draw();
    await settle();
    g.sandbox.officeAlertsOlder();
    await settle();
    check('a failed older read says so, keeps the rows and offers Try again', g.html.includes('data-office-alerts-problem="older"') && g.html.includes('Could not read the older alerts.') && count(g.html, '<li data-alert-id=') === 2 && g.html.includes('officeAlertsRetry()'));
    g.sandbox.officeAlertsRetry();
    check('Try again after that asks for the older rows again', g.lists().filter(call => call.path.includes('before=c2')).length === 2);
    // All / Open
    const all = [...sample(), alertRow('f', 'delivery_stuck', 'receipts', 'r1', { receiptId: 'r1', hours: 80 }, { resolvedAt: NOW - HOUR }), alertRow('g', 'ad_ending', 'ads', 'a1', { adId: 'a1', endDate: '2026-12-01', daysLeft: 0 }, { acknowledgedAt: NOW - 2 * HOUR, acknowledgedBy: 'emp1', version: 2 })];
    const h = fixture();
    h.pulse = { openCount: 5 };
    const allGate = deferred();
    h.on('GET', '/api/office-alerts?', pathname => (pathname.includes('status=all') ? allGate.promise : listAnswer(sample())));
    h.draw();
    await settle();
    check('Open is the list shown first', h.html.includes('data-office-alerts-list="open"') && /management-tab is-active" aria-pressed="true">Open/.test(h.html) && h.html.includes('Open alerts'));
    h.sandbox.officeAlertsSetFilter('all');
    check('All asks the server for every alert and never shows the open list under its name', h.lists().slice(-1)[0].path === '/api/office-alerts?status=all&limit=20' && !h.html.includes('<li data-alert-id=') && h.html.includes('Reading the alerts…') && h.html.includes('All alerts'), text(h.html).slice(0, 200));
    allGate.resolve(listAnswer(all));
    await settle();
    check('All lists open, resolved and acknowledged alerts with their pills', count(h.html, '<li data-alert-id=') === 7 && h.html.includes('data-alert-state="resolved"') && h.html.includes('data-alert-state="acknowledged"') && h.html.includes('>Resolved</span>') && h.html.includes('>Acknowledged</span>') && count(h.html, '>Open</span>') === 5);
    check('only an open alert offers Acknowledge', count(h.html, 'data-alert-ack') === 5);
    check('an acknowledged alert says when and by whom', h.html.includes(`Acknowledged: ${h.sandbox.fmtDay(NOW - 2 * HOUR, true)}, by Sara`) && h.html.includes(`Resolved: ${h.sandbox.fmtDay(NOW - HOUR, true)}`));
    const before = h.lists().length;
    h.sandbox.officeAlertsSetFilter('all');
    check('pressing the filter already chosen asks nothing', h.lists().length === before);
    h.sandbox.officeAlertsSetFilter('open');
    await settle();
    check('back on Open the open list is read again', h.lists().slice(-1)[0].path.includes('status=open') && h.html.includes('data-office-alerts-list="open"') && count(h.html, '<li data-alert-id=') === 5);
    // an answer for the filter that was left is dropped
    const k = fixture();
    const slowOpen = deferred();
    k.on('GET', '/api/office-alerts?', pathname => (pathname.includes('status=all') ? listAnswer([all[5]]) : slowOpen.promise));
    k.draw();
    k.sandbox.officeAlertsSetFilter('all');
    await settle();
    slowOpen.resolve(listAnswer(sample()));
    await settle();
    check('a slow answer for the other filter never lands in this one', k.list().filter === 'all' && k.list().rows.length === 1 && k.list().rows[0].id === ID('f') && count(k.html, '<li data-alert-id=') === 1);
  }
  {
    // a list left on the screen
    const f = await opened(sample());
    const n = f.lists().length;
    f.run('_officeAlertsList.loadedAt = Date.now() - 301000');
    let fail = false;
    f.on('GET', '/api/office-alerts?', () => { if (fail) throw offline(); return listAnswer(sample().slice(0, 1)); });
    f.draw();
    check('a list older than five minutes is read again at the next draw, its rows staying meanwhile', f.lists().length === n + 1 && f.html.includes('data-office-alerts-state="reading-again"') && count(f.html, '<li data-alert-id=') === 5);
    await settle();
    check('and replaced by the new answer', count(f.html, '<li data-alert-id=') === 1);
    fail = true;
    f.sandbox.officeAlertsRefresh();
    await settle();
    check('a failed re-read keeps the rows but says they may be out of date', f.html.includes('data-office-alerts-problem="again"') && f.html.includes('This list may be out of date.') && count(f.html, '<li data-alert-id=') === 1 && f.html.includes('officeAlertsRetry()'));
    // rows that are not alerts never break the list
    const g = await opened([null, 'x', 7, { id: ID('z') }, alertRow('a', 'delivery_stuck', 'receipts', 'r1', null)]);
    check('rows that are not objects are left out; a row with nothing but an id still draws', count(g.html, '<li data-alert-id=') === 2 && g.html.includes('>Alert</strong>'), text(g.html).slice(0, 300));
  }

  // ---- 2. each kind in words ------------------------------------------------------------------
  {
    const f = await opened(sample());
    const html = f.html;
    const row = letter => { const at = html.indexOf(`data-alert-id="${ID(letter)}"`); return html.slice(at, html.indexOf('</li>', at)); };
    check('delivery_stuck: the receipt number, the hours, the driver and the customer',
      row('a').includes('<strong>Receipt #S120 has been out for delivery for 53 hours.</strong>') && row('a').includes('<span>Driver: Ali</span>') && row('a').includes('<span>Customer: Mona Trading</span>'), text(row('a')));
    check('ad_ending: the ad by its name, "tomorrow", its end date and its customer',
      row('b').includes('<strong>The ad &quot;Ramadan offer&quot; ends tomorrow.</strong>') && row('b').includes(`<span>End date: ${f.sandbox.fmtDay(TOMORROW)}</span>`) && row('b').includes('Customer: Mona Trading'), text(row('b')));
    check('receipt_overdue: an old-format receipt by its temporary number, the days, the customer and how many are unpaid',
      row('c').includes('<strong>Receipt #D7 has been unpaid for 45 days.</strong>') && row('c').includes('<span>Customer: Mona Trading</span>') && row('c').includes('<span>Unpaid receipts of this customer: 3</span>'), text(row('c')));
    check('ad_refund_large: an ad with no name by its page, the kind of refund and the amount through the app money writer',
      row('d').includes(`<strong>The ad on page &quot;Shop Page&quot; has a partial refund of ${f.sandbox.fmtUsd(150)}.</strong>`) && row('d').includes('$150.00'), text(row('d')));
    check('receipt_unsettled: the receipt and who changed it',
      row('e').includes('<strong>Receipt #S120 was changed from Paid back to Not Paid.</strong>') && row('e').includes('<span>Changed by: Sara</span>'), text(row('e')));
    check('every row says when it was first seen (fmtDay with the time)', count(html, `First seen: ${f.sandbox.fmtDay(NOW - 5 * HOUR, true)}`) === 5);
    const iso = await opened([alertRow('a', 'delivery_stuck', 'receipts', 'r1', { receiptId: 'r1', hours: 50 }, { firstAt: '2026-12-09T08:15:00+00:00', lastAt: '2026-12-10T08:15:00+00:00' })]);
    check('a stamp written as a date (the server writes ISO text) reads the same way', iso.html.includes(`First seen: ${iso.sandbox.fmtDay('2026-12-09T08:15:00+00:00', true)}`) && iso.sandbox.fmtDay('2026-12-09T08:15:00+00:00', true) !== '');
    // the Open buttons
    check('delivery_stuck opens Deliveries; the id is data on the button', row('a').includes('data-record-id="r1" onclick="officeAlertsOpenDelivery(this.dataset.recordId)" aria-label="Open deliveries">Open</button>'), row('a'));
    check('ad kinds open the ad', row('b').includes('data-record-id="a1" onclick="officeAlertsOpenAd(this.dataset.recordId)"') && row('d').includes('data-record-id="a2" onclick="officeAlertsOpenAd(this.dataset.recordId)"'));
    check('receipt_overdue opens the customer statement through the startup opener', row('c').includes('data-record-id="c1" onclick="openCustomerStatement(this.dataset.recordId)" aria-label="Open the statement"'), row('c'));
    check('receipt_unsettled opens the receipt through the existing opener', row('e').includes('data-record-id="r1" onclick="openReceiptRecord(this.dataset.recordId)"'));
    f.sandbox.officeAlertsOpenDelivery('r1');
    check('Open deliveries: the job is searched by its receipt number on every status', JSON.stringify(f.state.deliveryFilter) === JSON.stringify({ status: 'all', search: 'S120' }) && f.went.join() === 'deliveries', JSON.stringify(f.state.deliveryFilter));
    f.sandbox.officeAlertsOpenDelivery('gone');
    check('Open deliveries without the receipt: the jobs out with a driver', JSON.stringify(f.state.deliveryFilter) === JSON.stringify({ status: 'In Progress' }));
    f.went.length = 0;
    f.state.adReceiptFilter = 'r9'; f.state.adFilters = { status: 'Stopped', payment: 'not_paid', page: 'p1' };
    f.sandbox.officeAlertsOpenAd('a2');
    check('Open the ad: the Ads screen searches that id with every other filter cleared',
      f.state.adSearch === 'a2' && f.state.adReceiptFilter === '' && JSON.stringify(f.state.adFilters) === JSON.stringify({ status: 'all', payment: 'all', page: 'all' }) && f.went.join() === 'ads'
      && f.sandbox.getFilteredAds().map(ad => ad.id).join() === 'a2', f.sandbox.getFilteredAds().map(ad => ad.id).join());
    f.went.length = 0; f.notes.length = 0;
    f.sandbox.officeAlertsOpenAd('rx');
    f.sandbox.officeAlertsOpenAd('nope');
    check('an ad this account may not see (or a receipt row among the ads) is not opened, and the person is told', f.went.length === 0 && f.notes.length === 2 && f.notes[0].kind === 'error');
  }
  {
    // Arabic
    const f = fixture();
    f.state.language = 'ar';
    f.state.customers[0].name = 'مؤسسة منى';
    f.state.users[1].name = 'سارة'; f.state.users[2].name = 'علي';
    f.state.ads[0].metaAdName = 'عرض رمضان';
    f.state.pages[0].name = 'صفحة المتجر';
    f.pulse = { openCount: 5 };
    f.on('GET', '/api/office-alerts?', () => listAnswer(sample(), { channelConfigured: true }));
    f.on('GET', '/api/office-alerts/settings', () => settingsAnswer({}, 4, true));
    f.draw();
    await settle();
    const words = text(f.html);
    check('Arabic delivery_stuck', words.includes('الوصل #S120 قيد التوصيل منذ 53 ساعة.') && words.includes('السائق: علي') && words.includes('العميل: مؤسسة منى'), words.slice(0, 500));
    check('Arabic ad_ending', words.includes('الإعلان «عرض رمضان» ينتهي غداً.') && words.includes(`تاريخ الانتهاء: ${f.sandbox.fmtDay(TOMORROW)}`));
    check('Arabic receipt_overdue', words.includes('الوصل #D7 غير مدفوع منذ 45 يوماً.') && words.includes('وصولات هذا العميل غير المدفوعة: 3'));
    check('Arabic ad_refund_large', words.includes('إعلان صفحة «صفحة المتجر» عليه استرداد جزئي بقيمة $150.00.'));
    check('Arabic receipt_unsettled', words.includes('الوصل #S120 أُعيد من مدفوع إلى غير مدفوع.') && words.includes('غيّره: سارة'));
    check('in Arabic a record number is one left-to-right piece', f.html.includes('\u2066#S120\u2069'));
    const latin = words.replace(/S120|D7|\$150\.00/g, '').match(/[A-Za-z]{3,}/g) || [];
    check('the whole Arabic screen (list and settings) has no English word left', latin.length === 0, latin.join(' '));
    check('nor "USD" or "LYD" anywhere', !/USD|LYD/.test(words));
    check('the Arabic screen is right-to-left', f.html.includes('class="management-workspace" dir="rtl"'));
    const pair = (n, en, ar) => { f.state.language = 'en'; const e = f.sandbox[en](n); f.state.language = 'ar'; return `${e}|${f.sandbox[ar](n)}`; };
    check('hours and days are counted the Arabic way',
      [1, 2, 5, 11, 103].map(n => pair(n, 'officeAlertsHoursText', 'officeAlertsHoursText')).join(';') === '1 hour|ساعة واحدة;2 hours|ساعتين;5 hours|5 ساعات;11 hours|11 ساعة;103 hours|103 ساعات'
      && [1, 2, 3, 30].map(n => pair(n, 'officeAlertsDaysText', 'officeAlertsDaysText')).join(';') === '1 day|يوم واحد;2 days|يومين;3 days|3 أيام;30 days|30 يوماً',
      [1, 2, 5, 11, 103].map(n => pair(n, 'officeAlertsHoursText', 'officeAlertsHoursText')).join(';'));
  }
  {
    // records that are not on this device, or that this account may not see: the reference alone
    const missing = [
      alertRow('a', 'delivery_stuck', 'receipts', 'r404', { receiptId: 'r404', hours: 1, driverId: 'nobody' }),
      alertRow('b', 'ad_ending', 'ads', 'a404', { adId: 'a404', endDate: TODAY, daysLeft: 0 }),
      alertRow('c', 'receipt_overdue', 'customers', 'c404', { customerId: 'c404', receiptId: 'r404', days: 2, unpaidCount: 1 }),
      alertRow('d', 'ad_refund_large', 'ads', 'a404', { adId: 'a404', refundAmountUSD: 1200.5, refundType: 'Full' }),
      alertRow('e', 'receipt_unsettled', 'receipts', 'r404', { receiptId: 'r404', byUserId: 'nobody' })
    ];
    const f = await opened(missing);
    const words = text(f.html);
    check('not loaded, delivery_stuck: no number, no name, the reference', words.includes('A receipt has been out for delivery for 1 hour.') && words.includes('Reference: r404') && !words.includes('Driver:'), words.slice(0, 400));
    check('not loaded, ad_ending: "An ad ends today." and the reference', words.includes('An ad ends today.') && words.includes('Reference: a404'));
    check('not loaded, receipt_overdue: both references, no customer name, no count of one', words.includes('A receipt has been unpaid for 2 days.') && words.includes('Customer reference: c404') && words.includes('Receipt reference: r404') && !words.includes('Customer: ') && !words.includes('Unpaid receipts of this customer'));
    check('not loaded, ad_refund_large', words.includes('An ad has a full refund of $1,200.50.'));
    check('not loaded, receipt_unsettled', words.includes('A receipt was changed from Paid back to Not Paid.') && !words.includes('Changed by'));
    check('a record that is not here has no Open button, except Deliveries (its own list)', count(f.html, 'data-alert-open') === 1 && f.html.includes('data-record-id="r404" onclick="officeAlertsOpenDelivery(this.dataset.recordId)"'));
    check('each can still be acknowledged', count(f.html, 'data-alert-ack') === 5);
    // the server sends the receipt's number with the alert: it is the reference when the receipt is not here
    const numbered = await opened([
      alertRow('a', 'delivery_stuck', 'receipts', 'r404', { receiptId: 'r404', hours: 60, driverId: null, receiptNo: 'D55' }),
      alertRow('c', 'receipt_overdue', 'customers', 'c404', { customerId: 'c404', receiptId: 'r404', days: 40, unpaidCount: 2, receiptNo: 'S900' }),
      alertRow('e', 'receipt_unsettled', 'receipts', 'r404', { receiptId: 'r404', byUserId: null, receiptNo: 'S901' }),
      alertRow('f', 'receipt_unsettled', 'receipts', 'r1', { receiptId: 'r1', byUserId: 'emp1', receiptNo: 'OLD1' }),
      alertRow('g', 'delivery_stuck', 'receipts', 'r405', { receiptId: 'r405', hours: 60, receiptNo: '0912345678' }),
      alertRow('h', 'delivery_stuck', 'receipts', 'r406', { receiptId: 'r406', hours: 60, receiptNo: 'Hassan <b>Stores</b> and sons' })
    ]);
    const sent = text(numbered.html);
    check('a receipt that is not here is named by the number the server sent, without its id',
      sent.includes('Receipt #D55 has been out for delivery for 60 hours.') && sent.includes('Receipt #S900 has been unpaid for 40 days.') && sent.includes('Receipt #S901 was changed from Paid back to Not Paid.') && !sent.includes('Reference: r404') && !sent.includes('Receipt reference: r404') && sent.includes('Customer reference: c404'), sent.slice(0, 500));
    check('a receipt that is here keeps its own number', sent.includes('Receipt #S120 was changed from Paid back to Not Paid.') && !sent.includes('OLD1'));
    check('a sent number shaped like a phone or like a name is not shown', !sent.includes('0912345678') && !sent.includes('Stores') && sent.includes('Reference: r405') && sent.includes('Reference: r406'));
    f.state.language = 'ar';
    const ar = text(f.draw());
    check('the same in Arabic', ar.includes('وصل قيد التوصيل منذ ساعة واحدة.') && ar.includes('المرجع: r404') && ar.includes('إعلان ينتهي اليوم.') && ar.includes('وصل غير مدفوع منذ يومين.') && ar.includes('مرجع العميل: c404') && ar.includes('إعلان عليه استرداد كامل بقيمة $1,200.50.') && ar.includes('وصل أُعيد من مدفوع إلى غير مدفوع.'), ar.slice(0, 600));

    // a person who sees only their own records: someone else's are named by reference
    const own = fixture();
    own.state.currentUser = employee({ receipts: ['viewOwn'], ads: ['viewOwn'], customers: ['viewOwn', 'viewBalance'], deliveries: ['view', 'assign'] });
    own.state.users[1] = own.state.currentUser;
    own.state.receipts[0].createdBy = 'emp1';  // r1 is theirs, r2 is not
    own.state.ads[0].createdBy = 'emp1';       // a1 is theirs, a2 is not
    own.on('GET', '/api/office-alerts?', () => listAnswer(sample().slice(0, 4)));
    own.draw();
    await settle();
    const seen = text(own.html);
    check('own records are named', seen.includes('Receipt #S120 has been out for delivery for 53 hours.') && seen.includes('The ad "Ramadan offer" ends tomorrow.'), seen.slice(0, 400));
    check("another person's receipt, customer and ad are shown by reference, without a name or a number",
      seen.includes('A receipt has been unpaid for 45 days.') && seen.includes('Customer reference: c1') && seen.includes('Receipt reference: r2') && !seen.includes('Mona Trading') && !seen.includes('#D7')
      && seen.includes('An ad has a partial refund of $150.00.') && seen.includes('Reference: a2') && !seen.includes('Shop Page'), seen);
    check('and they get no Open button to them', !own.html.includes('openCustomerStatement') && !own.html.includes('data-record-id="a2"'));
    // deleted rows are not on this device as far as the screen goes
    const del = fixture();
    del.state.receipts[0]._deleted = true; del.state.customers[0]._deleted = true; del.state.ads[0]._deleted = true; del.state.users[2]._deleted = true;
    del.on('GET', '/api/office-alerts?', () => listAnswer(sample().slice(0, 3)));
    del.draw();
    await settle();
    const gone = text(del.html);
    check('deleted records give no name', !gone.includes('S120') && !gone.includes('Mona') && !gone.includes('Ramadan') && !gone.includes('Ali') && gone.includes('Reference: r1') && gone.includes('Reference: a1'), gone.slice(0, 400));
  }
  {
    // numbers the server did not send, old alerts, the budget kind, a kind from a newer server, hostile text
    const odd = [
      alertRow('a', 'delivery_stuck', 'receipts', 'r1', { receiptId: 'r1' }),
      alertRow('b', 'ad_ending', 'ads', 'a1', { adId: 'a1', daysLeft: 3 }),
      alertRow('c', 'ad_ending', 'ads', 'a1', { adId: 'a1', endDate: 'soon' }),
      alertRow('d', 'receipt_overdue', 'customers', 'c1', { customerId: 'c1' }),
      alertRow('e', 'ad_refund_large', 'ads', 'a3', { adId: 'a3', refundAmountUSD: 'lots', refundType: 'Other' }),
      alertRow('f', 'ad_refund_large', 'ads', 'a3', { adId: 'a3', refundAmountUSD: 99.5, refundType: 'Other' }),
      alertRow('g', 'ad_budget_low', 'ads', 'a1', { adId: 'a1', remainingPercent: 8 }),
      alertRow('h', 'wallet_low', 'wallets', 'w"1', { anything: [1, 2] }),
      alertRow('i', 'ad_ending', 'ads', 'a1', { adId: 'a1', endDate: '2026-12-01', daysLeft: 0 }, { resolvedAt: NOW }),
      alertRow('j', 'delivery_stuck', 'receipts', 'r1', {})   // no details: the related record is the receipt
    ];
    const f = await opened(odd, { lastCheckAt: null });
    const words = text(f.html);
    check('hours unknown: no number is invented', words.includes('Receipt #S120 has been out for delivery for too long.'));
    check('days left without a date, and a date that cannot be read', words.includes('The ad "Ramadan offer" ends in 3 days.') && words.includes('The ad "Ramadan offer" is about to end.') && !words.includes('End date: soon'));
    check('days unknown and no receipt named', words.includes('A receipt has been unpaid for a long time.') && words.includes('Customer: Mona Trading'));
    check('a refund with no readable amount shows no figure; another kind of refund is just "a refund"', words.includes('An ad has a large refund.') && words.includes('An ad has a refund of $99.50.'));
    check('ad_budget_low, when the server has it', words.includes('The ad "Ramadan offer" is nearly out of budget.') && words.includes('Budget left: 8%'));
    check('a kind this version does not know still draws a generic line with its code and reference',
      f.html.includes(`data-alert-id="${ID('h')}" data-alert-kind="wallet_low"`) && f.html.includes('<strong>Alert</strong>') && words.includes('This version of the app does not know this kind of alert yet.') && words.includes('Kind: wallet_low') && words.includes('Reference: w"1'), words.slice(-500));
    check('its reference is escaped', f.html.includes('Reference: w&quot;1') && !f.html.includes('w"1'));
    check('an alert that is no longer open does not say "today"', words.includes('The ad "Ramadan offer" was about to end.') && words.includes(`End date: ${f.sandbox.fmtDay('2026-12-01')}`) && !words.includes('ends today'));
    check('details missing: the related record is used', count(words, 'Receipt #S120 has been out for delivery for too long.') === 2);
    check('no check yet is said plainly', words.includes('No check has run yet.'));
    f.state.language = 'ar';
    const ar = text(f.draw());
    check('the generic line and the odd cases in Arabic', ar.includes('تنبيه') && ar.includes('هذه النسخة من التطبيق لا تعرف هذا النوع من التنبيهات بعد.') && ar.includes('النوع: wallet_low') && ar.includes('قيد التوصيل منذ مدة طويلة.') && ar.includes('ينتهي بعد 3 أيام.') && ar.includes('يوشك على الانتهاء.') && ar.includes('غير مدفوع منذ مدة طويلة.') && ar.includes('عليه استرداد كبير.') && ar.includes('يوشك رصيده على النفاد.') && ar.includes('المتبقي من الميزانية: 8%') && ar.includes('كان يوشك على الانتهاء.') && ar.includes('لم يُجرَ أي فحص بعد.'), ar.slice(0, 900));

    // stored names are text, ids are data
    const x = fixture();
    x.state.customers[0].name = '<img src=x onerror=alert(1)>';
    x.state.users[2].name = 'Ali "the" <b>driver</b>';
    x.state.ads[0].metaAdName = "x' onclick='steal()";
    const evil = [alertRow('a', 'delivery_stuck', 'receipts', 'r1', { receiptId: 'r1', hours: 5, driverId: 'driver1' }), alertRow('b', 'ad_ending', 'ads', 'a1', { adId: 'a1', daysLeft: 0 }),
      { ...alertRow('c', 'ad_ending', 'ads', 'a"><script>', { adId: 'a"><script>' }), id: 'bad" onclick="x' }];
    x.on('GET', '/api/office-alerts?', () => listAnswer(evil));
    x.draw();
    await settle();
    check('stored names and ids are escaped everywhere', !/<img|<b>|<script>|onclick='steal|" onclick="x/.test(x.html) && x.html.includes('&lt;img src=x onerror=alert(1)&gt;') && x.html.includes('data-alert-id="bad&quot; onclick=&quot;x"'), x.html.slice(0, 600));
    check('an alert whose id is not a plain record id cannot be acknowledged', count(x.html, 'data-alert-ack') === 2);
    // times the server may write in other ways
    const when = v => f.sandbox.officeAlertsWhen(v);
    check('a stamp is read as milliseconds, seconds, digits or a written date; anything else is no time',
      when(NOW) === f.sandbox.fmtDay(NOW, true) && when(Math.floor(NOW / 1000)) === f.sandbox.fmtDay(Math.floor(NOW / 1000) * 1000, true) && when(String(NOW)) === f.sandbox.fmtDay(NOW, true)
      && when(new Date(NOW).toISOString()) === f.sandbox.fmtDay(NOW, true) && when(null) === '' && when(0) === '' && when('soon') === '' && when({}) === '' && when(NaN) === '');
  }

  // ---- 3. Acknowledge -------------------------------------------------------------------------
  {
    const f = await opened(sample());
    check('a list that counts what the menus count asks for no pulse', f.asked('/api/office-alerts/pulse').length === 0);
    const gate = deferred();
    f.on('POST', '/api/office-alerts/', () => gate.promise);
    const listsBefore = f.lists().length;
    const first = f.sandbox.officeAlertsAck(ID('a'));
    f.sandbox.officeAlertsAck(ID('a'));
    const posts = f.calls.filter(call => call.method === 'POST');
    check('Acknowledge posts once, to that alert, with the version it read', posts.length === 1 && posts[0].path === `/api/office-alerts/${ID('a')}/ack` && JSON.stringify(posts[0].body) === '{"expectedVersion":1}', JSON.stringify(posts));
    check('its button waits meanwhile; the others stay', /data-alert-ack data-record-id="oal_a{40}" onclick="officeAlertsAck\(this\.dataset\.recordId\)" disabled aria-busy="true">Acknowledging…/.test(f.html) && count(f.html, 'disabled aria-busy') === 1);
    f.pulse = { openCount: 4 };
    gate.resolve({ alert: { ...sample()[0], acknowledgedAt: NOW, acknowledgedBy: 'admin', version: 2 } });
    await first;
    await settle();
    check('done: the row leaves the open list and the count drops', count(f.html, '<li data-alert-id=') === 4 && !f.html.includes(ID('a')) && f.html.includes('data-office-alerts-count>(4)'));
    check('the person is told', f.notes.length === 1 && f.notes[0].kind === 'success' && f.notes[0].title === 'Alert acknowledged', JSON.stringify(f.notes));
    check('the startup count is read again (officeAlertsPulse) and follows', f.asked('/api/office-alerts/pulse').length === 1 && f.run('_officeAlerts.open') === 4);
    check('the list is not read a second time for its own acknowledge', f.lists().length === listsBefore && f.list().stale === false);
    f.sandbox.officeAlertsAck('oal_unknown');
    check('an alert that is not on the screen is not posted', f.calls.filter(call => call.method === 'POST').length === 1);
    // the last row of a page leaves while older open alerts remain: the screen asks, it never says "none"
    const g = await opened(sample().slice(0, 1), { nextBefore: 'c2', openCount: 3 });
    g.run('_officeAlerts.open = 3');
    g.pulse = { openCount: 2 };
    g.on('POST', '/api/office-alerts/', () => ({ alert: { ...sample()[0], acknowledgedAt: NOW, version: 2 } }));
    const hold = deferred();
    g.on('GET', '/api/office-alerts?', () => hold.promise);
    const m = g.lists().length;
    await g.sandbox.officeAlertsAck(ID('a'));
    await settle();
    check('acknowledging the last row of a page with more behind it reads the list again instead of saying "No open alerts"', g.lists().length === m + 1 && !g.html.includes('data-office-alerts-state="empty"') && g.html.includes('Reading the alerts…'), text(g.html).slice(0, 200));
    hold.resolve(listAnswer(sample().slice(1, 3)));
    await settle();
    check('and the remaining ones arrive', count(g.html, '<li data-alert-id=') === 2);
    // an empty page with a cursor is not "none" either
    const e = await opened([], { nextBefore: 'c5' });
    check('an empty page that has older ones behind it offers Show older, not "No open alerts"', !e.html.includes('data-office-alerts-state="empty"') && e.html.includes('officeAlertsOlder()'));
  }
  {
    // on All the row stays, as the server returned it
    const f = fixture();
    f.pulse = { openCount: 5 };
    f.on('GET', '/api/office-alerts?', () => listAnswer(sample()));
    f.on('POST', '/api/office-alerts/', () => ({ alert: { ...sample()[1], acknowledgedAt: NOW, acknowledgedBy: 'admin', version: 2 } }));
    f.sandbox.officeAlertsSetFilter('all');
    await settle();
    await f.sandbox.officeAlertsAck(ID('b'));
    await settle();
    const at = f.html.indexOf(`data-alert-id="${ID('b')}"`);
    const row = f.html.slice(at, f.html.indexOf('</li>', at));
    check('on All an acknowledged row stays with its pill and without the button', count(f.html, '<li data-alert-id=') === 5 && row.includes('data-alert-state="acknowledged"') && row.includes('>Acknowledged</span>') && !row.includes('data-alert-ack') && row.includes(', by Owner'), text(row));
    check('an acknowledged ad_ending keeps its date but no longer says "tomorrow"', row.includes('was about to end.'));
  }
  {
    // 409: the version moved
    const f = await opened(sample());
    const changed = sample().slice(1);
    f.on('GET', '/api/office-alerts?', () => listAnswer(changed));
    f.on('POST', '/api/office-alerts/', () => { throw httpError(409, 'The alert changed. Reload and try again.'); });
    const n = f.lists().length;
    await f.sandbox.officeAlertsAck(ID('a'));
    await settle();
    check('409: the person is told it changed and the list is read again', f.notes.length === 1 && f.notes[0].kind === 'warning' && f.notes[0].title === 'This alert changed' && f.notes[0].body.includes('The list was read again.') && f.lists().length === n + 1, JSON.stringify(f.notes));
    check('and the screen shows the new list with nothing left waiting', count(f.html, '<li data-alert-id=') === 4 && !f.html.includes('aria-busy') && f.list().acking.size === 0);
    f.state.language = 'ar'; f.notes.length = 0;
    await f.sandbox.officeAlertsAck(ID('b'));
    await settle();
    check('409 in Arabic', f.notes[0].title === 'تغيّر هذا التنبيه' && f.notes[0].body.includes('تمت قراءة القائمة من جديد.'));
  }
  {
    // other failures
    const f = await opened(sample());
    let fail = () => httpError(403, 'You may not acknowledge this alert');
    f.on('POST', '/api/office-alerts/', () => { throw fail(); });
    const n = f.lists().length;
    await f.sandbox.officeAlertsAck(ID('a'));
    await settle();
    check('a refusal is shown in the server words, the row stays and can be pressed again', f.notes[0].kind === 'error' && f.notes[0].body === 'You may not acknowledge this alert' && count(f.html, '<li data-alert-id=') === 5 && f.lists().length === n && !f.html.includes('aria-busy'));
    fail = offline;
    f.notes.length = 0;
    await f.sandbox.officeAlertsAck(ID('a'));
    await settle();
    check('no answer: it is not known whether it was acknowledged, so the list is read again', f.notes[0].kind === 'error' && f.notes[0].title === 'Not confirmed' && f.lists().length === n + 1);
    fail = () => httpError(404, 'Alert not found');
    f.notes.length = 0;
    await f.sandbox.officeAlertsAck(ID('a'));
    await settle();
    check('404: said, and the list is read again', f.notes[0].title === 'Alert not found' && f.lists().length === n + 2);
    // an answer without the alert: the row is not guessed
    const g = await opened(sample());
    g.on('POST', '/api/office-alerts/', () => ({ ok: true }));
    const m = g.lists().length;
    await g.sandbox.officeAlertsAck(ID('a'));
    await settle();
    check('an acknowledge answered without the alert reads the list instead of guessing the row', g.lists().length === m + 1);
    // a version the server did not send
    const v = await opened([{ ...sample()[0], version: undefined }]);
    v.on('POST', '/api/office-alerts/', () => ({ alert: { ...sample()[0], acknowledgedAt: NOW } }));
    await v.sandbox.officeAlertsAck(ID('a'));
    check('without a version none is invented', JSON.stringify(v.calls.find(call => call.method === 'POST').body) === '{}');
  }
  {
    // a list read that started before an acknowledge finished is not shown
    const f = await opened(sample());
    const slowList = deferred();
    let listReply = () => slowList.promise;
    f.on('GET', '/api/office-alerts?', () => listReply());
    f.on('POST', '/api/office-alerts/', () => ({ alert: { ...sample()[0], acknowledgedAt: NOW, version: 2 } }));
    // The startup count stays at 5 (another alert was raised meanwhile), so nothing but this rule protects the list.
    f.sandbox.officeAlertsRefresh();
    const n = f.lists().length;
    await f.sandbox.officeAlertsAck(ID('a'));
    await settle();
    listReply = () => listAnswer(sample().slice(1));
    slowList.resolve(listAnswer(sample()));   // the old picture: the alert still open
    await settle();
    check('the older answer is dropped and the list is asked for again', f.lists().length === n + 1 && !f.html.includes(ID('a')) && count(f.html, '<li data-alert-id=') === 4, `${f.lists().length - n} ${count(f.html, '<li data-alert-id=')}`);
  }

  // ---- 4. the stale mark ----------------------------------------------------------------------
  {
    const f = await opened(sample());
    const n = f.lists().length;
    f.sandbox.officeAlertsOnPulse(5);
    check('a count the list counted itself does not make it stale', f.list().stale === false);
    f.sandbox.officeAlertsOnPulse(6);
    check('a moved count marks the list stale and asks nothing by itself', f.list().stale === true && f.lists().length === n);
    f.sandbox.officeAlertsOnPulse(5);
    check('a count that moved back does not take the mark away', f.list().stale === true);
    f.on('GET', '/api/office-alerts?', () => listAnswer([...sample(), alertRow('f', 'ad_ending', 'ads', 'a1', { adId: 'a1', daysLeft: 0 })]));
    f.run('_officeAlerts.open = 6');
    f.draw();
    check('the next draw reads the list again, the rows staying meanwhile', f.lists().length === n + 1 && count(f.html, '<li data-alert-id=') === 5);
    await settle();
    check('and the new alert is on the screen, the mark gone', count(f.html, '<li data-alert-id=') === 6 && f.list().stale === false);
    f.draw();
    check('once', f.lists().length === n + 1);
    // the real startup pulse, end to end
    f.pulse = { openCount: 7 };
    f.on('GET', '/api/office-alerts?', () => listAnswer([...sample(), alertRow('f', 'ad_ending', 'ads', 'a1', { adId: 'a1', daysLeft: 0 }), alertRow('g', 'ad_ending', 'ads', 'a2', { adId: 'a2', daysLeft: 0 })]));
    await f.sandbox.officeAlertsPulse();
    await settle();
    check('the startup pulse seeing another count redraws the screen, which reads the list again', f.lists().length === n + 2 && count(f.html, '<li data-alert-id=') === 7 && f.notes.length === 0);
    // a list that counts more than the menus brings the startup count in step
    const g = fixture();
    g.pulse = { openCount: 5 };
    g.on('GET', '/api/office-alerts?', () => listAnswer(sample()));
    g.draw();
    await settle();
    check('a list that counted otherwise than the menus asks the startup count to follow, without a second list read', g.asked('/api/office-alerts/pulse').length === 1 && g.run('_officeAlerts.open') === 5 && g.lists().length === 1 && g.list().stale === false);
    check('the file starts no timer of its own', !/setInterval\s*\(|setTimeout\s*\(|requestAnimationFrame\s*\(/.test(SOURCE));
  }

  // ---- 5. sign-out and another account --------------------------------------------------------
  {
    const f = fixture();
    const slowList = deferred(), slowSettings = deferred();
    f.on('GET', '/api/office-alerts?', () => slowList.promise);
    f.on('GET', '/api/office-alerts/settings', () => slowSettings.promise);
    f.draw();
    check('an Admin screen asks for the list and the settings', f.lists().length === 1 && f.asked('/api/office-alerts/settings').length === 1);
    // sign-out (the live-sync reset calls trackingReset)
    f.state.currentUser = null;
    f.sandbox.trackingReset();
    const renders = f.renders;
    slowList.resolve(listAnswer(sample()));
    slowSettings.resolve(settingsAnswer());
    await settle();
    check('an answer that arrives after sign-out is dropped: nothing is kept and nothing is drawn',
      f.list().rows.length === 0 && f.list().loaded === false && f.list().reading === '' && f.settings().loaded === false && f.settings().server === null && f.renders === renders, JSON.stringify([f.list().rows.length, f.settings().loaded, f.renders - renders]));
    // the next person on this device
    f.state.currentUser = employee({ receipts: ['view'] });
    f.state.users[1] = f.state.currentUser;
    f.on('GET', '/api/office-alerts?', () => listAnswer(sample().slice(0, 1)));
    f.draw();
    await settle();
    check('the next account reads its own list', f.lists().length === 2 && f.list().userId === 'emp1' && count(f.html, '<li data-alert-id=') === 1, JSON.stringify([f.lists().length, f.list().userId, count(f.html, '<li data-alert-id='), f.list().error, f.calls.map(c => c.path)]));
  }
  {
    // everything is cleared by the reset
    const f = await opened(sample(), { nextBefore: 'c9' });
    f.sandbox.officeAlertsSetFilter('all');
    await settle();
    f.sandbox.officeAlertsSetField('deliveryStuckHours', '72');
    f.run("_officeAlertsSettings.check = { raised: 1, resolved: 0, openCount: 1 }; _officeAlertsList.acking.add('x'); _officeAlertsList.error = 'old'");
    f.sandbox.officeAlertsReset();
    const l = f.list(), s = f.settings();
    check('officeAlertsReset clears the list, the filter, the cursor and every marker', l.rows.length === 0 && l.filter === 'open' && l.nextBefore === '' && !l.loaded && l.reading === '' && l.error === '' && !l.stale && l.acking.size === 0 && l.openCount === null && l.lastCheckAt === null && l.enabled === null);
    check('and the settings, what was typed and the last check', !s.loaded && s.server === null && s.version === null && Object.keys(s.typed).length === 0 && s.check === null && !s.saving && !s.checking && !s.reading);
    // another account without a sign-out in between (a switched session)
    const g = await opened(sample());
    g.state.currentUser = { id: 'admin2', name: 'Second', role: 'Admin', permissions: {} };
    g.on('GET', '/api/office-alerts?', () => deferred().promise);
    const html = g.draw();
    check("another account never sees the first one's list, even for one draw", !html.includes('<li data-alert-id=') && html.includes('Reading the alerts…') && g.list().userId === 'admin2');
    // an acknowledge answered after sign-out touches nothing
    const h = await opened(sample());
    const ackGate = deferred();
    h.on('POST', '/api/office-alerts/', () => ackGate.promise);
    const going = h.sandbox.officeAlertsAck(ID('a'));
    h.state.currentUser = null;
    h.sandbox.trackingReset();
    ackGate.resolve({ alert: { ...sample()[0], acknowledgedAt: NOW } });
    await going;
    await settle();
    check('an acknowledge answered after sign-out says nothing and asks nothing more', h.notes.length === 0 && h.asked('/api/office-alerts/pulse').length === 0 && h.list().rows.length === 0);
  }

  // ---- 6. local mode and no access --------------------------------------------------------------
  {
    const f = fixture();
    f.sandbox.isServerModeEnabled = () => false;
    const html = f.draw();
    check('local mode: a short card says alerts need the server', html.includes('data-office-alerts-card="local"') && html.includes('Alerts need the server') && !html.includes('data-office-alerts-card="list"') && !html.includes('data-office-alerts-card="settings"'), text(html));
    check('and nothing is asked', f.calls.length === 0);
    f.state.language = 'ar';
    check('in Arabic too', f.draw().includes('التنبيهات تحتاج الخادم'));
    for (const name of ['officeAlertsRefresh', 'officeAlertsRetry', 'officeAlertsOlder', 'officeAlertsCheckNow', 'officeAlertsSaveSettings', 'officeAlertsRetrySettings']) await f.sandbox[name]();
    await f.sandbox.officeAlertsAck(ID('a'));
    f.sandbox.officeAlertsSetFilter('all');
    check('no button of the screen reaches the server in local mode', f.calls.length === 0);
    const g = fixture();
    g.state.currentUser = employee({ customers: ['view'], deliveries: ['view', 'assign'] });
    g.state.users[1] = g.state.currentUser;
    const none = g.draw();
    check('without the receipts screen: the no-access card and no request', none.includes('data-office-alerts-card="no-access"') && none.includes('No access') && g.calls.length === 0);
    g.state.currentUser = { id: 'd1', name: 'Driver', role: 'Delivery', permissions: {} };
    check('a driver gets the same', g.draw().includes('data-office-alerts-card="no-access"') && g.calls.length === 0);
    g.state.currentUser = null;
    check('nobody signed in: nothing is drawn from the server either', g.draw().includes('data-office-alerts-card="no-access"') && g.calls.length === 0);
  }

  // ---- 7. the Admin's settings card -------------------------------------------------------------
  {
    const f = fixture();
    const gate = deferred();
    f.on('GET', '/api/office-alerts?', () => listAnswer([]));
    f.on('GET', '/api/office-alerts/settings', () => gate.promise);
    f.draw();
    check('the card says it is reading the settings', f.html.includes('data-office-alerts-state="settings-reading"') && f.html.includes('Reading the settings…') && !f.html.includes('id="office-alerts-save"'));
    f.draw();
    check('the settings are asked for once', f.asked('/api/office-alerts/settings').length === 1);
    gate.resolve(settingsAnswer());
    await settle();
    const html = f.html;
    const value = id => (html.match(new RegExp(`<input id="office-alerts-set-${id}"[^>]* value="([^"]*)"`)) || [])[1];
    check('the limits arrive in their boxes', value('deliveryStuckHours') === '48' && value('adEndingDays') === '1' && value('receiptOverdueDays') === '30' && value('refundLargeUSD') === '100' && value('checkEveryMinutes') === '15', html.slice(html.indexOf('Limits'), html.indexOf('Limits') + 500));
    check('each box carries its range', /id="office-alerts-set-deliveryStuckHours" type="number" inputmode="numeric" min="1" max="720" step="1"/.test(html) && /id="office-alerts-set-adEndingDays"[^>]* min="0" max="14"/.test(html) && /id="office-alerts-set-receiptOverdueDays"[^>]* min="1" max="365"/.test(html) && /id="office-alerts-set-refundLargeUSD"[^>]* min="1" max="100000"/.test(html) && /id="office-alerts-set-checkEveryMinutes"[^>]* min="5" max="1440"/.test(html));
    check('a limit the server does not have is not drawn', !html.includes('office-alerts-set-adBudgetLowPercent') && !html.includes('office-alerts-kind-ad_budget_low'));
    const checked = id => new RegExp(`<input type="checkbox" id="${id}"[^>]* checked`).test(html);
    check('the switches show the server state', checked('office-alerts-set-enabled') && !checked('office-alerts-set-sendToChannel') && checked('office-alerts-kind-delivery_stuck') && checked('office-alerts-kind-ad_refund_large') && !checked('office-alerts-kind-receipt_unsettled') && count(html, 'id="office-alerts-kind-') === 5);
    check('the channel is off until an Admin switches it on, and Save waits for a change', /id="office-alerts-save"[^>]* disabled>Save settings/.test(html) && html.includes('id="office-alerts-unsaved" class="management-note hidden"'));
    // the channel line
    const line = html.slice(html.indexOf('data-office-alerts-channel="missing"'), html.indexOf('</details>', html.indexOf('data-office-alerts-channel="missing"')));
    check('a channel that is not set up is said honestly', line.includes('The alert channel is not set up on the server.') && line.includes('Nothing is sent until it is, even with this switch on.') && line.includes('kept by whoever hosts the app'), text(line));
    check('the setting name appears only behind "Technical details"', count(html, 'ALBAYAN_ALERT_WEBHOOK_URL') === 1 && /<details><summary>Technical details<\/summary><p>[^<]*ALBAYAN_ALERT_WEBHOOK_URL/.test(html));
    f.sandbox.officeAlertsSetFlag('sendToChannel', true);
    check('switched on while not set up, the line is urgent', f.html.includes('class="management-setup-task is-urgent" data-office-alerts-channel="missing"') && /id="office-alerts-set-sendToChannel"[^>]* checked/.test(f.html));
    check('what the message carries is said', html.includes('Never a name or a phone number.'));
    const ready = fixture();
    ready.on('GET', '/api/office-alerts?', () => listAnswer([], { channelConfigured: true }));
    ready.on('GET', '/api/office-alerts/settings', () => settingsAnswer({ sendToChannel: true }, 4, true));
    ready.draw();
    await settle();
    check('a channel that is set up has no warning and no setting name', !ready.html.includes('data-office-alerts-channel="missing"') && !ready.html.includes('ALBAYAN_ALERT_WEBHOOK_URL') && ready.html.includes('data-office-alerts-channel="ready"'));
    // the budget kind, when the server has it
    const budget = fixture();
    budget.on('GET', '/api/office-alerts?', () => listAnswer([]));
    budget.on('GET', '/api/office-alerts/settings', () => { const a = settingsAnswer({ adBudgetLowPercent: 10 }); a.settings.kinds.ad_budget_low = true; a.settings.kinds.future_kind = true; a.settings.kinds['bad key"'] = true; return a; });
    budget.draw();
    await settle();
    check('the budget limit and switch are drawn when the server has them; a kind from a newer server gets a switch; a key that is not a code gets none',
      /id="office-alerts-set-adBudgetLowPercent"[^>]* min="1" max="50"[^>]* value="10"/.test(budget.html) && budget.html.includes('id="office-alerts-kind-ad_budget_low"') && budget.html.includes('id="office-alerts-kind-future_kind"') && budget.html.includes('Other alerts: future_kind') && count(budget.html, 'id="office-alerts-kind-') === 7 && !budget.html.includes('bad key'));
  }
  {
    // validation, in the server's ranges
    const f = fixture();
    f.on('GET', '/api/office-alerts?', () => listAnswer([]));
    f.draw();
    await settle();
    const ok = (field, value) => { f.run('_officeAlertsSettings.typed = {}'); f.sandbox.officeAlertsSetField(field, value); return Object.keys(f.sandbox.officeAlertsDraft().problems).length === 0; };
    const edges = { deliveryStuckHours: [1, 720], adEndingDays: [0, 14], receiptOverdueDays: [1, 365], refundLargeUSD: [1, 100000], checkEveryMinutes: [5, 1440] };
    check('each limit takes both ends of its range', Object.entries(edges).every(([field, [lo, hi]]) => ok(field, String(lo)) && ok(field, String(hi))));
    check('and refuses one below and one above', Object.entries(edges).every(([field, [lo, hi]]) => !ok(field, String(lo - 1)) && !ok(field, String(hi + 1))));
    check('an empty box, a fraction, a minus, letters and an exponent are refused', ['', ' ', '2.5', '-3', 'abc', '1e2', '12 hours'].every(value => !ok('deliveryStuckHours', value)));
    check('a name that is not a limit is ignored', (f.sandbox.officeAlertsSetField('enabled', '1'), f.sandbox.officeAlertsSetField('__proto__', '1'), Object.keys(f.settings().typed).join()) === 'deliveryStuckHours');
    // Save with a bad number sends nothing and marks the box
    f.run('_officeAlertsSettings.typed = {}');
    f.sandbox.officeAlertsSetField('deliveryStuckHours', '0');
    f.sandbox.officeAlertsSetField('adEndingDays', '3');
    f.draw();
    check('with a change waiting Save is on and the card says "unsaved"; the box keeps what was typed', /id="office-alerts-save"[^>]* class="management-button is-primary">Save settings/.test(f.html) && f.html.includes('id="office-alerts-unsaved" class="management-note"') && /id="office-alerts-set-deliveryStuckHours"[^>]* value="0"/.test(f.html));
    let puts = 0;
    f.on('PUT', '/api/office-alerts/settings', () => { puts += 1; return settingsAnswer({}, 5); });
    await f.sandbox.officeAlertsSaveSettings();
    check('Save with a limit out of range sends nothing, says why and marks that box only', puts === 0 && f.notes.length === 1 && f.notes[0].kind === 'warning' && f.notes[0].body.includes('Nothing was saved.')
      && f.html.includes('id="office-alerts-set-deliveryStuckHours-problem" class="management-dialog-error" role="alert">Type a whole number from 1 to 720.') && !f.html.includes('office-alerts-set-adEndingDays-problem'), JSON.stringify(f.notes));
    f.sandbox.officeAlertsSetField('deliveryStuckHours', '72');
    f.draw();
    check('typing again takes the mark away', !f.html.includes('office-alerts-set-deliveryStuckHours-problem'));
  }
  {
    // save
    const f = fixture();
    f.on('GET', '/api/office-alerts?', () => listAnswer([]));
    f.on('GET', '/api/office-alerts/settings', () => { const a = settingsAnswer(); a.settings.futureSetting = { keep: 1 }; a.settings.kinds.future_kind = true; return a; });
    f.draw();
    await settle();
    await f.sandbox.officeAlertsSaveSettings();
    check('Save with nothing changed sends nothing', f.calls.filter(call => call.method === 'PUT').length === 0);
    f.sandbox.officeAlertsSetField('deliveryStuckHours', '72');
    f.sandbox.officeAlertsSetField('adEndingDays', '1');           // typed, but the same as saved
    f.sandbox.officeAlertsSetFlag('sendToChannel', true);
    f.sandbox.officeAlertsSetKind('receipt_unsettled', true);
    f.sandbox.officeAlertsSetKind('no_such_kind', true);
    const gate = deferred();
    f.on('PUT', '/api/office-alerts/settings', () => gate.promise);
    const lists = f.lists().length;
    const saving = f.sandbox.officeAlertsSaveSettings();
    f.sandbox.officeAlertsSaveSettings();
    const puts = f.calls.filter(call => call.method === 'PUT');
    check('Save sends once: the whole settings with the changes on top and the version it read', puts.length === 1 && puts[0].path === '/api/office-alerts/settings' && puts[0].body.expectedVersion === 4
      && JSON.stringify(puts[0].body.settings) === JSON.stringify({ enabled: true, kinds: { delivery_stuck: true, ad_ending: true, receipt_overdue: true, ad_refund_large: true, receipt_unsettled: true, future_kind: true }, deliveryStuckHours: 72, adEndingDays: 1, receiptOverdueDays: 30, refundLargeUSD: 100, sendToChannel: true, checkEveryMinutes: 15, futureSetting: { keep: 1 } }), JSON.stringify(puts.map(p => p.body)));
    check('while saving the button waits', /id="office-alerts-save"[^>]* disabled>Saving…/.test(f.html));
    gate.resolve(settingsAnswer({ deliveryStuckHours: 72, sendToChannel: true }, 5));
    await saving;
    await settle();
    check('saved: the new version is kept, nothing is left unsaved and the person is told', f.settings().version === 5 && Object.keys(f.settings().typed).length === 0 && Object.keys(f.settings().flags).length === 0 && Object.keys(f.settings().kinds).length === 0
      && f.notes.length === 1 && f.notes[0].kind === 'success' && /id="office-alerts-save"[^>]* disabled>Save settings/.test(f.html) && /id="office-alerts-set-deliveryStuckHours"[^>]* value="72"/.test(f.html), JSON.stringify(f.notes));
    check('the list is read again after a save (it says whether the checks are on)', f.lists().length === lists + 1);
    // an answer without the settings: they are asked for
    const g = fixture();
    g.on('GET', '/api/office-alerts?', () => listAnswer([]));
    g.draw();
    await settle();
    g.on('PUT', '/api/office-alerts/settings', () => ({ ok: true }));
    g.sandbox.officeAlertsSetFlag('enabled', false);
    const gets = g.asked('/api/office-alerts/settings').filter(call => call.method === 'GET').length;
    await g.sandbox.officeAlertsSaveSettings();
    await settle();
    check('a save answered without the settings reads them instead of guessing the version', g.asked('/api/office-alerts/settings').filter(call => call.method === 'GET').length === gets + 1 && g.notes[0].kind === 'success');
    // typed while the save was on its way
    const h = fixture();
    h.on('GET', '/api/office-alerts?', () => listAnswer([]));
    h.draw();
    await settle();
    const slow = deferred();
    h.on('PUT', '/api/office-alerts/settings', () => slow.promise);
    h.sandbox.officeAlertsSetField('deliveryStuckHours', '72');
    const going = h.sandbox.officeAlertsSaveSettings();
    h.sandbox.officeAlertsSetField('deliveryStuckHours', '96');
    slow.resolve(settingsAnswer({ deliveryStuckHours: 72 }, 5));
    await going;
    await settle();
    check('what was typed during a save stays on the card, unsaved', h.settings().typed.deliveryStuckHours === '96' && /id="office-alerts-set-deliveryStuckHours"[^>]* value="96"/.test(h.html) && /id="office-alerts-save"[^>]* class="management-button is-primary">Save settings/.test(h.html));
  }
  {
    // 409 and other failures of a save
    const f = fixture();
    f.on('GET', '/api/office-alerts?', () => listAnswer([]));
    f.draw();
    await settle();
    f.sandbox.officeAlertsSetField('deliveryStuckHours', '72');
    f.on('GET', '/api/office-alerts/settings', () => settingsAnswer({ receiptOverdueDays: 60 }, 9));
    let fail = () => httpError(409, 'The settings changed. Reload and try again.');
    f.on('PUT', '/api/office-alerts/settings', (pathname, options) => { if (fail) throw fail(); return settingsAnswer({ ...options.body.settings }, 10); });
    await f.sandbox.officeAlertsSaveSettings();
    await settle();
    check('409: the person is told, the latest settings are read and what was typed stays on top',
      f.notes.length === 1 && f.notes[0].kind === 'warning' && f.notes[0].title === 'Settings changed elsewhere' && f.settings().version === 9 && /id="office-alerts-set-receiptOverdueDays"[^>]* value="60"/.test(f.html) && /id="office-alerts-set-deliveryStuckHours"[^>]* value="72"/.test(f.html) && !f.settings().saving, JSON.stringify(f.notes));
    fail = null;
    await f.sandbox.officeAlertsSaveSettings();
    await settle();
    const last = f.calls.filter(call => call.method === 'PUT').slice(-1)[0];
    check('saving again sends the new version, the other admin\'s value and this one\'s change', last.body.expectedVersion === 9 && last.body.settings.receiptOverdueDays === 60 && last.body.settings.deliveryStuckHours === 72 && f.settings().version === 10);
    f.sandbox.officeAlertsSetField('deliveryStuckHours', '100');
    fail = () => httpError(422, 'settings.deliveryStuckHours: must be between 1 and 720');
    f.notes.length = 0;
    await f.sandbox.officeAlertsSaveSettings();
    await settle();
    check('a refusal shows the server sentence and keeps what was typed', f.notes[0].kind === 'error' && f.notes[0].body.includes('settings.deliveryStuckHours') && f.settings().typed.deliveryStuckHours === '100' && !f.settings().saving);
    fail = offline;
    f.notes.length = 0;
    const gets = f.asked('/api/office-alerts/settings').filter(call => call.method === 'GET').length;
    await f.sandbox.officeAlertsSaveSettings();
    await settle();
    check('no answer to a save: not confirmed, and the settings are read again', f.notes[0].title === 'Save not confirmed' && f.asked('/api/office-alerts/settings').filter(call => call.method === 'GET').length === gets + 1);
    // the settings cannot be read
    const g = fixture();
    g.on('GET', '/api/office-alerts?', () => listAnswer([]));
    let settingsReply = () => { throw httpError(500, 'boom'); };
    g.on('GET', '/api/office-alerts/settings', () => settingsReply());
    g.draw();
    await settle();
    check('settings that cannot be read: the problem and Try again, no form, no "Reading…"', g.html.includes('data-office-alerts-problem="settings"') && g.html.includes('Could not read the alert settings.') && g.html.includes('onclick="officeAlertsRetrySettings()"') && !g.html.includes('id="office-alerts-save"') && !g.html.includes('Reading the settings…'));
    g.draw(); g.draw();
    check('a draw does not ask for them again at once', g.asked('/api/office-alerts/settings').length === 1);
    settingsReply = () => ({ settings: { enabled: true }, version: 'seven' });
    g.sandbox.officeAlertsRetrySettings();
    await settle();
    check('settings without a readable version are a problem, not a form', g.html.includes('The server answer could not be read.') && !g.html.includes('id="office-alerts-save"'));
    settingsReply = () => settingsAnswer();
    g.sandbox.officeAlertsRetrySettings();
    await settle();
    check('Try again brings the form', g.html.includes('id="office-alerts-save"') && !g.html.includes('data-office-alerts-problem="settings"'));
  }
  {
    // Check now
    const f = fixture();
    f.pulse = { openCount: 0 };
    f.on('GET', '/api/office-alerts?', () => listAnswer([]));
    f.draw();
    await settle();
    const gate = deferred();
    f.on('POST', '/api/office-alerts/check', () => gate.promise);
    const lists = f.lists().length;
    const going = f.sandbox.officeAlertsCheckNow();
    f.sandbox.officeAlertsCheckNow();
    const posts = f.calls.filter(call => call.method === 'POST');
    check('Check now posts once and the button waits', posts.length === 1 && posts[0].path === '/api/office-alerts/check' && /id="office-alerts-check"[^>]* disabled aria-busy="true">Checking…/.test(f.html));
    f.pulse = { openCount: 5 };
    f.on('GET', '/api/office-alerts?', () => listAnswer(sample()));
    gate.resolve({ raised: 2, resolved: 1, openCount: 5 });
    await going;
    await settle();
    check('the card says what the check found', f.html.includes('data-office-alerts-check="done">The check finished. New alerts: 2. Resolved: 1. Open now: 5.</p>'), text(f.html).slice(-300));
    check('the list is read again and the startup count follows', f.lists().length === lists + 1 && count(f.html, '<li data-alert-id=') === 5 && f.run('_officeAlerts.open') === 5);
    // 429
    f.on('POST', '/api/office-alerts/check', () => { throw Object.assign(new Error('Rate limited. Try again in 42 seconds.'), { status: 429, retryAfter: 42 }); });
    await f.sandbox.officeAlertsCheckNow();
    await settle();
    check('429: the wait is said in words and the old result is gone', f.html.includes('data-office-alerts-check="problem">A check ran less than a minute ago. Try again in 42 seconds.</p>') && !f.html.includes('data-office-alerts-check="done"') && !/id="office-alerts-check"[^>]* disabled/.test(f.html), text(f.html).slice(-300));
    const wait = (n, lang) => { f.state.language = lang; return f.sandbox.officeAlertsWaitText(n); };
    check('the wait in both languages, with and without a readable number',
      wait(1, 'en') === 'Try again in 1 second.' && wait(2, 'en') === 'Try again in 2 seconds.' && wait(59.2, 'en') === 'Try again in a minute.' && wait(NaN, 'en') === 'Try again in a minute.' && wait(undefined, 'en') === 'Try again in a minute.' && wait(90, 'en') === 'Try again in a minute.'
      && wait(1, 'ar') === 'حاول مجدداً بعد ثانية واحدة.' && wait(2, 'ar') === 'حاول مجدداً بعد ثانيتين.' && wait(7, 'ar') === 'حاول مجدداً بعد 7 ثوانٍ.' && wait(42, 'ar') === 'حاول مجدداً بعد 42 ثانية.' && wait(0, 'ar') === 'حاول مجدداً بعد دقيقة.');
    f.state.language = 'ar';
    await f.sandbox.officeAlertsCheckNow();
    await settle();
    check('429 in Arabic', f.html.includes('أُجري فحص قبل أقل من دقيقة. حاول مجدداً بعد 42 ثانية.'));
    f.state.language = 'en';
    f.on('POST', '/api/office-alerts/check', () => { throw httpError(403, 'Admins only'); });
    await f.sandbox.officeAlertsCheckNow();
    await settle();
    check('another refusal is shown in the server words', f.html.includes('data-office-alerts-check="problem">Admins only</p>'));
    f.on('POST', '/api/office-alerts/check', () => ({ ok: true }));
    await f.sandbox.officeAlertsCheckNow();
    await settle();
    check('a check answered without numbers invents none', f.html.includes('data-office-alerts-check="done">The check finished.</p>'));
    f.on('POST', '/api/office-alerts/check', () => ({ raised: 0, resolved: 0, openCount: 5, busy: true }));
    await f.sandbox.officeAlertsCheckNow();
    await settle();
    check('a check that met another one running says so instead of "0 new"', f.html.includes('data-office-alerts-check="done">Another check is running right now. What it finds will show in the list.</p>') && !f.html.includes('New alerts: 0'));
    f.state.language = 'ar';
    f.on('POST', '/api/office-alerts/check', () => ({ raised: 0, resolved: 3, openCount: 2 }));
    await f.sandbox.officeAlertsCheckNow();
    await settle();
    check('the result in Arabic', f.html.includes('انتهى الفحص. تنبيهات جديدة: 0. تم حلها: 3. المفتوحة الآن: 2.'));
  }
  {
    // a person who is not an Admin
    const f = fixture();
    f.state.currentUser = employee({ receipts: ['view'], customers: ['view', 'viewBalance'], ads: ['view'], deliveries: ['view', 'assign'] });
    f.state.users[1] = f.state.currentUser;
    f.on('GET', '/api/office-alerts?', () => listAnswer(sample().slice(0, 3), { enabled: false }));
    f.draw();
    await settle();
    check('a non-admin sees the list and never the settings card', count(f.html, '<li data-alert-id=') === 3 && !f.html.includes('data-office-alerts-card="settings"') && !f.html.includes('office-alerts-save') && !f.html.includes('office-alerts-check') && !f.html.includes('ALBAYAN_ALERT_WEBHOOK_URL'));
    check('and the settings route is never asked', f.asked('/api/office-alerts/settings').length === 0);
    check('switched-off checks are said, without pointing a non-admin to settings', f.html.includes('The checks are switched off, so no new alert is raised.') && !f.html.includes('Switch them on in the settings below.'));
    await f.sandbox.officeAlertsReadSettings(true);
    f.sandbox.officeAlertsRetrySettings();
    await f.sandbox.officeAlertsSaveSettings();
    await f.sandbox.officeAlertsCheckNow();
    f.sandbox.officeAlertsSetField('deliveryStuckHours', '1');
    f.sandbox.officeAlertsSetFlag('sendToChannel', true);
    f.sandbox.officeAlertsSetKind('delivery_stuck', false);
    check('called by hand, the Admin functions still do nothing for a non-admin', f.calls.every(call => call.method === 'GET' && !call.path.includes('/settings')) && Object.keys(f.settings().typed).length === 0 && Object.keys(f.settings().flags).length === 0);
    check('a person with the statement gate gets its button', f.html.includes('onclick="openCustomerStatement(this.dataset.recordId)"'));
    f.state.currentUser.permissions = { receipts: ['view'], customers: ['view'] };
    check('without the balance permission the overdue alert opens the receipt instead', !f.draw().includes('openCustomerStatement') && f.html.includes('data-record-id="r2" onclick="openReceiptRecord(this.dataset.recordId)"') && !f.html.includes('officeAlertsOpenDelivery') && !f.html.includes('officeAlertsOpenAd'));
    // an Admin with the checks off is pointed to the settings
    const g = fixture();
    g.on('GET', '/api/office-alerts?', () => listAnswer([], { enabled: false }));
    g.on('GET', '/api/office-alerts/settings', () => settingsAnswer({ enabled: false }));
    g.draw();
    await settle();
    check('an Admin with the checks off is pointed to the settings, and the switch shows off', g.html.includes('Switch them on in the settings below.') && !/id="office-alerts-set-enabled"[^>]* checked/.test(g.html));
  }

  // ---- 8. source rules of the file ----------------------------------------------------------------
  {
    const f = fixture();
    f.pulse = { openCount: 7 };
    const everything = [...sample(), alertRow('f', 'wallet_low', 'x', 'y', {}), alertRow('g', 'ad_budget_low', 'ads', 'a1', { adId: 'a1' }), alertRow('h', 'ad_ending', 'ads', 'a1', { adId: 'a1' }, { resolvedAt: NOW })];
    f.on('GET', '/api/office-alerts?', () => listAnswer(everything, { nextBefore: 'c1' }));
    f.on('GET', '/api/office-alerts/settings', () => { const a = settingsAnswer({ adBudgetLowPercent: 10 }); a.settings.kinds.ad_budget_low = true; return a; });
    f.draw();
    await settle();
    f.sandbox.officeAlertsSetField('deliveryStuckHours', '0');
    await f.sandbox.officeAlertsSaveSettings();
    const pages = [f.html];
    f.state.language = 'ar';
    pages.push(f.draw());
    f.sandbox.isServerModeEnabled = () => false;
    pages.push(f.draw());
    const html = pages.join('\n');
    const handlers = [...html.matchAll(/\son[a-z]+="([^"]*)"/g)].map(m => m[1]);
    const argument = "(?:'[A-Za-z0-9_ -]*'|this\\.value|this\\.checked|this\\.dataset\\.[A-Za-z]+)";
    const shape = new RegExp(`^([A-Za-z_][A-Za-z0-9_]*)\\((?:${argument}(?:, ${argument})*)?\\)$`);
    const bad = handlers.filter(h => !shape.test(h) || typeof f.sandbox[h.match(shape)[1]] !== 'function');
    check('every inline handler is one call of an existing global function with literal, this.value, this.checked or this.dataset arguments', handlers.length > 30 && bad.length === 0, bad.join(' | '));
    check('no record id is written inside a handler', !handlers.some(h => /oal_|'r1'|'a1'|'c1'/.test(h)));
    const inputs = [...html.matchAll(/<(input|select|textarea)\b[^>]*>/g)].map(m => m[0]);
    const ids = inputs.map(tag => (tag.match(/\sid="([^"]+)"/) || [])[1]);
    check('every input has an id, and no id is used twice on a screen', inputs.length >= 20 && ids.every(Boolean) && [pages[0], pages[1]].every(page => { const seen = [...page.matchAll(/\sid="([^"]+)"/g)].map(m => m[1]); return new Set(seen).size === seen.length; }), ids.join());
    check('every input has a label', inputs.every(tag => html.includes(`<label for="${(tag.match(/\sid="([^"]+)"/) || [])[1]}"`)));
    check('every button says it is a button', [...html.matchAll(/<button\b[^>]*>/g)].every(m => m[0].includes('type="button"')));
    check('the source opens no browser dialog', !/(^|[^A-Za-z0-9_.$])(alert|confirm|prompt)\s*\(/m.test(SOURCE) && !/window\.(alert|confirm|prompt)/.test(SOURCE));
    check('dates only through fmtDay, money only through the app writers', !/toLocale(String|DateString|TimeString)\s*\(|\.toFixed\s*\(|Intl\./.test(SOURCE) && /fmtDay\(/.test(SOURCE) && /shellUsd\(/.test(SOURCE));
    const literals = SOURCE.match(/'(?:[^'\\\n]|\\.)*'|`(?:[^`\\]|\\.)*`/g) || [];
    const arabic = literals.filter(s => /[\u0600-\u06FF]/.test(s));
    // A template that holds a whole shellText(...) call carries both sides; its own Arabic part is checked by the simpler literals inside it.
    const usd = arabic.filter(s => !/shellText\(/.test(s) && /USD|LYD/.test(s));
    check('no Arabic text says "USD" or "LYD"', arabic.length > 80 && usd.length === 0, usd.join(' | '));
    check('the rendered Arabic screens do not either', !/USD|LYD/.test(text(pages[1])) && !/USD|LYD/.test(text(pages[2])));
    const calls = [...SOURCE.matchAll(/shellText\(/g)].length;
    check('texts go through shellText with an English and an Arabic side', calls > 100 && !/isAr \?/.test(SOURCE.replace(/dir="\$\{isAr \? 'rtl' : 'ltr'\}"/g, '')));
    const functions = [...SOURCE.matchAll(/^(?:async )?function ([A-Za-z0-9_]+)/gm)].map(m => m[1]);
    const variables = [...SOURCE.matchAll(/^(?:let|const|var) ([A-Za-z0-9_$]+)/gm)].map(m => m[1]);
    check('every function is officeAlerts… (or the view) and every module variable _officeAlerts…, never _officeAlerts itself',
      functions.length > 30 && functions.every(name => /^officeAlerts[A-Z]/.test(name) || name === 'renderOfficeAlertsView') && variables.length >= 3 && variables.every(name => /^_officeAlerts[A-Z]/.test(name)), [...functions, ...variables].filter(name => !/^_?officeAlerts[A-Z]/.test(name)).join());
    const clashes = Object.entries(f.taken).filter(([, type]) => type !== 'undefined').map(([name]) => name);
    check('no name of the file exists in the startup sources', clashes.length === 0, clashes.join());
    check('the file calls into no system (Ads Studio, Clothes)', !/\b(studio[A-Z]|adsStudio|clothes[A-Z])/.test(SOURCE));
    check('the required entry points exist', ['renderOfficeAlertsView', 'officeAlertsReset', 'officeAlertsOnPulse'].every(name => typeof f.sandbox[name] === 'function'));
    check('the screen never writes a receipt, an ad or a customer', !/saveState|persist|apiMutate|\/api\/collections|state\.(receipts|ads|customers)\s*(=|\.push|\.splice)/.test(SOURCE));
    const paths = [...SOURCE.matchAll(/['`](\/api\/[^'`?$]*)/g)].map(m => m[1]);
    check('it talks to the office-alerts routes only', paths.length >= 5 && paths.every(p => p.startsWith('/api/office-alerts')), paths.join());
    check('the page uses the design system pieces', /hubPageHeader\(/.test(SOURCE) && ['management-card', 'management-section-heading', 'management-attention-list', 'management-button', 'management-empty'].every(name => html.includes(name) || SOURCE.includes(name)) && /shellPill\(/.test(SOURCE) && html.includes('data-lucide='));
  }

  // ---- 9. the owner dashboard line ----------------------------------------------------------------
  {
    const f = fixture({ allLazy: true });
    f.state.currentView = 'control-center';
    const office = () => (f.sandbox.getControlCenterAttention(f.sandbox.getControlCenterToday(), null).find(group => group.id === 'office') || { lines: [] }).lines;
    const line = () => office().find(item => item.id === 'office-alerts');
    check('no open alert: no line', !line());
    f.run('_officeAlerts.open = 3');
    const three = line();
    check('open alerts: one line with the count and a button to the alerts', !!three && three.count === 3 && three.title === 'alerts are open' && three.label === 'Open alerts' && three.open === "navigateTo('alerts')" && three.tone === 'amber', JSON.stringify(three));
    f.run('_officeAlerts.open = 1');
    check('one alert reads in the singular', line().title === 'alert is open' && line().count === 1);
    f.state.language = 'ar';
    f.run('_officeAlerts.open = 4');
    check('in Arabic', line().title === 'تنبيهات مفتوحة' && line().label === 'فتح التنبيهات' && /[\u0600-\u06FF]/.test(line().detail) && !/[A-Za-z]/.test(line().detail));
    f.state.language = 'en';
    const html = f.sandbox.renderControlCenterLine(line());
    check('the line draws like the others', html.includes('data-attention="office-alerts"') && html.includes('<bdi>4</bdi>') && html.includes(`onclick="navigateTo('alerts')"`));
    f.run("_officeAlerts.open = 'x'");
    check('a count that cannot be read is no line, never NaN', !line());
    f.run('_officeAlerts.open = 2');
    const ids = office().map(item => item.id);
    check('the line sits in the Office group after the others', ids[ids.length - 1] === 'office-alerts', ids.join());
    const today = f.sandbox.renderControlCenterToday(false);
    check('"Needs you today" shows it', today.includes('data-attention="office-alerts"') && today.includes('alerts are open'));
  }

  check('no screen kept redrawing itself (a read that asks again on every draw)', runaway === false);
  if (failed) { console.error(`\n${failed} check(s) failed`); process.exit(1); }
  console.log('\nAll office-alerts checks passed.');
})().catch(error => { console.error(error); process.exit(1); });
