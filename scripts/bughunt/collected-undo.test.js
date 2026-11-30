/**
 * Regression checks for the "Collected" message Undo e2e (bug-hunt group u10-collected-undo-e2e).
 *
 *  #1 tests/e2e/undo-message.spec.js read the receipt right after page.reload(), while the app still
 *     showed the device cache: the Undo's cache write waits 800 ms, so a full leg often reloaded onto
 *     the Collected copy although the server held "not collected". The spec now reads once start-up
 *     has settled and the start-up server load is done (the app paints the cache first by design).
 *  #2 The app contract that wait relies on: start-up marks the server load pending after painting
 *     the cache and before it marks itself settled, and clears it only once that load ends.
 *
 * Run: node scripts/bughunt/collected-undo.test.js
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');
const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8');

let failed = 0;
function check(name, ok, detail) {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || !detail ? '' : `\n      ${detail}`}`);
  if (!ok) failed += 1;
}

// ---------- #1 the spec reads the server copy, not the cache ----------
const spec = read('tests/e2e/undo-message.spec.js');
const collectedTest = (spec.split("test('the \"Collected\" message offers Undo")[1] || '').split('\ntest(')[0];
const afterReload = (collectedTest.split('await page.reload();')[1] || '').split('expect(await collected(')[0];
const waitCall = (afterReload.match(/await page\.waitForFunction\(([\s\S]*?)\{ timeout/) || [])[1] || '';
check('the Collected Undo test reloads and then waits before reading', !!collectedTest && !!waitCall,
  'no page.waitForFunction between page.reload() and the post-reload read');
check('the post-reload wait needs the start-up server load to be over', /!_serverLiveSync\.startupLoadPending/.test(waitCall),
  `wait was: ${waitCall.trim()}`);
check('the post-reload wait needs start-up to have settled', /window\.__albayanInitSettled === true/.test(waitCall),
  `wait was: ${waitCall.trim()}`);
check('the post-reload wait still needs the receipt to be present', /state\.receipts\.some\(row => row\.id === id\)/.test(waitCall));

// ---------- #2 the start-up contract ----------
const init = read('src/17-init.js');
const serverBranch = (init.split('if (state.serverMode) {\n    // Disable legacy cloud sync')[1] || '').split('\n  } else {\n    activateLocalCollectionStorage();')[0];
const cachePaint = serverBranch.indexOf('await loadCollectionsFromStorage(null);');
const pendingSet = serverBranch.indexOf('_serverLiveSync.startupLoadPending = true;');
check('the cache is painted before the server load is marked pending', cachePaint > 0 && pendingSet > cachePaint);
const loadBlock = serverBranch.slice(serverBranch.indexOf('const startupLoad = serverLoadAllData().then('));
check('the server load clears pending only when it ends',
  /serverLoadAllData\(\)\.then\(\(loadResult\) => \{\s*if \(loadResult\?\.aborted\) return;\s*_serverLiveSync\.startupLoadPending = false;/.test(loadBlock)
  && /startupLoad\.finally\(\(\) => \{\s*const pending = _serverLiveSync\.startupLoadPending;\s*_serverLiveSync\.startupLoadPending = false;/.test(loadBlock));
const settledAt = init.lastIndexOf('window.__albayanInitSettled = true;');
check('start-up marks itself settled after marking the load pending', settledAt > init.indexOf('_serverLiveSync.startupLoadPending = true;'));

if (failed) {
  console.error(`${failed} check(s) failed.`);
  process.exit(1);
}
console.log('All checks passed.');
