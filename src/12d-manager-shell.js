// ALBAYAN MANAGER PHONE SHELL (2026-09): phone-first home hero, tab bar,
// More page, Collect-a-debt with WhatsApp reminders, onboarding. Everything
// delegates to the EXISTING flows; no money or permission logic lives here.

// ---------- small shared helpers ----------

function shellText(en, ar) {
  return state.language === 'ar' ? ar : en;
}

function shellThemeLabel(theme, isAr) {
  return ({ light: isAr ? 'فاتح' : 'Light', dark: isAr ? 'داكن' : 'Dark', system: isAr ? 'النظام' : 'System' })[theme] || String(theme || '');
}
function shellRoleLabel(role, isAr) {
  return (isAr && { Admin: 'مدير', Employee: 'موظف', Delivery: 'سائق توصيل' }[role]) || String(role || '');
}

function shellEsc(value) {
  return Security.escapeHtml(String(value === null || value === undefined ? '' : value));
}

function shellInitial(name) {
  const text = String(name || '').trim();
  return text ? text.charAt(0).toUpperCase() : '?';
}

// Money in LYD with no trailing zeros for whole numbers ("1,250 LYD").
function shellLyd(amount) {
  const n = Number(amount) || 0;
  const rounded = Math.round(n * 100) / 100;
  // Two decimals always, like every other amount (DESIGN.md 5.4): "10,150.00 LYD", never "10,150 LYD" beside "$2,375.00".
  if (typeof fmtLyd === 'function') return fmtLyd(rounded);  // the app: one writer for every dinar amount
  return `${rounded.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${shellText('LYD', 'د.ل')}`;
}

