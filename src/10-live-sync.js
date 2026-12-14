// ==========================================
// LIVE SERVER SYNC (Always‑Online Multi‑User Mode)
// ==========================================

const _serverLiveSync = {
  timer: null,
  inFlight: false,
  cursor: 0,
  lastUsersSyncAt: 0,
  startedForUserId: null,
  // Signature of the last delivery-role payload, so identical polls don't
  // force a full re-render every 3s (which snapped dropdowns shut on phones).
  // Every other install of these lists clears it, or the poll keeps that install for good.
  lastDeliverySig: null,
  deliveryMarks: null,  // { sig, at }: the driver's watermarks (and epochs) at the last complete replace
  // Highest _lastModified seen in a real server response; seeds the delta cursor.
  // A client stamp from a fast clock would skip others' updates (15s look-back).
  serverWatermark: 0,
  fullLoadCursorReady: false,
  // True from the boot's first render until its first data load settles (17-init): the rows may
  // still be an old device cache (adsStudioStartupLoading).
  startupLoadPending: false,
  dataCompatibilityVersion: null,
  lastCompatibilityCheckAt: 0,
  collectionCursors: Object.create(null),
  serviceEntitlements: null,
  // Kept apart: sessionEpoch (in getServerSessionIdentity) changes only with the
  // session and rejects late loads; pollerEpoch changes on each stop/restart and
  // drops a late tick without voiding an unrelated full load.
  sessionEpoch: 0,
  pollerEpoch: 0,
  // Failure backoff (6s..60s at a 3s base) spares a phone's battery and radio;
  // visibilitychange/online reset it for an immediate retry.
  failStreak: 0,
  nextAllowedAt: 0,
  // WHY the current run's delta fetch failed ({ collection, status, message, at }), for the red badge.
  // It belongs to one run only: each run, a manual sync and a new session start it at null, or a later
  // failure of another kind (users refresh, offline manual retry) read an old "(503)" from hours before.
  lastFailure: null,
  // Collections purged after a 403: a revoked one answers 403 until permissions
  // refresh, and must not re-purge, re-write IndexedDB and re-render every tick.
  purgedForbidden: new Set()
};

function advanceServerSessionEpoch() {
  _serverLiveSync.sessionEpoch = (_serverLiveSync.sessionEpoch || 0) + 1;
  _serverLiveSync.serverWatermark = 0;
  _serverLiveSync.cursor = 0;
  _serverLiveSync.fullLoadCursorReady = false;
  _serverLiveSync.startupLoadPending = false;
  _serverLiveSync.dataCompatibilityVersion = null;
  _serverLiveSync.lastCompatibilityCheckAt = 0;
  _serverLiveSync.collectionCursors = Object.create(null);
  _serverLiveSync.serviceEntitlements = null;
  if (typeof clearTransientEntityMediaCache === 'function') clearTransientEntityMediaCache('adCampaignRequests');
  _serverLiveSync.lastDeliverySig = null;
  _serverLiveSync.lastFailure = null;
  if (_serverLiveSync.purgedForbidden instanceof Set) _serverLiveSync.purgedForbidden.clear();
  else _serverLiveSync.purgedForbidden = new Set();
}

const SERVER_SERVICE_ENTITLEMENT_COLLECTIONS = Object.freeze({
  ad_maker: Object.freeze(['adCampaignRequests']),
  clothes_system: Object.freeze(['clothesProducts', 'clothesShipments', 'clothesOrders', 'clothesSettings'])
});
const SERVER_MEDIA_BEARING_COLLECTIONS = new Set(['ads', 'receipts', 'adCampaignRequests', 'clothesProducts']);

function getServerServiceEntitlementSnapshot(user = state.currentUser, subscriptions = state.serviceSubscriptions, nowMs = Date.now()) {
  const uid = String(user?.id || '');
  const rows = Array.isArray(subscriptions) ? subscriptions : [];
  const snapshot = Object.create(null);
  for (const serviceId of Object.keys(SERVER_SERVICE_ENTITLEMENT_COLLECTIONS)) {
    snapshot[serviceId] = !!uid && rows.some(row => row && !row._deleted &&
      String(row.userId || '') === uid && String(row.serviceId || '') === serviceId &&
      String(row.status || '') === 'active' &&
      (!row.expiresAt || new Date(row.expiresAt).getTime() > nowMs));
  }
  return snapshot;
}

function getRevokedServerServiceEntitlements(before, after) {
  return Object.keys(SERVER_SERVICE_ENTITLEMENT_COLLECTIONS)
    .filter(serviceId => before?.[serviceId] === true && after?.[serviceId] !== true);
}

function getServerCollectionCursor(collection) {
  const cursors = _serverLiveSync.collectionCursors;
  if (!cursors || typeof cursors !== 'object') return 0;
  const value = Number(cursors[String(collection || '')]);
  return Number.isFinite(value) && value > 0 ? value : 0;
}

function _maxLastModifiedFromArray(arr) {
  if (!Array.isArray(arr)) return 0;
  let max = 0;
  for (const r of arr) {
    const v = Number(r?._lastModified);
    if (Number.isFinite(v) && v > max) max = v;
  }
  return max;
}

function computeServerCursorFromState() {
  return Math.max(
    _maxLastModifiedFromArray(state.ads),
    _maxLastModifiedFromArray(state.receipts),
    _maxLastModifiedFromArray(state.customers),
    _maxLastModifiedFromArray(state.pages),
    _maxLastModifiedFromArray(state.exchangeRateHistory),
    _maxLastModifiedFromArray(state.clothesProducts),
    _maxLastModifiedFromArray(state.clothesShipments),
    _maxLastModifiedFromArray(state.clothesOrders),
    _maxLastModifiedFromArray(state.clothesSettings),
    _maxLastModifiedFromArray(state.adCampaignRequests),
    _maxLastModifiedFromArray(state.walletTransactions),
    _maxLastModifiedFromArray(state.serviceSubscriptions),
    _maxLastModifiedFromArray(state.appSettings),
    _maxLastModifiedFromArray(state.dollarPurchases)
  );
}

function getServerCollectionVisibilityScope(user, collection) {
  if (!user?.id) return 'none';
  const name = String(collection || '');
  const role = String(user.role || '').toLowerCase();
  if (name === 'exchangeRateHistory') return 'all';
  // Admin-only configuration records: never fetched (or retained) for
  // non-admin sessions.
  if (name === 'appSettings' || name === 'dollarPurchases') return role === 'admin' ? 'all' : 'none';
  if (name === 'walletTransactions' || name === 'serviceSubscriptions') {
    return role === 'admin' ? 'all' : 'own';
  }
  if (role === 'admin') return 'all';
  if (role === 'delivery' && ['ads', 'receipts', 'customers'].includes(name)) return 'assigned';
  const modulePermissions = user.permissions?.[name];
  if (!Array.isArray(modulePermissions)) return 'none';
  // Review access is narrower than view-all (the server omits unfinished drafts); a distinct
  // scope also purges caches/IndexedDB when an employee moves from view to review.
  if (name === 'adCampaignRequests' && modulePermissions.some(action => String(action).toLowerCase() === 'review')) return 'review';
  if (modulePermissions.some(action => String(action).toLowerCase() === 'view')) return 'all';
  if (modulePermissions.some(action => String(action).toLowerCase() === 'viewown')) return 'own';
  return 'none';
}

function getServerVisibilityScopeChanges(beforeUser, afterUser) {
  return SERVER_SYNC_COLLECTIONS.filter(collection =>
    getServerCollectionVisibilityScope(beforeUser, collection) !==
    getServerCollectionVisibilityScope(afterUser, collection)
  );
}

function getAuthorizedServerSyncCollections(user = state.currentUser) {
  return SERVER_SYNC_COLLECTIONS.filter(collection => {
    if (getServerCollectionVisibilityScope(user, collection) === 'none') return false;
    if (collection.startsWith('clothes') && !isAdminRole(user?.role)) {
      return hasSubscription('clothes_system');
    }
    // adCampaignRequests keep syncing after a subscription lapses (reads are not gated): they can
    // hold the customer's captured budget, and purging them would hide the Stop-and-refund path.
    return true;
  });
}

// Remove data the current scope may no longer expose from memory, IndexedDB and the 5 s request
// cache (either of the last two would bring the old broader result back).
async function clearServerCollectionsForVisibility(collections) {
  const identity = getServerSessionIdentity();
  const names = Array.from(new Set((collections || []).map(String)))
    .filter(name => SERVER_SYNC_COLLECTIONS.includes(name));
  if (names.length === 0) return false;
  // Body-mounted viewers outlive the view HTML. Close them synchronously before
  // any media-bearing collection is purged or an old photo can remain visible.
  if (names.some(name => SERVER_MEDIA_BEARING_COLLECTIONS.has(name)) && typeof closeReceiptPhotoViewer === 'function') {
    closeReceiptPhotoViewer(false);
  }
  if (typeof clearTransientEntityMediaCache === 'function') clearTransientEntityMediaCache(names);
  for (const name of names) {
    if (serverSessionIdentityChanged(identity)) return false;
    state[name] = [];
    if (_collectionCache[name]) {
      _collectionCache[name] = { data: null, timestamp: 0, identity: '' };
    }
    if (_serverLiveSync.collectionCursors && typeof _serverLiveSync.collectionCursors === 'object') {
      _serverLiveSync.collectionCursors[name] = 0;
    }
    if (typeof clearCollectionCorruption === 'function') clearCollectionCorruption(name);
  }
  // Purge every in-memory collection before the first storage await. A slow
  // IndexedDB write for ads must not leave revoked receipt photos/data visible.
  if (db) {
    for (const name of names) {
      const cleared = await saveCollectionToIndexedDB(name, []);
      if (serverSessionIdentityChanged(identity)) return false;
      if (cleared === false) markCollectionDirty(name);
      else if (typeof idbSync === 'object' && idbSync?.dirty) idbSync.dirty.delete(name);
    }
  }
  if (serverSessionIdentityChanged(identity)) return false;
  _serverLiveSync.cursor = Math.max(0, ...Object.values(_serverLiveSync.collectionCursors || {}).map(Number).filter(Number.isFinite));
  _serverLiveSync.serverWatermark = _serverLiveSync.cursor;
  saveState();
  return true;
}

async function apiLoadCollectionSince(collection, sinceMs) {
  const identity = getServerSessionIdentity();
  const pollerEpoch = _serverLiveSync.pollerEpoch;
  const assertCurrent = () => {
    if (serverSessionIdentityChanged(identity) || pollerEpoch !== _serverLiveSync.pollerEpoch) throw makeSessionChangedError();
  };
  const all = [];
  const indexById = new Map();
  let afterLastModified = null;
  let afterId = '';
  const limit = Math.min(1000, SERVER_API.pageSize || 1000);
  const since = Number.isFinite(Number(sinceMs)) ? Number(sinceMs) : 0;
  while (true) {
    let path = `/api/collections/${encodeURIComponent(collection)}?updated_since=${encodeURIComponent(String(since))}&limit=${limit}&include_deleted=true`;
    if (LIGHTWEIGHT_MEDIA_COLLECTIONS.has(String(collection || ''))) path += '&include_media=false';
    if (afterLastModified !== null && afterId) {
      path += `&after_last_modified=${encodeURIComponent(String(afterLastModified))}&after_id=${encodeURIComponent(afterId)}`;
    }
    // Use retry logic for resilience against transient server errors/timeouts
    const items = await withRetry(
      () => {
        // Check every retry/page, not only the final merged response: a
        // stopped poll must not start more requests under a replacement login.
        assertCurrent();
        return apiJson(path, { method: 'GET' }, { timeoutMs: TIME_CONSTANTS.API_TIMEOUT_LONG_MS });
      },
      2, // 2 retries for delta sync (less aggressive than full load)
      500 // 500ms base delay
    );
    assertCurrent();
    if (!Array.isArray(items) || items.length === 0) break;
    let lastEntity = null;
    for (const rawEntity of items) {
      const entity = validateServerEntityResponse(collection, rawEntity, `delta[${all.length}]`);
      if (String(collection || '') === 'adCampaignRequests') entity.data = makeLightweightMediaRecord(collection, entity.data);
      lastEntity = entity;
      mergeServerEntityDataById(all, indexById, entity);
    }
    if (items.length < limit) break;
    const nextLastModified = Number(lastEntity?.lastModified);
    const nextId = String(lastEntity?.id || '');
    if (!Number.isSafeInteger(nextLastModified) || nextLastModified < 0 || !Security.isValidRecordId(nextId)) {
      const cursorError = new Error(`Invalid ${collection} delta cursor`);
      cursorError.code = 'INCOMPLETE_COLLECTION_LOAD';
      throw cursorError;
    }
    if (nextLastModified === afterLastModified && nextId === afterId) {
      const cursorError = new Error(`Repeated ${collection} delta cursor`);
      cursorError.code = 'INCOMPLETE_COLLECTION_LOAD';
      throw cursorError;
    }
    afterLastModified = nextLastModified;
    afterId = nextId;
  }
  return all;
}

