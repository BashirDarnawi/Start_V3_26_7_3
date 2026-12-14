// ==========================================
// STUDIO HEALTH — admin fact checks (plan tasks P0-05c/d/e, studio.js lazy bundle)
// ==========================================
// An admin-only section under the Ads Studio review queue:
// - the P0-01 facts from GET /api/studio/admin/facts (counts and flags only; the two Meta
//   readings are kept 24 h on the server, "Refresh from Meta" re-reads them: 2 per 10 min;
//   while Meta is paused, or for a row Meta did not answer, the last good reading is shown);
// - the Meta token summary from GET /api/meta-ads/token-health;
// - a "Test subscription" button per linked page and an Instagram "Read test" per linked
//   Instagram account (each once per Tripoli day; the result shows inline, no dialogs);
// - "Check recent comments now" per linked Instagram account (P1-23): the owner's rules answer the
//   new comments as the webhook would; once a minute per account; counts only.
// - the studio jobs heartbeat and the Meta lanes (P5-05) from GET /api/studio/admin/diagnostics,
//   read at most every 10 minutes (a heavier read than the facts);
// - "Test alert channel" (P3-25): POST /api/studio/admin/alert-channel/test, one press per 10 minutes
//   for the whole team; the answer {sent, configured} in words, a 429 shows the wait;
// - a "What to do" line under every item (P5-05): the runbook page it belongs to and a link to the
//   desk section or settings form that fixes or verifies it (the runbook itself is not served).
// The page list comes from /api/social-studio/pages (admins see every linked page). This file
// never sees a Meta token: the server does every Meta call.

const STUDIO_HEALTH_RELOAD_MS = 60000;
const STUDIO_HEALTH_META_TIMEOUT_MS = 45000; // a Meta refresh or test makes several paced calls
const STUDIO_HEALTH_DIAG_MAX_AGE_MS = 10 * 60000;  // the heartbeat and lanes come from /diagnostics: at most every 10 min
const STUDIO_HEALTH_ALERT_KEY = 'alert';  // the busy / results slot of the alert-channel test
const STUDIO_HEALTH_NOTE_MS = 60000;  // how long a Refresh from Meta answer ("just now") holds; a paused one holds until the pause is over
let _studioHealthGeneration = 0;

const _studioHealth = {
  forUser: '',
  loading: false,
  loadedAt: 0,
  facts: null,
  factsError: '',
  token: null,
  tokenError: '',
  pages: [],
  pagesError: '',   // the last /api/social-studio/pages read failed ('' = it answered)
  diag: null,       // the last /diagnostics answer (jobs, metaLanes)
  diagAt: 0,        // when it was last READ (a failed read keeps it, so the next 60 s reload asks again; Refresh from Meta clears it)
  diagError: '',
  refreshing: false,
  refreshNote: null,  // the last Refresh from Meta answer: {report, at} or {text, at} (a refused press); worded at each draw
  busy: Object.create(null),
  results: Object.create(null),
  igForm: Object.create(null)
};

// "Show technical steps" (redesign round 3, finding B-25): which items' steps are open. The screen redraws
// itself while it reads, so this is remembered (by item) until another account signs in.
const _studioHealthSteps = { open: new Set(), all: false };

// Meta error codes the server reports (MetaAdsError codes, which are also the (b) error
// classes, and the check's own). Any other code shows the generic label with the code (LTR).
const STUDIO_HEALTH_META_CODES = {
  authorization: ['Meta refused access (token or page role)', 'رفضت ميتا الوصول (الرمز أو صلاحية الصفحة)'],
  not_found: ['Meta could not find it', 'لم تجده ميتا'],
  rate_limited: ['Meta asked Albayan to wait', 'طلبت ميتا من البيان الانتظار'],
  temporary: ['Meta was temporarily unavailable', 'ميتا غير متاحة مؤقتاً'],
  timeout: ['Meta did not answer in time', 'لم تردّ ميتا في الوقت المحدد'],
  network: ['Meta could not be reached', 'تعذّر الوصول إلى ميتا'],
  request_failed: ['Meta refused the request', 'رفضت ميتا الطلب'],
  invalid_response: ['Meta sent an unreadable answer', 'أرسلت ميتا رداً غير مقروء'],
  invalid_request: ['The request was not valid', 'الطلب غير صالح'],
  invalid_path: ['Albayan refused an unsafe Meta request', 'رفض البيان طلباً غير آمن إلى ميتا'],
  invalid_id: ['The Meta id is not valid', 'معرّف ميتا غير صالح'],
  response_too_large: ['Meta sent more data than Albayan accepts', 'أرسلت ميتا بيانات أكثر مما يقبله البيان'],
  not_configured: ["Albayan's Meta connection is not set up", 'ربط البيان مع ميتا غير مُعدّ'],
  account_not_allowed: ["This ad account is not on Albayan's allowed list", 'هذا الحساب الإعلاني ليس ضمن القائمة المسموحة'],
  not_allowed: ['Not linked to this Albayan Studio request', 'غير مربوطة بهذا الطلب في استوديو البيان'],
  meta_error: ['Meta returned an error', 'أعادت ميتا خطأ'],
  unexpected: ['Meta sent an unexpected answer', 'أرسلت ميتا رداً غير متوقع'],
  not_confirmed: ['Meta did not confirm it', 'لم تؤكد ميتا ذلك'],
  comment_not_found: ['That comment is not among the recent comments read', 'هذا التعليق ليس ضمن التعليقات الأخيرة المقروءة'],
  comments_not_read: ['The comments could not be read', 'تعذّرت قراءة التعليقات'],
  ambiguous_match: ['More than one recent comment holds this code, so nothing was sent. Use a more distinctive code or the comment id', 'أكثر من تعليق حديث يحتوي هذا الرمز، لذلك لم يُرسل شيء. استخدم رمزاً أوضح أو رقم التعليق'],
  unreadable: ['Meta sent an unreadable answer', 'أرسلت ميتا رداً غير مقروء']
};

// /api/studio refusal codes (studio_errors.py).
const STUDIO_HEALTH_REFUSALS = {
  ALREADY_TESTED_TODAY: ['Already tested today. Try again tomorrow (Tripoli time).', 'تم الاختبار اليوم. أعد المحاولة غداً (بتوقيت طرابلس).'],
  META_NOT_CONFIGURED: ["Albayan's Meta connection is not set up, so nothing was tested.", 'ربط البيان مع ميتا غير مُعدّ، لذلك لم يُختبر شيء.'],
  META_PAUSED: ["Meta is paused, so nothing was tested and today's test is still free. Try again in a few minutes.", 'ميتا متوقفة مؤقتاً، لذلك لم يُختبر شيء وما زال اختبار اليوم متاحاً. أعد المحاولة بعد بضع دقائق.'],
  NOT_INSTAGRAM: ['This linked page is not an Instagram account.', 'هذه الصفحة المربوطة ليست حساب إنستغرام.'],
  UNKNOWN_PAGE: ['This page is no longer linked.', 'هذه الصفحة لم تعد مربوطة.'],
  ADMIN_ONLY: ['Only an admin can use this.', 'هذه الأداة للمدير فقط.'],
  CROSS_SITE: ['Open Albayan directly and try again.', 'افتح البيان مباشرة ثم أعد المحاولة.'],
  INVALID_REQUEST: ['Name the comment and write the reply, or leave both empty.', 'حدّد التعليق واكتب الرد، أو اترك الحقلين فارغين.'],
  INVALID_VALUE: ['Check the comment and the reply: the reply up to 300 characters; a code of 6-40 characters with at least one digit, or a comment id of 15+ digits.', 'راجع التعليق والرد: الرد حتى 300 حرف؛ والرمز من 6 إلى 40 حرفاً وفيه رقم واحد على الأقل، أو رقم تعليق من 15 خانة أو أكثر.'],
  UNKNOWN_FIELD: ['The request was not valid.', 'الطلب غير صالح.']
};

function studioHealthText(en, ar) {
  return adsStudioText(en, ar);
}

function studioHealthEsc(value) {
  return Security.escapeHtml(String(value === null || value === undefined ? '' : value));
}

function captureStudioHealthContext() {
  return { generation: _studioHealthGeneration, identity: getAuthMeIdentity() };
}

function studioHealthContextIsCurrent(context) {
  return context.generation === _studioHealthGeneration && context.identity === getAuthMeIdentity();
}

// The flags (loading, refreshing, busy) belong to the request generation that set them: a
// reset starts a new generation and clears them; a request of the same generation always
// clears its own, even when the session changed under it (its result is then dropped).
function studioHealthGenerationIsCurrent(context) {
  return context.generation === _studioHealthGeneration;
}

async function studioHealthApi(path, options = {}, extra = {}) {
  const context = captureStudioHealthContext();
  try {
    const result = await apiJson(path, options, extra);
    if (!studioHealthContextIsCurrent(context)) throw makeSessionChangedError();
    return result;
  } catch (error) {
    if (!studioHealthContextIsCurrent(context)) throw makeSessionChangedError();
    throw error;
  }
}

