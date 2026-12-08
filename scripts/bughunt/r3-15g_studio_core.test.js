/**
 * Round-3 regression checks for src/systems/ads_studio/15g-studio-core.js.
 *
 * Drives the REAL src/ functions (the studio's /me reader and its pulse poller): the base files from
 * scripts/helpers/load-browser-source.js, then the lazy studio.js files in manifest order.
 *
 *  #1 A forced /me read (studioLoadMe(0)) asked while another read is on its
 *     way no longer settles for that older read: one more read follows it and
 *     its reply is the answer. A plain read still joins the one on its way.
 *  #2 A pulse watch that is backing off (429 Retry-After, repeated failures)
 *     keeps that wait when the tab is hidden and shown again, instead of
 *     polling at the plain interval.
 *
 * Run: node scripts/bughunt/r3-15g_studio_core.test.js
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const loadBase = require('../helpers/load-browser-source.js');

// The base files, then the lazy studio.js files in manifest order (15g is one of them).
const ROOT = path.join(__dirname, '..', '..');
const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'src/manifest.json'), 'utf8'));
function loadBrowserSource() {
  const loaded = loadBase();
  for (const file of manifest.lazy['studio.js']) {
    vm.runInContext(fs.readFileSync(path.join(ROOT, 'src', file), 'utf8'), loaded.sandbox, { filename: `src/${file}` });
  }
  return loaded;
}

let failed = 0;
async function check(name, fn) {
  try { await fn(); console.log(`ok   ${name}`); }
  catch (error) { failed++; console.log(`FAIL ${name}\n     ${error.message}`); }
}
const tick = async (n = 10) => { for (let i = 0; i < n; i++) await new Promise(resolve => setImmediate(resolve)); };

// A studio whose GET /api/studio/me is answered by hand, one request at a time.
function meStudio() {
  const { sandbox, state, run } = loadBrowserSource();
  state.serverMode = true;
  const calls = [];
  sandbox.apiJson = path => new Promise((resolve, reject) => calls.push({ path, resolve, reject }));
  return { sandbox, state, run, calls };
}
const me = open => ({ ui: 'v2', intake: { open } });

// A studio with one pulse watch, a clock and timers driven by hand.
function pulseStudio() {
  const { sandbox, state, run } = loadBrowserSource();
  state.serverMode = true;
  let now = 1000000;
  const realNow = Date.now;
  run('Date').now = () => now;
  const timers = [];
  sandbox.setTimeout = (fn, ms) => { const t = { fn, ms, live: true }; timers.push(t); return t; };
  sandbox.clearTimeout = t => { if (t) t.live = false; };
  const replies = [];
  let polls = 0;
  sandbox.apiJson = async () => { polls++; const next = replies.shift(); if (next instanceof Error) throw next; return next || { changedAt: 'a' }; };
  const live = () => timers.filter(t => t.live);
  const fire = async () => { const t = live()[0]; assert.ok(t, 'a poll must be scheduled'); t.live = false; t.fn(); await tick(); };
  const show = visible => { sandbox.document.visibilityState = visible ? 'visible' : 'hidden'; run('studioPulseOnVisibility')(); };
  return {
    run, replies, live, fire, show, polls: () => polls,
    advance: ms => { now += ms; }, restore: () => { run('Date').now = realNow; }
  };
}

(async () => {
  await check('#1 a forced /me read asked during another read is answered by a read sent after it', async () => {
    const { run, calls } = meStudio();
    const plain = run('studioLoadMe')();
    assert.equal(calls.length, 1);
    const forced = run('studioLoadMe')(0);            // the save just finished: its answer must be newer
    const forcedTwice = run('studioLoadMe')(0);
    calls[0].resolve(me(true));                       // the pre-save answer arrives late
    await tick();
    assert.equal((await plain).intakeOpen, true);
    assert.equal(calls.length, 2, 'one more read must follow the read that was on its way');
    calls[1].resolve(me(false));
    assert.equal((await forced).intakeOpen, false, 'the forced read must resolve to the newer reply');
    assert.equal((await forcedTwice).intakeOpen, false);
    assert.equal(calls.length, 2, 'two forced reads share one follow-up');
    assert.equal(run('studioMe')().intakeOpen, false);
    assert.equal(run('studioMeLoading')(), false);
  });

  await check('#1 a plain read still joins the read on its way, with no second request', async () => {
    const { run, calls } = meStudio();
    const first = run('studioLoadMe')();
    const second = run('studioLoadMe')();
    calls[0].resolve(me(true));
    assert.equal((await first).intakeOpen, true);
    assert.equal((await second).intakeOpen, true);
    await tick();
    assert.equal(calls.length, 1);
  });

  await check('#1 a sign-out while the forced read waits sends nothing more', async () => {
    const { run, calls, state } = meStudio();
    run('studioLoadMe')();
    const forced = run('studioLoadMe')(0);
    run('studioResetMe')();
    state.currentUser = null;
    calls[0].resolve(me(true));
    assert.equal(await forced, null);
    await tick();
    assert.equal(calls.length, 1);
    assert.equal(run('studioMe')(), null);
  });

  await check('#2 returning to the tab keeps the server\'s Retry-After', async () => {
    const p = pulseStudio();
    try {
      p.run('studioPulseWatch')('r3', { path: '/api/studio/pulse', intervalMs: 30000, onChange() {} });
      p.replies.push(Object.assign(new Error('Too many requests'), { status: 429, retryAfter: 300 }));
      await p.fire();
      assert.equal(p.polls(), 1);
      assert.equal(p.live()[0].ms, 300000);
      p.show(false);
      assert.equal(p.live().length, 0, 'a hidden tab has no timer');
      p.advance(40000);
      p.show(true);
      assert.equal(p.live().length, 1);
      assert.equal(p.live()[0].ms, 260000, 'the rest of the Retry-After must still be waited');
      p.show(false);
      p.advance(300000);
      p.show(true);
      assert.equal(p.live()[0].ms, 0, 'once the wait is over, coming back polls at once');
    } finally { p.restore(); p.run('studioPulseStop')('r3'); }
  });

  await check('#2 returning to the tab keeps a failure backoff, and a healthy watch its interval', async () => {
    const p = pulseStudio();
    try {
      p.run('studioPulseWatch')('r3', { path: '/api/studio/pulse', intervalMs: 30000, onChange() {} });
      await p.fire();                                   // a good first reading
      assert.equal(p.live()[0].ms, 30000);
      p.show(false); p.advance(10000); p.show(true);
      assert.equal(p.live()[0].ms, 20000);
      p.show(false); p.advance(60000); p.show(true);
      assert.equal(p.live()[0].ms, 0, 'a missed round is polled at once');
      p.replies.push(new Error('down'), new Error('down'));
      await p.fire();
      await p.fire();
      assert.equal(p.live()[0].ms, 120000);             // 30 s * 2^2
      p.show(false); p.advance(40000); p.show(true);
      assert.equal(p.live()[0].ms, 80000, 'the backoff must not shrink to the plain interval');
    } finally { p.restore(); p.run('studioPulseStop')('r3'); }
  });

  if (failed) { console.log(`\n${failed} check(s) failed`); process.exit(1); }
  console.log('\nall checks passed');
})();
