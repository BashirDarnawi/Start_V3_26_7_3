#!/usr/bin/env node
/**
 * Bug hunt round 5, src/16-actions-io.js.
 *
 * 66. Reconciliation card: render()'s generic restore (src/12-views.js) puts a tick back on a redrawn card
 *     whatever its remaining amount is now. captureReconciliationEdits skipped a card whose spend was not
 *     typed, and returned early when the redraw emitted another spend, so a tick made for "$20 comes back"
 *     stayed on $18 after a Meta sync, and Save posted a fresh "customer informed" for an amount nobody told
 *     the customer. A tick render() puts back now stays only on the remaining amount the user saw.
 * 67. Local mode: stopping an old Not Paid ad whose debt is held only in dueAmountToUseLYD at a trusted ad
 *     rate read only dueAmountToUseUSD (0). The receipt kept the whole debt while the toast and the customer
 *     balance said the rest came back, the baseline froze dueLegacy 0 so no correction could release it,
 *     and marking the receipt Paid was then refused. The stop now reads the debt as the readers and the
 *     server's stop do: its dollars, else its dinars at the ad's trusted rate.
 *
 * Loads the authoritative src/ files (the main manifest), never the generated bundles.
 *
 * Run: node scripts/bughunt/r5-16_actions_io.test.js
 */
'use strict';
const assert = require('node:assert/strict');
const loadBrowserSource = require('../helpers/load-browser-source.js');

let failed = 0;
async function check(name, fn) {
  try {
    await fn();
    console.log(`ok - ${name}`);
  } catch (error) {
    failed += 1;
    console.log(`not ok - ${name}\n  ${String(error && error.message || error).split('\n').join('\n  ')}`);
  }
}
const plain = value => JSON.parse(JSON.stringify(value));

// ---------- 66: the reconciliation card around a live-sync redraw ----------

// The page of reconciliation cards: `live` is what getElementById finds; the container lists the spend inputs.
function reconFixture() {
  const fixture = loadBrowserSource();
  const { sandbox } = fixture;
  const page = { live: {} };
  sandbox.document.getElementById = id => page.live[id] || null;
  const container = {
    querySelectorAll: () => Object.values(page.live).filter(el => String(el.id || '').startsWith('reconciliation-spent-'))
  };

  // One card as renderReconciliationView draws it, from the same display state (getAdReconciliationDisplayState).
  const drawCard = ad => {
    const id = ad.id;
    const st = sandbox.getAdReconciliationDisplayState(ad);
    const spent = st.displaySpentUSD === null ? '' : st.displaySpentUSD.toFixed(2);
    const words = sandbox.reconciliationWords(st.remainingUSD, 'Customer', st.hasSavedSpend);
    return {
      [`reconciliation-spent-${id}`]: { id: `reconciliation-spent-${id}`, type: 'text', value: spent, defaultValue: spent },
      [`reconciliation-informed-${id}`]: {
        id: `reconciliation-informed-${id}`, type: 'checkbox',
        checked: st.informedApplies, defaultChecked: st.informedApplies,
        disabled: st.informedApplies || st.remainingUSD === null || st.remainingUSD <= 0
      },
      [`reconciliation-remaining-${id}`]: { textContent: st.remainingUSD === null ? '—' : sandbox.fmtUsd(st.remainingUSD) },
      [`reconciliation-result-${id}`]: { textContent: words[0], dataset: { customer: 'Customer' } },
      [`reconciliation-submit-label-${id}`]: { textContent: words[1], dataset: st.hasSavedSpend ? { saved: '1' } : {} },
      [`reconciliation-informed-help-${id}`]: { textContent: '' },
      [`reconciliation-submit-${id}`]: { disabled: false }
    };
  };
  const drawAll = () => Object.assign({}, ...fixture.state.ads.map(drawCard));

  // What render() does around the swap (src/12-views.js): note the dirty fields, redraw, put them back where
  // the default is unchanged, then run the reconciliation restore.
  const liveSyncRedraw = () => {
    const dirty = [];
    Object.values(page.live).forEach(el => {
      if (!el.id) return;
      if (el.type === 'checkbox') {
        if (el.checked !== el.defaultChecked) dirty.push({ id: el.id, checked: el.checked, defChecked: el.defaultChecked, kind: 'check' });
      } else if (el.value !== el.defaultValue) dirty.push({ id: el.id, value: el.value, def: el.defaultValue, kind: 'text' });
    });
    const restore = sandbox.captureReconciliationEdits(container);
    page.live = drawAll();
    dirty.forEach(s => {
      const el = page.live[s.id];
      if (!el) return;
      if (s.kind === 'check') { if (el.defaultChecked === s.defChecked) el.checked = s.checked; }
      else if (el.defaultValue === s.def) el.value = s.value;
    });
    restore();
  };
  const type = (id, text) => {
    page.live[`reconciliation-spent-${id}`].value = text;
    sandbox.updateReconciliationPreview(id);
  };
  const el = id => page.live[id];
  // The exact reading confirmStopAd makes of the box.
  const saveWouldConfirm = id => {
    const box = el(`reconciliation-informed-${id}`);
    return box.checked === true && box.disabled !== true;
  };
  // What the real Save sends to the server (server mode), stopped right after the request is built.
  const saveBody = async id => {
    const bodies = [];
    sandbox.isServerModeEnabled = () => true;
    sandbox.apiStopAd = async (adId, body) => { bodies.push(body); throw new Error('stop here'); };
    await sandbox.confirmStopAd(id, 'reconciliation');
    return bodies[0];
  };
  return { ...fixture, page, drawAll, liveSyncRedraw, type, el, saveWouldConfirm, saveBody };
}

