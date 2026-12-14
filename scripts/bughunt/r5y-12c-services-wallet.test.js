#!/usr/bin/env node
/**
 * Bug hunt round 5 follow-up (r5y): src/12c-services-wallet.js, the admin-only Charge wallet page.
 *
 * chargeWalletCreateRequest keeps its idempotency key after a lost answer, so a retry replays the same request
 * instead of making a second one. The page draws no list of requests, but the Ads Studio wallets do (the classic
 * "My charge requests" and the v2 "Payment requests"), each with how to pay it, and the admin may pay it there.
 * Coming back to Charge wallet for the same amount, currency and method sent the kept key again, the server replayed
 * that request (still waiting for confirmation), and the page said "Request created" with how to pay the same PAY-
 * code: the admin was told to pay it a second time, and no new request existed. Round 5 closed the same gap in the
 * v2 wallet (15m #79) and the classic wallet (15c cross-review #18) from their lists; 12c sees neither list, so a
 * waiting request answered to a resent key now carries "If you already paid <code>, do not pay it again." in the
 * message and on the result card. A first answer, a new key and a cancelled replay read as before.
 *
 * Drives the REAL src/ files (the startup manifest through scripts/helpers/load-browser-source.js, never the
 * generated bundles). The network is faked one level below apiJson (apiFetch), so the real apiJson and withRetry
 * (09-api-auth.js) build every answer and every error. The fake server keeps the payment-request routes' own rule
 * (server/wallet_payments.py create_payment_request): a known idempotency key gives back the request it made,
 * whatever became of it.
 *
 * Run: node scripts/bughunt/r5y-12c-services-wallet.test.js
 */
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const loadBrowserSource = require('../helpers/load-browser-source.js');
const { scanSource } = require('../list-texts.js');

const ROOT = path.resolve(__dirname, '..', '..');
const WALLET_FILE = path.join(ROOT, 'src', '12c-services-wallet.js');
const { sandbox, state, run } = loadBrowserSource();
sandbox.AbortController = AbortController;
sandbox.DOMException = DOMException;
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
sandbox.navigateTo = view => { state.currentView = view; };  // the page switch only
const noTimers = sandbox.setTimeout;
const notes = [];
sandbox.showNotification = (title, message, type) => { notes.push({ title: String(title || ''), message: String(message || ''), type }); };
// 'charge-wallet' is in PLATFORM_ADMIN_ONLY_VIEWS: an office Admin.
state.currentUser = { id: 'admin1', name: 'Office Admin', role: 'Admin', permissions: {} };
state.users = [state.currentUser];
state.serverMode = true;
state.language = 'en';

// ---------------------------------------------------------------- a fake server below apiJson
const clone = value => JSON.parse(JSON.stringify(value));
const METHODS_URL = '/api/wallet/payment-requests/methods';
const LIST_URL = '/api/wallet/payment-requests';
const METHODS = [
  { id: 'adfali', name: { en: 'Adfali', ar: 'ادفع لي' }, desc: { en: 'Pay from your phone balance', ar: 'ادفع من رصيد هاتفك' }, requiresReceiptPhoto: false,
    instructions: { en: 'Pay {amountLYD} LYD via Adfali and keep the code {reference} in the payment note.', ar: 'ادفع {amountLYD} د.ل عبر ادفع لي واذكر الرمز {reference} في ملاحظة الدفع.' } }
];
// lose: one entry per coming create, true when the packaged app's write timeout loses its answer (committed, never
// re-sent: noRetry, as 09-api-auth.js makes it). dropped: creates whose answer the network loses on the web
// (committed or replayed, then "Failed to fetch"), which withRetry sends again. noRate: no USD->LYD rate is stored
// that day, so a dollar request carries no LYD figure (latest_usd_lyd_rate gave nothing).
const server = { rows: [], seq: 0, calls: [], lose: [], dropped: 0, noRate: false };

