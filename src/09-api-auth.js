// ==========================================
// AUTHENTICATION
// ==========================================

// ==========================================
// SERVER API (Always‑Online Multi‑User Mode)
// ==========================================

// Production server used by the packaged Capacitor (iOS/Android) apps.
// The web app is unaffected: it always talks to the origin it was loaded from.
// For testing a different server on a device, set the override once from the
// WebView console/settings: localStorage.setItem('albayan_server_url', 'https://staging.example.com')
const MOBILE_SERVER_URL = 'https://albayanhub.com';

/** @type {AlbayanServerApiConfig} */
const SERVER_API = {
  // http/https covers the web + Android WebView (https://localhost); the
  // Platform check additionally covers iOS, whose WebView origin is
  // capacitor://localhost and would otherwise disable server mode entirely.
  enabledByDefault: window.location.protocol === 'http:' || window.location.protocol === 'https:' || Platform.isCapacitor,
  requestTimeoutMs: 15000, // 15s for better reliability on slow connections
  // Live sync: automatically refresh changes from other users in server mode (no manual refresh).
  liveSyncEnabled: true,
  // Read ONCE when src/10-live-sync.js creates its setInterval (hidden tabs skip ticks and catch up on
  // visibilitychange): failure backoff lives in that loop; a getter here is never re-read.
  liveSyncIntervalMs: 3000, // 3 seconds for faster real-time sync between devices
  usersSyncIntervalMs: 30000, // 30 seconds for users list
  // IMPORTANT: Keep this modest to avoid huge responses that can OOM-kill small ECS tasks.
  // Smaller page size = faster individual responses, better progress feedback.
  pageSize: 300, // Smaller batches for faster loading
  // Parallel loading for faster initial load
  initialLoadConcurrency: 3 // Load 3 collections at once during initial load
};

function isServerModeEnabled() {
  return !!state.serverMode;
}

function setServerModeOverride(mode) {
  // mode: 'auto' | 'local' | 'server'
  const m = (mode === 'auto' || mode === 'local' || mode === 'server') ? mode : 'auto';
  state.serverModeOverride = m;
  saveState();
  // Reload to re-run init() with correct mode + data sources
  window.location.reload();
}

// Packaged apps: an <img> is a cross-site WebView load without the session
// cookie, so protected images go through Capacitor's native GET interceptor
// (same-origin URL, native cookie jar). The web keeps the direct URL.
function protectedImageUrl(path) {
  const url = `${getServerBaseUrl()}${path}`;
  if (!(typeof Platform !== 'undefined' && Platform.isCapacitor)) return url;
  let origin = '';
  try { origin = (window.Capacitor && typeof window.Capacitor.getServerUrl === 'function' && window.Capacitor.getServerUrl()) || window.location.origin; } catch (_) {}
  if (!origin) return url;
  return `${origin}/_capacitor_http_interceptor_?u=${encodeURIComponent(url)}`;
}

function getServerBaseUrl() {
  const base = (state.serverBaseUrl || '').trim();
  if (base) return base.replace(/\/+$/, '');
  // Packaged mobile apps have no same-origin backend (their origin is the
  // app bundle itself), so they must target a real server URL.
  if (Platform.isCapacitor) {
    try {
      const override = (localStorage.getItem('albayan_server_url') || '').trim();
      if (/^https:\/\/[^\s]+$/i.test(override)) return override.replace(/\/+$/, '');
    } catch (_) { /* storage unavailable — fall through to default */ }
    return MOBILE_SERVER_URL;
  }
  return '';
}

// ==========================================
// REQUEST TRACING (Client → Server)
// ==========================================
// Generate a per-request ID so we can correlate client errors with CloudWatch logs on ECS.
const _clientTrace = (() => {
  const randHex = (nBytes) => {
    try {
      const b = new Uint8Array(nBytes);
      crypto.getRandomValues(b);
      return Array.from(b, x => x.toString(16).padStart(2, '0')).join('');
    } catch {
      return Math.random().toString(16).slice(2);
    }
  };
  return {
    pageId: `${Date.now().toString(36)}-${randHex(4)}`.slice(0, 24),
    seq: 0
  };
})();

function newRequestId() {
  _clientTrace.seq += 1;
  // Format: <pageId>-<seq>
  return `${_clientTrace.pageId}-${_clientTrace.seq.toString(36)}`.slice(0, 64);
}

async function apiFetch(path, { method = 'GET', body, headers = {}, navigationAbort = true } = {}, { timeoutMs } = {}) {
  const url = `${getServerBaseUrl()}${path}`;
  const controller = new AbortController();
  const effectiveTimeout = timeoutMs ?? SERVER_API.requestTimeoutMs;
  const t = setTimeout(() => controller.abort(), effectiveTimeout);
  let _navSignal = null;
  const _onNavAbort = () => controller.abort();
  // #region agent log
  const _fetchStart = Date.now();
  // #endregion
  try {
    const requestId = headers['X-Request-ID'] || headers['x-request-id'] || newRequestId();
    const opts = {
      method,
      credentials: 'include',
      headers: {
        ...headers,
        'X-Request-ID': requestId,
        'X-Client-Platform': (typeof Platform !== 'undefined' && Platform.platform) ? String(Platform.platform) : 'web',
        // Reads and writes name the account this tab believes it is: 401 when another tab switched accounts.
        ...(typeof state !== 'undefined' && state.currentUser?.id && !/^\/api\/auth\/(login|logout|setup-admin|app-login\/exchange)$/.test(path) ? { 'X-Albayan-User': String(state.currentUser.id) } : {})
      },
      signal: controller.signal
    };
    // From beforeunload on, WebKit refuses every request this document starts
    // and logs it as a page error: end a read the way a navigation-cancelled
    // read ends, without calling fetch.
    if (method === 'GET' && _documentLeaving) {
      throw new DOMException('The page is leaving', 'AbortError');
    }
    // Navigation aborts READS only: an aborted write is retried, and a retry
    // of a committed write reads as a false conflict or a "failed" delete.
    try {
      const navSignal = (method === 'GET' && typeof getNavigationSignal === 'function') ? getNavigationSignal() : null;
      if (navSignal && navigationAbort !== false) {
        if (navSignal.aborted) controller.abort();
        // Removed when the request settles (the signal is shared by every read).
        _navSignal = navSignal;
        navSignal.addEventListener('abort', _onNavAbort, { once: true });
      }
    } catch (_) {}
    if (body !== undefined) {
      opts.headers['Content-Type'] = 'application/json';
      opts.body = JSON.stringify(body);
    }
    const resp = await _nativeAwareFetch(url, opts, body, controller, effectiveTimeout);
    try { resp.albayanRequestId = requestId; } catch (_) {}
    // fetch() settles at the headers: read the body here, while the timer and the navigation abort
    // can still cancel it (a body stalled after the headers never ended and froze live sync).
    if (resp && typeof resp.text === 'function' && resp.bodyUsed !== true) {
      // A write whose headers arrived was answered by the server: never re-sent (as in the packaged app).
      const bodyText = await resp.text().catch(e => {
        if (method !== 'GET') { try { e.noRetry = true; } catch (_) {} }
        throw e;
      });
      resp.text = async () => bodyText;
      resp.json = async () => JSON.parse(bodyText);
    }
    // #region agent log
    if (ALBAYAN_DEBUG_MODE && typeof window.__albayanDebugEmit === 'function' && path.includes('/collections/')) {
      window.__albayanDebugEmit('H2', 'script.js:apiFetch:response', 'API response received', {
        path: path.slice(0, 100),
        method,
        durationMs: Date.now() - _fetchStart,
        status: resp.status,
        ok: resp.ok,
        timeoutMs: effectiveTimeout,
        requestId: resp.headers.get('X-Request-ID') || requestId
      });
    }
    // #endregion
    return resp;
  } catch (e) {
    // #region agent log
    const isAbort = e?.name === 'AbortError';
    if (ALBAYAN_DEBUG_MODE && typeof window.__albayanDebugEmit === 'function') {
      window.__albayanDebugEmit('H3', 'script.js:apiFetch:error', 'API fetch error', {
        path: path.slice(0, 100),
        method,
        durationMs: Date.now() - _fetchStart,
        error: e?.message || 'unknown',
        name: e?.name || 'Error',
        isTimeout: isAbort,
        timeoutMs: effectiveTimeout
      });
    }
    // #endregion
    throw e;
  } finally {
    clearTimeout(t);
    try { if (_navSignal) _navSignal.removeEventListener('abort', _onNavAbort); } catch (_) {}
  }
}

// Packaged apps: the patched fetch() ignores aborts and timeouts on writes (native 600 s: a stalled
// save never ended), so writes call the plugin directly, wrapped as a Response. GETs keep fetch.
async function _nativeAwareFetch(url, opts, body, controller, timeoutMs) {
  const plugin = (typeof Platform !== 'undefined' && Platform.isCapacitor && opts.method !== 'GET')
    ? (window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.CapacitorHttp)
    : null;
  if (!plugin || typeof plugin.request !== 'function') return fetch(url, opts);
  if (controller.signal.aborted) throw new DOMException('The request was aborted', 'AbortError');
  const abortPromise = new Promise((_, reject) => {
    // The native task cannot be cancelled and may still commit: noRetry stops withRetry from sending the
    // body twice. No HTTP status: a fake one (499) read as a refusal ('Not allowed'), not a lost answer.
    controller.signal.addEventListener('abort', () => reject(Object.assign(new DOMException('The request timed out', 'AbortError'), { noRetry: true })), { once: true });
  });
  // The plugin's own failure (native timeout, lost connection) reads as the browser's 'Load failed'.
  const request = plugin.request({
    url,
    method: opts.method,
    headers: opts.headers,
    ...(body !== undefined ? { data: body, dataType: 'json' } : {}),
    connectTimeout: Math.max(1000, timeoutMs - 1000),
    readTimeout: Math.max(1000, timeoutMs - 1000),
    responseType: 'text'
  }).catch(e => {
    if (e && e.status) throw e;
    throw Object.assign(new TypeError('Load failed'), { nativeMessage: String(e?.message || ''), code: e?.code });
  });
  const native = await Promise.race([request, abortPromise]);
  const status = Number(native?.status) || 0;
  const raw = native?.data;
  const text = raw == null ? '' : (typeof raw === 'string' ? raw : JSON.stringify(raw));
  const headers = new Headers();
  try { for (const [key, value] of Object.entries(native?.headers || {})) headers.set(key, String(value)); } catch (_) {}
  const bodyAllowed = !(status === 204 || status === 205 || status === 304 || status < 200);
  return new Response(bodyAllowed ? text : null, { status: status || 599, headers });
}

/**
 * Retry helper with exponential backoff for transient failures.
 * Retries network errors, 500s, and timeouts (not 4xx client errors).
 */
// `detail` is a string for refusals but a LIST for 422 validation errors.
function apiDetailMessage(data, fallback) {
  const detail = data && typeof data === 'object' ? data.detail : null;
  if (typeof detail === 'string' && detail) return detail;
  if (Array.isArray(detail) && detail.length) {
    return detail.map(item => {
      if (!item || typeof item !== 'object') return String(item);
      const where = Array.isArray(item.loc) ? item.loc.filter(part => part !== 'body').join('.') : '';
      const reason = String(item.msg || item.type || 'invalid');
      return where ? `${where}: ${reason}` : reason;
    }).join('; ');
  }
  if (detail && typeof detail === 'object') {
    try { return JSON.stringify(detail); } catch (_) {}
  }
  return fallback;
}

async function withRetry(fn, maxRetries = 2, baseDelayMs = 500) {
  let lastError;
  // A retry after a sign-out and a sign-in as someone else would go out (and charge) as the new account.
  const identity = getServerSessionIdentity();
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    if (attempt && serverSessionIdentityChanged(identity)) throw makeSessionChangedError();
    try {
      return await fn();
    } catch (e) {
      lastError = e;
      if (e?.code === 'SERVER_SESSION_CHANGED') throw e;
      if (e?.noRetry) throw e;  // a write that may have committed is never re-sent
      const status = e?.status;
      // Don't retry client errors (400, 401, 403, 404, 409) or successful responses
      if (status && status >= 400 && status < 500 && status !== 408) {
        throw e;
      }
      // Don't retry on last attempt
      if (attempt === maxRetries) {
        throw e;
      }
      // Exponential backoff: wait 500ms, 1000ms, 2000ms...
      const delayMs = baseDelayMs * Math.pow(2, attempt);
      await new Promise(resolve => setTimeout(resolve, delayMs));
    }
  }
  throw lastError;
}

// Global rate limit cooldown tracking
const _rateLimitCooldown = {
  login: { until: 0, retryAfter: 0 },
  general: { until: 0, retryAfter: 0 }
};

// Check if we're in a cooldown period
function isRateLimited(endpoint = 'general') {
  const cooldown = _rateLimitCooldown[endpoint] || _rateLimitCooldown.general;
  if (Date.now() < cooldown.until) {
    return { limited: true, retryAfter: Math.ceil((cooldown.until - Date.now()) / 1000) };
  }
  return { limited: false, retryAfter: 0 };
}

// Set cooldown from server response
function setRateLimitCooldown(endpoint, retryAfterSeconds) {
  // Same test as apiJson's pre-check: /auth/app-login/* has its own server limits, not password login's.
  const key = String(endpoint || '').includes('/auth/login') ? 'login' : 'general';
  _rateLimitCooldown[key] = {
    until: Date.now() + (retryAfterSeconds * 1000),
    retryAfter: retryAfterSeconds
  };
}

async function apiJson(path, options = {}, timeout = {}) {
  const requestSessionIdentity = (typeof getServerSessionIdentity === 'function')
    ? getServerSessionIdentity()
    : '';
  // Check if we're in a cooldown period for this endpoint
  const endpointKey = path.includes('/auth/login') ? 'login' : 'general';
  const cooldownCheck = isRateLimited(endpointKey);
  if (cooldownCheck.limited && path.includes('/auth/login')) {
    const err = new Error(`Rate limited. Please wait ${cooldownCheck.retryAfter} seconds.`);
    err.status = 429;
    err.retryAfter = cooldownCheck.retryAfter;
    throw err;
  }
  
  const resp = await apiFetch(path, options, timeout);
  const text = await resp.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  
  // Handle 429 rate limit responses
  if (resp.status === 429) {
    const retryAfter = parseInt(resp.headers.get('Retry-After') || '60', 10);
    setRateLimitCooldown(path, retryAfter);
    const msg = apiDetailMessage(data, `Rate limited. Try again in ${retryAfter} seconds.`);
    const err = new Error(msg);
    err.status = 429;
    err.retryAfter = retryAfter;
    throw err;
  }
  
  if (!resp.ok) {
    let rid = '';
    try { rid = resp.headers.get('X-Request-ID') || resp.albayanRequestId || ''; } catch (_) {}
    const msg = apiDetailMessage(data, _httpFailureText(resp.status, data, resp.statusText));
    const fault = resp.status === 500 ? _serverFaultText(data, rid) : '';  // an unexpected failure: ordinary words and a reference
    try {
      console.warn(`[apiJson] ${resp.status} ${options.method || 'GET'} ${path} rid=${rid} ${String(text || '').slice(0, 160).replace(/\s+/g, ' ')}`);
    } catch (_) {}
    // A definitive 401 during an authenticated request means cached business
    // data must not remain visible indefinitely. Login/setup failures, the user's
    // own logout and a mistyped current password (older servers) are excluded.
    if (
      resp.status === 401 &&
      state.currentUser &&
      !['/api/auth/login', '/api/auth/setup-admin', '/api/auth/logout', '/api/auth/password-change'].includes(path) &&
      typeof handleServerAuthExpired === 'function' &&
      !serverSessionIdentityChanged(requestSessionIdentity)
    ) {
      await handleServerAuthExpired(requestSessionIdentity);
    }
    const err = new Error(fault || msg);
    err.status = resp.status;
    err.payload = data;
    throw err;
  }
  return data;
}

// An unexpected failure on the server (HTTP 500), in ordinary words: what to do, and a reference to quote to
// whoever looks after the server (redesign round 3, DESIGN.md 7.11). The reference is the id the server logged
// the failure under when its reply names one ("Internal error (err_...). Please contact support."), else the id
// this request carried, which every line of the server's log has. Anything else the server said is its own
// message (also its longer debug text) and is shown as it is: this returns '' for it.
function _serverFaultText(data, requestId) {
  const detail = data && typeof data === 'object' && typeof data.detail === 'string' ? data.detail : '';
  const named = /^Internal error \(([A-Za-z0-9_-]{4,40})\)\. Please contact support\.$/.exec(detail);
  if (detail && !named) return '';
  if (data && typeof data === 'object' && !detail && data.detail) return '';  // a structured answer: left to apiDetailMessage
  const reference = named ? named[1] : String(requestId || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40);
  const ar = typeof state !== 'undefined' && state.language === 'ar';
  if (!reference) return ar ? 'تعذّر على الخادم إتمام الطلب. حاول مرة أخرى.' : 'The server could not finish this. Try again.';
  return ar
    ? `تعذّر على الخادم إتمام الطلب (المرجع ${reference}). حاول مرة أخرى، وإذا تكرّر ذلك فاذكر هذا المرجع.`
    : `The server could not finish this (reference ${reference}). Try again; if it happens again, quote the reference.`;
}

// The native client reports no status text, so without this every non-JSON
// failure (a busy server, a Cloudflare page, a proxy error) read as the bare
// "Request failed". Name the situation and keep the code visible.
function _httpFailureText(status, data, statusText) {
  const ar = (typeof state !== 'undefined' && state.language === 'ar');
  const looksLikeHtml = typeof data === 'string' && /<html|<!doctype/i.test(data);
  if (status === 502 || status === 503 || status === 504 || (status >= 520 && status <= 524)) {
    return ar ? `الخادم مشغول أو يُعاد تشغيله (HTTP ${status}). حاول مجدداً بعد لحظات.`
              : `The server is busy or restarting (HTTP ${status}). Try again in a moment.`;
  }
  if (status === 403 && looksLikeHtml) {
    return ar ? `تم إيقاف الطلب قبل وصوله إلى الخادم (HTTP 403، حماية الشبكة).`
              : `The request was blocked before reaching the server (HTTP 403, network protection).`;
  }
  if (statusText) return `${statusText} (HTTP ${status})`;
  return ar ? `فشل الطلب (HTTP ${status})` : `Request failed (HTTP ${status})`;
}

async function apiHealthCheck() {
  if (!SERVER_API.enabledByDefault) return false;
  try {
    // Fast health check (3 s in a browser). A phone on a slow but working
    // network needs the same 8 s the Retry button already uses, or a returning
    // install stays stuck at the "server unavailable" gate.
    const timeoutMs = (typeof connectivityUiEnabled === 'function' && connectivityUiEnabled()) ? 8000 : 3000;
    const data = await apiJson('/api/health', { method: 'GET' }, { timeoutMs });
    return !!data?.ok;
  } catch {
    return false;
  }
}

// Recovery path for a failed first-visit backend detection (state.serverProbeFailed).
// The login/first-run screens can offer a Retry button that calls this: one
// generous health check, then a reload so init() re-runs full mode detection.
async function retryServerDetection() {
  let ok = false;
  try {
    const data = await apiJson('/api/health', { method: 'GET' }, { timeoutMs: 8000 });
    ok = !!data?.ok;
  } catch (_) {
    ok = false;
  }
  if (ok) {
    window.location.reload();
    return true;
  }
  try {
    showNotification(
      state.language === 'ar' ? 'الخادم غير متاح' : 'Server Unreachable',
      state.language === 'ar'
        ? 'ما زال تعذّر الوصول إلى الخادم. تحقق من الاتصال ثم حاول مجدداً.'
        : 'Still unable to reach the server. Check the connection and try again.',
      'error'
    );
  } catch (_) {}
  return false;
}

