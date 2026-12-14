#!/usr/bin/env node
/**
 * Bug hunt round 5, src/systems/ads_studio/15f-social-studio.js (the classic Social Studio: posts and reply rules).
 *
 * #71 A studio load cut off by leaving the screen or by a manual sync (cancelPendingRequests aborts every read
 *     tied to the navigation signal) counted as loaded: "Some studio data did not load." and a fresh loadedAt
 *     were stored with empty lists and no settings, so for 30 s every draw read nothing and the Posts and
 *     Replies tabs said "No posts here yet", "No rules yet" and "Auto-reply is on" (even when it was paused).
 *     A read the app cancelled by moving on is no failure (15g studioReadCancelled): loadedAt and the error
 *     stay as they were and the next draw reads again. A read that ran past its timeout is still a failure.
 * #72 Composer "Publish now", Back while the publish request ran: its answer was dropped, so a publish that
 *     ended 'failed' (HTTP 200, errorClass rate_limited ...) was never said and the list was not read again.
 *     It is now said as the post card's Publish now says it, and the list reads again.
 * #73 Rule editor, Back while "Delete rule" ran: a refused or failed delete was never said (the rule kept
 *     answering comments), and a delete that went through neither said "Rule deleted" nor read the list again
 *     (the deleted rule stayed listed, its switch answered 404). Both are said now, as the rule save (review
 *     loop r4 #32) and the v2 editor do; only another session stays silent. A deleted rule's editor closes
 *     whichever draft of it is open (Back, then the same rule again), as in the v2 editor; another screen on
 *     show (the composer) is left alone.
 *
 * Loads the authoritative src/ fragments (the main manifest, then the studio.js lazy files in manifest order),
 * never a generated bundle. apiJson is scripted per route like the server; no network, no timers.
 *
 * Run: node scripts/bughunt/r5-15f_social_studio.test.js
 */
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const loadBrowserSource = require('../helpers/load-browser-source.js');

const ROOT = path.resolve(__dirname, '../..');
const MANIFEST = JSON.parse(fs.readFileSync(path.join(ROOT, 'src/manifest.json'), 'utf8'));

let failed = 0;
async function check(name, fn) {
  try { await fn(); console.log(`ok   ${name}`); }
  catch (error) { failed++; console.log(`FAIL ${name}\n     ${process.env.BUGHUNT_STACK ? error.stack : error.message}`); }
}
// Every answer and the promise chains behind it settle before this returns.
const settle = async () => { for (let i = 0; i < 12; i++) await new Promise(resolve => setImmediate(resolve)); };
const clone = value => JSON.parse(JSON.stringify(value));
const abortError = () => Object.assign(new Error('The operation was aborted.'), { name: 'AbortError' });

// What the server holds: auto-reply PAUSED, one post, one rule, one page.
const SERVER = {
  '/settings': { settings: { masterEnabled: false } },
  '/rules': { rules: [{ id: 'rule_a', name: 'Price questions', platform: 'fb', enabled: true, trigger: 'every', publicReply: 'Hi', keywords: [], postIds: [] }] },
  '/pages': { pages: [{ id: 'page_a', name: 'Page A', platform: 'fb', metaPageId: '111' }] },
  '/posts': { posts: [{ id: 'post_a', caption: 'Ramadan offer', status: 'scheduled', scheduledAt: '2030-01-01T10:00:00Z', pageIds: ['page_a'] }] },
  '/stats': { last24h: {} }
};

