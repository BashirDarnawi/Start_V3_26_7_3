// SERVICES HUB, SMART SYSTEMS, PLANS, CHARGE WALLET AND WALLET SCREENS: one phone-first layout for
// web/iOS/Android. Prices come ONLY from the server plan catalog (state.subscriptionPlans); purchases
// go through SUBSCRIPTIONS.purchasePlan. The iPhone app sells nothing (inAppPurchasingHidden).

// ---------- shared helpers ----------

function hubText(en, ar) {
  return state.language === 'ar' ? ar : en;
}

function hubEsc(value) {
  return Security.escapeHtml(String(value === null || value === undefined ? '' : value));
}

// iPhone app: stands where a buy or top-up button was. Names no other way to pay; no link.
function hubNoPurchaseLine(cls = 'text-center') {
  return `<p class="text-xs text-slate-500 dark:text-slate-400 ${cls}">${hubText('Purchases are not available in this app.', 'الشراء غير متاح في هذا التطبيق.')}</p>`;
}

// Days left on the current user's subscription rows for a service (null with no dated active row,
// e.g. an Admin, who is granted everything).
function hubDaysLeft(serviceId) {
  const expiry = typeof getSubscriptionExpiryForCurrentUser === 'function'
    ? getSubscriptionExpiryForCurrentUser(serviceId)
    : null;
  if (!expiry) return null;
  return Math.max(0, Math.ceil((expiry - Date.now()) / TIME_CONSTANTS.MILLISECONDS_PER_DAY));
}

// The server plan selling exactly this one service (`svc:<id>`, or a single-service plan). Null until
// the catalog loads: the hub then shows "Subscribe", never an invented price.
function hubPlanForService(serviceId) {
  const sid = String(serviceId || '');
  const plans = Array.isArray(state.subscriptionPlans) ? state.subscriptionPlans : [];
  return plans.find(p => p && String(p.id) === `svc:${sid}`)
    || plans.find(p => p && Array.isArray(p.serviceIds) && p.serviceIds.length === 1 && p.serviceIds[0] === sid)
    || null;
}

// A wallet amount as people read it (DESIGN.md 5.4): "$12.00", "75.00 LYD", in Arabic "75.00 د.ل".
// walletFormatMinor() keeps writing "75.00 LYD" because its text is also stored in audit lines.
function walletShow(minor, currency, sign = '') {
  const code = walletNormalizeCurrency(currency);
  const major = walletFromMinor(minor, code);
  const value = Number.isFinite(major) ? major : 0;
  return code === 'USD' ? fmtUsd(value, sign) : code === 'LYD' ? fmtLyd(value, sign) : moneyPiece(`${sign}${fmt2(value)} ${code}`);
}

// A rate beside an amount: its own decimals when it has more than two (7.105 stays 7.105), else as an amount.
function walletRateText(rate) {
  const n = Number(rate);
  const text = (String(n).split('.')[1] || '').length > 2 ? String(n) : fmt2(n);
  return state.language === 'ar' ? moneyPiece(`${text} د.ل`, true) : `${text} LYD`;
}

// A price on a pill: never below zero.
function hubMoney(minor, currency = 'LYD') {
  return walletShow(Math.max(0, Number(minor) || 0), currency);
}

function hubPeriodLabel(durationDays) {
  const days = Number(durationDays) || 30;
  if (days === 30 || days === 31) return hubText('/ month', '/ شهر');
  if (days === 365 || days === 360) return hubText('/ year', '/ سنة');
  return hubText(`/ ${days} days`, `/ ${days} يوم`);
}

function hubPriceLabel(serviceId) {
  const plan = hubPlanForService(serviceId);
  if (!plan) return '';
  const price = Math.max(0, Number(plan.priceMinor) || 0);
  if (price <= 0) return hubText('Free', 'مجاني');
  return `${hubMoney(price, plan.currency || 'LYD')} ${hubPeriodLabel(plan.durationDays)}`;
}

// One status object drives every pill: coming -> "Coming soon"; active -> "Active · N d" (amber
// "Expires in N d" at ≤ 7 days); admin -> "Included" (an Admin is granted every service); locked ->
// the catalog price or "Subscribe" ("Not active" in the iPhone app: no price to pay).
function hubServiceStatus(serviceId) {
  const sid = String(serviceId || '');
  const svc = SERVICES[sid] || SMART_SYSTEMS_CHILDREN[sid];
  const locked = price => ({ kind: 'locked', label: inAppPurchasingHidden() ? hubText('Not active', 'غير مفعّلة') : (price || hubText('Subscribe', 'اشترك')), tone: 'blue', days: null });
  if (!svc) return locked('');
  if (svc.comingSoon) return { kind: 'coming', label: hubText('Coming soon', 'قريباً'), tone: 'slate', days: null };
  const required = Array.isArray(svc.requiredSubscriptions) && svc.requiredSubscriptions.length
    ? svc.requiredSubscriptions
    : [sid];
  let days = null;
  for (const rid of required) {
    const d = hubDaysLeft(rid);
    if (d !== null && (days === null || d > days)) days = d;
  }
  if (days !== null) {
    const soon = days <= 7;
    return {
      kind: 'active',
      days,
      soon,
      tone: soon ? 'amber' : 'emerald',
      label: soon
        ? hubText(`Expires in ${days} d`, `ينتهي خلال ${days} يوم`)
        : hubText(`Active · ${days} d`, `نشط · ${days} يوم`)
    };
  }
  if (!svc.requiresSubscription) return { kind: 'admin', label: hubText('Open', 'فتح'), tone: 'emerald', days: null };
  if (isCurrentUserAdmin()) return { kind: 'admin', label: hubText('Included', 'ضمن حسابك'), tone: 'emerald', days: null };
  return locked(hubPriceLabel(required[0] || sid));
}

function hubPill(label, tone = 'slate', extraClass = '') {
  const tones = {
    emerald: 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-300',
    amber: 'bg-amber-100 text-amber-700 dark:bg-amber-900/30 dark:text-amber-300',
    rose: 'bg-rose-100 text-rose-700 dark:bg-rose-900/30 dark:text-rose-300',
    blue: 'bg-blue-50 text-blue-700 dark:bg-blue-900/30 dark:text-blue-300',
    slate: 'bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300'
  };
  return `<span class="inline-flex items-center whitespace-nowrap rounded-full px-2.5 py-1 text-[10px] font-bold ${tones[tone] || tones.slate} ${extraClass}">${label}</span>`;
}

function hubServiceIcon(service, sizeClass = 'w-11 h-11', iconClass = 'w-5 h-5') {
  return `<span class="${sizeClass} rounded-2xl bg-gradient-to-br ${hubEsc(service.color || 'from-slate-500 to-slate-600')} flex items-center justify-center text-white shadow-md flex-shrink-0"><i data-lucide="${hubEsc(service.icon || 'box')}" class="${iconClass}"></i></span>`;
}

function hubBackButton(targetView = 'services-hub') {
  const isRTL = state.language === 'ar';
  return `<button type="button" onclick="navigateTo('${hubEsc(targetView)}')" class="touch-target flex h-11 w-11 items-center justify-center rounded-full bg-white/80 dark:bg-slate-800/80 border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200" aria-label="${hubText('Back', 'رجوع')}"><i data-lucide="${isRTL ? 'chevron-right' : 'chevron-left'}" class="w-5 h-5"></i></button>`;
}

function hubPageHeader(title, { backTo = 'services-hub', trailing = '' } = {}) {
  return `
    <div class="flex items-center gap-3 mb-5">
      ${hubBackButton(backTo)}
      <h1 class="flex-1 min-w-0 truncate text-2xl font-extrabold tracking-tight text-slate-900 dark:text-white">${title}</h1>
      ${trailing}
    </div>`;
}