// Cheap change fingerprint of a fetched collection: ids and _lastModified only, never the base64
// photos (far cheaper than JSON.stringify of the payload).
function _cheapSyncSig(arr) {
  if (!Array.isArray(arr)) return 'n';
  let h = 0;
  let maxLM = 0;
  for (const r of arr) {
    const id = String((r && r.id) || '');
    const lm = Number((r && r._lastModified) || 0) | 0;
    if (lm > maxLM) maxLM = lm;
    for (let i = 0; i < id.length; i++) h = ((h << 5) - h + id.charCodeAt(i)) | 0;
    h = ((h << 5) - h + lm) | 0;
  }
  return arr.length + ':' + maxLM + ':' + (h >>> 0);
}

function _deltaRecordVersion(record) {
  if (!record || record._lastModified == null || record._lastModified === '') return null;
  const version = Number(record._lastModified);
  return Number.isFinite(version) ? version : null;
}

// Delta windows overlap, so most polled rows replay memory: replace a row only for a newer revision
// (or the delete tie below); keeping its identity avoids a whole-view render every 3 s.
function _shouldApplyDeltaRecord(incoming, current, refreshEqualVersion = false) {
  const incomingVersion = _deltaRecordVersion(incoming);
  const currentVersion = _deltaRecordVersion(current);

  if (incomingVersion !== null && currentVersion !== null) {
    if (incomingVersion > currentVersion) return true;
    if (incomingVersion < currentVersion) return false;

    // A delete can land in the same millisecond as the write it deletes: the delete wins that tie (or
    // the row survives here forever); a replayed tombstone stays a no-op and is never resurrected.
    if (incoming._deleted === true && current?._deleted !== true) return true;
    if (current?._deleted === true && incoming._deleted !== true) return false;
    // A deployment may change the read projection at the same revision: only its one-time
    // compatibility refresh accepts that; ordinary polls stay no-ops.
    return refreshEqualVersion && JSON.stringify(incoming) !== JSON.stringify(current);
  }
  if (incomingVersion !== null) return true;
  if (currentVersion !== null) return false;

  // Legacy/offline records may lack revision stamps: an identical replay is no change.
  try {
    return JSON.stringify(incoming) !== JSON.stringify(current);
  } catch (_) {
    return true;
  }
}

function applyServerDelta(collectionName, records, { refreshEqualVersion = false } = {}) {
  if (!Array.isArray(records) || records.length === 0) return false;
  if (!Array.isArray(state[collectionName])) state[collectionName] = [];
  const arr = state[collectionName];

  // PERFORMANCE: one id->index map, O(delta + collection); a findIndex per row
  // froze the UI on a large catch-up delta.
  const byId = new Map();
  for (let i = 0; i < arr.length; i++) {
    const x = arr[i];
    if (x && x.id != null) byId.set(x.id, i);
  }

  const newOnes = [];         // staged new records (in delta order)
  const newById = new Map();  // id -> index in newOnes (dedup within this delta)
  let changed = false;

  for (const rec of records) {
    if (!rec || !rec.id) continue;
    const existingIndex = byId.get(rec.id);
    const existing = existingIndex !== undefined ? arr[existingIndex] : null;
    if (existing && !_shouldApplyDeltaRecord(rec, existing, refreshEqualVersion)) continue;  // version-only check, before the sanitiser
    const prepared = mergeMatchingVersionInlineMedia(collectionName, rec, existing);
    const clean = Security.sanitizeRecord(collectionName, prepared);
    const idx = byId.get(clean.id);
    if (idx !== undefined) {
      if (!_shouldApplyDeltaRecord(clean, arr[idx], refreshEqualVersion)) continue;
      normalizeLegacyCollectionRecords(collectionName, [clean]);
      arr[idx] = clean;                       // update existing in place
      changed = true;
    } else if (newById.has(clean.id)) {
      const stagedIndex = newById.get(clean.id);
      if (!_shouldApplyDeltaRecord(clean, newOnes[stagedIndex], refreshEqualVersion)) continue;
      normalizeLegacyCollectionRecords(collectionName, [clean]);
      newOnes[stagedIndex] = clean;           // duplicate id -> keep newest revision
      changed = true;
    } else {
      normalizeLegacyCollectionRecords(collectionName, [clean]);
      newById.set(clean.id, newOnes.length);
      newOnes.push(clean);
      changed = true;
    }
  }

  // Prepend new records once. Reverse to preserve the previous behavior where
  // per-record unshift left the last delta record at the very front.
  if (newOnes.length) {
    newOnes.reverse();
    for (let i = 0; i < newOnes.length; i += 5000) arr.splice(i, 0, ...newOnes.slice(i, i + 5000)); // spread limit
  }
  return changed;
}

function serverCompatibilityRefreshDeferred() {
  return !!state.activeModal || _savingReceiptInFlight || Array.from(_pendingAdMutationAttempts.values()).some(attempt => attempt?.promise)
    || _serverUserUpdate.pending.size > 0
    || !!document.querySelector('[role="dialog"], #delivery-complete-modal');
}

// Read-only catch-up; acknowledge successful loads in this session only.
// Persisting a marker could certify a cache whose IndexedDB write failed.
async function refreshServerDataCompatibility() {
  if (!isServerModeEnabled() || !state.currentUser || serverCompatibilityRefreshDeferred()) return null;
  const now = Date.now();
  if (_serverLiveSync.lastCompatibilityCheckAt && now - _serverLiveSync.lastCompatibilityCheckAt < 60000) return null;
  _serverLiveSync.lastCompatibilityCheckAt = now;
  const identity = getServerSessionIdentity();
  const pollerEpoch = _serverLiveSync.pollerEpoch;
  const aborted = () => serverSessionIdentityChanged(identity) || pollerEpoch !== _serverLiveSync.pollerEpoch;
  let watermarks;
  try { watermarks = await apiGetSyncWatermarks(); }
  catch (_) { return null; } // Older servers may not support version metadata.
  if (aborted()) return { aborted: true };
  const version = watermarks.dataCompatibilityVersion;
  if (!Number.isSafeInteger(version) || version === _serverLiveSync.dataCompatibilityVersion) return null;
  const collections = getAuthorizedServerSyncCollections();
  const accessSnapshot = () => JSON.stringify(getAuthorizedServerSyncCollections().map(name => [name, getServerCollectionVisibilityScope(state.currentUser, name)]));
  const scope = accessSnapshot();
  const deferred = () => serverCompatibilityRefreshDeferred() || scope !== accessSnapshot();
  if (deferred()) {
    _serverLiveSync.lastCompatibilityCheckAt = 0;
    return null;
  }
  let fetched;
  try {
    fetched = await _runWithConcurrency(collections, SERVER_API.liveSyncConcurrency || 4, async collection => ({
      collection, records: await apiLoadCollectionSince(collection, 0)
    }), aborted);
  } catch (_) {
    if (aborted()) return { aborted: true };
    // Keep the previous version and every current row. Retry on the next
    // bounded version check, rather than hammering a failing collection.
    state.serverLastSyncErrorAt = new Date().toISOString();
    return { ok: false };
  }
  if (aborted()) return { aborted: true };
  if (deferred()) {
    _serverLiveSync.lastCompatibilityCheckAt = 0;
    return null;
  }
  let changed = false;
  const changedCollections = [];
  for (const { collection, records } of fetched) {
    // Merge instead of replacing: preserve absent unsynced local records and
    // any newer revision received during this slower full-history request.
    const collectionChanged = applyServerDelta(collection, records, { refreshEqualVersion: true });
    changed = collectionChanged || changed;
    if (collectionChanged) {
      changedCollections.push(collection);
      markCollectionDirty(collection);
    }
    if (_collectionCache[collection]) _collectionCache[collection] = { data: null, timestamp: 0, identity: '' };
    _serverLiveSync.collectionCursors[collection] = Number(watermarks[collection]) || 0;
  }
  _serverLiveSync.dataCompatibilityVersion = version;
  if (changed) {
    if (changedCollections.includes('exchangeRateHistory')) deriveDefaultExchangeRateFromHistory();
    assignSequentialNumbers(true, changedCollections);
    _closeCustomerPagesDialogForStateChange();
    saveState();
    RenderQueue.schedule('liveSync(data-compatibility)');
  }
  return { ok: true, refreshed: true };
}

// Body-mounted, so a render cannot refresh them: close customer page spending and the delivery
// WhatsApp preview on any authoritative change, never restoring focus (that button may be gone).
function _closeCustomerPagesDialogForStateChange() {
  let closed = false;
  const shareDialog = document.getElementById('delivery-whatsapp-share-dialog');
  if (shareDialog) {
    try {
      if (typeof closeDeliveryWhatsAppPrompt === 'function') closeDeliveryWhatsAppPrompt(false);
      else shareDialog.remove();
    } catch (_) { shareDialog.remove(); }
    closed = true;
  }
  const dialog = document.getElementById('customer-pages-dialog');
  if (!dialog) return closed;
  try {
    if (typeof closeCustomerPagesDialog === 'function') {
      closeCustomerPagesDialog(false);
      return true;
    }
  } catch (_) {}
  dialog.remove();
  return true;
}

// Lost access (D6): a role change, any removed action or subscription, or any
// scope change. Set-based, so key order is never a change. A pure grant keeps
// the open form, its photos and the delivery drafts.
function _accessNarrowed(before, after) {
  if (String(before?.role || '').toLowerCase() !== String(after?.role || '').toLowerCase()) return true;
  const lower = list => (Array.isArray(list) ? list : []).map(item => String(item).toLowerCase());
  for (const module of Object.keys(before?.permissions || {})) {
    const kept = new Set(lower(after?.permissions?.[module]));
    if (lower(before.permissions[module]).some(action => !kept.has(action))) return true;
  }
  const subs = new Set(lower(after?.subscriptions));
  if (lower(before?.subscriptions).some(sub => !subs.has(sub))) return true;
  return getServerVisibilityScopeChanges(before, after).length > 0;
}

// A scope-narrowing response has no tombstones for newly hidden rows, so every
// role change purges before a scoped reload (Delivery -> Employee too).
async function reloadServerDataForAccessChange(accessBefore, isAborted) {
  const scopeChanges = getServerVisibilityScopeChanges(accessBefore, state.currentUser);
  if (_serverLiveSync.purgedForbidden instanceof Set) _serverLiveSync.purgedForbidden.clear();
  _serverLiveSync.lastDeliverySig = _serverLiveSync.deliveryMarks = null;
  if (_accessNarrowed(accessBefore, state.currentUser)) closeSensitiveAuthenticatedUi();
  _authMeRequestGeneration += 1;
  _sessionRequest = null;
  cancelPendingRequests();
  invalidateUsersListCache();
  state.users = [];
  upsertCurrentUserIntoUsers();
  await clearServerCollectionsForVisibility(scopeChanges);
  if (isAborted()) return { aborted: true };
  if (db) {
    const usersCleared = await saveCollectionToIndexedDB('users', state.users);
    if (isAborted()) return { aborted: true };
    if (usersCleared === false) markCollectionDirty('users');
    else if (typeof idbSync === 'object' && idbSync?.dirty) idbSync.dirty.delete('users');
  }
  const result = await serverLoadAllData();
  return isAborted() ? { aborted: true } : result;
}

