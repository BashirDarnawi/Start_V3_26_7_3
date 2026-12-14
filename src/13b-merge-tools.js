// ==========================================
// MERGE TOOLS — one real page, one real ad
// ==========================================
// The Meta import leaves two kinds of doubles behind, and both were previously
// dead ends: showPageDuplicates could only LIST repeated pages, and an imported
// draft that described an ad the staff had already recorded by hand could only
// be completed a second time or thrown away.
//
//  1. PAGE: the row someone typed by hand before the import existed, beside the
//     row the Meta sync created. Only the Meta row carries metaPageId, which is
//     the identity the server writes to, so the hand-made row is always the one
//     that gives up its ads and goes. The opposite direction would strand every
//     future imported ad on a fresh page row and re-create the duplicate
//     immediately (server/meta_ads.py only re-points an imported ad at its own
//     Meta-derived page, and _ensure_import_page only looks at live pages).
//
//  2. AD: the ad the staff recorded with the customer's money, beside the empty
//     draft the importer created for the same Meta ad. Combining them is really
//     a RE-LINK: the Meta identity moves onto the record that holds the money,
//     and the empty draft is removed.
//
// Neither flow moves money. Both are built only out of writes the server
// already accepts on their own: ad.pageId is an ordinary relationship field,
// and the Meta link travels through the existing transactional
// /api/meta-ads/ads/{id}/unlink + /link endpoints, which are the only writers
// allowed to move a metaAdId. Nothing here PATCHes a server-controlled meta*
// field, so no new backend surface is required.
//
// Both flows are also re-runnable on purpose. They do the harmless work first
// and remove the losing record LAST, so a connection that drops halfway leaves
// a visibly unfinished merge that finishes correctly when repeated — never a
// half-deleted one.

// Guards the two dialogs against a double submit (and against a second merge
// starting while the first is still writing).
let _mergeToolsBusy = '';
let _pageMergeReturnFocus = null;
let _adMergeReturnFocus = null;
let _mergeAllReturnFocus = null;

function isMergeToolsAdmin() {
  return typeof isCurrentUserAdmin === 'function' && isCurrentUserAdmin();
}

function getPageMetaIdValue(page) {
  return String(page?.metaPageId || '').trim();
}

// ------------------------------------------------------------------
// 1. Merge a hand-made page into the Meta page with the same name
// ------------------------------------------------------------------

// Same grouping key the duplicate finder and the category picker already use
// (Arabic hamza/ة/ى folding, tashkeel stripped, digits folded, spaces
// collapsed), so "حج وعمرة" and "حج وعمره" land in one group here too.
function findPageMergeGroups(pages = getPagesVisibleToCurrentUser()) {
  const active = getVisibleRecords(Array.isArray(pages) ? pages : [])
    .filter(page => page && !page._deleted && page.id);
  const groups = new Map();
  for (const page of active) {
    const key = pageCategoryKey(page.name);
    if (!key) continue;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(page);
  }
  const mergeable = [];
  for (const group of groups.values()) {
    const metaPages = group.filter(page => getPageMetaIdValue(page));
    const manualPages = group.filter(page => !getPageMetaIdValue(page));
    // Exactly one Meta row is the only unambiguous case. Two Meta rows for one
    // name is a different problem (two real Facebook pages, or a server-side
    // import bug) and must not be guessed at here.
    if (metaPages.length !== 1 || manualPages.length === 0) continue;
    mergeable.push({ keepPage: metaPages[0], manualPages });
  }
  return mergeable.sort((a, b) => String(a.keepPage?.name || '').localeCompare(String(b.keepPage?.name || '')));
}

function countPageMergeGroups() {
  return isMergeToolsAdmin() ? findPageMergeGroups().length : 0;
}

// Everything the dialog needs, plus the single reason a merge is refused.
// Recomputed immediately before the write so a dialog left open on a stale
// screen cannot merge something that changed underneath it.
function getPageMergePlan(keepPageId, losePageId) {
  const isAr = state.language === 'ar';
  const pages = getVisibleRecords(state.pages);
  const keepPage = pages.find(page => String(page.id) === String(keepPageId || '')) || null;
  const losePage = pages.find(page => String(page.id) === String(losePageId || '')) || null;
  const plan = { keepPage, losePage, ads: [], blocked: '' };
  if (!keepPage || !losePage) {
    plan.blocked = isAr ? 'إحدى الصفحتين لم تعد موجودة. حدّث الصفحة وحاول مرة أخرى.' : 'One of the two pages no longer exists. Refresh and try again.';
    return plan;
  }
  if (String(keepPage.id) === String(losePage.id)) {
    plan.blocked = isAr ? 'اختر صفحتين مختلفتين.' : 'Choose two different pages.';
    return plan;
  }
  if (!getPageMetaIdValue(keepPage)) {
    plan.blocked = isAr ? 'الصفحة الباقية يجب أن تكون صفحة Meta.' : 'The surviving page must be the Meta page.';
    return plan;
  }
  if (getPageMetaIdValue(losePage)) {
    plan.blocked = isAr ? 'لا يمكن دمج صفحة Meta في صفحة أخرى. تُدمج الصفحة اليدوية فقط.' : 'A Meta page cannot be merged away. Only the hand-made page is merged.';
    return plan;
  }
  if (pageCategoryKey(keepPage.name) !== pageCategoryKey(losePage.name)) {
    plan.blocked = isAr ? 'الصفحتان ليس لهما نفس الاسم.' : 'The two pages do not share the same name.';
    return plan;
  }
  plan.ads = getAdsForPage(losePage.id);
  return plan;
}

function closePageMergeDialog(restoreFocus = true) {
  document.getElementById('page-merge-dialog')?.remove();
  const target = _pageMergeReturnFocus?.isConnected === false ? null : _pageMergeReturnFocus;
  _pageMergeReturnFocus = null;
  if (restoreFocus && target?.focus) target.focus();
}