function shellUsd(amount) {
  if (typeof fmtUsd === 'function') return fmtUsd(amount);
  return `$${(Number(amount) || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function shellIsNativeApp() {
  try {
    return !!(window.Capacitor && typeof window.Capacitor.isNativePlatform === 'function' && window.Capacitor.isNativePlatform());
  } catch (_) { return false; }
}

function shellReceiptLyd(receipt) {
  const local = Number(receipt?.amountLocal);
  if (Number.isFinite(local) && local > 0) return local;
  const usd = Number(receipt?.amountUSD) || 0;
  const rate = Number(receipt?.exchangeRate) || Number(state.defaultExchangeRate) || 0;
  return usd * rate;
}

function shellReceiptNumber(receipt) {
  return String(receipt?.finalReceiptNo || receipt?.serialNumber || receipt?.tempReceiptNo || '').trim();
}

function shellReceiptStatusMeta(receipt) {
  const paymentState = getReceiptPaymentState(receipt);
  if (paymentState === 'paid') return { label: shellText('Paid', 'مدفوع'), tone: 'emerald' };
  if (paymentState === 'canceled') return { label: shellText('Canceled', 'ملغى'), tone: 'slate' };
  if (paymentState === 'lost') return { label: shellText('Lost', 'ضائع'), tone: 'rose' };
  return { label: shellText('Unpaid', 'غير مدفوع'), tone: 'amber' };
}

function shellPill(label, tone = 'slate') {
  const tones = {
    emerald: 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-300',
    amber: 'bg-amber-100 text-amber-700 dark:bg-amber-900/30 dark:text-amber-300',
    rose: 'bg-rose-100 text-rose-700 dark:bg-rose-900/30 dark:text-rose-300',
    blue: 'bg-blue-100 text-blue-700 dark:bg-blue-900/30 dark:text-blue-300',
    slate: 'bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300'
  };
  return `<span class="shell-pill inline-flex items-center rounded-full px-2.5 py-1 text-[11px] font-bold ${tones[tone] || tones.slate}">${label}</span>`;
}

// Same gate the sidebar uses, so the More page and the tab bar never show a
// destination the user cannot open.
const SHELL_VIEW_MODULES = Object.freeze({
  'control-center': 'analytics', analytics: 'analytics', customers: 'customers', receipts: 'receipts',
  pages: 'pages', ads: 'ads', deliveries: 'deliveries', reconciliation: 'analytics', users: 'users',
  audit: 'auditLogs', settings: 'settings', 'clothes-system': 'clothesProducts', today: 'receipts', alerts: 'receipts'
});

// The open office alerts as the server last counted them (officeAlertsPulse, src/12b0-admin-tools-loader.js).
let _officeAlerts = { open: 0, read: false, busy: false };

function shellCanOpen(viewId) {
  if (isAdminRole(state.currentUser?.role)) return true;
  if (isDeliveryRole(state.currentUser?.role) && (viewId === 'delivery-dashboard' || viewId === 'deliveries')) return true;
  const moduleName = SHELL_VIEW_MODULES[viewId];
  if (!moduleName) return false;
  return currentUserHasPermission(moduleName, 'view') || currentUserHasPermission(moduleName, 'viewOwn');
}

function shellCanCollect() {
  return shellCanOpen('receipts') && (isCurrentUserAdmin() || can('customers', 'viewBalance'));
}

// ---------- bottom tab bar (Home · Receipts · + · Customers · More) ----------

function renderManagerTabBar() {
  const isAr = state.language === 'ar';
  const delivery = isDeliveryRole(state.currentUser?.role);
  const lead = delivery
    ? [{ id: 'delivery-dashboard', icon: 'layout-dashboard', label: isAr ? 'الرئيسية' : 'Home' }, { id: 'deliveries', icon: 'truck', label: isAr ? 'التوصيل' : 'Delivery' }]
    : [isCurrentUserAdmin() ? { id: 'control-center', icon: 'gauge', label: isAr ? 'اللوحة' : 'Dashboard' } : { id: 'analytics', icon: 'house', label: isAr ? 'الرئيسية' : 'Home' }, { id: 'receipts', icon: 'receipt', label: isAr ? 'الوصولات' : 'Receipts' }];
  const trail = delivery ? [] : [{ id: 'customers', icon: 'users', label: isAr ? 'العملاء' : 'Customers' }];
  const canAddReceipt = !delivery && currentUserHasPermission('receipts', 'add');
  const item = (entry) => `
      <button type="button" onclick="navigateTo('${entry.id}')" class="mobile-bottom-nav-item ${state.currentView === entry.id ? 'is-active' : ''}" aria-current="${state.currentView === entry.id ? 'page' : 'false'}">
        <i data-lucide="${entry.icon}" class="h-5 w-5"></i>
        <span>${entry.label}</span>
      </button>`;
  return `
    <nav class="mobile-bottom-nav" aria-label="${isAr ? 'التنقل السريع' : 'Quick navigation'}">
      ${lead.filter(entry => shellCanOpen(entry.id)).map(item).join('')}
      ${canAddReceipt ? `
      <button type="button" onclick="showNewReceiptChooser()" class="mobile-bottom-nav-item mobile-bottom-nav-fab" aria-label="${isAr ? 'إنشاء وصل' : 'Create receipt'}">
        <span class="mobile-bottom-nav-fab-circle"><i data-lucide="plus" class="h-6 w-6"></i></span>
      </button>` : ''}
      ${trail.filter(entry => shellCanOpen(entry.id)).map(item).join('')}
      <button type="button" onclick="navigateTo('more')" class="mobile-bottom-nav-item ${state.currentView === 'more' ? 'is-active' : ''}" aria-label="${isAr ? 'المزيد' : 'More'}">
        <i data-lucide="grid-3x3" class="h-5 w-5"></i>
        <span>${isAr ? 'المزيد' : 'More'}</span>
      </button>
    </nav>
  `;
}

// ---------- More page ----------

function shellMoreTiles() {
  const isAr = state.language === 'ar';
  const admin = isCurrentUserAdmin();
  const receipts = Array.isArray(state.receipts) ? getVisibleRecords(state.receipts) : [];
  // The screens' own rules, so old records count: an unpaid delivery job with no deliveryStatus is
  // 'Needs Delivery' (getDeliveryRows) and an ad with no status is Active (getFilteredAds).
  const pendingDeliveries = receipts.filter(r => {
    const ds = String(r?.deliveryStatus || '').trim();
    if (ds) return ds === 'Needs Delivery' || ds === 'In Progress';
    return String(r?.status || '').trim() === 'Not Paid' && String(r?.statusDetail?.notPaidCollection || '').trim() === 'delivery';
  }).length;
  const activeAds = (Array.isArray(state.ads) ? getVisibleRecords(state.ads) : []).filter(a => a && a.recordType !== 'receipt' && String(a.status || 'Active') === 'Active').length;
  const pagesCount = (Array.isArray(state.pages) ? getVisibleRecords(state.pages) : []).length;
  const usersCount = (Array.isArray(state.users) ? getVisibleRecords(state.users) : []).length;
  const tiles = [
    { id: 'pages', icon: 'file-text', color: 'from-sky-500 to-blue-500', name: isAr ? 'الصفحات' : 'Pages', sub: isAr ? `${pagesCount} مُدارة` : `${pagesCount} managed` },
    { id: 'ads', icon: 'megaphone', color: 'from-indigo-500 to-violet-500', name: isAr ? 'الحملات الإعلانية' : 'Ad campaigns', sub: isAr ? `${activeAds} نشطة` : `${activeAds} active` },
    { id: 'deliveries', icon: 'truck', color: 'from-emerald-500 to-teal-500', name: isAr ? 'التوصيل' : 'Deliveries', sub: isAr ? `${pendingDeliveries} معلّقة` : `${pendingDeliveries} pending` },
    { id: 'today', icon: 'calendar-check', color: 'from-blue-500 to-indigo-500', name: isAr ? 'ملخص اليوم' : 'Daily summary', sub: isAr ? 'النقد والوصولات والتوصيل' : 'Cash, receipts, deliveries' },
    { id: 'alerts', icon: 'bell', color: 'from-amber-500 to-rose-500', name: isAr ? 'التنبيهات' : 'Alerts', sub: isAr ? `${_officeAlerts.open} مفتوحة` : `${_officeAlerts.open} open` },
    { id: 'reconciliation', icon: 'clipboard-check', color: 'from-amber-500 to-orange-500', name: isAr ? 'التسوية' : 'Reconciliation', sub: isAr ? 'النقد اليومي' : 'Daily cash' },
    { id: 'collect', icon: 'hand-coins', color: 'from-rose-500 to-pink-500', name: isAr ? 'تحصيل دين' : 'Collect a debt', sub: isAr ? 'المستحقات والتذكيرات' : 'Debts & reminders', allowed: shellCanCollect() },
    { id: 'users', icon: 'users', color: 'from-blue-500 to-cyan-500', name: isAr ? 'الفريق' : 'Team', sub: isAr ? `${usersCount} أعضاء` : `${usersCount} members` },
    { id: 'audit', icon: 'file-clock', color: 'from-slate-500 to-slate-600', name: isAr ? 'سجل التدقيق' : 'Audit log', sub: isAr ? 'كل النشاط' : 'All activity' },
    { id: 'settings', icon: 'settings', color: 'from-slate-600 to-slate-700', name: isAr ? 'الإعدادات' : 'Settings', sub: isAr ? 'المظهر · الحساب' : 'Theme · account' },
    { id: 'control-center', icon: 'gauge', color: 'from-violet-600 to-fuchsia-600', name: isAr ? 'مركز التحكم' : 'Control Center', sub: isAr ? 'الباقات والأدوات' : 'Plans & tools', allowed: admin },
    { id: 'wallet', icon: 'wallet', color: 'from-emerald-600 to-green-500', name: isAr ? 'المحفظة' : 'Wallet', sub: isAr ? 'الرصيد والتحويلات' : 'Balance & transfers', allowed: admin },
    { id: 'services-hub', icon: 'grid-3x3', color: 'from-blue-600 to-cyan-500', name: isAr ? 'مركز الخدمات' : 'Services Hub', sub: isAr ? 'كل خدمات المنصة' : 'All platform services', allowed: admin },
    { id: 'clothes-system', icon: 'shirt', color: 'from-rose-500 to-pink-500', name: isAr ? 'نظام الملابس' : 'Clothes System', sub: isAr ? 'المستودع والشحنات' : 'Warehouse & shipments' },
    { id: 'ads-studio', icon: 'rocket', color: 'from-blue-600 to-cyan-500', name: isAr ? 'استوديو الإعلانات' : 'Ads Studio', sub: isAr ? 'منشورات وردود تلقائية' : 'Posts & auto-replies', allowed: userCanAccessView(state.currentUser, 'ads-studio') }
  ];
  return tiles.filter(tile => tile.allowed === undefined ? shellCanOpen(tile.id) : tile.allowed);
}

function renderMoreView() {
  const isAr = state.language === 'ar';
  const tiles = shellMoreTiles();
  const user = state.currentUser || {};
  const deviceCard = renderNativeDeviceSettingsCard(isAr);
  return `
    <div class="hub-shell">
      <h1 class="text-[26px] font-extrabold tracking-tight text-slate-900 dark:text-white mb-4">${isAr ? 'المزيد' : 'More'}</h1>
      <button type="button" onclick="editUser('${shellEsc(user.id)}')" class="hub-card hub-row w-full flex items-center gap-3 p-3.5 mb-5 text-start touch-target">
        <span class="w-11 h-11 rounded-full alb-mark flex items-center justify-center text-white font-bold flex-shrink-0">${shellEsc(shellInitial(user.name))}</span>
        <span class="flex-1 min-w-0"><span class="block truncate font-bold text-slate-900 dark:text-white">${shellEsc(user.name || 'User')}</span><span class="block text-xs text-slate-500">${shellEsc(shellRoleLabel(user.role, isAr))}</span></span>
        <i data-lucide="${isAr ? 'chevron-left' : 'chevron-right'}" class="w-4 h-4 text-slate-400"></i>
      </button>
      <div class="shell-more-grid grid grid-cols-2 sm:grid-cols-3 gap-3">
        ${tiles.map(tile => `
          <button type="button" onclick="navigateTo('${tile.id}')" class="hub-card hub-tile w-full p-4 text-start touch-target">
            <span class="w-11 h-11 rounded-2xl bg-gradient-to-br ${tile.color} flex items-center justify-center text-white shadow-md"><i data-lucide="${tile.icon}" class="w-5 h-5"></i></span>
            <span class="shell-tile-name mt-3 block text-sm font-bold text-slate-900 dark:text-white">${tile.name}</span>
            <span class="shell-tile-sub block text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">${tile.sub}</span>
          </button>`).join('')}
      </div>
      ${deviceCard ? `<div class="mt-6">${deviceCard}</div>` : ''}
      <div class="mt-6 grid grid-cols-2 gap-2">
        <button type="button" onclick="toggleTheme()" class="hub-card touch-target min-h-12 flex items-center justify-center gap-2 text-sm font-bold text-slate-700 dark:text-slate-200"><i data-lucide="${state.theme === 'dark' ? 'moon' : state.theme === 'light' ? 'sun' : 'monitor'}" class="w-4 h-4"></i>${isAr ? 'المظهر' : 'Theme'}: ${shellEsc(shellThemeLabel(state.theme, isAr))}</button>
        <button type="button" onclick="toggleLanguage()" class="hub-card touch-target min-h-12 flex items-center justify-center gap-2 text-sm font-bold text-slate-700 dark:text-slate-200"><i data-lucide="globe" class="w-4 h-4"></i>${isAr ? 'English' : 'العربية'}</button>
      </div>
      <button type="button" onclick="handleLogout()" class="touch-target mt-3 w-full min-h-12 rounded-2xl bg-rose-50 dark:bg-rose-900/20 text-rose-600 font-bold flex items-center justify-center gap-2"><i data-lucide="log-out" class="w-4 h-4"></i>${t('logout')}</button>
      <div class="mt-3">${renderAlwaysAvailableAccountLinks()}</div>
    </div>
  `;
}

// ---------- Home hero (top of the analytics view) ----------

// The Home card's "Collected this month" sums; the owner dashboard shows the same figure from here.
function shellMonthCollected(receipts) {
  const now = new Date();
  const monthStart = new Date(now.getFullYear(), now.getMonth(), 1).getTime();
  const prevStart = new Date(now.getFullYear(), now.getMonth() - 1, 1).getTime();
  const nextStart = new Date(now.getFullYear(), now.getMonth() + 1, 1).getTime();
  // A stored day (YYYY-MM-DD, or with T00:00:00.000Z) is that local day, as trackingDayKey reads it.
  const inWindow = (value, from, to) => { const day = /^(\d{4}-\d\d-\d\d)(T00:00:00(\.000)?Z)?$/.exec(value), ts = new Date(day ? `${day[1]}T00:00:00` : value || 0).getTime(); return Number.isFinite(ts) && ts >= from && ts < to; };
  const revenueReceipts = (Array.isArray(receipts) ? receipts : []).filter(r => r && !isTransferInReceipt(r) && r.receiptType !== 'CARRIED_BALANCE');
  // "Collected this month" is about when the money came in, not when the
  // receipt was written (a debt collected on the 3rd counts on the 3rd).
  const paidOn = r => (typeof getReceiptPaidDate === 'function' ? getReceiptPaidDate(r) : null) || r.createdAt || r.startDate;
  const cashIn = r => getReceiptPaymentState(r) === 'paid' || (!!r.deliveredAt && String(r.paymentResult || '') === 'UNDERPAID');  // driver-collected cash counts (liquidity rule L8)
  const paidThisMonth = revenueReceipts.filter(r => cashIn(r) && inWindow(paidOn(r), monthStart, nextStart));
  const paidLastMonth = revenueReceipts.filter(r => cashIn(r) && inWindow(paidOn(r), prevStart, monthStart));
  const collectedLyd = paidThisMonth.reduce((sum, r) => sum + shellReceiptLyd(r), 0);
  const collectedUsd = paidThisMonth.reduce((sum, r) => sum + (Number(r.amountUSD) || 0), 0);
  const prevLyd = paidLastMonth.reduce((sum, r) => sum + shellReceiptLyd(r), 0);
  const pct = prevLyd > 0 ? Math.round(((collectedLyd - prevLyd) / prevLyd) * 100) : null;
  return { now, monthStart, nextStart, inWindow, revenueReceipts, collectedLyd, collectedUsd, pct };
}

// The staff Home starts with "Needs you" (DESIGN.md 7.4): a count, what it is and one button, only
// for the screens this person may open. Each count is the length of the list its button opens,
// worked out by that screen's own rule. The Admin has the owner dashboard for this, and more.
function shellHomeNeeds(statsIndex) {
  if (isCurrentUserAdmin()) return '';
  const lines = [];
  const add = (id, count, tone, one, many, label, open) => {
    if (count > 0) lines.push(`<li data-attention="${id}"><span class="management-attention-count is-${tone}"><bdi>${count}</bdi></span><span class="management-attention-text"><strong>${count === 1 ? one : many}</strong></span><button type="button" onclick="${open}" class="management-button">${label}</button></li>`);
  };
  // Receipts: its "Unpaid" tab.
  if (shellCanOpen('receipts')) add('receipts-unpaid', getReceiptsVisibleToCurrentUser().filter(r => getReceiptPaymentState(r) === 'not_paid').length, 'danger',
    shellText('receipt is unpaid', 'وصل غير مدفوع'), shellText('receipts are unpaid', 'وصولات غير مدفوعة'), shellText('Open receipts', 'فتح الوصولات'),
    "state.receiptSearch='';state.receiptRecordFilter='';state.receiptCustomerFilter='';applyReceiptQuickFilter('unpaid',1);navigateTo('receipts')");
  // Collect a debt: its "Overdue" filter.
  if (shellCanCollect()) add('overdue', shellDebtorRows(statsIndex).filter(row => row.overdue).length, 'danger',
    shellText('customer is overdue', 'عميل متأخر عن السداد'), shellText('customers are overdue', 'عملاء متأخرون عن السداد'), shellText('Collect', 'تحصيل'),
    "navigateTo('collect');collectSetFilter('overdue')");
  // Deliveries: "Pending Assignment".
  if (shellCanOpen('deliveries') && can('deliveries', 'assign')) add('delivery-unassigned', getDeliveryStats(getDeliveryRows()).pendingAssignment, 'warning',
    shellText('delivery is waiting for a driver', 'توصيلة بانتظار تعيين سائق'), shellText('deliveries are waiting for a driver', 'توصيلات بانتظار تعيين سائق'), shellText('Assign', 'تعيين'),
    "state.deliveryFilter={};navigateTo('deliveries')");
  // Ads: its "Needs setup" tab.
  if (shellCanOpen('ads')) add('ads-setup', getAdsVisibleToCurrentUser().filter(isMetaAdSetupPending).length, 'warning',
    shellText('ad needs setup', 'إعلان يحتاج استكمال البيانات'), shellText('ads need setup', 'إعلانات تحتاج استكمال البيانات'), shellText('Open ads', 'فتح الإعلانات'),
    "state.adSearch='';state.adReceiptFilter='';state.adFilters={status:'all',payment:'pending_setup',page:'all'};navigateTo('ads')");
  // Alerts: the open ones (the server's count, read with the users refresh).
  if (shellCanOpen('alerts')) add('alerts', _officeAlerts.open, 'warning',
    shellText('alert is open', 'تنبيه مفتوح'), shellText('alerts are open', 'تنبيهات مفتوحة'), shellText('Open alerts', 'فتح التنبيهات'), "navigateTo('alerts')");
  // Reconciliation: "Ads ready for review".
  if (shellCanOpen('reconciliation')) add('reconciliation', getVisibleRecords(state.ads).filter(ad => isAdReadyForReconciliation(ad) && !isAdReconciliationDone(ad)).length, 'info',
    shellText('finished ad is waiting for reconciliation', 'إعلان منتهٍ بانتظار التسوية'), shellText('finished ads are waiting for reconciliation', 'إعلانات منتهية بانتظار التسوية'), shellText('Open', 'فتح'),
    "navigateTo('reconciliation')");
  return lines.length ? `<div class="workspace-home-needs" data-home-needs><h2 class="hub-section-title">${shellText('Needs you', 'يحتاج إليك')}</h2><ul class="management-attention-list">${lines.join('')}</ul></div>` : '';
}

function renderManagerHomeHero(receipts, ads, canViewFinancials) {
  const isAr = state.language === 'ar';
  const { now, monthStart, nextStart, inWindow, revenueReceipts, collectedLyd, collectedUsd, pct } = shellMonthCollected(receipts);
  // Live receipts only, like the analytics Receipts card.
  const receiptsThisMonth = revenueReceipts.filter(r => !['canceled', 'lost'].includes(getReceiptPaymentState(r)) && inWindow(r.createdAt || r.startDate, monthStart, nextStart)).length;
  // Same month rule as the analytics breakdown (start date first) and the
  // same "actual spend" as the profit panel when that bundle is loaded.
  const adActual = a => (typeof getAdActualSpendUSDLite === 'function' ? getAdActualSpendUSDLite(a) : getAdSpendUSD(a));
  const adSpendUsd = (Array.isArray(ads) ? ads : []).filter(a => a && inWindow(a.startDate || a.createdAt, monthStart, nextStart)).reduce((sum, a) => sum + adActual(a), 0);
  let owedLyd = 0;
  let owedCount = 0;
  // One pass over the customers' money for "Owed" and for the overdue line of "Needs you".
  const statsIndex = canViewFinancials || shellCanCollect() ? buildCustomerStatsIndex() : null;
  if (canViewFinancials) {
    getCustomersVisibleToCurrentUser().forEach(c => {
      const view = customerBalanceView(getCustomerStats(c.id, statsIndex));  // debtors as Collect sees them
      if (view.sign < 0) {
        owedCount += 1;
        owedLyd += view.lyd;
      }
    });
  }
  const monthName = (() => { try { return now.toLocaleDateString(appDateLocale(), { month: 'long' }); } catch (_) { return ''; } })();
  const recent = revenueReceipts.slice().sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0)).slice(0, 5);
  const customersById = new Map((Array.isArray(state.customers) ? state.customers : []).map(c => [String(c.id), c]));
  const canAddReceipt = currentUserHasPermission('receipts', 'add');
  const canAddAd = can('ads', 'add');
  const quick = [
    canAddReceipt ? { icon: 'receipt', label: isAr ? 'وصل' : 'Receipt', onclick: 'showNewReceiptChooser()' } : null,
    canAddAd ? { icon: 'megaphone', label: isAr ? 'إعلان' : 'New ad', onclick: 'showAdModal()' } : null,
    shellCanCollect() ? { icon: 'hand-coins', label: isAr ? 'تحصيل' : 'Collect', onclick: "navigateTo('collect')" } : null,
    // On a computer the sidebar lists the same destinations, so "More" is for phones and tablets.
    { icon: 'grid-3x3', label: isAr ? 'المزيد' : 'More', onclick: "navigateTo('more')", phone: 1 }
  ].filter(Boolean);
  const kpi = (label, value, onclick) => `
    <button type="button" onclick="${onclick}" class="hub-card p-3.5 text-start touch-target">
      <span class="block text-[11px] text-slate-500 dark:text-slate-400">${label}</span>
      <span class="shell-kpi-value block mt-1 text-lg font-extrabold text-slate-900 dark:text-white whitespace-nowrap" dir="ltr">${value}</span>
    </button>`;
  return `
    <section class="manager-home-hero workspace-home-overview" data-manager-home-hero>
      <div class="workspace-home-primary">
      ${shellHomeNeeds(statsIndex)}
      <button type="button" onclick="navigateTo('receipts')" class="hub-hero relative overflow-hidden w-full rounded-3xl p-5 text-start text-white touch-target">
        <span class="absolute -top-10 -end-6 w-40 h-40 rounded-full bg-white/10"></span>
        <span class="relative block">
          <span class="block text-[11px] font-bold uppercase tracking-[0.14em] text-white/70">Albayan</span>
          <span class="block mt-1 text-sm text-white/80">${canViewFinancials ? (isAr ? `المُحصَّل · ${shellEsc(monthName)}` : `Collected · ${shellEsc(monthName)}`) : (isAr ? `وصولات · ${shellEsc(monthName)}` : `Receipts · ${shellEsc(monthName)}`)}</span>
          <span class="shell-hero-value block mt-1 text-3xl font-black tracking-tight" dir="ltr">${canViewFinancials ? shellEsc(shellLyd(collectedLyd)) : receiptsThisMonth}</span>
          ${canViewFinancials ? `<span class="mt-2 flex flex-wrap items-center gap-3 text-xs text-white/80">
            ${pct === null ? `<span>${isAr ? 'أول شهر مُسجَّل' : 'First month on record'}</span>` : `<span class="inline-flex items-center gap-1"><i data-lucide="${pct >= 0 ? 'trending-up' : 'trending-down'}" class="w-3.5 h-3.5"></i><bdi dir="ltr">${pct >= 0 ? '+' : ''}${pct}%</bdi> ${isAr ? 'مقابل الشهر الماضي' : 'vs last month'}</span>`}
            <span dir="ltr">≈ ${shellEsc(shellUsd(collectedUsd))}</span>
          </span>` : ''}
        </span>
      </button>
      <div class="shell-quick-actions grid gap-2" style="grid-template-columns: repeat(${quick.length}, minmax(0, 1fr));">
        ${quick.map(q => `<button type="button" onclick="${q.onclick}" class="shell-quick-action${q.phone ? ' is-phone-only' : ''} touch-target flex flex-col items-center justify-center gap-1.5 p-3 text-center"><span class="shell-quick-icon w-10 h-10 rounded-full bg-blue-50 dark:bg-blue-900/30 text-blue-600 dark:text-blue-300 flex items-center justify-center"><i data-lucide="${q.icon}" class="w-5 h-5"></i></span><span class="text-[11px] font-bold text-slate-700 dark:text-slate-200">${q.label}</span></button>`).join('')}
      </div>
      <div class="shell-home-kpis grid grid-cols-3 gap-2">
        ${kpi(isAr ? 'الوصولات' : 'Receipts', receiptsThisMonth, "navigateTo('receipts')")}
        ${canViewFinancials ? kpi(isAr ? 'مستحق' : 'Owed', shellEsc(shellLyd(owedLyd)), shellCanCollect() ? "navigateTo('collect')" : "navigateTo('customers')") : kpi(isAr ? 'العملاء' : 'Customers', getCustomersVisibleToCurrentUser().length, "navigateTo('customers')")}
        ${canViewFinancials ? kpi(isAr ? 'الإنفاق' : 'Ad spend', shellEsc(shellUsd(adSpendUsd)), "navigateTo('ads')") : kpi(isAr ? 'الإعلانات' : 'Ads', (Array.isArray(ads) ? ads.length : 0), "navigateTo('ads')")}
      </div>
      </div>
      <div class="workspace-home-activity">
        <div class="flex items-center justify-between mb-2">
          <span class="hub-section-title mb-0">${isAr ? 'النشاط الأخير' : 'Recent activity'}</span>
          <button type="button" onclick="navigateTo('receipts')" class="touch-target min-h-10 px-2 text-[13px] font-semibold text-blue-600 dark:text-blue-300">${isAr ? 'عرض الكل' : 'See all'}</button>
        </div>
        ${recent.length ? `<div class="space-y-2">${recent.map(r => {
          const customerName = customersById.get(String(getReceiptCustomerReferenceId(r)))?.name || r.customerName || (isAr ? 'غير معروف' : 'Unknown');
          const meta = shellReceiptStatusMeta(r);
          const number = shellReceiptNumber(r);
          return `<button type="button" onclick="openReceiptFromHome('${shellEsc(r.id)}')" class="shell-home-recent hub-card hub-row w-full flex items-center gap-3 p-3 text-start touch-target">
            <span class="w-10 h-10 rounded-full bg-blue-50 dark:bg-blue-900/30 text-blue-700 dark:text-blue-300 flex items-center justify-center font-bold flex-shrink-0">${shellEsc(shellInitial(customerName))}</span>
            <span class="flex-1 min-w-0"><span class="block truncate text-sm font-bold text-slate-900 dark:text-white">${shellEsc(customerName)}</span><span class="block truncate text-[11px] text-slate-500">${number ? `<bdi>#${shellEsc(number)}</bdi> · ` : ''}${r.createdAt ? `<bdi>${shellEsc(fmtDay(r.createdAt))}</bdi>` : ''}</span></span>
            <span class="text-end flex-shrink-0"><span class="block text-sm font-extrabold text-slate-900 dark:text-white" dir="ltr">${canViewFinancials ? shellEsc(shellLyd(shellReceiptLyd(r))) : ''}</span>${shellPill(meta.label, meta.tone)}</span>
          </button>`;
        }).join('')}</div>` : `<div class="hub-card p-5 text-center text-sm text-slate-500">${isAr ? 'لا يوجد نشاط بعد' : 'No activity yet'}</div>`}
      </div>
    </section>
  `;
}

// openReceiptRecord also clears filters Collect a debt left on (else an empty list).
function openReceiptFromHome(receiptId) {
  return openReceiptRecord(String(receiptId || ''));
}

// ---------- Collect a debt ----------

let _collectFilter = 'all'; // 'all' | 'overdue' | 'oldest'
const SHELL_OVERDUE_DAYS = 30;

function collectSetFilter(mode) {
  _collectFilter = ['overdue', 'oldest'].includes(mode) ? mode : 'all';
  render();
}

// Still owed (statementUnpaidCount, the overdue alert): a canceled delivery or a receipt the company covered in full owes nothing.
function shellReceiptOwed(r) {
  return getReceiptDebtType(r) !== 'none' && !((r.companyCoveredUSD != null || r.customerOutstandingUSD != null) && _receiptCustomerOutstandingUSD(r) <= 0.005);
}

function shellDebtorRows(index) {
  const statsIndex = index || buildCustomerStatsIndex();
  const now = Date.now();
  const rows = [];
  getCustomersVisibleToCurrentUser().forEach(c => {
    const stats = getCustomerStats(c.id, statsIndex);
    const view = customerBalanceView(stats);
    if (view.sign >= 0) return;  // the USD balance is the canonical one-pot value (printed below)
    const unpaid = (statsIndex.receiptsByCustomer.get(String(c.id)) || []).filter(shellReceiptOwed);
    let oldest = null;
    unpaid.forEach(r => { const ts = new Date(r.createdAt || r.startDate || 0).getTime(); if (Number.isFinite(ts) && ts > 0 && (oldest === null || ts < oldest)) oldest = ts; });
    const ageDays = oldest === null ? null : Math.max(0, Math.round((new Date(now).setHours(0, 0, 0, 0) - new Date(oldest).setHours(0, 0, 0, 0)) / TIME_CONSTANTS.MILLISECONDS_PER_DAY));
    rows.push({
      customer: c, stats, unpaid, oldest, ageDays, dueLyd: view.lyd, dueUsd: view.usd,
      overdue: ageDays !== null && ageDays > SHELL_OVERDUE_DAYS,
      number: unpaid.length ? shellReceiptNumber(unpaid.slice().sort((a, b) => new Date(a.createdAt || 0) - new Date(b.createdAt || 0))[0]) : ''
    });
  });
  return rows;
}

function shellAgeText(ageDays) {
  if (ageDays === null || ageDays === undefined) return shellText('no open receipt', 'بدون وصل مفتوح');
  if (ageDays === 0) return shellText('today', 'اليوم');
  if (ageDays === 1) return shellText('1 day', 'يوم واحد');
  return shellText(`${ageDays} days`, `${ageDays} يوماً`);
}

function renderCollectView() {
  const isAr = state.language === 'ar';
  if (!shellCanCollect()) {
    return `<div class="hub-shell"><div class="hub-card p-8 text-center"><i data-lucide="lock" class="w-10 h-10 mx-auto text-slate-300 mb-3"></i><p class="font-bold text-slate-800 dark:text-white">${isAr ? 'لا توجد صلاحية' : 'No access'}</p><p class="text-sm text-slate-500 mt-1">${isAr ? 'تحصيل الديون يحتاج صلاحية عرض الوصولات وأرصدة العملاء.' : 'Collecting debts needs receipt and customer-balance permissions.'}</p></div></div>`;
  }
  let rows = shellDebtorRows();
  const totalLyd = rows.reduce((sum, r) => sum + r.dueLyd, 0);
  const overdueCount = rows.filter(r => r.overdue).length;
  const debtorCount = rows.length;  // the card sums every debtor, so it counts them all too (not the chip's rows)
  if (_collectFilter === 'overdue') rows = rows.filter(r => r.overdue);
  rows.sort((a, b) => _collectFilter === 'oldest'
    ? ((a.oldest || Infinity) - (b.oldest || Infinity))
    : (b.dueLyd - a.dueLyd));
  const chips = [['all', isAr ? 'الكل' : 'All'], ['overdue', isAr ? 'المتأخرة' : 'Overdue'], ['oldest', isAr ? 'الأقدم أولاً' : 'Oldest first']];
  return `
    <div class="hub-shell">
      ${hubPageHeader(isAr ? 'تحصيل دين' : 'Collect a debt', { backTo: 'analytics' })}
      <div class="hub-card p-4 mb-4">
        <div class="text-[11px] text-slate-500 dark:text-slate-400">${isAr ? 'الرصيد المستحق' : 'Outstanding balance'}</div>
        <div class="mt-1 text-3xl font-black text-slate-900 dark:text-white" dir="ltr">${shellEsc(shellLyd(totalLyd))}</div>
        <div class="mt-1 text-xs text-slate-500">${isAr ? `${debtorCount === 1 ? 'عميل واحد' : `${debtorCount} عملاء`} · ${overdueCount} متأخر` : `${debtorCount} customer${debtorCount === 1 ? '' : 's'} · ${overdueCount} overdue`}</div>
      </div>
      <div class="flex gap-2 mb-3 overflow-x-auto custom-scrollbar pb-1">
        ${chips.map(([id, label]) => `<button type="button" onclick="collectSetFilter('${id}')" class="touch-target min-h-10 whitespace-nowrap rounded-full px-4 text-sm font-bold ${_collectFilter === id ? 'bg-blue-600 text-white' : 'hub-card text-slate-700 dark:text-slate-200'}">${label}</button>`).join('')}
      </div>
      ${can('customers', 'viewContacts') ? `<button type="button" onclick="navigateTo('reminders')" class="hub-card hub-row w-full flex items-center gap-3 p-3.5 mb-4 text-start touch-target">
        <span class="w-10 h-10 rounded-xl bg-emerald-100 dark:bg-emerald-900/30 text-emerald-600 dark:text-emerald-300 flex items-center justify-center flex-shrink-0"><i data-lucide="message-circle" class="w-5 h-5"></i></span>
        <span class="flex-1 min-w-0 text-sm font-bold text-slate-900 dark:text-white">${isAr ? 'إرسال التذكيرات' : 'Send reminders'}</span>
        <i data-lucide="${isAr ? 'chevron-left' : 'chevron-right'}" class="w-4 h-4 text-slate-400"></i>
      </button>` : ''}
      ${rows.length ? `<div class="space-y-2">${rows.map(row => `
        <button type="button" onclick="openDebtorCollection('${shellEsc(row.customer.id)}')" class="hub-card hub-row w-full flex items-center gap-3 p-3.5 text-start touch-target">
          <span class="w-11 h-11 rounded-full ${row.overdue ? 'bg-rose-100 text-rose-700 dark:bg-rose-900/30 dark:text-rose-300' : 'bg-blue-50 text-blue-700 dark:bg-blue-900/30 dark:text-blue-300'} flex items-center justify-center font-bold flex-shrink-0">${shellEsc(shellInitial(row.customer.name))}</span>
          <span class="flex-1 min-w-0"><span class="block truncate text-sm font-bold text-slate-900 dark:text-white">${shellEsc(row.customer.name)}</span><span class="block truncate text-[11px] text-slate-500">${row.number ? `<bdi>#${shellEsc(row.number)}</bdi> · ` : ''}<span class="${row.overdue ? 'text-rose-600 font-bold' : ''}">${shellEsc(shellAgeText(row.ageDays))}</span></span></span>
          <span class="text-end flex-shrink-0"><span class="block text-sm font-extrabold text-slate-900 dark:text-white" dir="ltr">${shellEsc(shellLyd(row.dueLyd))}</span><span class="block text-[10px] text-slate-400" dir="ltr">${shellEsc(shellUsd(row.dueUsd))}</span></span>
          <i data-lucide="${isAr ? 'chevron-left' : 'chevron-right'}" class="w-4 h-4 text-slate-400"></i>
        </button>`).join('')}</div>`
        : `<div class="hub-card p-8 text-center"><i data-lucide="badge-check" class="w-10 h-10 mx-auto text-emerald-400 mb-3"></i><p class="font-bold text-slate-800 dark:text-white">${isAr ? 'لا توجد ديون مستحقة' : 'Nothing outstanding'}</p><p class="text-sm text-slate-500 mt-1">${isAr ? 'كل العملاء مسدَّدون.' : 'Every customer is settled.'}</p></div>`}
    </div>
  `;
}

// One open in-shop receipt: its form with Paid chosen, so Save settles the debt
// ("Record Collection" only notes a cash handover). Otherwise show the
// customer's unpaid receipts so the right one is picked.
async function openDebtorCollection(customerId) {
  const cid = String(customerId || '');
  const statsIndex = buildCustomerStatsIndex();
  const unpaid = (statsIndex.receiptsByCustomer.get(cid) || []).filter(shellReceiptOwed);
  const one = unpaid.length === 1 ? unpaid[0] : null;
  if (one && isUnpaidShopReceipt(one) && canActOnRecord('receipts', 'edit', one.createdBy)) {
    await editReceipt(one.id);
    const paidTab = document.querySelector('#receipt-status-tabs button[data-status="Paid"]');
    if (paidTab && state.activeModal === 'receipt' && state.modalData?.id === one.id) setReceiptStatus(paidTab, 'Paid');
    return;
  }
  if (openCustomerReceipts(cid)) {
    state.receiptStatusFilter = 'not_paid';
    render();
  }
}

// ---------- WhatsApp reminders ----------

const SHELL_REMINDER_LOG_KEY = 'albayan_debt_reminders_v1';

// One log per account: no inherited "reminded today" marks.
function shellReminderLogKey() {
  return `${SHELL_REMINDER_LOG_KEY}:${String(state.currentUser?.id || 'anonymous')}`;
}

function shellReminderLog() {
  try { const raw = localStorage.getItem(shellReminderLogKey()); const parsed = raw ? JSON.parse(raw) : {}; return parsed && typeof parsed === 'object' ? parsed : {}; } catch (_) { return {}; }
}

function shellReminderStamp(customerId) {
  try { const log = shellReminderLog(); log[String(customerId)] = Date.now(); localStorage.setItem(shellReminderLogKey(), JSON.stringify(log)); } catch (_) {}
}

function shellReminderAgo(ts) {
  if (!ts) return shellText('never', 'لا يوجد');
  // Calendar days, not 24-hour buckets.
  const startOfDay = value => new Date(value.getFullYear(), value.getMonth(), value.getDate()).getTime();
  const days = Math.round((startOfDay(new Date()) - startOfDay(new Date(Number(ts)))) / TIME_CONSTANTS.MILLISECONDS_PER_DAY);
  if (days <= 0) return shellText('today', 'اليوم');
  if (days === 1) return shellText('yesterday', 'أمس');
  return shellText(`${days} days ago`, `قبل ${days} يوماً`);
}

function shellReminderMessage(row) {
  const office = shellText('Albayan', 'البيان');
  const amount = shellLyd(row.dueLyd);
  return state.language === 'ar'
    ? `مرحباً ${row.customer.name}، تذكير ودّي من ${office}: لديك رصيد مستحق بقيمة ${amount}. يسعدنا استلامه في أقرب وقت. شكراً لتعاونك.`
    : `Hello ${row.customer.name}, a friendly reminder from ${office}: your outstanding balance is ${amount}. We would appreciate settling it at your earliest convenience. Thank you.`;
}

function remindDebtor(customerId) {
  if (!can('customers', 'viewContacts')) return;
  const row = shellDebtorRows().find(r => String(r.customer.id) === String(customerId));
  if (!row) return;
  const phones = getCustomerPhoneEntries(row.customer).map(entry => entry.value);
  const phone = phones.find(value => buildWhatsAppLink(value)) || phones[0] || '';  // the first number WhatsApp can open
  if (!phone) {
    showNotification(shellText('No phone number', 'لا يوجد رقم هاتف'), shellText('Add a phone number to this customer first.', 'أضف رقم هاتف لهذا العميل أولاً.'), 'warning');
    return;
  }
  // wa.me needs international digits; the normaliser knows Arabic digits and 09… numbers.
  const digits = typeof normalizeCustomerPhoneKey === 'function' ? String(normalizeCustomerPhoneKey(phone) || '') : '';
  const base = (digits && !digits.startsWith('0') && digits.length >= 8) ? `https://wa.me/${digits}` : buildWhatsAppLink(phone);
  if (!base) {
    showNotification(shellText('Phone number not readable', 'رقم الهاتف غير مقروء'), shellText('Check this customer\'s phone number, then try again.', 'تحقق من رقم هاتف هذا العميل ثم حاول مرة أخرى.'), 'warning');
    return;
  }
  const url = `${base}${base.includes('?') ? '&' : '?'}text=${encodeURIComponent(shellReminderMessage(row))}`;
  // No 'noopener' (it makes open() null); the packaged app hands _blank to the system.
  const w = window.open(url, '_blank');
  if (w) { try { w.opener = null; } catch (_) {} } else if (!isPackagedMobileApp()) { try { window.location.href = url; } catch (_) {} }
  shellReminderStamp(row.customer.id);
  showNotification(shellText('Reminder opened', 'تم فتح التذكير'), shellText('WhatsApp is ready with the message.', 'واتساب جاهز بالرسالة.'), 'success');
  render();
}