async function serverLiveSyncOnce() {
  if (!isServerModeEnabled()) return { ok: false, skipped: true };
  if (!state.currentUser) return { ok: false, skipped: true };
  if (!SERVER_API.liveSyncEnabled) return { ok: false, skipped: true };
  if (document.visibilityState === 'hidden') return { ok: true, skipped: true };

  // After any await, bail if the session or poller changed: a late response must not refill the
  // state a logout just wiped.
  const _sessionEpoch = _serverLiveSync.sessionEpoch;
  const _pollerEpoch = _serverLiveSync.pollerEpoch;
  const _sessionIdentity = getServerSessionIdentity();
  const _syncAborted = () => (
    !state.currentUser ||
    serverSessionIdentityChanged(_sessionIdentity) ||
    _serverLiveSync.sessionEpoch !== _sessionEpoch ||
    _serverLiveSync.pollerEpoch !== _pollerEpoch
  );
  // A fresh run owns the failure reason; cleared before the first await, so a stopped run never clears a newer one.
  _serverLiveSync.lastFailure = null;

  const compatibilityRefresh = await refreshServerDataCompatibility();
  if (_syncAborted() || compatibilityRefresh?.aborted) return { ok: false, skipped: true };
  if (compatibilityRefresh?.ok === false) return { ok: false };

  const roleLower = String(state.currentUser.role || '').toLowerCase();

  // The delivery branch below returns before the users/permissions refresh
  // (the only in-session /api/auth/me re-read): run the same throttled
  // refresh here so access changes reach delivery sessions too.
  if (roleLower === 'delivery') {
    const nowMs = Date.now();
    if ((nowMs - (_serverLiveSync.lastUsersSyncAt || 0)) > (SERVER_API.usersSyncIntervalMs || 60000)) {
      _serverLiveSync.lastUsersSyncAt = nowMs;
      let accessChanged = false;
      const accessBefore = Security.sanitizeObject(state.currentUser || {});
      try { accessChanged = await refreshCurrentUserPermissions(); }
      catch (e) { if (ALBAYAN_DEBUG_MODE) console.warn('[serverLiveSyncOnce] delivery access refresh failed:', e?.message || e); }
      if (_syncAborted()) return { ok: false, skipped: true };
      if (accessChanged) {
        const scopedReload = await reloadServerDataForAccessChange(accessBefore, _syncAborted);
        if (_syncAborted() || scopedReload?.aborted) return { ok: false, skipped: true };
        const reloadFailed = Array.isArray(scopedReload?.failed) && scopedReload.failed.length > 0;
        if (reloadFailed) state.serverLastSyncErrorAt = new Date().toISOString();
        else {
          state.serverLastSyncAt = new Date().toISOString();
          state.serverLastSyncErrorAt = null;
        }
        if (typeof forceFullRender === 'function') forceFullRender();
        return { ok: !reloadFailed };
      }
    }
  }

  // Delivery users: do a small "replace" sync of only assigned deliveries + linked customers.
  // This guarantees removals (unassigned items) disappear without needing manual refresh.
  if (roleLower === 'delivery') {
    // A full download every ~6 s wasted a phone's data: a tiny watermark read gates it. Replace when the
    // marks moved, none are recorded (first poll, Refresh, full load, new session/poller/access), the
    // read failed, or after 60 s (an unassignment or delete lowers no maximum).
    let marks = null;
    try { marks = await apiGetSyncWatermarks(); } catch (_) {}
    if (_syncAborted()) return { ok: false, skipped: true };
    const markSig = marks && `${_sessionEpoch}:${_pollerEpoch}|${marks.ads || 0}|${marks.receipts || 0}|${marks.customers || 0}`;
    const last = _serverLiveSync.deliveryMarks, nowMs = Date.now();
    if (markSig && last?.sig === markSig && nowMs >= last.at && nowMs - last.at < 60000) {
      state.serverLastSyncAt = new Date().toISOString();
      state.serverLastSyncErrorAt = null;
      return { ok: true };
    }
    const safeAll = async (collection) => {
      try {
        // Past the 5 s list cache: lists loaded before this read could miss what moved it.
        return await apiLoadCollectionAll(collection, { forceRefresh: !!markSig });
      } catch (e) {
        // Network errors during sync - don't break the app, just return null
        if (ALBAYAN_DEBUG_MODE) console.warn(`[safeAll] Failed to load ${collection}:`, e?.message || e);
        return null;
      }
    };

    const [ads, receipts, customers] = await Promise.all([
      safeAll('ads'),
      safeAll('receipts'),
      safeAll('customers')
    ]);

    // Bail if the user logged out while these were in flight (see _syncAborted).
    if (_syncAborted()) return { ok: false, skipped: true };
    const deliveryFetchFailed = !Array.isArray(ads) || !Array.isArray(receipts) || !Array.isArray(customers);

    // "Changed" = the payload differs from the last one (state is mutated in place), by a cheap count +
    // id/_lastModified hash (stringifying photo-bearing payloads every 3 s stalled the UI).
    let sig = null;
    try {
      sig = _cheapSyncSig(ads) + '|' + _cheapSyncSig(receipts) + '|' + _cheapSyncSig(customers);
    } catch (_) {}
    const changed = (sig === null) || sig !== _serverLiveSync.lastDeliverySig;
    if (changed) {
      for (const [collection, records] of [['ads', ads], ['receipts', receipts], ['customers', customers]]) {
        if (!Array.isArray(records)) continue;
        normalizeLegacyCollectionRecords(collection, records);
        state[collection] = records;
      }
      if (sig !== null) _serverLiveSync.lastDeliverySig = sig;
    }
    _serverLiveSync.deliveryMarks = markSig && !deliveryFetchFailed ? { sig: markSig, at: nowMs } : null;
    
    if (changed) assignSequentialNumbers(true, ['ads', 'receipts', 'customers']);

    const nextCursor = computeServerCursorFromState();
    _serverLiveSync.cursor = Math.max(_serverLiveSync.cursor || 0, nextCursor);
    if (deliveryFetchFailed) state.serverLastSyncErrorAt = new Date().toISOString();
    else {
      state.serverLastSyncAt = new Date().toISOString();
      state.serverLastSyncErrorAt = null;
    }
    // Re-render on any data change so admin edits show at once; the replacement includes ads and
    // customers, so close an open customer-page summary (it would keep the old snapshot).
    if (changed) {
      _closeCustomerPagesDialogForStateChange();
      RenderQueue.schedule('liveSync(delivery)');
    }
    return { ok: !deliveryFetchFailed };
  }

  // Each collection owns its cursor (a newer ad could pass an older receipt update); forbidden or
  // unsubscribed ones are skipped, and a newly granted one catches up from zero.
  const deltaCollections = getAuthorizedServerSyncCollections();
  const entitlementBefore = _serverLiveSync.serviceEntitlements || getServerServiceEntitlementSnapshot();
  if (!_serverLiveSync.collectionCursors || typeof _serverLiveSync.collectionCursors !== 'object') {
    _serverLiveSync.collectionCursors = Object.create(null);
  }
  let anyFetchFailed = false;
  const safeSince = async (collection) => {
    const since = getServerCollectionCursor(collection);
    try {
      const records = await apiLoadCollectionSince(collection, since);
      return { collection, since, records, ok: true, forbidden: false };
    } catch (e) {
      // A late failure belongs to the stopped poll, not the new session's cursors, permissions or health.
      if (_syncAborted()) return { collection, since, records: [], ok: false, forbidden: false };
      // Forbidden collections stay at cursor zero: a later grant then gets the full visible history.
      if (e?.status === 403) {
        _serverLiveSync.collectionCursors[collection] = 0;
        return { collection, since, records: [], ok: true, forbidden: true };
      }
      anyFetchFailed = true;
      // Remember WHY: the badge can say "(503)" and a failure is diagnosable without DevTools.
      _serverLiveSync.lastFailure = {
        collection,
        status: Number(e?.status) || 0,
        message: String(e?.message || '').slice(0, 160),
        at: Date.now()
      };
      return { collection, since, records: [], ok: false, forbidden: false };
    }
  };
  // Bounded fan-out: all 14 at once passed the server's connection cap (uvicorn --limit-concurrency)
  // from one tab, and the excess came back as 503s (the red sync badge).
  const deltaResults = await _runWithConcurrency(
    deltaCollections, SERVER_API.liveSyncConcurrency || 4, safeSince, _syncAborted
  );
  if (_syncAborted()) return { ok: false, skipped: true };
  const deltaByCollection = new Map(deltaResults.map(result => [result.collection, result]));
  const recordsFor = (name) => deltaByCollection.get(name)?.records || [];
  const adsDelta = recordsFor('ads');
  const receiptsDelta = recordsFor('receipts');
  const customersDelta = recordsFor('customers');
  const pagesDelta = recordsFor('pages');
  const exhDelta = recordsFor('exchangeRateHistory');
  const clothesProductsDelta = recordsFor('clothesProducts');
  const clothesShipmentsDelta = recordsFor('clothesShipments');
  const clothesOrdersDelta = recordsFor('clothesOrders');
  const clothesSettingsDelta = recordsFor('clothesSettings');
  const adCampaignRequestsDelta = recordsFor('adCampaignRequests');
  const walletTxDelta = recordsFor('walletTransactions');
  const subsDelta = recordsFor('serviceSubscriptions');
  const appSettingsDelta = recordsFor('appSettings');
  const dollarPurchasesDelta = recordsFor('dollarPurchases');

  // Logged out (or a new session) while these were in flight: applying them would refill the wiped state.
  if (_syncAborted()) return { ok: false, skipped: true };

  // A 403 is an authorization result, not merely an empty delta. Purge the old
  // broader collection from memory, request cache and this user's IndexedDB
  // namespace before anything can render it again.
  const forbiddenCollections = deltaResults.filter(result => result.forbidden).map(result => result.collection);
  if (!(_serverLiveSync.purgedForbidden instanceof Set)) _serverLiveSync.purgedForbidden = new Set();
  // Only act on collections NOT already purged (see purgedForbidden above).
  const newlyForbidden = forbiddenCollections.filter(name => !_serverLiveSync.purgedForbidden.has(name));
  // ROOT CAUSE: a first 403 refreshes permissions this very tick (below), which
  // drops the collection from the authorized list and ends the churn.
  if (newlyForbidden.length > 0) _serverLiveSync.lastUsersSyncAt = 0;
  const customerPageForbidden = newlyForbidden.some(name =>
    name === 'ads' || name === 'receipts' || name === 'customers' || name === 'pages' || name === 'exchangeRateHistory'
  );
  // A 403 means access is already revoked. Close the financial snapshot before
  // awaiting cache/IndexedDB cleanup so slow storage cannot prolong exposure.
  if (customerPageForbidden) _closeCustomerPagesDialogForStateChange();
  if (newlyForbidden.length > 0) {
    await clearServerCollectionsForVisibility(newlyForbidden);
    if (_syncAborted()) return { ok: false, skipped: true };
    for (const name of newlyForbidden) _serverLiveSync.purgedForbidden.add(name);
  }

  let changed = newlyForbidden.length > 0;
  let customerPagesDataChanged = customerPageForbidden;
  const adsChanged = applyServerDelta('ads', adsDelta);
  changed = adsChanged || changed;
  const receiptsChanged = applyServerDelta('receipts', receiptsDelta);
  changed = receiptsChanged || changed;
  const customersChanged = applyServerDelta('customers', customersDelta);
  changed = customersChanged || changed;
  const pagesChanged = applyServerDelta('pages', pagesDelta);
  changed = pagesChanged || changed;
  customerPagesDataChanged = adsChanged || receiptsChanged || customersChanged || pagesChanged || customerPagesDataChanged;
  const exchangeRatesChanged = applyServerDelta('exchangeRateHistory', exhDelta);
  // An open device follows a new rate at once: new receipts pre-fill state.defaultExchangeRate.
  if (exchangeRatesChanged && deriveDefaultExchangeRateFromHistory()) changed = true;
  changed = exchangeRatesChanged || changed;
  customerPagesDataChanged = exchangeRatesChanged || customerPagesDataChanged;
  changed = applyServerDelta('clothesProducts', clothesProductsDelta) || changed;
  changed = applyServerDelta('clothesShipments', clothesShipmentsDelta) || changed;
  changed = applyServerDelta('clothesOrders', clothesOrdersDelta) || changed;
  changed = applyServerDelta('clothesSettings', clothesSettingsDelta) || changed;
  changed = applyServerDelta('adCampaignRequests', adCampaignRequestsDelta) || changed;
  changed = applyServerDelta('walletTransactions', walletTxDelta) || changed;
  changed = applyServerDelta('serviceSubscriptions', subsDelta) || changed;
  changed = applyServerDelta('appSettings', appSettingsDelta) || changed;
  changed = applyServerDelta('dollarPurchases', dollarPurchasesDelta) || changed;

  const entitlementAfter = getServerServiceEntitlementSnapshot();
  const revokedServices = getRevokedServerServiceEntitlements(entitlementBefore, entitlementAfter);
  _serverLiveSync.serviceEntitlements = entitlementAfter;
  if (revokedServices.length > 0) {
    const revokedCollections = Array.from(new Set(revokedServices.flatMap(serviceId => SERVER_SERVICE_ENTITLEMENT_COLLECTIONS[serviceId] || [])));
    // Hide body-mounted photos and unfinished Ads Studio form state before the
    // first await. Slow IndexedDB cleanup must never extend revoked access.
    if (revokedServices.includes('ad_maker') && typeof resetAdsStudioSessionState === 'function') resetAdsStudioSessionState();
    await clearServerCollectionsForVisibility(revokedCollections);
    if (_syncAborted()) return { ok: false, skipped: true };
    cancelPendingRequests();
    const scopedReload = await serverLoadAllData();
    if (_syncAborted() || scopedReload?.aborted) return { ok: false, skipped: true };
    _serverLiveSync.serviceEntitlements = getServerServiceEntitlementSnapshot();
    const reloadFailed = Array.isArray(scopedReload?.failed) && scopedReload.failed.length > 0;
    if (reloadFailed) state.serverLastSyncErrorAt = new Date().toISOString();
    else {
      state.serverLastSyncAt = new Date().toISOString();
      state.serverLastSyncErrorAt = null;
    }
    RenderQueue.schedule('liveSync(subscription-revoked)');
    return { ok: !reloadFailed };
  }
  
  // Incoming rows were normalized before insertion; never render an old shape
  // and repair it later in a timer. Unchanged collections need no migration.
  if (changed) assignSequentialNumbers(true, [
    ['ads', adsChanged], ['receipts', receiptsChanged], ['customers', customersChanged], ['pages', pagesChanged]
  ].filter(([, didChange]) => didChange).map(([collection]) => collection));

  // Advance only completed collections: a failed one keeps its cursor and is retried without blocking others.
  for (const result of deltaResults) {
    if (!result.ok || result.forbidden) continue;
    // A clean (non-forbidden) result means access is back: leave the purged set, so a later
    // re-revoke purges and re-renders once more.
    if (_serverLiveSync.purgedForbidden instanceof Set) _serverLiveSync.purgedForbidden.delete(result.collection);
    const maxDelta = _maxLastModifiedFromArray(result.records);
    _serverLiveSync.collectionCursors[result.collection] = Math.max(result.since, maxDelta);
    if (maxDelta > (_serverLiveSync.serverWatermark || 0)) _serverLiveSync.serverWatermark = maxDelta;
  }
  // Compatibility/debug aggregate only; correctness never reads this value.
  _serverLiveSync.cursor = Math.max(0, ...Object.values(_serverLiveSync.collectionCursors).map(Number).filter(Number.isFinite));
  if (anyFetchFailed && typeof updateSyncIndicator === 'function') {
    try { updateSyncIndicator('error'); } catch (_) {}
  }
  // Refresh minimal users list occasionally (for assignment dropdowns)
  const now = Date.now();
  if ((now - (_serverLiveSync.lastUsersSyncAt || 0)) > (SERVER_API.usersSyncIntervalMs || 60000)) {
    _serverLiveSync.lastUsersSyncAt = now;
    officeAlertsPulse();  // not awaited: the open-alerts count must not hold the sync back
    try {
      const usersBefore = JSON.stringify(state.users || []);
      const usersList = await apiListUsersForUi();
      if (_syncAborted()) return { ok: false, skipped: true };
      if (Array.isArray(usersList)) {
        const byId = new Map();
        for (const u of usersList) {
          if (u && u.id) byId.set(u.id, u);
        }
        if (state.currentUser?.id) byId.set(state.currentUser.id, { ...byId.get(state.currentUser.id), ...state.currentUser });
        // A user with a debounce-pending PATCH (Permissions Manager mid-edit) keeps the LOCAL row:
        // the fetched list may predate it and would revert the edits.
        try {
          if (typeof _serverUserUpdate === 'object' && _serverUserUpdate?.pending?.size) {
            for (const uid of _serverUserUpdate.pending.keys()) {
              const local = (state.users || []).find(u => u && String(u.id) === String(uid));
              if (local) byId.set(local.id, local);
            }
          }
        } catch (_) {}
        state.users = Array.from(byId.values());
      }
      // Refresh the current user's permissions too (no re-login for new ones); either change
      // re-renders, or a locked sidebar stays locked after the data recovers.
      const accessBefore = Security.sanitizeObject(state.currentUser || {});
      const permsChanged = await refreshCurrentUserPermissions();
      if (_syncAborted()) return { ok: false, skipped: true };
      if (permsChanged) {
        customerPagesDataChanged = true;
        const scopedReload = await reloadServerDataForAccessChange(accessBefore, _syncAborted);
        if (_syncAborted() || scopedReload?.aborted) return { ok: false, skipped: true };
        if (Array.isArray(scopedReload?.failed) && scopedReload.failed.length > 0) anyFetchFailed = true;
        changed = true;
      }
      if (permsChanged || usersBefore !== JSON.stringify(state.users || [])) {
        changed = true;
      }
    } catch (e) {
      // User list sync failure - non-critical, just log in debug mode
      anyFetchFailed = true;
      state.serverLastSyncErrorAt = new Date().toISOString();
      if (ALBAYAN_DEBUG_MODE) console.warn('[serverLiveSyncOnce] Users sync failed:', e?.message || e);
    }
  }

  if (anyFetchFailed) state.serverLastSyncErrorAt = new Date().toISOString();
  else {
    state.serverLastSyncAt = new Date().toISOString();
    state.serverLastSyncErrorAt = null;
  }
  if (customerPagesDataChanged) _closeCustomerPagesDialogForStateChange();
  if (changed) {
    RenderQueue.schedule('liveSync(delta)');
    if (typeof queueNativeReminderSync === 'function') queueNativeReminderSync();
  }
  return { ok: !anyFetchFailed };
}

