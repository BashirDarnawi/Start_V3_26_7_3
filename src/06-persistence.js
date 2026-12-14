// ==========================================
// LOCALSTORAGE PERSISTENCE
// ==========================================

// Maximum logs to store in localStorage (the rest stay in IndexedDB only)
const MAX_LOGS_IN_LOCALSTORAGE = 500;

// Large collections are stored in IndexedDB for huge data support
const PERSISTED_COLLECTIONS = [
  'ads',
  'receipts',
  'customers',
  'pages',
  'users',
  'exchangeRateHistory',
  // Platform foundation (future‑proof)
  'walletTransactions',
  'serviceSubscriptions',
  // Clothes System
  'clothesProducts',
  'clothesShipments',
  'clothesOrders',
  'clothesSettings',
  // Customer-facing Ads Studio requests (never the internal ads ledger)
  'adCampaignRequests',
  // Admin-only app configuration (liquidity tracking start etc.)
  'appSettings',
  // Admin-only USD acquisition cost ledger used by profit analytics.
  'dollarPurchases'
];

// Debounced IndexedDB sync (avoid writing huge arrays on every keystroke)
const idbSync = {
  dirty: new Set(),
  timer: null,
  flushing: false,
  scopeGeneration: 0,
  debounceMs: 800,
  retryDelayMs: 2000,
  maxRetryDelayMs: 30000
};
// Set when a boot without IndexedDB took a marked (newest) snapshot: saveState keeps it marked.
let _inlineSnapshotAdopted = false;
// Collections the snapshot holds that no IndexedDB write has saved yet: until a flush writes them
// the snapshot is their only copy, so saveState keeps the collections in it, marked.
const _inlineUnsavedCollections = new Set();
// Collections IndexedDB wrote after saveState stored the snapshot: a marked copy of one is older.
const _idbWrittenSinceSave = new Set();

function resetDirtyCollectionQueueForScopeChange() {
  if (idbSync.timer) clearTimeout(idbSync.timer);
  idbSync.timer = null;
  idbSync.dirty.clear();
  idbSync.retryDelayMs = 2000;
  idbSync.scopeGeneration += 1;
  _inlineSnapshotAdopted = false;
  _inlineUnsavedCollections.clear();
}

// SINGLE-WRITER TAB LOCK: two tabs rewriting whole collections is last-writer-wins, so the
// newest tab claims a localStorage lock (Safari 15 has no Web Locks); older tabs stop
// persisting and never re-claim (stale arrays); heartbeat expiry (iOS kills without unload).
const TAB_LOCK_KEY = 'albayan_tab_lock';
const TAB_LOCK_HEARTBEAT_MS = 5000;
const _albayanTabLock = {
  enabled: false,
  id: '',
  lost: false,
  heartbeatTimer: null
};

function _readTabLockEntry() {
  try {
    const raw = localStorage.getItem(TAB_LOCK_KEY);
    if (!raw) return null;
    const entry = JSON.parse(raw);
    if (!entry || typeof entry !== 'object' || typeof entry.id !== 'string') return null;
    return entry;
  } catch (_) {
    return null;
  }
}

function _writeTabLockClaim() {
  try {
    localStorage.setItem(TAB_LOCK_KEY, JSON.stringify({ id: _albayanTabLock.id, ts: Date.now() }));
    return true;
  } catch (_) {
    return false;
  }
}

// True when another tab has claimed the writer lock. Re-reads localStorage
// synchronously on every call: iOS Safari suspends background tabs and can
// deliver 'storage' events late or never, so the listener below is only for
// showing the overlay promptly — this check is the actual safety mechanism.
function isAnotherTabWriter() {
  if (!_albayanTabLock.enabled) return false;
  if (_albayanTabLock.lost) return true;
  const entry = _readTabLockEntry();
  if (entry && entry.id !== _albayanTabLock.id) {
    _markTabLockLost();
    return true;
  }
  return false;
}

function _markTabLockLost() {
  if (_albayanTabLock.lost) return;
  _albayanTabLock.lost = true;
  if (_albayanTabLock.heartbeatTimer) {
    clearInterval(_albayanTabLock.heartbeatTimer);
    _albayanTabLock.heartbeatTimer = null;
  }
  _showTabLockOverlay();
}

// Blocking overlay for the superseded tab — LOCAL MODE ONLY (in server mode
// that tab keeps working and only skips its cache writes).
function _showTabLockOverlay() {
  try {
    if ((typeof isServerModeEnabled === 'function') && isServerModeEnabled()) return;
    if (!document.body || document.getElementById('albayan-tab-lock-overlay')) return;
    const isAr = (typeof state !== 'undefined') && state.language === 'ar';
    const overlay = document.createElement('div');
    overlay.id = 'albayan-tab-lock-overlay';
    overlay.setAttribute('role', 'alertdialog');
    overlay.setAttribute('aria-modal', 'true');
    // Inline styles: this overlay must render even if a stylesheet failed.
    overlay.style.cssText = 'position:fixed;inset:0;z-index:100000;display:flex;align-items:center;justify-content:center;padding:1.25rem;background:rgba(15,23,42,0.94);color:#fff;text-align:center;';
    overlay.innerHTML = `
      <div style="max-width:26rem;">
        <h2 style="font-size:1.25rem;font-weight:800;margin-bottom:0.75rem;">
          ${isAr ? 'التطبيق مفتوح في علامة تبويب أخرى' : 'App is open in another tab'}
        </h2>
        <p style="font-size:0.9rem;line-height:1.6;margin-bottom:1.25rem;">
          ${isAr
            ? 'لحماية بياناتك من الكتابة المتعارضة، تعمل علامة تبويب واحدة فقط في كل مرة. أغلق هذه النافذة أو أعد تحميلها لاستخدام التطبيق هنا.'
            : 'To protect your data from conflicting writes, only one tab can be active at a time. Close this tab, or reload it to use the app here.'}
        </p>
        <button type="button" onclick="window.location.reload()" style="min-height:2.75rem;padding:0.6rem 1.5rem;border-radius:0.75rem;border:0;background:#4f46e5;color:#fff;font-weight:700;cursor:pointer;">
          ${isAr ? 'إعادة التحميل والاستخدام هنا' : 'Reload and use here'}
        </button>
      </div>`;
    document.body.appendChild(overlay);
  } catch (_) {}
}

function initAlbayanTabWriterLock() {
  try {
    // The packaged Capacitor WebView is single-instance — no lock needed.
    if (typeof Platform !== 'undefined' && Platform.isCapacitor) return;
    if (typeof localStorage === 'undefined') return;
    _albayanTabLock.id = Security.generateSecureId('tab');
    // Newest tab wins: claim unconditionally. If storage is blocked entirely,
    // fail open (no coordination possible, but persistence must keep working).
    if (!_writeTabLockClaim()) return;
    _albayanTabLock.enabled = true;
    const heartbeat = setInterval(() => {
      if (_albayanTabLock.lost) return;
      const entry = _readTabLockEntry();
      if (entry && entry.id !== _albayanTabLock.id) {
        _markTabLockLost();
        return;
      }
      _writeTabLockClaim();
    }, TAB_LOCK_HEARTBEAT_MS);
    // In the browser this is a number; in the Node test sandbox it is a
    // Timeout object that would otherwise keep the test process alive.
    if (heartbeat && typeof heartbeat.unref === 'function') heartbeat.unref();
    _albayanTabLock.heartbeatTimer = heartbeat;
    // 'storage' fires only in OTHER tabs — the moment a newer tab claims,
    // surface the overlay here instead of waiting for the next write attempt.
    window.addEventListener('storage', (e) => {
      if (e && e.key !== TAB_LOCK_KEY) return;
      if (isAnotherTabWriter()) _showTabLockOverlay();
    });
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && isAnotherTabWriter()) _showTabLockOverlay();
    });
  } catch (_) {}
}
initAlbayanTabWriterLock();