// One new window per tap (browser rule): each "Remind all" tap opens the next overdue customer
// not reminded in a day. No usable phone (buildWhatsAppLink): skipped, never stamped, counted.
function remindAllOverdue() {
  const log = shellReminderLog();
  const dayAgo = Date.now() - TIME_CONSTANTS.MILLISECONDS_PER_DAY;
  const due = shellDebtorRows().filter(r => r.overdue && !(Number(log[String(r.customer.id)]) > dayAgo));
  const next = due.filter(r => getCustomerPhoneEntries(r.customer).some(entry => buildWhatsAppLink(entry.value)));
  const skipped = due.length - next.length;
  if (next.length) remindDebtor(next[0].customer.id);
  if (skipped) showNotification(shellText('No usable phone', 'لا يوجد رقم صالح'), shellText(`Skipped ${skipped} overdue customer(s) with no usable phone number.`, `تم تخطي ${skipped} من المتأخرين بلا رقم هاتف صالح.`), 'warning');
  else if (!next.length) showNotification(shellText('All reminded', 'تم تذكير الجميع'), shellText('Every overdue customer was reminded in the last day.', 'تم تذكير كل العملاء المتأخرين خلال اليوم الأخير.'), 'success');
}

function renderRemindersView() {
  const isAr = state.language === 'ar';
  if (!shellCanCollect() || !can('customers', 'viewContacts')) {
    return `<div class="hub-shell"><div class="hub-card p-8 text-center"><i data-lucide="lock" class="w-10 h-10 mx-auto text-slate-300 mb-3"></i><p class="font-bold text-slate-800 dark:text-white">${isAr ? 'لا توجد صلاحية' : 'No access'}</p><p class="text-sm text-slate-500 mt-1">${isAr ? 'التذكيرات تحتاج صلاحية عرض أرقام العملاء.' : 'Reminders need permission to see customer contacts.'}</p></div></div>`;
  }
  const log = shellReminderLog();
  const rows = shellDebtorRows().sort((a, b) => (b.overdue - a.overdue) || (b.dueLyd - a.dueLyd));
  const overdueCount = rows.filter(r => r.overdue).length;
  return `
    <div class="hub-shell">
      ${hubPageHeader(isAr ? 'التذكيرات' : 'Reminders', { backTo: 'collect' })}
      <div class="hub-card p-3.5 mb-4 flex items-center gap-3 text-sm text-slate-600 dark:text-slate-300">
        <i data-lucide="message-circle" class="w-5 h-5 text-emerald-600 flex-shrink-0"></i>
        <span>${isAr ? 'تذكير كل المتأخرين عبر واتساب — كل ضغطة تفتح العميل التالي.' : 'Remind all overdue via WhatsApp — each tap opens the next customer.'}</span>
      </div>
      ${rows.length ? `<div class="space-y-2">${rows.map(row => `
        <div class="hub-card flex items-center gap-3 p-3.5">
          <span class="w-11 h-11 rounded-full ${row.overdue ? 'bg-rose-100 text-rose-700 dark:bg-rose-900/30 dark:text-rose-300' : 'bg-blue-50 text-blue-700 dark:bg-blue-900/30 dark:text-blue-300'} flex items-center justify-center font-bold flex-shrink-0">${shellEsc(shellInitial(row.customer.name))}</span>
          <span class="flex-1 min-w-0"><span class="block truncate text-sm font-bold text-slate-900 dark:text-white">${shellEsc(row.customer.name)}</span><span class="block truncate text-[11px] text-slate-500"><span dir="ltr">${shellEsc(shellLyd(row.dueLyd))}</span> · ${isAr ? 'آخر تذكير' : 'Last reminder'}: ${shellEsc(shellReminderAgo(log[String(row.customer.id)]))}</span></span>
          <button type="button" onclick="remindDebtor('${shellEsc(row.customer.id)}')" class="touch-target min-h-10 rounded-full bg-emerald-600 hover:bg-emerald-700 px-4 text-xs font-bold text-white">${isAr ? 'تذكير' : 'Remind'}</button>
        </div>`).join('')}</div>
      <div class="phone-pin"><button type="button" onclick="remindAllOverdue()" ${overdueCount ? '' : 'disabled'} class="touch-target w-full min-h-12 rounded-2xl bg-blue-600 hover:bg-blue-700 disabled:opacity-50 text-white font-bold">${isAr ? `تذكير كل المتأخرين (${overdueCount})` : `Remind all overdue (${overdueCount})`}</button></div>`
        : `<div class="hub-card p-8 text-center"><i data-lucide="badge-check" class="w-10 h-10 mx-auto text-emerald-400 mb-3"></i><p class="font-bold text-slate-800 dark:text-white">${isAr ? 'لا أحد يحتاج تذكيراً' : 'Nobody needs a reminder'}</p></div>`}
    </div>
  `;
}