function resetStudioHealthState() {
  _studioHealthGeneration++;
  _studioHealthSteps.open.clear();
  _studioHealthSteps.all = false;
  _studioHealth.forUser = '';
  _studioHealth.loading = false;
  _studioHealth.loadedAt = 0;
  _studioHealth.facts = null;
  _studioHealth.factsError = '';
  _studioHealth.token = null;
  _studioHealth.tokenError = '';
  _studioHealth.pages = [];
  _studioHealth.pagesError = '';
  _studioHealth.diag = null;
  _studioHealth.diagAt = 0;
  _studioHealth.diagError = '';
  _studioHealth.refreshing = false;
  _studioHealth.refreshNote = null;
  for (const bag of [_studioHealth.busy, _studioHealth.results, _studioHealth.igForm]) {
    for (const key of Object.keys(bag)) delete bag[key];
  }
}

function studioHealthRerender() {
  if (state.currentView === 'ads-studio') { try { render(); } catch (_) {} }
}

function studioHealthErrorText(error) {
  const code = String(error?.payload?.detail?.code || '');
  if (STUDIO_HEALTH_REFUSALS[code]) return studioHealthText(...STUDIO_HEALTH_REFUSALS[code]);
  if (Number(error?.status) === 429) return studioHealthText('Too many tries. Wait a few minutes and try again.', 'محاولات كثيرة. انتظر بضع دقائق ثم أعد المحاولة.');
  if (Number(error?.status) === 403) return studioHealthText('Only an admin can use this.', 'هذه الأداة للمدير فقط.');
  return studioHealthText('The check did not finish. Try again.', 'لم يكتمل الفحص. أعد المحاولة.');
}

function studioHealthCodeLabel(code) {
  const key = String(code || '');
  if (Object.prototype.hasOwnProperty.call(STUDIO_HEALTH_META_CODES, key)) return studioHealthText(...STUDIO_HEALTH_META_CODES[key]);
  return `${studioHealthText('Meta error', 'خطأ من ميتا')} <span dir="ltr">${studioHealthEsc(key || '—')}</span>`;
}

function studioHealthMetaCode(code, providerCode) {
  const label = studioHealthCodeLabel(code);
  return providerCode ? `${label} (${studioHealthText('Meta code', 'رمز ميتا')} <span dir="ltr">${studioHealthEsc(providerCode)}</span>)` : label;
}

// Meta's own numeric codes (fact b): "none" when the failure carried no code.
function studioHealthProviderCodeLabel(code) {
  if (String(code) === 'none') return studioHealthText('No Meta code', 'دون رمز ميتا');
  return `${studioHealthText('Meta code', 'رمز ميتا')} <span dir="ltr">${studioHealthEsc(code)}</span>`;
}

// Ad request statuses (fact c): the Ads Studio labels, "other" for anything else.
function studioHealthStatusLabel(status) {
  if (String(status) === 'other') return studioHealthText('Other status', 'حالة أخرى');
  if (typeof adsStudioStatusMeta === 'function') {
    const meta = adsStudioStatusMeta(status);
    return studioHealthEsc(studioHealthText(meta.label, meta.labelAr));
  }
  return `<span dir="ltr">${studioHealthEsc(status)}</span>`;
}

function studioHealthAge(seconds) {
  const s = Number(seconds);
  if (!Number.isFinite(s)) return studioHealthText('never read', 'لم تُقرأ بعد');
  if (s < 3600) return studioHealthText(`${Math.max(1, Math.round(s / 60))} min ago`, `قبل ${Math.max(1, Math.round(s / 60))} دقيقة`);
  if (s < 172800) return studioHealthText(`${Math.round(s / 3600)} h ago`, `قبل ${Math.round(s / 3600)} ساعة`);
  return studioHealthText(`${Math.round(s / 86400)} days ago`, `قبل ${Math.round(s / 86400)} يوم`);
}

// ---------- loading ----------

async function studioHealthEnsureLoaded(force = false) {
  if (!isCurrentUserAdmin() || !isServerModeEnabled()) return;
  const uid = String(state.currentUser?.id || '');
  if (!uid) return;
  if (_studioHealth.forUser !== uid) { resetStudioHealthState(); _studioHealth.forUser = uid; }
  if (_studioHealth.loading) return;
  if (!force && _studioHealth.loadedAt && Date.now() - _studioHealth.loadedAt < STUDIO_HEALTH_RELOAD_MS) return;
  const context = captureStudioHealthContext();
  _studioHealth.loading = true;
  // The heartbeat and the lanes (P5-05) ride along at most every 10 minutes; the 60 s reload skips them.
  const wantDiag = !_studioHealth.diagAt || Date.now() - _studioHealth.diagAt >= STUDIO_HEALTH_DIAG_MAX_AGE_MS;
  try {
    const [facts, token, pages, diag] = await Promise.allSettled([
      studioHealthApi('/api/studio/admin/facts'),
      studioHealthApi('/api/meta-ads/token-health'),
      studioHealthApi('/api/social-studio/pages'),
      wantDiag ? studioHealthApi('/api/studio/admin/diagnostics') : Promise.resolve(null)
    ]);
    if (!studioHealthContextIsCurrent(context)) return;
    _studioHealth.facts = facts.status === 'fulfilled' ? facts.value : _studioHealth.facts;
    _studioHealth.factsError = facts.status === 'fulfilled' ? '' : studioHealthErrorText(facts.reason);
    _studioHealth.token = token.status === 'fulfilled' ? token.value : null;
    _studioHealth.tokenError = token.status === 'fulfilled' ? '' : studioHealthErrorText(token.reason);
    if (pages.status === 'fulfilled') _studioHealth.pages = Array.isArray(pages.value?.pages) ? pages.value.pages : [];
    _studioHealth.pagesError = pages.status === 'fulfilled' ? '' : studioHealthErrorText(pages.reason);  // the last good list stays
    if (wantDiag) {
      // Only a read that answered starts the 10 minutes; a failed one keeps the old stamp, so the
      // 60 s reload asks again (the facts loaded, so this is no request loop: one try a minute).
      if (diag.status === 'fulfilled') { _studioHealth.diagAt = Date.now(); _studioHealth.diag = diag.value && typeof diag.value === 'object' ? diag.value : null; _studioHealth.diagError = ''; }
      else _studioHealth.diagError = studioHealthErrorText(diag.reason);
    }
  } finally {
    if (studioHealthGenerationIsCurrent(context)) {
      _studioHealth.loading = false;
      // a failed load waits like a good one (no request loop); a load dropped by a session change does not
      if (studioHealthContextIsCurrent(context)) _studioHealth.loadedAt = Date.now();
      studioHealthRerender();
    }
  }
}

// A Refresh from Meta answer in words, as of now. It speaks of the moment it came (at): "just now", "another
// admin is refreshing", "try again in about N min". So it is worded again at each draw and is gone (null) once
// that no longer holds: a minute after it came, or, for a paused answer, when the pause is over.
function studioHealthRefreshNote(report, at = Date.now()) {
  const meta = report?.meta || {};
  const facts = report?.facts || {};
  const since = Math.max(0, Date.now() - (Number(at) || 0));
  const holdMs = meta.paused && !meta.refreshed
    ? Math.max(STUDIO_HEALTH_NOTE_MS, (Number(meta.retryAfterSeconds) || 0) * 1000)
    : STUDIO_HEALTH_NOTE_MS;
  if (since >= holdMs) return null;
  const kept = (facts.f?.accounts || []).filter(row => row && row.kept).length + (Number(facts.i?.kept) || 0);
  if (meta.refreshed) {
    return kept
      ? { tone: 'amber', text: studioHealthText(`Read from Meta just now. ${kept} rows could not be read again: their last good values are shown with the error.`, `قُرئت من ميتا الآن. تعذّرت إعادة قراءة ${kept} من الصفوف: تظهر آخر قيم سليمة لها مع الخطأ.`) }
      : { tone: 'emerald', text: studioHealthText('Read from Meta just now.', 'قُرئت من ميتا الآن.') };
  }
  if (meta.paused) {
    const minutes = Math.max(1, Math.ceil((holdMs - since) / 60000));  // counted down to the end of the pause
    return { tone: 'amber', text: studioHealthText(`Meta is paused; showing the last reading. Try again in about ${minutes} min.`, `ميتا متوقفة مؤقتاً؛ تظهر آخر قراءة. أعد المحاولة بعد نحو ${minutes} دقيقة.`) };
  }
  if (meta.busy) return { tone: 'amber', text: studioHealthText('Another admin is refreshing. The saved reading is shown.', 'مدير آخر يحدّث الآن. تظهر القراءة المحفوظة.') };
  if (meta.configured === false) return { tone: 'amber', text: studioHealthText('Meta is not connected, so nothing was read.', 'ميتا غير مربوطة، لذلك لم يُقرأ شيء.') };
  return { tone: 'amber', text: studioHealthText('Nothing new was read from Meta. The last good values are kept and the errors are shown beside them.', 'لم يُقرأ شيء جديد من ميتا. بقيت آخر قيم سليمة وتظهر الأخطاء بجانبها.') };
}

// The note under Refresh from Meta: the last answer as of now (a refused press holds a minute too).
function studioHealthRefreshNoteNow() {
  const answer = _studioHealth.refreshNote;
  if (!answer) return null;
  if (typeof answer.text !== 'string') return studioHealthRefreshNote(answer.report, answer.at);
  return Date.now() - answer.at < STUDIO_HEALTH_NOTE_MS ? { tone: 'rose', text: answer.text } : null;
}