function getAuthMeIdentity() {
  // Role/permission updates can happen without a logout or a user-id change.
  return getServerSessionIdentity() + '|' + _authMeRequestGeneration + '|' + JSON.stringify({
    role: state.currentUser?.role || '',
    permissions: state.currentUser?.permissions || {},
    subscriptions: state.currentUser?.subscriptions || []
  });
}

async function apiAuthMe() {
  const identity = getAuthMeIdentity();
  const now = Date.now();
  
  // Return cached session if fresh (within 10 seconds) - prevents logout on rapid refresh
  if (_sessionCache.identity === identity && _sessionCache.user && (now - _sessionCache.timestamp) < _sessionCache.cacheDurationMs) {
    return _sessionCache.user;
  }
  // Share simultaneous checks from startup/permissions, but never across users.
  if (_sessionRequest?.identity === identity) return _sessionRequest.promise;
  const request = { identity, promise: null };
  request.promise = _loadAuthMeForIdentity(identity);
  _sessionRequest = request;
  try { return await request.promise; }
  finally { if (_sessionRequest === request) _sessionRequest = null; }
}

// Phone apps: one bounded round trip proves reachability AND the session (200 signed in, any other
// definite answer signed out, network failure/5xx not proven: the health probe decides). No retries
// on a dead network. A 200 must look like a user: a captive portal's HTML is never "signed in".
function _isSessionUser(user) {
  return !!user && typeof user === 'object' && !Array.isArray(user) && typeof Security !== 'undefined' && Security.isValidRecordId(String(user.id || ''));
}

async function apiAuthMeProbe(timeoutMs = 6000) {
  const identity = getAuthMeIdentity();
  try {
    const user = await apiJson('/api/auth/me', { method: 'GET' }, { timeoutMs });
    if (user && !_isSessionUser(user)) return { reachable: false, user: null };
    if (user) {
      _sessionCache = { user, timestamp: Date.now(), cacheDurationMs: 10000, identity };
      rememberServerHasUsers();
    }
    return { reachable: true, user: user || null };
  } catch (e) {
    if (e?.code === 'SERVER_SESSION_CHANGED') throw e;
    const status = Number(e?.status) || 0;
    if (status === 401 || (status >= 400 && status < 500 && status !== 408)) return { reachable: true, user: null };
    return { reachable: false, user: null };
  }
}

async function _loadAuthMeForIdentity(identity) {
  const assertCurrent = () => {
    if (getAuthMeIdentity() !== identity) throw makeSessionChangedError();
  };
  try {
    // Fast timeout with retry for resilience
    const user = await withRetry(
      () => {
        assertCurrent();
        return apiJson('/api/auth/me', { method: 'GET' }, { timeoutMs: 5000 });
      },
      2, // 2 retries
      200 // 200ms delay between retries
    );
    
    assertCurrent();
    if (user && !_isSessionUser(user)) {
      const bad = new Error(_httpFailureText(502, user, ''));
      bad.status = 502;
      throw bad;
    }
    // Cache successful session only for the identity that initiated it.
    if (user) {
      if (state.currentUser?.id && String(user.id || '') !== String(state.currentUser.id)) throw makeSessionChangedError();
      _sessionCache = { user, timestamp: Date.now(), cacheDurationMs: 10000, identity };
      rememberServerHasUsers();
    }
    
    return user;
  } catch (e) {
    assertCurrent();
    if (e?.status === 401) {
      // Clear cache on explicit 401
      _sessionCache = { user: null, timestamp: 0, cacheDurationMs: 10000, identity: '' };
      return null;
    }
    // On timeout/network error, use a previously verified in-memory session
    // when one exists. Without that cache, propagate the connectivity failure
    // so mobile startup can show Retry instead of a misleading Login screen.
    if (e?.name === 'AbortError' || e?.message?.includes('timeout')) {
      console.warn('[apiAuthMe] Timeout - using cached session');
      if (_sessionCache.identity === identity && _sessionCache.user) {
        return _sessionCache.user;
      }
      throw e;
    }
    throw e;
  }
}

async function apiLogin(email, password, rememberMe = false) {
  // Check client-side rate limit cooldown first
  const cooldownCheck = isRateLimited('login');
  if (cooldownCheck.limited) {
    const minutes = Math.ceil(cooldownCheck.retryAfter / 60);
    const err = new Error(state.language === 'ar' ? `محاولات دخول كثيرة جداً. الرجاء الانتظار ${minutes} دقيقة قبل المحاولة مرة أخرى.` : `Too many login attempts. Please wait ${minutes} minute(s) before trying again.`);
    err.status = 429;
    err.retryAfter = cooldownCheck.retryAfter;
    throw err;
  }

  // rememberMe is a STRICT boolean opt-in: when true the server issues a
  // long-lived session (ALBAYAN_SESSION_REMEMBER_MS, default 30 days) instead
  // of the standard one. Older servers simply ignore the extra field.
  const payload = { email, password, rememberMe: rememberMe === true };
  // A 429 (the server's, or the cooldown above) is toasted once, by _handleLoginOnce.
  const res = await apiJson('/api/auth/login', { method: 'POST', body: payload }, { timeoutMs: 12000 });
  if (res?.user) rememberServerHasUsers();
  return res?.user || null;
}

// Does the server still need its first admin? Used so the login page can offer
// setup up-front instead of only after a failed login. Never throws.
const SERVER_HAS_USERS_KEY = 'albayan_server_has_users';
function rememberServerHasUsers() {
  try { localStorage.setItem(SERVER_HAS_USERS_KEY, '1'); } catch (_) {}
}
async function apiNeedsSetup() {
  // Any earlier successful sign-in proved the server has users: that never
  // reverts, so skip the round trip on every later start.
  try { if (localStorage.getItem(SERVER_HAS_USERS_KEY) === '1') return { needsSetup: false, setupEnabled: false }; } catch (_) {}
  try {
    const res = await apiJson('/api/auth/needs-setup', { method: 'GET' }, { timeoutMs: 8000 });
    return {
      needsSetup: res?.needsSetup === true,
      setupEnabled: res?.setupEnabled === true
    };
  } catch {
    return { needsSetup: false, setupEnabled: false };
  }
}

// First-run bootstrap: create the very first admin straight from the browser
// (replaces the shell `python -m server.create_admin` step). The server only
// honors this while zero users exist, then logs the new admin in.
async function apiSetupAdmin(name, email, password, setupToken) {
  const res = await apiJson('/api/auth/setup-admin', {
    method: 'POST',
    body: { name, email, password, setupToken }
  }, { timeoutMs: 15000 });
  return res?.user || null;
}

// true when the server session is gone (signed out, or already expired: 401),
// false when the server could not be reached.
async function apiLogout() {
  try {
    await apiJson('/api/auth/logout', { method: 'POST', body: {} }, { timeoutMs: 12000 });
    return true;
  } catch (e) {
    if (ALBAYAN_DEBUG_MODE) console.warn('[apiLogout] Failed (expected if session expired):', e?.message || e);
    return e?.status === 401;
  }
}

// A sign-out the server never received: finished on the next start.
const LOGOUT_PENDING_KEY = 'albayan_logout_pending';
function markLogoutPending() { try { localStorage.setItem(LOGOUT_PENDING_KEY, '1'); } catch (_) {} }
function isLogoutPending() { try { return localStorage.getItem(LOGOUT_PENDING_KEY) === '1'; } catch (_) { return false; } }
function clearLogoutPending() { try { localStorage.removeItem(LOGOUT_PENDING_KEY); } catch (_) {} }
async function clearNativeServerCookies() {
  try {
    const cookies = window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.CapacitorCookies;
    if (cookies && typeof cookies.clearCookies === 'function') await cookies.clearCookies({ url: getServerBaseUrl() });
  } catch (_) {}
}

function getServerSessionIdentity() {
  const epoch = (typeof _serverLiveSync === 'object' && _serverLiveSync)
    ? Number(_serverLiveSync.sessionEpoch || 0)
    : 0;
  const userId = String(state.currentUser?.id || '');
  const scope = (typeof getCollectionStorageScope === 'function')
    ? String(getCollectionStorageScope() || '')
    : '';
  return `${epoch}|${userId}|${scope}`;
}

function serverSessionIdentityChanged(snapshot) {
  return String(snapshot || '') !== getServerSessionIdentity();
}

function makeSessionChangedError() {
  const error = new Error('Authenticated session changed while data was loading');
  error.code = 'SERVER_SESSION_CHANGED';
  return error;
}

// The ONE list of generic-API collections (full loads, cursors, visibility purges: a new one misses
// no safety path), in load order: office core first, the clothes module last.
const SERVER_SYNC_COLLECTIONS = Object.freeze([
  'ads', 'receipts', 'customers', 'pages', 'exchangeRateHistory',
  'adCampaignRequests',
  'walletTransactions', 'serviceSubscriptions',
  'appSettings', 'dollarPurchases',
  'clothesProducts', 'clothesShipments', 'clothesOrders', 'clothesSettings'
]);

// Photos are large base64 strings: lists and deltas ask for lightweight records, and Photos/Edit
// fetch the full item. Old servers ignore the parameter; old clients still get full records.
const LIGHTWEIGHT_MEDIA_COLLECTIONS = new Set(['ads', 'receipts', 'adCampaignRequests', 'clothesProducts', 'pages']);
const ADS_STUDIO_MEDIA_TIMEOUT_MS = 90000;
// Writes embedding photos (delivery proof, adPhotos) need minutes on a weak
// mobile uplink: a body with an image, or simply large, gets the 90s media
// budget. Small bodies keep the 20s timeout.
const MEDIA_BODY_SIZE_THRESHOLD_BYTES = 200 * 1024;
function mediaAwareTimeoutMs(body) {
  // Not JSON.stringify(body): a second serialization of a multi-MB photo body spiked old phones. A
  // shallow walk (photos sit a few levels deep) sums string lengths and spots data-URL prefixes.
  try {
    let size = 0;
    const scan = (val, depth) => {
      if (val === null || val === undefined || size > MEDIA_BODY_SIZE_THRESHOLD_BYTES) return false;
      if (typeof val === 'string') {
        size += val.length;
        return val.length > 32 && val.indexOf('data:image/') === 0;
      }
      if (depth <= 0 || typeof val !== 'object') return false;
      const values = Array.isArray(val) ? val : Object.values(val);
      for (const child of values) {
        if (scan(child, depth - 1)) return true;
      }
      return false;
    };
    if (scan(body || {}, 4) || size > MEDIA_BODY_SIZE_THRESHOLD_BYTES) {
      return ADS_STUDIO_MEDIA_TIMEOUT_MS;
    }
  } catch (_) {}
  return TIME_CONSTANTS.API_TIMEOUT_LONG_MS;
}
const INLINE_MEDIA_FIELDS_BY_COLLECTION = Object.freeze({
  // metaThumbnailData / metaPagePictureData are our OWN stored copies of the
  // Facebook images (the fbcdn links beside them expire). Same handling as any
  // inline photo: hydrated by id, never carried in a list response.
  ads: Object.freeze(['adPhotos', 'photos', 'metaThumbnailData']),
  receipts: Object.freeze(['photos', 'receiptImage']),
  adCampaignRequests: Object.freeze(['creativeImages']),
  walletPaymentRequests: Object.freeze(['receiptPhoto']),
  pages: Object.freeze(['metaPagePictureData']),
  clothesProducts: Object.freeze(['photo'])
});

// Stripped from lists, but NOT counted as a photo someone attached: the
// archived Facebook images are ours, not uploads. Counting them made
// Meta-linked ads with no uploads claim a photo and refuse to open for edit
// when hydration failed. Mirrors COUNTED_MEDIA_FIELDS on the server.
const COUNTED_MEDIA_FIELDS_BY_COLLECTION = Object.freeze({
  ads: Object.freeze(['adPhotos', 'photos']),
  receipts: Object.freeze(['photos', 'receiptImage']),
  adCampaignRequests: Object.freeze(['creativeImages']),
  walletPaymentRequests: Object.freeze(['receiptPhoto']),
  pages: Object.freeze([]),
  clothesProducts: Object.freeze(['photo'])
});

function _inlineMediaFields(collection) {
  return INLINE_MEDIA_FIELDS_BY_COLLECTION[String(collection || '')] || [];
}

function _countedMediaFields(collection) {
  const key = String(collection || '');
  return COUNTED_MEDIA_FIELDS_BY_COLLECTION[key] || _inlineMediaFields(key);
}

function getEntityPhotoCountHint(collection, record) {
  if (!record || typeof record !== 'object') return 0;
  const seen = new Set();
  for (const field of _countedMediaFields(collection)) {
    const value = record[field];
    const values = Array.isArray(value) ? value : [value];
    for (const source of values) {
      if (typeof source === 'string' && source.trim()) seen.add(source.trim());
    }
  }
  if (seen.size > 0 || record._mediaOmitted !== true) return seen.size;
  const hinted = Number(record._photoCount);
  return Number.isSafeInteger(hinted) && hinted > 0 ? hinted : 0;
}

function makeLightweightMediaRecord(collection, record) {
  if (!record || typeof record !== 'object') return record;
  const lightweight = { ...record };
  const photoCount = getEntityPhotoCountHint(collection, record);
  for (const field of _inlineMediaFields(collection)) delete lightweight[field];
  if (photoCount > 0) {
    lightweight._mediaOmitted = true;
    lightweight._photoCount = photoCount;
  } else {
    delete lightweight._mediaOmitted;
    delete lightweight._photoCount;
  }
  return lightweight;
}

function isEntityMediaHydrated(collection, record) {
  if (!LIGHTWEIGHT_MEDIA_COLLECTIONS.has(String(collection || ''))) return true;
  if (!record || typeof record !== 'object') return false;
  if (record._mediaOmitted !== true) return true;
  if (getEntityPhotoCountHint(collection, record) === 0) return true;
  return _inlineMediaFields(collection).some(field => Object.prototype.hasOwnProperty.call(record, field));
}

// A same-version record in memory may donate its loaded photos to a lean response; never across
// revisions (an equally-sized replacement photo would show stale bytes).
function mergeMatchingVersionInlineMedia(collection, incoming, current) {
  if (!incoming || typeof incoming !== 'object' || incoming._mediaOmitted !== true) return incoming;
  if (String(collection || '') === 'adCampaignRequests') return incoming;
  if (!current || typeof current !== 'object' || !isEntityMediaHydrated(collection, current)) return incoming;
  const incomingVersion = Number(incoming._lastModified);
  const currentVersion = Number(current._lastModified);
  if (!Number.isFinite(incomingVersion) || incomingVersion !== currentVersion) return incoming;
  const merged = { ...incoming };
  let copied = false;
  for (const field of _inlineMediaFields(collection)) {
    if (!Object.prototype.hasOwnProperty.call(current, field)) continue;
    const value = current[field];
    merged[field] = Array.isArray(value) ? value.slice() : value;
    copied = true;
  }
  if (copied) merged._mediaOmitted = false;
  return merged;
}

// A successful mutation knows which media fields changed: reattach those bytes to the lean response
// (no base64 echo over the network) and count the row among the few kept in memory.
function mergeMutationInlineMedia(collection, incoming, knownRecord) {
  if (!incoming || typeof incoming !== 'object' || incoming._mediaOmitted !== true) return incoming;
  if (!knownRecord || typeof knownRecord !== 'object') return incoming;
  const merged = { ...incoming };
  let copied = false;
  for (const field of _inlineMediaFields(collection)) {
    if (!Object.prototype.hasOwnProperty.call(knownRecord, field)) continue;
    // The archived creative is the photo of the URL it came from: after a relink it is the old ad's.
    if (field === 'metaThumbnailData' && String(incoming.metaThumbnailArchivedFrom || '') !== String(knownRecord.metaThumbnailArchivedFrom || '')) continue;
    const value = knownRecord[field];
    merged[field] = Array.isArray(value) ? value.slice() : value;
    copied = true;
  }
  if (copied) {
    merged._mediaOmitted = false;
    noteHydratedMedia(collection, merged.id);
  }
  return merged;
}

// A row the request did not itself edit (a funded ad, a merged receipt, a Meta sync row): another
// user may have replaced its photo since this device loaded it, and the reply does not say from which
// version the server changed it. Only an unchanged version keeps the loaded photos; otherwise the row
// stays lean and its photos load again when it is opened.
function mergeSecondaryInlineMedia(collection, incoming, localRecord) {
  const merged = mergeMatchingVersionInlineMedia(collection, incoming, localRecord);
  if (merged !== incoming && merged && merged._mediaOmitted === false) noteHydratedMedia(collection, merged.id);
  return merged;
}

// Server mode keeps photo bytes on the server: the device's saved copy holds lean rows only (the
// list shape), and at most 8 opened rows per collection keep their photos in memory.
function _holdsInlineMedia(collection, row) {
  return !!row && _inlineMediaFields(collection).some(field => Object.prototype.hasOwnProperty.call(row, field));
}
function leanMediaRow(collection, row) {
  return { ...makeLightweightMediaRecord(collection, row), _mediaOmitted: true, _photoCount: getEntityPhotoCountHint(collection, row) };
}
// The same array when no row holds photo bytes.
function leanServerMediaRows(collection, rows) {
  const holds = row => _holdsInlineMedia(collection, row);
  return Array.isArray(rows) && LIGHTWEIGHT_MEDIA_COLLECTIONS.has(collection) && rows.some(holds)
    ? rows.map(row => (holds(row) ? leanMediaRow(collection, row) : row)) : rows;
}
const _hydratedMediaIds = new Map();  // collection -> ids, oldest first
function noteHydratedMedia(collection, id) {
  const name = String(collection || ''), rows = state[name], key = String(id || '');
  if (!key || !LIGHTWEIGHT_MEDIA_COLLECTIONS.has(name) || !Array.isArray(rows) || getCollectionStorageScope() === 'local') return;
  const ids = (_hydratedMediaIds.get(name) || []).filter(other => other !== key).concat(key);
  // Kept: a row open in a form or the main-photo picker, or with a save in flight (its rollback needs that object).
  const open = [state.modalData?.id, document.getElementById('delivery-complete-modal')?.dataset?.receiptId,
    document.querySelector('#ad-primary-photo-picker [data-ad-id]')?.dataset?.adId].map(String);
  for (let i = 0; ids.length > 8 && i < ids.length - 1;) {
    const old = ids[i];
    if (open.includes(old) || _patchChains.has(`${name}:${old}`)) { i++; continue; }
    ids.splice(i, 1);
    for (const list of [rows, _collectionCache[name]?.data]) {
      const at = Array.isArray(list) ? list.findIndex(row => row && String(row.id) === old) : -1;
      // A deleted row may still roll back to this very object.
      if (at !== -1 && !list[at]._deleted && _holdsInlineMedia(name, list[at])) list[at] = leanMediaRow(name, list[at]);
    }
  }
  _hydratedMediaIds.set(name, ids);
}

