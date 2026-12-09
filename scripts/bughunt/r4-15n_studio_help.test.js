/**
 * Round-4 regression checks for src/systems/ads_studio/15n-studio-help.js.
 *
 * Drives the REAL src/ functions (Help tickets, the staff Tickets list, the classic WhatsApp card).
 *
 *  #1 A ticket left expanded in the staff Tickets list is read again: every draw of the thread asks
 *     (a fresh read waits its time), so a cancelled first read does not stay on "Reading the ticket...",
 *     and Refresh reads the expanded ticket as well as the list.
 *  #2 "Ask about this" keeps a ticket draft that is still being sent. If another draft did take its
 *     place, the first send's answer neither wipes that draft nor moves the customer, and its failure
 *     is said in a notification.
 *  #3 The classic WhatsApp card asks for the profile again after a failed read has waited
 *     STUDIO_HELP_RETRY_MS, instead of staying hidden until a page reload.
 *
 * Run: node scripts/bughunt/r4-15n_studio_help.test.js
 */
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const loadBrowserSource = require('../helpers/load-browser-source.js');

const { run, sandbox } = loadBrowserSource();
// The Ads Studio is a lazy bundle: load its src/ fragments on top of the core ones.
const root = path.resolve(__dirname, '../..');
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'src/manifest.json'), 'utf8'));
for (const file of manifest.lazy['studio.js']) run(fs.readFileSync(path.join(root, 'src', file), 'utf8'));

const ID = `tkt_${'0123456789abcdef0123'.repeat(2)}`;
// escapeHtml (02-security.js) escapes through a <div>: give the bare test document one that does it.
sandbox.document.createElement = () => {
  let text = '';
  return { set textContent(value) { text = String(value); },
    get innerHTML() { return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); } };
};

// The server, the user and the screen are test doubles; everything under test is the real source.
const calls = { api: [], go: [], notes: [], account: [] };
let pending = [];
sandbox.__r4 = {
  api(url, options) {
    calls.api.push({ url: String(url), method: (options && options.method) || 'GET' });
    return new Promise((resolve, reject) => pending.push({ resolve, reject }));
  },
  go(view, id) { calls.go.push([view, id || '']); return true; },
  note(title, text, kind) { calls.notes.push({ title, text, kind }); },
  account(force) { calls.account.push(force === true); return Promise.resolve(null); },
  now: 1000000
};
run(`
  studioApi = function (url, options) { return __r4.api(url, options); };
  isServerModeEnabled = function () { return true; };
  studioMe = function () { return { services: { help: true } }; };
  studioMeUserId = function () { return 'u1'; };
  adsStudioCanReview = function () { return true; };
  studioHelpRedraw = function () {};
  studioHelpGo = function (view, id) { return __r4.go(view, id); };
  showNotification = function (title, text, kind) { __r4.note(title, text, kind); };
  studioHelpRelated = function (type, id) { return { type: 'payment', id: String(id), label: 'Payment request', category: 'payment', subject: 'About my payment' }; };
  studioAccountLoad = function (force) { return __r4.account(force); };
  studioAccountScope = function () { return 'u1'; };
  Date.now = function () { return __r4.now; };
  1`);
const clock = ms => { sandbox.__r4.now += ms; };
const clear = () => { calls.api = []; calls.go = []; calls.notes = []; calls.account = []; pending = []; };
const settle = () => new Promise(resolve => setImmediate(resolve));
const threadReads = () => calls.api.filter(call => call.url.includes(`/api/studio/staff/tickets/${ID}`));

let failed = 0;
const checks = [];
const check = (name, fn) => checks.push([name, fn]);

// ------------------------------------------------------------------ #1

const staffReset = () => {
  clear();
  run(`studioStaffScope(); _studioStaff.threads = new Map(); _studioStaff.openId = ${JSON.stringify(ID)}; _studioStaff.list = null; 1`);
};

check('#1 a first read that was cancelled is asked again by the next draw of the expanded ticket', () => {
  staffReset();
  // What a cancelled read leaves: no ticket, no error, nothing loading, no times.
  run('studioStaffThreadSlot')(ID);
  const html = run('renderStudioStaffThread')(ID);
  assert.match(html, /Reading the ticket/);
  assert.equal(threadReads().length, 1, 'the draw must start the read');
  run('renderStudioStaffThread')(ID);
  assert.equal(threadReads().length, 1, 'a read in flight is not started twice');
});

check('#1 an expanded ticket whose read is old is read again on a draw; a fresh one is not', () => {
  staffReset();
  const slot = run('studioStaffThreadSlot')(ID);
  slot.loadedAt = sandbox.__r4.now;
  slot.error = { code: 'UNKNOWN', text: 'x' };  // keeps the draw simple: the row shows the problem
  run('renderStudioStaffThread')(ID);
  assert.equal(threadReads().length, 0, 'a fresh thread waits');
  clock(run('STUDIO_HELP_FRESH_MS') + 1);
  run('renderStudioStaffThread')(ID);
  assert.equal(threadReads().length, 1, 'an old thread is read again');
});

check('#1 Refresh reads the expanded ticket at once, as well as the list', () => {
  staffReset();
  run('studioStaffThreadSlot')(ID).loadedAt = sandbox.__r4.now;  // fresh: only a forced read asks
  run('studioStaffRetry')();
  assert.equal(threadReads().length, 1, 'the open thread is read');
  assert.ok(calls.api.some(call => /\/api\/studio\/staff\/tickets(\?|$)/.test(call.url)), 'the list is read');
});

