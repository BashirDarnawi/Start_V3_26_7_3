/**
 * Round-4 regression checks for src/systems/ads_studio/15o-studio-pages.js.
 *
 * Drives the REAL src/ functions (the Reply log card of the Ads Studio pages screen).
 *
 *  #1 A read of the log that fails after the owner chose another filter is not
 *     the new filter's failure: the new filter is read at once instead of showing
 *     "could not be loaded" and waiting 30 s.
 *  #2 A read that fails with the log already on screen (Show older, Refresh) says
 *     so under the list instead of redrawing the same rows in silence.
 *
 * Run: node scripts/bughunt/r4-15o_studio_pages.test.js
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
sandbox.isServerModeEnabled = () => true;
sandbox.URLSearchParams = URLSearchParams;
// The sandbox has no DOM, and the app's escapeHtml leans on one: the same escaping in plain code.
run('Security').escapeHtml = value => String(value === null || value === undefined ? '' : value)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
sandbox.studioMeUserId = () => 'u1';
let html = '';
// The real redraw ends in a draw of the card; that draw is what starts the next read.
sandbox.studioPgRedraw = () => { html = run('renderStudioPgLog')(); };

let calls = [];
sandbox.studioApi = url => {
  const call = { url: String(url) };
  call.promise = new Promise((resolve, reject) => { call.resolve = resolve; call.reject = reject; });
  calls.push(call);
  return call.promise;
};
const settle = () => new Promise(resolve => setTimeout(resolve, 0));
const row = id => ({ id, at: '2026-12-01T10:00:00Z', platform: 'fb', pageName: 'Shop', ruleName: 'Price', actions: [], skipped: [], outcome: 'sent' });
const answer = (ids, nextBefore = null) => ({ rows: ids.map(row), nextBefore, counters: { total: ids.length }, windowDays: 30 });

function fresh() {
  calls = [];
  html = '';
  pg.log = null;
  pg.logFilter = '';
  state.language = 'en';
}

// The log on screen with one page read and a next page to ask for.
async function loadedLog() {
  fresh();
  run('renderStudioPgLog')();
  assert.equal(calls.length, 1, 'the first draw reads the log');
  calls[0].resolve(answer(['a1', 'a2'], '1764583200:a2'));
  await settle();
  assert.ok(pg.log.loadedAt, 'the log is loaded');
  assert.equal(pg.log.rows.length, 2);
  assert.ok(!html.includes('studio-pg-log-stale'), 'no note while all is well');
}

let failed = 0;
async function check(name, fn) {
  try { await fn(); console.log(`ok   ${name}`); }
  catch (error) { failed++; console.log(`FAIL ${name}\n     ${error.message}`); }
}

(async () => {
  await check('#1 a failed read of the previous filter does not fail the newly chosen filter', async () => {
    fresh();
    run('renderStudioPgLog')();
    assert.equal(calls.length, 1);
    assert.ok(!calls[0].url.includes('status='), 'the first read is for "All"');
    run('studioPgLogFilter')('failed');
    assert.equal(pg.logFilter, 'failed');
    assert.equal(calls.length, 1, 'the read for "All" is still on its way');
    calls[0].reject({ studio: { code: 'RATE_LIMITED', text: 'Too many requests.' } });
    await settle();
    assert.equal(pg.log.error, null, 'the old filter\'s failure is not the new filter\'s');
    assert.equal(pg.log.failedAt, 0, 'the new filter must not wait out the retry pause');
    assert.equal(calls.length, 2, 'the chosen filter is read at once');
    assert.ok(calls[1].url.includes('status=failed'));
    assert.ok(html.includes('studio-pg-loading'), 'the card shows the read, not a problem');
    calls[1].resolve(answer(['f1']));
    await settle();
    assert.equal(pg.log.rows.length, 1);
    assert.equal(pg.log.rows[0].id, 'f1');
  });

  await check('#1 a failed read of the filter still chosen is still reported', async () => {
    fresh();
    run('renderStudioPgLog')();
    calls[0].reject({ studio: { code: 'OFFLINE', text: 'No connection.' } });
    await settle();
    assert.ok(pg.log.failedAt, 'the failure is kept');
    assert.equal(pg.log.error.text, 'No connection.');
    assert.equal(calls.length, 1, 'no new read inside the retry pause');
    assert.ok(html.includes('No connection.'));
  });

  await check('#2 a failed "Show older" on a loaded log says the log could not be updated', async () => {
    await loadedLog();
    run('studioPgLogMore')();
    assert.equal(calls.length, 2);
    assert.ok(calls[1].url.includes('before='), 'the next page is asked for');
    assert.ok(!html.includes('studio-pg-log-stale'), 'no note while the read is on its way');
    calls[1].reject({ studio: { code: 'OFFLINE', text: 'No connection.' } });
    await settle();
    assert.equal(pg.log.rows.length, 2, 'the rows read before stay');
    assert.ok(html.includes('data-testid="studio-pg-log"'), 'the list is still drawn');
    assert.ok(html.includes('data-testid="studio-pg-log-stale"'), 'the owner must be told the tap failed');
    assert.ok(html.includes('The log could not be updated just now'));
    assert.ok(html.includes('data-testid="studio-pg-log-more"'), '"Show older" is offered again');
  });

  await check('#2 a failed Refresh on a loaded log says so, in Arabic for an Arabic user', async () => {
    await loadedLog();
    state.language = 'ar';
    try {
      run('studioPgWantLog')(true);
      assert.equal(calls.length, 2);
      calls[1].reject({ studio: { code: 'RATE_LIMITED', text: 'x' } });
      await settle();
      assert.ok(html.includes('data-testid="studio-pg-log-stale"'));
      assert.ok(html.includes('تعذّر تحديث السجل الآن'));
    } finally { state.language = 'en'; }
  });

  await check('#2 the note goes once a later read works', async () => {
    await loadedLog();
    run('studioPgLogMore')();
    calls[1].reject({ studio: { code: 'OFFLINE', text: 'No connection.' } });
    await settle();
    assert.ok(html.includes('studio-pg-log-stale'));
    run('studioPgLogMore')();
    assert.equal(calls.length, 3);
    calls[2].resolve(answer(['a3']));
    await settle();
    assert.equal(pg.log.rows.length, 3);
    assert.ok(!html.includes('studio-pg-log-stale'));
  });

  console.log(failed ? `\n${failed} checks failed` : '\nall checks passed');
  process.exit(failed ? 1 : 0);
})();
