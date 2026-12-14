/**
 * Round-5 regression checks for src/systems/ads_studio/15j-studio-home.js.
 *
 * Drives the REAL src/ functions (the studio's one copy of the server summaries, studioData*, read by
 * Home, My ads, the request builder and Wallet) with the app's real navigation signal
 * (getNavigationSignal / cancelPendingRequests, 09-api-auth.js): every Back, Home or My ads tap ends in
 * navigateToInternal, which cancels the reads on their way.
 *
 *  #76 A summary read that a navigation cancels learned nothing, so it leaves the summary as due as it
 *      was. Before, it had already moved the slot's mark forward and used up the force, so after a
 *      send (or a withdraw or a stop) followed by a quick Home/Back, no screen read again: Home kept the
 *      old Available/Reserved for up to a minute, with no error and no Try again.
 *      - a forced read (studioDataRefresh after a money action) stays owed: the next screen reads at
 *        once, under the new page's signal, even while the old copy is younger than a minute and even
 *        when the synced rows have not moved yet;
 *      - a Try again that a navigation cancels is still answered on the next screen;
 *      - a read due because the synced rows changed is due again on the next screen;
 *      - nothing more: once the owed read answers, further draws read nothing; a read that ends
 *        normally owes nothing; a read cut off by its timeout stays a failure (Try again, the
 *        30-second wait), exactly as before.
 *
 * Run: node scripts/bughunt/r5-15j_studio_home.test.js
 */
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const loadBrowserSource = require('../helpers/load-browser-source.js');

const { run, sandbox, state } = loadBrowserSource();
// The app's navigation signal is a real AbortController (09-api-auth.js); the bare test realm has none.
sandbox.AbortController = AbortController;
sandbox.DOMException = DOMException;
// The Ads Studio is a lazy bundle: load its src/ fragments on top of the core ones.
const root = path.resolve(__dirname, '../..');
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'src/manifest.json'), 'utf8'));
for (const file of manifest.lazy['studio.js']) run(fs.readFileSync(path.join(root, 'src', file), 'utf8'));

// escapeHtml (02-security.js) escapes through a <div>: give the bare test document one that does it.
sandbox.document.createElement = () => {
  let text = '';
  return { set textContent(value) { text = String(value); },
    get innerHTML() { return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); } };
};

const DAY_MS = 86400000;
const UID = 'cust_r5';
const REQUEST_ID = 'adreq_r5_one';
const WALLET = '/api/studio/wallet/summary';
const CAMPAIGNS = '/api/studio/campaigns/summary';

state.serverMode = true;
state.currentView = 'ads-studio';
state.language = 'en';
const permissions = JSON.parse(JSON.stringify(run('PERMISSION_TEMPLATES.adsStudioCustomer.permissions')));
state.currentUser = { id: UID, name: 'Customer', role: 'Employee', permissions };
state.users = [state.currentUser];
state.serviceSubscriptions = [{ id: 'sub_r5', userId: UID, serviceId: 'ad_maker', status: 'active',
  expiresAt: new Date(Date.now() + 20 * DAY_MS).toISOString() }];

// The server: every GET waits until the test answers it. Like apiFetch, a read listens to the navigation
// signal it started under and ends with an AbortError when that signal is aborted (cancelPendingRequests).
const reads = [];
sandbox.__r5Read = (url, signal) => new Promise((resolve, reject) => {
  const read = { url, signal, resolve, reject };
  reads.push(read);
  const cancel = () => reject(new DOMException('The operation was aborted', 'AbortError'));
  if (signal && signal.aborted) return cancel();
  if (signal) signal.addEventListener('abort', cancel, { once: true });
});
run(`apiJson = (url, options) => __r5Read(String(url), getNavigationSignal());
     isServerModeEnabled = () => true;
     studioV2Rerender = () => {};
     0`);

const settle = async () => { for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve)); };
const readsOf = url => reads.filter(read => read.url === url);
const lastRead = url => readsOf(url).slice(-1)[0];
const walletAnswer = (availableMinor, reservedMinor) => ({
  usd: { availableMinor, reservedMinor, inAdsMinor: 0, spentMinor: 0, beingReturnedMinor: 0, addedMinor: 10000 },
  reserved: [], chains: [], inAds: [], pendingPayments: []
});
const want = (kind, force = false) => run('studioDataWant')(kind, force);
const wallet = () => run('studioDataValue')('wallet');
const minorIn = (html, key) => {
  const found = new RegExp(`data-testid="studio-money-${key}" data-minor="(-?\\d+)"`).exec(html);
  return found ? Number(found[1]) : null;
};

// A new session for each check: the slots start empty, one Draft of $40 and an empty ledger.
async function fresh() {
  run(`studioDataReset(''); cancelPendingRequests(); 0`);
  reads.length = 0;
  state.walletTransactions = [];
  state.adCampaignRequests = [{ id: REQUEST_ID, status: 'Draft', createdBy: UID, name: 'Spring sale',
    budgetType: 'lifetime', budgetMinorUSD: 4000, durationDays: 4, _created: 1, _lastModified: 100 }];
  // Home's first draw: both summaries are read and answered (Available $100.00, nothing reserved).
  want('campaigns');
  want('wallet');
  lastRead(CAMPAIGNS).resolve({});
  lastRead(WALLET).resolve(walletAnswer(10000, 0));
  await settle();
  assert.equal(wallet().usd.availableMinor, 10000, 'the first read filled the copy');
}

