// Bug hunt f11a-sync-badge: the sync pill in the corner.
//  - css-assets#6 / css-style#2: the faded "Synced" pill (opacity 0) stayed hit-testable and ate taps.
//  - src-main-53#4: the red badge read a failure reason ("(503)") left over from an earlier tick.
//  - css-style#1: on phones the pill hugged the bottom edge in the Ads Studio, over its own tab bar.
// Runs against the authoritative src/ fragments and stylesheets, never the generated bundles.
const fs = require('fs');
const path = require('path');
const loadBrowserSource = require('../helpers/load-browser-source.js');

const root = path.resolve(__dirname, '../..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
let failed = 0;
async function check(name, fn) {
  try {
    const result = await fn();
    if (result === false) throw new Error('check returned false');
    console.log(`  PASS  ${name}`);
  } catch (error) {
    failed += 1;
    console.error(`  FAIL  ${name}\n        ${error && error.message}`);
  }
}
function assert(condition, message) { if (!condition) throw new Error(message); }

// A fixture with one real badge element and timers the test fires by hand.
function badgeFixture() {
  const f = loadBrowserSource();
  let badge = null;
  const timers = [];
  f.sandbox.setTimeout = (fn, ms) => { timers.push({ fn, ms }); return timers.length; };
  f.sandbox.clearTimeout = id => { if (timers[id - 1]) timers[id - 1].fn = null; };
  const doc = f.sandbox.document;
  doc.createElement = () => ({ style: {}, dataset: {}, className: '', innerHTML: '', onclick: null, setAttribute() {}, remove() { badge = null; } });
  doc.body.appendChild = el => { badge = el; };
  doc.getElementById = id => (id === 'sync-status-indicator' ? badge : null);
  const fire = ms => { for (const t of timers) if (t.fn && t.ms === ms) { const fn = t.fn; t.fn = null; fn(); } };
  return { ...f, badge: () => badge, fire };
}

(async () => {
  console.log('sync badge (bug hunt f11a)');

  await check('a faded "Synced" pill lets taps through; the next badge takes taps again (tap to retry)', () => {
    const f = badgeFixture();
    f.sandbox.updateSyncIndicator('synced', { immediate: true });
    const badge = f.badge();
    assert(badge && badge.style.opacity === '1', 'the Synced pill is painted');
    f.fire(2000);
    assert(badge.style.opacity === '0', 'the pill fades after 2 s');
    assert(badge.style.pointerEvents === 'none', `faded pill pointer-events is ${JSON.stringify(badge.style.pointerEvents)}, expected "none"`);
    f.sandbox.updateSyncIndicator('error');
    assert(badge.style.opacity === '1', 'the error badge is visible');
    assert(badge.style.pointerEvents !== 'none', 'the error badge must take taps again');
    assert(typeof badge.onclick === 'function', 'the error badge keeps tap-to-retry');
    f.sandbox.updateSyncIndicator('syncing', { immediate: true });
    assert(badge.style.pointerEvents !== 'none', 'a Syncing badge is hit-testable again');
  });

  await check('a stale "Synced" timer never makes a newer badge click-through', () => {
    const f = badgeFixture();
    f.sandbox.updateSyncIndicator('synced', { immediate: true });
    f.sandbox.updateSyncIndicator('error');
    f.fire(2000);
    const badge = f.badge();
    assert(badge.dataset.status === 'error' && badge.style.opacity === '1', 'the error badge stays');
    assert(badge.style.pointerEvents !== 'none', 'the error badge stays tappable');
  });

  // A server-mode fixture: deltas and the users refresh are controlled; nothing goes to a network.
  function syncFixture() {
    const f = badgeFixture();
    f.sandbox.isServerModeEnabled = () => true;
    f.run('SERVER_API.liveSyncEnabled = true; SERVER_API.liveSyncConcurrency = 4; RenderQueue.schedule = () => {};');
    f.sandbox.refreshServerDataCompatibility = async () => null;
    return f;
  }

  await check('a later failure of another kind does not show an earlier tick\'s "(503)"', async () => {
    const f = syncFixture();
    let failAds = true;
    f.sandbox.apiLoadCollectionSince = async name => {
      if (failAds && name === 'ads') throw Object.assign(new Error('busy'), { status: 503 });
      return [];
    };
    f.run('_serverLiveSync.lastUsersSyncAt = Date.now();');
    const first = await f.sandbox.serverLiveSyncOnce();
    assert(first.ok === false, 'tick 1 fails');
    assert(f.badge() && /\(503\)/.test(f.badge().innerHTML), 'tick 1 says (503)');

    failAds = false;
    const second = await f.sandbox.serverLiveSyncOnce();
    assert(second.ok === true, 'tick 2 succeeds');
    assert(f.run('_serverLiveSync.lastFailure') == null, `lastFailure after a clean tick is ${JSON.stringify(f.run('_serverLiveSync.lastFailure'))}`);

    // Tick 3: only the users refresh fails (connection lost); serverLiveSyncTick paints the badge.
    f.run('_serverLiveSync.lastUsersSyncAt = 0;');
    f.sandbox.apiListUsersForUi = async () => { throw new TypeError('Load failed'); };
    const third = await f.sandbox.serverLiveSyncOnce();
    assert(third.ok === false, 'tick 3 fails');
    f.sandbox.updateSyncIndicator('error');
    assert(!/\(503\)/.test(f.badge().innerHTML), `badge reads "${f.badge().innerHTML.replace(/<[^>]+>/g, '')}"`);
  });

  await check('a new session and a manual sync start with no failure reason', async () => {
    const f = syncFixture();
    f.run("_serverLiveSync.lastFailure = { collection: 'ads', status: 503, message: 'old', at: 1 };");
    f.sandbox.advanceServerSessionEpoch();
    assert(f.run('_serverLiveSync.lastFailure') == null, 'advanceServerSessionEpoch keeps the old reason');

    f.run("_serverLiveSync.lastFailure = { collection: 'ads', status: 503, message: 'old', at: 1 };");
    f.sandbox.serverLoadAllData = async () => { throw new TypeError('Load failed'); };
    f.sandbox.startServerLiveSync = () => {};
    f.sandbox.console = { ...f.sandbox.console, error() {} };  // the expected "[manualSyncData] Failed"
    await f.sandbox.manualSyncData();
    const badge = f.badge();
    assert(badge && badge.dataset.status === 'error', 'the failed manual sync shows the error badge');
    assert(!/\(503\)/.test(badge.innerHTML), `manual retry badge reads "${badge.innerHTML.replace(/<[^>]+>/g, '')}"`);
  });

  await check('a stopped tick never clears or overwrites a newer failure reason', async () => {
    const f = syncFixture();
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    f.sandbox.apiLoadCollectionSince = async () => { await gate; throw Object.assign(new Error('late'), { status: 503 }); };
    f.run('_serverLiveSync.lastUsersSyncAt = Date.now();');
    const run = f.sandbox.serverLiveSyncOnce();
    for (let i = 0; i < 20; i += 1) await Promise.resolve();
    f.sandbox.stopServerLiveSync();
    f.run("_serverLiveSync.lastFailure = { message: 'fresh' };");
    release();
    await run;
    assert(f.run('_serverLiveSync.lastFailure.message') === 'fresh', 'the late tick touched lastFailure');
  });

  // CSS (static): on phones without the manager bar the pill hugs the bottom edge. The Studio's own bars
  // (.studio-v2-nav, the classic .sc-nav) are fixed at the bottom at z-38, so they must count as a bottom nav.
  const css = read('style.css');
  const studioCss = read('assets/ads-workspace.css');
  await check('the Studio\'s fixed bottom bars still sit under the pill (precondition)', () =>
    studioCss.includes('.studio-v2-nav { position: fixed; right: 0; bottom: 0; left: 0; z-index: 38;') &&
    studioCss.includes('.ui-workspace .studio-classic .sc-nav { position: fixed; right: 0; bottom: 0; left: 0; z-index: 38;'));
  await check('on phones the sync pill hugs the bottom only when no bottom bar is shown, Studio bars included', () => {
    const lines = css.split('\n').filter(line => /\.sync-status-indicator\s*\{\s*bottom:\s*max\(0\.75rem/.test(line));
    assert(lines.length === 1, `expected one hug-the-bottom rule, found ${lines.length}`);
    const selector = lines[0].slice(0, lines[0].indexOf('{'));
    const not = selector.match(/body:not\(:has\((.*)\)\)\s*\.sync-status-indicator\s*$/);
    assert(not, `unexpected selector: ${selector.trim()}`);
    const bars = not[1];
    assert(bars.includes('.mobile-bottom-nav'), 'the manager bar still counts');
    assert(bars.includes('.studio-v2-nav:not([hidden])'), `the Studio v2 bar is not counted: ${selector.trim()}`);
    assert(/\.studio-classic \.sc-nav/.test(bars), `the classic Studio bar is not counted: ${selector.trim()}`);
    // The Studio selectors sit in :where(), so the rule keeps its old specificity (0,2,1) and the
    // body.keyboard-open and .phone-pin rules keep their say.
    assert(/:where\([^)]*\.studio-v2-nav/.test(bars), 'the Studio selectors must not raise the rule\'s specificity');
    // It stays inside the phone block, where the base rule lifts the pill to 5.35rem.
    const at = css.indexOf(lines[0]);
    assert(css.lastIndexOf('@media (max-width: 900px)', at) > css.lastIndexOf('@media (min-width: 901px)', at), 'the rule must stay phone-only');
  });

  if (failed) { console.error(`\n${failed} check(s) failed`); process.exit(1); }
  console.log('\nAll sync badge checks passed');
})();
