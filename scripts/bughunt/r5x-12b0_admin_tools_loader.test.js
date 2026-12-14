#!/usr/bin/env node
// Bug hunt round 5 cross-file review (r5x), src/12b0-admin-tools-loader.js and its partner gate in
// src/16b-old-lyd-debt.js, run against the authoritative src/ fragments (the startup manifest, then the
// admin-tools lazy files, where the old-debt dialog ships).
//
// #11 Round 5 (#35) moved the Edit Ad gates (editAd, the Ads table, refunds) to the server's creator
//     order: createdBy (the created_by column) first, then creatorId. The old-debt dialog's two gates
//     still read creatorId first: resolveAdOldLydDebt (12b0, startup) and resolveAdOldLydDebtNow (16b).
//     On an old ad whose stored creatorId is stale (created_by u1, data creatorId u9: the shape
//     server/test_legacy_ad_creator.py builds) and that still owes a dinar-only debt, a Sales Agent
//     (ads.editOwn, not ads.edit) who IS its creator could open Edit Ad, yet when the server refused the
//     Not Paid save for the old debt, the dialog never ran: no bundle, no quote, only the generic refusal.
//     POST /api/ads/{id}/legacy-lyd-debt reads created_by first (server/legacy_lyd_debt.py) and would
//     have accepted u1. The other way round, u9 got the dialog and then the server's 403. Both gates now
//     read createdBy || creatorId, as the server does; an ad with no createdBy still falls back to creatorId.
//     The Edit Ad notice's "Set old debt rate" button (src/15-modals.js, swapped by that file's fixer) is
//     checked too: it is u1's other way into the dialog, through the 12b0 gate without force.
//
// Run: node scripts/bughunt/r5x-12b0_admin_tools_loader.test.js   (exits 1 when any check fails)
'use strict';

const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const loadBrowserSource = require('../helpers/load-browser-source.js');

const root = path.resolve(__dirname, '..', '..');
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'src', 'manifest.json'), 'utf8'));
const ESCAPE = "Security.escapeHtml = s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\"/g, '&quot;')";
const plain = value => JSON.parse(JSON.stringify(value));
// The server's refusal of a stop or a Not Paid edit while the old debt has no rate (R1, server/legacy_lyd_debt.py).
const R1 = "This ad's old LYD debt has no usable exchange rate; the office must set its rate on the ad first";

let failures = 0;
async function check(name, fn) {
  try {
    await fn();
    console.log(`  PASS  ${name}`);
  } catch (error) {
    failures += 1;
    console.log(`  FAIL  ${name}\n        ${String(error && error.stack || error).split('\n').slice(0, 6).join('\n        ')}`);
  }
}

// An office receipt: $100 = 500 LYD at rate 5, not paid yet.
const shopReceipt = () => ({
  id: 'R', recordType: 'receipt', customerId: 'c1', serialNumber: 'S-1', status: 'Not Paid', isPaid: false,
  amountUSD: 100, amountLocal: 500, exchangeRate: 5, deliveryStatus: 'Office', statusDetail: { notPaidCollection: 'office' },
  payments: [], transfers: [], _lastModified: 3
});
// The old ad: 50 LYD owed on receipt R, no dollar row, no USD mirror, no rate. The server's list and item reads
// set createdBy from the created_by column (u1) and leave the stale data.creatorId (u9) as it was.
const oldAd = (extra = {}) => ({
  id: 'adA', recordType: 'ad', customerId: 'c1', pageId: 'p1', createdBy: 'u1', creatorId: 'u9', status: 'Active', amountUSD: 10,
  paymentStatus: 'not_paid', isPaid: false, collectionMethod: 'in_shop', receiptId: 'R', linkedDeliveryReceiptId: '',
  receiptAllocations: [], dueAllocations: [], mergedPaidAllocations: [], dueAmountToUseUSD: 0, dueAmountToUseLYD: 50,
  startDate: '2026-11-01T00:00:00.000Z', endDate: '2026-11-08T00:00:00.000Z', editHistory: [], editCount: 0, _lastModified: 5, ...extra
});
// The ad after the server priced the debt at 5: one $10 due row on R, the dinar figure gone.
const pricedAd = (extra = {}) => oldAd({ dueAllocations: [{ receiptId: 'R', amountUSD: 10 }], dueAmountToUseUSD: 10, dueAmountToUseLYD: 0, _lastModified: 6, ...extra });
const entity = data => ({ id: data.id, data, lastModified: data._lastModified });
// The Sales Agent preset (src/04-permissions.js): own ads only, no ads.edit.
const salesAgent = id => ({ id, name: id, role: 'Employee', permissions: { ads: ['view', 'viewOwn', 'add', 'editOwn'] } });

