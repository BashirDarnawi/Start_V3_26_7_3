#!/usr/bin/env node
// Bug group s10-studio-help-paging (Albayan Studio help desk, src/systems/ads_studio/15n-studio-help.js):
//  1. "Show older tickets" (customer) and "Show more" (staff queue): the automatic re-read of a list's first
//     page, once it is 30 s old, threw away every older page the reader had opened (and on the staff side the
//     older ticket's open thread with its reply box). The re-read of a list holding more than one page now
//     asks for as many rows as it holds (limit, at most 50) and shows that answer with its cursor, so the
//     pages stay, and a ticket another person or device moved into or out of the list shows so: in its
//     place or behind "Show more", never hidden (review round 2, probes P1-P4). The Help screen's TikTok
//     requests (15r) had the same re-read and get the same fix.
//  2. Inbox "Show older": the same with the feed's 60 s re-read. Its route takes no limit, so the re-read
//     keeps the older items below a fresh page that ends on an item it holds, and starts over otherwise.
//  3. studioStopRequestedAt (the classic request card's stop marker) walked and sorted every visible request
//     once per card; it now answers from what this device got only (the card reads its own row's marker).
//  4. "Ask about this" / "I did it, tell the team" on a Pages card titled the ticket "About my page: My page"
//     while the help desk's own page list was not read (always for an Instagram row).
// The list routes are played by small fake servers with the real rules (studio_support.list_tickets_page:
// the order, the keyset cursor, limit 1-50, the first page's counts; studio_activity.load_feed: 20 a page,
// no limit), so each check can ask the server what the full list is and compare it with what the screen
// shows and what "Show more" reaches from there: nothing missing, nothing stale, each row once.
// Loads the authoritative src/ files (main manifest, then the lazy bundles in manifest order), never the
// generated bundles. Exits with code 1 when a check fails.
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const loadBrowserSource = require('../helpers/load-browser-source.js');

const ROOT = path.resolve(__dirname, '../..');
const MANIFEST = JSON.parse(fs.readFileSync(path.join(ROOT, 'src', 'manifest.json'), 'utf8'));
const START = Date.parse('2026-11-29T10:00:00Z');

