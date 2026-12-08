/**
 * Round-3 regression checks for src/systems/ads_studio/15q-studio-admin.js.
 *
 * Drives the REAL src/ functions (the admin tools of the Team desk).
 *
 *  #1 Payments waiting: when the re-read started by a moved pulse count fails, the old rows stay but the
 *     page says the read failed (with Try again), and the list is read again after the back-off instead
 *     of staying behind the count until the count moves once more.
 *  #2 Service hours: a holiday row keeps its own input ids, so removing a row never hands its ids to the
 *     next row (render() puts typed text back by id, which showed the removed holiday in the row that stayed).
 *  #3 Rollout allowlists: more than 200 ids is refused with the count, never cut to the first 200.
 *
 * Run: node scripts/bughunt/r3-15q_studio_admin.test.js
 */
const assert = require('node:assert/strict');
const loadBrowserSource = require('../helpers/load-browser-source.js');

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// 15q is a lazy studio-staff.js file: the startup files load first, then studio.js and studio-staff.js in manifest order.
const { run, sandbox } = loadBrowserSource();
const ROOT = path.join(__dirname, '..', '..');
const MANIFEST = JSON.parse(fs.readFileSync(path.join(ROOT, 'src', 'manifest.json'), 'utf8'));
for (const bundle of ['studio.js', 'studio-staff.js']) {
  for (const file of MANIFEST.lazy[bundle]) vm.runInContext(fs.readFileSync(path.join(ROOT, 'src', file), 'utf8'), sandbox, { filename: file });
}
sandbox.render = () => {};
// Security.escapeHtml relies on the browser's textContent -> innerHTML escaping; the same escaping in plain code.
run("Security.escapeHtml = s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\"/g, '&quot;')");
const admin = run('_studioAdmin');

let failed = 0;
function check(name, fn) {
  try { fn(); console.log(`ok   ${name}`); }
  catch (error) { failed++; console.log(`FAIL ${name}\n     ${process.env.R3_STACK ? error.stack : error.message}`); }
}

// ---------------------------------------------------------------- #1 payments waiting
let reads = 0;
sandbox.refreshAdsStudioWallet = () => { reads++; };
sandbox.studioDeskRedraw = () => {};
const wallet = code => run(code);
function paymentsHeld(count, failedFlag) {
  reads = 0;
  admin.paymentsSeen = 2;
  admin.paymentsFailedAt = 0;
  run('_studioDesk').pulse = { value: { paymentsWaiting: count } };
  wallet(`_adsStudioWalletBusy = false; _adsStudioWalletForUser = 'admin'; _adsStudioWalletMine = [];
    _adsStudioWalletPendingAll = [{ id: 'r1', data: { createdAt: '2026-12-01T10:00:00Z' } }, { id: 'r2', data: { createdAt: '2026-12-01T11:00:00Z' } }];
    _adsStudioWalletLoadFailed = ${failedFlag ? 'true' : 'false'};`);
}
sandbox._adsStudioWalletRequestRow = entity => `<span>row-${entity.id}</span>`;

check('#1 a moved count starts one read; a healthy list is not read again', () => {
  paymentsHeld(3, false);
  run('studioAdminPaymentsWant')();
  assert.equal(reads, 1);
  assert.equal(admin.paymentsSeen, 3);
  run('studioAdminPaymentsWant')();
  run('studioAdminPaymentsWant')();
  assert.equal(reads, 1, 'no refetch loop while the list is healthy');
  assert.equal(admin.paymentsFailedAt, 0);
});

check('#1 a failed re-read is retried after the back-off, not before', () => {
  paymentsHeld(3, false);
  run('studioAdminPaymentsWant')();
  wallet('_adsStudioWalletLoadFailed = true;'); // the read failed: the wallet keeps the 2 old rows
  run('studioAdminPaymentsWant')();
  run('studioAdminPaymentsWant')();
  assert.equal(reads, 1, 'no immediate refetch loop after a failure');
  assert.ok(admin.paymentsFailedAt > 0, 'the failure is noted');
  admin.paymentsFailedAt = Date.now() - run('STUDIO_ADMIN_RETRY_MS') - 1000;
  run('studioAdminPaymentsWant')();
  assert.equal(reads, 2, 'the list is read again once the back-off has passed');
  wallet('_adsStudioWalletBusy = true;');
  run('studioAdminPaymentsWant')();
  assert.equal(reads, 2, 'never while a read runs');
  wallet('_adsStudioWalletBusy = false; _adsStudioWalletLoadFailed = false;');
  run('studioAdminPaymentsWant')();
  assert.equal(reads, 2);
  assert.equal(admin.paymentsFailedAt, 0, 'a good read clears the failure');
});

check('#1 the page says the re-read failed above the old rows', () => {
  paymentsHeld(3, true);
  admin.paymentsSeen = 3;
  const html = run('renderStudioAdminPayments')();
  assert.match(html, /data-testid="studio-admin-payments-stale"/);
  assert.match(html, /may be out of date/);
  assert.match(html, /studioAdminPaymentsRefresh\(\)/);
  assert.match(html, /row-r1/, 'the old rows stay on screen');
  assert.match(html, /row-r2/);
  wallet('_adsStudioWalletLoadFailed = false;');
  assert.doesNotMatch(run('renderStudioAdminPayments')(), /studio-admin-payments-stale/);
});