// Wallet balance card (hub, plans). iPhone app: the balance, then the neutral line.
function hubWalletCard({ topUp = true, plansLink = false } = {}) {
  const uid = String(state.currentUser?.id || '');
  const balanceMinor = uid ? WALLET.getBalanceMinor(uid, 'LYD') : 0;
  const noBuy = inAppPurchasingHidden();
  return `
    <div class="hub-card flex items-center gap-3 p-3.5 ${noBuy ? 'mb-2' : 'mb-5'}">
      <button type="button" onclick="navigateTo('wallet')" class="flex flex-1 min-w-0 items-center gap-3 text-start touch-target">
        <span class="w-10 h-10 rounded-xl bg-emerald-100 dark:bg-emerald-900/30 text-emerald-600 dark:text-emerald-300 flex items-center justify-center flex-shrink-0"><i data-lucide="wallet" class="w-5 h-5"></i></span>
        <span class="min-w-0">
          <span class="block text-[11px] text-slate-500 dark:text-slate-400">${hubText('Wallet balance', 'رصيد المحفظة')}</span>
          <span class="block text-base font-extrabold text-slate-900 dark:text-white" dir="ltr">${hubEsc(walletShow(balanceMinor, 'LYD'))}</span>
        </span>
      </button>
      ${plansLink && !noBuy ? `<button type="button" onclick="navigateTo('plans')" class="touch-target min-h-10 rounded-full bg-slate-100 dark:bg-slate-800 px-3.5 text-xs font-bold text-slate-700 dark:text-slate-200">${hubText('Plans', 'الباقات')}</button>` : ''}
      ${topUp && !noBuy ? `<button type="button" onclick="hubOpenChargeWallet()" class="touch-target min-h-10 rounded-full bg-blue-50 dark:bg-blue-900/30 px-4 text-xs font-bold text-blue-700 dark:text-blue-300">${hubText('Top up', 'شحن')}</button>` : ''}
    </div>${noBuy ? hubNoPurchaseLine('text-center mb-5') : ''}`;
}

// The plan catalog once per session, for price pills only: the paywall fetches afresh before buying.
// A fetch that brought nothing (the connection dropped) may be asked again, but not before a pause, so
// the redraw that follows a failure and offline renders do not loop.
const HUB_PLANS_RETRY_MS = 30000;
let _hubPlansRequested = false;
let _hubPlansEmptyAt = 0;
function hubEnsurePlansLoaded() {
  if (!isServerModeEnabled() || _hubPlansRequested) return;
  if (Array.isArray(state.subscriptionPlans) && state.subscriptionPlans.length) return;
  if (typeof refreshSubscriptionPlans !== 'function') return;
  if (_hubPlansEmptyAt && Math.abs(Date.now() - _hubPlansEmptyAt) < HUB_PLANS_RETRY_MS) return;
  _hubPlansRequested = true;
  const settle = () => {
    // refreshSubscriptionPlans swallows its own error, so "nothing loaded" is read from the list itself.
    if (!(Array.isArray(state.subscriptionPlans) && state.subscriptionPlans.length)) {
      _hubPlansRequested = false;
      _hubPlansEmptyAt = Date.now();
    }
  };
  Promise.resolve().then(() => refreshSubscriptionPlans()).then(() => {
    settle();
    if (['services-hub', 'smart-systems', 'plans'].includes(state.currentView)) render();
  }).catch(settle);
}

function hubGreeting() {
  const hour = new Date().getHours();
  if (hour < 12) return hubText('Good morning', 'صباح الخير');
  if (hour < 18) return hubText('Good afternoon', 'مساء الخير');
  return hubText('Good evening', 'مساء الخير');
}

// ---------- Services Hub ----------

function renderServicesHub() {
  const userName = state.currentUser?.name || 'User';
  const isRTL = state.language === 'ar';
  hubEnsurePlansLoaded();

  const hubServices = Object.values(SERVICES)
    .slice()
    .filter(s => s && s.id && s.id !== 'placeholder_coming_soon')
    .sort((a, b) => (Number(a.order) || 999) - (Number(b.order) || 999));

  // Smart Systems children sold on their own (clothes, Ads Studio) are "Your services" rows once bought.
  const ownedChildren = Object.values(SMART_SYSTEMS_CHILDREN)
    .filter(c => c && !c.comingSoon && Array.isArray(c.requiredSubscriptions) && !c.requiredSubscriptions.includes('smart_systems'))
    .sort((a, b) => (Number(a.order) || 999) - (Number(b.order) || 999));

  const activeRows = [];
  const exploreTiles = [];
  for (const service of hubServices) {
    const status = hubServiceStatus(service.id);
    if (status.kind === 'active') activeRows.push({ service, status, onclick: `handleServiceClick('${hubEsc(service.id)}')` });
    else exploreTiles.push({ service, status, onclick: `handleServiceClick('${hubEsc(service.id)}')` });
  }
  for (const child of ownedChildren) {
    const status = hubServiceStatus(child.id);
    if (status.kind === 'active') activeRows.push({ service: child, status, onclick: `handleSmartSystemClick('${hubEsc(child.id)}')` });
  }

  const chevron = isRTL ? 'chevron-left' : 'chevron-right';
  const activeHtml = activeRows.map(({ service, status, onclick }) => `
    <button type="button" onclick="${onclick}" class="hub-card hub-row w-full flex items-center gap-3 p-3.5 text-start touch-target">
      ${hubServiceIcon(service)}
      <span class="flex-1 min-w-0">
        <span class="block truncate text-[15px] font-bold text-slate-900 dark:text-white">${hubEsc(isRTL ? service.nameAr : service.name)}</span>
        <span class="block truncate text-xs text-slate-500 dark:text-slate-400 mt-0.5">${hubEsc(isRTL ? service.descriptionAr : service.description)}</span>
      </span>
      ${hubPill(status.label, status.tone)}
      <i data-lucide="${chevron}" class="w-4 h-4 text-slate-400 flex-shrink-0"></i>
    </button>`).join('');

  // Not built yet: a plain card under "Coming soon" that opens nothing.
  const tile = ({ service, status, onclick }) => {
    const open = status.kind !== 'coming';
    const tag = open ? 'button' : 'div';
    return `
      <${tag} ${open ? `type="button" onclick="${onclick}" ` : ''}class="hub-card hub-tile relative overflow-hidden w-full p-4 text-start touch-target">
        <i data-lucide="${hubEsc(service.icon || 'box')}" class="hub-tile-watermark" aria-hidden="true"></i>
        <span class="relative block">
          ${hubServiceIcon(service)}
          <span class="mt-3 block line-clamp-2 leading-snug text-sm font-bold text-slate-900 dark:text-white">${hubEsc(isRTL ? service.nameAr : service.name)}</span>
          <span class="block line-clamp-2 text-[11px] text-slate-500 dark:text-slate-400 mt-0.5 mb-2.5">${hubEsc(isRTL ? service.descriptionAr : service.description)}</span>
          <span class="flex flex-wrap items-center gap-1.5">
            ${hubPill(status.label, status.tone)}
            ${service.hasChildren ? hubPill(`${(service.children?.length || 0)} ${hubText('systems', 'أنظمة')}`, 'slate') : ''}
            ${status.kind === 'locked' ? `<i data-lucide="lock" class="w-3.5 h-3.5 text-amber-500"></i>` : ''}
          </span>
        </span>
      </${tag}>`;
  };
  const soonTiles = exploreTiles.filter(item => item.status.kind === 'coming');
  const exploreHtml = exploreTiles.filter(item => item.status.kind !== 'coming').map(tile).join('');

  return `
    <div class="hub-shell">
      <div class="flex items-center gap-3 mb-4">
        <div class="w-11 h-11 rounded-full alb-mark flex items-center justify-center text-white text-base font-bold shadow-md flex-shrink-0">
          ${hubEsc(userName.charAt(0).toUpperCase())}
        </div>
        <div class="flex-1 min-w-0">
          <div class="text-xs text-slate-500 dark:text-slate-400">${hubGreeting()}</div>
          <div class="line-clamp-2 leading-tight text-base font-bold text-slate-900 dark:text-white">${isRTL ? `مرحباً، ${hubEsc(userName)}!` : `Welcome, ${hubEsc(userName)}!`}</div>
        </div>
        <div class="flex items-center gap-1.5">
          <button type="button" onclick="toggleTheme()" class="touch-target h-10 w-10 rounded-full bg-white/80 dark:bg-slate-800/80 border border-slate-200 dark:border-slate-700 flex items-center justify-center text-slate-700 dark:text-slate-200" aria-label="${hubText('Theme', 'المظهر')}"><i data-lucide="${state.theme === 'dark' ? 'moon' : state.theme === 'light' ? 'sun' : 'monitor'}" class="w-4 h-4"></i></button>
          <button type="button" onclick="toggleLanguage()" class="touch-target h-10 min-w-10 px-2 rounded-full bg-white/80 dark:bg-slate-800/80 border border-slate-200 dark:border-slate-700 flex items-center justify-center text-xs font-bold text-slate-700 dark:text-slate-200" aria-label="${hubText('Language', 'اللغة')}">${isRTL ? 'EN' : 'عربي'}</button>
          <button type="button" onclick="handleLogout()" class="touch-target h-10 w-10 rounded-full bg-rose-50 dark:bg-rose-900/20 text-rose-600 flex items-center justify-center" aria-label="${t('logout')}"><i data-lucide="log-out" class="w-4 h-4"></i></button>
        </div>
      </div>

      <h1 class="text-[26px] font-extrabold tracking-tight text-slate-900 dark:text-white mb-4">${hubText('Services Hub', 'مركز الخدمات')}</h1>

      ${hubWalletCard({ topUp: true, plansLink: false })}

      ${activeRows.length ? `
        <div class="hub-section-title">${hubText('Your services', 'خدماتك')}</div>
        <div class="space-y-2.5 mb-6">${activeHtml}</div>
      ` : ''}

      <div class="flex items-center justify-between mb-2.5">
        <div class="hub-section-title mb-0">${hubText('Explore', 'استكشف')}</div>
        ${inAppPurchasingHidden() ? '' : `<button type="button" onclick="navigateTo('plans')" class="touch-target min-h-10 px-2 text-[13px] font-semibold text-blue-600 dark:text-blue-300">${hubText('Plans & bundles', 'الباقات والاشتراكات')}</button>`}
      </div>
      <div class="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-4 gap-3">
        ${exploreHtml}
      </div>
      ${soonTiles.length ? `
        <div class="hub-section-title mt-6">${hubText('Coming soon', 'قريباً')}</div>
        <div class="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-4 gap-3" data-hub-soon>${soonTiles.map(tile).join('')}</div>
      ` : ''}
    </div>
  `;
}