function getCollectionNameFromArray(array) {
  if (array === state.ads) return 'ads';
  if (array === state.receipts) return 'receipts';
  if (array === state.customers) return 'customers';
  if (array === state.pages) return 'pages';
  if (array === state.users) return 'users';
  if (array === state.exchangeRateHistory) return 'exchangeRateHistory';
  if (array === state.walletTransactions) return 'walletTransactions';
  if (array === state.serviceSubscriptions) return 'serviceSubscriptions';
  if (array === state.clothesProducts) return 'clothesProducts';
  if (array === state.clothesShipments) return 'clothesShipments';
  if (array === state.clothesOrders) return 'clothesOrders';
  if (array === state.clothesSettings) return 'clothesSettings';
  if (array === state.adCampaignRequests) return 'adCampaignRequests';
  if (array === state.appSettings) return 'appSettings';
  if (array === state.dollarPurchases) return 'dollarPurchases';
  return null;
}

// Local mode: a collection this session could not read in full (protected, or named incomplete by
// its snapshot) is never saved over its stored copy, so a change to it is gone after a reload.
function _collectionChangesUnsaved(name) {
  if (typeof getCollectionStorageScope === 'function' && getCollectionStorageScope() !== 'local') return false;
  if (typeof _inlinePartialCollections !== 'undefined' && _inlinePartialCollections.has(name)) return true;
  // An inconclusive boot froze every collection unread: its notice already says so.
  return window.__albayanIdbOpenInconclusive !== true &&
    typeof isCollectionCorrupted === 'function' && isCollectionCorrupted(name);
}

// Once per collection, at its first change after start-up: a success message never stands alone.
const _unsavedChangeWarned = new Set();
function _warnCollectionChangesUnsaved(name) {
  if (window.__albayanInitSettled !== true || _unsavedChangeWarned.has(name)) return;
  _unsavedChangeWarned.add(name);
  try {
    showNotification(
      state.language === 'ar' ? 'لم تُحفظ التغييرات' : 'Changes Not Saved',
      state.language === 'ar'
        ? `لا يمكن حفظ التغييرات على (${name}) في هذا الجهاز الآن، لأن جزءاً من بياناتها المحفوظة تعذّرت قراءته. أعد تحميل التطبيق قبل إجراء تغييرات أخرى.`
        : `Changes to "${name}" cannot be saved on this device right now: part of its saved data could not be read. Reload the app before making more changes.`,
      'warning'
    );
  } catch (_) {}
}

function markCollectionDirty(collectionName) {
  if (!collectionName || !PERSISTED_COLLECTIONS.includes(collectionName)) return;
  if (_collectionChangesUnsaved(collectionName)) _warnCollectionChangesUnsaved(collectionName);
  if (!db) return;
  // DATA SAFETY: never re-save a collection whose IndexedDB copy loaded
  // incomplete — rewriting it would overwrite the intact (unread) chunks with
  // the truncated in-memory array and destroy the missing records for good.
  if (typeof isCollectionCorrupted === 'function' && isCollectionCorrupted(collectionName)) {
    console.warn(`[albayan] Skipping IndexedDB re-save of "${collectionName}" — its stored copy is incomplete (protected from overwrite).`);
    return;
  }
  idbSync.dirty.add(collectionName);

  if (idbSync.timer) clearTimeout(idbSync.timer);
  idbSync.timer = setTimeout(() => {
    flushDirtyCollections().catch((e) => console.warn('IndexedDB flush error:', e));
  }, idbSync.debounceMs);
}

function markAllCollectionsDirty() {
  // A bulk re-save (a reopened connection, an import) is no one's change: skip, without the warning,
  // what markCollectionDirty would refuse anyway.
  for (const name of PERSISTED_COLLECTIONS) {
    if (!_collectionChangesUnsaved(name)) markCollectionDirty(name);
  }
}

// Rows the sanitize pass hid (an id today's rule refuses) are written back beside the visible ones,
// as read, so the collection keeps saving (protecting it dropped every later change). Only a list
// this page load built carries the rows as read; a snapshot's list went back into the arrays.
const _quarantinedOriginalRows = new WeakMap();
function _withQuarantinedRows(name, rows) {
  if (!Array.isArray(rows) || (typeof getCollectionStorageScope === 'function' && getCollectionStorageScope() !== 'local')) return rows;
  const hidden = state._quarantinedUnsafeRecords && state._quarantinedUnsafeRecords[name];
  const originals = Array.isArray(hidden) ? _quarantinedOriginalRows.get(hidden) : null;
  return originals && originals.length > 0 ? rows.concat(originals) : rows;
}

async function flushDirtyCollections() {
  // Another tab owns persistence now — writing this tab's (possibly stale)
  // arrays would overwrite its records. See the single-writer tab lock above.
  if (isAnotherTabWriter()) return;
  if (!db || idbSync.flushing) return;
  if (idbSync.dirty.size === 0) return;

  idbSync.flushing = true;
  const flushGeneration = idbSync.scopeGeneration;
  const toFlush = Array.from(idbSync.dirty);
  idbSync.dirty.clear();
  const failed = [];
  const written = [];
  _idbQuotaHit = false;

  try {
    for (const name of toFlush) {
      if (flushGeneration !== idbSync.scopeGeneration) break;
      // Edits queued while an earlier collection was saving are included in
      // this collection's upcoming write. Consume them at the write boundary,
      // not after its await: edits during this write still need another pass.
      idbSync.dirty.delete(name);
      try {
        _idbConnectionLost = false;
        const saved = await saveCollectionToIndexedDB(name, _withQuarantinedRows(name, state[name]));
        // The save reports a dead connection as a refusal: hand it to the recovery below.
        if (saved === false && _idbConnectionLost) throw Object.assign(new Error('IndexedDB connection lost'), { name: 'InvalidStateError' });
        if (saved === false) failed.push(name);
        else { written.push(name); _idbWrittenSinceSave.add(name); }
      } catch (e) {
        // iOS force-closed the connection (dead but truthy handle): null it so
        // saveState() keeps collections in the snapshot, then reopen below.
        if (e && e.name === 'InvalidStateError') {
          console.warn('IndexedDB connection lost mid-flush — falling back to localStorage');
          db = null;
          saveState();
          // onclose cannot run its reopen once db is null: reopen from here too.
          if (typeof initIndexedDB === 'function') {
            const recover = () => { if (typeof markAllCollectionsDirty === 'function') { markAllCollectionsDirty(); saveState(); } };
            initIndexedDB(recover).then((reopened) => { if (reopened) recover(); }).catch(() => {});
          }
          return;
        }
        console.warn(`IndexedDB save failed for "${name}":`, e);
        failed.push(name);
      }
    }
  } finally {
    idbSync.flushing = false;
  }

  // The authenticated cache namespace changed while a write was in flight.
  // The completed write captured its old scope; do not continue this batch or
  // requeue its names into the new user's namespace.
  if (flushGeneration !== idbSync.scopeGeneration) return;

  // Never lose the dirty marker when IndexedDB rejects a write (quota,
  // transaction abort, temporary WebView failure). Requeue it with bounded
  // backoff instead of tight-looping or waiting for an unrelated later edit.
  for (const name of failed) idbSync.dirty.add(name);

  // While the snapshot keeps unwritten start-up collections, save it after each flush: it drops the
  // written ones (a copy left marked would win over later stored changes at the next start) and
  // keeps the refused ones.
  if (_inlineUnsavedCollections.size > 0 && (written.length > 0 || failed.length > 0)) {
    for (const name of written) _inlineUnsavedCollections.delete(name);
    saveState();
  }

  if (failed.length > 0) {
    // Local mode: IndexedDB is the only saved copy. Warn once per failing spell;
    // "Storage Full" only for a quota refusal (it may follow one neutral note).
    const full = _idbQuotaHit, level = full ? 2 : 1, ar = state.language === 'ar';
    if (!state.serverMode && (idbSync.failWarned || 0) < level && !isAnotherTabWriter()) {
      idbSync.failWarned = level;
      showNotification(
        full ? (ar ? 'مساحة التخزين ممتلئة' : 'Storage Full') : (ar ? 'تأخّر الحفظ' : 'Saving Delayed'),
        full ? (ar
          ? 'لا يمكن حفظ آخر التغييرات — مساحة المتصفح ممتلئة. صدّر نسخة احتياطية من الإعدادات.'
          : 'Latest changes could not be saved — browser storage is full. Please export a backup from Settings.')
          : (ar ? 'تعذّر حفظ التغييرات على هذا الجهاز — جارٍ إعادة المحاولة.' : 'Changes could not be saved to this device yet — retrying.'),
        full ? 'error' : 'warning'
      );
    }
    if (idbSync.timer) clearTimeout(idbSync.timer);
    const delay = idbSync.retryDelayMs;
    idbSync.retryDelayMs = Math.min(idbSync.retryDelayMs * 2, idbSync.maxRetryDelayMs);
    idbSync.timer = setTimeout(() => {
      idbSync.timer = null;
      flushDirtyCollections().catch((e) => console.warn('IndexedDB retry error:', e));
    }, delay);
    return;
  }
  idbSync.retryDelayMs = 2000;
  idbSync.failWarned = 0;
  // Collections marked dirty during this flush lost their debounce to the
  // re-entrancy guard: flush them now (each pass clears the set).
  if (idbSync.dirty.size > 0) {
    await flushDirtyCollections();
  }
}

