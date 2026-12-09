#!/usr/bin/env node
// Bug hunt round 4, src/12c-services-wallet.js: the Services Hub asks for the price catalog again after a
// fetch that brought nothing. One dropped connection used to leave every locked tile reading "Subscribe"
// instead of its price for the rest of the session, because the "already asked" flag was never cleared.
// Runs the authoritative src/ files through the shared loader, never the bundles.
'use strict';
const loadBrowserSource = require('../helpers/load-browser-source.js');

let failed = 0;
function check(name, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}`);
  if (!ok) {
    failed += 1;
    console.log(`     expected: ${JSON.stringify(expected)}`);
    console.log(`     actual:   ${JSON.stringify(actual)}`);
  }
}

const tick = () => new Promise(resolve => setTimeout(resolve, 0));

// A server-mode app whose catalog fetch fails (leaves the list empty, as the real one does) until `online`.
function setup() {
  const fx = loadBrowserSource();
  const { sandbox, state, run } = fx;
  const t = { fx, state, run, calls: 0, renders: 0, online: false, now: 1000000 };
  state.subscriptionPlans = [];
  state.currentView = 'services-hub';
  sandbox.isServerModeEnabled = () => true;
  sandbox.render = () => { t.renders += 1; };
  sandbox.refreshSubscriptionPlans = async () => {
    t.calls += 1;
    if (t.online) state.subscriptionPlans = [{ id: 'plan_1', priceMinor: 1000, currency: 'LYD' }];
    return state.subscriptionPlans;
  };
  run('Date').now = () => t.now;
  return t;
}

(async () => {
  // 1) A failed fetch is asked again once the pause has passed, and then stops once the catalog is in.
  {
    const t = setup();
    t.run('hubEnsurePlansLoaded()');
    await tick();
    check('the first render asks for the catalog', t.calls, 1);
    check('the hub redraws after the answer', t.renders, 1);

    t.run('hubEnsurePlansLoaded()');
    t.run('hubEnsurePlansLoaded()');
    await tick();
    check('renders right after the failure do not ask again (no loop)', t.calls, 1);

    t.now += 29000;
    t.run('hubEnsurePlansLoaded()');
    await tick();
    check('still inside the pause: no new request', t.calls, 1);

    t.online = true;
    t.now += 2000;
    t.run('hubEnsurePlansLoaded()');
    await tick();
    check('after the pause the catalog is asked for again', t.calls, 2);
    check('the catalog arrived', t.state.subscriptionPlans.length, 1);
    check('the hub redraws with the prices', t.renders, 2);

    t.now += 120000;
    t.run('hubEnsurePlansLoaded()');
    await tick();
    check('a loaded catalog is not fetched again', t.calls, 2);
  }

  // 2) Two renders while one request is in flight make one request.
  {
    const t = setup();
    t.run('hubEnsurePlansLoaded()');
    t.run('hubEnsurePlansLoaded()');
    await tick();
    check('one request while in flight', t.calls, 1);
  }

  // 3) A fetch that throws is treated the same: asked again after the pause.
  {
    const t = setup();
    t.fx.sandbox.refreshSubscriptionPlans = () => { t.calls += 1; throw new Error('offline'); };
    t.run('hubEnsurePlansLoaded()');
    await tick();
    check('a throwing fetch does not break the render', t.calls, 1);
    t.now += 31000;
    t.run('hubEnsurePlansLoaded()');
    await tick();
    check('a throwing fetch is asked again after the pause', t.calls, 2);
  }

  // 4) Local mode never asks.
  {
    const t = setup();
    t.fx.sandbox.isServerModeEnabled = () => false;
    t.run('hubEnsurePlansLoaded()');
    await tick();
    check('local mode makes no request', t.calls, 0);
  }

  if (failed) { console.log(`\n${failed} check(s) failed`); process.exit(1); }
  console.log('\nall checks passed');
})().catch(error => { console.error(error); process.exit(1); });
