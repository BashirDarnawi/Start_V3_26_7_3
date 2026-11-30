#!/usr/bin/env node
/**
 * Bug hunt, November 2026, group u3-studio-lapsed-help (u3-studio-lapsed-help#1, #2): the classic Ads
 * Studio of a customer whose ad_maker plan has lapsed (renderAdsStudioView's read-only page).
 *
 * - #1: with the Help service on, the page drew "Ask about this" on each request, "Open the ticket" on a
 *   request whose stop was asked for, the stop sheet's "Open the ticket" and the wallet's "Ask about this
 *   payment". Each moved the tab to 'help' and redrew, but the lapsed page never drew Help (tickets need
 *   no plan), so the same page came back. It now draws Help with a Back button.
 * - #2: the read-only list offered Delete / Archive, but the server's DELETE of a campaign request needs
 *   the plan (403), so the press could only fail. The lapsed list no longer offers it.
 *
 * Loads the authoritative src/ files (scripts/helpers/load-browser-source.js, then the lazy studio.js
 * files in manifest order). Run: node scripts/bughunt/studio-lapsed-help.test.js
 */
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const loadBrowserSource = require('../helpers/load-browser-source.js');

const ROOT = path.join(__dirname, '..', '..');
const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'src', 'manifest.json'), 'utf8'));
const DAY_MS = 86400000;
const TICKET = `tkt_${'a1'.repeat(20)}`;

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

