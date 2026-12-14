#!/usr/bin/env node
// Bug hunt round 5, src/12b0-admin-tools-loader.js, run against the authoritative src/ fragments.
//
// #31 The old-debt dialog (resolveAdOldLydDebt) runs only on a press: Save on Edit Ad after the
//     server's old-debt refusal, "Set old debt rate", Stop / Reconciliation, a local Refund. After a
//     failed admin-tools.js download, a second press within 30 s hit the render-time cooldown in
//     ensureAdminToolsLoaded: no request, the same "Check your connection and try again" toast, so
//     every retry the toast asked for was a sure failure. A press now clears a failed state first and
//     asks at once, like Retry and the backup-tool stubs (_runLazyTool, 16-actions-io.js).
//
// #118 / #119 (same bug) The office-alerts pulse ran in the standalone Studio shell (/studio, a
//     studio. host): live sync's users refresh asked /api/office-alerts/pulse every time, and a grown
//     count showed "New Alert: N alerts are open. [Open]", whose Open the router turns back into
//     'ads-studio' (it only aborted reads and redrew the Studio). The Studio has no Alerts screen and
//     no menu with the count, so the pulse now stays quiet there.
//
// Startup files come from src/manifest.json through scripts/helpers/load-browser-source.js.
//
// Run: node scripts/bughunt/r5-12b0_admin_tools_loader.test.js   (exits 1 when any check fails)
'use strict';

const assert = require('node:assert/strict');
const vm = require('node:vm');
const loadBrowserSource = require('../helpers/load-browser-source.js');

let failures = 0;
async function check(name, fn) {
  try {
    await fn();
    console.log(`  PASS  ${name}`);
  } catch (error) {
    failures += 1;
    console.log(`  FAIL  ${name}\n        ${String(error && error.message || error).split('\n').join('\n        ')}`);
  }
}

// IS_STUDIO_SHELL is a const that 01-platform.js reads from the address when it runs, so the address
// is set when the helper makes its context (as scripts/bughunt/studio-lapsed-customer.test.js does).
function loadAt(pathname) {
  const createContext = vm.createContext;
  vm.createContext = (box, ...rest) => {
    Object.assign(box.window.location, { pathname, href: `http://localhost${pathname}` });
    return createContext.call(vm, box, ...rest);
  };
  try {
    return loadBrowserSource();
  } finally {
    vm.createContext = createContext;
  }
}

function fixture(pathname = '/') {
  const f = loadAt(pathname);
  const { sandbox, run } = f;
  f.notes = [];
  sandbox.showNotification = (title, message, type, action) => f.notes.push({ title, message, type, action });
  // Script tags the loader adds: each one is a download of admin-tools.js.
  f.tags = [];
  sandbox.document.createElement = () => {
    const tag = { src: '', removed: false, style: {}, setAttribute() {}, addEventListener() {}, appendChild() {}, remove() { this.removed = true; } };
    f.tags.push(tag);
    return tag;
  };
  sandbox.document.head.appendChild = () => {};
  f.requests = () => f.tags.filter(tag => String(tag.src).includes('admin-tools.js'));
  sandbox.__now = 1000000;
  run('Date.now = () => __now;');
  sandbox.window.__albayanInitSettled = true;
  f.renders = 0;
  sandbox.render = () => { f.renders += 1; };
  return f;
}

// A staff member who may edit ads but is neither Admin nor a financial viewer: nothing preloads the bundle.
function debtFixture() {
  const f = fixture();
  f.state.currentUser = { id: 'office', name: 'Office', role: 'Employee', permissions: { ads: ['view', 'edit', 'stopAd'] } };
  f.state.users = [f.state.currentUser];
  f.state.ads = [{ id: 'ad1', name: 'Old ad', createdBy: 'admin', status: 'Active', _lastModified: 1 }];
  // What admin-tools.js defines when it arrives (adminToolsBundleReady() and the dialog).
  f.dialogCalls = [];
  f.sandbox.__dialogCall = (adId, options) => f.dialogCalls.push(`${adId}:${options && options.force}`);
  f.arrive = (answer = 'price') => {
    f.sandbox.__dialogAnswer = answer;
    f.run('function renderControlCenterView() { return ""; } function showPageMergeDialog() {} function renderProfitabilityPanel() { return ""; }'
      + ' async function resolveAdOldLydDebtNow(adId, options) { __dialogCall(adId, options); return __dialogAnswer; }');
  };
  return f;
}

