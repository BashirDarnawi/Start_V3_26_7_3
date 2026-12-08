// ==========================================
// NATIVE DEVICE SERVICES
// ==========================================
// The one bridge to the iOS/Android shell; every feature has a browser fallback.

const NATIVE_SECURE_PREFIX = 'albayan_secure_v1_';
const NATIVE_PHOTO_PENDING_KEY = 'albayan_native_photo_pending';
const NATIVE_PHOTO_MAX_AGE_MS = 10 * 60 * 1000;
const NATIVE_APP_LOCK_AFTER_MS = 30 * 1000;
const NATIVE_REMINDER_LIMIT = 50;

let _nativeServicesPromise = null;
let _nativeViewportFrame = 0;
let _nativeBackgroundedAt = 0;
let _nativeWentBackground = false, _nativeNoDeviceLock = false;
let _nativeUnlockBusy = false;
// An unmet challenge; a background event (privacy overlay) never clears it.
let _nativeAuthenticationRequired = false;
let _nativeReminderTimer = null;
let _nativeReminderGeneration = 0;
let _nativeReminderWork = Promise.resolve();
let _nativeReminderSettingsWork = Promise.resolve();
// A disable wins at once, even while secure storage waits or fails; only a saved re-enable lifts it.
let _nativeReminderSchedulingSuppressed = false;
// A reminder tap that launched the app arrives before init restores the session: init opens it.
let _nativePendingReconciliationOpen = false;
let _nativePrefs = {
  ready: false,
  biometricEnabled: false,
  remindersEnabled: false,
  biometricInfo: null
};

function getCapacitorPlugin(name) {
  if (!isPackagedMobileApp()) return null;
  try { return window.Capacitor?.Plugins?.[name] || null; }
  catch (_) { return null; }
}

async function _addNativeListener(plugin, eventName, handler) {
  if (!plugin?.addListener) return null;
  try {
    return await plugin.addListener(eventName, handler);
  } catch (error) {
    if (ALBAYAN_DEBUG_MODE) console.warn(`[NativeServices] ${eventName} listener unavailable:`, error?.message || error);
    return null;
  }
}

// Raw bridge calls on purpose (vanilla JS, no ESM wrapper). ThisDeviceOnly: never to another iPhone.
async function nativeSecureGet(key) {
  const plugin = getCapacitorPlugin('SecureStorage');
  if (!plugin?.internalGetItem) return null;
  try {
    const result = await plugin.internalGetItem({
      prefixedKey: NATIVE_SECURE_PREFIX + String(key || ''),
      sync: false
    });
    if (result?.data == null || result.data === '') return null;
    return JSON.parse(result.data);
  } catch (error) {
    if (ALBAYAN_DEBUG_MODE) console.warn('[NativeSecure] Read failed:', error?.message || error);
    return null;
  }
}

async function nativeSecureSet(key, value) {
  const plugin = getCapacitorPlugin('SecureStorage');
  if (!plugin?.internalSetItem) return false;
  try {
    await plugin.internalSetItem({
      prefixedKey: NATIVE_SECURE_PREFIX + String(key || ''),
      data: JSON.stringify(value),
      sync: false,
      access: 1 // KeychainAccess.whenUnlockedThisDeviceOnly; ignored on Android.
    });
    return true;
  } catch (error) {
    console.warn('[NativeSecure] Write failed:', error?.message || error);
    return false;
  }
}

async function nativeSecureRemove(key) {
  const plugin = getCapacitorPlugin('SecureStorage');
  if (!plugin?.internalRemoveItem) return false;
  try {
    await plugin.internalRemoveItem({
      prefixedKey: NATIVE_SECURE_PREFIX + String(key || ''),
      sync: false
    });
    return true;
  } catch (_) {
    return false;
  }
}

