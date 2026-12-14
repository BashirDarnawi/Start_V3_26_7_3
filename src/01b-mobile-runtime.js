// ==========================================
// CAPACITOR MOBILE RUNTIME
// ==========================================
// Android Back and the connectivity notice for the packaged app; the web keeps its own.

let _mobileRuntimeReady = false;
let _mobileLastBackAt = 0;
let _mobileServerReachable = true;
let _mobileColdStartBlocked = false;

function getCapacitorAppPlugin() {
  try {
    return window.Capacitor?.Plugins?.App || null;
  } catch (_) {
    return null;
  }
}

function isPackagedMobileApp() {
  return !!(typeof Platform !== 'undefined' && Platform.isCapacitor);
}

// Packaged app AND phone browsers: an unreachable server gets the retry notice, not a bare login.
function connectivityUiEnabled() {
  return isPackagedMobileApp() || (typeof Platform !== 'undefined' && Platform.isMobileBrowser === true);
}

function mobileRuntimeNeedsServer() {
  try {
    return typeof state === 'undefined' || String(state.serverModeOverride || 'auto') !== 'local';
  } catch (_) {
    return true;
  }
}

function mobileRuntimeIsArabic() {
  try { return typeof state !== 'undefined' && state.language === 'ar'; }
  catch (_) { return false; }
}

function removeMobileConnectivityNotice() {
  document.getElementById('mobile-connectivity-notice')?.remove();
}

function removeMobileConnectionGate() {
  document.getElementById('mobile-connection-gate')?.remove();
}

function renderMobileConnectionGate() {
  if (!connectivityUiEnabled() || !mobileRuntimeNeedsServer()) return;
  _mobileColdStartBlocked = true;
  removeMobileConnectivityNotice();
  const app = document.getElementById('app');
  if (!app) return;

  const isAr = mobileRuntimeIsArabic();
  const browserOffline = navigator.onLine === false;
  app.innerHTML = `
    <main id="mobile-connection-gate" class="min-h-screen flex items-center justify-center p-5" role="alert" aria-live="assertive">
      <section class="glass-panel w-full max-w-md rounded-3xl p-7 text-center">
        <div class="mx-auto mb-5 flex h-16 w-16 items-center justify-center rounded-2xl bg-amber-100 text-amber-700 dark:bg-amber-900/40 dark:text-amber-300">
          <i data-lucide="wifi-off" class="h-8 w-8" aria-hidden="true"></i>
        </div>
        <h1 class="text-2xl font-extrabold text-slate-900 dark:text-white">
          ${browserOffline
            ? (isAr ? 'لا يوجد اتصال بالإنترنت' : 'No internet connection')
            : (isAr ? 'تعذّر الوصول إلى الخادم' : 'Server unavailable')}
        </h1>
        <p class="mt-3 text-sm leading-6 text-slate-600 dark:text-slate-300">
          ${isAr
            ? 'لم يتم تسجيل خروجك. يجب أن يتصل البيان بالخادم للتحقق من جلستك وتحميل بياناتك بأمان.'
            : 'You have not been signed out. Albayan must reach the server to verify your session and safely load your data.'}
        </p>
        <button type="button" onclick="retryMobileConnection()" class="mt-6 min-h-12 w-full rounded-xl bg-amber-600 px-5 py-3 font-extrabold text-white hover:bg-amber-700 disabled:cursor-wait disabled:opacity-60">
          ${isAr ? 'إعادة المحاولة' : 'Retry connection'}
        </button>
      </section>
    </main>`;
  try { if (typeof IconQueue !== 'undefined') IconQueue.schedule(app); } catch (_) {}
}

function setMobileColdStartBlocked(blocked) {
  _mobileColdStartBlocked = blocked === true;
  if (_mobileColdStartBlocked) renderMobileConnectionGate();
  else removeMobileConnectionGate();
}