// A press whose download fails: the dialog is not there, the error toast says so.
async function failedPress(f) {
  const press = f.sandbox.resolveAdOldLydDebt('ad1', { force: true });
  const tag = f.requests()[f.requests().length - 1];
  assert.ok(tag, 'the press asked for admin-tools.js');
  tag.onerror();
  assert.equal(await press, false);
  assert.equal(f.run('_adminToolsBundleState'), 'failed');
}

(async () => {
  console.log('Bug hunt r5: src/12b0-admin-tools-loader.js');

  await check('#31 a second press 5 s after a failed download asks for admin-tools.js again and opens the dialog', async () => {
    const f = debtFixture();
    await failedPress(f);
    assert.equal(f.requests().length, 1);
    assert.equal(f.notes.length, 1);
    assert.equal(f.notes[0].type, 'error');
    assert.equal(f.notes[0].title, 'Old Debt Not Saved');
    f.sandbox.__now += 5000;   // the connection came back; the person presses Save again
    const press = f.sandbox.resolveAdOldLydDebt('ad1', { force: true });
    assert.equal(f.requests().length, 2, 'inside the 30 s cooldown the press sent no request: a sure "Check your connection" failure');
    assert.equal(f.run('_adminToolsBundleState'), 'loading');
    f.arrive('price');
    f.requests()[1].onload();
    assert.equal(await press, 'price', 'the press opened the dialog once the bundle arrived');
    assert.equal(f.dialogCalls.join(), 'ad1:true', 'the dialog ran once, for this ad, with the options passed through');
    assert.equal(f.notes.length, 1, 'no second error toast');
    assert.equal(f.run('_adminToolsBundleState'), 'ready');
  });

  await check('#31 a press that fails again still says so (and leaves the cooldown for the render warm-ups)', async () => {
    const f = debtFixture();
    await failedPress(f);
    f.sandbox.__now += 1000;
    await failedPress(f);
    assert.equal(f.requests().length, 2, 'the second press asked again');
    assert.equal(f.notes.filter(note => note.type === 'error' && note.title === 'Old Debt Not Saved').length, 2);
    assert.equal(f.run('_adminToolsLastFailureAt'), 1001000, 'the new failure is stamped');
    f.sandbox.__now += 5000;
    f.run('ensureAdminToolsLoaded()');   // what a render does
    f.run('preloadAdminToolsForCurrentUser()');
    assert.equal(f.requests().length, 2, 'a render inside the cooldown still sends nothing');
  });

  await check('#31 a stale tab: the press asks again (the reload notice is the answer), like Retry', async () => {
    const f = debtFixture();
    await failedPress(f);
    f.sandbox.window.__albayanStaleBuild = true;
    f.sandbox.__now += 60000;   // well past the cooldown: a render on a stale tab still does not ask
    f.run('ensureAdminToolsLoaded()');
    assert.equal(f.requests().length, 1, 'a render on a stale tab sends nothing');
    const press = f.sandbox.resolveAdOldLydDebt('ad1', { force: true });
    assert.equal(f.requests().length, 2, 'the press asked again');
    f.requests()[1].onload();   // the notice again: a 200 that defined nothing
    assert.equal(await press, false);
    assert.equal(f.run('_adminToolsBundleState'), 'failed');
  });

  await check('#31 still: a press while the download is on its way waits for it (no second request), and a ready bundle is used at once', async () => {
    const f = debtFixture();
    f.run('ensureAdminToolsLoaded()');   // a warm-up already asked
    assert.equal(f.requests().length, 1);
    const press = f.sandbox.resolveAdOldLydDebt('ad1', { force: true });
    assert.equal(f.requests().length, 1, 'the press started a second download');
    f.arrive('release');
    f.requests()[0].onload();
    assert.equal(await press, 'release');
    assert.equal(await f.sandbox.resolveAdOldLydDebt('ad1', { force: true }), 'release');
    assert.equal(f.requests().length, 1, 'a loaded bundle is never asked for again');
    assert.equal(f.notes.length, 0);
  });

  await check('#31 still: without the right to edit the ad nothing is downloaded and nothing is reset', async () => {
    const f = debtFixture();
    await failedPress(f);
    f.state.currentUser.permissions = { ads: ['view', 'stopAd'] };
    assert.equal(await f.sandbox.resolveAdOldLydDebt('ad1', { force: true }), false);
    assert.equal(f.requests().length, 1);
    assert.equal(f.run('_adminToolsBundleState'), 'failed');
    assert.equal(f.run('_adminToolsLastFailureAt'), 1000000);
  });

  // ---- #118 / #119 -------------------------------------------------------------------------------
  const pulseFixture = (pathname, user = { id: 'admin', name: 'Owner', role: 'Admin', permissions: {} }) => {
    const f = fixture(pathname);
    f.calls = [];
    f.answer = { openCount: 2 };
    f.sandbox.isServerModeEnabled = () => true;
    f.sandbox.apiJson = async url => { f.calls.push(url); return f.answer; };
    f.went = [];
    f.sandbox.navigateTo = view => f.went.push(view);
    f.state.currentUser = user;
    f.state.users = [user];
    return f;
  };

  await check('#118/#119 the standalone Studio shell (/studio) never asks for the office-alerts count and never shows "New Alert"', async () => {
    const f = pulseFixture('/studio');
    assert.equal(f.run('IS_STUDIO_SHELL'), true, 'the fixture boots the Studio shell');
    f.state.currentView = 'ads-studio';
    assert.equal(f.run("shellCanOpen('alerts')"), true, 'an Admin may open the alerts in the manager');
    await f.sandbox.officeAlertsPulse();
    f.answer = { openCount: 3 };   // the server job raised a new alert
    await f.sandbox.officeAlertsPulse();
    assert.deepEqual(f.calls, [], `the Studio asked the pulse ${f.calls.length} time(s)`);
    assert.equal(f.notes.length, 0, `a toast was shown: ${JSON.stringify(f.notes.map(note => [note.title, note.message]))}`);
    assert.equal(f.run('_officeAlerts.read'), false);
    assert.equal(f.run('_officeAlerts.busy'), false);
    assert.equal(f.renders, 0);
  });

  await check('#118/#119 a studio. host is the same shell and stays quiet too (staff with receipts view)', async () => {
    const createContext = vm.createContext;
    vm.createContext = (box, ...rest) => { box.window.location.hostname = 'studio.example.com'; return createContext.call(vm, box, ...rest); };
    let f;
    try { f = pulseFixture('/', { id: 'emp1', name: 'Sara', role: 'Employee', permissions: { receipts: ['view'] } }); } finally { vm.createContext = createContext; }
    assert.equal(f.run('IS_STUDIO_SHELL'), true);
    assert.equal(f.run("shellCanOpen('alerts')"), true);
    await f.sandbox.officeAlertsPulse();
    assert.deepEqual(f.calls, []);
  });

  await check('#118/#119 still: the manager shell (/) reads the count and a grown count shows "New Alert" with Open', async () => {
    const f = pulseFixture('/');
    assert.equal(f.run('IS_STUDIO_SHELL'), false);
    f.state.currentView = 'more';
    await f.sandbox.officeAlertsPulse();
    f.answer = { openCount: 3 };
    await f.sandbox.officeAlertsPulse();
    assert.deepEqual(f.calls, ['/api/office-alerts/pulse', '/api/office-alerts/pulse']);
    assert.equal(f.run('_officeAlerts.open'), 3);
    assert.equal(f.notes.length, 1);
    assert.equal(f.notes[0].title, 'New Alert');
    assert.equal(f.notes[0].message, '3 alerts are open.');
    f.notes[0].action.run();
    assert.deepEqual(f.went, ['alerts']);
  });

  if (failures) {
    console.log(`\n${failures} check(s) failed.`);
    process.exit(1);
  }
  console.log('\nAll checks passed.');
})().catch(error => { console.error(error); process.exit(1); });