// Server watermarks captured BEFORE a full load (several requests, not one snapshot): a delta cursor
// seeded from the returned rows could skip a concurrent write; starting here shows every one.
async function apiGetSyncWatermarks() {
  const identity = getServerSessionIdentity();
  const payload = await apiJson('/api/sync/watermarks', { method: 'GET' }, { timeoutMs: 10000 });
  if (serverSessionIdentityChanged(identity)) throw makeSessionChangedError();
  const source = payload?.watermarks && typeof payload.watermarks === 'object'
    ? payload.watermarks
    : payload;
  if (!source || typeof source !== 'object' || Array.isArray(source)) {
    const error = new Error('Invalid sync watermarks response');
    error.code = 'INVALID_SYNC_WATERMARKS';
    throw error;
  }
  const watermarks = Object.create(null);
  for (const collection of SERVER_SYNC_COLLECTIONS) {
    const raw = source[collection];
    // A forbidden/omitted collection deliberately stays at zero. If access is
    // granted later, the next delta fetch must retrieve its full visible set.
    if (raw === undefined || raw === null) continue;
    const value = Number(raw);
    if (!Number.isSafeInteger(value) || value < 0) {
      const error = new Error(`Invalid sync watermark for ${collection}`);
      error.code = 'INVALID_SYNC_WATERMARKS';
      throw error;
    }
    watermarks[collection] = value;
  }
  // Separate metadata from the cursor map so existing Object.values/JSON
  // consumers can never mistake a compatibility version for a row timestamp.
  const compatibilityVersion = payload?.dataCompatibilityVersion;
  if (compatibilityVersion !== undefined && compatibilityVersion !== null) {
    if (!Number.isSafeInteger(compatibilityVersion) || compatibilityVersion < 1) {
      const error = new Error('Invalid data compatibility version');
      error.code = 'INVALID_SYNC_WATERMARKS';
      throw error;
    }
    Object.defineProperty(watermarks, 'dataCompatibilityVersion', { value: compatibilityVersion });
  }
  return watermarks;
}

// Users list cache, identity-scoped: an Admin's list must never serve a later non-admin session.
let _usersListCache = { data: null, timestamp: 0, cacheDurationMs: 30000, identity: '' }; // 30 second cache

// Session cache to prevent logout on rapid refresh
let _sessionCache = { user: null, timestamp: 0, cacheDurationMs: 10000, identity: '' }; // 10 second cache
let _sessionRequest = null;
let _authMeRequestGeneration = 0;

async function apiListUsersForUi(force = false) {
  const identity = getServerSessionIdentity();
  // Copies: state.users rows are edited in place, and a refused edit must not reach the cache.
  const copy = () => JSON.parse(JSON.stringify(_usersListCache.data ?? null));
  // Return cached data if fresh (within 30 seconds)
  const now = Date.now();
  if (!force && _usersListCache.identity === identity && _usersListCache.data && (now - _usersListCache.timestamp) < _usersListCache.cacheDurationMs) {
    return copy();
  }
  
  // Admins (and users with the users.view or users.managePermissions permission) can access the full
  // list and ask for it; others get the minimal public list without first being refused the full one.
  try {
    try {
      const me = state.currentUser?.id;
      if (!hasPermission(me, 'users', 'view') && !hasPermission(me, 'users', 'managePermissions')) throw { status: 403 };
      const result = await withRetry(
        () => apiJson('/api/users', { method: 'GET' }, { timeoutMs: 10000 }), // Faster timeout
        2, 300 // Faster retry
      );
      if (serverSessionIdentityChanged(identity)) throw makeSessionChangedError();
      _usersListCache = { data: result, timestamp: now, cacheDurationMs: 30000, identity };
      return copy();
    } catch (e) {
      if (e?.status !== 403) throw e;
      const result = await withRetry(
        () => apiJson('/api/users/public', { method: 'GET' }, { timeoutMs: 10000 }),
        2, 300
      );
      if (serverSessionIdentityChanged(identity)) throw makeSessionChangedError();
      _usersListCache = { data: result, timestamp: now, cacheDurationMs: 30000, identity };
      return copy();
    }
  } catch (e) {
    // On error (either endpoint), return cached data even if stale
    if (_usersListCache.identity === identity && _usersListCache.data) {
      console.warn('[apiListUsersForUi] Using stale cache due to error');
      return copy();
    }
    throw e;
  }
}

// Never outlive a user mutation: the next live-sync tick would re-serve pre-edit permissions.
function invalidateUsersListCache() {
  _usersListCache = { data: null, timestamp: 0, cacheDurationMs: 30000, identity: '' };
}

// The server's audit trail. GET /api/audit enforces auditLogs.view (all rows)
// vs auditLogs.viewOwn (own rows only), so what comes back is already scoped
// to the caller — unlike the device-local state.logs trail.
const _AUDIT_FINANCIAL_TYPES = new Set(['receipts', 'ads', 'walletTransactions', 'walletPaymentRequests', 'financialClosures', 'clothesOrders', 'clothesShipments', 'adCampaignRequests', 'customers', 'dollarPurchases', 'serviceSubscriptions']);
function _auditCategoryFor(resourceType) {
  const t = String(resourceType || '');
  return t === 'auth' ? 'auth' : (_AUDIT_FINANCIAL_TYPES.has(t) ? 'financial' : (t ? 'data' : 'general'));
}
async function apiListAllAuditLogs(pageSize = 1000, maxPages = 1000) {  // 1M rows: above the 500k retention cap
  // The viewer shows the newest 500; an export or backup pages the whole trail
  // after the last row's (ts, id): rows written meanwhile never repeat or skip one.
  const all = [];
  for (let page = 0, after = ''; page < maxPages; page++) {
    const rows = await apiListAuditLogs(pageSize, 0, after);
    all.push(...rows);
    if (rows.length < pageSize) break;
    const last = rows[rows.length - 1];
    after = `&before_ts=${Date.parse(last.date)}&before_id=${encodeURIComponent(last.id)}`;
  }
  return all;
}
async function apiListAuditLogs(limit = 500, offset = 0, after = '') {
  const rows = await apiJson(`/api/audit?limit=${encodeURIComponent(limit)}&offset=${encodeURIComponent(offset)}${after}`, { method: 'GET' }, { timeoutMs: 15000 });
  if (!Array.isArray(rows)) return [];
  return rows.map((r) => {
    const uid = String(r.user_id || '');
    const name = getKnownUserNameById(uid);  // deleted staff: the server's deleted-users directory
    if (uid && !name) requestUserTombstoneRefresh();
    return {
      id: String(r.id || ''),
      date: new Date(Number(r.ts) || 0).toISOString(),
      userId: uid,
      userName: name || (uid ? uid : 'System'),
      action: String(r.action || ''),
      category: _auditCategoryFor(r.resource_type),  // the filter offers auth/data/financial/general
      severity: 'info',
      description: String(r.message || ''),
      resourceId: String(r.resource_id || ''),
      resourceType: String(r.resource_type || ''),  // names the record in the list's sentence
      metadata: (r.metadata && typeof r.metadata === 'object') ? r.metadata : {}
    };
  });
}

async function apiCreateUser(user) {
  const res = await apiJson('/api/users', { method: 'POST', body: user }, { timeoutMs: 20000 });
  invalidateUsersListCache();
  return res;
}

async function apiUpdateUser(userId, updates) {
  const res = await apiJson(`/api/users/${encodeURIComponent(userId)}`, { method: 'PATCH', body: updates }, { timeoutMs: 20000 });
  invalidateUsersListCache();
  return res;
}

// Debounced PATCH /api/users/{id} for permission changes (the UI changes local state first). Resolves
// true once it landed (or local mode saved), false when refused: callers that promise success wait.
const _serverUserUpdate = {
  timers: new Map(),
  pending: new Map(),
  waiters: new Map(),
  sent: new Map(),  // uid -> number of the newest batch sent: an older batch's reply never repaints the row
  debounceMs: 700
};

function scheduleServerUserUpdate(userId, updates, { quiet = false, base } = {}) {
  const uid = String(userId || '');
  if (!uid) return Promise.resolve(false);
  if (!isServerModeEnabled()) return Promise.resolve(true);
  // Admins or users.managePermissions holders only (the server enforces the same).
  if (!canManageUsersAction('managePermissions')) return Promise.resolve(false);

  // A batch names the map its FIRST change was made on; once another manager changed it, 409.
  const prev = _serverUserUpdate.pending.get(uid) || (base ? { expectedPermissions: base } : {});
  _serverUserUpdate.pending.set(uid, { ...prev, ...(updates && typeof updates === 'object' ? updates : {}) });
  const done = new Promise((resolve) => {
    _serverUserUpdate.waiters.set(uid, [...(_serverUserUpdate.waiters.get(uid) || []), resolve]);
  });

  const existingTimer = _serverUserUpdate.timers.get(uid);
  if (existingTimer) clearTimeout(existingTimer);

  const t = setTimeout(async () => {
    _serverUserUpdate.timers.delete(uid);
    const payload = _serverUserUpdate.pending.get(uid);
    _serverUserUpdate.pending.delete(uid);
    // This batch answers its own callers only: a batch queued while this PATCH is in flight waits for its
    // own (Clear All said "Cleared" when an earlier toggle landed, before the clear was even sent).
    const waiters = _serverUserUpdate.waiters.get(uid) || [];
    _serverUserUpdate.waiters.delete(uid);
    const settle = (ok) => waiters.forEach(resolve => resolve(ok));
    if (!payload || Object.keys(payload).length === 0) { settle(true); return; }
    const batch = (_serverUserUpdate.sent.get(uid) || 0) + 1;
    _serverUserUpdate.sent.set(uid, batch);

    try {
      const updatedUser = await apiUpdateUser(uid, payload);
      // A newer batch for this user is queued or already sent: the row holds edits this reply predates.
      // Painting it reverted them, the next toggle rebuilt the map without them and the server took it
      // (its base matched), so a grant or revoke was lost unseen. The newest batch's reply repaints.
      const newer = _serverUserUpdate.pending.has(uid) || _serverUserUpdate.sent.get(uid) !== batch;
      const idx = !newer && Array.isArray(state.users) ? state.users.findIndex(u => u && String(u.id) === uid) : -1;
      if (idx !== -1 && updatedUser) {
        state.users[idx] = { ...state.users[idx], ...updatedUser, _lastModified: Date.now(), _deleted: false };
        if (String(state.currentUser?.id || '') === uid) state.currentUser = state.users[idx];
        markCollectionDirty('users');
        saveState();
      }
      settle(true);
    } catch (e) {
      // Reload users on the next tick: the grid shows a refused grant.
      try { if (typeof _serverLiveSync !== 'undefined') _serverLiveSync.lastUsersSyncAt = 0; } catch (_) {}
      if (isVersionConflict409(e)) {
        // Show the server's copy; a change queued on the same stale screen goes too (its callers hear false).
        clearTimeout(_serverUserUpdate.timers.get(uid));
        _serverUserUpdate.timers.delete(uid);
        _serverUserUpdate.pending.delete(uid);
        (_serverUserUpdate.waiters.get(uid) || []).forEach(resolve => resolve(false));
        _serverUserUpdate.waiters.delete(uid);
        invalidateUsersListCache();
        try {
          const fresh = (await apiListUsersForUi()).find(u => u && String(u.id) === uid);
          const i = fresh?.permissions ? state.users.findIndex(u => u && String(u.id) === uid) : -1;
          if (i !== -1) { state.users[i] = { ...state.users[i], ...fresh, _lastModified: Date.now() }; markCollectionDirty('users'); saveState(); }
        } catch (_) {}
        _syncPermissionBoxes(uid);
        const ar = state.language === 'ar';
        if (!quiet) showNotification(ar ? 'غيّره مدير آخر' : 'Changed by another manager', ar ? 'عدّله مدير آخر للتو، فأُعيد تحميل صلاحياته. أعد تغييرك إن لزم.' : 'Another manager just changed this user; the permissions were reloaded. Make your change again if needed.', 'warning');
        settle(false);
        return;
      }
      if (!quiet) {
        showNotification(state.language === 'ar' ? 'خطأ في السيرفر' : 'Server Error', state.language === 'ar' ? `فشل حفظ تغييرات المستخدم: ${e?.message || 'خطأ'}` : `Failed to save user changes: ${e?.message || 'Error'}`, 'error');
      }
      settle(false);
    }
  }, _serverUserUpdate.debounceMs);

  _serverUserUpdate.timers.set(uid, t);
  return done;
}

// Fire debounce-pending user updates NOW (pagehide, logout): closing the tab inside the 700ms debounce
// silently lost a grant. Raw keepalive fetch, no navigation-abort signal: it survives teardown.
function flushPendingUserUpdates() {
  const inflight = [];
  try {
    for (const [uid, timer] of _serverUserUpdate.timers) {
      clearTimeout(timer);
      _serverUserUpdate.timers.delete(uid);
      const payload = _serverUserUpdate.pending.get(uid);
      _serverUserUpdate.pending.delete(uid);
      _serverUserUpdate.waiters.delete(uid); // the page is going away; nobody can toast
      if (!payload || Object.keys(payload).length === 0) continue;
      try {
        inflight.push(fetch(`${getServerBaseUrl()}/api/users/${encodeURIComponent(uid)}`, {
          method: 'PATCH',
          credentials: 'include',
          keepalive: true,
          // Native requests carry no Origin; the request id is the proof.
          headers: { 'Content-Type': 'application/json', 'X-Request-ID': newRequestId(), ...(state.currentUser?.id ? { 'X-Albayan-User': String(state.currentUser.id) } : {}) },
          body: JSON.stringify(payload)
        }).then(() => { try { invalidateUsersListCache(); } catch (_) {} }).catch(() => {}));
      } catch (_) {}
    }
  } catch (_) {}
  return Promise.allSettled(inflight);
}

// Collection data cache for instant loading
const _collectionCache = {
  ads: { data: null, timestamp: 0, identity: '' },
  receipts: { data: null, timestamp: 0, identity: '' },
  customers: { data: null, timestamp: 0, identity: '' },
  pages: { data: null, timestamp: 0, identity: '' },
  exchangeRateHistory: { data: null, timestamp: 0, identity: '' }
};
const CACHE_TTL_MS = 5000; // 5 seconds - show cached data instantly, then refresh

// Request deduplication - prevent multiple simultaneous requests for same collection
const _pendingRequests = new Map();

// Navigation abort controller - cancels in-flight requests when user navigates
let _navigationAbortController = null;

function getNavigationSignal() {
  if (!_navigationAbortController) {
    _navigationAbortController = new AbortController();
  }
  return _navigationAbortController.signal;
}

function cancelPendingRequests() {
  if (_navigationAbortController) {
    _navigationAbortController.abort();
    _navigationAbortController = null;
  }
  // Clear pending request cache
  _pendingRequests.clear();
}

// The page is leaving (reload, Back, a link): after beforeunload WebKit refuses and logs any request
// STARTED, so abort reads now and start none (AbortError = "the page moved on"). An abandoned
// navigation (offline reload, a download): the latch lets go after a while and on a bfcache restore.
let _documentLeaving = false;
let _documentLeavingTimer = null;
function isDocumentLeaving() { return _documentLeaving; }
function markDocumentLeaving() {
  _documentLeaving = true;
  cancelPendingRequests();
  clearTimeout(_documentLeavingTimer);
  _documentLeavingTimer = setTimeout(() => { _documentLeaving = false; }, 10000);
}
function clearDocumentLeaving() {
  clearTimeout(_documentLeavingTimer);
  _documentLeaving = false;
}

// Refresh throttle - prevent too many refreshes (persists across reloads in the same tab)
let _lastRefreshTime = 0;
const REFRESH_THROTTLE_MS = 2000; // Minimum 2 seconds between refreshes
const _REFRESH_THROTTLE_KEY = 'albayan:lastRefreshAt';

function isRefreshThrottled() {
  const now = Date.now();
  try {
    const stored = Number(sessionStorage.getItem(_REFRESH_THROTTLE_KEY) || '0') || 0;
    _lastRefreshTime = Math.max(_lastRefreshTime || 0, stored || 0);
  } catch (_) {}
  if (now - _lastRefreshTime < REFRESH_THROTTLE_MS) {
    return true;
  }
  _lastRefreshTime = now;
  try { sessionStorage.setItem(_REFRESH_THROTTLE_KEY, String(now)); } catch (_) {}
  return false;
}

// Page going away: reads abort quietly at beforeunload (before WebKit stops our loads); pagehide
// first flushes debounce-pending user updates (permission grants) with keepalive.
try {
  window.addEventListener('beforeunload', markDocumentLeaving);
  window.addEventListener('pagehide', () => {
    try { flushPendingUserUpdates(); } catch (_) {}
    markDocumentLeaving();
  }, { passive: true });
  window.addEventListener('pageshow', event => { if (event && event.persisted) clearDocumentLeaving(); });
} catch (_) {}

// Get timeout based on collection type (larger collections need more time)
function getCollectionTimeout(collection) {
  const timeouts = {
    receipts: 20000,    // Receipts often have more data - 20 seconds
    ads: 20000,         // Ads can be large - 20 seconds
    customers: 15000,   // Customers - 15 seconds
    pages: 10000,       // Pages - 10 seconds
    exchangeRateHistory: 8000,  // Small - 8 seconds
    clothesProducts: 90000,     // lean rows on a current server; full rows (inline photos) on an old one
    clothesShipments: 30000,
    clothesOrders: 20000,
    default: 15000      // Default - 15 seconds
  };
  return timeouts[collection] || timeouts.default;
}

// The one trust boundary for every entity envelope (list/delta/get/create/patch, wallet and
// subscriptions), before any merge into state: list-only checks let poisoned relationship ids in.
function validateServerEntityResponse(collection, entity, context = 'response') {
  const name = String(collection || 'entity');
  if (!entity || typeof entity !== 'object' || Array.isArray(entity)) {
    const error = new Error(`Invalid ${name} ${context}: missing entity envelope`);
    error.code = 'INVALID_ENTITY_RESPONSE';
    throw error;
  }
  if (typeof entity.id !== 'string' || !Security.isValidRecordId(entity.id)) {
    const error = new Error(`Rejected unsafe ${name} ${context}: invalid entity id`);
    error.code = 'UNSAFE_RECORD_IDENTIFIER';
    throw error;
  }
  if (!entity.data || typeof entity.data !== 'object' || Array.isArray(entity.data)) {
    const error = new Error(`Invalid ${name} ${context}: missing record data`);
    error.code = 'INVALID_ENTITY_RESPONSE';
    throw error;
  }
  const idCheck = Security.validateRecordIdentifiers(entity.data, `${name}.${context}`);
  if (!idCheck.valid) {
    const error = new Error(`Rejected unsafe ${name} ${context}: ${idCheck.error}`);
    error.code = 'UNSAFE_RECORD_IDENTIFIER';
    throw error;
  }
  if (typeof entity.data.id !== 'string' || entity.data.id !== entity.id) {
    const error = new Error(`Invalid ${name} ${context}: envelope/data id mismatch`);
    error.code = 'INVALID_ENTITY_RESPONSE';
    throw error;
  }
  return entity;
}

async function requestValidatedServerEntity(collection, context, loader) {
  const identity = getServerSessionIdentity();
  const entity = await loader();
  if (serverSessionIdentityChanged(identity)) throw makeSessionChangedError();
  return validateServerEntityResponse(collection, entity, context);
}

function mergeServerEntityDataById(target, indexById, entity) {
  const existingIndex = indexById.get(entity.id);
  if (existingIndex === undefined) {
    indexById.set(entity.id, target.length);
    target.push(entity.data);
    return true;
  }
  if (Number(entity.lastModified || 0) >= Number(target[existingIndex]?._lastModified || 0)) {
    target[existingIndex] = entity.data;
  }
  return false;
}