function showPageMergeDialog(keepPageId, losePageId, triggerButton) {
  const isAr = state.language === 'ar';
  if (!isMergeToolsAdmin()) {
    showNotification(isAr ? 'تم رفض الوصول' : 'Access Denied', isAr ? 'دمج الصفحات متاح للمدير فقط.' : 'Only an administrator can merge pages.', 'error');
    return;
  }
  const plan = getPageMergePlan(keepPageId, losePageId);
  if (plan.blocked) {
    showNotification(isAr ? 'تعذّر الدمج' : 'Cannot merge', plan.blocked, 'warning');
    return;
  }
  closePageMergeDialog(false);
  _pageMergeReturnFocus = triggerButton || document.activeElement;

  const adCount = plan.ads.length;
  const keepAdCount = getAdsForPage(plan.keepPage.id).length;
  const customersById = new Map((state.customers || []).map(customer => [String(customer.id), customer]));
  const describeOwners = page => getPageCustomerIds(page)
    .map(id => customersById.get(String(id))?.name || '')
    .filter(Boolean).join(', ');
  const loseOwners = describeOwners(plan.losePage);
  const keepOwners = describeOwners(plan.keepPage);
  const movedOwners = getPageCustomerIds(plan.losePage)
    .map(String)
    .filter(id => !getPageCustomerIds(plan.keepPage).map(String).includes(id));

  const dialog = document.createElement('div');
  dialog.id = 'page-merge-dialog';
  dialog.className = 'mobile-dialog-overlay fixed inset-0 z-[95] flex items-center justify-center p-2 sm:p-4 bg-slate-900/60 backdrop-blur-sm animate-fade-in';
  dialog.setAttribute('role', 'dialog');
  dialog.setAttribute('aria-modal', 'true');
  dialog.setAttribute('aria-labelledby', 'page-merge-dialog-title');
  dialog.setAttribute('dir', isAr ? 'rtl' : 'ltr');
  dialog.tabIndex = -1;
  dialog.innerHTML = `
    <div class="glass-panel w-full max-w-2xl max-h-[90dvh] overflow-hidden rounded-2xl shadow-2xl flex flex-col animate-slide-up">
      <div class="sticky top-0 z-10 bg-white dark:bg-slate-900 flex items-start justify-between gap-3 p-4 sm:p-5 border-b border-slate-200 dark:border-slate-700">
        <div class="flex items-start gap-3 min-w-0">
          <span class="w-11 h-11 rounded-xl bg-amber-100 dark:bg-amber-900/30 text-amber-700 dark:text-amber-300 flex items-center justify-center shrink-0">
            <i data-lucide="combine" class="w-6 h-6"></i>
          </span>
          <div class="min-w-0">
            <h2 id="page-merge-dialog-title" class="text-xl font-bold text-slate-800 dark:text-white break-words">${isAr ? 'دمج الصفحة القديمة في صفحة Meta' : 'Merge the old page into the Meta page'}</h2>
            <p class="text-sm text-slate-500 break-words">${isAr ? 'تنتقل كل الإعلانات إلى صفحة Meta، ولا يتغير أي مبلغ.' : 'Every ad moves to the Meta page. No money changes.'}</p>
          </div>
        </div>
        <button type="button" onclick="closePageMergeDialog()" class="min-w-11 min-h-11 rounded-xl hover:bg-slate-100 dark:hover:bg-slate-800 flex items-center justify-center flex-shrink-0" aria-label="${isAr ? 'إغلاق' : 'Close'}">
          <span class="text-2xl leading-none" aria-hidden="true">&times;</span>
        </button>
      </div>
      <div class="flex-1 min-h-0 overflow-y-auto p-4 sm:p-5 space-y-4">
        <div class="grid gap-3 md:grid-cols-2">
          <section class="rounded-xl border-2 border-rose-200 dark:border-rose-800 bg-rose-50/60 dark:bg-rose-900/10 p-3">
            <div class="text-xs font-bold uppercase tracking-wide text-rose-700 dark:text-rose-300">${isAr ? 'ستُزال' : 'Will be removed'}</div>
            <div class="mt-1 font-bold text-slate-800 dark:text-white break-words">${Security.escapeHtml(plan.losePage.name || '')}</div>
            <div class="mt-1 text-xs text-slate-600 dark:text-slate-300 break-words">
              ${Security.escapeHtml(plan.losePage.category || (isAr ? 'بدون فئة' : 'No category'))}
              ${loseOwners ? ` • ${Security.escapeHtml(loseOwners)}` : ` • ${isAr ? 'بدون مالك' : 'No owner'}`}
            </div>
            <div class="mt-2 inline-flex items-center gap-1 rounded-full bg-white/80 dark:bg-slate-900/50 px-2 py-1 text-xs font-bold text-slate-700 dark:text-slate-200">
              ${isAr ? `${adCount} إعلان سينتقل` : `${adCount} ad${adCount === 1 ? '' : 's'} will move`}
            </div>
          </section>
          <section class="rounded-xl border-2 border-emerald-300 dark:border-emerald-700 bg-emerald-50/60 dark:bg-emerald-900/10 p-3">
            <div class="text-xs font-bold uppercase tracking-wide text-emerald-700 dark:text-emerald-300">${isAr ? 'ستبقى' : 'Will be kept'}</div>
            <div class="mt-1 font-bold text-slate-800 dark:text-white break-words">${Security.escapeHtml(plan.keepPage.name || '')}</div>
            <div class="mt-1 font-mono text-[11px] text-slate-500 break-all">#${Security.escapeHtml(getPageMetaIdValue(plan.keepPage))}</div>
            <div class="mt-1 text-xs text-slate-600 dark:text-slate-300 break-words">
              ${Security.escapeHtml(plan.keepPage.category || (isAr ? 'بدون فئة' : 'No category'))}
              ${keepOwners ? ` • ${Security.escapeHtml(keepOwners)}` : ` • ${isAr ? 'بدون مالك' : 'No owner'}`}
            </div>
            <div class="mt-2 inline-flex items-center gap-1 rounded-full bg-white/80 dark:bg-slate-900/50 px-2 py-1 text-xs font-bold text-slate-700 dark:text-slate-200">
              ${isAr ? `${keepAdCount} إعلان الآن` : `${keepAdCount} ad${keepAdCount === 1 ? '' : 's'} today`}
            </div>
          </section>
        </div>

        <div class="rounded-xl border border-slate-200 dark:border-slate-700 p-3 text-sm text-slate-600 dark:text-slate-300 space-y-1">
          <div class="font-bold text-slate-800 dark:text-white">${isAr ? 'ماذا سيحدث' : 'What will happen'}</div>
          <div>• ${isAr ? `تنتقل ${adCount} إعلان إلى صفحة Meta.` : `${adCount} ad${adCount === 1 ? '' : 's'} move to the Meta page.`}</div>
          ${movedOwners.length ? `<div>• ${isAr ? 'يُضاف مالك الصفحة القديمة إلى صفحة Meta.' : 'The old page owner is added to the Meta page.'}</div>` : ''}
          <div>• ${isAr ? 'تُحذف الصفحة القديمة بعد انتقال كل إعلان.' : 'The old page is removed after every ad has moved.'}</div>
          <div>• ${isAr ? 'لا يتغير أي مبلغ أو وصل أو صورة.' : 'No amount, receipt or photo changes.'}</div>
        </div>
      </div>
      <div class="sticky bottom-0 bg-white dark:bg-slate-900 border-t border-slate-200 dark:border-slate-700 p-4 flex flex-col sm:flex-row gap-2">
        <button type="button" id="page-merge-confirm" onclick="runPageMerge('${Security.escapeHtml(String(plan.keepPage.id))}','${Security.escapeHtml(String(plan.losePage.id))}')" class="flex-1 btn-shine bg-amber-600 text-white px-4 py-3 rounded-xl font-bold hover:bg-amber-700 min-h-11">
          <i data-lucide="combine" class="w-4 h-4 inline mr-2"></i>${isAr ? 'دمج الآن' : 'Merge now'}
        </button>
        <button type="button" onclick="closePageMergeDialog()" class="flex-1 bg-slate-200 dark:bg-slate-700 px-4 py-3 rounded-xl font-bold hover:bg-slate-300 min-h-11">${isAr ? 'إلغاء' : 'Cancel'}</button>
      </div>
    </div>`;
  dialog.addEventListener('click', event => { if (event.target === dialog) closePageMergeDialog(); });
  document.body.appendChild(dialog);
  IconQueue.schedule(dialog);
  dialog.focus();
}

async function runPageMerge(keepPageId, losePageId) {
  const isAr = state.language === 'ar';
  if (!isMergeToolsAdmin()) {
    showNotification(isAr ? 'تم رفض الوصول' : 'Access Denied', isAr ? 'دمج الصفحات متاح للمدير فقط.' : 'Only an administrator can merge pages.', 'error');
    return;
  }
  if (_mergeToolsBusy) return;
  // Re-checked against live state, not against what the dialog was drawn from.
  const plan = getPageMergePlan(keepPageId, losePageId);
  if (plan.blocked) {
    showNotification(isAr ? 'تعذّر الدمج' : 'Cannot merge', plan.blocked, 'warning');
    return;
  }

  _mergeToolsBusy = 'page';
  const confirmButton = document.getElementById('page-merge-confirm');
  if (confirmButton) {
    confirmButton.disabled = true;
    confirmButton.textContent = isAr ? 'جارٍ الدمج…' : 'Merging…';
  }

  try {
    const result = await _mergeOnePageIntoMeta(keepPageId, losePageId);
    if (result.ok) {
      showNotification(
        isAr ? 'تم الدمج' : 'Merged',
        isAr
          ? `تم نقل ${result.moved} إعلان إلى «${result.keepName}» وحُذفت الصفحة القديمة.`
          : `${result.moved} ad${result.moved === 1 ? '' : 's'} moved to "${result.keepName}" and the old page was removed.`,
        'success'
      );
    } else {
      showNotification(isAr ? 'لم يكتمل الدمج' : 'Merge did not finish', result.reason, 'warning');
    }
  } catch (error) {
    showNotification(
      isAr ? 'تعذّر الدمج' : 'Merge failed',
      error?.message || (isAr ? 'حدث خطأ أثناء الدمج. أعد المحاولة.' : 'Something went wrong during the merge. Try again.'),
      'error'
    );
  } finally {
    _mergeToolsBusy = '';
    closePageMergeDialog(false);
    closePageDuplicatesDialog(false);
    render();
  }
}

// The month the server files an ad under, mirroring _record_date in
// server/operations.py: the first of startDate, date, metaStartTime, createdAt,
// _created; timestamps and full ISO times count on the Tripoli calendar.
function _mergeAdPeriod(ad) {
  for (const key of ['startDate', 'date', 'metaStartTime', 'createdAt', '_created']) {
    const value = ad?.[key];
    if (value === null || value === undefined || value === '') continue;
    let when = null;
    if (typeof value === 'number') {
      when = new Date(Math.abs(value) < 100000000000 ? value * 1000 : value);
    } else {
      const textValue = String(value).trim();
      if (textValue.length > 10 && textValue.includes('T')) {
        const parsed = new Date(/(Z|[+-]\d\d:?\d\d)$/i.test(textValue) ? textValue : `${textValue}Z`);
        if (!Number.isNaN(parsed.getTime())) when = parsed;
      }
      if (!when) {
        if (/^\d{4}-\d{2}-\d{2}/.test(textValue)) return textValue.slice(0, 7);
        continue;
      }
    }
    if (Number.isNaN(when.getTime())) continue;
    try {
      const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Tripoli', year: 'numeric', month: '2-digit' }).formatToParts(when);
      return `${parts.find(part => part.type === 'year').value}-${parts.find(part => part.type === 'month').value}`;
    } catch (_) {
      return when.toISOString().slice(0, 7);
    }
  }
  return '';
}

// The months the server has closed, or null when they cannot be read. Only a
// server can close a month, so a local-only app has none.
async function _loadClosedMergePeriods() {
  if (!isServerModeEnabled()) return new Set();
  try {
    const rows = await apiJson('/api/admin/operations/financial-periods', { method: 'GET' }, { timeoutMs: 20000 });
    return new Set((Array.isArray(rows) ? rows : [])
      .filter(row => String(row?.status || '').toLowerCase() === 'closed')
      .map(row => String(row.period || '')));
  } catch (_) {
    return null;
  }
}

