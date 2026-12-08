#!/usr/bin/env node
// Bug hunt round 3, src/15-modals.js.
//  #1 The "Meta pages only" picker rule for an Admin also gated the EDIT form: with no Meta-imported
//     page, Edit on any existing ad showed the "No Pages Found" card instead of the form.
//  #2 A New Ad 'create' attempt whose answer was lost survived its closed form for the whole page
//     session: a later, deliberately identical new ad was replayed as the first one ("created", but no
//     second ad), and once the first ad was deleted every identical Save answered 404 until a reload.
// Loads the authoritative src/ fragments (never the generated bundles). Exits 1 on any failed check.
const loadBrowserSource = require('../helpers/load-browser-source.js');

let failures = 0;
function check(name, ok, detail = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok || !detail ? '' : ` -- ${detail}`}`);
  if (!ok) failures += 1;
}

// ---------- #1 ----------
function renderAd({ pages, modalData, user }) {
  const f = loadBrowserSource();
  const { sandbox, state } = f;
  const made = [];
  const makeElement = sandbox.document.createElement;
  sandbox.document.createElement = tag => { const el = makeElement(tag); el.innerHTML = ''; made.push(el); return el; };
  sandbox.updateUrlParams = () => {};
  if (user) { state.currentUser = user; state.users = [user]; }
  state.customers = [{ id: 'c1', name: 'Customer' }];
  state.pages = pages;
  state.ads = modalData ? [modalData] : [];
  state.activeModal = 'ad';
  state.modalData = modalData;
  let error = '';
  try { sandbox.renderModal(); } catch (e) { error = String(e && e.stack || e); }
  return { html: made.map(el => String(el.innerHTML || '')).join('\n'), error };
}
const PLAIN_PAGE = { id: 'p1', name: 'Plain Shop Page' };
const OLD_AD = { id: 'ad1', customerId: 'c1', pageId: 'p1', amountUSD: 10, paymentStatus: 'not_paid',
  status: 'Active', startDate: '2026-12-01', endDate: '2026-12-05', createdBy: 'admin' };
{
  const { html, error } = renderAd({ pages: [PLAIN_PAGE], modalData: { ...OLD_AD } });
  check('#1 an Admin with no Meta page opens the Edit form of an existing ad',
    !error && html.includes('Edit Ad') && html.includes('id="ad-page"') && !html.includes('No Pages Found'),
    error || html.slice(0, 200));
  check('#1 that Edit form keeps the ad\'s own page', /id="ad-page" value="p1"/.test(html));
  check('#1 the picker list stays Meta-only for the Admin', !html.includes('data-record-id="p1"'));
}
{
  const { html } = renderAd({ pages: [PLAIN_PAGE], modalData: null });
  check('#1 a NEW ad for an Admin with no Meta page still shows the card',
    html.includes('No Pages Found') && !html.includes('id="ad-page"'));
}
{
  const { html } = renderAd({ pages: [], modalData: { ...OLD_AD, pageId: '' } });
  check('#1 an existing ad with no page and no pages at all still shows the card', html.includes('No Pages Found'));
}

// ---------- #2 ----------
const DATA = { customerId: 'c1', pageId: 'p1', paymentStatus: 'paid',
  receiptAllocations: [{ receiptId: 'r1', amountUSD: 10 }], startDate: '2026-12-08', endDate: '2026-12-10' };
const form = () => ({ dataset: {} });
function serverFixture() {
  const f = loadBrowserSource();
  // The shared stub fills every random id with the same bytes; two attempts need two ids.
  let seed = 0;
  f.sandbox.crypto.getRandomValues = value => { seed += 1; return value.fill(seed % 250); };
  f.sandbox.renderModal = () => {};
  f.sandbox.updateUrlParams = () => {};
  f.state.ads = [];
  return f;
}

(async () => {
  // The first Save: committed on the server, answer lost.
  {
    const f = serverFixture();
    const { sandbox, state } = f;
    const formA = form();
    const first = sandbox.getAdMutationAttempt('create', '', null, DATA, formA.dataset.draftAdId);
    formA.dataset.draftAdId = first.adId;
    check('#2 the same open form re-submits with the same attempt',
      sandbox.getAdMutationAttempt('create', '', null, DATA, formA.dataset.draftAdId) === first);

    // The form is cancelled; the ad is not on this device yet: a re-entered ad still must not double.
    f.run('resetClosedModalState(false)');
    check('#2 before the first ad is seen, an identical new form keeps the first attempt',
      sandbox.getAdMutationAttempt('create', '', null, DATA, '') === first);

    // Live sync brings ad X; a fresh New Ad form with the same fields is a second ad.
    state.ads = [{ id: first.adId, customerId: 'c1' }];
    const second = sandbox.getAdMutationAttempt('create', '', null, DATA, '');
    check('#2 once the first ad is on the device, an identical new form is a new ad',
      second !== first && second.adId !== first.adId && second.idempotencyKey !== first.idempotencyKey,
      `${second.adId} ${first.adId}`);
    check('#2 the new attempt replaces the stale one',
      f.run("_pendingAdMutationAttempts.get('create')") === second && !second.formClosed);
  }
  // Without a closed form (the same form re-rendered and lost its pin) the attempt stays, ad seen or not.
  {
    const f = serverFixture();
    const first = f.sandbox.getAdMutationAttempt('create', '', null, DATA, '');
    f.state.ads = [{ id: first.adId }];
    check('#2 a form that never closed keeps its attempt', f.sandbox.getAdMutationAttempt('create', '', null, DATA, '') === first);
  }
  // A Save still being sent is never dropped by a closed form.
  {
    const f = serverFixture();
    const first = f.sandbox.getAdMutationAttempt('create', '', null, DATA, '');
    first.promise = Promise.resolve();
    f.run('resetClosedModalState(false)');
    f.state.ads = [{ id: first.adId }];
    check('#2 an in-flight Save keeps its attempt after the form closed',
      f.sandbox.getAdMutationAttempt('create', '', null, DATA, '') === first);
  }
  // Variant: ad X was deleted (and is gone from the device); the replay answers 404.
  {
    const f = serverFixture();
    const { sandbox } = f;
    const calls = [];
    sandbox.apiMutateAd = async payload => {
      calls.push(payload);
      if (calls.length === 1) throw Object.assign(new Error('Ad not found'), { status: 404 });
      throw Object.assign(new Error('stop here'), { status: 500 });
    };
    const formB = form();
    let err1 = null;
    try { await sandbox.saveAdThroughAtomicServer('create', '', null, DATA, formB); } catch (e) { err1 = e; }
    check('#2 the 404 still reaches the user', err1 && err1.status === 404);
    check('#2 a 404 on a replayed create drops the attempt and the form pin',
      f.run("_pendingAdMutationAttempts.has('create')") === false && !formB.dataset.draftAdId,
      String(formB.dataset.draftAdId));
    try { await sandbox.saveAdThroughAtomicServer('create', '', null, DATA, formB); } catch (_) {}
    check('#2 the next Save goes out as a new ad with a new key', calls.length === 2
      && calls[1].adId !== calls[0].adId && calls[1].idempotencyKey !== calls[0].idempotencyKey);
    // Any other failure keeps the attempt, so a lost answer is still retried safely.
    try { await sandbox.saveAdThroughAtomicServer('create', '', null, DATA, formB); } catch (_) {}
    check('#2 another failure keeps the attempt for a safe retry', calls.length === 3
      && calls[2].adId === calls[1].adId && calls[2].idempotencyKey === calls[1].idempotencyKey);
  }

  if (failures) { console.error(`\n${failures} check(s) failed`); process.exit(1); }
  console.log('\nAll checks passed');
})().catch(error => { console.error(error); process.exit(1); });