// ==========================================
// STORAGE-EVICTION DETECTION (local mode)
// ==========================================
// iOS ITP (7 days unvisited) and Android disk pressure can wipe localStorage AND IndexedDB;
// this cookie (not evicted with site storage, best-effort on iOS) tells a wipe from a fresh install.
let _hadDataSentinelSet = false;
function _maybeSetHadDataSentinel() {
  if (_hadDataSentinelSet) return;
  try {
    if ((typeof isServerModeEnabled === 'function') && isServerModeEnabled()) return;
    if (!Array.isArray(state.users) || state.users.length === 0) return;
    document.cookie = 'albayan_had_data=1; max-age=63072000; path=/; SameSite=Lax';
    _hadDataSentinelSet = true;
  } catch (_) {}
}

// True when the sentinel cookie above exists — i.e. a local workspace with
// real data lived on this device at some point, however storage looks now.
function _albayanHadDataCookie() {
  try {
    return String(document.cookie || '')
      .split(';')
      .some(part => part.trim().indexOf('albayan_had_data=') === 0);
  } catch (_) {
    return false;
  }
}

// Captured ONCE at boot by loadState() (snapshot missing, sentinel cookie kept): a later
// re-read could never see the eviction, as loadCollectionsFromStorage()'s trailing
// saveState() re-creates the snapshot before the first render.
let _storageLossAtBoot = false;

// Before the local first-run setup screen: true means the browser deleted this
// device's data (sentinel cookie, no snapshot at boot), so render the recovery
// screen instead. Any user clears it; "start fresh" sets _storageLossAcknowledged.
function albayanDetectStorageLoss() {
  try {
    if ((typeof isServerModeEnabled === 'function') && isServerModeEnabled()) return false;
    if (Array.isArray(state.users) && state.users.length > 0) return false;
    return _storageLossAtBoot;
  } catch (_) {
    return false;
  }
}

// The Settings export flow should call this after a successful backup export
// so the local-mode durability reminder stays quiet for the next few days.
function albayanNoteBackupExported() {
  try { localStorage.setItem('albayan_last_backup_export_at', String(Date.now())); } catch (_) {}
}

