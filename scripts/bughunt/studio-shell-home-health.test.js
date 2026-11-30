#!/usr/bin/env node
/**
 * Bug hunt, November 2026, group w13-studio-shell-home-health: the Studio v2 shell, Home and the admin
 * Studio health card.
 *
 * - src-studio-80#1: Account -> "Classic view" -> "New studio" left a second Home entry in the history
 *   (the classic address fix rewrote Account's entry, unmarked, and the v2 draw marked it Home again), so
 *   the first "Leave the studio" / browser Back press on Home did nothing.
 * - src-studio-80#2: the same user signing in again in the same page skipped the "Opening the studio…"
 *   wait (waitFor still held their id) and the classic studio flashed until /me answered.
 * - src-studio-81#1 / server-core-24#2: the allowlist "What to do" named ALBAYAN_STUDIO_AD_ACCOUNT_IDS,
 *   which the server never reads (fact (d) reads ALBAYAN_META_AD_ACCOUNT_IDS or the Meta Sync selection).
 * - src-studio-81#2: Getting started offered "Activate your plan" + Activate during the start-up load.
 * - src-studio-81#3: a failed /api/social-studio/pages read was drawn as "No linked pages yet.".
 *
 * Loads the authoritative src/ files (scripts/helpers/load-browser-source.js, then the lazy studio.js and
 * studio-staff.js files in manifest order). Run: node scripts/bughunt/studio-shell-home-health.test.js
 */
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const loadBrowserSource = require('../helpers/load-browser-source.js');

const ROOT = path.join(__dirname, '..', '..');
const read = file => fs.readFileSync(path.join(ROOT, file), 'utf8');
const manifest = JSON.parse(read('src/manifest.json'));

let failed = 0;
async function check(name, fn) {
  try {
    await fn();
    console.log(`  PASS  ${name}`);
  } catch (error) {
    failed += 1;
    console.log(`  FAIL  ${name}\n        ${error && error.message ? error.message : error}`);
  }
}
function assert(condition, message) {
  if (!condition) throw new Error(message);
}
const settle = async () => { for (let i = 0; i < 5; i += 1) await new Promise(resolve => setImmediate(resolve)); };

// A browser history the page moves through: entries, Back/Forward with popstate (capture listeners
// first, as the browser does), and the address bar it shows.
function fakeBrowser(sandbox) {
  const loc = sandbox.window.location;
  const listeners = [];
  const hist = {
    entries: [], index: 0,
    get length() { return this.entries.length; },
    get state() { return this.entries[this.index] ? this.entries[this.index].state : null; },
    show() { const u = new URL(this.entries[this.index].url, 'http://localhost'); loc.pathname = u.pathname; loc.search = u.search; loc.href = u.href; },
    reset(url, entryState = null) { this.entries = [{ url, state: entryState }]; this.index = 0; this.show(); },
    pushState(value, _title, url) { this.entries.splice(this.index + 1); this.entries.push({ url: String(url), state: JSON.parse(JSON.stringify(value)) }); this.index += 1; this.show(); },
    replaceState(value, _title, url) { this.entries[this.index] = { url: String(url || this.entries[this.index].url), state: JSON.parse(JSON.stringify(value)) }; this.show(); },
    go(delta) {
      const next = this.index + delta;
      if (!delta || next < 0 || next >= this.entries.length) return;
      this.index = next;
      this.show();
      const ordered = listeners.filter(l => l.capture).concat(listeners.filter(l => !l.capture));
      for (const { fn } of ordered) fn({ state: this.state });
    },
    back() { this.go(-1); }
  };
  sandbox.window.history = hist;
  sandbox.history = hist;
  sandbox.window.addEventListener = (type, fn, capture) => { if (type === 'popstate') listeners.push({ fn, capture: !!capture }); };
  sandbox.window.removeEventListener = (type, fn) => { const at = listeners.findIndex(l => l.fn === fn); if (at >= 0) listeners.splice(at, 1); };
  return { hist, listeners };
}

