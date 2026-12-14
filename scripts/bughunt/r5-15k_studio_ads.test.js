/**
 * Round-5 regression checks for src/systems/ads_studio/15k-studio-ads.js.
 *
 * Drives the REAL src/ functions (Studio v2 My ads: the detail page's actions and its sheets).
 *
 *  #77 A customer whose ad_maker plan has lapsed is no longer offered Archive / Delete draft in My
 *      ads. The server's DELETE of a campaign request needs the plan (403 "An active ad_maker
 *      subscription is required"), so the press could only fail, every time. The sheet does not open
 *      for it either. Edit (the builder shows its "plan not active" banner), Withdraw, Stop and refund
 *      and Ask about this stay. An active plan, and a staff reviewer (the server exempts reviewers),
 *      still get Archive / Delete draft. The classic list had the same fix (u3-studio-lapsed-help#2).
 *
 * Run: node scripts/bughunt/r5-15k_studio_ads.test.js
 */
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const loadBrowserSource = require('../helpers/load-browser-source.js');

const { run, sandbox, state } = loadBrowserSource();
// The Ads Studio is a lazy bundle: load its src/ fragments on top of the core ones.
const root = path.resolve(__dirname, '../..');
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'src/manifest.json'), 'utf8'));
for (const file of manifest.lazy['studio.js']) run(fs.readFileSync(path.join(root, 'src', file), 'utf8'));

// escapeHtml (02-security.js) escapes through a <div>, and a sheet is built in a holder <div>:
// give the bare test document an element that does both, and a body that records what is added.
const appended = [];
sandbox.document.createElement = () => {
  let text = '';
  let html = '';
  return {
    set textContent(value) { text = String(value); },
    set innerHTML(value) { html = String(value); },
    get innerHTML() { return html || text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); },
    get firstElementChild() {
      if (!html) return null;
      return { html, isConnected: false, addEventListener() {}, querySelector: () => null, querySelectorAll: () => [],
        remove() { this.isConnected = false; }, replaceWith() {} };
    }
  };
};
sandbox.document.body = { appendChild(el) { el.isConnected = true; appended.push(el); } };

// The server and the screen are test doubles; everything under test is the real source.
const deletes = [];
sandbox.__r5 = { deleted: (collection, id) => deletes.push(`${collection}:${id}`) };
run(`
  isServerModeEnabled = function () { return true; };
  apiDeleteEntity = async function (collection, id) { __r5.deleted(collection, id); return { lastModified: 5000 }; };
  studioAdsAfterMoney = function () {};
  studioV2Rerender = function () {};
  studioDataRefresh = function () {};
  1`);

const DAY_MS = 86400000;
const PRESETS = {
  customer: () => JSON.parse(JSON.stringify(run('PERMISSION_TEMPLATES.adsStudioCustomer.permissions'))),
  // A staff reviewer who also keeps their own requests: the server lets reviewers in without a plan.
  reviewer: () => ({ adCampaignRequests: ['view', 'review', 'add', 'editOwn', 'deleteOwn', 'submitOwn', 'stopOwn'] })
};
const ad = (id, status, extra = {}) => ({ id, name: `Ad ${id}`, status, createdBy: 'cust1', objective: 'messages', platforms: ['facebook'],
  pageName: 'My Page', budgetType: 'lifetime', budgetMinorUSD: 2000, durationDays: 7, startDate: '2099-01-01', endDate: '2099-01-07',
  _created: 1, _lastModified: 10, ...extra });
// GET /api/studio/campaigns/summary also answers a lapsed customer: the stage and the actions it allows.
const SUMMARY = {
  adreq_draft: { stage: 1, actions: ['edit', 'send', 'delete'] },
  adreq_wait: { stage: 2, actions: ['withdraw', 'ask'] },
  adreq_paid: { stage: 4, actions: ['stop_refund', 'ask'] },
  adreq_settled: { stage: 11, actions: ['archive', 'ask'] },
  adreq_stopped: { stage: 12, actions: ['archive'] },
  adreq_rejected: { stage: 13, actions: ['archive', 'read_reasons'] }
};
const ARCHIVABLE = ['adreq_draft', 'adreq_settled', 'adreq_stopped', 'adreq_rejected'];

