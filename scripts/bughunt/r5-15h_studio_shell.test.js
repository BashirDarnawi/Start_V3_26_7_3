#!/usr/bin/env node
/**
 * Round-5 regression checks for src/systems/ads_studio/15h-studio-shell.js (the Studio v2 shell).
 *
 *  #74 "Classic view" in the Team desk's More drew the classic review on More's own history entry, one
 *      above the Requests entry. Every desk address is ?tab=review, so the first browser (or Android)
 *      Back press landed on Requests with the same classic review on screen: a dead press. The classic
 *      review now takes the Requests entry (one Back leaves the studio), and "New studio" still brings
 *      the desk back on More (tests/e2e/studio-v2-frame.spec.js pins that). It stays the classic review when
 *      the Requests entry kept another ?tab= (?tab=dashboard after a new sign-in), and the remembered More
 *      ends with the session (a sign-in at a desk link opens that link). The posts handover had the
 *      same dead press when the Home entry under it read ?tab=home (a studio opened at a deep link) or
 *      carried no ?tab= (a first open): a Back onto the v2 Home now shows the classic Overview.
 *
 * Loads the authoritative src/ files (scripts/helpers/load-browser-source.js, then the lazy studio.js,
 * studio-staff.js and studio-pages.js fragments in manifest order) and drives them through a fake browser
 * history with popstate, as scripts/bughunt/studio-shell-home-health.test.js does.
 * Run: node scripts/bughunt/r5-15h_studio_shell.test.js
 */