// ---------- Smart Systems ----------

function renderSmartSystems() {
  const isRTL = state.language === 'ar';
  hubEnsurePlansLoaded();

  const children = Object.values(SMART_SYSTEMS_CHILDREN)
    .slice()
    .sort((a, b) => (Number(a.order) || 999) - (Number(b.order) || 999));

  const parentStatus = hubServiceStatus('smart_systems');
  const headerPill = parentStatus.kind === 'active'
    ? parentStatus.label
    : parentStatus.kind === 'admin'
      ? hubText('Included', 'ضمن حسابك')
      : hubText('Requires subscription', 'يتطلب اشتراكاً');
  const headerCta = parentStatus.kind === 'active' ? hubText('Renew', 'جدّد') : hubText('Subscribe', 'اشترك');

  const row = child => {
    const status = hubServiceStatus(child.id);
    const locked = status.kind === 'locked';
    const pillTone = locked ? 'rose' : status.tone;
    const pillLabel = locked ? hubText('Requires subscription', 'يتطلب اشتراكاً') : status.label;
    const tag = child.comingSoon ? 'div' : 'button';
    return `
      <${tag} ${child.comingSoon ? '' : `type="button" onclick="handleSmartSystemClick('${hubEsc(child.id)}')" `}class="hub-card hub-row w-full flex items-center gap-3 p-3.5 text-start touch-target">
        ${hubServiceIcon(child)}
        <span class="flex-1 min-w-0">
          <span class="block truncate text-[15px] font-bold text-slate-900 dark:text-white">${hubEsc(isRTL ? child.nameAr : child.name)}</span>
          <span class="block truncate text-xs text-slate-500 dark:text-slate-400 mt-0.5">${hubEsc(isRTL ? child.descriptionAr : child.description)}</span>
        </span>
        <span class="flex items-center gap-1.5 flex-shrink-0">
          ${hubPill(pillLabel, pillTone)}
          ${locked ? `<i data-lucide="lock" class="w-4 h-4 text-slate-400"></i>` : ''}
        </span>
      </${tag}>`;
  };
  const soon = children.filter(child => child.comingSoon);

  return `
    <div class="hub-shell">
      ${hubPageHeader(hubText('Smart Systems', 'الأنظمة الذكية'))}
      <div class="relative overflow-hidden rounded-3xl p-5 mb-5 text-white bg-gradient-to-br from-violet-700 to-fuchsia-600 shadow-xl">
        <div class="absolute -top-8 -end-5 w-36 h-36 rounded-full bg-white/15"></div>
        <div class="relative">
          <div class="flex items-center justify-between gap-3">
            <span class="text-xs text-white/70">${hubText('Business tools & portals', 'أدوات الأعمال والبوابات')}</span>
            <span class="rounded-full bg-white/20 px-2.5 py-1 text-[11px] font-bold">${headerPill}</span>
          </div>
          <div class="mt-2 text-2xl font-black">${hubText('Smart Systems', 'الأنظمة الذكية')}</div>
          <div class="mt-2 flex items-center justify-between gap-3">
            <span class="text-xs text-white/70">${children.length} ${hubText('systems', 'أنظمة')}</span>
            ${inAppPurchasingHidden() ? '' : `<button type="button" onclick="showSubscriptionModal('smart_systems', 'smart_systems')" class="touch-target min-h-10 rounded-full bg-white/20 px-4 text-xs font-bold text-white hover:bg-white/30">${headerCta}</button>`}
          </div>
        </div>
      </div>
      <div class="space-y-2.5">${children.filter(child => !child.comingSoon).map(row).join('')}</div>
      ${soon.length ? `<div class="hub-section-title mt-6">${hubText('Coming soon', 'قريباً')}</div><div class="space-y-2.5" data-hub-soon>${soon.map(row).join('')}</div>` : ''}
    </div>
  `;
}

// ---------- Plans & bundles ----------

let _plansViewFetchedAt = 0;
function plansEnsureFresh() {
  if (!isServerModeEnabled() || typeof refreshSubscriptionPlans !== 'function') return;
  if (Date.now() - _plansViewFetchedAt < 60000) return;
  _plansViewFetchedAt = Date.now();
  refreshSubscriptionPlans(true).then(() => { if (state.currentView === 'plans') render(); }).catch(() => {});
}

function hubServiceName(serviceId) {
  const svc = SERVICES[serviceId] || SMART_SYSTEMS_CHILDREN[serviceId];
  if (!svc) return String(serviceId || '');
  return state.language === 'ar' ? svc.nameAr : svc.name;
}

function hubPlanIsActive(plan) {
  const ids = Array.isArray(plan?.serviceIds) ? plan.serviceIds : [];
  if (!ids.length) return { active: false, days: null };
  let minDays = null;
  for (const sid of ids) {
    const d = hubDaysLeft(sid);
    if (d === null) return { active: false, days: null };
    if (minDays === null || d < minDays) minDays = d;
  }
  return { active: true, days: minDays };
}

function renderPlanRow(plan) {
  const isRTL = state.language === 'ar';
  const isBundle = Array.isArray(plan.serviceIds) && plan.serviceIds.length > 1;
  // iPhone app: a read-only row, with no price, offer badge or buy button.
  const noBuy = inAppPurchasingHidden();
  const bestValue = !noBuy && (plan.badge === 'best_value' || isBundle);
  const price = Math.max(0, Number(plan.priceMinor) || 0);
  const { active, days } = hubPlanIsActive(plan);
  const soon = active && days !== null && days <= 7;
  // Owner decision, Nov 2026: a plan for unbuilt services is shown but not sold here.
  const unbuilt = (plan.serviceIds || []).every(sid => (SERVICES[sid] || SMART_SYSTEMS_CHILDREN[sid])?.comingSoon);
  const includes = (Array.isArray(plan.serviceIds) ? plan.serviceIds : []).map(sid =>
    `<span class="rounded-full bg-slate-100 dark:bg-slate-800 px-2.5 py-1 text-[11px] font-semibold text-slate-600 dark:text-slate-300">${hubEsc(hubServiceName(sid))}</span>`).join('');
  return `
    <div class="hub-card p-4">
      <div class="flex items-center justify-between gap-2 mb-1">
        <span class="text-[15px] font-bold text-slate-900 dark:text-white">${hubEsc((isRTL ? plan.nameAr : plan.name) || plan.id)}</span>
        ${bestValue ? `<span class="rounded-full bg-gradient-to-r from-blue-600 to-teal-400 px-2.5 py-1 text-[10px] font-extrabold text-white">${hubText('Best value', 'الأفضل قيمة')}</span>` : ''}
      </div>
      ${isBundle ? `<div class="flex flex-wrap gap-1.5 my-1.5">${includes}</div>` : `<div class="text-xs text-slate-500 dark:text-slate-400">${hubText('Single service', 'خدمة واحدة')}</div>`}
      ${!noBuy && Number(plan.savingsPct) > 0 ? `<div class="mt-1 text-[11px] font-bold text-emerald-600 dark:text-emerald-400">${hubText(`Save ${Number(plan.savingsPct)}%`, `وفّر ${Number(plan.savingsPct)}%`)}</div>` : ''}
      <div class="mt-2.5 flex items-center justify-between gap-3">
        ${noBuy || unbuilt ? '' : `<span class="text-lg font-black text-slate-900 dark:text-white" dir="ltr">${price > 0 ? hubEsc(hubMoney(price, plan.currency || 'LYD')) : hubText('Free', 'مجاني')} <span class="text-xs font-semibold text-slate-500">${hubEsc(hubPeriodLabel(plan.durationDays))}</span></span>`}
        ${unbuilt ? hubPill(hubText('Coming soon', 'قريباً')) : active ? hubPill(soon ? hubText(`Expires in ${days} d`, `ينتهي خلال ${days} يوم`) : hubText(`Active · ${days} d`, `نشط · ${days} يوم`), soon ? 'amber' : 'emerald') : noBuy ? hubPill(hubText('Not active', 'غير مفعّلة')) : ''}
      </div>
      ${noBuy || unbuilt ? '' : `<button type="button" onclick="openPlanPaywall('${hubEsc(plan.id)}')" class="touch-target mt-3 w-full min-h-12 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-sm font-bold btn-shine">${active ? hubText('Renew', 'جدّد') : hubText('Subscribe', 'اشترك')}</button>`}
    </div>`;
}