// What apiFetch resolves with: apiJson reads status, ok, headers.get and text().
const answer = (status, body) => ({
  status, ok: status >= 200 && status < 300, statusText: '',
  headers: { get: () => null },
  text: async () => JSON.stringify(body)
});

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
    const rated = usd && !server.noRate;
    row = { id: `wpr_${server.seq}`, type: 'walletPaymentRequests', data: {
      recordType: 'walletPaymentRequest', userId: owner, amountMinor: body.amountMinor, currency: body.currency, method: body.method,
      reference: `PAY-T${String(server.seq).padStart(7, '0')}`, status: 'pending', idempotencyKey: body.idempotencyKey,
      createdAt: `2026-12-11T10:00:0${server.seq % 10}Z`, ...(usd ? {} : { amountMinorLYD: body.amountMinor }),
      ...(rated ? { amountMinorLYD: Math.ceil(body.amountMinor * 69 / 10), lydRate: 6.9 } : {})
    } };
    server.rows.push(row);
  }
  if (server.lose.length && server.lose.shift()) {
    throw Object.assign(new Error('The request timed out.'), { name: 'AbortError', noRetry: true });
  }
  if (server.dropped > 0) {
    server.dropped -= 1;
    throw new TypeError('Failed to fetch');
  }
  return answer(200, clone(row));
}

sandbox.apiFetch = async (url, options = {}) => {
  const method = String(options.method || 'GET').toUpperCase();
  server.calls.push({ method, url, body: options.body === undefined ? undefined : clone(options.body) });
  if (method === 'GET' && url === METHODS_URL) return answer(200, { methods: clone(METHODS), rate: { usdToLyd: 6.9, date: '2026-12-11' } });
  if (method === 'GET' && url === LIST_URL) return answer(200, { requests: clone(server.rows.filter(row => row.data.userId === state.currentUser.id)) });
  if (method === 'POST' && url === LIST_URL) return serverCreate(options.body);
  return new Promise(() => {});  // nothing else answers here
};

// ---------------------------------------------------------------- helpers
const settle = async () => { for (let i = 0; i < 20; i += 1) await new Promise(resolve => setImmediate(resolve)); };
const posts = () => server.calls.filter(call => call.method === 'POST' && call.url === LIST_URL);
const pendingRows = () => server.rows.filter(row => row.data.status === 'pending');
const rowOf = reference => server.rows.find(row => row.data.reference === reference);
const plain = html => String(html).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
const said = () => notes.map(note => `${note.type} | ${note.title}: ${note.message}`).join(' || ');
const page = () => plain(run('renderChargeWalletView()'));
const howToPay = (ref, lyd = '276.00') => `Pay ${lyd} LYD via Adfali and keep the code ${ref} in the payment note.`;  // $40 at 6.9
const paidOnce = ref => `If you already paid ${ref}, do not pay it again.`;

// A new session on the Charge wallet page: its first draw reads the methods; the admin picks $40 via Adfali.
async function fresh() {
  Object.assign(server, { rows: [], seq: 0, calls: [], lose: [], dropped: 0, noRate: false });
  run(`_walletPayMethods = null; _walletPayRate = null; _chargeWalletIdem = { fingerprint: '', key: '' };
    Object.assign(_chargeWallet, { amountText: '50', currency: 'LYD', method: '', busy: false, created: null }); 0`);
  state.language = 'en';
  run('hubOpenChargeWallet(); renderChargeWalletView(); 0');
  await settle();
  run("chargeWalletSetAmount('40'); chargeWalletSetCurrency('USD'); chargeWalletPickMethod('adfali'); 0");
  notes.length = 0;
}

async function press() {
  await run('chargeWalletCreateRequest()');
  await settle();
}