async function openNativeBrowser(url) {
  const safeUrl = String(url || '');
  if (!/^https:\/\//i.test(safeUrl)) return false;
  const browser = getCapacitorPlugin('Browser');
  if (browser?.open) {
    try {
      await browser.open({
        url: safeUrl,
        toolbarColor: '#0f4cdb',
        presentationStyle: 'fullscreen'
      });
      return true;
    } catch (error) {
      console.warn('[NativeBrowser] Open failed:', error?.message || error);
    }
  }
  try { return !!window.open(safeUrl, '_blank', 'noopener,noreferrer'); }
  catch (_) { return false; }
}

async function closeNativeBrowser() {
  const browser = getCapacitorPlugin('Browser');
  if (!browser?.close) return;
  try { await browser.close(); } catch (_) {}
}

async function nativeHaptic(kind = 'light') {
  const haptics = getCapacitorPlugin('Haptics');
  if (!haptics) return false;
  try {
    if (kind === 'success' && haptics.notification) {
      await haptics.notification({ type: 'SUCCESS' });
    } else if (kind === 'warning' && haptics.notification) {
      await haptics.notification({ type: 'WARNING' });
    } else if (haptics.impact) {
      await haptics.impact({ style: kind === 'medium' ? 'MEDIUM' : 'LIGHT' });
    }
    return true;
  } catch (_) { return false; }
}

async function nativeWriteClipboardText(value) {
  const clipboard = getCapacitorPlugin('Clipboard');
  if (!clipboard?.write) return false;
  try {
    await clipboard.write({ string: String(value ?? '') });
    await nativeHaptic('light');
    return true;
  } catch (_) { return false; }
}

function _nativeDataUrlToFile(dataUrl, fallbackName = 'photo') {
  const match = String(dataUrl || '').match(/^data:(image\/(?:png|jpe?g|gif|webp));base64,([a-z0-9+/=]+)$/i);
  if (!match) return null;
  try {
    const binary = atob(match[2]);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    const extension = /png/i.test(match[1]) ? 'png' : /webp/i.test(match[1]) ? 'webp' : /gif/i.test(match[1]) ? 'gif' : 'jpg';
    const blob = new Blob([bytes], { type: match[1] });
    return typeof File === 'function'
      ? new File([blob], `${fallbackName}.${extension}`, { type: match[1], lastModified: Date.now() })
      : blob;
  } catch (_) { return null; }
}

async function readNativeClipboardImage() {
  const clipboard = getCapacitorPlugin('Clipboard');
  if (!clipboard?.read) return null;
  try {
    const result = await clipboard.read();
    if (!String(result?.type || '').toLowerCase().startsWith('image/')) return null;
    const file = _nativeDataUrlToFile(result.value, 'clipboard-photo');
    // iOS pastes a full-size PNG: shrink it like an upload.
    try { return (file && _nativeDataUrlToFile(await compressImageToDataUrl(file), 'clipboard-photo')) || file; } catch (_) { return file; }
  } catch (_) { return null; }
}

async function readNativeClipboardText() {
  const clipboard = getCapacitorPlugin('Clipboard');
  if (!clipboard?.read) return '';
  try {
    const result = await clipboard.read();
    if (String(result?.type || '').toLowerCase().startsWith('image/')) return '';
    return String(result?.value || '');
  } catch (_) { return ''; }
}

async function nativeShareContent({ title = 'Albayan', text = '', url = '' } = {}) {
  const share = getCapacitorPlugin('Share');
  if (share?.share) {
    try {
      await share.share({
        title: String(title || 'Albayan').slice(0, 120),
        text: String(text || '').slice(0, 8000),
        ...(url ? { url: String(url) } : {}),
        dialogTitle: String(title || 'Albayan').slice(0, 120)
      });
      await nativeHaptic('success');
      return true;
    } catch (error) {
      // Closing the native share sheet is a normal cancellation, not an error.
      if (!/cancel/i.test(String(error?.message || error))) console.warn('[NativeShare] Failed:', error?.message || error);
      return false;
    }
  }
  if (navigator?.share) {
    try {
      await navigator.share({ title, text, ...(url ? { url } : {}) });
      return true;
    } catch (_) { return false; }
  }
  return false;
}

function _nativePhotoFallbackInput(target) {
  const zone = document.querySelector(`[data-photo-paste-target="${String(target || '')}"]`);
  return zone?.querySelector('input[type="file"]') || null;
}

async function _nativeCameraResultToFile(result) {
  const inline = result?.dataUrl && _nativeDataUrlToFile(result.dataUrl, `albayan-camera-${Date.now()}`);
  if (inline) return inline;
  const source = String(result?.webPath || result?.path || '').trim();
  if (!source) return null;
  try {
    const response = await fetch(source);
    const blob = await response.blob();
    const type = blob.type || `image/${String(result?.format || 'jpeg').replace('jpg', 'jpeg')}`;
    return typeof File === 'function'
      ? new File([blob], `albayan-camera-${Date.now()}.${/png/i.test(type) ? 'png' : 'jpg'}`, { type, lastModified: Date.now() })
      : blob;
  } catch (error) {
    console.warn('[NativeCamera] Could not read photo:', error?.message || error);
    return null;
  }
}

function _nativePhotoEntityId(target) {
  if (target === 'delivery') return String(document.getElementById('delivery-complete-modal')?.dataset?.receiptId || '');
  if (target === 'ads-studio') return String(typeof _adsStudioDraft === 'object' ? _adsStudioDraft?.id || '' : '');
  return String(state.modalData?.id || '');
}

function _captureNativePhotoContext(target) {
  return {
    version: 2, target, createdAt: Date.now(), operationId: generateId('native_photo'),
    userId: String(state.currentUser?.id || ''),
    scope: String(getCollectionStorageScope() || ''),
    entityId: _nativePhotoEntityId(target),
    sessionIdentity: getServerSessionIdentity(), accessIdentity: getAuthMeIdentity(),
    pasteContext: capturePhotoPasteContext(target), requiresPending: false
  };
}

function _readNativePhotoPending() {
  try { return JSON.parse(localStorage.getItem(NATIVE_PHOTO_PENDING_KEY) || 'null'); } catch (_) { return null; }
}

function _clearNativePhotoPending(operationId) {
  try {
    if (_readNativePhotoPending()?.operationId === operationId) localStorage.removeItem(NATIVE_PHOTO_PENDING_KEY);
  } catch (_) {}
}

function _nativePhotoContextIsCurrent(context) {
  return !!context?.userId && context.userId === String(state.currentUser?.id || '')
    && context.sessionIdentity === getServerSessionIdentity()
    && context.accessIdentity === getAuthMeIdentity()
    && context.entityId === _nativePhotoEntityId(context.target)
    && context.pasteContext === capturePhotoPasteContext(context.target)
    && (!context.requiresPending || _readNativePhotoPending()?.operationId === context.operationId);
}

async function _deliverNativeCameraResult(result, target, context, attempts = 0) {
  const resolvedTarget = String(target || '');
  // An old paste-context argument is bound to the current user/form once; retries keep it.
  const guard = context?.version === 2 ? context : _captureNativePhotoContext(resolvedTarget);
  if (context != null && context?.version !== 2 && context !== guard.pasteContext) return false;
  if (!_nativePhotoContextIsCurrent(guard)) return false;
  if (typeof _photoPasteTargetIsAvailable === 'function' && !_photoPasteTargetIsAvailable(resolvedTarget)) {
    if (attempts < 40) {
      await new Promise(resolve => setTimeout(resolve, 250));
      return _deliverNativeCameraResult(result, resolvedTarget, guard, attempts + 1);
    }
    showNotification(
      state.language === 'ar' ? 'افتح النموذج مرة أخرى' : 'Open the form again',
      state.language === 'ar' ? 'عاد التطبيق من الكاميرا، لكن نموذج الصورة لم يعد مفتوحاً.' : 'Albayan returned from the camera, but the photo form is no longer open.',
      'warning'
    );
    return false;
  }
  const file = await _nativeCameraResultToFile(result);
  // The read may wait on an OS/cloud download; the user may have moved on by then.
  if (!file || !_nativePhotoContextIsCurrent(guard)) return false;
  const routed = typeof _routePastedPhotoFiles === 'function' && _routePastedPhotoFiles(resolvedTarget, [file]);
  if (routed) {
    _clearNativePhotoPending(guard.operationId);
    await nativeHaptic('success');
  }
  return !!routed;
}

async function _restoreNativeCameraResult(result, pending, attempts = 0) {
  const { target, entityId, userId, operationId } = pending || {};
  const wait = () => new Promise(resolve => setTimeout(resolve, 250));
  const shown = () => _photoPasteTargetIsAvailable(target) && _nativePhotoEntityId(target) === entityId;
  const drop = () => { // no form for the photo: only its owner is told
    _clearNativePhotoPending(operationId);
    const ar = state.language === 'ar';
    if (String(state.currentUser?.id || '') === userId) showNotification(ar ? 'التقط الصورة مرة أخرى' : 'Take the photo again',
      ar ? 'أغلق أندرويد تطبيق البيان أثناء فتح الكاميرا.' : 'Android closed Albayan while the camera was open.', 'warning');
    return false;
  };
  // A restored WebView: while the photo is fresh, wait for its owner's started, unlocked, loaded app.
  for (;;) {
    const age = Date.now() - Number(pending?.createdAt), currentId = String(state.currentUser?.id || '');
    if (pending?.version !== 2 || !operationId || !userId || !(age >= 0)
        || _readNativePhotoPending()?.operationId !== operationId || (currentId && currentId !== userId)) return false;
    if (age > NATIVE_PHOTO_MAX_AGE_MS) return drop();
    if (currentId && window.__albayanInitSettled === true && !_nativeAuthenticationRequired && !_serverLiveSync.startupLoadPending) break;
    await wait();
  }
  if (String(getCollectionStorageScope() || '') !== pending.scope) return false;
  if (!entityId) return drop();
  if (!shown()) {
    // Reopen the saved record's form (its own checks run), never over another open form.
    const reopen = target === 'delivery' ? openReceiptDeliveryCompletionModal : MODAL_URL_HANDLERS[target]?.open;
    if (!reopen || state.activeModal || getTopMobileSurface()) return drop();
    try { await reopen(entityId); } catch (_) {}
    while (!shown() && attempts++ < 40) await wait();
    if (!shown()) return drop();
  }
  const guard = _captureNativePhotoContext(target);
  guard.operationId = operationId;
  guard.requiresPending = true;
  return _deliverNativeCameraResult(result, target, guard);
}

async function takeNativePhoto(requestedTarget = '') {
  const target = typeof resolvePhotoPasteTarget === 'function'
    ? resolvePhotoPasteTarget(document.activeElement, requestedTarget)
    : String(requestedTarget || '');
  if (!target) return false;
  const camera = getCapacitorPlugin('Camera');
  if (!camera?.getPhoto) {
    const input = _nativePhotoFallbackInput(target);
    input?.click?.();
    return !!input;
  }
  if (target === 'delivery' && typeof _flushDeliveryCompletionDraftNow === 'function') {
    _flushDeliveryCompletionDraftNow();
  }
  const context = _captureNativePhotoContext(target);
  if (!context.userId) return false;
  try {
    // Persist only stable identifiers, never the DOM/draft object or photo data.
    const { version, createdAt, operationId, userId, scope, entityId } = context;
    localStorage.setItem(NATIVE_PHOTO_PENDING_KEY, JSON.stringify({ version, target, createdAt, operationId, userId, scope, entityId }));
    context.requiresPending = true;
  } catch (_) {}
  try {
    const result = await camera.getPhoto({
      quality: 88,
      width: 1600,
      height: 1600,
      allowEditing: false,
      // Android kept each 'uri' capture on the phone; with 'dataUrl' the plugin deletes it.
      resultType: Platform.isAndroid ? 'dataUrl' : 'uri',
      source: 'CAMERA',
      direction: 'REAR',
      saveToGallery: false,
      correctOrientation: true,
      presentationStyle: 'fullscreen'
    });
    return await _deliverNativeCameraResult(result, target, context);
  } catch (error) {
    if (!/cancel/i.test(String(error?.message || error))) {
      showNotification(
        state.language === 'ar' ? 'تعذّر فتح الكاميرا' : 'Camera unavailable',
        state.language === 'ar' ? 'تحقق من إذن الكاميرا ثم حاول مرة أخرى.' : 'Check the camera permission and try again.',
        'error'
      );
    }
    return false;
  }
}

function _updateVisualViewportVariables() {
  _nativeViewportFrame = 0;
  const viewport = window.visualViewport;
  const height = Math.max(1, Math.round(viewport?.height || window.innerHeight || 1));
  const width = Math.max(1, Math.round(viewport?.width || window.innerWidth || 1));
  const top = Math.max(0, Math.round(viewport?.offsetTop || 0));
  document.documentElement.style.setProperty('--app-visual-height', `${height}px`);
  document.documentElement.style.setProperty('--app-visual-width', `${width}px`);
  document.documentElement.style.setProperty('--app-visual-offset-top', `${top}px`);
  // Relative only: a 360 px floor took a phone held sideways for an open keyboard (no bottom nav).
  const keyboardLikelyOpen = height < (window.innerHeight || height) * 0.72;
  document.body.classList.toggle('keyboard-open', keyboardLikelyOpen || document.body.classList.contains('native-keyboard-open'));
}

function queueVisualViewportUpdate() {
  if (_nativeViewportFrame) return;
  _nativeViewportFrame = requestAnimationFrame(_updateVisualViewportVariables);
}

function setupAdaptiveViewport() {
  queueVisualViewportUpdate();
  window.addEventListener('resize', queueVisualViewportUpdate, { passive: true });
  window.addEventListener('orientationchange', queueVisualViewportUpdate, { passive: true });
  window.visualViewport?.addEventListener('resize', queueVisualViewportUpdate, { passive: true });
  window.visualViewport?.addEventListener('scroll', queueVisualViewportUpdate, { passive: true });
}

function _setNativeKeyboardOpen(open, keyboardHeight = 0) {
  document.body.classList.toggle('native-keyboard-open', open === true);
  document.body.classList.toggle('keyboard-open', open === true);
  document.documentElement.style.setProperty('--app-keyboard-height', `${Math.max(0, Number(keyboardHeight) || 0)}px`);
  queueVisualViewportUpdate();
}

async function getNativeBiometricInfo(refresh = false) {
  if (_nativePrefs.biometricInfo && !refresh) return _nativePrefs.biometricInfo;
  const biometric = getCapacitorPlugin('BiometricAuthNative');
  if (!biometric?.checkBiometry) return null;
  try {
    _nativePrefs.biometricInfo = await biometric.checkBiometry();
    return _nativePrefs.biometricInfo;
  } catch (_) { return null; }
}

// iOS: the Face ID sheet's resign/become-active reach appStateChange; while this is set they are
// not a background/return (a cancelled prompt re-opened forever; slow unlocks prompted twice).
let _nativePromptOpen = false;
// Android: the app really left (Home) behind an open prompt. The event is not acted on while the
// prompt is open; a failed prompt applies it afterwards, so a long absence still locks.
let _nativeAwayBehindPromptAt = 0, _nativeLockAfterPrompt = false;

function _noteNativeStateBehindPrompt(isActive) {
  if (!Platform.isAndroid) return; // iOS: the sheet's own deactivation; 'pause' records a real background
  if (!isActive) { _nativeAwayBehindPromptAt = Date.now(); return; }
  if (_nativeAwayBehindPromptAt && Date.now() - _nativeAwayBehindPromptAt >= NATIVE_APP_LOCK_AFTER_MS) _nativeLockAfterPrompt = true;
  _nativeAwayBehindPromptAt = 0;
}

function _applyNativeAwayBehindPrompt(authenticated) {
  const awayAt = _nativeAwayBehindPromptAt, lockNow = _nativeLockAfterPrompt;
  _nativeAwayBehindPromptAt = 0;
  _nativeLockAfterPrompt = false;
  // A passed prompt just proved the owner; an unlock prompt already has its lock screen drawn.
  if (authenticated || _nativeAuthenticationRequired || (!awayAt && !lockNow)) return;
  if (lockNow) {
    // Back after a long absence while the prompt was still open: the return was not acted on.
    if (_nativePrefs.biometricEnabled && state?.currentUser) _nativeAuthenticationRequired = true;
  } else {
    // Still away: the return event decides between a quick return and a lock, as for any background.
    _nativeBackgroundedAt = awayAt;
    _nativeWentBackground = true;
  }
  renderNativeAppLock();
}

async function authenticateNativeDevice(reason = '') {
  const biometric = getCapacitorPlugin('BiometricAuthNative');
  if (!biometric?.internalAuthenticate) return false;
  const info = await getNativeBiometricInfo(true);
  if ((_nativeNoDeviceLock = !info?.isAvailable && !info?.deviceIsSecure)) return false;
  _nativePromptOpen = true;
  let authenticated = false;
  try {
    await biometric.internalAuthenticate({
      reason: reason || (state.language === 'ar' ? 'افتح تطبيق البيان' : 'Unlock Albayan'),
      cancelTitle: state.language === 'ar' ? 'إلغاء' : 'Cancel',
      allowDeviceCredential: true,
      iosFallbackTitle: state.language === 'ar' ? 'استخدم رمز الجهاز' : 'Use device passcode',
      androidTitle: state.language === 'ar' ? 'افتح البيان' : 'Unlock Albayan',
      androidSubtitle: state.language === 'ar' ? 'استخدم البصمة أو رمز الجهاز' : 'Use biometrics or your device credential',
      androidConfirmationRequired: false,
      androidBiometryStrength: 1 // strong: a photo-spoofable face class must not open the workspace
    });
    return (authenticated = true);
  } catch (error) {
    if (!/cancel|systemCancel|appCancel/i.test(String(error?.code || error?.message || error))) {
      console.warn('[NativeSecurity] Authentication failed:', error?.code || error?.message || error);
    }
    return false;
  } finally {
    _nativePromptOpen = false;
    _applyNativeAwayBehindPrompt(authenticated);
  }
}

function renderNativeAppLock() {
  if (!isPackagedMobileApp() || !_nativePrefs.biometricEnabled || !state?.currentUser) return;
  let lock = document.getElementById('native-app-lock');
  if (!lock) {
    lock = document.createElement('section');
    lock.id = 'native-app-lock';
    lock.className = 'native-app-lock';
    lock.setAttribute('role', 'dialog');
    lock.setAttribute('aria-modal', 'true');
    document.body.appendChild(lock);
  }
  const isAr = state.language === 'ar';
  lock.setAttribute('dir', isAr ? 'rtl' : 'ltr');
  lock.innerHTML = `
    <div class="native-app-lock-card">
      <div class="native-app-lock-icon"><i data-lucide="scan-face" class="h-9 w-9"></i></div>
      <h1>${isAr ? 'البيان مقفل' : 'Albayan is locked'}</h1>
      <p>${_nativeNoDeviceLock ? (isAr ? 'لا قفل شاشة للهاتف: أعد ضبطه أو سجّل الخروج.' : 'No screen lock on this phone: set one again or sign out.') : isAr ? 'استخدم البصمة أو Face ID أو رمز قفل الهاتف لحماية بيانات العمل.' : 'Use biometrics or your phone passcode to protect business data.'}</p>
      <button type="button" onclick="unlockNativeApp()" class="native-app-lock-button" ${_nativeUnlockBusy ? 'disabled' : ''}>
        ${_nativeUnlockBusy ? (isAr ? 'جارٍ التحقق...' : 'Checking...') : (isAr ? 'فتح التطبيق' : 'Unlock app')}
      </button>
      ${_nativeNoDeviceLock ? `<button type="button" onclick="nativeLockSignOut()" class="native-app-lock-button">${t('logout')}</button>` : ''}
    </div>`;
  try { IconQueue.schedule(lock); } catch (_) {}
  document.body.classList.add('native-app-locked');
}

function removeNativeAppLock() {
  document.getElementById('native-app-lock')?.remove();
  document.body.classList.remove('native-app-locked');
}

// After any sign-out: a login form needs no lock, and no challenge (or tap) outlives the user.
function resetNativeAppLockSession() {
  _nativeAuthenticationRequired = _nativePendingReconciliationOpen = false;
  removeNativeAppLock();
}

async function nativeLockSignOut() {
  await nativeSecureSet('biometric_lock_enabled', false);
  _nativePrefs.biometricEnabled = _nativeAuthenticationRequired = false;
  await handleLogout();
  removeNativeAppLock();
}

async function unlockNativeApp() {
  if (_nativeUnlockBusy) return false;
  _nativeAuthenticationRequired = true;
  _nativeUnlockBusy = true;
  renderNativeAppLock();
  const ok = await authenticateNativeDevice();
  _nativeUnlockBusy = false;
  if (ok) {
    _nativeAuthenticationRequired = false;
    removeNativeAppLock();
    await nativeHaptic('success');
  } else {
    renderNativeAppLock();
  }
  return ok;
}

async function setNativeBiometricLockEnabled(enabled) {
  if (!isPackagedMobileApp()) return false;
  const next = enabled === true;
  if (next) {
    const info = await getNativeBiometricInfo(true);
    if (!info?.isAvailable && !info?.deviceIsSecure) {
      showNotification(
        state.language === 'ar' ? 'حماية الهاتف غير جاهزة' : 'Device protection unavailable',
        state.language === 'ar' ? 'فعّل بصمة أو Face ID أو رمز قفل للهاتف أولاً.' : 'Set up biometrics or a phone passcode first.',
        'warning'
      );
      return false;
    }
    if (!(await authenticateNativeDevice(state.language === 'ar' ? 'فعّل حماية البيان' : 'Enable Albayan protection'))) return false;
  } else if (_nativePrefs.biometricEnabled) {
    if (!(await authenticateNativeDevice(state.language === 'ar' ? 'أوقف حماية البيان' : 'Disable Albayan protection'))) return false;
  }
  const saved = await nativeSecureSet('biometric_lock_enabled', next);
  if (!saved) return false;
  _nativePrefs.biometricEnabled = next;
  if (!next) {
    _nativeAuthenticationRequired = false;
    removeNativeAppLock();
  }
  if (['settings', 'more'].includes(state.currentView)) render();
  showNotification(
    state.language === 'ar' ? 'تم تحديث حماية الجهاز' : 'Device protection updated',
    next
      ? (state.language === 'ar' ? 'سيُقفل البيان عند مغادرة التطبيق.' : 'Albayan will lock after you leave the app.')
      : (state.language === 'ar' ? 'تم إيقاف قفل التطبيق على هذا الجهاز.' : 'App lock is off on this device.'),
    'success'
  );
  return true;
}

function nativeSecuritySettingsStatus() {
  return {
    isNative: isPackagedMobileApp(),
    ready: _nativePrefs.ready,
    biometricEnabled: _nativePrefs.biometricEnabled,
    remindersEnabled: _nativePrefs.remindersEnabled,
    biometricAvailable: !!(_nativePrefs.biometricInfo?.isAvailable || _nativePrefs.biometricInfo?.deviceIsSecure)
  };
}

function _nativeReminderId(adId) {
  const value = String(adId || '');
  let hash = 2166136261;
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return 100000 + (Math.abs(hash >>> 0) % 1900000000);
}

function _captureNativeReminderContext() {
  return { generation: _nativeReminderGeneration, identity: getAuthMeIdentity() };
}

function _nativeReminderContextIsCurrent(context) {
  return context.generation === _nativeReminderGeneration && context.identity === getAuthMeIdentity();
}

function _enqueueNativeReminderWork(work) {
  const operation = _nativeReminderWork.then(work, work);
  _nativeReminderWork = operation.catch(() => false);
  return operation;
}

async function _cancelNativeReconciliationReminders() {
  const notifications = getCapacitorPlugin('LocalNotifications');
  if (!notifications?.getPending || !notifications?.cancel) return false;
  try {
    const pending = await notifications.getPending();
    const old = (pending?.notifications || []).filter(note => note?.extra?.albayanType === 'reconciliation');
    if (old.length) await notifications.cancel({ notifications: old.map(note => ({ id: note.id })) });
    return true;
  } catch (_) { return false; }
}

function resetNativeReminderSession() {
  _nativeReminderGeneration++;
  clearTimeout(_nativeReminderTimer);
  _nativeReminderTimer = null;
  // Queued after any OS schedule in flight: a late reply must not restore the old user's reminders.
  return _enqueueNativeReminderWork(_cancelNativeReconciliationReminders);
}

function syncNativeReconciliationReminders() {
  const context = _captureNativeReminderContext();
  return _enqueueNativeReminderWork(() => _syncNativeReconciliationRemindersOnce(context));
}

async function _syncNativeReconciliationRemindersOnce(context) {
  const isCurrent = () => _nativeReminderContextIsCurrent(context) && !_nativeReminderSchedulingSuppressed && _nativePrefs.remindersEnabled && !!state?.currentUser;
  if (!isCurrent()) return false;
  if (!isPackagedMobileApp() || !_nativePrefs.remindersEnabled || !state?.currentUser) return false;
  const notifications = getCapacitorPlugin('LocalNotifications');
  if (!notifications?.schedule || !notifications?.getPending) return false;
  const now = new Date();
  const candidates = (Array.isArray(state.ads) ? state.ads : [])
    .filter(ad => typeof getAdReconciliationAvailableDay === 'function' && isAdReconciliationEligible(ad))
    .map(ad => { const at = getAdReconciliationAvailableDay(ad); if (at instanceof Date) at.setHours(9, 0, 0, 0); return { ad, at }; })
    .filter(item => item.at instanceof Date && Number.isFinite(item.at.getTime()) && item.at.getTime() > now.getTime())
    .sort((a, b) => a.at - b.at)
    .slice(0, NATIVE_REMINDER_LIMIT);
  const desired = new Map();
  for (const item of candidates) {
    const at = new Date(item.at);
    at.setHours(9, 0, 0, 0);
    if (at.getTime() <= now.getTime()) at.setTime(now.getTime() + 60 * 1000);
    const id = _nativeReminderId(item.ad.id);
    desired.set(id, {
      id,
      title: state.language === 'ar' ? 'إعلان يحتاج تسوية' : 'Ad ready for reconciliation',
      body: state.language === 'ar' ? 'أدخل المصروف الفعلي وأرجع المتبقي للعميل.' : 'Enter the actual spend and return any remainder to the customer.',
      schedule: { at, allowWhileIdle: true },
      sound: 'default',  // iOS: the config-level sound applies to Android only
      extra: { albayanType: 'reconciliation', adId: String(item.ad.id) }
    });
  }
  try {
    const pending = await notifications.getPending();
    if (!isCurrent()) return false;
    const old = (pending?.notifications || []).filter(note => note?.extra?.albayanType === 'reconciliation');
    if (old.length && notifications.cancel) await notifications.cancel({ notifications: old.map(note => ({ id: note.id })) });
    if (!isCurrent()) return false;
    if (desired.size) await notifications.schedule({ notifications: Array.from(desired.values()) });
    if (!isCurrent()) {
      // Serialized: no newer schedule reused these ids; undo one finished after disable/logout.
      if (desired.size && notifications.cancel) await notifications.cancel({ notifications: Array.from(desired.keys(), id => ({ id })) });
      return false;
    }
    return true;
  } catch (error) {
    console.warn('[NativeNotifications] Sync failed:', error?.message || error);
    return false;
  }
}

function queueNativeReminderSync() {
  if (!isPackagedMobileApp() || !_nativePrefs.remindersEnabled || _nativeReminderSchedulingSuppressed) return;
  clearTimeout(_nativeReminderTimer);
  _nativeReminderTimer = setTimeout(() => syncNativeReconciliationReminders(), 900);
}

function setNativeRemindersEnabled(enabled) {
  // Invalidate now, even while an earlier toggle's OS call is pending; preference writes stay in order.
  _nativeReminderGeneration++;
  clearTimeout(_nativeReminderTimer);
  _nativeReminderTimer = null;
  if (enabled !== true) {
    _nativeReminderSchedulingSuppressed = true;
    // Cancel without waiting for secure storage (still after any schedule in flight).
    if (isPackagedMobileApp()) _enqueueNativeReminderWork(_cancelNativeReconciliationReminders);
  }
  const context = _captureNativeReminderContext();
  const operation = _nativeReminderSettingsWork.then(() => _setNativeRemindersEnabledOnce(enabled, context));
  _nativeReminderSettingsWork = operation.catch(() => false);
  return operation;
}

async function _setNativeRemindersEnabledOnce(enabled, context) {
  if (!_nativeReminderContextIsCurrent(context)) return false;
  if (!isPackagedMobileApp()) return false;
  const notifications = getCapacitorPlugin('LocalNotifications');
  if (!notifications) return false;
  const next = enabled === true;
  if (next) {
    try {
      let permission = await notifications.checkPermissions();
      if (!_nativeReminderContextIsCurrent(context)) return false;
      if (permission?.display !== 'granted') permission = await notifications.requestPermissions();
      if (!_nativeReminderContextIsCurrent(context)) return false;
      if (permission?.display !== 'granted') {
        showNotification(
          state.language === 'ar' ? 'الإشعارات غير مسموحة' : 'Notifications not allowed',
          state.language === 'ar' ? 'اسمح بالإشعارات من إعدادات الهاتف ثم حاول مرة أخرى.' : 'Allow notifications in your phone settings, then try again.',
          'warning'
        );
        return false;
      }
    } catch (_) { return false; }
  }
  const saved = await nativeSecureSet('reconciliation_reminders_enabled', next);
  if (!_nativeReminderContextIsCurrent(context)) return false;
  if (!saved) {
    showNotification(
      state.language === 'ar' ? 'تعذّر حفظ إعداد التذكيرات' : 'Could not save reminder setting',
      // By what was asked: after a saved turn-off the flag is still set, but a failed turn-on is no session pause.
      !next
        ? (state.language === 'ar' ? 'التذكيرات متوقفة لهذه الجلسة فقط. حاول إيقافها مرة أخرى لحفظ اختيارك.' : 'Reminders are paused for this session only. Try turning them off again to save your choice.')
        : (state.language === 'ar' ? 'لم يتغير الإعداد المحفوظ. حاول مرة أخرى.' : 'The saved setting has not changed. Please try again.'),
      'warning'
    );
    if (['settings', 'more'].includes(state.currentView)) render();
    return false;
  }
  _nativePrefs.remindersEnabled = next;
  if (next) {
    _nativeReminderSchedulingSuppressed = false;
    queueNativeReminderSync();
  }
  else await _enqueueNativeReminderWork(_cancelNativeReconciliationReminders);
  if (!_nativeReminderContextIsCurrent(context)) return false;
  if (['settings', 'more'].includes(state.currentView)) render();
  return true;
}

async function syncNativeSystemBarsTheme() {
  const bars = getCapacitorPlugin('SystemBars');
  if (!bars?.setStyle) return;
  const dark = document.documentElement.classList.contains('dark');
  try { await bars.setStyle({ style: dark ? 'DARK' : 'LIGHT' }); } catch (_) {}
}

async function initializeNativeSessionProtection() {
  await setupNativeServices();
  let unlocked = true;
  if (!isPackagedMobileApp() || !state?.currentUser || !_nativePrefs.biometricEnabled) {
    _nativeAuthenticationRequired = false;
    removeNativeAppLock();
  } else {
    renderNativeAppLock();
    unlocked = await unlockNativeApp();
  }
  queueNativeReminderSync();
  const open = _nativePendingReconciliationOpen && unlocked && state?.currentUser;
  _nativePendingReconciliationOpen = false;
  if (open) try { navigateToInternal('reconciliation'); } catch (_) {}
  return unlocked;
}

async function setupNativeServices() {
  if (_nativeServicesPromise) return _nativeServicesPromise;
  _nativeServicesPromise = (async () => {
    setupAdaptiveViewport();
    if (!isPackagedMobileApp()) {
      _nativePrefs.ready = true;
      return;
    }

    // Independent native reads run together: the login page waits for this block.
    const [biometricEnabled, remindersEnabled] = await Promise.all([
      nativeSecureGet('biometric_lock_enabled'),
      nativeSecureGet('reconciliation_reminders_enabled'),
      (typeof hydrateAppLoginPendingFromSecureStorage === 'function') ? hydrateAppLoginPendingFromSecureStorage() : Promise.resolve(),
      getNativeBiometricInfo(true)
    ]);
    _nativePrefs.biometricEnabled = biometricEnabled === true;
    _nativePrefs.remindersEnabled = remindersEnabled === true;
    _nativePrefs.ready = true;
    if (_nativePrefs.biometricEnabled) {
      _nativeAuthenticationRequired = true;
      renderNativeAppLock();
    }

    const keyboard = getCapacitorPlugin('Keyboard');
    await _addNativeListener(keyboard, 'keyboardWillShow', event => _setNativeKeyboardOpen(true, event?.keyboardHeight));
    await _addNativeListener(keyboard, 'keyboardWillHide', () => _setNativeKeyboardOpen(false, 0));

    const network = getCapacitorPlugin('Network');
    await _addNativeListener(network, 'networkStatusChange', status => {
      if (!status?.connected) showMobileConnectivityNotice({ serverReachable: false });
      else retryMobileConnection().catch(() => showMobileConnectivityNotice({ serverReachable: false }));
    });

    const app = getCapacitorAppPlugin();
    await _addNativeListener(app, 'appStateChange', event => {
      // The system sheet's own deactivation is not a background; a real one is kept for after the prompt.
      if (_nativePromptOpen) return _noteNativeStateBehindPrompt(!!event?.isActive);
      if (!event?.isActive) {
        _nativeBackgroundedAt = Date.now();
        _nativeWentBackground = true;
        if (_nativePrefs.biometricEnabled && state?.currentUser) renderNativeAppLock();
        return;
      }
      if (!_nativeWentBackground) return queueNativeReminderSync(); // Android: a closing prompt resumes too
      _nativeWentBackground = false;
      const protectedSession = _nativePrefs.biometricEnabled && state?.currentUser;
      if (protectedSession && (_nativeAuthenticationRequired || Date.now() - _nativeBackgroundedAt >= NATIVE_APP_LOCK_AFTER_MS)) {
        _nativeAuthenticationRequired = true;
        renderNativeAppLock();
        unlockNativeApp();
      } else {
        // A quick return needs no biometrics: only the snapshot's privacy overlay goes.
        removeNativeAppLock();
      }
      queueNativeReminderSync();
    });
    // iOS: a real background behind an open sheet is recorded here ('pause' never fires for the sheet).
    if (Platform.isIOS) await _addNativeListener(app, 'pause', () => {
      _nativeBackgroundedAt = Date.now();
      _nativeWentBackground = true;
      if (_nativePrefs.biometricEnabled && state?.currentUser) renderNativeAppLock();
    });
    await _addNativeListener(app, 'appRestoredResult', event => {
      if (event?.pluginId !== 'Camera' || event?.methodName !== 'getPhoto' || !event?.data) return;
      let pending = null;
      try { pending = JSON.parse(localStorage.getItem(NATIVE_PHOTO_PENDING_KEY) || 'null'); } catch (_) {}
      if (pending?.target) _restoreNativeCameraResult(event.data, pending).catch(() => {});
    });

    const notifications = getCapacitorPlugin('LocalNotifications');
    await _addNativeListener(notifications, 'localNotificationActionPerformed', async action => {
      if (action?.notification?.extra?.albayanType !== 'reconciliation') return;
      if (window.__albayanInitSettled !== true || !state?.currentUser) { _nativePendingReconciliationOpen = true; return; }
      if (_nativePrefs.biometricEnabled && state?.currentUser) await unlockNativeApp();
      if (state?.currentUser && typeof navigateToInternal === 'function') navigateToInternal('reconciliation');
    });

    const browser = getCapacitorPlugin('Browser');
    await _addNativeListener(browser, 'browserFinished', () => {
      // Keep the PKCE request: the login may still return through a deep link.
      try { if (typeof render === 'function') render(); } catch (_) {}
    });
    await syncNativeSystemBarsTheme();
  })().catch(error => {
    console.warn('[NativeServices] Setup failed:', error?.message || error);
    _nativePrefs.ready = true;
  });
  return _nativeServicesPromise;
}
