// CUSTOMER STATEMENT (view `statement`, lazy, admin-tools.js): one customer's all-time totals, exactly as
// the customer card gives them, above that customer's receipts and ads in date order. For staff; they
// print it, download the rows or send a short summary on WhatsApp.
//
// The screen only reads. The totals are getCustomerStats + customerBalanceView, the card's own two
// functions. A row shows that one record's own amounts. Rows are never added up here, so there are no
// period sums: a sum of rows is not the card's total (money moved to another customer, company funding
// and canceled receipts all sit between the two) and would be a second, different calculation.
//
// There is NO running balance column, on purpose. A balance "after this row" would have to be
// getCustomerStats over the records up to that row. getCustomerStats needs the index's
// committedUSDByReceiptId for those records, and only buildCustomerStatsIndex() builds that map, always
// from all of state.ads. Leaving the map out makes getCustomerStats ask getDeliveryReceiptDueUsage,
// which reads all of state.ads too: an ad written later would cancel an earlier unpaid receipt's debt
// before the ad's own charge is counted, so the rows in between would show a wrong balance. Nothing
// approximate is shown instead.

// search: the picker's box. from / to: the period ("YYYY-MM-DD" or ''). forId: the customer the period
// was chosen for, so another customer starts with every date.
let _statement = { search: '', from: '', to: '', forId: '' };
// The picker's list is drawn again after a pause in typing (the delay the other search boxes use).
let _statementSearchTimer = null;
// The period boxes: when a key was last pressed in each, and whether a day typed there waits to be applied.
let _statementTyping = { from: { keyAt: 0, typed: false }, to: { keyAt: 0, typed: false } };
const STATEMENT_PICKER_LIMIT = 50;
const STATEMENT_SEARCH_WAIT_MS = 80;

// Sign-out (trackingReset): the next account starts with no customer, search or period.
function statementReset() {
  clearTimeout(_statementSearchTimer);
  _statementSearchTimer = null;
  _statement = { search: '', from: '', to: '', forId: '' };
  _statementTyping = { from: { keyAt: 0, typed: false }, to: { keyAt: 0, typed: false } };
  _statementCustomerId = '';
}

// The page shows balances and receipts, so it needs both screens and the balance permission.
function statementCanOpen() {
  return shellCanOpen('customers') && shellCanOpen('receipts') && (isCurrentUserAdmin() || can('customers', 'viewBalance'));
}

// The chosen customer, only while this person may see that customer.
function statementCustomer() {
  const id = String(_statementCustomerId || '');
  if (!id) return null;
  return getCustomersVisibleToCurrentUser().find(customer => String(customer?.id || '') === id) || null;
}

// The balance in the customer card's words (shellCustomerRow): Owes / Credit / Settled by
// customerBalanceView. `text` is the one line the WhatsApp message repeats.
function statementBalance(stats) {
  const view = customerBalanceView(stats);
  const word = view.sign < 0 ? shellText('Owes', 'مدين') : view.sign > 0 ? shellText('Credit', 'رصيد') : shellText('Settled', 'مسدَّد');
  const lyd = view.sign ? shellLyd(view.lyd) : '';
  const usd = view.sign ? shellUsd(view.usd) : '';
  return { sign: view.sign, word, lyd, usd, tone: view.sign < 0 ? 'rose' : view.sign > 0 ? 'blue' : 'slate', text: view.sign ? `${word} ${lyd} · ${usd}` : word };
}

// Unpaid receipts that are still a debt, as the Office alert counts them for its "Unpaid receipts of
// this customer" (its button opens this page). A delivery the driver canceled keeps Not Paid but owes
// nothing (getReceiptDebtType, which also leaves out a transferred-in receipt), and neither does a
// receipt the company covered in full, which keeps Not Paid too (the dashboard's and the month close's
// rule: only a receipt with coverage fields can be settled that way). Counting them put "Unpaid
// receipts: 1" beside "Settled" on the page and in the WhatsApp text. An old receipt with no amount
// stays counted: an unknown amount is not zero.
// The receipts the customer still owes on: Collect's own rule (shellReceiptOwed), so the two never disagree.
function statementUnpaidCount(receipts) {
  return (Array.isArray(receipts) ? receipts : []).filter(receipt => receipt && shellReceiptOwed(receipt)).length;
}

function statementUnpaidLine(count) {
  return shellText(`Unpaid receipts: ${count}`, `وصولات غير مدفوعة: ${count}`);
}

// A stored amount that is really there: an old row without the field is unknown, not zero.
function statementKnownNumber(value) {
  return value !== null && value !== undefined && value !== '' && typeof value !== 'boolean' && Number.isFinite(Number(value));
}