// Server mode. lazy: also run the admin-tools lazy files (the real dialog); otherwise only the startup bundle.
function fixture({ lazy = false, user = salesAgent('u1'), ad = oldAd() } = {}) {
  const f = loadBrowserSource();
  const { sandbox, state, run } = f;
  if (lazy) for (const file of manifest.lazy['admin-tools.js']) run(fs.readFileSync(path.join(root, 'src', file), 'utf8'));
  run(ESCAPE);
  sandbox.console = { ...sandbox.console, error() {}, warn() {} };
  state.serverMode = true;
  state.language = 'en';
  state.defaultExchangeRate = 0;   // nothing may price an old debt by guessing
  state.currentUser = user;
  state.users = [user];
  state.customers = [{ id: 'c1', name: 'Customer One', balance: 0, _lastModified: 1 }];
  state.pages = [{ id: 'p1', name: 'Page', customerIds: ['c1'], metaPageId: '1234567890', _lastModified: 1 }];
  state.receipts = [shopReceipt()];
  state.ads = [ad];
  f.notes = [];
  sandbox.showNotification = (title, message, type) => f.notes.push({ title, message, type });
  f.prompts = [];
  f.confirms = [];
  f.answers = { prompt: [], confirm: [] };
  sandbox.appPrompt = async (message, value, kind) => { f.prompts.push({ message: String(message), kind }); return f.answers.prompt.length ? f.answers.prompt.shift() : null; };
  sandbox.appConfirm = async (message, kind) => { f.confirms.push({ message: String(message), kind }); return f.answers.confirm.length ? f.answers.confirm.shift() : false; };
  // POST /api/ads/{id}/legacy-lyd-debt, with the route's own permission rule (created_by first, then the
  // data's createdBy, then creatorId; ads.edit, or ads.editOwn on that creator).
  f.calls = [];
  sandbox.apiJson = async (url, options = {}) => {
    if (!String(url).includes('/legacy-lyd-debt')) throw new Error(`Unexpected request ${url}`);
    const body = plain(options.body || {});
    f.calls.push(body);
    const stored = oldAd();
    const creator = String(stored.createdBy || stored.creatorId || '');
    const actor = state.currentUser;
    const perms = (actor.permissions && actor.permissions.ads) || [];
    if (!(actor.role === 'Admin' || perms.includes('edit') || (perms.includes('editOwn') && creator === actor.id))) {
      throw Object.assign(new Error('Forbidden'), { status: 403 });
    }
    const quote = extra => ({
      action: 'price', releaseReason: null, reviewReason: null, receiptId: 'R', receiptLabel: 'S-1', receiptVisible: true,
      receiptPaid: false, receiptRate: 5, lydMinor: 5000, exchangeRate: null, pricedMinorUSD: null, recordMinorUSD: 0,
      recordedAs: 'due', capped: false, rateMismatch: false, budgetWillChange: false, budgetAfterEditMinorUSD: null,
      cannotBookAllowed: false, ...extra
    });
    if (body.mode === 'quote' && body.exchangeRate == null) return { committed: false, quote: quote({}), ad: null, replayed: false };
    if (body.mode === 'quote') return { committed: false, quote: quote({ exchangeRate: body.exchangeRate, pricedMinorUSD: 1000, recordMinorUSD: 1000 }), ad: null, replayed: false };
    return { committed: true, quote: quote({ exchangeRate: body.exchangeRate, pricedMinorUSD: 1000, recordMinorUSD: body.expectedRecordMinorUSD }), ad: entity(pricedAd()), replayed: false };
  };
  f.ad = () => state.ads.find(row => row && row.id === 'adA');
  return f;
}