async function studioHealthRefreshFacts() {
  if (!isCurrentUserAdmin() || _studioHealth.refreshing) return;
  const context = captureStudioHealthContext();
  _studioHealth.refreshing = true;
  _studioHealth.refreshNote = null;
  studioHealthRerender();
  try {
    const facts = await studioHealthApi('/api/studio/admin/facts?refresh=1', {}, { timeoutMs: STUDIO_HEALTH_META_TIMEOUT_MS });
    if (!studioHealthContextIsCurrent(context)) return;
    _studioHealth.facts = facts;
    _studioHealth.refreshNote = { report: facts, at: Date.now() };
  } catch (error) {
    if (!studioHealthContextIsCurrent(context)) return;
    _studioHealth.refreshNote = { text: studioHealthErrorText(error), at: Date.now() };
  } finally {
    if (studioHealthGenerationIsCurrent(context)) {
      _studioHealth.refreshing = false;
      // The admin asked for fresh readings: the load that follows this draw asks for the heartbeat
      // and the lanes too, however fresh (or failed) the last /diagnostics read was.
      _studioHealth.diagAt = 0;
      _studioHealth.loadedAt = 0;
      studioHealthRerender();
    }
  }
}

// ---------- the two test buttons ----------

async function studioHealthSubscribeTest(pageId) {
  const key = `sub:${pageId}`;
  if (!isCurrentUserAdmin() || _studioHealth.busy[key]) return;
  const context = captureStudioHealthContext();
  _studioHealth.busy[key] = true;
  delete _studioHealth.results[key];
  studioHealthRerender();
  try {
    const result = await studioHealthApi(`/api/studio/admin/pages/${encodeURIComponent(pageId)}/subscribe-test`, { method: 'POST', body: {} }, { timeoutMs: STUDIO_HEALTH_META_TIMEOUT_MS });
    if (!studioHealthContextIsCurrent(context)) return;
    _studioHealth.results[key] = result?.ok
      ? { tone: 'emerald', text: studioHealthText('Subscribed: Facebook comments will reach Albayan.', 'تم الاشتراك: ستصل تعليقات فيسبوك إلى البيان.') }
      : { tone: 'rose', text: `${studioHealthText('Not subscribed', 'لم يتم الاشتراك')}: ${studioHealthMetaCode(result?.errorCode, result?.providerCode)}` };
  } catch (error) {
    if (!studioHealthContextIsCurrent(context)) return;
    _studioHealth.results[key] = { tone: 'amber', text: studioHealthErrorText(error) };
  } finally {
    if (studioHealthGenerationIsCurrent(context)) { delete _studioHealth.busy[key]; studioHealthRerender(); }
  }
}

function studioHealthSetIgField(pageId, field, value) {
  const form = _studioHealth.igForm[pageId] || (_studioHealth.igForm[pageId] = { target: '', text: '' });
  form[field] = String(value || '');
}

function studioHealthIgBody(pageId) {
  const form = _studioHealth.igForm[pageId] || {};
  const target = String(form.target || '').trim();
  const text = String(form.text || '').trim();
  if (!target && !text) return undefined;
  const body = { text };
  // Only a 15+ digit number is an Instagram comment id; anything else is a code written in it.
  if (/^\d{15,40}$/.test(target)) body.replyToCommentId = target;
  else body.replyToCommentContaining = target;
  return body;
}

function studioHealthIgResultText(result) {
  const read = result?.errorCode
    ? `${studioHealthText('Reading stopped', 'توقفت القراءة')}: ${studioHealthMetaCode(result.errorCode, result.providerCode)}`
    : studioHealthText(`Read ${result?.commentsRead || 0} comments from ${result?.mediaWithComments || 0} recent posts (${result?.mediaRead || 0} posts checked).`,
      `قُرئ ${result?.commentsRead || 0} تعليقاً من ${result?.mediaWithComments || 0} منشورات حديثة (فُحص ${result?.mediaRead || 0} منشوراً).`);
  if (!result?.replyRequested) return read;
  let reply;
  if (result.replySent) reply = studioHealthText('The reply was sent.', 'أُرسل الرد.');
  else if (result.alreadyReplied) reply = studioHealthText('This comment was already answered by a test; nothing was sent again.', 'سبق الرد على هذا التعليق في اختبار؛ لم يُرسل شيء مرة أخرى.');
  else if (result.replyState === 'unknown') reply = studioHealthText('The reply may have been sent. Check the comment on Instagram; it will not be sent again.', 'ربما أُرسل الرد. تحقّق من التعليق على إنستغرام؛ لن يُرسل مرة أخرى.');
  else {
    const matches = Number(result.replyMatchCount) || 0;
    const count = result.replyErrorCode === 'ambiguous_match' ? ` (${studioHealthText(`${matches} comments match`, `${matches} تعليقات مطابقة`)})` : '';
    reply = `${studioHealthText('No reply sent', 'لم يُرسل رد')}: ${studioHealthMetaCode(result.replyErrorCode || 'not_confirmed', '')}${count}`;
  }
  return `${read} ${reply}`;
}

async function studioHealthIgReadTest(pageId) {
  const key = `ig:${pageId}`;
  if (!isCurrentUserAdmin() || _studioHealth.busy[key]) return;
  const context = captureStudioHealthContext();
  const body = studioHealthIgBody(pageId);
  _studioHealth.busy[key] = true;
  delete _studioHealth.results[key];
  studioHealthRerender();
  try {
    const result = await studioHealthApi(`/api/studio/admin/instagram/${encodeURIComponent(pageId)}/read-test`, { method: 'POST', body: body || {} }, { timeoutMs: STUDIO_HEALTH_META_TIMEOUT_MS });
    if (!studioHealthContextIsCurrent(context)) return;
    const good = !result?.errorCode && (!result?.replyRequested || result?.replySent);
    _studioHealth.results[key] = { tone: good ? 'emerald' : 'amber', text: studioHealthIgResultText(result) };
  } catch (error) {
    if (!studioHealthContextIsCurrent(context)) return;
    _studioHealth.results[key] = { tone: 'amber', text: studioHealthErrorText(error) };
  } finally {
    if (studioHealthGenerationIsCurrent(context)) { delete _studioHealth.busy[key]; studioHealthRerender(); }
  }
}

// ---------- "Check recent comments now" (P1-23) ----------

// {read, new, replied, skipped} (+ errorCode: Meta's error class when the read stopped early).
function studioHealthCheckResultText(result) {
  const n = key => Math.max(0, Math.trunc(Number(result?.[key]) || 0));
  const counts = studioHealthText(
    `Read ${n('read')} comments: ${n('new')} new, ${n('replied')} answered, ${n('skipped')} skipped (already seen, too old or the account's own).`,
    `قُرئ ${n('read')} تعليقاً: ${n('new')} جديدة، و${n('replied')} رُدّ عليها، و${n('skipped')} تُخطّيت (سبقت قراءتها أو قديمة أو من الحساب نفسه).`);
  if (!result?.errorCode) return counts;
  return `${counts} ${studioHealthText('Reading stopped early', 'توقفت القراءة مبكراً')}: ${studioHealthMetaCode(result.errorCode, '')}`;
}

// A refused check: a 429 or 409 {code, message} in the viewer's language through the studio's
// Arabic map (a 429 carries no payload: apiJson puts the detail, as JSON, in the message).
function studioHealthCheckErrorText(error) {
  const status = Number(error?.status);
  if (status === 429 || status === 409) {
    let detail = error?.payload?.detail || String(error?.message || '');
    if (typeof detail === 'string' && detail.startsWith('{')) { try { detail = JSON.parse(detail); } catch (_) {} }
    const text = adsStudioRefusalText(detail);
    if (text && !text.startsWith('{')) return studioHealthEsc(text);
  }
  return studioHealthErrorText(error);
}

async function studioHealthCheckComments(pageId) {
  const key = `chk:${pageId}`;
  if (!isCurrentUserAdmin() || _studioHealth.busy[key]) return;
  const context = captureStudioHealthContext();
  _studioHealth.busy[key] = true;
  delete _studioHealth.results[key];
  studioHealthRerender();
  try {
    const result = await studioHealthApi(`/api/studio/admin/pages/${encodeURIComponent(pageId)}/check-comments`, { method: 'POST', body: {} }, { timeoutMs: STUDIO_HEALTH_META_TIMEOUT_MS });
    if (!studioHealthContextIsCurrent(context)) return;
    _studioHealth.results[key] = { tone: result?.errorCode ? 'amber' : 'emerald', text: studioHealthCheckResultText(result) };
  } catch (error) {
    if (!studioHealthContextIsCurrent(context)) return;
    _studioHealth.results[key] = { tone: 'amber', text: studioHealthCheckErrorText(error) };
  } finally {
    if (studioHealthGenerationIsCurrent(context)) { delete _studioHealth.busy[key]; studioHealthRerender(); }
  }
}

// ---------- "Test alert channel" (P3-25) ----------

