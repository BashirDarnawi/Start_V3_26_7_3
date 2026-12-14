#!/usr/bin/env node
// Bug hunt round 5, src/11-routing-cloud.js, run against the authoritative src/ fragments (the whole startup
// bundle, through scripts/helpers/load-browser-source.js).
//   r5-11#18 Escape over the duplicate receipt-number warning, or over the ad edit-history dialog, fell through to
//            the shortcut handler with state.activeModal still set: closeModal() threw away the unsaved form
//            underneath (its photos too), and the history dialog stayed on screen alone over nothing.
//   r5-11#19 Desktop browser: a Back that only closed a dialog on a linked Receipts or Ads list (?customer=,
//            ?receipt=) reset that list's own filters, so Collect's unpaid list became all of the customer's receipts.
//   r5-11#20 Phone browser: picking the screen already on show from the menu drawer or the search palette overwrote
//            that overlay's history sentinel with a duplicate entry, so the next Back press did nothing.
// Run: node scripts/bughunt/r5-11_routing_cloud.test.js   (exits 1 when any check fails)
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const loadBrowserSource = require('../helpers/load-browser-source.js');

let failed = 0;
async function check(name, fn) {
  try {
    await fn();
    console.log(`ok   - ${name}`);
  } catch (error) {
    failed += 1;
    console.log(`FAIL - ${name}\n       ${String(error && error.stack || error).split('\n').slice(0, 3).join('\n       ')}`);
  }
}
function assert(cond, message) { if (!cond) throw new Error(message || 'assertion failed'); }
const settle = () => new Promise(resolve => setImmediate(() => setImmediate(resolve)));
const same = (actual, expected) => JSON.stringify(actual) === JSON.stringify(expected);

// The loader's document drops listeners, so the key handlers are registered again from the same source text.
const routingSource = fs.readFileSync(path.resolve(__dirname, '../../src/11-routing-cloud.js'), 'utf8');
const keyboardSection = routingSource.slice(routingSource.indexOf('function executeCommand('), routingSource.indexOf('// CLOUD SYNC (Simplified)'));