// ---------- Settings: appearance + account rows ----------

function shellSetTheme(theme) {
  state.theme = theme === 'dark' ? 'dark' : theme === 'system' ? 'system' : 'light';
  applyTheme();
  saveState();
  forceFullRender();  // redraws the sidebar theme button too
}

function renderSettingsAppearanceCard() {
  const isAr = state.language === 'ar';
  const user = state.currentUser || {};
  const dark = state.theme === 'dark';
  const row = (label, value, onclick, extra = '') => `
    <button type="button" onclick="${onclick}" class="w-full flex items-center justify-between gap-3 px-4 py-3.5 text-start touch-target">
      <span class="text-sm font-semibold text-slate-800 dark:text-white">${label}</span>
      <span class="flex items-center gap-2 text-sm text-slate-500">${value}${extra}</span>
    </button>`;
  return `
    <button type="button" onclick="editUser('${shellEsc(user.id)}')" class="hub-card hub-row w-full flex items-center gap-3 p-3.5 text-start touch-target">
      <span class="w-11 h-11 rounded-full alb-mark flex items-center justify-center text-white font-bold flex-shrink-0">${shellEsc(shellInitial(user.name))}</span>
      <span class="flex-1 min-w-0"><span class="block truncate font-bold text-slate-900 dark:text-white">${shellEsc(user.name || 'User')}</span><span class="block text-xs text-slate-500">${shellEsc(shellRoleLabel(user.role, isAr))}${user.email ? ` · <span dir="ltr">${shellEsc(user.email)}</span>` : ''}</span></span>
      <i data-lucide="${isAr ? 'chevron-left' : 'chevron-right'}" class="w-4 h-4 text-slate-400"></i>
    </button>
    <div class="hub-section-title mt-5">${isAr ? 'المظهر' : 'Appearance'}</div>
    <div class="hub-card divide-y divide-slate-200 dark:divide-slate-700">
      <div class="flex items-center justify-between gap-3 px-4 py-3">
        <span class="text-sm font-semibold text-slate-800 dark:text-white">${isAr ? 'الوضع الداكن' : 'Dark mode'}</span>
        <button type="button" role="switch" aria-checked="${dark ? 'true' : 'false'}" onclick="shellSetTheme('${dark ? 'light' : 'dark'}')" class="touch-target relative inline-flex h-7 w-12 flex-shrink-0 items-center rounded-full transition-colors ${dark ? 'bg-emerald-500' : 'bg-slate-300 dark:bg-slate-600'}" aria-label="${isAr ? 'الوضع الداكن' : 'Dark mode'}"><span class="absolute top-1 h-5 w-5 rounded-full bg-white shadow transition-all ${dark ? 'ltr:left-6 rtl:right-6' : 'ltr:left-1 rtl:right-1'}"></span></button>
      </div>
      ${row(isAr ? 'اتباع النظام' : 'Follow system theme', state.theme === 'system' ? (isAr ? 'مفعّل' : 'On') : (isAr ? 'متوقف' : 'Off'), "shellSetTheme('" + (state.theme === 'system' ? 'light' : 'system') + "')")}
      ${row(isAr ? 'اللغة' : 'Language', isAr ? 'العربية ›' : 'English ›', 'toggleLanguage()')}
    </div>
  `;
}