function showMobileConnectivityNotice({ serverReachable = _mobileServerReachable } = {}) {
  // Local mode works offline: no banner (init draws it once server mode is known).
  if (!connectivityUiEnabled() || !mobileRuntimeNeedsServer() || !state.serverMode) {
    removeMobileConnectivityNotice();
    return;
  }

  _mobileServerReachable = serverReachable !== false;
  if (_mobileColdStartBlocked) {
    renderMobileConnectionGate();
    return;
  }
  const browserOffline = navigator.onLine === false;
  if (!browserOffline && _mobileServerReachable) {
    removeMobileConnectivityNotice();
    return;
  }

  const isAr = mobileRuntimeIsArabic();
  let notice = document.getElementById('mobile-connectivity-notice');
  if (!notice) {
    notice = document.createElement('section');
    notice.id = 'mobile-connectivity-notice';
    notice.setAttribute('role', 'status');
    notice.setAttribute('aria-live', 'polite');
    notice.className = 'fixed inset-x-3 z-[120] mx-auto max-w-xl rounded-2xl border border-amber-300 bg-amber-50 p-3 text-amber-950 shadow-2xl dark:border-amber-700 dark:bg-amber-950 dark:text-amber-100';
    notice.style.top = 'calc(var(--app-safe-top, 0px) + 0.75rem)';
    document.body.appendChild(notice);
  }

  const message = browserOffline
    ? (isAr ? 'لا يوجد اتصال بالإنترنت. ستبقى الشاشة الحالية ظاهرة، لكن الحفظ والمزامنة يحتاجان إلى الاتصال.' : 'No internet connection. Your current screen stays visible, but saving and syncing need a connection.')
    : (isAr ? 'تعذّر الوصول إلى خادم البيان. تحقق من الاتصال ثم أعد المحاولة.' : 'Albayan cannot reach the server. Check the connection and try again.');

  notice.innerHTML = `
    <div class="flex items-center gap-3">
      <i data-lucide="wifi-off" class="h-5 w-5 flex-none" aria-hidden="true"></i>
      <p class="min-w-0 flex-1 text-sm font-semibold">${message}</p>
      <button type="button" onclick="retryMobileConnection()" class="min-h-11 flex-none rounded-xl bg-amber-600 px-4 py-2 text-sm font-bold text-white hover:bg-amber-700 disabled:cursor-wait disabled:opacity-60">
        ${isAr ? 'إعادة المحاولة' : 'Retry'}
      </button>
    </div>`;
  try { if (typeof IconQueue !== 'undefined') IconQueue.schedule(notice); } catch (_) {}
}

async function retryMobileConnection() {
  if (!mobileRuntimeNeedsServer() || (!state.serverMode && state.currentUser)) {
    removeMobileConnectivityNotice();
    return true;
  }
  const surface = document.getElementById('mobile-connection-gate') || document.getElementById('mobile-connectivity-notice');
  const button = surface?.querySelector('button');
  if (button) button.disabled = true;

  if (navigator.onLine === false) {
    if (_mobileColdStartBlocked) renderMobileConnectionGate();
    else showMobileConnectivityNotice({ serverReachable: false });
    return false;
  }

  let serverOk = false;
  try {
    serverOk = typeof apiHealthCheck === 'function' ? await apiHealthCheck() : true;
  } catch (_) {
    serverOk = false;
  }
  _mobileServerReachable = !!serverOk;

  if (!serverOk) {
    if (_mobileColdStartBlocked) renderMobileConnectionGate();
    else showMobileConnectivityNotice({ serverReachable: false });
    const retryButton = document.querySelector('#mobile-connection-gate button, #mobile-connectivity-notice button');
    if (retryButton) retryButton.disabled = false;
    return false;
  }

  removeMobileConnectivityNotice();
  const hadGate = !!document.getElementById('mobile-connection-gate');
  const wasColdStartBlocked = _mobileColdStartBlocked || hadGate;  // read before the gate branch clears it
  removeMobileConnectionGate();
  if (hadGate) {
    _mobileColdStartBlocked = false;
    if (typeof state !== 'undefined' && state.currentUser && typeof render === 'function') { try { render(); } catch (_) {} }
  }
  if (typeof state !== 'undefined' && state.currentUser) {
    try {
      if (typeof serverLiveSyncTick === 'function') await serverLiveSyncTick();  // the tick keeps the in-flight guard and backoff
      if (typeof _serverLiveSync !== 'undefined' && Number(_serverLiveSync.failStreak || 0) > 0) throw new Error('sync failed');  // the tick swallows its own errors
    } catch (_) {
      showMobileConnectivityNotice({ serverReachable: false });
      return false;
    }
  } else if (wasColdStartBlocked || (typeof state !== 'undefined' && !state.serverMode)) {
    // Only a blocked cold start (its gate is gone: else a blank page) or local fallback, never each resume
    window.location.reload();
  }
  return true;
}

