/**
 * Round-5 regression checks for src/13b-merge-tools.js.
 *
 * Drives the REAL src/ functions: the startup fragments, then the admin-tools lazy bundle on top.
 *
 *  #42 The ad merge checked the pair, waited on the Meta status call, and only then read each ad's
 *      version from live state. A save that live sync brought during that wait went out with its new
 *      version and passed the server's check: a draft completed with a customer's money was unlinked
 *      and deleted, and a Meta link another admin had just given the kept ad was replaced. The pair is
 *      now checked again in the same step that reads the version, the kept ad again before the link,
 *      and the draft for money again before the delete.
 *  #43 A lost answer to the unlink (or the link) read as "nothing changed": the Meta ad ended up linked
 *      to neither ad and nothing said so. The write is now sent once more with the same operation id
 *      (the server replays it); when the answer is still lost the draft is put back, or the admin is
 *      told to check which ad holds the link instead of being given a wrong instruction.
 *  #44 The page merge deleted the old page without looking at its ads again: an ad saved on it while
 *      the ads were moving stayed on a deleted page and the merge reported success.
 *
 * Run: node scripts/bughunt/r5-13b_merge_tools.test.js
 */
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const loadBrowserSource = require('../helpers/load-browser-source.js');

const root = path.resolve(__dirname, '../..');
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'src/manifest.json'), 'utf8'));

// The merge tools ship in the admin-tools lazy bundle: load its src/ fragments on top of the core ones.
function loadWithAdminTools() {
  const fixture = loadBrowserSource();
  for (const file of manifest.lazy['admin-tools.js']) fixture.run(fs.readFileSync(path.join(root, 'src', file), 'utf8'));
  return fixture;
}

const latinWords = text => String(text).replace(/Meta/g, '').match(/[A-Za-z]{2,}/g) || [];

// ---- Ad merge -------------------------------------------------------------------------------------
// K ("keep"): the hand-made ad holding the customer's $50. D ("draft"): the empty draft the importer
// made for Meta ad 777 on the same page. The API wrappers are replaced by fakes that record every call
// and answer the way the server does; hooks let a test play live sync in the middle of a call.
function adMergeFixture() {
  const fixture = loadWithAdminTools();
  const { sandbox, state, run } = fixture;
  state.serverMode = true;
  state.language = 'en';
  state.customers = [{ id: 'c1', name: 'Customer One' }];
  state.receipts = [];
  state.pages = [{ id: 'meta_page', name: 'Hajj Travel', metaPageId: '5150', customerIds: [], _lastModified: 1 }];
  state.ads = [
    { id: 'keep', pageId: 'meta_page', customerId: 'c1', amountUSD: 50, isPaid: true, _lastModified: 100 },
    {
      id: 'draft', pageId: 'meta_page', metaAdId: '777', metaAdName: 'Meta draft',
      metaImportState: 'needs_completion', metaImportSource: 'meta_ads', amountUSD: 0, _lastModified: 200
    }
  ];
  run("var __mergeOps = 0; Security.generateSecureId = prefix => prefix + '_' + (++__mergeOps);");
  // The sandbox's setTimeout never calls back: the short pause before a repeat runs at once here.
  sandbox.setTimeout = fn => { Promise.resolve().then(fn); return 1; };
  const calls = [];
  const notes = [];
  const hooks = {};
  sandbox.showNotification = (title, message, type) => notes.push({ title, message, type });
  sandbox.apiMetaAdsStatus = async () => {
    if (hooks.duringStatus) hooks.duringStatus();
    return { configured: true, providerState: {} };
  };
  sandbox.apiUnlinkMetaAd = async (adId, expected, op) => {
    calls.push({ kind: 'unlink', adId, expected, op });
    if (hooks.unlink) return hooks.unlink({ adId, expected, op });
    const { metaAdId: _released, ...rest } = state.ads.find(ad => ad.id === adId);
    return { ad: { ...rest, metaLinkState: 'unlinked', _lastModified: rest._lastModified + 1 } };
  };
  sandbox.apiLinkMetaAd = async (adId, metaAdId, expected, op) => {
    calls.push({ kind: 'link', adId, metaAdId, expected, op });
    if (hooks.link) return hooks.link({ adId, metaAdId, expected, op });
    const row = state.ads.find(ad => ad.id === adId);
    return { ad: { ...row, metaAdId, _lastModified: row._lastModified + 1 } };
  };
  sandbox.deleteRecord = async (array, id) => {
    const row = array.find(item => item.id === id);
    calls.push({ kind: 'delete', adId: id, row: row ? JSON.parse(JSON.stringify(row)) : null });
    if (row) row._deleted = true;
    return true;
  };
  // The server's answer replaces the local row, as the real batch does.
  sandbox.applyValidatedServerEntityBatch = entries => {
    for (const { collection, entity } of entries) {
      const list = state[collection];
      const index = list.findIndex(row => String(row.id) === String(entity.id));
      if (index === -1) list.unshift(entity); else list[index] = entity;
    }
  };
  // Live sync installs a newer copy of a row in place (applyServerDelta: arr[idx] = clean).
  const liveSync = (id, changes) => {
    const index = state.ads.findIndex(ad => ad.id === id);
    state.ads[index] = { ...state.ads[index], ...changes };
  };
  const ad = id => state.ads.find(row => row.id === id);
  const trail = () => calls.map(call => [call.kind, call.adId, call.expected]);
  return { ...fixture, calls, notes, hooks, liveSync, ad, trail };
}

