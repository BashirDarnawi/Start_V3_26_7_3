#!/usr/bin/env node
/**
 * Bug hunt round 5, src/15d-meta-ads.js (the lazy Meta Sync dialog).
 *
 * #65 "Connect with Facebook" still left Albayan for Facebook's sign-in page when Meta Sync was closed (X, a
 *     tap outside, Back) or the admin signed out while POST /api/meta-ads/connection/start was answering.
 *     closeMetaAdsConnectionModal only clears metaAdsUi.open, metaFbPost drops an answer only when the dialog
 *     was opened again (metaFbUi.seq), so metaFbConnect went on to window.location.assign: the app jumped to
 *     Facebook from a dismissed dialog, or from the signed-out page. It now leaves only while the opening that
 *     asked is still open.
 *
 * Loads the authoritative src/ fragments (the main manifest, then the lazy meta-tools.js sources), never a
 * generated bundle.
 *
 * Run: node scripts/bughunt/r5-15d_meta_ads.test.js
 */
'use strict';
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const loadBrowserSource = require('../helpers/load-browser-source.js');

const root = path.resolve(__dirname, '../..');
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'src/manifest.json'), 'utf8'));

let failures = 0;
async function check(name, fn) {
  try {
    await fn();
    console.log(`  PASS  ${name}`);
  } catch (error) {
    failures += 1;
    console.log(`  FAIL  ${name}\n        ${String(error && error.message || error).split('\n').join('\n        ')}`);
  }
}
// Promise chains started inside the sandbox share this microtask queue.
const settle = () => new Promise(resolve => setImmediate(resolve));
const settleAll = async () => { for (let i = 0; i < 6; i += 1) await settle(); };
const ESCAPE = "Security.escapeHtml = s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\"/g, '&quot;')";

const GOOD_URL = 'https://www.facebook.com/v25.0/dialog/oauth?client_id=1&config_id=2&response_type=code';
// What GET /api/meta-ads/connection returns for a server ready for Connect with Facebook.
const FB_STATUS = {
  appReady: true, loginConfigId: '1234567890', loginConfigSource: 'saved',
  redirectUri: 'https://albayan.example.test/api/meta-ads/connection/callback', tokenSource: 'environment',
  reconnectNeeded: false, connected: null, choice: null, accounts: { available: [], selected: [] }, lastResult: null
};

// An Admin on the web with Meta Sync open. POST /start waits until the test answers it, and every trip to
// another address is recorded instead of leaving the page.
async function openMetaSync({ language = 'en' } = {}) {
  const fx = loadBrowserSource();
  for (const file of manifest.lazy['meta-tools.js']) {
    vm.runInContext(fs.readFileSync(path.join(root, 'src', file), 'utf8'), fx.sandbox, { filename: `src/${file}` });
  }
  const { sandbox, state, run } = fx;
  run(ESCAPE);
  sandbox.console = { ...sandbox.console, error() {}, warn() {} };
  state.language = language;
  sandbox.isCurrentUserAdmin = () => true;
  sandbox.isServerModeEnabled = () => true;
  sandbox.isPackagedMobileApp = () => false;
  sandbox.apiMetaAdsStatus = async () => ({ configured: false, graphApiVersion: 'v25.0', tokenSource: 'environment' });
  sandbox.apiMetaAdsAccounts = async () => [];
  // A body that keeps its nodes: a close really removes the dialog, and a redraw would really bring it back.
  const nodes = new Map();
  sandbox.document.getElementById = id => nodes.get(id) || null;
  sandbox.document.querySelectorAll = selector => (/mobile-dialog-overlay/.test(selector) ? [...nodes.values()] : []);
  sandbox.document.body.appendChild = node => {
    nodes.set(node.id, node);
    node.remove = () => { if (nodes.get(node.id) === node) nodes.delete(node.id); };
    return node;
  };
  const assigned = [];
  sandbox.window.location.assign = url => { assigned.push(String(url)); };
  const starts = [];
  const calls = [];
  sandbox.apiJson = (url, options = {}) => {
    calls.push(`${options.method || 'GET'} ${url}`);
    if (url === '/api/meta-ads/connection' && options.method === 'GET') return Promise.resolve(FB_STATUS);
    if (url === '/api/meta-ads/connection/start') return new Promise((resolve, reject) => { starts.push({ resolve, reject }); });
    if (url === '/api/auth/logout') return Promise.resolve({ ok: true });
    return Promise.reject(new Error(`unexpected ${options.method} ${url}`));
  };
  sandbox.openMetaAdsConnectionModalNow();
  await settleAll();
  assert.ok(nodes.has('meta-ads-modal'), 'Meta Sync is open');
  assert.ok(String(nodes.get('meta-ads-modal').innerHTML || '').includes('onclick="metaFbConnect()"'), 'Connect with Facebook is offered');
  return { ...fx, nodes, assigned, starts, calls };
}

