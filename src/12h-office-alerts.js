// OFFICE ALERTS (lazy, admin-tools.js): the "alerts" view.
// The server checks the office's records on a schedule and keeps one alert for each thing that needs a
// person (server/office_alerts.py). This screen lists the alerts this account may see, lets a person
// acknowledge one, and gives the Admin the limits, the channel switch and "Check now".
// It never writes a receipt, an ad or a customer. A name is shown only for a record this device holds
// and this account may see; anything else is shown by its reference alone.

// The list on screen. A new object is made at sign-out, for another account and for the other filter:
// an answer that belongs to an object no longer here is dropped (see `mine` in each request). An
// acknowledge belongs to the sign-in, not to a filter: its answer lands on the list shown when it arrives.
function officeAlertsNewList(filter = 'open') {
  return {
    userId: String(state.currentUser?.id || ''),
    filter,             // 'open' | 'all'
    rows: [],           // newest first, in the server's order
    nextBefore: '',     // what "Show older" sends; '' when nothing is older
    older: false,       // older pages were added under the first one
    loaded: false,
    loadedAt: 0,
    reading: '',        // '' | 'first' | 'older': one read at a time
    error: '',
    errorOlder: false,
    failedAt: 0,
    stale: false,       // the open count moved (officeAlertsOnPulse) or a row changed during a read
    changes: 0,         // answers to "Acknowledge" so far: a list read that started before one is not shown
    acking: new Set(),  // ids being acknowledged; Open/All keeps the same set (officeAlertsSetFilter)
    openCount: null,
    lastCheckAt: null,
    enabled: null,
    channelConfigured: null
  };
}

// The Admin's settings card. `typed`, `flags` and `kinds` hold only what the Admin changed and has not saved.
function officeAlertsNewSettings() {
  return {
    userId: String(state.currentUser?.id || ''),
    loaded: false,
    reading: false,
    error: '',
    failedAt: 0,
    server: null,       // the settings as the server last gave them
    version: null,
    channelConfigured: null,
    typed: {},          // number box -> its text
    flags: {},          // 'enabled' | 'sendToChannel' -> chosen
    kinds: {},          // kind -> chosen
    problems: {},       // number box -> true after a Save that found it out of range
    saving: false,
    checking: false,
    check: null,        // the last "Check now": { raised, resolved, openCount, busy }
    checkProblem: ''
  };
}

let _officeAlertsList = officeAlertsNewList();
let _officeAlertsSettings = officeAlertsNewSettings();

// Number boxes of the settings card: name, lowest, highest. The server's own ranges; it checks them again.
const _officeAlertsFields = [
  ['deliveryStuckHours', 1, 720],
  ['adEndingDays', 0, 14],
  ['receiptOverdueDays', 1, 365],
  ['refundLargeUSD', 1, 100000],
  ['adBudgetLowPercent', 1, 50],
  ['checkEveryMinutes', 5, 1440]
];
const _officeAlertsKindOrder = ['delivery_stuck', 'ad_ending', 'ad_budget_low', 'receipt_overdue', 'ad_refund_large', 'receipt_unsettled'];
const _officeAlertsPageSize = 20;

// Sign-out (trackingReset): nothing one account read is shown to the next, and no answer still on its
// way is accepted.
function officeAlertsReset() {
  _officeAlertsList = officeAlertsNewList();
  _officeAlertsSettings = officeAlertsNewSettings();
}

// Another account on this device starts clean, even when no sign-out was seen in between.
function officeAlertsKeepSession() {
  const userId = String(state.currentUser?.id || '');
  if (_officeAlertsList.userId !== userId || _officeAlertsSettings.userId !== userId) officeAlertsReset();
}

function officeAlertsRedraw() {
  if (state.currentView === 'alerts') render();
}

// The startup pulse saw the open count change: the next draw of the screen reads the list again.
// No timer starts here. A list that counted the same number itself is already as new as the count.
function officeAlertsOnPulse(open) {
  const list = _officeAlertsList;
  if (list.loaded && !list.reading && !list.error && list.openCount === open) return;
  list.stale = true;
}

// ---- small readers ----

// A problem as the person reads it. English: the server's own sentence. Arabic: the shared
// translation of a known refusal, else the Arabic fallback (never a raw English sentence).
function officeAlertsProblem(error, fallbackEn, fallbackAr) {
  if (!error || !error.status) return shellText('Could not reach the server. Check the connection and try again.', 'تعذّر الوصول إلى الخادم. تحقّق من الاتصال ثم حاول مرة أخرى.');
  const detail = error.payload && error.payload.detail;
  const raw = String((typeof detail === 'string' && detail) || error.message || '').trim();
  if (state.language !== 'ar') return raw || fallbackEn;
  const known = raw && typeof _serverRefusalText === 'function' ? _serverRefusalText(raw) : raw;
  if (known && /[\u0600-\u06FF]/.test(known)) return known;
  if (raw) console.warn('[office-alerts]', raw);
  return fallbackAr;
}

// One alert as this screen keeps it. Anything that is not an object is left out; a missing field is
// unknown (never a guessed value).
function officeAlertsClean(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const text = (value, max) => (typeof value === 'string' || typeof value === 'number' ? String(value).trim().slice(0, max) : '');
  return {
    id: text(raw.id, 120),
    kind: text(raw.kind, 60),
    relatedType: text(raw.relatedType, 30),
    relatedId: text(raw.relatedId, 120),
    details: raw.details && typeof raw.details === 'object' && !Array.isArray(raw.details) ? raw.details : {},
    firstAt: raw.firstAt ?? null,
    lastAt: raw.lastAt ?? null,
    resolvedAt: raw.resolvedAt || null,
    acknowledgedAt: raw.acknowledgedAt || null,
    acknowledgedBy: text(raw.acknowledgedBy, 120),
    version: raw.version
  };
}

// Whether the server lists any kind of alert to this account (visible_kinds in server/office_alerts.py):
// an Admin every kind, the Delivery role none, anyone else delivery_stuck with deliveries.assign,
// ad_ending with ads.view, receipt_overdue with receipts.view and customers.viewBalance.
function officeAlertsSeesAKind() {
  const role = state.currentUser?.role;
  if (isAdminRole(role)) return true;
  if (isDeliveryRole(role)) return false;
  return currentUserHasPermission('deliveries', 'assign') || currentUserHasPermission('ads', 'view')
    || (currentUserHasPermission('receipts', 'view') && currentUserHasPermission('customers', 'viewBalance'));
}

// "Open" is the server's meaning: not acknowledged and not resolved.
function officeAlertsIsOpen(alert) {
  return !alert.acknowledgedAt && !alert.resolvedAt;
}

// A whole number of hours, days or receipts from `details`, or null when the server sent none.
function officeAlertsWhole(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : null;
}

// A moment the server stamped, as day and time. The server stamps milliseconds; a count of seconds
// (ten digits) and a written date are read too. '' when it cannot be read.
function officeAlertsWhen(value) {
  let at = value;
  if (typeof at === 'string' && /^\d{9,16}$/.test(at.trim())) at = Number(at);
  if (typeof at === 'number') {
    if (!Number.isFinite(at) || at <= 0) return '';
    if (at < 1e11) at *= 1000;
  } else if (typeof at !== 'string' || !at.trim()) return '';
  try { return fmtDay(at, true) || ''; } catch (_) { return ''; }
}

// Whole calendar days from today (this device's day, as the other screens count days) to a stored day;
// below zero once that day has passed, null when it cannot be read.
function officeAlertsDaysFromToday(value) {
  const parts = key => (/^\d{4}-\d{2}-\d{2}$/.test(key) ? key.split('-').map(Number) : null);
  const day = parts(trackingDayKey(value));
  const today = parts(getTodayDateString());
  if (!day || !today) return null;
  return Math.round((Date.UTC(day[0], day[1] - 1, day[2]) - Date.UTC(today[0], today[1] - 1, today[2])) / 86400000);
}

function officeAlertsHoursText(n) {
  if (n === 1) return shellText('1 hour', 'ساعة واحدة');
  if (n === 2) return shellText('2 hours', 'ساعتين');
  if (n % 100 >= 3 && n % 100 <= 10) return shellText(`${n} hours`, `${n} ساعات`);
  return shellText(`${n} hours`, `${n} ساعة`);
}

