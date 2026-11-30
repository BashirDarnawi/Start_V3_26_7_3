#!/usr/bin/env node
/**
 * Bug hunt s05 (src-studio-77#1): the classic builder's Audience step split the Locations,
 * Languages and Interests boxes on the ASCII comma only. An Arabic keyboard's comma key types
 * U+060C '،', and the Arabic hint under the box says to separate the places with a comma, so an
 * Arabic list became ONE entry. Security.sanitizeInput then cut that entry to 80 characters:
 * every place past the 80th character was lost without a word, and Save/Submit sent the cut list.
 *
 * Loads the authoritative src/ files (the main manifest, then the studio.js lazy list in order),
 * never the generated bundles. Prints each check; exits 1 when one fails.
 *
 * Run: node scripts/bughunt/studio-audience-arabic-comma.test.js
 */
'use strict';
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('node:vm');

const { sandbox, state, run } = require('../helpers/load-browser-source.js')();
const root = path.resolve(__dirname, '../..');
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'src', 'manifest.json'), 'utf8'));
for (const file of manifest.lazy['studio.js']) {
  vm.runInContext(fs.readFileSync(path.join(root, 'src', file), 'utf8'), sandbox, { filename: `src/${file}` });
}
// The fake document has no innerHTML, so the real escapeHtml cannot run here: plain escaping instead.
run('Security').escapeHtml = value => (value === null || value === undefined ? '' : String(value)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;'));

let failed = 0;
function check(name, fn) {
  try {
    fn();
    console.log(`  ok    ${name}`);
  } catch (error) {
    failed += 1;
    console.log(`  FAIL  ${name}\n        ${String(error && error.message ? error.message : error).split('\n').join('\n        ')}`);
  }
}

// Values cross the vm boundary as JSON, so deepEqual compares plain arrays of this realm.
const read = code => JSON.parse(run(`JSON.stringify(${code})`));
const freshDraft = () => run('_adsStudioDraft = newAdsStudioDraft()');
const typeInto = (field, text) => run(`adsStudioSetListField(${JSON.stringify(field)}, ${JSON.stringify(text)})`);

state.language = 'ar';
const CITIES = ['طرابلس', 'بنغازي', 'مصراتة', 'الزاوية', 'زليتن', 'الخمس', 'سرت', 'سبها', 'البيضاء', 'درنة', 'طبرق', 'غريان'];
const TYPED_CITIES = CITIES.join('، ');  // what an Arabic keyboard types: U+060C, then a space
const INTERESTS = ['التسوق عبر الإنترنت', 'الموضة', 'التكنولوجيا', 'العناية بالبشرة', 'المطاعم', 'السفر', 'الرياضة', 'السيارات', 'العطور'];

check('the case is real: in Arabic the Audience step asks for the places separated by a comma', () => {
  freshDraft();
  const html = run('renderAdsStudioAudienceStep()');
  assert.ok(html.includes('افصل بين المواقع بفاصلة.'), 'the Arabic hint under Cities or countries');
  for (const field of ['locations', 'languages', 'interests']) {
    assert.ok(html.includes(`oninput="adsStudioSetListField('${field}', this.value)"`), `the ${field} box is read by adsStudioSetListField`);
  }
  assert.equal(TYPED_CITIES.length, 84, 'the reported list: 12 cities, 84 characters');
});

check('12 cities typed with the Arabic comma are 12 locations: none merged, cut or lost', () => {
  freshDraft();
  typeInto('locations', TYPED_CITIES);
  const locations = read('_adsStudioDraft.locations');
  assert.ok(locations.includes('غريان'), `the 12th city survives; got ${JSON.stringify(locations)}`);
  assert.ok(locations.every(item => !item.includes('،')), 'no entry still holds an Arabic comma');
  assert.deepEqual(locations, CITIES);
});

check('Save and Submit send all 12 places (sanitizedAdsStudioDraft)', () => {
  freshDraft();
  typeInto('locations', TYPED_CITIES);
  assert.deepEqual(read('sanitizedAdsStudioDraft().locations'), CITIES);
});

check('interests typed with the Arabic comma are separate interests, sent whole', () => {
  freshDraft();
  typeInto('interests', INTERESTS.join('، '));
  assert.deepEqual(read('_adsStudioDraft.interests'), INTERESTS);
  assert.deepEqual(read('sanitizedAdsStudioDraft().interests'), INTERESTS);
});

check('languages typed with the Arabic comma are separate languages', () => {
  freshDraft();
  typeInto('languages', 'العربية، الإنجليزية');
  assert.deepEqual(read('_adsStudioDraft.languages'), ['العربية', 'الإنجليزية']);
  assert.deepEqual(read('sanitizedAdsStudioDraft().languages'), ['العربية', 'الإنجليزية']);
});

check('no space after the comma, both commas in one list, and empty pieces', () => {
  freshDraft();
  typeInto('locations', 'طرابلس،بنغازي, مصراتة ،، Misrata,');
  assert.deepEqual(read('_adsStudioDraft.locations'), ['طرابلس', 'بنغازي', 'مصراتة', 'Misrata']);
  typeInto('locations', 'طرابلس، ');  // half-typed: the next city is still to come
  assert.deepEqual(read('_adsStudioDraft.locations'), ['طرابلس']);
});

check('English lists with the ASCII comma read exactly as before', () => {
  state.language = 'en';
  try {
    freshDraft();
    typeInto('locations', 'Libya, Tripoli, Benghazi');
    assert.deepEqual(read('_adsStudioDraft.locations'), ['Libya', 'Tripoli', 'Benghazi']);
    typeInto('languages', 'Arabic,English');
    assert.deepEqual(read('_adsStudioDraft.languages'), ['Arabic', 'English']);
    typeInto('interests', 'Online shopping, Fashion, Technology');
    assert.deepEqual(read('_adsStudioDraft.interests'), ['Online shopping', 'Fashion', 'Technology']);
    typeInto('locations', '');
    assert.deepEqual(read('_adsStudioDraft.locations'), []);
  } finally {
    state.language = 'ar';
  }
});

check('the per-field limits still hold with Arabic commas: 25 places, 20 languages, 50 interests (the server\'s)', () => {
  freshDraft();
  const many = Array.from({ length: 60 }, (_, i) => `مدينة ${i + 1}`);
  typeInto('locations', many.join('، '));
  assert.deepEqual(read('_adsStudioDraft.locations'), many.slice(0, 25));
  typeInto('languages', many.join('، '));
  assert.deepEqual(read('_adsStudioDraft.languages'), many.slice(0, 20));
  typeInto('interests', many.join('، '));
  assert.deepEqual(read('_adsStudioDraft.interests'), many.slice(0, 50));
});

check('a saved entry that holds an Arabic comma is shown and sent as it is until the box is typed in', () => {
  // Stored drafts and requests are never rewritten on read (docs/DATA_COMPATIBILITY.md): only new typing splits.
  freshDraft();
  run(`_adsStudioDraft.locations = ${JSON.stringify(['طرابلس، بنغازي'])}`);
  assert.ok(run('renderAdsStudioAudienceStep()').includes('value="طرابلس، بنغازي"'), 'the box shows the saved text');
  assert.deepEqual(read('sanitizedAdsStudioDraft().locations'), ['طرابلس، بنغازي']);
});

if (failed) {
  console.log(`${failed} check(s) failed.`);
  process.exit(1);
}
console.log('All checks passed.');