// ---------- one-time onboarding (packaged app only) ----------

const SHELL_ONBOARDED_KEY = 'albayan_onboarded_v1';
let _onboardingStep = 0;

function shellShouldShowOnboarding() {
  if (!state.currentUser || IS_STUDIO_SHELL || !shellIsNativeApp()) return false;
  try { return localStorage.getItem(SHELL_ONBOARDED_KEY) !== '1'; } catch (_) { return false; }
}

function dismissMobileOnboarding() {
  try { localStorage.setItem(SHELL_ONBOARDED_KEY, '1'); } catch (_) {}
  _onboardingStep = 0;
  document.getElementById('mobile-onboarding')?.remove();
}

function onboardingStep(delta) {
  _onboardingStep = Math.max(0, Math.min(2, _onboardingStep + delta));
  const host = document.getElementById('mobile-onboarding');
  if (!host) return;
  host.outerHTML = renderMobileOnboarding();
  const fresh = document.getElementById('mobile-onboarding');
  if (fresh && typeof IconQueue !== 'undefined') IconQueue.schedule(fresh);
}

function renderMobileOnboarding() {
  const isAr = state.language === 'ar';
  const slides = [
    { icon: 'briefcase', title: isAr ? 'مكتب إعلاناتك في جيبك' : 'Your ad office, in your pocket', text: isAr ? 'الوصولات والعملاء والإعلانات والتوصيل — في مكان واحد.' : 'Receipts, customers, ads and deliveries — all in one place.' },
    { icon: 'hand-coins', title: isAr ? 'حصّل الديون أينما كنت' : 'Collect debts on the go', text: isAr ? 'سجّل دفعة أو أرسل سائقاً، ويُسوّى النقد تلقائياً.' : 'Record a payment or send a driver; cash is reconciled automatically.' },
    { icon: 'languages', title: isAr ? 'بالعربية والإنجليزية، كما تحب' : 'Arabic & English, your way', text: isAr ? 'دعم كامل من اليمين لليسار، الدينار والدولار، فاتح أو داكن.' : 'Full right-to-left, LYD & USD, dark or light.' }
  ];
  const step = Math.max(0, Math.min(slides.length - 1, _onboardingStep));
  const slide = slides[step];
  const last = step === slides.length - 1;
  return `
    <div id="mobile-onboarding" class="fixed inset-0 z-[70] flex flex-col bg-white dark:bg-slate-950 p-6" dir="${isAr ? 'rtl' : 'ltr'}" role="dialog" aria-modal="true">
      <div class="flex items-center justify-between">
        ${step > 0 ? `<button type="button" onclick="onboardingStep(-1)" class="touch-target flex h-11 w-11 items-center justify-center rounded-full bg-slate-100 dark:bg-slate-800" aria-label="${isAr ? 'رجوع' : 'Back'}"><i data-lucide="${isAr ? 'chevron-right' : 'chevron-left'}" class="w-5 h-5"></i></button>` : '<span></span>'}
        <button type="button" onclick="dismissMobileOnboarding()" class="touch-target min-h-11 px-3 text-sm font-bold text-slate-500">${isAr ? 'تخطّي' : 'Skip'}</button>
      </div>
      <div class="flex flex-1 flex-col items-center justify-center text-center">
        <span class="mb-6 flex h-24 w-24 items-center justify-center rounded-3xl alb-mark text-white shadow-xl"><i data-lucide="${slide.icon}" class="w-12 h-12"></i></span>
        <h2 class="text-2xl font-extrabold text-slate-900 dark:text-white">${slide.title}</h2>
        <p class="mt-3 max-w-xs text-sm text-slate-500 dark:text-slate-400">${slide.text}</p>
      </div>
      <div>
        <div class="mb-4 flex justify-center gap-2">${slides.map((_, i) => `<span class="h-2 rounded-full ${i === step ? 'w-6 bg-blue-600' : 'w-2 bg-slate-300 dark:bg-slate-700'}"></span>`).join('')}</div>
        <button type="button" onclick="${last ? 'dismissMobileOnboarding()' : 'onboardingStep(1)'}" class="touch-target w-full min-h-14 rounded-2xl bg-blue-600 hover:bg-blue-700 text-white text-base font-bold">${last ? (isAr ? 'ابدأ الآن' : 'Get started') : (isAr ? 'التالي' : 'Next')}</button>
      </div>
    </div>
  `;
}