function saveState() {
  // Another tab is the single writer now (see the tab lock above) — this
  // tab's snapshot may be stale and must not clobber the winner's.
  if (isAnotherTabWriter()) return;
  // Kept outside the try: the quota fallback below saves this same snapshot with fewer logs.
  let sanitizedToSave = null;
  try {
    // Create a copy of state with optimized log storage
    // Keep only recent logs in localStorage, all logs are in IndexedDB
    const logsForStorage = db ? state.logs.slice(0, MAX_LOGS_IN_LOCALSTORAGE) : state.logs;
    
    const toSave = { ...state };
    toSave.logs = logsForStorage; // Only store recent logs in localStorage
    // Never persist full user object in localStorage (sessionStorage is the source of truth)
    delete toSave.currentUser;
    // Collections persist in IndexedDB only. CRITICAL: without it (db === null: some private modes,
    // older WebViews) they stay in this snapshot, or business data would vanish on the next reload.
    // So do they while a collection start-up took from this snapshot is unwritten.
    const serverBacked = (typeof isServerModeEnabled === 'function') && isServerModeEnabled();
    const keepCollections = !serverBacked && (!db || _inlineUnsavedCollections.size > 0);
    delete toSave._collectionsInline;  // never re-emit a marker loaded from an older snapshot
    delete toSave._collectionsInlinePartial;
    // With IndexedDB, only collections it has not written stay (start-up ones, pending or refused
    // writes, ones read incomplete): a copy of a written one, left marked when localStorage refuses
    // this save, would win over it next start.
    for (const key of PERSISTED_COLLECTIONS) {
      if (!keepCollections || (db && !_inlineUnsavedCollections.has(key) && !idbSync.dirty.has(key) && !_collectionChangesUnsaved(key))) delete toSave[key];
    }
    if (keepCollections && (db || window.__albayanIdbOpenInconclusive !== true || _inlineSnapshotAdopted)) {
      // This snapshot is the newest copy: the next startup must prefer it over IndexedDB.
      // (An inconclusive boot loaded nothing, so its empty arrays must never win, unless it
      // adopted a marked snapshot: that one is still the newest copy.)
      const stamp = Date.now();
      toSave._collectionsInline = stamp;
      // Except a collection this session never read in full: it must not win over the intact stored
      // copy. The list carries this stamp: an older build saves the key again beside its own marker,
      // and loadState honors it only under the marker it was saved with.
      const partial = PERSISTED_COLLECTIONS.filter(_collectionChangesUnsaved);
      if (partial.length > 0) toSave._collectionsInlinePartial = { at: stamp, names: partial };
      // Without IndexedDB none is written: a reopened connection keeps them until a flush does.
      if (!db) PERSISTED_COLLECTIONS.forEach(key => partial.includes(key) || _inlineUnsavedCollections.add(key));
    }
    // The studio shell must never rewrite the manager's remembered page.
    if (typeof IS_STUDIO_SHELL !== 'undefined' && IS_STUDIO_SHELL) {
      try {
        const prior = JSON.parse(localStorage.getItem('albayan_complete_state') || 'null');
        if (prior && prior.currentView) toSave.currentView = prior.currentView;
        else delete toSave.currentView;
      } catch (_) { delete toSave.currentView; }
    }
    // Mark metadata for migration/debugging
    toSave._storageVersion = 2;
    toSave._persistedAt = new Date().toISOString();
    // Avoid persisting runtime-only UI fields
    delete toSave.isMobileMenuOpen;
    delete toSave.commandPaletteOpen;
    delete toSave.activeModal;
    delete toSave.modalData;
    delete toSave.tempAdFunding;
    delete toSave.tempMergeFunding;
    delete toSave.tempMixedReceiptTargetUSD;
    delete toSave.tempAdPhotos;
    delete toSave.tempAdPrimaryPhotoIndex;
    delete toSave.tempAdPrimaryPhotoDirty;
    delete toSave.tempReceiptPhotos;
    delete toSave.tempAdPhotosDirty;
    delete toSave.tempReceiptPhotosDirty;
    // Runtime-only connectivity flag (first-visit health-probe result)
    delete toSave.serverProbeFailed;
    // Session-only server caches (loadState() ignores them in older snapshots too). The audit trail's
    // load time and completeness go with its rows, dropped below: a restored load time told a page
    // reloaded within 15 s that its empty trail was fresh, and Audit Logs fetched nothing. The plan
    // catalog is cached for one session (refreshSubscriptionPlans): saved here, later sessions never
    // asked again, and the hub price pills and the Studio "Plan price" top-up kept an old price.
    delete toSave.serverLogsLoadedAt;
    delete toSave.serverLogsComplete;
    delete toSave.subscriptionPlans;

    delete toSave.serverLogs;  // server-owned, refetched (04-permissions); 14 ms + 360 KB per save otherwise
    // Sanitize before persistence (defense-in-depth)
    sanitizedToSave = Security.sanitizeObject(toSave);
    // PERFORMANCE: serialize ONCE for both the size check and the write (hot
    // path; no-IDB snapshots carry photos). length ≈ bytes: the data is ASCII.
    let dataString = JSON.stringify(sanitizedToSave);
    const sizeInMB = dataString.length / (1024 * 1024);
    if (sizeInMB > 4) {
      console.warn(`LocalStorage data size: ${sizeInMB.toFixed(2)}MB - approaching limit`);
      // Further reduce logs and re-serialize only in this rare branch.
      sanitizedToSave.logs = state.logs.slice(0, 100);
      dataString = JSON.stringify(sanitizedToSave);
    }

    localStorage.setItem('albayan_complete_state', dataString);
    _idbWrittenSinceSave.clear();
    // Storage-eviction sentinel: in local mode with real data, leave a cookie
    // behind so a later browser wipe of localStorage+IndexedDB (Safari ITP,
    // Chrome storage pressure) is distinguishable from a genuine first run.
    _maybeSetHadDataSentinel();
  } catch (error) {
    console.error('Error saving state:', error);
    
    // If quota exceeded, try with fewer logs
    if (error.name === 'QuotaExceededError' || error.message.includes('quota')) {
      // CRITICAL: without IndexedDB, this localStorage snapshot is the ONLY
      // persisted copy of the business data. Overwriting it with a reduced,
      // collection-less snapshot would destroy that copy — so in no-IDB mode
      // we keep the last good snapshot and just warn the user.
      if (!db) {
        console.warn('Storage quota exceeded and IndexedDB is unavailable — keeping the previous snapshot to protect data.');
        try {
          showNotification(
            state.language === 'ar' ? 'مساحة التخزين ممتلئة' : 'Storage Full',
            state.language === 'ar'
              ? 'لا يمكن حفظ آخر التغييرات — مساحة المتصفح ممتلئة. صدّر نسخة احتياطية من الإعدادات.'
              : 'Latest changes could not be saved — browser storage is full. Please export a backup from Settings.',
            'error'
          );
        } catch (_) {}
      }
      // IndexedDB holds every audit log: retry the same snapshot with fewer, never a short list of keys
      // (it lost the local recovery key, mode override and server markers only this snapshot holds).
      for (const keepLogs of [50, 0]) {
        if (!sanitizedToSave || !db) break;
        try {
          sanitizedToSave.logs = Security.sanitizeObject(state.logs.slice(0, keepLogs));
          localStorage.setItem('albayan_complete_state', JSON.stringify(sanitizedToSave));
          _idbWrittenSinceSave.clear();
          _maybeSetHadDataSentinel();
          return;
        } catch (e) {}
      }
      // Still over the quota: the previous snapshot stays, minus copies IndexedDB has written since.
      if (_idbWrittenSinceSave.size) try {
        const prior = JSON.parse(localStorage.getItem('albayan_complete_state'));
        if (prior?._collectionsInline) {
          _idbWrittenSinceSave.forEach(k => delete prior[k]);
          localStorage.setItem('albayan_complete_state', JSON.stringify(prior));
        }
        _idbWrittenSinceSave.clear();
      } catch (_) {}
    } else {
      // Only show error for non-quota issues
    }
  }
}

// PERFORMANCE: Debounced saveState to avoid blocking UI during rapid navigation
let _saveStateTimer = null;
function debouncedSaveState() {
  if (_saveStateTimer) clearTimeout(_saveStateTimer);
  _saveStateTimer = setTimeout(() => {
    _saveStateTimer = null;
    saveState();
  }, 300); // Save after 300ms of inactivity
}

