#!/usr/bin/env node
/**
 * Bug hunt round 5, src/systems/ads_studio/15o-studio-pages.js (Studio v2 Pages & replies: the reply rules).
 *
 * #88 A rule save's answer was matched to the editor by the rule id in the address, not by the draft.
 *     While the PATCH of rule srule_1 was on its way the owner opened another rule (whose draft replaced
 *     the sending one), went back to the list and opened srule_1 again: a NEW draft, built from the list,
 *     on the same address. Then
 *       - a failed save set its error on the orphaned draft and, the address matching, showed no
 *         "The rule was not saved": the rename was lost without a word;
 *       - a save that went through sent the owner to the list and dropped the new draft with what they
 *         had typed in it;
 *       - a failed delete (same check) was silent too: the rule kept answering comments.
 *     Now only the draft itself, still the editor on show, counts as its screen. A successful delete still
 *     leaves the deleted rule's editor, whichever draft it draws: that rule is gone.
 * #89 The master row said "Auto-reply is on" (switch aria-checked="true") while the settings were unknown:
 *     during the first read and after that read failed, for an owner who had paused auto-reply. It now says
 *     "Checking auto-reply…" while a read is on its way and "Could not check auto-reply" with the error and
 *     Try again after a failure, and draws no switch until the settings are known.
 *
 * Loads the authoritative src/ fragments (the main manifest, then the studio.js and studio-pages.js lazy
 * files in manifest order), never a generated bundle. studioApi is scripted per call; no network, no timers.
 *
 * Run: node scripts/bughunt/r5-15o_studio_pages.test.js
 */
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const loadBrowserSource = require('../helpers/load-browser-source.js');

const ROOT = path.resolve(__dirname, '../..');
const MANIFEST = JSON.parse(fs.readFileSync(path.join(ROOT, 'src/manifest.json'), 'utf8'));

const { run, sandbox, state } = loadBrowserSource();
for (const file of [...MANIFEST.lazy['studio.js'], ...MANIFEST.lazy['studio-pages.js']]) run(fs.readFileSync(path.join(ROOT, 'src', file), 'utf8'));

const pg = run('_studioPg');
const fn = name => run(name);
sandbox.isServerModeEnabled = () => true;
sandbox.studioMeUserId = () => 'u1';
sandbox.adsStudioCanUse = () => true;
// The sandbox has no DOM, and the app's escapeHtml leans on one: the same escaping in plain code.
run('Security').escapeHtml = value => String(value === null || value === undefined ? '' : value)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
const notes = [];
sandbox.showNotification = (title, text, kind) => notes.push({ title, text, kind });

// The screen: the classic tab (its own state, _studioPg.classic) or the v2 layout (the address).
let mode = 'classic';
let address = { tab: 'replies', section: 'rules', id: '' };
let html = '';
sandbox.studioPgInV2 = () => mode === 'v2';
sandbox.studioV2ReadAddress = () => address;
sandbox.studioV2Route = value => value;
// The real redraw ends in a draw of the tab; that draw is what drops or keeps a draft.
const draw = () => { html = String(mode === 'v2' ? fn('renderStudioPagesBody')(address) : fn('renderStudioPagesBody')(null)); };
sandbox.studioPgRedraw = draw;
sandbox.studioV2Go = route => { address = { tab: route.tab, section: String(route.section || ''), id: String(route.id || '') }; draw(); return true; };
const go = (section, id = '') => fn('studioPgGo')(section, id);
const where = () => (mode === 'v2' ? { section: address.section, id: address.id } : { section: pg.classic.section, id: pg.classic.id });

let calls = [];
sandbox.studioApi = (url, options = {}) => {
  const call = { url: String(url), method: String(options.method || 'GET'), body: options.body };
  call.promise = new Promise((resolve, reject) => { call.resolve = resolve; call.reject = reject; });
  calls.push(call);
  return call.promise;
};
const pending = (method, tail = '') => {
  const found = calls.filter(call => call.method === method && call.url.endsWith(tail));
  assert.equal(found.length, 1, `one ${method} ${tail} on its way (calls: ${calls.map(call => `${call.method} ${call.url}`).join(', ')})`);
  return found[0];
};
const settle = () => new Promise(resolve => setTimeout(resolve, 0));

