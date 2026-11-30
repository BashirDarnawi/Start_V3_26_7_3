#!/usr/bin/env node
// Bug hunt u5-ad-modal-temp-state: the ad form's merged paid-funds rows (state.tempMergeFunding) and
// its intended mixed budget (state.tempMixedReceiptTargetUSD) are seeded lazily, only while unset.
//  #1 An ad dialog opened over another one without closeModal (Ctrl+K -> "Add new ad", or desktop
//     Back from that new form to the ad under it) kept the previous form's rows: the edited ad
//     showed, and saved, another ad's merged receipts instead of its own.
//  #2 saveState wrote both fields into the localStorage snapshot and loadState put them back,
//     so the first ad opened after a reload started with the rows of a form left before it.
//  #3 Back: closing to a plain page already resets both; Back between two ad dialogs is #1.
// Loads the authoritative src/ fragments (never the generated bundles). Exits 1 on any failed check.
const fs = require('fs');
const path = require('path');
const loadBrowserSource = require('../helpers/load-browser-source.js');

const root = path.resolve(__dirname, '../..');
let failures = 0;
function check(name, ok, detail = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok || !detail ? '' : ` -- ${detail}`}`);
  if (!ok) failures += 1;
}

const AD_A = {
  id: 'A', customerId: 'c1', pageId: '', amountUSD: 30, paymentStatus: 'paid',
  mergedPaidAllocations: [{ receiptId: 'P_A', amountUSD: 20 }], receiptAllocations: [{ receiptId: 'P_A', amountUSD: 20 }]
};
const AD_B = {
  id: 'B', customerId: 'c1', pageId: '', amountUSD: 7, paymentStatus: 'paid',
  mergedPaidAllocations: [{ receiptId: 'P_B', amountUSD: 7 }], receiptAllocations: [{ receiptId: 'P_B', amountUSD: 7 }]
};

function fixture() {
  const f = loadBrowserSource();
  const { sandbox, state } = f;
  sandbox.renderModal = () => {};
  sandbox.updateUrlParams = () => {};
  sandbox.URLSearchParams = URLSearchParams;
  state.ads = [JSON.parse(JSON.stringify(AD_A)), JSON.parse(JSON.stringify(AD_B))];
  return f;
}

// The form of ad A, as it is while open: its rows seeded and a typed mixed budget.
function openAdA(f) {
  f.state.activeModal = 'ad';
  f.state.modalData = f.state.ads[0];
  f.state.tempMergeFunding = { enabled: true, allocations: [{ receiptId: 'P_A', amountUSD: '20' }] };
  f.state.tempMixedReceiptTargetUSD = 30;
}

const mergeRows = f => JSON.parse(JSON.stringify(f.run(
  '(state.tempMergeFunding?.allocations || []).map(r => [String(r.receiptId), Number(r.amountUSD)])')));

(async () => {
  // ---- #1 Ctrl+K -> Add new ad over an open ad ----
  {
    const f = fixture();
    openAdA(f);
    f.run('showAdModal()');
    f.run('initMergeFunding()');  // what the form runs once it renders
    check('#1 a new ad opened over ad A starts with no merged rows', mergeRows(f).length === 0
      && f.state.tempMergeFunding.enabled === false, JSON.stringify(mergeRows(f)));
    check('#1 a new ad opened over ad A has no mixed budget', f.state.tempMixedReceiptTargetUSD == null,
      String(f.state.tempMixedReceiptTargetUSD));
  }
  // ---- #1 Edit another ad while one is open ----
  {
    const f = fixture();
    openAdA(f);
    await f.run("editAd('B')");
    f.run('initMergeFunding()');
    check('#1 editing ad B over ad A shows ad B\'s own merged rows', JSON.stringify(mergeRows(f)) === '[["P_B",7]]',
      JSON.stringify(mergeRows(f)));
    check('#1 editing ad B over ad A keeps no mixed budget of ad A', f.state.tempMixedReceiptTargetUSD == null,
      String(f.state.tempMixedReceiptTargetUSD));
  }
  // ---- #1/#3 desktop Back from that new ad form to ad A's ?modal=ad&id=A entry ----
  {
    const f = fixture();
    const timers = [];
    f.sandbox.setTimeout = fn => { timers.push(fn); return timers.length; };
    f.run('_bootModalParams = null;');
    // The new ad form, with merged rows the user picked there.
    f.state.activeModal = 'ad';
    f.state.modalData = null;
    f.state.tempMergeFunding = { enabled: true, allocations: [{ receiptId: 'P_NEW', amountUSD: '9' }] };
    f.state.tempMixedReceiptTargetUSD = 12;
    f.sandbox.window.location.search = '?modal=ad&id=A';
    f.run('restoreModalFromUrl()');
    for (const fn of timers.splice(0)) await fn();
    await new Promise(resolve => setImmediate(resolve));
    f.run('initMergeFunding()');
    check('#3 Back to ad A reopens it with ad A\'s own merged rows',
      f.state.modalData?.id === 'A' && JSON.stringify(mergeRows(f)) === '[["P_A",20]]',
      `modal=${f.state.modalData?.id} rows=${JSON.stringify(mergeRows(f))}`);
    check('#3 Back to ad A drops the new form\'s mixed budget', f.state.tempMixedReceiptTargetUSD == null,
      String(f.state.tempMixedReceiptTargetUSD));
  }
  // ---- #3 Back that closes the dialog (already handled) ----
  {
    const f = fixture();
    openAdA(f);
    f.run('_bootModalParams = null;');
    f.sandbox.window.location.search = '';
    f.run('restoreModalFromUrl()');
    check('#3 Back that closes the ad dialog clears both temporary fields',
      f.state.tempMergeFunding == null && f.state.tempMixedReceiptTargetUSD == null);
  }
  // ---- #2 the localStorage snapshot ----
  {
    const f = fixture();
    // The real saveState (the loader stubs it out).
    const src = fs.readFileSync(path.join(root, 'src/06-persistence.js'), 'utf8');
    const start = src.indexOf('function saveState() {');
    const end = src.indexOf('\n}\n', start) + 2;
    f.run(src.slice(start, end));
    openAdA(f);
    f.run('saveState()');
    const saved = JSON.parse(f.sandbox.localStorage.getItem('albayan_complete_state') || '{}');
    check('#2 saveState leaves the merged rows out of the snapshot', !('tempMergeFunding' in saved),
      JSON.stringify(saved.tempMergeFunding));
    check('#2 saveState leaves the mixed budget out of the snapshot', !('tempMixedReceiptTargetUSD' in saved),
      JSON.stringify(saved.tempMixedReceiptTargetUSD));
  }
  {
    // A snapshot an older build saved still holds them: loading it must not bring them back.
    const f = fixture();
    f.sandbox.localStorage.setItem('albayan_complete_state', JSON.stringify({
      language: 'en', theme: 'light',
      tempMergeFunding: { enabled: true, allocations: [{ receiptId: 'P_A', amountUSD: '20' }] },
      tempMixedReceiptTargetUSD: 30
    }));
    f.state.tempMergeFunding = null;
    f.state.tempMixedReceiptTargetUSD = null;
    f.run('loadState()');
    check('#2 loadState of an older snapshot does not restore the merged rows', f.state.tempMergeFunding == null,
      JSON.stringify(f.state.tempMergeFunding));
    check('#2 loadState of an older snapshot does not restore the mixed budget', f.state.tempMixedReceiptTargetUSD == null,
      String(f.state.tempMixedReceiptTargetUSD));
    f.run('showAdModal()');
    f.run('initMergeFunding()');
    check('#2 the first new ad after a reload starts with no merged rows', mergeRows(f).length === 0, JSON.stringify(mergeRows(f)));
  }

  if (failures) {
    console.error(`\n${failures} check(s) failed`);
    process.exit(1);
  }
  console.log('\nAll ad modal temporary-state checks passed');
})().catch(error => { console.error(error); process.exit(1); });