function renderPlansView() {
  plansEnsureFresh();
  const plans = (Array.isArray(state.subscriptionPlans) ? state.subscriptionPlans : [])
    .filter(p => p && p.id && Array.isArray(p.serviceIds) && p.serviceIds.length)
    .slice()
    .sort((a, b) => {
      // Bundles first (best value), then the catalog order.
      const bundleDiff = (b.serviceIds.length > 1 ? 1 : 0) - (a.serviceIds.length > 1 ? 1 : 0);
      return bundleDiff || (Number(a.sortOrder || 0) - Number(b.sortOrder || 0));
    });

  let body = '';
  if (inAppPurchasingHidden() && (!plans.length || !isServerModeEnabled())) {
    // iPhone app: no price catalog to wait for, no "subscribe" hint.
  } else if (!isServerModeEnabled()) {
    body = `
      <div class="hub-card p-5 text-sm text-slate-600 dark:text-slate-300">
        <div class="font-bold text-slate-900 dark:text-white mb-1">${hubText('Plans need the server connection', 'الباقات تحتاج إلى اتصال الخادم')}</div>
        ${hubText('In local mode, open a service and subscribe from its card instead.', 'في الوضع المحلي، افتح الخدمة واشترك من بطاقتها.')}
      </div>`;
  } else if (!plans.length) {
    body = `
      <div class="hub-card p-6 text-center text-sm text-slate-500">
        ${(typeof subscriptionPlansLoadFailed !== 'undefined' && subscriptionPlansLoadFailed)
          ? `<i data-lucide="cloud-off" class="w-6 h-6 mx-auto mb-2 text-slate-400"></i>${hubText('Prices did not load. Check your connection and try again.', 'لم يتم تحميل الأسعار. تحقق من الاتصال ثم أعد المحاولة.')}`
          : `<div class="w-6 h-6 mx-auto mb-2 border-4 border-blue-500 border-t-transparent rounded-full animate-spin"></div>${hubText('Loading prices…', 'جاري تحميل الأسعار…')}`}
        <div class="mt-3"><button type="button" onclick="_plansViewFetchedAt = 0; plansEnsureFresh();" class="touch-target min-h-10 px-3 text-xs font-bold text-blue-600 underline">${hubText('Retry', 'إعادة المحاولة')}</button></div>
      </div>`;
  } else {
    body = `<div class="space-y-3">${plans.map(renderPlanRow).join('')}</div>`;
  }

  return `
    <div class="hub-shell">
      ${hubPageHeader(hubText('Plans & bundles', 'الباقات والاشتراكات'))}
      ${hubWalletCard({ topUp: true })}
      ${body}
      ${isCurrentUserAdmin() && isServerModeEnabled() ? `
        <p class="mt-5 text-center text-xs text-slate-500 dark:text-slate-400">
          ${hubText('Prices are set in Control Center → System and plans.', 'تُضبط الأسعار من مركز التحكم ← النظام والباقات.')}
        </p>` : ''}
    </div>
  `;
}

// Opens the paywall sheet on this plan; it fetches a fresh catalog before any purchase.
function openPlanPaywall(planId) {
  const pid = String(planId || '');
  const plan = (Array.isArray(state.subscriptionPlans) ? state.subscriptionPlans : []).find(p => p && String(p.id) === pid);
  if (!plan || !Array.isArray(plan.serviceIds) || !plan.serviceIds.length) return;
  const primary = plan.serviceIds[0];
  showSubscriptionModal(primary, primary, pid);
}

// ---------- Charge wallet ----------

const _chargeWallet = { amountText: '50', currency: 'LYD', method: '', busy: false, created: null };
// One key per (amount, currency, method) until created: retries replay, never duplicate.
let _chargeWalletIdem = { fingerprint: '', key: '' };
function chargeWalletIdemKey(amountMinor, currency, method) {
  const fingerprint = `${state.currentUser?.id || ''}|${amountMinor}|${currency}|${method}`;
  if (_chargeWalletIdem.fingerprint !== fingerprint) {
    _chargeWalletIdem = { fingerprint, key: Security.generateSecureId('paycreate') };
  }
  return _chargeWalletIdem.key;
}
let _walletPayMethods = null;
let _walletPayRate = null;
let _walletPayMethodsBusy = false;

function hubOpenChargeWallet() {
  _chargeWallet.created = null;
  navigateTo('charge-wallet');
}

function ensureWalletPayMethods() {
  if (!isServerModeEnabled() || _walletPayMethods !== null || _walletPayMethodsBusy) return;
  if (typeof apiWalletPaymentMethods !== 'function') return;
  _walletPayMethodsBusy = true;
  apiWalletPaymentMethods().then(catalog => {
    _walletPayMethods = Array.isArray(catalog?.methods) ? catalog.methods : [];
    _walletPayRate = catalog?.rate || null;
  }).catch(() => {
    _walletPayMethods = [];
  }).finally(() => {
    _walletPayMethodsBusy = false;
    if (state.currentView === 'charge-wallet') render();
  });
}

function chargeWalletAmountMinor() {
  const major = parseFloat(String(_chargeWallet.amountText || '').replace(/,/g, ''));
  if (!Number.isFinite(major) || major <= 0) return 0;
  return Math.round(major * 100);
}

function chargeWalletSetAmount(value) {
  _chargeWallet.amountText = String(value);
  render();
}

function chargeWalletAmountInput(el) {
  if (typeof sanitizeMoneyInput === 'function') sanitizeMoneyInput(el);
  _chargeWallet.amountText = String(el.value || '');
  const preview = document.getElementById('charge-wallet-amount-display');
  if (preview) preview.textContent = fmt2(chargeWalletAmountMinor() / 100);
}

function chargeWalletSetCurrency(currency) {
  _chargeWallet.currency = currency === 'USD' ? 'USD' : 'LYD';
  render();
}

function chargeWalletPickMethod(id) {
  _chargeWallet.method = String(id || '');
  render();
}

function _walletPayMethodById(id) {
  return (Array.isArray(_walletPayMethods) ? _walletPayMethods : []).find(m => m && String(m.id) === String(id)) || null;
}

function chargeWalletInstructions(created) {
  const d = created && created.data ? created.data : (created || {});
  const entry = _walletPayMethodById(d.method);
  const isAr = state.language === 'ar';
  const template = entry && entry.instructions ? String(isAr ? entry.instructions.ar : entry.instructions.en) : '';
  const lyd = d.amountMinorLYD ? fmt2(d.amountMinorLYD / 100) : '';
  const usd = String(d.currency || 'USD') === 'USD' ? fmt2(Number(d.amountMinor || 0) / 100) : '';
  const once = d.maybePaid ? ' ' + hubText(`If you already paid ${d.reference}, do not pay it again.`, `إن كنت دفعت ${d.reference} بالفعل فلا تدفعه مرة أخرى.`) : '';
  // A figure this request does not carry used to read "Pay — LYD": the plain sentence instead (the amount is on the card).
  if (!template || (!lyd && template.includes('{amountLYD}')) || (!usd && template.includes('{amountUSD}'))) {
    return hubText(
      `Pay with reference ${d.reference || ''} — the wallet fills up as soon as the payment is confirmed.`,
      `ادفع بذكر الرمز ${d.reference || ''} — تتعبأ المحفظة فور تأكيد الدفع.`
    ) + once;
  }
  return template
    .split('{reference}').join(String(d.reference || ''))
    .split('{amountLYD}').join(lyd)
    .split('{amountUSD}').join(usd)
    .split('{rate}').join(String(d.lydRate || '')) + once;
}

