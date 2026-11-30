// Bug group s06-social-client-loading: the classic Social Studio client (src/systems/ads_studio/15f-social-studio.js).
// The authoritative src/ fragments run in a vm sandbox: the main manifest, then the studio.js lazy files in
// manifest order. apiJson is scripted per route; no server, no Meta, no timers.
//   src-studio-79#1  live sync applies a grant while a request runs: getAuthMeIdentity() changes with no
//                    reset, and the request never cleared loading / busy / availableBusy (studio frozen).
//   src-studio-79#5  socialRefreshNow() after a confirmed save was dropped while a load ran, and that load
//                    had read before the write: the list kept the old data for 30 s.
//   src-studio-79#4  the Link-a-page sheet kept a failed (or old) /pages/available answer for the session.
// Run: node scripts/bughunt/social-client-loading.test.js   (exit code 1 when a check fails)
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const loadBrowserSource = require('../helpers/load-browser-source.js');

const ROOT = path.resolve(__dirname, '../..');
const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'src/manifest.json'), 'utf8'));

let passed = 0;
let failed = 0;
async function check(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  PASS  ${name}`);
  } catch (error) {
    failed++;
    console.log(`  FAIL  ${name}\n        ${String((error && error.message) || error)}`);
  }
}
function expect(condition, message) {
  if (!condition) throw new Error(message);
}
// Every answer and the promise chains behind it (socialApi -> then/catch/finally) settle before this returns.
const settle = async () => { for (let i = 0; i < 8; i++) await new Promise(resolve => setImmediate(resolve)); };
const clone = value => JSON.parse(JSON.stringify(value));

const SEED_PAGES = [{ id: 'page_a', name: 'Page A', platform: 'fb', metaPageId: '111' }];
const SEED_POSTS = [{ id: 'post_a', caption: 'A summary', status: 'draft', mediaCount: 0, pageIds: ['page_a'] }];
const SEED_RULES = [{ id: 'rule_a', name: 'Rule A', platform: 'fb', enabled: true, trigger: 'every', publicReply: 'Thanks', keywords: [], postIds: [] }];

function fixture() {
  const f = loadBrowserSource();
  for (const file of manifest.lazy['studio.js']) {
    vm.runInContext(fs.readFileSync(path.join(ROOT, 'src', file), 'utf8'), f.sandbox, { filename: `src/${file}` });
  }
  // escapeHtml goes through a DOM element; the same escaping without one, so the real screens can be drawn.
  f.run(`Security.escapeHtml = s => (s === null || s === undefined) ? '' : String(s).replace(/&/g, '&amp;')
    .replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');`);
  f.state.serverMode = true;
  f.state.currentView = 'ads-studio';
  f.state.currentUser = { id: 'admin', role: 'Admin', permissions: {}, subscriptions: [] };
  f.state.users = [f.state.currentUser];
  const notices = [];
  f.sandbox.showNotification = (...args) => notices.push(args.map(String));
  f.sandbox.serverLoadAllData = async () => ({ ok: true, failed: [] });  // the grant's own reload of the app data

  // apiJson: answer(method, route, options) returns { now: value } | { fail: error } | { later: value } (held
  // until release; a GET's value is read when it is SENT, as the server reads it) | undefined (held, no value).
  const calls = [];
  const held = [];
  let answer = () => undefined;
  f.sandbox.apiJson = (url, options = {}) => {
    const method = String(options.method || 'GET').toUpperCase();
    const route = String(url).replace(/^\/api\/social-studio/, '');
    calls.push({ call: `${method} ${route}`, body: options.body });
    const given = answer(method, route, options) || {};
    if ('now' in given) return Promise.resolve(given.now);
    if ('fail' in given) return Promise.reject(given.fail);
    return new Promise((resolve, reject) => held.push({ call: `${method} ${route}`, value: given.later, resolve, reject }));
  };
  const seedAnswers = (method, route) => {
    if (method !== 'GET') return undefined;
    if (route === '/settings') return { now: { settings: { masterEnabled: true } } };
    if (route === '/rules') return { now: { rules: clone(SEED_RULES) } };
    if (route === '/pages') return { now: { pages: clone(SEED_PAGES) } };
    if (route === '/posts') return { now: { posts: clone(SEED_POSTS) } };
    if (route === '/stats') return { now: { last24h: {} } };
    return undefined;
  };
  f.run(`_social.forUser = 'admin';`);
  f.run(`_social.pages = ${JSON.stringify(SEED_PAGES)}; _social.posts = ${JSON.stringify(SEED_POSTS)}; _social.rules = ${JSON.stringify(SEED_RULES)};`);

  return Object.assign(f, {
    notices, calls, held, seedAnswers,
    setAnswer(fn) { answer = fn; },
    count(call) { return calls.filter(c => c.call === call).length; },
    async releaseAll() {
      while (held.length) { const h = held.shift(); h.resolve(h.value); }
      await settle();
    },
    // What a live-sync tick does when an admin widens this account's access (10-live-sync.js 797-806): the
    // real refreshCurrentUserPermissions() takes the /me copy, then the real reloadServerDataForAccessChange()
    // bumps _authMeRequestGeneration. Nothing was narrowed, so closeSensitiveAuthenticatedUi() (the only path
    // to resetSocialStudioState) does not run.
    async grant() {
      const generation = f.run('_socialSessionGeneration');
      const identity = f.run('getAuthMeIdentity()');
      const before = f.run('Security.sanitizeObject(state.currentUser || {})');
      const me = clone({ ...f.state.currentUser, permissions: { ...(f.state.currentUser.permissions || {}), ads: ['view'] } });
      f.sandbox.apiAuthMe = async () => clone(me);
      expect(await f.sandbox.refreshCurrentUserPermissions() === true, 'the grant was not taken from /me');
      await f.sandbox.reloadServerDataForAccessChange(before, () => false);
      expect(f.run('_socialSessionGeneration') === generation, 'the grant reset Social Studio, so it is not the identity-only path under test');
      expect(f.run('getAuthMeIdentity()') !== identity, 'the grant did not change getAuthMeIdentity()');
    },
    drawTab(tab) {
      const fn = { replies: 'renderSocialStudioRepliesTab', posts: 'renderSocialStudioPostsTab', dashboard: 'renderSocialStudioOverviewSection' }[tab];
      f.sandbox.render = () => { f.lastHtml = f.sandbox[fn](); };
    },
    newRule() { f.run(`_social.ruleDraft = { ...socialNewRule(), name: 'New rule', trigger: 'every', publicReply: 'Welcome' }; _social.screen = 'rule';`); },
    editRule() { f.sandbox.socialEditRule('rule_a'); },
    newComposer() { f.run(`_social.composer = { id: '', pageIds: ['page_a'], caption: 'A caption', media: [], mode: 'now', scheduledAt: '', autoReply: false, autoReplyRuleId: '' }; _social.screen = 'compose';`); }
  });
}

