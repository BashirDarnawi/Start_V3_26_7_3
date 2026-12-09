/**
 * Round-4 regression checks for src/systems/ads_studio/15f-social-studio.js.
 *
 * Drives the REAL src/ functions (the admin's "Link a page" sheet).
 *
 *  #1 The customer picked in "Link for customer" is remembered for the session.
 *     When that customer later leaves the list (subscription ended, or deleted),
 *     no option was marked selected, so the browser showed the first option while
 *     the page was linked to the remembered customer. The choice now falls back
 *     to the current user: the option shown is always the owner that is sent.
 *
 * Run: node scripts/bughunt/r4-15f_social_studio.test.js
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

const social = run('_social');
const state = run('state');
const active = new Set();
const posts = [];
vm.runInContext(`
  render = () => {};
  // Security.escapeHtml relies on the browser's textContent -> innerHTML escaping.
  Security.escapeHtml = s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  showNotification = () => {};
  socialRefreshNow = () => {};
  isCurrentUserAdmin = () => true;
  SUBSCRIPTIONS.isActive = (userId, system) => system === 'ad_maker' && globalThis.__active.has(String(userId));
  socialApi = (url, options) => { globalThis.__posts.push({ url, body: options && options.body }); return Promise.resolve({ pages: [] }); };
`, sandbox);
sandbox.__active = active;
sandbox.__posts = posts;

const admin = { id: 'admin1', name: 'Admin', role: 'admin' };
function begin({ subscribed = ['custX', 'custY'], deleted = [] } = {}) {
  state.currentUser = admin;
  state.users = [
    { id: 'custY', name: 'Customer Y', _deleted: deleted.includes('custY') },
    admin,
    { id: 'custX', name: 'Customer X', _deleted: deleted.includes('custX') }
  ];
  active.clear();
  subscribed.forEach(id => active.add(id));
  social.linkOwnerId = '';
  social.linkSheetOpen = false;
  social.availableBusy = true; // no page read in these checks
  social.availablePages = [{ metaPageId: 'mp1', platform: 'fb', name: 'Shop' }];
  social.busy = false;
  posts.length = 0;
}
const selectedOption = () => {
  const html = run('renderSocialLinkSheet')();
  const select = html.slice(html.indexOf('<select id="social-link-owner"'), html.indexOf('</select>'));
  const marked = [...select.matchAll(/<option value="([^"]*)" selected>/g)].map(m => m[1]);
  assert.equal(marked.length, 1, `exactly one option must be marked selected, got ${marked.length}`);
  return marked[0];
};
const link = async () => {
  await run('socialLinkPage')('mp1', 'fb', '');
  const sent = posts.filter(p => p.url === '/pages/link');
  assert.equal(sent.length, 1);
  return sent[0].body.ownerId;
};

let failed = 0;
async function check(name, fn) {
  try { await fn(); console.log(`ok   ${name}`); }
  catch (error) { failed++; console.log(`FAIL ${name}\n     ${process.env.BUGHUNT_STACK ? error.stack : error.message}`); }
}

(async () => {
  await check('#1 a listed customer stays chosen: shown and sent', async () => {
    begin();
    run('socialOpenLinkSheet')();
    run('socialSetLinkOwner')('custX');
    run('socialCloseLinkSheet')();
    run('socialOpenLinkSheet')();
    assert.equal(selectedOption(), 'custX');
    assert.equal(await link(), 'custX');
  });

  await check('#1 a remembered customer whose subscription ended is not sent: the sheet shows and sends the current user', async () => {
    begin();
    run('socialOpenLinkSheet')();
    run('socialSetLinkOwner')('custX');
    run('socialCloseLinkSheet')();
    active.delete('custX');
    run('socialOpenLinkSheet')();
    const shown = selectedOption();
    assert.equal(shown, 'admin1');
    assert.equal(await link(), shown, 'the owner sent must be the option shown');
  });

  await check('#1 a remembered customer deleted while the sheet is open is not sent', async () => {
    begin();
    run('socialOpenLinkSheet')();
    run('socialSetLinkOwner')('custX');
    state.users.find(u => u.id === 'custX')._deleted = true; // live sync, sheet still open and not redrawn yet
    assert.equal(await link(), 'admin1');
    social.linkSheetOpen = true;
    assert.equal(selectedOption(), 'admin1');
  });

  await check('#1 a first open with nothing remembered chooses the current user', async () => {
    begin();
    run('socialOpenLinkSheet')();
    assert.equal(social.linkOwnerId, 'admin1');
    assert.equal(selectedOption(), 'admin1');
  });

  console.log(failed ? `\n${failed} checks failed` : '\nall checks passed');
  process.exit(failed ? 1 : 0);
})();
