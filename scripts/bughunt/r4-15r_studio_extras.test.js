/**
 * Round-4 regression checks for src/systems/ads_studio/15r-studio-extras.js.
 *
 * Drives the REAL src/ functions (the Help screen's TikTok section).
 *
 *  #1 A Refresh, automatic re-read or "Show older" that fails while a list of
 *     TikTok requests is already held says so ("The list could not be
 *     refreshed; it shows what we know.") instead of redrawing the old rows
 *     with no sign that they may be out of date. The first read's failure
 *     keeps its own problem card, and a list that read fine shows no note.
 *
 * Run: node scripts/bughunt/r4-15r_studio_extras.test.js
 */
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const loadBrowserSource = require('../helpers/load-browser-source.js');

const { run, sandbox } = loadBrowserSource();
// The Ads Studio is a lazy bundle: load its src/ fragments on top of the core ones.
const root = path.resolve(__dirname, '../..');
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'src/manifest.json'), 'utf8'));
for (const file of manifest.lazy['studio.js']) run(fs.readFileSync(path.join(root, 'src', file), 'utf8'));

// escapeHtml (02-security.js) escapes through a <div>: give the bare test document one that does it.
sandbox.document.createElement = () => {
  let text = '';
  return { set textContent(value) { text = String(value); },
    get innerHTML() { return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); } };
};

const ID = `tkt_${'0123456789abcdef'.repeat(3).slice(0, 40)}`;
const request = (id = ID) => ({ id, number: 'T-0001', status: 'open', createdAt: '2026-12-01T10:00:00Z',
  tiktok: { handle: 'albayan.shop', wants: ['auto_replies_help'], state: 'open' } });
const service = { open: true, maxOpen: 3, wants: [] };

// The server: each test names what the next read answers. No redraw is needed here.
let answer = () => Promise.resolve({ requests: [], openCount: 0, maxOpen: 3, service });
const calls = [];
sandbox.__r4Api = url => { calls.push(String(url)); return answer(String(url)); };
run(`studioApi = function (url) { return __r4Api(url); };
     studioExtrasServer = function () { return true; };
     studioExtrasUserId = function () { return 'user_r4'; };
     studioExtrasRedraw = function () {};
     studioReadSignal = function () { return null; };
     studioReadCancelled = function () { return false; }; 1`);

const slot = () => run('_studioTikTok');
const draw = () => run('renderStudioTikTokSection')();
const settle = async () => { for (let i = 0; i < 10; i++) await new Promise(resolve => setImmediate(resolve)); };
const fail = () => Promise.reject(Object.assign(new Error('Too many requests'), { status: 429 }));
const STALE = 'data-testid="studio-tiktok-stale"';

async function freshList(extra = {}) {
  run(`_studioTikTok.forUser = '__none__'; 1`);  // a new reader: the slot starts empty
  answer = () => Promise.resolve({ requests: [request()], openCount: 1, maxOpen: 3, service, ...extra });
  draw();
  await settle();
  assert.ok(slot().loadedAt > 0, 'the first read filled the list');
}

let failed = 0;
async function check(name, fn) {
  try { await fn(); console.log(`ok   ${name}`); }
  catch (error) { failed++; console.log(`FAIL ${name}\n     ${error.message}`); }
}

(async () => {
  await check('#1 a list that read fine shows its rows and no "could not be refreshed" note', async () => {
    await freshList();
    const html = draw();
    assert.ok(html.includes('data-testid="studio-tiktok-list"'), 'the rows are drawn');
    assert.ok(!html.includes(STALE));
  });

  await check('#1 a failed Refresh with a list held keeps the rows and says the list could not be refreshed', async () => {
    await freshList();
    answer = fail;
    run('studioTikTokRetry')();
    await settle();
    assert.ok(slot().error, 'the failed read is recorded');
    const html = draw();
    assert.ok(html.includes('data-testid="studio-tiktok-list"'), 'the held rows stay');
    assert.ok(html.includes(STALE), 'the reader is told the list may be out of date');
    assert.ok(html.includes('The list could not be refreshed; it shows what we know.'));
    assert.ok(!html.includes('data-testid="studio-tiktok-problem"'), 'the first-read problem card is not for a held list');
  });

  await check('#1 a failed "Show older" with a list held says so too', async () => {
    await freshList({ nextCursor: `1:${ID}` });
    assert.ok(slot().nextCursor, 'an older page is on offer');
    answer = fail;
    await run('studioTikTokMore')();
    await settle();
    const html = draw();
    assert.ok(html.includes('data-testid="studio-tiktok-more"'), 'the reader can try again');
    assert.ok(html.includes(STALE));
  });

  await check('#1 the note is written in Arabic for an Arabic reader', async () => {
    await freshList();
    answer = fail;
    run('studioTikTokRetry')();
    await settle();
    const before = run('state.language');
    run(`state.language = 'ar'; 1`);
    let html;
    try { html = draw(); } finally { run(`state.language = ${JSON.stringify(before)}; 1`); }
    assert.ok(html.includes(STALE));
    assert.ok(html.includes('تعذّر تحديث القائمة؛ تعرض ما نعرفه.'));
  });

  await check('#1 the note goes once a later read succeeds', async () => {
    await freshList();
    answer = fail;
    run('studioTikTokRetry')();
    await settle();
    assert.ok(draw().includes(STALE));
    answer = () => Promise.resolve({ requests: [request()], openCount: 1, maxOpen: 3, service });
    run('studioTikTokRetry')();
    await settle();
    assert.ok(!draw().includes(STALE));
  });

  await check('#1 a first read that fails keeps its own problem card, without the stale note', async () => {
    run(`_studioTikTok.forUser = '__none__'; 1`);
    answer = fail;
    draw();
    await settle();
    assert.equal(slot().loadedAt, 0);
    const html = draw();
    assert.ok(html.includes('data-testid="studio-tiktok-problem"'));
    assert.ok(!html.includes(STALE));
  });

  if (failed) { console.log(`\n${failed} check(s) failed`); process.exit(1); }
  console.log('\nall checks passed');
})();
