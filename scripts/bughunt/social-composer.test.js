#!/usr/bin/env node
// The classic Social Studio composer (15f, the only post editor: the v2 Posts screen hands over to it), bughunt
// group s07-social-composer:
//   src-studio-79#3  a post that names a page unlinked since: the editor shows that page as "Page removed" and it
//                    can be taken off, so the post can be saved again (the server refuses every save naming it);
//                    nothing is dropped behind the user's back, and nothing is called removed before the pages load.
//   src-studio-79#2  the Rule select never shows one rule while another one (or none) is saved for the post.
//   src-studio-79#6  a rule's on/off switch is named by the rule's name escaped once, never twice.
// The authoritative sources run in a node:vm sandbox: scripts/helpers/load-browser-source.js (every startup file
// of src/manifest.json) plus the studio.js lazy files in manifest order. apiJson is scripted below like the server
// (its page check included); nothing leaves the process. Run: node scripts/bughunt/social-composer.test.js
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const loadBrowserSource = require('../helpers/load-browser-source.js');

const ROOT = path.join(__dirname, '..', '..');
const MANIFEST = JSON.parse(fs.readFileSync(path.join(ROOT, 'src', 'manifest.json'), 'utf8'));
const STUDIO_SOURCES = MANIFEST.lazy['studio.js'].map(file => [file, fs.readFileSync(path.join(ROOT, 'src', file), 'utf8')]);
const PHOTO = 'data:image/png;base64,iVBORw0KGgo=';
const PAGE_A = { id: 'spg_A', name: 'Page A', platform: 'fb' };
const PG_FB = { id: 'pg_fb', name: 'Shop FB', platform: 'fb' };
const PG_IG = { id: 'pg_ig', name: 'Shop IG', platform: 'ig' };
const RULE_FB = { id: 'rule_fb', name: 'FB thanks', platform: 'fb', enabled: true };
const RULE_IG = { id: 'rule_ig', name: 'IG price', platform: 'ig', enabled: true };

let failures = 0;
async function check(name, fn) {
  try {
    await fn();
    console.log(`  PASS  ${name}`);
  } catch (error) {
    failures++;
    console.log(`  FAIL  ${name}\n        ${String((error && error.message) || error).split('\n').join('\n        ')}`);
  }
}

