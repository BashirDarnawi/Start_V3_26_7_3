#!/usr/bin/env node
/**
 * Bug hunt round 5, cross-file review (r5x): src/systems/ads_studio/15c-ads-studio.js, the classic Ads Studio wallet.
 *
 * #18 The classic charge form keeps its idempotency key after a lost reply, so a retry replays the same request
 *     instead of making a second one. The list read right after the failure draws the request that reply made as a
 *     card under the form, with how to pay it, and the customer may pay it. The next charge for the same amount and
 *     method sent the kept key again, the server replayed that request (still waiting for staff), and the screen said
 *     "Charge request created" with its pay sentence: the customer was told to pay the same code a second time, and
 *     no second request existed. Round 5 fixed the same gap in the v2 wallet (15m #79) by spending the key once the
 *     wallet shows the request. Here the list sits under the form, so that would turn the natural "try again" into a
 *     duplicate request. Instead the key is marked when the list shows its request (_adsStudioChargeIdem.listed), and
 *     a replay of that request, still waiting, says it is already waiting (pay it only once) instead of "created".
 *     The mark lives on the key, so a Refresh whose list read fails does not lose it. A retry before the list showed
 *     the request (or while that list read was still on its way) is still "created": it is the first time the
 *     customer sees the code. A cancelled replay still makes a new request.
 *
 * Drives the REAL src/ functions: the base files from scripts/helpers/load-browser-source.js, then the lazy studio.js
 * files in manifest order (never the generated bundles). The network is faked one level below apiJson (apiFetch),
 * so the real apiJson and withRetry (09-api-auth.js) build every answer and every error. The fake server keeps the
 * payment-request routes' own rules (server/wallet_payments.py): a known idempotency key gives back the request it
 * made, whatever became of it; the owner's list rows carry data.idempotencyKey.
 *
 * Run: node scripts/bughunt/r5x-15c_ads_studio.test.js
 */
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const loadBrowserSource = require('../helpers/load-browser-source.js');
const { scanSource } = require('../list-texts.js');