function officeAlertsDaysText(n) {
  if (n === 1) return shellText('1 day', 'يوم واحد');
  if (n === 2) return shellText('2 days', 'يومين');
  if (n % 100 >= 3 && n % 100 <= 10) return shellText(`${n} days`, `${n} أيام`);
  return shellText(`${n} days`, `${n} يوماً`);
}

// How long to wait after a 429, in words.
function officeAlertsWaitText(seconds) {
  const n = Math.ceil(Number(seconds));
  if (!Number.isFinite(n) || n <= 0 || n >= 60) return shellText('Try again in a minute.', 'حاول مجدداً بعد دقيقة.');
  if (n === 1) return shellText('Try again in 1 second.', 'حاول مجدداً بعد ثانية واحدة.');
  if (n === 2) return shellText('Try again in 2 seconds.', 'حاول مجدداً بعد ثانيتين.');
  if (n <= 10) return shellText(`Try again in ${n} seconds.`, `حاول مجدداً بعد ${n} ثوانٍ.`);
  return shellText(`Try again in ${n} seconds.`, `حاول مجدداً بعد ${n} ثانية.`);
}

// ---- reading the list ----

// Whether the next draw has to ask the server, and for what.
function officeAlertsEnsure() {
  const list = _officeAlertsList;
  if (list.reading) return;
  const now = Date.now();
  if (list.error) {
    // After a failure the screen offers "Try again"; a draw asks by itself only half a minute later
    // (every draw asking again looped while offline). Older pages are asked for by their button only,
    // but a failed older page does not hold the first one back: it is read again when it is stale or
    // five minutes old, as below.
    if (list.errorOlder ? list.stale || (!list.older && now - list.loadedAt > 300000) : now - list.failedAt > 30000) officeAlertsRead(false);
    return;
  }
  if (!list.loaded || list.stale) { officeAlertsRead(false); return; }
  // A list left on the screen is read again after five minutes, unless older pages are open under it.
  if (!list.older && now - list.loadedAt > 300000) officeAlertsRead(false);
}

async function officeAlertsRead(older = false) {
  const list = _officeAlertsList;
  if (list.reading || !isServerModeEnabled() || !state.currentUser || !shellCanOpen('alerts')) return;
  if (older && !list.nextBefore) return;
  const userId = String(state.currentUser.id || '');
  const mine = () => _officeAlertsList === list && !!state.currentUser && String(state.currentUser.id || '') === userId;
  const changes = list.changes;
  list.reading = older ? 'older' : 'first';
  // A first page that could not be read again keeps its warning and its retry through an older read:
  // only a read of the first page can bring the list up to date.
  if (!older || list.errorOlder) list.error = '';
  if (!older) list.stale = false;
  let again = false;
  try {
    const path = `/api/office-alerts?status=${list.filter === 'all' ? 'all' : 'open'}&limit=${_officeAlertsPageSize}${older ? `&before=${encodeURIComponent(list.nextBefore)}` : ''}`;
    // navigationAbort: leaving the screen must not turn into "could not read" on the way back.
    const answer = await apiJson(path, { method: 'GET', navigationAbort: false }, { timeoutMs: 20000 });
    if (!mine()) return;
    if (!answer || typeof answer !== 'object' || !Array.isArray(answer.alerts)) {
      // An answer without a list is not "no alerts".
      throw Object.assign(new Error('The server answer could not be read.'), { status: 200, unreadable: true });
    }
    // An alert was acknowledged while this read was on its way: the answer may show it as it was before.
    if (!older && list.changes !== changes) { again = true; return; }
    const rows = answer.alerts.map(officeAlertsClean).filter(Boolean);
    const open = officeAlertsWhole(answer.openCount);
    if (older) {
      const held = new Set(list.rows.map(row => row.id).filter(Boolean));
      list.rows = list.rows.concat(rows.filter(row => !row.id || !held.has(row.id)));
      list.older = true;
      // This count came with an older page, not with the first one, so it never passes for the list's own:
      // one that moved since the first page was read leaves that page out of date, and it is read again.
      if (open !== null && list.openCount !== null && open !== list.openCount) list.stale = true;
    } else {
      list.rows = rows;
      list.older = false;
      list.loaded = true;
      list.loadedAt = Date.now();
      if (open !== null) list.openCount = open;
    }
    list.nextBefore = typeof answer.nextBefore === 'string' || typeof answer.nextBefore === 'number' ? String(answer.nextBefore) : '';
    list.lastCheckAt = answer.lastCheckAt ?? null;
    if (typeof answer.enabled === 'boolean') list.enabled = answer.enabled;
    if (typeof answer.channelConfigured === 'boolean') list.channelConfigured = answer.channelConfigured;
    if (!list.error) list.failedAt = 0;
    const counted = typeof _officeAlerts === 'object' && _officeAlerts ? _officeAlerts.open : null;
    // Only a first page is as new as the startup count: an older one leaves the stale mark as it is.
    if (open !== null && open === counted) { if (!older) list.stale = false; }
    // The menus show the startup count: bring it in step with what the list just counted.
    else if (open !== null && counted !== null && typeof officeAlertsPulse === 'function') officeAlertsPulse();
  } catch (error) {
    if (!mine()) return;
    // A failed older page leaves the warning of a first page that could not be read again as it is: that
    // page is what needs reading (its Try again reads it), and its half-minute retry keeps counting.
    if (!older || !list.error) {
      list.error = error && error.unreadable
        ? shellText('The server answer could not be read.', 'تعذّرت قراءة رد الخادم.')
        : officeAlertsProblem(error, 'Could not read the alerts.', 'تعذّرت قراءة التنبيهات.');
      list.errorOlder = older;
      list.failedAt = Date.now();
    }
  } finally {
    if (mine()) {
      list.reading = '';
      if (again) officeAlertsRead(false);
      officeAlertsRedraw();
    }
  }
}

// A row changed on the server (an acknowledge, a check, new settings): what is on screen is read again.
function officeAlertsReadAgain() {
  const list = _officeAlertsList;
  list.changes += 1;
  list.stale = true;
  if (!list.reading) officeAlertsRead(false);
}

function officeAlertsRefresh() {
  if (_officeAlertsList.reading) return;
  officeAlertsRead(false);
  officeAlertsRedraw();
}

function officeAlertsRetry() {
  const list = _officeAlertsList;
  if (list.reading) return;
  officeAlertsRead(list.errorOlder && !!list.nextBefore);
  officeAlertsRedraw();
}

function officeAlertsOlder() {
  const list = _officeAlertsList;
  if (list.reading || !list.nextBefore) return;
  officeAlertsRead(true);
  officeAlertsRedraw();
}

// "Open" or "All". The other list is never shown under this one's name: the screen starts empty and reads.
function officeAlertsSetFilter(mode) {
  const filter = mode === 'all' ? 'all' : 'open';
  officeAlertsKeepSession();
  const before = _officeAlertsList;
  if (before.filter === filter) return;
  const list = officeAlertsNewList(filter);
  // What the server said about itself does not depend on the filter.
  Object.assign(list, { openCount: before.openCount, lastCheckAt: before.lastCheckAt, enabled: before.enabled, channelConfigured: before.channelConfigured });
  // Nor does an acknowledge on its way: its row waits on either list, and its answer lands on the one shown.
  list.acking = before.acking;
  _officeAlertsList = list;
  officeAlertsRead(false);
  officeAlertsRedraw();
}

// ---- acknowledge ----