// Press Connect with Facebook, let `meanwhile` happen while /start is still answering, then answer it.
async function connectWhile(app, meanwhile, answer = { authorizeUrl: GOOD_URL }) {
  const pressing = app.sandbox.metaFbConnect();
  assert.equal(app.starts.length, 1, 'POST /start was sent and is still answering');
  assert.equal(app.run('metaFbUi.busy'), 'connect', 'the Connect button spins while it waits');
  await meanwhile(app);
  app.starts[0].resolve(answer);
  await pressing;
  await settleAll();
}

const closers = {
  'the X button': app => { app.sandbox.closeMetaAdsConnectionModal(); },
  'a tap outside the dialog': app => {
    const modal = app.nodes.get('meta-ads-modal');
    modal.onclick({ target: modal });
  },
  'Back (closeTopMobileSurface)': app => { assert.equal(app.sandbox.closeTopMobileSurface(), true, 'Back closed a surface'); },
  'signing out (handleLogout)': async app => {
    app.sandbox.handleLogout();  // its first step closes the authenticated dialogs; the rest need not finish here
    await settleAll();
  }
};

async function connectAfterCloseChecks() {
  for (const [how, close] of Object.entries(closers)) {
    for (const language of ['en', 'ar']) {
      await check(`#65 [${language}] Meta Sync closed by ${how} while /start answers: Albayan never leaves for Facebook`, async () => {
        const app = await openMetaSync({ language });
        await connectWhile(app, async () => {
          await close(app);
          assert.equal(app.run('metaAdsUi.open'), false, 'Meta Sync is closed');
          assert.ok(!app.nodes.has('meta-ads-modal'), 'the dialog is gone');
        });
        assert.deepEqual(app.assigned, [], 'no trip to facebook.com after the dialog was dismissed');
        assert.ok(!app.nodes.has('meta-ads-modal'), 'the late answer does not bring the dialog back');
        assert.equal(app.run('metaFbUi.busy'), '', 'the Connect button is not left spinning');
        assert.deepEqual(app.calls.filter(call => call.endsWith('/start')), ['POST /api/meta-ads/connection/start'], 'one /start, never sent again');
      });
    }
  }
  // The trip belongs to the opening that asked (metaFbUi.seq), not to whichever opening is on screen when
  // metaFbConnect resumes. metaFbPost checks the seq when /start answers; here Meta Sync is opened again just
  // after that check (queued from metaFbPost's last redraw) and before metaFbConnect goes on, so only
  // metaFbConnect's own check stands between the new opening and Facebook.
  await check('#65 Meta Sync closed, then opened again after metaFbPost handed back the answer: the new opening does not leave', async () => {
    const app = await openMetaSync();
    const pressing = app.sandbox.metaFbConnect();
    app.sandbox.closeMetaAdsConnectionModal();
    const redraw = app.sandbox.metaAdsRenderModal;
    let armed = true;
    app.sandbox.metaAdsRenderModal = () => {
      if (armed && app.run('metaFbUi.busy') === '') {  // metaFbPost's redraw once /start answered
        armed = false;
        Promise.resolve().then(() => { app.sandbox.openMetaAdsConnectionModalNow(); });
      }
      return redraw();
    };
    app.starts[0].resolve({ authorizeUrl: GOOD_URL });
    await pressing;
    await settleAll();
    app.sandbox.metaAdsRenderModal = redraw;
    assert.equal(armed, false, 'the second opening happened while metaFbConnect was waiting to resume');
    assert.deepEqual(app.assigned, [], 'no trip to facebook.com from an opening that never pressed Connect');
    assert.ok(app.nodes.has('meta-ads-modal'), 'the new opening is on screen');
    assert.equal(app.run('metaFbUi.busy'), '', 'its Connect button is free');
  });
}