const STATEMENT_AD_STATUS_TONES = { Pending: 'amber', Paused: 'slate', Completed: 'emerald', Canceled: 'rose', Lost: 'rose', Stopped: 'blue', Active: 'emerald' };

// One receipt as a row: its own amountUSD and shellReceiptLyd, its stored status and its payment state.
// The LYD is kept in cents, as shellLyd shows it: USD x rate (a Sadad or LTT receipt stores no LYD) can
// land on half a cent, which toFixed in the CSV would round the other way (12.325 is 12.33 on the page).
function statementReceiptRow(receipt, usageIndex) {
  const when = receipt.createdAt || receipt.startDate || '';
  const paymentState = getReceiptPaymentState(receipt);
  const payment = { paid: 'Paid', not_paid: 'Not Paid', canceled: 'Canceled', lost: 'Lost' }[paymentState] || 'Unknown';
  const usdKnown = statementKnownNumber(receipt.amountUSD);
  const tags = [];
  if (isTransferInReceipt(receipt)) tags.push({ en: 'Transferred in', ar: 'رصيد محوَّل', tone: 'blue' });
  if (String(receipt.receiptType || '') === 'CARRIED_BALANCE') tags.push({ en: 'Existing balance', ar: 'رصيد سابق', tone: 'amber' });
  // The driver brought part of the money: the card counts that cash as paid although the status says Not Paid.
  if (receipt.deliveredAt && String(receipt.paymentResult || '') === 'UNDERPAID') tags.push({ en: 'Underpaid delivery', ar: 'توصيل بدفع ناقص', tone: 'amber' });
  // Money moved on to another customer, by the receipt card's own reader.
  const transferredUsd = Array.isArray(receipt.transfers) && receipt.transfers.length
    ? Number(getReceiptUsageStats(receipt, usageIndex).transferredUSD) || 0 : 0;
  return {
    kind: 'receipt', id: String(receipt.id || ''), when, time: trackingTime(when), day: trackingDayKey(when),
    reference: shellReceiptNumber(receipt),
    status: String(receipt.status || '').trim() || payment, statusTone: { paid: 'emerald', not_paid: 'amber', lost: 'rose' }[paymentState] || 'slate',
    payment, paymentTone: 'slate', tags, transferredUsd,
    usd: usdKnown ? Number(receipt.amountUSD) : null,
    lyd: usdKnown || Number(receipt.amountLocal) > 0 ? Math.round(shellReceiptLyd(receipt) * 100) / 100 : null
  };
}

// One ad as a row: the charge the card counts for it (getAdSpendUSD / getAdSpendLYD).
function statementAdRow(ad, pageNames) {
  const when = ad.startDate || ad.createdAt || '';
  const paymentState = getAdPaymentState(ad);
  const name = String(ad.metaAdName || '').trim();
  const page = String(pageNames.get(String(ad.pageId || ad.page || '')) || ad.metaPageName || '').trim();
  const serial = String(ad.serialNumber || '').trim();
  const status = String(ad.status || '').trim() || 'Active';  // an empty status is an active ad everywhere in the app
  return {
    kind: 'ad', id: String(ad.id || ''), when, time: trackingTime(when), day: trackingDayKey(when),
    reference: [name, page && page !== name ? page : ''].filter(Boolean).join(' · ') || serial,
    status, statusTone: STATEMENT_AD_STATUS_TONES[status] || 'slate',
    payment: { paid: 'Paid', not_paid: 'Not Paid', wont_pay: "Won't Pay" }[paymentState] || 'Unknown',
    paymentTone: paymentState === 'paid' ? 'emerald' : paymentState === 'not_paid' ? 'rose' : 'slate',
    tags: isMetaAdSetupPending(ad) ? [{ en: 'Needs setup', ar: 'يحتاج إكمال', tone: 'amber' }] : [],
    transferredUsd: 0, usd: getAdSpendUSD(ad), lyd: getAdSpendLYD(ad)
  };
}