// Run fn over items with at most `limit` in flight; results keep item order.
async function _runWithConcurrency(items, limit, fn, isAborted = () => false) {
  const list = Array.from(items || []);
  const results = new Array(list.length);
  let next = 0;
  const worker = async () => {
    while (next < list.length && !isAborted()) {
      const index = next++;
      results[index] = await fn(list[index]);
    }
  };
  const workers = Array.from({ length: Math.max(1, Math.min(limit, list.length)) }, worker);
  await Promise.all(workers);
  return results;
}

async function serverLiveSyncTick() {
  if (_serverLiveSync.inFlight) return;
  _serverLiveSync.inFlight = true;
  const identity = getServerSessionIdentity();
  const pollerEpoch = _serverLiveSync.pollerEpoch;
  const isCurrent = () => !serverSessionIdentityChanged(identity) && pollerEpoch === _serverLiveSync.pollerEpoch;
  // Expose the running tick so callers that stop the poller (tests, logout
  // paths) can await the work already in flight instead of racing it.
  let finishTick = null;
  const tickPromise = new Promise(resolve => { finishTick = resolve; });
  _serverLiveSync.tickPromise = tickPromise;
  updateSyncIndicator('syncing');
  let ok = false;
  try {
    const result = await serverLiveSyncOnce();
    if (!isCurrent()) return;
    ok = result?.ok !== false;
    updateSyncIndicator(ok ? 'synced' : 'error');
  } catch (e) {
    if (!isCurrent()) return;
    console.warn('[serverLiveSyncTick] Sync failed:', e?.message || e);
    updateSyncIndicator('error');
  } finally {
    // stop/start can launch a replacement before this request settles. Only
    // that replacement owns its running flag and completion promise.
    if (_serverLiveSync.tickPromise === tickPromise) {
      _serverLiveSync.inFlight = false;
      _serverLiveSync.tickPromise = null;
    }
    if (finishTick) finishTick();
  }
  if (!isCurrent()) return;
  // Exponential failure backoff (capped at 60s); any success resets it.
  if (ok) {
    _serverLiveSync.failStreak = 0;
    _serverLiveSync.nextAllowedAt = 0;
    // A successful poll proves the server is reachable: clear a notice left by a timed-out probe.
    try { if (typeof updateMobileServerReachability === 'function') updateMobileServerReachability(true); } catch (_) {}
  } else {
    _serverLiveSync.failStreak = Math.min((_serverLiveSync.failStreak || 0) + 1, 5);
    _serverLiveSync.nextAllowedAt = Date.now() +
      Math.min(60000, (SERVER_API.liveSyncIntervalMs || 3000) * Math.pow(2, _serverLiveSync.failStreak));
  }
}

// Visual sync indicator. Keep one cancellable hide timer: an older "Synced"
// timer must never hide a newer "Syncing" or error state.
let _syncIndicatorHideTimer = null;
let _syncIndicatorShowTimer = null;
// Is a badge actually on screen? A healthy tick must leave nothing behind,
// and "Synced" may only appear to close out a badge the user already saw.
let _syncIndicatorVisible = false;
// Routine 3s ticks stay silent (a pill on every tick read as "sync failed"): a
// badge shows only for a slow sync, a failure, or a user's sync (immediate).
const SYNC_BADGE_SLOW_MS = 1200;

function updateSyncIndicator(status, { immediate = false } = {}) {
  if (_syncIndicatorShowTimer) {
    clearTimeout(_syncIndicatorShowTimer);
    _syncIndicatorShowTimer = null;
  }
  if (status === 'syncing' && !immediate) {
    // Only a sync slow enough to be worth noticing earns a badge.
    _syncIndicatorShowTimer = setTimeout(() => {
      _syncIndicatorShowTimer = null;
      _paintSyncIndicator('syncing');
    }, SYNC_BADGE_SLOW_MS);
    return;
  }
  // A background success with nothing on screen stays invisible; with a
  // badge up (slow sync, or a previous failure) it closes the loop.
  if (status === 'synced' && !immediate && !_syncIndicatorVisible) return;
  _paintSyncIndicator(status);
}

function _paintSyncIndicator(status) {
  let indicator = document.getElementById('sync-status-indicator');
  if (!indicator) {
    // Create indicator if it doesn't exist
    indicator = document.createElement('div');
    indicator.id = 'sync-status-indicator';
    indicator.className = 'sync-status-indicator fixed bottom-4 right-4 z-40 px-3 py-1.5 rounded-full text-xs font-medium shadow-lg transition-all duration-300';
    indicator.setAttribute('role', 'status');
    indicator.setAttribute('aria-live', 'polite');
    indicator.setAttribute('aria-atomic', 'true');
    document.body.appendChild(indicator);
  }

  if (_syncIndicatorHideTimer) {
    clearTimeout(_syncIndicatorHideTimer);
    _syncIndicatorHideTimer = null;
  }
  indicator.dataset.status = String(status || '');
  indicator.onclick = null;
  // A faded "Synced" pill is click-through (below); every new state takes taps again (tap-to-retry).
  indicator.style.pointerEvents = '';
  _syncIndicatorVisible = true;

  switch (status) {
    case 'syncing':
      indicator.className = 'sync-status-indicator fixed bottom-4 right-4 z-40 px-3 py-1.5 rounded-full text-xs font-medium shadow-lg transition-all duration-300 bg-blue-100 text-blue-700 dark:bg-blue-900/50 dark:text-blue-300';
      indicator.innerHTML = '<span class="inline-block w-2 h-2 bg-blue-500 rounded-full animate-pulse me-2"></span>' + (state.language === 'ar' ? 'جارٍ المزامنة...' : 'Syncing...');
      indicator.style.opacity = '1';
      break;
    case 'synced':
      indicator.className = 'sync-status-indicator fixed bottom-4 right-4 z-40 px-3 py-1.5 rounded-full text-xs font-medium shadow-lg transition-all duration-300 bg-emerald-100 text-emerald-700 dark:bg-emerald-900/50 dark:text-emerald-300';
      indicator.innerHTML = '<span class="inline-block w-2 h-2 bg-emerald-500 rounded-full me-2"></span>' + (state.language === 'ar' ? 'تمت المزامنة' : 'Synced');
      indicator.style.opacity = '1';
      // Fade out after 2 seconds
      _syncIndicatorHideTimer = setTimeout(() => {
        _syncIndicatorHideTimer = null;
        if (indicator?.dataset.status === 'synced') {
          indicator.style.opacity = '0';
          // An invisible box still hit-tests: fixed at z-40 it swallowed taps on the row or the Studio tab
          // under it until the next badge. Kept in the DOM, so the role=status live region stays put.
          indicator.style.pointerEvents = 'none';
          _syncIndicatorVisible = false;
        }
      }, 2000);
      break;
    case 'error':
      indicator.className = 'sync-status-indicator fixed bottom-4 right-4 z-40 px-3 py-1.5 rounded-full text-xs font-medium shadow-lg transition-all duration-300 bg-rose-100 text-rose-700 dark:bg-rose-900/50 dark:text-rose-300 cursor-pointer';
      // Say WHY: "(503)" is the server cap, "(network)" the connection; me- keeps the dot right in RTL.
      const failure = _serverLiveSync.lastFailure;
      const why = failure
        ? (failure.status ? ` (${failure.status})` : (state.language === 'ar' ? ' (الشبكة)' : ' (network)'))
        : '';
      indicator.innerHTML = '<span class="inline-block w-2 h-2 bg-rose-500 rounded-full me-2"></span>' + (state.language === 'ar' ? 'فشلت المزامنة' + why + ' - اضغط لإعادة المحاولة' : 'Sync failed' + why + ' - Tap to retry');
      indicator.style.opacity = '1';
      indicator.onclick = () => manualSyncData();
      break;
  }
}