const RAW_RULES = [
  { id: 'srule_1', name: 'Prices', platform: 'fb', enabled: true, trigger: 'keywords', keywords: ['price'], publicReply: 'We sent you the prices', dmEnabled: false, dmText: '', likeComment: false, oncePerPerson: true, pageRefs: [], pages: [] },
  { id: 'srule_2', name: 'Hello', platform: 'fb', enabled: true, trigger: 'every', keywords: [], publicReply: 'Welcome', dmEnabled: false, dmText: '', likeComment: false, oncePerPerson: true, pageRefs: [], pages: [] }
];
const SETTINGS = { masterEnabled: true, quietHours: { from: '22:00', to: '08:00' } };

function reset(screenMode) {
  mode = screenMode;
  calls = [];
  notes.length = 0;
  html = '';
  state.language = 'en';
  state.currentView = 'ads-studio';
  run("_adsStudioActiveTab = 'replies'");
  fn('studioPgScope')();
  for (const kind of Object.keys(pg.slots)) delete pg.slots[kind];
  pg.busy.clear();
  pg.editor = null;
  pg.classic = { section: 'rules', id: '' };
  address = { tab: 'replies', section: 'rules', id: '' };
}

// The rules, the settings and the pages all read a moment ago (no read is due).
function loadedRules(screenMode) {
  reset(screenMode);
  const now = Date.now();
  const slot = fn('studioPgSlot');
  const clean = fn('studioPgCleanValue');
  Object.assign(slot('rules'), { value: clean('rules', { rules: RAW_RULES, channels: {} }), loadedAt: now });
  Object.assign(slot('settings'), { value: clean('settings', SETTINGS), loadedAt: now });
  Object.assign(slot('pages'), { value: [], loadedAt: now });
  draw();
  assert.ok(html.includes('data-testid="studio-pg-rules"'), 'the rule list is on screen');
}

// The owner leaves the rule on its way (All rules), opens srule_2 (its draft replaces the sending one), goes
// back to the list (that draft is dropped) and opens srule_1 again: a new draft built from the list.
function reopenFirstRuleThroughAnother(sending) {
  go('rules');
  go('rules', 'srule_2');
  assert.equal(pg.editor && pg.editor.for, 'srule_2', 'the other rule\'s draft replaced the sending one');
  go('rules');
  go('rules', 'srule_1');
  const reopened = pg.editor;
  assert.ok(reopened && reopened !== sending && reopened.for === 'srule_1', 'srule_1 opened again in a new draft');
  assert.equal(reopened.name, 'Prices', 'the new draft shows the rule as the list knows it');
  assert.deepEqual(where(), { section: 'rules', id: 'srule_1' });
  return reopened;
}

// srule_1 renamed and saved from its editor: the PATCH is on its way.
function renameAndSave() {
  go('rules', 'srule_1');
  const draft = pg.editor;
  assert.ok(draft && draft.for === 'srule_1', 'the editor of srule_1 is open');
  fn('studioPgRuleSet')('name', 'Price list');
  const saving = fn('studioPgRuleSave')();
  assert.ok(saving && draft.sending, 'the save is on its way');
  return { draft, saving, patch: pending('PATCH', '/rules/srule_1') };
}

// srule_1 deleted from its editor: the DELETE is on its way.
function confirmDelete() {
  go('rules', 'srule_1');
  const draft = pg.editor;
  const deleting = fn('studioPgDeleteConfirm')();
  assert.ok(deleting && draft.sending, 'the delete is on its way');
  return { draft, deleting, del: pending('DELETE', '/rules/srule_1') };
}

const saved = (title) => notes.filter(note => note.title === title);

let failed = 0;
async function check(name, fn) {
  try { await fn(); console.log(`ok   ${name}`); }
  catch (error) { failed++; console.log(`FAIL ${name}\n     ${process.env.BUGHUNT_STACK ? error.stack : error.message}`); }
}

