#!/usr/bin/env node
/**
 * Bug hunt group w14 (src-studio-82#1, src-studio-88#1, src-studio-88#2, lens-api-contract#2).
 *
 * 1. My ads: a second Confirm on a sheet opened again while the first run is still going joins that
 *    run (single flight). Each confirm used to attach its own outcome handler, so a success ran the
 *    "back to the list" navigation twice (Chromium lands on Home) and a refusal was shown twice
 *    (a toast and the open sheet's inline error).
 * 2. Desk: after a 409 the reloaded row was adopted as this user's success whenever its status equalled
 *    the decision sent (or Stopped, for a settlement), even when a colleague recorded it. Only this
 *    attempt (its operationId) or this user's own stamp is adopted now.
 *    The classic review and the classic staff Stop & refund (15c) had the same 409 adoption.
 * 3. Desk: the outcome box kept an earlier "Approved" from this session after the row moved on (Stopped).
 * 4. GET /api/collections/{collection}/{id} ignored include_media=false, so the builder's lean read
 *    downloaded every creative (then the full read downloaded them again).
 *
 * Loads the authoritative src/ files (startup manifest, then the lazy studio.js and studio-staff.js
 * lists), never the generated bundles. Run: node scripts/bughunt/studio-ads-desk-builder.test.js
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const loadBrowserSource = require('../helpers/load-browser-source.js');

const ROOT = path.resolve(__dirname, '..', '..');
const { sandbox, state, run } = loadBrowserSource();
const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'src', 'manifest.json'), 'utf8'));
for (const file of [...manifest.lazy['studio.js'], ...manifest.lazy['studio-staff.js']]) {
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'src', file), 'utf8'), sandbox, { filename: `src/${file}` });
}
run('Security').escapeHtml = value => (value === null || value === undefined ? '' : String(value)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;'));
state.language = 'en';
const notes = [];
sandbox.showNotification = (title, message, type) => { notes.push({ title: String(title || ''), message: String(message || ''), type }); };
sandbox.studioV2Rerender = () => {};

const results = [];
async function check(name, fn) {
  try {
    await fn();
    results.push(true);
    console.log(`  ok    ${name}`);
  } catch (error) {
    results.push(false);
    console.log(`  FAIL  ${name}\n        ${error && error.message ? error.message : error}`);
  }
}
function expect(condition, message) {
  if (!condition) throw new Error(message);
}
const ticks = async (n = 10) => { for (let i = 0; i < n; i++) await Promise.resolve(); };

// ------------------------------------------------------------------ My ads sheets (15k)

function fakeSheet() {
  const error = { textContent: '', hidden: true };
  const el = {
    isConnected: true, error,
    remove() { this.isConnected = false; },
    querySelectorAll: () => [],
    querySelector: selector => (selector === '.studio-ads-sheet-error' ? error : null),
    addEventListener() {}
  };
  return el;
}
let backToList = 0;
sandbox.studioAdsBackToList = () => { backToList += 1; };
sandbox.studioV2ReadAddress = () => ({});
sandbox.studioV2Route = () => ({ tab: 'campaigns', id: 'r_done' });
let settle = null;
sandbox.studioAdsArchiveOnce = () => new Promise(resolve => { settle = resolve; });
function openSheet(el) {
  Object.assign(run('_studioAdsSheet'), { kind: 'archive', id: 'r_done', el, opener: null });
}
function resetAds() {
  backToList = 0;
  notes.length = 0;
  run('_studioAdsRuns').clear();
  run('studioAdsCloseSheet()');
}

// ------------------------------------------------------------------ desk (15p)

const REQ = { id: 'r1', name: 'Shop ad', status: 'Submitted', createdBy: 'cust1', budgetMinorUSD: 5000, durationDays: 5,
  _lastModified: 100, submittedAt: '2026-11-01T10:00:00Z' };
let row = { ...REQ };
sandbox.findVisibleAdsStudioCampaign = id => (String(id) === row.id ? row : null);
sandbox.upsertAdsStudioEntity = entity => entity && entity.data;
sandbox.studioDeskPulseRefresh = () => {};
sandbox.getServerSessionIdentity = () => 'same';
sandbox.serverSessionIdentityChanged = () => false;
sandbox.studioDeskStopAsked = () => false;
sandbox.studioDeskStopBeforeRun = () => false;
let sentOperation = '';
let freshData = null;
sandbox.adsStudioApiReview = async (_id, _v, _decision, _note, operationId) => {
  sentOperation = operationId;
  const error = new Error('Only Submitted campaigns can be reviewed');
  error.status = 409;
  throw error;
};
sandbox.apiJson = async (_path, init) => {
  sentOperation = init && init.body && init.body.operationId;
  const error = new Error('Only Approved campaigns can be stopped');
  error.status = 409;
  error.payload = { detail: 'Only Approved campaigns can be stopped' };
  throw error;
};
sandbox.adsStudioReloadCampaign = async () => (freshData ? { id: row.id, data: freshData(sentOperation) } : null);
function resetDesk(status) {
  row = { ...REQ, status };
  notes.length = 0;
  sentOperation = '';
  run('_studioDesk').decisions.clear();
  run('_adsStudioActionAttempts').clear();
}

(async () => {
  console.log('Ads Studio: joined My ads runs, desk 409 adoption, desk outcome box, lean GET by id');

  await check('a joined Archive confirm navigates back once, not twice', async () => {
    resetAds();
    const first = fakeSheet();
    openSheet(first);
    const op1 = run('studioAdsConfirmSheet()');
    run('studioAdsCloseSheet()');  // "Keep it" while the DELETE is on its way
    const second = fakeSheet();
    openSheet(second);
    const op2 = run('studioAdsConfirmSheet()');
    expect(op1 === op2, 'the second confirm joins the same run');
    settle({ ok: true, leave: true });
    await ticks();
    expect(backToList === 1, `studioAdsBackToList ran ${backToList} times`);
    expect(!second.isConnected, 'the open sheet closes');
  });

  await check('a joined refusal is shown once (inline in the open sheet, no toast)', async () => {
    resetAds();
    openSheet(fakeSheet());
    run('studioAdsConfirmSheet()');
    run('studioAdsCloseSheet()');
    const second = fakeSheet();
    openSheet(second);
    run('studioAdsConfirmSheet()');
    settle({ ok: false, text: 'Refused here' });
    await ticks();
    expect(second.isConnected && second.error.textContent === 'Refused here', 'the open sheet shows the refusal');
    expect(notes.length === 0, `toasts: ${JSON.stringify(notes)}`);
  });

  await check('a single run still behaves: refusal after closing the sheet is a toast; success leaves once', async () => {
    resetAds();
    openSheet(fakeSheet());
    run('studioAdsConfirmSheet()');
    run('studioAdsCloseSheet()');
    settle({ ok: false, text: 'Refused' });
    await ticks();
    expect(notes.length === 1 && notes[0].title === 'Not done', `toasts: ${JSON.stringify(notes)}`);
    resetAds();
    const only = fakeSheet();
    openSheet(only);
    run('studioAdsConfirmSheet()');
    settle({ ok: true, leave: true });
    await ticks();
    expect(backToList === 1 && !only.isConnected, `backToList ${backToList}, sheet open ${only.isConnected}`);
    expect(run('_studioAdsRuns').size === 0, 'the run is cleared');
  });

  state.currentUser = { id: 'uB', name: 'B', role: 'Admin', permissions: {} };

  await check("a 409 never adopts a colleague's decision as this reviewer's success", async () => {
    resetDesk('Submitted');
    const draft = run('studioDeskDecision')('r1');
    Object.assign(draft, { reason: 'text_policy', note: 'B: the headline promises a price.' });
    freshData = () => ({ ...REQ, status: 'Changes Requested', reviewReasonCode: 'creative_quality', reviewNote: 'A: too dark.',
      reviewedBy: 'uA', lastReviewOperationId: 'campaign-review-from-A' });
    const outcome = await run('studioDeskDecideOnce')('r1', 'Changes Requested', 'B: the headline promises a price.', 'text_policy', 0);
    expect(outcome && outcome.ok === false, `outcome ${JSON.stringify(outcome)}`);
    expect(!notes.some(n => n.title === 'Decision saved'), `notes ${JSON.stringify(notes)}`);
    expect(draft.note === 'B: the headline promises a price.' && draft.reason === 'text_policy' && !draft.outcome, `draft ${JSON.stringify(draft)}`);
    expect(notes.some(n => n.type === 'error'), 'the refusal is shown (the decision box is gone for a decided row)');
  });

  await check("a 409 still adopts this reviewer's own landed decision (same operationId, or their own stamp)", async () => {
    resetDesk('Submitted');
    freshData = op => ({ ...REQ, status: 'Rejected', reviewedBy: 'team', lastReviewOperationId: op });
    let outcome = await run('studioDeskDecideOnce')('r1', 'Rejected', 'Note', 'payment', 0);
    expect(outcome && outcome.ok === true && notes.some(n => n.title === 'Decision saved'), `same operation: ${JSON.stringify(outcome)}`);
    resetDesk('Submitted');
    freshData = () => ({ ...REQ, status: 'Rejected', reviewedBy: 'uB', lastReviewOperationId: 'campaign-review-other-tab' });
    outcome = await run('studioDeskDecideOnce')('r1', 'Rejected', 'Note', 'payment', 0);
    expect(outcome && outcome.ok === true, `own stamp: ${JSON.stringify(outcome)}`);
  });

  await check("a 409 never announces a colleague's settlement as 'Settled'", async () => {
    resetDesk('Approved');
    freshData = () => ({ ...REQ, status: 'Stopped', stoppedBy: 'uA', lastStopOperationId: 'campaign-stop-from-A', refundMinorUSD: 1000 });
    const outcome = await run('studioDeskSettleRun')('settle', 'r1', 2766, '');
    expect(outcome && outcome.ok === false, `outcome ${JSON.stringify(outcome)}`);
    expect(!notes.some(n => n.title === 'Settled'), `notes ${JSON.stringify(notes)}`);
  });

  await check('a 409 still adopts this staff member\'s own settlement (same operationId)', async () => {
    resetDesk('Approved');
    freshData = op => ({ ...REQ, status: 'Stopped', stoppedBy: 'team', lastStopOperationId: op, refundMinorUSD: 2766 });
    const outcome = await run('studioDeskSettleRun')('settle', 'r1', 2766, '');
    expect(outcome && outcome.ok === true && notes.some(n => n.title === 'Settled'), `outcome ${JSON.stringify(outcome)} ${JSON.stringify(notes)}`);
  });

  await check("the classic staff Stop & refund (15c) never adopts a colleague's stop; its own still lands", async () => {
    sandbox.adsStudioCanReview = () => true;
    sandbox.isServerModeEnabled = () => true;
    sandbox.appPrompt = async () => '20.00';
    sandbox.withRetry = fn => fn();
    sandbox.render = () => {};
    sandbox.resetAdsStudioWalletCache = () => {};
    sandbox.refreshAdsStudioWallet = () => {};
    sandbox.apiStopAdCampaignRequest = async (_id, _v, operationId) => {
      sentOperation = operationId;
      const error = new Error('Only Approved campaigns can be stopped');
      error.status = 409;
      error.payload = { detail: 'Only Approved campaigns can be stopped' };
      throw error;
    };
    resetDesk('Approved');
    row.paidMinorUSD = 5000;
    freshData = () => ({ ...REQ, status: 'Stopped', stoppedBy: 'uA', lastStopOperationId: 'campaign-stop-from-A', refundMinorUSD: 1000 });
    let done = await run('stopAdsStudioCampaignOnce')('r1');
    expect(done === false && !notes.some(n => n.title === 'Campaign stopped'), `colleague: ${done} ${JSON.stringify(notes)}`);
    expect(notes.some(n => n.title === 'Could not stop the campaign'), `refusal shown: ${JSON.stringify(notes)}`);
    resetDesk('Approved');
    row.paidMinorUSD = 5000;
    freshData = op => ({ ...REQ, status: 'Stopped', stoppedBy: 'team', lastStopOperationId: op, refundMinorUSD: 2000 });
    done = await run('stopAdsStudioCampaignOnce')('r1');
    expect(done === true && notes.some(n => n.title === 'Campaign stopped' && /20\.00/.test(n.message)), `own: ${done} ${JSON.stringify(notes)}`);
  });

  await check('the classic review (15c) adopts a 409 row only when it is this user\'s own', () => {
    const src = fs.readFileSync(path.join(ROOT, 'src/systems/ads_studio/15c-ads-studio.js'), 'utf8');
    const at = src.indexOf('// the first tap already recorded this decision');
    const branch = src.slice(src.lastIndexOf('catch (e)', at), at);
    expect(/adsStudioLandedOwn\(fresh, decision, 'lastReviewOperationId', attempt\.operationId, 'reviewedBy'\)/.test(branch), branch.trim());
  });

  await check('the outcome box follows a row that moved on (Approved, then Stopped)', () => {
    resetDesk('Approved');
    const draft = run('studioDeskDecision')('r1');
    draft.outcome = { decision: 'Approved', studioName: '' };
    let html = String(run('renderStudioDeskOutcome')(row));
    expect(/data-decision="Approved"/.test(html), 'right after approving: Approved');
    row = { ...row, status: 'Stopped' };
    html = String(run('renderStudioDeskOutcome')(row));
    expect(/data-decision="Stopped"/.test(html) && !/set the ad up in Meta/.test(html), html.replace(/\s+/g, ' ').slice(0, 300));
    // A request sent back that left the lists: drawn from the remembered decision, with no row.
    draft.outcome = { decision: 'Changes Requested', studioName: '' };
    html = String(run('renderStudioDeskOutcome')(null, 'r1'));
    expect(/data-decision="Changes Requested"/.test(html), 'no row: the decision recorded here');
  });

  await check('GET /api/collections/{collection}/{id} honours include_media (every return)', () => {
    const src = fs.readFileSync(path.join(ROOT, 'server/main.py'), 'utf8');
    const start = src.indexOf('def get_collection_item(');
    const end = src.indexOf('\ndef ', start + 10);
    const body = src.slice(start, end);
    expect(/include_media: bool = True/.test(body.slice(0, body.indexOf('):'))), 'no include_media query parameter');
    const returns = body.match(/_project_entity_media_for_user\([^)]*\)/g) || [];
    expect(returns.length >= 6 && returns.every(call => /include_media\)$/.test(call)), returns.join('\n        '));
  });

  const failed = results.filter(ok => !ok).length;
  console.log(failed ? `\n${failed} of ${results.length} checks failed` : `\nall ${results.length} checks passed`);
  process.exit(failed ? 1 : 0);
})();
