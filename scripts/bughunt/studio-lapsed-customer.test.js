#!/usr/bin/env node
/**
 * Bug hunt, November 2026, group s03-studio-lapsed-customer (src-studio-77#2, src-studio-76#3,
 * src-studio-77#4, src-studio-77#3): the classic Ads Studio of a customer whose ad_maker plan has
 * lapsed but who still owns requests. renderAdsStudioView shows those read-only above the activate card.
 *
 * - In the studio shell the paywall's "Charge wallet" (adsStudioOpenChargeForm) scrolls to the Add money
 *   form (#ads-studio-charge-amount). Only the branch without requests drew that form, so a returning
 *   customer saw the sheet close and nothing happen.
 * - The read-only list offered New request, Edit / Fix and resend, Submit, Duplicate, Extend and the
 *   "Not sent yet" Continue. The builder is never drawn while the plan has lapsed (and the server refuses
 *   a new, changed or sent request without it), so each press redrew the same page.
 * - Its search box never filtered: the live refresh waited for the campaigns tab, and this list is drawn
 *   whatever the tab (the default is 'dashboard').
 *
 * Loads the authoritative src/ files (scripts/helpers/load-browser-source.js, then the lazy studio.js
 * files in manifest order). Run: node scripts/bughunt/studio-lapsed-customer.test.js
 */
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const loadBrowserSource = require('../helpers/load-browser-source.js');

const ROOT = path.join(__dirname, '..', '..');
const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'src', 'manifest.json'), 'utf8'));
const DAY_MS = 86400000;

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

// IS_STUDIO_SHELL is a const that 01-platform.js reads from the address when it runs. The helper makes
// its context once and then runs the sources in it, so the address is set when the context is made.
function loadAt(pathname) {
  const createContext = vm.createContext;
  vm.createContext = (box, ...rest) => {
    Object.assign(box.window.location, { pathname, href: `http://localhost${pathname}` });
    return createContext.call(vm, box, ...rest);
  };
  try {
    return loadBrowserSource();
  } finally {
    vm.createContext = createContext;
  }
}