const ROOT = path.resolve(__dirname, '..', '..');
const STUDIO_FILE = path.join(ROOT, 'src', 'systems', 'ads_studio', '15c-ads-studio.js');
const { sandbox, state, run } = loadBrowserSource();
sandbox.AbortController = AbortController;
sandbox.DOMException = DOMException;
const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'src', 'manifest.json'), 'utf8'));
for (const file of manifest.lazy['studio.js']) {
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'src', file), 'utf8'), sandbox, { filename: `src/${file}` });
}
// The browser's textContent -> innerHTML escaping (the fake document has no innerHTML).
run('Security').escapeHtml = value => (value === null || value === undefined ? '' : String(value)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;'));
// Real Security.generateSecureId, with random bytes that differ on every call (the helper's fake crypto fills
// every byte with 1, so two keys made in the same millisecond would be equal).
let randomSeq = 0;
sandbox.crypto.getRandomValues = array => {
  randomSeq += 1;
  for (let i = 0; i < array.length; i += 1) array[i] = (randomSeq * 37 + i * 11) & 255;
  return array;
};
sandbox.console.warn = () => {};  // apiJson logs every refused call
sandbox.isServerModeEnabled = () => true;
const notes = [];
sandbox.showNotification = (title, message, type) => { notes.push({ title: String(title || ''), message: String(message || ''), type }); };
state.currentUser = { id: 'cust1', name: 'Customer One', role: 'Employee', permissions: { adCampaignRequests: ['viewOwn', 'add', 'editOwn', 'submitOwn'] } };
state.users = [state.currentUser];
state.currentView = 'ads-studio';
state.serverMode = true;
state.language = 'en';

// The charge form (renderAdsStudioWallet): the amount box, the currency select and the picked method.
const boxes = { 'ads-studio-charge-amount': { value: '' }, 'ads-studio-charge-currency': { value: 'USD' } };
let pickedMethod = 'adfali';
sandbox.document.getElementById = id => boxes[id] || null;
sandbox.document.querySelector = selector => (String(selector).includes('ads-studio-charge-method') ? { value: pickedMethod } : null);

// ---------------------------------------------------------------- a fake server below apiJson
const clone = value => JSON.parse(JSON.stringify(value));
const METHODS_URL = '/api/wallet/payment-requests/methods';
const LIST_URL = '/api/wallet/payment-requests';
const METHODS = [
  { id: 'adfali', name: { en: 'Adfali', ar: 'ادفع لي' }, desc: { en: 'Pay from your phone balance', ar: 'ادفع من رصيد هاتفك' }, requiresReceiptPhoto: false,
    instructions: { en: 'Pay {amountLYD} LYD via Adfali and keep the code {reference} in the payment note.', ar: 'ادفع {amountLYD} د.ل عبر ادفع لي واذكر الرمز {reference} في ملاحظة الدفع.' } }
];
const server = { rows: [], seq: 0, calls: [], loseNextCreate: false, failList: 0, holdList: false, heldLists: [], holdCreate: false, heldCreates: [] };

// What apiFetch resolves with: apiJson reads status, ok, headers.get and text().
const answer = (status, body) => ({
  status, ok: status >= 200 && status < 300, statusText: '',
  headers: { get: () => null },
  text: async () => JSON.stringify(body)
});
const mine = () => server.rows.filter(row => row.data.userId === state.currentUser.id);
const pendingRows = () => server.rows.filter(row => row.data.status === 'pending');

// POST /api/wallet/payment-requests as wallet_payments.create_payment_request answers it: a known key gives back the
// request it made, whatever its status ("a replay may find it confirmed by now").
function serverCreate(body) {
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
      createdAt: `2026-12-11T10:00:0${server.seq % 10}Z`, amountMinorLYD: usd ? Math.ceil(body.amountMinor * 69 / 10) : body.amountMinor, ...(usd ? { lydRate: 6.9 } : {})
    } };
    server.rows.push(row);
  }
  if (server.loseNextCreate) {
    // Committed, but the answer never arrives: the packaged app's write timeout (09-api-auth.js), never re-sent.
    server.loseNextCreate = false;
    throw Object.assign(new Error('The request timed out.'), { name: 'AbortError', noRetry: true });
  }
  const reply = answer(200, clone(row));
  if (server.holdCreate) return new Promise(resolve => server.heldCreates.push(() => resolve(reply)));
  return reply;
}

sandbox.apiFetch = async (url, options = {}) => {
  const method = String(options.method || 'GET').toUpperCase();
  server.calls.push({ method, url, body: options.body === undefined ? undefined : clone(options.body) });
  if (method === 'GET' && url === METHODS_URL) return answer(200, { methods: clone(METHODS), rate: { usdToLyd: 6.9, date: '2026-12-11' } });
  if (method === 'GET' && url === LIST_URL) {
    if (server.failList > 0) {
      server.failList -= 1;
      return answer(502, { detail: 'Bad gateway' });
    }
    // A held read is handled by the server when the test lets it through: it lists the rows of that moment.
    if (server.holdList) return new Promise(resolve => server.heldLists.push(() => resolve(answer(200, { requests: clone(mine()) }))));
    return answer(200, { requests: clone(mine()) });
  }
  if (method === 'POST' && url === LIST_URL) return serverCreate(options.body);
  const cancel = method === 'POST' && /^\/api\/wallet\/payment-requests\/([^/]+)\/cancel$/.exec(url);
  if (cancel) {
    const row = server.rows.find(item => item.id === decodeURIComponent(cancel[1]));
    row.data.status = 'canceled';
    return answer(200, clone(row));
  }
  return new Promise(() => {});  // nothing else answers here
};

