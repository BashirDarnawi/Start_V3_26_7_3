#!/usr/bin/env node
// Bug hunt f12-modal-restore-back (src-main-49#1, src-main-75#1, src-main-45#1, src-main-45#2, src-main-49#4).
//  1. The normal (not throttled) server boot re-ran restoreModalFromUrl() after the startup load
//     with no boot link: it closed a dialog opened during the load (change password) or re-ran the
//     opener of one the "already open" check did not recognise (Record Collection, wallet top-up).
//  2. Phone/Android Back removed the question box (#app-ask) and the Control Center month dialog
//     with a bare remove(): the question never answered (the caller hung) and a busy month close
//     lost its refusal message.
//  3. Desktop Back closed a dialog without closeModal's cleanup: the Ads Studio "Customer login"
//     preset leaked into the next Users -> Add User form.
// Loads the authoritative src/ fragments (never the generated bundles). Exits 1 on any failed check.
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const loadBrowserSource = require('../helpers/load-browser-source.js');

const root = path.resolve(__dirname, '../..');
const settle = () => new Promise(resolve => setImmediate(resolve));
let failures = 0;
function check(name, ok, detail = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok || !detail ? '' : ` -- ${detail}`}`);
  if (!ok) failures += 1;
}

// A small DOM: body children by id, class lists kept, removal tracked.
function fakeDom(sandbox) {
  const nodes = [];
  const make = (id, className = '') => {
    const node = {
      id, className, isConnected: false, style: {}, dataset: {}, children: [], innerHTML: '', value: '',
      classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
      setAttribute() {}, getAttribute() { return null; }, addEventListener() {}, removeEventListener() {}, focus() {},
      appendChild(child) { this.children.push(child); },
      querySelector() { return null; },
      querySelectorAll(selector) { return selector === 'button' ? (this._buttons || []) : []; },
      remove() { this.isConnected = false; const at = nodes.indexOf(this); if (at >= 0) nodes.splice(at, 1); }
    };
    return node;
  };
  const attach = node => { node.isConnected = true; nodes.push(node); return node; };
  const matches = (node, part) => {
    part = part.trim();
    if (part.startsWith('#')) return node.id === part.slice(1);
    if (part.startsWith('.')) return String(node.className).split(/\s+/).includes(part.slice(1));
    return false;
  };
  const doc = sandbox.document;
  doc.createElement = () => make('');
  doc.getElementById = id => nodes.find(node => node.id === id) || null;
  doc.querySelectorAll = selector => nodes.filter(node => selector.split(',').some(part => matches(node, part)));
  doc.querySelector = selector => doc.querySelectorAll(selector)[0] || null;
  doc.body.appendChild = node => attach(node);
  const listeners = [];
  doc.addEventListener = (type, fn, capture) => listeners.push({ type, fn, capture });
  doc.removeEventListener = (type, fn, capture) => {
    const at = listeners.findIndex(entry => entry.type === type && entry.fn === fn && entry.capture === capture);
    if (at >= 0) listeners.splice(at, 1);
  };
  // The stylesheet's stacking (assets/workspace-layout.css: #app-ask { z-index: 150; }).
  sandbox.window.getComputedStyle = node => ({ zIndex: node.id === 'app-ask' ? '150' : 'auto' });
  return { nodes, make, attach, listeners };
}

function addressBar(sandbox, url) {
  const loc = sandbox.window.location;
  const move = next => { const u = new URL(String(next), 'http://localhost'); loc.pathname = u.pathname; loc.search = u.search; loc.href = u.href; };
  const history = { state: null,
    replaceState(value, _title, next) { this.state = value; move(next); },
    pushState(value, _title, next) { this.state = value; move(next); },
    back() {}, go() {} };
  sandbox.URLSearchParams = URLSearchParams;
  sandbox.window.history = history;
  move(url);
  return history;
}

// The real init() on the normal server path (not throttled), with serverLoadAllData held open.
async function bootFixture({ bootLink = null } = {}) {
  const fixture = loadBrowserSource();
  const { sandbox, state, run } = fixture;
  const dom = fakeDom(sandbox);
  addressBar(sandbox, bootLink ? `/receipts?modal=${bootLink.modal}&id=${bootLink.id}` : '/receipts');
  run(`_bootModalParams = ${bootLink ? JSON.stringify(bootLink) : 'null'};`);  // captured as the page loaded
  const timers = [];
  sandbox.setTimeout = fn => { timers.push(fn); return timers.length; };
  const me = { id: 'admin', role: 'Admin', permissions: {}, name: 'Admin' };
  Object.assign(sandbox, {
    initIndexedDB: async () => null, loadState: () => null, apiHealthCheck: async () => true, apiAuthMe: async () => me,
    activateServerCollectionStorage() {}, activateAnonymousServerCollectionStorage() {}, setupMobileRuntime: async () => {},
    updateMobileServerReachability() {}, setMobileColdStartBlocked() {}, initializeNativeSessionProtection: async () => true,
    isRefreshThrottled: () => false, startServerLiveSync() {}
  });
  state.serverModeOverride = 'server';
  state.receipts = [{ id: 'R1', customerId: 'c1' }];
  let finishLoad = null;
  sandbox.serverLoadAllData = () => new Promise(resolve => { finishLoad = resolve; });
  const opened = [];
  sandbox.editReceipt = id => { opened.push(`receipt:${id}`); state.activeModal = 'receipt'; state.modalData = { id }; };
  sandbox.openCollectReceiptModal = id => { opened.push(`collect:${id}`); run('_tempCollectPayments = []'); };
  sandbox.showWalletTopupModal = id => { opened.push(`wallet:${id}`); state.modalData = { userId: id, idempotencyKey: 'new-key' }; };
  await run('init()');
  const finish = async () => {
    finishLoad({ failed: [] });
    await settle(); await settle();
    timers.splice(0).forEach(fn => fn());
  };
  return { ...fixture, dom, opened, finish, loadStarted: () => typeof finishLoad === 'function' };
}

(async () => {
  // ---- 1. Startup restore leaves dialogs opened during the load alone ----
  {
    const f = await bootFixture();
    check('boot: the startup load is running', f.loadStarted());
    // Change password is not linkable: no ?modal= in the address.
    f.state.activeModal = 'change-password';
    f.state.modalData = null;
    const modal = f.dom.attach(f.dom.make('app-modal', 'mobile-dialog-overlay fixed inset-0 z-50'));
    await f.finish();
    check('normal boot: change password opened during the load stays open', f.state.activeModal === 'change-password' && modal.isConnected,
      `activeModal=${f.state.activeModal} connected=${modal.isConnected}`);
  }
  {
    const f = await bootFixture();
    f.sandbox.window.history.replaceState({}, '', '/receipts?modal=collect-receipt&id=R1');
    f.run("_collectReceiptId = 'R1'; _tempCollectPayments = [{ method: 'Cash (LYD)', amount: 60 }, { method: 'Libyana', amount: 40 }];");
    f.dom.attach(f.dom.make('collect-receipt-modal', 'mobile-dialog-overlay fixed inset-0 z-[60]'));
    await f.finish();
    check('normal boot: Record Collection opened during the load is not rebuilt', !f.opened.includes('collect:R1'), JSON.stringify(f.opened));
    check('normal boot: the typed split lines survive', f.run('_tempCollectPayments.length') === 2, `lines=${f.run('_tempCollectPayments.length')}`);
  }
  {
    const f = await bootFixture();
    f.sandbox.window.history.replaceState({}, '', '/receipts?modal=wallet-topup&id=u2');
    f.state.activeModal = 'wallet-topup';
    f.state.modalData = { userId: 'u2', idempotencyKey: 'key-1' };
    f.dom.attach(f.dom.make('app-modal', 'mobile-dialog-overlay fixed inset-0 z-50'));
    await f.finish();
    check('normal boot: the wallet top-up opened during the load keeps its form and idempotency key',
      !f.opened.includes('wallet:u2') && f.state.modalData.idempotencyKey === 'key-1', JSON.stringify(f.opened));
  }
  {
    // A refreshed dialog link, but the user opened another dialog while the load ran.
    const f = await bootFixture({ bootLink: { modal: 'receipt', id: 'R1' } });
    f.state.activeModal = 'change-password';
    const modal = f.dom.attach(f.dom.make('app-modal', 'mobile-dialog-overlay fixed inset-0 z-50'));
    await f.finish();
    check('boot link: a dialog the user opened during the load is not replaced by the link',
      f.opened.length === 0 && f.state.activeModal === 'change-password' && modal.isConnected, JSON.stringify(f.opened));
  }
  {
    const f = await bootFixture({ bootLink: { modal: 'receipt', id: 'R1' } });
    await f.finish();
    check('boot link: a refreshed ?modal=receipt&id=R1 still opens after the load', JSON.stringify(f.opened) === '["receipt:R1"]', JSON.stringify(f.opened));
  }
  {
    // The "already open" check knows the dialogs that stamp ?modal= without state.modalData.id.
    const { sandbox, state, run } = loadBrowserSource();
    const dom = fakeDom(sandbox);
    const timers = [];
    sandbox.setTimeout = fn => { timers.push(fn); return timers.length; };
    const opened = [];
    sandbox.openCollectReceiptModal = id => opened.push(`collect:${id}`);
    sandbox.showWalletTopupModal = id => opened.push(`wallet:${id}`);
    sandbox.showPermissionsModal = id => opened.push(`permissions:${id}`);
    run('_bootModalParams = null;');
    addressBar(sandbox, '/users?modal=wallet-topup&id=u2');
    state.activeModal = 'wallet-topup'; state.modalData = { userId: 'u2', idempotencyKey: 'key-1' };
    const appModal = dom.attach(dom.make('app-modal', 'mobile-dialog-overlay'));
    run('restoreModalFromUrl()'); timers.splice(0).forEach(fn => fn());
    appModal.remove(); state.activeModal = null; state.modalData = null;
    addressBar(sandbox, '/receipts?modal=collect-receipt&id=R1');
    run("_collectReceiptId = 'R1'");
    const collect = dom.attach(dom.make('collect-receipt-modal', 'mobile-dialog-overlay'));
    run('restoreModalFromUrl()'); timers.splice(0).forEach(fn => fn());
    collect.remove();
    addressBar(sandbox, '/users?modal=permissions&id=u3');
    const perms = dom.attach(dom.make('app-modal', 'mobile-dialog-overlay'));
    perms.dataset.modalType = 'permissions'; perms.dataset.userId = 'u3';
    run('restoreModalFromUrl()'); timers.splice(0).forEach(fn => fn());
    check('restore: an open wallet top-up, Record Collection or Permissions dialog for the same id is left alone',
      opened.length === 0, JSON.stringify(opened));
    perms.remove();
    run('restoreModalFromUrl()'); timers.splice(0).forEach(fn => fn());
    check('restore: a closed Permissions dialog still reopens from its link', JSON.stringify(opened) === '["permissions:u3"]', JSON.stringify(opened));
  }

  // ---- 2. Phone/Android Back answers the question box through its closer ----
  {
    const { sandbox, run, questionBox } = loadBrowserSource();
    const dom = fakeDom(sandbox);
    Object.assign(sandbox, questionBox);
    run("Security.escapeHtml = text => String(text ?? '')");  // this fake document has no innerHTML
    sandbox.document.createElement = () => {
      const host = dom.make('');
      host._buttons = [dom.make('no'), dom.make('ok')];
      return host;
    };
    const appModal = dom.attach(dom.make('app-modal', 'mobile-dialog-overlay fixed inset-0 z-50'));
    let answer = 'pending';
    sandbox.appConfirm('Another page named "Shop" already exists.\nApprove?', 'go').then(value => { answer = value; });
    const box = sandbox.document.getElementById('app-ask');
    check('question box: open on top', !!box && sandbox.getTopMobileSurface() === box);
    check('question box: Back is handled', sandbox.closeTopMobileSurface() === true);
    await settle();
    check('question box: Back answers "no" (the caller resumes)', answer === false, `answer=${answer}`);
    check('question box: its capture-phase keydown handler is removed', dom.listeners.filter(l => l.type === 'keydown').length === 0,
      `handlers=${dom.listeners.filter(l => l.type === 'keydown').length}`);
    check('question box: gone, and the dialog under it stays', !box.isConnected && appModal.isConnected && run('_appAsk') === null);
  }

  // ---- 2b. Back on a busy Control Center month dialog waits like its Cancel ----
  {
    const { sandbox, run } = loadBrowserSource();
    const dom = fakeDom(sandbox);
    const manifest = JSON.parse(fs.readFileSync(path.join(root, 'src/manifest.json'), 'utf8'));
    for (const file of manifest.lazy['admin-tools.js']) {
      vm.runInContext(fs.readFileSync(path.join(root, 'src', file), 'utf8'), sandbox, { filename: `src/${file}` });
    }
    for (const busy of [true, false]) {
      const host = dom.attach(dom.make('control-center-dialog', 'mobile-dialog-overlay app-dialog-overlay fixed inset-0 z-[80]'));
      run(`_controlCenter.dialog = { kind: 'close', period: '2026-10', busy: ${busy}, opener: null };`);
      const handled = sandbox.closeTopMobileSurface();
      check(`control center: Back is handled (${busy ? 'busy' : 'idle'})`, handled === true);
      if (busy) {
        check('control center: a busy close keeps its dialog, so the refusal can still show in it', host.isConnected && run('!!_controlCenter.dialog'),
          `connected=${host.isConnected}`);
        run('_controlCenter.dialog.busy = false;');
        host.remove();
      } else {
        check('control center: an idle dialog closes through its closer', !host.isConnected && run('_controlCenter.dialog') === null);
      }
    }
  }

  // ---- 3. Desktop Back runs closeModal's state reset ----
  {
    const { sandbox, state, run } = loadBrowserSource();
    fakeDom(sandbox);
    addressBar(sandbox, '/ads-studio?tab=dashboard&modal=user');
    let popstate = null;
    sandbox.window.addEventListener = (type, handler) => { if (type === 'popstate') popstate = handler; };
    sandbox.navigateToInternal = () => {};
    sandbox.restoreViewStateFromUrl = () => {};
    run('setupUrlRouting(); _bootModalParams = null;');
    // Ads Studio's "Customer login" (openAdsStudioCustomerAccount).
    run("window._newUserAccessPreset = 'adsStudioCustomer'; state.activeModal = 'user'; state.modalData = null;");
    run('state.tempMixedReceiptTargetUSD = 50; _newReceiptCarried = true;');
    sandbox.window.location.search = '?tab=dashboard';
    popstate({ state: { view: 'ads-studio' } });
    check('desktop Back: the dialog closes', state.activeModal === null);
    check('desktop Back: the Ads Studio customer preset is cleared (no leak into Users -> Add User)',
      run('window._newUserAccessPreset') === '', `preset=${run('window._newUserAccessPreset')}`);
    check('desktop Back: the other closeModal temp state is cleared too',
      state.tempMixedReceiptTargetUSD === null && run('_newReceiptCarried') === false,
      `tempMixed=${state.tempMixedReceiptTargetUSD} carried=${run('_newReceiptCarried')}`);
  }

  console.log(failures ? `\n${failures} check(s) failed` : '\nAll checks passed');
  process.exit(failures ? 1 : 0);
})().catch(error => { console.error(error); process.exit(1); });