// The customer's receipts and ads the card's index holds, oldest first. A record this person may not
// open on its own screen is counted in `hidden`, not listed (the totals include it, as the card's do).
function statementRows(customerId, statsIndex) {
  const id = String(customerId || '');
  const receipts = statsIndex.receiptsByCustomer.get(id) || [];
  const ads = statsIndex.adsByCustomer.get(id) || [];
  const mayReceipts = new Set(getReceiptsVisibleToCurrentUser());
  const mayAds = shellCanOpen('ads') ? new Set(getAdsVisibleToCurrentUser()) : new Set();
  const pageNames = new Map(getPagesVisibleToCurrentUser().map(page => [String(page.id || ''), String(page.name || '')]));
  const rows = [];
  receipts.forEach(receipt => { if (mayReceipts.has(receipt)) rows.push(statementReceiptRow(receipt, statsIndex.usageByReceipt)); });
  ads.forEach(ad => { if (mayAds.has(ad)) rows.push(statementAdRow(ad, pageNames)); });
  rows.forEach((row, index) => { row.order = index; });
  rows.sort((a, b) => (a.time - b.time) || (a.order - b.order));
  return { rows, hidden: receipts.length + ads.length - rows.length };
}

// The rows of the chosen period. A row whose date cannot be read belongs to no period.
function statementPeriod(rows) {
  const from = trackingDayKey(_statement.from);
  const to = trackingDayKey(_statement.to);
  if (!from && !to) return { rows, from, to, filtered: false, backwards: false, undated: 0 };
  const backwards = !!(from && to && from > to);
  let undated = 0;
  const kept = rows.filter(row => {
    if (!row.day) { undated += 1; return false; }
    return !backwards && (!from || row.day >= from) && (!to || row.day <= to);
  });
  return { rows: kept, from, to, filtered: true, backwards, undated };
}

// Where "Send on WhatsApp" opens: the customer's own chat only for a person who may see contacts and
// only with a usable number (the reminder's rule, remindDebtor); '' means WhatsApp asks who to send to.
function statementWhatsAppBase(customer) {
  if (!can('customers', 'viewContacts')) return '';
  const phone = getCustomerPhoneEntries(customer).map(entry => entry.value).find(value => buildWhatsAppLink(value)) || '';  // the first number WhatsApp can open
  if (!phone) return '';
  const digits = String(normalizeCustomerPhoneKey(phone) || '');
  return (digits && !digits.startsWith('0') && digits.length >= 8) ? `https://wa.me/${digits}` : buildWhatsAppLink(phone);
}

// The short text: name, date, the balance line as the page shows it, and the unpaid receipts.
function statementMessage(customer, stats, receipts) {
  const name = _whatsAppShareField(customer?.name || '', 160);
  const day = fmtDay(getTodayDateString());
  const balance = statementBalance(stats).text;
  return [
    shellText('Albayan: account statement', 'البيان: كشف حساب'),
    shellText(`Customer: ${name}`, `العميل: ${name}`),
    shellText(`Date: ${day}`, `التاريخ: ${day}`),
    shellText(`Balance: ${balance}`, `الحساب: ${balance}`),
    statementUnpaidLine(statementUnpaidCount(receipts))
  ].join('\n');
}

// ---------- actions ----------

// Typing redraws only the list, after a pause, as the other search boxes do (swapViewParts): the box
// stays in the page, so its caret, the phone keyboard and the word being typed are not replaced at
// each letter.
function statementSearch(value) {
  _statement.search = String(value || '').slice(0, 200);
  clearTimeout(_statementSearchTimer);
  _statementSearchTimer = setTimeout(() => {
    _statementSearchTimer = null;
    swapViewParts('statement', renderStatementView, ['statement-picker-results']);
  }, STATEMENT_SEARCH_WAIT_MS);
}

// Picking a customer, or going back to the picker, is another page of this view: it opens at its top,
// as a screen reached through navigation does, not at the scroll position of the page it replaced.
function statementPick(customerId) {
  const id = String(customerId || '');
  if (!statementCanOpen() || !getCustomersVisibleToCurrentUser().some(customer => String(customer?.id || '') === id)) return;
  clearTimeout(_statementSearchTimer);
  _statementSearchTimer = null;
  _statementCustomerId = id;
  _statement.search = '';
  requestViewScrollReset();
  render();
}

function statementChange() {
  _statementCustomerId = '';
  requestViewScrollReset();
  render();
}

// Desktop Chrome and Edge send a change for every digit typed into a date box ("0002", "0020", "0202" on
// the way to "2026"), and a draw replaces the box under the typing: the period landed on the year 202, a
// retyped year dropped it, and the second digit of a day went into another part of the box. As in the
// Daily summary (src/12f-today.js), a day typed in a period box is applied on Enter or when the box is
// left; one picked from the calendar (no key just before) at once.
const STATEMENT_KEY_MS = 1000;