// The write sequence for ONE page. Returns a plain result instead of showing a
// toast, so merging 48 pages can report once at the end instead of 48 times.
// Order is the safety property: every ad lands on the Meta page BEFORE the old
// page is removed, so an interrupted run is always safe to repeat.
// closedPeriods: the Set from _loadClosedMergePeriods (the bulk run reads it
// once); left out, it is read here.
async function _mergeOnePageIntoMeta(keepPageId, losePageId, closedPeriods) {
  const isAr = state.language === 'ar';
  const plan = getPageMergePlan(keepPageId, losePageId);
  if (plan.blocked) return { ok: false, moved: 0, total: 0, name: '', keepName: '', reason: plan.blocked };
  const name = String(plan.losePage.name || '');
  const keepName = String(plan.keepPage.name || '');
  const total = plan.ads.length;
  let moved = 0;

  // The server refuses every edit of an ad in a closed month (423), this page
  // move included, so such a merge could never finish. Check before writing
  // anything: the admin learns which ads and months block it, and no ad is
  // moved into a half-merged page.
  const closed = closedPeriods === undefined ? await _loadClosedMergePeriods() : closedPeriods;
  if (!closed) {
    return {
      ok: false, moved, total, name, keepName,
      reason: isAr
        ? `«${name}»: تعذّر التحقق من الأشهر المغلقة، فلم يتغير شيء. أعد المحاولة.`
        : `"${name}": could not check which months are closed, so nothing was changed. Try again.`
    };
  }
  const lockedAds = plan.ads.filter(ad => closed.has(_mergeAdPeriod(ad)));
  if (lockedAds.length) {
    const separator = isAr ? '، ' : ', ';
    const months = [...new Set(lockedAds.map(_mergeAdPeriod))].sort().join(separator);
    const list = lockedAds.slice(0, 5).map(ad => `${_describeMergeAdCustomer(ad, isAr)} (${_mergeAdPeriod(ad)})`).join(separator)
      + (lockedAds.length > 5 ? ' …' : '');
    return {
      ok: false, moved, total, name, keepName, lockedAds: lockedAds.length,
      reason: isAr
        ? `«${name}»: ${lockedAds.length} من ${total} إعلان في أشهر مغلقة (${months}): ${list}. لم يُنقل أي إعلان ولم تُحذف الصفحة القديمة. يجب أن يعيد المدير فتح هذه الأشهر من مركز التحكم أولاً، ثم أعد الدمج.`
        : `"${name}": ${lockedAds.length} of ${total} ads are in closed months (${months}): ${list}. No ad was moved and the old page was kept. An Admin must unlock those months in the Control Center first, then merge again.`
    };
  }

  // Carry the hand-made page's owner across FIRST. An imported page arrives
  // with no owner at all, so this is usually the only place that knowledge
  // exists: it only adds ids, is safe to repeat, and must never be lost to a
  // delete. Read from live state, not the plan's snapshot.
  const liveKeepPage = getVisibleRecords(state.pages).find(page => String(page.id) === String(plan.keepPage.id)) || plan.keepPage;
  const keepOwnerIds = getPageCustomerIds(liveKeepPage).map(String);
  const addedOwnerIds = getPageCustomerIds(plan.losePage).map(String).filter(id => !keepOwnerIds.includes(id));
  if (addedOwnerIds.length) {
    const keepExpected = Number(liveKeepPage._lastModified);
    const ownersSaved = await updateRecord(
      state.pages,
      liveKeepPage.id,
      { customerIds: [...keepOwnerIds, ...addedOwnerIds] },
      Number.isFinite(keepExpected) ? keepExpected : undefined
    );
    if (!ownersSaved) {
      return {
        ok: false, moved, total, name, keepName,
        reason: isAr
          ? `«${name}»: تعذّر نسخ مالك الصفحة إلى صفحة Meta، فلم يُنقل أي إعلان ولم تُحذف الصفحة القديمة. أعد المحاولة.`
          : `"${name}": the owner could not be copied to the Meta page, so no ad was moved and the old page was kept. Run it again.`
      };
    }
  }

  for (const ad of plan.ads) {
    const updates = { pageId: String(plan.keepPage.id) };
    // Only refresh the denormalised copy when the ad actually carries one —
    // writing it onto rows that never had it would invent a new field.
    if (String(ad.pageName || '').trim()) updates.pageName = keepName;
    const expected = Number(ad._lastModified);
    const saved = await updateRecord(state.ads, ad.id, updates, Number.isFinite(expected) ? expected : undefined);
    if (!saved) {
      return {
        ok: false, moved, total: plan.ads.length, name, keepName,
        reason: isAr
          ? `«${name}»: تم نقل ${moved} من ${plan.ads.length} إعلان. لم تُحذف الصفحة القديمة، أعد المحاولة لإكمال الباقي.`
          : `"${name}": ${moved} of ${plan.ads.length} ads moved. The old page was kept — run it again to finish the rest.`
      };
    }
    moved += 1;
  }

  // The ads were read once, before the first move, and every move waited on the server. An ad saved
  // on the old page in that time (another person's form still offered it) would be left on a deleted
  // page: missing from the Meta page's list and counts, and out of reach of any later merge. Look
  // again right before the delete, and keep the page while it still holds an ad.
  const savedMeanwhile = getAdsForPage(plan.losePage.id).length;
  if (savedMeanwhile) {
    return {
      ok: false, moved, total: plan.ads.length, name, keepName,
      reason: isAr
        ? `«${name}»: تم نقل ${moved} إعلان، لكن حُفظ ${savedMeanwhile} إعلان آخر على الصفحة القديمة أثناء الدمج، فلم تُحذف الصفحة القديمة. أعد الدمج لإكمال النقل.`
        : `"${name}": ${moved} ad${moved === 1 ? '' : 's'} moved, but ${savedMeanwhile} more ad${savedMeanwhile === 1 ? ' was' : 's were'} saved on the old page during the merge, so the old page was kept. Run the merge again to finish.`
    };
  }

  const removed = await deleteRecord(state.pages, plan.losePage.id);
  if (!removed) {
    return {
      ok: false, moved, total: plan.ads.length, name, keepName,
      reason: isAr
        ? `«${name}»: انتقلت كل الإعلانات، لكن تعذّر حذف الصفحة القديمة. احذفها يدوياً.`
        : `"${name}": every ad moved, but the old page could not be removed. Delete it by hand.`
    };
  }
  return { ok: true, moved, total: plan.ads.length, name, keepName, reason: '' };
}

// ---- Merge every duplicate in one run -----------------------------------
// 48 groups is far too many to confirm one at a time. This does the identical
// per-page work in a loop, keeps going when one page fails (one bad page must
// not block the other 47), and can be stopped between pages.

let _mergeAllStopRequested = false;

function stopAllPageMerges() {
  _mergeAllStopRequested = true;
  const button = document.getElementById('merge-all-stop');
  if (button) button.textContent = state.language === 'ar' ? 'جارٍ الإيقاف…' : 'Stopping…';
}

// Both pages have owners and they share none: two customers' pages that only share a name.
function _pageOwnersDiffer(keepOwners, loseOwners) {
  return keepOwners.length > 0 && loseOwners.length > 0 && !loseOwners.some(id => keepOwners.includes(id));
}

// Every (Meta page <- hand-made page) move that is currently possible, flattened
// out of the groups so a group holding three hand-made rows contributes three.
function buildAllPageMergeJobs() {
  const jobs = [];
  if (!isMergeToolsAdmin()) return jobs;
  // Two customers can each own a page with the same name. When both pages have owners and
  // share none, the bulk run leaves the pair alone: only the one-by-one dialog, which shows
  // both owners, may put two customers' ads under one page. jobs.differentOwners counts them.
  jobs.differentOwners = 0;
  for (const group of findPageMergeGroups()) {
    const keepOwners = getPageCustomerIds(group.keepPage).map(String);
    // An imported Meta page usually starts with no owner, and each merge copies the hand-made
    // page's owner onto it. Checking only the Meta page would pass customer A's page AND
    // customer B's page, and the run would then fold B's page into a page that had just become
    // A's. With no owner on the Meta page, compare against every other owned hand-made page in
    // the group instead: one that shares no owner with any of them is left to the one-by-one
    // dialog, and so is its counterpart, since picking which customer gets the Meta page by
    // list order would be a guess.
    const groupOwnerSets = keepOwners.length
      ? [keepOwners]
      : group.manualPages.map(page => getPageCustomerIds(page).map(String)).filter(ids => ids.length);
    for (const losePage of group.manualPages) {
      const loseOwners = getPageCustomerIds(losePage).map(String);
      if (groupOwnerSets.some(owners => _pageOwnersDiffer(owners, loseOwners))) {
        jobs.differentOwners += 1;
        continue;
      }
      jobs.push({
        keepId: String(group.keepPage.id),
        loseId: String(losePage.id),
        name: String(losePage.name || ''),
        ads: getAdsForPage(losePage.id).length
      });
    }
  }
  return jobs;
}

function closeMergeAllDialog(restoreFocus = true) {
  document.getElementById('merge-all-dialog')?.remove();
  const target = _mergeAllReturnFocus?.isConnected === false ? null : _mergeAllReturnFocus;
  _mergeAllReturnFocus = null;
  if (restoreFocus && target?.focus) target.focus();
}

