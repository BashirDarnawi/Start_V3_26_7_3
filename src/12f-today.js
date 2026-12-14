// DAILY SUMMARY (view `today`; lazy, admin-tools.js): one calendar day of the office on one screen.
//
// The screen only reads. Every figure is worked out by the function another screen already uses for
// it, called on that day's records, so a number here is the number there:
//   money in     -> the Home card's "Collected this month" rule (shellMonthCollected), for one day
//   new debt     -> the receipt card's "Customer owes" (getReceiptCollectionTarget)
//   ads          -> the Reconciliation screen's start and end days
//   deliveries   -> the Deliveries screen's rows and totals (getDeliveryRows, getDeliveryStats)
//   wallet       -> the Wallet page's rows
// LYD and USD stay side by side and are never added together. A field an old record does not have is
// shown as not recorded, never as zero.

// '' = today, read again at every draw (an open screen moves on at its first draw after midnight). `drawn`
// is the day the last draw showed; `keyAt` is when a key was last pressed in the date box; `typed` says a
// day typed there waits to be applied.
let _today = { day: '', drawn: '', keyAt: 0, typed: false };

function todayReset() {
  _today = { day: '', drawn: '', keyAt: 0, typed: false };
}

// The day on screen: a real calendar day, never after today.
function todayShownDay() {
  const now = getTodayDateString();
  const day = String(_today.day || '');
  return day && trackingDayKey(day) === day && day < now ? day : now;
}

// The day the open screen shows, for its buttons. Nothing redraws at midnight, so "today" drawn before
// midnight is still on screen after it: the download and the day buttons start from the drawn day.
function todayScreenDay() {
  const drawn = String(_today.drawn || '');
  return !_today.day && drawn && trackingDayKey(drawn) === drawn && drawn < getTodayDateString() ? drawn : todayShownDay();
}

// Desktop Chrome and Edge send a change for every digit typed into a date box, and a draw replaces the
// box under the typing (half a year is no day yet; the first digit of "15" is the 1st). A day typed in
// the box is applied on Enter or when the box is left; one picked from the calendar (no key just
// before) at once.
const TODAY_KEY_MS = 1000;

function todaySetDay(value, done = false) {
  const box = document.getElementById('today-day');
  if (!done && box && document.activeElement === box && Date.now() - _today.keyAt < TODAY_KEY_MS) {
    _today.typed = true;
    return;
  }
  _today.typed = false;
  const raw = String(value === null || value === undefined ? '' : value).trim();
  // A year before 1900 is a year still being typed ("0202" on the way to "2025"), not a day.
  const key = /^\d{4}-\d{2}-\d{2}$/.test(raw) && raw >= '1900' ? trackingDayKey(raw) : '';
  // An emptied or unreadable box keeps the day on screen; a day after today is today.
  if (key) _today.day = key < getTodayDateString() ? key : '';
  render();
  // render() leaves typed text alone where the drawn value did not change: put the shown day back.
  const drawnBox = document.getElementById('today-day');
  const shown = todayShownDay();
  if (drawnBox && drawnBox.value !== shown) drawnBox.value = shown;
}

// The date box's keys: Enter applies what was typed; any other key marks the change it causes as typing.
function todayDayKey(key, value) {
  if (key === 'Enter') todaySetDay(value, true);
  else _today.keyAt = Date.now();
}

// Leaving the box applies what was typed in it. Checked a moment later: the window losing focus, or a
// redraw replacing the box, blurs it too, and then the box (or its new copy) still has the focus.
function todayDayLeave() {
  if (!_today.typed) return;
  setTimeout(() => {
    const box = document.getElementById('today-day');
    if (!_today.typed || (box && document.activeElement === box)) return;
    if (box) todaySetDay(box.value, true);
    else _today.typed = false;
  }, 0);
}

function todayShiftDay(days) {
  const next = trackingShiftDay(todayScreenDay(), Number(days) < 0 ? -1 : 1);
  if (next) todaySetDay(next, true);
}

function todayGoToday() {
  _today.day = '';
  render();
}

// Who may see which section. Money in uses the gate of the Home card's "Collected this month"
// (renderAnalyticsView hands can('analytics', 'viewFinancials') to renderManagerHomeHero).
function todayAccess() {
  const receipts = shellCanOpen('receipts');
  return {
    money: receipts && can('analytics', 'viewFinancials'),
    receipts,
    ads: shellCanOpen('ads'),
    deliveries: shellCanOpen('deliveries'),
    wallet: isCurrentUserAdmin()
  };
}

// ---------- the day's records ----------

// When a receipt's money came in: the Home card's own reading.
function todayMoneyDate(receipt) {
  return getReceiptPaidDate(receipt) || receipt.createdAt || receipt.startDate;
}

// Section 1. The same receipts and the same two sums as shellMonthCollected (src/12d-manager-shell.js),
// for one day: adding every day of a month gives the Home card's month (the test proves it).
function todayMoneyIn(day, receipts) {
  const list = Array.isArray(receipts) ? receipts : getReceiptsVisibleToCurrentUser();
  const rows = !day ? [] : list
    .filter(r => r && !isTransferInReceipt(r) && r.receiptType !== 'CARRIED_BALANCE')
    .filter(r => getReceiptPaymentState(r) === 'paid' || (!!r.deliveredAt && String(r.paymentResult || '') === 'UNDERPAID'))
    .filter(r => trackingDayKey(todayMoneyDate(r)) === day)
    .sort((a, b) => trackingTime(todayMoneyDate(a)) - trackingTime(todayMoneyDate(b)));
  return {
    rows,
    lyd: rows.reduce((sum, r) => sum + shellReceiptLyd(r), 0),
    usd: rows.reduce((sum, r) => sum + (Number(r.amountUSD) || 0), 0)
  };
}