function loadState() {
  try {
    const saved = localStorage.getItem('albayan_complete_state');
    if (!saved) {
      // EVICTION SIGNAL — now or never (a later saveState() re-creates the
      // snapshot). Only a clean absence counts; a corrupt snapshot throws below.
      _storageLossAtBoot = _albayanHadDataCookie();
    }
    if (saved) {
      const parsed = JSON.parse(saved);
      
      // Sanitize loaded data to prevent XSS from corrupted storage
      const sanitizedData = Security.sanitizeObject(parsed);

      // Legacy large collections (old versions and no-IndexedDB mode keep them here), built
      // from PERSISTED_COLLECTIONS: a hard-coded list once missed the wallet (wiped on reload).
      const legacyCollections = {};
      for (const key of PERSISTED_COLLECTIONS) {
        legacyCollections[key] = Array.isArray(sanitizedData[key]) ? sanitizedData[key] : null;
      }
      // Stamped only by a save that ran while IndexedDB was unavailable: that snapshot is the newest copy.
      legacyCollections._collectionsInline = !!sanitizedData._collectionsInline;
      // ...but for the collections it names incomplete, when saved under this marker (saveState).
      const partialMark = sanitizedData._collectionsInlinePartial;
      legacyCollections._collectionsInlinePartial = partialMark && typeof partialMark === 'object' &&
        Array.isArray(partialMark.names) && sanitizedData._collectionsInline &&
        partialMark.at === sanitizedData._collectionsInline
        ? partialMark.names.map(String) : [];
      delete sanitizedData._collectionsInline;
      delete sanitizedData._collectionsInlinePartial;
      // Do not merge large collections from localStorage into runtime state (they belong in IndexedDB)
      for (const key of PERSISTED_COLLECTIONS) delete sanitizedData[key];
      
      // Session-only server caches saveState() leaves out; snapshots older builds saved still hold them.
      delete sanitizedData.serverLogsLoadedAt;
      delete sanitizedData.serverLogsComplete;
      delete sanitizedData.subscriptionPlans;
      // An open ad form's merged funds, which older builds saved: never brought into a later form.
      delete sanitizedData.tempMergeFunding;
      delete sanitizedData.tempMixedReceiptTargetUSD;

      // Merge saved state but keep runtime-only properties
      Object.assign(state, sanitizedData, {
        isMobileMenuOpen: false,
        commandPaletteOpen: false,
        activeModal: null,
        modalData: null
      });
      
      // Ensure arrays exist (for backwards compatibility)
      if (!Array.isArray(state.receipts)) state.receipts = [];
      if (!Array.isArray(state.ads)) state.ads = [];
      if (!Array.isArray(state.customers)) state.customers = [];
      if (!Array.isArray(state.pages)) state.pages = [];
      if (!Array.isArray(state.logs)) state.logs = [];
      if (!Array.isArray(state.users)) state.users = [];
      if (!Array.isArray(state.exchangeRateHistory)) state.exchangeRateHistory = [];
      if (!Array.isArray(state.walletTransactions)) state.walletTransactions = [];
      if (!Array.isArray(state.serviceSubscriptions)) state.serviceSubscriptions = [];
      if (!Array.isArray(state.clothesProducts)) state.clothesProducts = [];
      if (!Array.isArray(state.clothesShipments)) state.clothesShipments = [];
      if (!Array.isArray(state.clothesOrders)) state.clothesOrders = [];
      if (!Array.isArray(state.clothesSettings)) state.clothesSettings = [];
      if (!Array.isArray(state.appSettings)) state.appSettings = [];
      if (!Array.isArray(state.dollarPurchases)) state.dollarPurchases = [];

      // Validate language (must be 'en' or 'ar')
      if (state.language !== 'en' && state.language !== 'ar') {
        state.language = 'en';
      }
      
      // Validate theme (must be 'light', 'dark', or 'system')
      if (state.theme !== 'light' && state.theme !== 'dark' && state.theme !== 'system') {
        state.theme = 'light';
      }
      
      // Migrate receipts from ads array to receipts array (backwards compatibility)
      const receiptsInAds = state.ads.filter(a => a.recordType === 'receipt');
      if (receiptsInAds.length > 0) {
        receiptsInAds.forEach(r => {
          if (!state.receipts.find(existing => existing.id === r.id)) {
            state.receipts.push(r);
          }
        });
        // Remove receipts from ads array
        state.ads = state.ads.filter(a => a.recordType !== 'receipt');
        saveState();
      }
      
      // Validate session if user is logged in
      if (state.currentUser && !SessionManager.isAuthenticated()) {
        state.currentUser = null; // Session expired, log out
      }

      return legacyCollections;
    }
  } catch (error) {
    console.error('Error loading state:', error);
    // Log security event for potential data tampering
    addSecurityLog('data_load_error', error.message);
  }
  return null;
}

// Security logging for suspicious activities
function addSecurityLog(type, details) {
  const log = {
    id: Security.generateSecureId('security'),
    type,
    details: Security.sanitizeInput(details),
    timestamp: new Date().toISOString(),
    userAgent: navigator.userAgent
  };
  
  // Store in a separate security log
  try {
    const securityLogs = JSON.parse(localStorage.getItem('albayan_security_logs') || '[]');
    securityLogs.unshift(log);
    // BEST PRACTICE: Use constant for limit
    if (securityLogs.length > LIMIT_CONSTANTS.MAX_SECURITY_LOGS) securityLogs.length = LIMIT_CONSTANTS.MAX_SECURITY_LOGS;
    localStorage.setItem('albayan_security_logs', JSON.stringify(securityLogs));
  } catch (e) {
    console.error('Failed to log security event:', e);
  }
}

// ==========================================
// DATA LOADING, MIGRATION, SANITIZATION (IndexedDB-first)
// ==========================================

function normalizeReceiptsFromAds() {
  if (!Array.isArray(state.ads)) state.ads = [];
  if (!Array.isArray(state.receipts)) state.receipts = [];

  const receiptsInAds = state.ads.filter(a => a && a.recordType === 'receipt');
  if (receiptsInAds.length === 0) return false;

  for (const r of receiptsInAds) {
    if (!state.receipts.find(existing => existing.id === r.id)) {
      state.receipts.push(r);
    }
  }
  state.ads = state.ads.filter(a => !a || a.recordType !== 'receipt');
  return true;
}

// Warn (once per collection) that a stored collection loaded incomplete and is protected. Reload
// first: a lost connection leaves it intact, and an older backup over it would replace newer data.
function _notifyCollectionCorruption(name) {
  try {
    if (!Array.isArray(state._corruptedCollections)) state._corruptedCollections = [];
    if (!state._corruptedCollections.includes(name)) state._corruptedCollections.push(name);
    console.error(`[albayan] IndexedDB copy of "${name}" is incomplete — protected from overwrite; changes to it are not saved this session.`);
    if (typeof showNotification === 'function') {
      const ar = `تعذّرت قراءة بعض بيانات (${name}) المحفوظة كاملة على هذا الجهاز، وهي محمية من الكتابة فوقها، لذلك لا تُحفظ التغييرات عليها الآن. أعد تحميل التطبيق، وإذا ظهرت هذه الرسالة مرة أخرى فاستعد نسخة احتياطية حديثة من الإعدادات.`;
      const en = `Some saved "${name}" data could not be read in full on this device. It is protected from being overwritten, so changes to it are not saved now. Reload the app; if this message comes back, restore a recent backup in Settings.`;
      showNotification(
        state.language === 'ar' ? 'تحذير سلامة البيانات' : 'Data Safety Warning',
        state.language === 'ar' ? ar : en,
        'error'
      );
    }
  } catch (_) {}
}

// Hidden (quarantined) rows: everything else in the collection works and saves normally.
function _notifyQuarantinedRecords(name, count) {
  try {
    console.warn(`[albayan] ${count} stored "${name}" record(s) have an unsafe id — hidden, kept in storage and exports.`);
    if (typeof showNotification === 'function') {
      showNotification(
        state.language === 'ar' ? 'تحذير سلامة البيانات' : 'Data Safety Warning',
        state.language === 'ar'
          ? `${count} من سجلات (${name}) المحفوظة تستخدم معرّفاً لم يعد التطبيق يقبله، لذلك أُخفيت. تبقى محفوظة على هذا الجهاز وفي النسخ الاحتياطية المُصدَّرة، وبقية البيانات تعمل وتُحفظ بشكل طبيعي.`
          : `${count} saved "${name}" record(s) use an id this app no longer accepts, so they are hidden. They stay saved on this device and in exported backups; everything else works and saves normally.`,
        'warning'
      );
    }
  } catch (_) {}
}

