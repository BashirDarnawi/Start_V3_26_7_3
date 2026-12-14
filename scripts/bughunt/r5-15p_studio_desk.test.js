#!/usr/bin/env node
/**
 * Round-5 regression checks for src/systems/ads_studio/15p-studio-desk.js (the v2 Team desk).
 *
 *  #90 For a legacy daily request the desk pre-fills the "Note to the customer" box with the D33
 *      send-back text ("... send the request again. The amount held for it goes back to your available
 *      balance."). Approve, then "Confirm approval" with the box left as it was, sent that text with the
 *      approval: the server kept it as the approved request's reviewNote and in its review history, and
 *      the classic customer card showed it as "Reviewer note" on an ad that was just charged. The
 *      pre-filled text now goes only with Send back (or Reject); a note the reviewer wrote or changed
 *      still goes with an approval, as before, and a language switch in between changes nothing.
 *  #91 The Settle nav badge was the length of the desk's own Settle list, which counts a desk-linked ad
 *      as ended only once this desk has read its Meta answer (GET .../results), and only the Launch and
 *      Settle sections start those reads. On Requests (where the desk opens), Tickets, Health or More an
 *      ad that had ended in Meta was missing from the badge. The badge now takes the pulse's toSettle
 *      (the server's length of the same list) when the pulse carries it, never below the list itself;
 *      while every Meta answer the list needs was read lately the list is exact and stays the count (a
 *      settlement shows at once). A pulse without toSettle (a reviewer's, today) keeps the list count;
 *      the desk never asks for the role, so a reviewer's badge follows the count as soon as the server's
 *      staff_pulse hands it to reviewers too (the studio_stop.py change this round asks for).
 *
 * Loads the authoritative src/ files (scripts/helpers/load-browser-source.js, then the lazy studio.js and
 * studio-staff.js fragments in manifest order), never the generated bundles, and drives the real desk.
 * Run: node scripts/bughunt/r5-15p_studio_desk.test.js
 */
'use strict';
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

