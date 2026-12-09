#!/usr/bin/env node
// Round 4, src/12b-control-center.js:
//  - Plan manager: a negative price typed into an existing plan's LYD box ("-150", a stray minus) was
//    clamped to 0, so "Save all plans" put a paid plan live as free without a word.
// Loads the authoritative src/ fragments (main manifest, then the admin-tools lazy files), never a bundle.
const fs = require('fs');
const path = require('path');
const loadBrowserSource = require('../helpers/load-browser-source.js');

const root = path.resolve(__dirname, '../..');
let failed = 0;
function check(name, ok, detail = '') {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${!ok && detail ? ` -- ${detail}` : ''}`);
  if (!ok) failed += 1;
}

function fixture() {
  const f = loadBrowserSource();
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'src/manifest.json'), 'utf8'));
  for (const file of manifest.lazy['admin-tools.js']) f.run(fs.readFileSync(path.join(root, 'src', file), 'utf8'));
  f.sandbox.isServerModeEnabled = () => true;
  f.sandbox.render = () => {};
  f.notes = [];
  f.sandbox.showNotification = (title, body, kind) => { f.notes.push({ title, body, kind }); };
  f.state.currentView = 'dashboard';
  f.saves = [];
  f.sandbox.apiAdminSaveSubscriptionPlans = async (plans, version) => { f.saves.push(plans); return { version: Number(version) + 1 }; };
  f.sandbox.refreshSubscriptionPlans = async () => {};
  f.sandbox.loadPlanManager = async () => {};
  return f;
}
const plan = (id, priceMinor) => ({ id, serviceIds: ['warehouse'], name: id, nameAr: id, priceMinor, currency: 'LYD', durationDays: 30, badge: null, savingsPct: null, active: true, sortOrder: 0 });
const pm = f => f.run('_planManager');
const start = f => {
  f.run('_planManager.plans = []; _planManager.dirty = false; _planManager.saving = false; _planManager.version = 3;');
  pm(f).plans.push(plan('a', 1000), plan('b', 15000));
};

(async () => {
  // 1. A negative typed price keeps the previous price; the box keeps what was typed.
  {
    const f = fixture();
    start(f);
    f.run("planManagerSetField(1, 'priceLYD', '-150')");
    const b = pm(f).plans[1];
    check('negative price leaves the previous price', b.priceMinor === 15000, String(b.priceMinor));
    check('the box still shows what was typed', b._priceText === '-150');
    check('a negative price alone is not an unsaved change', pm(f).dirty === false);
  }
  // 2. Saving while a box shows a negative price sends nothing and says why.
  {
    const f = fixture();
    start(f);
    f.run("planManagerSetField(0, 'name', 'Renamed')");
    f.run("planManagerSetField(1, 'priceLYD', '-150')");
    await f.run('savePlanManager()');
    check('nothing is sent with a negative price on screen', f.saves.length === 0, JSON.stringify(f.saves));
    check('the admin is told', f.notes.length === 1 && f.notes[0].kind === 'warning', JSON.stringify(f.notes));
    check('edits stay unsaved', pm(f).dirty === true && pm(f).saving === false);
    // Corrected price: the save goes through with the typed amount.
    f.run("planManagerSetField(1, 'priceLYD', '150')");
    await f.run('savePlanManager()');
    check('corrected price is saved', f.saves.length === 1 && f.saves[0][1].priceMinor === 15000 && f.saves[0][0].name === 'Renamed', JSON.stringify(f.saves));
  }
  // 3. Unchanged behavior: a typed 0, a decimal comma and a half-typed number.
  {
    const f = fixture();
    start(f);
    f.run("planManagerSetField(0, 'priceLYD', '0')");
    check('a typed 0 is still a free plan', pm(f).plans[0].priceMinor === 0 && pm(f).dirty === true);
    f.run("planManagerSetField(1, 'priceLYD', '12,5')");
    check('decimal comma still parses', pm(f).plans[1].priceMinor === 1250);
    f.run("planManagerSetField(1, 'priceLYD', '')");
    check('an emptied box keeps the previous price', pm(f).plans[1].priceMinor === 1250);
    await f.run('savePlanManager()');
    check('a save with no negative box still goes out', f.saves.length === 1 && f.saves[0][0].priceMinor === 0 && f.saves[0][1].priceMinor === 1250, JSON.stringify(f.saves));
  }
  if (failed) { console.error(`${failed} check(s) failed`); process.exit(1); }
  console.log('all ok');
})().catch(error => { console.error(error); process.exit(1); });
