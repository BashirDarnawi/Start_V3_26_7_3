#!/usr/bin/env node
'use strict';
/**
 * Round-5 regression checks for src/systems/ads_studio/15l-studio-builder.js (the Studio v2 request builder).
 *
 *  #78 A request saved by the classic wizard has its places only as free text (`locations`, e.g. ['Libya'] or
 *      ['Tripoli', 'Benghazi']); the classic wizard never writes the chips' `locationKeys`, and the server
 *      accepts `locations` alone at submit. The builder read only `locationKeys`, so such a request showed
 *      "Audience: —", pressed no chip and refused Send with "Choose at least one place.", and a chip tap
 *      replaced the stored places (one tap on Tripoli dropped Benghazi). Now:
 *      - places that are all chips (by key, English or Arabic name, any case; an old entry holding several is
 *        split as the classic box splits them) press those chips, are named in the review and the quick
 *        boost's "Who sees it", count for Send, and a tap adds to or removes from them;
 *      - places that are not all chips (or the whole country with a city, or more than the 25 chips a request
 *        may hold) are named as written (escaped), count for Send, and the places step says a chip replaces
 *        them;
 *      - nothing about places is written until a chip is chosen: the request is sent with its stored places.
 *
 * The authoritative sources run in a vm sandbox: the startup files (scripts/helpers/load-browser-source.js)
 * and the lazy studio.js files of src/manifest.json, signed in as a customer, with a fake history wired to the
 * real router, a scripted apiJson and a fake server row that merges the builder's saves.
 *
 * Run: node scripts/bughunt/r5-15l_studio_builder.test.js
 */

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const loadBrowserSource = require('../helpers/load-browser-source.js');