function updateMobileServerReachability(serverReachable) {
  _mobileServerReachable = serverReachable !== false;
  showMobileConnectivityNotice({ serverReachable: _mobileServerReachable });
}

function mobileSurfaceZIndex(element) {
  try {
    const computed = Number.parseInt(window.getComputedStyle(element).zIndex, 10);
    if (Number.isFinite(computed)) return computed;
  } catch (_) {}
  const classes = String(element?.className || '');
  const arbitrary = classes.match(/(?:^|\s)z-\[(\d+)\](?:\s|$)/);
  if (arbitrary) return Number(arbitrary[1]);
  const simple = classes.match(/(?:^|\s)z-(\d+)(?:\s|$)/);
  return simple ? Number(simple[1]) : 0;
}

function getTopMobileSurface() {
  const surfaces = Array.from(document.querySelectorAll(
    '.mobile-dialog-overlay, #receipt-photo-viewer, #command-palette-modal, #analytics-breakdown-dialog, #dollar-purchase-dialog'
  )).filter(element => element && element.isConnected !== false);
  return surfaces
    .map((element, domOrder) => ({ element, domOrder, zIndex: mobileSurfaceZIndex(element) }))
    .sort((a, b) => (a.zIndex - b.zIndex) || (a.domOrder - b.domOrder))
    .pop()?.element || null;
}

function clearGenericMobileModalState(surface) {
  // A standalone overlay (receipt collection) may own ?modal=&id=; never clear a tracked app-modal.
  const hasTrackedModalUnderneath = !!(typeof state !== 'undefined' && state.activeModal);
  if (!hasTrackedModalUnderneath) {
    try {
      const params = typeof getUrlParams === 'function' ? getUrlParams() : null;
      if (params?.modal && typeof clearUrlParams === 'function') clearUrlParams(['modal', 'id']);
    } catch (_) {}
    if (typeof state !== 'undefined') state.modalData = null;
  }
  if (surface?.id === 'collect-receipt-modal') {
    try { if (typeof _collectReceiptId !== 'undefined') _collectReceiptId = null; } catch (_) {}
    try { if (typeof _collectTargetLYD !== 'undefined') _collectTargetLYD = 0; } catch (_) {}
    try { if (typeof _tempCollectPayments !== 'undefined') _tempCollectPayments = []; } catch (_) {}
  }
}