// ---------- compact list rows (Receipts · Customers · Pages · Team) ----------
// One-line summary rows; each expands in place to the app's full card (every button still works).

const _shellExpanded = new Set();
const _shellCollapsed = new Set();

function shellRowKey(kind, id) {
  return `${kind}:${id}`;
}

function shellRowIsOpen(kind, id, defaultOpen = false) {
  const key = shellRowKey(kind, id);
  return _shellExpanded.has(key) || (defaultOpen && !_shellCollapsed.has(key));
}

function shellRowDomId(kind, id, part) {
  // Encode every code point, including punctuation, so imported ids cannot
  // collide after sanitizing and cannot become HTML or selector syntax.
  const encode = value => Array.from(String(value || ''), char => char.codePointAt(0).toString(16)).join('-');
  return `shell-${encode(kind)}-${encode(id)}-${part}`;
}

function shellToggleRow(kind, id) {
  const key = shellRowKey(kind, id);
  const buttonId = shellRowDomId(kind, id, 'toggle');
  const button = document.getElementById(buttonId);
  const open = button ? button.getAttribute('aria-expanded') === 'true' : shellRowIsOpen(kind, id);
  if (open) { _shellExpanded.delete(key); _shellCollapsed.add(key); }
  else {
    // From 1280 px the details show in one panel beside the list (workspace-layout.css): one record at a time there.
    if (typeof matchMedia === 'function' && matchMedia('(min-width: 1280px)').matches) for (const other of [..._shellExpanded]) if (other.startsWith(`${kind}:`)) _shellExpanded.delete(other);
    _shellExpanded.add(key); _shellCollapsed.delete(key);
  }
  render();
  // Rendering replaces the button; preserve keyboard focus without jumping
  // the page back to its top or opening an unrelated record.
  document.getElementById(buttonId)?.focus({ preventScroll: true });
}

function shellAvatar(initial, tone = 'blue', extra = '') {
  const tones = {
    blue: 'bg-blue-50 text-blue-700 dark:bg-blue-900/30 dark:text-blue-300',
    emerald: 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-300',
    amber: 'bg-amber-100 text-amber-700 dark:bg-amber-900/30 dark:text-amber-300',
    rose: 'bg-rose-100 text-rose-700 dark:bg-rose-900/30 dark:text-rose-300',
    slate: 'bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300',
    brand: 'alb-mark text-white'
  };
  return `<span class="w-11 h-11 rounded-full ${tones[tone] || tones.blue} flex items-center justify-center font-bold flex-shrink-0 ${extra}">${shellEsc(initial)}</span>`;
}