// {sent, configured} from POST /api/studio/admin/alert-channel/test, in words.
function studioHealthAlertResult(result) {
  if (result?.configured === false) {
    return { tone: 'amber', text: studioHealthText('No staff alert channel is set up, so nothing was sent. Alerts stay in the Alerts list only.', 'قناة تنبيهات الفريق غير مُعدّة، لذلك لم يُرسل شيء. تبقى التنبيهات في قائمة التنبيهات فقط.') };
  }
  if (result?.sent === true) return { tone: 'emerald', text: studioHealthText('The test alert was sent. Check that it arrived in the staff channel.', 'أُرسل التنبيه التجريبي. تأكد من وصوله إلى قناة الفريق.') };
  return { tone: 'rose', text: studioHealthText('The channel is set up but did not accept the test alert. Check the webhook address in Jelastic and the container log (runbook 0.5); until it works, the on-duty rule applies.', 'القناة مُعدّة لكنها لم تقبل التنبيه التجريبي. راجع عنوان الويب هوك في Jelastic وسجل الحاوية (دليل التشغيل 0.5)؛ وحتى تعمل، تسري قاعدة المناوبة.') };
}

// A refused test: the 429 shows the wait (Retry-After through apiJson's retryAfter; one press per
// 10 minutes for the whole team), the other refusals through the studio map.
function studioHealthAlertErrorText(error) {
  if (Number(error?.status) === 429) {
    const minutes = Math.max(1, Math.ceil((Number(error?.retryAfter) || 600) / 60));
    return studioHealthText(`One test alert every 10 minutes for the whole team. Try again in about ${minutes} min.`, `تنبيه تجريبي واحد كل 10 دقائق للفريق كله. أعد المحاولة بعد نحو ${minutes} دقيقة.`);
  }
  return studioHealthErrorText(error);
}

async function studioHealthTestAlertChannel() {
  const key = STUDIO_HEALTH_ALERT_KEY;
  if (!isCurrentUserAdmin() || _studioHealth.busy[key]) return;
  const context = captureStudioHealthContext();
  _studioHealth.busy[key] = true;
  delete _studioHealth.results[key];
  studioHealthRerender();
  try {
    const result = await studioHealthApi('/api/studio/admin/alert-channel/test', { method: 'POST', body: {} }, { timeoutMs: STUDIO_HEALTH_META_TIMEOUT_MS });
    if (!studioHealthContextIsCurrent(context)) return;
    _studioHealth.results[key] = studioHealthAlertResult(result);
  } catch (error) {
    if (!studioHealthContextIsCurrent(context)) return;
    const note = { tone: 'amber', text: studioHealthAlertErrorText(error) };
    // A 429's "try again in about N min" speaks of this moment: the draw counts it down and drops it when the wait is over.
    if (Number(error?.status) === 429) note.until = Date.now() + (Number(error?.retryAfter) || 600) * 1000;
    _studioHealth.results[key] = note;
  } finally {
    if (studioHealthGenerationIsCurrent(context)) { delete _studioHealth.busy[key]; studioHealthRerender(); }
  }
}

// ---------- "What to do" (P5-05) ----------

// The runbook (docs/studio-redesign/RUNBOOK.md) is not served by the site, so every item's line names
// its runbook page and links the desk section or settings form that fixes or verifies it: a button
// in the Team desk (studioDeskGo, 15p); the classic review tab has no desk, so it names the place in
// words. 'pages' scrolls to the Meta tests of the linked pages below, in both layouts.
// key: [desk section, id, English, Arabic]
const STUDIO_HEALTH_FIXES = Object.freeze({
  diagnostics: ['more', 'diagnostics', 'Diagnostics', 'التشخيص'],
  alerts: ['more', 'alerts', 'Alerts', 'التنبيهات'],
  requests: ['requests', '', 'Requests', 'الطلبات'],
  capabilities: ['more', 'settings-capabilities', 'Reply channels', 'قنوات الردود'],
  limits: ['more', 'settings-limits', 'Budget limits', 'حدود الميزانية'],
  settlement: ['more', 'settings-settlement', 'Settlement', 'التسوية'],
  intake: ['more', 'settings-intake', 'Intake', 'استقبال الطلبات'],
  pages: ['', 'studio-health-pages', 'Linked pages: Meta tests', 'الصفحات المربوطة: اختبارات ميتا']
});

function studioHealthDeskOpen() {
  return typeof studioDeskGo === 'function' && typeof studioV2Frame === 'function' && studioV2Frame() === 'staff';
}

function studioHealthGoFix(key) {
  const fix = STUDIO_HEALTH_FIXES[String(key || '')];
  if (!fix) return false;
  if (key === 'pages') {
    try {
      const el = typeof document !== 'undefined' ? document.getElementById(fix[1]) : null;
      if (el && typeof el.scrollIntoView === 'function') { el.scrollIntoView({ behavior: 'smooth', block: 'start' }); return true; }
    } catch (_) { /* nothing to scroll to */ }
    return false;
  }
  return studioHealthDeskOpen() ? studioDeskGo(fix[0], fix[1]) === true : false;
}

// One item's line: "What to do (runbook §x): <the steps> <the link>". id names the item in tests.
// runbook '' = the item has no runbook page of its own (the line says only "What to do").
// setting: the name of the server setting the item's reading speaks of (studioHealthSetting), or ''.
function studioHealthFix(id, key, runbook, en, ar, setting = '') {
  const fix = STUDIO_HEALTH_FIXES[key];
  const label = studioHealthText(fix[2], fix[3]);
  const linked = key === 'pages' || studioHealthDeskOpen();
  // The pointer in words (no desk here): the desk section, and More only for the items under it.
  const pointer = [studioHealthText('Team desk', 'مكتب الفريق')]
    .concat(fix[0] === 'more' ? [studioHealthText('More', 'المزيد')] : [], [label])
    .join(adsStudioIsAr() ? ' ← ' : ' → ');
  const where = linked
    ? `<button type="button" data-testid="studio-health-fix-link-${id}" onclick="studioHealthGoFix('${key}')" class="touch-target min-h-11 inline-flex items-center gap-1 rounded-xl border border-blue-200 dark:border-blue-800 px-3 text-xs font-bold text-blue-700 dark:text-blue-300 hover:bg-blue-50 dark:hover:bg-blue-900/20 align-middle"><i data-lucide="${key === 'pages' ? 'arrow-down' : 'arrow-right'}" class="w-3.5 h-3.5" aria-hidden="true"></i>${label}</button>`
    : `<span class="font-bold text-slate-800 dark:text-slate-100">${pointer}</span>`;
  const heading = runbook
    ? studioHealthText(`What to do (runbook ${runbook})`, `ماذا تفعل (دليل التشغيل ${runbook})`)
    : studioHealthText('What to do', 'ماذا تفعل');
  return studioHealthSteps(id, `<p class="mt-2 text-[11px] leading-relaxed text-slate-600 dark:text-slate-300" data-testid="studio-health-fix-${id}" data-fix="${key}" data-linked="${linked ? '1' : '0'}"><strong>${heading}:</strong> ${studioHealthText(en, ar)} ${where}</p>${setting}`);
}

// A server setting's name (redesign round 4): never inside the sentence a person reads first; it sits with
// the other technical steps, one press away (a note's own fold, or the last line of an item's fold).
function studioHealthSetting(name) {
  return `<p class="mt-2 text-[11px] leading-relaxed text-slate-600 dark:text-slate-300" data-testid="studio-health-setting">${studioHealthText('Server setting:', 'إعداد الخادم:')} <span dir="ltr" class="font-mono">${studioHealthEsc(name)}</span></p>`;
}

// "Show technical steps" (redesign round 3, finding B-25): an item shows its reading; its "What to do" line,
// which names server settings and runbook pages, is one press away (state: _studioHealthSteps, at the top).
function studioHealthSteps(id, inner) {
  const open = _studioHealthSteps.all || _studioHealthSteps.open.has(id);
  return `<details class="tech-steps" data-testid="studio-health-steps-${id}"${open ? ' open' : ''} ontoggle="studioHealthStepsToggled('${id}', this.open)"><summary>${studioHealthText('Show technical steps', 'عرض الخطوات التقنية')}</summary><div class="tech-steps-body">${inner}</div></details>`;
}

function studioHealthStepsToggled(id, open) {
  if (open) { _studioHealthSteps.open.add(id); return; }
  if (_studioHealthSteps.all) {
    // One fold closed by hand after "Show all": the others stay open, and the button offers "Show all" again.
    try { document.querySelectorAll('[data-testid^="studio-health-steps-"]').forEach(el => { if (el.open && el.dataset) _studioHealthSteps.open.add(String(el.dataset.testid).slice('studio-health-steps-'.length)); }); } catch (_) { /* nothing drawn */ }
    _studioHealthSteps.all = false;
    studioHealthStepsButton();
  }
  _studioHealthSteps.open.delete(id);
}

// The one button that opens (or closes) every item's steps, for whoever looks after the server.
function studioHealthAllSteps() {
  _studioHealthSteps.all = !_studioHealthSteps.all;
  if (!_studioHealthSteps.all) _studioHealthSteps.open.clear();
  try { document.querySelectorAll('[data-testid^="studio-health-steps-"]').forEach(el => { el.open = _studioHealthSteps.all; }); } catch (_) { /* nothing drawn */ }
  studioHealthStepsButton();
  return _studioHealthSteps.all;
}

