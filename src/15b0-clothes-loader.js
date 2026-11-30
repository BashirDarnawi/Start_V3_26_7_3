// ==========================================
// CLOTHES SYSTEM LAZY LOADER (main bundle)
// ==========================================
// The Clothes System ships as clothes.js (manifest "lazy") for startup headroom.
// This loader fetches it once, shows a bilingual loading/retry card meanwhile
// and redraws when it lands, but not before init() settles: its last render()
// draws it then, and an earlier draw showed the sign-in form (session unknown).

let _clothesBundlePromise = null;
let _clothesBundleState = 'unloaded'; // 'loading' | 'ready' | 'failed'
let _clothesLastFailureAt = 0;
const _CLOTHES_RETRY_COOLDOWN_MS = 30000;

function _clothesBundleUrl() {
  // Beside the script tag that loaded (any base path, Capacitor), same ?v=.
  try {
    const tags = document.querySelectorAll('script[src]');
    for (let i = 0; i < tags.length; i++) {
      const src = String(tags[i].src || '');
      if (/script(\.min)?\.js(\?|$)/.test(src)) {
        const parts = src.split('?');
        const base = parts[0].replace(/script(\.min)?\.js$/, 'clothes.js');
        return parts[1] ? base + '?' + parts[1] : base;
      }
    }
  } catch (_) {}
  return 'clothes.js';
}

function clothesBundleReady() {
  return typeof renderClothesSystemView === 'function';
}

function ensureClothesSystemLoaded() {
  if (clothesBundleReady()) {
    _clothesBundleState = 'ready';
    return Promise.resolve();
  }
  if (_clothesBundlePromise) return _clothesBundlePromise;
  // Cooldown after a failure: every render calls this, and re-requesting looped offline.
  if (_clothesBundleState === 'failed' && Date.now() - _clothesLastFailureAt < _CLOTHES_RETRY_COOLDOWN_MS) return Promise.resolve();
  // A stale tab got the reload notice: re-asking by itself would only pop it up again. Retry still asks.
  if (_clothesBundleState === 'failed' && window.__albayanStaleBuild === true) return Promise.resolve();
  _clothesBundleState = 'loading';
  _clothesBundlePromise = new Promise((resolve) => {
    const tag = document.createElement('script');
    tag.src = _clothesBundleUrl();
    // A failed classic script created no bindings: retry is safe. A 200 that defined nothing (the
    // stale-build notice, a truncated copy) is the same failure: Retry card now, cooldown, ask again.
    const fail = () => {
      try { tag.remove(); } catch (_) {}
      _clothesBundleState = 'failed';
      _clothesBundlePromise = null;
      _clothesLastFailureAt = Date.now();
      try { if (window.__albayanInitSettled === true && state.currentView === 'clothes-system') render(); } catch (_) {}
      resolve();
    };
    tag.onload = () => {
      if (!clothesBundleReady()) { fail(); return; }
      _clothesBundleState = 'ready';
      if (state.currentView === 'clothes-system') {
        // A deep-linked ?tab= was skipped before the bundle existed.
        try { if (typeof restoreClothesTabFromUrl === 'function') restoreClothesTabFromUrl(); } catch (_) {}
        try { if (window.__albayanInitSettled === true) render(); } catch (_) {}
      }
      resolve();
    };
    tag.onerror = fail;
    document.head.appendChild(tag);
  });
  return _clothesBundlePromise;
}

function retryClothesSystemLoad() {
  _clothesBundleState = 'unloaded';
  _clothesBundlePromise = null;
  _clothesLastFailureAt = 0;
  ensureClothesSystemLoaded();
  render();
}

// Deep links open clothes modals before the bundle exists (?modal=clothes-*).
// Load first, then run the modal opener; drop silently on load failure — the
// view's own retry card is the recovery path.
function withClothesSystem(run) {
  if (clothesBundleReady()) { run(); return; }
  ensureClothesSystemLoaded().then(() => {
    try { if (clothesBundleReady()) run(); } catch (_) {}
  });
}

function renderClothesLoadingState() {
  const isAr = state.language === 'ar';
  if (_clothesBundleState === 'failed') {
    return `
      <div class="max-w-md mx-auto mt-16 glass-panel rounded-2xl p-8 text-center" dir="${isAr ? 'rtl' : 'ltr'}">
        <i data-lucide="cloud-off" class="w-10 h-10 mx-auto text-slate-400 mb-3"></i>
        <p class="font-bold text-slate-800 dark:text-white">${isAr ? 'تعذر تحميل نظام الملابس' : "Couldn't load the Clothes System"}</p>
        <p class="text-sm text-slate-500 mt-1">${isAr ? 'تحقق من الاتصال ثم أعد المحاولة.' : 'Check your connection and try again.'}</p>
        <button onclick="retryClothesSystemLoad()" class="mt-4 px-5 py-2.5 rounded-xl font-bold text-white bg-blue-600 hover:bg-blue-700">${isAr ? 'إعادة المحاولة' : 'Retry'}</button>
      </div>`;
  }
  return `
    <div class="max-w-md mx-auto mt-16 glass-panel rounded-2xl p-8 text-center" dir="${isAr ? 'rtl' : 'ltr'}">
      <div class="w-8 h-8 mx-auto mb-3 border-4 border-blue-600 border-t-transparent rounded-full animate-spin"></div>
      <p class="text-sm text-slate-500">${isAr ? 'جاري تحميل نظام الملابس…' : 'Loading the Clothes System…'}</p>
    </div>`;
}

// Boot kick: clothes deep links download the bundle in parallel with init()'s
// storage work instead of waiting for first render.
if (/^\/clothes-system(\/|$)/.test(window.location.pathname || '')
  || /modal=clothes-/.test(window.location.search || '')) {
  try { ensureClothesSystemLoaded(); } catch (_) {}
}