async function chargeWalletCreateRequest() {
  if (_chargeWallet.busy) return;
  const amountMinor = chargeWalletAmountMinor();
  const currency = _chargeWallet.currency;
  if (amountMinor < 100) {
    showNotification(hubText('Invalid amount', 'مبلغ غير صالح'), hubText(`Minimum charge is ${walletShow(100, currency)}`, `أقل مبلغ للشحن هو ${walletShow(100, currency)}`), 'error');
    return;
  }
  if (!_chargeWallet.method || !_walletPayMethodById(_chargeWallet.method)) {
    showNotification(hubText('Pick a payment method', 'اختر طريقة الدفع'), hubText('Choose how you will pay, then create the request.', 'اختر كيف ستدفع ثم أنشئ الطلب.'), 'warning');
    return;
  }
  _chargeWallet.busy = true;
  render();
  try {
    const method = _chargeWallet.method;  // this press's method (the picker stays live while it is sent)
    const kept = _chargeWalletIdem.key;
    const idem = chargeWalletIdemKey(amountMinor, currency, _chargeWallet.method);
    let created = await apiWalletPaymentRequestCreate(amountMinor, _chargeWallet.method, idem, currency);
    // A resent key's waiting request may be the lost one, seen and paid on an Ads Studio wallet: pay it only once.
    const maybePaid = idem === kept && created?.data?.status === 'pending';
    if (['canceled', 'confirmed'].includes(created?.data?.status)) {
      // The kept key replayed the request of a lost answer, since cancelled or confirmed: never "created"
      // again. The key is spent; a new key makes the new request (once: it finds no older request).
      _chargeWalletIdem = { fingerprint: '', key: '' };
      created = await apiWalletPaymentRequestCreate(amountMinor, method, chargeWalletIdemKey(amountMinor, currency, method), currency);
    }
    _chargeWalletIdem = { fingerprint: '', key: '' };
    _chargeWallet.created = created && created.data ? created.data : created;
    if (maybePaid) _chargeWallet.created.maybePaid = true;
    showNotification(hubText('Request created', 'تم إنشاء الطلب'), chargeWalletInstructions(_chargeWallet.created), 'success');
  } catch (e) {
    // A 422's detail is a list (String() gave "[object Object]"): apiJson already made it readable in e.message.
    const detail = (typeof e?.payload?.detail === 'string' && e.payload.detail) || e?.message || 'Request failed';
    showNotification(hubText('Could not create the request', 'تعذر إنشاء الطلب'), String(detail), 'error');
  } finally {
    _chargeWallet.busy = false;
    render();
  }
}

function renderChargeWalletView() {
  const isRTL = state.language === 'ar';
  // iPhone app: a leftover link gets the neutral card and a way back; nothing is fetched.
  const noBuy = inAppPurchasingHidden();
  if (!noBuy) ensureWalletPayMethods();

  if (noBuy || !isServerModeEnabled()) {
    return `
      <div class="hub-shell">
        ${hubPageHeader(noBuy ? t('wallet') : hubText('Charge wallet', 'اشحن المحفظة'))}
        <div class="hub-card p-5 text-sm text-slate-600 dark:text-slate-300">
          ${noBuy ? hubNoPurchaseLine() : `<div class="font-bold text-slate-900 dark:text-white mb-1">${hubText('Local mode', 'الوضع المحلي')}</div>
          ${hubText('Charge requests need the server connection. In local mode an Admin can add balance from the Wallet screen.', 'طلبات الشحن تحتاج إلى اتصال الخادم. في الوضع المحلي يمكن للمدير إضافة رصيد من شاشة المحفظة.')}`}
          <button type="button" onclick="navigateTo('wallet')" class="touch-target mt-4 w-full min-h-12 rounded-xl bg-slate-200 dark:bg-slate-700 font-bold text-slate-800 dark:text-white">${t('wallet')}</button>
        </div>
      </div>`;
  }

  const created = _chargeWallet.created;
  if (created) {
    const amountLabel = walletShow(Number(created.amountMinor || 0), created.currency || 'USD');
    const methodEntry = _walletPayMethodById(created.method);
    const methodName = methodEntry ? String((isRTL ? methodEntry.name?.ar : methodEntry.name?.en) || created.method) : String(created.method || '');
    return `
      <div class="hub-shell">
        ${hubPageHeader(hubText('Charge wallet', 'اشحن المحفظة'))}
        <div class="hub-card p-6 text-center">
          <span class="mx-auto mb-4 flex h-16 w-16 items-center justify-center rounded-full bg-emerald-100 dark:bg-emerald-900/30 text-emerald-600 dark:text-emerald-300"><i data-lucide="check" class="w-8 h-8"></i></span>
          <div class="text-xl font-extrabold text-slate-900 dark:text-white">${hubText('Request created', 'تم إنشاء الطلب')}</div>
          <div class="mt-1 text-sm text-slate-500 dark:text-slate-400">${hubText('The wallet fills as soon as the payment is confirmed', 'تتعبأ المحفظة فور تأكيد الدفع')}</div>
          <div class="mt-5 rounded-2xl border border-slate-200 dark:border-slate-700 divide-y divide-slate-200 dark:divide-slate-700 text-sm text-start">
            <div class="flex items-center justify-between gap-3 px-4 py-3"><span class="text-slate-500">${hubText('Reference', 'الرمز المرجعي')}</span><span class="font-mono font-extrabold text-slate-900 dark:text-white" dir="ltr">${hubEsc(created.reference || '')}</span></div>
            <div class="flex items-center justify-between gap-3 px-4 py-3"><span class="text-slate-500">${t('amount')}</span><span class="font-bold text-slate-900 dark:text-white" dir="ltr">${hubEsc(amountLabel)}</span></div>
            ${created.amountMinorLYD && String(created.currency || 'USD') !== 'LYD' ? `<div class="flex items-center justify-between gap-3 px-4 py-3"><span class="text-slate-500">${hubText('In LYD', 'بالدينار')}</span><span class="font-bold text-slate-900 dark:text-white" dir="ltr">${hubEsc(walletShow(Number(created.amountMinorLYD || 0), 'LYD'))}</span></div>` : ''}
            <div class="flex items-center justify-between gap-3 px-4 py-3"><span class="text-slate-500">${hubText('Method', 'طريقة الدفع')}</span><span class="font-bold text-slate-900 dark:text-white">${hubEsc(methodName)}</span></div>
          </div>
          <p class="mt-4 text-sm text-slate-600 dark:text-slate-300 text-start leading-6">${hubEsc(chargeWalletInstructions(created))}</p>
          <button type="button" onclick="navigateTo('wallet')" class="touch-target mt-5 w-full min-h-12 rounded-xl bg-blue-600 hover:bg-blue-700 text-white font-bold btn-shine">${hubText('View wallet', 'عرض المحفظة')}</button>
          <button type="button" onclick="_chargeWallet.created = null; render();" class="touch-target mt-2 w-full min-h-12 rounded-xl bg-slate-100 dark:bg-slate-800 font-bold text-slate-700 dark:text-slate-200">${hubText('New request', 'طلب جديد')}</button>
        </div>
      </div>`;
  }

  const methods = Array.isArray(_walletPayMethods) ? _walletPayMethods : [];
  if (methods.length && !_walletPayMethodById(_chargeWallet.method)) _chargeWallet.method = String(methods[0].id || '');
  const quick = [50, 100, 250];
  const currency = _chargeWallet.currency;
  const methodIcons = { bank_transfer: 'landmark', card: 'credit-card', qr: 'qr-code' };
  // The rate and the amount being typed are written as every amount is (round 4): "$1.00 ≈ 7.10 LYD", in
  // Arabic with د.ل drawn on the left of its number.
  const rateNote = currency === 'USD' && _walletPayRate && Number(_walletPayRate.usdToLyd) > 0
    ? `<div class="mt-2 text-center text-xs text-slate-500 dark:text-slate-400" data-testid="charge-wallet-rate">${hubEsc(`${fmtUsd(1)} ≈ ${walletRateText(_walletPayRate.usdToLyd)}`)}</div>`
    : '';
  const unit = `<span class="mb-2 text-lg font-semibold text-slate-500">${currency === 'USD' ? '$' : hubText('LYD', 'د.ل')}</span>`;
  const unitFirst = currency === 'USD' || isRTL;

  return `
    <div class="hub-shell">
      ${hubPageHeader(hubText('Charge wallet', 'اشحن المحفظة'))}

      <div class="text-center mt-2 mb-4">
        <div class="text-[11px] font-semibold uppercase tracking-[0.08em] text-slate-500 dark:text-slate-400 mb-2">${t('amount')}</div>
        <div class="flex items-end justify-center gap-2" dir="ltr">
          ${unitFirst ? unit : ''}<span id="charge-wallet-amount-display" class="text-5xl font-black tracking-tight text-slate-900 dark:text-white">${fmt2(chargeWalletAmountMinor() / 100)}</span>${unitFirst ? '' : unit}
        </div>
        <label class="sr-only" for="charge-wallet-amount">${t('amount')}</label>
        <input id="charge-wallet-amount" type="text" inputmode="decimal" value="${hubEsc(_chargeWallet.amountText)}" oninput="chargeWalletAmountInput(this)" class="mt-3 mx-auto block w-40 glass-input rounded-xl px-4 py-2.5 text-center text-lg font-bold" placeholder="0" dir="ltr" />
        ${rateNote}
      </div>

      <div class="flex justify-center gap-2 mb-5">
        ${quick.map(q => `<button type="button" onclick="chargeWalletSetAmount(${q})" class="touch-target min-h-10 rounded-full px-5 text-[13px] font-bold ${String(_chargeWallet.amountText) === String(q) ? 'bg-blue-600 text-white' : 'bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-200'}">${q}</button>`).join('')}
      </div>

      <div class="hub-section-title">${hubText('Currency', 'العملة')}</div>
      <div class="grid grid-cols-2 gap-2 mb-5">
        ${['LYD', 'USD'].map(c => `<button type="button" onclick="chargeWalletSetCurrency('${c}')" class="touch-target min-h-11 rounded-xl text-sm font-bold ${currency === c ? 'bg-blue-600 text-white' : 'hub-card text-slate-700 dark:text-slate-200'}">${c === 'LYD' ? hubText('LYD · services', 'دينار · الخدمات') : hubText('USD · ads', 'دولار · الإعلانات')}</button>`).join('')}
      </div>

      <div class="hub-section-title">${hubText('Method', 'طريقة الدفع')}</div>
      ${methods.length ? `
        <div class="grid grid-cols-3 gap-2 mb-6">
          ${methods.map(m => {
            const picked = String(m.id) === _chargeWallet.method;
            const name = String((isRTL ? m.name?.ar : m.name?.en) || m.id || '');
            return `<button type="button" onclick="chargeWalletPickMethod('${hubEsc(m.id)}')" class="touch-target flex min-h-16 flex-col items-center justify-center gap-1.5 rounded-2xl px-2 py-3 text-xs font-bold ${picked ? 'bg-blue-600 text-white shadow-md' : 'hub-card text-slate-700 dark:text-slate-200'}" aria-pressed="${picked}"><i data-lucide="${hubEsc(m.icon || methodIcons[String(m.id)] || 'wallet')}" class="w-5 h-5"></i><span class="text-center leading-tight">${hubEsc(name)}</span></button>`;
          }).join('')}
        </div>` : `
        <div class="hub-card p-4 mb-6 text-sm text-slate-500">
          ${_walletPayMethodsBusy || _walletPayMethods === null
            ? hubText('Loading payment methods…', 'جاري تحميل طرق الدفع…')
            : hubText('Payment methods did not load — check your connection and retry.', 'لم يتم تحميل طرق الدفع — تأكد من الاتصال ثم أعد المحاولة.')}
          ${_walletPayMethods !== null && !_walletPayMethodsBusy ? `<button type="button" onclick="_walletPayMethods = null; ensureWalletPayMethods();" class="touch-target ms-2 min-h-10 px-2 text-xs font-bold text-blue-600 underline">${hubText('Retry', 'إعادة المحاولة')}</button>` : ''}
        </div>`}

      <button type="button" onclick="chargeWalletCreateRequest()" ${_chargeWallet.busy || !methods.length ? 'disabled' : ''} class="touch-target w-full min-h-14 rounded-2xl bg-blue-600 hover:bg-blue-700 disabled:opacity-50 text-white text-base font-bold btn-shine">
        ${_chargeWallet.busy ? hubText('Creating…', 'جاري الإنشاء…') : hubText('Create charge request', 'إنشاء طلب شحن')}
      </button>
      <p class="mt-3 text-center text-xs text-slate-500 dark:text-slate-400">${hubText('You get a reference code; the wallet fills up the moment the payment is confirmed.', 'ستحصل على رمز مرجعي، وتتعبأ المحفظة فور تأكيد الدفع.')}</p>
    </div>
  `;
}