function showMergeAllDialog(triggerButton) {
  const isAr = state.language === 'ar';
  if (!isMergeToolsAdmin()) {
    showNotification(isAr ? 'تم رفض الوصول' : 'Access Denied', isAr ? 'دمج الصفحات متاح للمدير فقط.' : 'Only an administrator can merge pages.', 'error');
    return;
  }
  const jobs = buildAllPageMergeJobs();
  if (!jobs.length && jobs.differentOwners) {
    showNotification(isAr ? 'ادمجها واحدة واحدة' : 'Merge these one by one',
      isAr ? `${jobs.differentOwners} صفحة لها نفس اسم صفحة Meta لكنها لعميل آخر. افتح كل واحدة وتأكد من المالك قبل الدمج.` : `${jobs.differentOwners} page(s) share a Meta page's name but belong to a different customer. Open each one and check the owner before merging.`, 'warning');
    return;
  }
  if (!jobs.length) {
    showNotification(isAr ? 'لا يوجد ما يُدمج' : 'Nothing to merge', isAr ? 'لا توجد صفحة يدوية لها صفحة Meta بنفس الاسم.' : 'No hand-made page has a Meta page of the same name.', 'success');
    return;
  }
  closeMergeAllDialog(false);
  _mergeAllReturnFocus = triggerButton || document.activeElement;
  const totalAds = jobs.reduce((sum, job) => sum + job.ads, 0);

  const dialog = document.createElement('div');
  dialog.id = 'merge-all-dialog';
  dialog.className = 'mobile-dialog-overlay fixed inset-0 z-[96] flex items-center justify-center p-2 sm:p-4 bg-slate-900/60 backdrop-blur-sm animate-fade-in';
  dialog.setAttribute('role', 'dialog');
  dialog.setAttribute('aria-modal', 'true');
  dialog.setAttribute('aria-labelledby', 'merge-all-title');
  dialog.setAttribute('dir', isAr ? 'rtl' : 'ltr');
  dialog.tabIndex = -1;
  dialog.innerHTML = `
    <div class="glass-panel w-full max-w-lg max-h-[90dvh] overflow-hidden rounded-2xl shadow-2xl flex flex-col animate-slide-up">
      <div class="p-4 sm:p-5 border-b border-slate-200 dark:border-slate-700 flex items-start gap-3">
        <span class="w-11 h-11 rounded-xl bg-amber-100 dark:bg-amber-900/30 text-amber-700 dark:text-amber-300 flex items-center justify-center shrink-0">
          <i data-lucide="layers" class="w-6 h-6"></i>
        </span>
        <div class="min-w-0">
          <h2 id="merge-all-title" class="text-xl font-bold text-slate-800 dark:text-white break-words">${isAr ? 'دمج كل الصفحات المكررة' : 'Merge every duplicate page'}</h2>
          <p class="text-sm text-slate-500 break-words">${isAr ? 'يتم تنفيذها واحدة بعد الأخرى، ويمكنك الإيقاف في أي وقت.' : 'Done one after another. You can stop at any point.'}</p>
        </div>
      </div>
      <div class="flex-1 min-h-0 overflow-y-auto p-4 sm:p-5 space-y-3">
        <div class="grid grid-cols-2 gap-3 text-center">
          <div class="rounded-xl border border-slate-200 dark:border-slate-700 p-3">
            <div class="text-2xl font-bold text-slate-800 dark:text-white">${jobs.length}</div>
            <div class="text-xs text-slate-500">${isAr ? 'صفحة قديمة ستُزال' : 'old pages removed'}</div>
          </div>
          <div class="rounded-xl border border-slate-200 dark:border-slate-700 p-3">
            <div class="text-2xl font-bold text-slate-800 dark:text-white">${totalAds}</div>
            <div class="text-xs text-slate-500">${isAr ? 'إعلان سينتقل' : 'ads will move'}</div>
          </div>
        </div>
        <div class="rounded-xl border border-slate-200 dark:border-slate-700 p-3 text-sm text-slate-600 dark:text-slate-300 space-y-1">
          <div>• ${isAr ? 'لا يتغير أي مبلغ أو وصل أو صورة.' : 'No amount, receipt or photo changes.'}</div>
          <div>• ${isAr ? 'كل صفحة تُحذف فقط بعد انتقال كل إعلاناتها.' : 'Each page is removed only after all of its ads have moved.'}</div>
          <div>• ${isAr ? 'إذا فشلت صفحة، تستمر البقية وتظهر لك قائمة بما لم يكتمل.' : 'If one page fails the rest continue, and you get a list of what did not finish.'}</div>
          ${jobs.differentOwners ? `<div data-merge-all-skipped="${jobs.differentOwners}">• ${isAr ? `${jobs.differentOwners} صفحة لعميل مختلف عن صفحة Meta بنفس الاسم: لن تُدمج هنا. ادمجها واحدة واحدة بعد التأكد من المالك.` : `${jobs.differentOwners} page(s) belong to a different customer than the Meta page of the same name: they are not merged here. Merge them one by one after checking the owner.`}</div>` : ''}
        </div>
        <div id="merge-all-progress" class="hidden rounded-xl bg-slate-50 dark:bg-slate-800/60 p-3 text-sm font-bold text-slate-700 dark:text-slate-200" role="status" aria-live="polite"></div>
        <div id="merge-all-report" class="hidden rounded-xl border border-amber-200 dark:border-amber-800 bg-amber-50 dark:bg-amber-900/20 p-3 text-xs text-amber-800 dark:text-amber-200 space-y-1 max-h-48 overflow-y-auto"></div>
      </div>
      <div class="p-4 border-t border-slate-200 dark:border-slate-700 flex flex-col sm:flex-row gap-2">
        <button type="button" id="merge-all-start" onclick="runAllPageMerges()" class="flex-1 btn-shine bg-amber-600 text-white px-4 py-3 rounded-xl font-bold hover:bg-amber-700 min-h-11">
          <i data-lucide="layers" class="w-4 h-4 inline mr-2"></i>${isAr ? `دمج الكل (${jobs.length})` : `Merge all (${jobs.length})`}
        </button>
        <button type="button" id="merge-all-stop" onclick="stopAllPageMerges()" class="hidden flex-1 bg-rose-100 text-rose-700 dark:bg-rose-900/30 dark:text-rose-200 px-4 py-3 rounded-xl font-bold min-h-11">${isAr ? 'إيقاف' : 'Stop'}</button>
        <button type="button" id="merge-all-close" onclick="closeMergeAllDialog()" class="flex-1 bg-slate-200 dark:bg-slate-700 px-4 py-3 rounded-xl font-bold hover:bg-slate-300 min-h-11">${isAr ? 'إلغاء' : 'Cancel'}</button>
      </div>
    </div>`;
  dialog.addEventListener('click', event => { if (event.target === dialog && !_mergeToolsBusy) closeMergeAllDialog(); });
  document.body.appendChild(dialog);
  IconQueue.schedule(dialog);
  dialog.focus();
}