// The whole client in a small browser: a session history whose back()/go() traverse asynchronously and then fire
// popstate (as browsers do), a <body> whose direct children are the overlay surfaces, and the document's keydown
// listeners dispatched in browser order (capture, then bubble).
function browser({ url, view, phone = false }) {
  const f = loadBrowserSource();
  const { sandbox, state, run, questionBox } = f;
  const ORIGIN = 'http://localhost';
  const entries = [];
  let index = -1;
  const popListeners = [];
  const clone = value => (value == null ? null : JSON.parse(JSON.stringify(value)));
  const norm = next => { const u = new URL(String(next), ORIGIN); return u.pathname + u.search; };
  const here = () => new URL(entries[Math.max(index, 0)]?.url || url, ORIGIN);
  const location = {
    get pathname() { return here().pathname; }, get search() { return here().search; }, get href() { return here().href; },
    origin: ORIGIN, hostname: 'localhost', protocol: 'http:', hash: ''
  };
  const history = {
    get state() { return entries[index] ? clone(entries[index].state) : null; },
    get length() { return entries.length; },
    pushState(value, _title, next) { entries.splice(index + 1); entries.push({ url: norm(next), state: clone(value) }); index += 1; },
    replaceState(value, _title, next) { entries[index] = { url: norm(next), state: clone(value) }; },
    back() { this.go(-1); },
    go(delta) {
      setImmediate(() => {
        const to = index + delta;
        if (to < 0 || to >= entries.length) return;
        index = to;
        popListeners.slice().forEach(fn => fn({ state: clone(entries[index].state) }));
      });
    }
  };
  history.pushState({ view }, '', url);
  Object.assign(sandbox, { URL, URLSearchParams, location, history });
  Object.assign(sandbox.window, { location, history });
  sandbox.window.addEventListener = (type, fn) => { if (type === 'popstate') popListeners.push(fn); };
  sandbox.window.removeEventListener = (type, fn) => { const at = popListeners.indexOf(fn); if (type === 'popstate' && at >= 0) popListeners.splice(at, 1); };

  const kids = [];
  const make = () => ({
    tagName: 'DIV', id: '', className: '', style: {}, dataset: {}, innerHTML: '', isConnected: false,
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    setAttribute() {}, getAttribute: () => null, appendChild() {}, addEventListener() {}, removeEventListener() {}, focus() {},
    querySelector: () => null, querySelectorAll: () => [],
    remove() { const at = kids.indexOf(this); if (at >= 0) kids.splice(at, 1); this.isConnected = false; }
  });
  const attach = el => { kids.push(el); el.isConnected = true; return el; };
  const matches = (el, part) => {
    const selector = part.trim().replace(/\\\//g, '/');
    if (selector.startsWith('#')) return el.id === selector.slice(1);
    const have = String(el.className).split(/\s+/);
    return selector.startsWith('.') && selector.slice(1).split('.').every(name => have.includes(name));
  };
  const doc = sandbox.document;
  doc.createElement = make;
  doc.body.appendChild = attach;
  doc.body.insertAdjacentHTML = (_where, html) => {
    const found = /<div id="([^"]+)"[^>]*?class="([^"]*)"/.exec(html);
    if (found) attach(Object.assign(make(), { id: found[1], className: found[2], innerHTML: html }));
  };
  doc.getElementById = id => kids.find(el => el.id === id) || null;
  doc.querySelectorAll = selector => kids.filter(el => String(selector).split(',').some(part => matches(el, part)));
  doc.querySelector = selector => doc.querySelectorAll(selector)[0] || null;
  sandbox.getComputedStyle = sandbox.window.getComputedStyle = () => ({ zIndex: 'auto' });

  const keyListeners = [];
  doc.addEventListener = (type, fn, options) => keyListeners.push({ type, fn, capture: options === true || !!(options && options.capture) });
  doc.removeEventListener = (type, fn) => { const at = keyListeners.findIndex(l => l.type === type && l.fn === fn); if (at >= 0) keyListeners.splice(at, 1); };
  vm.runInContext(keyboardSection, sandbox, { filename: 'src/11-routing-cloud.js (keyboard section)' });
  const press = key => {
    const event = {
      key, ctrlKey: false, metaKey: false, defaultPrevented: false, stopped: false, stoppedNow: false,
      preventDefault() { this.defaultPrevented = true; },
      stopPropagation() { this.stopped = true; },
      stopImmediatePropagation() { this.stopped = true; this.stoppedNow = true; }
    };
    for (const capture of [true, false]) {
      for (const listener of keyListeners.slice()) {
        if (event.stoppedNow) break;
        if (listener.type === 'keydown' && listener.capture === capture) listener.fn(event);
      }
      if (event.stopped) break;
    }
    return event;
  };

  if (phone) run('Platform._cache = Object.assign({}, Platform.detect(), { isMobile: true, isMobileBrowser: true, isCapacitor: false })');
  assert(run('isPhoneBrowserHistoryManaged()') === phone, `the fixture is a ${phone ? 'phone' : 'desktop'} browser`);
  state.currentView = view;
  state.customers = [{ id: 'c1', name: 'Customer One', createdBy: 'admin' }, { id: 'c2', name: 'Customer Two', createdBy: 'admin' }];
  state.receipts = [
    { id: 'R1', customerId: 'c1', createdBy: 'admin', finalReceiptNo: 'R-1001' },
    { id: 'R2', customerId: 'c2', createdBy: 'admin', finalReceiptNo: 'R-2002' }
  ];
  run('setupUrlRouting()');
  // The overlay observer (a MutationObserver) runs as a microtask once a tap's handler has returned.
  const tap = code => { const result = run(code); run('_handleOverlayDomChange()'); return result; };
  const pressBack = async () => { history.back(); await settle(); run('_handleOverlayDomChange()'); };
  const trail = () => entries.slice(0, index + 1).map(e => e.url + (e.state && e.state.overlaySentinel ? '(sentinel)' : ''));
  const form = () => attach(Object.assign(make(), { id: 'app-modal', className: 'mobile-dialog-overlay app-dialog-overlay fixed inset-0 bg-slate-900/60 backdrop-blur-sm z-50' }));
  return { sandbox, state, run, questionBox, doc, press, tap, pressBack, trail, form };
}

(async () => {
  // ---------- #18 Escape over a dialog that sits above a form ----------
  await check('r5-11#18 Escape over the duplicate receipt-number warning closes only the warning; the receipt form keeps what was typed', async () => {
    const b = browser({ url: '/receipts', view: 'receipts' });
    b.state.activeModal = 'receipt';
    b.run("updateUrlParams({ modal: 'receipt', id: 'new' })");
    const form = b.form();
    b.state.tempReceiptPhotos = ['data:image/png;base64,iVBORw0KGgo='];
    b.run("showDuplicateReceiptWarning('1001', 'Customer One', 'c1')");  // what saveReceipt shows for a taken number
    assert(b.doc.getElementById('duplicate-receipt-warning'), 'the real warning opened');
    const event = b.press('Escape');
    assert(!b.doc.getElementById('duplicate-receipt-warning'), 'the warning closed');
    assert(b.state.activeModal === 'receipt' && form.isConnected, `the receipt form stays open (activeModal=${b.state.activeModal}, form=${form.isConnected})`);
    assert(b.state.tempReceiptPhotos.length === 1, 'the attached photo is kept');
    assert(event.defaultPrevented && event.stoppedNow, 'the key press is taken');
  });

  await check('r5-11#18 Escape over the ad edit history closes only the history; the ad form stays with its unsaved photos', async () => {
    const b = browser({ url: '/ads', view: 'ads' });
    b.state.ads = [{ id: 'A1', customerId: 'c1', pageId: 'p1', createdAt: '2026-12-01T09:00:00Z',
      editHistory: [{ editedAt: '2026-12-02T10:00:00Z', editedBy: 'Admin', changes: [{ field: 'budget', from: 10, to: 20 }] }] }];
    b.state.activeModal = 'ad';
    b.state.modalData = { id: 'A1' };
    b.run("updateUrlParams({ modal: 'ad', id: 'A1' })");
    const form = b.form();
    b.state.tempAdPhotos = ['data:image/png;base64,iVBORw0KGgo='];
    b.run("showAdEditHistory('A1')");  // the History button in the ad form's header
    assert(b.doc.getElementById('edit-history-modal'), 'the real history dialog opened');
    b.press('Escape');
    assert(!b.doc.getElementById('edit-history-modal'), 'the history dialog closed (closeModal never swept it: bg-black/50)');
    assert(b.state.activeModal === 'ad' && form.isConnected, `the ad form stays open (activeModal=${b.state.activeModal}, form=${form.isConnected})`);
    assert(b.state.tempAdPhotos.length === 1, 'the unsaved photo is kept');
  });

  await check('guard #18: with nothing left above it, the next Escape closes the form as before', async () => {
    const b = browser({ url: '/receipts', view: 'receipts' });
    b.state.activeModal = 'receipt';
    const form = b.form();
    b.run("showDuplicateReceiptWarning('1001', 'Customer One', 'c1')");
    b.press('Escape');
    b.press('Escape');
    assert(b.state.activeModal === null && !form.isConnected, `the second press closed the form (activeModal=${b.state.activeModal})`);
  });

  await check('guard #18: the question box over the warning keeps its own Escape (it answers "no"; warning and form stay)', async () => {
    const b = browser({ url: '/receipts', view: 'receipts' });
    Object.assign(b.sandbox, b.questionBox);
    b.run("Security.escapeHtml = text => String(text ?? '')");  // this fake document has no innerHTML
    b.state.activeModal = 'receipt';
    const form = b.form();
    b.run("showDuplicateReceiptWarning('1001', 'Customer One', 'c1')");
    let answer = 'pending';
    b.sandbox.appConfirm('Leave this receipt?').then(value => { answer = value; });
    assert(b.doc.getElementById('app-ask'), 'the real question box opened');
    b.press('Escape');
    await settle();
    assert(answer === false && !b.doc.getElementById('app-ask'), `the question was answered no (answer=${answer})`);
    assert(b.doc.getElementById('duplicate-receipt-warning') && form.isConnected && b.state.activeModal === 'receipt', 'the warning and the form stay');
  });

  // ---------- #19 desktop Back that only closes a dialog on a linked list ----------
  await check('r5-11#19 desktop Back that only closes a receipt dialog on Collect\'s linked list keeps its unpaid filter and sort', async () => {
    const b = browser({ url: '/collect', view: 'collect' });
    assert(b.run("openCustomerReceipts('c1')") === true, 'the customer link opened');
    b.state.receiptStatusFilter = 'not_paid';  // what openDebtorCollection sets
    b.state.receiptSortBy = 'oldest';          // the user's own sort on that list
    b.state.activeModal = 'receipt';           // editReceipt: the dialog and its own ?modal= entry
    b.state.modalData = { id: 'R1' };
    b.run("updateUrlParams({ modal: 'receipt', id: 'R1' })");
    b.form();
    assert(same(b.trail(), ['/collect', '/receipts?customer=c1', '/receipts?customer=c1&modal=receipt&id=R1']), `history: ${b.trail()}`);
    await b.pressBack();
    assert(b.state.activeModal === null, 'Back closed the dialog');
    assert(b.state.receiptCustomerFilter === 'c1', 'the link stays');
    assert(b.state.receiptStatusFilter === 'not_paid', `the unpaid filter stays (got ${b.state.receiptStatusFilter})`);
    assert(b.state.receiptSortBy === 'oldest', `the sort stays (got ${b.state.receiptSortBy})`);
  });

  await check('r5-11#19 desktop Back that only closes an ad dialog on a receipt\'s linked ads keeps their search and status filter', async () => {
    const b = browser({ url: '/receipts', view: 'receipts' });
    assert(b.run("openReceiptAds('R1')") === true, 'the receipt\'s ads opened');
    b.state.adSearch = 'summer';
    b.state.adFilters = { status: 'active', payment: 'all', page: 'all' };
    b.state.activeModal = 'ad';
    b.state.modalData = { id: 'A1' };
    b.run("updateUrlParams({ modal: 'ad', id: 'A1' })");
    b.form();
    await b.pressBack();
    assert(b.state.activeModal === null, 'Back closed the dialog');
    assert(b.state.adReceiptFilter === 'R1', 'the link stays');
    assert(b.state.adSearch === 'summer' && b.state.adFilters.status === 'active', `the list's filters stay (search=${b.state.adSearch}, status=${b.state.adFilters.status})`);
  });

  await check('guard #19: Back to another customer\'s link still clears the filters set on the later list', async () => {
    const b = browser({ url: '/collect', view: 'collect' });
    b.run("openCustomerReceipts('c1')");
    b.run("openCustomerReceipts('c2')");
    b.state.receiptSearch = 'R-2002';
    b.state.receiptStatusFilter = 'not_paid';
    await b.pressBack();
    assert(b.state.receiptCustomerFilter === 'c1', 'the earlier link is back');
    assert(b.state.receiptSearch === '' && b.state.receiptStatusFilter === 'all', 'the other list\'s filters do not hide this customer\'s receipts');
    await b.pressBack();
    b.run("openReceiptAds('R1')");
    b.run("navigateTo('receipts')");
    b.run("openReceiptAds('R2')");
    b.state.adSearch = 'winter';
    await b.pressBack();
    await b.pressBack();
    assert(b.state.adReceiptFilter === 'R1' && b.state.adSearch === '', `Back to another receipt's ads resets their search (search=${b.state.adSearch})`);
  });

  await check('guard #19: a link applied for the first time (boot, sign-in) still starts with clean filters', async () => {
    const b = browser({ url: '/receipts?customer=c1', view: 'receipts' });
    Object.assign(b.state, { receiptCustomerFilter: '', receiptSearch: 'old search', receiptStatusFilter: 'paid', adReceiptFilter: '', adSearch: 'old' });
    b.run("restoreViewStateFromUrl('receipts')");
    assert(b.state.receiptCustomerFilter === 'c1' && b.state.receiptSearch === '' && b.state.receiptStatusFilter === 'all', 'the receipts link starts clean');
    b.sandbox.history.replaceState({ view: 'ads' }, '', '/ads?receipt=R1');
    b.run("restoreViewStateFromUrl('ads')");
    assert(b.state.adReceiptFilter === 'R1' && b.state.adSearch === '', 'the ads link starts clean');
  });

  // ---------- #20 phone: the drawer or the palette picks the screen already on show ----------
  await check('r5-11#20 phone: tapping the page on show in the menu drawer leaves no duplicate entry; one Back leaves it', async () => {
    const b = browser({ url: '/analytics', view: 'analytics', phone: true });
    b.tap("navigateTo('customers')");
    b.tap('toggleMobileMenu()');
    assert(same(b.trail(), ['/analytics', '/customers', '/customers(sentinel)']), `the drawer pushed its sentinel: ${b.trail()}`);
    b.tap("navigateTo('customers')");
    await settle();
    assert(b.state.isMobileMenuOpen === false, 'the drawer closed');
    assert(same(b.trail(), ['/analytics', '/customers']), `no duplicate entry is left: ${b.trail()}`);
    assert(b.run('_overlaySentinelDepth') === 0, 'the sentinel count is back to 0');
    await b.pressBack();
    assert(b.state.currentView === 'analytics', `one Back leaves Customers (view=${b.state.currentView})`);
  });

  await check('r5-11#20 phone: a palette result on the list on show leaves no duplicate entry; one Back leaves it', async () => {
    const b = browser({ url: '/analytics', view: 'analytics', phone: true });
    b.tap("navigateTo('receipts')");
    b.tap('toggleCommandPalette()');
    assert(same(b.trail(), ['/analytics', '/receipts', '/receipts(sentinel)']), `the palette pushed its sentinel: ${b.trail()}`);
    b.run("window.commandPaletteCommands = buildCommandPaletteCommands('R-1001')");
    b.tap("executeCommand('entity-receipt-0')");
    await settle();
    assert(b.state.receiptSearch === 'R-1001' && !b.doc.getElementById('command-palette-modal'), 'the palette closed on the found receipt');
    assert(same(b.trail(), ['/analytics', '/receipts']), `no duplicate entry is left: ${b.trail()}`);
    await b.pressBack();
    assert(b.state.currentView === 'analytics', `one Back leaves Receipts (view=${b.state.currentView})`);
  });

  await check('guard #20: a drawer tap on another page still replaces the sentinel (Back returns to the page before)', async () => {
    const b = browser({ url: '/analytics', view: 'analytics', phone: true });
    b.tap("navigateTo('customers')");
    b.tap('toggleMobileMenu()');
    b.tap("navigateTo('receipts')");
    await settle();
    assert(same(b.trail(), ['/analytics', '/customers', '/receipts']), `history: ${b.trail()}`);
    await b.pressBack();
    assert(b.state.currentView === 'customers', `Back returns to Customers (view=${b.state.currentView})`);
  });

  await check('guard #20: a palette result that changes the address (drops a customer link) still replaces the sentinel', async () => {
    const b = browser({ url: '/analytics', view: 'analytics', phone: true });
    b.tap("openCustomerReceipts('c1')");
    b.tap('toggleCommandPalette()');
    b.run("window.commandPaletteCommands = buildCommandPaletteCommands('R-1001')");
    b.tap("executeCommand('entity-receipt-0')");
    await settle();
    assert(same(b.trail(), ['/analytics', '/receipts?customer=c1', '/receipts']), `history: ${b.trail()}`);
    await b.pressBack();
    assert(b.state.currentView === 'receipts' && b.state.receiptCustomerFilter === 'c1', 'Back returns to the customer\'s receipts');
  });

  if (failed) { console.log(`\n${failed} check(s) failed`); process.exit(1); }
  console.log('\nall checks passed');
})().catch(error => { console.error(error); process.exit(1); });