// escapeHtml (02-security.js) escapes through a <div>: the bare test document gets a plain escaper.
run('Security').escapeHtml = value => (value === null || value === undefined ? '' : String(value)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;'));
state.language = 'en';
state.serverMode = true;
state.currentUser = { id: 'admin', role: 'Admin', permissions: {} };
state.users = [state.currentUser];
sandbox.studioV2Rerender = () => {};
run(`studioDeskServer = function () { return true; };
     studioDeskOnScreen = function () { return true; };
     studioDeskPulseRefresh = function () { return null; }; 1`);

// The network: the review route answers with the decided row; anything else is a test mistake.
const posts = [];
sandbox.apiJson = async (url, init = {}) => {
  const match = /^\/api\/ad-studio\/campaigns\/([^/]+)\/review$/.exec(String(url));
  if (!match || !init || init.method !== 'POST') throw new Error(`unexpected request ${url}`);
  const id = decodeURIComponent(match[1]);
  const body = init.body || {};
  posts.push({ id, body });
  const row = state.adCampaignRequests.find(item => item.id === id);
  const next = Number(row._lastModified) + 1;
  return { id, data: { ...row, status: body.decision, reviewNote: body.note, _lastModified: next }, lastModified: next };
};
sandbox.upsertAdsStudioEntity = entity => {
  const data = entity && entity.data;
  if (!data) return null;
  state.adCampaignRequests = state.adCampaignRequests.map(item => (item.id === data.id ? data : item));
  return data;
};

let failed = 0;
async function check(name, fn) {
  try {
    await fn();
    console.log(`  PASS  ${name}`);
  } catch (error) {
    failed += 1;
    console.log(`  FAIL  ${name}\n        ${error && error.message ? error.message : error}`);
  }
}
function assert(condition, message) {
  if (!condition) throw new Error(message);
}
const ticks = async (n = 20) => { for (let i = 0; i < n; i += 1) await Promise.resolve(); };

// ------------------------------------------------------------------ #90 the legacy note and Approve

const LEGACY_EN = 'Our budgets changed: choose Daily or Total again and set the number of days, then send the request again. The amount held for it goes back to your available balance.';
const LEGACY_AR = 'تغيّر نظام الميزانيات: اختر «يومي» أو «إجمالي» من جديد وحدّد عدد الأيام، ثم أرسل الطلب مرة أخرى. المبلغ المحجوز له يعود إلى رصيدك المتاح.';
// A daily request sent before the P1 budgets (no schemaVersion 2): a legacy daily request (D33).
const legacyRow = (id, extra = {}) => ({ id, createdBy: 'cust1', status: 'Submitted', name: 'Old daily request', objective: 'messages',
  budgetType: 'daily', budgetMinorUSD: 1000, durationDays: 7, startDate: '2099-01-01', endDate: '2099-01-07',
  submittedAt: '2026-01-01T10:00:00.000Z', _created: 1, _lastModified: 100, ...extra });

function freshDesk(rows) {
  state.language = 'en';
  state.adCampaignRequests = rows;
  posts.length = 0;
  run('_studioDesk').decisions.clear();
  run('_studioDesk').runs.clear();
  run('_adsStudioActionAttempts').clear();
  sandbox.document.getElementById = () => null;
}
const noteOf = html => { const m = /data-testid="studio-desk-note"[^>]*>([^<]*)<\/textarea>/.exec(html); return m ? m[1] : null; };
const approve = async id => { const result = await run('studioDeskDecide')(id, 'Approved', null, true); await ticks(); return result; };

(async () => {
  console.log('Team desk (15p): the legacy note never rides with an approval; the Settle badge counts ads ended in Meta');

  await check('#90 the decision box of a legacy daily request still opens with the send-back text and "Budget or dates" (unchanged)', async () => {
    freshDesk([legacyRow('r_leg1')]);
    const html = run('renderStudioDeskDecisionBox')(state.adCampaignRequests[0]);
    assert(noteOf(html) === LEGACY_EN, `note box ${JSON.stringify(noteOf(html))}`);
    assert(html.includes('data-testid="studio-desk-reason-budget_dates" aria-pressed="true"'), 'the reason is pre-selected');
  });

  await check('#90 Approve, then Confirm with the pre-filled box untouched, sends the approval with no note', async () => {
    freshDesk([legacyRow('r_leg2')]);
    run('renderStudioDeskDecisionBox')(state.adCampaignRequests[0]);
    const result = await approve('r_leg2');
    assert(result && result.ok === true, `result ${JSON.stringify(result)}`);
    assert(posts.length === 1 && posts[0].body.decision === 'Approved', `posts ${JSON.stringify(posts.map(p => p.body))}`);
    assert(posts[0].body.note === '', `the approval carried the note ${JSON.stringify(posts[0].body.note)}`);
    assert(!('reviewReasonCode' in posts[0].body), 'an approval carries no reason code');
    assert(state.adCampaignRequests[0].reviewNote === '', 'the approved row keeps no reviewer note');
  });

  await check('#90 the same through the note box on screen (the approve sheet\'s Confirm reads it)', async () => {
    freshDesk([legacyRow('r_leg3')]);
    run('renderStudioDeskDecisionBox')(state.adCampaignRequests[0]);
    sandbox.document.getElementById = id => (id === 'studio-desk-note-r_leg3' ? { value: LEGACY_EN } : null);
    await approve('r_leg3');
    assert(posts.length === 1 && posts[0].body.note === '', `note ${JSON.stringify(posts[0] && posts[0].body.note)}`);
  });

  await check('#90 an Arabic reader\'s pre-filled text is left out too, and so is one written before a language switch', async () => {
    freshDesk([legacyRow('r_leg4'), legacyRow('r_leg5', { _created: 2 })]);
    state.language = 'ar';
    const html = run('renderStudioDeskDecisionBox')(state.adCampaignRequests[0]);
    assert(noteOf(html) === LEGACY_AR, `Arabic note box ${JSON.stringify(noteOf(html))}`);
    await approve('r_leg4');
    state.language = 'en';
    run('renderStudioDeskDecisionBox')(state.adCampaignRequests[1]);  // drafted in English...
    state.language = 'ar';                                            // ...approved after a switch to Arabic
    await approve('r_leg5');
    state.language = 'en';
    assert(posts.length === 2 && posts.every(p => p.body.decision === 'Approved' && p.body.note === ''), `posts ${JSON.stringify(posts.map(p => p.body.note))}`);
  });

  await check('#90 Send back still carries the pre-filled text and "Budget or dates" (unchanged)', async () => {
    freshDesk([legacyRow('r_leg6')]);
    run('renderStudioDeskDecisionBox')(state.adCampaignRequests[0]);
    const result = await run('studioDeskDecide')('r_leg6', 'Changes Requested');
    await ticks();
    assert(result && result.ok === true, `result ${JSON.stringify(result)}`);
    assert(posts.length === 1 && posts[0].body.note === LEGACY_EN && posts[0].body.reviewReasonCode === 'budget_dates', `posts ${JSON.stringify(posts.map(p => p.body))}`);
  });

  await check('#90 a note the reviewer wrote, or the pre-filled one they changed, still goes with an approval (unchanged)', async () => {
    freshDesk([legacyRow('r_leg7'), legacyRow('r_leg8', { _created: 2 }), legacyRow('r_new9', { budgetType: 'lifetime', _created: 3 })]);
    run('studioDeskNoteInput')('r_leg7', { value: 'Approved as you asked on WhatsApp: it runs 7 days.' });
    run('studioDeskNoteInput')('r_leg8', { value: `${LEGACY_EN} Approved this once, as you asked.` });
    run('studioDeskNoteInput')('r_new9', { value: 'Nice photos.' });
    await approve('r_leg7');
    await approve('r_leg8');
    await approve('r_new9');
    assert(posts.length === 3, `posts ${posts.length}`);
    assert(posts[0].body.note === 'Approved as you asked on WhatsApp: it runs 7 days.', `typed ${JSON.stringify(posts[0].body.note)}`);
    assert(posts[1].body.note === `${LEGACY_EN} Approved this once, as you asked.`, `changed ${JSON.stringify(posts[1].body.note)}`);
    assert(posts[2].body.note === 'Nice photos.', `plain request ${JSON.stringify(posts[2].body.note)}`);
  });

  // ------------------------------------------------------------------ #91 the Settle badge

  const PULSE = { waitingReview: 0, stopRequests: 0, openTickets: 0, stopTicketsOpen: 0, alerts: 0, updatedAt: '2026-12-11T10:00:00.000Z' };
  // Linked by the desk (a Meta campaign id and its ad account) and past its end: the desk alone guesses
  // "Approved — checking Meta" until it has read the server's answer (stage 10 for this one).
  const endedInMeta = { id: 'r_end', createdBy: 'cust1', status: 'Approved', name: 'Ended in Meta', paidMinorUSD: 4000, budgetMinorUSD: 4000, budgetType: 'lifetime',
    durationDays: 3, metaAdAccountId: '9876543210', metaCampaignId: '120200000000000001', startDate: '2026-01-01', endDate: '2026-01-03', _created: 5, _lastModified: 15 };
  const runningInMeta = { ...endedInMeta, id: 'r_run', name: 'Running in Meta', metaCampaignId: '120200000000000002', endDate: '2099-01-03', _created: 6 };
  const neverLinked = (id, created) => ({ id, createdBy: 'cust1', status: 'Approved', name: 'Never linked', paidMinorUSD: 900, budgetMinorUSD: 900, budgetType: 'lifetime',
    durationDays: 2, startDate: '2025-01-01', endDate: '2025-01-02', _created: created, _lastModified: 14 });
  const read = (id, stage, agoMs = 0) => run('_studioDesk').results.set(id, { state: 'done', at: Date.now() - agoMs, promise: null, staff: null, results: null,
    view: run('studioStageView')({ stage, linked: true, labels: { en: stage === 10 ? 'Ended' : 'Running', ar: stage === 10 ? 'انتهى' : 'يعمل' } }) });
  function deskWith(rows, pulse) {
    state.language = 'en';
    state.adCampaignRequests = rows;
    run('_studioDesk').results.clear();
    run('_studioDesk').pulse.value = pulse === null ? null : run('studioDeskCleanPulse')(pulse);
  }
  const settleBadge = () => run('studioDeskBadgeCounts')().settle;

  await check('#91 an ad that ended in Meta counts on the Settle badge before Launch or Settle has read it (the pulse\'s toSettle)', async () => {
    deskWith([endedInMeta, runningInMeta], { ...PULSE, paymentsWaiting: 0, toLaunch: 0, toSettle: 1 });
    assert(run('studioDeskEndedList')().length === 0, 'the desk has read no Meta answer yet (the case of the bug)');
    assert(settleBadge() === 1, `settle badge ${settleBadge()}`);
  });

  await check('#91 the nav badge drawn from a pulse reply shows that count', async () => {
    deskWith([endedInMeta, runningInMeta], null);
    const nav = {};
    const element = () => {
      const attrs = {};
      const el = { attrs, children: [], parent: null, textContent: '', className: '', classList: { toggle() {} },
        setAttribute(key, value) { attrs[key] = String(value); }, getAttribute: key => (key in attrs ? attrs[key] : null),
        appendChild(child) { child.parent = el; el.children.push(child); return child; },
        remove() { if (el.parent) el.parent.children = el.parent.children.filter(item => item !== el); el.parent = null; },
        querySelector: selector => (selector === '.studio-desk-badge' ? el.children.find(child => child.className === 'studio-desk-badge') || null : null) };
      return el;
    };
    const keep = { querySelector: sandbox.document.querySelector, createElement: sandbox.document.createElement };
    sandbox.document.querySelector = selector => {
      const match = /data-testid="studio-staffnav-([a-z]+)"/.exec(String(selector));
      if (!match) return null;
      if (!nav[match[1]]) nav[match[1]] = element();
      return nav[match[1]];
    };
    sandbox.document.createElement = element;
    try {
      run('studioDeskOnPulse')({ ...PULSE, paymentsWaiting: 0, toLaunch: 0, toSettle: 1 });
    } finally {
      Object.assign(sandbox.document, keep);
    }
    const badge = nav.settle && nav.settle.querySelector('.studio-desk-badge');
    assert(badge && badge.getAttribute('data-count') === '1' && badge.textContent === '1', `settle badge ${badge ? badge.getAttribute('data-count') : 'none'}`);
  });

  await check('#91 a pulse without toSettle (a reviewer\'s) keeps the list count and the pulse\'s six numbers; junk is no count', async () => {
    deskWith([endedInMeta, runningInMeta], PULSE);
    assert(settleBadge() === 0, `reviewer settle badge ${settleBadge()}`);
    assert(Object.keys(run('_studioDesk').pulse.value).length === 6, `clean pulse keys ${Object.keys(run('_studioDesk').pulse.value)}`);
    for (const junk of ['3', -1, 2.5, null, Number.MAX_SAFE_INTEGER + 2]) {
      const clean = run('studioDeskCleanPulse')({ ...PULSE, toSettle: junk });
      assert(!('toSettle' in clean), `toSettle ${JSON.stringify(junk)} was kept`);
    }
    assert(run('studioDeskCleanPulse')({ ...PULSE, toSettle: 0 }).toSettle === 0, 'a zero is a count');
  });

  await check('#91 a reviewer (the finding\'s case) whose pulse carries toSettle gets the same badge: the desk never asks for the role', async () => {
    const admin = state.currentUser;
    state.currentUser = { id: 'rev1', role: 'Employee', permissions: { adCampaignRequests: ['view', 'review'] } };
    state.users = [state.currentUser];
    try {
      deskWith([endedInMeta, runningInMeta], { ...PULSE, toSettle: 1 });
      assert(!run('studioDeskIsAdmin')() && run('studioDeskCan')(), 'a reviewer, not an admin');
      assert(run('studioDeskApproved')().length === 2 && run('studioDeskEndedList')().length === 0, 'both Approved ads in view, no Meta answer read yet');
      assert(settleBadge() === 1, `reviewer settle badge ${settleBadge()}`);
    } finally {
      state.currentUser = admin;
      state.users = [admin];
    }
  });

  await check('#91 (kept) the badge is never below the list on screen (a server count up to a minute old)', async () => {
    deskWith([endedInMeta, neverLinked('r_old1', 3), neverLinked('r_old2', 2)], { ...PULSE, toSettle: 1 });
    assert(run('studioDeskEndedList')().length === 2, 'two never-linked ads past their end');
    assert(settleBadge() === 2, `settle badge ${settleBadge()}`);
  });

  await check('#91 (kept) with every Meta answer read lately the list is the count: a settlement shows at once, before the server\'s next count', async () => {
    deskWith([endedInMeta, runningInMeta], { ...PULSE, toSettle: 1 });
    read('r_end', 10);
    read('r_run', 8);
    assert(settleBadge() === 1, `before the settlement ${settleBadge()}`);
    state.adCampaignRequests = [{ ...endedInMeta, status: 'Stopped', settleBasis: 'final_read', _lastModified: 16 }, runningInMeta];
    assert(settleBadge() === 0, `after the settlement, with the pulse still saying 1: ${settleBadge()}`);
  });

  await check('#91 an answer read more than two minutes ago no longer decides: an ad that ended since counts again', async () => {
    deskWith([runningInMeta], { ...PULSE, toSettle: 1 });
    read('r_run', 8, 3 * 60 * 1000);  // read as running three minutes ago; the server's count says it has ended since
    assert(run('studioDeskEndedList')().length === 0, 'the old answer still says running');
    assert(settleBadge() === 1, `settle badge ${settleBadge()}`);
  });

  console.log(failed ? `\n${failed} check(s) failed` : '\nAll checks passed');
  process.exit(failed ? 1 : 0);
})();