// A finished Meta-linked ad whose spend is prefilled from Meta (budget $50).
const metaAd = (spendMinor, extra = {}) => ({
  id: 'm1', recordType: 'ad', customerId: 'c1', creatorId: 'admin', status: 'Active', amountUSD: 50,
  startDate: '2026-11-01T00:00:00.000Z', endDate: '2026-11-10T00:00:00.000Z',
  metaAdId: '222222222222222', metaCurrency: 'USD', metaSyncedAt: '2026-11-11T09:00:00Z',
  metaTotalBudgetMinor: 5000, metaSpendMinor: spendMinor, _lastModified: 7, ...extra
});

// ---------- 67: local-mode stop of an old dinar-only debt at a trusted rate ----------

// An In-Shop Not Paid ad from before dueAllocations: its $10 debt lives only in dueAmountToUseLYD (50 at rate 5).
const lydShopAd = (extra = {}) => ({
  id: 'ad_shop', recordType: 'ad', status: 'Active', customerId: 'c1', creatorId: 'admin',
  amountUSD: 10, paymentStatus: 'not_paid', isPaid: false, collectionMethod: 'in_shop', receiptId: 'rShop',
  dueAllocations: [], dueAmountToUseUSD: 0, dueAmountToUseLYD: 50, exchangeRate: 5,
  startDate: '2026-09-01T00:00:00.000Z', endDate: '2026-09-10T00:00:00.000Z', _lastModified: 2, ...extra
});
const shopReceipt = () => ({
  id: 'rShop', recordType: 'receipt', status: 'Not Paid', isPaid: false, customerId: 'c1', amountUSD: 10, amountLocal: 50,
  exchangeRate: 5, statusDetail: { notPaidCollection: 'office' }, deliveryStatus: 'Office', _lastModified: 3
});

