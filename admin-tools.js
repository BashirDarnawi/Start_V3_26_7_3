// ==========================================
// ANALYTICS BREAKDOWNS + META PROFIT LEDGER
// ==========================================

const ANALYTICS_PERIOD_COUNTS = Object.freeze({ day: 30, week: 12, month: 12 });
let _analyticsBreakdownState = { metric: '', granularity: 'day', trigger: null };
let _dollarPurchaseTrigger = null;

function analyticsNumber(value, fallback = 0) {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

function analyticsMoney(value, digits = 2) {
  return analyticsNumber(value).toLocaleString('en-US', {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits
  });
}

// Written the one way (DESIGN.md 5.4): "$1,234.50", "1,234.50 LYD", in Arabic "1,234.50 د.ل".
// In Arabic an amount is one piece with its own direction (moneyPiece, 07); this file also runs alone in its tests.
function analyticsPiece(text, rtl) {
  return typeof moneyPiece === 'function' ? moneyPiece(text, rtl) : text;
}
function analyticsUsd(value) {
  const text = analyticsMoney(value);
  return analyticsPiece(text[0] === '-' ? `-$${text.slice(1)}` : `$${text}`);
}
function analyticsLyd(value) {
  const text = analyticsMoney(value);
  if (!(typeof state !== 'undefined' && state.language === 'ar')) return `${text} LYD`;
  return analyticsPiece(`${text[0] === '-' ? analyticsPiece(text) : text} د.ل`, true);
}

function analyticsEscape(value) {
  return Security.escapeHtml(String(value === null || value === undefined ? '' : value));
}

function analyticsDateValue(value) {
  // A stored day (YYYY-MM-DD, or the ad form's same day at T00:00:00.000Z) is local midnight, like the lots and Home.
  const plain = /^(\d{4}-\d{2}-\d{2})(T00:00:00(\.000)?Z)?$/.exec(String(value || ''));
  const day = plain ? `${plain[1]}T00:00:00` : value;
  const time = new Date(day || 0).getTime();
  return Number.isFinite(time) && time > 0 ? time : 0;
}

function analyticsLocalDateISO(value = new Date()) {
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime())) return '';
  const local = new Date(date.getTime() - date.getTimezoneOffset() * 60000);
  return local.toISOString().slice(0, 10);
}

function getAdActualSpendUSD(ad) {
  if (!ad || ad._deleted) return 0;
  const frozenFinalSpend = getFrozenFinalAdSpendUSD(ad);
  if (frozenFinalSpend !== null) return frozenFinalSpend;
  const metaMinor = Number(ad.metaSpendMinor);
  // Meta reports in the ad account's currency; only USD accounts are dollars.
  if (ad.metaAdId && Number.isFinite(metaMinor) && metaMinor >= 0 && String(ad.metaCurrency || 'USD').toUpperCase() === 'USD') {
    return Math.max(0, metaMinor / 100);
  }
  const recorded = Number(ad.spentUSD);
  if (Number.isFinite(recorded) && recorded >= 0) return recorded;
  const status = String(ad.status || '').toLowerCase();
  if (['stopped', 'completed', 'canceled', 'cancelled', 'lost'].includes(status)) {
    return Math.max(0, analyticsNumber(getAdSpendUSD(ad)));
  }
  // An active manual ad has only a planned budget, not verified spend. Treating
  // that plan as cost would overstate expenses and consume dollar inventory.
  return 0;
}

function getAdProfitEventTime(ad) {
  const status = String(ad?.status || ad?.metaEffectiveStatus || '').toLowerCase();
  const isFinal = ['stopped', 'completed', 'canceled', 'cancelled', 'lost', 'archived'].includes(status);
  // A completed ad is priced at the date its spend finished, not the date a
  // later sync happened to read it. Active ads use the latest spend snapshot.
  const values = isFinal
    ? [ad?.stoppedAt, ad?.endDate, ad?.metaSyncedAt, ad?.startDate, ad?.createdAt, ad?._created]
    : [ad?.metaSyncedAt, ad?.stoppedAt, ad?.endDate, ad?.startDate, ad?.createdAt, ad?._created];  // the server writes metaSyncedAt
  for (const value of values) {
    const time = analyticsDateValue(value);
    if (time) return time;
  }
  return Date.now();
}

function _adFundingReceiptRateLYD(ad, receiptsById) {
  // The rate the customer actually paid: weighted over the funding receipts.
  // receiptsById (from the snapshot) holds the row find() would pick; other callers still scan.
  const receipts = state.receipts || [];
  const find = id => (id ? (receiptsById ? receiptsById.get(String(id)) || null : receipts.find(r => r && !r._deleted && String(r.id) === String(id))) : null);
  // The receipt's saved LYD first (getCustomerStats' receiptRateById rule): a single
  // Libyana/Madar row stores Rate 2 (method units per USD) as exchangeRate, so 1000
  // Libyana = 700 LYD would price at 13.857 and book 1000 LYD. Rate 1 = 0 methods
  // (Bank Transfer LYD, Sadad, LTT) save amountLocal 0 and keep their exchangeRate.
  const rateOf = r => {
    const usd = analyticsNumber(r?.amountUSD), local = analyticsNumber(r?.amountLocal);
    if (usd > 0 && local > 0) return local / usd;
    const explicit = analyticsNumber(r?.exchangeRate);
    return explicit > 0 ? explicit : 0;
  };
  for (const key of ['receiptAllocations', 'dueAllocations', 'mergedPaidAllocations']) {
    let total = 0, weighted = 0;
    for (const alloc of (Array.isArray(ad?.[key]) ? ad[key] : [])) {
      const rate = rateOf(find(alloc?.receiptId)), amount = analyticsNumber(alloc?.amountUSD);
      if (rate > 0 && amount > 0) { weighted += rate * amount; total += amount; }
    }
    if (total > 0) return weighted / total;
  }
  for (const id of [ad?.fundingReceiptId, ad?.receiptId, ad?.linkedDeliveryReceiptId]) {
    const rate = rateOf(find(id));
    if (rate > 0) return rate;
  }
  return 0;
}

function getAdSaleRateLYD(ad, receiptsById) {
  // No local price on the ad means nobody agreed a sale rate with a customer;
  // pricing it at today's default rate would invent revenue that moves every
  // time the default rate is edited. It stays under "missing sale rate".
  if (!(analyticsNumber(ad?.amountLocal) > 0) && !(analyticsNumber(ad?.exchangeRate || ad?.rate) > 0)) return 0;
  // A paid ad funded by receipts earned the LYD those receipts carry, not the
  // default rate of the day the ad was typed in.
  if (typeof getAdPaymentState === 'function' && getAdPaymentState(ad) === 'paid') {
    const fundedRate = _adFundingReceiptRateLYD(ad, receiptsById);
    if (fundedRate > 0) return fundedRate;
  }
  const helperRate = typeof getAdSpendExchangeRate === 'function'
    ? analyticsNumber(getAdSpendExchangeRate(ad))
    : 0;
  if (helperRate > 0) return helperRate;
  const explicit = analyticsNumber(ad?.exchangeRate || ad?.rate);
  if (explicit > 0) return explicit;
  const amount = analyticsNumber(ad?.amountUSD);
  const local = analyticsNumber(ad?.amountLocal);
  return amount > 0 && local > 0 ? local / amount : 0;
}

/**
 * Build a conservative FIFO profit snapshot. Each USD purchase is a cost lot;
 * spend can only consume lots that existed on/before the ad's observation date.
 * This prevents a newly-entered purchase from silently pricing old spend.
 */
function buildAdProfitabilitySnapshot(purchases, ads) {
  const lots = (Array.isArray(purchases) ? purchases : [])
    .filter(row => row && !row._deleted && analyticsNumber(row.amountUSD) > 0 && analyticsNumber(row.rateLYD) > 0)
    .map(row => {
      const amountCents = Math.max(0, Math.round(analyticsNumber(row.amountUSD) * 100));
      const dateMs = analyticsDateValue(`${String(row.purchaseDate || '').slice(0, 10)}T00:00:00`) || analyticsDateValue(row.createdAt || row._created);
      return {
        id: String(row.id || ''),
        dateMs,
        purchaseDate: String(row.purchaseDate || '').slice(0, 10),
        amountCents,
        remainingCents: amountCents,
        rateLYD: analyticsNumber(row.rateLYD),
        source: String(row.source || '')
      };
    })
    .sort((a, b) => a.dateMs - b.dateMs || a.id.localeCompare(b.id));

  const adEvents = (Array.isArray(ads) ? ads : [])
    .filter(ad => ad && !ad._deleted && ad.recordType !== 'receipt')
    .map(ad => ({ ad, time: getAdProfitEventTime(ad), spendCents: Math.max(0, Math.round(getAdActualSpendUSD(ad) * 100)) }))
    .sort((a, b) => a.time - b.time || String(a.ad.id || '').localeCompare(String(b.ad.id || '')));

  // One receipt index per build (first live row per id, as find() picks): a find() per
  // allocation froze big workspaces. Not memoised: state.receipts changes in place.
  const receiptsById = new Map();
  for (const r of (Array.isArray(state.receipts) ? state.receipts : [])) {
    if (r && !r._deleted && !receiptsById.has(String(r.id))) receiptsById.set(String(r.id), r);
  }
  let nextLot = 0;
  const available = [];
  const rows = [];
  for (const event of adEvents) {
    while (nextLot < lots.length && lots[nextLot].dateMs <= event.time) available.push(lots[nextLot++]);
    let neededCents = event.spendCents;
    let costLYD = 0;
    const allocations = [];
    for (const lot of available) {
      if (neededCents <= 0) break;
      if (lot.remainingCents <= 0) continue;
      const usedCents = Math.min(neededCents, lot.remainingCents);
      lot.remainingCents -= usedCents;
      neededCents -= usedCents;
      const usedUSD = usedCents / 100;
      const lotCost = usedUSD * lot.rateLYD;
      costLYD += lotCost;
      allocations.push({ purchaseId: lot.id, amountUSD: usedUSD, rateLYD: lot.rateLYD, costLYD: lotCost });
    }
    const coveredCents = event.spendCents - neededCents;
    const paid = typeof getAdPaymentState === 'function'
      ? getAdPaymentState(event.ad) === 'paid'
      : !!event.ad.isPaid;
    const saleRateLYD = getAdSaleRateLYD(event.ad, receiptsById);
    const recognizedRevenueLYD = paid && saleRateLYD > 0 ? (coveredCents / 100) * saleRateLYD : 0;
    const writtenOff = !paid && typeof getAdPaymentState === 'function' && getAdPaymentState(event.ad) === 'wont_pay';  // a known loss, not "not yet billed"
    rows.push({
      ad: event.ad,
      adId: String(event.ad.id || ''),
      eventTime: event.time,
      paid,
      writtenOff,
      soldBudgetUSD: Math.max(0, analyticsNumber(event.ad.amountUSD)),
      soldBudgetLYD: Math.max(0, analyticsNumber(event.ad.amountLocal)) || Math.max(0, analyticsNumber(event.ad.amountUSD)) * saleRateLYD,
      actualSpendUSD: event.spendCents / 100,
      coveredUSD: coveredCents / 100,
      unpricedUSD: neededCents / 100,
      saleRateLYD,
      costLYD,
      recognizedRevenueLYD,
      // Paid spend without a sale rate stays out of profit, like unpaid spend: its dollars
      // still leave the FIFO lots (costLYD), but neither side is counted until it is priced.
      knownProfitLYD: paid ? (saleRateLYD > 0 ? recognizedRevenueLYD - costLYD : 0) : (writtenOff ? -costLYD : 0),
      allocations
    });
  }

  while (nextLot < lots.length) available.push(lots[nextLot++]);
  const visibleLots = lots.map(lot => ({ ...lot, remainingUSD: lot.remainingCents / 100 }));
  const totalPurchasedUSD = visibleLots.reduce((sum, lot) => sum + lot.amountCents / 100, 0);
  const totalPurchaseCostLYD = visibleLots.reduce((sum, lot) => sum + (lot.amountCents / 100) * lot.rateLYD, 0);
  const inventoryUSD = visibleLots.reduce((sum, lot) => sum + lot.remainingUSD, 0);
  const inventoryCostLYD = visibleLots.reduce((sum, lot) => sum + lot.remainingUSD * lot.rateLYD, 0);
  const paidRows = rows.filter(row => row.paid);
  // "Facebook cost" and "priced paid spend" pair with the recognized revenue, so
  // missing-sale-rate rows (listed on their own below) are left out of both.
  const pricedPaidRows = paidRows.filter(row => row.saleRateLYD > 0);
  const writtenOffRows = rows.filter(row => row.writtenOff);
  return {
    lots: visibleLots,
    rows,
    rowsByAdId: new Map(rows.map(row => [row.adId, row])),
    totalPurchasedUSD,
    totalPurchaseCostLYD,
    inventoryUSD,
    inventoryCostLYD,
    soldBudgetUSD: rows.reduce((sum, row) => sum + row.soldBudgetUSD, 0),
    actualSpendUSD: rows.reduce((sum, row) => sum + row.actualSpendUSD, 0),
    paidActualSpendUSD: paidRows.reduce((sum, row) => sum + row.actualSpendUSD, 0),
    paidRevenueLYD: paidRows.reduce((sum, row) => sum + row.recognizedRevenueLYD, 0),
    paidCostLYD: pricedPaidRows.reduce((sum, row) => sum + row.costLYD, 0),
    paidCoveredUSD: pricedPaidRows.reduce((sum, row) => sum + row.coveredUSD, 0),
    writtenOffCostLYD: writtenOffRows.reduce((sum, row) => sum + row.costLYD, 0),
    writtenOffSpendUSD: writtenOffRows.reduce((sum, row) => sum + row.actualSpendUSD, 0),
    knownGrossProfitLYD: paidRows.reduce((sum, row) => sum + row.knownProfitLYD, 0) + writtenOffRows.reduce((sum, row) => sum + row.knownProfitLYD, 0),
    unpricedSpendUSD: rows.reduce((sum, row) => sum + row.unpricedUSD, 0),
    unpaidSpendUSD: rows.filter(row => !row.paid && !row.writtenOff).reduce((sum, row) => sum + row.actualSpendUSD, 0),
    missingSaleRateUSD: paidRows.filter(row => row.saleRateLYD <= 0).reduce((sum, row) => sum + row.coveredUSD, 0)
  };
}

function getCurrentProfitabilitySnapshot(adsOverride) {
  return buildAdProfitabilitySnapshot(
    getVisibleRecords(state.dollarPurchases || []),
    Array.isArray(adsOverride) ? adsOverride : getVisibleRecords(state.ads || [])
  );
}

function analyticsStartOfDay(value) {
  const date = new Date(value);
  date.setHours(0, 0, 0, 0);
  return date;
}

function analyticsPeriods(granularity, nowValue) {
  const kind = ANALYTICS_PERIOD_COUNTS[granularity] ? granularity : 'day';
  const count = ANALYTICS_PERIOD_COUNTS[kind];
  const now = analyticsStartOfDay(nowValue || Date.now());
  let current;
  if (kind === 'week') {
    current = new Date(now);
    const day = current.getDay() || 7;
    current.setDate(current.getDate() - day + 1);
  } else if (kind === 'month') {
    current = new Date(now.getFullYear(), now.getMonth(), 1);
  } else current = now;

  const periods = [];
  for (let offset = count - 1; offset >= 0; offset -= 1) {
    let start;
    if (kind === 'month') start = new Date(current.getFullYear(), current.getMonth() - offset, 1);
    else {
      start = new Date(current);
      start.setDate(start.getDate() - offset * (kind === 'week' ? 7 : 1));
    }
    let end;
    if (kind === 'month') end = new Date(start.getFullYear(), start.getMonth() + 1, 1);
    else {
      end = new Date(start);
      end.setDate(end.getDate() + (kind === 'week' ? 7 : 1));
    }
    const label = kind === 'month'
      ? start.toLocaleDateString(typeof appDateLocale === 'function' ? appDateLocale() : 'en-GB', { month: 'short', year: 'numeric' })
      : kind === 'week'
        ? `${start.toLocaleDateString(typeof appDateLocale === 'function' ? appDateLocale() : 'en-GB', { day: '2-digit', month: 'short' })}`
        : start.toLocaleDateString(typeof appDateLocale === 'function' ? appDateLocale() : 'en-GB', { day: '2-digit', month: 'short' });
    periods.push({ start: start.getTime(), end: end.getTime(), label, count: 0, primaryUSD: 0, secondaryUSD: 0, profitLYD: 0 });
  }
  return periods;
}

function analyticsRecordTime(record, type) {
  const candidates = type === 'receipt'
    ? [record?.receiptDate, record?.date, record?.createdAt, record?._created]
    : [record?.startDate, record?.createdAt, record?._created];
  for (const value of candidates) {
    const time = analyticsDateValue(value);
    if (time) return time;
  }
  return 0;
}

function buildAnalyticsBreakdown(metric, granularity, options = {}) {
  const periods = analyticsPeriods(granularity, options.now || Date.now());
  const ads = Array.isArray(options.ads) ? options.ads : getVisibleRecords(state.ads || []);
  // Same receipt sets as the KPI cards that open this dialog: Collection Status
  // counts carried balances (revenueReceipts), Receipts Volume does not (saleReceipts).
  const receipts = (Array.isArray(options.receipts) ? options.receipts : getVisibleRecords(state.receipts || []))
    .filter(row => row && !row._deleted && (typeof isTransferInReceipt !== 'function' || !isTransferInReceipt(row))
      && (metric === 'collection-status' || String(row.receiptType || '') !== 'CARRIED_BALANCE')
      && !(typeof getReceiptPaymentState === 'function' && ['canceled', 'lost'].includes(getReceiptPaymentState(row))));
  const profit = options.profitSnapshot || buildAdProfitabilitySnapshot(options.purchases || state.dollarPurchases || [], ads);
  const findPeriod = time => periods.find(period => time >= period.start && time < period.end);

  if (metric === 'ad-revenue') {
    for (const ad of ads) {
      if (!ad || ad._deleted || ad.recordType === 'receipt') continue;
      const paid = typeof getAdPaymentState === 'function' ? getAdPaymentState(ad) === 'paid' : !!ad.isPaid;
      const profitRow = profit.rowsByAdId.get(String(ad.id || ''));
      if (!paid && !profitRow?.writtenOff) continue;
      const period = findPeriod(analyticsRecordTime(ad, 'ad'));
      if (!period) continue;
      if (paid) {
        period.count += 1;
        period.primaryUSD += Math.max(0, analyticsNumber(getAdSpendUSD(ad)));
        period.secondaryUSD += profitRow?.actualSpendUSD || 0;
      }
      period.profitLYD += profitRow?.knownProfitLYD || 0;  // a written-off loss belongs to its period too
    }
  } else {
    for (const receipt of receipts) {
      const period = findPeriod(analyticsRecordTime(receipt, 'receipt'));
      if (!period) continue;
      const amount = Math.max(0, analyticsNumber(receipt.amountUSD));
      period.count += 1;
      if (metric === 'collection-status') {
        // A partly collected receipt splits: its collected share and what is left.
        const share = _receiptCollectedFraction(receipt);
        period.primaryUSD += amount * share;
        period.secondaryUSD += amount * (1 - share);
      } else {
        // A verified UNDERPAID completion rewrites amountUSD to the cash taken;
        // the sale is still debtAmountUSD — the card and the month close count that.
        const underpaid = !!receipt.deliveredAt && String(receipt.paymentResult || '') === 'UNDERPAID';
        period.primaryUSD += underpaid ? Math.max(amount, analyticsNumber(receipt.debtAmountUSD)) : amount;
      }
    }
  }
  return { metric, granularity: ANALYTICS_PERIOD_COUNTS[granularity] ? granularity : 'day', periods };
}

function analyticsMetricTitle(metric, isAr) {
  const titles = {
    'ad-revenue': isAr ? 'تفصيل إيراد الإعلانات المدفوعة' : 'Paid Ad Revenue Breakdown',
    'receipts-volume': isAr ? 'تفصيل حجم الوصولات' : 'Receipts Volume Breakdown',
    'collection-status': isAr ? 'تفصيل حالة التحصيل' : 'Collection Status Breakdown'
  };
  return titles[metric] || titles['ad-revenue'];
}

function renderAnalyticsBreakdownDialog() {
  const root = document.getElementById('analytics-breakdown-dialog');
  if (!root) return;
  if (typeof can !== 'function' || !can('analytics', 'viewFinancials')) {
    closeAnalyticsBreakdown(false);
    return;
  }
  const isAr = state.language === 'ar';
  const data = buildAnalyticsBreakdown(_analyticsBreakdownState.metric, _analyticsBreakdownState.granularity);
  const showProfit = isCurrentUserAdmin() && _analyticsBreakdownState.metric === 'ad-revenue';
  const metric = _analyticsBreakdownState.metric;
  // analytics.viewSensitive gates the collected-vs-outstanding amounts on the
  // Collection Status card; its breakdown shows them on the same terms. Without it
  // the dialog keeps the counts (the card's n/m) and leaves every amount out.
  const showMoney = metric !== 'collection-status' || can('analytics', 'viewSensitive');
  const maxValue = Math.max(1, ...data.periods.map(row => (showMoney ? row.primaryUSD + row.secondaryUSD : row.count)));
  const labels = metric === 'collection-status'
    ? { primary: isAr ? 'محصل' : 'Collected', secondary: isAr ? 'غير محصل' : 'Outstanding' }
    : metric === 'ad-revenue'
      ? { primary: isAr ? 'إيراد مسجل' : 'Booked revenue', secondary: isAr ? 'إنفاق فعلي' : 'Actual spend' }
      : { primary: isAr ? 'قيمة الوصولات' : 'Receipt value', secondary: '' };
  const totals = data.periods.reduce((acc, row) => ({
    count: acc.count + row.count,
    primary: acc.primary + row.primaryUSD,
    secondary: acc.secondary + row.secondaryUSD,
    profit: acc.profit + row.profitLYD
  }), { count: 0, primary: 0, secondary: 0, profit: 0 });

  root.innerHTML = `
    <div class="fixed inset-0 bg-slate-950/60 backdrop-blur-sm" onclick="closeAnalyticsBreakdown()"></div>
    <section role="dialog" aria-modal="true" aria-labelledby="analytics-breakdown-title" dir="${isAr ? 'rtl' : 'ltr'}"
      class="fixed inset-x-3 top-4 bottom-4 sm:inset-x-[8%] lg:inset-x-[16%] glass-panel rounded-3xl shadow-2xl overflow-hidden flex flex-col">
      <header class="p-4 sm:p-6 border-b border-slate-200/70 dark:border-slate-700 flex items-start justify-between gap-4">
        <div>
          <h2 id="analytics-breakdown-title" class="text-xl font-bold text-slate-900 dark:text-white">${analyticsMetricTitle(metric, isAr)}</h2>
          <p class="text-sm text-slate-500 mt-1">${isAr ? 'اختر يومي أو أسبوعي أو شهري لفهم التغيرات بوضوح.' : 'Switch between daily, weekly, and monthly views to understand the trend.'}</p>
        </div>
        <button type="button" onclick="closeAnalyticsBreakdown()" aria-label="Close" class="p-2 rounded-xl hover:bg-slate-100 dark:hover:bg-slate-800"><i data-lucide="x" class="w-5 h-5"></i></button>
      </header>
      <div class="p-4 sm:p-6 overflow-y-auto flex-1">
        <div class="grid grid-cols-3 gap-2 p-1 bg-slate-100 dark:bg-slate-800 rounded-xl mb-5">
          ${['day', 'week', 'month'].map(kind => `<button type="button" onclick="setAnalyticsBreakdownGranularity('${kind}')" class="px-3 py-2 rounded-lg text-sm font-semibold ${data.granularity === kind ? 'bg-white dark:bg-slate-700 text-indigo-600 shadow-sm' : 'text-slate-500'}">${kind === 'day' ? (isAr ? 'يومي' : 'Daily') : kind === 'week' ? (isAr ? 'أسبوعي' : 'Weekly') : (isAr ? 'شهري' : 'Monthly')}</button>`).join('')}
        </div>
        <div class="grid grid-cols-2 ${showProfit ? 'sm:grid-cols-4' : 'sm:grid-cols-3'} gap-3 mb-6">
          <div class="rounded-2xl bg-indigo-50 dark:bg-indigo-950/40 p-4"><p class="text-xs text-slate-500">${isAr ? 'السجلات' : 'Records'}</p><p class="text-xl font-bold">${totals.count}</p></div>
          ${showMoney ? `<div class="rounded-2xl bg-emerald-50 dark:bg-emerald-950/40 p-4"><p class="text-xs text-slate-500">${labels.primary}</p><p class="text-xl font-bold">${analyticsUsd(totals.primary)}</p></div>` : ''}
          ${showMoney && labels.secondary ? `<div class="rounded-2xl bg-amber-50 dark:bg-amber-950/40 p-4"><p class="text-xs text-slate-500">${labels.secondary}</p><p class="text-xl font-bold">${analyticsUsd(totals.secondary)}</p></div>` : ''}
          ${showProfit ? `<div class="rounded-2xl bg-cyan-50 dark:bg-cyan-950/40 p-4"><p class="text-xs text-slate-500">${isAr ? 'ربح معروف' : 'Known profit'}</p><p class="text-xl font-bold">${analyticsLyd(totals.profit)}</p></div>` : ''}
        </div>
        <div class="space-y-2 mb-6" aria-label="Trend chart">
          ${data.periods.map(row => `<div class="grid grid-cols-[64px_1fr_90px] sm:grid-cols-[90px_1fr_120px] items-center gap-3 text-xs">
            <span class="text-slate-500">${analyticsEscape(row.label)}</span>
            <div class="h-5 rounded-full bg-slate-100 dark:bg-slate-800 overflow-hidden flex">
              <div class="h-full bg-indigo-500" style="width:${Math.max(0, (showMoney ? row.primaryUSD : row.count) / maxValue * 100)}%"></div>
              ${showMoney && row.secondaryUSD ? `<div class="h-full bg-amber-400" style="width:${Math.max(0, row.secondaryUSD / maxValue * 100)}%"></div>` : ''}
            </div>
            <span class="font-semibold text-right">${showMoney ? analyticsUsd(row.primaryUSD) : row.count}</span>
          </div>`).join('')}
        </div>
        <div class="overflow-x-auto rounded-2xl border border-slate-200 dark:border-slate-700">
          <table class="w-full min-w-[620px] text-sm">
            <thead class="bg-slate-50 dark:bg-slate-800"><tr><th class="p-3 text-left">${isAr ? 'الفترة' : 'Period'}</th><th class="p-3 text-right">${isAr ? 'العدد' : 'Count'}</th>${showMoney ? `<th class="p-3 text-right">${labels.primary}</th>` : ''}${showMoney && labels.secondary ? `<th class="p-3 text-right">${labels.secondary}</th>` : ''}${showProfit ? `<th class="p-3 text-right">${isAr ? 'الربح المعروف' : 'Known profit'}</th>` : ''}</tr></thead>
            <tbody>${data.periods.slice().reverse().map(row => `<tr class="border-t border-slate-100 dark:border-slate-800"><td class="p-3 font-medium">${analyticsEscape(row.label)}</td><td class="p-3 text-right">${row.count}</td>${showMoney ? `<td class="p-3 text-right">${analyticsUsd(row.primaryUSD)}</td>` : ''}${showMoney && labels.secondary ? `<td class="p-3 text-right">${analyticsUsd(row.secondaryUSD)}</td>` : ''}${showProfit ? `<td class="p-3 text-right ${row.profitLYD >= 0 ? 'text-emerald-600' : 'text-rose-600'}">${analyticsLyd(row.profitLYD)}</td>` : ''}</tr>`).join('')}</tbody>
          </table>
        </div>
        ${metric === 'collection-status' ? `<button type="button" onclick="openOutstandingReceiptsFromAnalytics()" class="mt-5 w-full sm:w-auto px-5 py-3 rounded-xl bg-amber-500 hover:bg-amber-600 text-white font-semibold">${isAr ? 'عرض الوصولات غير المحصلة' : 'View outstanding receipts'}</button>` : ''}
      </div>
    </section>`;
  if (window.lucide) lucide.createIcons({ nodes: [root] });
}

function openAnalyticsBreakdown(metric, granularity = 'day') {
  if (!['ad-revenue', 'receipts-volume', 'collection-status'].includes(metric)) return;
  if (typeof can !== 'function' || !can('analytics', 'viewFinancials')) {
    showNotification(
      state.language === 'ar' ? 'غير مسموح' : 'Permission required',
      state.language === 'ar' ? 'هذه التفاصيل المالية متاحة للمستخدمين المصرح لهم فقط.' : 'These financial details are available only to authorized users.',
      'error'
    );
    return;
  }
  closeAnalyticsBreakdown(false);
  _analyticsBreakdownState = { metric, granularity, trigger: document.activeElement };
  const root = document.createElement('div');
  root.id = 'analytics-breakdown-dialog';
  root.style.position = 'fixed';
  root.style.inset = '0';
  // Under the toasts (100) and the question box (150), so a message or a question shown over this
  // dialog is seen (at 10000 they were drawn behind it). The dollar ledger (99) stays above it.
  root.style.zIndex = '98';
  document.body.appendChild(root);
  document.body.classList.add('overflow-hidden');
  renderAnalyticsBreakdownDialog();
  setTimeout(() => document.querySelector('#analytics-breakdown-dialog button')?.focus(), 0);
}

function setAnalyticsBreakdownGranularity(granularity) {
  if (!ANALYTICS_PERIOD_COUNTS[granularity]) return;
  _analyticsBreakdownState.granularity = granularity;
  renderAnalyticsBreakdownDialog();
}

function closeAnalyticsBreakdown(restoreFocus = true) {
  document.getElementById('analytics-breakdown-dialog')?.remove();
  if (!document.getElementById('dollar-purchase-dialog')) document.body.classList.remove('overflow-hidden');
  if (restoreFocus && _analyticsBreakdownState.trigger?.focus) _analyticsBreakdownState.trigger.focus();
}

function openOutstandingReceiptsFromAnalytics() {
  closeAnalyticsBreakdown(false);
  // A filter left from earlier (the Control Center's status 'unpaid', a search, a
  // customer) would hide the paid-but-not-collected receipts this button promises.
  // Clear the customer and record filters before navigateTo so no stale ?customer=
  // or ?receipt= goes into the URL; the quick filter resets the dropdowns.
  state.receiptSearch = '';
  state.receiptCustomerFilter = '';
  state.receiptRecordFilter = '';
  applyReceiptQuickFilter('not-collected', true);
  navigateTo('receipts');
}

function renderProfitabilityPanel(snapshot, isAr) {
  if (!isCurrentUserAdmin()) return '';
  const profitPositive = snapshot.knownGrossProfitLYD >= 0;
  return `
    <section class="glass-panel rounded-3xl p-5 sm:p-6" aria-labelledby="profitability-title">
      <div class="flex flex-col lg:flex-row lg:items-start lg:justify-between gap-4 mb-5">
        <div>
          <div class="flex items-center gap-2"><i data-lucide="chart-no-axes-combined" class="w-5 h-5 text-indigo-600"></i><h2 id="profitability-title" class="text-xl font-bold text-slate-900 dark:text-white">${isAr ? 'ربحية إعلانات ميتا' : 'Meta Ads Profitability'}</h2></div>
          <p class="text-sm text-slate-500 mt-1 max-w-3xl">${isAr ? 'يحسب النظام تكلفة الدولارات بطريقة الأقدم أولاً. لا يظهر الربح إلا للإنفاق الفعلي المدفوع الذي نعرف تكلفة دولاراته.' : 'Dollar purchase lots are consumed oldest-first (FIFO). Profit is recognized only for paid, actual ad spend whose dollar cost is known.'}</p>
        </div>
        <button type="button" onclick="openDollarPurchaseManager()" class="w-full lg:w-auto px-5 py-3 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white font-semibold shadow-lg flex items-center justify-center gap-2"><i data-lucide="badge-dollar-sign" class="w-5 h-5"></i>${isAr ? 'تسجيل شراء دولارات' : 'Record Dollar Purchase'}</button>
      </div>
      <div class="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <div class="rounded-2xl bg-emerald-50 dark:bg-emerald-950/30 p-4"><p class="text-xs text-slate-500">${isAr ? 'إيراد معترف به' : 'Recognized revenue'}</p><p class="text-xl font-bold text-emerald-700">${analyticsLyd(snapshot.paidRevenueLYD)}</p><p class="text-xs text-slate-500 mt-1">${analyticsUsd(snapshot.paidCoveredUSD ?? snapshot.paidActualSpendUSD)} ${isAr ? 'إنفاق مدفوع مُسعَّر' : 'priced paid spend'}</p></div>
        <div class="rounded-2xl bg-rose-50 dark:bg-rose-950/30 p-4"><p class="text-xs text-slate-500">${isAr ? 'تكلفة فيسبوك' : 'Facebook cost'}</p><p class="text-xl font-bold text-rose-700">${analyticsLyd(snapshot.paidCostLYD)}</p><p class="text-xs text-slate-500 mt-1">${isAr ? 'من دفعات الدولار المسجلة' : 'from recorded USD lots'}</p></div>
        <div class="rounded-2xl ${profitPositive ? 'bg-cyan-50 dark:bg-cyan-950/30' : 'bg-rose-50 dark:bg-rose-950/30'} p-4"><p class="text-xs text-slate-500">${isAr ? 'الربح الإجمالي المعروف' : 'Known gross profit'}</p><p class="text-xl font-bold ${profitPositive ? 'text-cyan-700' : 'text-rose-700'}">${analyticsLyd(snapshot.knownGrossProfitLYD)}</p><p class="text-xs text-slate-500 mt-1">${isAr ? 'الإيراد ناقص تكلفة الدولار' : 'revenue minus dollar cost'}</p></div>
        <div class="rounded-2xl bg-indigo-50 dark:bg-indigo-950/30 p-4"><p class="text-xs text-slate-500">${isAr ? 'مخزون الدولار المتبقي' : 'Remaining USD inventory'}</p><p class="text-xl font-bold text-indigo-700">${analyticsUsd(snapshot.inventoryUSD)}</p><p class="text-xs text-slate-500 mt-1">${analyticsLyd(snapshot.inventoryCostLYD)} ${isAr ? 'تكلفة' : 'cost'}</p></div>
      </div>
      ${(snapshot.unpricedSpendUSD > 0 || snapshot.missingSaleRateUSD > 0 || snapshot.unpaidSpendUSD > 0 || snapshot.writtenOffSpendUSD > 0) ? `<div class="mt-4 p-4 rounded-2xl bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800 text-sm text-amber-800 dark:text-amber-200">
        <strong>${isAr ? 'يحتاج إكمال:' : 'Needs attention:'}</strong>
        ${snapshot.unpaidSpendUSD > 0 ? `${isAr ? 'إنفاق على إعلانات غير مدفوعة (دولارات استُهلكت ولم تُحصَّل بعد)' : 'spend on unpaid ads (dollars used, not yet billed)'}: ${analyticsUsd(snapshot.unpaidSpendUSD)}.` : ''}
        ${snapshot.writtenOffSpendUSD > 0 ? ` ${isAr ? 'إنفاق مشطوب (لن يُدفع، محسوب كخسارة)' : 'written-off spend (will not be paid, counted as a loss)'}: ${analyticsUsd(snapshot.writtenOffSpendUSD)} = ${analyticsLyd(snapshot.writtenOffCostLYD)}.` : ''}
        ${snapshot.unpricedSpendUSD > 0 ? `${isAr ? 'إنفاق بلا تكلفة دولار' : 'spend without a recorded dollar cost'}: ${analyticsUsd(snapshot.unpricedSpendUSD)}.` : ''}
        ${snapshot.missingSaleRateUSD > 0 ? `${isAr ? 'إنفاق مدفوع بلا سعر بيع' : 'paid spend without a sale rate'}: ${analyticsUsd(snapshot.missingSaleRateUSD)}.` : ''}
        ${(snapshot.unpricedSpendUSD > 0 || snapshot.missingSaleRateUSD > 0 || snapshot.unpaidSpendUSD > 0) ? (isAr ? 'هذه المبالغ مستبعدة من الربح حتى تكتمل البيانات.' : 'These amounts stay out of profit until their data is complete.') : ''}
      </div>` : ''}
    </section>`;
}

function dollarPurchaseRemainingById(snapshot) {
  return new Map(snapshot.lots.map(lot => [lot.id, lot.remainingUSD]));
}

function renderDollarPurchaseDialog() {
  const root = document.getElementById('dollar-purchase-dialog');
  if (!root) return;
  if (!isCurrentUserAdmin()) { closeDollarPurchaseManager(); return; }
  const isAr = state.language === 'ar';
  const snapshot = getCurrentProfitabilitySnapshot();
  const remaining = dollarPurchaseRemainingById(snapshot);
  const purchases = getVisibleRecords(state.dollarPurchases || []).slice().sort((a, b) => String(b.purchaseDate || '').localeCompare(String(a.purchaseDate || '')) || analyticsDateValue(b.createdAt || b._created) - analyticsDateValue(a.createdAt || a._created));
  const today = analyticsLocalDateISO();
  root.innerHTML = `
    <div class="fixed inset-0 bg-slate-950/60 backdrop-blur-sm" onclick="closeDollarPurchaseManager()"></div>
    <section role="dialog" aria-modal="true" aria-labelledby="dollar-purchase-title" dir="${isAr ? 'rtl' : 'ltr'}" class="fixed inset-x-3 top-4 bottom-4 sm:inset-x-[7%] lg:inset-x-[14%] glass-panel rounded-3xl shadow-2xl overflow-hidden flex flex-col">
      <header class="p-4 sm:p-6 border-b border-slate-200/70 dark:border-slate-700 flex items-start justify-between gap-4"><div><h2 id="dollar-purchase-title" class="text-xl font-bold">${isAr ? 'سجل شراء دولارات فيسبوك' : 'Facebook Dollar Purchase Ledger'}</h2><p class="text-sm text-slate-500 mt-1">${isAr ? 'سجل كل مرة تشتري فيها دولارات مع السعر الحقيقي في السوق.' : 'Record every USD purchase at the real market rate you paid.'}</p></div><button type="button" onclick="closeDollarPurchaseManager()" aria-label="Close" class="p-2 rounded-xl hover:bg-slate-100 dark:hover:bg-slate-800"><i data-lucide="x" class="w-5 h-5"></i></button></header>
      <div class="p-4 sm:p-6 overflow-y-auto flex-1 space-y-6">
        <form id="dollar-purchase-form" onsubmit="saveDollarPurchase(event)" class="rounded-2xl bg-indigo-50/70 dark:bg-indigo-950/30 border border-indigo-100 dark:border-indigo-800 p-4 sm:p-5">
          <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
            <label class="text-sm font-medium">${isAr ? 'تاريخ الشراء' : 'Purchase date'}<input name="purchaseDate" type="date" value="${today}" max="${today}" required class="glass-input mt-1 w-full px-3 py-2.5 rounded-xl"></label>
            <label class="text-sm font-medium">${isAr ? 'المبلغ بالدولار' : 'USD amount'}<input name="amountUSD" type="number" min="0.01" max="1000000" step="0.01" inputmode="decimal" required oninput="updateDollarPurchasePreview()" class="glass-input mt-1 w-full px-3 py-2.5 rounded-xl" placeholder="100.00"></label>
            <label class="text-sm font-medium">${isAr ? 'سعر 1 دولار بالدينار' : 'LYD paid per $1'}<input name="rateLYD" type="number" min="0.0001" max="1000" step="0.0001" inputmode="decimal" required oninput="updateDollarPurchasePreview()" class="glass-input mt-1 w-full px-3 py-2.5 rounded-xl" placeholder="9.7000"></label>
            <div class="rounded-xl bg-white dark:bg-slate-800 p-3"><p class="text-xs text-slate-500">${isAr ? 'إجمالي ما دفعته' : 'Total paid'}</p><p id="dollar-purchase-total" class="text-xl font-bold text-indigo-700 mt-1">${analyticsLyd(0)}</p></div>
            <label class="text-sm font-medium sm:col-span-2">${isAr ? 'المصدر أو الحساب (اختياري)' : 'Source/account (optional)'}<input name="source" maxlength="120" class="glass-input mt-1 w-full px-3 py-2.5 rounded-xl" placeholder="${isAr ? 'مثال: السوق / الحساب المسبق 1' : 'Example: Market / Prepaid Balance 1'}"></label>
            <label class="text-sm font-medium sm:col-span-2">${isAr ? 'ملاحظة (اختياري)' : 'Note (optional)'}<input name="note" maxlength="240" class="glass-input mt-1 w-full px-3 py-2.5 rounded-xl"></label>
          </div>
          <div class="mt-4 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3"><p class="text-xs text-slate-500">${isAr ? 'السجل غير قابل للتعديل. لتصحيح خطأ، احذفه وأنشئه من جديد.' : 'Records are immutable. To correct a mistake, delete it and create it again.'}</p><button type="submit" class="px-5 py-3 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white font-semibold">${isAr ? 'حفظ شراء الدولار' : 'Save Dollar Purchase'}</button></div>
        </form>
        <div class="grid grid-cols-2 sm:grid-cols-4 gap-3"><div class="rounded-xl bg-slate-50 dark:bg-slate-800 p-3"><p class="text-xs text-slate-500">${isAr ? 'إجمالي المشترى' : 'Total purchased'}</p><p class="font-bold">${analyticsUsd(snapshot.totalPurchasedUSD)}</p></div><div class="rounded-xl bg-slate-50 dark:bg-slate-800 p-3"><p class="text-xs text-slate-500">${isAr ? 'إجمالي التكلفة' : 'Total cost'}</p><p class="font-bold">${analyticsLyd(snapshot.totalPurchaseCostLYD)}</p></div><div class="rounded-xl bg-slate-50 dark:bg-slate-800 p-3"><p class="text-xs text-slate-500">${isAr ? 'المتبقي' : 'Inventory'}</p><p class="font-bold">${analyticsUsd(snapshot.inventoryUSD)}</p></div><div class="rounded-xl bg-slate-50 dark:bg-slate-800 p-3"><p class="text-xs text-slate-500">${isAr ? 'إنفاق بلا تكلفة' : 'Unpriced spend'}</p><p class="font-bold ${snapshot.unpricedSpendUSD ? 'text-amber-600' : 'text-emerald-600'}">${analyticsUsd(snapshot.unpricedSpendUSD)}</p></div></div>
        <div class="overflow-x-auto rounded-2xl border border-slate-200 dark:border-slate-700"><table class="w-full min-w-[720px] text-sm"><thead class="bg-slate-50 dark:bg-slate-800"><tr><th class="p-3 text-left">${isAr ? 'التاريخ' : 'Date'}</th><th class="p-3 text-right">USD</th><th class="p-3 text-right">${isAr ? 'السعر' : 'Rate'}</th><th class="p-3 text-right">${isAr ? 'التكلفة' : 'Cost'}</th><th class="p-3 text-right">${isAr ? 'المتبقي' : 'Remaining'}</th><th class="p-3 text-left">${isAr ? 'المصدر / الملاحظة' : 'Source / note'}</th><th class="p-3"></th></tr></thead><tbody>${purchases.length ? purchases.map(row => `<tr class="border-t border-slate-100 dark:border-slate-800"><td class="p-3 font-medium">${analyticsEscape(row.purchaseDate)}</td><td class="p-3 text-right">${analyticsUsd(row.amountUSD)}</td><td class="p-3 text-right">${analyticsMoney(row.rateLYD, 4)}</td><td class="p-3 text-right">${analyticsLyd(row.totalLYD || analyticsNumber(row.amountUSD) * analyticsNumber(row.rateLYD))}</td><td class="p-3 text-right">${analyticsUsd(remaining.get(String(row.id || '')) || 0)}</td><td class="p-3"><div class="font-medium">${analyticsEscape(row.source || '—')}</div><div class="text-xs text-slate-500">${analyticsEscape(row.note || '')}</div></td><td class="p-3 text-right"><button type="button" onclick="deleteDollarPurchase('${analyticsEscape(row.id)}')" class="p-2 rounded-lg text-rose-600 hover:bg-rose-50" aria-label="Delete"><i data-lucide="trash-2" class="w-4 h-4"></i></button></td></tr>`).join('') : `<tr><td colspan="7" class="p-8 text-center text-slate-500">${isAr ? 'لم تسجل أي عملية شراء دولارات بعد.' : 'No dollar purchases recorded yet.'}</td></tr>`}</tbody></table></div>
      </div>
    </section>`;
  if (window.lucide) lucide.createIcons({ nodes: [root] });
}

function openDollarPurchaseManager() {
  if (!isCurrentUserAdmin()) { showNotification(state.language === 'ar' ? 'غير مسموح' : 'Not Allowed', state.language === 'ar' ? 'المدير فقط يمكنه إدارة تكاليف شراء الدولار.' : 'Only an Admin can manage dollar purchase costs.', 'error'); return; }
  closeDollarPurchaseManager(false);
  _dollarPurchaseTrigger = document.activeElement;
  const root = document.createElement('div');
  root.id = 'dollar-purchase-dialog';
  root.style.position = 'fixed';
  root.style.inset = '0';
  // Above the breakdown (98), under the toasts (100) and the Delete question (150): at 10001 the
  // question opened behind this ledger, so Delete looked dead and every message was hidden.
  root.style.zIndex = '99';
  document.body.appendChild(root);
  document.body.classList.add('overflow-hidden');
  renderDollarPurchaseDialog();
  setTimeout(() => document.querySelector('#dollar-purchase-form input')?.focus(), 0);
}

function closeDollarPurchaseManager(restoreFocus = true) {
  document.getElementById('dollar-purchase-dialog')?.remove();
  if (!document.getElementById('analytics-breakdown-dialog')) document.body.classList.remove('overflow-hidden');
  if (restoreFocus && _dollarPurchaseTrigger?.focus) _dollarPurchaseTrigger.focus();
}

function updateDollarPurchasePreview() {
  const form = document.getElementById('dollar-purchase-form');
  const output = document.getElementById('dollar-purchase-total');
  if (!form || !output) return;
  output.textContent = analyticsLyd(analyticsNumber(form.amountUSD?.value) * analyticsNumber(form.rateLYD?.value));
}

async function saveDollarPurchase(event) {
  event?.preventDefault();
  if (!isCurrentUserAdmin()) return;
  const form = event?.currentTarget || document.getElementById('dollar-purchase-form');
  if (!form || !form.reportValidity()) return;
  const amountUSD = analyticsNumber(form.amountUSD.value);
  const rateLYD = analyticsNumber(form.rateLYD.value);
  const purchaseDate = String(form.purchaseDate.value || '');
  const today = analyticsLocalDateISO();
  if (amountUSD <= 0 || rateLYD <= 0 || !/^\d{4}-\d{2}-\d{2}$/.test(purchaseDate) || purchaseDate > today) {
    showNotification(state.language === 'ar' ? 'راجع القيم' : 'Check the values', state.language === 'ar' ? 'أدخل تاريخاً حالياً أو سابقاً ومبلغاً بالدولار وسعر السوق.' : 'Enter a valid past or current date, USD amount, and market rate.', 'error');
    return;
  }
  const submit = form.querySelector('button[type="submit"]');
  if (submit) submit.disabled = true;
  const ok = await addRecord(state.dollarPurchases, {
    purchaseDate,
    amountUSD: Math.round(amountUSD * 100) / 100,
    rateLYD: Math.round(rateLYD * 10000) / 10000,
    totalLYD: Math.round(amountUSD * rateLYD * 100) / 100,
    source: String(form.source.value || '').trim(),
    note: String(form.note.value || '').trim(),
    createdAt: new Date().toISOString()
  });
  if (ok) {
    showNotification(state.language === 'ar' ? 'تم حفظ شراء الدولار' : 'Dollar purchase saved', state.language === 'ar' ? 'أعيد حساب الربح والمخزون.' : 'Profit and inventory were recalculated.', 'success');
    renderDollarPurchaseDialog();
    if (state.currentView === 'analytics') RenderQueue.schedule('profitability-purchase');
  } else if (submit) submit.disabled = false;
}

async function deleteDollarPurchase(id) {
  if (!isCurrentUserAdmin() || !Security.isValidRecordId(id)) return;
  if (!await appConfirm(state.language === 'ar' ? 'حذف شراء الدولار هذا؟ سيُعاد حساب الربح والمخزون.' : 'Delete this dollar purchase? Profit and inventory will be recalculated.', 'delete')) return;
  const ok = await deleteRecord(state.dollarPurchases, id);
  if (ok) {
    showNotification(state.language === 'ar' ? 'تم حذف شراء الدولار' : 'Dollar purchase deleted', state.language === 'ar' ? 'أعيد حساب الربح والمخزون.' : 'Profit and inventory were recalculated.', 'success');
    renderDollarPurchaseDialog();
  }
}

if (typeof document !== 'undefined') {
  document.addEventListener('keydown', event => {
    if (event.key !== 'Escape') return;
    if (document.getElementById('dollar-purchase-dialog')) closeDollarPurchaseManager();
    else if (document.getElementById('analytics-breakdown-dialog')) closeAnalyticsBreakdown();
  });
}
// ==========================================
// OWNER DASHBOARD: THE DAILY CONTROL CENTER (ADMIN)
// ==========================================
// The Admin's first screen after sign-in. It does not change accounting automatically. The "Today"
// tab lists the work that is waiting across the whole business (office, deliveries, collections, the
// Ads Studio desk, the Clothes System): each line shows the same sum its own screen shows and has one
// button that opens the list behind the number. Month close sits beside it. The "System and plans"
// tab keeps server upkeep (encrypted backup, connections, setup tasks, plan prices) out of the way of
// daily work. Design and sources, line by line: docs/redesign/ADMIN_DASHBOARD.md.

let _controlCenter = {
  loading: false,
  loadedAt: 0,
  operations: null,
  meta: null,
  error: '',
  period: '',
  tab: 'today',         // 'today' | 'system'
  userId: '',           // whose server answers are held here (another sign-in starts clean)
  studio: null,         // the Studio desk's own counter: counts only, never a name or an amount
  studioFailed: false,
  clothesAsked: false,  // the Clothes bundle was asked for once, for its two numbers
  check: null,          // the last month check: { period, totals, blockers }
  checking: false,
  dialog: null          // the open confirmation: { kind: 'close' | 'unlock', period, blockers, busy }
};

// Platform-owner screen; still, Arabic admins deserve Arabic messages.
function ccText(en, ar) {
  return state.language === 'ar' ? ar : en;
}

// A server or network error as the admin reads it. English: the server's own sentence. Arabic: the
// shared translation of a known refusal, else the Arabic fallback (never a raw English sentence
// under an Arabic title); the server's words stay in the console for whoever supports the office.
function ccErrorText(error, fallbackEn, fallbackAr) {
  const detail = error && error.payload && error.payload.detail;
  const raw = String((typeof detail === 'string' && detail) || (detail && detail.message) || (error && error.message) || '').trim();
  if (state.language !== 'ar') return raw || fallbackEn;
  const known = raw && typeof _serverRefusalText === 'function' ? _serverRefusalText(raw) : raw;
  if (known && /[\u0600-\u06FF]/.test(known)) return known;
  if (raw) console.warn('[control-center]', raw);
  return fallbackAr;
}

function controlCenterPreviousMonth() {
  const now = new Date();
  const value = new Date(now.getFullYear(), now.getMonth() - 1, 1);
  return `${value.getFullYear()}-${String(value.getMonth() + 1).padStart(2, '0')}`;
}

function controlCenterMoney(value) {
  const number = Number(value || 0);
  return Number.isFinite(number) ? number.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : '0.00';
}

function controlCenterTimestamp(value) {
  const number = Number(value || 0);
  const never = ccText('Never', 'أبداً');
  if (!Number.isFinite(number) || number <= 0) return never;
  try { return (typeof fmtDay === 'function' ? fmtDay(number, true) : new Date(number).toLocaleString()) || never; } catch (_) { return never; }
}

// One way of writing money on this screen: thousands separator, two decimals, the currency always shown.
// In Arabic a signed number is its own left-to-right piece inside the dinar piece, as fmtLyd (07) and
// analyticsLyd (12a) write it: alone in a right-to-left piece "-1,730.00" is drawn as "1,730.00-".
function controlCenterLyd(value) {
  const text = controlCenterMoney(value);
  if (state.language !== 'ar') return `${text} LYD`;
  return controlCenterPiece(`${text[0] === '-' ? controlCenterPiece(text) : text} د.ل`, true);
}
function controlCenterUsd(value) {
  return controlCenterPiece(`$${controlCenterMoney(value)}`);
}
// In Arabic an amount is one piece with its own direction (moneyPiece, 07); this file also runs alone in its tests.
function controlCenterPiece(text, rtl) {
  return typeof moneyPiece === 'function' ? moneyPiece(text, rtl) : text;
}

function controlCenterLocale() {
  return typeof appDateLocale === 'function' ? appDateLocale() : undefined;
}

// "2026-10" as a person says it: "October 2026".
function controlCenterMonthName(period) {
  const match = /^(\d{4})-(\d{2})$/.exec(String(period || ''));
  if (!match) return String(period || '');
  try { return new Date(Number(match[1]), Number(match[2]) - 1, 1).toLocaleDateString(controlCenterLocale(), { month: 'long', year: 'numeric' }); } catch (_) { return match[0]; }
}

// "12:04", for "Server checks updated 12:04".
function controlCenterClock(value) {
  try { return new Date(Number(value) || Date.now()).toLocaleTimeString(controlCenterLocale(), { hour: '2-digit', minute: '2-digit' }); } catch (_) { return ''; }
}

// Server answers belong to the person who asked for them: another sign-in starts clean.
function controlCenterKeepSession() {
  const userId = String(state.currentUser?.id || '');
  if (_controlCenter.userId === userId) return;
  Object.assign(_controlCenter, { userId, loadedAt: 0, operations: null, meta: null, error: '', studio: null, studioFailed: false, check: null, checking: false, tab: 'today' });
  resetPlanManagerSession();
  closeControlCenterDialog(true);
}

// Month-close blockers carry a stable code; the server's English message is
// only the fallback for a code this screen does not know yet.
const CONTROL_CENTER_BLOCKER_TEXT = {
  ads_need_setup: ['Ads still need customer, amount, or payment setup', 'إعلانات تحتاج استكمال العميل أو المبلغ أو الدفع'],
  unpaid_receipts: ['Receipts are still unpaid', 'وصولات لا تزال غير مدفوعة'],
  ads_still_running: ['Ads from this month are still running (not stopped or completed)', 'إعلانات من هذا الشهر لا تزال تعمل (لم تُوقف ولم تكتمل)'],
  deliveries_open: ['Delivery jobs from this month are still open', 'مهام توصيل من هذا الشهر لا تزال مفتوحة'],
  driver_cash_not_handed_over: ['Drivers still hold cash collected for this month\'s deliveries', 'نقود توصيلات هذا الشهر لم تُسلَّم للمكتب بعد']
};
function controlCenterBlockerLine(item) {
  const pair = CONTROL_CENTER_BLOCKER_TEXT[String(item?.code || '')];
  return `${Array.isArray(pair) ? ccText(pair[0], pair[1]) : String(item?.message || item?.code || '')} (${Number(item?.count) || 0})`;
}

// Server setup tasks arrive as English sentences; show the known ones in Arabic.
const CONTROL_CENTER_SETUP_TASK_AR = {
  'Last backup is overdue - check the backup worker and the log': 'آخر نسخة احتياطية متأخرة — راجع عامل النسخ الاحتياطي والسجل',
  'Enable encrypted daily backups': 'فعّل النسخ الاحتياطي اليومي المشفّر',
  'Add a permanent backup encryption key': 'أضف مفتاح تشفير دائماً للنسخ الاحتياطية',
  'Connect private S3-compatible off-site storage': 'اربط تخزيناً خارجياً خاصاً متوافقاً مع S3',
  'Off-site backup copy is failing - check the S3 bucket, keys and region': 'النسخة الخارجية تفشل — راجع حاوية S3 والمفاتيح والمنطقة',
  'Connect an operations alert webhook': 'اربط رابط تنبيهات التشغيل (Webhook)'
};

function getControlCenterFacts() {
  const ads = getVisibleRecords(state.ads || []);
  const receipts = getVisibleRecords(state.receipts || []);
  // Ads: its "Needs setup" tab (the list "Open ads" opens), the staff Home's rule too. It used to also
  // count ads with no customer, a $0 amount or no paymentStatus: the Ads screen lists none of those
  // there (an old ad with only isPaid, or neither field, reads as paid), so the line could never be
  // followed or cleared. The month check (operations.py ads_need_setup) keeps its own wider rule.
  const setupAds = typeof getAdsVisibleToCurrentUser === 'function' && typeof isMetaAdSetupPending === 'function'
    ? getAdsVisibleToCurrentUser().filter(isMetaAdSetupPending)
    : [];
  const unpaidReceipts = receipts.filter(receipt => {
    if (String(receipt.receiptType || '').toUpperCase() === 'TRANSFER_IN') return false;
    // Canceled/Lost/Destroyed receipts are settled history, not money the
    // owner still needs to chase — they must not inflate the attention count.
    if (getReceiptPaymentState(receipt) !== 'not_paid') return false;
    // Nor is a debt the company covered in full (it keeps Not Paid by design): the month
    // close (operations.py _customer_outstanding) and the dashboard use the same rule.
    // Without coverage fields the status alone decides, as on the server.
    if ((receipt.companyCoveredUSD != null || receipt.customerOutstandingUSD != null) && typeof _receiptCustomerOutstandingUSD === 'function' && _receiptCustomerOutstandingUSD(receipt) <= 0.005) return false;
    return true;
  });
  const metaFailures = ads.filter(ad => { const code = String(ad.metaSyncErrorCode || ad.metaLastErrorCode || '').trim(); return code && !['pending_enrichment', 'insights_unavailable', 'duplicate_link'].includes(code); });  // informational states are not failures
  const metaDuplicates = ads.filter(ad => String(ad.metaSyncErrorCode || '').trim() === 'duplicate_link');  // needs an unlink, not a retry
  let snapshot = null;
  try { snapshot = typeof getCurrentProfitabilitySnapshot === 'function' ? getCurrentProfitabilitySnapshot(ads) : null; } catch (_) {}
  return {
    ads,
    receipts,
    setupAds,
    unpaidReceipts,
    metaFailures,
    metaDuplicates,
    snapshot,
    attentionCount: setupAds.length + unpaidReceipts.length + metaFailures.length + metaDuplicates.length + ((snapshot?.unpricedSpendUSD || 0) > 0.005 ? 1 : 0)
  };
}

// The "Today" figures are counted over every receipt, ad and customer. The usual redraw (a live-sync
// poll with nothing new) reuses the last count instead of counting again. The key changes with any
// record of any stored list (its version and its deleted mark), the signed-in account, the exchange
// rate, the Clothes door arriving and the minute, so a figure is never older than one minute.
let _controlCenterTodayMemo = { key: '', today: null };

function controlCenterDataKey() {
  let key = `${state.currentUser?.id}|${state.defaultExchangeRate}|${typeof clothesOwnerSummary}|${Math.floor(Date.now() / 60000)}`;
  for (const name of PERSISTED_COLLECTIONS) {
    const rows = state[name];
    if (!Array.isArray(rows)) continue;
    let mix = rows.length;
    for (const row of rows) mix = (mix * 31 + (Number(row?._lastModified) || 0) % 1000003 + (row?._deleted ? 7 : 0)) | 0;
    key += `|${mix}`;
  }
  return key;
}

// Everything the "Today" tab shows that the browser already holds. Each figure comes from the function
// its own screen uses (named beside it), so the dashboard and that screen can never disagree.
function getControlCenterToday() {
  const key = controlCenterDataKey();
  if (_controlCenterTodayMemo.key !== key) _controlCenterTodayMemo = { key, today: countControlCenterToday() };
  return _controlCenterTodayMemo.today;
}

function countControlCenterToday() {
  const facts = getControlCenterFacts();
  const debtors = shellDebtorRows();  // Collect a debt: its own list
  return {
    facts,
    reconciliation: facts.ads.filter(ad => isAdReadyForReconciliation(ad) && !isAdReconciliationDone(ad)).length,  // Reconciliation: "Ads ready for review"
    delivery: getDeliveryStats(getDeliveryRows()),  // Deliveries: its tiles and "Pending Assignment"
    overdue: debtors.filter(row => row.overdue).length,  // Collect a debt: the "Overdue" filter
    owedLyd: debtors.reduce((sum, row) => sum + row.dueLyd, 0),  // Collect a debt: its total (Home: "Owed")
    month: shellMonthCollected(facts.receipts),  // Home: "Collected this month"
    clothes: typeof clothesOwnerSummary === 'function' ? clothesOwnerSummary() : null  // the Clothes System's own door
  };
}

// The Studio desk's counter as the server hands it over (GET /api/studio/staff/pulse): whole numbers only.
function controlCenterStudioCounts(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const whole = value => (Number.isSafeInteger(value) && value > 0 ? value : 0);
  const stopRequests = whole(raw.stopRequests);
  return {
    stopRequests,
    waitingReview: whole(raw.waitingReview),
    // A stop request opens a queue row and a ticket: it is counted once, on its own line.
    otherTickets: Math.max(0, whole(raw.openTickets) - whole(raw.stopTicketsOpen)),
    paymentsWaiting: whole(raw.paymentsWaiting),
    // The lengths of the desk's own Launch and Settle lists, counted by the server for the Admin.
    toLaunch: whole(raw.toLaunch),
    toSettle: whole(raw.toSettle),
    alerts: whole(raw.alerts)
  };
}

// "Needs you today": one line per kind of waiting work, grouped by area. A line exists only while its
// count is above zero. `count` is the length of the list its button opens (a money line counts as one).
function getControlCenterAttention(today, studio) {
  const { facts, delivery, clothes } = today;
  const one = (count, single, many) => (count === 1 ? single : many);
  const groups = [];
  const group = (id, title, lines) => { const shown = lines.filter(Boolean); if (shown.length) groups.push({ id, title, lines: shown }); };
  const line = (id, count, tone, title, detail, label, open, icon = '') => (count > 0 ? { id, count, tone, title, detail, label, open, icon } : null);
  const unpriced = Number(facts.snapshot?.unpricedSpendUSD) || 0;
  const openAlerts = typeof _officeAlerts === 'object' && _officeAlerts ? Math.max(0, Math.trunc(Number(_officeAlerts.open) || 0)) : 0;

  group('office', ccText('Office', 'المكتب'), [
    line('ads-setup', facts.setupAds.length, 'amber',
      ccText(one(facts.setupAds.length, 'ad needs setup', 'ads need setup'), one(facts.setupAds.length, 'إعلان يحتاج استكمال البيانات', 'إعلانات تحتاج استكمال البيانات')),
      ccText('Add the customer, selling amount, payment and receipt.', 'أضف العميل وسعر البيع وبيانات الدفع والوصل.'),
      ccText('Open ads', 'فتح الإعلانات'), "controlCenterOpenAds('setup')"),
    line('receipts-unpaid', facts.unpaidReceipts.length, 'rose',
      ccText(one(facts.unpaidReceipts.length, 'receipt is unpaid', 'receipts are unpaid'), one(facts.unpaidReceipts.length, 'وصل غير مدفوع', 'وصولات غير مدفوعة')),
      ccText('Money customers still owe.', 'مبالغ لا تزال مستحقة على العملاء.'),
      ccText('Open receipts', 'فتح الوصولات'), 'controlCenterOpenReceipts()'),
    line('unpriced-spend', unpriced > 0.005 ? 1 : 0, 'rose',
      ccText(`${controlCenterUsd(unpriced)} of Meta spend has no purchase cost`, `إنفاق ميتا بقيمة ${controlCenterUsd(unpriced)} دون تكلفة شراء مسجلة`),
      ccText('Record the real dollar purchase so profit is not guessed.', 'سجّل التكلفة الفعلية لشراء الدولار حتى لا يُحسب الربح بالتخمين.'),
      ccText('Fix profit data', 'استكمال بيانات الربح'), "navigateTo('analytics')", 'circle-dollar-sign'),
    line('meta-duplicates', facts.metaDuplicates.length, 'amber',
      ccText(one(facts.metaDuplicates.length, 'ad shares its Meta ad with another', 'ads share one Meta ad'), one(facts.metaDuplicates.length, 'إعلان مرتبط بإعلان ميتا مستخدم في إعلان آخر', 'إعلانات مرتبطة بنفس إعلان ميتا')),
      ccText('Unlink the duplicate so both can sync again.', 'افصل الإعلان المكرر ليعود التزامن للاثنين.'),
      ccText('Review', 'مراجعة'), "controlCenterOpenAds('all')"),
    line('meta-retry', facts.metaFailures.length, 'rose',
      ccText(one(facts.metaFailures.length, 'Meta sync item needs a retry', 'Meta sync items need a retry'), one(facts.metaFailures.length, 'عنصر مزامنة ميتا يحتاج إعادة المحاولة', 'عناصر مزامنة ميتا تحتاج إعادة المحاولة')),
      ccText('The server keeps retrying; open Ads to inspect the affected rows.', 'يواصل الخادم إعادة المحاولة؛ افتح الإعلانات لمراجعة العناصر المتأثرة.'),
      ccText('Review', 'مراجعة'), "controlCenterOpenAds('all')"),
    line('reconciliation', today.reconciliation, 'blue',
      ccText(one(today.reconciliation, 'finished ad is waiting for reconciliation', 'finished ads are waiting for reconciliation'), one(today.reconciliation, 'إعلان منتهٍ بانتظار التسوية', 'إعلانات منتهية بانتظار التسوية')),
      ccText('Enter the real spend and return the rest.', 'أدخل الإنفاق الفعلي وأعد الباقي.'),
      ccText('Open', 'فتح'), "navigateTo('reconciliation')"),
    // Office alerts: the server's count of open ones (officeAlertsPulse), the Alerts screen's own list.
    line('office-alerts', openAlerts, 'amber',
      ccText(one(openAlerts, 'alert is open', 'alerts are open'), one(openAlerts, 'تنبيه مفتوح', 'تنبيهات مفتوحة')),
      ccText('Found by the server checks and still waiting for someone.', 'رصدتها فحوصات الخادم وما زالت بانتظار المتابعة.'),
      ccText('Open alerts', 'فتح التنبيهات'), "navigateTo('alerts')")
  ]);

  group('deliveries', ccText('Deliveries', 'التوصيل'), [
    line('delivery-unassigned', delivery.pendingAssignment, 'amber',
      ccText(one(delivery.pendingAssignment, 'delivery is waiting for a driver', 'deliveries are waiting for a driver'), one(delivery.pendingAssignment, 'توصيلة بانتظار تعيين سائق', 'توصيلات بانتظار تعيين سائق')),
      '', ccText('Assign', 'تعيين'), 'controlCenterOpenDeliveries()'),
    line('driver-cash', delivery.heldByDrivers, 'amber',
      ccText(one(delivery.heldByDrivers, 'delivery has cash still with its driver', 'deliveries have cash still with drivers'), one(delivery.heldByDrivers, 'توصيلة نقدها لا يزال مع السائق', 'توصيلات نقدها لا يزال مع السائقين')),
      ccText(`${controlCenterLyd(delivery.driverCashLYD)} not yet handed to the office.`, `${controlCenterLyd(delivery.driverCashLYD)} لم تُسلَّم للمكتب بعد.`),
      ccText('Open deliveries', 'فتح التوصيل'), 'controlCenterOpenDeliveries()')
  ]);

  group('collections', ccText('Collections', 'التحصيل'), [
    line('overdue', today.overdue, 'rose',
      ccText(one(today.overdue, 'customer is overdue', 'customers are overdue'), one(today.overdue, 'عميل متأخر عن السداد', 'عملاء متأخرون عن السداد')),
      ccText(`Oldest unpaid receipt older than ${SHELL_OVERDUE_DAYS} days.`, `أقدم وصل غير مدفوع تجاوز ${SHELL_OVERDUE_DAYS} يوماً.`),
      ccText('Collect', 'تحصيل'), 'controlCenterOpenOverdue()')
  ]);

  if (studio) {
    group('studio', ccText('Ads Studio', 'استوديو الإعلانات'), [
      // First in its group: a customer is waiting for their money to stop being spent.
      line('studio-stop', studio.stopRequests, 'rose',
        ccText(one(studio.stopRequests, 'stop request', 'stop requests'), one(studio.stopRequests, 'طلب إيقاف', 'طلبات إيقاف')),
        ccText('A customer asked to stop a running ad.', 'عميل طلب إيقاف إعلان يعمل.'),
        ccText('Open', 'فتح'), "controlCenterOpenDesk('tickets')"),
      line('studio-review', studio.waitingReview, 'blue',
        ccText(one(studio.waitingReview, 'request is waiting for review', 'requests are waiting for review'), one(studio.waitingReview, 'طلب بانتظار المراجعة', 'طلبات بانتظار المراجعة')),
        '', ccText('Review', 'مراجعة'), "controlCenterOpenDesk('requests')"),
      line('studio-payments', studio.paymentsWaiting, 'amber',
        ccText(one(studio.paymentsWaiting, 'payment is waiting for your confirmation', 'payments are waiting for your confirmation'), one(studio.paymentsWaiting, 'دفعة بانتظار تأكيدك', 'دفعات بانتظار تأكيدك')),
        '', ccText('Confirm', 'تأكيد'), "controlCenterOpenDesk('more')"),
      line('studio-tickets', studio.otherTickets, 'blue',
        ccText(one(studio.otherTickets, 'ticket is waiting for the team', 'tickets are waiting for the team'), one(studio.otherTickets, 'تذكرة بانتظار الفريق', 'تذاكر بانتظار الفريق')),
        ccText('Not counting stop requests.', 'دون طلبات الإيقاف.'),
        ccText('Answer', 'الرد'), "controlCenterOpenDesk('tickets')"),
      line('studio-launch', studio.toLaunch, 'blue',
        ccText(one(studio.toLaunch, 'approved request is waiting to be launched', 'approved requests are waiting to be launched'), one(studio.toLaunch, 'طلب مقبول بانتظار الإطلاق', 'طلبات مقبولة بانتظار الإطلاق')),
        ccText('Not linked to a Meta campaign yet.', 'لم تُربط بحملة في ميتا بعد.'),
        ccText('Launch', 'الإطلاق'), "controlCenterOpenDesk('launch')"),
      line('studio-settle', studio.toSettle, 'amber',
        ccText(one(studio.toSettle, 'ended ad is waiting to be settled', 'ended ads are waiting to be settled'), one(studio.toSettle, 'إعلان منتهٍ بانتظار التسوية', 'إعلانات منتهية بانتظار التسوية')),
        ccText('The final amount is not settled yet.', 'لم يُسوَّ المبلغ النهائي بعد.'),
        ccText('Settle', 'التسوية'), "controlCenterOpenDesk('settle')"),
      line('studio-alerts', studio.alerts, 'amber',
        ccText(one(studio.alerts, 'Studio alert', 'Studio alerts'), one(studio.alerts, 'تنبيه في الاستوديو', 'تنبيهات في الاستوديو')),
        ccText('From the last 24 hours, not yet acknowledged.', 'من آخر 24 ساعة، لم يُطّلع عليها بعد.'),
        ccText('Open health', 'فتح الحالة'), "controlCenterOpenDesk('health')")
    ]);
  }

  if (clothes) {
    const owed = Number(clothes.owedLYD) || 0;
    const few = Number(clothes.lowStockAt) || 0;
    group('clothes', ccText('Clothes', 'الملابس'), [
      line('clothes-low', Number(clothes.lowStock) || 0, 'amber',
        ccText(one(clothes.lowStock, 'item is running low', 'items are running low'), one(clothes.lowStock, 'صنف يوشك على النفاد', 'أصناف توشك على النفاد')),
        ccText(`${few === 2 ? 'Two' : few} pieces or fewer.`, few === 2 ? 'قطعتان أو أقل.' : `${few} قطع أو أقل.`),
        ccText('Open products', 'فتح البضاعة'), "controlCenterOpenAddress('clothes-system', 'tab=products')"),
      line('clothes-owed', owed > 0.005 ? 1 : 0, 'rose',
        ccText(`Customers still owe ${controlCenterLyd(owed)} on Clothes orders`, `متبقٍ عند الزبائن ${controlCenterLyd(owed)} في طلبات الملابس`),
        '', ccText('Open orders', 'فتح الطلبات'), "controlCenterOpenAddress('clothes-system', 'tab=orders')", 'banknote')
    ]);
  }
  return groups;
}

async function loadControlCenterStatus(force = false) {
  if (_controlCenter.loading) return;
  if (!force && _controlCenter.loadedAt && Date.now() - _controlCenter.loadedAt < 60000) return;
  // Local mode has no server to ask: the lines the browser works out stay, the rest says so.
  if (!isServerModeEnabled()) { _controlCenter.loadedAt = Date.now(); return; }
  _controlCenter.loading = true;
  _controlCenter.error = '';
  if (state.currentView === 'control-center') RenderQueue.schedule('control-center-loading');
  try {
    // The Studio hands the dashboard its desk counter through its own server door (counts only).
    const [operations, meta, studio] = await Promise.allSettled([apiOperationsStatus(), apiMetaAdsStatus(), apiJson('/api/studio/staff/pulse', { method: 'GET' }, { timeoutMs: 15000 })]);
    const errors = [];
    if (operations.status === 'fulfilled') _controlCenter.operations = operations.value;
    else errors.push(`${ccText('Server checks', 'فحوصات الخادم')}: ${ccErrorText(operations.reason, 'unavailable', 'غير متاحة')}`);
    if (meta.status === 'fulfilled') _controlCenter.meta = meta.value;
    else errors.push(`${ccText('Meta', 'ميتا')}: ${ccErrorText(meta.reason, 'unavailable', 'غير متاحة')}`);
    _controlCenter.studio = studio.status === 'fulfilled' ? controlCenterStudioCounts(studio.value) : null;
    _controlCenter.studioFailed = !_controlCenter.studio;
    _controlCenter.error = errors.join(' | ');
    _controlCenter.loadedAt = Date.now();
  } catch (error) {
    _controlCenter.error = ccErrorText(error, 'Could not load the server checks', 'تعذّر تحميل فحوصات الخادم');
  } finally {
    _controlCenter.loading = false;
    if (state.currentView === 'control-center') RenderQueue.schedule('control-center-loaded');
  }
}

function refreshControlCenter() {
  _controlCenter.loadedAt = 0;
  loadControlCenterStatus(true);
}

// A button opens the list behind its number, as the staff Home's does: an earlier search, receipt link
// (carried in the address as ?receipt=) or dropdown would leave only part of it.
function controlCenterOpenAds(mode) {
  state.adSearch = '';
  state.adReceiptFilter = '';
  state.adFilters = { status: 'all', payment: 'all', page: 'all' };
  if (mode === 'setup') state.adFilters.payment = 'pending_setup';
  if (mode === 'unpaid') state.adFilters.payment = 'not_paid';
  navigateTo('ads');
}

// Every unpaid receipt: the customer and receipt links (carried in the address as ?customer= and
// ?receipt=), the search and every dropdown left over from earlier work are dropped first, as
// openCustomerReceipts does, so the list is as long as the number said.
function controlCenterOpenReceipts() {
  state.receiptSearch = '';
  state.receiptCustomerFilter = '';
  state.receiptRecordFilter = '';
  state.receiptStatusFilter = 'unpaid';
  state.receiptPaymentFilter = 'all';
  state.receiptDateFilter = 'all';
  state.receiptDebtFilter = 'all';
  state.receiptCollectedFilter = 'all';
  state.receiptSortBy = 'newest';
  navigateTo('receipts');
}

function controlCenterOpenDeliveries() {
  state.deliveryFilter = {};
  navigateTo('deliveries');
}

// Collect a debt, already on its own "Overdue" filter.
function controlCenterOpenOverdue() {
  navigateTo('collect');
  if (state.currentView === 'collect') collectSetFilter('overdue');
}

// Opens a screen at its own address, the way a bookmark would: the screen (or its system, once its
// bundle has loaded) reads its tab from the address. The dashboard never reaches into a system.
function controlCenterOpenAddress(view, query) {
  openAddress(view, query);
}

// The Ads Studio team desk, at one of its own sections (requests, tickets, health, more).
function controlCenterOpenDesk(section) {
  controlCenterOpenAddress('ads-studio', `tab=review&section=${encodeURIComponent(section)}`);
}

function controlCenterSetTab(tab) {
  _controlCenter.tab = tab === 'system' ? 'system' : 'today';
  render();
}

function controlCenterChosenPeriod() {
  return String(document.getElementById('control-center-period')?.value || _controlCenter.period || controlCenterPreviousMonth());
}

// Where each month-close check leads, so its line can open the list behind it.
const CONTROL_CENTER_BLOCKER_OPEN = {
  ads_need_setup: ["controlCenterOpenAds('setup')", 'Open ads', 'فتح الإعلانات'],
  unpaid_receipts: ['controlCenterOpenReceipts()', 'Open receipts', 'فتح الوصولات'],
  ads_still_running: ["controlCenterOpenAds('all')", 'Open ads', 'فتح الإعلانات'],
  deliveries_open: ['controlCenterOpenDeliveries()', 'Open deliveries', 'فتح التوصيل'],
  driver_cash_not_handed_over: ['controlCenterOpenDeliveries()', 'Open deliveries', 'فتح التوصيل']
};
// What a check reads when it found nothing.
const CONTROL_CENTER_BLOCKER_CLEAR = {
  ads_need_setup: ['No ads need setup', 'لا إعلانات تحتاج استكمال البيانات'],
  unpaid_receipts: ['No receipts are unpaid', 'لا وصولات غير مدفوعة'],
  ads_still_running: ['No ads from this month are still running', 'لا إعلانات من هذا الشهر ما زالت تعمل'],
  deliveries_open: ['No delivery jobs from this month are open', 'لا مهام توصيل مفتوحة من هذا الشهر'],
  driver_cash_not_handed_over: ['No driver holds cash from this month', 'لا نقود من هذا الشهر مع السائقين']
};

function controlCenterBlockerName(item) {
  const pair = CONTROL_CENTER_BLOCKER_TEXT[String(item?.code || '')];
  return Array.isArray(pair) ? ccText(pair[0], pair[1]) : String(item?.message || item?.code || '');
}

// "Check month": the server's read-only preview. Its totals and its five checks are shown on the
// screen as lines (they used to be text inside a browser alert box).
async function previewControlCenterMonth() {
  const period = controlCenterChosenPeriod();
  if (_controlCenter.checking) return;
  _controlCenter.checking = true;
  if (state.currentView === 'control-center') render();
  try {
    const preview = await apiPreviewFinancialPeriod(period);
    _controlCenter.check = { period, totals: preview?.totals || {}, blockers: Array.isArray(preview?.blockers) ? preview.blockers : [] };
  } catch (error) {
    showNotification(ccText('Month check failed', 'فشل فحص الشهر'), ccErrorText(error, 'Please try again.', 'حاول مرة أخرى.'), 'error');
  } finally {
    _controlCenter.checking = false;
    if (state.currentView === 'control-center') render();
  }
}

// "Close month": a fresh check first, then the app's own confirmation. With open checks the server
// requires a written reason (at least 10 characters); the dialog asks for it. No rule lives here.
async function closeControlCenterMonth() {
  const period = controlCenterChosenPeriod();
  try {
    const preview = await apiPreviewFinancialPeriod(period);
    const blockers = Array.isArray(preview?.blockers) ? preview.blockers : [];
    _controlCenter.check = { period, totals: preview?.totals || {}, blockers };
    openControlCenterDialog({ kind: 'close', period, blockers });
  } catch (error) {
    showNotification(ccText('Could not close month', 'تعذر إقفال الشهر'), ccErrorText(error, 'Please try again.', 'لم يُقفل الشهر. راجع فحص الشهر ثم حاول مرة أخرى.'), 'error');
  }
}

// "Unlock": the server requires a written reason; the dialog asks for it.
function unlockControlCenterMonth(period) {
  openControlCenterDialog({ kind: 'unlock', period: String(period || ''), blockers: [] });
}

// ---- The dashboard's confirmation dialog (month close, month unlock) ----
// The app's own dialog instead of the browser's confirm and prompt boxes: it names the month, lists
// what is still open, and takes the written reason the server already requires.

function controlCenterDialogNeedsReason(dialog) {
  return dialog.kind === 'unlock' || dialog.blockers.length > 0;
}

function renderControlCenterDialog(dialog) {
  const month = Security.escapeHtml(controlCenterMonthName(dialog.period));
  const closing = dialog.kind === 'close';
  const needsReason = controlCenterDialogNeedsReason(dialog);
  const title = closing ? ccText(`Close ${month}?`, `إقفال ${month}؟`) : ccText(`Unlock ${month}?`, `فتح ${month}؟`);
  const lead = closing
    ? ccText('After closing, its receipts, ads and dollar purchases cannot be changed.', 'بعد الإقفال لا يمكن تعديل وصولاته وإعلاناته ومشتريات الدولار.')
    : ccText('Its receipts, ads and dollar purchases can be corrected again. Close it again when finished.', 'يمكن تصحيح وصولاته وإعلاناته ومشتريات الدولار من جديد. أقفله مجدداً عند الانتهاء.');
  const open = dialog.blockers.map(item => `<li><span>${Security.escapeHtml(controlCenterBlockerName(item))}</span><strong>${Number(item?.count) || 0}</strong></li>`).join('');
  const reasonLabel = closing ? ccText('Reason for closing with open items', 'سبب الإقفال مع وجود عناصر مفتوحة') : ccText('Reason for unlocking', 'سبب الفتح');
  const confirm = closing ? ccText(`Close ${month}`, `إقفال ${month}`) : ccText(`Unlock ${month}`, `فتح ${month}`);
  return `
    <div class="app-dialog-panel glass-panel w-full max-w-lg" dir="${state.language === 'ar' ? 'rtl' : 'ltr'}">
      <div class="app-dialog-titlebar">
        <h2 id="control-center-dialog-title" class="app-dialog-title">${title}</h2>
        <button type="button" onclick="closeControlCenterDialog()" class="app-dialog-close" aria-label="${ccText('Close', 'إغلاق')}"><i data-lucide="x" class="h-5 w-5"></i></button>
      </div>
      <p id="control-center-dialog-lead" class="management-dialog-lead">${lead}</p>
      ${open ? `<p class="management-dialog-note">${ccText('Still open in this month:', 'ما زال مفتوحاً في هذا الشهر:')}</p><ul class="management-dialog-list">${open}</ul>` : ''}
      ${needsReason ? `
        <label for="control-center-dialog-reason" class="management-field-label">${reasonLabel}</label>
        <textarea id="control-center-dialog-reason" rows="3" maxlength="500" dir="auto" class="glass-input w-full rounded-xl px-3 py-2" aria-describedby="control-center-dialog-hint" oninput="controlCenterDialogTyped()"></textarea>
        <p id="control-center-dialog-hint" class="management-dialog-note">${ccText('At least 10 characters. Recorded in the audit log.', '10 أحرف على الأقل. يُسجَّل في سجل التدقيق.')}</p>` : ''}
      <p id="control-center-dialog-error" class="management-dialog-error" role="alert" hidden></p>
      <div class="management-button-row">
        <button type="button" onclick="closeControlCenterDialog()" class="app-dialog-cancel management-button">${ccText('Cancel', 'إلغاء')}</button>
        <button type="button" id="control-center-dialog-confirm" onclick="confirmControlCenterDialog()" class="management-button is-primary" ${needsReason ? 'disabled' : ''}>${confirm}</button>
      </div>
    </div>`;
}

function openControlCenterDialog(dialog) {
  closeControlCenterDialog(true);
  let opener = null;
  try { opener = document.activeElement || null; } catch (_) {}
  _controlCenter.dialog = { ...dialog, busy: false, opener };
  const host = document.createElement('div');
  host.id = 'control-center-dialog';
  host.className = 'mobile-dialog-overlay app-dialog-overlay fixed inset-0 z-[80] flex items-center justify-center p-4';
  host.setAttribute('role', 'dialog');
  host.setAttribute('aria-modal', 'true');
  host.setAttribute('aria-labelledby', 'control-center-dialog-title');
  host.setAttribute('aria-describedby', 'control-center-dialog-lead');
  host.innerHTML = renderControlCenterDialog(_controlCenter.dialog);
  host.onclick = event => { if (event.target === host) closeControlCenterDialog(); };
  host.onkeydown = controlCenterDialogKeydown;
  document.body.appendChild(host);
  try { if (typeof IconQueue !== 'undefined') IconQueue.schedule(host); } catch (_) {}
  // The reason field first (there is something to type), else Cancel: never the confirming button.
  try { (host.querySelector('#control-center-dialog-reason') || host.querySelector('.app-dialog-cancel'))?.focus(); } catch (_) {}
}

function closeControlCenterDialog(force = false) {
  const dialog = _controlCenter.dialog;
  if (dialog?.busy && !force) return false;
  _controlCenter.dialog = null;
  try { document.getElementById('control-center-dialog')?.remove(); } catch (_) {}
  if (dialog && !force) { try { dialog.opener?.focus?.(); } catch (_) {} }
  return true;
}

// Escape closes; Tab stays inside the dialog.
function controlCenterDialogKeydown(event) {
  const host = document.getElementById('control-center-dialog');
  if (!host) return;
  if (event.key === 'Escape') { event.preventDefault(); closeControlCenterDialog(); return; }
  if (event.key !== 'Tab') return;
  const stops = Array.from(host.querySelectorAll('button:not([disabled]), textarea:not([disabled])'));
  if (!stops.length) return;
  const first = stops[0], last = stops[stops.length - 1];
  if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
  else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
}

// The confirming button wakes up once the reason is long enough (the server's own minimum).
function controlCenterDialogTyped() {
  const reason = String(document.getElementById('control-center-dialog-reason')?.value || '').trim();
  const confirm = document.getElementById('control-center-dialog-confirm');
  if (confirm) confirm.disabled = reason.length < 10 || !!_controlCenter.dialog?.busy;
}

async function confirmControlCenterDialog() {
  const dialog = _controlCenter.dialog;
  if (!dialog || dialog.busy) return;
  const reason = String(document.getElementById('control-center-dialog-reason')?.value || '').trim();
  const problem = document.getElementById('control-center-dialog-error');
  if (controlCenterDialogNeedsReason(dialog) && reason.length < 10) {
    if (problem) { problem.textContent = ccText('Please write at least 10 characters.', 'اكتب 10 أحرف على الأقل.'); problem.hidden = false; }
    return;
  }
  dialog.busy = true;
  const confirm = document.getElementById('control-center-dialog-confirm');
  if (confirm) confirm.disabled = true;
  const closing = dialog.kind === 'close';
  const period = dialog.period;
  try {
    if (closing) await apiCloseFinancialPeriod(period, reason);
    else await apiUnlockFinancialPeriod(period, reason);
    closeControlCenterDialog(true);
    _controlCenter.check = null;
    if (closing) showNotification(ccText('Month closed safely', 'تم إقفال الشهر بأمان'), ccText(`${period} is now protected from changes.`, `${period} أصبح محمياً من التعديل.`), 'success');
    else showNotification(ccText('Month unlocked', 'تم فتح الشهر'), ccText(`${period} can be corrected now. Close it again when finished.`, `يمكن تصحيح ${period} الآن. أقفله مجدداً عند الانتهاء.`), 'success');
    await loadControlCenterStatus(true);
  } catch (error) {
    // The dialog stays open with what was typed; the server's refusal is shown in it.
    dialog.busy = false;
    if (confirm) confirm.disabled = false;
    const text = closing
      ? ccErrorText(error, 'The month was not closed. Please try again.', 'لم يُقفل الشهر. راجع فحص الشهر ثم حاول مرة أخرى.')
      : ccErrorText(error, 'The month was not unlocked. Please try again.', 'لم يُفتح الشهر. حاول مرة أخرى.');
    if (problem) { problem.textContent = text; problem.hidden = false; }
    else showNotification(closing ? ccText('Could not close month', 'تعذر إقفال الشهر') : ccText('Could not unlock month', 'تعذر فتح الشهر'), text, 'error');
  }
}

async function runControlCenterBackup() {
  try {
    showNotification(ccText('Backup started', 'بدأ النسخ الاحتياطي'), ccText('Please keep this page open while the server creates the encrypted copy.', 'أبقِ هذه الصفحة مفتوحة بينما ينشئ الخادم النسخة المشفرة.'), 'info');
    const response = await apiRunEncryptedBackup();
    // The server answers 200 when the local copy was saved but the off-site upload failed.
    if (response?.backup?.offsiteError) showNotification(ccText('Saved on this server only', 'حُفظت على هذا الخادم فقط'), `${ccText('The off-site copy failed:', 'فشلت النسخة الخارجية:')} ${String(response.backup.offsiteError)}`, 'warning');
    else showNotification(ccText('Backup complete', 'اكتمل النسخ الاحتياطي'), response?.backup?.offsite ? ccText('Encrypted backup saved locally and off-site.', 'حُفظت النسخة المشفرة محلياً وخارجياً.') : ccText('Encrypted backup saved.', 'حُفظت النسخة المشفرة.'), 'success');
    await loadControlCenterStatus(true);
  } catch (error) {
    // 409: a backup is already running (the daily one, or an earlier press) - busy, not failed.
    if (error?.status === 409) showNotification(ccText('Backup already running', 'النسخ الاحتياطي يعمل الآن'), ccText('It will appear under Last backup when it finishes.', 'ستظهر تحت «آخر نسخة» عند انتهائه.'), 'info');
    else showNotification(ccText('Backup failed', 'فشل النسخ الاحتياطي'), ccErrorText(error, 'Please try again.', 'لم تُنشأ النسخة. حاول مرة أخرى.'), 'error');
  }
}

// ---- Subscription plans manager (owner pricing without redeploys) ----
let _planManager = { loading: false, loadedAt: 0, failedAt: 0, version: 0, plans: [], error: '', dirty: false, saving: false, addOpen: false, session: 0 };

// Unsaved prices and the copy of the catalog belong to the admin who typed and loaded them: another sign-in
// (controlCenterKeepSession) and sign-out (resetAuthenticatedServerCaches, 10) empty the editor, and the next
// draw loads the catalog again. Before, the next admin on this tab got the unsaved prices, and Save put them live.
// `session` changes, so a load or save still on its way for the emptied editor never lands in the new one.
function resetPlanManagerSession() {
  Object.assign(_planManager, { loading: false, loadedAt: 0, failedAt: 0, version: 0, plans: [], error: '', dirty: false, saving: false, addOpen: false, session: (Number(_planManager.session) || 0) + 1 });
}
// Mirrors the server's KNOWN_SERVICE_IDS; the server re-validates anyway.
const PLAN_MANAGER_SERVICE_IDS = ['international_shipping', 'local_shipping', 'warehouse', 'smart_systems', 'clothes_system', 'ad_maker'];

// The service's own name in the screen language (the raw id, e.g. clothes_system, showed in Arabic too).
function planManagerServiceName(serviceId) {
  // A Smart System sold on its own (Clothes, Ads Studio) is named in its own list.
  const service = (typeof SERVICES === 'object' && SERVICES ? SERVICES[String(serviceId)] : null)
    || (typeof SMART_SYSTEMS_CHILDREN === 'object' && SMART_SYSTEMS_CHILDREN ? SMART_SYSTEMS_CHILDREN[String(serviceId)] : null);
  if (!service) return String(serviceId);
  return String((state.language === 'ar' ? service.nameAr : service.name) || serviceId);
}

async function loadPlanManager(force = false) {
  if (_planManager.loading || !isServerModeEnabled()) return;
  if (!force && _planManager.loadedAt && Date.now() - _planManager.loadedAt < 60000) return;
  if (!force && _planManager.dirty) return; // never clobber unsaved edits
  // After a failure only Reload asks at once: every render re-asked, looping while offline.
  if (!force && _planManager.failedAt && Date.now() - _planManager.failedAt < 30000) return;
  _planManager.loading = true;
  _planManager.error = '';
  // The editor this answer is for: emptied for another sign-in meanwhile, the answer (or failure) is dropped.
  const session = _planManager.session;
  // The rows as they stood when the request left, to spot what is typed or added while it is on its way.
  const before = new Map(_planManager.plans.map(p => [String(p.id), JSON.stringify(p)]));
  try {
    const payload = await apiJson('/api/admin/subscription-plans', { method: 'GET' });
    if (session !== _planManager.session) return;
    const serverPlans = Array.isArray(payload?.plans) ? payload.plans : [];
    // Typed or added during the request (after a save, or on first load): before, the answer replaced
    // it and cleared "unsaved changes" without a word. Those rows stay, marked unsaved; the rest is the server's.
    const edited = _planManager.plans.filter(p => before.get(String(p.id)) !== JSON.stringify(p));
    const serverIds = new Set(serverPlans.map(p => String(p.id)));
    // A bundle added meanwhile under an id the server already uses must not overwrite that plan.
    const clash = edited.filter(p => !before.has(String(p.id)) && serverIds.has(String(p.id)));
    const kept = edited.filter(p => !clash.includes(p));
    const keptById = new Map(kept.map(p => [String(p.id), p]));
    _planManager.plans = serverPlans.map(p => keptById.get(String(p.id)) || p).concat(kept.filter(p => !serverIds.has(String(p.id))));
    _planManager.version = Number(payload?.version || 0);
    _planManager.loadedAt = Date.now();
    _planManager.failedAt = 0;
    _planManager.dirty = kept.length > 0;
    if (clash.length) showNotification(ccText('Duplicate id', 'معرّف مكرر'), ccText(`A plan with the id ${clash.map(p => p.id).join(', ')} already exists, so the new bundle was not added.`, `توجد خطة بالمعرّف ${clash.map(p => p.id).join('، ')} بالفعل، لذلك لم تتم إضافة الباقة الجديدة.`), 'warning');
  } catch (error) {
    if (session !== _planManager.session) return;
    _planManager.failedAt = Date.now();
    _planManager.error = ccErrorText(error, 'Could not load the plan catalog', 'تعذّر تحميل كتالوج الخطط');
  } finally {
    if (session === _planManager.session) {
      _planManager.loading = false;
      if (state.currentView === 'control-center') render();
    }
  }
}

function planManagerSetField(index, field, value) {
  const plan = _planManager.plans[Number(index)];
  if (!plan) return;
  if (field === 'priceLYD') {
    // A half-typed or malformed price ("12.", "1,234.50", "") must never
    // silently become 0 and turn a paid plan into a free one; keep the
    // previous price until the input parses.
    const raw = String(value ?? '').trim().replace(',', '.');
    const parsed = Number(raw);
    plan._priceText = String(value ?? '').slice(0, 20);  // a redraw shows what was typed ("12."), not "12.00"
    // A stray minus ("-150") is unreadable too: before, it was clamped to 0 and the plan went live as free.
    if (raw === '' || !Number.isFinite(parsed) || parsed < 0) return;
    plan.priceMinor = Math.round(parsed * 100);
  }
  else if (field === 'durationDays') plan.durationDays = Math.max(1, Math.min(3660, Math.trunc(Number(value) || 30)));
  else if (field === 'sortOrder') plan.sortOrder = Math.trunc(Number(value) || 0);
  else if (field === 'active') plan.active = value === true;
  else if (field === 'name' || field === 'nameAr') plan[field] = String(value || '').slice(0, 80);
  _planManager.dirty = true;
  // Update in place: no render() while typing (a redraw from elsewhere keeps the focus through the inputs' ids).
  const save = document.getElementById('plan-manager-save');
  if (save) save.disabled = _planManager.saving;
  document.getElementById('plan-manager-dirty')?.classList.remove('hidden');
}

async function planManagerReload() {
  if (_planManager.dirty && !await appConfirm(ccText('Discard unsaved plan changes and reload from the server?', 'تجاهل تغييرات الخطط غير المحفوظة وإعادة التحميل من الخادم؟'))) return;
  return loadPlanManager(true);
}

async function planManagerAddBundle(sure) {
  const read = id => String(document.getElementById(id)?.value || '').trim();
  const rawId = read('plan-new-id').toLowerCase().replace(/[^a-z0-9_]/g, '_').slice(0, 40);
  const name = read('plan-new-name').slice(0, 80);
  const nameAr = read('plan-new-name-ar').slice(0, 80);
  const services = PLAN_MANAGER_SERVICE_IDS.filter(sid => document.getElementById(`plan-new-svc-${sid}`)?.checked);
  if (rawId.length < 2 || !name || !nameAr || !services.length) {
    showNotification(ccText('Missing details', 'بيانات ناقصة'), ccText('A bundle needs an id, both names, and at least one service.', 'الباقة تحتاج إلى معرّف واسمين وخدمة واحدة على الأقل.'), 'warning');
    return;
  }
  if (_planManager.plans.some(p => String(p.id) === rawId)) {
    showNotification(ccText('Duplicate id', 'معرّف مكرر'), ccText('A plan with this id already exists.', 'توجد خطة بهذا المعرّف بالفعل.'), 'warning');
    return;
  }
  // An empty or unreadable price (a number box reports '' for "abc") must never silently
  // become a free bundle (as in planManagerSetField); a 0 LYD one is added only after a yes.
  const rawPrice = read('plan-new-price').replace(',', '.');
  const parsedPrice = Number(rawPrice);
  if (rawPrice === '' || !Number.isFinite(parsedPrice) || parsedPrice < 0 || parsedPrice > 1e10) {  // the server takes up to 1e12 minor
    showNotification(ccText('Enter the bundle price', 'أدخل سعر الباقة'), ccText('Type the price in LYD as a number, for example 150. Nothing was added.', 'اكتب السعر بالدينار كرقم، مثلاً 150. لم تتم إضافة الباقة.'), 'warning');
    return;
  }
  const priceMinor = Math.max(0, Math.round(parsedPrice * 100));
  // Asked once; after a yes the form is read and checked again.
  if (priceMinor === 0 && !sure) return await appConfirm(ccText('This bundle will be free for customers - add it anyway?', 'ستكون هذه الباقة مجانية للعملاء - هل تريد إضافتها على أي حال؟')) && planManagerAddBundle(1);
  _planManager.plans.push({
    id: rawId,
    serviceIds: services,
    name,
    nameAr,
    priceMinor,
    currency: 'LYD',
    durationDays: Math.max(1, Math.min(3660, Math.trunc(Number(read('plan-new-days')) || 30))),
    badge: services.length > 1 ? 'best_value' : null,
    savingsPct: null,
    active: true,
    sortOrder: 0
  });
  _planManager.dirty = true;
  render();
}

async function savePlanManager() {
  if (!_planManager.plans.length || _planManager.saving) return;
  // A price box still showing a negative number kept its previous price; saving must not pass over that in silence.
  const minusPlan = _planManager.plans.find(p => Number(String(p._priceText ?? '').trim().replace(',', '.')) < 0);
  if (minusPlan) {
    showNotification(ccText('Check the plan price', 'راجع سعر الخطة'), ccText(`The price of ${minusPlan.name || minusPlan.id} is below zero. Type a price of 0 or more. Nothing was saved.`, `سعر ${minusPlan.nameAr || minusPlan.name || minusPlan.id} أقل من صفر. اكتب سعراً يساوي 0 أو أكثر. لم يتم حفظ شيء.`), 'warning');
    return;
  }
  _planManager.saving = true;
  const session = _planManager.session;
  const sentPlans = JSON.stringify(_planManager.plans);
  if (state.currentView === 'control-center') render();
  try {
    const payload = await apiAdminSaveSubscriptionPlans(_planManager.plans.map(p => ({
      id: String(p.id),
      serviceIds: Array.isArray(p.serviceIds) ? p.serviceIds : [],
      name: String(p.name || ''),
      nameAr: String(p.nameAr || ''),
      priceMinor: Math.max(0, Math.trunc(Number(p.priceMinor) || 0)),
      currency: 'LYD',
      durationDays: Math.max(1, Math.min(3660, Math.trunc(Number(p.durationDays) || 30))),
      badge: p.badge || null,
      savingsPct: Number.isFinite(Number(p.savingsPct)) && p.savingsPct !== null && p.savingsPct !== '' ? Math.trunc(Number(p.savingsPct)) : null,
      active: p.active !== false,
      sortOrder: Math.trunc(Number(p.sortOrder) || 0)
    })), _planManager.version);
    // The catalog changed on the server for everyone: the shop's copy is refreshed whoever is signed in now.
    if (typeof refreshSubscriptionPlans === 'function') refreshSubscriptionPlans(true).catch(() => {});
    // Saved from an editor emptied since for another sign-in: its version, "unsaved" mark and "Plans saved" note
    // are not the new admin's (the old copy marked unsaved under the new version would undo this save on their Save).
    if (session !== _planManager.session) return;
    _planManager.version = Number(payload?.version || _planManager.version + 1);
    // Typed while this save was on its way: before, the reload below replaced it with the server's
    // copy and the "unsaved" hint went away without a word. It stays, marked unsaved, for the next save.
    const editedMeanwhile = JSON.stringify(_planManager.plans) !== sentPlans;
    _planManager.dirty = editedMeanwhile;
    _planManager.loadedAt = editedMeanwhile ? Date.now() : 0;
    showNotification(ccText('Plans saved', 'تم حفظ الخطط'), ccText(`Catalog version ${_planManager.version} is live — new purchases use it immediately.`, `الإصدار ${_planManager.version} من الكتالوج أصبح فعالاً — المشتريات الجديدة تستخدمه فوراً.`), 'success');
    if (!editedMeanwhile) loadPlanManager(true);
  } catch (error) {
    if (session !== _planManager.session) return;
    showNotification(ccText('Could not save plans', 'تعذر حفظ الخطط'), ccErrorText(error, 'Save failed', 'لم تُحفظ الخطط. أعد التحميل ثم حاول مرة أخرى.'), 'error');
  } finally {
    if (session === _planManager.session) {
      _planManager.saving = false;
      if (state.currentView === 'control-center') render();
    }
  }
}

function renderPlanManagerSection() {
  if (!isServerModeEnabled()) return '';
  const rows = _planManager.plans.map((plan, index) => {
    const safeName = Security.escapeHtml(String(plan.name || plan.id));
    const services = (Array.isArray(plan.serviceIds) ? plan.serviceIds : []).map(planManagerServiceName).join(' + ');
    return `
      <div class="management-plan-row grid grid-cols-2 items-center gap-2 rounded-xl bg-slate-100 p-3 text-sm dark:bg-slate-800 sm:grid-cols-[1.2fr_1fr_90px_80px_70px_70px]">
        <div class="min-w-0">
          <input aria-label="${state.language === 'ar' ? 'اسم الخطة بالإنجليزية' : 'Plan name in English'}" id="plan-${index}-name" value="${safeName}" oninput="planManagerSetField(${index}, 'name', this.value)" class="w-full rounded-lg border border-transparent bg-transparent px-1 font-bold text-slate-800 focus:border-indigo-300 dark:text-white" />
          <input aria-label="${state.language === 'ar' ? 'اسم الخطة بالعربية' : 'Plan name in Arabic'}" value="${Security.escapeHtml(String(plan.nameAr || ''))}" id="plan-${index}-name-ar" dir="rtl" oninput="planManagerSetField(${index}, 'nameAr', this.value)" class="w-full rounded-lg border border-transparent bg-transparent px-1 text-xs text-slate-500 focus:border-indigo-300" />
        </div>
        <div class="truncate text-xs text-slate-500" title="${Security.escapeHtml(String(plan.id))}">${Security.escapeHtml(services)}</div>
        <label class="text-xs text-slate-500 sm:text-right">LYD<input id="plan-${index}-price" type="number" min="0" step="0.01" value="${Security.escapeHtml(String(plan._priceText ?? (Math.max(0, Number(plan.priceMinor) || 0) / 100).toFixed(2)))}" oninput="planManagerSetField(${index}, 'priceLYD', this.value)" class="min-h-10 w-full rounded-lg border border-slate-300 px-2 font-mono font-bold dark:border-slate-700 dark:bg-slate-900" /></label>
        <label class="text-xs text-slate-500 sm:text-right">${ccText('Days', 'الأيام')}<input id="plan-${index}-days" type="number" min="1" max="3660" value="${Math.max(1, Number(plan.durationDays) || 30)}" oninput="planManagerSetField(${index}, 'durationDays', this.value)" class="min-h-10 w-full rounded-lg border border-slate-300 px-2 font-mono dark:border-slate-700 dark:bg-slate-900" /></label>
        <label class="text-xs text-slate-500 sm:text-right">${ccText('Order', 'الترتيب')}<input id="plan-${index}-order" type="number" value="${Math.trunc(Number(plan.sortOrder) || 0)}" oninput="planManagerSetField(${index}, 'sortOrder', this.value)" class="min-h-10 w-full rounded-lg border border-slate-300 px-2 font-mono dark:border-slate-700 dark:bg-slate-900" /></label>
        <label class="flex items-center justify-end gap-1 text-xs font-bold ${plan.active !== false ? 'text-emerald-600' : 'text-slate-400'}"><input type="checkbox" ${plan.active !== false ? 'checked' : ''} onchange="planManagerSetField(${index}, 'active', this.checked)" class="h-5 w-5 accent-emerald-600" />${ccText('On', 'مفعّلة')}</label>
      </div>`;
  }).join('');
  return `
      <section class="glass-panel rounded-3xl p-5 sm:p-6">
        <div class="mb-4 flex flex-wrap items-center justify-between gap-3">
          <div><div class="flex items-center gap-2"><i data-lucide="badge-dollar-sign" class="h-5 w-5 text-emerald-600"></i><h2 class="text-xl font-black text-slate-900 dark:text-white">${ccText('Subscription plans & prices', 'خطط الاشتراك والأسعار')}</h2></div>
          <p class="mt-1 text-sm text-slate-500">${ccText('Prices are LYD and live on the server — saving here changes what customers pay next, never what they already bought. Catalog version:', 'الأسعار بالدينار ومحفوظة على الخادم — الحفظ هنا يغيّر ما يدفعه العملاء لاحقاً، ولا يغيّر ما اشتروه سابقاً. إصدار الكتالوج:')} ${Number(_planManager.version) || 0}<span id="plan-manager-dirty"${_planManager.dirty ? '' : ' class="hidden"'}> · <span class="font-bold text-amber-600">${ccText('unsaved changes', 'تغييرات غير محفوظة')}</span></span></p></div>
          <div class="flex gap-2">
            <button type="button" onclick="planManagerReload()" class="min-h-11 rounded-xl border border-slate-300 px-4 font-bold text-slate-600 dark:border-slate-700 dark:text-slate-300">${ccText('Reload', 'إعادة التحميل')}</button>
            <button type="button" id="plan-manager-save" onclick="savePlanManager()" ${_planManager.dirty && !_planManager.saving ? '' : 'disabled'} class="min-h-11 rounded-xl bg-emerald-600 px-4 font-bold text-white disabled:cursor-not-allowed disabled:opacity-40">${ccText('Save all plans', 'حفظ كل الخطط')}</button>
          </div>
        </div>
        ${_planManager.error ? `<div class="mb-3 rounded-xl bg-rose-50 p-3 text-sm font-semibold text-rose-700">${Security.escapeHtml(_planManager.error)}</div>` : ''}
        <div class="space-y-2">${rows || `<div class="text-sm text-slate-500">${_planManager.loading ? ccText('Loading plans…', 'جارٍ تحميل الخطط…') : ccText('Press Reload to fetch the plan catalog.', 'اضغط «إعادة التحميل» لجلب كتالوج الخطط.')}</div>`}</div>
        <details ${_planManager.addOpen ? 'open' : ''} ontoggle="_planManager.addOpen = this.open" class="mt-4 rounded-2xl border border-slate-200 p-4 dark:border-slate-700">
          <summary class="cursor-pointer select-none font-bold text-slate-700 dark:text-slate-200">${ccText('Add a bundle (one subscription, many systems)', 'إضافة باقة (اشتراك واحد لعدة أنظمة)')}</summary>
          <div class="mt-3 grid gap-3 sm:grid-cols-2">
            <label class="text-xs font-bold text-slate-500">${ccText('Bundle id (letters/numbers/underscore)', 'معرّف الباقة (حروف إنجليزية/أرقام/شرطة سفلية)')}<input id="plan-new-id" class="mt-1 min-h-11 w-full rounded-xl border border-slate-300 px-3 dark:border-slate-700 dark:bg-slate-900" placeholder="pro_bundle" /></label>
            <label class="text-xs font-bold text-slate-500">${ccText('Price (LYD)', 'السعر (د.ل)')}<input id="plan-new-price" type="number" min="0" step="0.01" required class="mt-1 min-h-11 w-full rounded-xl border border-slate-300 px-3 dark:border-slate-700 dark:bg-slate-900" placeholder="150.00" /></label>
            <label class="text-xs font-bold text-slate-500">${ccText('Name (English)', 'الاسم (بالإنجليزية)')}<input id="plan-new-name" class="mt-1 min-h-11 w-full rounded-xl border border-slate-300 px-3 dark:border-slate-700 dark:bg-slate-900" placeholder="Pro Bundle" /></label>
            <label class="text-xs font-bold text-slate-500">${ccText('Name (Arabic)', 'الاسم (بالعربية)')}<input id="plan-new-name-ar" dir="rtl" class="mt-1 min-h-11 w-full rounded-xl border border-slate-300 px-3 dark:border-slate-700 dark:bg-slate-900" placeholder="الباقة الاحترافية" /></label>
            <label class="text-xs font-bold text-slate-500">${ccText('Duration (days)', 'المدة (بالأيام)')}<input id="plan-new-days" type="number" min="1" max="3660" value="30" class="mt-1 min-h-11 w-full rounded-xl border border-slate-300 px-3 dark:border-slate-700 dark:bg-slate-900" /></label>
            <div class="text-xs font-bold text-slate-500">${ccText('Included systems', 'الأنظمة المشمولة')}<div class="mt-1 grid grid-cols-2 gap-1">${PLAN_MANAGER_SERVICE_IDS.map(sid => `<label class="flex items-center gap-2 rounded-lg bg-slate-100 px-2 py-1.5 dark:bg-slate-800"><input id="plan-new-svc-${sid}" type="checkbox" class="h-4 w-4 accent-indigo-600" /><span class="truncate">${Security.escapeHtml(planManagerServiceName(sid))}</span></label>`).join('')}</div></div>
          </div>
          <button type="button" onclick="planManagerAddBundle()" class="mt-3 min-h-11 rounded-xl bg-indigo-600 px-4 font-bold text-white">${ccText('Add to list (save to publish)', 'أضف إلى القائمة (احفظ للنشر)')}</button>
        </details>
      </section>`;
}

// ---- Drawing ----

function controlCenterSetPeriod(value) {
  _controlCenter.period = String(value || '');
  // A check belongs to the month it read: another month hides it.
  if (_controlCenter.check && _controlCenter.check.period !== _controlCenter.period) { _controlCenter.check = null; render(); }
}

const CONTROL_CENTER_TONES = { rose: 'is-danger', amber: 'is-warning', blue: 'is-info' };

// One line of "Needs you today": how many, why, and the one button that opens the list behind the number.
function renderControlCenterLine(line) {
  return `
    <li class="management-attention-row" data-attention="${line.id}">
      <span class="management-attention-count ${CONTROL_CENTER_TONES[line.tone] || 'is-info'}">${line.icon ? `<i data-lucide="${line.icon}" class="h-4 w-4" aria-hidden="true"></i>` : `<bdi>${line.count}</bdi>`}</span>
      <span class="management-attention-text"><strong>${Security.escapeHtml(line.title)}</strong>${line.detail ? `<span>${Security.escapeHtml(line.detail)}</span>` : ''}</span>
      <button type="button" onclick="${line.open}" class="management-button">${Security.escapeHtml(line.label)}</button>
    </li>`;
}

// A small coloured word: a dot and the state.
function controlCenterChip(text, tone = '') {
  return `<span class="management-chip ${tone}"><span aria-hidden="true"></span>${Security.escapeHtml(text)}</span>`;
}

function renderControlCenterNeedsServer() {
  return `<p class="management-note">${ccText('Needs the server connection.', 'يحتاج إلى اتصال الخادم.')}</p>`;
}

// The month check on the screen: the totals and the five checks, each a line with its own button.
function renderControlCenterCheck(check) {
  const found = new Map(check.blockers.map(item => [String(item?.code || ''), item]));
  const lines = Object.keys(CONTROL_CENTER_BLOCKER_TEXT).map(code => {
    const item = found.get(code);
    found.delete(code);
    const open = CONTROL_CENTER_BLOCKER_OPEN[code];
    const button = `<button type="button" onclick="${open[0]}" class="management-button">${ccText(open[1], open[2])}</button>`;
    if (!item) return `<li class="is-clear"><span class="management-attention-count is-ok"><i data-lucide="check" class="h-4 w-4" aria-hidden="true"></i></span><span class="management-attention-text"><strong>${ccText(...CONTROL_CENTER_BLOCKER_CLEAR[code])}</strong></span>${button}</li>`;
    return `<li><span class="management-attention-count is-warning"><bdi>${Number(item.count) || 0}</bdi></span><span class="management-attention-text"><strong>${Security.escapeHtml(controlCenterBlockerName(item))}</strong></span>${button}</li>`;
  });
  // A check this screen does not know yet: the server's own sentence, with its count.
  for (const item of found.values()) lines.push(`<li><span class="management-attention-count is-warning"><bdi>${Number(item?.count) || 0}</bdi></span><span class="management-attention-text"><strong>${Security.escapeHtml(controlCenterBlockerName(item))}</strong></span></li>`);
  const totals = check.totals || {};
  const total = (label, value) => `<div><dt>${label}</dt><dd><bdi>${controlCenterUsd(value)}</bdi></dd></div>`;
  return `
    <div class="management-check" role="status" data-month-check="${Security.escapeHtml(check.period)}">
      <h3>${Security.escapeHtml(controlCenterMonthName(check.period))}: ${check.blockers.length ? ccText('items to review before closing', 'عناصر للمراجعة قبل الإقفال') : ccText('no closing problems found', 'لا توجد مشاكل تمنع الإقفال')}</h3>
      <dl class="management-check-totals">${total(ccText('Receipts', 'الوصولات'), totals.receiptVolumeUSD)}${total(ccText('Ad sales', 'مبيعات الإعلانات'), totals.adSalesUSD)}${total(ccText('Ad spend (actual)', 'الإنفاق الإعلاني الفعلي'), totals.adSpendUSD ?? totals.metaSpendUSD)}</dl>
      <ul class="management-attention-list">${lines.join('')}</ul>
    </div>`;
}

function renderControlCenterMonthCard(server, operations) {
  const periods = Array.isArray(operations.financialPeriods) ? operations.financialPeriods : [];
  const closed = periods.filter(row => String(row.status || '').toLowerCase() === 'closed');
  const last = controlCenterPreviousMonth();
  const lastClosed = closed.some(row => String(row.period || '') === last);
  const known = !!_controlCenter.operations;
  const lastName = Security.escapeHtml(controlCenterMonthName(last));
  const check = _controlCenter.check && _controlCenter.check.period === _controlCenter.period ? _controlCenter.check : null;
  return `
    <section class="management-card management-month${known && !lastClosed ? ' is-due' : ''}" aria-labelledby="control-center-month-title">
      <div class="management-section-heading"><span class="management-section-icon"><i data-lucide="lock-keyhole" class="h-5 w-5"></i></span><div><h2 id="control-center-month-title">${ccText('Month close', 'إقفال الشهر')}</h2><p>${ccText('Review first, then protect the finished month from accidental edits.', 'راجع الشهر المنتهي ثم احمه من التعديلات غير المقصودة.')}</p></div></div>
      ${!server ? renderControlCenterNeedsServer() : `
      ${known ? (lastClosed ? controlCenterChip(ccText(`${lastName} is closed`, `${lastName} مُقفل`), 'is-ok') : controlCenterChip(ccText(`${lastName} is still open`, `${lastName} لم يُقفل بعد`), 'is-warning')) : ''}
      <label for="control-center-period" class="management-field-label">${ccText('Month', 'الشهر')}</label><input id="control-center-period" type="month" max="${last}" value="${Security.escapeHtml(_controlCenter.period)}" onchange="controlCenterSetPeriod(this.value)" class="management-input">
      <div class="management-button-row"><button type="button" onclick="previewControlCenterMonth()" class="management-button" ${_controlCenter.checking ? 'disabled' : ''}>${_controlCenter.checking ? ccText('Checking…', 'جارٍ الفحص…') : ccText('Check month', 'فحص الشهر')}</button><button type="button" onclick="closeControlCenterMonth()" class="management-button is-primary">${ccText('Close month', 'إقفال الشهر')}</button></div>
      ${check ? renderControlCenterCheck(check) : ''}
      <div class="management-closed-periods">${closed.map(row => `<div data-period="${Security.escapeHtml(String(row.period || ''))}"><span><strong>${Security.escapeHtml(controlCenterMonthName(row.period))}</strong> · ${ccText('Closed', 'مُقفل')}</span><button type="button" onclick="unlockControlCenterMonth('${Security.escapeHtml(String(row.period || ''))}')" class="management-button is-warning">${ccText('Unlock', 'إعادة الفتح')}</button></div>`).join('') || `<p>${ccText('No months have been closed yet.', 'لم يُقفل أي شهر بعد.')}</p>`}</div>`}
    </section>`;
}

// What the server's setup sentences mean in plain words. The sentence itself (in Arabic where known)
// stays behind "Show technical steps" for whoever maintains the server.
const CONTROL_CENTER_SETUP_TASK_PLAIN = {
  'Last backup is overdue - check the backup worker and the log': ['The last backup is overdue.', 'آخر نسخة احتياطية متأخرة.', 'No backup file was made for two backup periods.', 'لم يُنشأ ملف نسخة احتياطية منذ فترتين.'],
  'Enable encrypted daily backups': ['Automatic encrypted backups are off.', 'النسخ الاحتياطي المشفّر التلقائي متوقف.', 'The server is not making a regular backup yet.', 'الخادم لا يُنشئ نسخة احتياطية دورية بعد.'],
  'Add a permanent backup encryption key': ['The backup encryption key is not set.', 'مفتاح تشفير النسخ الاحتياطية غير مضبوط.', 'An encrypted backup cannot be made until it is.', 'لا يمكن إنشاء نسخة مشفّرة قبل ضبطه.'],
  'Connect private S3-compatible off-site storage': ['No copy is kept outside this server.', 'لا توجد نسخة محفوظة خارج هذا الخادم.', 'Backups stay on this server only.', 'تبقى النسخ الاحتياطية على هذا الخادم فقط.'],
  'Off-site backup copy is failing - check the S3 bucket, keys and region': ['The copy outside this server is failing.', 'النسخة خارج هذا الخادم تفشل.', 'Backups are saved on this server only until the upload works again.', 'تُحفظ النسخ على هذا الخادم فقط حتى يعود الرفع للعمل.'],
  'Connect an operations alert webhook': ['Operations alerts are not connected.', 'تنبيهات التشغيل غير موصولة.', 'The server cannot send an alert when a backup or the server has a problem.', 'لا يستطيع الخادم إرسال تنبيه عند مشكلة في النسخ الاحتياطي أو الخادم.']
};

// A setup task: plain words first, the technical detail folded.
function renderControlCenterSetupTask(title, detail, steps, urgent = false) {
  return `
    <li class="management-setup-task${urgent ? ' is-urgent' : ''}">
      <p><strong>${Security.escapeHtml(title)}</strong> ${Security.escapeHtml(detail)}</p>
      ${steps ? `<details><summary>${ccText('Show technical steps', 'عرض الخطوات التقنية')}</summary><p>${Security.escapeHtml(steps)}</p></details>` : ''}
    </li>`;
}

// What both tabs need to know about the server's upkeep, worked out once.
function getControlCenterSystem() {
  const operations = _controlCenter.operations || {};
  const backup = operations.backup || {};
  const monitoring = operations.monitoring || {};
  const meta = _controlCenter.meta || {};
  const isAr = state.language === 'ar';
  const recentRate = Number(monitoring.recent_error_rate ?? monitoring.error_rate ?? 0), recentSample = Number(monitoring.recent_sample_size ?? monitoring.total_requests ?? 0);  // rolling window, not since-boot
  const p95 = Math.round(Number(monitoring.response_ms_p95 || 0));
  // "Connected" only says the S3 settings exist; a failed last upload means no copy outside this server.
  const offsiteFailed = !!(backup.offsiteConfigured && backup.lastOffsiteError);
  const backupConfigured = !!(backup.enabled && backup.encryptionReady && backup.offsiteConfigured && !offsiteFailed);
  const serverErrors = recentRate >= 0.05 && recentSample >= 50;
  const tasks = [];
  if (!meta.webhookConfigured) tasks.push(renderControlCenterSetupTask(
    ccText('Instant Meta notifications are not set up yet.', 'إشعارات ميتا الفورية لم تُضبط بعد.'),
    ccText('The app still checks Meta every few minutes.', 'يواصل التطبيق فحص ميتا كل بضع دقائق.'),
    ccText('Add ALBAYAN_META_WEBHOOK_VERIFY_TOKEN in Jelastic, then subscribe Meta to /api/meta-ads/webhook. Polling remains active until then.', 'أضف ALBAYAN_META_WEBHOOK_VERIFY_TOKEN في Jelastic، ثم اشترك في ميتا على /api/meta-ads/webhook. يبقى الفحص الدوري يعمل حتى ذلك الحين.')));
  if (serverErrors) tasks.push(renderControlCenterSetupTask(
    ccText('The server is reporting errors.', 'الخادم يسجّل أخطاء.'),
    ccText(`${(recentRate * 100).toFixed(1)}% of recent requests failed.`, `فشلت ${(recentRate * 100).toFixed(1)}% من الطلبات الأخيرة.`),
    ccText('Check the Jelastic logs.', 'راجع سجلات Jelastic.'), true));
  if (p95 >= 3000 && Number(monitoring.total_requests || 0) >= 50) tasks.push(renderControlCenterSetupTask(
    ccText('The server is answering slowly.', 'الخادم يستجيب ببطء.'),
    ccText(`The slowest normal requests take about ${p95} ms.`, `أبطأ الطلبات العادية تستغرق نحو ${p95} ms.`),
    ccText('Check database and container resources.', 'راجع موارد قاعدة البيانات والحاوية.')));
  let backupTrouble = offsiteFailed || !!backup.lastBackupError;
  (operations.setupTasks || []).forEach(task => {
    const sentence = String(task);
    const overdue = /overdue/i.test(sentence), failing = /failing/i.test(sentence);
    if (overdue || failing) backupTrouble = true;
    const plain = CONTROL_CENTER_SETUP_TASK_PLAIN[sentence];
    const steps = `${(isAr && CONTROL_CENTER_SETUP_TASK_AR[sentence]) || sentence}. ${overdue
      ? ccText('The backup worker has not produced a file for two intervals. Check the operations log and the backup volume.', 'لم يُنتج عامل النسخ الاحتياطي ملفاً منذ فترتين. راجع سجل التشغيل ومساحة النسخ الاحتياطية.')
      : failing ? ccText('The error is shown under Encrypted backup.', 'الخطأ ظاهر تحت «نسخة احتياطية مشفرة».')
      : ccText('This protection needs one server setting in Jelastic. No secret is shown in Albayan.', 'هذه الحماية تحتاج إعداداً واحداً في الخادم عبر Jelastic. لا يُعرض أي سر داخل البيان.')}`;
    // A sentence this screen does not know yet is shown as the server wrote it.
    tasks.push(plain ? renderControlCenterSetupTask(ccText(plain[0], plain[1]), ccText(plain[2], plain[3]), steps, overdue || failing) : renderControlCenterSetupTask(sentence, '', '', overdue || failing));
  });
  const connections = [
    { name: ccText('Meta read connection', 'اتصال قراءة ميتا'), ok: !!meta.configured, word: meta.configured ? ccText('Ready', 'جاهز') : ccText('Needs setup', 'يحتاج إعداداً') },
    { name: ccText('Instant Meta notifications', 'إشعارات ميتا الفورية'), ok: !!meta.webhookConfigured, soft: true, word: meta.webhookConfigured ? ccText('Ready', 'جاهزة') : ccText('Checking every few minutes', 'فحص كل بضع دقائق') },
    { name: ccText('Backup worker', 'عامل النسخ الاحتياطي'), ok: !!backup.workerRunning, word: backup.workerRunning ? ccText('Running', 'يعمل') : ccText('Not running', 'لا يعمل') },
    { name: ccText('Server health', 'حالة الخادم'), ok: recentRate < 0.05, danger: recentRate >= 0.05, word: recentSample ? `${(recentRate * 100).toFixed(1)}% ${ccText('errors', 'أخطاء')}` : ccText('Collecting data', 'جارٍ جمع البيانات'), note: `P95 ${p95} ms` }
  ];
  return { backup, offsiteFailed, backupConfigured, tasks, connections, urgent: backupTrouble || serverErrors };
}

function renderControlCenterSystem(server) {
  if (!server) return `<section class="management-card"><div class="management-section-heading"><div><h2>${ccText('System and plans', 'النظام والباقات')}</h2></div></div>${renderControlCenterNeedsServer()}</section>`;
  const { backup, offsiteFailed, tasks, connections } = getControlCenterSystem();
  return `
      <div class="management-system-layout">
        <section class="management-card" aria-labelledby="control-center-backup-title">
          <div class="management-section-heading"><span class="management-section-icon"><i data-lucide="archive-restore" class="h-5 w-5"></i></span><div><h2 id="control-center-backup-title">${ccText('Encrypted backup', 'نسخة احتياطية مشفرة')}</h2><p>${ccText('Keep a recoverable copy of your work.', 'احتفظ بنسخة يمكن استعادة العمل منها.')}</p></div></div>
          <dl class="management-facts"><div><dt>${ccText('Last backup', 'آخر نسخة')}</dt><dd>${Security.escapeHtml(controlCenterTimestamp(backup.lastBackupAt))}</dd></div><div><dt>${ccText('Off-site copy', 'النسخة الخارجية')}</dt><dd${offsiteFailed ? ' class="text-rose-600"' : ''}>${offsiteFailed ? ccText('Failing', 'متعطلة') : backup.offsiteConfigured ? ccText('Connected', 'متصلة') : ccText('Not connected', 'غير متصلة')}</dd></div>${backup.offsiteConfigured ? `<div><dt>${ccText('Last off-site copy', 'آخر نسخة خارجية')}</dt><dd>${Security.escapeHtml(controlCenterTimestamp(backup.lastOffsiteAt))}</dd></div>` : ''}</dl>
          ${backup.lastBackupError ? `<div class="management-alert">${Security.escapeHtml(backup.lastBackupError)}</div>` : ''}
          ${offsiteFailed ? `<div class="management-alert">${ccText('Off-site upload failed:', 'فشل رفع النسخة الخارجية:')} ${Security.escapeHtml(backup.lastOffsiteError)}</div>` : ''}
          <button type="button" onclick="runControlCenterBackup()" ${backup.enabled && backup.encryptionReady ? '' : 'disabled'} class="management-button is-primary management-full-button">${ccText('Create encrypted backup now', 'إنشاء نسخة مشفرة الآن')}</button>
          ${backup.enabled && backup.encryptionReady ? '' : `<p class="management-note">${ccText('Backups are not set up yet: see the setup tasks.', 'النسخ الاحتياطي لم يُضبط بعد: راجع مهام الإعداد.')}</p>`}
        </section>

        <section class="management-card" aria-labelledby="control-center-connections-title">
          <div class="management-section-heading"><span class="management-section-icon"><i data-lucide="network" class="h-5 w-5"></i></span><div><h2 id="control-center-connections-title">${ccText('Live connections', 'الاتصالات المباشرة')}</h2><p>${ccText('Readiness of the services running behind your workspace.', 'جاهزية الخدمات التي تعمل خلف مساحة العمل.')}</p></div></div>
          <ul class="management-connection-list">${connections.map(item => `<li>${controlCenterChip(item.word, item.ok ? 'is-ok' : item.danger ? 'is-danger' : item.soft ? '' : 'is-warning')}<strong>${item.name}</strong>${item.note ? `<small>${item.note}</small>` : ''}</li>`).join('')}</ul>
        </section>

        <section class="management-card management-setup" aria-labelledby="control-center-setup-title">
          <div class="management-section-heading"><span class="management-section-icon"><i data-lucide="list-checks" class="h-5 w-5"></i></span><div><h2 id="control-center-setup-title">${ccText('Setup tasks', 'مهام الإعداد')}</h2><p>${ccText('Things the server still needs. The technical steps are for whoever maintains it.', 'أمور ما زال الخادم يحتاجها. الخطوات التقنية لمن يتولى صيانته.')}</p></div><span class="management-count">${tasks.length}</span></div>
          ${tasks.length ? `<ul class="management-setup-list">${tasks.join('')}</ul>` : `<p class="management-note">${ccText('Nothing is waiting for setup.', 'لا شيء بانتظار الإعداد.')}</p>`}
        </section>
      </div>

      <div class="management-plan-workspace">${renderPlanManagerSection()}</div>`;
}

function renderControlCenterToday(server) {
  const today = getControlCenterToday();
  const groups = getControlCenterAttention(today, server ? _controlCenter.studio : null);
  const kinds = groups.reduce((sum, group) => sum + group.lines.length, 0);
  const operations = _controlCenter.operations || {};
  // The Studio's lines come from the server: while it is being asked, or when it did not answer, say so
  // (never a zero that is not known).
  const studioNote = !server ? '' : (_controlCenter.studio ? '' : _controlCenter.studioFailed
    ? `<div class="management-attention-note"><span>${ccText('Could not read the Studio desk.', 'تعذّرت قراءة مكتب الاستوديو.')}</span><button type="button" onclick="navigateTo('ads-studio')" class="management-button">${ccText('Open the desk', 'فتح المكتب')}</button></div>`
    : `<div class="management-attention-note"><span>${ccText('Checking the Studio desk…', 'جارٍ فحص مكتب الاستوديو…')}</span></div>`);
  const checkedAt = controlCenterClock(_controlCenter.loadedAt);
  const list = kinds
    ? groups.map(group => `<h3 class="management-eyebrow" id="control-center-group-${group.id}">${Security.escapeHtml(group.title)}</h3><ul class="management-attention-list" aria-labelledby="control-center-group-${group.id}">${group.lines.map(renderControlCenterLine).join('')}</ul>`).join('')
    : `<div class="management-empty"><i data-lucide="circle-check" class="h-9 w-9"></i><h3>${ccText('Nothing needs you right now.', 'لا شيء يحتاجك الآن.')}</h3><p>${ccText(`Checked at ${checkedAt}`, `آخر فحص ${checkedAt}`)}</p></div>`;
  const month = today.month;
  const monthName = (() => { try { return month.now.toLocaleDateString(controlCenterLocale(), { month: 'long', year: 'numeric' }); } catch (_) { return ''; } })();
  const versus = month.pct === null ? ccText('first month on record', 'أول شهر مُسجَّل') : ccText(`${month.pct >= 0 ? '+' : ''}${month.pct}% vs last month`, `\u2066${month.pct >= 0 ? '+' : ''}${month.pct}%\u2069 مقابل الشهر الماضي`);
  const figure = (label, value, note, open) => `<button type="button" onclick="${open}" class="management-figure"><span>${label}</span><strong><bdi>${Security.escapeHtml(value)}</bdi></strong><small>${Security.escapeHtml(note)}</small></button>`;
  const system = server ? getControlCenterSystem() : null;
  const ready = system ? system.connections.filter(item => item.ok).length : 0;
  const tiles = shellMoreTiles();
  const tileLine = id => { const tile = tiles.find(item => item.id === id); return tile ? `${tile.name} · ${tile.sub}` : ''; };
  const door = (view, icon, name, sub) => `<button type="button" onclick="navigateTo('${view}')" class="management-door"><i data-lucide="${icon}" class="h-5 w-5" aria-hidden="true"></i><span><strong>${name}</strong><small>${sub}</small></span><i data-lucide="chevron-right" class="h-4 w-4 management-direction-icon" aria-hidden="true"></i></button>`;
  return `
      <div class="management-control-layout">
        <section class="management-card management-priority-panel" aria-labelledby="control-center-needs-title">
          <div class="management-section-heading"><div><h2 id="control-center-needs-title">${ccText('Needs you today', 'يحتاجك اليوم')}</h2><p>${kinds ? ccText(`${kinds} ${kinds === 1 ? 'kind' : 'kinds'} of work ${kinds === 1 ? 'is' : 'are'} waiting`, kinds === 1 ? 'نوع واحد من العمل بالانتظار' : `${kinds} أنواع من العمل بالانتظار`) : ccText('Work across the whole business that is waiting for a decision.', 'أعمال من كل أقسام النشاط بانتظار قرار.')}</p></div><span class="management-count">${kinds}</span></div>
          ${list}
          ${studioNote}
        </section>

        <aside class="management-protection-stack" aria-label="${ccText('Money and month close', 'الأموال وإقفال الشهر')}">
          <section class="management-card" aria-labelledby="control-center-money-title">
            <div class="management-section-heading"><div><h2 id="control-center-money-title">${ccText('Money at a glance', 'الأموال في لمحة')}</h2></div></div>
            <div class="management-figures">
              ${figure(ccText('Collected this month', 'المُحصَّل هذا الشهر'), controlCenterLyd(month.collectedLyd), `${monthName} · ${versus}`, "navigateTo('analytics')")}
              ${figure(ccText('Owed by customers', 'مستحق على العملاء'), controlCenterLyd(today.owedLyd), ccText('Today', 'اليوم'), "navigateTo('collect')")}
              ${figure(ccText('Known gross profit', 'الربح الإجمالي المعروف'), controlCenterLyd(today.facts.snapshot?.knownGrossProfitLYD), ccText('Based on recorded purchase costs', 'بحسب تكاليف الشراء المسجلة'), "navigateTo('analytics')")}
              ${figure(ccText('To collect on deliveries', 'للتحصيل في التوصيل'), controlCenterLyd(today.delivery.uncollectedLYD), ccText('Today', 'اليوم'), 'controlCenterOpenDeliveries()')}
            </div>
          </section>

          ${renderControlCenterMonthCard(server, operations)}

          <section class="management-card" aria-labelledby="control-center-system-title">
            <div class="management-section-heading"><div><h2 id="control-center-system-title">${ccText('System and plans', 'النظام والباقات')}</h2></div><button type="button" onclick="controlCenterSetTab('system')" class="management-button">${ccText('Open', 'فتح')}</button></div>
            ${!server ? renderControlCenterNeedsServer() : !_controlCenter.operations ? `<p class="management-note">${_controlCenter.loading ? ccText('Checking the server…', 'جارٍ فحص الخادم…') : ccText('The server checks could not be read.', 'تعذّرت قراءة فحوصات الخادم.')}</p>` : `<p class="management-note${system.urgent ? ' is-urgent' : ''}" data-system-summary>${ccText(`Protection: ${system.backupConfigured ? 'set up' : 'setup needed'}`, `الحماية: ${system.backupConfigured ? 'مهيّأة' : 'تحتاج إعداداً'}`)} · ${ccText(`Connections: ${ready} of ${system.connections.length} ready`, `الاتصالات: ${ready} من ${system.connections.length} جاهزة`)} · ${ccText(`${system.tasks.length} setup ${system.tasks.length === 1 ? 'task' : 'tasks'}`, `مهام الإعداد: ${system.tasks.length}`)}</p>`}
          </section>
        </aside>
      </div>

      <nav class="management-doors" aria-label="${ccText('Areas', 'الأقسام')}">
        ${door('analytics', 'megaphone', ccText('Albayan Manager', 'مدير البيان'), tileLine('ads'))}
        ${door('deliveries', 'truck', ccText('Deliveries', 'التوصيل'), tiles.find(item => item.id === 'deliveries')?.sub || '')}
        ${door('ads-studio', 'rocket', ccText('Ads Studio', 'استوديو الإعلانات'), ccText('Team desk', 'مكتب الفريق'))}
        ${door('clothes-system', 'shirt', ccText('Clothes System', 'نظام الملابس'), ccText('Stock and orders', 'المخزون والطلبات'))}
        ${door('users', 'users', ccText('Team', 'الفريق'), tiles.find(item => item.id === 'users')?.sub || '')}
        ${door('services-hub', 'grid-3x3', ccText('Services', 'الخدمات'), ccText('All platform services', 'كل خدمات المنصة'))}
      </nav>`;
}

function renderControlCenterView() {
  if (!isAdminRole(state.currentUser?.role)) return renderNoAccessView();
  controlCenterKeepSession();
  const server = isServerModeEnabled();
  if (!_controlCenter.period) _controlCenter.period = controlCenterPreviousMonth();
  if (!_controlCenter.loading && (!_controlCenter.loadedAt || Date.now() - _controlCenter.loadedAt > 60000)) {
    setTimeout(() => loadControlCenterStatus(false), 0);
  }
  if (server && !_planManager.loading && !_planManager.loadedAt && (!_planManager.failedAt || Date.now() - _planManager.failedAt > 30000)) {
    setTimeout(() => loadPlanManager(false), 0);
  }
  // The Clothes System hands over its two numbers through its own bundle: asked for once, and only
  // when there are Clothes records to count.
  if (typeof clothesOwnerSummary !== 'function' && !_controlCenter.clothesAsked && ((state.clothesProducts || []).length || (state.clothesOrders || []).length)) {
    _controlCenter.clothesAsked = true;
    setTimeout(() => ensureClothesSystemLoaded().then(() => { if (state.currentView === 'control-center' && typeof clothesOwnerSummary === 'function') render(); }), 0);
  }
  const isAr = state.language === 'ar';
  const system = _controlCenter.tab === 'system';
  const today = (() => { try { return new Date().toLocaleDateString(controlCenterLocale(), { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }); } catch (_) { return ''; } })();
  const live = !server ? ccText('This device only (local mode)', 'هذا الجهاز فقط (الوضع المحلي)')
    : _serverLiveSync.startupLoadPending ? ccText('Loading your records…', 'جارٍ تحميل سجلاتك…')
    : _serverLiveSync.failStreak > 0 ? ccText('Connection lost: showing the last figures', 'انقطع الاتصال: تُعرض آخر الأرقام')
    : ccText('Figures are live', 'الأرقام مباشرة');
  const checks = !server ? '' : _controlCenter.loading ? ccText('Checking server…', 'جارٍ فحص الخادم…')
    : _controlCenter.error ? ccText('Some checks could not be read', 'تعذّرت قراءة بعض الفحوصات')
    : _controlCenter.loadedAt ? ccText(`Server checks updated ${controlCenterClock(_controlCenter.loadedAt)}`, `تحديث فحوصات الخادم ${controlCenterClock(_controlCenter.loadedAt)}`)
    : ccText('Waiting for checks', 'بانتظار الفحوصات');
  const tab = (id, label) => `<button type="button" onclick="controlCenterSetTab('${id}')" class="management-tab${_controlCenter.tab === id ? ' is-active' : ''}" aria-pressed="${_controlCenter.tab === id ? 'true' : 'false'}">${label}</button>`;
  return `
    <div class="management-workspace control-workspace" dir="${isAr ? 'rtl' : 'ltr'}" data-control-tab="${_controlCenter.tab}">
      <header class="management-hero">
        <div class="management-hero-copy"><h1>${ccText('Daily Control Center', 'مركز المتابعة اليومي')}</h1><p>${Security.escapeHtml(today)} · ${live}</p></div>
        <div class="management-hero-side">
          <div class="management-tabs" role="group" aria-label="${ccText('What to show', 'ما يُعرض')}">${tab('today', ccText('Today', 'اليوم'))}${tab('system', ccText('System and plans', 'النظام والباقات'))}</div>
          ${server ? `<span class="management-status ${_controlCenter.error ? 'is-warning' : ''}" role="status"><span aria-hidden="true"></span>${checks}</span>` : ''}
          <button type="button" onclick="refreshControlCenter()" class="management-button"><i data-lucide="refresh-cw" class="h-4 w-4 ${_controlCenter.loading ? 'animate-spin' : ''}"></i>${ccText('Refresh', 'تحديث')}</button>
        </div>
      </header>

      ${_controlCenter.error ? `<div class="management-alert" role="alert"><strong>${ccText('Server checks could not be read. Try again.', 'تعذّرت قراءة فحوصات الخادم. حاول مرة أخرى.')}</strong><details><summary>${ccText('Show technical steps', 'عرض الخطوات التقنية')}</summary><p>${Security.escapeHtml(_controlCenter.error)}</p></details></div>` : ''}

      ${system ? renderControlCenterSystem(server) : renderControlCenterToday(server)}
    </div>`;
}
// PERMISSIONS MANAGER ARABIC TEXT (lazy admin-tools.js): ~14 KB of Arabic does
// not fit the startup budget. Keyed by the PERMISSION_MODULES / PERMISSION_TEMPLATES
// keys (which never change); permText() in the startup bundle reads it through
// permissionTextAr() and shows the English text until this bundle has loaded.
// Entries are [name, description].
const PERMISSION_TEXT_AR = {
  modules: {
    analytics: ['التحليلات', 'الوصول إلى لوحة المعلومات والتقارير'],
    ads: ['الإعلانات', 'إدارة الحملات الإعلانية'],
    receipts: ['الوصولات', 'إدارة الوصولات والمدفوعات'],
    customers: ['العملاء', 'إدارة علاقات العملاء'],
    pages: ['الصفحات', 'إدارة الصفحات'],
    deliveries: ['التوصيل', 'عمليات التوصيل'],
    users: ['المستخدمون', 'إدارة المستخدمين'],
    settings: ['الإعدادات', 'إعدادات النظام'],
    auditLogs: ['سجل التدقيق', 'سجل تتبع العمليات في النظام'],
    clothesProducts: ['الملابس — البضاعة', 'نظام الملابس: المنتجات والمخزون'],
    clothesShipments: ['الملابس — الشحنات', 'نظام الملابس: الشحنات القادمة'],
    clothesOrders: ['الملابس — الطلبات', 'نظام الملابس: طلبات الزبائن'],
    clothesSettings: ['الملابس — الإعدادات', 'نظام الملابس: الإعدادات الشخصية (سعر الصرف)'],
    adCampaignRequests: ['استوديو الإعلانات — طلبات الحملات', 'مسودات حملات العملاء الذاتية واعتمادها']
  },
  perms: {
    'analytics.view': ['عرض التحليلات', 'عرض لوحة المعلومات والتقارير'],
    'analytics.export': ['تصدير التقارير', 'تصدير بيانات التحليلات إلى CSV/PDF'],
    'analytics.viewFinancials': ['عرض الأرقام المالية', 'عرض الإيرادات والمؤشرات المالية'],
    'analytics.viewSensitive': ['عرض البيانات الحساسة', 'عرض التفاصيل المالية المفصّلة'],

    'ads.view': ['عرض الإعلانات', 'عرض كل الحملات الإعلانية'],
    'ads.viewOwn': ['عرض إعلاناته فقط', 'عرض الإعلانات التي أنشأها بنفسه فقط'],
    'ads.add': ['إنشاء إعلانات', 'إنشاء حملات إعلانية جديدة'],
    'ads.edit': ['تعديل الإعلانات', 'تعديل أي حملة إعلانية'],
    'ads.editOwn': ['تعديل إعلاناته فقط', 'تعديل الإعلانات التي أنشأها بنفسه فقط'],
    'ads.delete': ['حذف الإعلانات', 'حذف الحملات الإعلانية'],
    'ads.changeStatus': ['تغيير الحالة', 'تغيير حالة الإعلان (إيقاف مؤقت، إيقاف، إكمال)'],
    'ads.stopAd': ['إيقاف الإعلانات', 'إيقاف الإعلانات الجارية وإرجاع المبالغ'],
    'ads.assignDelivery': ['إسناد التوصيل', 'إسناد مهام التوصيل إلى السائقين'],
    'ads.viewPhotos': ['عرض الصور', 'عرض صور الإعلانات ولقطات الشاشة'],
    'ads.uploadPhotos': ['رفع الصور', 'رفع صور الإعلانات'],

    'receipts.view': ['عرض الوصولات', 'عرض كل الوصولات'],
    'receipts.viewOwn': ['عرض وصولاته فقط', 'عرض الوصولات التي أنشأها بنفسه فقط'],
    'receipts.add': ['إنشاء وصولات', 'إنشاء وصولات جديدة'],
    'receipts.edit': ['تعديل الوصولات', 'تعديل أي وصل'],
    'receipts.editOwn': ['تعديل وصولاته فقط', 'تعديل الوصولات التي أنشأها بنفسه فقط'],
    'receipts.delete': ['حذف الوصولات', 'حذف الوصولات'],
    'receipts.markCollected': ['تسجيل التحصيل', 'تعليم الوصولات كمحصَّلة'],
    'receipts.transfer': ['تحويل الرصيد', 'تحويل الرصيد بين الحسابات'],
    'receipts.viewHistory': ['عرض السجل', 'عرض سجل تعديلات الوصل'],
    'receipts.export': ['تصدير الوصولات', 'تصدير بيانات الوصولات'],

    'customers.view': ['عرض العملاء', 'عرض كل العملاء'],
    'customers.viewOwn': ['عرض عملائه فقط', 'عرض العملاء المسندين إليه فقط'],
    'customers.add': ['إضافة عملاء', 'إضافة عملاء جدد'],
    'customers.edit': ['تعديل العملاء', 'تعديل بيانات العملاء'],
    'customers.editOwn': ['تعديل عملائه فقط', 'تعديل العملاء المسندين إليه فقط'],
    'customers.delete': ['حذف العملاء', 'حذف العملاء'],
    'customers.viewBalance': ['عرض الرصيد', 'عرض الرصيد المالي للعميل'],
    'customers.viewContacts': ['عرض أرقام التواصل', 'عرض أرقام هواتف العملاء'],
    'customers.export': ['تصدير العملاء', 'تصدير بيانات العملاء'],

    'pages.view': ['عرض الصفحات', 'عرض كل الصفحات'],
    'pages.add': ['إضافة صفحات', 'إضافة صفحات جديدة'],
    'pages.edit': ['تعديل الصفحات', 'تعديل بيانات الصفحات'],
    'pages.delete': ['حذف الصفحات', 'حذف الصفحات'],
    'pages.linkCustomers': ['ربط العملاء', 'ربط العملاء بالصفحات'],

    'deliveries.view': ['عرض التوصيلات', 'عرض كل عمليات التوصيل'],
    'deliveries.viewOwn': ['عرض توصيلاته فقط', 'عرض التوصيلات المسندة إليه فقط'],
    'deliveries.accept': ['قبول التوصيلات', 'قبول التوصيلات المسندة إليه'],
    'deliveries.complete': ['إكمال التوصيلات', 'تعليم التوصيلات كمكتملة'],
    'deliveries.markCollected': ['تسجيل التحصيل', 'تعليم مبالغ التوصيل كمحصَّلة'],
    'deliveries.assign': ['إسناد التوصيلات', 'إسناد التوصيلات إلى السائقين'],
    'deliveries.reassign': ['إعادة إسناد التوصيلات', 'نقل التوصيلات إلى سائق آخر'],
    'deliveries.viewStats': ['عرض الإحصائيات', 'عرض إحصائيات التوصيل'],

    'users.view': ['عرض المستخدمين', 'عرض كل المستخدمين'],
    'users.add': ['إضافة مستخدمين', 'إضافة مستخدمين جدد'],
    'users.edit': ['تعديل المستخدمين', 'تعديل بيانات المستخدمين'],
    'users.delete': ['حذف المستخدمين', 'حذف المستخدمين'],
    'users.managePermissions': ['إدارة الصلاحيات', 'إدارة صلاحيات المستخدمين'],
    'users.changeRole': ['تغيير الأدوار', 'تغيير أدوار المستخدمين'],
    'users.resetPassword': ['إعادة تعيين كلمة المرور', 'إعادة تعيين كلمات مرور المستخدمين'],
    'users.viewActivity': ['عرض النشاط', 'عرض سجلات نشاط المستخدمين'],

    'settings.view': ['عرض الإعدادات', 'عرض إعدادات النظام'],
    'settings.edit': ['تعديل الإعدادات', 'تعديل إعدادات النظام'],
    'settings.manageExchangeRate': ['إدارة سعر الصرف', 'تغيير أسعار الصرف'],

    'auditLogs.view': ['عرض سجل التدقيق', 'عرض كل سجلات التدقيق'],
    'auditLogs.viewOwn': ['عرض سجله فقط', 'عرض نشاطه الشخصي فقط'],
    'auditLogs.export': ['تصدير السجلات', 'تصدير سجلات التدقيق'],
    'auditLogs.clear': ['مسح السجلات', 'مسح سجلات التدقيق'],

    'clothesProducts.view': ['عرض كل البضاعة', 'عرض بضاعة كل المستخدمين (موظفو المنصة)'],
    'clothesProducts.viewOwn': ['عرض بضاعته فقط', 'عرض المنتجات التي أنشأها بنفسه فقط (مشترك)'],
    'clothesProducts.add': ['إضافة بضاعة', 'إنشاء منتجات جديدة'],
    'clothesProducts.edit': ['تعديل كل البضاعة', 'تعديل أي منتج'],
    'clothesProducts.editOwn': ['تعديل بضاعته فقط', 'تعديل المنتجات التي أنشأها بنفسه فقط'],
    'clothesProducts.delete': ['حذف كل البضاعة', 'حذف أي منتج'],
    'clothesProducts.deleteOwn': ['حذف بضاعته فقط', 'حذف المنتجات التي أنشأها بنفسه فقط'],

    'clothesShipments.view': ['عرض كل الشحنات', 'عرض شحنات كل المستخدمين (موظفو المنصة)'],
    'clothesShipments.viewOwn': ['عرض شحناته فقط', 'عرض الشحنات التي أنشأها بنفسه فقط (مشترك)'],
    'clothesShipments.add': ['إضافة شحنات', 'إنشاء شحنات جديدة'],
    'clothesShipments.edit': ['تعديل كل الشحنات', 'تعديل أي شحنة'],
    'clothesShipments.editOwn': ['تعديل شحناته فقط', 'تعديل الشحنات التي أنشأها بنفسه فقط'],
    'clothesShipments.delete': ['حذف كل الشحنات', 'حذف أي شحنة'],
    'clothesShipments.deleteOwn': ['حذف شحناته فقط', 'حذف الشحنات التي أنشأها بنفسه فقط'],

    'clothesOrders.view': ['عرض كل الطلبات', 'عرض طلبات كل المستخدمين (موظفو المنصة)'],
    'clothesOrders.viewOwn': ['عرض طلباته فقط', 'عرض الطلبات التي أنشأها بنفسه فقط (مشترك)'],
    'clothesOrders.add': ['إضافة طلبات', 'إنشاء طلبات جديدة'],
    'clothesOrders.edit': ['تعديل كل الطلبات', 'تعديل أي طلب'],
    'clothesOrders.editOwn': ['تعديل طلباته فقط', 'تعديل الطلبات التي أنشأها بنفسه فقط'],
    'clothesOrders.delete': ['حذف كل الطلبات', 'حذف أي طلب'],
    'clothesOrders.deleteOwn': ['حذف طلباته فقط', 'حذف الطلبات التي أنشأها بنفسه فقط'],

    'clothesSettings.viewOwn': ['عرض إعداداته', 'عرض إعدادات الملابس الخاصة به'],
    'clothesSettings.add': ['إنشاء الإعدادات', 'إنشاء سجل إعداداته الخاص'],
    'clothesSettings.editOwn': ['تعديل إعداداته', 'تعديل إعدادات الملابس الخاصة به'],

    'adCampaignRequests.view': ['عرض كل الطلبات', 'عرض كل طلبات حملات العملاء'],
    'adCampaignRequests.viewOwn': ['عرض طلباته فقط', 'عرض طلبات الحملات التي أنشأها بنفسه فقط'],
    'adCampaignRequests.add': ['إنشاء طلبات', 'إنشاء مسودات حملات'],
    'adCampaignRequests.edit': ['تعديل كل الطلبات', 'تعديل أي طلب حملة قابل للتعديل'],
    'adCampaignRequests.editOwn': ['تعديل طلباته فقط', 'تعديل مسوداته والتعديلات المطلوبة منه'],
    'adCampaignRequests.delete': ['حذف كل الطلبات', 'حذف طلبات الحملات المسموح بحذفها'],
    'adCampaignRequests.deleteOwn': ['حذف طلباته فقط', 'حذف مسوداته المسموح بحذفها'],
    'adCampaignRequests.submit': ['إرسال أي طلب', 'إرسال أي حملة مؤهلة للمراجعة'],
    'adCampaignRequests.submitOwn': ['إرسال طلباته', 'إرسال حملاته لمراجعة الموظفين'],
    'adCampaignRequests.review': ['مراجعة الطلبات', 'الاعتماد أو الرفض أو طلب تعديلات'],
    'adCampaignRequests.stop': ['إيقاف أي حملة', 'إيقاف أي حملة معتمدة وإرجاع ميزانيتها غير المصروفة'],
    'adCampaignRequests.stopOwn': ['إيقاف حملاته', 'إيقاف حملاته المعتمدة قبل بدئها مع استرجاع كامل']
  },
  templates: {
    fullAdmin: ['مدير بصلاحيات كاملة', 'وصول كامل إلى كل الميزات'],
    manager: ['مدير عمليات', 'إدارة العمليات دون إعدادات النظام'],
    salesAgent: ['مندوب مبيعات', 'المبيعات وإدارة العملاء'],
    deliveryDriver: ['سائق توصيل', 'عمليات التوصيل فقط'],
    accountant: ['محاسب', 'الوصول إلى الإدارة المالية'],
    viewer: ['قراءة فقط', 'عرض فقط دون أي تعديل'],
    clothesSubscriber: ['مشترك نظام الملابس', 'يدير تجارة الملابس الخاصة به ويرى بياناته فقط'],
    adsStudioCustomer: ['عميل استوديو الإعلانات', 'ينشئ حملاته الإعلانية ويرسلها فقط'],
    adsStudioReviewer: ['مراجع استوديو الإعلانات', 'يراجع حملات العملاء دون الوصول إلى البيانات المالية الداخلية'],
    appReviewDemo: ['حساب مراجعة المتجر', 'لمراجع المتجر: يرى فقط السجلات التي أنشأها هذا الحساب']
  }
};
// The startup bundle's typeof-guarded entry point (a function, like every lazy bundle's: a startup
// check of a later script's const can stay "undefined" once that check has run hot in a vm sandbox).
function permissionTextAr() { return PERMISSION_TEXT_AR; }
// TRACKING SCREENS, shared part (lazy, admin-tools.js): the Daily summary (12f), the Customer
// statement (12g) and the Office alerts (12h). The startup bundle holds only their routes, menu lines,
// the statement's customer id and the open-alerts count (src/12b0-admin-tools-loader.js).
//
// These screens only READ. Every money figure comes from a function another screen already uses, so a
// number here is the number there; USD and LYD stay side by side and are never added together.

// renderView() hands the three views here once the bundle is loaded.
function renderTrackingView(view) {
  if (view === 'today') return renderTodayView();
  if (view === 'statement') return renderStatementView();
  return renderOfficeAlertsView();
}

// Sign-out: nothing one account read may be shown to the next (called from the live-sync reset).
function trackingReset() {
  if (typeof todayReset === 'function') todayReset();
  if (typeof statementReset === 'function') statementReset();
  if (typeof officeAlertsReset === 'function') officeAlertsReset();
}

// A stored date as a calendar day on this device, "YYYY-MM-DD", or '' when it cannot be read.
// A plain day ("2026-11-19", or the same day written as midnight UTC) is that calendar day; a real
// timestamp falls on the day it shows on this device. The same reading as fmtDay and the
// Reconciliation screen (getAdReconciliationCalendarDay), so the three never disagree about a day.
function trackingDayKey(value) {
  if (value == null || value === '') return '';
  if (typeof value === 'string') {
    const raw = value.trim();
    const plain = (!raw.includes('T') || /T00:00:00(\.000)?Z$/.test(raw)) ? raw.match(/^(\d{4})-(\d{2})-(\d{2})/) : null;
    if (plain) {
      const probe = new Date(Number(plain[1]), Number(plain[2]) - 1, Number(plain[3]));
      return probe.getFullYear() === Number(plain[1]) && probe.getMonth() === Number(plain[2]) - 1 && probe.getDate() === Number(plain[3])
        ? `${plain[1]}-${plain[2]}-${plain[3]}` : '';
    }
  }
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime())) return '';
  const pad = n => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

// The day key `days` calendar days after (or before) a day key; DST-safe (noon arithmetic).
function trackingShiftDay(dayKey, days) {
  const m = String(dayKey || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return '';
  const date = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 12);
  date.setDate(date.getDate() + Math.trunc(Number(days) || 0));
  return trackingDayKey(date);
}

// A time for sorting rows by date: milliseconds, or 0 when the value cannot be read.
function trackingTime(value) {
  if (value == null || value === '') return 0;
  const key = typeof value === 'string' ? trackingDayKey(value) : '';
  const plain = typeof value === 'string' && (!value.includes('T') || /T00:00:00(\.000)?Z$/.test(value.trim()));
  if (plain && key) { const [y, m, d] = key.split('-').map(Number); return new Date(y, m - 1, d).getTime(); }
  const ts = new Date(value).getTime();
  return Number.isFinite(ts) ? ts : 0;
}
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
// OFFICE ALERTS (lazy, admin-tools.js): the "alerts" view.
// The server checks the office's records on a schedule and keeps one alert for each thing that needs a
// person (server/office_alerts.py). This screen lists the alerts this account may see, lets a person
// acknowledge one, and gives the Admin the limits, the channel switch and "Check now".
// It never writes a receipt, an ad or a customer. A name is shown only for a record this device holds
// and this account may see; anything else is shown by its reference alone.

// The list on screen. A new object is made at sign-out, for another account and for the other filter:
// an answer that belongs to an object no longer here is dropped (see `mine` in each request). An
// acknowledge belongs to the sign-in, not to a filter: its answer lands on the list shown when it arrives.
function officeAlertsNewList(filter = 'open') {
  return {
    userId: String(state.currentUser?.id || ''),
    filter,             // 'open' | 'all'
    rows: [],           // newest first, in the server's order
    nextBefore: '',     // what "Show older" sends; '' when nothing is older
    older: false,       // older pages were added under the first one
    loaded: false,
    loadedAt: 0,
    reading: '',        // '' | 'first' | 'older': one read at a time
    error: '',
    errorOlder: false,
    failedAt: 0,
    stale: false,       // the open count moved (officeAlertsOnPulse) or a row changed during a read
    changes: 0,         // answers to "Acknowledge" so far: a list read that started before one is not shown
    acking: new Set(),  // ids being acknowledged; Open/All keeps the same set (officeAlertsSetFilter)
    openCount: null,
    lastCheckAt: null,
    enabled: null,
    channelConfigured: null
  };
}

// The Admin's settings card. `typed`, `flags` and `kinds` hold only what the Admin changed and has not saved.
function officeAlertsNewSettings() {
  return {
    userId: String(state.currentUser?.id || ''),
    loaded: false,
    reading: false,
    error: '',
    failedAt: 0,
    server: null,       // the settings as the server last gave them
    version: null,
    channelConfigured: null,
    typed: {},          // number box -> its text
    flags: {},          // 'enabled' | 'sendToChannel' -> chosen
    kinds: {},          // kind -> chosen
    problems: {},       // number box -> true after a Save that found it out of range
    saving: false,
    checking: false,
    check: null,        // the last "Check now": { raised, resolved, openCount, busy }
    checkProblem: ''
  };
}

let _officeAlertsList = officeAlertsNewList();
let _officeAlertsSettings = officeAlertsNewSettings();

// Number boxes of the settings card: name, lowest, highest. The server's own ranges; it checks them again.
const _officeAlertsFields = [
  ['deliveryStuckHours', 1, 720],
  ['adEndingDays', 0, 14],
  ['receiptOverdueDays', 1, 365],
  ['refundLargeUSD', 1, 100000],
  ['adBudgetLowPercent', 1, 50],
  ['checkEveryMinutes', 5, 1440]
];
const _officeAlertsKindOrder = ['delivery_stuck', 'ad_ending', 'ad_budget_low', 'receipt_overdue', 'ad_refund_large', 'receipt_unsettled'];
const _officeAlertsPageSize = 20;

// Sign-out (trackingReset): nothing one account read is shown to the next, and no answer still on its
// way is accepted.
function officeAlertsReset() {
  _officeAlertsList = officeAlertsNewList();
  _officeAlertsSettings = officeAlertsNewSettings();
}

// Another account on this device starts clean, even when no sign-out was seen in between.
function officeAlertsKeepSession() {
  const userId = String(state.currentUser?.id || '');
  if (_officeAlertsList.userId !== userId || _officeAlertsSettings.userId !== userId) officeAlertsReset();
}

function officeAlertsRedraw() {
  if (state.currentView === 'alerts') render();
}

// The startup pulse saw the open count change: the next draw of the screen reads the list again.
// No timer starts here. A list that counted the same number itself is already as new as the count.
function officeAlertsOnPulse(open) {
  const list = _officeAlertsList;
  if (list.loaded && !list.reading && !list.error && list.openCount === open) return;
  list.stale = true;
}

// ---- small readers ----

// A problem as the person reads it. English: the server's own sentence. Arabic: the shared
// translation of a known refusal, else the Arabic fallback (never a raw English sentence).
function officeAlertsProblem(error, fallbackEn, fallbackAr) {
  if (!error || !error.status) return shellText('Could not reach the server. Check the connection and try again.', 'تعذّر الوصول إلى الخادم. تحقّق من الاتصال ثم حاول مرة أخرى.');
  const detail = error.payload && error.payload.detail;
  const raw = String((typeof detail === 'string' && detail) || error.message || '').trim();
  if (state.language !== 'ar') return raw || fallbackEn;
  const known = raw && typeof _serverRefusalText === 'function' ? _serverRefusalText(raw) : raw;
  if (known && /[\u0600-\u06FF]/.test(known)) return known;
  if (raw) console.warn('[office-alerts]', raw);
  return fallbackAr;
}

// One alert as this screen keeps it. Anything that is not an object is left out; a missing field is
// unknown (never a guessed value).
function officeAlertsClean(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const text = (value, max) => (typeof value === 'string' || typeof value === 'number' ? String(value).trim().slice(0, max) : '');
  return {
    id: text(raw.id, 120),
    kind: text(raw.kind, 60),
    relatedType: text(raw.relatedType, 30),
    relatedId: text(raw.relatedId, 120),
    details: raw.details && typeof raw.details === 'object' && !Array.isArray(raw.details) ? raw.details : {},
    firstAt: raw.firstAt ?? null,
    lastAt: raw.lastAt ?? null,
    resolvedAt: raw.resolvedAt || null,
    acknowledgedAt: raw.acknowledgedAt || null,
    acknowledgedBy: text(raw.acknowledgedBy, 120),
    version: raw.version
  };
}

// Whether the server lists any kind of alert to this account (visible_kinds in server/office_alerts.py):
// an Admin every kind, the Delivery role none, anyone else delivery_stuck with deliveries.assign,
// ad_ending with ads.view, receipt_overdue with receipts.view and customers.viewBalance.
function officeAlertsSeesAKind() {
  const role = state.currentUser?.role;
  if (isAdminRole(role)) return true;
  if (isDeliveryRole(role)) return false;
  return currentUserHasPermission('deliveries', 'assign') || currentUserHasPermission('ads', 'view')
    || (currentUserHasPermission('receipts', 'view') && currentUserHasPermission('customers', 'viewBalance'));
}

// "Open" is the server's meaning: not acknowledged and not resolved.
function officeAlertsIsOpen(alert) {
  return !alert.acknowledgedAt && !alert.resolvedAt;
}

// A whole number of hours, days or receipts from `details`, or null when the server sent none.
function officeAlertsWhole(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : null;
}

// A moment the server stamped, as day and time. The server stamps milliseconds; a count of seconds
// (ten digits) and a written date are read too. '' when it cannot be read.
function officeAlertsWhen(value) {
  let at = value;
  if (typeof at === 'string' && /^\d{9,16}$/.test(at.trim())) at = Number(at);
  if (typeof at === 'number') {
    if (!Number.isFinite(at) || at <= 0) return '';
    if (at < 1e11) at *= 1000;
  } else if (typeof at !== 'string' || !at.trim()) return '';
  try { return fmtDay(at, true) || ''; } catch (_) { return ''; }
}

// Whole calendar days from today (this device's day, as the other screens count days) to a stored day;
// below zero once that day has passed, null when it cannot be read.
function officeAlertsDaysFromToday(value) {
  const parts = key => (/^\d{4}-\d{2}-\d{2}$/.test(key) ? key.split('-').map(Number) : null);
  const day = parts(trackingDayKey(value));
  const today = parts(getTodayDateString());
  if (!day || !today) return null;
  return Math.round((Date.UTC(day[0], day[1] - 1, day[2]) - Date.UTC(today[0], today[1] - 1, today[2])) / 86400000);
}

function officeAlertsHoursText(n) {
  if (n === 1) return shellText('1 hour', 'ساعة واحدة');
  if (n === 2) return shellText('2 hours', 'ساعتين');
  if (n % 100 >= 3 && n % 100 <= 10) return shellText(`${n} hours`, `${n} ساعات`);
  return shellText(`${n} hours`, `${n} ساعة`);
}

function officeAlertsDaysText(n) {
  if (n === 1) return shellText('1 day', 'يوم واحد');
  if (n === 2) return shellText('2 days', 'يومين');
  if (n % 100 >= 3 && n % 100 <= 10) return shellText(`${n} days`, `${n} أيام`);
  return shellText(`${n} days`, `${n} يوماً`);
}

// How long to wait after a 429, in words.
function officeAlertsWaitText(seconds) {
  const n = Math.ceil(Number(seconds));
  if (!Number.isFinite(n) || n <= 0 || n >= 60) return shellText('Try again in a minute.', 'حاول مجدداً بعد دقيقة.');
  if (n === 1) return shellText('Try again in 1 second.', 'حاول مجدداً بعد ثانية واحدة.');
  if (n === 2) return shellText('Try again in 2 seconds.', 'حاول مجدداً بعد ثانيتين.');
  if (n <= 10) return shellText(`Try again in ${n} seconds.`, `حاول مجدداً بعد ${n} ثوانٍ.`);
  return shellText(`Try again in ${n} seconds.`, `حاول مجدداً بعد ${n} ثانية.`);
}

// ---- reading the list ----

// Whether the next draw has to ask the server, and for what.
function officeAlertsEnsure() {
  const list = _officeAlertsList;
  if (list.reading) return;
  const now = Date.now();
  if (list.error) {
    // After a failure the screen offers "Try again"; a draw asks by itself only half a minute later
    // (every draw asking again looped while offline). Older pages are asked for by their button only,
    // but a failed older page does not hold the first one back: it is read again when it is stale or
    // five minutes old, as below.
    if (list.errorOlder ? list.stale || (!list.older && now - list.loadedAt > 300000) : now - list.failedAt > 30000) officeAlertsRead(false);
    return;
  }
  if (!list.loaded || list.stale) { officeAlertsRead(false); return; }
  // A list left on the screen is read again after five minutes, unless older pages are open under it.
  if (!list.older && now - list.loadedAt > 300000) officeAlertsRead(false);
}

async function officeAlertsRead(older = false) {
  const list = _officeAlertsList;
  if (list.reading || !isServerModeEnabled() || !state.currentUser || !shellCanOpen('alerts')) return;
  if (older && !list.nextBefore) return;
  const userId = String(state.currentUser.id || '');
  const mine = () => _officeAlertsList === list && !!state.currentUser && String(state.currentUser.id || '') === userId;
  const changes = list.changes;
  list.reading = older ? 'older' : 'first';
  // A first page that could not be read again keeps its warning and its retry through an older read:
  // only a read of the first page can bring the list up to date.
  if (!older || list.errorOlder) list.error = '';
  if (!older) list.stale = false;
  let again = false;
  try {
    const path = `/api/office-alerts?status=${list.filter === 'all' ? 'all' : 'open'}&limit=${_officeAlertsPageSize}${older ? `&before=${encodeURIComponent(list.nextBefore)}` : ''}`;
    // navigationAbort: leaving the screen must not turn into "could not read" on the way back.
    const answer = await apiJson(path, { method: 'GET', navigationAbort: false }, { timeoutMs: 20000 });
    if (!mine()) return;
    if (!answer || typeof answer !== 'object' || !Array.isArray(answer.alerts)) {
      // An answer without a list is not "no alerts".
      throw Object.assign(new Error('The server answer could not be read.'), { status: 200, unreadable: true });
    }
    // An alert was acknowledged while this read was on its way: the answer may show it as it was before.
    if (!older && list.changes !== changes) { again = true; return; }
    const rows = answer.alerts.map(officeAlertsClean).filter(Boolean);
    const open = officeAlertsWhole(answer.openCount);
    if (older) {
      const held = new Set(list.rows.map(row => row.id).filter(Boolean));
      list.rows = list.rows.concat(rows.filter(row => !row.id || !held.has(row.id)));
      list.older = true;
      // This count came with an older page, not with the first one, so it never passes for the list's own:
      // one that moved since the first page was read leaves that page out of date, and it is read again.
      if (open !== null && list.openCount !== null && open !== list.openCount) list.stale = true;
    } else {
      list.rows = rows;
      list.older = false;
      list.loaded = true;
      list.loadedAt = Date.now();
      if (open !== null) list.openCount = open;
    }
    list.nextBefore = typeof answer.nextBefore === 'string' || typeof answer.nextBefore === 'number' ? String(answer.nextBefore) : '';
    list.lastCheckAt = answer.lastCheckAt ?? null;
    if (typeof answer.enabled === 'boolean') list.enabled = answer.enabled;
    if (typeof answer.channelConfigured === 'boolean') list.channelConfigured = answer.channelConfigured;
    if (!list.error) list.failedAt = 0;
    const counted = typeof _officeAlerts === 'object' && _officeAlerts ? _officeAlerts.open : null;
    // Only a first page is as new as the startup count: an older one leaves the stale mark as it is.
    if (open !== null && open === counted) { if (!older) list.stale = false; }
    // The menus show the startup count: bring it in step with what the list just counted.
    else if (open !== null && counted !== null && typeof officeAlertsPulse === 'function') officeAlertsPulse();
  } catch (error) {
    if (!mine()) return;
    // A failed older page leaves the warning of a first page that could not be read again as it is: that
    // page is what needs reading (its Try again reads it), and its half-minute retry keeps counting.
    if (!older || !list.error) {
      list.error = error && error.unreadable
        ? shellText('The server answer could not be read.', 'تعذّرت قراءة رد الخادم.')
        : officeAlertsProblem(error, 'Could not read the alerts.', 'تعذّرت قراءة التنبيهات.');
      list.errorOlder = older;
      list.failedAt = Date.now();
    }
  } finally {
    if (mine()) {
      list.reading = '';
      if (again) officeAlertsRead(false);
      officeAlertsRedraw();
    }
  }
}

// A row changed on the server (an acknowledge, a check, new settings): what is on screen is read again.
function officeAlertsReadAgain() {
  const list = _officeAlertsList;
  list.changes += 1;
  list.stale = true;
  if (!list.reading) officeAlertsRead(false);
}

function officeAlertsRefresh() {
  if (_officeAlertsList.reading) return;
  officeAlertsRead(false);
  officeAlertsRedraw();
}

function officeAlertsRetry() {
  const list = _officeAlertsList;
  if (list.reading) return;
  officeAlertsRead(list.errorOlder && !!list.nextBefore);
  officeAlertsRedraw();
}

function officeAlertsOlder() {
  const list = _officeAlertsList;
  if (list.reading || !list.nextBefore) return;
  officeAlertsRead(true);
  officeAlertsRedraw();
}

// "Open" or "All". The other list is never shown under this one's name: the screen starts empty and reads.
function officeAlertsSetFilter(mode) {
  const filter = mode === 'all' ? 'all' : 'open';
  officeAlertsKeepSession();
  const before = _officeAlertsList;
  if (before.filter === filter) return;
  const list = officeAlertsNewList(filter);
  // What the server said about itself does not depend on the filter.
  Object.assign(list, { openCount: before.openCount, lastCheckAt: before.lastCheckAt, enabled: before.enabled, channelConfigured: before.channelConfigured });
  // Nor does an acknowledge on its way: its row waits on either list, and its answer lands on the one shown.
  list.acking = before.acking;
  _officeAlertsList = list;
  officeAlertsRead(false);
  officeAlertsRedraw();
}

// ---- acknowledge ----

async function officeAlertsAck(alertId) {
  const list = _officeAlertsList;
  const id = String(alertId || '');
  const row = list.rows.find(item => item.id === id);
  if (!row || !id || list.acking.has(id) || !isServerModeEnabled() || !state.currentUser) return;
  const userId = String(state.currentUser.id || '');
  // The acknowledge belongs to this sign-in, not to one filter: Open/All keeps `acking`, while a sign-out
  // or another account replaces it. Its answer lands on the list shown when it arrives.
  const acking = list.acking;
  const mine = () => _officeAlertsList.acking === acking && !!state.currentUser && String(state.currentUser.id || '') === userId;
  acking.add(id);
  officeAlertsRedraw();
  try {
    const body = Number.isSafeInteger(row.version) ? { expectedVersion: row.version } : {};
    const answer = await apiJson(`/api/office-alerts/${encodeURIComponent(id)}/ack`, { method: 'POST', body }, { timeoutMs: 20000 });
    if (!mine()) return;
    const shown = _officeAlertsList;
    shown.changes += 1;
    const fresh = officeAlertsClean(answer && answer.alert);
    if (!fresh || fresh.id !== id) {
      // The server took it but did not hand the alert back: read the list rather than guess the row.
      shown.stale = true;
      if (!shown.reading) officeAlertsRead(false);
    } else {
      const at = shown.rows.findIndex(item => item.id === id);
      const wasOpen = at >= 0 && officeAlertsIsOpen(shown.rows[at]);
      if (at >= 0) {
        if (shown.filter === 'open' && !officeAlertsIsOpen(fresh)) shown.rows.splice(at, 1);
        else shown.rows[at] = fresh;
      }
      // Every row of the Open list is in the server's count. All also lists the kinds that are switched
      // off, which the count leaves out, so there the count follows the pulse below.
      if (shown.filter === 'open' && wasOpen && !officeAlertsIsOpen(fresh) && shown.openCount !== null) shown.openCount = Math.max(0, shown.openCount - 1);
      // The last row of this page left while older or uncounted ones remain: ask, never say "none".
      if (!shown.rows.length && (shown.nextBefore || shown.openCount)) officeAlertsReadAgain();
    }
    showNotification(shellText('Alert acknowledged', 'تم تأكيد الاطلاع على التنبيه'), shellText('It is no longer counted as open.', 'لم يعد محسوباً ضمن المفتوحة.'), 'success');
    // The count in the menus and on the Home follows.
    if (typeof officeAlertsPulse === 'function') officeAlertsPulse();
  } catch (error) {
    if (!mine()) return;
    if (error && error.status === 409) {
      showNotification(shellText('This alert changed', 'تغيّر هذا التنبيه'), shellText('It was changed in the meantime, so nothing was done. The list was read again.', 'تغيّر في هذه الأثناء، فلم يُنفَّذ شيء. تمت قراءة القائمة من جديد.'), 'warning');
      officeAlertsReadAgain();
    } else if (error && error.status === 404) {
      showNotification(shellText('Alert not found', 'التنبيه غير موجود'), shellText('It is no longer in the list. The list was read again.', 'لم يعد ضمن القائمة. تمت قراءة القائمة من جديد.'), 'warning');
      officeAlertsReadAgain();
    } else if (!error || !error.status) {
      // No answer: the acknowledge may have arrived. The list says which.
      showNotification(shellText('Not confirmed', 'لم يتأكد'), shellText('The server did not answer, so it is not known whether the alert was acknowledged. The list was read again.', 'لم يرد الخادم، فلا يُعرف هل تم تأكيد الاطلاع على التنبيه. تمت قراءة القائمة من جديد.'), 'error');
      officeAlertsReadAgain();
    } else {
      showNotification(shellText('Could not acknowledge the alert', 'تعذّر تأكيد الاطلاع على التنبيه'), officeAlertsProblem(error, 'Please try again.', 'حاول مرة أخرى.'), 'error');
    }
  } finally {
    if (mine()) {
      acking.delete(id);
      officeAlertsRedraw();
    }
  }
}

// ---- opening the record behind an alert ----

// Deliveries, on the job itself when this device holds the receipt (found by its number), else on the
// jobs that are out with a driver, where a stuck one is.
function officeAlertsOpenDelivery(receiptId) {
  const id = String(receiptId || '');
  const receipt = id ? getReceiptsVisibleToCurrentUser().find(row => row && !row._deleted && String(row.id) === id) : null;
  const number = receipt ? shellReceiptNumber(receipt) : '';
  state.deliveryFilter = number ? { status: 'all', search: Security.sanitizeInput(number, { maxLength: 160 }) } : { status: 'In Progress' };
  navigateTo('deliveries');
}

// The Ads screen showing this ad: its own search, by the ad's id, with every other filter cleared.
function officeAlertsOpenAd(adId) {
  const id = String(adId || '');
  if (!id || !getAdsVisibleToCurrentUser().some(ad => ad && !ad._deleted && String(ad.id) === id)) {
    showNotification(shellText('Cannot open the ad', 'تعذر فتح الإعلان'), shellText('This ad is not on this device, or this account may not see it.', 'هذا الإعلان غير موجود على هذا الجهاز، أو لا يحق لهذا الحساب رؤيته.'), 'error');
    return;
  }
  state.adSearch = id;
  state.adReceiptFilter = '';
  state.adFilters = { status: 'all', payment: 'all', page: 'all' };
  navigateTo('ads');
}

// ---- one alert in words ----

// The records this account may see, by id, built once for a draw.
function officeAlertsLookups() {
  const byId = rows => new Map((Array.isArray(rows) ? rows : []).filter(row => row && !row._deleted).map(row => [String(row.id), row]));
  return {
    receipts: byId(getReceiptsVisibleToCurrentUser()),
    ads: byId(getAdsVisibleToCurrentUser()),
    customers: byId(getCustomersVisibleToCurrentUser()),
    users: byId(getVisibleRecords(state.users || [])),
    pages: byId(getVisibleRecords(state.pages || [])),
    canDeliveries: shellCanOpen('deliveries'),
    canAds: shellCanOpen('ads'),
    canReceipts: shellCanOpen('receipts'),
    // The Statement screen's own gate (src/12g-statement.js).
    canStatement: shellCanOpen('customers') && shellCanOpen('receipts') && (isCurrentUserAdmin() || can('customers', 'viewBalance'))
  };
}

function officeAlertsQuoted(name) {
  return state.language === 'ar' ? `«${name}»` : `"${name}"`;
}

function officeAlertsPersonName(user) {
  return user ? String(user.name || user.username || '').trim() : '';
}

// The number an alert may show for its receipt: the receipt's own when this account may see it, else
// the number the server sent with it (a short reference, never a name or a phone), else ''.
function officeAlertsReceiptNumber(receipt, details) {
  const own = receipt ? shellReceiptNumber(receipt) : '';
  if (own) return own;
  const sent = typeof details.receiptNo === 'string' ? details.receiptNo.trim() : '';
  return /^[A-Za-z0-9][A-Za-z0-9._\/#-]{0,23}$/.test(sent) && !/^\+?\d{9,}$/.test(sent) ? sent : '';
}

// "Receipt #S120", or "A receipt" when no number is known.
function officeAlertsReceiptSubject(number) {
  if (!number) return shellText('A receipt', 'وصل');
  const code = codePiece(`#${number}`);
  return shellText(`Receipt ${code}`, `الوصل ${code}`);
}

// "The ad "Ramadan offer"", "The ad on page "Shop"" when this account may see the ad, else "An ad".
function officeAlertsAdSubject(ad, look) {
  if (!ad) return shellText('An ad', 'إعلان');
  const name = ['title', 'metaAdName'].map(key => (typeof ad[key] === 'string' ? ad[key].trim() : '')).find(Boolean);
  if (name) return shellText(`The ad ${officeAlertsQuoted(name.slice(0, 120))}`, `الإعلان ${officeAlertsQuoted(name.slice(0, 120))}`);
  const page = String(look.pages.get(String(ad.pageId || ''))?.name || ad.metaPageName || '').trim();
  if (page) return shellText(`The ad on page ${officeAlertsQuoted(page.slice(0, 120))}`, `إعلان صفحة ${officeAlertsQuoted(page.slice(0, 120))}`);
  return shellText('An ad', 'إعلان');
}

// What an alert is, in plain words: { icon, title, meta: [lines], target: { handler, id, label } | null }.
// `details` carries ids and numbers only. A kind this version does not know still gets a line.
function officeAlertsDescribe(alert, look) {
  const d = alert.details;
  const open = officeAlertsIsOpen(alert);
  const meta = [];
  const idOf = (value, fallbackType) => {
    if (typeof value === 'string' || typeof value === 'number') return String(value).trim().slice(0, 120);
    return fallbackType && alert.relatedType === fallbackType ? alert.relatedId : '';
  };
  const customerLine = customerId => {
    const customer = customerId ? look.customers.get(customerId) : null;
    const name = customer ? String(customer.name || '').trim() : '';
    if (name) meta.push(shellText(`Customer: ${name}`, `العميل: ${name}`));
    return customer;
  };
  const reference = (id, known) => { if (id && !known) meta.push(shellText(`Reference: ${codePiece(id)}`, `المرجع: ${codePiece(id)}`)); };
  const adTarget = (ad, adId) => (ad && look.canAds ? { handler: 'officeAlertsOpenAd(this.dataset.recordId)', id: adId, label: shellText('Open the ad', 'فتح الإعلان') } : null);
  const receiptTarget = (receipt, receiptId) => (receipt && look.canReceipts ? { handler: 'openReceiptRecord(this.dataset.recordId)', id: receiptId, label: shellText('Open the receipt', 'فتح الوصل') } : null);

  if (alert.kind === 'delivery_stuck') {
    const receiptId = idOf(d.receiptId, 'receipts');
    const receipt = receiptId ? look.receipts.get(receiptId) : null;
    const number = officeAlertsReceiptNumber(receipt, d);
    const subject = officeAlertsReceiptSubject(number);
    const hours = officeAlertsWhole(d.hours);
    const title = hours === null
      ? shellText(`${subject} has been out for delivery for too long.`, `${subject} قيد التوصيل منذ مدة طويلة.`)
      : shellText(`${subject} has been out for delivery for ${officeAlertsHoursText(hours)}.`, `${subject} قيد التوصيل منذ ${officeAlertsHoursText(hours)}.`);
    const driver = officeAlertsPersonName(look.users.get(idOf(d.driverId)));
    if (driver) meta.push(shellText(`Driver: ${driver}`, `السائق: ${driver}`));
    if (receipt) customerLine(String(receipt.customerId || ''));
    reference(receiptId, number);
    return { icon: 'truck', title, meta, target: look.canDeliveries ? { handler: 'officeAlertsOpenDelivery(this.dataset.recordId)', id: receiptId, label: shellText('Open deliveries', 'فتح التوصيل') } : null };
  }

  if (alert.kind === 'ad_ending' || alert.kind === 'ad_budget_low' || alert.kind === 'ad_refund_large') {
    const adId = idOf(d.adId, 'ads');
    const ad = adId ? look.ads.get(adId) : null;
    const subject = officeAlertsAdSubject(ad, look);
    let title = '';
    let icon = 'calendar-clock';
    if (alert.kind === 'ad_ending') {
      const day = typeof d.endDate === 'string' && d.endDate ? (fmtDay(d.endDate) || '') : '';
      // The days left are counted from today, not taken from the check that raised the alert: the next
      // check can be hours away (or the checks switched off), so the daysLeft it stored can be a day old.
      // Only without a readable end date is the server's figure used.
      const fromToday = typeof d.endDate === 'string' && d.endDate ? officeAlertsDaysFromToday(d.endDate) : null;
      const left = fromToday !== null ? fromToday : officeAlertsWhole(d.daysLeft);
      // An alert no longer open, or one whose end day has passed, keeps only its date.
      if (open && left === 0) title = shellText(`${subject} ends today.`, `${subject} ينتهي اليوم.`);
      else if (open && left === 1) title = shellText(`${subject} ends tomorrow.`, `${subject} ينتهي غداً.`);
      else if (open && left !== null && left > 1) title = shellText(`${subject} ends in ${officeAlertsDaysText(left)}.`, `${subject} ينتهي بعد ${officeAlertsDaysText(left)}.`);
      else if (open && left === null) title = shellText(`${subject} is about to end.`, `${subject} يوشك على الانتهاء.`);
      else title = shellText(`${subject} was about to end.`, `${subject} كان يوشك على الانتهاء.`);
      if (day) meta.push(shellText(`End date: ${day}`, `تاريخ الانتهاء: ${day}`));
    } else if (alert.kind === 'ad_budget_low') {
      icon = 'gauge';
      title = shellText(`${subject} is nearly out of budget.`, `${subject} يوشك رصيده على النفاد.`);
      const percent = officeAlertsWhole(d.remainingPercent);
      if (percent !== null && percent <= 100) meta.push(shellText(`Budget left: ${percent}%`, `المتبقي من الميزانية: ${percent}%`));
    } else {
      icon = 'undo-2';
      const amount = typeof d.refundAmountUSD === 'number' && Number.isFinite(d.refundAmountUSD) && d.refundAmountUSD > 0 ? shellUsd(d.refundAmountUSD) : '';
      const type = String(d.refundType || '').trim().toLowerCase();
      if (!amount) title = shellText(`${subject} has a large refund.`, `${subject} عليه استرداد كبير.`);
      else if (type === 'full') title = shellText(`${subject} has a full refund of ${amount}.`, `${subject} عليه استرداد كامل بقيمة ${amount}.`);
      else if (type === 'partial') title = shellText(`${subject} has a partial refund of ${amount}.`, `${subject} عليه استرداد جزئي بقيمة ${amount}.`);
      else title = shellText(`${subject} has a refund of ${amount}.`, `${subject} عليه استرداد بقيمة ${amount}.`);
    }
    if (ad) customerLine(String(ad.customerId || ''));
    reference(adId, ad);
    return { icon, title, meta, target: adTarget(ad, adId) };
  }

  if (alert.kind === 'receipt_overdue') {
    const customerId = idOf(d.customerId, 'customers');
    const receiptId = idOf(d.receiptId, 'receipts');
    const receipt = receiptId ? look.receipts.get(receiptId) : null;
    const number = officeAlertsReceiptNumber(receipt, d);
    const subject = officeAlertsReceiptSubject(number);
    const days = officeAlertsWhole(d.days);
    const title = days === null
      ? shellText(`${subject} has been unpaid for a long time.`, `${subject} غير مدفوع منذ مدة طويلة.`)
      : shellText(`${subject} has been unpaid for ${officeAlertsDaysText(days)}.`, `${subject} غير مدفوع منذ ${officeAlertsDaysText(days)}.`);
    const customer = customerLine(customerId);
    if (customerId && !customer) meta.push(shellText(`Customer reference: ${codePiece(customerId)}`, `مرجع العميل: ${codePiece(customerId)}`));
    if (receiptId && !number) meta.push(shellText(`Receipt reference: ${codePiece(receiptId)}`, `مرجع الوصل: ${codePiece(receiptId)}`));
    const unpaid = officeAlertsWhole(d.unpaidCount);
    if (unpaid !== null && unpaid > 1) meta.push(shellText(`Unpaid receipts of this customer: ${unpaid}`, `وصولات هذا العميل غير المدفوعة: ${unpaid}`));
    const target = customer && look.canStatement
      ? { handler: 'openCustomerStatement(this.dataset.recordId)', id: customerId, label: shellText('Open the statement', 'فتح كشف الحساب') }
      : receiptTarget(receipt, receiptId);
    return { icon: 'hand-coins', title, meta, target };
  }

  if (alert.kind === 'receipt_unsettled') {
    const receiptId = idOf(d.receiptId, 'receipts');
    const receipt = receiptId ? look.receipts.get(receiptId) : null;
    const number = officeAlertsReceiptNumber(receipt, d);
    const subject = officeAlertsReceiptSubject(number);
    const title = shellText(`${subject} was changed from Paid back to Not Paid.`, `${subject} أُعيد من مدفوع إلى غير مدفوع.`);
    const by = officeAlertsPersonName(look.users.get(idOf(d.byUserId)));
    if (by) meta.push(shellText(`Changed by: ${by}`, `غيّره: ${by}`));
    if (receipt) customerLine(String(receipt.customerId || ''));
    reference(receiptId, number);
    return { icon: 'rotate-ccw', title, meta, target: receiptTarget(receipt, receiptId) };
  }

  // A kind from a newer server.
  meta.push(shellText('This version of the app does not know this kind of alert yet.', 'هذه النسخة من التطبيق لا تعرف هذا النوع من التنبيهات بعد.'));
  if (alert.kind) meta.push(shellText(`Kind: ${codePiece(alert.kind)}`, `النوع: ${codePiece(alert.kind)}`));
  reference(alert.relatedId, false);
  return { icon: 'bell', title: shellText('Alert', 'تنبيه'), meta, target: null };
}

// ---- drawing ----

function officeAlertsRow(alert, look) {
  const list = _officeAlertsList;
  const view = officeAlertsDescribe(alert, look);
  const open = officeAlertsIsOpen(alert);
  const lines = view.meta.slice();
  const first = officeAlertsWhen(alert.firstAt) || officeAlertsWhen(alert.lastAt);
  if (first) lines.push(shellText(`First seen: ${first}`, `أول رصد: ${first}`));
  const resolved = officeAlertsWhen(alert.resolvedAt);
  if (resolved) lines.push(shellText(`Resolved: ${resolved}`, `تم الحل: ${resolved}`));
  const acknowledged = officeAlertsWhen(alert.acknowledgedAt);
  const by = alert.acknowledgedAt ? officeAlertsPersonName(look.users.get(alert.acknowledgedBy)) : '';
  if (acknowledged && by) lines.push(shellText(`Acknowledged: ${acknowledged}, by ${by}`, `تم الاطلاع: ${acknowledged}، بواسطة ${by}`));
  else if (acknowledged) lines.push(shellText(`Acknowledged: ${acknowledged}`, `تم الاطلاع: ${acknowledged}`));
  const pills = [];
  if (open) pills.push(shellPill(shellText('Open', 'مفتوح'), 'amber'));
  if (alert.resolvedAt) pills.push(shellPill(shellText('Resolved', 'تم الحل'), 'emerald'));
  if (alert.acknowledgedAt) pills.push(shellPill(shellText('Acknowledged', 'تم الاطلاع'), 'blue'));
  const busy = list.acking.has(alert.id);
  // The ids stay data: a handler reads them from the button, never from its own text.
  const openButton = view.target && view.target.id
    ? `<button type="button" class="management-button" data-alert-open data-record-id="${shellEsc(view.target.id)}" onclick="${view.target.handler}" aria-label="${shellEsc(view.target.label)}">${shellText('Open', 'فتح')}</button>` : '';
  const ackButton = open && Security.isValidRecordId(alert.id)
    ? `<button type="button" class="management-button is-primary" data-alert-ack data-record-id="${shellEsc(alert.id)}" onclick="officeAlertsAck(this.dataset.recordId)"${busy ? ' disabled aria-busy="true"' : ''}>${busy ? shellText('Acknowledging…', 'جارٍ التأكيد…') : shellText('Acknowledge', 'تأكيد الاطلاع')}</button>` : '';
  const tone = open ? 'is-warning' : alert.resolvedAt ? 'is-ok' : 'is-info';
  return `
          <li data-alert-id="${shellEsc(alert.id)}" data-alert-kind="${shellEsc(alert.kind)}" data-alert-state="${open ? 'open' : alert.resolvedAt ? 'resolved' : 'acknowledged'}">
            <span class="management-attention-count ${tone}"><i data-lucide="${view.icon}" class="h-4 w-4" aria-hidden="true"></i></span>
            <div class="min-w-0">
              <div class="management-attention-text"><strong>${shellEsc(view.title)}</strong>${lines.map(line => `<span>${shellEsc(line)}</span>`).join('')}</div>
              <div class="mt-2 flex flex-wrap items-center gap-2">${pills.join('')}</div>
            </div>
            <div class="flex flex-col gap-2">${openButton}${ackButton}</div>
          </li>`;
}

function officeAlertsListCard(admin) {
  const list = _officeAlertsList;
  const all = list.filter === 'all';
  const tab = (id, label) => `<button type="button" onclick="officeAlertsSetFilter('${id}')" class="management-tab${list.filter === id ? ' is-active' : ''}" aria-pressed="${list.filter === id ? 'true' : 'false'}">${label}</button>`;
  const openLabel = list.openCount === null ? shellText('Open', 'المفتوحة') : `${shellText('Open', 'المفتوحة')} <bdi data-office-alerts-count>(${list.openCount})</bdi>`;
  const facts = [];
  const checked = officeAlertsWhen(list.lastCheckAt);
  if (list.enabled === false) facts.push(shellText('The checks are switched off, so no new alert is raised.', 'الفحص متوقف، فلا يُرفع أي تنبيه جديد.') + (admin ? ` ${shellText('Switch them on in the settings below.', 'فعّله من الإعدادات أدناه.')}` : ''));
  if (checked) facts.push(shellText(`Last check: ${checked}`, `آخر فحص: ${checked}`));
  // The server sends no check time to an account that may see no kind of alert: that is not "no check yet".
  else if (list.loaded && !officeAlertsSeesAKind()) facts.push(shellText('This account may not see any kind of alert.', 'لا يحق لهذا الحساب رؤية أي نوع من التنبيهات.'));
  else if (list.loaded && list.enabled !== false) facts.push(shellText('No check has run yet.', 'لم يُجرَ أي فحص بعد.'));
  if (list.loaded) facts.push(shellText(`List read: ${officeAlertsWhen(list.loadedAt)}`, `قراءة القائمة: ${officeAlertsWhen(list.loadedAt)}`));

  let problem = '';
  if (list.error && !list.reading) {
    const headline = list.errorOlder
      ? shellText('Could not read the older alerts.', 'تعذّرت قراءة التنبيهات الأقدم.')
      : list.loaded
        ? shellText('Could not read the alerts again. This list may be out of date.', 'تعذّرت قراءة التنبيهات من جديد. قد تكون هذه القائمة غير محدّثة.')
        : shellText('Could not read the alerts.', 'تعذّرت قراءة التنبيهات.');
    problem = `<div class="management-alert" role="alert" data-office-alerts-problem="${list.errorOlder ? 'older' : list.loaded ? 'again' : 'first'}"><strong>${headline}</strong><p>${shellEsc(list.error)}</p><button type="button" onclick="officeAlertsRetry()" class="management-button mt-2">${shellText('Try again', 'حاول مرة أخرى')}</button></div>`;
  }

  const olderButton = list.nextBefore ? `<button type="button" onclick="officeAlertsOlder()" class="management-button management-full-button mt-4" data-office-alerts-older${list.reading ? ' disabled' : ''}>${list.reading === 'older' ? shellText('Reading…', 'جارٍ القراءة…') : shellText('Show older', 'عرض الأقدم')}</button>` : '';
  let body = '';
  if (list.rows.length) {
    const look = officeAlertsLookups();
    body = `
        ${list.reading === 'first' ? `<p class="management-note" role="status" data-office-alerts-state="reading-again">${shellText('Reading the alerts again…', 'جارٍ قراءة التنبيهات من جديد…')}</p>` : ''}
        <ul class="management-attention-list" data-office-alerts-list="${list.filter}">${list.rows.map(alert => officeAlertsRow(alert, look)).join('')}</ul>
        ${olderButton}`;
  } else if (list.reading || (!list.loaded && !list.error)) {
    body = `<p class="management-note" role="status" data-office-alerts-state="reading">${shellText('Reading the alerts…', 'جارٍ قراءة التنبيهات…')}</p>`;
  } else if (list.nextBefore) {
    // An empty page with older ones behind it is not "none".
    body = olderButton;
  } else if (!list.error) {
    // Said only for a list the server just gave: after a failed read "nothing" is not known.
    body = all
      ? `<div class="management-empty" data-office-alerts-state="empty"><i data-lucide="bell-off" class="h-9 w-9"></i><h3>${shellText('No alerts yet', 'لا تنبيهات بعد')}</h3><p>${shellText('Nothing has been raised so far.', 'لم يُرفع أي تنبيه حتى الآن.')}</p></div>`
      : `<div class="management-empty" data-office-alerts-state="empty"><i data-lucide="circle-check" class="h-9 w-9"></i><h3>${shellText('No open alerts', 'لا تنبيهات مفتوحة')}</h3><p>${shellText('Nothing needs a person right now.', 'لا شيء يحتاج إلى متابعة الآن.')}</p></div>`;
  }

  return `
      <section class="management-card" aria-labelledby="office-alerts-list-title" data-office-alerts-card="list">
        <div class="management-section-heading"><span class="management-section-icon"><i data-lucide="bell" class="h-5 w-5"></i></span><div><h2 id="office-alerts-list-title">${all ? shellText('All alerts', 'كل التنبيهات') : shellText('Open alerts', 'التنبيهات المفتوحة')}</h2><p>${shellText('What the server found that needs a person.', 'ما وجده الخادم ويحتاج إلى متابعة.')}</p></div></div>
        <div class="management-tabs" role="group" aria-label="${shellText('Which alerts to show', 'أي التنبيهات تُعرض')}">${tab('open', openLabel)}${tab('all', shellText('All', 'الكل'))}</div>
        ${facts.length ? `<p class="management-note" data-office-alerts-facts>${facts.map(shellEsc).join(' · ')}</p>` : ''}
        ${problem}
        ${body}
      </section>`;
}

// ---- the Admin's settings ----

function officeAlertsFieldLabel(field) {
  if (field === 'deliveryStuckHours') return shellText('A delivery is stuck after (hours)', 'التوصيل متأخر بعد (ساعات)');
  if (field === 'adEndingDays') return shellText('Warn before an ad ends (days ahead)', 'التنبيه قبل انتهاء الإعلان (بالأيام)');
  if (field === 'receiptOverdueDays') return shellText('An unpaid receipt is old after (days)', 'الوصل غير المدفوع قديم بعد (أيام)');
  if (field === 'refundLargeUSD') return shellText('An ad refund is large from ($)', 'استرداد الإعلان كبير ابتداءً من ($)');
  if (field === 'adBudgetLowPercent') return shellText('An ad budget is low under (%)', 'ميزانية الإعلان منخفضة تحت (%)');
  return shellText('Check every (minutes)', 'الفحص كل (دقائق)');
}

function officeAlertsKindLabel(kind) {
  if (kind === 'delivery_stuck') return shellText('Deliveries out for too long', 'توصيلات طال بقاؤها مع السائق');
  if (kind === 'ad_ending') return shellText('Ads about to end', 'إعلانات توشك على الانتهاء');
  if (kind === 'ad_budget_low') return shellText('Ads nearly out of budget', 'إعلانات يوشك رصيدها على النفاد');
  if (kind === 'receipt_overdue') return shellText('Old unpaid receipts', 'وصولات قديمة غير مدفوعة');
  if (kind === 'ad_refund_large') return shellText('Large ad refunds (Admins only)', 'استردادات إعلانية كبيرة (للمدير فقط)');
  if (kind === 'receipt_unsettled') return shellText('Receipts changed back to Not Paid (Admins only)', 'وصولات أُعيدت إلى غير مدفوع (للمدير فقط)');
  return shellText(`Other alerts: ${kind}`, `تنبيهات أخرى: ${kind}`);
}

// A typed limit as a whole number inside its range, or null.
function officeAlertsFieldValue(text, lowest, highest) {
  const raw = String(text ?? '').trim();
  if (!/^\d{1,7}$/.test(raw)) return null;
  const value = Number(raw);
  return value >= lowest && value <= highest ? value : null;
}

// What Save would send: the server's settings with the Admin's changes on top. A setting the server
// sent that this screen does not show goes back untouched.
function officeAlertsDraft() {
  const s = _officeAlertsSettings;
  const server = s.server && typeof s.server === 'object' ? s.server : {};
  const serverKinds = server.kinds && typeof server.kinds === 'object' && !Array.isArray(server.kinds) ? server.kinds : {};
  const settings = { ...server, kinds: { ...serverKinds } };
  const problems = {};
  let changed = false;
  for (const flag of ['enabled', 'sendToChannel']) {
    if (typeof s.flags[flag] === 'boolean' && typeof server[flag] === 'boolean' && s.flags[flag] !== server[flag]) { settings[flag] = s.flags[flag]; changed = true; }
  }
  for (const kind of Object.keys(serverKinds)) {
    if (typeof s.kinds[kind] === 'boolean' && typeof serverKinds[kind] === 'boolean' && s.kinds[kind] !== serverKinds[kind]) { settings.kinds[kind] = s.kinds[kind]; changed = true; }
  }
  for (const [field, lowest, highest] of _officeAlertsFields) {
    if (!Object.prototype.hasOwnProperty.call(s.typed, field) || typeof server[field] !== 'number') continue;
    const value = officeAlertsFieldValue(s.typed[field], lowest, highest);
    if (value === null) { problems[field] = true; continue; }
    if (value !== server[field]) { settings[field] = value; changed = true; }
  }
  return { settings, problems, changed };
}

// After a change in the card: the Save button and the "unsaved" word follow without a redraw (a redraw
// while typing would move the cursor).
function officeAlertsSettingsTouched() {
  const s = _officeAlertsSettings;
  const draft = officeAlertsDraft();
  const pending = draft.changed || Object.keys(draft.problems).length > 0;
  const save = document.getElementById('office-alerts-save');
  // The drawn button's own rule: while the settings are read again a Save would do nothing.
  if (save) save.disabled = !pending || s.saving || s.reading;
  const hint = document.getElementById('office-alerts-unsaved');
  if (hint) hint.classList.toggle('hidden', !pending);
}

function officeAlertsSetField(field, value) {
  const s = _officeAlertsSettings;
  if (!s.loaded || !_officeAlertsFields.some(([name]) => name === field)) return;
  s.typed[field] = String(value ?? '').slice(0, 12);
  if (s.problems[field]) {
    delete s.problems[field];
    const line = document.getElementById(`office-alerts-set-${field}-problem`);
    if (line) line.hidden = true;
  }
  officeAlertsSettingsTouched();
}

function officeAlertsSetFlag(flag, checked) {
  const s = _officeAlertsSettings;
  if (!s.loaded || !['enabled', 'sendToChannel'].includes(flag)) return;
  s.flags[flag] = checked === true;
  officeAlertsSettingsTouched();
  // The line under the channel switch depends on the switch.
  if (flag === 'sendToChannel') officeAlertsRedraw();
}

function officeAlertsSetKind(kind, checked) {
  const s = _officeAlertsSettings;
  const kinds = s.server && s.server.kinds;
  if (!s.loaded || !kinds || typeof kinds !== 'object' || !Object.prototype.hasOwnProperty.call(kinds, String(kind))) return;
  s.kinds[String(kind)] = checked === true;
  officeAlertsSettingsTouched();
}

// The server's settings answer into the card. False when it cannot be read (the card then says so).
function officeAlertsTakeSettings(s, answer) {
  const settings = answer && answer.settings;
  if (!settings || typeof settings !== 'object' || Array.isArray(settings) || !Number.isSafeInteger(answer.version)) return false;
  s.server = settings;
  s.version = answer.version;
  if (typeof answer.channelConfigured === 'boolean') s.channelConfigured = answer.channelConfigured;
  s.loaded = true;
  s.error = '';
  s.failedAt = 0;
  return true;
}

// Only an Admin's screen asks for the settings. What the Admin typed and has not saved stays on top of
// what the server answers.
async function officeAlertsReadSettings(force = false) {
  const s = _officeAlertsSettings;
  if (s.reading || s.saving || !isCurrentUserAdmin() || !isServerModeEnabled() || !state.currentUser) return;
  if (!force && (s.loaded || (s.failedAt && Date.now() - s.failedAt < 30000))) return;
  const userId = String(state.currentUser.id || '');
  const mine = () => _officeAlertsSettings === s && !!state.currentUser && String(state.currentUser.id || '') === userId;
  s.reading = true;
  s.error = '';
  try {
    const answer = await apiJson('/api/office-alerts/settings', { method: 'GET', navigationAbort: false }, { timeoutMs: 20000 });
    if (!mine()) return;
    if (!officeAlertsTakeSettings(s, answer)) {
      s.error = shellText('The server answer could not be read.', 'تعذّرت قراءة رد الخادم.');
      s.failedAt = Date.now();
    }
  } catch (error) {
    if (!mine()) return;
    s.error = officeAlertsProblem(error, 'Could not read the alert settings.', 'تعذّرت قراءة إعدادات التنبيهات.');
    s.failedAt = Date.now();
  } finally {
    if (mine()) {
      s.reading = false;
      officeAlertsRedraw();
    }
  }
}

function officeAlertsRetrySettings() {
  officeAlertsReadSettings(true);
  officeAlertsRedraw();
}

async function officeAlertsSaveSettings() {
  const s = _officeAlertsSettings;
  if (!isCurrentUserAdmin() || !isServerModeEnabled() || !state.currentUser || !s.loaded || s.saving || s.reading) return;
  const draft = officeAlertsDraft();
  if (Object.keys(draft.problems).length) {
    s.problems = draft.problems;
    showNotification(shellText('Check the numbers', 'راجع الأرقام'), shellText('A limit is outside its range. Nothing was saved.', 'أحد الحدود خارج المدى المسموح. لم يُحفظ شيء.'), 'warning');
    officeAlertsRedraw();
    return;
  }
  if (!draft.changed) return;
  const userId = String(state.currentUser.id || '');
  const mine = () => _officeAlertsSettings === s && !!state.currentUser && String(state.currentUser.id || '') === userId;
  const sent = JSON.stringify([s.typed, s.flags, s.kinds]);
  s.problems = {};
  s.saving = true;
  officeAlertsRedraw();
  let readAgain = false;
  try {
    const answer = await apiJson('/api/office-alerts/settings', { method: 'PUT', body: { settings: draft.settings, expectedVersion: s.version } }, { timeoutMs: 20000 });
    if (!mine()) return;
    // Changed while the save was on its way: that stays on the card, unsaved, for the next Save.
    if (JSON.stringify([s.typed, s.flags, s.kinds]) === sent) { s.typed = {}; s.flags = {}; s.kinds = {}; }
    // An answer without the saved settings and their new version: ask for them.
    if (!officeAlertsTakeSettings(s, answer)) readAgain = true;
    showNotification(shellText('Alert settings saved', 'تم حفظ إعدادات التنبيهات'), shellText('The next check uses them.', 'سيعمل بها الفحص القادم.'), 'success');
    // The list says whether the checks are on.
    officeAlertsReadAgain();
  } catch (error) {
    if (!mine()) return;
    if (error && error.status === 409) {
      readAgain = true;
      showNotification(shellText('Settings changed elsewhere', 'تغيّرت الإعدادات من مكان آخر'), shellText('Someone saved these settings in the meantime, so yours were not saved. The latest ones are shown with your changes on top: check them and save again.', 'حفظ شخص آخر هذه الإعدادات في هذه الأثناء، فلم تُحفظ تغييراتك. تُعرض أحدث الإعدادات وفوقها تغييراتك: راجعها ثم احفظ من جديد.'), 'warning');
    } else if (!error || !error.status) {
      readAgain = true;
      showNotification(shellText('Save not confirmed', 'لم يتأكد الحفظ'), shellText('The server did not answer, so it is not known whether the settings were saved. They are being read again: check them.', 'لم يرد الخادم، فلا يُعرف هل حُفظت الإعدادات. تُقرأ الآن من جديد: راجعها.'), 'error');
    } else {
      showNotification(shellText('Could not save the alert settings', 'تعذّر حفظ إعدادات التنبيهات'), officeAlertsProblem(error, 'Nothing was saved. Please try again.', 'لم يُحفظ شيء. حاول مرة أخرى.'), 'error');
    }
  } finally {
    if (mine()) {
      s.saving = false;
      if (readAgain) officeAlertsReadSettings(true);
      officeAlertsRedraw();
    }
  }
}

// "Check now": the server runs a pass at once (it allows one a minute).
async function officeAlertsCheckNow() {
  const s = _officeAlertsSettings;
  if (!isCurrentUserAdmin() || !isServerModeEnabled() || !state.currentUser || s.checking) return;
  const userId = String(state.currentUser.id || '');
  const mine = () => _officeAlertsSettings === s && !!state.currentUser && String(state.currentUser.id || '') === userId;
  s.checking = true;
  s.check = null;
  s.checkProblem = '';
  officeAlertsRedraw();
  try {
    const answer = await apiJson('/api/office-alerts/check', { method: 'POST', body: {} }, { timeoutMs: 60000 });
    if (!mine()) return;
    s.check = { raised: officeAlertsWhole(answer && answer.raised), resolved: officeAlertsWhole(answer && answer.resolved), openCount: officeAlertsWhole(answer && answer.openCount), busy: !!answer && answer.busy === true };
    officeAlertsReadAgain();
    if (typeof officeAlertsPulse === 'function') officeAlertsPulse();
  } catch (error) {
    if (!mine()) return;
    if (error && error.status === 429) s.checkProblem = `${shellText('A check ran less than a minute ago.', 'أُجري فحص قبل أقل من دقيقة.')} ${officeAlertsWaitText(error.retryAfter)}`;
    else if (!error || !error.status) {
      // No answer: the pass may have run. The list says what is open now.
      s.checkProblem = shellText('The server did not answer, so it is not known whether the check ran. The list was read again.', 'لم يرد الخادم، فلا يُعرف هل أُجري الفحص. تمت قراءة القائمة من جديد.');
      officeAlertsReadAgain();
    } else s.checkProblem = officeAlertsProblem(error, 'The check did not run. Please try again.', 'لم يُجرَ الفحص. حاول مرة أخرى.');
  } finally {
    if (mine()) {
      s.checking = false;
      officeAlertsRedraw();
    }
  }
}

function officeAlertsCheckText(check) {
  // The server did not run a second pass beside the one already running: there are no figures of its own.
  if (check.busy) return shellText('Another check is running right now. What it finds will show in the list.', 'يوجد فحص آخر يعمل الآن. ما يجده سيظهر في القائمة.');
  if (check.raised === null || check.resolved === null) return shellText('The check finished.', 'انتهى الفحص.');
  const open = check.openCount === null ? '' : ` ${shellText(`Open now: ${check.openCount}.`, `المفتوحة الآن: ${check.openCount}.`)}`;
  return shellText(`The check finished. New alerts: ${check.raised}. Resolved: ${check.resolved}.`, `انتهى الفحص. تنبيهات جديدة: ${check.raised}. تم حلها: ${check.resolved}.`) + open;
}

function officeAlertsSettingsCard() {
  const s = _officeAlertsSettings;
  const heading = `<div class="management-section-heading"><span class="management-section-icon"><i data-lucide="sliders-horizontal" class="h-5 w-5"></i></span><div><h2 id="office-alerts-settings-title">${shellText('Alert settings', 'إعدادات التنبيهات')}</h2><p>${shellText('What the server watches and when it raises an alert. Only an Admin sees this card.', 'ما يراقبه الخادم ومتى يرفع تنبيهاً. هذه البطاقة للمدير فقط.')}</p></div></div>`;
  const problem = s.error && !s.reading
    ? `<div class="management-alert" role="alert" data-office-alerts-problem="settings"><strong>${s.loaded ? shellText('Could not read the alert settings again. They may be out of date.', 'تعذّرت قراءة إعدادات التنبيهات من جديد. قد تكون غير محدّثة.') : shellText('Could not read the alert settings.', 'تعذّرت قراءة إعدادات التنبيهات.')}</strong><p>${shellEsc(s.error)}</p><button type="button" onclick="officeAlertsRetrySettings()" class="management-button mt-2">${shellText('Try again', 'حاول مرة أخرى')}</button></div>` : '';
  if (!s.loaded) {
    return `
      <section class="management-card" aria-labelledby="office-alerts-settings-title" data-office-alerts-card="settings">
        ${heading}
        ${problem || `<p class="management-note" role="status" data-office-alerts-state="settings-reading">${shellText('Reading the settings…', 'جارٍ قراءة الإعدادات…')}</p>`}
      </section>`;
  }
  const server = s.server;
  const draft = officeAlertsDraft();
  const pending = draft.changed || Object.keys(draft.problems).length > 0;
  // A switch: the name it changes stays data on the box, the handler reads it from there.
  const box = (id, data, handler, on, label) => `<label for="${id}" class="flex items-center gap-3 py-2 text-sm font-semibold text-slate-700 dark:text-slate-200"><input type="checkbox" id="${id}" ${data} onchange="${handler}"${on ? ' checked' : ''} class="h-5 w-5 flex-shrink-0 accent-blue-600"><span>${label}</span></label>`;
  const flag = (name, label) => (typeof server[name] === 'boolean'
    ? box(`office-alerts-set-${name}`, `data-flag="${name}"`, 'officeAlertsSetFlag(this.dataset.flag, this.checked)', typeof s.flags[name] === 'boolean' ? s.flags[name] : server[name], label) : '');
  const serverKinds = server.kinds && typeof server.kinds === 'object' && !Array.isArray(server.kinds) ? server.kinds : {};
  // Known kinds first, in one order; a kind from a newer server after them. A key that is not a plain
  // code is not drawn (it still goes back to the server untouched).
  const kindKeys = Object.keys(serverKinds).filter(key => /^[a-z][a-z0-9_]{0,59}$/.test(key) && typeof serverKinds[key] === 'boolean')
    .sort((a, b) => ((_officeAlertsKindOrder.indexOf(a) + 1) || 99) - ((_officeAlertsKindOrder.indexOf(b) + 1) || 99) || (a < b ? -1 : 1));
  const kinds = kindKeys.map(key => box(`office-alerts-kind-${key}`, `data-kind="${key}"`, 'officeAlertsSetKind(this.dataset.kind, this.checked)', typeof s.kinds[key] === 'boolean' ? s.kinds[key] : serverKinds[key], shellEsc(officeAlertsKindLabel(key)))).join('');
  const fields = _officeAlertsFields.filter(([field]) => typeof server[field] === 'number' && Number.isFinite(server[field])).map(([field, lowest, highest]) => {
    const id = `office-alerts-set-${field}`;
    const text = Object.prototype.hasOwnProperty.call(s.typed, field) ? s.typed[field] : String(server[field]);
    return `<div>
            <label for="${id}" class="management-field-label">${officeAlertsFieldLabel(field)}</label>
            <input id="${id}" type="number" inputmode="numeric" min="${lowest}" max="${highest}" step="1" value="${shellEsc(text)}" data-field="${field}" oninput="officeAlertsSetField(this.dataset.field, this.value)" aria-describedby="${id}-hint" class="management-input">
            <p id="${id}-hint" class="management-dialog-note">${shellText(`A whole number from ${lowest} to ${highest}.`, `عدد صحيح من ${lowest} إلى ${highest}.`)}</p>
            ${s.problems[field] ? `<p id="${id}-problem" class="management-dialog-error" role="alert">${shellText(`Type a whole number from ${lowest} to ${highest}.`, `اكتب عدداً صحيحاً من ${lowest} إلى ${highest}.`)}</p>` : ''}
          </div>`;
  }).join('');
  const sending = typeof s.flags.sendToChannel === 'boolean' ? s.flags.sendToChannel : server.sendToChannel === true;
  const configured = s.channelConfigured !== null ? s.channelConfigured : _officeAlertsList.channelConfigured;
  const channel = typeof server.sendToChannel !== 'boolean' ? '' : `
        <h3 class="management-eyebrow mt-4">${shellText('Alert channel', 'قناة التنبيهات')}</h3>
        ${flag('sendToChannel', shellText('Send to the alert channel', 'الإرسال إلى قناة التنبيهات'))}
        <p class="management-note">${shellText('One short message after a check that found new alerts: how many of each kind and a few receipt numbers or ad references. Never a name or a phone number.', 'رسالة قصيرة واحدة بعد كل فحص وجد تنبيهات جديدة: عدد كل نوع وبعض أرقام الوصولات أو مراجع الإعلانات. بلا أسماء أو أرقام هواتف.')}</p>
        ${configured === false ? `<div class="management-setup-task${sending ? ' is-urgent' : ''}" data-office-alerts-channel="missing"><p><strong>${shellText('The alert channel is not set up on the server.', 'قناة التنبيهات غير مهيأة على الخادم.')}</strong> ${shellText('Nothing is sent until it is, even with this switch on. The channel address is a server setting kept by whoever hosts the app.', 'لن يُرسل شيء قبل تهيئتها، حتى مع تفعيل هذا الخيار. عنوان القناة إعداد في الخادم يحتفظ به من يستضيف التطبيق.')}</p><details><summary>${shellText('Technical details', 'تفاصيل تقنية')}</summary><p>${shellText('Set ALBAYAN_ALERT_WEBHOOK_URL in the server environment to the channel address, then restart the server. The address is never shown in the app.', 'اضبط ALBAYAN_ALERT_WEBHOOK_URL في بيئة الخادم على عنوان القناة ثم أعد تشغيل الخادم. لا يُعرض العنوان داخل التطبيق.')}</p></details></div>` : ''}
        ${configured === true && sending ? `<p class="management-note" data-office-alerts-channel="ready">${shellText('The channel is set up on the server.', 'القناة مهيأة على الخادم.')}</p>` : ''}`;
  return `
      <section class="management-card" aria-labelledby="office-alerts-settings-title" data-office-alerts-card="settings">
        ${heading}
        ${problem}
        ${flag('enabled', shellText('Check the records and raise alerts', 'فحص السجلات ورفع التنبيهات'))}
        ${kinds ? `<h3 class="management-eyebrow mt-4">${shellText('What to watch', 'ما يُراقَب')}</h3>${kinds}` : ''}
        ${fields ? `<h3 class="management-eyebrow mt-4">${shellText('Limits', 'الحدود')}</h3><div class="mt-2 grid gap-3 sm:grid-cols-2">${fields}</div>` : ''}
        ${channel}
        <div class="management-button-row">
          <button type="button" id="office-alerts-save" onclick="officeAlertsSaveSettings()" class="management-button is-primary"${pending && !s.saving && !s.reading ? '' : ' disabled'}>${s.saving ? shellText('Saving…', 'جارٍ الحفظ…') : shellText('Save settings', 'حفظ الإعدادات')}</button>
          <button type="button" id="office-alerts-check" onclick="officeAlertsCheckNow()" class="management-button"${s.checking ? ' disabled aria-busy="true"' : ''}>${s.checking ? shellText('Checking…', 'جارٍ الفحص…') : shellText('Check now', 'افحص الآن')}</button>
        </div>
        <p id="office-alerts-unsaved" class="management-note${pending ? '' : ' hidden'}">${shellText('Unsaved changes. "Check now" uses the saved settings.', 'تغييرات غير محفوظة. «افحص الآن» يعمل بالإعدادات المحفوظة.')}</p>
        ${s.check ? `<p class="management-note" role="status" data-office-alerts-check="done">${shellEsc(officeAlertsCheckText(s.check))}</p>` : ''}
        ${s.checkProblem ? `<p class="management-dialog-error" role="alert" data-office-alerts-check="problem">${shellEsc(s.checkProblem)}</p>` : ''}
      </section>`;
}

function renderOfficeAlertsView() {
  const isAr = state.language === 'ar';
  const title = shellText('Alerts', 'التنبيهات');
  const card = (icon, head, text, mark) => `<div class="hub-card p-8 text-center" data-office-alerts-card="${mark}"><i data-lucide="${icon}" class="w-10 h-10 mx-auto text-slate-300 mb-3"></i><p class="font-bold text-slate-800 dark:text-white">${head}</p><p class="text-sm text-slate-500 mt-1">${text}</p></div>`;
  if (!state.currentUser || !shellCanOpen('alerts')) {
    return `<div class="hub-shell">${card('lock', shellText('No access', 'لا توجد صلاحية'), shellText('Alerts need the permission to view receipts.', 'التنبيهات تحتاج صلاحية عرض الوصولات.'), 'no-access')}</div>`;
  }
  const backTo = shellCanOpen('analytics') ? 'analytics' : 'more';
  // The server raises the alerts: without it there is nothing to ask and nothing is asked.
  if (!isServerModeEnabled()) {
    return `<div class="hub-shell">${hubPageHeader(title, { backTo })}${card('cloud-off', shellText('Alerts need the server', 'التنبيهات تحتاج الخادم'), shellText('The server checks the records and raises the alerts, so they work only when the app is connected to it.', 'الخادم هو الذي يفحص السجلات ويرفع التنبيهات، لذلك تعمل فقط عند اتصال التطبيق به.'), 'local')}</div>`;
  }
  officeAlertsKeepSession();
  officeAlertsEnsure();
  const admin = isCurrentUserAdmin();
  if (admin) officeAlertsReadSettings(false);
  const reading = !!_officeAlertsList.reading;
  const refresh = `<button type="button" onclick="officeAlertsRefresh()" class="management-button" data-office-alerts-refresh${reading ? ' disabled' : ''}><i data-lucide="refresh-cw" class="h-4 w-4 ${reading ? 'animate-spin' : ''}" aria-hidden="true"></i>${shellText('Refresh', 'تحديث')}</button>`;
  return `
    <div class="hub-shell">
      ${hubPageHeader(title, { backTo, trailing: refresh })}
      <div class="management-workspace" dir="${isAr ? 'rtl' : 'ltr'}">
        ${officeAlertsListCard(admin)}
        ${admin ? officeAlertsSettingsCard() : ''}
      </div>
    </div>`;
}
// ==========================================
// MERGE TOOLS — one real page, one real ad
// ==========================================
// The Meta import leaves two kinds of doubles behind, and both were previously
// dead ends: showPageDuplicates could only LIST repeated pages, and an imported
// draft that described an ad the staff had already recorded by hand could only
// be completed a second time or thrown away.
//
//  1. PAGE: the row someone typed by hand before the import existed, beside the
//     row the Meta sync created. Only the Meta row carries metaPageId, which is
//     the identity the server writes to, so the hand-made row is always the one
//     that gives up its ads and goes. The opposite direction would strand every
//     future imported ad on a fresh page row and re-create the duplicate
//     immediately (server/meta_ads.py only re-points an imported ad at its own
//     Meta-derived page, and _ensure_import_page only looks at live pages).
//
//  2. AD: the ad the staff recorded with the customer's money, beside the empty
//     draft the importer created for the same Meta ad. Combining them is really
//     a RE-LINK: the Meta identity moves onto the record that holds the money,
//     and the empty draft is removed.
//
// Neither flow moves money. Both are built only out of writes the server
// already accepts on their own: ad.pageId is an ordinary relationship field,
// and the Meta link travels through the existing transactional
// /api/meta-ads/ads/{id}/unlink + /link endpoints, which are the only writers
// allowed to move a metaAdId. Nothing here PATCHes a server-controlled meta*
// field, so no new backend surface is required.
//
// Both flows are also re-runnable on purpose. They do the harmless work first
// and remove the losing record LAST, so a connection that drops halfway leaves
// a visibly unfinished merge that finishes correctly when repeated — never a
// half-deleted one.

// Guards the two dialogs against a double submit (and against a second merge
// starting while the first is still writing).
let _mergeToolsBusy = '';
let _pageMergeReturnFocus = null;
let _adMergeReturnFocus = null;
let _mergeAllReturnFocus = null;

function isMergeToolsAdmin() {
  return typeof isCurrentUserAdmin === 'function' && isCurrentUserAdmin();
}

function getPageMetaIdValue(page) {
  return String(page?.metaPageId || '').trim();
}

// ------------------------------------------------------------------
// 1. Merge a hand-made page into the Meta page with the same name
// ------------------------------------------------------------------

// Same grouping key the duplicate finder and the category picker already use
// (Arabic hamza/ة/ى folding, tashkeel stripped, digits folded, spaces
// collapsed), so "حج وعمرة" and "حج وعمره" land in one group here too.
function findPageMergeGroups(pages = getPagesVisibleToCurrentUser()) {
  const active = getVisibleRecords(Array.isArray(pages) ? pages : [])
    .filter(page => page && !page._deleted && page.id);
  const groups = new Map();
  for (const page of active) {
    const key = pageCategoryKey(page.name);
    if (!key) continue;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(page);
  }
  const mergeable = [];
  for (const group of groups.values()) {
    const metaPages = group.filter(page => getPageMetaIdValue(page));
    const manualPages = group.filter(page => !getPageMetaIdValue(page));
    // Exactly one Meta row is the only unambiguous case. Two Meta rows for one
    // name is a different problem (two real Facebook pages, or a server-side
    // import bug) and must not be guessed at here.
    if (metaPages.length !== 1 || manualPages.length === 0) continue;
    mergeable.push({ keepPage: metaPages[0], manualPages });
  }
  return mergeable.sort((a, b) => String(a.keepPage?.name || '').localeCompare(String(b.keepPage?.name || '')));
}

function countPageMergeGroups() {
  return isMergeToolsAdmin() ? findPageMergeGroups().length : 0;
}

// Everything the dialog needs, plus the single reason a merge is refused.
// Recomputed immediately before the write so a dialog left open on a stale
// screen cannot merge something that changed underneath it.
function getPageMergePlan(keepPageId, losePageId) {
  const isAr = state.language === 'ar';
  const pages = getVisibleRecords(state.pages);
  const keepPage = pages.find(page => String(page.id) === String(keepPageId || '')) || null;
  const losePage = pages.find(page => String(page.id) === String(losePageId || '')) || null;
  const plan = { keepPage, losePage, ads: [], blocked: '' };
  if (!keepPage || !losePage) {
    plan.blocked = isAr ? 'إحدى الصفحتين لم تعد موجودة. حدّث الصفحة وحاول مرة أخرى.' : 'One of the two pages no longer exists. Refresh and try again.';
    return plan;
  }
  if (String(keepPage.id) === String(losePage.id)) {
    plan.blocked = isAr ? 'اختر صفحتين مختلفتين.' : 'Choose two different pages.';
    return plan;
  }
  if (!getPageMetaIdValue(keepPage)) {
    plan.blocked = isAr ? 'الصفحة الباقية يجب أن تكون صفحة Meta.' : 'The surviving page must be the Meta page.';
    return plan;
  }
  if (getPageMetaIdValue(losePage)) {
    plan.blocked = isAr ? 'لا يمكن دمج صفحة Meta في صفحة أخرى. تُدمج الصفحة اليدوية فقط.' : 'A Meta page cannot be merged away. Only the hand-made page is merged.';
    return plan;
  }
  if (pageCategoryKey(keepPage.name) !== pageCategoryKey(losePage.name)) {
    plan.blocked = isAr ? 'الصفحتان ليس لهما نفس الاسم.' : 'The two pages do not share the same name.';
    return plan;
  }
  plan.ads = getAdsForPage(losePage.id);
  return plan;
}

function closePageMergeDialog(restoreFocus = true) {
  document.getElementById('page-merge-dialog')?.remove();
  const target = _pageMergeReturnFocus?.isConnected === false ? null : _pageMergeReturnFocus;
  _pageMergeReturnFocus = null;
  if (restoreFocus && target?.focus) target.focus();
}

function showPageMergeDialog(keepPageId, losePageId, triggerButton) {
  const isAr = state.language === 'ar';
  if (!isMergeToolsAdmin()) {
    showNotification(isAr ? 'تم رفض الوصول' : 'Access Denied', isAr ? 'دمج الصفحات متاح للمدير فقط.' : 'Only an administrator can merge pages.', 'error');
    return;
  }
  const plan = getPageMergePlan(keepPageId, losePageId);
  if (plan.blocked) {
    showNotification(isAr ? 'تعذّر الدمج' : 'Cannot merge', plan.blocked, 'warning');
    return;
  }
  closePageMergeDialog(false);
  _pageMergeReturnFocus = triggerButton || document.activeElement;

  const adCount = plan.ads.length;
  const keepAdCount = getAdsForPage(plan.keepPage.id).length;
  const customersById = new Map((state.customers || []).map(customer => [String(customer.id), customer]));
  const describeOwners = page => getPageCustomerIds(page)
    .map(id => customersById.get(String(id))?.name || '')
    .filter(Boolean).join(', ');
  const loseOwners = describeOwners(plan.losePage);
  const keepOwners = describeOwners(plan.keepPage);
  const movedOwners = getPageCustomerIds(plan.losePage)
    .map(String)
    .filter(id => !getPageCustomerIds(plan.keepPage).map(String).includes(id));

  const dialog = document.createElement('div');
  dialog.id = 'page-merge-dialog';
  dialog.className = 'mobile-dialog-overlay fixed inset-0 z-[95] flex items-center justify-center p-2 sm:p-4 bg-slate-900/60 backdrop-blur-sm animate-fade-in';
  dialog.setAttribute('role', 'dialog');
  dialog.setAttribute('aria-modal', 'true');
  dialog.setAttribute('aria-labelledby', 'page-merge-dialog-title');
  dialog.setAttribute('dir', isAr ? 'rtl' : 'ltr');
  dialog.tabIndex = -1;
  dialog.innerHTML = `
    <div class="glass-panel w-full max-w-2xl max-h-[90dvh] overflow-hidden rounded-2xl shadow-2xl flex flex-col animate-slide-up">
      <div class="sticky top-0 z-10 bg-white dark:bg-slate-900 flex items-start justify-between gap-3 p-4 sm:p-5 border-b border-slate-200 dark:border-slate-700">
        <div class="flex items-start gap-3 min-w-0">
          <span class="w-11 h-11 rounded-xl bg-amber-100 dark:bg-amber-900/30 text-amber-700 dark:text-amber-300 flex items-center justify-center shrink-0">
            <i data-lucide="combine" class="w-6 h-6"></i>
          </span>
          <div class="min-w-0">
            <h2 id="page-merge-dialog-title" class="text-xl font-bold text-slate-800 dark:text-white break-words">${isAr ? 'دمج الصفحة القديمة في صفحة Meta' : 'Merge the old page into the Meta page'}</h2>
            <p class="text-sm text-slate-500 break-words">${isAr ? 'تنتقل كل الإعلانات إلى صفحة Meta، ولا يتغير أي مبلغ.' : 'Every ad moves to the Meta page. No money changes.'}</p>
          </div>
        </div>
        <button type="button" onclick="closePageMergeDialog()" class="min-w-11 min-h-11 rounded-xl hover:bg-slate-100 dark:hover:bg-slate-800 flex items-center justify-center flex-shrink-0" aria-label="${isAr ? 'إغلاق' : 'Close'}">
          <span class="text-2xl leading-none" aria-hidden="true">&times;</span>
        </button>
      </div>
      <div class="flex-1 min-h-0 overflow-y-auto p-4 sm:p-5 space-y-4">
        <div class="grid gap-3 md:grid-cols-2">
          <section class="rounded-xl border-2 border-rose-200 dark:border-rose-800 bg-rose-50/60 dark:bg-rose-900/10 p-3">
            <div class="text-xs font-bold uppercase tracking-wide text-rose-700 dark:text-rose-300">${isAr ? 'ستُزال' : 'Will be removed'}</div>
            <div class="mt-1 font-bold text-slate-800 dark:text-white break-words">${Security.escapeHtml(plan.losePage.name || '')}</div>
            <div class="mt-1 text-xs text-slate-600 dark:text-slate-300 break-words">
              ${Security.escapeHtml(plan.losePage.category || (isAr ? 'بدون فئة' : 'No category'))}
              ${loseOwners ? ` • ${Security.escapeHtml(loseOwners)}` : ` • ${isAr ? 'بدون مالك' : 'No owner'}`}
            </div>
            <div class="mt-2 inline-flex items-center gap-1 rounded-full bg-white/80 dark:bg-slate-900/50 px-2 py-1 text-xs font-bold text-slate-700 dark:text-slate-200">
              ${isAr ? `${adCount} إعلان سينتقل` : `${adCount} ad${adCount === 1 ? '' : 's'} will move`}
            </div>
          </section>
          <section class="rounded-xl border-2 border-emerald-300 dark:border-emerald-700 bg-emerald-50/60 dark:bg-emerald-900/10 p-3">
            <div class="text-xs font-bold uppercase tracking-wide text-emerald-700 dark:text-emerald-300">${isAr ? 'ستبقى' : 'Will be kept'}</div>
            <div class="mt-1 font-bold text-slate-800 dark:text-white break-words">${Security.escapeHtml(plan.keepPage.name || '')}</div>
            <div class="mt-1 font-mono text-[11px] text-slate-500 break-all">#${Security.escapeHtml(getPageMetaIdValue(plan.keepPage))}</div>
            <div class="mt-1 text-xs text-slate-600 dark:text-slate-300 break-words">
              ${Security.escapeHtml(plan.keepPage.category || (isAr ? 'بدون فئة' : 'No category'))}
              ${keepOwners ? ` • ${Security.escapeHtml(keepOwners)}` : ` • ${isAr ? 'بدون مالك' : 'No owner'}`}
            </div>
            <div class="mt-2 inline-flex items-center gap-1 rounded-full bg-white/80 dark:bg-slate-900/50 px-2 py-1 text-xs font-bold text-slate-700 dark:text-slate-200">
              ${isAr ? `${keepAdCount} إعلان الآن` : `${keepAdCount} ad${keepAdCount === 1 ? '' : 's'} today`}
            </div>
          </section>
        </div>

        <div class="rounded-xl border border-slate-200 dark:border-slate-700 p-3 text-sm text-slate-600 dark:text-slate-300 space-y-1">
          <div class="font-bold text-slate-800 dark:text-white">${isAr ? 'ماذا سيحدث' : 'What will happen'}</div>
          <div>• ${isAr ? `تنتقل ${adCount} إعلان إلى صفحة Meta.` : `${adCount} ad${adCount === 1 ? '' : 's'} move to the Meta page.`}</div>
          ${movedOwners.length ? `<div>• ${isAr ? 'يُضاف مالك الصفحة القديمة إلى صفحة Meta.' : 'The old page owner is added to the Meta page.'}</div>` : ''}
          <div>• ${isAr ? 'تُحذف الصفحة القديمة بعد انتقال كل إعلان.' : 'The old page is removed after every ad has moved.'}</div>
          <div>• ${isAr ? 'لا يتغير أي مبلغ أو وصل أو صورة.' : 'No amount, receipt or photo changes.'}</div>
        </div>
      </div>
      <div class="sticky bottom-0 bg-white dark:bg-slate-900 border-t border-slate-200 dark:border-slate-700 p-4 flex flex-col sm:flex-row gap-2">
        <button type="button" id="page-merge-confirm" onclick="runPageMerge('${Security.escapeHtml(String(plan.keepPage.id))}','${Security.escapeHtml(String(plan.losePage.id))}')" class="flex-1 btn-shine bg-amber-600 text-white px-4 py-3 rounded-xl font-bold hover:bg-amber-700 min-h-11">
          <i data-lucide="combine" class="w-4 h-4 inline mr-2"></i>${isAr ? 'دمج الآن' : 'Merge now'}
        </button>
        <button type="button" onclick="closePageMergeDialog()" class="flex-1 bg-slate-200 dark:bg-slate-700 px-4 py-3 rounded-xl font-bold hover:bg-slate-300 min-h-11">${isAr ? 'إلغاء' : 'Cancel'}</button>
      </div>
    </div>`;
  dialog.addEventListener('click', event => { if (event.target === dialog) closePageMergeDialog(); });
  document.body.appendChild(dialog);
  IconQueue.schedule(dialog);
  dialog.focus();
}

async function runPageMerge(keepPageId, losePageId) {
  const isAr = state.language === 'ar';
  if (!isMergeToolsAdmin()) {
    showNotification(isAr ? 'تم رفض الوصول' : 'Access Denied', isAr ? 'دمج الصفحات متاح للمدير فقط.' : 'Only an administrator can merge pages.', 'error');
    return;
  }
  if (_mergeToolsBusy) return;
  // Re-checked against live state, not against what the dialog was drawn from.
  const plan = getPageMergePlan(keepPageId, losePageId);
  if (plan.blocked) {
    showNotification(isAr ? 'تعذّر الدمج' : 'Cannot merge', plan.blocked, 'warning');
    return;
  }

  _mergeToolsBusy = 'page';
  const confirmButton = document.getElementById('page-merge-confirm');
  if (confirmButton) {
    confirmButton.disabled = true;
    confirmButton.textContent = isAr ? 'جارٍ الدمج…' : 'Merging…';
  }

  try {
    const result = await _mergeOnePageIntoMeta(keepPageId, losePageId);
    if (result.ok) {
      showNotification(
        isAr ? 'تم الدمج' : 'Merged',
        isAr
          ? `تم نقل ${result.moved} إعلان إلى «${result.keepName}» وحُذفت الصفحة القديمة.`
          : `${result.moved} ad${result.moved === 1 ? '' : 's'} moved to "${result.keepName}" and the old page was removed.`,
        'success'
      );
    } else {
      showNotification(isAr ? 'لم يكتمل الدمج' : 'Merge did not finish', result.reason, 'warning');
    }
  } catch (error) {
    showNotification(
      isAr ? 'تعذّر الدمج' : 'Merge failed',
      error?.message || (isAr ? 'حدث خطأ أثناء الدمج. أعد المحاولة.' : 'Something went wrong during the merge. Try again.'),
      'error'
    );
  } finally {
    _mergeToolsBusy = '';
    closePageMergeDialog(false);
    closePageDuplicatesDialog(false);
    render();
  }
}

// The month the server files an ad under, mirroring _record_date in
// server/operations.py: the first of startDate, date, metaStartTime, createdAt,
// _created; timestamps and full ISO times count on the Tripoli calendar.
function _mergeAdPeriod(ad) {
  for (const key of ['startDate', 'date', 'metaStartTime', 'createdAt', '_created']) {
    const value = ad?.[key];
    if (value === null || value === undefined || value === '') continue;
    let when = null;
    if (typeof value === 'number') {
      when = new Date(Math.abs(value) < 100000000000 ? value * 1000 : value);
    } else {
      const textValue = String(value).trim();
      if (textValue.length > 10 && textValue.includes('T')) {
        const parsed = new Date(/(Z|[+-]\d\d:?\d\d)$/i.test(textValue) ? textValue : `${textValue}Z`);
        if (!Number.isNaN(parsed.getTime())) when = parsed;
      }
      if (!when) {
        if (/^\d{4}-\d{2}-\d{2}/.test(textValue)) return textValue.slice(0, 7);
        continue;
      }
    }
    if (Number.isNaN(when.getTime())) continue;
    try {
      const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Tripoli', year: 'numeric', month: '2-digit' }).formatToParts(when);
      return `${parts.find(part => part.type === 'year').value}-${parts.find(part => part.type === 'month').value}`;
    } catch (_) {
      return when.toISOString().slice(0, 7);
    }
  }
  return '';
}

// The months the server has closed, or null when they cannot be read. Only a
// server can close a month, so a local-only app has none.
async function _loadClosedMergePeriods() {
  if (!isServerModeEnabled()) return new Set();
  try {
    const rows = await apiJson('/api/admin/operations/financial-periods', { method: 'GET' }, { timeoutMs: 20000 });
    return new Set((Array.isArray(rows) ? rows : [])
      .filter(row => String(row?.status || '').toLowerCase() === 'closed')
      .map(row => String(row.period || '')));
  } catch (_) {
    return null;
  }
}

// The write sequence for ONE page. Returns a plain result instead of showing a
// toast, so merging 48 pages can report once at the end instead of 48 times.
// Order is the safety property: every ad lands on the Meta page BEFORE the old
// page is removed, so an interrupted run is always safe to repeat.
// closedPeriods: the Set from _loadClosedMergePeriods (the bulk run reads it
// once); left out, it is read here.
async function _mergeOnePageIntoMeta(keepPageId, losePageId, closedPeriods) {
  const isAr = state.language === 'ar';
  const plan = getPageMergePlan(keepPageId, losePageId);
  if (plan.blocked) return { ok: false, moved: 0, total: 0, name: '', keepName: '', reason: plan.blocked };
  const name = String(plan.losePage.name || '');
  const keepName = String(plan.keepPage.name || '');
  const total = plan.ads.length;
  let moved = 0;

  // The server refuses every edit of an ad in a closed month (423), this page
  // move included, so such a merge could never finish. Check before writing
  // anything: the admin learns which ads and months block it, and no ad is
  // moved into a half-merged page.
  const closed = closedPeriods === undefined ? await _loadClosedMergePeriods() : closedPeriods;
  if (!closed) {
    return {
      ok: false, moved, total, name, keepName,
      reason: isAr
        ? `«${name}»: تعذّر التحقق من الأشهر المغلقة، فلم يتغير شيء. أعد المحاولة.`
        : `"${name}": could not check which months are closed, so nothing was changed. Try again.`
    };
  }
  const lockedAds = plan.ads.filter(ad => closed.has(_mergeAdPeriod(ad)));
  if (lockedAds.length) {
    const separator = isAr ? '، ' : ', ';
    const months = [...new Set(lockedAds.map(_mergeAdPeriod))].sort().join(separator);
    const list = lockedAds.slice(0, 5).map(ad => `${_describeMergeAdCustomer(ad, isAr)} (${_mergeAdPeriod(ad)})`).join(separator)
      + (lockedAds.length > 5 ? ' …' : '');
    return {
      ok: false, moved, total, name, keepName, lockedAds: lockedAds.length,
      reason: isAr
        ? `«${name}»: ${lockedAds.length} من ${total} إعلان في أشهر مغلقة (${months}): ${list}. لم يُنقل أي إعلان ولم تُحذف الصفحة القديمة. يجب أن يعيد المدير فتح هذه الأشهر من مركز التحكم أولاً، ثم أعد الدمج.`
        : `"${name}": ${lockedAds.length} of ${total} ads are in closed months (${months}): ${list}. No ad was moved and the old page was kept. An Admin must unlock those months in the Control Center first, then merge again.`
    };
  }

  // Carry the hand-made page's owner across FIRST. An imported page arrives
  // with no owner at all, so this is usually the only place that knowledge
  // exists: it only adds ids, is safe to repeat, and must never be lost to a
  // delete. Read from live state, not the plan's snapshot.
  const liveKeepPage = getVisibleRecords(state.pages).find(page => String(page.id) === String(plan.keepPage.id)) || plan.keepPage;
  const keepOwnerIds = getPageCustomerIds(liveKeepPage).map(String);
  const addedOwnerIds = getPageCustomerIds(plan.losePage).map(String).filter(id => !keepOwnerIds.includes(id));
  if (addedOwnerIds.length) {
    const keepExpected = Number(liveKeepPage._lastModified);
    const ownersSaved = await updateRecord(
      state.pages,
      liveKeepPage.id,
      { customerIds: [...keepOwnerIds, ...addedOwnerIds] },
      Number.isFinite(keepExpected) ? keepExpected : undefined
    );
    if (!ownersSaved) {
      return {
        ok: false, moved, total, name, keepName,
        reason: isAr
          ? `«${name}»: تعذّر نسخ مالك الصفحة إلى صفحة Meta، فلم يُنقل أي إعلان ولم تُحذف الصفحة القديمة. أعد المحاولة.`
          : `"${name}": the owner could not be copied to the Meta page, so no ad was moved and the old page was kept. Run it again.`
      };
    }
  }

  for (const ad of plan.ads) {
    const updates = { pageId: String(plan.keepPage.id) };
    // Only refresh the denormalised copy when the ad actually carries one —
    // writing it onto rows that never had it would invent a new field.
    if (String(ad.pageName || '').trim()) updates.pageName = keepName;
    const expected = Number(ad._lastModified);
    const saved = await updateRecord(state.ads, ad.id, updates, Number.isFinite(expected) ? expected : undefined);
    if (!saved) {
      return {
        ok: false, moved, total: plan.ads.length, name, keepName,
        reason: isAr
          ? `«${name}»: تم نقل ${moved} من ${plan.ads.length} إعلان. لم تُحذف الصفحة القديمة، أعد المحاولة لإكمال الباقي.`
          : `"${name}": ${moved} of ${plan.ads.length} ads moved. The old page was kept — run it again to finish the rest.`
      };
    }
    moved += 1;
  }

  // The ads were read once, before the first move, and every move waited on the server. An ad saved
  // on the old page in that time (another person's form still offered it) would be left on a deleted
  // page: missing from the Meta page's list and counts, and out of reach of any later merge. Look
  // again right before the delete, and keep the page while it still holds an ad.
  const savedMeanwhile = getAdsForPage(plan.losePage.id).length;
  if (savedMeanwhile) {
    return {
      ok: false, moved, total: plan.ads.length, name, keepName,
      reason: isAr
        ? `«${name}»: تم نقل ${moved} إعلان، لكن حُفظ ${savedMeanwhile} إعلان آخر على الصفحة القديمة أثناء الدمج، فلم تُحذف الصفحة القديمة. أعد الدمج لإكمال النقل.`
        : `"${name}": ${moved} ad${moved === 1 ? '' : 's'} moved, but ${savedMeanwhile} more ad${savedMeanwhile === 1 ? ' was' : 's were'} saved on the old page during the merge, so the old page was kept. Run the merge again to finish.`
    };
  }

  const removed = await deleteRecord(state.pages, plan.losePage.id);
  if (!removed) {
    return {
      ok: false, moved, total: plan.ads.length, name, keepName,
      reason: isAr
        ? `«${name}»: انتقلت كل الإعلانات، لكن تعذّر حذف الصفحة القديمة. احذفها يدوياً.`
        : `"${name}": every ad moved, but the old page could not be removed. Delete it by hand.`
    };
  }
  return { ok: true, moved, total: plan.ads.length, name, keepName, reason: '' };
}

// ---- Merge every duplicate in one run -----------------------------------
// 48 groups is far too many to confirm one at a time. This does the identical
// per-page work in a loop, keeps going when one page fails (one bad page must
// not block the other 47), and can be stopped between pages.

let _mergeAllStopRequested = false;

function stopAllPageMerges() {
  _mergeAllStopRequested = true;
  const button = document.getElementById('merge-all-stop');
  if (button) button.textContent = state.language === 'ar' ? 'جارٍ الإيقاف…' : 'Stopping…';
}

// Both pages have owners and they share none: two customers' pages that only share a name.
function _pageOwnersDiffer(keepOwners, loseOwners) {
  return keepOwners.length > 0 && loseOwners.length > 0 && !loseOwners.some(id => keepOwners.includes(id));
}

// Every (Meta page <- hand-made page) move that is currently possible, flattened
// out of the groups so a group holding three hand-made rows contributes three.
function buildAllPageMergeJobs() {
  const jobs = [];
  if (!isMergeToolsAdmin()) return jobs;
  // Two customers can each own a page with the same name. When both pages have owners and
  // share none, the bulk run leaves the pair alone: only the one-by-one dialog, which shows
  // both owners, may put two customers' ads under one page. jobs.differentOwners counts them.
  jobs.differentOwners = 0;
  for (const group of findPageMergeGroups()) {
    const keepOwners = getPageCustomerIds(group.keepPage).map(String);
    // An imported Meta page usually starts with no owner, and each merge copies the hand-made
    // page's owner onto it. Checking only the Meta page would pass customer A's page AND
    // customer B's page, and the run would then fold B's page into a page that had just become
    // A's. With no owner on the Meta page, compare against every other owned hand-made page in
    // the group instead: one that shares no owner with any of them is left to the one-by-one
    // dialog, and so is its counterpart, since picking which customer gets the Meta page by
    // list order would be a guess.
    const groupOwnerSets = keepOwners.length
      ? [keepOwners]
      : group.manualPages.map(page => getPageCustomerIds(page).map(String)).filter(ids => ids.length);
    for (const losePage of group.manualPages) {
      const loseOwners = getPageCustomerIds(losePage).map(String);
      if (groupOwnerSets.some(owners => _pageOwnersDiffer(owners, loseOwners))) {
        jobs.differentOwners += 1;
        continue;
      }
      jobs.push({
        keepId: String(group.keepPage.id),
        loseId: String(losePage.id),
        name: String(losePage.name || ''),
        ads: getAdsForPage(losePage.id).length
      });
    }
  }
  return jobs;
}

function closeMergeAllDialog(restoreFocus = true) {
  document.getElementById('merge-all-dialog')?.remove();
  const target = _mergeAllReturnFocus?.isConnected === false ? null : _mergeAllReturnFocus;
  _mergeAllReturnFocus = null;
  if (restoreFocus && target?.focus) target.focus();
}

function showMergeAllDialog(triggerButton) {
  const isAr = state.language === 'ar';
  if (!isMergeToolsAdmin()) {
    showNotification(isAr ? 'تم رفض الوصول' : 'Access Denied', isAr ? 'دمج الصفحات متاح للمدير فقط.' : 'Only an administrator can merge pages.', 'error');
    return;
  }
  const jobs = buildAllPageMergeJobs();
  if (!jobs.length && jobs.differentOwners) {
    showNotification(isAr ? 'ادمجها واحدة واحدة' : 'Merge these one by one',
      isAr ? `${jobs.differentOwners} صفحة لها نفس اسم صفحة Meta لكنها لعميل آخر. افتح كل واحدة وتأكد من المالك قبل الدمج.` : `${jobs.differentOwners} page(s) share a Meta page's name but belong to a different customer. Open each one and check the owner before merging.`, 'warning');
    return;
  }
  if (!jobs.length) {
    showNotification(isAr ? 'لا يوجد ما يُدمج' : 'Nothing to merge', isAr ? 'لا توجد صفحة يدوية لها صفحة Meta بنفس الاسم.' : 'No hand-made page has a Meta page of the same name.', 'success');
    return;
  }
  closeMergeAllDialog(false);
  _mergeAllReturnFocus = triggerButton || document.activeElement;
  const totalAds = jobs.reduce((sum, job) => sum + job.ads, 0);

  const dialog = document.createElement('div');
  dialog.id = 'merge-all-dialog';
  dialog.className = 'mobile-dialog-overlay fixed inset-0 z-[96] flex items-center justify-center p-2 sm:p-4 bg-slate-900/60 backdrop-blur-sm animate-fade-in';
  dialog.setAttribute('role', 'dialog');
  dialog.setAttribute('aria-modal', 'true');
  dialog.setAttribute('aria-labelledby', 'merge-all-title');
  dialog.setAttribute('dir', isAr ? 'rtl' : 'ltr');
  dialog.tabIndex = -1;
  dialog.innerHTML = `
    <div class="glass-panel w-full max-w-lg max-h-[90dvh] overflow-hidden rounded-2xl shadow-2xl flex flex-col animate-slide-up">
      <div class="p-4 sm:p-5 border-b border-slate-200 dark:border-slate-700 flex items-start gap-3">
        <span class="w-11 h-11 rounded-xl bg-amber-100 dark:bg-amber-900/30 text-amber-700 dark:text-amber-300 flex items-center justify-center shrink-0">
          <i data-lucide="layers" class="w-6 h-6"></i>
        </span>
        <div class="min-w-0">
          <h2 id="merge-all-title" class="text-xl font-bold text-slate-800 dark:text-white break-words">${isAr ? 'دمج كل الصفحات المكررة' : 'Merge every duplicate page'}</h2>
          <p class="text-sm text-slate-500 break-words">${isAr ? 'يتم تنفيذها واحدة بعد الأخرى، ويمكنك الإيقاف في أي وقت.' : 'Done one after another. You can stop at any point.'}</p>
        </div>
      </div>
      <div class="flex-1 min-h-0 overflow-y-auto p-4 sm:p-5 space-y-3">
        <div class="grid grid-cols-2 gap-3 text-center">
          <div class="rounded-xl border border-slate-200 dark:border-slate-700 p-3">
            <div class="text-2xl font-bold text-slate-800 dark:text-white">${jobs.length}</div>
            <div class="text-xs text-slate-500">${isAr ? 'صفحة قديمة ستُزال' : 'old pages removed'}</div>
          </div>
          <div class="rounded-xl border border-slate-200 dark:border-slate-700 p-3">
            <div class="text-2xl font-bold text-slate-800 dark:text-white">${totalAds}</div>
            <div class="text-xs text-slate-500">${isAr ? 'إعلان سينتقل' : 'ads will move'}</div>
          </div>
        </div>
        <div class="rounded-xl border border-slate-200 dark:border-slate-700 p-3 text-sm text-slate-600 dark:text-slate-300 space-y-1">
          <div>• ${isAr ? 'لا يتغير أي مبلغ أو وصل أو صورة.' : 'No amount, receipt or photo changes.'}</div>
          <div>• ${isAr ? 'كل صفحة تُحذف فقط بعد انتقال كل إعلاناتها.' : 'Each page is removed only after all of its ads have moved.'}</div>
          <div>• ${isAr ? 'إذا فشلت صفحة، تستمر البقية وتظهر لك قائمة بما لم يكتمل.' : 'If one page fails the rest continue, and you get a list of what did not finish.'}</div>
          ${jobs.differentOwners ? `<div data-merge-all-skipped="${jobs.differentOwners}">• ${isAr ? `${jobs.differentOwners} صفحة لعميل مختلف عن صفحة Meta بنفس الاسم: لن تُدمج هنا. ادمجها واحدة واحدة بعد التأكد من المالك.` : `${jobs.differentOwners} page(s) belong to a different customer than the Meta page of the same name: they are not merged here. Merge them one by one after checking the owner.`}</div>` : ''}
        </div>
        <div id="merge-all-progress" class="hidden rounded-xl bg-slate-50 dark:bg-slate-800/60 p-3 text-sm font-bold text-slate-700 dark:text-slate-200" role="status" aria-live="polite"></div>
        <div id="merge-all-report" class="hidden rounded-xl border border-amber-200 dark:border-amber-800 bg-amber-50 dark:bg-amber-900/20 p-3 text-xs text-amber-800 dark:text-amber-200 space-y-1 max-h-48 overflow-y-auto"></div>
      </div>
      <div class="p-4 border-t border-slate-200 dark:border-slate-700 flex flex-col sm:flex-row gap-2">
        <button type="button" id="merge-all-start" onclick="runAllPageMerges()" class="flex-1 btn-shine bg-amber-600 text-white px-4 py-3 rounded-xl font-bold hover:bg-amber-700 min-h-11">
          <i data-lucide="layers" class="w-4 h-4 inline mr-2"></i>${isAr ? `دمج الكل (${jobs.length})` : `Merge all (${jobs.length})`}
        </button>
        <button type="button" id="merge-all-stop" onclick="stopAllPageMerges()" class="hidden flex-1 bg-rose-100 text-rose-700 dark:bg-rose-900/30 dark:text-rose-200 px-4 py-3 rounded-xl font-bold min-h-11">${isAr ? 'إيقاف' : 'Stop'}</button>
        <button type="button" id="merge-all-close" onclick="closeMergeAllDialog()" class="flex-1 bg-slate-200 dark:bg-slate-700 px-4 py-3 rounded-xl font-bold hover:bg-slate-300 min-h-11">${isAr ? 'إلغاء' : 'Cancel'}</button>
      </div>
    </div>`;
  dialog.addEventListener('click', event => { if (event.target === dialog && !_mergeToolsBusy) closeMergeAllDialog(); });
  document.body.appendChild(dialog);
  IconQueue.schedule(dialog);
  dialog.focus();
}

async function runAllPageMerges() {
  const isAr = state.language === 'ar';
  if (!isMergeToolsAdmin()) {
    showNotification(isAr ? 'تم رفض الوصول' : 'Access Denied', isAr ? 'دمج الصفحات متاح للمدير فقط.' : 'Only an administrator can merge pages.', 'error');
    return;
  }
  if (_mergeToolsBusy) return;
  const jobs = buildAllPageMergeJobs();
  if (!jobs.length) {
    showNotification(isAr ? 'لا يوجد ما يُدمج' : 'Nothing to merge', isAr ? 'لا توجد صفحة يدوية لها صفحة Meta بنفس الاسم.' : 'No hand-made page has a Meta page of the same name.', 'success');
    return;
  }

  _mergeToolsBusy = 'page-all';
  _mergeAllStopRequested = false;
  const startButton = document.getElementById('merge-all-start');
  const stopButton = document.getElementById('merge-all-stop');
  const closeButton = document.getElementById('merge-all-close');
  const progress = document.getElementById('merge-all-progress');
  if (startButton) startButton.classList.add('hidden');
  if (closeButton) closeButton.classList.add('hidden');
  if (stopButton) stopButton.classList.remove('hidden');
  if (progress) progress.classList.remove('hidden');

  let done = 0;
  let movedAds = 0;
  const problems = [];
  try {
    // Read the closed months once for the whole run; unreadable means nothing is written.
    const closedPeriods = await _loadClosedMergePeriods();
    if (!closedPeriods) {
      problems.push(isAr ? 'تعذّر التحقق من الأشهر المغلقة، فلم يُدمج شيء. أعد المحاولة.' : 'Could not check which months are closed, so nothing was merged. Try again.');
    }
    // The position in the run, not the success count: after a failed page the next one must
    // not repeat its number.
    for (const [index, job] of (closedPeriods ? jobs : []).entries()) {
      if (_mergeAllStopRequested) break;
      if (progress) {
        progress.textContent = isAr
          ? `جارٍ الدمج ${index + 1} من ${jobs.length}: ${job.name}`
          : `Merging ${index + 1} of ${jobs.length}: ${job.name}`;
      }
      // The owners can change after the jobs were built (an earlier job copied an owner onto
      // the Meta page, or live sync brought another admin's edit). Check the rule again on the
      // live pages, right before this page's writes.
      const livePages = getVisibleRecords(state.pages);
      const liveKeep = livePages.find(page => String(page.id) === job.keepId);
      const liveLose = livePages.find(page => String(page.id) === job.loseId);
      if (liveKeep && liveLose && _pageOwnersDiffer(getPageCustomerIds(liveKeep).map(String), getPageCustomerIds(liveLose).map(String))) {
        problems.push(isAr
          ? `«${job.name}»: هذه الصفحة الآن لعميل مختلف عن صفحة Meta «${String(liveKeep.name || '')}»، فلم تُدمج هنا. ادمجها وحدها بعد التأكد من المالك.`
          : `"${job.name}": this page now belongs to a different customer than the Meta page "${String(liveKeep.name || '')}", so it was not merged here. Merge it on its own after checking the owner.`);
        continue;
      }
      let result;
      try {
        result = await _mergeOnePageIntoMeta(job.keepId, job.loseId, closedPeriods);
      } catch (error) {
        result = { ok: false, moved: 0, reason: `"${job.name}": ${error?.message || 'unexpected error'}` };
      }
      // One page failing must never stop the other 47 — collect and carry on.
      if (result.ok) {
        done += 1;
        movedAds += result.moved;
      } else {
        problems.push(result.reason);
      }
    }
  } finally {
    _mergeToolsBusy = '';
    _mergeAllStopRequested = false;
    if (stopButton) stopButton.classList.add('hidden');
    if (closeButton) closeButton.classList.remove('hidden');
    if (progress) {
      progress.textContent = isAr
        ? `تم دمج ${done} صفحة ونقل ${movedAds} إعلان.`
        : `Merged ${done} page${done === 1 ? '' : 's'} and moved ${movedAds} ad${movedAds === 1 ? '' : 's'}.`;
    }
    const report = document.getElementById('merge-all-report');
    if (report && problems.length) {
      report.classList.remove('hidden');
      report.innerHTML = `<div class="font-bold">${isAr ? `${problems.length} لم تكتمل:` : `${problems.length} did not finish:`}</div>`
        + problems.map(text => `<div>• ${Security.escapeHtml(String(text))}</div>`).join('');
    }
    showNotification(
      problems.length ? (isAr ? 'اكتمل الدمج جزئياً' : 'Merged with some left over') : (isAr ? 'تم دمج الكل' : 'All merged'),
      isAr
        ? `تم دمج ${done} صفحة ونقل ${movedAds} إعلان.${problems.length ? ` ${problems.length} لم تكتمل.` : ''}`
        : `Merged ${done} page${done === 1 ? '' : 's'} and moved ${movedAds} ad${movedAds === 1 ? '' : 's'}.${problems.length ? ` ${problems.length} did not finish.` : ''}`,
      problems.length ? 'warning' : 'success'
    );
    closePageDuplicatesDialog(false);
    render();
  }
}

// ------------------------------------------------------------------
// 2. Link a hand-made ad to the Meta draft that describes the same ad
// ------------------------------------------------------------------

// A row is "imported" when the automation made it, whatever its current link
// state. Used to tell the two sides of a pair apart.
function isImportedMetaAd(ad) {
  return !!ad && (
    !!String(ad.metaImportState || '').trim()
    || !!String(ad.metaImportedAt || '').trim()
    || !!String(ad.metaImportSource || '').trim()
  );
}

// Every way this ad names a page, so the two sides can be recognised as the
// same page even while the manual ad still points at the old page record and
// the draft already points at the Meta one.
function _adPageMergeKeys(ad, pagesById) {
  const keys = new Set();
  const pageId = String(ad?.pageId || '').trim();
  const page = !pageId
    ? null
    : (pagesById
      ? (pagesById.get(pageId) || null)
      : ((state.pages || []).find(item => item && !item._deleted && String(item.id) === pageId) || null));
  if (pageId) keys.add(`id:${pageId}`);
  const metaPageId = String(ad?.metaPageId || page?.metaPageId || '').trim();
  if (metaPageId) keys.add(`meta:${metaPageId}`);
  const rawName = String(page?.name || ad?.pageName || ad?.metaPageName || '').trim();
  // "Facebook Page 1234…" is the importer's stand-in, not a name. Matching on it
  // would pair two unrelated ads that are both waiting for their real name.
  if (rawName && !metaAdsIsPlaceholderPageName(rawName, metaPageId || pageId)) {
    const nameKey = pageCategoryKey(rawName);
    if (nameKey) keys.add(`name:${nameKey}`);
  }
  return keys;
}

function adsShareAPage(left, right) {
  const leftKeys = _adPageMergeKeys(left);
  if (!leftKeys.size) return false;
  for (const key of _adPageMergeKeys(right)) {
    if (leftKeys.has(key)) return true;
  }
  return false;
}

// The draft must be genuinely empty. Money on both sides is a decision a person
// has to make one receipt at a time, so it is refused rather than guessed.
function metaDraftCarriesMoney(ad) {
  if (!ad) return false;
  if ((Number(ad.amountUSD) || 0) > 0) return true;
  if (getAdLinkedReceiptIds(ad).length > 0) return true;
  if (Array.isArray(ad.topUps) && ad.topUps.length > 0) return true;
  return !!String(ad.customerId || '').trim();
}

// The ads table asks about every row, so the WHOLE pairing is resolved in one
// pass and cached for the render — never once per row. Comparing each ad with
// every other ad (and re-finding its page each time) is O(ads² × pages) and was
// measurably the wrong shape for a list this long. Cleared at the top of
// renderAdsView and after a merge, so it can never describe stale data.
let _adMergePairCache = null;

function resetAdMergePairCache() {
  _adMergePairCache = null;
}

function _buildAdMergePairIndex() {
  const pairs = new Map();
  if (!isMergeToolsAdmin() || !isServerModeEnabled()) return pairs;

  const pagesById = new Map(
    (state.pages || [])
      .filter(page => page && !page._deleted && page.id)
      .map(page => [String(page.id), page])
  );
  const manualAds = [];
  const draftAds = [];
  const keysByAdId = new Map();
  for (const ad of getVisibleRecords(state.ads)) {
    if (!ad || ad.recordType === 'receipt' || !ad.id) continue;
    const linked = !!String(ad.metaAdId || '').trim();
    const imported = isImportedMetaAd(ad);
    if (imported && linked) {
      // A draft that already grew a customer, an amount or a receipt is a real
      // ad in its own right and must never be absorbed.
      if (metaDraftCarriesMoney(ad)) continue;
      draftAds.push(ad);
    } else if (!imported && !linked) {
      manualAds.push(ad);
    } else {
      // Already linked by hand, or imported and since unlinked: neither half.
      continue;
    }
    keysByAdId.set(String(ad.id), _adPageMergeKeys(ad, pagesById));
  }
  if (!manualAds.length || !draftAds.length) return pairs;

  const draftsByKey = new Map();
  for (const draft of draftAds) {
    for (const key of keysByAdId.get(String(draft.id))) {
      if (!draftsByKey.has(key)) draftsByKey.set(key, []);
      draftsByKey.get(key).push(draft);
    }
  }

  // Several hand-made ads of the same price on one page, beside several drafts,
  // is the NORMAL shape of this problem — refusing everything that is not a
  // clean one-to-one would hide the feature exactly where it is needed. So every
  // ad keeps its full candidate list and the owner picks; only the pick itself
  // is ever written, and getAdMergePlan re-checks it.
  for (const manual of manualAds) {
    const found = new Map();
    for (const key of keysByAdId.get(String(manual.id))) {
      for (const draft of draftsByKey.get(key) || []) found.set(String(draft.id), draft);
    }
    if (!found.size) continue;
    const partners = [...found.values()];
    pairs.set(String(manual.id), { role: 'manual', ad: manual, partners });
    for (const draft of partners) {
      const entry = pairs.get(String(draft.id)) || { role: 'draft', ad: draft, partners: [] };
      entry.partners.push(manual);
      pairs.set(String(draft.id), entry);
    }
  }
  return pairs;
}

function getAdMergePartnersFor(adId) {
  const wanted = String(adId || '');
  if (!wanted) return null;
  if (!_adMergePairCache) _adMergePairCache = _buildAdMergePairIndex();
  const entry = _adMergePairCache.get(wanted) || null;
  return entry && entry.partners.length ? entry : null;
}

// One button in the ads-table Actions column, on BOTH halves of a possible pair.
// "Link" is already taken there by the ad -> Meta connection manager, so this
// says Merge/دمج like the customer flow does.
function renderAdMergeActionButton(ad, isAr) {
  const entry = getAdMergePartnersFor(ad?.id);
  if (!entry) return '';
  const count = entry.partners.length;
  const label = isAr ? 'دمج' : 'Merge';
  const title = entry.role === 'manual'
    ? (isAr ? 'دمج هذا الإعلان مع نسخته المستوردة من Meta على نفس الصفحة' : 'Merge this ad with its Meta-imported copy on the same page')
    : (isAr ? 'دمج هذه النسخة المستوردة مع الإعلان الأصلي على نفس الصفحة' : 'Merge this imported copy into the original ad on the same page');
  return `<button type="button" data-action="merge-meta-twin" data-ad-id="${Security.escapeHtml(String(ad.id))}" onclick="openAdMergePicker(this.dataset.adId, this)" class="inline-flex min-h-10 items-center justify-center gap-1 rounded-lg border border-purple-200 bg-purple-50 px-2 text-xs font-bold text-purple-700 hover:bg-purple-100 dark:border-purple-800 dark:bg-purple-900/30 dark:text-purple-200" title="${Security.escapeHtml(title)}"><i data-lucide="combine" class="h-4 w-4"></i><span>${label}${count > 1 ? ` (${count})` : ''}</span></button>`;
}

// One candidate goes straight to the confirmation. Several means the owner has
// to say which two ads are really the same ad — the app must not guess.
function openAdMergePicker(adId, triggerButton) {
  const isAr = state.language === 'ar';
  if (!isMergeToolsAdmin()) {
    showNotification(isAr ? 'تم رفض الوصول' : 'Access Denied', isAr ? 'دمج الإعلانات متاح للمدير فقط.' : 'Only an administrator can merge ads.', 'error');
    return;
  }
  const entry = getAdMergePartnersFor(adId);
  if (!entry) {
    showNotification(isAr ? 'لا يوجد ما يُدمج' : 'Nothing to merge', isAr ? 'لم يعد هناك إعلان مطابق على نفس الصفحة.' : 'There is no matching ad on the same page any more.', 'warning');
    return;
  }
  const pairFor = partner => (entry.role === 'manual'
    ? { keepId: String(entry.ad.id), draftId: String(partner.id) }
    : { keepId: String(partner.id), draftId: String(entry.ad.id) });
  if (entry.partners.length === 1) {
    const only = pairFor(entry.partners[0]);
    showAdMergeDialog(only.keepId, only.draftId, triggerButton);
    return;
  }

  closeAdMergeDialog(false);
  _adMergeReturnFocus = triggerButton || document.activeElement;
  const dialog = document.createElement('div');
  dialog.id = 'ad-merge-dialog';
  dialog.className = 'mobile-dialog-overlay fixed inset-0 z-[95] flex items-center justify-center p-2 sm:p-4 bg-slate-900/60 backdrop-blur-sm animate-fade-in';
  dialog.setAttribute('role', 'dialog');
  dialog.setAttribute('aria-modal', 'true');
  dialog.setAttribute('aria-labelledby', 'ad-merge-picker-title');
  dialog.setAttribute('dir', isAr ? 'rtl' : 'ltr');
  dialog.tabIndex = -1;
  dialog.innerHTML = `
    <div class="glass-panel w-full max-w-xl max-h-[90dvh] overflow-hidden rounded-2xl shadow-2xl flex flex-col animate-slide-up">
      <div class="sticky top-0 z-10 bg-white dark:bg-slate-900 flex items-start justify-between gap-3 p-4 sm:p-5 border-b border-slate-200 dark:border-slate-700">
        <div class="min-w-0">
          <h2 id="ad-merge-picker-title" class="text-xl font-bold text-slate-800 dark:text-white break-words">${entry.role === 'manual' ? (isAr ? 'أي نسخة Meta هي نفس هذا الإعلان؟' : 'Which Meta copy is the same ad?') : (isAr ? 'أي إعلان هو نفس هذه النسخة؟' : 'Which ad is this copy?')}</h2>
          <p class="text-sm text-slate-500 break-words">${isAr ? 'كلها على نفس الصفحة. اختر واحداً لمراجعة الدمج قبل تنفيذه.' : 'They are all on the same page. Pick one to review the merge before it runs.'}</p>
        </div>
        <button type="button" onclick="closeAdMergeDialog()" class="min-w-11 min-h-11 rounded-xl hover:bg-slate-100 dark:hover:bg-slate-800 flex items-center justify-center flex-shrink-0" aria-label="${isAr ? 'إغلاق' : 'Close'}">
          <span class="text-2xl leading-none" aria-hidden="true">&times;</span>
        </button>
      </div>
      <div class="flex-1 min-h-0 overflow-y-auto p-4 sm:p-5 space-y-2">
        ${entry.partners.map(partner => {
          const ids = pairFor(partner);
          const money = fmtUsd(partner.amountUSD);
          const when = partner.startDate ? new Date(partner.startDate) : null;
          const dateText = when && !Number.isNaN(when.getTime()) ? fmtDay(when) : '';
          return `<button type="button" onclick="showAdMergeDialog('${Security.escapeHtml(ids.keepId)}','${Security.escapeHtml(ids.draftId)}', this)" class="w-full text-start rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 p-3 hover:border-purple-300 hover:bg-purple-50 dark:hover:bg-purple-900/20">
            <div class="font-bold text-slate-800 dark:text-white break-words">${Security.escapeHtml(_describeMergeAdCustomer(partner, isAr))}</div>
            <div class="mt-0.5 text-xs text-slate-500 break-all">
              ${String(partner.metaAdId || '').trim() ? `Meta #${Security.escapeHtml(String(partner.metaAdId))}` : `${isAr ? 'المبلغ' : 'Amount'}: ${money}`}
              ${dateText ? ` • ${Security.escapeHtml(dateText)}` : ''}
            </div>
          </button>`;
        }).join('')}
      </div>
      <div class="sticky bottom-0 bg-white dark:bg-slate-900 border-t border-slate-200 dark:border-slate-700 p-4">
        <button type="button" onclick="closeAdMergeDialog()" class="w-full bg-slate-200 dark:bg-slate-700 px-4 py-3 rounded-xl font-bold hover:bg-slate-300 min-h-11">${isAr ? 'إلغاء' : 'Cancel'}</button>
      </div>
    </div>`;
  dialog.addEventListener('click', event => { if (event.target === dialog) closeAdMergeDialog(); });
  document.body.appendChild(dialog);
  IconQueue.schedule(dialog);
  dialog.focus();
}

// Re-validates an explicitly chosen pair (the dialog and the write both use it,
// so a stale dialog can never merge two ads that stopped being a pair).
function getAdMergePlan(keepAdId, draftAdId) {
  const isAr = state.language === 'ar';
  const ads = getVisibleRecords(state.ads);
  const keepAd = ads.find(item => String(item.id) === String(keepAdId || '')) || null;
  const draftAd = ads.find(item => String(item.id) === String(draftAdId || '')) || null;
  const plan = { keepAd, draftAd, metaAdId: '', blocked: '' };
  if (!keepAd || !draftAd || String(keepAd.id) === String(draftAd.id)) {
    plan.blocked = isAr ? 'أحد الإعلانين لم يعد موجوداً. حدّث الصفحة وحاول مرة أخرى.' : 'One of the two ads no longer exists. Refresh and try again.';
    return plan;
  }
  if (!isServerModeEnabled()) {
    plan.blocked = isAr ? 'الدمج يحتاج الاتصال بالخادم.' : 'Merging needs a live server connection.';
    return plan;
  }
  plan.metaAdId = String(draftAd.metaAdId || '').trim();
  if (!plan.metaAdId || !isImportedMetaAd(draftAd)) {
    plan.blocked = isAr ? 'الإعلان الثاني ليس نسخة مستوردة من Meta.' : 'The second ad is not a Meta-imported copy.';
    return plan;
  }
  if (String(keepAd.metaAdId || '').trim()) {
    plan.blocked = isAr ? 'الإعلان الأساسي مرتبط بـ Meta بالفعل. ألغِ ربطه أولاً.' : 'The main ad is already linked to Meta. Unlink it first.';
    return plan;
  }
  if (isImportedMetaAd(keepAd)) {
    plan.blocked = isAr ? 'الإعلانان كلاهما مستورد من Meta.' : 'Both ads were imported from Meta.';
    return plan;
  }
  if (metaDraftCarriesMoney(draftAd)) {
    plan.blocked = isAr
      ? 'النسخة المستوردة عليها عميل أو مبلغ أو وصل. أفرغها أو احذفها بنفسك أولاً.'
      : 'The imported copy already has a customer, an amount or a receipt. Empty or delete it yourself first.';
    return plan;
  }
  if (!adsShareAPage(keepAd, draftAd)) {
    plan.blocked = isAr ? 'الإعلانان ليسا على نفس الصفحة.' : 'The two ads are not on the same page.';
    return plan;
  }
  return plan;
}

function closeAdMergeDialog(restoreFocus = true) {
  document.getElementById('ad-merge-dialog')?.remove();
  const target = _adMergeReturnFocus?.isConnected === false ? null : _adMergeReturnFocus;
  _adMergeReturnFocus = null;
  if (restoreFocus && target?.focus) target.focus();
}

function _describeMergeAdCustomer(ad, isAr) {
  const customer = (state.customers || []).find(item => String(item.id) === String(ad?.customerId || ''));
  return String(customer?.name || ad?.customerName || ad?.metaAdName || (isAr ? 'بدون عميل' : 'No customer')).trim();
}

function showAdMergeDialog(keepAdId, draftAdId, triggerButton) {
  const isAr = state.language === 'ar';
  if (!isMergeToolsAdmin()) {
    showNotification(isAr ? 'تم رفض الوصول' : 'Access Denied', isAr ? 'دمج الإعلانات متاح للمدير فقط.' : 'Only an administrator can merge ads.', 'error');
    return;
  }
  const plan = getAdMergePlan(keepAdId, draftAdId);
  if (plan.blocked) {
    showNotification(isAr ? 'تعذّر الدمج' : 'Cannot merge', plan.blocked, 'warning');
    return;
  }
  closeAdMergeDialog(false);
  _adMergeReturnFocus = triggerButton || document.activeElement;

  const keepAmount = fmtUsd(plan.keepAd.amountUSD);
  const keepReceipts = getAdLinkedReceiptIds(plan.keepAd).length;
  const dialog = document.createElement('div');
  dialog.id = 'ad-merge-dialog';
  dialog.className = 'mobile-dialog-overlay fixed inset-0 z-[95] flex items-center justify-center p-2 sm:p-4 bg-slate-900/60 backdrop-blur-sm animate-fade-in';
  dialog.setAttribute('role', 'dialog');
  dialog.setAttribute('aria-modal', 'true');
  dialog.setAttribute('aria-labelledby', 'ad-merge-dialog-title');
  dialog.setAttribute('dir', isAr ? 'rtl' : 'ltr');
  dialog.tabIndex = -1;
  dialog.innerHTML = `
    <div class="glass-panel w-full max-w-2xl max-h-[90dvh] overflow-hidden rounded-2xl shadow-2xl flex flex-col animate-slide-up">
      <div class="sticky top-0 z-10 bg-white dark:bg-slate-900 flex items-start justify-between gap-3 p-4 sm:p-5 border-b border-slate-200 dark:border-slate-700">
        <div class="flex items-start gap-3 min-w-0">
          <span class="w-11 h-11 rounded-xl bg-purple-100 dark:bg-purple-900/30 text-purple-700 dark:text-purple-300 flex items-center justify-center shrink-0">
            <i data-lucide="combine" class="w-6 h-6"></i>
          </span>
          <div class="min-w-0">
            <h2 id="ad-merge-dialog-title" class="text-xl font-bold text-slate-800 dark:text-white break-words">${isAr ? 'دمج الإعلان مع نسخة Meta' : 'Merge this ad with its Meta copy'}</h2>
            <p class="text-sm text-slate-500 break-words">${isAr ? 'ينتقل ربط Meta إلى الإعلان الذي يحمل المال، وتُحذف النسخة الفارغة.' : 'The Meta link moves to the ad that holds the money, and the empty copy is removed.'}</p>
          </div>
        </div>
        <button type="button" onclick="closeAdMergeDialog()" class="min-w-11 min-h-11 rounded-xl hover:bg-slate-100 dark:hover:bg-slate-800 flex items-center justify-center flex-shrink-0" aria-label="${isAr ? 'إغلاق' : 'Close'}">
          <span class="text-2xl leading-none" aria-hidden="true">&times;</span>
        </button>
      </div>
      <div class="flex-1 min-h-0 overflow-y-auto p-4 sm:p-5 space-y-4">
        <div class="grid gap-3 md:grid-cols-2">
          <section class="rounded-xl border-2 border-emerald-300 dark:border-emerald-700 bg-emerald-50/60 dark:bg-emerald-900/10 p-3">
            <div class="text-xs font-bold uppercase tracking-wide text-emerald-700 dark:text-emerald-300">${isAr ? 'سيبقى' : 'Will be kept'}</div>
            <div class="mt-1 font-bold text-slate-800 dark:text-white break-words">${Security.escapeHtml(_describeMergeAdCustomer(plan.keepAd, isAr))}</div>
            <div class="mt-1 text-xs text-slate-600 dark:text-slate-300">${isAr ? 'المبلغ' : 'Amount'}: ${keepAmount}</div>
            <div class="text-xs text-slate-600 dark:text-slate-300">${isAr ? `${keepReceipts} وصل مرتبط` : `${keepReceipts} linked receipt${keepReceipts === 1 ? '' : 's'}`}</div>
            <div class="mt-2 inline-flex items-center gap-1 rounded-full bg-white/80 dark:bg-slate-900/50 px-2 py-1 text-xs font-bold text-slate-700 dark:text-slate-200">${isAr ? 'سيأخذ ربط Meta' : 'Gains the Meta link'}</div>
          </section>
          <section class="rounded-xl border-2 border-rose-200 dark:border-rose-800 bg-rose-50/60 dark:bg-rose-900/10 p-3">
            <div class="text-xs font-bold uppercase tracking-wide text-rose-700 dark:text-rose-300">${isAr ? 'ستُزال' : 'Will be removed'}</div>
            <div class="mt-1 font-bold text-slate-800 dark:text-white break-words">${Security.escapeHtml(String(plan.draftAd.metaAdName || (isAr ? 'مسودة Meta' : 'Meta draft')))}</div>
            <div class="mt-1 font-mono text-[11px] text-slate-500 break-all">Meta #${Security.escapeHtml(plan.metaAdId)}</div>
            <div class="mt-1 text-xs text-slate-600 dark:text-slate-300">${isAr ? 'بدون عميل أو مبلغ أو وصل' : 'No customer, amount or receipt'}</div>
          </section>
        </div>

        <div class="rounded-xl border border-slate-200 dark:border-slate-700 p-3 text-sm text-slate-600 dark:text-slate-300 space-y-1">
          <div class="font-bold text-slate-800 dark:text-white">${isAr ? 'ماذا سيحدث' : 'What will happen'}</div>
          <div>• ${isAr ? 'يُفك ربط Meta عن النسخة الفارغة.' : 'The empty copy releases the Meta link.'}</div>
          <div>• ${isAr ? 'يُربط الإعلان الباقي بنفس إعلان Meta ويأخذ الصورة والميزانية والمصروف.' : 'The surviving ad is linked to the same Meta ad and picks up its photo, budget and spend.'}</div>
          <div>• ${isAr ? 'تُحذف النسخة الفارغة في النهاية.' : 'The empty copy is removed last.'}</div>
          <div>• ${isAr ? 'لا يتغير أي مبلغ أو وصل أو صورة في الإعلان الباقي.' : 'No amount, receipt or photo on the surviving ad changes.'}</div>
        </div>
      </div>
      <div class="sticky bottom-0 bg-white dark:bg-slate-900 border-t border-slate-200 dark:border-slate-700 p-4 flex flex-col sm:flex-row gap-2">
        <button type="button" id="ad-merge-confirm" onclick="runAdMerge('${Security.escapeHtml(String(plan.keepAd.id))}','${Security.escapeHtml(String(plan.draftAd.id))}')" class="flex-1 btn-shine bg-purple-600 text-white px-4 py-3 rounded-xl font-bold hover:bg-purple-700 min-h-11">
          <i data-lucide="combine" class="w-4 h-4 inline mr-2"></i>${isAr ? 'دمج الآن' : 'Merge now'}
        </button>
        <button type="button" onclick="closeAdMergeDialog()" class="flex-1 bg-slate-200 dark:bg-slate-700 px-4 py-3 rounded-xl font-bold hover:bg-slate-300 min-h-11">${isAr ? 'إلغاء' : 'Cancel'}</button>
      </div>
    </div>`;
  dialog.addEventListener('click', event => { if (event.target === dialog) closeAdMergeDialog(); });
  document.body.appendChild(dialog);
  IconQueue.schedule(dialog);
  dialog.focus();
}

function _liveMergeAd(adId) {
  return (state.ads || []).find(item => item && String(item.id) === String(adId || '')) || null;
}

// A Meta link write whose answer never came back (the connection dropped, or the wait ran out) may
// still have been applied. Both link endpoints replay a repeated operation id instead of applying it
// twice, so `send` (which reuses one id) goes out once more and its answer says what happened. A
// refusal (an HTTP status) is final and never repeated. When the second try fails too, the error is
// marked mergeOutcomeUnknown: the first write may have gone through, and the caller must allow for it.
async function _sendMergeMetaWrite(send) {
  try {
    return await send();
  } catch (error) {
    if (!_isConnectionFailure(error)) throw error;
  }
  await new Promise(resolve => setTimeout(resolve, 1000));
  try {
    return await send();
  } catch (error) {
    if (error && typeof error === 'object') error.mergeOutcomeUnknown = true;
    throw error;
  }
}

async function runAdMerge(keepAdId, draftAdId) {
  const isAr = state.language === 'ar';
  if (!isMergeToolsAdmin()) {
    showNotification(isAr ? 'تم رفض الوصول' : 'Access Denied', isAr ? 'دمج الإعلانات متاح للمدير فقط.' : 'Only an administrator can merge ads.', 'error');
    return;
  }
  if (_mergeToolsBusy) return;
  const plan = getAdMergePlan(keepAdId, draftAdId);
  if (plan.blocked) {
    showNotification(isAr ? 'تعذّر الدمج' : 'Cannot merge', plan.blocked, 'warning');
    return;
  }

  _mergeToolsBusy = 'ad';
  const confirmButton = document.getElementById('ad-merge-confirm');
  if (confirmButton) {
    confirmButton.disabled = true;
    confirmButton.textContent = isAr ? 'جارٍ الدمج…' : 'Merging…';
  }

  const metaAdId = plan.metaAdId;
  const draftId = String(plan.draftAd.id);
  const keepId = String(plan.keepAd.id);
  let released = false;
  // A write's answer was lost on both tries: which ad holds the Meta link is not known.
  let outcomeUnknown = false;
  try {
    // 0. While Meta has asked Albayan to wait, the unlink below still succeeds but neither the new
    //    link nor the restore can be made: the Meta ad ended up linked to neither copy and the pair
    //    was no longer offered for a retry. Ask first; nothing is changed unless Meta is reachable.
    let metaStatus = null;
    try { metaStatus = await apiMetaAdsStatus(); } catch (_) { metaStatus = null; }
    const metaProvider = metaStatus?.providerState && typeof metaStatus.providerState === 'object' ? metaStatus.providerState : {};
    const metaWaitSeconds = Math.max(0, Number(metaProvider.retryAfterSeconds || metaStatus?.remoteBackoffSeconds) || 0);
    if (!metaStatus || metaStatus.configured !== true || metaProvider.paused === true || metaWaitSeconds > 0) {
      const minutes = Math.max(1, Math.ceil(metaWaitSeconds / 60));
      showNotification(
        isAr ? 'لم يتغير شيء' : 'Nothing was changed',
        !metaStatus
          ? (isAr ? 'تعذّر التحقق من اتصال Meta، فلم يبدأ الدمج. أعد المحاولة.' : 'The Meta connection could not be checked, so the merge did not start. Try again.')
          : metaStatus.configured !== true
            ? (isAr ? 'Meta غير متصل حالياً، فلم يبدأ الدمج.' : 'Meta is not connected right now, so the merge did not start.')
            : (isAr ? `طلبت Meta من البيان الانتظار. أعد الدمج بعد حوالي ${minutes} دقيقة.` : `Meta asked Albayan to wait. Merge again in about ${minutes} minute(s).`),
        'warning'
      );
      return;
    }

    // 1. Release the link. Meta allows one Albayan ad per Meta ad and the check
    //    ignores deleted rows, so the draft has to let go before the real ad can
    //    take over.
    //    The Meta check above waited on the network, and live sync can bring another person's save in
    //    that time (a customer or a receipt on the draft). Check the pair again here, in the same step
    //    that reads the version the server verifies: the unlink then acts on exactly the row that
    //    passed the check, or the server refuses it as changed.
    const current = getAdMergePlan(keepId, draftId);
    if (current.blocked || current.metaAdId !== metaAdId) {
      showNotification(
        isAr ? 'تعذّر الدمج' : 'Cannot merge',
        current.blocked || (isAr ? 'تغيّر الإعلان أثناء الدمج. حدّث البيانات ثم أعد المحاولة.' : 'The ad changed during the merge. Refresh and try again.'),
        'warning'
      );
      return;
    }
    const draftBefore = current.draftAd;
    // Without a known version the server cannot detect that someone else edited
    // the ad first, so refuse rather than overwrite blindly.
    if (!Number.isFinite(Number(draftBefore?._lastModified))) {
      throw new Error(isAr ? 'حدّث البيانات ثم أعد المحاولة.' : 'Refresh the data and try again.');
    }
    const unlinkVersion = Number(draftBefore._lastModified);
    const unlinkOperation = Security.generateSecureId('merge_unlink');
    let unlinked;
    try {
      unlinked = await _sendMergeMetaWrite(() => apiUnlinkMetaAd(draftId, unlinkVersion, unlinkOperation));
    } catch (error) {
      // No answer either time: the draft may already have let go, so it is put back below.
      if (error?.mergeOutcomeUnknown) {
        released = true;
        outcomeUnknown = true;
      }
      throw error;
    }
    applyValidatedServerEntityBatch([{ collection: 'ads', entity: unlinked.ad }], 'adMergeUnlink');
    released = true;

    // 2. Give the link to the ad that actually holds the money. This also pulls
    //    the Meta photo, budget, spend and schedule onto it.
    //    The unlink waited on the network too. The kept ad must still be a live, hand-made ad with no
    //    Meta link of its own, checked in the same step that reads its version, or the link would
    //    replace a link another admin has just made.
    const keepBefore = _liveMergeAd(keepId);
    if (!keepBefore || keepBefore._deleted || String(keepBefore.metaAdId || '').trim() || isImportedMetaAd(keepBefore)) {
      throw new Error(isAr ? 'تغيّر الإعلان أثناء الدمج. حدّث البيانات ثم أعد المحاولة.' : 'The ad changed during the merge. Refresh and try again.');
    }
    if (!Number.isFinite(Number(keepBefore?._lastModified))) {
      throw new Error(isAr ? 'حدّث البيانات ثم أعد المحاولة.' : 'Refresh the data and try again.');
    }
    const linkVersion = Number(keepBefore._lastModified);
    const linkOperation = Security.generateSecureId('merge_link');
    let linked;
    try {
      linked = await _sendMergeMetaWrite(() => apiLinkMetaAd(keepId, metaAdId, linkVersion, linkOperation));
    } catch (error) {
      if (error?.mergeOutcomeUnknown) outcomeUnknown = true;
      throw error;
    }
    applyValidatedServerEntityBatch([{ collection: 'ads', entity: linked.ad }], 'adMergeLink');
    released = false;

    // 3. Only now is the empty draft redundant. A draft carries no money, so
    //    removing it returns nothing and unwinds nothing. The link waited on Meta, so look at the
    //    draft again: a customer, an amount or a receipt saved on it meanwhile makes it a real ad,
    //    and it is kept for a person to review.
    const draftAfter = _liveMergeAd(draftId);
    if (draftAfter && !draftAfter._deleted && metaDraftCarriesMoney(draftAfter)) {
      showNotification(
        isAr ? 'تم الربط' : 'Linked',
        isAr
          ? 'انتقل ربط Meta بنجاح، لكن أُضيف إلى النسخة المستوردة عميل أو مبلغ أو وصل أثناء الدمج، فلم تُحذف. راجعها قبل حذفها.'
          : 'The Meta link moved successfully, but the imported copy was given a customer, an amount or a receipt during the merge, so it was kept. Review it before deleting it.',
        'warning'
      );
      return;
    }
    const removed = await deleteRecord(state.ads, draftId);
    if (!removed) {
      showNotification(
        isAr ? 'تم الربط' : 'Linked',
        isAr ? 'انتقل ربط Meta بنجاح، لكن تعذّر حذف النسخة الفارغة. احذفها يدوياً.' : 'The Meta link moved successfully, but the empty copy could not be removed. Delete it by hand.',
        'warning'
      );
      return;
    }
    showNotification(
      isAr ? 'تم الدمج' : 'Merged',
      isAr ? 'أصبح الإعلان مرتبطاً بـ Meta وحُذفت النسخة المكررة.' : 'The ad is now linked to Meta and the duplicate copy was removed.',
      'success'
    );
  } catch (error) {
    // The draft gave up its link and the real ad never took it. Put it back so
    // the pair is exactly as it was and the merge can simply be retried.
    // When an answer was lost the draft may still hold its link: putting it back then only refreshes it.
    if (released) {
      try {
        const draftNow = _liveMergeAd(draftId);
        const restoreVersion = Number(draftNow?._lastModified);
        const restoreOperation = Security.generateSecureId('merge_restore');
        const restored = await _sendMergeMetaWrite(() => apiLinkMetaAd(draftId, metaAdId, restoreVersion, restoreOperation));
        applyValidatedServerEntityBatch([{ collection: 'ads', entity: restored.ad }], 'adMergeRestore');
      } catch (restoreError) {
        // After a lost answer the link may already sit on either ad: "link it back" alone could be wrong.
        showNotification(
          isAr ? 'يحتاج انتباهك' : 'Needs your attention',
          outcomeUnknown || restoreError?.mergeOutcomeUnknown
            ? (isAr
              ? `انقطع الاتصال أثناء الدمج، فلا يُعرف بأي إعلان يرتبط إعلان Meta رقم ${metaAdId} الآن. حدّث البيانات وتحقق: إذا ظهر على الإعلان الباقي فقد تم الدمج وبقي حذف النسخة الفارغة فقط، وإذا لم يظهر على أي إعلان فاربط النسخة المستوردة به يدوياً.`
              : `The connection dropped during the merge, so it is not known which ad Meta ad ${metaAdId} is linked to now. Refresh and check: if the kept ad shows it, the merge is done and only the empty copy is left to delete; if no ad shows it, link the imported copy back to it by hand.`)
            : (isAr
              ? `لم يكتمل الدمج وبقيت النسخة المستوردة بدون ربط. اربطها يدوياً بإعلان Meta رقم ${metaAdId}.`
              : `The merge did not finish and the imported copy is left unlinked. Link it back to Meta ad ${metaAdId} by hand.`),
          'error'
        );
      }
    }
    // The link/unlink refusals are English server texts: say the known ones in the user's language
    // (a version conflict, the Meta link rules, then the shared map, e.g. a closed month).
    const raw = String(error?.message || '').trim();
    const metaText = raw && typeof metaAdsErrorMessage === 'function' ? metaAdsErrorMessage(error) : raw;
    const text = Number(error?.status) === 409 && /^conflict\b/i.test(raw)
      ? (isAr ? 'تغيّر الإعلان أثناء الدمج. حدّث البيانات ثم أعد المحاولة.' : 'The ad changed during the merge. Refresh and try again.')
      : (metaText !== raw ? metaText : _serverRefusalText(raw));
    showNotification(
      isAr ? 'تعذّر الدمج' : 'Merge failed',
      text || (isAr ? 'حدث خطأ أثناء الدمج. أعد المحاولة.' : 'Something went wrong during the merge. Try again.'),
      'error'
    );
  } finally {
    _mergeToolsBusy = '';
    resetAdMergePairCache();
    closeAdMergeDialog(false);
    render();
  }
}
// ==========================================
// OLD LYD-ONLY AD DEBTS (u1#3): THE DIALOG AND THE LOCAL PLANNER (admin-tools.js, lazy)
// ==========================================
// An old unpaid ad could keep its debt on a receipt only as dinars (dueAmountToUseLYD) with no trusted rate.
// Readers count it as $0 and nothing may guess its dollars, yet it is the debt's only record: stop, relink,
// edit and unsettle refuse until this dialog prices it at a rate a person types (one dollar row, capped at the
// ad's unfunded spend) or releases it. Server: POST /api/ads/{id}/legacy-lyd-debt, quote then commit
// (server/legacy_lyd_debt.py, plan_legacy_lyd_debt); local mode runs planLocalOldLydDebt, the same plan.
// Startup code reaches this file only through resolveAdOldLydDebt (12b0-admin-tools-loader.js).

// The server's own refusals: local mode throws the same texts, so the startup rows (_SERVER_REFUSAL_AR)
// and describe409 read them the same way in both modes.
const OLD_DEBT_TEXT = Object.freeze({
  none: 'This ad has no old LYD debt without a rate',
  refund: "Undo this ad's refund before setting its old debt rate",
  changed: 'The old debt amount changed; review it again',
  cent: 'At this rate the old debt is less than one cent; check the rate',
  rate: "Enter the old debt's exchange rate: above 0.001, at most 1000, and not 1",
  capped: 'At this rate the old debt is more than this ad still owes, so the rate may be wrong; confirm the capped amount to save it',
  forbidden: 'Only an Admin, or someone who can edit both ads and receipts, can release an old debt without recording it',
  reason: 'Enter why this old debt cannot be recorded',
  review: "This ad's old LYD debt needs review: its receipt or amount is unknown, so it can only be released without recording"
});
// Only this dialog's requests can meet these refusals, so their rows join the startup table (08-data-audit.js)
// when this bundle loads; the stop/edit refusal every flow can meet (R1) is there already.
_SERVER_REFUSAL_AR.push(
  ['This ad has no old LYD debt without a rate', 'سُجّل الدين القديم لهذا الإعلان أو أُسقط من قبل. حدّث البيانات وراجع الإعلان.', "This ad's old debt was already recorded or released. Refresh the data and check the ad."],
  ["Undo this ad's refund before setting its old debt rate", 'ألغِ استرجاع هذا الإعلان أولاً، ثم حدّد سعر دينه القديم وأعد الاسترجاع.', "Undo this ad's refund first, then set its old debt rate and refund it again."],
  ['The old debt amount changed', 'تغيّر الدين القديم من جهاز آخر. اختر «تحديد سعر الدين القديم» مرة أخرى.', 'The old debt changed on another device. Choose Set old debt rate again.'],
  ['At this rate the old debt is less than one cent', 'بهذا السعر يصبح الدين القديم أقل من سنت واحد. تحقق من السعر.', 'At this rate the old debt is less than one cent. Check the rate.'],
  ["Enter the old debt's exchange rate", 'أدخل سعراً أكبر من 0.001 وحتى 1000، غير 1.', 'Enter a rate above 0.001 and up to 1000, other than 1.'],
  ['At this rate the old debt is more than this ad still owes', 'بهذا السعر يصبح الدين القديم أكبر مما بقي على الإعلان، فربما السعر خاطئ. تحقق من السعر أو أكّد المبلغ الأصغر.', 'At this rate the old debt is more than this ad still owes, so the rate may be wrong. Check the rate, or confirm the smaller amount.'],
  ['Only an Admin, or someone who can edit both ads and receipts, can release an old debt', 'فقط المدير، أو من يملك صلاحية تعديل الإعلانات والوصولات معاً، يمكنه إسقاط دين قديم دون تسجيله.'],
  ['Enter why this old debt cannot be recorded', 'اكتب سبب تعذّر تسجيل هذا الدين القديم.'],
  ["This ad's old LYD debt needs review", 'الدين القديم لهذا الإعلان يحتاج مراجعة: وصله أو مبلغه غير معروف، لذا يمكن فقط إسقاطه دون تسجيل.', "This ad's old debt needs review: its receipt or amount is unknown, so it can only be released without recording."]
);
const _OLD_DEBT_TERMINAL = ['Stopped', 'Canceled', 'Completed', 'Lost'];
// Refusals of the receipt's room or shape: the price cannot be booked there, so "Release without recording" is offered.
const _OLD_DEBT_UNBOOKABLE = /insufficient|belongs? to (another|different) customers?|not an In Shop receipt|requires? (paid|an unpaid) receipts?|pending assigned delivery|receipt not found|funding baseline|between zero and the ad amount|must use (one|the) linked|exceeds its authoritative amount/i;

const _oldDebtT = (en, ar) => (state.language === 'ar' ? ar : en);
function _oldDebtError(status, message) {
  return Object.assign(new Error(message), { status });
}
const _oldDebtMinorText = minor => `${Math.floor(minor / 100)}.${String(minor % 100).padStart(2, '0')}`;
const _oldDebtRateText = e4 => `${Math.floor(e4 / 10000)}.${String(e4 % 10000).padStart(4, '0')}`;

// ------------------------------------------ the rate a person types

// The typed rate in 1/10000 units (the server rounds half up to 4 decimals), or null. Arabic and Persian digits,
// U+066B and the Arabic comma fold as sanitizeMoneyInput folds them: "1,250" is grouping, "4,85" a decimal.
function _oldDebtRateE4(raw) {
  let text = normalizeDigitsAscii(raw).replace(/،/g, ',').replace(/٫/g, '.').trim();
  if (text.includes(',')) {
    text = text.includes('.') || /^\d{1,3}(,\d{3})+(\.\d*)?$/.test(text) ? text.split(',').join('') : text.replace(',', '.');
  }
  const m = /^(\d*)(?:\.(\d*))?$/.exec(text);
  if (!m || !(m[1] || m[2])) return null;
  const whole = m[1].replace(/^0+(?=\d)/, ''), digits = `${m[2] || ''}00000`;
  if (whole.length > 6) return null;
  return Number(whole || 0) * 10000 + Number(digits.slice(0, 4)) + (digits[4] >= '5' ? 1 : 0);
}

// The rate rounded as the server rounds it, or null: above 0.001, at most 1000 and not 1 (refused, never clamped).
function parseOldLydDebtRate(raw) {
  const e4 = _oldDebtRateE4(raw);
  return e4 === null || e4 <= 10 || e4 > 10000000 || e4 === 10000 ? null : e4 / 10000;
}

// round_half_up(lyd / rate) in exact integers: the server planner's (and _financial_legacy_lyd_due_minor's) formula.
function oldLydDebtPricedMinor(lydMinor, rate) {
  const e4 = Math.round(Number(rate) * 10000), num = 2 * lydMinor * 10000 + e4, den = 2 * e4;
  if (!(e4 > 0)) return 0;
  let q = Math.floor(num / den);
  if (q * den > num) q -= 1; else if ((q + 1) * den <= num) q += 1;  // exact, whatever the float division rounded to
  return q;
}

// ------------------------------------------ the plan (local mode; the same plan as the server's)

function _oldDebtReceiptLabel(receipt, rid) {
  for (const key of ['serialNumber', 'finalReceiptNo', 'tempReceiptNo']) {
    const value = String(receipt?.[key] || '').trim();
    if (value) return value.slice(0, 80);
  }
  return rid;
}

function _oldDebtRows(map) {
  return [...map.entries()].filter(([, amount]) => amount > 0).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([receiptId, amount]) => ({ receiptId, amountUSD: amount / 100 }));
}

function _oldDebtWithHistory(plan, changes, actorName, nowIso) {
  const history = Array.isArray(plan.editHistory) ? [...plan.editHistory] : [];
  history.push({ editedAt: nowIso, editedBy: actorName || 'System', changes });
  return Object.assign(plan, { editHistory: history, editCount: history.length, lastUpdated: nowIso });
}

// Pure, as the server's plan_legacy_lyd_debt: { plan (the ad to write; null for a review, or a price still
// without its rate), quote }. Order: an explicit cannot_book release; review when the ad has a paid row on the
// debt's receipt (an old stamp, never the debt's receipt); release when the receipt is closed; review when the
// amount is $0, missing or a Paid baseline; release when paid rows plus company money cover it; price otherwise,
// capped at the unfunded amount. reclassifyPaid / applyStop stand in for the server's settle conversion and stop.
// unassignedCompanyMinor: the receipt's company coverage no ad holds; the record takes it first, as a company row.
function planLocalOldLydDebt(ad, receipt, { rate = null, cannotBook = false, reason = '', actorName = '', nowIso = '',
  reclassifyPaid = _oldDebtLocalPaid, applyStop = _oldDebtLocalReplanStop, unassignedCompanyMinor = 0 } = {}) {
  let rateE4 = null;
  if (rate !== null && rate !== undefined) {
    const parsed = parseOldLydDebtRate(String(rate));
    if (parsed === null) throw _oldDebtError(400, OLD_DEBT_TEXT.rate);
    rateE4 = Math.round(parsed * 10000);
  }
  const rid = getAdUnpricedLydDebtReceiptId(ad);
  if (!rid) throw _oldDebtError(409, OLD_DEBT_TEXT.none);
  const sum = map => [...map.values()].reduce((total, amount) => total + amount, 0);
  const lyd = _localFundingMinor(ad.dueAmountToUseLYD);
  const held = receipt && !receipt._deleted ? receipt : null;
  const closed = !held || ['Canceled', 'Lost', 'Destroyed'].includes(String(held.status || '')) || String(held.deliveryStatus || '') === 'Canceled';
  const paid = !closed && (String(held.status || '') === 'Paid' || held.isPaid === true);
  const company = sum(_oldLydRowsMap(ad.companyFundingAllocations)) + _localFundingMinor(ad.companyDirectCoverageUSD);
  const method = String(ad.collectionMethod || '');
  let paidRaw = ad.receiptAllocations;
  if (method === 'driver' && !(Array.isArray(paidRaw) && paidRaw.length)) paidRaw = ad.mergedPaidAllocations;  // older Driver rows
  const paidRows = _oldLydRowsMap(paidRaw);
  const base = ad.stopAllocationBaseline && typeof ad.stopAllocationBaseline === 'object' && !Array.isArray(ad.stopAllocationBaseline)
    ? ad.stopAllocationBaseline : null;
  let target, funded, stamp = (paidRows.get(rid) || 0) > 0, settledBase = false;
  if (base) {  // measured against the ad's ORIGINAL funding, as the stop that froze it was
    const basePaid = _oldLydRowsMap(base.receipt);
    target = _localFundingMinor(ad.amountUSD);
    funded = sum(basePaid) + sum(_oldLydRowsMap(base.due)) + company
      + (String(base.dueLegacyReceiptId || rid) === rid ? 0 : _localFundingMinor(base.dueLegacy));
    stamp = stamp || (basePaid.get(rid) || 0) > 0;
    settledBase = !!base.paymentStatus && getAdPaymentState({ paymentStatus: base.paymentStatus }) === 'paid';
  } else {
    target = _localFundingMinor(ad.spentUSD !== undefined && ad.spentUSD !== null ? ad.spentUSD : ad.amountUSD);
    funded = sum(paidRows) + company;
  }
  const unfunded = target - funded;
  const receiptRate = held && _oldLydRateTrusted(held.exchangeRate) ? Number(String(held.exchangeRate).trim()) : null;
  const quote = {
    action: 'price', releaseReason: null, reviewReason: null, receiptId: rid, receiptLabel: _oldDebtReceiptLabel(held, rid),
    receiptVisible: true, receiptPaid: held ? paid : null, receiptRate, lydMinor: lyd, exchangeRate: null, pricedMinorUSD: null,
    recordMinorUSD: 0, companyMinorUSD: 0, recordedAs: null, capped: false, rateMismatch: false, budgetWillChange: false,
    budgetAfterEditMinorUSD: null, cannotBookAllowed: false
  };
  let release = cannotBook ? 'cannot_book' : null, review = null;
  if (!release) {
    if (stamp) review = 'receipt_unknown';
    else if (closed) release = 'receipt_closed';
    else if (target <= 0 || settledBase) review = 'amount_unknown';
    else if (unfunded <= 0) release = 'already_funded';
  }
  let plan = { ...ad, dueAmountToUseLYD: 0 };
  const lydText = `${_oldDebtMinorText(lyd)} LYD`;
  if (release) {
    Object.assign(quote, { action: 'release', releaseReason: release });
    if (method === 'in_shop' && String(ad.receiptId || '') === rid) plan.receiptId = '';  // as a receipt cancel does; a Driver link stays
    const changes = [{ field: 'Old LYD Debt', from: lydText, to: '0.00 LYD' }];
    if (release === 'cannot_book') changes.push({ field: 'Old LYD Debt Release Reason', from: '—', to: reason });
    return { plan: _oldDebtWithHistory(plan, changes, actorName, nowIso), quote };
  }
  if (review) return { plan: null, quote: Object.assign(quote, { action: 'review', reviewReason: review }) };
  const recordedAs = base ? 'stopBaseline' : paid ? 'paid' : 'due';
  quote.recordedAs = recordedAs;
  if (rateE4 === null) return { plan: null, quote };
  const priced = oldLydDebtPricedMinor(lyd, rateE4 / 10000);
  if (priced <= 0) throw _oldDebtError(409, OLD_DEBT_TEXT.cent);
  const record = Math.min(priced, unfunded);
  Object.assign(quote, { exchangeRate: rateE4 / 10000, pricedMinorUSD: priced, recordMinorUSD: record, capped: priced > unfunded });
  const receiptE8 = receiptRate === null ? 0 : Math.round(receiptRate * 1e8);
  quote.rateMismatch = receiptRate !== null && 5 * Math.abs(rateE4 * 10000 - receiptE8) > receiptE8;  // more than 20% off
  if (base) {
    const due = _oldLydRowsMap(base.due);
    due.set(rid, (due.get(rid) || 0) + record);
    plan.stopAllocationBaseline = { ...base, due: _oldDebtRows(due) };
    // The live rows are re-planned from the new baseline at the stored spend in this same write (A2).
    const replanned = applyStop(plan, _localFundingMinor(ad.spentUSD !== undefined && ad.spentUSD !== null ? ad.spentUSD : ad.amountUSD));
    if (sum(_oldLydRowsMap(replanned.companyFundingAllocations)) + _localFundingMinor(replanned.companyDirectCoverageUSD) !== company) {
      throw _oldDebtError(409, 'Conflict: ad funding has changed');
    }
    replanned.status = String(ad.status || replanned.status || '');
    if ('stoppedAt' in ad) replanned.stoppedAt = ad.stoppedAt; else delete replanned.stoppedAt;  // no new stop
    plan = replanned;
  } else {
    plan.dueAllocations = [{ receiptId: rid, amountUSD: record / 100 }];
    plan.dueAmountToUseUSD = record / 100;
    plan.receiptAllocations = _oldDebtRows(paidRows);
    if (method === 'driver') {
      plan.mergedPaidAllocations = plan.receiptAllocations.map(row => ({ ...row }));
      plan.hasMergedPaidFunds = plan.receiptAllocations.length > 0;
    }
    if (recordedAs === 'due' && method === 'in_shop' && !_OLD_DEBT_TERMINAL.includes(String(ad.status || ''))
        && sum(paidRows) + record + company < _localFundingMinor(ad.amountUSD)) {
      // The next ordinary edit re-derives an In-Shop budget from its funding.
      Object.assign(quote, { budgetWillChange: true, budgetAfterEditMinorUSD: sum(paidRows) + record + company });
    }
  }
  const liveDue = _oldLydRowsMap(plan.dueAllocations).get(rid) || 0;
  if (unassignedCompanyMinor > 0 && liveDue > 0) plan = _oldDebtLandCoverage(plan, rid, Math.min(unassignedCompanyMinor, liveDue), quote);
  if (paid) plan = reclassifyPaid(plan, rid) || plan;
  let to = `${lydText} ÷ ${_oldDebtRateText(rateE4)} = ${_oldDebtMinorText(priced)} USD`;
  if (record !== priced) to += `; ${_oldDebtMinorText(record)} USD recorded`;
  if (quote.companyMinorUSD) to += `; ${_oldDebtMinorText(quote.companyMinorUSD)} USD covered by the company`;
  return { plan: _oldDebtWithHistory(plan, [{ field: 'Old LYD Debt', from: lydText, to }], actorName, nowIso), quote };
}

// The server's plan_company_debt_coverage on this ad alone (its due path): `moved` cents of the due row become a
// company row, and a stop baseline's due row gives up the same cents so no later stop charges the customer for them.
function _oldDebtLandCoverage(plan, rid, moved, quote) {
  const sum = map => [...map.values()].reduce((total, amount) => total + amount, 0);
  const due = _oldLydRowsMap(plan.dueAllocations), company = _oldLydRowsMap(plan.companyFundingAllocations);
  due.set(rid, (due.get(rid) || 0) - moved);
  company.set(rid, (company.get(rid) || 0) + moved);
  const next = {
    ...plan, dueAllocations: _oldDebtRows(due), companyFundingAllocations: _oldDebtRows(company), dueAmountToUseUSD: sum(due) / 100,
    dueAmountToUseLYD: 0, customerDueUSD: sum(due) / 100, companyFundedUSD: sum(company) / 100
  };
  const base = plan.stopAllocationBaseline;
  if (base && typeof base === 'object' && !Array.isArray(base)) {
    const baseDue = _oldLydRowsMap(base.due);
    baseDue.set(rid, (baseDue.get(rid) || 0) - Math.min(baseDue.get(rid) || 0, moved));
    next.stopAllocationBaseline = { ...base, due: _oldDebtRows(baseDue) };
  }
  quote.companyMinorUSD = moved;
  return next;
}

// The receipt's company coverage no ad's company row holds yet (server: unassigned_coverage_minor); junk reads 0.
function _oldDebtUnassignedCoverage(receipt, rid) {
  if (!receipt || receipt.companyCoveredUSD === undefined || receipt.companyCoveredUSD === null || !rid) return 0;
  try {
    let assigned = 0;
    for (const row of state.ads || []) {
      if (row && !row._deleted && String(row.recordType || '') !== 'receipt') assigned += _oldLydRowsMap(row.companyFundingAllocations).get(rid) || 0;
    }
    return Math.max(_localFundingMinor(receipt.companyCoveredUSD) - assigned, 0);
  } catch (_) {
    return 0;
  }
}

// The settle conversion for a debt receipt that is already Paid (the server's reclassify): the plan stands in for
// this ad while the local settle planner runs, and the live list is put back whatever happens, so a receipt
// without room (the planner throws) changes nothing.
function _oldDebtLocalPaid(plan, rid) {
  const index = (state.ads || []).findIndex(row => row && String(row.id) === String(plan.id));
  if (index === -1) return plan;
  const live = state.ads[index];
  // Another ad's unpriced old debt counts as $0 here, as on the server (its reclassify plans this ad alone); the
  // settle planner otherwise throws on that ad's missing rate and neither debt could ever be priced or released.
  const held = [];
  state.ads.forEach((row, at) => {
    if (at !== index && row && !row._deleted && getAdUnpricedLydDebtReceiptId(row)) held.push([at, row]);
  });
  state.ads[index] = plan;
  for (const [at, row] of held) state.ads[at] = { ...row, dueAmountToUseLYD: 0 };
  try {
    return planLocalReceiptPaidAdUpdates(rid).find(item => item.index === index)?.data || plan;
  } finally {
    state.ads[index] = live;
    for (const [at, row] of held) state.ads[at] = row;
  }
}

// A local stop sets every live row to its baseline share at spent / pool (16-actions-io.js); the new baseline due
// row is planned the same way, so the stored spend draws on the priced debt now, never only at the next stop.
function _oldDebtLocalReplanStop(plan, spentMinor) {
  const base = plan.stopAllocationBaseline || {};
  const paid = _oldLydRowsMap(base.receipt), due = _oldLydRowsMap(base.due);
  const pool = [...paid.values(), ...due.values()].reduce((total, amount) => total + amount, 0);
  const share = pool > 0 ? Math.min(spentMinor / pool, 1) : 0;
  const rows = map => [...map.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([receiptId, amount]) => ({ receiptId, amountUSD: Math.round(amount * share) / 100 }));
  const next = { ...plan, receiptAllocations: rows(paid), dueAllocations: rows(due), dueAmountToUseLYD: 0 };
  next.dueAmountToUseUSD = next.dueAllocations.reduce((total, row) => total + Math.round(row.amountUSD * 100), 0) / 100;
  if (getAdPaymentState(next) === 'not_paid' && String(next.collectionMethod || '') === 'driver') {
    next.mergedPaidAllocations = next.receiptAllocations.map(row => ({ ...row }));
  }
  return next;
}

// Local receipt room, read as the server's validators read it. The debt receipt's free amount counts this ad's own
// old figure back (the readers priced it at the receipt's rate); a re-planned paid row that grows needs its room.
function _oldDebtLocalCapacity(ad, plan, receipt) {
  const rid = getAdUnpricedLydDebtReceiptId(ad), driver = String(ad.collectionMethod || '') === 'driver';
  if (String(receipt?.customerId || '') !== String(ad.customerId || '')) {
    throw _oldDebtError(400, driver ? 'Linked delivery receipt belongs to another customer' : 'Linked In Shop receipt belongs to another customer');
  }
  // One pot: a company row the price lands draws on the receipt like its other rows (server: the combined check and
  // _refuse_overcommitted_receipt). A Paid receipt's paid row alone is checked by the settle planner.
  const paidReceipt = getReceiptPaymentState(receipt) === 'paid';
  const rowsOn = row => ['receiptAllocations', 'dueAllocations', 'companyFundingAllocations']
    .reduce((total, key) => total + (_oldLydRowsMap(row[key]).get(rid) || 0), 0);
  const landed = (_oldLydRowsMap(plan.companyFundingAllocations).get(rid) || 0) - (_oldLydRowsMap(ad.companyFundingAllocations).get(rid) || 0);
  if (!paidReceipt || landed > 0) {
    const usage = getDeliveryReceiptDueUsage(receipt);
    const out = (Array.isArray(receipt.transfers) ? receipt.transfers : []).reduce((total, row) => total + (Number(row?.amountUSD) || 0), 0);
    const own = getAdLegacyDueMirrorUSD(ad, rid, receipt.exchangeRate || state.defaultExchangeRate || 1);
    const covered = paidReceipt ? Math.max(parseFloat(receipt.companyCoveredUSD) || 0, 0) : 0;  // a settled pot counts the company's share
    const free = Math.round((usage.totalDueUSD + covered - usage.usedDueUSD - (usage.usedCompanyUSD || 0) - out + own) * 100);
    if (rowsOn(plan) - rowsOn(ad) > free) {
      throw _oldDebtError(409, landed > 0 ? `Insufficient balance on receipt ${rid}`
        : driver ? 'Insufficient delivery due credit' : 'Insufficient In Shop receipt balance');
    }
  }
  let beforeRaw = ad.receiptAllocations;
  if (driver && !(Array.isArray(beforeRaw) && beforeRaw.length)) beforeRaw = ad.mergedPaidAllocations;
  const before = _oldLydRowsMap(beforeRaw);
  for (const [id, amount] of _oldLydRowsMap(plan.receiptAllocations)) {
    const grows = amount - (before.get(id) || 0);
    if (grows <= 0 || id === rid) continue;
    const held = (state.receipts || []).find(row => row && !row._deleted && String(row.id) === id);
    if (!held || grows > Math.round((getReceiptUsageStats(held).remainingUSD || 0) * 100)) {
      throw _oldDebtError(409, `Insufficient balance on receipt ${id}`);
    }
  }
}

function _oldDebtMayRelease() {
  return can('ads', 'edit') && can('receipts', 'edit');
}

// The local quote: the refusals the route raises before its plan, the plan, and a price's receipt-room check.
function _oldDebtLocalQuote(ad, { rate = null, cannotBook = false, reason = '' } = {}) {
  if (rate !== null && rate !== undefined && parseOldLydDebtRate(String(rate)) === null) throw _oldDebtError(400, OLD_DEBT_TEXT.rate);
  if (cannotBook && !_oldDebtMayRelease()) throw _oldDebtError(403, OLD_DEBT_TEXT.forbidden);
  const rid = getAdUnpricedLydDebtReceiptId(ad);
  if (rid && ['Full', 'Partial'].includes(String(ad.refundType || ''))) throw _oldDebtError(409, OLD_DEBT_TEXT.refund);
  const receipt = rid ? (state.receipts || []).find(row => row && String(row.id) === rid) || null : null;
  const { plan, quote } = planLocalOldLydDebt(ad, receipt, {
    rate, cannotBook, reason, actorName: state.currentUser?.name || '', nowIso: new Date().toISOString(),
    unassignedCompanyMinor: _oldDebtUnassignedCoverage(receipt && !receipt._deleted ? receipt : null, rid)
  });
  quote.cannotBookAllowed = _oldDebtMayRelease();
  if (plan && quote.action === 'price') _oldDebtLocalCapacity(ad, plan, receipt);
  return { plan, quote };
}

// Local mode's commit: the route's refusals, one write through updateRecord, and a local audit row.
// expectedCompanyMinorUSD is the company share the confirm showed (none named reads 0), checked like the record.
async function applyLocalOldLydDebt(ad, { rate = null, cannotBook = false, reason = '', expectedRecordMinorUSD = null, expectedCompanyMinorUSD = 0,
  acknowledgeCapped = false } = {}) {
  const text = String(reason || '').trim().slice(0, 500);
  if (cannotBook && !text) throw _oldDebtError(400, OLD_DEBT_TEXT.reason);
  const { plan, quote } = _oldDebtLocalQuote(ad, { rate, cannotBook, reason: text });
  if (quote.action === 'review') throw _oldDebtError(409, OLD_DEBT_TEXT.review);
  if (!plan) throw _oldDebtError(400, OLD_DEBT_TEXT.rate);
  if (Number(expectedRecordMinorUSD) !== quote.recordMinorUSD || Number(expectedCompanyMinorUSD || 0) !== quote.companyMinorUSD) {
    throw _oldDebtError(409, OLD_DEBT_TEXT.changed);
  }
  if (quote.capped && !acknowledgeCapped) throw _oldDebtError(409, OLD_DEBT_TEXT.capped);
  delete plan._lastModified;
  if (!await updateRecord(state.ads, ad.id, plan, ad._lastModified)) throw _oldDebtError(409, 'Conflict: ad has changed');
  const saved = (state.ads || []).find(row => row && String(row.id) === String(ad.id)) || null;
  if (saved && saved._legacyRowless) {  // its stored row has funding rows now
    delete saved._legacyRowless;
    markCollectionDirty('ads');
  }
  addLog('update', 'ad', ad.id, quote.action === 'price' ? 'Old LYD debt priced' : 'Old LYD debt released', {
    lydMinor: quote.lydMinor, exchangeRate: quote.exchangeRate, pricedMinorUSD: quote.pricedMinorUSD, recordMinorUSD: quote.recordMinorUSD,
    companyMinorUSD: quote.companyMinorUSD, receiptId: quote.receiptId, recordedAs: quote.recordedAs, releaseReason: quote.releaseReason, capped: quote.capped,
    ...(cannotBook ? { reason: text } : {})
  });
  return { committed: true, quote, ad: saved, replayed: false };
}

// ------------------------------------------ the server

async function apiLegacyLydDebt(adId, payload) {
  const safeAdId = String(adId || '');
  if (!Security.isValidRecordId(safeAdId)) throw new Error('Invalid ad id');
  const identity = getServerSessionIdentity();
  const response = await apiJson(`/api/ads/${encodeURIComponent(safeAdId)}/legacy-lyd-debt?include_media=false`, {
    method: 'POST',
    body: payload
  }, { timeoutMs: TIME_CONSTANTS.API_TIMEOUT_LONG_MS });
  if (serverSessionIdentityChanged(identity)) throw makeSessionChangedError();
  const quote = response && typeof response === 'object' && !Array.isArray(response) ? response.quote : null;
  if (!quote || typeof quote !== 'object' || Array.isArray(quote) || !['price', 'release', 'review'].includes(quote.action)
      || !Number.isSafeInteger(quote.lydMinor) || !Number.isSafeInteger(quote.recordMinorUSD) || quote.recordMinorUSD < 0) {
    throw Object.assign(new Error('Invalid old debt response'), { code: 'INVALID_ENTITY_RESPONSE' });
  }
  let ad = null;
  if (response.committed === true) {
    ad = validateServerEntityResponse('ads', response.ad, 'legacyLydDebt.ad');
    ad.data = mergeMutationInlineMedia('ads', ad.data, (state.ads || []).find(row => row && String(row.id) === safeAdId));
  }
  return { committed: response.committed === true, quote, ad, replayed: response.replayed === true };
}

// One question, to the server (or, in local mode, the same plan on this device), on the version the dialog opened on.
async function _oldDebtCall(ad, version, body) {
  if (isServerModeEnabled()) {
    const result = await apiLegacyLydDebt(ad.id, { ...body, expectedLastModified: version });
    if (result.committed) applyValidatedServerEntityBatch([{ collection: 'ads', entity: result.ad }], 'oldLydDebt');
    return result;
  }
  if (Number.isFinite(version) && Number(ad._lastModified) !== version) throw _oldDebtError(409, 'Conflict: ad has changed');
  const options = { rate: body.exchangeRate ?? null, cannotBook: body.releaseReason === 'cannot_book', reason: body.reason || '' };
  if (body.mode !== 'commit') return { committed: false, quote: _oldDebtLocalQuote(ad, options).quote };
  return applyLocalOldLydDebt(ad, { ...options, expectedRecordMinorUSD: body.expectedRecordMinorUSD,
    expectedCompanyMinorUSD: body.expectedCompanyMinorUSD, acknowledgeCapped: body.acknowledgeCapped === true });
}

// ------------------------------------------ the dialog's words

// The receipt as the quote may show it: a person without access to it gets neutral words (A7).
function _oldDebtWords(quote) {
  const label = quote.receiptVisible === false ? '' : String(quote.receiptLabel || '');
  const shown = label ? codePiece(label) : '';
  return {
    label: shown, lyd: fmtLyd(quote.lydMinor / 100),
    onReceipt: shown ? _oldDebtT(` on receipt ${shown}`, ` على الوصل ${shown}`) : _oldDebtT(' on its receipt', ' على وصله')
  };
}

function _oldDebtPromptText(quote) {
  const { label, lyd, onReceipt } = _oldDebtWords(quote);
  const lines = [
    _oldDebtT("Set the old debt's exchange rate", 'تحديد سعر صرف الدين القديم'),
    _oldDebtT(`This ad owes ${lyd}${onReceipt}, recorded before the app kept dollars.`, `على هذا الإعلان ${lyd}${onReceipt}، سُجّلت قبل أن يحفظ التطبيق المبالغ بالدولار.`),
    _oldDebtT('Enter the rate it was recorded at, in LYD for 1 USD. The debt is converted once and kept in dollars.', 'أدخل السعر الذي سُجّلت به، بالدينار لكل 1 دولار. يُحوَّل الدين مرة واحدة ويُحفظ بالدولار.')
  ];
  if (quote.receiptRate != null && label) {
    lines.push(_oldDebtT(`Receipt ${label} is recorded at ${Number(quote.receiptRate)}.`, `الوصل ${label} مسجّل بسعر ${Number(quote.receiptRate)}.`));
  }
  return lines.join('\n');
}

function _oldDebtPriceText(quote) {
  const { label, lyd, onReceipt } = _oldDebtWords(quote);
  const priced = fmtUsd(quote.pricedMinorUSD / 100), record = fmtUsd(quote.recordMinorUSD / 100);
  const rate = _oldDebtRateText(Math.round(quote.exchangeRate * 10000));
  const lines = [_oldDebtT('Record this old debt?', 'تسجيل هذا الدين القديم؟'), _oldDebtT(`${lyd} at ${rate} = ${priced}.`, `${lyd} بسعر ${rate} = ${priced}.`)];
  if (quote.capped) {
    lines.push(_oldDebtT(`That is more than this ad still owes, so the rate may be wrong. Only ${record} will be recorded.`, `هذا أكثر مما بقي على الإعلان، فربما السعر خاطئ. سيُسجَّل ${record} فقط.`));
  }
  if (quote.rateMismatch && label) {
    lines.push(_oldDebtT(`This rate is far from receipt ${label}'s rate (${Number(quote.receiptRate)}). Check it before saving.`, `هذا السعر بعيد عن سعر الوصل ${label} (${Number(quote.receiptRate)}). تحقق منه قبل الحفظ.`));
  }
  if (quote.budgetWillChange) {
    const after = fmtUsd(quote.budgetAfterEditMinorUSD / 100);
    lines.push(_oldDebtT(`The next edit of this ad will set its budget to ${after}.`, `عند تعديل هذا الإعلان لاحقاً تصبح ميزانيته ${after}.`));
  }
  const company = Math.max(Number(quote.companyMinorUSD) || 0, 0);
  if (company > 0) {
    const covered = fmtUsd(company / 100);
    lines.push(_oldDebtT(`${covered} of it was already covered by the company, so that part is recorded as company money.`, `غطّت الشركة ${covered} منه من قبل، فيُسجَّل هذا الجزء من أموال الشركة.`));
  }
  const rest = company > 0;
  if (quote.recordedAs === 'stopBaseline') {
    lines.push(_oldDebtT("It is added to this stopped ad's original funding, and its balances are updated now.", 'يُضاف إلى التمويل الأصلي لهذا الإعلان المتوقف، وتُحدَّث أرصدته الآن.'));
  } else if (quote.recordMinorUSD > company) {
    // A7: without access to the receipt, a paid and an unpaid receipt read the same.
    if (!label || quote.receiptVisible === false || quote.recordedAs === 'receipt') {
      lines.push(rest ? _oldDebtT('The rest is recorded on its receipt.', 'ويُسجَّل الباقي على وصله.') : _oldDebtT('It is recorded on its receipt.', 'يُسجَّل على وصله.'));
    } else if (quote.recordedAs === 'paid') {
      lines.push(rest
        ? _oldDebtT(`The rest is recorded as paid from receipt ${label}, which is already paid.`, `ويُسجَّل الباقي مدفوعاً من الوصل ${label} لأنه مدفوع.`)
        : _oldDebtT(`Receipt ${label} is already paid, so it is recorded as paid from that receipt.`, `الوصل ${label} مدفوع، لذا يُسجَّل مدفوعاً منه.`));
    } else {
      lines.push(rest ? _oldDebtT(`The rest becomes a dollar debt${onReceipt}.`, `ويصبح الباقي ديناً بالدولار${onReceipt}.`) : _oldDebtT(`It becomes a dollar debt${onReceipt}.`, `يصبح ديناً بالدولار${onReceipt}.`));
    }
  }
  return lines.join('\n');
}

function _oldDebtReleaseText(quote) {
  const { label, lyd } = _oldDebtWords(quote);
  return [
    _oldDebtT('Release the old debt?', 'إسقاط الدين القديم؟'),
    quote.releaseReason === 'already_funded'
      ? _oldDebtT(`This ad's other funding already covers its spend, so its old debt of ${lyd} is no longer owed.`, `تمويل هذا الإعلان الآخر يغطي مصروفه، فلم يعد دينه القديم (${lyd}) مستحقاً.`)
      : _oldDebtT(`${label ? `Receipt ${label}` : 'The receipt'} for this ad's old debt of ${lyd} is canceled, so nothing of it is owed.`, `${label ? `الوصل ${label} الخاص بالدين القديم` : 'وصل الدين القديم'} لهذا الإعلان (${lyd}) ملغى، فلا شيء منه مستحق.`),
    _oldDebtT("The old figure stays in the ad's history.", 'يبقى المبلغ القديم في سجل الإعلان.')
  ].join('\n');
}

function _oldDebtReviewText(quote) {
  const { lyd } = _oldDebtWords(quote);
  return quote.reviewReason === 'amount_unknown'
    ? _oldDebtT(`This ad's amount is $0 or unknown, so its old debt of ${lyd} cannot be measured or recorded.`, `مبلغ هذا الإعلان صفر أو غير معروف، فلا يمكن قياس دينه القديم (${lyd}) أو تسجيله.`)
    : _oldDebtT(`This ad's old debt of ${lyd} names a receipt the ad already paid from, so its real receipt is unknown and it cannot be recorded.`, `الدين القديم لهذا الإعلان (${lyd}) يشير إلى وصل دفع منه الإعلان من قبل، فوصله الحقيقي غير معروف ولا يمكن تسجيله.`);
}

function _oldDebtFailureText(error, quote = null) {
  if (_isConnectionFailure(error)) {
    return _oldDebtT('The server did not answer, so the old debt may have been saved. Refresh the data and check the ad.', 'لم يرد الخادم، فربما حُفظ الدين القديم. حدّث البيانات وراجع الإعلان.');
  }
  const raw = String(error?.message || '');
  if (/insufficient/i.test(raw)) {
    const label = quote ? _oldDebtWords(quote).label : '';
    return _oldDebtT(`${label ? `Receipt ${label}` : 'Its receipt'} does not have enough balance left for this old debt.`, `${label ? `الوصل ${label}` : 'وصله'} لا يملك رصيداً كافياً لهذا الدين القديم.`);
  }
  if (error?.status === 409) {
    return describe409(error, _oldDebtT('This ad changed on another device. Refresh the data, then try again.', 'تم تغيير هذا الإعلان من مستخدم آخر. حدّث البيانات ثم أعد المحاولة.'));
  }
  if (error?.status === 403 && /^forbidden$/i.test(raw.trim())) return _oldDebtT("You don't have permission for this action.", 'ليس لديك صلاحية لهذا الإجراء.');
  const text = _serverRefusalText(raw);
  return state.language === 'ar' && !/[؀-ۿ]/.test(text) ? 'تعذر حفظ الدين القديم.' : (text || 'The old debt could not be saved.');
}

function _oldDebtCannotText(quote, error) {
  const { lyd } = _oldDebtWords(quote);
  const reason = _oldDebtFailureText(error, quote);
  return _oldDebtT(`The old debt of ${lyd} cannot be recorded: ${reason}`, `لا يمكن تسجيل الدين القديم (${lyd}): ${reason}`);
}

function _oldDebtFailed(error, quote = null) {
  showNotification(_oldDebtT('Old Debt Not Saved', 'لم يُحفظ الدين القديم'), _oldDebtFailureText(error, quote), 'error');
  return false;
}

// ------------------------------------------ the dialog

// One save, with a fresh key: a commit is bound to the ad's version, so a lost answer and a second try never book twice.
async function _oldDebtCommit(call, quote, body) {
  let result;
  try {
    result = await call({ mode: 'commit', ...body, idempotencyKey: ensureOperationIdempotencyKey('', 'old-lyd-debt') });
  } catch (error) {
    if (!body.releaseReason && quote.cannotBookAllowed && _OLD_DEBT_UNBOOKABLE.test(String(error?.message || ''))) {
      return _oldDebtReleaseUnrecorded(call, quote, _oldDebtCannotText(quote, error));
    }
    return _oldDebtFailed(error, quote);
  }
  const saved = result.quote || quote;
  const { lyd, onReceipt } = _oldDebtWords(saved);
  if (saved.action === 'release') {
    showNotification(_oldDebtT('Old Debt Released', 'أُسقط الدين القديم'), _oldDebtT(`The old figure of ${lyd} was removed.`, `أُزيل المبلغ القديم ${lyd}.`), 'success');
    return 'release';
  }
  const record = fmtUsd(saved.recordMinorUSD / 100);
  showNotification(_oldDebtT('Old Debt Recorded', 'سُجّل الدين القديم'), _oldDebtT(`${record} is now recorded${onReceipt}.`, `سُجّل ${record}${onReceipt}.`), 'success');
  return 'price';
}

// A3: "Release without recording", for a debt that cannot be priced: an Admin, or someone who may edit both ads
// and receipts, types why; the figure leaves the ad's funding and stays in its history and the audit trail.
async function _oldDebtReleaseUnrecorded(call, quote, why) {
  if (!quote.cannotBookAllowed) {
    showNotification(_oldDebtT('Old Debt Not Saved', 'لم يُحفظ الدين القديم'), `${_serverRefusalText(OLD_DEBT_TEXT.review)} ${_serverRefusalText(OLD_DEBT_TEXT.forbidden)}`, 'error');
    return false;
  }
  const answer = await appPrompt([
    _oldDebtT('Release without recording?', 'إسقاط دون تسجيل؟'),
    why,
    _oldDebtT("Releasing removes the old figure from the ad's funding; it stays in the ad's history, and the ad's spend stays as unpaid debt without a receipt.", 'الإسقاط يزيل المبلغ القديم من تمويل الإعلان ويبقى في سجل الإعلان، ويبقى مصروف الإعلان ديناً غير مدفوع بلا وصل.'),
    _oldDebtT('Write why it cannot be recorded:', 'اكتب سبب تعذّر تسجيله:')
  ].join('\n'), '', _oldDebtT('Release without recording', 'إسقاط دون تسجيل'));
  if (answer === null) return false;
  const reason = String(answer).trim().slice(0, 500);
  if (!reason) {
    showNotification(_oldDebtT('Old Debt Not Saved', 'لم يُحفظ الدين القديم'), _serverRefusalText(OLD_DEBT_TEXT.reason), 'error');
    return false;
  }
  return _oldDebtCommit(call, quote, { releaseReason: 'cannot_book', reason, expectedRecordMinorUSD: 0 });
}

// The dialog: quote, ask the rate (or confirm a release), quote again, confirm with its warnings, save once.
// 'price' | 'release' once the ad changed, else false (Cancel, or a refusal whose toast it showed).
async function resolveAdOldLydDebtNow(adId, { force = false } = {}) {
  const live = () => (state.ads || []).find(row => row && !row._deleted && String(row.id) === String(adId));
  const ad = live();
  if (!ad || (!force && !getAdUnpricedLydDebtReceiptId(ad)) || !canActOnRecord('ads', 'edit', ad.createdBy || ad.creatorId)) return false;
  const version = Number(ad._lastModified);
  if (isServerModeEnabled() && (!Number.isSafeInteger(version) || version < 0)) {
    return _oldDebtFailed(new Error(_oldDebtT('This ad is missing its server version. Refresh and try again.', 'هذا الإعلان بلا رقم نسخة من الخادم. حدّث البيانات ثم أعد المحاولة.')));
  }
  const call = body => _oldDebtCall(live() || ad, version, body);
  let quote;
  try {
    quote = (await call({ mode: 'quote' })).quote;
  } catch (error) {
    return _oldDebtFailed(error);
  }
  if (quote.action === 'review') return _oldDebtReleaseUnrecorded(call, quote, _oldDebtReviewText(quote));
  if (quote.action === 'release') {
    return await appConfirm(_oldDebtReleaseText(quote), _oldDebtT('Release', 'إسقاط')) ? _oldDebtCommit(call, quote, { expectedRecordMinorUSD: 0 }) : false;
  }
  const typed = await appPrompt(_oldDebtPromptText(quote), '', _oldDebtT('Next', 'التالي'));
  if (typed === null) return false;
  const rate = parseOldLydDebtRate(typed);
  if (rate === null) {
    showNotification(_oldDebtT('Rate Not Saved', 'لم يُحفظ السعر'), _serverRefusalText(OLD_DEBT_TEXT.rate), 'error');
    return false;
  }
  let priced;
  try {
    priced = (await call({ mode: 'quote', exchangeRate: rate })).quote;
  } catch (error) {
    return quote.cannotBookAllowed && _OLD_DEBT_UNBOOKABLE.test(String(error?.message || ''))
      ? _oldDebtReleaseUnrecorded(call, quote, _oldDebtCannotText(quote, error))
      : _oldDebtFailed(error, quote);
  }
  if (priced.action !== 'price' || !(priced.recordMinorUSD > 0)) return _oldDebtFailed(_oldDebtError(409, OLD_DEBT_TEXT.changed), quote);
  if (!await appConfirm(_oldDebtPriceText(priced), _oldDebtT('Record debt', 'تسجيل الدين'))) return false;
  // The save carries the split the confirm showed: a company share that moved meanwhile is refused (R4), never re-split.
  return _oldDebtCommit(call, priced, { exchangeRate: rate, expectedRecordMinorUSD: priced.recordMinorUSD,
    expectedCompanyMinorUSD: Math.max(Number(priced.companyMinorUSD) || 0, 0), acknowledgeCapped: priced.capped === true });
}
// ADMIN BACKUP TOOLS (lazy, admin-tools.js): the data report export, the full server backup and the
// integrity check. Admin-only and used from Settings, so they left the startup bundle; the stubs with
// the old names (src/16-actions-io.js) load this bundle and call the *Now functions here.

async function exportDataNow() {
  const isAr = state.language === 'ar';
  // Local mode exports its whole workspace. Server mode exports only the loaded records (maybe stale or
  // permission-scoped); the online restore cannot write users, wallet ledger, subscriptions or audit history.
  if (!isCurrentUserAdmin()) {
    showNotification(
      state.language === 'ar' ? 'تم رفض الوصول' : 'Access Denied',
      state.language === 'ar' ? 'تصدير النسخة الاحتياطية الكاملة للمدير فقط' : 'Full backup export is Admin only',
      'error'
    );
    return;
  }
  const serverPartialSnapshot = isServerModeEnabled();
  if (serverPartialSnapshot) {
    const proceed = await appConfirm(
      state.language === 'ar'
        ? 'هذا تقرير جزئي من البيانات المحمّلة حالياً، وليس نسخة خادم قابلة للاستعادة. قد يكون قديماً أو ناقصاً، وتم حذف بيانات نظام الملابس للحفاظ على سلامة المخزون. استيراد ملفات الخادم معطّل ويتطلب صيانة خارج التطبيق. هل تريد المتابعة؟'
        : 'This is a PARTIAL report of data currently loaded on this device, not a restorable full-server backup. It may be stale or incomplete. The clothes domain is omitted to protect inventory integrity. Server-file import is disabled and requires an offline maintenance workflow. Continue?'
    );
    if (!proceed) return;
  }
  // Create secure export (no plaintext secrets)
  const exportState = JSON.parse(JSON.stringify(state));

  // Remove sensitive data from export
  if (exportState.users) {
    exportState.users = exportState.users.map(u => {
      const copy = { ...u };
      // Never export plaintext passwords (hashed credentials are OK for restore)
      delete copy.password;
      return copy;
    });
  }
  // Wallet/subscriptions are safe to export (no secrets), but keep the structure explicit
  if (!Array.isArray(exportState.walletTransactions)) exportState.walletTransactions = [];
  if (!Array.isArray(exportState.serviceSubscriptions)) exportState.serviceSubscriptions = [];
  if (exportState.cloudConfig) {
    exportState.cloudConfig = {
      ...exportState.cloudConfig,
      apiKey: undefined // Don't export API keys
    };
  }

  // Safety: export VISIBLE records only (do not export deleted/archived items).
  // This prevents "ghost" records from reappearing after restore.
  const countVisible = (arr) => (Array.isArray(arr) ? arr.filter(r => r && typeof r === 'object' && !r._deleted).length : 0);
  const countDeleted = (arr) => (Array.isArray(arr) ? arr.filter(r => r && typeof r === 'object' && !!r._deleted).length : 0);
  const filterVisible = (arr) => (Array.isArray(arr) ? arr.filter(r => r && typeof r === 'object' && !r._deleted) : []);

  const counts = {
    ads: { visible: countVisible(exportState.ads), deleted: countDeleted(exportState.ads) },
    receipts: { visible: countVisible(exportState.receipts), deleted: countDeleted(exportState.receipts) },
    customers: { visible: countVisible(exportState.customers), deleted: countDeleted(exportState.customers) },
    pages: { visible: countVisible(exportState.pages), deleted: countDeleted(exportState.pages) },
    users: { visible: countVisible(exportState.users), deleted: countDeleted(exportState.users) },
    exchangeRateHistory: { visible: countVisible(exportState.exchangeRateHistory), deleted: countDeleted(exportState.exchangeRateHistory) },
    logs: { visible: countVisible(exportState.logs), deleted: countDeleted(exportState.logs) },
    walletTransactions: { visible: countVisible(exportState.walletTransactions), deleted: countDeleted(exportState.walletTransactions) },
    serviceSubscriptions: { visible: countVisible(exportState.serviceSubscriptions), deleted: countDeleted(exportState.serviceSubscriptions) },
    clothesProducts: { visible: countVisible(exportState.clothesProducts), deleted: countDeleted(exportState.clothesProducts) },
    clothesShipments: { visible: countVisible(exportState.clothesShipments), deleted: countDeleted(exportState.clothesShipments) },
    clothesOrders: { visible: countVisible(exportState.clothesOrders), deleted: countDeleted(exportState.clothesOrders) },
    clothesSettings: { visible: countVisible(exportState.clothesSettings), deleted: countDeleted(exportState.clothesSettings) },
    adCampaignRequests: { visible: countVisible(exportState.adCampaignRequests), deleted: countDeleted(exportState.adCampaignRequests) }
  };

  exportState.ads = filterVisible(exportState.ads);
  exportState.receipts = filterVisible(exportState.receipts);
  exportState.customers = filterVisible(exportState.customers);
  exportState.pages = filterVisible(exportState.pages);
  exportState.users = filterVisible(exportState.users);
  exportState.exchangeRateHistory = filterVisible(exportState.exchangeRateHistory);
  exportState.logs = filterVisible(exportState.logs);
  if (Array.isArray(exportState.dollarPurchases)) exportState.dollarPurchases = filterVisible(exportState.dollarPurchases);
  exportState.walletTransactions = filterVisible(exportState.walletTransactions);
  exportState.serviceSubscriptions = filterVisible(exportState.serviceSubscriptions);
  exportState.clothesProducts = filterVisible(exportState.clothesProducts);
  exportState.clothesShipments = filterVisible(exportState.clothesShipments);
  exportState.clothesOrders = filterVisible(exportState.clothesOrders);
  exportState.clothesSettings = filterVisible(exportState.clothesSettings);
  exportState.adCampaignRequests = filterVisible(exportState.adCampaignRequests);
  if (serverPartialSnapshot) {
    // Orders, shipments and products are one inventory domain (clothesOrders is server-transaction controlled):
    // a partial export invites an unsafe restore, so server reports omit it all; local backups are unchanged.
    delete exportState.clothesProducts;
    delete exportState.clothesShipments;
    delete exportState.clothesOrders;
    delete exportState.clothesSettings;
    // Campaign review state is also server-controlled. A browser only has the
    // permission-scoped rows loaded for the signed-in user, so including it in
    // a server report could be mistaken for a complete, restorable snapshot.
    delete exportState.adCampaignRequests;
  }
  
  // Add export metadata
  const checksum = DataIntegrity.calculateChecksum(exportState);
  exportState._exportMetadata = {
    exportedAt: new Date().toISOString(),
    version: '3.0.1',
    source: isServerModeEnabled() ? 'server' : 'local',
    backupScope: serverPartialSnapshot ? 'client-cache-partial' : 'full-local',
    authoritative: !serverPartialSnapshot,
    restorableCollections: serverPartialSnapshot
      ? []
      : ['customers', 'pages', 'ads', 'receipts', 'exchangeRateHistory', 'clothesProducts', 'clothesShipments', 'clothesOrders', 'clothesSettings', 'adCampaignRequests'],
    nonRestorableCollections: serverPartialSnapshot
      ? ['customers', 'pages', 'ads', 'receipts', 'exchangeRateHistory', 'users', 'walletTransactions', 'serviceSubscriptions', 'logs', 'clothesProducts', 'clothesShipments', 'clothesOrders', 'clothesSettings', 'adCampaignRequests']
      : [],
    visibleOnly: true,
    counts,
    checksum
  };
  
  const dataStr = JSON.stringify(exportState);  // compact: photos are inline, a pretty-printed file can outgrow the import cap
  // Still handed over, never called a backup: the import refuses a file this large.
  const backupTooLargeToRestore = (typeof Blob === 'function' ? new Blob([dataStr]).size : dataStr.length) > LOCAL_BACKUP_MAX_BYTES;
  if (backupTooLargeToRestore) {
    showNotification(isAr ? 'النسخة كبيرة جداً' : 'Backup too large', isAr ? 'الملف أكبر من الحد الذي يقبله الاستيراد. قلّل الصور أو استخدم نسخة الخادم.' : 'This file is bigger than the import limit. Reduce photos or use the server backup.', 'warning');
  }

  // In-app browsers and the packaged app cannot download blobs AT ALL: warn BEFORE trying, keep the
  // local auto-backup, offer the clipboard, and never claim success or silence the reminder here.
  if (cannotPrintOrDownload()) {
    createAutoBackup(STORAGE_CONFIG.AUTO_BACKUP_INTERVAL);
    const isAr = state.language === 'ar';
    const wantsCopy = typeof copyTextToClipboard === 'function' && await appConfirm(
      `${inAppLimitationText('download')}\n\n${isAr ? 'هل تريد نسخ النسخة الاحتياطية إلى الحافظة بدلاً من ذلك؟' : 'Copy the backup to the clipboard instead?'}`
    );
    if (wantsCopy) {
      copyTextToClipboard(dataStr).then((ok) => {
        showNotification(
          ok ? (isAr ? 'تم النسخ' : 'Copied') : (isAr ? 'فشل النسخ' : 'Copy failed'),
          ok
            ? (isAr ? 'تم نسخ النسخة الاحتياطية إلى الحافظة — الصقها في ملف واحفظها في مكان آمن.' : 'Backup copied to the clipboard — paste it into a file and keep it somewhere safe.')
            : (isAr ? 'تعذّر النسخ إلى الحافظة. افتح الصفحة في متصفحك الحقيقي لتنزيل الملف.' : 'Could not copy to the clipboard. Open this page in your real browser to download the file.'),
          ok ? 'success' : 'error'
        );
      });
    } else {
      notifyInAppBrowserLimitation('download');
    }
    addAuditLog('Export', 'system', 'Backup export not attempted: in-app browser cannot download files (clipboard offered)');
    return;
  }

  const dataBlob = new Blob([dataStr], { type: 'application/json' });
  const url = URL.createObjectURL(dataBlob);
  const link = document.createElement('a');
  link.href = url;
  link.download = `${serverPartialSnapshot ? 'albayan-server-partial-snapshot' : 'albayan-backup'}-${getTodayDateString()}.json`;
  // Append before click: Firefox for Android ignores clicks on detached anchors.
  document.body.appendChild(link);
  link.click();
  // iOS Safari fetches a blob: URL for an <a download> asynchronously, AFTER
  // the click task returns; revoking in the same tick silently cancels the
  // download. Keep the click synchronous (user gesture) but defer the cleanup.
  setTimeout(() => {
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  }, 2000);
  
  // Refresh the rolling auto-backup only once it is a day old (not a full copy per export)
  createAutoBackup(STORAGE_CONFIG.AUTO_BACKUP_INTERVAL);

  // Silences the local-mode "export a backup" durability reminder for 5 days
  // (see maybeShowLocalDataDurabilityReminder in 17-init.js).
  if (!serverPartialSnapshot && !backupTooLargeToRestore && typeof albayanNoteBackupExported === 'function') {
    albayanNoteBackupExported();
  }

  if (backupTooLargeToRestore && !serverPartialSnapshot) {
    addAuditLog('Export', 'system', 'Local data exported, but the file is above the import limit and cannot be restored');
    showNotification(
      state.language === 'ar' ? 'تم التصدير، لكنه ليس نسخة احتياطية' : 'Exported, but not a usable backup',
      state.language === 'ar' ? 'الملف أكبر من 200 ميغابايت ولن يقبله الاستيراد. قلّل الصور ثم صدّر مرة أخرى.' : 'The file is over 200MB and the import will refuse it. Reduce photos, then export again.',
      'warning'
    );
    return;
  }
  addAuditLog('Export', 'system', serverPartialSnapshot ? 'Partial client snapshot exported' : 'Local backup exported successfully');
  showNotification(
    state.language === 'ar' ? 'تم التصدير' : 'Exported',
    serverPartialSnapshot
      ? (state.language === 'ar' ? 'تم تصدير تقرير جزئي غير قابل للاستعادة. تم حذف بيانات الملابس، واستيراد الخادم يتطلب صيانة خارج التطبيق.' : 'Non-restorable partial report exported. Clothes data is omitted; server restore requires an offline maintenance workflow.')
      : (state.language === 'ar' ? 'تم تصدير النسخة المحلية بنجاح' : 'Local backup exported successfully'),
    serverPartialSnapshot ? 'warning' : 'success'
  );
}

let _dataIntegrityAuditInFlight = false;

// The owner's own complete copy: every server row, media included, streamed
// straight to disk. Deliberately a plain navigation, not an apiFetch: the
// request timeout would abort a several-hundred-MB download.
async function downloadFullServerBackupNow(button = null) {
  const isAr = state.language === 'ar';
  if (!isCurrentUserAdmin()) {
    showNotification(isAr ? 'غير مسموح' : 'Not Allowed', isAr ? 'النسخة الكاملة للمدير فقط.' : 'Only an administrator can download the full backup.', 'error');
    return;
  }
  if (!isServerModeEnabled()) {
    showNotification(isAr ? 'يتطلب الخادم' : 'Server required', isAr ? 'النسخة الكاملة تأتي من الخادم.' : 'The full backup comes from the server.', 'error');
    return;
  }
  // Packaged app buffers whole responses in memory, and FB/IG webviews cannot
  // download at all — both would fail confusingly on a huge file.
  if (cannotPrintOrDownload()) {
    if (typeof notifyInAppBrowserLimitation === 'function') notifyInAppBrowserLimitation('download');
    else showNotification(isAr ? 'افتح في المتصفح' : 'Open in a browser', isAr ? 'نزّل النسخة الكاملة من متصفح على الكمبيوتر.' : 'Download the full backup from a browser on a computer.', 'warning');
    return;
  }
  if (button) { button.disabled = true; button.setAttribute('aria-busy', 'true'); }
  try {
    const estimate = await apiFullBackupEstimate();
    const mb = Math.max(1, Math.round(Number(estimate?.approxDownloadBytes || 0) / (1024 * 1024)));
    const records = Number(estimate?.records || 0);
    const ok = await appConfirm(isAr
      ? `تنزيل نسخة كاملة؟\n\n${records} سجل، بحجم تقريبي ${mb} ميجابايت.\n\nالملف يحتوي أسماء العملاء وأرقامهم وصور الوصولات بدون تشفير — احفظه في مكان آمن ولا ترسله في محادثة.`
      : `Download the full backup?\n\n${records} records, roughly ${mb} MB.\n\nThe file contains customer names, phone numbers and receipt photos in the clear — keep it somewhere safe and do not send it in a chat.`);
    if (!ok) return;
    const link = document.createElement('a');
    link.href = `${getServerBaseUrl()}/api/admin/backup/full`;
    // Both attributes matter: an ERROR reply (rate limit, another backup
    // already running) is JSON with no attachment header, and without these
    // the browser would navigate the running app away and lose its state.
    link.download = 'albayan-full-backup.ndjson.gz';
    link.target = '_blank';
    link.rel = 'noopener';
    link.style.display = 'none';
    document.body.appendChild(link);
    link.click();
    setTimeout(() => { try { link.remove(); } catch (_) {} }, 60000);
    showNotification(
      isAr ? 'بدأ التنزيل' : 'Download started',
      isAr ? `قد يستغرق عدة دقائق (~${mb} ميجابايت). بدء التنزيل لا يعني اكتمال النسخة. احتفظ بالنسخة السابقة حتى يتم التحقق من الملف الجديد؛ إذا انقطع التنزيل فتجاهله وأعد المحاولة.` : `This can take several minutes (~${mb} MB). Starting is not proof of a complete backup. Keep your previous backup until the new file is checked; discard interrupted downloads and retry.`,
      'info'
    );
    addAuditLog('backup', 'full-backup', 'Requested a full server backup download', { resourceType: 'backup' });
  } catch (error) {
    const detail = (error?.payload && error.payload.detail) ? error.payload.detail : (error?.message || '');
    showNotification(isAr ? 'تعذر بدء النسخة' : 'Could not start the backup', String(detail) || (isAr ? 'حاول مرة أخرى.' : 'Please try again.'), 'error');
  } finally {
    if (button) { button.disabled = false; button.removeAttribute('aria-busy'); }
  }
}

async function runDataIntegrityAuditNow() {
  const isAr = state.language === 'ar';
  if (!isCurrentUserAdmin()) {
    showNotification(isAr ? 'غير مسموح' : 'Not Allowed', isAr ? 'هذا الفحص للمدير فقط.' : 'Only an administrator can run this check.', 'error');
    return;
  }
  if (!isServerModeEnabled()) {
    showNotification(isAr ? 'وضع محلي' : 'Local Mode', isAr ? 'فحص الخادم متاح عند الاتصال بالخادم.' : 'The server audit is available in server mode.', 'info');
    return;
  }
  if (_dataIntegrityAuditInFlight) return;
  _dataIntegrityAuditInFlight = true;
  showNotification(isAr ? 'جارٍ الفحص' : 'Checking', isAr ? 'يتم فحص الروابط والتكرار بدون تغيير البيانات.' : 'Checking links and duplicates without changing data.', 'info');
  try {
    const response = await apiFetch('/api/admin/data-integrity', {}, { timeoutMs: 120000 });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(payload?.detail || `Request failed (${response.status})`);
    state.activeModal = 'data-integrity';
    state.modalData = { ...payload, id: 'report' };
    updateUrlParams({ modal: 'data-integrity', id: 'report' });
    renderModal();
  } catch (error) {
    showNotification(isAr ? 'فشل الفحص' : 'Check Failed', error?.message || (isAr ? 'تعذر فحص البيانات.' : 'Could not check the data.'), 'error');
  } finally {
    _dataIntegrityAuditInFlight = false;
  }
}
// PASSKEY SETUP (lazy, admin-tools.js): adding a passkey to this account and removing one, in local mode,
// plus the CBOR decoder only registration uses. Settings is their only caller; the startup stubs with the
// old names (src/04-permissions.js) load this bundle and call the *Now functions here. Sign-in
// (passkeySignIn) and the helpers it shares (_sha256, _concatBytes, _ecdsaDerToRaw, _getRpId,
// _isPasskeySupported) stay in the startup bundle.

// Minimal CBOR decoder for WebAuthn objects (maps/arrays/bytes/ints/strings)
function _cborDecode(data) {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  let offset = 0;

  function read(n) {
    const end = offset + n;
    if (end > bytes.length) throw new Error('CBOR: out of range');
    const out = bytes.slice(offset, end);
    offset = end;
    return out;
  }

  function readUInt(ai) {
    if (ai < 24) return ai;
    if (ai === 24) return read(1)[0];
    if (ai === 25) {
      const v = read(2);
      return (v[0] << 8) | v[1];
    }
    if (ai === 26) {
      const v = read(4);
      return (v[0] * 2 ** 24) + (v[1] << 16) + (v[2] << 8) + v[3];
    }
    throw new Error('CBOR: unsupported int size');
  }

  function decodeItem() {
    const first = read(1)[0];
    const major = first >> 5;
    const ai = first & 0x1f;

    if (major === 0) return readUInt(ai);
    if (major === 1) return -1 - readUInt(ai);
    if (major === 2) {
      const len = readUInt(ai);
      return read(len); // Uint8Array
    }
    if (major === 3) {
      const len = readUInt(ai);
      const s = read(len);
      return new TextDecoder().decode(s);
    }
    if (major === 4) {
      const len = readUInt(ai);
      const arr = [];
      for (let i = 0; i < len; i++) arr.push(decodeItem());
      return arr;
    }
    if (major === 5) {
      const len = readUInt(ai);
      const m = new Map();
      for (let i = 0; i < len; i++) {
        const k = decodeItem();
        const v = decodeItem();
        m.set(k, v);
      }
      return m;
    }
    if (major === 7) {
      if (ai === 20) return false;
      if (ai === 21) return true;
      if (ai === 22) return null;
      if (ai === 23) return undefined;
    }
    throw new Error('CBOR: unsupported type');
  }

  const value = decodeItem();
  return { value, readBytes: offset };
}

async function passkeyRegisterCurrentUserNow() {
  try {
    if (isServerModeEnabled()) {
      showNotification(
        state.language === 'ar' ? 'غير متاح' : 'Not Available',
        state.language === 'ar'
          ? 'إضافة مفتاح مرور تتطلب دعم WebAuthn على الخادم (قريباً).'
          : 'Adding a passkey requires server WebAuthn endpoints (coming soon).',
        'info'
      );
      return;
    }
    if (!_isPasskeySupported()) {
      showNotification(state.language === 'ar' ? 'غير مدعوم' : 'Not Supported', state.language === 'ar' ? 'مفاتيح المرور تتطلب HTTPS أو localhost.' : 'Passkeys require HTTPS or localhost.', 'error');
      return;
    }
    if (!state.currentUser?.id) {
      showNotification(state.language === 'ar' ? 'غير مسجل الدخول' : 'Not Logged In', state.language === 'ar' ? 'الرجاء تسجيل الدخول أولاً لإضافة مفتاح مرور.' : 'Please login first to add a passkey.', 'error');
      return;
    }

    const rpId = _getRpId();
    if (!rpId) {
      showNotification(state.language === 'ar' ? 'غير مدعوم' : 'Not Supported', state.language === 'ar' ? 'مفاتيح المرور تتطلب أصل ويب (HTTPS/localhost).' : 'Passkeys require a web origin (HTTPS/localhost).', 'error');
      return;
    }

    const user = state.users.find(u => u && !u._deleted && u.id === state.currentUser.id) || state.currentUser;
    const challenge = crypto.getRandomValues(new Uint8Array(32));

    const publicKey = {
      challenge,
      rp: { name: t('appName') },
      user: {
        id: new TextEncoder().encode(String(user.id)),
        name: String(user.email || user.id),
        displayName: String(user.name || user.email || user.id)
      },
      pubKeyCredParams: [
        { type: 'public-key', alg: -7 } // ES256
      ],
      authenticatorSelection: {
        residentKey: 'preferred',
        userVerification: 'preferred'
      },
      timeout: TIME_CONSTANTS.WEBAUTHN_TIMEOUT_MS,
      attestation: 'none'
    };

    const cred = await navigator.credentials.create({ publicKey });
    if (!cred) throw new Error('Passkey creation cancelled');

    const rawId = cred.rawId;
    const credentialId = _bufToB64url(rawId);

    // Parse attestationObject → authData → COSE key
    const attObj = new Uint8Array(cred.response.attestationObject);
    const { value: attMap } = _cborDecode(attObj);
    if (!(attMap instanceof Map)) throw new Error('Invalid attestation');
    const authData = attMap.get('authData');
    if (!(authData instanceof Uint8Array)) throw new Error('Invalid authData');

    const view = new DataView(authData.buffer, authData.byteOffset, authData.byteLength);
    const flags = authData[32];
    const hasAttestedCredData = (flags & 0x40) !== 0;
    if (!hasAttestedCredData) throw new Error('Authenticator did not return credential data');

    // authData layout: rpIdHash(32) | flags(1) | signCount(4) | aaguid(16) | credIdLen(2) | credId | coseKey
    let p = 37; // 32 + 1 + 4
    p += 16; // aaguid
    const credIdLen = (authData[p] << 8) | authData[p + 1];
    p += 2;
    const credIdBytes = authData.slice(p, p + credIdLen);
    p += credIdLen;
    const coseBytes = authData.slice(p);
    const { value: coseKey } = _cborDecode(coseBytes);
    if (!(coseKey instanceof Map)) throw new Error('Invalid COSE key');

    const kty = coseKey.get(1);
    const alg = coseKey.get(3);
    const crv = coseKey.get(-1);
    const x = coseKey.get(-2);
    const y = coseKey.get(-3);
    if (kty !== 2 || alg !== -7 || crv !== 1 || !(x instanceof Uint8Array) || !(y instanceof Uint8Array)) {
      throw new Error('Unsupported passkey algorithm (only ES256/P-256 supported)');
    }

    const jwk = {
      kty: 'EC',
      crv: 'P-256',
      x: _bufToB64url(x),
      y: _bufToB64url(y),
      ext: true
    };

    const existingPasskeys = Array.isArray(user.passkeys) ? user.passkeys : [];
    const exists = existingPasskeys.some(k => k && k.id === credentialId);
    if (!exists) {
      const nextPasskeys = [...existingPasskeys, {
        id: credentialId,
        publicKeyJwk: jwk,
        alg: 'ES256',
        createdAt: Date.now()
      }];
      const saved = await updateRecord(state.users, user.id, { passkeys: nextPasskeys });
      if (!saved) return;
    }

    showNotification(state.language === 'ar' ? 'نجاح' : 'Success', state.language === 'ar' ? 'تمت إضافة مفتاح المرور بنجاح' : 'Passkey added successfully', 'success');
    render(); // refresh settings UI
  } catch (e) {
    console.error('Passkey register error:', e);
    showNotification(state.language === 'ar' ? 'خطأ' : 'Error', e.message || (state.language === 'ar' ? 'فشلت إضافة مفتاح المرور' : 'Failed to add passkey'), 'error');
  }
}

async function removePasskeyNow(credentialId) {
  try {
    if (isServerModeEnabled()) {
      showNotification(
        state.language === 'ar' ? 'غير متاح' : 'Not Available',
        state.language === 'ar'
          ? 'إدارة مفاتيح المرور تتطلب دعم WebAuthn على الخادم.'
          : 'Managing passkeys requires server WebAuthn endpoints.',
        'info'
      );
      return;
    }
    if (!state.currentUser?.id) {
      showNotification(state.language === 'ar' ? 'خطأ' : 'Error', state.language === 'ar' ? 'غير مسجل الدخول' : 'Not logged in', 'error');
      return;
    }
    const id = String(credentialId || '').trim();
    if (!id) return;
    const user = state.users.find(u => u && !u._deleted && u.id === state.currentUser.id);
    if (!user) return;
    const keys = Array.isArray(user.passkeys) ? user.passkeys : [];
    const next = keys.filter(k => k && k.id !== id);
    const saved = await updateRecord(state.users, user.id, { passkeys: next });
    if (!saved) return;
    showNotification(state.language === 'ar' ? 'تم الحذف' : 'Removed', state.language === 'ar' ? 'تم حذف مفتاح المرور' : 'Passkey removed', 'success');
    render();
  } catch (e) {
    console.error('removePasskey error:', e);
    showNotification(state.language === 'ar' ? 'خطأ' : 'Error', e.message || (state.language === 'ar' ? 'فشل حذف مفتاح المرور' : 'Failed to remove passkey'), 'error');
  }
}
