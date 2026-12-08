/**
 * Round-3 regression checks for src/systems/ads_studio/15k-studio-ads.js.
 *
 * Drives the REAL src/ functions (My ads: delete a draft / archive a request).
 *
 *  #1 Deleting a draft in My ads also closes the builder's open session for
 *     that draft (and the tab's memory of it), so the browser's Back/Forward
 *     does not offer the deleted request as "your saved draft" that can never
 *     save or send. A session (or memory) for ANOTHER draft is left alone, and
 *     a refused delete leaves everything as it was.
 *
 * Run: node scripts/bughunt/r3-15k_studio_ads.test.js
 */
const assert = require('node:assert/strict');
const loadBrowserSource = require('../helpers/load-browser-source.js');

const fs = require('fs');
const path = require('path');

const { run } = loadBrowserSource();
// The Ads Studio is a lazy bundle: load its src/ fragments on top of the core ones.
const root = path.resolve(__dirname, '../..');
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'src/manifest.json'), 'utf8'));
for (const file of manifest.lazy['studio.js']) run(fs.readFileSync(path.join(root, 'src', file), 'utf8'));

// The seams around the function under test: the signed-in customer, the server and the screen.
run(`
  var __deleted = [];
  var __deleteError = null;
  studioMeUserId = () => 'user-1';
  isServerModeEnabled = () => true;
  apiDeleteEntity = async (collection, id) => {
    if (__deleteError) throw __deleteError;
    __deleted.push(collection + ':' + id);
    return { lastModified: 5000 };
  };
  studioAdsAfterMoney = () => {};
  showNotification = () => {};
  saveState = () => {};
  markCollectionDirty = () => {};
  0
`);

const ID_A = 'draft-aaaa-1111';
const ID_B = 'draft-bbbb-2222';
const row = id => ({ id, status: 'Draft', createdBy: 'user-1', name: 'x', _lastModified: 1000 });

function setup({ sessionId, memoryId, deleteError = null }) {
  run(`__deleted = []; __deleteError = ${deleteError ? `Object.assign(new Error('refused'), { status: ${deleteError} })` : 'null'}; 0`);
  run(`state.adCampaignRequests = ${JSON.stringify([row(ID_A), row(ID_B)])}; 0`);
  run(`studioBuilderSync(); 0`);
  run(`
    _studioBuilder.session = ${sessionId ? `{
      kind: 'full', id: ${JSON.stringify(sessionId)}, draft: { id: ${JSON.stringify(sessionId)} }, uid: 'user-1',
      generation: _studioBuilder.generation, created: true, touched: true, dirty: true, status: 'saved',
      timer: setTimeout(() => {}, 1e6), retryTimer: null
    }` : 'null'};
    _studioBuilder.lastRoute = ${sessionId ? `{ id: ${JSON.stringify(sessionId)}, kind: 'full', step: 2 }` : 'null'};
    0
  `);
  run(`studioBuilderForget(); 0`);
  if (memoryId) run(`studioBuilderRemember({ id: ${JSON.stringify(memoryId)}, kind: 'full', created: true }); 0`);
}
const session = () => run('_studioBuilder.session');
const memory = () => run('studioBuilderMemory()');
const stopTimer = held => { if (held && held.timer) clearTimeout(held.timer); };

let failed = 0;
async function check(name, fn) {
  try { await fn(); console.log(`ok   ${name}`); }
  catch (error) { failed++; console.log(`FAIL ${name}\n     ${error.message}`); }
}

(async () => {
  await check('#1 the fixture really sees the draft and may delete it', () => {
    setup({ sessionId: ID_A, memoryId: ID_A });
    const held = session();
    assert.ok(run('studioDataRequest')(ID_A), 'the draft must be listed for this customer');
    assert.equal(run('studioAdsCanArchive')(run('studioDataRequest')(ID_A)), true);
    assert.equal(memory().id, ID_A);
    stopTimer(held);
  });

  await check('#1 deleting the draft open in the builder closes its session and memory', async () => {
    setup({ sessionId: ID_A, memoryId: ID_A });
    const held = session();
    const result = await run('studioAdsArchiveOnce')(ID_A);
    assert.equal(result.ok, true);
    assert.deepEqual(Array.from(run('__deleted')), [`adCampaignRequests:${ID_A}`]);
    assert.equal(session(), null, 'the deleted draft must not stay open in the builder');
    assert.equal(memory(), null, 'a reload must not reopen the deleted draft');
    assert.equal(held.timer, null, 'its save timer is stopped');
    // A save still queued for the dropped session gives up instead of PATCHing the deleted row.
    assert.equal(run('studioBuilderSaveNow')(held), null);
    // Back/Forward into the builder: nothing is "resumed".
    run('studioBuilderOnEnter')('full');
    assert.equal(session(), null);
    stopTimer(held);
  });

  await check('#1 a draft already gone on the server (404) is closed the same way', async () => {
    setup({ sessionId: ID_A, memoryId: ID_A, deleteError: 404 });
    const held = session();
    const result = await run('studioAdsArchiveOnce')(ID_A);
    assert.equal(result.ok, true);
    assert.equal(session(), null);
    assert.equal(memory(), null);
    stopTimer(held);
  });

  await check('#1 deleting another draft leaves the open session and its memory alone', async () => {
    setup({ sessionId: ID_B, memoryId: ID_B });
    const held = session();
    await run('studioAdsArchiveOnce')(ID_A);
    assert.equal(session(), held);
    assert.equal(session().id, ID_B);
    assert.notEqual(held.timer, null, 'its save timer keeps running');
    assert.equal(memory().id, ID_B);
    assert.equal(run('_studioBuilder.lastRoute').id, ID_B);
    stopTimer(held);
  });

  await check('#1 a refused delete keeps the draft open in the builder', async () => {
    setup({ sessionId: ID_A, memoryId: ID_A, deleteError: 500 });
    const held = session();
    await assert.rejects(() => run('studioAdsArchiveOnce')(ID_A));
    assert.equal(session(), held);
    assert.equal(memory().id, ID_A);
    assert.equal(run('state.adCampaignRequests').find(item => item.id === ID_A)._deleted, undefined);
    stopTimer(held);
  });

  if (failed) { console.log(`\n${failed} check(s) failed`); process.exit(1); }
  console.log('\nall checks passed');
  process.exit(0);
})();