// Sign-out: no badge, and no timer that would paint one, outlives the session.
function clearSyncIndicator() {
  clearTimeout(_syncIndicatorShowTimer);
  clearTimeout(_syncIndicatorHideTimer);
  _syncIndicatorShowTimer = _syncIndicatorHideTimer = null;
  document.getElementById('sync-status-indicator')?.remove();
  _syncIndicatorVisible = false;
}

// Manual sync function for users
async function manualSyncData() {
  if (!state.currentUser) return;  // a badge tapped after sign-out
  if (!isServerModeEnabled()) {
    showNotification(state.language === 'ar' ? 'وضع عدم الاتصال' : 'Offline Mode', state.language === 'ar' ? 'غير متصل بالسيرفر' : 'Not connected to server', 'info');
    return;
  }

  // User-initiated: always show feedback, never wait for the slow threshold.
  updateSyncIndicator('syncing', { immediate: true });
  showNotification(state.language === 'ar' ? 'جارٍ المزامنة' : 'Syncing', state.language === 'ar' ? 'جارٍ تحديث البيانات من السيرفر...' : 'Refreshing data from server...', 'info');

  const syncIdentity = getServerSessionIdentity();
  stopServerLiveSync();
  // A full reload records no reason: a failure here must not show an old tick's "(503)".
  _serverLiveSync.lastFailure = null;
  try {
    // Clear cache to force fresh data
    for (const key of Object.keys(_collectionCache)) {
      _collectionCache[key] = { data: null, timestamp: 0, identity: '' };
    }
    cancelPendingRequests();

    const result = await serverLoadAllData();
    if (result?.aborted) return;
    if (Array.isArray(result?.failed) && result.failed.length > 0) {
      throw new Error(`Failed collections: ${result.failed.map(x => x.collection).filter(Boolean).join(', ')}`);
    }
    updateSyncIndicator('synced', { immediate: true });
    showNotification(state.language === 'ar' ? 'تمت المزامنة' : 'Synced', state.language === 'ar' ? 'تم تحديث البيانات بنجاح' : 'Data refreshed successfully', 'success');
    forceFullRender();
  } catch (e) {
    console.error('[manualSyncData] Failed:', e);
    updateSyncIndicator('error');
    showNotification(state.language === 'ar' ? 'فشلت المزامنة' : 'Sync Failed', state.language === 'ar' ? 'تعذر تحديث البيانات. تحقق من اتصالك.' : 'Could not refresh data. Check your connection.', 'error');
  } finally {
    if (!serverSessionIdentityChanged(syncIdentity)) startServerLiveSync();
  }
}

// Expose to window for debugging and manual use
window.manualSyncData = manualSyncData;

function stopServerLiveSync() {
  // Stop/restart voids only poll ticks; the auth identity moves only at login/logout (moving it
  // here aborted startup's own cookie-session full load).
  _serverLiveSync.pollerEpoch = (_serverLiveSync.pollerEpoch || 0) + 1;
  if (_serverLiveSync.timer) {
    clearInterval(_serverLiveSync.timer);
    _serverLiveSync.timer = null;
  }
  _serverLiveSync.inFlight = false;
  _serverLiveSync.startedForUserId = null;

  // Clean up event listeners
  if (_serverLiveSync.visibilityHandler) {
    document.removeEventListener('visibilitychange', _serverLiveSync.visibilityHandler);
    _serverLiveSync.visibilityHandler = null;
  }
  if (_serverLiveSync.onlineHandler) {
    window.removeEventListener('online', _serverLiveSync.onlineHandler);
    _serverLiveSync.onlineHandler = null;
  }
}

function startServerLiveSync() {
  if (!isServerModeEnabled()) return;
  if (!state.currentUser) return;
  if (!SERVER_API.liveSyncEnabled) return;

  const uid = String(state.currentUser.id || '');
  if (_serverLiveSync.timer && _serverLiveSync.startedForUserId === uid) return;

  stopServerLiveSync();
  _serverLiveSync.startedForUserId = uid;
  _serverLiveSync.serviceEntitlements = getServerServiceEntitlementSnapshot();
  // Seed from the server watermark (skew-free; serverLoadAllData re-seeds). Only a COMPLETE full load
  // may seed a non-zero cursor, so a failed collection never hides rows below another's timestamp.
  _serverLiveSync.cursor = _serverLiveSync.fullLoadCursorReady
    ? (_serverLiveSync.serverWatermark || 0)
    : 0;
  _serverLiveSync.lastUsersSyncAt = 0;
  _serverLiveSync.failStreak = 0;
  _serverLiveSync.nextAllowedAt = 0;

  // Run one immediately, then poll.
  serverLiveSyncTick().catch(() => {});
  _serverLiveSync.timer = setInterval(() => {
    // BATTERY/SERVER SAVER: no polls while hidden; visibilitychange catches up.
    if (document.visibilityState === 'hidden') return;
    // Offline or backing off: skip; 'online'/'visibilitychange' reset it and catch up.
    if (navigator.onLine === false) return;
    const wait = _serverLiveSync.nextAllowedAt - Date.now();
    if (wait > 0 && wait <= 60000) return; // past the 60 s cap only a clock step: poll now
    serverLiveSyncTick().catch(() => {});
  }, SERVER_API.liveSyncIntervalMs || 3000);

  // Resume sync when tab becomes visible again (after being backgrounded)
  if (!_serverLiveSync.visibilityHandler) {
    _serverLiveSync.visibilityHandler = () => {
      if (document.visibilityState === 'visible' && state.currentUser) {
        // Tab is now visible - do an immediate sync to catch up
        console.log('[LiveSync] Tab visible - triggering immediate sync');
        _serverLiveSync.failStreak = 0;
        _serverLiveSync.nextAllowedAt = 0;
        serverLiveSyncTick().catch(() => {});
      }
    };
    document.addEventListener('visibilitychange', _serverLiveSync.visibilityHandler);
  }

  // Also sync when network comes back online
  if (!_serverLiveSync.onlineHandler) {
    _serverLiveSync.onlineHandler = () => {
      if (state.currentUser) {
        console.log('[LiveSync] Network online - triggering immediate sync');
        showNotification(state.language === 'ar' ? 'عاد الاتصال' : 'Back Online', state.language === 'ar' ? 'تمت إعادة الاتصال بالسيرفر، جارٍ المزامنة...' : 'Reconnected to server, syncing...', 'info');
        _serverLiveSync.failStreak = 0;
        _serverLiveSync.nextAllowedAt = 0;
        serverLiveSyncTick().catch(() => {});
      }
    };
    window.addEventListener('online', _serverLiveSync.onlineHandler);
  }
}

let _loginGeneration = 0;
let _activeLogin = null;
let _logoutInFlight = null;
let _serverAuthExpiryInFlight = null;

function setLoginFormBusy(busy) {
  const form = document.getElementById('login-form');
  if (!form) return;
  form.setAttribute('aria-busy', busy ? 'true' : 'false');
  const button = form.querySelector('button[type="submit"]');
  if (button) button.disabled = !!busy;
  for (const input of form.querySelectorAll('input')) input.disabled = !!busy;
}

function loginAttemptIsCurrent(generation) {
  return generation === _loginGeneration && !_logoutInFlight && !_serverAuthExpiryInFlight;
}

function handleLogin(email, password, rememberMe) {
  if (_logoutInFlight || _serverAuthExpiryInFlight) {
    showNotification(
      state.language === 'ar' ? 'الرجاء الانتظار' : 'Please Wait',
      state.language === 'ar' ? 'جارٍ إنهاء الجلسة السابقة.' : 'The previous session is still closing.',
      'info'
    );
    return Promise.resolve(false);
  }
  if (_activeLogin && _activeLogin.generation === _loginGeneration) return _activeLogin.promise;

  const generation = ++_loginGeneration;
  setLoginFormBusy(true);
  const promise = _handleLoginOnce(email, password, generation, rememberMe === true)
    .catch((error) => {
      if (loginAttemptIsCurrent(generation)) {
        console.warn('[handleLogin] Failed:', error?.message || error);
        showNotification(state.language === 'ar' ? 'خطأ' : 'Error', state.language === 'ar' ? 'تعذّر تسجيل الدخول.' : 'Could not sign in.', 'error');
      }
      return false;
    });
  const entry = { generation, promise };
  _activeLogin = entry;
  const cleanup = () => {
    if (_activeLogin === entry) _activeLogin = null;
    if (loginAttemptIsCurrent(generation)) setLoginFormBusy(false);
  };
  promise.then(cleanup, cleanup);
  return promise;
}

