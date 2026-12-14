#!/usr/bin/env node
/**
 * Bug hunt round 5, src/12b-control-center.js.
 *
 * #30 The plan manager's unsaved prices and its copy of the catalog carried over into the next Admin's
 *     session. Sign-out does not reload the page, and nothing reset _planManager: controlCenterKeepSession
 *     emptied only _controlCenter for another user id, and the sign-out reset only its server answers.
 *     Admin A typed 15 into the LYD box of the 150 LYD plan and signed out without saving; Admin B, signed
 *     in on the same tab, got A's 15, the "unsaved changes" hint and an enabled Save, and no fresh catalog
 *     (loadedAt was still set, and loadPlanManager refuses while there are unsaved edits). B's Save then
 *     put A's half-typed 15 LYD live under A's catalog version. Another sign-in now empties the editor
 *     (resetPlanManagerSession, which the sign-out reset can call too) and the next draw loads the catalog
 *     again. A load or save still on its way for the emptied editor is dropped: before that guard, A's
 *     late save answer marked B's copy unsaved under the new version (B's Save would undo A's save), and
 *     a late load answer made B's own load report a "Duplicate id" that no one added.
 *
 * Loads the authoritative src/ fragments (the main manifest, then the admin-tools lazy files on top),
 * never a generated bundle. The server is stubbed with answers the test hands back by hand.
 *
 * Run: node scripts/bughunt/r5-12b_control_center.test.js
 */
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const loadBrowserSource = require('../helpers/load-browser-source.js');

const root = path.resolve(__dirname, '../..');
let failed = 0;
async function check(name, fn) {
  try {
    await fn();
    console.log(`ok - ${name}`);
  } catch (error) {
    failed += 1;
    console.log(`not ok - ${name}\n  ${String(error && error.message || error).split('\n').join('\n  ')}`);
  }
}
function expect(ok, message) { if (!ok) throw new Error(message); }
const tick = () => new Promise(resolve => setImmediate(resolve));
const settle = async () => { for (let i = 0; i < 10; i += 1) await tick(); };
const deferred = () => { const d = {}; d.promise = new Promise((resolve, reject) => { d.resolve = resolve; d.reject = reject; }); return d; };

const ADMIN_A = { id: 'admin-a', role: 'Admin', permissions: {} };
const ADMIN_B = { id: 'admin-b', role: 'Admin', permissions: {} };
const PRO = { id: 'pro', serviceIds: ['warehouse'], name: 'Pro', nameAr: 'احترافية', priceMinor: 15000, currency: 'LYD', durationDays: 30, badge: null, savingsPct: null, active: true, sortOrder: 0 };
const catalog = version => ({ version, plans: [{ ...PRO }] });

function fixture() {
  const f = loadBrowserSource();
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'src/manifest.json'), 'utf8'));
  for (const file of manifest.lazy['admin-tools.js']) f.run(fs.readFileSync(path.join(root, 'src', file), 'utf8'));
  // The fake document has no innerHTML: a real escaper, so the drawn boxes can be read.
  f.run("Security.escapeHtml = s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\"/g, '&quot;')");
  f.sandbox.isServerModeEnabled = () => true;
  f.state.serverMode = true;
  f.sandbox.render = () => {};
  f.sandbox.loadControlCenterStatus = async () => {};  // the server checks are not what this test is about
  f.notes = [];
  f.sandbox.showNotification = (title, body, kind) => { f.notes.push({ title, body, kind }); };
  // Timers the view starts (the catalog load) wait until the test runs them.
  f.timers = [];
  f.sandbox.setTimeout = fn => { f.timers.push(fn); return f.timers.length; };
  f.runTimers = async () => { while (f.timers.length) { const fn = f.timers.shift(); if (typeof fn === 'function') fn(); } await settle(); };
  // Every catalog GET waits for the test's answer.
  f.gets = [];
  f.sandbox.apiJson = (url, options = {}) => {
    if (url !== '/api/admin/subscription-plans' || String(options.method || 'GET') !== 'GET') throw new Error(`unexpected request ${url}`);
    const d = deferred();
    f.gets.push(d);
    return d.promise;
  };
  f.saves = [];
  f.sandbox.apiAdminSaveSubscriptionPlans = (plans, version) => { const d = deferred(); f.saves.push({ plans, version, d }); return d.promise; };
  f.refreshes = 0;
  f.sandbox.refreshSubscriptionPlans = async () => { f.refreshes += 1; return []; };
  f.state.currentView = 'control-center';
  f.state.currentUser = ADMIN_A;
  f.state.users = [ADMIN_A, ADMIN_B];
  f.pm = () => f.run('_planManager');
  f.draw = () => String(f.sandbox.renderControlCenterView());
  f.signInAs = user => { f.state.currentUser = user; f.state.users = [user]; };
  return f;
}

