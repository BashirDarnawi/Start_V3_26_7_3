#!/usr/bin/env node
/**
 * Bug hunt u9 (misc leftovers).
 *
 * #2 assets/ads-workspace.css: from 901px the Studio rail (.studio-v2-nav) is sticky at a plain 88px. In the
 *    packaged apps style.css pins the sticky .studio-v2-header at var(--app-safe-top), so the header ends at
 *    88px plus that inset and the rail slid under it (an iPad in landscape). The desk box beside it already
 *    sticks at calc(88px + var(--app-safe-top, 0px)).
 * #3 The classic Studio Audience step (15c adsStudioSetListField and sanitizedAdsStudioDraft) kept at most 25
 *    interests and cut every place and interest at 80 characters, without a word, though the server
 *    (server/systems/ads_studio/ad_campaign_fields.py) takes 25 places of 160, 20 languages of 80 and
 *    50 interests of 120. The comment called the client's numbers "the server's limits".
 * (#1, restore-encrypted-backup.py, is in server/test_bug_hunt_misc_leftovers.py.)
 *
 * Loads the authoritative src/ files (the main manifest, then the studio.js lazy list in order), never the
 * generated bundles. Node built-ins only; prints each check and exits 1 when one fails.
 */
'use strict';
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('node:vm');

const { sandbox, state, run } = require('../helpers/load-browser-source.js')();
const root = path.resolve(__dirname, '../..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
const manifest = JSON.parse(read('src/manifest.json'));
for (const file of manifest.lazy['studio.js']) {
  vm.runInContext(read(`src/${file}`), sandbox, { filename: `src/${file}` });
}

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

// The declarations of `selector` inside the first `@media (<query>) {` block of a stylesheet (comments removed).
function ruleInMedia(css, query, selector) {
  const text = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const start = text.indexOf(`@media (${query}) {`);
  assert.ok(start >= 0, `no @media (${query}) block`);
  let depth = 0;
  let end = start;
  for (let i = text.indexOf('{', start); i < text.length; i++) {
    if (text[i] === '{') depth++;
    else if (text[i] === '}' && --depth === 0) { end = i; break; }
  }
  const block = text.slice(text.indexOf('{', start) + 1, end);
  const match = block.match(new RegExp(`(?:^|[}\\s])${selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\{([^}]*)\\}`));
  assert.ok(match, `no ${selector} rule in @media (${query})`);
  return Object.fromEntries(match[1].split(';').map(part => part.split(':')).filter(pair => pair.length >= 2)
    .map(([key, ...value]) => [key.trim(), value.join(':').trim()]));
}

// ---------------------------------------------------------------- #2 the Studio rail clears the app's header
const ADS_CSS = read('assets/ads-workspace.css');
const STYLE_CSS = read('style.css');

check('#2 the case is real: in the apps the sticky Studio header sits at the safe-area inset', () => {
  assert.match(STYLE_CSS, /body\.platform-ios \.studio-v2-header,\s*body\.platform-android \.studio-v2-header \{ top: var\(--app-safe-top\); \}/);
  assert.match(ADS_CSS, /\.studio-v2-header \{ position: sticky; top: 0; z-index: 30;/);
});

check('#2 from 901px the rail sticks below the header plus the safe-area inset, like the desk box', () => {
  const rail = ruleInMedia(ADS_CSS, 'min-width: 901px', '.studio-v2-nav');
  assert.equal(rail.position, 'sticky');
  assert.equal(rail.top, 'calc(88px + var(--app-safe-top, 0px))');
  const desk = ruleInMedia(ADS_CSS, 'min-width: 900px', '.studio-desk-detail:not([data-status="gone"]) > :is(.studio-desk-decision, .studio-desk-outcome)');
  assert.equal(desk.top, rail.top, 'the rail and the desk box stop at the same line');
});

// ---------------------------------------------------------------- #3 the classic Audience lists keep what the server takes
const values = code => JSON.parse(run(`JSON.stringify(${code})`));
const freshDraft = () => run('_adsStudioDraft = newAdsStudioDraft()');
const typeInto = (field, text) => run(`adsStudioSetListField(${JSON.stringify(field)}, ${JSON.stringify(text)})`);
state.language = 'en';

check('#3 the server limits: 25 places of 160, 20 languages of 80, 50 interests of 120 characters', () => {
  const server = read('server/systems/ads_studio/ad_campaign_fields.py');
  assert.match(server, /\("locations", 25, 160\),\s*\("languages", 20, 80\),\s*\("interests", 50, 120\),/);
});

check('#3 50 interests are kept and sent; the 51st is not', () => {
  freshDraft();
  const many = Array.from({ length: 60 }, (_, i) => `Interest ${i + 1}`);
  typeInto('interests', many.join(', '));
  assert.deepEqual(values('_adsStudioDraft.interests'), many.slice(0, 50));
  assert.deepEqual(values('sanitizedAdsStudioDraft().interests'), many.slice(0, 50));
});

check('#3 an interest of 120 characters and a place of 160 are kept whole and sent whole', () => {
  freshDraft();
  const interest = 'I'.repeat(119) + 'Z';
  const place = 'P'.repeat(159) + 'Z';
  typeInto('interests', interest);
  typeInto('locations', place);
  assert.deepEqual(values('_adsStudioDraft.interests'), [interest]);
  assert.deepEqual(values('_adsStudioDraft.locations'), [place]);
  assert.deepEqual(values('sanitizedAdsStudioDraft().interests'), [interest]);
  assert.deepEqual(values('sanitizedAdsStudioDraft().locations'), [place]);
});

check('#3 past the server limits the lists stop where the server would refuse', () => {
  freshDraft();
  const many = Array.from({ length: 30 }, (_, i) => `Item ${i + 1}`);
  typeInto('locations', many.join(', '));
  typeInto('languages', many.join(', '));
  assert.equal(values('_adsStudioDraft.locations').length, 25);
  assert.equal(values('_adsStudioDraft.languages').length, 20);
  typeInto('languages', 'L'.repeat(100));
  assert.deepEqual(values('_adsStudioDraft.languages'), ['L'.repeat(80)]);
  typeInto('interests', 'I'.repeat(130));
  assert.deepEqual(values('_adsStudioDraft.interests'), ['I'.repeat(120)]);
  // A stored draft over the limits is cut on send to what the server takes (it refuses a longer list).
  run(`_adsStudioDraft.locations = ${JSON.stringify(many)}; _adsStudioDraft.languages = ${JSON.stringify(many)}`);
  assert.equal(values('sanitizedAdsStudioDraft().locations').length, 25);
  assert.equal(values('sanitizedAdsStudioDraft().languages').length, 20);
});

check('#3 platforms and genders are sent as before', () => {
  freshDraft();
  run('_adsStudioDraft.platforms = ["facebook", "instagram"]; _adsStudioDraft.genders = ["all"]');
  assert.deepEqual(values('sanitizedAdsStudioDraft().platforms'), ['facebook', 'instagram']);
  assert.deepEqual(values('sanitizedAdsStudioDraft().genders'), ['all']);
});

if (failed) {
  console.log(`${failed} check(s) failed.`);
  process.exit(1);
}
console.log('All checks passed.');