// Local mode (the server is never asked) with the Stop dialog and Reconciliation inputs the code reads
// (the harness of scripts/bughunt/local-stop-legacy.test.js).
function stopFixture({ ads, receipts, migrate = false }) {
  const fixture = loadBrowserSource();
  const { sandbox, state, run } = fixture;
  run("Security.escapeHtml = s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\"/g, '&quot;')");
  state.serverMode = false;
  state.customers = [{ id: 'c1', name: 'Customer', balance: 0, _lastModified: 1 }];
  state.receipts = receipts;
  state.ads = ads;
  if (migrate) sandbox.migrateOldDataFormats({ records: state, collections: ['ads'], persist: false, numberRecords: false });
  const nodes = { 'stop-ad-customer-informed': { checked: false, disabled: false }, 'stop-ad-submit': { disabled: false } };
  const setSpent = value => {
    nodes['stop-ad-spent'] = { value: String(value) };
    for (const ad of state.ads) {
      nodes[`reconciliation-spent-${ad.id}`] = { value: String(value) };
      nodes[`reconciliation-informed-${ad.id}`] = { checked: false, disabled: false };
    }
  };
  sandbox.document.getElementById = id => nodes[id] || null;
  const notes = [];
  sandbox.showNotification = (title, message, type) => notes.push({ title, message, type });
  const ad = id => state.ads.find(row => row.id === id);
  const committedMinor = (adId, receiptId) => sandbox._localAdCommittedMinor(ad(adId), receiptId);
  const dueLeft = receiptId => sandbox.getDeliveryReceiptDueUsage(receiptId).remainingDueUSD;
  const stop = async (adId, spent, source) => {
    setSpent(spent);
    await sandbox.confirmStopAd(adId, source);
    return ad(adId);
  };
  return { ...fixture, notes, ad, committedMinor, dueLeft, stop };
}

