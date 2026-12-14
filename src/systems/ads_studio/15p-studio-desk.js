// ==========================================
// ALBAYAN STUDIO v2 — TEAM DESK (plan tasks P3-06b/c/d, P3-09, P3-13, P3-17, M12; studio-staff.js lazy bundle)
// ==========================================
// The sections of the v2 Team desk frame (15h, tab=review&section=…), drawn through the loader in
// studio.js (15o0 renderStudioStaffSection) once this bundle is here. Nothing runs at load time.
// - requests: the review queue (Submitted requests, never the reviewer's own), 20 a page; a request
//   opens (&id=) with the customer's texts, photos, budget (total, or daily × days), page and post,
//   the exact goal and the declared special ad category (flagged; the launch checklist repeats both);
//   the decision box has the 7 reason codes (15c ADS_STUDIO_REVIEW_REASONS) and the note; approval
//   confirms in an in-page sheet, then shows the studio name with Copy;
// - launch: Approved requests not linked yet (checklist, the studio name with Copy, the classic
//   "Link Meta campaign" sheet of 15c: account picker or typed id, NEEDS_MANUAL_RENAME with Copy,
//   kept and removed Manager copies, warnings) and the linked ones (Meta stage, "Check Meta now",
//   the classic Unlink sheet with its reason);
// - settle: ended requests (the server's stage 10 from GET /api/studio/campaigns/{id}/results, or
//   never linked past the end date) with the countdown to the final Meta read; "Check Meta now";
//   the Finish & settle sheet (pre-filled paid − Meta spend, capped; a never-delivered ad returns
//   everything); the admin override sheet (amount + reason, POST …/settle-override). A refusal is
//   shown in the reader's language (SETTLE_NOT_READY carries readyAt: the countdown);
// - tickets: the staff tickets section of 15n; health: the admin checks of 15i (and the pulse card);
// - more: the admin tools of 15q, the desk sound switch and the basics (language, theme, sign out).
// The staff pulse (GET /api/studio/staff/pulse, every 20 s while visible through the 15g hook)
// drives the badges on the desk nav, the count in the document title and, for a new stop request,
// a short generated sound (switch in More, this browser only) and a vibration where supported.
// Every action is single-flight with one operationId per (action, version) (15c
// adsStudioActionAttempt); every server string is escaped; no native dialogs anywhere.

const STUDIO_DESK_PAGE = 20;
const STUDIO_DESK_RESULTS_TTL_MS = 2 * 60 * 1000;
const STUDIO_DESK_RESULTS_RETRY_MS = 60 * 1000;
const STUDIO_DESK_RESULTS_MAX_READS = 4;
const STUDIO_DESK_PULSE_MS = 20000;
const STUDIO_DESK_COUNTDOWN_MS = 60 * 1000;
const STUDIO_DESK_SOUND_KEY = 'albayan.studio.desk.sound.';
const STUDIO_DESK_OVERRIDE_REASON = [10, 300];
const STUDIO_DESK_SECTIONS = Object.freeze(['requests', 'launch', 'settle', 'tickets', 'health', 'more']);
// A refusal of the settle routes (/api/ad-studio …/stop and …/settle-override: a plain English prefix)
// is read through the ONE Arabic map (15c, via 15g studioErrorInfo). SETTLE_NOT_READY comes as {code,
// message, messageAr, readyAt} and is shown from that shape with its countdown.

const _studioDesk = {
  forUser: '', generation: 0,
  shown: Object.create(null),   // section -> rows shown (P3-13 paging)
  results: new Map(),           // request id -> {state, view, staff, results, at, promise}
  decisions: new Map(),         // request id -> {reason, note, error, outcome}
  settle: new Map(),            // request id -> {refund, reason, error, readyAt}
  sheet: { kind: '', id: '', el: null, opener: null, version: 0 },
  runs: new Map(),              // `${kind}:${id}` -> the action in flight (single flight)
  pulse: { value: null, at: 0, watching: false, baseTitle: '', shownCount: -1 },
  audio: null, redrawTimer: null, countdownTimer: null, paintTimer: null
};

// ------------------------------------------------------------------ small helpers

function studioDeskUserId() {
  return typeof studioMeUserId === 'function' ? studioMeUserId() : String((state.currentUser && state.currentUser.id) || '');
}

function studioDeskScope() {
  const uid = studioDeskUserId();
  if (_studioDesk.forUser !== uid) {
    _studioDesk.generation++;
    _studioDesk.forUser = uid;
    _studioDesk.shown = Object.create(null);
    _studioDesk.results = new Map();
    _studioDesk.decisions = new Map();
    _studioDesk.settle = new Map();
    _studioDesk.runs = new Map();
    _studioDesk.pulse.value = null;
    _studioDesk.pulse.shownCount = -1;
    _studioDesk.pulse.watching = false;  // the 15g watch stops itself on a user change: start it again
  }
  return uid;
}

function studioDeskIsAdmin() {
  return typeof isCurrentUserAdmin === 'function' && isCurrentUserAdmin();
}

// The signed-in team member's own request (the server's stop and settle-override routes treat it by the
// customer rule: no chosen refund, no override, even for an admin).
function studioDeskOwnRequest(request) {
  const uid = studioDeskUserId();
  return !!uid && !!request && String(request.createdBy || '') === uid;
}

function studioDeskCan() {
  return typeof adsStudioCanReview === 'function' && adsStudioCanReview();
}

function studioDeskServer() {
  return typeof isServerModeEnabled === 'function' && isServerModeEnabled();
}

function studioDeskIcon(name, className = 'studio-v2-icon') {
  return studioV2Icon(name, className);
}

function studioDeskRedraw() {
  if (_studioDesk.redrawTimer) return;
  _studioDesk.redrawTimer = setTimeout(() => {
    _studioDesk.redrawTimer = null;
    if (studioDeskOnScreen()) studioV2Rerender();
  }, 30);
}

// The desk is on screen: the studio view with the staff frame (the classic review tab has its own draw).
function studioDeskOnScreen() {
  return typeof state !== 'undefined' && state.currentView === 'ads-studio' && typeof studioV2Frame === 'function' && studioV2Frame() === 'staff';
}

function studioDeskGo(section, id = '') {
  return studioV2Go({ tab: 'review', section: String(section || 'requests'), id: String(id || '') });
}

function studioDeskShown(section) {
  return Math.max(STUDIO_DESK_PAGE, Number(_studioDesk.shown[section]) || 0);
}

// 'linked': the Launch section's "In Meta" list pages on its own (not a nav section).
function studioDeskMore(section) {
  const key = String(section || '');
  if (!STUDIO_DESK_SECTIONS.includes(key) && key !== 'linked') return;
  _studioDesk.shown[key] = studioDeskShown(key) + STUDIO_DESK_PAGE;
  studioV2Rerender();
}

function studioDeskName(request) {
  return typeof studioDataName === 'function' ? studioDataName(request) : String((request && request.name) || '').slice(0, 160);
}

function studioDeskCustomer(request) {
  return typeof adsStudioCreatorName === 'function' ? String(adsStudioCreatorName(request) || '') : '';
}

function studioDeskMinor(value) {
  const number = Number(value);
  return Number.isSafeInteger(number) && number >= 0 ? number : 0;
}

function studioDeskPaid(request) {
  const paid = studioDeskMinor(request && request.paidMinorUSD);
  return paid || (typeof adsStudioHeldMinorFor === 'function' ? adsStudioHeldMinorFor(request) : 0);
}

// Linked by the desk: a Meta campaign id AND its ad account (the server's studio_results.linked_meta_ids),
// the only link the results sync reads and "Check Meta now" accepts. A Meta id typed by hand at the old
// "Mark launched" prompt has no ad account, even when it is a number: nothing ever reads it, so it is
// marked by hand (studioDeskHandMarked), never "checking Meta".
function studioDeskLinked(request) {
  const account = String((request && request.metaAdAccountId) || '').trim().replace(/^act_/, '').trim();
  return /^\d{1,40}$/.test(String((request && request.metaCampaignId) || '').trim()) && /^\d{1,40}$/.test(account);
}

// The Meta campaign a request carried once and lost since (an unlink; the server keeps
// lastLinkedMetaCampaignId / everLinked, ad_campaign_actions._link_history): '' when never linked.
function studioDeskLastLinkedId(request) {
  const last = String((request && request.lastLinkedMetaCampaignId) || '').trim();
  return /^\d{1,40}$/.test(last) ? last : '';
}

// Linked now, or linked before: the server settles such a request on that campaign's results row
// (never as a "never linked" full return), so the settle section reads its results and shows the cap.
function studioDeskWasLinked(request) {
  return studioDeskLinked(request) || !!studioDeskLastLinkedId(request) || !!(request && request.everLinked === true);
}

// A legacy request staff marked launched by hand (a publish marker, or a Meta id typed without an ad
// account, a number or not): it may have run on Meta, so it is never a "never linked" full return (the
// server's ad_campaign_actions.ever_launched and the `marked` rule of studio_results).
function studioDeskHandMarked(request) {
  return !!(String((request && request.publishStatus) || '').trim() || String((request && request.metaCampaignId) || '').trim());
}

