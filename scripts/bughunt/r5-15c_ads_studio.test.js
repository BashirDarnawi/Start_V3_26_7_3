#!/usr/bin/env node
/**
 * Bug hunt round 5, src/systems/ads_studio/15c-ads-studio.js (the classic Ads Studio request builder).
 *
 * #68/#70 A photo still compressing was dropped without a word:
 *         - when "Save draft" answered first: the save swapped _adsStudioDraft for a new merged object, and the
 *           photo path (uploadAdsStudioCreativeFiles) took that for a different draft. The echo is now folded
 *           into the same draft object;
 *         - when another photo was removed meanwhile: removeAdsStudioCreative bumped the photo token, which
 *           cancelled the photo on its way. The upload now adds its photos to the ones the draft holds when it
 *           ends (the removed one stays removed), so the remove no longer cancels anything;
 *         - "Save & submit" sent a boosted post without the optional photo the customer had just added (the
 *           send closes the builder before the photo is ready). It now waits for the photo, with a warning.
 * #69     A slow Duplicate/Extend (its photos still downloading) replaced the request the customer started or
 *         went back to meanwhile (New request, Edit, Continue, another Duplicate), losing the unsaved typing.
 *         The tap is counted before the download, as startAdsStudioCampaign does, and a newer action wins.
 *         Going back to the open draft counts too, also when the customer typed in it and closed it again
 *         before the copy arrived (each opening of the builder tab is counted: _adsStudioBuilderOpens).
 *
 * Loads the authoritative src/ fragments (the startup manifest through load-browser-source, then the lazy
 * studio.js sources on top), never a generated bundle. Nothing goes to a network: the server is a Map here.
 *
 * Run: node scripts/bughunt/r5-15c_ads_studio.test.js
 */
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const loadBrowserSource = require('../helpers/load-browser-source.js');

const ROOT = path.resolve(__dirname, '..', '..');
const MANIFEST = JSON.parse(fs.readFileSync(path.join(ROOT, 'src', 'manifest.json'), 'utf8'));
const STUDIO_SOURCES = MANIFEST.lazy['studio.js'].map(file => ({ file, code: fs.readFileSync(path.join(ROOT, 'src', file), 'utf8') }));
const PNG_1 = 'data:image/png;base64,iVBORw0KGgo=';
const PNG_2 = 'data:image/png;base64,iVBORw0KGgoAAAA=';
const PNG_3 = 'data:image/png;base64,iVBORw0KGgoBBBB=';
const POST = 'https://www.facebook.com/shop/posts/111';

