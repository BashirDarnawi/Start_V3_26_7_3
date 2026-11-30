#!/usr/bin/env node
'use strict';
// Bug hunt group s11-studio-pages: Pages & replies (src/systems/ads_studio/15o-studio-pages.js, the lazy
// bundle studio-pages.js) and the classic Posts / Replies handover to it (15o0, 15f).
//   src-studio-87#1  the classic layout's Posts tab hands over to the read-only v2 list, which had no way
//                    to the composer there (the classic "+ New post" led to the same list)
//   src-studio-87#2  a list read already on its way when a rule save, switch or delete answered replaced
//                    the list with what it saw before the write (the forced re-read only joined it)
//   src-studio-87#3  the reply log: rows loaded with "Show older" were thrown away by the next draw 30 s on
//                    (that read of the newest rows now goes on top of them; the log keeps refreshing)
// The authoritative sources run in one vm sandbox: the main manifest files (load-browser-source.js), then
// the lazy studio.js and studio-pages.js files of src/manifest.json, in order. apiJson is held by the test,
// so every answer lands exactly when, and in the order, a check releases it. Exits 1 on any failed check.

const fs = require('fs');
const path = require('path');
const loadBrowserSource = require('../helpers/load-browser-source.js');

const ROOT = path.resolve(__dirname, '../..');
const MANIFEST = JSON.parse(fs.readFileSync(path.join(ROOT, 'src', 'manifest.json'), 'utf8'));
const settle = async () => { for (let i = 0; i < 12; i++) await new Promise(resolve => setImmediate(resolve)); };
const plainEscape = value => (value === null || value === undefined ? '' : String(value)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;'));
const clone = value => JSON.parse(JSON.stringify(value));

let failures = 0;
function check(name, ok, detail = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`);
  if (!ok) {
    failures += 1;
    if (detail) console.log(`      ${detail}`);
  }
}

// ---- the server's data (the shapes the server answers, as in scripts/test-mobile-ui.js)

const ME = {
  ui: 'v2', staffDesk: 'classic', isStaff: false, isAdmin: false, services: { help: true, stopRequest: true, tiktok: false },
  capabilities: { fbPublicReply: 'on', fbPrivateReply: 'gated', igPublicReply: 'poll', igPrivateReply: 'unavailable', tiktokService: 'off' },
  serviceHours: {}, contact: { whatsapp: '', phone: '', email: '' }, metaConnection: { down: false }
};
const LABELS = { on: { en: 'Working', ar: 'يعمل' }, poll: { en: 'Working, checked every 5 minutes', ar: 'يعمل — نفحص كل 5 دقائق' }, gated: { en: 'Waiting for Meta approval', ar: 'بانتظار موافقة ميتا' }, off: { en: 'Switched off', ar: 'متوقف' }, unavailable: { en: 'Not available now', ar: 'غير متاح حالياً' } };
const RULE_1 = { id: 'srule_1', name: 'Prices', platform: 'fb', enabled: true, trigger: 'keywords', keywords: ['price'], publicReply: 'See the list', dmEnabled: false, dmText: '', likeComment: false, oncePerPerson: true, skipPublicAfterDm: false, pauseDms: false, quietHours: false, scope: 'all', pageRefs: [], pages: [], pageRemoved: false, pageRemovedLabel: null };
const RULE_2 = { ...RULE_1, id: 'srule_2', name: 'Hello', trigger: 'every', keywords: [], publicReply: 'Welcome' };
const RULE_NEW = { ...RULE_1, id: 'srule_new', name: 'Delivery', keywords: ['delivery'], publicReply: 'We deliver everywhere' };
const rulesReply = list => ({ rules: list, channels: { states: { fbPublicReply: 'on', fbPrivateReply: 'gated', igPublicReply: 'poll', igPrivateReply: 'unavailable', tiktokService: 'off' }, labels: LABELS } });
const PAGE_FB = { id: 'spg_fb', platform: 'fb', name: 'Sara Shop', metaPageId: '1234567890', healthy: true, health: { state: 'ok', reason: '', label: { en: 'Working', ar: 'يعمل' }, fix: null, teamAction: false, checkedAt: new Date(Date.now() - 3600000).toISOString(), since: null } };
const PAGE_FB_BROKEN = { ...PAGE_FB, healthy: false, health: { ...PAGE_FB.health, state: 'attention', reason: 'token_expired', label: { en: 'Needs attention', ar: 'يحتاج انتباهاً' }, fix: { en: 'Tell the team', ar: 'أبلغ الفريق' }, checkedAt: new Date().toISOString() } };
const SETTINGS = { id: 'sss_cust1', ownerId: 'cust1', masterEnabled: true, quietHours: { from: '22:00', to: '08:00' }, timezone: 'Africa/Tripoli' };
const PAGES = '/api/social-studio/pages';
const RULES = '/api/social-studio/rules';
const SETTINGS_PATH = '/api/social-studio/settings';
const LOG = '/api/social-studio/log?days=30&limit=50';
// log_<n>: the n-th newest reply when the screen first read the log; log_new<n>: replies that came in after
// (log_new1 first); log_burst<n>: a burst newer still. The server answers newest first.
const logRow = (n, id = `log_${n}`) => ({ id, at: new Date(Date.UTC(2026, 10, 1, 12, 0, 0) - n * 60000).toISOString(), platform: 'fb', pageId: 'spg_fb', pageName: 'Sara Shop', ruleId: 'srule_1', ruleName: 'Prices', actions: ['public'], skipped: [], outcome: 'sent', problemCode: '', error: '', source: 'webhook', latencySeconds: 12, retryAfter: null });
const newRow = n => logRow(-n, `log_new${n}`);
const burstRow = n => logRow(-1000 - n, `log_burst${n}`);
const range = (from, to, make = logRow) => Array.from({ length: to - from + 1 }, (_, i) => make(from + i));
const logReply = (rows, nextBefore, total = 120) => ({ rows, nextBefore, counters: { total, byAction: { dm: 0, public: total, like: 0 }, byOutcome: { sent: total } }, windowDays: 30, labels: {} });
const logPage = (from, to, nextBefore, total = 120) => logReply(range(from, to), nextBefore, total);

// ---- the studio in a sandbox, signed in as an Ads Studio customer on the online workspace

function studio() {
  const fixture = loadBrowserSource();
  const { sandbox, state, run } = fixture;
  Object.assign(sandbox, { URLSearchParams, URL });
  sandbox.window.URLSearchParams = URLSearchParams;
  const location = sandbox.window.location;
  const go = url => { const next = new URL(url, 'http://localhost'); location.pathname = next.pathname; location.search = next.search; location.href = next.href; };
  let entryState = null;
  sandbox.window.history = {
    get state() { return entryState; },
    get length() { return 1; },
    pushState(value, _title, url) { entryState = value; if (url) go(url); },
    replaceState(value, _title, url) { entryState = value; if (url) go(url); },
    go() {}, back() {}
  };
  sandbox.history = sandbox.window.history;
  for (const bundle of ['studio.js', 'studio-pages.js']) {
    for (const file of MANIFEST.lazy[bundle]) run(fs.readFileSync(path.join(ROOT, 'src', file), 'utf8'));
  }
  run('Security').escapeHtml = plainEscape;
  state.currentUser = { id: 'cust1', name: 'Customer One', role: 'Employee', permissions: { adCampaignRequests: ['viewOwn', 'add', 'editOwn', 'submitOwn'] }, subscriptions: ['ad_maker'] };
  state.users = [state.currentUser];
  state.currentView = 'ads-studio';
  state.adCampaignRequests = [];
  state.walletTransactions = [];
  state.serverMode = true;
  sandbox.isServerModeEnabled = () => true;
  run('hasSubscription = () => true');
  sandbox.refreshAdsStudioLimits = () => {};
  const notes = [];
  sandbox.showNotification = (title, message, type) => { notes.push({ title, message, type }); };
  let html = '';
  let drawing = false;
  sandbox.render = () => {
    if (drawing) return;
    drawing = true;
    try { html = String(run('renderAdsStudioView()')); } finally { drawing = false; }
  };
  // Every call waits until the test answers it (answer / fail); nothing answers on its own.
  const calls = [];
  sandbox.apiJson = (url, options = {}) => new Promise((resolve, reject) => {
    calls.push({ url: String(url), method: String(options.method || 'GET').toUpperCase(), body: options.body ? clone(options.body) : null, resolve, reject, done: false });
  });
  const waiting = (method, url) => calls.filter(call => !call.done && call.method === method && call.url === url);
  const answer = async (method, url, value) => {
    const call = waiting(method, url)[0];
    if (!call) throw new Error(`nothing waits for ${method} ${url}`);
    call.done = true;
    call.resolve(clone(value));
    await settle();
  };
  // The same for a call a check is about: no call waiting is that check's failure, not the whole test's.
  const answerIf = async (method, url, value) => {
    if (!waiting(method, url).length) return false;
    await answer(method, url, value);
    return true;
  };
  const count = (method, url) => calls.filter(call => call.method === method && call.url === url).length;
  const json = code => JSON.parse(String(run(`JSON.stringify(${code})`)));
  const draw = () => { sandbox.render(); return html; };
  // The first /me answer of the visit pins the layout (15h studioV2Layout) at the first draw.
  const signIn = async me => {
    run('studioLoadMe()');
    await answer('GET', '/api/studio/me', me);
    draw();
  };
  return { ...fixture, go, calls, waiting, answer, answerIf, count, json, draw, notes, signIn, html: () => html };
}

// A v2 customer on Pages & replies with the lists read (pages, rules, settings).
async function onRules(address = '/studio?tab=replies&section=rules') {
  const f = studio();
  f.go(address);
  await f.signIn(ME);
  await f.answer('GET', RULES, rulesReply([RULE_1, RULE_2]));
  await f.answer('GET', SETTINGS_PATH, SETTINGS);
  await f.answer('GET', PAGES, { pages: [PAGE_FB] });
  return f;
}

// The list was read more than 30 s ago (the owner looked at it, or typed a rule, for that long).
const listAged = (f, kind) => f.run(`_studioPg.slots[${JSON.stringify(kind)}].loadedAt -= 31000`);
const ruleIds = f => f.json('studioPgRules().map(rule => rule.id)');
const ruleEnabled = (f, id) => f.json(`(studioPgRule(${JSON.stringify(id)}) || {}).enabled`);

async function main() {
  // ================================================================ #1 the classic Posts tab's way to the composer
  {
    const f = studio();
    f.go('/studio?tab=dashboard');
    await f.signIn({ ...ME, ui: 'classic' });  // the layout of this visit: classic (the rollout is off for this customer)
    const pinned = f.json('studioV2Layout() && studioV2Layout().ui');
    // The owner switches the rollout on; the re-read every 5 minutes (studioLoadMe) now says v2. The layout of
    // the visit stays classic (15h: a layout change applies at the next entry), the handover reads /me.
    f.run('studioLoadMe(0)');
    await f.answer('GET', '/api/studio/me', ME);
    const state = f.json('{ ui: studioMe().ui, frame: studioV2Frame(), inV2: studioPgInV2() }');
    f.run("setAdsStudioTab('posts')");
    const postsTab = f.html();
    check('#1 setup: the visit is pinned classic while /me now says v2, and the classic Posts tab hands over to the v2 posts list',
      pinned === 'classic' && state.ui === 'v2' && state.frame === '' && state.inV2 === false
        && postsTab.includes('class="studio-classic"') && postsTab.includes('data-testid="studio-pg-classic"') && postsTab.includes('data-testid="studio-pg-posts-card"'),
      `pinned ${pinned} state ${JSON.stringify(state)}`);
    check('#1 the posts list the classic Posts tab hands over to has the way to the composer (studio-pg-posts-classic)',
      postsTab.includes('data-testid="studio-pg-posts-classic" onclick="studioPgPostsClassic()"'));
    // The classic Home's "+ New post" (socialBeginCompose) opens the Posts tab on that same list: it has the way too.
    f.run("setAdsStudioTab('dashboard'); socialBeginCompose();");
    const afterNewPost = f.html();
    check('#1 "+ New post" on the classic Home lands on a posts tab that has the way to the composer',
      f.run('_adsStudioActiveTab') === 'posts' && afterNewPost.includes('data-testid="studio-pg-posts-card"')
        && afterNewPost.includes('data-testid="studio-pg-posts-classic" onclick="studioPgPostsClassic()"'));
    // The Replies tab's Posts section (the same list, inside the replies handover) has it too.
    f.run("setAdsStudioTab('replies'); studioPgGo('posts');");
    const repliesPosts = f.html();
    check('#1 the Posts section of the classic Replies tab (same handover) has the way to the composer',
      repliesPosts.includes('data-testid="studio-pg" data-section="posts"') && repliesPosts.includes('data-testid="studio-pg-posts-classic"'));
    // The way works from this frame: the classic Posts tab with the composer and the post actions.
    f.run("setAdsStudioTab('posts')");
    const chose = f.run('studioPgPostsClassic()');
    const classicPosts = f.draw();
    check('#1 the way leads to the classic Posts tab (composer, "+ New post"), the handover gives way',
      chose === true && f.run('_adsStudioActiveTab') === 'posts' && classicPosts.includes('onclick="socialBeginCompose()"') && !classicPosts.includes('studio-pg-classic'));
    f.run('socialBeginCompose()');
    check('#1 then "+ New post" opens the classic composer', f.run('_social.screen') === 'compose' && !f.html().includes('studio-pg-posts-card'));
  }
  {
    // Unchanged: in the v2 frame the posts screen keeps both of its links; the 'way' to Pages & replies stays v2 only.
    const f = studio();
    f.go('/studio?tab=posts');
    await f.signIn(ME);
    const v2Posts = f.draw();
    check('#1 the v2 Posts screen keeps "Pages & replies" and the way to the composer',
      v2Posts.includes('data-testid="studio-v2-frame"') && v2Posts.includes('data-testid="studio-pg-posts-all" onclick="studioV2Open(\'replies\')"')
        && v2Posts.includes('data-testid="studio-pg-posts-classic" onclick="studioPgPostsClassic()"'));
    const g = studio();
    g.go('/studio?tab=dashboard');
    await g.signIn({ ...ME, ui: 'classic' });
    g.run('studioLoadMe(0)');
    await g.answer('GET', '/api/studio/me', ME);
    g.run("setAdsStudioTab('posts')");
    check('#1 the "Pages & replies" link (studioV2Open) still shows only in the v2 frame', !g.html().includes('studio-pg-posts-all'));
  }

  // ================================================================ #2 a list read older than a write never replaces it
  {
    // The switch: the redraw before the PATCH reads the list (more than 30 s old); the PATCH answers first.
    const f = await onRules();
    listAged(f, 'rules');
    f.run("studioPgRuleToggle('srule_1')");
    const order = f.calls.filter(call => call.url.startsWith(RULES)).slice(-2).map(call => `${call.method} ${call.url}`);
    await f.answer('PATCH', `${RULES}/srule_1`, { ...RULE_1, enabled: false });
    const afterPatch = ruleEnabled(f, 'srule_1');
    await f.answer('GET', RULES, rulesReply([RULE_1, RULE_2]));  // what that read saw: before the switch
    const afterOldRead = ruleEnabled(f, 'srule_1');
    const followUp = f.waiting('GET', RULES).length;
    if (followUp) await f.answer('GET', RULES, rulesReply([{ ...RULE_1, enabled: false }, RULE_2]));
    check('#2 setup: the switch\'s redraw sends GET /rules before the PATCH',
      JSON.stringify(order) === JSON.stringify([`GET ${RULES}`, `PATCH ${RULES}/srule_1`]), JSON.stringify(order));
    check('#2 switch: an older list read landing after the PATCH answer does not flip the switch back',
      afterPatch === false && afterOldRead === false && ruleEnabled(f, 'srule_1') === false,
      `after PATCH ${afterPatch}, after the older read ${afterOldRead}, end ${ruleEnabled(f, 'srule_1')}`);
    check('#2 switch: the list is read once more after the older read was set aside', followUp === 1, `follow-up reads ${followUp}`);
    check('#2 switch: the screen shows the rule switched off', /data-testid="studio-pg-rule-srule_1" data-enabled="0"/.test(f.html()));
  }
  {
    // The switch, other order: the older read lands first (it saw the list before the switch), then the PATCH.
    const f = await onRules();
    listAged(f, 'rules');
    f.run("studioPgRuleToggle('srule_1')");
    await f.answer('GET', RULES, rulesReply([RULE_1, RULE_2]));
    await f.answer('PATCH', `${RULES}/srule_1`, { ...RULE_1, enabled: false });
    check('#2 switch: when the older read lands before the PATCH answer, the answer still reaches the list on screen',
      ruleEnabled(f, 'srule_1') === false && /data-testid="studio-pg-rule-srule_1" data-enabled="0"/.test(f.html()), `end ${ruleEnabled(f, 'srule_1')}`);
  }
  {
    // Save: the owner wrote a new rule for more than 30 s; Save's redraw reads the list, then the POST goes.
    const f = await onRules('/studio?tab=replies&section=rules&id=new');
    f.run("studioPgRuleSet('name', 'Delivery'); studioPgRuleSet('keywordInput', 'delivery'); studioPgKeywordAdd(); studioPgRuleSet('publicReply', 'We deliver everywhere');");
    listAged(f, 'rules');
    const getsBefore = f.count('GET', RULES);
    f.run('studioPgRuleSave()');
    const order = f.calls.filter(call => call.url === RULES).slice(-2).map(call => call.method);
    await f.answer('POST', RULES, RULE_NEW);
    const afterPost = ruleIds(f);
    await f.answer('GET', RULES, rulesReply([RULE_1, RULE_2]));  // the read sent before the POST: no new rule in it
    const afterOldRead = ruleIds(f);
    const followUp = f.waiting('GET', RULES).length;
    if (followUp) await f.answer('GET', RULES, rulesReply([RULE_1, RULE_2, RULE_NEW]));
    check('#2 setup: Save\'s redraw sends GET /rules before the POST', JSON.stringify(order) === JSON.stringify(['GET', 'POST']) && f.count('GET', RULES) > getsBefore, JSON.stringify(order));
    check('#2 save: the new rule stays in the list when the older read lands after the POST answer',
      afterPost.includes('srule_new') && afterOldRead.includes('srule_new') && ruleIds(f).includes('srule_new') && f.notes.some(note => note.title === 'Rule saved'),
      `after POST ${JSON.stringify(afterPost)}, after the older read ${JSON.stringify(afterOldRead)}, end ${JSON.stringify(ruleIds(f))}`);
    check('#2 save: the forced re-read after the save is not swallowed by the older read (one more GET /rules)', followUp === 1, `follow-up reads ${followUp}`);
  }
  {
    // Delete from the editor of srule_2 (opened while the list was fresh, then more than 30 s on it).
    const f = await onRules('/studio?tab=replies&section=rules&id=srule_2');
    f.draw();
    listAged(f, 'rules');
    f.run('studioPgRuleDelete(); studioPgDeleteConfirm();');
    const order = f.calls.filter(call => call.url.startsWith(RULES)).slice(-2).map(call => call.method);
    await f.answer('DELETE', `${RULES}/srule_2`, { ok: true });
    const afterDelete = ruleIds(f);
    await f.answer('GET', RULES, rulesReply([RULE_1, RULE_2]));
    const afterOldRead = ruleIds(f);
    const followUp = f.waiting('GET', RULES).length;
    if (followUp) await f.answer('GET', RULES, rulesReply([RULE_1]));
    check('#2 setup: the delete\'s redraw sends GET /rules before the DELETE', JSON.stringify(order) === JSON.stringify(['GET', 'DELETE']), JSON.stringify(order));
    check('#2 delete: the deleted rule does not come back when the older read lands after the DELETE answer',
      !afterDelete.includes('srule_2') && !afterOldRead.includes('srule_2') && !ruleIds(f).includes('srule_2'),
      `after DELETE ${JSON.stringify(afterDelete)}, after the older read ${JSON.stringify(afterOldRead)}`);
  }
  {
    // The same reader holds the master switch (settings) and the pages (an admin's "Check now").
    const f = await onRules();
    listAged(f, 'settings');
    f.run('studioPgMaster()');
    await f.answer('PUT', SETTINGS_PATH, { ...SETTINGS, masterEnabled: false });
    await f.answer('GET', SETTINGS_PATH, SETTINGS);
    const masterAfterOldRead = f.json('studioPgSlot("settings").value.masterEnabled');
    if (f.waiting('GET', SETTINGS_PATH).length) await f.answer('GET', SETTINGS_PATH, { ...SETTINGS, masterEnabled: false });
    check('#2 master switch: an older settings read landing after the PUT answer does not switch auto-reply back on',
      masterAfterOldRead === false && f.json('studioPgSlot("settings").value.masterEnabled') === false, `after the older read ${masterAfterOldRead}`);
    // The other order, and a PUT answer it cannot use: only the switch changes, on the settings the read brought
    // (quiet hours changed on another device), not on the ones the switch started from.
    const m = await onRules();
    listAged(m, 'settings');
    m.run('studioPgMaster()');
    await m.answer('GET', SETTINGS_PATH, { ...SETTINGS, quietHours: { from: '23:00', to: '07:00' } });
    await m.answer('PUT', SETTINGS_PATH, null);
    check('#2 master switch: an answer it cannot use keeps the settings a read brought meanwhile (only the switch changes)',
      JSON.stringify(m.json('studioPgSlot("settings").value')) === JSON.stringify({ masterEnabled: false, quietFrom: '23:00', quietTo: '07:00' }),
      JSON.stringify(m.json('studioPgSlot("settings").value')));

    const a = studio();
    a.go('/studio?tab=replies&section=pages');
    await a.signIn({ ...ME, isAdmin: true, isStaff: true });
    await a.answer('GET', PAGES, { pages: [PAGE_FB] });
    listAged(a, 'pages');
    a.run("studioPgCheck('spg_fb')");
    await a.answer('POST', `${PAGES}/spg_fb/check`, { health: PAGE_FB_BROKEN.health });
    await a.answer('GET', PAGES, { pages: [PAGE_FB] });
    const stateAfterOldRead = a.json('studioPgPage("spg_fb").health.state');
    if (a.waiting('GET', PAGES).length) await a.answer('GET', PAGES, { pages: [PAGE_FB_BROKEN] });
    const b = studio();
    b.go('/studio?tab=replies&section=pages');
    await b.signIn({ ...ME, isAdmin: true, isStaff: true });
    await b.answer('GET', PAGES, { pages: [PAGE_FB] });
    listAged(b, 'pages');
    b.run("studioPgCheck('spg_fb')");
    await b.answer('GET', PAGES, { pages: [PAGE_FB] });  // the older read lands first this time
    await b.answer('POST', `${PAGES}/spg_fb/check`, { health: PAGE_FB_BROKEN.health });
    check('#2 page check: the health the check answered stays on the page, whichever of the older read and the check lands first',
      stateAfterOldRead === 'attention' && a.json('studioPgPage("spg_fb").health.state') === 'attention' && b.json('studioPgPage("spg_fb").health.state') === 'attention',
      `older read after the check ${stateAfterOldRead}; older read first ${b.json('studioPgPage("spg_fb").health.state')}`);
  }
  {
    // Kept: with no read on its way, a save reads the list exactly once more and opening a rule reads it once.
    const f = await onRules('/studio?tab=replies&section=rules&id=new');
    f.run("studioPgRuleSet('name', 'Delivery'); studioPgRuleSet('keywordInput', 'delivery'); studioPgKeywordAdd(); studioPgRuleSet('publicReply', 'We deliver everywhere'); studioPgRuleSave();");
    await f.answer('POST', RULES, RULE_NEW);
    const gets = f.count('GET', RULES);
    await f.answer('GET', RULES, rulesReply([RULE_1, RULE_2, RULE_NEW]));
    check('#2 kept: with no read on its way a save reads the list once more (2 GET /rules in all) and nothing after it',
      gets === 2 && f.count('GET', RULES) === 2 && f.waiting('GET', RULES).length === 0 && ruleIds(f).includes('srule_new'), `GET /rules ${f.count('GET', RULES)}`);
    const g = await onRules();
    listAged(g, 'rules');
    g.go('/studio?tab=replies&section=rules&id=srule_1');
    g.draw();
    const opened = g.count('GET', RULES);
    await g.answer('GET', RULES, rulesReply([RULE_1, RULE_2]));
    check('#2 kept: opening a rule whose list is old reads it once (the forced read joins the one the draw started, no second read)',
      opened === 2 && g.count('GET', RULES) === 2 && g.waiting('GET', RULES).length === 0, `GET /rules ${g.count('GET', RULES)}`);
  }

  // ================================================================ #3 the reply log keeps the rows "Show older" loaded
  const CUR_50 = '1761998400000:log_50';
  const CUR_100 = '1761995400000:log_100';
  const before = (cursor, base = LOG) => `${base}&before=${encodeURIComponent(cursor)}`;
  const logIds = f => f.json('_studioPg.log.rows.map(row => row.id)');
  // A v2 customer on the Reply log: the newest 50 rows, then 50 older ones through "Show older".
  const onOlderLog = async () => {
    const f = studio();
    f.go('/studio?tab=replies&section=log');
    await f.signIn(ME);
    await f.answer('GET', LOG, logPage(1, 50, CUR_50));
    f.run('studioPgLogMore()');
    await f.answer('GET', before(CUR_50), logPage(51, 100, CUR_100));
    return f;
  };
  {
    const f = await onOlderLog();
    const shown = logIds(f);
    f.run('_studioPg.log.loadedAt -= 31000');  // the owner reads the older rows for more than 30 s
    f.draw();  // a live-sync change, the inbox pulse or a language switch draws the screen again
    const pageOneAgain = f.waiting('GET', LOG).length;
    // Two replies came in meanwhile: the newest page starts with them and now ends at log_48.
    if (pageOneAgain) await f.answer('GET', LOG, logReply([newRow(2), newRow(1), ...range(1, 48)], '1761998520000:log_48', 122));
    const ids = logIds(f);
    const page = f.draw();
    check('#3 setup: 50 rows, then 100 after "Show older"', shown.length === 100 && shown[99] === 'log_100', `rows ${shown.length}`);
    check('#3 a draw 31 s after "Show older" still reads the newest rows (the two new replies, the fresh counters)',
      pageOneAgain === 1 && ids[0] === 'log_new2' && ids[1] === 'log_new1' && f.json('_studioPg.log.counters.total') === 122 && page.includes('data-testid="studio-pg-log-log_new2"'),
      `page-1 reads ${pageOneAgain}, first rows ${JSON.stringify(ids.slice(0, 3))}, total ${f.json('_studioPg.log.counters.total')}`);
    check('#3 the rows "Show older" loaded survive that read: under the fresh page, each once, in order',
      ids.length === 102 && JSON.stringify(ids.slice(2)) === JSON.stringify(range(1, 100).map(row => row.id)) && page.includes('data-testid="studio-pg-log-log_100"'),
      `rows ${ids.length}, last ${ids[ids.length - 1]}`);
    check('#3 "Show older" still goes on from the deepest row', page.includes('data-testid="studio-pg-log-more"') && f.json('_studioPg.log.next') === CUR_100, `next ${f.json('_studioPg.log.next')}`);
    f.run('studioPgLogMore()');
    const deeper = f.waiting('GET', before(CUR_100)).length;
    if (deeper) await f.answer('GET', before(CUR_100), logReply(range(101, 120), null, 122));
    check('#3 and reads the page after log_100 (where the list ends)',
      deeper === 1 && logIds(f).length === 122 && logIds(f)[121] === 'log_120' && !f.draw().includes('data-testid="studio-pg-log-more"'), `reads ${deeper}, rows ${logIds(f).length}`);
  }
  {
    // "Show older", then the owner leaves the log for Rules (to change a rule) and comes back 20 minutes later
    // to see whether replies go out now: the newest rows and the counters are read again.
    const f = await onOlderLog();
    f.run("studioPgGo('rules')");
    f.draw();
    for (const [method, url, value] of [['GET', RULES, rulesReply([RULE_1])], ['GET', SETTINGS_PATH, SETTINGS], ['GET', PAGES, { pages: [PAGE_FB] }]]) {
      if (f.waiting(method, url).length) await f.answer(method, url, value);
    }
    f.run('_studioPg.log.loadedAt -= 20 * 60 * 1000');
    const readsBefore = f.count('GET', LOG);
    f.run("studioPgGo('log')");
    f.draw();
    const onReturn = f.count('GET', LOG) - readsBefore;
    const twelveNew = logReply([...range(1, 12, newRow).reverse(), ...range(1, 38)], '1761998520000:log_38', 132);
    if (f.waiting('GET', LOG).length) await f.answer('GET', LOG, twelveNew);
    const ids = logIds(f);
    const page = f.draw();
    check('#3 Show older, leave the log, come back 20 min later: the newest rows and the counters are read again',
      onReturn === 1 && f.json('_studioPg.log.counters.total') === 132 && ids[0] === 'log_new12' && page.includes('data-testid="studio-pg-log-log_new12"') && page.includes('>132<'),
      `reads on return ${onReturn}, total ${f.json('_studioPg.log.counters.total')}, first ${ids[0]}`);
    check('#3 and the rows "Show older" loaded are still under them', ids.length === 112 && ids[111] === 'log_100' && new Set(ids).size === 112, `rows ${ids.length}`);
    f.run('_studioPg.log.loadedAt -= 40 * 60 * 1000');
    const readsLater = f.count('GET', LOG);
    f.draw();
    const later = f.count('GET', LOG) - readsLater;
    if (f.waiting('GET', LOG).length) await f.answer('GET', LOG, twelveNew);
    check('#3 the log keeps refreshing: a draw 30 s or more after that reads the newest rows again (the older rows still stay)',
      later === 1 && logIds(f).length === 112, `reads ${later}, rows ${logIds(f).length}`);
    // The same through another studio tab: Home, then back to the log a minute later (the addresses as the
    // browser's Back and Forward leave them; this harness's history.go does not move).
    f.go('/studio?tab=home');
    const home = f.draw();
    f.run('_studioPg.log.loadedAt -= 60 * 1000');
    const readsHome = f.count('GET', LOG);
    f.go('/studio?tab=replies&section=log');
    const back = f.draw();
    const fromHome = f.count('GET', LOG) - readsHome;
    check('#3 leaving for Home and coming back a minute later reads the newest rows again too',
      !home.includes('data-testid="studio-pg-log-card"') && back.includes('data-testid="studio-pg-log-card"') && fromHome === 1, `reads ${fromHome}`);
  }
  {
    // More replies came in than a page holds: the newest page shares no row with the list. It replaces the list
    // with its own "Show older", so no gap hides between it and the older rows.
    const f = await onOlderLog();
    f.run('_studioPg.log.loadedAt -= 31000');
    f.draw();
    const burst = await f.answerIf('GET', LOG, logReply(range(1, 50, burstRow).reverse(), '1762060000000:log_burst1', 170));
    const ids = logIds(f);
    check('#3 a newest page that shares no row with the list replaces it (no hidden gap) and "Show older" goes on from it',
      burst && ids.length === 50 && ids[0] === 'log_burst50' && !ids.includes('log_1') && f.json('_studioPg.log.next') === '1762060000000:log_burst1',
      `read ${burst}, rows ${ids.length}, next ${f.json('_studioPg.log.next')}`);
    // A newest page with no next page is the whole list: it replaces the rows.
    const g = await onOlderLog();
    g.run('_studioPg.log.loadedAt -= 31000');
    g.draw();
    const whole = await g.answerIf('GET', LOG, logPage(1, 30, null, 30));
    check('#3 a newest page with no next page is the whole list and replaces the rows',
      whole && logIds(g).length === 30 && g.json('_studioPg.log.next') === null && !g.draw().includes('data-testid="studio-pg-log-more"'), `read ${whole}, rows ${logIds(g).length}`);
  }
  {
    // Under a filter a row leaves the list when its outcome changes: above the last row the newest page shares
    // with the list it goes; the older rows below stay as read.
    const f = studio();
    f.go('/studio?tab=replies&section=log');
    await f.signIn(ME);
    await f.answer('GET', LOG, logPage(1, 50, CUR_50));
    const WAITING = `${LOG}&status=waiting`;
    f.run("studioPgLogFilter('waiting')");
    await f.answer('GET', WAITING, logPage(1, 50, CUR_50));
    f.run('studioPgLogMore()');
    await f.answer('GET', before(CUR_50, WAITING), logPage(51, 100, CUR_100));
    f.run('_studioPg.log.loadedAt -= 31000');
    f.draw();
    const read = await f.answerIf('GET', WAITING, logReply([...range(1, 2), ...range(4, 51)], '1761998340000:log_51'));  // log_3 was sent meanwhile
    const ids = logIds(f);
    check('#3 under a filter the row that left the newest page goes, the older rows stay',
      read && ids.length === 99 && !ids.includes('log_3') && ids[98] === 'log_100' && new Set(ids).size === 99 && f.json('_studioPg.log.next') === CUR_100, `read ${read}, rows ${ids.length}`);
  }
  {
    // Kept: Refresh and a filter change start again from the newest rows; with the newest rows only, a draw
    // 30 s on reads them again and they replace the list, as before.
    const f = await onOlderLog();
    f.run('studioPgRefresh()');
    await f.answer('GET', LOG, logPage(1, 50, CUR_50));
    check('#3 kept: Refresh reads the newest rows again and starts the list over', logIds(f).length === 50 && f.json('_studioPg.log.next') === CUR_50, `rows ${logIds(f).length}`);
    f.run('_studioPg.log.loadedAt -= 31000');
    f.draw();
    const autoRead = f.waiting('GET', LOG).length;
    if (autoRead) await f.answer('GET', LOG, logReply([newRow(1), ...range(1, 49)], '1761998460000:log_49', 121));
    check('#3 kept: with the newest rows only, a draw 30 s on reads them again and they replace the list',
      autoRead === 1 && logIds(f).length === 50 && logIds(f)[0] === 'log_new1' && f.json('_studioPg.log.next') === '1761998460000:log_49', `reads ${autoRead}, rows ${logIds(f).length}`);
    f.run('studioPgLogMore()');
    await f.answer('GET', before('1761998460000:log_49'), logPage(50, 99, null));
    f.run("studioPgLogFilter('failed')");
    await f.answer('GET', `${LOG}&status=failed`, logPage(1, 3, null));
    check('#3 kept: a filter change starts from the newest rows of that outcome', JSON.stringify(logIds(f)) === JSON.stringify(['log_1', 'log_2', 'log_3']), JSON.stringify(logIds(f)));
    f.run("studioPgLogFilter('')");
    await f.answer('GET', LOG, logPage(1, 50, CUR_50));
    f.run('_studioPg.log.loadedAt -= 31000');
    f.draw();
    const afterFilter = f.waiting('GET', LOG).length;
    check('#3 kept: the automatic read comes back after a filter change', afterFilter === 1, `reads ${afterFilter}`);
  }

  console.log(failures ? `\n${failures} check(s) failed` : '\nAll checks passed');
  process.exit(failures ? 1 : 0);
}

main().catch(error => {
  console.log(`FAIL  the test itself threw: ${error && error.stack || error}`);
  process.exit(1);
});
