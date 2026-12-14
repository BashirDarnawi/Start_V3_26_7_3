/**
 * Round-5 regression checks for src/systems/ads_studio/15m-studio-wallet.js (the Studio v2 wallet).
 *
 * Drives the REAL src/ functions: the base files from scripts/helpers/load-browser-source.js, then the lazy
 * studio.js files in manifest order (never the generated bundles). The network is faked one level below
 * apiJson (apiFetch), so the real apiJson, withRetry and the platform's wallet helpers (09-api-auth.js) build
 * every answer and every error as they do in the app. The fake server keeps the payment-request routes' own
 * rules (wallet_payments.py): a known idempotency key gives back the request it made, whatever became of it;
 * the owner's list rows carry data.idempotencyKey; a 429 has no Retry-After.
 *
 *  #79 After a lost Add money answer the customer opens the wallet as the error says, sees the request
 *      (PAY-A, with how to pay it) and pays it, then adds the same amount with the same method. The kept
 *      key replayed PAY-A, still pending, and the result screen said "Payment request created ... Pay
 *      172.50 LYD via Adfali and keep the code PAY-A": no second request, and PAY-A paid twice. Now the
 *      wallet showing the request waiting spends the key, so the next Add money makes a new request. A
 *      list read alone spends nothing: a retry right after the lost answer still replays the same request
 *      (no second PAY- code), also when a list read that went out before the create, or the one a Cancel
 *      makes when it ends while the customer is still on the confirm screen, lists the request.
 *  #80 One failed read of the payment methods (a 502 during a deploy, a timeout) is never asked again by a
 *      redraw (on purpose: no loop on a failing read). The waiting bank-transfer card then showed the raw
 *      method id, the plain sentence and no "Attach the receipt photo" button, and nothing said that
 *      anything had failed. Now the waiting payments say the methods could not be read, with Try again,
 *      which fills the card in. Redraws still read nothing.
 *  #81 The server's daily cap on payment requests (HTTP 429 "Too many charge requests today. Try again
 *      tomorrow, or ask the office.") read "Too many requests. Please wait a minute and try again." Now
 *      it says to try again tomorrow or ask the Albayan team (EN/AR). The per-minute 429 keeps "wait a
 *      minute".
 *
 * Run: node scripts/bughunt/r5-15m_studio_wallet.test.js
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const loadBrowserSource = require('../helpers/load-browser-source.js');

const ROOT = path.resolve(__dirname, '..', '..');
const { sandbox, state, run } = loadBrowserSource();
// The app's navigation signal is a real AbortController (09-api-auth.js); the bare test realm has none.
sandbox.AbortController = AbortController;
sandbox.DOMException = DOMException;
const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'src', 'manifest.json'), 'utf8'));
for (const file of manifest.lazy['studio.js']) {
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'src', file), 'utf8'), sandbox, { filename: `src/${file}` });
}
// The browser's textContent -> innerHTML escaping (the fake document has no innerHTML).
run('Security').escapeHtml = value => (value === null || value === undefined ? '' : String(value)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;'));
// Real Security.generateSecureId, with random bytes that differ on every call (the helper's fake crypto
// fills every byte with 1, so two keys made in the same millisecond would be equal).
let randomSeq = 0;
sandbox.crypto.getRandomValues = array => {
  randomSeq += 1;
  for (let i = 0; i < array.length; i += 1) array[i] = (randomSeq * 37 + i * 11) & 255;
  return array;
};
sandbox.console.warn = () => {};  // apiJson logs every refused call
sandbox.isServerModeEnabled = () => true;
sandbox.showNotification = () => {};
state.currentUser = { id: 'cust1', name: 'Customer One', role: 'Employee', permissions: { adCampaignRequests: ['viewOwn', 'add', 'editOwn', 'submitOwn'] } };
state.users = [state.currentUser];
state.currentView = 'ads-studio';
state.serverMode = true;
state.language = 'en';

// ---------------------------------------------------------------- a fake server below apiJson
const clone = value => JSON.parse(JSON.stringify(value));
const METHODS_URL = '/api/wallet/payment-requests/methods';
const LIST_URL = '/api/wallet/payment-requests';
const DAILY_CAP = 'Too many charge requests today. Try again tomorrow, or ask the office.';  // wallet_payments.create_payment_request
const MINUTE_CAP = 'Too many wallet payment requests';  // wallet_payments._rate_limit (10 a minute)
const METHODS = [
  { id: 'adfali', name: { en: 'Adfali', ar: 'ادفع لي' }, desc: { en: 'Pay from your phone balance', ar: 'ادفع من رصيد هاتفك' }, requiresReceiptPhoto: false,
    instructions: { en: 'Pay {amountLYD} LYD via Adfali and keep the code {reference} in the payment note.', ar: 'ادفع {amountLYD} د.ل عبر ادفع لي واذكر الرمز {reference} في ملاحظة الدفع.' } },
  { id: 'bank_transfer', name: { en: 'Bank transfer', ar: 'حوالة مصرفية' }, desc: { en: 'Transfer and attach the receipt photo', ar: 'حوّل وأرفق صورة الإيصال' }, requiresReceiptPhoto: true,
    instructions: { en: 'Transfer {amountLYD} LYD, write {reference} in the transfer note, then attach the receipt photo here.', ar: 'حوّل {amountLYD} د.ل واكتب {reference} في بيان الحوالة ثم أرفق صورة الإيصال هنا.' } }
];
const server = { rows: [], seq: 0, calls: [], loseNextCreate: false, refuseNextCreate: '', failMethods: 0, holdList: false, held: [], cancels: [] };

// What apiFetch resolves with: apiJson reads status, ok, headers.get and text().
const answer = (status, body, headers = {}) => ({
  status, ok: status >= 200 && status < 300, statusText: '',
  headers: { get: name => (Object.prototype.hasOwnProperty.call(headers, name) ? headers[name] : null) },
  text: async () => JSON.stringify(body)
});
const mine = () => server.rows.filter(row => row.data.userId === state.currentUser.id);
const pendingRows = () => server.rows.filter(row => row.data.status === 'pending');
const summary = () => ({
  usd: { addedMinor: 0, adjustmentsMinor: 0, reservedMinor: 0, inAdsMinor: 0, metaUsedInAdsMinor: null, metaCheckedAt: null, beingReturnedMinor: 0, spentMinor: 0, availableMinor: 0 },
  reserved: [], inAds: [], chains: [], lyd: { balanceMinor: 0 },
  pendingPayments: mine().filter(row => row.data.status === 'pending')
    .map(row => ({ reference: row.data.reference, amountMinor: row.data.amountMinor, currency: row.data.currency, createdAt: row.data.createdAt, dueAt: null }))
});

// POST /api/wallet/payment-requests as wallet_payments.create_payment_request answers it.
function serverCreate(body) {
  if (server.refuseNextCreate) {
    const detail = server.refuseNextCreate;
    server.refuseNextCreate = '';
    return answer(429, { detail });  // no Retry-After header, as the server sends both caps
  }
  const owner = String(state.currentUser.id);
  let row = server.rows.find(item => item.data.idempotencyKey === body.idempotencyKey);
  if (row) {
    const same = row.data.userId === owner && row.data.amountMinor === body.amountMinor && row.data.currency === body.currency && row.data.method === body.method;
    if (!same) return answer(409, { detail: 'Idempotency key was already used for another operation' });
  } else {
    server.seq += 1;
    const usd = body.currency === 'USD';
    row = { id: `wpr_${server.seq}`, type: 'walletPaymentRequests', data: {
      recordType: 'walletPaymentRequest', userId: owner, amountMinor: body.amountMinor, currency: body.currency, method: body.method,
      reference: `PAY-T${String(server.seq).padStart(7, '0')}`, status: 'pending', idempotencyKey: body.idempotencyKey,
      createdAt: '2026-12-10T10:00:00Z', amountMinorLYD: usd ? Math.ceil(body.amountMinor * 69 / 10) : body.amountMinor, ...(usd ? { lydRate: 6.9 } : {})
    } };
    server.rows.push(row);
  }
  if (server.loseNextCreate) {
    // Committed, but the answer never arrives: the packaged app's write timeout (09-api-auth.js), never re-sent.
    server.loseNextCreate = false;
    throw Object.assign(new Error('The request timed out.'), { name: 'AbortError', noRetry: true });
  }
  return answer(200, clone(row));
}

sandbox.apiFetch = async (url, options = {}) => {
  const method = String(options.method || 'GET').toUpperCase();
  server.calls.push({ method, url, body: options.body === undefined ? undefined : clone(options.body) });
  if (method === 'GET' && url === METHODS_URL) {
    if (server.failMethods > 0) {
      server.failMethods -= 1;
      return answer(502, { detail: 'Bad gateway' });
    }
    return answer(200, { methods: clone(METHODS), rate: { usdToLyd: 6.9, date: '2026-12-10' } });
  }
  if (method === 'GET' && url === LIST_URL) {
    // A held read is handled by the server when the test lets it through: it lists the rows of that moment.
    if (server.holdList) return new Promise(resolve => server.held.push(() => resolve(answer(200, { requests: clone(mine()) }))));
    return answer(200, { requests: clone(mine()) });
  }
  if (method === 'GET' && url === '/api/studio/wallet/summary') return answer(200, summary());
  if (method === 'POST' && url === LIST_URL) return serverCreate(options.body);
  const cancel = method === 'POST' && /^\/api\/wallet\/payment-requests\/([^/]+)\/cancel$/.exec(url);
  if (cancel) {
    // A Cancel on a slow connection: the server answers when the test lets it through (pending -> canceled).
    return new Promise(resolve => server.cancels.push(() => {
      const row = server.rows.find(item => item.id === decodeURIComponent(cancel[1]));
      row.data.status = 'canceled';
      resolve(answer(200, clone(row)));
    }));
  }
  return new Promise(() => {});  // nothing else answers here (the studio's /me)
};

// ---------------------------------------------------------------- helpers
const settle = async () => { for (let i = 0; i < 20; i += 1) await new Promise(resolve => setImmediate(resolve)); };
const posts = () => server.calls.filter(call => call.method === 'POST' && call.url === LIST_URL);
const readsOf = url => server.calls.filter(call => call.method === 'GET' && call.url === url).length;
const plain = html => String(html).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
const between = (page, testid, end) => {
  const at = page.indexOf(`data-testid="${testid}"`);
  return at < 0 ? '' : page.slice(at, end ? page.indexOf(end, at) : undefined);
};
const walletPage = () => String(run("renderStudioWalletScreen({ tab: 'wallet', id: '' })"));

// A new session for each check: nothing kept from the one before (the studio's one copy of the summary too).
async function fresh() {
  Object.assign(server, { rows: [], calls: [], loseNextCreate: false, refuseNextCreate: '', failMethods: 0, holdList: false, held: [], cancels: [] });
  run(`studioDataReset('');
    _studioWallet.generation++;
    Object.assign(_studioWallet, { requests: null, requestsAt: 0, listLoading: null, listAgain: false, methods: null, rate: 0,
      methodsFailed: false, methodsLoading: null, add: null, idem: { fingerprint: '', key: '' } });
    _studioWallet.busy.clear(); 0`);
  state.language = 'en';
  await settle();
}

// v2 Add money for dollars, from Add money to the Create button.
async function addMoney(minor, methodId) {
  run(`studioWalletFinishAdd(); studioWalletOpenAdd('ads', ${minor}); studioWalletPickMethod(${JSON.stringify(methodId)}); 0`);
  await run('studioWalletCreate()');
  await settle();
  return run('_studioWallet.add');
}

// The customer opens the wallet: its first draw asks the server, the next one shows the answers.
async function openWallet() {
  run('studioWalletFinishAdd(); 0');
  walletPage();
  await settle();
  return walletPage();
}

let failed = 0;
async function check(name, fn) {
  try { await fn(); console.log(`ok   ${name}`); }
  catch (error) { failed++; console.log(`FAIL ${name}\n     ${error && error.message ? error.message : error}`); }
}

(async () => {
  await check('#79 a request the wallet showed after a lost answer (maybe paid) is never "created" again: the next Add money for the same $25 via Adfali makes a new request', async () => {
    await fresh();
    await run('studioWalletLoadMethods()');
    await settle();
    // Add money -> My ads -> $25 -> Adfali -> Create: the server commits PAY-A, the answer is lost.
    server.loseNextCreate = true;
    const lost = await addMoney(2500, 'adfali');
    const lostKey = posts().slice(-1)[0].body.idempotencyKey;
    const paid = server.rows.find(row => row.data.idempotencyKey === lostKey);
    assert.ok(paid && paid.data.status === 'pending', 'the lost create committed a request');
    assert.ok(!lost.created && /connection dropped/.test(lost.error), `a lost answer is an error on the flow: ${JSON.stringify(lost.error)}`);
    assert.equal(run('_studioWallet.idem.key'), lostKey, 'the key is kept after the lost answer (a retry replays it)');
    // "Refresh to see the latest state": the wallet lists PAY-A with how to pay it, and the customer pays it.
    const wallet = plain(await openWallet());
    const howToPayA = `Pay 172.50 LYD via Adfali and keep the code ${paid.data.reference} in the payment note.`;
    assert.ok(wallet.includes(howToPayA), `the wallet shows the waiting request with how to pay it: ${wallet.slice(wallet.indexOf('Payment requests'), wallet.indexOf('Payment requests') + 300)}`);
    // Later the customer adds another $25 via Adfali (staff have not confirmed PAY-A yet).
    const before = posts().length;
    const flow = await addMoney(2500, 'adfali');
    const sent = posts().slice(before);
    const page = plain(run('renderStudioWalletAdd()'));
    assert.ok(sent.length === 1 && sent[0].body.idempotencyKey !== lostKey && /^studiopay_\d+_[0-9a-f]{12}$/.test(sent[0].body.idempotencyKey),
      `one create with a key of its own, never a replay of PAY-A: ${JSON.stringify(sent.map(call => call.body.idempotencyKey))} (kept ${lostKey})`);
    assert.ok(flow.created && flow.created.reference !== paid.data.reference && flow.created.status === 'pending',
      `"Payment request created" shows ${flow.created && flow.created.reference}; PAY-A is ${paid.data.reference}`);
    assert.deepEqual(pendingRows().map(row => row.data.reference), [paid.data.reference, flow.created.reference], 'a second request waits beside PAY-A');
    assert.ok(page.includes('Payment request created') && !page.includes(paid.data.reference)
      && page.includes(`Pay 172.50 LYD via Adfali and keep the code ${flow.created.reference} in the payment note.`),
      `the result screen names only the new code: ${page.slice(0, 400)}`);
    assert.equal(run('_studioWallet.idem.key'), '', 'no key is kept once the server answered with the new request');
  });

  await check('#79 a retry right after the lost answer still replays the same request, also when a list read that went out before the create comes back with it', async () => {
    await fresh();
    await run('studioWalletLoadMethods()');
    await settle();
    // The wallet's draw: the summary answers, the request list is slow (still on its way when Create is pressed).
    server.holdList = true;
    run('studioWalletLoad(); 0');
    await settle();
    assert.equal(server.held.length, 1, 'the list read is on its way');
    server.holdList = false;
    server.loseNextCreate = true;
    await addMoney(2500, 'adfali');
    const lostKey = posts().slice(-1)[0].body.idempotencyKey;
    const made = server.rows.find(row => row.data.idempotencyKey === lostKey);
    // The server handles the slow read after the create committed: the request is in it. The customer, still
    // on the confirm screen with "The connection dropped", has not seen it.
    server.held.shift()();
    await settle();
    assert.ok(run('_studioWallet.requests').some(row => row.reference === made.data.reference), 'the slow read listed the request');
    assert.equal(run('_studioWallet.idem.key'), lostKey, 'a list read alone (this one went out before the create) never spends the key');
    const before = posts().length;
    await run('studioWalletCreate()');  // Create again, on the same confirm screen
    await settle();
    const sent = posts().slice(before);
    const flow = run('_studioWallet.add');
    assert.ok(sent.length === 1 && sent[0].body.idempotencyKey === lostKey, `one replay with the kept key: ${JSON.stringify(sent.map(call => call.body.idempotencyKey))}`);
    assert.ok(flow.created && flow.created.reference === made.data.reference && flow.created.status === 'pending', 'the waiting request is the result');
    assert.equal(pendingRows().length, 1, 'no second request');
  });

  await check('#79 a list read the customer never sees spends nothing: a Cancel that ends while they are still on the confirm screen after a lost answer reads the list, and Create again replays the same request', async () => {
    await fresh();
    await run('studioWalletLoadMethods()');
    await settle();
    // An older $10 request waits on the wallet; the customer cancels it on a slow connection.
    server.rows.push({ id: 'wpr_old', type: 'walletPaymentRequests', data: {
      recordType: 'walletPaymentRequest', userId: 'cust1', amountMinor: 1000, currency: 'USD', method: 'adfali', reference: 'PAY-OLDR0001',
      status: 'pending', idempotencyKey: 'studiopay_1764000000000_cccccccccccc', createdAt: '2026-12-09T10:00:00Z', amountMinorLYD: 6900, lydRate: 6.9 } });
    assert.ok((await openWallet()).includes('data-reference="PAY-OLDR0001"'), 'the older request is on the wallet');
    run("studioWalletCancel('wpr_old'); 0");
    await settle();
    assert.equal(server.cancels.length, 1, 'the Cancel is on its way');
    // Meanwhile Add money -> $25 -> Adfali -> Create: the server commits the request, the answer is lost.
    server.loseNextCreate = true;
    const lost = await addMoney(2500, 'adfali');
    const lostKey = posts().slice(-1)[0].body.idempotencyKey;
    const made = server.rows.find(row => row.data.idempotencyKey === lostKey);
    assert.ok(made && !lost.created && /connection dropped/.test(lost.error), `a lost answer is an error on the flow: ${JSON.stringify(lost.error)}`);
    // The Cancel's answer arrives: the wallet reads its list again (the new request is in it) while the
    // customer is still on the confirm screen with "The connection dropped".
    const listReads = readsOf(LIST_URL);
    server.cancels.shift()();
    await settle();
    assert.ok(readsOf(LIST_URL) > listReads && run('_studioWallet.requests').some(row => row.reference === made.data.reference), 'the list read after the Cancel listed the request');
    assert.equal(run('_studioWallet.idem.key'), lostKey, 'a list read alone never spends the key');
    // Create again on the same confirm screen: the same request, never a second PAY- code.
    const before = posts().length;
    await run('studioWalletCreate()');
    await settle();
    const sent = posts().slice(before);
    const flow = run('_studioWallet.add');
    assert.ok(sent.length === 1 && sent[0].body.idempotencyKey === lostKey, `one replay with the kept key: ${JSON.stringify(sent.map(call => call.body.idempotencyKey))} (kept ${lostKey})`);
    assert.ok(flow.created && flow.created.reference === made.data.reference, `the result is the request the lost answer made: ${flow.created && flow.created.reference}`);
    assert.deepEqual(pendingRows().map(row => row.data.reference), [made.data.reference], 'no second request (the older one is cancelled)');
  });

  await check('#80 a failed payment-methods read: the waiting payments say so with Try again (redraws still read nothing); Try again brings back how to pay and the receipt button', async () => {
    await fresh();
    // A bank-transfer request made in an earlier session: $50, 345.00 LYD, the receipt still to attach.
    server.rows.push({ id: 'wpr_bank', type: 'walletPaymentRequests', data: {
      recordType: 'walletPaymentRequest', userId: 'cust1', amountMinor: 5000, currency: 'USD', method: 'bank_transfer', reference: 'PAY-BANK0001',
      status: 'pending', idempotencyKey: 'studiopay_1764000000000_aaaaaaaaaaaa', createdAt: '2026-12-09T10:00:00Z', amountMinorLYD: 34500, lydRate: 6.9 } });
    // The first wallet draw of the session: the summary and the list answer, the methods read fails once (a 502).
    server.failMethods = 1;
    await openWallet();
    assert.equal(readsOf(METHODS_URL), 1, 'the methods were asked once');
    assert.equal(run('_studioWallet.methodsFailed'), true, 'and the read failed');
    // The server is healthy again; later draws never ask on their own (no loop on a failing read).
    for (let i = 0; i < 3; i += 1) { walletPage(); await settle(); }
    assert.equal(readsOf(METHODS_URL), 1, `redraws read the methods: ${readsOf(METHODS_URL)} reads`);
    const page = walletPage();
    const section = between(page, 'studio-wallet-pending', '</section>');
    assert.ok(section.includes('data-reference="PAY-BANK0001"') && !section.includes('data-testid="studio-wallet-receipt"'),
      'the waiting card is there, without its receipt button while the methods are unknown');
    const problem = between(section, 'studio-wallet-methods-problem', '</button>');
    assert.ok(problem && plain(problem).includes('The payment methods could not be read, so the steps to pay and the receipt button may be missing below.'),
      `the waiting payments say the methods could not be read: ${plain(section).slice(0, 300)}`);
    assert.ok(/role="alert" data-testid="studio-wallet-methods-problem"/.test(section)
      && /<button type="button"[^>]*data-testid="studio-wallet-methods-retry" onclick="studioWalletRetryMethods\(\)"/.test(problem) && plain(problem).includes('Try again'),
      `with Try again: ${problem}`);
    state.language = 'ar';
    const arSection = plain(between(walletPage(), 'studio-wallet-pending', '</section>'));
    state.language = 'en';
    assert.ok(arSection.includes('تعذّرت قراءة طرق الدفع، لذلك قد تنقص أدناه خطوات الدفع وزر إرفاق الإيصال.') && arSection.includes('أعد المحاولة'), `in Arabic too: ${arSection.slice(0, 300)}`);
    // The iPhone app never shows how to pay (adsStudioBuyingHidden, 15c): nothing is missing there, no notice.
    const buying = sandbox.adsStudioBuyingHidden;
    sandbox.adsStudioBuyingHidden = () => true;
    const iphone = walletPage();
    sandbox.adsStudioBuyingHidden = buying;
    assert.ok(iphone.includes('data-reference="PAY-BANK0001"') && !iphone.includes('studio-wallet-methods-problem'), 'no notice in the iPhone app');
    // Try again: the methods are read, the card gets the method's instructions and the receipt button back.
    run('studioWalletRetryMethods(); 0');
    await settle();
    assert.equal(readsOf(METHODS_URL), 2, 'Try again asked for the methods');
    const after = between(walletPage(), 'studio-wallet-pending', '</section>');
    assert.ok(!after.includes('studio-wallet-methods-problem'), 'the notice is gone');
    assert.ok(after.includes('data-testid="studio-wallet-receipt"') && after.includes("studioWalletAttachReceipt('wpr_bank', this)"), 'the receipt button is back');
    assert.ok(plain(after).includes('Transfer 345.00 LYD, write PAY-BANK0001 in the transfer note, then attach the receipt photo here.') && plain(after).includes('Bank transfer'),
      `the method's own instructions and name: ${plain(after).slice(0, 400)}`);
  });

  await check('#80 the notice shows only for a waiting payment the failure left without its method (none after a good read, none without a waiting payment)', async () => {
    await fresh();
    server.failMethods = 1;
    const empty = await openWallet();
    assert.equal(run('_studioWallet.methodsFailed'), true, 'the methods read failed');
    assert.ok(!empty.includes('studio-wallet-methods-problem'), 'no waiting payment: no notice');
    await fresh();
    server.rows.push({ id: 'wpr_adf', type: 'walletPaymentRequests', data: {
      recordType: 'walletPaymentRequest', userId: 'cust1', amountMinor: 2500, currency: 'USD', method: 'adfali', reference: 'PAY-ADFA0001',
      status: 'pending', idempotencyKey: 'studiopay_1764000000000_bbbbbbbbbbbb', createdAt: '2026-12-09T10:00:00Z', amountMinorLYD: 17250, lydRate: 6.9 } });
    const good = await openWallet();
    assert.ok(good.includes('data-reference="PAY-ADFA0001"') && !good.includes('studio-wallet-methods-problem') && plain(good).includes('Pay 172.50 LYD via Adfali and keep the code PAY-ADFA0001 in the payment note.'),
      'a good read: the card as before, no notice');
  });

  await check('#81 the daily cap on payment requests (429, no payload, no Retry-After) says try again tomorrow or ask the team, never "wait a minute"; the per-minute 429 keeps "wait a minute"', async () => {
    await fresh();
    await run('studioWalletLoadMethods()');
    await settle();
    const seen = {};
    for (const language of ['en', 'ar']) {
      state.language = language;
      server.refuseNextCreate = DAILY_CAP;
      const flow = await addMoney(2500, 'adfali');
      seen[language] = { error: String(flow.error), page: plain(run('renderStudioWalletAdd()')) };
    }
    state.language = 'en';
    assert.equal(seen.en.error, 'You made too many payment requests today. Try again tomorrow, or ask the Albayan team.');
    assert.equal(seen.ar.error, 'أنشأت طلبات دفع كثيرة اليوم. أعد المحاولة غداً، أو اسأل فريق البيان.');
    assert.ok(seen.en.page.includes(seen.en.error) && !/wait a minute/i.test(seen.en.page), `the confirm screen shows it: ${seen.en.page.slice(-400)}`);
    assert.ok(seen.ar.page.includes(seen.ar.error) && !seen.ar.page.includes('انتظر دقيقة'), 'and in Arabic');
    // The per-minute limit (the same 429 without a payload) is over in a minute: its words stay.
    server.refuseNextCreate = MINUTE_CAP;
    const minute = await addMoney(2500, 'adfali');
    assert.equal(minute.error, 'Too many requests. Please wait a minute and try again.');
    assert.equal(server.rows.length, 0, 'the server made no request');
  });

  if (failed) { console.log(`\n${failed} check(s) failed`); process.exit(1); }
  console.log('\nall checks passed');
})().catch(error => {
  console.log(`FAIL the test itself stopped: ${error && error.stack ? error.stack : error}`);
  process.exit(1);
});