async function runAllPageMerges() {
  const isAr = state.language === 'ar';
  if (!isMergeToolsAdmin()) {
    showNotification(isAr ? 'تم رفض الوصول' : 'Access Denied', isAr ? 'دمج الصفحات متاح للمدير فقط.' : 'Only an administrator can merge pages.', 'error');
    return;
  }
  if (_mergeToolsBusy) return;
  const jobs = buildAllPageMergeJobs();
  if (!jobs.length) {
    showNotification(isAr ? 'لا يوجد ما يُدمج' : 'Nothing to merge', isAr ? 'لا توجد صفحة يدوية لها صفحة Meta بنفس الاسم.' : 'No hand-made page has a Meta page of the same name.', 'success');
    return;
  }

  _mergeToolsBusy = 'page-all';
  _mergeAllStopRequested = false;
  const startButton = document.getElementById('merge-all-start');
  const stopButton = document.getElementById('merge-all-stop');
  const closeButton = document.getElementById('merge-all-close');
  const progress = document.getElementById('merge-all-progress');
  if (startButton) startButton.classList.add('hidden');
  if (closeButton) closeButton.classList.add('hidden');
  if (stopButton) stopButton.classList.remove('hidden');
  if (progress) progress.classList.remove('hidden');

  let done = 0;
  let movedAds = 0;
  const problems = [];
  try {
    // Read the closed months once for the whole run; unreadable means nothing is written.
    const closedPeriods = await _loadClosedMergePeriods();
    if (!closedPeriods) {
      problems.push(isAr ? 'تعذّر التحقق من الأشهر المغلقة، فلم يُدمج شيء. أعد المحاولة.' : 'Could not check which months are closed, so nothing was merged. Try again.');
    }
    // The position in the run, not the success count: after a failed page the next one must
    // not repeat its number.
    for (const [index, job] of (closedPeriods ? jobs : []).entries()) {
      if (_mergeAllStopRequested) break;
      if (progress) {
        progress.textContent = isAr
          ? `جارٍ الدمج ${index + 1} من ${jobs.length}: ${job.name}`
          : `Merging ${index + 1} of ${jobs.length}: ${job.name}`;
      }
      // The owners can change after the jobs were built (an earlier job copied an owner onto
      // the Meta page, or live sync brought another admin's edit). Check the rule again on the
      // live pages, right before this page's writes.
      const livePages = getVisibleRecords(state.pages);
      const liveKeep = livePages.find(page => String(page.id) === job.keepId);
      const liveLose = livePages.find(page => String(page.id) === job.loseId);
      if (liveKeep && liveLose && _pageOwnersDiffer(getPageCustomerIds(liveKeep).map(String), getPageCustomerIds(liveLose).map(String))) {
        problems.push(isAr
          ? `«${job.name}»: هذه الصفحة الآن لعميل مختلف عن صفحة Meta «${String(liveKeep.name || '')}»، فلم تُدمج هنا. ادمجها وحدها بعد التأكد من المالك.`
          : `"${job.name}": this page now belongs to a different customer than the Meta page "${String(liveKeep.name || '')}", so it was not merged here. Merge it on its own after checking the owner.`);
        continue;
      }
      let result;
      try {
        result = await _mergeOnePageIntoMeta(job.keepId, job.loseId, closedPeriods);
      } catch (error) {
        result = { ok: false, moved: 0, reason: `"${job.name}": ${error?.message || 'unexpected error'}` };
      }
      // One page failing must never stop the other 47 — collect and carry on.
      if (result.ok) {
        done += 1;
        movedAds += result.moved;
      } else {
        problems.push(result.reason);
      }
    }
  } finally {
    _mergeToolsBusy = '';
    _mergeAllStopRequested = false;
    if (stopButton) stopButton.classList.add('hidden');
    if (closeButton) closeButton.classList.remove('hidden');
    if (progress) {
      progress.textContent = isAr
        ? `تم دمج ${done} صفحة ونقل ${movedAds} إعلان.`
        : `Merged ${done} page${done === 1 ? '' : 's'} and moved ${movedAds} ad${movedAds === 1 ? '' : 's'}.`;
    }
    const report = document.getElementById('merge-all-report');
    if (report && problems.length) {
      report.classList.remove('hidden');
      report.innerHTML = `<div class="font-bold">${isAr ? `${problems.length} لم تكتمل:` : `${problems.length} did not finish:`}</div>`
        + problems.map(text => `<div>• ${Security.escapeHtml(String(text))}</div>`).join('');
    }
    showNotification(
      problems.length ? (isAr ? 'اكتمل الدمج جزئياً' : 'Merged with some left over') : (isAr ? 'تم دمج الكل' : 'All merged'),
      isAr
        ? `تم دمج ${done} صفحة ونقل ${movedAds} إعلان.${problems.length ? ` ${problems.length} لم تكتمل.` : ''}`
        : `Merged ${done} page${done === 1 ? '' : 's'} and moved ${movedAds} ad${movedAds === 1 ? '' : 's'}.${problems.length ? ` ${problems.length} did not finish.` : ''}`,
      problems.length ? 'warning' : 'success'
    );
    closePageDuplicatesDialog(false);
    render();
  }
}

// ------------------------------------------------------------------
// 2. Link a hand-made ad to the Meta draft that describes the same ad
// ------------------------------------------------------------------

// A row is "imported" when the automation made it, whatever its current link
// state. Used to tell the two sides of a pair apart.
function isImportedMetaAd(ad) {
  return !!ad && (
    !!String(ad.metaImportState || '').trim()
    || !!String(ad.metaImportedAt || '').trim()
    || !!String(ad.metaImportSource || '').trim()
  );
}

// Every way this ad names a page, so the two sides can be recognised as the
// same page even while the manual ad still points at the old page record and
// the draft already points at the Meta one.
function _adPageMergeKeys(ad, pagesById) {
  const keys = new Set();
  const pageId = String(ad?.pageId || '').trim();
  const page = !pageId
    ? null
    : (pagesById
      ? (pagesById.get(pageId) || null)
      : ((state.pages || []).find(item => item && !item._deleted && String(item.id) === pageId) || null));
  if (pageId) keys.add(`id:${pageId}`);
  const metaPageId = String(ad?.metaPageId || page?.metaPageId || '').trim();
  if (metaPageId) keys.add(`meta:${metaPageId}`);
  const rawName = String(page?.name || ad?.pageName || ad?.metaPageName || '').trim();
  // "Facebook Page 1234…" is the importer's stand-in, not a name. Matching on it
  // would pair two unrelated ads that are both waiting for their real name.
  if (rawName && !metaAdsIsPlaceholderPageName(rawName, metaPageId || pageId)) {
    const nameKey = pageCategoryKey(rawName);
    if (nameKey) keys.add(`name:${nameKey}`);
  }
  return keys;
}

function adsShareAPage(left, right) {
  const leftKeys = _adPageMergeKeys(left);
  if (!leftKeys.size) return false;
  for (const key of _adPageMergeKeys(right)) {
    if (leftKeys.has(key)) return true;
  }
  return false;
}

// The draft must be genuinely empty. Money on both sides is a decision a person
// has to make one receipt at a time, so it is refused rather than guessed.
function metaDraftCarriesMoney(ad) {
  if (!ad) return false;
  if ((Number(ad.amountUSD) || 0) > 0) return true;
  if (getAdLinkedReceiptIds(ad).length > 0) return true;
  if (Array.isArray(ad.topUps) && ad.topUps.length > 0) return true;
  return !!String(ad.customerId || '').trim();
}

// The ads table asks about every row, so the WHOLE pairing is resolved in one
// pass and cached for the render — never once per row. Comparing each ad with
// every other ad (and re-finding its page each time) is O(ads² × pages) and was
// measurably the wrong shape for a list this long. Cleared at the top of
// renderAdsView and after a merge, so it can never describe stale data.
let _adMergePairCache = null;

function resetAdMergePairCache() {
  _adMergePairCache = null;
}

function _buildAdMergePairIndex() {
  const pairs = new Map();
  if (!isMergeToolsAdmin() || !isServerModeEnabled()) return pairs;

  const pagesById = new Map(
    (state.pages || [])
      .filter(page => page && !page._deleted && page.id)
      .map(page => [String(page.id), page])
  );
  const manualAds = [];
  const draftAds = [];
  const keysByAdId = new Map();
  for (const ad of getVisibleRecords(state.ads)) {
    if (!ad || ad.recordType === 'receipt' || !ad.id) continue;
    const linked = !!String(ad.metaAdId || '').trim();
    const imported = isImportedMetaAd(ad);
    if (imported && linked) {
      // A draft that already grew a customer, an amount or a receipt is a real
      // ad in its own right and must never be absorbed.
      if (metaDraftCarriesMoney(ad)) continue;
      draftAds.push(ad);
    } else if (!imported && !linked) {
      manualAds.push(ad);
    } else {
      // Already linked by hand, or imported and since unlinked: neither half.
      continue;
    }
    keysByAdId.set(String(ad.id), _adPageMergeKeys(ad, pagesById));
  }
  if (!manualAds.length || !draftAds.length) return pairs;

  const draftsByKey = new Map();
  for (const draft of draftAds) {
    for (const key of keysByAdId.get(String(draft.id))) {
      if (!draftsByKey.has(key)) draftsByKey.set(key, []);
      draftsByKey.get(key).push(draft);
    }
  }

  // Several hand-made ads of the same price on one page, beside several drafts,
  // is the NORMAL shape of this problem — refusing everything that is not a
  // clean one-to-one would hide the feature exactly where it is needed. So every
  // ad keeps its full candidate list and the owner picks; only the pick itself
  // is ever written, and getAdMergePlan re-checks it.
  for (const manual of manualAds) {
    const found = new Map();
    for (const key of keysByAdId.get(String(manual.id))) {
      for (const draft of draftsByKey.get(key) || []) found.set(String(draft.id), draft);
    }
    if (!found.size) continue;
    const partners = [...found.values()];
    pairs.set(String(manual.id), { role: 'manual', ad: manual, partners });
    for (const draft of partners) {
      const entry = pairs.get(String(draft.id)) || { role: 'draft', ad: draft, partners: [] };
      entry.partners.push(manual);
      pairs.set(String(draft.id), entry);
    }
  }
  return pairs;
}

function getAdMergePartnersFor(adId) {
  const wanted = String(adId || '');
  if (!wanted) return null;
  if (!_adMergePairCache) _adMergePairCache = _buildAdMergePairIndex();
  const entry = _adMergePairCache.get(wanted) || null;
  return entry && entry.partners.length ? entry : null;
}

// One button in the ads-table Actions column, on BOTH halves of a possible pair.
// "Link" is already taken there by the ad -> Meta connection manager, so this
// says Merge/دمج like the customer flow does.
function renderAdMergeActionButton(ad, isAr) {
  const entry = getAdMergePartnersFor(ad?.id);
  if (!entry) return '';
  const count = entry.partners.length;
  const label = isAr ? 'دمج' : 'Merge';
  const title = entry.role === 'manual'
    ? (isAr ? 'دمج هذا الإعلان مع نسخته المستوردة من Meta على نفس الصفحة' : 'Merge this ad with its Meta-imported copy on the same page')
    : (isAr ? 'دمج هذه النسخة المستوردة مع الإعلان الأصلي على نفس الصفحة' : 'Merge this imported copy into the original ad on the same page');
  return `<button type="button" data-action="merge-meta-twin" data-ad-id="${Security.escapeHtml(String(ad.id))}" onclick="openAdMergePicker(this.dataset.adId, this)" class="inline-flex min-h-10 items-center justify-center gap-1 rounded-lg border border-purple-200 bg-purple-50 px-2 text-xs font-bold text-purple-700 hover:bg-purple-100 dark:border-purple-800 dark:bg-purple-900/30 dark:text-purple-200" title="${Security.escapeHtml(title)}"><i data-lucide="combine" class="h-4 w-4"></i><span>${label}${count > 1 ? ` (${count})` : ''}</span></button>`;
}