// ---------------------------------------------------------------- helpers
const settle = async () => { for (let i = 0; i < 20; i += 1) await new Promise(resolve => setImmediate(resolve)); };
const posts = () => server.calls.filter(call => call.method === 'POST' && call.url === LIST_URL);
const plain = html => String(html).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
const said = () => notes.map(note => `${note.type} | ${note.title}: ${note.message}`).join(' || ');
const howToPay = ref => `Pay 276.00 LYD via Adfali and keep the code ${ref} in the payment note.`;  // $40 at 6.9, rounded up
const waitingText = ref => `${ref} is already in My charge requests: pay it only once. To add more money, create a new request.`;

// A new session for each check: the wallet card's first draw reads the methods and the customer's requests.
async function fresh() {
  Object.assign(server, { rows: [], calls: [], loseNextCreate: false, failList: 0, holdList: false, heldLists: [], holdCreate: false, heldCreates: [] });
  run("resetAdsStudioWalletCache(); _adsStudioChargeIdem = { fingerprint: '', key: '' }; _adsStudioChargeBusy = false; _adsStudioWalletBusy = false; 0");
  state.language = 'en';
  pickedMethod = 'adfali';
  await run('refreshAdsStudioWallet()');
  await settle();
  notes.length = 0;
}

// "Create charge request" with this amount (dollars, Adfali).
async function charge(amount) {
  boxes['ads-studio-charge-amount'].value = amount;
  boxes['ads-studio-charge-currency'].value = 'USD';
  await run('adsStudioCreateWalletCharge()');
  await settle();
}

// $40 via Adfali whose reply is lost; the list read right after it draws the request under the form.
async function lostThenListed() {
  await fresh();
  server.loseNextCreate = true;
  await charge('40');
  const lostKey = posts().slice(-1)[0].body.idempotencyKey;
  const made = server.rows.find(row => row.data.idempotencyKey === lostKey);
  assert.ok(made && made.data.status === 'pending', 'the lost create committed a request');
  assert.ok(notes.some(note => note.type === 'error' && note.title === 'Could not create the charge'), `the lost reply is an error: ${said()}`);
  assert.equal(run('_adsStudioChargeIdem.key'), lostKey, 'the key is kept after the lost reply (a retry replays it)');
  const card = plain(run('renderAdsStudioWallet()'));
  assert.ok(card.includes(made.data.reference) && card.includes(howToPay(made.data.reference)),
    `the card under the form shows the request with how to pay it: ${card.slice(card.indexOf('My charge requests'), card.indexOf('My charge requests') + 400)}`);
  notes.length = 0;
  return { made, lostKey };
}

let failed = 0;
async function check(name, fn) {
  try { await fn(); console.log(`ok   ${name}`); }
  catch (error) { failed += 1; console.log(`FAIL ${name}\n     ${String(error && error.message || error).split('\n').join('\n     ')}`); }
}

