#!/usr/bin/env node
/**
 * Bug hunt group s02 (src-studio-78#4, src-studio-76#1, src-studio-76#2): which Ads Studio requests
 * a staff member who also writes requests sees, and what the classic Home says needs them.
 *
 * 1. A reviewer may also hold the customer permissions (add, editOwn, submitOwn): the server lets
 *    that account create, list, edit and submit its own requests (list_entities keeps
 *    "created_by = :campaign_owner" rows for every non-admin). getVisibleAdsStudioCampaigns kept only
 *    Submitted, Approved, Rejected and Stopped rows for every reviewer, their own rows included. So
 *    "Save & submit" saved the draft and then stopped without a word, the next Save said "Cannot
 *    save", and the draft or a request sent back never showed in My ads, on Home or in the new
 *    layout. Other users' Draft and Changes Requested rows must stay hidden from a reviewer.
 * 2. The classic Home's "Needs you" is the viewer's own to-do list ("Needs your changes", "Not sent
 *    yet"). An admin sees every customer's request, so their Home listed each customer's private
 *    draft and sent-back request there as work waiting for the admin.
 *
 * Loads the authoritative src/ files (the startup manifest, then the lazy studio.js list), never the
 * generated bundles. Run: node scripts/bughunt/studio-reviewer-drafts.test.js
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const loadBrowserSource = require('../helpers/load-browser-source.js');

const ROOT = path.resolve(__dirname, '..', '..');
const { sandbox, state, run } = loadBrowserSource();
const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'src', 'manifest.json'), 'utf8'));
for (const file of manifest.lazy['studio.js']) {
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'src', file), 'utf8'), sandbox, { filename: `src/${file}` });
}
// The browser's textContent -> innerHTML escaping (the fake document has no innerHTML).
run('Security').escapeHtml = value => (value === null || value === undefined ? '' : String(value)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;'));
state.language = 'en';
state.currentView = 'ads-studio';
// Nothing here may reach the network: the Home sections that read it are drawn empty.
for (const quiet of ['refreshAdsStudioLimits', 'refreshAdsStudioWallet', 'adsStudioLoadResults', 'socialStudioEnsureLoaded']) sandbox[quiet] = () => {};
for (const empty of ['renderAdsStudioWallet', 'renderAdsStudioConnections', 'renderSocialStudioOverviewSection', 'renderAdsStudioResultsCard', 'adsStudioClassicWhatsapp']) sandbox[empty] = () => '';
const notes = [];
sandbox.showNotification = (title, message, type) => { notes.push({ title: String(title || ''), message: String(message || ''), type }); };

const CUSTOMER = ['viewOwn', 'add', 'editOwn', 'submitOwn', 'deleteOwn', 'stopOwn'];
function loginAs(id, role, permissions) {
  state.currentUser = { id, name: `User ${id}`, role, permissions: { adCampaignRequests: permissions.slice() } };
  state.users = [state.currentUser, { id: 'cust1', name: 'Customer One', role: 'Employee', permissions: { adCampaignRequests: CUSTOMER.slice() } }];
}
let created = 0;
function request(id, status, createdBy, extra = {}) {
  created += 1;
  return { id, name: `Ad ${id}`, status, createdBy, objective: 'messages', platforms: ['facebook'], pageName: 'Page',
    budgetType: 'lifetime', budgetMinorUSD: 2500, durationDays: 7, _created: created, _lastModified: created, _deleted: false, ...extra };
}
// The rows a reviewer's device holds: the server sends their own requests in every state, and only
// the workflow states of everyone else's.
function reviewerRows(uid) {
  return [
    request('own-draft', 'Draft', uid),
    request('own-back', 'Changes Requested', uid, { reviewReasonCode: 'creative_quality' }),
    request('own-sent', 'Submitted', uid),
    request('cust-draft', 'Draft', 'cust1', { name: 'Customer private draft' }),
    request('cust-back', 'Changes Requested', 'cust1', { name: 'Customer sent-back ad' }),
    request('cust-sent', 'Submitted', 'cust1'),
    request('cust-approved', 'Approved', 'cust1'),
    request('cust-rejected', 'Rejected', 'cust1'),
    request('cust-stopped', 'Stopped', 'cust1')
  ];
}
const ids = rows => rows.map(row => row.id).sort();
// The "Needs you" block of the classic Home, '' when it is not drawn.
function needsBlock() {
  const html = String(run('renderAdsStudioDashboard()'));
  const at = html.indexOf('data-ads-studio-needs="1"');
  if (at < 0) return '';
  const end = html.indexOf('class="sc-start"', at);
  return html.slice(at, end < 0 ? html.indexOf('class="sc-stats"', at) : end);
}
const needsLines = block => Array.from(block.matchAll(/<div class="sc-need(?: is-back)?"><p><b>([^<]+)<\/b>/g), m => m[1]);
function resetBuilder() {
  run(`_adsStudioDraft = null; _adsStudioEditingId = ''; _adsStudioNewDraftId = ''; _adsStudioEditingBaseline = 0;
    _adsStudioConfirmationChecked = false; _adsStudioSavePromise = null; _adsStudioSaveAndSubmitPromise = null;
    _adsStudioActiveTab = 'dashboard';`);
}
// A complete request typed in the classic builder, ready to send.
function typeRequest(name) {
  resetBuilder();
  run('beginAdsStudioCampaign()');
  Object.assign(run('_adsStudioDraft'), {
    name, pageName: 'Reviewer Page', primaryText: 'Copy', destination: '+218900000000',
    creativeImages: ['data:image/png;base64,iVBORw0KGgo=']
  });
  run('_adsStudioConfirmationChecked = true');
}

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
function expectSame(actual, expected, message) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) throw new Error(`${message}\n        expected ${e}\n        got      ${a}`);
}

(async () => {
  console.log('Ads Studio: reviewers who write requests, and the Home "Needs you" list');

  // viewOwn without view: the server lists only their own rows (all states); with view, everyone
  // else's workflow states as well.
  for (const [label, permissions, expected] of [
    ['customer permissions + review', [...CUSTOMER, 'review'], ['own-back', 'own-draft', 'own-sent']],
    ['customer permissions + view + review', [...CUSTOMER, 'view', 'review'],
      ['cust-approved', 'cust-rejected', 'cust-sent', 'cust-stopped', 'own-back', 'own-draft', 'own-sent']]
  ]) {
    await check(`a reviewer with ${label} sees their own Draft and Changes Requested requests, never another user's`, () => {
      loginAs('rev1', 'Employee', permissions);
      state.adCampaignRequests = reviewerRows('rev1');
      expectSame(ids(run('getVisibleAdsStudioCampaigns()')), expected, 'the rows a reviewer-owner sees');
      expect(run("findVisibleAdsStudioCampaign('own-draft')")?.id === 'own-draft', 'their own draft cannot be found (Edit, Save and Submit all start here)');
      expect(run("findVisibleAdsStudioCampaign('own-back')")?.id === 'own-back', 'their own sent-back request cannot be found');
      expect(run("findVisibleAdsStudioCampaign('cust-draft')") === null, "a customer's private draft became visible to the reviewer");
      expect(run("findVisibleAdsStudioCampaign('cust-back')") === null, "a customer's Changes Requested revision became visible to the reviewer");
    });
  }

  await check('the review-only scope is unchanged: no own rows, no unfinished customer work; nothing matches an empty user id', () => {
    loginAs('rev2', 'Employee', ['view', 'review']);
    state.adCampaignRequests = reviewerRows('someone-else');
    expectSame(run('getVisibleAdsStudioCampaigns()').map(row => row.status).sort(),
      ['Approved', 'Rejected', 'Stopped', 'Submitted', 'Submitted'], 'what a review-only employee sees');
    // A session without an id must not turn rows without a creator into "their own".
    loginAs('', 'Employee', ['view', 'review']);
    state.adCampaignRequests = [request('blank-draft', 'Draft', ''), request('blank-back', 'Changes Requested', undefined)];
    expectSame(ids(run('getVisibleAdsStudioCampaigns()')), [], 'rows with no creator matched an empty session id');
  });

  await check('My ads lists the reviewer-owner\'s draft and sent-back request, "Fix and resend" opens it; the review queue still leaves out their own sent request', async () => {
    loginAs('rev1', 'Employee', [...CUSTOMER, 'view', 'review']);
    state.adCampaignRequests = reviewerRows('rev1');
    run("_adsStudioSearch = ''");
    const list = String(run('renderAdsStudioCampaigns()'));
    expect(list.includes("startAdsStudioCampaign('own-draft')") && list.includes("startAdsStudioCampaign('own-back')"), 'My ads gives no way into their own draft or sent-back request');
    expect(!list.includes('Customer private draft') && !list.includes('Customer sent-back ad'), "My ads shows a customer's unfinished request to the reviewer");
    expectSame(ids(run('adsStudioReviewQueue()')), ['cust-sent'], 'the review queue (the server refuses self-review)');
    expectSame(ids(run('studioDataRequests()')), ['own-back', 'own-draft', 'own-sent'], 'the new layout\'s own-request list (Home, My ads)');
    resetBuilder();
    try {
      await run("startAdsStudioCampaign('own-back')");
      expectSame([run('_adsStudioEditingId'), run('_adsStudioActiveTab')], ['own-back', 'builder'], 'opening their own sent-back request (editing id, tab)');
    } finally {
      resetBuilder();
    }
  });

  await check('"Save & submit" by a reviewer who may create: the draft is saved, then sent; the next Save works', async () => {
    loginAs('rev1', 'Employee', [...CUSTOMER, 'review']);
    state.adCampaignRequests = [request('cust-sent', 'Submitted', 'cust1')];
    const submitted = [];
    const realSubmit = sandbox.submitAdsStudioCampaign;
    sandbox.submitAdsStudioCampaign = async id => { submitted.push(String(id)); return true; };
    try {
      typeRequest('Reviewer own request');
      notes.length = 0;
      await run('saveAndSubmitAdsStudioDraftOnce()');
      const own = state.adCampaignRequests.filter(row => row.createdBy === 'rev1');
      expect(own.length === 1 && own[0].status === 'Draft', `the draft was not saved once as a Draft: ${JSON.stringify(own.map(row => row.status))}`);
      expectSame(submitted, [own[0].id], 'after "Draft saved" the request was never sent (notes: ' + notes.map(note => note.title).join(', ') + ')');
      // Saved again (the test stood in for the submit, so it is still a Draft): no "Cannot save".
      notes.length = 0;
      const again = await run('saveAdsStudioDraftOnce(false)');
      expect(!notes.some(note => note.title === 'Cannot save'), `the next Save refused the reviewer's own draft: ${notes.map(note => `${note.title}: ${note.message}`).join(' | ')}`);
      expect(again && again.id === own[0].id && notes.some(note => note.title === 'Draft saved'), 'the next Save did not save the same draft');
    } finally {
      sandbox.submitAdsStudioCampaign = realSubmit;
      resetBuilder();
    }
  });

  await check('an admin\'s Home "Needs you" holds only the admin\'s own requests, never a customer\'s draft or sent-back request', () => {
    loginAs('admin1', 'Admin', []);
    state.adCampaignRequests = [
      request('cust-back', 'Changes Requested', 'cust1', { name: 'Customer sent-back ad', reviewReasonCode: 'creative_quality' }),
      request('cust-draft', 'Draft', 'cust1', { name: 'Customer private draft' }),
      request('admin-draft', 'Draft', 'admin1', { name: 'Admin own draft' }),
      request('cust-sent', 'Submitted', 'cust1')
    ];
    resetBuilder();
    expectSame(needsLines(needsBlock()), ['Not sent yet: Admin own draft'], 'what "Needs you" lists for the admin');
    const home = String(run('renderAdsStudioDashboard()'));
    expect(/<b>3<\/b><span>Needs work<\/span>/.test(home), 'the Home figures stopped counting every request the admin may see');
    expect(String(run('renderAdsStudioCampaigns()')).includes("startAdsStudioCampaign('cust-draft')"), "the admin lost the deliberate Edit on a customer's draft in the list");
    state.adCampaignRequests = state.adCampaignRequests.filter(row => row.createdBy !== 'admin1');
    expectSame(needsBlock(), '', 'with nothing of their own waiting, the admin still got a "Needs you" list');
  });

  await check('"Needs you" for a reviewer-owner lists their own sent-back request and draft only; a customer still sees their own, sent back first', () => {
    loginAs('rev1', 'Employee', [...CUSTOMER, 'view', 'review']);
    state.adCampaignRequests = reviewerRows('rev1');
    resetBuilder();
    expectSame(needsLines(needsBlock()), ['Needs your changes: Ad own-back', 'Not sent yet: Ad own-draft'], 'what "Needs you" lists for the reviewer-owner');
    loginAs('cust1', 'Employee', CUSTOMER);
    state.adCampaignRequests = [request('c-d1', 'Draft', 'cust1'), request('c-b1', 'Changes Requested', 'cust1'), request('c-d2', 'Draft', 'cust1'), request('c-d3', 'Draft', 'cust1')];
    expectSame(needsLines(needsBlock()), ['Needs your changes: Ad c-b1', 'Not sent yet: Ad c-d3', 'Not sent yet: Ad c-d2'], 'the customer\'s own list (sent back first, then the newest drafts, three at most)');
  });

  const failed = results.filter(ok => !ok).length;
  console.log(`${results.length - failed} of ${results.length} checks passed.`);
  process.exit(failed ? 1 : 0);
})().catch(error => {
  console.log(`  FAIL  the test itself stopped: ${error && error.stack ? error.stack : error}`);
  process.exit(1);
});