(async () => {
  for (const screenMode of ['classic', 'v2']) {
    await check(`#88 (${screenMode}) a save that fails after the owner opened the same rule again through another rule is reported`, async () => {
      loadedRules(screenMode);
      const { draft, saving, patch } = renameAndSave();
      const reopened = reopenFirstRuleThroughAnother(draft);
      patch.reject({ studio: { code: 'SERVER_ERROR', text: 'The server could not save it.' } });
      assert.equal(await saving, null);
      const told = saved('The rule was not saved');
      assert.equal(told.length, 1, 'the refusal must not be left unseen: the editor on screen is a new draft that knows nothing of it');
      assert.equal(told[0].kind, 'error');
      assert.equal(told[0].text, 'The server could not save it.');
      assert.equal(pg.editor, reopened, 'the editor on screen stays as it is');
      assert.ok(!html.includes('data-testid="studio-pg-rule-error"'), 'the new draft carries no error of another draft');
    });

    await check(`#88 (${screenMode}) a save that goes through while the owner types in the reopened rule keeps that editor and the typing`, async () => {
      loadedRules(screenMode);
      const { draft, saving, patch } = renameAndSave();
      const reopened = reopenFirstRuleThroughAnother(draft);
      fn('studioPgRuleSet')('publicReply', 'Typed in the new draft');
      patch.resolve({ ...RAW_RULES[0], name: 'Price list' });
      await saving;
      assert.equal(saved('Rule saved').length, 1, 'the save is still said');
      assert.equal(saved('Rule saved')[0].text, 'Price list');
      assert.deepEqual(where(), { section: 'rules', id: 'srule_1' }, 'the owner must not be sent to the list from a draft that is not the saved one');
      assert.equal(pg.editor, reopened, 'the new draft must not be dropped');
      assert.equal(pg.editor.publicReply, 'Typed in the new draft', 'what the owner typed stays');
      assert.equal(fn('studioPgRule')('srule_1').name, 'Price list', 'the list holds the saved rule');
    });

    await check(`#88 (${screenMode}) a save that goes through while the reopened rule is untouched leaves the owner there, on the saved rule`, async () => {
      loadedRules(screenMode);
      const { draft, saving, patch } = renameAndSave();
      reopenFirstRuleThroughAnother(draft);
      patch.resolve({ ...RAW_RULES[0], name: 'Price list' });
      await saving;
      assert.deepEqual(where(), { section: 'rules', id: 'srule_1' });
      assert.equal(pg.editor && pg.editor.name, 'Price list', 'the untouched draft follows the saved rule');
      assert.ok(html.includes('value="Price list"'), 'the editor shows the saved name');
    });

    await check(`#88 (${screenMode}) unchanged: a save that goes through with its own editor on screen goes back to the list`, async () => {
      loadedRules(screenMode);
      const { saving, patch } = renameAndSave();
      patch.resolve({ ...RAW_RULES[0], name: 'Price list' });
      await saving;
      assert.deepEqual(where(), { section: 'rules', id: '' });
      assert.equal(pg.editor, null);
      assert.equal(saved('Rule saved').length, 1);
    });

    await check(`#88 (${screenMode}) unchanged: a save that fails with its own draft back on screen shows the error there, no notification`, async () => {
      loadedRules(screenMode);
      const { draft, saving, patch } = renameAndSave();
      go('rules');
      go('rules', 'srule_1');  // nothing replaced the sending draft: it is the one drawn again
      assert.equal(pg.editor, draft);
      patch.reject({ studio: { code: 'SERVER_ERROR', text: 'The server could not save it.' } });
      await saving;
      assert.equal(saved('The rule was not saved').length, 0);
      assert.ok(html.includes('data-testid="studio-pg-rule-error"') && html.includes('The server could not save it.'), 'the error is in the editor');
      assert.equal(pg.editor.name, 'Price list', 'the typed name is still there to save again');
    });

    await check(`#88 (${screenMode}) unchanged: a save that fails after the owner went back to the list is reported`, async () => {
      loadedRules(screenMode);
      const { saving, patch } = renameAndSave();
      go('rules');
      patch.reject({ studio: { code: 'SERVER_ERROR', text: 'The server could not save it.' } });
      await saving;
      assert.equal(saved('The rule was not saved').length, 1);
    });

    await check(`#88 (${screenMode}) a delete that fails after the owner opened the same rule again through another rule is reported`, async () => {
      loadedRules(screenMode);
      const { draft, deleting, del } = confirmDelete();
      const reopened = reopenFirstRuleThroughAnother(draft);
      del.reject({ studio: { code: 'SERVER_ERROR', text: 'The server could not delete it.' } });
      assert.equal(await deleting, null);
      const told = saved('The rule was not deleted');
      assert.equal(told.length, 1, 'the owner must be told the rule still answers comments');
      assert.equal(told[0].kind, 'error');
      assert.equal(told[0].text, 'The server could not delete it.');
      assert.equal(pg.editor, reopened);
    });

    await check(`#88 (${screenMode}) unchanged: a delete that goes through after the owner opened the same rule again leaves that editor for the list`, async () => {
      loadedRules(screenMode);
      const { draft, deleting, del } = confirmDelete();
      reopenFirstRuleThroughAnother(draft);
      del.resolve({ ok: true });
      assert.equal(await deleting, true);
      assert.deepEqual(where(), { section: 'rules', id: '' }, 'the deleted rule\'s editor is not left on screen');
      assert.equal(pg.editor, null);
      assert.equal(fn('studioPgRule')('srule_1'), null);
      assert.equal(saved('Rule deleted').length, 1);
    });

    // The same check for a new rule: its draft is matched by 'new', the address of every new-rule form.
    await check(`#88 (${screenMode}) a new rule's save that fails after the owner opened New rule again through another rule is reported`, async () => {
      loadedRules(screenMode);
      go('rules', 'new');
      const draft = pg.editor;
      fn('studioPgRuleSet')('name', 'Delivery');
      fn('studioPgRuleSet')('publicReply', 'We deliver everywhere');
      fn('studioPgRulePick')('trigger', 'every');
      const saving = fn('studioPgRuleSave')();
      assert.ok(saving && draft.sending, 'the save is on its way');
      const post = pending('POST', '/rules');
      go('rules');
      go('rules', 'srule_2');
      go('rules');
      go('rules', 'new');
      const reopened = pg.editor;
      assert.ok(reopened && reopened !== draft && reopened.for === 'new', 'New rule opened again in a new draft');
      post.reject({ studio: { code: 'SERVER_ERROR', text: 'The server could not save it.' } });
      assert.equal(await saving, null);
      assert.equal(saved('The rule was not saved').length, 1, 'the refusal must not be left unseen: the form on screen is a new draft');
      assert.equal(pg.editor, reopened, 'the new form on screen stays as it is');
    });
  }

  await check('#88 the refusal after the rule was opened again is said in Arabic for an Arabic user', async () => {
    loadedRules('v2');
    const { draft, saving, patch } = renameAndSave();
    reopenFirstRuleThroughAnother(draft);
    state.language = 'ar';
    try {
      patch.reject({ studio: { code: 'SERVER_ERROR', text: 'تعذّر الحفظ.' } });
      await saving;
      assert.equal(saved('لم تُحفظ القاعدة').length, 1);
    } finally { state.language = 'en'; }
  });

  // #89: the master row while the settings are unknown.
  const rulesScreen = () => {
    reset('v2');
    draw();
    assert.ok(html.includes('data-testid="studio-pg-rules-card"'));
  };
  const masterRow = () => {
    const at = html.indexOf('data-testid="studio-pg-master-row"');
    assert.ok(at > 0, 'the master row is drawn');
    return html.slice(at, html.indexOf('</div>', at));
  };

  await check('#89 while the first settings read is on its way the master row says it is checking, never "Auto-reply is on"', async () => {
    rulesScreen();
    assert.ok(pending('GET', '/settings'));
    const row = masterRow();
    assert.ok(!row.includes('Auto-reply is on') && !row.includes('Your rules run on every new comment.'), `the row claims auto-reply is on: ${row}`);
    assert.ok(!row.includes('aria-checked="true"'), 'no switch says on');
    assert.ok(row.includes('Checking auto-reply…'), row);
  });

  await check('#89 a failed settings read (the rules read worked) says so with Try again, for an owner who paused auto-reply', async () => {
    rulesScreen();
    pending('GET', '/rules').resolve({ rules: RAW_RULES, channels: {} });
    pending('GET', '/pages').resolve({ pages: [] });
    pending('GET', '/settings').reject({ studio: { code: 'SERVER_ERROR', text: 'The service is busy.' } });
    await settle();
    assert.ok(html.includes('data-testid="studio-pg-rules"'), 'the rules are listed');
    const row = masterRow();
    assert.ok(!row.includes('Auto-reply is on') && !row.includes('aria-checked="true"'), `the row claims auto-reply is on: ${row}`);
    assert.ok(row.includes('Could not check auto-reply') && row.includes('The service is busy.'), row);
    assert.ok(row.includes('data-testid="studio-pg-master-retry"') && row.includes('onclick="studioPgRetry()"') && row.includes('Try again'), 'the owner can read the settings again at once');
    assert.ok(!row.includes('data-testid="studio-pg-master"'), 'no switch while the state is unknown');
    // Try again: checking while the read is on its way, then the real state.
    calls = [];
    fn('studioPgRetry')();
    const again = pending('GET', '/settings');
    assert.ok(masterRow().includes('Checking auto-reply…'), 'the tap shows the read on its way');
    again.resolve({ ...SETTINGS, masterEnabled: false });
    await settle();
    const known = masterRow();
    assert.ok(known.includes('Auto-reply is paused') && known.includes('No reply is sent while it is paused.'), known);
    assert.match(known, /aria-checked="false"[^>]*data-testid="studio-pg-master" onclick="studioPgMaster\(\)">/);
  });

  await check('#89 the checking and failed rows are in Arabic for an Arabic user', async () => {
    rulesScreen();
    state.language = 'ar';
    try {
      draw();
      assert.ok(masterRow().includes('نتحقق من الرد التلقائي…'), masterRow());
      pending('GET', '/settings').reject({ studio: { code: 'SERVER_ERROR', text: 'الخدمة مشغولة.' } });
      await settle();
      const row = masterRow();
      assert.ok(row.includes('تعذّر التحقق من الرد التلقائي') && row.includes('الخدمة مشغولة.') && row.includes('أعد المحاولة'), row);
      assert.ok(!row.includes('الرد التلقائي مفعّل'));
    } finally { state.language = 'en'; }
  });

  await check('#89 the error of a failed settings read is escaped in the master row', async () => {
    rulesScreen();
    pending('GET', '/settings').reject({ studio: { code: 'SERVER_ERROR', text: '<img src=x onerror=boom()>' } });
    await settle();
    const row = masterRow();
    assert.ok(!row.includes('<img') && row.includes('&lt;img src=x onerror=boom()&gt;'), row);
  });

  await check('#89 unchanged: known settings draw the state and the switch (on, operable)', async () => {
    rulesScreen();
    pending('GET', '/settings').resolve(SETTINGS);
    await settle();
    const row = masterRow();
    assert.ok(row.includes('Auto-reply is on') && row.includes('Your rules run on every new comment.'), row);
    assert.match(row, /aria-checked="true"[^>]*data-testid="studio-pg-master" onclick="studioPgMaster\(\)">/, 'the switch is on and not disabled');
  });

  await check('#89 unchanged: a failed re-read keeps the known state (the settings were read before)', async () => {
    rulesScreen();
    pending('GET', '/settings').resolve({ ...SETTINGS, masterEnabled: false });
    await settle();
    calls = [];
    fn('studioPgWant')('settings', true);
    pending('GET', '/settings').reject({ studio: { code: 'SERVER_ERROR', text: 'The service is busy.' } });
    await settle();
    const row = masterRow();
    assert.ok(row.includes('Auto-reply is paused') && row.includes('data-testid="studio-pg-master"'), row);
  });

  console.log(failed ? `\n${failed} checks failed` : '\nall checks passed');
  process.exit(failed ? 1 : 0);
})();
