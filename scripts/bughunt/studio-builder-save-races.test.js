// Bug hunt s04 (Ads Studio, the classic request builder in 15c): saves and submits racing the ONE open draft.
//
// - src-studio-78#1  A Submit pressed on one request's card (My ads, Home) cleared the builder whatever was
//                    open in it: a different draft, with its unsaved text and photos, was thrown away and
//                    the "Not sent yet" row that promises a way back to it disappeared.
// - src-studio-78#2  A slow save wrote its new version into the builder after another draft had been opened
//                    meanwhile. That draft's next Save sent the other request's version, met a false
//                    conflict and was reloaded from the server: its edits were gone.
// - src-studio-78#3  After a save the builder draft kept the lean copy's _mediaOmitted/_photoCount markers,
//                    so a draft whose last image had been removed still passed the image check.
// - src-studio-77#5  The "N/3" image counter beside the photos was never redrawn when an image was added
//                    or removed: only the photo grid is updated in place.
//
// Standalone: node scripts/bughunt/studio-builder-save-races.test.js (exit code 1 on any failed check).
// The startup sources come from src/manifest.json through load-browser-source, and the lazy studio.js
// sources run on top of them in manifest order. Nothing goes to a network: the server is a Map held here.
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
const NEED_IMAGE = 'Add at least one PNG, JPEG or WebP creative image.';

