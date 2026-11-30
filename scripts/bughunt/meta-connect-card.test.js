// Bug hunt f24-meta-connect-card: three defects in the lazy Meta tools dialogs (src/15d-meta-ads.js).
//  1. server-core-27#2 — the Connect card showed only the "stored key cannot be read" banner while a
//     Reconnect sign-in was waiting for the admin to pick a system user, so the pick could never be made.
//  2. src-main-73#1 — text typed into the Meta Sync ad Search box was wiped (and focus lost) whenever the
//     dialog redrew itself after a load.
//  3. src-main-73#2 — Meta Insights reopened with the previous funds error on screen because the error was
//     cleared only after the first draw, and nothing drew again while the caches were fresh.
// Standalone: node scripts/bughunt/meta-connect-card.test.js (exits 1 on any failed check).
const fs = require('fs');
const path = require('path');
const loadBrowserSource = require('../helpers/load-browser-source.js');

let failed = 0;
function check(name, ok, detail) {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok || detail === undefined ? '' : `\n     ${detail}`}`);
  if (!ok) failed += 1;
}
const settle = () => new Promise(resolve => setImmediate(resolve));
const settleAll = async () => { for (let i = 0; i < 8; i += 1) await settle(); };

// Main bundle plus the lazy meta-tools.js sources, in manifest order.
function fixture() {
  const loaded = loadBrowserSource();
  const root = path.resolve(__dirname, '..', '..');
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'src', 'manifest.json'), 'utf8'));
  for (const file of manifest.lazy['meta-tools.js']) loaded.run(fs.readFileSync(path.join(root, 'src', file), 'utf8'));
  const { sandbox, run } = loaded;
  run('Security.escapeHtml = s => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;")');
  sandbox.isCurrentUserAdmin = () => true;
  sandbox.isServerModeEnabled = () => true;
  sandbox.isPackagedMobileApp = () => false;
  // A tiny document that keeps its nodes, and whose innerHTML really replaces the form controls:
  // each <input id=...> comes back as a new object holding only its value="..." attribute, the way a
  // browser rebuilds it. document.activeElement follows focus() and is lost when the input is replaced.
  const nodes = new Map();
  const doc = sandbox.document;
  doc.activeElement = null;
  doc.getElementById = id => nodes.get(id) || null;
  doc.querySelector = () => null;
  doc.querySelectorAll = selector => (/mobile-dialog-overlay/.test(selector) ? [...nodes.values()] : []);
  doc.createElement = () => {
    let html = '';
    let controls = new Map();
    const el = {
      style: {}, dataset: {}, classList: { add() {}, remove() {}, toggle() {} },
      setAttribute() {}, getAttribute() { return null; }, addEventListener() {}, removeEventListener() {},
      querySelector(selector) { const m = /^#([\w-]+)$/.exec(selector); return m ? controls.get(m[1]) || null : null; },
      querySelectorAll() { return []; },
      get innerHTML() { return html; },
      set innerHTML(value) {
        html = String(value);
        if (doc.activeElement && [...controls.values()].includes(doc.activeElement)) doc.activeElement = null;
        controls = new Map();
        for (const match of html.matchAll(/<input\b([^>]*)>/g)) {
          const id = (/\bid="([^"]*)"/.exec(match[1]) || [])[1];
          if (!id) continue;
          const raw = (/\bvalue="([^"]*)"/.exec(match[1]) || [])[1] || '';
          const value = raw.replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
          const input = { id, value, selectionStart: value.length, selectionEnd: value.length,
            focus() { doc.activeElement = input; }, setSelectionRange(a, b) { input.selectionStart = a; input.selectionEnd = b; } };
          controls.set(id, input);
        }
      }
    };
    return el;
  };
  doc.body.appendChild = node => {
    nodes.set(node.id, node);
    node.remove = () => { if (nodes.get(node.id) === node) nodes.delete(node.id); };
    return node;
  };
  return { ...loaded, nodes };
}

async function bug1() {
  const candidates = [
    { businessId: '9001', businessName: 'Shop Biz', systemUserId: '7001', systemUserName: 'Conversions API System User', role: 'ADMIN' },
    { businessId: '9001', businessName: 'Shop Biz', systemUserId: '7002', systemUserName: 'Albayan Robot', role: 'ADMIN' }
  ];
  // The exact status the server returns after a multi-candidate Reconnect over an unreadable stored key.
  const base = { appReady: true, loginConfigId: '1234567890', loginConfigSource: 'saved', redirectUri: 'https://albayan.example.test/api/meta-ads/connection/callback',
    tokenSource: 'environment', reconnectNeeded: true, connected: null, accounts: { available: [], selected: [] },
    lastResult: { code: 'choose_system_user', ok: false, at: '2026-11-30T10:00:00Z' } };
  for (const isAr of [false, true]) {
    const lang = isAr ? 'ar' : 'en';
    const { sandbox, run } = fixture();
    run('metaFbUi').status = { ...base, choice: { expiresAt: '2026-11-30T10:15:00Z', candidates } };
    const html = String(sandbox.metaFbConnectionCard(isAr, null));
    const radios = (html.match(/type="radio" name="meta-fb-candidate"/g) || []).length;
    check(`[1 ${lang}] reconnectNeeded + pending choice lists both robot accounts`, radios === 2, `radios on screen: ${radios}`);
    check(`[1 ${lang}] reconnectNeeded + pending choice offers "Use this account" (metaFbFinish)`, html.includes('onclick="metaFbFinish()"'));
    check(`[1 ${lang}] the stored-key warning stays on the card above the list`, html.indexOf('data-meta-fb-state="reconnect"') >= 0 && html.indexOf('data-meta-fb-state="reconnect"') < html.indexOf('name="meta-fb-candidate"'));
    check(`[1 ${lang}] the card no longer says to press Reconnect while the pick is waiting (it would wipe the pick)`, !html.includes('onclick="metaFbConnect()"'));
    check(`[1 ${lang}] Disconnect is still offered`, html.includes('onclick="metaFbDisconnect()"'));
    check(`[1 ${lang}] candidate names are escaped`, (() => {
      run('metaFbUi').status = { ...base, choice: { candidates: [{ ...candidates[0], businessName: '<img src=x onerror=alert(1)>' }] } };
      const out = String(sandbox.metaFbConnectionCard(isAr, null));
      return out.includes('&lt;img src=x') && !out.includes('<img src=x');
    })());
    // Unchanged: no pending choice keeps the plain reconnect state with its Reconnect button.
    run('metaFbUi').status = { ...base, choice: null, lastResult: null };
    const plain = String(sandbox.metaFbConnectionCard(isAr, null));
    check(`[1 ${lang}] reconnectNeeded without a choice still offers Reconnect and Disconnect`, plain.includes('data-meta-fb-state="reconnect"') && plain.includes('onclick="metaFbConnect()"') && plain.includes('onclick="metaFbDisconnect()"') && !plain.includes('meta-fb-candidate'));
    // Unchanged: a choice without the reconnect problem shows no warning.
    run('metaFbUi').status = { ...base, reconnectNeeded: false, choice: { candidates } };
    const choiceOnly = String(sandbox.metaFbConnectionCard(isAr, null));
    check(`[1 ${lang}] a choice without reconnectNeeded is the plain choice state`, /data-meta-fb-state="choice"/.test(choiceOnly) && !choiceOnly.includes('data-meta-fb-state="reconnect"') && (choiceOnly.match(/name="meta-fb-candidate"/g) || []).length === 2 && !choiceOnly.includes('metaFbDisconnect()'));
  }
}

async function bug2() {
  const { sandbox, state, run, nodes } = fixture();
  state.ads = [{ id: 'ad1', customerName: 'Customer', metaAdId: '555', metaAdName: 'Old', metaAdAccountId: '111', _lastModified: 1 }];
  let accounts;
  let adsReplies = [];
  const searched = [];
  sandbox.apiMetaAdsStatus = async () => ({ configured: true, graphApiVersion: 'v25.0', tokenSource: 'environment' });
  sandbox.apiMetaAdsAccounts = () => new Promise(resolve => { accounts = resolve; });
  sandbox.apiMetaAdsForAccount = (accountId, search) => new Promise(resolve => { searched.push({ accountId, search }); adsReplies.push(resolve); });
  sandbox.apiJson = async () => { throw Object.assign(new Error('Not Found'), { status: 404 }); };
  sandbox.openMetaAdsConnectionModalNow('ad1');
  await settleAll();
  const modal = () => nodes.get('meta-ads-modal');
  let box = modal()?.querySelector('#meta-ads-search');
  check('[2] the Search box is on screen while the accounts list loads (linked ad, account preset)', !!box);
  if (!box) return;
  box.value = 'summer sale';
  box.focus();
  accounts([{ id: '111', name: 'First', currency: 'USD' }, { id: '222', name: 'Second', currency: 'USD' }]);
  await settleAll();
  box = modal().querySelector('#meta-ads-search');
  check('[2] typed Search text survives the redraw when the accounts arrive', box?.value === 'summer sale', `value after redraw: ${JSON.stringify(box?.value)}`);
  check('[2] focus stays in the Search box across that redraw', sandbox.document.activeElement === box);
  // The ads list for the preset account is now loading (deferred); it redraws again when it lands.
  check('[2] the ads load sent the committed (empty) search, not the uncommitted text', searched.length === 1 && searched[0].search === '');
  box.value = 'summer sale 2';
  adsReplies.shift()([{ id: '9', name: 'An ad' }]);
  await settleAll();
  box = modal().querySelector('#meta-ads-search');
  check('[2] typed Search text survives the redraw when the ads list arrives', box?.value === 'summer sale 2', `value after redraw: ${JSON.stringify(box?.value)}`);
  check('[2] focus stays in the Search box after the ads list arrives', sandbox.document.activeElement === box);
  // Pressing Search now sends what was typed.
  sandbox.metaAdsSearch(box.value);
  await settleAll();
  check('[2] pressing Search sends the typed term', searched.length === 2 && searched[1].search === 'summer sale 2', JSON.stringify(searched));
  adsReplies.shift()([]);
  await settleAll();
  box = modal().querySelector('#meta-ads-search');
  check('[2] the committed term stays in the box after its results arrive', box?.value === 'summer sale 2');
  // Choosing another account clears the search on purpose: half-typed text is not carried over.
  box.value = 'leftover';
  sandbox.metaAdsSelectAccount('222');
  await settleAll();
  box = modal().querySelector('#meta-ads-search');
  check('[2] changing the ad account still starts with an empty Search box', box?.value === '' && run('metaAdsUi').search === '', `value: ${JSON.stringify(box?.value)}`);
  adsReplies.forEach(resolve => resolve([]));
  adsReplies = [];
  await settleAll();
  // A dialog for another ad never inherits the text.
  modal().querySelector('#meta-ads-search').value = 'other ad text';
  state.ads.push({ id: 'ad2', customerName: 'Other', metaAdId: '', metaAdAccountId: '222', _lastModified: 1 });
  run('metaAdsUi').targetAdId = 'ad2';
  sandbox.metaAdsRenderModal();
  check('[2] another ad\'s dialog does not inherit the typed text', modal().querySelector('#meta-ads-search')?.value === '');
}

async function bug3() {
  const { sandbox, run, nodes } = fixture();
  const ui = run('metaInsightsUi');
  let fundsCalls = 0;
  let statsCalls = 0;
  sandbox.apiMetaAccountFunds = async () => { fundsCalls += 1; return { accounts: [] }; };
  sandbox.apiMetaPartnerPages = async () => { statsCalls += 1; return { pages: [] }; };
  // The state after a failed funds Refresh: valid cached funds and fresh partner stats, plus the error.
  ui.funds = { accounts: [{ id: '111', name: 'First', currency: 'USD' }] };
  ui.fundsAtMs = Date.now();
  ui.stats = { pages: [], targetCount: 500, qualifiedCount: 0 };
  ui.loadedAtMs = Date.now();
  ui.fundsError = 'Too many Meta synchronization requests';
  sandbox.openMetaInsightsModalNow();
  await settleAll();
  const html = String(nodes.get('meta-insights-modal')?.innerHTML || '');
  check('[3] reopening within the caches sends no request', fundsCalls === 0 && statsCalls === 0, `funds ${fundsCalls}, stats ${statsCalls}`);
  check('[3] the funds error is cleared in state', ui.fundsError === '');
  check('[3] the reopened dialog does not show the old funds error', html.length > 0 && !html.includes('Too many Meta synchronization requests'));
}

(async () => {
  await bug1();
  await bug2();
  await bug3();
  console.log(failed ? `\n${failed} check(s) failed` : '\nall checks passed');
  process.exit(failed ? 1 : 0);
})().catch(error => { console.error(error); process.exit(1); });
