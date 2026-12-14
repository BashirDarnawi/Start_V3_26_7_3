/**
 * Round-5 regression checks for src/systems/ads_studio/15n-studio-help.js.
 *
 * Drives the REAL src/ functions (the Help thread, the staff Tickets list and thread, the WhatsApp number
 * removal, the Ask-to-stop sheet and the Inbox); the server, the user and the page are test doubles.
 *
 *  #82 A ticket opened from the list draws its head from the list row, but "Reading the ticket…" in place
 *      of the messages until the thread's own read lands (never "No messages yet."), and neither the reply
 *      box nor Resolve before that; a failed read shows its problem with Try again.
 *  #83 Staff tickets: a failed Refresh or re-read while the list and the expanded thread are held says so
 *      ("could not be refreshed"), with Try again on the thread; a good read takes the notes away.
 *  #84 Removing a customer's WhatsApp number (from a ticket or the no-ticket card) drops the link every
 *      other ticket of that customer got earlier, and one still being read then; another customer's link stays.
 *  #85 Ask to stop: once the synced row is no longer Approved, Send still shows "Sending…", then the
 *      server's refusal or the ticket number, drawn from the row the sheet was opened for.
 *  #86 Inbox: a failed read while the feed is held (the read on opening) says so, with Try again.
 *
 * Run: node scripts/bughunt/r5-15n_studio_help.test.js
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

// A small element: textContent -> innerHTML escapes (escapeHtml, 02-security.js); innerHTML -> firstElementChild
// is a node holding that markup (the stop sheet). `page.sheet` is the sheet node on the page now.
const page = { sheet: null };
function fakeElement() {
  let html = '';
  const el = {
    isConnected: false,
    set textContent(value) { html = String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); },
    set innerHTML(value) { html = String(value); },
    get innerHTML() { return html; },
    get firstElementChild() {
      if (!html) return null;
      const child = fakeElement();
      child.innerHTML = html;
      return child;
    },
    addEventListener() {}, querySelector() { return null; }, focus() {},
    remove() { el.isConnected = false; if (page.sheet === el) page.sheet = null; },
    replaceWith(next) { el.isConnected = false; next.isConnected = true; page.sheet = next; }
  };
  return el;
}
sandbox.document.createElement = fakeElement;
sandbox.document.body.appendChild = el => { el.isConnected = true; page.sheet = el; };

const calls = { api: [], notes: [], sheets: [] };
let pending = [];
sandbox.__r5 = {
  api(url, options) {
    const call = { url: String(url), method: (options && options.method) || 'GET' };
    calls.api.push(call);
    return new Promise((resolve, reject) => pending.push({ ...call, resolve, reject }));
  },
  note(title, text, kind) { calls.notes.push({ title, text, kind }); },
  sheet(options) { calls.sheets.push(options); },
  rows: [],
  now: Date.parse('2026-12-11T10:00:00Z')
};
run(`
  studioApi = function (url, options) { return __r5.api(url, options); };
  isServerModeEnabled = function () { return true; };
  studioMe = function () { return { services: { help: true, stopRequest: true } }; };
  studioMeUserId = function () { return 'u1'; };
  adsStudioCanReview = function () { return true; };
  isCurrentUserAdmin = function () { return true; };
  studioWalletSheet = function (options) { __r5.sheet(options); };
  studioHelpRedraw = function () {};
  showNotification = function (title, text, kind) { __r5.note(title, text, kind); };
  studioDataRequest = function (id) { return __r5.rows.find(row => row.id === id) || null; };
  studioDataRefresh = function () {};
  Date.now = function () { return __r5.now; };
  1`);
const clock = ms => { sandbox.__r5.now += ms; };
const clear = () => { calls.api = []; calls.notes = []; calls.sheets = []; pending = []; };
const settle = async () => { for (let i = 0; i < 6; i++) await new Promise(resolve => setImmediate(resolve)); };
// The one call in flight that matches; it leaves the queue.
const take = (method, test) => {
  const at = pending.findIndex(call => call.method === method && test(call.url));
  assert.ok(at >= 0, `a ${method} call in flight (${pending.map(call => `${call.method} ${call.url}`).join(', ') || 'none'})`);
  return pending.splice(at, 1)[0];
};
const failure = text => Object.assign(new Error(text), { studio: { code: 'NETWORK', text } });
const iso = minutesAgo => new Date(sandbox.__r5.now - minutesAgo * 60000).toISOString();
const ticketRow = (id, number, status, extra = {}) => ({
  id, number, subject: 'Where is my ad?', category: 'ad', status, audience: 'staff', priority: 'normal', kind: 'question',
  createdAt: iso(120), updatedAt: iso(30), lastMessageAt: iso(30), ...extra
});
const clean = raw => run('studioHelpCleanTicket')(raw);
const inArabic = fn => { const state = run('state'); state.language = 'ar'; try { return fn(); } finally { state.language = 'en'; } };

let failed = 0;
const checks = [];
const check = (name, fn) => checks.push([name, fn]);

// ------------------------------------------------------------------ #82

const T = `tkt_${'a'.repeat(40)}`;
const threadPath = `/api/studio/tickets/${T}`;
const helpReset = () => {
  clear();
  run(`studioHelpScope(); _studioHelp.lists = Object.create(null); _studioHelp.threads = new Map(); _studioHelp.replies = new Map(); _studioHelp.busy = new Map(); 1`);
  // The Open list was read: it holds T, which the team has answered.
  const list = run('studioHelpListSlot')('active');
  list.items = [clean(ticketRow(T, 'T-000042', 'answered'))];
  list.loadedAt = sandbox.__r5.now;
};
const drawThread = () => String(run('renderStudioHelpThread')({ view: 'thread', id: T, filter: 'active' }));
const threadAnswer = () => ({ ticket: ticketRow(T, 'T-000042', 'answered'), messages: [
  { id: 'tkm_c1', from: 'customer', text: 'Where is my ad?', createdAt: iso(60) },
  { id: 'tkm_t1', from: 'team', text: 'It starts today at noon.', createdAt: iso(30) }
] });

check('#82 a listed ticket opened from the list says "Reading the ticket…" until its read lands: no "No messages yet.", no reply box, no Resolve', () => {
  helpReset();
  const html = drawThread();
  assert.equal(calls.api.filter(call => call.url === threadPath).length, 1, 'the draw asks for the thread');
  assert.match(html, /data-testid="studio-ticket-number">T-000042</, 'the head comes from the list row at once');
  assert.match(html, /data-testid="studio-help-loading"/);
  assert.doesNotMatch(html, /No messages yet/);
  assert.doesNotMatch(html, /studio-ticket-reply/, 'no reply box before the messages are read');
  assert.doesNotMatch(html, /studio-ticket-resolve/, 'no Resolve before the messages are read');
});

check('#82 a failed read of a listed ticket shows the problem with Try again; still no reply box or Resolve', async () => {
  helpReset();
  drawThread();
  take('GET', url => url === threadPath).reject(failure('No connection to Albayan.'));
  await settle();
  const html = drawThread();
  assert.match(html, /data-testid="studio-help-problem"/, 'the problem box');
  assert.match(html, /No connection to Albayan\./, 'with the reason');
  assert.ok(html.includes(`onclick="studioHelpRetryThread('${T}')"`) && html.includes('Try again'), 'and Try again');
  assert.doesNotMatch(html, /No messages yet/);
  assert.doesNotMatch(html, /studio-ticket-reply|studio-ticket-resolve/);
  const ar = inArabic(drawThread);
  assert.ok(ar.includes('حاول مرة أخرى'), 'Try again in Arabic');
});

check("#82 Try again reads at once; the answer draws the team's message, the reply box and Resolve", async () => {
  helpReset();
  drawThread();
  take('GET', url => url === threadPath).reject(failure('No connection to Albayan.'));
  await settle();
  run('studioHelpRetryThread')(T);
  take('GET', url => url === threadPath).resolve(threadAnswer());
  await settle();
  const html = drawThread();
  assert.match(html, /It starts today at noon\./);
  assert.match(html, /data-testid="studio-ticket-reply"/);
  assert.match(html, /data-testid="studio-ticket-resolve"/);
  assert.doesNotMatch(html, /studio-help-loading|studio-help-problem|No messages yet/);
});

check('#82 a re-read that fails after a good one keeps the messages and the reply box, with the "could not be refreshed" note', async () => {
  helpReset();
  drawThread();
  take('GET', url => url === threadPath).resolve(threadAnswer());
  await settle();
  run('studioHelpRefreshThread')(T);
  take('GET', url => url === threadPath).reject(failure('No connection to Albayan.'));
  await settle();
  const html = drawThread();
  assert.match(html, /It starts today at noon\./);
  assert.match(html, /data-testid="studio-ticket-reply"/);
  assert.match(html, /The thread could not be refreshed; it shows what we know\./);
  assert.doesNotMatch(html, /studio-help-problem/);
});

check('#82 a ticket the customer just sent shows its first message, the reply box and Resolve at once', () => {
  helpReset();
  const slot = run('studioHelpThreadSlot')(T);
  // What studioHelpSend keeps from the server's answer.
  slot.ticket = clean(ticketRow(T, 'T-000042', 'open'));
  slot.messages = [run('studioHelpCleanMessage')({ id: 'tkm_c1', from: 'customer', text: 'My first words', createdAt: iso(0) })];
  slot.loadedAt = sandbox.__r5.now;
  const html = drawThread();
  assert.equal(calls.api.length, 0, 'a fresh thread is not read again');
  assert.match(html, /My first words/);
  assert.match(html, /data-testid="studio-ticket-reply"/);
  assert.match(html, /data-testid="studio-ticket-resolve"/);
});

check('#82 a ticket in no list still reads "Reading the ticket…", then its problem with Try again', async () => {
  helpReset();
  run('studioHelpListSlot')('active').items = [];
  let html = drawThread();
  assert.match(html, /data-testid="studio-help-loading"/);
  take('GET', url => url === threadPath).reject(failure('No connection to Albayan.'));
  await settle();
  html = drawThread();
  assert.match(html, /data-testid="studio-help-problem"/);
  assert.ok(html.includes(`studioHelpRetryThread('${T}')`));
});

// ------------------------------------------------------------------ #83

const S = `tkt_${'b'.repeat(40)}`;
const staffThreadPath = `/api/studio/staff/tickets/${S}`;
const isStaffList = url => url.startsWith('/api/studio/staff/tickets?status=active');
const staffRow = () => ticketRow(S, 'T-000050', 'open', { ownerId: 'cust-77' });
const staffReset = () => {
  clear();
  run(`studioStaffScope(); _studioStaff.threads = new Map(); _studioStaff.contacts = new Map(); _studioStaff.replies = new Map(); _studioStaff.list = null; _studioStaff.filter = 'active'; 1`);
  const list = run('studioStaffListSlot')();
  list.items = [clean(staffRow())];
  list.loadedAt = sandbox.__r5.now;
  const thread = run('studioStaffThreadSlot')(S);
  thread.ticket = clean(staffRow());
  thread.messages = [run('studioHelpCleanMessage')({ id: 'tkm_s1', from: 'customer', text: 'Please stop it', createdAt: iso(10) })];
  thread.loadedAt = sandbox.__r5.now;
  run(`_studioStaff.openId = ${JSON.stringify(S)}; 1`);
};
const drawStaff = () => String(run('renderStudioStaffTicketsClassic')());

check('#83 a failed Refresh says the list and the expanded thread could not be refreshed, with Try again on the thread', async () => {
  staffReset();
  assert.doesNotMatch(drawStaff(), /studio-staff-stale|studio-staff-thread-stale/, 'nothing to say before a failure');
  run('studioStaffRetry')();
  take('GET', url => url === staffThreadPath).reject(failure('No connection to Albayan.'));
  take('GET', isStaffList).reject(failure('No connection to Albayan.'));
  await settle();
  const html = drawStaff();
  assert.match(html, /data-testid="studio-staff-stale"/);
  assert.match(html, /The list could not be refreshed; it shows what we know\./);
  assert.match(html, /data-testid="studio-staff-thread-stale"/);
  assert.match(html, /The thread could not be refreshed; it shows what we know\./);
  assert.ok(html.includes(`onclick="studioStaffRetryThread('${S}')"`), 'Try again reads the thread');
  assert.match(html, /Please stop it/, 'what was read stays on screen');
  const ar = inArabic(drawStaff);
  assert.ok(ar.includes('تعذّر تحديث القائمة؛ تعرض ما نعرفه.') && ar.includes('تعذّر تحديث المحادثة؛ تعرض ما نعرفه.'), 'the notes in Arabic');
});

check('#83 a failed re-read on a draw says so too; the notes wait while Refresh reads again, and a good read takes them away', async () => {
  staffReset();
  clock(run('STUDIO_HELP_FRESH_MS') + 1);
  drawStaff();  // both reads are old: the draw asks for them again
  take('GET', isStaffList).reject(failure('Service unavailable'));
  take('GET', url => url === staffThreadPath).reject(failure('Service unavailable'));
  await settle();
  let html = drawStaff();
  assert.match(html, /data-testid="studio-staff-stale"/);
  assert.match(html, /data-testid="studio-staff-thread-stale"/);
  run('studioStaffRetry')();
  html = drawStaff();
  assert.doesNotMatch(html, /studio-staff-stale|studio-staff-thread-stale/, 'no old note while Refresh is reading');
  take('GET', isStaffList).resolve({ tickets: [staffRow()], nextCursor: null });
  take('GET', url => url === staffThreadPath).resolve({ ticket: staffRow(), messages: [
    { id: 'tkm_s1', from: 'customer', text: 'Please stop it', createdAt: iso(10) },
    { id: 'tkm_s2', from: 'customer', text: 'Are you there?', createdAt: iso(1) }
  ] });
  await settle();
  html = drawStaff();
  assert.doesNotMatch(html, /studio-staff-stale|studio-staff-thread-stale/);
  assert.match(html, /Are you there\?/);
});

check('#83 the first read of a list or a thread that fails still shows its problem box (unchanged)', async () => {
  staffReset();
  run('_studioStaff').list = null;
  run('_studioStaff').threads = new Map();
  drawStaff();
  take('GET', isStaffList).reject(failure('No connection to Albayan.'));
  await settle();
  const html = drawStaff();
  assert.match(html, /data-testid="studio-staff-problem"/);
  assert.doesNotMatch(html, /studio-staff-stale/);
});

// ------------------------------------------------------------------ #84

const T1 = `tkt_${'1'.repeat(40)}`;
const T2 = `tkt_${'2'.repeat(40)}`;
const T3 = `tkt_${'3'.repeat(40)}`;
const LINK_77 = 'https://wa.me/218912345678?text=hi';
const LINK_88 = 'https://wa.me/218923456789?text=hi';
const contactReset = () => {
  clear();
  run(`studioStaffScope(); _studioStaff.threads = new Map(); _studioStaff.contacts = new Map(); _studioStaff.list = null; _studioStaff.openId = ''; _studioStaff.remover = { customerId: '', error: '', loading: null }; 1`);
  // Tickets T1 and T2 of customer cust-77 and T3 of cust-88, each with the WhatsApp link fetched earlier.
  for (const [id, number, owner, link] of [[T1, 'T-000061', 'cust-77', LINK_77], [T2, 'T-000062', 'cust-77', LINK_77], [T3, 'T-000063', 'cust-88', LINK_88]]) {
    const thread = run('studioStaffThreadSlot')(id);
    thread.ticket = clean(ticketRow(id, number, 'open', { ownerId: owner }));
    thread.loadedAt = sandbox.__r5.now;
    run('_studioStaff').contacts.set(id, { url: link, error: '', loading: null });
  }
};
const contactOf = id => run('_studioStaff').contacts.get(id);
const confirmRemoval = async (owner, answer) => {
  assert.equal(calls.sheets.length, 1, 'an in-page sheet confirms');
  calls.sheets[0].onConfirm();
  const call = take('DELETE', url => url === `/api/studio/staff/customers/${owner}/contact`);
  if (answer instanceof Error) call.reject(answer); else call.resolve(answer);
  await settle();
};

check("#84 removing the number on one ticket drops the link the customer's other ticket got; another customer's link stays", async () => {
  contactReset();
  run('studioStaffRemoveContact')(T2);
  await confirmRemoval('cust-77', { customerId: 'cust-77', whatsapp: null, removed: true });
  assert.equal(contactOf(T2).url, '');
  assert.equal(contactOf(T1).url, '', "the customer's other ticket loses its link");
  assert.equal(contactOf(T1).error, 'The number was removed.');
  assert.equal(contactOf(T3).url, LINK_88, "another customer's link stays");
  const t1 = String(run('renderStudioStaffThread')(T1));
  assert.doesNotMatch(t1, /studio-staff-whatsapp-link|wa\.me/, 'no "Open WhatsApp" to the removed number');
  assert.match(t1, /data-testid="studio-staff-whatsapp-note">The number was removed\./);
  assert.match(String(run('renderStudioStaffThread')(T3)), /data-testid="studio-staff-whatsapp-link"/);
});

check('#84 the no-ticket removal card drops the link on every ticket of that customer too', async () => {
  contactReset();
  run('studioStaffRemoverDraft')({ value: ' cust-77 ' });
  run('studioStaffRemoverAsk')();
  await confirmRemoval('cust-77', { customerId: 'cust-77', whatsapp: null, removed: true });
  assert.equal(run('_studioStaff.remover.error'), 'The number was removed.');
  assert.equal(contactOf(T1).url, '');
  assert.equal(contactOf(T2).url, '');
  assert.equal(contactOf(T3).url, LINK_88);
  assert.doesNotMatch(String(run('renderStudioStaffThread')(T1)) + String(run('renderStudioStaffThread')(T2)), /wa\.me/);
});

check('#84 "nothing to remove" (no number saved any more) drops the old links too, with that answer', async () => {
  contactReset();
  run('studioStaffRemoveContact')(T1);
  await confirmRemoval('cust-77', { customerId: 'cust-77', whatsapp: null, removed: false });
  assert.equal(contactOf(T2).url, '');
  assert.match(contactOf(T2).error, /nothing to remove/);
  assert.equal(contactOf(T3).url, LINK_88);
});

check('#84 a removal that failed leaves every link as it was', async () => {
  contactReset();
  run('studioStaffRemoveContact')(T2);
  await confirmRemoval('cust-77', failure('No connection to Albayan.'));
  assert.equal(contactOf(T1).url, LINK_77);
  assert.equal(contactOf(T2).url, LINK_77);
  assert.equal(contactOf(T3).url, LINK_88);
  assert.equal(calls.notes.at(-1).kind, 'error');
});

check("#84 a link read still in flight on the customer's other ticket when the removal lands never brings the link back", async () => {
  contactReset();
  run('_studioStaff').contacts.delete(T1);
  run('studioStaffContact')(T1);  // "Message on WhatsApp" on T1: the read is still on its way
  run('studioStaffRemoveContact')(T2);
  await confirmRemoval('cust-77', { customerId: 'cust-77', whatsapp: null, removed: true });
  // The server read the link before it removed the number, and that answer arrives last.
  take('GET', url => url.startsWith('/api/studio/staff/customers/cust-77/contact?')).resolve({ whatsappUrl: LINK_77 });
  await settle();
  assert.equal(contactOf(T1).url, '');
  assert.equal(contactOf(T1).error, 'The number was removed.');
  assert.doesNotMatch(String(run('renderStudioStaffThread')(T1)), /wa\.me/);
  // A later "Message on WhatsApp" asks the server again (it answers that no number is saved now).
  run('studioStaffContact')(T1);
  assert.ok(take('GET', url => url.startsWith('/api/studio/staff/customers/cust-77/contact?')));
});

// ------------------------------------------------------------------ #85

const R = 'req_stop1';
const T5 = `tkt_${'5'.repeat(40)}`;
const stopPath = `/api/ad-studio/campaigns/${R}/stop-request`;
const stopReset = () => {
  clear();
  sandbox.__r5.rows = [{ id: R, createdBy: 'u1', status: 'Approved', name: 'Summer sale', studioRef: 'ALB-S-AB12CD34' }];
  run(`studioStopScope(); studioStopSheetClose(); _studioStop.attempts = new Map(); _studioStop.requested = new Map(); 1`);
  page.sheet = null;
};
const sheetHtml = () => (page.sheet ? page.sheet.innerHTML : '');

check("#85 Send on a sheet whose ad is no longer Approved shows Sending…, then the server's refusal in the sheet", async () => {
  stopReset();
  assert.equal(run('studioStopSheetOpen')(R), true);
  assert.match(sheetHtml(), /data-state="ask"/);
  sandbox.__r5.rows[0].status = 'Stopped';  // live sync: the team stopped the ad while the sheet was open
  run('studioStopSend')();
  assert.match(sheetHtml(), /aria-busy="true"/, 'the sheet shows that it is sending');
  assert.match(sheetHtml(), /Sending…/);
  take('POST', url => url === stopPath).reject(failure('Only Approved campaigns can be stopped'));
  await settle();
  const html = sheetHtml();
  assert.match(html, /data-testid="studio-sheet-error">Only Approved campaigns can be stopped</, 'the refusal is in the sheet');
  assert.doesNotMatch(html, /aria-busy="true"/, 'the buttons are back');
  assert.match(html, /Summer sale/, 'the sheet still names the ad');
  assert.equal(calls.notes.length, 0, 'the sheet says it (no toast needed)');
});

check('#85 a stop request that succeeds after the ad left Approved during the send still shows the ticket number', async () => {
  stopReset();
  run('studioStopSheetOpen')(R);
  run('studioStopSend')();
  sandbox.__r5.rows[0].status = 'Stopped';
  take('POST', url => url === stopPath).resolve({
    ticket: ticketRow(T5, 'T-000077', 'open', { kind: 'stop_request', subject: 'Stop request', relatedType: 'campaign', relatedId: R }),
    stopRequestedAt: iso(0), afterHours: false
  });
  await settle();
  const html = sheetHtml();
  assert.match(html, /data-state="sent"/);
  assert.match(html, /Ticket T-000077/);
  assert.doesNotMatch(html, /aria-busy="true"/);
});

check('#85 the sheet of an ad still Approved is unchanged: Sending…, then the refusal', async () => {
  stopReset();
  run('studioStopSheetOpen')(R);
  run('studioStopSend')();
  assert.match(sheetHtml(), /aria-busy="true"/);
  take('POST', url => url === stopPath).reject(failure('The connection dropped.'));
  await settle();
  assert.match(sheetHtml(), /data-testid="studio-sheet-error">The connection dropped\.</);
});

check('#85 closing the sheet forgets the row it was opened for', () => {
  stopReset();
  run('studioStopSheetOpen')(R);
  assert.equal(run('_studioStop.request && _studioStop.request.id'), R);
  run('studioStopSheetClose')();
  assert.equal(run('_studioStop.request'), null);
  assert.equal(run('_studioStop.id'), '');
});

// ------------------------------------------------------------------ #86

const FEED = '/api/studio/activity';
const feedItem = (id, title, minutesAgo, unread) => ({ id, kind: 'ticket_answered', title: { en: title, ar: 'ردّ الفريق على تذكرتك' }, body: { en: 'Open it.', ar: 'افتحها.' }, relatedType: 'ticket', relatedId: T, createdAt: iso(minutesAgo), unread });
const inboxReset = async () => {
  clear();
  run(`studioInboxScope(); Object.assign(_studioInbox, { items: [], nextCursor: null, unread: 0, seenAt: '', loadedAt: 0, failedAt: 0, loading: null, again: false, error: null, more: null, marking: null, onScreen: false }); 1`);
  // The bell read the feed earlier, on another screen.
  run('studioInboxBadge')('home');
  take('GET', url => url === FEED).resolve({ items: [feedItem('act_1', 'The team answered your ticket', 5, true)], unreadCount: 1, nextCursor: null, seenAt: null });
  await settle();
};
const drawInbox = () => String(run('renderStudioInboxBody')());

check('#86 a failed read on opening the Inbox, with the feed held, says so with Try again; the items stay', async () => {
  await inboxReset();
  let html = drawInbox();  // opening reads afresh
  assert.doesNotMatch(html, /studio-inbox-stale/, 'nothing to say while the read is in flight');
  take('GET', url => url === FEED).reject(failure('No connection to Albayan.'));
  await settle();
  html = drawInbox();
  assert.match(html, /data-testid="studio-inbox-stale"/);
  assert.match(html, /The inbox could not be refreshed; it shows what we know\./);
  assert.match(html, /onclick="studioInboxRetry\(\)"/);
  assert.match(html, /data-testid="studio-inbox-item-act_1"/, 'what was read stays on screen');
  const ar = inArabic(drawInbox);
  assert.ok(ar.includes('تعذّر تحديث الإشعارات؛ تعرض ما نعرفه.') && ar.includes('حاول مرة أخرى'), 'the note in Arabic');
});

check('#86 Try again reads at once; the note waits while it reads, and a good answer takes it away', async () => {
  await inboxReset();
  drawInbox();
  take('GET', url => url === FEED).reject(failure('No connection to Albayan.'));
  await settle();
  assert.match(drawInbox(), /data-testid="studio-inbox-stale"/);
  run('studioInboxRetry')();
  assert.doesNotMatch(drawInbox(), /studio-inbox-stale/, 'no old note while Try again is reading');
  take('GET', url => url === FEED).resolve({ items: [feedItem('act_2', 'Your ad was approved', 1, true), feedItem('act_1', 'The team answered your ticket', 5, true)], unreadCount: 2, nextCursor: null, seenAt: null });
  await settle();
  const html = drawInbox();
  assert.doesNotMatch(html, /studio-inbox-stale/);
  assert.match(html, /data-testid="studio-inbox-item-act_2"/);
});

check('#86 a first read that fails still shows its problem box (unchanged), not the stale note', async () => {
  clear();
  run(`studioInboxScope(); Object.assign(_studioInbox, { items: [], nextCursor: null, unread: 0, seenAt: '', loadedAt: 0, failedAt: 0, loading: null, again: false, error: null, more: null, marking: null, onScreen: false }); 1`);
  drawInbox();
  take('GET', url => url === FEED).reject(failure('No connection to Albayan.'));
  await settle();
  const html = drawInbox();
  assert.match(html, /data-testid="studio-inbox-problem"/);
  assert.doesNotMatch(html, /studio-inbox-stale/);
});

(async () => {
  for (const [name, fn] of checks) {
    try { await fn(); console.log(`ok   ${name}`); }
    catch (error) { failed++; console.log(`FAIL ${name}\n     ${error.message}`); }
  }
  if (failed) { console.log(`\n${failed} check(s) failed`); process.exit(1); }
  console.log('\nall checks passed');
})();
