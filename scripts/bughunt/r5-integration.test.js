#!/usr/bin/env node
// Round 5 integration (2026-12-11): the client halves of round-5 fixes that a fixer could not make
// in its own file (each fixer edited only one file).
//  - #134 client half: the delivery completion form judges paid / underpaid on the collected money in the
//    debt's OWN LYD, as the server's settlement truth now does: dollar rows priced at a stored rate that is
//    not LYD per USD (a junk 1, or a one-row Libyana/Madar plan's own Rate 2) count at the debt's ratio.
//    In local mode the form's own figures are what gets saved.
//  - #30 second half: signing out also empties the plan manager (resetPlanManagerSession).
//  - #33 sibling: the analytics breakdown reads the ad form's "YYYY-MM-DDT00:00:00.000Z" as that local day.
//  - #32 sibling: the statement's WhatsApp opens the first number WhatsApp can use, like the reminder.
//  - #124/#64: the Meta Insights notes in Arabic, and the ads left out of the remaining budget are named.
//  - #2 client half: the server's new receipt-status refusal has Arabic text.
//  - #35 sibling, #37: the Ads list's Edit gate follows the server's creator; a repeated photo is skipped.
//  - #78 secondary: the classic Studio wizard clears v2 location chips when it saves places as text.
const fs = require('fs');
const path = require('path');
const loadBrowserSource = require('../helpers/load-browser-source.js');