async function loadCollectionsFromStorage(legacyCollections = null) {
  const legacy = legacyCollections || {};
  const hadConnection = !!db;
  // The snapshot's newest copy: marked, not named incomplete, and its own array not empty before the
  // hidden rows below go back (the previous build marked unread arrays empty beside an older list
  // after an open error or a connection loss, and those rows alone won over the stored collection).
  const partial = new Set(Array.isArray(legacy._collectionsInlinePartial) ? legacy._collectionsInlinePartial : []);
  const inlineNonEmpty = new Set(PERSISTED_COLLECTIONS.filter(name => Array.isArray(legacy[name]) && legacy[name].length > 0));
  const newestInline = name => !!legacy._collectionsInline && !partial.has(name) && inlineNonEmpty.has(name);
  // Hidden (quarantined) rows live in the snapshot's own list: put them back so a write keeps them and
  // the sanitize pass lists them again (same id: already there). Never into an empty array: the list
  // keeps them, and an unread collection must not look non-empty in a marked snapshot.
  const hidden = getCollectionStorageScope() === 'local' && state._quarantinedUnsafeRecords &&
    typeof state._quarantinedUnsafeRecords === 'object' ? state._quarantinedUnsafeRecords : null;
  const idOf = row => String(Security.sanitizeObject(row && row.id !== undefined && row.id !== null ? row.id : ''));
  const withHidden = (name, rows) => {
    if (!hidden || !Array.isArray(rows) || rows.length === 0 || !Array.isArray(hidden[name])) return rows;
    const present = new Set(rows.map(idOf));
    const missing = hidden[name].map(entry => entry && entry.record)
      .filter(row => row && typeof row === 'object' && !present.has(idOf(row)));
    return missing.length > 0 ? rows.concat(missing) : rows;
  };
  if (hidden) for (const name of PERSISTED_COLLECTIONS) legacy[name] = withHidden(name, legacy[name]);
  // Without IndexedDB nothing can complete what the snapshot calls incomplete: it stays so.
  if (!hadConnection && legacy._collectionsInline && getCollectionStorageScope() === 'local') {
    // What it left out (IndexedDB wrote it) is unread at an inconclusive boot: incomplete too.
    if (window.__albayanIdbOpenInconclusive === true) PERSISTED_COLLECTIONS.forEach(name => Array.isArray(legacy[name]) || partial.add(name));
    partial.forEach(name => _inlinePartialCollections.add(name));
  }
  let connectionLost = false;
  // A refused write (quota, an aborted transaction, a dead handle) keeps the snapshot's copy, marked,
  // until a flush writes it (it was dropped at once, leaving memory the only copy); the flush retries
  // and warns. Another tab holding the writer lock is no refusal: that tab saves.
  const resave = async (name) => {
    _idbConnectionLost = false;
    // The writer loops to the stored chunk count unchecked: a huge one is protected instead.
    if ((await idbGet(DATA_STORE_NAME, getCollectionMetaKey(name)).catch(() => null))?.chunkCount > 1e5) { markCollectionCorrupted(name); _notifyCollectionCorruption(name); return false; }
    if (await saveCollectionToIndexedDB(name, state[name]) !== false || isAnotherTabWriter()) return true;
    _inlineUnsavedCollections.add(name);
    if (_idbConnectionLost) {
      // iOS closed the connection without an onclose: continue without it, as a flush does.
      db = null;
      connectionLost = true;
    } else {
      markCollectionDirty(name);
    }
    return false;
  };

  for (const name of PERSISTED_COLLECTIONS) {
    let loaded = null;

    // Connection lost mid-load: what was not read yet is NOT empty (kept out of every save).
    if (hadConnection && !db && getCollectionStorageScope() === 'local' && !newestInline(name)) {
      markCollectionCorrupted(name);
      if (Array.isArray(legacy[name])) state[name] = legacy[name];
      else if (!Array.isArray(state[name])) state[name] = [];
      _notifyCollectionCorruption(name);
      continue;
    }

    // The newest copy wins anyway: a failed read must not leave it flagged and unwritten.
    if (db && !newestInline(name)) {
      try {
        loaded = await loadCollectionFromIndexedDB(name);
      } catch (e) {
        if (e && e.code === 'IDB_COLLECTION_CORRUPT') {
          // An incomplete IndexedDB copy: prefer the legacy snapshot (it may be complete), else the
          // partial rows. It stays flagged corrupted (NOT re-saved over the intact chunks); we warn.
          if (Array.isArray(legacy[name])) {
            state[name] = legacy[name];
          } else if (Array.isArray(e.partialData)) {
            state[name] = e.partialData;
          } else if (!Array.isArray(state[name])) {
            state[name] = [];
          }
          _notifyCollectionCorruption(name);
          continue;
        }
        throw e;
      }
    }

    if (newestInline(name)) {
      // Edits made while IndexedDB was unavailable live only in the snapshot: a non-empty copy wins and is re-persisted.
      state[name] = legacy[name];
      if (db) await resave(name);
      else {
        _inlineSnapshotAdopted = true;
        // The connection died before its turn: unwritten, so the snapshot keeps it until a flush on
        // the new connection does (else another collection's write let saveState drop it).
        if (hadConnection) _inlineUnsavedCollections.add(name);
      }
    } else if (loaded !== null && loaded !== undefined) {
      // A server cache saved before lean saves may hold photo bytes: drop them and rewrite it once.
      state[name] = getCollectionStorageScope() === 'local' ? loaded : leanServerMediaRows(name, loaded);
      if (state[name] !== loaded) markCollectionDirty(name);
    } else if (Array.isArray(legacy[name])) {
      // Legacy migration path: seed IndexedDB from localStorage snapshot
      state[name] = legacy[name];
      if (db) await resave(name);
    } else {
      if (!Array.isArray(state[name])) state[name] = [];
    }
  }
  // ...and into what IndexedDB held: a stored copy that lost them gets them back at its next write.
  if (hidden) for (const name of PERSISTED_COLLECTIONS) state[name] = withHidden(name, state[name]);

  // Backwards compatibility: receipts used to be stored in ads[]
  const normalized = normalizeReceiptsFromAds();
  if (normalized && db) {
    // Never re-save a corrupted collection (would overwrite intact chunks). Receipts first: ads[]
    // is rewritten without them only once receipts holds them, or they were in neither stored copy.
    if (!isCollectionCorrupted('receipts') && await resave('receipts') && db && !isCollectionCorrupted('ads')) {
      await resave('ads');
    }
  }

  // As a flush does after a dead handle: open a new connection; one that opens re-saves everything.
  if (connectionLost && typeof initIndexedDB === 'function') {
    const recover = () => { markAllCollectionsDirty(); saveState(); };
    initIndexedDB(recover).then((reopened) => { if (reopened) recover(); }).catch(() => {});
  }

  // Persist the refreshed localStorage snapshot. With IndexedDB available
  // this drops the large arrays from localStorage; without IndexedDB,
  // saveState() now keeps them there so existing data is never wiped.
  saveState();
}

async function sanitizeCollectionInPlace(collectionName) {
  const arr = state[collectionName];
  if (!Array.isArray(arr) || arr.length === 0) return;
  const asRead = arr.slice();  // a hidden row is saved back as read, never as its sanitized copy

  const chunk = 500;
  for (let i = 0; i < arr.length; i += chunk) {
    const end = Math.min(i + chunk, arr.length);
    for (let j = i; j < end; j++) {
      const item = arr[j];
      if (item && typeof item === 'object') {
        arr[j] = Security.sanitizeRecord(collectionName, item);
      } else if (typeof item === 'string') {
        arr[j] = Security.sanitizeInput(item);
      }
    }
    // Yield to keep UI responsive
    await new Promise(r => setTimeout(r, 0));
  }

  // Old caches predate strict id validation: unsafe records are quarantined, never rendered (stored
  // XSS) nor silently dropped. They stay exportable, and every save writes them back beside the
  // visible rows (_withQuarantinedRows), so the collection itself keeps saving.
  const safe = [];
  const quarantined = [];
  const quarantinedAsRead = [];
  const sameRows = asRead.length === arr.length;  // else the sanitized copy is all there is to save
  for (let i = 0; i < arr.length; i++) {
    const result = Security.validateRecordIdentifiers(arr[i], `${collectionName}[${i}]`);
    if (result.valid) safe.push(arr[i]);
    else {
      quarantined.push({ record: arr[i], reason: result.error || 'Invalid identifier' });
      quarantinedAsRead.push(sameRows ? asRead[i] : arr[i]);
    }
  }
  if (quarantined.length > 0) {
    if (!state._quarantinedUnsafeRecords || typeof state._quarantinedUnsafeRecords !== 'object') {
      state._quarantinedUnsafeRecords = {};
    }
    state._quarantinedUnsafeRecords[collectionName] = quarantined;
    _quarantinedOriginalRows.set(quarantined, quarantinedAsRead);
    state[collectionName] = safe;
    _notifyQuarantinedRecords(collectionName, quarantined.length);
  }
}