// Apply committed server entities as one in-memory step: every item is validated first, so a
// malformed second envelope never leaves the first one applied alone.
function applyValidatedServerEntityBatch(entries, reason = 'serverMutation') {
  const prepared = (Array.isArray(entries) ? entries : []).map((entry, index) => {
    const collection = String(entry?.collection || '');
    if (!collection || !Array.isArray(state[collection])) {
      const error = new Error(`Invalid server mutation collection at index ${index}`);
      error.code = 'INVALID_ENTITY_RESPONSE';
      throw error;
    }
    const entity = validateServerEntityResponse(collection, entry.entity, `${reason}[${index}]`);
    return {
      collection,
      saved: Security.sanitizeRecord(collection, entity.data),
      lastModified: Number(entity.lastModified)
    };
  });

  const resolved = [];
  let changed = false;
  for (const { collection, saved, lastModified } of prepared) {
    const target = state[collection];
    const existingIndex = target.findIndex(row => row && String(row.id) === String(saved.id));
    const current = existingIndex === -1 ? null : target[existingIndex];
    const currentLastModified = Number(current?._lastModified);
    const incomingLastModified = Number.isFinite(lastModified)
      ? lastModified
      : Number(saved?._lastModified);
    const isOlder = current
      && Number.isFinite(incomingLastModified)
      && Number.isFinite(currentLastModified)
      && incomingLastModified < currentLastModified;

    // A delayed reply never rolls back a newer revision live sync or another mutation installed;
    // an equal one still applies (an idempotent replay may restore omitted inline media).
    if (isOlder) {
      resolved.push(current);
      continue;
    }

    if (existingIndex === -1) target.unshift(saved);
    else target[existingIndex] = saved;
    resolved.push(saved);
    changed = true;
    if (_collectionCache[collection]) {
      _collectionCache[collection] = { data: null, timestamp: 0, identity: '' };
    }
    if (typeof clearCollectionCorruption === 'function') clearCollectionCorruption(collection);
    markCollectionDirty(collection);
  }
  if (changed) {
    saveState();
    RenderQueue.schedule(reason);
  }
  return resolved;
}

async function apiLoadCollectionAll(collection, { forceRefresh = false, includeMedia = false } = {}) {
  const identity = getServerSessionIdentity();
  const omitMedia = LIGHTWEIGHT_MEDIA_COLLECTIONS.has(String(collection || '')) && includeMedia !== true;
  const mediaMode = omitMedia ? 'thin' : 'full';
  const requestKey = `${identity}|${String(collection || '')}|${forceRefresh ? 'fresh' : 'cached'}|${mediaMode}`;
  const now = Date.now();

  // Return cached data immediately if fresh (but only for non-critical refreshes)
  const cache = _collectionCache[collection];
  if (!forceRefresh && cache && cache.identity === identity && cache.mediaMode === mediaMode && cache.data && (now - cache.timestamp) < CACHE_TTL_MS) {
    return cache.data;
  }

  // Request deduplication: if there's already a pending request for this collection, wait for it
  if (_pendingRequests.has(requestKey)) {
    try {
      const shared = await _pendingRequests.get(requestKey);
      if (serverSessionIdentityChanged(identity)) throw makeSessionChangedError();
      return shared;
    } catch (e) {
      // If the pending request failed, we'll try again below
      _pendingRequests.delete(requestKey);
      if (e?.code === 'SERVER_SESSION_CHANGED') throw e;
    }
  }

  // Create the actual request with timeout protection
  const requestPromise = (async () => {
    const all = [];
    const indexById = new Map();
    let beforeCreatedAt = null;
    let beforeId = '';
    const limit = SERVER_API.pageSize || 300;
    const timeoutMs = getCollectionTimeout(collection);
    let pageCount = 0;
    const currentById = new Map(
      (Array.isArray(state[collection]) ? state[collection] : [])
        .filter(record => record && record.id != null)
        .map(record => [String(record.id), record])
    );
    // Loop cap sized for the designed maximum (STORAGE_CONFIG.MAX_RECORDS_PER_COLLECTION, 100k): a flat
    // 50 pages silently returned only the newest 15,000 rows as if complete, understating every total.
    const _maxRecords = (typeof STORAGE_CONFIG !== 'undefined' && STORAGE_CONFIG.MAX_RECORDS_PER_COLLECTION) || 100000;
    const maxPages = Math.ceil(_maxRecords / limit) + 5;
    let lastPageFull = false;

    while (pageCount < maxPages) {
      pageCount++;
      try {
        // Use retry logic for resilience against transient server errors/timeouts
        let path = `/api/collections/${encodeURIComponent(collection)}?limit=${limit}&include_deleted=true`;
        if (omitMedia) path += '&include_media=false';
        if (beforeCreatedAt !== null && beforeId) {
          path += `&before_created_at=${encodeURIComponent(String(beforeCreatedAt))}&before_id=${encodeURIComponent(beforeId)}`;
        }
        // 3 attempts 300/600 ms apart (an immediate re-issue is a WebKit page error during teardown).
        // A timed-out page is slow, not broken: double its budget; a read the leaving page cancelled
        // is never retried.
        let budget = timeoutMs;
        const items = await withRetry(async () => {
          try {
            // A snapshot page is view-independent: an in-app navigation must not
            // cancel it; only a timeout or the document leaving does.
            return await apiJson(path, { method: 'GET', navigationAbort: false }, { timeoutMs: budget });
          } catch (e) {
            if (e?.name === 'AbortError') {
              if (_documentLeaving) e.status = 499;      // the page is going away: withRetry stops here
              else budget = Math.min(budget * 2, 180000);
            }
            throw e;
          }
        }, 2, 300);
        if (serverSessionIdentityChanged(identity)) throw makeSessionChangedError();

        if (!Array.isArray(items)) throw Object.assign(new Error('Not a list'), { code: 'INCOMPLETE_COLLECTION_LOAD' });
        if (items.length === 0) { lastPageFull = false; break; }

        let lastEntity = null;
        for (const rawEntity of items) {
          const entity = validateServerEntityResponse(collection, rawEntity, `list[${all.length}]`);
          entity.data = mergeMatchingVersionInlineMedia(collection, entity.data, currentById.get(String(entity.id)));
          if (String(collection || '') === 'adCampaignRequests') entity.data = makeLightweightMediaRecord(collection, entity.data);
          lastEntity = entity;
          // Defensive: a row updated mid-pagination can repeat; keep one per id, the newest version.
          mergeServerEntityDataById(all, indexById, entity);
        }

        if (items.length < limit) { lastPageFull = false; break; }
        lastPageFull = true;
        const nextCreatedAt = Number(lastEntity?.createdAt);
        const nextId = String(lastEntity?.id || '');
        if (!Number.isSafeInteger(nextCreatedAt) || nextCreatedAt < 0 || !Security.isValidRecordId(nextId)) {
          const cursorError = new Error(`Invalid ${collection} full-page cursor`);
          cursorError.code = 'INCOMPLETE_COLLECTION_LOAD';
          throw cursorError;
        }
        if (nextCreatedAt === beforeCreatedAt && nextId === beforeId) {
          const cursorError = new Error(`Repeated ${collection} full-page cursor`);
          cursorError.code = 'INCOMPLETE_COLLECTION_LOAD';
          throw cursorError;
        }
        beforeCreatedAt = nextCreatedAt;
        beforeId = nextId;
      } catch (pageError) {
        // A failed later page is never authoritative (even with more rows than the cache): an
        // explicit incomplete error, so no caller replaces or persists state with a prefix.
        const incompleteError = pageError instanceof Error ? pageError : new Error('Collection page failed');
        incompleteError.code = incompleteError.code || 'INCOMPLETE_COLLECTION_LOAD';
        incompleteError.collection = collection;
        incompleteError.partialCount = all.length;
        console.warn(`[apiLoadCollectionAll] Incomplete load for ${collection}: got ${all.length} items before error`, incompleteError.message);
        throw incompleteError;
      }
    }

    // Stopped at the page cap on a full page: the server has MORE rows. Not a complete load (no cache).
    if (lastPageFull && pageCount >= maxPages) {
      console.warn(`[apiLoadCollectionAll] ${collection}: hit ${maxPages}-page cap (${all.length} records) with a full final page — collection exceeds the supported maximum and was truncated.`);
      const capError = new Error(`${collection} exceeds the supported maximum; refusing truncated data`);
      capError.code = 'INCOMPLETE_COLLECTION_LOAD';
      capError.collection = collection;
      capError.partialCount = all.length;
      throw capError;
    }

    // Reaching here proves every page completed. Only complete arrays may enter
    // the in-memory request cache or IndexedDB persistence path.
    if (serverSessionIdentityChanged(identity)) throw makeSessionChangedError();
    if (_collectionCache[collection]) {
      _collectionCache[collection] = { data: all, timestamp: Date.now(), identity, mediaMode };
    }

    return all;
  })();

  // Store the pending request
  _pendingRequests.set(requestKey, requestPromise);

  try {
    const result = await requestPromise;
    if (serverSessionIdentityChanged(identity)) throw makeSessionChangedError();
    return result;
  } finally {
    // Clean up pending request
    if (_pendingRequests.get(requestKey) === requestPromise) _pendingRequests.delete(requestKey);
  }
}

// The timer covers the body: a full media record (every photo inline) gets the media budget.
async function apiGetEntity(collection, id, { timeoutMs = LIGHTWEIGHT_MEDIA_COLLECTIONS.has(collection) ? ADS_STUDIO_MEDIA_TIMEOUT_MS : 15000 } = {}) {
  return await requestValidatedServerEntity(collection, 'get', () =>
    apiJson(`/api/collections/${encodeURIComponent(collection)}/${encodeURIComponent(id)}`, { method: 'GET' }, { timeoutMs })
  );
}

const _pendingEntityMediaLoads = new Map();
// Ads Studio creatives stay ephemeral: a tiny session LRU saves repeat downloads without keeping
// customer media in state (IndexedDB would grow without bound on a reviewer device).
const _transientAdCampaignMedia = new Map();
const MAX_TRANSIENT_AD_CAMPAIGN_MEDIA = 3;

function clearTransientEntityMediaCache(collections = null) {
  const names = collections === null
    ? null
    : new Set((Array.isArray(collections) ? collections : [collections]).map(String));
  for (const key of Array.from(_transientAdCampaignMedia.keys())) {
    if (names === null || names.has('adCampaignRequests')) _transientAdCampaignMedia.delete(key);
  }
}

function cacheTransientAdCampaignMedia(key, record) {
  _transientAdCampaignMedia.delete(key);
  _transientAdCampaignMedia.set(key, record);
  while (_transientAdCampaignMedia.size > MAX_TRANSIENT_AD_CAMPAIGN_MEDIA) {
    _transientAdCampaignMedia.delete(_transientAdCampaignMedia.keys().next().value);
  }
}

async function ensureEntityMediaLoaded(collection, id) {
  const name = String(collection || '');
  const safeId = String(id || '');
  const findCurrent = () => (Array.isArray(state[name]) ? state[name] : [])
    .find(record => record && !record._deleted && String(record.id) === safeId) || null;
  let current = findCurrent();
  if (!current || !LIGHTWEIGHT_MEDIA_COLLECTIONS.has(name) || isEntityMediaHydrated(name, current)) return current;
  if (!isServerModeEnabled()) return current;

  const identity = getServerSessionIdentity();
  const key = `${identity}|${name}|${safeId}`;
  if (name === 'adCampaignRequests') {
    const cached = _transientAdCampaignMedia.get(key);
    if (cached && Number(cached._lastModified) === Number(current._lastModified)) {
      // Refresh LRU order and return a detached object so callers cannot mutate
      // the cached copy while editing their local draft.
      cacheTransientAdCampaignMedia(key, cached);
      return Security.sanitizeRecord(name, cached);
    }
  }
  if (_pendingEntityMediaLoads.has(key)) return await _pendingEntityMediaLoads.get(key);

  const request = (async () => {
    // A live delta can win while the item GET is in flight. Retry once instead
    // of replacing that newer summary with an older full response.
    for (let attempt = 0; attempt < 2; attempt++) {
      const entity = await apiGetEntity(name, safeId);
      if (serverSessionIdentityChanged(identity)) throw makeSessionChangedError();
      const full = entity?.data ? Security.sanitizeRecord(name, entity.data) : null;
      const latest = findCurrent();
      if (!full || !latest || latest._deleted) return latest;
      const responseVersion = Number(full._lastModified);
      const latestVersion = Number(latest._lastModified);
      if (Number.isFinite(responseVersion) && Number.isFinite(latestVersion) && responseVersion < latestVersion) continue;

      if (name === 'adCampaignRequests') {
        cacheTransientAdCampaignMedia(key, full);
        return Security.sanitizeRecord(name, full);
      }

      const target = state[name];
      const index = target.findIndex(record => record && String(record.id) === safeId);
      if (index === -1) return null;
      target[index] = full;
      if (_collectionCache[name]?.identity === identity && Array.isArray(_collectionCache[name].data)) {
        const cachedIndex = _collectionCache[name].data.findIndex(record => record && String(record.id) === safeId);
        if (cachedIndex !== -1) _collectionCache[name].data[cachedIndex] = full;
      }
      // The saved copy is lean either way: only a newer revision needs rewriting.
      if (responseVersion !== latestVersion) markCollectionDirty(name);
      noteHydratedMedia(name, safeId);
      return full;
    }
    return findCurrent();
  })();
  _pendingEntityMediaLoads.set(key, request);
  try {
    return await request;
  } finally {
    if (_pendingEntityMediaLoads.get(key) === request) _pendingEntityMediaLoads.delete(key);
  }
}

async function apiCreateEntity(collection, record) {
  const omitMedia = LIGHTWEIGHT_MEDIA_COLLECTIONS.has(String(collection || ''));
  const path = `/api/collections/${encodeURIComponent(collection)}${omitMedia ? '?include_media=false' : ''}`;
  // A create with photos gets the 90 s media budget and one retry, as apiPatchEntity (20 s cut it short).
  const isStudio = String(collection || '') === 'adCampaignRequests';
  const timeoutMs = isStudio ? ADS_STUDIO_MEDIA_TIMEOUT_MS : mediaAwareTimeoutMs(record);
  const retries = (!isStudio && timeoutMs === ADS_STUDIO_MEDIA_TIMEOUT_MS) ? 1 : 2;
  const entity = await requestValidatedServerEntity(collection, 'create', () =>
    withRetry(() =>
      apiJson(path, { method: 'POST', body: { id: record.id, data: record } }, { timeoutMs })
    , retries, 500)
  );
  // Customer campaign images stay in the builder/transient LRU. Never reattach
  // them to the collection response, which is persisted to IndexedDB.
  if (String(collection || '') === 'adCampaignRequests') entity.data = makeLightweightMediaRecord(collection, entity.data);
  else entity.data = mergeMutationInlineMedia(collection, entity.data, record);
  return entity;
}

// Server-authoritative money operations. These endpoints validate balance,
// catalog price/duration, permissions and idempotency inside one DB
// transaction; callers must not emulate them with generic collection writes.
async function apiWalletTransfer({ toUserId, amountMinor, currency, idempotencyKey, memo }) {
  return await requestValidatedServerEntity('walletTransactions', 'transfer', () =>
    apiJson('/api/wallet/transfers', {
      method: 'POST',
      body: { toUserId, amountMinor, currency, idempotencyKey, memo }
    }, { timeoutMs: TIME_CONSTANTS.API_TIMEOUT_LONG_MS })
  );
}

async function apiWalletTopUp({ userId, amountMinor, currency, idempotencyKey, memo }) {
  return await requestValidatedServerEntity('walletTransactions', 'top-up', () =>
    apiJson('/api/wallet/top-ups', {
      method: 'POST',
      body: { userId, amountMinor, currency, idempotencyKey, memo }
    }, { timeoutMs: TIME_CONSTANTS.API_TIMEOUT_LONG_MS })
  );
}

async function apiWalletReversal({ transactionId, memo }) {
  return await requestValidatedServerEntity('walletTransactions', 'reversal', () =>
    apiJson('/api/wallet/reversals', {
      method: 'POST',
      body: { transactionId, memo }
    }, { timeoutMs: TIME_CONSTANTS.API_TIMEOUT_LONG_MS })
  );
}

async function apiPurchaseSubscription({ serviceId, idempotencyKey, userId }) {
  const body = { serviceId, idempotencyKey };
  if (userId) body.userId = userId;
  return await requestValidatedServerEntity('serviceSubscriptions', 'purchase', () =>
    apiJson('/api/subscriptions/purchase', {
      method: 'POST',
      body
    }, { timeoutMs: TIME_CONSTANTS.API_TIMEOUT_LONG_MS })
  );
}

async function apiGetSubscriptionPlans() {
  return apiJson('/api/subscriptions/plans', { method: 'GET' });
}

async function apiPurchasePlan({ planId, idempotencyKey, userId, expectedPriceMinor }) {
  const body = { planId, idempotencyKey, expectedPriceMinor };
  if (userId) body.userId = userId;
  const identity = getServerSessionIdentity();
  const payload = await withRetry(() => apiJson('/api/subscriptions/purchase-plan', {
    method: 'POST',
    body
  }, { timeoutMs: TIME_CONSTANTS.API_TIMEOUT_LONG_MS }), 2, 500);
  if (serverSessionIdentityChanged(identity)) throw makeSessionChangedError();
  const rows = Array.isArray(payload?.subscriptions) ? payload.subscriptions : [];
  for (const row of rows) validateServerEntityResponse('serviceSubscriptions', row, 'purchase-plan');
  return payload;
}

async function apiAdminSaveSubscriptionPlans(plans, expectedVersion = null) {
  // expectedVersion is the version this editor loaded: the server refuses the
  // save if another admin published in between, instead of erasing their work.
  const body = { plans };
  if (expectedVersion !== null && expectedVersion !== undefined) body.expectedVersion = Number(expectedVersion);
  return apiJson('/api/admin/subscription-plans', {
    method: 'PUT',
    body
  }, { timeoutMs: TIME_CONSTANTS.API_TIMEOUT_LONG_MS });
}

// Atomic receipt transfer: source deduction and target TRANSFER_IN receipt are
// committed by the server together. The caller owns the stable target id and
// idempotency key so a response-loss retry replays the same result.
async function apiTransferReceipt(payload) {
  const identity = getServerSessionIdentity();
  // The server checks its transfer marker before the version check: a retry replays.
  const response = await withRetry(() => apiJson('/api/receipts/transfers?include_media=false', {
    method: 'POST',
    body: payload
  }, { timeoutMs: TIME_CONSTANTS.API_TIMEOUT_LONG_MS }), 2, 500);
  if (serverSessionIdentityChanged(identity)) throw makeSessionChangedError();
  if (!response || typeof response !== 'object' || Array.isArray(response)) {
    const error = new Error('Invalid receipt transfer response');
    error.code = 'INVALID_ENTITY_RESPONSE';
    throw error;
  }
  const sourceReceipt = validateServerEntityResponse('receipts', response.sourceReceipt, 'transfer.sourceReceipt');
  const targetReceipt = validateServerEntityResponse('receipts', response.targetReceipt, 'transfer.targetReceipt');
  const localSource = (state.receipts || []).find(row => row && String(row.id) === String(payload?.sourceReceiptId || ''));
  const localTarget = (state.receipts || []).find(row => row && String(row.id) === String(payload?.targetReceiptId || ''));
  sourceReceipt.data = mergeMutationInlineMedia('receipts', sourceReceipt.data, localSource);
  targetReceipt.data = mergeMutationInlineMedia('receipts', targetReceipt.data, localTarget);
  return {
    sourceReceipt,
    targetReceipt,
    replayed: response.replayed === true
  };
}

