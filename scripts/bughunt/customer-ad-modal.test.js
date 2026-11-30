#!/usr/bin/env node
'use strict';
// Bug hunt w05-customer-ad-modal. Runs against the src/ fragments (not script.js):
//   src-main-68#2  Edit Customer threw "profileLinks.map is not a function" for a legacy customer whose
//                  profileLinks is one string (the server reads that shape), so the form never opened;
//   src-main-68#7  Edit Ad named the VIEWER (with their ADMIN badge) as the creator of a creatorless legacy
//                  ad, and of an ad that has only createdBy, while the Ads table said "Unknown"/the creator.
const assert = require('node:assert/strict');
const loadBrowserSource = require('../helpers/load-browser-source.js');

const ESCAPE = "Security.escapeHtml = s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\"/g, '&quot;')";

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

const viewer = { id: 'u-owner', role: 'Admin', permissions: {}, name: 'Owner Viewer' };
const staff = { id: 'u-staff', role: 'Employee', permissions: {}, name: 'Staff Creator' };

function setup() {
  const env = loadBrowserSource();
  const { sandbox, state, run } = env;
  run(ESCAPE);
  const made = [];
  const makeElement = sandbox.document.createElement;
  sandbox.document.createElement = tag => { const el = makeElement(tag); el.innerHTML = ''; made.push(el); return el; };
  sandbox.updateUrlParams = () => {};
  state.currentUser = viewer;
  state.users = [viewer, staff];
  state.language = 'en';
  state.customers = [];
  state.pages = [];
  state.receipts = [];
  state.ads = [];
  env.html = () => made.map(el => String(el.innerHTML || '')).join('\n');
  return env;
}

// ---- src-main-68#2 ----
function renderCustomer(customer) {
  const env = setup();
  env.state.customers = [customer];
  env.state.activeModal = 'customer';
  env.state.modalData = env.state.customers[0];
  env.sandbox.renderModal();
  return env.html();
}

check('src-main-68#2 Edit Customer opens for a legacy string profileLinks and shows that link', () => {
  const html = renderCustomer({ id: 'c-legacy', name: 'Legacy', platform: 'Facebook', phones: ['0922222222'], profileLinks: 'https://facebook.com/x' });
  assert.match(html, /class="customer-link[^"]*"[^>]*value="https:\/\/facebook\.com\/x"/);
  assert.equal((html.match(/class="customer-link /g) || []).length, 1, 'exactly one link input');
});

check('src-main-68#2 array profileLinks still render one input per link', () => {
  const html = renderCustomer({ id: 'c-modern', name: 'Modern', platform: 'Facebook', phones: ['0911111111'], profileLinks: ['https://facebook.com/a', 'https://facebook.com/b'] });
  assert.equal((html.match(/class="customer-link /g) || []).length, 2);
});

check('src-main-68#2 missing or empty profileLinks show the empty-links hint', () => {
  for (const profileLinks of [undefined, '', null, []]) {
    const html = renderCustomer({ id: 'c-none', name: 'None', platform: 'Facebook', phones: ['0933333333'], profileLinks });
    assert.equal((html.match(/class="customer-link /g) || []).length, 0, `no link input for ${JSON.stringify(profileLinks)}`);
    assert.match(html, /No profile links yet/);
  }
});

// ---- src-main-68#7 ----
const baseAd = {
  id: 'ad_legacy', recordType: 'ad', customerId: 'c1', pageId: 'p1', status: 'Active', paymentStatus: 'wont_pay',
  amountUSD: 0, amountLocal: 0, exchangeRate: 9.5, startDate: '2026-06-01', endDate: '2026-06-05',
  receiptAllocations: [], dueAllocations: [], mergedPaidAllocations: []
};

function renderAd(ad, { edit = true } = {}) {
  const env = setup();
  env.state.customers = [{ id: 'c1', name: 'Customer One', platform: 'Facebook', phones: ['0912345678'] }];
  // An Admin's ad form lists Meta-imported pages only.
  env.state.pages = [{ id: 'p1', name: 'Page One', customerIds: ['c1'], metaPageId: '1234567890' }];
  env.state.ads = ad ? [ad] : [];
  env.state.activeModal = 'ad';
  env.state.modalData = edit ? env.state.ads[0] : null;
  env.sandbox.renderModal();
  const html = env.html();
  const start = html.indexOf('id="ad-creator-id"');
  assert.ok(start > 0, 'creator block rendered');
  const block = html.slice(Math.max(0, start - 1500), start);
  const name = (block.match(/<span class="text-sm text-slate-600 dark:text-slate-300">([^<]*)<\/span>/) || [])[1];
  const badge = (block.match(/text-\[9px\] font-bold[^>]*>\s*([^<]*?)\s*<\/span>/) || [])[1];
  return { name, badge, tableName: ad ? env.run('resolveCreatorDisplayName')(env.state.ads[0], false) : null };
}

check('src-main-68#7 a creatorless legacy ad shows Unknown with the USER badge, not the viewer', () => {
  const out = renderAd({ ...baseAd });
  assert.equal(out.name, 'Unknown');
  assert.equal(out.badge, 'USER');
  assert.equal(out.name, out.tableName, 'modal agrees with the Ads table');
});

check('src-main-68#7 an ad with only createdBy shows that creator, like the Ads table', () => {
  const out = renderAd({ ...baseAd, createdBy: 'u-staff' });
  assert.equal(out.name, 'Staff Creator');
  assert.equal(out.badge, 'USER');
  assert.equal(out.name, out.tableName);
});

check('src-main-68#7 a creatorless ad with a createdByName stamp shows the stamp', () => {
  const out = renderAd({ ...baseAd, createdBy: 'u-gone', createdByName: 'Former Staff' });
  assert.equal(out.name, 'Former Staff');
  assert.equal(out.badge, 'USER');
});

check('src-main-68#7 an ad with creatorId still shows its creator and badge', () => {
  const staffAd = renderAd({ ...baseAd, creatorId: 'u-staff', createdBy: 'u-staff' });
  assert.deepEqual([staffAd.name, staffAd.badge], ['Staff Creator', 'USER']);
  const adminAd = renderAd({ ...baseAd, creatorId: 'u-owner' });
  assert.deepEqual([adminAd.name, adminAd.badge], ['Owner Viewer', 'ADMIN']);
});

check('src-main-68#7 the new-ad form still shows the current user as creator', () => {
  const out = renderAd(null, { edit: false });
  assert.deepEqual([out.name, out.badge], ['Owner Viewer', 'ADMIN']);
});

if (failures) {
  console.log(`\n${failures} check(s) failed`);
  process.exit(1);
}
console.log('\nall checks passed');