let failures = 0;
async function check(name, body) {
  try {
    await body();
    console.log(`ok   ${name}`);
  } catch (error) {
    failures++;
    console.log(`FAIL ${name}\n     ${error && error.message ? error.message : error}`);
  }
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

const escapeHtml = value => (value === null || value === undefined ? '' : String(value)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;'));
const plain = value => JSON.parse(JSON.stringify(value));

// A customer with the Ads Studio plan, in server mode. `server` holds the stored (full) copies. The state
// holds what the client holds: lean copies (include_media=false answers carry _mediaOmitted/_photoCount),
// so opening a draft reads its photos through apiGetEntity, as in the app.
function studio() {
  const fixture = loadBrowserSource();
  const { sandbox, state, run } = fixture;
  for (const { file, code } of STUDIO_SOURCES) vm.runInContext(code, sandbox, { filename: `src/${file}` });
  run('Security').escapeHtml = escapeHtml;  // the fake document has no innerHTML
  state.currentUser = { id: 'cust1', role: 'Employee', permissions: { adCampaignRequests: ['viewOwn', 'add', 'editOwn', 'submitOwn'] }, subscriptions: ['ad_maker'] };
  state.users = [state.currentUser];
  state.language = 'en';
  state.currentView = 'ads-studio';
  state.adCampaignRequests = [];
  sandbox.isServerModeEnabled = () => true;
  // In server mode only the server's subscription ledger grants the plan (the legacy array above does
  // not), and a lapsed customer gets the read-only list without "Not sent yet" (group s03).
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

  // The server's version rule (patch_entity: 409 "Conflict: record has changed" unless
  // expectedLastModified is the stored version) behind updateRecord, which paints the edit at once
  // under a local version and, on a real conflict, installs the stored copy and answers false.
  const patches = [];
  const gates = new Map();  // record id -> a promise its next PATCH waits on (a slow mobile upload)
  let localClock = 900000;
  sandbox.updateRecord = async (array, id, updates, expectedLastModified) => {
    patches.push({ id, expected: Number(expectedLastModified) });
    const index = array.findIndex(item => item && item.id === id);
    array[index] = lean({ ...array[index], ...plain(updates), _lastModified: ++localClock });
    if (gates.has(id)) { const gate = gates.get(id); gates.delete(id); await gate; }
    const stored = server.get(id);
    if (Number(expectedLastModified) !== stored._lastModified) {
      install(lean(stored));
      notes.push({ title: 'Conflict', message: 'Conflict: record has changed', type: 'warning' });
      return false;
    }
    const saved = { ...stored, ...plain(updates), _lastModified: stored._lastModified + 1 };
    server.set(id, saved);
    install(lean(saved));
    return true;
  };
  sandbox.addRecord = async (array, record) => {
    const saved = { ...plain(record), createdBy: 'cust1', _created: ++localClock, _lastModified: 500 };
    server.set(saved.id, saved);
    install(lean(saved));
    return true;
  };
  sandbox.apiGetEntity = async (_collection, id) => {
    const stored = server.get(String(id));
    return { id: String(id), data: plain(stored), lastModified: stored._lastModified };
  };
  sandbox.apiSubmitAdCampaignRequest = async (id, expectedLastModified) => {
    const stored = server.get(String(id));
    assert(Number(expectedLastModified) === stored._lastModified, `submit of ${id} sent version ${expectedLastModified}, the server has ${stored._lastModified}`);
    const sent = { ...stored, status: 'Submitted', _lastModified: stored._lastModified + 1 };
    server.set(String(id), sent);
    return { id: String(id), data: plain(sent), lastModified: sent._lastModified };
  };

  const draft = () => run('_adsStudioDraft');
  const builder = () => ({
    editingId: run('_adsStudioEditingId'),
    newDraftId: run('_adsStudioNewDraftId'),
    baseline: run('_adsStudioEditingBaseline'),
    draft: draft() ? { name: draft().name, primaryText: draft().primaryText, images: (draft().creativeImages || []).length } : null
  });
  return { ...fixture, notes, server, seed, patches, gates, draft, builder };
}

// The page as the browser holds it: the rendered markup, where getElementById returns a live element whose
// innerHTML/textContent writes land in that markup (what an in-place update leaves on screen).
function pageModel(html) {
  let page = String(html);
  const TAG = /<(\/?)([a-zA-Z][a-zA-Z0-9-]*)((?:\s+[^\s"'>/=]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'>]+))?)*)\s*(\/?)>/g;
  const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'source', 'track', 'wbr']);
  const locate = id => {
    TAG.lastIndex = 0;
    let open = null;
    let depth = 0;
    for (let m = TAG.exec(page); m; m = TAG.exec(page)) {
      const [whole, closing, rawName, attrs, selfClosing] = m;
      const name = rawName.toLowerCase();
      if (!open) {
        if (!closing && attrs.split(/\s+/).includes(`id="${id}"`)) {
          const innerStart = m.index + whole.length;
          if (VOID.has(name) || selfClosing) return { innerStart, innerEnd: innerStart };
          open = { name, innerStart };
          depth = 1;
        }
        continue;
      }
      if (name !== open.name || VOID.has(name) || selfClosing) continue;
      depth += closing ? -1 : 1;
      if (depth === 0) return { innerStart: open.innerStart, innerEnd: m.index };
    }
    return null;
  };
  const element = id => ({
    id, style: {}, dataset: {},
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    setAttribute() {}, removeAttribute() {}, getAttribute: () => null,
    querySelector: () => null, querySelectorAll: () => [], focus() {}, click() {},
    get innerHTML() { const at = locate(id); return at ? page.slice(at.innerStart, at.innerEnd) : ''; },
    set innerHTML(value) { const at = locate(id); if (at) page = page.slice(0, at.innerStart) + String(value) + page.slice(at.innerEnd); },
    get textContent() { return this.innerHTML.replace(/<[^>]*>/g, ''); },
    set textContent(value) { this.innerHTML = escapeHtml(value); }
  });
  return { getElementById: id => (locate(String(id)) ? element(String(id)) : null), html: () => page };
}

async function main() {
  // ---------------------------------------------------------------- src-studio-78#1
  await check('src-studio-78#1: Submit on another request\'s card keeps the draft open in the builder, unsaved text and all', async () => {
    const t = studio();
    t.seed('camp_A', 'Alpha', 10);
    t.seed('camp_B', 'Bravo', 20);
    await t.run("startAdsStudioCampaign('camp_B')");
    t.run("adsStudioSetDraftField('primaryText', 'UNSAVED copy typed for Bravo')");
    t.run("setAdsStudioTab('campaigns')");  // the builder's Close: the draft stays in memory
    const before = t.run('renderAdsStudioCampaigns()');
    assert(before.includes('data-ads-studio-open-draft="1"') && before.includes('Not sent yet: Bravo'), 'precondition: My ads shows "Not sent yet: Bravo"');
    assert(before.includes("submitAdsStudioCampaign('camp_A', this)"), 'precondition: Alpha\'s card carries a Submit button');

    const sent = await t.run("submitAdsStudioCampaign('camp_A')");
    assert(sent === true && t.server.get('camp_A').status === 'Submitted', `Alpha was not sent: ${sent}`);
    assert(t.notes.some(note => note.title === 'Sent for review'), 'no "Sent for review" note');
    const after = t.builder();
    assert(after.editingId === 'camp_B' && after.draft && after.draft.primaryText === 'UNSAVED copy typed for Bravo' && after.baseline === 20,
      `sending Alpha threw away the Bravo draft open in the builder: ${JSON.stringify(after)}`);
    const list = t.run('renderAdsStudioCampaigns()');
    assert(list.includes('data-ads-studio-open-draft="1"') && list.includes('Not sent yet: Bravo'), 'the "Not sent yet: Bravo" row disappeared after sending Alpha');

    // Must keep: Bravo sent from its own card while it is the open draft closes the builder (it is no longer editable).
    const sentB = await t.run("submitAdsStudioCampaign('camp_B')");
    const closed = t.builder();
    assert(sentB === true && closed.draft === null && closed.editingId === '' && closed.baseline === 0, `sending the open draft itself left it in the builder: ${JSON.stringify(closed)}`);
  });

  await check('src-studio-78#1: Submit on a card keeps a new, never-saved request open in the builder', async () => {
    const t = studio();
    t.seed('camp_A', 'Alpha', 10);
    t.run("beginAdsStudioCampaign(); setAdsStudioTab('builder')");
    t.run("adsStudioSetDraftField('name', 'Winter offer'); adsStudioSetDraftField('primaryText', 'Never saved yet')");
    t.run('_adsStudioDraft.creativeImages = [' + JSON.stringify(PNG_1) + ']');
    t.run("setAdsStudioTab('campaigns')");
    assert(t.run('renderAdsStudioOpenDraft(true)').includes('Not sent yet: Winter offer'), 'precondition: "Not sent yet: Winter offer"');
    const sent = await t.run("submitAdsStudioCampaign('camp_A')");
    const after = t.builder();
    assert(sent === true && after.draft && after.draft.name === 'Winter offer' && after.draft.primaryText === 'Never saved yet' && after.draft.images === 1,
      `sending Alpha threw away the new request being written: ${JSON.stringify(after)}`);
    assert(t.run('renderAdsStudioOpenDraft(true)').includes('Not sent yet: Winter offer'), 'the "Not sent yet" row of the new request disappeared');
  });

  await check('src-studio-78#1 (must keep): "Save & submit" from the builder still closes the builder, for an existing and a new request', async () => {
    const t = studio();
    t.seed('camp_A', 'Alpha', 10);
    await t.run("startAdsStudioCampaign('camp_A')");
    t.run("adsStudioSetDraftField('primaryText', 'Alpha final words'); _adsStudioConfirmationChecked = true");
    await t.run('saveAndSubmitAdsStudioDraft()');
    const closed = t.builder();
    assert(t.server.get('camp_A').status === 'Submitted' && t.server.get('camp_A').primaryText === 'Alpha final words', `Alpha was not saved and sent: ${JSON.stringify(t.server.get('camp_A'))}`);
    assert(closed.draft === null && closed.editingId === '' && closed.newDraftId === '' && closed.baseline === 0 && t.run('_adsStudioConfirmationChecked') === false,
      `the builder still holds the sent request: ${JSON.stringify(closed)}`);

    t.run("beginAdsStudioCampaign(); setAdsStudioTab('builder')");
    const fields = { name: 'New one', pageName: 'Bayan Shop', primaryText: 'Fresh words', destination: 'https://example.com/new', budgetMinorUSD: 2000, durationDays: 7 };
    for (const [field, value] of Object.entries(fields)) t.run(`adsStudioSetDraftField(${JSON.stringify(field)}, ${JSON.stringify(value)})`);
    t.run('_adsStudioDraft.creativeImages = [' + JSON.stringify(PNG_1) + ']; _adsStudioDraft.startDate = _adsStudioDateOffset(1); _adsStudioDraft.endDate = _adsStudioDateOffset(7); _adsStudioConfirmationChecked = true');
    await t.run('saveAndSubmitAdsStudioDraft()');
    const created = [...t.server.values()].find(record => record.name === 'New one');
    const closedNew = t.builder();
    assert(created && created.status === 'Submitted', `the new request was not saved and sent: ${JSON.stringify(created)} notes ${JSON.stringify(t.notes.slice(-3))}`);
    assert(closedNew.draft === null && closedNew.editingId === '' && closedNew.newDraftId === '', `the builder still holds the sent new request: ${JSON.stringify(closedNew)}`);
  });

  // ---------------------------------------------------------------- src-studio-78#2
  await check('src-studio-78#2: a slow save never hands its new version to a different draft opened meanwhile', async () => {
    const t = studio();
    t.seed('camp_A', 'Alpha', 10);
    t.seed('camp_B', 'Bravo', 20);
    await t.run("startAdsStudioCampaign('camp_A')");
    t.run("adsStudioSetDraftField('primaryText', 'Alpha edited')");
    let releaseA;
    t.gates.set('camp_A', new Promise(resolve => { releaseA = resolve; }));
    const saveA = t.run('saveAdsStudioDraft(false)');  // a slow mobile upload
    t.run("setAdsStudioTab('campaigns')");             // Close, then Edit on Bravo, while Alpha's save is on its way
    await t.run("startAdsStudioCampaign('camp_B')");
    assert(t.run('_adsStudioEditingId') === 'camp_B' && t.run('_adsStudioEditingBaseline') === 20, `precondition: Bravo opened at its own version: ${JSON.stringify(t.builder())}`);
    releaseA();
    await saveA;
    assert(t.server.get('camp_A').primaryText === 'Alpha edited' && t.server.get('camp_A')._lastModified === 11, 'precondition: Alpha\'s save reached the server');
    const afterA = t.builder();
    assert(afterA.editingId === 'camp_B' && afterA.baseline === 20, `Alpha's late answer replaced Bravo's version in the builder: ${JSON.stringify(afterA)}`);

    t.run("adsStudioSetDraftField('primaryText', 'Bravo edited')");
    await t.run('saveAdsStudioDraft(false)');
    const patchB = t.patches.find(patch => patch.id === 'camp_B');
    assert(patchB && patchB.expected === 20, `Bravo's save sent version ${patchB && patchB.expected} (Bravo is at 20, Alpha at 11)`);
    assert(t.server.get('camp_B').primaryText === 'Bravo edited', `Bravo's edit never reached the server: ${t.server.get('camp_B').primaryText}`);
    assert(t.draft().primaryText === 'Bravo edited' && !t.notes.some(note => note.title === 'Draft reloaded' || note.title === 'Conflict'),
      `Bravo's typed text was replaced by a false "changed on another device" reload: ${t.draft().primaryText} / ${JSON.stringify(t.notes.map(note => note.title))}`);
    // Must keep: a save in its own context still moves the builder onto the version it made.
    assert(t.run('_adsStudioEditingBaseline') === 21, `Bravo's own save did not move the builder to version 21: ${t.run('_adsStudioEditingBaseline')}`);
  });

  await check('src-studio-78#2 (must keep): the same request opened again during its own save still takes the version that save made', async () => {
    const t = studio();
    t.seed('camp_C', 'Charlie', 30, { creativeImages: [], boostType: '' });  // no photo: its painted copy opens at once
    await t.run("startAdsStudioCampaign('camp_C')");
    t.run("adsStudioSetDraftField('primaryText', 'Charlie edited')");
    let release;
    t.gates.set('camp_C', new Promise(resolve => { release = resolve; }));
    const save = t.run('saveAdsStudioDraft(false)');
    t.run("setAdsStudioTab('campaigns')");
    await t.run("startAdsStudioCampaign('camp_C')");  // the painted copy (local version) while the save is on its way
    release();
    await save;
    assert(t.run('_adsStudioEditingId') === 'camp_C' && t.run('_adsStudioEditingBaseline') === 31,
      `the reopened request kept a version the server never had: ${JSON.stringify(t.builder())}`);
    t.run("adsStudioSetDraftField('primaryText', 'Charlie edited again')");
    await t.run('saveAdsStudioDraft(false)');
    assert(t.server.get('camp_C').primaryText === 'Charlie edited again' && !t.notes.some(note => note.title === 'Draft reloaded'),
      `the follow-up save met a false conflict: ${JSON.stringify(t.notes.map(note => note.title))}`);
  });

  // ---------------------------------------------------------------- src-studio-78#3
  await check('src-studio-78#3: after a save, removing the last image fails the image check (existing draft)', async () => {
    const t = studio();
    t.seed('camp_A', 'Alpha', 10);
    await t.run("startAdsStudioCampaign('camp_A')");
    t.run('_adsStudioWizardStep = 2');
    await t.run('saveAdsStudioDraft(false)');
    const lean = t.run("findVisibleAdsStudioCampaign('camp_A')");
    assert(lean._mediaOmitted === true && lean._photoCount === 1 && !('creativeImages' in lean), 'precondition: the stored copy in memory is the lean one');
    assert(!t.run("adsStudioValidateStep(4, findVisibleAdsStudioCampaign('camp_A'))").includes(NEED_IMAGE), 'must keep: the lean stored copy with a photo still passes the submit check');
    assert(t.draft().creativeImages.length === 1, 'precondition: the builder draft holds its one image');
    t.run('removeAdsStudioCreative(0)');
    const errors = Array.from(t.run('adsStudioValidateStep(2)'));
    const markers = { _mediaOmitted: t.draft()._mediaOmitted, _photoCount: t.draft()._photoCount, images: t.draft().creativeImages.length };
    assert(errors.includes(NEED_IMAGE), `no image left, yet the creative step passed: errors ${JSON.stringify(errors)}, draft ${JSON.stringify(markers)}`);
    t.run('moveAdsStudioWizard(1)');
    assert(t.run('_adsStudioWizardStep') === 2, `Continue moved past the creative step with no image (now step ${t.run('_adsStudioWizardStep')})`);
  });

  await check('src-studio-78#3: after a first save, removing the last image fails the image check (new request)', async () => {
    const t = studio();
    t.run("beginAdsStudioCampaign(); setAdsStudioTab('builder')");
    t.run("adsStudioSetDraftField('name', 'New one'); adsStudioSetDraftField('pageName', 'Bayan Shop'); adsStudioSetDraftField('primaryText', 'Words'); adsStudioSetDraftField('destination', 'https://example.com/new')");
    t.run('_adsStudioDraft.creativeImages = [' + JSON.stringify(PNG_1) + ']; _adsStudioWizardStep = 2');
    await t.run('saveAdsStudioDraft(false)');
    assert(t.run('_adsStudioEditingId') !== '' && t.draft().creativeImages.length === 1, `precondition: the first save went through: ${JSON.stringify(t.builder())}`);
    t.run('removeAdsStudioCreative(0)');
    const errors = Array.from(t.run('adsStudioValidateStep(2)'));
    assert(errors.includes(NEED_IMAGE), `no image left, yet the creative step passed: errors ${JSON.stringify(errors)}, draft markers ${JSON.stringify({ _mediaOmitted: t.draft()._mediaOmitted, _photoCount: t.draft()._photoCount })}`);
  });

  // ---------------------------------------------------------------- src-studio-77#5
  const counterOn = async (label, setup, renderStep) => {
    const t = studio();
    t.run("beginAdsStudioCampaign(); _adsStudioActiveTab = 'builder'");
    t.run(setup);
    const page = pageModel(t.run(renderStep));
    t.sandbox.document.getElementById = page.getElementById;
    let shot = 0;
    t.sandbox.compressImageToDataUrl = async () => (++shot % 2 ? PNG_1 : PNG_2);
    const shown = () => {
      const html = page.html();
      const counter = html.match(/<span\b[^>]*>(\d+)\/3<\/span>/);
      const preview = page.getElementById('ads-studio-creative-preview');
      return { counter: counter ? Number(counter[1]) : null, photos: ((preview && preview.innerHTML) || '').split('<img ').length - 1, draft: (t.draft().creativeImages || []).length };
    };
    assert(shown().counter === 0, `${label}: precondition: the counter starts at 0/3`);
    await t.run("uploadAdsStudioCreativeFiles([{ type: 'image/png', size: 10 }, { type: 'image/png', size: 10 }])");
    const added = shown();
    assert(added.draft === 2 && added.photos === 2, `${label}: precondition: two images were added and drawn: ${JSON.stringify(added)}`);
    assert(added.counter === 2, `${label}: the counter shows ${added.counter}/3 beside 2 images`);
    t.run('removeAdsStudioCreative(0)');
    const removed = shown();
    assert(removed.draft === 1 && removed.photos === 1 && removed.counter === 1, `${label}: after removing one image the counter shows ${removed.counter}/3 beside ${removed.photos}: ${JSON.stringify(removed)}`);
  };

  await check('src-studio-77#5: the "N/3" counter follows images added and removed on the Creative step', async () => {
    await counterOn('Creative step', "_adsStudioWizardStep = 2; _adsStudioDraft.name = 'Counter'", 'renderAdsStudioCreativeStep()');
  });

  await check('src-studio-77#5: the "N/3" counter follows images added and removed on the quick Boost my Page step', async () => {
    await counterOn('Boost my Page step', "_adsStudioWizardStep = 1; _adsStudioDraft.name = 'Counter'; _adsStudioDraft.boostType = 'boost_page'", 'renderAdsStudioBoostBasicsStep()');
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