function customer({ plan = 'ended', role = 'customer', startupLoading = false } = {}) {
  appended.length = 0;
  deletes.length = 0;
  state.serverMode = true;
  state.language = 'en';
  state.currentUser = { id: 'cust1', name: 'Customer', role: 'Employee', permissions: PRESETS[role]() };
  state.users = [state.currentUser];
  state.serviceSubscriptions = [{ id: 'sub1', userId: 'cust1', serviceId: 'ad_maker', status: 'active',
    expiresAt: new Date(Date.now() + (plan === 'active' ? 20 : -20) * DAY_MS).toISOString() }];
  state.walletTransactions = [];
  state.adCampaignRequests = [
    ad('adreq_draft', 'Draft'),
    ad('adreq_wait', 'Submitted', { submittedAt: '2026-11-01T10:00:00Z' }),
    ad('adreq_paid', 'Approved', { paidMinorUSD: 2000 }),
    ad('adreq_settled', 'Approved', { paidMinorUSD: 2000, settleBasis: 'meta_final' }),
    ad('adreq_stopped', 'Stopped', { paidMinorUSD: 2000, refundMinorUSD: 2000 }),
    ad('adreq_rejected', 'Rejected', { reviewReasonCode: 'policy' })
  ];
  run(`_serverLiveSync.startupLoadPending = ${startupLoading ? 'true' : 'false'}; studioDataReset(''); studioAdsCloseSheet(); 1`);
  run(`studioDataSlot('campaigns').value = ${JSON.stringify(SUMMARY)}; studioDataSlot('campaigns').loadedAt = Date.now(); 1`);
}
const request = id => run('studioDataRequest')(id);
const actions = id => Array.from(run('studioAdsActions')(request(id), run('studioDataStage')(request(id))));
const detail = id => String(run('renderStudioAdsDetail')({ tab: 'campaigns', id }));
const openSheet = (kind, id) => run('studioAdsSheet')(kind, id, null);

let failed = 0;
async function check(name, fn) {
  try { await fn(); console.log(`ok   ${name}`); }
  catch (error) { failed++; console.log(`FAIL ${name}\n     ${error.message}`); }
}