let failures = 0;
function check(name, ok, detail = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}`);
  if (!ok) {
    failures += 1;
    if (detail) console.log(`     ${String(detail).slice(0, 700)}`);
  }
}

// Lets the promise chains started inside the sandbox settle (it shares this microtask queue).
const settle = async (rounds = 10) => { for (let i = 0; i < rounds; i += 1) await new Promise(resolve => setImmediate(resolve)); };

// The studio bundles on top of the startup files: a signed-in user, server mode, a clock the test moves and
// a scripted apiJson (a URL answers from its own queue first, then from a fake server whose prefix it
// starts with; anything else is refused). Every call is recorded.
function studioFixture({ user, me = null, bundles = ['studio.js'] }) {
  const fixture = loadBrowserSource();
  const { sandbox, state, run } = fixture;
  for (const bundle of bundles) {
    for (const file of MANIFEST.lazy[bundle]) {
      vm.runInContext(fs.readFileSync(path.join(ROOT, 'src', file), 'utf8'), sandbox, { filename: `src/${file}` });
    }
  }
  // The browser's textContent -> innerHTML escaping (the fake document has no innerHTML).
  run('Security').escapeHtml = value => (value === null || value === undefined ? '' : String(value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;'));
  state.currentUser = user;
  state.users = [user];
  state.language = 'en';
  state.currentView = 'ads-studio';
  sandbox.isServerModeEnabled = () => true;
  sandbox.__now = START;
  run('Date.now = function () { return globalThis.__now; };');
  if (me) run(`_studioMe.forUser = ${JSON.stringify(user.id)}; _studioMe.value = studioCleanMe(${JSON.stringify(me)});`);
  const calls = [];
  const queues = Object.create(null);
  const servers = [];
  sandbox.apiJson = async (url, options = {}) => {
    calls.push(`${String(options.method || 'GET')} ${url}`);
    const queue = queues[url];
    if (queue && queue.length) return JSON.parse(JSON.stringify(queue.shift()));
    const server = servers.find(item => url.startsWith(item.prefix));
    if (server) return JSON.parse(JSON.stringify(server.answer(url)));
    throw Object.assign(new Error(`Unexpected call ${url}`), { status: 500 });
  };
  const reply = (url, value) => { (queues[url] = queues[url] || []).push(value); };
  const serve = (prefix, answer) => { servers.push({ prefix, answer }); };
  // The app's render() draws the screen under test again (studioHelpRedraw -> studioV2Rerender -> render).
  let screen = () => '';
  let html = '';
  sandbox.render = () => { html = String(screen()); };
  const show = fn => { screen = fn; sandbox.render(); return html; };
  const json = code => JSON.parse(String(run(`JSON.stringify(${code})`)));
  return { ...fixture, calls, reply, serve, show, html: () => html, json, later: ms => { sandbox.__now += ms; } };
}

const hex = n => n.toString(16).padStart(40, '0');
const ticketId = n => `tkt_${hex(n)}`;
const at = ms => new Date(ms).toISOString();
const range = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => from + i);
const rowIds = html => Array.from(String(html).matchAll(/data-testid="studio-ticket-(tkt_[0-9a-f]{40})"/g), m => m[1]);
const numbersOf = ids => ids.map(id => parseInt(id.slice(4), 16));
const shownRows = html => numbersOf(rowIds(html));
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const listReads = (f, prefix) => f.calls.filter(call => call.startsWith(`GET ${prefix}`) && !call.includes('cursor='));

// A fake of the ticket list routes (studio_support.list_tickets_page and ticket_tab_counts). Ticket n was
// created n * 10 minutes before START (n < 1000) or n - 1000 minutes after it (the "new" ones, 1001...);
// rows marked urgent are pinned on top of the team's lists while unresolved. Order: pinned first, then
// newest first (created_at, id); the cursor is the last row's "rank:createdAt:id" and the next page is
// every row after it in that order; limit 1-50 (else 400); the first page (no cursor) carries the counts.
function helpDesk({ staff = false, tiktok = false } = {}) {
  const db = new Map();
  const created = n => (n >= 1000 ? START + (n - 1000) * 60000 : START - n * 600000);
  const key = n => [staff && db.get(n).urgent && db.get(n).status !== 'resolved' ? 1 : 0, created(n), ticketId(n)];
  const first = (a, b) => (a[0] !== b[0] ? a[0] > b[0] : a[1] !== b[1] ? a[1] > b[1] : a[2] > b[2]);  // a comes before b
  const fits = (status, row) => (!status || (status === 'active' ? row.status !== 'resolved' : row.status === status));
  const order = (status = '') => [...db.keys()].filter(n => fits(status, db.get(n))).sort((a, b) => (first(key(a), key(b)) ? -1 : 1));
  const view = n => {
    const row = db.get(n);
    const out = {
      id: ticketId(n), number: `T-${String(n).padStart(6, '0')}`, subject: `Ticket ${n}`, category: tiktok ? 'tiktok' : 'ad', status: row.status,
      audience: 'staff', priority: row.urgent ? 'urgent' : 'normal', kind: tiktok ? 'tiktok_request' : (row.urgent ? 'stop_request' : 'question'),
      createdAt: at(created(n)), updatedAt: at(created(n)), lastMessageAt: at(created(n)), dueAt: null,
      resolvedAt: row.status === 'resolved' ? at(created(n)) : null, reopenUntil: null
    };
    if (staff) out.ownerId = 'cust-77';
    if (tiktok) out.tiktok = { handle: `shop${n}`, wants: ['advice'], state: row.status === 'resolved' ? 'done' : 'open' };
    return out;
  };
  const counts = () => {
    const rows = [...db.values()];
    const by = status => rows.filter(row => row.status === status).length;
    const active = rows.filter(row => row.status !== 'resolved').length;
    return staff ? { active, open: by('open'), answered: by('answered'), waiting_customer: by('waiting_customer') } : { active, resolved: by('resolved') };
  };
  const limits = [];
  function answer(url) {
    const query = new URL(url, 'https://albayan.test').searchParams;
    const limit = query.has('limit') ? Number(query.get('limit')) : 20;
    limits.push(query.has('limit') ? limit : null);
    if (!Number.isInteger(limit) || limit < 1 || limit > 50) throw Object.assign(new Error('limit must be a whole number from 1 to 50'), { status: 400 });
    let rows = order(tiktok ? '' : String(query.get('status') || ''));
    const cursor = query.get('cursor');
    if (cursor) {
      const parts = cursor.split(':');
      const after = [Number(parts[0]), Number(parts[1]), parts.slice(2).join(':')];
      rows = rows.filter(n => first(after, key(n)));
    }
    const page = rows.slice(0, limit);
    const last = rows.length > limit ? page[page.length - 1] : null;
    const nextCursor = last ? key(last).join(':') : null;
    if (tiktok) return { requests: page.map(view), nextCursor, openCount: 0, maxOpen: 3, service: { open: true, maxOpen: 3 } };
    const out = { tickets: page.map(view), nextCursor };
    if (!cursor) out.counts = counts();
    return out;
  }
  const put = (numbers, status, extra = {}) => { for (const n of numbers) db.set(n, { status, ...extra }); };
  return { db, put, order, answer, view, limits };
}

// A fake of GET /api/studio/activity (studio_activity.load_feed): newest first, 20 a page, "ms:id" cursor,
// no limit. Item n is n minutes before START (n < 1000) or n - 1000 seconds after it.
function activityFeed() {
  const items = new Set();
  const ms = n => (n >= 1000 ? START + (n - 1000) * 1000 : START - n * 60000);
  const order = () => [...items].sort((a, b) => ms(b) - ms(a));
  const queries = [];
  function answer(url) {
    const query = new URL(url, 'https://albayan.test').searchParams;
    queries.push(url);
    let rows = order();
    const cursor = query.get('cursor');
    if (cursor) rows = rows.filter(n => ms(n) < Number(cursor.split(':')[0]));
    const page = rows.slice(0, 20);
    const last = rows.length > 20 ? page[page.length - 1] : null;
    return {
      items: page.map(n => ({ id: `act_${n}`, kind: 'request_approved', title: { en: `Item ${n}`, ar: `عنصر ${n}` }, body: { en: 'Approved.', ar: 'تمت الموافقة.' }, relatedType: 'campaign', relatedId: 'r_1', createdAt: at(ms(n)), unread: false })),
      unreadCount: 0, nextCursor: last ? `${ms(last)}:act_${last}` : null, seenAt: at(START)
    };
  }
  return { items, order, answer, queries };
}

const CUSTOMER = { user: { id: 'cust1', role: 'Employee', permissions: {} }, me: { ui: 'classic', services: { help: true, stopRequest: true } } };
const REVIEWER = { user: { id: 'rev1', role: 'Employee', permissions: { adCampaignRequests: ['view', 'review'] } } };

// The customer's list screen and the staff queue as test handles: draw it, tap its "Show more", read
// its slot, and page it to its end (what "Show more" reaches from where the list stands).
function customerList(f, filter) {
  const handle = {
    draw: () => f.show(() => f.run(`renderStudioHelpList({ view: 'list', id: '', filter: '${filter}' })`)),
    more: async () => { f.run(`studioHelpMore('${filter}')`); await settle(); },
    cursor: () => f.json(`_studioHelp.lists.${filter}.nextCursor`),
    moreShown: html => String(html).includes('data-testid="studio-help-more"'),
    chip: html => (String(html).match(new RegExp(`data-testid="studio-help-count-${filter}">(\\d+)<`)) || [])[1]
  };
  handle.toEnd = async () => { for (let i = 0; i < 12 && handle.cursor(); i += 1) await handle.more(); return shownRows(handle.draw()); };
  return handle;
}

function staffList(f) {
  const handle = {
    draw: () => f.show(() => f.run('renderStudioStaffTicketsClassic()')),
    more: async () => { f.run('studioStaffMore()'); await settle(); },
    cursor: () => f.json('_studioStaff.list.nextCursor'),
    moreShown: html => String(html).includes('data-testid="studio-staff-more"'),
    chip: (html, key) => (String(html).match(new RegExp(`data-testid="studio-staff-count-${key}">(\\d+)<`)) || [])[1]
  };
  handle.toEnd = async () => { for (let i = 0; i < 12 && handle.cursor(); i += 1) await handle.more(); return shownRows(handle.draw()); };
  return handle;
}

// A customer whose Resolved list holds `resolved` (and Open `open`), read to `pages` pages.
async function customerAt(resolved, open = [], pages = 2) {
  const f = studioFixture(CUSTOMER);
  const desk = helpDesk();
  desk.put(resolved, 'resolved');
  desk.put(open, 'open');
  f.serve('/api/studio/tickets?', url => desk.answer(url));
  const list = customerList(f, 'resolved');
  list.draw();
  await settle();
  for (let page = 1; page < pages; page += 1) await list.more();
  return { f, desk, list };
}

async function staffAt(filter, setup, pages = 2) {
  const f = studioFixture(REVIEWER);
  const desk = helpDesk({ staff: true });
  setup(desk);
  f.serve('/api/studio/staff/tickets?', url => desk.answer(url));
  const list = staffList(f);
  list.draw();
  await settle();
  if (filter !== 'active') {
    f.run(`studioStaffFilter('${filter}')`);
    await settle();
  }
  for (let page = 1; page < pages; page += 1) await list.more();
  return { f, desk, list };
}

// ------------------------------------------------------------------ 1. the ticket lists

async function customerShowOlder() {
  const { f, desk, list } = await customerAt(range(1, 25), [], 1);
  const first = list.draw();
  // The reader reads for 35 s, then taps "Show older tickets"; the redraw that read asks for finds page 1 stale.
  f.later(35000);
  await list.more();
  const after = list.draw();
  const reads = f.calls.filter(call => call.startsWith('GET /api/studio/tickets'));
  check('customer: the first page shows 20 resolved tickets with "Show older tickets"',
    shownRows(first).length === 20 && list.moreShown(first), `rows ${shownRows(first).length}`);
  check('customer: "Show older tickets" tapped 35 s after the list loaded keeps the 5 older tickets through the re-read of page 1',
    same(shownRows(after), range(1, 25)) && !list.moreShown(after) && reads.length === 3,
    `rows ${JSON.stringify(shownRows(after))}; reads ${JSON.stringify(reads)}`);
  check('customer: that re-read asks for the 25 rows the list holds (limit=25), not the 20-row first page',
    reads[2] === 'GET /api/studio/tickets?status=resolved&limit=25', JSON.stringify(reads));
  check('customer: the re-read brings the tab counts (page 1 sets them)',
    list.chip(after) === '25' && f.json('_studioHelp.lists.resolved.counts').resolved === 25, JSON.stringify(f.json('_studioHelp.lists.resolved.counts')));

  // Two newer tickets are resolved and ticket 10 is reopened (on another device): the next re-read shows the
  // server's first 25 rows; the 2 rows they push out stay behind "Show older tickets".
  desk.put([1001, 1002], 'resolved');
  desk.put([10], 'open');
  f.later(31000);
  list.draw();
  await settle();
  const moved = list.draw();
  const all = await list.toEnd();
  check('customer: a re-read after tickets joined and left shows the server\'s first 25 rows in order; "Show older tickets" reaches the rest',
    same(shownRows(moved), desk.order('resolved').slice(0, 25)) && list.moreShown(moved) && same(all, desk.order('resolved')),
    `shown ${JSON.stringify(shownRows(moved))}; reached ${JSON.stringify(all)}; server ${JSON.stringify(desk.order('resolved'))}`);

  // Most tickets reopened: the answer is the whole list, and it replaces the rows.
  desk.put(range(3, 25), 'open');
  f.later(31000);
  list.draw();
  await settle();
  const short = list.draw();
  check('customer: a re-read whose answer is the whole list shows just that list (no "Show older tickets")',
    same(shownRows(short), desk.order('resolved')) && !list.moreShown(short), JSON.stringify(shownRows(short)));
}

// A list that holds only its first page re-reads it as before (no limit in the address).
async function customerOnePage() {
  const { f, desk, list } = await customerAt(range(1, 15), [], 1);
  desk.put([1001], 'resolved');
  f.later(31000);
  list.draw();
  await settle();
  const after = list.draw();
  const reads = f.calls.filter(call => call.startsWith('GET /api/studio/tickets'));
  check('customer: a list holding only its first page re-reads that page as before (no limit asked) and shows the new ticket first',
    same(reads, ['GET /api/studio/tickets?status=resolved', 'GET /api/studio/tickets?status=resolved']) && same(shownRows(after), [1001].concat(range(1, 15))),
    `reads ${JSON.stringify(reads)}; rows ${JSON.stringify(shownRows(after))}`);
}

// Reviewer probe P2: the customer read Resolved to its end (25); the team resolves the customer's oldest
// open ticket (99: created before them all, so it joins at the list's end).
async function customerOldestResolvedByTeam() {
  const { f, desk, list } = await customerAt(range(1, 25), [99]);
  desk.put([99], 'resolved');
  for (let i = 0; i < 4; i += 1) {
    f.later(31000);
    list.draw();
    await settle();
  }
  const after = list.draw();
  const all = await list.toEnd();
  check('customer (P2): after the team resolves the oldest open ticket, the re-reads keep the 25 rows and bring back "Show older tickets"; the count says 26',
    same(shownRows(after), range(1, 25)) && list.moreShown(after) && list.chip(after) === '26',
    `rows ${JSON.stringify(shownRows(after))}; Show older ${list.moreShown(after)}; chip ${list.chip(after)}`);
  check('customer (P2): "Show older tickets" then reaches it (ticket 99), after the others',
    same(all, range(1, 25).concat([99])), JSON.stringify(all));
}

// The customer resolves an older open ticket themselves: the Resolved list it joins is read again (its
// next draw) with the rows it holds, and the ticket is reachable.
async function customerResolvesOlderTicket() {
  const { f, desk, list } = await customerAt(range(1, 25), [500]);
  const open = customerList(f, 'active');
  open.draw();
  await settle();
  f.reply(`/api/studio/tickets/${ticketId(500)}/resolve`, { ticket: Object.assign(desk.view(500), { status: 'resolved' }) });
  await f.run(`studioHelpStatus('${ticketId(500)}', 'resolve')`);
  desk.put([500], 'resolved');
  await settle();
  f.later(3000);
  list.draw();
  await settle();
  const after = list.draw();
  const all = await list.toEnd();
  check('customer: after resolving an older ticket, the Resolved list it joined keeps its 25 rows on the next draw and the ticket is reached through "Show older tickets"',
    same(shownRows(after), range(1, 25)) && list.moreShown(after) && same(all, range(1, 25).concat([500])),
    `rows ${JSON.stringify(shownRows(after))}; reached ${JSON.stringify(all)}`);
}

async function staffOpenThread() {
  const { f, desk, list } = await staffAt('active', d => d.put(range(1, 23), 'open'), 1);
  list.draw();
  // "Show more" 5 s after the first page: the older 3 tickets.
  f.later(5000);
  await list.more();
  // The reviewer opens an older ticket and starts typing an answer.
  const older = ticketId(22);
  f.reply(`/api/studio/staff/tickets/${older}`, { ticket: desk.view(22), messages: [{ id: 'tkm_' + 'a'.repeat(40), from: 'customer', text: 'Where is my ad?', createdAt: at(START - 300000) }] });
  f.run(`studioStaffOpen('${older}')`);
  await settle();
  f.run(`studioStaffReplySet('${older}', 'Looking at it now')`);
  const open = list.draw();
  // 31 s after the first page loaded, any redraw (live sync, the desk pulse, a click) finds page 1 stale.
  f.later(26000);
  list.draw();
  await settle();
  const later = list.draw();
  check('staff: the older ticket opened from "Show more" is drawn with its thread and reply box',
    open.includes(`data-testid="studio-staff-thread" data-ticket="${older}"`) && open.includes('Looking at it now'), 'thread not drawn before the re-read');
  check('staff: 31 s later the re-read of page 1 keeps the older tickets, the open thread and the typed answer',
    same(shownRows(later), range(1, 23)) && later.includes(`data-testid="studio-staff-thread" data-ticket="${older}"`) && later.includes('Looking at it now'),
    `rows ${JSON.stringify(shownRows(later))}; thread ${later.includes(`data-ticket="${older}"`)}; calls ${JSON.stringify(f.calls)}`);
  // Refresh (a forced read) still starts the list over from its first page.
  f.run('studioStaffRetry()');
  await settle();
  const fresh = list.draw();
  check('staff: Refresh still reads the queue afresh from its first page (20 rows, "Show more" back, no limit asked)',
    same(shownRows(fresh), range(1, 20)) && list.moreShown(fresh) && f.calls[f.calls.length - 1] === 'GET /api/studio/staff/tickets?status=active',
    `rows ${shownRows(fresh).length}; last call ${f.calls[f.calls.length - 1]}`);
}

// Reviewer probe P1: "Waiting for the team" read to its end (40 rows); a customer replies on older ticket
// 30 (answered -> open), so it joins the list in the middle. Five re-reads over 2.5 minutes.
async function staffMiddleJoin() {
  const { f, desk, list } = await staffAt('open', d => { d.put(range(1, 41), 'open'); d.put([30], 'answered'); });
  const before = shownRows(list.draw());
  desk.put([30], 'open');
  for (let i = 0; i < 5; i += 1) {
    f.later(31000);
    list.draw();
    await settle();
  }
  const after = list.draw();
  const all = await list.toEnd();
  check('staff (P1): a ticket a customer\'s reply moves into "Waiting for the team" shows in its place at the next re-read; the list keeps its 40 rows, "Show more" reaches the one pushed out; the count says 41',
    before.length === 40 && same(shownRows(after), range(1, 40)) && list.moreShown(after) && list.chip(after, 'open') === '41' && same(all, range(1, 41)),
    `before ${before.length}; after ${JSON.stringify(shownRows(after))}; Show more ${list.moreShown(after)}; chip ${list.chip(after, 'open')}; reached ${JSON.stringify(all)}`);
}

// Reviewer probe P3: another reviewer resolves ticket 25 on page 2 of Active.
async function staffOtherDeviceResolves() {
  const { f, desk, list } = await staffAt('active', d => d.put(range(1, 40), 'open'));
  desk.put([25], 'resolved');
  for (let i = 0; i < 3; i += 1) {
    f.later(31000);
    list.draw();
    await settle();
  }
  const after = list.draw();
  check('staff (P3): a ticket another reviewer resolved on page 2 leaves Active at the next re-read (39 rows, the count says 39, no "Show more")',
    same(shownRows(after), range(1, 24).concat(range(26, 40))) && list.chip(after, 'active') === '39' && !list.moreShown(after),
    `rows ${JSON.stringify(shownRows(after))}; chip ${list.chip(after, 'active')}`);
}

// Reviewer probe P4: 22 urgent rows pinned on top (more than a page), the queue read to 40 rows; then 3 new
// plain tickets arrive, under the pins.
async function staffManyPins() {
  const { f, desk, list } = await staffAt('active', d => { d.put(range(201, 222), 'open', { urgent: true }); d.put(range(1, 30), 'open'); });
  const before = shownRows(list.draw());
  desk.put([1001, 1002, 1003], 'open');
  f.later(31000);
  list.draw();
  await settle();
  const after = list.draw();
  const all = await list.toEnd();
  check('staff (P4): with 22 pinned urgent rows, 3 new plain tickets show right under the pins at the next re-read, and "Show more" reaches every older row',
    same(before, range(201, 222).concat(range(1, 18))) && same(shownRows(after), range(201, 222).concat([1003, 1002, 1001], range(1, 15)))
      && same(all, desk.order('active')),
    `after ${JSON.stringify(shownRows(after))}; reached ${JSON.stringify(all)}`);
}

// 25 new tickets while the reviewer was away (the fresh rows fill more than the first page).
async function staffManyNewTickets() {
  const { f, desk, list } = await staffAt('active', d => d.put(range(1, 40), 'open'));
  desk.put(range(1001, 1025), 'open');
  f.later(2 * 3600 * 1000);
  list.draw();
  await settle();
  const after = list.draw();
  const all = await list.toEnd();
  check('staff: 25 new tickets later the re-read shows the server\'s first 40 rows (the new ones first) and "Show more" reaches every row once',
    same(shownRows(after), desk.order('active').slice(0, 40)) && list.moreShown(after) && same(all, desk.order('active')),
    `after ${JSON.stringify(shownRows(after))}; reached ${JSON.stringify(all)}`);
}

// Past 50 rows (the routes' limit): the re-read brings the first 50 back with their cursor.
async function staffPastFifty() {
  const { f, desk, list } = await staffAt('active', d => d.put(range(1, 70), 'open'), 3);
  const before = shownRows(list.draw());
  f.later(31000);
  list.draw();
  await settle();
  const after = list.draw();
  const all = await list.toEnd();
  check('staff: a queue read to 60 rows asks for 50 at the re-read (the routes\' limit) and shows them with "Show more", which reaches the other 20',
    before.length === 60 && same(shownRows(after), range(1, 50)) && list.moreShown(after) && desk.limits.includes(50) && Math.max(...desk.limits.filter(Boolean)) === 50
      && same(all, range(1, 70)),
    `before ${before.length}; after ${shownRows(after).length}; limits ${JSON.stringify(desk.limits)}; reached ${all.length}`);
}

// A reviewer answers an older ticket in "Waiting for the team": it shows "Answered" until the list is read
// again, and that re-read drops it (it left that list) and keeps the rest.
async function staffAnswersOlderTicket() {
  const { f, desk, list } = await staffAt('open', d => d.put(range(1, 25), 'open'));
  const older = ticketId(23);
  f.run(`studioStaffReplySet('${older}', 'Done, it runs again.')`);
  f.reply(`/api/studio/staff/tickets/${older}/messages`, { ticket: Object.assign(desk.view(23), { status: 'answered' }), message: { id: 'tkm_' + 'b'.repeat(40), from: 'team', text: 'Done, it runs again.', createdAt: at(START) } });
  await f.run(`studioStaffReplySend('${older}')`);
  desk.put([23], 'answered');
  await settle();
  const now = list.draw();
  f.later(31000);
  list.draw();
  await settle();
  const later = list.draw();
  check('staff: an older ticket answered from "Waiting for the team" stays until the re-read, which drops it and keeps the rest',
    rowIds(now).includes(older) && same(shownRows(later), range(1, 22).concat([24, 25])) && !list.moreShown(later),
    `before ${rowIds(now).includes(older)}; after ${JSON.stringify(shownRows(later))}`);
}

// ------------------------------------------------------------------ 2. the Inbox

async function inboxFeed() {
  const f = studioFixture(CUSTOMER);
  const feed = activityFeed();
  range(1, 24).forEach(n => feed.items.add(n));
  f.serve('/api/studio/activity', url => feed.answer(url));
  const shown = html => Array.from(String(html).matchAll(/data-testid="studio-inbox-item-act_(\d+)"/g), m => Number(m[1]));
  const draw = () => f.show(() => f.run('renderStudioInboxBody()'));
  const moreShown = html => String(html).includes('data-testid="studio-inbox-more"');
  const toEnd = async () => { for (let i = 0; i < 12 && f.json('_studioInbox.nextCursor'); i += 1) { f.run('studioInboxMore()'); await settle(); } return shown(draw()); };

  draw();  // opening the Inbox reads the feed afresh
  await settle();
  const first = shown(draw());
  // About a minute of reading, then "Show older": the redraw that read asks for finds the feed 65 s old.
  f.later(65000);
  f.run('studioInboxMore()');
  await settle();
  const afterMore = shown(f.html());
  check('inbox: the first page shows 20 items', first.length === 20, `items ${first.length}`);
  check('inbox: "Show older" tapped 65 s after opening keeps the 4 older items through the re-read of the first page',
    same(afterMore, range(1, 24)) && !moreShown(f.html()) && feed.queries.length === 3 && !feed.queries.some(url => url.includes('limit=')),
    `items ${JSON.stringify(afterMore)}; queries ${JSON.stringify(feed.queries)}`);

  // Three new items arrive: the fresh page ends on an item the Inbox holds, so the older ones stay under it.
  [1001, 1002, 1003].forEach(n => feed.items.add(n));
  f.later(65000);
  draw();
  await settle();
  const withNew = shown(draw());
  check('inbox: a re-read after 3 new items shows them first and keeps every older item once (the feed holds 27)',
    same(withNew, feed.order()) && !moreShown(f.html()), JSON.stringify(withNew));

  // 25 new items while the customer was away: the fresh page holds none of the old ones, so the feed starts
  // over from that page, and "Show older" reaches everything.
  range(1101, 1125).forEach(n => feed.items.add(n));
  f.later(65000);
  draw();
  await settle();
  const away = shown(draw());
  const all = await toEnd();
  check('inbox: a re-read whose page shares no item starts the feed over from that page, and "Show older" reaches every item once',
    same(away, feed.order().slice(0, 20)) && same(all, feed.order()), `away ${JSON.stringify(away)}; reached ${all.length} of ${feed.order().length}`);

  // The pulse (15r) asks with force when the unread count moves: that read still starts the feed over.
  f.run('studioInboxWant(true)');
  await settle();
  check('inbox: a forced read (the unread pulse) still resets the feed to its first page',
    same(shown(draw()), feed.order().slice(0, 20)) && moreShown(f.html()), `items ${shown(f.html()).length}`);
}

// ------------------------------------------------------------------ the Help screen's TikTok requests (15r)

async function tiktokRequests() {
  const f = studioFixture({ ...CUSTOMER, me: { ui: 'classic', services: { help: true, stopRequest: true, tiktok: true } } });
  const desk = helpDesk({ tiktok: true });
  desk.put(range(1, 22), 'resolved');
  f.serve('/api/studio/tiktok/requests', url => desk.answer(url));
  const shown = html => numbersOf(Array.from(String(html).matchAll(/data-testid="studio-tiktok-item-(tkt_[0-9a-f]{40})"/g), m => m[1]));
  const draw = () => f.show(() => f.run('renderStudioTikTokSection()'));
  const moreShown = html => String(html).includes('data-testid="studio-tiktok-more"');
  draw();
  await settle();
  const first = shown(draw());
  f.later(35000);
  f.run('studioTikTokMore()');
  await settle();
  const after = shown(draw());
  const reads = f.calls.filter(call => call.startsWith('GET /api/studio/tiktok/requests'));
  check('tiktok: "Show older" in the Help screen\'s TikTok section, 35 s after the list loaded, keeps the older requests through the re-read',
    first.length === 20 && same(after, range(1, 22)) && reads.length === 3 && reads[2] === 'GET /api/studio/tiktok/requests?limit=22',
    `first ${first.length}; after ${JSON.stringify(after)}; reads ${JSON.stringify(reads)}`);
  desk.put([1001, 1002, 1003], 'open');
  f.later(35000);
  draw();
  await settle();
  const moved = shown(draw());
  f.run('studioTikTokMore()');
  await settle();
  const all = shown(draw());
  check('tiktok: a re-read after 3 new requests shows the server\'s first 22 and "Show older" reaches the 3 pushed out',
    same(moved, desk.order().slice(0, 22)) && same(all, desk.order()) && !moreShown(f.html()),
    `moved ${JSON.stringify(moved)}; all ${JSON.stringify(all)}`);
}

// ------------------------------------------------------------------ 3. the stop marker

async function stopMarker() {
  const f = studioFixture({ user: { id: 'cust1', role: 'Employee', permissions: { adCampaignRequests: ['viewOwn', 'add', 'editOwn', 'submitOwn', 'stopOwn'] } }, me: CUSTOMER.me });
  f.state.adCampaignRequests = range(1, 50).map(n => ({ id: `r_${n}`, createdBy: 'cust1', status: 'Approved', name: `Ad ${n}`, _created: n, _lastModified: n }));
  f.run('globalThis.__walks = 0; const __walkAll = getVisibleAdsStudioCampaigns; getVisibleAdsStudioCampaigns = function () { globalThis.__walks += 1; return __walkAll.apply(this, arguments); };');
  const marks = range(1, 50).map(n => f.run(`studioStopRequestedAt('r_${n}')`));
  const walks = f.run('globalThis.__walks');
  check('stop marker: asking for 50 cards\' stop markers walks the visible requests no time at all (was once per card)',
    walks === 0 && marks.every(mark => mark === ''), `list walks ${walks}`);
  f.run(`_studioStop.requested.set('r_7', { stopRequestedAt: ${JSON.stringify(at(START - 60000))} })`);
  check('stop marker: the answer this device got is still returned',
    f.run("studioStopRequestedAt('r_7')") === at(START - 60000) && f.run("studioStopRequestedAt('r_8')") === '', 'cached answer lost');
}

// ------------------------------------------------------------------ 4. "Ask about this" on a page card

async function pageAsk() {
  const f = studioFixture({ ...CUSTOMER, bundles: ['studio.js', 'studio-pages.js'] });
  f.run("_adsStudioActiveTab = 'help'");
  const health = { state: 'attention', reason: 'instagram_private', label: { en: 'Needs attention', ar: 'يحتاج انتباهاً' }, fix: { en: 'Make it public.', ar: 'اجعله عاماً.' }, teamAction: false, checkedAt: at(START - 300000) };
  f.reply('/api/social-studio/pages', { pages: [
    { id: 'spg_fb', platform: 'fb', name: 'Sara Boutique', metaPageId: '1234', health },
    { id: 'spg_ig', platform: 'ig', name: 'sara.boutique', metaPageId: '1234', health }
  ] });
  const pages = () => f.show(() => f.run('renderStudioPgPages()'));
  pages();
  await settle();
  const cards = pages();
  const tap = (testId) => {
    const m = cards.match(new RegExp(`data-testid="${testId}" onclick="([^"]+)"`));
    if (!m) return 'no button';
    f.run(m[1].replace(/&#39;/g, "'"));
    return f.json('{ subject: _studioHelp.draft.subject, label: _studioHelp.draft.relatedLabel, type: _studioHelp.draft.relatedType, id: _studioHelp.draft.relatedId, category: _studioHelp.draft.category }');
  };
  const fb = tap('studio-ask-page-spg_fb');
  check('page ask: "Ask about this" on a Facebook card, first thing in the session, names the page in the subject',
    fb.subject === 'About my page: Sara Boutique' && fb.label === 'Sara Boutique' && fb.type === 'page' && fb.id === 'spg_fb' && fb.category === 'page', JSON.stringify(fb));
  const ig = tap('studio-ask-page-spg_ig');
  check('page ask: the Instagram row of the same page is named too (the help desk\'s page list names it under the Facebook row)',
    ig.subject === 'About my page: sara.boutique' && ig.label === 'sara.boutique' && ig.id === 'spg_ig', JSON.stringify(ig));
  const fix = tap('studio-pg-fix-spg_ig');
  check('page ask: "I did it, tell the team" is titled with the page\'s name as well',
    fix.subject === 'About my page: sara.boutique' && fix.id === 'spg_ig', JSON.stringify(fix));
  // The form draws that subject, and the picker shows the Instagram row by its name.
  f.reply('/api/studio/pages', { pages: [{ id: 'spg_fb', name: 'Sara Boutique', hasFacebook: true, hasInstagram: true, healthy: false }] });
  f.show(() => f.run('renderStudioHelpForm()'));
  await settle();
  const form = f.html();
  check('page ask: the New ticket form shows that subject and names the row in the item picker',
    form.includes('value="About my page: sara.boutique"') && form.includes('<option value="page:spg_ig" selected>sara.boutique</option>'), form.slice(form.indexOf('studio-help-related'), form.indexOf('studio-help-related') + 400));
  // A page this device knows nothing about: a plain subject, never the placeholder after "About my page:".
  f.run('_studioPg.slots = Object.create(null)');
  const unknown = f.json("studioHelpRelated('page', 'spg_gone')");
  const unknownAr = (() => { f.state.language = 'ar'; const out = f.json("studioHelpRelated('page', 'spg_gone')"); f.state.language = 'en'; return out; })();
  check('page ask: an unknown page gets "About my page" / «بخصوص صفحتي», not "About my page: My page"',
    unknown && unknown.subject === 'About my page' && unknown.label === 'My page' && unknownAr && unknownAr.subject === 'بخصوص صفحتي' && unknownAr.label === 'صفحتي',
    JSON.stringify([unknown, unknownAr]));
  // The help desk's own list (read with the form) still names a page it holds.
  check('page ask: a page in the help desk\'s own list keeps that list\'s name',
    f.json("studioHelpRelated('page', 'spg_fb')").subject === 'About my page: Sara Boutique', JSON.stringify(f.json("studioHelpRelated('page', 'spg_fb')")));
}

(async () => {
  for (const [name, fn] of [
    ['customer show older', customerShowOlder], ['customer one page', customerOnePage], ['customer P2', customerOldestResolvedByTeam],
    ['customer resolves an older ticket', customerResolvesOlderTicket], ['staff open thread', staffOpenThread],
    ['staff P1', staffMiddleJoin], ['staff P3', staffOtherDeviceResolves], ['staff P4', staffManyPins],
    ['staff many new tickets', staffManyNewTickets], ['staff past fifty', staffPastFifty],
    ['staff answers an older ticket', staffAnswersOlderTicket], ['inbox', inboxFeed], ['tiktok requests', tiktokRequests],
    ['stop marker', stopMarker], ['page ask', pageAsk]
  ]) {
    try { await fn(); } catch (error) { check(`${name}: runs without throwing`, false, error && error.stack); }
  }
  console.log(failures ? `\n${failures} check(s) failed` : '\nAll checks passed');
  process.exit(failures ? 1 : 0);
})();