async function main() {
  console.log('Social Studio client loading (s06): busy flags after a grant, refresh after save, link-a-page sheet');

  // ---------- src-studio-79#1: flags belong to the request generation, not to the access ----------

  await check('#1 a load running when live sync applies a grant lets go of "loading": the next draw loads again with the new access, the Posts tab never spins with nothing in flight, Refresh works', async () => {
    const f = fixture();
    f.setAnswer(method => (method === 'GET' ? { later: { posts: [{ id: 'read_before_grant', status: 'draft' }], rules: [], pages: [] } } : undefined));
    const load = f.sandbox.socialStudioEnsureLoaded(true);
    expect(f.held.length === 5, `expected the 5 studio reads in flight, got ${f.held.length}`);
    await f.grant();
    await f.releaseAll();
    await load;
    expect(f.run('_social.loading') === false, '_social.loading stayed true after the load settled (every later load returns at "if (_social.loading) return;")');
    expect(!f.run('_social.posts').some(p => p.id === 'read_before_grant'), 'the answer read before the grant filled the studio (it must still be dropped)');
    f.setAnswer((method, route) => (method === 'GET' ? { later: f.seedAnswers(method, route).now } : undefined));
    const reads = f.count('GET /posts');
    const html = f.sandbox.renderSocialStudioPostsTab();
    expect(!html.includes('Loading posts…') || f.held.length > 0, 'the Posts tab says "Loading posts…" with no request in flight');
    expect(f.count('GET /posts') === reads + 1, 'the next draw did not load again (the dropped load must leave loadedAt as it was)');
    await f.releaseAll();
    expect(f.run('_social.loading') === false && f.run('_social.posts.map(p => p.id).join()') === 'post_a', 'the load after the grant did not fill the studio');
    f.sandbox.socialRefreshNow();
    expect(f.count('GET /posts') === reads + 2, 'Refresh / Retry sent no request');
    await f.releaseAll();
  });

  const operations = [
    ['Link (link-a-page sheet)', 'POST /pages/link', { page: { id: 'page_b' } }, f => f.sandbox.socialLinkPage('123', 'fb', '')],
    ['Publish now (post card)', 'POST /posts/post_a/publish', { post: { id: 'post_a', status: 'published' } }, f => f.sandbox.socialPublishPost('post_a')],
    ['the auto-reply master switch', 'PUT /settings', { settings: { masterEnabled: false } }, f => f.sandbox.socialToggleMaster()],
    ['a rule on/off switch', 'PATCH /rules/rule_a', { rule: { id: 'rule_a', enabled: false } }, f => f.sandbox.socialToggleRule('rule_a')],
    ['Save rule (new rule)', 'POST /rules', { rule: { id: 'rule_new' } }, f => { if (!f.run('_social.ruleDraft')) f.newRule(); return f.sandbox.socialRuleSave(); }],
    ['Delete rule', 'DELETE /rules/rule_a', { ok: true }, f => { f.editRule(); return f.sandbox.socialRuleDelete(); }],
    ['Save draft (composer)', 'POST /posts', { post: { id: 'post_new', status: 'draft' } }, f => { if (!f.run('_social.composer')) f.newComposer(); return f.sandbox.socialComposerSave('draft'); }]
  ];
  for (const [label, target, payload, tap] of operations) {
    await check(`#1 ${label}: a grant applied while it is saving lets go of "busy", says nothing about the dropped answer, and the next tap is sent`, async () => {
      const f = fixture();
      f.run(`_social.availablePages = [{ metaPageId: '123', platform: 'fb', name: 'Available page' }];`);
      let first = true;
      f.setAnswer((method, route) => {
        if (`${method} ${route}` === target) {
          if (first) { first = false; return { later: clone(payload) }; }
          return { now: clone(payload) };
        }
        return f.seedAnswers(method, route);
      });
      const op = tap(f);
      await settle();
      expect(f.count(target) === 1 && f.run('_social.busy') === true, `${target} did not start (busy ${f.run('_social.busy')})`);
      await f.grant();
      await f.releaseAll();
      await op;
      expect(f.run('_social.busy') === false, '_social.busy stayed true: buttons disabled, "Working…" for the rest of the session');
      expect(f.notices.length === 0, `the dropped answer was announced: ${JSON.stringify(f.notices)}`);
      await tap(f);
      await settle();
      expect(f.count(target) === 2, `the next tap sent nothing (${target} sent ${f.count(target)} time(s))`);
      if (target === 'POST /rules' || target === 'POST /posts') {
        const ids = f.calls.filter(c => c.call === target).map(c => c.body && c.body.operationId);
        expect(ids[0] && ids[0] === ids[1], `the retry must reuse the operationId (no second copy): ${JSON.stringify(ids)}`);
      }
    });
  }

  await check('#1 the Link-a-page sheet open when a grant lands: the dropped answer is read again, so it never spins on "Loading pages…" with nothing in flight', async () => {
    const f = fixture();
    let reads = 0;
    f.setAnswer((method, route) => {
      if (route !== '/pages/available') return f.seedAnswers(method, route);
      reads++;
      return reads === 1
        ? { later: { pages: [{ metaPageId: '201', platform: 'fb', name: 'Read before grant' }] } }
        : { now: { pages: [{ metaPageId: '202', platform: 'fb', name: 'Read after grant' }] } };
    });
    f.sandbox.socialOpenLinkSheet();
    expect(f.run('_social.availableBusy') === true, 'the sheet did not start reading');
    await f.grant();
    await f.releaseAll();
    const html = f.sandbox.renderSocialLinkSheet();
    expect(!html.includes('Loading pages…') || f.held.length > 0, 'the sheet says "Loading pages…" with no request in flight');
    expect(f.run('_social.availableBusy') === false, '_social.availableBusy stayed true');
    expect(html.includes('Read after grant') && !html.includes('Read before grant'), 'the sheet does not show the list read with the current access');
  });

  await check('#1 control: a reset (sign-out, another account) still never lets an old request clear the new session\'s flags', async () => {
    const f = fixture();
    f.setAnswer(method => (method === 'GET' ? { later: { posts: [{ id: 'old_session' }] } } : undefined));
    const load = f.sandbox.socialStudioEnsureLoaded(true);
    f.sandbox.resetAuthenticatedServerCaches();
    f.run(`_social.loading = true; _social.busy = true; _social.availableBusy = true;`);  // the new session's own work
    await f.releaseAll();
    await load;
    expect(f.run('_social.loading') === true && f.run('_social.busy') === true && f.run('_social.availableBusy') === true, 'an old request cleared the new session\'s flags');
    expect(f.run('_social.posts.length') === 0, 'an old request filled the new session');
  });

  // ---------- src-studio-79#5: a forced refresh asked for during a load is kept ----------

  await check('#5 a rule saved while the studio reloads is in the list once "Rule saved" shows (the refresh after the save is not dropped)', async () => {
    const f = fixture();
    const server = { rules: [{ id: 'srule_old', name: 'Old rule', platform: 'fb', enabled: true, trigger: 'every', publicReply: 'Hi', keywords: [], postIds: [] }] };
    f.setAnswer((method, route, options) => {
      if (method === 'POST' && route === '/rules') {
        const rule = { ...clone(options.body), id: 'srule_new' };
        delete rule.operationId;
        server.rules.push(rule);
        return { now: { rule } };
      }
      if (method !== 'GET') return undefined;
      if (route === '/rules') return { later: { rules: clone(server.rules) } };  // read when sent
      return { later: f.seedAnswers(method, route).now };
    });
    f.run(`_social.rules = ${JSON.stringify(server.rules)}; _social.loadedAt = Date.now() - 31000;`);  // typed for over 30 s
    f.drawTab('replies');  // render() = the real Replies-tab draw, which asks socialStudioEnsureLoaded()
    f.newRule();
    await f.sandbox.socialRuleSave();
    const order = f.calls.map(c => c.call);
    expect(JSON.stringify(order.slice(0, 6)) === JSON.stringify(['GET /settings', 'GET /rules', 'GET /pages', 'GET /posts', 'GET /stats', 'POST /rules']),
      `the race needs the draw's reads out before the POST: ${JSON.stringify(order)}`);
    expect(f.notices.some(n => n[0] === 'Rule saved'), `no "Rule saved": ${JSON.stringify(f.notices)}`);
    await f.releaseAll();  // the load that read before the POST ends
    await f.releaseAll();  // and any reload that followed it
    const ids = f.run('_social.rules.map(r => r.id)');
    expect(JSON.stringify(ids) === JSON.stringify(['srule_old', 'srule_new']), `the list shows ${JSON.stringify(ids)} while the server holds ["srule_old","srule_new"] (no reload for 30 s)`);
    expect(f.count('GET /rules') === 2 && f.run('_social.loading') === false, `expected exactly one reload after the save, got ${f.count('GET /rules') - 1}`);
  });

  await check('#5 several refreshes asked for during one load give exactly one more load; plain draws never queue one', async () => {
    const f = fixture();
    f.setAnswer((method, route) => (method === 'GET' ? { later: f.seedAnswers(method, route).now } : undefined));
    const load = f.sandbox.socialStudioEnsureLoaded(true);
    f.sandbox.socialRefreshNow();
    f.sandbox.socialRefreshNow();
    f.sandbox.socialStudioEnsureLoaded(true);
    await f.releaseAll();
    await load;
    expect(f.count('GET /rules') === 2, `expected one queued reload, got ${f.count('GET /rules') - 1}`);
    await f.releaseAll();
    expect(f.count('GET /rules') === 2 && f.held.length === 0 && f.run('_social.loading') === false, `the queue did not settle: ${f.count('GET /rules')} reads, ${f.held.length} held`);
  });

  await check('#5 control: draws during a load never start a second one (the 30 s pace stays)', async () => {
    const f = fixture();
    f.setAnswer((method, route) => (method === 'GET' ? { later: f.seedAnswers(method, route).now } : undefined));
    const load = f.sandbox.socialStudioEnsureLoaded();
    for (let i = 0; i < 3; i++) f.sandbox.socialStudioEnsureLoaded();
    await f.releaseAll();
    await load;
    f.sandbox.socialStudioEnsureLoaded();
    await f.releaseAll();
    expect(f.count('GET /rules') === 1, `draws started ${f.count('GET /rules')} loads`);
  });

  await check('#5 control: a refresh queued in one session never runs in the next (a reset drops it)', async () => {
    const f = fixture();
    f.setAnswer((method, route) => (method === 'GET' ? { later: f.seedAnswers(method, route).now } : undefined));
    const load = f.sandbox.socialStudioEnsureLoaded(true);
    f.sandbox.socialRefreshNow();
    f.sandbox.resetAuthenticatedServerCaches();
    await f.releaseAll();
    await load;
    await f.releaseAll();
    expect(f.count('GET /rules') === 1 && f.run('_social.loading') === false, `the old session's refresh ran: ${f.count('GET /rules')} loads`);
  });

  // ---------- src-studio-79#4: the Link-a-page sheet reads the Meta account on each open ----------

  await check('#4 after a failed /pages/available (Meta not connected yet) the next open asks again and shows the pages', async () => {
    const f = fixture();
    f.run('_social.availablePages = null;');
    let failNext = true;
    f.setAnswer((method, route) => {
      if (route !== '/pages/available') return f.seedAnswers(method, route);
      if (failNext) { failNext = false; return { fail: Object.assign(new Error('Service Unavailable'), { status: 503, payload: { detail: 'Meta is not connected yet.' } }) }; }
      return { now: { pages: [{ metaPageId: '123', platform: 'fb', name: 'Shop page' }] } };
    });
    f.sandbox.socialOpenLinkSheet();
    await settle();
    expect(f.notices.some(n => n[0] === 'Meta pages unavailable'), `the failure was not reported: ${JSON.stringify(f.notices)}`);
    f.sandbox.socialCloseLinkSheet();
    f.sandbox.socialOpenLinkSheet();
    await settle();
    expect(f.count('GET /pages/available') === 2, `reopening sent ${f.count('GET /pages/available') - 1} new request(s)`);
    expect(f.sandbox.renderSocialLinkSheet().includes('Shop page'), 'the sheet still shows the old empty answer');
  });

  await check('#4 a page added on the Meta account after the first open shows on the next open (no session-long list)', async () => {
    const f = fixture();
    f.run('_social.availablePages = null;');
    const metaPages = [{ metaPageId: '301', platform: 'fb', name: 'First page' }];
    f.setAnswer((method, route) => (route === '/pages/available' ? { now: { pages: clone(metaPages) } } : f.seedAnswers(method, route)));
    f.sandbox.socialOpenLinkSheet();
    await settle();
    f.sandbox.socialCloseLinkSheet();
    metaPages.push({ metaPageId: '302', platform: 'fb', name: 'Added later' });
    f.sandbox.socialOpenLinkSheet();
    await settle();
    expect(f.sandbox.renderSocialLinkSheet().includes('Added later'), `the sheet kept the first list (${f.count('GET /pages/available')} read(s))`);
  });

  await check('#4 control: one read at a time, and only an open asks (drawing the dashboard with the sheet open never does)', async () => {
    const f = fixture();
    f.run('_social.availablePages = null; _social.loadedAt = Date.now();');
    f.setAnswer((method, route) => (route === '/pages/available' ? { later: { pages: [{ metaPageId: '401', platform: 'fb', name: 'Only page' }] } } : f.seedAnswers(method, route)));
    f.sandbox.socialOpenLinkSheet();
    f.sandbox.socialOpenLinkSheet();
    for (let i = 0; i < 3; i++) f.sandbox.renderSocialStudioOverviewSection();
    expect(f.count('GET /pages/available') === 1, `${f.count('GET /pages/available')} reads in flight`);
    await f.releaseAll();
    for (let i = 0; i < 3; i++) f.sandbox.renderSocialStudioOverviewSection();
    await settle();
    expect(f.count('GET /pages/available') === 1 && f.run('_social.availableBusy') === false, 'a draw started a read');
    expect(f.sandbox.renderSocialLinkSheet().includes('Only page'), 'the list did not show');
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed) process.exitCode = 1;
}

main().catch(error => { console.error(error); process.exitCode = 1; });
