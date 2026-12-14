#!/usr/bin/env node
// Customer statement (view `statement`, src/12g-statement.js), 2026-12-10.
//  - who may open it, and the customer picker;
//  - the totals at the top are the customer card's totals, for every kind of customer in the fixture
//    (credit, debt, money transferred out and in, underpaid delivery, company funding, refund, old rows);
//  - the rows: every receipt and ad of the customer, oldest first, each with its own amounts;
//  - no running balance column (the spec's rule cannot be met, see the file's first comment);
//  - the period boxes limit the rows and never the totals;
//  - print, CSV and the WhatsApp text.
// Loads the authoritative src/ fragments (main manifest, then the two lazy files this screen needs).
const fs = require('fs');
const path = require('path');
const loadBrowserSource = require('../helpers/load-browser-source.js');

const root = path.resolve(__dirname, '../..');
const src = file => fs.readFileSync(path.join(root, 'src', file), 'utf8');
const SOURCE = src('12g-statement.js');
let failed = 0;
function check(name, ok, detail = '') {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${!ok && detail ? ` -- ${detail}` : ''}`);
  if (!ok) failed += 1;
}

// A fixed local noon in October 2026: the same calendar day in every time zone the tests run in.
const day = n => new Date(2026, 9, n, 12).toISOString();
const dayKey = n => `2026-10-${String(n).padStart(2, '0')}`;
const employee = permissions => ({ id: 'emp1', name: 'Sara', role: 'Employee', permissions });
// Permissions are read from the account's row in state.users, as the app does.
const signIn = (f, user) => { f.state.currentUser = user; f.state.users = [...f.state.users.filter(u => u.id !== user.id), user]; };
const FULL = { customers: ['view', 'viewBalance', 'viewContacts'], receipts: ['view', 'export'], ads: ['view'], pages: ['view'] };

function fixture() {
  const f = loadBrowserSource();
  f.run(src('12e-tracking-core.js'));
  f.run(SOURCE);
  // The app escapes through a DOM node; the sandbox has none.
  f.run("Security.escapeHtml = s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\"/g, '&quot;').replace(/'/g, '&#39;')");
  f.notes = [];
  f.sandbox.showNotification = (title, body, kind) => { f.notes.push({ title, body, kind }); };
  f.renders = 0;
  f.sandbox.render = () => { f.renders += 1; };
  f.went = [];
  f.sandbox.navigateTo = view => { f.went.push(view); };
  f.opened = [];
  f.sandbox.window.open = (url, target) => { f.opened.push({ url, target }); return {}; };
  f.files = [];
  f.sandbox.downloadFile = (content, name, type) => { f.files.push({ content, name, type }); return true; };
  const s = f.state;
  s.defaultExchangeRate = 5;
  s.users = [s.currentUser, { id: 'emp1', name: 'Sara', role: 'Employee', permissions: {} }, { id: 'driver1', name: 'Driver', role: 'Delivery', permissions: {} }];
  s.customers = [
    { id: 'c_paid', name: 'Mona', platform: 'Phone', phones: ['0912345678'], joinDate: day(1), createdBy: 'emp1' },
    { id: 'c_debt', name: 'Omar, "Ltd"', platform: 'Phone', phones: ['12'], joinDate: day(2), createdBy: 'admin' },
    { id: 'c_out', name: 'Sara Out', platform: 'Phone', phones: [], joinDate: day(3), createdBy: 'admin' },
    { id: 'c_in', name: 'Huda In', platform: 'Phone', phones: [], joinDate: day(4), createdBy: 'admin' },
    { id: 'c_under', name: 'Ali Under', platform: 'Phone', phones: [], joinDate: day(5), createdBy: 'admin' },
    { id: 'c_company', name: 'Nour Company', platform: 'Phone', phones: [], joinDate: day(6), createdBy: 'admin' },
    { id: 'c_refund', name: 'Zed Refund', platform: 'Phone', phones: [], joinDate: day(7), createdBy: 'admin' },
    { id: 'c_old', name: 'أحمد القديم', platform: 'Phone', phones: ['٠٩١٧٧٧٧٧٧٧'], joinDate: day(8), createdBy: 'admin' },
    { id: 'c_mixed', name: 'Mixed Rates', platform: 'Phone', phones: [], joinDate: day(8), createdBy: 'admin' },
    { id: 'c_none', name: '<b>Empty</b>', platform: 'Phone', phones: [], joinDate: day(9), createdBy: 'admin' },
    { id: 'c"q', name: 'Quote Id', platform: 'Phone', phones: [], joinDate: day(10), createdBy: 'admin' },
    { id: 'c_gone', name: 'Deleted One', platform: 'Phone', _deleted: true, joinDate: day(11), createdBy: 'admin' }
  ];
  s.pages = [{ id: 'p1', name: 'Shop page', category: 'Shop', customerIds: ['c_old', 'c_paid'] }];
  s.receipts = [
    // credit: a paid receipt, partly used by one ad
    { id: 'r_p1', customerId: 'c_paid', serialNumber: 'S101', status: 'Paid', isPaid: true, amountUSD: 100, amountLocal: 500, exchangeRate: 5, createdAt: day(1), createdBy: 'emp1', payments: [], transfers: [] },
    { id: 'r_p_deleted', customerId: 'c_paid', serialNumber: 'S999', status: 'Paid', isPaid: true, amountUSD: 999, amountLocal: 4995, exchangeRate: 5, createdAt: day(1), _deleted: true },
    // debt: an unpaid office receipt partly committed to an unpaid ad, and a small paid receipt
    { id: 'r_d1', customerId: 'c_debt', serialNumber: 'S102', status: 'Not Paid', isPaid: false, amountUSD: 80, amountLocal: 400, exchangeRate: 5, createdAt: day(3), deliveryStatus: 'Office', statusDetail: { notPaidCollection: 'office' }, createdBy: 'admin' },
    { id: 'r_d2', customerId: 'c_debt', serialNumber: 'S103', status: 'Paid', isPaid: true, amountUSD: 20, amountLocal: 100, exchangeRate: 5, createdAt: day(6), createdBy: 'emp1' },
    // money transferred out of one customer and into another
    { id: 'r_o1', customerId: 'c_out', serialNumber: 'S104', status: 'Paid', isPaid: true, amountUSD: 200, amountLocal: 1000, exchangeRate: 5, createdAt: day(1), createdBy: 'admin',
      transfers: [{ amountUSD: 50, amountLocal: 250, toCustomerId: 'c_in', toCustomerName: 'Huda In' }] },
    { id: 'r_i1', customerId: 'c_in', receiptType: 'TRANSFER_IN', transferFromReceiptId: 'r_o1', transferFromCustomerId: 'c_out', status: 'Paid', isPaid: true, amountUSD: 50, amountLocal: 250, exchangeRate: 5, createdAt: day(2), createdBy: 'admin' },
    // an underpaid delivery: the driver brought 70 of 100
    { id: 'r_u1', recordType: 'receipt', customerId: 'c_under', tempReceiptNo: 'D7', exchangeRate: 10, payments: [], transfers: [], createdAt: day(4), createdBy: 'admin', deliveryPersonId: 'driver1',
      statusDetail: { notPaidCollection: 'delivery' }, deliveryStatus: 'Delivered', deliveredAt: day(5),
      amountUSD: 70, amountLocal: 700, debtAmountUSD: 100, debtAmountLocal: 1000, amountCollectedFromCustomer: 700, paymentResult: 'UNDERPAID',
      remainingDue: 300, customerOutstandingUSD: 30, status: 'Not Paid', isPaid: false },
    // company funding: part of a debt receipt covered by the company
    { id: 'r_c1', customerId: 'c_company', serialNumber: 'S105', amountUSD: 50, amountLocal: 250, exchangeRate: 5, status: 'Paid', isPaid: true, payments: [], transfers: [], createdAt: day(1), createdBy: 'admin' },
    { id: 'r_c2', customerId: 'c_company', serialNumber: 'S106', amountUSD: 50, amountLocal: 500, exchangeRate: 10, status: 'Not Paid', isPaid: false, deliveryStatus: 'Office', companyCoveredUSD: 20, customerOutstandingUSD: 30, createdAt: day(2), createdBy: 'admin' },
    // a refund (stopped ad) and a canceled receipt
    { id: 'r_z1', customerId: 'c_refund', serialNumber: 'S107', status: 'Paid', isPaid: true, amountUSD: 100, amountLocal: 500, exchangeRate: 5, createdAt: day(1), createdBy: 'admin' },
    { id: 'r_z2', customerId: 'c_refund', serialNumber: 'S108', status: 'Canceled', isPaid: false, amountUSD: 30, amountLocal: 150, exchangeRate: 5, createdAt: day(8), createdBy: 'admin' },
    // dollars in credit while the dinars are short (the ad was priced at another rate)
    { id: 'r_m1', customerId: 'c_mixed', serialNumber: 'S109', status: 'Paid', isPaid: true, amountUSD: 100, amountLocal: 500, exchangeRate: 5, createdAt: day(1), createdBy: 'admin' },
    // old-format rows: no status (only isPaid), no LYD, no rate, no createdAt; and a row with no amounts or date at all
    { id: 'r_old1', customerId: 'c_old', isPaid: true, amountUSD: 10, startDate: '2025-01-05' },
    { id: 'r_old2', customerId: 'c_old', status: 'Pending' }
  ];
  s.ads = [
    { id: 'a_p1', customerId: 'c_paid', pageId: 'p1', metaAdName: 'Winter sale', amountUSD: 60, status: 'Active', paymentStatus: 'paid', receiptAllocations: [{ receiptId: 'r_p1', amountUSD: 60 }], startDate: day(2), createdAt: day(2), createdBy: 'emp1' },
    { id: 'a_p_mirror', customerId: 'c_paid', recordType: 'receipt', amountUSD: 777, status: 'Active', startDate: day(2) },
    { id: 'a_p_deleted', customerId: 'c_paid', amountUSD: 555, status: 'Active', paymentStatus: 'paid', startDate: day(2), _deleted: true },
    { id: 'a_d1', customerId: 'c_debt', serialNumber: 'A-9', amountUSD: 50, status: 'Active', paymentStatus: 'not_paid', isPaid: false, collectionMethod: 'in_shop', receiptId: 'r_d1', dueAllocations: [{ receiptId: 'r_d1', amountUSD: 50 }], startDate: day(4), createdAt: day(4), createdBy: 'admin' },
    { id: 'a_i1', customerId: 'c_in', amountUSD: 50, spentUSD: 50, status: 'Completed', paymentStatus: 'paid', receiptAllocations: [{ receiptId: 'r_i1', amountUSD: 50 }], startDate: day(3), createdBy: 'admin' },
    { id: 'a_u1', recordType: 'ad', customerId: 'c_under', amountUSD: 100, amountLocal: 1000, exchangeRate: 10, spentUSD: 100, status: 'Active', paymentStatus: 'not_paid', isPaid: false,
      collectionMethod: 'in_shop', receiptId: 'r_u1', receiptAllocations: [], dueAllocations: [{ receiptId: 'r_u1', amountUSD: 100 }], dueAmountToUseUSD: 100, startDate: day(4), createdAt: day(4), createdBy: 'admin' },
    { id: 'a_c1', customerId: 'c_company', amountUSD: 100, spentUSD: 100, amountLocal: 1000, exchangeRate: 10, status: 'Active', paymentStatus: 'not_paid', isPaid: false, collectionMethod: 'in_shop', receiptId: 'r_c2',
      receiptAllocations: [{ receiptId: 'r_c1', amountUSD: 50 }], dueAllocations: [{ receiptId: 'r_c2', amountUSD: 30 }], companyFundingAllocations: [{ receiptId: 'r_c2', amountUSD: 20 }], startDate: day(3), createdBy: 'admin' },
    { id: 'a_z1', customerId: 'c_refund', amountUSD: 100, spentUSD: 40, status: 'Stopped', paymentStatus: 'paid', refundType: 'Partial', refundAmount: 60, receiptAllocations: [{ receiptId: 'r_z1', amountUSD: 40 }], startDate: day(2), createdBy: 'admin' },
    { id: 'a_z2', customerId: 'c_refund', amountUSD: 25, status: 'Paused', paymentStatus: 'paid', startDate: day(9), createdBy: 'admin' },
    { id: 'a_m1', customerId: 'c_mixed', amountUSD: 90, amountLocal: 900, exchangeRate: 10, status: 'Active', paymentStatus: 'not_paid', isPaid: false, startDate: day(2), createdBy: 'admin' },
    // old ads: the customer under `customer`, the page under `page`, no payment status, no dates
    { id: 'a_old1', customer: 'c_old', page: 'p1', amountUSD: 12.34, status: 'Completed', spentUSD: 12.34 },
    { id: 'a_old2', customerId: 'c_old', amountUSD: 40, isPaid: false, status: 'Completed', startDate: '2025-02-01' },
    { id: 'a"q', customerId: 'c"q', amountUSD: 5, status: 'Active', paymentStatus: 'paid', startDate: day(1), createdBy: 'admin' }
  ];
  return f;
}

const show = (f, id) => { f.run(`_statementCustomerId = ${JSON.stringify(id)}`); return f.sandbox.renderStatementView(); };
// The pieces of text inside one figure tile (the amounts sit in <bdi>).
const figure = (html, key) => {
  const block = html.match(new RegExp(`data-statement-figure="${key}">([\\s\\S]*?)</div>`));
  return block ? [...block[1].matchAll(/<bdi>([\s\S]*?)<\/bdi>/g)].map(m => m[1]) : null;
};
const rowsOf = html => html.split('data-statement-row="').slice(1).map(part => ({
  kind: part.slice(0, part.indexOf('"')),
  id: (part.match(/^[a-z]+" data-record-id="([^"]*)"/) || [])[1],
  html: part.slice(0, part.indexOf('</tr>')),
  text: part.slice(part.indexOf('>') + 1, part.indexOf('</tr>')).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()
}));
const esc = text => String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
const MONEY_CUSTOMERS = ['c_paid', 'c_debt', 'c_out', 'c_in', 'c_under', 'c_company', 'c_refund', 'c_mixed', 'c_old', 'c_none'];

(async () => {
  // ---- 1. who may open the page --------------------------------------------------------------------
  {
    const f = fixture();
    const noAccess = html => html.includes('No access') && !html.includes('data-statement=');
    check('an Admin opens the page', f.sandbox.renderStatementView().includes('data-statement="picker"'));
    signIn(f, employee({ customers: ['view', 'viewBalance'], receipts: ['view'] }));
    check('customers + receipts + the balance permission open it', f.sandbox.renderStatementView().includes('data-statement="picker"'));
    signIn(f, employee({ customers: ['viewOwn', 'viewBalance'], receipts: ['viewOwn'] }));
    check('"own" permissions open it too', f.sandbox.renderStatementView().includes('data-statement="picker"'));
    for (const [why, permissions] of [
      ['without the balance permission', { customers: ['view'], receipts: ['view'] }],
      ['without the receipts screen', { customers: ['view', 'viewBalance'] }],
      ['without the customers screen', { receipts: ['view'], ads: ['view'] }],
      ['with no permissions', {}]
    ]) {
      signIn(f, employee(permissions));
      const html = show(f, 'c_debt');
      check(`${why}: the no-access text and no figure`, noAccess(html) && !html.includes('LYD') && !html.includes('Omar'), html.slice(0, 200));
    }
    signIn(f, { id: 'driver1', name: 'Driver', role: 'Delivery', permissions: {} });
    check('a driver gets the no-access text', noAccess(show(f, 'c_under')));
    f.state.language = 'ar';
    check('the no-access text is Arabic in Arabic', show(f, 'c_under').includes('لا توجد صلاحية'));
    // The actions refuse as well, whatever is on the screen.
    f.state.language = 'en';
    signIn(f, employee({ customers: ['view'], receipts: ['view', 'export'] }));
    f.run("_statementCustomerId = 'c_debt'");
    f.sandbox.statementDownloadCsv();
    f.sandbox.statementSendWhatsApp();
    f.sandbox.statementPick('c_paid');
    check('without access: no file, no WhatsApp, no pick', f.files.length === 0 && f.opened.length === 0 && f.run('_statementCustomerId') === 'c_debt' && f.notes.length === 1 && f.notes[0].kind === 'error', JSON.stringify(f.notes));
  }

  // ---- 2. the picker ---------------------------------------------------------------------------------
  {
    const f = fixture();
    const html = f.sandbox.renderStatementView();
    check('no customer chosen: a search box with its id', /<input type="search" id="statement-search"[^>]*oninput="statementSearch\(this\.value\)"/.test(html) && html.includes('<label for="statement-search"'));
    const picks = [...html.matchAll(/data-record-id="([^"]*)" onclick="statementPick\(this\.dataset\.recordId\)"/g)].map(m => m[1]);
    check('every visible customer is offered, a deleted one is not', picks.length === 11 && !picks.includes('c_gone'), picks.join());
    check('an id with a quote stays data in an attribute', picks.includes('c&quot;q') && !/statementPick\('/.test(html));
    check('a name is escaped', html.includes('&lt;b&gt;Empty&lt;/b&gt;') && !html.includes('<b>Empty</b>'));
    check('the number is the Customers screen\'s (newest = highest)', /Quote Id<\/span><span[^>]*><bdi>#11<\/bdi>/.test(html) && /Mona<\/span><span[^>]*><bdi>#1<\/bdi>/.test(html), html.match(/Mona[\s\S]{0,120}/)?.[0]);
    check('an Admin sees the phone', html.includes('<bdi dir="ltr">0912345678</bdi>'));
    f.sandbox.statementSearch('mon');
    // The list follows after a pause in typing, by a swap of the list alone (r5-12g_statement.test.js), never a whole redraw.
    check('typing keeps the text in the box and redraws nothing at once', f.renders === 0 && f.sandbox.renderStatementView().includes('value="mon"'));
    let found = [...f.sandbox.renderStatementView().matchAll(/data-record-id="([^"]*)" onclick="statementPick/g)].map(m => m[1]);
    check('the search narrows by name', found.join() === 'c_paid', found.join());
    f.sandbox.statementSearch('احمد');
    found = [...f.sandbox.renderStatementView().matchAll(/data-record-id="([^"]*)" onclick="statementPick/g)].map(m => m[1]);
    check('an Arabic name is found without its hamza', found.join() === 'c_old', found.join());
    f.sandbox.statementSearch('0917777777');
    found = [...f.sandbox.renderStatementView().matchAll(/data-record-id="([^"]*)" onclick="statementPick/g)].map(m => m[1]);
    check('a phone is found, in Western digits for a number stored in Arabic digits', found.join() === 'c_old', found.join());
    f.sandbox.statementSearch('zzz');
    check('no match says so', f.sandbox.renderStatementView().includes('No customer matches this search.'));

    // Without the contacts permission: no phone on the screen and no search by phone.
    signIn(f, employee({ customers: ['view', 'viewBalance'], receipts: ['view'] }));
    f.sandbox.statementSearch('');
    const plain = f.sandbox.renderStatementView();
    check('without the contacts permission no phone is drawn', !plain.includes('0912345678') && !plain.includes('٠٩١٧٧٧٧٧٧٧') && plain.includes('Search by name...'));
    f.sandbox.statementSearch('0912345678');
    check('nor found by phone', !/onclick="statementPick/.test(f.sandbox.renderStatementView()));

    // A person who sees only their own customers.
    signIn(f, employee({ customers: ['viewOwn', 'viewBalance'], receipts: ['view'] }));
    f.sandbox.statementSearch('');
    found = [...f.sandbox.renderStatementView().matchAll(/data-record-id="([^"]*)" onclick="statementPick/g)].map(m => m[1]);
    check('"own customers" lists only their own', found.join() === 'c_paid', found.join());
    f.sandbox.statementPick('c_debt');
    check('picking a customer they may not see does nothing', f.run('_statementCustomerId') === '');
    check('a chosen customer they may not see gives the picker, not the statement', show(f, 'c_debt').includes('data-statement="picker"') && !show(f, 'c_debt').includes('Omar'));
    f.run("_statementCustomerId = ''");
    f.sandbox.statementSearch('mo');
    f.sandbox.statementPick('c_paid');
    const chosen = f.sandbox.renderStatementView();
    check('picking shows that customer and empties the search', f.run('_statementCustomerId') === 'c_paid' && f.run('_statement.search') === '' && chosen.includes('data-statement="customer"') && chosen.includes('Mona'));
    check('"Change customer" is offered', chosen.includes('onclick="statementChange()"') && chosen.includes('Change customer'));
    f.sandbox.statementChange();
    check('and returns to the picker', f.run('_statementCustomerId') === '' && f.sandbox.renderStatementView().includes('data-statement="picker"'));

    // A long list is cut, and says so.
    const many = fixture();
    many.state.customers = Array.from({ length: 60 }, (_, i) => ({ id: `m${i}`, name: `Customer ${i}`, joinDate: day(1 + (i % 20)) }));
    const cut = many.sandbox.renderStatementView();
    check('a long list shows the first 50 and says how many there are', (cut.match(/onclick="statementPick/g) || []).length === 50 && cut.includes('Showing the first 50 of 60.'));
    many.state.customers = [];
    check('no customers at all says so', many.sandbox.renderStatementView().includes('No customers yet.'));
  }

  // ---- 3. REQUIRED: the figures at the top are the customer card's figures --------------------------
  for (const language of ['en', 'ar']) {
    const f = fixture();
    f.state.language = language;
    const words = language === 'ar' ? { owes: 'مدين', credit: 'رصيد', settled: 'مسدَّد' } : { owes: 'Owes', credit: 'Credit', settled: 'Settled' };
    const signs = {};
    for (const id of MONEY_CUSTOMERS) {
      const customer = f.state.customers.find(c => c.id === id);
      // The card, drawn by the Customers screen's own function, and the numbers it was drawn from.
      const index = f.sandbox.buildCustomerStatsIndex();
      const stats = f.sandbox.getCustomerStats(id, index);
      const view = f.sandbox.customerBalanceView(stats);
      const card = f.sandbox.renderCustomersGrid([customer], index, new Set(), 1);
      const html = show(f, id);
      const tag = `[${language}] ${id}`;
      signs[id] = view.sign;

      const paid = figure(html, 'paid'), charges = figure(html, 'charges'), debt = figure(html, 'receipt-debt'), company = figure(html, 'company'), balance = figure(html, 'balance');
      const lyd = n => esc(f.sandbox.shellLyd(n)), usd = n => esc(f.sandbox.fmtUsd(n));
      // The card's summary line: "Total paid" and "Ad charges" in dinars.
      check(`${tag}: Total paid (LYD) is the card's`, paid && paid[0] === lyd(stats.totalPaidLYD) && card.includes(`<dd><span dir="ltr">${paid[0]}</span></dd>`), JSON.stringify(paid));
      check(`${tag}: Ad charges (LYD) is the card's`, charges && charges[0] === lyd(stats.totalSpentLYD) && card.includes(`<dd><span dir="ltr">${charges[0]}</span></dd>`), JSON.stringify(charges));
      // The card's detail block: the dollar figures.
      check(`${tag}: Total paid ($) is the card's`, paid[1] === usd(stats.totalPaidUSD) && card.includes(`text-emerald-600">${paid[1]}</div>`), paid[1]);
      check(`${tag}: Ad charges ($) is the card's`, charges[1] === usd(stats.totalSpentUSD) && card.includes(`dark:text-slate-300">${charges[1]}</div>`), charges[1]);
      // Unpaid receipt debt: the card draws the line only when there is a debt.
      const debtOnCard = `<span dir="ltr">${esc(f.sandbox.fmtLyd(stats.receiptDebtLYD))} · ${usd(stats.receiptDebtUSD)}</span>`;
      const hasDebt = stats.receiptDebtUSD > 0.005 || stats.receiptDebtLYD > 0.005;
      check(`${tag}: Unpaid receipt debt is the card's`, debt && debt[0] === lyd(stats.receiptDebtLYD) && debt[1] === usd(stats.receiptDebtUSD) && card.includes(debtOnCard) === hasDebt, JSON.stringify(debt));
      // Company funding: only when not zero, in dollars as on the card.
      const companyOnCard = card.includes(`<span dir="ltr">${usd(stats.companyFundedUSD)}</span>`) && stats.companyFundedUSD > 0.005;
      check(`${tag}: Company covered is the card's, and only when there is some`, stats.companyFundedUSD > 0.005 ? (company && company[0] === usd(stats.companyFundedUSD) && companyOnCard) : company === null, JSON.stringify(company));
      // The balance: the card's word and its dinars; the dollars are the card's balance without its sign.
      const word = view.sign < 0 ? words.owes : view.sign > 0 ? words.credit : words.settled;
      const pillOnCard = view.sign ? `${word} ${lyd(view.lyd)}</span>` : `${word}</span>`;
      const block = html.match(/data-statement-figure="balance">([\s\S]*?)<\/div>/)[1];
      check(`${tag}: the balance word and dinars are the card's`, block.includes(`>${word}</span>`) && card.includes(pillOnCard) && (view.sign ? balance[0] === lyd(view.lyd) : balance.length === 0), block);
      if (view.sign) check(`${tag}: the balance dollars are the card's`, balance[1] === usd(Math.abs(stats.balanceUSD)) && card.includes(`${esc(f.sandbox.fmtUsd(stats.balanceUSD, '+'))}</div>`), balance[1]);
      check(`${tag}: the totals are labelled all-time`, html.includes(language === 'ar' ? `إجماليات كل الفترات، كما في بطاقة العميل، بتاريخ ${f.sandbox.fmtDay(f.sandbox.getTodayDateString())}.` : `All-time totals, the same as on the customer card, as of ${f.sandbox.fmtDay(f.sandbox.getTodayDateString())}.`));
    }
    // The fixture really covers the three balance states and the special cases.
    if (language === 'en') {
      const stat = id => f.sandbox.getCustomerStats(id, f.sandbox.buildCustomerStatsIndex());
      check('fixture: credit, debt and settled customers are all there', signs.c_paid === 1 && signs.c_debt === -1 && signs.c_in === 0 && signs.c_none === 0, JSON.stringify(signs));
      check('fixture: transfer out lowers the giver, the driver\'s cash counts, the company share is credited, the refund is not charged',
        stat('c_out').totalPaidUSD === 150 && stat('c_under').totalPaidUSD === 70 && stat('c_under').balanceUSD === -30 && stat('c_company').companyFundedUSD === 20 && stat('c_refund').totalSpentUSD === 40 && stat('c_debt').receiptDebtUSD === 30,
        JSON.stringify(MONEY_CUSTOMERS.map(id => [id, stat(id).balanceUSD])));
      // Dollars in credit, dinars short: the card's pill (and so the statement) goes by the dollars.
      const mixed = figure(show(f, 'c_mixed'), 'balance');
      check('fixture: where the two currencies disagree the balance is the card\'s "Credit", by the dollars',
        stat('c_mixed').balanceUSD === 10 && stat('c_mixed').balanceLYD === -400 && signs.c_mixed === 1 && mixed[0] === '50.00 LYD' && mixed[1] === '$10.00', JSON.stringify([stat('c_mixed').balanceUSD, stat('c_mixed').balanceLYD, mixed]));
    }
  }

  // ---- 4. the rows -----------------------------------------------------------------------------------
  {
    const f = fixture();
    // Every receipt and ad the index holds for the customer, and nobody else's.
    for (const id of [...MONEY_CUSTOMERS, 'c"q']) {
      const index = f.sandbox.buildCustomerStatsIndex();
      const want = [...(index.receiptsByCustomer.get(id) || []).map(r => `receipt:${r.id}`), ...(index.adsByCustomer.get(id) || []).map(a => `ad:${a.id}`)].sort();
      const got = rowsOf(show(f, id)).map(r => `${r.kind}:${r.id.replace(/&quot;/g, '"')}`).sort();
      check(`rows of ${id}: every receipt and ad of the index, once`, JSON.stringify(got) === JSON.stringify(want), `${got.join()} vs ${want.join()}`);
    }
    let rows = rowsOf(show(f, 'c_paid'));
    check('deleted rows and a receipt mirror inside the ads are not rows', rows.map(r => r.id).join() === 'r_p1,a_p1');
    rows = rowsOf(show(f, 'c_debt'));
    check('oldest first, receipts and ads together', rows.map(r => r.id).join() === 'r_d1,a_d1,r_d2', rows.map(r => r.id).join());
    check('a receipt row: day, kind, number, status and its own amounts',
      rows[0].text.includes('3 Oct 2026') && rows[0].text.includes('Receipt #S102') && rows[0].text.includes('Not Paid') && rows[0].text.includes('Receipt value 400.00 LYD $80.00'), rows[0].text);
    check('an ad row: day, kind, reference, status, payment state and the charge the card counts',
      rows[1].text.includes('4 Oct 2026') && rows[1].text.includes('Ad A-9') && rows[1].text.includes('Active') && rows[1].text.includes('Not Paid') && rows[1].text.includes('Ad charge 250.00 LYD $50.00'), rows[1].text);
    check('a receipt opens the way the Home list opens one', rows[0].html.includes('data-record-id="r_d1" onclick="openReceiptRecord(this.dataset.recordId)"'));
    check('an ad opens through the statement\'s own opener', rows[1].html.includes('data-record-id="a_d1" onclick="statementOpenAd(this.dataset.recordId)"'));
    rows = rowsOf(show(f, 'c_paid'));
    check('an ad is named by its name and page', rows[1].text.includes('Ad Winter sale · Shop page'), rows[1].text);
    // The ad's amounts are the two functions' answers, whatever the status.
    rows = rowsOf(show(f, 'c_refund'));
    const ad = id => f.state.ads.find(a => a.id === id);
    check('a stopped ad shows what it spent, a paused ad shows no charge',
      rows.find(r => r.id === 'a_z1').text.includes(`${f.sandbox.shellLyd(f.sandbox.getAdSpendLYD(ad('a_z1')))} $40.00`) && rows.find(r => r.id === 'a_z1').text.includes('Stopped')
      && rows.find(r => r.id === 'a_z2').text.includes('0.00 LYD $0.00') && rows.find(r => r.id === 'a_z2').text.includes('Paused'), rows.map(r => r.text).join(' | '));
    check('a canceled receipt keeps its own amount and says Canceled', rows.find(r => r.id === 'r_z2').text.includes('Canceled') && rows.find(r => r.id === 'r_z2').text.includes('150.00 LYD $30.00'));
    rows = rowsOf(show(f, 'c_out'));
    check('money moved to another customer is named on the receipt, by the receipt card\'s reader', rows[0].text.includes('Transferred: $50.00') && rows[0].text.includes('1,000.00 LYD $200.00'), rows[0].text);
    rows = rowsOf(show(f, 'c_in'));
    check('a transferred-in receipt says so and has no number to invent', rows[0].text.includes('Transferred in') && rows[0].text.includes('Receipt no number'), rows[0].text);
    rows = rowsOf(show(f, 'c_under'));
    check('an underpaid delivery says so beside its Not Paid status', rows[0].text.includes('Receipt #D7') && rows[0].text.includes('Not Paid') && rows[0].text.includes('Underpaid delivery') && rows[0].text.includes('700.00 LYD $70.00'), rows[0].text);

    // Old-format rows.
    rows = rowsOf(show(f, 'c_old'));
    check('rows without a readable date come first and say "No date"', rows.slice(0, 2).map(r => r.id).sort().join() === 'a_old1,r_old2' && rows[0].text.includes('No date') && rows[1].text.includes('No date'), rows.map(r => r.id).join());
    check('then by day, a plain stored day kept as that day', rows.slice(2).map(r => r.id).join() === 'r_old1,a_old2' && rows[2].text.includes('5 Jan 2025') && rows[3].text.includes('1 Feb 2025'), rows.map(r => r.text).join(' | '));
    const old1 = rows.find(r => r.id === 'r_old1'), old2 = rows.find(r => r.id === 'r_old2');
    check('an old receipt with only isPaid reads Paid, its LYD by the receipt\'s own reader', old1.text.includes('Paid') && old1.text.includes(`${f.sandbox.shellLyd(f.sandbox.shellReceiptLyd(f.state.receipts.find(r => r.id === 'r_old1')))} $10.00`), old1.text);
    check('a receipt with no amount says "not recorded", never 0.00', old2.text.includes('not recorded not recorded') && !old2.text.includes('0.00') && old2.text.includes('Pending') && old2.text.includes('Not Paid'), old2.text);
    check('an old ad (customer under `customer`, page under `page`) is listed with its page and charge', rows.find(r => r.id === 'a_old1').text.includes('Ad Shop page') && rows.find(r => r.id === 'a_old1').text.includes('$12.34'), rows.find(r => r.id === 'a_old1').text);
    check('an old ad with only isPaid:false reads Not Paid', rows.find(r => r.id === 'a_old2').text.includes('Completed') && rows.find(r => r.id === 'a_old2').text.includes('Not Paid'));

    // An id with a quote stays data.
    const quoted = show(f, 'c"q');
    check('a record id with a quote is an attribute, never part of a handler', quoted.includes('data-record-id="a&quot;q" onclick="statementOpenAd(this.dataset.recordId)"') && !quoted.includes('statementOpenAd(\''));
    check('a customer with nothing says so', show(f, 'c_none').includes('No receipts or ads to list for this customer.') && show(f, 'c_none').includes('&lt;b&gt;Empty&lt;/b&gt;') && !show(f, 'c_none').includes('<b>Empty</b>'));

    // Arabic.
    f.state.language = 'ar';
    const ar = show(f, 'c_debt');
    rows = rowsOf(ar);
    check('Arabic: right to left, statuses through trStatus, Arabic words', ar.includes('dir="rtl"') && rows[0].text.includes('وصل') && rows[0].text.includes('غير مدفوع') && rows[1].text.includes('إعلان') && rows[1].text.includes('نشط') && rows[1].text.includes('تكلفة الإعلان'), rows.map(r => r.text).join(' | '));
    check('Arabic: amounts are written by the app\'s writers', rows[0].html.includes(esc(f.sandbox.shellLyd(400))) && rows[0].html.includes(esc(f.sandbox.shellUsd(80))) && rows[0].text.includes('د.ل'));
    check('Arabic: the day is written by fmtDay', rows[0].text.includes(f.sandbox.fmtDay(day(3))));
  }

  // ---- 5. no running balance ---------------------------------------------------------------------------
  {
    const f = fixture();
    const html = show(f, 'c_debt');
    check('the table has two columns and no running balance', (html.match(/<th scope="col"/g) || []).length === 2 && !/running/i.test(html) && !/[^-]balance after/i.test(html));
    f.sandbox.statementDownloadCsv();
    check('nor has the file', f.files.length === 1 && !/running|balance/i.test(f.files[0].content.split('\n')[0]), f.files[0]?.content.split('\n')[0]);
    // Why: the only way to ask getCustomerStats about "the records up to a row" without the index's
    // committed map reads every ad, so a later ad already cancels an earlier receipt's debt.
    const index = { receiptsByCustomer: new Map([['c_debt', [f.state.receipts.find(r => r.id === 'r_d1')]]]), adsByCustomer: new Map(), pagesByCustomer: new Map(), usageByReceipt: f.sandbox.buildReceiptUsageAdIndex([]), statsByCustomer: new Map() };
    check('the reason still holds: after the first row alone the existing function answers -30, not the -80 owed that day', f.sandbox.getCustomerStats('c_debt', index).balanceUSD === -30, String(f.sandbox.getCustomerStats('c_debt', index).balanceUSD));
  }

  // ---- 6. the period boxes ------------------------------------------------------------------------------
  {
    const f = fixture();
    let html = show(f, 'c_debt');
    const totals = h => ['balance', 'paid', 'charges', 'receipt-debt'].map(k => JSON.stringify(figure(h, k))).join();
    const before = totals(html);
    check('two day boxes with their ids, empty at first', /<input type="date" id="statement-from" value=""[^>]*onchange="statementSetFrom\(this\.value\)"/.test(html) && /<input type="date" id="statement-to" value=""[^>]*onchange="statementSetTo\(this\.value\)"/.test(html));
    check('every date: the number of rows is shown', html.includes('3 rows, every date') && html.includes('<span class="management-count">3</span>'));
    check('each box has a label', html.includes('<label class="management-field-label" for="statement-from">') && html.includes('<label class="management-field-label" for="statement-to">'));
    f.sandbox.statementSetFrom(dayKey(4));
    html = f.sandbox.renderStatementView();
    check('"from" keeps that day and later, and redraws', f.renders === 1 && rowsOf(html).map(r => r.id).join() === 'a_d1,r_d2' && html.includes(`id="statement-from" value="${dayKey(4)}"`));
    check('the count says how many of how many, and the period', html.includes('2 of 3 rows, from 4 Oct 2026') && html.includes('<span class="management-count">2</span>'), html.match(/data-statement-count>[^<]*/)?.[0]);
    check('the totals stay the all-time card totals', totals(html) === before);
    f.sandbox.statementSetTo(dayKey(4));
    html = f.sandbox.renderStatementView();
    check('"to" is inclusive: one day gives that day\'s row', rowsOf(html).map(r => r.id).join() === 'a_d1' && html.includes('1 of 3 rows, 4 Oct 2026 to 4 Oct 2026') && totals(html) === before, html.match(/data-statement-count>[^<]*/)?.[0]);
    check('no period sum is drawn', !/period total|total for the period|مجموع الفترة/i.test(html));
    f.sandbox.statementSetFrom(dayKey(7));
    html = f.sandbox.renderStatementView();
    check('a first day after the last day: no rows, and it says why', rowsOf(html).length === 0 && html.includes('The first day is after the last day') && html.includes('Nothing in this period.') && totals(html) === before);
    check('"Every date" is offered while a period is set', html.includes('onclick="statementClearPeriod()"'));
    f.sandbox.statementClearPeriod();
    html = f.sandbox.renderStatementView();
    check('and clears it', rowsOf(html).length === 3 && !html.includes('statementClearPeriod()'));
    f.sandbox.statementSetFrom('not a day');
    check('a value that is no day is no period', f.run('_statement.from') === '' && rowsOf(f.sandbox.renderStatementView()).length === 3);
    // Rows with no readable date belong to no period, and the page says so.
    f.sandbox.statementSetFrom('2025-01-01');
    html = show(f, 'c_old');
    check('another customer starts with every date', f.run('_statement.from') === '' && rowsOf(html).length === 4);
    f.sandbox.statementSetFrom('2025-01-01');
    f.sandbox.statementSetTo('2025-01-31');
    html = f.sandbox.renderStatementView();
    check('rows without a date are left out of a period and counted', rowsOf(html).map(r => r.id).join() === 'r_old1' && html.includes('2 rows have no readable date and cannot be placed in a period.') && html.includes('1 of 4 rows, 1 Jan 2025 to 31 Jan 2025'), html.match(/data-statement-count>[^<]*/)?.[0]);
    f.state.language = 'ar';
    html = f.sandbox.renderStatementView();
    check('Arabic: the count and the period', html.includes(`1 من 4 سجل، من ${f.sandbox.fmtDay('2025-01-01')} إلى ${f.sandbox.fmtDay('2025-01-31')}`) && html.includes('عدد السجلات بدون تاريخ مقروء: 2'), html.match(/data-statement-count>[^<]*/)?.[0]);
  }

  // ---- 7. a person who may not open every record -------------------------------------------------------
  {
    const f = fixture();
    const adminTop = ['balance', 'paid', 'charges', 'receipt-debt'].map(k => JSON.stringify(figure(show(f, 'c_debt'), k))).join();
    signIn(f, employee({ customers: ['view', 'viewBalance'], receipts: ['view'] }));
    let html = show(f, 'c_debt');
    check('without the Ads screen: no ad row, and the page says one record is not listed', rowsOf(html).map(r => r.id).join() === 'r_d1,r_d2' && html.includes('1 record is not listed because you may not open it. The totals above include it.') && !html.includes('statementOpenAd'));
    check('the totals are still the card\'s (the card counts that ad too)', ['balance', 'paid', 'charges', 'receipt-debt'].map(k => JSON.stringify(figure(html, k))).join() === adminTop);
    check('opening an ad is refused for that person', f.sandbox.statementOpenAd('a_d1') === false && f.went.length === 0 && f.notes.length === 1 && f.notes[0].kind === 'error');
    signIn(f, employee({ customers: ['view', 'viewBalance'], receipts: ['viewOwn'], ads: ['viewOwn'] }));
    html = show(f, 'c_debt');
    check('"own receipts" and "own ads": only their own rows, the rest counted', rowsOf(html).map(r => r.id).join() === 'r_d2' && html.includes('2 records are not listed because you may not open them. The totals above include them.'), rowsOf(html).map(r => r.id).join());
    f.state.language = 'ar';
    check('Arabic: the note about records not listed', show(f, 'c_debt').includes('سجلات غير معروضة لأنك لا تملك صلاحية فتحها: 2. الإجماليات أعلاه تشملها.'));

    // Opening an ad, for a person who may.
    const g = fixture();
    g.state.adSearch = 'old search'; g.state.adFilters = { status: 'Stopped', payment: 'paid', page: 'p1' }; g.state.adReceiptFilter = 'r_p1';
    check('an ad opens in the Ads list, searched by its id with the other filters dropped',
      g.sandbox.statementOpenAd('a_d1') === true && g.went.join() === 'ads' && g.state.adSearch === 'a_d1' && g.state.adReceiptFilter === '' && JSON.stringify(g.state.adFilters) === '{"status":"all","payment":"all","page":"all"}');
    check('that search lists exactly that ad', g.sandbox.getFilteredAds().map(a => a.id).join() === 'a_d1');
    check('an unknown, deleted or mirror id opens nothing', g.sandbox.statementOpenAd('nope') === false && g.sandbox.statementOpenAd('a_p_deleted') === false && g.sandbox.statementOpenAd('a_p_mirror') === false && g.sandbox.statementOpenAd('') === false && g.went.join() === 'ads');
  }

  // ---- 8. print and CSV ------------------------------------------------------------------------------------
  {
    const f = fixture();
    let html = show(f, 'c_debt');
    check('Print uses the app\'s page print', html.includes('onclick="printCurrentPage()"'));
    check('what must not print is marked: the actions, the period boxes', /<div class="no-print[^"]*">\s*<button type="button" onclick="printCurrentPage\(\)"/.test(html) && /<div class="no-print[^"]*">\s*<div><label class="management-field-label" for="statement-from">/.test(html));
    check('the page has no <header> or <nav> of its own (print hides those) and the rows are a table', !/<header|<nav/.test(html) && html.includes('<table') && !/<button[^>]*data-statement-row/.test(html));
    check('an Admin is offered the CSV', html.includes('onclick="statementDownloadCsv()"'));
    f.sandbox.statementSetFrom(dayKey(4));
    f.sandbox.statementDownloadCsv();
    const file = f.files[0];
    const lines = file.content.split('\n');
    check('the file: BOM, a name with the day, CSV type', file.content.charCodeAt(0) === 0xFEFF && file.name === `statement-${f.sandbox.getTodayDateString()}.csv` && file.type === 'text/csv;charset=utf-8', file.name);
    check('the heading row', lines[0] === '﻿Customer,Date,Kind,Reference,Status,Payment,Amount USD,Amount LYD,Transferred out USD,Note', lines[0]);
    check('only the rows shown (the period), each with its own amounts',
      lines.length === 4 && lines[3] === ''
      && lines[1] === `"Omar, ""Ltd""","${dayKey(4)}",Ad,"A-9","Active","Not Paid",50.00,250.00,,""`
      && lines[2] === `"Omar, ""Ltd""","${dayKey(6)}",Receipt,"S103","Paid","Paid",20.00,100.00,,""`, lines.join(' / '));
    check('the person is told', f.notes.length === 1 && f.notes[0].kind === 'success');
    // Unknown amounts are empty cells, a transfer has its column, text that could be a formula is defused.
    f.state.customers.find(c => c.id === 'c_old').name = '=cmd|x';
    f.run("_statementCustomerId = 'c_old'");
    f.sandbox.renderStatementView();
    f.sandbox.statementDownloadCsv();
    const old = f.files[1].content.split('\n');
    check('an amount that was never recorded is an empty cell, never 0', old.some(line => line.includes(',Receipt,"","Pending","Not Paid",,,,')), old.join(' / '));
    check('a name that starts like a formula is defused', old[1].startsWith('"\'=cmd|x",'), old[1]);
    f.run("_statementCustomerId = 'c_out'");
    f.sandbox.renderStatementView();
    f.sandbox.statementDownloadCsv();
    check('money transferred out has its own column', f.files[2].content.split('\n')[1].endsWith(',Receipt,"S104","Paid","Paid",200.00,1000.00,50.00,""'), f.files[2].content.split('\n')[1]);
    f.state.language = 'ar';
    f.sandbox.statementDownloadCsv();
    check('the file reads the same in Arabic (stored words, no direction marks)', f.files[3].content === f.files[2].content);

    // Without the export permission: no button, and the function refuses.
    const g = fixture();
    signIn(g, employee({ customers: ['view', 'viewBalance'], receipts: ['view'] }));
    html = show(g, 'c_debt');
    check('without receipts export: Print yes, CSV no', html.includes('printCurrentPage()') && !html.includes('statementDownloadCsv'));
    g.sandbox.statementDownloadCsv();
    check('and the download refuses', g.files.length === 0 && g.notes.length === 1 && g.notes[0].kind === 'error');
    // Where a print or download cannot work (the packaged app), neither is offered; WhatsApp stays.
    signIn(g, employee(FULL));
    g.sandbox.cannotPrintOrDownload = () => true;
    html = show(g, 'c_debt');
    check('the packaged app: no Print, no CSV, WhatsApp stays', !html.includes('printCurrentPage()') && !html.includes('statementDownloadCsv') && html.includes('statementSendWhatsApp()'));
  }

  // ---- 9. the WhatsApp text ----------------------------------------------------------------------------------
  {
    const f = fixture();
    let html = show(f, 'c_paid');
    const today = f.sandbox.fmtDay(f.sandbox.getTodayDateString());
    f.sandbox.statementSendWhatsApp();
    let sent = f.opened[0];
    let text = decodeURIComponent(sent.url.split('text=')[1]);
    check('with a usable number: the customer\'s own chat', sent.url.startsWith('https://wa.me/218912345678?text=') && sent.target === '_blank', sent.url.slice(0, 60));
    check('the text: office, name, date, balance, unpaid receipts', text === `Albayan: account statement\nCustomer: Mona\nDate: ${today}\nBalance: Credit 200.00 LYD · $40.00\nUnpaid receipts: 0`, text);
    const top = figure(html, 'balance');
    check('the balance words and figures are the ones at the top of the page', text.includes(`Credit ${top[0]} · ${top[1]}`) && html.includes('>Credit</span>') && html.includes('Unpaid receipts: 0'));
    check('the page says where WhatsApp will open', html.includes('WhatsApp opens the chat with this customer'));
    check('the person is told it opened', f.notes.length === 1 && f.notes[0].kind === 'success');

    // A number that cannot be used: the share link, WhatsApp asks who.
    html = show(f, 'c_debt');
    f.sandbox.statementSendWhatsApp();
    sent = f.opened[1];
    text = decodeURIComponent(sent.url.split('text=')[1]);
    const debtTop = figure(html, 'balance');
    check('an unusable number: the share link without a number', sent.url.startsWith('https://wa.me/?text='), sent.url.slice(0, 40));
    check('a debtor\'s text: Owes, both amounts, the unpaid receipts', text.includes('Customer: Omar, "Ltd"') && text.includes(`Balance: Owes ${debtTop[0]} · ${debtTop[1]}`) && text.endsWith('Unpaid receipts: 1') && debtTop[0] === '300.00 LYD' && debtTop[1] === '$60.00', text);
    check('and the page says WhatsApp will ask who', html.includes('asks who to send it to'));
    show(f, 'c_none');
    f.sandbox.statementSendWhatsApp();
    text = decodeURIComponent(f.opened[2].url.split('text=')[1]);
    check('no phone at all: the share link; a settled customer reads Settled with no amount', f.opened[2].url.startsWith('https://wa.me/?text=') && text.includes('Balance: Settled\n') && text.includes('Customer: <b>Empty</b>'), text);

    // Without the contacts permission the customer's number is never used.
    signIn(f, employee({ customers: ['view', 'viewBalance'], receipts: ['view'] }));
    html = show(f, 'c_paid');
    f.sandbox.statementSendWhatsApp();
    check('without the contacts permission: the share link, not the number', f.opened[3].url.startsWith('https://wa.me/?text=') && !f.opened[3].url.includes('218912345678') && html.includes('asks who to send it to') && !html.includes('0912345678'));

    // Arabic.
    signIn(f, employee(FULL));
    f.state.language = 'ar';
    html = show(f, 'c_debt');
    f.sandbox.statementSendWhatsApp();
    text = decodeURIComponent(f.opened[4].url.split('text=')[1]);
    const arTop = html.match(/data-statement-figure="balance">([\s\S]*?)<\/div>/)[1];
    check('Arabic: the text in Arabic with the same balance line as the page',
      text.startsWith('البيان: كشف حساب\nالعميل: Omar, "Ltd"\nالتاريخ: ') && text.includes(`الحساب: مدين ${f.sandbox.shellLyd(300)} · ${f.sandbox.shellUsd(60)}`) && text.endsWith('وصولات غير مدفوعة: 1')
      && arTop.includes('>مدين</span>') && arTop.includes(esc(f.sandbox.shellLyd(300))) && arTop.includes(esc(f.sandbox.shellUsd(60))), text);
    check('Arabic text never says "USD"', !/USD/.test(text) && !/USD/.test(html));

    // A blocked pop-up falls back to the same address in this tab (the reminder's flow).
    const g = fixture();
    g.sandbox.window.open = () => null;
    show(g, 'c_paid');
    g.sandbox.statementSendWhatsApp();
    check('a blocked window falls back to this tab', String(g.sandbox.window.location.href).startsWith('https://wa.me/218912345678?text='), String(g.sandbox.window.location.href).slice(0, 50));
    // A name with line breaks or direction marks cannot reshape the message.
    g.state.customers.find(c => c.id === 'c_paid').name = 'Mo\nna‮ evil';
    g.sandbox.window.open = (url) => { g.opened.push({ url }); return {}; };
    g.sandbox.statementSendWhatsApp();
    check('a name cannot add lines or direction marks to the text', decodeURIComponent(g.opened[0].url.split('text=')[1]).split('\n')[1] === 'Customer: Mo na evil');
  }

  // ---- 10. sign-out, modes, and the file's own rules ------------------------------------------------------------
  {
    const f = fixture();
    show(f, 'c_debt');
    f.sandbox.statementSearch('abc');
    f.sandbox.statementSetFrom(dayKey(2));
    f.sandbox.statementSetTo(dayKey(9));
    f.sandbox.trackingReset();
    check('sign-out clears the customer, the search and the period', f.run('_statementCustomerId') === '' && JSON.stringify(f.run('_statement')) === '{"search":"","from":"","to":"","forId":""}', JSON.stringify(f.run('_statement')));

    // Local mode and server mode draw the same page from `state`, with no request (the sandbox's fetch throws).
    const local = show(f, 'c_company');
    f.sandbox.isServerModeEnabled = () => true;
    f.state.serverMode = true;
    check('server mode draws the same page as local mode', show(f, 'c_company') === local && local.includes('data-statement="customer"'));

    // The screen only reads.
    const g = fixture();
    const snapshot = () => JSON.stringify([g.state.receipts, g.state.ads, g.state.customers, g.state.pages]);
    const before = snapshot();
    for (const id of [...MONEY_CUSTOMERS, 'c"q', '']) { show(g, id); g.sandbox.statementSendWhatsApp(); g.sandbox.statementDownloadCsv(); }
    check('drawing, sending and downloading change no record', snapshot() === before);
    check('the view is reached through the tracking dispatcher', (() => { g.run("_statementCustomerId = 'c_paid'"); return g.sandbox.renderTrackingView('statement').includes('data-statement="customer"'); })());

    // Source rules.
    const code = SOURCE.split('\n').filter(line => !/^\s*\/\//.test(line)).join('\n');
    check('source: no toLocaleString, timers or browser boxes', !/toLocaleString|setInterval|\balert\(|\bconfirm\(|\bprompt\(/.test(code));
    check('source: amounts only through the shell writers', !/\.toFixed\(/.test(code.split('\n').filter(line => !/csv/i.test(line)).join('\n')) && !/\$\$\{/.test(code));
    // The texts themselves: quoted pieces, and template pieces without their ${...} expressions.
    const texts = [...code.matchAll(/'(?:[^'\\\n]|\\.)*'|`(?:[^`\\]|\\.)*`/g)].map(m => m[0].replace(/\$\{[^}]*\}/g, ''));
    check('source: no Arabic text with "USD" in it', texts.some(text => /[؀-ۿ]/.test(text)) && texts.every(text => !(/[؀-ۿ]/.test(text) && /USD/.test(text))));
    const inputs = code.match(/<(input|select|textarea)\b[^>]*>/g) || [];
    check('source: every input has an id', inputs.length === 3 && inputs.every(tag => /\sid="statement-[a-z]+"/.test(tag)), inputs.join(' '));
    const handlers = [...code.matchAll(/on(?:click|input|change)="([^"]*)"/g)].map(m => m[1]);
    check('source: handlers call one function with this.value, this.dataset.recordId or nothing',
      handlers.length > 0 && handlers.every(h => /^(statement[A-Za-z]+|openReceiptRecord|printCurrentPage)\((this\.value|this\.dataset\.recordId)?\)$/.test(h)), handlers.join(' ; '));
    check('source: it never writes records or asks the server', !/saveState|apiJson|fetch\(|state\.(receipts|ads|customers|pages)\b\s*=|\.push\(\s*\{[^}]*customerId/.test(code));
    const declared = [...SOURCE.matchAll(/^(?:async )?function (\w+)|^(?:let|const) (\w+)/gm)].map(m => m[1] || m[2]);
    check('source: every global is prefixed', declared.every(name => /^(statement[A-Z]\w*|renderStatementView|_statement(?:[A-Z]\w*)?|STATEMENT_[A-Z_]+)$/.test(name)), declared.join());
    const startup = JSON.parse(fs.readFileSync(path.join(root, 'src/manifest.json'), 'utf8'));
    const others = [...startup.files, ...Object.values(startup.lazy).flat()].filter(file => file !== '12g-statement.js').map(file => src(file)).join('\n');
    const clash = declared.filter(name => new RegExp(`^(?:async )?function ${name}\\b|^(?:let|const|var) ${name}\\b`, 'm').test(others));
    check('source: no name clashes with another file', clash.length === 0, clash.join());
  }

  if (failed) { console.error(`${failed} check(s) failed`); process.exit(1); }
  console.log('all ok');
})().catch(error => { console.error(error); process.exit(1); });
