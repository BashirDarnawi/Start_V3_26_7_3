#!/usr/bin/env node
/**
 * Bug hunt group s09 (src-studio-85#1, src-studio-85#2, html-07#1): the Ads Studio wallet.
 *
 * 1. Add money keeps its idempotency key until the server answers, so a retry after a lost answer
 *    replays the same request instead of making a second one. After a lost answer the request that
 *    create made shows on the wallet, and the customer cancels it (or pays it and staff confirm it).
 *    The key was still kept: the next Add money for the same amount and method sent it again, the
 *    server answered with that finished request (wallet_payments.create_payment_request replays a key
 *    whatever became of its request), and the screen said "Payment request created" with the old
 *    cancelled or already credited PAY- code and how to pay it. No new request was made. The classic
 *    studio's charge form (15c) and the app's Charge wallet page (12c) keep their keys the same way.
 * 2. The methods catalog is read once. An answer without today's dollar rate (rate: null: no rate
 *    stored yet, or the server's rate read failed) was kept for the whole session: Refresh and Try
 *    again never asked again, so dollar Add money stayed blocked until the page or app was reloaded.
 * 3. The packaged app opens /privacy and /delete-account in the phone's browser, which has none of the
 *    app's memory: without ?lang= the page showed the phone's language instead of the app's.
 *
 * Loads the authoritative src/ files (the startup manifest, then the lazy studio.js list), never the
 * generated bundles; the network is a small fake of the payment-request routes with the server's own
 * replay rule. The public pages' own script decides the language in check 7.
 * Run: node scripts/bughunt/studio-wallet.test.js
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const loadBrowserSource = require('../helpers/load-browser-source.js');

const ROOT = path.resolve(__dirname, '..', '..');
const { sandbox, state, run } = loadBrowserSource();
const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'src', 'manifest.json'), 'utf8'));
for (const file of manifest.lazy['studio.js']) {
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'src', file), 'utf8'), sandbox, { filename: `src/${file}` });
}
// The browser's textContent -> innerHTML escaping (the fake document has no innerHTML).
run('Security').escapeHtml = value => (value === null || value === undefined ? '' : String(value)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;'));
// Real Security.generateSecureId, with random bytes that differ on every call (the helper's fake
// crypto fills every byte with 1, so two keys made in the same millisecond would be equal).
let randomSeq = 0;
sandbox.crypto.getRandomValues = array => {
  randomSeq += 1;
  for (let i = 0; i < array.length; i += 1) array[i] = (randomSeq * 37 + i * 11) & 255;
  return array;
};
state.currentUser = { id: 'cust1', name: 'Customer One', role: 'Employee', permissions: { adCampaignRequests: ['viewOwn', 'add', 'editOwn', 'submitOwn'] } };
state.users = [state.currentUser];
state.currentView = 'ads-studio';
state.serverMode = true;
state.language = 'en';
const notes = [];
sandbox.showNotification = (title, message, type) => { notes.push({ title: String(title || ''), message: String(message || ''), type }); };
sandbox.refreshAdsStudioWallet = () => {};  // the classic card's own reads are not under test

// ---------------------------------------------------------------- a fake of the payment-request routes
const clone = value => JSON.parse(JSON.stringify(value));
const METHODS = [
  { id: 'adfali', name: { en: 'Adfali', ar: 'ادفع لي' }, desc: { en: 'Pay from your phone balance', ar: 'ادفع من رصيد هاتفك' }, requiresReceiptPhoto: false,
    instructions: { en: 'Pay {amountLYD} LYD via Adfali and keep the code {reference} in the payment note.', ar: 'ادفع {amountLYD} د.ل عبر ادفع لي واذكر الرمز {reference} في ملاحظة الدفع.' } },
  { id: 'bank_transfer', name: { en: 'Bank transfer', ar: 'حوالة مصرفية' }, desc: { en: 'Transfer and attach the receipt photo', ar: 'حوّل وأرفق صورة الإيصال' }, requiresReceiptPhoto: true,
    instructions: { en: 'Transfer {amountLYD} LYD, write {reference} in the transfer note, then attach the receipt photo here.', ar: 'حوّل {amountLYD} د.ل واكتب {reference} في بيان الحوالة ثم أرفق صورة الإيصال هنا.' } }
];
const catalog = rate => ({ methods: clone(METHODS), rate: rate ? { usdToLyd: rate, date: '2026-11-29' } : null });
const SUMMARY = { usd: { addedMinor: 0, adjustmentsMinor: 0, reservedMinor: 0, inAdsMinor: 0, metaUsedInAdsMinor: null, metaCheckedAt: null, beingReturnedMinor: 0, spentMinor: 0, availableMinor: 0 },
  reserved: [], inAds: [], chains: [], lyd: { balanceMinor: 0 }, pendingPayments: [] };
const server = { rows: [], seq: 0, loseNextCreate: false, catalogs: [catalog(6.9)], calls: [] };

function httpError(status, detail) {
  return Object.assign(new Error(detail), { status, payload: { detail } });
}

// POST /api/wallet/payment-requests as wallet_payments.create_payment_request answers it: a known key
// gives back the request it made, whatever its status ("a replay may find it confirmed by now").
function serverCreate(body) {
  const owner = String(state.currentUser.id);
  let row = server.rows.find(item => item.data.idempotencyKey === body.idempotencyKey);
  if (row) {
    const same = row.data.userId === owner && row.data.amountMinor === body.amountMinor && row.data.currency === body.currency && row.data.method === body.method;
    if (!same) throw httpError(409, 'Idempotency key was already used for another operation');
  } else {
    server.seq += 1;
    const usd = body.currency === 'USD';
    row = { id: `wpr_${server.seq}`, data: {
      recordType: 'walletPaymentRequest', userId: owner, amountMinor: body.amountMinor, currency: body.currency, method: body.method,
      reference: `PAY-T${String(server.seq).padStart(7, '0')}`, status: 'pending', idempotencyKey: body.idempotencyKey,
      createdAt: '2026-11-29T10:00:00Z', amountMinorLYD: usd ? Math.ceil(body.amountMinor * 6.9) : body.amountMinor, ...(usd ? { lydRate: 6.9 } : {})
    } };
    server.rows.push(row);
  }
  if (server.loseNextCreate) {
    // Committed, but the answer never arrives: the packaged app's write timeout (09-api-auth.js), never re-sent.
    server.loseNextCreate = false;
    throw Object.assign(new Error('The request timed out.'), { name: 'AbortError', noRetry: true });
  }
  return clone(row);
}

sandbox.apiJson = async (url, options = {}) => {
  const method = String(options.method || 'GET').toUpperCase();
  server.calls.push({ method, url, body: options.body === undefined ? undefined : clone(options.body) });
  if (method === 'GET' && url === '/api/wallet/payment-requests/methods') {
    return clone(server.catalogs.length > 1 ? server.catalogs.shift() : server.catalogs[0]);
  }
  if (method === 'GET' && url === '/api/wallet/payment-requests') return { requests: clone(server.rows.filter(row => row.data.userId === state.currentUser.id)) };
  if (method === 'GET' && url === '/api/studio/wallet/summary') return clone(SUMMARY);
  if (method === 'POST' && url === '/api/wallet/payment-requests') return serverCreate(options.body);
  return new Promise(() => {});  // nothing else answers here (the studio's /me, the profile)
};

const settle = async () => { for (let i = 0; i < 12; i += 1) await new Promise(resolve => setImmediate(resolve)); };
const posts = () => server.calls.filter(call => call.method === 'POST' && call.url === '/api/wallet/payment-requests');
const methodReads = () => server.calls.filter(call => call.method === 'GET' && call.url === '/api/wallet/payment-requests/methods').length;
const rowOf = reference => server.rows.find(row => row.data.reference === reference);
const finish = (reference, status) => { rowOf(reference).data.status = status; };  // the customer's Cancel, or staff's Confirm
const plain = html => String(html).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');

// ---------------------------------------------------------------- the checks
const results = [];
async function check(name, fn) {
  try {
    await fn();
    results.push(true);
    console.log(`  ok    ${name}`);
  } catch (error) {
    results.push(false);
    console.log(`  FAIL  ${name}\n        ${error && error.message ? error.message : error}`);
  }
}
function expect(condition, message) {
  if (!condition) throw new Error(message);
}

// The v2 Add money flow for dollars, from Add money to the Create button.
async function v2AddMoney(minor, methodId) {
  run(`studioWalletFinishAdd(); studioWalletOpenAdd('ads', ${minor}); studioWalletPickMethod(${JSON.stringify(methodId)});`);
  await run('studioWalletCreate()');
  await settle();
  return run('_studioWallet.add');
}

// A lost answer, then the request it made is finished on the server, then Add money again for the
// same amount and method: the screen must offer a request that can still be paid, never the old code.
async function v2FinishedReplay(minor, methodId, status) {
  server.loseNextCreate = true;
  const lost = await v2AddMoney(minor, methodId);
  const lostPost = posts().slice(-1)[0];
  const lostKey = lostPost && lostPost.body.idempotencyKey;
  const old = server.rows.find(row => row.data.idempotencyKey === lostKey);
  expect(old && old.data.status === 'pending', 'the lost create committed a request on the server');
  expect(!lost.created && /connection dropped/.test(lost.error), `a lost answer is an error on the flow: ${JSON.stringify(lost.error)}`);
  expect(run('_studioWallet.idem.key') === lostKey, 'the key is kept after the lost answer (so a retry replays it)');
  finish(old.data.reference, status);
  const before = posts().length;
  const flow = await v2AddMoney(minor, methodId);
  const sent = posts().slice(before);
  const page = String(run('renderStudioWalletAdd()'));
  const pending = server.rows.filter(row => row.data.status === 'pending');
  expect(sent.length >= 1 && sent[0].body.idempotencyKey === lostKey, 'the kept key goes out first (a replay)');
  expect(!!flow.created && flow.created.reference !== old.data.reference,
    `"Payment request created" shows the ${status} ${old.data.reference} again: ${JSON.stringify(flow.created)}`);
  expect(flow.created.status === 'pending' && pending.length === 1 && pending[0].data.reference === flow.created.reference,
    `a new pending request is made and shown: ${JSON.stringify(pending.map(row => row.data.reference))}`);
  expect(!page.includes(old.data.reference) && page.includes('data-testid="studio-wallet-created"') && page.includes(flow.created.reference),
    'the result screen names only the new code');
  const lyd = (Math.ceil(minor * 6.9) / 100).toFixed(2);
  const howToPay = methodId === 'adfali'
    ? `Pay ${lyd} LYD via Adfali and keep the code ${flow.created.reference} in the payment note.`
    : `Transfer ${lyd} LYD, write ${flow.created.reference} in the transfer note, then attach the receipt photo here.`;
  expect(plain(page).includes(howToPay), `and how to pay the new one: ${howToPay}`);
  expect(sent.length === 2 && sent[1].body.idempotencyKey !== lostKey && /^studiopay_\d+_[0-9a-f]{12}$/.test(sent[1].body.idempotencyKey),
    `the new request has a key of its own: ${JSON.stringify(sent.map(call => call.body.idempotencyKey))}`);
  expect(run('_studioWallet.idem.key') === '', 'no key is kept once the server answered with the new request');
  for (const row of server.rows.filter(item => item.data.status === 'pending')) finish(row.data.reference, 'canceled');  // a clean start for the next check
}

(async () => {
  await run('studioWalletLoadMethods()');
  await settle();

  console.log('src-studio-85#1: a kept idempotency key never brings back a finished request as a new one');
  await check('v2 Add money: after a lost answer and a Cancel, Add money for the same $25 via Adfali makes a new request instead of "creating" the cancelled PAY- code again',
    () => v2FinishedReplay(2500, 'adfali', 'canceled'));
  await check('v2 Add money: after a lost answer, payment and staff\'s Confirm, Add money for the same amount makes a new request instead of offering the credited code to pay again',
    () => v2FinishedReplay(5000, 'bank_transfer', 'confirmed'));
  await check('v2 Add money: a lost answer replayed while its request still waits shows that same request (no second PAY- code), as before', async () => {
    server.loseNextCreate = true;
    await v2AddMoney(1000, 'adfali');
    const lost = posts().slice(-1)[0];
    const old = server.rows.find(row => row.data.idempotencyKey === lost.body.idempotencyKey);
    const before = posts().length;
    const flow = await v2AddMoney(1000, 'adfali');
    const sent = posts().slice(before);
    expect(sent.length === 1 && sent[0].body.idempotencyKey === lost.body.idempotencyKey, 'one replay with the kept key');
    expect(flow.created && flow.created.reference === old.data.reference && flow.created.status === 'pending', 'the waiting request is the result');
    expect(server.rows.filter(row => row.data.status === 'pending').length === 1, 'no second request');
    finish(old.data.reference, 'canceled');
  });

  await check('classic Charge wallet (12c): after a lost answer and a Cancel, the same charge makes a new request instead of "Request created" with the cancelled code', async () => {
    run(`_walletPayMethods = ${JSON.stringify(METHODS)}; _walletPayRate = { usdToLyd: 6.9, date: '2026-11-29' };
      Object.assign(_chargeWallet, { amountText: '30', currency: 'USD', method: 'adfali', busy: false, created: null });`);
    server.loseNextCreate = true;
    await run('chargeWalletCreateRequest()');
    await settle();
    const lostKey = posts().slice(-1)[0].body.idempotencyKey;
    const old = server.rows.find(row => row.data.idempotencyKey === lostKey);
    expect(old && run('_chargeWalletIdem.key') === lostKey, 'the key is kept after the lost answer');
    finish(old.data.reference, 'canceled');
    notes.length = 0;
    run(`Object.assign(_chargeWallet, { amountText: '30', created: null });`);
    await run('chargeWalletCreateRequest()');
    await settle();
    const created = run('_chargeWallet.created') || {};
    const said = notes.map(note => note.message).join(' | ');
    expect(created.reference && created.reference !== old.data.reference && created.status === 'pending',
      `the page shows ${created.reference} (${created.status}); the cancelled one was ${old.data.reference}`);
    expect(said.includes(created.reference) && !said.includes(old.data.reference), `the message names the new code only: ${said}`);
    expect(run('_chargeWalletIdem.key') === '', 'no key is kept after the answer');
    finish(created.reference, 'canceled');
  });

  await check('classic studio charge form (15c): after a lost answer and staff\'s Confirm, the same charge makes a new request instead of telling to pay the credited code', async () => {
    run(`_adsStudioPayMethods = ${JSON.stringify(METHODS)}; _adsStudioPayRate = { usdToLyd: 6.9, date: '2026-11-29' };`);
    const boxes = { 'ads-studio-charge-amount': { value: '40' }, 'ads-studio-charge-currency': { value: 'USD' } };
    sandbox.document.getElementById = id => boxes[id] || null;
    sandbox.document.querySelector = selector => (String(selector).includes('ads-studio-charge-method') ? { value: 'adfali' } : null);
    server.loseNextCreate = true;
    await run('adsStudioCreateWalletCharge()');
    await settle();
    const lostKey = posts().slice(-1)[0].body.idempotencyKey;
    const old = server.rows.find(row => row.data.idempotencyKey === lostKey);
    expect(old && run('_adsStudioChargeIdem.key') === lostKey, 'the key is kept after the lost answer');
    finish(old.data.reference, 'confirmed');
    notes.length = 0;
    boxes['ads-studio-charge-amount'].value = '40';
    await run('adsStudioCreateWalletCharge()');
    await settle();
    const fresh = server.rows.filter(row => row.data.status === 'pending');
    const said = notes.map(note => `${note.title}: ${note.message}`).join(' | ');
    expect(fresh.length === 1 && fresh[0].data.idempotencyKey !== lostKey, `one new pending request: ${JSON.stringify(fresh.map(row => row.data.reference))}`);
    expect(said.includes(fresh[0].data.reference) && !said.includes(old.data.reference), `the message names the new code only: ${said}`);
    expect(run('_adsStudioChargeIdem.key') === '', 'no key is kept after the answer');
    finish(fresh[0].data.reference, 'canceled');
  });

  console.log('src-studio-85#2: a methods answer without today\'s rate is asked again by a person, never on a redraw');
  await check('v2 Add money: a catalog read without a rate blocks dollars; Refresh asks again and dollars work once the rate is there; redraws read nothing', async () => {
    run('Object.assign(_studioWallet, { methods: null, rate: 0, methodsFailed: false, methodsLoading: null });');
    server.catalogs = [catalog(null), catalog(6.9)];
    const reads = methodReads();
    await run('studioWalletLoadMethods()');
    await settle();
    expect(run('_studioWallet.rate') === 0 && methodReads() === reads + 1, 'the first answer has no rate');
    run("studioWalletFinishAdd(); studioWalletOpenAdd('ads', 2500); studioWalletPickMethod('adfali');");
    const blocked = String(run('renderStudioWalletAdd()'));
    expect(blocked.includes('data-testid="studio-wallet-no-rate"') && /data-testid="studio-wallet-create"[^>]*disabled/.test(blocked), 'the no-rate banner, Create disabled');
    const before = posts().length;
    await run('studioWalletCreate()');
    expect(posts().length === before, 'no dollar request without a rate');
    // Redraws and an ordinary wallet draw never read the catalog again on their own (no loop on a missing rate).
    run('renderStudioWalletAdd(); renderStudioWalletAdd(); _studioWallet.requestsAt = 0; studioWalletLoad();');
    await settle();
    expect(methodReads() === reads + 1, `redraws read the catalog: ${methodReads() - reads} reads`);
    // Refresh (a person's action) asks again.
    run('studioWalletRefresh()');
    await settle();
    expect(methodReads() === reads + 2, `Refresh did not ask for the catalog again (${methodReads() - reads} reads)`);
    expect(run('_studioWallet.rate') === 6.9, `the rate is still ${run('_studioWallet.rate')} after Refresh`);
    const open = String(run('renderStudioWalletAdd()'));
    expect(!open.includes('data-testid="studio-wallet-no-rate"') && !/data-testid="studio-wallet-create"[^>]*disabled/.test(open) && open.includes('data-testid="studio-wallet-confirm-lyd"'),
      'the banner is gone, Create is on, the dinar estimate shows');
    await run('studioWalletCreate()');
    await settle();
    const sent = posts().slice(before);
    expect(sent.length === 1 && sent[0].body.amountMinor === 2500 && sent[0].body.currency === 'USD', 'Create sends the dollar request');
    finish(run('_studioWallet.add.created.reference'), 'canceled');
  });
  await check('v2 Add money: the no-rate banner has Try again, which asks for the catalog again (a second press while it reads joins that read)', async () => {
    run('Object.assign(_studioWallet, { methods: null, rate: 0, methodsFailed: false, methodsLoading: null });');
    server.catalogs = [catalog(null), catalog(7.1)];
    await run('studioWalletLoadMethods()');
    await settle();
    run("studioWalletFinishAdd(); studioWalletOpenAdd('ads', 2500); studioWalletPickMethod('adfali');");
    const banner = String(run('renderStudioWalletAdd()'));
    const block = banner.slice(banner.indexOf('data-testid="studio-wallet-no-rate"'), banner.indexOf('</div></div>', banner.indexOf('data-testid="studio-wallet-no-rate"')));
    expect(/<button[^>]*onclick="studioWalletRetryMethods\(\)"/.test(block) && plain(block).includes('Try again'), `no Try again in the banner: ${plain(block)}`);
    const reads = methodReads();
    run('studioWalletRetryMethods(); studioWalletRetryMethods();');
    await settle();
    expect(methodReads() === reads + 1 && run('_studioWallet.rate') === 7.1, `Try again: ${methodReads() - reads} reads, rate ${run('_studioWallet.rate')}`);
    // Once the rate is known nothing asks again, Try again included (the catalog is read once).
    run('studioWalletRetryMethods(); studioWalletRefresh(); renderStudioWalletAdd();');
    await settle();
    expect(methodReads() === reads + 1, 'a catalog with a rate is not read again');
    run('studioWalletFinishAdd();');
  });

  console.log('html-07#1: the app\'s links to the public pages carry the app\'s language');
  // The public page's own script, opened in a browser that has none of the app's memory (empty storage).
  const pageLanguage = (file, href, browser) => {
    const script = fs.readFileSync(path.join(ROOT, file), 'utf8').match(/<script>([\s\S]*?)<\/script>/)[1];
    const url = new URL(href.replace(/&amp;/g, '&'), 'https://albayanhub.com');
    const root = { attrs: {}, classList: { add() {} }, setAttribute(key, value) { this.attrs[key] = value; }, getAttribute(key) { return key in this.attrs ? this.attrs[key] : null; } };
    const document = { documentElement: root, title: '', getElementById: () => null, querySelectorAll: () => [], addEventListener() {} };
    vm.runInNewContext(script, { document, window: { addEventListener() {} }, location: { pathname: url.pathname, search: url.search, hash: url.hash },
      localStorage: { getItem: () => null }, history: { replaceState() {} }, navigator: { language: browser }, URLSearchParams });
    return root.attrs['data-lang'];
  };
  const hrefOf = (html, marker) => {
    const at = html.indexOf(marker);
    const tag = at < 0 ? '' : html.slice(html.lastIndexOf('<a', at), html.indexOf('>', at) + 1);
    return (tag.match(/\shref="([^"]*)"/) || [])[1] || '';
  };
  await check('Studio Account: Privacy and Request account deletion name the app\'s language (?lang=), on the web and in the packaged app; the page then shows it whatever the phone\'s language', async () => {
    const problems = [];
    for (const base of ['', 'https://albayanhub.com']) {
      state.serverBaseUrl = base;  // '' on the web (same site); the server address in the packaged app
      for (const language of ['en', 'ar']) {
        state.language = language;
        const html = String(run('renderStudioAccountScreen()'));
        const privacy = hrefOf(html, 'data-testid="studio-account-privacy"');
        const remove = hrefOf(html, 'data-testid="studio-account-delete"');
        const terms = hrefOf(html, 'data-testid="studio-account-terms"');
        if (privacy !== `${base}/privacy?lang=${language}`) problems.push(`${language} ${base || 'web'} privacy ${privacy}`);
        if (remove !== `${base}/delete-account?lang=${language}`) problems.push(`${language} ${base || 'web'} delete ${remove}`);
        if (terms !== `${base}/privacy#${language === 'ar' ? 'terms-ar' : 'terms'}`) problems.push(`${language} terms ${terms}`);
        const phone = language === 'ar' ? 'en-US' : 'ar-LY';  // the phone in the other language
        if (pageLanguage('privacy.html', privacy, phone) !== language) problems.push(`${language}: /privacy opens in ${pageLanguage('privacy.html', privacy, phone)}`);
        if (pageLanguage('delete-account.html', remove, phone) !== language) problems.push(`${language}: /delete-account opens in ${pageLanguage('delete-account.html', remove, phone)}`);
      }
    }
    state.serverBaseUrl = '';
    state.language = 'en';
    expect(!problems.length, problems.join('; '));
  });
  await check('Main app: the sign-in footer, the account links (frame menu, phone menu, Clothes strip, no-access page) and Settings name the app\'s language (?lang=)', async () => {
    const problems = [];
    for (const language of ['en', 'ar']) {
      state.language = language;
      const phone = language === 'ar' ? 'en-US' : 'ar-LY';
      for (const [where, html] of [['sign-in footer', run(`renderLoginFooterLinks(${language === 'ar'})`)], ['account links', run('renderAlwaysAvailableAccountLinks()')], ['Settings', run('renderSettingsView()')]]) {
        const privacy = hrefOf(String(html), '/privacy');
        const remove = hrefOf(String(html), '/delete-account');
        if (privacy !== `https://albayanhub.com/privacy?lang=${language}`) problems.push(`${language} ${where}: ${privacy}`);
        if (remove !== `https://albayanhub.com/delete-account?lang=${language}`) problems.push(`${language} ${where}: ${remove}`);
        if (pageLanguage('privacy.html', privacy, phone) !== language || pageLanguage('delete-account.html', remove, phone) !== language) problems.push(`${language} ${where}: the page opens in the phone's language`);
      }
    }
    state.language = 'en';
    // Every link of the app's own screens to the two pages names the language; only the customer terms
    // links name their part instead (#terms / #terms-ar), which the page reads first.
    const sources = ['12-views.js', ...manifest.lazy['studio.js'], ...manifest.lazy['studio-staff.js'], ...manifest.lazy['studio-pages.js'], ...manifest.lazy['clothes.js']]
      .map(file => [file, fs.readFileSync(path.join(ROOT, 'src', file), 'utf8')]);
    for (const [file, text] of sources) {
      for (const match of text.matchAll(/href="([^"]*\/(?:privacy|delete-account)\b[^"]*)"/g)) {
        if (!/\?lang=\$\{[^}]+\}$/.test(match[1]) && !/^[^?#]*\/privacy#\$\{[^}]*'terms-ar' : 'terms'\}$/.test(match[1])) problems.push(`${file}: ${match[1]}`);
      }
    }
    expect(!problems.length, problems.join('; '));
  });

  const failed = results.filter(ok => !ok).length;
  console.log(`\n${results.length - failed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(error => {
  console.log(`  FAIL  the test itself stopped: ${error && error.stack ? error.stack : error}`);
  process.exit(1);
});