'use strict';
const fs = require('fs');
const path = require('path');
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
function studioApp({ staff = false, pages = false } = {}) {
  const f = loadBrowserSource();
  const { sandbox, state, run } = f;
  sandbox.URLSearchParams = URLSearchParams;
  const browser = fakeBrowser(sandbox);
  browser.hist.reset('/smart-systems', { view: 'smart-systems' });
  const bundles = ['studio.js'].concat(staff ? ['studio-staff.js'] : [], pages ? ['studio-pages.js'] : []);
  for (const bundle of bundles) {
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
  sandbox.apiJson = url => {
    const next = (replies[url] || []).shift();
    if (!next) return new Promise(() => {});
    return Promise.resolve(JSON.parse(JSON.stringify(next.value)));
  };
  const reply = (url, value) => { (replies[url] = replies[url] || []).push({ value }); };
  // renderAdsStudioView's first lines: the v2 draw, or the classic screens (named by their tab, so a
  // draw that shows the same classic screen again reads the same).
  const screen = { html: '', draws: 0 };
  sandbox.render = () => {
    screen.draws += 1;
    screen.html = String(run('renderStudioV2View()') || `<classic:${run('_adsStudioActiveTab')}>`);
  };
  // The router's own popstate listener (11-routing setupUrlRouting): restore the studio tab, draw.
  sandbox.window.addEventListener('popstate', () => { run('restoreAdsStudioTabFromUrl()'); sandbox.render(); runZeroTimers(); });
  state.serverMode = true;
  state.language = 'en';
  state.adCampaignRequests = [];
  return { ...f, ...browser, screen, reply, timers, runZeroTimers };
}

const where = entry => { const u = new URL(entry.url, 'http://localhost'); return u.pathname + u.search; };
const chainOf = entry => (entry && entry.state && entry.state.studioV2 && entry.state.studioV2.chain) || null;
const dump = hist => JSON.stringify(hist.entries.map(e => [where(e), chainOf(e)])) + ` index ${hist.index}`;

// An admin with the Team desk on, entering the studio from Smart Systems (navigateTo pushes the studio's
// address: /ads-studio?tab=review once studio.js is loaded; ?tab=dashboard after a new sign-in in this page).
async function deskApp(open = '/ads-studio?tab=review') {
  const app = studioApp({ staff: true });
  const { run, state, hist } = app;
  state.currentUser = { id: 'admin', role: 'Admin', permissions: {} };
  state.users = [state.currentUser];
  app.reply('/api/studio/me', { ui: 'classic', staffDesk: 'v2', isStaff: true, isAdmin: true });
  run('studioLoadMe()');
  await settle();
  state.currentView = 'ads-studio';
  hist.pushState({ view: 'ads-studio', params: {} }, '', open);
  run("_lastRenderedView = 'smart-systems'; render(); _lastRenderedView = 'ads-studio';");
  assert(run('_studioV2.shown') === 'staff', `expected the Team desk, got ${run('_studioV2.shown')}`);
  run("studioV2OpenSection('more')");
  app.runZeroTimers();
  assert(hist.index === 2 && JSON.stringify(chainOf(hist.entries[2])) === '["review|requests||","review|more||"]', `More entry: ${dump(hist)}`);
  assert(app.screen.html.includes('data-testid="studio-classic-view"'), 'More should offer "Classic view"');
  return app;
}

// A v2 customer. open: the studio's first address; the first draw puts Home under a deeper one.
async function customerApp(open, { fromApp = true } = {}) {
  const app = studioApp({ pages: true });
  const { run, state, hist } = app;
  state.currentUser = { id: 'v2-user', role: 'Employee', permissions: { adCampaignRequests: ['viewOwn', 'add', 'editOwn', 'submitOwn'] } };
  state.users = [state.currentUser];
  app.reply('/api/studio/me', { ui: 'v2', staffDesk: 'classic', isStaff: false, isAdmin: false });
  run('studioLoadMe()');
  await settle();
  state.currentView = 'ads-studio';
  hist.pushState({ view: 'ads-studio', params: {} }, '', open);
  run(`_lastRenderedView = ${fromApp ? "'smart-systems'" : 'null'}; render(); _lastRenderedView = 'ads-studio';`);
  assert(run('_studioV2.shown') === 'customer', `expected the v2 customer layout, got ${run('_studioV2.shown')}`);
  return app;
}

// ------------------------------------------------------------------ #74 the Team desk

async function deskClassic() {
  await check('#74 Team desk: More -> "Classic view" draws the classic review on the Requests entry; one browser Back leaves the studio', async () => {
    const app = await deskApp();
    const { run, hist } = app;
    run('studioV2ChooseClassic(true)');
    app.runZeroTimers();
    assert(app.screen.html === '<classic:review>', `the classic review should be on screen, got ${app.screen.html.slice(0, 80)}`);
    assert(hist.index === 1 && where(hist.entries[1]) === '/ads-studio?tab=review', `the classic review should take the Requests entry: ${dump(hist)}`);
    hist.back();
    app.runZeroTimers();
    assert(where(hist.entries[hist.index]) === '/smart-systems', `one Back press landed on ${where(hist.entries[hist.index])} (${dump(hist)})`);
  });

  await check('#74 Team desk: the Android Back key in the classic review leaves the studio in one press too', async () => {
    const app = await deskApp();
    const { run, hist } = app;
    run('studioV2ChooseClassic(true)');
    app.runZeroTimers();
    // 01b handleAndroidBackButton: the studio does not take the key in the classic layout, so the app's
    // own Back (history.back()) runs.
    assert(run('studioHandleBack()') === false, 'the classic layout should leave the key to the app');
    const before = app.screen.html;
    hist.back();
    app.runZeroTimers();
    assert(where(hist.entries[hist.index]) === '/smart-systems', `the key landed on ${where(hist.entries[hist.index])} with ${before === app.screen.html ? 'the same' : 'another'} screen`);
  });

  await check('#74 Team desk: "New studio" brings the desk back on More; Back walks More -> Requests -> the app', async () => {
    const app = await deskApp();
    const { run, hist } = app;
    run('studioV2ChooseClassic(true)');
    app.runZeroTimers();
    run('studioV2ChooseClassic(false)');
    app.runZeroTimers();
    assert(run('_studioV2.shown') === 'staff', `"New studio" should draw the desk, got ${run('_studioV2.shown')}`);
    assert(app.screen.html.includes('data-section="more"') && app.screen.html.includes('data-testid="studio-staffnav-more" class="studio-v2-nav-item" title="More" onclick="studioV2OpenSection(\'more\')" aria-current="page"'),
      'the desk should come back on More (tests/e2e/studio-v2-frame.spec.js)');
    assert(hist.index === 2 && JSON.stringify(chainOf(hist.entries[2])) === '["review|requests||","review|more||"]'
      && JSON.stringify(chainOf(hist.entries[1])) === '["review|requests||"]' && hist.entries.length === 3, `history after "New studio": ${dump(hist)}`);
    hist.back();
    app.runZeroTimers();
    assert(hist.index === 1 && app.screen.html.includes('data-section="requests"'), `Back from More: ${dump(hist)}`);
    hist.back();
    app.runZeroTimers();
    assert(where(hist.entries[hist.index]) === '/smart-systems', `the second Back landed on ${where(hist.entries[hist.index])}`);
  });

  await check('#74 Team desk entered at ?tab=dashboard (its Requests entry keeps that address): "Classic view" still lands on the classic review, written to the address; one Back leaves', async () => {
    const app = await deskApp('/ads-studio?tab=dashboard');
    const { run, hist } = app;
    assert(where(hist.entries[1]) === '/ads-studio?tab=dashboard', `the Requests entry keeps the address it was opened at: ${dump(hist)}`);
    run('studioV2ChooseClassic(true)');
    app.runZeroTimers();
    assert(app.screen.html === '<classic:review>', `the classic review should be on screen (the base drew it on More), got ${app.screen.html.slice(0, 80)}`);
    assert(hist.index === 1 && where(hist.entries[1]) === '/ads-studio?tab=review', `the address should say review, so a reload keeps it: ${dump(hist)}`);
    hist.back();
    app.runZeroTimers();
    assert(where(hist.entries[hist.index]) === '/smart-systems', `one Back press landed on ${where(hist.entries[hist.index])} (${dump(hist)})`);
  });

  await check('#74 Team desk entered at ?tab=dashboard: "New studio" right after "Classic view" brings More back; Back walks More -> Requests -> the app', async () => {
    const app = await deskApp('/ads-studio?tab=dashboard');
    const { run, hist } = app;
    run('studioV2ChooseClassic(true)');
    app.runZeroTimers();
    run('studioV2ChooseClassic(false)');
    app.runZeroTimers();
    assert(run('_studioV2.shown') === 'staff' && app.screen.html.includes('data-section="more"') && hist.index === 2 && hist.entries.length === 3, `"New studio": ${dump(hist)}`);
    hist.back();
    app.runZeroTimers();
    assert(hist.index === 1 && app.screen.html.includes('data-section="requests"') && JSON.stringify(chainOf(hist.entries[1])) === '["review|requests||"]', `Back from More: ${dump(hist)}`);
    hist.back();
    app.runZeroTimers();
    assert(where(hist.entries[hist.index]) === '/smart-systems', `the second Back landed on ${where(hist.entries[hist.index])}`);
  });

  await check('#74 Team desk: "New studio" after a reload of the classic review draws the desk on its Requests (no remembered section)', async () => {
    const app = await deskApp();
    const { run } = app;
    run('studioV2ChooseClassic(true)');
    app.runZeroTimers();
    run('_studioV2.classicFrom = null');  // what a reload leaves: the choice in sessionStorage, nothing in memory
    run('studioV2ChooseClassic(false)');
    app.runZeroTimers();
    assert(run('_studioV2.shown') === 'staff' && app.screen.html.includes('data-section="requests"'), 'the desk should be drawn on Requests');
  });

  await check('#74 Team desk: left and opened again in the classic view, "New studio" draws the desk on the address (Requests), as before', async () => {
    const app = await deskApp();
    const { run, hist } = app;
    run('studioV2ChooseClassic(true)');
    app.runZeroTimers();
    // The classic header's Back (navigateTo('smart-systems')), then the studio opened again from Smart Systems.
    hist.pushState({ view: 'smart-systems' }, '', '/smart-systems');
    hist.pushState({ view: 'ads-studio', params: { tab: 'review' } }, '', '/ads-studio?tab=review');
    run("_lastRenderedView = 'smart-systems'; render(); _lastRenderedView = 'ads-studio';");
    assert(app.screen.html === '<classic:review>', `the classic review should be drawn again, got ${app.screen.html.slice(0, 80)}`);
    const at = hist.index;
    run('studioV2ChooseClassic(false)');
    app.runZeroTimers();
    assert(run('_studioV2.shown') === 'staff' && app.screen.html.includes('data-section="requests"') && hist.index === at, `"New studio" in a later visit: ${dump(hist)}`);
  });

  await check('#74 Team desk: signed out in the classic view and in again at a desk link, "New studio" draws that link (not the last session\'s More), as before', async () => {
    const app = await deskApp();
    const { run, hist } = app;
    run('studioV2ChooseClassic(true)');
    app.runZeroTimers();
    // handleLogout (resetAdsStudioSessionState -> studioResetMe), the login screen (no view drawn), then the
    // same user signs in again in this tab at a desk link: the classic choice holds for the tab.
    run('studioResetMe(); _lastRenderedView = null;');
    app.reply('/api/studio/me', { ui: 'classic', staffDesk: 'v2', isStaff: true, isAdmin: true });
    run('studioLoadMe()');
    await settle();
    hist.pushState({ view: 'ads-studio', params: {} }, '', '/ads-studio?tab=review&section=tickets');
    run("render(); _lastRenderedView = 'ads-studio';");
    assert(app.screen.html === '<classic:review>', `the classic choice should hold for this tab, got ${app.screen.html.slice(0, 80)}`);
    run('studioV2ChooseClassic(false)');
    app.runZeroTimers();
    assert(run('_studioV2.shown') === 'staff' && app.screen.html.includes('data-section="tickets"'), `"New studio" should draw the desk link it was signed in at: ${dump(hist)}`);
  });
}

// ------------------------------------------------------------------ #74 the posts handover

async function postsClassic() {
  await check('#74 posts handover opened at a deep link (Home entry ?tab=home): Back shows the classic Overview, the next Back leaves', async () => {
    const app = await customerApp('/ads-studio?tab=posts');
    const { run, hist } = app;
    assert(hist.index === 2 && where(hist.entries[1]) === '/ads-studio?tab=home' && JSON.stringify(chainOf(hist.entries[1])) === '["home|||"]', `the deep link's Home entry: ${dump(hist)}`);
    assert(run('studioPgPostsClassic()') === true, 'the handover should choose the classic view');
    app.runZeroTimers();
    assert(app.screen.html === '<classic:posts>', `the classic Posts tab should be on screen, got ${app.screen.html.slice(0, 80)}`);
    hist.back();
    app.runZeroTimers();
    assert(hist.index === 1, `Back: ${dump(hist)}`);
    assert(app.screen.html === '<classic:dashboard>', `Back onto the v2 Home should show the classic Overview, got ${app.screen.html.slice(0, 80)}`);
    hist.back();
    app.runZeroTimers();
    assert(where(hist.entries[hist.index]) === '/smart-systems', `the second Back landed on ${where(hist.entries[hist.index])}`);
  });

  await check('#74 posts handover with the Home entry carrying no ?tab= (first open, then Pages & replies): Back shows the classic Overview', async () => {
    const app = await customerApp('/ads-studio');
    const { run, hist } = app;
    assert(hist.index === 1 && JSON.stringify(chainOf(hist.entries[1])) === '["home|||"]' && where(hist.entries[1]) === '/ads-studio', `Home in place: ${dump(hist)}`);
    run("studioV2Go({ tab: 'replies', section: 'posts' })");
    app.runZeroTimers();
    assert(hist.index === 2, `Pages & replies: ${dump(hist)}`);
    run('studioPgPostsClassic()');
    app.runZeroTimers();
    assert(app.screen.html === '<classic:posts>', `the classic Posts tab should be on screen, got ${app.screen.html.slice(0, 80)}`);
    hist.back();
    app.runZeroTimers();
    assert(hist.index === 1 && app.screen.html === '<classic:dashboard>', `Back onto Home (no ?tab=) should show the classic Overview: ${app.screen.html.slice(0, 80)} ${dump(hist)}`);
  });

  await check('posts handover opened in the app (Home entry ?tab=dashboard): Back shows the classic Overview (unchanged)', async () => {
    const app = await customerApp('/ads-studio?tab=dashboard');
    const { run, hist } = app;
    run("studioV2Open('posts')");
    app.runZeroTimers();
    run('studioPgPostsClassic()');
    app.runZeroTimers();
    assert(app.screen.html === '<classic:posts>', `the classic Posts tab: ${app.screen.html.slice(0, 80)}`);
    hist.back();
    app.runZeroTimers();
    assert(hist.index === 1 && app.screen.html === '<classic:dashboard>', `Back: ${app.screen.html.slice(0, 80)} ${dump(hist)}`);
  });

  await check('no classic choice and /me says classic: a Back onto ?tab=home keeps the classic rule (the tab on screen stays, unchanged)', async () => {
    const app = studioApp();
    const { run, state, hist } = app;
    state.currentUser = { id: 'c-user', role: 'Employee', permissions: { adCampaignRequests: ['viewOwn', 'add', 'editOwn', 'submitOwn'] } };
    state.users = [state.currentUser];
    app.reply('/api/studio/me', { ui: 'classic', staffDesk: 'classic', isStaff: false, isAdmin: false });
    run('studioLoadMe()');
    await settle();
    state.currentView = 'ads-studio';
    hist.pushState({ view: 'ads-studio', studioV2: { chain: ['home|||'] } }, '', '/ads-studio?tab=home');
    hist.pushState({ view: 'ads-studio', params: { tab: 'posts' } }, '', '/ads-studio?tab=posts');
    run("_adsStudioActiveTab = 'posts'");
    hist.back();
    app.runZeroTimers();
    assert(run('_adsStudioActiveTab') === 'posts', `the classic rule should keep the tab, got ${run('_adsStudioActiveTab')}`);
  });

  await check('Account -> "Classic view" -> Back onto Home\'s ?tab=home entry: the classic Overview, and its address stays a Home address (unchanged)', async () => {
    const app = await customerApp('/ads-studio?tab=wallet');
    const { run, hist } = app;
    run("studioV2Open('account')");
    app.runZeroTimers();
    run('studioV2ChooseClassic(true)');
    app.runZeroTimers();
    assert(hist.index === 1 && app.screen.html === '<classic:dashboard>', `Classic view from Account: ${app.screen.html.slice(0, 80)} ${dump(hist)}`);
    const tab = new URL(hist.entries[1].url, 'http://localhost').searchParams.get('tab');
    assert(tab === 'home' || tab === 'dashboard', `the Overview's address: ${hist.entries[1].url}`);
    hist.back();
    app.runZeroTimers();
    assert(where(hist.entries[hist.index]) === '/smart-systems', `Back landed on ${where(hist.entries[hist.index])}`);
  });
}

async function main() {
  console.log('Round 5: 15h-studio-shell.js');
  await deskClassic();
  await postsClassic();
  if (failed) {
    console.log(`\n${failed} check(s) failed`);
    process.exit(1);
  }
  console.log('\nAll checks passed');
}

main().catch(error => { console.error(error); process.exit(1); });
