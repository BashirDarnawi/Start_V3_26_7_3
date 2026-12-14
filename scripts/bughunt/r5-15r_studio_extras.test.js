/**
 * Round-5 regression checks for src/systems/ads_studio/15r-studio-extras.js.
 *
 * Drives the REAL src/ functions (the Help screen's TikTok section: the form's Send and the list's
 * Refresh); the server, the user and the page are test doubles.
 *
 *  #92 The green "We received your request. The team contacts you within one business day." line on
 *      the service card and the sent row's fresh highlight (is-fresh) follow the request: they show
 *      while the request the reader sent is still waiting for the team (TikTok state "open") and go
 *      once a read shows it In progress, Done, Not possible or Cancelled, instead of contradicting the
 *      row's own state badge for the rest of the session. Another request that is still open does not
 *      bring the line back.
 *
 * Run: node scripts/bughunt/r5-15r_studio_extras.test.js
 */
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const loadBrowserSource = require('../helpers/load-browser-source.js');

const { run, sandbox } = loadBrowserSource();
// The Ads Studio is a lazy bundle: load its src/ fragments on top of the core ones.
const root = path.resolve(__dirname, '../..');
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'src/manifest.json'), 'utf8'));
for (const file of manifest.lazy['studio.js']) run(fs.readFileSync(path.join(root, 'src', file), 'utf8'));

// escapeHtml (02-security.js) escapes through a <div>: give the bare test document one that does it.
sandbox.document.createElement = () => {
  let text = '';
  return { set textContent(value) { text = String(value); },
    get innerHTML() { return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); } };
};

const T1 = `tkt_${'a'.repeat(40)}`;   // the request the reader sends in this session
const T2 = `tkt_${'b'.repeat(40)}`;   // an older request of theirs
const request = (id, state, number = 'T-0001') => ({ id, number, status: state === 'done' || state === 'declined' || state === 'cancelled' ? 'resolved' : 'open',
  createdAt: '2026-12-01T10:00:00Z', tiktok: { handle: 'albayan.shop', wants: ['auto_replies_help'], state } });
const service = { open: true, maxOpen: 3, wants: [] };
const list = (...requests) => ({ requests, nextCursor: null, openCount: requests.filter(item => ['open', 'in_progress'].includes(item.tiktok.state)).length, maxOpen: 3, service });

// The server: `answer` says what the next call gets (a POST creates T1 as an open request).
let answer = () => Promise.resolve(list());
const calls = [];
sandbox.__r5Api = (url, options) => {
  const call = { url: String(url), method: (options && options.method) || 'GET' };
  calls.push(call);
  return answer(call);
};
run(`studioApi = function (url, options) { return __r5Api(url, options); };
     studioExtrasServer = function () { return true; };
     studioExtrasUserId = function () { return 'user_r5'; };
     studioExtrasRedraw = function () {};
     showNotification = function () {};
     studioReadSignal = function () { return null; };
     studioReadCancelled = function () { return false; }; 1`);

const draw = () => run('renderStudioTikTokSection')();
const settle = async () => { for (let i = 0; i < 10; i++) await new Promise(resolve => setImmediate(resolve)); };
const SENT = 'data-testid="studio-tiktok-sent"';
const rowClass = (html, id) => {
  const match = html.match(new RegExp(`<li class="([^"]*)" data-testid="studio-tiktok-item-${id}"`));
  assert.ok(match, `the row of ${id} is drawn`);
  return match[1];
};

// A new reader with one older request sends T1: the POST creates it open, the read after it lists it.
async function sendT1(older = request(T2, 'done', 'T-0002')) {
  run(`_studioTikTok.forUser = '__none__'; 1`);  // a new reader: the slot starts empty
  answer = () => Promise.resolve(list(older));
  draw();
  await settle();
  run(`studioTikTokSet('handle', '@albayan.shop'); 1`);
  answer = call => Promise.resolve(call.method === 'POST' ? { request: request(T1, 'open'), message: {} } : list(request(T1, 'open'), older));
  const ok = await run('studioTikTokSend')();
  await settle();
  assert.equal(ok, true, 'the request was sent');
  assert.equal(run('_studioTikTok.sentId'), T1);
}

// The team (or the customer) moves T1 on; the reader taps Refresh.
async function refreshWith(...requests) {
  answer = () => Promise.resolve(list(...requests));
  run('studioTikTokRetry')();
  await settle();
}

let failed = 0;
async function check(name, fn) {
  try { await fn(); console.log(`ok   ${name}`); }
  catch (error) { failed++; console.log(`FAIL ${name}\n     ${error.message}`); }
}

(async () => {
  await check('#92 unchanged: right after sending, the card says the request was received and the new row is marked fresh', async () => {
    await sendT1();
    const html = draw();
    assert.ok(html.includes(SENT), 'the green "received" line is shown');
    assert.ok(html.includes('We received your request. The team contacts you within one business day.'));
    assert.ok(rowClass(html, T1).split(' ').includes('is-fresh'), 'the sent row is highlighted');
    assert.ok(!rowClass(html, T2).split(' ').includes('is-fresh'), 'an older row is not');
  });

  await check('#92 unchanged: a Refresh while the sent request is still open keeps the line and the highlight', async () => {
    await sendT1();
    await refreshWith(request(T1, 'open'), request(T2, 'done', 'T-0002'));
    const html = draw();
    assert.ok(html.includes(SENT));
    assert.ok(rowClass(html, T1).split(' ').includes('is-fresh'));
  });

  for (const [state, word] of [['done', 'Done'], ['declined', 'Not possible right now'], ['cancelled', 'Cancelled by you'], ['in_progress', 'In progress with the Albayan team']]) {
    await check(`#92 once the sent request is "${word}", the card no longer promises a contact within one business day and the row is not marked fresh`, async () => {
      await sendT1();
      await refreshWith(request(T1, state), request(T2, 'done', 'T-0002'));
      const html = draw();
      assert.ok(html.includes(`data-testid="studio-tiktok-item-${T1}" data-state="${state}"`), 'the row shows the new state');
      assert.ok(html.includes(word), 'with its own state word');
      assert.ok(!html.includes(SENT), 'the "we received your request, the team contacts you" line is gone');
      assert.ok(!html.includes('We received your request.'));
      assert.ok(!rowClass(html, T1).split(' ').includes('is-fresh'), 'the row is no longer highlighted');
    });
  }

  await check('#92 another request that is still open does not bring the line back once the sent one is done', async () => {
    await sendT1(request(T2, 'open', 'T-0002'));
    await refreshWith(request(T1, 'done'), request(T2, 'open', 'T-0002'));
    const html = draw();
    assert.ok(!html.includes(SENT));
    assert.ok(!rowClass(html, T1).split(' ').includes('is-fresh'));
    assert.ok(!rowClass(html, T2).split(' ').includes('is-fresh'));
  });

  await check('#92 the Arabic card drops the line the same way', async () => {
    await sendT1();
    const before = run('state.language');
    run(`state.language = 'ar'; 1`);
    try {
      assert.ok(draw().includes('وصلنا طلبك. يتواصل معك الفريق خلال يوم عمل.'), 'shown while the request is open');
      await refreshWith(request(T1, 'done'), request(T2, 'done', 'T-0002'));
      const html = draw();
      assert.ok(!html.includes(SENT));
      assert.ok(!html.includes('وصلنا طلبك.'));
    } finally { run(`state.language = ${JSON.stringify(before)}; 1`); }
  });

  if (failed) { console.log(`\n${failed} check(s) failed`); process.exit(1); }
  console.log('\nall checks passed');
})();