function shellSummaryButton({ kind, id, avatar, title, sub, trailing = '', open = false }) {
  const isAr = state.language === 'ar';
  const safeKind = shellEsc(kind);
  const safeId = shellEsc(id);
  return `
      <button type="button" id="${shellRowDomId(kind, id, 'toggle')}" data-shell-kind="${safeKind}" data-shell-id="${safeId}" onclick="shellToggleRow(this.dataset.shellKind, this.dataset.shellId)" aria-expanded="${open ? 'true' : 'false'}" aria-controls="${shellRowDomId(kind, id, 'details')}" class="shell-summary-button ${avatar ? 'has-avatar' : ''} w-full p-3.5 text-start touch-target">
        ${avatar ? `<span class="shell-summary-avatar" aria-hidden="true">${avatar}</span>` : ''}
        <span class="shell-summary-main min-w-0">
          <span class="shell-summary-title block text-[15px] font-bold text-slate-900 dark:text-white">${title}</span>
          ${sub ? `<span class="shell-summary-sub block text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">${sub}</span>` : ''}
        </span>
        ${trailing ? `<span class="shell-summary-trailing">${trailing}</span>` : ''}
        <span class="shell-summary-disclosure"><span>${open ? (isAr ? 'إخفاء' : 'Hide') : (isAr ? 'التفاصيل' : 'Details')}</span><i data-lucide="${open ? 'chevron-up' : 'chevron-down'}" class="w-4 h-4 flex-shrink-0" aria-hidden="true"></i></span>
      </button>`;
}

function shellDirectoryFact(label, value, tone = '') {
  return `<div class="workspace-record-fact ${tone}"><dt>${shellEsc(label)}</dt><dd>${value}</dd></div>`;
}

// Only fixed application handlers are accepted. Record IDs remain data, never
// executable JavaScript, including imported IDs containing quotes or Unicode.
function shellRecordAction(action, id, label, icon = 'arrow-up-right') {
  const handlers = {
    editCustomer: 'editCustomer(this.dataset.recordId)',
    customerStatement: 'openCustomerStatement(this.dataset.recordId)',
    receiptAds: 'openReceiptAds(this.dataset.recordId)',
    receiptPhotos: 'openReceiptPhotoViewer(this.dataset.recordId, 0)',
    editReceipt: 'editReceipt(this.dataset.recordId)',
    editPage: 'editPage(this.dataset.recordId)',
    editUser: 'editUser(this.dataset.recordId)'
  };
  if (!handlers[action]) return '';
  return `<button type="button" class="workspace-record-action" data-record-action="${action}" data-record-id="${shellEsc(id)}" onclick="${handlers[action]}"><i data-lucide="${shellEsc(icon)}" aria-hidden="true"></i><span>${shellEsc(label)}</span></button>`;
}

function shellListRow({ kind, id, avatar, title, sub, trailing = '', facts = '', actions = '', card = '', open = false, accent = '' }) {
  const safeKind = shellEsc(kind);
  const safeId = shellEsc(id);
  return `
    <article class="hub-card shell-row workspace-record ${open ? 'is-open' : ''}" data-shell-row="${safeKind}" data-shell-row-id="${safeId}"${accent ? ` style="border-inline-start:4px solid ${shellEsc(accent)}"` : ''}>
      ${shellSummaryButton({ kind, id, avatar, title, sub, trailing, open })}
      ${!open && facts ? `<dl class="workspace-record-facts">${facts}</dl>` : ''}
      ${!open && actions ? `<footer class="workspace-record-actions">${actions}</footer>` : ''}
      ${card ? `<div id="${shellRowDomId(kind, id, 'details')}" class="shell-row-body" aria-labelledby="${shellRowDomId(kind, id, 'toggle')}"${open ? '' : ' hidden'}>${open ? `<button type="button" class="shell-panel-close" data-shell-kind="${safeKind}" data-shell-id="${safeId}" onclick="shellToggleRow(this.dataset.shellKind, this.dataset.shellId)"><i data-lucide="x"></i>${state.language === 'ar' ? 'إغلاق' : 'Close'}</button>` : ''}${card}</div>` : ''}
    </article>`;
}

// Table lists (Ads, Deliveries): on phones a summary row expands each detail row;
// on desktop the summary rows are hidden and the table stays a table (style.css).
function shellTableSummaryRow(kind, id, fields, colspan) {
  const open = shellRowIsOpen(kind, id);
  return `<tr class="shell-tr-summary ${open ? 'is-open' : ''}" data-shell-row="${shellEsc(kind)}" data-shell-row-id="${shellEsc(id)}"><td colspan="${Number(colspan) || 1}" class="shell-tr-cell"><div class="shell-table-summary-layout ${fields.media ? 'has-media' : ''}">${fields.media ? `<div class="shell-summary-media">${fields.media}</div>` : ''}${shellSummaryButton({ kind, id, open, ...fields })}</div>${fields.extra || ''}</td></tr>`;
}

function shellTableDetailAttrs(kind, id) {
  return `id="${shellRowDomId(kind, id, 'details')}" data-shell-detail="${shellEsc(kind)}" data-shell-detail-id="${shellEsc(id)}"`;
}

function shellAdMedia(ad, isAr) {
  if (typeof renderAdPrimaryThumbnail !== 'function') return '';
  const privatePhoto = can('ads', 'viewPhotos') && getAdPhotoCount(ad) > 0;
  const metaSource = typeof metaAdThumbnailSrc === 'function' ? metaAdThumbnailSrc(ad) : '';
  // Delegate uploads and their protected endpoint to the existing renderer.
  // Do not attach arbitrary legacy URL schemes to a new image surface.
  if (!privatePhoto && metaSource && !isSafeReceiptPhotoSource(metaSource)) return '';
  return renderAdPrimaryThumbnail(ad, isAr);
}

function shellAdBudgetPreview(ad, isAr) {
  if (!ad?.metaAdId || typeof renderMetaAdBudgetSummary !== 'function') return '';
  const total = metaAdsPlannedTotalMinor(ad);
  const remaining = metaAdsTotalRemainingMinor(ad);
  const knownMinor = value => value != null && typeof value !== 'boolean'
    && String(value).trim() !== '' && Number.isFinite(Number(value)) && Number(value) >= 0;
  const hasRemainingField = Object.prototype.hasOwnProperty.call(ad, 'metaTotalRemainingBudgetMinor');
  const knownProgress = hasRemainingField
    ? knownMinor(ad.metaTotalRemainingBudgetMinor)
    : knownMinor(ad.metaSpendMinor);
  // This ratio is presentation only. Amounts, currency and open-ended budget
  // rules remain in the same authoritative renderer used by the full card.
  const percent = knownProgress && Number.isFinite(total) && total > 0 && Number.isFinite(remaining)
    ? Math.max(0, Math.min(100, (1 - remaining / total) * 100)) : null;
  return `<div class="shell-ad-budget" data-shell-ad-budget="${shellEsc(ad.id)}">
    ${renderMetaAdBudgetSummary(ad, isAr)}
    ${percent !== null ? `<div class="shell-budget-track" role="progressbar" aria-label="${isAr ? 'المستخدم من ميزانية Meta' : 'Meta budget used'}" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${percent.toFixed(1)}"><span style="width:${percent.toFixed(1)}%"></span></div>` : ''}
  </div>`;
}

function shellAdSummaryRow(ad, meta = {}) {
  const isAr = state.language === 'ar';
  const id = String(ad?.id || '');
  const name = meta.customer?.name || ad?.customerName || (meta.needsSetup ? (ad?.metaAdName || (isAr ? 'إعلان Meta جديد' : 'New Meta ad')) : (isAr ? 'غير معروف' : 'Unknown'));
  const tone = meta.needsSetup ? 'amber' : meta.isAdPaid ? 'emerald' : 'rose';
  const statusTones = { Pending: 'amber', Paused: 'slate', Completed: 'emerald', Canceled: 'rose', Lost: 'rose', Stopped: 'blue', Active: 'emerald' };
  const status = String(ad?.status || 'Active');
  const subParts = [];
  if (meta.adDisplayNum) subParts.push(`<bdi>#${meta.adDisplayNum}</bdi>`);
  if (ad?.metaAdName && ad.metaAdName !== name) subParts.push(`<span class="shell-ad-campaign">${shellEsc(ad.metaAdName)}</span>`);
  const pageName = meta.adPage?.name || ad?.metaPageName;
  if (pageName && pageName !== name) subParts.push(`${isAr ? 'الصفحة' : 'Page'}: ${shellEsc(pageName)}`);
  const accountName = ad?.metaAdAccountName || ad?.metaAdAccountId;
  if (accountName) subParts.push(`${isAr ? 'الحساب' : 'Account'}: ${shellEsc(accountName)}`);
  const start = new Date(ad?.startDate);
  if (!Number.isNaN(start.getTime()) && ad?.startDate) subParts.push(shellEsc(fmtDay(start)));
  if (meta.deliveryPerson?.name) subParts.push(shellEsc(meta.deliveryPerson.name));
  const amount = meta.needsSetup
    ? `<span class="text-xs font-bold text-amber-600">${isAr ? 'غير محدد' : 'Not set'}</span>`
    : `<span class="text-sm font-extrabold ${meta.isAdPaid ? 'text-slate-900 dark:text-white' : 'text-rose-600 dark:text-rose-400'}" dir="ltr">${shellEsc(shellUsd(Number(ad?.amountUSD) || 0))}</span>`;
  const pills = shellPill(shellEsc(trStatus(status)), statusTones[status] || 'slate')
    + (meta.needsSetup ? shellPill(isAr ? 'يحتاج إكمال' : 'Needs setup', 'amber') : (!meta.isAdPaid ? shellPill(isAr ? 'دين غير مدفوع' : 'Unpaid debt', 'rose') : ''));
  const media = shellAdMedia(ad, isAr);
  return shellTableSummaryRow('ads', id, {
    avatar: media ? '' : shellAvatar(shellInitial(name), tone),
    title: shellEsc(name),
    sub: subParts.join(' · '),
    trailing: `${amount}<span class="shell-summary-pills">${pills}</span>`,
    media,
    extra: shellAdBudgetPreview(ad, isAr)
  }, 10);
}

