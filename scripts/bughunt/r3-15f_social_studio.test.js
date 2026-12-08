/**
 * Round-3 regression checks for src/systems/ads_studio/15f-social-studio.js.
 *
 * Drives the REAL src/ functions (the classic reply-rule editor's draft).
 *
 *  #1 A "Chosen posts" rule whose platform is switched no longer keeps the
 *     ticked posts of the other platform: they are hidden by the switch, so
 *     they are dropped, "Choose at least one post" is asked, and a rule that
 *     could never fire is not saved. A post on both platforms stays ticked.
 *
 * Run: node scripts/bughunt/r3-15f_social_studio.test.js
 */
const assert = require('node:assert/strict');
const loadBrowserSource = require('../helpers/load-browser-source.js');

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// 15f is a lazy studio.js file: the startup files load first, then the studio.js files in manifest order.
const { run, sandbox } = loadBrowserSource();
const ROOT = path.join(__dirname, '..', '..');
const MANIFEST = JSON.parse(fs.readFileSync(path.join(ROOT, 'src', 'manifest.json'), 'utf8'));
for (const file of MANIFEST.lazy['studio.js']) vm.runInContext(fs.readFileSync(path.join(ROOT, 'src', file), 'utf8'), sandbox, { filename: file });
sandbox.render = () => {};
const social = run('_social');
social.pages = [{ id: 'pg-fb', platform: 'fb', name: 'Shop' }, { id: 'pg-ig', platform: 'ig', name: 'shop.ig' }];
social.posts = [
  { id: 'P-fb', status: 'published', pageIds: ['pg-fb'], caption: 'Facebook only' },
  { id: 'P-ig', status: 'scheduled', pageIds: ['pg-ig'], caption: 'Instagram only' },
  { id: 'P-both', status: 'published', pageIds: ['pg-fb', 'pg-ig'], caption: 'Both' }
];
const choose = (field, value) => run('socialRuleChoose')(field, value);
const begin = (extra) => { social.ruleDraft = Object.assign(run('socialNewRule')(), { name: 'Prices', platform: 'fb', scope: 'chosen', trigger: 'every', publicReply: 'Hello' }, extra); return social.ruleDraft; };
const validate = () => run('socialRuleValidate')();

let failed = 0;
function check(name, fn) {
  try { fn(); console.log(`ok   ${name}`); }
  catch (error) { failed++; console.log(`FAIL ${name}\n     ${error.message}`); }
}

check('#1 switching the platform drops the ticked post that is now hidden', () => {
  const r = begin({ postIds: ['P-fb'] });
  assert.equal(validate(), '');
  choose('platform', 'ig');
  assert.deepEqual(Array.from(r.postIds), []);
  assert.equal(validate(), 'Choose at least one post.', 'a rule naming only a hidden Facebook post must not pass');
});

check('#1 a post published to both platforms stays ticked', () => {
  const r = begin({ postIds: ['P-fb', 'P-both'] });
  choose('platform', 'ig');
  assert.deepEqual(Array.from(r.postIds), ['P-both']);
  assert.equal(validate(), '');
});

check('#1 editing an Instagram rule and switching to Facebook drops its Instagram post', () => {
  const r = begin({ id: 'rule1', platform: 'ig', postIds: ['P-ig'] });
  choose('platform', 'fb');
  assert.deepEqual(Array.from(r.postIds), []);
});

check('#1 choosing the same platform, or another field, keeps every ticked post', () => {
  const r = begin({ postIds: ['P-fb', 'old-post-not-in-the-list'] });
  choose('platform', 'fb');
  choose('trigger', 'keywords');
  choose('scope', 'all');
  choose('scope', 'chosen');
  assert.deepEqual(Array.from(r.postIds), ['P-fb', 'old-post-not-in-the-list']);
});

check('#1 the editor lists the same posts the switch keeps', () => {
  const ids = platform => Array.from(run('socialRuleCandidatePosts')(platform)).map(p => p.id);
  assert.deepEqual(ids('fb'), ['P-fb', 'P-both']);
  assert.deepEqual(ids('ig'), ['P-ig', 'P-both']);
});

console.log(failed ? `\n${failed} checks failed` : '\nall checks passed');
process.exit(failed ? 1 : 0);