// The answer of the press is lost: the request it made waits on the server, and the key stays kept.
async function lostPress() {
  await press();
  const lostKey = posts().slice(-1)[0].body.idempotencyKey;
  const made = server.rows.find(row => row.data.idempotencyKey === lostKey);
  assert.ok(made && made.data.status === 'pending', 'the lost create committed a request');
  assert.ok(notes.length >= 1 && notes.every(note => note.type === 'error' && note.title === 'Could not create the request'), `the lost answer is an error: ${said()}`);
  assert.equal(run('_chargeWalletIdem.key'), lostKey, 'the key is kept after the lost answer (a retry replays it)');
  notes.length = 0;
  return { made, lostKey };
}

// The admin opens an Ads Studio wallet, whose list read shows the request waiting (with how to pay it there), pays
// it outside the app, and comes back to Charge wallet before anyone confirms it. The page kept the form.
async function seenElsewhereAndBack(made) {
  const listed = await run('apiWalletPaymentRequestList()');
  const row = (listed && listed.requests || []).find(item => item.id === made.id);
  assert.ok(row && row.data.status === 'pending', 'the admin\'s own list shows the request waiting');
  state.currentView = 'ads-studio';
  run('hubOpenChargeWallet(); 0');
  assert.equal(state.currentView, 'charge-wallet');
  assert.equal(run('JSON.stringify([_chargeWallet.amountText, _chargeWallet.currency, _chargeWallet.method, _chargeWallet.created])'), '["40","USD","adfali",null]', 'the form still holds the same charge');
}

let failed = 0;
async function check(name, fn) {
  try { await fn(); console.log(`ok   ${name}`); }
  catch (error) { failed += 1; console.log(`FAIL ${name}\n     ${String(error && error.message || error).split('\n').join('\n     ')}`); }
  finally { sandbox.setTimeout = noTimers; state.language = 'en'; }
}