// ---- Page merge -----------------------------------------------------------------------------------
function pageMergeFixture() {
  const fixture = loadWithAdminTools();
  const { sandbox, state } = fixture;
  state.serverMode = false;  // a local app has no closed months to read
  state.language = 'en';
  state.customers = [{ id: 'c1', name: 'Customer One' }];
  state.pages = [
    { id: 'meta', name: 'Hajj Travel', metaPageId: '9911', customerIds: [], _lastModified: 10 },
    { id: 'hand', name: 'Hajj Travel', customerIds: [], _lastModified: 11 }
  ];
  state.ads = [
    { id: 'a1', pageId: 'hand', customerId: 'c1', amountUSD: 20, startDate: '2026-11-01', _lastModified: 5 },
    { id: 'a2', pageId: 'hand', customerId: 'c1', amountUSD: 30, startDate: '2026-11-02', _lastModified: 6 }
  ];
  const writes = [];
  const deletes = [];
  const notes = [];
  const hooks = {};
  sandbox.showNotification = (title, message, type) => notes.push({ title, message, type });
  sandbox.updateRecord = async (array, id, updates) => {
    const row = array.find(item => String(item.id) === String(id));
    if (!row) return false;
    writes.push({ collection: array === state.pages ? 'pages' : 'ads', id: String(id) });
    Object.assign(row, updates);
    if (hooks.afterWrite) hooks.afterWrite({ array, id: String(id) });
    return true;
  };
  sandbox.deleteRecord = async (array, id) => {
    deletes.push(String(id));
    const row = array.find(item => String(item.id) === String(id));
    if (row) row._deleted = true;
    return true;
  };
  sandbox.closePageDuplicatesDialog = () => {};
  // An employee's form still lists the old page: while the first ad moves, live sync brings a new ad saved on it.
  const newAdDuringFirstMove = () => {
    let added = false;
    hooks.afterWrite = ({ array }) => {
      if (added || array !== state.ads) return;
      added = true;
      state.ads.push({ id: 'a3_new', pageId: 'hand', customerId: 'c1', amountUSD: 15, startDate: '2026-11-03', _lastModified: 7 });
    };
  };
  return { ...fixture, writes, deletes, notes, hooks, newAdDuringFirstMove };
}

let failed = 0;
async function check(name, fn) {
  try { await fn(); console.log(`ok   ${name}`); }
  catch (error) { failed++; console.log(`FAIL ${name}\n     ${error.message}`); }
}