// Section 2. Receipts written on the day (createdAt, else startDate: the Receipts screen's date
// filter), split by their state now. "New debt" is the receipt card's own "Customer owes".
function todayReceiptsWritten(day) {
  const rows = !day ? [] : getReceiptsVisibleToCurrentUser()
    .filter(r => r && trackingDayKey(r.createdAt || r.startDate) === day)
    .sort((a, b) => trackingTime(a.createdAt || a.startDate) - trackingTime(b.createdAt || b.startDate));
  const counts = { paid: 0, notPaid: 0, closed: 0, unknown: 0 };
  const unpaid = [];
  rows.forEach(r => {
    const paymentState = getReceiptPaymentState(r);
    if (paymentState === 'paid') counts.paid += 1;
    else if (paymentState === 'not_paid') { counts.notPaid += 1; unpaid.push(r); }
    else if (paymentState === 'canceled' || paymentState === 'lost') counts.closed += 1;
    else counts.unknown += 1;
  });
  // As the Receipts list prices a card: one ads pass, built from every ad on this device (a
  // receipt's money must not change with who is looking), then the unchanged target reader.
  const usage = unpaid.length ? buildReceiptUsageAdIndex(state.ads) : null;
  let owedLyd = 0;
  let owedUsd = 0;
  const debts = unpaid.map(receipt => {
    const target = getReceiptCollectionTarget(receipt, usage.get(String(receipt.id || '')) || []);
    const owes = getReceiptDebtType(receipt) !== 'none' && (target.amountUSD > 0 || target.amountLocal > 0);
    if (owes) {
      owedLyd += Number(target.amountLocal) || 0;
      owedUsd += Number(target.amountUSD) || 0;
    }
    return { receipt, owes, lyd: Number(target.amountLocal) || 0, usd: Number(target.amountUSD) || 0 };
  });
  return { rows, counts, debts, owedCount: debts.filter(d => d.owes).length, owedLyd, owedUsd };
}

// Section 3. Start and end days as the Reconciliation screen reads them. A canceled or lost ad did
// not end on its planned day, so it is not listed as ended (that screen leaves it out too).
function todayAds(day, isToday) {
  const ads = getAdsVisibleToCurrentUser();
  const dayOf = date => (date ? trackingDayKey(date) : '');
  const closed = ad => ['canceled', 'cancelled', 'lost'].includes(String(ad.status || '').trim().toLowerCase());
  const started = !day ? [] : ads.filter(ad => dayOf(getAdReconciliationStartDay(ad)) === day);
  const ended = !day ? [] : ads.filter(ad => !closed(ad) && dayOf(getAdReconciliationTriggerDay(ad)) === day);
  // "Waiting for reconciliation" must be the length of the list its button opens. That screen lists
  // every ad on this device; a person who sees only their own ads would get another number here, so
  // the line is shown with the full ads view only.
  const waiting = isToday && shellCanOpen('reconciliation') && can('ads', 'view')
    ? ads.filter(ad => isAdReadyForReconciliation(ad) && !isAdReconciliationDone(ad)).length
    : null;
  return { started, ended, waiting };
}

// A stored moment as a day: an ISO string on new rows, milliseconds on older ones (a number, or
// the same digits kept as text).
function todayMomentDay(value) {
  if (typeof value === 'number') return value > 0 ? trackingDayKey(value) : '';
  if (typeof value === 'string' && /^\d{11,14}$/.test(value.trim())) return trackingDayKey(Number(value.trim()));
  return trackingDayKey(value);
}

const TODAY_STUCK_HOURS = 72;  // the Deliveries screen's own default for "Check Stuck"

// Section 4. The Deliveries screen's rows. A job counts on the day only while it is still in that
// state: a delivery reopened later is not a delivery of that day.
function todayDeliveries(day, isToday) {
  let rows = getDeliveryRows();
  // A driver's jobs are their own (the server sends only those; local mode holds every job).
  if (isDeliveryRole(state.currentUser?.role)) {
    const me = String(state.currentUser?.id || '');
    rows = rows.filter(d => String(d.deliveryPersonId || '') === me);
  }
  const delivered = !day ? [] : rows.filter(d => d.deliveryStatus === 'Delivered' && todayMomentDay(d.deliveredAt) === day);
  const canceled = !day ? [] : rows.filter(d => d.deliveryStatus === 'Canceled' && todayMomentDay(d.deliveryCancelledAt) === day);
  // Money figures need the permission the Deliveries screen asks for its own money tiles.
  const money = can('deliveries', 'viewStats');
  return {
    delivered, canceled, money,
    dayStats: money && delivered.length ? getDeliveryStats(delivered) : null,
    nowStats: isToday ? getDeliveryStats(rows) : null,
    // "Check Stuck" is for the Admin and the person who assigns drivers: the same people here.
    stuck: isToday && (isCurrentUserAdmin() || currentUserHasPermission('deliveries', 'assign'))
      ? Number(_localStuckDeliveries(TODAY_STUCK_HOURS).stuck_count) || 0
      : null
  };
}