function studioHealthStepsLabel() {
  return _studioHealthSteps.all ? studioHealthText('Hide all technical steps', 'إخفاء كل الخطوات التقنية') : studioHealthText('Show all technical steps', 'عرض كل الخطوات التقنية');
}

function studioHealthStepsButton() {
  try {
    const button = document.querySelector('[data-testid="studio-health-steps-all"]');
    if (button) { button.textContent = studioHealthStepsLabel(); button.setAttribute('aria-pressed', _studioHealthSteps.all ? 'true' : 'false'); }
  } catch (_) { /* nothing drawn */ }
}

// ---------- rendering ----------

function studioHealthTone(tone) {
  const tones = {
    emerald: 'bg-emerald-50 dark:bg-emerald-900/20 text-emerald-800 dark:text-emerald-200',
    amber: 'bg-amber-50 dark:bg-amber-900/20 text-amber-800 dark:text-amber-200',
    rose: 'bg-red-50 dark:bg-red-900/20 text-red-800 dark:text-red-200'
  };
  return tones[tone] || tones.amber;
}

function studioHealthNote(note, testId = '') {
  return note ? `<p class="mt-2 rounded-xl ${studioHealthTone(note.tone)} p-3 text-sm" role="status"${testId ? ` data-testid="${testId}" data-tone="${studioHealthEsc(note.tone)}"` : ''}>${note.text}</p>` : '';
}

function studioHealthCard(icon, title, body) {
  return `<div class="rounded-2xl border border-slate-200 dark:border-slate-700 bg-white/70 dark:bg-slate-800/70 p-4"><div class="flex items-center gap-2 mb-2"><i data-lucide="${icon}" class="w-4 h-4 text-blue-600"></i><h4 class="text-sm font-black text-slate-900 dark:text-white">${title}</h4></div><div class="space-y-1 text-sm text-slate-600 dark:text-slate-300">${body}</div></div>`;
}

function studioHealthLine(label, value) {
  return `<div class="flex items-center justify-between gap-3"><span>${label}</span><span class="font-bold text-slate-900 dark:text-white" dir="ltr">${value}</span></div>`;
}

// A {key: count} map as lines; ``label`` turns each key into bilingual HTML (never the raw key).
function studioHealthCounts(map, label) {
  const entries = Object.entries(map || {}).filter(([, n]) => Number(n) > 0);
  return entries.map(([name, n]) => studioHealthLine(label(name), studioHealthEsc(n))).join('');
}

function studioHealthSecondsSince(stamp) {
  const at = Date.parse(String(stamp || ''));
  return Number.isFinite(at) ? Math.max(0, (Date.now() - at) / 1000) : NaN;
}

// One ad account's minimum daily budget: its values, and beside them the error of a later
// read that failed (the server keeps the last good values of a row Meta did not answer).
function studioHealthBudgetRow(row) {
  const hasValues = row.readAt ? true : !row.errorCode;
  const error = row.errorCode ? studioHealthMetaCode(row.errorCode, row.providerCode) : '';
  if (!hasValues) return studioHealthLine(studioHealthEsc(row.account), error);
  const values = `${studioHealthEsc(row.currency)} ${studioHealthEsc(row.minDailyBudget ?? '—')} <span class="text-[11px] text-slate-500">${studioHealthText('(smallest unit, e.g. cents)', '(أصغر وحدة، مثل السنت)')}</span>`;
  if (!error) return studioHealthLine(studioHealthEsc(row.account), values);
  const age = studioHealthSecondsSince(row.readAt);
  const earlier = Number.isFinite(age) ? ` (${studioHealthAge(age)})` : '';
  return studioHealthLine(studioHealthEsc(row.account), `${values} <span class="block text-[11px] font-normal text-amber-700 dark:text-amber-300">${studioHealthText('Earlier reading', 'قراءة سابقة')}${earlier} · ${studioHealthText('last try', 'آخر محاولة')}: ${error}</span>`);
}

function studioHealthPercentiles(values, unit) {
  if (!values) return studioHealthText('no data yet', 'لا بيانات بعد');
  return studioHealthText(`median ${values.p50}${unit}, 95% ≤ ${values.p95}${unit}, max ${values.max}${unit} (${values.sample})`,
    `الوسيط ${values.p50}${unit}، و95% ≤ ${values.p95}${unit}، والأعلى ${values.max}${unit} (${values.sample})`);
}

function studioHealthYesNo(value) {
  if (value === true) return studioHealthText('yes', 'نعم');
  if (value === false) return studioHealthText('no', 'لا');
  return studioHealthText('unknown', 'غير معروف');
}

// Which key the server uses now (token_health_report.tokenSource), in words.
function studioHealthTokenSource(source) {
  if (source === 'connection') return studioHealthText('Connect with Facebook', 'الربط مع فيسبوك');
  if (source === 'environment') return studioHealthText('hosting settings', 'إعدادات الاستضافة');
  if (source === 'none') return studioHealthText('no key yet', 'لا يوجد مفتاح بعد');
  return '';
}

// The token's "what to do" (runbook 3.1 expiring, 3.2 invalid) and the webhook counters' (3.10).
function studioHealthTokenFix(unset = false) {
  return studioHealthFix('token', 'diagnostics', '3.1 / 3.2',
    'Few days left, or not valid: an admin presses Reconnect in Meta Sync (Connect with Facebook), or makes a new system-user token in Meta Business Settings, puts it in the Meta key variable in Jelastic (runbook 3.1) and restarts; then confirm "valid" in',
    'أيام قليلة متبقية أو الرمز غير صالح: يضغط المدير «إعادة الربط» في مزامنة ميتا (الربط مع فيسبوك)، أو ينشئ رمزاً جديداً للمستخدم النظامي في إعدادات أعمال ميتا ويضعه في متغيّر مفتاح ميتا في Jelastic (دليل التشغيل 3.1) ثم يعيد التشغيل؛ ثم تأكد من «صالح» في',
    unset ? studioHealthSetting('ALBAYAN_META_APP_ID') : '');
}

function studioHealthWebhooksFix() {
  return studioHealthFix('webhooks', 'pages', '3.10',
    'No deliveries while pages are linked: press Test subscription on each linked page in',
    'لا تسليمات مع وجود صفحات مربوطة: اضغط اختبار الاشتراك لكل صفحة مربوطة في');
}

function renderStudioHealthToken() {
  const t = _studioHealth.token;
  if (!t) return studioHealthCard('key-round', studioHealthText('Meta token', 'رمز ميتا'), studioHealthEsc(_studioHealth.tokenError || studioHealthText('Loading…', 'جارٍ التحميل…')) + studioHealthTokenFix());
  const webhooks = Object.values(t.webhookCounts?.countsByObjectField || {}).reduce((sum, n) => sum + (Number(n) || 0), 0);
  const source = studioHealthTokenSource(t.tokenSource);
  let body = source ? studioHealthLine(studioHealthText('Key in use', 'المفتاح المستخدم'), source) : '';
  if (t.configured === false) body += `<p>${studioHealthText('The token check is not set up.', 'فحص الرمز غير مُعدّ.')}</p>`;
  else if (!t.checked) body += `<p>${studioHealthText('Not checked yet for the current token.', 'لم يُفحص الرمز الحالي بعد.')}</p>`;
  else body += [
    studioHealthLine(studioHealthText('Valid', 'صالح'), studioHealthYesNo(t.isValid === true)),
    studioHealthLine(studioHealthText('Days left', 'الأيام المتبقية'), t.expiresNever ? studioHealthText('never expires', 'لا ينتهي') : studioHealthEsc(t.daysLeft ?? '—')),
    studioHealthLine(studioHealthText('Missing permissions', 'صلاحيات ناقصة'), studioHealthEsc((t.missingScopes || []).length))
  ].join('');
  body += studioHealthTokenFix(t.configured === false);
  body += studioHealthLine(studioHealthText('Webhook deliveries counted', 'تسليمات الويب هوك المحسوبة'), studioHealthEsc(webhooks));
  body += studioHealthWebhooksFix();
  return studioHealthCard('key-round', studioHealthText('Meta token', 'رمز ميتا'), body);
}

// The Meta lanes (runbook 3.4) as the diagnostics report them: the app-wide pause, then each lane.
const STUDIO_HEALTH_LANES = Object.freeze([['admin', 'Manager sync', 'مزامنة المدير'], ['studio_results', 'Studio results', 'نتائج الاستوديو'], ['page', 'Page replies', 'ردود الصفحات']]);

function studioHealthMinutes(seconds) {
  return Math.max(1, Math.ceil((Number(seconds) || 0) / 60));
}

function studioHealthLaneValue(lane) {
  if (!lane || typeof lane !== 'object') return studioHealthText('unknown', 'غير معروف');
  if (lane.paused) return studioHealthText(`paused ${studioHealthMinutes(lane.retryAfterSeconds)} min`, `متوقف ${studioHealthMinutes(lane.retryAfterSeconds)} دقيقة`);
  const parks = Number(lane.parkCount) || 0;
  const usage = Number.isFinite(Number(lane.usagePercent)) ? `${Math.max(0, Math.min(100, Math.trunc(Number(lane.usagePercent))))}%` : '—';
  return parks
    ? studioHealthText(`usage ${usage} · ${parks} parked`, `الاستخدام ${usage} · ${parks} موقوفة`)
    : studioHealthText(`usage ${usage}`, `الاستخدام ${usage}`);
}