function statementSetPeriodDay(which, value, done = false) {
  const typing = _statementTyping[which];
  const box = document.getElementById(`statement-${which}`);
  if (!done && box && document.activeElement === box && Date.now() - typing.keyAt < STATEMENT_KEY_MS) {
    typing.typed = true;
    return;
  }
  typing.typed = false;
  const raw = String(value === null || value === undefined ? '' : value).trim();
  // An emptied box is no limit. A year before 1900 is a year still being typed, not a day: like any value
  // that is no day, it leaves the period as it was.
  const key = /^\d{4}-\d{2}-\d{2}$/.test(raw) && raw >= '1900' ? trackingDayKey(raw) : '';
  if (key || !raw) _statement[which] = key;
  render();
  // render() leaves typed text alone where the drawn value did not change: put the period's day back.
  const drawn = document.getElementById(`statement-${which}`);
  if (drawn && drawn.value !== _statement[which]) drawn.value = _statement[which];
}

function statementSetFrom(value) {
  statementSetPeriodDay('from', value);
}

function statementSetTo(value) {
  statementSetPeriodDay('to', value);
}

// A period box's keys: Enter applies what was typed; any other key marks the change it causes as typing.
function statementPeriodKey(which, key, value) {
  if (which !== 'from' && which !== 'to') return;
  if (key === 'Enter') statementSetPeriodDay(which, value, true);
  else _statementTyping[which].keyAt = Date.now();
}

// Leaving a period box applies what was typed in it. Checked a moment later: the window losing focus, or a
// redraw replacing the box, blurs it too, and then the box (or its new copy) still has the focus.
function statementPeriodLeave(which) {
  if ((which !== 'from' && which !== 'to') || !_statementTyping[which].typed) return;
  setTimeout(() => {
    const box = document.getElementById(`statement-${which}`);
    if (!_statementTyping[which].typed || (box && document.activeElement === box)) return;
    if (box) statementSetPeriodDay(which, box.value, true);
    else _statementTyping[which].typed = false;
  }, 0);
}

function statementClearPeriod() {
  _statement.from = '';
  _statement.to = '';
  render();
}

// Opens one ad in the Ads list the way the search palette does: the list searched for that ad, every
// other filter dropped. Only an ad this person may see there.
function statementOpenAd(adId) {
  const id = String(adId || '');
  const ad = id && shellCanOpen('ads') ? getAdsVisibleToCurrentUser().find(item => String(item?.id || '') === id) : null;
  if (!ad) {
    showNotification(shellText('Cannot open this ad', 'تعذر فتح الإعلان'), shellText('You do not have permission to view this ad.', 'لا تملك صلاحية عرض هذا الإعلان.'), 'error');
    return false;
  }
  state.adSearch = id;
  state.adFilters = { status: 'all', payment: 'all', page: 'all' };
  state.adReceiptFilter = '';
  navigateTo('ads');
  return true;
}

// The rows on the screen as a file. Like the app's other exports: English headings, stored words,
// plain numbers, the day as YYYY-MM-DD.
function statementDownloadCsv() {
  const customer = statementCanOpen() ? statementCustomer() : null;
  if (!customer || !can('receipts', 'export')) {
    showNotification(shellText('Access Denied', 'تم رفض الوصول'), shellText('Downloading a statement needs the receipt export permission.', 'تنزيل كشف الحساب يحتاج صلاحية تصدير الوصولات.'), 'error');
    return;
  }
  const period = statementPeriod(statementRows(customer.id, buildCustomerStatsIndex()).rows);
  const csvAmount = value => (value === null ? '' : (Number(value) || 0).toFixed(2));
  let csv = 'Customer,Date,Kind,Reference,Status,Payment,Amount USD,Amount LYD,Transferred out USD,Note\n';
  period.rows.forEach(row => {
    csv += [
      csvCell(customer.name || ''), csvCell(row.day), row.kind === 'receipt' ? 'Receipt' : 'Ad', csvCell(row.reference), csvCell(row.status), csvCell(row.payment),
      csvAmount(row.usd), csvAmount(row.lyd), row.transferredUsd > 0 ? csvAmount(row.transferredUsd) : '', csvCell(row.tags.map(tag => tag.en).join('; '))
    ].join(',') + '\n';
  });
  // The BOM lets Excel read Arabic names; downloadFile says false where a download cannot start.
  if (!downloadFile('﻿' + csv, `statement-${getTodayDateString()}.csv`, 'text/csv;charset=utf-8')) return;
  showNotification(shellText('Export Complete', 'اكتمل التصدير'), shellText('Statement downloaded', 'تم تنزيل كشف الحساب'), 'success');
}