// Section 5. The ledger rows posted on the day. A top-up, its reversal, a hold and its release are
// all rows of the ledger, so one "amount moved" would count the same money more than once: the
// screen gives the number of rows of each kind and lists each row with its own amount.
function todayWallet(day) {
  const rows = !day ? [] : getVisibleRecords(state.walletTransactions)
    .filter(tx => trackingDayKey(tx.createdAt) === day)
    .sort((a, b) => trackingTime(a.createdAt) - trackingTime(b.createdAt));
  const kinds = new Map();
  rows.forEach(tx => { const kind = String(tx.type || ''); kinds.set(kind, (kinds.get(kind) || 0) + 1); });
  return { rows, kinds: Array.from(kinds.entries()) };
}

// ---------- small pieces of the screen ----------

function todayHasNumber(value) {
  return value !== null && value !== undefined && value !== '' && typeof value !== 'boolean' && Number.isFinite(Number(value));
}

// A receipt's own amounts, as text for a row. The dinar amount is shellReceiptLyd (the stored
// amount, else the dollars at the receipt's rate); dollars are shown only when the receipt has them.
function todayReceiptAmounts(receipt) {
  const hasLyd = todayHasNumber(receipt.amountLocal);
  const hasUsd = todayHasNumber(receipt.amountUSD);
  if (!hasLyd && !hasUsd) return [shellText('amount not recorded', 'المبلغ غير مسجّل')];
  const parts = [shellEsc(shellLyd(shellReceiptLyd(receipt)))];
  if (hasUsd) parts.push(shellEsc(shellUsd(Number(receipt.amountUSD))));
  return parts;
}

// How a receipt was paid, as the Ads table reads it: the methods of its split payments, else the
// receipt's own method.
function todayReceiptMethods(receipt) {
  const split = Array.isArray(receipt.payments) ? receipt.payments.map(p => (p && p.method ? String(p.method) : '')).filter(Boolean) : [];
  return split.length ? Array.from(new Set(split)) : (receipt.paymentMethod ? [String(receipt.paymentMethod)] : []);
}

// The customer of a receipt or a delivery job: the visible customer, else the name the record carries.
function todayCustomerName(record, customers) {
  return customers.get(getReceiptCustomerReferenceId(record))?.name || record?.customerName || shellText('Unknown', 'غير معروف');
}

function todayFigure(label, value, note = '') {
  return `<div class="management-figure"><span>${label}</span><strong><bdi>${value}</bdi></strong>${note ? `<small>${note}</small>` : ''}</div>`;
}

// One line of a list. Text and not a button, so the line is printed; only its "Open" is a button.
function todayRow({ attr = '', tone = 'is-info', icon, title, detail = '', action = '' }) {
  return `<li ${attr}><span class="management-attention-count ${tone}"><i data-lucide="${icon}" class="h-4 w-4" aria-hidden="true"></i></span><span class="management-attention-text"><strong>${title}</strong>${detail ? `<span>${detail}</span>` : ''}</span>${action}</li>`;
}

function todayGroup(id, title, rows) {
  return rows.length ? `<h3 class="management-eyebrow" id="today-group-${id}">${title}</h3><ul class="management-attention-list" aria-labelledby="today-group-${id}" data-today-list="${id}">${rows.join('')}</ul>` : '';
}

function todayCard(id, icon, title, sub, trailing, body) {
  return `
      <section class="management-card management-priority-panel" data-today-section="${id}" aria-labelledby="today-${id}-title">
        <div class="management-section-heading"><span class="management-section-icon"><i data-lucide="${icon}" class="h-5 w-5" aria-hidden="true"></i></span><div><h2 id="today-${id}-title">${title}</h2>${sub ? `<p>${sub}</p>` : ''}</div>${trailing}</div>
        ${body}
      </section>`;
}

function todayOpenReceiptButton(receipt) {
  return `<button type="button" class="management-button" data-record-id="${shellEsc(receipt.id)}" onclick="openReceiptRecord(this.dataset.recordId)">${shellText('Open', 'فتح')}</button>`;
}

function todayReceiptNumberHtml(receipt) {
  const number = shellReceiptNumber(receipt);
  return number ? `<bdi>#${shellEsc(number)}</bdi>` : '';
}

// ---------- the five sections: { count: records of the day, now: has a live line, html } ----------