(async () => {
  await check('#18 a request the list showed after a lost reply (maybe paid) is never "created" again: the same $40 via Adfali says it is already waiting, pay it only once', async () => {
    const { made, lostKey } = await lostThenListed();
    // The customer pays PAY-A from the card, then adds another $40 via Adfali before staff confirm it.
    const before = posts().length;
    await charge('40');
    const sent = posts().slice(before);
    assert.ok(sent.length === 1 && sent[0].body.idempotencyKey === lostKey, `one send with the kept key, a replay: ${JSON.stringify(sent.map(call => call.body.idempotencyKey))}`);
    assert.deepEqual(pendingRows().map(row => row.data.reference), [made.data.reference], 'still one request, no duplicate');
    assert.ok(!said().includes('Charge request created') && !said().includes('Pay 276.00 LYD'), `never "created", never told how to pay it again: ${said()}`);
    assert.ok(notes.length === 1 && notes[0].type === 'warning' && notes[0].title === 'Request already waiting' && notes[0].message === waitingText(made.data.reference),
      `it says the request is already waiting: ${said()}`);
    assert.equal(run('_adsStudioChargeIdem.key'), '', 'the key is spent, as after any answer');
    assert.equal(run('adsStudioChargeDraft().amount'), '', 'a redraw does not offer the same amount again');
  });

  await check('#18 the same message in Arabic, without "USD"', async () => {
    const { made } = await lostThenListed();
    state.language = 'ar';
    await charge('40');
    state.language = 'en';
    const expected = `الطلب ${made.data.reference} موجود بالفعل في «طلبات الشحن الخاصة بي»: ادفعه مرة واحدة فقط. لإضافة رصيد آخر أنشئ طلباً جديداً.`;
    // "Pending" (قيد الانتظار), as the English: never "waiting for payment" to a customer who may have paid.
    assert.ok(notes.length === 1 && notes[0].type === 'warning' && notes[0].title === 'الطلب قيد الانتظار بالفعل' && notes[0].message === expected,
      `the Arabic says it is already waiting: ${said()}`);
    assert.ok(!/USD/.test(notes[0].title + notes[0].message) && !said().includes('تم إنشاء طلب الشحن'), `never "created", never USD: ${said()}`);
  });

  await check('#18 the mark stays on the key: after Refresh, whose list read fails, the same charge still says it is already waiting', async () => {
    const { made, lostKey } = await lostThenListed();
    // Refresh (resetAdsStudioWalletCache + refreshAdsStudioWallet): the methods come back, the list read fails.
    server.failList = 1;
    run('resetAdsStudioWalletCache(); refreshAdsStudioWallet(); 0');
    await settle();
    assert.ok(Array.isArray(run('_adsStudioWalletMine')) && run('_adsStudioWalletMine').length === 0 && run('_adsStudioPayMethods').length === 1,
      'the list is empty after the failed read, the methods are back');
    assert.equal(run('_adsStudioChargeIdem.key'), lostKey, 'the key is still kept');
    await charge('40');
    assert.deepEqual(pendingRows().map(row => row.data.reference), [made.data.reference], 'still one request');
    assert.ok(notes.length === 1 && notes[0].title === 'Request already waiting' && notes[0].message === waitingText(made.data.reference),
      `already waiting, not "created" with how to pay it again: ${said()}`);
  });

  await check('#18 (must keep) after "already waiting" the next request for the same amount and method is a new one, "created" with its own code', async () => {
    const { made } = await lostThenListed();
    await charge('40');
    assert.equal(pendingRows().length, 1, 'the replay made nothing');
    notes.length = 0;
    await charge('40');  // the customer types $40 again
    const fresh = pendingRows().filter(row => row.id !== made.id);
    assert.equal(fresh.length, 1, `one new request: ${JSON.stringify(pendingRows().map(row => row.data.reference))}`);
    assert.ok(notes.length === 1 && notes[0].type === 'success' && notes[0].title === 'Charge request created' && notes[0].message === howToPay(fresh[0].data.reference),
      `"created" with the new code's how to pay: ${said()}`);
  });

  await check('#18 (must keep) a different amount after the list showed the request is a new request, "created": the mark belongs to the old key', async () => {
    const { made } = await lostThenListed();
    await charge('50');
    const fresh = pendingRows().filter(row => row.id !== made.id);
    assert.ok(fresh.length === 1 && fresh[0].data.amountMinor === 5000, `one new $50 request: ${JSON.stringify(pendingRows().map(row => row.data.reference))}`);
    assert.ok(notes.length === 1 && notes[0].type === 'success' && notes[0].title === 'Charge request created'
      && notes[0].message === `Pay 345.00 LYD via Adfali and keep the code ${fresh[0].data.reference} in the payment note.`,  // $50 at 6.9
      `"created" with the new code's how to pay: ${said()}`);
  });

  await check('#18 (must keep) a retry before the list showed the request (its read failed) replays it as "created", with how to pay it', async () => {
    await fresh();
    server.loseNextCreate = true;
    server.failList = 1;  // the list read right after the lost reply fails: the customer never saw the code
    await charge('40');
    const lostKey = posts().slice(-1)[0].body.idempotencyKey;
    const made = server.rows.find(row => row.data.idempotencyKey === lostKey);
    assert.ok(!run('_adsStudioWalletMine').some(row => row.id === made.id), 'the list does not show it');
    notes.length = 0;
    await charge('40');
    assert.ok(posts().slice(-1)[0].body.idempotencyKey === lostKey && pendingRows().length === 1, 'a replay, no second request');
    assert.ok(notes.length === 1 && notes[0].type === 'success' && notes[0].title === 'Charge request created' && notes[0].message === howToPay(made.data.reference),
      `the first time the customer sees the code: "created" with how to pay it: ${said()}`);
  });

  await check('#18 (must keep) a list read still on its way when Create is pressed again does not count: the replay is "created", with how to pay it', async () => {
    await fresh();
    server.loseNextCreate = true;
    server.holdList = true;  // the list read after the lost reply is slow
    await charge('40');
    assert.equal(server.heldLists.length, 1, 'the list read is on its way');
    const lostKey = posts().slice(-1)[0].body.idempotencyKey;
    const made = server.rows.find(row => row.data.idempotencyKey === lostKey);
    server.holdList = false;
    server.holdCreate = true;
    notes.length = 0;
    boxes['ads-studio-charge-amount'].value = '40';
    const pressing = run('adsStudioCreateWalletCharge()');  // Create again, before the list shows anything
    await settle();
    assert.equal(server.heldCreates.length, 1, 'the replay is on its way');
    server.heldLists.shift()();  // the list arrives while the replay is on its way and shows the request
    await settle();
    assert.ok(run('_adsStudioWalletMine').some(row => row.id === made.id), 'the list now shows the request');
    server.heldCreates.shift()();
    await pressing;
    await settle();
    assert.ok(pendingRows().length === 1, 'no second request');
    assert.ok(notes.length === 1 && notes[0].title === 'Charge request created' && notes[0].message === howToPay(made.data.reference),
      `Create was pressed before the list showed the code: "created" with how to pay it: ${said()}`);
  });

  await check('#18 (must keep) a listed request the customer cancelled is not "already waiting": the same charge makes a new request', async () => {
    const { made } = await lostThenListed();
    await run(`adsStudioDecideWalletCharge(${JSON.stringify(made.id)}, 'cancel')`);  // Cancel request, on its card
    await settle();
    assert.equal(made.data.status, 'canceled', 'the request is cancelled');
    notes.length = 0;
    await charge('40');
    const fresh = pendingRows();
    assert.ok(fresh.length === 1 && fresh[0].id !== made.id, `one new request: ${JSON.stringify(fresh.map(row => row.data.reference))}`);
    assert.ok(notes.length === 1 && notes[0].title === 'Charge request created' && notes[0].message === howToPay(fresh[0].data.reference) && !said().includes(made.data.reference),
      `"created" with the new code only: ${said()}`);
  });

  await check('#18 the two new texts are EN/AR pairs that scripts/list-texts.js recognises; the Arabic never says USD', async () => {
    const found = scanSource(fs.readFileSync(STUDIO_FILE, 'utf8'), 'src/systems/ads_studio/15c-ads-studio.js');
    const pairs = found.pairs.map(pair => `${pair.en} => ${pair.ar}`);
    for (const [en, ar] of [
      ['Request already waiting', 'الطلب قيد الانتظار بالفعل'],
      ['${ref} is already in My charge requests: pay it only once. To add more money, create a new request.',
        'الطلب ${ref} موجود بالفعل في «طلبات الشحن الخاصة بي»: ادفعه مرة واحدة فقط. لإضافة رصيد آخر أنشئ طلباً جديداً.']
    ]) {
      assert.ok(pairs.includes(`${en} => ${ar}`), `list-texts pairs "${en}"`);
      assert.ok(!/USD/.test(ar), 'no USD in the Arabic');
    }
    assert.ok(!found.alone.some(item => /قيد الانتظار بالفعل|موجود بالفعل في «طلبات الشحن/.test(item.ar)), 'no new Arabic text on its own');
  });

  if (failed) {
    console.log(`\n${failed} check(s) failed`);
    process.exitCode = 1;
  } else {
    console.log('\nall checks passed');
  }
})();