// When the last /diagnostics read was, and when the next comes: after 10 minutes; within a minute
// when the last read failed (the 60 s reload asks again), and at once through Refresh from Meta.
function studioHealthDiagNote() {
  const read = _studioHealth.diagAt ? `${studioHealthText('Read', 'قُرئ')} ${studioHealthAge((Date.now() - _studioHealth.diagAt) / 1000)}` : '';
  if (_studioHealth.diagError) {
    return `<p class="text-[11px] text-amber-700 dark:text-amber-300" data-diag="failed">${read ? `${read} · ` : ''}${studioHealthText('The last read failed', 'فشلت آخر قراءة')}: ${studioHealthEsc(_studioHealth.diagError)} · ${studioHealthText('read again within a minute; Refresh from Meta asks now', 'تُعاد القراءة خلال دقيقة؛ وتحديث من ميتا يطلبها الآن')}</p>`;
  }
  return read ? `<p class="text-[11px] text-slate-500" data-diag="read">${read} · ${studioHealthText('read again after 10 min', 'يُقرأ مجدداً بعد 10 دقائق')}</p>` : '';
}

// The studio jobs heartbeat (runbook 3.6) and the Meta lanes (3.4), from the last /diagnostics read.
function renderStudioHealthJobsAndLanes() {
  const report = _studioHealth.diag;
  const readNote = studioHealthDiagNote();
  const jobs = report && report.jobs && typeof report.jobs === 'object' ? report.jobs : null;
  const lanesReport = report && report.metaLanes && typeof report.metaLanes === 'object' ? report.metaLanes : null;
  const none = () => `<p>${studioHealthEsc(_studioHealth.diagError ? studioHealthText('No reading yet.', 'لا قراءة بعد.') : studioHealthText('Loading…', 'جارٍ التحميل…'))}</p>`;
  let jobsBody;
  if (!report) jobsBody = none();
  else if (!jobs) jobsBody = `<p>${studioHealthText('No heartbeat in the report.', 'لا نبض في التقرير.')}</p>`;
  else {
    const late = jobs.enabled === false || jobs.late === true;
    const stateText = jobs.enabled === false
      ? studioHealthText('switched off here', 'متوقفة هنا')
      : jobs.late === true ? studioHealthText('LATE', 'متأخر') : studioHealthText('fine', 'سليم');
    const tick = jobs.lastTickAt ? studioHealthAge(Number(jobs.ageSeconds)) : studioHealthText('never ticked', 'لم تنبض بعد');
    const lastError = jobs.lastError && typeof jobs.lastError === 'object' && jobs.lastError.job ? studioHealthLine(studioHealthText('Last error', 'آخر خطأ'), `<span dir="ltr">${studioHealthEsc(String(jobs.lastError.job).slice(0, 40))}: ${studioHealthEsc(String(jobs.lastError.error || '').slice(0, 80))}</span>`) : '';
    jobsBody = studioHealthLine(studioHealthText('Heartbeat', 'النبض'), `<span data-testid="studio-health-heartbeat" data-late="${late ? '1' : '0'}" class="${late ? 'text-red-700 dark:text-red-300' : 'text-emerald-700 dark:text-emerald-300'}">${stateText}</span>`)
      + studioHealthLine(studioHealthText('Last tick', 'آخر نبضة'), tick) + lastError;
  }
  const jobsFix = studioHealthFix('heartbeat', 'diagnostics', '3.6',
    'Late: restart the app container in Libyan Spider (redeploy only if the restart fails); "switched off" means ALBAYAN_STUDIO_JOBS is set to off in Jelastic. Follow it in',
    'متأخر: أعد تشغيل حاوية التطبيق في Libyan Spider (أعد النشر فقط إن فشلت إعادة التشغيل)؛ «متوقفة» تعني أن ALBAYAN_STUDIO_JOBS مضبوط على off في Jelastic. تابعه في');
  let lanesBody;
  if (!report) lanesBody = none();
  else if (!lanesReport) lanesBody = `<p>${studioHealthText('No lane state in the report.', 'لا حالة مسارات في التقرير.')}</p>`;
  else {
    const app = lanesReport.appWide && typeof lanesReport.appWide === 'object' ? lanesReport.appWide : {};
    const lanes = lanesReport.lanes && typeof lanesReport.lanes === 'object' ? lanesReport.lanes : {};
    const anyPaused = app.paused === true || STUDIO_HEALTH_LANES.some(([key]) => lanes[key] && lanes[key].paused === true);
    lanesBody = studioHealthLine(studioHealthText('All lanes', 'كل المسارات'), `<span data-testid="studio-health-lanes" data-paused="${anyPaused ? '1' : '0'}" class="${anyPaused ? 'text-amber-700 dark:text-amber-300' : 'text-emerald-700 dark:text-emerald-300'}">${app.paused === true ? studioHealthText(`paused ${studioHealthMinutes(app.retryAfterSeconds)} min${app.reason ? ` (${studioHealthEsc(app.reason)})` : ''}`, `متوقفة ${studioHealthMinutes(app.retryAfterSeconds)} دقيقة${app.reason ? ` (${studioHealthEsc(app.reason)})` : ''}`) : studioHealthText('running', 'تعمل')}</span>`)
      + STUDIO_HEALTH_LANES.map(([key, en, ar]) => studioHealthLine(studioHealthText(en, ar), studioHealthLaneValue(lanes[key]))).join('');
  }
  const lanesFix = studioHealthFix('lanes', 'intake', '3.4',
    'Paused: wait, the pause ends by itself; do not keep pressing the Meta buttons. Page replies paused for more than 6 hours: the pilot stop rule, pause new requests in',
    'متوقفة: انتظر، فالتوقف ينتهي وحده؛ ولا تكرر الضغط على أزرار ميتا. إن توقفت ردود الصفحات أكثر من 6 ساعات: قاعدة توقف التجربة، أوقف الطلبات الجديدة في');
  return studioHealthCard('heart-pulse', studioHealthText('Studio jobs heartbeat', 'نبض مهام الاستوديو'), readNote + jobsBody + jobsFix)
    + studioHealthCard('route', studioHealthText('Meta lanes', 'مسارات ميتا'), readNote + lanesBody + lanesFix);
}

