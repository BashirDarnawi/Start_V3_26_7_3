#!/usr/bin/env node
// Bug hunt s12 (studio admin diagnostics): the admin pages of the Team desk (15q, studio-staff.js) read the
// server's own reply shapes, and a reload of a setting that fails while its form is on screen says so.
//
// - Diagnostics: studio_diagnostics.py sends capacity.sendsPerDay7d and storage.lastBackup = {enabled, at, bytes}.
//   The page read capacity.sendsPerDay and storage.backup, so "Sends a day" always said "— / —" and "Last backup"
//   always "none recorded". A size of 0 is not a size: after a restart the operations worker takes the time from
//   the newest backup file on disk and keeps lastBackupBytes at 0 until the next backup.
// - Collision report: counts.removable is every open row without money records (customers' ads and edited copies
//   included); counts.untouched is the D26 safe case. "Removable (untouched copies)" showed counts.removable.
// - Settings: "Discard changes" and the 409 "Reload" read a loaded form again; a failure set readError, which only
//   the first-load box drew, so nothing changed on screen. The same silence on the Diagnostics and Collision report
//   pages: a Refresh (or the minute's re-read) that failed while a report was on screen said nothing.
//
// The authoritative sources, never the built bundles: the main manifest through scripts/helpers/load-browser-source.js,
// then the lazy studio.js and studio-staff.js sources in manifest order, in that same sandbox. Node built-ins only;
// exits 1 when a check fails.
'use strict';

const fs = require('fs');
const path = require('path');
const loadBrowserSource = require('../helpers/load-browser-source.js');

const ROOT = path.resolve(__dirname, '../..');
const read = file => fs.readFileSync(path.join(ROOT, file), 'utf8');
const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;

let failures = 0;
function check(name, ok, detail = '') {
  if (ok) {
    console.log(`  PASS  ${name}`);
    return;
  }
  failures++;
  console.log(`  FAIL  ${name}`);
  if (detail) console.log(`        ${detail}`);
}

const settle = () => new Promise(resolve => setImmediate(resolve));
const isoAgo = ms => new Date(Date.now() - ms).toISOString();

// The labelled lines of a page as [label, value] (entities decoded), and the first paragraph of each role="alert" box.
const decode = text => String(text).replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
function lines(html) {
  return [...String(html).matchAll(/<span class="studio-desk-line-label">([^<]*)<\/span><span class="studio-desk-line-value" dir="auto">([^<]*)<\/span>/g)]
    .map(match => [decode(match[1]), decode(match[2])]);
}
function lineValue(html, label) {
  const hit = lines(html).find(([text]) => text === label);
  return hit ? hit[1] : undefined;
}
function alertTexts(html) {
  return String(html).split('role="alert"').slice(1).map(chunk => {
    const body = chunk.slice(chunk.indexOf('>') + 1);
    return decode(body.slice(0, body.indexOf('</p>')).replace(/<[^>]*>/g, '')).trim();
  });
}
const short = html => String(html).replace(/\s+/g, ' ').slice(0, 900);