function fixture({ stubRefresh = false } = {}) {
  const f = loadBrowserSource();
  // apiFetch ties every GET to the navigation signal (getNavigationSignal, 09-api-auth.js); the vm has no
  // AbortController of its own.
  f.sandbox.AbortController = AbortController;
  for (const file of MANIFEST.lazy['studio.js']) {
    vm.runInContext(fs.readFileSync(path.join(ROOT, 'src', file), 'utf8'), f.sandbox, { filename: `src/${file}` });
  }
  // escapeHtml goes through a DOM element; the same escaping without one, so the real screens can be drawn.
  f.run(`Security.escapeHtml = s => (s === null || s === undefined) ? '' : String(s).replace(/&/g, '&amp;')
    .replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');`);
  f.state.serverMode = true;
  f.state.currentView = 'ads-studio';
  f.state.currentUser = { id: 'admin', role: 'Admin', permissions: {}, subscriptions: [] };
  f.state.users = [f.state.currentUser];
  const notes = [];
  f.sandbox.showNotification = (title, message, type) => notes.push({ title: String(title), message: String(message || ''), type });
  const refreshes = { count: 0 };
  if (stubRefresh) f.sandbox.socialRefreshNow = () => { refreshes.count++; };

  // answer(method, route, options) -> { now: value } | { fail: error } | undefined (held until released). A held
  // GET ends with an AbortError when the navigation signal aborts, as apiFetch does.
  const calls = [];
  const held = [];
  let answer = () => undefined;
  f.sandbox.apiJson = (url, options = {}) => {
    const method = String(options.method || 'GET').toUpperCase();
    const route = String(url).replace(/^\/api\/social-studio/, '');
    calls.push({ call: `${method} ${route}`, body: options.body });
    const given = answer(method, route, options) || {};
    if ('now' in given) return Promise.resolve(clone(given.now));
    if ('fail' in given) return Promise.reject(given.fail);
    const signal = method === 'GET' && options.navigationAbort !== false ? f.sandbox.getNavigationSignal() : null;
    return new Promise((resolve, reject) => {
      const entry = { call: `${method} ${route}`, resolve, reject };
      held.push(entry);
      if (signal) {
        if (signal.aborted) reject(abortError());
        signal.addEventListener('abort', () => {
          const at = held.indexOf(entry);
          if (at >= 0) held.splice(at, 1);
          reject(abortError());
        }, { once: true });
      }
    });
  };
  f.run("_social.forUser = 'admin';");
  return Object.assign(f, {
    notes, calls, held, refreshes,
    setAnswer(fn) { answer = fn; },
    count(call) { return calls.filter(c => c.call === call).length; },
    // Ends the held request for `call` (the first one) with value, or with error when given.
    async release(call, value, error) {
      const at = held.findIndex(h => h.call === call);
      assert.ok(at >= 0, `${call} is not in flight (held: ${JSON.stringify(held.map(h => h.call))})`);
      const [h] = held.splice(at, 1);
      if (error) h.reject(error); else h.resolve(clone(value));
      await settle();
    },
    drawTab(tab) {
      const fn = { replies: 'renderSocialStudioRepliesTab', posts: 'renderSocialStudioPostsTab', dashboard: 'renderSocialStudioOverviewSection' }[tab];
      f.sandbox.render = () => { f.lastHtml = f.sandbox[fn](); };
    }
  });
}

const serverAnswer = (method, route) => (method === 'GET' && SERVER[route] ? { now: SERVER[route] } : undefined);

// ---------- #71 a load the app cancelled by moving on is not "loaded" ----------