function renderStudioHealthFacts() {
  const report = _studioHealth.facts;
  if (!report) {
    return `<p class="text-sm text-slate-500">${studioHealthEsc(_studioHealth.factsError || studioHealthText('Loading…', 'جارٍ التحميل…'))}</p>`;
  }
  const f = report.facts || {};
  const b = f.b || {};
  const c = f.c || {};
  const g = f.g || {};
  const i = f.i || {};
  const s = f.s || {};
  const days = Number(report.windowDays || 30);
  const budget = f.f || {};
  const cards = [
    studioHealthCard('message-square-x', studioHealthText(`Facebook private replies (${days} days)`, `الردود الخاصة على فيسبوك (${days} يوماً)`),
      studioHealthLine(studioHealthText('Sent', 'أُرسلت'), studioHealthEsc(b.privateRepliesSent || 0))
      + studioHealthLine(studioHealthText('Failed', 'فشلت'), studioHealthEsc(b.failures || 0))
      + studioHealthCounts(b.byClass, studioHealthCodeLabel) + studioHealthCounts(b.byCode, studioHealthProviderCodeLabel)
      + studioHealthFix('private-replies', 'capabilities', '3.10',
        'Failures with a Meta code: open the page\'s reason in Pages & replies and follow its fix row. A channel shown as waiting for Meta or not available sends nothing by decision; its state is in',
        'إخفاقات برمز من ميتا: افتح سبب الصفحة في الصفحات والردود واتبع صف الإصلاح. القناة التي تظهر «بانتظار ميتا» أو «غير متاحة» لا ترسل شيئاً بقرار؛ حالتها في')),
    studioHealthCard('message-circle-reply', studioHealthText(`Facebook public replies without error (${days} days)`, `الردود العامة على فيسبوك دون خطأ (${days} يوماً)`),
      studioHealthLine(studioHealthText('Replies', 'ردود'), studioHealthEsc(g.publicRepliesWithoutError || 0))
      + studioHealthLine(studioHealthText('Different commenters', 'معلّقون مختلفون'), studioHealthEsc(g.distinctCommenters || 0))
      + `<p class="text-[11px] text-slate-500">${studioHealthText('Staff and test accounts cannot be told apart, so every commenter is counted.', 'لا يمكن تمييز حسابات الفريق أو الاختبار، لذلك يُحسب كل المعلّقين.')}</p>`
      + studioHealthFix('public-replies', 'capabilities', '3.10',
        'Fewer than expected: check that the Facebook public reply channel is on, in',
        'أقل من المتوقع: تأكد أن قناة الردود العامة على فيسبوك مفعّلة في')),
    studioHealthCard('calendar-days', studioHealthText('Requests with a daily budget', 'طلبات بميزانية يومية'),
      studioHealthLine(studioHealthText('Now', 'الآن'), studioHealthEsc(c.total || 0))
      + studioHealthCounts(c.byStatus, studioHealthStatusLabel)
      + studioHealthLine(studioHealthText('Archived', 'مؤرشفة'), studioHealthEsc(c.archived || 0))
      + studioHealthFix('daily-requests', 'requests', '1',
        'A daily budget holds its whole total (days × amount) from the send; the daily check reviews the waiting ones by their due time in',
        'الميزانية اليومية تحجز مجموعها كاملاً (الأيام × المبلغ) منذ الإرسال؛ الفحص اليومي يراجع الطلبات المنتظرة حسب موعدها في')),
    studioHealthCard('list-checks', studioHealthText('Ad-account allowlist', 'قائمة الحسابات الإعلانية المسموحة'),
      studioHealthLine(studioHealthText('Configured', 'مُعدّة'), studioHealthYesNo(f.d?.allowlistConfigured === true))
      + studioHealthFix('allowlist', 'diagnostics', '0.3',
        'Not configured: before any studio link, choose the ad accounts in Meta Sync (Connect with Facebook), or list them in the ad-account variable in Jelastic and restart; the Meta connection is checked in',
        'غير مُعدّة: قبل أي ربط في الاستوديو، اختر الحسابات الإعلانية في مزامنة ميتا (الربط مع فيسبوك)، أو اكتبها في متغيّر الحسابات الإعلانية في Jelastic وأعد التشغيل؛ اتصال ميتا يُفحص في',
        studioHealthSetting('ALBAYAN_META_AD_ACCOUNT_IDS'))),
    studioHealthCard('wallet', studioHealthText('Meta minimum daily budget', 'الحد الأدنى اليومي لميزانية ميتا'),
      `<p class="text-[11px] text-slate-500">${budget.checked ? studioHealthAge(budget.ageSeconds) : studioHealthText('Not read yet: press Refresh from Meta.', 'لم تُقرأ بعد: اضغط تحديث من ميتا.')}${budget.stale && budget.checked ? ` · ${studioHealthText('older than 24 h', 'أقدم من 24 ساعة')}` : ''}</p>`
      + (budget.accounts || []).filter(a => a && typeof a === 'object').map(studioHealthBudgetRow).join('')
      + studioHealthFix('min-budget', 'limits', '',  // no runbook page of its own: the Budget limits form is the fix
        'Keep the per-day floor of the budget limits at or above every account\'s minimum, in',
        'أبقِ حد اليوم الأدنى في حدود الميزانية عند الحد الأدنى لكل حساب أو فوقه، في')),
    studioHealthCard('webhook', studioHealthText('Page webhook subscription', 'اشتراك الصفحات في الويب هوك'),
      `<p class="text-[11px] text-slate-500">${i.checked ? studioHealthAge(i.ageSeconds) : studioHealthText('Not read yet: press Refresh from Meta.', 'لم تُقرأ بعد: اضغط تحديث من ميتا.')}</p>`
      + studioHealthLine(studioHealthText('Linked pages', 'الصفحات المربوطة'), studioHealthEsc(i.linkedPages || 0))
      + (i.checked ? studioHealthLine(studioHealthText('Subscribed', 'مشتركة'), studioHealthEsc(i.subscribed || 0))
        + studioHealthLine(studioHealthText('Not subscribed', 'غير مشتركة'), studioHealthEsc(i.notSubscribed || 0))
        + studioHealthLine(studioHealthText('Could not check', 'تعذّر الفحص'), studioHealthEsc((i.error || 0) + (i.notChecked || 0)))
        + (Number(i.kept) > 0 ? studioHealthLine(studioHealthText('Earlier value kept (the last try failed)', 'قيمة سابقة محفوظة (فشلت آخر محاولة)'), studioHealthEsc(i.kept)) : '') : '')
      + studioHealthCounts(i.errorCodes, studioHealthCodeLabel)
      + (i.checked && !i.appIdConfigured ? `<p class="text-[11px] text-slate-500">${studioHealthText('The Meta app is not set on the server: any app with the feed field counted.', 'تطبيق ميتا غير مُعدّ على الخادم: احتُسب أي تطبيق يشترك في feed.')}</p>` : '')
      + studioHealthFix('pages', 'pages', '3.10',
        'A page not subscribed: press Test subscription on it (that subscribes it) in',
        'صفحة غير مشتركة: اضغط اختبار الاشتراك عليها (فهو يشترك بها) في',
        i.checked && !i.appIdConfigured ? studioHealthSetting('ALBAYAN_META_APP_ID') : '')),
    studioHealthCard('landmark', studioHealthText('Ad account funds (last reading)', 'أموال الحسابات الإعلانية (آخر قراءة)'),
      ((f.n1?.accounts || []).map(a => studioHealthLine(studioHealthEsc(a.account), a.readError
        ? studioHealthText('not readable', 'غير مقروء')
        : `${studioHealthEsc(a.currency)} · ${studioHealthText('prepaid', 'مسبق الدفع')}: ${studioHealthYesNo(a.isPrepay)} · ${studioHealthText('funds shown', 'الأموال ظاهرة')}: ${studioHealthYesNo(a.fundsHidden ? false : a.fundsTextPresent)}`)).join('')
      || `<p>${studioHealthText('No reading stored yet.', 'لا توجد قراءة محفوظة بعد.')}</p>`)
      + studioHealthFix('funds', 'alerts', '3.9',
        'Low, hidden or not readable: top up or fix the payment method in Meta Business Manager → Billing, give the system user Full control on the account, press Refresh from Meta, then acknowledge the alert in',
        'منخفضة أو مخفية أو غير مقروءة: اشحن الحساب أو أصلح وسيلة الدفع في Meta Business Manager ← Billing، وامنح المستخدم النظامي «تحكماً كاملاً» على الحساب، واضغط تحديث من ميتا، ثم أكّد الاطلاع على التنبيه في')),
    studioHealthCard('trending-up', studioHealthText('Meta spend after confirmation (Manager ads)', 'إنفاق ميتا بعد التأكيد (إعلانات المدير)'),
      studioHealthLine(studioHealthText('Confirmed ads', 'إعلانات مؤكدة'), studioHealthEsc(s.confirmed || 0))
      + studioHealthLine(studioHealthText('Compared later', 'قورنت لاحقاً'), studioHealthEsc(s.compared || 0))
      + studioHealthLine(studioHealthText('Higher / lower / same', 'أعلى / أقل / نفسه'), `${studioHealthEsc(s.higher || 0)} / ${studioHealthEsc(s.lower || 0)} / ${studioHealthEsc(s.unchanged || 0)}`)
      + `<p class="text-[11px] text-slate-500">${studioHealthText('Change (cents)', 'التغيّر (سنت)')}: ${studioHealthPercentiles(s.driftMinor, '')}</p>`
      + `<p class="text-[11px] text-slate-500">${studioHealthText('Hours from planned end to confirmation', 'الساعات من النهاية المخططة حتى التأكيد')}: ${studioHealthPercentiles(s.hoursEndToConfirmation, studioHealthText('h', 'س'))}</p>`
      + studioHealthFix('spend-drift', 'settlement', '3.3',
        'Often higher after confirmation: lengthen the wait after delivery ends or the drift watch, in',
        'أعلى غالباً بعد التأكيد: أطِل مدة الانتظار بعد انتهاء العرض أو مراقبة تغيّر الصرف، في'))
  ];
  return `<div class="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">${renderStudioHealthToken()}${renderStudioHealthJobsAndLanes()}${cards.join('')}</div>`;
}