const ROOT = path.resolve(__dirname, '..', '..');
const plainEscape = value => (value === null || value === undefined ? '' : String(value)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;'));
const settle = () => new Promise(resolve => setImmediate(resolve));

const UID = 'cust_r5l';
const STUDIO_ME = { ui: 'v2', staffDesk: 'classic', isAdmin: false, isStaff: false, services: { help: true, stopRequest: true, tiktok: false }, intake: { open: true }, contact: {}, serviceHours: {} };
// The server's chips, as GET /api/studio/ad-options sends them: LIBYA_LOCATIONS of ad_campaign_fields.py, in its order.
const CHIPS = (() => {
  const py = fs.readFileSync(path.join(ROOT, 'server', 'systems', 'ads_studio', 'ad_campaign_fields.py'), 'utf8');
  const block = (/LIBYA_LOCATIONS[^=]*= \{([\s\S]*?)\n\}/.exec(py) || [])[1] || '';
  return [...block.matchAll(/"([a-z_]+)": \("([^"]+)", "([^"]+)"\)/g)].map(m => ({ key: m[1], labelEn: m[2], labelAr: m[3] }));
})();
if (CHIPS.length < 30 || CHIPS[0].key !== 'libya' || !CHIPS.some(chip => chip.key === 'misrata')) throw new Error(`could not read the server's chips: ${JSON.stringify(CHIPS.slice(0, 3))}`);
const chipIndex = key => CHIPS.findIndex(chip => chip.key === key);
const PHOTO = 'data:image/png;base64,AAAA';
const POST_LINK = 'https://www.facebook.com/shop.one/posts/123456789';

let failures = 0;
function check(name, ok, detail = '') {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}`);
  if (!ok) {
    failures += 1;
    if (detail) console.log(`     ${detail}`);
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
  state.currentUser = { id: UID, name: 'Customer One', role: 'Employee', permissions: { adCampaignRequests: ['viewOwn', 'add', 'editOwn', 'submitOwn', 'deleteOwn', 'stopOwn'] }, subscriptions: ['ad_maker'] };
  state.users = [state.currentUser];
  state.currentView = 'ads-studio';
  state.language = 'en';
  state.adCampaignRequests = [];
  state.walletTransactions = [];
  state.serviceSubscriptions = [{ id: 'sub_r5l', userId: UID, serviceId: 'ad_maker', status: 'active', expiresAt: new Date(Date.now() + 20 * 86400000).toISOString() }];
  state.serverMode = true;
  sandbox.isServerModeEnabled = () => true;
  run('hasSubscription = () => true');
  sandbox.refreshAdsStudioLimits = () => {};
  sandbox.render = () => {
    html = state.currentView === 'ads-studio' ? String(run('renderAdsStudioView()')) : '';
    run(`_lastRenderedView = ${JSON.stringify(state.currentView)}`);
  };
  sandbox.forceFullRender = sandbox.render;
  // The server: its stored rows (a save merges the fields it sends, a submit moves the row to Submitted) and
  // its read replies. The lean read leaves the photos out, as the server does; the item read has them.
  const rows = Object.create(null);
  const patches = [];
  const submits = [];
  const replies = Object.create(null);
  sandbox.apiJson = async (url, options = {}) => {
    const reply = replies[url];
    if (typeof reply === 'function') return reply(options);
    if (reply !== undefined) return JSON.parse(JSON.stringify(reply));
    const item = /^\/api\/collections\/adCampaignRequests\/([^?]+)(\?include_media=false)?$/.exec(url);
    if (item && rows[decodeURIComponent(item[1])]) {
      const data = JSON.parse(JSON.stringify(rows[decodeURIComponent(item[1])]));
      if (item[2] && Array.isArray(data.creativeImages) && data.creativeImages.length) {
        data._photoCount = data.creativeImages.length;
        data._mediaOmitted = true;
        delete data.creativeImages;
      }
      return { id: data.id, data, lastModified: data._lastModified };
    }
    throw Object.assign(new Error(`Unexpected call ${url}`), { status: 404 });
  };
  replies['/api/studio/wallet/summary'] = { usd: { availableMinor: 100000, reservedMinor: 0 }, pendingPayments: [] };
  replies['/api/studio/campaigns/summary'] = {};
  replies['/api/studio/ad-options'] = { goals: [], locations: CHIPS };
  replies['/api/studio/pages'] = { pages: [] };
  replies['/api/studio/me'] = STUDIO_ME;
  sandbox.apiCreateEntity = async (_collection, data) => {
    rows[data.id] = { ...data, status: 'Draft', createdBy: UID, _lastModified: 1000 };
    return { id: data.id, data: { ...rows[data.id] }, lastModified: 1000 };
  };
  sandbox.apiPatchEntity = async (_collection, id, changes, base) => {
    patches.push({ id, changes: JSON.parse(JSON.stringify(changes)) });
    rows[id] = { ...rows[id], ...changes, _lastModified: base + 1 };
    return { id, data: { ...rows[id] }, lastModified: base + 1 };
  };
  sandbox.apiSubmitAdCampaignRequest = async (id, expectedLastModified, operationId) => {
    submits.push({ id, expectedLastModified, operationId });
    const row = rows[id];
    // The server's strict submit: places come from `locations` or `locationKeys` (ad_campaign_fields.py).
    if (!row || !((row.locations && row.locations.length) || (row.locationKeys && row.locationKeys.length))) {
      throw Object.assign(new Error('At least one location is required before submission'), { status: 400 });
    }
    rows[id] = { ...row, status: 'Submitted', totalBudgetMinorUSD: row.budgetMinorUSD, _lastModified: row._lastModified + 1 };
    return { id, data: { ...rows[id] }, lastModified: rows[id]._lastModified };
  };
  run('setupUrlRouting()');
  run(`_studioMe.forUser = ${JSON.stringify(UID)}; _studioMe.value = studioCleanMe(${JSON.stringify(STUDIO_ME)}); _studioMe.loadedAt = Date.now();`);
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
  // Draws the open step until its lists have loaded (the cities, the wallet).
  const show = async () => { draw(); await flush(); draw(); await flush(); return draw(); };
  // The autosave, now (its timer is 1.2 s): what the next save sends reaches the server row.
  const save = async () => { run('studioBuilderFlush()'); await flush(); };
  const json = code => JSON.parse(run(`JSON.stringify(${code})`));
  const today = run('studioBuilderToday()');
  const endFor = days => run(`adsStudioEndDateFor(${JSON.stringify(today)}, ${days})`);
  // A request saved by the classic wizard (15c buildAdsStudioCampaignPayload): places only as free text.
  const storeClassic = (id, extra) => {
    const row = {
      id, status: 'Draft', createdBy: UID, _lastModified: 1000, name: 'Spring offer',
      objective: 'messages', platforms: ['facebook'], pageName: 'Shop One', primaryText: 'Fresh bread every morning',
      headline: '', description: '', callToAction: 'Send Message', destination: '+218912345678',
      ageMin: 18, ageMax: 65, genders: ['all'], languages: [], interests: [],
      startDate: today, endDate: endFor(7), durationDays: 7, budgetMinorUSD: 2000, budgetType: 'lifetime',
      notes: '', creativeImages: [PHOTO], creativeAssetIds: [], specialAdCategories: [], boostType: '', sourcePostRef: '',
      ...extra
    };
    rows[id] = JSON.parse(JSON.stringify(row));
    const lean = JSON.parse(JSON.stringify(row));
    delete lean.creativeImages;
    if (row.creativeImages.length) Object.assign(lean, { _mediaOmitted: true, _photoCount: row.creativeImages.length });
    state.adCampaignRequests.push(lean);
  };
  return { ...f, rows, patches, submits, replies, flush, draw, show, save, json, storeClassic };
}

// The place chip of a key, drawn pressed (true), not pressed (false), or not drawn (null).
const chipState = (html, key) => {
  const m = new RegExp(`aria-pressed="(true|false)" onclick="studioBuilderToggleLocation\\(${chipIndex(key)}\\)" data-testid="studio-builder-place-${key}"`).exec(html);
  return m ? m[1] === 'true' : null;
};
const pressed = html => CHIPS.map(chip => chip.key).filter(key => chipState(html, key) === true);
const audienceRow = html => {
  const m = /<dt>(?:Audience|الجمهور)<\/dt><dd>([^<]*)<\/dd>/.exec(html);
  return m ? m[1] : null;
};
const whoSeesIt = html => {
  const m = /<span>(?:Who sees it:|من يراه:) ([^<]*)<\/span><\/summary>/.exec(html);
  return m ? m[1] : null;
};
const PLACE_PROBLEM = 'data-testid="studio-builder-fix-locations"';
const placesPatched = f => f.patches.filter(p => 'locations' in p.changes || 'locationKeys' in p.changes).map(p => p.changes);

async function main() {
  // ---- #78 (1) A full request with Tripoli and Benghazi as free text, opened at the review step.
  {
    const f = fixture();
    const { run } = f;
    f.draw();
    f.storeClassic('classic_two', { locations: ['Tripoli', 'Benghazi'] });
    const opened = await run("studioBuilderEdit('classic_two', { step: 6 })");
    const review = await f.show();
    check('#78 a classic request with free-text places Tripoli and Benghazi opens at the review step naming them',
      opened === true && audienceRow(review) === 'Tripoli, Benghazi · 18–65 · everyone',
      `opened ${opened}, Audience row ${JSON.stringify(audienceRow(review))}`);
    check('#78 ... and the review lists no "Choose at least one place." problem',
      !review.includes(PLACE_PROBLEM) && !review.includes('Choose at least one place.') && !review.includes('data-testid="studio-builder-problems"'),
      `places problem ${review.includes(PLACE_PROBLEM)}, problems box ${review.includes('data-testid="studio-builder-problems"')}`);
    run("studioBuilderGoToField('locations')");
    const audience = await f.show();
    check('#78 ... its places step presses the Tripoli and Benghazi chips (not All of Libya)',
      JSON.stringify(pressed(audience)) === JSON.stringify(['tripoli', 'benghazi']),
      `pressed ${JSON.stringify(pressed(audience))}`);
    check('#78 ... and asks for nothing (no "Choose at least one place." after the Fix outline)',
      !audience.includes('Choose at least one place.'), 'the places problem is drawn');
    // Send: the stored places go as they are (the server accepts `locations` alone at submit).
    run('studioBuilderSetRights({ checked: true })');
    const sent = await run('studioBuilderSend(null)');
    await f.flush();
    const row = f.rows.classic_two;
    check('#78 ... Send goes: the request is submitted with its stored places, nothing about places rewritten',
      sent === true && f.submits.length === 1 && row.status === 'Submitted'
        && JSON.stringify(row.locations) === JSON.stringify(['Tripoli', 'Benghazi']) && !placesPatched(f).length,
      `sent ${sent}, submits ${f.submits.length}, status ${row.status}, locations ${JSON.stringify(row.locations)}, place patches ${JSON.stringify(placesPatched(f))}, send error ${JSON.stringify(run('(_studioBuilder.session && _studioBuilder.session.sendError) || ""'))}`);
  }

  // ---- #78 (2) A tap on a third city adds it: the stored Benghazi is kept.
  {
    const f = fixture();
    const { run } = f;
    f.draw();
    f.storeClassic('classic_add', { locations: ['Tripoli', 'Benghazi'] });
    await run("studioBuilderEdit('classic_add', { step: 4 })");
    await f.show();
    run(`studioBuilderToggleLocation(${chipIndex('misrata')})`);
    const html = await f.show();
    await f.save();
    const row = f.rows.classic_add;
    check('#78 tapping Misrata on that request adds it to Tripoli and Benghazi (one tap no longer drops Benghazi)',
      JSON.stringify(pressed(html)) === JSON.stringify(['tripoli', 'benghazi', 'misrata'])
        && JSON.stringify(row.locationKeys) === JSON.stringify(['tripoli', 'benghazi', 'misrata'])
        && JSON.stringify(row.locations) === JSON.stringify(['Tripoli', 'Benghazi', 'Misrata']),
      `pressed ${JSON.stringify(pressed(html))}, row keys ${JSON.stringify(row.locationKeys)}, row locations ${JSON.stringify(row.locations)}`);
    run(`studioBuilderToggleLocation(${chipIndex('tripoli')})`);
    await f.save();
    check('#78 ... and tapping a pressed one (Tripoli) takes only that one away',
      JSON.stringify(f.rows.classic_add.locationKeys) === JSON.stringify(['benghazi', 'misrata'])
        && JSON.stringify(f.rows.classic_add.locations) === JSON.stringify(['Benghazi', 'Misrata']),
      `row keys ${JSON.stringify(f.rows.classic_add.locationKeys)}, row locations ${JSON.stringify(f.rows.classic_add.locations)}`);
  }

  // ---- #78 (3) A classic quick boost with the default ['Libya'], opened by "Fix: budget".
  for (const loaded of [true, false]) {
    const f = fixture();
    const { run } = f;
    if (!loaded) f.replies['/api/studio/ad-options'] = () => new Promise(() => {});  // the list of cities never comes
    f.draw();
    f.storeClassic('classic_boost', {
      status: 'Changes Requested', reviewReasonCode: 'budget_dates', reviewNote: 'Please run it longer.',
      objective: 'engagement', boostType: 'boost_post', sourcePostRef: POST_LINK, destination: POST_LINK,
      primaryText: '', callToAction: 'Learn More', creativeImages: [], locations: ['Libya']
    });
    const opened = await run("studioBuilderFix('classic_boost', 'budget_dates')");
    const html = await f.show();
    const when = loaded ? '' : ' (before the list of cities arrives)';
    const problems = f.json('studioBuilderAllProblems(_studioBuilder.session).map(item => item.field)');
    check(`#78 a classic quick boost with places ['Libya'], opened by Fix: budget, shows "Who sees it: All of Libya"${when}`,
      opened === true && whoSeesIt(html) === 'All of Libya', `opened ${opened}, who sees it ${JSON.stringify(whoSeesIt(html))}`);
    check(`#78 ... its All of Libya chip is pressed and no place is asked for${when}`,
      JSON.stringify(pressed(html)) === JSON.stringify(['libya']) && !problems.includes('locations'),
      `pressed ${JSON.stringify(pressed(html))}, problems ${JSON.stringify(problems)}`);
  }

  // ---- #78 (4) Places that are not all chips: named as written, never guessed, replaced only by a chip.
  {
    const f = fixture();
    const { run } = f;
    f.draw();
    f.storeClassic('classic_other', { locations: ['Tripoli', 'Cairo'] });
    await run("studioBuilderEdit('classic_other', { step: 6 })");
    const review = await f.show();
    check('#78 a classic request with a place that is not a chip (Tripoli, Cairo) names its places as written',
      audienceRow(review) === 'Tripoli, Cairo · 18–65 · everyone' && !review.includes(PLACE_PROBLEM),
      `Audience row ${JSON.stringify(audienceRow(review))}, places problem ${review.includes(PLACE_PROBLEM)}`);
    run("studioBuilderGoToField('locations')");
    const audience = await f.show();
    check('#78 ... its places step presses no chip (nothing is guessed) and says a chip replaces the saved places',
      pressed(audience).length === 0 && audience.includes('Saved places: Tripoli, Cairo. Choosing a place here replaces them.'),
      `pressed ${JSON.stringify(pressed(audience))}, note drawn ${audience.includes('Saved places: Tripoli, Cairo.')}`);
    const payload = f.json('studioBuilderPayload(_studioBuilder.session.draft, _studioBuilder.session)');
    check('control: its saves leave the stored places alone until a chip is chosen',
      !('locations' in payload) && !('locationKeys' in payload), `payload places ${JSON.stringify([payload.locations, payload.locationKeys])}`);
    run(`studioBuilderToggleLocation(${chipIndex('benghazi')})`);
    await f.save();
    const row = f.rows.classic_other;
    const after = await f.show();
    check('control: a chip chosen there replaces the saved places, as the note says, and the note goes',
      JSON.stringify(row.locationKeys) === JSON.stringify(['benghazi']) && JSON.stringify(row.locations) === JSON.stringify(['Benghazi'])
        && !after.includes('Saved places:'),
      `row keys ${JSON.stringify(row.locationKeys)}, row locations ${JSON.stringify(row.locations)}, note ${after.includes('Saved places:')}`);
  }

  // ---- #78 (5) The whole country together with a city is not turned into chips either.
  {
    const f = fixture();
    const { run } = f;
    f.draw();
    f.storeClassic('classic_mixed', { locations: ['Libya', 'Tripoli'] });
    await run("studioBuilderEdit('classic_mixed', { step: 4 })");
    const html = await f.show();
    const problems = f.json('studioBuilderAllProblems(_studioBuilder.session).map(item => item.field)');
    check('#78 places naming the whole country and a city (Libya, Tripoli) press no chip, stay as written and do not block Send',
      pressed(html).length === 0 && html.includes('Saved places: Libya, Tripoli.') && !problems.includes('locations'),
      `pressed ${JSON.stringify(pressed(html))}, problems ${JSON.stringify(problems)}`);
  }

  // ---- #78 (6) Arabic: a place typed in Arabic, any case or spacing in English; an Arabic reader.
  {
    const f = fixture();
    const { run, state } = f;
    f.draw();
    f.storeClassic('classic_ar', { locations: ['طرابلس', '  BENGHAZI '] });
    state.language = 'ar';
    await run("studioBuilderEdit('classic_ar', { step: 6 })");
    const review = await f.show();
    check('#78 places typed as "طرابلس" and "  BENGHAZI " are the Tripoli and Benghazi chips; an Arabic reader sees their Arabic names',
      audienceRow(review) === 'طرابلس، بنغازي · 18–65 · الجميع', `Audience row ${JSON.stringify(audienceRow(review))}`);
    f.storeClassic('classic_ar_other', { locations: ['القاهرة'] });
    await run("studioBuilderEdit('classic_ar_other', { step: 4 })");
    const audience = await f.show();
    check('#78 the note about saved places is written in Arabic for an Arabic reader',
      pressed(audience).length === 0 && audience.includes('الأماكن المحفوظة: القاهرة. اختيار مكان هنا يستبدلها.'),
      `pressed ${JSON.stringify(pressed(audience))}`);
  }

  // ---- #78 (7) An old entry that holds several places (the classic box once kept an Arabic-comma list as
  //      one entry); a list longer than the 25 chips a request may hold is never cut to fit.
  {
    const f = fixture();
    const { run } = f;
    f.draw();
    f.storeClassic('classic_comma', { locations: ['Tripoli، Benghazi'] });
    await run("studioBuilderEdit('classic_comma', { step: 4 })");
    const html = await f.show();
    check('#78 an old entry "Tripoli، Benghazi" (one entry, Arabic comma) presses the Tripoli and Benghazi chips',
      JSON.stringify(pressed(html)) === JSON.stringify(['tripoli', 'benghazi']) && !html.includes('Saved places:'),
      `pressed ${JSON.stringify(pressed(html))}`);
    const cities = CHIPS.slice(1, 28).map(chip => chip.labelEn);  // 27 cities, in three old Arabic-comma entries
    f.storeClassic('classic_many', { locations: [cities.slice(0, 9).join('، '), cities.slice(9, 18).join('، '), cities.slice(18).join('، ')] });
    await run("studioBuilderEdit('classic_many', { step: 4 })");
    const many = await f.show();
    const problems = f.json('studioBuilderAllProblems(_studioBuilder.session).map(item => item.field)');
    check('#78 27 saved cities (more than the 25 chips a request may hold) press no chip, are named as written and do not block Send',
      pressed(many).length === 0 && many.includes(`Saved places: ${cities.join(', ')}.`) && !problems.includes('locations'),
      `pressed ${pressed(many).length} chips, problems ${JSON.stringify(problems)}`);
  }

  // ---- #78 (8) Saved places are stored text: drawn escaped, in the review and in the note (the app's own
  //      read already strips tags from stored requests; quotes and ampersands stay and must be escaped).
  {
    const f = fixture();
    const { run } = f;
    f.draw();
    f.storeClassic('classic_markup', { locations: ['Souq & "Market" \'A\'', '<img src=x onerror=alert(1)>'] });
    await run("studioBuilderEdit('classic_markup', { step: 6 })");
    const review = await f.show();
    run("studioBuilderGoToField('locations')");
    const audience = await f.show();
    const escaped = 'Souq &amp; &quot;Market&quot; &#39;A&#39;, img src=x alert(1)';
    check('#78 saved places holding quotes, an ampersand or markup are named escaped, in the review and in the places note',
      audienceRow(review) === `${escaped} · 18–65 · everyone` && audience.includes(`Saved places: ${escaped}.`)
        && ![review, audience].some(html => html.includes('<img') || html.includes('"Market"')),
      `Audience row ${JSON.stringify(audienceRow(review))}, note drawn ${audience.includes(`Saved places: ${escaped}.`)}`);
  }

  // ---- Must not change.
  {
    const f = fixture();
    const { run } = f;
    f.draw();
    f.storeClassic('classic_none', { locations: [] });
    await run("studioBuilderEdit('classic_none', { step: 6 })");
    const review = await f.show();
    check('control: a request with no places at all still needs one before Send',
      review.includes(PLACE_PROBLEM) && review.includes('Choose at least one place.') && audienceRow(review) === '— · 18–65 · everyone',
      `places problem ${review.includes(PLACE_PROBLEM)}, Audience row ${JSON.stringify(audienceRow(review))}`);
    f.storeClassic('builder_keys', { locationKeys: ['benghazi'], locations: ['Benghazi'] });
    await run("studioBuilderEdit('builder_keys', { step: 4 })");
    const audience = await f.show();
    check('control: a request saved by the builder keeps its chips (Benghazi) and no note',
      JSON.stringify(pressed(audience)) === JSON.stringify(['benghazi']) && !audience.includes('Saved places:'),
      `pressed ${JSON.stringify(pressed(audience))}`);
    run("studioBuilderStart('full')");
    const fresh = await f.show();
    run("studioBuilderGoToField('locations')");
    const freshAudience = await f.show();
    check('control: a new request starts on All of Libya',
      fresh.includes('data-testid="studio-builder"') && JSON.stringify(pressed(freshAudience)) === JSON.stringify(['libya']),
      `pressed ${JSON.stringify(pressed(freshAudience))}`);
  }

  console.log(failures ? `\n${failures} check(s) failed` : '\nAll checks passed');
  process.exit(failures ? 1 : 0);
}

main().catch(error => {
  console.error(error && error.stack ? error.stack : error);
  process.exit(1);
});