function shellReceiptRow(receipt, customer, card, meta = {}) {
  const isAr = state.language === 'ar';
  const id = String(receipt?.id || '');
  const name = customer?.name || receipt?.customerName || (isAr ? 'غير معروف' : 'Unknown');
  const serial = meta.displayFinalNo || meta.displayTempNo || '';
  const when = receipt?.createdAt || receipt?.startDate ? fmtDay(receipt.createdAt || receipt.startDate) : '';
  const paymentState = getReceiptPaymentState(receipt);
  let tone = 'emerald';
  let pill = shellPill(isAr ? 'مدفوع' : 'Paid', 'emerald');
  if (meta.destroyed) { tone = 'rose'; pill = shellPill(isAr ? 'تالف' : 'Destroyed', 'rose'); }
  else if (meta.hasCustomerDebt) { tone = 'rose'; pill = shellPill(isAr ? 'دين العميل' : 'Customer debt', 'rose'); }
  else if (paymentState === 'canceled') { tone = 'slate'; pill = shellPill(isAr ? 'ملغى' : 'Canceled', 'slate'); }
  else if (paymentState === 'lost') { tone = 'rose'; pill = shellPill(isAr ? 'ضائع' : 'Lost', 'rose'); }
  else if (paymentState !== 'paid') { tone = 'amber'; pill = shellPill(isAr ? 'غير مدفوع' : 'Unpaid', 'amber'); }
  const amountLyd = meta.hasCustomerDebt && meta.collectionTarget
    ? Number(meta.collectionTarget.amountLocal) || 0
    : Number(receipt?.amountLocal) || 0;
  const trailing = pill;
  const facts = meta.destroyed ? '' :
    shellDirectoryFact(meta.hasCustomerDebt ? (isAr ? 'دين العميل' : 'Customer owes') : (isAr ? 'قيمة الوصل' : 'Receipt value'), `<span dir="ltr">${shellEsc(shellLyd(amountLyd))}</span>`, meta.hasCustomerDebt ? 'is-debt' : '')
    + shellDirectoryFact(meta.hasCustomerDebt ? (isAr ? 'دين مرتبط بإعلانات' : 'Debt linked to ads') : (isAr ? 'المستخدم للإعلانات' : 'Used for ads'), `<span dir="ltr">${shellEsc(shellUsd(meta.displayedUsedUSD || 0))}</span>`)
    + shellDirectoryFact(meta.hasCustomerDebt ? (isAr ? 'دين غير مخصص' : 'Unassigned debt') : (isAr ? 'الرصيد المتاح' : 'Available balance'), `<span dir="ltr">${shellEsc(shellUsd(meta.displayedRemainingUSD || 0))}</span>`, meta.hasCustomerDebt ? 'is-debt' : 'is-credit');
  let actions = '';
  if (!meta.destroyed) {
    if (meta.canSeeReceiptAds) actions += shellRecordAction('receiptAds', id, `${isAr ? 'الإعلانات' : 'Ads'} ${Number(meta.linkedAdCount) || 0}`, 'megaphone');
    if (meta.receiptPhotoCount > 0) actions += shellRecordAction('receiptPhotos', id, `${isAr ? 'الصور' : 'Photos'} ${meta.receiptPhotoCount}`, 'images');
    if (meta.canEditThisReceipt) actions += shellRecordAction('editReceipt', id, isAr ? 'تعديل' : 'Edit', 'pencil');
  }
  const subParts = [];
  if (meta.receiptDisplayNum) subParts.push(`<bdi>#${meta.receiptDisplayNum}</bdi>`);
  if (serial) subParts.push(`${isAr ? 'رقم' : 'No.'} <bdi>${shellEsc(serial)}</bdi>${meta.displayTempNo && !meta.displayFinalNo ? (isAr ? ' (مؤقت)' : ' (temp)') : ''}`);
  if (when) subParts.push(`<bdi>${shellEsc(when)}</bdi>`);
  if (receipt?.collected && !meta.destroyed) subParts.push(isAr ? 'مُحصَّل' : 'collected');
  const open = shellRowIsOpen('receipts', id, (meta.receiptRecordFilter && meta.receiptRecordFilter === id));
  return shellListRow({
    kind: 'receipts', id, open, card,
    avatar: shellAvatar(shellInitial(name), tone),
    title: shellEsc(name),
    sub: subParts.join(' · '),
    trailing, facts, actions
  });
}

function shellCustomerRow(customer, stats, card, meta = {}) {
  const isAr = state.language === 'ar';
  const id = String(customer?.id || '');
  const phones = Array.isArray(meta.phones) ? meta.phones.filter(Boolean) : [];
  const sub = meta.canSeeContacts
    ? (phones.length ? `<span dir="ltr">${shellEsc(phones[0])}</span>${phones.length > 1 ? ` +${phones.length - 1}` : ''}` : (isAr ? 'لا يوجد هاتف' : 'No phone'))
    : shellEsc(platformLabel(customer?.platform));
  let trailing = shellPill(shellEsc(platformLabel(customer?.platform)), 'slate');
  let tone = 'blue';
  if (meta.canSeeBalance && stats) {
    const bal = customerBalanceView(stats);
    const balancePill = bal.sign < 0
      ? shellPill(`${isAr ? 'مدين' : 'Owes'} ${shellEsc(shellLyd(bal.lyd))}`, 'rose')
      : bal.sign > 0
        ? shellPill(`${isAr ? 'رصيد' : 'Credit'} ${shellEsc(shellLyd(bal.lyd))}`, 'blue')
        : shellPill(isAr ? 'مسدَّد' : 'Settled', 'slate');
    tone = bal.sign < 0 ? 'rose' : 'blue';
    trailing = balancePill;
  }
  const facts = meta.canSeeBalance && stats
    ? shellDirectoryFact(isAr ? 'إجمالي المدفوع' : 'Total paid', `<span dir="ltr">${shellEsc(shellLyd(stats.totalPaidLYD || 0))}</span>`)
      + shellDirectoryFact(isAr ? 'تكلفة الإعلانات' : 'Ad charges', `<span dir="ltr">${shellEsc(shellLyd(stats.totalSpentLYD || 0))}</span>`)
    : '';
  // The card offers the likely next steps. "Pay debt from company funds" (Admin only) is in the details:
  // it was the widest button on every card and is rarely the next step.
  let actions = (meta.linkedReceiptsButton || '') + (meta.linkedPagesButton || '');
  if (meta.canSeeBalance && shellCanOpen('receipts')) actions += shellRecordAction('customerStatement', id, isAr ? 'كشف حساب' : 'Statement', 'scroll-text');
  if (meta.canEditThisCustomer) actions += shellRecordAction('editCustomer', id, isAr ? 'تعديل' : 'Edit', 'pencil');
  return shellListRow({
    kind: 'customers', id, card,
    open: shellRowIsOpen('customers', id),
    avatar: shellAvatar(shellInitial(customer?.name), tone),
    title: shellEsc(customer?.name || ''),
    sub: `${meta.displayNum ? `<bdi>#${meta.displayNum}</bdi> · ` : ''}${sub}`, trailing, facts, actions
  });
}

function shellPageRow(page, card, meta = {}) {
  const isAr = state.language === 'ar';
  const id = String(page?.id || '');
  const owners = Array.isArray(meta.linkedCustomers) ? meta.linkedCustomers : [];
  const subParts = [];
  if (page?.category) subParts.push(shellEsc(page.category));
  const pills = [];
  if (meta.isMetaImportedPage) pills.push(shellPill('Meta', 'blue'));
  if (meta.needsPageOwner) pills.push(shellPill(isAr ? 'يحتاج مالك' : 'Needs owner', 'amber'));
  const facts = shellDirectoryFact(isAr ? 'المالك' : 'Owner', shellEsc(owners.map(owner => owner.name || '').join('، ') || (isAr ? 'غير معين' : 'Not assigned')))
    + (meta.canSeePageAds ? shellDirectoryFact(isAr ? 'الإعلانات المرتبطة' : 'Linked ads', String(Number(meta.pageStats?.totalAds) || 0)) : '')
    + (meta.canSeePageFinancials && meta.pageStats ? shellDirectoryFact(isAr ? 'تكلفة الإعلانات' : 'Ad charges', `<span dir="ltr">${shellEsc(shellUsd(meta.pageStats.totalSpendUSD || 0))}</span>`) : '');
  const actions = can('pages', 'edit') ? shellRecordAction('editPage', id, meta.needsPageOwner ? (isAr ? 'تعيين المالك' : 'Assign owner') : (isAr ? 'تعديل الصفحة' : 'Edit page'), meta.needsPageOwner ? 'user-plus' : 'pencil') : '';
  return shellListRow({
    kind: 'pages', id, card,
    open: shellRowIsOpen('pages', id),
    avatar: shellAvatar(shellInitial(page?.name), meta.needsPageOwner ? 'amber' : 'blue'),
    title: shellEsc(page?.name || ''),
    sub: subParts.join(' · ') || (isAr ? 'صفحة فيسبوك' : 'Facebook page'),
    trailing: pills.join(''), facts, actions
  });
}

function shellUserRow(user, card, meta = {}) {
  const isAr = state.language === 'ar';
  const id = String(user?.id || '');
  const roleLabel = shellRoleLabel(user?.role, isAr);
  const rolePill = shellPill(shellEsc(roleLabel), isAdminRole(user?.role) ? 'rose' : isDeliveryRole(user?.role) ? 'blue' : 'slate');
  return shellListRow({
    kind: 'users', id, card,
    open: shellRowIsOpen('users', id),
    avatar: shellAvatar(shellInitial(user?.name), 'brand'),
    title: `${shellEsc(user?.name || '')}${String(user?.id) === String(state.currentUser?.id) ? ` <span class="text-[11px] font-semibold text-blue-600">${isAr ? '(أنت)' : '(You)'}</span>` : ''}`,
    sub: `<span dir="ltr">${shellEsc(user?.email || '')}</span>`,
    trailing: rolePill,
    actions: meta.canEditThisUser ? shellRecordAction('editUser', id, isAr ? 'تعديل الملف' : 'Edit profile', 'pencil') : ''
  });
}
