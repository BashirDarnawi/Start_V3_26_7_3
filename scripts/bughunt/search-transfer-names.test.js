// Bughunt f17: the stamped names are read where a role without the customers
// permission needs them. The server stamps customerName onto ads and
// toCustomerName onto receipt transfer rows so such a role still sees who a
// record is for. The Ads search and both Transfer History readers ignored the
// stamp. Authoritative src/ fragments in a VM; no network, no generated bundles.
const loadBrowserSource = require('../helpers/load-browser-source.js');

let failed = 0;
function check(name, ok, detail) {
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : `  (${detail})`}`);
  if (!ok) failed += 1;
}

const f = loadBrowserSource();
const { sandbox, state, run } = f;

// A DOM element whose textContent -> innerHTML escapes like a browser, so
// Security.escapeHtml works, and whose appended children can be read back.
const appended = [];
const htmlEscape = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
sandbox.document.createElement = () => {
  const el = {
    style: {}, dataset: {}, classList: { add() {}, remove() {}, toggle() {} },
    setAttribute() {}, getAttribute() { return null; }, addEventListener() {}, remove() {},
    querySelector() { return null; }, querySelectorAll() { return []; }, appendChild() {},
    firstElementChild: null, innerHTML: ''
  };
  Object.defineProperty(el, 'textContent', { set(v) { el.innerHTML = htmlEscape(v); }, get() { return ''; } });
  return el;
};
sandbox.document.body.appendChild = node => appended.push(node);
sandbox.decorateAppModalPanel = () => {};
sandbox.updateUrlParams = () => {};

// A role with ads/receipts access and no customers permission: nothing in state.customers.
state.currentUser = { id: 'emp1', role: 'Employee', permissions: { ads: ['view'], receipts: ['view', 'viewHistory', 'transfer'] } };
state.users = [state.currentUser];
state.customers = [];

// --- src-main-60#1: Ads search reads the stamped customerName the row shows ---
state.ads = [
  { id: 'ad1', customerId: 'c1', customerName: 'Ahmed Salem', createdBy: 'emp1', serialNumber: 'S-1', amountUSD: 10, date: '2026-11-01' },
  { id: 'ad2', customerId: 'c2', customerName: 'Mona Ali', createdBy: 'emp1', serialNumber: 'S-2', amountUSD: 10, date: '2026-11-01' }
];
const search = term => {
  state.adSearch = term;
  return Array.from(run('getFilteredAds()'), ad => ad.id);
};
const listed = search('');
check('no-customers role: both ads are listed', listed.length === 2, JSON.stringify(listed));
let hits = search('Ahmed');
check('no-customers role: searching the shown name finds the ad', JSON.stringify(hits) === '["ad1"]', JSON.stringify(hits));
hits = search('mona');
check('no-customers role: name search is case-insensitive', JSON.stringify(hits) === '["ad2"]', JSON.stringify(hits));

// The live customer name wins when the record is loaded: a stale stamp from
// before a rename must not match, because the row shows the live name.
state.currentUser = { id: 'admin', role: 'Admin', permissions: {} };
state.users = [state.currentUser];
state.customers = [{ id: 'c1', name: 'Ahmed Renamed', createdBy: 'admin' }];
hits = search('Salem');
check('loaded customer: the stale stamp does not match', JSON.stringify(hits) === '[]', JSON.stringify(hits));
hits = search('Renamed');
check('loaded customer: the live name matches', JSON.stringify(hits) === '["ad1"]', JSON.stringify(hits));
hits = search('Mona');
check('customer not loaded beside a loaded one: stamp still matches', JSON.stringify(hits) === '["ad2"]', JSON.stringify(hits));
state.adSearch = '';

// --- src-main-63#5: showReceiptTransferHistory names the stamped recipient ---
state.currentUser = { id: 'emp1', role: 'Employee', permissions: { receipts: ['view', 'viewHistory', 'transfer'] } };
state.users = [state.currentUser];
state.customers = [];
const receipt = {
  id: 'r1', customerId: 'c1', customerName: 'Owner', createdBy: 'emp1', amountLYD: 500, amountUSD: 100, exchangeRate: 5,
  date: '2026-11-01',
  transfers: [
    { toCustomerId: 'cust_9', toCustomerName: 'Ali <b>Ahmed</b>', amountUSD: 25, date: '2026-11-01T12:00:00Z' },
    { toCustomerId: 'cust_old', amountUSD: 5, date: '2026-11-02T12:00:00Z' }
  ]
};
state.receipts = [receipt];
const toasts = [];
sandbox.showNotification = (title, message, type) => toasts.push({ title, message, type });
run("showReceiptTransferHistory('r1')");
const toast = toasts[0] || { message: '' };
check('history toast names the stamped recipient', toast.message.includes('$25.00 to Ali <b>Ahmed</b>'), toast.message);
check('history toast keeps Unknown for an old row with no stamp', toast.message.includes('$5.00 to Unknown'), toast.message);
state.language = 'ar';
toasts.length = 0;
run("showReceiptTransferHistory('r1')");
check('Arabic history toast names the stamped recipient', (toasts[0]?.message || '').includes('إلى Ali <b>Ahmed</b>'), toasts[0]?.message);
check('Arabic history toast keeps غير معروف for an unstamped row', (toasts[0]?.message || '').includes('إلى غير معروف'), toasts[0]?.message);
state.language = 'en';
// The live name still wins for a role that loads the customer.
state.customers = [{ id: 'cust_9', name: 'Ali Live', createdBy: 'emp1' }];
toasts.length = 0;
run("showReceiptTransferHistory('r1')");
check('history toast prefers the live customer name', (toasts[0]?.message || '').includes('$25.00 to Ali Live'), toasts[0]?.message);
state.customers = [];

// --- src-main-69#8: the Transfer Receipt Balance modal history list ---
function renderTransferModal() {
  appended.length = 0;
  state.activeModal = 'receipt-transfer';
  state.modalData = receipt;
  run('renderModal()');
  return appended.map(node => node.innerHTML).join('');
}
let html = renderTransferModal();
check('transfer modal rendered its history list', html.includes('Transfer History'), html.slice(0, 120));
check('transfer modal history names the stamped recipient (escaped)', html.includes('→ Ali &lt;b&gt;Ahmed&lt;/b&gt;'), (html.match(/\$25\.00[^<]*/) || [''])[0]);
check('transfer modal never injects the raw stamped HTML', !html.includes('Ali <b>Ahmed</b>'), 'raw <b> found');
check('transfer modal keeps Unknown for an unstamped row', html.includes('$5.00 → Unknown'), (html.match(/\$5\.00[^<]*/) || [''])[0]);
state.customers = [{ id: 'cust_9', name: 'Ali Live', createdBy: 'emp1' }];
html = renderTransferModal();
check('transfer modal prefers the live customer name', html.includes('$25.00 → Ali Live'), (html.match(/\$25\.00[^<]*/) || [''])[0]);
state.activeModal = null;

if (failed) {
  console.error(`\n${failed} check(s) failed`);
  process.exit(1);
}
console.log('\nAll search/transfer-name checks passed');