// The reminder's flow (remindDebtor): open WhatsApp with the text ready; the person presses send.
function statementSendWhatsApp() {
  const customer = statementCanOpen() ? statementCustomer() : null;
  if (!customer) return;
  const statsIndex = buildCustomerStatsIndex();
  const message = statementMessage(customer, getCustomerStats(customer.id, statsIndex), statsIndex.receiptsByCustomer.get(String(customer.id)) || []);
  const base = statementWhatsAppBase(customer);
  const url = base ? `${base}${base.includes('?') ? '&' : '?'}text=${encodeURIComponent(message)}` : buildWhatsAppShareLink(message);
  if (!url) return;
  // No 'noopener' (it makes open() null); the packaged app hands _blank to the system.
  const opened = window.open(url, '_blank');
  if (opened) { try { opened.opener = null; } catch (_) {} } else if (!isPackagedMobileApp()) { try { window.location.href = url; } catch (_) {} }
  showNotification(shellText('WhatsApp opened', 'تم فتح واتساب'),
    base ? shellText('The statement text is ready to send to the customer.', 'نص الكشف جاهز للإرسال إلى العميل.') : shellText('Choose who to send the statement text to.', 'اختر من تُرسل إليه نص الكشف.'), 'success');
}

// ---------- drawing ----------

function statementNoAccess() {
  return `<div class="hub-shell"><div class="hub-card p-8 text-center"><i data-lucide="lock" class="w-10 h-10 mx-auto text-slate-300 mb-3"></i><p class="font-bold text-slate-800 dark:text-white">${shellText('No access', 'لا توجد صلاحية')}</p><p class="text-sm text-slate-500 mt-1">${shellText('A customer statement needs the customers, receipts and customer-balance permissions.', 'كشف حساب العميل يحتاج صلاحيات العملاء والوصولات وأرصدة العملاء.')}</p></div></div>`;
}

// Which customer? A search box and the matching customers. The number is the one the Customers screen
// gives each customer in its usual order (newest first, nothing filtered). That order reads only each
// customer's own dates, so no stats index is built (getFilteredCustomers builds none for it either):
// the list is drawn again after each pause in typing. Only #statement-picker-results is swapped then.
function statementRenderPicker() {
  const isAr = state.language === 'ar';
  const canContacts = can('customers', 'viewContacts');
  const ordered = getCustomersVisibleToCurrentUser()
    .map(customer => ({ customer, value: getCustomerSortValue(customer, 'newest') }))
    .sort((a, b) => b.value - a.value)
    .map(item => item.customer);
  const numberOf = new Map(ordered.map((customer, index) => [customer, ordered.length - index]));
  const term = foldSearchText(_statement.search).trim();
  const matches = !term ? ordered : ordered.filter(customer =>
    foldSearchText(customer.name).includes(term)
    || (canContacts && getCustomerPhoneEntries(customer).some(entry => foldSearchText(entry.value).includes(term) || customerPhoneMatchesSearch(term, entry.value))));
  const listed = matches.slice(0, STATEMENT_PICKER_LIMIT);
  const row = customer => {
    const phone = canContacts ? (getCustomerPhoneEntries(customer).map(entry => entry.value).find(Boolean) || '') : '';
    return `
        <button type="button" data-record-id="${shellEsc(customer.id)}" onclick="statementPick(this.dataset.recordId)" class="hub-card hub-row w-full flex items-center gap-3 p-3.5 text-start touch-target">
          <span class="w-11 h-11 rounded-full bg-blue-50 text-blue-700 dark:bg-blue-900/30 dark:text-blue-300 flex items-center justify-center font-bold flex-shrink-0">${shellEsc(shellInitial(customer.name))}</span>
          <span class="flex-1 min-w-0"><span class="block truncate text-sm font-bold text-slate-900 dark:text-white">${shellEsc(customer.name || '')}</span><span class="block truncate text-[11px] text-slate-500"><bdi>#${numberOf.get(customer)}</bdi>${phone ? ` · <bdi dir="ltr">${shellEsc(phone)}</bdi>` : ''}</span></span>
          <i data-lucide="${isAr ? 'chevron-left' : 'chevron-right'}" class="w-4 h-4 text-slate-400"></i>
        </button>`;
  };
  const empty = ordered.length
    ? shellText('No customer matches this search.', 'لا يوجد عميل يطابق هذا البحث.')
    : shellText('No customers yet.', 'لا يوجد عملاء بعد.');
  return `
    <div class="hub-shell" dir="${isAr ? 'rtl' : 'ltr'}" data-statement="picker">
      ${hubPageHeader(shellText('Statement', 'كشف حساب'), { backTo: 'customers' })}
      <div class="hub-card p-4 mb-4">
        <label for="statement-search" class="block text-sm font-bold text-slate-900 dark:text-white mb-2">${shellText('Which customer?', 'أي عميل؟')}</label>
        <input type="search" id="statement-search" value="${shellEsc(_statement.search)}" oninput="statementSearch(this.value)" autocomplete="off" class="glass-input w-full px-3 py-2.5 rounded-xl" placeholder="${canContacts ? shellText('Search by name or phone...', 'ابحث بالاسم أو الهاتف...') : shellText('Search by name...', 'ابحث بالاسم...')}" />
      </div>
      <div id="statement-picker-results">
      ${listed.length ? `<div class="space-y-2">${listed.map(row).join('')}</div>` : `<div class="hub-card p-8 text-center"><i data-lucide="users" class="w-10 h-10 mx-auto text-slate-300 mb-3"></i><p class="font-bold text-slate-800 dark:text-white">${empty}</p></div>`}
      ${matches.length > listed.length ? `<p class="text-xs text-slate-500 text-center mt-3">${shellText(`Showing the first ${listed.length} of ${matches.length}. Type a name to narrow the list.`, `تُعرض أول ${listed.length} من ${matches.length}. اكتب اسماً لتضييق القائمة.`)}</p>` : ''}
      </div>
    </div>`;
}

