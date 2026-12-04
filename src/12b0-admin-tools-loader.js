// ADMIN TOOLS LAZY LOADER (main bundle): the Control Center and merge tools ship
// as admin-tools.js (manifest "lazy") for the startup budget. Fetched once, warmed
// when an Admin session renders, a bilingual loading/retry card meanwhile; every
// cross-bundle call is typeof-guarded. Redraws on arrival only once init() settles
// (its last render() draws an earlier one; before, render() drew the sign-in form).
// The old LYD-debt dialog (16b, u1#3) ships here too: every session may load it.

let _adminToolsBundlePromise = null;
let _adminToolsBundleState = 'unloaded'; // 'loading' | 'ready' | 'failed'
// A failed download pauses the warm-up, or every render re-requested it offline.
let _adminToolsLastFailureAt = 0;
const _ADMIN_TOOLS_RETRY_COOLDOWN_MS = 30000;

function _adminToolsBundleUrl() {
  // Beside the script tag that loaded (any base path, Capacitor), same ?v=.
  try {
    const tags = document.querySelectorAll('script[src]');
    for (let i = 0; i < tags.length; i++) {
      const src = String(tags[i].src || '');
      if (/script(\.min)?\.js(\?|$)/.test(src)) {
        const parts = src.split('?');
        const base = parts[0].replace(/script(\.min)?\.js$/, 'admin-tools.js');
        return parts[1] ? base + '?' + parts[1] : base;
      }
    }
  } catch (_) {}
  return 'admin-tools.js';
}

function adminToolsBundleReady() {
  return typeof renderControlCenterView === 'function' && typeof showPageMergeDialog === 'function' && typeof renderProfitabilityPanel === 'function';
}

// u1#3: the one way startup code reaches the old-debt dialog. 'price' | 'release' once the ad changed, else false.
async function resolveAdOldLydDebt(adId, options = {}) {
  const ad = (state.ads || []).find(row => row && !row._deleted && String(row.id) === String(adId));
  if (!ad || (!options.force && !getAdUnpricedLydDebtReceiptId(ad)) || !canActOnRecord('ads', 'edit', ad.creatorId || ad.createdBy)) return false;
  try { await ensureAdminToolsLoaded(); } catch (_) {}
  if (typeof resolveAdOldLydDebtNow === 'function') return resolveAdOldLydDebtNow(adId, options);
  const isAr = state.language === 'ar';
  showNotification(isAr ? 'لم يُحفظ الدين القديم' : 'Old Debt Not Saved', isAr ? 'تعذر تحميل نافذة الدين القديم. تحقق من الاتصال ثم أعد المحاولة.' : "Couldn't load the old debt window. Check your connection and try again.", 'error');
  return false;
}

// Views whose HTML changes once the bundle exists (merge buttons, Control Center).
const _ADMIN_TOOLS_VIEWS = new Set(['control-center', 'ads', 'pages', 'customers', 'analytics']);

function ensureAdminToolsLoaded() {
  if (adminToolsBundleReady()) {
    _adminToolsBundleState = 'ready';
    return Promise.resolve();
  }
  if (_adminToolsBundlePromise) return _adminToolsBundlePromise;
  // Cooldown after a failure: every render calls this, and re-requesting looped offline.
  if (_adminToolsBundleState === 'failed' && Date.now() - _adminToolsLastFailureAt < _ADMIN_TOOLS_RETRY_COOLDOWN_MS) return Promise.resolve();
  // A stale tab got the reload notice: each warm-up would pop it up again. Retry still asks.
  if (_adminToolsBundleState === 'failed' && window.__albayanStaleBuild === true) return Promise.resolve();
  _adminToolsBundleState = 'loading';
  _adminToolsBundlePromise = new Promise((resolve) => {
    const tag = document.createElement('script');
    tag.src = _adminToolsBundleUrl();
    // A failed classic script created no bindings: retry is safe. A 200 that defined nothing (the
    // stale-build notice, a truncated copy) is the same failure: Retry card now, cooldown, ask again.
    const fail = () => {
      try { tag.remove(); } catch (_) {}
      _adminToolsBundleState = 'failed';
      _adminToolsBundlePromise = null;
      _adminToolsLastFailureAt = Date.now();
      try { if (window.__albayanInitSettled === true && state.currentView === 'control-center') render(); } catch (_) {}
      resolve();
    };
    tag.onload = () => {
      if (!adminToolsBundleReady()) { fail(); return; }
      _adminToolsBundleState = 'ready';
      if (window.__albayanInitSettled === true && _ADMIN_TOOLS_VIEWS.has(String(state.currentView || ''))) {
        try { render(); } catch (_) {}
      }
      resolve();
    };
    tag.onerror = fail;
    document.head.appendChild(tag);
  });
  return _adminToolsBundlePromise;
}

function retryAdminToolsLoad() {
  _adminToolsBundleState = 'unloaded';
  _adminToolsBundlePromise = null;
  _adminToolsLastFailureAt = 0;
  ensureAdminToolsLoaded();
  render();
}

// Called from renderView(): Admins get the bundle warmed on their first render.
function preloadAdminToolsForCurrentUser() {
  try {
    if (_adminToolsBundleState === 'failed' && Date.now() - _adminToolsLastFailureAt < _ADMIN_TOOLS_RETRY_COOLDOWN_MS) return;
    const wantsTools = (typeof isCurrentUserAdmin === 'function' && isCurrentUserAdmin())
      || (typeof can === 'function' && can('analytics', 'viewFinancials'));
    if (wantsTools) ensureAdminToolsLoaded();
  } catch (_) {}
}

function renderAdminToolsLoadingState() {
  const isAr = state.language === 'ar';
  if (_adminToolsBundleState === 'failed') {
    return `
      <div class="max-w-md mx-auto mt-16 glass-panel rounded-2xl p-8 text-center" dir="${isAr ? 'rtl' : 'ltr'}">
        <i data-lucide="cloud-off" class="w-10 h-10 mx-auto text-slate-400 mb-3"></i>
        <p class="font-bold text-slate-800 dark:text-white">${isAr ? 'تعذر تحميل مركز التحكم' : "Couldn't load the Control Center"}</p>
        <p class="text-sm text-slate-500 mt-1">${isAr ? 'تحقق من الاتصال ثم أعد المحاولة.' : 'Check your connection and try again.'}</p>
        <button onclick="retryAdminToolsLoad()" class="touch-target mt-4 min-h-11 px-5 py-2.5 rounded-xl font-bold text-white bg-blue-600 hover:bg-blue-700">${isAr ? 'إعادة المحاولة' : 'Retry'}</button>
      </div>`;
  }
  return `
    <div class="max-w-md mx-auto mt-16 glass-panel rounded-2xl p-8 text-center" dir="${isAr ? 'rtl' : 'ltr'}">
      <div class="w-8 h-8 mx-auto mb-3 border-4 border-blue-600 border-t-transparent rounded-full animate-spin"></div>
      <p class="text-sm text-slate-500">${isAr ? 'جاري تحميل مركز التحكم…' : 'Loading the Control Center…'}</p>
    </div>`;
}

// Boot kick: a Control Center deep link downloads the bundle in parallel with
// init()'s storage work instead of waiting for the first render.
if (/^\/control-center(\/|$)/.test(window.location.pathname || '')) {
  try { ensureAdminToolsLoaded(); } catch (_) {}
}