function studioAdminFixture() {
  const f = loadBrowserSource();
  const manifest = JSON.parse(read('src/manifest.json'));
  for (const bundle of ['studio.js', 'studio-staff.js']) {
    for (const file of manifest.lazy[bundle]) f.run(read(path.join('src', file)));
  }
  // The browser's textContent -> innerHTML escaping (the helper's fake document has no innerHTML).
  f.run('Security').escapeHtml = value => (value === null || value === undefined ? '' : String(value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;'));
  f.sandbox.isServerModeEnabled = () => true;
  f.sandbox.isCurrentUserAdmin = () => true;
  f.sandbox.studioDeskRedraw = () => {};
  f.state.currentView = 'ads-studio';
  // Each "METHOD path" is answered in the order the test scripted it; an unscripted call never answers.
  const queue = new Map();
  const calls = [];
  const script = (method, url, outcome) => {
    const key = `${method} ${url}`;
    if (!queue.has(key)) queue.set(key, []);
    queue.get(key).push(outcome);
  };
  f.sandbox.apiJson = (url, options = {}) => {
    const method = String(options.method || 'GET').toUpperCase();
    calls.push({ method, url: String(url), body: options.body ? JSON.parse(JSON.stringify(options.body)) : null });
    const next = (queue.get(`${method} ${url}`) || []).shift();
    if (!next) return new Promise(() => {});
    return next.error ? Promise.reject(next.error()) : Promise.resolve(JSON.parse(JSON.stringify(next.value)));
  };
  return {
    ...f,
    calls,
    reply: (method, url, value) => script(method, url, { value }),
    fail: (method, url, error) => script(method, url, { error })
  };
}

const offline = () => new TypeError('Failed to fetch');
const versionConflict = () => Object.assign(new Error('saved first'), { status: 409, payload: { detail: { code: 'VERSION_CONFLICT', message: 'Someone saved this setting first' } } });

// ------------------------------------------------------------------ the server's side of the contract

function serverContractChecks() {
  const diagnostics = read('server/systems/ads_studio/studio_diagnostics.py');
  const lastBackupBody = (diagnostics.match(/\ndef _last_backup\(\)[\s\S]*?\n(?=\S)/) || [''])[0];
  check('server contract: compute_operations names the 7-day sends capacity.sendsPerDay7d, and read_storage adds storage.lastBackup = {enabled, at, bytes} on both its paths',
    /"sendsPerDay7d"\s*:\s*\{/.test(diagnostics) && !/"sendsPerDay"\s*:/.test(diagnostics)
      && (diagnostics.match(/lastBackup\s*=\s*_last_backup\(\)/g) || []).length === 2
      && ['"enabled"', '"at"', '"bytes"'].every(key => lastBackupBody.includes(key)),
    `_last_backup: ${lastBackupBody.replace(/\s+/g, ' ').slice(0, 300)}`);
  const operations = read('server/operations.py');
  const seed = (operations.match(/\ndef _seed_last_backup_from_disk\(\)[\s\S]*?\n(?=\S)/) || [''])[0];
  check('server contract: after a restart the worker seeds the last backup time from the newest file and leaves its size at the 0 it starts with',
    /"lastBackupBytes"\s*:\s*0\b/.test(operations) && seed.includes('"lastBackupAt"') && !seed.includes('lastBackupBytes'),
    `seed: ${seed.replace(/\s+/g, ' ').slice(0, 300)}`);
  const collisions = read('server/meta_collisions.py');
  check('server contract: a colliding row is removable when it has no money records, untouched only as an imported copy with no edit, money or customer; the counts send both (removable without the kept rows)',
    /"removable"\s*:\s*not has_money\b/.test(collisions)
      && /"untouched"\s*:\s*\(\s*import_state == "needs_completion" and not _int\(data\.get\("editCount"\)\) and not has_money and not has_customer\s*\)/.test(collisions)
      && /"removable"\s*:\s*sum\(1 for item in items if item\["removable"\] and not item\["kept"\]\)/.test(collisions)
      && /"untouched"\s*:\s*count\("untouched"\)/.test(collisions));
}

// ------------------------------------------------------------------ diagnostics: sends a day and the last backup

// GET /api/studio/admin/diagnostics as read_diagnostics builds it (compute_operations, then read_operations adds
// money.studioFunds, storage = read_storage(conn), meta and goNoGo), cut to what the page reads.
function diagnosticsReply({ sendsPerDay7d, lastBackup }) {
  return {
    generatedAt: isoAgo(0),
    jobs: { enabled: true, late: false, lastTickAt: isoAgo(MINUTE) },
    baselines: {},
    operations: {
      window: { queueDays: 7, timesDays: 30, replyDays: 7 },
      queues: {},
      capacity: { intake: { open: true, maxSubmissionsPerDay: 500 }, submissionsToday: 1, usedPercent: 0.2, sendsPerDay7d, waitingReview: 0, reviewed30d: 3 },
      money: {
        owed: { walletBalancesMinorUSD: 0, inAdsMinorUSD: 0, owedMinorUSD: 0, studioFundsMinorUSD: null, fundsMinusOwedMinorUSD: null },
        studioFunds: { fundsMinorUSD: null, allowlistConfigured: false },
        absorbedOverspend: { totalMinorUSD: 0, thisMonthMinorUSD: 0, campaigns: 0 },
        reconciliation: { month: '2026-11', differenceMinorUSD: 0, toleranceMinorUSD: 500, withinTolerance: null },
        openIncidents: 0
      },
      storage: { readAt: isoAgo(0), databaseBytes: 5000000, totalRows: 1200, totalBytes: 4000000, byType: [], topOwners: [], cacheSeconds: 300, lastBackup },
      meta: { connection: { state: 'ok', since: null }, token: { configured: false, checked: false } },
      jobs: { enabled: true, late: false, lastTickAt: isoAgo(MINUTE) }
    }
  };
}

async function diagnosticsChecks() {
  const f = studioAdminFixture();
  const PATH = '/api/studio/admin/diagnostics';
  const render = () => String(f.run('renderStudioAdminDiagnostics()'));
  const readAgain = async reply => {
    f.reply('GET', PATH, reply);
    f.run(`studioAdminRetry('diagnostics', ${JSON.stringify(PATH)})`);
    await settle();
    return render();
  };
  f.reply('GET', PATH, diagnosticsReply({ sendsPerDay7d: { average: 0.14, max: 1 }, lastBackup: { enabled: true, at: isoAgo(2 * HOUR + 10 * MINUTE), bytes: 2500000 } }));
  render();
  await settle();
  const en = render();
  f.state.language = 'ar';
  const ar = render();
  f.state.language = 'en';
  check('Diagnostics: "Sends a day (average / max)" shows the server\'s capacity.sendsPerDay7d (0.14 / 1), not "— / —"',
    lineValue(en, 'Sends a day (average / max)') === '0.14 / 1', `line ${JSON.stringify(lineValue(en, 'Sends a day (average / max)'))}; ${short(en)}`);
  check('Diagnostics: "Last backup" shows the server\'s storage.lastBackup, its time and size (2 h ago (2.4 MB)), not "none recorded"',
    lineValue(en, 'Last backup') === '2 h ago (2.4 MB)', `line ${JSON.stringify(lineValue(en, 'Last backup'))}`);
  check('Diagnostics in Arabic: the same two lines (قبل 2 ساعة (2.4 MB) and 0.14 / 1)',
    lineValue(ar, 'آخر نسخة احتياطية') === 'قبل 2 ساعة (2.4 MB)' && lineValue(ar, 'الإرسالات يومياً (المتوسط / الأعلى)') === '0.14 / 1',
    `lines ${JSON.stringify([lineValue(ar, 'آخر نسخة احتياطية'), lineValue(ar, 'الإرسالات يومياً (المتوسط / الأعلى)')])}`);

  // After a restart the time comes from the newest file on disk and the size stays 0: the time alone, never "(0 KB)".
  const seeded = await readAgain(diagnosticsReply({ sendsPerDay7d: { average: 0, max: 0 }, lastBackup: { enabled: true, at: isoAgo(5 * HOUR + 10 * MINUTE), bytes: 0 } }));
  check('Diagnostics: a backup time seeded from disk (size 0, not known) shows the time alone ("5 h ago", no "(0 KB)"); a quiet week reads "0 / 0"',
    lineValue(seeded, 'Last backup') === '5 h ago' && lineValue(seeded, 'Sends a day (average / max)') === '0 / 0',
    `lines ${JSON.stringify([lineValue(seeded, 'Last backup'), lineValue(seeded, 'Sends a day (average / max)')])}`);
  const none = await readAgain(diagnosticsReply({ sendsPerDay7d: { average: 0, max: 0 }, lastBackup: { enabled: true, at: null, bytes: 0 } }));
  const unreadable = await readAgain(diagnosticsReply({ sendsPerDay7d: { average: 0, max: 0 }, lastBackup: { enabled: null, at: null, bytes: null } }));
  check('Diagnostics: no backup yet, or the worker\'s state unreadable, still says "none recorded"',
    lineValue(none, 'Last backup') === 'none recorded' && lineValue(unreadable, 'Last backup') === 'none recorded',
    `lines ${JSON.stringify([lineValue(none, 'Last backup'), lineValue(unreadable, 'Last backup')])}`);
  const reads = f.calls.filter(call => call.url === PATH).length;
  check('Diagnostics: every scripted read was asked once (the page read the server, not a leftover)', reads === 4, `reads ${reads}`);

  // The same silence as a setting's reload: Refresh (or the minute's re-read) failing while a report is on screen.
  const shown = await readAgain(diagnosticsReply({ sendsPerDay7d: { average: 0.14, max: 1 }, lastBackup: { enabled: true, at: isoAgo(2 * HOUR + 10 * MINUTE), bytes: 2500000 } }));
  f.fail('GET', PATH, offline);
  f.run(`studioAdminRetry('diagnostics', ${JSON.stringify(PATH)})`);
  await settle();
  const refreshFailed = render();
  const readText = String(f.run("(_studioAdmin.reads.diagnostics.error || {}).text || ''"));
  check('Diagnostics: a Refresh that fails while a report is on screen says why (the read\'s own words) and keeps the report',
    alertTexts(shown).length === 0 && /connection/i.test(readText) && alertTexts(refreshFailed).includes(readText)
      && lineValue(refreshFailed, 'Sends a day (average / max)') === '0.14 / 1' && !refreshFailed.includes('studio-admin-diagnostics-problem'),
    `readError ${JSON.stringify(readText)}; alerts ${JSON.stringify(alertTexts(refreshFailed))}`);
  const recovered = await readAgain(diagnosticsReply({ sendsPerDay7d: { average: 0.29, max: 2 }, lastBackup: { enabled: true, at: isoAgo(10 * MINUTE), bytes: 2500000 } }));
  check('Diagnostics: the next good read clears it',
    alertTexts(recovered).length === 0 && lineValue(recovered, 'Sends a day (average / max)') === '0.29 / 2' && lineValue(recovered, 'Last backup') === '10 min ago (2.4 MB)',
    `alerts ${JSON.stringify(alertTexts(recovered))}`);
}

// ------------------------------------------------------------------ the collision report's counts

async function collisionChecks() {
  const f = studioAdminFixture();
  const PATH = '/api/meta-ads/collisions';
  const row = (adId, extra) => ({
    adId, decisionFingerprint: `fp-${adId}`, reasons: ['studio_name'], studioRequestIds: [], kept: false,
    hasReceipts: false, hasCollections: false, hasWallet: false, hasCompanyFunding: false, hasPaymentState: false,
    hasCustomer: false, hasMoney: false, removable: true, untouched: false, importState: 'needs_completion',
    spend: { metaSpendMinor: 0, metaCurrency: 'USD', amountUSD: 0 }, ...extra
  });
  // Five colliding core ads as collision_report sends them: an untouched imported copy, a customer's ad, a copy staff
  // edited (editCount > 0 on the server), one with a receipt, and an untouched copy the owner chose to keep.
  const rows = [
    row('ad_untouched', { untouched: true }),
    row('ad_customer', { hasCustomer: true }),
    row('ad_edited', {}),
    row('ad_money', { hasReceipts: true, hasMoney: true, removable: false }),
    row('ad_kept', { kept: true, untouched: true })
  ];
  const count = flag => rows.filter(item => item[flag]).length;  // collision_report's count()
  const counts = {
    total: rows.length, open: rows.filter(item => !item.kept).length, kept: count('kept'),
    byReason: { studio_name: rows.length, studio_campaign_id: 0 },
    withReceipts: count('hasReceipts'), withCollections: 0, withWallet: 0, withCompanyFunding: 0, withPaymentState: 0,
    withCustomer: count('hasCustomer'), withMoney: count('hasMoney'),
    removable: rows.filter(item => item.removable && !item.kept).length,
    untouched: count('untouched')
  };
  f.reply('GET', PATH, { generatedAt: isoAgo(0), counts, rows });
  f.run('renderStudioAdminCollisions()');
  await settle();
  const en = String(f.run('renderStudioAdminCollisions()'));
  f.state.language = 'ar';
  const ar = String(f.run('renderStudioAdminCollisions()'));
  f.state.language = 'en';
  const removable = String(counts.removable);
  const untouched = String(counts.untouched);
  const enUntouched = lines(en).filter(([label]) => /untouched/i.test(label));
  const arUntouched = lines(ar).filter(([label]) => label.includes('لم تُمس'));
  check(`Collision counts: a line that says "untouched" shows the server's counts.untouched (${untouched}), never counts.removable (${removable}, which holds the customer's ad and the edited copy)`,
    counts.removable === 3 && counts.untouched === 2 && enUntouched.length > 0 && enUntouched.every(([, value]) => value === untouched),
    `untouched lines ${JSON.stringify(enUntouched)}; all ${JSON.stringify(lines(en))}`);
  check(`Collision counts: counts.removable (${removable}) is still shown, under a label that says removable and does not call the rows untouched copies`,
    lines(en).some(([label, value]) => value === removable && /removable/i.test(label) && !/untouched/i.test(label)),
    `all ${JSON.stringify(lines(en))}`);
  check('Collision counts in Arabic: «لم تُمس» shows counts.untouched; «قابلة للحذف» with counts.removable does not say «لم تُمس»',
    arUntouched.length > 0 && arUntouched.every(([, value]) => value === untouched)
      && lines(ar).some(([label, value]) => value === removable && label.includes('قابلة للحذف') && !label.includes('لم تُمس')),
    `all ${JSON.stringify(lines(ar))}`);
  const rowHtml = adId => {
    const at = en.indexOf(`<code class="studio-desk-code" dir="ltr">${adId}</code>`);
    return at < 0 ? '' : en.slice(en.lastIndexOf('<li', at), en.indexOf('</li>', at));
  };
  check('Collision rows (unchanged): the customer\'s ad says the owner decides, the untouched copy says it is removable, the money row is never removed',
    rowHtml('ad_customer').includes('data-removable="1"') && rowHtml('ad_customer').includes('has a customer: the owner decides')
      && rowHtml('ad_untouched').includes('an untouched imported copy: removable')
      && rowHtml('ad_money').includes('data-removable="0"') && rowHtml('ad_money').includes('never removed by the script')
      && rowHtml('ad_kept').includes('data-kept="1"') && en.includes('data-testid="studio-admin-collision-counts" data-total="5"'),
    `customer ${short(rowHtml('ad_customer'))}`);

  // Refresh failing while the report is on screen says so; the counts read before stay.
  f.fail('GET', PATH, offline);
  f.run(`studioAdminRetry('collisions', ${JSON.stringify(PATH)})`);
  await settle();
  const refreshFailed = String(f.run('renderStudioAdminCollisions()'));
  const readText = String(f.run("(_studioAdmin.reads.collisions.error || {}).text || ''"));
  f.reply('GET', PATH, { generatedAt: isoAgo(0), counts, rows });
  f.run(`studioAdminRetry('collisions', ${JSON.stringify(PATH)})`);
  await settle();
  const recovered = String(f.run('renderStudioAdminCollisions()'));
  check('Collision report: a Refresh that fails while the report is on screen says why and keeps the counts; the next good read clears it',
    alertTexts(en).length === 0 && /connection/i.test(readText) && alertTexts(refreshFailed).includes(readText)
      && refreshFailed.includes('data-testid="studio-admin-collision-counts" data-total="5"') && !refreshFailed.includes('studio-admin-collisions-problem')
      && alertTexts(recovered).length === 0 && recovered.includes('data-total="5"'),
    `readError ${JSON.stringify(readText)}; alerts ${JSON.stringify(alertTexts(refreshFailed))} then ${JSON.stringify(alertTexts(recovered))}`);
}

// ------------------------------------------------------------------ a setting's reload that fails while its form is on screen

async function settingReloadChecks() {
  const f = studioAdminFixture();
  const PATH = '/api/studio/admin/settings/intake';
  const render = () => String(f.run("renderStudioAdminSetting('intake')"));
  const record = (version, cap) => ({ key: 'intake', value: { open: true, maxSubmissionsPerDay: cap }, version, updatedAt: isoAgo(24 * HOUR) });
  f.reply('GET', PATH, record(3, 20));
  render();
  await settle();
  const loaded = render();
  check('Setting form (control): the intake form loads with the server\'s value and version',
    loaded.includes('data-testid="studio-admin-form-intake" data-version="3"') && loaded.includes('value="20"') && alertTexts(loaded).length === 0,
    short(loaded));

  // "Discard changes" while the connection is down: the reload is shown while it runs, and its failure says why.
  f.run("studioAdminInput('intake', 'maxSubmissionsPerDay', { value: '7' })");
  f.fail('GET', PATH, offline);
  f.run("studioAdminReload('intake')");
  const reloading = render();
  await settle();
  const discardFailed = render();
  const readText = String(f.run("(_studioAdmin.settings.intake.readError || {}).text || ''"));
  check('Setting form: a reload (Discard changes) that runs says "Reading the setting…" over the form',
    reloading.includes('Reading the setting…') && reloading.includes('data-testid="studio-admin-form-intake"') && alertTexts(reloading).length === 0,
    short(reloading.slice(reloading.indexOf('studio-admin-form-intake'))));
  check('Setting form: a failed Discard changes says why in an alert (the read\'s own words), and the form keeps the edit and its version',
    /connection/i.test(readText) && alertTexts(discardFailed).includes(readText)
      && discardFailed.includes('value="7"') && discardFailed.includes('data-testid="studio-admin-form-intake" data-version="3"'),
    `readError ${JSON.stringify(readText)}; alerts ${JSON.stringify(alertTexts(discardFailed))}; ${short(discardFailed.slice(discardFailed.indexOf('studio-admin-form-intake')))}`);

  // A Reload that succeeds clears it; then a 409 on Save, and a Reload after it that fails.
  f.reply('GET', PATH, record(4, 9));
  f.run("studioAdminReload('intake')");
  await settle();
  const reloaded = render();
  check('Setting form: a Reload that succeeds takes the server\'s copy and clears the alert',
    reloaded.includes('data-version="4"') && reloaded.includes('value="9"') && alertTexts(reloaded).length === 0,
    `alerts ${JSON.stringify(alertTexts(reloaded))}`);
  f.fail('PUT', PATH, versionConflict);
  f.run("studioAdminInput('intake', 'maxSubmissionsPerDay', { value: '11' }); studioAdminSave('intake')");
  await settle();
  const conflict = render();
  const conflictAlerts = alertTexts(conflict);
  f.fail('GET', PATH, offline);
  f.run("studioAdminReload('intake')");
  await settle();
  const conflictReloadFailed = render();
  const saveDisabled = html => /data-testid="studio-admin-save" disabled/.test(html);
  check('Setting form: a 409 opens the conflict box with Reload and keeps Save off (control)',
    conflict.includes('data-testid="studio-admin-conflict" data-code="VERSION_CONFLICT"') && conflict.includes('data-testid="studio-admin-reload"') && saveDisabled(conflict) && conflictAlerts.length === 1,
    `alerts ${JSON.stringify(conflictAlerts)}`);
  check('Setting form: a Reload after a 409 that fails says why next to the conflict (Save stays off, the edit stays)',
    conflictReloadFailed.includes('data-testid="studio-admin-conflict"') && saveDisabled(conflictReloadFailed) && conflictReloadFailed.includes('value="11"')
      && alertTexts(conflictReloadFailed).includes(readText) && alertTexts(conflictReloadFailed).length === conflictAlerts.length + 1,
    `alerts ${JSON.stringify(alertTexts(conflictReloadFailed))}; same page as before the reload: ${conflictReloadFailed === conflict}`);

  // The connection comes back: Reload works, a later failed Discard shows its alert, and a good Save then clears it.
  f.reply('GET', PATH, record(5, 13));
  f.run("studioAdminReload('intake')");
  await settle();
  f.fail('GET', PATH, offline);
  f.run("studioAdminInput('intake', 'maxSubmissionsPerDay', { value: '14' }); studioAdminReload('intake')");
  await settle();
  const beforeSave = render();
  f.reply('PUT', PATH, { ...record(6, 14), updatedAt: isoAgo(0) });
  f.run("studioAdminSave('intake')");
  await settle();
  const saved = render();
  const put = f.calls.filter(call => call.method === 'PUT' && call.url === PATH).pop() || {};
  check('Setting form: after a failed Discard, a Save that succeeds replaces the stale "could not read" alert with "Saved as version 6."',
    alertTexts(beforeSave).includes(readText) && put.body && put.body.expectedVersion === 5 && put.body.value.maxSubmissionsPerDay === 14
      && saved.includes('data-testid="studio-admin-saved" data-version="6"') && alertTexts(saved).length === 0,
    `before ${JSON.stringify(alertTexts(beforeSave))} put ${JSON.stringify(put.body)} after ${JSON.stringify(alertTexts(saved))}`);

  // The first read's own problem box (with Try again) is unchanged.
  const limits = '/api/studio/admin/settings/limits';
  f.fail('GET', limits, offline);
  f.run("renderStudioAdminSetting('limits')");
  await settle();
  const firstReadFailed = String(f.run("renderStudioAdminSetting('limits')"));
  check('Setting form (control): a failed FIRST read keeps its problem box with Try again',
    firstReadFailed.includes('data-testid="studio-admin-setting-problem"') && firstReadFailed.includes("onclick=\"studioAdminReload('limits')\"") && alertTexts(firstReadFailed).includes(readText)
      && !firstReadFailed.includes('studio-admin-form-limits'),
    short(firstReadFailed));
}

(async () => {
  console.log('Bug hunt s12: studio admin diagnostics, collision counts and setting reloads (15q)');
  serverContractChecks();
  await diagnosticsChecks();
  await collisionChecks();
  await settingReloadChecks();
  if (failures) {
    console.log(`\n${failures} check(s) failed.`);
    process.exit(1);
  }
  console.log('\nAll checks passed.');
})().catch(error => {
  console.log(`  FAIL  the test itself threw: ${error && error.stack ? error.stack : error}`);
  process.exit(1);
});
