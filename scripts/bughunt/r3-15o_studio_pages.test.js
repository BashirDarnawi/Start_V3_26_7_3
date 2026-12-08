/**
 * Round-3 regression checks for src/systems/ads_studio/15o-studio-pages.js.
 *
 * Drives the REAL src/ functions (the reply-rule editor of the Ads Studio).
 *
 *  #1 A rule delete that fails after the owner left the editor is reported
 *     with a notification (as a failed save already is). While the editor is
 *     still on screen the error is drawn there, so no notification is added.
 *
 * Run: node scripts/bughunt/r3-15o_studio_pages.test.js
 */
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const loadBrowserSource = require('../helpers/load-browser-source.js');

const { run, sandbox, state } = loadBrowserSource();
// The Ads Studio and its pages screen are lazy bundles: load their src/ fragments on top of the core ones.
const root = path.resolve(__dirname, '../..');
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'src/manifest.json'), 'utf8'));
for (const file of [...manifest.lazy['studio.js'], ...manifest.lazy['studio-pages.js']]) run(fs.readFileSync(path.join(root, 'src', file), 'utf8'));

const pg = run('_studioPg');
const notes = [];
sandbox.showNotification = (title, text, kind) => notes.push({ title, text, kind });
sandbox.isServerModeEnabled = () => true;
sandbox.studioPgInV2 = () => false;       // the classic tab: the screen is _studioPg.classic
sandbox.studioPgRedraw = () => {};
sandbox.studioPgCloseSheet = () => {};

// Starts a confirmed delete of rule r1 from its editor; `leave` runs while the DELETE is in flight.
async function failedDelete(leave) {
  notes.length = 0;
  pg.busy.clear();
  state.currentView = 'ads-studio';
  run("_adsStudioActiveTab = 'replies'");
  pg.classic = { section: 'rules', id: 'r1' };
  const draft = pg.editor = { id: 'r1', for: 'r1', name: 'Price', sending: false, error: '' };
  let fail;
  sandbox.studioApi = (url, options) => {
    assert.equal(options.method, 'DELETE');
    return new Promise((_, reject) => { fail = reject; });
  };
  const done = run('studioPgDeleteConfirm')();
  assert.ok(done && draft.sending, 'the delete must be on its way');
  leave();
  fail({ studio: { text: 'No connection.' } });
  assert.equal(await done, null);
  return draft;
}

let failed = 0;
async function check(name, fn) {
  try { await fn(); console.log(`ok   ${name}`); }
  catch (error) { failed++; console.log(`FAIL ${name}\n     ${error.message}`); }
}

(async () => {
  await check('#1 a delete that fails after the owner went back to the rule list is reported', async () => {
    const draft = await failedDelete(() => { pg.classic = { section: 'rules', id: '' }; });
    assert.equal(draft.sending, false);
    assert.equal(notes.length, 1, 'the owner must be told the rule is still there');
    assert.equal(notes[0].kind, 'error');
    assert.equal(notes[0].title, 'The rule was not deleted');
    assert.equal(notes[0].text, 'No connection.');
  });

  await check('#1 a delete that fails after the owner left the Ads Studio is reported', async () => {
    await failedDelete(() => { state.currentView = 'dashboard'; });
    assert.equal(notes.length, 1);
    assert.equal(notes[0].kind, 'error');
  });

  await check('#1 the notification is in Arabic for an Arabic user', async () => {
    state.language = 'ar';
    try {
      await failedDelete(() => { pg.classic = { section: 'pages', id: '' }; });
      assert.equal(notes[0].title, 'لم تُحذف القاعدة');
    } finally { state.language = 'en'; }
  });

  await check('#1 a delete that fails with the editor still on screen shows the error there, no notification', async () => {
    const draft = await failedDelete(() => {});
    assert.equal(draft.error, 'No connection.');
    assert.equal(notes.length, 0);
  });

  console.log(failed ? `\n${failed} checks failed` : '\nall checks passed');
  process.exit(failed ? 1 : 0);
})();