function renderStudioHealthPage(page) {
  const id = String(page?.id || '');
  if (!id) return '';
  const safeId = studioHealthEsc(id);
  const ig = String(page.platform || '') === 'ig';
  const subKey = `sub:${id}`;
  const igKey = `ig:${id}`;
  const checkKey = `chk:${id}`;
  const form = _studioHealth.igForm[id] || { target: '', text: '' };
  const button = (key, onclick, icon, label) => `<button type="button" onclick="${onclick}" ${_studioHealth.busy[key] ? 'disabled' : ''} class="touch-target min-h-11 rounded-xl border border-blue-200 dark:border-blue-800 px-3 text-xs font-bold text-blue-700 dark:text-blue-300 hover:bg-blue-50 dark:hover:bg-blue-900/20 disabled:opacity-60 inline-flex items-center gap-1.5"><i data-lucide="${icon}" class="w-3.5 h-3.5"></i>${_studioHealth.busy[key] ? studioHealthText('Checking…', 'جارٍ الفحص…') : label}</button>`;
  return `<div class="rounded-2xl border border-slate-200 dark:border-slate-700 bg-white/70 dark:bg-slate-800/70 p-3">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <span class="min-w-0"><span class="block truncate text-sm font-bold text-slate-800 dark:text-white">${studioHealthEsc(page.name || studioHealthText('Linked page', 'صفحة مربوطة'))}</span><span class="block text-[11px] text-slate-500">${ig ? 'Instagram' : 'Facebook'}</span></span>
        <div class="flex flex-wrap items-center gap-2">
          ${button(subKey, `studioHealthSubscribeTest('${safeId}')`, 'webhook', studioHealthText('Test subscription', 'اختبار الاشتراك'))}
          ${ig ? button(igKey, `studioHealthIgReadTest('${safeId}')`, 'scan-search', studioHealthText('Read test', 'اختبار القراءة')) : ''}
          ${ig ? button(checkKey, `studioHealthCheckComments('${safeId}')`, 'message-circle-reply', studioHealthText('Check recent comments now', 'افحص التعليقات الأخيرة الآن')) : ''}
        </div>
      </div>
      ${ig ? `<div class="mt-3 grid gap-2 sm:grid-cols-2">
        <input id="studio-health-ig-target-${safeId}" type="text" maxlength="40" value="${studioHealthEsc(form.target)}" oninput="studioHealthSetIgField('${safeId}', 'target', this.value)" class="glass-input min-h-11 w-full rounded-xl px-3 text-sm" placeholder="${studioHealthText('Optional: comment id, or a code written in it', 'اختياري: رقم التعليق أو رمز مكتوب فيه')}" />
        <input id="studio-health-ig-text-${safeId}" type="text" maxlength="300" value="${studioHealthEsc(form.text)}" oninput="studioHealthSetIgField('${safeId}', 'text', this.value)" class="glass-input min-h-11 w-full rounded-xl px-3 text-sm" placeholder="${studioHealthText('Optional: one public reply to send', 'اختياري: رد عام واحد للإرسال')}" />
      </div>
      <p class="mt-1 text-[11px] text-slate-500">${studioHealthText('One read test per account per day. Fill both fields before pressing to also send one reply; the same comment is never answered twice.', 'اختبار قراءة واحد لكل حساب يومياً. املأ الحقلين قبل الضغط لإرسال رد واحد أيضاً؛ لا يُرد على التعليق نفسه مرتين.')}</p>
      <p class="mt-1 text-[11px] text-slate-500">${studioHealthText('Check recent comments now: the owner\'s rules answer the new comments as the webhook would. Once a minute per account; old comments are never answered.', 'افحص التعليقات الأخيرة الآن: تردّ قواعد المالك على التعليقات الجديدة كما يفعل الويب هوك. مرة كل دقيقة لكل حساب؛ لا يُرد على التعليقات القديمة أبداً.')}</p>` : ''}
      ${studioHealthNote(_studioHealth.results[subKey])}
      ${studioHealthNote(_studioHealth.results[igKey])}
      ${studioHealthNote(_studioHealth.results[checkKey])}
    </div>`;
}

// The alert test's last answer as of now: a 429's wait is worded again from the time left and goes once it is over.
function studioHealthAlertNote() {
  const note = _studioHealth.results[STUDIO_HEALTH_ALERT_KEY];
  if (!note || !note.until) return note || null;
  const left = (note.until - Date.now()) / 1000;
  return left > 0 ? { tone: note.tone, text: studioHealthAlertErrorText({ status: 429, retryAfter: left }) } : null;
}

// The staff alert channel (P3-25): one test press, its answer in words.
function renderStudioHealthAlertChannel() {
  const busy = !!_studioHealth.busy[STUDIO_HEALTH_ALERT_KEY];
  return `<div class="mt-4 rounded-2xl border border-slate-200 dark:border-slate-700 bg-white/70 dark:bg-slate-800/70 p-4" data-testid="studio-health-alert-channel">
      <div class="flex flex-wrap items-center justify-between gap-3">
        <div class="min-w-0"><h4 class="text-sm font-black text-slate-900 dark:text-white"><i data-lucide="bell-ring" class="w-4 h-4 inline-block align-[-2px] text-blue-600" aria-hidden="true"></i> ${studioHealthText('Staff alert channel', 'قناة تنبيهات الفريق')}</h4><p class="text-[11px] text-slate-500">${studioHealthText('Sends one test message to the staff channel. One press per 10 minutes for the whole team; the press is audited.', 'يرسل رسالة تجريبية واحدة إلى قناة الفريق. ضغطة واحدة كل 10 دقائق للفريق كله؛ الضغطة مدقّقة.')}</p></div>
        <button type="button" data-testid="studio-health-alert-test" onclick="studioHealthTestAlertChannel()" ${busy ? 'disabled aria-busy="true"' : ''} class="touch-target min-h-11 rounded-xl border border-blue-200 dark:border-blue-800 px-3 text-xs font-bold text-blue-700 dark:text-blue-300 hover:bg-blue-50 dark:hover:bg-blue-900/20 disabled:opacity-60 inline-flex items-center gap-1.5"><i data-lucide="send" class="w-3.5 h-3.5" aria-hidden="true"></i>${busy ? studioHealthText('Sending…', 'جارٍ الإرسال…') : studioHealthText('Test alert channel', 'اختبار قناة التنبيهات')}</button>
      </div>
      ${studioHealthSteps('alert-channel', studioHealthSetting('ALBAYAN_ALERT_WEBHOOK_URL'))}
      ${studioHealthNote(studioHealthAlertNote(), 'studio-health-alert-result')}
    </div>`;
}

function renderStudioHealthSection() {
  if (!isCurrentUserAdmin()) return '';
  studioHealthEnsureLoaded();
  const report = _studioHealth.facts;
  const pages = (_studioHealth.pages || []).filter(p => p && p.id);
  return `<section class="mt-6" dir="${adsStudioIsAr() ? 'rtl' : 'ltr'}" data-testid="studio-health">
    <div class="glass-panel rounded-3xl p-5 sm:p-7">
      <div class="flex flex-wrap items-start justify-between gap-3 mb-4">
        <div><h2 class="text-2xl font-black text-slate-900 dark:text-white">${studioHealthText('Studio health', 'صحة الاستوديو')}</h2><p class="text-sm text-slate-500">${studioHealthText('Admin checks for Meta and the studio. Counts only, no customer data. Under "Show technical steps", every item says what to do and where (the runbook page is named).', 'فحوص المدير لميتا والاستوديو. أرقام فقط، دون بيانات العملاء. تحت «عرض الخطوات التقنية» يقول كل بند ماذا تفعل وأين (مع رقم صفحة دليل التشغيل).')}</p></div>
        <div class="flex flex-wrap items-center gap-2">
          <button type="button" data-testid="studio-health-steps-all" aria-pressed="${_studioHealthSteps.all ? 'true' : 'false'}" onclick="studioHealthAllSteps()" class="touch-target min-h-11 rounded-xl border border-slate-200 dark:border-slate-700 px-3 text-xs font-bold text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800">${studioHealthStepsLabel()}</button>
          <button type="button" onclick="studioHealthRefreshFacts()" ${_studioHealth.refreshing ? 'disabled' : ''} class="touch-target min-h-11 rounded-xl bg-blue-600 px-4 text-sm font-black text-white hover:bg-blue-700 disabled:opacity-60 inline-flex items-center gap-2"><i data-lucide="refresh-cw" class="w-4 h-4"></i>${_studioHealth.refreshing ? studioHealthText('Reading from Meta…', 'جارٍ القراءة من ميتا…') : studioHealthText('Refresh from Meta', 'تحديث من ميتا')}</button>
        </div>
      </div>
      ${report ? `<p class="mb-3 text-[11px] text-slate-500">${studioHealthText('Meta readings are kept 24 h; refresh at most twice in 10 minutes.', 'تُحفظ قراءات ميتا 24 ساعة؛ التحديث مرتان كحد أقصى كل 10 دقائق.')}</p>` : ''}
      ${studioHealthNote(studioHealthRefreshNoteNow())}
      ${renderStudioHealthAlertChannel()}
      <div class="mt-3">${renderStudioHealthFacts()}</div>
      <h3 id="studio-health-pages" class="mt-6 mb-3 text-lg font-black text-slate-900 dark:text-white">${studioHealthText('Linked pages: Meta tests', 'الصفحات المربوطة: اختبارات ميتا')}</h3>
      ${studioHealthSteps('page-tests', `<p class="mb-3 text-[11px] leading-relaxed text-slate-600 dark:text-slate-300" data-testid="studio-health-fix-page-tests"><strong>${studioHealthText('What to do (runbook 3.10)', 'ماذا تفعل (دليل التشغيل 3.10)')}:</strong> ${studioHealthText('Test subscription subscribes a page whose comments do not arrive; Read test and Check recent comments now prove an Instagram account. A page whose access stopped needs its owner to share it with Albayan again: the fix they see in Pages & replies is the one to send them.', 'اختبار الاشتراك يشترك بالصفحة التي لا تصل تعليقاتها؛ واختبار القراءة و«افحص التعليقات الأخيرة الآن» يثبتان حساب إنستغرام. الصفحة التي توقف وصولها تحتاج أن يشاركها مالكها مع البيان مرة أخرى: الإصلاح الذي يراه في الصفحات والردود هو ما ترسله له.')}</p>`)}
      <div class="space-y-3">${pages.length ? pages.map(renderStudioHealthPage).join('')
        : _studioHealth.pagesError ? `<p class="text-sm text-amber-700 dark:text-amber-300" data-testid="studio-health-pages-failed">${studioHealthText('The linked pages could not be read', 'تعذّرت قراءة الصفحات المربوطة')}: ${studioHealthEsc(_studioHealth.pagesError)} · ${studioHealthText('read again within a minute; Refresh from Meta asks now', 'تُعاد القراءة خلال دقيقة؛ وتحديث من ميتا يطلبها الآن')}</p>`
        : `<p class="text-sm text-slate-500">${studioHealthText('No linked pages yet.', 'لا توجد صفحات مربوطة بعد.')}</p>`}</div>
    </div>
  </section>`;
}
