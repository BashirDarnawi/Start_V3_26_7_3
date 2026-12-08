#!/usr/bin/env node
// Round 3, src/12b-control-center.js:
//  - Plan manager: the catalog reload (after every save, and the first load) replaced what the admin
//    typed or added while the GET was on its way, and cleared "unsaved changes" without a word.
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
  // The GET stays pending until the test answers it.
  f.sandbox.apiJson = () => new Promise(resolve => { f.answer = resolve; });
  return f;
}
const plan = (id, priceMinor) => ({ id, serviceIds: ['warehouse'], name: id, nameAr: id, priceMinor, currency: 'LYD', durationDays: 30, badge: null, savingsPct: null, active: true, sortOrder: 0 });
const pm = f => f.run('_planManager');

(async () => {
  // 1. Reload after a save: a price typed for plan B while the GET is in flight stays, marked unsaved.
  {
    const f = fixture();
    f.run('_planManager.plans = []; _planManager.dirty = false; _planManager.version = 3;');
    pm(f).plans.push(plan('a', 1000), plan('b', 2000));
    const load = f.run('loadPlanManager(true)');
    f.run("planManagerSetField(1, 'priceLYD', '35')");
    f.answer({ version: 4, plans: [plan('a', 1500), plan('b', 2000)] });
    await load;
    const s = pm(f);
    check('typed price survives the reload', s.plans.find(p => p.id === 'b')?.priceMinor === 3500, JSON.stringify(s.plans));
    check('still marked unsaved', s.dirty === true);
    check('untouched row takes the server copy', s.plans.find(p => p.id === 'a')?.priceMinor === 1500);
    check('version is the server one', s.version === 4);
  }
  // 2. First load: a bundle added while the catalog GET is pending is kept next to the server's plans.
  {
    const f = fixture();
    f.run('_planManager.plans = []; _planManager.dirty = false;');
    const load = f.run('loadPlanManager(true)');
    pm(f).plans.push(plan('pro_bundle', 15000));
    pm(f).dirty = true;
    f.answer({ version: 2, plans: [plan('a', 1000)] });
    await load;
    const s = pm(f);
    check('added bundle survives the first load', s.plans.map(p => p.id).join() === 'a,pro_bundle', s.plans.map(p => p.id).join());
    check('added bundle keeps unsaved mark', s.dirty === true);
  }
  // 3. A bundle added meanwhile under an id the server already has never overwrites that plan.
  {
    const f = fixture();
    f.run('_planManager.plans = []; _planManager.dirty = false;');
    const load = f.run('loadPlanManager(true)');
    pm(f).plans.push(plan('a', 1));
    pm(f).dirty = true;
    f.answer({ version: 2, plans: [plan('a', 1000)] });
    await load;
    const s = pm(f);
    check('server plan with the same id is kept', s.plans.length === 1 && s.plans[0].priceMinor === 1000, JSON.stringify(s.plans));
    check('the clash is said out loud', f.notes.some(n => n.kind === 'warning'));
    check('nothing left unsaved', s.dirty === false);
  }
  // 4. Unchanged behavior: Reload with nothing typed meanwhile discards earlier edits for the server copy.
  {
    const f = fixture();
    f.run('_planManager.plans = []; _planManager.dirty = true;');
    pm(f).plans.push(plan('a', 999));
    const load = f.run('loadPlanManager(true)');
    f.answer({ version: 5, plans: [plan('a', 1000)] });
    await load;
    const s = pm(f);
    check('plain reload still takes the server copy', s.plans[0].priceMinor === 1000 && s.dirty === false && f.notes.length === 0);
  }
  if (failed) { console.error(`${failed} check(s) failed`); process.exit(1); }
  console.log('all ok');
})().catch(error => { console.error(error); process.exit(1); });
