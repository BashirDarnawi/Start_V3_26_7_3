#!/usr/bin/env node
/**
 * Bug hunt round 5, src/15d0-meta-ads-core.js (Meta Insights: remaining budget of the active ads).
 *
 * #63 A budget shared by several ads was counted once per ad. The server copies the ad set's budget (the
 *     campaign's for a campaign budget) onto every ad row and stores metaTotalRemainingBudgetMinor as that
 *     budget minus THIS ad's spend, and metaAdsActiveRemainingSummary added that figure for every ACTIVE ad.
 *     Two ads in one $100 lifetime ad set with $30 and $20 spent showed $150.00 (badge, dialog headline and
 *     the account's row) where $50 was left. Each budget is now counted once, minus the spend of every linked
 *     ad under it (a paused one too), each Meta ad once even when two live rows link it (a parked duplicate).
 * #64 Remaining budgets of ad accounts in different currencies were added into one figure written in the first
 *     ad's currency: a USD account with $60 left and a EUR account with EUR 40 left showed "$100.00", and the
 *     EUR account's row "$40.00" (or everything in euros when the EUR ad came first). The summary now counts
 *     one currency (USD when any ad is known USD) and counts the ads in another or unknown currency apart
 *     (otherCurrency), so every figure it gives is in summary.currency.
 *
 * Loads the authoritative src/ fragments (the startup manifest, then the lazy meta-tools.js sources for the
 * dialog), never a generated bundle.
 *
 * Run: node scripts/bughunt/r5-15d0_meta_ads_core.test.js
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
function check(name, fn) {
  try {
    fn();
    console.log(`  PASS  ${name}`);
  } catch (error) {
    failures += 1;
    console.log(`  FAIL  ${name}\n        ${String(error && error.message || error).split('\n').join('\n        ')}`);
  }
}
const ESCAPE = "Security.escapeHtml = s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\"/g, '&quot;')";

// An Admin in server mode (the only one who sees Meta Insights), with the given ad rows.
function app(ads, { lazy = false } = {}) {
  const fx = loadBrowserSource();
  if (lazy) {
    for (const file of manifest.lazy['meta-tools.js']) {
      vm.runInContext(fs.readFileSync(path.join(root, 'src', file), 'utf8'), fx.sandbox, { filename: `src/${file}` });
    }
  }
  fx.run(ESCAPE);
  fx.sandbox.isCurrentUserAdmin = () => true;
  fx.sandbox.isServerModeEnabled = () => true;
  fx.state.ads = ads;
  return fx;
}
// A plain copy out of the sandbox (deepEqual compares prototypes).
const summaryOf = fx => JSON.parse(JSON.stringify(fx.sandbox.metaAdsActiveRemainingSummary()));
const badgeOf = fx => fx.sandbox.renderMetaInsightsHeaderButton(false);
// The Meta Insights dialog (lazy meta-tools.js renderer, unchanged by this fix), drawn into a held element.
function dialogOf(fx) {
  const modal = { innerHTML: '', setAttribute() {}, remove() {} };
  fx.sandbox.document.getElementById = id => (id === 'meta-insights-modal' ? modal : null);
  fx.run('metaInsightsUi.open = true');
  fx.sandbox.metaInsightsRenderModal();
  const html = String(modal.innerHTML);
  const start = html.indexOf('data-role="meta-active-remaining"');
  return html.slice(start, html.indexOf('data-role="meta-account-funds"'));
}

// One linked Meta ad row as the server stores it (server/meta_ads.py get_ad_snapshot): the budget is the ad
// set's (the campaign's for a campaign budget) and metaTotalRemainingBudgetMinor is it minus THIS ad's spend.
let seq = 0;
function metaAd(over = {}) {
  seq += 1;
  const total = over.metaTotalBudgetMinor ?? 10000;
  const spend = over.metaSpendMinor ?? 0;
  return {
    id: `ad${seq}`, metaAdId: `90000${seq}`, metaEffectiveStatus: 'ACTIVE', metaCurrency: 'USD',
    metaAdAccountId: '1001', metaAdAccountName: 'Main account', metaAdSetId: 'S1', metaCampaignId: 'C1',
    metaBudgetSource: 'adset', metaLifetimeBudgetMinor: total, metaTotalBudgetKind: 'lifetime',
    metaTotalBudgetMinor: total, metaSpendMinor: spend, metaTotalRemainingBudgetMinor: Math.max(total - spend, 0),
    ...over
  };
}

console.log('#63 a budget shared by several ads is counted once');
check('#63 two ads in one $100 lifetime ad set ($30 and $20 spent) leave $50, not $150', () => {
  const fx = app([metaAd({ metaSpendMinor: 3000 }), metaAd({ metaSpendMinor: 2000 })]);
  const summary = summaryOf(fx);
  assert.equal(summary.totalMinor, 5000);
  assert.equal(summary.count, 2, 'both ads are still counted as active ads');
  assert.deepEqual(summary.byAccount, [{ name: 'Main account', totalMinor: 5000, count: 2 }]);
});
check('#63 the Ads header badge shows $50.00 for those two ads', () => {
  const badge = badgeOf(app([metaAd({ metaSpendMinor: 3000 }), metaAd({ metaSpendMinor: 2000 })]));
  assert.ok(badge.includes('>$50.00</span>'), badge);
  assert.ok(badge.includes('Remaining for 2 active ad(s)'), badge);
});
check('#63 the Meta Insights headline and the account row show $50.00', () => {
  const html = dialogOf(app([metaAd({ metaSpendMinor: 3000 }), metaAd({ metaSpendMinor: 2000 })], { lazy: true }));
  assert.ok(html.includes('>$50.00</div>'), html);
  assert.ok(html.includes('>$50.00</span>'), html);
  assert.ok(!html.includes('$150.00'), html);
});
check('#63 a campaign budget shared by two ad sets is counted once', () => {
  const cbo = { metaBudgetSource: 'campaign', metaCampaignId: 'C9' };
  const summary = summaryOf(app([
    metaAd({ ...cbo, metaAdSetId: 'S1', metaSpendMinor: 3000 }),
    metaAd({ ...cbo, metaAdSetId: 'S2', metaSpendMinor: 2000 })
  ]));
  assert.equal(summary.totalMinor, 5000);
  assert.equal(summary.count, 2);
});
check('#63 a $10/day x 10 days ad set with $20 and $20 spent leaves $60, not $160', () => {
  const daily = { metaDailyBudgetMinor: 1000, metaLifetimeBudgetMinor: 0, metaTotalBudgetKind: 'estimated_daily', metaDurationDays: 10 };
  const summary = summaryOf(app([metaAd({ ...daily, metaSpendMinor: 2000 }), metaAd({ ...daily, metaSpendMinor: 2000 })]));
  assert.equal(summary.totalMinor, 6000);
});
check('#63 two fresh drafts of one ad set (nothing spent yet) show the budget once', () => {
  assert.equal(summaryOf(app([metaAd(), metaAd()])).totalMinor, 10000);
});
check('#63 a paused ad that spent from the same ad set comes off the budget too', () => {
  const summary = summaryOf(app([
    metaAd({ metaSpendMinor: 3000 }),
    metaAd({ metaSpendMinor: 2000, metaEffectiveStatus: 'PAUSED' })
  ]));
  assert.equal(summary.totalMinor, 5000);
  assert.equal(summary.count, 1, 'the paused ad is not an active ad');
});
check('#63 a Meta ad that two live rows link (a parked duplicate) has its spend taken off once', () => {
  // The server parks such twins ("Unlink one of them"); their one Meta ad spent its money once.
  const twin = metaAd({ metaSpendMinor: 3000 });
  assert.equal(summaryOf(app([twin, { ...twin, id: 'twin-row' }])).totalMinor, 7000, 'the twin of the counted ad');
  assert.equal(summaryOf(app([metaAd({ metaSpendMinor: 2000 }), twin, { ...twin, id: 'twin-row' }])).totalMinor, 5000,
    'the twin of a sibling ad');
  const paused = { ...twin, id: 'twin-row', metaEffectiveStatus: 'PAUSED' };
  assert.equal(summaryOf(app([paused, twin])).totalMinor, 7000, 'a stale paused twin listed first takes nothing more off');
});
check('#63 (guard) a deleted row or a receipt under the same ad set takes nothing off', () => {
  const summary = summaryOf(app([
    metaAd({ metaSpendMinor: 3000 }),
    metaAd({ metaSpendMinor: 2000, _deleted: true }),
    metaAd({ metaSpendMinor: 1000, recordType: 'receipt' })
  ]));
  assert.equal(summary.totalMinor, 7000);
});
check('#63 (guard) ads under separate budgets still add up', () => {
  const summary = summaryOf(app([
    metaAd({ metaAdSetId: 'S1', metaSpendMinor: 3000 }),
    metaAd({ metaAdSetId: 'S2', metaTotalBudgetMinor: 5000, metaSpendMinor: 1000 })
  ]));
  assert.equal(summary.totalMinor, 11000);
});
check('#63 (guard) older rows that name no ad set or campaign are never merged (unknown, not shared)', () => {
  const old = { metaAdSetId: undefined, metaCampaignId: undefined, metaBudgetSource: undefined };
  const summary = summaryOf(app([metaAd({ ...old, metaSpendMinor: 3000 }), metaAd({ ...old, metaSpendMinor: 2000 })]));
  assert.equal(summary.totalMinor, 15000);
});
check('#63 (guard) a lone ad keeps the figure the server stored for it', () => {
  assert.equal(summaryOf(app([metaAd({ metaTotalRemainingBudgetMinor: 3450 })])).totalMinor, 3450);
});

console.log('#64 one currency: EUR is never added to dollars or written as dollars');
const usdAd = () => metaAd({ metaAdSetId: 'S1', metaTotalBudgetMinor: 10000, metaSpendMinor: 4000 });
const eurAd = () => metaAd({ metaAdSetId: 'S2', metaCampaignId: 'C2', metaCurrency: 'EUR', metaAdAccountId: '2002',
  metaAdAccountName: 'Euro account', metaTotalBudgetMinor: 5000, metaSpendMinor: 1000 });
check('#64 a USD account and a EUR account: the dollar total holds only the dollars', () => {
  const summary = summaryOf(app([usdAd(), eurAd()]));
  assert.equal(summary.currency, 'USD');
  assert.equal(summary.totalMinor, 6000);
  assert.equal(summary.count, 1);
  assert.equal(summary.otherCurrency, 1, 'the EUR ad is counted apart');
  assert.deepEqual(summary.byAccount, [{ name: 'Main account', totalMinor: 6000, count: 1 }]);
});
check('#64 the order of the ads does not decide the currency', () => {
  const summary = summaryOf(app([eurAd(), usdAd()]));
  assert.equal(summary.currency, 'USD');
  assert.equal(summary.totalMinor, 6000);
  assert.equal(summary.otherCurrency, 1);
});
check('#64 the badge and the dialog never write the EUR money as dollars', () => {
  assert.ok(badgeOf(app([eurAd(), usdAd()])).includes('>$60.00</span>'));
  const html = dialogOf(app([usdAd(), eurAd()], { lazy: true }));
  assert.ok(html.includes('>$60.00</div>'), html);
  assert.ok(!html.includes('$100.00') && !html.includes('$40.00') && !html.includes('€'), html);
});
check('#64 a draft whose currency is not known yet is not counted as dollars', () => {
  const draft = metaAd({ metaAdSetId: 'S3', metaCurrency: '', metaTotalBudgetMinor: 7000 });
  const summary = summaryOf(app([usdAd(), draft]));
  assert.equal(summary.totalMinor, 6000);
  assert.equal(summary.count, 1);
  assert.equal(summary.otherCurrency, 1);
});
check('#64 (guard) ads that are all in EUR show their total in EUR', () => {
  const second = metaAd({ metaAdSetId: 'S4', metaCampaignId: 'C4', metaCurrency: 'EUR', metaAdAccountId: '2002',
    metaAdAccountName: 'Euro account', metaTotalBudgetMinor: 3000, metaSpendMinor: 0 });
  const summary = summaryOf(app([eurAd(), second]));
  assert.equal(summary.currency, 'EUR');
  assert.equal(summary.totalMinor, 7000);
  assert.equal(summary.otherCurrency, 0);
});
check('#64 (guard) an open-ended ad is still listed apart whatever its currency', () => {
  const open = metaAd({ metaAdSetId: 'S5', metaCurrency: 'EUR', metaLifetimeBudgetMinor: 0, metaTotalBudgetMinor: 0,
    metaTotalRemainingBudgetMinor: 0, metaDailyBudgetMinor: 500, metaTotalBudgetKind: 'open_ended' });
  const summary = summaryOf(app([usdAd(), open]));
  assert.equal(summary.openEnded, 1);
  assert.equal(summary.totalMinor, 6000);
  assert.equal(summary.currency, 'USD');
});

if (failures) {
  console.log(`\n${failures} check(s) failed`);
  process.exit(1);
}
console.log('\nAll checks passed');