(async () => {
  await check('#77 the fixture: a lapsed customer with the adsStudioCustomer preset, whose server stages offer Archive / Delete draft', () => {
    customer();
    assert.equal(run('adsStudioCanUse()'), false, 'the plan must have lapsed');
    assert.equal(run('adsStudioStartupLoading()'), false);
    assert.equal(run("canActOnRecord('adCampaignRequests', 'delete', 'cust1')"), true, 'the preset keeps deleteOwn after the plan ends');
    for (const id of ARCHIVABLE) {
      assert.ok(request(id), `${id} is listed for this customer`);
      assert.equal(run('studioAdsCanArchive')(request(id)), true, `${id} is done with (Archive / Delete draft by status)`);
      const stage = run('studioDataStage')(request(id));
      assert.equal(stage.fromServer, true, `${id} carries the server's stage`);
      assert.ok(stage.actions.includes('archive') || stage.actions.includes('delete'), `the server's stage of ${id} lists archive or delete`);
    }
  });

  await check('#77 a lapsed plan: no Archive / Delete draft action on any request (the server\'s DELETE needs the plan)', () => {
    customer();
    for (const id of ARCHIVABLE) assert.ok(!actions(id).includes('archive'), `${id} still offers ${actions(id).join(',')}`);
  });

  await check('#77 a lapsed plan: the detail page draws no Archive / Delete draft button', () => {
    customer();
    const draft = detail('adreq_draft');
    assert.ok(draft.includes('data-testid="studio-ad-detail"'), 'the detail page of the draft is drawn');
    assert.ok(!draft.includes('studio-ad-action-archive') && !draft.includes('Delete draft'), 'the draft offers Delete draft');
    for (const id of ['adreq_settled', 'adreq_stopped', 'adreq_rejected']) {
      const page = detail(id);
      assert.ok(page.includes('data-testid="studio-ad-detail"'), `the detail page of ${id} is drawn`);
      assert.ok(!page.includes('studio-ad-action-archive') && !page.includes("studioAdsSheet('archive'"), `${id} offers Archive`);
    }
  });

  await check('#77 a lapsed plan: the Archive / Delete draft sheet does not open, so no DELETE can be sent', async () => {
    customer();
    for (const id of ARCHIVABLE) assert.equal(openSheet('archive', id), false, `the sheet opened for ${id}`);
    assert.equal(appended.length, 0, 'no sheet may be added to the page');
    assert.equal(run('studioAdsConfirmSheet()'), null, 'nothing to confirm');
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(deletes, []);
  });

  await check('#77 a lapsed plan keeps what the plan never gated: Edit, Withdraw, Stop and refund, Ask about this', () => {
    customer();
    assert.deepEqual(actions('adreq_draft'), ['edit'], 'Edit opens the builder with its "plan not active" banner');
    assert.deepEqual(actions('adreq_wait'), ['withdraw', 'ask']);
    assert.deepEqual(actions('adreq_paid'), ['stop', 'ask']);
    assert.deepEqual(actions('adreq_settled'), ['ask']);
    assert.ok(detail('adreq_paid').includes('studio-ad-action-stop'), 'Stop and refund stays on the detail page');
  });

  await check('#77 while a stale cache still shows the lapsed plan, the button waits for the startup load (no dead press)', () => {
    customer({ startupLoading: true });
    assert.equal(run('adsStudioStartupLoading()'), true);
    assert.ok(!actions('adreq_stopped').includes('archive') && !actions('adreq_draft').includes('archive'));
    // The load brings the renewed plan and redraws: the button is back.
    customer({ plan: 'active' });
    assert.ok(actions('adreq_stopped').includes('archive') && actions('adreq_draft').includes('archive'));
  });

  await check('an active plan still offers Archive and Delete draft, and the sheet opens (unchanged)', () => {
    customer({ plan: 'active' });
    assert.equal(run('adsStudioCanUse()'), true);
    assert.deepEqual(actions('adreq_draft'), ['edit', 'archive']);
    assert.deepEqual(actions('adreq_stopped'), ['archive']);
    assert.deepEqual(actions('adreq_settled'), ['archive', 'ask']);
    assert.deepEqual(actions('adreq_rejected'), ['archive']);
    const draft = detail('adreq_draft');
    assert.ok(draft.includes('data-testid="studio-ad-action-archive"') && draft.includes('Delete draft'));
    const stopped = detail('adreq_stopped');
    assert.ok(stopped.includes(`studioAdsSheet('archive', 'adreq_stopped', this)`) && stopped.includes('<span>Archive</span>'));
    assert.equal(openSheet('archive', 'adreq_stopped'), true);
    assert.equal(appended.length, 1);
    assert.ok(appended[0].html.includes('data-testid="studio-sheet-archive"'));
    run('studioAdsCloseSheet()');
  });

  await check('a staff reviewer without a plan (the server exempts reviewers) keeps Archive on their own request (unchanged)', () => {
    customer({ role: 'reviewer' });
    assert.equal(run("hasSubscription('ad_maker')"), false, 'no plan');
    assert.equal(run('adsStudioCanUse()'), true, 'reviewers need no plan, as on the server');
    assert.ok(actions('adreq_stopped').includes('archive'));
  });

  if (failed) { console.log(`\n${failed} check(s) failed`); process.exit(1); }
  console.log('\nall checks passed');
  process.exit(0);
})();