function closeTopMobileSurface() {
  const topSurface = getTopMobileSurface();
  if (!topSurface) {
    if (typeof state !== 'undefined' && state.isMobileMenuOpen) {
      state.isMobileMenuOpen = false;
      if (typeof forceFullRender === 'function') forceFullRender();
      else if (typeof render === 'function') render();
      return true;
    }
    return false;
  }

  if (topSurface.id === 'command-palette-modal') {
    if (typeof state !== 'undefined') state.commandPaletteOpen = false;
    topSurface.remove();
    return true;
  }

  if (topSurface.id === 'receipt-photo-viewer') {
    if (typeof closeReceiptPhotoViewer === 'function') closeReceiptPhotoViewer();
    else topSurface.remove();
    return true;
  }

  if (topSurface.id === 'customer-pages-dialog') {
    if (typeof closeCustomerPagesDialog === 'function') closeCustomerPagesDialog();
    else topSurface.remove();
    return true;
  }

  // Meta closers clear the open flag late loads check (a bare remove() let a load redraw it).
  if (topSurface.id === 'meta-ads-modal' && typeof closeMetaAdsConnectionModal === 'function') {
    closeMetaAdsConnectionModal();
    return true;
  }
  if (topSurface.id === 'meta-insights-modal' && typeof closeMetaInsightsModal === 'function') {
    closeMetaInsightsModal();
    return true;
  }
  // Their admin-tools closers also clear body's overflow-hidden and restore focus.
  if (topSurface.id === 'dollar-purchase-dialog') {
    if (typeof closeDollarPurchaseManager === 'function') closeDollarPurchaseManager();
    else topSurface.remove();
    return true;
  }
  if (topSurface.id === 'analytics-breakdown-dialog') {
    if (typeof closeAnalyticsBreakdown === 'function') closeAnalyticsBreakdown();
    else topSurface.remove();
    return true;
  }
  // So do the company-funds closers; mid-request they refuse, and Back then waits like their X.
  if (topSurface.id === 'company-debt-coverage-modal' && typeof closeCompanyDebtCoverageModal === 'function') {
    closeCompanyDebtCoverageModal();
    return true;
  }
  if (topSurface.id === 'customer-ad-coverage-modal' && typeof closeCustomerAdDebtCoverageModal === 'function') {
    closeCustomerAdDebtCoverageModal();
    return true;
  }
  if (topSurface.id === 'company-coverage-receipt-picker' && typeof _closeCompanyCoverageReceiptPicker === 'function') {
    _closeCompanyCoverageReceiptPicker();
    return true;
  }
  // The Control Center month dialog too: a busy close/unlock keeps it, so the refusal still shows in it.
  if (topSurface.id === 'control-center-dialog' && typeof closeControlCenterDialog === 'function') {
    closeControlCenterDialog();
    return true;
  }
  // The question box answers "no" like Cancel and Escape (a remove() left its caller waiting
  // forever, a form's Save locked, and its Tab/Ctrl+K handler running). Never the generic
  // state clear below: the dialog it asked over keeps its ?modal= and modalData.
  if (topSurface.id === 'app-ask') {
    if (typeof closeAppAsk === 'function') closeAppAsk();
    if (topSurface.isConnected !== false) topSurface.remove();
    return true;
  }

  // Back takes the alert's safe "choose another customer" path (a remove() kept the customer).
  if (topSurface.id === 'receipt-customer-risk-warning') {
    if (typeof cancelReceiptCustomerRiskWarning === 'function') cancelReceiptCustomerRiskWarning();
    else topSurface.remove();
    return true;
  }

  if (topSurface.id === 'app-modal') {
    if (typeof closeModal === 'function') closeModal();
    else {
      topSurface.remove();
      clearGenericMobileModalState(topSurface);
    }
    return true;
  }

  // Standalone overlays clean URL/state too; the driver draft is saved first (its timer finds no DOM).
  if (topSurface.id === 'delivery-complete-modal' && typeof _flushDeliveryCompletionDraftNow === 'function') {
    try { _flushDeliveryCompletionDraftNow(); } catch (_) {}
  }
  topSurface.remove();
  clearGenericMobileModalState(topSurface);
  return true;
}

function getMobileLandingView() {
  if (typeof state === 'undefined' || !state.currentUser) return '';
  if (typeof getPostLoginLandingViewForUser === 'function') {
    return getPostLoginLandingViewForUser(state.currentUser);
  }
  return state.currentView || '';
}

async function handleAndroidBackButton(event = {}) {
  // Under the app lock Back only backgrounds the app (closing behind it lost a half-filled form).
  if (document.getElementById('native-app-lock')) {
    _mobileLastBackAt = 0;
    const App = getCapacitorAppPlugin();
    if (App?.minimizeApp) { try { await App.minimizeApp(); } catch (_) {} }
    return;
  }
  if (closeTopMobileSurface()) {
    _mobileLastBackAt = 0;
    return;
  }
  if (typeof studioHandleBack === 'function' && studioHandleBack()) return;

  const landingView = getMobileLandingView();
  const currentView = typeof state !== 'undefined' ? String(state.currentView || '') : '';
  if (landingView && currentView && currentView !== landingView) {
    _mobileLastBackAt = 0;
    if (event.canGoBack) window.history.back();
    else if (typeof navigateToInternal === 'function') navigateToInternal(landingView, true);
    return;
  }

  const now = Date.now();
  if (now - _mobileLastBackAt <= 2000) {
    const App = getCapacitorAppPlugin();
    if (App?.exitApp) await App.exitApp();
    return;
  }

  _mobileLastBackAt = now;
  const isAr = mobileRuntimeIsArabic();
  if (typeof showNotification === 'function') {
    showNotification(
      isAr ? 'الخروج من البيان' : 'Exit Albayan',
      isAr ? 'اضغط رجوع مرة أخرى للخروج.' : 'Press Back again to exit.',
      'info'
    );
  }
}