// The day drawn is row.day, the calendar day the period filter and the CSV use. fmtDay of the stored
// value would read a plain day saved as midnight UTC (the ad form's start day) as the evening before on
// a device west of UTC. A row with no readable day is "No date", as the period filter treats it.
function statementRenderRow(row, canOpenAds) {
  const receipt = row.kind === 'receipt';
  const day = (row.day ? fmtDay(row.day) : '') || shellText('No date', 'بدون تاريخ');
  const kind = receipt ? shellText('Receipt', 'وصل') : shellText('Ad', 'إعلان');
  const reference = receipt
    ? (row.reference ? `<bdi>#${shellEsc(row.reference)}</bdi>` : `<span class="font-normal text-slate-500">${shellText('no number', 'بدون رقم')}</span>`)
    : (row.reference ? `<bdi>${shellEsc(row.reference)}</bdi>` : '');
  const pills = shellPill(shellEsc(trStatus(row.status)), row.statusTone)
    + (row.payment !== row.status ? shellPill(shellEsc(trStatus(row.payment)), row.paymentTone) : '')
    + row.tags.map(tag => shellPill(shellText(tag.en, tag.ar), tag.tone)).join('');
  const unknown = `<span class="font-normal text-slate-500">${shellText('not recorded', 'غير مسجَّل')}</span>`;
  const open = receipt
    ? `<button type="button" class="management-button" data-record-id="${shellEsc(row.id)}" onclick="openReceiptRecord(this.dataset.recordId)">${shellText('Open', 'فتح')}</button>`
    : (canOpenAds ? `<button type="button" class="management-button" data-record-id="${shellEsc(row.id)}" onclick="statementOpenAd(this.dataset.recordId)">${shellText('Open', 'فتح')}</button>` : '');
  return `
            <tr class="border-t border-slate-100 dark:border-slate-800" data-statement-row="${row.kind}" data-record-id="${shellEsc(row.id)}">
              <td class="p-2" style="vertical-align:top">
                <div class="text-[11px] text-slate-500" data-statement-day><bdi>${shellEsc(day)}</bdi></div>
                <div class="font-bold text-slate-900 dark:text-white">${kind} ${reference}</div>
                <div class="mt-1 flex flex-wrap gap-1">${pills}</div>
                ${row.transferredUsd > 0 ? `<div class="mt-1 text-[11px] text-slate-500">${shellText('Transferred', 'المُحوَّل')}: <bdi>${shellEsc(shellUsd(row.transferredUsd))}</bdi></div>` : ''}
              </td>
              <td class="p-2 text-end whitespace-nowrap" style="vertical-align:top">
                <div class="text-[11px] text-slate-500">${receipt ? shellText('Receipt value', 'قيمة الوصل') : shellText('Ad charge', 'تكلفة الإعلان')}</div>
                <div class="font-bold text-slate-900 dark:text-white" data-statement-lyd>${row.lyd === null ? unknown : `<bdi>${shellEsc(shellLyd(row.lyd))}</bdi>`}</div>
                <div class="text-[11px] text-slate-500" data-statement-usd>${row.usd === null ? unknown : `<bdi>${shellEsc(shellUsd(row.usd))}</bdi>`}</div>
                ${open ? `<div class="mt-2">${open}</div>` : ''}
              </td>
            </tr>`;
}