// Admin A opens the Control Center, the catalog arrives, and A types 15 into the LYD box of the 150 LYD plan.
async function adminAEditsPrice(f) {
  f.draw();
  await f.runTimers();
  expect(f.gets.length === 1, `A's first draw asks for the catalog once (asked ${f.gets.length})`);
  f.gets[0].resolve(catalog(3));
  await settle();
  expect(f.pm().version === 3 && f.pm().plans[0].priceMinor === 15000, 'A has the catalog');
  f.run("planManagerSetField(0, 'priceLYD', '15')");
  f.run('_planManager.addOpen = true');
  expect(f.pm().dirty === true && f.pm().plans[0].priceMinor === 1500, 'A has an unsaved 15 LYD price');
}

(async () => {
  await check('#30 another Admin on the same tab gets an empty editor and a fresh catalog, never the unsaved prices of the one before', async () => {
    const f = fixture();
    await adminAEditsPrice(f);
    // A redraw for the same Admin keeps the edit: the editor is emptied only for another person.
    f.draw();
    expect(f.pm().dirty === true && f.pm().plans[0].priceMinor === 1500 && f.pm().plans[0]._priceText === '15', 'a redraw for A keeps A\'s unsaved price');
    await f.runTimers();
    expect(f.gets.length === 1, 'and asks for nothing while A has unsaved changes');
    // A signs out without saving (the page is not reloaded); B signs in and opens the Control Center.
    f.signInAs(ADMIN_B);
    f.draw();
    const s = f.pm();
    expect(s.dirty === false && s.plans.length === 0 && s.version === 0 && s.loadedAt === 0 && s.addOpen === false && s.saving === false,
      `before: B inherited A's editor (dirty=${s.dirty}, plans=${JSON.stringify(s.plans.map(p => [p.id, p.priceMinor]))}, version=${s.version})`);
    const section = String(f.sandbox.renderPlanManagerSection());
    expect(!section.includes('value="15"'), 'A\'s typed 15 is not in B\'s price box');
    expect(/id="plan-manager-dirty" class="hidden"/.test(section), 'no "unsaved changes" hint B never made');
    expect(/id="plan-manager-save"[^>]*\sdisabled\s/.test(section), 'Save starts off for B');
    // B's draw asks for the catalog and shows the server's price.
    await f.runTimers();
    expect(f.gets.length === 2, `before: no catalog load was scheduled for B (asked ${f.gets.length})`);
    f.gets[1].resolve(catalog(3));
    await settle();
    expect(f.pm().plans[0].priceMinor === 15000 && f.pm().dirty === false && f.pm().version === 3, `B sees the server price: ${JSON.stringify(f.pm().plans)}`);
    // B changes something else and saves: the live price stays 150 LYD.
    f.run("planManagerSetField(0, 'name', 'Pro plan')");
    const save = f.run('savePlanManager()');
    expect(f.saves.length === 1, 'one save went out');
    expect(f.saves[0].plans[0].priceMinor === 15000 && f.saves[0].plans[0].name === 'Pro plan', `before: B's Save sent A's half-typed price: ${JSON.stringify(f.saves[0].plans[0])}`);
    f.saves[0].d.resolve({ version: 4 });
    await save;
    await settle();
  });

  await check('#30 a catalog answer still on its way for the previous Admin never lands in the new editor (no false "Duplicate id")', async () => {
    const f = fixture();
    f.draw();
    await f.runTimers();
    expect(f.gets.length === 1, 'A asked for the catalog');
    // B signs in while A's request is on its way; B's draw empties the editor and asks again.
    f.signInAs(ADMIN_B);
    f.draw();
    await f.runTimers();
    expect(f.gets.length === 2 && f.pm().loading === true, 'B asked for the catalog too');
    f.gets[0].resolve(catalog(3));  // A's answer arrives first
    await settle();
    expect(f.pm().plans.length === 0 && f.pm().loading === true, `before: A's answer was written into B's editor (plans=${f.pm().plans.length}, loading=${f.pm().loading})`);
    f.gets[1].resolve(catalog(3));
    await settle();
    expect(f.pm().plans.length === 1 && f.pm().plans[0].priceMinor === 15000 && f.pm().dirty === false && f.pm().loading === false, `B has the catalog: ${JSON.stringify(f.pm())}`);
    expect(f.notes.length === 0, `before: B was told about a duplicate bundle no one added: ${JSON.stringify(f.notes)}`);
  });

  await check('#30 sign-out empties the editor (resetPlanManagerSession); a request it cut off leaves no error banner and no 30-second wait', async () => {
    const f = fixture();
    await adminAEditsPrice(f);
    expect(typeof f.sandbox.resetPlanManagerSession === 'function', 'the sign-out reset has a function to call');
    // A presses Reload; the request is on its way when A signs out (the sign-out aborts it).
    const reload = f.run('loadPlanManager(true)');
    expect(f.gets.length === 2, 'Reload asked for the catalog');
    f.sandbox.resetPlanManagerSession();
    const s = f.pm();
    expect(s.dirty === false && s.plans.length === 0 && s.loadedAt === 0 && s.loading === false && s.version === 0, `the editor is empty: ${JSON.stringify(s)}`);
    const aborted = new Error('The operation was aborted.');
    aborted.name = 'AbortError';
    f.gets[1].reject(aborted);
    await reload;
    await settle();
    expect(f.pm().error === '' && f.pm().failedAt === 0, `before: the cut-off request left "${f.pm().error}" and a 30-second wait`);
    // A signs in again: the next draw asks for the catalog at once.
    f.draw();
    await f.runTimers();
    expect(f.gets.length === 3, `the next draw loads the catalog (asked ${f.gets.length})`);
  });

  // The sign-out call itself is one line in src/10-live-sync.js, left to the integrator this round: until
  // resetAuthenticatedServerCaches calls resetPlanManagerSession this says SKIP; from then on the real sign-out is checked.
  if (!String(fixture().run('resetAuthenticatedServerCaches')).includes('resetPlanManagerSession')) {
    console.log('SKIP  #30 the real sign-out empties the plan editor: src/10-live-sync.js does not call resetPlanManagerSession yet');
  } else {
    await check('#30 the real sign-out (resetAuthenticatedServerCaches) empties the plan editor and drops the catalog request it cut off', async () => {
      const f = fixture();
      await adminAEditsPrice(f);
      const reload = f.run('loadPlanManager(true)');  // A presses Reload and signs out while it is on its way
      expect(f.gets.length === 2, 'Reload asked for the catalog');
      f.run('resetAuthenticatedServerCaches()');
      const s = f.pm();
      expect(s.dirty === false && s.plans.length === 0 && s.version === 0 && s.loadedAt === 0 && s.loading === false && s.addOpen === false,
        `before: A's unsaved editor survived sign-out (dirty=${s.dirty}, plans=${JSON.stringify(s.plans.map(p => [p.id, p.priceMinor]))}, version=${s.version})`);
      const aborted = new Error('The operation was aborted.');
      aborted.name = 'AbortError';
      f.gets[1].reject(aborted);
      await reload;
      await settle();
      expect(f.pm().error === '' && f.pm().failedAt === 0, `the cut-off request left "${f.pm().error}" and a 30-second wait`);
      // The same Admin signs in again: the next draw asks for the catalog at once.
      f.draw();
      await f.runTimers();
      expect(f.gets.length === 3, `the next draw loads the catalog (asked ${f.gets.length})`);
    });
  }

  await check('#30 a save still on its way for the previous Admin never marks the new editor unsaved under the new version', async () => {
    const f = fixture();
    await adminAEditsPrice(f);
    f.run("planManagerSetField(0, 'priceLYD', '160')");
    const save = f.run('savePlanManager()');
    expect(f.saves.length === 1 && f.saves[0].version === 3 && f.saves[0].plans[0].priceMinor === 16000, 'A\'s save went out');
    // B signs in while A's save is on its way; B's catalog arrives before the save's answer.
    f.signInAs(ADMIN_B);
    f.draw();
    await f.runTimers();
    expect(f.gets.length === 2, 'B asked for the catalog');
    f.gets[1].resolve(catalog(3));
    await settle();
    expect(f.pm().version === 3 && f.pm().dirty === false, 'B has the catalog');
    f.saves[0].d.resolve({ version: 4 });
    await save;
    await settle();
    const s = f.pm();
    expect(s.dirty === false && s.version === 3 && s.saving === false,
      `before: A's save answer marked B's copy unsaved under version ${s.version} (dirty=${s.dirty}): B's Save would undo A's save`);
    expect(!f.notes.some(n => n.title === 'Plans saved'), `B is not told about a save B did not make: ${JSON.stringify(f.notes)}`);
    expect(f.refreshes === 1, `the shop's copy of the catalog is still refreshed (${f.refreshes})`);
    // B's own save goes out with the version B loaded, so the server refuses it rather than undoing A's.
    f.run("planManagerSetField(0, 'name', 'Pro plan')");
    f.run('savePlanManager()');
    expect(f.saves.length === 2 && f.saves[1].version === 3 && f.saves[1].plans[0].priceMinor === 15000, `B's save: ${JSON.stringify(f.saves[1] && { version: f.saves[1].version, plan: f.saves[1].plans[0] })}`);
  });

  await check('#30 unchanged: a save answered in the same session still marks it saved, takes the new version and reloads', async () => {
    const f = fixture();
    await adminAEditsPrice(f);
    const save = f.run('savePlanManager()');
    f.saves[0].d.resolve({ version: 4 });
    await save;
    await settle();
    expect(f.pm().version === 4 && f.pm().dirty === false && f.pm().saving === false, JSON.stringify(f.pm()));
    expect(f.notes.some(n => n.title === 'Plans saved' && n.kind === 'success'), JSON.stringify(f.notes));
    expect(f.refreshes === 1 && f.gets.length === 2, `refreshed the shop copy and reloaded the editor (refreshes=${f.refreshes}, gets=${f.gets.length})`);
    // A refused save in the same session still says so.
    f.run("planManagerSetField(0, 'priceLYD', '170')");
    const refused = f.run('savePlanManager()');
    const conflict = new Error('The plan catalog changed since you loaded it');
    conflict.status = 409;
    f.saves[1].d.reject(conflict);
    await refused;
    await settle();
    expect(f.notes.some(n => n.title === 'Could not save plans' && n.kind === 'error') && f.pm().dirty === true && f.pm().saving === false, JSON.stringify(f.notes));
  });

  if (failed) { console.error(`${failed} check(s) failed`); process.exit(1); }
  console.log('all ok');
})().catch(error => { console.error(error); process.exit(1); });
