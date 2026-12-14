#!/usr/bin/env node
/**
 * Bug hunt round 5 cross-file review, src/15d-meta-ads.js (the lazy Meta Insights dialog).
 *
 * #19 Meta Insights drew only the first of the server's notes on the active-pages count (stats.notes[0]).
 *     Round 5 made the server put its capped-scan note ("Meta has more ads with spend than one refresh
 *     reads, ...") first, so an office with one account over the read cap AND spend in another currency
 *     (an allowed EUR account) saw the capped note and was never told that the EUR spend was left out of
 *     the count. Every note the server sends (it sends at most 5) is now drawn, in the server's order, each
 *     in English or in Arabic.
 *
 * Opens the dialog through its real opener (openMetaInsightsModalNow) with only the two API calls stubbed.
 * Loads the authoritative src/ fragments (the startup manifest, then the lazy meta-tools.js sources), never a
 * generated bundle.
 *
 * Run: node scripts/bughunt/r5x-15d_meta_ads.test.js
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
// The real Security.escapeHtml needs a DOM (textContent -> innerHTML); this does the same for &, <, >, " and '.
const escapeHtml = s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
const ARABIC = /[؀-ۿ]/;
const NOTE_LINE = '<div class="mt-2 text-xs text-slate-500">';

// The two notes server/meta_ads.py _compute_partner_page_stats can send today, in its order.
const CAPPED = "Meta has more ads with spend than one refresh reads, so some spend is not counted and the count may be lower than Meta's.";
const EUR = 'Spend in EUR was excluded (the Meta partner metric counts USD).';

// What GET /api/meta-ads/partner-pages returns (server/meta_ads.py _public_partner_stats).
function partnerStats(over = {}) {
  return {
    computedAt: '2026-12-11T09:00:00Z', windowDays: 90, currency: 'USD', thresholdMinor: 10000, targetCount: 500,
    qualifiedCount: 2,
    pages: [
      { pageId: '111', pageName: 'Shop one', spendMinor: 25000, qualified: true },
      { pageId: '222', pageName: 'Shop two', spendMinor: 12000, qualified: true },
      { pageId: '333', pageName: 'Shop three', spendMinor: 4000, qualified: false }
    ],
    unmatchedAdCount: 0, unmatchedSpendMinor: 0, accountErrors: [], notes: [], accountsScanned: 2,
    ...over
  };
}

// An Admin in server mode opens Meta Insights; the server answers with `stats`. Returns the drawn dialog.
async function openInsights(stats, { language = 'en' } = {}) {
  const fx = loadBrowserSource();
  for (const file of manifest.lazy['meta-tools.js']) {
    vm.runInContext(fs.readFileSync(path.join(root, 'src', file), 'utf8'), fx.sandbox, { filename: `src/${file}` });
  }
  const { sandbox, state, run } = fx;
  sandbox.__escapeHtml = escapeHtml;
  run('Security.escapeHtml = s => __escapeHtml(s)');
  sandbox.console = { ...sandbox.console, error() {}, warn() {} };
  state.language = language;
  state.ads = [];
  sandbox.isCurrentUserAdmin = () => true;
  sandbox.isServerModeEnabled = () => true;
  // A body that keeps its nodes, so every redraw lands in the one dialog element.
  const nodes = new Map();
  sandbox.document.getElementById = id => nodes.get(id) || null;
  sandbox.document.body.appendChild = node => {
    nodes.set(node.id, node);
    node.remove = () => { if (nodes.get(node.id) === node) nodes.delete(node.id); };
    return node;
  };
  const calls = [];
  sandbox.apiMetaPartnerPages = async refresh => { calls.push(`partner-pages${refresh ? '/refresh' : ''}`); return stats; };
  sandbox.apiMetaAccountFunds = async () => ({ accounts: [], fetchedAt: '2026-12-11T09:00:00Z' });
  sandbox.openMetaInsightsModalNow();
  await settleAll();
  assert.deepEqual(calls, ['partner-pages'], 'the dialog read the active-pages figures once');
  assert.equal(run('metaInsightsUi.loading'), false, 'the load finished');
  const modal = nodes.get('meta-insights-modal');
  assert.ok(modal, 'Meta Insights is open');
  const html = String(modal.innerHTML || '');
  const start = html.indexOf('data-role="meta-active-pages"');
  assert.ok(start >= 0, 'the active-pages card is drawn');
  const section = html.slice(start);
  assert.ok(section.includes('>2</span>'), 'the active-pages count is drawn');
  return { ...fx, html, section };
}

// The note lines of the active-pages card, in the order they are drawn. Only the older-ads line (drawn when
// unmatchedAdCount is above 0) shares this class, so with the fixture's 0 these are the notes alone.
const noteLines = section => section.split(NOTE_LINE).slice(1).map(part => part.slice(0, part.indexOf('</div>')));

async function bug19() {
  console.log('#19 Meta Insights draws every note the server sends');
  await check('#19 [en] an account over the read cap and an allowed EUR account: both notes are shown, the capped one first', async () => {
    const { section } = await openInsights(partnerStats({ notes: [CAPPED, EUR] }));
    assert.deepEqual(noteLines(section), [escapeHtml(CAPPED), escapeHtml(EUR)], 'both notes, in the server\'s order');
  });
  await check('#19 [ar] the same two notes are both shown, each in Arabic, never "USD"', async () => {
    const { sandbox, section } = await openInsights(partnerStats({ notes: [CAPPED, EUR] }), { language: 'ar' });
    const capped = sandbox.metaInsightsNoteText(CAPPED, true);
    const eur = sandbox.metaInsightsNoteText(EUR, true);
    assert.ok(ARABIC.test(capped) && ARABIC.test(eur) && eur.includes('EUR'), 'both notes have Arabic text that keeps the currency code');
    const lines = noteLines(section);
    assert.deepEqual(lines, [escapeHtml(capped), escapeHtml(eur)], 'both Arabic notes, in the server\'s order');
    assert.ok(lines.every(line => !line.includes('USD')), 'no Arabic note line says USD');
    assert.ok(!section.includes(escapeHtml(CAPPED)) && !section.includes(EUR), 'the English originals are not shown');
  });
  await check('#19 every note the server sends (at most 5) is drawn in its order, each on its own line', async () => {
    const notes = [CAPPED, 'Spend in EUR, GBP was excluded (the Meta partner metric counts USD).', 'A third note.', 'A fourth note.', 'A fifth note.'];
    const { section } = await openInsights(partnerStats({ notes }));
    assert.deepEqual(noteLines(section), notes.map(escapeHtml));
  });
  for (const language of ['en', 'ar']) {
    await check(`#19 [${language}] a later note is escaped like the first: stored text never becomes markup`, async () => {
      const hostile = 'Spend in <img src=x onerror=alert(1)> & "Z" was excluded (the Meta partner metric counts USD).';
      const { sandbox, section } = await openInsights(partnerStats({ notes: [CAPPED, hostile] }), { language });
      assert.ok(!section.includes('<img'), 'no tag from the note reaches the dialog');
      const expected = escapeHtml(sandbox.metaInsightsNoteText(hostile, language === 'ar'));
      assert.ok(expected.includes('&lt;img'), expected);
      assert.deepEqual(noteLines(section), [escapeHtml(sandbox.metaInsightsNoteText(CAPPED, language === 'ar')), expected]);
    });
  }
  await check('#19 an empty entry draws no blank line and does not hide the note after it', async () => {
    const { section } = await openInsights(partnerStats({ notes: ['', EUR] }));
    assert.deepEqual(noteLines(section), [escapeHtml(EUR)]);
  });
  await check('#19 the older-ads line still comes after all the notes', async () => {
    const { section } = await openInsights(partnerStats({ notes: [CAPPED, EUR], unmatchedAdCount: 7 }));
    const lines = noteLines(section);
    assert.equal(lines.length, 3, JSON.stringify(lines));
    assert.deepEqual(lines.slice(0, 2), [escapeHtml(CAPPED), escapeHtml(EUR)]);
    assert.ok(lines[2].startsWith('7 older ad(s) still being analyzed'), lines[2]);
  });

  console.log('#19 unchanged');
  for (const language of ['en', 'ar']) {
    await check(`#19 unchanged [${language}]: the pre-round-5 answer (the excluded-currency note alone) is shown as before`, async () => {
      const { sandbox, section } = await openInsights(partnerStats({ notes: [EUR] }), { language });
      assert.deepEqual(noteLines(section), [escapeHtml(sandbox.metaInsightsNoteText(EUR, language === 'ar'))]);
    });
  }
  await check('#19 unchanged: no notes, an older answer without the field, or a junk field draws no note line', async () => {
    const without = partnerStats();
    delete without.notes;
    for (const stats of [partnerStats({ notes: [] }), without, partnerStats({ notes: null }), partnerStats({ notes: 'Spend in EUR' })]) {
      const { section } = await openInsights(stats);
      assert.deepEqual(noteLines(section), [], JSON.stringify(stats.notes));
    }
  });
}

(async () => {
  await bug19();
  if (failures) {
    console.log(`\n${failures} check(s) failed`);
    process.exit(1);
  }
  console.log('\nall checks passed');
})().catch(error => {
  console.error(error);
  process.exit(1);
});
