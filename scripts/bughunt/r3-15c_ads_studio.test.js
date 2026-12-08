/**
 * Round-3 regression checks for src/systems/ads_studio/15c-ads-studio.js.
 *
 * Drives the REAL src/ functions (the classic Ads Studio wizard's draft).
 *
 *  #1 A "Boost a post" request reopened and given a new pasted post link no
 *     longer keeps the OLD post as its destination: the destination that was
 *     only the old post link is dropped, so saving derives it from the new
 *     link. A destination the customer really typed (a different link) stays.
 *
 * Run: node scripts/bughunt/r3-15c_ads_studio.test.js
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
const setDraft = draft => run(`_adsStudioDraft = Object.assign(newAdsStudioDraft(), ${JSON.stringify(draft)}); _adsStudioDraft`);
const setField = (field, value) => run('adsStudioSetDraftField')(field, value);
const saved = () => JSON.parse(JSON.stringify(run('sanitizedAdsStudioDraft')()));

let failed = 0;
function check(name, fn) {
  try { fn(); console.log(`ok   ${name}`); }
  catch (error) { failed++; console.log(`FAIL ${name}\n     ${error.message}`); }
}

check('#1 a new pasted post link replaces a destination that was only the old post link', () => {
  // As reopened by startAdsStudioCampaign(): the first save stored destination = the post link.
  setDraft({ boostType: 'boost_post', sourcePostRef: A, destination: A });
  setField('sourcePostRef', B);
  const out = saved();
  assert.equal(out.sourcePostRef, B);
  assert.equal(out.destination, B, 'the request must open the new post, not the old one');
});

check('#1 typing the link key by key still ends on the new post', () => {
  setDraft({ boostType: 'boost_post', sourcePostRef: A, destination: A });
  for (let i = 1; i <= B.length; i++) setField('sourcePostRef', B.slice(0, i));
  assert.equal(saved().destination, B);
});

check('#1 a destination that is not the old post link is kept', () => {
  const site = 'https://example.com/offer';
  setDraft({ boostType: 'boost_post', sourcePostRef: A, destination: site });
  setField('sourcePostRef', B);
  const out = saved();
  assert.equal(out.sourcePostRef, B);
  assert.equal(out.destination, site);
});

check('#1 other fields and a non-post request leave the destination alone', () => {
  setDraft({ boostType: 'boost_post', sourcePostRef: A, destination: A });
  setField('headline', 'Hello');
  assert.equal(run('_adsStudioDraft').destination, A);
  setDraft({ boostType: 'boost_page', sourcePostRef: A, destination: A });
  setField('sourcePostRef', B);
  assert.equal(run('_adsStudioDraft').destination, A);
});

console.log(failed ? `\n${failed} checks failed` : '\nall checks passed');
process.exit(failed ? 1 : 0);