// What already worked keeps working.
async function unchangedChecks() {
  await check('#65 unchanged: with Meta Sync still open, Connect leaves for the facebook.com sign-in page', async () => {
    for (const language of ['en', 'ar']) {
      const app = await openMetaSync({ language });
      await connectWhile(app, () => {});
      assert.deepEqual(app.assigned, [GOOD_URL], `${language}: leaves for Facebook`);
      assert.equal(app.run('metaFbUi.busy'), 'connect', `${language}: the button keeps spinning while the page leaves`);
      assert.ok(app.nodes.has('meta-ads-modal'), `${language}: the dialog is still on screen`);
    }
  });
  await check('#65 unchanged: a non-facebook.com address is still refused while the dialog is open', async () => {
    const app = await openMetaSync();
    await connectWhile(app, () => {}, { authorizeUrl: 'https://www.facebook.com.evil.example.test/x' });
    assert.deepEqual(app.assigned, []);
    assert.ok(String(app.nodes.get('meta-ads-modal').innerHTML || '').includes('unexpected sign-in address'), 'the refusal is shown');
    assert.equal(app.run('metaFbUi.busy'), '', 'the button is released');
  });
  await check('#65 unchanged: closed and opened again while /start answers, the new opening does not leave and is not left spinning', async () => {
    const app = await openMetaSync();
    await connectWhile(app, async a => {
      a.sandbox.closeMetaAdsConnectionModal();
      a.sandbox.openMetaAdsConnectionModalNow();
      await settleAll();
    });
    assert.deepEqual(app.assigned, []);
    assert.ok(app.nodes.has('meta-ads-modal'), 'the new opening is on screen');
    assert.equal(app.run('metaFbUi.busy'), '', 'its Connect button is free');
  });
  await check('#65 unchanged: an unexpected sign-in address answered after the close opens nothing and draws no dialog', async () => {
    const app = await openMetaSync();
    await connectWhile(app, a => { a.sandbox.closeMetaAdsConnectionModal(); }, { authorizeUrl: 'https://evil.example.test/dialog' });
    assert.deepEqual(app.assigned, []);
    assert.ok(!app.nodes.has('meta-ads-modal'), 'the dialog stays closed');
  });
  await check('#65 unchanged: a /start refusal while the dialog is open still shows the error and opens nothing', async () => {
    const app = await openMetaSync();
    const pressing = app.sandbox.metaFbConnect();
    app.starts[0].reject(Object.assign(new Error('Add the Facebook Login configuration id first.'), { status: 409, payload: { code: 'config_missing' } }));
    await pressing;
    await settleAll();
    assert.deepEqual(app.assigned, []);
    assert.equal(app.run('metaFbUi.busy'), '');
    assert.ok(String(app.run('metaFbUi.error') || '').length > 0, 'the refusal is on the card');
  });
}

(async () => {
  await connectAfterCloseChecks();
  await unchangedChecks();
  if (failures) { console.log(`\n${failures} check(s) failed`); process.exit(1); }
  console.log('\nall checks passed');
})().catch(error => { console.error(error); process.exit(1); });
