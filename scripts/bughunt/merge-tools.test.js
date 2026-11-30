#!/usr/bin/env node
// Bug hunt group f18-merge-tools.
// src-main-64#1: "Merge all" folded two customers' same-named pages into one ownerless Meta page
//   (the owner rule was checked once, before the first merge copied an owner onto the Meta page).
// src-main-64#2: the "Merging N of M" line counted successes, so a failed page repeated its number.
// src-main-68#4: the customer merge dialog looked its group up by position; after live sync removed
//   an earlier group, a new keep/duplicate choice did nothing and Merge sent the old pair.
'use strict';

const fs = require('fs');
const path = require('path');
const loadBrowserSource = require('../helpers/load-browser-source.js');

const root = path.resolve(__dirname, '..', '..');
let failures = 0;
const results = [];

async function check(name, fn) {
  try {
    await fn();
    results.push(`ok   - ${name}`);
  } catch (error) {
    failures += 1;
    results.push(`FAIL - ${name}\n       ${error && error.message ? error.message : error}`);
  }
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

// The main bundle plus the admin-tools lazy bundle, in manifest order, in one sandbox.
function loadWithMergeTools() {
  const fixture = loadBrowserSource();
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'src', 'manifest.json'), 'utf8'));
  for (const file of manifest.lazy['admin-tools.js']) {
    fixture.run(fs.readFileSync(path.join(root, 'src', file), 'utf8'));
  }
  return fixture;
}

// A merge-tools sandbox whose writes land in local state, as the server echo would.
function mergeFixture({ failDeleteFor = [] } = {}) {
  const fixture = loadWithMergeTools();
  const { sandbox, state } = fixture;
  state.serverMode = false;
  state.language = 'en';
  state.customers = [{ id: 'c1', name: 'Customer One' }, { id: 'c2', name: 'Customer Two' }];
  const writes = [];
  const deletes = [];
  const progressTexts = [];
  const hooks = {};
  const progress = { classList: { add() {}, remove() {} } };
  Object.defineProperty(progress, 'textContent', {
    get() { return progressTexts[progressTexts.length - 1] || ''; },
    set(value) { progressTexts.push(String(value)); }
  });
  const realGet = sandbox.document.getElementById;
  sandbox.document.getElementById = id => (id === 'merge-all-progress' ? progress : realGet(id));
  sandbox.updateRecord = async (array, id, updates) => {
    const row = array.find(item => String(item.id) === String(id));
    if (!row) return false;
    writes.push({ collection: array === state.pages ? 'pages' : 'ads', id, updates: JSON.parse(JSON.stringify(updates)) });
    Object.assign(row, updates);
    if (hooks.onWrite) hooks.onWrite({ array, id, updates });
    return true;
  };
  sandbox.deleteRecord = async (array, id) => {
    if (failDeleteFor.includes(String(id))) return false;
    const row = array.find(item => String(item.id) === String(id));
    if (row) row._deleted = true;
    deletes.push(String(id));
    return true;
  };
  sandbox.closePageDuplicatesDialog = () => {};
  return { ...fixture, writes, deletes, progressTexts, hooks };
}

