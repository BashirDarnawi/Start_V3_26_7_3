/**
 * Round-5 regression checks for src/systems/ads_studio/15i-studio-health.js (the admin Studio health screen).
 *
 * Drives the REAL src/ functions: the core fragments through scripts/helpers/load-browser-source.js, then the
 * lazy studio.js and studio-staff.js fragments in manifest order. apiJson answers from a script and the page's
 * clock (Date.now) is moved by hand.
 *
 *  #75 The note under "Refresh from Meta" speaks of the press it answers ("Read from Meta just now.",
 *      "Another admin is refreshing", "Meta is paused ... Try again in about N min"), but it stayed on screen
 *      for the rest of the session: five hours later it still said "just now" above a card reading "5 h ago",
 *      and the paused note still said to wait long after the pause was over. It is now worded at each draw
 *      from the press's answer and goes once it no longer holds: a minute after the answer came, or, for a
 *      paused answer, when the pause is over (its minutes counted down meanwhile). The alert-channel test's
 *      429 note ("Try again in about N min", the same flaw, named by the finding's verifier) counts down and
 *      goes once its wait is over the same way.
 *
 * Run: node scripts/bughunt/r5-15i_studio_health.test.js
 */
'use strict';
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const loadBrowserSource = require('../helpers/load-browser-source.js');

const ROOT = path.resolve(__dirname, '../..');
const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'src/manifest.json'), 'utf8'));