async function _handleLoginOnce(email, password, loginGeneration, rememberMe) {
  // #region agent log
  // Hypothesis H-LOGIN (stored email whitespace/case, PBKDF2 iterations stored as a string, or a
  // backup without password data): log only non-PII metadata (counts/booleans/types).
  try {
    if (typeof window.__albayanDebugEmit === 'function') {
      window.__albayanDebugEmit('H-LOGIN', 'script.js:handleLogin', 'start', {
        protocol: String(window.location?.protocol || '').slice(0, 16),
        serverMode: !!isServerModeEnabled(),
        usersCount: Array.isArray(state.users) ? state.users.length : 0,
      });
    }
  } catch (_) {}
  // #endregion

  if (isServerModeEnabled()) {
    // A later data-load error never reads as "Login Failed": render right after auth, then load
    // data in a separate guarded step.
    try {
      // #region agent log
      try {
        if (typeof window.__albayanDebugEmit === 'function') {
          window.__albayanDebugEmit('H-LOGIN', 'script.js:handleLogin', 'server_login_attempt', {
            emailLen: String(email || '').length,
            hasAt: String(email || '').includes('@'),
          });
        }
      } catch (_) {}
      // #endregion
      const user = await apiLogin(email, password, rememberMe === true);
      if (!loginAttemptIsCurrent(loginGeneration)) return false;
      if (!user) {
        // #region agent log
        try {
          if (typeof window.__albayanDebugEmit === 'function') {
            window.__albayanDebugEmit('H-LOGIN', 'script.js:handleLogin', 'server_login_no_user', {});
          }
        } catch (_) {}
        // #endregion
        showNotification(state.language === 'ar' ? 'فشل تسجيل الدخول' : 'Login Failed', state.language === 'ar' ? 'البريد الإلكتروني أو كلمة المرور غير صحيحة' : 'Invalid email or password', 'error');
        return;
      }

      // SYSTEM-BROWSER APP LOGIN (Phase 2): a tab the packaged app opened to sign in hands the
      // session back with a one-time code instead of loading the workspace here.
      if (typeof maybeCompleteAppLoginHandoff === 'function') {
        const handedOff = await maybeCompleteAppLoginHandoff(user, true); // fresh login: this tab's session is short-lived
        if (handedOff) return true;
        if (!loginAttemptIsCurrent(loginGeneration)) return false;
      }

      return await _activateServerSession(user, loginGeneration);
    } catch (e) {
      if (!loginAttemptIsCurrent(loginGeneration)) return false;
      // #region agent log
      try {
        if (typeof window.__albayanDebugEmit === 'function') {
          window.__albayanDebugEmit('H-LOGIN', 'script.js:handleLogin', 'server_login_error', {
            status: e?.status ?? null,
            name: String(e?.name || '').slice(0, 40),
            msg: String(e?.message || '').slice(0, 120),
          });
        }
      } catch (_) {}
      // #endregion
      // A fresh server (503 "not initialized"): the first-run setup screen, so the owner creates
      // the first admin from the browser (no shell needed).
      const _msg = String(e?.message || '');
      if (e?.status === 503 && /not initialized|no users/i.test(_msg)) {
        const setupStatus = await apiNeedsSetup();
        const browserSetupAvailable = setupStatus?.needsSetup === true && setupStatus?.setupEnabled === true;
        state.needsServerSetup = browserSetupAvailable;
        state.serverHasNoUsers = true;
        state.serverSetupEnabled = setupStatus?.setupEnabled === true;
        if (browserSetupAvailable) {
          showNotification(
            state.language === 'ar' ? 'إعداد أول مرة' : 'First-time setup',
            state.language === 'ar' ? 'لا يوجد حساب بعد. أدخل رمز إعداد الخادم لإنشاء المدير الأول.' : 'No account exists yet. Enter the server setup token to create the first admin.',
            'info'
          );
        } else {
          showNotification(
            state.language === 'ar' ? 'إعداد الخادم مطلوب' : 'Server Setup Required',
            state.language === 'ar'
              ? 'إعداد المتصفح معطّل. يجب على مشغل الخادم استخدام متغيرات ALBAYAN_BOOTSTRAP_ADMIN_* أو أمر إنشاء المدير من الطرفية.'
              : 'Browser setup is disabled. The server operator must use the ALBAYAN_BOOTSTRAP_ADMIN_* environment variables or the create-admin CLI command.',
            'warning'
          );
        }
        render();
        return;
      }
      if (e?.status === 401) {
        showNotification(
          state.language === 'ar' ? 'فشل تسجيل الدخول' : 'Login Failed',
          state.language === 'ar'
            ? 'بيانات الدخول غير صحيحة (حساب السيرفر). تأكد من البريد وكلمة المرور المسجّلين على خادم فريقك.'
            : 'Invalid email or password (server account). Check the credentials registered on your team server.',
          'error'
        );
        return;
      }
      // One toast for a lockout, the server's 429 and apiLogin's own cooldown alike (never its English detail).
      if (e?.status === 429) {
        const minutes = Math.ceil((e.retryAfter || 60) / 60);
        showNotification(state.language === 'ar' ? 'محاولات كثيرة جداً' : 'Too Many Attempts', state.language === 'ar' ? `الرجاء الانتظار ${minutes} دقيقة قبل المحاولة مرة أخرى.` : `Please wait ${minutes} minute(s) before trying again.`, 'error');
        return;
      }
      if (e?.status === 409) {
        showNotification(state.language === 'ar' ? 'فشل تسجيل الدخول' : 'Login Failed', state.language === 'ar' ? 'تغيّر الحساب أثناء تسجيل الدخول. حاول مرة أخرى.' : 'Account changed during sign-in. Please try again.', 'error');
        return;
      }
      showNotification(state.language === 'ar' ? 'فشل تسجيل الدخول' : 'Login Failed', errText(e, 'Login failed', 'تعذّر تسجيل الدخول. تحقق من الاتصال ثم حاول مرة أخرى.'), 'error');
      return;
    }
  }

  return _handleLocalLoginOnce(email, password, loginGeneration);
}

// Everything AFTER the server authenticated a user, shared by the password login and the app
// login exchange (completeAppBrowserLogin) so the two flows never drift.
async function _activateServerSession(user, loginGeneration) {
      // Abort/detach every request and response cache belonging to the prior
      // anonymous/user identity before activating this login.
      cancelPendingRequests();
      invalidateUsersListCache();
      for (const key of Object.keys(_collectionCache)) {
        _collectionCache[key] = { data: null, timestamp: 0, identity: '' };
      }
      advanceServerSessionEpoch();
      state.currentUser = user;
      if (typeof clearLogoutPending === 'function') clearLogoutPending(); // a fresh sign-in outlives an old pending logout
      if (typeof setMobileColdStartBlocked === 'function') setMobileColdStartBlocked(false);
      resetPerUserListFilters();
      // Device-local convenience list for the "choose an account" screen.
      rememberLoginAccount(user);
      // Switch from the unauthenticated namespace to this exact
      // server+user cache before any business data is read or written.
      activateServerCollectionStorage(user);
      if (db) {
        try {
          await loadCollectionsFromStorage(null);
          if (!loginAttemptIsCurrent(loginGeneration)) return false;
          assertCachedCollectionIdentifiersSafe();
        } catch (_) {
          for (const name of PERSISTED_COLLECTIONS) state[name] = [];
        }
      }
      // Seed state.users now: the first render precedes serverLoadAllData and hasPermission and
      // the sidebar read it (a fresh device showed "No access granted").
      upsertCurrentUserIntoUsers();
      // #region agent log
      try {
        if (typeof window.__albayanDebugEmit === 'function') {
          window.__albayanDebugEmit('H-LOGIN', 'script.js:handleLogin', 'server_login_ok', {
            role: String(user?.role || '').slice(0, 32),
          });
        }
      } catch (_) {}
      // #endregion

      // Ensure user has subscriptions array
      if (!Array.isArray(state.currentUser.subscriptions)) {
        state.currentUser.subscriptions = [];
        if (isAdminRole(state.currentUser.role)) {
          state.currentUser.subscriptions = Object.keys(SERVICES);
        }
      }

      state.currentView = getPostLoginLandingViewForUser(user);
      saveState();

      showNotification(state.language === 'ar' ? 'مرحباً!' : 'Welcome!', state.language === 'ar' ? `تم تسجيل الدخول باسم ${user.name}. جارٍ تحميل البيانات...` : `Logged in as ${user.name}. Loading data...`, 'success');
      render(); // immediately leave the login screen

      // Show loading indicator
      const loadingOverlay = document.createElement('div');
      loadingOverlay.id = 'data-loading-overlay';
      loadingOverlay.className = 'fixed inset-0 bg-white/80 dark:bg-slate-900/80 backdrop-blur-sm z-50 flex items-center justify-center';
      loadingOverlay.innerHTML = `
        <div class="text-center">
          <div class="w-12 h-12 border-4 border-indigo-200 border-t-indigo-600 rounded-full animate-spin mx-auto mb-4"></div>
          <p id="loading-progress" class="text-slate-600 dark:text-slate-300 font-medium">${state.language === 'ar' ? 'جارٍ تحميل البيانات...' : 'Loading data...'}</p>
          <p class="text-xs text-slate-400 mt-2">${state.language === 'ar' ? 'الرجاء الانتظار بينما تتم مزامنة بياناتك' : 'Please wait while we sync your data'}</p>
        </div>
      `;
      document.body.appendChild(loadingOverlay);

      try {
        const loadResult = await serverLoadAllData();
        if (!loginAttemptIsCurrent(loginGeneration)) return false;
        if (loadResult?.aborted) return;
        if (loadResult && Array.isArray(loadResult.failed) && loadResult.failed.length > 0) {
          showNotification(state.language === 'ar' ? 'تحميل جزئي' : 'Partially Loaded', state.language === 'ar' ? 'تم تسجيل الدخول، لكن فشل تحميل بعض البيانات. جرّب التحديث.' : 'Logged in, but some data failed to load. Try Refresh.', 'warning');
        } else {
          showNotification(state.language === 'ar' ? 'تم تحميل البيانات' : 'Data Loaded', state.language === 'ar' ? 'تمت مزامنة جميع البيانات بنجاح' : 'All data synchronized successfully', 'success');
        }
      } catch (e) {
        if (!loginAttemptIsCurrent(loginGeneration)) return false;
        // serverLoadAllData should be tolerant, but keep a belt-and-suspenders guard.
        console.warn('Server data load failed after login:', e);
        showNotification(state.language === 'ar' ? 'تحذير السيرفر' : 'Server Warning', state.language === 'ar' ? 'تم تسجيل الدخول، لكن فشل تحميل بعض البيانات. جرّب التحديث.' : 'Logged in, but some data failed to load. Try Refresh.', 'warning');
      } finally {
        // Remove loading overlay
        document.getElementById('data-loading-overlay')?.remove();
      }

      // Start live sync so other users' changes appear without manual refresh.
      if (!loginAttemptIsCurrent(loginGeneration)) return false;
      startServerLiveSync();
      render();
      return;
}

// SYSTEM-BROWSER APP LOGIN (Phase 2), native side: trade the one-time code and
// PKCE verifier for a session, then run the password login's post-auth steps.
// Only _processAppLoginCallback (09-api-auth.js) calls it; it owns the busy UI.
async function completeAppBrowserLogin(code, verifier) {
  if (_logoutInFlight || _serverAuthExpiryInFlight) {
    showNotification(
      state.language === 'ar' ? 'الرجاء الانتظار' : 'Please Wait',
      state.language === 'ar' ? 'جارٍ إنهاء الجلسة السابقة.' : 'The previous session is still closing.',
      'info'
    );
    return false;
  }
  const generation = ++_loginGeneration;
  try {
    const user = await apiAppLoginExchange(code, verifier);
    if (!loginAttemptIsCurrent(generation)) return false;
    if (!user) throw new Error('Exchange returned no user');
    await _activateServerSession(user, generation);
    return true;
  } catch (e) {
    if (!loginAttemptIsCurrent(generation)) return false;
    console.warn('[AppLogin] exchange failed:', e?.message || e);
    showNotification(
      state.language === 'ar' ? 'تعذّر إكمال تسجيل الدخول' : 'Sign-In Could Not Be Completed',
      state.language === 'ar'
        ? 'انتهت صلاحية رمز الدخول أو تعذّر الاتصال. ابدأ تسجيل الدخول من التطبيق مرة أخرى.'
        : 'The sign-in code expired or the server could not be reached. Start the sign-in from the app again.',
      'error'
    );
    return false;
  }
}