function studioDeskLibyaToday() {
  try { return new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Tripoli', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date()); } catch (_) { return new Date().toISOString().slice(0, 10); }
}

function studioDeskWhen(iso) {
  if (typeof studioHelpWhen === 'function') return studioHelpWhen(iso);
  const at = Date.parse(String(iso || ''));
  return Number.isFinite(at) ? fmtDay(at, true) : '';
}

function studioDeskArCount(count, one, two, few, many) {
  if (typeof studioHelpArCount === 'function') return studioHelpArCount(count, one, two, few, many);
  return count === 1 ? one : count === 2 ? two : `${count} ${count >= 3 && count <= 10 ? few : many}`;
}

// "in 47 h 12 min" / "due now" for a time the server gave; '' when it is not a time.
function studioDeskCountdown(iso) {
  const at = Date.parse(String(iso || ''));
  if (!Number.isFinite(at)) return '';
  const left = Math.ceil((at - Date.now()) / 60000);
  if (left <= 0) return adsStudioText('due now — waiting for Meta\'s final read', 'حان الموعد — بانتظار قراءة ميتا النهائية');
  const hours = Math.floor(left / 60);
  const minutes = left % 60;
  if (!hours) return adsStudioText(`in ${minutes} min`, `بعد ${minutes} دقيقة`);
  return adsStudioText(`in ${hours} h ${minutes} min`, `بعد ${hours} س ${minutes} د`);
}

function studioDeskErrorInfo(error) {
  const detail = error && error.payload ? error.payload.detail : null;
  if (detail && typeof detail === 'object' && !Array.isArray(detail) && String(detail.code || '') === 'SETTLE_NOT_READY') {
    const clean = value => String(value || '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 300);
    const readyAt = /^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/.test(String(detail.readyAt || '')) ? String(detail.readyAt) : '';
    const countdown = readyAt ? studioDeskCountdown(readyAt) : '';
    const base = adsStudioText(clean(detail.message) || 'The final amount is not ready yet.', clean(detail.messageAr) || 'المبلغ النهائي غير جاهز بعد.');
    return { code: 'SETTLE_NOT_READY', readyAt, text: countdown ? `${base} (${countdown})` : base };
  }
  const info = studioErrorInfo(error, 'action');
  return { code: info.code || '', readyAt: '', text: info.text };
}

function studioDeskNotify(ok, title, text) {
  try { showNotification(title, text, ok ? 'success' : 'error'); } catch (_) {}
}

// ------------------------------------------------------------------ the lists

function studioDeskQueue() {
  return typeof adsStudioReviewQueue === 'function' ? adsStudioReviewQueue() : [];
}

function studioDeskApproved() {
  return getVisibleAdsStudioCampaigns().filter(item => String(item.status || '') === 'Approved');
}

function studioDeskLaunchQueue() {
  return studioDeskApproved().filter(item => !String(item.metaCampaignId || '').trim());
}

// The owner asked to stop this ad before it was linked or marked launched (the server's
// _stop_asked_before_launch): Stop returns everything; a link needs stopRequestAcknowledged.
function studioDeskStopAsked(request) {
  return !!String((request && request.stopRequestedAt) || '').trim() && !String(request.publishStatus || '').trim()
    && !String(request.metaCampaignId || '').trim() && request.everLinked !== true;
}

// Approved, never linked nor marked launched, and not past its end: the team may stop it now with the
// whole payment back (the server's settle_plan never_linked branch, the same /stop as a stop request),
// from its launch card, e.g. when the customer asked in a ticket instead of "Ask to stop".
function studioDeskStopBeforeRun(request) {
  return !studioDeskWasLinked(request) && !studioDeskHandMarked(request) && studioDeskStage(request).stage !== 10;
}

function studioDeskLinkedList() {
  return studioDeskApproved().filter(item => studioDeskLinked(item) && studioDeskStage(item).stage !== 10);
}

function studioDeskEndedList() {
  return studioDeskApproved().filter(item => !String(item.settleBasis || '').trim() && studioDeskStage(item).stage === 10);
}

// One request's display stage for the desk: the server's (the results read, staff view), else a plain
// guess: linked by the desk = "checking Meta", not linked past its end = ended (a full return unless it
// was linked or marked launched by hand, a typed Meta id included), else approved.
function studioDeskStage(request) {
  const entry = _studioDesk.results.get(String((request && request.id) || ''));
  if (entry && entry.view && entry.view.stage) return entry.view;
  const linked = studioDeskLinked(request);
  const end = String((request && request.endDate) || '');
  const endPassed = /^\d{4}-\d{2}-\d{2}$/.test(end) && studioDeskLibyaToday() > end;
  const raw = linked
    ? { stage: 4, labels: { en: 'Approved — checking Meta', ar: 'مقبول — نتحقق من ميتا' }, linked: true, checking: true }
    : endPassed
      ? (studioDeskWasLinked(request) || studioDeskHandMarked(request)
        ? { stage: 10, labels: { en: 'Ended — final amount being calculated', ar: 'انتهى — نحسب المبلغ النهائي' } }  // was linked or marked launched: no "never showed" guess
        : { stage: 10, labels: { en: 'Ended — final amount being calculated', ar: 'انتهى — نحسب المبلغ النهائي' }, variantLabels: { en: 'Meta never showed this ad: a full return', ar: 'لم تعرض ميتا هذا الإعلان: يعود المبلغ كاملاً' } })
      : { stage: 4, labels: { en: 'Approved — being set up in Meta', ar: 'مقبول — نجهّزه في ميتا' } };
  const view = studioStageView(raw);
  view.fromServer = false;
  return view;
}

// The staff results read of one linked request (stage, Meta spend, the settle times), kept 2 minutes.
function studioDeskReadResults(id, force = false) {
  const requestId = String(id || '');
  if (!requestId || !studioDeskServer()) return null;
  let entry = _studioDesk.results.get(requestId);
  if (!entry) {
    entry = { state: '', view: null, staff: null, results: null, at: 0, promise: null };
    _studioDesk.results.set(requestId, entry);
  }
  if (entry.promise) return entry.promise;
  const age = Date.now() - entry.at;
  if (!force && ((entry.state === 'done' && age < STUDIO_DESK_RESULTS_TTL_MS) || (entry.state === 'failed' && age < STUDIO_DESK_RESULTS_RETRY_MS))) return null;
  let reading = 0;
  _studioDesk.results.forEach(item => { if (item.promise) reading += 1; });
  if (reading >= STUDIO_DESK_RESULTS_MAX_READS && !force) return null;
  const generation = _studioDesk.generation;
  const signal = studioReadSignal();
  entry.promise = studioApi(`/api/studio/campaigns/${encodeURIComponent(requestId)}/results`, { method: 'GET' }).then(body => {
    if (generation !== _studioDesk.generation) return;
    const view = body && typeof body === 'object' ? studioStageView(body.stage) : null;
    if (!view) { entry.state = 'failed'; return; }
    entry.view = view;
    entry.staff = body.staff && typeof body.staff === 'object' ? body.staff : null;
    entry.results = body.results && typeof body.results === 'object' ? body.results : null;
    entry.state = 'done';
  }, error => {
    if (generation !== _studioDesk.generation || studioReadCancelled(error, signal)) return;
    entry.state = 'failed';
  }).finally(() => {
    if (generation !== _studioDesk.generation) return;
    entry.at = Date.now();
    entry.promise = null;
    studioDeskRedraw();
  });
  if (!entry.view) entry.state = 'loading';
  return entry.promise;
}

function studioDeskWantResults(list) {
  for (const request of list) if (studioDeskWasLinked(request)) studioDeskReadResults(request.id);
}

// "Check Meta now": the classic single-flight call (15c), then this desk's own read of the answer.
function studioDeskCheckMeta(id, button = null) {
  const requestId = String(id || '');
  if (!requestId || typeof checkAdsStudioMetaNow !== 'function') return Promise.resolve(false);
  const uid = studioDeskUserId();
  return Promise.resolve(checkAdsStudioMetaNow(requestId, button)).then(done => {
    if (uid === studioDeskUserId()) studioDeskReadResults(requestId, true);
    return done;
  });
}

// ------------------------------------------------------------------ shared pieces

function renderStudioDeskEmpty(icon, title, text, testId) {
  return `
          <div class="studio-desk-empty" data-testid="${studioEsc(testId)}">
            ${studioDeskIcon(icon, 'studio-desk-empty-icon')}
            <h3 class="studio-desk-h3">${studioEsc(title)}</h3>
            ${text ? `<p class="studio-desk-note">${studioEsc(text)}</p>` : ''}
          </div>`;
}

function renderStudioDeskIntro(title, text, testId, extra = '') {
  return `
          <div class="studio-desk-head" data-testid="${studioEsc(testId)}">
            <div class="studio-desk-heading"><h2 class="studio-desk-h2">${studioEsc(title)}</h2>${text ? `<p class="studio-desk-note">${studioEsc(text)}</p>` : ''}</div>
            ${extra}
          </div>`;
}

function renderStudioDeskMoreButton(section, total) {
  if (total <= studioDeskShown(section)) return '';
  return `<button type="button" class="studio-v2-action studio-desk-more" data-testid="studio-desk-more-${studioEsc(section)}" onclick="studioDeskMore('${studioEsc(section)}')">${studioEsc(adsStudioText(`Show more (${total - studioDeskShown(section)} left)`, `اعرض المزيد (بقي ${total - studioDeskShown(section)})`))}</button>`;
}

function renderStudioDeskMeta(request) {
  const parts = [];
  const customer = studioDeskCustomer(request);
  if (customer) parts.push(`<span>${studioDeskIcon('user', 'studio-desk-meta-icon')}<span dir="auto">${studioEsc(customer)}</span></span>`);
  const budget = typeof adsStudioBudgetLine === 'function' ? adsStudioBudgetLine(request) : studioUsd(studioDeskPaid(request));
  if (budget) parts.push(`<span>${studioDeskIcon('wallet-cards', 'studio-desk-meta-icon')}<span dir="auto">${studioEsc(budget)}</span></span>`);
  const days = Number(request.durationDays);
  if (Number.isSafeInteger(days) && days > 0) parts.push(`<span>${studioDeskIcon('calendar-days', 'studio-desk-meta-icon')}<span>${studioEsc(adsStudioDaysText(days))}</span></span>`);
  if (request.pageName) parts.push(`<span>${studioDeskIcon('flag', 'studio-desk-meta-icon')}<span dir="auto">${studioEsc(String(request.pageName).slice(0, 80))}</span></span>`);
  return `<p class="studio-desk-meta">${parts.join('')}</p>`;
}

// The studio name ("ALB-S-XXXXXXXX · name", assigned at approval) with one-tap Copy (15c's copy).
function renderStudioDeskNameRow(request) {
  const name = typeof adsStudioStudioName === 'function' ? adsStudioStudioName(request) : String((request && request.studioName) || '').trim();
  if (!name) return `<p class="studio-desk-note" data-testid="studio-desk-no-name">${studioEsc(adsStudioText('This request has no studio name yet.', 'لا يوجد اسم استوديو لهذا الطلب بعد.'))}</p>`;
  return `
            <div class="studio-desk-name" data-testid="studio-desk-name-${studioEsc(request.id)}">
              <div class="studio-desk-name-text"><span class="studio-desk-label">${studioEsc(adsStudioText('Campaign name in Meta', 'اسم الحملة في ميتا'))}</span><code class="studio-desk-code" dir="ltr" data-testid="studio-desk-studio-name">${studioEsc(name)}</code></div>
              <button type="button" class="studio-v2-action studio-desk-small" data-testid="studio-desk-copy-${studioEsc(request.id)}" onclick="adsStudioCopyStudioName('${studioEsc(request.id)}', this)">${studioDeskIcon('copy')}<span aria-live="polite">${studioEsc(adsStudioText('Copy', 'نسخ'))}</span></button>
            </div>`;
}

function renderStudioDeskStageLine(request) {
  const stage = studioDeskStage(request);
  const ago = stage.checkedAgo ? `<span class="studio-checked${stage.stale ? ' is-stale' : ''}">${studioEsc(stage.checkedAgo)}</span>` : '';
  const flags = stage.flags.map(flag => `<span class="studio-flag">${studioEsc(flag.text)}</span>`).join('');
  return `<p class="studio-desk-stage">${renderStudioStageChip(stage)}${ago}${flags ? `<span class="studio-flags">${flags}</span>` : ''}</p>`;
}

// ------------------------------------------------------------------ requests (the review queue)

function studioDeskDecision(id) {
  const key = String(id || '');
  let draft = _studioDesk.decisions.get(key);
  if (!draft) {
    const request = findVisibleAdsStudioCampaign(key);
    const legacy = typeof adsStudioIsLegacyDailyRequest === 'function' && adsStudioIsLegacyDailyRequest(request);
    // prefill: the D33 send-back text this desk wrote into the note box (in the language of that moment).
    const prefill = legacy && typeof adsStudioLegacyDailyNote === 'function' ? String(adsStudioLegacyDailyNote() || '') : '';
    draft = { reason: legacy ? 'budget_dates' : '', note: prefill, prefill, error: '', outcome: null,
      cycle: String((request && request.submittedAt) || '') };  // the send this draft is for
    _studioDesk.decisions.set(key, draft);
  }
  return draft;
}

function studioDeskPickReason(id, code) {
  const draft = studioDeskDecision(id);
  draft.reason = ADS_STUDIO_REVIEW_REASONS.some(([known]) => known === String(code || '')) ? String(code) : '';
  draft.error = '';
  studioV2Rerender();
}

function studioDeskNoteInput(id, input) {
  const draft = studioDeskDecision(id);
  draft.note = String((input && input.value) || '').slice(0, 1000);
}

function renderStudioDeskRequestCard(request, open = '') {
  const id = studioEsc(request.id);
  const legacy = typeof adsStudioIsLegacyDailyRequest === 'function' && adsStudioIsLegacyDailyRequest(request);
  const since = request.submittedAt ? studioDeskWhen(request.submittedAt) : '';
  return `
              <li>
                <button type="button" class="studio-desk-card" data-testid="studio-desk-request-${id}"${open === String(request.id) ? ' aria-current="true"' : ''} onclick="studioDeskGo('requests', '${id}')">
                  <span class="studio-desk-card-name" dir="auto">${studioEsc(studioDeskName(request))}</span>
                  ${renderStudioDeskMeta(request)}
                  ${since ? `<span class="studio-desk-note">${studioEsc(adsStudioText(`Sent ${since}`, `أُرسل ${since}`))}</span>` : ''}
                  ${legacy ? `<span class="studio-flag">${studioEsc(adsStudioText('Old daily request: send it back (budget or dates)', 'طلب يومي قديم: أعده للعميل (الميزانية أو التواريخ)'))}</span>` : ''}
                </button>
              </li>`;
}

function renderStudioDeskRequests(route) {
  const open = route && route.id ? String(route.id) : '';
  const queue = studioDeskQueue();
  const shown = queue.slice(0, studioDeskShown('requests'));
  const intro = renderStudioDeskIntro(
    adsStudioText(`Waiting for review (${queue.length})`, `بانتظار المراجعة (${queue.length})`),
    adsStudioText("Approval charges the customer's held budget; the Meta setup is the next section.", 'الموافقة تخصم الميزانية المحجوزة من محفظة العميل؛ تجهيز ميتا في القسم التالي.'),
    'studio-desk-requests-head');
  const list = !queue.length ? intro + renderStudioDeskEmpty('badge-check', adsStudioText('The review queue is clear', 'لا طلبات تنتظر المراجعة'), adsStudioText('New requests appear here as soon as customers send them.', 'تظهر الطلبات الجديدة هنا فور إرسالها.'), 'studio-desk-requests-empty')
    : `${intro}
          <ul class="studio-desk-list" data-testid="studio-desk-requests">${shown.map(request => renderStudioDeskRequestCard(request, open)).join('')}</ul>
          ${renderStudioDeskMoreButton('requests', queue.length)}`;
  // A request is open: on a wide screen the queue stays beside it (round 3, DESIGN.md template T15). The
  // style sheet hides the queue below 1280 px, where the request is a screen of its own, as before.
  return open ? `<div class="studio-desk-split"><div class="studio-desk-queue" data-testid="studio-desk-queue-beside">${list}</div>${renderStudioDeskRequestDetail(open)}</div>` : list;
}

// The exact goal the customer chose (goalDetail: video views, page likes…) in the builder's words (15l
// studioBuilderGoal, in studio.js), followed by the objective it runs under when that is another word:
// "Video views (Engagement)". A request without one (the classic screens) shows its objective alone,
// as before (goal: ''); a goal the builder does not know is shown by its key.
function studioDeskGoal(request) {
  const text = value => String(value || '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
  const objective = typeof adsStudioObjectiveLabel === 'function' ? text(adsStudioObjectiveLabel(request.objective)) : text(request.objective);
  const key = text(request.goalDetail).slice(0, 40);
  if (!key) return { goal: '', label: objective };
  const known = typeof studioBuilderGoal === 'function' ? studioBuilderGoal(key) : null;
  const goal = (known && text(adsStudioText(known.en, known.ar))) || key;
  const other = !!text(request.objective) && text(request.objective) !== key && objective !== goal;
  return { goal, label: other ? `${goal} (${objective})` : goal };
}

// The special ad categories the customer declared (housing, jobs, credit, politics), in the builder's
// words (15l STUDIO_BUILDER_SPECIAL, in studio.js): Meta rejects or restricts such an ad when it is not
// declared at setup, so the brief and the launch checklist flag them. '' when there is none ("none" is
// the classic screens' "no category"); a category the builder does not know is shown by its key.
function studioDeskSpecial(request) {
  const known = typeof STUDIO_BUILDER_SPECIAL !== 'undefined' && Array.isArray(STUDIO_BUILDER_SPECIAL) ? STUDIO_BUILDER_SPECIAL : [];
  const keys = (Array.isArray(request.specialAdCategories) ? request.specialAdCategories : [])
    .map(item => String(item || '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 60))
    .filter(key => key && key !== 'none');
  return Array.from(new Set(keys)).slice(0, 4).map(key => {
    const row = known.find(item => Array.isArray(item) && item[0] === key);
    return (row && String(adsStudioText(row[1], row[2]) || '')) || key;
  }).join(adsStudioIsAr() ? '، ' : ', ');
}

function renderStudioDeskBrief(request) {
  const text = value => String(value || '').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, ' ').trim();
  const list = value => (Array.isArray(value) ? value.map(item => text(item)).filter(Boolean).join(', ') : '');
  const link = value => (typeof adsStudioSafeHttpsUrl === 'function' ? adsStudioSafeHttpsUrl(value) : '');
  const post = request.boostType === 'boost_post' ? link(request.sourcePostRef) : '';
  const destination = link(request.destination) || text(request.destination);
  const photos = typeof getEntityPhotoCountHint === 'function' ? Number(getEntityPhotoCountHint('adCampaignRequests', request)) || 0 : 0;
  const total = studioDeskPaid(request);
  const special = studioDeskSpecial(request);
  const rows = [
    [adsStudioText('Goal', 'الهدف'), studioDeskGoal(request).label],
    [adsStudioText('Budget', 'الميزانية'), `${typeof adsStudioBudgetLine === 'function' ? adsStudioBudgetLine(request) : ''}${total ? ` · ${adsStudioText('holds', 'محجوز')} ${studioUsd(total)}` : ''}`],
    [adsStudioText('Dates', 'التواريخ'), request.startDate ? `${adsStudioFormatDate(request.startDate)} ${adsStudioIsAr() ? '←' : '→'} ${adsStudioFormatDate(request.endDate)}` : ''],
    [adsStudioText('Page', 'الصفحة'), text(request.pageName)],
    [adsStudioText('Where', 'المنصات'), list(request.platforms)],
    [adsStudioText('Audience', 'الجمهور'), [list(request.locations), `${Number(request.ageMin) || 18}–${Number(request.ageMax) || 65}`, list(request.genders), list(request.interests)].filter(Boolean).join(' · ')],
    [adsStudioText('Ad text', 'نص الإعلان'), text(request.primaryText)],
    [adsStudioText('Headline', 'العنوان'), text(request.headline)],
    [adsStudioText('Description', 'الوصف'), text(request.description)],
    [adsStudioText('Button', 'الزر'), text(request.callToAction)],
    [adsStudioText('Auto-reply', 'الرد التلقائي'), request.autoReply === true ? adsStudioText('On: set up an automatic reply for people who message from this ad (the reply text is in the notes).', 'مفعّل: جهّز رداً تلقائياً لمن يراسل من هذا الإعلان (نص الرد في الملاحظات).') : ''],
    [adsStudioText('Notes', 'ملاحظات'), text(request.notes)]
  ].filter(([, value]) => value);
  const links = [];
  if (post) links.push(`<a class="studio-v2-action studio-desk-small" data-testid="studio-desk-post-link" href="${studioEsc(post)}" target="_blank" rel="noopener noreferrer">${studioDeskIcon('external-link')}<span>${studioEsc(adsStudioText('Open the boosted post', 'افتح المنشور المروَّج'))}</span></a>`);
  if (link(request.destination)) links.push(`<a class="studio-v2-action studio-desk-small" data-testid="studio-desk-destination-link" href="${studioEsc(link(request.destination))}" target="_blank" rel="noopener noreferrer">${studioDeskIcon('link')}<span>${studioEsc(adsStudioText('Open the destination', 'افتح الوجهة'))}</span></a>`);
  else if (destination) rows.push([adsStudioText('Destination', 'الوجهة'), destination]);
  if (photos) links.push(`<button type="button" class="studio-v2-action studio-desk-small" data-testid="studio-desk-photos" onclick="openAdsStudioCreativeViewer('${studioEsc(request.id)}', 0, this)">${studioDeskIcon('images')}<span>${studioEsc(adsStudioText(`View the photos (${photos})`, `اعرض الصور (${photos})`))}</span></button>`);
  return `
          <section class="studio-desk-box" data-testid="studio-desk-brief" aria-labelledby="studio-desk-brief-title">
            <h3 id="studio-desk-brief-title" class="studio-desk-h3">${studioEsc(adsStudioText("The customer's request", 'طلب العميل'))}</h3>
            ${special ? `<p class="studio-flag" data-testid="studio-desk-special">${studioEsc(adsStudioText(`Special ad category: ${special}. Meta may limit age, gender and interest targeting for such ads; declare it in Meta when you build the ad.`, `فئة إعلانية خاصة: ${special}. قد تقيّد ميتا استهداف العمر والجنس والاهتمامات لهذه الإعلانات؛ صرّح بها في ميتا عند إنشاء الإعلان.`))}</p>` : ''}
            <dl class="studio-desk-dl">${rows.map(([label, value]) => `<div><dt>${studioEsc(label)}</dt><dd dir="auto">${studioEsc(String(value).slice(0, 3000))}</dd></div>`).join('')}</dl>
            ${links.length ? `<div class="studio-desk-actions">${links.join('')}</div>` : ''}
            ${typeof renderAdsStudioReviewHistory === 'function' ? renderAdsStudioReviewHistory(request) : ''}
          </section>`;
}

function renderStudioDeskDecisionBox(request) {
  const id = studioEsc(request.id);
  const old = _studioDesk.decisions.get(String(request.id));
  // Decided here before, or sent again since the draft began: this round starts clean (the old reason and
  // note never reach the customer again). The pin stays, so the version drawn before is still refused once.
  if (old && (old.outcome || old.cycle !== String(request.submittedAt || ''))) {
    _studioDesk.decisions.delete(String(request.id));
    studioDeskDecision(request.id).version = old.version || 0;
  }
  const draft = studioDeskDecision(request.id);
  // The version the reviewer read: a decision is sent for it, never for one live sync installed since.
  if (!draft.version) draft.version = Number(request._lastModified) || 0;
  const busy = ['Approved', 'Changes Requested', 'Rejected'].some(kind => _studioDesk.runs.has(`review:${kind}:${request.id}`));
  const chips = ADS_STUDIO_REVIEW_REASONS.map(([code, en, ar]) =>
    `<button type="button" class="studio-help-chip" data-testid="studio-desk-reason-${code}" aria-pressed="${draft.reason === code ? 'true' : 'false'}" onclick="studioDeskPickReason('${id}', '${code}')">${studioEsc(adsStudioText(en, ar))}</button>`).join('');
  const days = Number(request.durationDays);
  const held = studioDeskPaid(request);
  return `
          <section class="studio-desk-box studio-desk-decision" data-testid="studio-desk-decision" aria-labelledby="studio-desk-decision-title">
            <h3 id="studio-desk-decision-title" class="studio-desk-h3">${studioEsc(adsStudioText('Your decision', 'قرارك'))}</h3>
            <p class="studio-desk-note">${studioEsc(adsStudioText(`Approve charges the held ${studioUsd(held)}${Number.isSafeInteger(days) && days > 0 ? ` and runs the ad for ${adsStudioDaysText(days)} from the start` : ''}.`,
              `الموافقة تخصم ${studioUsd(held)} المحجوزة${Number.isSafeInteger(days) && days > 0 ? ` ويعمل الإعلان ${adsStudioDaysText(days)} من بدايته` : ''}.`))}</p>
            <button type="button" class="studio-v2-action is-primary" data-testid="studio-desk-approve" onclick="studioDeskDecide('${id}', 'Approved', this)"${busy ? ' disabled' : ''}>${studioDeskIcon('badge-check')}<span>${studioEsc(adsStudioText('Approve', 'وافق'))}</span></button>
            <p class="studio-ads-sheet-error" role="alert" data-testid="studio-desk-decision-error"${draft.error ? '' : ' hidden'}>${studioEsc(draft.error)}</p>
            <p class="studio-desk-note studio-desk-or">${studioEsc(adsStudioText('Send back or reject needs a reason and a note the customer will read.', 'طلب التعديل أو الرفض يحتاج سبباً وملاحظة يقرؤها العميل.'))}</p>
            <p class="studio-desk-label">${studioEsc(adsStudioText('Reason', 'السبب'))}</p>
            <div class="studio-help-chips" role="group" aria-label="${studioEsc(adsStudioText('Reason', 'السبب'))}" data-testid="studio-desk-reasons">${chips}</div>
            <label class="studio-desk-label" for="studio-desk-note-${id}">${studioEsc(adsStudioText('Note to the customer', 'ملاحظة للعميل'))}</label>
            <textarea id="studio-desk-note-${id}" class="studio-desk-input" rows="3" maxlength="1000" data-testid="studio-desk-note" oninput="studioDeskNoteInput('${id}', this)" placeholder="${studioEsc(adsStudioText('What should change, in plain words', 'ما الذي يجب تعديله، بكلمات بسيطة'))}">${studioEsc(draft.note)}</textarea>
            <div class="studio-desk-actions studio-desk-decision-actions">
              <button type="button" class="studio-v2-action" data-testid="studio-desk-changes" onclick="studioDeskDecide('${id}', 'Changes Requested', this)"${busy ? ' disabled' : ''}>${studioDeskIcon('message-square-warning')}<span>${studioEsc(adsStudioText('Send back', 'أعده للتعديل'))}</span></button>
              <button type="button" class="studio-v2-action studio-ads-danger" data-testid="studio-desk-reject" onclick="studioDeskDecide('${id}', 'Rejected', this)"${busy ? ' disabled' : ''}>${studioDeskIcon('x')}<span>${studioEsc(adsStudioText('Reject', 'ارفض'))}</span></button>
            </div>
          </section>`;
}

// request: the row when it is still in the desk lists; a request sent back leaves a reviewer's lists
// (Changes Requested is not a workflow-visible status), so the decision this desk just recorded is
// drawn from its own note (draft.outcome) with no row at all.
function renderStudioDeskOutcome(request, requestId = '') {
  const draft = _studioDesk.decisions.get(String((request && request.id) || requestId));
  const status = request ? String(request.status || '') : '';
  if (status === 'Submitted' || (!request && !(draft && draft.outcome))) return '';
  // The remembered decision only while it still describes the row (an Approved row settled since is Stopped).
  const decided = draft && draft.outcome && (!request || status === draft.outcome.decision) ? draft.outcome.decision : status;
  const meta = adsStudioStatusMeta(decided);
  const words = decided === 'Approved'
    ? adsStudioText('Approved. The budget is charged; set the ad up in Meta from the Launch section.', 'تمت الموافقة. خُصمت الميزانية؛ جهّز الإعلان في ميتا من قسم الإطلاق.')
    : decided === 'Rejected'
      ? adsStudioText('Rejected. The customer sees the reason and your note; the held money is released.', 'رُفض الطلب. يرى العميل السبب وملاحظتك؛ أُفرج عن المبلغ المحجوز.')
      : decided === 'Changes Requested'
        ? adsStudioText('Sent back. The customer sees the reason and your note; the held money is released.', 'أُعيد للتعديل. يرى العميل السبب وملاحظتك؛ أُفرج عن المبلغ المحجوز.')
        : adsStudioText('This request has left the review queue.', 'خرج هذا الطلب من قائمة المراجعة.');
  return `
          <section class="studio-desk-box studio-desk-outcome" data-testid="studio-desk-outcome" data-decision="${studioEsc(decided)}" data-tone="${decided === 'Approved' ? 'green' : decided === 'Rejected' ? 'red' : 'orange'}">
            <p class="studio-desk-outcome-title">${studioDeskIcon(meta.icon || 'check')}<span>${studioEsc(adsStudioText(meta.label, meta.labelAr))}</span></p>
            <p class="studio-desk-note">${studioEsc(words)}</p>
            ${request && status === 'Approved' ? renderStudioDeskNameRow(request) : ''}
            <div class="studio-desk-actions">
              ${request && status === 'Approved' ? `<button type="button" class="studio-v2-action is-primary" data-testid="studio-desk-to-launch" onclick="studioDeskGo('launch')">${studioDeskIcon('rocket')}<span>${studioEsc(adsStudioText('Go to Launch', 'إلى الإطلاق'))}</span></button>` : ''}
              <button type="button" class="studio-v2-action" data-testid="studio-desk-back-queue" onclick="studioDeskGo('requests')">${studioEsc(adsStudioText('Back to the queue', 'عودة إلى القائمة'))}</button>
            </div>
          </section>`;
}

function renderStudioDeskRequestDetail(id) {
  const request = findVisibleAdsStudioCampaign(id);
  if (!request) {
    const decided = renderStudioDeskOutcome(null, id);  // the decision this desk just recorded, when the row left the lists
    if (decided) return `<article class="studio-desk-detail" data-testid="studio-desk-request-detail" data-status="gone">${decided}</article>`;
    return renderStudioDeskEmpty('search-x', adsStudioText('This request is not in the desk lists.', 'هذا الطلب ليس في قوائم المكتب.'),
      adsStudioText('It may have been withdrawn, archived or moved on.', 'ربما سُحب أو أُرشف أو تغيّرت حالته.'), 'studio-desk-request-missing')
      + `<div class="studio-desk-actions"><button type="button" class="studio-v2-action" onclick="studioDeskGo('requests')">${studioEsc(adsStudioText('Back to the queue', 'عودة إلى القائمة'))}</button></div>`;
  }
  const own = String(request.createdBy || '') === studioDeskUserId();
  const status = String(request.status || '');
  const legacy = typeof adsStudioIsLegacyDailyRequest === 'function' && adsStudioIsLegacyDailyRequest(request);
  const ref = String(request.studioRef || '');
  return `
          <article class="studio-desk-detail" data-testid="studio-desk-request-detail" data-status="${studioEsc(status)}">
            <header class="studio-desk-box studio-desk-detail-head">
              <h2 class="studio-desk-h2" dir="auto">${studioEsc(studioDeskName(request))}</h2>
              ${renderStudioDeskMeta(request)}
              <p class="studio-desk-stage">${renderStudioStageChip(studioDeskStageOf(request))}${/^ALB-S-/.test(ref) ? `<code class="studio-desk-code" dir="ltr">${studioEsc(ref)}</code>` : ''}</p>
              ${legacy && status === 'Submitted' ? `<p class="studio-flag" data-testid="studio-desk-legacy">${studioEsc(adsStudioText('Old daily request: it holds one day only. Send it back with "Budget or dates" so the customer re-sends the total.', 'طلب يومي قديم: يحجز يوماً واحداً فقط. أعده بسبب «الميزانية أو التواريخ» ليرسله العميل بالإجمالي.'))}</p>` : ''}
              ${own && status === 'Submitted' && !studioDeskIsAdmin() ? `<p class="studio-desk-note" data-testid="studio-desk-own">${studioEsc(adsStudioText('This is your own request: another team member reviews it.', 'هذا طلبك أنت: يراجعه عضو آخر من الفريق.'))}</p>` : ''}
            </header>
            ${renderStudioDeskBrief(request)}
            ${status === 'Submitted' && (!own || studioDeskIsAdmin()) ? renderStudioDeskDecisionBox(request) : renderStudioDeskOutcome(request)}
          </article>`;
}

// The stage chip of any visible request: the plain status for one still under review.
function studioDeskStageOf(request) {
  const status = String((request && request.status) || 'Draft');
  if (status === 'Approved') return studioDeskStage(request);
  const number = { Draft: 1, Submitted: 2, 'Changes Requested': 3, Stopped: 12, Rejected: 13 }[status] || 1;
  const meta = adsStudioStatusMeta(status);
  return studioStageView({ stage: number, labels: { en: meta.label, ar: meta.labelAr } });
}

// One decision per request at a time. Approval opens the confirm sheet first (money moves).
// version: the one the approve sheet showed (else the one the decision box was first drawn with).
function studioDeskDecide(id, decision, button = null, confirmed = false, version = 0) {
  const requestId = String(id || '');
  const key = `review:${decision}:${requestId}`;
  // One decision per REQUEST: while "Send back" is being saved, a tap on "Reject" or "Approve"
  // (only the tapped button is greyed until the next draw) joins it instead of sending a second one.
  const inFlight = ['Approved', 'Changes Requested', 'Rejected'].map(kind => _studioDesk.runs.get(`review:${kind}:${requestId}`)).find(Boolean);
  if (inFlight) return inFlight;
  const draft = studioDeskDecision(requestId);
  const noteBox = typeof document !== 'undefined' && typeof document.getElementById === 'function' ? document.getElementById(`studio-desk-note-${requestId}`) : null;
  if (noteBox) draft.note = String(noteBox.value || '').slice(0, 1000);
  const note = Security.plainText(draft.note, 1000);  // plain text, as the customer reads it
  draft.error = '';
  if (decision !== 'Approved' && !draft.reason) draft.error = adsStudioText('Choose a reason for this decision.', 'اختر سبباً لهذا القرار.');
  else if (decision !== 'Approved' && !note) draft.error = adsStudioText('Write what the customer should change.', 'اكتب للعميل ما الذي يجب تعديله.');
  else if (!studioDeskServer()) draft.error = adsStudioText('Reviewing needs the connection to Albayan.', 'المراجعة تحتاج الاتصال بالبيان.');
  if (draft.error) { studioV2Rerender(); return Promise.resolve({ ok: false, text: draft.error }); }
  if (decision === 'Approved' && !confirmed) {
    studioDeskSheetOpen('approve', requestId, button);
    return Promise.resolve({ ok: true, pending: true });
  }
  if (button) setAdsStudioActionButtonBusy(button, true);
  const pinned = Number(version) || Number(draft.version) || 0;
  // The pre-filled send-back text of a legacy daily request ("send it again, the held amount goes back")
  // is for Send back: an approval leaves it out (the approve sheet never shows it), a note the reviewer
  // wrote or changed still goes with it.
  const sent = decision === 'Approved' && draft.prefill && note === Security.plainText(draft.prefill, 1000) ? '' : note;
  const operation = studioDeskDecideOnce(requestId, decision, sent, decision === 'Approved' ? '' : draft.reason, pinned)
    .catch(error => ({ ok: false, text: studioDeskErrorInfo(error).text }));
  _studioDesk.runs.set(key, operation);
  const cleanup = () => {
    if (_studioDesk.runs.get(key) === operation) _studioDesk.runs.delete(key);
    if (button) setAdsStudioActionButtonBusy(button, false);
    studioV2Rerender();
  };
  // A refused or lost decision is shown in the decision box (before: nothing appeared at all,
  // the buttons just came back and the note looked as if it had been sent).
  operation.then(result => {
    if (result && result.ok === false && result.text) {
      const refused = studioDeskDecision(requestId);
      if (!refused.error) refused.error = String(result.text);
    }
    cleanup();
  }, cleanup);
  return operation;
}

async function studioDeskDecideOnce(requestId, decision, note, reasonCode, pinned = 0) {
  const request = findVisibleAdsStudioCampaign(requestId);
  if (!request || String(request.status || '') !== 'Submitted') {
    return { ok: false, text: adsStudioText('This request changed meanwhile. Check its new state.', 'تغيّر هذا الطلب في الأثناء. راجع حالته الجديدة.') };
  }
  if (pinned && Number(request._lastModified) !== pinned) {
    // Withdrawn, edited and sent again since the reviewer read it (live sync installed the new
    // version): nothing is decided or charged; the next draw shows and pins the version now here.
    const changed = studioDeskDecision(requestId);
    changed.version = 0;
    changed.error = adsStudioText('This request changed meanwhile. Check its new state.', 'تغيّر هذا الطلب في الأثناء. راجع حالته الجديدة.');
    // Its approve sheet still shows the old amount and version: it closes (the error stays in the
    // decision box), so the next Approve opens a fresh sheet for the version now here.
    if (_studioDesk.sheet.kind === 'approve' && _studioDesk.sheet.id === requestId) studioDeskSheetClose();
    return { ok: false, text: changed.error };
  }
  const attempt = adsStudioActionAttempt('review', request.id, Number(request._lastModified));
  let entity;
  try {
    entity = await adsStudioApiReview(request.id, attempt.expectedLastModified, decision, note, attempt.operationId, reasonCode);
  } catch (error) {
    const fresh = error && error.status === 409 ? await adsStudioReloadCampaign(request.id) : null;
    if (!fresh || String((fresh.data && fresh.data.status) || '') !== decision) throw error;
    if (!adsStudioLandedOwn(fresh, decision, 'lastReviewOperationId', attempt.operationId, 'reviewedBy')) {
      // A colleague decided it first: this reason and note were never sent (the draft keeps them). The
      // decision box is gone for a decided row, so the refusal is a toast (the approve sheet shows its own).
      const text = adsStudioText('This request changed meanwhile. Check its new state.', 'تغيّر هذا الطلب في الأثناء. راجع حالته الجديدة.');
      if (decision !== 'Approved') studioDeskNotify(false, adsStudioText('Not done', 'لم يتم'), text);
      return { ok: false, text };
    }
    entity = fresh;  // the first tap already recorded this decision
  }
  _adsStudioActionAttempts.delete(attempt.key);
  const saved = upsertAdsStudioEntity(entity);
  const draft = studioDeskDecision(requestId);
  draft.outcome = { decision, studioName: typeof adsStudioStudioName === 'function' ? adsStudioStudioName(saved) : '' };
  draft.error = '';
  draft.reason = '';
  draft.note = '';  // sent with this decision: never again with a later one
  draft.version = 0;  // a request sent again later is read (and pinned) afresh
  studioDeskPulseRefresh();
  studioDeskNotify(true, adsStudioText('Decision saved', 'تم حفظ القرار'), adsStudioText(`The request is now: ${adsStudioStatusMeta(decision).label}.`, `حالة الطلب الآن: ${adsStudioStatusMeta(decision).labelAr}.`));
  return { ok: true };
}

// ------------------------------------------------------------------ launch (P3-06b)

function renderStudioDeskLaunchCard(request) {
  const id = studioEsc(request.id);
  const paid = studioDeskPaid(request);
  if (studioDeskStopAsked(request)) {
    // The owner asked to stop it before it ran: Stop (the whole payment back) comes first; a link only
    // when staff already created it in Meta (the in-page link sheet, sending stopRequestAcknowledged).
    return `
              <li class="studio-desk-box studio-desk-launch" data-testid="studio-desk-launch-${id}" data-stop-asked="1">
                <h3 class="studio-desk-h3" dir="auto">${studioEsc(studioDeskName(request))}</h3>
                ${renderStudioDeskMeta(request)}
                <p class="studio-desk-stage"><span class="studio-flag" data-testid="studio-desk-stop-asked-${id}">${studioDeskIcon('hand', 'studio-desk-meta-icon')}<span>${studioEsc(adsStudioText('Stop requested', 'طلب إيقاف'))}</span></span>${request.stopRequestedAt ? `<span class="studio-desk-note">${studioEsc(studioDeskWhen(request.stopRequestedAt))}</span>` : ''}</p>
                <p class="studio-desk-note">${studioEsc(adsStudioText(`The customer asked to stop this ad before it ran. Stop it: ${paid ? studioUsd(paid) : 'the payment'} goes back in full. Link it only if it was already created in Meta, then pause it there.`,
                  `طلب العميل إيقاف هذا الإعلان قبل تشغيله. أوقفه: يعود ${paid ? studioUsd(paid) : 'المبلغ المدفوع'} كاملاً. اربطه فقط إن كان قد أُنشئ في ميتا بالفعل، ثم أوقفه هناك.`))}</p>
                ${studioDeskOwnRequest(request) ? `<p class="studio-desk-note" data-testid="studio-desk-own-${id}">${studioEsc(adsStudioText('This is your own ad: another team member settles it.', 'هذا إعلانك أنت: يسوّيه عضو آخر من الفريق.'))}</p>` : ''}
                <div class="studio-desk-actions">
                  ${studioDeskOwnRequest(request) ? '' : `<button type="button" class="studio-v2-action is-primary" data-testid="studio-desk-stop-return-${id}" onclick="studioDeskSheetOpen('settle', '${id}', this)">${studioDeskIcon('hand')}<span>${studioEsc(adsStudioText('Stop & return all', 'أوقف وأعد المبلغ كاملاً'))}</span></button>`}
                  <button type="button" class="studio-v2-action" data-testid="studio-desk-link-anyway-${id}" onclick="openAdsStudioLinkSheet('${id}', true)">${studioDeskIcon('link-2')}<span>${studioEsc(adsStudioText('Already created in Meta — link anyway', 'أُنشئ في ميتا بالفعل — اربطه على أي حال'))}</span></button>
                  <button type="button" class="studio-v2-action" onclick="studioDeskGo('requests', '${id}')">${studioDeskIcon('file-text')}<span>${studioEsc(adsStudioText('The request', 'تفاصيل الطلب'))}</span></button>
                </div>
              </li>`;
  }
  const special = studioDeskSpecial(request);
  const goal = studioDeskGoal(request);
  // The declared special ad category is a flagged step: Meta rejects or restricts an ad built without it.
  const declare = special ? adsStudioText(`Declare the special ad category in Meta: ${special}.`, `صرّح بالفئة الإعلانية الخاصة في ميتا: ${special}.`) : '';
  const checklist = [
    adsStudioText('Create the ad in Meta on one of Albayan\'s ad accounts (any name).', 'أنشئ الإعلان في ميتا على أحد حسابات البيان الإعلانية (بأي اسم).'),
    declare,
    goal.goal ? adsStudioText(`Set the ad up for the customer's goal: ${goal.label}.`, `اضبط الإعلان على هدف العميل: ${goal.label}.`) : '',
    adsStudioText('Put the studio code in the campaign name, or let Albayan rename it at the link.', 'ضع رمز الاستوديو في اسم الحملة، أو دع البيان يغيّر الاسم عند الربط.'),
    adsStudioText(`Keep the budget in Meta within what was paid${paid ? ` (${studioUsd(paid)})` : ''}: ${String(request.budgetType || '') === 'daily' ? 'daily × days' : 'lifetime'}.`, `اجعل الميزانية في ميتا ضمن المدفوع${paid ? ` (${studioUsd(paid)})` : ''}: ${String(request.budgetType || '') === 'daily' ? 'يومي × الأيام' : 'إجمالي'}.`)
  ].filter(Boolean);
  return `
              <li class="studio-desk-box studio-desk-launch" data-testid="studio-desk-launch-${id}">
                <h3 class="studio-desk-h3" dir="auto">${studioEsc(studioDeskName(request))}</h3>
                ${renderStudioDeskMeta(request)}
                ${renderStudioDeskNameRow(request)}
                <ol class="studio-desk-checklist">${checklist.map(item => `<li>${item === declare ? `<span class="studio-flag" data-testid="studio-desk-special-${id}">${studioEsc(item)}</span>` : studioEsc(item)}</li>`).join('')}</ol>
                ${studioDeskStopBeforeRun(request) && studioDeskOwnRequest(request) ? `<p class="studio-desk-note" data-testid="studio-desk-own-${id}">${studioEsc(adsStudioText('This is your own ad: another team member settles it.', 'هذا إعلانك أنت: يسوّيه عضو آخر من الفريق.'))}</p>` : ''}
                <div class="studio-desk-actions">
                  <button type="button" class="studio-v2-action is-primary" data-testid="studio-desk-link-${id}" onclick="openAdsStudioLinkSheet('${id}')">${studioDeskIcon('link-2')}<span>${studioEsc(adsStudioText('Link Meta campaign', 'اربط حملة ميتا'))}</span></button>
                  <button type="button" class="studio-v2-action" onclick="studioDeskGo('requests', '${id}')">${studioDeskIcon('file-text')}<span>${studioEsc(adsStudioText('The request', 'تفاصيل الطلب'))}</span></button>
                  ${studioDeskStopBeforeRun(request) && !studioDeskOwnRequest(request) ? `<button type="button" class="studio-v2-action" data-testid="studio-desk-stop-return-${id}" onclick="studioDeskSheetOpen('settle', '${id}', this)">${studioDeskIcon('hand')}<span>${studioEsc(adsStudioText('Stop & return all', 'أوقف وأعد المبلغ كاملاً'))}</span></button>` : ''}
                </div>
              </li>`;
}

function renderStudioDeskLinkedCard(request) {
  const id = studioEsc(request.id);
  const entry = _studioDesk.results.get(String(request.id));
  const stage = studioDeskStage(request);
  const busy = typeof _adsStudioResultsChecks !== 'undefined' && _adsStudioResultsChecks.has(String(request.id));
  const used = stage.metaUsedMinor !== null ? adsStudioText(`Meta used ${studioUsd(stage.metaUsedMinor)} of ${studioUsd(studioDeskPaid(request))}`, `استخدمت ميتا ${studioUsd(stage.metaUsedMinor)} من ${studioUsd(studioDeskPaid(request))}`) : '';
  const problem = entry && entry.staff && ['error', 'throttled', 'not_found', 'not_allowed'].includes(String(entry.staff.syncState || ''))
    ? adsStudioText(`Last Meta check failed (${String(entry.staff.lastErrorCode || entry.staff.syncState).slice(0, 40)})`, `فشل آخر فحص لميتا (${String(entry.staff.lastErrorCode || entry.staff.syncState).slice(0, 40)})`) : '';
  return `
              <li class="studio-desk-box" data-testid="studio-desk-linked-${id}" data-stage="${stage.stage}">
                <h3 class="studio-desk-h3" dir="auto">${studioEsc(studioDeskName(request))}</h3>
                ${renderStudioDeskMeta(request)}
                ${renderStudioDeskStageLine(request)}
                <p class="studio-desk-note">${studioEsc(adsStudioText('Meta campaign', 'حملة ميتا'))} <code class="studio-desk-code" dir="ltr">${studioEsc(String(request.metaCampaignId))}</code>${used ? ` · <span data-testid="studio-desk-meta-used">${studioEsc(used)}</span>` : ''}</p>
                ${problem ? `<p class="studio-desk-problem">${studioEsc(problem)}</p>` : ''}
                <div class="studio-desk-actions">
                  <button type="button" class="studio-v2-action" data-testid="studio-desk-check-${id}" onclick="studioDeskCheckMeta('${id}', this)"${busy ? ' disabled aria-busy="true"' : ''}>${studioDeskIcon('refresh-cw')}<span>${studioEsc(adsStudioText('Check Meta now', 'افحص ميتا الآن'))}</span></button>
                  <button type="button" class="studio-v2-action studio-ads-danger" data-testid="studio-desk-unlink-${id}" onclick="openAdsStudioUnlinkSheet('${id}')">${studioDeskIcon('unlink')}<span>${studioEsc(adsStudioText('Unlink', 'ألغِ الربط'))}</span></button>
                </div>
              </li>`;
}

function renderStudioDeskLaunch() {
  const queue = studioDeskLaunchQueue();
  const linked = studioDeskLinkedList();
  studioDeskWantResults(linked);
  const shown = queue.slice(0, studioDeskShown('launch'));
  const intro = renderStudioDeskIntro(
    adsStudioText(`Approved — set up in Meta (${queue.length})`, `مقبولة — تجهيزها في ميتا (${queue.length})`),
    adsStudioText('Build the ad in Ads Manager, then link it here: Albayan renames the campaign to the name shown and keeps it out of Albayan Manager.', 'أنشئ الإعلان في مدير الإعلانات ثم اربطه هنا: يغيّر البيان اسم الحملة إلى الاسم الظاهر ويُبقيها خارج مدير البيان.'),
    'studio-desk-launch-head');
  const body = queue.length
    ? `<ul class="studio-desk-list" data-testid="studio-desk-launch">${shown.map(renderStudioDeskLaunchCard).join('')}</ul>${renderStudioDeskMoreButton('launch', queue.length)}`
    : renderStudioDeskEmpty('rocket', adsStudioText('Nothing waits for a Meta link', 'لا طلب ينتظر ربط ميتا'), '', 'studio-desk-launch-empty');
  const linkedShown = linked.slice(0, studioDeskShown('linked'));
  const linkedPart = linked.length ? `
          <h2 class="studio-desk-h2 studio-desk-h2-later">${studioEsc(adsStudioText(`In Meta (${linked.length})`, `في ميتا (${linked.length})`))}</h2>
          <ul class="studio-desk-list" data-testid="studio-desk-linked">${linkedShown.map(renderStudioDeskLinkedCard).join('')}</ul>${renderStudioDeskMoreButton('linked', linked.length)}` : '';
  return intro + body + linkedPart;
}

// ------------------------------------------------------------------ settle (P3-06c, P3-06d)

function studioDeskSettleEntry(id) {
  const key = String(id || '');
  let entry = _studioDesk.settle.get(key);
  if (!entry) {
    entry = { refund: '', reason: '', error: '', readyAt: '' };
    _studioDesk.settle.set(key, entry);
  }
  return entry;
}

// What the sheet starts from: paid, Meta's confirmed spend (null = unknown), the cap and the basis.
// A request linked before and unlinked since (wasLinked) is judged by the server on the old
// campaign's results row (ad_campaign_actions.settle_plan, last_linked_meta_ids): its spend comes
// from the staff row of THAT campaign (confirmed, USD), else the cap is unknown and the amount empty.
function studioDeskSettleNumbers(request) {
  const paid = studioDeskPaid(request);
  const entry = _studioDesk.results.get(String(request.id));
  const stage = studioDeskStage(request);
  const staff = entry && entry.staff ? entry.staff : {};
  const linked = studioDeskLinked(request);
  const wasLinked = !linked && studioDeskWasLinked(request);
  const handMarked = !linked && !wasLinked && studioDeskHandMarked(request);
  let spend = null;
  let never = false;
  if (linked) {
    // Never delivered (the server's flag on the results row): the whole payment returns.
    never = stage.stage === 10 && staff.neverDelivered === true;
    spend = never ? 0 : stage.metaUsedMinor;
  } else if (wasLinked) {
    const lastId = studioDeskLastLinkedId(request);
    const sameRow = !!lastId && String(staff.metaCampaignId || '') === lastId;
    const confirmed = sameRow && !!staff.spendConfirmedAt && String(staff.currency || 'USD') === 'USD' && Number.isSafeInteger(staff.spendMinorUSD) && staff.spendMinorUSD >= 0;
    never = sameRow && staff.neverDelivered === true && confirmed && staff.spendMinorUSD === 0;
    spend = confirmed ? staff.spendMinorUSD : null;
  } else if (handMarked) {
    // Marked launched by hand: nothing records its Meta spend, so no cap and no full return (the
    // server takes only an explicit amount, bounded by what the request recorded as spent).
    never = false;
    spend = null;
  } else {
    never = true;  // never linked: the whole payment returns
    spend = 0;
  }
  const cap = spend === null ? null : Math.max(paid - spend, 0);
  return {
    paid, spend, cap, never, wasLinked, handMarked,
    readyAt: String(staff.settleReadDueAt || studioDeskSettleEntry(request.id).readyAt || ''),
    finalRead: !!staff.settleReadAt,
    confirmedAt: String(staff.spendConfirmedAt || '')
  };
}

function renderStudioDeskSettleCard(request) {
  const id = studioEsc(request.id);
  const numbers = studioDeskSettleNumbers(request);
  const linked = studioDeskLinked(request);
  const busy = typeof _adsStudioResultsChecks !== 'undefined' && _adsStudioResultsChecks.has(String(request.id));
  const wasLinked = numbers.wasLinked;
  const neverLinked = !linked && !wasLinked && !numbers.handMarked;
  // Nobody settles their own ad, an admin included (the server refuses both actions): no dead buttons.
  const own = studioDeskOwnRequest(request);
  const countdown = numbers.handMarked
    ? adsStudioText('Marked launched by hand: enter the unspent amount (0 closes the ad without a return).', 'سُجّل يدوياً أنه نُشر: أدخل المبلغ غير المصروف (0 يغلق الإعلان دون إعادة).')
    : neverLinked
    ? adsStudioText('Never linked to Meta: the full amount goes back now.', 'لم يُربط بميتا: يعود المبلغ كاملاً الآن.')
    : numbers.finalRead
      ? adsStudioText('Final Meta read done: ready to settle.', 'تمت قراءة ميتا النهائية: جاهز للتسوية.')
      : numbers.never
        ? adsStudioText('Meta never showed this ad: the full amount can go back now.', 'لم تعرض ميتا هذا الإعلان: يمكن إعادة المبلغ كاملاً الآن.')
        : numbers.readyAt
          ? adsStudioText(`Final Meta read ${studioDeskCountdown(numbers.readyAt)}`, `قراءة ميتا النهائية ${studioDeskCountdown(numbers.readyAt)}`)
          : wasLinked
            ? adsStudioText('Was linked to Meta before: the server sets the cap from that campaign\'s final Meta reading.', 'كان مربوطاً بميتا من قبل: يحدد الخادم الحد الأقصى من قراءة ميتا النهائية لتلك الحملة.')
            : adsStudioText('The final Meta read is scheduled after delivery ends; the countdown appears here then.', 'تُجدول قراءة ميتا النهائية بعد انتهاء العرض؛ ويظهر العدّ التنازلي هنا حينها.');
  const money = [
    `${adsStudioText('Paid', 'مدفوع')} ${studioUsd(numbers.paid)}`,
    numbers.spend === null ? adsStudioText('Meta used: not confirmed yet', 'صرف ميتا: غير مؤكد بعد') : `${adsStudioText('Meta used', 'صرف ميتا')} ${studioUsd(numbers.spend)}`,
    numbers.cap === null ? '' : `${adsStudioText('Return up to', 'يعود حتى')} ${studioUsd(numbers.cap)}`
  ].filter(Boolean).join(' · ');
  return `
              <li class="studio-desk-box" data-testid="studio-desk-settle-${id}" data-ready="${numbers.finalRead || numbers.never || neverLinked ? '1' : '0'}"${wasLinked ? ' data-was-linked="1"' : ''}>
                <h3 class="studio-desk-h3" dir="auto">${studioEsc(studioDeskName(request))}</h3>
                ${renderStudioDeskMeta(request)}
                ${renderStudioDeskStageLine(request)}
                <p class="studio-desk-money" data-testid="studio-desk-settle-money">${studioEsc(money)}</p>
                <p class="studio-desk-countdown" data-testid="studio-desk-countdown-${id}">${studioDeskIcon('hourglass', 'studio-desk-meta-icon')}<span>${studioEsc(countdown)}</span></p>
                ${own ? `<p class="studio-desk-note" data-testid="studio-desk-own-${id}">${studioEsc(adsStudioText('This is your own ad: another team member settles it.', 'هذا إعلانك أنت: يسوّيه عضو آخر من الفريق.'))}</p>` : ''}
                <div class="studio-desk-actions">
                  ${linked ? `<button type="button" class="studio-v2-action" data-testid="studio-desk-check-${id}" onclick="studioDeskCheckMeta('${id}', this)"${busy ? ' disabled aria-busy="true"' : ''}>${studioDeskIcon('refresh-cw')}<span>${studioEsc(adsStudioText('Check Meta now', 'افحص ميتا الآن'))}</span></button>` : ''}
                  ${own ? '' : `<button type="button" class="studio-v2-action is-primary" data-testid="studio-desk-finish-${id}" onclick="studioDeskSheetOpen('settle', '${id}', this)">${studioDeskIcon('scale')}<span>${studioEsc(adsStudioText('Finish & settle', 'إنهاء وتسوية'))}</span></button>`}
                  ${studioDeskIsAdmin() && !own ? `<button type="button" class="studio-v2-action studio-ads-danger" data-testid="studio-desk-override-${id}" onclick="studioDeskSheetOpen('override', '${id}', this)">${studioDeskIcon('shield-alert')}<span>${studioEsc(adsStudioText('Admin override', 'تجاوز المدير'))}</span></button>` : ''}
                </div>
              </li>`;
}

function renderStudioDeskSettle() {
  const approved = studioDeskApproved();
  studioDeskWantResults(approved.filter(item => !String(item.settleBasis || '').trim()));
  const ended = studioDeskEndedList();
  const shown = ended.slice(0, studioDeskShown('settle'));
  const intro = renderStudioDeskIntro(
    adsStudioText(`Ended — settle (${ended.length})`, `منتهية — التسوية (${ended.length})`),
    adsStudioText("The final amount comes from Meta's confirmed spend after the final Meta reading (each row counts down to it; the wait is the Settlement setting). An ad Meta never showed returns everything at once.", 'يُحسب المبلغ النهائي من صرف ميتا المؤكد بعد قراءة ميتا النهائية (يعدّ كل صف تنازلياً إليها؛ ومدة الانتظار في إعداد التسوية). الإعلان الذي لم تعرضه ميتا يعود مبلغه كاملاً فوراً.'),
    'studio-desk-settle-head');
  if (!ended.length) return intro + renderStudioDeskEmpty('scale', adsStudioText('No ended ad waits for its settlement', 'لا إعلان منتهٍ ينتظر التسوية'), '', 'studio-desk-settle-empty');
  return `${intro}
          <ul class="studio-desk-list" data-testid="studio-desk-settle">${shown.map(renderStudioDeskSettleCard).join('')}</ul>
          ${renderStudioDeskMoreButton('settle', ended.length)}`;
}

function studioDeskRefundInput(id, input) {
  studioDeskSettleEntry(id).refund = String((input && input.value) || '').slice(0, 24);
}

function studioDeskOverrideReasonInput(id, input) {
  studioDeskSettleEntry(id).reason = String((input && input.value) || '').slice(0, STUDIO_DESK_OVERRIDE_REASON[1]);
}

// POST …/stop (closeReason below) or …/settle-override: one operationId per (action, version).
async function studioDeskSettleOnce(requestId, kind, refundMinor, reason) {
  const request = findVisibleAdsStudioCampaign(requestId);
  if (!request || String(request.status || '') !== 'Approved') {
    return { ok: false, text: adsStudioText('This request changed meanwhile. Check its new state.', 'تغيّر هذا الطلب في الأثناء. راجع حالته الجديدة.') };
  }
  const attempt = adsStudioActionAttempt(kind === 'override' ? 'settle-override' : 'stop', request.id, Number(request._lastModified));
  const identity = getServerSessionIdentity();
  const path = kind === 'override' ? 'settle-override' : 'stop';
  // A stop the owner asked for before the ad ran closes as their stop (the server lets staff record it); a
  // never-run ad the team stops before its end (its launch card) as the team's stop; else completed.
  const closeReason = kind === 'override' ? 'completed' : studioDeskStopAsked(request) ? 'customer_stop'
    : studioDeskStopBeforeRun(request) ? 'staff_stop' : 'completed';
  const body = { expectedLastModified: attempt.expectedLastModified, operationId: attempt.operationId, refundMinorUSD: refundMinor, closeReason };
  if (kind === 'override') body.reason = reason; else body.reason = null;
  let entity;
  try {
    entity = await apiJson(`/api/ad-studio/campaigns/${encodeURIComponent(request.id)}/${path}`, { method: 'POST', body }, { timeoutMs: TIME_CONSTANTS.API_TIMEOUT_LONG_MS });
    if (serverSessionIdentityChanged(identity)) throw makeSessionChangedError();
    validateServerEntityResponse('adCampaignRequests', entity, path);
  } catch (error) {
    const fresh = error && error.status === 409 && !(error.payload && error.payload.detail && error.payload.detail.code) ? await adsStudioReloadCampaign(request.id) : null;
    if (!fresh || String((fresh.data && fresh.data.status) || '') !== 'Stopped') throw error;
    if (!adsStudioLandedOwn(fresh, 'Stopped', 'lastStopOperationId', attempt.operationId, 'stoppedBy')) {
      return { ok: false, text: adsStudioText('This request changed meanwhile. Check its new state.', 'تغيّر هذا الطلب في الأثناء. راجع حالته الجديدة.') };  // a colleague settled it
    }
    entity = fresh;  // the first tap already settled it
  }
  _adsStudioActionAttempts.delete(attempt.key);
  const saved = upsertAdsStudioEntity(entity);
  _studioDesk.settle.delete(request.id);
  if (typeof resetAdsStudioWalletCache === 'function') resetAdsStudioWalletCache();
  studioDeskPulseRefresh();
  const returned = studioDeskMinor(saved && saved.refundMinorUSD);
  studioDeskNotify(true, adsStudioText('Settled', 'تمت التسوية'), returned
    ? adsStudioText(`${studioUsd(returned)} goes back to the customer's available money.`, `يعود ${studioUsd(returned)} إلى رصيد العميل المتاح.`)
    : adsStudioText('The ad is closed; nothing goes back.', 'أُغلق الإعلان؛ لا يعود شيء.'));
  return { ok: true };
}

function studioDeskSettleRun(kind, requestId, refundMinor, reason) {
  const key = `${kind}:${requestId}`;
  if (_studioDesk.runs.has(key)) return _studioDesk.runs.get(key);
  const operation = studioDeskSettleOnce(requestId, kind, refundMinor, reason).catch(error => {
    const info = studioDeskErrorInfo(error);
    if (info.readyAt) studioDeskSettleEntry(requestId).readyAt = info.readyAt;
    return { ok: false, text: info.text };
  });
  _studioDesk.runs.set(key, operation);
  const cleanup = () => {
    if (_studioDesk.runs.get(key) === operation) _studioDesk.runs.delete(key);
    studioV2Rerender();
  };
  operation.then(cleanup, cleanup);
  return operation;
}

// ------------------------------------------------------------------ sheets (approve, settle, override)

function renderStudioDeskSheet(kind, request) {
  const id = studioEsc(request.id);
  const name = `<p class="studio-ads-sheet-name" dir="auto">${studioEsc(studioDeskName(request))}</p>`;
  let title = '';
  let body = '';
  let confirmLabel = '';
  let danger = false;
  if (kind === 'approve') {
    const held = studioDeskPaid(request);
    const days = Number(request.durationDays);
    title = adsStudioText('Approve this request?', 'الموافقة على هذا الطلب؟');
    body = `<p class="studio-ads-sheet-text">${studioEsc(adsStudioText(`This charges the held ${studioUsd(held)} from the customer's wallet${Number.isSafeInteger(days) && days > 0 ? ` and promises ${adsStudioDaysText(days)} from the start` : ''}. Albayan then assigns the studio name (ALB-S-…) for the campaign in Meta; the Meta setup is the next section.`,
      `يخصم هذا ${studioUsd(held)} المحجوزة من محفظة العميل${Number.isSafeInteger(days) && days > 0 ? ` ويَعِد بمدة ${adsStudioDaysText(days)} من البداية` : ''}. ثم يخصص البيان اسم الاستوديو (ALB-S-…) لحملة ميتا؛ تجهيز ميتا في القسم التالي.`))}</p>`;
    confirmLabel = adsStudioText('Confirm approval', 'تأكيد الموافقة');
  } else {
    const numbers = studioDeskSettleNumbers(request);
    const entry = studioDeskSettleEntry(request.id);
    const override = kind === 'override';
    const start = entry.refund !== '' ? entry.refund : (numbers.cap === null ? '' : (numbers.cap / 100).toFixed(2));
    title = override ? adsStudioText('Admin override: settle past the rules', 'تجاوز المدير: تسوية خارج القواعد')
      : studioDeskStopAsked(request) || studioDeskStopBeforeRun(request) ? adsStudioText('Stop this ad and return the payment', 'أوقف هذا الإعلان وأعد المبلغ') : adsStudioText('Finish & settle', 'إنهاء وتسوية');
    const lines = [
      `${adsStudioText('Paid', 'مدفوع')} ${studioUsd(numbers.paid)}`,
      numbers.spend === null ? adsStudioText("Meta's spend is not confirmed yet", 'صرف ميتا غير مؤكد بعد') : `${adsStudioText('Meta used', 'صرف ميتا')} ${studioUsd(numbers.spend)}${numbers.confirmedAt ? ` (${adsStudioText('confirmed', 'أُكّد')} ${studioDeskWhen(numbers.confirmedAt)})` : ''}`,
      numbers.cap === null ? '' : `${adsStudioText('Return up to', 'يعود حتى')} ${studioUsd(numbers.cap)}`
    ].filter(Boolean);
    // A never-linked ad the team stops from its plain launch card: nothing records whether it was already
    // created in Meta (and spending), so "Meta used $0.00" is only true if it was not (a stop request's card says so).
    const notInMeta = !override && studioDeskStopBeforeRun(request) && !studioDeskStopAsked(request)
      ? `<p class="studio-ads-sheet-note" data-testid="studio-desk-sheet-not-in-meta">${studioEsc(adsStudioText('Only if this ad was not created in Meta yet. If it was, link it first and pause it there.',
        'فقط إن لم يُنشأ هذا الإعلان في ميتا بعد. إن كان قد أُنشئ، اربطه أولاً ثم أوقفه هناك.'))}</p>` : '';
    body = `
        <ul class="studio-desk-sheet-lines" data-testid="studio-desk-sheet-lines">${lines.map(line => `<li>${studioEsc(line)}</li>`).join('')}</ul>
        ${notInMeta}
        <label class="studio-desk-label" for="studio-desk-refund">${studioEsc(adsStudioText('Amount to return (USD)', 'المبلغ المعاد (بالدولار)'))}</label>
        <input id="studio-desk-refund" class="studio-desk-input" type="text" inputmode="decimal" autocomplete="off" dir="ltr" maxlength="24" value="${studioEsc(start)}" data-testid="studio-desk-refund" oninput="studioDeskRefundInput('${id}', this)" placeholder="0.00" />
        <p class="studio-ads-sheet-note">${studioEsc(override
          ? adsStudioText('An override lifts every gate and the cap: the return may reach the whole payment, never more. Albayan absorbs what comes back above paid minus Meta spend. It is audited and kept forever.', 'التجاوز يلغي كل الشروط والحد الأقصى: قد يصل المبلغ المعاد إلى كامل المدفوع، لا أكثر. يتحمل البيان ما يُعاد فوق المدفوع ناقص صرف ميتا. يُسجَّل في السجل ويُحفظ للأبد.')
          : adsStudioText('Pre-filled with paid minus Meta spend. It may be lowered, never raised above that cap. An ad Meta never showed returns everything.', 'مُعبّأ مسبقاً بالمدفوع ناقص صرف ميتا. يمكن خفضه، ولا يمكن رفعه فوق هذا الحد. الإعلان الذي لم تعرضه ميتا يعود مبلغه كاملاً.'))}</p>
        ${override ? `
        <label class="studio-desk-label" for="studio-desk-override-reason">${studioEsc(adsStudioText('Why the rules are lifted (10–300 characters)', 'سبب تجاوز القواعد (من 10 إلى 300 حرف)'))}</label>
        <textarea id="studio-desk-override-reason" class="studio-desk-input" rows="3" maxlength="${STUDIO_DESK_OVERRIDE_REASON[1]}" data-testid="studio-desk-override-reason" oninput="studioDeskOverrideReasonInput('${id}', this)">${studioEsc(entry.reason)}</textarea>` : ''}`;
    confirmLabel = override ? adsStudioText('Settle with the override', 'سوِّ بالتجاوز') : adsStudioText('Settle and return the amount', 'سوِّ وأعد المبلغ');
    danger = override;
  }
  return `
    <div class="mobile-dialog-overlay studio-ads-sheet studio-desk-sheet" data-testid="studio-desk-sheet-${kind}" onclick="if (event.target === this) studioDeskSheetClose()">
      <div class="studio-ads-sheet-panel" role="dialog" aria-modal="true" aria-labelledby="studio-desk-sheet-title" dir="${adsStudioIsAr() ? 'rtl' : 'ltr'}">
        <h2 id="studio-desk-sheet-title" class="studio-ads-sheet-title">${studioEsc(title)}</h2>
        ${name}
        ${body}
        <p class="studio-ads-sheet-error" role="alert" data-testid="studio-desk-sheet-error" hidden></p>
        <div class="studio-ads-sheet-actions">
          <button type="button" class="studio-v2-action" data-testid="studio-desk-sheet-cancel" data-sheet-focus="1" onclick="studioDeskSheetClose()">${studioEsc(adsStudioText('Cancel', 'إلغاء'))}</button>
          <button type="button" class="studio-v2-action is-primary${danger ? ' studio-ads-danger' : ''}" data-testid="studio-desk-sheet-confirm" onclick="studioDeskSheetConfirm()">${studioEsc(confirmLabel)}</button>
        </div>
      </div>
    </div>`;
}

function studioDeskSheetOpen(kind, id, opener = null) {
  if (typeof document === 'undefined' || !document.body || !['approve', 'settle', 'override'].includes(kind)) return false;
  const request = findVisibleAdsStudioCampaign(id);
  if (!request) return false;
  if (kind === 'override' && !studioDeskIsAdmin()) return false;
  if (kind !== 'approve' && studioDeskOwnRequest(request)) return false;  // another team member settles it
  const holder = document.createElement('div');
  holder.innerHTML = renderStudioDeskSheet(kind, request).trim();
  const el = holder.firstElementChild;
  if (!el) return false;
  const previous = _studioDesk.sheet.el;
  // Approve: the version the reviewer read (the decision box's first draw, else this one) is the one
  // approved; a newer one installed while the sheet is open is refused, never charged unseen.
  const version = kind === 'approve' ? (Number(studioDeskDecision(request.id).version) || Number(request._lastModified) || 0) : 0;
  Object.assign(_studioDesk.sheet, { kind, id: String(request.id), el, opener: opener || _studioDesk.sheet.opener, version });
  el.addEventListener('keydown', event => {
    if (event.key === 'Escape') {
      event.preventDefault();
      if (_studioDesk.sheet.el === el) studioDeskSheetClose();
    }
  });
  if (previous && previous.isConnected) previous.replaceWith(el);
  else document.body.appendChild(el);
  if (typeof IconQueue !== 'undefined' && IconQueue && typeof IconQueue.schedule === 'function') IconQueue.schedule(el);
  const focus = el.querySelector(kind === 'approve' ? '[data-sheet-focus]' : '#studio-desk-refund');
  try { if (focus) focus.focus(); } catch (_) {}
  return true;
}

function studioDeskSheetClose() {
  const { el, opener } = _studioDesk.sheet;
  Object.assign(_studioDesk.sheet, { kind: '', id: '', el: null, opener: null, version: 0 });
  if (el && el.isConnected) el.remove();
  try { if (opener && opener.isConnected && typeof opener.focus === 'function') opener.focus(); } catch (_) {}
}

function studioDeskSheetBusy(el, busy, errorText = '') {
  if (!el) return;
  const confirm = el.querySelector('[data-testid="studio-desk-sheet-confirm"]');
  if (confirm) {
    confirm.disabled = !!busy;
    if (busy) confirm.setAttribute('aria-busy', 'true'); else confirm.removeAttribute('aria-busy');
  }
  const error = el.querySelector('.studio-ads-sheet-error');
  if (error) {
    error.textContent = errorText;
    error.hidden = !errorText;
  }
}

function studioDeskSheetConfirm() {
  const { el, kind, id, version } = _studioDesk.sheet;
  if (!el || !el.isConnected || !id) return null;
  let operation;
  if (kind === 'approve') {
    operation = studioDeskDecide(id, 'Approved', null, true, version);
  } else {
    const refundBox = el.querySelector('#studio-desk-refund');
    const raw = refundBox ? refundBox.value : studioDeskSettleEntry(id).refund;
    const refund = studioParseAmount(raw);
    const reasonBox = el.querySelector('#studio-desk-override-reason');
    const reason = String(reasonBox ? reasonBox.value : studioDeskSettleEntry(id).reason).trim();
    let problem = '';
    const request = findVisibleAdsStudioCampaign(id);
    const numbers = request ? studioDeskSettleNumbers(request) : { paid: 0, cap: null };
    if (!Number.isSafeInteger(refund)) problem = adsStudioText('Enter the amount to return as a number (0 closes the ad without a return).', 'أدخل المبلغ المعاد رقماً (0 يغلق الإعلان دون إعادة).');
    else if (refund > numbers.paid) problem = adsStudioText(`The return cannot be above what was paid (${studioUsd(numbers.paid)}).`, `لا يمكن أن يزيد المبلغ المعاد عن المدفوع (${studioUsd(numbers.paid)}).`);
    else if (kind === 'settle' && numbers.cap !== null && refund > numbers.cap) problem = adsStudioText(`The return cannot be above ${studioUsd(numbers.cap)} (paid minus Meta spend). An admin may override with a reason.`, `لا يمكن أن يزيد المبلغ المعاد عن ${studioUsd(numbers.cap)} (المدفوع ناقص صرف ميتا). يمكن للمدير التجاوز مع كتابة السبب.`);
    else if (kind === 'override' && (reason.length < STUDIO_DESK_OVERRIDE_REASON[0] || reason.length > STUDIO_DESK_OVERRIDE_REASON[1])) problem = adsStudioText('Write why the rules are lifted (10 to 300 characters).', 'اكتب سبب تجاوز القواعد (من 10 إلى 300 حرف).');
    else if (!studioDeskServer()) problem = adsStudioText('This moves wallet money, which needs the connection to Albayan.', 'هذا الإجراء يحرّك أموال المحفظة، ويحتاج الاتصال بالبيان.');
    if (problem) { studioDeskSheetBusy(el, false, problem); return null; }
    operation = studioDeskSettleRun(kind, id, refund, reason);
  }
  studioDeskSheetBusy(el, true);
  operation.then(outcome => {
    const open = _studioDesk.sheet.el === el && el.isConnected;
    if (!outcome || !outcome.ok) {
      const text = (outcome && outcome.text) || adsStudioText('The action could not be completed. Nothing changed in the balance.', 'تعذّر إتمام العملية. لم يتغير شيء في الرصيد.');
      if (open) studioDeskSheetBusy(el, false, text);
      else studioDeskNotify(false, adsStudioText('Not done', 'لم يتم'), text);
      return;
    }
    if (outcome.pending) { studioDeskSheetBusy(el, false); return; }
    if (_studioDesk.sheet.el === el) studioDeskSheetClose();
  });
  return operation;
}

// ------------------------------------------------------------------ tickets, health, more

function renderStudioDeskTickets() {
  if (typeof renderStudioStaffTicketsClassic !== 'function') {
    return renderStudioDeskEmpty('ticket', adsStudioText('Tickets are not available in this build.', 'التذاكر غير متاحة في هذه النسخة.'), '', 'studio-desk-tickets-missing');
  }
  const html = renderStudioStaffTicketsClassic();
  return html || renderStudioDeskEmpty('ticket', adsStudioText('Tickets need the connection to Albayan.', 'التذاكر تحتاج الاتصال بالبيان.'), '', 'studio-desk-tickets-offline');
}

function renderStudioDeskPulseCard() {
  const pulse = _studioDesk.pulse.value;
  const cell = (key, label, value, testId) => `<div class="studio-desk-pulse-cell" data-testid="${testId}" data-count="${Number(value) || 0}"><span class="studio-desk-pulse-value">${studioEsc(String(Number(value) || 0))}</span><span class="studio-desk-pulse-label">${studioEsc(label)}</span></div>`;
  const cells = pulse ? [
    cell('waitingReview', adsStudioText('Waiting for review', 'بانتظار المراجعة'), pulse.waitingReview, 'studio-desk-pulse-review'),
    cell('stopRequests', adsStudioText('Stop requests', 'طلبات الإيقاف'), pulse.stopRequests, 'studio-desk-pulse-stops'),
    cell('openTickets', adsStudioText('Tickets for the team', 'تذاكر للفريق'), pulse.openTickets, 'studio-desk-pulse-tickets'),
    cell('alerts', adsStudioText('Open alerts', 'تنبيهات مفتوحة'), pulse.alerts, 'studio-desk-pulse-alerts'),
    pulse.paymentsWaiting === null ? '' : cell('paymentsWaiting', adsStudioText('Payments waiting', 'مدفوعات بانتظار التأكيد'), pulse.paymentsWaiting, 'studio-desk-pulse-payments')
  ].join('') : `<p class="studio-desk-note">${studioEsc(adsStudioText('Reading the desk counters…', 'نقرأ عدّادات المكتب…'))}</p>`;
  return `
          <section class="studio-desk-box studio-desk-pulse" data-testid="studio-desk-pulse" aria-labelledby="studio-desk-pulse-title">
            <h3 id="studio-desk-pulse-title" class="studio-desk-h3">${studioEsc(adsStudioText('Desk pulse', 'نبض المكتب'))}</h3>
            <div class="studio-desk-pulse-grid">${cells}</div>
            <p class="studio-desk-note">${studioEsc(adsStudioText('Refreshed every 20 seconds while this page is open.', 'يتحدث كل 20 ثانية ما دامت هذه الصفحة مفتوحة.'))}</p>
          </section>`;
}

function renderStudioDeskHealth() {
  const pulse = renderStudioDeskPulseCard();
  if (!studioDeskIsAdmin()) {
    return pulse + `<p class="studio-desk-note" data-testid="studio-desk-health-reviewer">${studioEsc(adsStudioText('The Meta checks, alerts and diagnostics are admin tools.', 'فحوص ميتا والتنبيهات والتشخيص أدوات للمدير.'))}</p>`;
  }
  const alerts = `<div class="studio-desk-actions"><button type="button" class="studio-v2-action" data-testid="studio-desk-to-alerts" onclick="studioDeskGo('more', 'alerts')">${studioDeskIcon('bell-ring')}<span>${studioEsc(adsStudioText('Alerts list', 'قائمة التنبيهات'))}</span></button><button type="button" class="studio-v2-action" data-testid="studio-desk-to-diagnostics" onclick="studioDeskGo('more', 'diagnostics')">${studioDeskIcon('activity')}<span>${studioEsc(adsStudioText('Diagnostics', 'التشخيص'))}</span></button></div>`;
  return pulse + alerts + `<div class="studio-desk-classic">${typeof renderStudioHealthSection === 'function' ? renderStudioHealthSection() : ''}</div>`;
}

function studioDeskSoundOn() {
  try { return window.localStorage.getItem(STUDIO_DESK_SOUND_KEY + studioDeskUserId()) === 'on'; } catch (_) { return false; }
}

function studioDeskToggleSound() {
  const next = !studioDeskSoundOn();
  try {
    if (next) window.localStorage.setItem(STUDIO_DESK_SOUND_KEY + studioDeskUserId(), 'on');
    else window.localStorage.removeItem(STUDIO_DESK_SOUND_KEY + studioDeskUserId());
  } catch (_) { /* a private window: the switch does not stick */ }
  if (next) studioDeskPlaySound();  // a user gesture: the browser allows the sound now
  studioV2Rerender();
}

function renderStudioDeskSoundRow() {
  const on = studioDeskSoundOn();
  return `
          <div class="studio-v2-list studio-desk-sound" data-testid="studio-desk-sound">
            <button type="button" class="studio-v2-row" data-testid="studio-desk-sound-toggle" aria-pressed="${on ? 'true' : 'false'}" onclick="studioDeskToggleSound()">
              ${studioDeskIcon(on ? 'volume-2' : 'volume-x')}
              <span class="studio-v2-row-label">${studioEsc(adsStudioText('Sound for a new stop request', 'صوت عند طلب إيقاف جديد'))}</span>
              <span class="studio-v2-row-value">${studioEsc(on ? adsStudioText('On', 'مفعّل') : adsStudioText('Off', 'متوقف'))}</span>
            </button>
          </div>`;
}

function renderStudioDeskMore(route) {
  const admin = typeof renderStudioAdminMore === 'function' ? renderStudioAdminMore(route) : '';
  const sub = !!(route && route.id) && studioDeskIsAdmin();  // an admin sub-page (payments, alerts, a setting) stands alone
  return admin + (sub ? '' : renderStudioDeskSoundRow() + renderStudioV2Basics());
}

// ------------------------------------------------------------------ the staff pulse (P3-17)

// The pulse's numbers. openTickets includes the urgent ticket every open stop request opens
// (studio_stop.create_stop_ticket); stopTicketsOpen is that overlap (stop tickets still open), so
// the badge and the title count one stop request once: openTickets + the stop requests whose ticket
// was answered (or resolved by hand) but whose ad is not stopped yet (studioDeskStopsNotTicketed); the
// staff Active ticket list keeps such a ticket (studio_support list_tickets_page, stopOpen) so the badge
// always leads to something on screen.
function studioDeskCleanPulse(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const whole = value => (Number.isSafeInteger(value) && value >= 0 ? value : 0);
  const clean = {
    waitingReview: whole(raw.waitingReview),
    stopRequests: whole(raw.stopRequests),
    openTickets: whole(raw.openTickets),
    stopTicketsOpen: whole(raw.stopTicketsOpen),
    alerts: whole(raw.alerts),
    paymentsWaiting: Number.isSafeInteger(raw.paymentsWaiting) ? whole(raw.paymentsWaiting) : null
  };
  // The server's length of the desk's Settle list (studio_stop.launch_and_settle_counts), only when it sends one.
  if (Number.isSafeInteger(raw.toSettle) && raw.toSettle >= 0) clean.toSettle = raw.toSettle;
  return clean;
}

// The Settle badge. The desk's own Settle list counts a desk-linked ad as ended only once this desk has
// read its Meta answer (GET …/results), and only Launch and Settle start those reads: on Requests or
// Tickets an ad that ended in Meta was missing from the badge. The pulse's toSettle is the server's
// length of that same list (the same results rows, worked out at most a minute ago), so the badge takes
// it, never below the list itself; while every Meta answer the list needs was read lately, the list is
// exact and is the count (a settlement made here shows at once, before the server's next count).
function studioDeskSettleCount(pulse) {
  const ended = studioDeskEndedList().length;
  if (!pulse || !Number.isSafeInteger(pulse.toSettle)) return ended;
  const now = Date.now();
  const fresh = item => {
    const entry = _studioDesk.results.get(String(item.id));
    return !!entry && entry.state === 'done' && now - entry.at < STUDIO_DESK_RESULTS_TTL_MS;
  };
  const allRead = studioDeskApproved().every(item => String(item.settleBasis || '').trim() || !studioDeskWasLinked(item) || fresh(item));
  return allRead ? ended : Math.max(ended, pulse.toSettle);
}

function studioDeskStopsNotTicketed(pulse) {
  return pulse ? Math.max(0, pulse.stopRequests - (pulse.stopTicketsOpen || 0)) : 0;
}

function studioDeskPulseStart() {
  if (_studioDesk.pulse.watching || !studioDeskServer()) return;
  _studioDesk.pulse.watching = true;
  studioPulseWatch('desk', { path: '/api/studio/staff/pulse', field: 'updatedAt', intervalMs: STUDIO_DESK_PULSE_MS, onChange: (_value, reply) => studioDeskOnPulse(reply) });
  studioDeskPulseRefresh();  // the watch reports changes only: the first numbers come from this read
}

function studioDeskPulseStop() {
  if (!_studioDesk.pulse.watching) return;
  _studioDesk.pulse.watching = false;
  studioPulseStop('desk');
  studioDeskTitle(0);
}

function studioDeskPulseRefresh() {
  if (!studioDeskServer()) return null;
  const uid = studioDeskUserId();
  return studioApi('/api/studio/staff/pulse', { method: 'GET' }).then(reply => { if (uid === studioDeskUserId()) studioDeskOnPulse(reply); }).catch(() => {});
}

function studioDeskOnPulse(reply) {
  if (!studioDeskOnScreen()) { studioDeskPulseStop(); return; }
  const clean = studioDeskCleanPulse(reply);
  if (!clean) return;
  const previous = _studioDesk.pulse.value;
  _studioDesk.pulse.value = clean;
  _studioDesk.pulse.at = Date.now();
  if (previous && clean.stopRequests > previous.stopRequests) studioDeskPlaySound();
  studioDeskPaintBadges();
  studioDeskTitle(studioDeskTitleCount(clean));
  // A section that draws the counters (health) or the queues follows the new numbers.
  if (!previous || JSON.stringify(previous) !== JSON.stringify(clean)) studioDeskRedraw();
}

function studioDeskTitleCount(pulse) {
  return pulse ? pulse.waitingReview + pulse.openTickets + studioDeskStopsNotTicketed(pulse) + (pulse.paymentsWaiting || 0) : 0;
}

// The document title carries the count of items waiting for the team while the desk is open.
function studioDeskTitle(count) {
  if (typeof document === 'undefined') return;
  try {
    const current = String(document.title || '');
    const base = current.replace(/^\(\d+\+?\)\s/, '');
    if (_studioDesk.pulse.baseTitle !== base) _studioDesk.pulse.baseTitle = base;
    const next = count > 0 ? `(${count > 99 ? '99+' : count}) ${base}` : base;
    if (next !== current) document.title = next;
    _studioDesk.pulse.shownCount = count;
  } catch (_) {}
}

function studioDeskBadgeCounts() {
  const pulse = _studioDesk.pulse.value;
  return {
    requests: pulse ? pulse.waitingReview : 0,
    launch: studioDeskLaunchQueue().length,
    settle: studioDeskSettleCount(pulse),
    tickets: pulse ? pulse.openTickets + studioDeskStopsNotTicketed(pulse) : 0,
    health: pulse ? pulse.alerts : 0,
    more: pulse && pulse.paymentsWaiting ? pulse.paymentsWaiting : 0
  };
}

function studioDeskPaintBadges() {
  if (typeof document === 'undefined' || typeof document.querySelector !== 'function') return;
  const counts = studioDeskBadgeCounts();
  const urgent = _studioDesk.pulse.value ? _studioDesk.pulse.value.stopRequests : 0;
  for (const section of STUDIO_DESK_SECTIONS) {
    const button = document.querySelector(`[data-testid="studio-staffnav-${section}"]`);
    if (!button) continue;
    let badge = button.querySelector('.studio-desk-badge');
    const count = counts[section] || 0;
    if (!count) { if (badge) badge.remove(); continue; }
    if (!badge) {
      badge = document.createElement('span');
      badge.className = 'studio-desk-badge';
      badge.setAttribute('data-testid', `studio-desk-badge-${section}`);
      badge.setAttribute('aria-hidden', 'true');
      button.appendChild(badge);
    }
    badge.textContent = count > 99 ? '99+' : String(count);
    badge.setAttribute('data-count', String(count));
    badge.classList.toggle('is-urgent', section === 'tickets' && urgent > 0);
  }
}

// After every draw of the desk: the badges (the nav is redrawn with the screen) and the settle countdowns.
function studioDeskAfterDraw(section) {
  if (typeof setTimeout !== 'function') return;
  if (!_studioDesk.paintTimer) {
    _studioDesk.paintTimer = setTimeout(() => {
      _studioDesk.paintTimer = null;
      if (studioDeskOnScreen()) { studioDeskPaintBadges(); studioDeskTitle(studioDeskTitleCount(_studioDesk.pulse.value)); }
    }, 0);
  }
  if (_studioDesk.countdownTimer) { clearTimeout(_studioDesk.countdownTimer); _studioDesk.countdownTimer = null; }
  if (section === 'settle') {
    _studioDesk.countdownTimer = setTimeout(() => {
      _studioDesk.countdownTimer = null;
      if (studioDeskOnScreen()) studioV2Rerender();
    }, STUDIO_DESK_COUNTDOWN_MS);
  }
}

// A short generated sound (no file) and a vibration where supported: a new stop request arrived.
function studioDeskPlaySound() {
  if (!studioDeskSoundOn()) return;
  try {
    const Context = window.AudioContext || window.webkitAudioContext;
    if (Context) {
      const context = _studioDesk.audio || (_studioDesk.audio = new Context());
      if (context.state === 'suspended' && typeof context.resume === 'function') context.resume().catch(() => {});
      const at = context.currentTime;
      [[880, 0], [1175, 0.18]].forEach(([frequency, offset]) => {
        const oscillator = context.createOscillator();
        const gain = context.createGain();
        oscillator.type = 'sine';
        oscillator.frequency.value = frequency;
        gain.gain.setValueAtTime(0.0001, at + offset);
        gain.gain.exponentialRampToValueAtTime(0.2, at + offset + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.0001, at + offset + 0.16);
        oscillator.connect(gain).connect(context.destination);
        oscillator.start(at + offset);
        oscillator.stop(at + offset + 0.18);
      });
    }
  } catch (_) { /* no audio here */ }
  try { if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') navigator.vibrate([120, 80, 120]); } catch (_) {}
}

// ------------------------------------------------------------------ the section (called by the loader)

function renderStudioDeskDenied() {
  return renderStudioDeskEmpty('lock', adsStudioText('The Team desk is for the Albayan team.', 'مكتب الفريق لفريق البيان.'), '', 'studio-desk-denied');
}

function renderStudioDeskSection(section, route) {
  if (!studioDeskCan()) return renderStudioDeskDenied();
  studioDeskScope();
  const key = STUDIO_DESK_SECTIONS.includes(String(section || '')) ? String(section) : 'requests';
  studioDeskPulseStart();
  studioDeskAfterDraw(key);
  let body = '';
  try {
    if (key === 'launch') body = renderStudioDeskLaunch(route);
    else if (key === 'settle') body = renderStudioDeskSettle(route);
    else if (key === 'tickets') body = renderStudioDeskTickets(route);
    else if (key === 'health') body = renderStudioDeskHealth(route);
    else if (key === 'more') body = renderStudioDeskMore(route);
    else body = renderStudioDeskRequests(route);
  } catch (error) {
    try { console.warn('[studio desk] the section could not be drawn:', error); } catch (_) {}
    body = renderStudioDeskEmpty('triangle-alert', adsStudioText('This section could not be drawn. Refresh the page.', 'تعذّر رسم هذا القسم. حدّث الصفحة.'), '', 'studio-desk-broken');
  }
  // The classic link and unlink sheets (15c) draw nothing unless one is open.
  const sheets = (typeof renderAdsStudioLinkSheet === 'function' ? renderAdsStudioLinkSheet() : '') + (typeof renderAdsStudioUnlinkSheet === 'function' ? renderAdsStudioUnlinkSheet() : '');
  return `
        <div class="studio-desk" data-testid="studio-desk" data-section="${studioEsc(key)}">${body}
        </div>${sheets}`;
}
