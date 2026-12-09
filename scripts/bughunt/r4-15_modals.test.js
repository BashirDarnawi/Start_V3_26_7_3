#!/usr/bin/env node
// Bug hunt round 4, src/15-modals.js.
//  #1 The round-3 rule "a New Ad attempt whose answer was lost is dropped once its form closed and its
//     ad is on this device" only knew a form closed through resetClosedModalState. A form removed by
//     closeSensitiveAuthenticatedUi (sign-out, session expiry, narrowed access; no page reload) never
//     got the mark, so a later, deliberately identical new ad was replayed as the first one: the user
//     saw "created" and no second ad existed.
// Loads the authoritative src/ fragments (never the generated bundles). Exits 1 on any failed check.
const loadBrowserSource = require('../helpers/load-browser-source.js');

let failures = 0;
function check(name, ok, detail = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok || !detail ? '' : ` -- ${detail}`}`);
  if (!ok) failures += 1;
}

const DATA = { customerId: 'c1', pageId: 'p1', paymentStatus: 'paid',
  receiptAllocations: [{ receiptId: 'r1', amountUSD: 10 }], startDate: '2026-12-08', endDate: '2026-12-10' };
function fixture() {
  const f = loadBrowserSource();
  // The shared stub fills every random id with the same bytes; two attempts need two ids.
  let seed = 0;
  f.sandbox.crypto.getRandomValues = value => { seed += 1; return value.fill(seed % 250); };
  f.sandbox.renderModal = () => {};
  f.sandbox.updateUrlParams = () => {};
  f.state.ads = [];
  return f;
}
// The teardown used by sign-out, session expiry and narrowed access.
function tearDown(f) {
  let error = '';
  try { f.run('closeSensitiveAuthenticatedUi()'); } catch (e) { error = String(e && e.stack || e); }
  return error;
}

// The first Save went through on the server, its answer was lost, then the form was torn down.
{
  const f = fixture();
  const { sandbox, state } = f;
  const first = sandbox.getAdMutationAttempt('create', '', null, DATA, '');
  state.activeModal = 'ad';
  const error = tearDown(f);
  check('#1 the teardown runs and removes the form', !error && state.activeModal === null, error);
  check('#1 the teardown marks the leftover New Ad attempt as form-closed', first.formClosed === true);

  // The ad is not on this device yet: a re-entered ad still must not double.
  check('#1 before the first ad is seen, an identical new form keeps the first attempt',
    sandbox.getAdMutationAttempt('create', '', null, DATA, '') === first);

  // Live sync brings the first ad; a fresh New Ad form with the same fields is a second ad.
  state.ads = [{ id: first.adId, customerId: 'c1' }];
  const second = sandbox.getAdMutationAttempt('create', '', null, DATA, '');
  check('#1 once the first ad is on the device, an identical new form is a new ad',
    second !== first && second.adId !== first.adId && second.idempotencyKey !== first.idempotencyKey,
    `${second.adId} ${first.adId}`);
  check('#1 the new attempt replaces the stale one',
    f.run("_pendingAdMutationAttempts.get('create')") === second && !second.formClosed);
}
// A Save still being sent is never dropped by the teardown.
{
  const f = fixture();
  const first = f.sandbox.getAdMutationAttempt('create', '', null, DATA, '');
  first.promise = Promise.resolve();
  tearDown(f);
  f.state.ads = [{ id: first.adId }];
  check('#1 an in-flight Save keeps its attempt after the teardown',
    f.sandbox.getAdMutationAttempt('create', '', null, DATA, '') === first);
}
// With nothing left over, the teardown has nothing to mark and creates nothing.
{
  const f = fixture();
  const error = tearDown(f);
  check('#1 a teardown with no leftover attempt leaves the slot empty',
    !error && f.run("_pendingAdMutationAttempts.has('create')") === false, error);
}
// The ordinary close path still writes the same mark (one helper for both paths).
{
  const f = fixture();
  const first = f.sandbox.getAdMutationAttempt('create', '', null, DATA, '');
  f.run('resetClosedModalState(false)');
  check('#1 closing the form the ordinary way still marks the attempt', first.formClosed === true);
}

if (failures) { console.error(`\n${failures} check(s) failed`); process.exit(1); }
console.log('\nAll checks passed');