async function setupMobileRuntime() {
  // Phone browsers get the connectivity notice/gate too; backButton stays Capacitor-only.
  if (_mobileRuntimeReady || !connectivityUiEnabled()) return;
  _mobileRuntimeReady = true;

  // Viewport/keyboard handling and the native bridges come before the deep links.
  if (typeof setupNativeServices === 'function') {
    await setupNativeServices();
  }

  window.addEventListener('offline', () => showMobileConnectivityNotice({ serverReachable: false }));
  window.addEventListener('online', () => {
    // Verify Albayan itself before hiding the warning (a blocked cold start reloads).
    retryMobileConnection().catch(() => showMobileConnectivityNotice({ serverReachable: false }));
  });
  showMobileConnectivityNotice({ serverReachable: navigator.onLine !== false });

  if (typeof Platform !== 'undefined' && Platform.isAndroid) {
    const App = getCapacitorAppPlugin();
    if (App?.addListener) {
      try {
        await App.addListener('backButton', handleAndroidBackButton);
      } catch (error) {
        console.warn('[MobileRuntime] Android Back listener unavailable:', error?.message || error);
      }
    }
  }

  // System-browser login: albayan://auth brings the sign-in back (Capacitor-only, self-guarded).
  if (typeof setupAppLoginDeepLinks === 'function') {
    setupAppLoginDeepLinks().catch((error) => {
      console.warn('[MobileRuntime] App-login deep links unavailable:', error?.message || error);
    });
  }
}

// PHONE BROWSER BACK: a tracked #app-modal pushes a ?modal= entry, other overlays a same-URL sentinel
// (body observer; the drawer its own). Back pops it and closes the top surface; X/Cancel consume it via
// a bookkeeping history.back(); a navigation replaces a sentinel. Native Back and desktop are unchanged.

let _overlaySentinelDepth = 0;          // sentinels pushed and not yet consumed this session
let _albayanLastModalUrlPushAt = 0;     // set by updateUrlParams({ modal… }) — see 11-routing-cloud.js
let _lastOverlayPopCloseAt = 0;         // a Back press just closed a surface (entry already popped)
let _suppressOverlayPopstateUntil = 0;  // our own balancing history.back() is in flight
let _closingSurfaceFromPopstate = false;

function isPhoneBrowserHistoryManaged() {
  return !isPackagedMobileApp() && typeof Platform !== 'undefined' && !!Platform.isMobile;
}

function pushMobileOverlayHistoryEntry() {
  if (!isPhoneBrowserHistoryManaged()) return;
  try {
    // Back pops this entry to close the top overlay; albayanModal is cleared (closeModal never takes
    // it); underAlbayanModal marks a ?modal entry just beneath (late overlay).
    window.history.pushState(
      Object.assign({}, window.history.state || {}, {
        overlaySentinel: true,
        albayanModal: false,
        underAlbayanModal: !!(window.history.state && window.history.state.albayanModal)
      }),
      '', window.location.href
    );
    _overlaySentinelDepth++;
  } catch (_) {}
}

function consumeOverlayHistoryEntry() {
  // Pop open's entry; flag that bookkeeping popstate for the router (the surface is already closed).
  _suppressOverlayPopstateUntil = Date.now() + 800;
  try {
    window.history.back();
    return true;
  } catch (_) {
    _suppressOverlayPopstateUntil = 0;
    return false;
  }
}

function _overlayHistoryConsumePending() {
  return Date.now() < _suppressOverlayPopstateUntil;
}

function shouldSuppressOverlayPopstate() {
  const suppress = _overlayHistoryConsumePending();
  _suppressOverlayPopstateUntil = 0; // one-shot: never swallow a real Back
  return suppress;
}