check('#1 a first read that failed still shows the plain problem box', () => {
  paymentsHeld(3, true);
  admin.paymentsSeen = 3;
  wallet('_adsStudioWalletPendingAll = null;');
  const html = run('renderStudioAdminPayments')();
  assert.match(html, /data-testid="studio-admin-payments-problem"/);
  assert.doesNotMatch(html, /studio-admin-payments-stale/);
});

// ---------------------------------------------------------------- #2 holiday rows
const holidayIds = html => Array.from(html.matchAll(/\sid="(studio-admin-holiday-[^"]+)"/g), match => match[1]);
function hoursSlot(value) {
  const slot = run('studioAdminSetting')('hours');
  slot.raw = run('studioAdminRawFrom')('hours', value || {});
  return slot;
}

check('#2 removing a holiday row never hands its input ids to the row that stays', () => {
  const slot = hoursSlot({});
  run('studioAdminHolidayAdd')('hours');
  run('studioAdminHolidayAdd')('hours');
  const before = holidayIds(run('renderStudioAdminHoursForm')('hours', slot.raw));
  assert.equal(before.length, 6);
  assert.equal(new Set(before).size, 6, 'every input has its own id');
  // The admin types in row 1 (stored, not redrawn), then removes it.
  run('studioAdminHolidayInput')('hours', 0, 'date', { value: '2026-12-24' });
  run('studioAdminHolidayInput')('hours', 0, 'labelEn', { value: 'Independence Day' });
  run('studioAdminHolidayRemove')('hours', 0);
  assert.equal(slot.raw.holidays.length, 1);
  assert.equal(slot.raw.holidays[0].date, '');
  const after = holidayIds(run('renderStudioAdminHoursForm')('hours', slot.raw));
  assert.deepEqual(after, before.slice(3), 'the blank row keeps its own ids');
  for (const id of before.slice(0, 3)) assert.ok(!after.includes(id), `${id} of the removed row is not reused`);
});

check('#2 a row added after a removal gets fresh ids, and the handlers still follow the place in the list', () => {
  const slot = hoursSlot({ holidays: [{ date: '2026-01-01', labelEn: 'A', labelAr: 'أ' }, { date: '2026-02-17', labelEn: 'B', labelAr: 'ب' }] });
  const first = holidayIds(run('renderStudioAdminHoursForm')('hours', slot.raw));
  run('studioAdminHolidayRemove')('hours', 1);
  run('studioAdminHolidayAdd')('hours');
  const html = run('renderStudioAdminHoursForm')('hours', slot.raw);
  const second = holidayIds(html);
  assert.deepEqual(second.slice(0, 3), first.slice(0, 3));
  for (const id of first.slice(3)) assert.ok(!second.includes(id), `${id} is not reused by the new row`);
  assert.match(html, /studioAdminHolidayInput\('hours', 1, 'date', this\)/);
  assert.match(html, /studioAdminHolidayRemove\('hours', 1\)/);
});

check('#2 the row number is form state only: the saved value is unchanged', () => {
  const slot = hoursSlot({ week: { sun: { open: '09:00', close: '17:00' } }, holidays: [{ date: '2026-01-01', labelEn: 'New year', labelAr: 'رأس السنة' }] });
  const built = run('studioAdminBuildValue')('hours', slot);
  assert.equal(built.error, undefined, built.error);
  assert.deepEqual(JSON.parse(JSON.stringify(built.value.holidays)), [{ date: '2026-01-01', labelEn: 'New year', labelAr: 'رأس السنة' }]);
});

// ---------------------------------------------------------------- #3 allowlist
const idsOf = text => run('studioAdminValueOf')('ids', text, 'Customer allowlist');
const makeIds = count => Array.from({ length: count }, (_, index) => `user-${String(index).padStart(4, '0')}`);

check('#3 250 ids are refused with the count, not cut to 200', () => {
  const result = idsOf(makeIds(250).join('\n'));
  assert.equal(result.value, undefined, 'nothing is sent');
  assert.equal(result.error, 'Customer allowlist: at most 200 ids, you entered 250.');
});

check('#3 exactly 200 ids pass, and repeats are counted once', () => {
  const two = makeIds(200);
  assert.deepEqual(Array.from(idsOf(two.join('\n')).value), two);
  const repeated = idsOf(two.concat(two.slice(0, 80)).join(', '));
  assert.equal(repeated.error, undefined);
  assert.equal(repeated.value.length, 200);
  assert.deepEqual(Array.from(idsOf('').value), []);
});

check('#3 the refusal is said in Arabic too', () => {
  run('state').language = 'ar';
  try { assert.match(idsOf(makeIds(201).join(' ')).error, /200 معرّف كحد أقصى، وقد أدخلت 201/); }
  finally { run('state').language = 'en'; }
});

if (failed) { console.log(`\n${failed} check(s) failed`); process.exit(1); }
console.log('\nall checks passed');
