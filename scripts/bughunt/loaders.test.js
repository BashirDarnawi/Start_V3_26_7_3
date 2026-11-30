// Bug hunt w06-loaders (src-main-64#3, #4, #5): the Clothes, Ads Studio and admin-tools loaders.
// A 200 response that defines no bundle (the server's stale-build notice for an old ?v=, a
// truncated copy) fired onload, set 'failed' and stopped there: no redraw, so the view kept its
// spinner, and the resolved promise stayed, so no later draw ever asked again.
// Runs the real loaders from src/ and the real notice from server/store_guards.py.
const fs = require('fs');
const path = require('path');
const loadBrowserSource = require('../helpers/load-browser-source.js');

const root = path.resolve(__dirname, '../..');
const guards = fs.readFileSync(path.join(root, 'server/store_guards.py'), 'utf8');
const STALE_BUILD_SCRIPT = (guards.match(/STALE_BUILD_SCRIPT = """([\s\S]*?)"""/) || [])[1];
let failed = 0;
function check(name, fn) {
  try {
    if (fn() === false) throw new Error('check returned false');
    console.log(`  PASS  ${name}`);
  } catch (error) {
    failed += 1;
    console.error(`  FAIL  ${name}\n        ${error && error.message}`);
  }
}
function assert(condition, message) { if (!condition) throw new Error(message); }

const loaders = [
  { name: 'Clothes System', file: 'clothes.js', view: 'clothes-system', ensure: 'ensureClothesSystemLoaded()', retry: 'retryClothesSystemLoad()',
    card: 'renderClothesLoadingState()', vars: ['_clothesBundleState', '_clothesBundlePromise', '_clothesLastFailureAt'] },
  { name: 'Ads Studio', file: 'studio.js', view: 'ads-studio', ensure: 'ensureAdsStudioLoaded()', retry: 'retryAdsStudioLoad()',
    card: 'renderAdsStudioLoadingState()', vars: ['_studioBundleState', '_studioBundlePromise', '_studioLastFailureAt'] },
  { name: 'Control Center', file: 'admin-tools.js', view: 'control-center', ensure: 'ensureAdminToolsLoaded()', retry: 'retryAdminToolsLoad()',
    card: 'renderAdminToolsLoadingState()', vars: ['_adminToolsBundleState', '_adminToolsBundlePromise', '_adminToolsLastFailureAt'],
    warm: 'preloadAdminToolsForCurrentUser()' }
];

function fixture(loader) {
  const f = loadBrowserSource();
  const { sandbox, run } = f;
  const tags = [];
  sandbox.document.createElement = () => {
    const tag = { src: '', removed: false, style: {}, setAttribute() {}, addEventListener() {}, appendChild() {}, focus() {}, remove() { this.removed = true; } };
    tags.push(tag);
    return tag;
  };
  sandbox.document.head.appendChild = () => {};
  const requests = () => tags.filter(tag => String(tag.src).includes(loader.file));
  sandbox.__now = 1000000;
  run('Date.now = () => __now;');
  sandbox.window.__albayanInitSettled = true;
  sandbox.window.__albayanStaleBuild = undefined;
  f.state.currentView = loader.view;
  let draws = 0;
  sandbox.render = () => { draws += 1; };
  const [stateVar, promiseVar, failedAtVar] = loader.vars;
  const snapshot = () => ({ state: run(stateVar), promise: run(`${promiseVar} === null`) ? 'freed' : 'kept', failedAt: run(failedAtVar) });
  return { ...f, requests, draws: () => draws, snapshot };
}

console.log('lazy loaders: a loaded file that defines no bundle (bug hunt w06-loaders)');
check('the real stale-build notice was read from server/store_guards.py', () => {
  assert(STALE_BUILD_SCRIPT && STALE_BUILD_SCRIPT.includes('window.__albayanStaleBuild = true'), 'STALE_BUILD_SCRIPT not found');
});

for (const loader of loaders) {
  check(`${loader.name}: the stale-build notice (200, nothing defined) draws the Retry card at once and frees the request`, () => {
    const f = fixture(loader);
    f.run(loader.ensure);
    assert(f.requests().length === 1, `expected one ${loader.file} request, saw ${f.requests().length}`);
    assert(String(f.run(loader.card)).includes('animate-spin'), 'the card drawn while loading is the spinner');
    f.run(STALE_BUILD_SCRIPT);
    assert(f.sandbox.window.__albayanStaleBuild === true, 'the notice set its flag');
    f.requests()[0].onload();
    const after = f.snapshot();
    assert(after.state === 'failed', `state is ${after.state}`);
    assert(f.draws() === 1, `the view was redrawn ${f.draws()} times after onload, expected 1 (it kept its spinner)`);
    assert(String(f.run(loader.card)).includes('Retry'), 'the redraw shows the Retry card');
    assert(after.promise === 'freed', 'the resolved promise was kept, so no later draw asks again');
    assert(after.failedAt === 1000000, `the failure time was not stamped (${after.failedAt})`);
    assert(f.requests()[0].removed === true, 'the dead script tag was not removed');
  });

  check(`${loader.name}: on a stale tab later draws do not re-ask by themselves (the notice would pop up again); Retry still does`, () => {
    const f = fixture(loader);
    f.run(loader.ensure);
    f.run(STALE_BUILD_SCRIPT);
    f.requests()[0].onload();
    f.sandbox.__now += 10 * 60 * 1000;
    f.run(loader.ensure);
    if (loader.warm) f.run(loader.warm);
    assert(f.requests().length === 1, `${f.requests().length - 1} automatic re-request(s) on a stale tab`);
    f.run(loader.retry);
    assert(f.requests().length === 2, 'Retry did not request the bundle again');
  });

  check(`${loader.name}: a truncated copy (not stale) fails with the 30 s cooldown and the next draw after it asks again`, () => {
    const f = fixture(loader);
    f.run(loader.ensure);
    f.requests()[0].onload();
    assert(f.snapshot().state === 'failed' && f.draws() === 1, 'failed and redrawn');
    f.sandbox.__now += 5000;
    f.run(loader.ensure);
    assert(f.requests().length === 1, 'inside the cooldown: no new request');
    f.sandbox.__now += 30000;
    f.run(loader.ensure);
    assert(f.requests().length === 2, `after the cooldown the bundle is never asked for again (${f.requests().length} request)`);
  });

  check(`${loader.name}: a bundle that registers its functions still draws once and stays ready`, () => {
    const f = fixture(loader);
    f.run(loader.ensure);
    f.run('function renderClothesSystemView() { return ""; } function renderAdsStudioView() { return ""; }'
      + ' function renderControlCenterView() { return ""; } function showPageMergeDialog() {} function renderProfitabilityPanel() { return ""; }');
    f.requests()[0].onload();
    const after = f.snapshot();
    assert(after.state === 'ready' && f.draws() === 1 && f.requests()[0].removed === false, JSON.stringify({ ...after, draws: f.draws() }));
  });
}

if (failed) {
  console.error(`\n${failed} lazy-loader check(s) failed.`);
  process.exit(1);
}
console.log('\nAll lazy-loader checks passed.');