async function sanitizeAllCollectionsForRendering() {
  for (const name of PERSISTED_COLLECTIONS) {
    await sanitizeCollectionInPlace(name);
  }
}

function assertCachedCollectionIdentifiersSafe() {
  for (const name of PERSISTED_COLLECTIONS) {
    const records = state[name];
    if (!Array.isArray(records)) continue;
    const result = Security.validateRecordIdentifiers(records, `cache.${name}`);
    if (!result.valid) {
      const error = new Error(`Unsafe cached business data rejected: ${result.error}`);
      error.code = 'UNSAFE_CACHED_IDENTIFIER';
      throw error;
    }
  }
  return true;
}

// ==========================================
// DATA MIGRATION: Normalize old records
// ==========================================
// Ensures old data has all required fields so new features work correctly
const LEGACY_DELIVERY_STATUS_NAMES = Object.freeze({
  office: 'Office', 'needs delivery': 'Needs Delivery', 'in progress': 'In Progress',
  delivered: 'Delivered', canceled: 'Canceled', cancelled: 'Canceled'
});

function migrateOldDataFormats({ records = state, collections = ['receipts', 'ads', 'customers', 'pages'], persist = true, numberRecords = true } = {}) {
  let changed = false;
  const selected = new Set(collections);
  const positiveSavedNumber = value => {
    if (typeof value !== 'number' && typeof value !== 'string') return 0;
    const number = Number(value);
    return Number.isFinite(number) && number > 0 ? number : 0;
  };
  const normalizeDeliveryStatus = record => {
    const key = String(record.deliveryStatus || '').trim().toLowerCase().replace(/[_-]+/g, ' ').replace(/\s+/g, ' ');
    const normalized = Object.prototype.hasOwnProperty.call(LEGACY_DELIVERY_STATUS_NAMES, key)
      ? LEGACY_DELIVERY_STATUS_NAMES[key] : null;
    // An unknown historical status is not proof that a delivery is in Office.
    if (normalized && normalized !== record.deliveryStatus) {
      record.deliveryStatus = normalized;
      changed = true;
    }
  };

  // Migrate Receipts - ALWAYS process ALL receipts (including old data)
  if (selected.has('receipts') && Array.isArray(records.receipts)) {
    for (const receipt of records.receipts) {
      if (!receipt) continue;
      // Process even deleted records to ensure data consistency

      // Ensure receipt has isPaid boolean
      if (receipt.isPaid === undefined) {
        const status = String(receipt.status || '').toLowerCase();
        receipt.isPaid = (status === 'paid');
        changed = true;
      }

      // Ensure receipt has amountUSD/amountLocal
      if (receipt.amountUSD === undefined && receipt.amount !== undefined) {
        receipt.amountUSD = parseFloat(receipt.amount) || 0;
        changed = true;
      }
      if (receipt.amountLocal === undefined && receipt.amountLYD !== undefined) {
        receipt.amountLocal = parseFloat(receipt.amountLYD) || 0;
        changed = true;
      }

      // Ensure serialNumber is consistent with finalReceiptNo
      if (!receipt.serialNumber && receipt.finalReceiptNo) {
        receipt.serialNumber = receipt.finalReceiptNo;
        changed = true;
      }

      // Normalize createdAt
      if (!receipt.createdAt && receipt.startDate) {
        receipt.createdAt = receipt.startDate;
        changed = true;
      }

      normalizeDeliveryStatus(receipt);

      // Ensure exchangeRate is a number
      if (typeof receipt.exchangeRate === 'string' && receipt.exchangeRate.trim()
          && Number.isFinite(Number(receipt.exchangeRate)) && Number(receipt.exchangeRate) > 0) {
        receipt.exchangeRate = Number(receipt.exchangeRate);
        changed = true;
      }

      // Ensure editHistory is an array
      if (receipt.editHistory && !Array.isArray(receipt.editHistory)) {
        receipt.editHistory = [];
        changed = true;
      }
      if (typeof receipt.editCount !== 'number') {
        receipt.editCount = Array.isArray(receipt.editHistory) ? receipt.editHistory.length : 0;
        changed = true;
      }
    }
  }

  // Migrate Ads - ALWAYS process ALL ads (including old data)
  if (selected.has('ads') && Array.isArray(records.ads)) {
    for (const ad of records.ads) {
      if (!ad) continue;

      // The server charges an ad STORED without allocation arrays that names a receipt to that receipt
      // (company_debt_coverage.coverable_ad_debt_detail); the empty arrays added below hid that shape
      // from getCustomerCoverableAdDebt. A client-only read marker keeps it: never sent (updateRecord
      // drops it), and a server copy stored with arrays arrives as a fresh row without it.
      if (!Array.isArray(ad.receiptAllocations) && !Array.isArray(ad.dueAllocations)
          && !Array.isArray(ad.companyFundingAllocations)) {
        ad._legacyRowless = true;
      }

      // Ensure ad has receiptAllocations array
      if (!Array.isArray(ad.receiptAllocations)) {
        ad.receiptAllocations = [];
        changed = true;

        // Migrate old single-receipt linking to receiptAllocations
        // For receipt-linked unpaid ads, receiptId is the debt source reference,
        // not proof that money was already paid. Turning it into paid funding
        // would consume the receipt twice and erase the customer's debt.
        const isLinkedUnpaidDebt = getAdPaymentState(ad) === 'not_paid'
          && ['driver', 'in_shop'].includes(String(ad.collectionMethod || '').toLowerCase());
        const linkedReceiptId = ad.fundingReceiptId || (!isLinkedUnpaidDebt ? ad.receiptId : '');
        const hasRecordedSpend = ad.spentUSD !== undefined && ad.spentUSD !== null && ad.spentUSD !== '';
        const legacyAllocationUSD = Math.max(Number(hasRecordedSpend ? ad.spentUSD : ad.amountUSD) || 0, 0);
        if (linkedReceiptId && legacyAllocationUSD > 0) {
          ad.receiptAllocations.push({
            receiptId: String(linkedReceiptId),
            amountUSD: legacyAllocationUSD
          });
          changed = true;
        }
      }

      // Normalize string IDs in receiptAllocations
      if (Array.isArray(ad.receiptAllocations)) {
        for (const alloc of ad.receiptAllocations) {
          if (alloc && alloc.receiptId) {
            alloc.receiptId = String(alloc.receiptId);
          }
        }
      }

      // Ensure dueAllocations array exists
      if (!Array.isArray(ad.dueAllocations)) {
        ad.dueAllocations = [];
        changed = true;
        // Use the recorded due mirror, not the whole ad budget: mixed paid/due
        // funding must match the server without charging the paid share twice.
        const legacyDueUSD = (() => {
          const usd = positiveSavedNumber(ad.dueAmountToUseUSD);
          if (usd > 0) return usd;
          const lyd = positiveSavedNumber(ad.dueAmountToUseLYD);
          const rate = positiveSavedNumber(ad.exchangeRate);
          // Today's workspace rate cannot establish an old ad's USD debt. Nor can the 0.001 the server
          // stores for a rate of 0, or the "1" old builds saved for an unknown rate: 500 LYD became a
          // $500,000 row, and once a row exists no reader looks at the guarded mirror again. Same rule
          // as _localLegacyDueMinor and the server's _financial_ad_due_usage; the ad stays rowless.
          return lyd > 0 && rate > 0.001 && rate !== 1 ? lyd / rate : 0;
        })();
        if (ad.linkedDeliveryReceiptId && getAdPaymentState(ad) !== 'paid' && legacyDueUSD > 0) {
          ad.dueAllocations.push({
            receiptId: String(ad.linkedDeliveryReceiptId),
            amountUSD: Math.round(legacyDueUSD * 100) / 100
          });
          changed = true;
        }
      }

      // Ensure ad has customerId
      if (!ad.customerId && ad.customer) {
        ad.customerId = ad.customer;
        changed = true;
      }

      // Ensure ad has pageId
      if (!ad.pageId && ad.page) {
        ad.pageId = ad.page;
        changed = true;
      }

      // Normalize createdAt
      if (!ad.createdAt && ad.startDate) {
        ad.createdAt = ad.startDate;
        changed = true;
      }

      normalizeDeliveryStatus(ad);
    }
  }

  // Migrate Customers - ALWAYS process ALL customers
  if (selected.has('customers') && Array.isArray(records.customers)) {
    for (const customer of records.customers) {
      if (!customer) continue;

      // Ensure phones is an array
      if (!Array.isArray(customer.phones)) {
        if (customer.phone) {
          customer.phones = [customer.phone];
        } else {
          customer.phones = [];
        }
        changed = true;
      }

      // Ensure name exists
      if (!customer.name) {
        customer.name = 'Unknown';
        changed = true;
      }
    }
  }

  // Migrate Pages - ALWAYS process ALL pages
  if (selected.has('pages') && Array.isArray(records.pages)) {
    for (const page of records.pages) {
      if (!page) continue;

      // Ensure customerIds is an array
      if (!Array.isArray(page.customerIds)) {
        if (page.customerId) {
          page.customerIds = [page.customerId];
        } else {
          page.customerIds = [];
        }
        changed = true;
      }

      // Ensure name exists
      if (!page.name) {
        page.name = 'Unnamed Page';
        changed = true;
      }
    }
  }

  // Assign sequential numbers to all records
  if (numberRecords) assignSequentialNumbers();

  if (changed && persist) {
    for (const collection of selected) markCollectionDirty(collection);
    // Save immediately to persist migrations
    saveState();
  }

  return changed;
}