check('#1 Refresh with no expanded ticket reads only the list', () => {
  staffReset();
  run(`_studioStaff.openId = ''; 1`);
  run('studioStaffRetry')();
  assert.ok(calls.api.length >= 1);
  assert.ok(calls.api.every(call => !/\/staff\/tickets\/tkt_/.test(call.url)));
});

// ------------------------------------------------------------------ #2

const PAYMENT = 'pay_1';
const startSend = () => {
  clear();
  run(`studioHelpScope(); _studioHelp.draft = null; 1`);
  const draft = run('studioHelpDraft')();
  Object.assign(draft, { category: 'other', subject: 'Ticket A subject', message: 'Ticket A words' });
  run('studioHelpSend')();
  assert.equal(draft.sending, true, 'the send started');
  assert.equal(calls.api.length, 1);
  return draft;
};

check('#2 "Ask about this" keeps a draft that is still being sent', () => {
  const draft = startSend();
  assert.equal(run('studioHelpAskAbout')('payment', PAYMENT), true);
  assert.equal(run('_studioHelp.draft'), draft, 'the sending draft is not replaced');
  assert.deepEqual(calls.go.at(-1), ['new', ''], 'the form opens on it');
});

check('#2 "Ask about this" still pre-fills a new draft when nothing is being sent', () => {
  clear();
  run(`studioHelpScope(); _studioHelp.draft = null; 1`);
  const old = run('studioHelpDraft')();
  run('studioHelpAskAbout')('payment', PAYMENT);
  const draft = run('_studioHelp.draft');
  assert.notEqual(draft, old);
  assert.equal(draft.relatedType, 'payment');
  assert.equal(draft.relatedId, PAYMENT);
  assert.equal(draft.category, 'payment');
});

check('#2 the answer of a send whose draft was replaced leaves the new draft and the screen alone', async () => {
  startSend();
  const other = run('studioHelpNewDraft')({ category: 'payment', subject: 'Ticket B' });
  other.message = 'typed while A was being sent';
  run('_studioHelp').draft = other;
  calls.go = [];
  pending[0].resolve({});
  await settle();
  assert.equal(run('_studioHelp.draft'), other, 'the new draft survives');
  assert.equal(other.message, 'typed while A was being sent');
  assert.deepEqual(calls.go, [], 'the customer is not moved');
});

check('#2 the answer of a send whose draft is still the current one clears it and moves on', async () => {
  startSend();
  calls.go = [];
  pending[0].resolve({});
  await settle();
  assert.equal(run('_studioHelp.draft'), null);
  assert.deepEqual(calls.go, [['list', '']]);
});

check('#2 a failed send whose draft was replaced is said in a notification', async () => {
  const draft = startSend();
  const other = run('studioHelpNewDraft')({ category: 'payment', subject: 'Ticket B' });
  run('_studioHelp').draft = other;
  pending[0].reject(new Error('timeout'));
  await settle();
  assert.equal(run('_studioHelp.draft'), other);
  assert.equal(other.error, '', 'the new draft does not carry the old error');
  assert.equal(calls.notes.length, 1, 'the customer is told');
  assert.equal(calls.notes[0].kind, 'error');
  assert.equal(calls.notes[0].title, 'Ticket not sent');
  assert.ok(calls.notes[0].text && calls.notes[0].text === draft.error);
});

check('#2 a failed send whose draft is still drawn shows the error in the form only', async () => {
  const draft = startSend();
  pending[0].reject(new Error('timeout'));
  await settle();
  assert.equal(draft.sending, false);
  assert.ok(draft.error);
  assert.equal(calls.notes.length, 0);
});

// ------------------------------------------------------------------ #3

const accountReset = fields => {
  clear();
  Object.assign(run('_studioAccount'), { profile: null, error: '', loading: null, saving: false }, fields);
};

check('#3 a failed profile read is asked again after the wait, not on every draw', () => {
  accountReset({});
  assert.equal(run('renderStudioHelpClassicWhatsapp')(), '');
  assert.deepEqual(calls.account, [false], 'the first draw reads');
  accountReset({ error: 'Could not read.' });
  assert.equal(run('renderStudioHelpClassicWhatsapp')(), '');
  clock(1000);
  run('renderStudioHelpClassicWhatsapp')();
  assert.deepEqual(calls.account, [], 'no retry before the wait is over');
  clock(run('STUDIO_HELP_RETRY_MS'));
  run('renderStudioHelpClassicWhatsapp')();
  assert.deepEqual(calls.account, [true], 'a forced read after the wait');
  run('renderStudioHelpClassicWhatsapp')();
  assert.deepEqual(calls.account, [true], 'the next failure waits again');
});

check('#3 no retry while a read is in flight, and the card shows once the number is read', () => {
  accountReset({ error: 'Could not read.' });
  run('renderStudioHelpClassicWhatsapp')();
  clock(run('STUDIO_HELP_RETRY_MS') + 1);
  run('_studioAccount').loading = Promise.resolve(null);
  run('renderStudioHelpClassicWhatsapp')();
  assert.deepEqual(calls.account, []);
  accountReset({ profile: { whatsappNumber: '+218911234567', whatsappConsentAt: '' } });
  const html = run('renderStudioHelpClassicWhatsapp')();
  assert.match(html, /studio-help-whatsapp-remove/);
  assert.deepEqual(calls.account, []);
});

(async () => {
  for (const [name, fn] of checks) {
    try { await fn(); console.log(`ok   ${name}`); }
    catch (error) { failed++; console.log(`FAIL ${name}\n     ${error.message}`); }
  }
  if (failed) { console.log(`\n${failed} check(s) failed`); process.exit(1); }
  console.log('\nall checks passed');
})();
