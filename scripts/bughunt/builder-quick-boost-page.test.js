#!/usr/bin/env node
'use strict';
// Bug hunt s08 (builder-quick-boost-page): the quick boost post picker of the Studio v2 request builder
// (src/systems/ads_studio/15l-studio-builder.js) for a customer with two linked pages, Shop One and Shop Two.
//
// 1. The picker starts on the opened request's own page, not on the page an earlier request in the same
//    tab showed; tapping the request's own page keeps its chosen post (src-studio-83#2, src-studio-84#1).
// 2. Moving a re-opened quick boost to another page drops the destination that was only the old post's
//    link, so the new post's link becomes it, as ChoosePost and the post link box already do (r8 #16)
//    (src-studio-83#1, src-studio-84#2). A destination the customer typed stays.
//
// The authoritative sources run in a vm sandbox: the startup files (scripts/helpers/load-browser-source.js)
// and the lazy studio.js files of src/manifest.json, signed in as a customer, with a fake history wired to
// the real router, a scripted apiJson and a fake server row that merges the builder's saves (what the team
// desk reads). Node built-ins only; prints each check and exits 1 when one fails.

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const loadBrowserSource = require('../helpers/load-browser-source.js');

const ROOT = path.resolve(__dirname, '..', '..');
const plainEscape = value => (value === null || value === undefined ? '' : String(value)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;'));
const settle = () => new Promise(resolve => setImmediate(resolve));

const STUDIO_ME = { ui: 'v2', staffDesk: 'classic', isAdmin: false, isStaff: false, services: { help: true, stopRequest: true, tiktok: false }, intake: { open: true }, contact: {}, serviceHours: {} };
const PAGES = [
  { id: 'spg_p1', name: 'Shop One', hasFacebook: true, hasInstagram: false, healthy: true },
  { id: 'spg_p2', name: 'Shop Two', hasFacebook: true, hasInstagram: false, healthy: true }
];
const post = (pageId, id, text) => ({ id, platform: 'fb', excerpt: text, imageUrl: '', permalink: `https://www.facebook.com/${pageId}/posts/${id}`, createdAt: '2026-11-20T10:00:00Z' });
const POST_1 = post('spg_p1', '111_1', 'Shop One offer');
const POST_1B = post('spg_p1', '111_3', 'Shop One second offer');
const POST_2 = post('spg_p2', '222_2', 'Shop Two offer');
const TYPED = 'https://example.com/menu';

let failures = 0;
function check(name, ok, detail = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`);
  if (!ok) {
    failures += 1;
    if (detail) console.log(`      ${detail}`);
  }
}

function fixture() {
  const f = loadBrowserSource();
  const { sandbox, state, run } = f;
  Object.assign(sandbox, { URLSearchParams, URL, AbortController });
  sandbox.window.URLSearchParams = URLSearchParams;
  sandbox.performance = sandbox.window.performance = { getEntriesByType: () => [{ type: 'navigate', name: 'http://localhost/ads-studio' }], now: () => 0 };
  // Queued timers: flush() runs the ones due now; the autosave's 1.2 s timer waits for save() below.
  let timers = [];
  let seq = 0;
  sandbox.setTimeout = sandbox.window.setTimeout = (fn, ms) => { seq += 1; timers.push({ id: seq, fn, ms: Number(ms) || 0 }); return seq; };
  sandbox.clearTimeout = sandbox.window.clearTimeout = id => { timers = timers.filter(timer => timer.id !== id); };
  const location = sandbox.window.location;
  const entries = [{ state: { view: 'ads-studio' }, url: '/ads-studio?tab=home' }];
  let index = 0;
  const apply = url => { const next = new URL(url, 'http://localhost'); location.pathname = next.pathname; location.search = next.search; location.href = next.href; };
  apply(entries[0].url);
  const listeners = [];
  sandbox.window.addEventListener = (type, fn, capture) => { if (type === 'popstate') listeners.push({ fn, capture: !!capture }); };
  const pop = () => [...listeners.filter(l => l.capture), ...listeners.filter(l => !l.capture)].forEach(l => l.fn({ state: entries[index].state }));
  sandbox.window.history = {
    get state() { return entries[index].state; },
    get length() { return entries.length; },
    pushState(value, _title, url) { entries.splice(index + 1); entries.push({ state: value, url: url || entries[index].url }); index += 1; apply(entries[index].url); },
    replaceState(value, _title, url) { entries[index] = { state: value, url: url || entries[index].url }; apply(entries[index].url); },
    go(delta) { const to = Math.max(0, Math.min(entries.length - 1, index + Number(delta || 0))); if (to !== index) { index = to; apply(entries[index].url); sandbox.setTimeout(pop, 0); } },
    back() { this.go(-1); }
  };
  sandbox.history = sandbox.window.history;
  let html = '';
  // The builder asks the document whether its screen is drawn already (studioBuilderEntering).
  sandbox.document.querySelector = selector => {
    const m = /^\[data-testid="([^"]+)"\]$/.exec(selector);
    return m && html.includes(`data-testid="${m[1]}"`) ? { getAttribute: () => null } : null;
  };
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'src', 'manifest.json'), 'utf8'));
  for (const file of manifest.lazy['studio.js']) {
    vm.runInContext(fs.readFileSync(path.join(ROOT, 'src', file), 'utf8'), sandbox, { filename: `src/${file}` });
  }
  run('Security').escapeHtml = plainEscape;
  state.currentUser = { id: 'cust1', name: 'Customer One', role: 'Employee', permissions: { adCampaignRequests: ['viewOwn', 'add', 'editOwn', 'submitOwn', 'deleteOwn', 'stopOwn'] }, subscriptions: ['ad_maker'] };
  state.users = [state.currentUser];
  state.currentView = 'ads-studio';
  state.adCampaignRequests = [];
  state.walletTransactions = [];
  state.serviceSubscriptions = [{ id: 'sub1', userId: 'cust1', serviceId: 'ad_maker', status: 'active', expiresAt: new Date(Date.now() + 20 * 86400000).toISOString() }];
  state.serverMode = true;
  sandbox.isServerModeEnabled = () => true;
  run('hasSubscription = () => true');
  sandbox.refreshAdsStudioLimits = () => {};
  sandbox.render = () => {
    html = state.currentView === 'ads-studio' ? String(run('renderAdsStudioView()')) : '';
    run(`_lastRenderedView = ${JSON.stringify(state.currentView)}`);
  };
  sandbox.forceFullRender = sandbox.render;
  // The server: its stored rows (a save merges the fields it sends) and its read replies.
  const rows = Object.create(null);
  const patches = [];
  const replies = Object.create(null);
  sandbox.apiJson = async (url, options = {}) => {
    const stored = /^\/api\/collections\/adCampaignRequests\/([^?]+)\?include_media=false$/.exec(url);
    if (stored && rows[decodeURIComponent(stored[1])]) {
      const data = JSON.parse(JSON.stringify(rows[decodeURIComponent(stored[1])]));
      return { id: data.id, data, lastModified: data._lastModified };
    }
    const reply = replies[url];
    if (typeof reply === 'function') return reply(options);
    if (reply !== undefined) return JSON.parse(JSON.stringify(reply));
    throw Object.assign(new Error(`Unexpected call ${url}`), { status: 404 });
  };
  const posts = (pageId, list) => ({ pageId, posts: list, checkedAt: '2026-11-21T10:00:00Z', platforms: { fb: { state: 'ok' } } });
  replies['/api/studio/wallet/summary'] = { usd: { availableMinor: 100000, reservedMinor: 0 }, pendingPayments: [] };
  replies['/api/studio/campaigns/summary'] = {};
  replies['/api/studio/ad-options'] = { goals: [], locations: [{ key: 'libya', labelEn: 'All of Libya', labelAr: 'كل ليبيا' }] };
  replies['/api/studio/pages'] = { pages: PAGES };
  replies['/api/studio/pages/spg_p1/recent-posts'] = posts('spg_p1', [POST_1, POST_1B]);
  replies['/api/studio/pages/spg_p2/recent-posts'] = posts('spg_p2', [POST_2]);
  sandbox.apiCreateEntity = async (_collection, data) => {
    rows[data.id] = { ...data, status: 'Draft', createdBy: 'cust1', _lastModified: 1000 };
    return { id: data.id, data: { ...rows[data.id] }, lastModified: 1000 };
  };
  sandbox.apiPatchEntity = async (_collection, id, changes, base) => {
    patches.push({ id, changes: JSON.parse(JSON.stringify(changes)) });
    rows[id] = { ...rows[id], ...changes, _lastModified: base + 1 };
    return { id, data: { ...rows[id] }, lastModified: base + 1 };
  };
  run('setupUrlRouting()');
  replies['/api/studio/me'] = STUDIO_ME;
  run(`_studioMe.forUser = 'cust1'; _studioMe.value = studioCleanMe(${JSON.stringify(STUDIO_ME)}); _studioMe.loadedAt = Date.now();`);
  // Runs the timers due now (and those they start), letting the promises settle between rounds.
  const flush = async () => {
    for (let round = 0; round < 20; round++) {
      for (let i = 0; i < 4; i++) await settle();
      const due = timers.filter(timer => timer.ms <= 0);
      if (!due.length) return;
      timers = timers.filter(timer => timer.ms > 0);
      due.forEach(timer => timer.fn());
    }
  };
  const draw = () => { sandbox.render(); return html; };
  // Draws the open step until its lists have loaded (pages, then the shown page's posts).
  const show = async () => { draw(); await flush(); draw(); await flush(); return draw(); };
  // The autosave, now (its timer is 1.2 s): what the next save sends reaches the server row.
  const save = async () => { run('studioBuilderFlush()'); await flush(); };
  const json = code => JSON.parse(run(`JSON.stringify(${code})`));
  const today = run('studioBuilderToday()');
  // A quick boost saved earlier by the builder, as the server keeps it (and this device's copy of it).
  const store = (id, page, chosen, destination) => {
    const row = {
      id, status: 'Draft', createdBy: 'cust1', _lastModified: 1000, name: 'Boost a post',
      boostType: 'boost_post', goalDetail: 'post_engagement', objective: 'engagement', platforms: ['facebook'],
      pageName: page.name, connectedAssetId: page.id,
      sourcePostId: chosen.id, sourcePostPlatform: 'fb', sourcePostRef: chosen.permalink, destination,
      callToAction: 'Learn More', locationKeys: ['libya'], locations: ['All of Libya'], ageMin: 18, ageMax: 65, genders: ['all'],
      startDate: today, durationDays: 7, endDate: run(`adsStudioEndDateFor(${JSON.stringify(today)}, 7)`),
      budgetMinorUSD: 2000, budgetType: 'lifetime', notes: '', creativeImages: []
    };
    rows[id] = { ...row };
    state.adCampaignRequests.push({ ...row });
  };
  return { ...f, rows, patches, replies, flush, draw, show, save, json, store };
}

// The page chip index (0 Shop One, 1 Shop Two) drawn as pressed / the post drawn as pressed.
const chipPressed = (html, index) => html.includes(`aria-pressed="true" onclick="studioBuilderChoosePage(${index})"`);
const postPressed = (html, id) => new RegExp(`data-post-id="${id}" data-testid="studio-builder-post-\\d+" aria-pressed="true"`).test(html);
const button = id => `{ getAttribute: () => ${JSON.stringify(id)} }`;
const draftOf = f => f.json('{ id: _studioBuilder.session.draft.sourcePostId, ref: _studioBuilder.session.draft.sourcePostRef, page: _studioBuilder.session.draft.connectedAssetId, destination: _studioBuilder.session.draft.destination }');
const payloadOf = f => f.json('studioBuilderPayload(_studioBuilder.session.draft, _studioBuilder.session)');

async function main() {
  // ---- 1. A request for Shop Two, opened after a new quick boost showed Shop One in the same tab.
  {
    const f = fixture();
    const { run } = f;
    f.draw();
    run("studioHomeGoal('promote')");
    await f.show();
    const first = run('_studioBuilder.pages.pageId');
    check('control: a new quick boost shows the first linked page (Shop One)', first === 'spg_p1', `pageId ${first}`);
    f.store('campaign_shop2', PAGES[1], POST_2, POST_2.permalink);
    // Continue reads the pages again in the background; the picker must not wait for that answer (a slow
    // or failed re-read keeps the list on screen).
    let release = null;
    f.replies['/api/studio/pages'] = () => new Promise(resolve => { release = resolve; });
    const opened = await run("studioBuilderEdit('campaign_shop2')");
    await f.flush();
    const early = run('_studioBuilder.pages.pageId');
    const earlyHtml = f.draw();
    check('Continue on the Shop Two request moves the post picker to Shop Two at once (the pages re-read still waiting)',
      opened === true && typeof release === 'function' && early === 'spg_p2' && chipPressed(earlyHtml, 1),
      `opened ${opened}, re-read waiting ${typeof release === 'function'}, picker page ${early}, Shop Two pressed ${chipPressed(earlyHtml, 1)}`);
    f.replies['/api/studio/pages'] = { pages: PAGES };
    if (release) release({ pages: PAGES });
    const html = await f.show();
    const shown = run('_studioBuilder.pages.pageId');
    check('the picker stays on Shop Two once the pages are read again', shown === 'spg_p2', `picker page ${shown}`);
    check('the Shop Two chip is drawn pressed, the Shop One chip is not', chipPressed(html, 1) && !chipPressed(html, 0),
      `Shop One pressed ${chipPressed(html, 0)}, Shop Two pressed ${chipPressed(html, 1)}`);
    check("Shop Two's posts are listed with the request's chosen post (222_2) pressed", postPressed(html, POST_2.id) && !html.includes(`data-post-id="${POST_1.id}"`),
      `222_2 pressed ${postPressed(html, POST_2.id)}, Shop One's 111_1 listed ${html.includes(`data-post-id="${POST_1.id}"`)}`);
    run('studioBuilderChoosePage(1)');
    const kept = draftOf(f);
    const problems = f.json("studioBuilderStepProblems(_studioBuilder.session, 'promote')");
    check("tapping the request's own page (Shop Two) keeps its chosen post", kept.id === POST_2.id && kept.ref === POST_2.permalink && kept.page === 'spg_p2' && !Object.keys(problems).length,
      `draft ${JSON.stringify(kept)}, promote problems ${JSON.stringify(problems)}`);
    await f.save();
    const row = f.rows.campaign_shop2;
    check('the stored request keeps its post after that tap', row.sourcePostId === POST_2.id && row.sourcePostRef === POST_2.permalink && row.destination === POST_2.permalink,
      `row post ${row.sourcePostId} ref ${row.sourcePostRef} destination ${row.destination}`);
    // The customer moves the request to Shop One: a forced re-read of the pages (Refresh) keeps that choice.
    run('studioBuilderChoosePage(0)');
    run('studioBuilderRetryPages()');
    await f.flush();
    const moved = run('_studioBuilder.pages.pageId');
    check('control: a re-read of the pages keeps the page the customer tapped', moved === 'spg_p1', `picker page ${moved}`);
    // A new quick boost has no page of its own: it keeps the page shown last.
    run("studioHomeGoal('promote')");
    await f.show();
    const fresh = run('_studioBuilder.pages.pageId');
    check('control: a new quick boost keeps the page shown last', fresh === 'spg_p1', `picker page ${fresh}`);
  }

  // ---- 2. A re-opened quick boost of Shop One's post (stored destination = that post's link) moved to Shop Two.
  {
    const f = fixture();
    const { run } = f;
    f.draw();
    f.store('campaign_shop1', PAGES[0], POST_1, POST_1.permalink);
    await run("studioBuilderEdit('campaign_shop1')");
    await f.show();
    const start = run('_studioBuilder.pages.pageId');
    check('control: a fresh tab opens the picker on the request\'s page (Shop One)', start === 'spg_p1', `picker page ${start}`);
    run('studioBuilderChoosePage(1)');
    await f.show();
    run(`studioBuilderChoosePost(0, ${button(POST_2.id)})`);
    const payload = payloadOf(f);
    check("moved to Shop Two and its post picked: the request's destination is the new post's link",
      payload.connectedAssetId === 'spg_p2' && payload.sourcePostId === POST_2.id && payload.sourcePostRef === POST_2.permalink && payload.destination === POST_2.permalink,
      `payload page ${payload.connectedAssetId} post ${payload.sourcePostId} ref ${payload.sourcePostRef} destination ${payload.destination}`);
    await f.save();
    const row = f.rows.campaign_shop1;
    const sent = f.patches.some(p => p.id === 'campaign_shop1' && p.changes.destination === POST_2.permalink);
    check("the save sends that destination: the stored request no longer points at Shop One's old post",
      sent && row.connectedAssetId === 'spg_p2' && row.sourcePostRef === POST_2.permalink && row.destination === POST_2.permalink,
      `destination sent ${sent}; row page ${row.connectedAssetId} ref ${row.sourcePostRef} destination ${row.destination}; patches ${JSON.stringify(f.patches.map(p => Object.keys(p.changes)))}`);
  }

  // ---- 3. The same, through a page tap away and back, then another post of the first page.
  {
    const f = fixture();
    const { run } = f;
    f.draw();
    f.store('campaign_back', PAGES[0], POST_1, POST_1.permalink);
    await run("studioBuilderEdit('campaign_back')");
    await f.show();
    run('studioBuilderChoosePage(1)');
    await f.show();
    run('studioBuilderChoosePage(0)');
    await f.show();
    run(`studioBuilderChoosePost(1, ${button(POST_1B.id)})`);
    const payload = payloadOf(f);
    check("a page tap away and back, then another Shop One post: that post's link is the destination",
      payload.sourcePostRef === POST_1B.permalink && payload.destination === POST_1B.permalink,
      `payload ref ${payload.sourcePostRef} destination ${payload.destination}`);
  }

  // ---- 4. The same, with the new post's link pasted after the page tap.
  {
    const f = fixture();
    const { run } = f;
    f.draw();
    f.store('campaign_paste', PAGES[0], POST_1, POST_1.permalink);
    await run("studioBuilderEdit('campaign_paste')");
    await f.show();
    run('studioBuilderChoosePage(1)');
    await f.show();
    run('studioBuilderShowPasteLink()');
    run(`studioBuilderInput('postLink', { value: ${JSON.stringify(POST_2.permalink)} })`);
    const payload = payloadOf(f);
    check('a page tap, then a pasted post link: the pasted link is the destination',
      payload.sourcePostRef === POST_2.permalink && payload.destination === POST_2.permalink,
      `payload ref ${payload.sourcePostRef} destination ${payload.destination}`);
  }

  // ---- 5. Must not change: a destination the customer typed stays; inside one visit the post's link follows.
  {
    const f = fixture();
    const { run } = f;
    f.draw();
    f.store('campaign_typed', PAGES[0], POST_1, TYPED);  // e.g. a full request converted to a quick boost
    await run("studioBuilderEdit('campaign_typed')");
    await f.show();
    run('studioBuilderChoosePage(1)');
    await f.show();
    run(`studioBuilderChoosePost(0, ${button(POST_2.id)})`);
    const typed = payloadOf(f);
    check('control: a destination the customer typed stays through a page change', typed.sourcePostRef === POST_2.permalink && typed.destination === TYPED,
      `payload ref ${typed.sourcePostRef} destination ${typed.destination}`);
    run("studioHomeGoal('promote')");
    await f.show();
    run('studioBuilderChoosePage(0)');
    await f.show();
    run(`studioBuilderChoosePost(0, ${button(POST_1.id)})`);
    run('studioBuilderChoosePage(1)');
    await f.show();
    run(`studioBuilderChoosePost(0, ${button(POST_2.id)})`);
    const visit = payloadOf(f);
    check('control: inside one visit the new post\'s link is the destination', visit.sourcePostRef === POST_2.permalink && visit.destination === POST_2.permalink,
      `payload ref ${visit.sourcePostRef} destination ${visit.destination}`);
  }

  // ---- 6. "Another page" drops the post the same way (the derived destination with it, a typed one stays).
  {
    const f = fixture();
    const { run } = f;
    run('studioBuilderSync()');  // the builder knows the account first (its first call resets an unknown one)
    const open = destination => run(`studioBuilderOpenSession('boost', Object.assign(newAdsStudioDraft(), { id: 'other_${destination === TYPED ? 'typed' : 'derived'}', status: 'Draft',
      boostType: 'boost_post', goalDetail: 'post_engagement', objective: 'engagement', platforms: ['facebook'], pageName: 'Shop One', connectedAssetId: 'spg_p1',
      sourcePostId: ${JSON.stringify(POST_1.id)}, sourcePostPlatform: 'fb', sourcePostRef: ${JSON.stringify(POST_1.permalink)}, destination: ${JSON.stringify(destination)} }), { created: true, baseline: 5 });
      studioBuilderOtherPage();`);
    open(POST_1.permalink);
    const derived = draftOf(f);
    open(TYPED);
    const typed = draftOf(f);
    check('"Another page" drops the post and the destination that was only its link',
      derived.id === '' && derived.ref === '' && derived.page === '' && derived.destination === '',
      `draft ${JSON.stringify(derived)}`);
    check('control: "Another page" keeps a destination the customer typed', typed.id === '' && typed.destination === TYPED, `draft ${JSON.stringify(typed)}`);
  }

  // ---- 7. A request whose page is no longer linked: tapping the page the picker shows drops the old page's post.
  {
    const f = fixture();
    const { run } = f;
    f.draw();
    f.store('campaign_gone', { id: 'spg_gone', name: 'Old Shop' }, post('spg_gone', '999_9', 'Old shop post'), 'https://www.facebook.com/spg_gone/posts/999_9');
    await run("studioBuilderEdit('campaign_gone')");
    await f.show();
    const shown = run('_studioBuilder.pages.pageId');
    run(`studioBuilderChoosePage(${PAGES.findIndex(page => page.id === shown)})`);
    const draft = draftOf(f);
    check("a request whose page is no longer linked: choosing a linked page drops the old page's post and its derived link",
      shown === 'spg_p1' && draft.page === 'spg_p1' && draft.id === '' && draft.ref === '' && draft.destination === '',
      `picker page ${shown}, draft ${JSON.stringify(draft)}`);
  }

  // ---- 8. A request for a page linked after this tab read the pages: the re-read moves the picker to it.
  {
    const f = fixture();
    const { run } = f;
    f.draw();
    f.replies['/api/studio/pages'] = { pages: [PAGES[0]] };  // only Shop One is linked yet
    run("studioHomeGoal('promote')");
    await f.show();
    f.replies['/api/studio/pages'] = { pages: PAGES };  // the team links Shop Two; a Shop Two request is saved
    f.store('campaign_later', PAGES[1], POST_2, POST_2.permalink);
    await run("studioBuilderEdit('campaign_later')");
    const html = await f.show();
    const shown = run('_studioBuilder.pages.pageId');
    check('a request for a page linked since the pages were read: the re-read moves the picker to that page',
      shown === 'spg_p2' && chipPressed(html, 1) && postPressed(html, POST_2.id),
      `picker page ${shown}, Shop Two pressed ${chipPressed(html, 1)}, 222_2 pressed ${postPressed(html, POST_2.id)}`);
  }

  console.log(failures ? `\n${failures} check(s) failed` : '\nAll checks passed');
  process.exit(failures ? 1 : 0);
}

main().catch(error => {
  console.error(error && error.stack ? error.stack : error);
  process.exit(1);
});