// One candidate goes straight to the confirmation. Several means the owner has
// to say which two ads are really the same ad — the app must not guess.
function openAdMergePicker(adId, triggerButton) {
  const isAr = state.language === 'ar';
  if (!isMergeToolsAdmin()) {
    showNotification(isAr ? 'تم رفض الوصول' : 'Access Denied', isAr ? 'دمج الإعلانات متاح للمدير فقط.' : 'Only an administrator can merge ads.', 'error');
    return;
  }
  const entry = getAdMergePartnersFor(adId);
  if (!entry) {
    showNotification(isAr ? 'لا يوجد ما يُدمج' : 'Nothing to merge', isAr ? 'لم يعد هناك إعلان مطابق على نفس الصفحة.' : 'There is no matching ad on the same page any more.', 'warning');
    return;
  }
  const pairFor = partner => (entry.role === 'manual'
    ? { keepId: String(entry.ad.id), draftId: String(partner.id) }
    : { keepId: String(partner.id), draftId: String(entry.ad.id) });
  if (entry.partners.length === 1) {
    const only = pairFor(entry.partners[0]);
    showAdMergeDialog(only.keepId, only.draftId, triggerButton);
    return;
  }

  closeAdMergeDialog(false);
  _adMergeReturnFocus = triggerButton || document.activeElement;
  const dialog = document.createElement('div');
  dialog.id = 'ad-merge-dialog';
  dialog.className = 'mobile-dialog-overlay fixed inset-0 z-[95] flex items-center justify-center p-2 sm:p-4 bg-slate-900/60 backdrop-blur-sm animate-fade-in';
  dialog.setAttribute('role', 'dialog');
  dialog.setAttribute('aria-modal', 'true');
  dialog.setAttribute('aria-labelledby', 'ad-merge-picker-title');
  dialog.setAttribute('dir', isAr ? 'rtl' : 'ltr');
  dialog.tabIndex = -1;
  dialog.innerHTML = `
    <div class="glass-panel w-full max-w-xl max-h-[90dvh] overflow-hidden rounded-2xl shadow-2xl flex flex-col animate-slide-up">
      <div class="sticky top-0 z-10 bg-white dark:bg-slate-900 flex items-start justify-between gap-3 p-4 sm:p-5 border-b border-slate-200 dark:border-slate-700">
        <div class="min-w-0">
          <h2 id="ad-merge-picker-title" class="text-xl font-bold text-slate-800 dark:text-white break-words">${entry.role === 'manual' ? (isAr ? 'أي نسخة Meta هي نفس هذا الإعلان؟' : 'Which Meta copy is the same ad?') : (isAr ? 'أي إعلان هو نفس هذه النسخة؟' : 'Which ad is this copy?')}</h2>
          <p class="text-sm text-slate-500 break-words">${isAr ? 'كلها على نفس الصفحة. اختر واحداً لمراجعة الدمج قبل تنفيذه.' : 'They are all on the same page. Pick one to review the merge before it runs.'}</p>
        </div>
        <button type="button" onclick="closeAdMergeDialog()" class="min-w-11 min-h-11 rounded-xl hover:bg-slate-100 dark:hover:bg-slate-800 flex items-center justify-center flex-shrink-0" aria-label="${isAr ? 'إغلاق' : 'Close'}">
          <span class="text-2xl leading-none" aria-hidden="true">&times;</span>
        </button>
      </div>
      <div class="flex-1 min-h-0 overflow-y-auto p-4 sm:p-5 space-y-2">
        ${entry.partners.map(partner => {
          const ids = pairFor(partner);
          const money = fmtUsd(partner.amountUSD);
          const when = partner.startDate ? new Date(partner.startDate) : null;
          const dateText = when && !Number.isNaN(when.getTime()) ? fmtDay(when) : '';
          return `<button type="button" onclick="showAdMergeDialog('${Security.escapeHtml(ids.keepId)}','${Security.escapeHtml(ids.draftId)}', this)" class="w-full text-start rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 p-3 hover:border-purple-300 hover:bg-purple-50 dark:hover:bg-purple-900/20">
            <div class="font-bold text-slate-800 dark:text-white break-words">${Security.escapeHtml(_describeMergeAdCustomer(partner, isAr))}</div>
            <div class="mt-0.5 text-xs text-slate-500 break-all">
              ${String(partner.metaAdId || '').trim() ? `Meta #${Security.escapeHtml(String(partner.metaAdId))}` : `${isAr ? 'المبلغ' : 'Amount'}: ${money}`}
              ${dateText ? ` • ${Security.escapeHtml(dateText)}` : ''}
            </div>
          </button>`;
        }).join('')}
      </div>
      <div class="sticky bottom-0 bg-white dark:bg-slate-900 border-t border-slate-200 dark:border-slate-700 p-4">
        <button type="button" onclick="closeAdMergeDialog()" class="w-full bg-slate-200 dark:bg-slate-700 px-4 py-3 rounded-xl font-bold hover:bg-slate-300 min-h-11">${isAr ? 'إلغاء' : 'Cancel'}</button>
      </div>
    </div>`;
  dialog.addEventListener('click', event => { if (event.target === dialog) closeAdMergeDialog(); });
  document.body.appendChild(dialog);
  IconQueue.schedule(dialog);
  dialog.focus();
}

// Re-validates an explicitly chosen pair (the dialog and the write both use it,
// so a stale dialog can never merge two ads that stopped being a pair).
function getAdMergePlan(keepAdId, draftAdId) {
  const isAr = state.language === 'ar';
  const ads = getVisibleRecords(state.ads);
  const keepAd = ads.find(item => String(item.id) === String(keepAdId || '')) || null;
  const draftAd = ads.find(item => String(item.id) === String(draftAdId || '')) || null;
  const plan = { keepAd, draftAd, metaAdId: '', blocked: '' };
  if (!keepAd || !draftAd || String(keepAd.id) === String(draftAd.id)) {
    plan.blocked = isAr ? 'أحد الإعلانين لم يعد موجوداً. حدّث الصفحة وحاول مرة أخرى.' : 'One of the two ads no longer exists. Refresh and try again.';
    return plan;
  }
  if (!isServerModeEnabled()) {
    plan.blocked = isAr ? 'الدمج يحتاج الاتصال بالخادم.' : 'Merging needs a live server connection.';
    return plan;
  }
  plan.metaAdId = String(draftAd.metaAdId || '').trim();
  if (!plan.metaAdId || !isImportedMetaAd(draftAd)) {
    plan.blocked = isAr ? 'الإعلان الثاني ليس نسخة مستوردة من Meta.' : 'The second ad is not a Meta-imported copy.';
    return plan;
  }
  if (String(keepAd.metaAdId || '').trim()) {
    plan.blocked = isAr ? 'الإعلان الأساسي مرتبط بـ Meta بالفعل. ألغِ ربطه أولاً.' : 'The main ad is already linked to Meta. Unlink it first.';
    return plan;
  }
  if (isImportedMetaAd(keepAd)) {
    plan.blocked = isAr ? 'الإعلانان كلاهما مستورد من Meta.' : 'Both ads were imported from Meta.';
    return plan;
  }
  if (metaDraftCarriesMoney(draftAd)) {
    plan.blocked = isAr
      ? 'النسخة المستوردة عليها عميل أو مبلغ أو وصل. أفرغها أو احذفها بنفسك أولاً.'
      : 'The imported copy already has a customer, an amount or a receipt. Empty or delete it yourself first.';
    return plan;
  }
  if (!adsShareAPage(keepAd, draftAd)) {
    plan.blocked = isAr ? 'الإعلانان ليسا على نفس الصفحة.' : 'The two ads are not on the same page.';
    return plan;
  }
  return plan;
}

function closeAdMergeDialog(restoreFocus = true) {
  document.getElementById('ad-merge-dialog')?.remove();
  const target = _adMergeReturnFocus?.isConnected === false ? null : _adMergeReturnFocus;
  _adMergeReturnFocus = null;
  if (restoreFocus && target?.focus) target.focus();
}

function _describeMergeAdCustomer(ad, isAr) {
  const customer = (state.customers || []).find(item => String(item.id) === String(ad?.customerId || ''));
  return String(customer?.name || ad?.customerName || ad?.metaAdName || (isAr ? 'بدون عميل' : 'No customer')).trim();
}