// A customer with the adsStudioCustomer preset (it keeps 'add' after the plan ends) in the classic
// layout. plan: 'ended' (ran out 20 days ago) or 'active'.
function studio({ shell = true, plan = 'ended', requests = true } = {}) {
  const fixture = loadAt(shell ? '/studio' : '/ads-studio');
  const { sandbox, state, run } = fixture;
  for (const file of manifest.lazy['studio.js']) run(fs.readFileSync(path.join(ROOT, 'src', file), 'utf8'));
  // The browser's textContent -> innerHTML escaping (the helper's document has no innerHTML).
  run('Security').escapeHtml = value => (value === null || value === undefined ? '' : String(value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;'));
  sandbox.renderStudioV2View = () => '';  // the classic screens (/me says 'classic', or Classic view chosen)
  sandbox.isServerModeEnabled = () => true;  // only the server's subscription ledger grants the plan
  sandbox.refreshAdsStudioLimits = () => {};
  const calls = [];
  sandbox.apiJson = async url => { calls.push(url); return {}; };  // the wallet and profile reads: empty answers
  state.serverMode = true;
  state.currentView = 'ads-studio';
  state.language = 'en';
  const permissions = JSON.parse(JSON.stringify(run('PERMISSION_TEMPLATES.adsStudioCustomer.permissions')));
  state.currentUser = { id: 'cust1', name: 'Customer', role: 'Employee', permissions };
  state.users = [state.currentUser];
  state.walletTransactions = [];
  state.serviceSubscriptions = [{ id: 'sub1', userId: 'cust1', serviceId: 'ad_maker', status: 'active',
    expiresAt: new Date(Date.now() + (plan === 'active' ? 20 : -20) * DAY_MS).toISOString() }];
  const ad = (id, name, status, extra = {}) => ({ id, name, status, createdBy: 'cust1', objective: 'messages', platforms: ['facebook'],
    pageName: 'My Page', budgetType: 'lifetime', budgetMinorUSD: 2000, durationDays: 7, startDate: '2099-01-01', endDate: '2099-01-07', ...extra });
  state.adCampaignRequests = requests ? [
    ad('adreq_draft', 'Alpha summer', 'Draft'),
    ad('adreq_back', 'Gamma spring', 'Changes Requested', { reviewReasonCode: 'creative_quality' }),
    ad('adreq_wait', 'Delta autumn', 'Submitted'),
    ad('adreq_paid', 'Beta winter', 'Approved', { paidMinorUSD: 2000 }),  // not started yet: Stop & refund
    ad('adreq_done', 'Epsilon dusk', 'Stopped', { paidMinorUSD: 2000, refundMinorUSD: 2000 })
  ] : [];
  return { ...fixture, calls };
}

const NAMES = ['Alpha summer', 'Gamma spring', 'Delta autumn', 'Beta winter', 'Epsilon dusk'];
const onclicks = html => Array.from(String(html).matchAll(/onclick="([^"]*)"/g), match => match[1]);
// Every way into the classic builder: a new request, a boost, Edit / Fix and resend, Duplicate / Extend,
// Submit (an incomplete draft opens the builder) and the "Not sent yet" Continue.
const BUILDER = /beginAdsStudioCampaign\(|beginAdsStudioBoost\(|startAdsStudioCampaign\(|duplicateAdsStudioCampaign\(|submitAdsStudioCampaign\(|setAdsStudioTab\('builder'\)/;
const toBuilder = html => onclicks(html).filter(code => BUILDER.test(code));
const count = (html, piece) => String(html).split(piece).length - 1;
const CHARGE_FORM = 'id="ads-studio-charge-amount"';

// The page as the browser would hold it: render() draws renderAdsStudioView() into it, getElementById
// finds an id only when the page has it, and a timer runs at once.
function page(fixture) {
  const { sandbox, run } = fixture;
  const screen = { html: String(run('renderAdsStudioView()')), scrolledTo: '' };
  sandbox.render = () => { screen.html = String(run('renderAdsStudioView()')); };
  sandbox.setTimeout = fn => { fn(); return 1; };
  sandbox.document.getElementById = id => (screen.html.includes(`id="${id}"`)
    ? { id, scrollIntoView() { screen.scrolledTo = id; } } : null);
  return screen;
}

async function main() {
  console.log('Bug hunt s03: the classic Ads Studio of a customer whose plan has lapsed');

  await check('the fixture: the plan has lapsed (adsStudioCanUse() false) while the preset keeps "add", inside the studio shell', () => {
    const f = studio();
    assert(f.run('IS_STUDIO_SHELL') === true, 'IS_STUDIO_SHELL should be true at /studio');
    assert(f.run('adsStudioCanUse()') === false && f.run('adsStudioCanCreate()') === true && f.run('adsStudioHasRecoverableCampaigns()') === true,
      'expected a lapsed customer who may still add and owns requests');
    assert(studio({ plan: 'active' }).run('adsStudioCanUse()') === true, 'an active plan should open the studio');
  });

  await check('src-studio-77#2: studio shell, lapsed with old requests: the paywall\'s "Charge wallet" (adsStudioOpenChargeForm) finds the Add money form and scrolls to it', () => {
    const f = studio();
    const screen = page(f);
    f.run("_adsStudioActiveTab = 'campaigns'");
    f.run('adsStudioOpenChargeForm(4500)');  // the shortfall in dinars, as 15-modals lockChargeLink passes it
    assert(f.run('_adsStudioActiveTab') === 'dashboard', 'the classic charge form lives on the Overview tab');
    assert(screen.html.includes('Your subscription has ended.') && NAMES.every(name => screen.html.includes(name)),
      'the read-only list of their requests should stay on the page');
    assert(screen.html.includes("showSubscriptionModal('ad_maker', 'ad_maker')"), 'the activate card should stay');
    assert(count(screen.html, CHARGE_FORM) === 1, `the page has ${count(screen.html, CHARGE_FORM)} Add money form(s), expected 1`);
    assert(screen.html.indexOf(CHARGE_FORM) > screen.html.indexOf("showSubscriptionModal('ad_maker', 'ad_maker')"), 'the wallet form sits under the activate card');
    assert(screen.scrolledTo === 'ads-studio-charge-amount', 'nothing was scrolled to: the sheet closed and nothing happened');
  });

  await check('studio shell, lapsed with no request: the Add money form stays under the activate card (unchanged)', () => {
    const f = studio({ requests: false });
    const screen = page(f);
    f.run('adsStudioOpenChargeForm(4500)');
    assert(count(screen.html, CHARGE_FORM) === 1 && screen.scrolledTo === 'ads-studio-charge-amount', 'the charge form should be drawn and scrolled to');
  });

  await check('the main app (not the studio shell), lapsed with old requests: still no Add money form (customers there ask the office)', () => {
    const f = studio({ shell: false });
    assert(f.run('IS_STUDIO_SHELL') === false, 'IS_STUDIO_SHELL should be false at /ads-studio');
    const html = String(f.run('renderAdsStudioView()'));
    assert(html.includes('Your subscription has ended.') && !html.includes(CHARGE_FORM) && !html.includes('adsStudioCreateWalletCharge'), 'the wallet form is for the studio shell only');
  });

  await check('the iPhone app (buying hidden), studio shell, lapsed with old requests: no Add money form and no charge request, the neutral line instead', () => {
    const f = studio();
    f.sandbox.inAppPurchasingHidden = () => true;
    const html = String(f.run('renderAdsStudioView()'));
    assert(!html.includes(CHARGE_FORM) && !html.includes('adsStudioCreateWalletCharge') && !html.includes('showSubscriptionModal'), 'the iPhone app sells nothing');
    assert(html.includes('data-testid="studio-no-purchase"') && NAMES.every(name => html.includes(name)), 'the neutral line and the requests');
  });

  await check('src-studio-76#3 / src-studio-77#4: the lapsed list offers no control into the builder (New request, Edit, Fix and resend, Submit, Duplicate, Extend)', () => {
    for (const shell of [true, false]) {
      const f = studio({ shell });
      const html = String(f.run('renderAdsStudioView()'));
      assert(html.includes('Your subscription has ended.'), 'expected the lapsed view');
      const dead = toBuilder(html);
      assert(!dead.length, `${shell ? 'studio shell' : 'main app'}: ${dead.length} control(s) lead to a builder that is never drawn: ${dead.join(' | ')}`);
    }
  });

  await check('src-studio-76#3 / src-studio-77#4: no press on the lapsed page moves the tab to "builder" and redraws the same page (a dead button)', async () => {
    const f = studio();
    const screen = page(f);
    const before = screen.html;
    const dead = [];
    // Only the presses that switch the classic tab: the others call the server or open a sheet.
    for (const code of toBuilder(before)) {
      f.run("_adsStudioActiveTab = 'dashboard'; _adsStudioDraft = null; _adsStudioEditingId = '';");
      screen.html = before;
      await f.run(`(async () => { ${code.replace(/\bthis\b/g, 'null')}; })()`);
      if (f.run('_adsStudioActiveTab') === 'builder' && screen.html === before) dead.push(code);
    }
    assert(!dead.length, `tab 'builder', same page after: ${dead.join(' | ')}`);
  });

  await check('src-studio-76#3 / src-studio-77#4: a request still being written when the plan lapsed shows no "Not sent yet ... Continue" (the builder is not drawn)', () => {
    const f = studio();
    f.run("beginAdsStudioCampaign(); _adsStudioDraft.name = 'Half written';");
    const html = String(f.run('renderAdsStudioView()'));
    assert(!html.includes('data-ads-studio-open-draft') && !toBuilder(html).length, 'the Continue row leads to a builder that is never drawn');
    assert(f.run('_adsStudioDraft.name') === 'Half written', 'the draft in memory is kept for when the plan is active again');
  });

  await check('the lapsed list keeps every money control: Stop & refund, Withdraw, Delete and Archive, with the search box and the activate card', () => {
    const f = studio();
    const html = String(f.run('renderAdsStudioView()'));
    const want = ["stopAdsStudioCampaign('adreq_paid'", "openAdsStudioWithdraw('adreq_wait')", "deleteAdsStudioCampaign('adreq_draft'",
      "deleteAdsStudioCampaign('adreq_back'", "deleteAdsStudioCampaign('adreq_done'", 'oninput="onAdsStudioSearch(this.value)"', "showSubscriptionModal('ad_maker', 'ad_maker')"];
    const missing = want.filter(piece => !html.includes(piece));
    assert(!missing.length, `missing: ${missing.join(' | ')}`);
    assert(NAMES.every(name => html.includes(name)), 'every request stays listed');
  });

  await check('src-studio-77#3: typing in the lapsed list\'s search box filters the list on screen (the tab is still "dashboard"), with the same read-only cards', () => {
    const f = studio();
    page(f);
    assert(f.run('_adsStudioActiveTab') === 'dashboard', 'the lapsed view has no tabs: the tab stays on its default');
    const list = { innerHTML: '(the list as first drawn)' };
    const findId = f.sandbox.document.getElementById;
    f.sandbox.document.getElementById = id => (id === 'ads-studio-campaign-list' ? list : findId(id));
    f.run("onAdsStudioSearch('Beta')");
    assert(f.run('_adsStudioSearch') === 'Beta', 'the typed text is kept');
    assert(list.innerHTML.includes('Beta winter') && !list.innerHTML.includes('Alpha summer'),
      `the list did not change: ${list.innerHTML.slice(0, 80)}`);
    assert(list.innerHTML.includes("stopAdsStudioCampaign('adreq_paid'") && !toBuilder(list.innerHTML).length, 'the refreshed cards are the read-only ones');
    f.run("onAdsStudioSearch('')");
    assert(NAMES.every(name => list.innerHTML.includes(name)), 'clearing the box shows every request again');
  });

  await check('an active plan is unchanged: My ads offers New request, Edit, Fix and resend, Submit, Duplicate, Extend and "Not sent yet ... Continue", and its search filters', () => {
    const f = studio({ plan: 'active' });
    f.run("_adsStudioActiveTab = 'campaigns'; beginAdsStudioCampaign(); _adsStudioDraft.name = 'Half written';");
    const html = String(f.run('renderAdsStudioView()'));
    const want = ["beginAdsStudioCampaign(); setAdsStudioTab('builder')", "startAdsStudioCampaign('adreq_draft')", "startAdsStudioCampaign('adreq_back')",
      "submitAdsStudioCampaign('adreq_draft', this)", "duplicateAdsStudioCampaign('adreq_draft', this, false)", "duplicateAdsStudioCampaign('adreq_paid', this, true)",
      'data-ads-studio-open-draft="1"', 'id="ads-studio-campaign-list"'];
    const missing = want.filter(piece => !html.includes(piece));
    assert(!missing.length, `missing: ${missing.join(' | ')}`);
    const list = { innerHTML: '' };
    f.sandbox.document.getElementById = id => (id === 'ads-studio-campaign-list' ? list : null);
    f.sandbox.setTimeout = fn => { fn(); return 1; };
    f.run("onAdsStudioSearch('Beta')");
    assert(list.innerHTML.includes('Beta winter') && !list.innerHTML.includes('Alpha summer') && list.innerHTML.includes("duplicateAdsStudioCampaign('adreq_paid', this, true)"),
      'the campaigns tab search should filter with the full cards');
    f.run("_adsStudioActiveTab = 'dashboard'");
    list.innerHTML = '(untouched)';
    f.sandbox.document.getElementById = () => null;  // the Overview draws no #ads-studio-campaign-list
    f.run("onAdsStudioSearch('Alpha')");
    assert(list.innerHTML === '(untouched)', 'no list on screen: nothing is rewritten');
  });

  if (failed) {
    console.log(`${failed} check(s) failed.`);
    process.exit(1);
  }
  console.log('All checks passed.');
}

main().catch(error => {
  console.log(`  FAIL  the test itself stopped: ${error && error.stack ? error.stack : error}`);
  process.exit(1);
});