// Settle one unpaid receipt and every ad funded from its due/debt balance in a
// single server transaction. A receipt becoming Paid changes the meaning of
// those ad allocations, so accepting only a receipt envelope would leave the
// browser showing stale "Not Paid" ads until the next full sync.
async function apiSettleReceipt(payload) {
  const receiptId = String(payload?.receiptId || '').trim();
  if (!Security.isValidRecordId(receiptId)) throw new Error('Invalid receipt settlement id');
  const expectedLastModified = Number(payload?.expectedLastModified);
  if (!Number.isSafeInteger(expectedLastModified) || expectedLastModified < 0) {
    throw new Error('This receipt is missing its server version. Refresh and try again.');
  }
  const body = {
    expectedLastModified,
    idempotencyKey: String(payload?.idempotencyKey || '').trim(),
    data: payload?.data && typeof payload.data === 'object' && !Array.isArray(payload.data)
      ? payload.data
      : {}
  };
  if (!body.idempotencyKey) throw new Error('Receipt settlement idempotency key is required');

  const identity = getServerSessionIdentity();
  // A stable body/idempotency key makes a response-loss retry safe: the server
  // replays the committed result instead of moving the same funding twice.
  // Photos get the 90 s budget and one retry, as apiPatchEntity.
  const timeoutMs = mediaAwareTimeoutMs(body.data);
  const response = await withRetry(() => apiJson(
    `/api/receipts/${encodeURIComponent(receiptId)}/settle?include_media=false`,
    { method: 'POST', body },
    { timeoutMs }
  ), timeoutMs === ADS_STUDIO_MEDIA_TIMEOUT_MS ? 1 : 2, 500);
  if (serverSessionIdentityChanged(identity)) throw makeSessionChangedError();
  if (!response || typeof response !== 'object' || Array.isArray(response) || !Array.isArray(response.updatedAds)) {
    const error = new Error('Invalid receipt settlement response');
    error.code = 'INVALID_ENTITY_RESPONSE';
    throw error;
  }

  const receipt = validateServerEntityResponse('receipts', response.receipt, 'settlement.receipt');
  const localReceipt = (state.receipts || []).find(row => row && String(row.id) === receiptId);
  // include_media=false keeps the response small. Prefer newly edited media
  // from this request over the old local copy so adding/removing a photo while
  // marking Paid is reflected immediately instead of waiting for a full sync.
  receipt.data = mergeMutationInlineMedia('receipts', receipt.data, {
    ...(localReceipt || {}),
    ...(body.data || {})
  });
  const updatedAds = response.updatedAds.map((entity, index) => {
    const validated = validateServerEntityResponse('ads', entity, `settlement.updatedAds[${index}]`);
    const localAd = (state.ads || []).find(row => row && String(row.id) === String(validated.id));
    validated.data = mergeSecondaryInlineMedia('ads', validated.data, localAd);
    return validated;
  });
  return {
    receipt,
    updatedAds,
    replayed: response.replayed === true
  };
}

// The REVERSE of apiSettleReceipt: a funded PAID receipt back into customer debt. The server
// moves every linked ad's paid rows for it into the due pool in the same transaction, so the
// browser installs the receipt AND the converted ads together (never paid ads on an unpaid receipt).
async function apiUnsettleReceipt(payload) {
  const receiptId = String(payload?.receiptId || '').trim();
  if (!Security.isValidRecordId(receiptId)) throw new Error('Invalid receipt conversion id');
  const expectedLastModified = Number(payload?.expectedLastModified);
  if (!Number.isSafeInteger(expectedLastModified) || expectedLastModified < 0) {
    throw new Error('This receipt is missing its server version. Refresh and try again.');
  }
  const body = {
    expectedLastModified,
    idempotencyKey: String(payload?.idempotencyKey || '').trim(),
    data: payload?.data && typeof payload.data === 'object' && !Array.isArray(payload.data)
      ? payload.data
      : {}
  };
  if (!body.idempotencyKey) throw new Error('Receipt conversion idempotency key is required');

  const identity = getServerSessionIdentity();
  // Replay-safe retry and photo budget, as in apiSettleReceipt.
  const timeoutMs = mediaAwareTimeoutMs(body.data);
  const response = await withRetry(() => apiJson(
    `/api/receipts/${encodeURIComponent(receiptId)}/unsettle?include_media=false`,
    { method: 'POST', body },
    { timeoutMs }
  ), timeoutMs === ADS_STUDIO_MEDIA_TIMEOUT_MS ? 1 : 2, 500);
  if (serverSessionIdentityChanged(identity)) throw makeSessionChangedError();
  if (!response || typeof response !== 'object' || Array.isArray(response) || !Array.isArray(response.updatedAds)) {
    const error = new Error('Invalid receipt conversion response');
    error.code = 'INVALID_ENTITY_RESPONSE';
    throw error;
  }

  const receipt = validateServerEntityResponse('receipts', response.receipt, 'conversion.receipt');
  const localReceipt = (state.receipts || []).find(row => row && String(row.id) === receiptId);
  receipt.data = mergeMutationInlineMedia('receipts', receipt.data, {
    ...(localReceipt || {}),
    ...(body.data || {})
  });
  const updatedAds = response.updatedAds.map((entity, index) => {
    const validated = validateServerEntityResponse('ads', entity, `conversion.updatedAds[${index}]`);
    const localAd = (state.ads || []).find(row => row && String(row.id) === String(validated.id));
    validated.data = mergeSecondaryInlineMedia('ads', validated.data, localAd);
    return validated;
  });
  return {
    receipt,
    updatedAds,
    replayed: response.replayed === true
  };
}

// Cover part or all of an unpaid in-shop customer debt with company funds.
// This is deliberately separate from receipt settlement/collection: the
// server records a business expense and returns every affected receipt/ad in
// one transaction without converting the receipt to Paid.
async function apiCreateReceiptCompanyCoverage(payload) {
  const receiptId = String(payload?.receiptId || '').trim();
  if (!Security.isValidRecordId(receiptId)) throw new Error('Invalid receipt company coverage id');

  const amountMinorUSD = Number(payload?.amountMinorUSD);
  if (!Number.isSafeInteger(amountMinorUSD) || amountMinorUSD <= 0) {
    throw new Error('Company coverage amount must be a positive number of cents');
  }
  const expectedLastModified = Number(payload?.expectedLastModified);
  if (!Number.isSafeInteger(expectedLastModified) || expectedLastModified < 0) {
    throw new Error('This receipt is missing its server version. Refresh and try again.');
  }
  const idempotencyKey = String(payload?.idempotencyKey || '').trim();
  if (idempotencyKey.length < 8 || idempotencyKey.length > 120) {
    throw new Error('Company coverage idempotency key is invalid');
  }
  const reason = String(payload?.reason || '').trim();
  if (!reason) throw new Error('A business reason is required');
  if (reason.length > 500) throw new Error('The business reason is too long');

  const identity = getServerSessionIdentity();
  const response = await withRetry(() => apiJson(
    `/api/receipts/${encodeURIComponent(receiptId)}/company-coverages`,
    {
      method: 'POST',
      body: { amountMinorUSD, idempotencyKey, expectedLastModified, reason }
    },
    { timeoutMs: TIME_CONSTANTS.API_TIMEOUT_LONG_MS }
  ), 2, 500);
  if (serverSessionIdentityChanged(identity)) throw makeSessionChangedError();
  if (!response || typeof response !== 'object' || Array.isArray(response)
      || !Array.isArray(response.updatedReceipts) || !Array.isArray(response.updatedAds)) {
    const error = new Error('Invalid company coverage response');
    error.code = 'INVALID_ENTITY_RESPONSE';
    throw error;
  }

  const coverage = validateServerEntityResponse(
    'companyDebtCoverages', response.coverage, 'companyCoverage.coverage'
  );
  const updatedReceipts = response.updatedReceipts.map((entity, index) => {
    const validated = validateServerEntityResponse(
      'receipts', entity, `companyCoverage.updatedReceipts[${index}]`
    );
    const local = (state.receipts || []).find(row => row && String(row.id) === String(validated.id));
    validated.data = mergeSecondaryInlineMedia('receipts', validated.data, local);
    return validated;
  });
  const updatedAds = response.updatedAds.map((entity, index) => {
    const validated = validateServerEntityResponse(
      'ads', entity, `companyCoverage.updatedAds[${index}]`
    );
    const local = (state.ads || []).find(row => row && String(row.id) === String(validated.id));
    validated.data = mergeSecondaryInlineMedia('ads', validated.data, local);
    return validated;
  });
  return {
    coverage,
    updatedReceipts,
    updatedAds,
    replayed: response.replayed === true
  };
}

// Cover a customer's RECEIPT-LESS ad-spend debt with company funds. Mirrors
// apiCreateReceiptCompanyCoverage, but scoped to the customer: the server
// spreads the amount across their unfunded ads (companyDirectCoverageUSD) and
// refuses when the books changed under the admin (expectedOutstandingMinorUSD).
async function apiCreateCustomerCompanyCoverage(payload) {
  const customerId = String(payload?.customerId || '').trim();
  if (!Security.isValidRecordId(customerId)) throw new Error('Invalid customer company coverage id');

  const amountMinorUSD = Number(payload?.amountMinorUSD);
  if (!Number.isSafeInteger(amountMinorUSD) || amountMinorUSD <= 0) {
    throw new Error('Company coverage amount must be a positive number of cents');
  }
  const expectedOutstandingMinorUSD = Number(payload?.expectedOutstandingMinorUSD);
  if (!Number.isSafeInteger(expectedOutstandingMinorUSD) || expectedOutstandingMinorUSD < 0) {
    throw new Error('The customer ad-debt amount is missing. Refresh and try again.');
  }
  const idempotencyKey = String(payload?.idempotencyKey || '').trim();
  if (idempotencyKey.length < 8 || idempotencyKey.length > 120) {
    throw new Error('Company coverage idempotency key is invalid');
  }
  const reason = String(payload?.reason || '').trim();
  if (!reason) throw new Error('A business reason is required');
  if (reason.length > 500) throw new Error('The business reason is too long');

  const identity = getServerSessionIdentity();
  const response = await withRetry(() => apiJson(
    `/api/customers/${encodeURIComponent(customerId)}/company-coverages`,
    {
      method: 'POST',
      body: { amountMinorUSD, idempotencyKey, expectedOutstandingMinorUSD, reason }
    },
    { timeoutMs: TIME_CONSTANTS.API_TIMEOUT_LONG_MS }
  ), 2, 500);
  if (serverSessionIdentityChanged(identity)) throw makeSessionChangedError();
  if (!response || typeof response !== 'object' || Array.isArray(response)
      || !Array.isArray(response.updatedAds)) {
    const error = new Error('Invalid company coverage response');
    error.code = 'INVALID_ENTITY_RESPONSE';
    throw error;
  }

  const coverage = validateServerEntityResponse(
    'companyDebtCoverages', response.coverage, 'customerCompanyCoverage.coverage'
  );
  const updatedAds = response.updatedAds.map((entity, index) => {
    const validated = validateServerEntityResponse(
      'ads', entity, `customerCompanyCoverage.updatedAds[${index}]`
    );
    const local = (state.ads || []).find(row => row && String(row.id) === String(validated.id));
    validated.data = mergeSecondaryInlineMedia('ads', validated.data, local);
    return validated;
  });
  return {
    coverage,
    updatedAds,
    replayed: response.replayed === true
  };
}

// Paid/due/merged allocations change receipt availability, so ad create/edit
// must cross one server transaction boundary rather than generic collection
// POST/PATCH calls.
async function apiMutateAd(payload) {
  const action = String(payload?.action || '');
  if (!['create', 'update'].includes(action)) throw new Error('Invalid ad mutation action');
  const identity = getServerSessionIdentity();
  // A response-loss retry is safe: the server checks the idempotency marker BEFORE the version check
  // and replays the committed result (the caller pins adId, key and payload per attempt). Photo bodies
  // get the media timeout and one retry (each retry re-uploads the whole body on a weak uplink).
  const _mutateTimeoutMs = mediaAwareTimeoutMs(payload && payload.data);
  const response = await withRetry(() => apiJson('/api/ads/mutate?include_media=false', {
    method: 'POST',
    body: payload
  }, { timeoutMs: _mutateTimeoutMs }), _mutateTimeoutMs === ADS_STUDIO_MEDIA_TIMEOUT_MS ? 1 : 2, 500);
  if (serverSessionIdentityChanged(identity)) throw makeSessionChangedError();
  if (!response || typeof response !== 'object' || Array.isArray(response)) {
    const error = new Error('Invalid ad mutation response');
    error.code = 'INVALID_ENTITY_RESPONSE';
    throw error;
  }
  const ad = validateServerEntityResponse('ads', response.ad, `${action}.ad`);
  const localAd = (state.ads || []).find(row => row && String(row.id) === String(payload?.adId || ''));
  ad.data = mergeMutationInlineMedia('ads', ad.data, { ...(localAd || {}), ...(payload?.data || {}) });
  // A Paid + In-Shop or pure unpaid mutation can atomically grow a reusable
  // unpaid receipt by only the new debt difference. Keep that server-authoritative
  // receipt result in the same response so the UI never shows the old $0.00
  // balance after the ad has already committed successfully.
  const receiptResults = response.updatedReceipts == null ? [] : response.updatedReceipts;
  if (!Array.isArray(receiptResults)) {
    const error = new Error('Invalid ad mutation receipt response');
    error.code = 'INVALID_ENTITY_RESPONSE';
    throw error;
  }
  const updatedReceipts = receiptResults.map((entity, index) => {
    const validated = validateServerEntityResponse('receipts', entity, `${action}.updatedReceipts[${index}]`);
    const local = (state.receipts || []).find(row => row && String(row.id) === String(validated.id));
    validated.data = mergeSecondaryInlineMedia('receipts', validated.data, local);
    return validated;
  });
  return {
    ad,
    updatedReceipts,
    replayed: response.replayed === true
  };
}

// Read-only Meta Ads integration. Tokens never enter the browser: these calls
// talk only to Albayan's authenticated backend, which talks to Meta server-side.
async function apiMetaAdsStatus() {
  return await apiJson('/api/meta-ads/status', { method: 'GET' }, { timeoutMs: 15000 });
}

// Admin operations. Backup keys, Meta secrets, and off-site credentials never
// enter the browser; these endpoints expose only readiness and safe results.
async function apiOperationsStatus() {
  return await apiJson('/api/admin/operations/status', { method: 'GET' }, { timeoutMs: 20000 });
}

// Size preflight for the full backup. Only the ESTIMATE goes through apiJson —
// the download itself must be a plain browser navigation, because apiFetch's
// AbortController would kill a multi-hundred-MB stream at the request timeout.
async function apiFullBackupEstimate() {
  return await apiJson('/api/admin/backup/full/estimate', { method: 'GET' }, { timeoutMs: 30000 });
}

async function apiPreviewFinancialPeriod(period) {
  const safe = String(period || '').trim();
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(safe)) throw new Error('Choose a valid month');
  return await apiJson(`/api/admin/operations/financial-periods/${encodeURIComponent(safe)}/preview`, { method: 'GET' }, { timeoutMs: 30000 });
}

async function apiCloseFinancialPeriod(period, forceReason = '') {
  return await apiJson('/api/admin/operations/financial-periods/close', {
    method: 'POST',
    body: { period: String(period || '').trim(), forceReason: String(forceReason || '').trim() }
  }, { timeoutMs: 30000 });
}

async function apiUnlockFinancialPeriod(period, reason) {
  const safe = String(period || '').trim();
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(safe)) throw new Error('Choose a valid month');
  return await apiJson(`/api/admin/operations/financial-periods/${encodeURIComponent(safe)}/unlock`, {
    method: 'POST',
    body: { reason: String(reason || '').trim() }
  }, { timeoutMs: 30000 });
}

async function apiRunEncryptedBackup() {
  return await apiJson('/api/admin/operations/backups/run', { method: 'POST', body: {} }, { timeoutMs: 120000 });
}

async function apiMetaAdsAccounts() {
  const response = await apiJson('/api/meta-ads/accounts', { method: 'GET' }, { timeoutMs: TIME_CONSTANTS.API_TIMEOUT_LONG_MS });
  return Array.isArray(response?.accounts) ? response.accounts : [];
}

async function apiMetaAdsForAccount(accountId, search = '') {
  const safeAccountId = String(accountId || '').replace(/^act_/, '');
  if (!/^[0-9]{1,40}$/.test(safeAccountId)) throw new Error('Invalid Meta ad-account ID');
  const query = search ? `?search=${encodeURIComponent(String(search).slice(0, 100))}` : '';
  const response = await apiJson(
    `/api/meta-ads/accounts/${encodeURIComponent(safeAccountId)}/ads${query}`,
    { method: 'GET' },
    { timeoutMs: TIME_CONSTANTS.API_TIMEOUT_LONG_MS }
  );
  return Array.isArray(response?.ads) ? response.ads : [];
}

function validateMetaAdMutationResponse(response, context, localAd) {
  if (!response || typeof response !== 'object' || Array.isArray(response)) {
    const error = new Error('Invalid Meta synchronization response');
    error.code = 'INVALID_ENTITY_RESPONSE';
    throw error;
  }
  const ad = validateServerEntityResponse('ads', response.ad, context);
  ad.data = mergeMutationInlineMedia('ads', ad.data, localAd);
  return {
    ad,
    replayed: response.replayed === true,
    changes: Array.isArray(response.changes) ? response.changes : []
  };
}

async function apiLinkMetaAd(adId, metaAdId, expectedLastModified, operationId) {
  const safeAdId = String(adId || '');
  const safeMetaAdId = String(metaAdId || '');
  if (!Security.isValidRecordId(safeAdId)) throw new Error('Invalid Albayan ad ID');
  if (!/^[0-9]{1,40}$/.test(safeMetaAdId)) throw new Error('Enter a valid numeric Meta ad ID');
  const identity = getServerSessionIdentity();
  const response = await apiJson(`/api/meta-ads/ads/${encodeURIComponent(safeAdId)}/link`, {
    method: 'POST',
    body: { metaAdId: safeMetaAdId, expectedLastModified, operationId }
  }, { timeoutMs: TIME_CONSTANTS.API_TIMEOUT_LONG_MS });
  if (serverSessionIdentityChanged(identity)) throw makeSessionChangedError();
  const localAd = (state.ads || []).find(row => row && String(row.id) === safeAdId);
  return validateMetaAdMutationResponse(response, 'metaLink.ad', localAd);
}

async function apiSyncMetaAd(adId, expectedLastModified, operationId) {
  const safeAdId = String(adId || '');
  if (!Security.isValidRecordId(safeAdId)) throw new Error('Invalid Albayan ad ID');
  const identity = getServerSessionIdentity();
  const response = await apiJson(`/api/meta-ads/ads/${encodeURIComponent(safeAdId)}/sync`, {
    method: 'POST',
    body: { expectedLastModified, operationId }
  }, { timeoutMs: TIME_CONSTANTS.API_TIMEOUT_LONG_MS });
  if (serverSessionIdentityChanged(identity)) throw makeSessionChangedError();
  const localAd = (state.ads || []).find(row => row && String(row.id) === safeAdId);
  return validateMetaAdMutationResponse(response, 'metaSync.ad', localAd);
}

async function apiUnlinkMetaAd(adId, expectedLastModified, operationId) {
  const safeAdId = String(adId || '');
  if (!Security.isValidRecordId(safeAdId)) throw new Error('Invalid Albayan ad ID');
  const identity = getServerSessionIdentity();
  const response = await apiJson(`/api/meta-ads/ads/${encodeURIComponent(safeAdId)}/unlink`, {
    method: 'POST',
    body: { expectedLastModified, operationId }
  }, { timeoutMs: TIME_CONSTANTS.API_TIMEOUT_LONG_MS });
  if (serverSessionIdentityChanged(identity)) throw makeSessionChangedError();
  const localAd = (state.ads || []).find(row => row && String(row.id) === safeAdId);
  return validateMetaAdMutationResponse(response, 'metaUnlink.ad', localAd);
}

