#!/usr/bin/env node
// Round 5, src/12a-analytics-profit.js:
//  #5  The dollar-purchase ledger (inline z-index 10001) and the Analytics breakdown (10000) were drawn
//      above the app's question box (#app-ask, 150) and the toasts (#notification-container, 100). An
//      Admin who tapped the trash icon on a purchase got the Delete question BEHIND the opaque ledger:
//      Delete looked dead, Android Back closed the ledger instead of answering the question, and every
//      toast shown over the ledger (a refused save, "deleted") was hidden too.
// Loads the authoritative src/ fragments (main manifest, then the admin-tools lazy files), never a bundle.
// The layers of the question box, the toasts, the page and the sync badge are read from their real homes
// (assets/workspace-layout.css and index.html), so the checks follow them if they move.
const fs = require('fs');
const path = require('path');
const loadBrowserSource = require('../helpers/load-browser-source.js');

const root = path.resolve(__dirname, '../..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
let failed = 0;
function check(name, ok, detail = '') {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${!ok && detail ? ` -- ${detail}` : ''}`);
  if (!ok) failed += 1;
}

const indexHtml = read('index.html');
const APP_ASK_Z = Number((read('assets/workspace-layout.css').match(/#app-ask\s*\{\s*z-index:\s*(\d+)/) || [])[1]);
// The body-level elements index.html puts on every page, in their order there.
const SHELL = ['app', 'notification-container', 'sync-status-container'].map(id => {
  const tag = (indexHtml.match(new RegExp(`<div id="${id}"[^>]*>`)) || [''])[0];
  return { id, className: (tag.match(/class="([^"]*)"/) || [])[1] || '', zIndex: (tag.match(/style="[^"]*z-index:\s*(\d+)/) || [])[1] || '' };
});

function fixture() {
  const f = loadBrowserSource();
  const manifest = JSON.parse(read('src/manifest.json'));
  for (const file of manifest.lazy['admin-tools.js']) f.run(read(`src/${file}`));
  Object.assign(f.sandbox, f.questionBox);  // the real question box, not the loader's auto-yes stub
  const { sandbox, state } = f;
  const doc = sandbox.document;
  const body = [];  // <body>'s children, in DOM order
  const element = (tag = 'div') => {
    const el = {
      tagName: String(tag).toUpperCase(), id: '', className: '', style: {}, dataset: {}, innerHTML: '', value: '',
      isConnected: false, attrs: {}, buttons: null,
      classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
      setAttribute(name, value) { el.attrs[name] = String(value); },
      getAttribute(name) { return el.attrs[name] ?? null; },
      addEventListener() {}, removeEventListener() {},
      focus() { doc.activeElement = el; },
      getClientRects: () => [1],
      remove() { const i = body.indexOf(el); if (i >= 0) body.splice(i, 1); el.isConnected = false; },
      // Enough of the question box's markup: its Cancel and confirm buttons, and no text field.
      querySelectorAll(selector) {
        if (selector !== 'button') return [];
        if (!el.buttons) el.buttons = (String(el.innerHTML).match(/<button\b/g) || []).map(() => element('button'));
        return el.buttons;
      },
      querySelector(selector) { return selector === 'button' ? el.querySelectorAll('button')[0] || null : null; }
    };
    // Security.escapeHtml escapes through a div's textContent -> innerHTML, as a browser does.
    Object.defineProperty(el, 'textContent', {
      get: () => String(el.innerHTML).replace(/<[^>]*>/g, ''),
      set: value => { el.innerHTML = String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }
    });
    return el;
  };
  const add = el => { el.isConnected = true; body.push(el); return el; };
  for (const shell of SHELL) {
    const el = add(element());
    Object.assign(el, { id: shell.id, className: shell.className });
    if (shell.zIndex) el.style.zIndex = shell.zIndex;
  }
  doc.createElement = element;
  doc.body.appendChild = add;
  doc.activeElement = doc.body;
  doc.getElementById = id => body.find(el => el.id === id) || null;
  const matches = (el, selector) => selector.split(',').map(part => part.trim()).some(part => (part.startsWith('#')
    ? el.id === part.slice(1)
    : part.startsWith('.') && String(el.className).split(/\s+/).includes(part.slice(1))));
  doc.querySelectorAll = selector => body.filter(el => matches(el, String(selector)));
  doc.querySelector = selector => doc.querySelectorAll(selector)[0] || null;
  // The browser's cascade for these elements: the inline z-index, else the stylesheet's #app-ask rule,
  // else a Tailwind z-* class.
  const zText = el => {
    if (el.style.zIndex !== undefined && el.style.zIndex !== '') return String(el.style.zIndex);
    if (el.id === 'app-ask') return String(APP_ASK_Z);
    const cls = String(el.className).match(/(?:^|\s)z-(?:\[(\d+)\]|(\d+))(?:\s|$)/);
    return cls ? (cls[1] || cls[2]) : 'auto';
  };
  sandbox.window.getComputedStyle = el => ({ zIndex: zText(el) });
  const z = el => Number.parseInt(zText(el), 10) || 0;
  // Which of two body-level layers the user sees where they overlap: the higher z-index, then the later one.
  f.drawnAbove = (a, b) => !!(a && b && a.isConnected && b.isConnected
    && (z(a) > z(b) || (z(a) === z(b) && body.indexOf(a) > body.indexOf(b))));
  f.byId = id => body.find(el => el.id === id) || null;
  f.layers = () => body.map(el => `${el.id || el.tagName}:${zText(el)}`).join(' ');
  f.notes = [];
  sandbox.showNotification = (title, message, kind) => { f.notes.push({ title, message, kind }); };
  f.pageChanged = 0;
  sandbox.window.history.back = () => { f.pageChanged += 1; };
  sandbox.navigateToInternal = () => { f.pageChanged += 1; };
  state.currentView = 'analytics';  // not the landing view: a Back that misses every dialog changes the page
  state.dollarPurchases = [{ id: 'dp-1', purchaseDate: '2026-12-01', amountUSD: 100, rateLYD: 9.7, totalLYD: 970, source: 'Market', note: '', createdAt: '2026-12-01T10:00:00Z' }];
  f.deleted = [];
  sandbox.deleteRecord = async (array, id) => {
    f.deleted.push(id);
    const i = array.findIndex(row => row && row.id === id);
    if (i >= 0) array.splice(i, 1);
    return true;
  };
  return f;
}

(async () => {
  check('fixture: the question box and toast layers were read from the CSS and index.html',
    APP_ASK_Z > 0 && Number(SHELL[1].zIndex) > 0 && /\bz-\d+/.test(SHELL[0].className) && /\bz-\d+/.test(SHELL[2].className),
    JSON.stringify({ APP_ASK_Z, SHELL }));

  // 1. Delete from the ledger: the question is seen, Back answers it, and the "deleted" toast is seen.
  {
    const f = fixture();
    f.run('openDollarPurchaseManager()');
    const ledger = f.byId('dollar-purchase-dialog');
    check('fixture: the ledger opened with the purchase row', !!ledger && String(ledger.innerHTML).includes("deleteDollarPurchase('dp-1')"));
    const firstTap = f.run("deleteDollarPurchase('dp-1')");
    const ask = f.byId('app-ask');
    check('fixture: the trash icon asks the Delete question', !!ask && String(ask.innerHTML).includes('Delete this dollar purchase?'));
    check('#5: the Delete question is drawn above the ledger (it opened behind the opaque ledger)',
      f.drawnAbove(ask, ledger), f.layers());
    await f.run('handleAndroidBackButton({ canGoBack: true })');
    const stillAsking = !!(ask && ask.isConnected);
    check('#5: Android Back answers the Delete question first and leaves the ledger open (it closed the ledger behind the question)',
      !stillAsking && ledger.isConnected && f.pageChanged === 0, `question open: ${stillAsking}; ledger open: ${ledger.isConnected}; ${f.layers()}`);
    if (stillAsking) f.run('closeAppAsk()');  // settle the question either way, so the run never hangs
    await firstTap;
    check('Back as "no": nothing was deleted', f.deleted.length === 0, JSON.stringify(f.deleted));

    if (!ledger.isConnected) f.run('openDollarPurchaseManager()');
    const secondTap = f.run("deleteDollarPurchase('dp-1')");
    const again = f.byId('app-ask');
    const [, confirmButton] = again ? again.querySelectorAll('button') : [];
    if (again && confirmButton) again.onclick({ target: confirmButton });
    else f.run('closeAppAsk()');
    await secondTap;
    const openLedger = f.byId('dollar-purchase-dialog');
    check('confirming the question deletes that purchase and the ledger stays open, redrawn without it',
      JSON.stringify(f.deleted) === '["dp-1"]' && !!openLedger && !String(openLedger.innerHTML).includes("deleteDollarPurchase('dp-1')"),
      JSON.stringify(f.deleted));
    check('#5: the "Dollar purchase deleted" toast is drawn above the open ledger',
      f.notes.some(note => note.title === 'Dollar purchase deleted') && f.drawnAbove(f.byId('notification-container'), openLedger),
      `${JSON.stringify(f.notes)}; ${f.layers()}`);
  }

  // 2. A refused save: the refusal toast is drawn above the ledger the Admin is still looking at.
  {
    const f = fixture();
    f.run('openDollarPurchaseManager()');
    const ledger = f.byId('dollar-purchase-dialog');
    f.sandbox.addRecord = async () => { f.sandbox.showNotification('Not saved', 'The server refused the record.', 'error'); return false; };
    const submit = { disabled: false };
    const form = {
      reportValidity: () => true, querySelector: () => submit,
      purchaseDate: { value: f.run('analyticsLocalDateISO()') }, amountUSD: { value: '100' }, rateLYD: { value: '9.7' },
      source: { value: '' }, note: { value: '' }
    };
    await f.run('saveDollarPurchase')({ preventDefault() {}, currentTarget: form });
    check('fixture: the refused save showed its toast and unlocked Save', f.notes.some(note => note.title === 'Not saved') && submit.disabled === false, JSON.stringify(f.notes));
    check('#5: a toast shown while the ledger is open (a refused save) is drawn above the ledger',
      ledger.isConnected && f.drawnAbove(f.byId('notification-container'), ledger), f.layers());
  }

  // 3. The Analytics breakdown: toasts and questions are drawn above it too.
  {
    const f = fixture();
    f.run("openAnalyticsBreakdown('ad-revenue')");
    const breakdown = f.byId('analytics-breakdown-dialog');
    check('fixture: the Analytics breakdown opened', !!breakdown && String(breakdown.innerHTML).includes('analytics-breakdown-title'));
    check('#5: a toast is drawn above the Analytics breakdown', f.drawnAbove(f.byId('notification-container'), breakdown), f.layers());
    const asked = f.run("appConfirm('Continue?', 'go')");
    const ask = f.byId('app-ask');
    check('#5: a question is drawn above the Analytics breakdown and is the surface Back answers first',
      f.drawnAbove(ask, breakdown) && f.run('getTopMobileSurface()') === ask, f.layers());
    f.run('closeAppAsk()');
    await asked;
  }

  // 4. Unchanged: with both dialogs open (either order) the ledger is on top and Back closes it first; both
  //    still cover the page and the sync badge.
  for (const order of [['breakdown', 'ledger'], ['ledger', 'breakdown']]) {
    const f = fixture();
    for (const which of order) f.run(which === 'ledger' ? 'openDollarPurchaseManager()' : "openAnalyticsBreakdown('ad-revenue')");
    const ledger = f.byId('dollar-purchase-dialog');
    const breakdown = f.byId('analytics-breakdown-dialog');
    check(`unchanged (${order.join(' then ')}): the ledger is drawn above the breakdown and is the top surface`,
      f.drawnAbove(ledger, breakdown) && f.run('getTopMobileSurface()') === ledger, f.layers());
    check(`unchanged (${order.join(' then ')}): both dialogs still cover the page and the sync badge`,
      [ledger, breakdown].every(dialog => f.drawnAbove(dialog, f.byId('app')) && f.drawnAbove(dialog, f.byId('sync-status-container'))), f.layers());
    await f.run('handleAndroidBackButton({ canGoBack: true })');
    const afterFirst = !ledger.isConnected && breakdown.isConnected;
    await f.run('handleAndroidBackButton({ canGoBack: true })');
    check(`unchanged (${order.join(' then ')}): Back closes the ledger, then the breakdown, never the page under them`,
      afterFirst && !breakdown.isConnected && f.pageChanged === 0, f.layers());
  }

  if (failed) { console.error(`${failed} check(s) failed`); process.exit(1); }
  console.log('all ok');
})().catch(error => { console.error(error); process.exit(1); });