function todayMoneySection(day, customers) {
  const money = todayMoneyIn(day);
  const blank = money.rows.filter(r => !todayHasNumber(r.amountLocal) && !todayHasNumber(r.amountUSD)).length;
  // Dinars with no dollars beside them count in the dinar total only: the dollar total is not the same money.
  const noUsd = money.rows.filter(r => shellReceiptLyd(r) > 0 && !(Number(r.amountUSD) > 0)).length;
  const ownOnly = !can('receipts', 'view');
  const rows = money.rows.map(receipt => {
    const partPaid = getReceiptPaymentState(receipt) !== 'paid';
    const detail = [todayReceiptNumberHtml(receipt), ...todayReceiptAmounts(receipt), ...todayReceiptMethods(receipt).map(method => shellEsc(trMethod(method)))];
    if (partPaid) detail.push(shellText('part paid, collected by the driver', 'مدفوع جزئياً، حصّله السائق'));
    return todayRow({
      attr: `data-today-money="${shellEsc(receipt.id)}"`, tone: partPaid ? 'is-warning' : 'is-ok', icon: 'receipt',
      title: shellEsc(todayCustomerName(receipt, customers)), detail: detail.filter(Boolean).join(' · '), action: todayOpenReceiptButton(receipt)
    });
  });
  const body = !money.rows.length
    ? `<p class="management-note">${shellText('No money came in on this day.', 'لم يُحصَّل أي مبلغ في هذا اليوم.')}</p>`
    : `<div class="management-figures">
          ${todayFigure(shellText('Collected, in dinars', 'المُحصَّل بالدينار'), shellEsc(shellLyd(money.lyd)), shellText(`From ${money.rows.length} ${money.rows.length === 1 ? 'receipt' : 'receipts'}`, `عدد الوصولات: ${money.rows.length}`))}
          ${todayFigure(shellText('Recorded in dollars', 'المسجّل بالدولار'), shellEsc(shellUsd(money.usd)))}
        </div>
        ${blank ? `<p class="management-note" data-today-blank-amounts>${shellText(`Receipts here with no recorded amount: ${blank}. They add nothing to the totals.`, `وصولات هنا بلا مبلغ مسجّل: ${blank}. لا تضيف شيئاً إلى المجموع.`)}</p>` : ''}
        ${noUsd ? `<p class="management-note" data-today-no-usd>${shellText(`Receipts here with no dollar amount: ${noUsd}. They add nothing to the dollar total.`, `وصولات هنا بلا مبلغ بالدولار: ${noUsd}. لا تضيف شيئاً إلى مجموع الدولار.`)}</p>` : ''}
        ${todayGroup('money', shellText('Receipts', 'الوصولات'), rows)}`;
  const sub = shellText('Paid receipts, and cash a driver collected, on the day the money arrived. Transferred and carried-over balances are left out, as on the Home card.', 'الوصولات المدفوعة وما حصّله السائق، في يوم وصول المبلغ. لا تُحسب الأرصدة المحوَّلة أو المرحَّلة، كما في بطاقة الرئيسية.')
    + (ownOnly ? ` ${shellText('Only the receipts you may see are counted.', 'تُحسب الوصولات المسموح لك برؤيتها فقط.')}` : '');
  return { count: money.rows.length, now: false, html: todayCard('money', 'banknote', shellText('Money that came in', 'المبالغ المُحصَّلة'), sub, '', body) };
}

function todayReceiptsSection(day, customers, showTotals) {
  const written = todayReceiptsWritten(day);
  const { counts } = written;
  const rows = written.debts.map(({ receipt, owes, lyd, usd }) => todayRow({
    attr: `data-today-debt="${shellEsc(receipt.id)}"`, tone: 'is-danger', icon: 'receipt',
    title: shellEsc(todayCustomerName(receipt, customers)),
    detail: [todayReceiptNumberHtml(receipt), owes ? `${shellText('Customer owes', 'دين العميل')} ${shellEsc(shellLyd(lyd))}` : '', owes && usd > 0 ? shellEsc(shellUsd(usd)) : ''].filter(Boolean).join(' · '),
    action: todayOpenReceiptButton(receipt)
  }));
  // The total of the cards' debts is a money total: for the people who see money totals on Home.
  // A card with dinars and no dollars (no trusted rate) adds to the dinar total only.
  const owedNoUsd = written.debts.filter(d => d.owes && !(d.usd > 0)).length;
  const owed = showTotals && written.owedCount
    ? `<div class="management-figures" data-today-new-debt>
          ${todayFigure(shellText('Customers owe, in dinars', 'دين العملاء بالدينار'), shellEsc(shellLyd(written.owedLyd)), shellText(`As the receipt cards show, on ${written.owedCount} of ${counts.notPaid}`, `كما تعرضه بطاقات الوصولات، في ${written.owedCount} من ${counts.notPaid}`))}
          ${todayFigure(shellText('Customers owe, in dollars', 'دين العملاء بالدولار'), shellEsc(shellUsd(written.owedUsd)))}
        </div>
        ${owedNoUsd ? `<p class="management-note" data-today-debt-no-usd>${shellText(`Debts here with no dollar amount: ${owedNoUsd}. They add nothing to the dollar total.`, `ديون هنا بلا مبلغ بالدولار: ${owedNoUsd}. لا تضيف شيئاً إلى مجموع الدولار.`)}</p>` : ''}`
    : '';
  const body = !written.rows.length
    ? `<p class="management-note">${shellText('No receipt was written on this day.', 'لم يُكتب أي وصل في هذا اليوم.')}</p>`
    : `<div class="management-figures" data-today-receipt-counts>
          ${todayFigure(shellText('Written', 'المكتوبة'), written.rows.length)}
          ${todayFigure(shellText('Paid', 'مدفوعة'), counts.paid)}
          ${todayFigure(shellText('Not paid', 'غير مدفوعة'), counts.notPaid)}
          ${todayFigure(shellText('Canceled or lost', 'ملغاة أو ضائعة'), counts.closed)}
          ${counts.unknown ? todayFigure(shellText('State not recorded', 'حالة غير مسجّلة'), counts.unknown) : ''}
        </div>
        ${counts.notPaid ? `<h3 class="management-eyebrow" id="today-group-debt">${shellText('New debt', 'دين جديد')}</h3>
        <p class="management-note" data-today-debt-count>${shellText(`Receipts written on this day and still not paid: ${counts.notPaid}.`, `وصولات كُتبت في هذا اليوم وما زالت غير مدفوعة: ${counts.notPaid}.`)}</p>
        ${owed}
        <ul class="management-attention-list" aria-labelledby="today-group-debt" data-today-list="debt">${rows.join('')}</ul>` : ''}`;
  return {
    count: written.rows.length, now: false,
    html: todayCard('receipts', 'receipt', shellText('Receipts written', 'الوصولات المكتوبة'), shellText('Every receipt written on this day, by its state now.', 'كل وصل كُتب في هذا اليوم، بحالته الآن.'), '', body)
  };
}