async function apiSyncDueMetaAds(limit = 4) {
  const identity = getServerSessionIdentity();
  const response = await apiJson('/api/meta-ads/sync-due', {
    method: 'POST',
    body: { limit: Math.max(1, Math.min(100, Number(limit) || 20)) }
  }, { timeoutMs: 120000 });
  if (serverSessionIdentityChanged(identity)) throw makeSessionChangedError();
  const validateRows = (rows, context) => (Array.isArray(rows) ? rows : []).map((entity, index) => {
    const validated = validateServerEntityResponse('ads', entity, `${context}[${index}]`);
    const localAd = (state.ads || []).find(row => row && String(row.id) === String(validated.id));
    validated.data = mergeSecondaryInlineMedia('ads', validated.data, localAd);
    return validated;
  });
  return {
    ads: validateRows(response?.ads, 'metaSyncDue.ads'),
    imported: validateRows(response?.imported, 'metaSyncDue.imported'),
    importState: response?.importState && typeof response.importState === 'object' ? response.importState : {}
  };
}

async function apiRunMetaAutoImport() {
  const identity = getServerSessionIdentity();
  const response = await apiJson('/api/meta-ads/auto-import/run', {
    method: 'POST',
    // Historical Meta ads are deliberately not imported. This button checks
    // only for ads that appeared after Albayan established its safe baseline.
    body: { includeExisting: false }
  }, { timeoutMs: 120000 });
  if (serverSessionIdentityChanged(identity)) throw makeSessionChangedError();
  const rows = Array.isArray(response?.imported) ? response.imported : [];
  return {
    imported: rows.map((entity, index) => {
      const validated = validateServerEntityResponse('ads', entity, `metaAutoImport.imported[${index}]`);
      const localAd = (state.ads || []).find(row => row && String(row.id) === String(validated.id));
      validated.data = mergeSecondaryInlineMedia('ads', validated.data, localAd);
      return validated;
    }),
    busy: response?.busy === true,
    state: response?.state && typeof response.state === 'object' ? response.state : {}
  };
}

async function apiMetaAccountFunds(refresh = false) {
  // Money Meta reports in each ad account (short server cache; refresh is a same-origin POST).
  const response = refresh
    ? await apiJson('/api/meta-ads/account-funds/refresh', { method: 'POST', body: {} }, { timeoutMs: 120000 })
    : await apiJson('/api/meta-ads/account-funds', { method: 'GET' }, { timeoutMs: 120000 });
  return response && typeof response === 'object' ? response : {};
}

async function apiMetaPartnerPages(refresh = false) {
  // Meta Business Partner "active pages": over 100 USD ad spend in 90 days. GET serves the cached
  // figures; a refresh re-scans the accounts server-side (a same-origin POST).
  const response = refresh
    ? await apiJson('/api/meta-ads/partner-pages/refresh', { method: 'POST', body: {} }, { timeoutMs: 120000 })
    : await apiJson('/api/meta-ads/partner-pages', { method: 'GET' }, { timeoutMs: 120000 });
  return response && typeof response === 'object' ? response : {};
}

// Merge two duplicate customers and everything pointing at the duplicate in ONE server transaction
// (separate calls could split pages, receipts or ads across both on a timeout). The idempotency key
// makes a response-loss retry return the committed result, never a second merge.
async function apiMergeCustomers(payload) {
  const keepCustomerId = String(payload?.keepCustomerId || '');
  const duplicateCustomerId = String(payload?.duplicateCustomerId || '');
  if (!Security.isValidRecordId(keepCustomerId) || !Security.isValidRecordId(duplicateCustomerId) || keepCustomerId === duplicateCustomerId) {
    throw new Error('Choose two different valid customer records.');
  }
  const identity = getServerSessionIdentity();
  const response = await withRetry(() => apiJson('/api/customers/merge?include_media=false', {
    method: 'POST',
    body: payload
  }, { timeoutMs: TIME_CONSTANTS.API_TIMEOUT_LONG_MS }), 2, 500);
  if (serverSessionIdentityChanged(identity)) throw makeSessionChangedError();
  if (!response || typeof response !== 'object' || Array.isArray(response)) {
    const error = new Error('Invalid customer merge response');
    error.code = 'INVALID_ENTITY_RESPONSE';
    throw error;
  }
  if (!Array.isArray(response.updatedPages) || !Array.isArray(response.updatedReceipts) || !Array.isArray(response.updatedAds)) {
    const error = new Error('Invalid customer merge relationship response');
    error.code = 'INVALID_ENTITY_RESPONSE';
    throw error;
  }
  const customer = validateServerEntityResponse('customers', response.customer, 'merge.customer');
  const duplicate = validateServerEntityResponse('customers', response.duplicate, 'merge.duplicate');
  const updatedPages = response.updatedPages.map((entity, index) =>
    validateServerEntityResponse('pages', entity, `merge.updatedPages[${index}]`)
  );
  const updatedReceipts = response.updatedReceipts.map((entity, index) => {
    const validated = validateServerEntityResponse('receipts', entity, `merge.updatedReceipts[${index}]`);
    const local = (state.receipts || []).find(row => row && String(row.id) === String(validated.id));
    validated.data = mergeSecondaryInlineMedia('receipts', validated.data, local);
    return validated;
  });
  const updatedAds = response.updatedAds.map((entity, index) => {
    const validated = validateServerEntityResponse('ads', entity, `merge.updatedAds[${index}]`);
    const local = (state.ads || []).find(row => row && String(row.id) === String(validated.id));
    validated.data = mergeSecondaryInlineMedia('ads', validated.data, local);
    return validated;
  });
  return {
    customer,
    duplicate,
    updatedPages,
    updatedReceipts,
    updatedAds,
    replayed: response.replayed === true
  };
}

// Stop/re-edit is also server-authoritative: the client submits only the spent
// amount and optimistic version; the server derives all allocation balances.
async function apiStopAd(adId, payload) {
  const safeAdId = String(adId || '');
  if (!Security.isValidRecordId(safeAdId)) throw new Error('Invalid ad id');
  const identity = getServerSessionIdentity();
  const response = await apiJson(`/api/ads/${encodeURIComponent(safeAdId)}/stop?include_media=false`, {
    method: 'POST',
    body: payload
  }, { timeoutMs: TIME_CONSTANTS.API_TIMEOUT_LONG_MS });
  if (serverSessionIdentityChanged(identity)) throw makeSessionChangedError();
  if (!response || typeof response !== 'object' || Array.isArray(response)) {
    const error = new Error('Invalid ad stop response');
    error.code = 'INVALID_ENTITY_RESPONSE';
    throw error;
  }
  const ad = validateServerEntityResponse('ads', response.ad, 'stop.ad');
  const localAd = (state.ads || []).find(row => row && String(row.id) === safeAdId);
  ad.data = mergeMutationInlineMedia('ads', ad.data, localAd);
  // Changing the final spend releases or restores paid and unpaid receipt
  // funding in the same server transaction. Install those authoritative
  // receipt envelopes with the ad so the receipt cards never keep showing the
  // balance from before the stop/reconciliation save.
  const receiptResults = response.updatedReceipts == null ? [] : response.updatedReceipts;
  if (!Array.isArray(receiptResults)) {
    const error = new Error('Invalid ad stop receipt response');
    error.code = 'INVALID_ENTITY_RESPONSE';
    throw error;
  }
  const updatedReceipts = receiptResults.map((entity, index) => {
    const validated = validateServerEntityResponse('receipts', entity, `stop.updatedReceipts[${index}]`);
    const local = (state.receipts || []).find(row => row && String(row.id) === String(validated.id));
    validated.data = mergeSecondaryInlineMedia('receipts', validated.data, local);
    return validated;
  });
  return {
    ad,
    updatedReceipts,
    replayed: response.replayed === true
  };
}

// Clothes orders and their stock changes must commit together. Every server-mode order action uses
// this one idempotent transaction (generic collection calls cannot).
async function apiMutateClothesOrder(payload) {
  const action = String(payload?.action || '');
  if (!['create', 'update', 'status', 'payment', 'delete'].includes(action)) {
    throw new Error('Invalid clothes order action');
  }
  const identity = getServerSessionIdentity();
  const response = await apiJson('/api/clothes/orders/mutate', {
    method: 'POST',
    body: payload
  }, { timeoutMs: TIME_CONSTANTS.API_TIMEOUT_LONG_MS });
  if (serverSessionIdentityChanged(identity)) throw makeSessionChangedError();
  if (!response || typeof response !== 'object' || Array.isArray(response)) {
    const error = new Error('Invalid clothes order mutation response');
    error.code = 'INVALID_ENTITY_RESPONSE';
    throw error;
  }
  const order = validateServerEntityResponse('clothesOrders', response.order, `${action}.order`);
  if (!Array.isArray(response.updatedProducts)) {
    const error = new Error('Invalid clothes order products response');
    error.code = 'INVALID_ENTITY_RESPONSE';
    throw error;
  }
  const updatedProducts = response.updatedProducts.map((entity, index) =>
    validateServerEntityResponse('clothesProducts', entity, `${action}.updatedProducts[${index}]`)
  );
  return { order, updatedProducts, replayed: response.replayed === true };
}

// Shipment status/delete moves stock in one server transaction (generic routes 405).
async function apiMutateClothesShipment(payload) {
  const action = String(payload?.action || '');
  if (!['status', 'delete'].includes(action)) {
    throw new Error('Invalid clothes shipment action');
  }
  const identity = getServerSessionIdentity();
  const response = await apiJson('/api/clothes/shipments/mutate', {
    method: 'POST',
    body: payload
  }, { timeoutMs: TIME_CONSTANTS.API_TIMEOUT_LONG_MS });
  if (serverSessionIdentityChanged(identity)) throw makeSessionChangedError();
  if (!response || typeof response !== 'object' || Array.isArray(response)) {
    const error = new Error('Invalid clothes shipment mutation response');
    error.code = 'INVALID_ENTITY_RESPONSE';
    throw error;
  }
  const shipment = validateServerEntityResponse('clothesShipments', response.shipment, `${action}.shipment`);
  if (!Array.isArray(response.updatedProducts)) {
    const error = new Error('Invalid clothes shipment products response');
    error.code = 'INVALID_ENTITY_RESPONSE';
    throw error;
  }
  const updatedProducts = response.updatedProducts.map((entity, index) =>
    validateServerEntityResponse('clothesProducts', entity, `${action}.updatedProducts[${index}]`)
  );
  return { shipment, updatedProducts, replayed: response.replayed === true };
}

// Ads Studio transitions are server-controlled: drafts save through the collection API, but only
// these endpoints move a request into review or record a staff decision.
async function apiSubmitAdCampaignRequest(campaignId, expectedLastModified, operationId) {
  const identity = getServerSessionIdentity();
  const body = { expectedLastModified, operationId };
  const entity = await requestValidatedServerEntity('adCampaignRequests', 'submit', () =>
    withRetry(() => apiJson(`/api/ad-studio/campaigns/${encodeURIComponent(campaignId)}/submit`, {
      method: 'POST', body
    }, { timeoutMs: TIME_CONSTANTS.API_TIMEOUT_LONG_MS }), 2, 500)
  );
  if (serverSessionIdentityChanged(identity)) throw makeSessionChangedError();
  return entity;
}

async function apiReviewAdCampaignRequest(campaignId, expectedLastModified, decision, note, operationId) {
  const identity = getServerSessionIdentity();
  const body = { expectedLastModified, decision, note, operationId };
  const entity = await requestValidatedServerEntity('adCampaignRequests', 'review', () =>
    withRetry(() => apiJson(`/api/ad-studio/campaigns/${encodeURIComponent(campaignId)}/review`, {
      method: 'POST', body
    }, { timeoutMs: TIME_CONSTANTS.API_TIMEOUT_LONG_MS }), 2, 500)
  );
  if (serverSessionIdentityChanged(identity)) throw makeSessionChangedError();
  return entity;
}

async function apiStopAdCampaignRequest(campaignId, expectedLastModified, operationId, reason, refundMinorUSD, closeReason) {
  const identity = getServerSessionIdentity();
  const body = { expectedLastModified, operationId, reason: reason || null, closeReason };
  // Absent = server decides (owner: full refund). Staff sends an explicit amount.
  if (refundMinorUSD !== undefined && refundMinorUSD !== null) body.refundMinorUSD = Number(refundMinorUSD);
  const entity = await requestValidatedServerEntity('adCampaignRequests', 'stop', () =>
    apiJson(`/api/ad-studio/campaigns/${encodeURIComponent(campaignId)}/stop`, {
      method: 'POST', body
    }, { timeoutMs: TIME_CONSTANTS.API_TIMEOUT_LONG_MS })
  );
  if (serverSessionIdentityChanged(identity)) throw makeSessionChangedError();
  return entity;
}

async function apiSetAdCampaignPublishStatus(campaignId, expectedLastModified, publishStatus, metaCampaignId, operationId) {
  const identity = getServerSessionIdentity();
  const body = { expectedLastModified, operationId, publishStatus, metaCampaignId: metaCampaignId || null };
  const entity = await requestValidatedServerEntity('adCampaignRequests', 'publish-status', () =>
    apiJson(`/api/ad-studio/campaigns/${encodeURIComponent(campaignId)}/publish-status`, {
      method: 'POST', body
    }, { timeoutMs: TIME_CONSTANTS.API_TIMEOUT_LONG_MS })
  );
  if (serverSessionIdentityChanged(identity)) throw makeSessionChangedError();
  return entity;
}

// Wallet payment requests (server-authoritative; confirm is admin/gateway).
async function apiWalletPaymentRequestCreate(amountMinor, method, idempotencyKey, currency = 'USD') {
  const safeCurrency = String(currency || 'USD').toUpperCase() === 'LYD' ? 'LYD' : 'USD';
  return withRetry(() => apiJson('/api/wallet/payment-requests', {
    method: 'POST',
    body: { amountMinor, currency: safeCurrency, method, idempotencyKey }
  }, { timeoutMs: TIME_CONSTANTS.API_TIMEOUT_LONG_MS }), 2, 500);
}

async function apiWalletPaymentRequestList(scope) {
  const suffix = scope === 'pending' ? '?scope=pending' : '';
  return apiJson(`/api/wallet/payment-requests${suffix}`, { method: 'GET' });
}

async function apiWalletPaymentRequestDecide(requestId, action, providerRef, overrideMissingReceipt) {
  return apiJson(`/api/wallet/payment-requests/${encodeURIComponent(requestId)}/${encodeURIComponent(action)}`, {
    method: 'POST',
    body: action === 'confirm'
      ? { providerRef: providerRef || null, overrideMissingReceipt: !!overrideMissingReceipt }
      : {}
  }, { timeoutMs: TIME_CONSTANTS.API_TIMEOUT_LONG_MS });
}

async function apiWalletPaymentMethods() {
  return apiJson('/api/wallet/payment-requests/methods', { method: 'GET' });
}

async function apiWalletPaymentRequestGet(requestId) {
  // Hydrated row carries the base64 receipt photo — allow a slow download.
  return apiJson(`/api/wallet/payment-requests/${encodeURIComponent(requestId)}`, { method: 'GET' }, { timeoutMs: 60000 });
}

async function apiWalletPaymentRequestAttachReceipt(requestId, photo, note) {
  const body = { photo, note: note || null };
  return apiJson(`/api/wallet/payment-requests/${encodeURIComponent(requestId)}/receipt`, {
    method: 'POST',
    body
  }, { timeoutMs: mediaAwareTimeoutMs(body) });
}

async function apiPatchEntity(collection, id, updates, expectedLastModified) {
  const omitMedia = LIGHTWEIGHT_MEDIA_COLLECTIONS.has(String(collection || ''));
  const local = (Array.isArray(state[collection]) ? state[collection] : [])
    .find(row => row && String(row.id) === String(id));
  const path = `/api/collections/${encodeURIComponent(collection)}/${encodeURIComponent(id)}${omitMedia ? '?include_media=false' : ''}`;
  // Photo bodies (a delivery proof plus re-sent photos) get the 90 s budget and retry once: each retry
  // re-uploads from byte 0. adCampaignRequests keeps 90 s and two retries.
  const _isAdsStudioPatch = String(collection || '') === 'adCampaignRequests';
  const timeoutMs = _isAdsStudioPatch ? ADS_STUDIO_MEDIA_TIMEOUT_MS : mediaAwareTimeoutMs(updates);
  const _patchRetries = (!_isAdsStudioPatch && timeoutMs === ADS_STUDIO_MEDIA_TIMEOUT_MS) ? 1 : 2;
  const entity = await requestValidatedServerEntity(collection, 'patch', () =>
    withRetry(() =>
      apiJson(
        path,
        { method: 'PATCH', body: { data: updates, expectedLastModified } },
        { timeoutMs }
      )
    , _patchRetries, 500)
  );
  if (String(collection || '') === 'adCampaignRequests') entity.data = makeLightweightMediaRecord(collection, entity.data);
  else entity.data = mergeMutationInlineMedia(collection, entity.data, { ...(local || {}), ...(updates || {}) });
  return entity;
}

// Full-record update for the delete-cascade cleanup (15-modals.js). Without it,
// deleting a receipt that funded an ad crashed half-way (ReferenceError): the
// receipt survived, the ad lost its funding. apiPatchEntity adds retry + timeout.
async function apiUpdateEntity(collection, id, record) {
  return await apiPatchEntity(collection, id, record);
}

async function apiAdminRestoreEntity(collection, id, record) {
  const data = (record && typeof record === 'object') ? record : {};
  const createdAt = Number(data._created);
  const lastModified = Number(data._lastModified);
  const payload = {
    data,
    createdAt: Number.isFinite(createdAt) ? createdAt : undefined,
    createdBy: (data.createdBy !== undefined && data.createdBy !== null) ? String(data.createdBy) : undefined,
    lastModified: Number.isFinite(lastModified) ? lastModified : undefined,
    deleted: !!data._deleted
  };
  return await requestValidatedServerEntity(collection, 'restore', () =>
    apiJson(
      `/api/admin/collections/${encodeURIComponent(collection)}/${encodeURIComponent(id)}/restore`,
      { method: 'PUT', body: payload },
      { timeoutMs: 60000 }
    )
  );
}

async function apiDeleteEntity(collection, id) {
  // Retry like create/patch do — a single 20s hiccup used to silently drop a
  // deletion, letting the record resurrect from the server later.
  return await withRetry(() =>
    apiJson(`/api/collections/${encodeURIComponent(collection)}/${encodeURIComponent(id)}`, { method: 'DELETE', body: {} }, { timeoutMs: 20000 })
  , 2, 500);
}

// Soft-delete several records in ONE all-or-nothing transaction: a cascade (customer, receipts,
// ads, linked transfers) is never left half-applied by a flaky connection.
async function apiBatchDeleteEntities(items) {
  return await withRetry(() =>
    apiJson('/api/batch/delete', { method: 'POST', body: { items } }, { timeoutMs: 30000 })
  , 2, 500);
}

// Whole-backup import in ONE server transaction: a failure anywhere rolls everything back (never
// half backup, half current).
async function apiAdminBulkImport(collections) {
  return await apiJson('/api/admin/import', { method: 'POST', body: { collections } }, { timeoutMs: 120000 });
}