async function loadChecks() {
  await check('#71 a first load cut off by leaving Ads Studio keeps no error and no loadedAt; back on the screen it reads again and shows the posts, the rule and the paused auto-reply', async () => {
    const f = fixture();
    const load = f.sandbox.socialStudioEnsureLoaded();  // the Overview's draw on the first visit
    assert.equal(f.held.length, 5, `expected the 5 studio reads in flight, got ${f.held.length}`);
    f.state.currentView = 'dashboard';
    f.sandbox.cancelPendingRequests();  // navigateToInternal (11-routing-cloud.js) cancels the screen's reads
    await load;
    await settle();
    assert.equal(f.run('_social.loading'), false);
    assert.equal(f.run('_social.loadedAt'), 0, 'the cancelled load was stored as loaded: no draw reads again for 30 s');
    assert.equal(f.run('_social.error'), '', 'a read the app cancelled is no failure');
    // Back on Ads Studio within 30 s.
    f.state.currentView = 'ads-studio';
    f.setAnswer(serverAnswer);
    const loading = f.sandbox.renderSocialStudioPostsTab();
    assert.equal(f.count('GET /posts'), 2, 'the next draw read nothing');
    assert.ok(loading.includes('Loading posts…') && !loading.includes('No posts here yet'), 'the Posts tab says there are no posts while it has not read them');
    await settle();
    const posts = f.sandbox.renderSocialStudioPostsTab();
    assert.ok(posts.includes('Ramadan offer'), 'the post on the server is not listed');
    const replies = f.sandbox.renderSocialStudioRepliesTab();
    assert.ok(replies.includes('Auto-reply is paused') && !replies.includes('Auto-reply is on'), 'the Replies tab says "Auto-reply is on" while the server says it is paused');
    assert.ok(replies.includes('Price questions') && !replies.includes('No rules yet'), 'the rule on the server is not listed');
    assert.equal(f.run('_social.error'), '');
  });

  await check('#71 a manual sync while the first load runs (still on Ads Studio): the redraw reads again at once, exactly once, and shows the posts', async () => {
    const f = fixture();
    f.drawTab('posts');  // render() = the real Posts-tab draw, which asks socialStudioEnsureLoaded()
    const load = f.sandbox.socialStudioEnsureLoaded();
    assert.equal(f.held.length, 5);
    f.setAnswer(serverAnswer);
    f.sandbox.cancelPendingRequests();  // manualSyncData (10-live-sync.js) cancels the reads too
    await load;
    await settle();
    assert.equal(f.count('GET /posts'), 2, `expected one more load after the sync, got ${f.count('GET /posts') - 1}`);
    assert.ok(String(f.lastHtml).includes('Ramadan offer') && !String(f.lastHtml).includes('No posts here yet'), 'the Posts tab shows "No posts here yet"');
    assert.ok(f.run('_social.loadedAt') > 0 && f.run('_social.loading') === false);
    f.sandbox.renderSocialStudioPostsTab();
    await settle();
    assert.equal(f.count('GET /posts'), 2, 'a fresh load is read again (the 30 s pace must stay)');
  });

  await check('#71 a later reload cut off by leaving keeps the lists shown, takes the reads that did answer, and does not renew loadedAt', async () => {
    const f = fixture();
    const old = Date.now() - 31000;
    f.run(`_social.rules = ${JSON.stringify(SERVER['/rules'].rules)}; _social.posts = ${JSON.stringify(SERVER['/posts'].posts)};
      _social.pages = ${JSON.stringify(SERVER['/pages'].pages)}; _social.settings = { masterEnabled: true }; _social.loadedAt = ${old};`);
    const load = f.sandbox.socialStudioEnsureLoaded();
    assert.equal(f.held.length, 5);
    await f.release('GET /settings', { settings: { masterEnabled: false } });  // answered before the user left
    f.state.currentView = 'dashboard';
    f.sandbox.cancelPendingRequests();
    await load;
    await settle();
    assert.equal(f.run('_social.settings.masterEnabled'), false, 'the read that answered was not taken');
    assert.equal(f.run('_social.posts.length'), 1, 'the list shown was dropped');
    assert.equal(f.run('_social.rules.length'), 1);
    assert.equal(f.run('_social.loadedAt'), old, 'the cut-off reload renewed loadedAt: the next 30 s read nothing');
    assert.equal(f.run('_social.error'), '');
    f.state.currentView = 'ads-studio';
    f.setAnswer(serverAnswer);
    f.sandbox.socialStudioEnsureLoaded();
    assert.equal(f.count('GET /posts'), 2, 'the next draw read nothing');
    await settle();
  });

  await check('#71 control: a read that ran past its timeout (the navigation signal not aborted) is still a failure: the error shows with Retry and the 30 s pace stays', async () => {
    const f = fixture();
    f.setAnswer((method, route) => (route === '/posts' ? undefined : serverAnswer(method, route)));
    const load = f.sandbox.socialStudioEnsureLoaded();
    await settle();
    await f.release('GET /posts', null, abortError());  // apiFetch's own timer aborted it
    await load;
    assert.equal(f.run('_social.error'), 'Some studio data did not load.');
    assert.ok(f.run('_social.loadedAt') > 0, 'a timed-out load must count as a (failed) load');
    const html = f.sandbox.renderSocialStudioOverviewSection();
    assert.ok(html.includes('Some studio data did not load.') && html.includes('onclick="socialRefreshNow()"'), 'the failure is not shown with Retry');
    assert.equal(f.count('GET /posts'), 1, 'a draw within 30 s of a failed load read again');
  });

  await check('#71 control: a failure with the server\'s words is still stored and said (only a cancelled read is skipped)', async () => {
    const f = fixture();
    const refusal = Object.assign(new Error('Social Studio is not enabled for this account.'), { status: 403, payload: { detail: 'Social Studio is not enabled for this account.' } });
    f.setAnswer((method, route) => (route === '/rules' ? { fail: refusal } : serverAnswer(method, route)));
    await f.sandbox.socialStudioEnsureLoaded();
    await settle();
    assert.equal(f.run('_social.error'), 'Social Studio is not enabled for this account.', 'the refusal was not kept');
    assert.ok(f.run('_social.loadedAt') > 0);
    assert.equal(f.run('_social.posts.length'), 1);
  });
}