function todayAdsSection(day, isToday, customers) {
  const ads = todayAds(day, isToday);
  const pages = new Map(getPagesVisibleToCurrentUser().map(page => [String(page.id), page]));
  const row = (ad, kind) => {
    const customer = customers.get(String(ad.customerId || ad.customer || ''))?.name || ad.customerName || '';
    const title = customer || ad.metaAdName || shellText('Unknown', 'غير معروف');
    const page = pages.get(String(ad.pageId || ad.page || ''))?.name || ad.metaPageName || '';
    const detail = [];
    if (ad.metaAdName && ad.metaAdName !== title) detail.push(shellEsc(ad.metaAdName));
    if (page && page !== title) detail.push(`${shellText('Page', 'الصفحة')}: ${shellEsc(page)}`);
    detail.push(shellEsc(trStatus(String(ad.status || 'Active'))));
    return todayRow({ attr: `data-today-ad-${kind}="${shellEsc(ad.id)}"`, tone: kind === 'started' ? 'is-ok' : 'is-info', icon: 'megaphone', title: shellEsc(title), detail: detail.join(' · ') });
  };
  const count = ads.started.length + ads.ended.length;
  const waiting = ads.waiting > 0
    ? `<h3 class="management-eyebrow" id="today-group-ads-now">${shellText('Now', 'الآن')}</h3>
        <ul class="management-attention-list" aria-labelledby="today-group-ads-now"><li data-today-now="reconciliation"><span class="management-attention-count is-info"><bdi>${ads.waiting}</bdi></span><span class="management-attention-text"><strong>${ads.waiting === 1 ? shellText('finished ad is waiting for reconciliation', 'إعلان منتهٍ بانتظار التسوية') : shellText('finished ads are waiting for reconciliation', 'إعلانات منتهية بانتظار التسوية')}</strong></span><button type="button" onclick="navigateTo('reconciliation')" class="management-button">${shellText('Open', 'فتح')}</button></li></ul>`
    : '';
  const body = (count
    ? `<div class="management-figures">
          ${todayFigure(shellText('Started', 'بدأت'), ads.started.length)}
          ${todayFigure(shellText('Ended', 'انتهت'), ads.ended.length)}
        </div>
        ${todayGroup('ads-started', shellText('Started on this day', 'بدأت في هذا اليوم'), ads.started.map(ad => row(ad, 'started')))}
        ${todayGroup('ads-ended', shellText('Ended on this day', 'انتهت في هذا اليوم'), ads.ended.map(ad => row(ad, 'ended')))}`
    : `<p class="management-note">${shellText('No ad started or ended on this day.', 'لم يبدأ أو ينتهِ أي إعلان في هذا اليوم.')}</p>`) + waiting;
  const open = `<button type="button" onclick="navigateTo('ads')" class="management-button">${shellText('Open ads', 'فتح الإعلانات')}</button>`;
  return {
    count, now: ads.waiting > 0,
    html: todayCard('ads', 'megaphone', shellText('Ads', 'الإعلانات'), shellText('Ads that started or ended on this day.', 'الإعلانات التي بدأت أو انتهت في هذا اليوم.'), open, body)
  };
}