function renderStatementView() {
  if (!statementCanOpen()) return statementNoAccess();
  const customer = statementCustomer();
  if (!customer) return statementRenderPicker();
  const isAr = state.language === 'ar';
  const id = String(customer.id);
  if (_statement.forId !== id) { _statement.forId = id; _statement.from = ''; _statement.to = ''; }

  // The card's own two calls: these figures are the customer card's figures.
  const statsIndex = buildCustomerStatsIndex();
  const stats = getCustomerStats(id, statsIndex);
  const balance = statementBalance(stats);
  const unpaid = statementUnpaidCount(statsIndex.receiptsByCustomer.get(id) || []);
  const all = statementRows(id, statsIndex);
  const period = statementPeriod(all.rows);
  const canOpenAds = shellCanOpen('ads');
  const canFile = !cannotPrintOrDownload();
  const directChat = !!statementWhatsAppBase(customer);
  const today = fmtDay(getTodayDateString());

  const figure = (key, label, main, second) => `<div class="management-figure" data-statement-figure="${key}"><span>${label}</span><strong><bdi>${shellEsc(main)}</bdi></strong>${second ? `<small><bdi>${shellEsc(second)}</bdi></small>` : ''}</div>`;
  const figures = `<div class="management-figure" data-statement-figure="balance"><span>${shellText('Balance', 'الرصيد')}</span><strong>${shellPill(balance.word, balance.tone)}${balance.sign ? ` <bdi>${shellEsc(balance.lyd)}</bdi>` : ''}</strong>${balance.sign ? `<small><bdi>${shellEsc(balance.usd)}</bdi></small>` : ''}</div>`
    + figure('paid', shellText('Total paid', 'إجمالي المدفوع'), shellLyd(stats.totalPaidLYD || 0), shellUsd(stats.totalPaidUSD || 0))
    + figure('charges', shellText('Ad charges', 'تكلفة الإعلانات'), shellLyd(stats.totalSpentLYD || 0), shellUsd(stats.totalSpentUSD || 0))
    + figure('receipt-debt', shellText('Unpaid receipt debt', 'دين وصولات غير مدفوعة'), shellLyd(stats.receiptDebtLYD || 0), shellUsd(stats.receiptDebtUSD || 0))
    // The card shows the company's share in dollars only, and only when there is one.
    + (stats.companyFundedUSD > 0.005 ? figure('company', shellText('Company covered', 'غطته الشركة'), shellUsd(stats.companyFundedUSD), '') : '');

  const count = period.rows.length;
  const total = all.rows.length;
  const periodDays = period.from && period.to ? shellText(`${fmtDay(period.from)} to ${fmtDay(period.to)}`, `من ${fmtDay(period.from)} إلى ${fmtDay(period.to)}`)
    : period.from ? shellText(`from ${fmtDay(period.from)}`, `من ${fmtDay(period.from)}`)
    : shellText(`up to ${fmtDay(period.to)}`, `حتى ${fmtDay(period.to)}`);
  const countLine = period.filtered
    ? shellText(`${count} of ${total} ${total === 1 ? 'row' : 'rows'}, ${periodDays}`, `${count} من ${total} سجل، ${periodDays}`)
    : shellText(`${total} ${total === 1 ? 'row' : 'rows'}, every date`, `${total} سجل، كل التواريخ`);
  const notes = [
    period.backwards ? shellText('The first day is after the last day, so no row fits.', 'اليوم الأول بعد اليوم الأخير، فلا يوجد سجل مطابق.') : '',
    period.undated ? shellText(`${period.undated} ${period.undated === 1 ? 'row has' : 'rows have'} no readable date and cannot be placed in a period.`, `عدد السجلات بدون تاريخ مقروء: ${period.undated}. لا يمكن وضعها في فترة.`) : '',
    all.hidden ? shellText(`${all.hidden} ${all.hidden === 1 ? 'record is' : 'records are'} not listed because you may not open ${all.hidden === 1 ? 'it' : 'them'}. The totals above include ${all.hidden === 1 ? 'it' : 'them'}.`, `سجلات غير معروضة لأنك لا تملك صلاحية فتحها: ${all.hidden}. الإجماليات أعلاه تشملها.`) : ''
  ].filter(Boolean).map(text => `<p class="management-note">${text}</p>`).join('');

  const table = count ? `
        <table class="w-full text-sm" data-statement-table>
          <caption class="sr-only">${shellText('Receipts and ads of this customer, oldest first', 'وصولات وإعلانات هذا العميل، الأقدم أولاً')}</caption>
          <thead>
            <tr class="text-xs text-slate-500">
              <th scope="col" class="p-2 text-start font-semibold">${shellText('Day and record', 'اليوم والسجل')}</th>
              <th scope="col" class="p-2 text-end font-semibold">${shellText('Amount', 'المبلغ')}</th>
            </tr>
          </thead>
          <tbody>${period.rows.map(row => statementRenderRow(row, canOpenAds)).join('')}
          </tbody>
        </table>`
    : `<div class="management-empty"><i data-lucide="scroll-text" class="h-9 w-9"></i><h3>${total ? shellText('Nothing in this period.', 'لا شيء في هذه الفترة.') : shellText('No receipts or ads to list for this customer.', 'لا توجد وصولات أو إعلانات لعرضها لهذا العميل.')}</h3></div>`;

  return `
    <div class="management-workspace hub-shell hub-shell-wide" dir="${isAr ? 'rtl' : 'ltr'}" data-statement="customer">
      ${hubPageHeader(shellText('Statement', 'كشف حساب'), { backTo: 'customers', trailing: `<button type="button" onclick="statementChange()" class="management-button"><i data-lucide="users" class="h-4 w-4" aria-hidden="true"></i>${shellText('Change customer', 'تغيير العميل')}</button>` })}

      <section class="management-card" aria-labelledby="statement-customer-name" data-record-id="${shellEsc(id)}">
        <div class="management-section-heading"><div><h2 id="statement-customer-name">${shellEsc(customer.name || '')}</h2><p>${shellText(`All-time totals, the same as on the customer card, as of ${today}.`, `إجماليات كل الفترات، كما في بطاقة العميل، بتاريخ ${today}.`)}</p></div></div>
        <div class="management-figures">${figures}</div>
        <p class="management-note" data-statement-unpaid>${statementUnpaidLine(unpaid)}</p>
        <div class="no-print mt-4 flex flex-wrap gap-2">
          ${canFile ? `<button type="button" onclick="printCurrentPage()" class="management-button"><i data-lucide="printer" class="h-4 w-4" aria-hidden="true"></i>${shellText('Print', 'طباعة')}</button>` : ''}
          ${canFile && can('receipts', 'export') ? `<button type="button" onclick="statementDownloadCsv()" class="management-button"><i data-lucide="download" class="h-4 w-4" aria-hidden="true"></i>${shellText('Download the rows (CSV)', 'تنزيل السجلات (CSV)')}</button>` : ''}
          <button type="button" onclick="statementSendWhatsApp()" class="management-button is-primary"><i data-lucide="message-circle" class="h-4 w-4" aria-hidden="true"></i>${shellText('Send on WhatsApp', 'إرسال عبر واتساب')}</button>
        </div>
        <p class="management-note no-print">${directChat
          ? shellText('WhatsApp opens the chat with this customer, with a short text: name, date, balance and unpaid receipts.', 'يفتح واتساب محادثة هذا العميل بنص قصير: الاسم والتاريخ والرصيد والوصولات غير المدفوعة.')
          : shellText('WhatsApp opens with a short text (name, date, balance, unpaid receipts) and asks who to send it to.', 'يفتح واتساب بنص قصير (الاسم والتاريخ والرصيد والوصولات غير المدفوعة) ويسألك لمن ترسله.')}</p>
      </section>

      <section class="management-card" aria-labelledby="statement-rows-title">
        <div class="management-section-heading"><div><h2 id="statement-rows-title">${shellText('Receipts and ads', 'الوصولات والإعلانات')}</h2><p data-statement-count>${countLine}</p></div><span class="management-count">${count}</span></div>
        <div class="no-print mb-4 flex flex-wrap items-end gap-3">
          <div><label class="management-field-label" for="statement-from">${shellText('From day', 'من يوم')}</label><input type="date" id="statement-from" value="${shellEsc(period.from)}" onchange="statementSetFrom(this.value)" onkeydown="statementPeriodKey('from', event.key, this.value)" onblur="statementPeriodLeave('from')" class="glass-input px-3 py-2 rounded-lg text-sm" /></div>
          <div><label class="management-field-label" for="statement-to">${shellText('To day', 'إلى يوم')}</label><input type="date" id="statement-to" value="${shellEsc(period.to)}" onchange="statementSetTo(this.value)" onkeydown="statementPeriodKey('to', event.key, this.value)" onblur="statementPeriodLeave('to')" class="glass-input px-3 py-2 rounded-lg text-sm" /></div>
          ${period.filtered ? `<button type="button" onclick="statementClearPeriod()" class="management-button">${shellText('Every date', 'كل التواريخ')}</button>` : ''}
        </div>
        ${notes}
        ${table}
      </section>
    </div>`;
}