(async () => {
  await check('src-main-64#1: Merge all leaves two customers\' pages alone when the Meta page starts ownerless', async () => {
    const { sandbox, state, deletes } = mergeFixture();
    state.pages = [
      { id: 'meta', name: 'Offers', metaPageId: '33', customerIds: [] },
      { id: 'hand_c1', name: 'Offers', customerIds: ['c1'] },
      { id: 'hand_c2', name: 'offers', customerIds: ['c2'] }
    ];
    state.ads = [
      { id: 'ad_c1', pageId: 'hand_c1', customerId: 'c1', startDate: '2026-09-01' },
      { id: 'ad_c2', pageId: 'hand_c2', customerId: 'c2', startDate: '2026-09-01' }
    ];
    const jobs = sandbox.buildAllPageMergeJobs();
    assert(!jobs.some(job => job.loseId === 'hand_c2') || !jobs.some(job => job.loseId === 'hand_c1'),
      `both customers' pages were queued against one ownerless Meta page: ${jobs.map(job => job.loseId).join(',')}`);
    assert(jobs.differentOwners === 2, `the dialog should say 2 pages are left to the one-by-one dialog, got ${jobs.differentOwners}`);
    await sandbox.runAllPageMerges();
    const meta = state.pages.find(page => page.id === 'meta');
    const owners = (meta.customerIds || []).map(String);
    assert(!(owners.includes('c1') && owners.includes('c2')), `the Meta page now belongs to both customers: ${JSON.stringify(owners)}`);
    const adPages = state.ads.map(ad => ad.pageId);
    assert(!(adPages[0] === 'meta' && adPages[1] === 'meta'), 'both customers\' ads now sit on one page');
    assert(!(deletes.includes('hand_c1') && deletes.includes('hand_c2')), 'both hand-made pages were deleted');
  });

  await check('src-main-64#1: an ownerless hand-made page and pages of one customer still merge in bulk', async () => {
    const { sandbox, state, deletes } = mergeFixture();
    state.pages = [
      { id: 'meta', name: 'Offers', metaPageId: '33', customerIds: [] },
      { id: 'hand_a', name: 'Offers', customerIds: ['c1'] },
      { id: 'hand_b', name: 'offers', customerIds: ['c1', 'c2'] },
      { id: 'hand_none', name: 'Offers', customerIds: [] }
    ];
    state.ads = [];
    const jobs = sandbox.buildAllPageMergeJobs();
    assert(jobs.map(job => job.loseId).sort().join() === 'hand_a,hand_b,hand_none', `wrong jobs: ${jobs.map(job => job.loseId)}`);
    assert(jobs.differentOwners === 0, `nothing should be skipped, got ${jobs.differentOwners}`);
    await sandbox.runAllPageMerges();
    assert(deletes.slice().sort().join() === 'hand_a,hand_b,hand_none', `not every page merged: ${deletes}`);
  });

  await check('src-main-64#1: the run re-checks owners on the live pages before each merge', async () => {
    const fixture = mergeFixture();
    const { sandbox, state, deletes } = fixture;
    state.pages = [
      { id: 'meta', name: 'Offers', metaPageId: '33', customerIds: [] },
      { id: 'hand_none', name: 'Offers', customerIds: [] },
      { id: 'hand_c2', name: 'offers', customerIds: ['c2'] }
    ];
    state.ads = [{ id: 'ad_none', pageId: 'hand_none', customerId: 'c1', startDate: '2026-09-01' }];
    const jobs = sandbox.buildAllPageMergeJobs();
    assert(jobs.map(job => job.loseId).join() === 'hand_none,hand_c2', `unexpected job order: ${jobs.map(job => job.loseId)}`);
    // While the first page merges, live sync brings another admin's edit: the Meta page is now c1's.
    fixture.hooks.onWrite = ({ array }) => {
      if (array === state.ads) state.pages.find(page => page.id === 'meta').customerIds = ['c1'];
    };
    await sandbox.runAllPageMerges();
    assert(!deletes.includes('hand_c2'), 'a page of customer c2 was folded into a Meta page that had become c1\'s');
    assert(state.pages.find(page => page.id === 'meta').customerIds.join() === 'c1', 'the Meta page owners changed');
    const skipped = state.pages.find(page => page.id === 'hand_c2');
    assert(!skipped._deleted, 'the skipped page was deleted');
  });

  await check('src-main-64#2: the progress line shows the position, not the success count', async () => {
    const { sandbox, state, progressTexts } = mergeFixture({ failDeleteFor: ['p_alpha'] });
    state.pages = [
      { id: 'm_alpha', name: 'Alpha', metaPageId: '1', customerIds: [] },
      { id: 'p_alpha', name: 'Alpha', customerIds: [] },
      { id: 'm_beta', name: 'Beta', metaPageId: '2', customerIds: [] },
      { id: 'p_beta', name: 'Beta', customerIds: [] },
      { id: 'm_gamma', name: 'Gamma', metaPageId: '3', customerIds: [] },
      { id: 'p_gamma', name: 'Gamma', customerIds: [] }
    ];
    state.ads = [];
    await sandbox.runAllPageMerges();
    const running = progressTexts.filter(text => text.startsWith('Merging '));
    const expected = ['Merging 1 of 3: Alpha', 'Merging 2 of 3: Beta', 'Merging 3 of 3: Gamma'];
    assert(JSON.stringify(running) === JSON.stringify(expected), `progress read ${JSON.stringify(running)}`);
    assert(progressTexts[progressTexts.length - 1] === 'Merged 2 pages and moved 0 ads.', `summary read ${progressTexts[progressTexts.length - 1]}`);
  });

  // ---- Customer merge dialog ----------------------------------------------
  const customerMergeFixture = () => {
    const fixture = loadBrowserSource();
    const { sandbox, state } = fixture;
    state.serverMode = true;
    state.language = 'en';
    state.customers = [
      { id: 'a1', name: 'Aa One', phones: ['0911000001'], _lastModified: 1 },
      { id: 'a2', name: 'Aa Two', phones: ['0911000001'], _lastModified: 1 },
      { id: 'b1', name: 'Bb One', phones: ['0911000002'], _lastModified: 1 },
      { id: 'b2', name: 'Bb Two', phones: ['0911000002'], _lastModified: 1 },
      { id: 'x', name: 'Xx', phones: ['0911000003'], _lastModified: 1 },
      { id: 'y', name: 'Xy', phones: ['0911000003'], _lastModified: 1 },
      { id: 'z', name: 'Xz', phones: ['0911000003'], _lastModified: 1 }
    ];
    state.receipts = [{ id: 'r1', customerId: 'x' }, { id: 'r2', customerId: 'x' }];
    state.ads = [];
    state.pages = [];
    let renders = 0;
    sandbox.renderModal = () => { renders += 1; };
    const notes = [];
    sandbox.showNotification = (title, message) => notes.push(`${title}: ${message}`);
    return { ...fixture, notes, renders: () => renders };
  };

  await check('src-main-68#4: after live sync removes an earlier group, a new duplicate choice still applies', async () => {
    const { sandbox, state, run } = customerMergeFixture();
    const groups = run('findDuplicateCustomerGroups(state.customers)');
    assert(groups.length === 3, `expected 3 groups, got ${groups.length}`);
    assert(sandbox.setCustomerMergePairFromGroup(2) === true, 'the dialog did not open on group 3');
    state.activeModal = 'customer-merge';
    assert(state.modalData.keepCustomerId === 'x' && state.modalData.duplicateCustomerId === 'y',
      `opened on ${state.modalData.keepCustomerId}/${state.modalData.duplicateCustomerId}`);
    // A colleague merges a2 into a1: live sync tombstones a2 and group 1 vanishes.
    state.customers.find(customer => customer.id === 'a2')._deleted = true;
    sandbox.selectCustomerMergeDuplicate('z');
    assert(state.modalData.duplicateCustomerId === 'z', `choosing Z left the duplicate as ${state.modalData.duplicateCustomerId}`);
    sandbox.selectCustomerMergeKeep('z');
    assert(state.modalData.keepCustomerId === 'z', `choosing Z to keep left the kept record as ${state.modalData.keepCustomerId}`);
  });

  await check('src-main-68#4: a choice that cannot apply re-draws the dialog instead of doing nothing', async () => {
    const { sandbox, state, renders } = customerMergeFixture();
    sandbox.setCustomerMergePairFromGroup(2);
    state.activeModal = 'customer-merge';
    const before = renders();
    sandbox.selectCustomerMergeDuplicate('b1'); // not in the dialog's group
    assert(state.modalData.duplicateCustomerId === 'y', 'a customer from another group was accepted');
    assert(renders() > before, 'the dialog kept showing a pair it does not hold');
  });

  await check('src-main-68#4: Merge refuses when the selects show another pair than the one it would send', async () => {
    const { sandbox, state, notes } = customerMergeFixture();
    sandbox.setCustomerMergePairFromGroup(2);
    state.activeModal = 'customer-merge';
    let merged = null;
    sandbox.apiMergeCustomers = async body => { merged = body; throw new Error('must not be called'); };
    const realGet = sandbox.document.getElementById;
    sandbox.document.getElementById = id => {
      if (id === 'customer-merge-confirm') return { checked: true };
      if (id === 'customer-merge-keep') return { value: 'x' };
      if (id === 'customer-merge-duplicate') return { value: 'z' };
      return realGet(id);
    };
    try {
      await sandbox.handleModalSubmit();
    } catch (_) { /* a thrown "must not be called" is recorded in merged */ }
    sandbox.document.getElementById = realGet;
    assert(merged === null, `the merge sent ${JSON.stringify(merged && { keep: merged.keepCustomerId, duplicate: merged.duplicateCustomerId })} while the screen showed x/z`);
    assert(notes.some(note => /Check the choice/.test(note)), `no warning was shown: ${notes.join(' | ')}`);
  });

  for (const line of results) console.log(line);
  if (failures) {
    console.log(`\n${failures} check(s) failed`);
    process.exit(1);
  }
  console.log(`\nAll ${results.length} checks passed`);
})().catch(error => {
  console.error(error);
  process.exit(1);
});