function todayDeliveriesSection(day, isToday, customers) {
  const data = todayDeliveries(day, isToday);
  const drivers = new Map(getVisibleRecords(state.users).map(user => [String(user.id), user]));
  const row = (job, kind) => {
    const detail = [todayReceiptNumberHtml(job)];
    const driver = job.deliveryPersonId ? drivers.get(String(job.deliveryPersonId))?.name : '';
    if (driver) detail.push(`${shellText('Driver', 'السائق')}: ${shellEsc(driver)}`);
    // The Deliveries card's own "Collected" figure.
    if (kind === 'delivered' && data.money) detail.push(`${shellText('Collected', 'المُحصَّل')} ${shellEsc(fmtLyd(_getCollectedCashLocal(job)))}`);
    return todayRow({
      attr: `data-today-delivery-${kind}="${shellEsc(job.id)}"`, tone: kind === 'delivered' ? 'is-ok' : 'is-danger', icon: kind === 'delivered' ? 'package-check' : 'x-circle',
      title: shellEsc(todayCustomerName(job, customers)), detail: detail.filter(Boolean).join(' · ')
    });
  };
  const count = data.delivered.length + data.canceled.length;
  const dayMoney = data.dayStats
    ? todayFigure(shellText('Delivery fees collected', 'رسوم التوصيل المُحصَّلة'), shellEsc(fmtLyd(data.dayStats.feesCollectedLYD)))
      + todayFigure(shellText('Cash still with drivers', 'نقد ما زال مع السائقين'), shellEsc(fmtLyd(data.dayStats.driverCashLYD)), shellText(`From ${data.dayStats.heldByDrivers} of this day's deliveries`, `من توصيلات هذا اليوم: ${data.dayStats.heldByDrivers}`))
    : '';
  const now = data.nowStats;
  // The words of the Deliveries screen's own counters and money tiles.
  const nowBlock = !now ? '' : `<h3 class="management-eyebrow" id="today-group-deliveries-now">${shellText('Open jobs now', 'المهام المفتوحة الآن')}</h3>
        <div class="management-figures" data-today-now="deliveries">
          ${todayFigure(shellText('Pending Assignment', 'بانتظار التعيين'), now.pendingAssignment)}
          ${todayFigure(shellText('Pending Delivery', 'بانتظار التوصيل'), now.pendingDelivery)}
          ${todayFigure(shellText('In Progress', 'قيد التوصيل'), now.inProgress)}
          ${data.money ? todayFigure(shellText('Uncollected Value', 'قيمة غير مُحصَّلة'), shellEsc(fmtLyd(now.uncollectedLYD)), shellText('To be collected from customers', 'للتحصيل من العملاء')) : ''}
          ${data.money ? todayFigure(shellText('Driver Cash Value', 'قيمة نقد السائقين'), shellEsc(fmtLyd(now.driverCashLYD)), shellText('To be collected from drivers', 'للتحصيل من السائقين')) : ''}
        </div>
        ${data.stuck > 0 ? `<ul class="management-attention-list" aria-labelledby="today-group-deliveries-now"><li data-today-now="stuck"><span class="management-attention-count is-danger"><bdi>${data.stuck}</bdi></span><span class="management-attention-text"><strong>${data.stuck === 1 ? shellText(`delivery has been in progress for more than ${TODAY_STUCK_HOURS} hours`, `توصيلة قيد التنفيذ منذ أكثر من ${TODAY_STUCK_HOURS} ساعة`) : shellText(`deliveries have been in progress for more than ${TODAY_STUCK_HOURS} hours`, `توصيلات قيد التنفيذ منذ أكثر من ${TODAY_STUCK_HOURS} ساعة`)}</strong></span><button type="button" onclick="navigateTo('deliveries')" class="management-button">${shellText('Open deliveries', 'فتح التوصيل')}</button></li></ul>` : ''}`;
  const hasNow = !!now && (now.pendingAssignment > 0 || now.pendingDelivery > 0 || now.inProgress > 0 || data.stuck > 0);
  const body = (count
    ? `<div class="management-figures">
          ${todayFigure(shellText('Delivered', 'تم التوصيل'), data.delivered.length)}
          ${todayFigure(shellText('Canceled', 'أُلغيت'), data.canceled.length)}
          ${dayMoney}
        </div>
        ${todayGroup('deliveries-delivered', shellText('Delivered on this day', 'تم توصيلها في هذا اليوم'), data.delivered.map(job => row(job, 'delivered')))}
        ${todayGroup('deliveries-canceled', shellText('Canceled on this day', 'أُلغيت في هذا اليوم'), data.canceled.map(job => row(job, 'canceled')))}`
    : `<p class="management-note">${shellText('No delivery was completed or canceled on this day.', 'لم يتم توصيل أو إلغاء أي توصيلة في هذا اليوم.')}</p>`) + nowBlock;
  const open = `<button type="button" onclick="navigateTo('deliveries')" class="management-button">${shellText('Open deliveries', 'فتح التوصيل')}</button>`;
  return {
    count, now: hasNow,
    html: todayCard('deliveries', 'truck', shellText('Deliveries', 'التوصيل'), shellText('Jobs delivered or canceled on this day.', 'المهام التي تم توصيلها أو إلغاؤها في هذا اليوم.'), open, body)
  };
}

const TODAY_WALLET_ROWS = 20;

