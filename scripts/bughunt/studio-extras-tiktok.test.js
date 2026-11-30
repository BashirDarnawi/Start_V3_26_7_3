#!/usr/bin/env node
/**
 * Bug hunt group s13-studio-extras-tiktok (src-studio-90#1, src-studio-90#2): the TikTok step form
 * that the staff ticket thread draws for a TikTok request (15r renderStudioTikTokDeskActions and
 * studioTikTokDeskSend, inside 15n renderStudioStaffThread).
 *
 * 1. The server treats a step to the state the request already has as a no-op: it writes nothing,
 *    adds no message and answers 200 {request, message: null} (studio_support.tiktok_transition_conn,
 *    server/test_studio_tiktok.py). A thread is read again only when it is opened or after an
 *    action, so a team member who opened it before a colleague moved the request still sees Start
 *    (or Done, or Not possible). Pressing it with a note in both languages answered "The request
 *    moved on and the customer got your note." and closed the form, while the note was thrown away.
 * 2. The desk keeps one open note form and one error for every request. A save that settled for one
 *    request closed the form opened meanwhile for another request (and its typed notes), or drew its
 *    refusal under that other request's form as if it were about that request.
 *
 * Loads the authoritative src/ files (the startup manifest, then the lazy studio.js list), never the
 * generated bundles. Run: node scripts/bughunt/studio-extras-tiktok.test.js
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const loadBrowserSource = require('../helpers/load-browser-source.js');

const ROOT = path.resolve(__dirname, '..', '..');
const { sandbox, state, run } = loadBrowserSource();
const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'src', 'manifest.json'), 'utf8'));
for (const file of manifest.lazy['studio.js']) {
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'src', file), 'utf8'), sandbox, { filename: `src/${file}` });
}
// The browser's textContent -> innerHTML escaping (the fake document has no innerHTML).
run('Security').escapeHtml = value => (value === null || value === undefined ? '' : String(value)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;'));
state.language = 'en';
state.serverMode = true;           // isServerModeEnabled(): the desk only sends to a server
state.currentView = 'ads-studio';
sandbox.adsStudioCanReview = () => true;  // a team member who may answer tickets (studioStaffCan)

// The two note boxes of the open form, read by id as the browser would.
const elements = new Map();
sandbox.document.getElementById = id => elements.get(id) || null;
const type = (id, value) => elements.set(id, { id, value });
const notes = [];
sandbox.showNotification = (title, message, kind) => { notes.push({ title: String(title || ''), message: String(message || ''), type: String(kind || '') }); };
// In the browser the thread's onChange name is a property of window (the global object).
sandbox.window.studioStaffTikTokChanged = sandbox.studioStaffTikTokChanged;

// The network: every call waits until the test answers it, so a reply can land after the screen moved on.
const calls = [];
sandbox.apiJson = (url, options = {}) => new Promise((resolve, reject) => {
  calls.push({ path: String(url), method: String(options.method || 'GET').toUpperCase(),
    body: options.body ? JSON.parse(JSON.stringify(options.body)) : null, resolve, reject, settled: false });
});
const lastCall = (method, url) => calls.filter(call => call.method === method && call.path === url && !call.settled).pop();
function answer(method, url, value) {
  const call = lastCall(method, url);
  if (!call) throw new Error(`no ${method} ${url} is waiting for an answer`);
  call.settled = true;
  call.resolve(JSON.parse(JSON.stringify(value)));
}
function refuse(method, url, status, code, message) {
  const call = lastCall(method, url);
  if (!call) throw new Error(`no ${method} ${url} is waiting for an answer`);
  call.settled = true;
  call.reject(Object.assign(new Error(message), { status, payload: { detail: { code, message } } }));
}
const settle = async () => { for (let i = 0; i < 12; i += 1) await new Promise(resolve => setImmediate(resolve)); };

const T1 = 'tkt_' + 'a'.repeat(40);
const T2 = 'tkt_' + 'b'.repeat(40);
const stepUrl = id => `/api/studio/staff/tiktok/${id}/status`;
const threadUrl = id => `/api/studio/staff/tickets/${id}`;
const ago = minutes => new Date(Date.now() - minutes * 60000).toISOString();
// A TikTok request as GET /staff/tickets/{id} and POST /staff/tiktok/{id}/status send it (ticket_view, staff).
function tiktokTicket(id, number, tiktokState) {
  const finished = tiktokState === 'done' || tiktokState === 'declined';
  return {
    id, number, subject: 'TikTok service · خدمة تيك توك · @my.shop', category: 'tiktok',
    status: finished ? 'resolved' : tiktokState === 'in_progress' ? 'answered' : 'open',
    audience: 'staff', priority: 'normal', kind: 'tiktok_request', relatedType: null, relatedId: null,
    createdAt: ago(120), updatedAt: ago(30), dueAt: tiktokState === 'open' ? new Date(Date.now() + 3600000).toISOString() : null,
    lastMessageAt: ago(30), resolvedAt: finished ? ago(5) : null, reopenUntil: null, ownerId: 'cust-1', messageCount: 2, overdue: false,
    tiktok: { handle: 'my.shop', profileUrl: 'https://www.tiktok.com/@my.shop', wants: ['advice'], state: tiktokState,
      stateLabels: { en: `server words for ${tiktokState}`, ar: `كلمات الخادم لحالة ${tiktokState}` }, note: null, stateAt: ago(10) }
  };
}
const teamMessage = (id, text) => ({ id: `msg_${id.slice(4, 20)}`, from: 'team', text, createdAt: new Date().toISOString(), authorId: 'admin' });

// A fresh desk and a fresh staff store (new generation, so a reply still on its way from an earlier
// check is dropped), with the thread of each request read `ticketState` ago.
function reset(threads) {
  run(`_studioTikTokDesk.busy.clear(); _studioTikTokDesk.attempts.clear(); _studioTikTokDesk.editing = ''; _studioTikTokDesk.problem = '';
    if ('problemFor' in _studioTikTokDesk) _studioTikTokDesk.problemFor = '';
    _studioStaff.forUser = '__reset__'; studioStaffScope();`);
  for (const [id, number, ticketState] of threads) {
    run(`_studioStaff.threads.set('${id}', { ticket: studioHelpCleanTicket(${JSON.stringify(tiktokTicket(id, number, ticketState))}), messages: [], loadedAt: Date.now(), failedAt: 0, loading: null, error: null });`);
  }
  calls.length = 0;
  notes.length = 0;
  elements.clear();
}
const thread = id => String(run(`renderStudioStaffThread('${id}')`));
const savedText = () => String(run('studioTikTokText(STUDIO_TIKTOK_TEXTS.deskSaved)'));
const finishedText = () => String(run('studioTikTokText(STUDIO_TIKTOK_TEXTS.errorFinished)'));
const replyDraft = id => String(run(`studioStaffReply('${id}').text`));

const results = [];
async function check(name, fn) {
  try {
    await fn();
    results.push(true);
    console.log(`  ok    ${name}`);
  } catch (error) {
    results.push(false);
    console.log(`  FAIL  ${name}\n        ${error && error.message ? error.message : error}`);
  }
}
function expect(condition, message) {
  if (!condition) throw new Error(message);
}
function expectSame(actual, expected, message) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) throw new Error(`${message}\n        expected ${e}\n        got      ${a}`);
}

// A team member presses a step in a thread read before the request moved, writes both notes and saves;
// the server answers the step as it really does.
async function saveStaleStep(shown, step, serverState, en, ar, reply) {
  reset([[T1, 'T-000101', shown]]);
  const kind = step === 'in_progress' ? 'start' : step === 'done' ? 'done' : 'decline';
  expect(thread(T1).includes(`data-testid="studio-tiktok-desk-${kind}-${T1}"`), `the thread read while the request was ${shown} offers ${kind}`);
  run(`studioTikTokDeskEdit('${T1}', '${step}')`);
  type(`studio-tiktok-note-en-${T1}`, en);
  type(`studio-tiktok-note-ar-${T1}`, ar);
  run(`studioTikTokDeskSend('${T1}', '${step}')`);
  const post = lastCall('POST', stepUrl(T1));
  expect(post, 'the step was sent');
  expectSame(post.body.note, { en, ar }, 'the typed notes were sent');
  answer('POST', stepUrl(T1), reply(tiktokTicket(T1, 'T-000101', serverState)));
  await settle();
}

(async () => {
  console.log('src-studio-90#1: a step the server ignores is never announced as delivered');

  await check('Start on a request a colleague already started: the server answers message null, and the desk says the note was NOT sent (an error toast), never "the customer got your note"', async () => {
    await saveStaleStep('open', 'in_progress', 'in_progress', 'We will call you at 5 pm', 'سنتصل بك الساعة 5 مساءً', request => ({ request, message: null }));
    expect(!notes.some(note => note.message === savedText()), `the staff were told the customer got the note: ${JSON.stringify(notes)}`);
    expectSame(notes.map(note => note.type), ['error'], 'exactly one toast, an error one');
    expect(/not sent/i.test(notes[0].message) && !/got your note/i.test(notes[0].message), `the toast says the note was not sent: ${notes[0].message}`);
  });

  await check('...and the typed note is not lost: it waits in the ticket\'s reply box, the form closes and the thread is read again', async () => {
    await saveStaleStep('open', 'in_progress', 'in_progress', 'We will call you at 5 pm', 'سنتصل بك الساعة 5 مساءً', request => ({ request, message: null }));
    expectSame(replyDraft(T1), 'We will call you at 5 pm\n\nسنتصل بك الساعة 5 مساءً', 'the reply box holds both notes');
    expect(/reply box/i.test(notes[0].message), `the toast says where the note is: ${notes[0].message}`);
    expectSame(String(run('_studioTikTokDesk.editing')), '', 'the step form is closed');
    expect(calls.some(call => call.method === 'GET' && call.path === threadUrl(T1)), 'the thread is read again, so the real state shows');
    answer('GET', threadUrl(T1), { ticket: tiktokTicket(T1, 'T-000101', 'in_progress'), messages: [] });
    await settle();
    const html = thread(T1);
    expect(html.includes('data-tiktok-state="in_progress"') && !html.includes(`data-testid="studio-tiktok-desk-start-${T1}"`), 'the thread now shows the request in progress, without Start');
    expect(html.includes('We will call you at 5 pm\n\nسنتصل بك الساعة 5 مساءً</textarea>'), 'the reply box drawn in the thread shows the note, ready to send');
  });

  await check('Done on a request already done, and Not possible on one already declined: the same truthful answer', async () => {
    for (const [shown, step, serverState] of [['in_progress', 'done', 'done'], ['open', 'declined', 'declined'], ['in_progress', 'declined', 'declined']]) {
      await saveStaleStep(shown, step, serverState, 'Here is your guide link', 'هذا رابط الدليل', request => ({ request, message: null }));
      expect(!notes.some(note => note.message === savedText()), `${shown} -> ${step}: the staff were told the customer got the note`);
      expectSame(notes.map(note => note.type), ['error'], `${shown} -> ${step}: one error toast`);
      expectSame(replyDraft(T1), 'Here is your guide link\n\nهذا رابط الدليل', `${shown} -> ${step}: the note waits in the reply box`);
    }
  });

  await check('A reply box that already holds the team member\'s own words is left as it was; the toast still says the note was not sent', async () => {
    reset([[T1, 'T-000101', 'open']]);
    run(`studioStaffReplySet('${T1}', 'One more thing: our office opens at 9.')`);
    run(`studioTikTokDeskEdit('${T1}', 'in_progress')`);
    type(`studio-tiktok-note-en-${T1}`, 'We are on it');
    type(`studio-tiktok-note-ar-${T1}`, 'نعمل عليه');
    run(`studioTikTokDeskSend('${T1}', 'in_progress')`);
    answer('POST', stepUrl(T1), { request: tiktokTicket(T1, 'T-000101', 'in_progress'), message: null });
    await settle();
    expectSame(replyDraft(T1), 'One more thing: our office opens at 9.', 'the draft is untouched');
    expectSame(notes.map(note => note.type), ['error'], 'one error toast');
    expect(/not sent/i.test(notes[0].message) && !/reply box/i.test(notes[0].message), `the toast does not promise a reply box it did not fill: ${notes[0].message}`);
  });

  await check('In Arabic the toast is Arabic', async () => {
    state.language = 'ar';
    try {
      await saveStaleStep('open', 'in_progress', 'in_progress', 'We are on it', 'نعمل عليه', request => ({ request, message: null }));
    } finally { state.language = 'en'; }
    expectSame(notes.map(note => note.type), ['error'], 'one error toast');
    expect(/[\u0600-\u06FF]/.test(notes[0].message) && !/[A-Za-z]/.test(notes[0].message), `Arabic only: ${notes[0].message}`);
  });

  await check('Unchanged: a step the server takes (its note comes back as the message) says saved, closes the form, leaves the reply box empty and reads the thread again', async () => {
    await saveStaleStep('open', 'in_progress', 'in_progress', 'We are on it', 'نعمل عليه', request => ({ request, message: teamMessage(T1, 'We are on it\n\nنعمل عليه') }));
    expectSame(notes, [{ title: 'TikTok help', message: savedText(), type: 'success' }], 'the saved toast');
    expectSame(replyDraft(T1), '', 'nothing put in the reply box');
    expectSame(String(run('_studioTikTokDesk.editing')), '', 'the form is closed');
    expect(calls.some(call => call.method === 'GET' && call.path === threadUrl(T1)), 'the thread is read again');
  });

  await check('Unchanged: the same step sent again (the operationId replayed: the server answers the first note) and a bare message object still count as saved', async () => {
    for (const message of [teamMessage(T1, 'We are on it\n\nنعمل عليه'), {}]) {
      await saveStaleStep('open', 'in_progress', 'in_progress', 'We are on it', 'نعمل عليه', request => ({ request, message }));
      expectSame(notes.map(note => note.type + ':' + (note.message === savedText())), ['success:true'], `message ${JSON.stringify(message)}: saved`);
    }
  });

  console.log('src-studio-90#2: a save settles only on its own request\'s form');

  // T1's Start is on its way on a slow line; meanwhile the team member opens T2's thread and its
  // Not possible form and types both notes.
  function t1InFlightThenT2Form() {
    reset([[T1, 'T-000101', 'open'], [T2, 'T-000102', 'in_progress']]);
    run(`studioTikTokDeskEdit('${T1}', 'in_progress')`);
    type(`studio-tiktok-note-en-${T1}`, 'We are on it');
    type(`studio-tiktok-note-ar-${T1}`, 'نعمل عليه');
    run(`studioTikTokDeskSend('${T1}', 'in_progress')`);
    expect(lastCall('POST', stepUrl(T1)), "T1's step is on its way");
    const t2 = thread(T2);
    expect(t2.includes(`data-testid="studio-tiktok-desk-decline-${T2}"`) && !/data-testid="studio-tiktok-desk-decline-[^"]+"[^>]*disabled/.test(t2), "T2's Not possible stays usable while T1's step is on its way");
    run(`studioTikTokDeskEdit('${T2}', 'declined')`);
    type(`studio-tiktok-note-en-${T2}`, 'TikTok has not opened this for your account yet');
    type(`studio-tiktok-note-ar-${T2}`, 'لم يفتح تيك توك هذا لحسابك بعد');
    expect(thread(T2).includes(`data-testid="studio-tiktok-desk-form-${T2}"`), "T2's note form is open");
  }

  await check("T1's step saved while T2's note form is open: T2's form stays open (its typed notes with it)", async () => {
    t1InFlightThenT2Form();
    answer('POST', stepUrl(T1), { request: tiktokTicket(T1, 'T-000101', 'in_progress'), message: teamMessage(T1, 'We are on it\n\nنعمل عليه') });
    await settle();
    expectSame(String(run('_studioTikTokDesk.editing')), `${T2}|declined`, "the open form is still T2's Not possible");
    const t2 = thread(T2);
    expect(t2.includes(`data-testid="studio-tiktok-desk-form-${T2}"`) && t2.includes(`id="studio-tiktok-note-en-${T2}"`), "T2's form and its note boxes are still drawn");
    expectSame(notes.map(note => note.type + ':' + (note.message === savedText())), ['success:true'], "T1's own save is still told");
  });

  await check("T1's step refused while T2's note form is open: the refusal is not drawn under T2's form, and it is still told (an error toast)", async () => {
    t1InFlightThenT2Form();
    refuse('POST', stepUrl(T1), 409, 'TICKET_CLOSED', 'This TikTok request is already cancelled. Ask the customer for a new request.');
    await settle();
    const t2 = thread(T2);
    expect(t2.includes(`data-testid="studio-tiktok-desk-form-${T2}"`), "T2's form is still open");
    expect(!t2.includes('data-testid="studio-tiktok-desk-problem"'), `T2's form shows T1's refusal: ${(t2.match(/studio-tiktok-desk-problem">([^<]*)</) || [])[1]}`);
    expectSame(notes, [{ title: 'TikTok help', message: finishedText(), type: 'error' }], "T1's refusal is told in a toast, in the TikTok words");
  });

  await check("A lost answer for T1 (the connection dropped) while T2's form is open: the same, and T1 keeps its attempt for the retry", async () => {
    t1InFlightThenT2Form();
    const operationId = lastCall('POST', stepUrl(T1)).body.operationId;
    const call = lastCall('POST', stepUrl(T1));
    call.settled = true;
    call.reject(new TypeError('Failed to fetch'));
    await settle();
    expect(!thread(T2).includes('data-testid="studio-tiktok-desk-problem"'), "T2's form shows T1's dropped connection");
    expectSame(notes.map(note => note.type), ['error'], 'one error toast for T1');
    run(`studioTikTokDeskEdit('${T1}', 'in_progress')`);
    type(`studio-tiktok-note-en-${T1}`, 'We are on it');
    type(`studio-tiktok-note-ar-${T1}`, 'نعمل عليه');
    run(`studioTikTokDeskSend('${T1}', 'in_progress')`);
    expectSame(lastCall('POST', stepUrl(T1)).body.operationId, operationId, 'the retry reuses the operation id, so the server replays instead of repeating');
  });

  await check("Unchanged: a refusal for the form that is open (T2's own) is drawn under that form, in the TikTok words", async () => {
    reset([[T1, 'T-000101', 'open'], [T2, 'T-000102', 'in_progress']]);
    run(`studioTikTokDeskEdit('${T2}', 'declined')`);
    type(`studio-tiktok-note-en-${T2}`, 'Not possible right now');
    type(`studio-tiktok-note-ar-${T2}`, 'غير ممكن حالياً');
    run(`studioTikTokDeskSend('${T2}', 'declined')`);
    refuse('POST', stepUrl(T2), 409, 'TICKET_CLOSED', 'This TikTok request is already cancelled. Ask the customer for a new request.');
    await settle();
    const t2 = thread(T2);
    expect(t2.includes(`data-testid="studio-tiktok-desk-problem">${finishedText()}<`), `T2's own refusal is drawn under its form: ${t2.slice(t2.indexOf('studio-tiktok-desk-form'), t2.indexOf('studio-tiktok-desk-form') + 80)}`);
    expectSame(notes, [], 'no toast on top of the drawn refusal');
    expectSame(String(run('_studioTikTokDesk.problem')), finishedText(), 'the refusal is still the desk\'s problem text');
    // ...and only under T2's form: T1's thread opened next has no such line.
    run(`studioTikTokDeskEdit('${T1}', 'in_progress')`);
    expect(!thread(T1).includes('data-testid="studio-tiktok-desk-problem"'), "T1's form starts clean");
  });

  await check("A problem belongs to its own request's form: a send for T1 made without its form (scripted) neither draws T1's problem under T2's open form nor wipes T2's own refusal", async () => {
    reset([[T1, 'T-000101', 'open'], [T2, 'T-000102', 'in_progress']]);
    run(`studioTikTokDeskEdit('${T2}', 'declined')`);
    type(`studio-tiktok-note-en-${T2}`, 'Not possible right now');
    type(`studio-tiktok-note-ar-${T2}`, 'غير ممكن حالياً');
    run(`studioTikTokDeskSend('${T2}', 'declined')`);
    refuse('POST', stepUrl(T2), 409, 'TICKET_CLOSED', 'This TikTok request is already cancelled. Ask the customer for a new request.');
    await settle();
    const problemLine = html => (html.match(/data-testid="studio-tiktok-desk-problem">([^<]*)</) || [])[1] || '';
    expectSame(problemLine(thread(T2)), finishedText(), "T2's refusal is drawn under its form");
    run(`studioTikTokDeskSend('${T1}', 'in_progress', { en: 'We are on it', ar: '' })`);  // refused on the spot: no Arabic
    expectSame(problemLine(thread(T2)), finishedText(), "T2's form shows T1's note problem instead of its own refusal");
    const noteProblem = String(run('studioTikTokText(STUDIO_TIKTOK_TEXTS.deskNoteProblem)'));
    expectSame(notes, [{ title: 'TikTok help', message: noteProblem, type: 'error' }], "T1's note problem is told in a toast");
    run(`studioTikTokDeskSend('${T1}', 'in_progress', { en: 'We are on it', ar: 'نعمل عليه' })`);
    expect(lastCall('POST', stepUrl(T1)), "T1's step is on its way");
    expectSame(problemLine(thread(T2)), finishedText(), "T1's send wiped T2's refusal");
  });

  await check('Unchanged: a note missing its Arabic side is refused under its own form, nothing is sent', async () => {
    reset([[T1, 'T-000101', 'open'], [T2, 'T-000102', 'in_progress']]);
    run(`studioTikTokDeskEdit('${T2}', 'done')`);
    type(`studio-tiktok-note-en-${T2}`, 'All done');
    type(`studio-tiktok-note-ar-${T2}`, '   ');
    run(`studioTikTokDeskSend('${T2}', 'done')`);
    expect(!lastCall('POST', stepUrl(T2)), 'nothing was sent');
    expect(thread(T2).includes('data-testid="studio-tiktok-desk-problem"'), 'the problem is drawn under the form');
    expect(!thread(T1).includes('data-testid="studio-tiktok-desk-problem"'), "and not in T1's thread");
  });

  const failedCount = results.filter(ok => !ok).length;
  console.log(`\n${results.length - failedCount}/${results.length} checks passed`);
  process.exit(failedCount ? 1 : 0);
})().catch(error => {
  console.error(error);
  process.exit(1);
});