// ---------- Service placeholder ----------

function renderServicePlaceholder() {
  const serviceId = state.viewData?.serviceId || state.modalData?.serviceId || '';
  const service = SERVICES[serviceId] || SMART_SYSTEMS_CHILDREN[serviceId];
  const isRTL = state.language === 'ar';

  if (!service) {
    return `<div class="text-center py-12"><p class="text-slate-500">${isRTL ? 'الخدمة غير موجودة' : 'Service not found'}</p></div>`;
  }

  const serviceName = isRTL ? service.nameAr : service.name;
  const serviceDesc = isRTL ? service.descriptionAr : service.description;

  return `
    <div class="hub-shell">
      ${hubPageHeader(hubEsc(serviceName))}
      <div class="hub-card p-10 text-center">
        <div class="w-20 h-20 rounded-3xl bg-gradient-to-br ${service.color} flex items-center justify-center mx-auto mb-5 shadow-xl">
          <i data-lucide="${service.icon}" class="w-10 h-10 text-white"></i>
        </div>
        <h2 class="text-2xl font-bold text-slate-800 dark:text-white mb-2">${hubEsc(serviceName)}</h2>
        <p class="text-slate-500 dark:text-slate-400 mb-6">${hubEsc(serviceDesc)}</p>
        ${service.comingSoon ? `
          <div class="inline-flex items-center gap-2 px-5 py-2.5 rounded-xl bg-gradient-to-r from-amber-400 to-orange-500 text-white font-bold shadow-lg">
            <i data-lucide="clock" class="w-5 h-5"></i>
            <span>${isRTL ? 'قريباً' : 'Coming Soon'}</span>
          </div>
        ` : `
          <p class="text-slate-600 dark:text-slate-300">${isRTL ? 'هذه الخدمة قيد الإنشاء' : 'This service is under construction'}</p>
        `}
      </div>
    </div>
  `;
}

async function cancelSubscriptionFromUi(serviceId, paidDaysLeft = 0, paidUntil = '') {
  try {
    if (!state.currentUser?.id) return;
    const sid = String(serviceId || '').trim();
    if (!sid) return;
    const isRTL = state.language === 'ar';
    // Cancel ends EVERY paid period now, with no refund: said first (an early renewer loses prepaid days).
    const days = Math.max(0, Math.trunc(Number(paidDaysLeft) || 0));
    const warning = days > 0
      ? (isRTL
        ? `سينتهي وصولك فوراً. أنت مدفوع حتى ${paidUntil} — ستفقد ${days} يوماً مدفوعاً ولا يوجد استرداد. هل أنت متأكد؟`
        : `Your access ends immediately. You are paid until ${paidUntil} — ${days} paid day(s) will be lost and there is no refund. Are you sure?`)
      : (isRTL ? 'هل تريد إلغاء الاشتراك؟' : 'Cancel this subscription?');
    const ok = await appConfirm(warning);
    if (!ok) return;
    await SUBSCRIPTIONS.cancel(state.currentUser.id, sid);
    showNotification(isRTL ? 'نجاح' : 'Success', isRTL ? 'تم إلغاء الاشتراك' : 'Subscription canceled', 'success');
    render();
  } catch (e) {
    showNotification(state.language === 'ar' ? 'خطأ' : 'Error', e?.message || (state.language === 'ar' ? 'فشل إلغاء الاشتراك' : 'Failed to cancel subscription'), 'error');
  }
}

