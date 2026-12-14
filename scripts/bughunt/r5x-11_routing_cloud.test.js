#!/usr/bin/env node
// Bug hunt round 5 cross-review, src/11-routing-cloud.js, run against the authoritative src/ fragments (the whole
// startup bundle, through scripts/helpers/load-browser-source.js).
//   r5x-11#13 Desktop browser: a Back (button, mouse, trackpad) over the duplicate receipt-number warning, or over the
//             ad edit history opened from the Edit Ad form, popped the form's own ?modal= entry (those layers have no
//             entry on desktop). restoreModalFromUrl closed the form but removed only #app-modal, so the full-page
//             warning, or the history dialog, stayed alone over the list. Desktop Back closing the form itself is by
//             design (plain history navigation, as with nothing on top); the layers above it now go with it.
//             So does a question the form asked (the question box): it is answered Cancel, as phone Back and Escape
//             answer it, so its caller never resumes on a closed form (the receipt save's "Continue" threw on the
//             missing fields and showed the raw script error).
// Run: node scripts/bughunt/r5x-11_routing_cloud.test.js   (exits 1 when any check fails)
'use strict';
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

// The whole client in a small browser: a session history whose back()/go() traverse asynchronously and then fire
// popstate into the real router (as browsers do), and a <body> whose direct children are the overlay surfaces.
function browser({ url, view, phone = false }) {
  const f = loadBrowserSource();
  const { sandbox, state, run } = f;
  Object.assign(sandbox, f.questionBox);  // the real question box, not the loader's auto-yes stub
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
    // As a browser does for Security.escapeHtml: text in, escaped markup out.
    set textContent(text) { this.innerHTML = String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); },
    get textContent() { return this.innerHTML; },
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
  // The stylesheet's stacking (assets/workspace-layout.css: #app-ask { z-index: 150; }); the rest by their z- class.
  sandbox.getComputedStyle = sandbox.window.getComputedStyle = node => ({ zIndex: node && node.id === 'app-ask' ? '150' : 'auto' });

  if (phone) run('Platform._cache = Object.assign({}, Platform.detect(), { isMobile: true, isMobileBrowser: true, isCapacitor: false })');
  assert(run('isPhoneBrowserHistoryManaged()') === phone, `the fixture is a ${phone ? 'phone' : 'desktop'} browser`);
  state.currentView = view;
  state.customers = [{ id: 'c1', name: 'Customer One', createdBy: 'admin' }];
  state.ads = [{ id: 'A1', customerId: 'c1', pageId: 'p1', createdAt: '2026-12-01T09:00:00Z',
    editHistory: [{ editedAt: '2026-12-02T10:00:00Z', editedBy: 'Admin', changes: [{ field: 'budget', from: 10, to: 20 }] }] }];
  run('setupUrlRouting()');
  // The overlay observer (a MutationObserver) runs as a microtask once a tap's handler has returned.
  const tap = code => { const result = run(code); run('_handleOverlayDomChange()'); return result; };
  const pressBack = async () => { history.back(); await settle(); run('_handleOverlayDomChange()'); };
  const trail = () => entries.slice(0, index + 1).map(e => e.url + (e.state && e.state.overlaySentinel ? '(sentinel)' : ''));
  // A receipt or ad form as its opener leaves it: activeModal set, its own ?modal= entry, #app-modal on <body>.
  const openForm = (modal, id) => {
    state.activeModal = modal;
    state.modalData = id === 'new' ? null : { id };
    run(`updateUrlParams({ modal: '${modal}', id: '${id}' })`);
    const form = attach(Object.assign(make(), { id: 'app-modal', className: 'mobile-dialog-overlay app-dialog-overlay fixed inset-0 bg-slate-900/60 backdrop-blur-sm z-50' }));
    run('_handleOverlayDomChange()');
    return form;
  };
  return { sandbox, state, run, doc, tap, pressBack, trail, openForm };
}