async function officeAlertsAck(alertId) {
  const list = _officeAlertsList;
  const id = String(alertId || '');
  const row = list.rows.find(item => item.id === id);
  if (!row || !id || list.acking.has(id) || !isServerModeEnabled() || !state.currentUser) return;
  const userId = String(state.currentUser.id || '');
  // The acknowledge belongs to this sign-in, not to one filter: Open/All keeps `acking`, while a sign-out
  // or another account replaces it. Its answer lands on the list shown when it arrives.
  const acking = list.acking;
  const mine = () => _officeAlertsList.acking === acking && !!state.currentUser && String(state.currentUser.id || '') === userId;
  acking.add(id);
  officeAlertsRedraw();
  try {
    const body = Number.isSafeInteger(row.version) ? { expectedVersion: row.version } : {};
    const answer = await apiJson(`/api/office-alerts/${encodeURIComponent(id)}/ack`, { method: 'POST', body }, { timeoutMs: 20000 });
    if (!mine()) return;
    const shown = _officeAlertsList;
    shown.changes += 1;
    const fresh = officeAlertsClean(answer && answer.alert);
    if (!fresh || fresh.id !== id) {
      // The server took it but did not hand the alert back: read the list rather than guess the row.
      shown.stale = true;
      if (!shown.reading) officeAlertsRead(false);
    } else {
      const at = shown.rows.findIndex(item => item.id === id);
      const wasOpen = at >= 0 && officeAlertsIsOpen(shown.rows[at]);
      if (at >= 0) {
        if (shown.filter === 'open' && !officeAlertsIsOpen(fresh)) shown.rows.splice(at, 1);
        else shown.rows[at] = fresh;
      }
      // Every row of the Open list is in the server's count. All also lists the kinds that are switched
      // off, which the count leaves out, so there the count follows the pulse below.
      if (shown.filter === 'open' && wasOpen && !officeAlertsIsOpen(fresh) && shown.openCount !== null) shown.openCount = Math.max(0, shown.openCount - 1);
      // The last row of this page left while older or uncounted ones remain: ask, never say "none".
      if (!shown.rows.length && (shown.nextBefore || shown.openCount)) officeAlertsReadAgain();
    }
    showNotification(shellText('Alert acknowledged', 'تم تأكيد الاطلاع على التنبيه'), shellText('It is no longer counted as open.', 'لم يعد محسوباً ضمن المفتوحة.'), 'success');
    // The count in the menus and on the Home follows.
    if (typeof officeAlertsPulse === 'function') officeAlertsPulse();
  } catch (error) {
    if (!mine()) return;
    if (error && error.status === 409) {
      showNotification(shellText('This alert changed', 'تغيّر هذا التنبيه'), shellText('It was changed in the meantime, so nothing was done. The list was read again.', 'تغيّر في هذه الأثناء، فلم يُنفَّذ شيء. تمت قراءة القائمة من جديد.'), 'warning');
      officeAlertsReadAgain();
    } else if (error && error.status === 404) {
      showNotification(shellText('Alert not found', 'التنبيه غير موجود'), shellText('It is no longer in the list. The list was read again.', 'لم يعد ضمن القائمة. تمت قراءة القائمة من جديد.'), 'warning');
      officeAlertsReadAgain();
    } else if (!error || !error.status) {
      // No answer: the acknowledge may have arrived. The list says which.
      showNotification(shellText('Not confirmed', 'لم يتأكد'), shellText('The server did not answer, so it is not known whether the alert was acknowledged. The list was read again.', 'لم يرد الخادم، فلا يُعرف هل تم تأكيد الاطلاع على التنبيه. تمت قراءة القائمة من جديد.'), 'error');
      officeAlertsReadAgain();
    } else {
      showNotification(shellText('Could not acknowledge the alert', 'تعذّر تأكيد الاطلاع على التنبيه'), officeAlertsProblem(error, 'Please try again.', 'حاول مرة أخرى.'), 'error');
    }
  } finally {
    if (mine()) {
      acking.delete(id);
      officeAlertsRedraw();
    }
  }
}

// ---- opening the record behind an alert ----

// Deliveries, on the job itself when this device holds the receipt (found by its number), else on the
// jobs that are out with a driver, where a stuck one is.
function officeAlertsOpenDelivery(receiptId) {
  const id = String(receiptId || '');
  const receipt = id ? getReceiptsVisibleToCurrentUser().find(row => row && !row._deleted && String(row.id) === id) : null;
  const number = receipt ? shellReceiptNumber(receipt) : '';
  state.deliveryFilter = number ? { status: 'all', search: Security.sanitizeInput(number, { maxLength: 160 }) } : { status: 'In Progress' };
  navigateTo('deliveries');
}

// The Ads screen showing this ad: its own search, by the ad's id, with every other filter cleared.
function officeAlertsOpenAd(adId) {
  const id = String(adId || '');
  if (!id || !getAdsVisibleToCurrentUser().some(ad => ad && !ad._deleted && String(ad.id) === id)) {
    showNotification(shellText('Cannot open the ad', 'تعذر فتح الإعلان'), shellText('This ad is not on this device, or this account may not see it.', 'هذا الإعلان غير موجود على هذا الجهاز، أو لا يحق لهذا الحساب رؤيته.'), 'error');
    return;
  }
  state.adSearch = id;
  state.adReceiptFilter = '';
  state.adFilters = { status: 'all', payment: 'all', page: 'all' };
  navigateTo('ads');
}

// ---- one alert in words ----

// The records this account may see, by id, built once for a draw.
function officeAlertsLookups() {
  const byId = rows => new Map((Array.isArray(rows) ? rows : []).filter(row => row && !row._deleted).map(row => [String(row.id), row]));
  return {
    receipts: byId(getReceiptsVisibleToCurrentUser()),
    ads: byId(getAdsVisibleToCurrentUser()),
    customers: byId(getCustomersVisibleToCurrentUser()),
    users: byId(getVisibleRecords(state.users || [])),
    pages: byId(getVisibleRecords(state.pages || [])),
    canDeliveries: shellCanOpen('deliveries'),
    canAds: shellCanOpen('ads'),
    canReceipts: shellCanOpen('receipts'),
    // The Statement screen's own gate (src/12g-statement.js).
    canStatement: shellCanOpen('customers') && shellCanOpen('receipts') && (isCurrentUserAdmin() || can('customers', 'viewBalance'))
  };
}

function officeAlertsQuoted(name) {
  return state.language === 'ar' ? `«${name}»` : `"${name}"`;
}

function officeAlertsPersonName(user) {
  return user ? String(user.name || user.username || '').trim() : '';
}