// ---------- Wallet ----------

// A ledger row's title (this page and the studio's Overview); an unknown type shows as itself.
const WALLET_TX_LABELS = { credit: ['Wallet top-up', 'شحن المحفظة'], transfer: ['Transfer', 'تحويل'], reversal: ['Reversal', 'عكس معاملة'], service_payment: ['Subscription', 'اشتراك'], campaign_payment: ['Campaign budget', 'ميزانية حملة'], campaign_refund: ['Campaign refund', 'استرجاع حملة'], campaign_payment_release: ['Campaign budget returned', 'إرجاع ميزانية حملة'] };
function walletTxLabel(type, isAr) {
  return Object.prototype.hasOwnProperty.call(WALLET_TX_LABELS, type) ? WALLET_TX_LABELS[type][isAr ? 1 : 0] : String(type || '');
}

function renderWalletView() {
  const isRTL = state.language === 'ar';
  const uid = String(state.currentUser?.id || '');
  const isAdmin = isAdminRole(state.currentUser?.role);
  const noBuy = inAppPurchasingHidden();  // iPhone app: no Charge wallet, Plans or Top Up

  const balances = [];
  if (uid) {
    for (const c of WALLET_SUPPORTED_CURRENCIES) {
      const m = WALLET.getBalanceMinor(uid, c);
      if (m !== 0 || c === WALLET.currency) balances.push({ c, m });
    }
  }
  const balancesHtml = balances.length
    ? balances.map(({ c, m }) => `<div class="workspace-money-value text-base font-black text-slate-800 dark:text-white" dir="ltr">${walletShow(m, c)}</div>`).join('')
    : `<div class="workspace-money-value text-base font-black text-slate-800 dark:text-white" dir="ltr">${walletShow(0, WALLET.currency)}</div>`;
  const currencyOptions = WALLET_SUPPORTED_CURRENCIES
    .map(c => `<option value="${c}" ${c === WALLET.currency ? 'selected' : ''}>${c}</option>`)
    .join('');
  const users = Array.isArray(state.users) ? state.users : [];
  const userById = new Map();
  for (const u of users) {
    if (!u || u._deleted || !u.id) continue;
    userById.set(String(u.id), u);
  }

  const allTx = Array.isArray(state.walletTransactions) ? state.walletTransactions : [];
  const visibleTx = getVisibleRecords(allTx);
  const txs = (isAdmin ? visibleTx : visibleTx.filter(t => t && (t.fromUserId === uid || t.toUserId === uid))).slice(0, 50);

  const allSubs = Array.isArray(state.serviceSubscriptions) ? state.serviceSubscriptions : [];
  const now = Date.now();
  const activeSubs = getVisibleRecords(allSubs)
    .filter(s => s && s.userId === uid && s.status === 'active' && (!s.expiresAt || new Date(s.expiresAt).getTime() > now))
    .slice(0, 50);

  const who = id => !id || id === 'system' ? (isRTL ? 'النظام' : 'System') : (userById.get(String(id))?.name || userById.get(String(id))?.email || String(id));
  const txRows = txs.map(tx => {
    const isIn = tx.toUserId === uid;
    // The admin sees everyone's rows: a row between two others has no sign.
    const mine = isIn || tx.fromUserId === uid;
    // Each name and the date stay one piece (<bdi>): a Latin name next to a date used to pull the day number into the name.
    const person = id => `<bdi>${Security.escapeHtml(who(id))}</bdi>`;
    const other = mine ? person(isIn ? tx.fromUserId : tx.toUserId) : `${person(tx.fromUserId)} ${isRTL ? '←' : '→'} ${person(tx.toUserId)}`;

    const amountStr = walletShow(walletTxAmountMinor(tx), walletTxCurrency(tx), mine ? (isIn ? '+' : '-') : '');
    const when = tx.createdAt ? fmtDay(tx.createdAt, true) : '';
    const memo = Security.escapeHtml(String(tx.memo || ''));

    return `
      <div class="workspace-wallet-row py-3 border-b border-slate-200/60 dark:border-slate-700/60">
        <div class="min-w-0">
          <div class="font-bold text-slate-800 dark:text-white">${Security.escapeHtml(walletTxLabel(tx.type, isRTL) || 'tx')}</div>
          <div class="text-xs text-slate-500 dark:text-slate-400">${other} ${when ? `• <bdi>${Security.escapeHtml(when)}</bdi>` : ''}</div>
          ${memo ? `<div class="text-[11px] text-slate-400 mt-1 break-words">${memo}</div>` : ''}
        </div>
        <div class="workspace-wallet-amount font-black ${!mine ? 'text-slate-600 dark:text-slate-300' : isIn ? 'text-emerald-600' : 'text-rose-600'}" dir="ltr">
          ${Security.escapeHtml(amountStr)}
        </div>
      </div>
    `;
  }).join('') || `<div class="text-sm text-slate-500 dark:text-slate-400 py-6 text-center">${isRTL ? 'لا توجد معاملات بعد' : 'No transactions yet'}</div>`;

  // Renewals append rows, but Cancel always ends the whole service: one line per service (its LAST paid date).
  const subsByService = new Map();
  for (const s of activeSubs) {
    const sid = String(s.serviceId || '');
    const end = s.expiresAt ? new Date(s.expiresAt).getTime() : 0;
    const seen = subsByService.get(sid);
    if (!seen) subsByService.set(sid, { serviceId: sid, end, periods: 1 });
    else { seen.periods += 1; if (end > seen.end) seen.end = end; }
  }
  const subsRows = Array.from(subsByService.values()).map(row => {
    const svc = SERVICES[row.serviceId] || SMART_SYSTEMS_CHILDREN[row.serviceId];
    const name = svc ? (isRTL ? svc.nameAr : svc.name) : row.serviceId;
    const exp = row.end ? fmtDay(row.end) : '';
    const daysLeft = row.end ? Math.max(0, Math.ceil((row.end - now) / TIME_CONSTANTS.MILLISECONDS_PER_DAY)) : 0;
    return `
      <div class="workspace-subscription-row py-2 border-b border-slate-200/60 dark:border-slate-700/60">
        <div class="min-w-0">
          <div class="font-bold text-slate-800 dark:text-white">${Security.escapeHtml(name)}</div>
          ${row.periods > 1 ? `<div class="text-[11px] text-emerald-600 dark:text-emerald-400 font-bold">${isRTL ? `${row.periods} فترات مدفوعة` : `${row.periods} paid periods`}</div>` : ''}
        </div>
        <div class="workspace-subscription-actions">
          <div class="text-xs text-slate-500 dark:text-slate-400">
            ${exp ? (isRTL ? `مدفوع حتى: ${Security.escapeHtml(exp)}` : `Paid until: ${Security.escapeHtml(exp)}`) : ''}
          </div>
          <button onclick="cancelSubscriptionFromUi('${Security.escapeHtml(row.serviceId)}', ${daysLeft}, '${Security.escapeHtml(exp)}')" class="touch-target min-h-10 text-xs font-bold text-rose-600 hover:text-rose-700 bg-rose-50 dark:bg-rose-900/20 px-3 py-1.5 rounded-lg">
            ${isRTL ? 'إلغاء' : 'Cancel'}
          </button>
        </div>
      </div>
    `;
  }).join('') || `<div class="text-sm text-slate-500 dark:text-slate-400 py-4 text-center">${isRTL ? 'لا توجد اشتراكات نشطة' : 'No active subscriptions'}</div>`;

  return `
    <div class="hub-shell hub-shell-wide">
      ${hubPageHeader(t('wallet'))}

      <div class="hub-card p-4 mb-5 flex flex-wrap items-center gap-4">
        <span class="w-12 h-12 rounded-2xl bg-gradient-to-br from-indigo-500 to-purple-600 flex items-center justify-center shadow-md flex-shrink-0"><i data-lucide="wallet" class="w-6 h-6 text-white"></i></span>
        <div class="flex-1 min-w-0">
          <div class="text-xs text-slate-500 dark:text-slate-400">${t('balance')}</div>
          <div class="space-y-0.5 mt-0.5">${balancesHtml}</div>
        </div>
        ${noBuy ? hubNoPurchaseLine('w-full') : `<div class="flex w-full sm:w-auto gap-2">
          ${isServerModeEnabled() ? `<button type="button" onclick="hubOpenChargeWallet()" class="touch-target flex-1 sm:flex-none min-h-11 rounded-xl bg-blue-600 hover:bg-blue-700 px-4 text-sm font-bold text-white btn-shine">${isRTL ? 'اشحن المحفظة' : 'Charge wallet'}</button>` : ''}
          <button type="button" onclick="navigateTo('plans')" class="touch-target flex-1 sm:flex-none min-h-11 rounded-xl bg-slate-100 dark:bg-slate-800 px-4 text-sm font-bold text-slate-700 dark:text-slate-200">${isRTL ? 'الباقات' : 'Plans & bundles'}</button>
        </div>`}
      </div>

      <div class="grid grid-cols-1 lg:grid-cols-2 gap-6 mb-6">
        <div class="hub-card p-6">
          <h3 class="text-lg font-bold text-slate-800 dark:text-white mb-4">${t('transfer')}</h3>
          <div class="space-y-4">
            <div>
              <label class="block text-sm font-medium mb-2">${t('recipient')}</label>
              <input id="wallet-transfer-to" class="w-full px-4 py-3 glass-input rounded-xl" placeholder="${isRTL ? 'بريد المستلم أو المعرّف' : 'Recipient email or ID'}" maxlength="140" />
            </div>
            <div class="grid grid-cols-1 sm:grid-cols-3 gap-4">
              <div>
                <label class="block text-sm font-medium mb-2">${t('amount')}</label>
                <input id="wallet-transfer-amount" type="text" inputmode="decimal" min="0" class="w-full px-4 py-3 glass-input rounded-xl" placeholder="0" oninput="sanitizeMoneyInput(this)" />
              </div>
              <div>
                <label for="wallet-transfer-currency" class="block text-sm font-medium mb-2">${isRTL ? 'العملة' : 'Currency'}</label>
                <select id="wallet-transfer-currency" class="w-full px-4 py-3 glass-input rounded-xl">
                  ${currencyOptions}
                </select>
              </div>
              <div>
                <label class="block text-sm font-medium mb-2">${t('note')}</label>
                <input id="wallet-transfer-memo" class="w-full px-4 py-3 glass-input rounded-xl" placeholder="${isRTL ? 'اختياري' : 'Optional'}" maxlength="180" />
              </div>
            </div>
            <button id="wallet-transfer-submit" ${_walletUiOps.transfer.busy ? 'disabled ' : ''}onclick="walletTransferFromUi()" class="touch-target w-full min-h-12 btn-shine bg-indigo-600 text-white px-6 py-3 rounded-xl font-bold hover:bg-indigo-700 disabled:opacity-50" type="button">
              <i data-lucide="send" class="w-4 h-4 inline me-2"></i>${t('send')}
            </button>
            <div class="text-[11px] text-slate-400">
              ${isRTL ? 'ملاحظة: في الوضع المحلي، هذا للعرض والتجربة فقط.' : 'Note: In local mode this is for testing/demo only.'}
            </div>
          </div>
        </div>

        ${isAdmin ? (noBuy ? '' : isServerModeEnabled() ? `
          <div class="hub-card p-6">
            <h3 class="text-lg font-bold text-slate-800 dark:text-white mb-2">${t('topUp')}</h3>
            <p class="text-sm text-slate-500 dark:text-slate-400">
              ${isRTL
                ? 'في وضع السيرفر: شحن الرصيد يتم فقط عبر قنوات التمويل الخارجية (البنك/المعالج) وليس يدوياً. أنشئ طلب شحن من زر "اشحن المحفظة".'
                : 'In server mode: top-ups must come from external funding rails (bank/processor), not manual admin credits. Create a charge request with the "Charge wallet" button.'}
            </p>
          </div>
        ` : `
          <div class="hub-card p-6">
            <h3 class="text-lg font-bold text-slate-800 dark:text-white mb-4">${t('topUp')} (${isRTL ? 'أدمن' : 'Admin'})</h3>
            <div class="space-y-4">
              <div>
                <label class="block text-sm font-medium mb-2">${t('recipient')}</label>
                <input id="wallet-topup-to" class="w-full px-4 py-3 glass-input rounded-xl" placeholder="${isRTL ? 'بريد المستخدم أو المعرّف' : 'User email or ID'}" maxlength="140" />
              </div>
              <div class="grid grid-cols-1 sm:grid-cols-3 gap-4">
                <div>
                  <label class="block text-sm font-medium mb-2">${t('amount')}</label>
                  <input id="wallet-topup-amount" type="text" inputmode="decimal" min="0" class="w-full px-4 py-3 glass-input rounded-xl" placeholder="0" oninput="sanitizeMoneyInput(this)" />
                </div>
                <div>
                  <label class="block text-sm font-medium mb-2">${isRTL ? 'العملة' : 'Currency'}</label>
                  <select id="wallet-topup-currency" class="w-full px-4 py-3 glass-input rounded-xl">
                    ${currencyOptions}
                  </select>
                </div>
                <div>
                  <label class="block text-sm font-medium mb-2">${t('note')}</label>
                  <input id="wallet-topup-memo" class="w-full px-4 py-3 glass-input rounded-xl" placeholder="${isRTL ? 'اختياري' : 'Optional'}" maxlength="180" />
                </div>
              </div>
              <button id="wallet-topup-submit" onclick="walletTopUpFromUi()" class="touch-target w-full min-h-12 btn-shine bg-emerald-600 text-white px-6 py-3 rounded-xl font-bold hover:bg-emerald-700 disabled:opacity-50" type="button">
                <i data-lucide="plus" class="w-4 h-4 inline me-2"></i>${t('topUp')}
              </button>
            </div>
          </div>
        `) : `
          <div class="hub-card p-6">
            <h3 class="text-lg font-bold text-slate-800 dark:text-white mb-4">${isRTL ? 'الاشتراكات' : 'Subscriptions'}</h3>
            ${subsRows}
            <button onclick="navigateTo('services-hub')" class="touch-target mt-4 w-full min-h-12 bg-slate-200 dark:bg-slate-700 px-6 py-3 rounded-xl font-bold hover:bg-slate-300">
              ${isRTL ? 'إدارة الخدمات' : 'Manage services'}
            </button>
          </div>
        `}
      </div>

      <div class="hub-card p-6">
        <div class="flex items-center justify-between mb-4">
          <h3 class="text-lg font-bold text-slate-800 dark:text-white">${t('transactions')}</h3>
          <div class="text-xs text-slate-500 dark:text-slate-400">${isAdmin ? (isRTL ? 'آخر 50 (الكل)' : 'Latest 50 (all)') : (isRTL ? 'آخر 50 (لك فقط)' : 'Latest 50 (yours)')}</div>
        </div>
        ${txRows}
      </div>
    </div>
  `;
}