(async () => {
  await check('r5x-11#13 desktop Back over the duplicate receipt-number warning takes the warning away with the receipt form', async () => {
    const b = browser({ url: '/receipts', view: 'receipts' });
    const form = b.openForm('receipt', 'new');
    b.state.tempReceiptPhotos = ['data:image/png;base64,iVBORw0KGgo='];
    b.tap("showDuplicateReceiptWarning('1001', 'Customer One', 'c1')");  // what saveReceipt shows for a taken number
    assert(b.doc.getElementById('duplicate-receipt-warning'), 'the real warning opened');
    assert(same(b.trail(), ['/receipts', '/receipts?modal=receipt&id=new']), `desktop: the warning adds no entry of its own (${b.trail()})`);
    await b.pressBack();
    assert(same(b.trail(), ['/receipts']) && b.state.currentView === 'receipts', `Back popped the form's entry (${b.trail()})`);
    assert(b.state.activeModal === null && !form.isConnected, `Back closes the form, as with nothing on top (activeModal=${b.state.activeModal})`);
    assert(!b.doc.getElementById('duplicate-receipt-warning'), 'the full-page warning is gone too (it stayed alone over the list)');
  });

  await check('r5x-11#13 desktop Back over the ad edit history (opened from the Edit Ad form) takes the history away with the form', async () => {
    const b = browser({ url: '/ads', view: 'ads' });
    const form = b.openForm('ad', 'A1');
    b.tap("showAdEditHistory('A1')");  // the History button in the ad form's header
    assert(b.doc.getElementById('edit-history-modal'), 'the real history dialog opened');
    await b.pressBack();
    assert(b.state.activeModal === null && !form.isConnected, `Back closes the ad form (activeModal=${b.state.activeModal})`);
    assert(!b.doc.getElementById('edit-history-modal'), 'the history dialog is gone too (it floated alone over the Ads list)');
  });

  await check('r5x-11#13 desktop Back over a question the Edit Ad form asked (link to another page) closes it with the form; its caller is answered', async () => {
    const b = browser({ url: '/ads', view: 'ads' });
    const form = b.openForm('ad', 'A1');
    Object.assign(b.state.modalData, { metaPageId: '1001', metaPageName: 'Shop Page' });  // a Meta-linked ad, as the button needs
    b.tap("confirmMetaAdPageChange().then(() => { globalThis._r5xAsked = 'answered'; })");  // the form's own question
    assert(b.doc.getElementById('app-ask'), 'the real question box opened over the form');
    await b.pressBack();
    assert(b.state.activeModal === null && !form.isConnected, `Back closes the ad form (activeModal=${b.state.activeModal})`);
    assert(!b.doc.getElementById('app-ask') && b.run('_appAsk') === null, 'the question is gone too (it stayed alone over the Ads list)');
    assert(b.run('globalThis._r5xAsked') === 'answered', 'its caller is answered, not left waiting');
  });

  await check('r5x-11#13 desktop Back over the receipt save\'s "recorded as collected money" question answers Cancel (a yes resumed the save on a closed form)', async () => {
    const b = browser({ url: '/receipts', view: 'receipts' });
    b.openForm('receipt', 'R1');
    // _saveReceiptFromModalInner asks this, then `&& _saveReceiptFromModalInner(1)` saves again from the form's fields.
    b.tap("appConfirm('This receipt is recorded as collected money. Continue?', 'go').then(answer => { globalThis._r5xAnswer = answer; })");
    await b.pressBack();
    assert(b.run('globalThis._r5xAnswer') === false, `the question is answered Cancel (answer=${b.run('globalThis._r5xAnswer')})`);
    assert(!b.doc.getElementById('app-ask') && b.state.activeModal === null, 'the question and the form are both gone');
  });

  await check('guard #13: phone Back over the warning still closes only the warning; the receipt form and its photo stay', async () => {
    const b = browser({ url: '/receipts', view: 'receipts', phone: true });
    const form = b.openForm('receipt', 'new');
    b.state.tempReceiptPhotos = ['data:image/png;base64,iVBORw0KGgo='];
    b.run('_albayanLastModalUrlPushAt = Date.now() - 5000');  // the receipt was filled in before Save
    b.tap("showDuplicateReceiptWarning('1001', 'Customer One', 'c1')");
    assert(same(b.trail(), ['/receipts', '/receipts?modal=receipt&id=new', '/receipts?modal=receipt&id=new(sentinel)']), `the warning has its own entry on a phone (${b.trail()})`);
    await b.pressBack();
    assert(!b.doc.getElementById('duplicate-receipt-warning'), 'the warning closed');
    assert(b.state.activeModal === 'receipt' && form.isConnected && b.state.tempReceiptPhotos.length === 1, `the form stays with its photo (activeModal=${b.state.activeModal})`);
    assert(same(b.trail(), ['/receipts', '/receipts?modal=receipt&id=new']), `the form keeps its entry (${b.trail()})`);
  });

  await check('guard #13: phone Back over a question still answers only the question (Cancel); the receipt form and its entry stay', async () => {
    const b = browser({ url: '/receipts', view: 'receipts', phone: true });
    const form = b.openForm('receipt', 'R1');
    b.run('_albayanLastModalUrlPushAt = Date.now() - 5000');  // the form was filled in before Save
    b.tap("appConfirm('This receipt is recorded as collected money. Continue?', 'go').then(answer => { globalThis._r5xAnswer = answer; })");
    await b.pressBack();
    assert(b.run('globalThis._r5xAnswer') === false && !b.doc.getElementById('app-ask'), 'the question was answered Cancel and closed');
    assert(b.state.activeModal === 'receipt' && form.isConnected, `the form stays (activeModal=${b.state.activeModal})`);
    assert(same(b.trail(), ['/receipts', '/receipts?modal=receipt&id=R1']), `the form keeps its entry (${b.trail()})`);
  });

  await check('guard #13: desktop Back over a plain form closes it as before, its unsaved photos too', async () => {
    const b = browser({ url: '/receipts', view: 'receipts' });
    const form = b.openForm('receipt', 'new');
    b.state.tempReceiptPhotos = ['data:image/png;base64,iVBORw0KGgo='];
    await b.pressBack();
    assert(b.state.activeModal === null && !form.isConnected && b.state.tempReceiptPhotos.length === 0, `the form closed (activeModal=${b.state.activeModal})`);
  });

  await check('guard #13: only those layers go with the form: an open search palette keeps its dialog and its open flag in step', async () => {
    const b = browser({ url: '/receipts', view: 'receipts' });
    b.openForm('receipt', 'new');
    b.tap('toggleCommandPalette()');  // Ctrl+K over the form
    assert(b.state.commandPaletteOpen === true && b.doc.getElementById('command-palette-modal'), 'the palette opened');
    await b.pressBack();
    assert(b.state.activeModal === null, 'Back closed the form');
    assert(!!b.doc.getElementById('command-palette-modal') === (b.state.commandPaletteOpen === true),
      `palette dialog=${!!b.doc.getElementById('command-palette-modal')} open flag=${b.state.commandPaletteOpen}`);
  });

  if (failed) { console.log(`\n${failed} check(s) failed`); process.exit(1); }
  console.log('\nall checks passed');
})().catch(error => { console.error(error); process.exit(1); });