// The number an alert may show for its receipt: the receipt's own when this account may see it, else
// the number the server sent with it (a short reference, never a name or a phone), else ''.
function officeAlertsReceiptNumber(receipt, details) {
  const own = receipt ? shellReceiptNumber(receipt) : '';
  if (own) return own;
  const sent = typeof details.receiptNo === 'string' ? details.receiptNo.trim() : '';
  return /^[A-Za-z0-9][A-Za-z0-9._\/#-]{0,23}$/.test(sent) && !/^\+?\d{9,}$/.test(sent) ? sent : '';
}

// "Receipt #S120", or "A receipt" when no number is known.
function officeAlertsReceiptSubject(number) {
  if (!number) return shellText('A receipt', 'وصل');
  const code = codePiece(`#${number}`);
  return shellText(`Receipt ${code}`, `الوصل ${code}`);
}

// "The ad "Ramadan offer"", "The ad on page "Shop"" when this account may see the ad, else "An ad".
function officeAlertsAdSubject(ad, look) {
  if (!ad) return shellText('An ad', 'إعلان');
  const name = ['title', 'metaAdName'].map(key => (typeof ad[key] === 'string' ? ad[key].trim() : '')).find(Boolean);
  if (name) return shellText(`The ad ${officeAlertsQuoted(name.slice(0, 120))}`, `الإعلان ${officeAlertsQuoted(name.slice(0, 120))}`);
  const page = String(look.pages.get(String(ad.pageId || ''))?.name || ad.metaPageName || '').trim();
  if (page) return shellText(`The ad on page ${officeAlertsQuoted(page.slice(0, 120))}`, `إعلان صفحة ${officeAlertsQuoted(page.slice(0, 120))}`);
  return shellText('An ad', 'إعلان');
}

// What an alert is, in plain words: { icon, title, meta: [lines], target: { handler, id, label } | null }.
// `details` carries ids and numbers only. A kind this version does not know still gets a line.
function officeAlertsDescribe(alert, look) {
  const d = alert.details;
  const open = officeAlertsIsOpen(alert);
  const meta = [];
  const idOf = (value, fallbackType) => {
    if (typeof value === 'string' || typeof value === 'number') return String(value).trim().slice(0, 120);
    return fallbackType && alert.relatedType === fallbackType ? alert.relatedId : '';
  };
  const customerLine = customerId => {
    const customer = customerId ? look.customers.get(customerId) : null;
    const name = customer ? String(customer.name || '').trim() : '';
    if (name) meta.push(shellText(`Customer: ${name}`, `العميل: ${name}`));
    return customer;
  };
  const reference = (id, known) => { if (id && !known) meta.push(shellText(`Reference: ${codePiece(id)}`, `المرجع: ${codePiece(id)}`)); };
  const adTarget = (ad, adId) => (ad && look.canAds ? { handler: 'officeAlertsOpenAd(this.dataset.recordId)', id: adId, label: shellText('Open the ad', 'فتح الإعلان') } : null);
  const receiptTarget = (receipt, receiptId) => (receipt && look.canReceipts ? { handler: 'openReceiptRecord(this.dataset.recordId)', id: receiptId, label: shellText('Open the receipt', 'فتح الوصل') } : null);

  if (alert.kind === 'delivery_stuck') {
    const receiptId = idOf(d.receiptId, 'receipts');
    const receipt = receiptId ? look.receipts.get(receiptId) : null;
    const number = officeAlertsReceiptNumber(receipt, d);
    const subject = officeAlertsReceiptSubject(number);
    const hours = officeAlertsWhole(d.hours);
    const title = hours === null
      ? shellText(`${subject} has been out for delivery for too long.`, `${subject} قيد التوصيل منذ مدة طويلة.`)
      : shellText(`${subject} has been out for delivery for ${officeAlertsHoursText(hours)}.`, `${subject} قيد التوصيل منذ ${officeAlertsHoursText(hours)}.`);
    const driver = officeAlertsPersonName(look.users.get(idOf(d.driverId)));
    if (driver) meta.push(shellText(`Driver: ${driver}`, `السائق: ${driver}`));
    if (receipt) customerLine(String(receipt.customerId || ''));
    reference(receiptId, number);
    return { icon: 'truck', title, meta, target: look.canDeliveries ? { handler: 'officeAlertsOpenDelivery(this.dataset.recordId)', id: receiptId, label: shellText('Open deliveries', 'فتح التوصيل') } : null };
  }

  if (alert.kind === 'ad_ending' || alert.kind === 'ad_budget_low' || alert.kind === 'ad_refund_large') {
    const adId = idOf(d.adId, 'ads');
    const ad = adId ? look.ads.get(adId) : null;
    const subject = officeAlertsAdSubject(ad, look);
    let title = '';
    let icon = 'calendar-clock';
    if (alert.kind === 'ad_ending') {
      const day = typeof d.endDate === 'string' && d.endDate ? (fmtDay(d.endDate) || '') : '';
      // The days left are counted from today, not taken from the check that raised the alert: the next
      // check can be hours away (or the checks switched off), so the daysLeft it stored can be a day old.
      // Only without a readable end date is the server's figure used.
      const fromToday = typeof d.endDate === 'string' && d.endDate ? officeAlertsDaysFromToday(d.endDate) : null;
      const left = fromToday !== null ? fromToday : officeAlertsWhole(d.daysLeft);
      // An alert no longer open, or one whose end day has passed, keeps only its date.
      if (open && left === 0) title = shellText(`${subject} ends today.`, `${subject} ينتهي اليوم.`);
      else if (open && left === 1) title = shellText(`${subject} ends tomorrow.`, `${subject} ينتهي غداً.`);
      else if (open && left !== null && left > 1) title = shellText(`${subject} ends in ${officeAlertsDaysText(left)}.`, `${subject} ينتهي بعد ${officeAlertsDaysText(left)}.`);
      else if (open && left === null) title = shellText(`${subject} is about to end.`, `${subject} يوشك على الانتهاء.`);
      else title = shellText(`${subject} was about to end.`, `${subject} كان يوشك على الانتهاء.`);
      if (day) meta.push(shellText(`End date: ${day}`, `تاريخ الانتهاء: ${day}`));
    } else if (alert.kind === 'ad_budget_low') {
      icon = 'gauge';
      title = shellText(`${subject} is nearly out of budget.`, `${subject} يوشك رصيده على النفاد.`);
      const percent = officeAlertsWhole(d.remainingPercent);
      if (percent !== null && percent <= 100) meta.push(shellText(`Budget left: ${percent}%`, `المتبقي من الميزانية: ${percent}%`));
    } else {
      icon = 'undo-2';
      const amount = typeof d.refundAmountUSD === 'number' && Number.isFinite(d.refundAmountUSD) && d.refundAmountUSD > 0 ? shellUsd(d.refundAmountUSD) : '';
      const type = String(d.refundType || '').trim().toLowerCase();
      if (!amount) title = shellText(`${subject} has a large refund.`, `${subject} عليه استرداد كبير.`);
      else if (type === 'full') title = shellText(`${subject} has a full refund of ${amount}.`, `${subject} عليه استرداد كامل بقيمة ${amount}.`);
      else if (type === 'partial') title = shellText(`${subject} has a partial refund of ${amount}.`, `${subject} عليه استرداد جزئي بقيمة ${amount}.`);
      else title = shellText(`${subject} has a refund of ${amount}.`, `${subject} عليه استرداد بقيمة ${amount}.`);
    }
    if (ad) customerLine(String(ad.customerId || ''));
    reference(adId, ad);
    return { icon, title, meta, target: adTarget(ad, adId) };
  }

  if (alert.kind === 'receipt_overdue') {
    const customerId = idOf(d.customerId, 'customers');
    const receiptId = idOf(d.receiptId, 'receipts');
    const receipt = receiptId ? look.receipts.get(receiptId) : null;
    const number = officeAlertsReceiptNumber(receipt, d);
    const subject = officeAlertsReceiptSubject(number);
    const days = officeAlertsWhole(d.days);
    const title = days === null
      ? shellText(`${subject} has been unpaid for a long time.`, `${subject} غير مدفوع منذ مدة طويلة.`)
      : shellText(`${subject} has been unpaid for ${officeAlertsDaysText(days)}.`, `${subject} غير مدفوع منذ ${officeAlertsDaysText(days)}.`);
    const customer = customerLine(customerId);
    if (customerId && !customer) meta.push(shellText(`Customer reference: ${codePiece(customerId)}`, `مرجع العميل: ${codePiece(customerId)}`));
    if (receiptId && !number) meta.push(shellText(`Receipt reference: ${codePiece(receiptId)}`, `مرجع الوصل: ${codePiece(receiptId)}`));
    const unpaid = officeAlertsWhole(d.unpaidCount);
    if (unpaid !== null && unpaid > 1) meta.push(shellText(`Unpaid receipts of this customer: ${unpaid}`, `وصولات هذا العميل غير المدفوعة: ${unpaid}`));
    const target = customer && look.canStatement
      ? { handler: 'openCustomerStatement(this.dataset.recordId)', id: customerId, label: shellText('Open the statement', 'فتح كشف الحساب') }
      : receiptTarget(receipt, receiptId);
    return { icon: 'hand-coins', title, meta, target };
  }

  if (alert.kind === 'receipt_unsettled') {
    const receiptId = idOf(d.receiptId, 'receipts');
    const receipt = receiptId ? look.receipts.get(receiptId) : null;
    const number = officeAlertsReceiptNumber(receipt, d);
    const subject = officeAlertsReceiptSubject(number);
    const title = shellText(`${subject} was changed from Paid back to Not Paid.`, `${subject} أُعيد من مدفوع إلى غير مدفوع.`);
    const by = officeAlertsPersonName(look.users.get(idOf(d.byUserId)));
    if (by) meta.push(shellText(`Changed by: ${by}`, `غيّره: ${by}`));
    if (receipt) customerLine(String(receipt.customerId || ''));
    reference(receiptId, number);
    return { icon: 'rotate-ccw', title, meta, target: receiptTarget(receipt, receiptId) };
  }

  // A kind from a newer server.
  meta.push(shellText('This version of the app does not know this kind of alert yet.', 'هذه النسخة من التطبيق لا تعرف هذا النوع من التنبيهات بعد.'));
  if (alert.kind) meta.push(shellText(`Kind: ${codePiece(alert.kind)}`, `النوع: ${codePiece(alert.kind)}`));
  reference(alert.relatedId, false);
  return { icon: 'bell', title: shellText('Alert', 'تنبيه'), meta, target: null };
}

// ---- drawing ----

function officeAlertsRow(alert, look) {
  const list = _officeAlertsList;
  const view = officeAlertsDescribe(alert, look);
  const open = officeAlertsIsOpen(alert);
  const lines = view.meta.slice();
  const first = officeAlertsWhen(alert.firstAt) || officeAlertsWhen(alert.lastAt);
  if (first) lines.push(shellText(`First seen: ${first}`, `أول رصد: ${first}`));
  const resolved = officeAlertsWhen(alert.resolvedAt);
  if (resolved) lines.push(shellText(`Resolved: ${resolved}`, `تم الحل: ${resolved}`));
  const acknowledged = officeAlertsWhen(alert.acknowledgedAt);
  const by = alert.acknowledgedAt ? officeAlertsPersonName(look.users.get(alert.acknowledgedBy)) : '';
  if (acknowledged && by) lines.push(shellText(`Acknowledged: ${acknowledged}, by ${by}`, `تم الاطلاع: ${acknowledged}، بواسطة ${by}`));
  else if (acknowledged) lines.push(shellText(`Acknowledged: ${acknowledged}`, `تم الاطلاع: ${acknowledged}`));
  const pills = [];
  if (open) pills.push(shellPill(shellText('Open', 'مفتوح'), 'amber'));
  if (alert.resolvedAt) pills.push(shellPill(shellText('Resolved', 'تم الحل'), 'emerald'));
  if (alert.acknowledgedAt) pills.push(shellPill(shellText('Acknowledged', 'تم الاطلاع'), 'blue'));
  const busy = list.acking.has(alert.id);
  // The ids stay data: a handler reads them from the button, never from its own text.
  const openButton = view.target && view.target.id
    ? `<button type="button" class="management-button" data-alert-open data-record-id="${shellEsc(view.target.id)}" onclick="${view.target.handler}" aria-label="${shellEsc(view.target.label)}">${shellText('Open', 'فتح')}</button>` : '';
  const ackButton = open && Security.isValidRecordId(alert.id)
    ? `<button type="button" class="management-button is-primary" data-alert-ack data-record-id="${shellEsc(alert.id)}" onclick="officeAlertsAck(this.dataset.recordId)"${busy ? ' disabled aria-busy="true"' : ''}>${busy ? shellText('Acknowledging…', 'جارٍ التأكيد…') : shellText('Acknowledge', 'تأكيد الاطلاع')}</button>` : '';
  const tone = open ? 'is-warning' : alert.resolvedAt ? 'is-ok' : 'is-info';
  return `
          <li data-alert-id="${shellEsc(alert.id)}" data-alert-kind="${shellEsc(alert.kind)}" data-alert-state="${open ? 'open' : alert.resolvedAt ? 'resolved' : 'acknowledged'}">
            <span class="management-attention-count ${tone}"><i data-lucide="${view.icon}" class="h-4 w-4" aria-hidden="true"></i></span>
            <div class="min-w-0">
              <div class="management-attention-text"><strong>${shellEsc(view.title)}</strong>${lines.map(line => `<span>${shellEsc(line)}</span>`).join('')}</div>
              <div class="mt-2 flex flex-wrap items-center gap-2">${pills.join('')}</div>
            </div>
            <div class="flex flex-col gap-2">${openButton}${ackButton}</div>
          </li>`;
}

function officeAlertsListCard(admin) {
  const list = _officeAlertsList;
  const all = list.filter === 'all';
  const tab = (id, label) => `<button type="button" onclick="officeAlertsSetFilter('${id}')" class="management-tab${list.filter === id ? ' is-active' : ''}" aria-pressed="${list.filter === id ? 'true' : 'false'}">${label}</button>`;
  const openLabel = list.openCount === null ? shellText('Open', 'المفتوحة') : `${shellText('Open', 'المفتوحة')} <bdi data-office-alerts-count>(${list.openCount})</bdi>`;
  const facts = [];
  const checked = officeAlertsWhen(list.lastCheckAt);
  if (list.enabled === false) facts.push(shellText('The checks are switched off, so no new alert is raised.', 'الفحص متوقف، فلا يُرفع أي تنبيه جديد.') + (admin ? ` ${shellText('Switch them on in the settings below.', 'فعّله من الإعدادات أدناه.')}` : ''));
  if (checked) facts.push(shellText(`Last check: ${checked}`, `آخر فحص: ${checked}`));
  // The server sends no check time to an account that may see no kind of alert: that is not "no check yet".
  else if (list.loaded && !officeAlertsSeesAKind()) facts.push(shellText('This account may not see any kind of alert.', 'لا يحق لهذا الحساب رؤية أي نوع من التنبيهات.'));
  else if (list.loaded && list.enabled !== false) facts.push(shellText('No check has run yet.', 'لم يُجرَ أي فحص بعد.'));
  if (list.loaded) facts.push(shellText(`List read: ${officeAlertsWhen(list.loadedAt)}`, `قراءة القائمة: ${officeAlertsWhen(list.loadedAt)}`));

  let problem = '';
  if (list.error && !list.reading) {
    const headline = list.errorOlder
      ? shellText('Could not read the older alerts.', 'تعذّرت قراءة التنبيهات الأقدم.')
      : list.loaded
        ? shellText('Could not read the alerts again. This list may be out of date.', 'تعذّرت قراءة التنبيهات من جديد. قد تكون هذه القائمة غير محدّثة.')
        : shellText('Could not read the alerts.', 'تعذّرت قراءة التنبيهات.');
    problem = `<div class="management-alert" role="alert" data-office-alerts-problem="${list.errorOlder ? 'older' : list.loaded ? 'again' : 'first'}"><strong>${headline}</strong><p>${shellEsc(list.error)}</p><button type="button" onclick="officeAlertsRetry()" class="management-button mt-2">${shellText('Try again', 'حاول مرة أخرى')}</button></div>`;
  }

  const olderButton = list.nextBefore ? `<button type="button" onclick="officeAlertsOlder()" class="management-button management-full-button mt-4" data-office-alerts-older${list.reading ? ' disabled' : ''}>${list.reading === 'older' ? shellText('Reading…', 'جارٍ القراءة…') : shellText('Show older', 'عرض الأقدم')}</button>` : '';
  let body = '';
  if (list.rows.length) {
    const look = officeAlertsLookups();
    body = `
        ${list.reading === 'first' ? `<p class="management-note" role="status" data-office-alerts-state="reading-again">${shellText('Reading the alerts again…', 'جارٍ قراءة التنبيهات من جديد…')}</p>` : ''}
        <ul class="management-attention-list" data-office-alerts-list="${list.filter}">${list.rows.map(alert => officeAlertsRow(alert, look)).join('')}</ul>
        ${olderButton}`;
  } else if (list.reading || (!list.loaded && !list.error)) {
    body = `<p class="management-note" role="status" data-office-alerts-state="reading">${shellText('Reading the alerts…', 'جارٍ قراءة التنبيهات…')}</p>`;
  } else if (list.nextBefore) {
    // An empty page with older ones behind it is not "none".
    body = olderButton;
  } else if (!list.error) {
    // Said only for a list the server just gave: after a failed read "nothing" is not known.
    body = all
      ? `<div class="management-empty" data-office-alerts-state="empty"><i data-lucide="bell-off" class="h-9 w-9"></i><h3>${shellText('No alerts yet', 'لا تنبيهات بعد')}</h3><p>${shellText('Nothing has been raised so far.', 'لم يُرفع أي تنبيه حتى الآن.')}</p></div>`
      : `<div class="management-empty" data-office-alerts-state="empty"><i data-lucide="circle-check" class="h-9 w-9"></i><h3>${shellText('No open alerts', 'لا تنبيهات مفتوحة')}</h3><p>${shellText('Nothing needs a person right now.', 'لا شيء يحتاج إلى متابعة الآن.')}</p></div>`;
  }

  return `
      <section class="management-card" aria-labelledby="office-alerts-list-title" data-office-alerts-card="list">
        <div class="management-section-heading"><span class="management-section-icon"><i data-lucide="bell" class="h-5 w-5"></i></span><div><h2 id="office-alerts-list-title">${all ? shellText('All alerts', 'كل التنبيهات') : shellText('Open alerts', 'التنبيهات المفتوحة')}</h2><p>${shellText('What the server found that needs a person.', 'ما وجده الخادم ويحتاج إلى متابعة.')}</p></div></div>
        <div class="management-tabs" role="group" aria-label="${shellText('Which alerts to show', 'أي التنبيهات تُعرض')}">${tab('open', openLabel)}${tab('all', shellText('All', 'الكل'))}</div>
        ${facts.length ? `<p class="management-note" data-office-alerts-facts>${facts.map(shellEsc).join(' · ')}</p>` : ''}
        ${problem}
        ${body}
      </section>`;
}

// ---- the Admin's settings ----

function officeAlertsFieldLabel(field) {
  if (field === 'deliveryStuckHours') return shellText('A delivery is stuck after (hours)', 'التوصيل متأخر بعد (ساعات)');
  if (field === 'adEndingDays') return shellText('Warn before an ad ends (days ahead)', 'التنبيه قبل انتهاء الإعلان (بالأيام)');
  if (field === 'receiptOverdueDays') return shellText('An unpaid receipt is old after (days)', 'الوصل غير المدفوع قديم بعد (أيام)');
  if (field === 'refundLargeUSD') return shellText('An ad refund is large from ($)', 'استرداد الإعلان كبير ابتداءً من ($)');
  if (field === 'adBudgetLowPercent') return shellText('An ad budget is low under (%)', 'ميزانية الإعلان منخفضة تحت (%)');
  return shellText('Check every (minutes)', 'الفحص كل (دقائق)');
}

function officeAlertsKindLabel(kind) {
  if (kind === 'delivery_stuck') return shellText('Deliveries out for too long', 'توصيلات طال بقاؤها مع السائق');
  if (kind === 'ad_ending') return shellText('Ads about to end', 'إعلانات توشك على الانتهاء');
  if (kind === 'ad_budget_low') return shellText('Ads nearly out of budget', 'إعلانات يوشك رصيدها على النفاد');
  if (kind === 'receipt_overdue') return shellText('Old unpaid receipts', 'وصولات قديمة غير مدفوعة');
  if (kind === 'ad_refund_large') return shellText('Large ad refunds (Admins only)', 'استردادات إعلانية كبيرة (للمدير فقط)');
  if (kind === 'receipt_unsettled') return shellText('Receipts changed back to Not Paid (Admins only)', 'وصولات أُعيدت إلى غير مدفوع (للمدير فقط)');
  return shellText(`Other alerts: ${kind}`, `تنبيهات أخرى: ${kind}`);
}

// A typed limit as a whole number inside its range, or null.
function officeAlertsFieldValue(text, lowest, highest) {
  const raw = String(text ?? '').trim();
  if (!/^\d{1,7}$/.test(raw)) return null;
  const value = Number(raw);
  return value >= lowest && value <= highest ? value : null;
}

// What Save would send: the server's settings with the Admin's changes on top. A setting the server
// sent that this screen does not show goes back untouched.
function officeAlertsDraft() {
  const s = _officeAlertsSettings;
  const server = s.server && typeof s.server === 'object' ? s.server : {};
  const serverKinds = server.kinds && typeof server.kinds === 'object' && !Array.isArray(server.kinds) ? server.kinds : {};
  const settings = { ...server, kinds: { ...serverKinds } };
  const problems = {};
  let changed = false;
  for (const flag of ['enabled', 'sendToChannel']) {
    if (typeof s.flags[flag] === 'boolean' && typeof server[flag] === 'boolean' && s.flags[flag] !== server[flag]) { settings[flag] = s.flags[flag]; changed = true; }
  }
  for (const kind of Object.keys(serverKinds)) {
    if (typeof s.kinds[kind] === 'boolean' && typeof serverKinds[kind] === 'boolean' && s.kinds[kind] !== serverKinds[kind]) { settings.kinds[kind] = s.kinds[kind]; changed = true; }
  }
  for (const [field, lowest, highest] of _officeAlertsFields) {
    if (!Object.prototype.hasOwnProperty.call(s.typed, field) || typeof server[field] !== 'number') continue;
    const value = officeAlertsFieldValue(s.typed[field], lowest, highest);
    if (value === null) { problems[field] = true; continue; }
    if (value !== server[field]) { settings[field] = value; changed = true; }
  }
  return { settings, problems, changed };
}

// After a change in the card: the Save button and the "unsaved" word follow without a redraw (a redraw
// while typing would move the cursor).
function officeAlertsSettingsTouched() {
  const s = _officeAlertsSettings;
  const draft = officeAlertsDraft();
  const pending = draft.changed || Object.keys(draft.problems).length > 0;
  const save = document.getElementById('office-alerts-save');
  // The drawn button's own rule: while the settings are read again a Save would do nothing.
  if (save) save.disabled = !pending || s.saving || s.reading;
  const hint = document.getElementById('office-alerts-unsaved');
  if (hint) hint.classList.toggle('hidden', !pending);
}

function officeAlertsSetField(field, value) {
  const s = _officeAlertsSettings;
  if (!s.loaded || !_officeAlertsFields.some(([name]) => name === field)) return;
  s.typed[field] = String(value ?? '').slice(0, 12);
  if (s.problems[field]) {
    delete s.problems[field];
    const line = document.getElementById(`office-alerts-set-${field}-problem`);
    if (line) line.hidden = true;
  }
  officeAlertsSettingsTouched();
}

function officeAlertsSetFlag(flag, checked) {
  const s = _officeAlertsSettings;
  if (!s.loaded || !['enabled', 'sendToChannel'].includes(flag)) return;
  s.flags[flag] = checked === true;
  officeAlertsSettingsTouched();
  // The line under the channel switch depends on the switch.
  if (flag === 'sendToChannel') officeAlertsRedraw();
}

function officeAlertsSetKind(kind, checked) {
  const s = _officeAlertsSettings;
  const kinds = s.server && s.server.kinds;
  if (!s.loaded || !kinds || typeof kinds !== 'object' || !Object.prototype.hasOwnProperty.call(kinds, String(kind))) return;
  s.kinds[String(kind)] = checked === true;
  officeAlertsSettingsTouched();
}

// The server's settings answer into the card. False when it cannot be read (the card then says so).
function officeAlertsTakeSettings(s, answer) {
  const settings = answer && answer.settings;
  if (!settings || typeof settings !== 'object' || Array.isArray(settings) || !Number.isSafeInteger(answer.version)) return false;
  s.server = settings;
  s.version = answer.version;
  if (typeof answer.channelConfigured === 'boolean') s.channelConfigured = answer.channelConfigured;
  s.loaded = true;
  s.error = '';
  s.failedAt = 0;
  return true;
}

// Only an Admin's screen asks for the settings. What the Admin typed and has not saved stays on top of
// what the server answers.
async function officeAlertsReadSettings(force = false) {
  const s = _officeAlertsSettings;
  if (s.reading || s.saving || !isCurrentUserAdmin() || !isServerModeEnabled() || !state.currentUser) return;
  if (!force && (s.loaded || (s.failedAt && Date.now() - s.failedAt < 30000))) return;
  const userId = String(state.currentUser.id || '');
  const mine = () => _officeAlertsSettings === s && !!state.currentUser && String(state.currentUser.id || '') === userId;
  s.reading = true;
  s.error = '';
  try {
    const answer = await apiJson('/api/office-alerts/settings', { method: 'GET', navigationAbort: false }, { timeoutMs: 20000 });
    if (!mine()) return;
    if (!officeAlertsTakeSettings(s, answer)) {
      s.error = shellText('The server answer could not be read.', 'تعذّرت قراءة رد الخادم.');
      s.failedAt = Date.now();
    }
  } catch (error) {
    if (!mine()) return;
    s.error = officeAlertsProblem(error, 'Could not read the alert settings.', 'تعذّرت قراءة إعدادات التنبيهات.');
    s.failedAt = Date.now();
  } finally {
    if (mine()) {
      s.reading = false;
      officeAlertsRedraw();
    }
  }
}

function officeAlertsRetrySettings() {
  officeAlertsReadSettings(true);
  officeAlertsRedraw();
}

async function officeAlertsSaveSettings() {
  const s = _officeAlertsSettings;
  if (!isCurrentUserAdmin() || !isServerModeEnabled() || !state.currentUser || !s.loaded || s.saving || s.reading) return;
  const draft = officeAlertsDraft();
  if (Object.keys(draft.problems).length) {
    s.problems = draft.problems;
    showNotification(shellText('Check the numbers', 'راجع الأرقام'), shellText('A limit is outside its range. Nothing was saved.', 'أحد الحدود خارج المدى المسموح. لم يُحفظ شيء.'), 'warning');
    officeAlertsRedraw();
    return;
  }
  if (!draft.changed) return;
  const userId = String(state.currentUser.id || '');
  const mine = () => _officeAlertsSettings === s && !!state.currentUser && String(state.currentUser.id || '') === userId;
  const sent = JSON.stringify([s.typed, s.flags, s.kinds]);
  s.problems = {};
  s.saving = true;
  officeAlertsRedraw();
  let readAgain = false;
  try {
    const answer = await apiJson('/api/office-alerts/settings', { method: 'PUT', body: { settings: draft.settings, expectedVersion: s.version } }, { timeoutMs: 20000 });
    if (!mine()) return;
    // Changed while the save was on its way: that stays on the card, unsaved, for the next Save.
    if (JSON.stringify([s.typed, s.flags, s.kinds]) === sent) { s.typed = {}; s.flags = {}; s.kinds = {}; }
    // An answer without the saved settings and their new version: ask for them.
    if (!officeAlertsTakeSettings(s, answer)) readAgain = true;
    showNotification(shellText('Alert settings saved', 'تم حفظ إعدادات التنبيهات'), shellText('The next check uses them.', 'سيعمل بها الفحص القادم.'), 'success');
    // The list says whether the checks are on.
    officeAlertsReadAgain();
  } catch (error) {
    if (!mine()) return;
    if (error && error.status === 409) {
      readAgain = true;
      showNotification(shellText('Settings changed elsewhere', 'تغيّرت الإعدادات من مكان آخر'), shellText('Someone saved these settings in the meantime, so yours were not saved. The latest ones are shown with your changes on top: check them and save again.', 'حفظ شخص آخر هذه الإعدادات في هذه الأثناء، فلم تُحفظ تغييراتك. تُعرض أحدث الإعدادات وفوقها تغييراتك: راجعها ثم احفظ من جديد.'), 'warning');
    } else if (!error || !error.status) {
      readAgain = true;
      showNotification(shellText('Save not confirmed', 'لم يتأكد الحفظ'), shellText('The server did not answer, so it is not known whether the settings were saved. They are being read again: check them.', 'لم يرد الخادم، فلا يُعرف هل حُفظت الإعدادات. تُقرأ الآن من جديد: راجعها.'), 'error');
    } else {
      showNotification(shellText('Could not save the alert settings', 'تعذّر حفظ إعدادات التنبيهات'), officeAlertsProblem(error, 'Nothing was saved. Please try again.', 'لم يُحفظ شيء. حاول مرة أخرى.'), 'error');
    }
  } finally {
    if (mine()) {
      s.saving = false;
      if (readAgain) officeAlertsReadSettings(true);
      officeAlertsRedraw();
    }
  }
}

// "Check now": the server runs a pass at once (it allows one a minute).
async function officeAlertsCheckNow() {
  const s = _officeAlertsSettings;
  if (!isCurrentUserAdmin() || !isServerModeEnabled() || !state.currentUser || s.checking) return;
  const userId = String(state.currentUser.id || '');
  const mine = () => _officeAlertsSettings === s && !!state.currentUser && String(state.currentUser.id || '') === userId;
  s.checking = true;
  s.check = null;
  s.checkProblem = '';
  officeAlertsRedraw();
  try {
    const answer = await apiJson('/api/office-alerts/check', { method: 'POST', body: {} }, { timeoutMs: 60000 });
    if (!mine()) return;
    s.check = { raised: officeAlertsWhole(answer && answer.raised), resolved: officeAlertsWhole(answer && answer.resolved), openCount: officeAlertsWhole(answer && answer.openCount), busy: !!answer && answer.busy === true };
    officeAlertsReadAgain();
    if (typeof officeAlertsPulse === 'function') officeAlertsPulse();
  } catch (error) {
    if (!mine()) return;
    if (error && error.status === 429) s.checkProblem = `${shellText('A check ran less than a minute ago.', 'أُجري فحص قبل أقل من دقيقة.')} ${officeAlertsWaitText(error.retryAfter)}`;
    else if (!error || !error.status) {
      // No answer: the pass may have run. The list says what is open now.
      s.checkProblem = shellText('The server did not answer, so it is not known whether the check ran. The list was read again.', 'لم يرد الخادم، فلا يُعرف هل أُجري الفحص. تمت قراءة القائمة من جديد.');
      officeAlertsReadAgain();
    } else s.checkProblem = officeAlertsProblem(error, 'The check did not run. Please try again.', 'لم يُجرَ الفحص. حاول مرة أخرى.');
  } finally {
    if (mine()) {
      s.checking = false;
      officeAlertsRedraw();
    }
  }
}

function officeAlertsCheckText(check) {
  // The server did not run a second pass beside the one already running: there are no figures of its own.
  if (check.busy) return shellText('Another check is running right now. What it finds will show in the list.', 'يوجد فحص آخر يعمل الآن. ما يجده سيظهر في القائمة.');
  if (check.raised === null || check.resolved === null) return shellText('The check finished.', 'انتهى الفحص.');
  const open = check.openCount === null ? '' : ` ${shellText(`Open now: ${check.openCount}.`, `المفتوحة الآن: ${check.openCount}.`)}`;
  return shellText(`The check finished. New alerts: ${check.raised}. Resolved: ${check.resolved}.`, `انتهى الفحص. تنبيهات جديدة: ${check.raised}. تم حلها: ${check.resolved}.`) + open;
}

function officeAlertsSettingsCard() {
  const s = _officeAlertsSettings;
  const heading = `<div class="management-section-heading"><span class="management-section-icon"><i data-lucide="sliders-horizontal" class="h-5 w-5"></i></span><div><h2 id="office-alerts-settings-title">${shellText('Alert settings', 'إعدادات التنبيهات')}</h2><p>${shellText('What the server watches and when it raises an alert. Only an Admin sees this card.', 'ما يراقبه الخادم ومتى يرفع تنبيهاً. هذه البطاقة للمدير فقط.')}</p></div></div>`;
  const problem = s.error && !s.reading
    ? `<div class="management-alert" role="alert" data-office-alerts-problem="settings"><strong>${s.loaded ? shellText('Could not read the alert settings again. They may be out of date.', 'تعذّرت قراءة إعدادات التنبيهات من جديد. قد تكون غير محدّثة.') : shellText('Could not read the alert settings.', 'تعذّرت قراءة إعدادات التنبيهات.')}</strong><p>${shellEsc(s.error)}</p><button type="button" onclick="officeAlertsRetrySettings()" class="management-button mt-2">${shellText('Try again', 'حاول مرة أخرى')}</button></div>` : '';
  if (!s.loaded) {
    return `
      <section class="management-card" aria-labelledby="office-alerts-settings-title" data-office-alerts-card="settings">
        ${heading}
        ${problem || `<p class="management-note" role="status" data-office-alerts-state="settings-reading">${shellText('Reading the settings…', 'جارٍ قراءة الإعدادات…')}</p>`}
      </section>`;
  }
  const server = s.server;
  const draft = officeAlertsDraft();
  const pending = draft.changed || Object.keys(draft.problems).length > 0;
  // A switch: the name it changes stays data on the box, the handler reads it from there.
  const box = (id, data, handler, on, label) => `<label for="${id}" class="flex items-center gap-3 py-2 text-sm font-semibold text-slate-700 dark:text-slate-200"><input type="checkbox" id="${id}" ${data} onchange="${handler}"${on ? ' checked' : ''} class="h-5 w-5 flex-shrink-0 accent-blue-600"><span>${label}</span></label>`;
  const flag = (name, label) => (typeof server[name] === 'boolean'
    ? box(`office-alerts-set-${name}`, `data-flag="${name}"`, 'officeAlertsSetFlag(this.dataset.flag, this.checked)', typeof s.flags[name] === 'boolean' ? s.flags[name] : server[name], label) : '');
  const serverKinds = server.kinds && typeof server.kinds === 'object' && !Array.isArray(server.kinds) ? server.kinds : {};
  // Known kinds first, in one order; a kind from a newer server after them. A key that is not a plain
  // code is not drawn (it still goes back to the server untouched).
  const kindKeys = Object.keys(serverKinds).filter(key => /^[a-z][a-z0-9_]{0,59}$/.test(key) && typeof serverKinds[key] === 'boolean')
    .sort((a, b) => ((_officeAlertsKindOrder.indexOf(a) + 1) || 99) - ((_officeAlertsKindOrder.indexOf(b) + 1) || 99) || (a < b ? -1 : 1));
  const kinds = kindKeys.map(key => box(`office-alerts-kind-${key}`, `data-kind="${key}"`, 'officeAlertsSetKind(this.dataset.kind, this.checked)', typeof s.kinds[key] === 'boolean' ? s.kinds[key] : serverKinds[key], shellEsc(officeAlertsKindLabel(key)))).join('');
  const fields = _officeAlertsFields.filter(([field]) => typeof server[field] === 'number' && Number.isFinite(server[field])).map(([field, lowest, highest]) => {
    const id = `office-alerts-set-${field}`;
    const text = Object.prototype.hasOwnProperty.call(s.typed, field) ? s.typed[field] : String(server[field]);
    return `<div>
            <label for="${id}" class="management-field-label">${officeAlertsFieldLabel(field)}</label>
            <input id="${id}" type="number" inputmode="numeric" min="${lowest}" max="${highest}" step="1" value="${shellEsc(text)}" data-field="${field}" oninput="officeAlertsSetField(this.dataset.field, this.value)" aria-describedby="${id}-hint" class="management-input">
            <p id="${id}-hint" class="management-dialog-note">${shellText(`A whole number from ${lowest} to ${highest}.`, `عدد صحيح من ${lowest} إلى ${highest}.`)}</p>
            ${s.problems[field] ? `<p id="${id}-problem" class="management-dialog-error" role="alert">${shellText(`Type a whole number from ${lowest} to ${highest}.`, `اكتب عدداً صحيحاً من ${lowest} إلى ${highest}.`)}</p>` : ''}
          </div>`;
  }).join('');
  const sending = typeof s.flags.sendToChannel === 'boolean' ? s.flags.sendToChannel : server.sendToChannel === true;
  const configured = s.channelConfigured !== null ? s.channelConfigured : _officeAlertsList.channelConfigured;
  const channel = typeof server.sendToChannel !== 'boolean' ? '' : `
        <h3 class="management-eyebrow mt-4">${shellText('Alert channel', 'قناة التنبيهات')}</h3>
        ${flag('sendToChannel', shellText('Send to the alert channel', 'الإرسال إلى قناة التنبيهات'))}
        <p class="management-note">${shellText('One short message after a check that found new alerts: how many of each kind and a few receipt numbers or ad references. Never a name or a phone number.', 'رسالة قصيرة واحدة بعد كل فحص وجد تنبيهات جديدة: عدد كل نوع وبعض أرقام الوصولات أو مراجع الإعلانات. بلا أسماء أو أرقام هواتف.')}</p>
        ${configured === false ? `<div class="management-setup-task${sending ? ' is-urgent' : ''}" data-office-alerts-channel="missing"><p><strong>${shellText('The alert channel is not set up on the server.', 'قناة التنبيهات غير مهيأة على الخادم.')}</strong> ${shellText('Nothing is sent until it is, even with this switch on. The channel address is a server setting kept by whoever hosts the app.', 'لن يُرسل شيء قبل تهيئتها، حتى مع تفعيل هذا الخيار. عنوان القناة إعداد في الخادم يحتفظ به من يستضيف التطبيق.')}</p><details><summary>${shellText('Technical details', 'تفاصيل تقنية')}</summary><p>${shellText('Set ALBAYAN_ALERT_WEBHOOK_URL in the server environment to the channel address, then restart the server. The address is never shown in the app.', 'اضبط ALBAYAN_ALERT_WEBHOOK_URL في بيئة الخادم على عنوان القناة ثم أعد تشغيل الخادم. لا يُعرض العنوان داخل التطبيق.')}</p></details></div>` : ''}
        ${configured === true && sending ? `<p class="management-note" data-office-alerts-channel="ready">${shellText('The channel is set up on the server.', 'القناة مهيأة على الخادم.')}</p>` : ''}`;
  return `
      <section class="management-card" aria-labelledby="office-alerts-settings-title" data-office-alerts-card="settings">
        ${heading}
        ${problem}
        ${flag('enabled', shellText('Check the records and raise alerts', 'فحص السجلات ورفع التنبيهات'))}
        ${kinds ? `<h3 class="management-eyebrow mt-4">${shellText('What to watch', 'ما يُراقَب')}</h3>${kinds}` : ''}
        ${fields ? `<h3 class="management-eyebrow mt-4">${shellText('Limits', 'الحدود')}</h3><div class="mt-2 grid gap-3 sm:grid-cols-2">${fields}</div>` : ''}
        ${channel}
        <div class="management-button-row">
          <button type="button" id="office-alerts-save" onclick="officeAlertsSaveSettings()" class="management-button is-primary"${pending && !s.saving && !s.reading ? '' : ' disabled'}>${s.saving ? shellText('Saving…', 'جارٍ الحفظ…') : shellText('Save settings', 'حفظ الإعدادات')}</button>
          <button type="button" id="office-alerts-check" onclick="officeAlertsCheckNow()" class="management-button"${s.checking ? ' disabled aria-busy="true"' : ''}>${s.checking ? shellText('Checking…', 'جارٍ الفحص…') : shellText('Check now', 'افحص الآن')}</button>
        </div>
        <p id="office-alerts-unsaved" class="management-note${pending ? '' : ' hidden'}">${shellText('Unsaved changes. "Check now" uses the saved settings.', 'تغييرات غير محفوظة. «افحص الآن» يعمل بالإعدادات المحفوظة.')}</p>
        ${s.check ? `<p class="management-note" role="status" data-office-alerts-check="done">${shellEsc(officeAlertsCheckText(s.check))}</p>` : ''}
        ${s.checkProblem ? `<p class="management-dialog-error" role="alert" data-office-alerts-check="problem">${shellEsc(s.checkProblem)}</p>` : ''}
      </section>`;
}

function renderOfficeAlertsView() {
  const isAr = state.language === 'ar';
  const title = shellText('Alerts', 'التنبيهات');
  const card = (icon, head, text, mark) => `<div class="hub-card p-8 text-center" data-office-alerts-card="${mark}"><i data-lucide="${icon}" class="w-10 h-10 mx-auto text-slate-300 mb-3"></i><p class="font-bold text-slate-800 dark:text-white">${head}</p><p class="text-sm text-slate-500 mt-1">${text}</p></div>`;
  if (!state.currentUser || !shellCanOpen('alerts')) {
    return `<div class="hub-shell">${card('lock', shellText('No access', 'لا توجد صلاحية'), shellText('Alerts need the permission to view receipts.', 'التنبيهات تحتاج صلاحية عرض الوصولات.'), 'no-access')}</div>`;
  }
  const backTo = shellCanOpen('analytics') ? 'analytics' : 'more';
  // The server raises the alerts: without it there is nothing to ask and nothing is asked.
  if (!isServerModeEnabled()) {
    return `<div class="hub-shell">${hubPageHeader(title, { backTo })}${card('cloud-off', shellText('Alerts need the server', 'التنبيهات تحتاج الخادم'), shellText('The server checks the records and raises the alerts, so they work only when the app is connected to it.', 'الخادم هو الذي يفحص السجلات ويرفع التنبيهات، لذلك تعمل فقط عند اتصال التطبيق به.'), 'local')}</div>`;
  }
  officeAlertsKeepSession();
  officeAlertsEnsure();
  const admin = isCurrentUserAdmin();
  if (admin) officeAlertsReadSettings(false);
  const reading = !!_officeAlertsList.reading;
  const refresh = `<button type="button" onclick="officeAlertsRefresh()" class="management-button" data-office-alerts-refresh${reading ? ' disabled' : ''}><i data-lucide="refresh-cw" class="h-4 w-4 ${reading ? 'animate-spin' : ''}" aria-hidden="true"></i>${shellText('Refresh', 'تحديث')}</button>`;
  return `
    <div class="hub-shell">
      ${hubPageHeader(title, { backTo, trailing: refresh })}
      <div class="management-workspace" dir="${isAr ? 'rtl' : 'ltr'}">
        ${officeAlertsListCard(admin)}
        ${admin ? officeAlertsSettingsCard() : ''}
      </div>
    </div>`;
}
