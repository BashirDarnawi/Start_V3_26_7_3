// ==========================================
// VIEW RENDERING FUNCTIONS  
// ==========================================

// Track last rendered view to avoid unnecessary full re-renders
let _lastRenderedView = null;
let _lastRenderedUserId = null;
let _lastFrameTab = '';  // the system section the sidebar marked at the last draw
let _lastFrameAccess = null;  // the access the frame was drawn for
let _renderInProgress = false;
let _savedScrollPosition = { top: 0, left: 0 };
let _resetScrollOnNextRender = false;

// A <select>'s untouched value (the option the HTML marked selected, else the first): selects have
// no defaultValue, and render()'s dirty-field snapshot needs one.
function _selectDefaultValue(sel) {
  for (let i = 0; i < sel.options.length; i++) {
    if (sel.options[i].defaultSelected) return sel.options[i].value;
  }
  return sel.options.length ? sel.options[0].value : '';
}
// The HTML last written into the view container: a live-sync render() whose view HTML is
// identical skips the DOM swap (no icon flash, re-played animation or scroll/focus jump).
let _lastViewHTML = null;

// Force a full re-render (bypasses partial update optimization)
function forceFullRender() {
  _lastRenderedView = null;
  _lastRenderedUserId = null;
  _lastViewHTML = null;
  render();
}

function requestViewScrollReset() {
  _resetScrollOnNextRender = true;
}

// Helper: Lock layout during render to prevent jumps
function lockLayoutForRender(app) {
  if (!app) return;
  // Save current dimensions before render
  const currentHeight = app.offsetHeight;
  app.style.setProperty('--app-height', currentHeight + 'px');
  app.classList.add('is-rendering');
  document.documentElement.classList.add('is-rendering');
}

// Helper: Unlock layout after render
function unlockLayoutAfterRender(app) {
  if (!app) return;
  app.classList.remove('is-rendering');
  document.documentElement.classList.remove('is-rendering');
  app.style.removeProperty('--app-height');
}

// A focused button or link, known again after a redraw replaced it: by id, or by an onclick no other
// element of its tag shares (twins would risk the focus on the wrong row).
function focusKeyOf(el) {
  if (!el || el === document.body || !el.isConnected || !/^(BUTTON|A)$/.test(el.tagName || '')) return null;
  if (el.id) return { id: el.id };
  const onclick = el.getAttribute('onclick');
  return onclick && findByFocusKey({ tag: el.tagName, onclick }) === el ? { tag: el.tagName, onclick } : null;
}

function findByFocusKey(key) {
  if (!key) return null;
  if (key.id) return document.getElementById(key.id);
  const found = Array.from(document.querySelectorAll(`${key.tag}[onclick]`)).filter(el => el.getAttribute('onclick') === key.onclick);
  return found.length === 1 ? found[0] : null;
}

// Capture the currently-focused text field (by id) and its caret, so a
// full/partial re-render can put the cursor back where the user was typing.
// Any other focused control (a button, a link) is captured by its focus key.
function _captureFocusState() {
  const el = document.activeElement;
  if (!el) return null;
  const tag = el.tagName;
  if (tag !== 'INPUT' && tag !== 'TEXTAREA' && tag !== 'SELECT') {
    const key = focusKeyOf(el);
    return key && { key };
  }
  if (!el.id) return null;
  const state = { id: el.id };
  try {
    if (tag !== 'SELECT' && typeof el.selectionStart === 'number') {
      state.start = el.selectionStart;
      state.end = el.selectionEnd;
    }
  } catch (_) { /* some input types disallow selection access */ }
  return state;
}

// A button comes back only on a same-view redraw (a live-sync poll), so a keyboard user keeps their place.
function _restoreFocusState(saved, sameView = false) {
  if (!saved || (saved.key && !sameView)) return;
  const el = saved.key ? findByFocusKey(saved.key) : document.getElementById(saved.id);
  if (!el || el === document.activeElement) return;
  try {
    el.focus({ preventScroll: true });
    if (typeof saved.start === 'number' && typeof el.setSelectionRange === 'function') {
      el.setSelectionRange(saved.start, saved.end);
    }
  } catch (_) { /* ignore focus/caret restore failures */ }
}

function render() {
  // Prevent re-entrant rendering
  if (_renderInProgress) return;
  _renderInProgress = true;
  let app = null;
  let layoutLocked = false;

  try {
    app = document.getElementById('app');
    if (!app) return;

    // Determine what we're rendering
    const isLoggedIn = !!state.currentUser;
    if (isLoggedIn) {
      // The gate may redirect away from a view the current user cannot open.
      enforceSecretFeaturesGate();
      // An access change (live sync): staff leave "No access", and the frame is drawn again below.
      if (state.currentView === 'no-access' && !isCurrentUserAdmin()) state.currentView = getAlbayanManagerLandingViewForUser(state.currentUser);
    }
    const currentView = state.currentView;
    const currentUserId = state.currentUser?.id;

    // A system's sections are lines of the sidebar: when its list or its current section changes (a tab
    // picked inside the page, Back, the bundle arriving, its gate), the frame is drawn again with it.
    const frameTab = currentView === 'clothes-system' && typeof clothesFrameSections === 'function' ? String(clothesFrameSections()) : '';
    const access = Security.stableJson([state.currentUser?.role, state.currentUser?.permissions, state.currentUser?.subscriptions || []]);
    // Check if we can do a partial update (same view, same user)
    const canPartialUpdate = _lastRenderedView === currentView &&
                             _lastRenderedUserId === currentUserId &&
                             _lastFrameTab === frameTab && (_lastFrameAccess ?? access) === access &&
                             isLoggedIn;

    // Preflight a same-view update before any layout lock or DOM work: identical HTML (the usual
    // live-sync poll) must be a true no-op, leaving hover, icons, focus and scroll alone.
    let viewContainer = null;
    let nextViewHTML = null;
    if (canPartialUpdate) {
      viewContainer = app.querySelector('#workspace-view-content');
      if (viewContainer) {
        nextViewHTML = renderView();
        if (nextViewHTML === _lastViewHTML) {
          // Clicking the active desktop nav item is still navigation: consume its pending reset now,
          // or a later sync would jump the page to the top.
          if (_resetScrollOnNextRender) {
            _resetScrollOnNextRender = false;
            window.scrollTo({ left: 0, top: 0, behavior: 'instant' });
          }
          return;
        }
      }
    }

    // Save scroll and lock layout only before a real DOM write. Under the overlay scroll lock
    // (01b) scrollY reads 0: use the locked position, or a phone modal save jumps to the top.
    const resetScroll = _resetScrollOnNextRender;
    _resetScrollOnNextRender = false;
    const _lockedScroll = (typeof _scrollLockActive !== 'undefined' && _scrollLockActive);
    _savedScrollPosition = resetScroll ? { top: 0, left: 0 } : {
      top: _lockedScroll ? _scrollLockY : (window.pageYOffset || window.scrollY || document.documentElement.scrollTop || document.body.scrollTop || 0),
      left: window.pageXOffset || window.scrollX || document.documentElement.scrollLeft || document.body.scrollLeft || 0
    };
    lockLayoutForRender(app);
    layoutLocked = true;

    // Hide loading screen on first render
    const loadingScreen = document.getElementById('app-loading-screen');
    if (loadingScreen) {
      loadingScreen.style.display = 'none';
      loadingScreen.setAttribute('aria-busy', 'false');
    }

    if (!state.currentUser) {
      const localFirstRun = !isServerModeEnabled() && (!Array.isArray(state.users) || state.users.length === 0);
      // An empty local workspace with the albayan_had_data cookie is NOT a first run: the browser
      // evicted its storage (iOS ITP 7-day wipe, Android pressure); offer backup restore, not setup.
      const storageLoss = localFirstRun && !state._storageLossAcknowledged &&
        typeof albayanDetectStorageLoss === 'function' && albayanDetectStorageLoss();
      // IndexedDB could not be opened this boot (no answer, blocked, or an error) though the cookie
      // proves a local workspace: the data is still stored, just unreadable now (init froze the
      // collections), so offer a reload, never a fresh install.
      const storageUnavailable = !storageLoss && localFirstRun &&
        !state._storageLossAcknowledged &&
        window.__albayanIdbOpenInconclusive === true &&
        typeof _albayanHadDataCookie === 'function' && _albayanHadDataCookie();
      // Server mode: only after a login attempt reveals the server has no users
      // yet (state.needsServerSetup) do we offer first-run admin creation.
      if (storageLoss) {
        app.innerHTML = renderStorageLossRecovery();
      } else if (storageUnavailable) {
        app.innerHTML = renderStorageUnavailableNotice();
      } else if (localFirstRun || (isServerModeEnabled() && state.needsServerSetup)) {
        app.innerHTML = renderFirstRunSetup();
        attachFirstRunHandlers();
      } else {
        app.innerHTML = renderLogin();
        attachLoginHandlers();
      }
      _lastRenderedView = null;
      _lastRenderedUserId = null;
      _lastViewHTML = null;
    } else {
      // Keep focus + caret across the swap: a live-sync render() every 3 s would otherwise steal
      // focus from someone typing (e.g. the receipts search).
      const _focusBefore = _captureFocusState();

      // For main app, try to update only the content area if possible
      if (canPartialUpdate) {
        // Only update the view content, not the entire app
        if (viewContainer) {
          const newViewHTML = nextViewHTML;
          // Only swap on a real change (see _lastViewHTML).
          if (newViewHTML !== _lastViewHTML) {
            _lastViewHTML = newViewHTML;
            // A live-sync swap mid-entry: restore dirty fields only where the new HTML kept the SAME
            // default, so a render that emits a new value/checked wins.
            const _dirtyFields = [];
            viewContainer.querySelectorAll('input[id], textarea[id], select[id]').forEach(el => {
              // A picked file reads "C:\fakepath\…" and setting it back throws (aborting the render);
              // its handler already read input.files.
              if (el.type === 'file') return;
              if (el.type === 'checkbox' || el.type === 'radio') {
                if (el.checked !== el.defaultChecked) _dirtyFields.push({ id: el.id, checked: el.checked, defChecked: el.defaultChecked, kind: 'check' });
              } else if (el.tagName === 'SELECT') {
                if (el.value !== _selectDefaultValue(el)) _dirtyFields.push({ id: el.id, value: el.value, kind: 'select' });
              } else if (el.value !== el.defaultValue) {
                _dirtyFields.push({ id: el.id, value: el.value, def: el.defaultValue, kind: 'text' });
              }
            });
            // Reconciliation cards: the typed spend drives the informed box (src/16-actions-io.js).
            const _reconciliationRestore = captureReconciliationEdits(viewContainer);
            viewContainer.innerHTML = newViewHTML;
            _dirtyFields.forEach(s => {
              const el = document.getElementById(s.id);
              if (!el) return;
              if (s.kind === 'check') {
                if (el.defaultChecked === s.defChecked) el.checked = s.checked;
              } else if (s.kind === 'select') {
                if (el.value === _selectDefaultValue(el) && Array.prototype.some.call(el.options, o => o.value === s.value)) el.value = s.value;
              } else if (el.defaultValue === s.def) {
                el.value = s.value;
              }
            });
            _reconciliationRestore();
            // A same-view change is an UPDATE: strip the entry animation before paint so it never
            // replays (modals live on document.body, untouched).
            viewContainer
              .querySelectorAll('.animate-fade-in-up, .animate-fade-in, .animate-slide-up')
              .forEach(el => el.classList.remove('animate-fade-in-up', 'animate-fade-in', 'animate-slide-up'));
          }
          // else: identical — leave the DOM alone (no swap, no flash, no shake, and the
          // user's scroll/caret/focus are never disturbed).
        } else {
          const viewHTML = renderView();
          app.innerHTML = renderMainApp(viewHTML);
          _lastViewHTML = viewHTML;
        }
      } else {
        // Navigation (or first render after login): full render WITH the entry animation.
        // Generate the page once. Several views calculate large financial
        // indexes, so rendering them twice made every navigation needlessly slow.
        const viewHTML = renderView();
        app.innerHTML = renderMainApp(viewHTML);
        // Cache the freshly-navigated view so the next same-view tick can skip.
        _lastViewHTML = viewHTML;
      }

      _restoreFocusState(_focusBefore, canPartialUpdate);

      _lastRenderedView = currentView;
      _lastFrameTab = frameTab;
      _lastFrameAccess = access;
      _lastRenderedUserId = currentUserId;
    }

    // Use scoped icon creation (faster than full DOM scan)
    IconQueue.schedule(app);
    renderSyncStatus();

    // IMPORTANT: Restore scroll position AFTER render using double-RAF for reliability
    // First RAF waits for layout, second ensures paint is complete
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        // Restore scroll position
        window.scrollTo({
          left: _savedScrollPosition.left,
          top: _savedScrollPosition.top,
          behavior: 'instant' // Use instant to prevent smooth scroll animation
        });
        // Unlock layout after scroll is restored
        unlockLayoutAfterRender(app);
        layoutLocked = false;
      });
    });
  } catch (e) {
    console.error('[render] Error:', e);
    if (layoutLocked) unlockLayoutAfterRender(app);
    // Blank first render: show a reload card (an existing screen stays).
    try {
      if (app && !String(app.innerHTML || '').trim()) {
        const isAr = state.language === 'ar';
        app.innerHTML = `
          <div class="min-h-screen flex items-center justify-center p-6" dir="${isAr ? 'rtl' : 'ltr'}">
            <div class="hub-card w-full max-w-md p-6 text-center">
              <div class="text-lg font-extrabold text-slate-900 dark:text-white mb-2">${isAr ? 'تعذر عرض هذه الصفحة' : 'This page could not be shown'}</div>
              <div class="text-sm text-slate-500 mb-4">${isAr ? 'أعد تحميل التطبيق. بياناتك محفوظة.' : 'Reload the app. Your data is safe.'}</div>
              <button type="button" onclick="window.location.reload()" class="touch-target min-h-11 px-5 rounded-xl bg-blue-600 text-white font-bold">${isAr ? 'إعادة التحميل' : 'Reload'}</button>
            </div>
          </div>`;
      }
    } catch (_) {}
  } finally {
    _renderInProgress = false;
  }
}

// Shown instead of first-run setup when the browser evicted this origin's
// storage while the sentinel cookie proves a local workspace existed before
// (see albayanDetectStorageLoss in 06-persistence.js).
function renderStorageLossRecovery() {
  const isAr = state.language === 'ar';
  return `
    <div class="min-h-screen flex items-center justify-center p-4">
      <div class="glass-panel w-full max-w-md p-8 rounded-3xl animate-fade-in-up" role="alert">
        <div class="text-center mb-6">
          <div class="mx-auto mb-4 flex h-16 w-16 items-center justify-center rounded-2xl bg-amber-100 text-amber-700 dark:bg-amber-900/40 dark:text-amber-300">
            <i data-lucide="database-backup" class="h-8 w-8" aria-hidden="true"></i>
          </div>
          <h1 class="text-2xl font-bold text-slate-800 dark:text-white">${isAr ? 'تم حذف البيانات المحلية' : 'Local data was deleted'}</h1>
          <p class="text-sm text-slate-500 mt-2 leading-6">${isAr
            ? 'يبدو أن المتصفح حذف البيانات المخزّنة محلياً على هذا الجهاز (تفعل متصفحات الهواتف ذلك بعد فترة من عدم الاستخدام أو عند امتلاء التخزين). لم يُحذف أي شيء من الخادم. إذا كان لديك ملف نسخة احتياطية مُصدَّر، استعده الآن.'
            : 'The browser appears to have deleted the data stored locally on this device (phone browsers do this after a period of no use or under storage pressure). Nothing on a server was deleted. If you have an exported backup file, restore it now.'}</p>
        </div>
        <div class="space-y-3">
          <button type="button" onclick="importData()" class="btn-shine w-full min-h-12 rounded-xl bg-indigo-600 px-5 py-3 font-extrabold text-white hover:bg-indigo-700 flex items-center justify-center gap-2">
            <i data-lucide="upload" class="w-5 h-5" aria-hidden="true"></i>
            <span>${isAr ? 'استعادة من نسخة احتياطية' : 'Restore from backup file'}</span>
          </button>
          <button type="button" onclick="acknowledgeStorageLoss()" class="w-full min-h-12 rounded-xl glass-panel px-5 py-3 font-bold text-slate-600 dark:text-slate-300">
            ${isAr ? 'البدء من جديد بدون استعادة' : 'Start fresh without restoring'}
          </button>
        </div>
        <p class="mt-4 text-center text-xs text-slate-400">${isAr
          ? 'نصيحة: صدِّر نسخة احتياطية من الإعدادات بانتظام، أو استخدم وضع الخادم لحماية بياناتك.'
          : 'Tip: export a backup from Settings regularly, or use server mode to keep data safe.'}</p>
      </div>
    </div>`;
}

function acknowledgeStorageLoss() {
  state._storageLossAcknowledged = true;
  render();
}

// Instead of first-run setup when IndexedDB never opened this boot but the cookie proves a local
// workspace: unlike renderStorageLossRecovery nothing was deleted, so the action is a reload.
function renderStorageUnavailableNotice() {
  const isAr = state.language === 'ar';
  return `
    <div class="min-h-screen flex items-center justify-center p-4">
      <div class="glass-panel w-full max-w-md p-8 rounded-3xl animate-fade-in-up" role="alert">
        <div class="text-center mb-6">
          <div class="mx-auto mb-4 flex h-16 w-16 items-center justify-center rounded-2xl bg-amber-100 text-amber-700 dark:bg-amber-900/40 dark:text-amber-300">
            <i data-lucide="database" class="h-8 w-8" aria-hidden="true"></i>
          </div>
          <h1 class="text-2xl font-bold text-slate-800 dark:text-white">${isAr ? 'تعذّر فتح ذاكرة التخزين' : 'Device storage could not be opened'}</h1>
          <p class="text-sm text-slate-500 mt-2 leading-6">${isAr
            ? 'بياناتك ما تزال محفوظة على هذا الجهاز، لكن المتصفح لم يتمكن من فتحها هذه المرة. لم يُحذف أي شيء — أعد تحميل الصفحة للمحاولة مرة أخرى.'
            : 'Your data is still on this device, but the browser could not open it this time. Nothing was deleted — reload the page to try again.'}</p>
        </div>
        <div class="space-y-3">
          <button type="button" onclick="window.location.reload()" class="btn-shine w-full min-h-12 rounded-xl bg-indigo-600 px-5 py-3 font-extrabold text-white hover:bg-indigo-700 flex items-center justify-center gap-2">
            <i data-lucide="refresh-cw" class="w-5 h-5" aria-hidden="true"></i>
            <span>${isAr ? 'إعادة تحميل الصفحة' : 'Reload the page'}</span>
          </button>
          <button type="button" onclick="acknowledgeStorageLoss()" class="w-full min-h-12 rounded-xl glass-panel px-5 py-3 font-bold text-slate-600 dark:text-slate-300">
            ${isAr ? 'المتابعة بدون البيانات المحفوظة' : 'Continue without the saved data'}
          </button>
        </div>
        <p class="mt-4 text-center text-xs text-slate-400">${isAr
          ? 'البيانات المحفوظة محمية من الكتابة فوقها في هذه الجلسة.'
          : 'The saved data is protected from being overwritten during this session.'}</p>
      </div>
    </div>`;
}

function renderFirstRunSetup() {
  const isAr = state.language === 'ar';
  const serverSetup = isServerModeEnabled() && state.needsServerSetup && state.serverSetupEnabled === true;
  // The title says what the screen is for and one sentence says where the account will live. (Before: the app's
  // name as the title, a sentence, and a "Why this setup?" box before the first field.)
  const modeNote = serverSetup
    ? (isAr ? 'الخادم جديد ولا يحتوي على أي حساب بعد. هذا الحساب الأول (مدير) يُنشأ مرة واحدة فقط على الخادم. بعد إنشائه تختفي هذه الشاشة نهائياً.' : 'This server is fresh and has no account yet. This first admin account is created once on the server. After that, this screen disappears for good.')
    : (isAr ? 'للتجربة المحلية تحتاج إلى مستخدم مدير واحد. أما للنشر على الإنترنت، فيجب إنشاء المستخدمين على السيرفر.' : 'For local testing you need one admin user. For internet deployment, users must be created on the server.');
  const field = (id, label, attrs, hint = '') => `<div>
            <label for="${id}" class="block text-sm font-medium mb-2">${label}</label>
            <input id="${id}" ${attrs} required class="w-full px-4 py-3 glass-input rounded-xl" />${hint ? `
            <p class="mt-1 text-xs text-slate-500">${hint}</p>` : ''}
          </div>`;
  const typed = 'dir="ltr" lang="en" autocapitalize="none" autocorrect="off" spellcheck="false"';

  return `
    <div class="min-h-screen flex items-center justify-center p-4">
      <div class="glass-panel w-full max-w-md p-8 rounded-3xl animate-fade-in-up">
        <div class="text-center mb-6">
          <div class="w-16 h-16 alb-mark rounded-2xl mx-auto mb-4 flex items-center justify-center text-white text-2xl font-bold" aria-hidden="true">A</div>
          <p class="text-sm font-bold text-slate-500">${t('appName')}</p>
          <h1 class="text-2xl font-bold text-slate-800 dark:text-white">${isAr ? 'إنشاء حساب المدير الأول' : 'Create the first admin'}</h1>
          <p class="text-sm text-slate-500 mt-2 leading-6">${modeNote}</p>
        </div>

        ${state.serverProbeFailed && !serverSetup ? `
        <div class="first-run-note" role="note">
          <p>${isAr
            ? 'لم يستجب خادم البيان أثناء بدء التشغيل، لذا هذا الإعداد لهذا الجهاز فقط. إذا كان لديك حساب على خادم البيان فلا تنشئ حساباً محلياً جديداً — أعد المحاولة أولاً.'
            : 'The Albayan server did not respond during startup, so this setup is for this device only. If you already have an account on an Albayan server, do not create a new local account — retry the connection first.'}</p>
          <button type="button" onclick="retryServerDetection()" class="management-button">${isAr ? 'إعادة محاولة الاتصال' : 'Retry connection'}</button>
        </div>
        ` : ''}

        <form id="first-run-form" class="space-y-4">
          ${field('first-name', isAr ? 'اسم المدير' : 'Admin Name', `type="text" placeholder="${isAr ? 'اسمك' : 'Your name'}" maxlength="100" autocomplete="name"`)}
          ${field('first-email', t('email'), `type="email" ${typed} inputmode="email" placeholder="name@company.com" maxlength="120" autocomplete="username"`)}
          ${field('first-password', t('password'), `type="password" ${typed} placeholder="${isAr ? 'على الأقل 8 أحرف' : 'Min. 8 characters'}" minlength="8" autocomplete="new-password"`)}
          ${field('first-password-confirm', t('confirmPassword'), `type="password" ${typed} placeholder="${isAr ? 'أعد كتابة كلمة المرور' : 'Repeat password'}" minlength="8" autocomplete="new-password"`,
            serverSetup ? '' : (isAr ? 'بعد الإنشاء يظهر لك مفتاح الاستعادة. احفظه في مكان آمن: به تُستعاد كلمة المرور إذا نُسيت.' : 'A Recovery Key comes next. Keep it somewhere safe: it resets a forgotten password.'))}
          ${serverSetup ? field('first-setup-token', isAr ? 'رمز إعداد الخادم' : 'Server Setup Token', `type="password" ${typed} placeholder="ALBAYAN_SETUP_TOKEN" minlength="16" maxlength="256" autocomplete="off"`,
            isAr ? 'أدخل الرمز الذي أضافه مشغل الخادم.' : 'Enter the random token configured by the server operator.') : ''}
          <button type="submit" class="w-full btn-shine alb-btn-primary text-white font-bold py-3 rounded-xl transition-all">
            ${serverSetup ? (isAr ? 'إنشاء حساب المدير' : 'Create Admin') : (isAr ? 'إنشاء مدير (محلي)' : 'Create Admin (Local)')}
          </button>
        </form>

        ${serverSetup ? `<button type="button" onclick="cancelServerSetup()" class="mt-4 text-xs text-slate-500 alb-hover-brand mx-auto block min-h-11">${isAr ? '→ العودة لتسجيل الدخول' : '← Back to login'}</button>` : ''}
        <button type="button" onclick="toggleLanguage()" class="mt-3 text-xs text-slate-400 alb-hover-brand mx-auto block min-h-11">${state.language === 'en' ? 'العربية' : 'English'}</button>
      </div>
    </div>
  `;
}

// Open the server first-run setup screen from the login page.
function startServerSetup() {
  if (!isServerModeEnabled() || state.serverSetupEnabled !== true) {
    state.needsServerSetup = false;
    showNotification(
      state.language === 'ar' ? 'إعداد الخادم مطلوب' : 'Server Setup Required',
      state.language === 'ar'
        ? 'إعداد المتصفح معطّل. استخدم متغيرات ALBAYAN_BOOTSTRAP_ADMIN_* أو أمر إنشاء المدير من الطرفية.'
        : 'Browser setup is disabled. Use the ALBAYAN_BOOTSTRAP_ADMIN_* environment variables or the create-admin CLI command.',
      'warning'
    );
    return;
  }
  state.needsServerSetup = true;
  render();
}

// Leave the server first-run setup screen and go back to the normal login.
function cancelServerSetup() {
  state.needsServerSetup = false;
  render();
}

function attachFirstRunHandlers() {
  const form = document.getElementById('first-run-form');
  if (!form) return;

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const name = Security.sanitizeInput(document.getElementById('first-name').value, { maxLength: 100 });
      const email = Security.sanitizeInput(document.getElementById('first-email').value, { maxLength: 120 }).toLowerCase();
      const password = document.getElementById('first-password').value;
      const confirm = document.getElementById('first-password-confirm').value;
      const serverSetup = isServerModeEnabled() && state.needsServerSetup && state.serverSetupEnabled === true;
      const setupToken = serverSetup ? String(document.getElementById('first-setup-token')?.value || '') : '';

      const _vErr = state.language === 'ar' ? 'خطأ في التحقق' : 'Validation Error';
      if (!name) {
        showNotification(_vErr, state.language === 'ar' ? 'الاسم مطلوب' : 'Name is required', 'error');
        return;
      }
      if (!Security.isValidEmail(email)) {
        showNotification(_vErr, state.language === 'ar' ? 'يرجى إدخال بريد إلكتروني صالح' : 'Please enter a valid email', 'error');
        return;
      }
      if (!password || String(password).length < 8) {
        showNotification(_vErr, state.language === 'ar' ? 'يجب أن تكون كلمة المرور على الأقل 8 أحرف' : 'Password must be at least 8 characters', 'error');
        return;
      }
      if (password !== confirm) {
        showNotification(_vErr, state.language === 'ar' ? 'كلمتا المرور غير متطابقتين' : 'Passwords do not match', 'error');
        return;
      }
      if (serverSetup && setupToken.length < 16) {
        showNotification(_vErr, state.language === 'ar' ? 'رمز إعداد الخادم مطلوب' : 'The server setup token is required', 'error');
        return;
      }

      // Server mode first-run: create the first admin ON THE SERVER (one-time,
      // then the server rejects further setup calls) and log straight in.
      if (serverSetup) {
        try {
          const user = await apiSetupAdmin(name, email, password, setupToken);
          if (!user) throw new Error('setup failed');
          state.needsServerSetup = false;
          state.serverHasNoUsers = false;
          cancelPendingRequests();
          invalidateUsersListCache();
          advanceServerSessionEpoch();
          state.currentUser = user;
          rememberLoginAccount(user);
          activateServerCollectionStorage(user);
          if (!Array.isArray(state.currentUser.subscriptions)) {
            state.currentUser.subscriptions = isAdminRole(state.currentUser.role) ? Object.keys(SERVICES) : [];
          }
          state.currentView = getPostLoginLandingViewForUser(user);
          saveState();
          showNotification(state.language === 'ar' ? 'تم إنشاء المدير' : 'Admin Created', state.language === 'ar' ? 'تم إنشاء حساب المدير وتسجيل الدخول.' : 'Admin account created and logged in.', 'success');
          render();
          try {
            const loadResult = await serverLoadAllData();
            if (loadResult?.aborted) return;
          } catch (_) {}
          startServerLiveSync();
          render();
        } catch (err) {
          const already = err?.status === 409;
          showNotification(
            state.language === 'ar' ? 'خطأ' : 'Error',
            already
              ? (state.language === 'ar' ? 'الخادم مُهيّأ مسبقاً. سجّل الدخول بحسابك.' : 'Server already initialized. Please log in.')
              : (err?.message || (state.language === 'ar' ? 'فشل إنشاء حساب المدير' : 'Failed to create admin')),
            'error'
          );
          if (already) { state.needsServerSetup = false; render(); }
        }
        return;
      }

      // A stale/forged setup screen must never create a device-local Admin
      // while the app is configured for the shared server.
      if (isServerModeEnabled()) {
        state.needsServerSetup = false;
        showNotification(
          state.language === 'ar' ? 'إعداد الخادم مطلوب' : 'Server Setup Required',
          state.language === 'ar'
            ? 'إعداد المتصفح غير متاح. اطلب من مشغل الخادم إنشاء حساب المدير.'
            : 'Browser setup is unavailable. Ask the server operator to create the administrator account.',
          'warning'
        );
        render();
        return;
      }

      // Create local admin (hashed)
      const hashed = await Security.hashPassword(password, null, { algo: 'pbkdf2-sha256' });
      const admin = {
        id: generateId('user'),
        name,
        email,
        role: 'Admin',
        permissions: {},
        subscriptions: Object.keys(SERVICES), // Admin gets all services
        passwordHash: hashed.hash,
        salt: hashed.salt,
        passwordAlgo: hashed.algo,
        passwordIterations: hashed.iterations,
        _lastModified: Date.now(),
        _deleted: false
      };

      state.users = [admin];
      markCollectionDirty('users');
      saveState();

      SessionManager.createSession(admin.id);
      state.currentUser = admin;
      rememberLoginAccount(admin);
      state.currentView = getPostLoginLandingViewForUser(admin);
      saveState();

      showNotification(state.language === 'ar' ? 'نجاح' : 'Success', state.language === 'ar' ? 'تم إنشاء حساب المدير (محلي)' : 'Admin account created (local)', 'success');
      render();

      // Generate a Recovery Key on first run (recommended for safe password resets in local mode)
      if (!state.localRecovery) {
        setTimeout(() => {
          generateAndShowRecoveryKey().catch(() => {});
        }, 300);
      }
    } catch (err) {
      console.error('First run setup error:', err);
      showNotification(state.language === 'ar' ? 'خطأ' : 'Error', state.language === 'ar' ? 'فشل إنشاء حساب المدير' : 'Failed to create admin', 'error');
    }
  });
}

// SAVED SIGN-IN ACCOUNTS (device-local chooser): at most 5 {name, email, lastUsedAt}, never a
// credential or record id (reads and writes re-pick those fields); private mode shows no chooser.
const ALBAYAN_SAVED_ACCOUNTS_KEY = 'albayan_saved_accounts';
const ALBAYAN_SAVED_ACCOUNTS_MAX = 5;

// Pre-login chooser UI state (in-memory only; reset after a successful login).
let _loginChooserMode = 'auto'; // 'auto' => chooser when saved accounts exist
let _loginPrefillEmail = '';

function _normalizeSavedAccountEmail(value) {
  const email = String(value || '').trim().toLowerCase();
  if (!email || email.length > 120) return '';
  const at = email.indexOf('@');
  if (at < 1 || at === email.length - 1) return '';
  return email;
}

function getSavedLoginAccounts() {
  try {
    const raw = localStorage.getItem(ALBAYAN_SAVED_ACCOUNTS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const out = [];
    for (const entry of parsed) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
      const email = _normalizeSavedAccountEmail(entry.email);
      if (!email) continue;
      if (out.some(acc => acc.email === email)) continue;
      out.push({
        name: String(entry.name || '').slice(0, 80),
        email: email,
        lastUsedAt: Math.max(0, Number(entry.lastUsedAt) || 0)
      });
      if (out.length >= ALBAYAN_SAVED_ACCOUNTS_MAX) break;
    }
    return out;
  } catch (_) {
    return [];
  }
}

function _writeSavedLoginAccounts(list) {
  try {
    const safe = (Array.isArray(list) ? list : [])
      .map(acc => ({
        name: String((acc && acc.name) || '').slice(0, 80),
        email: _normalizeSavedAccountEmail(acc && acc.email),
        lastUsedAt: Math.max(0, Number(acc && acc.lastUsedAt) || 0)
      }))
      .filter(acc => acc.email)
      .slice(0, ALBAYAN_SAVED_ACCOUNTS_MAX);
    if (safe.length === 0) {
      localStorage.removeItem(ALBAYAN_SAVED_ACCOUNTS_KEY);
    } else {
      localStorage.setItem(ALBAYAN_SAVED_ACCOUNTS_KEY, JSON.stringify(safe));
    }
  } catch (_) { /* storage blocked: best-effort convenience only */ }
}

// Upsert after EVERY successful sign-in (form or biometric), newest first.
function rememberLoginAccount(user) {
  try {
    const email = _normalizeSavedAccountEmail(user && user.email);
    if (email) {
      const rest = getSavedLoginAccounts().filter(acc => acc.email !== email);
      _writeSavedLoginAccounts([
        { name: String((user && user.name) || ''), email: email, lastUsedAt: Date.now() },
        ...rest
      ]);
    }
  } catch (_) {}
  // The next logged-out render starts from the chooser again.
  _loginChooserMode = 'auto';
  _loginPrefillEmail = '';
}

async function removeSavedLoginAccount(email) {
  const target = _normalizeSavedAccountEmail(email);
  if (!target) return;
  const isAr = state.language === 'ar';
  const entry = getSavedLoginAccounts().find(acc => acc.email === target);
  const label = (entry && entry.name) ? entry.name : target;
  const ok = await appConfirm(isAr
    ? `إزالة "${label}" من هذا الجهاز؟ لن يُحذف الحساب نفسه.`
    : `Remove "${label}" from this device? The account itself is not deleted.`);
  if (!ok) return;
  _writeSavedLoginAccounts(getSavedLoginAccounts().filter(acc => acc.email !== target));
  if (_loginPrefillEmail === target) _loginPrefillEmail = '';
  render();
}

function loginChooserPick(email) {
  const target = _normalizeSavedAccountEmail(email);
  if (!target || !getSavedLoginAccounts().some(acc => acc.email === target)) return;
  _loginPrefillEmail = target;
  _loginChooserMode = 'form';
  render();
}

function loginChooserUseAnother() {
  _loginPrefillEmail = '';
  _loginChooserMode = 'form';
  render();
}

function loginShowAccountChooser() {
  _loginPrefillEmail = '';
  _loginChooserMode = 'auto';
  render();
}

// bashir_darnawi@… — the domain never renders on the shared login screen.
function maskEmailForDisplay(email) {
  const value = String(email || '');
  const at = value.indexOf('@');
  if (at < 1) return value;
  let local = value.slice(0, at);
  if (local.length > 24) local = local.slice(0, 24) + '…';
  return local + '@…';
}

function _savedAccountInitial(acc) {
  const source = String((acc && (acc.name || acc.email)) || '').trim();
  return (source.charAt(0) || 'A').toUpperCase();
}

// Shared header (brand mark + bilingual title) for both pre-login surfaces.
function _renderLoginBrandHeader(subtitle) {
  if (IS_STUDIO_SHELL) {
    // The studio front door wears its own brand.
    const isAr = state.language === 'ar';
    return `
          <div class="text-center mb-8">
            <div class="w-16 h-16 rounded-3xl mx-auto mb-4 bg-gradient-to-br from-blue-600 to-cyan-500 shadow-lg shadow-blue-500/20 flex items-center justify-center">
              <i data-lucide="rocket" class="w-8 h-8 text-white"></i>
            </div>
            <h1 class="text-3xl font-extrabold text-slate-900 dark:text-white tracking-tight">${isAr ? 'استوديو إعلانات البيان' : 'Albayan Ads Studio'}</h1>
            <p class="text-slate-500 mt-2">${isAr ? 'سجّل الدخول لإدارة حملاتك ومحفظتك' : 'Sign in to manage your campaigns and wallet'}</p>
            <div id="studio-login-help">${typeof renderStudioLoginHelp === 'function' ? renderStudioLoginHelp() : ''}</div>
          </div>`;
  }
  return `
          <div class="text-center mb-8">
            <div class="w-16 h-16 rounded-3xl mx-auto mb-4 alb-mark alb-mark-dot flex items-center justify-center">
              <span class="text-white text-2xl font-extrabold">A</span>
            </div>
            <h1 class="text-3xl font-extrabold text-slate-900 dark:text-white tracking-tight">Albayan <span class="text-lg font-bold text-slate-400">البيان</span></h1>
            <p class="text-slate-500 mt-1">${state.language === 'ar' ? 'إدارة مكتب الإعلان' : 'Ad office management'}</p>
            <p class="text-sm text-slate-400 mt-2">${subtitle}</p>
          </div>`;
}

// "See also"-style footer: policy links + copyright (shared by both surfaces). Links to the two pages
// name the app's language (?lang=): the packaged app opens them in the phone's browser, which has none
// of the app's memory (without it the page shows the phone's language).
function renderLoginFooterLinks(isRTL) {
  return `
          <div data-account-policy-links class="mt-4 flex flex-wrap items-center justify-center gap-2 text-xs">
            <a href="https://albayanhub.com/privacy?lang=${isRTL ? 'ar' : 'en'}" target="_blank" rel="noopener noreferrer" class="min-h-11 inline-flex items-center px-3 font-semibold text-indigo-600 dark:text-indigo-300 hover:underline">
              ${isRTL ? 'سياسة الخصوصية' : 'Privacy Policy'}
            </a>
            <a href="https://albayanhub.com/delete-account?lang=${isRTL ? 'ar' : 'en'}" target="_blank" rel="noopener noreferrer" class="min-h-11 inline-flex items-center px-3 font-semibold text-rose-600 dark:text-rose-300 hover:underline">
              ${isRTL ? 'طلب حذف الحساب' : 'Request Account Deletion'}
            </a>
          </div>
          <p class="mt-2 text-center text-[11px] text-slate-400">© ${new Date().getFullYear()} ${t('appName')}</p>`;
}

// "اختر حسابًا": the device-local account chooser before the form; picking a card only prefills the
// email (the user still signs in normally).
function renderLoginAccountChooser(savedAccounts, bannersHTML, isRTL) {
  const cards = savedAccounts.map(acc => {
    const safeEmail = Security.escapeHtml(acc.email);
    const displayName = acc.name || maskEmailForDisplay(acc.email);
    return `
            <div class="relative">
              <button type="button" data-email="${safeEmail}" onclick="loginChooserPick(this.dataset.email)"
                class="w-full min-h-12 flex items-center gap-3 rounded-2xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900/50 p-3 ${isRTL ? 'pl-11' : 'pr-11'} hover:shadow-md hover:border-indigo-300 transition-all">
                <div class="w-11 h-11 rounded-full bg-indigo-100 text-indigo-700 dark:bg-indigo-900/40 dark:text-indigo-300 flex items-center justify-center font-extrabold text-lg flex-shrink-0">${Security.escapeHtml(_savedAccountInitial(acc))}</div>
                <div class="min-w-0 flex-1 ${isRTL ? 'text-right' : 'text-left'}">
                  <div class="font-bold text-slate-800 dark:text-white truncate">${Security.escapeHtml(displayName)}</div>
                  <div class="text-xs text-slate-500 truncate" dir="ltr">${Security.escapeHtml(maskEmailForDisplay(acc.email))}</div>
                </div>
                <span class="text-xs font-bold text-indigo-600 dark:text-indigo-300 flex-shrink-0">${isRTL ? 'تسجيل الدخول' : 'Sign in'}</span>
              </button>
              <button type="button" data-email="${safeEmail}" onclick="removeSavedLoginAccount(this.dataset.email)"
                class="absolute ${isRTL ? 'left-0' : 'right-0'} top-1/2 -translate-y-1/2 min-h-11 min-w-11 flex items-center justify-center rounded-xl text-slate-400 hover:text-rose-600"
                aria-label="${isRTL ? `إزالة ${safeEmail} من هذا الجهاز` : `Remove ${safeEmail} from this device`}"
                title="${isRTL ? 'إزالة من هذا الجهاز' : 'Remove from this device'}">
                <i data-lucide="x" class="w-4 h-4"></i>
              </button>
            </div>`;
  }).join('');

  return `
    <div class="min-h-screen flex items-center justify-center p-4">
      <div class="w-full max-w-md">
        <div class="glass-panel w-full p-8 rounded-3xl animate-fade-in-up">
          ${_renderLoginBrandHeader(isRTL ? 'اختر حسابًا' : 'Choose an account')}
          ${bannersHTML}
          <div class="space-y-3">
            ${cards}
            <button type="button" onclick="loginChooserUseAnother()"
              class="w-full min-h-12 flex items-center justify-center gap-2 rounded-2xl border-2 border-dashed border-slate-300 dark:border-slate-700 p-3 font-bold text-slate-500 dark:text-slate-300 hover:border-indigo-300 hover:text-indigo-600 transition-all">
              <i data-lucide="user-plus" class="w-5 h-5"></i>
              <span>${isRTL ? 'إضافة حساب آخر' : 'Use another account'}</span>
            </button>
          </div>
          <button onclick="toggleLanguage()" class="mt-5 text-xs text-slate-400 alb-hover-brand mx-auto block min-h-11">${state.language === 'en' ? 'العربية' : 'English'}</button>
          ${renderLoginFooterLinks(isRTL)}
        </div>
      </div>
    </div>
  `;
}

// Every status banner shown above the pre-login surfaces (server first-run
// setup, insecure-context notice, server-unreachable retry). Shared so the
// chooser and the form can never drift apart.
function _renderLoginBanners(isRTL, webCryptoOk) {
  return `
          ${(typeof getPendingAppLoginRequest === 'function' && !Platform.isCapacitor && getPendingAppLoginRequest()) ? `
          <div class="w-full mb-5 rounded-2xl border border-indigo-200 dark:border-indigo-800 bg-indigo-50 dark:bg-indigo-900/20 p-4 text-sm text-indigo-800 dark:text-indigo-200" role="note">
            <div class="flex items-center gap-3">
              <i data-lucide="smartphone" class="w-5 h-5 flex-shrink-0"></i>
              <div>
                <div class="font-bold mb-1">${isRTL ? 'تسجيل الدخول إلى تطبيق البيان' : 'Signing in to the Albayan app'}</div>
                <div class="text-xs">${isRTL
                  ? 'بعد تسجيل الدخول هنا سترجع تلقائياً إلى التطبيق على هاتفك.'
                  : 'After you sign in here, you will be sent back to the app on your phone.'}</div>
              </div>
            </div>
          </div>
          ` : ''}

          ${(isServerModeEnabled() && state.serverHasNoUsers && state.serverSetupEnabled === true) ? `
          <button type="button" onclick="startServerSetup()" class="w-full mb-5 text-left rounded-2xl border border-indigo-200 dark:border-indigo-800 bg-indigo-50 dark:bg-indigo-900/20 p-4 hover:shadow-md transition-all">
            <div class="flex items-center gap-3">
              <i data-lucide="user-plus" class="w-5 h-5 text-indigo-600 flex-shrink-0"></i>
              <div>
                <div class="font-bold text-indigo-700 dark:text-indigo-300 text-sm">${isRTL ? 'أول مرة؟ أنشئ حساب المدير' : 'First time? Create the admin account'}</div>
                <div class="text-xs text-slate-500 dark:text-slate-400">${isRTL ? 'هذا الخادم جديد ولا يحتوي على أي حساب بعد.' : 'This server is fresh and has no account yet.'}</div>
              </div>
              <i data-lucide="${isRTL ? 'chevron-left' : 'chevron-right'}" class="w-4 h-4 text-indigo-400 ml-auto flex-shrink-0"></i>
            </div>
          </button>
          ` : (isServerModeEnabled() && state.serverHasNoUsers) ? `
          <div class="w-full mb-5 rounded-2xl border border-amber-200 dark:border-amber-800 bg-amber-50 dark:bg-amber-900/20 p-4 text-sm text-amber-800 dark:text-amber-200">
            <div class="font-bold mb-1">${isRTL ? 'إعداد الخادم مطلوب' : 'Server setup required'}</div>
            <div class="text-xs">${isRTL
              ? 'إعداد المتصفح معطّل. اطلب من مشغل الخادم استخدام متغيرات ALBAYAN_BOOTSTRAP_ADMIN_* أو أمر إنشاء المدير من الطرفية.'
              : 'Browser setup is disabled. Ask the server operator to use ALBAYAN_BOOTSTRAP_ADMIN_* or the create-admin CLI command.'}</div>
          </div>
          ` : ''}

          ${webCryptoOk ? '' : `
          <div class="w-full mb-5 rounded-2xl border border-amber-200 dark:border-amber-800 bg-amber-50 dark:bg-amber-900/20 p-4 text-sm text-amber-800 dark:text-amber-200" role="note">
            <div class="font-bold mb-1">${isRTL ? 'اتصال غير مشفّر' : 'Insecure connection'}</div>
            <div class="text-xs">${isRTL
              ? 'التطبيق مفتوح عبر HTTP غير الآمن. تسجيل الدخول يعمل، لكن للحماية الكاملة افتحه عبر https:// أو localhost.'
              : 'The app is open over insecure HTTP. Sign-in still works, but for full security open it via https:// or localhost.'}</div>
          </div>
          `}

          ${state.serverProbeFailed ? `
          <div class="w-full mb-5 rounded-2xl border border-rose-200 dark:border-rose-800 bg-rose-50 dark:bg-rose-900/20 p-4 text-sm text-rose-800 dark:text-rose-200" role="alert">
            <div class="font-bold mb-1">${isRTL ? 'تعذّر الوصول إلى الخادم' : 'Server unreachable'}</div>
            <div class="text-xs mb-3">${isRTL
              ? 'لم يستجب خادم البيان أثناء بدء التشغيل، لذا يعمل التطبيق الآن على البيانات المحلية لهذا الجهاز فقط.'
              : 'The Albayan server did not respond during startup, so the app is currently using this device’s local data only.'}</div>
            <button type="button" onclick="retryServerDetection()" class="min-h-11 rounded-xl bg-rose-600 px-4 py-2 text-sm font-bold text-white hover:bg-rose-700">
              ${isRTL ? 'إعادة محاولة الاتصال' : 'Retry connection'}
            </button>
          </div>
          ` : ''}`;
}

// Native login screen mode toggles (packaged app only).
function nativeLoginUseForm() {
  _nativeLoginMode = 'form';
  render();
}

function nativeLoginUseBrowser() {
  _nativeLoginMode = 'browser';
  render();
}

// The packaged app's SYSTEM-BROWSER sign-in: a button opening the hosted login in Safari/Chrome, a
// waiting card during the round-trip, and a fallback link to the in-app form.
function renderNativeAppLogin(bannersHTML, isRTL) {
  const waiting = typeof isAppBrowserLoginWaiting === 'function' && isAppBrowserLoginWaiting();
  const exchanging = typeof isAppBrowserLoginExchanging === 'function' && isAppBrowserLoginExchanging();

  let bodyHTML;
  if (exchanging) {
    bodyHTML = `
          <div class="text-center py-2" role="status" aria-live="polite">
            <div class="w-12 h-12 border-4 border-indigo-200 border-t-indigo-600 rounded-full animate-spin mx-auto mb-4"></div>
            <p class="font-bold text-slate-700 dark:text-slate-200">${isRTL ? 'جارٍ إكمال تسجيل الدخول...' : 'Completing sign-in...'}</p>
          </div>`;
  } else if (waiting) {
    bodyHTML = `
          <div class="text-center py-2" role="status" aria-live="polite">
            <div class="w-12 h-12 border-4 border-indigo-200 border-t-indigo-600 rounded-full animate-spin mx-auto mb-4"></div>
            <p class="font-bold text-slate-700 dark:text-slate-200">${isRTL ? 'أكمل تسجيل الدخول في المتصفح' : 'Finish signing in in the browser'}</p>
            <p class="mt-2 text-xs text-slate-500 dark:text-slate-400">${isRTL
              ? 'سيعيدك المتصفح إلى التطبيق تلقائياً بعد تسجيل الدخول.'
              : 'The browser will bring you back to the app automatically after you sign in.'}</p>
            <button type="button" onclick="startAppBrowserLogin()" class="mt-5 w-full min-h-12 btn-shine alb-btn-primary text-white font-extrabold py-3 rounded-xl transition-all">
              ${isRTL ? 'فتح المتصفح مرة أخرى' : 'Open the browser again'}
            </button>
            <button type="button" onclick="cancelAppBrowserLogin()" class="mt-3 w-full min-h-11 rounded-xl px-4 py-2 font-bold text-slate-500 hover:text-slate-700 dark:text-slate-300">
              ${isRTL ? 'إلغاء' : 'Cancel'}
            </button>
          </div>`;
  } else {
    bodyHTML = `
          <button type="button" onclick="startAppBrowserLogin()" class="w-full min-h-12 btn-shine alb-btn-primary text-white font-extrabold py-3 rounded-xl transition-all flex items-center justify-center gap-2">
            <i data-lucide="log-in" class="w-5 h-5"></i>
            <span>${isRTL ? 'تسجيل الدخول' : 'Sign in'}</span>
          </button>
          <p class="mt-3 text-xs text-slate-500 dark:text-slate-400 text-center leading-5">${isRTL
            ? 'يفتح المتصفح لتسجيل الدخول بأمان — كلمات المرور المحفوظة تعمل هناك.'
            : 'Opens your browser to sign in securely — saved passwords work there.'}</p>
          <button type="button" onclick="nativeLoginUseForm()" class="mt-4 text-xs text-slate-400 alb-hover-brand mx-auto block min-h-11">
            ${isRTL ? 'تسجيل الدخول داخل التطبيق بدلاً من ذلك' : 'Sign in inside the app instead'}
          </button>`;
  }

  return `
    <div class="min-h-screen flex items-center justify-center p-4">
      <div class="w-full max-w-md">
        <div class="glass-panel w-full p-8 rounded-3xl animate-fade-in-up">
          ${_renderLoginBrandHeader(t('signInTitle'))}
          ${bannersHTML}
          ${bodyHTML}
          <button onclick="toggleLanguage()" class="mt-5 text-xs text-slate-400 alb-hover-brand mx-auto block min-h-11">${state.language === 'en' ? 'العربية' : 'English'}</button>
          ${renderLoginFooterLinks(isRTL)}
        </div>
      </div>
    </div>
  `;
}

function renderLogin() {
  const isRTL = state.language === 'ar';
  // SYSTEM-BROWSER APP LOGIN, web side: after a successful handoff the tab
  // shows "return to the app" — keep showing it through any stray re-render
  // instead of dropping the user back onto a login form.
  if (window.__albayanAppLoginReturn?.consumed && typeof _renderAppLoginReturnHTML === 'function') {
    return _renderAppLoginReturnHTML();
  }
  // Passkeys only where they work (local mode, secure origin): server mode has no challenge or
  // credential endpoints, so its login draws no Passkey button (a disabled one read as unfinished).
  const passkeySupported = !isServerModeEnabled()
    && !!(window.PublicKeyCredential && navigator.credentials && window.isSecureContext);
  // Plain http:// (a LAN IP) hides crypto.subtle and clipboard/passkeys: login still works (pure-JS
  // fallback in 02-security.js), but say why security features are degraded.
  const webCryptoOk = !!(globalThis.crypto && globalThis.crypto.subtle);
  const passkeyHint = isRTL ? 'يمكنك استخدام بصمة/Face ID (Passkey) إذا تم إعدادها مسبقاً.' : 'You can use a Passkey (Face ID / Touch ID) if you already set one up.';

  const bannersHTML = _renderLoginBanners(isRTL, webCryptoOk);

  // Packaged apps open directly on the app-owned form. Secure browser sign-in
  // remains optional for password-manager, passkey, or SSO flows.
  if (typeof isSystemBrowserLoginEnabled === 'function' && isSystemBrowserLoginEnabled()
      && (typeof _nativeLoginMode === 'undefined' || _nativeLoginMode !== 'form')) {
    return renderNativeAppLogin(bannersHTML, isRTL);
  }

  const savedAccounts = getSavedLoginAccounts();
  // A prefilled account that was removed meanwhile falls back to the plain form.
  const prefillAccount = _loginPrefillEmail
    ? (savedAccounts.find(acc => acc.email === _loginPrefillEmail) || null)
    : null;
  if (_loginPrefillEmail && !prefillAccount) _loginPrefillEmail = '';
  const showChooser = savedAccounts.length > 0 && _loginChooserMode === 'auto' && !prefillAccount;
  if (showChooser) return renderLoginAccountChooser(savedAccounts, bannersHTML, isRTL);

  const emailFieldHTML = prefillAccount ? `
            <div>
              <label class="block text-xs font-bold text-slate-600 dark:text-slate-400 uppercase mb-2">${t('email')}</label>
              <div class="flex items-center gap-3 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900/50 px-3 py-2">
                <div class="w-9 h-9 rounded-full bg-indigo-100 text-indigo-700 dark:bg-indigo-900/40 dark:text-indigo-300 flex items-center justify-center font-extrabold flex-shrink-0">${Security.escapeHtml(_savedAccountInitial(prefillAccount))}</div>
                <div class="min-w-0 flex-1 ${isRTL ? 'text-right' : 'text-left'}">
                  <div class="text-sm font-bold text-slate-800 dark:text-white truncate">${Security.escapeHtml(prefillAccount.name || maskEmailForDisplay(prefillAccount.email))}</div>
                  <div class="text-xs text-slate-500 truncate" dir="ltr">${Security.escapeHtml(maskEmailForDisplay(prefillAccount.email))}</div>
                </div>
                <button type="button" onclick="loginShowAccountChooser()" class="min-h-11 px-2 text-sm font-bold alb-link flex-shrink-0">${isRTL ? 'تغيير' : 'Change'}</button>
              </div>
              <input type="hidden" id="login-email" value="${Security.escapeHtml(prefillAccount.email)}" />
            </div>` : `
            <div>
              <label class="block text-xs font-bold text-slate-600 dark:text-slate-400 uppercase mb-2">${t('email')}</label>
              <div class="relative">
                <i data-lucide="mail" class="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-slate-400"></i>
                <input type="email" id="login-email" dir="ltr" lang="en" inputmode="email" autocapitalize="none" autocorrect="off" spellcheck="false" lang="en" inputmode="email" autocapitalize="none" autocorrect="off" spellcheck="false" required class="w-full pl-10 pr-4 py-3 glass-input rounded-xl" placeholder="name@company.com" autocomplete="username" />
              </div>
            </div>`;

  return `
    <div class="min-h-screen flex items-center justify-center p-4">
      <div class="w-full max-w-md">
        <div class="glass-panel w-full p-8 rounded-3xl animate-fade-in-up">
          ${_renderLoginBrandHeader(t('signInTitle'))}
          ${bannersHTML}

          <form id="login-form" class="space-y-4">
            ${emailFieldHTML}
            <div>
              <label class="block text-xs font-bold text-slate-600 dark:text-slate-400 uppercase mb-2">${t('password')}</label>
              <div class="relative">
                <i data-lucide="lock" class="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-slate-400"></i>
                <input type="password" id="login-password" dir="ltr" lang="en" autocapitalize="none" autocorrect="off" spellcheck="false" lang="en" autocapitalize="none" autocorrect="off" spellcheck="false" required class="w-full pl-10 pr-4 py-3 glass-input rounded-xl" placeholder="••••••••" autocomplete="current-password" />
              </div>
            </div>

            ${isServerModeEnabled() ? `
            <label class="flex items-center gap-2 pt-1 select-none cursor-pointer" for="login-remember">
              <input type="checkbox" id="login-remember" class="w-5 h-5 accent-indigo-600" ${(typeof Platform !== 'undefined' && Platform.isCapacitor) ? 'checked' : ''} />
              <span class="text-sm text-slate-600 dark:text-slate-300">${isRTL ? 'تذكرني على هذا الجهاز' : 'Remember me on this device'}</span>
            </label>
            ` : ''}

            <div class="flex items-center justify-between pt-1">
              ${isServerModeEnabled()
                ? `<span id="login-forgot-note" class="text-xs text-slate-500">${isRTL ? 'نسيت كلمة المرور؟ تواصل مع المدير.' : 'Forgot your password? Contact an administrator.'}</span>`
                : `<button type="button" onclick="showPasswordResetModal()" class="text-sm font-medium alb-link">${t('forgotPassword')}</button>`}
              <button type="button" onclick="toggleLanguage()" class="text-sm font-bold text-slate-500 alb-hover-brand">
                ${state.language === 'en' ? 'العربية' : 'English'}
              </button>
            </div>

            <button type="submit" class="w-full btn-shine alb-btn-primary text-white font-extrabold py-3 rounded-xl transition-all">
              ${t('loginButton')}
            </button>
          </form>

          ${passkeySupported ? `
          <div class="my-6 flex items-center gap-3">
            <div class="flex-1 h-px bg-slate-200 dark:bg-slate-800"></div>
            <div class="text-[11px] font-bold text-slate-400 uppercase">${isRTL ? 'أو' : 'or'}</div>
            <div class="flex-1 h-px bg-slate-200 dark:bg-slate-800"></div>
          </div>

          <button type="button"
            onclick="passkeySignIn()"
            class="w-full glass-panel rounded-xl px-4 py-3 font-extrabold flex items-center justify-center gap-2 hover:shadow-xl${prefillAccount ? ' border border-indigo-200 dark:border-indigo-800' : ''}"
            title="${Security.escapeHtml(passkeyHint)}"
          >
            <i data-lucide="key-round" class="w-5 h-5"></i>
            <span>${isRTL ? 'تسجيل الدخول باستخدام Passkey' : 'Sign in with a Passkey'}</span>
          </button>
          <div class="mt-2 text-[11px] text-slate-400 text-center">
            ${passkeyHint}
          </div>` : ''}
          ${(typeof isSystemBrowserLoginEnabled === 'function' && isSystemBrowserLoginEnabled()) ? `
          <button type="button" onclick="nativeLoginUseBrowser()" class="mt-3 text-xs font-bold alb-link mx-auto block min-h-11">
            ${isRTL ? 'استخدام تسجيل الدخول عبر المتصفح المحمي' : 'Use secure browser sign-in'}
          </button>
          ` : ''}
          ${savedAccounts.length > 0 ? `
          <button type="button" onclick="loginShowAccountChooser()" class="mt-3 text-xs text-slate-400 alb-hover-brand mx-auto block min-h-11">
            ${isRTL ? 'لست أنت؟ إدارة الحسابات المحفوظة' : 'Not you? Manage saved accounts'}
          </button>
          ` : ''}
          ${renderLoginFooterLinks(isRTL)}
        </div>
      </div>
    </div>
  `;
}

let _postLoginRoutePromise = null;

// A direct link (e.g. /ads-studio) waits in the address bar during login. The
// login lands somewhere safe first; re-apply the link only if this user may open it.
function getAllowedPostLoginView(user, requestedView) {
  const view = String(requestedView || '');
  if (!user || !Object.prototype.hasOwnProperty.call(VIEW_TO_PATH, view)) return null;
  if (isAdminRole(user.role)) return view;
  if (PLATFORM_ADMIN_ONLY_VIEWS.has(view)) return null;
  if ((view === 'delivery-dashboard' || view === 'deliveries') && isDeliveryRole(user.role)) return view;  // as the router
  return userCanAccessView(user, view) ? view : null;
}

function restoreRequestedViewAfterLogin(requestedView) {
  if (!state.currentUser) return false;
  // The root address asks for no screen in particular: everyone gets their landing screen (for an
  // Admin the owner dashboard, no longer the Services Hub that lives at "/").
  const targetView = requestedView === 'services-hub' ? null : getAllowedPostLoginView(state.currentUser, requestedView);
  if (targetView) {
    restoreViewStateFromUrl(targetView);
    // The address is normally already at the requested path. Passing true is
    // safe: updateUrlForView replaces the matching entry, never a duplicate.
    navigateToInternal(targetView, true);
    // A dialog link opened while signed out opens now (its opener re-checks access).
    if (_bootModalParams) restoreModalFromUrl();
    return true;
  }
  _bootModalParams = null;
  // Root, unknown and unauthorized links show the safe landing, not a stale address.
  updateUrlForView(state.currentView, true);
  return false;
}

function loginFromCurrentRoute(email, password, rememberMe) {
  const requestedView = getViewFromUrl();
  const loginPromise = handleLogin(email, password, rememberMe === true);
  if (!loginPromise || typeof loginPromise.then !== 'function') return loginPromise;

  // Click and submit can both fire; handleLogin() returns one shared promise, so attach one redirect.
  if (_postLoginRoutePromise === loginPromise) return loginPromise;
  _postLoginRoutePromise = loginPromise;
  const clearPendingRoute = () => {
    if (_postLoginRoutePromise === loginPromise) _postLoginRoutePromise = null;
  };
  loginPromise.then(() => {
    if (state.currentUser) restoreRequestedViewAfterLogin(requestedView);
    clearPendingRoute();
  }, clearPendingRoute);
  return loginPromise;
}

function attachLoginHandlers() {
  const form = document.getElementById('login-form');
  // #region agent log
  // Hypothesis H-LUI: User reports "login doesn't work" but we see no H-LOGIN logs.
  // Confirm whether the login handler is attached and whether submit fires (no PII).
  try {
    if (typeof window.__albayanDebugEmit === 'function') {
      window.__albayanDebugEmit('H-LUI', 'script.js:attachLoginHandlers', 'attach', {
        formFound: !!form,
        protocol: String(window.location?.protocol || '').slice(0, 16),
        serverMode: !!state.serverMode,
        serverDetected: !!state.serverDetected,
        override: String(state.serverModeOverride || '').slice(0, 16),
      });
    }
  } catch (_) {}
  // #endregion
  if (form) {
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      const email = document.getElementById('login-email').value;
      const password = document.getElementById('login-password').value;
      // #region agent log
      try {
        if (typeof window.__albayanDebugEmit === 'function') {
          window.__albayanDebugEmit('H-LUI', 'script.js:attachLoginHandlers', 'submit', {
            emailLen: String(email || '').length,
            passwordLen: String(password || '').length,
            hasAt: String(email || '').includes('@'),
            protocol: String(window.location?.protocol || '').slice(0, 16),
            serverMode: !!state.serverMode,
          });
        }
      } catch (_) {}
      // #endregion
      const rememberEl = document.getElementById('login-remember');
      loginFromCurrentRoute(email, password, !!(rememberEl && rememberEl.checked));
    });

    // #region agent log
    // Some browsers won't fire submit if HTML5 validity fails. Capture click + validity state.
    try {
      const submitBtn = form.querySelector('button[type="submit"]');
      if (submitBtn) {
        submitBtn.addEventListener('click', (e) => {
          const emailEl = document.getElementById('login-email');
          const pwEl = document.getElementById('login-password');
          const email = emailEl ? emailEl.value : '';
          const password = pwEl ? pwEl.value : '';
          const emailOk = emailEl && typeof emailEl.checkValidity === 'function' ? emailEl.checkValidity() : null;
          const pwOk = pwEl && typeof pwEl.checkValidity === 'function' ? pwEl.checkValidity() : null;
          const formOk = typeof form.checkValidity === 'function' ? form.checkValidity() : null;
          try {
            if (typeof window.__albayanDebugEmit === 'function') {
              window.__albayanDebugEmit('H-LUI', 'script.js:attachLoginHandlers', 'click', {
                emailLen: String(email || '').length,
                passwordLen: String(password || '').length,
                emailOk,
                pwOk,
                formOk,
                serverMode: !!state.serverMode,
              });
            }
          } catch (_) {}
          // If valid, force the login call here so we don't depend on submit firing.
          if (formOk === true) {
            e.preventDefault();
            const rememberEl = document.getElementById('login-remember');
            loginFromCurrentRoute(email, password, !!(rememberEl && rememberEl.checked));
          }
        });
      }
    } catch (_) {}
    // #endregion

    // A chosen saved account filled the email: start in the password box.
    if (_loginPrefillEmail) {
      const passwordField = document.getElementById('login-password');
      if (passwordField) {
        try { passwordField.focus({ preventScroll: true }); } catch (_) { try { passwordField.focus(); } catch (_) {} }
      }
    }
  }
}

function getWorkspaceViewTitle(view = state.currentView) {
  const keyByView = {
    analytics: 'analytics',
    customers: 'customers',
    receipts: 'receipts',
    pages: 'pages',
    ads: 'ads',
    deliveries: 'deliveries',
    reconciliation: 'jobReconciliation',
    users: 'users',
    audit: 'auditLogs',
    settings: 'settings',
    'delivery-dashboard': 'dashboard',
    'clothes-system': 'clothesSystem',
    'control-center': 'controlCenter'
  };
  const custom = {
    more: state.language === 'ar' ? 'المزيد' : 'More',
    collect: state.language === 'ar' ? 'تحصيل دين' : 'Collect a debt',
    reminders: state.language === 'ar' ? 'التذكيرات' : 'Reminders',
    today: state.language === 'ar' ? 'ملخص اليوم' : 'Daily summary',
    alerts: state.language === 'ar' ? 'التنبيهات' : 'Alerts',
    statement: state.language === 'ar' ? 'كشف حساب' : 'Statement'
  }[view] || platformViewName(view);
  if (custom) return custom;
  const key = keyByView[view];
  return key ? t(key) : t('adManager');
}

// The platform's own screens by the names they give themselves: the sidebar lists them, the top bar titles them.
function platformViewName(view) {
  const ar = state.language === 'ar';
  const hub = ar ? 'مركز الخدمات' : 'Services Hub';
  return { 'services-hub': hub, 'service-placeholder': hub, 'smart-systems': ar ? 'الأنظمة الذكية' : 'Smart Systems', wallet: t('wallet'), 'charge-wallet': ar ? 'اشحن المحفظة' : 'Charge wallet', plans: ar ? 'الباقات والاشتراكات' : 'Plans & bundles' }[view];
}

const FILTER_PANELS_STORAGE_KEY = 'albayan_filter_panels_v1';

function loadWorkspaceFilterPanels() {
  if (!state.expandedFilterPanels || typeof state.expandedFilterPanels !== 'object' || Array.isArray(state.expandedFilterPanels)) {
    state.expandedFilterPanels = {};
  }
  const panels = state.expandedFilterPanels;
  if (panels.__loaded) return panels;
  // Remembered across reloads.
  try {
    const saved = JSON.parse(localStorage.getItem(FILTER_PANELS_STORAGE_KEY) || 'null');
    if (saved && typeof saved === 'object' && !Array.isArray(saved)) {
      for (const [view, open] of Object.entries(saved)) {
        if (typeof open === 'boolean' && panels[view] === undefined) panels[view] = open;
      }
    }
  } catch (_) {}
  Object.defineProperty(panels, '__loaded', { value: true, enumerable: false });
  return panels;
}

function isWorkspaceFilterPanelExpanded(view) {
  // One workspace with optional disclosure of the SAME filters, never forced open by the old
  // Simple/Advanced preference (on a phone that was a screenful of controls).
  const panels = loadWorkspaceFilterPanels();
  if (typeof panels[view] === 'boolean') return panels[view];
  // Folded until asked for, on every screen size (finding B-24: on a computer Receipts opened with
  // six dropdowns in a row). Before: open from 768 px.
  return false;
}

function toggleWorkspaceFilterPanel(view) {
  const panels = loadWorkspaceFilterPanels();
  panels[view] = !isWorkspaceFilterPanelExpanded(view);
  try {
    const persisted = {};
    for (const [key, value] of Object.entries(panels)) if (typeof value === 'boolean') persisted[key] = value;
    localStorage.setItem(FILTER_PANELS_STORAGE_KEY, JSON.stringify(persisted));
  } catch (_) {}
  render();
}

function renderWorkspaceFilterToggle(view, activeCount = 0) {
  const isAr = state.language === 'ar';
  const expanded = isWorkspaceFilterPanelExpanded(view);
  const safeView = Security.escapeHtml(String(view || ''));
  const count = Math.max(0, Number(activeCount) || 0);
  return `
    <button type="button" onclick="toggleWorkspaceFilterPanel('${safeView}')" class="workspace-filter-toggle touch-target ${expanded ? 'is-open' : ''}" aria-expanded="${expanded ? 'true' : 'false'}" aria-controls="${safeView}-advanced-filters">
      <i data-lucide="sliders-horizontal" class="w-4 h-4"></i>
      <span>${(expanded ? (isAr ? 'إخفاء| الفلاتر' : 'Hide| filters') : (isAr ? 'الفلاتر| والترتيب' : 'Filters| &amp; sort')).replace('|', '<span>')}</span></span>
      ${count > 0 ? `<span class="workspace-filter-count">${count}</span>` : ''}
      <i data-lucide="chevron-${expanded ? 'up' : 'down'}" class="w-4 h-4"></i>
    </button>
  `;
}

// Filters in force, shown while the filter panel is folded: one chip for each dropdown that is not
// on its first choice, with its name and its value. Pressing a chip puts that one filter back; "Clear
// all" does it for every chip. They are read from the panel's own dropdowns, so each list gets them
// the same way. A dropdown marked data-quick is one whose state the quick filters already show.
// Quick filters are tabs with counts (DESIGN.md 7.5): each says how many records it would list.
// One tab: [key, what a press runs, its words, its count, its colour when chosen].
function renderQuickTabs(id, label, active, tabs) {
  return `<div id="${id}" class="smart-filter-chips" role="group" aria-label="${label}">${tabs.map(([key, open, words, count, tone]) =>
    `<button type="button" onclick="${open}" aria-pressed="${active === key}" class="smart-filter-chip${active === key ? ` is-active${tone ? ` is-${tone}` : ''}` : ''}">${words}<b>${count}</b></button>`).join('')}</div>`;
}

function workspaceFiltersInForce(html) {
  const head = /<div id="[a-z]+-advanced-filters" class="workspace-advanced-panel hidden"/.exec(html);
  if (!head) return html;
  let depth = 0, end = head.index;
  for (const tag of html.slice(head.index).matchAll(/<(\/?)div\b/g)) {
    depth += tag[1] ? -1 : 1;
    if (!depth) { end = head.index + tag.index; break; }
  }
  const isAr = state.language === 'ar', chips = [], resets = [];
  for (const [, tag, body] of html.slice(head.index, end).matchAll(/<select\b([^>]*)>([\s\S]*?)<\/select>/g)) {
    const options = Array.from(body.matchAll(/<option value="([^"]*)"([^>]*)>([^<]*)</g));
    const chosen = options.find(option => /\sselected/.test(option[2]));
    const change = (tag.match(/\sonchange="([^"]*)"/) || [])[1] || '';
    if (!chosen || chosen === options[0] || !change.includes('this.value') || /\sdata-quick/.test(tag)) continue;
    const reset = change.replace(/this\.value/g, `'${options[0][1]}'`);
    const name = (tag.match(/\saria-label="([^"]*)"/) || [])[1];
    resets.push(reset);
    chips.push(`<button type="button" class="workspace-active-filter" onclick="${reset}" title="${isAr ? 'إزالة هذا الفلتر' : 'Remove this filter'}">${name ? `<b>${name}:</b> ` : ''}${chosen[3].trim()}<i data-lucide="x"></i></button>`);
  }
  if (!chips.length) return html;
  const all = chips.length > 1 ? `<button type="button" class="workspace-active-filter is-clear" onclick="${resets.join(';')}">${isAr ? 'مسح الكل' : 'Clear all'}</button>` : '';
  return `${html.slice(0, head.index)}<div class="workspace-active-filters" role="group" aria-label="${isAr ? 'الفلاتر المطبّقة' : 'Filters in force'}">${chips.join('')}${all}</div>${html.slice(head.index)}`;
}

function renderWorkspaceTopbar() {
  const isAr = state.language === 'ar';
  return `
    <header class="workspace-topbar sticky top-0 z-30 border-b border-slate-200/80 bg-white/90 dark:border-slate-800 dark:bg-slate-950/90">
      <div class="mx-auto flex max-w-7xl items-center gap-4 px-8 py-3">
        <div class="min-w-0">
          <div class="text-[11px] font-bold uppercase tracking-[0.16em] text-indigo-500">${isAr ? 'مساحة العمل' : 'Workspace'}</div>
          <div class="truncate text-sm font-bold text-slate-800 dark:text-white">${Security.escapeHtml(getWorkspaceViewTitle())}</div>
        </div>
        <button type="button" onclick="toggleCommandPalette()" class="workspace-global-search ml-auto" aria-haspopup="dialog">
          <i data-lucide="search" class="h-4 w-4 text-indigo-500"></i>
          <span class="truncate">${isAr ? 'ابحث عن عميل أو وصل أو صفحة أو إعلان...' : 'Find a customer, receipt, page or ad...'}</span>
          <kbd>Ctrl K</kbd>
        </button>
      </div>
    </header>
  `;
}

function canOpenWorkspaceView(view) {
  if (isAdminRole(state.currentUser?.role)) return true;
  if (isDeliveryRole(state.currentUser?.role) && (view === 'delivery-dashboard' || view === 'deliveries')) return true;
  const permissionByView = {
    analytics: 'analytics',
    customers: 'customers',
    receipts: 'receipts',
    pages: 'pages',
    ads: 'ads',
    deliveries: 'deliveries'
  };
  const moduleName = permissionByView[view];
  return !!moduleName && (currentUserHasPermission(moduleName, 'view') || currentUserHasPermission(moduleName, 'viewOwn'));
}

function renderMobileBottomNavigation() {
  // 2026-09 design: Home · Receipts · (+) · Customers · More, see 12d-manager-shell.js.
  if (typeof renderManagerTabBar === 'function') return renderManagerTabBar();
  const isAr = state.language === 'ar';
  const candidates = isDeliveryRole(state.currentUser?.role)
    ? [
        { id: 'delivery-dashboard', icon: 'layout-dashboard', label: isAr ? 'الرئيسية' : 'Home' },
        { id: 'deliveries', icon: 'truck', label: isAr ? 'التوصيل' : 'Delivery' }
      ]
    : [
        { id: 'analytics', icon: 'layout-dashboard', label: isAr ? 'الرئيسية' : 'Home' },
        { id: 'customers', icon: 'users', label: isAr ? 'العملاء' : 'Customers' },
        { id: 'receipts', icon: 'receipt', label: isAr ? 'الوصولات' : 'Receipts' },
        { id: 'ads', icon: 'megaphone', label: isAr ? 'الإعلانات' : 'Ads' }
      ];
  const items = candidates.filter(item => canOpenWorkspaceView(item.id));
  return `
    <nav class="mobile-bottom-nav" aria-label="${isAr ? 'التنقل السريع' : 'Quick navigation'}">
      ${items.map(item => `
        <button type="button" onclick="navigateTo('${item.id}')" class="mobile-bottom-nav-item ${state.currentView === item.id ? 'is-active' : ''}" aria-current="${state.currentView === item.id ? 'page' : 'false'}">
          <i data-lucide="${item.icon}" class="h-5 w-5"></i>
          <span>${item.label}</span>
        </button>
      `).join('')}
      <button type="button" onclick="toggleMobileMenu()" class="mobile-bottom-nav-item" aria-label="${isAr ? 'المزيد' : 'More'}">
        <i data-lucide="menu" class="h-5 w-5"></i>
        <span>${isAr ? 'المزيد' : 'More'}</span>
      </button>
    </nav>
  `;
}

function renderMainApp(viewHTML = null) {
  const dir = getDir();
  // Every screen sits in the shared frame; only the Studio's own door (/studio) has none. A system
  // keeps its own header, and on phones its own navigation: no phone header or tab bar there.
  const showSidebar = !IS_STUDIO_SHELL;
  const phoneNav = showSidebar && !['clothes-system', 'ads-studio'].includes(state.currentView);
  const side = showSidebar ? renderSidebar() : '';
  
  return `
    <div class="app-shell ui-workspace flex min-h-screen" dir="${dir}" data-ui-design="studio-2026">
      ${side}
      <!-- Sidebar is fixed on desktop (md), so main content must offset by sidebar width for ALL roles -->
      <main class="app-main min-w-0 flex-1 ${side ? (dir === 'rtl' ? 'md:mr-72' : 'md:ml-72') : ''}">
        ${phoneNav ? `
        <header class="mobile-app-header sticky top-0 z-20 bg-white/90 dark:bg-slate-900/90 backdrop-blur-md border-b border-slate-200 dark:border-slate-800 px-3 sm:px-6 py-2.5 md:hidden flex justify-between items-center gap-2">
          <button type="button" onclick="${isCurrentUserAdmin() ? "navigateTo('services-hub')" : `editUser('${Security.escapeHtml(String(state.currentUser?.id || ''))}')`}" class="touch-target flex h-10 w-10 flex-shrink-0 items-center justify-center rounded-full alb-mark text-white font-bold" aria-label="${state.language === 'ar' ? 'حسابي' : 'My account'}">${Security.escapeHtml(String(state.currentUser?.name || 'U').trim().charAt(0).toUpperCase() || 'U')}</button>
          <div class="min-w-0 flex-1">
            <div class="truncate text-[15px] font-extrabold text-slate-900 dark:text-white">${Security.escapeHtml(String(getWorkspaceViewTitle()))}</div>
            <div class="truncate text-[11px] text-slate-500 dark:text-slate-400">${t('adManager')}</div>
          </div>
          <div class="flex items-center gap-1">
            <button type="button" onclick="toggleCommandPalette()" class="touch-target flex h-11 w-11 flex-shrink-0 items-center justify-center rounded-xl text-slate-600 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-800" aria-label="${state.language === 'ar' ? 'البحث الذكي' : 'Smart search'}"><i data-lucide="search" class="w-5 h-5"></i></button>
            <button type="button" onclick="toggleMobileMenu()" class="mobile-menu-button touch-target flex h-11 w-11 flex-shrink-0 items-center justify-center rounded-xl text-slate-600 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-800" aria-label="${state.language === 'ar' ? 'فتح القائمة' : 'Open menu'}" aria-controls="app-sidebar" aria-expanded="${state.isMobileMenuOpen ? 'true' : 'false'}"><i data-lucide="menu" class="w-6 h-6"></i></button>
          </div>
        </header>
        ${renderWorkspaceTopbar()}
        ` : ''}
        <div id="workspace-view-content" data-view="${Security.escapeHtml(String(state.currentView || ''))}" class="app-content min-w-0 p-4 md:p-8 max-w-7xl mx-auto">${viewHTML === null ? renderView() : viewHTML}</div>
      </main>
      ${phoneNav ? renderMobileBottomNavigation() : ''}
    </div>
    ${typeof shellShouldShowOnboarding === 'function' && shellShouldShowOnboarding() ? renderMobileOnboarding() : ''}
  `;
}

function renderAlwaysAvailableAccountLinks() {
  const isAr = state.language === 'ar';
  return `
    <div data-account-policy-links class="grid grid-cols-2 gap-2 text-[11px]">
      <a href="https://albayanhub.com/privacy?lang=${isAr ? 'ar' : 'en'}" target="_blank" rel="noopener noreferrer" class="min-h-11 rounded-lg px-2 py-2 flex items-center justify-center text-center font-semibold text-indigo-600 dark:text-indigo-300 hover:bg-indigo-50 dark:hover:bg-indigo-900/20">
        ${isAr ? 'سياسة الخصوصية' : 'Privacy Policy'}
      </a>
      <a href="https://albayanhub.com/delete-account?lang=${isAr ? 'ar' : 'en'}" target="_blank" rel="noopener noreferrer" class="min-h-11 rounded-lg px-2 py-2 flex items-center justify-center text-center font-semibold text-rose-600 dark:text-rose-300 hover:bg-rose-50 dark:hover:bg-rose-900/20">
        ${isAr ? 'طلب حذف الحساب' : 'Delete Account'}
      </a>
    </div>
  `;
}

// The sidebar of the shared frame: the area switcher, the sections of the area on screen and one
// account menu. A line shows only to an account that may open it, by the rules each screen enforces.
function renderSidebar() {
  const isAr = state.language === 'ar';
  const user = state.currentUser || {};
  const admin = isAdminRole(user.role);
  const view = state.currentView;
  const may = id => admin || (!PLATFORM_ADMIN_ONLY_VIEWS.has(id) && shellCanOpen(id));
  const collect = shellCanCollect();
  const line = (id, icon, label, allowed = may(id), open = `navigateTo('${id}')`, on = view === id) => allowed ? `<button type="button" onclick="${open}"${on ? ' aria-current="page"' : ''} class="frame-link${on ? ' alb-nav-active' : ''}"><i data-lucide="${icon}"></i><span>${label}</span></button>` : '';
  const group = (label, lines) => lines ? `<section class="workspace-nav-group"><h2>${label}</h2>${lines}</section>` : '';
  const manager =
    group(isAr ? 'مساحة العمل' : 'Workspace', line('analytics', 'layout-dashboard', t('analytics')) + line('customers', 'smile', t('customers')) + line('receipts', 'receipt', t('receipts')) + line('pages', 'file-text', t('pages')) + line('ads', 'megaphone', t('ads'))) +
    group(isAr ? 'العمليات' : 'Operations', line('delivery-dashboard', 'layout-dashboard', t('dashboard'), isDeliveryRole(user.role)) + line('today', 'calendar-check', isAr ? 'ملخص اليوم' : 'Daily summary') + line('deliveries', 'truck', t('deliveries')) + line('reconciliation', 'clipboard-check', t('jobReconciliation')) + line('collect', 'hand-coins', isAr ? 'تحصيل دين' : 'Collect a debt', collect) + line('reminders', 'bell-ring', isAr ? 'التذكيرات' : 'Reminders', collect && can('customers', 'viewContacts')) + line('alerts', 'bell', isAr ? 'التنبيهات' : 'Alerts')) +
    group(isAr ? 'الإدارة' : 'Administration', line('users', 'users', t('users')) + line('audit', 'file-clock', t('auditLogs')) + line('settings', 'settings', t('settings')));
  // [first screen, icon, name]; an area is listed only for an account that may open it.
  const areas = [
    admin && ['control-center', 'gauge', isAr ? 'لوحة المالك' : 'Owner dashboard'],
    manager && [admin ? 'analytics' : getAlbayanManagerLandingViewForUser(user), 'briefcase-business', t('adManager')],
    userCanAccessView(user, 'ads-studio') && ['ads-studio', 'rocket', isAr ? 'استوديو الإعلانات' : 'Ads Studio'],
    may('clothes-system') && ['clothes-system', 'shirt', t('clothesSystem')],
    admin && ['services-hub', 'grid-3x3', isAr ? 'الخدمات' : 'Services']
  ].filter(Boolean);
  const here = areas.find(a => a[0] === view) || areas.find(a => a[0] === (PLATFORM_ADMIN_ONLY_VIEWS.has(view) ? 'services-hub' : manager && areas[admin ? 1 : 0][0]));
  // A system hands the frame its sections through its own door ([tab, icon, name, on screen]); the frame
  // draws them and opens each by its address. No list yet (bundle loading, or its gate is up): no lines.
  // The Ads Studio keeps its own list of sections beside the frame, which stays a narrow rail there.
  // An account with no other area gets no rail: the Studio looks as it does at its own door.
  const rail = view === 'ads-studio';
  if (rail && areas.length < 2) return '';
  const system = rail || view === 'clothes-system';
  const door = !rail && system && typeof clothesFrameSections === 'function' ? clothesFrameSections() : [];
  const name = here ? here[2] : t('adManager');
  const dashboard = admin ? line('control-center', 'gauge', areas[0][2]) : '';
  const noBuy = inAppPurchasingHidden();
  const sections = here === areas[0] && admin
    ? dashboard + group(isAr ? 'الأقسام' : 'Areas', areas.slice(1).map(a => line(a[0], a[1], a[2], true)).join(''))
    : here && here[0] === 'services-hub'
      ? dashboard + group(here[2], [['services-hub', 'grid-3x3'], ['smart-systems', 'cpu'], ['wallet', 'wallet'], ['charge-wallet', 'circle-plus', !noBuy], ['plans', 'layers', !noBuy]].map(([id, icon, shown]) => line(id, icon, platformViewName(id), shown)).join(''))
      : system
        ? dashboard + group(name, door.map(([tab, icon, label, on]) => line(tab, icon, label, true, `openAddress('${view}', 'tab=${tab}')`, on)).join(''))
        : dashboard + manager;
  const mark = '<span class="alb-mark frame-mark">A</span>';
  const fold = '<i data-lucide="chevrons-up-down"></i>';
  return `
    ${state.isMobileMenuOpen ? '<div class="mobile-menu-backdrop fixed inset-0 bg-slate-900/60 backdrop-blur-sm z-40 md:hidden" onclick="toggleMobileMenu()" aria-hidden="true"></div>' : ''}
    <aside id="app-sidebar" class="app-sidebar${rail ? ' frame-rail' : ''} fixed inset-y-0 left-0 z-50 w-72 border-r transform transition-transform duration-300 ${state.isMobileMenuOpen ? 'translate-x-0' : '-translate-x-full'} md:translate-x-0 flex flex-col" aria-label="${isAr ? 'التنقل الرئيسي' : 'Main navigation'}">
      <div class="frame-head">
        ${areas.length > 1 ? `<details class="frame-menu">
          <summary>${mark}<span><b>${name}</b><small>${isAr ? 'تبديل القسم' : 'Switch area'}</small></span>${fold}</summary>
          <div class="frame-menu-list">${areas.map(a => `<button type="button" onclick="navigateTo('${a[0]}')"${a === here ? ' aria-current="true"' : ''}><i data-lucide="${a[1]}"></i><span>${a[2]}</span>${a === here ? '<i data-lucide="check"></i>' : ''}</button>`).join('')}</div>
        </details>` : `<div class="frame-one">${mark}<b>${name}</b></div>`}
        <button type="button" onclick="toggleMobileMenu()" class="mobile-sidebar-close touch-target md:hidden" aria-label="${isAr ? 'إغلاق القائمة' : 'Close menu'}"><i data-lucide="x"></i></button>
      </div>
      ${sections || system ? `<nav class="workspace-sidebar-nav">${sections}</nav>` : `
      <div class="frame-locked">
        <i data-lucide="lock"></i>
        <p>${isAr ? 'لا توجد صلاحية' : 'No access granted'}</p>
        <small>${isAr ? 'تواصل مع المدير للحصول على الصلاحيات' : 'Contact admin for permissions'}</small>
      </div>`}
      <details class="frame-menu frame-account">
        <summary><span class="frame-mark frame-avatar">${shellEsc(shellInitial(user.name))}</span><span><b>${shellEsc(user.name || 'User')}</b><small>${shellEsc(shellRoleLabel(state.currentUser?.role || 'Employee', state.language === 'ar'))}</small></span>${fold}</summary>
        <div class="frame-menu-list">
          <button type="button" onclick="editUser('${shellEsc(user.id)}')"><i data-lucide="user-round-cog"></i><span>${isAr ? 'تعديل ملفك الشخصي' : 'Edit your profile'}</span></button>
          <button onclick="toggleTheme()" type="button"><i data-lucide="${state.theme === 'dark' ? 'moon' : state.theme === 'light' ? 'sun' : 'monitor'}"></i><b>${isAr ? 'المظهر' : 'Theme'}</b><span>${shellEsc(shellThemeLabel(state.theme, state.language === 'ar'))}</span></button>
          <button onclick="toggleLanguage()" type="button"><i data-lucide="globe"></i><b>${isAr ? 'اللغة' : 'Language'}</b><span>${state.language.toUpperCase()}</span></button>
          ${renderAlwaysAvailableAccountLinks()}
          <button type="button" onclick="handleLogout()" class="frame-danger"><i data-lucide="log-out"></i><span>${t('logout')}</span></button>
        </div>
      </details>
    </aside>
  `;
}

function renderView() {
  // Admin-only tools (Control Center, merge dialogs) live in admin-tools.js;
  // warm it on the first Admin render so it is ready before the first tap.
  if (typeof preloadAdminToolsForCurrentUser === 'function') preloadAdminToolsForCurrentUser();
  // Leaving the Wallet page ends its forms' retry attempts (walletUiSubmit).
  if (state.currentView !== 'wallet') _walletUiOps.transfer.fp = _walletUiOps.topup.fp = '';
  switch (state.currentView) {
    case 'services-hub': return renderServicesHub();
    case 'control-center':
      if (typeof renderControlCenterView === 'function') return renderControlCenterView();
      ensureAdminToolsLoaded();
      return renderAdminToolsLoadingState();
    case 'smart-systems': return renderSmartSystems();
    case 'clothes-system':
      if (typeof renderClothesSystemView === 'function') return renderClothesSystemView();
      ensureClothesSystemLoaded();
      return renderClothesLoadingState();
    case 'ads-studio':
      if (typeof renderAdsStudioView === 'function') return renderAdsStudioView();
      ensureAdsStudioLoaded();
      return renderAdsStudioLoadingState();
    case 'service-placeholder': return renderServicePlaceholder();
    case 'wallet': return renderWalletView();
    case 'more': return renderMoreView();
    case 'collect': return renderCollectView();
    case 'reminders': return renderRemindersView();
    case 'today': case 'alerts': case 'statement':
      if (typeof renderTrackingView === 'function') return renderTrackingView(state.currentView);
      ensureAdminToolsLoaded();
      return renderAdminToolsLoadingState();
    case 'plans': return renderPlansView();
    case 'charge-wallet': return renderChargeWalletView();
    case 'analytics': return renderAnalyticsView();
    case 'customers': return workspaceFiltersInForce(renderCustomersView());
    case 'receipts': return workspaceFiltersInForce(renderReceiptsView());
    case 'pages': return renderPagesView();
    case 'ads': return workspaceFiltersInForce(renderAdsView());
    case 'deliveries': return renderDeliveriesView();
    case 'reconciliation': return renderReconciliationView();
    case 'users': return renderUsersView();
    case 'audit': return workspaceFiltersInForce(renderAuditView());
    case 'settings': return renderSettingsView();
    case 'delivery-dashboard': return renderDeliveryDashboard();
    case 'no-access': return renderNoAccessView();
    default: return `<div class="text-center py-12"><h2 class="text-2xl font-bold mb-4">${t('welcome')}</h2><p class="text-slate-500">${state.language === 'ar' ? 'اختر صفحة من القائمة الجانبية' : 'Select a view from the sidebar'}</p></div>`;
  }
}

function renderNoAccessView() {
  const isRTL = state.language === 'ar';
  return `
    <div class="min-h-[70vh] flex items-center justify-center">
      <div class="text-center max-w-md mx-auto p-8">
        <div class="w-24 h-24 rounded-full alb-mark flex items-center justify-center mx-auto mb-6 shadow-2xl">
          <i data-lucide="lock" class="w-12 h-12 text-white"></i>
        </div>
        <h1 class="text-3xl font-bold text-slate-800 dark:text-white mb-4">
          ${isRTL ? 'لا توجد صلاحية' : 'No Access Granted'}
        </h1>
        <p class="text-slate-600 dark:text-slate-400 mb-8">
          ${isRTL 
            ? 'لم يتم منحك أي صلاحية بعد. يرجى التواصل مع المدير لتفعيل حسابك.'
            : 'You have not been granted any permissions yet. Please contact your administrator to activate your account.'}
        </p>
        <button onclick="handleLogout()" class="btn-shine alb-btn-primary text-white px-6 py-3 rounded-xl font-bold">
          <i data-lucide="log-out" class="w-5 h-5 inline mr-2"></i>
          ${t('logout')}
        </button>
        <div class="mt-6">${renderAlwaysAvailableAccountLinks()}</div>
      </div>
    </div>
  `;
}

// ==========================================
// SERVICES HUB - Multi-Service Home Page
// ==========================================


function findUserByEmailOrId(value) {
  const raw = String(value || '').trim();
  if (!raw) return null;
  const lower = raw.toLowerCase();

  const users = Array.isArray(state.users) ? state.users : [];
  // Prefer exact id match first
  let u = users.find(x => x && !x._deleted && String(x.id || '') === raw);
  if (u) return u;
  // Then email match
  u = users.find(x => x && !x._deleted && String(x.email || '').toLowerCase() === lower);
  return u || null;
}

// Retry key and busy flag per wallet form live here, not on the button: a
// live-sync re-render swaps the button, and a fresh key moved the money twice.
const _walletUiOps = { transfer: {}, topup: {} };
async function walletUiSubmit(kind, fp, prefix, send) {
  const op = _walletUiOps[kind];
  if (op.busy) return false;
  if (op.fp !== fp) Object.assign(op, { fp, key: `${prefix}:${Security.generateSecureId('idem')}` });
  // The last press under this key already landed (sync brought its row): say
  // so, never "completed", and let the next press be a new action.
  if (walletFindByIdempotency(op.key)) {
    op.fp = '';
    const ar = state.language === 'ar';
    showNotification(ar ? 'تم مسبقاً' : 'Already done', ar ? 'هذه العملية محفوظة من قبل ولم يُرسل شيء جديد. اضغط مرة أخرى لعملية جديدة.' : 'This was already saved earlier; nothing new was sent. Press again to make a new one.', 'info');
    return false;
  }
  const btn = () => document.getElementById(`wallet-${kind}-submit`) || {};
  op.busy = btn().disabled = true;
  try {
    await send(op.key);
    op.fp = '';
    return true;
  } finally {
    op.busy = btn().disabled = false;
  }
}

async function walletTransferFromUi() {
  try {
    if (!state.currentUser?.id) return;
    const toValue = document.getElementById('wallet-transfer-to')?.value || '';
    const amountValue = document.getElementById('wallet-transfer-amount')?.value || '';
    const memoValue = document.getElementById('wallet-transfer-memo')?.value || '';
    const currency = walletNormalizeCurrency(document.getElementById('wallet-transfer-currency')?.value || WALLET.currency);

    const toUser = findUserByEmailOrId(toValue);
    if (!toUser?.id) {
      showNotification(state.language === 'ar' ? 'تحقق' : 'Validation', state.language === 'ar' ? 'المستلم غير موجود' : 'Recipient not found', 'error');
      return;
    }

    const amt = Number(amountValue);
    const amountMinor = walletToMinor(amt, currency);
    if (!Number.isFinite(amountMinor) || amountMinor <= 0) throw new Error(state.language === 'ar' ? 'المبلغ غير صالح' : 'Invalid amount');
    const fingerprint = `${state.currentUser.id}|${toUser.id}|${currency}|${amountMinor}|${String(memoValue || '').trim()}`;
    if (WalletUiGuard.hit(fingerprint)) {
      showNotification(state.language === 'ar' ? 'يرجى الانتظار' : 'Please wait', state.language === 'ar' ? 'يرجى الانتظار... تم منع تكرار العملية' : 'Please wait... duplicate prevented', 'warning');
      return;
    }
    if (!await walletUiSubmit('transfer', fingerprint, 'p2p', idempotencyKey =>
      WALLET.transfer(state.currentUser.id, toUser.id, 0, { memo: memoValue, currency, amountMinor, idempotencyKey }))) return;

    const toEl = document.getElementById('wallet-transfer-to');
    const amtEl = document.getElementById('wallet-transfer-amount');
    const memoEl = document.getElementById('wallet-transfer-memo');
    if (toEl) toEl.value = '';
    if (amtEl) amtEl.value = '';
    if (memoEl) memoEl.value = '';

    showNotification(state.language === 'ar' ? 'نجاح' : 'Success', state.language === 'ar' ? 'تم التحويل بنجاح' : 'Transfer completed', 'success');
    render();
  } catch (e) {
    showNotification(state.language === 'ar' ? 'خطأ' : 'Error', e?.message || (state.language === 'ar' ? 'فشل التحويل' : 'Transfer failed'), 'error');
  }
}

async function walletTopUpFromUi() {
  try {
    if (!state.currentUser?.id) return;
    if (!isAdminRole(state.currentUser.role)) {
      showNotification(state.language === 'ar' ? 'غير مسموح' : 'Not Allowed', state.language === 'ar' ? 'للأدمن فقط' : 'Admin only', 'error');
      return;
    }
    const toValue = document.getElementById('wallet-topup-to')?.value || '';
    const amountValue = document.getElementById('wallet-topup-amount')?.value || '';
    const memoValue = document.getElementById('wallet-topup-memo')?.value || '';
    const currency = walletNormalizeCurrency(document.getElementById('wallet-topup-currency')?.value || WALLET.currency);

    const toUser = findUserByEmailOrId(toValue);
    if (!toUser?.id) {
      showNotification(state.language === 'ar' ? 'تحقق' : 'Validation', state.language === 'ar' ? 'المستلم غير موجود' : 'Recipient not found', 'error');
      return;
    }

    const amt = Number(amountValue);
    const amountMinor = walletToMinor(amt, currency);
    if (!Number.isFinite(amountMinor) || amountMinor <= 0) throw new Error(state.language === 'ar' ? 'المبلغ غير صالح' : 'Invalid amount');
    const fingerprint = `${state.currentUser.id}|${toUser.id}|${currency}|${amountMinor}|${String(memoValue || '').trim()}`;
    if (WalletUiGuard.hit(fingerprint)) {
      showNotification(state.language === 'ar' ? 'يرجى الانتظار' : 'Please wait', state.language === 'ar' ? 'يرجى الانتظار... تم منع تكرار العملية' : 'Please wait... duplicate prevented', 'warning');
      return;
    }
    if (!await walletUiSubmit('topup', fingerprint, 'topup', idempotencyKey =>
      WALLET.credit(toUser.id, 0, { memo: memoValue || 'Top-up', currency, amountMinor, idempotencyKey }))) return;

    const toEl = document.getElementById('wallet-topup-to');
    const amtEl = document.getElementById('wallet-topup-amount');
    const memoEl = document.getElementById('wallet-topup-memo');
    if (toEl) toEl.value = '';
    if (amtEl) amtEl.value = '';
    if (memoEl) memoEl.value = '';

    showNotification(state.language === 'ar' ? 'نجاح' : 'Success', state.language === 'ar' ? 'تم الشحن' : 'Top-up completed', 'success');
    render();
  } catch (e) {
    showNotification(state.language === 'ar' ? 'خطأ' : 'Error', e?.message || (state.language === 'ar' ? 'فشل الشحن' : 'Top-up failed'), 'error');
  }
}


function renderAnalyticsView() {
  const isAr = state.language === 'ar';
  const ads = getVisibleRecords(state.ads).filter(ad => ad.recordType !== 'receipt');
  const receipts = getVisibleRecords(state.receipts);
  const users = getVisibleRecords(state.users);
  const now = Date.now();
  const last7 = now - 7 * 24 * 60 * 60 * 1000;

  // analytics.viewFinancials gates every money figure on this screen;
  // analytics.viewSensitive gates the detailed breakdowns (used/paid splits,
  // collected-vs-outstanding amounts, per-customer spend).
  const canViewFinancials = can('analytics', 'viewFinancials');
  const canViewSensitive = can('analytics', 'viewSensitive');
  // Liquidity coverage is the most sensitive number in the app (it admits how
  // much customer money is uncovered) — Admin only. The appSettings config
  // also syncs only to admins, so a wider gate would show non-admins a
  // permanently empty panel; open it up later only together with a server
  // read carve-out for the config collection.
  const canViewLiquidity = isCurrentUserAdmin();
  const liquidity = canViewLiquidity ? getLiquiditySnapshot() : null;
  const profitability = canViewFinancials && isCurrentUserAdmin()
    ? (typeof getCurrentProfitabilitySnapshot === 'function' ? getCurrentProfitabilitySnapshot(ads) : null)
    : null;

  // Calculate ad revenue - separate paid vs pending/unpaid for clarity.
  // Uses the SAME status-aware spend rule as the customer cards
  // (getAdSpendUSD) so a Stopped ad that spent $100 counts as $100, not its
  // full $500, and the two screens can't contradict each other.
  const paidAds = ads.filter(ad => getAdPaymentState(ad) === 'paid');
  const unpaidAds = ads.filter(ad => getAdPaymentState(ad) !== 'paid');
  const paidAdRevenue = paidAds.reduce((sum, ad) => sum + getAdSpendUSD(ad), 0);
  const unpaidAdRevenue = unpaidAds.reduce((sum, ad) => sum + getAdSpendUSD(ad), 0);
  const totalAdRevenue = paidAdRevenue + unpaidAdRevenue;  // Keep for backwards compatibility

  // MONEY-MATH: TRANSFER_IN receipts are money MOVED between customers, not
  // new money — exclude them from every revenue/volume/collection aggregate
  // (they would double-count the same dollars already inside the source
  // receipt). They DO count in the availability below (the moved money is
  // still usable by the target customer).
  // Same vocabulary as the month-close: canceled/lost receipts are neither
  // revenue nor debt, and paid/unpaid comes from the payment state (legacy
  // isPaid-only rows included), not the raw status text.
  const revenueReceipts = receipts.filter(r => !isTransferInReceipt(r) && !['canceled', 'lost'].includes(getReceiptPaymentState(r)));
  const saleReceipts = revenueReceipts.filter(r => String(r.receiptType || '') !== 'CARRIED_BALANCE');  // pre-tracking credit is not a sale
  const underpaidCash = r => !!r.deliveredAt && String(r.paymentResult || '') === 'UNDERPAID';  // amountUSD = cash collected, debtAmountUSD = the sale
  const totalReceiptsUSD = saleReceipts.reduce((sum, r) => sum + (underpaidCash(r) ? Math.max(r.amountUSD || 0, r.debtAmountUSD || 0) : (r.amountUSD || 0)), 0);
  const paidReceipts = saleReceipts.filter(r => getReceiptPaymentState(r) === 'paid');
  const pendingReceipts = revenueReceipts.filter(r => getReceiptPaymentState(r) === 'not_paid');
  const paidUSD = paidReceipts.reduce((sum, r) => sum + (r.amountUSD || 0), 0) + pendingReceipts.filter(underpaidCash).reduce((sum, r) => sum + (r.amountUSD || 0), 0);
  // Pending is what the customer still owes: money the company already absorbed is not pending.
  const pendingUSD = pendingReceipts.reduce((sum, r) => sum + _receiptCustomerOutstandingUSD(r), 0);

  // Available balance = what is still spendable across ALL paid receipts
  // INCLUDING transfer-ins: each receipt's remaining already subtracts its own
  // usage and outgoing transfers, and the transfer-in receipt carries the
  // moved money on the target side — summing remaining keeps transfers
  // availability-neutral (source −X, target +X).
  const allPaidInclTransfers = receipts.filter(r => getReceiptPaymentState(r) === 'paid');
  let totalUsedFromReceipts = 0;
  const _usageIndex = buildReceiptUsageAdIndex(state.ads);  // one ads pass instead of one per paid receipt
  const availableReceiptBalance = Math.max(allPaidInclTransfers.reduce((sum, r) => {
    const stats = getReceiptUsageStats(r, _usageIndex);
    totalUsedFromReceipts += (stats.usedUSD || 0);
    return sum + (stats.remainingUSD || 0);
  }, 0), 0);

  // Collection status (admin collected vs not collected) — real cash only:
  // the physical money of a transfer lives on the SOURCE receipt.
  // A partly collected receipt counts only its collected share.
  const share = new Map(revenueReceipts.map(r => [r, _receiptCollectedFraction(r)]));
  const collectedReceipts = revenueReceipts.filter(r => share.get(r) >= 1);
  const collectedUSD = revenueReceipts.reduce((sum, r) => sum + (r.amountUSD || 0) * share.get(r), 0);
  const notCollectedUSD = revenueReceipts.reduce((sum, r) => sum + (r.amountUSD || 0), 0) - collectedUSD;
  const collectionRate = revenueReceipts.length > 0 ? ((collectedReceipts.length / revenueReceipts.length) * 100).toFixed(1) : 0;

  // Deliveries live on receipts only (ads are pinned to 'Office'): renderDeliveriesView's filter, so the
  // screens agree. 'Delivered' is done; Canceled is neither active nor done.
  const deliveryStatuses = receipts
    .filter(r => {
      if (!r) return false;
      const ds = String(r.deliveryStatus || '').trim();
      if (ds && ds !== 'Office') return true;
      const sd = (r && typeof r.statusDetail === 'object' && r.statusDetail) ? r.statusDetail : {};
      const npc = String(sd.notPaidCollection || '').trim();
      return String(r.status || '').trim() === 'Not Paid' && npc === 'delivery';
    })
    .map(r => String(r.deliveryStatus || '').trim() || 'Needs Delivery');
  const activeDeliveries = deliveryStatuses.filter(s => s === 'Needs Delivery' || s === 'In Progress').length;
  const completedDeliveries = deliveryStatuses.filter(s => s === 'Delivered').length;
  const totalDeliveries = deliveryStatuses.length;

  const adsLast7 = ads.filter(a => new Date(a.createdAt || 0).getTime() >= last7).length;
  const receiptsLast7 = revenueReceipts.filter(r => new Date(r.createdAt || 0).getTime() >= last7).length;

  // Top customers by spend
  const spendByCustomer = {};
  ads.forEach(ad => {
    if (!ad.customerId) return;
    // Status-aware spend (matches the customer card's "Spent") so the same
    // customer isn't ranked by a different number here than on their card.
    spendByCustomer[ad.customerId] = (spendByCustomer[ad.customerId] || 0) + getAdSpendUSD(ad);
  });
  // One lookup per render, first row per id (like the .find scans it replaces): a scan per record slowed Home.
  const customersById = new Map();
  for (const c of state.customers || []) if (c && !customersById.has(c.id)) customersById.set(c.id, c);
  const customerName = id => customersById.get(id)?.name || (isAr ? 'غير معروف' : 'Unknown');
  const topCustomers = Object.entries(spendByCustomer)
    .map(([customerId, spend]) => ({
      customerId,
      name: customerName(customerId),
      spend
    }))
    .sort((a, b) => b.spend - a.spend)
    .slice(0, 5);

  // Top pages by ad count
  const adsByPage = {};
  ads.forEach(ad => {
    if (!ad.pageId) return;
    adsByPage[ad.pageId] = (adsByPage[ad.pageId] || 0) + 1;
  });
  const livePageById = new Map(), deletedPageById = new Map();
  for (const p of state.pages || []) {
    if (!p) continue;
    const byId = p._deleted ? deletedPageById : livePageById;
    if (!byId.has(String(p.id))) byId.set(String(p.id), p);
  }
  const topPages = Object.entries(adsByPage)
    .map(([pageId, count]) => {
      // Live pages only, a deleted page's row tagged: a NEW page may reuse the name under another id.
      const livePage = livePageById.get(String(pageId));
      const deletedPage = livePage ? null : deletedPageById.get(String(pageId));
      const deletedName = deletedPage?.name || '';
      return {
        pageId,
        isDeleted: !livePage,
        name: livePage?.name
          || (deletedName ? `${deletedName} ${isAr ? '(محذوفة)' : '(deleted)'}` : (isAr ? 'غير معروف' : 'Unknown')),
        count
      };
    })
    .sort((a, b) => b.count - a.count)
    .slice(0, 5);

  // Recent activity (ads + receipts)
  const recentItems = [  // each time read once; the stable sort keeps the old order
    ...ads.map(ad => ({ type: isAr ? 'إعلان' : 'Ad', name: customerName(ad.customerId), value: ad.amountUSD || 0, status: ad.status || 'Pending', at: ad.createdAt })),
    ...receipts.map(r => ({ type: isAr ? 'وصل' : 'Receipt', name: customerName(r.customerId), value: r.amountUSD || 0, status: r.status || 'Paid', at: r.createdAt }))
  ].map(item => ({ item, t: new Date(item.at || 0).getTime() })).sort((a, b) => b.t - a.t).slice(0, 6).map(entry => entry.item);

  // money: a $ row, written like every amount (fmtUsd, DESIGN.md 5.4); otherwise a plain count.
  const renderProgress = (label, value, target, color, money) => {
    const pct = target > 0 ? Math.min(100, (value / target) * 100) : 0;
    const show = money ? fmtUsd : n => n.toLocaleString('en-US');
    return `
      <div class="flex items-center justify-between text-xs font-medium mb-1">
        <span class="text-slate-500">${label}</span>
        <span class="text-slate-700 dark:text-slate-200">${show(value)} / ${show(target)}</span>
      </div>
      <div class="w-full h-2 bg-slate-100 dark:bg-slate-800 rounded-full overflow-hidden">
        <div class="h-2 ${color} rounded-full" style="width:${pct}%"></div>
      </div>
    `;
  };

  return `
    <div class="space-y-6 animate-fade-in-up">
      <h1 class="sr-only">${t('analytics')}</h1>
      ${typeof renderManagerHomeHero === 'function' ? renderManagerHomeHero(receipts, ads, canViewFinancials) : ''}
      <!-- One start: the block above opens the page; what follows is a section of it, not a second title. -->
      <div class="flex flex-col md:flex-row md:items-center md:justify-between gap-4">
        <div>
          <h2 class="text-xl font-bold text-slate-900 dark:text-white">${isAr ? 'التفاصيل' : 'Breakdowns'}</h2>
          <p class="text-sm text-slate-500">${isAr ? 'تتبّع متقدّم للإيرادات والوصولات والتوصيل والنشاط' : 'Advanced tracking across revenue, receipts, delivery, and activity'}</p>
        </div>
        <div class="flex flex-wrap items-center gap-2 sm:gap-3">
          <div class="px-3 py-2 rounded-xl bg-slate-100 dark:bg-slate-800 text-xs font-semibold text-slate-600 dark:text-slate-200">${isAr ? `آخر 7 أيام: ${adsLast7} إعلان • ${receiptsLast7} وصل` : `Last 7 days: ${adsLast7} ads • ${receiptsLast7} receipts`}</div>
          <div class="px-3 py-2 rounded-xl bg-emerald-50 dark:bg-emerald-900/30 text-xs font-semibold text-emerald-700 dark:text-emerald-300">${isAr ? 'المستخدمون' : 'Users'}: ${users.length}</div>
        </div>
      </div>

      <!-- KPI Grid — money figures require analytics.viewFinancials -->
      <div class="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-4 gap-4">
        ${!canViewFinancials ? `
        ${renderStatCard(isAr ? 'الإعلانات' : 'Ads', ads.length, 'megaphone', 'from-emerald-500 to-teal-600')}
        ${renderStatCard(isAr ? 'الوصولات' : 'Receipts', revenueReceipts.length, 'file-text', 'from-indigo-500 to-purple-600')}
        ${renderStatCard(isAr ? 'العملاء' : 'Customers', getVisibleRecords(state.customers).length, 'users', 'from-blue-500 to-cyan-600')}
        ${renderStatCard(isAr ? 'حالة التحصيل' : 'Collection Status', `${collectedReceipts.length}/${revenueReceipts.length}`, 'wallet', 'from-amber-500 to-orange-600')}
        ` : `
        <!-- Show paid ad revenue separately for clarity -->
        <button type="button" onclick="if (typeof openAnalyticsBreakdown === 'function') openAnalyticsBreakdown('ad-revenue')" class="glass-panel rounded-2xl p-5 relative overflow-hidden group hover:scale-[1.02] transition-transform text-left w-full">
          <div class="absolute inset-0 bg-gradient-to-br from-emerald-500 to-teal-600 opacity-10 group-hover:opacity-20 transition-opacity"></div>
          <div class="flex items-start justify-between relative">
            <div>
              <p class="text-sm font-medium text-slate-500 dark:text-slate-400 mb-1">${isAr ? 'إيراد الإعلانات (مدفوع)' : 'Ad Revenue (Paid)'}</p>
              <p class="text-2xl font-bold text-slate-800 dark:text-white">${fmtUsd(paidAdRevenue)}</p>
              <p class="text-xs text-slate-500 mt-1">${isAr ? 'قيد الانتظار' : 'Pending'}: ${fmtUsd(unpaidAdRevenue)}</p>
            </div>
            <div class="w-12 h-12 rounded-xl bg-gradient-to-br from-emerald-500 to-teal-600 flex items-center justify-center shadow-lg">
              <i data-lucide="dollar-sign" class="w-6 h-6 text-white"></i>
            </div>
          </div>
        </button>
        ${renderStatCard(isAr ? 'حجم الوصولات' : 'Receipts Volume', fmtUsd(totalReceiptsUSD), 'file-text', 'from-indigo-500 to-purple-600', "if (typeof openAnalyticsBreakdown === 'function') openAnalyticsBreakdown('receipts-volume')")}
        <!-- Show available balance (paid receipts - used) -->
        <div class="glass-panel rounded-2xl p-5 relative overflow-hidden group hover:scale-[1.02] transition-transform">
          <div class="absolute inset-0 bg-gradient-to-br from-blue-500 to-cyan-600 opacity-10 group-hover:opacity-20 transition-opacity"></div>
          <div class="flex items-start justify-between relative">
            <div>
              <p class="text-sm font-medium text-slate-500 dark:text-slate-400 mb-1">${isAr ? 'الرصيد المتاح' : 'Available Balance'}</p>
              <p class="text-2xl font-bold text-slate-800 dark:text-white">${fmtUsd(availableReceiptBalance)}</p>
              ${canViewSensitive ? `<p class="text-xs text-slate-500 mt-1">${isAr ? 'مستخدم' : 'Used'}: ${fmtUsd(totalUsedFromReceipts)} / ${isAr ? 'مدفوع' : 'Paid'}: ${fmtUsd(paidUSD)}</p>` : ''}
            </div>
            <div class="w-12 h-12 rounded-xl bg-gradient-to-br from-blue-500 to-cyan-600 flex items-center justify-center shadow-lg">
              <i data-lucide="piggy-bank" class="w-6 h-6 text-white"></i>
            </div>
          </div>
        </div>

        <!-- Collection Status Card -->
        <button type="button" class="glass-panel rounded-2xl p-5 relative overflow-hidden group hover:scale-[1.02] transition-transform cursor-pointer text-left w-full" onclick="if (typeof openAnalyticsBreakdown === 'function') openAnalyticsBreakdown('collection-status')">
          <div class="absolute inset-0 bg-gradient-to-br from-amber-500 to-orange-600 opacity-10 group-hover:opacity-20 transition-opacity"></div>
          <div class="flex items-start justify-between relative">
            <div>
              <p class="text-sm font-medium text-slate-500 dark:text-slate-400 mb-1">${isAr ? 'حالة التحصيل' : 'Collection Status'}</p>
              <div class="flex items-baseline space-x-2">
                <p class="text-2xl font-bold text-slate-800 dark:text-white">${collectedReceipts.length}/${revenueReceipts.length}</p>
                <span class="text-sm font-medium ${collectionRate >= 80 ? 'text-emerald-600' : collectionRate >= 50 ? 'text-amber-600' : 'text-rose-600'}">${collectionRate}%</span>
              </div>
              ${canViewSensitive ? `
              <div class="flex items-center space-x-3 mt-2 text-xs">
                <span class="text-emerald-600 font-medium">✓ ${fmtUsd(collectedUSD)}</span>
                <span class="text-amber-600 font-medium">○ ${fmtUsd(notCollectedUSD)}</span>
              </div>
              ` : ''}
            </div>
            <div class="w-12 h-12 rounded-xl bg-gradient-to-br from-amber-500 to-orange-600 flex items-center justify-center shadow-lg">
              <i data-lucide="wallet" class="w-6 h-6 text-white"></i>
            </div>
          </div>
          <!-- Progress bar -->
          <div class="mt-3 w-full h-1.5 bg-slate-200 dark:bg-slate-700 rounded-full overflow-hidden">
            <div class="h-full bg-gradient-to-r from-emerald-500 to-teal-500 rounded-full transition-all duration-500" style="width: ${collectionRate}%"></div>
          </div>
        </button>
        `}
      </div>

      ${profitability && typeof renderProfitabilityPanel === 'function' ? renderProfitabilityPanel(profitability, isAr) : ''}

      ${canViewLiquidity && liquidity ? (() => {
        const covered = liquidity.coveragePercent >= 100;
        const halfway = liquidity.coveragePercent >= 50;
        // Tailwind needs complete literal class names — never build them from
        // pieces or the styles silently vanish from the compiled CSS.
        const statusBadgeClass = covered
          ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-900/40'
          : halfway
            ? 'bg-amber-50 text-amber-700 dark:bg-amber-900/40'
            : 'bg-rose-50 text-rose-700 dark:bg-rose-900/40';
        const statusLabel = covered
          ? (isAr ? 'آمن — النقد الجديد يغطي أموال العملاء' : 'Safe — new cash covers customer money')
          : halfway
            ? (isAr ? 'تغطية جزئية — واصل التحصيل' : 'Partial cover — keep collecting')
            : (isAr ? 'خطر — النقد الجديد لا يغطي نصف المستحق' : 'Danger — new cash covers less than half');
        const startDisplay = liquidity.tracking ? fmtDay(liquidity.startDate) : '';
        // Local day, like the label (a stored local midnight is the day before in UTC).
        const startDay = liquidity.tracking ? (d => new Date(d - d.getTimezoneOffset() * 6e4).toISOString().slice(0, 10))(new Date(liquidity.startDate)) : '';
        const dateControl = isCurrentUserAdmin() ? `
            <div class="flex items-center gap-2 flex-wrap">
              <input type="date" id="liquidity-start-date" ${startDay ? `value="${startDay}"` : ''} aria-label="${isAr ? 'تاريخ البداية' : 'Start date'}" class="glass-input px-3 py-2 rounded-lg text-sm" />
              <button onclick="updateLiquidityTrackingStart(document.getElementById('liquidity-start-date').value)"
                class="px-4 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white text-sm font-semibold">
                ${liquidity.tracking ? (isAr ? 'تغيير تاريخ البداية' : 'Change start date') : (isAr ? 'ابدأ التتبّع' : 'Start tracking')}
              </button>
            </div>` : '';
        return `
      <!-- Liquidity Coverage -->
      <div class="glass-panel rounded-2xl p-5 space-y-4">
        <div class="flex items-center justify-between flex-wrap gap-2">
          <div>
            <h2 class="text-lg font-bold text-slate-800 dark:text-slate-100">${isAr ? 'تغطية السيولة' : 'Liquidity Coverage'}</h2>
            <p class="text-xs text-slate-500 mt-0.5">${
              liquidity.tracking
                ? (isAr ? `النقد الجديد منذ ${startDisplay} مقابل كل ما هو مستحق للعملاء` : `New cash since ${startDisplay} vs everything still owed to customers`)
                : (isAr ? 'تتبّع الأموال الجديدة مقابل المستحق لكل العملاء' : 'Track fresh money against what all customers are owed')
            }</p>
          </div>
          ${liquidity.tracking
            ? `<span class="text-xs px-3 py-1 rounded-full ${statusBadgeClass} font-semibold">${statusLabel}</span>`
            : `<span class="text-xs px-3 py-1 rounded-full bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300">${isAr ? 'لم يبدأ بعد' : 'Not started yet'}</span>`}
        </div>
        ${liquidity.tracking ? `
        <div class="grid grid-cols-2 xl:grid-cols-4 gap-3 text-sm">
          <div class="p-3 bg-slate-50 dark:bg-slate-800/50 rounded-lg">
            <p class="text-slate-500 text-xs">${isAr ? 'نقد جديد مُحصَّل' : 'New money collected'}</p>
            <p class="text-xl font-bold text-emerald-600 dark:text-emerald-400">${fmtUsd(liquidity.collectedUSD)}</p>
          </div>
          <div class="p-3 bg-slate-50 dark:bg-slate-800/50 rounded-lg">
            <p class="text-slate-500 text-xs">${isAr ? 'صُرف على إعلانات جديدة' : 'Spent on new ads'}</p>
            <p class="text-xl font-bold text-rose-600 dark:text-rose-400">${fmtUsd(liquidity.adSpendUSD)}</p>
          </div>
          <div class="p-3 bg-slate-50 dark:bg-slate-800/50 rounded-lg">
            <p class="text-slate-500 text-xs">${isAr ? 'صافي النقد الجديد' : 'Net new cash'}</p>
            <p class="text-xl font-bold ${liquidity.netUSD >= 0 ? 'text-slate-800 dark:text-white' : 'text-rose-600 dark:text-rose-400'}">${fmtUsd(liquidity.netUSD)}</p>
          </div>
          <div class="p-3 bg-slate-50 dark:bg-slate-800/50 rounded-lg">
            <p class="text-slate-500 text-xs">${isAr ? 'المستحق لكل العملاء' : 'Owed to all customers'}</p>
            <p class="text-xl font-bold text-indigo-600 dark:text-indigo-400">${fmtUsd(liquidity.liabilityUSD)}</p>
          </div>
        </div>
        <div>
          <div class="flex items-center justify-between text-xs text-slate-500 mb-1">
            <span>${isAr ? 'نسبة التغطية' : 'Coverage'}: ${liquidity.coveragePercent.toFixed(1)}%</span>
            ${liquidity.shortfallUSD > 0.005 ? `<span class="font-semibold text-rose-600">${isAr ? 'العجز المتبقي' : 'Still uncovered'}: ${fmtUsd(liquidity.shortfallUSD)}</span>` : `<span class="font-semibold text-emerald-600">${isAr ? 'مُغطّى بالكامل' : 'Fully covered'}</span>`}
          </div>
          <div class="w-full h-2 bg-slate-200 dark:bg-slate-700 rounded-full overflow-hidden">
            <div class="h-full rounded-full transition-all duration-500 ${covered ? 'bg-gradient-to-r from-emerald-500 to-teal-500' : (halfway ? 'bg-gradient-to-r from-amber-500 to-orange-500' : 'bg-gradient-to-r from-rose-500 to-red-600')}" style="width: ${Math.min(liquidity.coveragePercent, 100)}%"></div>
          </div>
        </div>
        ${dateControl}
        ` : `
        <p class="text-sm text-slate-600 dark:text-slate-300">${isAr
          ? 'اختر تاريخ البداية (اليوم مثلاً). من ذلك التاريخ سيحسب النظام كل نقد جديد يصلك وكل صرف جديد على الإعلانات، ويقارنه بما هو مستحق لكل العملاء.'
          : 'Pick a start date (for example today). From that date the system counts every new payment you receive and every new ad you fund, and compares the net against everything customers are still owed.'}</p>
        ${dateControl || `<p class="text-xs text-slate-500">${isAr ? 'يقوم المدير بتفعيل التتبّع' : 'An Admin starts the tracking'}</p>`}
        `}
      </div>
        `;
      })() : ''}

      <!-- Tracking Panels -->
      <div class="grid grid-cols-1 lg:grid-cols-3 gap-4">
        ${canViewFinancials ? `
        <div class="glass-panel rounded-2xl p-5 space-y-4">
          <div class="flex items-center justify-between">
            <h2 class="text-lg font-bold text-slate-800 dark:text-slate-100">${isAr ? 'الإيرادات والتحصيلات' : 'Revenue & Collections'}</h2>
            <span class="text-xs px-3 py-1 rounded-full bg-emerald-50 text-emerald-700 dark:bg-emerald-900/40">${isAr ? 'التدفّق النقدي' : 'Cashflow'}</span>
          </div>
          ${renderProgress(isAr ? 'المُحصَّل (وصولات)' : 'Collected (Receipts)', paidUSD, paidUSD + pendingUSD, 'bg-emerald-500', true)}
          ${renderProgress(isAr ? 'المعلّق (وصولات)' : 'Pending (Receipts)', pendingUSD, paidUSD + pendingUSD, 'bg-amber-500', true)}
          ${renderProgress(isAr ? 'إيراد الإعلانات (الكل)' : 'Ad Revenue (all time)', totalAdRevenue, totalAdRevenue, 'bg-indigo-500', true)}
        </div>
        ` : ''}

        <div class="glass-panel rounded-2xl p-5 space-y-4">
          <div class="flex items-center justify-between">
            <h2 class="text-lg font-bold text-slate-800 dark:text-slate-100">${isAr ? 'الوصولات والتحويلات' : 'Receipts & Transfers'}</h2>
            <span class="text-xs px-3 py-1 rounded-full bg-indigo-50 text-indigo-700 dark:bg-indigo-900/40">${isAr ? 'الاستخدام' : 'Usage'}</span>
          </div>
          <div class="grid grid-cols-2 gap-3 text-sm">
            <div class="p-3 bg-slate-50 dark:bg-slate-800/50 rounded-lg">
              <p class="text-slate-500 text-xs">${isAr ? 'الوصولات' : 'Receipts'}</p>
              <p class="text-xl font-bold text-slate-800 dark:text-white">${revenueReceipts.length}</p>
              <p class="text-[11px] text-slate-500">${isAr ? `${receiptsLast7} في آخر 7 أيام` : `${receiptsLast7} created in last 7 days`}</p>
            </div>
            <div class="p-3 bg-slate-50 dark:bg-slate-800/50 rounded-lg">
              <p class="text-slate-500 text-xs">${isAr ? 'التحويلات' : 'Transfers'}</p>
              <p class="text-xl font-bold text-slate-800 dark:text-white">${receipts.filter(r => r.transfers?.length).length}</p>
              <p class="text-[11px] text-slate-500">${isAr ? 'بحركات رصيد' : 'With balance moves'}</p>
            </div>
          </div>
          ${canViewFinancials ? renderProgress(isAr ? 'المتبقّي (مقابل الوصولات)' : 'Remaining (vs receipts)', Math.max(totalReceiptsUSD - paidUSD, 0), totalReceiptsUSD, 'bg-sky-500', true) : ''}
        </div>

        <div class="glass-panel rounded-2xl p-5 space-y-4">
          <div class="flex items-center justify-between">
            <h2 class="text-lg font-bold text-slate-800 dark:text-slate-100">${isAr ? 'متابعة التوصيل' : 'Delivery Tracking'}</h2>
            <span class="text-xs px-3 py-1 rounded-full bg-amber-50 text-amber-700 dark:bg-amber-900/40">${isAr ? 'السائقون' : 'Drivers'}</span>
          </div>
          <div class="home-mini-tiles grid grid-cols-3 gap-3 text-sm">
            <div class="p-3 bg-slate-50 dark:bg-slate-800/50 rounded-lg text-center">
              <p class="text-slate-500 text-xs">${isAr ? 'نشط' : 'Active'}</p>
              <p class="text-xl font-bold text-slate-800 dark:text-white">${activeDeliveries}</p>
            </div>
            <div class="p-3 bg-slate-50 dark:bg-slate-800/50 rounded-lg text-center">
              <p class="text-slate-500 text-xs">${isAr ? 'مكتمل' : 'Completed'}</p>
              <p class="text-xl font-bold text-slate-800 dark:text-white">${completedDeliveries}</p>
            </div>
            <div class="p-3 bg-slate-50 dark:bg-slate-800/50 rounded-lg text-center">
              <p class="text-slate-500 text-xs">${isAr ? 'الإجمالي' : 'Total'}</p>
              <p class="text-xl font-bold text-slate-800 dark:text-white">${totalDeliveries}</p>
            </div>
          </div>
          ${renderProgress(isAr ? 'اكتمال التوصيل' : 'Delivery completion', completedDeliveries, Math.max(totalDeliveries, 1), 'bg-emerald-500')}
        </div>
      </div>

      <!-- Lists -->
      <div class="grid grid-cols-1 lg:grid-cols-3 gap-4">
        ${canViewFinancials && canViewSensitive ? `
        <div class="glass-panel rounded-2xl p-5">
          <div class="flex items-center justify-between mb-3">
            <h3 class="font-bold text-slate-800 dark:text-white">${isAr ? 'أفضل العملاء (إنفاق)' : 'Top Customers (Spend)'}</h3>
            <i data-lucide="users" class="w-4 h-4 text-slate-400"></i>
          </div>
          ${topCustomers.length === 0 ? `<p class="text-sm text-slate-500">${isAr ? 'لا توجد بيانات' : 'No data'}</p>` : `
            <div class="space-y-2">
              ${topCustomers.map(c => `
                <div class="flex items-center justify-between p-2 rounded-lg bg-slate-50 dark:bg-slate-800/50">
                  <div>
                    <p class="font-medium">${Security.escapeHtml(c.name || '')}</p>
                    <p class="text-[11px] text-slate-500">${fmtUsd(c.spend)}</p>
                  </div>
                  <span class="text-xs px-2 py-1 rounded-full bg-indigo-50 text-indigo-700 dark:bg-indigo-900/40">${isAr ? 'الأعلى' : 'Top'}</span>
                </div>
              `).join('')}
            </div>
          `}
        </div>
        ` : ''}

        <div class="glass-panel rounded-2xl p-5">
          <div class="flex items-center justify-between mb-3">
            <h3 class="font-bold text-slate-800 dark:text-white">${isAr ? 'أفضل الصفحات (إعلانات)' : 'Top Pages (Ads)'}</h3>
            <i data-lucide="layout-dashboard" class="w-4 h-4 text-slate-400"></i>
          </div>
          ${topPages.length === 0 ? `<p class="text-sm text-slate-500">${isAr ? 'لا توجد بيانات' : 'No data'}</p>` : `
            <div class="space-y-2">
              ${topPages.map(p => `
                <div class="flex items-center justify-between p-2 rounded-lg bg-slate-50 dark:bg-slate-800/50">
                  <div>
                    <p class="font-medium">${Security.escapeHtml(p.name || '')}</p>
                    <p class="text-[11px] text-slate-500">${isAr ? `${p.count} إعلان` : `${p.count} ads`}</p>
                  </div>
                  <span class="text-xs px-2 py-1 rounded-full ${p.isDeleted ? 'bg-slate-100 text-slate-600 dark:bg-slate-800/60' : 'bg-sky-50 text-sky-700 dark:bg-sky-900/40'}">${p.isDeleted ? (isAr ? 'محذوفة' : 'Deleted') : (isAr ? 'نشطة' : 'Active')}</span>
                </div>
              `).join('')}
            </div>
          `}
        </div>

        <div class="glass-panel rounded-2xl p-5">
          <div class="flex items-center justify-between mb-3">
            <h3 class="font-bold text-slate-800 dark:text-white">${isAr ? 'النشاط الأخير' : 'Recent Activity'}</h3>
            <i data-lucide="activity" class="w-4 h-4 text-slate-400"></i>
          </div>
          ${recentItems.length === 0 ? `<p class="text-sm text-slate-500">${isAr ? 'لا يوجد نشاط بعد' : 'No activity yet'}</p>` : `
            <div class="space-y-2">
              ${recentItems.map(item => `
                <div class="flex items-center justify-between p-2 rounded-lg bg-slate-50 dark:bg-slate-800/50">
                  <div>
                    <p class="font-medium">${Security.escapeHtml(item.type || '')}: ${Security.escapeHtml(item.name || '')}</p>
                    <p class="text-[11px] text-slate-500">${canViewFinancials ? `${fmtUsd((Number(item.value) || 0))} • ` : ''}${Security.escapeHtml(trStatus(item.status || ''))}</p>
                  </div>
                  <span class="text-[10px] text-slate-400">${item.at ? fmtDay(item.at) : ''}</span>
                </div>
              `).join('')}
            </div>
          `}
        </div>
      </div>
    </div>
  `;
}

function renderStatCard(title, value, icon, gradient, onClick = '', isActive = false) {
  const clickable = !!onClick;
  const activeClass = isActive ? ' ring-2 ring-indigo-400/70' : '';
  const clickClass = clickable ? ' cursor-pointer' : '';
  const clickAttr = clickable
    ? ` role="button" tabindex="0" onclick="${onClick}" onkeydown="if(event.key==='Enter'||event.key===' '){event.preventDefault();${onClick}}"`
    : '';
  return `
    <div class="workspace-stat-card glass-panel rounded-xl md:rounded-2xl p-3 md:p-6 hover:scale-105 transition-transform${clickClass}${activeClass}"${clickAttr}>
      <div class="workspace-stat-layout flex items-start justify-between">
        <div class="min-w-0 flex-1">
          <p class="workspace-stat-label text-[11px] md:text-sm text-slate-500 font-medium uppercase">${title}</p>
          <p class="workspace-stat-value text-lg md:text-3xl font-bold mt-1 md:mt-2"><bdi>${value}</bdi></p>
        </div>
        <div class="w-8 h-8 md:w-12 md:h-12 bg-gradient-to-br ${gradient} rounded-lg md:rounded-xl flex items-center justify-center text-white shadow-lg flex-shrink-0 ml-2">
          <i data-lucide="${icon}" class="w-4 h-4 md:w-6 md:h-6"></i>
        </div>
      </div>
    </div>
  `;
}

let _customerSearchTimer = null;
function onCustomerSearchInput(value) {
  const v = String(value || '');
  const clean = Security.sanitizeInput(v, { maxLength: 200 });
  // #region agent log
  // Hypothesis H2: Search strings can contain quotes; combined with innerHTML templates this can break rendering.
  if (ALBAYAN_DEBUG_MODE && typeof window.__albayanDebugEmit === 'function') {
  try {
    const dbg = (window.__albayanDebugAudit = window.__albayanDebugAudit || {});
    const hasQuote = v.includes('"');
    const hasApos = v.includes("'");
    const hasAngle = v.includes('<') || v.includes('>');
    if (!dbg.customerSearchLogged && (hasQuote || hasApos || hasAngle)) {
      dbg.customerSearchLogged = true;
        window.__albayanDebugEmit('H2', 'script.js:onCustomerSearchInput', 'customerSearch contains special chars', {len:v.length,hasQuote,hasApos,hasAngle});
    }
  } catch (_) {}
  }
  // #endregion
  state.customerSearch = clean;
  if (_customerSearchTimer) clearTimeout(_customerSearchTimer);
  // Small debounce to keep typing smooth (customer cards can be heavy to compute).
  _customerSearchTimer = setTimeout(() => {
    _customerSearchTimer = null;
    updateCustomersViewFiltered();
  }, 60);
}

// While a search box is typed in, the screen is drawn off-screen and only the named parts are swapped
// in (the list first, then its count, its quick-filter counts...), so the box keeps its caret and the
// phone keyboard stays open. If the list is not on screen (mid-navigation), the whole screen is drawn.
function swapViewParts(view, draw, ids) {
  if (state.currentView !== view) return;
  if (!document.getElementById(ids[0])) {
    render();
  } else {
    const tpl = document.createElement('template');
    tpl.innerHTML = draw();
    ids.forEach(id => {
      const now = document.getElementById(id), next = tpl.content.querySelector('#' + id);
      if (now && next) now.innerHTML = next.innerHTML;
    });
    // A box left in place (the search box that was typed in) gets the text this draw would emit as its
    // default, or render() would put the typed text back after a Clear emits '' again. The state holds the
    // text trimmed and cleaned ("ali " is kept as "ali"), so the box may stay "dirty" against that default:
    // a live-sync redraw (same default) still keeps what was typed, and a Clear (another default) wins.
    tpl.content.querySelectorAll('input[id], textarea[id]').forEach(next => {
      const now = document.getElementById(next.id);
      if (!now || now.type === 'file' || now.type === 'checkbox' || now.type === 'radio') return;
      if (now.value === now.defaultValue || next.defaultValue === now.defaultValue) return;
      if (now === document.activeElement || now.value.trim() === next.defaultValue.trim()) now.defaultValue = next.defaultValue;
    });
    _lastViewHTML = null; // scoped swap left the DOM unknown to render()
  }
  if (window.lucide) lucide.createIcons();
}

function updateCustomersViewFiltered() {
  swapViewParts('customers', renderCustomersView, ['customers-grid', 'customers-count', 'customer-quick-filters']);
}

function renderCustomersGrid(customers, statsIndex, duplicateCustomerIds, totalCount) {
  const isAr = state.language === 'ar';
  if (!Array.isArray(customers) || customers.length === 0) {
    return `<div class="col-span-full glass-panel rounded-2xl p-12 text-center"><i data-lucide="users" class="w-16 h-16 mx-auto text-slate-300 mb-4"></i><p class="text-slate-500">${isAr ? 'لا يوجد عملاء' : 'No customers found'}</p></div>`;
  }

  // Count the whole filtered list, not the loaded page, so Load more never renumbers a card (as receipts do).
  const totalCustomers = Number.isFinite(totalCount) ? totalCount : customers.length;
  // renderCustomersView already builds these O(all records) indexes for its
  // header stats; accept them as params so each search keystroke computes
  // them once instead of twice (noticeably slow on phones).
  statsIndex = statsIndex || buildCustomerStatsIndex();
  // customers.viewContacts / customers.viewBalance are real permissions — a
  // user without them must not see phone numbers or money figures.
  const canSeeContacts = can('customers', 'viewContacts');
  const canSeeBalance = can('customers', 'viewBalance');
  const canSeePages = can('pages', 'view');
  const canSeeReceipts = canOpenWorkspaceView('receipts');
  const linkedReceiptCountByCustomer = new Map();
  if (canSeeReceipts) {
    getReceiptsVisibleToCurrentUser().forEach(receipt => {
      const customerId = getReceiptCustomerReferenceId(receipt);
      if (customerId) linkedReceiptCountByCustomer.set(customerId, (linkedReceiptCountByCustomer.get(customerId) || 0) + 1);
    });
  }
  duplicateCustomerIds = duplicateCustomerIds || (isCurrentUserAdmin()
    ? new Set(findDuplicateCustomerGroups(state.customers).flatMap(group => group.customers.map(customer => String(customer.id))))
    : new Set());
  const HIDDEN = isAr ? 'محجوب' : 'Hidden';
  return customers.map((c, idx) => {
          const stats = getCustomerStats(c.id, statsIndex);
          const lastAdText = stats.lastAdDate
            ? fmtDay(stats.lastAdDate)
            : (isAr ? 'أبداً' : 'Never');

    const phones = getCustomerPhoneEntries(c).map(entry => entry.value);
    // A legacy customer can hold one link as a plain string (Edit Customer reads it the same way).
    const profileLinks = Array.isArray(c.profileLinks) ? c.profileLinks : (c.profileLinks ? [String(c.profileLinks)] : []);
          // Edit/Delete only when the handler allows it (canActOnRecord edit / customers.delete): no dead buttons.
          const canEditThisCustomer = canActOnRecord('customers', 'edit', c.createdBy);
          const canDeleteThisCustomer = can('customers', 'delete');
          // Display number: total - index (so first item = highest number, matching newest-first sort)
          const displayNum = totalCustomers - idx;
          const pagesLabel = isAr
            ? `${stats.linkedPagesCount} ${stats.linkedPagesCount === 1 ? 'صفحة' : 'صفحات'}`
            : `${stats.linkedPagesCount} ${stats.linkedPagesCount === 1 ? 'page' : 'pages'}`;
          const canSeeThisCustomerPages = canSeePages
            && canActOnRecord('customers', 'view', c.createdBy || c.creatorId);
          const linkedPagesButton = canSeeThisCustomerPages && stats.linkedPagesCount > 0
            ? `<button type="button" data-action="view-customer-pages" data-customer-id="${Security.escapeHtml(String(c.id || ''))}" onclick="openCustomerPages(this.dataset.customerId, this)" aria-haspopup="dialog" aria-label="${Security.escapeHtml(isAr ? `عرض ${pagesLabel} المرتبطة بالعميل ${c.name || ''}` : `View ${pagesLabel} linked to ${c.name || 'this customer'}`)}" class="customer-pages-button min-h-11 px-3 py-2 bg-blue-100 dark:bg-blue-900/30 text-blue-700 dark:text-blue-300 rounded-full text-xs font-bold inline-flex items-center gap-1.5 hover:bg-blue-200 dark:hover:bg-blue-900/50 focus:outline-none focus:ring-2 focus:ring-blue-500">
                <i data-lucide="files" class="w-4 h-4"></i><span>${pagesLabel}</span>
              </button>`
            : '';
          const linkedReceiptCount = linkedReceiptCountByCustomer.get(String(c.id || '')) || 0;
          // Admin-only: this customer's unpaid in-shop debt receipts that
          // company funds can cover (user request: start coverage from the
          // CUSTOMER card, not only from each receipt card). Reuses the
          // statsIndex receipts bucket so the card render stays one-pass.
          const coverableDebtReceipts = isCurrentUserAdmin()
            ? (statsIndex
                ? (statsIndex.receiptsByCustomer.get(String(c.id || '')) || []).filter(r => _isReceiptEligibleForCompanyCoverage(r))
                : getCustomerCompanyCoverableReceipts(c.id))
            : [];
          // Receipt outstanding (in-shop AND delivery) plus receipt-less
          // ad-spend debt: the one number the company-funds button offers.
          const coverableAdDebtUSD = isCurrentUserAdmin()
            ? getCustomerCoverableAdDebt(c.id, statsIndex).totalUSD
            : 0;
          const coverableDebtUSD = Math.round((coverableDebtReceipts.reduce(
            (sum, r) => sum + _getCompanyCoverableOutstandingUSD(r), 0
          ) + coverableAdDebtUSD) * 100) / 100;
          const receiptsLabel = isAr ? `الوصولات ${linkedReceiptCount}` : `Receipts ${linkedReceiptCount}`;
          const linkedReceiptsButton = canSeeReceipts
            ? `<button type="button" data-action="view-customer-receipts" data-customer-id="${Security.escapeHtml(String(c.id || ''))}" onclick="openCustomerReceipts(this.dataset.customerId)" aria-label="${Security.escapeHtml(`${receiptsLabel}: ${c.name || ''}`)}" class="customer-receipts-button min-h-11 px-3 py-2 bg-violet-100 dark:bg-violet-900/30 text-violet-700 dark:text-violet-300 rounded-full text-xs font-bold inline-flex items-center gap-1.5 hover:bg-violet-200 dark:hover:bg-violet-900/50 focus:outline-none focus:ring-2 focus:ring-violet-500">
                <i data-lucide="receipt" class="w-4 h-4"></i><span>${receiptsLabel}</span>
              </button>`
            : '';
          
          const __customerCard = `
            <div class="glass-panel rounded-xl p-5 hover:scale-[1.02] transition-transform" data-customer-id="${c.id}">
              <div class="flex justify-between items-start mb-4">
                <div class="flex-1">
                  <div class="flex items-center gap-2">
                    <span class="px-2 py-0.5 rounded-md bg-blue-100 dark:bg-blue-900/50 text-blue-600 dark:text-blue-400 text-xs font-bold" dir="ltr">#${displayNum}</span>
                  <h3 class="font-bold text-lg text-slate-800 dark:text-white">${Security.escapeHtml(c.name || '')}</h3>
                  </div>
                  <div class="flex min-w-0 flex-wrap items-center gap-2 mt-1">
                    <span class="text-xs px-2 py-1 bg-indigo-100 dark:bg-indigo-900/30 text-indigo-700 dark:text-indigo-300 rounded-full">${Security.escapeHtml(platformLabel(c.platform))}</span>
                    ${linkedReceiptsButton}
                    ${linkedPagesButton}
                    ${duplicateCustomerIds.has(String(c.id)) ? `<button type="button" onclick="showCustomerDuplicateMerge('${Security.escapeHtml(String(c.id || ''))}')" class="min-h-11 px-3 py-2 rounded-full bg-amber-100 dark:bg-amber-900/30 text-amber-700 dark:text-amber-300 text-xs font-bold inline-flex items-center gap-1.5 hover:bg-amber-200 dark:hover:bg-amber-900/50" aria-haspopup="dialog" title="${isAr ? 'دمج سجل العميل المكرر بأمان' : 'Safely merge this duplicate customer'}"><i data-lucide="copy" class="w-4 h-4"></i><span>${isAr ? 'مكرر' : 'Duplicate'}</span></button>` : ''}
                  </div>
                </div>
                ${(canEditThisCustomer || canDeleteThisCustomer) ? `<div class="flex space-x-1">
                  ${canEditThisCustomer ? `<button onclick="editCustomer('${c.id}')" class="text-blue-600 hover:text-blue-700 p-1" title="${t('edit')}">
                    <i data-lucide="edit" class="w-4 h-4"></i>
                  </button>` : ''}
                  ${canDeleteThisCustomer ? `<button onclick="deleteCustomer('${c.id}')" class="text-rose-600 hover:text-rose-700 p-1" title="${t('delete')}">
                    <i data-lucide="trash-2" class="w-4 h-4"></i>
                  </button>` : ''}
                </div>` : ''}
              </div>

              <div class="space-y-2 text-sm border-t border-slate-200 dark:border-slate-700 pt-3">
                <div class="flex items-start space-x-2">
                  <i data-lucide="phone" class="w-4 h-4 text-slate-400 mt-0.5"></i>
                  <div class="flex-1">
              ${!canSeeContacts
                ? `<span class="text-slate-400">••• ${HIDDEN}</span>`
                : (phones.length > 0 ? phones.map(phone => `<div class="text-slate-700 dark:text-slate-300">${phoneLtrHtml(phone || '')}</div>`).join('') : `<span class="text-slate-400">${isAr ? 'لا يوجد هاتف' : 'No phone'}</span>`)}
                  </div>
                </div>

          ${canSeeContacts && profileLinks.length > 0 ? `
                  <div class="flex items-start space-x-2">
                    <i data-lucide="link" class="w-4 h-4 text-slate-400 mt-0.5"></i>
                    <div class="flex-1">
                ${profileLinks.map(link => `<a href="${Security.escapeHtml(Security.safeUrl(link))}" target="_blank" rel="noopener noreferrer" class="text-indigo-600 hover:text-indigo-700 text-xs block truncate">${Security.escapeHtml(link || '')}</a>`).join('')}
                    </div>
                  </div>
                ` : ''}

                <!-- Last Ad -->
                <div class="flex items-center space-x-2 text-xs">
                  <i data-lucide="clock" class="w-3 h-3 text-slate-400"></i>
                  <span class="text-slate-600 dark:text-slate-400">${isAr ? 'آخر إعلان' : 'Last ad'}: ${lastAdText}</span>
                </div>

                <!-- Financial Summary (customers.viewBalance) -->
                ${!canSeeBalance ? `
                <div class="mt-3 pt-3 border-t border-slate-200 dark:border-slate-700 text-center text-xs text-slate-400">
                  <i data-lucide="lock" class="w-3 h-3 inline mr-1"></i>${isAr ? 'الأرصدة محجوبة' : 'Balances hidden'}
                </div>
                ` : `
                <div class="mt-3 pt-3 border-t border-slate-200 dark:border-slate-700">
                  <!-- LYD Section - TOTAL PAID -->
                  <div class="mb-2">
                    <div class="text-[10px] font-bold text-slate-500 uppercase mb-1">${isAr ? 'إجمالي المدفوع (د.ل)' : 'Total Paid (LYD)'}</div>
                    <div class="grid grid-cols-3 gap-1 text-xs">
                      <!-- Exact to the cent (user request): rounding to whole
                           LYD hid real debt — 5019.10 + 1392.00 showed as a
                           6411 balance while 6411.10 was actually owed. -->
                      <div class="text-center p-1.5 bg-slate-50 dark:bg-slate-800/50 rounded-lg">
                        <div class="text-[10px] text-slate-400">${isAr ? 'المصروف' : 'Spent'}</div>
                        <div class="customer-money-cell font-bold text-slate-700 dark:text-slate-300">${fmt2(Math.round(stats.totalSpentLYD * 100) / 100)}</div>
                      </div>
                      <div class="text-center p-1.5 bg-emerald-50 dark:bg-emerald-900/20 rounded-lg">
                        <div class="text-[10px] text-emerald-600">${isAr ? 'المدفوع' : 'Paid'}</div>
                        <div class="customer-money-cell font-bold text-emerald-600">${fmt2(Math.round(stats.totalPaidLYD * 100) / 100)}</div>
                      </div>
                      <div class="text-center p-1.5 ${stats.balanceLYD >= 0 ? 'bg-blue-50 dark:bg-blue-900/20' : 'bg-rose-50 dark:bg-rose-900/20'} rounded-lg">
                        <div class="text-[10px] ${stats.balanceLYD >= 0 ? 'text-blue-600' : 'text-rose-600'}">${isAr ? 'الرصيد' : 'Balance'}</div>
                        <div class="customer-money-cell font-bold ${stats.balanceLYD >= 0 ? 'text-blue-600' : 'text-rose-600'}">${moneyPiece((stats.balanceLYD >= 0 ? '+' : '') + fmt2(stats.balanceLYD))}</div>
                      </div>
                    </div>
                  </div>
                  <!-- USD Section - TOTAL ADS CREDIT -->
                  <div>
                    <div class="text-[10px] font-bold text-slate-500 uppercase mb-1">${isAr ? 'رصيد الإعلانات ($)' : 'Ads Credit (USD)'}</div>
                    <div class="grid grid-cols-3 gap-1 text-xs">
                      <div class="text-center p-1.5 bg-slate-50 dark:bg-slate-800/50 rounded-lg">
                        <div class="text-[10px] text-slate-400">${isAr ? 'المصروف' : 'Spent'}</div>
                        <div class="customer-money-cell font-bold text-slate-700 dark:text-slate-300">${fmtUsd(stats.totalSpentUSD)}</div>
                      </div>
                      <div class="text-center p-1.5 bg-emerald-50 dark:bg-emerald-900/20 rounded-lg">
                        <div class="text-[10px] text-emerald-600">${isAr ? 'المدفوع' : 'Paid'}</div>
                        <div class="customer-money-cell font-bold text-emerald-600">${fmtUsd(stats.totalPaidUSD)}</div>
                      </div>
                      <div class="text-center p-1.5 ${stats.balanceUSD >= 0 ? 'bg-blue-50 dark:bg-blue-900/20' : 'bg-rose-50 dark:bg-rose-900/20'} rounded-lg">
                        <div class="text-[10px] ${stats.balanceUSD >= 0 ? 'text-blue-600' : 'text-rose-600'}">${isAr ? 'الرصيد' : 'Balance'}</div>
                        <div class="customer-money-cell font-bold ${stats.balanceUSD >= 0 ? 'text-blue-600' : 'text-rose-600'}">${fmtUsd(stats.balanceUSD, '+')}</div>
                      </div>
                    </div>
                  </div>
                  ${(stats.receiptDebtUSD > 0.005 || stats.receiptDebtLYD > 0.005) ? `
                  <!-- Uncommitted Not Paid receipt debt (already inside Balance; Spent stays ads-only) -->
                  <div class="mt-2 flex items-center justify-between gap-2 text-[11px] font-bold text-rose-600 dark:text-rose-400">
                    <span class="inline-flex items-center gap-1"><i data-lucide="receipt" class="w-3 h-3"></i>${isAr ? 'دين وصولات غير مدفوعة' : 'Unpaid receipt debt'}</span>
                    <span dir="ltr">${fmtLyd(stats.receiptDebtLYD)} · ${fmtUsd(stats.receiptDebtUSD)}</span>
                  </div>
                  ` : ''}
                  ${(stats.companyFundedUSD > 0.005) ? `
                  <!-- Debt already absorbed by company funds (credited inside Balance; not customer money, not revenue) -->
                  <div class="mt-2 flex items-center justify-between gap-2 text-[11px] font-bold text-violet-700 dark:text-violet-300">
                    <span class="inline-flex items-center gap-1"><i data-lucide="landmark" class="w-3 h-3"></i>${isAr ? 'غطته الشركة' : 'Company covered'}</span>
                    <span dir="ltr">${fmtUsd(stats.companyFundedUSD)}</span>
                  </div>
                  ` : ''}
                  ${(coverableDebtReceipts.length || coverableAdDebtUSD > 0.005) ? `
                  <!-- Admin-only: cover this customer's receipt or ad debt from company funds -->
                  <button type="button" data-customer-id="${Security.escapeHtml(String(c.id || ''))}"
                    onclick="openCustomerCompanyDebtCoverage(this.dataset.customerId, this)"
                    aria-haspopup="dialog"
                    aria-label="${Security.escapeHtml(isAr ? `سداد دين العميل ${c.name || ''} من أموال الشركة` : `Pay ${c.name || 'this customer'}'s debt from company funds`)}"
                    class="mt-3 inline-flex min-h-11 w-full items-center justify-center gap-2 rounded-xl bg-violet-600 px-4 py-2 text-xs font-bold text-white transition-colors hover:bg-violet-700 focus:outline-none focus:ring-2 focus:ring-violet-500 focus:ring-offset-2">
                    <i data-lucide="landmark" class="w-4 h-4"></i>
                    <span>${isAr ? 'سداد الدين من أموال الشركة' : 'Pay debt from company funds'}</span>
                    <span dir="ltr">(${fmtUsd(coverableDebtUSD)})</span>
                  </button>
                  ` : ''}
                </div>
                `}
              </div>
            </div>
          `;
          return shellCustomerRow(c, stats, __customerCard, { canSeeContacts, canSeeBalance, phones, displayNum, linkedReceiptsButton, linkedPagesButton, canEditThisCustomer, coverableDebtUSD });
  }).join('');
}

// "Load more" for the customers grid (like receipts): all cards at once froze the view past a few
// hundred customers. The limit resets when search/sort/financial filter change (fingerprint).
const CUSTOMERS_PAGE_SIZE = 50;
let _customersShowLimit = CUSTOMERS_PAGE_SIZE;
let _customersFilterFingerprint = '';

function loadMoreCustomers() {
  _customersShowLimit += CUSTOMERS_PAGE_SIZE;
  updateCustomersViewFiltered();
}

// Paged like the customers grid: drawing every card at once is what a phone chokes on; a new search starts at the top.
const PAGES_PAGE_SIZE = 50;
let _pagesShowLimit = PAGES_PAGE_SIZE;
let _pagesFilterFingerprint = '';

function loadMorePages() {
  _pagesShowLimit += PAGES_PAGE_SIZE;
  render();
}

function applyCustomerQuickFilter(mode) {
  state.customerFinancialFilter = mode === 'debt' ? 'hasDebt' : (mode === 'credit' ? 'hasCredit' : 'all');
  render();
}

function renderCustomersView() {
  const isAr = state.language === 'ar';
  const canSeeCustomerContacts = can('customers', 'viewContacts');
  const canSeeCustomerBalances = can('customers', 'viewBalance');
  const financialCustomerSorts = new Set(['highestPaid', 'lowestPaid', 'mostSpend', 'leastSpend', 'biggestCredit', 'highestDebt']);
  // A saved filter preference must never become a side channel after an
  // administrator removes balance access.
  if (!canSeeCustomerBalances) {
    state.customerFinancialFilter = 'all';
    if (financialCustomerSorts.has(String(state.customerSort || ''))) state.customerSort = 'newest';
  }
  // ONE statsIndex per render pass (a full ads/receipts/pages pass): the filter, header stats and every card reuse it.
  const statsIndex = buildCustomerStatsIndex();
  const customerTabCounts = [0, 0, 0];
  const allFilteredCustomers = getFilteredCustomers(statsIndex, customerTabCounts);
  const allCustomers = getCustomersVisibleToCurrentUser();
  const duplicateCustomerGroups = isCurrentUserAdmin() ? findDuplicateCustomerGroups(state.customers) : [];
  const duplicateCustomerCount = duplicateCustomerGroups.reduce((sum, group) => sum + group.customers.length, 0);
  const customerAdvancedFilterCount = [
    canSeeCustomerBalances && state.customerFinancialFilter !== 'all',
    state.customerSort !== 'newest'
  ].filter(Boolean).length;
  const customerAdvancedFiltersOpen = isWorkspaceFilterPanelExpanded('customers');

  // Reset pagination whenever the filter/sort/search combination changes.
  const filterFingerprint = JSON.stringify([
    state.customerSearch, state.customerSort, state.customerFinancialFilter
  ]);
  if (filterFingerprint !== _customersFilterFingerprint) {
    _customersFilterFingerprint = filterFingerprint;
    _customersShowLimit = CUSTOMERS_PAGE_SIZE;
  }
  const visibleCustomers = allFilteredCustomers.slice(0, _customersShowLimit);
  const remainingCustomers = allFilteredCustomers.length - visibleCustomers.length;

  // Calculate overall stats (reusing the pass-wide statsIndex built above)
  let totalRevenue = 0;
  let totalDebts = 0;

  allCustomers.forEach(c => {
    const stats = getCustomerStats(c.id, statsIndex);
    totalRevenue += stats.totalPaid;
    const view = customerBalanceView(stats);  // debtors as Collect sees them
    if (view.sign < 0) totalDebts += view.lyd;
  });
  // MONEY-MATH: getCustomerStats already subtracts each source customer's
  // transferred-OUT money from its totalPaid, and the recipient's TRANSFER_IN
  // receipt adds the same amount back — so summed business-wide the transfers
  // cancel out and this total already equals the real cash received. (An
  // earlier extra subtraction of transfer-ins here double-counted every
  // transfer and understated revenue.)

  return `
    <div class="space-y-6 animate-fade-in-up">
      <div class="page-header flex flex-col items-stretch gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 class="text-3xl font-bold text-slate-800 dark:text-white">${t('customers')}</h1>
          <p id="customers-count" class="text-sm text-slate-500 mt-1">${isAr ? `${allFilteredCustomers.length} من ${allCustomers.length} عميل` : `${allFilteredCustomers.length} of ${allCustomers.length} customers`}</p>
        </div>
        <div class="flex flex-col sm:flex-row gap-2 w-full sm:w-auto">
          ${isCurrentUserAdmin() ? `
          <button type="button" onclick="showCustomerDuplicateMerge()" class="w-full sm:w-auto min-h-11 border ${duplicateCustomerCount > 0 ? 'border-amber-300 bg-amber-50 text-amber-700 dark:border-amber-700 dark:bg-amber-900/20 dark:text-amber-300' : 'border-slate-200 bg-white/60 text-slate-600 dark:border-slate-700 dark:bg-slate-900/30 dark:text-slate-300'} px-4 py-2 rounded-xl font-bold flex items-center justify-center gap-2" aria-haspopup="dialog">
            <i data-lucide="scan-search" class="w-4 h-4"></i>
            <span>${isAr ? 'البحث عن التكرار' : 'Find duplicates'}</span>
            ${duplicateCustomerCount > 0 ? `<span class="min-w-6 h-6 px-1.5 rounded-full bg-amber-600 text-white text-xs inline-flex items-center justify-center">${duplicateCustomerCount}</span>` : ''}
          </button>` : ''}
          ${can('customers', 'add') ? `
          <button onclick="showCustomerModal()" class="btn-shine w-full sm:w-auto min-h-11 bg-indigo-600 text-white px-4 py-2 rounded-xl font-bold flex items-center justify-center space-x-2">
            <i data-lucide="user-plus" class="w-4 h-4"></i>
            <span>${t('addCustomer')}</span>
          </button>
          ` : ''}
        </div>
      </div>

      <!-- Stats Cards (money figures require customers.viewBalance) -->
      <div class="grid ${canSeeCustomerBalances ? 'grid-cols-2 sm:grid-cols-3 gap-2 md:gap-6' : 'grid-cols-1 gap-6'}">
        ${renderStatCard(isAr ? 'إجمالي العملاء' : 'Total Customers', allCustomers.length, 'users', 'from-indigo-500 to-purple-600')}
        ${canSeeCustomerBalances ? `
        ${renderStatCard(isAr ? 'الديون المستحقة' : 'Outstanding Debts', fmtLyd(totalDebts), 'alert-circle', 'from-rose-500 to-pink-600')}
        <div class="col-span-2 sm:col-span-1">${renderStatCard(isAr ? 'إجمالي الإيرادات (الوصولات)' : 'Lifetime Revenue (Receipts)', fmtLyd(totalRevenue), 'dollar-sign', 'from-emerald-500 to-teal-600')}</div>
        ` : ''}
      </div>

      <!-- Search and Filters -->
      <div class="smart-filter-panel glass-panel rounded-2xl p-4">
        <div class="smart-filter-primary">
          <div class="smart-search-field">
            <label for="customer-search" class="sr-only">${isAr ? 'بحث في العملاء' : 'Search customers'}</label>
            <i data-lucide="search" class="h-5 w-5"></i>
            <input type="search" id="customer-search" placeholder="${isAr ? (canSeeCustomerContacts ? 'ابحث بالاسم أو الهاتف...' : 'ابحث بالاسم أو المنصة...') : (canSeeCustomerContacts ? 'Search by name or phone...' : 'Search by name or platform...')}" value="${Security.escapeHtml(state.customerSearch || '')}" oninput="onCustomerSearchInput(this.value)" autocomplete="off" />
          </div>
          ${canSeeCustomerBalances ? renderQuickTabs('customer-quick-filters', isAr ? 'فلاتر مالية سريعة' : 'Quick financial filters', state.customerFinancialFilter, [
            ['all', "applyCustomerQuickFilter('all')", isAr ? 'الكل' : 'All', customerTabCounts[0]],
            ['hasDebt', "applyCustomerQuickFilter('debt')", isAr ? 'عليه دين' : 'Has debt', customerTabCounts[1], 'danger'],
            ['hasCredit', "applyCustomerQuickFilter('credit')", isAr ? 'له رصيد' : 'Has credit', customerTabCounts[2], 'success']
          ]) : ''}
          ${renderWorkspaceFilterToggle('customers', customerAdvancedFilterCount)}
        </div>

        <div id="customers-advanced-filters" class="workspace-advanced-panel ${customerAdvancedFiltersOpen ? '' : 'hidden'}" aria-hidden="${customerAdvancedFiltersOpen ? 'false' : 'true'}">
          <div class="customer-filter-controls workspace-filter-grid">
            <!-- Sort Dropdown -->
            <div class="relative min-w-0">
              <select id="customer-sort" aria-label="${isAr ? 'الترتيب' : 'Sort'}" onchange="state.customerSort = this.value; render();" class="w-full min-w-0 glass-input px-4 py-2 pr-10 rounded-lg appearance-none cursor-pointer">
                <option value="newest" ${state.customerSort === 'newest' ? 'selected' : ''}>${isAr ? 'الأحدث أولاً' : 'Newest First'}</option>
                <option value="oldest" ${state.customerSort === 'oldest' ? 'selected' : ''}>${isAr ? 'الأقدم أولاً' : 'Oldest First'}</option>
                <option value="lastActive" ${state.customerSort === 'lastActive' ? 'selected' : ''}>${isAr ? 'آخر نشاط (حديثاً)' : 'Last Active (Recently)'}</option>
                ${canSeeCustomerBalances ? `
                <option value="highestPaid" ${state.customerSort === 'highestPaid' ? 'selected' : ''}>${isAr ? 'الأعلى دفعاً (إيراد)' : 'Highest Paid (Revenue)'}</option>
                <option value="lowestPaid" ${state.customerSort === 'lowestPaid' ? 'selected' : ''}>${isAr ? 'الأقل دفعاً' : 'Lowest Paid'}</option>
                <option value="mostSpend" ${state.customerSort === 'mostSpend' ? 'selected' : ''}>${isAr ? 'الأكثر إنفاقاً (إعلانات)' : 'Most Spend (Ads)'}</option>
                <option value="leastSpend" ${state.customerSort === 'leastSpend' ? 'selected' : ''}>${isAr ? 'الأقل إنفاقاً' : 'Least Spend'}</option>
                <option value="biggestCredit" ${state.customerSort === 'biggestCredit' ? 'selected' : ''}>${isAr ? 'أكبر رصيد دائن' : 'Biggest Credit Balance'}</option>
                <option value="highestDebt" ${state.customerSort === 'highestDebt' ? 'selected' : ''}>${isAr ? 'أعلى دين' : 'Highest Debt'}</option>
                ` : ''}
              </select>
              <i data-lucide="arrow-up-down" class="w-4 h-4 absolute right-3 top-1/2 -translate-y-1/2 pointer-events-none text-slate-400"></i>
            </div>
            
            <!-- Financial Filter -->
            ${canSeeCustomerBalances ? `<div class="relative min-w-0">
              <select id="customer-financial-filter" data-quick aria-label="${isAr ? 'الحالة المالية' : 'Financial status'}" onchange="state.customerFinancialFilter = this.value; render();" class="w-full min-w-0 glass-input px-4 py-2 pr-10 rounded-lg appearance-none cursor-pointer">
                <option value="all" ${state.customerFinancialFilter === 'all' ? 'selected' : ''}>${isAr ? 'كل الحالات المالية' : 'All Financials'}</option>
                <option value="hasCredit" ${state.customerFinancialFilter === 'hasCredit' ? 'selected' : ''}>${isAr ? 'لديه رصيد دائن' : 'Has Credit'}</option>
                <option value="hasDebt" ${state.customerFinancialFilter === 'hasDebt' ? 'selected' : ''}>${isAr ? 'عليه دين' : 'Has Debt'}</option>
              </select>
              <i data-lucide="filter" class="w-4 h-4 absolute right-3 top-1/2 -translate-y-1/2 pointer-events-none text-slate-400"></i>
            </div>` : ''}
          </div>
        </div>
      </div>

      <div id="customers-grid" class="workspace-directory-grid">
        ${renderCustomersGrid(visibleCustomers, statsIndex, isCurrentUserAdmin() ? new Set(duplicateCustomerGroups.flatMap(group => group.customers.map(customer => String(customer.id)))) : new Set(), allFilteredCustomers.length)}
        ${remainingCustomers > 0 ? `
          <div class="col-span-full flex justify-center py-2">
            <button onclick="loadMoreCustomers()" class="px-6 py-3 glass-panel rounded-xl text-sm font-bold text-indigo-600 dark:text-indigo-400 hover:scale-105 transition-transform flex items-center gap-2">
              <i data-lucide="chevron-down" class="w-4 h-4"></i>
              <span>${state.language === 'ar' ? `عرض المزيد (${remainingCustomers} متبقي)` : `Load more (${remainingCustomers} remaining)`}</span>
            </button>
          </div>
        ` : ''}
      </div>
    </div>
  `;
}

// "Load more" for the receipts grid: all cards at once is slow past a few hundred receipts. The
// limit resets when search/filters/sort change (fingerprint in renderReceiptsView).
const RECEIPTS_PAGE_SIZE = 50;
let _receiptsShowLimit = RECEIPTS_PAGE_SIZE;
let _receiptsFilterFingerprint = '';

function loadMoreReceipts() {
  _receiptsShowLimit += RECEIPTS_PAGE_SIZE;
  updateReceiptsViewFiltered();
}

function renderReceiptsView() {
  const isArV = state.language === 'ar';
  const canSearchReceiptContacts = can('customers', 'viewContacts');
  const allReceipts = getReceiptsVisibleToCurrentUser();
  // PERFORMANCE: one Map lookup per receipt instead of scanning the whole
  // customers array for every receipt (same strict-equality semantics).
  const customersById = new Map(state.customers.map(c => [String(c.id), c]));
  const receiptCustomerFilter = String(state.receiptCustomerFilter || '').trim();
  const receiptRecordFilter = String(state.receiptRecordFilter || '').trim();
  const filterCustomersById = new Map(getCustomersVisibleToCurrentUser().map(c => [String(c.id), c]));
  const filteredCustomer = receiptCustomerFilter ? filterCustomersById.get(receiptCustomerFilter) : null;
  const filteredCustomerName = Security.escapeHtml(String(filteredCustomer?.name || (isArV ? 'العميل المحدد' : 'Selected customer')));
  const filteredReceipt = receiptRecordFilter
    ? allReceipts.find(receipt => String(receipt?.id || '') === receiptRecordFilter)
    : null;
  const filteredReceiptNumber = String(filteredReceipt?.finalReceiptNo || filteredReceipt?.serialNumber || filteredReceipt?.tempReceiptNo || '').trim();
  const filteredReceiptLabel = Security.escapeHtml(filteredReceiptNumber ? codePiece(`#${filteredReceiptNumber}`) : (isArV ? 'الوصل المحدد' : 'Selected receipt'));
  // ONE ads pass for the whole card list, instead of a fresh scan per card.
  // Deliberately built from getVisibleRecords (soft-delete only, NOT
  // permission-scoped): receipt money must never change with who is looking.
  // This is a DIFFERENT, narrower index than linkedAdCountByReceipt below —
  // that one follows more link kinds and IS permission-scoped, so the two
  // must never be swapped for each other.
  const receiptUsageAdIndex = buildReceiptUsageAdIndex(state.ads);
  const canSeeReceiptAds = canOpenWorkspaceView('ads');
  // Card buttons follow their handlers' checks, so view-only roles get no dead "Access Denied" buttons.
  const canMarkReceiptsCollected = currentUserHasPermission('receipts', 'markCollected');
  const canTransferReceipts = currentUserHasPermission('receipts', 'transfer');
  const canSeeReceiptHistory = can('receipts', 'viewHistory');
  const linkedAdCountByReceipt = new Map();
  if (canSeeReceiptAds) {
    getAdsVisibleToCurrentUser().forEach(ad => {
      getAdLinkedReceiptIds(ad).forEach(receiptId => {
        linkedAdCountByReceipt.set(receiptId, (linkedAdCountByReceipt.get(receiptId) || 0) + 1);
      });
    });
  }

  // Apply filters. foldSearchText on BOTH sides of the search so Arabic-Indic
  // digit queries (٠-٩) and unhamza'd Arabic names match the stored values.
  const receiptSearchTerm = foldSearchText(state.receiptSearch || '');
  // First what a quick filter keeps (the opened record, the customer, the search); the dropdowns follow.
  let filteredReceipts = allReceipts.filter(receipt => {
    if (receiptRecordFilter && String(receipt?.id || '') !== receiptRecordFilter) return false;
    const receiptCustomerId = getReceiptCustomerReferenceId(receipt);
    if (receiptCustomerFilter && receiptCustomerId !== receiptCustomerFilter) return false;
    const customer = customersById.get(receiptCustomerId);

    // Fold only while a query exists (four fields per receipt per render was phone jank); the
    // receipt's own customerName keeps name search for a role that cannot load customers.
    if (receiptSearchTerm) {
      const customerName = foldSearchText(customer?.name || receipt.customerName || '');
      const finalNo = foldSearchText(receipt.finalReceiptNo || receipt.serialNumber || '');
      const tempNo = foldSearchText(receipt.tempReceiptNo || '');
      const phoneNumber = canSearchReceiptContacts ? foldSearchText(receipt.phoneNumber || '') : '';
      const numTerm = receiptSearchTerm.replace(/^#/, '') || receiptSearchTerm;          // cards show "#1234"
      const digitsTerm = _phoneLikeSearchDigits(receiptSearchTerm).replace(/^0+/, '');
      const phoneKeyHit = canSearchReceiptContacts && digitsTerm.length >= 4 && String(normalizeCustomerPhoneKey(receipt.phoneNumber || '') || '').includes(digitsTerm);
      if (!customerName.includes(receiptSearchTerm) && !finalNo.includes(numTerm) && !tempNo.includes(numTerm) && !phoneNumber.includes(receiptSearchTerm) && !phoneKeyHit) {
        return false;
      }
    }
    return true;
  });
  // Each quick filter's count is the length of the list it opens (applyReceiptQuickFilter).
  const receiptTabCounts = [filteredReceipts.length, 0, 0, 0];
  // A Canceled, Lost or Destroyed receipt that never held money has nothing to collect.
  const toCollect = r => _receiptCollectedFraction(r) < 1 && (r.isPaid === true || !['canceled', 'lost'].includes(getReceiptPaymentState(r)));
  filteredReceipts.forEach(receipt => {
    if (getReceiptPaymentState(receipt) === 'not_paid') receiptTabCounts[1]++;
    if (getReceiptDebtType(receipt) !== 'none') receiptTabCounts[2]++;
    if (toCollect(receipt)) receiptTabCounts[3]++;
  });
  filteredReceipts = filteredReceipts.filter(receipt => {
    // Status filter
    if (state.receiptStatusFilter !== 'all') {
      const requestedStatus = ({
        pending: 'not_paid',
        unpaid: 'not_paid',
        'not-paid': 'not_paid',
        cancelled: 'canceled'
      })[state.receiptStatusFilter] || state.receiptStatusFilter;
      if (getReceiptPaymentState(receipt) !== requestedStatus) return false;
    }
    
    // Payment method filter
    if (state.receiptPaymentFilter !== 'all') {
      // String(): a list saved before the server refused one (["Cash (LYD)"]) threw here, and the whole list stopped drawing.
      const paymentMethod = String(receipt.paymentMethod || '').toLowerCase();
      if (!paymentMethod.includes(state.receiptPaymentFilter.toLowerCase())) return false;
    }
    
    // Date filter
    if (state.receiptDateFilter !== 'all') {
      const receiptDate = new Date(receipt.createdAt || receipt.startDate);
      if (isNaN(receiptDate)) return false;
      const now = new Date();
      const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
      const weekAgo = new Date(today.getTime() - 7 * 24 * 60 * 60 * 1000);
      const monthAgo = new Date(today.getTime() - 30 * 24 * 60 * 60 * 1000);
      
      if (state.receiptDateFilter === 'today' && receiptDate < today) return false;
      if (state.receiptDateFilter === 'week' && receiptDate < weekAgo) return false;
      if (state.receiptDateFilter === 'month' && receiptDate < monthAgo) return false;
    }

    // Customer debt source (delivery driver vs customer paying in the shop).
    // This is deliberately independent of the internal Collected flag.
    const debtFilter = state.receiptDebtFilter || 'all';
    if (debtFilter !== 'all') {
      const debtType = getReceiptDebtType(receipt);
      if (debtFilter === 'any-debt' && debtType === 'none') return false;
      if (debtFilter === 'delivery-debt' && debtType !== 'delivery') return false;
      if (debtFilter === 'shop-debt' && debtType !== 'shop') return false;
      if (debtFilter === 'no-debt' && debtType !== 'none') return false;
    }
    
    // Collected filter
    if (state.receiptCollectedFilter !== 'all') {
      // Partly collected = not collected yet.
      if (state.receiptCollectedFilter === 'collected' ? _receiptCollectedFraction(receipt) < 1 : !toCollect(receipt)) return false;
    }
    
    return true;
  });
  
  // Sort receipts
  // Decorate once: parsing two dates per comparison was ~40% of the render.
  const _receiptTs = new Map(filteredReceipts.map(r => [r, new Date(r.createdAt || r.startDate).getTime() || 0]));
  filteredReceipts.sort((a, b) => {
    switch (state.receiptSortBy) {
      case 'oldest':
        return _receiptTs.get(a) - _receiptTs.get(b);
      case 'amount-high':
        return (b.amountUSD || 0) - (a.amountUSD || 0);
      case 'amount-low':
        return (a.amountUSD || 0) - (b.amountUSD || 0);
      case 'newest':
      default:
        return _receiptTs.get(b) - _receiptTs.get(a);
    }
  });
  
  const hasActiveFilters = receiptRecordFilter || receiptCustomerFilter || state.receiptSearch || state.receiptStatusFilter !== 'all' || state.receiptPaymentFilter !== 'all' || state.receiptDateFilter !== 'all' || (state.receiptDebtFilter || 'all') !== 'all' || state.receiptCollectedFilter !== 'all';
  const receiptAdvancedFilterCount = [
    state.receiptStatusFilter !== 'all',
    state.receiptPaymentFilter !== 'all',
    state.receiptDateFilter !== 'all',
    (state.receiptDebtFilter || 'all') !== 'all',
    state.receiptCollectedFilter !== 'all',
    state.receiptSortBy !== 'newest'
  ].filter(Boolean).length;
  const receiptAdvancedFiltersOpen = isWorkspaceFilterPanelExpanded('receipts');
  const receiptQuickMode = ['not_paid', 'pending', 'unpaid', 'not-paid'].includes(state.receiptStatusFilter)
    ? 'unpaid'
    : (state.receiptDebtFilter === 'any-debt' ? 'debt' : (state.receiptCollectedFilter === 'not-collected' ? 'not-collected' : 'all'));

  // Reset pagination whenever the filter/sort/search combination changes.
  const filterFingerprint = JSON.stringify([
    receiptRecordFilter, receiptCustomerFilter, state.receiptSearch, state.receiptStatusFilter, state.receiptPaymentFilter,
    state.receiptDateFilter, state.receiptDebtFilter || 'all', state.receiptCollectedFilter, state.receiptSortBy
  ]);
  if (filterFingerprint !== _receiptsFilterFingerprint) {
    _receiptsFilterFingerprint = filterFingerprint;
    _receiptsShowLimit = RECEIPTS_PAGE_SIZE;
  }
  const visibleReceipts = filteredReceipts.slice(0, _receiptsShowLimit);
  const remainingReceipts = filteredReceipts.length - visibleReceipts.length;

  return `
    <div class="space-y-6 animate-fade-in-up">
      <div class="page-header flex flex-col items-stretch gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 class="text-3xl font-bold text-slate-800 dark:text-white">${t('receipts')}</h1>
          <p id="receipts-count" class="text-sm text-slate-500 mt-1">${filteredReceipts.length}${hasActiveFilters ? (isArV ? ` من ${allReceipts.length}` : ` of ${allReceipts.length}`) : ''} ${isArV ? 'وصل' : 'receipts'}</p>
        </div>
        <button onclick="showNewReceiptChooser()" class="btn-shine w-full sm:w-auto bg-purple-600 text-white px-4 py-2 rounded-xl font-bold flex items-center justify-center space-x-2">
          <i data-lucide="receipt" class="w-4 h-4"></i>
          <span>${isArV ? 'وصل جديد' : 'New Receipt'}</span>
        </button>
      </div>

      <!-- Search & Filter Bar -->
      <div class="smart-filter-panel glass-panel rounded-2xl p-4">
        <div class="smart-filter-primary">
          <!-- Search Input -->
          <div class="smart-search-field flex-1 relative">
            <label for="receipt-search-input" class="sr-only">${isArV ? 'بحث في الوصولات' : 'Search receipts'}</label>
            <i data-lucide="search" class="w-5 h-5 absolute left-4 top-1/2 -translate-y-1/2 text-slate-400"></i>
            <input 
              type="text" 
              id="receipt-search-input"
              placeholder="${isArV ? (canSearchReceiptContacts ? 'بحث بالعميل أو الرقم التسلسلي أو الهاتف...' : 'بحث بالعميل أو الرقم التسلسلي...') : (canSearchReceiptContacts ? 'Search by customer, serial #, or phone...' : 'Search by customer or serial #...')}"
              value="${Security.escapeHtml(state.receiptSearch || '')}"
              oninput="updateReceiptSearch(this.value)"
              class="w-full pl-12 pr-4 py-3 bg-white dark:bg-slate-800 border-2 border-slate-200 dark:border-slate-700 rounded-xl text-sm font-medium focus:border-purple-500 focus:ring-2 focus:ring-purple-500/20 transition-all placeholder:text-slate-400"
            />
            <span id="receipt-search-clear">${state.receiptSearch ? `<button onclick="clearReceiptSearch()" class="absolute right-3 top-1/2 -translate-y-1/2 p-1 hover:bg-slate-100 dark:hover:bg-slate-700 rounded-full transition-colors"><i data-lucide="x" class="w-4 h-4 text-slate-400"></i></button>` : ''}</span>
          </div>

          ${renderQuickTabs('receipt-quick-filters', isArV ? 'فلاتر سريعة' : 'Quick filters', receiptQuickMode, [
            ['all', "applyReceiptQuickFilter('all')", isArV ? 'الكل' : 'All', receiptTabCounts[0]],
            ['unpaid', "applyReceiptQuickFilter('unpaid')", isArV ? 'غير مدفوع' : 'Unpaid', receiptTabCounts[1], 'danger'],
            ['debt', "applyReceiptQuickFilter('debt')", isArV ? 'عليه دين' : 'Debt', receiptTabCounts[2], 'danger'],
            ['not-collected', "applyReceiptQuickFilter('not-collected')", isArV ? 'غير مُحصّل' : 'Not collected', receiptTabCounts[3], 'warning']
          ])}
          ${renderWorkspaceFilterToggle('receipts', receiptAdvancedFilterCount)}
        </div>

        <div id="receipts-advanced-filters" class="workspace-advanced-panel ${receiptAdvancedFiltersOpen ? '' : 'hidden'}" aria-hidden="${receiptAdvancedFiltersOpen ? 'false' : 'true'}">
          <!-- Filter Dropdowns -->
          <div class="receipt-filter-controls workspace-filter-grid">
            <!-- Status Filter -->
            <select${receiptQuickMode === 'unpaid' ? ' data-quick' : ''} aria-label="${t('status')}" onchange="updateReceiptFilter('status', this.value)" class="px-4 py-3 bg-white dark:bg-slate-800 border-2 border-slate-200 dark:border-slate-700 rounded-xl text-sm font-medium focus:border-purple-500 transition-all cursor-pointer ${state.receiptStatusFilter !== 'all' ? 'border-purple-500 bg-purple-50 dark:bg-purple-900/20' : ''}">
              <option value="all" ${state.receiptStatusFilter === 'all' ? 'selected' : ''}>${isArV ? 'كل الحالات' : 'All Status'}</option>
              <option value="paid" ${state.receiptStatusFilter === 'paid' ? 'selected' : ''}>✓ ${isArV ? 'مدفوع' : 'Paid'}</option>
              <option value="not_paid" ${['not_paid', 'pending', 'unpaid', 'not-paid'].includes(state.receiptStatusFilter) ? 'selected' : ''}>⏳ ${isArV ? 'غير مدفوع / دين' : 'Unpaid / Debt'}</option>
              <option value="canceled" ${['canceled', 'cancelled'].includes(state.receiptStatusFilter) ? 'selected' : ''}>✕ ${isArV ? 'ملغي' : 'Canceled'}</option>
              <option value="lost" ${state.receiptStatusFilter === 'lost' ? 'selected' : ''}>⚠ ${isArV ? 'ضائع' : 'Lost'}</option>
            </select>
            
            <!-- Payment Method Filter -->
            <select aria-label="${isArV ? 'الدفع' : 'Payment'}" onchange="updateReceiptFilter('payment', this.value)" class="px-4 py-3 bg-white dark:bg-slate-800 border-2 border-slate-200 dark:border-slate-700 rounded-xl text-sm font-medium focus:border-purple-500 transition-all cursor-pointer ${state.receiptPaymentFilter !== 'all' ? 'border-purple-500 bg-purple-50 dark:bg-purple-900/20' : ''}">
              <option value="all" ${state.receiptPaymentFilter === 'all' ? 'selected' : ''}>${isArV ? 'كل طرق الدفع' : 'All Payments'}</option>
              <option value="cash" ${state.receiptPaymentFilter === 'cash' ? 'selected' : ''}>💵 ${isArV ? 'نقدي' : 'Cash'}</option>
              <option value="usdt" ${state.receiptPaymentFilter === 'usdt' ? 'selected' : ''}>💎 USDT</option>
              <option value="bank" ${state.receiptPaymentFilter === 'bank' ? 'selected' : ''}>🏦 ${isArV ? 'حوالة مصرفية' : 'Bank Transfer'}</option>
              <option value="split" ${state.receiptPaymentFilter === 'split' ? 'selected' : ''}>📊 ${isArV ? 'دفعات مقسّمة' : 'Split Payment'}</option>
            </select>
            
            <!-- Date Filter -->
            <select aria-label="${isArV ? 'الفترة' : 'Period'}" onchange="updateReceiptFilter('date', this.value)" class="px-4 py-3 bg-white dark:bg-slate-800 border-2 border-slate-200 dark:border-slate-700 rounded-xl text-sm font-medium focus:border-purple-500 transition-all cursor-pointer ${state.receiptDateFilter !== 'all' ? 'border-purple-500 bg-purple-50 dark:bg-purple-900/20' : ''}">
              <option value="all" ${state.receiptDateFilter === 'all' ? 'selected' : ''}>${isArV ? 'كل الأوقات' : 'All Time'}</option>
              <option value="today" ${state.receiptDateFilter === 'today' ? 'selected' : ''}>📅 ${isArV ? 'اليوم' : 'Today'}</option>
              <option value="week" ${state.receiptDateFilter === 'week' ? 'selected' : ''}>📆 ${isArV ? 'آخر 7 أيام' : 'Last 7 days'}</option>
              <option value="month" ${state.receiptDateFilter === 'month' ? 'selected' : ''}>🗓️ ${isArV ? 'آخر 30 يوماً' : 'Last 30 days'}</option>
            </select>

            <!-- Customer Debt Source Filter -->
            <select${receiptQuickMode === 'debt' ? ' data-quick' : ''} aria-label="${isArV ? 'نوع الدين' : 'Debt type'}" onchange="updateReceiptFilter('debt', this.value)" class="px-4 py-3 bg-white dark:bg-slate-800 border-2 border-slate-200 dark:border-slate-700 rounded-xl text-sm font-medium focus:border-purple-500 transition-all cursor-pointer ${(state.receiptDebtFilter || 'all') !== 'all' ? 'border-purple-500 bg-purple-50 dark:bg-purple-900/20' : ''}">
              <option value="all" ${(state.receiptDebtFilter || 'all') === 'all' ? 'selected' : ''}>${isArV ? 'كل أنواع الديون' : 'All Debt Types'}</option>
              <option value="any-debt" ${state.receiptDebtFilter === 'any-debt' ? 'selected' : ''}>${isArV ? 'أي دين' : 'Any Debt'}</option>
              <option value="delivery-debt" ${state.receiptDebtFilter === 'delivery-debt' ? 'selected' : ''}>🚚 ${isArV ? 'دين توصيل' : 'Delivery Debt'}</option>
              <option value="shop-debt" ${state.receiptDebtFilter === 'shop-debt' ? 'selected' : ''}>🏪 ${isArV ? 'دين داخل المحل' : 'In-shop Debt'}</option>
              <option value="no-debt" ${state.receiptDebtFilter === 'no-debt' ? 'selected' : ''}>✓ ${isArV ? 'بدون دين' : 'No Debt'}</option>
            </select>
            
            <!-- Collected Filter -->
            <select${receiptQuickMode === 'not-collected' ? ' data-quick' : ''} aria-label="${isArV ? 'التحصيل' : 'Collection'}" onchange="updateReceiptFilter('collected', this.value)" class="px-4 py-3 bg-white dark:bg-slate-800 border-2 border-slate-200 dark:border-slate-700 rounded-xl text-sm font-medium focus:border-purple-500 transition-all cursor-pointer ${state.receiptCollectedFilter !== 'all' ? 'border-purple-500 bg-purple-50 dark:bg-purple-900/20' : ''}">
              <option value="all" ${state.receiptCollectedFilter === 'all' ? 'selected' : ''}>${isArV ? 'كل حالات التحصيل' : 'All Collection'}</option>
              <option value="collected" ${state.receiptCollectedFilter === 'collected' ? 'selected' : ''}>✓ ${isArV ? 'مُحصَّل' : 'Collected'}</option>
              <option value="not-collected" ${state.receiptCollectedFilter === 'not-collected' ? 'selected' : ''}>○ ${isArV ? 'غير مُحصَّل' : 'Not Collected'}</option>
            </select>
            
            <!-- Sort By -->
            <select aria-label="${isArV ? 'الترتيب' : 'Sort'}" onchange="updateReceiptFilter('sort', this.value)" class="receipt-sort-control px-4 py-3 bg-white dark:bg-slate-800 border-2 border-slate-200 dark:border-slate-700 rounded-xl text-sm font-medium focus:border-purple-500 transition-all cursor-pointer">
              <option value="newest" ${state.receiptSortBy === 'newest' ? 'selected' : ''}>🕐 ${isArV ? 'الأحدث أولاً' : 'Newest First'}</option>
              <option value="oldest" ${state.receiptSortBy === 'oldest' ? 'selected' : ''}>🕐 ${isArV ? 'الأقدم أولاً' : 'Oldest First'}</option>
              <option value="amount-high" ${state.receiptSortBy === 'amount-high' ? 'selected' : ''}>💰 ${isArV ? 'الأعلى مبلغاً' : 'Highest Amount'}</option>
              <option value="amount-low" ${state.receiptSortBy === 'amount-low' ? 'selected' : ''}>💰 ${isArV ? 'الأقل مبلغاً' : 'Lowest Amount'}</option>
            </select>
            
            <!-- Clear Filters Button (span uses display:contents so the button stays a direct flex item) -->
            <span id="receipt-clear-filters" class="contents">${hasActiveFilters ? `
              <button onclick="clearAllReceiptFilters()" class="px-4 py-3 bg-rose-100 dark:bg-rose-900/30 text-rose-600 dark:text-rose-400 border-2 border-rose-200 dark:border-rose-800 rounded-xl text-sm font-bold hover:bg-rose-200 dark:hover:bg-rose-900/50 transition-all flex items-center space-x-2">
                <i data-lucide="x-circle" class="w-4 h-4"></i>
                <span>${isArV ? 'مسح' : 'Clear'}</span>
              </button>
            ` : ''}</span>
          </div>
        </div>
        
        <!-- What the list is narrowed to besides the dropdowns (a linked record, a customer, the search).
             The dropdowns in force are the chips above the folded panel (workspaceFiltersInForce). -->
        <div id="receipt-active-filters">${receiptRecordFilter || receiptCustomerFilter || state.receiptSearch ? `
          <div class="flex flex-wrap items-center gap-2 mt-3 pt-3 border-t border-slate-200 dark:border-slate-700">
            <span class="text-xs font-medium text-slate-500">${isArV ? 'الفلاتر النشطة:' : 'Active filters:'}</span>
            ${receiptRecordFilter ? `<span class="min-h-11 px-2 py-1 bg-amber-100 dark:bg-amber-900/30 text-amber-800 dark:text-amber-200 rounded-full text-xs font-bold inline-flex items-center gap-1"><i data-lucide="receipt-text" class="w-3 h-3"></i>${isArV ? 'الوصل' : 'Receipt'}: ${filteredReceiptLabel}<button type="button" onclick="clearReceiptRecordFilter()" class="min-h-11 min-w-11 inline-flex items-center justify-center rounded-full hover:bg-amber-200 dark:hover:bg-amber-800 focus:outline-none focus:ring-2 focus:ring-amber-500" aria-label="${isArV ? 'إزالة فلتر الوصل' : 'Remove receipt filter'}"><i data-lucide="x" class="w-3 h-3"></i></button></span>` : ''}
            ${receiptCustomerFilter ? `<span class="min-h-11 px-2 py-1 bg-violet-100 dark:bg-violet-900/30 text-violet-700 dark:text-violet-300 rounded-full text-xs font-medium inline-flex items-center gap-1"><i data-lucide="user-round" class="w-3 h-3"></i>${isArV ? 'العميل' : 'Customer'}: ${filteredCustomerName}<button type="button" onclick="clearReceiptCustomerFilter()" class="min-h-11 min-w-11 inline-flex items-center justify-center rounded-full hover:bg-violet-200 dark:hover:bg-violet-800 focus:outline-none focus:ring-2 focus:ring-violet-500" aria-label="${isArV ? 'إزالة فلتر العميل' : 'Remove customer filter'}"><i data-lucide="x" class="w-3 h-3"></i></button></span>` : ''}
            ${state.receiptSearch ? `<span class="px-2 py-1 bg-purple-100 dark:bg-purple-900/30 text-purple-700 dark:text-purple-300 rounded-full text-xs font-medium flex items-center"><i data-lucide="search" class="w-3 h-3 mr-1"></i>"${Security.escapeHtml(state.receiptSearch)}"</span>` : ''}
          </div>
        ` : ''}</div>
      </div>

      <div id="receipts-grid" class="workspace-directory-grid">
        ${filteredReceipts.length === 0 ? `<div class="col-span-full glass-panel rounded-2xl p-12 text-center"><i data-lucide="${hasActiveFilters ? 'search-x' : 'receipt'}" class="w-16 h-16 mx-auto text-slate-300 mb-4"></i><p class="text-slate-500">${hasActiveFilters ? (isArV ? 'لا توجد وصولات مطابقة للفلاتر' : 'No receipts match your filters') : (isArV ? 'لا توجد وصولات بعد' : 'No receipts yet')}</p>${hasActiveFilters ? `<button onclick="clearAllReceiptFilters()" class="mt-4 text-purple-600 hover:text-purple-700 font-medium">${isArV ? 'مسح كل الفلاتر' : 'Clear all filters'}</button>` : ''}</div>` : visibleReceipts.map((receipt, idx) => {
          const customer = customersById.get(getReceiptCustomerReferenceId(receipt));
          const displayFinalNo = receipt.finalReceiptNo || receipt.serialNumber || '';
          const displayTempNo = receipt.tempReceiptNo || '';
          // Gate Edit/Delete to match their handlers (editReceipt/deleteReceipt
          // both use canActOnRecord on receipt.createdBy) so view-only roles
          // don't see dead buttons.
          const canEditThisReceipt = canActOnRecord('receipts', 'edit', receipt.createdBy);
          const canDeleteThisReceipt = canActOnRecord('receipts', 'delete', receipt.createdBy);
          // Display number: total - index (so first item = highest number, matching newest-first sort)
          const receiptDisplayNum = filteredReceipts.length - idx;
          // Normalize payments
          const payments = Array.isArray(receipt.payments) ? receipt.payments : [];
          const hasMultiplePayments = payments.length > 1;
          const receiptPhotoCount = getReceiptPhotoCount(receipt);
          const receiptDebtType = getReceiptDebtType(receipt);
          // The usage index includes every possible direct/legacy debt link.
          // The unchanged target reader still applies its exact customer,
          // payment and preferred-link checks to these candidates. Reuse the
          // result below, rather than rescanning all ads for coverage badges.
          const collectionTarget = getReceiptCollectionTarget(receipt, receiptUsageAdIndex.get(String(receipt.id || '')) || []);
          const hasCustomerDebt = receiptDebtType !== 'none'
            && (collectionTarget.amountUSD > 0 || collectionTarget.amountLocal > 0);
          // Company coverage is an admin-only business-expense action. The
          // shared helper prefers the server's authoritative outstanding
          // amount and nets out cash a driver already collected.
          const companyCoverableOutstandingUSD = _getCompanyCoverableOutstandingUSD(receipt, collectionTarget);
          const companyCoveredUSD = Math.max(Number(receipt.companyCoveredUSD) || 0, 0);
          const companyCoverageCount = Math.max(Math.trunc(Number(receipt.companyCoverageCount) || 0), 0);
          const canCoverWithCompanyFunds = isCurrentUserAdmin()
            && _isReceiptEligibleForCompanyCoverage(receipt, collectionTarget);

          // Calculate total paid as sum of R1 values (amount × rate)
          const totalPaid = payments.reduce((sum, p) => sum + ((p.amount || 0) * (Number(paymentRate1Value(p)) || 0)), 0) || receipt.amountLocal;
          const usage = getReceiptUsageStats(receipt, receiptUsageAdIndex);
          // A Not Paid receipt is customer debt, not paid credit. Use debt
          // language so mixed paid + unpaid funding is not shown as if both
          // parts were charged to the customer.
          const receiptUsageTitle = hasCustomerDebt
            ? (isArV ? 'الدين المرتبط بالإعلانات من هذا الوصل' : 'Customer debt linked to ads from this receipt')
            : (isArV ? 'استخدام رصيد الإعلانات من هذا الوصل' : 'Ads credit usage from this receipt');
          const receiptUsageLabel = hasCustomerDebt
            ? (isArV ? 'دين الإعلانات' : 'Ad debt')
            : (isArV ? 'رصيد الإعلانات' : 'Ads credit');
          const receiptUsedLabel = hasCustomerDebt
            ? (isArV ? 'مرتبط' : 'linked')
            : (isArV ? 'مصروف' : 'spent');
          const receiptRemainingLabel = hasCustomerDebt
            ? (isArV ? 'غير مخصص' : 'unassigned')
            : (isArV ? 'متبقي' : 'left');
          const hasTransfers = (receipt.transfers && receipt.transfers.length > 0);
          const lastTransfer = hasTransfers ? receipt.transfers[receipt.transfers.length - 1] : null;
          const lastTransferName = lastTransfer ? (customersById.get(lastTransfer.toCustomerId)?.name || lastTransfer.toCustomerName || (isArV ? 'غير معروف' : 'Unknown')) : '';
          const lastTransferNameSafe = Security.escapeHtml(String(lastTransferName || ''));
          // Defensive: ensure exchange rate is always positive and reasonable
          const rawFxRate = (receipt.exchangeRate || state.defaultExchangeRate || 1);
          const fxRate = (typeof rawFxRate === 'number' && rawFxRate > 0 && rawFxRate < 1000) ? rawFxRate : 1;
          // Legacy Driver debt can be linked without allocation rows. In that
          // case usage.usedUSD intentionally stays zero (it is not paid credit),
          // but the card must still show the debt that the linked ad represents.
          const debtFallbackUSD = Array.isArray(collectionTarget.linkedAds) && collectionTarget.linkedAds.length
            ? Number(collectionTarget.amountUSD || 0)
            : 0;
          // usage.usedUSD counts this receipt's company-covered rows, but the target is net of that
          // coverage: the company's dollars showed as linked customer debt and hid unassigned debt.
          const companyRowsUSD = hasCustomerDebt
            ? usage.fundedAds.reduce((sum, ad) => sum + (Array.isArray(ad.companyFundingAllocations) ? ad.companyFundingAllocations : [])
              .filter(row => String(row?.receiptId || '') === String(receipt.id || ''))
              .reduce((s, row) => s + (parseFloat(row?.amountUSD) || 0), 0), 0)
            : 0;
          const displayedUsedUSD = hasCustomerDebt
            ? (Math.max(Number(usage.usedUSD || 0) - companyRowsUSD, 0) || debtFallbackUSD)
            : Number(usage.usedUSD || 0);
          // A Canceled/Lost receipt or a released delivery funds no ad: no credit is left on it.
          const displayedRemainingUSD = hasCustomerDebt
            ? Math.max(Number(collectionTarget.amountUSD || 0) - displayedUsedUSD, 0)
            : (receiptDebtType !== 'none' || getReceiptPaymentState(receipt) === 'paid' ? Number(usage.remainingUSD || 0) : 0);
          const remainingLYD = displayedRemainingUSD * fxRate;

          // Live user name → deleted-user tombstone → the record's own
          // createdByName stamp → Unknown, so the creator's name survives
          // account deletion (see resolveCreatorDisplayName).
          const creatorName = Security.escapeHtml(String(resolveCreatorDisplayName(receipt, isArV)));
          
          // Colour by kind ("existing balance" vs "new", the New-Receipt chooser colours);
          // border-inline-start keeps the stripe leading in LTR and RTL.
          const _typeAccent = receipt.receiptType === 'CARRIED_BALANCE' ? '#d97706' : '#7c3aed';
          if (String(receipt.status || '') === 'Destroyed') {
            // Destroyed = a locked number: minimal red card, delete-only.
            const __destroyedCard = `
            <div data-receipt-card="true" data-receipt-id="${Security.escapeHtml(String(receipt.id || ''))}" class="glass-panel rounded-2xl p-6 ${receiptRecordFilter === String(receipt.id || '') ? 'ring-2 ring-amber-400 ring-offset-2 dark:ring-offset-slate-950' : ''}" style="border-inline-start:5px solid #dc2626">
              <div class="flex justify-between items-start">
                <div>
                  <div class="flex items-center gap-2">
                    <span class="px-2 py-0.5 rounded-md bg-rose-100 dark:bg-rose-900/40 text-rose-700 dark:text-rose-300 text-xs font-bold" dir="ltr">#${receiptDisplayNum}</span>
                    <h3 class="text-lg font-bold text-rose-700 dark:text-rose-300">${isArV ? 'وصل تالف' : 'Destroyed Receipt'}</h3>
                  </div>
                  ${displayFinalNo ? `<p class="text-sm font-mono font-bold text-slate-700 dark:text-slate-200 mt-1">${isArV ? 'الرقم المقفول' : 'Locked number'}: ${Security.escapeHtml(String(displayFinalNo))}</p>` : ''}
                  <p class="text-xs text-slate-400 mt-1">${fmtDay(receipt.createdAt || receipt.date || receipt.startDate || Date.now(), true)}</p>
                  <p class="text-[10px] text-slate-500 mt-1">${isArV ? 'تم الإنشاء بواسطة' : 'Created by'}: <span class="font-medium">${creatorName}</span></p>
                  <p class="text-xs mt-2 text-rose-600 dark:text-rose-400 font-medium">${isArV ? 'ورقة ممزقة لم تُستخدم — لا يمكن الدفع بهذا الرقم أبداً' : 'Torn paper, never used — nobody can ever pay with this number'}</p>
                </div>
                <div class="flex flex-col items-end gap-2">
                  <span class="status-badge status-destroyed">${trStatus('Destroyed')}</span>
                  ${canDeleteThisReceipt ? `<button onclick="deleteReceipt('${receipt.id}')" class="text-rose-600 hover:text-rose-700" title="${t('delete')}"><i data-lucide="trash-2" class="w-4 h-4"></i></button>` : ''}
                </div>
              </div>
            </div>`;
            return shellReceiptRow(receipt, customer, __destroyedCard, { receiptDisplayNum, displayFinalNo, displayTempNo, destroyed: true, receiptRecordFilter });
          }
          const __receiptCard = `
            <div data-receipt-card="true" data-receipt-id="${Security.escapeHtml(String(receipt.id || ''))}" class="glass-panel rounded-2xl p-6 hover:scale-[1.01] transition-transform ${receiptRecordFilter === String(receipt.id || '') ? 'ring-2 ring-amber-400 ring-offset-2 dark:ring-offset-slate-950' : ''}" style="border-inline-start:5px solid ${_typeAccent}">
              <div class="flex justify-between items-start mb-4">
                <div>
                  <div class="flex items-center gap-2">
                    <span class="px-2 py-0.5 rounded-md bg-indigo-100 dark:bg-indigo-900/50 text-indigo-600 dark:text-indigo-400 text-xs font-bold" dir="ltr">#${receiptDisplayNum}</span>
                  <h3 class="text-lg font-bold text-slate-800 dark:text-white">${Security.escapeHtml(customer?.name || receipt.customerName || (isArV ? 'غير معروف' : 'Unknown'))}</h3>
                  </div>
                  ${(displayTempNo || displayFinalNo) ? `
                    <p class="text-sm text-indigo-600 font-medium">
                      ${isArV ? 'الرقم التسلسلي' : 'Serial'}: ${displayTempNo && displayFinalNo ? `${displayTempNo} → ${displayFinalNo}` : (displayTempNo ? `${displayTempNo} ${isArV ? '(مؤقت)' : '(Temp)'}` : displayFinalNo)}
                    </p>
                  ` : ''}
                  <p class="text-xs text-slate-400 mt-1">${fmtDay(receipt.createdAt || receipt.startDate, true)}</p>
                  <div class="flex flex-wrap items-center gap-x-3 gap-y-1 mt-1 text-[10px] text-slate-500">
                    <span class="inline-flex items-center gap-1" title="${isArV ? 'تم الإنشاء بواسطة' : 'Created by'}">
                      <i data-lucide="user" class="w-3 h-3"></i>
                      <span>${state.language === 'ar' ? 'تم الإنشاء بواسطة' : 'Created by'}: <span class="font-medium text-slate-700 dark:text-slate-300">${creatorName}</span></span>
                    </span>
                    <span class="inline-flex items-center gap-1" title="${receiptUsageTitle}">
                      <i data-lucide="trending-down" class="w-3 h-3"></i>
                      <span>${receiptUsageLabel}: <span class="font-semibold ${hasCustomerDebt ? 'text-rose-600 dark:text-rose-400' : 'text-emerald-600'}">${fmtUsd(displayedUsedUSD)}</span> ${receiptUsedLabel} • <span class="font-semibold text-blue-600">${fmtUsd(displayedRemainingUSD)}</span> ${receiptRemainingLabel} <span class="text-slate-400">(${fmtLyd(remainingLYD)})</span></span>
                    </span>
                    ${receipt.receiptType === 'TRANSFER_IN' ? (() => {
                      const srcR = state.receipts.find(x => x.id === receipt.transferFromReceiptId);
                      // The LIVE source receipt's customer beats the transfer-time snapshot
                      // (the source may have been reassigned since).
                      const srcCust = state.customers.find(c => c.id === (srcR?.customerId || receipt.transferFromCustomerId))
                        || state.customers.find(c => c.id === receipt.transferFromCustomerId);
                      const srcNo = srcR ? (srcR.serialNumber || srcR.finalReceiptNo || srcR.tempReceiptNo || '') : '';
                      const from = `${srcNo ? '#' + srcNo : ''}${srcCust ? (srcNo ? ' • ' : '') + srcCust.name : ''}`;
                      return `<span class="inline-flex items-center gap-1 text-blue-600 font-medium" title="${isArV ? 'وصل ناتج عن تحويل رصيد' : 'Created by a balance transfer'}">
                        <i data-lucide="swap" class="w-3 h-3"></i>
                        <span>${isArV ? 'محوّل من' : 'Transferred in from'}: ${Security.escapeHtml(from || (isArV ? 'وصل آخر' : 'another receipt'))}</span>
                      </span>`;
                    })() : ''}
                    ${receipt.receiptType === 'CARRIED_BALANCE' ? `
                      <span class="inline-flex items-center gap-1 font-medium text-amber-700 dark:text-amber-300" title="${isArV ? 'رصيد سابق: العميل استهلك جزءاً من رصيده — سُجِّل المتبقي فقط' : 'Existing balance: the customer already used part — only the remainder was recorded'}">
                        <i data-lucide="history" class="w-3 h-3"></i>
                        <span>${isArV ? 'رصيد سابق (المتبقي)' : 'Existing balance (remaining)'}</span>
                      </span>` : ''}
                  </div>
                  ${receipt.updatedAt ? `
                    <div class="flex items-center mt-0.5 space-x-2">
                      <p class="text-[10px] text-amber-500 flex items-center"><i data-lucide="edit-3" class="w-2.5 h-2.5 mr-1"></i>${isArV ? 'عُدِّل' : 'Edited'}: ${fmtDay(receipt.updatedAt, true)}</p>
                      ${(() => {
                        const n = (Array.isArray(receipt.editHistory) ? receipt.editHistory.length : 0) || Number(receipt.editCount || 0);
                        if (!n) return '';
                        const label = isArV ? `${n} تعديل` : `${n} edit${n > 1 ? 's' : ''}`;
                        return canSeeReceiptHistory ? `<button onclick="showReceiptEditHistory('${receipt.id}')" class="text-[10px] px-1.5 py-0.5 bg-amber-100 dark:bg-amber-900/30 text-amber-700 dark:text-amber-300 rounded-full hover:bg-amber-200 dark:hover:bg-amber-900/50 transition-colors font-medium">${label}</button>`
                          : `<span class="text-[10px] px-1.5 py-0.5 bg-amber-100 dark:bg-amber-900/30 text-amber-700 dark:text-amber-300 rounded-full font-medium">${label}</span>`;
                      })()}
                    </div>
                  ` : ''}
                </div>
                <div class="text-right" ${hasCustomerDebt ? 'data-receipt-linked-debt="true"' : ''}>
                  <div class="text-2xl font-bold ${hasCustomerDebt ? 'text-rose-600 dark:text-rose-400' : 'text-emerald-600'}">${fmtUsd((hasCustomerDebt ? collectionTarget.amountUSD : Number(receipt.amountUSD || 0)))}</div>
                  <div class="text-sm ${hasCustomerDebt ? 'text-rose-500 font-semibold' : 'text-slate-500'}">${fmtLyd((hasCustomerDebt ? collectionTarget.amountLocal : Number(receipt.amountLocal || 0)))}</div>
                  ${hasCustomerDebt ? `<div class="text-[10px] font-bold text-rose-600 dark:text-rose-400 mt-1">${isArV ? 'دين العميل' : 'Customer debt'}</div>` : ''}
                  ${receipt.isPaid ? `<div class="text-xs text-emerald-600 mt-1">✓ ${isArV ? 'مدفوع' : 'Paid'}</div>` : `<div class="text-xs text-amber-600 mt-1">⏳ ${isArV ? 'غير مدفوع' : 'Unpaid'}</div>`}
                  ${receipt.paymentResult && (hasCustomerDebt || receipt.paymentResult !== 'UNDERPAID') ? `
                    <div class="text-[10px] mt-1 ${receipt.paymentResult === 'UNDERPAID' ? 'text-rose-600 dark:text-rose-400' : receipt.paymentResult === 'OVERPAID' ? 'text-blue-600' : 'text-emerald-600'} font-bold">
                      ${receipt.paymentResult === 'PAID_EXACT' ? (isArV ? 'مدفوع بالضبط' : 'Paid exact') : receipt.paymentResult === 'OVERPAID' ? `${isArV ? 'دفع زائد' : 'Overpaid'} ${fmtLyd(Number(receipt.overpaidAmount || 0), '+')}` : `${isArV ? 'المتبقي' : 'Remaining'} ${fmtLyd(_deliveryRemainingLocal(receipt, collectionTarget.amountLocal))}`}
                    </div>
                  ` : ''}
                  ${receipt.feeDifferenceStatus ? `
                    <div class="no-print text-[10px] ${receipt.feeDifferenceStatus === 'SAME' ? 'text-slate-500' : receipt.feeDifferenceStatus === 'LOWER' ? 'text-amber-600' : 'text-purple-600 dark:text-purple-300'} font-bold">
                      ${isArV ? `العمولة ${({ SAME: 'مطابقة', LOWER: 'أقل', HIGHER: 'أعلى' })[receipt.feeDifferenceStatus] || receipt.feeDifferenceStatus}` : `Fee ${receipt.feeDifferenceStatus.toLowerCase()}`}
                    </div>
                  ` : ''}
                  ${(() => {
                    // Delivery fee actually collected + who paid it. Old records
                    // without deliveryFeePaidBy read as customer-paid (today's
                    // implicit behaviour); shop-paid is a visible loss.
                    if (String(receipt.deliveryStatus || '') !== 'Delivered') return '';
                    const feeCollectedRaw = receipt.actualDeliveryFeeCollected ?? receipt.deliveryFeeCollected;
                    if (feeCollectedRaw === undefined || feeCollectedRaw === null) return '';
                    const feeShopPaid = String(receipt.deliveryFeePaidBy || 'customer') === 'shop';
                    return `<div class="text-[10px] mt-0.5 font-bold ${feeShopPaid ? 'text-rose-600 dark:text-rose-400' : 'text-slate-600 dark:text-slate-300'}">
                      ${isArV ? 'قيمة التوصيل' : 'Delivery fee'}: ${fmtLyd((Number(feeCollectedRaw) || 0))} <span class="no-print">• ${feeShopPaid ? (isArV ? 'يتحملها المحل (خسارة)' : 'paid by shop (loss)') : (isArV ? 'دفعها العميل' : 'paid by customer')}</span>
                    </div>`;
                  })()}
                  ${hasTransfers ? `<div class="text-xs text-blue-600 mt-1 flex items-center justify-end space-x-1" title="${isArV ? 'تم التحويل' : 'Transferred'}${lastTransferNameSafe ? (isArV ? ' إلى ' : ' to ') + lastTransferNameSafe : ''}"><i data-lucide="swap" class="w-3 h-3"></i><span>${isArV ? 'تم التحويل' : 'Transferred'}</span></div>` : ''}
                </div>
              </div>

              <div class="space-y-2 mb-4 text-sm border-t border-b border-slate-200 dark:border-slate-700 py-3">
                <div class="flex justify-between"><span class="text-slate-500">${isArV ? 'سعر الصرف' : 'Exchange Rate'}:</span><span class="font-medium">${Number(receipt.exchangeRate || state.defaultExchangeRate || 0).toFixed(2)}</span></div>
                ${receipt.officeFee ? `<div class="flex justify-between"><span class="text-slate-500">${isArV ? 'عمولة المكتب' : 'Office Fee'}:</span><span class="font-medium text-amber-600">${fmtLyd(receipt.officeFee, '+')}</span></div>` : ''}
                ${receipt.discount ? `<div class="flex justify-between"><span class="text-slate-500">${isArV ? 'الخصم' : 'Discount'}:</span><span class="font-medium text-emerald-600">${fmtLyd(receipt.discount, '-')}</span></div>` : ''}
              </div>

              ${hasMultiplePayments ? `
                <div class="mb-4">
                  <h4 class="text-xs font-bold text-slate-500 uppercase mb-2 flex items-center">
                    <i data-lucide="credit-card" class="w-3 h-3 mr-1"></i>
                    ${isArV ? `الدفعات المقسّمة (${payments.length})` : `Split Payments (${payments.length})`}
                  </h4>
                  <div class="space-y-2">
                    ${payments.map((payment, idx) => {
                      // R1 = amount × Rate 1 (0 is a real rate, also as the server's stored 0.001)
                      const rate1 = Number(paymentRate1Value(payment)) || 0;
                      const r1 = (payment.amount || 0) * rate1;
                      return `
                      <div class="split-payment-item flex justify-between items-center">
                        <div>
                          <span class="font-medium text-sm">${trMethod(payment.method)}</span>
                          ${payment.collectionType ? `<span class="text-xs text-slate-500 ml-2 px-2 py-0.5 bg-slate-100 dark:bg-slate-800 rounded">${trStatus(payment.collectionType)}</span>` : ''}
                          ${payment.deliveryPersonId ? `<div class="no-print text-xs text-slate-500">${Security.escapeHtml(state.users.find(u => u.id === payment.deliveryPersonId)?.name || (isArV ? 'غير معروف' : 'Unknown'))}</div>` : ''}
                        </div>
                        <div class="text-right">
                          <div class="font-bold text-indigo-600">${fmtLyd(r1)}</div>
                          ${payment.rate && rate1 ? `<div class="text-xs text-slate-500">@ ${payment.rate}</div>` : ''}
                        </div>
                      </div>
                    `}).join('')}
                  </div>
                  <div class="mt-2 pt-2 border-t border-slate-200 dark:border-slate-700 flex justify-between font-bold text-emerald-600">
                    <span>${isArV ? 'إجمالي المدفوع' : 'Total Paid'}:</span><span>${fmtLyd(totalPaid)}</span>
                  </div>
                </div>
              ` : `
                <div class="mb-4">
                  <h4 class="text-xs font-bold text-slate-500 uppercase mb-2 flex items-center">
                    <i data-lucide="activity" class="w-3 h-3 mr-1"></i>
                    ${isArV ? 'الاستخدام والرصيد' : 'Usage & Balance'}
                  </h4>
                  <div class="grid grid-cols-2 gap-3 text-sm">
                    <div>
                      <div class="text-slate-500 text-xs mb-1 flex items-center space-x-1">
                        <i data-lucide="link-2" class="w-3 h-3"></i><span>${isArV ? 'الإعلانات المرتبطة' : 'Linked Ads'}</span>
                      </div>
                      <div class="font-bold text-slate-700 dark:text-slate-300">${usage.fundedAds.length}</div>
                    </div>
                    <div>
                      <div class="text-slate-500 text-xs mb-1 flex items-center space-x-1">
                        <i data-lucide="gauge" class="w-3 h-3"></i><span>${t('status')}</span>
                      </div>
                      <span class="status-badge status-${usage.usageStatus.toLowerCase().replace(' ', '-')}">${trStatus(usage.usageStatus)}</span>
                    </div>
                    <div class="col-span-2">
                      <div class="text-slate-500 text-xs mb-1 flex items-center space-x-1">
                        <i data-lucide="clock" class="w-3 h-3"></i><span>${isArV ? 'آخر استخدام' : 'Last Used'}</span>
                      </div>
                      <div class="text-xs text-slate-600 dark:text-slate-400">${formatDateShort(usage.lastUsedAt)}</div>
                    </div>
                    <div class="col-span-2 flex items-center justify-between p-2 rounded-lg bg-slate-50 dark:bg-slate-800/40">
                      <div class="text-xs text-slate-600 dark:text-slate-300 flex items-center space-x-2">
                        <i data-lucide="swap" class="w-3 h-3"></i>
                        <span>${isArV ? 'المُحوَّل' : 'Transferred'}: ${fmtUsd(usage.transferredUSD)}</span>
                        ${hasTransfers && lastTransferName ? `<span class="text-[10px] px-2 py-0.5 rounded-full bg-blue-100 text-blue-700 dark:bg-blue-900/40 dark:text-blue-100">${isArV ? 'الأخير' : 'Last'}: ${lastTransferName}</span>` : ''}
                      </div>
                      <div class="flex items-center space-x-3">
                        ${hasTransfers && canSeeReceiptHistory ? `<button class="text-xs text-blue-600 hover:text-blue-700" title="${isArV ? 'عرض سجل التحويلات' : 'View transfer history'}" onclick="showReceiptTransferHistory('${receipt.id}')">${isArV ? 'السجل' : 'History'}</button>` : ''}
                        ${canTransferReceipts && _isTransferableReceipt(receipt) ? `<button class="text-xs text-blue-600 hover:text-blue-700" title="${isArV ? 'تحويل الرصيد' : 'Transfer balance'}" onclick="showReceiptTransferModal('${receipt.id}')">${isArV ? 'تحويل' : 'Transfer'}</button>` : ''}
                      </div>
                    </div>
                  </div>
                </div>
              `}

              <!-- Collection (with amount) -->
              ${(() => {
                const targetLYD = receiptDebtType !== 'none'
                  ? (Number(collectionTarget.amountLocal) || 0)
                  : (Number(receipt.amountLocal) || 0);
                // Amount actually collected. Older receipts have no
                // collectedAmount: treat a collected-but-amountless receipt as
                // fully collected so nothing looks "unpaid" after the upgrade.
                const collectedLYD = receipt.collected
                  ? (receipt.collectedAmount != null ? Number(receipt.collectedAmount) || 0 : targetLYD)
                  : 0;
                const leftLYD = Math.max(targetLYD - collectedLYD, 0);
                const fully = receipt.collected && leftLYD <= 0.01;
                const isAr = state.language === 'ar';
                return `
              <div class="py-2 px-3 mb-3 rounded-xl ${!receipt.collected ? 'bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-800' : fully ? 'bg-emerald-50 dark:bg-emerald-900/20 border border-emerald-200 dark:border-emerald-800' : 'bg-orange-50 dark:bg-orange-900/20 border border-orange-200 dark:border-orange-800'}">
                <div class="flex items-center justify-between">
                  <div class="flex items-center space-x-2 min-w-0">
                    <i data-lucide="${receipt.collected ? (fully ? 'check-circle-2' : 'circle-dot') : 'circle'}" class="w-4 h-4 flex-shrink-0 ${!receipt.collected ? 'text-amber-600' : fully ? 'text-emerald-600' : 'text-orange-600'}"></i>
                    <span class="text-sm font-medium ${!receipt.collected ? 'text-amber-700 dark:text-amber-300' : fully ? 'text-emerald-700 dark:text-emerald-300' : 'text-orange-700 dark:text-orange-300'}">
                      ${!receipt.collected ? (isAr ? 'لم يُحصَّل' : 'Not Collected') : fully ? (isAr ? 'تم التحصيل' : 'Collected') : (isAr ? 'تحصيل جزئي' : 'Partially Collected')}
                    </span>
                    ${receipt.collectedAt ? `<span class="text-[10px] text-slate-500">${fmtDay(receipt.collectedAt)}</span>` : ''}
                    ${receipt.collectedBy ? `<span class="no-print text-[10px] px-1.5 py-0.5 rounded bg-slate-100 dark:bg-slate-700 text-slate-600 dark:text-slate-400">${Security.escapeHtml(state.users.find(u => u.id === receipt.collectedBy)?.name || (isArV ? 'مدير' : 'Admin'))}</span>` : ''}
                  </div>
                  <div class="flex items-center gap-2 flex-shrink-0">
                    ${(isCurrentUserAdmin() && isTempDeliveryReceiptNo(receipt.tempReceiptNo) && receipt.deliveryStatus !== 'Delivered' && receipt.deliveryStatus !== 'Canceled') ? `<button onclick="openReceiptDeliveryCompletionModal('${receipt.id}')" class="px-3 py-1.5 rounded-lg text-xs font-bold transition-all bg-cyan-100 hover:bg-cyan-200 text-cyan-700 dark:bg-cyan-900/40 dark:hover:bg-cyan-900/60 dark:text-cyan-300">${isAr ? 'تم التوصيل' : 'Mark Delivered'}</button>` : ''}
                    ${receipt.collected && canMarkReceiptsCollected ? `<button onclick="uncollectReceipt('${receipt.id}')" class="px-2.5 py-1.5 rounded-lg text-xs font-bold bg-slate-100 hover:bg-slate-200 text-slate-600 dark:bg-slate-700 dark:hover:bg-slate-600 dark:text-slate-300 transition-all" title="${isAr ? 'إلغاء التحصيل' : 'Undo collection'}">${isAr ? 'إلغاء' : 'Undo'}</button>` : ''}
                    ${canMarkReceiptsCollected ? `<button onclick="openCollectReceiptModal('${receipt.id}')" class="px-3 py-1.5 rounded-lg text-xs font-bold transition-all bg-emerald-100 hover:bg-emerald-200 text-emerald-700 dark:bg-emerald-900/40 dark:hover:bg-emerald-900/60 dark:text-emerald-300">
                      ${!receipt.collected ? (isAr ? 'تسجيل التحصيل' : 'Mark Collected') : (isAr ? 'تعديل المبلغ' : 'Edit Amount')}
                    </button>` : ''}
                  </div>
                </div>
                ${receipt.collected ? `
                  <div class="flex flex-wrap gap-x-4 gap-y-0.5 mt-1.5 text-xs">
                    <span class="text-slate-600 dark:text-slate-300">${isAr ? 'المُحصَّل' : 'Collected'}: <span class="font-bold text-emerald-600">${fmtLyd(collectedLYD)}</span></span>
                    ${leftLYD > 0.01 ? `<span class="text-slate-600 dark:text-slate-300">${isAr ? 'المتبقي للتحصيل' : 'Left to collect'}: <span class="font-bold text-orange-600">${fmtLyd(leftLYD)}</span></span>` : ''}
                  </div>
                  ${Array.isArray(receipt.collectedPayments) && receipt.collectedPayments.length && !receipt.collectedMatchesReceipt ? `
                    <div class="flex flex-wrap gap-1 mt-1">
                      ${receipt.collectedPayments.map(p => `<span class="text-[10px] px-1.5 py-0.5 rounded bg-slate-100 dark:bg-slate-700 text-slate-600 dark:text-slate-300">${Security.escapeHtml(trMethod(p.method))}: ${fmtLyd((Number(p.amount) || 0))}</span>`).join('')}
                    </div>
                  ` : ''}
                ` : ''}
              </div>`;
              })()}

              ${(isCurrentUserAdmin() && (canCoverWithCompanyFunds || companyCoverageCount > 0 || companyCoveredUSD > 0.005)) ? `
                <div class="no-print mb-3 rounded-xl border border-violet-200 bg-violet-50/80 p-3 dark:border-violet-800 dark:bg-violet-900/20">
                  <div class="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                    <div class="min-w-0">
                      <div class="flex items-center gap-2 text-sm font-bold text-violet-800 dark:text-violet-200">
                        <i data-lucide="building-2" class="h-4 w-4 flex-shrink-0"></i>
                        <span>${isArV ? 'تغطية الدين من أموال الشركة' : 'Company funds debt coverage'}</span>
                      </div>
                      <div class="mt-1 text-xs text-slate-600 dark:text-slate-300">
                        ${isArV ? 'دين العميل المتبقي:' : 'Customer debt remaining:'}
                        <span dir="ltr" class="font-bold text-rose-600 dark:text-rose-300">${fmtUsd(companyCoverableOutstandingUSD)}</span>
                        ${companyCoveredUSD > 0.005 ? `<span class="mx-1 text-slate-400">&bull;</span>${isArV ? 'غطته الشركة:' : 'Company covered:'} <span dir="ltr" class="font-bold text-violet-700 dark:text-violet-300">${fmtUsd(companyCoveredUSD)}</span>` : ''}
                      </div>
                      <p class="mt-1 text-[11px] leading-4 text-violet-700 dark:text-violet-300">
                        ${isArV ? 'مصروف تجاري فقط — ليس دفعة من العميل وليس إيراداً.' : 'Business expense only &mdash; not a customer payment and not revenue.'}
                      </p>
                    </div>
                    ${canCoverWithCompanyFunds ? `
                      <button type="button"
                        data-receipt-id="${Security.escapeHtml(String(receipt.id || ''))}"
                        onclick="openCompanyDebtCoverageModal(this.dataset.receiptId, this)"
                        class="inline-flex min-h-11 w-full flex-shrink-0 items-center justify-center gap-2 rounded-xl bg-violet-600 px-4 py-2 text-xs font-bold text-white transition-colors hover:bg-violet-700 focus:outline-none focus:ring-2 focus:ring-violet-500 focus:ring-offset-2 sm:w-auto"
                        aria-label="${isArV ? 'تغطية جزء من دين هذا العميل أو كله من أموال الشركة' : 'Cover part or all of this customer debt with company funds'}">
                        <i data-lucide="landmark" class="h-4 w-4"></i>
                        <span>${isArV ? 'تغطية من أموال الشركة' : 'Cover with company funds'}</span>
                      </button>
                    ` : ''}
                  </div>
                </div>
              ` : ''}

              <div class="flex flex-col space-y-2 pt-3 border-t border-slate-200 dark:border-slate-700">
                <div class="flex justify-between items-center">
                  <div class="flex flex-wrap items-center gap-1.5">
                    <span class="status-badge status-${Security.escapeHtml(String(receipt.status || '').toLowerCase())}">${trStatus(receipt.status || 'Unknown')}</span>
                    ${receiptDebtType === 'delivery' ? `<span class="inline-flex items-center gap-1 px-2 py-1 rounded-full text-[10px] font-bold bg-cyan-100 text-cyan-700 dark:bg-cyan-900/30 dark:text-cyan-300"><i data-lucide="truck" class="w-3 h-3"></i>${isArV ? 'دين توصيل' : 'Delivery Debt'}</span>` : ''}
                    ${receiptDebtType === 'shop' ? `<span class="inline-flex items-center gap-1 px-2 py-1 rounded-full text-[10px] font-bold bg-rose-100 text-rose-700 dark:bg-rose-900/30 dark:text-rose-300"><i data-lucide="store" class="w-3 h-3"></i>${isArV ? 'دين داخل المحل' : 'In-shop Debt'}</span>` : ''}
                  </div>
                  <div class="flex flex-wrap justify-end gap-2">
                    ${canSeeReceiptAds ? (() => { const linkedAdCount = linkedAdCountByReceipt.get(String(receipt.id || '')) || 0; return `<button type="button" data-action="view-receipt-ads" data-receipt-id="${Security.escapeHtml(String(receipt.id || ''))}" onclick="openReceiptAds(this.dataset.receiptId)" class="inline-flex min-h-11 items-center gap-1 px-2 text-indigo-600 hover:text-indigo-700 font-bold rounded-lg focus:outline-none focus:ring-2 focus:ring-indigo-500" title="${isArV ? 'عرض الإعلانات المرتبطة بهذا الوصل' : 'View ads linked to this receipt'}" aria-label="${isArV ? `عرض ${linkedAdCount} من الإعلانات المرتبطة بهذا الوصل` : `View ${linkedAdCount} ads linked to this receipt`}">
                      <i data-lucide="megaphone" class="w-4 h-4"></i><span class="text-xs">${isArV ? 'الإعلانات' : 'Ads'} ${linkedAdCount}</span>
                    </button>`; })() : ''}
                    ${receiptPhotoCount > 0 ? `<button type="button" data-receipt-id="${Security.escapeHtml(String(receipt.id || ''))}" onclick="openReceiptPhotoViewer(this.dataset.receiptId, 0)" class="inline-flex items-center gap-1 text-cyan-600 hover:text-cyan-700 font-bold" title="${isArV ? `عرض صور الوصل (${receiptPhotoCount})` : `View receipt photos (${receiptPhotoCount})`}" aria-label="${isArV ? `عرض صور الوصل (${receiptPhotoCount})` : `View receipt photos (${receiptPhotoCount})`}">
                      <i data-lucide="images" class="w-4 h-4"></i><span class="text-xs">${isArV ? 'الصور' : 'Photos'} ${receiptPhotoCount}</span>
                    </button>` : ''}
                    ${canShareDeliveryReceiptToWhatsApp(receipt) ? `<button type="button" data-receipt-id="${Security.escapeHtml(String(receipt.id || ''))}" onclick="showDeliveryWhatsAppPrompt(this.dataset.receiptId, this)" class="inline-flex min-h-11 items-center gap-1 text-emerald-600 hover:text-emerald-700 font-bold" title="${isArV ? 'مشاركة معلومات التوصيل على واتساب' : 'Share delivery information to WhatsApp'}" aria-label="${isArV ? 'مشاركة معلومات التوصيل على واتساب' : 'Share delivery information to WhatsApp'}">
                      <i data-lucide="message-circle" class="w-4 h-4"></i><span class="text-xs">WhatsApp</span>
                    </button>` : ''}
                    ${canTransferReceipts && _isTransferableReceipt(receipt) ? `<button onclick="showReceiptTransferModal('${receipt.id}')" class="text-blue-600 hover:text-blue-700" title="${isArV ? 'تحويل الرصيد' : 'Transfer balance'}">
                      <i data-lucide="swap" class="w-4 h-4"></i>
                    </button>` : ''}
                    ${canEditThisReceipt ? `<button onclick="manageSplitPayments('${receipt.id}')" class="text-purple-600 hover:text-purple-700" title="${state.language === 'ar' ? 'تعديل الدفعات المقسّمة' : 'Manage split payments'}"><i data-lucide="credit-card" class="w-4 h-4"></i></button>` : ''}
                    ${canEditThisReceipt ? `<button onclick="editReceipt('${receipt.id}')" class="text-blue-600 hover:text-blue-700" title="${t('edit')}"><i data-lucide="edit" class="w-4 h-4"></i></button>` : ''}
                    ${isPackagedMobileApp() ? '' : `<button onclick="printReceiptCard(this)" class="text-slate-600 hover:text-slate-700" title="${t('print')}"><i data-lucide="printer" class="w-4 h-4"></i></button>`}
                    ${canDeleteThisReceipt ? `<button onclick="deleteReceipt('${receipt.id}')" class="text-rose-600 hover:text-rose-700" title="${t('delete')}"><i data-lucide="trash-2" class="w-4 h-4"></i></button>` : ''}
                  </div>
                </div>
              </div>
            </div>
          `;
          return shellReceiptRow(receipt, customer, __receiptCard, { receiptDisplayNum, displayFinalNo, displayTempNo, hasCustomerDebt, collectionTarget, receiptRecordFilter, displayedUsedUSD, displayedRemainingUSD, canSeeReceiptAds, linkedAdCount: linkedAdCountByReceipt.get(String(receipt.id || '')) || 0, receiptPhotoCount, canEditThisReceipt, canCoverWithCompanyFunds });
        }).join('')}
        ${remainingReceipts > 0 ? `
          <div class="col-span-full flex justify-center py-2">
            <button onclick="loadMoreReceipts()" class="px-6 py-3 glass-panel rounded-xl text-sm font-bold text-purple-600 dark:text-purple-400 hover:scale-105 transition-transform flex items-center gap-2">
              <i data-lucide="chevron-down" class="w-4 h-4"></i>
              <span>${state.language === 'ar' ? `عرض المزيد (${remainingReceipts} متبقي)` : `Load more (${remainingReceipts} remaining)`}</span>
            </button>
          </div>
        ` : ''}
      </div>
    </div>
  `;
}

// Open a customer from anywhere the name is shown (e.g. a page card's owner):
// same navigation the command palette uses — the Customers view filtered to
// exactly that customer.
function goToCustomerById(customerId) {
  const isAr = state.language === 'ar';
  if (typeof canOpenWorkspaceView === 'function' && !canOpenWorkspaceView('customers')) {
    showNotification(
      isAr ? 'تم رفض الوصول' : 'Access Denied',
      isAr ? 'لا تملك صلاحية عرض العملاء.' : 'You do not have permission to view customers.',
      'error'
    );
    return;
  }
  const customer = (state.customers || []).find(c => c && !c._deleted && String(c.id) === String(customerId));
  if (!customer) {
    showNotification(
      isAr ? 'غير موجود' : 'Not Found',
      isAr ? 'تعذر العثور على هذا العميل.' : 'This customer could not be found.',
      'warning'
    );
    return;
  }
  state.customerSearch = String(customer.name || '');
  state.customerFinancialFilter = 'all';
  navigateTo('customers');
}

let _pageSearchTimer = null;
function onPageSearchInput(value) {
  state.pageSearch = Security.sanitizeInput(String(value || ''), { maxLength: 160 });
  if (_pageSearchTimer) clearTimeout(_pageSearchTimer);
  _pageSearchTimer = setTimeout(() => {
    _pageSearchTimer = null;
    updatePagesViewFiltered();
  }, 80);
}

function applyPageOwnerFilter(mode) {
  state.pageOwnerFilter = mode === 'needs-owner' ? 'needs-owner' : 'all';
  render();
}

function updatePagesViewFiltered() {
  swapViewParts('pages', renderPagesView, ['pages-grid', 'pages-count', 'page-quick-filters']);
}

function renderPagesView() {
  const isAr = state.language === 'ar';
  const allPages = getPagesVisibleToCurrentUser();
  const pageDisplayNumberById = new Map(allPages.map((page, index) => [String(page.id), allPages.length - index]));
  // foldSearchText on BOTH sides (Arabic digits + unhamza'd spellings).
  const pageSearch = foldSearchText(String(state.pageSearch || '').trim());
  const pageOwnerFilter = state.pageOwnerFilter === 'needs-owner' ? 'needs-owner' : 'all';
  const pageNeedsOwner = page => getPageCustomerIds(page).length === 0;
  // FIRST-wins like the Array.find() it replaced (new Map(array.map(...)) is last-wins); this only
  // matters if ids ever collide.
  const customersById = new Map();
  (state.customers || []).forEach(customer => {
    const key = String(customer.id);
    if (!customersById.has(key)) customersById.set(key, customer);
  });
  const searchedPages = !pageSearch ? allPages : allPages.filter(page => {
        const ownerNames = getPageCustomerIds(page)
          .map(customerId => customersById.get(String(customerId))?.name || '')
          .join(' ');
        return [page.name, page.category, ownerNames, page.id, page.metaPageId, page.metaPageName]
          .some(value => foldSearchText(value).includes(pageSearch));
      });
  const ownerlessPages = searchedPages.filter(pageNeedsOwner);
  const allFilteredPages = pageOwnerFilter === 'needs-owner' ? ownerlessPages : searchedPages;
  const hasPageFilters = !!pageSearch || pageOwnerFilter !== 'all';
  // Reset the reveal limit when the SEARCH changes (only then: keying on the result count let a
  // background Meta sync throw the user back to the first 50 rows after "Load more").
  const pagesFilterFingerprint = JSON.stringify([pageSearch, pageOwnerFilter]);
  if (pagesFilterFingerprint !== _pagesFilterFingerprint) {
    _pagesFilterFingerprint = pagesFilterFingerprint;
    _pagesShowLimit = PAGES_PAGE_SIZE;
  }
  const visiblePages = allFilteredPages.slice(0, _pagesShowLimit);
  const remainingPages = Math.max(0, allFilteredPages.length - visiblePages.length);
  // Pages repeat when a Meta import lands beside a hand-made row, or the same
  // name is typed two ways. Flag them so they can be resolved by hand.
  const duplicatePageGroups = findDuplicatePageGroups(allPages);
  const duplicatePageIds = new Set(duplicatePageGroups.flatMap(group => group.map(page => String(page.id))));
  const canSeePageAds = can('ads', 'view');
  const canSeePageFinancials = canSeePageAds
    && can('analytics', 'viewFinancials')
    && can('analytics', 'viewSensitive');
  // ONE ads+pages pass for the whole grid: getPageSpendSummary used to run two
  // full collection scans per card, so this screen was quadratic and (unlike
  // Receipts/Ads/Customers) is not paginated.
  const pageSpendIndex = canSeePageAds ? buildPageSpendIndex(state.pages, state.ads) : null;

  return `
    <div class="space-y-6 animate-fade-in-up">
      <div class="page-header${PAGE_MANUAL_CREATE_PAUSED ? ' has-note' : ''} flex flex-col items-stretch gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 class="text-3xl font-bold text-slate-800 dark:text-white">${t('pages')}</h1>
          <p id="pages-count" class="text-sm text-slate-500 mt-1">${isAr ? `${allFilteredPages.length}${hasPageFilters ? ` من ${allPages.length}` : ''} صفحة فيسبوك` : `${allFilteredPages.length}${hasPageFilters ? ` of ${allPages.length}` : ''} Facebook pages`}</p>
        </div>
        <div class="flex flex-col sm:flex-row gap-2 w-full sm:w-auto">
          <button type="button" onclick="showPageDuplicates('', this)" class="w-full sm:w-auto min-h-11 border ${duplicatePageGroups.length > 0 ? 'border-amber-300 bg-amber-50 text-amber-700 dark:border-amber-700 dark:bg-amber-900/20 dark:text-amber-300' : 'border-slate-200 bg-white/60 text-slate-600 dark:border-slate-700 dark:bg-slate-900/30 dark:text-slate-300'} px-4 py-2 rounded-xl font-bold flex items-center justify-center gap-2" aria-haspopup="dialog">
            <i data-lucide="copy" class="w-4 h-4"></i>
            <span>${isAr ? 'الصفحات المكررة' : 'Duplicate pages'}${duplicatePageGroups.length > 0 ? ` (${duplicatePageGroups.length})` : ''}</span>
          </button>
          ${PAGE_MANUAL_CREATE_PAUSED ? `<p class="workspace-paused"><i data-lucide="pause"></i><span>${isAr ? 'إضافة الصفحات موقوفة: الصفحات تأتي الآن من استيراد ميتا' : 'Add Page is paused: pages now come from the Meta import'}</span></p>` : `<button onclick="showPageModal()" class="btn-shine w-full sm:w-auto bg-blue-600 text-white px-4 py-2 rounded-xl font-bold flex items-center justify-center space-x-2">
            <i data-lucide="file-plus" class="w-4 h-4"></i>
            <span>${t('addPage')}</span>
          </button>`}
        </div>
      </div>

      <div class="smart-filter-panel glass-panel rounded-2xl p-4">
        <label for="page-search" class="sr-only">${isAr ? 'بحث في الصفحات' : 'Search pages'}</label>
        <div class="smart-search-field">
          <i data-lucide="search" class="h-5 w-5"></i>
          <input id="page-search" type="search" value="${Security.escapeHtml(state.pageSearch || '')}" oninput="onPageSearchInput(this.value)" placeholder="${isAr ? 'ابحث باسم الصفحة أو المالك أو التصنيف...' : 'Search by page, owner or category...'}" autocomplete="off" />
          ${state.pageSearch ? `<button type="button" onclick="state.pageSearch='';render()" aria-label="${isAr ? 'مسح البحث' : 'Clear search'}"><i data-lucide="x" class="h-4 w-4"></i></button>` : ''}
        </div>
        ${renderQuickTabs('page-quick-filters', isAr ? 'فلتر مالك الصفحة' : 'Page owner filter', pageOwnerFilter, [
          ['all', "applyPageOwnerFilter('all')", isAr ? 'الكل' : 'All', searchedPages.length],
          ['needs-owner', "applyPageOwnerFilter('needs-owner')", isAr ? 'يحتاج مالك' : 'Needs owner', ownerlessPages.length, 'warning']
        ])}
      </div>

      <div id="pages-grid" class="workspace-directory-grid">
        ${visiblePages.length === 0 ? `<div class="col-span-full glass-panel rounded-2xl p-12 text-center"><i data-lucide="${hasPageFilters ? 'search-x' : 'file-text'}" class="w-16 h-16 mx-auto text-slate-300 mb-4"></i><p class="text-slate-500">${pageOwnerFilter === 'needs-owner' && !pageSearch ? (isAr ? 'لا توجد صفحات تحتاج إلى مالك' : 'No pages need an owner') : pageSearch ? (isAr ? 'لا توجد صفحات تطابق البحث' : 'No pages match your search') : (isAr ? 'لا توجد صفحات بعد' : 'No pages yet')}</p></div>` : visiblePages.map((p) => {
          const linkedCustomers = getPageCustomerIds(p)
            .map(cid => customersById.get(String(cid)))
            .filter(Boolean);
          const isMetaImportedPage = !!String(p.metaPageId || '').trim();
          const needsPageOwner = pageNeedsOwner(p);
          // Page activity is only authoritative for accounts that can see all
          // ads. Money additionally needs the business financial permission.
          const pageStats = canSeePageAds ? getPageSpendSummary(p.id, pageSpendIndex) : null;
          const lastAdText = pageStats?.lastAdDate
            ? fmtDay(pageStats.lastAdDate)
            : (isAr ? 'أبداً' : 'Never');
          // Keep the card number stable while searching instead of renumbering
          // the only match as #1.
          const pageDisplayNum = pageDisplayNumberById.get(String(p.id)) || 0;
          
          const __pageCard = `
            <div class="glass-panel rounded-xl p-5 hover:scale-[1.02] transition-transform">
              <div class="flex justify-between items-start mb-4">
                <div class="flex-1">
                  <div class="flex items-center gap-2 mb-1">
                    <span class="px-2 py-0.5 rounded-md bg-amber-100 dark:bg-amber-900/50 text-amber-600 dark:text-amber-400 text-xs font-bold" dir="ltr">#${pageDisplayNum}</span>
                    ${isMetaImportedPage ? `<span class="px-2 py-0.5 rounded-md bg-blue-100 text-blue-700 dark:bg-blue-900/40 dark:text-blue-300 text-[10px] font-bold">Meta</span>` : ''}
                    ${needsPageOwner ? `<span class="px-2 py-0.5 rounded-md bg-amber-100 text-amber-700 dark:bg-amber-900/40 dark:text-amber-300 text-[10px] font-bold">${isAr ? 'يحتاج مالك' : 'Needs owner'}</span>` : ''}
                    ${duplicatePageIds.has(String(p.id)) ? `<button type="button" data-action="view-page-duplicates" data-page-id="${Security.escapeHtml(String(p.id))}" onclick="showPageDuplicates(this.dataset.pageId, this)" class="px-2 py-0.5 rounded-md bg-amber-100 text-amber-700 dark:bg-amber-900/40 dark:text-amber-300 text-[10px] font-bold inline-flex items-center gap-1 hover:bg-amber-200 dark:hover:bg-amber-900/60" aria-haspopup="dialog" title="${isAr ? 'توجد صفحة أخرى بنفس الاسم' : 'Another page has the same name'}"><i data-lucide="copy" class="w-3 h-3"></i>${isAr ? 'مكرر' : 'Duplicate'}</button>` : ''}
                  </div>
                  <h3 class="font-bold text-lg text-slate-800 dark:text-white flex items-center">
                    <i data-lucide="facebook" class="w-4 h-4 mr-2 text-blue-600"></i>
                    ${Security.escapeHtml(p.name || '')}
                  </h3>
                  <p class="text-sm text-slate-500 mt-1">${Security.escapeHtml(p.category || '')}</p>
                  <!-- The real Facebook Page ID, under the name and category.
                       The #N badge above is only Albayan's own card number, so
                       without this the card never showed which Facebook page it
                       actually is. Same small mono treatment as the ads table's
                       page cell, and select-all so one click copies it. -->
                  ${isMetaImportedPage ? `<p data-role="page-meta-id" class="mt-1 break-all select-all font-mono text-[11px] font-semibold text-slate-500 dark:text-slate-400" title="${isAr ? 'معرف صفحة فيسبوك' : 'Facebook Page ID'}">#${Security.escapeHtml(String(p.metaPageId || '').trim())}</p>` : ''}
                </div>
                <div class="flex space-x-1">
                  ${canSeePageAds ? `<button type="button" data-action="view-page-ads" data-page-id="${Security.escapeHtml(String(p.id))}" onclick="showPageAdsDialog(this.dataset.pageId, this)" class="text-indigo-600 hover:text-indigo-700 p-1" aria-haspopup="dialog" title="${isAr ? 'عرض إعلانات هذه الصفحة' : 'See the ads on this page'}">
                    <i data-lucide="megaphone" class="w-4 h-4"></i>
                  </button>` : ''}
                  ${can('pages', 'edit') ? `<button onclick="editPage('${p.id}')" class="text-blue-600 hover:text-blue-700 p-1" title="${t('edit')}">
                    <i data-lucide="edit" class="w-4 h-4"></i>
                  </button>` : ''}
                  ${can('pages', 'delete') ? `<button onclick="deletePage('${p.id}')" class="text-rose-600 hover:text-rose-700 p-1" title="${t('delete')}">
                    <i data-lucide="trash-2" class="w-4 h-4"></i>
                  </button>` : ''}
                </div>
              </div>

              <div class="space-y-2 border-t border-slate-200 dark:border-slate-700 pt-3">
                <!-- Owner(s) -->
                  <div>
                  <div class="text-xs font-medium text-slate-500 mb-1.5 flex items-center">
                    <i data-lucide="user" class="w-3 h-3 mr-1"></i>
                    ${isAr ? (linkedCustomers.length > 1 ? 'المالكون' : 'المالك') : `Owner${linkedCustomers.length > 1 ? 's' : ''}`}
                    </div>
                  ${linkedCustomers.length > 0 ? `
                    <div class="space-y-1">
                      ${linkedCustomers.slice(0, 2).map(c => `
                        <button type="button" onclick="goToCustomerById('${Security.escapeHtml(String(c.id))}')" class="text-sm text-slate-700 dark:text-slate-300 flex items-center space-x-2 hover:text-indigo-600 dark:hover:text-indigo-400 hover:underline text-left" title="${isAr ? 'فتح صفحة العميل' : 'Open customer'}">
                          <span class="w-1.5 h-1.5 bg-indigo-500 rounded-full"></span>
                          <span>${Security.escapeHtml(c.name || '')}</span>
                        </button>
                      `).join('')}
                      ${linkedCustomers.length > 2 ? `<div class="text-xs text-slate-500 ml-3.5">+${linkedCustomers.length - 2} ${isAr ? 'آخرون' : 'more'}</div>` : ''}
                    </div>
                  ` : `<div class="space-y-2 ml-4">
                    <div class="text-sm ${needsPageOwner ? 'text-amber-600 dark:text-amber-400 font-semibold' : 'text-slate-400'}">${isAr ? 'لا يوجد مالك' : 'No owner'}</div>
                    ${needsPageOwner && can('pages', 'edit') ? `<button type="button" onclick="editPage('${Security.escapeHtml(String(p.id))}')" class="inline-flex min-h-9 items-center gap-1.5 rounded-lg bg-amber-100 px-3 py-1.5 text-xs font-bold text-amber-800 hover:bg-amber-200 dark:bg-amber-900/30 dark:text-amber-200"><i data-lucide="user-plus" class="h-3.5 w-3.5"></i>${isAr ? 'ربط بعميل' : 'Assign owner'}</button>` : ''}
                  </div>`}
                  </div>

                <!-- Last Ad Time (requires full ads.view) -->
                  ${canSeePageAds ? `<div class="flex items-center space-x-2 text-xs">
                  <i data-lucide="clock" class="w-3 h-3 text-slate-400"></i>
                  <span class="text-slate-600 dark:text-slate-400">${isAr ? 'آخر إعلان' : 'Last ad'}: ${lastAdText}</span>
                  </div>` : ''}

                <!-- Stats -->
                <div class="mt-3 pt-3 border-t border-slate-200 dark:border-slate-700">
                  ${!canSeePageAds ? `
                    <div class="text-xs text-slate-400 flex items-center gap-1.5"><i data-lucide="lock" class="w-3 h-3"></i>${isAr ? 'نشاط الإعلانات محجوب' : 'Ad activity hidden'}</div>
                  ` : `
                    <div class="grid grid-cols-2 gap-3 text-xs">
                      <div>
                        <div class="text-slate-500 mb-1">${t('totalAds')}</div>
                        <div class="font-bold text-slate-700 dark:text-slate-300">${pageStats?.totalAds || 0}</div>
                      </div>
                      <div>
                        <div class="text-slate-500 mb-1">${isAr ? 'إجمالي الإنفاق' : 'Total Spend'}</div>
                        ${canSeePageFinancials ? `
                          <div class="font-bold text-emerald-600 dark:text-emerald-400">${fmtUsd((pageStats?.totalSpendUSD || 0))}</div>
                          <div class="text-[10px] text-emerald-600 dark:text-emerald-400">${fmtLyd((pageStats?.totalSpendLYD || 0))}</div>
                        ` : `<div class="text-slate-400 flex items-center gap-1"><i data-lucide="lock" class="w-3 h-3"></i>${isAr ? 'محجوب' : 'Hidden'}</div>`}
                      </div>
                    </div>
                  `}
                </div>
              </div>
            </div>
          `;
          return shellPageRow(p, __pageCard, { linkedCustomers, isMetaImportedPage, needsPageOwner, pageStats, canSeePageAds, canSeePageFinancials, pageDisplayNum });
        }).join('')}
        ${remainingPages > 0 ? `
          <div class="col-span-full flex justify-center py-2">
            <button onclick="loadMorePages()" class="px-6 py-3 glass-panel rounded-xl text-sm font-bold text-indigo-600 dark:text-indigo-400 hover:scale-105 transition-transform flex items-center gap-2">
              <i data-lucide="chevron-down" class="w-4 h-4"></i>
              <span>${isAr ? `عرض المزيد (${remainingPages} متبقي)` : `Load more (${remainingPages} remaining)`}</span>
            </button>
          </div>
        ` : ''}
      </div>
    </div>
  `;
}

let _adSearchTimer = null;
const ADS_PAGE_SIZE = 50;
let _adsShowLimit = ADS_PAGE_SIZE;
let _adsFilterFingerprint = '';

function loadMoreAds() {
  _adsShowLimit += ADS_PAGE_SIZE;
  updateAdsViewFiltered();
}

function completeMetaImportedAd(adId) {
  const ad = (state.ads || []).find(item => String(item.id) === String(adId));
  if (!ad) return;
  const page = (state.pages || []).find(item => String(item.id) === String(ad.pageId));
  if (page && getPageCustomerIds(page).length === 0) {
    const isAr = state.language === 'ar';
    showNotification(
      isAr ? 'اربط الصفحة بعميل أولاً' : 'Assign the page to a customer first',
      isAr
        ? 'اربط صفحة Meta بعميل أولاً، ثم أكمل الدفع والوصل في الإعلان.'
        : 'First assign the imported Meta page to a customer, then complete payment and receipt details in the ad.',
      'warning'
    );
    editPage(page.id);
    return;
  }
  editAd(ad.id);
}

function applyAdQuickFilter(mode) {
  state.adFilters = { status: 'all', payment: 'all', page: 'all' };
  if (mode === 'setup') state.adFilters.payment = 'pending_setup';
  if (mode === 'unpaid') state.adFilters.payment = 'not_paid';
  if (mode === 'stopped') state.adFilters.status = 'Stopped';
  render();
}

function updateAdFilter(type, value) {
  if (!state.adFilters) state.adFilters = {};
  state.adFilters[type] = value;
  // Dropdowns also affect quick-chip state and the active-filter badge outside
  // the table, so refresh the view to keep every indicator truthful.
  render();
}

function onAdSearchInput(value) {
  // Debounced ads search: keep the term in state and swap only the table, instead
  // of the old oninput="render()" which rebuilt the ENTIRE app (and the whole ads
  // table) synchronously on every keystroke.
  state.adSearch = Security.sanitizeInput(String(value || ''), { maxLength: 200 });
  if (_adSearchTimer) clearTimeout(_adSearchTimer);
  _adSearchTimer = setTimeout(() => {
    _adSearchTimer = null;
    updateAdsViewFiltered();
  }, 80);
}

function updateAdsViewFiltered() {
  swapViewParts('ads', renderAdsView, ['ads-table-container', 'ads-count', 'ad-quick-filters']);
}

function renderAdsView() {
  // id->record Maps built once: O(1) lookups per row and per search keystroke (getFilteredAds too).
  const customersById = new Map(state.customers.map(c => [c.id, c]));
  const receiptsById = new Map(getReceiptsVisibleToCurrentUser().map(r => [String(r.id), r]));
  const usersById = new Map(state.users.map(u => [String(u.id), u]));
  const visiblePages = getPagesVisibleToCurrentUser();
  // The row lookup also resolves deleted pages (same scope), so an ad on one keeps the page's name and
  // gets the "Deleted" mark below; the filter list and its reset keep live pages only.
  const pagesById = new Map(getRecordsVisibleToCurrentUser('pages', state.pages, { includeDeleted: true }).map(p => [p.id, p]));
  // A page merged or deleted (on any device) left its filter hiding every ad behind "All Pages".
  const pageFilter = String(state.adFilters?.page || 'all');
  if (pageFilter !== 'all' && !visiblePages.some(p => String(p.id) === pageFilter)) state.adFilters = { ...state.adFilters, page: 'all' };
  // Pairing a hand-made ad with its Meta twin scans every ad, so it is resolved
  // once per render pass instead of once per row (same shape as the deliveries
  // view's collection-target cache).
  if (typeof resetAdMergePairCache === 'function') resetAdMergePairCache();
  const adTabCounts = [0, 0, 0, 0];
  const allAds = getFilteredAds(customersById, adTabCounts);
  const adF = state.adFilters || {};
  const isAr = state.language === 'ar';
  const adReceiptFilter = String(state.adReceiptFilter || '').trim();
  const activeReceipt = adReceiptFilter ? receiptsById.get(adReceiptFilter) : null;
  const activeReceiptLabel = Security.escapeHtml(String(
    activeReceipt?.finalReceiptNo || activeReceipt?.serialNumber || activeReceipt?.tempReceiptNo || (isAr ? 'الوصل المحدد' : 'Selected receipt')
  ));
  const canSearchAdContacts = can('customers', 'viewContacts');
  const adAdvancedFilterCount = [
    (adF.status || 'all') !== 'all',
    (adF.payment || 'all') !== 'all',
    (adF.page || 'all') !== 'all'
  ].filter(Boolean).length;
  const adAdvancedFiltersOpen = isWorkspaceFilterPanelExpanded('ads');
  const adQuickMode = adF.payment === 'pending_setup' ? 'setup' : (adF.payment === 'not_paid' ? 'unpaid' : (adF.status === 'Stopped' ? 'stopped' : (adAdvancedFilterCount ? 'custom' : 'all')));
  const adsFiltered = adAdvancedFilterCount > 0 || !!String(state.adSearch || '').trim();
  const adFilterFingerprint = JSON.stringify([adReceiptFilter, state.adSearch, adF.status || 'all', adF.payment || 'all', adF.page || 'all']);
  if (adFilterFingerprint !== _adsFilterFingerprint) {
    _adsFilterFingerprint = adFilterFingerprint;
    _adsShowLimit = ADS_PAGE_SIZE;
  }
  const visibleAds = allAds.slice(0, _adsShowLimit);
  const remainingAds = allAds.length - visibleAds.length;
  // Up to 900 px each ad is a card: every action is a worded button there, with no menu to open.
  const adsAsCards = typeof matchMedia === 'function' && matchMedia('(max-width: 900px)').matches;

  return `
    <div class="space-y-6 animate-fade-in-up">
      <div class="flex flex-col md:flex-row justify-between items-start md:items-center gap-4">
        <div>
          <h1 class="text-3xl font-bold text-slate-800 dark:text-white">${t('ads')}</h1>
          <p id="ads-count" class="text-sm text-slate-500 mt-1">${isAr ? `${allAds.length} إجمالي الإعلانات` : `${allAds.length} total ads`}</p>
        </div>
        <div class="flex flex-wrap gap-2">
          ${renderMetaInsightsHeaderButton(isAr)}
          ${renderMetaAdsHeaderButton(isAr)}
          <button type="button" onclick="showAdModal()" class="btn-shine bg-indigo-600 text-white px-4 py-2 rounded-xl font-bold flex items-center gap-2">
            <i data-lucide="plus" class="w-4 h-4"></i>
            <span>${t('addAd')}</span>
          </button>
          ${isPackagedMobileApp() ? '' : `<button type="button" onclick="printCurrentPage()" class="btn-shine bg-slate-600 text-white px-3 py-2 rounded-xl" aria-label="${isAr ? 'طباعة الإعلانات' : 'Print ads'}" title="${isAr ? 'طباعة الإعلانات' : 'Print ads'}">
            <i data-lucide="printer" class="w-4 h-4"></i>
          </button>`}
        </div>
      </div>

      <div class="smart-filter-panel glass-panel rounded-2xl p-4">
        <div class="smart-filter-primary">
          <div class="smart-search-field">
            <label for="ad-search" class="sr-only">${isAr ? 'بحث في الإعلانات' : 'Search ads'}</label>
            <i data-lucide="search" class="h-5 w-5"></i>
            <input type="search" id="ad-search" placeholder="${isAr ? (canSearchAdContacts ? 'ابحث بالعميل أو الهاتف أو الرقم أو الصفحة أو Meta...' : 'ابحث بالعميل أو الرقم أو الصفحة أو Meta...') : (canSearchAdContacts ? 'Search customer, phone, serial, page or Meta...' : 'Search customer, serial, page or Meta...')}" value="${Security.escapeHtml(state.adSearch || '')}" oninput="onAdSearchInput(this.value)" autocomplete="off" />
          </div>
          ${renderQuickTabs('ad-quick-filters', isAr ? 'فلاتر إعلانات سريعة' : 'Quick ad filters', adQuickMode, [
            ['all', "applyAdQuickFilter('all')", isAr ? 'الكل' : 'All', adTabCounts[0]],
            ['setup', "applyAdQuickFilter('setup')", isAr ? 'يحتاج إكمال' : 'Needs setup', adTabCounts[1], 'warning'],
            ['unpaid', "applyAdQuickFilter('unpaid')", isAr ? 'غير مدفوع' : 'Unpaid', adTabCounts[2], 'danger'],
            ['stopped', "applyAdQuickFilter('stopped')", isAr ? 'متوقف' : 'Stopped', adTabCounts[3], 'warning']
          ])}
          ${renderWorkspaceFilterToggle('ads', adAdvancedFilterCount)}
          <details class="frame-menu row-menu ads-columns">
            <summary><i data-lucide="columns-3"></i>${isAr ? 'الأعمدة' : 'Columns'}</summary>
            <div class="frame-menu-list">${[['adsLocal', isAr ? 'المبلغ بالدينار في عمود خاص' : 'Dinar amount in its own column'], ['adsSerial', isAr ? 'الرقم التسلسلي في عمود خاص' : 'Serial in its own column']].map(([key, words]) => `<label><input type="checkbox" onchange="toggleWorkspaceFilterPanel('${key}')"${isWorkspaceFilterPanelExpanded(key) ? ' checked' : ''}><span>${words}</span></label>`).join('')}</div>
          </details>
        </div>
        ${adReceiptFilter ? `<div id="ad-receipt-link-filter" role="status" class="mt-3 flex flex-col gap-2 rounded-xl border border-indigo-200 bg-indigo-50 p-3 text-sm text-indigo-800 dark:border-indigo-800 dark:bg-indigo-900/20 dark:text-indigo-200 sm:flex-row sm:items-center sm:justify-between">
          <span class="inline-flex items-center gap-2 font-medium"><i data-lucide="receipt" class="h-4 w-4"></i>${isAr ? 'الإعلانات المرتبطة بالوصل' : 'Ads linked to receipt'} <strong dir="ltr">#${activeReceiptLabel}</strong></span>
          <button type="button" onclick="clearAdReceiptFilter()" class="min-h-11 inline-flex items-center justify-center gap-1 rounded-lg px-3 font-bold text-indigo-700 hover:bg-indigo-100 focus:outline-none focus:ring-2 focus:ring-indigo-500 dark:text-indigo-200 dark:hover:bg-indigo-900/50" aria-label="${isAr ? 'إزالة فلتر الوصل' : 'Remove receipt filter'}"><i data-lucide="x" class="h-4 w-4"></i>${isAr ? 'عرض كل الإعلانات' : 'Show all ads'}</button>
        </div>` : ''}
        <div id="ads-advanced-filters" class="workspace-advanced-panel ${adAdvancedFiltersOpen ? '' : 'hidden'}" aria-hidden="${adAdvancedFiltersOpen ? 'false' : 'true'}">
          <div class="ad-filter-controls workspace-filter-grid">
          <select${adQuickMode === 'stopped' ? ' data-quick' : ''} aria-label="${t('status')}" onchange="updateAdFilter('status', this.value)" class="glass-input px-3 py-2 rounded-lg text-sm">
            <option value="all" ${(adF.status || 'all') === 'all' ? 'selected' : ''}>${isAr ? 'كل الحالات' : 'All Status'}</option>
            ${AD_STATUSES.map(s => `<option value="${s}" ${adF.status === s ? 'selected' : ''}>${trStatus(s)}</option>`).join('')}
          </select>
          <select${adQuickMode === 'setup' || adQuickMode === 'unpaid' ? ' data-quick' : ''} aria-label="${isAr ? 'الدفع' : 'Payment'}" onchange="updateAdFilter('payment', this.value)" class="glass-input px-3 py-2 rounded-lg text-sm">
            <option value="all" ${(adF.payment || 'all') === 'all' ? 'selected' : ''}>${isAr ? 'كل طرق الدفع' : 'All Payments'}</option>
            <option value="pending_setup" ${adF.payment === 'pending_setup' ? 'selected' : ''}>${isAr ? 'يحتاج إكمال' : 'Needs setup'}</option>
            <option value="paid" ${adF.payment === 'paid' ? 'selected' : ''}>${isAr ? 'مدفوع' : 'Paid'}</option>
            <option value="not_paid" ${adF.payment === 'not_paid' ? 'selected' : ''}>${isAr ? 'غير مدفوع' : 'Not Paid'}</option>
            <option value="wont_pay" ${adF.payment === 'wont_pay' ? 'selected' : ''}>${isAr ? 'لن يدفع' : "Won't Pay"}</option>
          </select>
          <select aria-label="${isAr ? 'الصفحة' : 'Page'}" onchange="updateAdFilter('page', this.value)" class="glass-input px-3 py-2 rounded-lg text-sm max-w-[180px]">
            <option value="all" ${(adF.page || 'all') === 'all' ? 'selected' : ''}>${isAr ? 'كل الصفحات' : 'All Pages'}</option>
            ${visiblePages.map(p => `<option value="${Security.escapeHtml(p.id)}" ${adF.page === p.id ? 'selected' : ''}>${Security.escapeHtml(p.name || '')}</option>`).join('')}
          </select>
          </div>
        </div>
      </div>

      <div id="ads-table-container" class="ads-table-container glass-panel rounded-2xl p-6 overflow-x-auto">
        ${allAds.length === 0 ? `<div class="text-center py-12"><i data-lucide="inbox" class="w-16 h-16 mx-auto text-slate-300 mb-4"></i><p class="text-slate-500">${adReceiptFilter ? (isAr ? 'لا توجد إعلانات مرتبطة بهذا الوصل' : 'No ads are linked to this receipt') : adsFiltered ? (isAr ? 'لا توجد إعلانات تطابق الفلاتر' : 'No ads match your filters') : (isAr ? 'لا توجد إعلانات بعد' : 'No ads yet')}</p>${!adReceiptFilter && adsFiltered ? `<button type="button" onclick="state.adSearch='';applyAdQuickFilter('all')" class="mt-4 text-purple-600 hover:text-purple-700 font-medium">${isAr ? 'مسح كل الفلاتر' : 'Clear all filters'}</button>` : ''}</div>` : `
          <table class="ads-summary-table mobile-card-table w-full text-sm${isWorkspaceFilterPanelExpanded('adsLocal') ? ' ads-own-local' : ''}${isWorkspaceFilterPanelExpanded('adsSerial') ? ' ads-own-serial' : ''}">
            <colgroup>
              <col class="ads-col-customer">
              <col class="ads-col-page">
              <col class="ads-col-amount">
              <col class="ads-col-local">
              <col class="ads-col-payment">
              <col class="ads-col-status">
              <col class="ads-col-delivery">
              <col class="ads-col-serial">
              <col class="ads-col-date">
              <col class="ads-col-actions">
            </colgroup>
            <thead>
              <tr class="border-b-2 border-indigo-200 dark:border-indigo-800">
                <th class="text-left py-3 px-2">${isAr ? 'الإعلان / العميل' : 'Ad / Customer'}</th>
                <th class="text-left py-3 px-2">${isAr ? 'الصفحة' : 'Page'}</th>
                <th class="text-left py-3 px-2">${isAr ? 'المبلغ' : 'Amount'}</th>
                <th class="text-left py-3 px-2 ads-cell-local" title="${isAr ? 'بالعملة المحلية' : 'Local currency'}">${isAr ? 'بالدينار' : 'Local'}</th>
                <th class="text-left py-3 px-2">${isAr ? 'الدفع' : 'Payment'}</th>
                <th class="text-left py-3 px-2">${isAr ? 'الحالة' : 'Status'}</th>
                <th class="text-left py-3 px-2">${isAr ? 'التوصيل' : 'Delivery'}</th>
                <th class="text-left py-3 px-2 ads-cell-serial" title="${isAr ? 'الرقم التسلسلي' : 'Serial number'}">${isAr ? 'الرقم' : 'Serial'}</th>
                <th class="text-left py-3 px-2">${isAr ? 'التاريخ' : 'Date'}</th>
                <th class="text-left py-3 px-2">${isAr ? 'إجراءات' : 'Actions'}</th>
              </tr>
            </thead>
            <tbody>
              ${visibleAds.map((ad, idx) => {
                const customer = customersById.get(ad.customerId);
                // Gate Edit/Delete to match editAd/deleteAd (canActOnRecord on
                // ad.creatorId) so view-only roles don't see dead buttons.
                const canEditThisAd = canActOnRecord('ads', 'edit', ad.createdBy || ad.creatorId);
                const canDeleteThisAd = canActOnRecord('ads', 'delete', ad.creatorId);
                const adPhotoCount = getAdPhotoCount(ad);
                const paymentState = getAdPaymentState(ad);
                const needsSetup = isMetaAdSetupPending(ad);
                const isAdPaid = !needsSetup && paymentState === 'paid';
                const amountColorClass = needsSetup
                  ? 'text-amber-600 dark:text-amber-400'
                  : isAdPaid
                  ? 'text-emerald-600 dark:text-emerald-400'
                  : 'text-rose-600 dark:text-rose-400';
                // createdBy (legacy creatorId); the name survives account deletion.
                const creatorName = Security.escapeHtml(String(resolveCreatorDisplayName(ad, isAr)));
                // An imported ad is "created by" the automation, so name the
                // person who actually did the setup. Hidden when it would only
                // repeat the creator.
                const completedByRaw = String(getAdCompletedByName(ad) || '');
                const completedByName = completedByRaw && completedByRaw !== String(resolveCreatorDisplayName(ad, isAr))
                  ? Security.escapeHtml(completedByRaw)
                  : '';
                // A deleted page keeps its name on its ads, but the row is marked: a NEW page may reuse the name.
                const adPage = ad.pageId ? pagesById.get(ad.pageId) : null;
                const adPageDeleted = !!(adPage && adPage._deleted);
                // For ads linked to delivery receipts, get delivery status from the receipt (source of truth)
                const linkedReceipt = ad.linkedDeliveryReceiptId ? receiptsById.get(ad.linkedDeliveryReceiptId) : null;
                const effectiveDeliveryStatus = linkedReceipt ? (linkedReceipt.deliveryStatus || 'Needs Delivery') : (ad.deliveryStatus || 'Office');
                const effectiveDeliveryPersonId = linkedReceipt ? linkedReceipt.deliveryPersonId : ad.deliveryPersonId;
                const deliveryPerson = effectiveDeliveryPersonId ? usersById.get(String(effectiveDeliveryPersonId)) : null;
                const isLinkedToDeliveryReceipt = !!linkedReceipt;
                // Use consistent exchange rate calculation
                const receiptExchangeRate = getAdSpendExchangeRate(ad);
                const adAmountLocalForDisplay = (Number(ad.amountUSD) || 0) * receiptExchangeRate;
                // Display number: total - index (so first item = highest number)
                const adDisplayNum = allAds.length - idx;
                // All receipts linked to this ad (delivery + funding), deduped —
                // used for the Serial fallback AND the Payment method display.
                const adReceiptIds = getAdLinkedReceiptIds(ad);
                // Serial: the ad's own, else its linked receipts' numbers (D#/final no, funding serials).
                const _rcptNo = (rc) => rc ? String(rc.serialNumber || rc.finalReceiptNo || rc.tempReceiptNo || (rc.receiptType === 'TRANSFER_IN' ? (state.language === 'ar' ? 'تحويل' : 'TRF') : '')).trim() : '';
                let serialDisplay = String(ad.serialNumber || '').trim();
                if (!serialDisplay) {
                  const serialNos = [...new Set(
                    adReceiptIds.map(id => _rcptNo(receiptsById.get(id))).filter(Boolean)
                  )];
                  serialDisplay = serialNos.slice(0, 3).join(', ') + (serialNos.length > 3 ? ` +${serialNos.length - 3}` : '');
                }
                // Methods: the ad's own (a paid ad stores '') plus its receipts' real split methods;
                // 'Split Payment' is only a container label.
                const _methods = new Set();
                if (ad.paymentMethod) _methods.add(String(ad.paymentMethod));
                adReceiptIds.forEach(id => {
                  const rc = receiptsById.get(id);
                  if (!rc) return;
                  if (Array.isArray(rc.payments) && rc.payments.length) {
                    rc.payments.forEach(p => { if (p && p.method) _methods.add(String(p.method)); });
                  } else if (rc.paymentMethod) {
                    _methods.add(String(rc.paymentMethod));
                  }
                });
                if (_methods.size > 1) _methods.delete('Split Payment');
                const paymentMethods = [..._methods];
                // Built first: the page avatar needs to know whether a photo tile sits beside it.
                const adPrimaryTile = shellAdMedia(ad, isAr);
                const adPageAvatarTile = renderAdPageAvatar(ad, adPage, isAr, !!adPrimaryTile);
                const visibleLinkedReceiptIds = canOpenWorkspaceView('receipts')
                  ? adReceiptIds.filter(id => receiptsById.has(String(id))) : [];
                const adId = Security.escapeHtml(String(ad.id || ''));
                const adOpen = shellRowIsOpen('ads', String(ad.id || ''));
                const adMoreId = shellRowDomId('ads', String(ad.id || ''), 'more');
                const adEdits = getAdEditHistoryCount(ad);
                return `
                  ${shellAdSummaryRow(ad, { customer, adPage, adDisplayNum, needsSetup, isAdPaid, deliveryPerson })}
                  <tr ${shellTableDetailAttrs('ads', String(ad.id || ''))} class="border-b border-slate-200 dark:border-slate-800 hover:bg-slate-50 dark:hover:bg-slate-800/50 ${adOpen ? 'is-open' : ''}">
                    <td class="py-3 px-2" data-label="${isAr ? 'الإعلان / العميل' : 'Ad / Customer'}">
                      <div class="ad-primary-summary">
                        ${adPageAvatarTile}
                        ${adPrimaryTile}
                        <div class="min-w-0 flex-1">
                          <div class="break-words font-medium"><bdi>#${adDisplayNum}</bdi> - ${Security.escapeHtml(customer?.name || ad.customerName || (needsSetup ? (ad.metaAdName || (isAr ? 'إعلان Meta جديد' : 'New Meta ad')) : (isAr ? 'غير معروف' : 'Unknown')))}</div>
                          ${needsSetup ? `<div class="mt-1 inline-flex items-center gap-1 rounded-full bg-amber-100 px-2 py-0.5 text-[10px] font-bold text-amber-800 dark:bg-amber-900/40 dark:text-amber-200"><i data-lucide="wand-sparkles" class="h-3 w-3"></i>${isAr ? 'يحتاج العميل والدفع والوصل' : 'Needs customer, payment and receipt'}</div>` : ''}
                          ${ad.phoneNumber ? `<div class="text-xs text-slate-500">${phoneLtrHtml(ad.phoneNumber)}</div>` : ''}
                        </div>
                      </div>
                      <!-- Who touched this ad, on its OWN full-width row under the
                           photo tiles. Beside them it only had ~110px, so the two
                           lines were forced to overflow the 13% column and painted
                           on top of the Page cell; the "Completed by" name ended up
                           readable only in its hover tooltip. As chips down here
                           they use the whole cell and wrap instead of colliding. -->
                      <div class="ad-primary-people">
                        <span data-role="ad-creator" class="ad-person-chip ad-person-chip--creator" title="${isAr ? 'أنشأ هذا الإعلان' : 'Created this ad'}">
                          <i data-lucide="user" class="h-3 w-3 shrink-0"></i>
                          <span>${isAr ? 'تم الإنشاء بواسطة' : 'Created by'}: <span class="font-semibold text-slate-700 dark:text-slate-200">${creatorName}</span></span>
                        </span>
                        ${completedByName ? `<span data-role="ad-completed-by" class="ad-person-chip ad-person-chip--completed" title="${isAr ? 'الشخص الذي أكمل بيانات الإعلان' : 'The person who completed this ad'}">
                          <i data-lucide="clipboard-check" class="h-3 w-3 shrink-0"></i>
                          <span>${isAr ? 'أكمله' : 'Completed by'}: <span class="font-semibold">${completedByName}</span></span>
                        </span>` : ''}
                      </div>
                    </td>
                    <td class="py-3 px-2" data-label="${isAr ? 'الصفحة' : 'Page'}">
                      ${renderMetaAdPageSummary(ad, adPage, adPageDeleted, isAr)}
                    </td>
                    <td class="py-3 px-2 font-bold ${amountColorClass}" data-label="${isAr ? 'المبلغ' : 'Amount'}" data-payment-state="${needsSetup ? 'pending-setup' : (isAdPaid ? 'paid' : 'unpaid')}" title="${needsSetup ? (isAr ? 'لم يتم إدخال المبلغ بعد' : 'Amount has not been entered yet') : (isAdPaid ? (isAr ? 'مبلغ مدفوع' : 'Paid amount') : (isAr ? 'دين غير مدفوع على العميل' : 'Unpaid customer debt'))}">
                      <span>${needsSetup ? (isAr ? 'غير محدد' : 'Not set') : fmtUsd(ad.amountUSD)}</span>
                      ${needsSetup ? `<span class="text-[10px] font-semibold mt-0.5">${isAr ? 'لا يوجد دين بعد' : 'No debt yet'}</span>` : (!isAdPaid ? `<span class="text-[10px] font-semibold mt-0.5">${isAr ? 'دين غير مدفوع' : 'Unpaid debt'}</span>` : '')}
                      ${needsSetup ? '' : `<small class="ads-under-amount"><bdi>${fmtLyd(adAmountLocalForDisplay)}</bdi> <span>· ${isAr ? 'السعر' : 'rate'} ${fmt2(receiptExchangeRate ?? ad.exchangeRate)}</span></small>`}
                      ${renderMetaAdBudgetSummary(ad, isAr)}
                    </td>
                    <td class="py-3 px-2 font-medium ${amountColorClass} ads-cell-local" data-label="${isAr ? 'بالدينار' : 'Local'}">
                      <div>${needsSetup ? (isAr ? 'غير محدد' : 'Not set') : `<bdi>${fmtLyd(adAmountLocalForDisplay)}</bdi>`}</div>
                      ${needsSetup ? '' : `<div class="mt-1 text-[10px] font-normal text-slate-500 dark:text-slate-400">${isAr ? 'السعر' : 'Rate'}: ${receiptExchangeRate?.toFixed(2) || ad.exchangeRate?.toFixed(2) || '0.00'}</div>`}
                    </td>
                    <td class="py-3 px-2" data-label="${isAr ? 'الدفع' : 'Payment'}">
                      ${needsSetup ? `<span class="inline-flex items-center gap-1 rounded-lg bg-amber-100 px-2 py-1 text-xs font-bold text-amber-800 dark:bg-amber-900/40 dark:text-amber-200"><i data-lucide="clock-3" class="h-3.5 w-3.5"></i>${isAr ? 'غير محدد' : 'Not set'}</span>` : (paymentMethods.length ? `
                        <div class="flex flex-wrap gap-1">
                          ${paymentMethods.slice(0, 3).map(m => `<span class="payment-badge text-xs">${Security.escapeHtml(trMethod(m))}</span>`).join('')}
                          ${paymentMethods.length > 3 ? `<span class="text-xs text-slate-500" title="${Security.escapeHtml(paymentMethods.slice(3).map(m => trMethod(m)).join(', '))}">+${paymentMethods.length - 3}</span>` : ''}
                        </div>
                      ` : '<span class="text-xs text-slate-400">-</span>')}
                    </td>
                    <td class="py-3 px-2" data-label="${isAr ? 'الحالة' : 'Status'}">
                      <!-- Read-only badge (user request): status changes only via the
                           Actions buttons. The old inline dropdown also let "Stopped"
                           be set WITHOUT the stop-ad money flow, skipping the return
                           of unspent funds to receipts. -->
                      <span class="inline-flex px-2.5 py-1 rounded-full text-xs font-bold ${({
                        'Pending': 'bg-amber-100 text-amber-700 dark:bg-amber-900/30 dark:text-amber-300',
                        'Paused': 'bg-slate-200 text-slate-700 dark:bg-slate-700 dark:text-slate-300',
                        'Completed': 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-300',
                        'Canceled': 'bg-rose-100 text-rose-700 dark:bg-rose-900/30 dark:text-rose-300',
                        'Lost': 'bg-rose-100 text-rose-700 dark:bg-rose-900/30 dark:text-rose-300',
                        'Stopped': 'bg-blue-100 text-blue-700 dark:bg-blue-900/30 dark:text-blue-300'
                      })[ad.status] || 'bg-slate-100 text-slate-700 dark:bg-slate-700 dark:text-slate-300'}">${Security.escapeHtml(trStatus(ad.status || 'Active'))}</span>
                      ${needsSetup ? `<div class="mt-1 text-xs font-bold text-amber-600 dark:text-amber-400">${isAr ? 'يحتاج إكمال' : 'Needs setup'}</div>` : (isAdPaid ? `<div class="text-xs text-emerald-600 mt-1">✓ ${isAr ? 'مدفوع' : 'Paid'}</div>` : '')}
                      ${ad.status === 'Stopped' && ad.spentUSD !== undefined ? `
                        <div class="text-xs mt-1 space-y-0.5">
                          <div class="text-orange-600">${isAr ? 'المصروف' : 'Spent'}: ${fmtUsd((Number(ad.spentUSD) || 0))}</div>
                          <div class="text-emerald-600">${isAr ? 'المتبقي' : 'Remaining'}: ${fmtUsd(((ad.amountUSD || 0) - (Number(ad.spentUSD) || 0)))}</div>
                        </div>
                      ` : ''}
                      ${renderMetaAdStatusSummary(ad, isAr)}
                    </td>
                    <td class="py-3 px-2" data-label="${isAr ? 'التوصيل' : 'Delivery'}">
                      <!-- Read-only (user request, same as Status): delivery
                           changes happen via the Deliveries page / delivery
                           dashboard flows, not inline in this table. -->
                      <div class="inline-block px-2 py-1 rounded-lg text-xs delivery-${Security.escapeHtml(String(effectiveDeliveryStatus || '').toLowerCase().replace(' ', ''))} bg-slate-100 dark:bg-slate-700">
                        ${trStatus(effectiveDeliveryStatus)}
                        ${isLinkedToDeliveryReceipt ? `<div class="text-[10px] text-slate-400 mt-0.5">${isAr ? 'عبر وصل' : 'via Receipt'}</div>` : ''}
                      </div>
                      ${deliveryPerson ? `<div class="text-xs text-slate-500 mt-1">${Security.escapeHtml(deliveryPerson.name || '')}</div>` : ''}
                    </td>
                    <td class="py-3 px-2 ads-cell-serial" data-label="${isAr ? 'الرقم' : 'Serial'}">
                      ${serialDisplay ? `<span class="font-mono text-xs">${Security.escapeHtml(serialDisplay)}</span>` : '-'}
                    </td>
                    <td class="py-3 px-2 text-xs ads-cell-date" data-label="${isAr ? 'التاريخ' : 'Date'}">
                      <div class="text-slate-500">${(() => { const d = new Date(ad.startDate); return isNaN(d) ? '-' : fmtDay(d); })()}</div>
                      ${(() => {
                        // End date (+extra time) and, when topped up, the date
                        // of the latest top-up — visible without opening the ad.
                        const e = new Date(ad.endDate);
                        const endLine = !isNaN(e) && ad.endDate
                          ? `<div class="text-slate-700 dark:text-slate-300 font-medium">${isAr ? 'الانتهاء' : 'End'}: <span class="ads-date">${fmtDay(e)}</span>${(parseFloat(ad.extraTimeMinutes) || 0) > 0 ? ` <span class="text-amber-600">+${ad.extraTimeMinutes}${isAr ? 'د' : 'm'}</span>` : ''}</div>`
                          : '';
                        const ups = Array.isArray(ad.topUps) ? ad.topUps : [];
                        let upLine = '';
                        if (ups.length) {
                          const lastDate = ups.map(t => t && t.date).filter(Boolean).sort().slice(-1)[0];
                          const ld = lastDate ? new Date(lastDate) : null;
                          const when = ld && !isNaN(ld) ? `: ${fmtDay(ld)}` : '';
                          upLine = `<div class="text-emerald-600 dark:text-emerald-400 font-medium" title="${isAr ? `${ups.length} عملية شحن، الإجمالي $` : `${ups.length} top-up(s), total $`}${ups.reduce((s, t) => s + (parseFloat(t && t.amount) || 0), 0).toFixed(2)}">&#8593; ${isAr ? 'تم الشحن' : 'Topped up'}${when}</div>`;
                        }
                        return endLine + upLine;
                      })()}
                      ${renderMetaAdScheduleSummary(ad, isAr)}
                      ${!ad.metaAdId && Number.isFinite(Number(ad.days)) && Number(ad.days) > 0 ? `<div>${isAr ? 'المدة' : 'Duration'}: ${Security.escapeHtml(String(ad.days))} ${isAr ? 'يوم' : 'days'}</div>` : ''}
                      ${serialDisplay ? `<div class="ads-under-date">${isAr ? 'الرقم' : 'Serial'} <span class="font-mono">${Security.escapeHtml(serialDisplay)}</span></div>` : ''}
                    </td>
                    <td class="py-3 px-2" data-label="${isAr ? 'إجراءات' : 'Actions'}">
                      <div class="ads-table-actions">
                      ${visibleLinkedReceiptIds.length ? `<div class="ads-linked-receipts">${visibleLinkedReceiptIds.map(id => `<button type="button" data-action="view-ad-receipt" data-receipt-id="${Security.escapeHtml(String(id))}" onclick="openReceiptRecord(this.dataset.receiptId)"><i data-lucide="arrow-up-right" class="w-3.5 h-3.5" aria-hidden="true"></i><span>${isAr ? 'وصل' : 'Receipt'} <bdi>#${Security.escapeHtml(_rcptNo(receiptsById.get(String(id))) || String(id))}</bdi></span></button>`).join('')}</div>` : ''}
                        ${needsSetup && canEditThisAd ? `<button type="button" onclick="completeMetaImportedAd('${Security.escapeHtml(String(ad.id))}')" class="ads-row-step" title="${isAr ? 'إكمال العميل والدفع والوصل' : 'Complete customer, payment and receipt details'}"><i data-lucide="clipboard-check"></i><span>${isAr ? 'إكمال' : 'Complete'}</span></button>` : ''}
                        <button type="button" id="${adMoreId}" class="ads-row-details" aria-expanded="${adOpen}" onclick="shellToggleRow('ads', '${adId}'); document.getElementById('${adMoreId}')?.focus()">${isAr ? 'التفاصيل' : 'Details'}</button>
                        <details class="${adsAsCards ? 'row-actions' : 'frame-menu row-menu'}"${adsAsCards ? ' open' : ''}>
                          <summary>${isAr ? 'المزيد' : 'More'}<i data-lucide="chevron-down"></i></summary>
                          <div class="frame-menu-list">
                        ${!needsSetup && _isAdToppable(ad) && (!isServerModeEnabled() || isAdPaid) ? `<button type="button" onclick="manageTopUps('${ad.id}')"><i data-lucide="trending-up"></i><span>${isAr ? 'عمليات الشحن' : 'Top-ups'}${ad.topUps && ad.topUps.length > 0 ? ` (${ad.topUps.length})` : ''}</span></button>` : ''}
                        ${!needsSetup ? `<button type="button" onclick="manageRefund('${ad.id}')"><i data-lucide="arrow-left-circle"></i><span>${isAr ? 'استرجاع' : 'Refund'}${ad.refundType && ad.refundType !== 'None' ? (isAr ? ' (مسجّل)' : ' (recorded)') : ''}</span></button>` : ''}
                        ${isAdReconciliationEligible(ad) && canActOnRecord('ads', 'stopAd', ad.creatorId) ? `<button type="button" onclick="stopAd('${ad.id}')"><i data-lucide="square"></i><span>${ad.status === 'Stopped' ? (isAr ? 'تعديل تفاصيل الإيقاف' : 'Edit Stop Details') : (isAr ? 'إيقاف الإعلان' : 'Stop Ad')}</span></button>` : ''}
                        ${canEditThisAd ? `<button type="button" onclick="editAd('${ad.id}')"><i data-lucide="edit"></i><span>${t('edit')}</span></button>` : ''}
                        ${adEdits ? `<button type="button" onclick="showAdEditHistory('${ad.id}')"><i data-lucide="history"></i><span>${isAr ? `سجل التعديلات (${adEdits})` : `History (${adEdits})`}</span></button>` : ''}
                        ${can('ads', 'viewPhotos') && adPhotoCount > 0 ? `<button type="button" data-action="view-ad-photos" data-ad-id="${adId}" onclick="openAdPhotoViewer(this.dataset.adId, 0, this)" class="ad-photo-view-button"><i data-lucide="images"></i><span data-photo-loading-label>${isAr ? `عرض الصور (${adPhotoCount})` : `View Photos (${adPhotoCount})`}</span></button>` : ''}
                        ${canEditThisAd && can('ads', 'viewPhotos') && adPhotoCount > 1 ? `<button type="button" data-action="choose-ad-main-photo" data-ad-id="${adId}" onclick="openAdPrimaryPhotoPicker(this.dataset.adId, this)" title="${isAr ? 'اختيار الصورة الرئيسية التي تظهر خارج الإعلان' : 'Choose the main photo shown outside the ad'}"><i data-lucide="image-up"></i><span>${isAr ? 'الصورة الرئيسية' : 'Main photo'}</span></button>` : ''}
                        ${renderMetaAdActionButton(ad, isAr)}
                        ${typeof renderAdMergeActionButton === 'function' ? renderAdMergeActionButton(ad, isAr) : ''}
                        ${canDeleteThisAd ? `<button type="button" onclick="deleteAd('${ad.id}')" class="frame-danger"><i data-lucide="trash-2"></i><span>${t('delete')}</span></button>` : ''}
                          </div>
                        </details>
                      </div>
                    </td>
                  </tr>
                `;
              }).join('')}
            </tbody>
          </table>
          ${remainingAds > 0 ? `
            <div class="flex justify-center border-t border-slate-200 px-3 pt-5 dark:border-slate-700">
              <button type="button" onclick="loadMoreAds()" class="workspace-load-more"><i data-lucide="chevron-down" class="h-4 w-4"></i>${isAr ? `عرض المزيد (${remainingAds} متبقي)` : `Load more (${remainingAds} remaining)`}</button>
            </div>
          ` : ''}
        `}
      </div>
    </div>
  `;
}

const DELIVERIES_PAGE_SIZE = 30;
let _deliveriesShowLimit = DELIVERIES_PAGE_SIZE;
let _deliveriesFilterFingerprint = '';
let _deliverySearchTimer = null;

function loadMoreDeliveries() {
  _deliveriesShowLimit += DELIVERIES_PAGE_SIZE;
  render();
}

// Per-render memo of getReceiptCollectionTarget (a legacy zero-amount receipt scans every ad):
// keyed by receipt id, cleared at the top of each renderDeliveriesView pass.
const _deliveryCollectionTargetCache = new Map();
let _deliveryUsageIndex = null;  // rebuilt with the cache: one ads pass per deliveries render
function _getCollectionTargetCached(item) {
  const key = String((item && item.id) || '');
  if (!key) return getReceiptCollectionTarget(item);
  if (_deliveryCollectionTargetCache.has(key)) return _deliveryCollectionTargetCache.get(key);
  if (!_deliveryUsageIndex) _deliveryUsageIndex = buildReceiptUsageAdIndex(state.ads);
  const target = getReceiptCollectionTarget(item, _deliveryUsageIndex.get(key) || []);
  _deliveryCollectionTargetCache.set(key, target);
  return target;
}

// The delivery jobs and their totals. The Deliveries screen and the owner dashboard read these same sums.
function getDeliveryRows() {
  _deliveryCollectionTargetCache.clear();
  _deliveryUsageIndex = null;
  // Deliveries are tracked ONLY on receipts (ads are not a delivery source of truth).
  return getVisibleRecords(state.receipts)
    .filter(r => {
      if (!r) return false;
      const ds = String(r.deliveryStatus || '').trim();
      if (ds && ds !== 'Office') return true;
      const sd = (r && typeof r.statusDetail === 'object' && r.statusDetail) ? r.statusDetail : {};
      const npc = String(sd.notPaidCollection || '').trim();
      return String(r.status || '').trim() === 'Not Paid' && npc === 'delivery';
    })
    .map(r => ({
      ...r,
      isReceipt: true,
      deliveryStatus: String(r.deliveryStatus || '').trim() || 'Needs Delivery',
      amountLocal: Number(r.amountLocal || 0) || 0,
      amountUSD: Number(r.amountUSD || 0) || 0
    }));
}

function getDeliveryStats(deliveryReceipts) {
  const deliveredRows = deliveryReceipts.filter(d => d.deliveryStatus === 'Delivered');
  const heldRows = deliveredRows.filter(d => !_isReceivedInOffice(d) && _getCollectedCashLocal(d) > 0);

  return {
    pendingDelivery: deliveryReceipts.filter(d => d.deliveryStatus === 'Needs Delivery').length,
    pendingAssignment: deliveryReceipts.filter(d => !d.deliveryPersonId && d.deliveryStatus !== 'Canceled' && d.deliveryStatus !== 'Delivered').length,
    inProgress: deliveryReceipts.filter(d => d.deliveryStatus === 'In Progress').length,
    delivered: deliveredRows.length,
    completed: deliveredRows.filter(d => _isReceivedInOffice(d) || _getCollectedCashLocal(d) <= 0).length,
    canceled: deliveryReceipts.filter(d => d.deliveryStatus === 'Canceled').length,
    uncollectedLYD: deliveryReceipts.reduce((sum, d) => sum + _getOutstandingDueLocal(d), 0),
    heldByDrivers: heldRows.length,
    driverCashLYD: heldRows.reduce((sum, d) => sum + _getCollectedCashLocal(d), 0),
    // Fee money (LYD, never ads credit): collected, shop-paid (a loss), and the summed stored feeDiff vs quoted.
    feesCollectedLYD: deliveredRows.reduce((sum, d) => {
      const raw = d.deliveryFeeCollected ?? d.actualDeliveryFeeCollected;
      return sum + ((raw === undefined || raw === null) ? 0 : (Number(raw) || 0));
    }, 0),
    feesShopPaidLYD: deliveredRows.reduce((sum, d) => {
      if (String(d.deliveryFeePaidBy || 'customer') !== 'shop') return sum;
      const raw = d.deliveryFeeCollected ?? d.actualDeliveryFeeCollected;
      return sum + ((raw === undefined || raw === null) ? 0 : (Number(raw) || 0));
    }, 0),
    feeVarianceLYD: deliveredRows.reduce((sum, d) => sum + (d.feeDifferenceStatus ? (Number(d.feeDiff) || 0) : 0), 0),
  };
}

// logOnly=true (search keystrokes): updateDeliveriesViewFiltered swaps only #delivery-log-results,
// so the stats tiles and driver panel (the heavy, search-independent part) are skipped.
function renderDeliveriesView(logOnly) {
  const logOnlyPass = logOnly === true;
  const isAr = state.language === 'ar';
  const deliveryReceipts = getDeliveryRows();
  const deliveryUsers = getVisibleRecords(state.users).filter(u => isDeliveryRole(u.role));
  const deliveryCustomersById = new Map((state.customers || []).map(customer => [String(customer.id), customer]));

  // Skipped on log-only passes (see above); their markup below is guarded the same way.
  let stats = null;
  let driverPerformance = [];
  if (!logOnlyPass) {
  stats = getDeliveryStats(deliveryReceipts);

  driverPerformance = deliveryUsers.map(driver => {
    const driverDeliveries = deliveryReceipts.filter(d => String(d.deliveryPersonId || '') === String(driver.id || ''));
    const delivered = driverDeliveries.filter(d => d.deliveryStatus === 'Delivered');
    const completed = delivered.filter(d => _isReceivedInOffice(d) || _getCollectedCashLocal(d) <= 0);
    const inProgress = driverDeliveries.filter(d => d.deliveryStatus === 'In Progress');
    const pending = driverDeliveries.filter(d => d.deliveryStatus === 'Needs Delivery');
    const heldCash = delivered.filter(d => !_isReceivedInOffice(d)).reduce((sum, d) => sum + _getCollectedCashLocal(d), 0);
    return {
      ...driver,
      totalAssigned: driverDeliveries.length,
      completed: completed.length,
      inProgress: inProgress.length,
      pending: pending.length,
      heldCash,
      successRate: driverDeliveries.length > 0 ? Math.round((delivered.length / driverDeliveries.length) * 100) : 0
    };
  }).sort((a, b) => b.completed - a.completed);
  }

  const filterStatus = state.deliveryFilter?.status || 'all';
  let filterDriver = state.deliveryFilter?.driver || 'all';
  // A driver deleted or given another role (on any device) is no longer in the list: the select then
  // read "All Drivers" while the log stayed filtered to them, and re-picking "All Drivers" changed nothing.
  if (filterDriver !== 'all' && !deliveryUsers.some(u => String(u.id) === String(filterDriver))) {
    state.deliveryFilter = { ...state.deliveryFilter, driver: 'all' };
    filterDriver = 'all';
  }
  const searchTerm = state.deliveryFilter?.search || '';

  // First what a status tab keeps (the driver and the search), so each tab can say how many jobs it would list.
  let filteredDeliveries = [...deliveryReceipts];
  if (filterDriver !== 'all') filteredDeliveries = filteredDeliveries.filter(d => String(d.deliveryPersonId || '') === String(filterDriver || ''));
  if (searchTerm) {
    // foldSearchText on BOTH sides: the driver's primary phone lookup must
    // match Arabic-keyboard digits (٠٩١٢...) and unhamza'd name spellings.
    const term = foldSearchText(searchTerm);
    const numTerm = term.replace(/^#/, '') || term;
    filteredDeliveries = filteredDeliveries.filter(d => {
      const customer = deliveryCustomersById.get(String(d.customerId));
      // The receipt's stamped customerName: a role that cannot load customers still finds the job by name.
      const name = foldSearchText(customer?.name || d.customerName || '');
      const rawPhone = d.phoneNumber || customer?.phones?.[0] || '';
      const phoneText = (rawPhone && typeof rawPhone === 'object') ? String(rawPhone.number || rawPhone.phone || rawPhone.phoneNumber || rawPhone.value || '') : String(rawPhone);
      const phone = foldSearchText(phoneText);
      const digitsTerm = _phoneLikeSearchDigits(term).replace(/^0+/, '');  // 'D1891' is no phone
      const phoneKeyHit = digitsTerm.length >= 4 && String(normalizeCustomerPhoneKey(phoneText) || '').includes(digitsTerm);
      // A delivered job is found by its paper number too, not only the temporary D-number ('#4521' as well).
      const numberHit = [d.tempReceiptNo, d.finalReceiptNo, d.serialNumber].some(n => n && foldSearchText(n).includes(numTerm));
      return name.includes(term) || phone.includes(term) || phoneKeyHit || numberHit;
    });
  }
  const deliveryTabCounts = {};
  filteredDeliveries.forEach(d => { deliveryTabCounts[d.deliveryStatus] = (deliveryTabCounts[d.deliveryStatus] || 0) + 1; });
  const deliveryTabs = [['all', "filterDeliveries('status', 'all')", isAr ? 'الكل' : 'All', filteredDeliveries.length]]
    .concat(DELIVERY_STATUSES.map(s => [s, `filterDeliveries('status', '${s}')`, trStatus(s), deliveryTabCounts[s] || 0]));
  if (filterStatus !== 'all') filteredDeliveries = filteredDeliveries.filter(d => d.deliveryStatus === filterStatus);
  // The order a dispatch desk works in: jobs with no driver yet, then each driver's open jobs, then
  // the finished ones; the newest first inside each. A group key sorts as text: '0', '1<driver>', '2'.
  const deliveryDriverNames = new Map(deliveryUsers.map(u => [String(u.id), String(u.name || '')]));
  const deliveryGroupOf = d => (d.deliveryStatus !== 'Needs Delivery' && d.deliveryStatus !== 'In Progress') ? '2'
    : d.deliveryPersonId ? `1${deliveryDriverNames.get(String(d.deliveryPersonId)) || ''}\n${d.deliveryPersonId}` : '0';
  const deliveryGroups = new Map(filteredDeliveries.map(d => [d, [deliveryGroupOf(d), new Date(d.createdAt || d.date || 0).getTime() || 0]]));
  filteredDeliveries.sort((a, b) => {
    const x = deliveryGroups.get(a), y = deliveryGroups.get(b);
    return x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : y[1] - x[1];
  });
  const deliveryGroupSizes = {};
  deliveryGroups.forEach(([group]) => { deliveryGroupSizes[group] = (deliveryGroupSizes[group] || 0) + 1; });
  const deliveryFilterFingerprint = JSON.stringify([filterStatus, filterDriver, searchTerm]);
  if (deliveryFilterFingerprint !== _deliveriesFilterFingerprint) {
    _deliveriesFilterFingerprint = deliveryFilterFingerprint;
    _deliveriesShowLimit = DELIVERIES_PAGE_SIZE;
  }
  const visibleDeliveryRows = filteredDeliveries.slice(0, _deliveriesShowLimit);
  const remainingDeliveryRows = filteredDeliveries.length - visibleDeliveryRows.length;

  const roleLower = String(state.currentUser?.role || '').toLowerCase();
  const canAssign = roleLower !== 'delivery' && can('deliveries', 'assign');
  const canOffice = roleLower !== 'delivery' && can('deliveries', 'markCollected');
  // deliveries.viewStats gates the aggregate money tiles and the per-driver
  // performance panel (held cash, success rates) — it is a real permission.
  const canViewDeliveryStats = can('deliveries', 'viewStats');
  const canExportDeliveries = can('deliveries', 'viewStats') || can('receipts', 'export');

  const activeDeliveries = deliveryReceipts.filter(d => d.deliveryStatus === 'In Progress' || d.deliveryStatus === 'Needs Delivery');

  const esc = value => Security.escapeHtml(String(value ?? ''));
  const renderDeliveryCard = ad => {
    const customer = deliveryCustomersById.get(String(ad.customerId));
    const deliveryPerson = ad.deliveryPersonId ? deliveryUsers.find(u => u.id === ad.deliveryPersonId) : null;
    const collectedCash = _getCollectedCashLocal(ad);
    const receivedInOffice = _isReceivedInOffice(ad);
    const officeEligible = String(ad.deliveryStatus || '') === 'Delivered' && collectedCash > 0;
    const deliveryTarget = _getCollectionTargetCached(ad);
    const debtLocal = deliveryTarget.amountLocal;
    const debtUSD = deliveryTarget.amountUSD;
    // Anything not finished can still be cancelled (incl. the rare 'Office' status).
    const active = ad.deliveryStatus !== 'Delivered' && ad.deliveryStatus !== 'Canceled';
    const isUrgent = ad.deliveryStatus === 'Needs Delivery' && !ad.deliveryPersonId;
    const safeId = esc(ad.id);
    const tone = ({ 'Needs Delivery': 'waiting', 'In Progress': 'active', 'Delivered': 'done', 'Canceled': 'canceled' })[ad.deliveryStatus] || 'neutral';
    const statusChoices = deliveryStatusChoices(ad);
    const finalNo = ad.finalReceiptNo || ad.serialNumber;  // as the Receipts card: D17 → 4521 once delivered
    const receiptNumber = ad.tempReceiptNo && finalNo ? `${ad.tempReceiptNo} → ${finalNo}` : (ad.tempReceiptNo || finalNo || ad.displayNumber || ad.id);
    return `
      <article class="ops-delivery-card ${isUrgent ? 'is-urgent' : ''}" data-delivery-record="${safeId}">
        <header class="ops-record-header">
          <span class="ops-record-icon" aria-hidden="true"><i data-lucide="receipt" class="w-5 h-5"></i></span>
          <div class="ops-record-identity">
            <p class="ops-eyebrow">${isAr ? 'وصل' : 'Receipt'} <bdi>#${esc(receiptNumber)}</bdi></p>
            <h3>${esc(customer?.name || ad.customerName || (isAr ? 'غير معروف' : 'Unknown'))}</h3>
            <p class="ops-record-phone">${ad.phoneNumber || customer?.phones?.[0] ? phoneLtrHtml(ad.phoneNumber || customer.phones[0]) : (isAr ? 'لا يوجد هاتف' : 'No phone')}</p>
          </div>
          <span class="ops-status ops-status--${tone}">${trStatus(ad.deliveryStatus)}</span>
        </header>
        ${isUrgent ? `<p class="ops-attention"><i data-lucide="alert-circle" class="w-4 h-4"></i>${isAr ? 'بانتظار تعيين سائق' : 'Waiting for a driver'}</p>` : ''}
        <div class="ops-delivery-money">
          <div><span class="ops-field-label">${isAr ? 'المبلغ' : 'Amount'}</span><strong><bdi>${fmt2(debtLocal)} <small>${isAr ? 'د.ل' : 'LYD'}</small></bdi></strong><span class="ops-secondary-money"><bdi>${fmtUsd(debtUSD)}</bdi></span></div>
          <div><span class="ops-field-label">${isAr ? 'التاريخ' : 'Date'}</span><span class="ops-date">${formatDateShort(ad.createdAt || ad.date)}</span>
            ${String(ad.deliveryStatus || '') === 'Delivered' ? `<span class="ops-collected">${isAr ? 'المُحصَّل' : 'Collected'} <bdi>${fmtLyd(collectedCash)}</bdi></span>` : ''}
          </div>
        </div>
        <div class="ops-assignment">
          <div class="ops-driver-field">
            <label class="ops-field-label" ${!deliveryPerson && canAssign ? `for="delivery-assign-${safeId}"` : ''}>${isAr ? 'السائق' : 'Driver'}</label>
            ${deliveryPerson ? `<span class="ops-driver-name"><i data-lucide="user-round" class="w-4 h-4"></i>${esc(deliveryPerson.name || '')}</span>`
              : canAssign ? `<select id="delivery-assign-${safeId}" onchange="assignDelivery('${safeId}', this.value)" class="ops-select"><option value="">${isAr ? 'تعيين سائق...' : 'Assign driver...'}</option>${deliveryUsers.map(u => `<option value="${esc(u.id)}">${esc(u.name || '')}</option>`).join('')}</select>`
              : `<span class="ops-muted">${isAr ? 'غير مُعيَّن' : 'Unassigned'}</span>`}
          </div>
          <div class="ops-office-field">
            <span class="ops-field-label">${isAr ? 'تسليم المكتب' : 'Office handover'}</span>
            ${!officeEligible ? '<span class="ops-muted">—</span>'
              : receivedInOffice ? `<span class="ops-office-received"><i data-lucide="check-check" class="w-4 h-4"></i>${isAr ? 'تم الاستلام' : 'Received'}</span>${canOffice ? `<button type="button" onclick="undoOfficeHandover('${safeId}')" class="ops-button ops-button--quiet ops-button--danger">${isAr ? 'تراجع' : 'Undo'}</button>` : ''}`
              : canOffice ? `<button type="button" onclick="markOfficeHandover('${safeId}')" class="ops-button ops-button--receive"><i data-lucide="hand-coins" class="w-4 h-4"></i>${isAr ? 'استلام' : 'Receive'}</button>`
              : `<span class="ops-muted">${isAr ? 'قيد الانتظار' : 'Pending'}</span>`}
          </div>
        </div>
        <footer class="ops-record-actions" aria-label="${isAr ? 'الإجراءات' : 'Actions'}">
          ${roleLower === 'delivery' ? ''
            : `<label class="ops-status-editor"><span class="sr-only">${isAr ? 'الحالة' : 'Status'}</span><select onchange="updateDeliveryStatus('${safeId}', this.value)" class="ops-select">${statusChoices.map(s => `<option value="${esc(s)}" ${ad.deliveryStatus === s ? 'selected' : ''}>${trStatus(s)}</option>`).join('')}</select></label>`}
          <button type="button" onclick="showDeliveryDetails('${safeId}')" class="ops-button ops-button--quiet"><i data-lucide="arrow-up-right" class="w-4 h-4"></i><span>${isAr ? 'التفاصيل' : 'Details'}</span></button>
          ${canShareDeliveryReceiptToWhatsApp(ad) ? `<button type="button" data-receipt-id="${safeId}" onclick="showDeliveryWhatsAppPrompt(this.dataset.receiptId, this)" class="ops-button ops-button--whatsapp" title="${isAr ? 'مشاركة على واتساب' : 'Share to WhatsApp'}" aria-label="${isAr ? 'مشاركة معلومات التوصيل على WhatsApp' : 'Share delivery information to WhatsApp'}"><i data-lucide="message-circle" class="w-4 h-4"></i><span>WhatsApp</span></button>` : ''}
          ${active && (statusChoices.includes('Canceled') || canDoDeliveryAction('assign', ad.id)) ? `<button type="button" onclick="openDeliveryCancelModal('${safeId}')" class="ops-button ops-button--quiet ops-button--danger"><i data-lucide="x-circle" class="w-4 h-4"></i><span>${t('cancel')}</span></button>` : ''}
          ${canAssign && String(ad.deliveryStatus || '') !== 'Delivered' && statusChoices.includes('Office') ? `<button type="button" onclick="removeDeliveryMission('${safeId}')" class="ops-button ops-button--icon ops-button--danger" title="${isAr ? 'حذف المهمة' : 'Delete Mission'}" aria-label="${isAr ? 'حذف المهمة' : 'Delete Mission'}"><i data-lucide="trash-2" class="w-4 h-4"></i></button>` : ''}
        </footer>
      </article>`;
  };
  // Keep the entire result region self-contained: the debounced search swaps
  // this exact node's contents without replacing the focused search field.
  // A heading where the group changes, when the list holds more than one group.
  let deliveryGroupShown = Object.keys(deliveryGroupSizes).length > 1 ? null : false;
  const renderDeliveryGroupHeading = d => {
    const group = deliveryGroups.get(d)[0];
    if (deliveryGroupShown === false || group === deliveryGroupShown) return '';
    deliveryGroupShown = group;
    const name = group === '0' ? (isAr ? 'بلا سائق بعد' : 'No driver yet') : group === '2' ? (isAr ? 'منتهية' : 'Finished')
      : esc(group.slice(1).split('\n')[0] || (isAr ? 'سائق غير معروف' : 'Unknown driver'));
    return `<h3 class="ops-group${group === '0' ? ' is-urgent' : ''}">${name} <span>(${deliveryGroupSizes[group]})</span></h3>`;
  };
  const resultsHtml = `
    <div id="delivery-log-results" class="ops-delivery-results">
      ${renderQuickTabs('delivery-status-tabs', isAr ? 'حالة التوصيل' : 'Delivery status', filterStatus, deliveryTabs)}
      <p class="ops-result-count" role="status">${isAr ? `عرض ${visibleDeliveryRows.length} من ${filteredDeliveries.length} توصيلة` : `Showing ${visibleDeliveryRows.length} of ${filteredDeliveries.length} deliveries`}</p>
      <div class="ops-delivery-grid">
        ${filteredDeliveries.length === 0 ? `<div class="ops-empty"><span class="ops-empty-icon"><i data-lucide="inbox" class="w-7 h-7"></i></span><h3>${isAr ? 'لا توجد توصيلات' : 'No deliveries found'}</h3><p>${isAr ? 'ستظهر مهام التوصيل هنا. يمكنك تعديل الفلاتر للبحث في السجل.' : 'Delivery missions appear here. Adjust your filters to search the log.'}</p></div>` : visibleDeliveryRows.map(d => renderDeliveryGroupHeading(d) + renderDeliveryCard(d)).join('')}
      </div>
      ${remainingDeliveryRows > 0 ? `<div class="ops-load-more"><button type="button" onclick="loadMoreDeliveries()" class="workspace-load-more"><i data-lucide="chevron-down" class="h-4 w-4"></i>${isAr ? `عرض المزيد (${remainingDeliveryRows} متبقي)` : `Load more (${remainingDeliveryRows} remaining)`}</button></div>` : ''}
    </div>`;
  if (logOnlyPass) return resultsHtml;

  return `
    <div class="ops-workspace ops-deliveries">
      <header class="ops-hero">
        <div class="ops-hero-copy">
          <p class="ops-eyebrow"><i data-lucide="route" class="w-4 h-4"></i>${isAr ? 'إدارة التوصيل' : 'Delivery workspace'}</p>
          <h1>${isAr ? 'عمليات التوصيل' : 'Delivery Operations'}</h1>
          <p>${isAr ? `${deliveryReceipts.length} توصيلة • تتبع الوصولات فقط` : `${deliveryReceipts.length} deliveries • Tracking receipts only`}</p>
        </div>
        <div class="ops-hero-side">
          <div class="ops-hero-count"><strong>${activeDeliveries.length}</strong><span>${isAr ? 'التوصيلات النشطة' : 'Active Deliveries'}</span></div>
          <div class="ops-hero-actions">
            <button type="button" onclick="refreshDeliveries()" class="ops-button ops-button--hero"><i data-lucide="refresh-cw" class="w-4 h-4"></i>${isAr ? 'تحديث' : 'Refresh'}</button>
            ${canAssign ? `<button type="button" onclick="checkStuckDeliveries()" class="ops-button ops-button--hero" title="${isAr ? 'البحث عن توصيلات عالقة قيد التنفيذ لأكثر من 3 أيام' : 'Find deliveries stuck in progress for more than 3 days'}"><i data-lucide="alert-triangle" class="w-4 h-4"></i>${isAr ? 'فحص العالقة' : 'Check Stuck'}</button>` : ''}
            ${canExportDeliveries && !isPackagedMobileApp() ? `<button type="button" onclick="exportDeliveryReport()" class="ops-button ops-button--hero-primary"><i data-lucide="download" class="w-4 h-4"></i>${t('export')}</button>` : ''}
          </div>
        </div>
      </header>
      ${!canViewDeliveryStats ? '' : `
        <section class="ops-kpi-rail" aria-label="${isAr ? 'ملخص التوصيل' : 'Delivery summary'}">
          <div class="ops-kpi"><span class="ops-kpi-icon ops-status--waiting"><i data-lucide="clock-3" class="w-5 h-5"></i></span><span class="ops-field-label">${isAr ? 'بانتظار التوصيل' : 'Pending Delivery'}</span><strong>${stats.pendingDelivery}</strong><small>${isAr ? 'وصولات لم تُوصَّل بعد' : 'Receipts not yet delivered'}</small></div>
          <div class="ops-kpi"><span class="ops-kpi-icon ops-status--done"><i data-lucide="wallet" class="w-5 h-5"></i></span><span class="ops-field-label">${isAr ? 'قيمة غير مُحصَّلة' : 'Uncollected Value'}</span><strong><bdi>${fmt2(stats.uncollectedLYD)} <small>${isAr ? 'د.ل' : 'LYD'}</small></bdi></strong><small>${isAr ? 'للتحصيل من العملاء' : 'To be collected from customers'}</small></div>
          <div class="ops-kpi"><span class="ops-kpi-icon ops-status--active"><i data-lucide="package-check" class="w-5 h-5"></i></span><span class="ops-field-label">${isAr ? 'بحوزة السائقين' : 'Held by Drivers'}</span><strong>${stats.heldByDrivers}</strong><small>${isAr ? 'تم توصيلها لكن ليست في المكتب' : 'Delivered but not in office'}</small></div>
          <div class="ops-kpi"><span class="ops-kpi-icon ops-status--active"><i data-lucide="banknote" class="w-5 h-5"></i></span><span class="ops-field-label">${isAr ? 'قيمة نقد السائقين' : 'Driver Cash Value'}</span><strong><bdi>${fmt2(stats.driverCashLYD)} <small>${isAr ? 'د.ل' : 'LYD'}</small></bdi></strong><small>${isAr ? 'للتحصيل من السائقين' : 'To be collected from drivers'}</small></div>
        </section>
        <section class="ops-pipeline" aria-label="${isAr ? 'خط السير' : 'Pipeline'}">
          <div><span class="ops-step">1</span><span>${isAr ? 'بانتظار التعيين' : 'Pending Assignment'}</span><strong>${stats.pendingAssignment}</strong></div>
          <div><span class="ops-step">2</span><span>${isAr ? 'قيد التوصيل' : 'In Progress'}</span><strong>${stats.inProgress}</strong></div>
          <div><span class="ops-step">3</span><span>${isAr ? 'مكتمل' : 'Completed'}</span><strong>${stats.completed}</strong></div>
          <div><span class="ops-step"><i data-lucide="x" class="w-3 h-3"></i></span><span>${isAr ? 'ملغي' : 'Canceled'}</span><strong>${stats.canceled}</strong></div>
        </section>
        <section class="ops-fee-strip" aria-label="${isAr ? 'رسوم التوصيل' : 'Delivery Fees'}">
          <h2><i data-lucide="coins" class="w-4 h-4"></i>${isAr ? 'رسوم التوصيل' : 'Delivery Fees'}</h2>
          <div><span>${isAr ? 'المُحصَّل' : 'Collected'}</span><bdi>${fmtLyd(stats.feesCollectedLYD)}</bdi></div>
          <div class="${stats.feesShopPaidLYD > 0 ? 'ops-text-danger' : ''}"><span>${isAr ? 'يتحملها المحل (خسارة)' : 'Paid by shop (loss)'}</span><bdi>${fmtLyd(stats.feesShopPaidLYD)}</bdi></div>
          <div><span>${isAr ? 'الفرق عن المتفق عليه' : 'Variance vs quoted'}</span><bdi>${fmtLyd(Math.abs(stats.feeVarianceLYD), stats.feeVarianceLYD >= 0 ? '+' : '-')}</bdi></div>
        </section>
      `}
      <div class="ops-board ${canViewDeliveryStats ? 'has-driver-panel' : ''}">
        <section class="ops-record-section">
          <div class="ops-section-heading"><div><p class="ops-eyebrow">${isAr ? 'كل المهام في مكان واحد' : 'Every mission in one place'}</p><h2>${isAr ? 'سجل التوصيل' : 'Delivery Log'}</h2></div><span class="ops-section-icon"><i data-lucide="list-checks" class="w-5 h-5"></i></span></div>
          <div class="ops-controls">
            <label class="ops-search" for="delivery-search-input"><span class="sr-only">${isAr ? 'بحث في التوصيلات' : 'Search deliveries'}</span><i data-lucide="search" class="w-5 h-5"></i><input id="delivery-search-input" type="search" placeholder="${isAr ? 'العميل، الهاتف أو رقم الوصل...' : 'Customer, phone or receipt number...'}" value="${esc(searchTerm)}" oninput="filterDeliveries('search', this.value)" autocomplete="off" /></label>
            <label><span class="ops-field-label">${isAr ? 'السائق' : 'Driver'}</span><select onchange="filterDeliveries('driver', this.value)" class="ops-select"><option value="all" ${filterDriver === 'all' ? 'selected' : ''}>${isAr ? 'كل السائقين' : 'All Drivers'}</option>${deliveryUsers.map(u => `<option value="${esc(u.id)}" ${String(filterDriver) === String(u.id) ? 'selected' : ''}>${esc(u.name || '')}</option>`).join('')}</select></label>
          </div>
          ${resultsHtml}
        </section>
        ${!canViewDeliveryStats ? '' : `
          <aside class="ops-driver-panel">
            <div class="ops-section-heading"><div><p class="ops-eyebrow">${isAr ? 'الفريق' : 'Your team'}</p><h2>${isAr ? 'أداء السائقين' : 'Driver Performance'}</h2></div><span class="ops-section-icon"><i data-lucide="users-round" class="w-5 h-5"></i></span></div>
            <div class="ops-driver-list">
              ${driverPerformance.length === 0 ? `<div class="ops-empty ops-empty--small"><i data-lucide="users-round" class="w-7 h-7"></i><p>${isAr ? 'لا يوجد سائقو توصيل' : 'No delivery drivers found'}</p></div>` : driverPerformance.map(driver => `
                <article class="ops-driver-card">
                  <div class="ops-driver-heading"><span class="ops-driver-avatar" aria-hidden="true">${esc(String(driver.name || '?').charAt(0))}</span><div><h3>${esc(driver.name || '')}</h3><p>${driver.totalAssigned} ${isAr ? 'مُعيَّنة' : 'assigned'}</p></div><strong>${driver.successRate}%</strong></div>
                  <div class="ops-driver-metrics"><div><span>${isAr ? 'معلّقة' : 'Pending'}</span><b>${driver.pending}</b></div><div><span>${isAr ? 'نشطة' : 'Active'}</span><b>${driver.inProgress}</b></div><div><span>${isAr ? 'منجزة' : 'Done'}</span><b>${driver.completed}</b></div></div>
                  <div class="ops-driver-held"><span>${isAr ? 'بحوزته' : 'Held'}</span><strong><bdi>${fmtLyd(driver.heldCash)}</bdi></strong></div>
                </article>`).join('')}
            </div>
          </aside>`}
      </div>
    </div>`;
}

// (renderPipelineStage helper removed — the pipeline is now a slim inline
// strip inside the stats panel of renderDeliveriesView, same four numbers)

// Filter deliveries
function filterDeliveries(type, value) {
  if (!state.deliveryFilter) state.deliveryFilter = {};
  state.deliveryFilter[type] = type === 'search'
    ? Security.sanitizeInput(String(value || ''), { maxLength: 160 })
    : value;
  if (type === 'search') {
    if (_deliverySearchTimer) clearTimeout(_deliverySearchTimer);
    _deliverySearchTimer = setTimeout(() => {
      _deliverySearchTimer = null;
      updateDeliveriesViewFiltered();
    }, 100);
    return;
  }
  render();
}

function updateDeliveriesViewFiltered() {
  if (state.currentView !== 'deliveries') return;
  const results = document.getElementById('delivery-log-results');
  if (!results) {
    // View structure not on screen (e.g. mid-navigation): fall back to a full render.
    render();
    if (window.lucide) lucide.createIcons();
    return;
  }
  // Off-screen render, then swap only the results: the search keeps its caret and the keyboard;
  // logOnly=true skips the stats (nothing outside #delivery-log-results is read here).
  const tpl = document.createElement('template');
  tpl.innerHTML = renderDeliveriesView(true);
  const newResults = tpl.content.querySelector('#delivery-log-results');
  if (newResults) results.innerHTML = newResults.innerHTML;
  // Scoped icon pass: only the swapped results table needs new icons —
  // re-scanning the whole document per keystroke was wasted work.
  IconQueue.schedule(results);
}

// Refresh deliveries
function refreshDeliveries() {
  showNotification(state.language === 'ar' ? 'جارٍ التحديث' : 'Refreshing', state.language === 'ar' ? 'تم تحديث بيانات التوصيل' : 'Delivery data updated', 'success');
  render();
  lucide.createIcons();
}

// Export delivery report
function exportDeliveryReport() {
  // The report carries customer phones + money owed — require an export-level
  // permission, not just the ability to see the deliveries screen.
  if (!can('deliveries', 'viewStats') && !can('receipts', 'export')) {
    showNotification(
      state.language === 'ar' ? 'تم رفض الوصول' : 'Access Denied',
      state.language === 'ar' ? 'تحتاج صلاحية تصدير/إحصاءات التوصيل' : 'Requires delivery statistics or receipt export permission',
      'error'
    );
    return;
  }
  // Delivery Operations: receipts are the source of truth (ads must not create deliveries).
  const deliveryAds = getVisibleRecords(state.receipts).filter(r => {
    const ds = String(r?.deliveryStatus || '').trim();
    if (ds && ds !== 'Office') return true;
    const sd = (r && typeof r.statusDetail === 'object' && r.statusDetail) ? r.statusDetail : {};
    const npc = String(sd.notPaidCollection || '').trim();
    return String(r?.status || '').trim() === 'Not Paid' && npc === 'delivery';
  }).map(r => ({ ...r, isReceipt: true }));
  const deliveryUsers = getVisibleRecords(state.users).filter(u => isDeliveryRole(u.role));
  
  let csv = 'Customer,Phone,Debt LYD,Collected LYD,Remaining Due,Status,Driver,Office Received,Date\n';
  // Gregorian, ASCII-digit CSV dates (formatDateShort gives Hijri / Arabic-Indic digits on ar-SA).
  const _csvDateGreg = (v) => {
    const d = new Date(v);
    if (isNaN(d.getTime())) return '';
    return d.toLocaleDateString('en-CA') + ' ' + d.toLocaleTimeString('en-GB', { hour12: false });
  };
  deliveryAds.forEach(r => {
    const customer = state.customers.find(c => c.id === r.customerId);
    const driver = r.deliveryPersonId ? deliveryUsers.find(u => u.id === r.deliveryPersonId) : null;
    const debt = getReceiptCollectionTarget(r).amountLocal;
    const collected = _getCollectedCashLocal(r);   // the deliveries screen's own rules (canceled = nothing collected)
    const remaining = _getOutstandingDueLocal(r);
    const received = (typeof r.isReceivedInOffice === 'boolean') ? r.isReceivedInOffice : !!r.officeHandover;
    csv += `${csvCell(customer?.name || r.customerName || 'Unknown')},${csvCell(can('customers', 'viewContacts') ? _csvPhoneText(_deliveryPhoneText(r, customer)) : '')},${debt},${collected},${remaining},${csvCell(r.deliveryStatus || '')},${csvCell(driver?.name || '')},${received ? 'Yes' : 'No'},${csvCell(_csvDateGreg(r.createdAt || r.date))}\n`;
  });
  
  // BOM: Excel reads the Arabic names. downloadFile keeps the blob URL past the click (iOS) and
  // refuses in FB/IG in-app browsers: "downloaded" only when it started.
  if (!downloadFile('﻿' + csv, `delivery-report-${getTodayDateString()}.csv`, 'text/csv;charset=utf-8')) return;
  showNotification(state.language === 'ar' ? 'اكتمل التصدير' : 'Export Complete', state.language === 'ar' ? 'تم تنزيل تقرير التوصيل' : 'Delivery report downloaded', 'success');
}

// Local mode has no server to ask: the same list as POST /api/deliveries/check-stuck, from this device's
// receipts. A receipt with no readable accepted or created time is left out (never guessed as stuck).
function _localStuckDeliveries(hours, nowMs = Date.now()) {
  const threshold = Math.max(1, Math.min(Number(hours) || 72, 720));
  const cutoff = nowMs - threshold * 60 * 60 * 1000;
  const user = state.currentUser || {};
  const ownOnly = String(user.role || '').toLowerCase() === 'delivery';
  const stuck = [];
  (state.receipts || []).forEach(r => {
    if (!r || r._deleted || String(r.deliveryStatus || '').trim() !== 'In Progress') return;
    let since = r.acceptedDate ? new Date(r.acceptedDate).getTime() : NaN;
    if (!Number.isFinite(since)) since = new Date(r.createdAt || r.date || NaN).getTime();
    if (!Number.isFinite(since) || since >= cutoff) return;
    if (ownOnly && String(r.deliveryPersonId || '') !== String(user.id || '')) return;
    stuck.push({
      id: r.id, tempReceiptNo: r.tempReceiptNo, finalReceiptNo: r.finalReceiptNo, deliveryPersonId: r.deliveryPersonId,
      acceptedDate: r.acceptedDate, hoursStuck: Math.floor((nowMs - since) / (1000 * 60 * 60)), customerId: r.customerId
    });
  });
  return { ok: true, stuck_count: stuck.length, hours_threshold: threshold, stuck_deliveries: stuck };
}

// Check for stuck deliveries (In Progress for more than X hours)
async function checkStuckDeliveries() {
  const isAr = state.language === 'ar';
  if (!isCurrentUserAdmin() && !currentUserHasPermission('deliveries', 'assign')) {
    showNotification(isAr ? 'رفض الوصول' : 'Access Denied', isAr ? 'للأدمن أو مسؤول التوصيل فقط' : 'Admin or delivery manager only', 'error');
    return;
  }

  const hoursInput = await appPrompt(isAr ? 'البحث عن توصيلات عالقة لأكثر من كم ساعة؟ (الافتراضي: 72 = 3 أيام)' : 'Find deliveries stuck for more than how many hours? (default: 72 = 3 days)', '72');
  if (!hoursInput) return;

  let hours = parseInt(normalizeDigitsAscii(String(hoursInput || '')), 10);
  if (isNaN(hours) || hours < 1) {
    showNotification(isAr ? 'خطأ في التحقق' : 'Validation Error', isAr ? 'الحد الأدنى ساعة واحدة' : 'Minimum 1 hour required', 'error');
    return;
  }
  const identity = getServerSessionIdentity();
  try {
    // apiJson sends the session cookie and handles timeouts/errors. Local mode checks this device's receipts.
    const result = isServerModeEnabled()
      ? await apiJson('/api/deliveries/check-stuck', { method: 'POST', body: { hours_threshold: hours } }, { timeoutMs: 30000 })
      : _localStuckDeliveries(hours);
    if (!state.currentUser || serverSessionIdentityChanged(identity)) return;  // an answer after sign-out
    hours = Number(result.hours_threshold) || hours;  // the check caps them at 720

    if (result.stuck_count === 0) {
      showNotification(isAr ? 'كل شيء جيد!' : 'All Good!', isAr ? `لا توجد توصيلات عالقة لأكثر من ${hours} ساعة` : `No deliveries stuck for more than ${hours} hours`, 'success');
      return;
    }
    
    // Show stuck deliveries in a modal
    const modal = document.getElementById('app-modal') || document.createElement('div');
    modal.id = 'app-modal';
    modal.className = 'mobile-dialog-overlay fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/60 backdrop-blur-sm animate-fade-in';
    modal.onclick = (e) => { if (e.target === modal) modal.remove(); };
    
    const stuckList = result.stuck_deliveries.map(d => {
      const customer = state.customers.find(c => c.id === d.customerId);
      const driver = state.users.find(u => u.id === d.deliveryPersonId);
      // The server row has no payment or coverage fields (it priced the gross): price the local
      // receipt, as the Deliveries card does. A row sent without money (no receipts.view) shows none.
      const full = (state.receipts || []).find(r => r && !r._deleted && String(r.id) === String(d.id));
      const amountLocal = full ? _deliveryDisplayAmounts(full).local : (d.amountLocal == null ? null : Number(d.amountLocal) || 0);
      return `
        <div class="p-3 rounded-lg bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-700">
          <div class="flex justify-between items-start mb-2">
            <div>
              <div class="font-bold text-slate-800 dark:text-white">${Security.escapeHtml(customer?.name || full?.customerName || d.customerName || (isAr ? 'غير معروف' : 'Unknown'))}</div>
              <div class="text-xs text-slate-500">${isAr ? 'الوصل' : 'Receipt'}: ${Security.escapeHtml(d.tempReceiptNo || d.finalReceiptNo || d.id)}</div>
            </div>
            <div class="text-right">
              <div class="text-sm font-bold text-amber-700">${isAr ? `عالقة منذ ${d.hoursStuck} ساعة` : `${d.hoursStuck}h stuck`}</div>
              <div class="text-xs text-slate-500">${Security.escapeHtml(driver?.name || (isAr ? 'غير مُعيَّن' : 'Unassigned'))}</div>
            </div>
          </div>
          <div class="flex justify-between text-xs">
            <span class="text-slate-600 dark:text-slate-400">${amountLocal == null ? '' : `${isAr ? 'المبلغ' : 'Amount'}: ${fmtLyd(amountLocal)}`}</span>
            <button onclick="navigateTo('deliveries'); this.closest('#app-modal').remove();" class="text-indigo-600 hover:text-indigo-700 font-bold">${isAr ? 'عرض ←' : 'View →'}</button>
          </div>
        </div>
      `;
    }).join('');
    
    modal.innerHTML = `
      <div class="glass-panel rounded-2xl p-6 w-full max-w-lg animate-slide-up" onclick="event.stopPropagation()">
        <div class="flex items-center justify-between mb-4">
          <div class="flex items-center space-x-3">
            <span class="w-10 h-10 rounded-xl bg-gradient-to-br from-amber-500 to-orange-600 flex items-center justify-center">
              <i data-lucide="alert-triangle" class="w-5 h-5 text-white"></i>
            </span>
            <div>
              <div class="text-lg font-bold text-slate-800 dark:text-white">⚠️ ${isAr ? 'توصيلات عالقة' : 'Stuck Deliveries'}</div>
              <div class="text-xs text-slate-500">${isAr ? `تم العثور على ${result.stuck_count} (أكثر من ${hours} ساعة)` : `${result.stuck_count} found (> ${hours} hours)`}</div>
            </div>
          </div>
          <button onclick="this.closest('#app-modal').remove()" class="w-8 h-8 rounded-lg bg-slate-100 dark:bg-slate-700 flex items-center justify-center hover:bg-slate-200 dark:hover:bg-slate-600 transition-colors">
            <i data-lucide="x" class="w-4 h-4 text-slate-600 dark:text-slate-300"></i>
          </button>
        </div>
        
        <div class="space-y-3 max-h-96 overflow-y-auto">
          ${stuckList}
        </div>
        
        <div class="mt-4 pt-4 border-t border-slate-200 dark:border-slate-700 text-center text-xs text-slate-500">
          <i data-lucide="info" class="w-3 h-3 inline mr-1"></i>
          ${isAr ? 'يُنصح بمتابعة السائقين أو إلغاء التوصيلات العالقة' : 'Consider following up with drivers or canceling stuck deliveries'}
        </div>
      </div>
    `;

    document.body.appendChild(modal);
    IconQueue.schedule(modal);
  } catch (error) {
    showNotification(isAr ? 'خطأ' : 'Error', (isAr ? 'فشل الفحص: ' : 'Check failed: ') + error.message, 'error');
  }
}

function _isReceivedInOffice(item) {
  if (!item) return false;
  if (typeof item.isReceivedInOffice === 'boolean') return item.isReceivedInOffice;
  if (typeof item.officeHandover === 'boolean') return item.officeHandover;
  return false;
}

// CSV phone Excel keeps as text: '+218…' -> '00218 …' (no apostrophe), '0912…' -> '091 2…' (keeps the 0)
function _csvPhoneText(v) {
  return String(v ?? '').trim().replace(/^\+/, '00').replace(/^(00\d{3}|0[1-9]\d)(?=\d)/, '$1 ');
}

// A phone reads left to right in Arabic too: '+218 91 456 7890', never '7890 456 91 218+'.
function phoneLtrHtml(phone) {
  return `<bdi dir="ltr">${Security.escapeHtml(String(phone))}</bdi>`;
}

function _deliveryPhoneText(r, customer) {
  const raw = r?.phoneNumber || customer?.phones?.[0] || '';
  return (raw && typeof raw === 'object') ? String(raw.number || raw.phone || raw.phoneNumber || raw.value || '') : String(raw);
}

function _getCollectedCashLocal(item) {
  const v = Number(item?.amountCollectedFromCustomer);
  if (Number.isFinite(v)) return v;
  if (String(item?.deliveryStatus || '') === 'Delivered') {
    const a = Number(item?.amountLocal);
    if (Number.isFinite(a)) return a;
  }
  return 0;
}

// Row/tile display money for a delivery item. A debt receipt shows what is
// LEFT for the customer to hand over (net of company coverage) — a driver
// reading the gross would demand dollars the company already paid.
function _deliveryDisplayAmounts(item) {
  const raw = {
    local: Number(item?.amountLocal) || 0,
    usd: Number(item?.amountUSD) || 0
  };
  if (!item) return raw;
  // Ads and ad-based deliveries keep their stored amounts.
  const isReceiptRecord = (state.receipts || []).some(r => r && r.id === item.id);
  if (!isReceiptRecord || getReceiptDebtType(item) === 'none') return raw;
  const target = getReceiptCollectionTarget(item);
  return { local: target.amountLocal, usd: target.amountUSD };
}

// Settle and company cover update only customerOutstandingUSD, never the stored
// driver shortfall: cap it by that target (0.1 LYD absorbs USD-cent rounding).
function _deliveryRemainingLocal(item, targetLocal) {
  const rem = Math.max(0, Number(item.remainingDue) || 0);
  return item.customerOutstandingUSD != null && rem - targetLocal > 0.1 ? Math.max(0, targetLocal) : rem;
}

function _getOutstandingDueLocal(item) {
  if (!item) return 0;
  const ds = String(item.deliveryStatus || '').trim();
  if (ds === 'Canceled') return 0;
  // Paid owes nothing, remainingDue or not (paid in the office mid-delivery, or by a Rate 1 = 0 method).
  if (getReceiptPaymentState(item) === 'paid') return 0;
  const rem = Number(item.remainingDue);
  if (Number.isFinite(rem)) return _deliveryRemainingLocal(item, _getCollectionTargetCached(item).amountLocal);
  const debt = _getCollectionTargetCached(item).amountLocal;
  if (debt > 0) return Math.max(0, debt - _getCollectedCashLocal(item));
  if (item.isPaid) return 0;
  const amt = Number(item.amountLocal);
  if (Number.isFinite(amt)) return Math.max(0, amt);
  return 0;
}

async function setOfficeHandover(itemId, received) {
  const id = String(itemId || '');
  if (!id) return;

  const isAr = state.language === 'ar';
  const roleLower = String(state.currentUser?.role || '').toLowerCase();
  if (!roleLower) {
    showNotification(isAr ? 'رفض الوصول' : 'Access Denied', isAr ? 'يرجى تسجيل الدخول' : 'Please login', 'error');
    return;
  }
  // Office handover is an office/admin action (not a driver action).
  if (roleLower === 'delivery') {
    showNotification(isAr ? 'غير مسموح' : 'Not Allowed', isAr ? 'التسليم للمكتب يتم فقط بواسطة المكتب/الأدمن.' : 'Office handover can only be done by office/admin.', 'warning');
    return;
  }
  if (!currentUserHasPermission('deliveries', 'markCollected') && !isCurrentUserAdmin()) {
    showNotification(isAr ? 'رفض الوصول' : 'Access Denied', isAr ? 'ليس لديك صلاحية تسجيل التسليم للمكتب' : 'You do not have permission to mark office handover', 'error');
    return;
  }

  const receipt = state.receipts.find(r => r && !r._deleted && String(r.id) === id);
  const ad = receipt ? null : state.ads.find(a => a && !a._deleted && String(a.id) === id);
  const item = receipt || ad;
  if (!item) return;

  const next = !!received;
  const nowIso = new Date().toISOString();
  const updates = {
    // Canonical field name (server uses this)
    isReceivedInOffice: next,
    receivedInOfficeAt: next ? nowIso : '',
    // Back-compat (older UI field name)
    officeHandover: next,
    officeHandoverAt: next ? nowIso : ''
  };

  const saved = receipt
    ? await updateRecord(state.receipts, id, updates)
    : await updateRecord(state.ads, id, updates);
  if (!saved) return;

  addAuditLog('update', id, next ? 'Office handover marked as received' : 'Office handover undone', { isReceipt: !!receipt });
  showNotification(isAr ? 'نجاح' : 'Success', next ? (isAr ? 'تم استلام النقد في المكتب' : 'Cash received at office') : (isAr ? 'تم التراجع عن التسليم للمكتب' : 'Office handover undone'), 'success',
    next ? undoAction(() => undoOfficeHandover(id)) : null);  // the way back the row's own Undo button already takes
  // render() already schedules scoped icon creation (IconQueue.schedule(app)),
  // so the old follow-up full-document lucide.createIcons() was pure waste.
  render();
}

// Backwards-compatible wrapper (mark as received)
function markOfficeHandover(itemId) {
  setOfficeHandover(itemId, true);
}

function undoOfficeHandover(itemId) {
  setOfficeHandover(itemId, false);
}

// The statuses a picker offers, as server/delivery_workflow.py: all to an editor of the record
// (or an admin); a deliveries.* grant alone only the workflow's next moves (TRANSITIONS).
function deliveryStatusChoices(item, module = 'receipts') {
  if (canActOnRecord(module, 'edit', item.createdBy || item.creatorId)) return DELIVERY_STATUSES;
  const from = String(((state.receipts || []).find(r => r && r.id === item.id) || item).deliveryStatus || '').trim();
  const next = { '': ['Needs Delivery', 'In Progress', 'Office'], Office: ['Needs Delivery', 'In Progress', 'Canceled'], 'Needs Delivery': ['In Progress', 'Canceled', 'Office'], 'In Progress': ['Canceled'] }[from] || [];
  return DELIVERY_STATUSES.filter(s => s === (from || 'Needs Delivery') || (next.includes(s) && can('deliveries', s === 'In Progress' ? 'accept' : 'assign')));
}

// "Delete mission" (remove from delivery tracking) without deleting the receipt itself.
async function removeDeliveryMission(itemId, sure) {
  const id = String(itemId || '');
  if (!id) return;

  const isAr = state.language === 'ar';
  const roleLower = String(state.currentUser?.role || '').toLowerCase();
  if (!roleLower) {
    showNotification(isAr ? 'رفض الوصول' : 'Access Denied', isAr ? 'يرجى تسجيل الدخول' : 'Please login', 'error');
    return;
  }
  if (roleLower === 'delivery') {
    showNotification(isAr ? 'غير مسموح' : 'Not Allowed', isAr ? 'لا يمكن للسائقين حذف مهام التوصيل.' : 'Drivers cannot delete delivery missions.', 'warning');
    return;
  }
  const receipt = state.receipts.find(r => r && !r._deleted && String(r.id) === id);
  // As the server: an editor of the receipt needs no deliveries.assign (deliveryStatusChoices offers them 'Office').
  if (!currentUserHasPermission('deliveries', 'assign') && !isCurrentUserAdmin()
      && !(receipt && canActOnRecord('receipts', 'edit', receipt.createdBy || receipt.creatorId))) {
    showNotification(isAr ? 'رفض الوصول' : 'Access Denied', isAr ? 'ليس لديك صلاحية إزالة مهام التوصيل' : 'You do not have permission to remove delivery missions', 'error');
    return;
  }

  if (!receipt) {
    showNotification(isAr ? 'خطأ' : 'Error', isAr ? 'وصل التوصيل غير موجود' : 'Delivery receipt not found', 'error');
    return;
  }

  const ds = String(receipt.deliveryStatus || '').trim();
  if (ds === 'Delivered') {
    showNotification(
      state.language === 'ar' ? 'غير مسموح' : 'Not Allowed',
      state.language === 'ar'
        ? 'لا يمكن إزالة مهمة تم توصيلها. استخدم تسليم المكتب (تراجع) أو أدرها من شاشة الوصولات.'
        : 'Delivered missions cannot be removed. Use Office Handover (Undo) or manage the receipt from the Receipts screen.',
      'warning'
    );
    return;
  }
  if ((ds === 'In Progress' || ds === 'Canceled') && !canActOnRecord('receipts', 'edit', receipt.createdBy || receipt.creatorId)) {
    showNotification(isAr ? 'غير مسموح' : 'Not Allowed', isAr ? 'هذه المهمة قيد التنفيذ أو ملغاة بالفعل؛ ألغِها بدلاً من ذلك، أو اطلب ذلك ممن يستطيع تعديل الوصل.' : 'This job is already in progress or canceled; cancel it instead, or ask someone who can edit the receipt.', 'warning');
    return;
  }

  const removeMsg = state.language === 'ar'
    ? 'إزالة مهمة التوصيل هذه؟\n\nسيتم إلغاء تعيين السائق وإزالتها من عمليات التوصيل.\nسيبقى الوصل في شاشة الوصولات.'
    : 'Remove this delivery mission?\n\nThis will unassign the driver and remove it from Delivery Operations.\nThe receipt will remain in Receipts.';
  // Asked once; after a yes every check above runs again on the record as it is then.
  if (!sure) return await appConfirm(removeMsg, 'delete') && removeDeliveryMission(itemId, 1);

  const nowIso = new Date().toISOString();
  const uid = state.currentUser?.id || '';
  const nextHistory = Array.isArray(receipt.deliveryHistory) ? [...receipt.deliveryHistory] : [];
  nextHistory.push({ ts: nowIso, userId: uid, action: 'MISSION_REMOVED' });

  const sd0 = (receipt.statusDetail && typeof receipt.statusDetail === 'object') ? receipt.statusDetail : {};
  const nextStatusDetail = { ...sd0 };
  if (String(receipt.status || '').trim() === 'Not Paid' && String(nextStatusDetail.notPaidCollection || '').trim() === 'delivery') {
    nextStatusDetail.notPaidCollection = 'office';
  }

  const saved = await updateRecord(state.receipts, id, {
    deliveryStatus: 'Office',
    deliveryPersonId: '',
    acceptedDate: '',
    deliveryCancelReason: '',
    deliveryCancelledAt: '',
    deliveryCancelledBy: '',
    isReceivedInOffice: false,
    receivedInOfficeAt: '',
    officeHandover: false,
    officeHandoverAt: '',
    deliveryHistory: nextHistory,
    statusDetail: nextStatusDetail
  });
  if (!saved) return;

  showNotification(state.language === 'ar' ? 'تمت الإزالة' : 'Removed', state.language === 'ar' ? 'تمت إزالة مهمة التوصيل' : 'Delivery mission removed', 'success');
  render();
  if (window.lucide) lucide.createIcons();
}

// Show delivery details modal
function showDeliveryDetails(itemId) {
  const isAr = state.language === 'ar';
  // Check if it's a receipt or an ad
  const isReceipt = state.receipts.find(r => r.id === itemId);
  const ad = isReceipt || state.ads.find(a => a.id === itemId);
  if (!ad) return;
  
  const customer = state.customers.find(c => c.id === ad.customerId);
  const deliveryUsers = getVisibleRecords(state.users).filter(u => isDeliveryRole(u.role));
  const deliveryPerson = ad.deliveryPersonId ? deliveryUsers.find(u => u.id === ad.deliveryPersonId) : null;
  const receivedInOffice = _isReceivedInOffice(ad);
  const roleLower = String(state.currentUser?.role || '').toLowerCase();
  const canOffice = roleLower !== 'delivery' && (currentUserHasPermission('deliveries', 'markCollected') || isCurrentUserAdmin());
  const editHandler = isReceipt ? 'editReceipt' : 'editAd';
  const canPickDriver = !ad.deliveryPersonId || can('deliveries', 'reassign') || canActOnRecord(isReceipt ? 'receipts' : 'ads', 'edit', ad.createdBy || ad.creatorId);
  const isItemPaid = isReceipt ? ad.isPaid === true : getAdPaymentState(ad) === 'paid';
  // markAsCollected ignores a Delivered item, so a delivered but underpaid job (Not Paid, Delivered,
  // 450 of 500 collected) offered a button that closed the modal and did nothing. Collect only an open
  // job; the cash a driver holds from a delivered one goes to the office, as on the Deliveries card.
  const detailDeliveryStatus = String(ad.deliveryStatus || '');
  const canMarkCollected = !isItemPaid && detailDeliveryStatus !== 'Delivered' && detailDeliveryStatus !== 'Canceled';
  const offersOfficeHandover = isItemPaid || (detailDeliveryStatus === 'Delivered' && _getCollectedCashLocal(ad) > 0);
  // For an unpaid debt receipt show what is actually LEFT to collect (net of
  // company coverage), never the gross a driver must no longer demand.
  const detailDebtTarget = (isReceipt && getReceiptDebtType(ad) !== 'none')
    ? getReceiptCollectionTarget(ad)
    : null;
  const detailAmountLocal = detailDebtTarget ? detailDebtTarget.amountLocal : (ad.amountLocal || 0);
  const detailAmountUSD = detailDebtTarget ? detailDebtTarget.amountUSD : (ad.amountUSD || 0);
  const detailCoveredUSD = isReceipt ? Math.max(parseFloat(ad.companyCoveredUSD) || 0, 0) : 0;
  
  const modal = document.getElementById('app-modal') || document.createElement('div');
  modal.id = 'app-modal';
  modal.className = 'mobile-dialog-overlay fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/60 backdrop-blur-sm animate-fade-in';
  modal.onclick = (e) => { if (e.target === modal) { modal.remove(); } };
  
  modal.innerHTML = `
    <div class="glass-panel rounded-2xl p-6 w-full max-w-lg animate-slide-up" onclick="event.stopPropagation()">
      <div class="flex items-center justify-between mb-6">
        <h2 class="text-xl font-bold text-slate-800 dark:text-white flex items-center space-x-2">
          <span class="w-10 h-10 rounded-xl bg-gradient-to-br from-indigo-500 to-purple-600 flex items-center justify-center">
            <i data-lucide="truck" class="w-5 h-5 text-white"></i>
          </span>
          <span>${isAr ? 'تفاصيل التوصيل' : 'Delivery Details'}</span>
        </h2>
        <button onclick="this.closest('#app-modal').remove()" class="w-8 h-8 rounded-lg bg-slate-100 dark:bg-slate-700 flex items-center justify-center hover:bg-slate-200 dark:hover:bg-slate-600 transition-colors">
          <i data-lucide="x" class="w-4 h-4 text-slate-600 dark:text-slate-300"></i>
        </button>
      </div>
      
      <div class="space-y-4">
        <!-- Customer Info -->
        <div class="p-4 rounded-xl bg-gradient-to-r from-indigo-50 to-purple-50 dark:from-indigo-900/20 dark:to-purple-900/20 border border-indigo-100 dark:border-indigo-800">
          <div class="flex items-center space-x-3">
            <div class="w-12 h-12 rounded-xl bg-gradient-to-br from-indigo-500 to-purple-600 flex items-center justify-center text-white font-bold text-lg shadow-lg">
              ${Security.escapeHtml(String(customer?.name || ad.customerName || '').trim().charAt(0) || '?')}
            </div>
            <div>
              <h3 class="font-bold text-slate-800 dark:text-white">${Security.escapeHtml(customer?.name || ad.customerName || (isAr ? 'غير معروف' : 'Unknown'))}</h3>
              <p class="text-sm text-slate-500 flex items-center space-x-1">
                <i data-lucide="phone" class="w-3 h-3"></i>
                <span>${ad.phoneNumber || customer?.phones?.[0] ? phoneLtrHtml(ad.phoneNumber || customer.phones[0]) : (isAr ? 'لا يوجد هاتف' : 'No phone')}</span>
              </p>
            </div>
          </div>
        </div>
        
        <!-- Amount Details -->
        <div class="grid grid-cols-2 gap-3">
          <div class="p-4 rounded-xl bg-emerald-50 dark:bg-emerald-900/20 border border-emerald-100 dark:border-emerald-800">
            <div class="text-xs text-emerald-600 dark:text-emerald-400 font-medium mb-1">${detailDebtTarget ? (isAr ? 'المطلوب تحصيله (د.ل)' : 'To collect (LYD)') : (isAr ? 'المبلغ (د.ل)' : 'Amount (LYD)')}</div>
            <div class="text-2xl font-black text-emerald-700 dark:text-emerald-300">${(detailAmountLocal || 0).toLocaleString('en-US')}</div>
          </div>
          <div class="p-4 rounded-xl bg-blue-50 dark:bg-blue-900/20 border border-blue-100 dark:border-blue-800">
            <div class="text-xs text-blue-600 dark:text-blue-400 font-medium mb-1">${detailDebtTarget ? (isAr ? 'المطلوب تحصيله ($)' : 'To collect (USD)') : (isAr ? 'المبلغ ($)' : 'Amount (USD)')}</div>
            <div class="text-2xl font-black text-blue-700 dark:text-blue-300">${fmtUsd((detailAmountUSD || 0))}</div>
          </div>
        </div>
        ${detailCoveredUSD > 0.005 ? `
        <div class="px-4 py-2 rounded-xl bg-violet-50 dark:bg-violet-900/20 border border-violet-200 dark:border-violet-800 text-xs font-bold text-violet-700 dark:text-violet-300 flex items-center gap-2">
          <i data-lucide="landmark" class="w-4 h-4"></i>
          <span>${isAr ? `غطّت الشركة ${fmtUsd(detailCoveredUSD)} من هذا الدين` : `Company covered ${fmtUsd(detailCoveredUSD)} of this debt`}</span>
        </div>` : ''}
        
        <!-- Status & Driver -->
        <div class="grid grid-cols-2 gap-3">
          <div class="p-3 rounded-xl bg-slate-50 dark:bg-slate-800/50 border border-slate-200 dark:border-slate-700">
            <div class="text-xs text-slate-500 font-medium mb-2">${t('status')}</div>
            ${roleLower === 'delivery'
              ? `<div class="w-full px-3 py-2 rounded-lg text-sm font-medium text-slate-700 dark:text-slate-200">${trStatus(ad.deliveryStatus)}</div>`
              : `<select onchange="updateDeliveryStatus('${ad.id}', this.value); this.closest('#app-modal').remove();" class="w-full glass-input px-3 py-2 rounded-lg text-sm font-medium">
              ${deliveryStatusChoices(ad, isReceipt ? 'receipts' : 'ads').map(s => `<option value="${s}" ${ad.deliveryStatus === s ? 'selected' : ''}>${trStatus(s)}</option>`).join('')}
            </select>`}
          </div>
          <div class="p-3 rounded-xl bg-slate-50 dark:bg-slate-800/50 border border-slate-200 dark:border-slate-700">
            <div class="text-xs text-slate-500 font-medium mb-2">${isAr ? 'السائق' : 'Driver'}</div>
            ${roleLower === 'delivery' || !canPickDriver
              ? `<div class="w-full px-3 py-2 rounded-lg text-sm font-medium text-slate-700 dark:text-slate-200">${Security.escapeHtml(deliveryPerson?.name || (isAr ? 'غير مُعيَّن' : 'Unassigned'))}</div>`
              : `<select onchange="if (this.value) { assignDelivery('${ad.id}', this.value); this.closest('#app-modal').remove(); }" class="w-full glass-input px-3 py-2 rounded-lg text-sm font-medium">
              ${/* assignDelivery ignores an empty driver, so "Unassigned" is only the label of a job with no listed driver, never a choice that looks like removing one (that is the Office status). */ ''}
              ${deliveryPerson ? '' : `<option value="" selected disabled>${isAr ? 'غير مُعيَّن' : 'Unassigned'}</option>`}
              ${deliveryUsers.map(u => `<option value="${u.id}" ${ad.deliveryPersonId === u.id ? 'selected' : ''}>${Security.escapeHtml(u.name || '')}</option>`).join('')}
            </select>`}
          </div>
        </div>
        
        <!-- Tracking Info -->
        <div class="p-4 rounded-xl bg-slate-50 dark:bg-slate-800/50 border border-slate-200 dark:border-slate-700">
          <div class="text-xs text-slate-500 font-medium mb-3">${isAr ? 'معلومات التتبع' : 'Tracking Information'}</div>
          <div class="space-y-2 text-sm">
            <div class="flex justify-between">
              <span class="text-slate-500">${isAr ? 'طريقة الدفع' : 'Payment Method'}:</span>
              <span class="font-medium">${ad.paymentMethod ? trMethod(ad.paymentMethod) : (isAr ? 'غير متوفر' : 'N/A')}</span>
            </div>
            <div class="flex justify-between">
              <span class="text-slate-500">${isAr ? 'بطاقة واصل' : 'Wasil Card'}:</span>
              <span class="font-mono">${ad.deliveryCardNumber || (isAr ? 'غير متوفر' : 'N/A')}</span>
            </div>
            <div class="flex justify-between">
              <span class="text-slate-500">${isAr ? 'مُحصَّل' : 'Collected'}:</span>
              <span class="${isItemPaid ? 'text-emerald-600 font-bold' : 'text-amber-600'}">${isItemPaid ? (isAr ? 'نعم' : 'Yes') : (isAr ? 'لا' : 'No')}</span>
            </div>
            <div class="flex justify-between">
              <span class="text-slate-500">${isAr ? 'التسليم للمكتب' : 'Office Handover'}:</span>
              <span class="${receivedInOffice ? 'text-emerald-600 font-bold' : 'text-amber-600'}">${receivedInOffice ? (isAr ? 'نعم' : 'Yes') : (isAr ? 'لا' : 'No')}</span>
            </div>
            <div class="flex justify-between">
              <span class="text-slate-500">${isAr ? 'تاريخ الإنشاء' : 'Created'}:</span>
              <span>${formatDateShort(ad.createdAt || ad.date)}</span>
            </div>
          </div>
        </div>
        
        <!-- Actions -->
        <div class="flex space-x-3">
          ${canMarkCollected ? `
            <button onclick="markAsCollected('${ad.id}'); this.closest('#app-modal').remove();" class="flex-1 btn-shine bg-gradient-to-r from-emerald-500 to-teal-600 text-white px-4 py-3 rounded-xl font-bold flex items-center justify-center space-x-2">
              <i data-lucide="dollar-sign" class="w-5 h-5"></i>
              <span>${isAr ? 'تسجيل التحصيل' : 'Mark Collected'}</span>
            </button>
          ` : !offersOfficeHandover ? '' : !receivedInOffice ? `
            ${canOffice ? `
              <button onclick="markOfficeHandover('${ad.id}'); this.closest('#app-modal').remove();" class="flex-1 btn-shine bg-gradient-to-r from-purple-500 to-indigo-600 text-white px-4 py-3 rounded-xl font-bold flex items-center justify-center space-x-2">
                <i data-lucide="hand" class="w-5 h-5"></i>
                <span>${isAr ? 'تسليم للمكتب' : 'Office Handover'}</span>
              </button>
            ` : `
              <div class="flex-1 px-4 py-3 rounded-xl bg-amber-100 dark:bg-amber-900/30 text-amber-700 dark:text-amber-300 font-bold flex items-center justify-center space-x-2">
                <i data-lucide="clock" class="w-5 h-5"></i>
                <span>${isAr ? 'بانتظار المكتب' : 'Pending Office'}</span>
              </div>
            `}
          ` : `
            <div class="flex-1 px-4 py-3 rounded-xl bg-emerald-100 dark:bg-emerald-900/30 text-emerald-700 dark:text-emerald-300 font-bold flex items-center justify-center space-x-2">
              <i data-lucide="check-circle" class="w-5 h-5"></i>
              <span>${isAr ? 'تم الاستلام' : 'Received'}</span>
            </div>
          `}
          ${roleLower !== 'delivery' ? `<button onclick="${editHandler}('${ad.id}'); this.closest('#app-modal').remove();" class="btn-shine bg-slate-100 dark:bg-slate-700 text-slate-700 dark:text-slate-300 px-4 py-3 rounded-xl font-bold flex items-center justify-center space-x-2">
            <i data-lucide="edit" class="w-5 h-5"></i>
            <span>${t('edit')}</span>
          </button>` : ''}
          ${canOffice && receivedInOffice ? `
            <button onclick="undoOfficeHandover('${ad.id}'); this.closest('#app-modal').remove();" class="btn-shine bg-rose-100 dark:bg-rose-900/30 text-rose-700 dark:text-rose-300 px-4 py-3 rounded-xl font-bold flex items-center justify-center space-x-2">
              <i data-lucide="rotate-ccw" class="w-5 h-5"></i>
              <span>${isAr ? 'تراجع' : 'Undo'}</span>
            </button>
          ` : ''}
        </div>
      </div>
    </div>
  `;
  
  document.body.appendChild(modal);
  IconQueue.schedule(modal);
}

// Paged like the Deliveries log: every job ever assigned at once froze a driver's phone on each redraw.
// The limit outlives live-sync redraws; a new filter, sign-in or driver starts again at 30.
const DELIVERY_DASHBOARD_PAGE_SIZE = 30;
let _deliveryDashboardShowLimit = DELIVERY_DASHBOARD_PAGE_SIZE;
let _deliveryDashboardScope = '';

function loadMoreDeliveryDashboard() {
  _deliveryDashboardShowLimit += DELIVERY_DASHBOARD_PAGE_SIZE;
  render();
}

function renderDeliveryDashboard() {
  const isAr = state.language === 'ar';
  const filterStatus = String(state.deliveryDashboardFilterStatus || 'all');
  const uid = String(state.currentUser?.id || '');
  const receiptDeliveries = getVisibleRecords(state.receipts)
    .filter(r =>
      r &&
      String(r.deliveryPersonId || '') === uid &&
      (String(r.deliveryStatus || '') !== 'Office' || (
        String(r.status || '').trim() === 'Not Paid' &&
        String((r.statusDetail && typeof r.statusDetail === 'object' ? r.statusDetail.notPaidCollection : '') || '').trim() === 'delivery'
      ))
    )
    .map(r => ({
      ...r,
      isReceipt: true,
      deliveryStatus: String(r.deliveryStatus || '').trim() || 'Needs Delivery',
      amountLocal: r.amountLocal || 0,
      amountUSD: r.amountUSD || 0
    }));

  const myDeliveries = [...receiptDeliveries]
    .sort((a, b) => new Date(b.createdAt || b.date || 0) - new Date(a.createdAt || a.date || 0));
  const needsDelivery = myDeliveries.filter(ad => ad.deliveryStatus === 'Needs Delivery');
  const inProgress = myDeliveries.filter(ad => ad.deliveryStatus === 'In Progress');
  const delivered = myDeliveries.filter(ad => ad.deliveryStatus === 'Delivered');
  // Cash held by driver = delivered items that have NOT been handed over to the office yet
  const heldByDriver = delivered.filter(d => !_isReceivedInOffice(d) && _getCollectedCashLocal(d) > 0);
  const cashHeldByDriver = heldByDriver.reduce((sum, ad) => sum + _getCollectedCashLocal(ad), 0);

  let visibleDeliveries = myDeliveries;
  if (filterStatus === 'Needs Delivery') visibleDeliveries = needsDelivery;
  if (filterStatus === 'In Progress') visibleDeliveries = inProgress;
  if (filterStatus === 'Delivered') visibleDeliveries = delivered;
  // "Held" filter shows items driver is holding (delivered but not handed to office)
  if (filterStatus === 'Held') visibleDeliveries = heldByDriver;
  if (visibleDeliveries === myDeliveries) {  // the job on the way, then the jobs to accept, then held cash (each newest first): never an old open job on page 2
    const first = new Set([...inProgress, ...needsDelivery, ...heldByDriver]);
    visibleDeliveries = [...first, ...myDeliveries.filter(d => !first.has(d))];
  }
  const scope = JSON.stringify([uid, _serverLiveSync.sessionEpoch]);
  if (scope !== _deliveryDashboardScope) {
    _deliveryDashboardScope = scope;
    _deliveryDashboardShowLimit = DELIVERY_DASHBOARD_PAGE_SIZE;
  }
  const remainingDeliveries = visibleDeliveries.length - _deliveryDashboardShowLimit;
  const customersById = new Map();
  for (const c of state.customers || []) if (c && !customersById.has(c.id)) customersById.set(c.id, c);
  
  // The four counters are tabs: each says how many jobs it lists.
  const driverTabs = [['all', isAr ? 'الكل' : 'All', myDeliveries], ['Needs Delivery', trStatus('Needs Delivery'), needsDelivery], ['In Progress', trStatus('In Progress'), inProgress],
    ['Delivered', trStatus('Delivered'), delivered], ['Held', isAr ? 'بحوزة السائق' : 'Held', heldByDriver]].map(([key, words, rows]) => [key, `setDeliveryDashboardFilter('${key}')`, words, rows.length]);

  return `
    <div class="driver-home space-y-4 animate-fade-in-up">
      <div class="page-header flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 class="text-2xl font-bold text-slate-800 dark:text-white">${isAr ? 'لوحة التوصيل' : 'Delivery Dashboard'}</h1>
          <p class="text-sm text-slate-500 mt-1">${isAr ? `مرحباً، ${Security.escapeHtml(state.currentUser?.name || '')}!` : `Welcome, ${Security.escapeHtml(state.currentUser?.name || '')}!`}</p>
        </div>
        <div class="flex items-center gap-2">
          <button type="button" onclick="refreshDeliveryDashboard()" class="management-button" title="${isAr ? 'حدِّث لرؤية آخر التحديثات' : 'Refresh to see latest updates'}"><i data-lucide="refresh-cw" class="w-4 h-4"></i>${isAr ? 'تحديث' : 'Refresh'}</button>
          <button type="button" onclick="handleLogout()" class="management-button"><i data-lucide="log-out" class="w-4 h-4"></i>${t('logout')}</button>
        </div>
      </div>
      ${renderQuickTabs('driver-job-tabs', isAr ? 'توصيلاتي حسب الحالة' : 'My deliveries by status', filterStatus, driverTabs)}
      ${cashHeldByDriver > 0 ? `<p class="driver-cash"><i data-lucide="wallet"></i><span>${isAr ? 'نقد بحوزتك لم يُسلَّم للمكتب بعد' : 'Cash with you, not yet handed to the office'}: <strong><bdi>${fmtLyd(cashHeldByDriver)}</bdi></strong></span></p>` : ''}
      <h2 class="text-lg font-bold text-slate-800 dark:text-white">${isAr ? 'توصيلاتي' : 'My Deliveries'}</h2>
      ${visibleDeliveries.length === 0 ? `<p class="text-center text-slate-500 py-8">${isAr ? 'لا توجد توصيلات لهذا الفلتر' : 'No deliveries for this filter'}</p>` : `
        <div class="driver-jobs">
          ${visibleDeliveries.slice(0, _deliveryDashboardShowLimit).map(ad => {
            const customer = customersById.get(ad.customerId);
            const amounts = _deliveryDisplayAmounts(ad);
            const phone = String(ad.phoneNumber || customer?.phones?.[0] || '').trim();
            const wa = phone ? buildWhatsAppLink(phone) : '';
            const displayFinalNo = ad.finalReceiptNo || ad.serialNumber || '';
            const displayTempNo = ad.tempReceiptNo || '';
            const status = String(ad.deliveryStatus || '');
            // These are receipts: their history is showReceiptEditHistory (showAdEditHistory looks in state.ads
            // and did nothing), behind receipts.viewHistory. The Delivery Driver preset lacks it: no chip.
            const edits = can('receipts', 'viewHistory') ? ((Array.isArray(ad.editHistory) ? ad.editHistory.length : 0) || Number(ad.editCount || 0)) : 0;
            // After completion: the fee collected, who paid it, and its HIGHER/LOWER variance vs the quoted fee.
            const feeRaw = status === 'Delivered' ? (ad.actualDeliveryFeeCollected ?? ad.deliveryFeeCollected) : null;
            const shopPaid = String(ad.deliveryFeePaidBy || 'customer') === 'shop';
            return `
              <article class="driver-job" data-driver-job="${Security.escapeHtml(String(ad.id || ''))}">
                <header>
                  <h3>${Security.escapeHtml(customer?.name || (isAr ? 'غير معروف' : 'Unknown'))}</h3>
                  <span class="delivery-${Security.escapeHtml(status.toLowerCase().replace(' ', ''))}">${Security.escapeHtml(trStatus(status))}</span>
                </header>
                <p class="driver-job-ref">${displayTempNo || displayFinalNo ? `${isAr ? 'الوصل' : 'Receipt'}: ${displayTempNo && displayFinalNo ? `${displayTempNo} → ${displayFinalNo}` : (displayTempNo ? `${displayTempNo} ${isAr ? '(مؤقت)' : '(Temp)'}` : displayFinalNo)} · ` : ''}${phone ? phoneLtrHtml(phone) : (isAr ? 'لا يوجد هاتف' : 'No phone')}</p>
                <div class="driver-job-facts">
                  <div><span>${getReceiptDebtType(ad) === 'none' ? (isAr ? 'المبلغ' : 'Amount') : (isAr ? 'المطلوب تحصيله' : 'To collect')}</span><strong><bdi>${fmtLyd(amounts.local)}</bdi></strong><small><bdi>${fmtUsd(amounts.usd)}</bdi></small></div>
                  ${ad.quotedDeliveryFee !== undefined && ad.quotedDeliveryFee !== null ? `<div><span>${isAr ? 'الرسوم المتفق عليها' : 'Quoted fee'}</span><strong><bdi>${fmtLyd(ad.quotedDeliveryFee)}</bdi></strong></div>` : ''}
                </div>
                ${ad.deliveryPlaceName ? `<p class="driver-job-line"><span>${isAr ? 'المنطقة' : 'Area'}</span><b>${Security.escapeHtml(String(ad.deliveryPlaceName))}</b></p>` : ''}
                ${feeRaw === undefined || feeRaw === null ? '' : `<p class="driver-job-line"><span>${isAr ? 'قيمة التوصيل المُحصَّلة' : 'Fee collected'}</span><b class="${shopPaid ? 'is-danger' : ''}"><bdi>${fmtLyd(feeRaw)}</bdi> · ${shopPaid ? (isAr ? 'يتحملها المحل (خسارة)' : 'paid by shop (loss)') : (isAr ? 'دفعها العميل' : 'paid by customer')}${ad.feeDifferenceStatus && ad.feeDifferenceStatus !== 'SAME' ? ` (${ad.feeDifferenceStatus === 'HIGHER' ? '+' : '-'}<bdi>${fmtLyd(Math.abs(Number(ad.feeDiff) || 0))}</bdi> ${isAr ? 'عن المتفق عليه' : 'vs quoted'})` : ''}</b></p>`}
                ${ad.deliveryInstructions ? `<p class="driver-job-note"><b>${isAr ? 'تعليمات' : 'Instructions'}:</b> ${Security.escapeHtml(String(ad.deliveryInstructions))}</p>` : ''}
                ${ad.paymentMethod || edits ? `<div class="driver-job-tags">${ad.paymentMethod ? `<span class="payment-badge text-xs">${Security.escapeHtml(trMethod(ad.paymentMethod))}</span>` : ''}${edits ? `<button type="button" onclick="showReceiptEditHistory('${ad.id}')"><i data-lucide="history"></i>${edits}</button>` : ''}</div>` : ''}
                ${status === 'Needs Delivery' ? `<button type="button" onclick="acceptDelivery('${ad.id}')" class="driver-job-main"><i data-lucide="check"></i>${isAr ? 'قبول' : 'Accept'}</button>`
                  : status === 'In Progress' ? `<button type="button" onclick="openReceiptDeliveryCompletionModal('${ad.id}')" class="driver-job-main"><i data-lucide="check-circle"></i>${isAr ? 'تم التوصيل' : 'Mark delivered'}</button>`
                  : status === 'Delivered' ? `<p class="driver-job-done"><i data-lucide="check-circle"></i>${isAr ? 'مكتمل' : 'Complete'}</p>` : ''}
                <div class="driver-job-more">
                  ${phone ? `<a href="tel:${encodeURIComponent(normalizeDigitsAscii(phone))}">${isAr ? 'اتصال' : 'Call'}</a>
                  ${wa ? `<a href="${wa}" target="_blank" rel="noopener noreferrer">WhatsApp</a>` : ''}
                  <button type="button" data-phone="${Security.escapeHtml(phone)}" onclick='copyTextToClipboard(this.dataset.phone).then(ok => showNotification(ok ? ${JSON.stringify(isAr ? 'تم النسخ' : 'Copied')} : ${JSON.stringify(isAr ? 'فشل النسخ' : 'Copy Failed')}, ok ? ${JSON.stringify(isAr ? 'تم نسخ رقم الهاتف' : 'Phone number copied')} : ${JSON.stringify(isAr ? 'تعذّر نسخ رقم الهاتف' : 'Could not copy phone number')}, ok ? "success" : "error"))'>${isAr ? 'نسخ' : 'Copy'}</button>` : ''}
                  ${canShareDeliveryReceiptToWhatsApp(ad) ? `<button type="button" data-receipt-id="${Security.escapeHtml(String(ad.id || ''))}" onclick="showDeliveryWhatsAppPrompt(this.dataset.receiptId, this)" title="${isAr ? 'مشاركة معلومات التوصيل في مجموعة واتساب' : 'Share delivery information to a WhatsApp group'}">${isAr ? 'مشاركة للمجموعة' : 'Share to Group'}</button>` : ''}
                  ${status === 'Needs Delivery' || status === 'In Progress' ? `<button type="button" onclick="openDeliveryCancelModal('${ad.id}')" class="is-danger">${t('cancel')}</button>` : ''}
                </div>
              </article>`;
          }).join('')}
        </div>
        ${remainingDeliveries > 0 ? `<div class="flex justify-center pt-3"><button type="button" onclick="loadMoreDeliveryDashboard()" class="workspace-load-more"><i data-lucide="chevron-down" class="h-4 w-4"></i>${isAr ? `عرض المزيد (${remainingDeliveries} متبقي)` : `Load more (${remainingDeliveries} remaining)`}</button></div>` : ''}
      `}
    </div>
  `;
}

function setDeliveryDashboardFilter(status) {
  const next = String(status || 'all');
  // Don't toggle back to 'all' on double-click - stay on selected filter
  state.deliveryDashboardFilterStatus = next;
  _deliveryDashboardShowLimit = DELIVERY_DASHBOARD_PAGE_SIZE;
  render();
  if (window.lucide) lucide.createIcons();
}

// Manual refresh button for delivery dashboard - forces immediate sync from server
async function refreshDeliveryDashboard() {
  if (!state.currentUser) return;  // never a sync badge on the login screen
  if (!isServerModeEnabled()) {
    render();
    showNotification(state.language === 'ar' ? 'تم التحديث' : 'Refreshed', state.language === 'ar' ? 'تم تحديث اللوحة' : 'Dashboard refreshed', 'success');
    return;
  }

  // User-initiated: always show feedback, never wait for the slow threshold.
  updateSyncIndicator('syncing', { immediate: true });
  showNotification(state.language === 'ar' ? 'جارٍ المزامنة' : 'Syncing', state.language === 'ar' ? 'جارٍ جلب أحدث البيانات...' : 'Fetching latest data...', 'info');

  try {
    // Clear cache to force fresh data
    _collectionCache.receipts = { data: null, timestamp: 0, identity: '' };
    _collectionCache.customers = { data: null, timestamp: 0, identity: '' };
    _serverLiveSync.deliveryMarks = null;  // the next poll replaces all three lists too

    // Force immediate sync from server
    const [receipts, customers] = await Promise.all([
      apiLoadCollectionAll('receipts'),
      apiLoadCollectionAll('customers')
    ]);

    // Old shapes read as on every other load (docs/DATA_COMPATIBILITY.md): a raw customer {phone} lost
    // its Call link, an 'IN-PROGRESS' job its Mark delivered button. Local only, nothing is written back.
    if (Array.isArray(receipts)) {
      normalizeLegacyCollectionRecords('receipts', receipts);
      state.receipts = receipts;
    }
    if (Array.isArray(customers)) {
      normalizeLegacyCollectionRecords('customers', customers);
      state.customers = customers;
    }
    // The poll skips a download equal to the payload it installed last, and these lists replaced it:
    // forget it, and any marks a poll recorded during these reads, or a job unassigned or deleted right
    // after this Refresh stays on the list for good.
    _serverLiveSync.lastDeliverySig = _serverLiveSync.deliveryMarks = null;

    markCollectionDirty('receipts');
    markCollectionDirty('customers');
    saveState();

    render();
    if (window.lucide) lucide.createIcons();
    updateSyncIndicator('synced', { immediate: true });
    showNotification(state.language === 'ar' ? 'تم التحديث' : 'Refreshed', state.language === 'ar' ? 'تم تحديث اللوحة بأحدث البيانات' : 'Dashboard updated with latest data', 'success');
  } catch (e) {
    if (!state.currentUser || e?.code === 'SERVER_SESSION_CHANGED') return;  // signed out meanwhile
    console.error('Failed to refresh delivery dashboard:', e);
    updateSyncIndicator('error');
    showNotification(state.language === 'ar' ? 'فشل التحديث' : 'Refresh Failed', state.language === 'ar' ? 'تعذّر جلب أحدث البيانات. يرجى المحاولة مجدداً.' : 'Could not fetch latest data. Please try again.', 'error');
    // Still render with current data
    render();
  }
}

function _findAdForDeliveryModal(adId) {
  const aid = String(adId || '');
  const ad = state.ads.find(a => a && !a._deleted && String(a.id) === aid);
  return ad || null;
}

function openDeliveryCancelModal(itemId) {
  const isAr = state.language === 'ar';
  const rid = String(itemId || '');
  const receipt = _findReceiptForDeliveryModal(rid);
  const ad = receipt ? null : _findAdForDeliveryModal(rid);
  const item = receipt || ad;
  const itemType = receipt ? 'receipt' : 'ad';

  if (!item) {
    showNotification(isAr ? 'خطأ' : 'Error', isAr ? 'التوصيلة غير موجودة' : 'Delivery not found', 'error');
    return;
  }

  const roleLower = String(state.currentUser?.role || '').toLowerCase();
  if (roleLower === 'delivery') {
    if (String(item.deliveryPersonId || '') !== String(state.currentUser?.id || '')) {
      showNotification(isAr ? 'رفض الوصول' : 'Access Denied', isAr ? 'هذه التوصيلة غير مُعيَّنة لك' : 'This delivery is not assigned to you', 'error');
      return;
    }
  } else if (!roleLower) {
    showNotification(isAr ? 'رفض الوصول' : 'Access Denied', isAr ? 'يرجى تسجيل الدخول' : 'Please login', 'error');
    return;
  } else if (!can('deliveries', 'assign') && !canActOnRecord(receipt ? 'receipts' : 'ads', 'edit', item.createdBy || item.creatorId)) {
    return denyDeliveryAction();  // as updateDeliveryStatus
  }

  if (String(item.deliveryStatus || '') === 'Delivered') {
    showNotification(isAr ? 'غير مسموح' : 'Not Allowed', isAr ? 'تم التوصيل بالفعل.' : 'Already delivered.', 'warning');
    return;
  }

  const customer = state.customers.find(c => c && !c._deleted && String(c.id) === String(item.customerId || ''));
  const phone = String(item.phoneNumber || customer?.phones?.[0] || '').trim();
  const ref = receipt
    ? String(receipt.tempReceiptNo || receipt.finalReceiptNo || receipt.serialNumber || receipt.id)
    : String(ad?.id || '');

  document.getElementById('delivery-cancel-modal')?.remove();
  const modal = document.createElement('div');
  modal.id = 'delivery-cancel-modal';
  modal.className = 'mobile-dialog-overlay fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/60 backdrop-blur-sm animate-fade-in';
  modal.onclick = (e) => { if (e.target === modal) modal.remove(); };

  modal.innerHTML = `
    <div class="glass-panel rounded-2xl p-6 w-full max-w-md animate-slide-up" onclick="event.stopPropagation()">
      <div class="flex items-center justify-between mb-4">
        <div class="flex items-center space-x-3">
          <span class="w-10 h-10 rounded-xl bg-gradient-to-br from-rose-500 to-pink-600 flex items-center justify-center">
            <i data-lucide="x-circle" class="w-5 h-5 text-white"></i>
          </span>
          <div>
            <div class="text-lg font-bold text-slate-800 dark:text-white">${isAr ? 'إلغاء التوصيل' : 'Cancel Delivery'}</div>
            <div class="text-xs text-slate-500">
              ${Security.escapeHtml(customer?.name || item.customerName || (isAr ? 'غير معروف' : 'Unknown'))}
              ${ref ? ` • ${itemType === 'receipt' ? (isAr ? 'وصل' : 'Receipt') : (isAr ? 'توصيل' : 'Delivery')} ${Security.escapeHtml(ref)}` : ''}
              ${phone ? ` • ${phoneLtrHtml(phone)}` : ''}
            </div>
          </div>
        </div>
        <button onclick="this.closest('#delivery-cancel-modal').remove()" class="w-8 h-8 rounded-lg bg-slate-100 dark:bg-slate-700 flex items-center justify-center hover:bg-slate-200 dark:hover:bg-slate-600 transition-colors">
          <i data-lucide="x" class="w-4 h-4 text-slate-600 dark:text-slate-300"></i>
        </button>
      </div>

      <div class="space-y-3">
        <div>
          <label class="block text-xs font-bold text-slate-600 dark:text-slate-400 mb-1">${isAr ? 'السبب *' : 'Reason *'}</label>
          <textarea id="delivery-cancel-reason" rows="3" class="w-full glass-input px-3 py-2 rounded-lg text-sm" placeholder="${isAr ? 'لماذا تقوم بالإلغاء؟' : 'Why are you cancelling?'}"></textarea>
        </div>
        <div class="flex space-x-2 pt-2 border-t border-slate-200 dark:border-slate-700">
          <button type="button" onclick="this.closest('#delivery-cancel-modal').remove()" class="flex-1 bg-slate-200 dark:bg-slate-700 px-4 py-2.5 rounded-lg text-sm font-bold hover:bg-slate-300">${isAr ? 'إغلاق' : 'Close'}</button>
          <button type="button" onclick='submitDeliveryCancel(${JSON.stringify(itemType)}, ${JSON.stringify(String(item.id || ""))})' class="flex-1 btn-shine bg-rose-600 text-white px-4 py-2.5 rounded-lg text-sm font-bold">
            ${isAr ? 'تأكيد الإلغاء' : 'Confirm Cancel'}
          </button>
        </div>
      </div>
    </div>
  `;

  document.body.appendChild(modal);
  IconQueue.schedule(modal);
}

// Double-taps are endemic on touch (iOS fires both clicks ~100-300ms apart) and the Confirm button stays
// live until the PATCH returns: a second tap rebuilt the history from the optimistic row and sent a second
// cancel. One delivery mutation per item in flight, the same Set as submitReceiptDeliveryCancel and
// markAsCollected; released in finally, so a failed save or a missing reason never locks the item.
async function submitDeliveryCancel(itemType, itemId) {
  const actionKey = String(itemId || '');
  if (_deliveryActionInFlight.has(actionKey)) return;
  _deliveryActionInFlight.add(actionKey);
  try {
    return await _submitDeliveryCancelOnce(itemType, itemId);
  } finally {
    _deliveryActionInFlight.delete(actionKey);
  }
}

async function _submitDeliveryCancelOnce(itemType, itemId) {
  const type = String(itemType || '');
  const id = String(itemId || '');
  const reason = String(document.getElementById('delivery-cancel-reason')?.value || '').trim();
  if (!reason) {
    showNotification(state.language === 'ar' ? 'تحقق' : 'Validation', state.language === 'ar' ? 'سبب الإلغاء مطلوب.' : 'Cancel reason is required.', 'error');
    return;
  }

  const nowIso = new Date().toISOString();
  const uid = state.currentUser?.id || '';
  let deferredServerAdsRefresh = null;

  if (type === 'receipt') {
    const receipt = _findReceiptForDeliveryModal(id);
    if (!receipt) return;
    const nextHistory = Array.isArray(receipt.deliveryHistory) ? [...receipt.deliveryHistory] : [];
    nextHistory.push({ ts: nowIso, userId: uid, action: 'CANCELLED_BY_DRIVER', reason });
    const receiptSaved = await updateRecord(state.receipts, receipt.id, {
      deliveryStatus: 'Canceled',
      deliveryCancelReason: reason,
      deliveryCancelledAt: nowIso,
      deliveryCancelledBy: uid,
      deliveryHistory: nextHistory
    });
    if (!receiptSaved) return;
    // The canceled delivery's debt will never be collected — release any ad
    // funding that was drawn from its due credit. In server mode the receipt
    // PATCH already releases those rows atomically; install the authoritative
    // ads instead of issuing stale generic ad PATCHes (which are forbidden).
    let releasedAds = 0;
    if (isServerModeEnabled()) {
      // Refresh the linked ads WITHOUT blocking the close (like the driver cancel): the receipt PATCH
      // committed, this view reads only its deliveryStatus, and ads reconcile soon or via live sync.
      const savedReceipt = state.receipts.find(row => row && String(row.id) === String(receipt.id)) || receipt;
      saveState();
      deferredServerAdsRefresh = () => {
        refreshAdsAfterReceiptServerCascade(savedReceipt).then((adRefresh) => {
          if (adRefresh && adRefresh.consistent) {
            saveState();
            RenderQueue.schedule('deliveryAdsCascade');
          } else {
            showNotification(
              state.language === 'ar' ? 'المزامنة معلقة' : 'Sync pending',
              state.language === 'ar' ? 'تم حفظ الإلغاء، وسيتم تحديث الإعلانات المرتبطة تلقائياً عند عودة الاتصال.' : 'Cancellation was saved. Linked ads will refresh automatically when the connection returns.',
              'warning'
            );
          }
        }).catch(() => {});
      };
    } else {
      try {
        releasedAds = await releaseCanceledDeliveryDueFunding(receipt.id);
      } catch (_) {
        return;
      }
    }
    if (releasedAds > 0) {
      showNotification(
        state.language === 'ar' ? 'تنبيه' : 'Notice',
        state.language === 'ar'
          ? `تم تحرير تمويل ${releasedAds} إعلان(ات) كان مأخوذاً من دين هذا التوصيل الملغى`
          : `Funding of ${releasedAds} ad(s) drawn from this canceled delivery's debt was released`,
        'warning'
      );
    }
  } else {
    const ad = _findAdForDeliveryModal(id);
    if (!ad) return;
    const nextHistory = Array.isArray(ad.deliveryHistory) ? [...ad.deliveryHistory] : [];
    nextHistory.push({ ts: nowIso, userId: uid, action: 'CANCELLED_BY_DRIVER', reason });
    const adSaved = await updateRecord(state.ads, ad.id, {
      deliveryStatus: 'Canceled',
      deliveryCancelReason: reason,
      deliveryCancelledAt: nowIso,
      deliveryCancelledBy: uid,
      deliveryHistory: nextHistory
    });
    if (!adSaved) return;
  }

  document.getElementById('delivery-cancel-modal')?.remove();
  document.getElementById('delivery-complete-modal')?.remove();
  // render(), not forceFullRender(): the rows were just replaced, so the identical-HTML skip cannot swallow it.
  render();
  showNotification(state.language === 'ar' ? 'أُلغيت' : 'Canceled', state.language === 'ar' ? 'تم إلغاء التوصيل' : 'Delivery canceled', 'success');
  // Kick off the (already committed) server-mode ads reconciliation AFTER the
  // close + render so the modal never hangs on a slow connection.
  if (deferredServerAdsRefresh) deferredServerAdsRefresh();
}

// Reconciliation day = the earliest terminal day (scheduled end or an earlier stop); Facebook gets
// the rest of that day to finalize spend, so the ad appears the next local day.
function getAdReconciliationCalendarDay(value) {
  const raw = String(value || '').trim();
  if (!raw) return null;
  const calendar = (!raw.includes('T') || /T00:00:00(\.000)?Z$/.test(raw)) ? raw.match(/^(\d{4})-(\d{2})-(\d{2})/) : null;  // a real timestamp (Meta) is parsed locally below
  if (calendar) {
    const year = Number(calendar[1]);
    const month = Number(calendar[2]) - 1;
    const day = Number(calendar[3]);
    const parsed = new Date(year, month, day);
    if (
      parsed.getFullYear() === year &&
      parsed.getMonth() === month &&
      parsed.getDate() === day
    ) return parsed;
    return null;
  }
  const parsed = new Date(raw);
  if (!Number.isFinite(parsed.getTime())) return null;
  return new Date(parsed.getFullYear(), parsed.getMonth(), parsed.getDate());
}

function getAdReconciliationStartDay(ad) {
  return getAdReconciliationCalendarDay(ad?.startDate);
}

function getAdReconciliationEndDay(ad) {
  // Meta still delivering an ad with no end time: not ended (its import stored end = start) until a
  // stop or pause. With an end time, endDate stands: Meta keeps an ad ACTIVE after its real end.
  if (ad?.metaAdId && !ad.metaEndTime && /^(ACTIVE|IN_PROCESS|PENDING_REVIEW|PREAPPROVED|WITH_ISSUES)$/.test(String(ad.metaEffectiveStatus).toUpperCase())) return null;
  return getAdReconciliationCalendarDay(ad?.endDate);
}

function getAdReconciliationStoppedDay(ad) {
  const raw = String(ad?.stoppedAt || '').trim();
  if (!raw) return null;
  const parsed = new Date(raw);
  if (!Number.isFinite(parsed.getTime())) return null;
  return new Date(parsed.getFullYear(), parsed.getMonth(), parsed.getDate());
}

function getAdReconciliationTriggerDay(ad) {
  const status = String(ad?.status || '').trim().toLowerCase();
  const endDay = getAdReconciliationEndDay(ad);
  const stoppedDay = status === 'stopped' ? getAdReconciliationStoppedDay(ad) : null;
  // Saving spend makes an ended ad Stopped (new stoppedAt): keep the earlier real day.
  if (endDay && stoppedDay) {
    return endDay.getTime() <= stoppedDay.getTime() ? endDay : stoppedDay;
  }
  return stoppedDay || endDay;
}

function getAdReconciliationAvailableDay(ad) {
  const triggerDay = getAdReconciliationTriggerDay(ad);
  if (!triggerDay) return null;
  const available = new Date(triggerDay.getTime());
  available.setDate(available.getDate() + 1);
  return available;
}

function isAdReconciliationEligible(ad) {
  if (!ad || ad._deleted || ad.recordType === 'receipt' || !Security.isValidRecordId(ad.id)) return false;
  const status = String(ad.status || '').trim().toLowerCase();
  if (status === 'canceled' || status === 'cancelled' || status === 'lost') return false;
  if (isMetaAdSetupPending(ad)) return false;  // unfinished Meta import: nothing to settle yet
  const refundType = String(ad.refundType || '').trim().toLowerCase();
  return !refundType || refundType === 'none';
}

function isAdReadyForReconciliation(ad, now = new Date()) {
  if (!isAdReconciliationEligible(ad)) return false;
  const available = getAdReconciliationAvailableDay(ad);
  const current = new Date(now);
  if (!available || !Number.isFinite(current.getTime())) return false;
  const today = new Date(current.getFullYear(), current.getMonth(), current.getDate());
  return today.getTime() >= available.getTime();
}

// The numbers a reconciliation card SHOWS. A linked ad reconciles against Meta's synced spend, so
// "customer informed" is judged against THAT remainder: a confirmation for another remainder is
// stale and the ad still needs attention (not badged done, sorted last or checkbox-locked; the
// readonly Meta input can never reset that control).
function getAdReconciliationDisplayState(ad) {
  const amountUSD = Math.max(Number(ad?.amountUSD) || 0, 0);
  const parsedSpent = Number(ad?.spentUSD);
  const hasSavedSpend = ad?.spentUSD !== undefined && ad?.spentUSD !== null && Number.isFinite(parsedSpent);
  const savedSpentUSD = hasSavedSpend ? Math.max(parsedSpent, 0) : 0;
  const metaSpendUSD = metaAdRealSpendUSD(ad);
  const frozenFinalSpendUSD = getFrozenFinalAdSpendUSD(ad);
  const finalSpendFrozen = frozenFinalSpendUSD !== null;
  const manualSpentOverride = ad?.manualSpentOverride === true;
  const metaSpendAuto = !finalSpendFrozen && metaSpendUSD !== null && metaSpendUSD <= amountUSD + 0.005;
  // Meta above budget: the budget is the most that can be recorded.
  const metaOverspend = !finalSpendFrozen && metaSpendUSD !== null && metaSpendUSD > amountUSD + 0.005;
  const displaySpentUSD = finalSpendFrozen
    ? frozenFinalSpendUSD
    : (metaSpendAuto ? metaSpendUSD : (metaOverspend ? amountUSD : (hasSavedSpend ? savedSpentUSD : null)));
  const informedApplies = displaySpentUSD !== null
    && getAdCustomerConfirmationState(ad, displaySpentUSD, amountUSD).existingConfirmationApplies === true;
  return {
    amountUSD,
    hasSavedSpend,
    savedSpentUSD,
    finalSpendFrozen,
    manualSpentOverride,
    metaSpendAuto,
    displaySpentUSD,
    remainingUSD: displaySpentUSD === null ? null : Math.max(amountUSD - displaySpentUSD, 0),
    informedApplies,
    staleConfirmation: ad?.remainingCustomerInformed === true && !informedApplies
  };
}

function isAdReconciliationDone(ad) {
  const st = getAdReconciliationDisplayState(ad);
  return st.informedApplies || ((st.finalSpendFrozen || st.hasSavedSpend) && st.remainingUSD <= 0.005);
}

function renderReconciliationView() {
  const isAr = state.language === 'ar';
  // Maps instead of a find() per card (3,000 finished ads x 2,000 customers was
  // millions of row visits); the list is capped at 150 cards per render.
  const _reconCustomersById = new Map((state.customers || []).map(c => [String(c.id), c]));
  const _reconPagesById = new Map((state.pages || []).map(p => [String(p.id), p]));
  // Done = informed, or a saved spend left nothing to return. Pending first,
  // newest-ended first: a just-ended ad must not sink past the 150-card cap.
  const done = new Map();
  const visibleAds = getVisibleRecords(state.ads)
    .filter(ad => isAdReadyForReconciliation(ad))
    .map(ad => {
      done.set(ad, isAdReconciliationDone(ad));
      return ad;
    })
    .sort((a, b) => (done.get(a) - done.get(b))
      || ((getAdReconciliationTriggerDay(b)?.getTime() || 0) - (getAdReconciliationTriggerDay(a)?.getTime() || 0)));
  const pendingCount = visibleAds.filter(ad => !done.get(ad)).length;
  // The ad's short number, as the Ads screen shows it with no filter on (the newest ad has the highest).
  const adNumbers = new Map(getAdsVisibleToCurrentUser().map((ad, index, all) => [String(ad.id), all.length - index]));
  return `
    <div class="ops-workspace ops-reconciliation">
      <header class="ops-hero">
        <div class="ops-hero-copy">
          <p class="ops-eyebrow"><i data-lucide="scale" class="w-4 h-4"></i>${isAr ? 'مراجعة المصروف النهائي' : 'Final spend review'}</p>
          <h1>${t('jobReconciliation')}</h1>
          <p>${isAr ? 'تظهر الإعلانات في اليوم التالي لانتهائها، أو بعد يوم من إيقافها.' : 'Ads appear the day after their scheduled end, or one day after they are stopped.'}</p>
        </div>
        <div class="ops-hero-count"><strong>${pendingCount}</strong><span>${isAr ? 'إعلانات جاهزة للمراجعة' : 'Ads ready for review'}</span></div>
      </header>
      <div class="ops-reconciliation-intro"><i data-lucide="list-checks" class="w-5 h-5"></i><p>${isAr ? 'راجع الميزانية والمصروف، أعد المتبقي للعميل، ثم سجّل تأكيد إبلاغه.' : 'Review budget and spend, return the remaining amount, then record your customer notification.'}</p></div>
      <div class="ops-reconciliation-records">
        ${visibleAds.length === 0 ? `<div class="ops-empty">
          <i data-lucide="calendar-check" class="w-9 h-9 mx-auto mb-3 text-emerald-500"></i>
          <p class="font-medium">${isAr ? 'لا توجد إعلانات منتهية تحتاج إلى تسوية الآن' : 'No finished ads need reconciliation now'}</p>
        </div>` : `
          <div class="ops-reconciliation-grid">
            ${visibleAds.slice(0, 150).map(ad => {
              const id = String(ad.id);
              const safeId = Security.escapeHtml(id);
              const customer = _reconCustomersById.get(String(ad.customerId));
              const page = _reconPagesById.get(String(ad.pageId || ad.page));
              // Start with Meta's synced spend, but keep the final amount
              // editable. A saved correction remains authoritative later.
              const {
                amountUSD, hasSavedSpend, finalSpendFrozen, manualSpentOverride, metaSpendAuto,
                displaySpentUSD, remainingUSD,
                informedApplies: informed, staleConfirmation
              } = getAdReconciliationDisplayState(ad);
              const canReconcile = canActOnRecord('ads', 'stopAd', ad.creatorId || ad.createdBy);
              const adStatus = String(ad.status || '').trim().toLowerCase();
              const startDay = getAdReconciliationStartDay(ad);
              const endDay = getAdReconciliationEndDay(ad);
              const stoppedDay = adStatus === 'stopped' ? getAdReconciliationStoppedDay(ad) : null;
              const statusVisual = adStatus === 'stopped'
                ? {
                    card: 'border-rose-300 border-l-rose-500 bg-rose-50/50 dark:border-rose-800 dark:border-l-rose-500 dark:bg-rose-950/20',
                    badge: 'bg-rose-100 text-rose-700 dark:bg-rose-900/40 dark:text-rose-300',
                    label: isAr ? 'متوقف' : 'Stopped'
                  }
                : adStatus === 'paused'
                  ? {
                      card: 'border-violet-300 border-l-violet-500 bg-violet-50/50 dark:border-violet-800 dark:border-l-violet-500 dark:bg-violet-950/20',
                      badge: 'bg-violet-100 text-violet-700 dark:bg-violet-900/40 dark:text-violet-300',
                      label: isAr ? 'متوقف مؤقتاً' : 'Paused'
                    }
                  : {
                      card: 'border-amber-300 border-l-amber-500 bg-amber-50/50 dark:border-amber-800 dark:border-l-amber-500 dark:bg-amber-950/20',
                      badge: 'bg-amber-100 text-amber-700 dark:bg-amber-900/40 dark:text-amber-300',
                      label: isAr ? 'انتهى' : 'Ended'
                    };
              const informedBy = state.users.find(u => String(u.id) === String(ad.remainingCustomerInformedBy || ''));
              const reconCustomer = Security.escapeHtml(customer?.name || ad.customerName || (isAr ? 'العميل' : 'the customer'));
              const reconWords = reconciliationWords(remainingUSD, customer?.name || ad.customerName || (isAr ? 'العميل' : 'the customer'), hasSavedSpend);
              const informedDetails = informed
                ? [
                    informedBy?.name || '',
                    ad.remainingCustomerInformedAt ? fmtDay(ad.remainingCustomerInformedAt, true) : ''
                  ].filter(Boolean).join(' • ')
                : '';
              return `<section class="ops-reconciliation-card ${statusVisual.card}" data-reconciliation-card="${safeId}">
                <header class="ops-reconciliation-header">
                  <span class="ops-record-icon" aria-hidden="true"><i data-lucide="megaphone" class="w-5 h-5"></i></span>
                  <div class="ops-record-identity">
                    <p class="ops-eyebrow">${isAr ? 'إعلان' : 'Ad'} <bdi>#${Security.escapeHtml(String(ad.displayNumber || adNumbers.get(id) || id))}</bdi></p>
                    <h2>${Security.escapeHtml(customer?.name || ad.customerName || (isAr ? 'عميل غير معروف' : 'Unknown customer'))}</h2>
                    <p>${Security.escapeHtml(page?.name || (isAr ? 'بدون صفحة' : 'No page'))}</p>
                    ${ad.metaAdName ? `<p class="ops-ad-name">${Security.escapeHtml(String(ad.metaAdName))}</p>` : ''}
                  </div>
                  <span class="ops-reconciliation-state ${statusVisual.badge}">${statusVisual.label}</span>
                </header>
                <div class="ops-reconciliation-timeline">
                  <span><i data-lucide="calendar" class="w-4 h-4"></i>${isAr ? 'البداية' : 'Start'}: ${fmtDay(startDay) || '-'}</span>
                  <span>${stoppedDay ? (isAr ? 'تم إيقافه' : 'Stopped') : (isAr ? 'الانتهاء' : 'End')}: ${fmtDay(stoppedDay || endDay) || '-'}</span>
                </div>
                <p id="reconciliation-result-${safeId}" class="ops-reconciliation-result" data-customer="${reconCustomer}">${Security.escapeHtml(reconWords[0])}</p>
                <div class="ops-reconciliation-money">
                  <div class="ops-reconciliation-budget">
                    <span class="ops-field-label">${isAr ? 'ميزانية الإعلان' : 'Ad budget'}</span>
                    <strong><bdi>${fmtUsd(amountUSD)}</bdi></strong>
                    <small>${isAr ? 'المبلغ المخطط للإعلان' : 'Planned ad amount'}</small>
                  </div>
                  <div class="ops-reconciliation-spend">
                    <label for="reconciliation-spent-${safeId}" class="ops-field-label">${isAr ? 'المصروف الفعلي على فيسبوك ($)' : 'Actual Facebook spend (USD)'}</label>
                    <input id="reconciliation-spent-${safeId}" type="text" inputmode="decimal" value="${displaySpentUSD === null ? '' : displaySpentUSD.toFixed(2)}" placeholder="0.00" oninput="sanitizeMoneyInput(this); updateReconciliationPreview('${safeId}')" class="ops-spend-input" ${canReconcile ? '' : 'disabled'} />
                  </div>
                  <div class="ops-reconciliation-remaining">
                    <span class="ops-field-label">${isAr ? 'المتبقي الذي سيعود للعميل' : 'Remaining returned to customer'}</span>
                    <strong id="reconciliation-remaining-${safeId}">${remainingUSD === null ? '—' : fmtUsd(remainingUSD)}</strong>
                  </div>
                </div>
                ${manualSpentOverride ? `<p class="ops-spend-source ops-spend-source--corrected"><i data-lucide="badge-check" class="h-4 w-4"></i><span>${isAr ? 'هذا هو المصروف النهائي المصحح والمحفوظ. يمكنك تعديله مرة أخرى.' : 'This is the saved corrected final spend. You can edit it again.'}</span></p>` : (metaSpendAuto ? `<p class="ops-spend-source"><i data-lucide="refresh-cw" class="h-4 w-4"></i><span>${isAr ? `معبأ من Meta (آخر مزامنة: ${metaAdsFormatDate(ad.metaSyncedAt, true)}). صححه قبل الحفظ إذا كان المبلغ النهائي مختلفاً.` : `Prefilled from Meta (last sync: ${metaAdsFormatDate(ad.metaSyncedAt, true)}). Correct it before saving if the final amount is different.`}</span></p>` : '')}
                <div class="ops-reconciliation-progress">
                  <span class="ops-reconciliation-state ${informed ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/40 dark:text-emerald-300' : (hasSavedSpend ? 'bg-blue-100 text-blue-700 dark:bg-blue-900/40 dark:text-blue-300' : 'bg-amber-100 text-amber-700 dark:bg-amber-900/40 dark:text-amber-300')}">
                    <i data-lucide="${informed ? 'check-check' : hasSavedSpend ? 'check' : 'clock-3'}" class="w-4 h-4"></i>
                    ${informed ? (isAr ? 'تم إبلاغ العميل' : 'Customer informed') : (hasSavedSpend ? (isAr ? 'تم حفظ المصروف' : 'Spend saved') : (isAr ? 'تحتاج تسوية' : 'Needs reconciliation'))}
                  </span>
                </div>
                <label class="ops-informed-control ${informed ? 'is-confirmed' : ''}">
                  <input id="reconciliation-informed-${safeId}" type="checkbox" class="mt-0.5 h-5 w-5 shrink-0 accent-emerald-600" ${informed ? 'checked disabled' : ''} ${!informed && (remainingUSD === null || remainingUSD <= 0 || !canReconcile) ? 'disabled' : ''} />
                  <span class="min-w-0">
                    <span class="block text-sm font-bold text-slate-800 dark:text-slate-100">${isAr ? 'أؤكد أنني أبلغت العميل بالمبلغ المتبقي' : 'I confirm that I told the customer about the remaining amount'}</span>
                    <span id="reconciliation-informed-help-${safeId}" class="block text-xs ${staleConfirmation ? 'font-bold text-amber-700 dark:text-amber-300' : 'text-slate-500'}">${staleConfirmation
                      ? (isAr
                          ? `تغيّر المبلغ المتبقي${remainingUSD === null ? '' : ` إلى ${fmtUsd(remainingUSD)}`} بعد تأكيدك السابق. أبلغ العميل بالمبلغ الجديد ثم حدّد هذا المربع.`
                          : `The remaining amount changed${remainingUSD === null ? '' : ` to ${fmtUsd(remainingUSD)}`} since your earlier confirmation. Tell the customer the new amount, then check this box.`)
                      : (informedDetails ? Security.escapeHtml(informedDetails) : (isAr ? 'يمكن تحديد هذا بعد إدخال مصروف فعلي أقل من الميزانية. وإذا تغيّر المصروف يجب تأكيد المبلغ الجديد.' : 'Check this after entering spend below the budget. If the spend changes, confirm the new amount again.'))}</span>
                  </span>
                </label>
                <div class="ops-reconciliation-save">
                  <button id="reconciliation-submit-${safeId}" type="button" onclick="confirmStopAd('${safeId}', 'reconciliation')" class="ops-button ops-button--primary" ${canReconcile ? '' : 'disabled'}><i data-lucide="check" class="w-4 h-4"></i><span id="reconciliation-submit-label-${safeId}"${hasSavedSpend ? ' data-saved="1"' : ''}>${reconWords[1]}</span></button>
                </div>
                ${!canReconcile ? `<p class="mt-2 text-xs text-rose-600">${isAr ? 'ليس لديك صلاحية تسوية هذا الإعلان.' : 'You do not have permission to reconcile this ad.'}</p>` : ''}
              </section>`;
            }).join('')}
          </div>
          ${visibleAds.length > 150 ? `<p class="mt-3 text-center text-xs text-slate-500">${isAr ? `عرض 150 من ${visibleAds.length}` : `Showing 150 of ${visibleAds.length}`}</p>` : ''}
        `}
      </div>
    </div>
  `;
}

let _userSearchTimer = null;
function updateUserSearch(value) {
  state.userSearch = Security.sanitizeInput(String(value || ''), { maxLength: 160 });
  // Debounced scoped swap: a synchronous full render() per keystroke froze
  // typing on phones and re-built the whole view for every character.
  if (_userSearchTimer) clearTimeout(_userSearchTimer);
  _userSearchTimer = setTimeout(() => {
    _userSearchTimer = null;
    updateUsersViewFiltered();
  }, 80);
}

function updateUsersViewFiltered() {
  swapViewParts('users', renderUsersView, ['users-grid', 'users-count', 'user-quick-filters']);
}

function applyUserRoleFilter(role) {
  state.userRoleFilter = ['all', 'Admin', 'Employee', 'Delivery'].includes(role) ? role : 'all';
  render();
}

function renderUsersView() {
  const isAr = state.language === 'ar';
  const allVisibleUsers = getVisibleRecords(state.users);
  // foldSearchText on BOTH sides (Arabic digits + unhamza'd spellings).
  const userSearch = foldSearchText(String(state.userSearch || '').trim());
  const userRoleFilter = String(state.userRoleFilter || 'all');
  const searchedUsers = !userSearch ? allVisibleUsers : allVisibleUsers.filter(user => [user.name, user.email, user.role]
    .some(value => foldSearchText(value).includes(userSearch)));
  const usersOfRole = role => searchedUsers.filter(user => String(user.role || '') === role);
  const visibleUsers = userRoleFilter === 'all' ? searchedUsers : usersOfRole(userRoleFilter);
  const isAdmin = isCurrentUserAdmin();
  const canAddUsers = canManageUsersAction('add');
  const canEditUsers = canManageUsersAction('edit');
  const canDeleteUsers = canManageUsersAction('delete');
  const canManagePerms = canManageUsersAction('managePermissions');
  const visibleAdsForUsers = getVisibleRecords(state.ads);
  const visibleReceiptsForUsers = getVisibleRecords(state.receipts);
  const adsByCreator = new Map();
  const paidDeliveriesByDriver = new Map();
  const deliveredReceiptsByDriver = new Map();
  const deliveryStatsByDriver = new Map();
  const recordDerivedDeliveryStats = item => {
    const driverId = String(item?.deliveryPersonId || '');
    if (!driverId) return;
    const status = String(item?.deliveryStatus || '');
    const summary = deliveryStatsByDriver.get(driverId) || { totalAssigned: 0, accepted: 0, collected: 0 };
    summary.totalAssigned += 1;
    if (item?.acceptedDate || status === 'In Progress' || status === 'Delivered') summary.accepted += 1;
    if (status === 'Delivered') summary.collected += 1;
    deliveryStatsByDriver.set(driverId, summary);
  };
  visibleAdsForUsers.forEach(ad => {
    recordDerivedDeliveryStats(ad);
    const creatorId = String(ad.createdBy || ad.creatorId || '');
    if (creatorId) adsByCreator.set(creatorId, (adsByCreator.get(creatorId) || 0) + 1);
    const driverId = String(ad.deliveryPersonId || '');
    if (driverId && getAdPaymentState(ad) === 'paid') {
      paidDeliveriesByDriver.set(driverId, (paidDeliveriesByDriver.get(driverId) || 0) + 1);
    }
  });
  visibleReceiptsForUsers.forEach(receipt => {
    recordDerivedDeliveryStats(receipt);
    const driverId = String(receipt.deliveryPersonId || '');
    if (!driverId || receipt.deliveryStatus !== 'Delivered') return;
    const summary = deliveredReceiptsByDriver.get(driverId) || { count: 0, fees: 0, feesShop: 0 };
    summary.count += 1;
    const _feeLYD = Number(receipt.deliveryFeeCollected ?? receipt.actualDeliveryFeeCollected ?? 0) || 0;
    summary.fees += _feeLYD;
    // Fees the shop/owner covered (free delivery, paid from shop cash) are a
    // loss, not driver earnings from the customer. Unset payer = customer.
    if (String(receipt.deliveryFeePaidBy || 'customer') === 'shop') summary.feesShop += _feeLYD;
    deliveredReceiptsByDriver.set(driverId, summary);
  });

  return `
    <div class="space-y-6 animate-fade-in-up">
      <div class="page-header flex flex-col items-stretch gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 class="text-3xl font-bold text-slate-800 dark:text-white">${t('users')}</h1>
          <p id="users-count" class="text-sm text-slate-500 mt-1">${isAr ? `${visibleUsers.length}${visibleUsers.length !== allVisibleUsers.length ? ` من ${allVisibleUsers.length}` : ''} مستخدم في النظام` : `${visibleUsers.length}${visibleUsers.length !== allVisibleUsers.length ? ` of ${allVisibleUsers.length}` : ''} system users`}</p>
        </div>
        ${canAddUsers ? `
        <button onclick="showUserModal()" class="btn-shine w-full sm:w-auto bg-indigo-600 text-white px-4 py-2 rounded-xl font-bold flex items-center justify-center space-x-2">
          <i data-lucide="user-plus" class="w-4 h-4"></i>
          <span>${t('addUser')}</span>
        </button>
        ` : ''}
      </div>

      <div class="smart-filter-panel glass-panel rounded-2xl p-4">
        <div class="smart-filter-primary">
          <div class="smart-search-field">
            <label for="user-search" class="sr-only">${isAr ? 'بحث في المستخدمين' : 'Search users'}</label>
            <i data-lucide="search" class="h-5 w-5"></i>
            <input id="user-search" type="search" value="${Security.escapeHtml(state.userSearch || '')}" oninput="updateUserSearch(this.value)" placeholder="${isAr ? 'ابحث بالاسم أو البريد أو الدور...' : 'Search by name, email or role...'}" autocomplete="off" />
          </div>
          ${renderQuickTabs('user-quick-filters', isAr ? 'فلتر الدور' : 'Role filter', userRoleFilter, [
            ['all', "applyUserRoleFilter('all')", isAr ? 'الكل' : 'All', searchedUsers.length],
            ['Admin', "applyUserRoleFilter('Admin')", isAr ? 'مدير' : 'Admins', usersOfRole('Admin').length],
            ['Employee', "applyUserRoleFilter('Employee')", isAr ? 'موظف' : 'Employees', usersOfRole('Employee').length],
            ['Delivery', "applyUserRoleFilter('Delivery')", isAr ? 'سائق' : 'Drivers', usersOfRole('Delivery').length]
          ])}
        </div>
      </div>

      <div id="users-grid" class="workspace-directory-grid">
        ${visibleUsers.length === 0 ? `<div class="col-span-full glass-panel rounded-2xl p-12 text-center"><i data-lucide="user-search" class="mx-auto mb-4 h-14 w-14 text-slate-300"></i><p class="text-slate-500">${isAr ? 'لا يوجد مستخدمون يطابقون البحث' : 'No users match your search'}</p></div>` : visibleUsers.map(u => {
          const userAdsCount = adsByCreator.get(String(u.id)) || 0;
          const deliveredAdsCount = paidDeliveriesByDriver.get(String(u.id)) || 0;
          const deliverySummary = deliveredReceiptsByDriver.get(String(u.id)) || { count: 0, fees: 0, feesShop: 0 };
          const deliveryFeesLYD = deliverySummary.fees;
          const deliveryFeesShopLYD = deliverySummary.feesShop || 0;
          const deliveryStats = deliveryStatsByDriver.get(String(u.id)) || { totalAssigned: 0, accepted: 0, collected: 0 };
          
          const __userCard = `
            <div class="glass-panel rounded-xl p-5 hover:scale-[1.02] transition-transform">
              <div class="flex items-start justify-between mb-4">
                <div class="flex items-center space-x-3 flex-1">
                  <div class="w-14 h-14 bg-gradient-to-br from-indigo-500 to-purple-600 rounded-full flex items-center justify-center text-white font-bold text-xl shadow-lg">
                    ${String(u.name || 'U').charAt(0)}
                  </div>
                  <div class="flex-1">
                    <h3 class="font-bold text-lg text-slate-800 dark:text-white">${Security.escapeHtml(u.name || '')}</h3>
                    <div class="flex items-center space-x-2 mt-1">
                      <span class="text-xs px-2 py-1 ${isAdminRole(u.role) ? 'bg-rose-100 text-rose-700 dark:bg-rose-900/30 dark:text-rose-300' : isDeliveryRole(u.role) ? 'bg-blue-100 text-blue-700 dark:bg-blue-900/30 dark:text-blue-300' : 'bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-300'} rounded-full font-medium">${isAr ? (({ 'Admin': 'مدير', 'Employee': 'موظف', 'Delivery': 'سائق توصيل' })[u.role] || u.role) : u.role}</span>
                      ${u.id === state.currentUser?.id ? `<span class="text-xs text-indigo-600 font-medium">${isAr ? '(أنت)' : '(You)'}</span>` : ''}
                    </div>
                  </div>
                </div>
                <div class="flex space-x-1">
                  ${isAdmin ? `
                    <button onclick="showWalletTopupModal('${u.id}')" class="text-emerald-600 hover:text-emerald-700 p-1" title="${state.language === 'ar' ? 'شحن المحفظة' : 'Top up wallet'}">
                      <i data-lucide="banknote" class="w-4 h-4"></i>
                    </button>
                  ` : ''}
                  ${canManagePerms && u.id !== state.currentUser?.id && !isAdminRole(u.role) ? `
                    <button onclick="showPermissionsModal('${u.id}')" class="text-purple-600 hover:text-purple-700 p-1" title="${isAr ? 'إدارة الصلاحيات' : 'Manage Permissions'}">
                      <i data-lucide="shield" class="w-4 h-4"></i>
                    </button>
                  ` : ''}
                  ${u.id === state.currentUser?.id || (canEditUsers && (isAdmin || !isAdminRole(u.role))) ? `
                  <button onclick="editUser('${u.id}')" class="text-blue-600 hover:text-blue-700 p-1" title="${u.id === state.currentUser?.id ? (isAr ? 'تعديل ملفك الشخصي' : 'Edit Your Profile') : t('edit')}">
                    <i data-lucide="edit" class="w-4 h-4"></i>
                  </button>
                  ` : ''}
                  ${canDeleteUsers && u.id !== state.currentUser?.id && (isAdmin || !isAdminRole(u.role)) ? `
                    <button onclick="deleteUser('${u.id}')" class="text-rose-600 hover:text-rose-700 p-1" title="${t('delete')}">
                      <i data-lucide="trash-2" class="w-4 h-4"></i>
                    </button>
                  ` : ''}
                </div>
              </div>

              <div class="space-y-2 text-sm border-t border-slate-200 dark:border-slate-700 pt-3">
                <div class="flex items-center space-x-2 text-slate-600 dark:text-slate-400">
                  <i data-lucide="mail" class="w-4 h-4 text-slate-400"></i>
                  <span class="truncate">${Security.escapeHtml(u.email || '')}</span>
                </div>

                ${isDeliveryRole(u.role) ? `
                  <div class="mt-3 p-3 bg-blue-50 dark:bg-blue-900/20 rounded-lg space-y-1">
                    <div class="text-xs font-bold text-blue-700 dark:text-blue-300 uppercase mb-2">${isAr ? 'إحصائيات التوصيل' : 'Delivery Stats'}</div>
                    <div class="flex justify-between text-xs"><span>${isAr ? 'إجمالي المُعيَّن:' : 'Total Assigned:'}</span><span class="font-bold">${deliveryStats.totalAssigned}</span></div>
                    <div class="flex justify-between text-xs"><span>${isAr ? 'المقبول:' : 'Accepted:'}</span><span class="font-bold text-blue-600">${deliveryStats.accepted}</span></div>
                    <div class="flex justify-between text-xs"><span>${isAr ? 'المُحصَّل:' : 'Collected:'}</span><span class="font-bold text-emerald-600">${deliveryStats.collected}</span></div>
                    <div class="flex justify-between text-xs"><span>${isAr ? 'الرسوم المكتسبة:' : 'Fees Earned:'}</span><span class="font-bold text-purple-600 dark:text-purple-300">${fmtLyd(deliveryFeesLYD)}</span></div>
                    ${deliveryFeesShopLYD > 0 ? `<div class="flex justify-between text-xs"><span>${isAr ? 'رسوم يتحملها المحل (خسارة):' : 'Shop-paid Fees (Loss):'}</span><span class="font-bold text-rose-600 dark:text-rose-400">${fmtLyd(deliveryFeesShopLYD)}</span></div>` : ''}
                  </div>
                ` : ''}

                ${userAdsCount > 0 ? `
                  <div class="flex items-center space-x-2 text-xs text-slate-500 mt-2">
                    <i data-lucide="megaphone" class="w-3 h-3"></i>
                    <span>${isAr ? `أنشأ ${userAdsCount} إعلان` : `Created ${userAdsCount} ads`}</span>
                  </div>
                ` : ''}

                ${deliveredAdsCount > 0 ? `
                  <div class="flex items-center space-x-2 text-xs text-emerald-600 mt-2">
                    <i data-lucide="truck" class="w-3 h-3"></i>
                    <span>${isAr ? `وصَّل ${deliveredAdsCount} إعلان` : `Delivered ${deliveredAdsCount} ads`}</span>
                  </div>
                ` : ''}
                
                <!-- Permission Summary -->
                ${!isAdminRole(u.role) ? (() => {
                  const permSummary = getPermissionSummary(u.permissions || {});
                  return `
                    <div class="mt-3 p-3 bg-purple-50 dark:bg-purple-900/20 rounded-lg">
                      <div class="flex items-center justify-between mb-2">
                        <div class="flex items-center space-x-1">
                          <i data-lucide="shield" class="w-3 h-3 text-purple-600"></i>
                          <span class="text-[10px] font-bold text-purple-700 dark:text-purple-300 uppercase">${isAr ? 'الصلاحيات' : 'Permissions'}</span>
                        </div>
                        <span class="text-xs font-bold ${permSummary.percentage > 50 ? 'text-emerald-600' : 'text-purple-600'}">${permSummary.granted}/${permSummary.total}</span>
                      </div>
                      <div class="w-full h-1.5 bg-purple-200 dark:bg-purple-800 rounded-full overflow-hidden">
                        <div class="h-full bg-gradient-to-r from-purple-500 to-indigo-500 rounded-full transition-all" style="width: ${permSummary.percentage}%"></div>
                      </div>
                      ${canManagePerms ? `
                      <button onclick="showPermissionsModal('${u.id}')" class="mt-2 w-full text-xs text-purple-600 hover:text-purple-700 font-medium flex items-center justify-center space-x-1">
                        <i data-lucide="settings" class="w-3 h-3"></i>
                        <span>${isAr ? 'إدارة الوصول' : 'Manage Access'}</span>
                      </button>
                      ` : `
                        <div class="mt-2 text-[11px] text-slate-500 text-center">
                          ${state.language === 'ar' ? 'تحتاج صلاحية إدارة الصلاحيات' : 'Requires Manage Permissions'}
                        </div>
                      `}
                    </div>
                  `;
                })() : `
                  <div class="mt-3 p-3 bg-amber-50 dark:bg-amber-900/20 rounded-lg text-center">
                    <div class="flex items-center justify-center space-x-1 text-amber-700 dark:text-amber-300">
                      <i data-lucide="crown" class="w-4 h-4"></i>
                      <span class="text-xs font-bold">${isAr ? 'صلاحيات مدير كاملة' : 'Full Admin Access'}</span>
                    </div>
                  </div>
                `}
              </div>
            </div>
          `;
          return shellUserRow(u, __userCard, { canEditThisUser: u.id === state.currentUser?.id || (canEditUsers && (isAdmin || !isAdminRole(u.role))) });
        }).join('')}
      </div>
    </div>
  `;
}

// Audit entries as sentences (DESIGN.md section 8, template T8): who did what to which record. The
// entry's own message stays the source. A sign-in or sign-out by a known person is said in two words;
// the generic "Created receipts receipt_…" names the record as people know it (its number, its
// customer) when the record is on this device, and the internal id stays in View details; any other
// message is shown as stored, followed by the record's name when that is known and not in it already.
const AUDIT_KINDS = { customer: ['customer', 'عميل'], receipt: ['receipt', 'وصل'], page: ['page', 'صفحة'], ad: ['ad', 'إعلان'], user: ['user', 'مستخدم'],
  adCampaignRequest: ['ad request', 'طلب إعلان'], clothesProduct: ['Clothes product', 'منتج ملابس'], clothesOrder: ['Clothes order', 'طلب ملابس'], clothesShipment: ['Clothes shipment', 'شحنة ملابس'],
  walletTransaction: ['wallet transaction', 'حركة محفظة'], walletPaymentRequest: ['payment request', 'طلب دفع'], serviceSubscription: ['subscription', 'اشتراك'] };
const AUDIT_VERBS = { Created: ['created', 'إنشاء'], Updated: ['updated', 'تعديل'], Deleted: ['deleted', 'حذف'], Restored: ['restored', 'استعادة'] };
function auditRecordNamer(isAr) {
  const maps = {};
  const byId = key => maps[key] || (maps[key] = new Map((Array.isArray(state[key]) ? state[key] : []).filter(Boolean).map(r => [String(r.id), r])));
  return (type, id) => {   // { name, words }: "receipt D12 for X", "an ad for X", "customer X"; without a name "a receipt"
    const kind = String(type || '').replace(/s$/, '');
    const [en, ar] = AUDIT_KINDS[kind] || [kind, kind];
    let name = '', loose = true;   // loose: only "for X", so the kind keeps its article
    if (kind === 'user') name = getKnownUserNameById(id);
    else if (kind === 'customer' || kind === 'page') name = String(byId(kind + 's').get(id)?.name || '');
    else if (kind === 'receipt' || kind === 'ad') {
      const record = byId(kind + 's').get(id);
      const customer = record ? String(byId('customers').get(String(record.customerId))?.name || '') : '';
      const number = kind === 'receipt' && record ? shellReceiptNumber(record) : '';
      name = [number, customer && `${isAr ? 'للعميل' : 'for'} ${customer}`].filter(Boolean).join(' ');
      loose = !number;
    }
    if (kind !== 'receipt' && kind !== 'ad') loose = !name;
    const words = isAr ? `${loose ? ar : 'ال' + ar}${name ? ' ' + name : ''}` : `${loose ? `${/^[aeiou]/i.test(en) ? 'an' : 'a'} ${en}` : en}${name ? ' ' + name : ''}`;
    return { name, words };
  };
}
function auditWhat(log, known, isAr, record) {   // [after a colon?, what happened]
  const action = String(log.action || '').toLowerCase(), message = String(log.description || ''), id = String(log.resourceId || '');
  if (known && (action === 'login' || action === 'logout')) return [isAr, isAr ? (action === 'login' ? 'تسجيل دخول' : 'تسجيل خروج') : (action === 'login' ? 'signed in' : 'signed out')];
  // The server's two generic shapes: "Created receipts receipt_1…" (any collection) and "Ad create" (ads, Clothes orders and shipments).
  const generic = id && message.match(/^(Created|Updated|Deleted|Restored) (\w+) (\S+)(.*)$/), terse = id && log.resourceType && message.match(/^(?:Ad|Clothes order|Clothes shipment) (create|update|delete)$/);
  let verb = '', type = '', rest = '';
  if (generic && generic[3] === id) [, verb, type, , rest] = generic;
  else if (terse) [verb, type] = [{ create: 'Created', update: 'Updated', delete: 'Deleted' }[terse[1]], log.resourceType];
  if (verb) return [isAr, `${AUDIT_VERBS[verb][isAr ? 1 : 0]} ${record(type, id).words}${rest}`];
  const named = id && id !== String(log.userId || '') ? record(log.resourceType, id) : null;
  return [true, message + (named && named.name && !message.includes(named.name) ? `${message ? ' · ' : ''}${named.words}` : '')];
}
// "field: old → new", only where the entry stores both values (metadata.before and metadata.after).
function auditChange(log, isAr) {
  const { before, after } = log.metadata || {}, arrow = isAr ? '←' : '→';
  const plain = v => ['string', 'number', 'boolean'].includes(typeof v), fields = v => v && typeof v === 'object' && !Array.isArray(v);
  if (plain(before) && plain(after)) return before === after ? '' : `${before} ${arrow} ${after}`;
  if (!fields(before) || !fields(after)) return '';
  const changed = [...new Set([...Object.keys(before), ...Object.keys(after)])].filter(k => JSON.stringify(before[k]) !== JSON.stringify(after[k]));
  const shown = changed.filter(k => plain(before[k]) && plain(after[k])).slice(0, 3), more = changed.length - shown.length;
  return shown.length ? shown.map(k => `${k}: ${before[k]} ${arrow} ${after[k]}`).join(' · ') + (more ? (isAr ? ` · و${more} أخرى` : ` · and ${more} more`) : '') : '';
}

function renderAuditView() {
  const isAr = state.language === 'ar';
  // PERMISSION SCOPING: auditLogs.view sees all, viewOwn only their own; everything below derives from allLogs.
  const canViewAllLogs = can('auditLogs', 'view');
  const canViewOwnLogs = canViewAllLogs || currentUserHasPermission('auditLogs', 'viewOwn');
  const canExportLogs = can('auditLogs', 'export') && !isPackagedMobileApp();  // the app cannot save files
  const canClearLogs = can('auditLogs', 'clear');
  if (!canViewOwnLogs) return renderNoAccessView();
  // In server mode pull the authoritative, server-scoped trail (no-op when
  // fresh; re-renders this view when it arrives).
  refreshServerAuditLogs();
  const allLogs = getVisibleAuditLogs();
  // Arabic display text only; values, filters and unknown ids stay raw.
  const auditAr = { create: 'إنشاء', update: 'تعديل', delete: 'حذف', login: 'تسجيل دخول', logout: 'تسجيل خروج', restore: 'استعادة', cleanup: 'تنظيف', password_change: 'تغيير كلمة المرور', password_reset: 'إعادة تعيين كلمة المرور', password_reset_request: 'طلب إعادة تعيين كلمة المرور', password_change_failed: 'فشل تغيير كلمة المرور', password_change_blocked: 'حظر تغيير كلمة المرور', setup_admin: 'إعداد المدير', wallet_release: 'تحرير المحفظة', sync: 'مزامنة', automatic_sync: 'مزامنة تلقائية', link: 'ربط', transfer: 'تحويل', settle: 'تسوية', unsettle: 'إلغاء تسوية', stop: 'إيقاف', merge: 'دمج', review: 'مراجعة', submit: 'إرسال', status: 'تغيير حالة', payment: 'دفعة', import: 'استيراد', auth: 'مصادقة', data: 'بيانات', financial: 'مالي', general: 'عام' };
  const auditLabel = id => { const label = isAr && auditAr[String(id).toLowerCase()]; return typeof label === 'string' ? label : String(id).replace(/_/g, ' '); };
  const record = auditRecordNamer(isAr);
  const sentence = log => {   // [who, after a colon?, what]
    const known = getKnownUserNameById(log.userId) || (log.userName && log.userName !== log.userId && log.userName !== 'System' ? String(log.userName) : '');  // deleted staff by name
    const [colon, what] = auditWhat(log, !!known, isAr, record);
    return [known || log.userName || (isAr ? 'النظام' : 'System'), colon, what || auditLabel(log.action || '')];
  };
  // The server trail comes newest first (500 rows, then older pages): say so while older ones are not here.
  const auditPartial = isServerModeEnabled() && state.serverLogsComplete === false && allLogs.length > 0;
  const newest = isAr ? `أحدث ${allLogs.length.toLocaleString('en-US')} سجل` : `${allLogs.length.toLocaleString('en-US')} entries`;
  const loadOlderBtn = auditPartial ? `<button type="button" onclick="refreshServerAuditLogs({ older: true })" class="management-button mt-3 col-span-full">${isAr ? 'تحميل سجلات أقدم' : 'Load older entries'}</button>` : '';

  // Apply filters. foldSearchText on BOTH sides of the search so Arabic-Indic
  // digit queries and unhamza'd Arabic spellings match stored log fields.
  const auditSearchTerm = state.auditSearch ? foldSearchText(state.auditSearch) : '';
  let filteredLogs = allLogs.filter(log => {
    // Search filter
    if (auditSearchTerm) {
      const search = auditSearchTerm;
      const matchesSearch =
        foldSearchText(log.description || '').includes(search) ||
        foldSearchText(getKnownUserNameById(log.userId) || log.userName || '').includes(search) ||
        foldSearchText(log.action || '').includes(search) ||
        foldSearchText(log.resourceId || '').includes(search) ||
        foldSearchText(sentence(log)[2]).includes(search);  // the words on screen
      if (!matchesSearch) return false;
    }
    
    // Action filter
    if (state.auditActionFilter !== 'all' && log.action !== state.auditActionFilter) return false;
    
    // Category filter
    if (state.auditCategoryFilter !== 'all' && (log.category || 'general') !== state.auditCategoryFilter) return false;
    
    // Severity filter
    if (state.auditSeverityFilter !== 'all' && log.severity !== state.auditSeverityFilter) return false;
    
    // User filter
    if (state.auditUserFilter !== 'all' && log.userId !== state.auditUserFilter) return false;
    
    // Date range: new Date('2026-07-12') is UTC midnight (another local day off UTC), so each
    // boundary is built as LOCAL Y/M/D time to match whole calendar days in any timezone.
    const _localDayStart = (ymd) => {
      const [y, m, d] = String(ymd).split('-').map(Number);
      return new Date(y, (m || 1) - 1, d || 1, 0, 0, 0, 0);
    };
    if (state.auditDateFrom) {
      if (new Date(log.date) < _localDayStart(state.auditDateFrom)) return false;
    }
    if (state.auditDateTo) {
      const toDate = _localDayStart(state.auditDateTo);
      toDate.setHours(23, 59, 59, 999);
      if (new Date(log.date) > toDate) return false;
    }
    
    return true;
  });
  
  // Sort by date (newest first)
  filteredLogs.sort((a, b) => new Date(b.date) - new Date(a.date));
  
  // Pagination
  const totalLogs = filteredLogs.length;
  const totalPages = Math.ceil(totalLogs / state.auditPageSize);
  const currentPage = Math.min(state.auditPage, totalPages) || 1;
  const startIndex = (currentPage - 1) * state.auditPageSize;
  const paginatedLogs = filteredLogs.slice(startIndex, startIndex + state.auditPageSize);
  
  // Get unique values for filters
  const uniqueActions = [...new Set(allLogs.map(l => l.action).filter(Boolean))];
  const uniqueCategories = [...new Set(allLogs.map(l => l.category || 'general').filter(Boolean))];
  const uniqueUsers = [...new Set(allLogs.map(l => l.userId).filter(Boolean))];
  
  const hasActiveFilters = state.auditSearch || state.auditActionFilter !== 'all' || 
    state.auditCategoryFilter !== 'all' || state.auditSeverityFilter !== 'all' || 
    state.auditUserFilter !== 'all' || state.auditDateFrom || state.auditDateTo;
  const auditAdvancedFilterCount = [
    state.auditActionFilter !== 'all',
    state.auditCategoryFilter !== 'all',
    state.auditSeverityFilter !== 'all',
    state.auditUserFilter !== 'all',
    !!state.auditDateFrom,
    !!state.auditDateTo
  ].filter(Boolean).length;
  const auditAdvancedFiltersOpen = isWorkspaceFilterPanelExpanded('audit');
  
  const tool = (show, onclick, icon, words, title = '') => show ? `<button type="button" onclick="${onclick}" class="management-button"${title ? ` title="${title}"` : ''}><i data-lucide="${icon}" class="h-4 w-4"></i>${words}</button>` : '';
  // Local mode logs 'Create'/'Update'/'Delete' from addRecord/updateRecord/deleteRecord, and the receipt,
  // ad and page forms add their own 'create'/'update' for the same save; the server's trail is lowercase.
  // An exact match left every customer or rate saved on this device out of Creates and Updates. Per record,
  // the larger of the two spellings' counts: a form save (both) is one, an addRecord save (one) is one too.
  const countOf = action => {
    const perRecord = new Map();
    for (const l of allLogs) {
      const raw = String(l?.action || '');
      if (raw.toLowerCase() !== action) continue;
      const key = String(l.resourceId ?? '');
      const counts = perRecord.get(key) || [0, 0];
      counts[raw === action ? 0 : 1] += 1;
      perRecord.set(key, counts);
    }
    let total = 0;
    for (const [lower, other] of perRecord.values()) total += Math.max(lower, other);
    return total;
  };

  return `
    <div class="management-workspace audit-workspace" dir="${isAr ? 'rtl' : 'ltr'}">
      <header class="management-hero">
        <div class="management-hero-copy">
          <h1>${t('auditLogs')}</h1>
          <p>${isAr ? 'راجع ما تغيّر ومن قام به. افتح أي نشاط للاطلاع على تفاصيله.' : 'See what changed and who changed it. Open any activity for its full details.'} ${canViewAllLogs ? (isAr ? 'نشاط مساحة العمل حسب صلاحياتك.' : 'Workspace activity within your permissions.') : (isAr ? 'أنشطتك الشخصية فقط.' : 'Your own activity only.')}</p>
        </div>
        <div class="management-audit-actions">
          ${tool(canExportLogs, "exportAuditLogs('csv')", 'download', 'CSV')}
          ${tool(canExportLogs, "exportAuditLogs('json')", 'file-json', 'JSON')}
          ${tool(canExportLogs, 'backupAuditLogs()', 'archive', isAr ? 'نسخ احتياطي' : 'Backup', isAr ? 'إنشاء نسخة احتياطية كاملة من كل السجلات' : 'Create full backup of all logs')}
          ${tool(canClearLogs && !isServerModeEnabled(), 'restoreAuditLogs()', 'upload', isAr ? 'استرجاع' : 'Restore', isAr ? 'استرجاع السجلات من ملف نسخة احتياطية' : 'Restore logs from backup file')}
          ${tool(canClearLogs && isServerModeEnabled(), 'cleanupAuditLogs()', 'trash-2', isAr ? 'تنظيف' : 'Cleanup', isAr ? 'حذف سجلات التدقيق القديمة (يحتفظ بآخر سنة)' : 'Delete old audit logs (keeps last 1 year)')}
        </div>
      </header>

      <dl class="audit-facts" aria-label="${isAr ? 'ملخص الأنشطة المتاحة' : 'Available activity summary'}">${[
        [auditPartial ? (isAr ? newest : `Newest ${newest}`) : (isAr ? 'السجلات المتاحة لك' : 'Records available to you'), allLogs.length],
        [isAr ? 'إنشاء' : 'Creates', countOf('create')], [isAr ? 'تعديلات' : 'Updates', countOf('update')], [isAr ? 'حذف' : 'Deletes', countOf('delete')]
      ].map(([label, count]) => `<div><dt>${label}</dt><dd>${count.toLocaleString('en-US')}</dd></div>`).join('')}</dl>

      <!-- Filters -->
      <div class="smart-filter-panel management-card">
        <div class="smart-filter-primary">
          <!-- Search -->
          <div class="smart-search-field flex-1 relative">
            <label for="audit-search" class="sr-only">${isAr ? 'بحث في سجل التدقيق' : 'Search audit logs'}</label>
            <i data-lucide="search" class="w-5 h-5 absolute left-4 top-1/2 -translate-y-1/2 text-slate-400"></i>
            <input 
              type="text" 
              id="audit-search"
              placeholder="${isAr ? 'ابحث في السجلات بالوصف أو المستخدم أو الإجراء...' : 'Search logs by description, user, action...'}"
              value="${Security.escapeHtml(state.auditSearch || '')}"
              oninput="updateAuditFilter('search', this.value)"
              class="w-full pl-12 pr-4 py-3 bg-white dark:bg-slate-800 border-2 border-slate-200 dark:border-slate-700 rounded-xl text-sm font-medium focus:border-purple-500 focus:ring-2 focus:ring-purple-500/20 transition-all"
            />
            <span id="audit-search-clear">${state.auditSearch ? `<button type="button" aria-label="${isAr ? 'مسح البحث' : 'Clear search'}" onclick="clearAuditSearch()" class="absolute right-3 top-1/2 -translate-y-1/2 p-1 hover:bg-slate-100 dark:hover:bg-slate-700 rounded-full"><i data-lucide="x" class="w-4 h-4 text-slate-400"></i></button>` : ''}</span>
          </div>
          ${renderWorkspaceFilterToggle('audit', auditAdvancedFilterCount)}
        </div>

        <div id="audit-advanced-filters" class="workspace-advanced-panel ${auditAdvancedFiltersOpen ? '' : 'hidden'}" aria-hidden="${auditAdvancedFiltersOpen ? 'false' : 'true'}">
          <!-- Filter Dropdowns -->
          <div class="audit-filter-controls workspace-filter-grid">
            <select aria-label="${isAr ? 'الإجراء' : 'Action'}" onchange="updateAuditFilter('action', this.value)" class="px-3 py-2 bg-white dark:bg-slate-800 border-2 border-slate-200 dark:border-slate-700 rounded-xl text-xs font-medium ${state.auditActionFilter !== 'all' ? 'border-purple-500 bg-purple-50 dark:bg-purple-900/20' : ''}">
              <option value="all">${isAr ? 'كل الإجراءات' : 'All Actions'}</option>
              ${uniqueActions.map(a => `<option value="${Security.escapeHtml(a)}" ${state.auditActionFilter === a ? 'selected' : ''}>${Security.escapeHtml(auditLabel(a))}</option>`).join('')}
            </select>

            <select aria-label="${isAr ? 'الفئة' : 'Category'}" onchange="updateAuditFilter('category', this.value)" class="px-3 py-2 bg-white dark:bg-slate-800 border-2 border-slate-200 dark:border-slate-700 rounded-xl text-xs font-medium ${state.auditCategoryFilter !== 'all' ? 'border-purple-500 bg-purple-50 dark:bg-purple-900/20' : ''}">
              <option value="all">${isAr ? 'كل الفئات' : 'All Categories'}</option>
              <option value="auth" ${state.auditCategoryFilter === 'auth' ? 'selected' : ''}>🔐 ${isAr ? 'مصادقة' : 'Auth'}</option>
              <option value="data" ${state.auditCategoryFilter === 'data' ? 'selected' : ''}>💾 ${isAr ? 'بيانات' : 'Data'}</option>
              <option value="financial" ${state.auditCategoryFilter === 'financial' ? 'selected' : ''}>💰 ${isAr ? 'مالي' : 'Financial'}</option>
              <option value="general" ${state.auditCategoryFilter === 'general' ? 'selected' : ''}>📄 ${isAr ? 'عام' : 'General'}</option>
            </select>

            <select aria-label="${isAr ? 'الخطورة' : 'Severity'}" onchange="updateAuditFilter('severity', this.value)" class="px-3 py-2 bg-white dark:bg-slate-800 border-2 border-slate-200 dark:border-slate-700 rounded-xl text-xs font-medium ${state.auditSeverityFilter !== 'all' ? 'border-purple-500 bg-purple-50 dark:bg-purple-900/20' : ''}">
              <option value="all">${isAr ? 'كل درجات الخطورة' : 'All Severity'}</option>
              <option value="info" ${state.auditSeverityFilter === 'info' ? 'selected' : ''}>ℹ️ ${isAr ? 'معلومة' : 'Info'}</option>
              <option value="warning" ${state.auditSeverityFilter === 'warning' ? 'selected' : ''}>⚠️ ${isAr ? 'تحذير' : 'Warning'}</option>
              <option value="error" ${state.auditSeverityFilter === 'error' ? 'selected' : ''}>❌ ${isAr ? 'خطأ' : 'Error'}</option>
              <option value="critical" ${state.auditSeverityFilter === 'critical' ? 'selected' : ''}>🚨 ${isAr ? 'حرج' : 'Critical'}</option>
            </select>

            <select aria-label="${isAr ? 'المستخدم' : 'User'}" onchange="updateAuditFilter('user', this.value)" class="px-3 py-2 bg-white dark:bg-slate-800 border-2 border-slate-200 dark:border-slate-700 rounded-xl text-xs font-medium ${state.auditUserFilter !== 'all' ? 'border-purple-500 bg-purple-50 dark:bg-purple-900/20' : ''}">
              <option value="all">${isAr ? 'كل المستخدمين' : 'All Users'}</option>
              ${uniqueUsers.map(userId => {
                const user = state.users.find(u => u.id === userId);
                return `<option value="${Security.escapeHtml(userId)}" ${state.auditUserFilter === userId ? 'selected' : ''}>${Security.escapeHtml(user?.name || userId)}</option>`;
              }).join('')}
            </select>
            
            <input type="date" value="${Security.escapeHtml(state.auditDateFrom || '')}" onchange="updateAuditFilter('dateFrom', this.value)" class="px-3 py-2 bg-white dark:bg-slate-800 border-2 border-slate-200 dark:border-slate-700 rounded-xl text-xs font-medium ${state.auditDateFrom ? 'border-purple-500 bg-purple-50 dark:bg-purple-900/20' : ''}" title="${isAr ? 'من تاريخ' : 'From Date'}" />
            
            <input type="date" value="${Security.escapeHtml(state.auditDateTo || '')}" onchange="updateAuditFilter('dateTo', this.value)" class="px-3 py-2 bg-white dark:bg-slate-800 border-2 border-slate-200 dark:border-slate-700 rounded-xl text-xs font-medium ${state.auditDateTo ? 'border-purple-500 bg-purple-50 dark:bg-purple-900/20' : ''}" title="${isAr ? 'إلى تاريخ' : 'To Date'}" />
            
            ${hasActiveFilters ? `
              <button onclick="clearAuditFilters()" class="px-3 py-2 bg-rose-100 dark:bg-rose-900/30 text-rose-600 border-2 border-rose-200 dark:border-rose-800 rounded-xl text-xs font-bold hover:bg-rose-200 transition-all flex items-center space-x-1">
                <i data-lucide="x-circle" class="w-3 h-3"></i>
                <span>${isAr ? 'مسح' : 'Clear'}</span>
              </button>
            ` : ''}
          </div>
        </div>
      </div>

      <!-- Keep this boundary stable for the scoped search refresh. -->
      <div id="audit-results" class="management-audit-results">
        <div class="management-section-heading"><div><h2>${isAr ? 'تسلسل النشاط' : 'Activity timeline'}</h2><p role="status">${isAr ? `${totalLogs.toLocaleString('en-US')} سجل${hasActiveFilters ? ' يطابق الفلاتر' : ''}` : `${totalLogs.toLocaleString('en-US')} ${hasActiveFilters ? 'matching' : 'available'} entries`}</p></div><span class="management-storage-caption">${isAr ? 'الأحدث أولاً' : 'Newest first'}</span></div>
        ${paginatedLogs.length === 0 ? `
          <div class="p-12 text-center">
            <i data-lucide="${hasActiveFilters ? 'search-x' : 'file-clock'}" class="w-16 h-16 mx-auto text-slate-300 mb-4"></i>
            <p class="text-slate-500 font-medium">${hasActiveFilters ? (auditPartial ? (isAr ? `لا يوجد تطابق في ${newest}` : `No match in the newest ${newest}`) : (isAr ? 'لا توجد سجلات مطابقة للفلاتر' : 'No logs match your filters')) : (isAr ? 'لا توجد سجلات نشاط بعد' : 'No activity logs yet')}</p>${loadOlderBtn}
            ${hasActiveFilters ? `<button onclick="clearAuditFilters()" class="mt-4 text-purple-600 hover:text-purple-700 font-medium">${isAr ? 'مسح كل الفلاتر' : 'Clear all filters'}</button>` : ''}
          </div>
        ` : `
          <ol class="management-timeline" aria-label="${isAr ? 'الأنشطة' : 'Activities'}">
                ${paginatedLogs.map(log => {
                  const severity = log.severity || 'info';
                  const [who, colon, what] = sentence(log);
                  const change = auditChange(log, isAr);
                  const tags = [log.action && `<span class="management-action-tag">${Security.escapeHtml(auditLabel(log.action))}</span>`, `<span class="management-category-tag">${Security.escapeHtml(auditLabel(log.category || 'general'))}</span>`,
                    `<span class="management-severity-tag is-${Security.escapeHtml(severity)}">${Security.escapeHtml(isAr ? (({ info: 'معلومة', warning: 'تحذير', error: 'خطأ', critical: 'حرج' })[severity] || severity) : severity)}</span>`];
                  return `
                    <li class="management-timeline-item">
                      <span class="management-avatar" aria-hidden="true">${Security.escapeHtml(String(who).charAt(0).toUpperCase())}</span>
                      <div>
                        <p class="management-activity-description"><span class="management-activity-author"><strong>${Security.escapeHtml(who)}</strong></span>${colon ? ': ' : ' '}${Security.escapeHtml(what)}</p>
                        <p class="audit-row-meta"><time datetime="${Security.escapeHtml(String(log.date || ''))}">${fmtDay(log.date, true)}</time>${tags.filter(Boolean).map(tag => ` · ${tag}`).join('')}</p>
                        ${change ? `<p class="audit-row-change">${Security.escapeHtml(change)}</p>` : ''}
                      </div>
                      <button type="button" data-log-id="${Security.escapeHtml(String(log.id || ''))}" onclick="showLogDetails(this.dataset.logId)" class="management-button">${isAr ? 'عرض التفاصيل' : 'View details'}</button>
                    </li>
                  `;
                }).join('')}
          </ol>
          
          <!-- Pagination -->
          <div class="management-audit-pagination">
            <div class="management-pagination-summary">
              <span>${isAr ? 'عرض' : 'Show'}</span>
              <select aria-label="${isAr ? 'عدد السجلات في الصفحة' : 'Entries per page'}" onchange="updateAuditPageSize(this.value)" class="px-2 py-1 bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg text-xs">
                <option value="25" ${state.auditPageSize === 25 ? 'selected' : ''}>25</option>
                <option value="50" ${state.auditPageSize === 50 ? 'selected' : ''}>50</option>
                <option value="100" ${state.auditPageSize === 100 ? 'selected' : ''}>100</option>
                <option value="250" ${state.auditPageSize === 250 ? 'selected' : ''}>250</option>
              </select>
              <span>${isAr ? 'سجل' : 'entries'}</span>
              <span class="text-slate-400">|</span>
              <span>${isAr ? `عرض ${startIndex + 1}-${Math.min(startIndex + state.auditPageSize, totalLogs)} من ${totalLogs}` : `Showing ${startIndex + 1}-${Math.min(startIndex + state.auditPageSize, totalLogs)} of ${totalLogs}`}</span>
            </div>
            
            <nav class="management-page-buttons" aria-label="${isAr ? 'صفحات سجل النشاط' : 'Activity pages'}">
              <button aria-label="${isAr ? 'الصفحة الأولى' : 'First page'}" onclick="updateAuditPage(1)" ${currentPage === 1 ? 'disabled' : ''} class="px-3 py-1.5 rounded-lg text-xs font-medium ${currentPage === 1 ? 'bg-slate-100 text-slate-400 cursor-not-allowed' : 'bg-white dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 border border-slate-200 dark:border-slate-700'}">
                <i data-lucide="chevrons-left" class="w-3 h-3"></i>
              </button>
              <button aria-label="${isAr ? 'الصفحة السابقة' : 'Previous page'}" onclick="updateAuditPage(${currentPage - 1})" ${currentPage === 1 ? 'disabled' : ''} class="px-3 py-1.5 rounded-lg text-xs font-medium ${currentPage === 1 ? 'bg-slate-100 text-slate-400 cursor-not-allowed' : 'bg-white dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 border border-slate-200 dark:border-slate-700'}">
                <i data-lucide="chevron-left" class="w-3 h-3"></i>
              </button>
              
              <span class="px-3 py-1.5 text-xs font-bold text-slate-700 dark:text-slate-300">
                ${isAr ? `صفحة ${currentPage} من ${totalPages || 1}` : `Page ${currentPage} of ${totalPages || 1}`}
              </span>
              
              <button aria-label="${isAr ? 'الصفحة التالية' : 'Next page'}" onclick="updateAuditPage(${currentPage + 1})" ${currentPage >= totalPages ? 'disabled' : ''} class="px-3 py-1.5 rounded-lg text-xs font-medium ${currentPage >= totalPages ? 'bg-slate-100 text-slate-400 cursor-not-allowed' : 'bg-white dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 border border-slate-200 dark:border-slate-700'}">
                <i data-lucide="chevron-right" class="w-3 h-3"></i>
              </button>
              <button aria-label="${isAr ? 'الصفحة الأخيرة' : 'Last page'}" onclick="updateAuditPage(${totalPages})" ${currentPage >= totalPages ? 'disabled' : ''} class="px-3 py-1.5 rounded-lg text-xs font-medium ${currentPage >= totalPages ? 'bg-slate-100 text-slate-400 cursor-not-allowed' : 'bg-white dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 border border-slate-200 dark:border-slate-700'}">
                <i data-lucide="chevrons-right" class="w-3 h-3"></i>
              </button>
            </nav>
            ${loadOlderBtn}
          </div>
        `}
      </div>
      <p class="audit-storage-note"><i data-lucide="${isServerModeEnabled() ? 'cloud' : 'hard-drive'}" class="h-4 w-4"></i><span><strong>${isServerModeEnabled() ? (isAr ? 'سجل الخادم' : 'Server activity trail') : (isAr ? 'سجل هذا الجهاز' : 'This device’s activity trail')}.</strong> ${isServerModeEnabled() ? (isAr ? 'يُطلب أحدث سجل من الخادم عند فتح هذه الصفحة. تعكس الصادرات السجلات المتاحة لحسابك.' : 'The latest trail is requested from the server when this page opens. Exports reflect the records available to your account.') : (isAr ? 'السجلات محفوظة في هذا المتصفح. أنشئ نسخة احتياطية قبل مسح بيانات المتصفح أو تغيير الجهاز.' : 'Records are stored in this browser. Back up before clearing browser data or changing devices.')}${!isServerModeEnabled() ? ` <span class="management-storage-caption">${db ? 'IndexedDB' : 'LocalStorage'}</span>` : ''}</span></p>
    </div>
  `;
}

// Audit log helper functions
function updateAuditFilter(filterType, value) {
  switch (filterType) {
    case 'search': {
      const v = String(value || '');
      const clean = Security.sanitizeInput(v, { maxLength: 200 });
      // #region agent log
      // Hypothesis H3: Audit search is injected into templates as an attribute value; quotes can break HTML.
      if (ALBAYAN_DEBUG_MODE && typeof window.__albayanDebugEmit === 'function') {
      try {
        const dbg = (window.__albayanDebugAudit = window.__albayanDebugAudit || {});
        const hasQuote = v.includes('"');
        const hasApos = v.includes("'");
        const hasAngle = v.includes('<') || v.includes('>');
        if (!dbg.auditSearchLogged && (hasQuote || hasApos || hasAngle)) {
          dbg.auditSearchLogged = true;
            window.__albayanDebugEmit('H3', 'script.js:updateAuditFilter', 'auditSearch contains special chars', {len:v.length,hasQuote,hasApos,hasAngle});
        }
      } catch (_) {}
      }
      // #endregion
      state.auditSearch = clean;
      // Debounced scoped swap: a synchronous full render() per keystroke
      // rebuilt the whole audit view for every character, which froze typing
      // and dropped the keyboard on phones.
      state.auditPage = 1;
      if (_auditSearchTimer) clearTimeout(_auditSearchTimer);
      _auditSearchTimer = setTimeout(() => {
        _auditSearchTimer = null;
        updateAuditViewFiltered();
      }, 100);
      return;
    }
    case 'action': state.auditActionFilter = value; break;
    case 'category': state.auditCategoryFilter = value; break;
    case 'severity': state.auditSeverityFilter = value; break;
    case 'user': state.auditUserFilter = value; break;
    case 'dateFrom': state.auditDateFrom = value; break;
    case 'dateTo': state.auditDateTo = value; break;
  }
  state.auditPage = 1; // Reset to first page when filtering
  render();
  lucide.createIcons();
}

let _auditSearchTimer = null;
function updateAuditViewFiltered() {   // only the results and the clear-X: the search box keeps its caret and the phone keyboard stays open
  swapViewParts('audit', renderAuditView, ['audit-results', 'audit-search-clear']);
}

function clearAuditSearch() {
  if (_auditSearchTimer) {
    clearTimeout(_auditSearchTimer);
    _auditSearchTimer = null;
  }
  state.auditSearch = '';
  state.auditPage = 1;
  render();
  lucide.createIcons();
}

function clearAuditFilters() {
  state.auditSearch = '';
  state.auditActionFilter = 'all';
  state.auditCategoryFilter = 'all';
  state.auditSeverityFilter = 'all';
  state.auditUserFilter = 'all';
  state.auditDateFrom = '';
  state.auditDateTo = '';
  state.auditPage = 1;
  render();
  lucide.createIcons();
}

function updateAuditPage(page) {
  state.auditPage = Math.max(1, page);
  render();
  lucide.createIcons();
}

function updateAuditPageSize(size) {
  state.auditPageSize = parseInt(size) || 25;
  state.auditPage = 1;
  render();
  lucide.createIcons();
}

function showLogDetails(logId) {
  const isAr = state.language === 'ar';
  // The table uses serverLogs in server mode and local logs offline. Looking
  // only in state.logs made every View Details button silently do nothing on
  // the hosted app even though the row was visible.
  const source = isServerModeEnabled()
    ? (Array.isArray(state.serverLogs) ? state.serverLogs : [])
    : getVisibleRecords(state.logs);
  const log = source.find(l => l.id === logId);
  if (!log) return;
  // Reachable with an arbitrary id — enforce the same scope as the table:
  // a viewOwn-only user may only open their OWN entries.
  const canViewAllLogs = can('auditLogs', 'view');
  const canViewOwnLogs = currentUserHasPermission('auditLogs', 'viewOwn');
  const isOwnLog = String(log.userId || '') === String(state.currentUser?.id || '');
  if (!canViewAllLogs && (!canViewOwnLogs || !isOwnLog)) {
    showNotification(isAr ? 'تم رفض الوصول' : 'Access Denied', isAr ? 'لا يمكنك عرض سجل مستخدم آخر' : "You cannot view another user's log entry", 'error');
    return;
  }

  const modal = document.getElementById('app-modal') || document.createElement('div');
  modal.id = 'app-modal';
  modal.className = 'mobile-dialog-overlay fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/60 backdrop-blur-sm animate-fade-in';
  modal.onclick = (e) => { if (e.target === modal) modal.remove(); };
  
  modal.innerHTML = `
    <div class="glass-panel rounded-2xl p-6 w-full max-w-2xl max-h-[80vh] overflow-y-auto animate-slide-up" onclick="event.stopPropagation()">
      <div class="flex items-center justify-between mb-6">
        <h2 class="text-xl font-bold text-slate-800 dark:text-white flex items-center space-x-2">
          <span class="w-10 h-10 rounded-xl bg-gradient-to-br from-indigo-500 to-purple-600 flex items-center justify-center">
            <i data-lucide="file-text" class="w-5 h-5 text-white"></i>
          </span>
          <span>${isAr ? 'تفاصيل السجل' : 'Log Details'}</span>
        </h2>
        <button type="button" onclick="this.closest('#app-modal').remove()" aria-label="${isAr ? 'إغلاق التفاصيل' : 'Close details'}" class="touch-target rounded-lg bg-slate-100 dark:bg-slate-700 flex items-center justify-center hover:bg-slate-200 dark:hover:bg-slate-600 transition-colors">
          <i data-lucide="x" class="w-4 h-4 text-slate-600 dark:text-slate-300"></i>
        </button>
      </div>
      
      <div class="space-y-4">
        <div class="audit-detail-grid grid grid-cols-2 gap-4">
          <div class="p-3 rounded-lg bg-slate-50 dark:bg-slate-800/50">
            <div class="text-[10px] font-bold text-slate-400 uppercase mb-1">${isAr ? 'معرّف السجل' : 'Log ID'}</div>
            <div class="text-xs font-mono text-slate-700 dark:text-slate-300">${Security.escapeHtml(log.id)}</div>
          </div>
          <div class="p-3 rounded-lg bg-slate-50 dark:bg-slate-800/50">
            <div class="text-[10px] font-bold text-slate-400 uppercase mb-1">${isAr ? 'الوقت' : 'Timestamp'}</div>
            <div class="text-xs text-slate-700 dark:text-slate-300">${fmtDay(log.date, true)}</div>
          </div>
        </div>

        <div class="audit-detail-grid grid grid-cols-3 gap-4">
          <div class="p-3 rounded-lg bg-slate-50 dark:bg-slate-800/50">
            <div class="text-[10px] font-bold text-slate-400 uppercase mb-1">${isAr ? 'المستخدم' : 'User'}</div>
            <div class="text-xs text-slate-700 dark:text-slate-300">${Security.escapeHtml(getKnownUserNameById(log.userId) || log.userName || (isAr ? 'النظام' : 'System'))}</div>
          </div>
          <div class="p-3 rounded-lg bg-slate-50 dark:bg-slate-800/50">
            <div class="text-[10px] font-bold text-slate-400 uppercase mb-1">${isAr ? 'الإجراء' : 'Action'}</div>
            <div class="text-xs font-bold text-slate-700 dark:text-slate-300">${Security.escapeHtml(log.action)}</div>
          </div>
          <div class="p-3 rounded-lg bg-slate-50 dark:bg-slate-800/50">
            <div class="text-[10px] font-bold text-slate-400 uppercase mb-1">${isAr ? 'الفئة' : 'Category'}</div>
            <div class="text-xs text-slate-700 dark:text-slate-300 capitalize">${Security.escapeHtml(log.category || 'general')}</div>
          </div>
        </div>

        <div class="p-3 rounded-lg bg-slate-50 dark:bg-slate-800/50">
          <div class="text-[10px] font-bold text-slate-400 uppercase mb-1">${isAr ? 'الوصف' : 'Description'}</div>
          <div class="text-sm text-slate-700 dark:text-slate-300">${Security.escapeHtml(log.description)}</div>
        </div>

        ${log.resourceId ? `
          <div class="p-3 rounded-lg bg-slate-50 dark:bg-slate-800/50">
            <div class="text-[10px] font-bold text-slate-400 uppercase mb-1">${isAr ? 'معرّف المورد' : 'Resource ID'}</div>
            <div class="text-xs font-mono text-slate-700 dark:text-slate-300">${Security.escapeHtml(log.resourceId)}</div>
          </div>
        ` : ''}

        <div class="p-3 rounded-lg bg-slate-50 dark:bg-slate-800/50">
          <div class="text-[10px] font-bold text-slate-400 uppercase mb-2">${isAr ? 'بيانات إضافية' : 'Metadata'}</div>
          <pre class="text-xs text-slate-600 dark:text-slate-400 overflow-x-auto whitespace-pre-wrap bg-slate-100 dark:bg-slate-900 p-3 rounded-lg">${Security.escapeHtml(JSON.stringify(log.metadata || {}, null, 2))}</pre>
        </div>
      </div>
    </div>
  `;
  
  document.body.appendChild(modal);
  IconQueue.schedule(modal);
}

function _receiptCustomerOutstandingUSD(r) {
  if (r?.isPaid === true || ['Paid', 'Canceled', 'Lost', 'Destroyed'].includes(String(r?.status || ''))) return 0;  // callers filter; safe for the rest
  const amount = Math.max(0, Number(r?.amountUSD) || 0);
  const ceiling = Math.max(amount, Math.max(0, Number(r?.debtAmountUSD) || 0));  // after delivery, amountUSD is the cash collected
  const stored = Number(r?.customerOutstandingUSD);
  if (r?.customerOutstandingUSD != null && Number.isFinite(stored)) return ceiling > 0 ? Math.max(0, Math.min(stored, ceiling)) : Math.max(0, stored);
  const covered = Math.max(0, Number(r?.companyCoveredUSD) || 0), debt = Math.max(0, Number(r?.debtAmountUSD) || 0);
  const collectionRecorded = r?.paymentResult != null || r?.amountCollectedFromCustomer != null;  // a verified completion wrote the cash
  if (String(r?.deliveryStatus || '') === 'Delivered' && debt > 0 && collectionRecorded) return Math.max(0, debt - covered - amount);
  if (r?.companyCoveredUSD == null) return ceiling;  // untouched by coverage: the whole debt is pending
  return Math.max(0, ceiling - covered);
}

// The whole trail, not the viewer's page; null after an error toast, so a failed page never downloads a partial file.
async function loadAuditLogsForExport() {
  try { return isServerModeEnabled() ? await apiListAllAuditLogs() : getVisibleAuditLogs(); }
  catch (error) { showNotification(state.language === 'ar' ? 'تعذر تحميل السجلات' : 'Could not load the logs', String(error?.message || error), 'error'); return null; }
}

async function exportAuditLogs(format) {
  if (!can('auditLogs', 'export')) {
    showNotification(state.language === 'ar' ? 'تم رفض الوصول' : 'Access Denied', state.language === 'ar' ? 'تحتاج صلاحية تصدير السجلات' : 'Requires the Export Logs permission', 'error');
    return;
  }
  // Scoped: a viewOwn-only user exports only their own entries.
  const allLogs = await loadAuditLogsForExport();
  if (!allLogs) return;

  let downloaded = false;
  if (format === 'csv') {
    const headers = ['Date', 'Time', 'User', 'Action', 'Category', 'Severity', 'Description', 'Resource ID', 'Metadata'];
    const rows = allLogs.map(log => {
      const date = new Date(log.date);
      return [
        // Pin an unambiguous, sortable Gregorian format. On ar-SA devices the
        // locale-less calls rendered Hijri Arabic-Indic dates, inconsistent
        // with the stored Gregorian timestamps.
        date.toLocaleDateString('en-CA'),                       // YYYY-MM-DD
        date.toLocaleTimeString('en-GB', { hour12: false }),    // HH:MM:SS
        // Every free-text cell must be escaped — the User name (free text, may
        // contain a comma like "Ahmad, Ltd") used to shift all later columns
        // because only Description was quoted.
        csvCell(getKnownUserNameById(log.userId) || log.userName || 'System'),
        csvCell(log.action),
        csvCell(log.category || 'general'),
        csvCell(log.severity || 'info'),
        csvCell(log.description || ''),
        csvCell(log.resourceId || ''),
        csvCell(JSON.stringify(log.metadata || {}))
      ].join(',');
    });
    
    const csv = [headers.join(','), ...rows].join('\n');
    // UTF-8 BOM so Excel reads Arabic text correctly (downloadFile is shared
    // with JSON export, so add the BOM here rather than inside it). File names carry the local day
    // (getTodayDateString, as every other export): the UTC day named an export made at 00:30 in
    // Tripoli after yesterday.
    downloaded = downloadFile('﻿' + csv, `audit-logs-${getTodayDateString()}.csv`, 'text/csv;charset=utf-8');
  } else {
    const json = JSON.stringify(allLogs, null, 2);
    downloaded = downloadFile(json, `audit-logs-${getTodayDateString()}.json`, 'application/json');
  }

  if (!downloaded) return;
  showNotification(state.language === 'ar' ? 'اكتمل التصدير' : 'Export Complete', state.language === 'ar' ? `تم تصدير سجلات التدقيق بصيغة ${format.toUpperCase()}` : `Audit logs exported as ${format.toUpperCase()}`, 'success');
}

// True when the download started, false when refused up-front (in-app browser, packaged app):
// callers gate their success toast on it, since those shells silently swallow blob downloads.
function downloadFile(content, filename, mimeType) {
  if (cannotPrintOrDownload()) {
    notifyInAppBrowserLimitation('download');
    return false;
  }
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  // iOS Safari processes blob downloads asynchronously after the click task
  // returns; revoking (or removing the anchor) in the same tick silently
  // cancels the download. Defer cleanup instead.
  setTimeout(() => {
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  }, 2000);
  return true;
}

async function backupAuditLogs() {
  if (!can('auditLogs', 'export')) {
    showNotification(state.language === 'ar' ? 'تم رفض الوصول' : 'Access Denied', state.language === 'ar' ? 'تحتاج صلاحية تصدير السجلات' : 'Requires the Export Logs permission', 'error');
    return;
  }
  // A backup is a full export — scope it exactly like the export above.
  const allLogs = await loadAuditLogsForExport();
  if (!allLogs) return;

  const backup = {
    version: '1.0',
    exportDate: new Date().toISOString(),
    exportedBy: state.currentUser?.name || 'System',
    totalLogs: allLogs.length,
    logs: allLogs
  };
  
  const json = JSON.stringify(backup, null, 2);
  if (!downloadFile(json, `audit-logs-backup-${getTodayDateString()}.json`, 'application/json')) return;  // the local day, as the export

  addAuditLog('backup', 'system', `Backed up ${allLogs.length} audit logs`, { backupSize: json.length });

  showNotification(state.language === 'ar' ? 'اكتمل النسخ الاحتياطي' : 'Backup Complete', state.language === 'ar' ? `تم نسخ ${allLogs.length} سجل احتياطياً بنجاح` : `${allLogs.length} logs backed up successfully`, 'success');
}

// Restore audit logs from backup file
function restoreAuditLogs() {
  // Restore WRITES to the audit trail — same privilege as clearing it.
  if (!can('auditLogs', 'clear')) {
    showNotification(state.language === 'ar' ? 'تم رفض الوصول' : 'Access Denied', state.language === 'ar' ? 'تحتاج صلاحية مسح/استرجاع السجلات' : 'Requires the Clear Logs permission', 'error');
    return;
  }
  const importIdentity = getAuthMeIdentity();
  const importServerMode = isServerModeEnabled();
  const importIsCurrent = () => getAuthMeIdentity() === importIdentity
    && isServerModeEnabled() === importServerMode
    && can('auditLogs', 'clear');
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = '.json';

  input.onchange = async (e) => {
    if (!importIsCurrent()) return;
    const file = e.target.files[0];
    if (!file) return;
    
    const reader = new FileReader();
    reader.onload = async (event) => {
      if (!importIsCurrent()) return;
      try {
        const backup = JSON.parse(event.target.result);
        
        if (!backup.logs || !Array.isArray(backup.logs)) {
          showNotification(state.language === 'ar' ? 'خطأ' : 'Error', state.language === 'ar' ? 'صيغة ملف النسخة الاحتياطية غير صالحة' : 'Invalid backup file format', 'error');
          return;
        }
        
        // Merge logs without duplicates
        const existingIds = new Set(state.logs.map(l => l.id));
        let imported = 0;
        
        for (const log of backup.logs) {
          if (!importIsCurrent()) return;
          if (!log || typeof log !== 'object' || !log.id) continue;  // a damaged entry is skipped, not written
          if (!existingIds.has(log.id)) {
            state.logs.push(log);
            existingIds.add(log.id);
            imported++;
            
            // Also save to IndexedDB
            if (db) {
              await saveLogToIndexedDB(log);
              if (!importIsCurrent()) return;
            }
          }
        }
        
        // Sort by date (handle invalid dates safely)
        state.logs.sort((a, b) => {
          const dateA = new Date(a.date || 0).getTime() || 0;
          const dateB = new Date(b.date || 0).getTime() || 0;
          return dateB - dateA;
        });
        
        saveState();
        
        addAuditLog('restore', 'system', `Restored ${imported} audit logs from backup`, { 
          backupDate: backup.exportDate,
          totalInBackup: backup.totalLogs
        });
        
        showNotification(state.language === 'ar' ? 'اكتمل الاسترجاع' : 'Restore Complete', state.language === 'ar' ? `تم استيراد ${imported} سجل جديد (تم تخطي ${backup.logs.length - imported} مكرر)` : `Imported ${imported} new logs (${backup.logs.length - imported} duplicates skipped)`, 'success');
        render();
        lucide.createIcons();
      } catch (error) {
        if (!importIsCurrent()) return;
        console.error('Restore error:', error);
        showNotification(state.language === 'ar' ? 'خطأ' : 'Error', (state.language === 'ar' ? 'فشل استرجاع النسخة الاحتياطية: ' : 'Failed to restore backup: ') + error.message, 'error');
      }
    };
    
    reader.readAsText(file);
  };
  
  input.click();
}

// Cleanup old audit logs
async function cleanupAuditLogs() {
  const isAr = state.language === 'ar';
  if (!(isCurrentUserAdmin() || currentUserHasPermission('auditLogs', 'clear'))) {
    showNotification(isAr ? 'رفض الوصول' : 'Access Denied', isAr ? 'تحتاج صلاحية مسح السجلات' : 'Requires the Clear Logs permission', 'error');
    return;
  }
  // The cleanup (and its list of money-trail rows kept forever) lives on the server: say so, never ask
  // "cannot be undone" and then fail.
  if (!isServerModeEnabled()) {
    showNotification(isAr ? 'غير متاح' : 'Not available', isAr ? 'تنظيف السجلات القديمة يعمل فقط عند الاتصال بالخادم' : 'Cleaning up old logs works only when connected to the server', 'info');
    return;
  }

  const daysToKeep = await appPrompt(isAr ? 'حذف سجلات التدقيق الأقدم من كم يوم؟ (الافتراضي: 365)' : 'Delete audit logs older than how many days? (default: 365)', '365');
  if (!daysToKeep) return;

  const days = parseInt(normalizeDigitsAscii(String(daysToKeep || '')), 10);
  if (isNaN(days) || days < 30) {
    showNotification(isAr ? 'خطأ في التحقق' : 'Validation Error', isAr ? 'الحد الأدنى 30 يوماً' : 'Minimum 30 days required', 'error');
    return;
  }

  if (!await appConfirm(isAr ? `⚠️ حذف كل سجلات التدقيق الأقدم من ${days} يوماً؟\n\nلا يمكن التراجع عن هذا الإجراء.\nيُنصح بعمل نسخة احتياطية أولاً.` : `⚠️ Delete all audit logs older than ${days} days?\n\nThis action cannot be undone.\nConsider backing up first.`, 'delete')) {
    return;
  }
  
  try {
    // apiJson sends the session cookie and handles timeouts/errors.
    const result = await apiJson('/api/audit/cleanup', { method: 'POST', body: { days_to_keep: days } }, { timeoutMs: 30000 });
    showNotification(
      isAr ? 'اكتمل التنظيف' : 'Cleanup Complete',
      isAr ? `تم حذف ${result.deleted_count} سجل تدقيق قديم` : `Deleted ${result.deleted_count} old audit logs`,
      'success'
    );
    
    // Refresh from server (a throw here would misreport a finished cleanup).
    if (isServerModeEnabled()) {
      await serverLiveSyncOnce();
      await refreshServerAuditLogs({ force: true });
    }
    render();
    lucide.createIcons();
  } catch (error) {
    showNotification(isAr ? 'خطأ' : 'Error', (isAr ? 'فشل التنظيف: ' : 'Cleanup failed: ') + error.message, 'error');
  }
}

// "This phone" (app only), also on More: staff have no Settings. Reminders: ads/reconciliation users.
function renderNativeDeviceSettingsCard(isAr) {
  const nativeStatus = typeof nativeSecuritySettingsStatus === 'function' ? nativeSecuritySettingsStatus() : null;
  if (!nativeStatus?.isNative) return '';
  const showReminders = isCurrentUserAdmin() || userCanAccessView(state.currentUser, 'ads') || userCanAccessView(state.currentUser, 'reconciliation');
  return `
      <div id="settings-device" tabindex="-1" class="management-card management-settings-card" data-native-device-settings>
        <h2 class="text-xl font-bold mb-2 flex items-center gap-2">
          <i data-lucide="smartphone" class="w-5 h-5 text-indigo-600"></i>
          ${isAr ? 'حماية هذا الهاتف' : 'This phone'}
        </h2>
        <p class="text-sm text-slate-500 mb-4">${isAr ? 'هذه الإعدادات محفوظة بأمان على هذا الهاتف فقط، ولا تغيّر أجهزة المستخدمين الآخرين.' : 'These settings are encrypted on this phone only and do not change other users’ devices.'}</p>
        <div class="space-y-3">
          <div class="rounded-xl border border-slate-200 dark:border-slate-700 p-3 sm:p-4 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div class="min-w-0">
              <div class="font-bold flex items-center gap-2"><i data-lucide="scan-face" class="w-5 h-5 text-emerald-600"></i>${isAr ? 'قفل بالبصمة أو Face ID' : 'Biometric app lock'}</div>
              <p class="mt-1 text-xs text-slate-500">${isAr ? 'عند مغادرة البيان، استخدم بصمة الهاتف أو Face ID أو رمز قفل الهاتف لفتحه.' : 'After leaving Albayan, unlock it with biometrics or the phone’s device credential.'}</p>
            </div>
            <button type="button" onclick="setNativeBiometricLockEnabled(${nativeStatus.biometricEnabled ? 'false' : 'true'})" class="min-h-11 shrink-0 rounded-xl px-4 py-2 font-bold ${nativeStatus.biometricEnabled ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-200' : 'bg-indigo-600 text-white'}">
              ${nativeStatus.biometricEnabled ? (isAr ? 'مفعّل - إيقاف' : 'On - turn off') : (isAr ? 'تفعيل' : 'Enable')}
            </button>
          </div>
          ${showReminders ? `<div class="rounded-xl border border-slate-200 dark:border-slate-700 p-3 sm:p-4 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div class="min-w-0">
              <div class="font-bold flex items-center gap-2"><i data-lucide="bell-ring" class="w-5 h-5 text-amber-600"></i>${isAr ? 'تذكيرات تسوية الإعلانات' : 'Ad reconciliation reminders'}</div>
              <p class="mt-1 text-xs text-slate-500">${isAr ? 'يرسل الهاتف تذكيراً في اليوم التالي لانتهاء الإعلان أو إيقافه.' : 'Your phone reminds you the day after an ad ends or is stopped.'}</p>
            </div>
            <button type="button" onclick="setNativeRemindersEnabled(${nativeStatus.remindersEnabled ? 'false' : 'true'})" class="min-h-11 shrink-0 rounded-xl px-4 py-2 font-bold ${nativeStatus.remindersEnabled ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-200' : 'bg-indigo-600 text-white'}">
              ${nativeStatus.remindersEnabled ? (isAr ? 'مفعّل - إيقاف' : 'On - turn off') : (isAr ? 'تفعيل' : 'Enable')}
            </button>
          </div>` : ''}
        </div>
      </div>`;
}

function renderSettingsView() {
  const isAr = state.language === 'ar';
  // Read the rate rows the way deriveDefaultExchangeRateFromHistory does: deleted rows left out, newest
  // first (a legacy cloud merge appended rows out of order). Old rows can hold a rate that is not a number:
  // the first updateExchangeRate stored parseFloat('') = NaN, which JSON turns into null, and a local
  // backup import keeps '6.10' as typed. h.rate.toFixed threw on those and Settings could not be drawn.
  const history = (Array.isArray(state.exchangeRateHistory) ? state.exchangeRateHistory : [])
    .filter(h => h && !h._deleted)
    .sort((a, b) => (Date.parse(b.date) || 0) - (Date.parse(a.date) || 0));
  const historyRateText = h => { const rate = parseFloat(h.rate); return Number.isFinite(rate) ? rate.toFixed(2) : '—'; };
  const settingsSections = [
    [typeof renderSettingsAppearanceCard === 'function' ? 'settings-appearance' : 'settings-performance', 'sliders-horizontal', isAr ? 'التفضيلات' : 'Preferences'],
    ['settings-security', 'shield-check', isAr ? 'الأمان والحساب' : 'Security & account'],
    ['settings-finance', 'banknote', isAr ? 'إعدادات الأموال' : 'Money settings'],
    ['settings-data', 'database-backup', isAr ? 'البيانات والنسخ' : 'Data & backups'],
    ['settings-about', 'info', isAr ? 'معلومات التطبيق' : 'About Albayan']
  ];
  
  return `
    <div class="management-workspace settings-workspace" dir="${isAr ? 'rtl' : 'ltr'}">
      <header class="management-hero"><div class="management-hero-copy"><span class="management-eyebrow">${isAr ? 'مساحة عملك' : 'Your workspace'}</span><h1>${t('settings')}</h1><p>${isAr ? 'إعدادات واضحة لهاتفك وحسابك وأموال العمل. كل الأدوات متاحة أدناه.' : 'A clear place for your device, account and business settings. Every tool remains available below.'}</p></div><span class="management-status"><i data-lucide="${isServerModeEnabled() ? 'cloud' : 'hard-drive'}" class="h-4 w-4"></i>${isServerModeEnabled() ? (isAr ? 'متصل بالخادم' : 'Server workspace') : (isAr ? 'مساحة محلية' : 'Local workspace')}</span></header>
      <div class="management-settings-layout">
        <nav class="management-settings-nav" aria-label="${isAr ? 'أقسام الإعدادات' : 'Settings sections'}"><span class="management-eyebrow">${isAr ? 'انتقل إلى' : 'Jump to'}</span>${settingsSections.map(([id, icon, label]) => `<button type="button" onclick="document.getElementById('${id}')?.scrollIntoView({block:'start'}); document.getElementById('${id}')?.focus({preventScroll:true})"><i data-lucide="${icon}" class="h-4 w-4"></i><span>${label}</span><i data-lucide="chevron-right" class="h-4 w-4 management-direction-icon"></i></button>`).join('')}<p>${isAr ? 'تظهر أدوات الإدارة وفق صلاحيات حسابك.' : 'Management tools follow your account permissions.'}</p></nav>
        <div class="management-settings-grid">
      ${typeof renderSettingsAppearanceCard === 'function' ? `<div id="settings-appearance" tabindex="-1" class="management-settings-card settings-wide">${renderSettingsAppearanceCard()}</div>` : ''}

      <!-- Security -->
      <div id="settings-security" tabindex="-1" class="management-card management-settings-card">
        <h2 class="text-xl font-bold mb-4 flex items-center">
          <i data-lucide="shield" class="w-5 h-5 mr-2 text-indigo-600"></i>
          ${t('security')}
        </h2>
        <div class="p-4 bg-slate-50 dark:bg-slate-900/50 rounded-xl border border-slate-200 dark:border-slate-700 mb-4">
          <p class="text-sm text-slate-600 dark:text-slate-300">
            <i data-lucide="info" class="w-4 h-4 inline mr-1"></i>
            ${isServerModeEnabled()
              ? (state.language === 'ar'
                ? 'في وضع السيرفر: تواصل مع المدير لإعادة تعيين كلمة المرور.'
                : 'Server mode: contact an administrator to reset your password.')
              : (state.language === 'ar'
                ? 'في الوضع المحلي: أنشئ مفتاح استعادة لاسترجاع كلمة المرور عند نسيانها.'
                : 'Local mode: create a Recovery Key to reset passwords if forgotten.')}
          </p>
        </div>
        <div class="grid grid-cols-1 md:grid-cols-2 gap-3">
          <button onclick="showChangePasswordModal()" class="btn-shine bg-emerald-600 text-white px-4 py-3 rounded-xl font-bold flex items-center justify-center space-x-2 hover:bg-emerald-700">
            <i data-lucide="lock" class="w-5 h-5"></i>
            <span>${t('changePassword')}</span>
          </button>
          ${!isServerModeEnabled() ? `
            <button onclick="generateAndShowRecoveryKey()" class="btn-shine bg-indigo-600 text-white px-4 py-3 rounded-xl font-bold flex items-center justify-center space-x-2 hover:bg-indigo-700">
              <i data-lucide="key" class="w-5 h-5"></i>
              <span>${t('generateRecoveryKey')}</span>
            </button>
          ` : ''}
        </div>
        ${!isServerModeEnabled() ? `<div class="mt-3">
          <button onclick="passkeyRegisterCurrentUser()" class="w-full glass-panel rounded-xl px-4 py-3 font-bold flex items-center justify-center space-x-2 hover:shadow-xl">
            <i data-lucide="key-round" class="w-5 h-5"></i>
            <span>${state.language === 'ar' ? 'إضافة Passkey (Face ID / Touch ID)' : 'Add a Passkey (Face ID / Touch ID)'}</span>
          </button>
          <div class="mt-2 text-[11px] text-slate-400">
            ${state.language === 'ar'
              ? 'ملاحظة: Passkey يتطلب HTTPS أو localhost. لن يعمل عند فتح الملف مباشرة.'
              : 'Note: Passkeys require HTTPS or localhost. They won’t work when opening the file directly.'}
          </div>
          <div id="passkey-list" class="mt-3">
            ${(() => {
              const keys = Array.isArray(state.currentUser?.passkeys) ? state.currentUser.passkeys : [];
              if (!keys.length) {
                return `<div class="text-xs text-slate-400">${state.language === 'ar' ? 'لا يوجد Passkey مضاف بعد.' : 'No passkeys added yet.'}</div>`;
              }
              return `
                <div class="space-y-2">
                  ${keys.map((k, idx) => `
                    <div class="flex items-center justify-between p-3 rounded-xl bg-white/60 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700">
                      <div class="text-xs">
                        <div class="font-bold text-slate-700 dark:text-slate-200">${state.language === 'ar' ? 'Passkey' : 'Passkey'} #${idx + 1}</div>
                        <div class="font-mono text-[10px] text-slate-400 break-all">${Security.escapeHtml(String(k.id || '').slice(0, 20))}…</div>
                      </div>
                      <button type="button" data-passkey-id="${Security.escapeHtml(String(k.id || ''))}" onclick="removePasskey(this.dataset.passkeyId)" class="text-rose-600 hover:text-rose-700 text-xs font-bold">
                        <i data-lucide="trash-2" class="w-4 h-4 inline mr-1"></i>${state.language === 'ar' ? 'حذف' : 'Remove'}
                      </button>
                    </div>
                  `).join('')}
                </div>
              `;
            })()}
          </div>
        </div>` : ''}
        ${!isServerModeEnabled() ? `
          <div class="mt-3 p-3 rounded-xl bg-white/60 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700 text-xs text-slate-500">
            ${state.localRecovery?.createdAt
              ? (state.language === 'ar'
                ? `مفتاح الاستعادة مُنشأ بتاريخ: ${fmtDay(state.localRecovery.createdAt, true)}`
                : `Recovery key created: ${fmtDay(state.localRecovery.createdAt, true)}`)
              : (state.language === 'ar'
                ? 'لم يتم إنشاء مفتاح استعادة بعد.'
                : 'No recovery key created yet.')}
          </div>
        ` : ''}
      </div>

      ${renderNativeDeviceSettingsCard(isAr)}

      <!-- Privacy and account deletion -->
      <div id="settings-privacy" tabindex="-1" class="management-card management-settings-card">
        <h2 class="text-xl font-bold mb-4 flex items-center">
          <i data-lucide="shield-check" class="w-5 h-5 mr-2 text-indigo-600"></i>
          ${isAr ? 'الخصوصية والحساب' : 'Privacy & Account'}
        </h2>
        <p class="text-sm text-slate-600 dark:text-slate-300 mb-4">
          ${isAr
            ? 'يمكنك قراءة سياسة الخصوصية أو إرسال طلب موثّق لحذف حسابك. الطلب لا يحذف السجلات تلقائياً؛ يراجعه المدير لحماية سجلات العمل المشتركة.'
            : 'Read the privacy policy or submit a verified account-deletion request. A request does not erase records automatically; an administrator reviews it to protect shared business records.'}
        </p>
        <div class="grid grid-cols-1 md:grid-cols-2 gap-3">
          <a href="https://albayanhub.com/privacy?lang=${isAr ? 'ar' : 'en'}" target="_blank" rel="noopener noreferrer" class="min-h-11 glass-panel rounded-xl px-4 py-3 font-bold flex items-center justify-center space-x-2 hover:shadow-xl">
            <i data-lucide="file-lock-2" class="w-5 h-5 text-indigo-600"></i>
            <span>${isAr ? 'سياسة الخصوصية' : 'Privacy Policy'}</span>
          </a>
          <a href="https://albayanhub.com/delete-account?lang=${isAr ? 'ar' : 'en'}" target="_blank" rel="noopener noreferrer" class="min-h-11 rounded-xl px-4 py-3 font-bold flex items-center justify-center space-x-2 border border-rose-300 text-rose-700 dark:text-rose-300 hover:bg-rose-50 dark:hover:bg-rose-950/30">
            <i data-lucide="user-round-x" class="w-5 h-5"></i>
            <span>${isAr ? 'طلب حذف الحساب' : 'Request Account Deletion'}</span>
          </a>
        </div>
      </div>

      <!-- Performance mode (for slow devices) -->
      <div id="settings-performance" tabindex="-1" class="management-card management-settings-card">
        <h2 class="text-xl font-bold mb-4 flex items-center">
          <i data-lucide="zap" class="w-5 h-5 mr-2 text-amber-500"></i>
          ${state.language === 'ar' ? 'الأداء' : 'Performance'}
        </h2>
        <label class="flex items-center justify-between gap-4 cursor-pointer">
          <div>
            <div class="font-medium text-slate-800 dark:text-slate-100">
              ${state.language === 'ar' ? 'وضع الأداء (للأجهزة البطيئة)' : 'Performance mode (for slow devices)'}
            </div>
            <div class="text-xs text-slate-500 mt-1">
              ${state.language === 'ar'
                ? 'يوقف تأثيرات الزجاج والخلفية المتحركة لجعل التطبيق أخف وأسرع. جميع الميزات تبقى كما هي. مفعّل افتراضياً — أطفئه لاستعادة التأثيرات المرئية الكاملة.'
                : 'Turns off the glass-blur effects and animated background so the app runs lighter and faster. All features stay the same. On by default — turn it off to bring back the full visual effects.'}
            </div>
          </div>
          <input type="checkbox" ${isPerformanceModeOn() ? 'checked' : ''} onchange="togglePerformanceMode(this.checked)" class="w-5 h-5 accent-indigo-600 flex-shrink-0" />
        </label>
      </div>

      <!-- Exchange Rate -->
      <div id="settings-finance" tabindex="-1" class="management-card management-settings-card settings-wide">
        <h2 class="text-xl font-bold mb-4 flex items-center">
          <i data-lucide="dollar-sign" class="w-5 h-5 mr-2 text-emerald-600"></i>
          ${isAr ? 'إدارة سعر الصرف' : 'Exchange Rate Management'}
        </h2>
        <div class="space-y-4">
          <div class="flex flex-col md:flex-row md:items-center space-y-2 md:space-y-0 md:space-x-4">
            <label for="default-rate-input" class="text-sm font-medium text-slate-700 dark:text-slate-300">${isAr ? 'السعر الحالي ($ إلى د.ل):' : 'Current Rate (USD to LYD):'}</label>
            ${can('settings', 'manageExchangeRate') ? `
            <input type="text" id="default-rate-input" inputmode="decimal" value="${Security.escapeHtml(String(state.defaultExchangeRate ?? ''))}" oninput="sanitizeMoneyInput(this, 4)" onchange="updateExchangeRate(this.value)" class="glass-input px-4 py-2 rounded-xl w-32 font-bold text-emerald-600" />
            <button onclick="updateExchangeRate(document.getElementById('default-rate-input').value)" class="btn-shine bg-emerald-600 text-white px-4 py-2 rounded-xl text-sm">${isAr ? 'حفظ السعر' : 'Save Rate'}</button>
            ` : `
            <span class="px-4 py-2 rounded-xl w-32 font-bold text-emerald-600 bg-slate-100 dark:bg-slate-800">${Security.escapeHtml(String(state.defaultExchangeRate ?? ''))}</span>
            <span class="text-xs text-slate-400">${isAr ? 'التعديل يحتاج صلاحية' : 'Editing requires permission'}</span>
            `}
          </div>

          ${history.length > 0 ? `
            <div class="mt-6">
              <h3 class="text-sm font-bold text-slate-500 uppercase mb-3">${isAr ? 'سجل الأسعار (آخر 10)' : 'Rate History (Last 10)'}</h3>
              <div class="overflow-x-auto">
                <table class="w-full text-sm">
                  <thead>
                    <tr class="border-b border-slate-200 dark:border-slate-700">
                      <th class="text-left py-2">${isAr ? 'التاريخ' : 'Date'}</th>
                      <th class="text-left py-2">${isAr ? 'السعر' : 'Rate'}</th>
                      <th class="text-left py-2">${isAr ? 'غُيِّر بواسطة' : 'Changed By'}</th>
                    </tr>
                  </thead>
                  <tbody>
                    ${history.slice(0, 10).map(h => {
                      const user = state.users.find(u => u.id === h.userId);
                      return `
                        <tr class="border-b border-slate-100 dark:border-slate-800">
                          <td class="py-2 text-xs text-slate-500">${fmtDay(h.date, true)}</td>
                          <td class="py-2 font-mono font-bold text-emerald-600">${historyRateText(h)}</td>
                          <td class="py-2 text-slate-600 dark:text-slate-400">${Security.escapeHtml(user?.name || (isAr ? 'النظام' : 'System'))}</td>
                        </tr>
                      `;
                    }).join('')}
                  </tbody>
                </table>
              </div>
            </div>
          ` : ''}
        </div>
      </div>

      <!-- Data Management -->
      <div id="settings-data" tabindex="-1" class="management-card management-settings-card settings-wide">
        <h2 class="text-xl font-bold mb-4 flex items-center">
          <i data-lucide="database" class="w-5 h-5 mr-2 text-blue-600"></i>
          ${isAr ? 'إدارة البيانات' : 'Data Management'}
        </h2>
        <div class="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-4 gap-3">
          ${isCurrentUserAdmin() ? `
          <button onclick="exportData()" class="btn-shine bg-blue-600 text-white px-4 py-3 rounded-xl font-bold flex items-center justify-center space-x-2 hover:bg-blue-700">
            <i data-lucide="download" class="w-5 h-5"></i>
            <span>${isServerModeEnabled() ? (isAr ? 'تصدير تقرير جزئي' : 'Export Partial Report') : (isAr ? 'تصدير نسخة احتياطية' : 'Export Backup')}</span>
          </button>
          ${isServerModeEnabled() ? `
          <button onclick="runDataIntegrityAudit()" class="btn-shine bg-violet-600 text-white px-4 py-3 rounded-xl font-bold flex items-center justify-center space-x-2 hover:bg-violet-700">
            <i data-lucide="shield-check" class="w-5 h-5"></i>
            <span>${isAr ? 'فحص سلامة البيانات' : 'Check Data Integrity'}</span>
          </button>
          <p class="settings-local-only md:col-span-2 self-center text-sm text-slate-600 dark:text-slate-300">${isAr ? '«استيراد نسخة احتياطية» و«مسح كل البيانات» يعملان بدون خادم فقط.' : '"Import Backup" and "Clear All Data" work only without a server.'}</p>
          ` : `
          <button onclick="importData()" class="btn-shine bg-green-600 text-white px-4 py-3 rounded-xl font-bold flex items-center justify-center space-x-2 hover:bg-green-700">
            <i data-lucide="upload" class="w-5 h-5"></i>
            <span>${isAr ? 'استيراد نسخة احتياطية' : 'Import Backup'}</span>
          </button>
          <button onclick="clearAllData()" class="btn-shine bg-rose-600 text-white px-4 py-3 rounded-xl font-bold flex items-center justify-center space-x-2 hover:bg-rose-700">
            <i data-lucide="trash-2" class="w-5 h-5"></i>
            <span>${isAr ? 'مسح كل البيانات' : 'Clear All Data'}</span>
          </button>
          `}
          ` : ''}
        </div>
        ${isServerModeEnabled() && isCurrentUserAdmin() && !isPackagedMobileApp() ? `
        <div class="mt-4 rounded-xl border-2 border-emerald-200 dark:border-emerald-800 bg-emerald-50/60 dark:bg-emerald-900/20 p-4">
          <div class="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div class="min-w-0">
              <div class="flex items-center gap-2 font-bold text-emerald-900 dark:text-emerald-100">
                <i data-lucide="database-backup" class="w-5 h-5"></i>
                ${isAr ? 'نسخة احتياطية كاملة' : 'Full backup'}
              </div>
              <p class="mt-1 text-sm text-emerald-800 dark:text-emerald-200">
                ${isAr
                  ? 'كل بياناتك من الخادم في ملف واحد: الوصولات والإعلانات والصفحات والعملاء والملابس والمحفظة والاشتراكات وسجل التدقيق — مع كل الصور.'
                  : 'Everything on the server in one file: receipts, ads, pages, customers, clothes, wallet, subscriptions and the audit trail — with all photos.'}
              </p>
            </div>
            <button onclick="downloadFullServerBackup(this)" class="shrink-0 btn-shine bg-emerald-600 text-white px-5 py-3 rounded-xl font-bold flex items-center justify-center gap-2 hover:bg-emerald-700 disabled:opacity-60">
              <i data-lucide="download" class="w-5 h-5"></i>
              <span>${isAr ? 'تنزيل نسخة كاملة' : 'Download full backup'}</span>
            </button>
          </div>
        </div>
        ` : ''}
        <div class="mt-4 p-4 bg-slate-50 dark:bg-slate-900/50 rounded-xl">
          <p class="text-sm text-slate-600 dark:text-slate-400">
            <i data-lucide="info" class="w-4 h-4 inline mr-1"></i>
            ${isServerModeEnabled()
              ? (isAr ? 'وضع الخادم: زر التصدير أعلاه تقرير سريع من هذا الجهاز فقط — بدون صور وبدون بيانات الملابس. للنسخة الكاملة استخدم «تنزيل نسخة كاملة». الاستعادة تتطلب صيانة آمنة خارج التطبيق.' : 'Server mode: the export button above is a quick report from this device only — no photos, no clothes data. For a complete copy use Download full backup. Restore still requires a safe offline maintenance workflow.')
              : (isAr ? 'بياناتك مخزنة محلياً في متصفحك. صدِّر بانتظام لإنشاء نسخ احتياطية.' : 'Your data is stored locally in your browser. Export regularly to create backups.')}
          </p>
        </div>
      </div>

      <!-- Cloud Sync -->
      ${state.cloudConfig.enabled ? `
        <div id="settings-cloud" tabindex="-1" class="management-card management-settings-card">
          <h2 class="text-xl font-bold mb-4 flex items-center">
            <i data-lucide="cloud" class="w-5 h-5 mr-2 text-indigo-600"></i>
            ${isAr ? 'المزامنة السحابية' : 'Cloud Sync'}
          </h2>
          <div class="space-y-4">
            <div class="flex items-center space-x-3 p-4 bg-emerald-50 dark:bg-emerald-900/20 rounded-xl">
              <i data-lucide="check-circle" class="w-5 h-5 text-emerald-600"></i>
              <div class="flex-1">
                <p class="font-medium text-emerald-700 dark:text-emerald-300">${isAr ? 'المزامنة السحابية مفعّلة' : 'Cloud Sync Enabled'}</p>
                <p class="text-xs text-emerald-600 dark:text-emerald-400 mt-1">${isAr ? 'آخر مزامنة' : 'Last sync'}: ${state.lastCloudSync ? fmtDay(state.lastCloudSync, true) : (isAr ? 'أبداً' : 'Never')}</p>
              </div>
            </div>
            <div class="flex space-x-3">
              <button onclick="pushToCloud()" class="flex-1 btn-shine bg-indigo-600 text-white px-4 py-2 rounded-xl font-bold">
                <i data-lucide="upload-cloud" class="w-4 h-4 inline mr-2"></i>${isAr ? 'رفع الآن' : 'Push Now'}
              </button>
              <button onclick="pullFromCloud()" class="flex-1 btn-shine bg-blue-600 text-white px-4 py-2 rounded-xl font-bold">
                <i data-lucide="download-cloud" class="w-4 h-4 inline mr-2"></i>${isAr ? 'تنزيل الآن' : 'Pull Now'}
              </button>
            </div>
          </div>
        </div>
      ` : ''}

      <!-- App Info -->
      <div id="settings-about" tabindex="-1" class="management-card management-settings-card">
        <h2 class="text-xl font-bold mb-4">${isAr ? 'معلومات التطبيق' : 'Application Info'}</h2>
        <div class="space-y-2 text-sm">
          <div class="flex justify-between"><span class="text-slate-500">${isAr ? 'الإصدار:' : 'Version:'}</span><span class="font-mono">3.5.0 Vanilla</span></div>
          <div class="flex justify-between"><span class="text-slate-500">${isAr ? 'إجمالي الإعلانات:' : 'Total Ads:'}</span><span class="font-bold">${getVisibleRecords(state.ads).length}</span></div>
          <div class="flex justify-between"><span class="text-slate-500">${isAr ? 'إجمالي العملاء:' : 'Total Customers:'}</span><span class="font-bold">${getVisibleRecords(state.customers).length}</span></div>
          <div class="flex justify-between"><span class="text-slate-500">${isAr ? 'إجمالي المستخدمين:' : 'Total Users:'}</span><span class="font-bold">${getVisibleRecords(state.users).length}</span></div>
          <div class="flex justify-between"><span class="text-slate-500">${isAr ? 'سجلات التدقيق:' : 'Audit Logs:'}</span><span class="font-bold">${getVisibleRecords(state.logs).length}</span></div>
        </div>
      </div>

        </div>
      </div>
      <button type="button" onclick="handleLogout()" class="management-button management-signout text-rose-600"><i data-lucide="log-out" class="w-4 h-4"></i>${isAr ? 'تسجيل الخروج' : 'Sign out'}</button>
    </div>
  `;
}