const root = path.resolve(__dirname, '../..');
const src = file => fs.readFileSync(path.join(root, 'src', file), 'utf8');
const manifest = JSON.parse(src('manifest.json'));
let failed = 0;
function check(name, ok, detail = '') {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${!ok && detail ? ` -- ${detail}` : ''}`);
  if (!ok) failed += 1;
}
function fixture(lazy = []) {
  const f = loadBrowserSource();
  f.run("Security.escapeHtml = s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\"/g, '&quot;').replace(/'/g, '&#39;')");
  for (const bundle of lazy) for (const file of manifest.lazy[bundle]) f.run(src(file));
  return f;
}

// ---- #134: the collected money in the debt's own LYD --------------------------------------------
{
  const f = fixture();
  const libyana = {
    id: 'r1', customerId: 'c1', status: 'Not Paid', isPaid: false, amountUSD: 72.18, amountLocal: 700, debtAmountUSD: 72.18,
    debtAmountLocal: 700, exchangeRate: 13.857, deliveryStatus: 'In Progress', tempReceiptNo: 'D5',
    statusDetail: { notPaidCollection: 'delivery' }, createdAt: '2026-12-01T10:00:00.000Z',
    plannedPayments: [{ method: 'Libyana', amount: 1000, rate: 0.7, rate2: 13.857, collectionType: 'delivery' }]
  };
  f.state.receipts = [libyana];
  const eff = (r, rows, collected) => f.sandbox._deliveryEffectiveCollectedLyd(r, rows, collected);
  const usd = (amount, rate) => [{ method: 'Cash (USD)', amount, rate }];
  const partial = eff(libyana, usd(51, 13.857), 51 * 13.857);
  const partialCmp = f.sandbox.compareDebt(700, partial);
  check('a partial $51 on a one-row Libyana plan is UNDERPAID 205.40, as the server saves it (was OVERPAID +6.71)',
    partial === 494.6 && partialCmp.paymentResult === 'UNDERPAID' && Math.abs(partialCmp.remainingDue - 205.4) < 0.005, `${partial} ${JSON.stringify(partialCmp)}`);
  const exact = eff(libyana, usd(72.18, 13.857), 72.18 * 13.857);
  check('the exact $72.18 is PAID_EXACT (was OVERPAID by about 300 LYD)', exact === 700 && f.sandbox.compareDebt(700, exact).paymentResult === 'PAID_EXACT', String(exact));
  check('dinar cash on the same plan is counted as typed', eff(libyana, [{ method: 'Cash (LYD)', amount: 700, rate: 1 }], 700) === 700);
  const ordinary = { ...libyana, id: 'r2', exchangeRate: 9.7, plannedPayments: [{ method: 'Cash (LYD)', amount: 700, rate: 1, rate2: 9.7 }] };
  check('a receipt whose stored rate is LYD per USD is untouched', eff(ordinary, usd(50, 9.7), 485) === 485);
  const junkRate = { ...libyana, id: 'r3', amountUSD: 50, amountLocal: 485, debtAmountUSD: 50, debtAmountLocal: 485, exchangeRate: 1,
    plannedPayments: [{ method: 'Cash (USD)', amount: 50, rate: 1, rate2: 1 }] };
  const full = eff(junkRate, usd(50, 1), 50);
  check('a full $50 on a rate-1 receipt is the whole 485 LYD debt (was 435 LYD still owed)', full === 485 && f.sandbox.compareDebt(485, full).paymentResult === 'PAID_EXACT', String(full));
  check('a dollar row typed at another rate is not re-priced', eff(libyana, usd(51, 9.7), 51 * 9.7) === Math.round(51 * 9.7 * 100) / 100 || eff(libyana, usd(51, 9.7), 51 * 9.7) === 51 * 9.7);
  check('an empty plannedPayments list falls back to payments (Python `or`)', eff({ ...libyana, plannedPayments: [], payments: libyana.plannedPayments }, usd(51, 13.857), 51 * 13.857) === 494.6);
  check('no rows, no change', eff(libyana, [], 0) === 0 && eff(libyana, undefined, 12) === 12);
  const helpers = src('13-filters-helpers.js');
  check('the live preview and the save both judge on it, and the save stores that LYD as amountLocal',
    helpers.includes("compareDebt(debt, _deliveryEffectiveCollectedLyd(receipt, _readDeliveryPaymentRows('delivery-collected-payments'), collected))")
    && helpers.includes('const effective = _deliveryEffectiveCollectedLyd(receipt, collectedPayments, collected);')
    && helpers.includes('const debtCmp = compareDebt(debtLocal, effective);')
    && helpers.includes('    amountLocal: effective,')
    && helpers.includes('    amountCollectedFromCustomer: collected,'));
}

// ---- #30: sign-out empties the plan manager ----------------------------------------------------------
{
  const f = fixture(['admin-tools.js']);
  f.run("_planManager.plans = [{ id: 'p1', priceMinor: 100 }]; _planManager.dirty = true; _planManager.version = 4;");
  const session = f.run('_planManager.session');
  f.sandbox.resetAuthenticatedServerCaches();
  check('signing out empties the plan editor and starts a new session', f.run('_planManager.plans.length') === 0 && f.run('_planManager.dirty') === false && f.run('_planManager.session') !== session);
  const bare = fixture();
  let threw = false;
  try { bare.sandbox.resetAuthenticatedServerCaches(); } catch (_) { threw = true; }
  check('without the admin tools loaded the reset still runs', !threw);
}

// ---- #33 sibling: the analytics breakdown's plain days -------------------------------------------------
{
  const f = fixture(['admin-tools.js']);
  const local = new Date(2026, 11, 1).getTime();
  check('a plain day and the ad form\'s T00:00:00.000Z day are the same local midnight',
    f.sandbox.analyticsDateValue('2026-12-01') === local && f.sandbox.analyticsDateValue('2026-12-01T00:00:00.000Z') === local && f.sandbox.analyticsDateValue('2026-12-01T00:00:00Z') === local);
  const moment = '2026-12-01T13:45:00.000Z';
  check('a real timestamp keeps its moment', f.sandbox.analyticsDateValue(moment) === new Date(moment).getTime());
  check('nothing readable is 0', f.sandbox.analyticsDateValue('') === 0 && f.sandbox.analyticsDateValue('junk') === 0);
}

// ---- #32 sibling: the statement's WhatsApp number ---------------------------------------------------------
{
  const f = fixture(['admin-tools.js']);
  const customer = { id: 'c1', name: 'Mona', phones: ['12', '0912345678'] };
  const base = f.sandbox.statementWhatsAppBase(customer);
  check('the first number WhatsApp can open is used, not a short unusable first one', base.includes('218912345678'), base);
  check('with no usable number the share link asks who to send to', f.sandbox.statementWhatsAppBase({ id: 'c2', name: 'X', phones: ['12'] }) === '');
}

// ---- #124/#64: Meta Insights notes -----------------------------------------------------------------------------
{
  const f = fixture(['meta-tools.js']);
  const capped = "Meta has more ads with spend than one refresh reads, so some spend is not counted and the count may be lower than Meta's.";
  const ar = f.sandbox.metaInsightsNoteText(capped, true);
  check('the capped-scan note has Arabic', /[؀-ۿ]/.test(ar) && !ar.includes('USD'), ar);
  check('in English it is the server\'s own words', f.sandbox.metaInsightsNoteText(capped, false) === capped);
  const other = f.sandbox.metaInsightsNoteText('Spend in EUR, GBP was excluded (the Meta partner metric counts USD).', true);
  check('the excluded-currency note has Arabic and keeps the codes, never "USD"', other.includes('EUR, GBP') && /[؀-ۿ]/.test(other) && !other.includes('USD'), other);
  check('an unknown note is shown as sent', f.sandbox.metaInsightsNoteText('Something new.', true) === 'Something new.');
  check('the remaining-budget line names the ads in another currency that were not counted',
    src('15d-meta-ads.js').includes("summary.otherCurrency ? ` · ${isAr ? `${summary.otherCurrency} إعلان بعملة أخرى أو غير معروفة بعد (غير محسوب)` : `${summary.otherCurrency} ad(s) in another or not yet known currency (not counted)`}`"));
}

// ---- #2 client half: the refusal in Arabic ------------------------------------------------------------------------
{
  const f = fixture();
  f.state.language = 'ar';
  const ar = f.sandbox._serverRefusalText('Receipt status must be Paid, Not Paid, Canceled or Lost');
  check('the receipt-status refusal reads in Arabic', /[؀-ۿ]/.test(ar) && ar.includes('مدفوع'), ar);
  f.state.language = 'en';
  check('and in plain English', f.sandbox._serverRefusalText('Receipt status must be Paid, Not Paid, Canceled or Lost') === 'This receipt status is not known. Choose Paid, Not Paid, Canceled or Lost, then save.');
}

// ---- #35 sibling, #37, #78 secondary: source rules -----------------------------------------------------------------
{
  check('the Ads list\'s Edit gate reads the creator the server checks first', src('12-views.js').includes("const canEditThisAd = canActOnRecord('ads', 'edit', ad.createdBy || ad.creatorId);"));
  const forms = src('14-forms.js');
  check('both photo pickers skip a photo already in the form',
    forms.includes('if (state.tempAdPhotos.includes(dataUrl)) return;') && forms.includes('if (state.tempReceiptPhotos.includes(dataUrl)) return;'));
  check('the classic Studio wizard sends locationKeys: [] with its text places', src('systems/ads_studio/15c-ads-studio.js').includes('    locationKeys: [],'));
}

// ---- startup room: passkey setup moved to admin-tools.js behind same-name stubs -------------------------------------
(async () => {
  const f = fixture();
  const notes = [];
  f.sandbox.showNotification = (title, body, kind) => notes.push({ title, body, kind });
  let loads = 0;
  f.sandbox.ensureAdminToolsLoaded = async () => { loads += 1; };
  await f.sandbox.passkeyRegisterCurrentUser();
  check('without the bundle, Add passkey says the tool could not load (never silence)', loads === 1 && notes.length === 1 && notes[0].kind === 'error' && notes[0].body.includes("Couldn't load this tool"), JSON.stringify(notes));
  const ran = [];
  f.sandbox.passkeyRegisterCurrentUserNow = async () => { ran.push('add'); };
  f.sandbox.removePasskeyNow = async id => { ran.push(['remove', id]); };
  await f.sandbox.passkeyRegisterCurrentUser();
  await f.sandbox.removePasskey('cred-1');
  check('with the bundle each stub runs its tool, with its argument', ran[0] === 'add' && ran[1][0] === 'remove' && ran[1][1] === 'cred-1', JSON.stringify(ran));
  const perms = src('04-permissions.js');
  check('setup and removal left the startup file; sign-in stayed',
    !perms.includes('function _cborDecode') && !perms.includes('async function passkeyRegisterCurrentUser') && perms.includes('async function passkeySignIn()')
    && src('04b-passkey-setup.js').includes('async function passkeyRegisterCurrentUserNow()') && manifest.lazy['admin-tools.js'].includes('04b-passkey-setup.js') && !manifest.files.includes('04b-passkey-setup.js'));
  if (failed) { console.error(`\n${failed} check(s) failed`); process.exit(1); }
  console.log('\nAll round-5 integration checks passed.');
})();