const { sandbox, state, run } = loadBrowserSource();
// The health screen ships in the staff bundle, which loads on top of the studio bundle.
for (const bundle of ['studio.js', 'studio-staff.js']) {
  for (const file of manifest.lazy[bundle]) run(fs.readFileSync(path.join(ROOT, 'src', file), 'utf8'));
}
// escapeHtml (02-security.js) escapes through a <div>, which the bare test document does not have.
run('Security').escapeHtml = value => (value === null || value === undefined ? '' : String(value)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;'));
sandbox.isServerModeEnabled = () => true;
sandbox.isCurrentUserAdmin = () => true;
sandbox.render = () => {};
state.serverMode = true;
state.language = 'en';
state.currentUser = { id: 'admin', role: 'Admin', permissions: {} };
state.users = [state.currentUser];
state.currentView = 'ads-studio';
state.adCampaignRequests = [];

// The page's clock, moved by hand (only Date.now: the health screen reads no other clock).
let now = Date.UTC(2026, 11, 11, 7, 0, 0);  // 09:00 in Tripoli
run('Date').now = () => now;
const later = ms => { now += ms; };
const MIN = 60000;
const HOUR = 60 * MIN;

// The server: queued answers first (each used once), then a default for the four reads of a regular load.
const FACTS = '/api/studio/admin/facts';
const REFRESH = '/api/studio/admin/facts?refresh=1';
const ALERT = '/api/studio/admin/alert-channel/test';
let budgetAgeSeconds = 60;  // the stored minimum-budget reading's age, as the server reports it
const report = (meta = {}) => ({ windowDays: 30, meta,
  facts: { f: { checked: true, ageSeconds: budgetAgeSeconds, stale: false, accounts: [] }, i: {} } });
const defaults = {
  [FACTS]: () => report({ configured: true }),
  '/api/meta-ads/token-health': () => ({}),
  '/api/social-studio/pages': () => ({ pages: [] }),
  '/api/studio/admin/diagnostics': () => ({})
};
const queued = Object.create(null);
sandbox.apiJson = url => {
  const key = String(url);
  const next = (queued[key] || []).shift();
  if (next) return next();
  if (defaults[key]) return Promise.resolve(JSON.parse(JSON.stringify(defaults[key]())));
  return Promise.reject(new Error(`unexpected request ${key}`));
};
const answer = (url, value) => { (queued[url] = queued[url] || []).push(() => Promise.resolve(JSON.parse(JSON.stringify(value)))); };
const refuse = (url, error) => { (queued[url] = queued[url] || []).push(() => Promise.reject(error)); };
const httpError = (status, extra = {}) => Object.assign(new Error(`HTTP ${status}`), { status }, extra);
const settle = async () => { for (let i = 0; i < 10; i++) await new Promise(resolve => setImmediate(resolve)); };

function draw(language = 'en') {
  const before = state.language;
  state.language = language;
  try { return String(run('renderStudioHealthSection()')); } finally { state.language = before; }
}

// The note under the Refresh from Meta button: the only status line between that button and the alert-channel box.
function refreshNote(html) {
  const from = html.indexOf('onclick="studioHealthRefreshFacts()"');
  const to = html.indexOf('data-testid="studio-health-alert-channel"');
  assert.ok(from > 0 && to > from, 'the Refresh from Meta button and the alert-channel box are drawn');
  const match = html.slice(from, to).match(/<p class="mt-2 rounded-xl [^"]*" role="status"[^>]*>([\s\S]*?)<\/p>/);
  return match ? match[1] : '';
}

function alertNote(html) {
  const match = html.match(/data-testid="studio-health-alert-result"[^>]*>([\s\S]*?)<\/p>/);
  return match ? match[1] : '';
}

// The age line of the "Meta minimum daily budget" card (worded at each draw from the server's ageSeconds).
function budgetAge(html) {
  const at = html.indexOf('Meta minimum daily budget</h4>');
  assert.ok(at > 0, 'the minimum daily budget card is drawn');
  const match = html.slice(at).match(/<p class="text-\[11px\] text-slate-500">([^<]*)<\/p>/);
  return match ? match[1] : '';
}

// A fresh screen: no note, the first load done (it reads the facts, the token, the pages and the diagnostics).
async function fresh() {
  await settle();
  run('resetStudioHealthState()');
  budgetAgeSeconds = 60;
  for (const key of Object.keys(queued)) delete queued[key];
  draw();
  await settle();
  assert.ok(run('_studioHealth.loadedAt') > 0, 'the first load finished');
}

async function press(reply) {
  reply();
  run('studioHealthRefreshFacts()');
  await settle();
  assert.equal(run('_studioHealth.refreshing'), false, 'the press finished');
}

let failed = 0;
async function check(name, fn) {
  try { await fn(); console.log(`ok   ${name}`); }
  catch (error) { failed++; console.log(`FAIL ${name}\n     ${error.message}`); }
}

(async () => {
  await check('#75 "Read from Meta just now." shows after the press and still half a minute later (unchanged)', async () => {
    await fresh();
    await press(() => answer(REFRESH, report({ configured: true, refreshed: true, valuesRead: 3 })));
    assert.equal(refreshNote(draw()), 'Read from Meta just now.');
    later(30 * 1000);
    assert.equal(refreshNote(draw()), 'Read from Meta just now.');
  });

  await check('#75 the finding\'s steps: Refresh at 09:00, back at 14:00 — the card reads "5 h ago" and "just now" is gone', async () => {
    await fresh();
    await press(() => answer(REFRESH, report({ configured: true, refreshed: true, valuesRead: 3 })));
    draw();
    await settle();  // the load that follows the press
    later(5 * HOUR);
    budgetAgeSeconds = 5 * 3600;
    draw();
    await settle();  // the regular reload when the admin comes back
    const html = draw();
    assert.equal(budgetAge(html), '5 h ago', 'the regular reload ran');
    assert.equal(refreshNote(html), '', `a note worded for 09:00 is still drawn at 14:00: ${refreshNote(html)}`);
  });

  await check('#75 the "just now" notes go a minute after the answer (the amber one with kept rows too)', async () => {
    await fresh();
    await press(() => answer(REFRESH, report({ configured: true, refreshed: true, valuesRead: 3 })));
    later(61 * 1000);
    assert.equal(refreshNote(draw()), '');
    const kept = report({ configured: true, refreshed: true, valuesRead: 1 });
    kept.facts.f.accounts = [{ account: 'act_1', currency: 'USD', minDailyBudget: 100, readAt: '2026-12-10T07:00:00Z', errorCode: 'timeout', kept: true }];
    await press(() => answer(REFRESH, kept));
    assert.ok(refreshNote(draw()).startsWith('Read from Meta just now. 1 rows could not be read again'), 'the amber note shows first');
    later(61 * 1000);
    assert.equal(refreshNote(draw()), '');
  });

  await check('#75 a paused answer counts its minutes down at each draw and goes when the pause is over', async () => {
    await fresh();
    await press(() => answer(REFRESH, report({ configured: true, refreshed: false, paused: true, retryAfterSeconds: 720 })));
    assert.equal(refreshNote(draw()), 'Meta is paused; showing the last reading. Try again in about 12 min.');
    later(6 * MIN);
    assert.equal(refreshNote(draw()), 'Meta is paused; showing the last reading. Try again in about 6 min.');
    assert.equal(refreshNote(draw('ar')), 'ميتا متوقفة مؤقتاً؛ تظهر آخر قراءة. أعد المحاولة بعد نحو 6 دقيقة.');
    later(5 * MIN + 30 * 1000);
    assert.equal(refreshNote(draw()), 'Meta is paused; showing the last reading. Try again in about 1 min.');
    later(30 * 1000);
    assert.equal(refreshNote(draw()), '', 'the pause is over: the next press reads Meta, so no wait is named');
    later(3 * HOUR);
    assert.equal(refreshNote(draw()), '');
  });

  await check('#75 "Another admin is refreshing" and "Nothing new was read" go a minute after the answer', async () => {
    await fresh();
    await press(() => answer(REFRESH, report({ configured: true, refreshed: false, busy: true })));
    assert.equal(refreshNote(draw()), 'Another admin is refreshing. The saved reading is shown.');
    later(61 * 1000);
    assert.equal(refreshNote(draw()), '');
    await press(() => answer(REFRESH, report({ configured: true, refreshed: false })));
    assert.ok(refreshNote(draw()).startsWith('Nothing new was read from Meta.'));
    later(2 * HOUR);
    assert.equal(refreshNote(draw()), '');
  });

  await check('#75 a refused press ("Too many tries…") goes a minute after the answer', async () => {
    await fresh();
    await press(() => refuse(REFRESH, httpError(429, { retryAfter: 600 })));
    assert.equal(refreshNote(draw()), 'Too many tries. Wait a few minutes and try again.');
    later(61 * 1000);
    assert.equal(refreshNote(draw()), '');
  });

  await check('#75 (same flaw) the alert-channel 429 wait counts down and goes once the wait is over', async () => {
    await fresh();
    refuse(ALERT, httpError(429, { retryAfter: 540 }));
    run('studioHealthTestAlertChannel()');
    await settle();
    // The stored answer keeps its words and tone (scripts/test-mobile-ui.js reads them right after the press).
    const stored = run(`_studioHealth.results[${JSON.stringify('alert')}]`);
    assert.equal(stored.tone, 'amber');
    assert.equal(stored.text, 'One test alert every 10 minutes for the whole team. Try again in about 9 min.');
    assert.equal(alertNote(draw()), 'One test alert every 10 minutes for the whole team. Try again in about 9 min.');
    later(4 * MIN);
    assert.equal(alertNote(draw()), 'One test alert every 10 minutes for the whole team. Try again in about 5 min.');
    assert.equal(alertNote(draw('ar')), 'تنبيه تجريبي واحد كل 10 دقائق للفريق كله. أعد المحاولة بعد نحو 5 دقيقة.');
    later(5 * MIN);
    assert.equal(alertNote(draw()), '', 'the wait is over: the next press is free');
  });

  await check('an alert-channel answer that names no wait stays as the last result (unchanged)', async () => {
    await fresh();
    answer(ALERT, { sent: true, configured: true });
    run('studioHealthTestAlertChannel()');
    await settle();
    later(5 * HOUR);
    assert.ok(alertNote(draw()).startsWith('The test alert was sent.'));
  });

  if (failed) { console.log(`\n${failed} check(s) failed`); process.exit(1); }
  console.log('\nall checks passed');
})();