// LOCAL (single-device) sign-in — the non-server tail of _handleLoginOnce,
// split out unchanged when the server path gained _activateServerSession.
async function _handleLocalLoginOnce(email, password, loginGeneration) {
  // Sanitize inputs
  const sanitizedEmail = Security.sanitizeInput(email.toLowerCase().trim(), { maxLength: 100 });
  const sanitizedPassword = password; // Don't modify password as it might contain special chars
  
  // Validate email format
  if (!Security.isValidEmail(sanitizedEmail)) {
    showNotification(state.language === 'ar' ? 'بريد إلكتروني غير صحيح' : 'Invalid Email', state.language === 'ar' ? 'الرجاء إدخال بريد إلكتروني صحيح' : 'Please enter a valid email address', 'error');
    addSecurityLog('invalid_email_format', sanitizedEmail);
    return;
  }

  if (!Array.isArray(state.users) || state.users.length === 0) {
    showNotification(state.language === 'ar' ? 'لا يوجد مستخدمون محليون' : 'No Local Users', state.language === 'ar' ? 'هذا النشر يستخدم تسجيل الدخول عبر السيرفر. الرجاء تشغيل الخادم وتسجيل الدخول هناك.' : 'This deployment uses server login. Please run the backend and login there.', 'error');
    return;
  }
  
  // Check rate limiting
  const rateCheck = Security.checkRateLimit(sanitizedEmail, 5, 15 * 60 * 1000);
  if (!rateCheck.allowed) {
    showNotification(state.language === 'ar' ? 'محاولات كثيرة جداً' : 'Too Many Attempts', state.language === 'ar' ? `الرجاء الانتظار ${rateCheck.waitMinutes} دقيقة قبل المحاولة مرة أخرى` : `Please wait ${rateCheck.waitMinutes} minutes before trying again`, 'error');
    addSecurityLog('rate_limit_exceeded', sanitizedEmail);
    return;
  }
  
  // Record login attempt
  Security.recordLoginAttempt(sanitizedEmail);
  
  // Find user
  const _users = Array.isArray(state.users) ? state.users : [];
  // Debug-only: check whether trimming stored emails would change lookup result.
  let _exactFound = false;
  let _trimFound = false;
  try {
    _exactFound = !!_users.find(u => !u?._deleted && String(u?.email || '').toLowerCase() === sanitizedEmail);
    _trimFound = !!_users.find(u => !u?._deleted && String(u?.email || '').toLowerCase().trim() === sanitizedEmail);
    if (typeof window.__albayanDebugEmit === 'function') {
      window.__albayanDebugEmit('H-LOGIN', 'script.js:handleLogin', 'user_lookup', {
        exactFound: _exactFound,
        trimFound: _trimFound,
        usersCount: _users.length,
      });
    }
  } catch (_) {}

  // A stored row without an e-mail used to throw here for every account after it.
  const user = _users.find(u =>
    u && !u._deleted &&
    String(u.email || '').toLowerCase() === sanitizedEmail
  );
  
  if (!user) {
    showNotification(state.language === 'ar' ? 'فشل تسجيل الدخول' : 'Login Failed', state.language === 'ar' ? 'البريد الإلكتروني أو كلمة المرور غير صحيحة' : 'Invalid email or password', 'error');
    addSecurityLog('failed_login_unknown_user', sanitizedEmail);
    return;
  }
  
  // If imported from very old backups, a user might have neither hash nor plaintext.
  // In that case, require password reset instead of silently failing.
  if (!user.passwordHash && !user.password) {
    showNotification(
      state.language === 'ar' ? 'فشل تسجيل الدخول' : 'Login Failed',
      state.language === 'ar'
        ? 'لا توجد بيانات كلمة مرور لهذا الحساب (ربما من نسخة احتياطية قديمة). اطلب من المدير تعيين كلمة مرور جديدة.'
        : 'This account has no password data (likely from an old backup). Ask an administrator to set a new password.',
      'error'
    );
    addSecurityLog('login_missing_password_data', sanitizedEmail);
    return;
  }
  
  // Verify password
  let passwordValid = false;
  
  if (user.passwordHash && user.salt) {
    // Verify using stored algorithm (PBKDF2 recommended; legacy SHA-256 supported)
    const algo = user.passwordAlgo || 'sha256';
    const iterations = user.passwordIterations || null;
    // #region agent log
    try {
      if (typeof window.__albayanDebugEmit === 'function') {
        const iterRaw = iterations;
        const iterRawStr = String(iterRaw ?? '');
        const iterLooksNumeric = /^[0-9]{1,10}$/.test(iterRawStr);
        const iterParsed = iterLooksNumeric ? Number(iterRawStr) : null;
        window.__albayanDebugEmit('H-LOGIN', 'script.js:handleLogin', 'verify_password_before', {
          algo: String(algo || '').slice(0, 24),
          iterType: typeof iterRaw,
          iterRaw: iterLooksNumeric ? iterRawStr : null,
          iterParsed: Number.isFinite(iterParsed) ? iterParsed : null,
          hashLen: String(user.passwordHash || '').length,
          saltLen: String(user.salt || '').length,
        });
      }
    } catch (_) {}
    // #endregion
    passwordValid = await Security.verifyPassword(sanitizedPassword, user.passwordHash, user.salt, algo, iterations);
    if (!loginAttemptIsCurrent(loginGeneration)) return false;
    // #region agent log
    try {
      if (typeof window.__albayanDebugEmit === 'function') {
        window.__albayanDebugEmit('H-LOGIN', 'script.js:handleLogin', 'verify_password_after', {
          ok: !!passwordValid,
        });
      }
    } catch (_) {}
    // #endregion
    } else {
    // Legacy plain text password (migrate on successful login)
    passwordValid = user.password === sanitizedPassword;
    
    if (passwordValid) {
      // Migrate to PBKDF2 hashed password
      const { hash, salt, algo, iterations } = await Security.hashPassword(sanitizedPassword, null, { algo: 'pbkdf2-sha256' });
      if (!loginAttemptIsCurrent(loginGeneration)) return false;
      user.passwordHash = hash;
      user.salt = salt;
      user.passwordAlgo = algo;
      user.passwordIterations = iterations;
      delete user.password; // Remove plain text password
      markCollectionDirty('users');
      saveState();
    }
  }
  
  if (passwordValid) {
    // Clear rate limiting on successful login
    Security.clearLoginAttempts(sanitizedEmail);
    
    // Create secure session
    SessionManager.createSession(user.id);

    state.currentUser = user;
    // Device-local convenience list for the "choose an account" screen.
    rememberLoginAccount(user);

    // Ensure user has subscriptions array (backwards compatibility)
    if (!Array.isArray(state.currentUser.subscriptions)) {
      state.currentUser.subscriptions = [];
      // Give Admin all services by default
      if (isAdminRole(state.currentUser.role)) {
        state.currentUser.subscriptions = Object.keys(SERVICES);
      }
    }
    
    state.currentView = getPostLoginLandingViewForUser(user);
    // After a successful login, upgrade legacy hashes to PBKDF2 and re-hash low-iteration ones (the
    // pure-JS fallback on http:// origins uses 60k) at full strength once crypto.subtle is available.
    const _subtleAvailable = !!(globalThis.crypto && globalThis.crypto.subtle);
    const _needsAlgoUpgrade = (user.passwordAlgo || 'sha256') !== 'pbkdf2-sha256';
    const _needsIterationUpgrade = !_needsAlgoUpgrade && _subtleAvailable &&
      (Number(user.passwordIterations) || 0) < _ALB_NATIVE_PBKDF2_ITERATIONS;
    if (_needsAlgoUpgrade || _needsIterationUpgrade) {
      try {
        const upgraded = await Security.hashPassword(sanitizedPassword, null, { algo: 'pbkdf2-sha256' });
        if (!loginAttemptIsCurrent(loginGeneration)) return false;
        user.passwordHash = upgraded.hash;
        user.salt = upgraded.salt;
        user.passwordAlgo = upgraded.algo;
        user.passwordIterations = upgraded.iterations;
        markCollectionDirty('users');
      } catch (e) {
        console.warn('Password upgrade failed:', e);
      }
    }

    saveState();
    addAuditLog('Login', user.id, `User ${user.name} logged in`);
    showNotification(state.language === 'ar' ? 'مرحباً!' : 'Welcome!', state.language === 'ar' ? `تم تسجيل الدخول باسم ${user.name}` : `Logged in as ${user.name}`, 'success');
    render();
  } else {
    // #region agent log
    try {
      if (typeof window.__albayanDebugEmit === 'function') {
        window.__albayanDebugEmit('H-LOGIN', 'script.js:handleLogin', 'password_invalid', {
          serverMode: !!isServerModeEnabled(),
          exactFound: !!_exactFound,
          trimFound: !!_trimFound,
          hasHash: !!user?.passwordHash,
          hasSalt: !!user?.salt,
          algo: String(user?.passwordAlgo || '').slice(0, 24),
          iterType: typeof (user?.passwordIterations),
        });
      }
    } catch (_) {}
    // #endregion
    showNotification(state.language === 'ar' ? 'فشل تسجيل الدخول' : 'Login Failed', state.language === 'ar' ? 'البريد الإلكتروني أو كلمة المرور غير صحيحة' : 'Invalid email or password', 'error');
    addSecurityLog('failed_login_wrong_password', sanitizedEmail);
  }
}

function waitForPromiseBounded(promise, timeoutMs) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(finish, Math.max(0, Number(timeoutMs) || 0));
    Promise.resolve(promise).then(finish, finish);
  });
}

function showSessionTransitionOverlay(message) {
  document.getElementById('session-transition-overlay')?.remove();
  const overlay = document.createElement('div');
  overlay.id = 'session-transition-overlay';
  overlay.className = 'fixed inset-0 bg-white/85 dark:bg-slate-900/85 backdrop-blur-sm z-[100] flex items-center justify-center';
  overlay.innerHTML = `<div class="text-center"><div class="w-10 h-10 border-4 border-indigo-200 border-t-indigo-600 rounded-full animate-spin mx-auto mb-3"></div><p class="font-medium text-slate-700 dark:text-slate-200">${Security.escapeHtml(message)}</p></div>`;
  document.body.appendChild(overlay);
  return overlay;
}

// Body-mounted dialogs outlive a login-page render: tear sensitive surfaces and drafts down in one
// path, synchronously before storage/network waits, without restoring focus or touching history.
const AUTHENTICATED_DIALOG_IDS = Object.freeze([
  'app-modal', 'duplicate-receipt-warning', 'customer-pages-dialog', 'page-ads-dialog',
  'page-duplicates-dialog', 'page-merge-dialog', 'merge-all-dialog', 'ad-merge-dialog',
  'delivery-whatsapp-share-dialog', 'delivery-complete-modal', 'delivery-cancel-modal',
  'ad-primary-photo-picker', 'receipt-photo-viewer', 'company-debt-coverage-modal',
  'customer-ad-coverage-modal', 'company-coverage-receipt-picker', 'collect-receipt-modal',
  'new-receipt-chooser', 'destroyed-receipt-dialog', 'edit-history-modal', 'meta-history-modal',
  'meta-ad-preview-modal', 'meta-insights-modal', 'meta-ads-modal', 'stop-ad-modal',
  'command-palette-modal', 'analytics-breakdown-dialog', 'dollar-purchase-dialog', 'receipt-customer-risk-warning',
  'control-center-dialog'
]);

// Typed searches and record filters must not greet the next person on this device.
function resetPerUserListFilters() {
  for (const key of ['customerSearch', 'receiptSearch', 'adSearch', 'pageSearch', 'auditSearch', 'userSearch', 'receiptCustomerFilter', 'receiptRecordFilter', 'adReceiptFilter']) state[key] = '';
  state.adFilters = { status: 'all', payment: 'all', page: 'all' };
  state.deliveryFilter = {};
  state.auditUserFilter = 'all';
  if (typeof resetClothesSessionState === 'function') { try { resetClothesSessionState(); } catch (_) {} }  // lazy bundle: never stop the sign-out cleanup
}

function closeSensitiveAuthenticatedUi() {
  if (typeof resetNativeReminderSession === 'function') resetNativeReminderSession();
  _closeCustomerPagesDialogForStateChange();
  const closers = [
    () => closeCustomerPagesDialog(false), () => closePageAdsDialog(false),
    () => closePageDuplicatesDialog(false), () => closePageMergeDialog(false),
    () => closeMergeAllDialog(false), () => closeAdMergeDialog(false),
    () => closeDeliveryWhatsAppPrompt(false), () => closeAdPrimaryPhotoPicker(false),
    () => closeReceiptPhotoViewer(false),
    () => closeCompanyDebtCoverageModal({ force: true, restoreFocus: false }),
    () => closeCustomerAdDebtCoverageModal({ force: true, restoreFocus: false }),
    () => _closeCompanyCoverageReceiptPicker(false),
    () => closeMetaInsightsModal(), () => closeMetaAdsConnectionModal(),
    () => closeCommandPalette(), () => closeAnalyticsBreakdown(false), () => closeDollarPurchaseManager(false), () => closeAppAsk(),
    () => resetAdsStudioSessionState(), () => resetReceiptCustomerRiskWarningState(),
    () => officeAlertsReset()  // lost access too: alerts read with the old access
  ];
  for (const close of closers) { try { close(); } catch (_) {} }
  for (const id of AUTHENTICATED_DIALOG_IDS) document.getElementById(id)?.remove();
  // Also cover auxiliary feature dialogs that use the shared overlay class.
  document.querySelectorAll('.mobile-dialog-overlay').forEach(node => node.remove());
  state.activeModal = null;
  state.modalData = null;
  markAdCreateFormClosed();  // same mark as resetClosedModalState: a lost-answer New Ad must not swallow a later one
  resetPerUserListFilters();
  state.tempAdFunding = null;
  state.tempMergeFunding = null;
  state.tempMixedReceiptTargetUSD = null;
  state.tempAdPhotos = [];
  state.tempReceiptPhotos = [];
  state.tempAdPrimaryPhotoIndex = 0;
  state.tempAdPrimaryPhotoDirty = false;
  state.tempAdPhotosDirty = false;
  state.tempReceiptPhotosDirty = false;
  _adPhotoUploadGeneration += 1;
  _receiptPhotoUploadGeneration += 1;
  _adPhotoUploadsInFlight = 0;
  _receiptPhotoUploadsInFlight = 0;
  _deliveryCompletionOpen = null;
  _collectReceiptId = '';
  _collectTargetLYD = 0;
  _tempCollectPayments = [];
  clearTimeout(_deliveryDraftSaveTimer);
  _deliveryDraftSaveTimer = null;
  _newReceiptCarried = false;
  tempTopUps = [];
  if (typeof _clothesPhotoToken === 'number') _clothesPhotoToken += 1;
  if (typeof _clothesTempPhoto !== 'undefined') _clothesTempPhoto = null;
  if (typeof _clothesTempVariants !== 'undefined') _clothesTempVariants = [];
  if (typeof _clothesTempShipLines !== 'undefined') _clothesTempShipLines = [];
  if (typeof _clothesTempOrderLines !== 'undefined') _clothesTempOrderLines = [];
  window._newUserAccessPreset = '';
  document.body.style.overflow = '';
  try {
    localStorage.removeItem(NATIVE_PHOTO_PENDING_KEY);
    // Old delivery drafts were not account-namespaced. Never offer them to the
    // next signed-in user; normal background/camera restoration keeps them.
    for (let index = localStorage.length - 1; index >= 0; index -= 1) {
      const key = localStorage.key(index);
      if (key?.startsWith(_DELIVERY_DRAFT_PREFIX)) localStorage.removeItem(key);
    }
  } catch (_) {}
}