// A customer with the adsStudioCustomer preset in the classic layout; /me says whether Help is on.
function studio({ shell = true, plan = 'ended', help = true } = {}) {
  const fixture = loadAt(shell ? '/studio' : '/ads-studio');
  const { sandbox, state, run } = fixture;
  for (const file of manifest.lazy['studio.js']) run(fs.readFileSync(path.join(ROOT, 'src', file), 'utf8'));
  run('Security').escapeHtml = value => (value === null || value === undefined ? '' : String(value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;'));
  sandbox.renderStudioV2View = () => '';
  sandbox.studioV2Frame = () => '';  // the classic layout
  sandbox.studioMe = () => ({ ui: 'classic', services: { help, stopRequest: help, tiktok: false } });
  sandbox.isServerModeEnabled = () => true;
  sandbox.refreshAdsStudioLimits = () => {};
  sandbox.apiJson = async () => ({});
  sandbox.studioApi = async () => ({ items: [], nextCursor: null });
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
  state.adCampaignRequests = [
    ad('adreq_draft', 'Alpha summer', 'Draft'),
    ad('adreq_paid', 'Beta winter', 'Approved', { paidMinorUSD: 2000 }),
    ad('adreq_live', 'Kappa noon', 'Approved', { paidMinorUSD: 2000, publishStatus: 'active', startDate: '2020-01-01',
      stopRequestedAt: '2026-11-01T10:00:00Z', stopRequestTicketId: TICKET }),
    ad('adreq_done', 'Epsilon dusk', 'Stopped', { paidMinorUSD: 2000, refundMinorUSD: 2000 })
  ];
  return fixture;
}

function page(fixture) {
  const { sandbox, run } = fixture;
  const screen = { html: String(run('renderAdsStudioView()')) };
  sandbox.render = () => { screen.html = String(run('renderAdsStudioView()')); };
  sandbox.setTimeout = fn => { fn(); return 1; };
  return screen;
}

const onclicks = html => Array.from(String(html).matchAll(/onclick="([^"]*)"/g), match => match[1].replace(/&#39;/g, "'"));
const HELP_PRESS = /studioHelpAskAbout\(|studioHelpOpen\(|studioStopOpenTicket\(/;
const HELP_SCREEN = 'data-testid="studio-help"';
const LAPSED = 'Your subscription has ended.';

async function main() {
  console.log('Bug hunt u3: Help and Delete / Archive on the classic Ads Studio of a lapsed plan');

  await check('the fixture: lapsed plan, Help on, the Help tab is known to the classic layout', () => {
    const f = studio();
    assert(f.run('adsStudioCanUse()') === false && f.run('studioHelpClassicTab()') === true, 'expected a lapsed customer with Help on');
    const html = String(f.run('renderAdsStudioView()'));
    assert(html.includes(LAPSED), 'expected the lapsed page');
    assert(html.includes("studioHelpAskAbout('campaign', 'adreq_paid')") && html.includes(`studioHelpOpen('${TICKET}')`),
      'the lapsed page draws "Ask about this" and "Open the ticket"');
  });

  await check('u3-studio-lapsed-help#1: every Help press on the lapsed page (Ask about this, Open the ticket) opens Help instead of redrawing the same page', async () => {
    for (const shell of [true, false]) {
      const f = studio({ shell });
      const screen = page(f);
      const before = screen.html;
      const presses = onclicks(before).filter(code => HELP_PRESS.test(code));
      assert(presses.length >= 3, `expected the Help presses on the page, found ${presses.length}`);
      const dead = [];
      for (const code of presses) {
        f.run("_adsStudioActiveTab = 'dashboard'");
        screen.html = before;
        await f.run(`(async () => { ${code.replace(/\bthis\b/g, 'null')}; })()`);
        if (!screen.html.includes(HELP_SCREEN)) dead.push(code);
      }
      assert(!dead.length, `${shell ? 'studio shell' : 'main app'}: same page after ${dead.join(' | ')}`);
    }
  });

  await check('u3-studio-lapsed-help#1: the wallet\'s "Ask about this payment" and the stop sheet\'s "Open the ticket" open Help on the lapsed page', async () => {
    const f = studio();
    const screen = page(f);
    assert(f.run("studioHelpAskAbout('payment', 'PAY-ABCD1234')") === true, 'the press should be taken');
    assert(screen.html.includes(HELP_SCREEN) && screen.html.includes('data-view="new"') && screen.html.includes('PAY-ABCD1234'),
      'the New ticket form about the payment should be on screen');
    f.run("_adsStudioActiveTab = 'dashboard'");
    f.sandbox.render();
    assert(!screen.html.includes(HELP_SCREEN), 'back on the lapsed page');
    f.run(`studioStopOpenTicket('${TICKET}')`);
    assert(screen.html.includes(HELP_SCREEN) && screen.html.includes('data-view="thread"'), 'the ticket thread should be on screen');
  });

  await check('u3-studio-lapsed-help#1: Help on the lapsed page has a Back button that returns to the read-only list', () => {
    const f = studio();
    const screen = page(f);
    f.run("studioHelpAskAbout('campaign', 'adreq_paid')");
    assert(screen.html.includes(HELP_SCREEN), 'Help should be drawn');
    const back = onclicks(screen.html).find(code => code === "setAdsStudioTab('dashboard')");
    assert(back, 'no way back from Help to the lapsed page');
    f.run(back);
    assert(!screen.html.includes(HELP_SCREEN) && screen.html.includes(LAPSED) && screen.html.includes('Beta winter'), 'Back should show the lapsed list again');
  });

  await check('Help off on a lapsed plan: no Help button and no Help screen (unchanged)', () => {
    const f = studio({ help: false });
    const screen = page(f);
    assert(!onclicks(screen.html).some(code => HELP_PRESS.test(code)), 'no Help press while the service is off');
    f.run("_adsStudioActiveTab = 'help'");
    f.sandbox.render();
    assert(!screen.html.includes(HELP_SCREEN) && screen.html.includes(LAPSED), 'Help stays closed while the service is off');
  });

  await check('an active plan: the classic Help tab still opens from "Ask about this" (unchanged)', () => {
    const f = studio({ plan: 'active' });
    const screen = page(f);
    f.run("_adsStudioActiveTab = 'campaigns'");
    f.sandbox.render();
    f.run("studioHelpAskAbout('campaign', 'adreq_paid')");
    assert(f.run('_adsStudioActiveTab') === 'help' && screen.html.includes(HELP_SCREEN) && screen.html.includes('sc-main'), 'the Help tab in the full studio');
  });

  await check('u3-studio-lapsed-help#2: the lapsed list offers no Delete / Archive (the server\'s DELETE needs the plan); Stop & refund stays', () => {
    for (const shell of [true, false]) {
      const f = studio({ shell });
      const html = String(f.run('renderAdsStudioView()'));
      const dead = onclicks(html).filter(code => /deleteAdsStudioCampaign\(/.test(code));
      assert(!dead.length, `${shell ? 'studio shell' : 'main app'}: ${dead.length} Delete / Archive press(es) the server refuses: ${dead.join(' | ')}`);
      assert(html.includes("stopAdsStudioCampaign('adreq_paid'"), 'Stop & refund stays on the lapsed list');
    }
  });

  await check('an active plan still offers Delete and Archive (unchanged)', () => {
    const f = studio({ plan: 'active' });
    f.run("_adsStudioActiveTab = 'campaigns'");
    const html = String(f.run('renderAdsStudioView()'));
    assert(html.includes("deleteAdsStudioCampaign('adreq_draft'") && html.includes("deleteAdsStudioCampaign('adreq_done'"), 'Delete and Archive with the plan');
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