(async () => {
  await check('a waiting request replayed to a resent key (seen and maybe paid on an Ads Studio wallet) says to pay it only once, in the message and on the card', async () => {
    await fresh();
    server.lose = [true];
    const { made, lostKey } = await lostPress();
    await seenElsewhereAndBack(made);
    const ref = made.data.reference;
    const before = posts().length;
    await press();
    const sent = posts().slice(before);
    assert.ok(sent.length === 1 && sent[0].body.idempotencyKey === lostKey, `one send with the kept key, a replay: ${JSON.stringify(sent.map(call => call.body.idempotencyKey))}`);
    assert.deepEqual(pendingRows().map(row => row.data.reference), [ref], 'still one request, no duplicate');
    assert.ok(notes.length === 1 && notes[0].type === 'success' && notes[0].title === 'Request created' && notes[0].message === `${howToPay(ref)} ${paidOnce(ref)}`,
      `the message warns not to pay ${ref} twice: ${said()}`);
    const card = page();
    assert.ok(card.includes('Request created') && card.includes(ref) && card.includes(`${howToPay(ref)} ${paidOnce(ref)}`),
      `the result card warns too (the message goes away): ${card.slice(card.indexOf('Request created'), card.indexOf('Request created') + 520)}`);
    assert.equal(run('_chargeWalletIdem.key'), '', 'the key is spent, as after any answer');
  });

  await check('the same warning in Arabic, without "USD"', async () => {
    await fresh();
    server.lose = [true];
    const { made } = await lostPress();
    await seenElsewhereAndBack(made);
    state.language = 'ar';
    await press();
    const ref = made.data.reference;
    const expected = `ادفع 276.00 د.ل عبر ادفع لي واذكر الرمز ${ref} في ملاحظة الدفع. إن كنت دفعت ${ref} بالفعل فلا تدفعه مرة أخرى.`;
    assert.ok(notes.length === 1 && notes[0].title === 'تم إنشاء الطلب' && notes[0].message === expected, `the Arabic message warns: ${said()}`);
    const card = page();
    assert.ok(card.includes(expected), `the Arabic card warns: ${card.slice(card.indexOf('تم إنشاء الطلب'), card.indexOf('تم إنشاء الطلب') + 520)}`);
    assert.ok(!/USD/.test(notes[0].title + notes[0].message), 'no USD in the Arabic');
  });

  await check('the plain how-to-pay sentence (a dollar request made on a day with no rate: no LYD figure) carries the warning too, in English and Arabic', async () => {
    await fresh();
    server.noRate = true;
    server.lose = [true];
    const { made } = await lostPress();
    assert.ok(!made.data.amountMinorLYD, 'the request carries no LYD figure, so the method sentence that names one is not used');
    await seenElsewhereAndBack(made);
    await press();
    const ref = made.data.reference;
    const en = `Pay with reference ${ref} — the wallet fills up as soon as the payment is confirmed. ${paidOnce(ref)}`;
    assert.ok(notes.length === 1 && notes[0].title === 'Request created' && notes[0].message === en, `the plain sentence warns: ${said()}`);
    assert.ok(page().includes(en), 'the card warns');
    state.language = 'ar';
    const ar = `ادفع بذكر الرمز ${ref} — تتعبأ المحفظة فور تأكيد الدفع. إن كنت دفعت ${ref} بالفعل فلا تدفعه مرة أخرى.`;
    const card = page();
    assert.ok(card.includes(ar), `the Arabic card warns: ${card.slice(card.indexOf('تم إنشاء الطلب'), card.indexOf('تم إنشاء الطلب') + 520)}`);
    assert.ok(!/USD/.test(ar), 'no USD in the Arabic');
  });

  await check('the web path: every send of the press loses its answer (withRetry sends it three times), then the same charge warns', async () => {
    await fresh();
    sandbox.setTimeout = fn => { setImmediate(fn); return 1; };  // withRetry's pauses, without the wait
    server.dropped = 3;
    const { made, lostKey } = await lostPress();
    assert.ok(posts().length === 3 && posts().every(call => call.body.idempotencyKey === lostKey) && server.rows.length === 1,
      `three sends of one key made one request: ${JSON.stringify(posts().map(call => call.body.idempotencyKey))}`);
    await seenElsewhereAndBack(made);
    await press();
    const ref = made.data.reference;
    assert.ok(posts().length === 4 && pendingRows().length === 1, 'a replay, no second request');
    assert.ok(notes.length === 1 && notes[0].message === `${howToPay(ref)} ${paidOnce(ref)}`, `the message warns: ${said()}`);
    assert.ok(page().includes(paidOnce(ref)), 'the card warns');
  });

  await check('a lost answer on the new key a cancelled replay made is a resent key too: its waiting request warns', async () => {
    await fresh();
    server.lose = [true];
    const first = await lostPress();
    rowOf(first.made.data.reference).data.status = 'canceled';  // the admin cancels it on the Ads Studio wallet
    server.lose = [false, true];  // the replay answers (cancelled); the new key's create loses its answer
    await press();
    const newKey = posts().slice(-1)[0].body.idempotencyKey;
    const second = server.rows.find(row => row.data.idempotencyKey === newKey);
    assert.ok(newKey !== first.lostKey && second && second.data.status === 'pending', 'the new key made a new request');
    assert.equal(run('_chargeWalletIdem.key'), newKey, 'and stays kept after its lost answer');
    notes.length = 0;
    await seenElsewhereAndBack(second);
    await press();
    const ref = second.data.reference;
    assert.ok(posts().slice(-1)[0].body.idempotencyKey === newKey && pendingRows().length === 1, 'a replay of the new request, no third request');
    assert.ok(notes.length === 1 && notes[0].message === `${howToPay(ref)} ${paidOnce(ref)}` && !said().includes(first.made.data.reference),
      `the message warns about the new code only: ${said()}`);
  });

  await check('(must keep) a first answer is "Request created" with how to pay it, and no warning', async () => {
    await fresh();
    await press();
    const made = server.rows[0];
    const ref = made && made.data.reference;
    assert.ok(server.rows.length === 1 && notes.length === 1 && notes[0].type === 'success' && notes[0].title === 'Request created' && notes[0].message === howToPay(ref),
      `"created" with how to pay it: ${said()}`);
    const card = page();
    assert.ok(card.includes(howToPay(ref)) && !card.includes('If you already paid'), 'the card has no warning');
    assert.equal(run('_chargeWalletIdem.key'), '', 'no key is kept after the answer');
  });

  await check('(must keep) after the warning, New request for the same amount makes a new request, "created" with its own code and no warning', async () => {
    await fresh();
    server.lose = [true];
    const { made } = await lostPress();
    await seenElsewhereAndBack(made);
    await press();
    assert.ok(pendingRows().length === 1 && run('_chargeWallet.created.reference') === made.data.reference, 'the replay made nothing new');
    run('_chargeWallet.created = null; 0');  // New request, on the card
    assert.ok(!page().includes('If you already paid'), 'the form carries no warning');
    notes.length = 0;
    await press();
    const fresher = pendingRows().filter(row => row.id !== made.id);
    assert.equal(fresher.length, 1, `one new request: ${JSON.stringify(pendingRows().map(row => row.data.reference))}`);
    const ref = fresher[0].data.reference;
    assert.ok(notes.length === 1 && notes[0].title === 'Request created' && notes[0].message === howToPay(ref), `"created" with the new code only: ${said()}`);
    const card = page();
    assert.ok(card.includes(howToPay(ref)) && !card.includes('If you already paid') && !card.includes(made.data.reference), 'the card names the new code only');
  });

  await check('(must keep) a different amount after a lost answer is a new key: a new request, "created", no warning', async () => {
    await fresh();
    server.lose = [true];
    const { made } = await lostPress();
    run("chargeWalletSetAmount('50'); 0");
    await press();
    const fresher = pendingRows().filter(row => row.id !== made.id);
    assert.ok(fresher.length === 1 && fresher[0].data.amountMinor === 5000, `one new $50 request: ${JSON.stringify(pendingRows().map(row => row.data.reference))}`);
    assert.ok(notes.length === 1 && notes[0].message === howToPay(fresher[0].data.reference, '345.00'), `"created", no warning: ${said()}`);  // $50 at 6.9
  });

  await check('(must keep) a cancelled replay makes a new request, "created" with the new code only and no warning', async () => {
    await fresh();
    server.lose = [true];
    const { made } = await lostPress();
    rowOf(made.data.reference).data.status = 'canceled';
    await press();
    const fresher = pendingRows();
    assert.ok(fresher.length === 1 && fresher[0].id !== made.id, `one new request: ${JSON.stringify(fresher.map(row => row.data.reference))}`);
    const ref = fresher[0].data.reference;
    assert.ok(notes.length === 1 && notes[0].message === howToPay(ref) && !said().includes(made.data.reference), `"created" with the new code only: ${said()}`);
    assert.ok(!page().includes('If you already paid'), 'the card has no warning');
  });

  await check('the new text is an EN/AR pair that scripts/list-texts.js recognises; the Arabic never says USD', async () => {
    const found = scanSource(fs.readFileSync(WALLET_FILE, 'utf8'), 'src/12c-services-wallet.js');
    const pair = found.pairs.find(item => /^If you already paid \$\{[^}]+\}, do not pay it again\.$/.test(item.en));
    assert.ok(pair && /^إن كنت دفعت \$\{[^}]+\} بالفعل فلا تدفعه مرة أخرى\.$/.test(pair.ar), `list-texts pairs the warning: ${JSON.stringify(pair)}`);
    assert.ok(!/USD/.test(pair.ar), 'no USD in the Arabic');
    assert.ok(!found.alone.some(item => /فلا تدفعه مرة أخرى/.test(item.ar)), 'no new Arabic text on its own');
  });

  if (failed) {
    console.log(`\n${failed} check(s) failed`);
    process.exitCode = 1;
  } else {
    console.log('\nall checks passed');
  }
})();