// ---------- #72 composer "Publish now", Back while it publishes ----------

function composeAndPublish(f, { publishAnswer }) {
  f.run(`_social.pages = ${JSON.stringify(SERVER['/pages'].pages)}; _social.posts = []; _social.rules = [];
    _social.composer = { id: '', pageIds: ['page_a'], caption: 'Eid offer', media: [], mode: 'now', scheduledAt: '', autoReply: false, autoReplyRuleId: '' };
    _social.screen = 'compose';`);
  f.setAnswer((method, route) => {
    if (method === 'POST' && route === '/posts') return { now: { post: { id: 'spost_1', status: 'draft', pageIds: ['page_a'] } } };
    if (method === 'POST' && route === '/posts/spost_1/publish') return publishAnswer;
    return undefined;
  });
  return f.sandbox.socialComposerSave('now');
}

const FAILED_POST = { post: { id: 'spost_1', status: 'failed', errorClass: 'rate_limited', lastError: 'Application request limit reached', pageIds: ['page_a'] } };
const PUBLISHED_POST = { post: { id: 'spost_1', status: 'published', pageIds: ['page_a'], results: [{ pageId: 'page_a', metaPostId: '111_222' }] } };

async function publishChecks() {
  await check('#72 Back while "Publish now" publishes and the publish ends "failed": "Publishing failed" and why is said, and the list reads again', async () => {
    const f = fixture({ stubRefresh: true });
    const op = composeAndPublish(f, { publishAnswer: undefined });
    await settle();
    assert.equal(f.count('POST /posts/spost_1/publish'), 1, 'the publish did not start');
    f.sandbox.socialComposerClose();  // Back while the button says "Working…"
    await f.release('POST /posts/spost_1/publish', FAILED_POST);
    await op;
    assert.deepEqual(f.notes.map(n => [n.title, n.type]), [['Publishing failed', 'error']], `said: ${JSON.stringify(f.notes)}`);
    assert.equal(f.notes[0].message, 'Meta asked Albayan to wait; publish it again a little later.');
    assert.equal(f.refreshes.count, 1, 'the list was not read again: the new post is missing from Posts');
    assert.equal(f.run('_social.composer'), null);
    assert.equal(f.run('_social.screen'), '', 'Back must not be undone by the result screen');
    assert.equal(f.run('_social.busy'), false);
  });

  await check('#72 Back while "Publish now" publishes and the post goes out: "Post published" is said, and the list reads again', async () => {
    const f = fixture({ stubRefresh: true });
    const op = composeAndPublish(f, { publishAnswer: undefined });
    await settle();
    f.sandbox.socialComposerClose();
    await f.release('POST /posts/spost_1/publish', PUBLISHED_POST);
    await op;
    assert.deepEqual(f.notes.map(n => [n.title, n.type]), [['Post published', 'success']], `said: ${JSON.stringify(f.notes)}`);
    assert.equal(f.refreshes.count, 1);
  });

  await check('#72 a new post opened while the earlier one publishes: the answer is said and the new editor is left as it is', async () => {
    const f = fixture({ stubRefresh: true });
    const op = composeAndPublish(f, { publishAnswer: undefined });
    await settle();
    f.sandbox.socialBeginCompose();
    f.run("_social.composer.caption = 'Second post'");
    await f.release('POST /posts/spost_1/publish', FAILED_POST);
    await op;
    assert.deepEqual(f.notes.map(n => n.title), ['Publishing failed']);
    assert.equal(f.run('_social.screen'), 'compose');
    assert.equal(f.run('_social.composer.caption'), 'Second post');
    assert.equal(f.run('_social.composer.id'), '');
  });

  await check('#72 control: still in the editor, the result screen shows the failure as before (no extra toast)', async () => {
    const f = fixture({ stubRefresh: true });
    await composeAndPublish(f, { publishAnswer: { now: FAILED_POST } });
    assert.equal(f.run('_social.screen'), 'post-done');
    assert.equal(f.run('_social.lastDone.post.status'), 'failed');
    assert.deepEqual(f.notes, []);
    assert.equal(f.refreshes.count, 1);
  });

  await check('#72 control: another session meanwhile stays silent and reads nothing', async () => {
    const f = fixture({ stubRefresh: true });
    const op = composeAndPublish(f, { publishAnswer: undefined });
    await settle();
    f.sandbox.socialComposerClose();
    f.sandbox.resetAuthenticatedServerCaches();
    f.state.currentUser = { id: 'customer_b', role: 'Customer', permissions: {} };
    await f.release('POST /posts/spost_1/publish', FAILED_POST);
    await op;
    assert.deepEqual(f.notes, []);
    assert.equal(f.refreshes.count, 0);
  });

  await check('#72 control: the post card\'s Publish now says its answer as before', async () => {
    const f = fixture({ stubRefresh: true });
    f.run(`_social.posts = ${JSON.stringify([{ id: 'spost_1', status: 'draft', pageIds: ['page_a'] }])};`);
    f.setAnswer((method, route) => (route === '/posts/spost_1/publish' ? { now: FAILED_POST } : undefined));
    await f.sandbox.socialPublishPost('spost_1');
    f.setAnswer((method, route) => (route === '/posts/spost_1/publish' ? { now: PUBLISHED_POST } : undefined));
    await f.sandbox.socialPublishPost('spost_1');
    assert.deepEqual(f.notes.map(n => [n.title, n.message, n.type]), [
      ['Publishing failed', 'Meta asked Albayan to wait; publish it again a little later.', 'error'],
      ['Post published', '', 'success']
    ]);
    assert.equal(f.refreshes.count, 2);
  });
}