// Reseed the one global delta cursor only when EVERY collection completed: receipts failing while ads
// succeeded later would move it past unseen receipt changes for good.
function reseedServerCursorFromFullLoad(results, failed, preLoadWatermarks) {
  if (typeof _serverLiveSync !== 'object' || !_serverLiveSync) return false;
  const loaded = results && typeof results === 'object' ? results : {};
  const captured = preLoadWatermarks && typeof preLoadWatermarks === 'object'
    ? preLoadWatermarks
    : null;
  let watermark = 0;
  const collectionCursors = (_serverLiveSync.collectionCursors && typeof _serverLiveSync.collectionCursors === 'object')
    ? { ..._serverLiveSync.collectionCursors }
    : Object.create(null);
  for (const name of SERVER_SYNC_COLLECTIONS) {
    const entry = loaded[name];
    // Forbidden collections stay at implicit cursor zero so a future
    // permission grant fetches their entire newly-visible history.
    if (entry?.status === 403) {
      collectionCursors[name] = 0;
      continue;
    }
    // A failed collection keeps its previous cursor (normally zero on a new
    // session) so the next poll retries from the same safe position.
    if (!entry || entry.ok === false || entry.data === null) continue;
    // No pre-load watermark (old server, endpoint failure): zero, one full catch-up delta. Never
    // from snapshot rows: those requests are no atomic snapshot, their maxima no safe boundary.
    const cursor = captured && Number.isSafeInteger(Number(captured[name]))
      ? Math.max(0, Number(captured[name]))
      : 0;
    collectionCursors[name] = cursor;
  }
  for (const value of Object.values(collectionCursors)) {
    const cursor = Number(value);
    if (Number.isFinite(cursor)) watermark = Math.max(watermark, cursor);
  }
  _serverLiveSync.collectionCursors = collectionCursors;
  _serverLiveSync.serverWatermark = watermark;
  _serverLiveSync.cursor = watermark;
  _serverLiveSync.fullLoadCursorReady = !!captured;
  return !!captured;
}

// The newest live rate row sets the default rate, on a full load and on a live-sync rate delta: deleted
// rows stay in the array and are skipped, and only a finite rate above zero is taken. True = changed.
function deriveDefaultExchangeRateFromHistory() {
  const latest = (Array.isArray(state.exchangeRateHistory) ? state.exchangeRateHistory : [])
    .filter(row => row && !row._deleted)
    .sort((a, b) => new Date(b.date || 0).getTime() - new Date(a.date || 0).getTime())[0];
  const rate = parseFloat(latest?.rate);
  if (!Number.isFinite(rate) || rate <= 0 || rate === state.defaultExchangeRate) return false;
  state.defaultExchangeRate = rate;
  return true;
}

async function serverLoadAllData() {
  const loadIdentity = getServerSessionIdentity();
  const loadUserId = String(state.currentUser?.id || '');
  const loadAborted = () => (
    !loadUserId ||
    String(state.currentUser?.id || '') !== loadUserId ||
    serverSessionIdentityChanged(loadIdentity) ||
    _documentLeaving
  );
  const abortedResult = () => ({ failed: [], forbidden: [], aborted: true });
  if (loadAborted()) return abortedResult();
  // A safe boundary before any collection request; null without the endpoint (older server, outage):
  // collections then seed at zero and the poller's first pass is a full catch-up.
  let preLoadWatermarks = null;
  try {
    preLoadWatermarks = await apiGetSyncWatermarks();
  } catch (e) {
    if (e?.code === 'SERVER_SESSION_CHANGED' || loadAborted()) return abortedResult();
    if (ALBAYAN_DEBUG_MODE) console.warn('[serverLoadAllData] Watermarks unavailable; using since=0 catch-up:', e?.message || e);
  }
  if (loadAborted()) return abortedResult();
  // IMPORTANT: one failed collection never fails the whole app: load what we can, show one warning.
  const forbidden = [];
  const failed = [];
  // A list this account cannot read is not requested: the server's watermark answer leaves it out AND
  // the app's own rule (the one the poller obeys) agrees. Either one in doubt, or no answer: ask.
  const mayRead = preLoadWatermarks && getAuthorizedServerSyncCollections();
  // A failed refresh NEVER wipes existing data (no "data disappears then comes back").
  const hadCounts = {
    ads: Array.isArray(state.ads) ? state.ads.length : 0,
    receipts: Array.isArray(state.receipts) ? state.receipts.length : 0,
    customers: Array.isArray(state.customers) ? state.customers.length : 0,
    pages: Array.isArray(state.pages) ? state.pages.length : 0,
    exchangeRateHistory: Array.isArray(state.exchangeRateHistory) ? state.exchangeRateHistory.length : 0,
    users: Array.isArray(state.users) ? state.users.length : 0,
    clothesProducts: Array.isArray(state.clothesProducts) ? state.clothesProducts.length : 0,
    clothesShipments: Array.isArray(state.clothesShipments) ? state.clothesShipments.length : 0,
    clothesOrders: Array.isArray(state.clothesOrders) ? state.clothesOrders.length : 0,
    clothesSettings: Array.isArray(state.clothesSettings) ? state.clothesSettings.length : 0,
  };
  // #region agent log
  const _loadStartTime = Date.now();
  const _timings = {};
  // #endregion
  const safeLoad = async (collection) => {
    // #region agent log
    const _start = Date.now();
    // #endregion
    if (mayRead && !(collection in preLoadWatermarks) && !mayRead.includes(collection)) {
      forbidden.push(collection);
      return { ok: true, collection, data: [], status: 403 };  // the same outcome as the server's refusal
    }
    try {
      const result = await apiLoadCollectionAll(collection, { forceRefresh: true });
      if (loadAborted()) return { ok: false, collection, data: null, aborted: true };
      // #region agent log
      _timings[collection] = { durationMs: Date.now() - _start, count: Array.isArray(result) ? result.length : 0, ok: true };
      if (ALBAYAN_DEBUG_MODE && typeof window.__albayanDebugEmit === 'function') {
        window.__albayanDebugEmit('H4', 'script.js:safeLoad:success', `Collection ${collection} loaded`, {
          collection,
          durationMs: Date.now() - _start,
          count: Array.isArray(result) ? result.length : 0
        });
      }
      // #endregion
      return { ok: true, collection, data: Array.isArray(result) ? result : [], status: 200 };
    } catch (e) {
      if (e?.code === 'SERVER_SESSION_CHANGED' || loadAborted()) {
        return { ok: false, collection, data: null, aborted: true };
      }
      const status = e?.status;
      // #region agent log
      _timings[collection] = { durationMs: Date.now() - _start, status: status || null, error: e?.message || 'unknown', ok: false };
      if (ALBAYAN_DEBUG_MODE && typeof window.__albayanDebugEmit === 'function') {
        window.__albayanDebugEmit('H1', 'script.js:safeLoad:error', `Collection ${collection} FAILED`, {
          collection,
          durationMs: Date.now() - _start,
          status: status || null,
          error: e?.message || 'unknown',
          name: e?.name || 'Error'
        });
      }
      // #endregion
      if (status === 403) {
        forbidden.push(String(collection || ''));
        // Forbidden is not a transient failure: do not keep previously cached data (avoid leaking data).
        return { ok: true, collection, data: [], status: 403 };
      }
      failed.push({ collection: String(collection || ''), status: status || null, message: e?.message || 'Request failed' });
      // Transient failure: keep existing data by returning null (do NOT wipe state)
      return { ok: false, collection, data: null, status: status || null, error: e };
    }
  };

  // Parallel for a faster initial load, but bounded so the server is not overwhelmed.
  const results = {};
  const collections = SERVER_SYNC_COLLECTIONS;
  const CONCURRENCY = SERVER_API.initialLoadConcurrency || 3;

  // Show loading progress
  let loadedCount = 0;
  const updateProgress = (collection) => {
    loadedCount++;
    const pct = Math.round((loadedCount / collections.length) * 100);
    // Update any loading indicator if present
    const progressEl = document.getElementById('loading-progress');
    if (progressEl) progressEl.textContent = state.language === 'ar' ? `جارٍ تحميل البيانات... ${pct}%` : `Loading data... ${pct}%`;
  };

  for (let i = 0; i < collections.length; i += CONCURRENCY) {
    if (loadAborted()) return abortedResult();
    const batch = collections.slice(i, i + CONCURRENCY);
    const batchResults = await Promise.all(batch.map(async (c) => {
      const result = await safeLoad(c);
      if (!loadAborted()) updateProgress(c);
      return result;
    }));
    if (loadAborted() || batchResults.some(r => r?.aborted)) return abortedResult();
    batchResults.forEach((r) => {
      if (r && r.collection) results[r.collection] = r;
    });

    // Apply data immediately after each batch for progressive rendering
    for (const r of batchResults) {
      if (r && r.collection && r.data !== null) {
        state[r.collection] = r.data;
        clearCollectionCorruption(r.collection); // authoritative complete server copy repairs the cache
        markCollectionDirty(r.collection);
      }
    }
  }

  // Overwrite only with data actually received: a failed collection (data === null) keeps its rows.
  for (const c of collections) {
    const r = results[c];
    if (r && r.data !== null) {
      state[c] = r.data;
    } else {
      // Keep existing; ensure it's at least an array to avoid downstream crashes
      if (!Array.isArray(state[c])) state[c] = [];
    }
  }
  // A driver's poll skips a download equal to the payload it installed last, and these lists replaced
  // it: its next poll replaces them, or a job unassigned meanwhile (manual Sync) stays listed for good.
  _serverLiveSync.lastDeliverySig = _serverLiveSync.deliveryMarks = null;

  deriveDefaultExchangeRateFromHistory();

  // Login, manual refresh and permission reloads all apply legacy-shape compatibility, not only startup.
  migrateOldDataFormats();

  // Users list for UI (delivery assignment, etc.)
  if (loadAborted()) return abortedResult();
  try {
    // A full load (manual Sync) skips the 30 s cache; a failed read still falls back to it.
    const usersList = await apiListUsersForUi(true);
    if (loadAborted()) return abortedResult();
    if (Array.isArray(usersList)) {
      // Ensure current user is present and retains permissions
      const byId = new Map();
      for (const u of usersList) {
        if (u && u.id) byId.set(u.id, u);
      }
      if (state.currentUser?.id) byId.set(state.currentUser.id, { ...byId.get(state.currentUser.id), ...state.currentUser });
      state.users = Array.from(byId.values());
    }
  } catch (e) {
    if (e?.code === 'SERVER_SESSION_CHANGED' || loadAborted()) return abortedResult();
    failed.push({ collection: 'users', status: e?.status || null, message: e?.message || 'Failed to load users' });
  }
  if (loadAborted()) return abortedResult();
  // ALWAYS keep the current user (with their login-response permissions) in state.users, even when
  // the users-list fetch failed: hasPermission and the sidebar read it, or that failure locks the UI.
  if (typeof upsertCurrentUserIntoUsers === 'function') upsertCurrentUserIntoUsers();

  if (loadAborted()) return abortedResult();
  if (failed.length === 0) {
    state.serverLastSyncAt = new Date().toISOString();
    state.serverLastSyncErrorAt = null;
  } else {
    state.serverLastSyncErrorAt = new Date().toISOString();
  }

  // Reseed the live-sync cursor from the server's last_modified (the ONLY skew-free source): it fixes
  // a cursor startServerLiveSync estimated too high on a clock-skewed device.
  try {
    if (loadAborted()) return abortedResult();
    reseedServerCursorFromFullLoad(results, failed, preLoadWatermarks);
  } catch (_) {}

  // Cache server data locally (IndexedDB) for performance (optional)
  if (loadAborted()) return abortedResult();
  if (db) {
    markAllCollectionsDirty();
    await flushDirtyCollections();
  }

  // One clean warning (avoid spam). These are user-specific and expected sometimes.
  if (loadAborted()) return abortedResult();
  if (forbidden.length) {
    // Admins only (troubleshooting): the details would leak the permission structure to other users.
    if (isCurrentUserAdmin()) {
      showNotification(
        state.language === 'ar' ? 'وصول محدود' : 'Limited Access',
        state.language === 'ar'
          ? `حسابك لا يمكنه الوصول إلى: ${forbidden.join(', ')}. اطلب من المسؤول منح الصلاحيات.`
          : `Your account cannot access: ${forbidden.join(', ')}. Ask an Admin to grant permissions.`,
        'warning'
      );
    }
  }
  if (failed.length) {
    // Only warn if a collection is STILL empty (no cached data to show).
    const unique = Array.from(new Set(failed.map(x => x.collection))).filter(Boolean);
    const names = unique.filter((name) => {
      const n = String(name || '');
      if (n === 'users') {
        return !Array.isArray(state.users) || state.users.length === 0;
      }
      const arr = state[n];
      const hasNow = Array.isArray(arr) && arr.length > 0;
      const hadBefore = Number(hadCounts[n] || 0) > 0;
      // If we had data before or still have data now, do not show a scary warning toast.
      return !(hasNow || hadBefore);
    });
    if (names.length) {
    showNotification(
      state.language === 'ar' ? 'تحذير السيرفر' : 'Server Warning',
      state.language === 'ar'
        ? `فشل تحميل بعض البيانات: ${names.join(', ')}. يمكنك تجربة التحديث.`
        : `Some data failed to load: ${names.join(', ')}. You can try Refresh.`,
      'warning'
    );
  }
  }
  // #region agent log
  if (ALBAYAN_DEBUG_MODE && typeof window.__albayanDebugEmit === 'function') {
    window.__albayanDebugEmit('H4', 'script.js:serverLoadAllData:end', 'All collections load completed', {
      totalDurationMs: Date.now() - _loadStartTime,
      timings: _timings,
      failedCount: failed.length,
      forbiddenCount: forbidden.length,
      failed
    });
  }
  // #endregion
  // Let callers (login flow) distinguish a clean load from a partial one so
  // they don't show "All data synchronized successfully" over missing data.
  if (loadAborted()) return abortedResult();
  if (typeof queueNativeReminderSync === 'function') queueNativeReminderSync();
  if (failed.length === 0 && Number.isSafeInteger(preLoadWatermarks?.dataCompatibilityVersion)) {
    _serverLiveSync.dataCompatibilityVersion = preLoadWatermarks.dataCompatibilityVersion;
    _serverLiveSync.lastCompatibilityCheckAt = Date.now();
  }
  return { failed, forbidden };
}

// ---- SYSTEM-BROWSER APP LOGIN (Phase 2) ----
// Optional sign-in for the packaged apps: the hosted login page opens in Safari/Chrome and
// returns via the albayan://auth deep link with a ONE-TIME code; the app exchanges code+verifier
// (PKCE-style) for the same HttpOnly session. NATIVE = startAppBrowserLogin / deep-link
// handling; WEB = detects ?app_login=1, mints the handoff code, renders "return to app".

const APP_LOGIN_DEEP_LINK = 'albayan://auth';
// Native app: the pending {state, verifier} lives in Keychain/Keystore (Android restores the activity
// without web storage); the browser build keeps a localStorage fallback.
const APP_LOGIN_PENDING_KEY = 'albayan_app_login_pending';
// Web page: the app's sign-in request {state, challenge} while the user
// authenticates. sessionStorage: tab-scoped and gone when the tab closes.
const APP_LOGIN_WEB_REQUEST_KEY = 'albayan_app_login_request';
const APP_LOGIN_REQUEST_TTL_MS = 10 * 60 * 1000;

let _appLoginCallbackQueue = '';
let _appLoginDrainAttempts = 0;
let _appLoginExchangeBusy = false;
let _appLoginPendingCache = null;
let _appLoginPendingHydrated = false;
// Start with the app-owned form so Albayan opens like a normal native app.
// The system-browser flow remains available for password managers and SSO.
let _nativeLoginMode = 'form';

// Secure-browser sign-in is available only in server mode (a local-only
// override has no server to sign in to).
function isSystemBrowserLoginEnabled() {
  return !!(typeof Platform !== 'undefined' && Platform.isCapacitor && isServerModeEnabled());
}

// Unbiased random lowercase-hex token (n bytes -> 2n hex chars).
function _appLoginRandomHex(nBytes) {
  const n = Math.max(8, Number(nBytes) || 32);
  try {
    const bytes = new Uint8Array(n);
    crypto.getRandomValues(bytes);
    let out = '';
    for (let i = 0; i < bytes.length; i++) out += (bytes[i] + 256).toString(16).slice(1);
    return out;
  } catch (_) {
    // Only test sandboxes lack crypto (Capacitor WebViews have it).
    let out = '';
    while (out.length < n * 2) out += Math.floor(Math.random() * 16).toString(16);
    return out.slice(0, n * 2);
  }
}

// SHA-256 hex: WebCrypto (the app WebViews' secure context), else the 02-security.js pure-JS fallback
// (insecure test/LAN origins).
async function _appLoginSha256Hex(value) {
  const data = new TextEncoder().encode(String(value));
  let digest;
  if (globalThis.crypto && globalThis.crypto.subtle) {
    digest = new Uint8Array(await crypto.subtle.digest('SHA-256', data));
  } else if (typeof _albFallbackSha256 === 'function') {
    digest = _albFallbackSha256(data);
  } else {
    throw new Error('SHA-256 unavailable');
  }
  let out = '';
  for (let i = 0; i < digest.length; i++) out += (digest[i] + 256).toString(16).slice(1);
  return out;
}

// ---------- NATIVE SIDE (packaged app) ----------

function _validateAppLoginPending(value) {
  try {
    const parsed = typeof value === 'string' ? JSON.parse(value) : value;
    const stateToken = String((parsed && parsed.state) || '');
    const verifier = String((parsed && parsed.verifier) || '');
    const createdAt = Number(parsed && parsed.createdAt) || 0;
    if (!/^[0-9a-f]{32,128}$/.test(stateToken) || !/^[0-9a-f]{32,128}$/.test(verifier)) return null;
    if (!createdAt || Date.now() - createdAt > APP_LOGIN_REQUEST_TTL_MS) return null;
    return { state: stateToken, verifier: verifier, createdAt: createdAt };
  } catch (_) {
    return null;
  }
}

function _readAppLoginPending() {
  if (isPackagedMobileApp()) return _appLoginPendingCache;
  try { return _validateAppLoginPending(localStorage.getItem(APP_LOGIN_PENDING_KEY)); }
  catch (_) { return null; }
}

async function readAppLoginPendingAsync() {
  if (!isPackagedMobileApp()) return _readAppLoginPending();
  if (_appLoginPendingHydrated) return _appLoginPendingCache;
  _appLoginPendingHydrated = true;
  let pending = null;
  if (typeof nativeSecureGet === 'function') {
    pending = _validateAppLoginPending(await nativeSecureGet(APP_LOGIN_PENDING_KEY));
  }
  // Migrate a request created by an older release, then erase the web copy.
  if (!pending) {
    try { pending = _validateAppLoginPending(localStorage.getItem(APP_LOGIN_PENDING_KEY)); } catch (_) {}
    if (pending && typeof nativeSecureSet === 'function') {
      const migrated = await nativeSecureSet(APP_LOGIN_PENDING_KEY, pending);
      if (!migrated) pending = null;
    }
  }
  try { localStorage.removeItem(APP_LOGIN_PENDING_KEY); } catch (_) {}
  _appLoginPendingCache = pending;
  return pending;
}

async function hydrateAppLoginPendingFromSecureStorage() {
  const before = _appLoginPendingCache;
  await readAppLoginPendingAsync();
  // Only once init() settles (its last render() shows it): earlier, no session was known.
  if (before !== _appLoginPendingCache && window.__albayanInitSettled === true && typeof render === 'function') {
    try { render(); } catch (_) {}
  }
}

async function _storeAppLoginPending(pending) {
  const validated = _validateAppLoginPending(pending);
  if (!validated) return false;
  if (isPackagedMobileApp()) {
    if (typeof nativeSecureSet !== 'function') return false;
    const saved = await nativeSecureSet(APP_LOGIN_PENDING_KEY, validated);
    if (saved) {
      _appLoginPendingCache = validated;
      _appLoginPendingHydrated = true;
      try { localStorage.removeItem(APP_LOGIN_PENDING_KEY); } catch (_) {}
    }
    return saved;
  }
  try {
    localStorage.setItem(APP_LOGIN_PENDING_KEY, JSON.stringify(validated));
    return true;
  } catch (_) { return false; }
}