function markOverlayPopClose(closed) {
  if (closed) {
    _lastOverlayPopCloseAt = Date.now();
    // Back popped the surface's own entry; an under-count after a tracked-modal pop never over-pops.
    if (_overlaySentinelDepth > 0) _overlaySentinelDepth--;
  }
  return !!closed;
}

// ==========================================
// CENTRAL OVERLAY OBSERVER (history + iOS body scroll lock)
// ==========================================
// Surfaces are <body> children: one childList observer pushes/consumes the sentinels and
// locks body scroll while a dialog is open (iOS < 16: drags in a dialog scrolled the page).

let _overlayObservedCount = 0;
let _scrollLockActive = false;
let _scrollLockY = 0;

function _overlaySurfaceCount() {
  return document.querySelectorAll(
    '.mobile-dialog-overlay, #receipt-photo-viewer, #command-palette-modal, #analytics-breakdown-dialog, #dollar-purchase-dialog'
  ).length;
}

function _lockBodyScrollForOverlay() {
  if (_scrollLockActive) return;
  // The media condition of style.css's dialog scroll rules: phones and short landscape, not desktop.
  try {
    if (!window.matchMedia('(max-width: 900px), (max-height: 500px)').matches) return;
  } catch (_) { return; }
  _scrollLockY = window.scrollY || window.pageYOffset || 0;
  const bodyStyle = document.body.style;
  bodyStyle.position = 'fixed';
  bodyStyle.top = (-_scrollLockY) + 'px';
  bodyStyle.left = '0';
  bodyStyle.right = '0';
  bodyStyle.width = '100%';
  _scrollLockActive = true;
}

function _unlockBodyScrollForOverlay() {
  if (!_scrollLockActive) return;
  _scrollLockActive = false;
  const bodyStyle = document.body.style;
  bodyStyle.position = '';
  bodyStyle.top = '';
  bodyStyle.left = '';
  bodyStyle.right = '';
  bodyStyle.width = '';
  const y = _scrollLockY;
  window.scrollTo(0, y);
  // closeModal's render() may save scrollY as 0 under position:fixed: restore after it too.
  requestAnimationFrame(() => window.scrollTo(0, y));
}

function _handleOverlayDomChange() {
  const count = _overlaySurfaceCount();
  const previous = _overlayObservedCount;
  if (count === previous) return;
  _overlayObservedCount = count;

  if (count > previous) {
    // Opened: one sentinel, unless the opener just pushed a ?modal entry (else Back is needed twice).
    if (Date.now() - _albayanLastModalUrlPushAt > 400) {
      pushMobileOverlayHistoryEntry();
    }
  } else {
    // Closed by its own X/Cancel/backdrop (a Back close already popped; closeModal consumes its own).
    const backJustClosedIt = Date.now() - _lastOverlayPopCloseAt <= 300;
    const entryState = window.history.state;
    if (isPhoneBrowserHistoryManaged() && !backJustClosedIt && !_overlayHistoryConsumePending()) {
      if (entryState && entryState.overlaySentinel && _overlaySentinelDepth > 0) {
        _overlaySentinelDepth--;
        consumeOverlayHistoryEntry();
      } else if (entryState && entryState.albayanModal && count === 0
                 && (typeof state === 'undefined' || !state.activeModal)) {
        // An untracked ?modal surface (collect-receipt) removed by its X/backdrop: consume its entry.
        consumeOverlayHistoryEntry();
      }
    }
  }

  if (count > 0 && previous === 0) _lockBodyScrollForOverlay();
  else if (count === 0 && previous > 0) _unlockBodyScrollForOverlay();
}

let _overlayObserverInstalled = false;
function setupOverlaySurfaceObserver() {
  if (_overlayObserverInstalled) return;
  if (typeof MutationObserver === 'undefined' || !document.body) return;
  _overlayObserverInstalled = true;
  try {
    const observer = new MutationObserver(_handleOverlayDomChange);
    // childList only: all overlay surfaces are direct <body> children.
    observer.observe(document.body, { childList: true });
    _overlayObservedCount = _overlaySurfaceCount();
  } catch (_) {
    _overlayObserverInstalled = false;
  }
}
// script.js executes at the end of <body>, so document.body exists here.
setupOverlaySurfaceObserver();