// ---------- #73 rule editor, Back while "Delete rule" runs ----------

// Opens rule_a's editor and taps Delete rule. Returns { op } (a bare promise returned from an async function
// would be awaited by the caller, and a held DELETE never settles).
async function startRuleDelete(f, deleteAnswer) {
  f.run(`_social.rules = ${JSON.stringify([...SERVER['/rules'].rules, { id: 'rule_b', name: 'Thanks', platform: 'fb', enabled: true, trigger: 'every', publicReply: 'Thanks', keywords: [], postIds: [] }])};`);
  f.setAnswer((method, route) => (method === 'DELETE' && route === '/rules/rule_a' ? deleteAnswer : undefined));
  f.sandbox.socialEditRule('rule_a');
  const op = f.sandbox.socialRuleDelete();
  await settle();  // the app's own question box answers yes, then the DELETE goes out
  return { op };
}

async function ruleDeleteChecks() {
  const failures = [
    ['a 429 (too many changes)', Object.assign(new Error('Too many Social Studio changes. Please wait and try again.'), { status: 429, retryAfter: 60 })],
    ['a server refusal with its words', Object.assign(new Error('Service Unavailable'), { status: 503, payload: { detail: 'Social Studio is temporarily unavailable.' } })],
    ['a dropped connection', new TypeError('Failed to fetch')]
  ];
  for (const [label, error] of failures) {
    await check(`#73 Back while "Delete rule" runs, then ${label}: "Could not delete the rule" is said (the rule keeps answering comments)`, async () => {
      const f = fixture({ stubRefresh: true });
      const { op } = await startRuleDelete(f, undefined);
      assert.equal(f.count('DELETE /rules/rule_a'), 1, 'the delete did not start');
      f.sandbox.socialRuleClose();  // Back
      await f.release('DELETE /rules/rule_a', null, error);
      await op;
      assert.deepEqual(f.notes.map(n => [n.title, n.type]), [['Could not delete the rule', 'error']], `said: ${JSON.stringify(f.notes)}`);
      assert.equal(f.run('_social.busy'), false);
      assert.equal(f.run('_social.screen'), '');
    });
  }

  await check('#73 Back while "Delete rule" runs and the delete goes through: "Rule deleted" is said and the list reads again (the rule is not left listed)', async () => {
    const f = fixture({ stubRefresh: true });
    const { op } = await startRuleDelete(f, undefined);
    f.sandbox.socialRuleClose();
    await f.release('DELETE /rules/rule_a', { ok: true });
    await op;
    assert.deepEqual(f.notes.map(n => [n.title, n.type]), [['Rule deleted', 'success']], `said: ${JSON.stringify(f.notes)}`);
    assert.equal(f.refreshes.count, 1, 'the list was not read again: the deleted rule stays listed and its switch answers 404');
    assert.equal(f.run('_social.ruleDraft'), null);
    assert.equal(f.run('_social.screen'), '');
  });

  await check('#73 another rule opened while the delete runs: the delete is said and that rule\'s editor stays open', async () => {
    for (const [answer, title] of [[{ ok: true }, 'Rule deleted'], [null, 'Could not delete the rule']]) {
      const f = fixture({ stubRefresh: true });
      const { op } = await startRuleDelete(f, undefined);
      f.sandbox.socialRuleClose();
      f.sandbox.socialEditRule('rule_b');
      f.run("_social.ruleDraft.name = 'Thanks, edited'");
      if (answer) await f.release('DELETE /rules/rule_a', answer);
      else await f.release('DELETE /rules/rule_a', null, new TypeError('Failed to fetch'));
      await op;
      assert.deepEqual(f.notes.map(n => n.title), [title]);
      assert.equal(f.run('_social.screen'), 'rule');
      assert.equal(f.run('_social.ruleDraft.id'), 'rule_b');
      assert.equal(f.run('_social.ruleDraft.name'), 'Thanks, edited');
    }
  });

  await check('#73 the same rule opened again while the delete runs: deleted, that editor goes back to the list (the rule is gone); refused, it stays with what was typed', async () => {
    for (const [answer, title] of [[{ ok: true }, 'Rule deleted'], [null, 'Could not delete the rule']]) {
      const f = fixture({ stubRefresh: true });
      const { op } = await startRuleDelete(f, undefined);
      f.sandbox.socialRuleClose();
      f.sandbox.socialEditRule('rule_a');  // still listed while the delete runs: a new draft of the same rule
      f.run("_social.ruleDraft.name = 'Price questions, edited'");
      if (answer) await f.release('DELETE /rules/rule_a', answer);
      else await f.release('DELETE /rules/rule_a', null, new TypeError('Failed to fetch'));
      await op;
      assert.deepEqual(f.notes.map(n => n.title), [title]);
      if (answer) {
        assert.equal(f.run('_social.ruleDraft'), null, 'the editor of the deleted rule stayed open: its Save answers 404');
        assert.equal(f.run('_social.screen'), '');
        assert.equal(f.refreshes.count, 1);
      } else {
        assert.equal(f.run('_social.screen'), 'rule');
        assert.equal(f.run('_social.ruleDraft.name'), 'Price questions, edited');
      }
    }
  });

  await check('#73 a delete that goes through while the composer is on screen (another tab, no Back) leaves the composer as it is', async () => {
    const f = fixture({ stubRefresh: true });
    f.run(`_social.pages = ${JSON.stringify(SERVER['/pages'].pages)};`);
    const { op } = await startRuleDelete(f, undefined);
    f.sandbox.socialBeginCompose();  // the rule's draft is still set under the Replies tab
    f.run("_social.composer.caption = 'Typed meanwhile'");
    await f.release('DELETE /rules/rule_a', { ok: true });
    await op;
    assert.deepEqual(f.notes.map(n => n.title), ['Rule deleted']);
    assert.equal(f.run('_social.screen'), 'compose', 'the composer was closed by the rule delete');
    assert.equal(f.run('_social.composer.caption'), 'Typed meanwhile');
    assert.equal(f.run('_social.ruleDraft'), null);
  });

  await check('#73 control: in the editor the delete works as before (deleted: closes and reads again; refused: said, the editor stays)', async () => {
    let f = fixture({ stubRefresh: true });
    await (await startRuleDelete(f, { now: { ok: true } })).op;
    assert.deepEqual(f.notes.map(n => n.title), ['Rule deleted']);
    assert.equal(f.run('_social.ruleDraft'), null);
    assert.equal(f.run('_social.screen'), '');
    assert.equal(f.refreshes.count, 1);
    f = fixture({ stubRefresh: true });
    await (await startRuleDelete(f, { fail: Object.assign(new Error('Not found'), { status: 404, payload: { detail: 'Not found' } }) })).op;
    assert.deepEqual(f.notes.map(n => n.title), ['Could not delete the rule']);
    assert.equal(f.run('_social.screen'), 'rule');
    assert.equal(f.run('_social.ruleDraft.id'), 'rule_a');
    assert.equal(f.refreshes.count, 0);
  });

  await check('#73 control: another session meanwhile stays silent and reads nothing', async () => {
    for (const answer of [{ ok: true }, null]) {
      const f = fixture({ stubRefresh: true });
      const { op } = await startRuleDelete(f, undefined);
      f.sandbox.socialRuleClose();
      f.sandbox.resetAuthenticatedServerCaches();
      f.state.currentUser = { id: 'customer_b', role: 'Customer', permissions: {} };
      if (answer) await f.release('DELETE /rules/rule_a', answer);
      else await f.release('DELETE /rules/rule_a', null, new TypeError('Failed to fetch'));
      await op;
      assert.deepEqual(f.notes, []);
      assert.equal(f.refreshes.count, 0);
    }
  });
}

// A check left waiting on a promise that never settles empties the event loop and node would exit 0 unseen.
let finished = false;
process.on('exit', code => {
  if (!finished && code === 0) { console.log('\nFAIL the checks did not finish (a promise never settled)'); process.exitCode = 1; }
});

(async () => {
  console.log('Bug hunt round 5: src/systems/ads_studio/15f-social-studio.js');
  await loadChecks();
  await publishChecks();
  await ruleDeleteChecks();
  finished = true;
  console.log(failed ? `\n${failed} checks failed` : '\nall checks passed');
  process.exit(failed ? 1 : 0);
})();