function clearAppBrowserLoginPending() {
  _appLoginPendingCache = null;
  _appLoginPendingHydrated = true;
  if (isPackagedMobileApp() && typeof nativeSecureRemove === 'function') {
    nativeSecureRemove(APP_LOGIN_PENDING_KEY).catch(() => {});
  }
  try { localStorage.removeItem(APP_LOGIN_PENDING_KEY); } catch (_) {}
}

// The native login screen shows a waiting card while a browser round-trip
// is pending, and a busy card while the code exchange runs.
function isAppBrowserLoginWaiting() {
  return !!_readAppLoginPending();
}
function isAppBrowserLoginExchanging() {
  return _appLoginExchangeBusy === true;
}

async function _openInSystemBrowser(url) {
  if (isPackagedMobileApp() && typeof openNativeBrowser === 'function') {
    return await openNativeBrowser(url);
  }
  // Capacitor opens external-origin _blank navigations in Safari/Chrome, as the login screen's
  // privacy-policy links already do in the packaged app.
  try {
    const win = window.open(url, '_blank');
    if (win) return true;
  } catch (_) {}
  try {
    const a = document.createElement('a');
    a.href = url;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    document.body.appendChild(a);
    a.click();
    a.remove();
    return true;
  } catch (_) {
    return false;
  }
}

// Kick off the Sabil-style sign-in: mint state+verifier, remember them
// device-locally, and open the hosted login page with the CHALLENGE only.
async function startAppBrowserLogin() {
  if (!isSystemBrowserLoginEnabled()) return false;
  try {
    const existing = await readAppLoginPendingAsync();
    let stateToken;
    let verifier;
    if (existing) {
      // Re-tapping "Open browser again" keeps the SAME pending request so a
      // login already in progress in the browser can still come back.
      stateToken = existing.state;
      verifier = existing.verifier;
    } else {
      stateToken = _appLoginRandomHex(16);
      verifier = _appLoginRandomHex(32);
      const stored = await _storeAppLoginPending({
        state: stateToken,
        verifier: verifier,
        createdAt: Date.now()
      });
      if (!stored) {
        showNotification(
          state.language === 'ar' ? 'التخزين غير متاح' : 'Storage Unavailable',
          state.language === 'ar'
            ? 'تعذّر بدء تسجيل الدخول عبر المتصفح. استخدم تسجيل الدخول داخل التطبيق.'
            : 'Could not start browser sign-in. Use in-app sign-in instead.',
          'error'
        );
        return false;
      }
    }
    const challenge = await _appLoginSha256Hex(verifier);
    const base = getServerBaseUrl() || MOBILE_SERVER_URL;
    const url = base + '/?app_login=1'
      + '&app_state=' + encodeURIComponent(stateToken)
      + '&app_challenge=' + encodeURIComponent(challenge)
      + '&app_platform=' + encodeURIComponent((typeof Platform !== 'undefined' && Platform.platform) || 'app');
    const opened = await _openInSystemBrowser(url);
    if (!opened) {
      clearAppBrowserLoginPending();
      showNotification(
        state.language === 'ar' ? 'تعذّر فتح المتصفح' : 'Could Not Open Browser',
        state.language === 'ar'
          ? 'لم يتمكن التطبيق من فتح المتصفح. استخدم تسجيل الدخول داخل التطبيق.'
          : 'The app could not open the browser. Use in-app sign-in instead.',
        'error'
      );
    }
    render();
    return opened;
  } catch (e) {
    clearAppBrowserLoginPending();
    console.warn('[AppLogin] start failed:', e?.message || e);
    showNotification(
      state.language === 'ar' ? 'خطأ' : 'Error',
      state.language === 'ar' ? 'تعذّر بدء تسجيل الدخول عبر المتصفح.' : 'Could not start browser sign-in.',
      'error'
    );
    render();
    return false;
  }
}

function cancelAppBrowserLogin() {
  clearAppBrowserLoginPending();
  render();
}

function isAppLoginCallbackUrl(url) {
  return /^albayan:\/\/auth([/?#]|$)/i.test(String(url || ''));
}

// Parse albayan://auth?code=...&state=... defensively (custom-scheme URLs
// parse inconsistently across WebViews, so never rely on new URL()).
function _parseAppLoginCallback(url) {
  const raw = String(url || '');
  const q = raw.indexOf('?');
  if (q < 0) return null;
  let query = raw.slice(q + 1);
  const h = query.indexOf('#');
  if (h >= 0) query = query.slice(0, h);
  let params;
  try { params = new URLSearchParams(query); } catch (_) { return null; }
  const code = String(params.get('code') || '');
  const stateToken = String(params.get('state') || '');
  if (!/^[A-Za-z0-9._~-]{20,256}$/.test(code)) return null;
  if (!/^[0-9a-f]{16,128}$/.test(stateToken)) return null;
  return { code: code, state: stateToken };
}

// Deep-link entry point (appUrlOpen + cold-start launch URL). Queues the
// callback until init() has settled server mode and storage, because the
// exchange runs the full post-login pipeline.
function handleAppLoginDeepLink(url) {
  if (!isAppLoginCallbackUrl(url)) return false;
  _appLoginCallbackQueue = String(url);
  _appLoginDrainAttempts = 0;
  _drainAppLoginCallbackQueue();
  return true;
}

function _drainAppLoginCallbackQueue() {
  if (!_appLoginCallbackQueue) return;
  if (window.__albayanInitSettled !== true) {
    // Cold start: init() is still probing the server / restoring storage.
    if (_appLoginDrainAttempts++ < 240) setTimeout(_drainAppLoginCallbackQueue, 250);
    else _appLoginCallbackQueue = '';
    return;
  }
  const url = _appLoginCallbackQueue;
  _appLoginCallbackQueue = '';
  _processAppLoginCallback(url).catch((e) => {
    console.warn('[AppLogin] callback processing failed:', e?.message || e);
  });
}

const APP_LOGIN_HANDLED_LAUNCH_KEY = 'albayan_app_login_handled_launch';
function _markAppLoginLaunchHandled(url) { try { sessionStorage.setItem(APP_LOGIN_HANDLED_LAUNCH_KEY, String(url || '')); } catch (_) {} }
function _isAppLoginLaunchHandled(url) { try { return !!url && sessionStorage.getItem(APP_LOGIN_HANDLED_LAUNCH_KEY) === String(url); } catch (_) { return false; } }

async function _processAppLoginCallback(url) {
  if (_appLoginExchangeBusy) return;
  _markAppLoginLaunchHandled(url);
  if (typeof state !== 'undefined' && state.currentUser) {
    // Already signed in (e.g. stale link re-opened) — nothing to do.
    clearAppBrowserLoginPending();
    if (typeof closeNativeBrowser === 'function') closeNativeBrowser();
    return;
  }
  const parsed = _parseAppLoginCallback(url);
  const pending = await readAppLoginPendingAsync();
  const isAr = typeof state !== 'undefined' && state.language === 'ar';
  if (!parsed || !pending || parsed.state !== pending.state) {
    // Never exchange a code this app did not request (state binding). A
    // foreign or stale link must not cancel a real pending sign-in either:
    // any page could otherwise open albayan://auth and burn it.
    showNotification(
      isAr ? 'رابط غير مطابق' : 'Sign-In Link Ignored',
      isAr ? 'هذا الرابط لا يطابق طلب تسجيل الدخول الحالي. ابدأ من التطبيق مرة أخرى.' : 'This link does not match the current sign-in request. Start from the app again.',
      'error'
    );
    if (typeof render === 'function') render();
    return;
  }
  _appLoginExchangeBusy = true;
  if (typeof closeNativeBrowser === 'function') closeNativeBrowser();
  try { if (typeof render === 'function') render(); } catch (_) {}
  try {
    await completeAppBrowserLogin(parsed.code, pending.verifier);
  } finally {
    _appLoginExchangeBusy = false;
    clearAppBrowserLoginPending();
    if (typeof state === 'undefined' || !state.currentUser) {
      try { if (typeof render === 'function') render(); } catch (_) {}
    }
  }
}

async function apiAppLoginExchange(code, verifier) {
  const res = await apiJson(
    '/api/auth/app-login/exchange',
    { method: 'POST', body: { code: code, verifier: verifier } },
    { timeoutMs: 15000 }
  );
  return (res && res.user) || null;
}

// Register the albayan:// deep-link listeners (packaged app only). Called
// from setupMobileRuntime(); safe to call multiple times.
let _appLoginDeepLinksReady = false;
async function setupAppLoginDeepLinks() {
  if (_appLoginDeepLinksReady) return;
  if (!(typeof Platform !== 'undefined' && Platform.isCapacitor)) return;
  const App = (typeof getCapacitorAppPlugin === 'function') ? getCapacitorAppPlugin() : null;
  if (!App) return;
  _appLoginDeepLinksReady = true;
  try {
    if (App.addListener) {
      await App.addListener('appUrlOpen', (event) => {
        try { handleAppLoginDeepLink(event && event.url); } catch (_) {}
      });
    }
  } catch (e) {
    console.warn('[AppLogin] appUrlOpen listener unavailable:', e?.message || e);
  }
  try {
    // Cold start: the deep link may have LAUNCHED the app instead of
    // resuming it — the listener above never fires for that first URL.
    if (App.getLaunchUrl) {
      // Capacitor keeps the last opened URL for the native process's life: a WebView reload would
      // replay a handled link. sessionStorage lives exactly as long.
      const launch = await App.getLaunchUrl();
      if (launch && launch.url && !_isAppLoginLaunchHandled(launch.url)) handleAppLoginDeepLink(launch.url);
    }
  } catch (_) {}
}

// ---------- WEB SIDE (page opened in the system browser) ----------

// Called early in init(): capture ?app_login=1&app_state=&app_challenge=
// into sessionStorage and scrub the parameters from the address bar so they
// never linger in history/bookmarks/share sheets.
function detectAppLoginRequestFromUrl() {
  if (typeof Platform !== 'undefined' && Platform.isCapacitor) return;
  let params;
  try { params = new URLSearchParams(window.location.search || ''); } catch (_) { return; }
  if (params.get('app_login') !== '1') return;
  const stateToken = String(params.get('app_state') || '');
  const challenge = String(params.get('app_challenge') || '');
  const platform = String(params.get('app_platform') || '').slice(0, 16);
  if (/^[0-9a-f]{16,128}$/.test(stateToken) && /^[0-9a-f]{64}$/.test(challenge)) {
    try {
      sessionStorage.setItem(APP_LOGIN_WEB_REQUEST_KEY, JSON.stringify({
        state: stateToken,
        challenge: challenge,
        platform: platform,
        createdAt: Date.now()
      }));
    } catch (_) { /* storage blocked: banner/handoff simply won't appear */ }
  }
  try {
    ['app_login', 'app_state', 'app_challenge', 'app_platform'].forEach((k) => params.delete(k));
    const qs = params.toString();
    window.history.replaceState(
      window.history.state,
      '',
      window.location.pathname + (qs ? '?' + qs : '')
    );
  } catch (_) {}
}

function getPendingAppLoginRequest() {
  try {
    const raw = sessionStorage.getItem(APP_LOGIN_WEB_REQUEST_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    const stateToken = String((parsed && parsed.state) || '');
    const challenge = String((parsed && parsed.challenge) || '');
    const createdAt = Number(parsed && parsed.createdAt) || 0;
    if (!/^[0-9a-f]{16,128}$/.test(stateToken) || !/^[0-9a-f]{64}$/.test(challenge)) return null;
    if (!createdAt || Date.now() - createdAt > APP_LOGIN_REQUEST_TTL_MS) {
      clearPendingAppLoginRequest();
      return null;
    }
    return {
      state: stateToken,
      challenge: challenge,
      platform: String((parsed && parsed.platform) || '').slice(0, 16),
      createdAt: createdAt
    };
  } catch (_) {
    return null;
  }
}

function clearPendingAppLoginRequest() {
  try { sessionStorage.removeItem(APP_LOGIN_WEB_REQUEST_KEY); } catch (_) {}
}

async function apiAppLoginHandoff(challenge, platform, consumeSession) {
  const res = await apiJson(
    '/api/auth/app-login/handoff',
    { method: 'POST', body: { challenge: challenge, platform: platform || null, consumeSession: !!consumeSession } },
    { timeoutMs: 12000 }
  );
  return (res && res.code) || '';
}

function _appLoginReturnDeepLink(code, stateToken) {
  return APP_LOGIN_DEEP_LINK
    + '?code=' + encodeURIComponent(String(code))
    + '&state=' + encodeURIComponent(String(stateToken));
}

function albayanReturnToApp() {
  const ret = window.__albayanAppLoginReturn;
  if (!ret || !ret.code) return;
  try { window.location.href = _appLoginReturnDeepLink(ret.code, ret.state); } catch (_) {}
}

// "You're signed in — return to the app" surface. Stored on window so any
// stray render() re-paints IT (renderLogin short-circuits to this) instead
// of dropping the user back onto a login form.
function _renderAppLoginReturnHTML() {
  const ret = window.__albayanAppLoginReturn;
  if (!ret) return '';
  const isAr = state.language === 'ar';
  const name = Security.escapeHtml(String(ret.name || ''));
  return `
    <div class="min-h-screen flex items-center justify-center p-4">
      <div class="w-full max-w-md">
        <div class="glass-panel w-full p-8 rounded-3xl animate-fade-in-up text-center">
          <div class="mx-auto mb-5 flex h-16 w-16 items-center justify-center rounded-2xl bg-emerald-100 text-emerald-700 dark:bg-emerald-900/40 dark:text-emerald-300">
            <i data-lucide="check" class="h-8 w-8" aria-hidden="true"></i>
          </div>
          <h1 class="text-2xl font-extrabold text-slate-900 dark:text-white">
            ${isAr ? 'تم تسجيل الدخول' : 'You are signed in'}
          </h1>
          ${name ? `<p class="mt-2 text-sm text-slate-600 dark:text-slate-300">${name}</p>` : ''}
          <p class="mt-3 text-sm leading-6 text-slate-600 dark:text-slate-300">
            ${isAr ? 'جارٍ إرجاعك إلى تطبيق البيان...' : 'Returning you to the Albayan app...'}
          </p>
          <button type="button" onclick="albayanReturnToApp()"
            class="mt-6 min-h-12 w-full btn-shine alb-btn-primary rounded-xl px-5 py-3 font-extrabold text-white">
            ${isAr ? 'فتح تطبيق البيان' : 'Open the Albayan app'}
          </button>
          <p class="mt-4 text-xs text-slate-400">
            ${isAr ? 'يمكنك إغلاق هذا التبويب بعد فتح التطبيق.' : 'You can close this tab once the app opens.'}
          </p>
        </div>
      </div>
    </div>`;
}

function renderAppLoginReturnScreen(user, code, stateToken, consumed) {
  window.__albayanAppLoginReturn = {
    code: String(code),
    state: String(stateToken),
    name: String((user && user.name) || ''),
    // Only a fresh-login tab (session consumed) keeps this screen; a kept session signs out normally.
    consumed: !!consumed
  };
  const app = document.getElementById('app');
  if (app) {
    app.innerHTML = _renderAppLoginReturnHTML();
    try { if (typeof IconQueue !== 'undefined') IconQueue.schedule(app); } catch (_) {}
  }
  // Automatic bounce back into the app; the button stays as the fallback
  // for browsers that block scripted custom-scheme navigations.
  albayanReturnToApp();
}

// Hook for the login flows: when this browser tab is an app sign-in
// round-trip, mint the one-time code and bounce back instead of loading the
// full workspace here. Returns true when the handoff took over the screen.
async function maybeCompleteAppLoginHandoff(user, consumeSession) {
  const request = getPendingAppLoginRequest();
  if (!request) return false;
  try {
    const code = await apiAppLoginHandoff(request.challenge, request.platform, consumeSession);
    if (!code) throw new Error('No handoff code returned');
    clearPendingAppLoginRequest();
    renderAppLoginReturnScreen(user, code, request.state, consumeSession);
    return true;
  } catch (e) {
    console.warn('[AppLogin] handoff failed:', e?.message || e);
    clearPendingAppLoginRequest();
    showNotification(
      state.language === 'ar' ? 'تعذّر الرجوع إلى التطبيق' : 'Could Not Return to the App',
      state.language === 'ar'
        ? 'تعذّر تسليم تسجيل الدخول إلى التطبيق. ابدأ من التطبيق مرة أخرى.'
        : 'The sign-in could not be handed back to the app. Start again from the app.',
      'error'
    );
    return false;
  }
}

// Web session already signed in when an app sign-in request arrives: ask
// before handing that session to the app (never silently — the link could
// have been opened into someone else's signed-in browser).
function maybeOfferAppLoginHandoffForActiveSession() {
  if (typeof state === 'undefined' || !state.currentUser) return false;
  if (typeof Platform !== 'undefined' && Platform.isCapacitor) return false;
  const request = getPendingAppLoginRequest();
  if (!request) return false;
  if (document.getElementById('app-login-handoff-confirm')) return true;
  const isAr = state.language === 'ar';
  const name = Security.escapeHtml(String(state.currentUser.name || state.currentUser.email || ''));
  const overlay = document.createElement('div');
  overlay.id = 'app-login-handoff-confirm';
  overlay.setAttribute('role', 'alertdialog');
  overlay.setAttribute('aria-modal', 'true');
  overlay.className = 'fixed inset-0 z-[200] flex items-center justify-center bg-slate-900/60 p-4';
  overlay.innerHTML = `
    <div class="glass-panel w-full max-w-sm rounded-3xl p-6 text-center">
      <div class="mx-auto mb-4 flex h-14 w-14 items-center justify-center rounded-2xl bg-indigo-100 text-indigo-700 dark:bg-indigo-900/40 dark:text-indigo-300">
        <i data-lucide="smartphone" class="h-7 w-7" aria-hidden="true"></i>
      </div>
      <h2 class="text-xl font-extrabold text-slate-900 dark:text-white">
        ${isAr ? 'تسجيل الدخول إلى تطبيق البيان؟' : 'Sign in to the Albayan app?'}
      </h2>
      <p class="mt-2 text-sm text-slate-600 dark:text-slate-300">
        ${isAr ? `سيتم تسجيل دخول التطبيق على هذا الهاتف باسم ${name}.` : `The app on this phone will be signed in as ${name}.`}
      </p>
      <button type="button" onclick="albayanConfirmAppHandoff()"
        class="mt-5 min-h-12 w-full btn-shine alb-btn-primary rounded-xl px-5 py-3 font-extrabold text-white">
        ${isAr ? 'متابعة إلى التطبيق' : 'Continue to the app'}
      </button>
      <button type="button" onclick="albayanDeclineAppHandoff()"
        class="mt-3 min-h-11 w-full rounded-xl px-5 py-2 font-bold text-slate-500 hover:text-slate-700 dark:text-slate-300">
        ${isAr ? 'ليس الآن' : 'Not now'}
      </button>
    </div>`;
  document.body.appendChild(overlay);
  try { if (typeof IconQueue !== 'undefined') IconQueue.schedule(overlay); } catch (_) {}
  return true;
}

async function albayanConfirmAppHandoff() {
  const request = getPendingAppLoginRequest();
  document.getElementById('app-login-handoff-confirm')?.remove();
  if (!request || !state.currentUser) return;
  await maybeCompleteAppLoginHandoff(state.currentUser);
}

function albayanDeclineAppHandoff() {
  clearPendingAppLoginRequest();
  document.getElementById('app-login-handoff-confirm')?.remove();
}