function showAdMergeDialog(keepAdId, draftAdId, triggerButton) {
  const isAr = state.language === 'ar';
  if (!isMergeToolsAdmin()) {
    showNotification(isAr ? 'تم رفض الوصول' : 'Access Denied', isAr ? 'دمج الإعلانات متاح للمدير فقط.' : 'Only an administrator can merge ads.', 'error');
    return;
  }
  const plan = getAdMergePlan(keepAdId, draftAdId);
  if (plan.blocked) {
    showNotification(isAr ? 'تعذّر الدمج' : 'Cannot merge', plan.blocked, 'warning');
    return;
  }
  closeAdMergeDialog(false);
  _adMergeReturnFocus = triggerButton || document.activeElement;

  const keepAmount = fmtUsd(plan.keepAd.amountUSD);
  const keepReceipts = getAdLinkedReceiptIds(plan.keepAd).length;
  const dialog = document.createElement('div');
  dialog.id = 'ad-merge-dialog';
  dialog.className = 'mobile-dialog-overlay fixed inset-0 z-[95] flex items-center justify-center p-2 sm:p-4 bg-slate-900/60 backdrop-blur-sm animate-fade-in';
  dialog.setAttribute('role', 'dialog');
  dialog.setAttribute('aria-modal', 'true');
  dialog.setAttribute('aria-labelledby', 'ad-merge-dialog-title');
  dialog.setAttribute('dir', isAr ? 'rtl' : 'ltr');
  dialog.tabIndex = -1;
  dialog.innerHTML = `
    <div class="glass-panel w-full max-w-2xl max-h-[90dvh] overflow-hidden rounded-2xl shadow-2xl flex flex-col animate-slide-up">
      <div class="sticky top-0 z-10 bg-white dark:bg-slate-900 flex items-start justify-between gap-3 p-4 sm:p-5 border-b border-slate-200 dark:border-slate-700">
        <div class="flex items-start gap-3 min-w-0">
          <span class="w-11 h-11 rounded-xl bg-purple-100 dark:bg-purple-900/30 text-purple-700 dark:text-purple-300 flex items-center justify-center shrink-0">
            <i data-lucide="combine" class="w-6 h-6"></i>
          </span>
          <div class="min-w-0">
            <h2 id="ad-merge-dialog-title" class="text-xl font-bold text-slate-800 dark:text-white break-words">${isAr ? 'دمج الإعلان مع نسخة Meta' : 'Merge this ad with its Meta copy'}</h2>
            <p class="text-sm text-slate-500 break-words">${isAr ? 'ينتقل ربط Meta إلى الإعلان الذي يحمل المال، وتُحذف النسخة الفارغة.' : 'The Meta link moves to the ad that holds the money, and the empty copy is removed.'}</p>
          </div>
        </div>
        <button type="button" onclick="closeAdMergeDialog()" class="min-w-11 min-h-11 rounded-xl hover:bg-slate-100 dark:hover:bg-slate-800 flex items-center justify-center flex-shrink-0" aria-label="${isAr ? 'إغلاق' : 'Close'}">
          <span class="text-2xl leading-none" aria-hidden="true">&times;</span>
        </button>
      </div>
      <div class="flex-1 min-h-0 overflow-y-auto p-4 sm:p-5 space-y-4">
        <div class="grid gap-3 md:grid-cols-2">
          <section class="rounded-xl border-2 border-emerald-300 dark:border-emerald-700 bg-emerald-50/60 dark:bg-emerald-900/10 p-3">
            <div class="text-xs font-bold uppercase tracking-wide text-emerald-700 dark:text-emerald-300">${isAr ? 'سيبقى' : 'Will be kept'}</div>
            <div class="mt-1 font-bold text-slate-800 dark:text-white break-words">${Security.escapeHtml(_describeMergeAdCustomer(plan.keepAd, isAr))}</div>
            <div class="mt-1 text-xs text-slate-600 dark:text-slate-300">${isAr ? 'المبلغ' : 'Amount'}: ${keepAmount}</div>
            <div class="text-xs text-slate-600 dark:text-slate-300">${isAr ? `${keepReceipts} وصل مرتبط` : `${keepReceipts} linked receipt${keepReceipts === 1 ? '' : 's'}`}</div>
            <div class="mt-2 inline-flex items-center gap-1 rounded-full bg-white/80 dark:bg-slate-900/50 px-2 py-1 text-xs font-bold text-slate-700 dark:text-slate-200">${isAr ? 'سيأخذ ربط Meta' : 'Gains the Meta link'}</div>
          </section>
          <section class="rounded-xl border-2 border-rose-200 dark:border-rose-800 bg-rose-50/60 dark:bg-rose-900/10 p-3">
            <div class="text-xs font-bold uppercase tracking-wide text-rose-700 dark:text-rose-300">${isAr ? 'ستُزال' : 'Will be removed'}</div>
            <div class="mt-1 font-bold text-slate-800 dark:text-white break-words">${Security.escapeHtml(String(plan.draftAd.metaAdName || (isAr ? 'مسودة Meta' : 'Meta draft')))}</div>
            <div class="mt-1 font-mono text-[11px] text-slate-500 break-all">Meta #${Security.escapeHtml(plan.metaAdId)}</div>
            <div class="mt-1 text-xs text-slate-600 dark:text-slate-300">${isAr ? 'بدون عميل أو مبلغ أو وصل' : 'No customer, amount or receipt'}</div>
          </section>
        </div>

        <div class="rounded-xl border border-slate-200 dark:border-slate-700 p-3 text-sm text-slate-600 dark:text-slate-300 space-y-1">
          <div class="font-bold text-slate-800 dark:text-white">${isAr ? 'ماذا سيحدث' : 'What will happen'}</div>
          <div>• ${isAr ? 'يُفك ربط Meta عن النسخة الفارغة.' : 'The empty copy releases the Meta link.'}</div>
          <div>• ${isAr ? 'يُربط الإعلان الباقي بنفس إعلان Meta ويأخذ الصورة والميزانية والمصروف.' : 'The surviving ad is linked to the same Meta ad and picks up its photo, budget and spend.'}</div>
          <div>• ${isAr ? 'تُحذف النسخة الفارغة في النهاية.' : 'The empty copy is removed last.'}</div>
          <div>• ${isAr ? 'لا يتغير أي مبلغ أو وصل أو صورة في الإعلان الباقي.' : 'No amount, receipt or photo on the surviving ad changes.'}</div>
        </div>
      </div>
      <div class="sticky bottom-0 bg-white dark:bg-slate-900 border-t border-slate-200 dark:border-slate-700 p-4 flex flex-col sm:flex-row gap-2">
        <button type="button" id="ad-merge-confirm" onclick="runAdMerge('${Security.escapeHtml(String(plan.keepAd.id))}','${Security.escapeHtml(String(plan.draftAd.id))}')" class="flex-1 btn-shine bg-purple-600 text-white px-4 py-3 rounded-xl font-bold hover:bg-purple-700 min-h-11">
          <i data-lucide="combine" class="w-4 h-4 inline mr-2"></i>${isAr ? 'دمج الآن' : 'Merge now'}
        </button>
        <button type="button" onclick="closeAdMergeDialog()" class="flex-1 bg-slate-200 dark:bg-slate-700 px-4 py-3 rounded-xl font-bold hover:bg-slate-300 min-h-11">${isAr ? 'إلغاء' : 'Cancel'}</button>
      </div>
    </div>`;
  dialog.addEventListener('click', event => { if (event.target === dialog) closeAdMergeDialog(); });
  document.body.appendChild(dialog);
  IconQueue.schedule(dialog);
  dialog.focus();
}

function _liveMergeAd(adId) {
  return (state.ads || []).find(item => item && String(item.id) === String(adId || '')) || null;
}

// A Meta link write whose answer never came back (the connection dropped, or the wait ran out) may
// still have been applied. Both link endpoints replay a repeated operation id instead of applying it
// twice, so `send` (which reuses one id) goes out once more and its answer says what happened. A
// refusal (an HTTP status) is final and never repeated. When the second try fails too, the error is
// marked mergeOutcomeUnknown: the first write may have gone through, and the caller must allow for it.
async function _sendMergeMetaWrite(send) {
  try {
    return await send();
  } catch (error) {
    if (!_isConnectionFailure(error)) throw error;
  }
  await new Promise(resolve => setTimeout(resolve, 1000));
  try {
    return await send();
  } catch (error) {
    if (error && typeof error === 'object') error.mergeOutcomeUnknown = true;
    throw error;
  }
}