let failed = 0;
async function check(name, fn) {
  try { await fn(); console.log(`ok   ${name}`); }
  catch (error) { failed++; console.log(`FAIL ${name}\n     ${error.message}`); }
}

(async () => {
  await check('#76 a send, then Home before the forced reads answer: Home reads again and shows the reserved money', async () => {
    await fresh();
    // The customer sends the $40 request: the row is upserted as Submitted, the server reserves $40, and
    // the builder asks for both summaries again (15l: studioDataRefresh after the send).
    Object.assign(state.adCampaignRequests[0], { status: 'Submitted', _lastModified: 200 });
    run('studioDataRefresh')();
    const forced = lastRead(WALLET);
    assert.equal(readsOf(WALLET).length, 2, 'the money action asked the server');
    // Home is pressed before the answer: studioV2Go -> history.go -> popstate -> navigateToInternal.
    run('cancelPendingRequests')();
    await settle();
    assert.equal(forced.signal.aborted, true, 'the navigation cancelled the forced read');
    assert.equal(run('studioDataState')('wallet').failure, null, 'a cancelled read is not a failure');
    // Home draws (its redraw after the cancel, or the next one).
    const html = run('renderStudioHomeBody')();
    assert.equal(readsOf(WALLET).length, 3, 'Home must read the wallet again: the forced read never answered');
    assert.equal(readsOf(CAMPAIGNS).length, 3, 'and the campaigns summary too');
    assert.equal(minorIn(html, 'available'), 10000, 'until the answer, the copy on screen is the old one');
    const again = lastRead(WALLET);
    assert.equal(again.signal.aborted, false, 'the read goes under the new page\'s signal');
    lastRead(CAMPAIGNS).resolve({});
    again.resolve(walletAnswer(6000, 4000));
    await settle();
    const after = run('renderStudioHomeBody')();
    assert.equal(minorIn(after, 'available'), 6000, 'Available after the send');
    assert.equal(minorIn(after, 'reserved'), 4000, 'Reserved after the send');
    assert.equal(readsOf(WALLET).length, 3, 'nothing more is read once the copy is current');
  });

  await check('#76 a forced read cancelled before the synced rows moved (a stop, a payment) is still owed, and only once', async () => {
    await fresh();
    // The server moved money but no synced row says so yet: only the force makes the read due.
    run('studioDataRefresh')();
    run('cancelPendingRequests')();
    await settle();
    const started = want('wallet');
    assert.notEqual(started, null, 'the next screen reads, within the minute');
    assert.equal(want('wallet'), started, 'a second draw joins that read');
    assert.equal(readsOf(WALLET).length, 3);
    lastRead(WALLET).resolve(walletAnswer(9000, 0));
    await settle();
    assert.equal(wallet().usd.availableMinor, 9000);
    assert.equal(want('wallet'), null, 'once it answered, a later draw reads nothing');
    assert.notEqual(want('campaigns'), null, 'the campaigns read was owed too');
    lastRead(CAMPAIGNS).resolve({});
    await settle();
    assert.equal(want('campaigns'), null);
    // Unchanged: a forced read cut off by its own timeout (an AbortError while the navigation signal is
    // NOT aborted) is a failure, recorded, then the usual 30-second wait; the last good numbers stay.
    const count = readsOf(WALLET).length;
    run('studioDataRefresh')();
    lastRead(WALLET).reject(new DOMException('signal is aborted without reason', 'AbortError'));
    await settle();
    assert.ok(run('studioDataState')('wallet').failure, 'a timeout is a failure');
    assert.equal(want('wallet'), null, 'the next draw waits, as before');
    assert.equal(readsOf(WALLET).length, count + 1);
    assert.equal(wallet().usd.availableMinor, 9000, 'the last good numbers stay');
  });

  await check('#76 a Try again that a navigation cancels is answered on the next screen, not after the 30-second wait', async () => {
    await fresh();
    run('_studioData').slots.wallet.loadedAt -= 61000;  // the copy is old: the next draw reads
    want('wallet');
    lastRead(WALLET).reject(Object.assign(new Error('Failed to fetch'), { name: 'TypeError' }));
    await settle();
    assert.ok(run('studioDataState')('wallet').failure, 'the failed read is recorded');
    assert.equal(want('wallet'), null, 'a failed read waits before the next draw reads (unchanged)');
    run('studioDataRetry')();  // the Try again button
    const retried = readsOf(WALLET).length;
    run('cancelPendingRequests')();
    await settle();
    assert.notEqual(want('wallet'), null, 'the cancelled Try again still reads on the next screen');
    assert.equal(readsOf(WALLET).length, retried + 1);
  });

  await check('#76 a read due because the synced rows changed, cancelled by a navigation, is due again on the next screen', async () => {
    await fresh();
    run('_studioData').slots.wallet.loadedAt -= 5000;  // past the 4-second floor between change reads
    // Live sync brings a ledger row for the customer (an approval, a refund): the mark moves.
    state.walletTransactions = [{ id: 'wtx_r5', toUserId: UID, type: 'refund', _lastModified: 300 }];
    assert.notEqual(want('wallet'), null, 'the change makes the read due');
    run('cancelPendingRequests')();
    await settle();
    assert.notEqual(want('wallet'), null, 'the change was never read: the next screen reads it');
    lastRead(WALLET).resolve(walletAnswer(10500, 0));
    await settle();
    assert.equal(wallet().usd.availableMinor, 10500);
    assert.equal(want('wallet'), null, 'and then nothing more');
  });

  if (failed) { console.log(`\n${failed} check(s) failed`); process.exit(1); }
  console.log('\nall checks passed');
})();