// Startup bundle only: the press downloads admin-tools.js (counted), which brings resolveAdOldLydDebtNow.
function startupFixture(options) {
  const f = fixture(options);
  f.loads = 0;
  f.dialog = [];
  f.sandbox.ensureAdminToolsLoaded = async () => {
    f.loads += 1;
    f.sandbox.resolveAdOldLydDebtNow = async (adId, opts) => { f.dialog.push(`${adId}:${opts && opts.force}`); return 'price'; };
  };
  return f;
}

(async () => {
  console.log('Bug hunt r5x: src/12b0-admin-tools-loader.js (and the 16b gate)');

  await check('#11 12b0: the ad\'s created_by creator with ads.editOwn reaches the old-debt dialog although its data creatorId is stale', async () => {
    const f = startupFixture();
    assert.equal(f.sandbox.canActOnRecord('ads', 'edit', f.ad().createdBy || f.ad().creatorId), true, 'the Edit Ad gate (round 5) lets u1 in');
    const done = await f.sandbox.resolveAdOldLydDebt('adA', { force: true });
    assert.equal(f.loads, 1, 'the press never asked for the dialog\'s bundle (the gate read the stale creatorId u9)');
    assert.equal(f.dialog.join(), 'adA:true', 'the dialog did not run for this ad');
    assert.equal(done, 'price');
    assert.deepEqual(f.notes, []);
  });

  await check('#11 16b: resolveAdOldLydDebtNow asks the route for the quote and records the debt for that creator', async () => {
    const f = fixture({ lazy: true });
    f.answers.prompt.push('5');
    f.answers.confirm.push(true);
    const done = await f.sandbox.resolveAdOldLydDebtNow('adA', { force: true });
    assert.deepEqual(f.calls.map(call => call.mode), ['quote', 'quote', 'commit'], 'the dialog asked the route nothing (the gate read the stale creatorId u9)');
    assert.equal(done, 'price');
    assert.equal(f.prompts.length, 1, 'the rate question was not shown');
    assert.equal(f.calls[2].exchangeRate, 5);
    assert.equal(f.calls[2].expectedRecordMinorUSD, 1000);
    assert.equal(f.calls[2].expectedLastModified, 5);
    assert.deepEqual(plain(f.ad().dueAllocations), [{ receiptId: 'R', amountUSD: 10 }]);
    assert.equal(f.ad().dueAmountToUseLYD, 0);
    assert.ok(f.notes.some(n => n.type === 'success' && n.title === 'Old Debt Recorded'), JSON.stringify(f.notes));
    assert.ok(!f.notes.some(n => n.type === 'error'), JSON.stringify(f.notes));
  });

  await check('#11 the finding\'s path: u1\'s Not Paid Edit Ad save refused for the old debt opens the dialog, records the debt and reloads the form', async () => {
    const f = fixture({ lazy: true });
    f.answers.prompt.push('5');
    f.answers.confirm.push(true);
    f.state.activeModal = 'ad';
    f.state.modalData = f.ad();
    const sent = { ...f.ad() };
    f.sandbox.initAdFunding = () => {};
    let modalDraws = 0;
    f.sandbox.renderModal = () => { modalDraws += 1; };
    const refusal = Object.assign(new Error(R1), { status: 409 });
    const handled = await f.sandbox.handleOldLydDebtRefusalInAdForm(refusal, sent, () => f.state.activeModal === 'ad');
    assert.equal(handled, true, 'the refusal was left to the generic toast: the dialog never ran');
    assert.deepEqual(f.calls.map(call => call.mode), ['quote', 'quote', 'commit']);
    assert.equal(f.state.modalData._lastModified, 6, 'the open form did not get the priced ad');
    assert.equal(modalDraws, 1);
    assert.ok(f.notes.some(n => n.title === 'Ad Updated' && /recorded in dollars\. Check the funding and save again\./.test(n.message)), JSON.stringify(f.notes));
  });

  // The other way in: the Edit Ad notice's button (src/15-modals.js, same swap there) calls resolveAdOldLydDebt
  // without force, so the 12b0 gate also checks the ad still has the debt.
  await check('#11 the form\'s "Set old debt rate": u1 gets the button, and pressing it records the debt and reloads the form; u9 gets the notice only', async () => {
    const draw = f => {
      const made = [];
      const makeElement = f.sandbox.document.createElement;
      f.sandbox.document.createElement = tag => { const el = makeElement(tag); made.push(el); return el; };
      f.state.activeModal = 'ad';
      f.state.modalData = f.ad();
      f.sandbox.initAdFunding(f.state.modalData);
      f.sandbox.renderModal();
      f.sandbox.document.createElement = makeElement;
      return made.map(el => String(el.innerHTML || '')).join('\n');
    };
    const stale = draw(fixture({ lazy: true, user: salesAgent('u9') }));
    assert.ok(stale.includes('data-section="old-lyd-debt"'), 'no old-debt notice');
    assert.ok(!stale.includes('data-action="set-old-lyd-debt-rate"'), 'u9 (the stale creatorId) got the button');
    const f = fixture({ lazy: true });
    const html = draw(f);
    assert.ok(html.includes('data-action="set-old-lyd-debt-rate"') && html.includes('data-ad-id="adA"'), 'u1 got no "Set old debt rate" button');
    f.answers.prompt.push('5');
    f.answers.confirm.push(true);
    let modalDraws = 0;
    f.sandbox.initAdFunding = () => {};
    f.sandbox.renderModal = () => { modalDraws += 1; };
    await f.sandbox.setOldLydDebtRateFromForm('adA');
    assert.deepEqual(f.calls.map(call => call.mode), ['quote', 'quote', 'commit'], 'the press reached no dialog');
    assert.equal(f.state.modalData._lastModified, 6, 'the open form did not get the priced ad');
    assert.equal(modalDraws, 1);
    assert.ok(f.notes.some(n => n.title === 'Ad Updated' && /recorded in dollars/.test(n.message)), JSON.stringify(f.notes));
  });

  await check('#11 12b0: the stale creatorId (u9, ads.editOwn) is not sent to download a dialog the server refuses', async () => {
    const f = startupFixture({ user: salesAgent('u9') });
    assert.equal(await f.sandbox.resolveAdOldLydDebt('adA', { force: true }), false, 'u9 passed the gate (it read the stale creatorId)');
    assert.equal(f.loads, 0, 'u9 was sent to download the dialog');
    assert.deepEqual(f.dialog, []);
    assert.deepEqual(f.notes, [], `a toast was shown: ${JSON.stringify(f.notes)}`);
  });

  await check('#11 16b: the stale creatorId (u9, ads.editOwn) gets no quote request and no 403 toast from the route', async () => {
    const f = fixture({ lazy: true, user: salesAgent('u9') });
    assert.equal(await f.sandbox.resolveAdOldLydDebtNow('adA', { force: true }), false);
    assert.deepEqual(f.calls, [], 'the dialog asked the route, which refuses u9 (created_by is u1)');
    assert.deepEqual(f.notes, [], `a toast was shown: ${JSON.stringify(f.notes)}`);
    assert.equal(f.ad().dueAmountToUseLYD, 50, 'the record changed');
  });

  await check('#11 still: an ad with no createdBy falls back to creatorId, and a user without ads.edit(Own) on the ad gets nothing', async () => {
    const f = startupFixture({ user: salesAgent('u9'), ad: oldAd({ createdBy: undefined }) });
    assert.equal(await f.sandbox.resolveAdOldLydDebt('adA', { force: true }), 'price');
    assert.equal(f.loads, 1);
    const g = fixture({ lazy: true, user: salesAgent('u7'), ad: oldAd({ createdBy: undefined }) });
    assert.equal(await g.sandbox.resolveAdOldLydDebtNow('adA', { force: true }), false);
    assert.deepEqual(g.calls, []);
    const h = startupFixture({ user: { id: 'u1', name: 'u1', role: 'Employee', permissions: { ads: ['view', 'viewOwn', 'add'] } } });
    assert.equal(await h.sandbox.resolveAdOldLydDebt('adA', { force: true }), false);
    assert.equal(h.loads, 0);
  });

  if (failures) {
    console.log(`\n${failures} check(s) failed.`);
    process.exit(1);
  }
  console.log('\nAll checks passed.');
})().catch(error => { console.error(error); process.exit(1); });