function todayWalletSection(day) {
  const wallet = todayWallet(day);
  const isAr = state.language === 'ar';
  const users = new Map(getVisibleRecords(state.users).map(user => [String(user.id), user]));
  const who = id => (!id || id === 'system' ? shellText('System', 'النظام') : (users.get(String(id))?.name || users.get(String(id))?.email || String(id)));
  const kindName = kind => walletTxLabel(kind, isAr) || shellText('Entry', 'قيد');
  // The Wallet page's own writer where it is loaded; the ledger's writer otherwise.
  const amountOf = tx => {
    if (tx.amountMinor == null && tx.amount == null) return shellText('amount not recorded', 'المبلغ غير مسجّل');
    const minor = walletTxAmountMinor(tx);
    const currency = walletTxCurrency(tx);
    return typeof walletShow === 'function' ? walletShow(minor, currency) : walletFormatMinor(minor, currency);
  };
  const rows = wallet.rows.slice(0, TODAY_WALLET_ROWS).map(tx => todayRow({
    attr: `data-today-wallet="${shellEsc(tx.id)}"`, tone: 'is-info', icon: 'wallet',
    title: `${shellEsc(kindName(String(tx.type || '')))}: ${shellEsc(amountOf(tx))}`,
    detail: [`<bdi>${shellEsc(who(tx.fromUserId))}</bdi> ${isAr ? '←' : '→'} <bdi>${shellEsc(who(tx.toUserId))}</bdi>`, tx.createdAt ? `<bdi>${shellEsc(fmtDay(tx.createdAt, true))}</bdi>` : ''].filter(Boolean).join(' · ')
  }));
  const more = wallet.rows.length - rows.length;
  const body = !wallet.rows.length
    ? `<p class="management-note">${shellText('No wallet entry was posted on this day.', 'لم يُسجَّل أي قيد في المحفظة في هذا اليوم.')}</p>`
    : `<div class="management-figures" data-today-wallet-kinds>
          ${todayFigure(shellText('Entries', 'القيود'), wallet.rows.length)}
          ${wallet.kinds.map(([kind, count]) => todayFigure(shellEsc(kindName(kind)), count)).join('')}
        </div>
        ${todayGroup('wallet', shellText('Entries', 'القيود'), rows)}
        ${more > 0 ? `<p class="management-note">${shellText(`${more} more ${more === 1 ? 'entry is' : 'entries are'} in the Wallet.`, `قيود أخرى في المحفظة: ${more}.`)}</p>` : ''}`;
  const open = `<button type="button" onclick="navigateTo('wallet')" class="management-button">${shellText('Open wallet', 'فتح المحفظة')}</button>`;
  return {
    count: wallet.rows.length, now: false,
    html: todayCard('wallet', 'wallet', shellText('Wallet', 'المحفظة'), shellText('Wallet entries posted on this day. Each amount is listed on its own; currencies are never added together.', 'قيود المحفظة المسجّلة في هذا اليوم. يُعرض كل مبلغ وحده، ولا تُجمع العملات معاً.'), open, body)
  };
}

// ---------- the screen ----------

function renderTodayView() {
  const isAr = state.language === 'ar';
  const access = todayAccess();
  if (!access.money && !access.receipts && !access.ads && !access.deliveries && !access.wallet) {
    return `<div class="hub-shell"><div class="hub-card p-8 text-center"><i data-lucide="lock" class="w-10 h-10 mx-auto text-slate-300 mb-3"></i><p class="font-bold text-slate-800 dark:text-white">${shellText('No access', 'لا توجد صلاحية')}</p><p class="text-sm text-slate-500 mt-1">${shellText('The daily summary needs permission to see receipts.', 'ملخص اليوم يحتاج صلاحية عرض الوصولات.')}</p></div></div>`;
  }
  const now = getTodayDateString();
  const day = todayShownDay();
  _today.drawn = day;
  const isToday = day === now;
  const customers = new Map(getCustomersVisibleToCurrentUser().map(customer => [String(customer.id), customer]));
  // Money and receipts lead; ads, deliveries and the wallet sit beside them on a wide screen.
  const main = [
    access.money ? todayMoneySection(day, customers) : null,
    access.receipts ? todayReceiptsSection(day, customers, access.money) : null
  ].filter(Boolean);
  const side = [
    access.ads ? todayAdsSection(day, isToday, customers) : null,
    access.deliveries ? todayDeliveriesSection(day, isToday, customers) : null,
    access.wallet ? todayWalletSection(day) : null
  ].filter(Boolean);
  const recorded = [...main, ...side].reduce((sum, section) => sum + section.count, 0);
  // A day with nothing on it says so once; a section stays only for what is open right now.
  const shown = list => (recorded ? list : list.filter(section => section.now)).map(section => section.html).join('');
  const mainHtml = shown(main);
  const sideHtml = shown(side);
  const empty = recorded ? '' : `
      <section class="management-card" data-today-empty>
        <div class="management-empty"><i data-lucide="calendar-check" class="h-9 w-9"></i><h3>${shellText('Nothing was recorded on this day.', 'لم يُسجَّل شيء في هذا اليوم.')}</h3><p><bdi>${shellEsc(fmtDay(day))}</bdi></p></div>
      </section>`;
  const sideLabel = shellText('Ads, deliveries and wallet', 'الإعلانات والتوصيل والمحفظة');
  const columns = mainHtml && sideHtml
    ? `<div class="management-control-layout">
        <div class="management-protection-stack">${mainHtml}</div>
        <aside class="management-protection-stack" aria-label="${sideLabel}">${sideHtml}</aside>
      </div>`
    : (mainHtml || sideHtml ? `<div class="management-protection-stack">${mainHtml || sideHtml}</div>` : '');
  // The day buttons keep the width of their words: on a phone they move under the date box instead of being squeezed.
  const keep = 'flex:1 0 auto';
  const canPrint = !cannotPrintOrDownload();
  const canExport = canPrint && access.money && can('receipts', 'export');
  const backTo = isCurrentUserAdmin() ? 'control-center' : shellCanOpen('analytics') ? 'analytics' : 'more';
  return `
    <div class="management-workspace today-workspace" dir="${isAr ? 'rtl' : 'ltr'}" data-today-day="${day}">
      ${hubPageHeader(shellText('Daily summary', 'ملخص اليوم'), { backTo })}
      <section class="management-card" aria-labelledby="today-day-title">
        <div class="management-section-heading"><span class="management-section-icon"><i data-lucide="calendar-check" class="h-5 w-5" aria-hidden="true"></i></span><div><h2 id="today-day-title"><bdi>${shellEsc(fmtDay(day))}</bdi></h2><p>${isToday ? shellText('Today', 'اليوم') : shellText('A day that has passed', 'يوم مضى')}</p></div></div>
        <div class="management-button-row no-print" data-today-controls>
          <label style="flex:3 1 14rem"><span class="sr-only">${shellText('Day to show', 'اليوم المعروض')}</span><input type="date" id="today-day" class="management-input" value="${day}" max="${now}" onchange="todaySetDay(this.value)" onkeydown="todayDayKey(event.key, this.value)" onblur="todayDayLeave()"></label>
          <button type="button" onclick="todayShiftDay(-1)" class="management-button" style="${keep}"><i data-lucide="${isAr ? 'chevron-right' : 'chevron-left'}" class="h-4 w-4" aria-hidden="true"></i>${shellText('Previous day', 'اليوم السابق')}</button>
          <button type="button" onclick="todayShiftDay(1)" class="management-button" style="${keep}" ${isToday ? 'disabled' : ''}>${shellText('Next day', 'اليوم التالي')}<i data-lucide="${isAr ? 'chevron-left' : 'chevron-right'}" class="h-4 w-4" aria-hidden="true"></i></button>
          <button type="button" onclick="todayGoToday()" class="management-button" style="${keep}" ${isToday ? 'disabled' : ''}>${shellText('Today', 'اليوم')}</button>
        </div>
        ${canPrint ? `<div class="management-button-row no-print" data-today-actions>
          <button type="button" onclick="printCurrentPage()" class="management-button"><i data-lucide="printer" class="h-4 w-4" aria-hidden="true"></i>${shellText('Print', 'طباعة')}</button>
          ${canExport ? `<button type="button" onclick="todayExportCsv()" class="management-button"><i data-lucide="download" class="h-4 w-4" aria-hidden="true"></i>${shellText('Download the money list', 'تنزيل قائمة المبالغ')}</button>` : ''}
        </div>` : ''}
      </section>
      ${empty}
      ${columns}
    </div>`;
}