// One sandbox per check. `pages` is what the screen loaded (_social.pages); `serverPages` the pages the server
// still has linked (defaults to the same list): a post naming any other page is refused like _clean_post does.
function fixture({ pages = [], serverPages = pages, rules = [], posts = [], full = [], language = 'en' } = {}) {
  const f = loadBrowserSource();
  for (const [file, source] of STUDIO_SOURCES) f.run(`//# sourceURL=src/${file}\n${source}`);
  // The browser's textContent -> innerHTML escaping plus the app's quote escaping (02-security.js escapeHtml);
  // the loader's fake document has no innerHTML.
  f.run('Security').escapeHtml = value => (value === null || value === undefined ? '' : String(value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;'));
  f.state.currentView = 'ads-studio';
  f.state.language = language;
  f.sandbox.socialStudioAvailable = () => true;
  f.sandbox.socialStudioEnsureLoaded = async () => {};
  f.sandbox.socialRefreshNow = () => {};
  const notes = [];
  f.sandbox.showNotification = (title, message, type) => { notes.push({ title: String(title), message: String(message), type }); };
  const calls = [];
  const linked = new Set(serverPages.map(page => page.id));
  const stored = new Map(full.map(post => [post.id, post]));
  f.sandbox.apiJson = async (url, options = {}) => {
    const method = options.method || 'GET';
    const body = options.body ? JSON.parse(JSON.stringify(options.body)) : null;
    calls.push({ url, method, body });
    const id = decodeURIComponent((url.match(/^\/api\/social-studio\/posts\/([^/]+)/) || [])[1] || '');
    if (method === 'GET' && stored.has(id)) return { post: stored.get(id) };
    if ((method === 'POST' && url === '/api/social-studio/posts') || method === 'PATCH') {
      const gone = (body.pageIds || []).find(pageId => !linked.has(pageId));
      if (gone) throw Object.assign(new Error('refused'), { status: 400, payload: { detail: `Page ${gone} is not linked to this account` } });
      return { post: { ...(stored.get(id) || {}), ...body, id: id || 'sp_new', status: body.status } };
    }
    if (method === 'POST' && url.endsWith('/publish')) return { post: { id, status: 'published' } };
    throw new Error(`unexpected ${method} ${url}`);
  };
  f.sandbox.__seed = JSON.parse(JSON.stringify({ pages, rules, posts }));
  f.run("_social.forUser = 'admin'; _social.pages = __seed.pages; _social.rules = __seed.rules; _social.posts = __seed.posts; _social.loadedAt = Date.now();");
  const json = expr => JSON.parse(f.run(`JSON.stringify(${expr})`));
  const html = () => String(f.run('renderSocialComposer()'));
  const writes = () => calls.filter(call => call.method === 'PATCH' || (call.method === 'POST' && call.url === '/api/social-studio/posts'));
  // A new post as "+ New post" opens it (the first linked page ticked), with a caption and one photo.
  const compose = () => f.run(`_social.composer = socialNewComposer(); _social.composer.caption = 'Hello'; _social.composer.media = ['${PHOTO}']; _social.screen = 'compose';`);
  return { ...f, notes, calls, json, html, writes, compose };
}

function decodeEntities(text) {
  return String(text).replace(/&(#\d+|#x[0-9a-f]+|amp|lt|gt|quot|apos);/gi, (_, name) => {
    const key = name.toLowerCase();
    if (key === 'amp') return '&';
    if (key === 'lt') return '<';
    if (key === 'gt') return '>';
    if (key === 'quot') return '"';
    if (key === 'apos') return "'";
    return String.fromCodePoint(key[1] === 'x' ? parseInt(key.slice(2), 16) : parseInt(key.slice(1), 10));
  });
}

// The composer's chip for one page id (the button whose tap toggles it), '' when there is none.
function pageChip(markup, pageId) {
  const match = markup.match(new RegExp(`<button\\b[^>]*onclick="socialComposerTogglePage\\('${pageId}'\\)"[^>]*>[\\s\\S]*?</button>`));
  return match ? match[0] : '';
}

// The option a browser shows in the single <select id="social-post-rule">: the last option marked selected, else
// the first one that is not disabled (the HTML selectedness algorithm). null while the select is not drawn.
function shownRule(markup) {
  const select = markup.match(/<select id="social-post-rule"[^>]*>([\s\S]*?)<\/select>/);
  if (!select) return null;
  const options = [...select[1].matchAll(/<option\b([^>]*)>([\s\S]*?)<\/option>/g)].map(([, attrs, label]) => ({
    value: decodeEntities((attrs.match(/\bvalue="([^"]*)"/) || [null, ''])[1]),
    selected: /\sselected\b/.test(` ${attrs}`),
    disabled: /\sdisabled\b/.test(` ${attrs}`),
    label: decodeEntities(label.replace(/<[^>]*>/g, '')).trim()
  }));
  const marked = options.filter(option => option.selected);
  return marked.length ? marked[marked.length - 1] : (options.find(option => !option.disabled) || options[0] || null);
}

// Save with `action` and compare what the select showed with what reached the server: either the shown rule is the
// one saved, or nothing was sent, the editor said why, and the select showed that no rule is chosen.
async function saveShowsWhatIsSaved(f, action) {
  const shown = shownRule(f.html());
  const before = f.writes().length;
  const notesBefore = f.notes.length;
  await f.sandbox.socialComposerSave(action);
  const write = f.writes()[before];
  assert.ok(shown, 'the Rule select is on the screen');
  if (write) {
    assert.equal(write.body.autoReplyRuleId, shown.value, `the select shows "${shown.label}" (${shown.value || 'no rule'}) but "${write.body.autoReplyRuleId || 'no rule'}" was saved for the post`);
    return { shown, write };
  }
  assert.equal(shown.value, '', `nothing was saved, yet the select showed the rule "${shown.label}" as chosen`);
  const note = f.notes[notesBefore];
  assert.ok(note && note.type === 'warning' && /\brule\b/i.test(note.message), `the editor says a rule is to be chosen: ${JSON.stringify(f.notes.slice(notesBefore))}`);
  return { shown, write: null, note };
}

async function main() {
  console.log('Social Studio composer (s07-social-composer)');

  // ---------------------------------------------------------------- src-studio-79#3: a page unlinked since
  const unlinkedPost = { id: 'sp_1', status: 'failed', caption: 'Hello', pageIds: ['spg_A', 'spg_B'], mediaCount: 0, autoReplyRuleId: '',
    lastError: 'This page is no longer linked to the account.', errorClass: 'invalid' };
  const unlinkedFull = { ...unlinkedPost, media: [] };
  const unlinkedFixture = (extra = {}) => fixture({ pages: [PAGE_A], posts: [unlinkedPost], full: [unlinkedFull], ...extra });

  await check('#3 editing a post that names an unlinked page keeps every page id and shows the unlinked one as a ticked "Page removed" chip', async () => {
    const f = unlinkedFixture();
    await f.sandbox.socialEditPost('sp_1');
    assert.equal(f.run('_social.screen'), 'compose');
    assert.deepEqual(f.json('_social.composer.pageIds'), ['spg_A', 'spg_B'], 'nothing is dropped behind the user\'s back');
    const markup = f.html();
    assert.match(pageChip(markup, 'spg_A'), /aria-pressed="true"/, 'the linked page stays ticked');
    const removed = pageChip(markup, 'spg_B');
    assert.ok(removed, 'the unlinked page has a chip, so it can be seen and taken off (before: no chip at all)');
    assert.match(removed, /Page removed/);
    assert.match(removed, /aria-pressed="true"/, 'it is on the post until it is tapped');
  });

  await check('#3 a save with the unlinked page still on the post is stopped in the editor with what to tap, nothing is sent', async () => {
    const f = unlinkedFixture();
    await f.sandbox.socialEditPost('sp_1');
    for (const action of ['now', 'draft']) {
      const before = f.notes.length;
      await f.sandbox.socialComposerSave(action);
      assert.equal(f.writes().length, 0, `${action}: before the fix the PATCH carried spg_B and the server refused it: ${JSON.stringify(f.notes.slice(before))}`);
      const note = f.notes[before];
      assert.ok(note && note.type === 'warning' && /Page removed/.test(note.message), `${action}: ${JSON.stringify(note)}`);
    }
    assert.equal(f.run('_social.screen'), 'compose');
  });

  await check('#3 tapping "Page removed" takes the page off; the post then saves on the linked page and is published', async () => {
    const f = unlinkedFixture();
    await f.sandbox.socialEditPost('sp_1');
    f.sandbox.socialComposerTogglePage('spg_B');
    assert.deepEqual(f.json('_social.composer.pageIds'), ['spg_A']);
    assert.equal(pageChip(f.html(), 'spg_B'), '', 'the removed page leaves the screen with the post');
    assert.equal(f.run('socialComposerValidate()'), '');
    await f.sandbox.socialComposerSave('now');
    assert.equal(f.writes().length, 1, JSON.stringify(f.notes));
    assert.equal(f.writes()[0].method, 'PATCH');
    assert.equal(f.writes()[0].url, '/api/social-studio/posts/sp_1');
    assert.deepEqual(f.writes()[0].body.pageIds, ['spg_A']);
    assert.ok(f.calls.some(call => call.url === '/api/social-studio/posts/sp_1/publish'));
    assert.equal(f.run('_social.screen'), 'post-done');
  });

  await check('#3 unticking and ticking the linked page again does not sneak the unlinked page through', async () => {
    const f = unlinkedFixture();
    await f.sandbox.socialEditPost('sp_1');
    f.sandbox.socialComposerTogglePage('spg_A');
    f.sandbox.socialComposerTogglePage('spg_A');
    await f.sandbox.socialComposerSave('draft');
    assert.equal(f.writes().length, 0, `the PATCH still named spg_B: ${JSON.stringify(f.writes())}`);
    assert.ok(pageChip(f.html(), 'spg_B'), 'it is still shown as removed');
  });

  await check('#3 in Arabic the chip and the reason are Arabic', async () => {
    const f = unlinkedFixture({ language: 'ar' });
    await f.sandbox.socialEditPost('sp_1');
    const removed = pageChip(f.html(), 'spg_B');
    assert.ok(removed.includes('الصفحة أُزيلت'), removed || 'no chip');
    assert.ok(!/Page removed/.test(removed));
    const problem = String(f.run('socialComposerValidate()'));
    assert.ok(/[؀-ۿ]/.test(problem) && !/[A-Za-z]{3}/.test(problem), `the reason in Arabic only: ${JSON.stringify(problem)}`);
  });

  await check('#3 before the pages list is in (a failed load), no page is called removed, nothing is dropped and the server decides', async () => {
    const f = unlinkedFixture({ pages: [], serverPages: [PAGE_A, { id: 'spg_B', name: 'Page B', platform: 'fb' }] });
    await f.sandbox.socialEditPost('sp_1');
    const markup = f.html();
    assert.ok(!/Page removed/.test(markup), 'every page would look removed');
    assert.deepEqual(f.json('_social.composer.pageIds'), ['spg_A', 'spg_B']);
    assert.equal(f.run('socialComposerValidate()'), '');
    await f.sandbox.socialComposerSave('draft');
    assert.equal(f.writes().length, 1, JSON.stringify(f.notes));
    assert.deepEqual(f.writes()[0].body.pageIds, ['spg_A', 'spg_B'], 'sent as stored');
  });

  // ---------------------------------------------------------------- src-studio-79#2: the Rule select
  await check('#2 auto-reply switched on with the Facebook page, then Instagram ticked instead: the select never shows the IG rule while the FB rule is saved', async () => {
    const f = fixture({ pages: [PG_FB, PG_IG], rules: [RULE_FB, RULE_IG] });
    f.compose();
    f.sandbox.socialComposerToggleAutoReply();
    assert.equal(f.run('_social.composer.autoReplyRuleId'), 'rule_fb', 'switching it on picks the first listed rule');
    f.sandbox.socialComposerTogglePage('pg_fb');
    f.sandbox.socialComposerTogglePage('pg_ig');
    const { write } = await saveShowsWhatIsSaved(f, 'now');
    if (!write) {
      // Choosing the shown rule saves exactly that rule.
      f.sandbox.socialComposerSet('autoReplyRuleId', 'rule_ig');
      const second = await saveShowsWhatIsSaved(f, 'now');
      assert.ok(second.write, JSON.stringify(f.notes));
      assert.equal(second.write.body.autoReplyRuleId, 'rule_ig');
      assert.deepEqual(second.write.body.pageIds, ['pg_ig']);
    }
  });

  await check('#2 switching auto-reply off and on again lands on a rule the select lists, and that rule is saved', async () => {
    const f = fixture({ pages: [PG_FB, PG_IG], rules: [RULE_FB, RULE_IG] });
    f.compose();
    f.sandbox.socialComposerToggleAutoReply();
    f.sandbox.socialComposerTogglePage('pg_fb');
    f.sandbox.socialComposerTogglePage('pg_ig');
    f.sandbox.socialComposerToggleAutoReply();
    f.sandbox.socialComposerToggleAutoReply();
    assert.equal(f.run('_social.composer.autoReplyRuleId'), 'rule_ig', 'before the fix the hidden FB rule stayed');
    const { shown, write } = await saveShowsWhatIsSaved(f, 'draft');
    assert.equal(shown.value, 'rule_ig');
    assert.ok(write, JSON.stringify(f.notes));
  });

  await check('#2 no rule for the first page\'s platform, then an Instagram rule listed: the select never shows it while no rule is saved', async () => {
    const f = fixture({ pages: [PG_FB, PG_IG], rules: [RULE_IG] });
    f.compose();
    f.sandbox.socialComposerToggleAutoReply();
    assert.equal(f.run('_social.composer.autoReplyRuleId'), '');
    assert.equal(shownRule(f.html()), null, 'no rule for Facebook: no select');
    f.sandbox.socialComposerTogglePage('pg_ig');
    f.sandbox.socialComposerTogglePage('pg_fb');
    await saveShowsWhatIsSaved(f, 'now');
  });

  await check('#2 editing a post whose rule was switched off since: the select shows that no rule is chosen, never another rule, until one is chosen', async () => {
    const offRule = { id: 'rule_off', name: 'Old offer', platform: 'fb', enabled: false };
    const post = { id: 'sp_2', status: 'scheduled', caption: 'Soon', pageIds: ['pg_fb'], mediaCount: 0, autoReplyRuleId: 'rule_off', scheduledAt: '2099-01-01T10:00:00Z' };
    const f = fixture({ pages: [PG_FB], rules: [offRule, RULE_FB], posts: [post], full: [{ ...post, media: [] }] });
    await f.sandbox.socialEditPost('sp_2');
    assert.equal(f.run('_social.composer.autoReply'), true);
    const first = await saveShowsWhatIsSaved(f, 'schedule');
    if (!first.write) {
      assert.match(first.shown.label, /rule/i, `the shown choice says to choose a rule: ${JSON.stringify(first.shown)}`);
      f.sandbox.socialComposerSet('autoReplyRuleId', 'rule_fb');
      const second = await saveShowsWhatIsSaved(f, 'schedule');
      assert.ok(second.write, JSON.stringify(f.notes));
      assert.equal(second.write.body.autoReplyRuleId, 'rule_fb');
    }
  });

  await check('#2 unchanged: auto-reply off saves no rule, and a listed rule is saved as chosen', async () => {
    let f = fixture({ pages: [PG_FB], rules: [RULE_FB] });
    f.compose();
    await f.sandbox.socialComposerSave('draft');
    assert.equal(f.writes().length, 1, JSON.stringify(f.notes));
    assert.equal(f.writes()[0].body.autoReplyRuleId, '');
    f = fixture({ pages: [PG_FB], rules: [RULE_FB] });
    f.compose();
    f.sandbox.socialComposerToggleAutoReply();
    const { shown, write } = await saveShowsWhatIsSaved(f, 'draft');
    assert.equal(shown.value, 'rule_fb');
    assert.ok(write && write.body.autoReplyRuleId === 'rule_fb', JSON.stringify(f.notes));
  });

  await check('#2 rules not loaded (an empty list after a failed load): an edit keeps the post\'s rule as stored, no choice is forced', async () => {
    const post = { id: 'sp_3', status: 'draft', caption: 'Kept', pageIds: ['pg_fb'], mediaCount: 0, autoReplyRuleId: 'rule_fb' };
    const f = fixture({ pages: [PG_FB], rules: [], posts: [post], full: [{ ...post, media: [] }] });
    await f.sandbox.socialEditPost('sp_3');
    await f.sandbox.socialComposerSave('draft');
    assert.equal(f.writes().length, 1, JSON.stringify(f.notes));
    assert.equal(f.writes()[0].body.autoReplyRuleId, 'rule_fb', 'never silently dropped');
  });

  // ---------------------------------------------------------------- src-studio-79#6: the rule switch's name
  await check('#6 the rule switch\'s aria-label is the rule name escaped once (screen readers read the name, not entity text)', async () => {
    const name = 'Price & Ahmed\'s "best" offers';
    const f = fixture({ pages: [PG_FB], rules: [{ id: 'rule_x', name, platform: 'fb', enabled: true }] });
    f.run("_social.platformFilter = 'fb'; _social.screen = '';");
    const markup = String(f.run('renderSocialStudioRepliesTab()'));
    const button = (markup.match(/<button\b[^>]*role="switch"[^>]*onclick="socialToggleRule\('rule_x'\)"[^>]*>/) || [''])[0];
    assert.ok(button, 'the rule switch is drawn');
    const label = (button.match(/\baria-label="([^"]*)"/) || [null, null])[1];
    assert.equal(label, 'Price &amp; Ahmed&#39;s &quot;best&quot; offers', 'escaped exactly once in the HTML');
    assert.equal(decodeEntities(label), name, 'the accessible name after HTML parsing');
    assert.ok(markup.includes('>Price &amp; Ahmed&#39;s &quot;best&quot; offers</span>'), 'the visible name stays escaped once');
  });

  console.log(failures ? `\n${failures} check(s) failed.` : '\nAll checks passed.');
  process.exit(failures ? 1 : 0);
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