// The main app (not the /studio site) with the lazy studio bundles, server mode, a scripted apiJson and
// timers the test runs by hand.
function studioApp({ staff = false } = {}) {
  const f = loadBrowserSource();
  const { sandbox, state, run } = f;
  sandbox.URLSearchParams = URLSearchParams;
  const browser = fakeBrowser(sandbox);
  browser.hist.reset('/smart-systems', { view: 'smart-systems' });
  for (const bundle of staff ? ['studio.js', 'studio-staff.js'] : ['studio.js']) {
    for (const file of manifest.lazy[bundle]) run(read(path.join('src', file)));
  }
  run('Security').escapeHtml = value => (value === null || value === undefined ? '' : String(value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;'));
  sandbox.isServerModeEnabled = () => true;
  sandbox.refreshAdsStudioLimits = () => {};
  const timers = [];
  sandbox.setTimeout = (fn, ms) => { timers.push({ fn, ms: Number(ms) || 0 }); return timers.length; };
  sandbox.clearTimeout = () => {};
  const runZeroTimers = () => { const due = timers.filter(t => t.ms === 0); timers.splice(0, timers.length, ...timers.filter(t => t.ms !== 0)); due.forEach(t => t.fn()); };
  const replies = Object.create(null);
  const calls = [];
  sandbox.apiJson = (url, options = {}) => {
    calls.push({ url: String(url), method: String(options.method || 'GET') });
    const next = (replies[url] || []).shift();
    if (!next) return new Promise(() => {});
    return next.error ? Promise.reject(next.error) : Promise.resolve(JSON.parse(JSON.stringify(next.value)));
  };
  const reply = (url, value) => { (replies[url] = replies[url] || []).push({ value }); };
  const fail = (url, error) => { (replies[url] = replies[url] || []).push({ error }); };
  // renderAdsStudioView's first lines: the v2 draw, or the classic screens.
  const screen = { html: '' };
  sandbox.render = () => { screen.html = String(run('renderStudioV2View()') || '<classic>'); };
  // The router's own popstate listener (12-views / 17-init): restore the studio tab, draw.
  sandbox.window.addEventListener('popstate', () => { run('restoreAdsStudioTabFromUrl()'); sandbox.render(); runZeroTimers(); });
  state.serverMode = true;
  state.language = 'en';
  state.adCampaignRequests = [];
  return { ...f, ...browser, screen, reply, fail, calls, timers, runZeroTimers };
}

const where = entry => { const u = new URL(entry.url, 'http://localhost'); return u.pathname + u.search; };
const chainOf = entry => (entry && entry.state && entry.state.studioV2 && entry.state.studioV2.chain) || null;

// ------------------------------------------------------------------ src-studio-80#1

async function classicRoundTrip() {
  await check('src-studio-80#1: Account -> Classic view -> New studio keeps one Home entry; Leave on Home reaches the previous app screen in one press', async () => {
    const app = studioApp();
    const { run, state, hist } = app;
    state.currentUser = { id: 'v2-user', role: 'Employee', permissions: { adCampaignRequests: ['viewOwn', 'add', 'editOwn', 'submitOwn'] } };
    state.users = [state.currentUser];
    app.reply('/api/studio/me', { ui: 'v2', staffDesk: 'classic', isStaff: false, isAdmin: false });
    run('studioLoadMe()');
    await settle();
    // Entering the studio from Smart systems (navigateTo pushes the studio's address).
    state.currentView = 'ads-studio';
    hist.pushState({ view: 'ads-studio', params: { tab: 'dashboard' } }, '', '/ads-studio?tab=dashboard');
    run("_lastRenderedView = 'smart-systems'");
    run('render()');
    run("_lastRenderedView = 'ads-studio'");
    assert(run('_studioV2.shown') === 'customer' && run('_studioV2.fromApp') === true, `expected the v2 customer Home entered from the app, got ${run('_studioV2.shown')}`);
    run("studioV2Open('account')");
    assert(hist.index === 2 && JSON.stringify(chainOf(hist.entries[2])) === '["home|||","account|||"]', `Account entry: ${JSON.stringify(hist.entries)}`);
    run('studioV2ChooseClassic(true)');
    app.runZeroTimers();
    assert(app.screen.html === '<classic>', 'the classic studio should be drawn');
    assert(where(hist.entries[hist.index]) === '/ads-studio?tab=dashboard', `the classic Overview's address: ${hist.entries[hist.index].url}`);
    run('studioV2ChooseClassic(false)');
    app.runZeroTimers();
    assert(run('_studioV2.shown') === 'customer', 'New studio should draw the v2 layout again');
    const homes = hist.entries.filter(entry => JSON.stringify(chainOf(entry)) === '["home|||"]').length;
    assert(homes === 1, `history ${JSON.stringify(hist.entries.map(e => [e.url, chainOf(e)]))} index ${hist.index}: ${homes} Home entries`);
    run('studioV2Leave()');
    app.runZeroTimers();
    assert(where(hist.entries[hist.index]) === '/smart-systems', `one Leave press landed on ${hist.entries[hist.index].url} (index ${hist.index})`);
  });

  await check('src-studio-80#1: the browser Back from Home after the round trip also leaves the studio in one press', async () => {
    const app = studioApp();
    const { run, state, hist } = app;
    state.currentUser = { id: 'v2-user', role: 'Employee', permissions: { adCampaignRequests: ['viewOwn', 'add', 'editOwn', 'submitOwn'] } };
    state.users = [state.currentUser];
    app.reply('/api/studio/me', { ui: 'v2', staffDesk: 'classic', isStaff: false, isAdmin: false });
    run('studioLoadMe()');
    await settle();
    state.currentView = 'ads-studio';
    hist.pushState({ view: 'ads-studio', params: { tab: 'dashboard' } }, '', '/ads-studio?tab=dashboard');
    run("_lastRenderedView = 'smart-systems'; render(); _lastRenderedView = 'ads-studio';");
    run("studioV2Open('account')");
    run('studioV2ChooseClassic(true)');
    app.runZeroTimers();
    run('studioV2ChooseClassic(false)');
    app.runZeroTimers();
    hist.back();
    assert(where(hist.entries[hist.index]) === '/smart-systems', `browser Back landed on ${hist.entries[hist.index].url}`);
  });

  await check('Classic view on a classic tab (the posts handover, ?tab=posts) still keeps its tab and its entry (unchanged)', async () => {
    const app = studioApp();
    const { run, state, hist } = app;
    state.currentUser = { id: 'v2-user', role: 'Employee', permissions: { adCampaignRequests: ['viewOwn', 'add', 'editOwn', 'submitOwn'] } };
    state.users = [state.currentUser];
    app.reply('/api/studio/me', { ui: 'v2', staffDesk: 'classic', isStaff: false, isAdmin: false });
    run('studioLoadMe()');
    await settle();
    state.currentView = 'ads-studio';
    hist.pushState({ view: 'ads-studio', params: { tab: 'dashboard' } }, '', '/ads-studio?tab=dashboard');
    run("_lastRenderedView = 'smart-systems'; render(); _lastRenderedView = 'ads-studio';");
    run("studioV2Open('replies')");
    const at = hist.index;
    run("_adsStudioActiveTab = 'posts'; studioV2ChooseClassic(true)");
    app.runZeroTimers();
    assert(hist.index === at && run('_adsStudioActiveTab') === 'posts', `index ${hist.index} (was ${at}), tab ${run('_adsStudioActiveTab')}`);
  });
}

// ------------------------------------------------------------------ src-studio-80#2

async function reloginWait() {
  await check('src-studio-80#2: the same user signing in again in this page sees "Opening the studio…" while the first /me read is on its way', async () => {
    const app = studioApp();
    const { run, state } = app;
    state.currentUser = { id: 'v2-user', role: 'Employee', permissions: { adCampaignRequests: ['viewOwn', 'add', 'editOwn', 'submitOwn'] } };
    state.users = [state.currentUser];
    state.currentView = 'ads-studio';
    app.hist.reset('/ads-studio?tab=dashboard');
    // First visit: /me on its way, the remembered layout is v2 -> the wait screen.
    run("window.localStorage.setItem('albayan.studio.v2.layout.v2-user', 'customer')");
    const first = String(run('renderStudioV2View()'));
    assert(run('_studioV2.shown') === 'wait' && first.includes('studio-v2-loading'), `first visit drew ${run('_studioV2.shown')}`);
    // Session ends without a reload (handleServerAuthExpired -> resetAdsStudioSessionState), minutes pass.
    run('resetAdsStudioSessionState()');
    const realNow = Date.now;
    run('Date').now = () => realNow() + 10 * 60000;
    try {
      const again = String(run('renderStudioV2View()'));
      assert(run('studioMeLoading()') === true, 'a fresh /me read should be on its way');
      assert(run('_studioV2.shown') === 'wait' && again.includes('studio-v2-loading'), `after the re-login the studio drew ${run('_studioV2.shown')} (waitFor ${run('_studioV2.waitFor')})`);
    } finally {
      run('Date').now = realNow;
    }
  });

  await check('the wait still ends after STUDIO_V2_WAIT_MS within one session (no endless wait)', async () => {
    const app = studioApp();
    const { run, state } = app;
    state.currentUser = { id: 'v2-user', role: 'Employee', permissions: {} };
    state.currentView = 'ads-studio';
    app.hist.reset('/ads-studio?tab=dashboard');
    run("window.localStorage.setItem('albayan.studio.v2.layout.v2-user', 'customer')");
    run('renderStudioV2View()');
    const realNow = Date.now;
    run('Date').now = () => realNow() + 5000;
    try {
      run('renderStudioV2View()');
      assert(run('_studioV2.shown') === 'classic', `after the wait the studio drew ${run('_studioV2.shown')}`);
    } finally {
      run('Date').now = realNow;
    }
  });
}

// ------------------------------------------------------------------ src-studio-81#2

async function startupPlanStep() {
  await check('src-studio-81#2: during the start-up load, Getting started reads "Checking…" for the plan, with no Activate button', async () => {
    const app = studioApp();
    const { run, state } = app;
    run("state.currentUser = { id: 'cust3', role: 'Employee', permissions: { adCampaignRequests: ['viewOwn', 'add', 'editOwn', 'submitOwn'] }, subscriptions: [] }; state.users = [state.currentUser];");
    state.currentView = 'ads-studio';
    state.serviceSubscriptions = [{ id: 'sub_old', userId: 'cust3', serviceId: 'ad_maker', status: 'active', expiresAt: '2026-01-01T00:00:00Z' }];
    const step = () => {
      const html = String(run('renderStudioHomeStart([], null)'));
      const at = html.indexOf('data-testid="studio-start-plan"');
      return at < 0 ? '' : html.slice(at, html.indexOf('</li>', at));
    };
    run('_serverLiveSync.startupLoadPending = true;');
    assert(run('adsStudioStartupLoading()') === true && run('adsStudioCanUse()') === false, 'fixture: loading, lapsed plan in the cache');
    const loading = step();
    assert(loading && !loading.includes('showSubscriptionModal') && loading.includes('Checking…'), `plan step while loading: ${loading.replace(/\s+/g, ' ')}`);
    run('_serverLiveSync.startupLoadPending = false;');
    const settled = step();
    assert(settled.includes("showSubscriptionModal('ad_maker', 'ad_maker')") && settled.includes('>Activate<'), `plan step after the load: ${settled.replace(/\s+/g, ' ')}`);
  });
}

// ------------------------------------------------------------------ src-studio-81#1 / server-core-24#2, src-studio-81#3

function healthApp() {
  const app = studioApp({ staff: true });
  app.sandbox.isCurrentUserAdmin = () => true;
  app.sandbox.studioDeskRedraw = () => {};
  app.state.currentUser = { id: 'admin', role: 'Admin', permissions: {} };
  app.state.users = [app.state.currentUser];
  app.state.currentView = 'ads-studio';
  app.sandbox.render = () => {};
  // The token and diagnostics reads answer (the load waits for all four reads).
  app.others = () => { app.reply('/api/meta-ads/token-health', {}); app.reply('/api/studio/admin/diagnostics', {}); };
  return app;
}

async function healthChecks() {
  await check('src-studio-81#1: the allowlist "What to do" names the setting the server reads (ALBAYAN_META_AD_ACCOUNT_IDS, or Meta Sync), never ALBAYAN_STUDIO_AD_ACCOUNT_IDS', async () => {
    const app = healthApp();
    const { run } = app;
    app.reply('/api/studio/admin/facts', { windowDays: 30, facts: { d: { allowlistConfigured: false } }, meta: {} });
    app.reply('/api/social-studio/pages', { pages: [] });
    app.others();
    run('studioHealthEnsureLoaded()');
    await settle();
    run('_studioHealthSteps.all = true');
    for (const language of ['en', 'ar']) {
      app.state.language = language;
      const page = String(run('renderStudioHealthSection()'));
      const at = page.indexOf('data-testid="studio-health-steps-allowlist"');
      const fold = at < 0 ? '' : page.slice(at, page.indexOf('</details>', at));
      assert(fold, `${language}: no allowlist fold`);
      assert(!fold.includes('ALBAYAN_STUDIO_AD_ACCOUNT_IDS'), `${language}: names a variable nobody reads: ${fold}`);
      assert(fold.includes('ALBAYAN_META_AD_ACCOUNT_IDS'), `${language}: the real setting is not named`);
      assert(language === 'en' ? fold.includes('Meta Sync') : fold.includes('مزامنة ميتا'), `${language}: the Meta Sync selection is not named`);
      assert(fold.includes("studioHealthGoFix('diagnostics')") || fold.includes('data-fix="diagnostics"'), `${language}: the Diagnostics pointer is gone`);
      assert(!fold.includes('PLAN 12.2') && !fold.includes('الخطة 12.2'), `${language}: still cites a PLAN section`);
    }
    assert(!read('src/systems/ads_studio/15i-studio-health.js').includes('ALBAYAN_STUDIO_AD_ACCOUNT_IDS'), 'the source still names ALBAYAN_STUDIO_AD_ACCOUNT_IDS');
  });

  await check('src-studio-81#3: a failed linked-pages read shows the error and the retry, not "No linked pages yet."', async () => {
    const app = healthApp();
    const { run } = app;
    app.reply('/api/studio/admin/facts', { windowDays: 30, facts: { i: { linkedPages: 3 } }, meta: {} });
    app.fail('/api/social-studio/pages', Object.assign(new Error('Service unavailable'), { status: 503 }));
    app.others();
    run('studioHealthEnsureLoaded()');
    await settle();
    for (const language of ['en', 'ar']) {
      app.state.language = language;
      const page = String(run('renderStudioHealthSection()'));
      const tail = page.slice(page.indexOf('id="studio-health-pages"'));
      assert(!tail.includes('No linked pages yet.') && !tail.includes('لا توجد صفحات مربوطة بعد.'), `${language}: the failed read reads as no pages`);
      assert(language === 'en'
        ? tail.includes('The linked pages could not be read') && tail.includes('The check did not finish. Try again.')
        : tail.includes('تعذّرت قراءة الصفحات المربوطة'), `${language}: no error shown: ${tail.slice(0, 1200)}`);
    }
    // A later good read clears the error; a good empty answer still says "No linked pages yet.".
    app.reply('/api/studio/admin/facts', { windowDays: 30, facts: {}, meta: {} });
    app.reply('/api/social-studio/pages', { pages: [] });
    app.others();
    run('studioHealthEnsureLoaded(true)');
    await settle();
    app.state.language = 'en';
    const empty = String(run('renderStudioHealthSection()'));
    assert(empty.includes('No linked pages yet.') && !empty.includes('The linked pages could not be read'), 'a good empty answer should read "No linked pages yet."');
  });

  await check('a failed pages read after a good one keeps the last good list (unchanged)', async () => {
    const app = healthApp();
    const { run } = app;
    app.reply('/api/studio/admin/facts', { windowDays: 30, facts: {}, meta: {} });
    app.reply('/api/social-studio/pages', { pages: [{ id: 'pg_1', name: 'Shop page', platform: 'facebook' }] });
    app.others();
    run('studioHealthEnsureLoaded()');
    await settle();
    app.reply('/api/studio/admin/facts', { windowDays: 30, facts: {}, meta: {} });
    app.fail('/api/social-studio/pages', Object.assign(new Error('down'), { status: 503 }));
    app.others();
    run('studioHealthEnsureLoaded(true)');
    await settle();
    const page = String(run('renderStudioHealthSection()'));
    assert(page.includes('Shop page') && !page.includes('No linked pages yet.'), 'the last good list should stay');
  });
}

async function main() {
  console.log('Bug hunt w13: Studio shell, Home and health');
  await classicRoundTrip();
  await reloginWait();
  await startupPlanStep();
  await healthChecks();
  if (failed) {
    console.log(`\n${failed} check(s) failed`);
    process.exit(1);
  }
  console.log('\nAll checks passed');
}

main().catch(error => { console.error(error); process.exit(1); });