let failures = 0;
async function check(name, body) {
  try {
    await body();
    console.log(`  PASS  ${name}`);
  } catch (error) {
    failures += 1;
    console.log(`  FAIL  ${name}\n        ${String(error && error.message || error).split('\n').join('\n        ')}`);
  }
}
function assert(condition, message) {
  if (!condition) throw new Error(message);
}
const plain = value => JSON.parse(JSON.stringify(value));
const escapeHtml = value => (value === null || value === undefined ? '' : String(value)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;'));
// Promise chains started inside the sandbox share this microtask queue.
const settle = async () => { for (let i = 0; i < 8; i += 1) await new Promise(resolve => setImmediate(resolve)); };
function gate() {
  let release;
  const promise = new Promise(resolve => { release = resolve; });
  return { promise, release };
}

// A customer with the Ads Studio plan, in server mode. `server` holds the stored (full) copies; the state holds
// lean copies (_mediaOmitted/_photoCount), so a request's photos are read through apiGetEntity, as in the app.
function studio() {
  const fixture = loadBrowserSource();
  const { sandbox, state, run } = fixture;
  for (const { file, code } of STUDIO_SOURCES) vm.runInContext(code, sandbox, { filename: `src/${file}` });
  run('Security').escapeHtml = escapeHtml;  // the fake document has no innerHTML
  sandbox.console = { ...sandbox.console, warn() {}, error() {} };
  state.currentUser = { id: 'cust1', role: 'Employee', permissions: { adCampaignRequests: ['viewOwn', 'add', 'editOwn', 'submitOwn'] }, subscriptions: ['ad_maker'] };
  state.users = [state.currentUser];
  state.language = 'en';
  state.currentView = 'ads-studio';
  state.adCampaignRequests = [];
  sandbox.isServerModeEnabled = () => true;
  sandbox.hasSubscription = serviceId => serviceId === 'ad_maker';
  sandbox.updateUrlParams = () => {};
  sandbox.adsStudioRecheckIntake = () => null;           // intake open: /api/studio/me is not read
  sandbox.adsStudioWalletAvailableMinor = () => 1000000;  // the wallet covers any hold
  const notes = [];
  sandbox.showNotification = (title, message, type) => { notes.push({ title: String(title), message: String(message || ''), type }); };

  const server = new Map();
  const lean = record => run('makeLightweightMediaRecord')('adCampaignRequests', plain(record));
  const install = record => {
    const index = state.adCampaignRequests.findIndex(item => item && item.id === record.id);
    if (index === -1) state.adCampaignRequests.unshift(record);
    else state.adCampaignRequests[index] = record;
  };
  const seed = (id, name, version, extra = {}) => {
    const record = {
      id, name, status: 'Draft', createdBy: 'cust1', _created: version, _lastModified: version,
      objective: 'messages', platforms: ['facebook'], pageName: 'Bayan Shop', primaryText: `Copy of ${name}`,
      headline: '', description: '', callToAction: 'Send Message', destination: 'https://example.com/shop',
      locations: ['Libya'], ageMin: 18, ageMax: 65, genders: ['all'], languages: [], interests: [],
      budgetMinorUSD: 2000, budgetType: 'lifetime', durationDays: 7,
      startDate: run('_adsStudioDateOffset(1)'), endDate: run('_adsStudioDateOffset(7)'),
      creativeImages: [PNG_1], specialAdCategories: [], ...extra
    };
    server.set(id, plain(record));
    state.adCampaignRequests.push(lean(record));
    return record;
  };

  // The server's version rule behind updateRecord (a 409 unless expectedLastModified is the stored version);
  // addRecord creates. Both answer at once: the save beats a photo compressing on a phone.
  const writes = [];
  sandbox.updateRecord = async (array, id, updates, expectedLastModified) => {
    writes.push({ kind: 'update', id, body: plain(updates) });
    const stored = server.get(id);
    if (Number(expectedLastModified) !== stored._lastModified) { install(lean(stored)); return false; }
    const saved = { ...stored, ...plain(updates), _lastModified: stored._lastModified + 1 };
    server.set(id, saved);
    install(lean(saved));
    return true;
  };
  sandbox.addRecord = async (array, record) => {
    writes.push({ kind: 'create', id: record.id, body: plain(record) });
    const saved = { ...plain(record), createdBy: 'cust1', _created: 500, _lastModified: 500 };
    server.set(saved.id, saved);
    install(lean(saved));
    return true;
  };
  // A request's photos: the full read waits on mediaGates.get(id) when one is set (a slow connection).
  const mediaGates = new Map();
  sandbox.apiGetEntity = async (_collection, id) => {
    const wait = mediaGates.get(String(id));
    if (wait) await wait;
    const stored = server.get(String(id));
    return { id: String(id), data: plain(stored), lastModified: stored._lastModified };
  };
  const submits = [];
  sandbox.apiSubmitAdCampaignRequest = async (id, expectedLastModified) => {
    const stored = server.get(String(id));
    assert(Number(expectedLastModified) === stored._lastModified, `submit of ${id} sent version ${expectedLastModified}, the server has ${stored._lastModified}`);
    submits.push({ id: String(id), photos: (stored.creativeImages || []).length });
    const sent = { ...stored, status: 'Submitted', _lastModified: stored._lastModified + 1 };
    server.set(String(id), sent);
    return { id: String(id), data: plain(sent), lastModified: sent._lastModified };
  };
  // Photo compression (1-2 s per photo on a phone): each call waits on the gate set at that moment, if any.
  let compressGate = null;
  const compressed = [];
  sandbox.compressImageToDataUrl = async () => {
    const wait = compressGate;
    if (wait) await wait.promise;
    const out = [PNG_3, PNG_2, PNG_1][compressed.length % 3];
    compressed.push(out);
    return out;
  };
  const slowPhotos = () => { compressGate = gate(); return compressGate; };
  const button = () => ({
    disabled: false, attrs: {},
    setAttribute(key, value) { this.attrs[key] = String(value); },
    removeAttribute(key) { delete this.attrs[key]; }
  });

  const draft = () => run('_adsStudioDraft');
  const photos = () => Array.from((draft() && draft().creativeImages) || []);
  return { ...fixture, notes, server, seed, writes, submits, mediaGates, slowPhotos, button, draft, photos };
}

// A new request on the Creative step, named, with the given photos.
function openCreativeStep(t, images = []) {
  t.run("beginAdsStudioCampaign(); setAdsStudioTab('builder')");
  t.run("adsStudioSetDraftField('name', 'Shop ad'); adsStudioSetDraftField('pageName', 'Bayan Shop'); adsStudioSetDraftField('primaryText', 'Words'); adsStudioSetDraftField('destination', 'https://example.com/new')");
  t.run(`_adsStudioDraft.creativeImages = ${JSON.stringify(images)}; _adsStudioWizardStep = 2`);
}

async function main() {
  // ---------------------------------------------------------------- #68 / #70: Save draft
  await check('#68/#70 a photo still compressing when "Save draft" answers lands in the draft, not dropped', async () => {
    const t = studio();
    openCreativeStep(t);
    const before = t.draft();
    const slow = t.slowPhotos();
    const upload = t.run("uploadAdsStudioCreativeFiles([{ type: 'image/png', size: 10 }])");
    const saved = await t.run('saveAdsStudioDraft(false)');
    assert(saved && saved.id && t.notes.some(note => note.title === 'Draft saved'), `precondition: the save went through first: ${JSON.stringify(t.notes)}`);
    assert(t.draft() === before, 'the save swapped the open draft for another object: a photo on its way is then taken for a different draft');
    slow.release();
    await upload;
    assert(t.photos().length === 1 && t.photos()[0] === PNG_3, `the photo picked before the save never reached the draft: ${JSON.stringify(t.photos())}, notes ${JSON.stringify(t.notes.map(note => note.title))}`);
    // The photo is an unsaved change like any typing after a save: the next save stores it.
    await t.run('saveAdsStudioDraft(false)');
    const stored = t.server.get(saved.id);
    assert(stored && (stored.creativeImages || []).length === 1, `the next save did not store the photo: ${JSON.stringify(stored && stored.creativeImages)}`);
  });

  await check('#68/#70 (must keep) the save still folds the echo in: id, status, editing id, no lean-copy markers, typed words kept', async () => {
    const t = studio();
    openCreativeStep(t, [PNG_1]);
    const saved = await t.run('saveAdsStudioDraft(false)');
    const d = t.draft();
    assert(saved && t.run('_adsStudioEditingId') === saved.id && t.run('_adsStudioNewDraftId') === '', `the save did not take the request: ${JSON.stringify({ editing: t.run('_adsStudioEditingId') })}`);
    assert(d.id === saved.id && d.status === 'Draft' && d._lastModified === 500, `the echo's own fields did not come in: ${JSON.stringify({ id: d.id, status: d.status, v: d._lastModified })}`);
    assert(!('_mediaOmitted' in d) && !('_photoCount' in d), `the lean copy's markers came along: ${JSON.stringify({ m: d._mediaOmitted, c: d._photoCount })}`);
    assert(d.name === 'Shop ad' && d.primaryText === 'Words' && d.creativeImages.length === 1, `typed fields or photos changed: ${JSON.stringify({ name: d.name, text: d.primaryText, photos: d.creativeImages.length })}`);
    t.run('removeAdsStudioCreative(0)');
    assert(Array.from(t.run('adsStudioValidateStep(2)')).includes('Add at least one PNG, JPEG or WebP creative image.'), 'after the save, removing the last photo must still fail the photo check');
  });

  await check('#68/#70 (must keep) a photo for a draft replaced meanwhile (New request) is still dropped', async () => {
    const t = studio();
    openCreativeStep(t);
    const first = t.draft();
    const slow = t.slowPhotos();
    const upload = t.run("uploadAdsStudioCreativeFiles([{ type: 'image/png', size: 10 }])");
    t.run("beginAdsStudioCampaign(); setAdsStudioTab('builder')");
    slow.release();
    await upload;
    assert(t.draft() !== first && t.photos().length === 0, `the old draft's photo reached the new request: ${JSON.stringify(t.photos())}`);
    assert((first.creativeImages || []).length === 0, 'the replaced draft was changed after it was left');
  });

  // ---------------------------------------------------------------- #68: removing another photo
  await check('#68 removing a photo while another compresses keeps the new one (and the removed one stays gone)', async () => {
    const t = studio();
    openCreativeStep(t, [PNG_1, PNG_2]);
    const slow = t.slowPhotos();
    const upload = t.run("uploadAdsStudioCreativeFiles([{ type: 'image/png', size: 10 }])");
    t.run('removeAdsStudioCreative(0)');
    assert(JSON.stringify(t.photos()) === JSON.stringify([PNG_2]), `precondition: photo #1 was removed: ${JSON.stringify(t.photos())}`);
    slow.release();
    await upload;
    assert(!t.photos().includes(PNG_1), `the removed photo came back: ${JSON.stringify(t.photos())}`);
    assert(JSON.stringify(t.photos()) === JSON.stringify([PNG_2, PNG_3]), `the photo on its way was dropped by the remove: ${JSON.stringify(t.photos())}`);
    assert(!t.notes.length, `unexpected notices: ${JSON.stringify(t.notes)}`);
  });

  await check('#68 (must keep) never more than 3 photos, and the 5 MB limit is checked on what the draft holds', async () => {
    const t = studio();
    openCreativeStep(t, [PNG_1, PNG_2]);
    await t.run("uploadAdsStudioCreativeFiles([{ type: 'image/png', size: 10 }, { type: 'image/png', size: 10 }])");
    assert(t.photos().length === 3, `a third photo did not fit or a fourth got in: ${JSON.stringify(t.photos())}`);
    await t.run("uploadAdsStudioCreativeFiles([{ type: 'image/png', size: 10 }])");
    assert(t.photos().length === 3, `a fourth photo got in: ${t.photos().length}`);
    // A huge compressed photo still meets the combined limit.
    const t2 = studio();
    openCreativeStep(t2, [PNG_1]);
    t2.sandbox.compressImageToDataUrl = async () => `data:image/jpeg;base64,${'A'.repeat(7 * 1024 * 1024)}`;
    await t2.run("uploadAdsStudioCreativeFiles([{ type: 'image/jpeg', size: 10 }])");
    assert(t2.photos().length === 1 && t2.notes.some(note => note.title === 'Images too large'), `the 5 MB limit was skipped: ${t2.photos().length} photos, ${JSON.stringify(t2.notes.map(note => note.title))}`);
  });

  // ---------------------------------------------------------------- #68: Save & submit of a boosted post
  await check('#68 "Save & submit" waits for a photo still compressing instead of sending the boost without it', async () => {
    const t = studio();
    t.run("beginAdsStudioBoost('boost_post')");
    t.run(`_adsStudioDraft.pageName = 'Bayan Shop'; adsStudioSetDraftField('sourcePostRef', ${JSON.stringify(POST)})`);
    assert(t.run('_adsStudioActiveTab') === 'builder' && t.run('adsStudioValidateStep(4)').length === 0, `precondition: a complete boost of a post: ${JSON.stringify(Array.from(t.run('adsStudioValidateStep(4)')))}`);
    const slow = t.slowPhotos();
    const upload = t.run("uploadAdsStudioCreativeFiles([{ type: 'image/png', size: 10 }])");  // its optional photo, on step 1
    t.run('_adsStudioWizardStep = 3; _adsStudioConfirmationChecked = true');
    await t.run('saveAndSubmitAdsStudioDraft()');
    assert(!t.submits.length && !t.writes.length, `the request went out while its photo was still compressing: writes ${JSON.stringify(t.writes.map(w => ({ kind: w.kind, photos: (w.body.creativeImages || []).length })))}, submits ${JSON.stringify(t.submits)}`);
    const warn = t.notes.find(note => note.title === 'Photos still loading');
    assert(warn && warn.type === 'warning' && warn.message === 'Wait a few seconds until your photos are ready, then send again.', `no explanation: ${JSON.stringify(t.notes)}`);
    assert(t.run('_adsStudioActiveTab') === 'builder' && t.draft(), 'the builder must stay open');
    slow.release();
    await upload;
    assert(t.photos().length === 1, `the photo did not land: ${JSON.stringify(t.photos())}`);
    await t.run('saveAndSubmitAdsStudioDraft()');
    assert(t.submits.length === 1 && t.submits[0].photos === 1, `the boost was not sent with its photo: ${JSON.stringify(t.submits)}`);
  });

  await check('#68 the Arabic warning, and a photo of an old draft does not hold up the new one', async () => {
    const t = studio();
    t.state.language = 'ar';
    openCreativeStep(t, [PNG_1]);
    const slow = t.slowPhotos();
    const upload = t.run("uploadAdsStudioCreativeFiles([{ type: 'image/png', size: 10 }])");
    t.run('_adsStudioWizardStep = 5; _adsStudioConfirmationChecked = true');
    await t.run('saveAndSubmitAdsStudioDraft()');
    const warn = t.notes.find(note => note.type === 'warning');
    assert(warn && warn.title === 'الصور قيد التحميل' && warn.message === 'انتظر بضع ثوانٍ حتى تصبح صورك جاهزة، ثم أرسل مرة أخرى.' && !/USD/.test(warn.title + warn.message), `Arabic warning: ${JSON.stringify(t.notes)}`);
    assert(!t.writes.length, 'sent while a 2nd photo was compressing');
    // Another request opened: the old draft's photo is dropped anyway, so it must not block the new one.
    t.run("beginAdsStudioCampaign(); setAdsStudioTab('builder')");
    t.run("adsStudioSetDraftField('name', 'Other'); adsStudioSetDraftField('pageName', 'Bayan Shop'); adsStudioSetDraftField('primaryText', 'Words'); adsStudioSetDraftField('destination', 'https://example.com/x')");
    t.run(`_adsStudioDraft.creativeImages = [${JSON.stringify(PNG_2)}]; _adsStudioWizardStep = 5; _adsStudioConfirmationChecked = true`);
    await t.run('saveAndSubmitAdsStudioDraft()');
    assert(t.submits.length === 1, `the new request was held up by the old draft's photo: ${JSON.stringify(t.notes)}`);
    slow.release();
    await upload;
  });

  // ---------------------------------------------------------------- #69: Duplicate / Extend
  await check('#69 a slow Duplicate does not replace a New request typed while it loaded', async () => {
    const t = studio();
    t.seed('camp_X', 'Old campaign', 40, { status: 'Approved' });
    t.run("setAdsStudioTab('campaigns')");
    const media = gate();
    t.mediaGates.set('camp_X', media.promise);
    const tap = t.button();
    const copy = t.run('duplicateAdsStudioCampaign')('camp_X', tap, false);
    assert(tap.disabled === true, 'precondition: the Duplicate button shows busy');
    t.run("beginAdsStudioCampaign(); setAdsStudioTab('builder')");
    t.run("adsStudioSetDraftField('name', 'My new shop ad'); adsStudioSetDraftField('primaryText', 'Fresh words')");
    media.release();
    await copy;
    const d = t.draft();
    assert(d.name === 'My new shop ad' && d.primaryText === 'Fresh words', `the new request was replaced by the copy: ${JSON.stringify({ name: d.name, text: d.primaryText })}`);
    assert(tap.disabled === false && !('aria-busy' in tap.attrs), 'the Duplicate button stayed busy');
  });

  await check('#69 a slow Extend does not replace a draft opened with Edit while it loaded', async () => {
    const t = studio();
    t.seed('camp_X', 'Old campaign', 40, { status: 'Approved' });
    t.seed('camp_D', 'Draft D', 20, { creativeImages: [] });  // no photo: Edit opens it at once
    t.run("setAdsStudioTab('campaigns')");
    const media = gate();
    t.mediaGates.set('camp_X', media.promise);
    const copy = t.run('duplicateAdsStudioCampaign')('camp_X', null, true);
    await t.run("startAdsStudioCampaign('camp_D')");
    t.run("adsStudioSetDraftField('primaryText', 'D edited')");
    media.release();
    await copy;
    const d = t.draft();
    assert(t.run('_adsStudioEditingId') === 'camp_D' && d.primaryText === 'D edited' && !d.extendsCampaignId, `draft D was replaced by the extension: ${JSON.stringify({ editing: t.run('_adsStudioEditingId'), name: d.name, text: d.primaryText })}`);
  });

  await check('#69 a slow Duplicate does not replace the open draft the customer went back to (Continue)', async () => {
    const t = studio();
    t.seed('camp_X', 'Old campaign', 40, { status: 'Approved' });
    t.seed('camp_D', 'Draft D', 20, { creativeImages: [] });
    await t.run("startAdsStudioCampaign('camp_D')");
    t.run("adsStudioSetDraftField('primaryText', 'D edited'); setAdsStudioTab('campaigns')");
    const media = gate();
    t.mediaGates.set('camp_X', media.promise);
    const copy = t.run('duplicateAdsStudioCampaign')('camp_X', null, false);
    t.run("setAdsStudioTab('builder')");  // "Not sent yet" -> Continue
    t.run("adsStudioSetDraftField('headline', 'More words')");
    media.release();
    await copy;
    const d = t.draft();
    assert(t.run('_adsStudioEditingId') === 'camp_D' && d.primaryText === 'D edited' && d.headline === 'More words', `the draft being written was replaced: ${JSON.stringify({ editing: t.run('_adsStudioEditingId'), name: d.name, text: d.primaryText, headline: d.headline })}`);
  });

  // Review of the fix: the builder being on screen when the copy arrives is not the test. A customer who went
  // back to the draft, typed and closed it again (it waits under "Not sent yet") still loses nothing.
  await check('#69 a slow Duplicate does not replace the draft the customer went back to, typed in and closed again', async () => {
    for (const reopen of ["setAdsStudioTab('builder')", 'restoreAdsStudioTabFromUrl()']) {
      const t = studio();
      t.seed('camp_X', 'Old campaign', 40, { status: 'Approved' });
      t.seed('camp_D', 'Draft D', 20, { creativeImages: [] });
      await t.run("startAdsStudioCampaign('camp_D')");
      t.run("setAdsStudioTab('campaigns')");
      const media = gate();
      t.mediaGates.set('camp_X', media.promise);
      const copy = t.run('duplicateAdsStudioCampaign')('camp_X', null, false);
      t.sandbox.getUrlParams = () => ({ tab: 'builder' });  // the address restore: a link or Back to ?tab=builder
      t.run(reopen);
      assert(t.run('_adsStudioActiveTab') === 'builder', `precondition (${reopen}): the builder opened on draft D`);
      t.run("adsStudioSetDraftField('headline', 'More words'); setAdsStudioTab('campaigns')");  // typed, then Close
      media.release();
      await copy;
      const d = t.draft();
      assert(t.run('_adsStudioEditingId') === 'camp_D' && d.name === 'Draft D' && d.headline === 'More words' && t.run('_adsStudioActiveTab') === 'campaigns',
        `(${reopen}) the copy replaced the draft typed in after the tap: ${JSON.stringify({ editing: t.run('_adsStudioEditingId'), name: d.name, headline: d.headline, tab: t.run('_adsStudioActiveTab') })}`);
    }
  });

  await check('#69 the newest Duplicate wins over an older one still loading', async () => {
    const t = studio();
    t.seed('camp_X', 'Old campaign', 40, { status: 'Approved' });
    t.seed('camp_Y', 'Other campaign', 30, { status: 'Approved', creativeImages: [] });  // no photo: copied at once
    t.run("setAdsStudioTab('campaigns')");
    const media = gate();
    t.mediaGates.set('camp_X', media.promise);
    const older = t.run('duplicateAdsStudioCampaign')('camp_X', null, false);
    await t.run("duplicateAdsStudioCampaign('camp_Y', null, false)");
    assert(t.draft().name === 'Other campaign — copy', `precondition: the second copy opened: ${t.draft().name}`);
    t.run("adsStudioSetDraftField('primaryText', 'Typed into the copy')");
    media.release();
    await older;
    assert(t.draft().name === 'Other campaign — copy' && t.draft().primaryText === 'Typed into the copy', `the older tap replaced the newer copy: ${JSON.stringify({ name: t.draft().name, text: t.draft().primaryText })}`);
  });

  // ensureEntityMediaLoaded already refuses a reply across accounts (its session identity holds the user id);
  // the copy's own user check (as startAdsStudioCampaign's) stands behind it.
  await check('#69 (must keep) a Duplicate still loading when the account changes never opens in the new session', async () => {
    const t = studio();
    t.seed('camp_X', 'Old campaign', 40, { status: 'Approved' });
    t.run("setAdsStudioTab('campaigns')");
    const media = gate();
    t.mediaGates.set('camp_X', media.promise);
    const copy = t.run('duplicateAdsStudioCampaign')('camp_X', null, false);
    t.state.currentUser = { ...t.state.currentUser, id: 'cust2' };  // another account, same page
    media.release();
    await copy;
    assert(!t.draft() || t.draft().name !== 'Old campaign — copy', `the first account's copy opened for the second: ${t.draft() && t.draft().name}`);
  });

  await check('#69 (must keep) Duplicate and Extend with nothing in between open the copy in the builder', async () => {
    const t = studio();
    t.seed('camp_X', 'Old campaign', 40, { status: 'Approved' });
    t.run("setAdsStudioTab('campaigns')");
    const media = gate();
    t.mediaGates.set('camp_X', media.promise);
    const tap = t.button();
    const copy = t.run('duplicateAdsStudioCampaign')('camp_X', tap, false);
    await settle();
    media.release();
    await copy;
    const d = t.draft();
    assert(t.run('_adsStudioActiveTab') === 'builder' && t.run('_adsStudioWizardStep') === 1 && t.run('_adsStudioEditingId') === '', `the builder did not open on the copy: ${JSON.stringify({ tab: t.run('_adsStudioActiveTab'), step: t.run('_adsStudioWizardStep') })}`);
    assert(d.name === 'Old campaign — copy' && d.primaryText === 'Copy of Old campaign' && JSON.stringify(Array.from(d.creativeImages)) === JSON.stringify([PNG_1]) && d.extendsCampaignId === '', `the copy is wrong: ${JSON.stringify({ name: d.name, photos: d.creativeImages, ext: d.extendsCampaignId })}`);
    assert(tap.disabled === false, 'the Duplicate button stayed busy');
    await t.run("setAdsStudioTab('campaigns'); duplicateAdsStudioCampaign('camp_X', null, true)");  // its photos are cached now
    assert(t.draft().name === 'Old campaign — extension' && t.draft().extendsCampaignId === 'camp_X', `Extend did not open: ${JSON.stringify({ name: t.draft().name, ext: t.draft().extendsCampaignId })}`);
  });

  await check('#69 (must keep) a failed photo download still says so and leaves the open draft alone', async () => {
    const t = studio();
    t.seed('camp_X', 'Old campaign', 40, { status: 'Approved' });
    t.seed('camp_D', 'Draft D', 20, { creativeImages: [] });
    await t.run("startAdsStudioCampaign('camp_D')");
    t.run("setAdsStudioTab('campaigns')");
    t.sandbox.apiGetEntity = async () => { throw new Error('offline'); };
    await t.run("duplicateAdsStudioCampaign('camp_X', null, false)");
    assert(t.notes.some(note => note.title === 'Could not load creative'), `no notice: ${JSON.stringify(t.notes)}`);
    assert(t.run('_adsStudioEditingId') === 'camp_D' && t.draft().name === 'Draft D' && t.run('_adsStudioActiveTab') === 'campaigns', 'the open draft changed after a failed copy');
  });

  if (failures) {
    console.log(`\n${failures} check(s) failed`);
    process.exit(1);
  }
  console.log('\nall checks passed');
}

main().catch(error => {
  console.log(`FAIL test harness error: ${error && error.stack ? error.stack : error}`);
  process.exit(1);
});