(async () => {
  await check('#66: an untyped Meta-prefilled card: a sync that changes the spend drops the tick made for the old remainder', async () => {
    const t = reconFixture();
    t.state.ads = [metaAd(3000)];
    t.page.live = t.drawAll();
    assert.equal(t.el('reconciliation-remaining-m1').textContent, t.sandbox.fmtUsd(20));
    assert.equal(t.el('reconciliation-informed-m1').disabled, false, 'drawn open: $20 comes back');
    t.el('reconciliation-informed-m1').checked = true;  // told the customer "$20 comes back", typed nothing

    t.state.ads = [metaAd(3200, { _lastModified: 8 })];  // the Meta sync revised the ended ad's spend
    t.liveSyncRedraw();

    assert.equal(t.el('reconciliation-spent-m1').value, '32.00');
    assert.equal(t.el('reconciliation-remaining-m1').textContent, t.sandbox.fmtUsd(18));
    assert.equal(t.el('reconciliation-submit-label-m1').textContent, `Save and return ${t.sandbox.fmtUsd(18)}`);
    assert.equal(t.el('reconciliation-informed-m1').disabled, false, 'the box stays open for a new tick');
    assert.equal(t.saveWouldConfirm('m1'), false, 'before: the $20 tick stayed on $18');
    const body = await t.saveBody('m1');
    assert.equal(body.spentMinorUSD, 3200);
    assert.equal(body.customerInformed, false, 'before: Save recorded "customer informed" for $18');
  });

  await check('#66: a typed spend the redraw replaces (it wins) drops the tick made for the typed remainder', async () => {
    const t = reconFixture();
    t.state.ads = [metaAd(2500)];
    t.page.live = t.drawAll();
    t.type('m1', '30');
    assert.equal(t.el('reconciliation-remaining-m1').textContent, t.sandbox.fmtUsd(20));
    t.el('reconciliation-informed-m1').checked = true;

    t.state.ads = [metaAd(2800, { _lastModified: 8 })];
    t.liveSyncRedraw();

    assert.equal(t.el('reconciliation-spent-m1').value, '28.00', 'the emitted spend wins over the typed text');
    assert.equal(t.el('reconciliation-remaining-m1').textContent, t.sandbox.fmtUsd(22));
    assert.equal(t.saveWouldConfirm('m1'), false, 'before: the $20 tick stayed on $22');
    assert.equal((await t.saveBody('m1')).customerInformed, false);
  });

  await check('#66: an untyped card whose budget changed under the tick drops it', async () => {
    const t = reconFixture();
    t.state.ads = [metaAd(3000)];
    t.page.live = t.drawAll();
    t.el('reconciliation-informed-m1').checked = true;

    t.state.ads = [metaAd(3000, { amountUSD: 60, metaTotalBudgetMinor: 6000, _lastModified: 8 })];
    t.liveSyncRedraw();

    assert.equal(t.el('reconciliation-spent-m1').value, '30.00', 'same spend');
    assert.equal(t.el('reconciliation-remaining-m1').textContent, t.sandbox.fmtUsd(30));
    assert.equal(t.saveWouldConfirm('m1'), false, 'the customer was told $20, not $30');
  });

  await check('#66: a saved confirmation shown for a typed spend never becomes a fresh tick on the redrawn remainder', async () => {
    const t = reconFixture();
    // $10 confirmed at a saved $40; Meta now says $45, so the card shows $5 and the old confirmation is stale.
    t.state.ads = [metaAd(4500, { spentUSD: 40, remainingCustomerInformed: true, remainingCustomerInformedAt: '2026-11-11T10:00:00Z' })];
    t.page.live = t.drawAll();
    assert.equal(t.el('reconciliation-informed-m1').checked, false, 'drawn stale, open');
    t.type('m1', '40');
    assert.equal(t.el('reconciliation-informed-m1').checked, true, 'the saved $10 confirmation applies again');
    assert.equal(t.el('reconciliation-informed-m1').disabled, true);

    t.state.ads = [{ ...t.state.ads[0], metaSpendMinor: 4600, _lastModified: 8 }];
    t.liveSyncRedraw();

    assert.equal(t.el('reconciliation-remaining-m1').textContent, t.sandbox.fmtUsd(4));
    assert.equal(t.saveWouldConfirm('m1'), false, 'before: render() ticked the open box, a confirmation nobody gave for $4');
  });

  await check('#66 control: a tick on a card the redraw did not change stays, and Save sends it', async () => {
    const t = reconFixture();
    const other = { ...metaAd(1000), id: 'm2' };
    t.state.ads = [metaAd(3000), other];
    t.page.live = t.drawAll();
    t.el('reconciliation-informed-m1').checked = true;

    t.state.ads = [metaAd(3000), { ...other, metaSpendMinor: 1500, _lastModified: 9 }];  // only the other card changed
    t.liveSyncRedraw();

    assert.equal(t.el('reconciliation-remaining-m1').textContent, t.sandbox.fmtUsd(20));
    assert.equal(t.saveWouldConfirm('m1'), true, 'the remaining amount is the one the customer was told');
    assert.equal((await t.saveBody('m1')).customerInformed, true);
  });

  await check('#66 control: a redraw that confirms the box itself (a colleague saved it) is left as drawn', async () => {
    const t = reconFixture();
    t.state.ads = [metaAd(3000)];
    t.page.live = t.drawAll();
    t.el('reconciliation-informed-m1').checked = true;
    t.state.ads = [metaAd(3200, { spentUSD: 32, remainingCustomerInformed: true, _lastModified: 9 })];
    t.liveSyncRedraw();
    assert.equal(t.el('reconciliation-informed-m1').checked, true);
    assert.equal(t.el('reconciliation-informed-m1').disabled, true);
  });

  for (const migrate of [false, true]) {
    for (const source of ['modal', 'reconciliation']) {
      await check(`#67: a local stop at $4 of a $10 dinar-only debt returns $6 to the receipt (${source}${migrate ? ', after migrateOldDataFormats' : ''})`, async () => {
        const t = stopFixture({ ads: [lydShopAd()], receipts: [shopReceipt()], migrate });
        assert.equal(t.sandbox.getAdUnpricedLydDebtReceiptId(t.ad('ad_shop')), '', 'a trusted rate: no old-debt dialog');
        assert.equal(t.committedMinor('ad_shop', 'rShop'), 1000, 'the readers hold $10 on the receipt');
        const saved = await t.stop('ad_shop', '4', source);
        assert.equal(saved.spentUSD, 4);
        assert.equal(saved.dueAmountToUseUSD, 4, 'before: 0');
        assert.equal(saved.dueAmountToUseLYD, 0, 'before: the 50 LYD stayed');
        assert.equal(t.committedMinor('ad_shop', 'rShop'), 400, 'before: the receipt still held the whole $10');
        assert.equal(t.dueLeft('rShop'), 6);
        assert.equal(t.state.customers[0].balance, 6);
        assert.ok(t.notes.some(n => n.type === 'success' && n.message.includes('$6.00 returned')), JSON.stringify(t.notes));
        assert.equal(saved.stopAllocationBaseline.dueLegacy, 10, 'before: the baseline froze dueLegacy 0');
        assert.doesNotThrow(() => t.sandbox.planLocalReceiptPaidAdUpdates('rShop'), 'before: marking the receipt Paid was refused');
      });
    }
  }

  await check('#67: later corrections re-plan from the $10 debt (4 -> 2 -> 5), as the server does', async () => {
    const t = stopFixture({ ads: [lydShopAd()], receipts: [shopReceipt()] });
    await t.stop('ad_shop', '4');
    let saved = await t.stop('ad_shop', '2');
    assert.equal(saved.dueAmountToUseUSD, 2, 'before: nothing moved');
    assert.equal(t.committedMinor('ad_shop', 'rShop'), 200);
    assert.equal(t.state.customers[0].balance, 8);
    saved = await t.stop('ad_shop', '5');
    assert.equal(saved.dueAmountToUseUSD, 5);
    assert.equal(t.committedMinor('ad_shop', 'rShop'), 500);
    assert.equal(t.state.customers[0].balance, 5);
  });

  await check('#67: a first stop at the whole budget keeps the debt, and a correction to $4 releases $6 of it', async () => {
    const t = stopFixture({ ads: [lydShopAd()], receipts: [shopReceipt()] });
    let saved = await t.stop('ad_shop', '10');
    assert.equal(t.committedMinor('ad_shop', 'rShop'), 1000, 'all of it was spent: the whole debt stays');
    assert.equal(saved.stopAllocationBaseline.dueLegacy, 10, 'before: dueLegacy 0');
    saved = await t.stop('ad_shop', '4');
    assert.equal(saved.dueAmountToUseUSD, 4);
    assert.equal(saved.dueAmountToUseLYD, 0);
    assert.equal(t.committedMinor('ad_shop', 'rShop'), 400, 'before: the receipt still held $10');
    assert.equal(t.state.customers[0].balance, 6);
    assert.ok(t.state.logs.some(row => row.resourceId === 'rShop' && /^Ad ad_shop updated - returned additional \$6\.00 to delivery receipt due balance$/.test(row.description)),
      JSON.stringify(t.state.logs.map(row => row.description)));
  });

  await check('#67 control: a paid ad\'s stale LYD half that no receipt carries stays out of the stop', async () => {
    const paid = {
      id: 'ad_paid', recordType: 'ad', status: 'Active', customerId: 'c1', creatorId: 'admin', amountUSD: 100,
      paymentStatus: 'paid', isPaid: true, receiptId: 'r1', receiptAllocations: [{ receiptId: 'r1', amountUSD: 100 }],
      dueAllocations: [], mergedPaidAllocations: [], dueAmountToUseUSD: 0, dueAmountToUseLYD: 50, exchangeRate: 5, _lastModified: 2
    };
    const t = stopFixture({ ads: [paid], receipts: [{ id: 'r1', recordType: 'receipt', status: 'Paid', isPaid: true, customerId: 'c1', amountUSD: 500, _lastModified: 3 }] });
    const saved = await t.stop('ad_paid', '40');
    assert.deepEqual(plain(saved.receiptAllocations), [{ receiptId: 'r1', amountUSD: 40 }]);
    assert.equal(t.state.customers[0].balance, 60);
    assert.equal(saved.stopAllocationBaseline.dueLegacy, 0);
    assert.equal(saved.dueAmountToUseUSD, 0, 'no debt is written for a paid ad');
  });

  await check('#67 control: a rowless dollar debt keeps its arithmetic (stop at $6 of $10 keeps $6)', async () => {
    const t = stopFixture({ ads: [lydShopAd({ dueAmountToUseUSD: 10, dueAmountToUseLYD: 0 })], receipts: [shopReceipt()] });
    const saved = await t.stop('ad_shop', '6');
    assert.equal(saved.dueAmountToUseUSD, 6);
    assert.equal(t.committedMinor('ad_shop', 'rShop'), 600);
    assert.equal(t.state.customers[0].balance, 4);
    assert.equal(saved.stopAllocationBaseline.dueLegacy, 10);
  });

  if (failed) {
    console.log(`\n${failed} check(s) failed`);
    process.exit(1);
  }
  console.log('\nall checks passed');
})().catch(error => {
  console.error(error);
  process.exit(1);
});