// Local read compatibility only; normalize incoming rows without rescanning
// unrelated collections. Full contract: docs/DATA_COMPATIBILITY.md.
function normalizeLegacyCollectionRecords(collection, records) {
  return migrateOldDataFormats({
    records: { [collection]: records }, collections: [collection],
    persist: false, numberRecords: false
  });
}

// ==========================================
// SEQUENTIAL NUMBERING: Assign display numbers
// ==========================================
// Assigns sequential numbers (1, 2, 3...) to records based on creation order
// PERFORMANCE: Only assigns if missing, uses cached sort when possible
let _seqNoCache = {
  ads: null,
  receipts: null,
  customers: null,
  pages: null,
  lastUpdate: 0
};

function assignSequentialNumbers(force = false, collections = ['ads', 'receipts', 'customers', 'pages']) {
  const now = Date.now();
  const selected = new Set(collections);
  // Only recalculate if forced or cache is stale (>5 seconds old)
  if (!force && (now - _seqNoCache.lastUpdate) < 5000 && _seqNoCache.ads !== null) {
    return; // Use cached numbers
  }
  
  // Helper to sort by creation time (optimized - cache timestamps)
  const getTime = (item) => {
    if (item._cachedTime !== undefined) return item._cachedTime;
    const time = new Date(item.createdAt || item.startDate || item._created || 0).getTime();
    item._cachedTime = time; // Cache for next sort
    return time;
  };
  
  const sortByCreated = (a, b) => getTime(a) - getTime(b);
  
  // Assign numbers to Ads (only if missing or forced)
  if (selected.has('ads') && Array.isArray(state.ads)) {
    const visible = getVisibleRecords(state.ads);
    const needsUpdate = force || visible.some(ad => !ad._seqNo);
    if (needsUpdate) {
      const sorted = visible.slice().sort(sortByCreated);
      sorted.forEach((ad, idx) => {
        ad._seqNo = idx + 1;
      });
      _seqNoCache.ads = sorted.length;
    }
  }
  
  // Assign numbers to Receipts
  if (selected.has('receipts') && Array.isArray(state.receipts)) {
    const visible = getVisibleRecords(state.receipts);
    const needsUpdate = force || visible.some(r => !r._seqNo);
    if (needsUpdate) {
      const sorted = visible.slice().sort(sortByCreated);
      sorted.forEach((receipt, idx) => {
        receipt._seqNo = idx + 1;
      });
      _seqNoCache.receipts = sorted.length;
    }
  }
  
  // Assign numbers to Customers
  if (selected.has('customers') && Array.isArray(state.customers)) {
    const visible = getVisibleRecords(state.customers);
    const needsUpdate = force || visible.some(c => !c._seqNo);
    if (needsUpdate) {
      const sorted = visible.slice().sort(sortByCreated);
      sorted.forEach((customer, idx) => {
        customer._seqNo = idx + 1;
      });
      _seqNoCache.customers = sorted.length;
    }
  }
  
  // Assign numbers to Pages
  if (selected.has('pages') && Array.isArray(state.pages)) {
    const visible = getVisibleRecords(state.pages);
    const needsUpdate = force || visible.some(p => !p._seqNo);
    if (needsUpdate) {
      const sorted = visible.slice().sort(sortByCreated);
      sorted.forEach((page, idx) => {
        page._seqNo = idx + 1;
      });
      _seqNoCache.pages = sorted.length;
    }
  }
  
  _seqNoCache.lastUpdate = now;
}

async function ensureUsersHavePasswordHashes(users = state.users, { persist = true } = {}) {
  if (!Array.isArray(users)) return;

  let changed = false;
  for (const user of users) {
    if (!user || user._deleted) continue;

    // If user has a plaintext password (legacy), migrate immediately
    if (!user.passwordHash && user.password) {
      const hashed = await Security.hashPassword(user.password, null, { algo: 'pbkdf2-sha256' });
      user.passwordHash = hashed.hash;
      user.salt = hashed.salt;
      user.passwordAlgo = hashed.algo;
      user.passwordIterations = hashed.iterations;
      delete user.password;
      changed = true;
      continue;
    }

    // Normalize algorithm metadata for existing hashes
    if (user.passwordHash && user.salt && !user.passwordAlgo) {
      user.passwordAlgo = 'sha256'; // legacy default
      changed = true;
    }
    if (user.passwordAlgo === 'pbkdf2-sha256' && !user.passwordIterations) {
      user.passwordIterations = 310000;
      changed = true;
    }
  }

  if (changed && persist) {
    markCollectionDirty('users');
    saveState();
    await flushDirtyCollections();
  }
}

// ==========================================
// LIFECYCLE FLUSH (phone browsers)
// ==========================================
// Phone browsers freeze timers when hidden and iOS jettisons background tabs, losing the
// debounced IndexedDB/saveState flush (the ONLY durable copy in local mode).
// visibilitychange:hidden + pagehide; double-firing is harmless (re-entrancy guard).
function flushPersistenceNow() {
  try {
    if (_saveStateTimer) { clearTimeout(_saveStateTimer); _saveStateTimer = null; }
    saveState();
  } catch (_) {}
  try {
    if (idbSync.timer) { clearTimeout(idbSync.timer); idbSync.timer = null; }
    flushDirtyCollections().catch(() => {});
  } catch (_) {}
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') flushPersistenceNow();
});
window.addEventListener('pagehide', flushPersistenceNow, { passive: true });