function resetAuthenticatedServerCaches() {
  closeSensitiveAuthenticatedUi();
  clearSyncIndicator();
  _authMeRequestGeneration += 1;
  _sessionRequest = null;
  _sessionCache = { user: null, timestamp: 0, cacheDurationMs: 10000, identity: '' };
  _usersListCache = { data: null, timestamp: 0, cacheDurationMs: 30000, identity: '' };
  for (const key of Object.keys(_collectionCache)) {
    _collectionCache[key] = { data: null, timestamp: 0, identity: '' };
  }
  _pendingRequests.clear();
  _serverLiveSync.serverWatermark = 0;
  _serverLiveSync.cursor = 0;
  _serverLiveSync.fullLoadCursorReady = false;
  _serverLiveSync.collectionCursors = Object.create(null);
  _serverLiveSync.serviceEntitlements = null;
  if (typeof clearTransientEntityMediaCache === 'function') clearTransientEntityMediaCache('adCampaignRequests');
  // A body-mounted full-screen photo must never survive logout or expiry. Do
  // not restore focus to a control that belonged to the previous user.
  if (typeof closeReceiptPhotoViewer === 'function') closeReceiptPhotoViewer(false);
  // Ads Studio's unsaved draft and photos live in memory: reset on every auth transition, so no
  // customer inherits another's unfinished work.
  if (typeof resetAdsStudioSessionState === 'function') resetAdsStudioSessionState();
  // Meta insights (partner pages / spend statistics) are admin-only server
  // data: never let them survive logout or a session switch.
  if (typeof closeMetaInsightsModal === 'function') closeMetaInsightsModal();
  if (typeof metaInsightsUi === 'object' && metaInsightsUi) {
    metaInsightsUi.stats = null;
    metaInsightsUi.error = '';
    metaInsightsUi.loading = false;
    metaInsightsUi.refreshing = false;
    metaInsightsUi.loadedAtMs = 0;
    metaInsightsUi.requestSeq += 1;
    Object.assign(metaInsightsUi, { funds: null, fundsError: '', fundsLoading: false, fundsAtMs: 0, fundsSeq: metaInsightsUi.fundsSeq + 1 });
  }
  // Module caches (hub/wallet/Control Center) must not survive sign-out.
  try { if (typeof _chargeWallet === 'object' && _chargeWallet) { _chargeWallet.created = null; _chargeWallet.busy = false; } } catch (_) {}
  try { if (typeof _walletPayMethods !== 'undefined') { _walletPayMethods = null; _walletPayRate = null; } } catch (_) {}
  try { if (typeof _chargeWalletIdem !== 'undefined') _chargeWalletIdem = { fingerprint: '', key: '' }; } catch (_) {}
  try { if (typeof _adsStudioChargeIdem !== 'undefined') _adsStudioChargeIdem = { fingerprint: '', key: '' }; } catch (_) {}
  try { _officeAlerts = { open: 0, read: false, busy: false }; _statementCustomerId = ''; if (typeof trackingReset === 'function') trackingReset(); } catch (_) {}
  try {
    if (typeof _controlCenter === 'object' && _controlCenter) {
      _controlCenter.operations = null; _controlCenter.meta = null; _controlCenter.loadedAt = 0; _controlCenter.error = '';
    }
  } catch (_) {}
  try { if (typeof resetPlanManagerSession === 'function') resetPlanManagerSession(); } catch (_) {}
}

function discardPendingServerUserUpdates() {
  try {
    for (const timer of _serverUserUpdate.timers.values()) clearTimeout(timer);
    _serverUserUpdate.timers.clear();
    _serverUserUpdate.pending.clear();
  } catch (_) {}
}

async function wipeAuthenticatedServerDataFromClient() {
  // Also the session-expiry path (no normal logout): remove body-mounted financial data before
  // clearing auth/state or awaiting IndexedDB writes.
  closeSensitiveAuthenticatedUi();
  const collections = Array.isArray(PERSISTED_COLLECTIONS)
    ? PERSISTED_COLLECTIONS
    : ['ads', 'receipts', 'customers', 'pages', 'exchangeRateHistory'];
  for (const name of collections) state[name] = [];
  state.logs = [];
  state.userTombstones = {};
  state.serverLogs = [];
  state.serverLogsLoadedAt = 0;
  if (!db) return;
  const writes = collections.map(name => saveCollectionToIndexedDB(name, [], { force: true }));  // a lost tab lock must not keep the signed-out data
  writes.push(clearIndexedDBLogs(), idbClear(BACKUP_STORE_NAME).catch(() => {}));
  await Promise.allSettled(writes);
}

// Sign-out drops the old account's address (?customer=&receipt=, a pending dialog
// link) so the next sign-in cannot re-apply it; '/' becomes that user's landing.
function _resetSignedOutAddress() {
  _bootModalParams = null;
  try { window.history.replaceState({}, '', IS_STUDIO_SHELL ? window.location.pathname : '/'); } catch (_) {}
}

function emergencyFinishClientSignOut(serverMode, expired) {
  closeSensitiveAuthenticatedUi();
  try { stopServerLiveSync(); } catch (_) {}
  try { advanceServerSessionEpoch(); } catch (_) {}
  try { cancelPendingRequests(); } catch (_) {}
  try { discardPendingServerUserUpdates(); } catch (_) {}
  try { SessionManager.destroySession(); } catch (_) {}
  try { resetAuthenticatedServerCaches(); } catch (_) {}
  if (serverMode) {
    for (const name of PERSISTED_COLLECTIONS) state[name] = [];
    state.logs = [];
    state.userTombstones = {};
    state.serverLogs = [];
  }
  state.currentUser = null;
  if (typeof resetNativeAppLockSession === 'function') resetNativeAppLockSession();
  if (serverMode) activateAnonymousServerCollectionStorage();
  state.currentView = 'analytics';
  _resetSignedOutAddress();
  saveState();
  showNotification(
    state.language === 'ar' ? (expired ? 'انتهت الجلسة' : 'تم تسجيل الخروج') : (expired ? 'Session Expired' : 'Logged Out'),
    state.language === 'ar' ? 'سجّل الدخول مرة أخرى للمتابعة.' : 'Please sign in again to continue.',
    expired ? 'warning' : 'info'
  );
  render();
}

async function _handleLogoutOnce() {
  const serverMode = isServerModeEnabled();
  const overlay = showSessionTransitionOverlay(state.language === 'ar' ? 'جارٍ تسجيل الخروج...' : 'Signing out...');
  closeSensitiveAuthenticatedUi();
  try {
    if (state.currentUser) {
      addAuditLog('Logout', state.currentUser.id, `User ${state.currentUser.name} logged out`);  // views escape on output
    }
    // Stop new sync work now, but keep the identity until pending edits and the logout request
    // settle: a login screen drawn before apiLogout completed let it delete a new session.
    stopServerLiveSync();
    let pendingUpdates = null;
    try { pendingUpdates = flushPendingUserUpdates(); } catch (_) {}
    await waitForPromiseBounded(pendingUpdates, 5000);
    const serverSignedOut = !serverMode || (await apiLogout()) !== false; // apiLogout has its own bounded timeout

    advanceServerSessionEpoch();
    // A manual sync or startup load that finished during the awaits above restarted the poller.
    stopServerLiveSync();
    cancelPendingRequests();
    discardPendingServerUserUpdates();
    SessionManager.destroySession();
    resetAuthenticatedServerCaches();
    if (serverMode) await wipeAuthenticatedServerDataFromClient();
    if (serverMode && !serverSignedOut) {
      // Offline sign-out: the server session is still valid. Finish it on the
      // next start and drop the phone's cookie copy now.
      if (typeof markLogoutPending === 'function') markLogoutPending();
      if (typeof clearNativeServerCookies === 'function') await waitForPromiseBounded(clearNativeServerCookies(), 3000);
    }

    state.currentUser = null;
    if (typeof resetNativeAppLockSession === 'function') resetNativeAppLockSession();
    if (serverMode) activateAnonymousServerCollectionStorage();
    state.currentView = 'analytics';
    _resetSignedOutAddress();
    saveState();
    if (serverMode && !serverSignedOut) {
      showNotification(state.language === 'ar' ? 'تم تسجيل الخروج من هذا الجهاز' : 'Signed out on this device',
        state.language === 'ar' ? 'لم يصل الخادم إلى طلب الخروج (لا اتصال). سيكتمل عند الاتصال التالي.' : 'The server did not receive the sign-out (no connection). It completes on the next connection.', 'warning');
    } else {
      showNotification(state.language === 'ar' ? 'تم تسجيل الخروج' : 'Logged Out', state.language === 'ar' ? 'إلى اللقاء قريباً!' : 'See you soon!', 'info');
    }
    render();
  } finally {
    overlay.remove();
  }
  return true;
}

function handleLogout() {
  if (_logoutInFlight) return _logoutInFlight;
  _loginGeneration += 1; // invalidate any post-login load still finishing
  const serverMode = isServerModeEnabled();
  const promise = Promise.resolve().then(_handleLogoutOnce).catch((error) => {
    console.error('[handleLogout] Failed; forcing local sign-out:', error);
    emergencyFinishClientSignOut(serverMode, false);
    return false;
  });
  _logoutInFlight = promise;
  const cleanup = () => {
    if (_logoutInFlight === promise) _logoutInFlight = null;
  };
  promise.then(cleanup, cleanup);
  return promise;
}

function handleServerAuthExpired(requestIdentity, done) {  // done: [title, text] of an expected sign-out
  if (!state.currentUser || serverSessionIdentityChanged(requestIdentity)) return Promise.resolve(false);
  if (_logoutInFlight) return _logoutInFlight;
  if (_serverAuthExpiryInFlight) return _serverAuthExpiryInFlight;
  _loginGeneration += 1;
  const promise = Promise.resolve().then(async () => {
    const overlay = showSessionTransitionOverlay(done ? done[0] : state.language === 'ar' ? 'انتهت الجلسة. جارٍ تأمين البيانات...' : 'Session expired. Securing local data...');
    try {
      stopServerLiveSync();
      advanceServerSessionEpoch();
      cancelPendingRequests();
      discardPendingServerUserUpdates();
      SessionManager.destroySession();
      resetAuthenticatedServerCaches();
      // Do not call /auth/logout here: the cookie is already invalid. Wipe the
      // current user's namespace before switching to anonymous storage.
      await wipeAuthenticatedServerDataFromClient();
      state.currentUser = null;
      if (typeof resetNativeAppLockSession === 'function') resetNativeAppLockSession();
      activateAnonymousServerCollectionStorage();
      state.currentView = 'analytics';
      _resetSignedOutAddress();
      saveState();
      showNotification(
        done ? done[0] : state.language === 'ar' ? 'انتهت الجلسة' : 'Session Expired',
        done ? done[1] : state.language === 'ar' ? 'سجّل الدخول مرة أخرى للمتابعة.' : 'Please sign in again to continue.',
        done ? 'success' : 'warning'
      );
      render();
      return true;
    } finally {
      overlay.remove();
    }
  }).catch((error) => {
    console.error('[handleServerAuthExpired] Failed; forcing local sign-out:', error);
    emergencyFinishClientSignOut(true, true);
    return false;
  });
  _serverAuthExpiryInFlight = promise;
  const cleanup = () => {
    if (_serverAuthExpiryInFlight === promise) _serverAuthExpiryInFlight = null;
  };
  promise.then(cleanup, cleanup);
  return promise;
}