// The day's money-in receipts as a file: the rows of section 1, one line each.
function todayExportCsv() {
  if (!todayAccess().money || !can('receipts', 'export')) {
    showNotification(shellText('Access Denied', 'تم رفض الوصول'), shellText('Downloading this list needs the receipt export permission.', 'تنزيل هذه القائمة يحتاج صلاحية تصدير الوصولات.'), 'error');
    return;
  }
  const day = todayScreenDay();
  const money = todayMoneyIn(day);
  if (!money.rows.length) {
    showNotification(shellText('Nothing to download', 'لا شيء للتنزيل'), shellText('No money came in on this day.', 'لم يُحصَّل أي مبلغ في هذا اليوم.'), 'warning');
    return;
  }
  const customers = new Map(getCustomersVisibleToCurrentUser().map(customer => [String(customer.id), customer]));
  const csvHeader = [shellText('Day', 'اليوم'), shellText('Receipt number', 'رقم الوصل'), shellText('Customer', 'العميل'), shellText('Amount (LYD)', 'المبلغ (د.ل)'), shellText('Amount ($)', 'المبلغ ($)'), shellText('Paid by', 'طريقة الدفع'), shellText('Note', 'ملاحظة')];
  const csvLines = money.rows.map(receipt => {
    // An amount the receipt does not have is an empty cell in the csv, never 0. The LYD is in cents, as
    // the row shows it (shellLyd): USD x rate can land on half a cent (1.70 x 7.25 = 12.325 is 12.33 on
    // the page), which toFixed alone would write as 12.32. The statement's file rounds the same way.
    const known = todayHasNumber(receipt.amountLocal) || todayHasNumber(receipt.amountUSD);
    const csvLyd = known ? (Math.round(shellReceiptLyd(receipt) * 100) / 100).toFixed(2) : '';
    const csvUsd = todayHasNumber(receipt.amountUSD) ? Number(receipt.amountUSD).toFixed(2) : '';
    const csvNote = getReceiptPaymentState(receipt) !== 'paid' ? shellText('part paid, collected by the driver', 'مدفوع جزئياً، حصّله السائق') : '';
    return [day, shellReceiptNumber(receipt), todayCustomerName(receipt, customers), csvLyd, csvUsd, todayReceiptMethods(receipt).map(method => trMethod(method)).join(' + '), csvNote].map(csvCell).join(',');
  });
  const csv = `${csvHeader.map(csvCell).join(',')}\n${csvLines.join('\n')}\n`;
  // BOM: Excel reads the Arabic names. downloadFile says false where a download cannot start.
  if (!downloadFile('\ufeff' + csv, `daily-money-in-${day}.csv`, 'text/csv;charset=utf-8')) return;
  showNotification(shellText('Export Complete', 'اكتمل التصدير'), shellText("The day's money list was downloaded.", 'تم تنزيل قائمة مبالغ اليوم.'), 'success');
}