(async () => {
  // ---- #42 ----------------------------------------------------------------------------------------
  await check('#42 a customer and a receipt saved on the draft during the Meta check stop the merge before any write', async () => {
    const { sandbox, ad, notes, hooks, liveSync, trail } = adMergeFixture();
    // The admin clicked on a screen that still showed the empty draft. While the status call is out,
    // live sync installs the employee's completion: customer c1 and a $30 allocation from receipt r9.
    hooks.duringStatus = () => liveSync('draft', {
      customerId: 'c1', paymentStatus: 'paid', receiptAllocations: [{ receiptId: 'r9', amountUSD: 30 }], _lastModified: 300
    });
    await sandbox.runAdMerge('keep', 'draft');
    assert.deepEqual(trail(), [], `before: unlink(draft, 300), link(keep), delete(draft) - got ${JSON.stringify(trail())}`);
    assert.equal(ad('draft').metaAdId, '777', 'the draft keeps its Meta link');
    assert.ok(!ad('draft')._deleted, 'the draft holding the customer\'s money is not deleted');
    assert.deepEqual(notes.map(note => [note.title, note.type]), [['Cannot merge', 'warning']]);
    assert.match(notes[0].message, /customer, an amount or a receipt/);
  });

  await check('#42 a draft another admin links to a different Meta ad during the Meta check is not merged: no link is touched', async () => {
    for (const language of ['en', 'ar']) {
      const { sandbox, state, ad, notes, hooks, liveSync, trail } = adMergeFixture();
      state.language = language;
      // The admin confirmed merging Meta ad 777. While the status call is out, live sync installs another
      // admin's re-link of the draft to Meta ad 888: still an empty imported copy on the same page.
      hooks.duringStatus = () => liveSync('draft', { metaAdId: '888', _lastModified: 210 });
      await sandbox.runAdMerge('keep', 'draft');
      assert.deepEqual(trail(), [], `without the check: unlink(draft) dropped 888, link(keep, 777), delete(draft) - got ${JSON.stringify(trail())}`);
      assert.equal(ad('draft').metaAdId, '888', 'the other admin\'s link stays');
      assert.ok(!ad('keep').metaAdId, 'the kept ad gains no link');
      assert.equal(notes.length, 1, JSON.stringify(notes));
      assert.equal(notes[0].type, 'warning');
      if (language === 'en') {
        assert.deepEqual([notes[0].title, notes[0].message], ['Cannot merge', 'The ad changed during the merge. Refresh and try again.']);
      } else {
        assert.match(notes[0].message, /تغيّر الإعلان أثناء الدمج/);
        assert.deepEqual(latinWords(notes[0].title + notes[0].message), []);
      }
    }
  });

  await check('#42 a harmless change during the Meta check still merges, with the version of the row that was checked', async () => {
    const { sandbox, ad, notes, hooks, liveSync, trail } = adMergeFixture();
    hooks.duringStatus = () => liveSync('draft', { metaSpend: 4.2, _lastModified: 250 });  // a background Meta refresh
    await sandbox.runAdMerge('keep', 'draft');
    assert.deepEqual(trail(), [['unlink', 'draft', 250], ['link', 'keep', 100], ['delete', 'draft', undefined]]);
    assert.equal(ad('keep').metaAdId, '777');
    assert.equal(notes[notes.length - 1].title, 'Merged');
  });

  await check('#42 a Meta link another admin gives the kept ad during the unlink is never replaced; the draft gets its link back', async () => {
    const { sandbox, calls, ad, notes, hooks, liveSync } = adMergeFixture();
    hooks.unlink = ({ adId }) => {
      // While the unlink is out, live sync installs the other admin's link: the kept ad now holds Meta ad 555.
      liveSync('keep', { metaAdId: '555', _lastModified: 150 });
      const { metaAdId: _released, ...rest } = ad(adId);
      return { ad: { ...rest, _lastModified: 201 } };
    };
    await sandbox.runAdMerge('keep', 'draft');
    const links = calls.filter(call => call.kind === 'link').map(call => [call.adId, call.metaAdId, call.expected]);
    assert.ok(!links.some(([adId]) => adId === 'keep'), `before: link(keep, 777, 150) replaced Meta ad 555 - ${JSON.stringify(links)}`);
    assert.deepEqual(links, [['draft', '777', 201]], 'the draft takes its Meta link back');
    assert.ok(!calls.some(call => call.kind === 'delete'), 'the draft is not deleted');
    assert.equal(ad('keep').metaAdId, '555');
    assert.equal(ad('draft').metaAdId, '777');
    const errors = notes.filter(note => note.type === 'error');
    assert.equal(errors.length, 1, `one failure toast, no "Needs your attention": ${JSON.stringify(notes)}`);
    assert.equal(errors[0].message, 'The ad changed during the merge. Refresh and try again.');
  });

  await check('#42 a draft given a customer and a receipt while Meta answers the link is kept, not deleted', async () => {
    for (const language of ['en', 'ar']) {
      const { sandbox, state, calls, ad, notes, hooks, liveSync } = adMergeFixture();
      state.language = language;
      hooks.link = ({ adId, metaAdId }) => {
        // The link waits on Meta; live sync brings an employee's completion of the (now unlinked) draft.
        liveSync('draft', { customerId: 'c1', receiptAllocations: [{ receiptId: 'r9', amountUSD: 30 }], _lastModified: 260 });
        return { ad: { ...ad(adId), metaAdId, _lastModified: 101 } };
      };
      await sandbox.runAdMerge('keep', 'draft');
      assert.ok(!calls.some(call => call.kind === 'delete'), 'before: the draft holding the customer\'s $30 allocation was deleted');
      assert.equal(ad('keep').metaAdId, '777', 'the link itself moved');
      assert.ok(!ad('draft')._deleted);
      assert.equal(notes.length, 1, JSON.stringify(notes));
      assert.equal(notes[0].type, 'warning');
      if (language === 'en') {
        assert.equal(notes[0].title, 'Linked');
        assert.match(notes[0].message, /so it was kept/);
      } else {
        assert.match(notes[0].message, /فلم تُحذف/);
        assert.deepEqual(latinWords(notes[0].title + notes[0].message), []);
      }
    }
  });

  // ---- #43 ----------------------------------------------------------------------------------------
  await check('#43 a lost answer to the unlink is asked again with the same operation id, and the merge finishes', async () => {
    const { sandbox, calls, ad, notes, hooks, trail } = adMergeFixture();
    let tries = 0;
    hooks.unlink = ({ adId }) => {
      tries += 1;
      // The server committed the first unlink and its answer was lost; the repeat is replayed.
      if (tries === 1) throw new TypeError('Failed to fetch');
      const { metaAdId: _released, ...rest } = ad(adId);
      return { ad: { ...rest, _lastModified: 201 }, replayed: true };
    };
    await sandbox.runAdMerge('keep', 'draft');
    const unlinks = calls.filter(call => call.kind === 'unlink');
    assert.equal(unlinks.length, 2, 'before: one try, then only "Merge failed: Failed to fetch" with the Meta ad linked to neither ad');
    assert.equal(unlinks[1].op, unlinks[0].op, 'the repeat reuses the operation id, so the server replays it');
    assert.equal(unlinks[1].expected, 200);
    assert.deepEqual(trail(), [['unlink', 'draft', 200], ['unlink', 'draft', 200], ['link', 'keep', 100], ['delete', 'draft', undefined]]);
    assert.equal(ad('keep').metaAdId, '777');
    assert.deepEqual(notes.map(note => [note.title, note.type]), [['Merged', 'success']]);
  });

  await check('#43 an unlink whose answer is lost twice is treated as possibly made: the draft is put back', async () => {
    const { sandbox, calls, ad, notes, hooks } = adMergeFixture();
    hooks.unlink = () => { throw new TypeError('Failed to fetch'); };
    // The draft still holds its link (the unlink never landed): putting it back only refreshes it.
    hooks.link = ({ adId, metaAdId }) => ({ ad: { ...ad(adId), metaAdId, _lastModified: 202 } });
    await sandbox.runAdMerge('keep', 'draft');
    assert.equal(calls.filter(call => call.kind === 'unlink').length, 2);
    const links = calls.filter(call => call.kind === 'link').map(call => [call.adId, call.metaAdId, call.expected]);
    assert.deepEqual(links, [['draft', '777', 200]], `before: no restore was tried - ${JSON.stringify(links)}`);
    assert.ok(!calls.some(call => call.kind === 'delete'));
    assert.equal(ad('draft').metaAdId, '777');
    assert.ok(!notes.some(note => note.title === 'Needs your attention'), 'the draft was put back: nothing to check');
    assert.deepEqual(notes.map(note => [note.title, note.type]), [['Merge failed', 'error']]);
  });

  await check('#43 when the draft cannot be put back after lost answers, the admin is told to check where Meta ad 777 is', async () => {
    const { sandbox, calls, notes, hooks } = adMergeFixture();
    hooks.unlink = () => { throw new TypeError('Failed to fetch'); };
    // The unlink had committed: the restore goes out with the draft's old version and is refused.
    hooks.link = () => { throw Object.assign(new Error('Conflict: ad has changed'), { status: 409 }); };
    await sandbox.runAdMerge('keep', 'draft');
    assert.deepEqual(calls.filter(call => call.kind === 'link').map(call => call.adId), ['draft'], 'the restore was tried');
    const attention = notes.find(note => note.title === 'Needs your attention');
    assert.ok(attention, `before: no message at all, and the pair disappeared from the merge tool - ${JSON.stringify(notes)}`);
    assert.match(attention.message, /Meta ad 777/);
    assert.match(attention.message, /link the imported copy back to it by hand/);
    assert.ok(!calls.some(call => call.kind === 'delete'));
  });

  await check('#43 a lost answer to the link is asked again with the same operation id, and the merge finishes', async () => {
    const { sandbox, calls, ad, notes, hooks, trail } = adMergeFixture();
    let tries = 0;
    hooks.link = ({ adId, metaAdId, op }) => {
      if (adId === 'keep') {
        tries += 1;
        // Meta was slow: the 20 s wait ran out after the server had linked the kept ad. The repeat is replayed.
        if (tries === 1) throw Object.assign(new Error('The user aborted a request.'), { name: 'AbortError' });
      }
      return { ad: { ...ad(adId), metaAdId, metaLastOperationId: op, _lastModified: 101 }, replayed: true };
    };
    await sandbox.runAdMerge('keep', 'draft');
    const links = calls.filter(call => call.kind === 'link');
    assert.deepEqual(links.map(call => call.adId), ['keep', 'keep'], `before: the restore ran against a link that had landed - ${JSON.stringify(links.map(call => call.adId))}`);
    assert.equal(links[1].op, links[0].op, 'the repeat reuses the operation id');
    assert.deepEqual(trail().slice(-1), [['delete', 'draft', undefined]]);
    assert.equal(ad('keep').metaAdId, '777');
    assert.deepEqual(notes.map(note => [note.title, note.type]), [['Merged', 'success']]);
  });

  await check('#43 a link whose answer is lost twice never tells the admin to link the draft back when the kept ad may hold the link', async () => {
    for (const language of ['en', 'ar']) {
      const { sandbox, state, calls, notes, hooks } = adMergeFixture();
      state.language = language;
      hooks.link = ({ adId }) => {
        // The kept ad's link landed on the server; both answers were lost.
        if (adId === 'keep') throw new TypeError('Failed to fetch');
        // The restore: the server refuses, the kept ad holds Meta ad 777 now.
        throw Object.assign(new Error('This Meta ad is already linked to another Albayan ad'), { status: 409 });
      };
      await sandbox.runAdMerge('keep', 'draft');
      assert.deepEqual(calls.filter(call => call.kind === 'link').map(call => call.adId), ['keep', 'keep', 'draft']);
      const attention = notes.find(note => note.type === 'error' && note.message.includes('777'));
      assert.ok(attention, `a message names Meta ad 777: ${JSON.stringify(notes)}`);
      if (language === 'en') {
        assert.ok(!/is left unlinked/.test(attention.message), `before: "the imported copy is left unlinked. Link it back by hand", which the server refuses - ${attention.message}`);
        assert.match(attention.message, /if the kept ad shows it, the merge is done/);
      } else {
        assert.ok(!attention.message.includes('وبقيت النسخة المستوردة بدون ربط'), attention.message);
        assert.match(attention.message, /انقطع الاتصال أثناء الدمج/);
        assert.deepEqual(latinWords(attention.title + attention.message), []);
      }
    }
  });

  await check('#43 a refusal is final and is not sent again; neither is a write after the account changed', async () => {
    for (const error of [
      Object.assign(new Error('Conflict: ad has changed'), { status: 409 }),
      Object.assign(new Error('Authenticated session changed while data was loading'), { code: 'SERVER_SESSION_CHANGED' })
    ]) {
      const { sandbox, calls, notes, hooks } = adMergeFixture();
      hooks.unlink = () => { throw error; };
      await sandbox.runAdMerge('keep', 'draft');
      assert.deepEqual(calls.map(call => call.kind), ['unlink'], `sent again after: ${error.message}`);
      assert.ok(!notes.some(note => note.title === 'Needs your attention'));
    }
  });

  // ---- #44 ----------------------------------------------------------------------------------------
  await check('#44 an ad saved on the old page while the ads move keeps the page, and the merge says so', async () => {
    const { sandbox, state, deletes, newAdDuringFirstMove } = pageMergeFixture();
    newAdDuringFirstMove();
    const result = await sandbox._mergeOnePageIntoMeta('meta', 'hand');
    assert.deepEqual(deletes, [], 'before: the old page was deleted with the new ad still on it');
    assert.equal(result.ok, false, 'before: the merge reported success');
    assert.equal(result.moved, 2);
    assert.match(result.reason, /1 more ad was saved on the old page during the merge, so the old page was kept/);
    assert.equal(state.ads.find(ad => ad.id === 'a3_new').pageId, 'hand');
    assert.ok(!state.pages.find(page => page.id === 'hand')._deleted);
    // Running it again moves the new ad and only then removes the page.
    const again = await sandbox._mergeOnePageIntoMeta('meta', 'hand');
    assert.equal(again.ok, true, again.reason);
    assert.deepEqual(deletes, ['hand']);
    assert.deepEqual(state.ads.map(ad => [ad.id, ad.pageId]), [['a1', 'meta'], ['a2', 'meta'], ['a3_new', 'meta']]);
  });

  await check('#44 the one-page dialog and Merge all both report the kept page instead of "Merged"', async () => {
    const single = pageMergeFixture();
    single.newAdDuringFirstMove();
    await single.sandbox.runPageMerge('meta', 'hand');
    assert.deepEqual(single.notes.map(note => [note.title, note.type]), [['Merge did not finish', 'warning']], JSON.stringify(single.notes));
    const bulk = pageMergeFixture();
    bulk.newAdDuringFirstMove();
    await bulk.sandbox.runAllPageMerges();
    assert.deepEqual(bulk.deletes, []);
    assert.deepEqual(bulk.notes.map(note => [note.title, note.type]), [['Merged with some left over', 'warning']], JSON.stringify(bulk.notes));
    // Arabic words for the same result.
    const arabic = pageMergeFixture();
    arabic.state.language = 'ar';
    arabic.newAdDuringFirstMove();
    const result = await arabic.sandbox._mergeOnePageIntoMeta('meta', 'hand');
    assert.match(result.reason, /حُفظ 1 إعلان آخر على الصفحة القديمة/);
    assert.deepEqual(latinWords(result.reason.replace('Hajj Travel', '')), [], 'only the stored page name is not Arabic');
  });

  await check('#44 a merge with nothing saved meanwhile still removes the old page', async () => {
    const { sandbox, deletes, writes } = pageMergeFixture();
    const result = await sandbox._mergeOnePageIntoMeta('meta', 'hand');
    assert.equal(result.ok, true, result.reason);
    assert.deepEqual(writes.map(write => write.id), ['a2', 'a1']);  // getAdsForPage: newest first
    assert.deepEqual(deletes, ['hand']);
  });

  console.log(failed ? `\n${failed} check(s) failed` : '\nAll checks passed');
  process.exit(failed ? 1 : 0);
})().catch(error => {
  console.error(error);
  process.exit(1);
});