// ---------- Navigation handlers ----------

function handleServiceClick(serviceId) {
  const service = SERVICES[serviceId];
  if (!service) return;

  const access = checkServiceAccess(serviceId);
  if (!access.allowed) {
    if (access.reason === 'not_subscribed') {
      showSubscriptionModal(serviceId, access.subscribeToId || serviceId);
      return;
    }
  }

  const targetView = service.openView || (serviceId === 'smart_systems' ? 'smart-systems' : 'service-placeholder');
  // Through the router like every other navigation: address, history, scroll reset, request cancellation.
  state.viewData = targetView === 'service-placeholder' ? { serviceId } : null;
  navigateToInternal(targetView, true);
}

function handleSmartSystemClick(systemId) {
  const system = SMART_SYSTEMS_CHILDREN[systemId];
  if (!system) return;

  const access = checkServiceAccess(systemId);
  if (!access.allowed) {
    if (access.reason === 'not_subscribed') {
      // An expired Ads Studio customer whose campaigns still hold money must reach the read-only view
      // (Stop & refund); it shows the activate card itself. Everyone else sees the paywall.
      const moneyRecovery = systemId === 'ad_maker'
        && typeof adsStudioCanViewOwn === 'function' && adsStudioCanViewOwn()
        && typeof adsStudioHasRecoverableCampaigns === 'function' && adsStudioHasRecoverableCampaigns();
      if (!moneyRecovery) {
        showSubscriptionModal(systemId, access.subscribeToId || systemId);
        return;
      }
    }
  }

  const targetView = system.openView || (systemId === 'albayan_manager' ? 'analytics' : 'service-placeholder');
  state.viewData = targetView === 'service-placeholder' ? { serviceId: systemId } : null;
  navigateToInternal(targetView, true);
}