async function runAdMerge(keepAdId, draftAdId) {
  const isAr = state.language === 'ar';
  if (!isMergeToolsAdmin()) {
    showNotification(isAr ? 'تم رفض الوصول' : 'Access Denied', isAr ? 'دمج الإعلانات متاح للمدير فقط.' : 'Only an administrator can merge ads.', 'error');
    return;
  }
  if (_mergeToolsBusy) return;
  const plan = getAdMergePlan(keepAdId, draftAdId);
  if (plan.blocked) {
    showNotification(isAr ? 'تعذّر الدمج' : 'Cannot merge', plan.blocked, 'warning');
    return;
  }

  _mergeToolsBusy = 'ad';
  const confirmButton = document.getElementById('ad-merge-confirm');
  if (confirmButton) {
    confirmButton.disabled = true;
    confirmButton.textContent = isAr ? 'جارٍ الدمج…' : 'Merging…';
  }

  const metaAdId = plan.metaAdId;
  const draftId = String(plan.draftAd.id);
  const keepId = String(plan.keepAd.id);
  let released = false;
  // A write's answer was lost on both tries: which ad holds the Meta link is not known.
  let outcomeUnknown = false;
  try {
    // 0. While Meta has asked Albayan to wait, the unlink below still succeeds but neither the new
    //    link nor the restore can be made: the Meta ad ended up linked to neither copy and the pair
    //    was no longer offered for a retry. Ask first; nothing is changed unless Meta is reachable.
    let metaStatus = null;
    try { metaStatus = await apiMetaAdsStatus(); } catch (_) { metaStatus = null; }
    const metaProvider = metaStatus?.providerState && typeof metaStatus.providerState === 'object' ? metaStatus.providerState : {};
    const metaWaitSeconds = Math.max(0, Number(metaProvider.retryAfterSeconds || metaStatus?.remoteBackoffSeconds) || 0);
    if (!metaStatus || metaStatus.configured !== true || metaProvider.paused === true || metaWaitSeconds > 0) {
      const minutes = Math.max(1, Math.ceil(metaWaitSeconds / 60));
      showNotification(
        isAr ? 'لم يتغير شيء' : 'Nothing was changed',
        !metaStatus
          ? (isAr ? 'تعذّر التحقق من اتصال Meta، فلم يبدأ الدمج. أعد المحاولة.' : 'The Meta connection could not be checked, so the merge did not start. Try again.')
          : metaStatus.configured !== true
            ? (isAr ? 'Meta غير متصل حالياً، فلم يبدأ الدمج.' : 'Meta is not connected right now, so the merge did not start.')
            : (isAr ? `طلبت Meta من البيان الانتظار. أعد الدمج بعد حوالي ${minutes} دقيقة.` : `Meta asked Albayan to wait. Merge again in about ${minutes} minute(s).`),
        'warning'
      );
      return;
    }

    // 1. Release the link. Meta allows one Albayan ad per Meta ad and the check
    //    ignores deleted rows, so the draft has to let go before the real ad can
    //    take over.
    //    The Meta check above waited on the network, and live sync can bring another person's save in
    //    that time (a customer or a receipt on the draft). Check the pair again here, in the same step
    //    that reads the version the server verifies: the unlink then acts on exactly the row that
    //    passed the check, or the server refuses it as changed.
    const current = getAdMergePlan(keepId, draftId);
    if (current.blocked || current.metaAdId !== metaAdId) {
      showNotification(
        isAr ? 'تعذّر الدمج' : 'Cannot merge',
        current.blocked || (isAr ? 'تغيّر الإعلان أثناء الدمج. حدّث البيانات ثم أعد المحاولة.' : 'The ad changed during the merge. Refresh and try again.'),
        'warning'
      );
      return;
    }
    const draftBefore = current.draftAd;
    // Without a known version the server cannot detect that someone else edited
    // the ad first, so refuse rather than overwrite blindly.
    if (!Number.isFinite(Number(draftBefore?._lastModified))) {
      throw new Error(isAr ? 'حدّث البيانات ثم أعد المحاولة.' : 'Refresh the data and try again.');
    }
    const unlinkVersion = Number(draftBefore._lastModified);
    const unlinkOperation = Security.generateSecureId('merge_unlink');
    let unlinked;
    try {
      unlinked = await _sendMergeMetaWrite(() => apiUnlinkMetaAd(draftId, unlinkVersion, unlinkOperation));
    } catch (error) {
      // No answer either time: the draft may already have let go, so it is put back below.
      if (error?.mergeOutcomeUnknown) {
        released = true;
        outcomeUnknown = true;
      }
      throw error;
    }
    applyValidatedServerEntityBatch([{ collection: 'ads', entity: unlinked.ad }], 'adMergeUnlink');
    released = true;

    // 2. Give the link to the ad that actually holds the money. This also pulls
    //    the Meta photo, budget, spend and schedule onto it.
    //    The unlink waited on the network too. The kept ad must still be a live, hand-made ad with no
    //    Meta link of its own, checked in the same step that reads its version, or the link would
    //    replace a link another admin has just made.
    const keepBefore = _liveMergeAd(keepId);
    if (!keepBefore || keepBefore._deleted || String(keepBefore.metaAdId || '').trim() || isImportedMetaAd(keepBefore)) {
      throw new Error(isAr ? 'تغيّر الإعلان أثناء الدمج. حدّث البيانات ثم أعد المحاولة.' : 'The ad changed during the merge. Refresh and try again.');
    }
    if (!Number.isFinite(Number(keepBefore?._lastModified))) {
      throw new Error(isAr ? 'حدّث البيانات ثم أعد المحاولة.' : 'Refresh the data and try again.');
    }
    const linkVersion = Number(keepBefore._lastModified);
    const linkOperation = Security.generateSecureId('merge_link');
    let linked;
    try {
      linked = await _sendMergeMetaWrite(() => apiLinkMetaAd(keepId, metaAdId, linkVersion, linkOperation));
    } catch (error) {
      if (error?.mergeOutcomeUnknown) outcomeUnknown = true;
      throw error;
    }
    applyValidatedServerEntityBatch([{ collection: 'ads', entity: linked.ad }], 'adMergeLink');
    released = false;

    // 3. Only now is the empty draft redundant. A draft carries no money, so
    //    removing it returns nothing and unwinds nothing. The link waited on Meta, so look at the
    //    draft again: a customer, an amount or a receipt saved on it meanwhile makes it a real ad,
    //    and it is kept for a person to review.
    const draftAfter = _liveMergeAd(draftId);
    if (draftAfter && !draftAfter._deleted && metaDraftCarriesMoney(draftAfter)) {
      showNotification(
        isAr ? 'تم الربط' : 'Linked',
        isAr
          ? 'انتقل ربط Meta بنجاح، لكن أُضيف إلى النسخة المستوردة عميل أو مبلغ أو وصل أثناء الدمج، فلم تُحذف. راجعها قبل حذفها.'
          : 'The Meta link moved successfully, but the imported copy was given a customer, an amount or a receipt during the merge, so it was kept. Review it before deleting it.',
        'warning'
      );
      return;
    }
    const removed = await deleteRecord(state.ads, draftId);
    if (!removed) {
      showNotification(
        isAr ? 'تم الربط' : 'Linked',
        isAr ? 'انتقل ربط Meta بنجاح، لكن تعذّر حذف النسخة الفارغة. احذفها يدوياً.' : 'The Meta link moved successfully, but the empty copy could not be removed. Delete it by hand.',
        'warning'
      );
      return;
    }
    showNotification(
      isAr ? 'تم الدمج' : 'Merged',
      isAr ? 'أصبح الإعلان مرتبطاً بـ Meta وحُذفت النسخة المكررة.' : 'The ad is now linked to Meta and the duplicate copy was removed.',
      'success'
    );
  } catch (error) {
    // The draft gave up its link and the real ad never took it. Put it back so
    // the pair is exactly as it was and the merge can simply be retried.
    // When an answer was lost the draft may still hold its link: putting it back then only refreshes it.
    if (released) {
      try {
        const draftNow = _liveMergeAd(draftId);
        const restoreVersion = Number(draftNow?._lastModified);
        const restoreOperation = Security.generateSecureId('merge_restore');
        const restored = await _sendMergeMetaWrite(() => apiLinkMetaAd(draftId, metaAdId, restoreVersion, restoreOperation));
        applyValidatedServerEntityBatch([{ collection: 'ads', entity: restored.ad }], 'adMergeRestore');
      } catch (restoreError) {
        // After a lost answer the link may already sit on either ad: "link it back" alone could be wrong.
        showNotification(
          isAr ? 'يحتاج انتباهك' : 'Needs your attention',
          outcomeUnknown || restoreError?.mergeOutcomeUnknown
            ? (isAr
              ? `انقطع الاتصال أثناء الدمج، فلا يُعرف بأي إعلان يرتبط إعلان Meta رقم ${metaAdId} الآن. حدّث البيانات وتحقق: إذا ظهر على الإعلان الباقي فقد تم الدمج وبقي حذف النسخة الفارغة فقط، وإذا لم يظهر على أي إعلان فاربط النسخة المستوردة به يدوياً.`
              : `The connection dropped during the merge, so it is not known which ad Meta ad ${metaAdId} is linked to now. Refresh and check: if the kept ad shows it, the merge is done and only the empty copy is left to delete; if no ad shows it, link the imported copy back to it by hand.`)
            : (isAr
              ? `لم يكتمل الدمج وبقيت النسخة المستوردة بدون ربط. اربطها يدوياً بإعلان Meta رقم ${metaAdId}.`
              : `The merge did not finish and the imported copy is left unlinked. Link it back to Meta ad ${metaAdId} by hand.`),
          'error'
        );
      }
    }
    // The link/unlink refusals are English server texts: say the known ones in the user's language
    // (a version conflict, the Meta link rules, then the shared map, e.g. a closed month).
    const raw = String(error?.message || '').trim();
    const metaText = raw && typeof metaAdsErrorMessage === 'function' ? metaAdsErrorMessage(error) : raw;
    const text = Number(error?.status) === 409 && /^conflict\b/i.test(raw)
      ? (isAr ? 'تغيّر الإعلان أثناء الدمج. حدّث البيانات ثم أعد المحاولة.' : 'The ad changed during the merge. Refresh and try again.')
      : (metaText !== raw ? metaText : _serverRefusalText(raw));
    showNotification(
      isAr ? 'تعذّر الدمج' : 'Merge failed',
      text || (isAr ? 'حدث خطأ أثناء الدمج. أعد المحاولة.' : 'Something went wrong during the merge. Try again.'),
      'error'
    );
  } finally {
    _mergeToolsBusy = '';
    resetAdMergePairCache();
    closeAdMergeDialog(false);
    render();
  }
}
