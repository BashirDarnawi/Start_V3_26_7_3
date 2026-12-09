/**
 * Round-4 regression checks for src/systems/ads_studio/15c-ads-studio.js.
 *
 * Drives the REAL src/ functions (the classic Ads Studio wizard's draft).
 *
 *  #1 A "Boost a post" request whose post was picked from the list and is then
 *     given a pasted post link no longer keeps the picked post's id: the
 *     request names one post (the pasted link), and the cleared id is sent so
 *     the saved request drops it. The same link set again keeps the pick.
 *
 * Run: node scripts/bughunt/r4-15c_ads_studio.test.js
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
const A = 'https://www.facebook.com/shop/posts/111';
const B = 'https://www.facebook.com/shop/posts/222';
const picked = { boostType: 'boost_post', sourcePostId: '1000_111', sourcePostPlatform: 'fb', sourcePostRef: A, destination: A };
const setDraft = draft => run(`_adsStudioDraft = Object.assign(newAdsStudioDraft(), ${JSON.stringify(draft)}); _adsStudioDraft`);
const setField = (field, value) => run('adsStudioSetDraftField')(field, value);
const saved = () => JSON.parse(JSON.stringify(run('sanitizedAdsStudioDraft')()));

let failed = 0;
function check(name, fn) {
  try { fn(); console.log(`ok   ${name}`); }
  catch (error) { failed++; console.log(`FAIL ${name}\n     ${error.message}`); }
}

check('#1 a pasted post link drops the post picked from the list', () => {
  setDraft(picked);
  setField('sourcePostRef', B);
  const out = saved();
  assert.equal(out.sourcePostRef, B);
  assert.equal(out.destination, B);
  assert.equal(out.sourcePostId, '', 'the request must not still name the picked post');
  assert.equal(out.sourcePostPlatform, '');
  assert.ok(Object.prototype.hasOwnProperty.call(out, 'sourcePostId'), 'the cleared id is sent so the saved request drops it');
});

check('#1 typing the link key by key ends on one post', () => {
  setDraft(picked);
  for (let i = 1; i <= B.length; i++) setField('sourcePostRef', B.slice(0, i));
  const out = saved();
  assert.equal(out.sourcePostRef, B);
  assert.equal(out.sourcePostId, '');
  assert.equal(out.sourcePostPlatform, '');
});

check('#1 the same link set again keeps the picked post', () => {
  setDraft(picked);
  setField('sourcePostRef', A);
  const out = saved();
  assert.equal(out.sourcePostId, '1000_111');
  assert.equal(out.sourcePostPlatform, 'fb');
  assert.equal(out.sourcePostRef, A);
});

check('#1 other fields leave the picked post alone, and a draft without one sends no id', () => {
  setDraft(picked);
  setField('headline', 'Hello');
  assert.equal(saved().sourcePostId, '1000_111');
  setDraft({ boostType: 'boost_post', sourcePostRef: A, destination: A });
  setField('sourcePostRef', B);
  assert.ok(!Object.prototype.hasOwnProperty.call(saved(), 'sourcePostId'));
});

console.log(failed ? `\n${failed} checks failed` : '\nall checks passed');
process.exit(failed ? 1 : 0);
