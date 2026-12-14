let _customerMergeReturnFocus = null;

function getCustomerMergeRelationshipCounts(customerId) {
  const id = String(customerId || '');
  const pages = getVisibleRecords(state.pages).filter(page => {
    if (Array.isArray(page.customerIds)) return page.customerIds.map(String).includes(id);
    return String(page.customerId || page.customer || '') === id;
  }).length;
  const receipts = getVisibleRecords(state.receipts)
    .filter(receipt => String(receipt.customerId || receipt.customer || '') === id).length;
  const ads = getVisibleRecords(state.ads)
    .filter(ad => ad.recordType !== 'receipt' && String(ad.customerId || ad.customer || '') === id).length;
  return { pages, receipts, ads, total: pages + receipts + ads };
}

function getRecommendedCustomerToKeep(customers) {
  return (Array.isArray(customers) ? customers : []).slice().sort((left, right) => {
    const rightLinks = getCustomerMergeRelationshipCounts(right?.id).total;
    const leftLinks = getCustomerMergeRelationshipCounts(left?.id).total;
    if (rightLinks !== leftLinks) return rightLinks - leftLinks;
    // On equal link counts, keep the older identity. It is more likely to be
    // the record staff and historical exports already recognize.
    const leftCreated = Number(left?._created || Date.parse(left?.joinDate || '') || Number.MAX_SAFE_INTEGER);
    const rightCreated = Number(right?._created || Date.parse(right?.joinDate || '') || Number.MAX_SAFE_INTEGER);
    if (leftCreated !== rightCreated) return leftCreated - rightCreated;
    return String(left?.id || '').localeCompare(String(right?.id || ''));
  })[0] || null;
}

// Phone keys two customers share directly: a group is transitive (A-B, B-C), so A and C may share none.
// Phone identities only, as the server merges (a shared junk "0" let the request go out, to a 409).
function customerMergeSharedKeys(a, b) {
  const keys = new Set(getCustomerPhoneEntries(a).map(entry => entry.key).filter(isCustomerPhoneIdentityKey));
  return getCustomerPhoneEntries(b).map(entry => entry.key).filter(key => keys.has(key));
}

// The current duplicate while it shares a phone with keepId, else the first that does.
function pickCustomerMergeDuplicate(group, keepId, currentId) {
  const keep = group.customers.find(customer => String(customer.id) === keepId);
  const others = group.customers.filter(customer => String(customer.id) !== keepId);
  const partners = others.filter(customer => customerMergeSharedKeys(keep, customer).length);
  return String((partners.find(customer => String(customer.id) === String(currentId || '')) || partners[0] || others[0])?.id || '');
}

function setCustomerMergePairFromGroup(groupIndex) {
  const groups = findDuplicateCustomerGroups(state.customers);
  const safeIndex = Math.max(0, Math.min(Number(groupIndex) || 0, Math.max(0, groups.length - 1)));
  const group = groups[safeIndex];
  if (!group || group.customers.length < 2) return false;
  const keep = getRecommendedCustomerToKeep(group.customers);
  state.modalData = {
    duplicateGroupIndex: safeIndex,
    keepCustomerId: String(keep?.id || ''),
    duplicateCustomerId: pickCustomerMergeDuplicate(group, String(keep?.id || '')),
    idempotencyKey: Security.generateSecureId('customer-merge')
  };
  return true;
}

function showCustomerDuplicateMerge(preferredCustomerId = '') {
  const isAr = state.language === 'ar';
  if (!isCurrentUserAdmin()) {
    showNotification(isAr ? 'تم رفض الوصول' : 'Access Denied', isAr ? 'دمج العملاء متاح للمدير فقط.' : 'Only an administrator can merge customers.', 'error');
    return;
  }
  if (!isServerModeEnabled()) {
    showNotification(
      isAr ? 'يتطلب اتصال الخادم' : 'Server connection required',
      isAr ? 'الدمج الآمن ينقل كل الروابط في معاملة واحدة، لذلك يجب الاتصال بالخادم أولاً.' : 'Safe merge moves every link in one transaction, so connect to the server first.',
      'warning'
    );
    return;
  }
  const groups = findDuplicateCustomerGroups(state.customers);
  if (groups.length === 0) {
    showNotification(isAr ? 'لا يوجد تكرار' : 'No duplicates found', isAr ? 'لا توجد أرقام هاتف مشتركة بين العملاء الحاليين.' : 'No active customers share the same normalized phone number.', 'success');
    return;
  }
  const preferred = String(preferredCustomerId || '');
  const groupIndex = preferred
    ? Math.max(0, groups.findIndex(group => group.customers.some(customer => String(customer.id) === preferred)))
    : 0;
  _customerMergeReturnFocus = document.activeElement && typeof document.activeElement.focus === 'function'
    ? document.activeElement
    : null;
  state.activeModal = 'customer-merge';
  if (!setCustomerMergePairFromGroup(groupIndex)) return;
  renderModal();
}

function selectCustomerDuplicateGroup(groupIndex) {
  if (!isCurrentUserAdmin() || state.activeModal !== 'customer-merge') return;
  if (setCustomerMergePairFromGroup(groupIndex)) renderModal();
}

// The open dialog's group, found by who is in it, not by its old position. Live sync can remove
// or reorder an earlier group while the dialog is open (another admin merges or deletes a
// customer, or edits a phone), and groups[oldIndex] is then another group or none. A customer
// is in at most one group, so the group holding the kept (or else the archived) record is the
// one on screen. The stored index is only the fallback when both left every group.
function resolveCustomerMergeGroupIndex(groups) {
  const holding = id => (id ? groups.findIndex(group => group.customers.some(customer => String(customer.id) === id)) : -1);
  const byKeep = holding(String(state.modalData?.keepCustomerId || ''));
  if (byKeep >= 0) return byKeep;
  const byDuplicate = holding(String(state.modalData?.duplicateCustomerId || ''));
  if (byDuplicate >= 0) return byDuplicate;
  return Math.max(0, Math.min(Number(state.modalData?.duplicateGroupIndex) || 0, Math.max(0, groups.length - 1)));
}

// A choice that cannot be applied re-draws the dialog, so the selects never show a pair that
// state.modalData (what Merge sends) does not hold.
function selectCustomerMergeKeep(customerId) {
  if (!isCurrentUserAdmin() || state.activeModal !== 'customer-merge') return;
  const groups = findDuplicateCustomerGroups(state.customers);
  const groupIndex = resolveCustomerMergeGroupIndex(groups);
  const group = groups[groupIndex];
  const keepId = String(customerId || '');
  if (!group || !group.customers.some(customer => String(customer.id) === keepId)) {
    renderModal();
    return;
  }
  state.modalData.duplicateGroupIndex = groupIndex;
  state.modalData.keepCustomerId = keepId;
  state.modalData.duplicateCustomerId = pickCustomerMergeDuplicate(group, keepId, state.modalData?.duplicateCustomerId);
  state.modalData.idempotencyKey = Security.generateSecureId('customer-merge');
  renderModal();
}

function selectCustomerMergeDuplicate(customerId) {
  if (!isCurrentUserAdmin() || state.activeModal !== 'customer-merge') return;
  const groups = findDuplicateCustomerGroups(state.customers);
  const groupIndex = resolveCustomerMergeGroupIndex(groups);
  const group = groups[groupIndex];
  const duplicateId = String(customerId || '');
  if (!group || duplicateId === String(state.modalData?.keepCustomerId || '') || !group.customers.some(customer => String(customer.id) === duplicateId)) {
    renderModal();
    return;
  }
  state.modalData.duplicateGroupIndex = groupIndex;
  state.modalData.duplicateCustomerId = duplicateId;
  state.modalData.idempotencyKey = Security.generateSecureId('customer-merge');
  renderModal();
}

// A detached history update, never pushed into the live ad's array (a conflict or failed
// request would leave a ghost edit in state).
function buildAdEditHistoryUpdates(oldAd, changes, editorName = state.currentUser?.name || 'Unknown', editedAt = new Date().toISOString()) {
  const editHistory = Array.isArray(oldAd?.editHistory)
    ? oldAd.editHistory.map(entry => {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return entry;
        return {
          ...entry,
          changes: Array.isArray(entry.changes)
            ? entry.changes.map(change => (
                change && typeof change === 'object' && !Array.isArray(change)
                  ? { ...change }
                  : change
              ))
            : entry.changes
        };
      })
    : [];
  const detachedChanges = Array.isArray(changes)
    ? changes
        .filter(change => change && typeof change === 'object' && !Array.isArray(change))
        .map(change => ({ ...change }))
    : [];

  if (detachedChanges.length === 0) {
    const storedCount = Number(oldAd?.editCount);
    return {
      editHistory,
      editCount: editHistory.length || (
        Number.isSafeInteger(storedCount) && storedCount > 0 ? storedCount : 0
      )
    };
  }

  editHistory.push({
    editedAt,
    editedBy: String(editorName || 'Unknown'),
    changes: detachedChanges
  });
  return {
    editHistory,
    editCount: editHistory.length,
    updatedAt: editedAt
  };
}

// Presentation only: preserve each form's fields, actions and existing title,
// while giving every shared panel the same accessible dialog shell.
function decorateAppModalPanel(panel, { kind, isEdit, isArabic } = {}) {
  if (!panel) return;
  const closeLabel = isArabic ? 'إغلاق' : 'Close';
  panel.classList.add('app-dialog-panel');
  panel.dataset.modalKind = String(kind || '');
  panel.setAttribute('role', 'dialog');
  panel.setAttribute('aria-modal', 'true');
  panel.setAttribute('dir', isArabic ? 'rtl' : 'ltr');

  let heading = panel.querySelector('h2');
  if (!heading) {
    heading = document.createElement('h2');
    const fallbackNames = {
      receipt: isArabic ? 'وصل' : 'Receipt',
      'clothes-product': isArabic ? 'منتج' : 'Product',
      'clothes-shipment': isArabic ? 'شحنة' : 'Shipment',
      'clothes-order': isArabic ? 'طلب' : 'Order'
    };
    const name = Object.prototype.hasOwnProperty.call(fallbackNames, kind)
      ? fallbackNames[kind] : (isArabic ? 'التفاصيل' : 'Details');
    heading.textContent = kind === 'receipt'
      ? (isArabic ? `${isEdit ? 'تعديل' : 'إضافة'} ${name}` : `${isEdit ? 'Edit' : 'Add'} ${name}`)
      : name;
    panel.insertBefore(heading, panel.firstChild);
  }
  if (!heading.id) heading.id = 'app-modal-title';
  heading.classList.add('app-dialog-title');
  panel.setAttribute('aria-labelledby', heading.id);

  const closeActions = Array.from(panel.querySelectorAll('button[onclick]')).filter(button =>
    /^\s*closeModal\(\)\s*;?\s*$/.test(button.getAttribute('onclick') || '')
  );
  // Ad, user and subscription panels have a header X: reuse it (and its handler), no second close.
  let closeButton = closeActions.find(button => button.querySelector('[data-lucide="x"], [data-lucide="x-circle"]'));
  if (!closeButton) {
    closeButton = document.createElement('button');
    closeButton.type = 'button';
    closeButton.setAttribute('onclick', 'closeModal()');
    closeButton.innerHTML = '<i data-lucide="x" class="w-5 h-5" aria-hidden="true"></i>';
    const titlebar = document.createElement('div');
    titlebar.className = 'app-dialog-titlebar';
    heading.parentNode.insertBefore(titlebar, heading);
    titlebar.appendChild(heading);
    titlebar.appendChild(closeButton);
  }
  closeButton.classList.add('app-dialog-close');
  closeButton.setAttribute('aria-label', closeLabel);
  closeButton.setAttribute('title', closeLabel);
  for (const button of closeActions) {
    if (button !== closeButton) button.classList.add('app-dialog-cancel');
  }
  for (const form of panel.querySelectorAll('form')) form.classList.add('app-dialog-form');
  // Connect only unambiguous adjacent labels. Never guess among grouped money
  // fields or replace an explicit association supplied by a feature form.
  for (const label of panel.querySelectorAll('label:not([for])')) {
    const input = label.nextElementSibling;
    if (input?.matches('input[id]:not([type="hidden"]), select[id], textarea[id]')) {
      label.setAttribute('for', input.id);
    }
  }
}

function renderModal() {
  const existingModal = document.getElementById('app-modal');
  const previousCustomerMergeFocusId = existingModal && state.activeModal === 'customer-merge'
    && existingModal.contains(document.activeElement)
    ? String(document.activeElement?.id || '')
    : '';
  if (existingModal) existingModal.remove();
  
  if (!state.activeModal) return;
  
  const isEdit = state.modalData !== null;
  let modalContent = '';
  switch (state.activeModal) {
    case 'customer':
      const custData = state.modalData || {};
      const phones = getCustomerPhoneEntries(custData).map(entry => entry.value);
      if (phones.length === 0) phones.push('');
      // Legacy customers can store one link as a plain string (the server reads that shape too).
      const profileLinks = Array.isArray(custData.profileLinks) ? custData.profileLinks : (custData.profileLinks ? [String(custData.profileLinks)] : []);
      // No customers.viewContacts: the stored phones/links never reached this
      // device, so the edit form leaves them out (a typed number replaced them all).
      const hideContacts = isEdit && !can('customers', 'viewContacts');
      modalContent = `
        <h2 class="text-2xl font-bold mb-4 flex items-center">
          <i data-lucide="user" class="w-6 h-6 mr-2 text-indigo-600"></i>
          ${state.language === 'ar' ? (isEdit ? 'تعديل عميل' : 'إضافة عميل') : `${isEdit ? 'Edit' : 'Add'} Customer`}
        </h2>
        <form id="modal-form" class="space-y-4 max-h-[70vh] overflow-y-auto custom-scrollbar pr-2">
          <div>
            <label class="block text-sm font-medium mb-2">${state.language === 'ar' ? 'الاسم *' : 'Name *'}</label>
            <input type="text" id="customer-name" value="${Security.escapeHtml(custData.name || '')}" required class="w-full glass-input px-4 py-2 rounded-xl" placeholder="${state.language === 'ar' ? 'اسم العميل' : 'Customer name'}" />
          </div>

          <div>
            <label class="block text-sm font-medium mb-2">${state.language === 'ar' ? 'المنصة *' : 'Platform *'}</label>
            <select id="customer-platform" class="w-full glass-input px-4 py-2 rounded-xl">
              ${PLATFORMS.map(p => `<option value="${p}" ${custData.platform === p ? 'selected' : ''}>${platformLabel(p)}</option>`).join('')}
            </select>
          </div>

          <div>
            <label class="block text-sm font-medium mb-2">${state.language === 'ar' ? 'تاريخ الانضمام' : 'Join Date'}</label>
            <input type="date" id="customer-joindate" value="${Security.escapeHtml(custData.joinDate ? custData.joinDate.split('T')[0] : getTodayDateString())}" class="w-full glass-input px-4 py-2 rounded-xl" />
          </div>

          ${hideContacts ? `<p class="text-sm text-slate-500">${state.language === 'ar' ? 'بيانات الاتصال مخفية عن دورك وستبقى كما هي.' : 'Contact details are hidden for your role and stay as they are.'}</p>` : `
          <div>
            <div class="flex justify-between items-center mb-2">
              <label class="block text-sm font-medium">${state.language === 'ar' ? 'أرقام الهاتف *' : 'Phone Numbers *'}</label>
              <button type="button" onclick="addPhoneField()" class="text-indigo-600 hover:text-indigo-700 text-sm font-medium flex items-center space-x-1">
                <i data-lucide="plus-circle" class="w-4 h-4"></i>
                <span>${state.language === 'ar' ? 'إضافة هاتف' : 'Add Phone'}</span>
              </button>
            </div>
            <div id="phone-fields-container" class="space-y-2">
              ${phones.map((phone, index) => `
                <div class="flex items-center space-x-2 phone-field-group">
                  <input type="tel" class="customer-phone flex-1 glass-input px-4 py-2 rounded-xl" value="${Security.escapeHtml(phone || '')}" placeholder="${state.language === 'ar' ? 'رقم الهاتف' : 'Phone number'}" ${index === 0 ? 'required' : ''} />
                  ${index > 0 ? `
                    <button type="button" onclick="this.parentElement.remove(); lucide.createIcons()" class="text-rose-600 hover:text-rose-700">
                      <i data-lucide="trash-2" class="w-4 h-4"></i>
                    </button>
                  ` : `<div class="w-8"></div>`}
                </div>
              `).join('')}
            </div>
          </div>

          <div>
            <div class="flex justify-between items-center mb-2">
              <label class="block text-sm font-medium">${state.language === 'ar' ? 'روابط الملف الشخصي' : 'Profile Links'}</label>
              <button type="button" onclick="addProfileLinkField()" class="text-indigo-600 hover:text-indigo-700 text-sm font-medium flex items-center space-x-1">
                <i data-lucide="plus-circle" class="w-4 h-4"></i>
                <span>${state.language === 'ar' ? 'إضافة رابط' : 'Add Link'}</span>
              </button>
            </div>
            <div id="profile-links-container" class="space-y-2">
              ${profileLinks.length > 0 ? profileLinks.map((link, index) => `
                <div class="flex items-center space-x-2 link-field-group">
                  <input type="url" class="customer-link flex-1 glass-input px-4 py-2 rounded-xl" value="${Security.escapeHtml(link || '')}" placeholder="https://facebook.com/..." />
                  <button type="button" onclick="this.parentElement.remove(); lucide.createIcons()" class="text-rose-600 hover:text-rose-700">
                    <i data-lucide="trash-2" class="w-4 h-4"></i>
                  </button>
                </div>
              `).join('') : `
                <div class="text-center py-4 text-sm text-slate-400">
                  <i data-lucide="link" class="w-8 h-8 mx-auto mb-2 opacity-50"></i>
                  <p>${state.language === 'ar' ? 'لا توجد روابط بعد. اضغط "إضافة رابط" لإضافة واحد.' : 'No profile links yet. Click "Add Link" to add one.'}</p>
                </div>
              `}
            </div>
          </div>`}

          <div class="flex space-x-3 pt-4 border-t border-slate-200 dark:border-slate-700">
            <button type="submit" class="flex-1 btn-shine bg-indigo-600 text-white px-4 py-3 rounded-xl font-bold hover:bg-indigo-700">
              <i data-lucide="check" class="w-4 h-4 inline mr-2"></i>${state.language === 'ar' ? (isEdit ? 'حفظ التغييرات' : 'إنشاء عميل') : (isEdit ? 'Save Changes' : 'Create Customer')}
            </button>
            <button type="button" onclick="closeModal()" class="flex-1 bg-slate-200 dark:bg-slate-700 px-4 py-3 rounded-xl font-bold hover:bg-slate-300">${state.language === 'ar' ? 'إلغاء' : 'Cancel'}</button>
          </div>
        </form>
      `;
      break;
    case 'customer-merge': {
      const isArMerge = state.language === 'ar';
      const duplicateGroups = findDuplicateCustomerGroups(state.customers);
      const selectedGroupIndex = resolveCustomerMergeGroupIndex(duplicateGroups);
      const selectedGroup = duplicateGroups[selectedGroupIndex];
      if (!isCurrentUserAdmin() || !selectedGroup) {
        modalContent = `<h2 id="customer-merge-title" tabindex="-1" class="text-center py-8 text-slate-500">${isArMerge ? 'لا توجد مجموعة تكرار متاحة.' : 'No duplicate group is available.'}</h2>`;
        break;
      }
      // Written back, so the select handlers and the group list agree with what is drawn.
      state.modalData.duplicateGroupIndex = selectedGroupIndex;
      const groupCustomers = selectedGroup.customers;
      const recommendedKeep = getRecommendedCustomerToKeep(groupCustomers);
      let keepCustomerId = String(state.modalData?.keepCustomerId || recommendedKeep?.id || '');
      if (!groupCustomers.some(customer => String(customer.id) === keepCustomerId)) {
        keepCustomerId = String(recommendedKeep?.id || groupCustomers[0]?.id || '');
      }
      const duplicateCustomerId = pickCustomerMergeDuplicate(selectedGroup, keepCustomerId, state.modalData?.duplicateCustomerId);
      // A pair the dialog had to pick again (its group changed underneath it) is a new request.
      if (String(state.modalData.keepCustomerId || '') !== keepCustomerId || String(state.modalData.duplicateCustomerId || '') !== duplicateCustomerId) {
        state.modalData.idempotencyKey = Security.generateSecureId('customer-merge');
      }
      state.modalData.keepCustomerId = keepCustomerId;
      state.modalData.duplicateCustomerId = duplicateCustomerId;
      const keepCustomer = groupCustomers.find(customer => String(customer.id) === keepCustomerId);
      const duplicateCustomer = groupCustomers.find(customer => String(customer.id) === duplicateCustomerId);
      const keepCounts = getCustomerMergeRelationshipCounts(keepCustomerId);
      const duplicateCounts = getCustomerMergeRelationshipCounts(duplicateCustomerId);
      const describeCustomer = customer => {
        const firstPhone = getCustomerPhoneEntries(customer)[0]?.value || (isArMerge ? 'بدون هاتف' : 'No phone');
        const counts = getCustomerMergeRelationshipCounts(customer?.id);
        return `${customer?.name || (isArMerge ? 'عميل بدون اسم' : 'Unnamed customer')} · ${firstPhone} · ${counts.total} ${isArMerge ? 'سجل مرتبط' : 'linked'}`;
      };
      const sharedPhones = customerMergeSharedKeys(keepCustomer, duplicateCustomer)
        .map(key => key.startsWith('218') ? `+${key}` : key)
        .join(', ');
      modalContent = `
        <div class="mb-5">
          <div class="flex items-start gap-3">
            <span class="w-11 h-11 rounded-xl bg-amber-100 dark:bg-amber-900/30 text-amber-700 dark:text-amber-300 flex items-center justify-center shrink-0">
              <i data-lucide="combine" class="w-6 h-6"></i>
            </span>
            <div>
              <h2 id="customer-merge-title" tabindex="-1" class="text-2xl font-bold text-slate-900 dark:text-white">${isArMerge ? 'دمج العملاء المكررين' : 'Merge duplicate customers'}</h2>
              <p class="text-sm text-slate-500 mt-1">${isArMerge ? 'اختر السجل الذي سيبقى. سيتم نقل كل الصفحات والوصولات والإعلانات بأمان.' : 'Choose the record to keep. Every page, receipt and ad will be moved safely.'}</p>
            </div>
          </div>
        </div>
        <form id="modal-form" class="space-y-5 pr-1">
          ${duplicateGroups.length > 1 ? `
          <div>
            <label for="customer-duplicate-group" class="block text-sm font-bold mb-2">${isArMerge ? 'مجموعة التكرار' : 'Duplicate group'}</label>
            <select id="customer-duplicate-group" onchange="selectCustomerDuplicateGroup(this.value)" class="w-full glass-input px-4 py-3 rounded-xl">
              ${duplicateGroups.map((group, index) => `<option value="${index}" ${index === selectedGroupIndex ? 'selected' : ''}>${Security.escapeHtml(`${index + 1}. ${group.customers.map(customer => customer.name || 'Unnamed').join(' / ')}`)}</option>`).join('')}
            </select>
          </div>` : ''}

          <div class="rounded-xl border border-amber-200 dark:border-amber-800 bg-amber-50 dark:bg-amber-900/20 p-4 text-sm">
            <div class="font-bold text-amber-800 dark:text-amber-200">${isArMerge ? 'سبب اكتشاف التكرار' : 'Why these records match'}</div>
            <div class="mt-1 text-amber-700 dark:text-amber-300 break-all">${isArMerge ? 'رقم هاتف مشترك:' : 'Shared phone:'} ${Security.escapeHtml(sharedPhones || (isArMerge ? 'تم العثور على تطابق' : 'match found'))}</div>
          </div>

          <div class="grid gap-4 md:grid-cols-2">
            <div class="rounded-xl border-2 border-emerald-300 dark:border-emerald-700 p-4 bg-emerald-50/60 dark:bg-emerald-900/10">
              <label for="customer-merge-keep" class="block text-sm font-bold text-emerald-800 dark:text-emerald-300 mb-2">${isArMerge ? '1. العميل الذي سيبقى' : '1. Customer to keep'}</label>
              <select id="customer-merge-keep" onchange="selectCustomerMergeKeep(this.value)" class="w-full glass-input px-3 py-3 rounded-xl">
                ${groupCustomers.map(customer => `<option value="${Security.escapeHtml(String(customer.id || ''))}" ${String(customer.id) === keepCustomerId ? 'selected' : ''}>${Security.escapeHtml(describeCustomer(customer))}</option>`).join('')}
              </select>
              ${String(recommendedKeep?.id || '') === keepCustomerId ? `<div class="mt-2 inline-flex items-center gap-1 rounded-full bg-emerald-100 dark:bg-emerald-900/40 px-2 py-1 text-xs font-bold text-emerald-700 dark:text-emerald-300"><i data-lucide="sparkles" class="w-3 h-3"></i>${isArMerge ? 'موصى به: لديه سجلات مرتبطة أكثر' : 'Recommended: more linked records'}</div>` : ''}
              <div class="grid grid-cols-3 gap-2 mt-3 text-center text-xs">
                <div class="rounded-lg bg-white/70 dark:bg-slate-900/40 p-2"><strong class="block text-base">${keepCounts.pages}</strong>${isArMerge ? 'صفحات' : 'Pages'}</div>
                <div class="rounded-lg bg-white/70 dark:bg-slate-900/40 p-2"><strong class="block text-base">${keepCounts.receipts}</strong>${isArMerge ? 'وصولات' : 'Receipts'}</div>
                <div class="rounded-lg bg-white/70 dark:bg-slate-900/40 p-2"><strong class="block text-base">${keepCounts.ads}</strong>${isArMerge ? 'إعلانات' : 'Ads'}</div>
              </div>
            </div>

            <div class="rounded-xl border-2 border-rose-200 dark:border-rose-800 p-4 bg-rose-50/60 dark:bg-rose-900/10">
              <label for="customer-merge-duplicate" class="block text-sm font-bold text-rose-800 dark:text-rose-300 mb-2">${isArMerge ? '2. السجل المكرر الذي سيُؤرشف' : '2. Duplicate to archive'}</label>
              <select id="customer-merge-duplicate" onchange="selectCustomerMergeDuplicate(this.value)" class="w-full glass-input px-3 py-3 rounded-xl">
                ${groupCustomers.filter(customer => String(customer.id) !== keepCustomerId && customerMergeSharedKeys(keepCustomer, customer).length).map(customer => `<option value="${Security.escapeHtml(String(customer.id || ''))}" ${String(customer.id) === duplicateCustomerId ? 'selected' : ''}>${Security.escapeHtml(describeCustomer(customer))}</option>`).join('')}
              </select>
              <div class="grid grid-cols-3 gap-2 mt-3 text-center text-xs">
                <div class="rounded-lg bg-white/70 dark:bg-slate-900/40 p-2"><strong class="block text-base">${duplicateCounts.pages}</strong>${isArMerge ? 'صفحات' : 'Pages'}</div>
                <div class="rounded-lg bg-white/70 dark:bg-slate-900/40 p-2"><strong class="block text-base">${duplicateCounts.receipts}</strong>${isArMerge ? 'وصولات' : 'Receipts'}</div>
                <div class="rounded-lg bg-white/70 dark:bg-slate-900/40 p-2"><strong class="block text-base">${duplicateCounts.ads}</strong>${isArMerge ? 'إعلانات' : 'Ads'}</div>
              </div>
            </div>
          </div>

          <div class="rounded-xl border border-blue-200 dark:border-blue-800 bg-blue-50 dark:bg-blue-900/20 p-4 text-sm text-blue-800 dark:text-blue-200">
            <div class="font-bold">${isArMerge ? `سيتم نقل ${duplicateCounts.total} سجل مرتبط إلى «${Security.escapeHtml(keepCustomer?.name || '')}»` : `${duplicateCounts.total} linked record(s) will move to “${Security.escapeHtml(keepCustomer?.name || '')}”`}</div>
            <p class="mt-1 text-xs">${isArMerge ? 'لن تُحذف الوصولات أو الإعلانات ولن تتغير مبالغها. بعد نجاح النقل فقط، سيُؤرشف سجل العميل المكرر.' : 'No receipt or ad is deleted and no amount is changed. The duplicate customer is archived only after the move succeeds.'}</p>
          </div>

          <label class="flex items-start gap-3 rounded-xl border border-slate-200 dark:border-slate-700 p-4 cursor-pointer">
            <input id="customer-merge-confirm" type="checkbox" required class="mt-1 w-5 h-5 rounded border-slate-300 text-indigo-600" />
            <span class="text-sm font-medium text-slate-700 dark:text-slate-200">${isArMerge ? 'راجعت السجلين وأؤكد أنهما لنفس العميل.' : 'I reviewed both records and confirm they belong to the same customer.'}</span>
          </label>

          <div class="flex flex-col-reverse sm:flex-row gap-3 pt-2">
            <button type="button" onclick="closeModal()" class="flex-1 min-h-12 bg-slate-200 dark:bg-slate-700 px-5 py-3 rounded-xl font-bold hover:bg-slate-300 dark:hover:bg-slate-600">${isArMerge ? 'إلغاء' : 'Cancel'}</button>
            <button type="submit" class="flex-1 min-h-12 btn-shine bg-indigo-600 text-white px-5 py-3 rounded-xl font-bold hover:bg-indigo-700 inline-flex items-center justify-center gap-2"><i data-lucide="combine" class="w-5 h-5"></i>${isArMerge ? 'دمج بأمان' : 'Merge safely'}</button>
          </div>
        </form>
      `;
      break;
    }
    case 'ad':
      const visibleCustomers = getVisibleRecords(state.customers);
      // TEMPORARY (owner request, Aug 2026): during the duplicate-page cleanup, admins link ads to
      // Meta-imported pages only. Set the flag to false to restore every page.
      const AD_PAGES_META_ONLY_FOR_ADMIN = true;
      const visiblePages = (AD_PAGES_META_ONLY_FOR_ADMIN && isCurrentUserAdmin())
        ? getVisibleRecords(state.pages).filter(p => String(p.metaPageId || '').trim())
        : getVisibleRecords(state.pages);
      const deliveryUsers = getVisibleRecords(state.users).filter(u => isDeliveryRole(u.role));
      const adData = state.modalData || {};
      // Copy (not alias) the photos, like the receipt modal: aliasing changed the SAVED ad even on Cancel.
      _adPhotoUploadGeneration++;
      _adPhotoUploadsInFlight = 0;
      state.tempAdPhotos = (!isEdit || can('ads', 'viewPhotos')) ? getAdPhotoSources(adData) : [];
      state.tempAdPhotosDirty = false;
      state.tempAdPrimaryPhotoIndex = getAdPrimaryPhotoIndex(adData, state.tempAdPhotos.length);
      state.tempAdPrimaryPhotoDirty = false;
      const durationDaysDefault = (adData.days != null ? adData.days : (adData.startDate && adData.endDate ? Math.max(0, Math.round((new Date(adData.endDate) - new Date(adData.startDate)) / (1000 * 60 * 60 * 24))) : ''));
      // createdBy first, like the server and the Ads table; a creatorless legacy ad stays unknown.
      const adCreatorUid = String(adData.createdBy || adData.creatorId || '').trim();
      const adCreator = !isEdit ? state.currentUser : (adCreatorUid ? state.users.find(u => String(u.id) === adCreatorUid) : null);
      // The badge describes the ad's CREATOR, not the viewer (an Admin's ad showed "USER" to staff);
      // an unknown creator falls back to "USER".
      const creatorIsAdmin = isAdminRole(adCreator?.role);
      const isArAd = state.language === 'ar';
      const isImportedMetaDraft = isEdit && isMetaAdSetupPending(adData);
      // A Meta-linked ad already knows its page (the import linked it). Offering
      // the page picker there only invites a wrong change, so the field locks.
      const adLinkedPage = state.pages.find(p => p && !p._deleted && String(p.id) === String(adData.pageId || ''));
      // A LIVE Facebook identity (ad id or page id) locks the page. Not metaImportSource: it outlives an
      // unlink, which left unlinked drafts locked though the server accepts any page.
      const adIsMetaLinked = String(adData.metaAdId || '').trim() !== ''
        || String(adData.metaPageId || '').trim() !== '';
      // A fresh Meta draft can carry metaPageId before pageId. The lock keys on the ad's own Facebook
      // identity, never this browser's local link (an open picker attached an imported ad to another
      // business's page); a local page with that Facebook id is used directly.
      const adMetaPageId = String(adData.metaPageId || '').trim();
      const metaResolvedPage = (!adLinkedPage && adMetaPageId)
        ? state.pages.find(p => p && !p._deleted && String(p.metaPageId || '').trim() === adMetaPageId)
        : null;
      const metaLockedPage = adLinkedPage || metaResolvedPage || null;
      const metaPageLocked = isEdit && adIsMetaLinked && (!!metaLockedPage || adMetaPageId !== '');
      const adCreatorDisplayName = adCreator?.name || adData.createdByName || (isImportedMetaDraft ? (isArAd ? 'استيراد Meta التلقائي' : 'Meta automatic import') : (isEdit ? resolveCreatorDisplayName(adData, isArAd) : (isArAd ? 'غير معروف' : 'Unknown')));
      const adHistoryCount = getAdEditHistoryCount(adData);
      const adPaymentState = getAdPaymentState(adData);
      const hasLinkedShopReceipt = adPaymentState === 'not_paid'
        && adData.collectionMethod === 'in_shop'
        && Array.isArray(adData.dueAllocations)
        && adData.dueAllocations.some(row => row && row.receiptId && Number(row.amountUSD) > 0);
      // Settle target for the hint, as getOriginalUnpaidAdBudgetUSD and the save check: a LIVE debt's
      // budget minus company coverage, a TERMINAL ad's committed total only.
      const adSettleTargetUSD = adIsTerminalForEdit(adData)
        ? getAdCommittedFundingTotalUSD(adData)
        : Math.max(Number(adData.amountUSD || 0) - getAdCompanyCoveredUSD(adData), 0);
      // A stopped ad keeps its budget as history; its final spend changes only through the atomic
      // stop/reconciliation flow, which updates the receipts too.
      const isStoppedAdEdit = isEdit && String(adData.status || '') === 'Stopped';
      const stoppedPlannedUSD = Math.max(Number(adData.amountUSD) || 0, 0);
      // No saved spend (an old dropdown stop): the whole budget, as getAdSpendUSD reads it, never "$X returned".
      const stoppedFinalUSD = getFrozenFinalAdSpendUSD(adData) ?? getAdSpendUSD(adData);
      const stoppedCommittedUSD = getAdCommittedFundingTotalUSD(adData);
      const stoppedReturnedUSD = Math.max(stoppedPlannedUSD - stoppedFinalUSD, 0);
      // u1#3: an old LYD-only debt blocks stop, edit and relink until its rate is set (or it is released).
      const oldDebtRid = isEdit ? getAdUnpricedLydDebtReceiptId(adData) : '';
      const oldDebtReceipt = oldDebtRid && state.receipts.find(r => r && !r._deleted && String(r.id) === oldDebtRid);
      const oldDebtLabel = oldDebtReceipt ? Security.escapeHtml(String(oldDebtReceipt.serialNumber || oldDebtReceipt.finalReceiptNo || oldDebtReceipt.tempReceiptNo || oldDebtRid)) : '';
      const oldDebtLyd = oldDebtRid ? fmtLyd(_localFundingMinor(adData.dueAmountToUseLYD) / 100) : '';

      // The empty-list card is for choosing a page on a NEW ad. An existing ad already has its page:
      // its form always opens (an Admin with no Meta page yet could edit no ad at all).
      if (visiblePages.length === 0 && !(isEdit && (String(adData.pageId || '').trim() || metaLockedPage))) {
        modalContent = `
          <div class="text-center py-8">
            <div class="w-20 h-20 mx-auto mb-4 rounded-2xl bg-gradient-to-br from-amber-400 to-orange-500 flex items-center justify-center shadow-xl">
              <i data-lucide="file-text" class="w-10 h-10 text-white"></i>
            </div>
            <h2 class="text-xl font-bold text-slate-800 dark:text-white mb-2">${isArAd ? 'لا توجد صفحات' : 'No Pages Found'}</h2>
            <p class="text-slate-500 mb-4">${AD_PAGES_META_ONLY_FOR_ADMIN && isCurrentUserAdmin()
              ? (isArAd ? 'لم تُستورد أي صفحة من ميتا بعد. إعلانات المدير تُنشأ على الصفحات التي تصل عبر «ربط Meta» في شاشة الإعلانات.' : 'No page has been imported from Meta yet. An Admin creates ads on the pages that arrive through Meta Sync on the Ads screen.')
              : (isArAd ? 'الرجاء إضافة صفحة فيسبوك أولاً قبل إنشاء إعلان.' : 'Please add a Facebook Page first before creating an ad.')}</p>
            <button onclick="closeModal(); navigateTo('pages')" class="btn-shine bg-gradient-to-r from-indigo-600 to-purple-600 text-white px-6 py-3 rounded-xl font-bold">
              <i data-lucide="file-text" class="w-4 h-4 inline mr-2"></i>${isArAd ? 'فتح الصفحات' : 'Open Pages'}
            </button>
          </div>
        `;
        break;
      }
      
      // NEW DESIGN: Full-height scrollable modal with clear sections
      modalContent = `
        <div class="flex flex-col h-full max-h-[85vh]">
          <!-- FIXED HEADER -->
          <div class="flex-shrink-0 flex items-center justify-between pb-4 border-b border-slate-200 dark:border-slate-700">
            <div class="min-w-0 flex items-center space-x-3">
              <span class="w-10 h-10 shrink-0 rounded-xl bg-gradient-to-br from-indigo-500 to-purple-600 flex items-center justify-center shadow-lg">
                <i data-lucide="megaphone" class="w-5 h-5 text-white"></i>
              </span>
              <div>
                <h2 class="text-lg font-bold text-slate-800 dark:text-white">${isArAd ? (isEdit ? 'تعديل إعلان' : 'إعلان جديد') : `${isEdit ? 'Edit' : 'New'} Ad`}</h2>
                <p class="text-slate-400 text-xs">${isArAd ? 'املأ جميع الأقسام أدناه' : 'Fill all sections below'}</p>
              </div>
            </div>
            <div class="flex shrink-0 items-center gap-2">
              ${isEdit ? `
                <button type="button" data-action="view-ad-edit-history" data-ad-id="${Security.escapeHtml(String(adData.id || ''))}" onclick="showAdEditHistory(this.dataset.adId)" class="min-h-11 inline-flex items-center justify-center gap-1.5 rounded-xl border border-purple-200 dark:border-purple-800 bg-purple-50 dark:bg-purple-900/20 px-3 text-xs font-bold text-purple-700 dark:text-purple-300 hover:bg-purple-100 dark:hover:bg-purple-900/40 focus:outline-none focus:ring-2 focus:ring-purple-500" title="${isArAd ? 'عرض سجل تعديلات الإعلان' : 'View ad edit history'}" aria-label="${isArAd ? `عرض سجل تعديلات الإعلان، ${adHistoryCount}` : `View ad edit history, ${adHistoryCount} edits`}">
                  <i data-lucide="history" class="w-4 h-4 shrink-0"></i>
                  <span class="hidden sm:inline">${isArAd ? 'السجل' : 'History'}</span>
                  <span class="min-w-5 rounded-full bg-purple-600 px-1.5 py-0.5 text-center text-[10px] leading-none text-white">${adHistoryCount}</span>
                </button>
              ` : ''}
              <button type="button" onclick="closeModal()" class="min-h-11 min-w-11 rounded-full bg-slate-100 dark:bg-slate-700 flex items-center justify-center hover:bg-rose-100 hover:text-rose-600 transition-colors" aria-label="${isArAd ? 'إغلاق' : 'Close'}">
                <i data-lucide="x" class="w-4 h-4"></i>
              </button>
            </div>
          </div>

          <!-- SCROLLABLE FORM BODY -->
          <form id="modal-form" class="flex-1 overflow-y-auto py-4 space-y-4" style="max-height: calc(85vh - 140px);">
            ${isImportedMetaDraft ? `
              <div role="status" class="rounded-xl border border-amber-300 bg-amber-50 p-4 text-amber-900 dark:border-amber-800 dark:bg-amber-900/20 dark:text-amber-100">
                <div class="flex items-start gap-3">
                  <i data-lucide="wand-sparkles" class="mt-0.5 h-5 w-5 shrink-0"></i>
                  <div>
                    <div class="font-bold">${isArAd ? 'تم استيراد هذا الإعلان تلقائياً من Meta' : 'This ad was imported automatically from Meta'}</div>
                    <p class="mt-1 text-xs leading-relaxed">${isArAd ? 'معلومات Meta والصفحة جاهزة. اختر العميل والدفع والوصل والمبلغ ثم اضغط حفظ. لا يوجد دين على أي عميل حتى تحفظ هذه التفاصيل.' : 'The Meta and page details are ready. Choose the customer, payment, receipt and amount, then Save. No customer debt exists until these details are saved.'}</p>
                  </div>
                </div>
              </div>
            ` : ''}

            ${isStoppedAdEdit ? `
              <div data-section="stopped-ad-accounting" class="rounded-xl border border-orange-200 bg-orange-50 p-4 text-orange-950 dark:border-orange-800 dark:bg-orange-900/20 dark:text-orange-100">
                <div class="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                  <div class="min-w-0">
                    <div class="flex items-center gap-2 font-bold">
                      <i data-lucide="circle-dollar-sign" class="h-5 w-5 shrink-0"></i>
                      ${isArAd ? 'الحساب النهائي للإعلان المتوقف' : 'Stopped ad final accounting'}
                    </div>
                    <p class="mt-1 text-xs leading-relaxed text-orange-800 dark:text-orange-200">
                      ${isArAd ? 'الميزانية الأصلية محفوظة كسجل للقراءة فقط. استخدم الزر لتعديل المصروف الفعلي النهائي وتحديث أرصدة الوصولات والدين معاً.' : 'The original planned budget is preserved as read-only history. Use this action to change the final actual spend and update paid and unpaid receipt balances together.'}
                    </p>
                  </div>
                  <button type="button" id="edit-stopped-ad-spend" data-action="edit-stopped-ad-spend" data-ad-id="${Security.escapeHtml(String(adData.id || ''))}" onclick="closeModal(); stopAd(this.dataset.adId)" class="min-h-11 shrink-0 rounded-xl bg-orange-600 px-4 py-2 text-sm font-bold text-white shadow-sm hover:bg-orange-700 focus:outline-none focus:ring-2 focus:ring-orange-500">
                    <i data-lucide="calculator" class="mr-1 inline h-4 w-4"></i>${isArAd ? 'تعديل المصروف والأرصدة' : 'Edit final spend & balances'}
                  </button>
                </div>
                <div class="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-4">
                  <div class="rounded-lg bg-white/80 p-2 dark:bg-slate-900/40">
                    <div class="text-[10px] uppercase tracking-wide text-slate-500 dark:text-slate-400">${isArAd ? 'الميزانية الأصلية' : 'Original planned budget'}</div>
                    <div class="font-bold">${fmtUsd(stoppedPlannedUSD)}</div>
                  </div>
                  <div class="rounded-lg bg-white/80 p-2 dark:bg-slate-900/40">
                    <div class="text-[10px] uppercase tracking-wide text-slate-500 dark:text-slate-400">${isArAd ? 'المصروف الفعلي النهائي' : 'Final actual spend'}</div>
                    <div class="font-bold text-orange-700 dark:text-orange-300">${fmtUsd(stoppedFinalUSD)}</div>
                  </div>
                  <div class="rounded-lg bg-white/80 p-2 dark:bg-slate-900/40">
                    <div class="text-[10px] uppercase tracking-wide text-slate-500 dark:text-slate-400">${isArAd ? 'تمويل الوصولات الملتزم' : 'Receipt funding committed'}</div>
                    <div class="font-bold text-blue-700 dark:text-blue-300">${fmtUsd(stoppedCommittedUSD)}</div>
                  </div>
                  <div class="rounded-lg bg-white/80 p-2 dark:bg-slate-900/40">
                    <div class="text-[10px] uppercase tracking-wide text-slate-500 dark:text-slate-400">${isArAd ? 'الرصيد المُعاد' : 'Balance returned'}</div>
                    <div class="font-bold text-emerald-700 dark:text-emerald-300">${fmtUsd(stoppedReturnedUSD)}</div>
                  </div>
                </div>
              </div>
            ` : ''}

            ${oldDebtRid ? `
              <div data-section="old-lyd-debt" role="status" class="flex flex-col gap-3 rounded-xl border border-amber-300 bg-amber-50 p-4 text-amber-950 sm:flex-row sm:items-start sm:justify-between dark:border-amber-800 dark:bg-amber-900/20 dark:text-amber-100">
                <div class="min-w-0">
                  <div class="flex items-center gap-2 font-bold"><i data-lucide="coins" class="h-5 w-5 shrink-0"></i>${isArAd ? 'دين قديم بالدينار بلا سعر صرف' : 'Old debt in dinars without an exchange rate'}</div>
                  <p class="mt-1 text-xs leading-relaxed">${isArAd
                    ? `على هذا الإعلان ${oldDebtLyd}${oldDebtLabel ? ` على الوصل <bdi>${oldDebtLabel}</bdi>` : ''}، سُجّلت قبل أن يحفظ التطبيق المبالغ بالدولار. حتى يُحدَّد سعرها يحسبها التطبيق ${fmtUsd(0)}، فلا يمكن إيقاف الإعلان أو تعديله أو نقله إلى وصل آخر.`
                    : `This ad still owes ${oldDebtLyd}${oldDebtLabel ? ` on receipt <bdi>${oldDebtLabel}</bdi>` : ''}, recorded before the app kept dollars. Until its rate is set the app counts it as ${fmtUsd(0)}, so the ad cannot be stopped, edited or moved to another receipt.`}</p>
                </div>
                ${canActOnRecord('ads', 'edit', adData.createdBy || adData.creatorId) ? `<button type="button" data-action="set-old-lyd-debt-rate" data-ad-id="${Security.escapeHtml(String(adData.id || ''))}" onclick="setOldLydDebtRateFromForm(this.dataset.adId)" class="min-h-11 shrink-0 rounded-xl bg-amber-600 px-4 py-2 text-sm font-bold text-white shadow-sm hover:bg-amber-700 focus:outline-none focus:ring-2 focus:ring-amber-500">${isArAd ? 'تحديد سعر الدين القديم' : 'Set old debt rate'}</button>` : ''}
              </div>
            ` : ''}

            <!-- SECTION 1: Basic Info -->
            <div class="bg-gradient-to-r from-slate-50 to-slate-100 dark:from-slate-800/50 dark:to-slate-800/30 rounded-xl p-4 space-y-3 border border-slate-200 dark:border-slate-700">
              <div class="text-xs font-bold text-slate-500 uppercase tracking-wider flex items-center gap-2">
                <span class="w-5 h-5 rounded-full bg-indigo-600 text-white flex items-center justify-center text-[10px]">1</span>
                ${isArAd ? 'معلومات أساسية' : 'Basic Info'}
              </div>
              
              <div class="flex items-center justify-between p-2 bg-white dark:bg-slate-900 rounded-lg">
                <div class="flex items-center space-x-2">
                  <div class="w-7 h-7 rounded-full bg-indigo-100 dark:bg-indigo-900/30 flex items-center justify-center text-indigo-600 font-bold text-xs">
                    ${Security.escapeHtml(adCreatorDisplayName.charAt(0) || 'M')}
                  </div>
                  <span class="text-sm text-slate-600 dark:text-slate-300">${Security.escapeHtml(adCreatorDisplayName)}</span>
                </div>
                <span class="px-2 py-0.5 rounded-full text-[9px] font-bold ${isImportedMetaDraft ? 'bg-blue-100 text-blue-700' : (creatorIsAdmin ? 'bg-amber-100 text-amber-600' : 'bg-slate-200 text-slate-500')}">
                  ${isImportedMetaDraft ? 'META' : (creatorIsAdmin ? (isArAd ? 'أدمن' : 'ADMIN') : (isArAd ? 'مستخدم' : 'USER'))}
                </span>
              </div>
              <input type="hidden" id="ad-creator-id" value="${adCreator?.id || state.currentUser?.id || ''}" />
              
              <div>
                <label for="ad-page-search" class="block text-xs font-medium text-slate-600 dark:text-slate-400 mb-1">${isArAd ? 'الصفحة *' : 'Page *'}</label>
                ${metaPageLocked ? `
                <div id="ad-meta-page-locked-display">
                  <div class="w-full bg-slate-50 dark:bg-slate-900/50 border border-slate-200 dark:border-slate-600 px-3 py-2 rounded-lg text-sm flex items-center justify-between gap-2">
                    <span class="truncate">${Security.escapeHtml(
                      metaLockedPage
                        ? (metaLockedPage.name || '')
                        : (String(adData.metaPageName || '').trim() || `${isArAd ? 'صفحة فيسبوك' : 'Facebook Page'} ${adMetaPageId}`)
                    )}</span>
                    <span class="shrink-0 flex items-center gap-1.5">
                      <span class="px-2 py-0.5 rounded-md bg-blue-100 text-blue-700 dark:bg-blue-900/40 dark:text-blue-300 text-[10px] font-bold">Meta</span>
                      <i data-lucide="${metaLockedPage ? 'lock' : 'loader'}" class="w-3.5 h-3.5 text-slate-400"></i>
                    </span>
                  </div>
                  <div class="mt-1 flex items-center justify-between gap-2">
                    <p class="text-[11px] text-slate-500">${
                      metaLockedPage
                        ? (isArAd ? 'الصفحة مرتبطة تلقائياً من استيراد ميتا ولا يمكن تغييرها.' : 'This page was linked automatically by the Meta import and cannot be changed.')
                        : (isArAd ? 'يتم ربط صفحة فيسبوك تلقائياً الآن — انتظر قليلاً ثم أعد المحاولة.' : 'The Facebook page is being linked automatically — wait a moment and try again.')
                    }</p>
                    ${isCurrentUserAdmin() ? `
                    <button type="button" onclick="confirmMetaAdPageChange()"
                      class="shrink-0 text-[11px] font-bold text-amber-700 dark:text-amber-400 hover:underline">
                      ${isArAd ? 'تغيير الصفحة' : 'Change page'}
                    </button>
                    ` : ''}
                  </div>
                </div>
                <div id="ad-page-override-picker" class="hidden">
                  <div class="mb-2 rounded-lg border border-amber-300 bg-amber-50 dark:border-amber-700 dark:bg-amber-950/40 p-2 text-[11px] leading-4 text-amber-800 dark:text-amber-200">
                    ${isArAd
                      ? 'تغيير مقصود: هذا الإعلان يخص صفحة فيسبوك أخرى، وسيُسجل هذا الربط كقرار إداري.'
                      : 'Deliberate change: this ad belongs to a different Facebook page; this link will be recorded as an admin decision.'}
                  </div>
                  <div class="relative">
                    <input type="text" id="ad-page-search" class="w-full bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-600 px-3 py-2 rounded-lg text-sm" placeholder="${isArAd ? 'ابحث في الصفحات...' : 'Search pages...'}" oninput="filterAdPages()" onfocus="showAdPageDropdown()" value="" autocomplete="off" />
                    <div id="ad-page-dropdown" class="absolute z-20 mt-1 w-full bg-white dark:bg-slate-800 rounded-lg shadow-xl max-h-48 overflow-y-auto hidden border border-slate-200 dark:border-slate-600">
                      ${visiblePages.map(p => `
                        <div class="page-option px-3 py-2 hover:bg-indigo-50 dark:hover:bg-indigo-900/30 cursor-pointer text-sm flex items-center justify-between gap-2" data-name="${Security.escapeHtml((p.name || '').toLowerCase())}" data-record-action="select-ad-page" data-record-id="${Security.escapeHtml(String(p.id || ''))}">
                          <span class="truncate">${Security.escapeHtml(p.name || '')}</span>
                          ${String(p.metaPageId || '').trim() ? '<span class="shrink-0 px-2 py-0.5 rounded-md bg-blue-100 text-blue-700 dark:bg-blue-900/40 dark:text-blue-300 text-[10px] font-bold">Meta</span>' : ''}
                        </div>
                      `).join('')}
                    </div>
                  </div>
                </div>
                <input type="hidden" id="ad-page" value="${Security.escapeHtml(String(metaLockedPage?.id || adData.pageId || ''))}" required />
                <input type="hidden" id="ad-meta-page-override" value="" />
                ` : `
                <div class="relative">
                  <input type="text" id="ad-page-search" class="w-full bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-600 px-3 py-2 rounded-lg text-sm" placeholder="${isArAd ? 'ابحث في الصفحات...' : 'Search pages...'}" oninput="filterAdPages()" onfocus="showAdPageDropdown()" value="${Security.escapeHtml((state.pages.find(p => p.id === adData.pageId)?.name) || '')}" autocomplete="off" />
                  <div id="ad-page-dropdown" class="absolute z-20 mt-1 w-full bg-white dark:bg-slate-800 rounded-lg shadow-xl max-h-48 overflow-y-auto hidden border border-slate-200 dark:border-slate-600">
                    ${visiblePages.map(p => `
                      <div class="page-option px-3 py-2 hover:bg-indigo-50 dark:hover:bg-indigo-900/30 cursor-pointer text-sm flex items-center justify-between gap-2" data-name="${Security.escapeHtml((p.name || '').toLowerCase())}" data-record-action="select-ad-page" data-record-id="${Security.escapeHtml(String(p.id || ''))}">
                        <span class="truncate">${Security.escapeHtml(p.name || '')}</span>
                        ${String(p.metaPageId || '').trim() ? '<span class="shrink-0 px-2 py-0.5 rounded-md bg-blue-100 text-blue-700 dark:bg-blue-900/40 dark:text-blue-300 text-[10px] font-bold">Meta</span>' : ''}
                      </div>
                    `).join('')}
                  </div>
                  <input type="hidden" id="ad-page" value="${adData.pageId || ''}" required />
                </div>
                `}
              </div>
              
              <div id="ad-customer-section" class="${(adData.pageId || metaLockedPage) ? '' : 'hidden'}">
                <label class="block text-xs font-medium text-slate-600 dark:text-slate-400 mb-1">${isArAd ? 'العميل' : 'Customer'} <span class="text-slate-400" id="ad-customer-hint">${isArAd ? '(يُختار تلقائياً)' : '(auto-selected)'}</span></label>
                <div id="ad-customer-display" class="bg-white dark:bg-slate-900 rounded-lg p-2"></div>
                <input type="hidden" id="ad-customer-id" value="${adData.customerId || ''}" required />
              </div>
            </div>

            <!-- SECTION 2: Payment Status -->
            <div class="bg-gradient-to-r from-emerald-50 to-teal-50 dark:from-emerald-900/20 dark:to-teal-900/20 rounded-xl p-4 space-y-3 border border-emerald-200 dark:border-emerald-800">
              <div class="text-xs font-bold text-emerald-700 dark:text-emerald-400 uppercase tracking-wider flex items-center gap-2">
                <span class="w-5 h-5 rounded-full bg-emerald-600 text-white flex items-center justify-center text-[10px]">2</span>
                ${isArAd ? 'حالة الدفع' : 'Payment Status'}
              </div>
              <div class="grid grid-cols-1 sm:grid-cols-3 gap-2">
                <button type="button" onclick="setAdPaymentStatus('paid')" id="ad-pay-status-paid"
                  class="p-2 rounded-lg border-2 transition-all flex flex-col items-center ${adPaymentState === 'paid' ? 'border-emerald-500 bg-emerald-100 dark:bg-emerald-900/40' : 'border-slate-200 dark:border-slate-600 bg-white dark:bg-slate-800'}">
                  <i data-lucide="check-circle" class="w-5 h-5 ${adPaymentState === 'paid' ? 'text-emerald-600' : 'text-slate-400'}"></i>
                  <span class="text-xs font-semibold mt-1 ${adPaymentState === 'paid' ? 'text-emerald-700' : 'text-slate-500'}">${trStatus('Paid')}</span>
                </button>
                <button type="button" onclick="setAdPaymentStatus('not_paid')" id="ad-pay-status-not-paid"
                  class="p-2 rounded-lg border-2 transition-all flex flex-col items-center ${adPaymentState === 'not_paid' ? 'border-amber-500 bg-amber-100 dark:bg-amber-900/40' : 'border-slate-200 dark:border-slate-600 bg-white dark:bg-slate-800'}">
                  <i data-lucide="clock" class="w-5 h-5 ${adPaymentState === 'not_paid' ? 'text-amber-600' : 'text-slate-400'}"></i>
                  <span class="text-xs font-semibold mt-1 ${adPaymentState === 'not_paid' ? 'text-amber-700' : 'text-slate-500'}">${isArAd ? 'غير مدفوع' : 'Not Paid'}</span>
                </button>
                <button type="button" onclick="setAdPaymentStatus('wont_pay')" id="ad-pay-status-wont"
                  class="p-2 rounded-lg border-2 transition-all flex flex-col items-center ${adPaymentState === 'wont_pay' ? 'border-rose-500 bg-rose-100 dark:bg-rose-900/40' : 'border-slate-200 dark:border-slate-600 bg-white dark:bg-slate-800'}">
                  <i data-lucide="x-octagon" class="w-5 h-5 ${adPaymentState === 'wont_pay' ? 'text-rose-600' : 'text-slate-400'}"></i>
                  <span class="text-xs font-semibold mt-1 ${adPaymentState === 'wont_pay' ? 'text-rose-700' : 'text-slate-500'}">${isArAd ? 'لن يدفع' : "Won't Pay"}</span>
                </button>
              </div>
              <input type="hidden" id="ad-payment-status" value="${adPaymentState}" />
            </div>

            <!-- NOT PAID OPTIONS -->
            <div id="ad-not-paid-options" class="${adPaymentState === 'not_paid' ? '' : 'hidden'}">
              <div class="p-4 rounded-xl bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-800 space-y-3">
                <label class="block text-xs font-bold text-amber-700">${isArAd ? 'كيف سيتم تحصيل الدفع؟' : 'How will payment be collected?'}</label>
                <div class="grid grid-cols-2 gap-2">
                  <button type="button" onclick="setAdCollectionMethod('in_shop')" id="ad-collect-shop"
                    class="p-3 rounded-lg border-2 flex flex-col items-center ${adData.collectionMethod === 'in_shop' ? 'border-blue-500 bg-blue-50' : 'border-slate-200 bg-white'}">
                    <i data-lucide="store" class="w-5 h-5 ${adData.collectionMethod === 'in_shop' ? 'text-blue-600' : 'text-slate-400'}"></i>
                    <span class="text-xs font-medium mt-1">${isArAd ? 'في المحل' : 'In Shop'}</span>
                  </button>
                  <button type="button" onclick="setAdCollectionMethod('driver')" id="ad-collect-driver"
                    class="p-3 rounded-lg border-2 flex flex-col items-center ${adData.collectionMethod === 'driver' ? 'border-violet-500 bg-violet-50' : 'border-slate-200 bg-white'}">
                    <i data-lucide="truck" class="w-5 h-5 ${adData.collectionMethod === 'driver' ? 'text-violet-600' : 'text-slate-400'}"></i>
                    <span class="text-xs font-medium mt-1">${isArAd ? 'سائق' : 'Driver'}</span>
                  </button>
                </div>
                <input type="hidden" id="ad-collection-method" value="${Security.escapeHtml(String(adData.collectionMethod || ''))}" />
                <div id="ad-collection-details" class="${adData.collectionMethod ? '' : 'hidden'} pt-2 border-t border-amber-200">
                  <div id="ad-driver-budget-section" class="${adData.collectionMethod === 'driver' ? '' : 'hidden'} mb-3 p-3 bg-violet-50 dark:bg-violet-900/20 rounded-lg border border-violet-200 dark:border-violet-800 space-y-2">
                    <label for="ad-driver-budget-usd" class="block text-xs font-bold text-violet-700 dark:text-violet-300">${isArAd ? 'ميزانية الإعلان ($) *' : 'Ad Budget (USD) *'}</label>
                    ${(() => {
                      // A Meta-linked ad's budget is Meta's real planned total (read-only), so the
                      // customer's debt never drifts from what Meta runs.
                      const metaBudgetRaw = metaAdAutoBudgetUSD(adData);
                      // ...EXCEPT below money already reserved on this ad's receipts (company money too, as the
                      // server's guard counts it): locked lower, the funding<=budget guard refused EVERY save.
                      // Stay manual and say why.
                      const committedUSD = getAdCommittedFundingTotalUSD(adData) + getAdCompanyCoveredUSD(adData);
                      const metaBudgetBlocked = metaBudgetRaw > 0 && committedUSD > metaBudgetRaw + 0.005;
                      const metaBudget = metaBudgetBlocked ? 0 : metaBudgetRaw;
                      const budgetValue = metaBudget > 0
                        ? metaBudget.toFixed(2)
                        : (Number(adData.amountUSD || 0) > 0 ? Number(adData.amountUSD).toFixed(2) : '');
                      return `<input
                      type="text"
                      inputmode="decimal"
                      id="ad-driver-budget-usd"
                      value="${Security.escapeHtml(budgetValue)}"
                      class="w-full border border-violet-300 dark:border-violet-700 bg-white dark:bg-slate-900 px-3 py-2 rounded-lg text-sm font-bold${metaBudget > 0 ? ' opacity-80 cursor-not-allowed' : ''}"
                      placeholder="0.00"
                      ${metaBudget > 0 ? 'readonly ' : ''}oninput="sanitizeMoneyInput(this); updateAdDriverBudgetSummary()"
                      onfocus="this.select()"
                    />
                    ${metaBudget > 0 ? `<div class="mt-1 flex items-center gap-1 text-[11px] font-bold text-blue-700 dark:text-blue-300"><i data-lucide="refresh-cw" class="h-3 w-3 shrink-0"></i><span>${isArAd ? 'تلقائي من Meta — نفس الميزانية المخططة الحقيقية للإعلان' : "Automatic from Meta — the ad's real planned budget"}</span></div>` : ''}
                    ${metaBudgetBlocked ? `<div class="mt-1 flex items-start gap-1 rounded-lg bg-amber-100 p-2 text-[11px] font-bold text-amber-800 dark:bg-amber-900/40 dark:text-amber-200"><i data-lucide="alert-triangle" class="h-3 w-3 shrink-0 mt-0.5"></i><span>${isArAd
                      ? `ميزانية Meta (${fmtUsd(metaBudgetRaw)}) أقل من المبلغ المحجوز على وصولات هذا الإعلان (${fmtUsd(committedUSD)})، لذلك تُترك الميزانية للتعديل اليدوي. صحّح مبلغ الوصل أو الميزانية في Meta.`
                      : `Meta's budget (${fmtUsd(metaBudgetRaw)}) is lower than the money already reserved on this ad's receipts (${fmtUsd(committedUSD)}), so the budget stays editable. Fix the receipt amount or the budget in Meta.`}</span></div>` : ''}`;
                    })()}
                    <input type="hidden" id="ad-driver-budget-rate" value="${Security.escapeHtml(String(adData.exchangeRate || state.defaultExchangeRate || 1))}" />
                    <div id="ad-driver-budget-summary" class="text-[11px] text-violet-600 dark:text-violet-300"></div>
                    <div class="text-[11px] text-amber-700 dark:text-amber-300">
                      ${isArAd
                        ? 'سيظهر هذا المبلغ كدين على العميل حتى تسجيل الدفع. لاحقاً عدّل الإعلان إلى «مدفوع» واربط وصل العميل.'
                        : 'This amount appears as customer debt until payment is recorded. Later edit the ad to Paid and link the customer receipt.'}
                    </div>
                  </div>
                  <div id="ad-driver-select" class="hidden"></div>
                  <div id="ad-temp-receipt-link" class="hidden mt-2 p-3 bg-white dark:bg-slate-900 rounded-lg border border-violet-200 dark:border-violet-800 space-y-3">
                    <label for="ad-temp-receipt-id" id="ad-linked-receipt-label" class="block text-xs font-bold text-violet-700 dark:text-violet-300">${adData.collectionMethod === 'in_shop' ? (isArAd ? 'ربط وصل غير مدفوع في المحل' : 'Link Unpaid In-Shop Receipt') : (isArAd ? 'ربط وصل توصيل (D#)' : 'Link Delivery Receipt (D#)')}</label>
                    <select id="ad-temp-receipt-id" aria-describedby="ad-temp-receipt-hint ad-linked-receipt-help ad-linked-receipt-change" class="w-full min-h-11 border border-slate-200 px-3 py-2 rounded-lg text-sm" onchange="onAdTempReceiptChange(this.value)">
                      <option value="">${isArAd ? 'اختر وصلاً معلقاً...' : 'Select pending receipt...'}</option>
                    </select>
                    <div id="ad-temp-receipt-hint" class="text-xs text-slate-500"></div>
                    <div id="ad-linked-receipt-help" class="hidden text-[11px] text-amber-700 dark:text-amber-300"></div>
                    <div id="ad-linked-receipt-change" role="status" aria-live="polite" class="hidden rounded-lg border border-blue-200 dark:border-blue-800 bg-blue-50 dark:bg-blue-900/20 p-2 text-[11px] font-medium text-blue-800 dark:text-blue-200"></div>
                    <input type="hidden" id="ad-linked-receipt-id" value="${adData.linkedDeliveryReceiptId || adData.receiptId || ''}" />
                    
                    <!-- Due Amount Usage Section -->
                    <div id="ad-due-amount-section" class="hidden p-3 bg-violet-50 rounded-lg border border-violet-200 space-y-2">
                      <div class="flex items-center justify-between">
                        <span id="ad-due-title" class="text-xs font-semibold text-violet-700">${isArAd ? 'استخدام رصيد من الوصل المستحق' : 'Use Credit from Due Receipt'}</span>
                        <span id="ad-due-available" class="text-xs text-violet-600 font-medium">${isArAd ? 'المتاح: $0.00' : 'Available: $0.00'}</span>
                  </div>
                      <div class="grid grid-cols-2 gap-2">
                        <div>
                          <label id="ad-due-amount-label" class="block text-[10px] text-slate-500 mb-1">${isArAd ? 'الصرف المخطط ($)' : 'Planned Spend (USD)'}</label>
                          <input type="text" id="ad-due-amount-to-use" inputmode="decimal" class="w-full border border-violet-300 px-3 py-2 rounded-lg text-sm bg-white" placeholder="0.00" oninput="sanitizeMoneyInput(this); onAdDueAmountChange()" onfocus="this.select()" />
                </div>
                        <div>
                          <label class="block text-[10px] text-slate-500 mb-1">${isArAd ? 'استخدام الكل' : 'Use All'}</label>
                          <button type="button" onclick="useAllDueAmount()" class="w-full bg-violet-600 text-white px-3 py-2 rounded-lg text-sm font-medium hover:bg-violet-700">
                            ${isArAd ? 'استخدام كامل الرصيد' : 'Use Full Credit'}
                          </button>
                        </div>
                      </div>
                      <div id="ad-due-summary" class="text-[10px] text-slate-500"></div>
                    </div>
                    
                    <!-- Merge with Paid Funds Toggle -->
                    <div id="ad-merge-funds-toggle" class="hidden">
                      <button type="button" onclick="toggleMergePaidFunds()" class="flex items-center gap-2 text-xs text-blue-600 hover:text-blue-700 font-medium">
                        <i data-lucide="plus-circle" class="w-4 h-4" id="ad-merge-icon"></i>
                        <span id="ad-merge-text">${isArAd ? 'إضافة أموال من وصل مدفوع' : 'Add Paid Receipt Funds'}</span>
                      </button>
                    </div>
                    
                    <!-- Merged Paid Funds Section (hidden by default) -->
                    <div id="ad-merged-paid-funds" class="hidden mt-2 p-3 bg-blue-50 rounded-lg border border-blue-200 space-y-2">
                      <div class="flex items-center justify-between">
                        <span class="text-xs font-bold text-blue-700">${isArAd ? 'استخدام أموال وصل مدفوع أيضاً' : 'Also Use Paid Receipt Funds'}</span>
                        <button type="button" onclick="addAdFundingAllocationForMerge()" class="text-xs bg-blue-600 text-white px-2 py-1 rounded-lg font-medium hover:bg-blue-700">
                          ${isArAd ? '+ إضافة وصل' : '+ Add Receipt'}
                        </button>
                      </div>
                      <div id="ad-merged-funding-list" class="space-y-2 bg-white rounded-lg p-2 min-h-[40px]">
                        <div class="text-xs text-slate-400 text-center py-1">${isArAd ? 'اضغط "+ إضافة وصل" لاستخدام الأموال المدفوعة' : 'Click "+ Add Receipt" to use paid funds'}</div>
                      </div>
                      <div id="ad-merged-funding-summary" class="text-xs text-blue-600 font-medium"></div>
                    </div>
                  </div>
                </div>
              </div>
            </div>

            <!-- UNPAID FINANCIAL -->
            <div id="ad-unpaid-financial" class="${adPaymentState === 'paid' ? 'hidden' : (adPaymentState === 'not_paid' && (adData.collectionMethod === 'driver' || hasLinkedShopReceipt) ? 'hidden' : '')}">
              <div class="p-4 rounded-xl bg-slate-50 dark:bg-slate-800/50 border border-slate-200 dark:border-slate-700 space-y-2">
                <div class="flex justify-between items-center">
                  <span class="text-xs font-bold text-slate-600">${isArAd ? 'التفاصيل المالية' : 'Financial Details'}</span>
                  <button type="button" onclick="addReceiptPaymentSplit()" class="min-h-11 inline-flex items-center px-2 text-xs text-emerald-600 font-medium">${isArAd ? '+ إضافة تقسيم' : '+ Add Split'}</button>
                </div>
                <div id="receipt-financial-section">
                  ${renderReceiptFinancials(
                    adData.collectionPayments && adData.collectionPayments.length ? adData.collectionPayments : [{
                      // Round-trips to the ad's USD credit: amount = LYD, rate1 = 1, rate2 =
                      // the ad's rate (amount=USD at the default rate cut it ~10x, audit HIGH #3).
                      method: adData.paymentMethod || PAYMENT_METHODS[0],
                      amount: adData.amountLocal || ((adData.amountUSD || 0) * (adData.exchangeRate || state.defaultExchangeRate || 1)),
                      rate: 1,
                      rate2: adData.exchangeRate || state.defaultExchangeRate,
                      collectionType: 'office',
                      deliveryPersonId: adData.deliveryPersonId || ''
                    }],
                    adData.collectionPayments && adData.collectionPayments.length ? adData.collectionPayments : [{
                      // The same round-trip row as above.
                      method: adData.paymentMethod || PAYMENT_METHODS[0],
                      amount: adData.amountLocal || ((adData.amountUSD || 0) * (adData.exchangeRate || state.defaultExchangeRate || 1)),
                      rate: 1,
                      rate2: adData.exchangeRate || state.defaultExchangeRate,
                      collectionType: 'office',
                      deliveryPersonId: adData.deliveryPersonId || ''
                    }],
                    deliveryUsers
                  )}
                </div>
              </div>
            </div>

            <!-- SECTION 3: Receipt Funding (PAID ONLY) -->
            <div id="ad-receipt-funding-section" class="${adPaymentState === 'paid' ? '' : 'hidden'} bg-gradient-to-r from-blue-50 to-indigo-50 dark:from-blue-900/20 dark:to-indigo-900/20 rounded-xl p-4 space-y-3 border border-blue-200 dark:border-blue-800">
              <div class="flex items-center justify-between">
                <div class="text-xs font-bold text-blue-700 dark:text-blue-400 uppercase tracking-wider flex items-center gap-2">
                  <span class="w-5 h-5 rounded-full bg-blue-600 text-white flex items-center justify-center text-[10px]">3</span>
                  ${isArAd ? 'تمويل من الوصولات' : 'Receipt Funding'}
                </div>
                <button type="button" onclick="addAdFundingAllocation()" class="text-xs bg-blue-600 text-white px-2 py-1 rounded-lg font-medium hover:bg-blue-700">
                  ${isArAd ? '+ إضافة وصل' : '+ Add Receipt'}
                </button>
              </div>
              <div id="ad-driver-settlement-hint" class="hidden p-2 rounded-lg bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-800 text-xs text-amber-700 dark:text-amber-300">
                ${isArAd
                  ? `المبلغ المطلوب تسويته: <strong>${fmtUsd(adSettleTargetUSD)}</strong>. يجب أن يساوي مجموع الوصولات المدفوعة هذا المبلغ.`
                  : `Amount to settle: <strong>${fmtUsd(adSettleTargetUSD)}</strong>. Paid receipt funding must total this amount.`}
              </div>
              <div id="ad-funding-list" class="space-y-2 bg-white dark:bg-slate-900 rounded-lg p-2 min-h-[60px]">
                <div class="text-xs text-slate-400 text-center py-2">${isArAd ? 'اختر صفحة وعميلاً أولاً' : 'Select a page & customer first'}</div>
              </div>
              <div id="ad-funding-change-notice" role="status" aria-live="polite" class="hidden rounded-lg border border-blue-200 dark:border-blue-800 bg-blue-50 dark:bg-blue-900/20 p-2 text-xs font-medium text-blue-800 dark:text-blue-200"></div>
              <div id="ad-mixed-receipt-shortfall-panel" class="hidden rounded-lg border border-amber-200 dark:border-amber-800 bg-amber-50 dark:bg-amber-900/20 p-2 space-y-1">
                <button type="button" onclick="startAdMixedReceiptFunding()" class="w-full min-h-11 flex items-center justify-center gap-2 text-xs font-semibold text-amber-700 dark:text-amber-300 hover:text-amber-800 py-1">
                  <i data-lucide="split" class="w-4 h-4"></i>
                  <span id="ad-mixed-receipt-shortfall-label">${isArAd ? 'استخدام وصل غير مدفوع لتغطية الفرق' : 'Use an Unpaid Receipt for the Difference'}</span>
                </button>
                <p id="ad-mixed-receipt-shortfall-help" class="text-[10px] text-center text-amber-600 dark:text-amber-400">
                  ${isArAd ? 'إذا كان رصيد الوصل المدفوع أقل من ميزانية الإعلان، سيبقى الفرق ديناً على العميل.' : 'If paid receipt credit is short, only the difference stays as customer debt.'}
                </p>
              </div>
              <div id="ad-funding-summary" class="text-xs text-blue-600 font-medium"></div>
            </div>

            <!-- SECTION 4: Dates -->
            <div class="bg-gradient-to-r from-purple-50 to-pink-50 dark:from-purple-900/20 dark:to-pink-900/20 rounded-xl p-4 space-y-3 border border-purple-200 dark:border-purple-800">
              <div class="text-xs font-bold text-purple-700 dark:text-purple-400 uppercase tracking-wider flex items-center gap-2">
                <span class="w-5 h-5 rounded-full bg-purple-600 text-white flex items-center justify-center text-[10px]">4</span>
                ${isArAd ? 'مدة الإعلان' : 'Ad Duration'}
              </div>
              <div class="grid grid-cols-1 sm:grid-cols-3 gap-2">
                <div>
                  <label class="block text-xs text-slate-500 mb-1">${isArAd ? 'البداية' : 'Start'}</label>
                  <input type="date" id="ad-start-date" value="${Security.escapeHtml(adData.startDate ? _localDateInputValue(adData.startDate) : getTodayDateString())}" class="w-full bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-600 px-2 py-2 rounded-lg text-sm" onchange="updateAdDays()" />
                </div>
                <div>
                  <label class="block text-xs text-slate-500 mb-1">${isArAd ? 'النهاية' : 'End'}</label>
                  <input type="date" id="ad-end-date" value="${Security.escapeHtml(adData.endDate ? _localDateInputValue(adData.endDate) : getTodayDateString())}" class="w-full bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-600 px-2 py-2 rounded-lg text-sm" onchange="updateAdDays()" />
                </div>
                <div>
                  <label class="block text-xs text-slate-500 mb-1">${isArAd ? 'الأيام' : 'Days'}</label>
                  <input type="number" id="ad-days" min="0" class="w-full bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-600 px-2 py-2 rounded-lg text-sm" value="${Security.escapeHtml(String(durationDaysDefault ?? ''))}" oninput="updateAdEndDateFromDays()" />
                </div>
              </div>
            </div>

            <!-- SECTION 5: Photos -->
            <div data-photo-paste-target="ad" tabindex="0" class="bg-gradient-to-r from-orange-50 to-amber-50 dark:from-orange-900/20 dark:to-amber-900/20 rounded-xl p-4 space-y-3 border border-orange-200 dark:border-orange-800 focus:outline-none focus:ring-2 focus:ring-orange-500">
              <div class="flex flex-wrap items-center justify-between gap-2">
                <div class="text-xs font-bold text-orange-700 dark:text-orange-400 uppercase tracking-wider flex items-center gap-2">
                  <span class="w-5 h-5 rounded-full bg-orange-600 text-white flex items-center justify-center text-[10px]">5</span>
                  ${isArAd ? 'الصور' : 'Photos'}
                </div>
                ${canModifyAdPhotosInCurrentModal() ? `<div class="flex flex-wrap items-center gap-2">
                  <button type="button" onclick="takeNativePhoto('ad')" class="min-h-11 px-3 rounded-lg border border-orange-300 dark:border-orange-700 text-xs font-bold text-orange-700 dark:text-orange-300 hover:bg-orange-100 dark:hover:bg-orange-900/30 flex items-center gap-1.5">
                    <i data-lucide="camera" class="w-3.5 h-3.5"></i>${isArAd ? 'الكاميرا' : 'Camera'}
                  </button>
                  <button type="button" onclick="pastePhotoFromClipboard('ad')" class="min-h-11 px-3 rounded-lg border border-orange-300 dark:border-orange-700 text-xs font-bold text-orange-700 dark:text-orange-300 hover:bg-orange-100 dark:hover:bg-orange-900/30 flex items-center gap-1.5">
                    <i data-lucide="clipboard-paste" class="w-3.5 h-3.5"></i>${isArAd ? 'لصق صورة' : 'Paste photo'}
                  </button>
                  <label class="min-h-11 px-3 rounded-lg bg-orange-600 text-white text-xs font-bold cursor-pointer hover:bg-orange-700 flex items-center gap-1.5">
                    <i data-lucide="upload" class="w-3.5 h-3.5"></i>${isArAd ? 'رفع' : 'Upload'}
                    <input type="file" accept="image/*" multiple class="hidden" onchange="uploadAdPhotos(this.files); this.value=''" />
                  </label>
                </div>` : ''}
              </div>
              <div id="ad-photo-previews" class="grid grid-cols-4 gap-2 min-h-[40px] bg-white dark:bg-slate-900 rounded-lg p-2">
                <div class="text-xs text-slate-400 col-span-4 text-center py-2">${isArAd ? 'لا توجد صور بعد' : 'No photos yet'}</div>
              </div>
              ${canModifyAdPhotosInCurrentModal() ? `<p class="text-[11px] text-orange-700/80 dark:text-orange-300/80">${isArAd ? 'يمكنك أيضاً نسخ صورة والضغط على Ctrl+V داخل النموذج.' : 'You can also copy an image and press Ctrl+V in this form.'}</p>` : ''}
            </div>

            <!-- SECTION 6: Links -->
            <div class="bg-gradient-to-r from-cyan-50 to-teal-50 dark:from-cyan-900/20 dark:to-teal-900/20 rounded-xl p-4 space-y-3 border border-cyan-200 dark:border-cyan-800">
              <div class="flex items-center justify-between">
                <div class="text-xs font-bold text-cyan-700 dark:text-cyan-400 uppercase tracking-wider flex items-center gap-2">
                  <span class="w-5 h-5 rounded-full bg-cyan-600 text-white flex items-center justify-center text-[10px]">6</span>
                  ${isArAd ? 'روابط الإعلان' : 'Ad Links'}
                </div>
                <div class="flex flex-wrap items-center gap-2">
                  <button type="button" onclick="pasteAdLinkFromClipboard()" class="min-h-11 px-3 rounded-lg border border-cyan-300 dark:border-cyan-700 text-xs font-bold text-cyan-700 dark:text-cyan-300 hover:bg-cyan-100 dark:hover:bg-cyan-900/30 flex items-center gap-1.5">
                    <i data-lucide="clipboard-paste" class="w-3.5 h-3.5"></i>${isArAd ? 'لصق رابط' : 'Paste link'}
                  </button>
                  <button type="button" onclick="addAdLinkInput('')" class="min-h-11 px-3 rounded-lg bg-cyan-600 text-white text-xs font-bold hover:bg-cyan-700 flex items-center gap-1.5">
                    ${isArAd ? '+ إضافة رابط' : '+ Add Link'}
                  </button>
                </div>
              </div>
              <div id="ad-links-list" class="space-y-2">
                ${(adData.adLinks || (adData.adLink ? [adData.adLink] : [''])).map(link => `
                  <div class="ad-link-row flex space-x-2 items-center">
                    <input type="url" class="ad-link-input flex-1 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-600 px-3 py-2 rounded-lg text-sm" placeholder="https://..." value="${Security.escapeHtml(link || '')}" />
                    <button type="button" class="text-rose-500 hover:text-rose-700 p-1" onclick="this.closest('.ad-link-row').remove()">
                      <i data-lucide="trash-2" class="w-4 h-4"></i>
                    </button>
                  </div>
                `).join('')}
              </div>
            </div>

          </form>

          <!-- FIXED FOOTER -->
          <div class="flex-shrink-0 pt-4 border-t border-slate-200 dark:border-slate-700 flex gap-3">
            <button type="submit" form="modal-form" class="flex-1 bg-gradient-to-r from-indigo-600 to-purple-600 hover:from-indigo-700 hover:to-purple-700 text-white px-4 py-3 rounded-xl font-bold text-sm shadow-lg">
              <i data-lucide="check" class="w-4 h-4 inline mr-2"></i>${isArAd ? (isEdit ? 'حفظ التغييرات' : 'إنشاء إعلان') : (isEdit ? 'Save Changes' : 'Create Ad')}
            </button>
            <button type="button" onclick="closeModal()" class="px-6 py-3 rounded-xl font-medium text-sm bg-slate-100 dark:bg-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-200">
              ${isArAd ? 'إلغاء' : 'Cancel'}
            </button>
          </div>
        </div>
      `;
      break;
    case 'user':
      const userData = state.modalData || {};
      const isAdminEditor = isCurrentUserAdmin();
      const isSelfEdit = isEdit && String(userData.id || '') === String(state.currentUser?.id || '');
      // Server rules: users.changeRole picks non-admin roles, never your own; only an Admin grants Admin;
      // a colleague holding a grant you lack is never re-roled or password-reset by you.
      const targetOutranks = isEdit && !isAdminEditor && _targetOutranksEditor(userData);
      const canPickRole = isAdminEditor || (!isSelfEdit && canManageUsersAction('changeRole') && !targetOutranks);
      const canOpenPerms = canManageUsersAction('managePermissions');
      const userPermSummary = isEdit && !isAdminRole(userData.role) ? getPermissionSummary(userData.permissions || {}) : null;
      const isArU = state.language === 'ar';
      // The one role the select marks and the card shows. With none marked a browser takes the first
      // enabled option, 'Admin' for an Admin editor: Add User and Ads Studio's "Customer login" made
      // Admins while the card read Employee. New users start as Employee (what any users.add holder may
      // create); an edit keeps the stored role, whatever its letter case ('delivery' stays Delivery).
      const formRole = (isEdit && USER_ROLES.find(r => r.toLowerCase() === String(userData.role || '').trim().toLowerCase())) || 'Employee';
      modalContent = `
        <div class="flex items-center justify-between mb-6">
          <div class="flex items-center space-x-3">
            <div class="w-12 h-12 rounded-2xl bg-gradient-to-br from-indigo-500 to-purple-600 flex items-center justify-center text-white text-xl font-bold shadow-lg">
              ${userData.name ? userData.name.charAt(0) : '<i data-lucide="user-plus" class="w-6 h-6"></i>'}
            </div>
            <div>
              <h2 class="text-xl font-bold text-slate-800 dark:text-white">${isArU ? (isEdit ? (isSelfEdit ? 'تعديل الملف الشخصي' : 'تعديل مستخدم') : 'إضافة مستخدم جديد') : (isEdit ? (isSelfEdit ? 'Edit Profile' : 'Edit User') : 'Add New User')}</h2>
              <p class="text-xs text-slate-500">${isArU ? (isEdit ? (isSelfEdit ? 'حدّث بيانات ملفك الشخصي' : 'حدّث بيانات المستخدم وصلاحياته') : 'إنشاء حساب مع صلاحيات') : (isEdit ? (isSelfEdit ? 'Update your profile details' : 'Update user details and access') : 'Create account with permissions')}</p>
            </div>
          </div>
          <button type="button" onclick="closeModal()" class="w-8 h-8 rounded-lg bg-slate-100 dark:bg-slate-700 flex items-center justify-center hover:bg-slate-200 dark:hover:bg-slate-600 transition-colors">
            <i data-lucide="x" class="w-4 h-4 text-slate-500"></i>
          </button>
        </div>
        
        <form id="modal-form" class="space-y-5">
          <div class="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div>
              <label class="block text-xs font-bold text-slate-600 dark:text-slate-400 uppercase mb-2">${isArU ? 'الاسم الكامل *' : 'Full Name *'}</label>
              <input type="text" id="user-name" value="${Security.escapeHtml(userData.name || '')}" required class="w-full glass-input px-4 py-2.5 rounded-xl" placeholder="John Doe" />
            </div>
            <div>
              <label class="block text-xs font-bold text-slate-600 dark:text-slate-400 uppercase mb-2">${isArU ? 'البريد الإلكتروني *' : 'Email Address *'}</label>
              <input type="email" id="user-email" dir="ltr" lang="en" inputmode="email" autocapitalize="none" autocorrect="off" spellcheck="false" lang="en" inputmode="email" autocapitalize="none" autocorrect="off" spellcheck="false" value="${Security.escapeHtml(userData.email || '')}" required class="w-full glass-input px-4 py-2.5 rounded-xl" placeholder="john@company.com" />
            </div>
          </div>
          
          <div class="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div>
              <label class="block text-xs font-bold text-slate-600 dark:text-slate-400 uppercase mb-2">${isArU ? `كلمة المرور ${isEdit ? '(اتركها فارغة للإبقاء عليها)' : '*'}` : `Password ${isEdit ? '(leave blank to keep)' : '*'}`}</label>
              <input type="password" id="user-password" dir="ltr" lang="en" autocapitalize="none" autocorrect="off" spellcheck="false" ${!isEdit ? 'required' : ''} ${isEdit && !isSelfEdit && typeof canManageUsersAction === 'function' && (!canManageUsersAction('resetPassword') || _targetOutranksEditor(userData, true)) ? 'disabled' : ''} class="w-full glass-input px-4 py-2.5 rounded-xl" placeholder="${isEdit ? '••••••••' : (isArU ? 'على الأقل 8 أحرف' : 'Min. 8 characters')}" />
            </div>
            <div>
              <label class="block text-xs font-bold text-slate-600 dark:text-slate-400 uppercase mb-2">${isArU ? 'الدور *' : 'Role *'}</label>
              <select id="user-role" onchange="updateUserRoleInfo(this.value)" class="w-full glass-input px-4 py-2.5 rounded-xl" ${canPickRole ? '' : 'disabled'}>
                ${USER_ROLES.map(r => `<option value="${r}" ${formRole === r ? 'selected' : ''}${r === 'Admin' && !isAdminEditor ? ' disabled' : ''}>${isArU ? ({ 'Admin': 'أدمن', 'Employee': 'موظف', 'Delivery': 'توصيل' }[r] || r) : r}</option>`).join('')}
              </select>
              ${!canPickRole ? `
                <div class="mt-1 text-[11px] text-slate-400">
                  ${state.language === 'ar' ? 'تغيير الدور يحتاج صلاحية تغيير الدور' : 'Changing the role needs the Change Role permission'}
                </div>
              ` : ''}
            </div>
          </div>
          
          ${!isEdit && isAdminEditor ? `
            <div class="rounded-xl border border-cyan-200 bg-cyan-50 p-4 dark:border-cyan-800 dark:bg-cyan-900/20">
              <label class="mb-2 block text-xs font-bold uppercase text-cyan-800 dark:text-cyan-200">${isArU ? 'نوع الوصول' : 'Access preset'}</label>
              <select id="user-access-preset" class="glass-input min-h-12 w-full rounded-xl px-4">
                <option value="adsStudioCustomer" ${window._newUserAccessPreset === 'adsStudioCustomer' ? 'selected' : ''}>${isArU ? 'عميل استوديو الإعلانات — يرى حملاته فقط' : 'Ads Studio customer — own campaigns only'}</option>
                <option value="salesAgent" ${window._newUserAccessPreset !== 'adsStudioCustomer' ? 'selected' : ''}>${isArU ? 'موظف مبيعات' : 'Sales employee'}</option>
                <option value="adsStudioReviewer">${isArU ? 'مراجع حملات العملاء' : 'Ads Studio reviewer'}</option>
                <option value="clothesSubscriber">${isArU ? 'مشترك نظام الملابس' : 'Clothes System subscriber'}</option>
                <option value="viewer">${isArU ? 'قراءة فقط' : 'Read only'}</option>
              </select>
              <p class="mt-2 text-xs text-cyan-700 dark:text-cyan-300">${isArU ? 'حساب عميل استوديو الإعلانات لا يحصل على صلاحية الإعلانات الداخلية أو الوصلات أو بيانات العملاء.' : 'An Ads Studio customer receives no access to internal Ads, Receipts, or customer records.'}</p>
            </div>
          ` : ''}

          <div id="role-info" class="p-4 rounded-xl bg-slate-50 dark:bg-slate-800/50 border border-slate-200 dark:border-slate-700">
            <div class="flex items-center space-x-3">
              <div id="role-icon" class="w-10 h-10 rounded-xl flex items-center justify-center ${isAdminRole(formRole) ? 'bg-amber-100 dark:bg-amber-900/30' : isDeliveryRole(formRole) ? 'bg-cyan-100 dark:bg-cyan-900/30' : 'bg-emerald-100 dark:bg-emerald-900/30'}">
                <i data-lucide="${isAdminRole(formRole) ? 'crown' : isDeliveryRole(formRole) ? 'truck' : 'user-check'}" class="w-5 h-5 ${isAdminRole(formRole) ? 'text-amber-600' : isDeliveryRole(formRole) ? 'text-cyan-600' : 'text-emerald-600'}"></i>
              </div>
              <div class="flex-1">
                <div id="role-title" class="font-bold text-sm text-slate-700 dark:text-slate-300">
                  ${isAdminRole(formRole) ? (isArU ? 'أدمن كامل الصلاحيات' : 'Full Administrator') : isDeliveryRole(formRole) ? (isArU ? 'سائق توصيل' : 'Delivery Driver') : (isArU ? 'موظف' : 'Employee')}
                </div>
                <div id="role-desc" class="text-xs text-slate-500">
                  ${isAdminRole(formRole) ? (isArU ? 'وصول كامل لجميع الميزات. بلا قيود.' : 'Complete access to all features. No restrictions.') : isDeliveryRole(formRole) ? (isArU ? 'وصول لعمليات التوصيل فقط.' : 'Access to delivery operations only.') : (isArU ? 'وصول موظف قياسي. يمكن تخصيص الصلاحيات بعد الإنشاء.' : 'Standard employee access. Customize permissions after creation.')}
                </div>
              </div>
              ${isAdminRole(formRole) ? `
                <span class="px-2 py-1 rounded-lg bg-amber-100 dark:bg-amber-900/30 text-amber-700 dark:text-amber-300 text-xs font-bold">${isArU ? 'وصول كامل' : 'ALL ACCESS'}</span>
              ` : ''}
            </div>
          </div>
          
          ${isEdit && !isAdminRole(userData.role) && userPermSummary ? `
            <div class="p-4 rounded-xl bg-purple-50 dark:bg-purple-900/20 border border-purple-200 dark:border-purple-800">
              <div class="flex items-center justify-between mb-3">
                <div class="flex items-center space-x-2">
                  <i data-lucide="shield" class="w-4 h-4 text-purple-600"></i>
                  <span class="text-sm font-bold text-purple-700 dark:text-purple-300">${isArU ? 'الصلاحيات الحالية' : 'Current Permissions'}</span>
                </div>
                <span class="text-xs font-bold text-purple-600">${userPermSummary.granted}/${userPermSummary.total} ${isArU ? 'ممنوحة' : 'granted'}</span>
              </div>
              <div class="w-full h-2 bg-purple-200 dark:bg-purple-800 rounded-full overflow-hidden mb-3">
                <div class="h-full bg-gradient-to-r from-purple-500 to-indigo-500 rounded-full" style="width: ${userPermSummary.percentage}%"></div>
              </div>
              ${canOpenPerms ? `
              <button type="button" onclick="closeModal(); setTimeout(() => showPermissionsModal('${userData.id}'), 200)" class="w-full py-2 rounded-lg text-xs font-bold text-purple-600 hover:bg-purple-100 dark:hover:bg-purple-800/30 transition-colors flex items-center justify-center space-x-2">
                <i data-lucide="settings" class="w-3 h-3"></i>
                <span>${isArU ? 'إدارة الصلاحيات التفصيلية' : 'Manage Detailed Permissions'}</span>
              </button>
              ` : `
                <div class="text-[11px] text-slate-500 text-center">
                  ${state.language === 'ar' ? 'تعديل الصلاحيات يحتاج صلاحية إدارة الصلاحيات' : 'Changing permissions needs the Manage Permissions permission'}
                </div>
              `}
            </div>
          ` : !isEdit ? `
            <div class="p-4 rounded-xl bg-blue-50 dark:bg-blue-900/20 border border-blue-200 dark:border-blue-800">
              <div class="flex items-start space-x-3">
                <i data-lucide="info" class="w-5 h-5 text-blue-600 mt-0.5"></i>
                <div>
                  <div class="text-sm font-bold text-blue-700 dark:text-blue-300">${isArU ? 'إعداد الصلاحيات' : 'Permissions Setup'}</div>
                  <p class="text-xs text-blue-600 dark:text-blue-400 mt-1">
                    ${!canOpenPerms ? (isArU ? 'يبدأ الحساب الجديد بلا صلاحيات؛ يمنحها الأدمن.' : 'The new account starts with no permissions; an Admin grants them.') : isArU ? 'بعد إنشاء هذا المستخدم، يمكنك ضبط صلاحياته التفصيلية. سيتم تعيين صلاحيات افتراضية حسب دوره.' : `After creating this user, you'll be able to configure their detailed permissions. Default permissions will be assigned based on their role.`}
                  </p>
                </div>
              </div>
            </div>
          ` : ''}
          
          <div class="flex space-x-3 pt-2">
            <button type="submit" class="flex-1 btn-shine bg-gradient-to-r from-indigo-600 to-purple-600 text-white px-4 py-3 rounded-xl font-bold flex items-center justify-center space-x-2">
              <i data-lucide="${isEdit ? 'save' : 'user-plus'}" class="w-4 h-4"></i>
              <span>${isArU ? (isEdit ? 'حفظ التغييرات' : 'إنشاء مستخدم') : (isEdit ? 'Save Changes' : 'Create User')}</span>
            </button>
            <button type="button" onclick="closeModal()" class="px-6 py-3 bg-slate-200 dark:bg-slate-700 rounded-xl font-bold hover:bg-slate-300 dark:hover:bg-slate-600 transition-colors">${isArU ? 'إلغاء' : 'Cancel'}</button>
          </div>
        </form>
      `;
      break;
    case 'page':
      const pageData = state.modalData || {};
      const pageCustomers = getVisibleRecords(state.customers);
      const existingCustomerIds = pageData.customerIds || [];
      const isAdminPage = isAdminRole(state.currentUser?.role);
      const isArP = state.language === 'ar';

      if (pageCustomers.length === 0) {
        modalContent = `
          <h2 class="text-2xl font-bold mb-4">${isArP ? 'إضافة صفحة' : 'Add Page'}</h2>
          <div class="text-center py-8">
            <i data-lucide="alert-circle" class="w-12 h-12 mx-auto text-amber-500 mb-4"></i>
            <p class="text-slate-600 dark:text-slate-400 mb-4">${isArP ? 'لا يوجد عملاء. الرجاء إضافة عميل أولاً.' : 'No customers found. Please add a customer first.'}</p>
            <button onclick="closeModal(); navigateTo('customers')" class="btn-shine bg-indigo-600 text-white px-4 py-2 rounded-xl font-bold">${isArP ? 'الذهاب إلى العملاء' : 'Go to Customers'}</button>
          </div>
        `;
      } else {
      modalContent = `
        <h2 class="text-2xl font-bold mb-4">${isArP ? (isEdit ? 'تعديل صفحة' : 'إضافة صفحة') : `${isEdit ? 'Edit' : 'Add'} Page`}</h2>
        <form id="modal-form" class="space-y-4">
          <div>
              <label class="block text-sm font-medium mb-2">${isArP ? 'اسم الصفحة *' : 'Page Name *'}</label>
            <input type="text" id="page-name" value="${Security.escapeHtml(pageData.name || '')}" required class="w-full glass-input px-4 py-2 rounded-xl" />
          </div>
          <!-- Category picker: same combobox pattern as the customer search
               below, plus one-tap chips for the most-used categories. -->
          <div>
              <label for="page-category" class="block text-sm font-medium mb-2">${isArP ? 'الفئة *' : 'Category *'}</label>
            ${(() => {
              const suggestions = getPageCategorySuggestions();
              const currentKey = pageCategoryKey(pageData.category || '');
              const chips = suggestions.slice(0, 6);
              return `
            ${chips.length ? `<div class="smart-filter-chips mb-2" aria-label="${isArP ? 'الفئات الأكثر استخداماً' : 'Most used categories'}">
              ${chips.map(item => `<button type="button" class="smart-filter-chip ${pageCategoryKey(item.label) === currentKey ? 'is-active' : ''}" aria-pressed="${pageCategoryKey(item.label) === currentKey}" data-category-action="pick" data-category-value="${Security.escapeHtml(item.label)}">${Security.escapeHtml(item.label)}</button>`).join('')}
            </div>` : ''}
            <div class="relative">
              <input type="text" id="page-category" role="combobox" aria-expanded="false" aria-controls="page-category-dropdown" aria-autocomplete="list" autocomplete="off" maxlength="80" enterkeyhint="done" value="${Security.escapeHtml(pageData.category || '')}" required class="w-full glass-input px-4 py-2 rounded-xl" placeholder="${isArP ? 'اكتب أو اختر فئة...' : 'Type or choose a category...'}" oninput="filterPageCategories()" onfocus="showPageCategoryDropdown()" />
              <div id="page-category-dropdown" role="listbox" class="absolute z-20 mt-1 w-full max-w-[calc(100vw-2rem)] glass-panel rounded-lg shadow-xl max-h-60 overflow-y-auto hidden"></div>
            </div>`;
            })()}
          </div>

            <div class="p-4 bg-blue-50 dark:bg-blue-900/20 rounded-xl border border-blue-200 dark:border-blue-800">
              <div class="flex items-center space-x-2 mb-3">
                <i data-lucide="users" class="w-4 h-4 text-blue-600"></i>
                <label class="text-sm font-bold text-blue-900 dark:text-blue-100">${isArP ? 'ربط بعميل (أو عملاء) *' : 'Link to Customer(s) *'}</label>
              </div>
              
              ${!isAdminPage ? `
                <div class="mb-3 p-2 bg-amber-100 dark:bg-amber-900/20 rounded-lg">
                  <p class="text-xs text-amber-800 dark:text-amber-200">
                    <i data-lucide="info" class="w-3 h-3 inline mr-1"></i>
                    ${isArP ? 'يمكنك ربط الصفحة بعميل واحد فقط' : 'You can only link a page to one customer'}
                  </p>
                </div>
              ` : ''}
              
              <div class="relative mb-3">
                <input 
                  type="text" 
                  id="page-customer-search" 
                  placeholder="${isArP ? 'ابحث عن عميل...' : 'Search for customer...'}"
                  class="w-full glass-input px-4 py-2 rounded-xl"
                  oninput="filterPageCustomers()"
                  onfocus="showPageCustomerDropdown()"
                />
                <div id="page-customer-dropdown" class="absolute z-20 mt-1 w-full glass-panel rounded-lg shadow-xl max-h-60 overflow-y-auto hidden">
                  ${pageCustomers.slice(0, PICKER_DROPDOWN_LIMIT).map(c => `
                    <div class="customer-option px-4 py-3 hover:bg-indigo-50 dark:hover:bg-indigo-900/30 rounded-lg cursor-pointer transition-colors border-b border-slate-100 dark:border-slate-800 last:border-0" data-record-action="select-page-customer" data-record-id="${Security.escapeHtml(String(c.id || ''))}" data-admin="${isAdminPage}">
                      <div class="font-medium text-slate-800 dark:text-white">${Security.escapeHtml(c.name || '')}</div>
                      <div class="text-xs text-slate-500 mt-1">${Security.escapeHtml(platformLabel(c.platform))} • ${Security.escapeHtml(getCustomerPhoneEntries(c)[0]?.value || (isArP ? 'لا يوجد هاتف' : 'No phone'))}</div>
                    </div>
                  `).join('')}
                </div>
              </div>
              
              <div id="page-selected-customers" class="space-y-2">
                ${existingCustomerIds.map(cid => {
                  const customer = state.customers.find(c => c.id === cid);
                  return customer ? `
                    <div class="flex items-center justify-between p-3 bg-white dark:bg-slate-800 rounded-lg border border-indigo-200 dark:border-indigo-800 page-customer-item" data-customer-id="${Security.escapeHtml(String(cid || ''))}">
                      <div>
                        <div class="font-medium text-sm text-slate-800 dark:text-white">${Security.escapeHtml(customer.name || '')}</div>
                        <div class="text-xs text-slate-500">${Security.escapeHtml(platformLabel(customer.platform))}</div>
                      </div>
                      <button type="button" data-record-action="remove-page-customer" data-record-id="${Security.escapeHtml(String(cid || ''))}" class="text-rose-500 hover:text-rose-700">
                        <i data-lucide="x-circle" class="w-4 h-4"></i>
                      </button>
                    </div>
                  ` : '';
                }).join('')}
                <div id="page-no-customers" class="${existingCustomerIds.length > 0 ? 'hidden' : ''} text-sm text-slate-400 text-center py-4 border-2 border-dashed border-slate-200 dark:border-slate-700 rounded-lg">
                  ${isArP ? 'لم يتم اختيار عملاء بعد. الرجاء البحث واختيار عميل واحد على الأقل أعلاه.' : 'No customers selected yet. Please search and select at least one customer above.'}
                </div>
              </div>
              
                ${isAdminPage ? `
                <div id="page-multi-customer-warning" class="hidden mt-3 p-3 bg-rose-50 dark:bg-rose-900/20 rounded-lg border border-rose-200 dark:border-rose-800">
                  <div class="flex items-start space-x-2">
                    <i data-lucide="alert-triangle" class="w-4 h-4 text-rose-600 mt-0.5"></i>
                    <div>
                      <p class="text-xs font-bold text-rose-900 dark:text-rose-100">${isArP ? 'تحذير: عدة عملاء' : 'Warning: Multiple Customers'}</p>
                      <p class="text-xs text-rose-700 dark:text-rose-300 mt-1">${isArP ? 'هذه الصفحة مرتبطة بعدة عملاء. هذا غير شائع وقد يسبب التباساً. هل أنت متأكد أن هذا ما تريده؟' : 'This page is linked to multiple customers. This is uncommon and may cause confusion. Are you sure this is what you want?'}</p>
                    </div>
                  </div>
                </div>
              ` : ''}
            </div>
            
          <div class="flex space-x-3">
            <button type="submit" class="flex-1 btn-shine bg-indigo-600 text-white px-4 py-2 rounded-xl font-bold">${isArP ? (isEdit ? 'حفظ التغييرات' : 'إنشاء صفحة') : (isEdit ? 'Save Changes' : 'Create Page')}</button>
            <button type="button" onclick="closeModal()" class="flex-1 bg-slate-200 dark:bg-slate-700 px-4 py-2 rounded-xl font-bold">${isArP ? 'إلغاء' : 'Cancel'}</button>
          </div>
        </form>
      `;
      }
      break;
    case 'receipt':
      const receiptCustomers = getCustomersVisibleToCurrentUser();
      const receiptData = state.modalData || {};
      // An old job with no notPaidCollection still awaiting delivery opens as Delivery, not In Shop.
      const npCollection = receiptData.statusDetail?.notPaidCollection || (receiptData.status === 'Not Paid' && isDeliveryReceiptRecord(receiptData) && !['Office', 'Delivered', 'In Progress', 'Canceled'].includes(receiptData.deliveryStatus) ? 'delivery' : 'office');
      const isAdminReceipt = isCurrentUserAdmin();
      const existingPayments = _fillReceiptFormRows(receiptData);
      const receiptDeliveryUsers = getVisibleRecords(state.users).filter(u => isDeliveryRole(u.role));
      const isArR = state.language === 'ar';
      // Copy (not alias) the live record's photos so add/remove in the modal
      // does not mutate the saved receipt when the user cancels.
      _receiptPhotoUploadGeneration++;
      _receiptPhotoUploadsInFlight = 0;
      state.tempReceiptPhotos = getReceiptPhotoSources(receiptData);
      state.tempReceiptPhotosDirty = false;
      
      if (receiptCustomers.length === 0) {
        modalContent = `
          <h2 class="text-2xl font-bold mb-4">${isArR ? 'إضافة وصل' : 'Add Receipt'}</h2>
          <div class="text-center py-8">
            <i data-lucide="alert-circle" class="w-12 h-12 mx-auto text-amber-500 mb-4"></i>
            <p class="text-slate-600 dark:text-slate-400 mb-4">${isArR ? 'لا يوجد عملاء. الرجاء إضافة عميل أولاً.' : 'No customers found. Please add a customer first.'}</p>
            <button onclick="closeModal(); navigateTo('customers')" class="btn-shine bg-indigo-600 text-white px-4 py-2 rounded-xl font-bold">${isArR ? 'الذهاب إلى العملاء' : 'Go to Customers'}</button>
          </div>
        `;
      } else {
        // The picker's rows: one per phone, or one name-only row when the phones are hidden from this role.
        const phoneCustomerMap = getReceiptPhoneRows();
        
        modalContent = `
          <div class="space-y-3 max-h-[75vh] overflow-y-auto custom-scrollbar pr-1">
            <!-- The record this form edits, FROZEN at render time. Save reads
                 THIS, not the mutable global state.modalData, so a stray
                 browser-back/refresh that reloads a different receipt into
                 state.modalData can never redirect this save onto the wrong
                 record. Empty value = create a brand-new receipt. -->
            <input type="hidden" id="receipt-editing-id" value="${Security.escapeHtml(String(receiptData.id || ''))}" />
            ${(_newReceiptCarried && !receiptData.id) ? `
            <!-- Existing-balance mode: same full form, only tagged on save. -->
            <div class="p-3 rounded-lg" style="background:#fffbeb;border:1px solid #fcd34d">
              <div class="flex items-center gap-2 text-sm font-extrabold" style="color:#b45309">
                <i data-lucide="history" class="w-4 h-4"></i>
                ${isArR ? 'رصيد سابق' : 'Existing Balance'}
              </div>
              <div class="text-xs mt-1" style="color:#92400e">
                ${isArR
                  ? 'أدخل المبلغ المتبقّي لعميلٍ استهلك جزءاً من رصيده سابقاً. يُحتسب كإيراد ويمكنه تمويل الإعلانات.'
                  : "Enter the customer's REMAINING amount (they already used part of their balance elsewhere). It counts as revenue and can fund ads."}
              </div>
            </div>
            ` : ''}
            <div class="receipt-phone-search grid grid-cols-1 sm:grid-cols-2 gap-3 p-3 bg-slate-50 dark:bg-slate-900/50 rounded-lg">
              <div>
                <label class="block text-xs font-medium text-slate-500 mb-2 flex items-center">
                  <i data-lucide="phone" class="w-3 h-3 mr-1"></i>
                  ${isArR ? 'بحث برقم الهاتف...' : 'Search phone...'}
                </label>
                <input
                  type="text"
                  id="receipt-phone-search"
                  placeholder="${can('customers', 'viewContacts') ? (isArR ? 'اكتب رقم الهاتف...' : 'Type phone number...') : (isArR ? 'اكتب اسم العميل...' : 'Type the customer name...')}"
                  class="w-full glass-input px-3 py-2 rounded-lg text-sm"
                  oninput="filterReceiptPhones()"
                  onfocus="showReceiptPhoneDropdown()"
                />
                <div id="receipt-phone-dropdown" class="absolute z-20 mt-1 w-full sm:w-80 max-w-[calc(100vw-2rem)] glass-panel rounded-lg shadow-xl max-h-40 overflow-y-auto hidden">
                  ${phoneCustomerMap.slice(0, PICKER_DROPDOWN_LIMIT).map(item => `
                    <div class="touch-target px-3 py-2 hover:bg-indigo-50 dark:hover:bg-indigo-900/30 cursor-pointer phone-option" role="button" tabindex="0" data-phone="${Security.escapeHtml(item.phone)}" data-customer-id="${Security.escapeHtml(item.customer.id)}" onclick="selectReceiptPhone(this.dataset.phone, this.dataset.customerId)" onkeydown="if(event.key === 'Enter' || event.key === ' '){ event.preventDefault(); selectReceiptPhone(this.dataset.phone, this.dataset.customerId); }">
                      <div class="text-sm font-medium">${Security.escapeHtml(item.phone || '—')}</div>
                      <div class="text-xs text-slate-500">${Security.escapeHtml(item.customer.name)} - ${Security.escapeHtml(platformLabel(item.customer.platform))}</div>
                    </div>
                  `).join('')}
                </div>
              </div>
              <div>
                <label class="block text-xs font-medium text-slate-500 mb-2">${isArR ? 'اختر الهاتف أولاً...' : 'Select phone first...'}</label>
                <input type="text" id="receipt-customer-name" readonly class="w-full glass-input px-3 py-2 rounded-lg text-sm bg-slate-100 dark:bg-slate-800" placeholder="${isArR ? 'سيظهر العميل هنا' : 'Customer will appear here'}" />
                <input type="hidden" id="receipt-customer-id" value="${Security.escapeHtml(String(receiptData.customerId || ''))}" />
              </div>
            </div>

            <div class="px-1">
              <label class="block text-xs font-bold text-slate-600 dark:text-slate-400 mb-1.5">${isArR ? 'رقم الوصل' : 'Receipt Number'}</label>
              <input type="text" id="receipt-serial" value="${Security.escapeHtml(String(receiptData.serialNumber || receiptData.finalReceiptNo || receiptData.tempReceiptNo || ''))}" 
                class="w-full glass-input px-3 py-2 rounded-lg text-sm" 
                placeholder="${isArR ? 'مثال: 12345' : 'e.g., 12345'}"
                oninput="validateReceiptNumberInput(this)"
                onblur="checkReceiptNumberDuplicate(this)" />
              <div id="receipt-serial-error" class="hidden mt-1 text-xs text-rose-500 font-medium"></div>
              <div id="receipt-temp-hint" class="hidden mt-1 text-xs text-indigo-600 font-medium"></div>
            </div>

            <div class="px-1">
              <label class="block text-xs font-bold text-slate-600 dark:text-slate-400 mb-1.5">${isArR ? 'الحالة' : 'Status'}</label>
              <div class="grid grid-cols-2 sm:grid-cols-4 gap-1.5" id="receipt-status-tabs">
                <button type="button" onclick="setReceiptStatus(this, 'Paid')" class="receipt-status-btn min-h-11 px-2 sm:px-4 py-2 rounded-lg text-sm font-medium transition-all ${!receiptData.status || receiptData.status === 'Paid' ? 'bg-blue-500 text-white' : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-400'}" data-status="Paid">${trStatus('Paid')}</button>
                <button type="button" onclick="setReceiptStatus(this, 'Not Paid')" class="receipt-status-btn min-h-11 px-2 sm:px-4 py-2 rounded-lg text-sm font-medium transition-all ${receiptData.status === 'Not Paid' ? 'bg-blue-500 text-white' : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-400'}" data-status="Not Paid">${isArR ? 'غير مدفوع' : 'Not Paid'}</button>
                <button type="button" onclick="setReceiptStatus(this, 'Canceled')" class="receipt-status-btn min-h-11 px-2 sm:px-4 py-2 rounded-lg text-sm font-medium transition-all ${receiptData.status === 'Canceled' ? 'bg-rose-500 text-white' : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-400'}" data-status="Canceled">${isArR ? 'ملغي' : 'Canceled'}</button>
                <button type="button" onclick="setReceiptStatus(this, 'Lost')" class="receipt-status-btn min-h-11 px-2 sm:px-4 py-2 rounded-lg text-sm font-medium transition-all ${receiptData.status === 'Lost' ? 'bg-slate-500 text-white' : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-400'}" data-status="Lost">${isArR ? 'مفقود' : 'Lost'}</button>
              </div>
              <input type="hidden" id="receipt-status" value="${Security.escapeHtml(String(receiptData.status || 'Paid'))}" />

              <!-- Paid controls -->
              <div id="status-paid" class="${(!receiptData.status || receiptData.status === 'Paid') ? '' : 'hidden'} mt-3 p-4 rounded-2xl border-2 border-blue-200 dark:border-blue-800 bg-gradient-to-br from-blue-50 via-indigo-50 to-cyan-50 dark:from-blue-900/40 dark:via-indigo-900/30 dark:to-cyan-900/20 shadow-lg space-y-4">
                <div class="flex items-center justify-between">
                  <div class="flex items-center space-x-3">
                    <span class="inline-flex items-center justify-center w-10 h-10 rounded-xl bg-gradient-to-br from-blue-500 to-indigo-600 shadow-lg shadow-blue-500/30">
                      <i data-lucide="check-circle-2" class="w-5 h-5 text-white"></i>
                    </span>
                    <div>
                      <div class="text-sm font-bold text-blue-900 dark:text-blue-100">${isArR ? 'تم تحصيل الدفع' : 'Payment Collected'}</div>
                      <div class="text-xs text-blue-600/80 dark:text-blue-300/80">${isArR ? 'اختر كيف تم تحصيل الدفع' : 'Choose how the payment was collected'}</div>
                    </div>
                  </div>
                </div>

                <input type="hidden" id="paid-collection-value" value="${Security.escapeHtml(String(receiptData.statusDetail?.paidCollection || 'office'))}" />

                <div class="grid grid-cols-2 gap-3">
                  <button type="button" onclick="selectPaidCollection('office')" class="paid-collection-btn group relative overflow-hidden p-4 rounded-xl text-center transition-all duration-300 ${(!receiptData.statusDetail?.paidCollection || receiptData.statusDetail?.paidCollection === 'office') ? 'bg-gradient-to-br from-blue-500 to-indigo-600 text-white shadow-xl shadow-blue-500/30 scale-[1.02]' : 'bg-white/80 dark:bg-slate-800/60 hover:bg-white dark:hover:bg-slate-800 border-2 border-slate-200 dark:border-slate-700 hover:border-blue-400 dark:hover:border-blue-600 hover:shadow-lg'}" data-value="office">
                    <div class="flex flex-col items-center space-y-2">
                      <span class="w-12 h-12 rounded-2xl ${(!receiptData.statusDetail?.paidCollection || receiptData.statusDetail?.paidCollection === 'office') ? 'bg-white/20' : 'bg-gradient-to-br from-blue-100 to-indigo-200 dark:from-blue-900/50 dark:to-indigo-900/50'} flex items-center justify-center shadow-inner">
                        <i data-lucide="store" class="w-6 h-6 ${(!receiptData.statusDetail?.paidCollection || receiptData.statusDetail?.paidCollection === 'office') ? 'text-white' : 'text-blue-600 dark:text-blue-400'}"></i>
                      </span>
                      <div>
                        <div class="font-bold text-sm ${(!receiptData.statusDetail?.paidCollection || receiptData.statusDetail?.paidCollection === 'office') ? 'text-white' : 'text-slate-800 dark:text-slate-200'}">${isArR ? 'في المكتب' : 'In Office'}</div>
                        <div class="text-[10px] ${(!receiptData.statusDetail?.paidCollection || receiptData.statusDetail?.paidCollection === 'office') ? 'text-white/70' : 'text-slate-500 dark:text-slate-400'}">${isArR ? 'تم الدفع في المحل/المكتب' : 'Paid in shop/office'}</div>
                      </div>
                    </div>
                  </button>

                  <button type="button" onclick="selectPaidCollection('delivery')" class="paid-collection-btn group relative overflow-hidden p-4 rounded-xl text-center transition-all duration-300 ${receiptData.statusDetail?.paidCollection === 'delivery' ? 'bg-gradient-to-br from-emerald-500 to-teal-600 text-white shadow-xl shadow-emerald-500/30 scale-[1.02]' : 'bg-white/80 dark:bg-slate-800/60 hover:bg-white dark:hover:bg-slate-800 border-2 border-slate-200 dark:border-slate-700 hover:border-emerald-400 dark:hover:border-emerald-600 hover:shadow-lg'}" data-value="delivery">
                    <div class="flex flex-col items-center space-y-2">
                      <span class="w-12 h-12 rounded-2xl ${receiptData.statusDetail?.paidCollection === 'delivery' ? 'bg-white/20' : 'bg-gradient-to-br from-emerald-100 to-teal-200 dark:from-emerald-900/50 dark:to-teal-900/50'} flex items-center justify-center shadow-inner">
                        <i data-lucide="truck" class="w-6 h-6 ${receiptData.statusDetail?.paidCollection === 'delivery' ? 'text-white' : 'text-emerald-600 dark:text-emerald-400'}"></i>
                      </span>
                      <div>
                        <div class="font-bold text-sm ${receiptData.statusDetail?.paidCollection === 'delivery' ? 'text-white' : 'text-slate-800 dark:text-slate-200'}">${isArR ? 'عبر التوصيل' : 'By Delivery'}</div>
                        <div class="text-[10px] ${receiptData.statusDetail?.paidCollection === 'delivery' ? 'text-white/70' : 'text-slate-500 dark:text-slate-400'}">${isArR ? 'السائق حصّل الدفع' : 'Driver collected payment'}</div>
                      </div>
                    </div>
                  </button>
                </div>

                <div id="paid-delivery-person-section" class="${receiptData.statusDetail?.paidCollection === 'delivery' ? '' : 'hidden'} mt-3 p-3 rounded-xl bg-emerald-50 dark:bg-emerald-900/20 border border-emerald-200 dark:border-emerald-700">
                  <label class="block text-xs font-bold text-emerald-700 dark:text-emerald-300 mb-2 flex items-center space-x-2">
                    <i data-lucide="user-check" class="w-4 h-4"></i>
                    <span>${isArR ? 'موظف التوصيل (اختياري)' : 'Delivery Person (optional)'}</span>
                  </label>
                  <select id="paid-delivery-person" class="w-full glass-input px-3 py-2 rounded-lg text-sm border border-emerald-200 dark:border-emerald-700 focus:ring-2 focus:ring-emerald-500/20">
                    <option value="">${isArR ? 'اختر موظف التوصيل...' : 'Select delivery person...'}</option>
                    ${getVisibleRecords(state.users).filter(u => isDeliveryRole(u.role)).map(u =>
                      `<option value="${u.id}" ${receiptData.deliveryPersonId === u.id ? 'selected' : ''}>${Security.escapeHtml(u.name || '')}</option>`
                    ).join('')}
                  </select>
                </div>
              </div>

              <!-- Not Paid controls -->
              <div id="status-not-paid" class="${receiptData.status === 'Not Paid' ? '' : 'hidden'} mt-3 p-4 rounded-2xl border-2 border-amber-200 dark:border-amber-700 bg-gradient-to-br from-amber-50 via-yellow-50 to-orange-50 dark:from-amber-900/40 dark:via-yellow-900/30 dark:to-orange-900/20 shadow-lg space-y-4">
                <div class="flex items-center justify-between">
                  <div class="flex items-center space-x-3">
                    <span class="inline-flex items-center justify-center w-10 h-10 rounded-xl bg-gradient-to-br from-amber-500 to-orange-600 shadow-lg shadow-amber-500/30">
                      <i data-lucide="clock" class="w-5 h-5 text-white"></i>
                    </span>
                    <div>
                      <div class="text-sm font-bold text-amber-900 dark:text-amber-100">${isArR ? 'الدفع معلّق' : 'Payment Pending'}</div>
                      <div class="text-xs text-amber-600/80 dark:text-amber-300/80 flex items-center space-x-1">
                        <i data-lucide="lock" class="w-3 h-3"></i>
                        <span>${isArR ? 'رقم الوصل مقفل حتى يتم الدفع' : 'Receipt # locked until paid'}</span>
              </div>
                </div>
                  </div>
                  ${isAdminReceipt ? `
                    <label class="flex items-center space-x-2 px-3 py-2 rounded-xl bg-white/60 dark:bg-slate-800/60 border border-amber-200 dark:border-amber-700 cursor-pointer hover:bg-white dark:hover:bg-slate-800 transition-all">
                      <input type="checkbox" id="status-not-paid-admin-override" class="w-4 h-4 rounded border-amber-400 text-amber-600 focus:ring-amber-500" onchange="updateReceiptStatusUI('Not Paid')" ${receiptData.statusDetail?.allowSerialOverride ? 'checked' : ''}/>
                      <span class="text-xs font-bold text-amber-800 dark:text-amber-200">${isArR ? 'تجاوز الأدمن' : 'Admin Override'}</span>
                    </label>
                  ` : ''}
                      </div>

                <div class="pt-3 border-t border-amber-200/60 dark:border-amber-700/40">
                  <div class="text-xs font-bold text-amber-800 dark:text-amber-200 mb-3 flex items-center space-x-2">
                    <i data-lucide="map-pin" class="w-3 h-3"></i>
                    <span>${isArR ? 'كيف سيدفع العميل؟' : 'How will customer pay?'}</span>
                  </div>
                  <input type="hidden" id="notpaid-collection-value" value="${Security.escapeHtml(npCollection)}" />
                        <div class="grid grid-cols-2 gap-3">
                    <button type="button" onclick="selectNotPaidCollection('office')" class="notpaid-collection-btn group relative overflow-hidden p-4 rounded-xl text-center transition-all duration-300 ${npCollection === 'office' ? 'bg-gradient-to-br from-blue-500 to-indigo-600 text-white shadow-xl shadow-blue-500/30 scale-[1.02]' : 'bg-white/80 dark:bg-slate-800/60 hover:bg-white dark:hover:bg-slate-800 border-2 border-slate-200 dark:border-slate-700 hover:border-blue-400 dark:hover:border-blue-600 hover:shadow-lg'}" data-value="office">
                      <div class="flex flex-col items-center space-y-2">
                        <span class="w-12 h-12 rounded-2xl ${npCollection === 'office' ? 'bg-white/20' : 'bg-gradient-to-br from-blue-100 to-indigo-200 dark:from-blue-900/50 dark:to-indigo-900/50'} flex items-center justify-center shadow-inner">
                          <i data-lucide="store" class="w-6 h-6 ${npCollection === 'office' ? 'text-white' : 'text-blue-600 dark:text-blue-400'}"></i>
                        </span>
                          <div>
                          <div class="font-bold text-sm ${npCollection === 'office' ? 'text-white' : 'text-slate-800 dark:text-slate-200'}">${isArR ? 'في المحل' : 'In Shop'}</div>
                          <div class="text-[10px] ${npCollection === 'office' ? 'text-white/70' : 'text-slate-500 dark:text-slate-400'}">${isArR ? 'العميل يزور المكتب' : 'Customer visits office'}</div>
                          </div>
                      </div>
                    </button>
                    <button type="button" onclick="selectNotPaidCollection('delivery')" class="notpaid-collection-btn group relative overflow-hidden p-4 rounded-xl text-center transition-all duration-300 ${npCollection === 'delivery' ? 'bg-gradient-to-br from-emerald-500 to-teal-600 text-white shadow-xl shadow-emerald-500/30 scale-[1.02]' : 'bg-white/80 dark:bg-slate-800/60 hover:bg-white dark:hover:bg-slate-800 border-2 border-slate-200 dark:border-slate-700 hover:border-emerald-400 dark:hover:border-emerald-600 hover:shadow-lg'}" data-value="delivery">
                      <div class="flex flex-col items-center space-y-2">
                        <span class="w-12 h-12 rounded-2xl ${npCollection === 'delivery' ? 'bg-white/20' : 'bg-gradient-to-br from-emerald-100 to-teal-200 dark:from-emerald-900/50 dark:to-teal-900/50'} flex items-center justify-center shadow-inner">
                          <i data-lucide="truck" class="w-6 h-6 ${npCollection === 'delivery' ? 'text-white' : 'text-emerald-600 dark:text-emerald-400'}"></i>
                        </span>
                          <div>
                          <div class="font-bold text-sm ${npCollection === 'delivery' ? 'text-white' : 'text-slate-800 dark:text-slate-200'}">${isArR ? 'توصيل' : 'Delivery'}</div>
                          <div class="text-[10px] ${npCollection === 'delivery' ? 'text-white/70' : 'text-slate-500 dark:text-slate-400'}">${isArR ? 'السائق يحصّل الدفع' : 'Driver collects payment'}</div>
                        </div>
                      </div>
                    </button>
                  </div>
                  
                  <!-- Delivery Person Selection (shown when Delivery is selected) -->
                  <div id="notpaid-delivery-person-section" class="${npCollection === 'delivery' ? '' : 'hidden'} mt-3 p-3 rounded-xl bg-emerald-50 dark:bg-emerald-900/20 border border-emerald-200 dark:border-emerald-700">
                    <label class="block text-xs font-bold text-emerald-700 dark:text-emerald-300 mb-2 flex items-center space-x-2">
                      <i data-lucide="user-check" class="w-4 h-4"></i>
                      <span>${isArR ? 'تعيين موظف التوصيل' : 'Assign Delivery Person'}</span>
                    </label>
                    <select id="notpaid-delivery-person" class="w-full glass-input px-3 py-2 rounded-lg text-sm border border-emerald-200 dark:border-emerald-700 focus:ring-2 focus:ring-emerald-500/20">
                      <option value="">${isArR ? 'اختر موظف التوصيل...' : 'Select delivery person...'}</option>
                      ${getVisibleRecords(state.users).filter(u => isDeliveryRole(u.role)).map(u => 
                        `<option value="${u.id}" ${receiptData.deliveryPersonId === u.id ? 'selected' : ''}>${Security.escapeHtml(u.name || '')}</option>`
                      ).join('')}
                    </select>
                  </div>

                  <!-- Delivery Info (Required for Temp Delivery Receipts) -->
                  <div id="receipt-delivery-info" class="hidden mt-3 p-3 rounded-xl bg-white/70 dark:bg-slate-800/60 border border-emerald-200 dark:border-emerald-800 space-y-3">
                    <div class="text-xs font-bold text-emerald-700 dark:text-emerald-300 flex items-center space-x-2">
                      <i data-lucide="map-pin" class="w-4 h-4"></i>
                      <span>${isArR ? 'معلومات التوصيل (مطلوبة)' : 'Delivery Info (Required)'}</span>
                    </div>
                    <div>
                      <label class="block text-[10px] font-bold text-slate-600 dark:text-slate-400 mb-1">${isArR ? 'اسم المكان *' : 'Place name *'}</label>
                      <input type="text" id="receipt-delivery-place" class="w-full glass-input px-3 py-2 rounded-lg text-sm" placeholder="${isArR ? 'الحي / العنوان / الوجهة' : 'Neighborhood / address / destination'}" value="${Security.escapeHtml(receiptData.deliveryPlaceName || '')}" maxlength="200" />
                    </div>
                    <div>
                      <label class="block text-[10px] font-bold text-slate-600 dark:text-slate-400 mb-1">${isArR ? 'سعر التوصيل المتفق عليه (دينار) *' : 'Quoted delivery fee (LYD) *'}</label>
                      <input type="text" inputmode="decimal" id="receipt-quoted-delivery-fee" class="w-full glass-input px-3 py-2 rounded-lg text-sm" placeholder="0.00" value="${Security.escapeHtml(String((receiptData.quotedDeliveryFee ?? '')))}" oninput="sanitizeMoneyInput(this)" />
                    </div>
                    <div>
                      <label class="block text-[10px] font-bold text-slate-600 dark:text-slate-400 mb-1">${isArR ? 'تعليمات (اختياري)' : 'Instructions (optional)'}</label>
                      <textarea id="receipt-delivery-instructions" rows="2" class="w-full glass-input px-3 py-2 rounded-lg text-sm" placeholder="${isArR ? 'معالم، ملاحظات...' : 'Landmarks, notes...'}">${Security.escapeHtml(receiptData.deliveryInstructions || '')}</textarea>
                    </div>
                  </div>
                          </div>
                        </div>

              <!-- Canceled controls -->
              <div id="status-canceled" class="${receiptData.status === 'Canceled' ? '' : 'hidden'} mt-3 p-4 rounded-2xl border-2 border-rose-200 dark:border-rose-800 bg-gradient-to-br from-rose-50 via-pink-50 to-orange-50 dark:from-rose-900/40 dark:via-pink-900/30 dark:to-orange-900/20 shadow-lg space-y-4">
                <div class="flex items-center space-x-3">
                  <span class="inline-flex items-center justify-center w-10 h-10 rounded-xl bg-gradient-to-br from-rose-500 to-pink-600 shadow-lg shadow-rose-500/30">
                    <i data-lucide="rotate-ccw" class="w-5 h-5 text-white"></i>
                  </span>
                          <div>
                    <div class="text-sm font-bold text-rose-900 dark:text-rose-100">${isArR ? 'ماذا حدث؟' : 'What happened?'}</div>
                    <div class="text-xs text-rose-600/80 dark:text-rose-300/80">${isArR ? 'اختر نتيجة الإلغاء' : 'Choose the cancellation outcome'}</div>
                          </div>
                          </div>
                <input type="hidden" id="status-cancel-refund-action" value="${Security.escapeHtml(String(receiptData.statusDetail?.refundAction || ''))}" />
                <div class="grid grid-cols-2 gap-2">
                  <button type="button" onclick="selectCancelOption('full')" class="cancel-option-btn group relative overflow-hidden px-4 py-3 rounded-xl text-left transition-all duration-300 ${receiptData.statusDetail?.refundAction === 'full' ? 'bg-gradient-to-r from-emerald-500 to-teal-500 text-white shadow-lg shadow-emerald-500/30 scale-[1.02]' : 'bg-white/80 dark:bg-slate-800/60 hover:bg-white dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-700 hover:border-emerald-300 dark:hover:border-emerald-700 hover:shadow-md'}" data-value="full">
                    <div class="flex items-center space-x-3">
                      <span class="flex-shrink-0 w-8 h-8 rounded-lg ${receiptData.statusDetail?.refundAction === 'full' ? 'bg-white/20' : 'bg-emerald-100 dark:bg-emerald-900/40'} flex items-center justify-center">
                        <i data-lucide="banknote" class="w-4 h-4 ${receiptData.statusDetail?.refundAction === 'full' ? 'text-white' : 'text-emerald-600 dark:text-emerald-400'}"></i>
                      </span>
                          <div>
                        <div class="font-bold text-sm ${receiptData.statusDetail?.refundAction === 'full' ? 'text-white' : 'text-slate-800 dark:text-slate-200'}">${isArR ? 'استرجاع كامل' : 'Full Refund'}</div>
                        <div class="text-[10px] ${receiptData.statusDetail?.refundAction === 'full' ? 'text-white/80' : 'text-slate-500'}">${isArR ? 'إرجاع كل المال' : 'Return all money'}</div>
                          </div>
                          </div>
                  </button>
                  <button type="button" onclick="selectCancelOption('partial')" class="cancel-option-btn group relative overflow-hidden px-4 py-3 rounded-xl text-left transition-all duration-300 ${receiptData.statusDetail?.refundAction === 'partial' ? 'bg-gradient-to-r from-amber-500 to-orange-500 text-white shadow-lg shadow-amber-500/30 scale-[1.02]' : 'bg-white/80 dark:bg-slate-800/60 hover:bg-white dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-700 hover:border-amber-300 dark:hover:border-amber-700 hover:shadow-md'}" data-value="partial">
                    <div class="flex items-center space-x-3">
                      <span class="flex-shrink-0 w-8 h-8 rounded-lg ${receiptData.statusDetail?.refundAction === 'partial' ? 'bg-white/20' : 'bg-amber-100 dark:bg-amber-900/40'} flex items-center justify-center">
                        <i data-lucide="pie-chart" class="w-4 h-4 ${receiptData.statusDetail?.refundAction === 'partial' ? 'text-white' : 'text-amber-600 dark:text-amber-400'}"></i>
                      </span>
                      <div>
                        <div class="font-bold text-sm ${receiptData.statusDetail?.refundAction === 'partial' ? 'text-white' : 'text-slate-800 dark:text-slate-200'}">${isArR ? 'استرجاع جزئي' : 'Partial Refund'}</div>
                        <div class="text-[10px] ${receiptData.statusDetail?.refundAction === 'partial' ? 'text-white/80' : 'text-slate-500'}">${isArR ? 'إرجاع جزء من المال' : 'Return some money'}</div>
                        </div>
                    </div>
                  </button>
                  <button type="button" onclick="selectCancelOption('forgiven')" class="cancel-option-btn group relative overflow-hidden px-4 py-3 rounded-xl text-left transition-all duration-300 ${receiptData.statusDetail?.refundAction === 'forgiven' ? 'bg-gradient-to-r from-violet-500 to-purple-500 text-white shadow-lg shadow-violet-500/30 scale-[1.02]' : 'bg-white/80 dark:bg-slate-800/60 hover:bg-white dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-700 hover:border-violet-300 dark:hover:border-violet-700 hover:shadow-md'}" data-value="forgiven">
                    <div class="flex items-center space-x-3">
                      <span class="flex-shrink-0 w-8 h-8 rounded-lg ${receiptData.statusDetail?.refundAction === 'forgiven' ? 'bg-white/20' : 'bg-violet-100 dark:bg-violet-900/40'} flex items-center justify-center">
                        <i data-lucide="heart-handshake" class="w-4 h-4 ${receiptData.statusDetail?.refundAction === 'forgiven' ? 'text-white' : 'text-violet-600 dark:text-violet-400'}"></i>
                      </span>
                        <div>
                        <div class="font-bold text-sm ${receiptData.statusDetail?.refundAction === 'forgiven' ? 'text-white' : 'text-slate-800 dark:text-slate-200'}">${isArR ? 'متسامَح عنه' : 'Forgiven'}</div>
                        <div class="text-[10px] ${receiptData.statusDetail?.refundAction === 'forgiven' ? 'text-white/80' : 'text-slate-500'}">${isArR ? 'لا حاجة لاسترجاع' : 'No refund needed'}</div>
                          </div>
                        </div>
                  </button>
                  <button type="button" onclick="selectCancelOption('undecided')" class="cancel-option-btn group relative overflow-hidden px-4 py-3 rounded-xl text-left transition-all duration-300 ${receiptData.statusDetail?.refundAction === 'undecided' ? 'bg-gradient-to-r from-slate-500 to-slate-600 text-white shadow-lg shadow-slate-500/30 scale-[1.02]' : 'bg-white/80 dark:bg-slate-800/60 hover:bg-white dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-700 hover:border-slate-400 dark:hover:border-slate-600 hover:shadow-md'}" data-value="undecided">
                    <div class="flex items-center space-x-3">
                      <span class="flex-shrink-0 w-8 h-8 rounded-lg ${receiptData.statusDetail?.refundAction === 'undecided' ? 'bg-white/20' : 'bg-slate-100 dark:bg-slate-700'} flex items-center justify-center">
                        <i data-lucide="clock" class="w-4 h-4 ${receiptData.statusDetail?.refundAction === 'undecided' ? 'text-white' : 'text-slate-600 dark:text-slate-400'}"></i>
                      </span>
                      <div>
                        <div class="font-bold text-sm ${receiptData.statusDetail?.refundAction === 'undecided' ? 'text-white' : 'text-slate-800 dark:text-slate-200'}">${isArR ? 'غير محسوم' : 'Undecided'}</div>
                        <div class="text-[10px] ${receiptData.statusDetail?.refundAction === 'undecided' ? 'text-white/80' : 'text-slate-500'}">${isArR ? 'يُقرر لاحقاً' : 'Decide later'}</div>
                      </div>
                    </div>
                  </button>
                </div>
                <div id="cancel-refund-status-section" class="${(receiptData.status === 'Canceled' && (receiptData.statusDetail?.refundAction === 'full' || receiptData.statusDetail?.refundAction === 'partial')) ? '' : 'hidden'} pt-3 border-t border-rose-200 dark:border-rose-800/50 space-y-2">
                  <div class="text-xs font-bold text-rose-800 dark:text-rose-200 flex items-center space-x-2">
                    <i data-lucide="loader" class="w-3 h-3"></i>
                    <span>${isArR ? 'حالة الاسترجاع' : 'Refund Progress'}</span>
              </div>
                  <input type="hidden" id="status-cancel-refund-status" value="${Security.escapeHtml(String(receiptData.statusDetail?.refundStatus || 'pending'))}" />
                  <div class="flex space-x-2">
                    <button type="button" onclick="selectRefundStatus('pending')" class="refund-status-btn flex-1 py-2.5 px-4 rounded-xl text-sm font-bold transition-all duration-300 ${receiptData.statusDetail?.refundStatus !== 'refunded' ? 'bg-gradient-to-r from-amber-400 to-orange-500 text-white shadow-lg shadow-amber-500/30' : 'bg-white/60 dark:bg-slate-800/60 text-slate-600 dark:text-slate-400 border border-slate-200 dark:border-slate-700 hover:border-amber-300'}" data-value="pending">
                      <i data-lucide="hourglass" class="w-4 h-4 inline mr-1.5"></i>${trStatus('Pending')}
                    </button>
                    <button type="button" onclick="selectRefundStatus('refunded')" class="refund-status-btn flex-1 py-2.5 px-4 rounded-xl text-sm font-bold transition-all duration-300 ${receiptData.statusDetail?.refundStatus === 'refunded' ? 'bg-gradient-to-r from-emerald-400 to-green-500 text-white shadow-lg shadow-emerald-500/30' : 'bg-white/60 dark:bg-slate-800/60 text-slate-600 dark:text-slate-400 border border-slate-200 dark:border-slate-700 hover:border-emerald-300'}" data-value="refunded">
                      <i data-lucide="check-circle" class="w-4 h-4 inline mr-1.5"></i>${isArR ? 'تم الاسترجاع' : 'Refunded'}
                    </button>
                  </div>
                </div>
              </div>

              <!-- Lost controls -->
              <div id="status-lost" class="${receiptData.status === 'Lost' ? '' : 'hidden'} mt-3 p-4 rounded-2xl border-2 border-indigo-200 dark:border-indigo-800 bg-gradient-to-br from-indigo-50 via-blue-50 to-cyan-50 dark:from-indigo-900/40 dark:via-blue-900/30 dark:to-cyan-900/20 shadow-lg space-y-4">
                <div class="flex items-center space-x-3">
                  <span class="inline-flex items-center justify-center w-10 h-10 rounded-xl bg-gradient-to-br from-indigo-500 to-blue-600 shadow-lg shadow-indigo-500/30">
                    <i data-lucide="help-circle" class="w-5 h-5 text-white"></i>
                  </span>
                  <div>
                    <div class="text-sm font-bold text-indigo-900 dark:text-indigo-100">${isArR ? 'ما هو الوضع؟' : "What's the situation?"}</div>
                    <div class="text-xs text-indigo-600/80 dark:text-indigo-300/80">${isArR ? 'هل كان هذا الوصل مدفوعاً أم فارغاً؟' : 'Was this receipt paid or empty?'}</div>
                  </div>
                </div>
                <input type="hidden" id="status-lost-resolution" value="${Security.escapeHtml(String(receiptData.statusDetail?.lostResolution || ''))}" />
                <div class="grid grid-cols-2 gap-3">
                  <button type="button" onclick="selectLostOption('empty')" class="lost-option-btn group relative overflow-hidden p-4 rounded-xl text-center transition-all duration-300 ${receiptData.statusDetail?.lostResolution === 'empty' ? 'bg-gradient-to-br from-slate-600 to-slate-700 text-white shadow-xl shadow-slate-500/30 scale-[1.02]' : 'bg-white/80 dark:bg-slate-800/60 hover:bg-white dark:hover:bg-slate-800 border-2 border-slate-200 dark:border-slate-700 hover:border-slate-400 dark:hover:border-slate-500 hover:shadow-lg'}" data-value="empty">
                    <div class="flex flex-col items-center space-y-2">
                      <span class="w-12 h-12 rounded-2xl ${receiptData.statusDetail?.lostResolution === 'empty' ? 'bg-white/20' : 'bg-gradient-to-br from-slate-100 to-slate-200 dark:from-slate-700 dark:to-slate-800'} flex items-center justify-center shadow-inner">
                        <i data-lucide="inbox" class="w-6 h-6 ${receiptData.statusDetail?.lostResolution === 'empty' ? 'text-white' : 'text-slate-500 dark:text-slate-400'}"></i>
                      </span>
                      <div>
                        <div class="font-bold text-sm ${receiptData.statusDetail?.lostResolution === 'empty' ? 'text-white' : 'text-slate-800 dark:text-slate-200'}">${isArR ? 'فارغ' : 'Empty'}</div>
                        <div class="text-[10px] ${receiptData.statusDetail?.lostResolution === 'empty' ? 'text-white/70' : 'text-slate-500 dark:text-slate-400'}">${isArR ? 'لم يُستلم أي دفع' : 'No payment received'}</div>
                      </div>
                    </div>
                  </button>
                  <button type="button" onclick="selectLostOption('paid')" class="lost-option-btn group relative overflow-hidden p-4 rounded-xl text-center transition-all duration-300 ${receiptData.statusDetail?.lostResolution === 'paid' ? 'bg-gradient-to-br from-emerald-500 to-teal-600 text-white shadow-xl shadow-emerald-500/30 scale-[1.02]' : 'bg-white/80 dark:bg-slate-800/60 hover:bg-white dark:hover:bg-slate-800 border-2 border-slate-200 dark:border-slate-700 hover:border-emerald-400 dark:hover:border-emerald-600 hover:shadow-lg'}" data-value="paid">
                    <div class="flex flex-col items-center space-y-2">
                      <span class="w-12 h-12 rounded-2xl ${receiptData.statusDetail?.lostResolution === 'paid' ? 'bg-white/20' : 'bg-gradient-to-br from-emerald-100 to-teal-200 dark:from-emerald-900/50 dark:to-teal-900/50'} flex items-center justify-center shadow-inner">
                        <i data-lucide="wallet" class="w-6 h-6 ${receiptData.statusDetail?.lostResolution === 'paid' ? 'text-white' : 'text-emerald-600 dark:text-emerald-400'}"></i>
                      </span>
                      <div>
                        <div class="font-bold text-sm ${receiptData.statusDetail?.lostResolution === 'paid' ? 'text-white' : 'text-slate-800 dark:text-slate-200'}">${trStatus('Paid')}</div>
                        <div class="text-[10px] ${receiptData.statusDetail?.lostResolution === 'paid' ? 'text-white/70' : 'text-slate-500 dark:text-slate-400'}">${isArR ? 'الوصل فُقد' : 'Receipt was lost'}</div>
                      </div>
                    </div>
                  </button>
                </div>
                </div>
                </div>

            <!-- Financial Details Section -->
            <div class="px-1">
              <div class="flex items-center justify-between mb-2">
                <div class="flex items-center space-x-2">
                  <i data-lucide="wallet" class="w-4 h-4 text-slate-600 dark:text-slate-400"></i>
                  <h3 class="text-sm font-bold text-slate-700 dark:text-slate-300">${isArR ? 'التفاصيل المالية' : 'Financial Details'}</h3>
                </div>
                <button type="button" onclick="addReceiptPaymentSplit()" class="text-emerald-600 hover:text-emerald-700 text-xs font-bold flex items-center space-x-1">
                  <i data-lucide="plus-circle" class="w-3 h-3"></i>
                  <span>${isArR ? 'إضافة تقسيم' : 'Add Split'}</span>
                </button>
              </div>

              <div class="mb-2">
                <label class="text-[10px] font-bold text-slate-500 uppercase">${isArR ? 'طرق الدفع' : 'Payment Methods'}</label>
                </div>

              <!-- Dynamic Financial Content -->
              <div id="receipt-financial-section">
                ${renderReceiptFinancials(existingPayments, existingPayments, receiptDeliveryUsers)}
                </div>
            </div>

            <div class="px-1">
              <div data-photo-paste-target="receipt" tabindex="0" class="p-3 rounded-xl bg-slate-50 dark:bg-slate-800/50 border border-slate-200 dark:border-slate-700 space-y-2 focus:outline-none focus:ring-2 focus:ring-indigo-500">
                <div class="flex flex-wrap items-center justify-between gap-2">
                  <label class="text-xs font-bold text-slate-600 dark:text-slate-400 flex items-center space-x-1">
                    <i data-lucide="image" class="w-3 h-3"></i>
                    <span>${isArR ? 'الصور' : 'Photos'}</span>
                  </label>
                  <div class="flex flex-wrap items-center gap-2">
                    <button type="button" onclick="takeNativePhoto('receipt')" class="min-h-11 px-3 rounded-lg border border-indigo-200 dark:border-indigo-800 text-xs text-indigo-600 dark:text-indigo-300 font-bold flex items-center gap-1.5 hover:bg-indigo-50 dark:hover:bg-indigo-900/20">
                      <i data-lucide="camera" class="w-3.5 h-3.5"></i><span>${isArR ? 'الكاميرا' : 'Camera'}</span>
                    </button>
                    <button type="button" onclick="pastePhotoFromClipboard('receipt')" class="min-h-11 px-3 rounded-lg border border-indigo-200 dark:border-indigo-800 text-xs text-indigo-600 dark:text-indigo-300 font-bold flex items-center gap-1.5 hover:bg-indigo-50 dark:hover:bg-indigo-900/20">
                      <i data-lucide="clipboard-paste" class="w-3.5 h-3.5"></i><span>${isArR ? 'لصق صورة' : 'Paste photo'}</span>
                    </button>
                    <label class="min-h-11 px-3 rounded-lg text-xs text-white bg-indigo-600 hover:bg-indigo-700 font-bold flex items-center gap-1.5 cursor-pointer">
                      <i data-lucide="upload" class="w-3.5 h-3.5"></i><span>${isArR ? 'رفع' : 'Upload'}</span>
                      <input type="file" accept="image/*" multiple class="hidden" onchange="uploadReceiptPhotos(this.files); this.value=''" />
                    </label>
                  </div>
                </div>
                <div id="receipt-photo-previews" class="grid grid-cols-4 gap-2"></div>
                <p class="text-[11px] text-slate-500">${isArR ? 'يمكنك أيضاً نسخ صورة والضغط على Ctrl+V داخل النموذج.' : 'You can also copy an image and press Ctrl+V in this form.'}</p>
              </div>
            </div>

            <div class="flex space-x-2 px-1 pt-3 border-t border-slate-200 dark:border-slate-700">
              <button type="button" id="receipt-save-btn" onclick="saveReceiptFromModal()" class="flex-1 btn-shine bg-purple-600 text-white px-4 py-2.5 rounded-lg text-sm font-bold hover:bg-purple-700">
                <i data-lucide="check" class="w-4 h-4 inline mr-1.5"></i>${isArR ? (isEdit ? 'حفظ' : 'إنشاء') : (isEdit ? 'Save' : 'Create')}
              </button>
              <button type="button" onclick="closeModal()" class="flex-1 bg-slate-200 dark:bg-slate-700 px-4 py-2.5 rounded-lg text-sm font-bold hover:bg-slate-300">${isArR ? 'إلغاء' : 'Cancel'}</button>
            </div>
          </div>
        `;
      }
      break;
    case 'receipt-transfer':
      const transferReceipt = state.modalData;
      const transferCustomers = getVisibleRecords(state.customers).filter(c => c.id !== transferReceipt.customerId);
      const transferUsage = getReceiptUsageStats(transferReceipt);
      const availableUSD = transferUsage.remainingUSD;
      const isArT = state.language === 'ar';
      modalContent = `
        <h2 class="text-2xl font-bold mb-4 flex items-center">
          <i data-lucide="swap" class="w-6 h-6 mr-2 text-blue-600"></i>
          ${isArT ? 'تحويل رصيد الوصل' : 'Transfer Receipt Balance'}
        </h2>
        <div class="space-y-4">
          <div class="p-4 bg-blue-50 dark:bg-blue-900/20 rounded-xl border border-blue-200 dark:border-blue-800">
            <div class="text-xs text-slate-500 mb-1">${isArT ? 'الرصيد المتاح' : 'Available Balance'}</div>
            <div class="text-lg font-bold text-blue-700 dark:text-blue-200">${fmtUsd(availableUSD)}</div>
            <div class="text-xs text-slate-500">~ ${fmtLyd((availableUSD * (transferReceipt.exchangeRate || state.defaultExchangeRate || 1)))}</div>
          </div>

          ${transferCustomers.length === 0 ? `
            <div class="p-3 rounded-lg bg-amber-50 dark:bg-amber-900/20 text-amber-700 dark:text-amber-200 text-sm">
              ${isArT ? 'لا يوجد عملاء آخرون للتحويل إليهم. الرجاء إضافة عميل آخر أولاً.' : 'No other customers available to transfer to. Please add another customer first.'}
                </div>
          ` : `
            <div>
              <label class="block text-sm font-medium mb-2">${isArT ? 'التحويل إلى العميل *' : 'Transfer to Customer *'}</label>
              <select id="transfer-target-customer" class="w-full glass-input px-4 py-2 rounded-xl">
                <option value="">${isArT ? 'اختر العميل' : 'Select customer'}</option>
                ${transferCustomers.map(c => `<option value="${c.id}">${Security.escapeHtml(c.name || '')}</option>`).join('')}
              </select>
                </div>
            <div>
              <label class="block text-sm font-medium mb-2">${isArT ? 'المبلغ ($) *' : 'Amount (USD) *'}</label>
              <input type="text" inputmode="decimal" id="transfer-amount-usd" value="${availableUSD.toFixed(2)}" class="w-full glass-input px-4 py-2 rounded-xl" min="0" max="${availableUSD.toFixed(2)}" oninput="sanitizeMoneyInput(this)" />
              <p class="text-xs text-slate-500 mt-1">${isArT ? 'المتاح:' : 'Available:'} ${fmtUsd(availableUSD)}</p>
              </div>
            <div>
              <label class="block text-sm font-medium mb-2">${isArT ? 'ملاحظة (اختياري)' : 'Note (optional)'}</label>
              <textarea id="transfer-note" class="w-full glass-input px-4 py-2 rounded-xl" rows="3" placeholder="${isArT ? 'لماذا تقوم بالتحويل؟' : 'Why are you transferring?'}"></textarea>
            </div>
          `}

          ${transferReceipt.transfers && transferReceipt.transfers.length > 0 ? `
            <div class="p-3 rounded-lg bg-slate-50 dark:bg-slate-800/50 border border-slate-200 dark:border-slate-700">
              <div class="text-xs font-bold text-slate-600 dark:text-slate-300 mb-2 flex items-center space-x-1">
                <i data-lucide="history" class="w-3 h-3"></i><span>${isArT ? 'سجل التحويلات' : 'Transfer History'}</span>
              </div>
              <div class="space-y-1 text-xs text-slate-600 dark:text-slate-300 max-h-24 overflow-y-auto custom-scrollbar pr-1">
                ${transferReceipt.transfers.map(t => {
                  const targetCustomer = state.customers.find(c => c.id === t.toCustomerId);
                  // Live name, then the stamped toCustomerName (the target customer is not
                  // loaded for this role), then Unknown for an old row with no stamp.
                  const stampedOrUnknown = t.toCustomerName || (isArT ? 'غير معروف' : 'Unknown');
                  const name = Security.escapeHtml(String(targetCustomer ? targetCustomer.name || stampedOrUnknown : stampedOrUnknown));
                  return `<div class="flex justify-between">
                    <span>${fmtDay(t.date, true)}</span>
                    <span class="font-medium">${fmtUsd((t.amountUSD || 0))} ${isArT ? '←' : '→'} ${name}</span>
                  </div>`;
                }).join('')}
              </div>
            </div>
          ` : ''}

          <div class="flex space-x-3 pt-2 border-t border-slate-200 dark:border-slate-700 mt-2">
            <button type="button" id="receipt-transfer-submit" onclick="saveReceiptTransfer()" class="flex-1 btn-shine bg-blue-600 text-white px-4 py-2 rounded-xl font-bold disabled:opacity-50 disabled:cursor-not-allowed" ${transferCustomers.length === 0 ? 'disabled' : ''}>
              <i data-lucide="check" class="w-4 h-4 inline mr-1.5"></i>${isArT ? 'تحويل' : 'Transfer'}
              </button>
            <button type="button" onclick="closeModal()" class="flex-1 bg-slate-200 dark:bg-slate-700 px-4 py-2 rounded-xl font-bold">${isArT ? 'إلغاء' : 'Cancel'}</button>
            </div>
          </div>
        `;
      break;
    case 'split-payments':
      const splitReceipt = state.modalData;
      const splitExistingPayments = splitReceipt.payments || [];
      const splitDeliveryUsers = getVisibleRecords(state.users).filter(u => isDeliveryRole(u.role));
      const isArS = state.language === 'ar';

      // Each row shows what it stores, as in the receipt form: its own legacy method stays an option
      // (paymentMethodOptions: with no match the browser picked Cash (LYD), and an untouched Save rewrote
      // a 'Bank Transfer' row), and a row with no Rate 2 shows it blank (splitRowRate2Value), never Rate 1.
      modalContent = `
        <h2 class="text-2xl font-bold mb-4 flex items-center">
          <i data-lucide="credit-card" class="w-6 h-6 mr-2 text-purple-600"></i>
          ${isArS ? 'إدارة تقسيمات الدفع' : 'Manage Split Payments'}
        </h2>
        <div class="space-y-4 max-h-[70vh] overflow-y-auto custom-scrollbar pr-2">
          <!-- Target receipt id frozen at render time (same defense as the main
               receipt form): saveSplitPayments reads THIS, not state.modalData. -->
          <input type="hidden" id="split-payments-receipt-id" value="${Security.escapeHtml(String(splitReceipt.id || ''))}" />
          <div class="p-4 bg-indigo-50 dark:bg-indigo-900/20 rounded-xl">
            <div class="text-sm font-medium text-indigo-700 dark:text-indigo-300 mb-2">${isArS ? 'إجمالي الوصل' : 'Receipt Total'}</div>
            <div class="text-2xl font-bold text-indigo-600">${fmtUsd(splitReceipt.amountUSD)} = ${fmtLyd(splitReceipt.amountLocal)}</div>
            <div class="text-xs text-slate-500 mt-1">${isArS ? 'سعر الصرف:' : 'Exchange Rate:'} ${splitReceipt.exchangeRate}</div>
          </div>

          <div id="split-payments-container" class="space-y-3">
            ${splitExistingPayments.map((payment, idx) => `
              <div class="split-payment-item p-4 rounded-lg">
                <div class="grid grid-cols-2 gap-3">
                  <div>
                    <label class="block text-xs font-medium mb-1">${isArS ? 'طريقة الدفع' : 'Payment Method'}</label>
                    <select class="split-method w-full glass-input px-3 py-2 rounded-lg text-sm" onchange="onSplitMethodChange(this)">
                      ${paymentMethodOptions(payment.method).map(m => `<option value="${Security.escapeHtml(m)}" ${payment.method === m ? 'selected' : ''}>${Security.escapeHtml(trMethod(m))}</option>`).join('')}
                    </select>
                  </div>
                  <div>
                    <label class="block text-xs font-medium mb-1">${isArS ? 'المبلغ (دينار)' : 'Amount (LYD)'}</label>
                    <input type="text" inputmode="decimal" class="split-amount w-full glass-input px-3 py-2 rounded-lg text-sm" value="${Security.escapeHtml(String(payment.amount))}" oninput="sanitizeMoneyInput(this)" />
                  </div>
                  <div>
                    <label class="block text-xs font-medium mb-1">${isArS ? 'سعر الصرف' : 'Exchange Rate'}</label>
                    <input type="text" inputmode="decimal" class="split-rate w-full glass-input px-3 py-2 rounded-lg text-sm" value="${Security.escapeHtml(String(paymentRate1Value(payment)))}" oninput="sanitizeMoneyInput(this, 4)" />
                  </div>
                  <div>
                    <label class="block text-xs font-medium mb-1">${isArS ? 'سعر الدولار (سعر 2)' : 'USD Rate (Rate 2)'}</label>
                    <input type="text" inputmode="decimal" class="split-rate2 w-full glass-input px-3 py-2 rounded-lg text-sm" value="${Security.escapeHtml(String(splitRowRate2Value(payment)))}" oninput="sanitizeMoneyInput(this, 4)" />
                  </div>
                  <div>
                    <label class="block text-xs font-medium mb-1">${isArS ? 'نوع التحصيل' : 'Collection Type'}</label>
                    <select class="split-collection w-full glass-input px-3 py-2 rounded-lg text-sm">
                      <option value="office" ${payment.collectionType === 'office' ? 'selected' : ''}>${trStatus('office')}</option>
                      <option value="delivery" ${payment.collectionType === 'delivery' ? 'selected' : ''}>${trStatus('delivery')}</option>
                      <option value="bank" ${payment.collectionType === 'bank' ? 'selected' : ''}>${trStatus('bank')}</option>
                    </select>
                  </div>
                  ${splitDeliveryUsers.length > 0 ? `
                    <div class="col-span-2">
                      <label class="block text-xs font-medium mb-1">${isArS ? 'موظف التوصيل' : 'Delivery Person'}</label>
                      <select class="split-delivery-person w-full glass-input px-3 py-2 rounded-lg text-sm">
                        <option value="">${isArS ? 'بدون' : 'None'}</option>
                        ${splitDeliveryUsers.map(u => `<option value="${u.id}" ${payment.deliveryPersonId === u.id ? 'selected' : ''}>${Security.escapeHtml(u.name || '')}</option>`).join('')}
                      </select>
                    </div>
                  ` : ''}
                  <div class="col-span-2 flex justify-end">
                    <button type="button" onclick="this.closest('.split-payment-item').remove(); lucide.createIcons()" class="text-rose-600 hover:text-rose-700 text-sm font-medium flex items-center space-x-1">
                      <i data-lucide="trash-2" class="w-4 h-4"></i>
                      <span>${isArS ? 'إزالة' : 'Remove'}</span>
                    </button>
                  </div>
                </div>
              </div>
            `).join('')}
          </div>

          <button type="button" onclick="addSplitPayment()" class="w-full btn-shine bg-indigo-600 text-white px-4 py-2 rounded-xl font-bold flex items-center justify-center space-x-2">
            <i data-lucide="plus-circle" class="w-4 h-4"></i>
            <span>${isArS ? 'إضافة تقسيم دفع' : 'Add Payment Split'}</span>
          </button>

          <div class="flex space-x-3 pt-4 border-t border-slate-200 dark:border-slate-700">
            <button onclick="saveSplitPayments()" class="flex-1 btn-shine bg-purple-600 text-white px-4 py-3 rounded-xl font-bold">
              <i data-lucide="check" class="w-4 h-4 inline mr-2"></i>${isArS ? 'حفظ تقسيمات الدفع' : 'Save Split Payments'}
            </button>
            <button onclick="closeModal()" class="flex-1 bg-slate-200 dark:bg-slate-700 px-4 py-3 rounded-xl font-bold">${isArS ? 'إلغاء' : 'Cancel'}</button>
          </div>
        </div>
      `;
      break;
    case 'top-ups':
      const topUpAd = state.modalData;
      // Render the working copy (tempTopUps): existing and just-added top-ups show and can be removed;
      // "New total" is the base amount + the working list.
      const existingTopUps = tempTopUps;
      const topUpBase = getAdTopUpBaseUSD(topUpAd);  // a stored $0 base is a base (as saveTopUps)
      const topUpWorkingTotal = existingTopUps.reduce((sum, t) => sum + (t.amount || 0), 0);
      // End-date preview: base end (before any top-up) + every extension day
      // in the working list — live, so the user sees the new end before saving.
      const topUpBaseEnd = getAdTopUpBaseEnd(topUpAd);
      const topUpWorkingDays = existingTopUps.reduce((sum, t) => sum + (parseInt(t.extendDays, 10) || 0), 0);
      const topUpBaseEndOk = topUpBaseEnd && !isNaN(new Date(topUpBaseEnd).getTime());
      const topUpNewEnd = topUpBaseEndOk ? new Date(new Date(topUpBaseEnd).getTime() + topUpWorkingDays * 86400000) : null;
      const isArTU = state.language === 'ar';
      // Receipt money still spendable for the working list: how much they CAN top up (null = not
      // receipt-funded).
      const topUpAvailable = _topUpAvailableNow(existingTopUps);

      modalContent = `
        <h2 class="text-2xl font-bold mb-4 flex items-center">
          <i data-lucide="trending-up" class="w-6 h-6 mr-2 text-blue-600"></i>
          ${isArTU ? 'إدارة الشحنات الإضافية' : 'Manage Top-ups'}
        </h2>
        <div class="space-y-4">
          <div class="p-4 bg-blue-50 dark:bg-blue-900/20 rounded-xl">
            <div class="text-sm font-medium text-blue-700 dark:text-blue-300">${isArTU ? 'تفاصيل الإعلان' : 'Ad Details'}</div>
            <div class="text-lg font-bold text-blue-600 mt-1">${isArTU ? 'الأصلي' : 'Original'}: ${fmtUsd((parseFloat(topUpBase) || 0))} ${isArTU ? '←' : '→'} ${isArTU ? 'الجديد' : 'New'}: <span id="topup-preview-new">${fmtUsd(((parseFloat(topUpBase) || 0) + topUpWorkingTotal))}</span></div>
            ${topUpBaseEndOk ? `<div class="text-sm font-medium text-blue-700 dark:text-blue-300 mt-1">${isArTU ? 'النهاية' : 'End'}: <span id="topup-preview-end" class="font-bold">${fmtDay(topUpNewEnd)}</span> <span id="topup-preview-end-extra" class="text-xs">${topUpWorkingDays > 0 ? (isArTU ? `(الأصلية ${fmtDay(topUpBaseEnd)} + ${topUpWorkingDays} يوم)` : `(original ${fmtDay(topUpBaseEnd)} + ${topUpWorkingDays} day${topUpWorkingDays > 1 ? 's' : ''})`) : ''}</span></div>` : ''}
            ${topUpAvailable !== null ? `<div class="text-sm font-bold mt-1 text-blue-700 dark:text-blue-300">${isArTU ? 'المتاح من وصولات التمويل' : 'Available on funding receipt(s)'}: <span id="topup-preview-available" class="${topUpAvailable < 0.01 ? 'text-rose-600' : 'text-emerald-600'}">${fmtUsd(topUpAvailable)}</span></div>` : ''}
            ${existingTopUps.length > 0 ? `<div class="text-xs text-slate-500 mt-1">${isArTU ? 'إجمالي الشحنات' : 'Total top-ups'}: ${fmtUsd(topUpWorkingTotal)}</div>` : ''}
          </div>

          <div id="topups-container" class="space-y-2">
            ${existingTopUps.map((topup, idx) => `
              <div class="p-3 bg-white dark:bg-slate-800 rounded-lg border border-slate-200 dark:border-slate-700 flex items-center justify-between">
                <div>
                  <div class="font-medium">${fmtUsd(topup.amount)}${(parseInt(topup.extendDays, 10) || 0) > 0 ? ` <span class="text-xs font-bold text-emerald-600">${isArTU ? `+${topup.extendDays} يوم` : `+${topup.extendDays} day${topup.extendDays > 1 ? 's' : ''}`}</span>` : ''}</div>
                  <div class="text-xs text-slate-500">${fmtDay(topup.date)} - ${Security.escapeHtml(topup.note || '')}</div>
                </div>
                <button type="button" onclick="removeTopUp(${idx})" class="text-rose-500 hover:text-rose-700">
                  <i data-lucide="x-circle" class="w-4 h-4"></i>
                </button>
              </div>
            `).join('')}
          </div>

          <div class="p-4 bg-slate-50 dark:bg-slate-900/50 rounded-xl space-y-3">
            <h4 class="text-sm font-medium">${isArTU ? 'إضافة شحنة جديدة' : 'Add New Top-up'}</h4>
            <div class="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <div>
                <label class="block text-xs mb-1">${isArTU ? 'المبلغ ($)' : 'Amount (USD)'}</label>
                <input type="text" inputmode="decimal" id="topup-amount" class="w-full glass-input px-3 py-2 rounded-lg" placeholder="0.00" oninput="sanitizeMoneyInput(this); _refreshTopUpPreview()" />
              </div>
              <div>
                <label class="block text-xs mb-1">${isArTU ? 'التاريخ' : 'Date'}</label>
                <input type="date" id="topup-date" value="${getTodayDateString()}" class="w-full glass-input px-3 py-2 rounded-lg" />
              </div>
              <div>
                <label class="block text-xs mb-1">${isArTU ? 'تمديد (أيام)' : 'Extend (days)'}</label>
                <input type="number" min="0" step="1" id="topup-extend-days" class="w-full glass-input px-3 py-2 rounded-lg" placeholder="0" oninput="_refreshTopUpPreview()" />
              </div>
            </div>
            <div>
              <label class="block text-xs mb-1">${isArTU ? 'ملاحظة' : 'Note'}</label>
              <input type="text" id="topup-note" class="w-full glass-input px-3 py-2 rounded-lg" placeholder="${isArTU ? 'سبب الشحنة...' : 'Reason for top-up...'}" />
            </div>
            <button type="button" onclick="addNewTopUp()" class="w-full btn-shine bg-blue-600 text-white px-4 py-2 rounded-xl font-bold">
              <i data-lucide="plus" class="w-4 h-4 inline mr-2"></i>${isArTU ? 'إضافة شحنة' : 'Add Top-up'}
            </button>
          </div>

          <div class="flex space-x-3 pt-4 border-t border-slate-200 dark:border-slate-700">
            <button onclick="saveTopUps()" class="flex-1 btn-shine bg-blue-600 text-white px-4 py-3 rounded-xl font-bold">
              <i data-lucide="check" class="w-4 h-4 inline mr-2"></i>${isArTU ? 'حفظ الشحنات' : 'Save Top-ups'}
            </button>
            <button onclick="closeModal()" class="flex-1 bg-slate-200 dark:bg-slate-700 px-4 py-3 rounded-xl font-bold">${isArTU ? 'إلغاء' : 'Cancel'}</button>
          </div>
        </div>
      `;
      break;
    case 'refund':
      const refundAd = state.modalData;
      const isArRf = state.language === 'ar';

      modalContent = `
        <h2 class="text-2xl font-bold mb-4 flex items-center">
          <i data-lucide="arrow-left-circle" class="w-6 h-6 mr-2 text-rose-600"></i>
          ${isArRf ? 'إدارة الاسترجاع' : 'Manage Refund'}
        </h2>
        <div class="space-y-4">
          <div class="p-4 bg-rose-50 dark:bg-rose-900/20 rounded-xl">
            <div class="text-sm font-medium text-rose-700 dark:text-rose-300">${isArRf ? 'مبلغ الإعلان' : 'Ad Amount'}</div>
            <div class="text-2xl font-bold text-rose-600">${fmtUsd(refundAd.amountUSD)} (${fmtLyd(refundAd.amountLocal)})</div>
            ${refundAd.refundType && refundAd.refundType !== 'None' ? `
              <div class="text-xs text-slate-500 mt-2">${isArRf ? 'الاسترجاع الحالي' : 'Current Refund'}: ${trStatus(refundAd.refundType)} - ${fmtUsd(refundAd.refundAmount)} (${trStatus(refundAd.refundStatus || 'Pending')})</div>
            ` : ''}
          </div>

          <div>
            <label class="block text-sm font-medium mb-2">${isArRf ? 'نوع الاسترجاع' : 'Refund Type'}</label>
            <select id="refund-type" class="w-full glass-input px-4 py-2 rounded-xl" onchange="toggleRefundAmount(this.value)">
              ${REFUND_TYPES.map(t => `<option value="${t}" ${refundAd.refundType === t ? 'selected' : ''}>${trStatus(t)}</option>`).join('')}
            </select>
          </div>

          <div id="refund-amount-section" class="${!refundAd.refundType || refundAd.refundType === 'None' ? 'hidden' : ''}">
            <label class="block text-sm font-medium mb-2">${isArRf ? 'مبلغ الاسترجاع ($)' : 'Refund Amount (USD)'}</label>
            <input type="text" inputmode="decimal" id="refund-amount" value="${Security.escapeHtml(String(refundAd.refundAmount || (refundAd.refundType === 'Full' ? refundAd.amountUSD : 0)))}" class="w-full glass-input px-4 py-2 rounded-xl" oninput="sanitizeMoneyInput(this)" />
          </div>

          <div id="refund-status-section" class="${!refundAd.refundType || refundAd.refundType === 'None' ? 'hidden' : ''}">
            <label class="block text-sm font-medium mb-2">${isArRf ? 'حالة الاسترجاع' : 'Refund Status'}</label>
            <select id="refund-status" class="w-full glass-input px-4 py-2 rounded-xl">
              <option value="Pending" ${refundAd.refundStatus === 'Pending' ? 'selected' : ''}>${trStatus('Pending')}</option>
              <option value="Refunded" ${refundAd.refundStatus === 'Refunded' ? 'selected' : ''}>${isArRf ? 'تم الاسترجاع' : 'Refunded'}</option>
            </select>
          </div>

          <div class="p-3 bg-amber-50 dark:bg-amber-900/20 rounded-xl flex items-start space-x-2">
            <i data-lucide="alert-triangle" class="w-4 h-4 text-amber-600 mt-0.5"></i>
            <p class="text-xs text-amber-700 dark:text-amber-300">${isArRf ? 'الاسترجاع سيغيّر حالة الإعلان إلى ملغي وسيتتبع مبلغ الاسترجاع.' : 'Refunds will mark the ad status as Canceled and track the refund amount.'}</p>
          </div>

          <div class="flex space-x-3 pt-4 border-t border-slate-200 dark:border-slate-700">
            <button onclick="saveRefund()" class="flex-1 btn-shine bg-rose-600 text-white px-4 py-3 rounded-xl font-bold">
              <i data-lucide="check" class="w-4 h-4 inline mr-2"></i>${isArRf ? 'حفظ الاسترجاع' : 'Save Refund'}
            </button>
            <button onclick="closeModal()" class="flex-1 bg-slate-200 dark:bg-slate-700 px-4 py-3 rounded-xl font-bold">${isArRf ? 'إلغاء' : 'Cancel'}</button>
          </div>
        </div>
      `;
      break;
    case 'recovery-key': {
      const rtl = state.language === 'ar';
      const key = String(state.modalData?.recoveryKey || '');
      modalContent = `
        <div class="text-center">
          <div class="w-16 h-16 rounded-full bg-gradient-to-br from-indigo-500 to-purple-600 flex items-center justify-center mx-auto mb-4">
            <i data-lucide="key" class="w-8 h-8 text-white"></i>
          </div>
          <h2 class="text-2xl font-bold text-slate-800 dark:text-white mb-2">${rtl ? 'مفتاح الاستعادة' : 'Recovery Key'}</h2>
          <p class="text-slate-600 dark:text-slate-300 mb-4 text-sm">
            ${rtl
              ? 'احفظ هذا المفتاح في مكان آمن. يمكنك استخدامه لإعادة تعيين كلمة المرور في الوضع المحلي.'
              : 'Save this key in a safe place. It can reset passwords in local mode.'}
          </p>
          <div class="p-4 rounded-xl bg-slate-50 dark:bg-slate-900/50 border border-slate-200 dark:border-slate-700 mb-4">
            <div class="text-xs text-slate-400 mb-2">${rtl ? 'المفتاح' : 'Key'}</div>
            <div class="font-mono text-sm break-all select-all text-slate-800 dark:text-slate-200">${Security.escapeHtml(key)}</div>
          </div>
          <div class="flex space-x-3">
            <button type="button" onclick="copyTextToClipboard('${key}').then(ok => showNotification(ok ? '${rtl ? 'تم النسخ' : 'Copied'}' : '${rtl ? 'فشل النسخ' : 'Copy Failed'}', ok ? '${rtl ? 'تم نسخ مفتاح الاستعادة' : 'Recovery key copied'}' : '${rtl ? 'الرجاء النسخ يدوياً' : 'Please copy manually'}', ok ? 'success' : 'error'))" class="flex-1 btn-shine bg-indigo-600 text-white px-6 py-3 rounded-xl font-bold hover:bg-indigo-700">
              <i data-lucide="copy" class="w-4 h-4 inline mr-2"></i>${rtl ? 'نسخ' : 'Copy'}
            </button>
            <button type="button" onclick="closeModal()" class="flex-1 bg-slate-200 dark:bg-slate-700 px-6 py-3 rounded-xl font-bold hover:bg-slate-300">
              ${rtl ? 'تم' : 'Done'}
            </button>
          </div>
        </div>
      `;
      break;
    }
    case 'password-reset': {
      const rtl = state.language === 'ar';
      const step = String(state.modalData?.step || (isServerModeEnabled() ? 'request' : 'local'));
      const emailVal = String(state.modalData?.email || '');
      const tokenVal = String(state.modalData?.token || '');

      if (isServerModeEnabled()) {
        if (step === 'confirm') {
          modalContent = `
            <div class="text-center mb-4">
              <div class="w-14 h-14 rounded-2xl bg-gradient-to-br from-indigo-500 to-purple-600 flex items-center justify-center mx-auto mb-3">
                <i data-lucide="shield-check" class="w-7 h-7 text-white"></i>
              </div>
              <h2 class="text-2xl font-bold text-slate-800 dark:text-white">${t('resetPassword')}</h2>
              <p class="text-sm text-slate-500">${rtl ? 'أدخل رمز الاستعادة وكلمة المرور الجديدة' : 'Enter your reset code and new password'}</p>
            </div>

            <div class="space-y-4">
              <div>
                <label class="block text-sm font-medium mb-2">${t('resetCode')}</label>
                <input type="text" id="pwreset-token" dir="ltr" value="${Security.escapeHtml(tokenVal)}" class="w-full px-4 py-3 glass-input rounded-xl" placeholder="${rtl ? 'أدخل الرمز' : 'Enter code'}" />
              </div>
              <div>
                <label class="block text-sm font-medium mb-2">${t('newPassword')}</label>
                <input type="password" id="pwreset-new" dir="ltr" lang="en" autocapitalize="none" autocorrect="off" spellcheck="false" class="w-full px-4 py-3 glass-input rounded-xl" placeholder="${rtl ? 'على الأقل 8 أحرف' : 'Min. 8 characters'}" minlength="8" />
              </div>
              <div>
                <label class="block text-sm font-medium mb-2">${t('confirmPassword')}</label>
                <input type="password" id="pwreset-confirm" dir="ltr" lang="en" autocapitalize="none" autocorrect="off" spellcheck="false" class="w-full px-4 py-3 glass-input rounded-xl" placeholder="••••••••" minlength="8" />
              </div>
              <div class="flex space-x-3 pt-2">
                <button type="button" onclick="passwordResetConfirmServer()" class="flex-1 btn-shine bg-indigo-600 text-white px-6 py-3 rounded-xl font-bold hover:bg-indigo-700">
                  <i data-lucide="check" class="w-4 h-4 inline mr-2"></i>${t('resetPassword')}
                </button>
                <button type="button" onclick="state.modalData.step='request'; state.modalData.token=''; renderModal();" class="flex-1 bg-slate-200 dark:bg-slate-700 px-6 py-3 rounded-xl font-bold hover:bg-slate-300">
                  ${rtl ? 'رجوع' : 'Back'}
                </button>
              </div>
            </div>
          `;
        } else {
          modalContent = `
            <div class="text-center mb-4">
              <div class="w-14 h-14 rounded-2xl bg-gradient-to-br from-indigo-500 to-purple-600 flex items-center justify-center mx-auto mb-3">
                <i data-lucide="mail" class="w-7 h-7 text-white"></i>
              </div>
              <h2 class="text-2xl font-bold text-slate-800 dark:text-white">${t('resetPassword')}</h2>
              <p class="text-sm text-slate-500">${rtl ? 'سنرسل رمز استعادة إلى بريدك' : 'We will send a reset code to your email'}</p>
            </div>

            <div class="space-y-4">
              <div>
                <label class="block text-sm font-medium mb-2">${t('email')}</label>
                <input type="email" id="pwreset-email" dir="ltr" lang="en" inputmode="email" autocapitalize="none" autocorrect="off" spellcheck="false" value="${Security.escapeHtml(emailVal)}" class="w-full px-4 py-3 glass-input rounded-xl" placeholder="name@company.com" />
              </div>
              <div class="flex space-x-3 pt-2">
                <button type="button" onclick="passwordResetRequestServer()" class="flex-1 btn-shine bg-indigo-600 text-white px-6 py-3 rounded-xl font-bold hover:bg-indigo-700">
                  <i data-lucide="send" class="w-4 h-4 inline mr-2"></i>${t('sendResetCode')}
                </button>
                <button type="button" onclick="closeModal()" class="flex-1 bg-slate-200 dark:bg-slate-700 px-6 py-3 rounded-xl font-bold hover:bg-slate-300">
                  ${t('cancel')}
                </button>
              </div>
              <div class="text-[11px] text-slate-400">
                ${rtl ? 'لن نخبرك إن كان البريد موجوداً أم لا.' : 'We do not reveal whether an email exists.'}
              </div>
            </div>
          `;
        }
      } else {
        // Local mode reset: requires Recovery Key
        const hasRecovery = !!(state.localRecovery?.hash && state.localRecovery?.salt);
        modalContent = `
          <div class="text-center mb-4">
            <div class="w-14 h-14 rounded-2xl bg-gradient-to-br from-emerald-500 to-cyan-500 flex items-center justify-center mx-auto mb-3">
              <i data-lucide="key" class="w-7 h-7 text-white"></i>
            </div>
            <h2 class="text-2xl font-bold text-slate-800 dark:text-white">${t('resetPassword')}</h2>
            <p class="text-sm text-slate-500">${rtl ? 'وضع محلي: استخدم مفتاح الاستعادة' : 'Local mode: use the Recovery Key'}</p>
          </div>

          ${!hasRecovery ? `
            <div class="p-4 rounded-xl bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-800 text-sm text-amber-800 dark:text-amber-200 mb-4">
              <div class="font-bold mb-1">${rtl ? 'لا يوجد مفتاح استعادة' : 'No Recovery Key set'}</div>
              <div>${rtl ? 'اطلب من الأدمن إنشاء مفتاح: الإعدادات → الأمان.' : 'Ask Admin to create one: Settings → Security.'}</div>
            </div>
          ` : ''}

          <div class="space-y-4">
            <div>
              <label class="block text-sm font-medium mb-2">${t('email')}</label>
              <input type="email" id="pwreset-email" dir="ltr" lang="en" inputmode="email" autocapitalize="none" autocorrect="off" spellcheck="false" class="w-full px-4 py-3 glass-input rounded-xl" placeholder="name@company.com" />
            </div>
            <div>
              <label class="block text-sm font-medium mb-2">${t('recoveryKey')}</label>
              <input type="text" id="pwreset-recovery" dir="ltr" class="w-full px-4 py-3 glass-input rounded-xl" placeholder="${rtl ? 'ألصق مفتاح الاستعادة' : 'Paste recovery key'}" ${hasRecovery ? '' : 'disabled'} />
            </div>
            <div>
              <label class="block text-sm font-medium mb-2">${t('newPassword')}</label>
              <input type="password" id="pwreset-new" dir="ltr" lang="en" autocapitalize="none" autocorrect="off" spellcheck="false" class="w-full px-4 py-3 glass-input rounded-xl" placeholder="${rtl ? 'على الأقل 8 أحرف' : 'Min. 8 characters'}" minlength="8" ${hasRecovery ? '' : 'disabled'} />
            </div>
            <div>
              <label class="block text-sm font-medium mb-2">${t('confirmPassword')}</label>
              <input type="password" id="pwreset-confirm" dir="ltr" lang="en" autocapitalize="none" autocorrect="off" spellcheck="false" class="w-full px-4 py-3 glass-input rounded-xl" placeholder="••••••••" minlength="8" ${hasRecovery ? '' : 'disabled'} />
            </div>
            <div class="flex space-x-3 pt-2">
              <button type="button" onclick="passwordResetConfirmLocal()" class="flex-1 btn-shine bg-emerald-600 text-white px-6 py-3 rounded-xl font-bold hover:bg-emerald-700 ${hasRecovery ? '' : 'opacity-50 cursor-not-allowed'}" ${hasRecovery ? '' : 'disabled'}>
                <i data-lucide="check" class="w-4 h-4 inline mr-2"></i>${t('resetPassword')}
              </button>
              <button type="button" onclick="closeModal()" class="flex-1 bg-slate-200 dark:bg-slate-700 px-6 py-3 rounded-xl font-bold hover:bg-slate-300">
                ${t('cancel')}
              </button>
            </div>
          </div>
        `;
      }
      break;
    }
    case 'change-password': {
      const rtl = state.language === 'ar';
      modalContent = `
        <div class="text-center mb-4">
          <div class="w-14 h-14 rounded-2xl bg-gradient-to-br from-emerald-500 to-cyan-500 flex items-center justify-center mx-auto mb-3">
            <i data-lucide="lock" class="w-7 h-7 text-white"></i>
          </div>
          <h2 class="text-2xl font-bold text-slate-800 dark:text-white">${t('changePassword')}</h2>
          <p class="text-sm text-slate-500">
            ${rtl ? 'أدخل كلمة المرور الحالية ثم كلمة المرور الجديدة' : 'Enter your current password and your new password'}
          </p>
        </div>

        <form id="modal-form" class="space-y-4">
          <div>
            <label class="block text-sm font-medium mb-2">${t('currentPassword')}</label>
            <input type="password" id="cp-current" dir="ltr" lang="en" autocapitalize="none" autocorrect="off" spellcheck="false" required class="w-full px-4 py-3 glass-input rounded-xl" placeholder="••••••••" />
          </div>
          <div>
            <label class="block text-sm font-medium mb-2">${t('newPassword')}</label>
            <input type="password" id="cp-new" dir="ltr" lang="en" autocapitalize="none" autocorrect="off" spellcheck="false" required minlength="8" class="w-full px-4 py-3 glass-input rounded-xl" placeholder="${rtl ? 'على الأقل 8 أحرف' : 'Min. 8 characters'}" />
          </div>
          <div>
            <label class="block text-sm font-medium mb-2">${t('confirmPassword')}</label>
            <input type="password" id="cp-confirm" dir="ltr" lang="en" autocapitalize="none" autocorrect="off" spellcheck="false" required minlength="8" class="w-full px-4 py-3 glass-input rounded-xl" placeholder="••••••••" />
          </div>
          <div class="flex space-x-3 pt-2">
            <button type="submit" class="flex-1 btn-shine bg-emerald-600 text-white px-6 py-3 rounded-xl font-bold hover:bg-emerald-700">
              <i data-lucide="check" class="w-4 h-4 inline mr-2"></i>${t('save')}
            </button>
            <button type="button" onclick="closeModal()" class="flex-1 bg-slate-200 dark:bg-slate-700 px-6 py-3 rounded-xl font-bold hover:bg-slate-300">
              ${t('cancel')}
            </button>
          </div>
          <div class="text-[11px] text-slate-400">
            ${isServerModeEnabled()
              ? (rtl ? 'في وضع السيرفر: سيتم تسجيل الخروج من الجلسات الأخرى.' : 'Server mode: other sessions will be logged out.')
              : (rtl ? 'في الوضع المحلي: التغيير ينطبق على هذا المتصفح.' : 'Local mode: applies to this browser data.')}
          </div>
        </form>
      `;
      break;
    }
    case 'subscription-lock': {
      // iPhone app: nothing is sold in it, so the sheet has no price, Subscribe or Charge wallet.
      if (inAppPurchasingHidden()) {
        const isArLock = state.language === 'ar';
        modalContent = `
          <h2>${Security.escapeHtml(String(state.modalData?.serviceName || ''))}</h2>
          <p class="text-sm">${isArLock ? 'هذه الخدمة غير مفعّلة في حسابك.' : 'This service is not active on your account.'}</p>
          ${hubNoPurchaseLine('mt-2')}
          <button type="button" onclick="closeModal()" class="touch-target mt-4 w-full font-bold">${isArLock ? 'إغلاق' : 'Close'}</button>`;
        break;
      }
      // Paywall: server-catalog plans only, bought via handleSubscribePlan; a short wallet goes to
      // Charge wallet (the shortfall).
      const lockServiceId = state.modalData?.serviceId || '';
      const lockSubscribeToId = state.modalData?.subscribeToId || lockServiceId;
      const lockServiceName = state.modalData?.serviceName || 'Service';
      const preferredPlanId = String(state.modalData?.planId || '');
      const isRTL = state.language === 'ar';
      const lockCatalog = Array.isArray(state.subscriptionPlans) ? state.subscriptionPlans : [];
      let lockPlans = typeof getPlansForService === 'function' ? getPlansForService(lockSubscribeToId) : [];
      // A plan chosen on the Plans page may be a bundle whose first service is
      // not the one being unlocked — make sure it leads the list.
      const preferredPlan = preferredPlanId ? lockCatalog.find(p => p && String(p.id) === preferredPlanId) : null;
      if (preferredPlan) lockPlans = [preferredPlan, ...lockPlans.filter(p => String(p.id) !== preferredPlanId)];
      const lydBalanceMinor = state.currentUser?.id ? WALLET.getBalanceMinor(state.currentUser.id, 'LYD') : 0;
      const lockServiceLabel = (sid) => {
        const svc = SERVICES[sid] || SMART_SYSTEMS_CHILDREN[sid];
        return Security.escapeHtml(String(svc ? (isRTL ? svc.nameAr : svc.name) : sid));
      };
      const lockPeriod = (days) => {
        const d = Number(days) || 30;
        if (d === 30 || d === 31) return isRTL ? '/ شهر' : '/ month';
        if (d === 365 || d === 360) return isRTL ? '/ سنة' : '/ year';
        return isRTL ? `/ ${d} يوم` : `/ ${d} days`;
      };
      const lockMoney = (minor) => walletShow(Math.max(0, Number(minor) || 0), 'LYD');
      const lockChargeLink = `<button type="button" onclick="closeModal(); if (typeof IS_STUDIO_SHELL !== 'undefined' && IS_STUDIO_SHELL && typeof adsStudioOpenChargeForm === 'function') adsStudioOpenChargeForm(${Math.max(0, (Number(lockPlans[0]?.priceMinor) || 0) - lydBalanceMinor)}); else if (typeof hubOpenChargeWallet === 'function') hubOpenChargeWallet(); else navigateTo('wallet');" class="touch-target w-full min-h-11 text-center text-sm font-bold text-blue-600 dark:text-blue-300">${isRTL ? 'اشحن المحفظة' : 'Charge wallet'}</button>`;
      // Charge wallet is admin-only outside the Ads Studio: others ask the office.
      const lockCanCharge = isCurrentUserAdmin() || (typeof IS_STUDIO_SHELL !== 'undefined' && IS_STUDIO_SHELL);
      const lockOffice = isRTL ? 'اطلب من المكتب شحن محفظتك.' : 'Ask the office to top up your wallet.';

      const planCard = (plan, primary) => {
        const planName = Security.escapeHtml(String((isRTL ? plan.nameAr : plan.name) || plan.id));
        const isBundle = Array.isArray(plan.serviceIds) && plan.serviceIds.length > 1;
        const price = Math.max(0, Number(plan.priceMinor) || 0);
        const after = lydBalanceMinor - price;
        const short = after < 0;
        const safePlanId = Security.escapeHtml(String(plan.id));
        const buyLabel = `${isRTL ? 'اشترك' : 'Subscribe'}${price > 0 ? ` — ${lockMoney(price)}` : ''}`;
        const includes = (Array.isArray(plan.serviceIds) ? plan.serviceIds : []).map(sid =>
          `<span class="rounded-full bg-slate-100 dark:bg-slate-800 px-2.5 py-1 text-[11px] font-semibold text-slate-600 dark:text-slate-300">${lockServiceLabel(sid)}</span>`).join('');
        if (!primary) {
          return `
            <div class="rounded-2xl border border-slate-200 dark:border-slate-700 p-3 flex items-center justify-between gap-3">
              <div class="min-w-0">
                <div class="truncate text-sm font-bold text-slate-800 dark:text-white">${planName}${isBundle ? ` <span class="ms-1 rounded-full bg-gradient-to-r from-blue-600 to-teal-400 px-2 py-0.5 text-[10px] font-extrabold text-white">${isRTL ? 'الأفضل قيمة' : 'Best value'}</span>` : ''}</div>
                <div class="text-xs text-slate-500" dir="ltr">${price > 0 ? Security.escapeHtml(lockMoney(price)) : (isRTL ? 'مجاني' : 'Free')} ${Security.escapeHtml(lockPeriod(plan.durationDays))}</div>
              </div>
              <button type="button" onclick="handleSubscribePlan('${safePlanId}', '${Security.escapeHtml(String(lockServiceId))}', ${price})" ${short ? 'disabled' : ''} class="touch-target min-h-10 rounded-xl px-4 text-sm font-bold ${short ? 'bg-slate-200 dark:bg-slate-700 text-slate-400 cursor-not-allowed' : 'btn-shine bg-blue-600 text-white hover:bg-blue-700'}">${isRTL ? 'اشترك' : 'Subscribe'}</button>
            </div>`;
        }
        return `
          <div class="text-start">
            ${includes ? `<div class="flex flex-wrap gap-1.5 mb-3">${includes}</div>` : ''}
            ${Number(plan.savingsPct) > 0 ? `<div class="mb-3 text-[11px] font-bold text-emerald-600 dark:text-emerald-400">${isRTL ? `وفّر ${Number(plan.savingsPct)}%` : `Save ${Number(plan.savingsPct)}%`}</div>` : ''}
            <div class="rounded-2xl border border-slate-200 dark:border-slate-700 divide-y divide-slate-200 dark:divide-slate-700 text-sm mb-4">
              <div class="flex items-center justify-between gap-3 px-4 py-3"><span class="text-slate-500">${isRTL ? 'الباقة' : 'Plan'}</span><span class="font-extrabold text-slate-900 dark:text-white" dir="ltr">${price > 0 ? Security.escapeHtml(lockMoney(price)) : (isRTL ? 'مجاني' : 'Free')} <span class="text-[11px] font-semibold text-slate-500">${Security.escapeHtml(lockPeriod(plan.durationDays))}</span></span></div>
              <div class="flex items-center justify-between gap-3 px-4 py-3"><span class="text-slate-500">${isRTL ? 'رصيد المحفظة' : 'Wallet balance'}</span><span class="font-bold text-slate-900 dark:text-white" dir="ltr">${Security.escapeHtml(lockMoney(lydBalanceMinor))}</span></div>
              <div class="flex items-center justify-between gap-3 px-4 py-3"><span class="text-slate-500">${short ? (isRTL ? 'ينقصك' : 'You need') : (isRTL ? 'الرصيد بعد' : 'Balance after')}</span><span class="font-bold ${short ? 'text-rose-600' : 'text-emerald-600'}" dir="ltr">${Security.escapeHtml(lockMoney(Math.abs(after)))}</span></div>
            </div>
            <button type="button" onclick="handleSubscribePlan('${safePlanId}', '${Security.escapeHtml(String(lockServiceId))}', ${price})" ${short ? 'disabled' : ''} class="touch-target w-full min-h-14 rounded-2xl text-base font-bold ${short ? 'bg-slate-200 dark:bg-slate-700 text-slate-400 cursor-not-allowed' : 'btn-shine bg-blue-600 text-white hover:bg-blue-700'}">${buyLabel}</button>
            ${short ? `<div class="mt-2 text-center text-[11px] font-bold text-rose-600">${lockCanCharge ? (isRTL ? 'الرصيد غير كافٍ — اشحن المحفظة أولاً.' : 'Balance is short — charge the wallet first.') : (isRTL ? 'الرصيد غير كافٍ — اطلب من المكتب شحن محفظتك.' : 'Balance is short — ask the office to top up your wallet.')}</div>` : ''}
          </div>`;
      };

      const primaryPlan = lockPlans[0] || null;
      const otherPlans = lockPlans.slice(1);
      const sheetTitle = Security.escapeHtml(String(primaryPlan ? ((isRTL ? primaryPlan.nameAr : primaryPlan.name) || primaryPlan.id) : lockServiceName));
      let plansBody = '';
      if (primaryPlan) {
        plansBody = `
          ${planCard(primaryPlan, true)}
          ${otherPlans.length ? `
            <div class="mt-5 mb-2 text-[11px] font-bold uppercase tracking-[0.06em] text-slate-400">${isRTL ? 'باقات أخرى' : 'Other plans'}</div>
            <div class="space-y-2 max-h-[30dvh] overflow-y-auto custom-scrollbar pe-1">${otherPlans.map(p => planCard(p, false)).join('')}</div>` : ''}`;
      } else if (isServerModeEnabled() && typeof subscriptionPlansLoadFailed !== 'undefined' && subscriptionPlansLoadFailed) {
        plansBody = `
          <div class="mb-2 rounded-2xl border border-rose-200 dark:border-rose-800 p-5 text-center text-sm text-rose-600">
            ${isRTL ? 'تعذّر تحميل الأسعار.' : 'Prices did not load.'}
            <div class="mt-3"><button onclick="refreshSubscriptionPlans(true).then(() => { if (state.activeModal === 'subscription-lock') renderModal(); })" class="touch-target min-h-10 px-3 text-xs font-bold text-blue-600">${isRTL ? 'إعادة المحاولة' : 'Retry'}</button></div>
          </div>`;
      } else if (isServerModeEnabled() && Array.isArray(state.subscriptionPlans) && state.subscriptionPlans.length) {
        // The catalog loaded and no active plan includes this service.
        plansBody = `
          <div class="mb-2 rounded-2xl border border-slate-200 dark:border-slate-700 p-5 text-center text-sm text-slate-500">
            ${isRTL ? 'هذه الخدمة غير متاحة للاشتراك حالياً. تواصل مع الإدارة.' : 'This service is not currently sold. Contact the administrator.'}
          </div>`;
      } else if (isServerModeEnabled()) {
        // Server mode, no plans yet (loading or failed): NEVER offer a purchase button here — it
        // would take real money while showing no price at all.
        plansBody = `
          <div class="mb-2 rounded-2xl border border-slate-200 dark:border-slate-700 p-5 text-center text-sm text-slate-500">
            <div class="w-6 h-6 mx-auto mb-2 border-4 border-blue-500 border-t-transparent rounded-full animate-spin"></div>
            ${isRTL ? 'جاري تحميل الأسعار…' : 'Loading prices…'}
            <div class="mt-3">
              <button onclick="refreshSubscriptionPlans(true).then(() => { if (state.activeModal === 'subscription-lock') renderModal(); })" class="touch-target min-h-10 px-3 text-xs font-bold text-blue-600 hover:text-blue-700 underline">
                ${isRTL ? 'إعادة المحاولة' : 'Retry'}
              </button>
            </div>
          </div>`;
      } else {
        plansBody = `
          <p class="mb-4 text-sm text-slate-600 dark:text-slate-300 text-start">
            ${isRTL ? `أنت غير مشترك في <strong>${Security.escapeHtml(String(lockServiceName))}</strong>.` : `You are not subscribed to <strong>${Security.escapeHtml(String(lockServiceName))}</strong>.`}
          </p>
          <div class="mb-4 flex items-center justify-between rounded-2xl border border-slate-200 dark:border-slate-700 px-4 py-3 text-sm">
            <span class="text-slate-500">${isRTL ? 'رصيد المحفظة' : 'Wallet balance'}</span>
            <span class="font-bold" dir="ltr">${Security.escapeHtml(lockMoney(lydBalanceMinor))}</span>
          </div>
          <button onclick="handleSubscribe('${Security.escapeHtml(String(lockSubscribeToId))}', '${Security.escapeHtml(String(lockServiceId))}')" class="touch-target w-full min-h-14 btn-shine bg-blue-600 text-white rounded-2xl text-base font-bold hover:bg-blue-700">
            <i data-lucide="check" class="w-4 h-4 inline me-2"></i>${isRTL ? 'اشترك' : 'Subscribe'}
          </button>`;
      }
      modalContent = `
        <div class="flex items-center justify-between gap-3 mb-4">
          <div class="min-w-0 text-start">
            <div class="text-[11px] font-bold uppercase tracking-[0.06em] text-slate-400">${isRTL ? 'يتطلب اشتراكاً' : 'Requires subscription'}</div>
            <h2 class="truncate text-xl font-extrabold text-slate-900 dark:text-white">${sheetTitle}</h2>
          </div>
          <button type="button" onclick="closeModal()" class="touch-target flex h-10 w-10 flex-shrink-0 items-center justify-center rounded-full bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-200" aria-label="${isRTL ? 'إغلاق' : 'Close'}"><i data-lucide="x" class="w-4 h-4"></i></button>
        </div>
        ${plansBody}
        ${!isServerModeEnabled() ? '' : lockCanCharge ? lockChargeLink : `<p class="text-center text-sm text-slate-500 dark:text-slate-400">${lockOffice}</p>`}
      `;
      break;
    }

    case 'data-integrity': {
      const isArIntegrity = state.language === 'ar';
      const report = state.modalData && typeof state.modalData === 'object' ? state.modalData : {};
      const issues = Array.isArray(report.issues) ? report.issues : [];
      const healthy = report.ok === true;
      modalContent = `
        <div class="max-h-[80dvh] overflow-y-auto custom-scrollbar pr-1">
          <div class="text-center mb-5">
            <div class="w-14 h-14 rounded-2xl ${healthy ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-300' : 'bg-rose-100 text-rose-700 dark:bg-rose-900/30 dark:text-rose-300'} flex items-center justify-center mx-auto mb-3">
              <i data-lucide="${healthy ? 'shield-check' : 'shield-alert'}" class="w-7 h-7"></i>
            </div>
            <h2 class="text-2xl font-bold">${isArIntegrity ? 'فحص سلامة البيانات' : 'Data Integrity Check'}</h2>
            <p class="mt-2 text-sm ${healthy ? 'text-emerald-700 dark:text-emerald-300' : 'text-rose-700 dark:text-rose-300'} font-bold">
              ${healthy
                ? (isArIntegrity ? 'لم يتم العثور على مشاكل في الروابط أو التكرار.' : 'No duplicate or broken-link problems were found.')
                : (isArIntegrity ? `تم العثور على ${Number(report.issueCount || 0)} مشكلة تحتاج إلى مراجعة.` : `${Number(report.issueCount || 0)} problem(s) need review.`)}
            </p>
          </div>
          <div class="grid grid-cols-2 gap-3 mb-4">
            <div class="rounded-xl bg-slate-50 dark:bg-slate-900/50 p-3 text-center">
              <div class="text-2xl font-bold">${Number(report.recordsChecked || 0).toLocaleString()}</div>
              <div class="text-xs text-slate-500">${isArIntegrity ? 'سجل تم فحصه' : 'Records checked'}</div>
            </div>
            <div class="rounded-xl bg-slate-50 dark:bg-slate-900/50 p-3 text-center">
              <div class="text-2xl font-bold ${healthy ? 'text-emerald-600' : 'text-rose-600'}">${Number(report.issueCount || 0).toLocaleString()}</div>
              <div class="text-xs text-slate-500">${isArIntegrity ? 'مشكلة' : 'Issues'}</div>
            </div>
          </div>
          ${issues.length ? `<div class="space-y-2">
            ${issues.map(item => `<div class="rounded-xl border border-rose-200 dark:border-rose-900/60 bg-rose-50/60 dark:bg-rose-950/20 p-3">
              <div class="flex flex-wrap items-center gap-2 text-xs">
                <span class="font-bold text-rose-700 dark:text-rose-300">${Security.escapeHtml(String(item.code || 'issue'))}</span>
                <span class="text-slate-500">${Security.escapeHtml(String(item.entityType || ''))} · ${Security.escapeHtml(String(item.entityId || ''))}</span>
              </div>
              <div class="mt-1 text-sm text-slate-700 dark:text-slate-200">${Security.escapeHtml(String(item.message || ''))}</div>
            </div>`).join('')}
            ${Number(report.hiddenIssueCount || 0) > 0 ? `<p class="text-xs text-slate-500 text-center">+${Number(report.hiddenIssueCount)} ${isArIntegrity ? 'مشكلة إضافية' : 'more issues'}</p>` : ''}
          </div>` : ''}
          <button type="button" onclick="closeModal()" class="mt-5 w-full min-h-12 rounded-xl bg-slate-200 dark:bg-slate-700 px-5 py-3 font-bold hover:bg-slate-300 dark:hover:bg-slate-600">
            ${isArIntegrity ? 'إغلاق' : 'Close'}
          </button>
        </div>`;
      break;
    }

    case 'clothes-product':
    case 'clothes-shipment':
    case 'clothes-order': {
      // Reachable with the lazy bundle missing only through odd restore
      // paths — load it and show a small wait card instead of crashing.
      if (typeof renderClothesProductModal !== 'function') {
        ensureClothesSystemLoaded().then(() => { try { if (String(state.activeModal || '').indexOf('clothes-') === 0) renderModal(); } catch (_) {} });
        modalContent = `<div class="p-8 text-center"><div class="w-8 h-8 mx-auto mb-3 border-4 border-blue-600 border-t-transparent rounded-full animate-spin"></div><p class="text-sm text-slate-500">${state.language === 'ar' ? 'جاري التحميل…' : 'Loading…'}</p></div>`;
        break;
      }
      modalContent = state.activeModal === 'clothes-product' ? renderClothesProductModal()
        : state.activeModal === 'clothes-shipment' ? renderClothesShipmentModal()
          : renderClothesOrderModal();
      break;
    }

    case 'wallet-topup': {
      const isArW = state.language === 'ar';
      const topupUser = state.users.find(u => u.id === state.modalData?.userId);
      const balanceLabel = topupUser ? walletShow(WALLET.getBalanceMinor(topupUser.id), WALLET.currency) : '';
      modalContent = `
        <h2 class="text-2xl font-bold mb-4 flex items-center gap-2">
          <i data-lucide="banknote" class="w-6 h-6 text-emerald-600"></i>
          ${isArW ? 'شحن محفظة' : 'Top Up Wallet'}
        </h2>
        <form id="modal-form" class="space-y-4">
          <div class="p-4 rounded-xl bg-emerald-50 dark:bg-emerald-900/20">
            <div class="font-bold text-slate-800 dark:text-white">${Security.escapeHtml(topupUser?.name || '')}</div>
            <div class="text-sm text-slate-500 dark:text-slate-400">${isArW ? 'الرصيد الحالي:' : 'Current balance:'} <span class="font-bold">${balanceLabel}</span></div>
          </div>
          <div>
            <label class="block text-sm font-medium mb-2">${isArW ? 'المبلغ (دينار) *' : 'Amount (LYD) *'}</label>
            <input type="text" inputmode="decimal" id="topup-amount" oninput="sanitizeMoneyInput(this)" required class="w-full glass-input px-4 py-2 rounded-xl" placeholder="0.00" />
          </div>
          <div>
            <label class="block text-sm font-medium mb-2">${isArW ? 'ملاحظة (مثال: دفع نقدي)' : 'Note (e.g. cash payment)'}</label>
            <input type="text" id="topup-memo" class="w-full glass-input px-4 py-2 rounded-xl" placeholder="${isArW ? 'اختياري' : 'Optional'}" />
          </div>
          <p class="text-xs text-slate-400 dark:text-slate-500">
            ${isArW ? 'سجّل هنا المال الذي استلمته من العميل خارج التطبيق (نقداً أو تحويلاً).' : 'Record money you received from this client outside the app (cash or transfer).'}
          </p>
          <div class="flex gap-3 pt-2">
            <button type="submit" class="flex-1 btn-shine bg-gradient-to-r from-emerald-500 to-teal-500 text-white px-6 py-3 rounded-xl font-bold shadow-lg">
              ${isArW ? 'إضافة الرصيد' : 'Add Credit'}
            </button>
            <button type="button" onclick="closeModal()" class="flex-1 bg-slate-200 dark:bg-slate-700 px-6 py-3 rounded-xl font-bold hover:bg-slate-300 dark:hover:bg-slate-600">
              ${isArW ? 'إلغاء' : 'Cancel'}
            </button>
          </div>
        </form>
      `;
      break;
    }
  }

  const modal = document.createElement('div');
  modal.id = 'app-modal';
  modal.className = 'mobile-dialog-overlay app-dialog-overlay fixed inset-0 bg-slate-900/60 backdrop-blur-sm z-50 flex items-center justify-center p-4';
  let modalSize = 'max-w-md';
  if (state.activeModal === 'split-payments' || state.activeModal === 'top-ups' || state.activeModal === 'refund') {
    modalSize = 'max-w-4xl';
  } else if (state.activeModal === 'customer-merge') {
    modalSize = 'max-w-3xl';
  } else if (state.activeModal === 'ad') {
    modalSize = 'max-w-xl';
  } else if (state.activeModal === 'receipt') {
    modalSize = 'max-w-lg';
  } else if (state.activeModal === 'clothes-product') {
    modalSize = 'max-w-xl'; // Room for the color/size/qty rows
  } else if (state.activeModal === 'clothes-shipment') {
    modalSize = 'max-w-2xl'; // Room for the shipment line rows
  } else if (state.activeModal === 'clothes-order') {
    modalSize = 'max-w-2xl'; // Room for the order line rows
  }
  // Make Ad/Receipt modals scroll on the whole panel (header + content) to avoid "nothing shows" confusion.
  const modalScrollable = state.activeModal === 'customer-merge'
    ? ' max-h-[90dvh] overflow-y-auto custom-scrollbar'
    : (state.activeModal === 'receipt' || state.activeModal === 'ad' || state.activeModal === 'subscription-lock')
      ? ' max-h-[90vh] overflow-y-auto custom-scrollbar'
      : '';
  const modalAccessibility = state.activeModal === 'customer-merge'
    ? ' role="dialog" aria-modal="true" aria-labelledby="customer-merge-title"'
    : '';
  modal.innerHTML = `<div class="glass-panel app-dialog-panel rounded-2xl p-6 w-full ${modalSize}${modalScrollable}"${modalAccessibility} onclick="event.stopPropagation()">${modalContent}</div>`;
  decorateAppModalPanel(modal.firstElementChild, {
    kind: state.activeModal, isEdit, isArabic: state.language === 'ar'
  });
  modal.onclick = closeModal;
  document.body.appendChild(modal);
  IconQueue.schedule(modal);

  if (state.activeModal === 'customer-merge') {
    const dialog = modal.firstElementChild;
    dialog?.addEventListener('keydown', event => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        closeModal();
        return;
      }
      if (event.key !== 'Tab') return;
      const focusable = Array.from(dialog.querySelectorAll(
        'button:not([disabled]), select:not([disabled]), input:not([disabled]), [href], [tabindex]:not([tabindex="-1"])'
      )).filter(element => !element.hidden && element.getAttribute('aria-hidden') !== 'true');
      if (focusable.length === 0) {
        event.preventDefault();
        dialog.querySelector('#customer-merge-title')?.focus();
        return;
      }
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (!focusable.includes(document.activeElement)) {
        event.preventDefault();
        (event.shiftKey ? last : first).focus();
      } else if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    });
    setTimeout(() => {
      if (!dialog?.isConnected) return;
      const previousControl = previousCustomerMergeFocusId
        ? dialog.querySelector(`#${previousCustomerMergeFocusId}`)
        : null;
      const focusTarget = previousControl || dialog.querySelector('#customer-merge-title');
      if (focusTarget && typeof focusTarget.focus === 'function') {
        try {
          focusTarget.focus({ preventScroll: true });
        } catch (_) {
          focusTarget.focus();
        }
      }
    }, 0);
  }
  
  if (state.activeModal === 'receipt') {
    setTimeout(() => {
      updateReceiptTotals();
      // Auto-serial: a NEW receipt with an auto-numbered method gets its number and the field locks for
      // such a method (editing too); opening the form never renumbers an existing receipt.
      initReceiptSerialOnOpen();
      updateReceiptStatusUI(document.getElementById('receipt-status')?.value || 'Paid');
      // Editing: pre-fill the customer with the RECEIPT's own stored phone (the customer's first
      // phone rewrote receipt.phoneNumber on save for a receipt taken on a second number).
      if (state.modalData && state.modalData.customerId) {
        const customer = state.customers.find(c => c.id === state.modalData.customerId);
        if (customer) {
          // Their numbers as text, matched in any spelling (an object entry went into the box and an untouched Save
          // stored "[object Object]"). None on file, or hidden from this role: '', and the name still shows.
          const phones = getCustomerPhoneEntries(customer);
          const stored = String(state.modalData.phoneNumber || '').trim();
          const storedKey = normalizeCustomerPhoneKey(stored);
          const own = !!stored && phones.some(p => p.value === stored || (isCustomerPhoneIdentityKey(storedKey) && p.key === storedKey));
          selectReceiptPhone(own ? stored : (phones[0]?.value || ''), customer.id);
        }
      }
      renderReceiptPhotoPreviews();
    }, 100);
  } else if (state.activeModal === 'ad') {
    setTimeout(() => {
      initAdFunding(state.modalData || {});
      // If editing, select the page to populate customer
      const adData = state.modalData || {};
      // A Meta draft may know its Facebook page before the local link: resolve it as the page field
      // does, so the customer picker fills from the RIGHT page.
      let initAdPageId = String(adData.pageId || '');
      if (!initAdPageId) {
        const initMetaPageId = String(adData.metaPageId || '').trim();
        const initMetaLinked = String(adData.metaAdId || '').trim() !== ''
          || String(adData.metaPageId || '').trim() !== '';
        if (initMetaPageId && initMetaLinked) {
          const resolved = state.pages.find(p => p && !p._deleted
            && String(p.metaPageId || '').trim() === initMetaPageId);
          if (resolved) initAdPageId = String(resolved.id);
        }
      }
      if (initAdPageId) {
        const preserveFunding = state.modalData !== null; // keep existing allocations during edit init
        selectAdPage(initAdPageId, preserveFunding);
        if (adData.customerId) {
          selectAdCustomer(adData.customerId, true);
        }
      }
      // Initialize payment status UI (default to 'paid' for new ads)
      const initialPaymentStatus = getAdPaymentState(adData);
      setAdPaymentStatus(initialPaymentStatus);
      updateAdDriverBudgetSummary();
      // Render funding list right away so the user always sees guidance / first allocation row
      renderAdFundingList();
      refreshAdFundingSummary();
      renderAdPhotoPreviews();
      if (initialPaymentStatus !== 'paid') {
        updateAdUnpaidTotals();
      }
    }, 100);
  } else if (state.activeModal === 'clothes-product') {
    setTimeout(() => {
      if (typeof refreshClothesVariantRows !== 'function') return; // bundle still loading
      refreshClothesVariantRows();
      refreshClothesPhotoPreview();
    }, 50);
  } else if (state.activeModal === 'clothes-shipment') {
    setTimeout(() => {
      if (typeof refreshClothesShipLines === 'function') refreshClothesShipLines();
    }, 50);
  } else if (state.activeModal === 'clothes-order') {
    setTimeout(() => {
      if (typeof refreshClothesOrderLines === 'function') refreshClothesOrderLines();
    }, 50);
  }
  
  const form = document.getElementById('modal-form');
  if (form) {
    // Reentrancy guard: creates await async work before the modal closes, so a double-click on Create
    // made duplicates. The disabled button shows it.
    let submitting = false;
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (submitting) return;
      submitting = true;
      const submitBtn = e.submitter || document.querySelector('button[type="submit"][form="modal-form"], #modal-form button[type="submit"]');
      if (submitBtn) submitBtn.disabled = true;
      try {
        await handleModalSubmit();
      } catch (err) {
        console.error('Modal submit error:', err);
        // The server's own reason (e.g. "A user with this email already exists"), known rules in
        // Arabic; a dropped connection says the save may have gone through, never raw 'Load failed'.
        const detail = _serverRefusalText(err?.message);
        const net = _isConnectionFailure(err) && _serverRefusalToast('save', '', err);
        showNotification(
          net ? net[0] : (state.language === 'ar' ? 'خطأ' : 'Error'),
          net ? net[1] : (detail || (state.language === 'ar' ? 'فشل حفظ التغييرات' : 'Failed to save changes')),
          'error'
        );
      } finally {
        submitting = false;
        if (submitBtn) submitBtn.disabled = false;
      }
    });
  }
}

// One request identity across response-loss retries: audit timestamps stay out of the fingerprint
// and the first payload is reused, so a retry never makes a second ad.
const _pendingAdMutationAttempts = new Map();

function getAdMutationFingerprint(action, adId, expectedLastModified, data) {
  const stable = Security.sanitizeObject(data || {});
  delete stable.createdAt;
  delete stable.updatedAt;
  delete stable.collectionDate;
  if (Array.isArray(stable.editHistory)) {
    stable.editHistory = stable.editHistory.map(row => ({ ...row, editedAt: '' }));
  }
  // A top-up's typed day stays (a changed day is a new Save); only an empty box's press time goes.
  if (Array.isArray(stable.topUps)) {
    stable.topUps = stable.topUps.map(row => ({ ...row, date: /T00:00:00\.000Z$/.test(row.date) ? row.date : '' }));
  }
  // A budget-growing Save stamps its growth row with the moment of the press: the delta stays, the date
  // goes, or the retry got a new key and a false "changed on another device" 409.
  if (Array.isArray(stable.amountAdjustments)) {
    stable.amountAdjustments = stable.amountAdjustments.map(row => ({ ...row, date: '' }));
  }
  return JSON.stringify({ action, adId, expectedLastModified: expectedLastModified ?? null, data: stable });
}

// A different Save of an ad while one is still sending: refused, never handed the first one's answer.
function adSaveBusyError(code) {
  const isAr = state.language === 'ar';
  return Object.assign(new Error(isAr
    ? 'حفظ آخر لهذا الإعلان ما زال قيد الإرسال. انتظر حتى ينتهي، ثم راجع الإعلان واحفظ تغييرك مرة أخرى.'
    : 'Another save of this ad is still being sent. Wait for it to finish, check the ad, then save your change again.'), { code });
}

// pinnedAdId: the open New Ad form's id. A changed re-submit after a lost answer keeps it (fresh key):
// a first Save that went through answers 409, never a second ad.
function getAdMutationAttempt(action, adId, expectedLastModified, data, pinnedAdId = '') {
  const act = String(action || '');
  const existingId = String(adId || '');
  const pinned = act === 'create' ? String(pinnedAdId || '') : '';
  const slot = act === 'create' ? 'create' : `${act}:${existingId}`;
  const fingerprint = getAdMutationFingerprint(act, existingId, expectedLastModified, data);
  const prior = _pendingAdMutationAttempts.get(slot);
  if (prior?.fingerprint === fingerprint && (!pinned || prior.adId === pinned)) {
    // A NEW form after the old one closed, with the first ad already on this device: its Save is known
    // to have gone through, so the same fields are a second ad (a replay answered "created" with none).
    const settled = !pinned && prior.formClosed && !prior.promise
      && (state.ads || []).some(ad => ad && String(ad.id) === prior.adId);
    if (!settled) return prior;
    _pendingAdMutationAttempts.delete(slot);
  }
  else if (prior?.promise) throw adSaveBusyError('AD_SAVE_BUSY');  // the in-flight slot stays the first Save's
  const attempt = {
    slot,
    fingerprint,
    adId: existingId || pinned || Security.generateSecureId('ad'),
    idempotencyKey: ensureOperationIdempotencyKey('', `ad-${act || 'mutate'}`),
    expectedLastModified,
    data: Security.sanitizeObject(data || {}),
    promise: null
  };
  _pendingAdMutationAttempts.set(slot, attempt);
  return attempt;
}

// A New Ad attempt whose answer never came outlives its form (a re-entered ad must not double), but
// only until that ad is seen on this device: getAdMutationAttempt reads this mark. Every path that
// removes the form calls this: resetClosedModalState, and closeSensitiveAuthenticatedUi (sign-out,
// session expiry, narrowed access), which closes the form without it.
function markAdCreateFormClosed() {
  const leftoverAdCreate = _pendingAdMutationAttempts.get('create');
  if (leftoverAdCreate) leftoverAdCreate.formClosed = true;
}

function completeAdMutationAttempt(attempt) {
  if (attempt && _pendingAdMutationAttempts.get(attempt.slot) === attempt) {
    _pendingAdMutationAttempts.delete(attempt.slot);
  }
}

// What the Edit Ad form shows, writes or funds from: a change to it while the form was open is a
// conflict (saving undid a colleague's top-up). Meta and spend syncs change none of it.
const AD_FORM_GUARDED_FIELDS = Object.freeze(['customerId', 'pageId', 'adLinks', 'adLink', 'paymentStatus',
  'collectionMethod', 'collectionPayments', 'paymentMethod', 'status', 'deliveryStatus', 'deliveryPersonId',
  'refundType', 'refundAmount', 'refundStatus', 'refundAllocationBaseline', 'refundDueBaseline', 'amountUSD',
  'amountLocal', 'exchangeRate', 'receiptAllocations', 'dueAllocations', 'mergedPaidAllocations',
  'linkedDeliveryReceiptId', 'companyFundingAllocations', 'companyDirectCoverageUSD', 'amountAdjustments',
  'topUps', 'initialAmountUSD', 'initialEndDate', 'startDate', 'endDate', 'days']);

function adChangedUnderOpenForm(opened, live) {
  if (!opened || !live || opened === live || Number(opened._lastModified) === Number(live._lastModified)) return false;
  return getAdPhotoCount(opened) !== getAdPhotoCount(live)
    || AD_FORM_GUARDED_FIELDS.some(key => Security.stableJson(opened[key] ?? null) !== Security.stableJson(live[key] ?? null));
}

async function installAdFromServer(id) {
  try { applyValidatedServerEntityBatch([{ collection: 'ads', entity: await apiGetEntity('ads', id) }], 'adReload'); } catch (_) {}
}

// An Edit Ad conflict: the newest copy (with its photos) goes into the open form for a fresh Save.
// False when it cannot be shown: the form stays as typed. oldDebt: the old-debt dialog changed it (u1#3).
async function reloadAdFormAfterConflict(sent, stillOpen, oldDebt = '') {
  if (isServerModeEnabled()) await installAdFromServer(sent.id);
  const fresh = state.ads.find(a => a && !a._deleted && String(a.id) === String(sent.id));
  // Photos it cannot show would be replaced by the next Save (editAd will not open then either).
  if (!stillOpen() || !fresh || Number(fresh._lastModified) === Number(sent._lastModified)
    || (can('ads', 'viewPhotos') && getAdPhotoCount(fresh) > 0 && !isEntityMediaHydrated('ads', fresh))) return false;
  state.modalData = fresh;
  state.tempMergeFunding = state.tempMixedReceiptTargetUSD = null;  // re-seeded as on open
  initAdFunding(fresh);
  renderModal();
  const isAr = state.language === 'ar';
  if (oldDebt) {
    showNotification(isAr ? 'تم تحديث الإعلان' : 'Ad Updated', isAr
      ? `${oldDebt === 'release' ? 'أُسقط الدين القديم' : 'سُجّل الدين القديم بالدولار الآن'}. راجع التمويل ثم احفظ مرة أخرى.`
      : `The old debt is now ${oldDebt === 'release' ? 'released' : 'recorded in dollars'}. Check the funding and save again.`, 'info');
    return true;
  }
  showNotification(isAr ? 'تعارض في التعديل' : 'Ad Changed', isAr
    ? 'تم تغيير هذا الإعلان من مستخدم آخر. حمّلنا أحدث نسخة — راجعه ثم احفظ مرة أخرى.'
    : 'This ad changed on another device. We loaded the latest version — check it and save again.', 'warning');
  return true;
}

// u1#3: a save refused for an old LYD debt runs the dialog and reloads the form (never a resave). True when handled.
async function handleOldLydDebtRefusalInAdForm(error, submitData, stillOpen) {
  if (!isOldLydDebtRefusal(error) || !submitData?.id || !stillOpen()) return false;
  const done = await resolveAdOldLydDebt(submitData.id, { force: true });
  if (!done) return false;
  if (!(stillOpen() && await reloadAdFormAfterConflict(submitData, stillOpen, done))) render();
  return true;
}

// The Edit Ad notice's "Set old debt rate": the dialog, then the open form shows the new funding.
async function setOldLydDebtRateFromForm(adId) {
  const sent = state.modalData, stillOpen = () => state.activeModal === 'ad' && state.modalData === sent;
  const done = await resolveAdOldLydDebt(adId);
  if (done && stillOpen()) await reloadAdFormAfterConflict(sent, stillOpen, done);
}

// u1#3, local mode as the server's settle_lyd_figure_after_edit: an old LYD debt kept Not Paid refuses (R1); marked Paid or
// Won't Pay it is settled or written off; a figure no reader counts never comes back to life. Null, or what to record.
function planLocalOldLydEdit(existing, next) {
  const debtRid = getAdUnpricedLydDebtReceiptId(existing), status = getAdPaymentState(next);
  let releaseReason = '';
  if (debtRid) {
    if (status === 'not_paid') throw oldLydDebtError();
    releaseReason = status === 'paid' ? 'marked_paid' : 'marked_wont_pay';
  } else if (existing && !_oldLydFigureLive(existing) && _oldLydFigureLive(next)) releaseReason = 'not_carried_back';
  if (!releaseReason) return null;
  const lydMinor = _localFundingMinor((debtRid ? existing : next).dueAmountToUseLYD);
  // Stored history text, written as the server writes it (exact cents; the history viewer translates it).
  const lydText = `${Math.floor(lydMinor / 100)}.${String(lydMinor % 100).padStart(2, '0')}`;
  const audit = { trigger: 'edit', releaseReason, lydMinor, receiptId: debtRid };
  if (!debtRid) {  // the receipt the stored row named; the one this edit links never carried the figure: apart
    audit.receiptId = _legacyDueReceiptIdForAd(existing) || String(existing.receiptId || '') || String(existing.linkedDeliveryReceiptId || '');
    audit.targetReceiptId = _legacyDueReceiptIdForAd(next);
  }
  return { change: { field: 'Old LYD Debt', from: `${lydText} LYD`, to: '0.00 LYD' }, audit };
}

// A New Ad re-submit met its own pinned id (409): the first Save went through while its answer was lost.
async function adoptAlreadySavedAd(form, stillOpen) {
  const adId = String(form?.dataset?.draftAdId || '');
  if (!adId) return false;
  const prior = _pendingAdMutationAttempts.get('create');
  if (prior?.adId === adId) completeAdMutationAttempt(prior);
  await installAdFromServer(adId);
  if (stillOpen()) closeModal();
  render();
  const isAr = state.language === 'ar';
  showNotification(isAr ? 'محفوظ مسبقاً' : 'Already saved', isAr
    ? 'هذا الإعلان محفوظ مسبقاً، فقد نجح الحفظ الأول. افتحه من الإعلانات لمراجعته.'
    : 'This ad was already saved: the first Save went through. Open it from Ads to check it.', 'warning');
  return true;
}

// The server's _financial_shop_coverage_link (company rows on receiptId, no due row), else ''.
function getAdShopCoverageLink(ad) {
  const rid = String(ad?.receiptId || '');
  return rid && getAdPaymentState(ad) === 'not_paid' && ad.collectionMethod === 'in_shop' && !_relinkNormalizePool(ad.dueAllocations).length
    && _relinkNormalizePool(ad.companyFundingAllocations).some(row => row.receiptId === rid) ? rid : '';
}

function resolveAdPrimaryReceiptId({ paymentStatus, collectionMethod, linkedDeliveryReceiptId, allocations, dueAllocations } = {}) {
  const normalizedStatus = getAdPaymentState({ paymentStatus });
  const normalizedCollection = String(collectionMethod || '').toLowerCase();
  if (normalizedStatus === 'not_paid' && normalizedCollection === 'driver') {
    return String(linkedDeliveryReceiptId || '');
  }
  if (normalizedStatus === 'not_paid' && normalizedCollection === 'in_shop') {
    return String((Array.isArray(dueAllocations) ? dueAllocations[0]?.receiptId : '') || '');
  }
  if (normalizedStatus === 'paid') {
    return String(Array.isArray(allocations) ? (allocations[0]?.receiptId || '') : '');
  }
  return '';
}

function buildServerAdMutationData(adUpdates, { create = false } = {}) {
  const data = Security.sanitizeObject(adUpdates || {});
  const hasPaymentStatus = Object.prototype.hasOwnProperty.call(adUpdates || {}, 'paymentStatus');
  const normalizedPaymentStatus = getAdPaymentState(adUpdates);
  if (hasPaymentStatus) data.paymentStatus = normalizedPaymentStatus;
  // Paid budgets come from the receipt rows on the server. A Not Paid + Driver budget is real debt
  // even with no receipt credit, so it is sent as one narrow request value.
  if (hasPaymentStatus && normalizedPaymentStatus === 'not_paid' && String(adUpdates?.collectionMethod || '').toLowerCase() === 'driver') {
    data.driverBudgetUSD = normalizeAdDriverBudgetUSD(adUpdates?.amountUSD);
  } else {
    delete data.driverBudgetUSD;
  }
  // The server derives these from the funding rows (a sent total could be forged), keeps its own
  // pre-refund stamps and stamps customerName from customerId; only the allocation requests stay inputs.
  for (const field of [
    'amountUSD', 'amountLocal', 'receiptIds', 'fundingReceiptId',
    'dueAmountToUseUSD', 'hasMergedPaidFunds', 'isPaid', 'initialAmountUSD',
    'spentUSD', 'canceledBy', 'customerName', 'preRefundStatus', 'preRefundSpentUSD'
  ]) delete data[field];
  if (create) {
    data.recordType = 'ad';
    data.topUps = [];
  }
  return data;
}

async function saveAdThroughAtomicServer(action, adId, expectedLastModified, data, pinForm = null) {
  if (action === 'update' && (!Number.isSafeInteger(expectedLastModified) || expectedLastModified < 0)) {
    throw new Error('This ad is missing its server version. Refresh and try again.');
  }
  const attempt = getAdMutationAttempt(action, adId, expectedLastModified, data, pinForm?.dataset?.draftAdId);
  if (action === 'create' && pinForm?.dataset) pinForm.dataset.draftAdId = attempt.adId;
  if (attempt.promise) return await attempt.promise;
  attempt.promise = (async () => {
    const payload = {
      action,
      adId: attempt.adId,
      idempotencyKey: attempt.idempotencyKey,
      data: attempt.data
    };
    if (action === 'update') payload.expectedLastModified = attempt.expectedLastModified;
    const response = await apiMutateAd(payload);
    const updatedReceipts = Array.isArray(response.updatedReceipts)
      ? response.updatedReceipts
      : [];
    const applied = applyValidatedServerEntityBatch([
      ...updatedReceipts.map(entity => ({ collection: 'receipts', entity })),
      { collection: 'ads', entity: response.ad }
    ], 'adMutation');
    const savedAd = applied[applied.length - 1];
    if (!savedAd) throw new Error('Invalid ad mutation response');
    completeAdMutationAttempt(attempt);
    return savedAd;
  })();
  try {
    return await attempt.promise;
  } catch (error) {
    // A replayed create whose ad was deleted since: the attempt goes (with the form's pin), so the next
    // Save is a new ad, not the same 404 until a reload.
    if (action === 'create' && error?.status === 404 && /^ad not found/i.test(String(error?.message || '').trim())) {
      completeAdMutationAttempt(attempt);
      if (pinForm?.dataset && pinForm.dataset.draftAdId === attempt.adId) delete pinForm.dataset.draftAdId;
    }
    throw error;
  } finally {
    attempt.promise = null;
  }
}

// A terminal ad (Stopped/Canceled/Completed/Lost or refunded) takes only a receipt RELINK or its
// SETTLE variant; these mirror the server's _financial_apply_relink (and apply it in local mode).
function adIsTerminalForEdit(ad) {
  const status = String((ad && ad.status) || '');
  const refundType = String((ad && ad.refundType) || '');
  return ['Stopped', 'Canceled', 'Completed', 'Lost'].indexOf(status) !== -1
    || (refundType !== '' && refundType !== 'None');
}

function _relinkPoolSum(rows) {
  return (Array.isArray(rows) ? rows : []).reduce(
    (sum, row) => sum + (parseFloat(row && row.amountUSD) || 0),
    0
  );
}

function _relinkNormalizePool(rows) {
  return (Array.isArray(rows) ? rows : [])
    .filter(row => row && row.receiptId && (parseFloat(row.amountUSD) || 0) > 0)
    .map(row => ({
      receiptId: String(row.receiptId),
      amountUSD: Math.round((parseFloat(row.amountUSD) || 0) * 100) / 100
    }));
}

// New pools when the save moves the ad onto a DIFFERENT receipt (each total kept to the cent), else
// null; omitted old receipts are freed. The server re-checks: this gates UX.
function computeTerminalRelinkPools(liveAd, adUpdates) {
  const oldPaid = _relinkNormalizePool(liveAd && liveAd.receiptAllocations);
  const oldDue = _relinkNormalizePool(liveAd && liveAd.dueAllocations);
  const newPaid = _relinkNormalizePool(adUpdates && adUpdates.receiptAllocations);
  const newDue = _relinkNormalizePool(adUpdates && adUpdates.dueAllocations);
  if (Math.abs(_relinkPoolSum(oldPaid) - _relinkPoolSum(newPaid)) > 0.005) return null;
  if (Math.abs(_relinkPoolSum(oldDue) - _relinkPoolSum(newDue)) > 0.005) return null;
  if (newPaid.length === 0 && newDue.length === 0) return null;
  const oldIds = new Set(oldPaid.concat(oldDue).map(row => row.receiptId));
  const newIds = new Set(newPaid.concat(newDue).map(row => row.receiptId));
  let moved = oldIds.size !== newIds.size;
  if (!moved) {
    newIds.forEach(id => { if (!oldIds.has(id)) moved = true; });
  }
  if (!moved) return null;
  return { paid: newPaid, due: newDue };
}

// The ad's CURRENT committed funding in both pools: for a terminal ad, what still holds receipt money
// (stop released the rest), so exactly what a settle moves ($1.24 of a stopped $9.00 ad, never $9.00).
function getAdCommittedFundingTotalUSD(ad) {
  const paid = _relinkPoolSum(_relinkNormalizePool(ad && ad.receiptAllocations));
  const due = _relinkPoolSum(_relinkNormalizePool(ad && ad.dueAllocations));
  return Math.round((paid + due) * 100) / 100;
}

// SETTLE (terminal ads): the debt flips not_paid -> paid and the committed total (paid + due) moves
// onto PAID receipt rows to the cent, freeing the unpaid receipt. New pools or null; the server re-checks.
// Its gate too: a terminal STATUS and no active refund. A refund's frozen baselines never sit beside a
// flipped payment status: local mode settled a refunded debt, and undoing the refund then put the old due
// rows back on the paid receipt beside its new paid row ($70 drawn for a $50 ad).
function computeTerminalSettlePools(liveAd, adUpdates) {
  if (['Stopped', 'Canceled', 'Completed', 'Lost'].indexOf(String((liveAd && liveAd.status) || '')) === -1) return null;
  if (['', 'None'].indexOf(String((liveAd && liveAd.refundType) || '')) === -1) return null;
  if (getAdPaymentState(liveAd) !== 'not_paid') return null;
  if (getAdPaymentState(adUpdates) !== 'paid') return null;
  const newPaid = _relinkNormalizePool(adUpdates && adUpdates.receiptAllocations);
  const newDue = _relinkNormalizePool(adUpdates && adUpdates.dueAllocations);
  if (newDue.length !== 0 || newPaid.length === 0) return null;
  const committed = getAdCommittedFundingTotalUSD(liveAd);
  if (committed <= 0.005) return null;
  if (Math.abs(committed - _relinkPoolSum(newPaid)) > 0.005) return null;
  return { paid: newPaid, due: [] };
}

// Terminal-ad relink/settle: every editable field but funding and payment must match the stored ad.
// Callers check payment: a relink keeps it, a settle IS the not_paid -> paid flip.
function _terminalEditKeepsNonFundingFields(liveAd, adUpdates) {
  const sameStr = (a, b) => String(a == null ? '' : a) === String(b == null ? '' : b);
  const sameTime = (a, b) => {
    const ta = new Date(a || 0).getTime();
    const tb = new Date(b || 0).getTime();
    if (!isFinite(ta) && !isFinite(tb)) return true;
    return ta === tb;
  };
  if (!sameStr(adUpdates.customerId, liveAd.customerId)) return false;
  if (!sameStr(adUpdates.pageId, liveAd.pageId)) return false;
  if (!sameTime(adUpdates.startDate, liveAd.startDate)) return false;
  if (!sameTime(adUpdates.endDate, liveAd.endDate)) return false;
  const oldLinks = Array.isArray(liveAd.adLinks)
    ? liveAd.adLinks
    : (liveAd.adLink ? [liveAd.adLink] : []);
  const newLinks = Array.isArray(adUpdates.adLinks) ? adUpdates.adLinks : [];
  if (JSON.stringify(oldLinks) !== JSON.stringify(newLinks)) return false;
  return true;
}

// True only when the funding receipt is ALL a terminal-ad save changed: a relink never silently
// drops another edit (those keep "Ad Finished — use Refund").
function terminalRelinkOnlyChangesFunding(liveAd, adUpdates, photosDirty) {
  if (photosDirty) return false;
  const sameStr = (a, b) => String(a == null ? '' : a) === String(b == null ? '' : b);
  if (getAdPaymentState(adUpdates) !== getAdPaymentState(liveAd)) return false;
  if (!sameStr(adUpdates.collectionMethod, liveAd.collectionMethod)) return false;
  return _terminalEditKeepsNonFundingFields(liveAd, adUpdates);
}

// Settle counterpart: the not_paid -> paid flip is the point (and Paid clears the collection
// method), so only the other editable fields must be untouched.
function terminalSettleOnlyChangesFundingAndPayment(liveAd, adUpdates, photosDirty) {
  if (photosDirty) return false;
  return _terminalEditKeepsNonFundingFields(liveAd, adUpdates);
}

// Point stop/refund baselines naming the VACATED receipt at the one new receipt (as
// _financial_apply_relink), or the delete guard never frees it. No-op unless exactly one is new
// or, none new, exactly one is left (funding moved onto a receipt already funding the ad).
function _relinkBaselineUpdates(liveAd, pools) {
  const oldIds = new Set();
  ['receiptAllocations', 'dueAllocations', 'mergedPaidAllocations'].forEach(field => {
    (Array.isArray(liveAd[field]) ? liveAd[field] : []).forEach(row => {
      if (row && row.receiptId) oldIds.add(String(row.receiptId));
    });
  });
  const newIds = new Set([...pools.paid, ...pools.due].map(row => String(row.receiptId)));
  const vacated = new Set([...oldIds].filter(id => id && !newIds.has(id)));
  const introduced = [...newIds].filter(id => id && !oldIds.has(id));
  const targets = introduced.length ? introduced : [...newIds].filter(Boolean);
  if (!vacated.size || targets.length !== 1) return {};
  const replacement = targets[0];
  const retargetRows = rows => (Array.isArray(rows)
    ? rows.map(row => (row && vacated.has(String(row.receiptId || '')) ? { ...row, receiptId: replacement } : row))
    : rows);
  const updates = {};
  ['refundAllocationBaseline', 'refundDueBaseline'].forEach(name => {
    const baseline = liveAd[name];
    if (Array.isArray(baseline)) updates[name] = retargetRows(baseline);
    else if (baseline && typeof baseline === 'object') {
      const next = {};
      Object.keys(baseline).forEach(key => { next[key] = retargetRows(baseline[key]); });
      updates[name] = next;
    }
  });
  const stopBaseline = liveAd.stopAllocationBaseline;
  if (stopBaseline && typeof stopBaseline === 'object') {
    const next = { ...stopBaseline };
    Object.keys(stopBaseline).forEach(key => {
      if (Array.isArray(stopBaseline[key])) next[key] = retargetRows(stopBaseline[key]);
    });
    if (vacated.has(String(next.dueLegacyReceiptId || ''))) next.dueLegacyReceiptId = replacement;
    updates.stopAllocationBaseline = next;
  }
  return updates;
}

// Local mirror of the server's relink/settle history entry: these moves skip the ordinary edit path,
// so they were missing from the history viewer.
function _relinkHistoryUpdates(liveAd, pools, isSettle) {
  const oldIds = new Set();
  ['receiptAllocations', 'dueAllocations', 'mergedPaidAllocations'].forEach(field => {
    (Array.isArray(liveAd[field]) ? liveAd[field] : []).forEach(row => {
      if (row && row.receiptId) oldIds.add(String(row.receiptId));
    });
  });
  const newIds = new Set([...pools.paid, ...pools.due].map(row => String(row.receiptId)));
  const vacated = [...oldIds].filter(id => id && !newIds.has(id));
  const introduced = [...newIds].filter(id => id && !oldIds.has(id));
  const label = rid => {
    const receipt = (state.receipts || []).find(r => r && String(r.id) === String(rid));
    return String(receipt?.serialNumber || receipt?.finalReceiptNo || receipt?.tempReceiptNo || rid);
  };
  const changes = [];
  if (vacated.length || introduced.length) {
    changes.push({
      field: 'Funding Receipt',
      from: vacated.map(label).sort().join(', ') || '—',
      to: introduced.map(label).sort().join(', ') || '—'
    });
  }
  if (isSettle) changes.push({ field: 'Payment Status', from: 'Not Paid', to: 'Paid' });
  if (!changes.length) return {};
  const editHistory = Array.isArray(liveAd.editHistory) ? [...liveAd.editHistory] : [];
  editHistory.push({
    editedAt: new Date().toISOString(),
    editedBy: state.currentUser?.name || 'Unknown',
    changes
  });
  return { editHistory, editCount: editHistory.length };
}

async function applyLocalReceiptRelink(liveAd, pools) {
  if (getAdUnpricedLydDebtReceiptId(liveAd)) throw oldLydDebtError();  // u1#3: a relink zeroed it, as the server's
  const paymentState = getAdPaymentState(liveAd);
  const collectionMethod = String(liveAd.collectionMethod || '');
  const paidIds = pools.paid.map(row => row.receiptId);
  const dueIds = pools.due.map(row => row.receiptId);
  const linkedId = dueIds[0] || '';
  const dueTotal = Math.round(_relinkPoolSum(pools.due) * 100) / 100;
  const updates = {
    receiptAllocations: pools.paid,
    dueAllocations: pools.due,
    receiptIds: paidIds,
    fundingReceiptId: paidIds[0] || '',
    dueAmountToUseUSD: dueTotal,
    dueAmountToUseLYD: 0
  };
  if (paymentState === 'not_paid' && collectionMethod === 'driver') {
    updates.mergedPaidAllocations = pools.paid;
    updates.hasMergedPaidFunds = pools.paid.length > 0;
    updates.linkedDeliveryReceiptId = linkedId || String(liveAd.linkedDeliveryReceiptId || '');
    updates.receiptId = updates.linkedDeliveryReceiptId || (paidIds[0] || '');
  } else {
    updates.mergedPaidAllocations = [];
    updates.hasMergedPaidFunds = false;
    updates.linkedDeliveryReceiptId = '';
    // As the server: a paid-row link for a Paid ad only.
    updates.receiptId = linkedId || (paymentState === 'paid' ? paidIds[0] || '' : getAdShopCoverageLink(liveAd));
  }
  Object.assign(updates, _relinkBaselineUpdates(liveAd, pools));
  Object.assign(updates, _relinkHistoryUpdates(liveAd, pools, false));
  return await updateRecord(state.ads, liveAd.id, updates);
}

// The server's settled_relink_stop_baseline (strict=False) for a local settle: the stop baseline moves from the
// unpaid pool to the paid one only when that mapping is certain: no due money left, paid + company money equal
// to the spend, and one paid receipt (it takes the whole original budget) or the same total. Several receipts
// behind a partly spent ad: the original split is unknown, so the baseline stays as it is (never invented from
// today's shares). Local first stops save no paymentStatus; theirs is this settled debt, so only a baseline
// that names another state (Paid, Won't Pay) is left alone. An unreadable stored amount converts nothing.
function _settledStopBaseline(settledAd, baseline) {
  const savedStatus = String(baseline.paymentStatus ?? '').trim();
  if (savedStatus && getAdPaymentState({ paymentStatus: savedStatus }) !== 'not_paid') return baseline;
  try {
    const sum = map => [...map.values()].reduce((total, amount) => total + amount, 0);
    const paid = _localFundingMap(settledAd.receiptAllocations);
    const paidMinor = sum(paid);
    const companyMinor = sum(_localFundingMap(settledAd.companyFundingAllocations))
      + _localFundingMinor(settledAd.companyDirectCoverageUSD);
    const spentMinor = _localFundingMinor(settledAd.spentUSD !== undefined && settledAd.spentUSD !== null
      ? settledAd.spentUSD : settledAd.amountUSD);
    const baselineMinor = sum(_localFundingMap(baseline.receipt)) + sum(_localFundingMap(baseline.due))
      + _localFundingMinor(baseline.dueLegacy);
    const certain = _localFundingMap(settledAd.dueAllocations).size === 0
      && _localFundingMinor(settledAd.dueAmountToUseUSD) === 0
      && _localFundingMinor(settledAd.dueAmountToUseLYD) === 0
      && paidMinor + companyMinor === spentMinor
      && baselineMinor >= paidMinor
      && (paid.size === 1 || baselineMinor === paidMinor);
    if (!certain) return baseline;
    const receipt = paid.size === 1 ? new Map([[[...paid.keys()][0], baselineMinor]]) : paid;
    return {
      ...baseline, receipt: _localFundingRows(receipt), due: [], merged: [],
      dueLegacy: 0, dueLegacyReceiptId: '', paymentStatus: 'paid'
    };
  } catch (_) {
    return baseline;
  }
}

// Local mode's SETTLE (mirrors _financial_apply_relink): flip the terminal debt to Paid and move the
// committed pools; amountUSD/spentUSD/status are omitted, so updateRecord keeps them.
async function applyLocalReceiptSettle(liveAd, pools) {
  if (getAdUnpricedLydDebtReceiptId(liveAd)) throw oldLydDebtError();  // u1#3: a settle forgave it, as the server's
  const paidIds = pools.paid.map(row => row.receiptId);
  const updates = {
    paymentStatus: 'paid',
    isPaid: true,
    collectionMethod: '',
    collectionPayments: [],
    paymentMethod: '',
    receiptAllocations: pools.paid,
    dueAllocations: [],
    receiptIds: paidIds,
    fundingReceiptId: paidIds[0] || '',
    receiptId: paidIds[0] || '',
    dueAmountToUseUSD: 0,
    dueAmountToUseLYD: 0,
    mergedPaidAllocations: [],
    hasMergedPaidFunds: false,
    linkedDeliveryReceiptId: ''
  };
  // The ordinary Not Paid -> Paid save stamps the collection date too.
  if (!liveAd.collectionDate) updates.collectionDate = new Date().toISOString();
  Object.assign(updates, _relinkBaselineUpdates(liveAd, { paid: pools.paid, due: [] }));
  // A settled ad is an ordinary paid ad, so its stop baseline moves to the paid pool as well: left in the due
  // pool, a later spend correction re-planned the paid receipt from an empty paid baseline and zeroed it.
  const stopBaseline = updates.stopAllocationBaseline || liveAd.stopAllocationBaseline;
  if (stopBaseline && typeof stopBaseline === 'object' && !Array.isArray(stopBaseline)) {
    const settledBaseline = _settledStopBaseline({ ...liveAd, ...updates }, stopBaseline);
    if (settledBaseline !== stopBaseline) updates.stopAllocationBaseline = settledBaseline;
  }
  Object.assign(updates, _relinkHistoryUpdates(liveAd, { paid: pools.paid, due: [] }, true));
  return await updateRecord(state.ads, liveAd.id, updates);
}

// "YYYY-MM-DD" of the stored value's LOCAL day: Meta ads store UTC (a 00:00 Tripoli start is 22:00Z
// the day before), and split('T')[0] showed and kept that earlier day.
function _localDateInputValue(value) {
  if (!value) return '';
  const raw = String(value);
  if (!raw.includes('T') || /T00:00:00(\.000)?Z$/.test(raw)) return raw.slice(0, 10);  // the app's own encoding: a plain day
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) return raw.slice(0, 10);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

async function handleModalSubmit() {
  const isEdit = state.modalData !== null;
  // A save can finish after Cancel and another form opened: only its own form may close (else the
  // new form's typing and photos are lost); a stale save only re-renders.
  const submitModal = state.activeModal;
  let submitData = state.modalData;
  const submitForm = document.getElementById('modal-form');
  // Clothes saves also stop on a role/permission change; other forms only on a
  // new sign-in (a self-edit replaces currentUser and must still close its form).
  const submitIdentityNow = () => (String(submitModal || '').startsWith('clothes-') ? getAuthMeIdentity() : getServerSessionIdentity());
  const submitIdentity = submitIdentityNow();
  const submitIsCurrent = () => submitForm
    && document.getElementById('modal-form') === submitForm
    && state.activeModal === submitModal && state.modalData === submitData
    && submitIdentityNow() === submitIdentity;
  
  switch (state.activeModal) {
    case 'clothes-product': {
      if (typeof saveClothesProductFromModal !== 'function') return; // bundle still loading
      const saved = await saveClothesProductFromModal();
      if (!saved || !submitIsCurrent()) return; // keep validation/replacement forms open
      break;
    }
    case 'clothes-shipment': {
      if (typeof saveClothesShipmentFromModal !== 'function') return;
      const saved = await saveClothesShipmentFromModal();
      if (!saved || !submitIsCurrent()) return;
      break;
    }
    case 'clothes-order': {
      if (typeof saveClothesOrderFromModal !== 'function') return;
      const saved = await saveClothesOrderFromModal();
      if (!saved || !submitIsCurrent()) return;
      break;
    }
    case 'wallet-topup': {
      const isArW = state.language === 'ar';
      const targetUserId = String(state.modalData?.userId || '');
      const amountRaw = document.getElementById('topup-amount')?.value;
      const amount = parseFloat(String(amountRaw || '').trim());
      if (!Number.isFinite(amount) || amount <= 0) {
        showNotification(isArW ? 'تنبيه' : 'Validation', isArW ? 'أدخل مبلغاً أكبر من صفر.' : 'Enter an amount greater than zero.', 'error');
        return;
      }
      const memo = Security.sanitizeInput(String(document.getElementById('topup-memo')?.value || ''), { maxLength: 180 }).trim();
      try {
        const tx = await WALLET.credit(targetUserId, amount, {
          memo: memo || (isArW ? 'شحن محفظة' : 'Wallet top-up'),
          idempotencyKey: String(state.modalData?.idempotencyKey || '') || Security.generateSecureId('topup')
        });
        showNotification(
          isArW ? 'تم الشحن' : 'Credited',
          isArW ? `تمت إضافة ${walletShow(tx.amountMinor, tx.currency)} إلى المحفظة.` : `${walletShow(tx.amountMinor, tx.currency)} added to the wallet.`,
          'success'
        );
      } catch (e) {
        showNotification(isArW ? 'خطأ' : 'Error', e?.message || 'Top-up failed', 'error');
        return;
      }
      break;
    }
    case 'change-password': {
      const isArCP = state.language === 'ar';
      if (!state.currentUser?.id) {
        showNotification(isArCP ? 'خطأ' : 'Error', isArCP ? 'لم يتم تسجيل الدخول' : 'Not logged in', 'error');
        return;
      }

      const currentPw = String(document.getElementById('cp-current')?.value || '');
      const newPw = String(document.getElementById('cp-new')?.value || '');
      const confirmPw = String(document.getElementById('cp-confirm')?.value || '');

      if (!currentPw) {
        showNotification(isArCP ? 'تنبيه' : 'Validation', isArCP ? 'كلمة المرور الحالية مطلوبة' : 'Current password is required', 'error');
        return;
      }
      if (!newPw || newPw.length < 8) {
        showNotification(isArCP ? 'تنبيه' : 'Validation', isArCP ? 'كلمة المرور يجب أن تكون على الأقل 8 أحرف' : 'Password must be at least 8 characters', 'error');
        return;
      }
      if (newPw !== confirmPw) {
        showNotification(isArCP ? 'تنبيه' : 'Validation', isArCP ? 'كلمتا المرور غير متطابقتين' : 'Passwords do not match', 'error');
        return;
      }

      if (isServerModeEnabled()) {
        try {
          await apiChangePassword(currentPw, newPw);
        } catch (e) {
          // The server's three known answers in Arabic; anything else keeps its text.
          const cpAr = !isArCP ? '' : e?.status === 429 ? `محاولات كثيرة لتغيير كلمة المرور. الرجاء الانتظار ${Math.ceil((e.retryAfter || 60) / 60)} دقيقة.`
            : e?.status === 409 ? 'تغيّر الحساب. سجّل الدخول مرة أخرى قبل تغيير كلمة المرور.'
            : /^Invalid current password/i.test(String(e?.message || '')) ? 'كلمة المرور الحالية غير صحيحة.' : '';
          showNotification(isArCP ? 'خطأ' : 'Error', cpAr || e.message || (isArCP ? 'فشل تغيير كلمة المرور' : 'Failed to change password'), 'error');
          return;
        }
        closeModal();  // the server signed every device out, this one too
        return handleServerAuthExpired(getServerSessionIdentity(), isArCP ? ['تم تغيير كلمة المرور بنجاح', 'سجّل الدخول بكلمة المرور الجديدة.'] : ['Password changed successfully', 'Sign in with your new password.']);
      }

      // Local mode
      const user = state.users.find(u => u && !u._deleted && u.id === state.currentUser.id) || state.currentUser;
      if (!user) {
        showNotification(isArCP ? 'خطأ' : 'Error', isArCP ? 'المستخدم غير موجود' : 'User not found', 'error');
        return;
      }

      let ok = false;
      if (user.passwordHash && user.salt) {
        const algo = user.passwordAlgo || 'sha256';
        const iterations = user.passwordIterations || null;
        ok = await Security.verifyPassword(currentPw, user.passwordHash, user.salt, algo, iterations);
      } else if (user.password) {
        ok = user.password === currentPw;
      }

      if (!ok) {
        showNotification(isArCP ? 'خطأ' : 'Error', isArCP ? 'كلمة المرور الحالية غير صحيحة' : 'Current password is incorrect', 'error');
        addSecurityLog('password_change_bad_current', user.email || user.id);
        return;
      }

      const hashed = await Security.hashPassword(newPw, null, { algo: 'pbkdf2-sha256' });
      const passwordSaved = await updateRecord(state.users, user.id, {
        passwordHash: hashed.hash,
        salt: hashed.salt,
        passwordAlgo: hashed.algo,
        passwordIterations: hashed.iterations
      });
      if (!passwordSaved) return;
      addSecurityLog('password_changed', user.email || user.id);
      showNotification(isArCP ? 'نجاح' : 'Success', isArCP ? 'تم تغيير كلمة المرور بنجاح' : 'Password changed successfully', 'success');
      break;
    }
    case 'customer-merge': {
      const isArMerge = state.language === 'ar';
      if (!isCurrentUserAdmin()) {
        showNotification(isArMerge ? 'تم رفض الوصول' : 'Access Denied', isArMerge ? 'دمج العملاء متاح للمدير فقط.' : 'Only an administrator can merge customers.', 'error');
        return;
      }
      if (!isServerModeEnabled()) {
        showNotification(isArMerge ? 'يتطلب اتصال الخادم' : 'Server connection required', isArMerge ? 'أعد الاتصال بالخادم ثم حاول مرة أخرى.' : 'Reconnect to the server and try again.', 'warning');
        return;
      }
      if (!document.getElementById('customer-merge-confirm')?.checked) {
        showNotification(isArMerge ? 'التأكيد مطلوب' : 'Confirmation required', isArMerge ? 'أكد أولاً أن السجلين لنفس العميل.' : 'Confirm that both records belong to the same customer.', 'warning');
        return;
      }
      const keepCustomerId = String(state.modalData?.keepCustomerId || '');
      const duplicateCustomerId = String(state.modalData?.duplicateCustomerId || '');
      // Merge sends state.modalData's pair. If the selects show another pair, the admin reviewed
      // records that would not be merged: re-draw (which also clears the confirmation) instead.
      const shownKeepId = String(document.getElementById('customer-merge-keep')?.value || '');
      const shownDuplicateId = String(document.getElementById('customer-merge-duplicate')?.value || '');
      if ((shownKeepId && shownKeepId !== keepCustomerId) || (shownDuplicateId && shownDuplicateId !== duplicateCustomerId)) {
        renderModal();
        showNotification(isArMerge ? 'راجع الاختيار' : 'Check the choice', isArMerge ? 'تغيّر السجلان المعروضان. راجع السجلين مرة أخرى ثم ادمج.' : 'The records on screen changed. Check both records again, then merge.', 'warning');
        return;
      }
      const keepCustomer = state.customers.find(customer => customer && !customer._deleted && String(customer.id) === keepCustomerId);
      const duplicateCustomer = state.customers.find(customer => customer && !customer._deleted && String(customer.id) === duplicateCustomerId);
      if (!keepCustomer || !duplicateCustomer || keepCustomerId === duplicateCustomerId) {
        showNotification(isArMerge ? 'اختيار غير صالح' : 'Invalid selection', isArMerge ? 'اختر سجلين مختلفين ثم حاول مرة أخرى.' : 'Choose two different active records and try again.', 'error');
        return;
      }
      if (!customerMergeSharedKeys(keepCustomer, duplicateCustomer).length) {
        renderModal();
        showNotification(isArMerge ? 'اختر سجلاً آخر' : 'Choose another record', isArMerge ? 'هذان السجلان لا يشتركان في رقم هاتف. راجع الاختيار الجديد ثم ادمج.' : 'These two records share no phone number. Check the updated choice, then merge.', 'warning');
        return;
      }
      const expectedKeepLastModified = Number(keepCustomer._lastModified);
      const expectedDuplicateLastModified = Number(duplicateCustomer._lastModified);
      if (!Number.isSafeInteger(expectedKeepLastModified) || !Number.isSafeInteger(expectedDuplicateLastModified)) {
        showNotification(isArMerge ? 'يلزم التحديث' : 'Refresh required', isArMerge ? 'السجلان لا يحتويان على نسخة خادم صالحة. حدّث الصفحة ثم حاول.' : 'These records do not have a valid server version. Refresh and try again.', 'warning');
        return;
      }
      const response = await apiMergeCustomers({
        keepCustomerId,
        duplicateCustomerId,
        expectedKeepLastModified,
        expectedDuplicateLastModified,
        idempotencyKey: String(state.modalData?.idempotencyKey || '') || Security.generateSecureId('customer-merge')
      });
      if (!response.duplicate?.data?._deleted) throw new Error('The server did not archive the duplicate customer. Nothing was applied locally.');
      applyValidatedServerEntityBatch([
        { collection: 'customers', entity: response.customer },
        ...response.updatedPages.map(entity => ({ collection: 'pages', entity })),
        ...response.updatedReceipts.map(entity => ({ collection: 'receipts', entity })),
        ...response.updatedAds.map(entity => ({ collection: 'ads', entity })),
        { collection: 'customers', entity: response.duplicate }
      ], 'customerMerge');
      addAuditLog(
        'Merge',
        keepCustomerId,
        `Merged duplicate customer ${duplicateCustomerId} into ${keepCustomerId}`,
        { duplicateCustomerId, replayed: response.replayed === true }
      );
      showNotification(
        isArMerge ? 'تم الدمج بأمان' : 'Customers merged',
        isArMerge ? `تم نقل جميع الروابط إلى «${keepCustomer.name || ''}» وأرشفة السجل المكرر.` : `All links now belong to “${keepCustomer.name || 'the kept customer'}”; the duplicate was archived.`,
        'success'
      );
      break;
    }
    case 'customer': {
      const isAr = state.language === 'ar';
      // Whitespace-only input satisfies the HTML `required` attribute, so
      // trim + check here — otherwise a blank-named customer gets saved.
      const custName = document.getElementById('customer-name').value.trim();
      if (!custName) {
        showNotification(isAr ? 'خطأ في الإدخال' : 'Validation Error', isAr ? 'اسم العميل مطلوب' : 'Customer name is required', 'error');
        return;
      }

      const phoneInputs = document.querySelectorAll('.customer-phone');
      const phones = dedupeCustomerPhoneValues(Array.from(phoneInputs).map(input => input.value.trim()).filter(p => p));
      // A blank phone passes `required` but is filtered out above: without this the customer had no
      // phone. Hidden contacts (no viewContacts) are not edited here; the server keeps them.
      const hideContacts = isEdit && !can('customers', 'viewContacts');
      // The server's rule: at least one phone of 7 to 15 digits (a typed "0" went out and came back in English).
      if (!hideContacts && !phones.some(p => { const n = normalizeCustomerPhoneKey(p).length; return n >= 7 && n <= 15; })) {
        showNotification(isAr ? 'خطأ في الإدخال' : 'Validation Error', _serverRefusalText('At least one valid phone number is required'), 'error');
        return;
      }

      const currentCustomerId = isEdit ? state.modalData.id : null;
      const duplicatePhone = !hideContacts && checkDuplicatePhone(phones, currentCustomerId);
      if (duplicatePhone) {
        showNotification(
          isAr ? 'رقم هاتف مكرر' : 'Duplicate Phone Number',
          isAr
            ? `رقم الهاتف "${duplicatePhone.phone}" مسجّل بالفعل للعميل "${duplicatePhone.customerName}". الرجاء استخدام رقم آخر.`
            : `The phone number "${duplicatePhone.phone}" is already linked to customer "${duplicatePhone.customerName}". Use that existing customer instead of creating another.${isCurrentUserAdmin() ? ' To combine old duplicates, close this form and choose Find duplicates on the Customers page.' : ''}`,
          'error'
        );
        return; // Stop here, don't close modal
      }

      const linkInputs = document.querySelectorAll('.customer-link');
      const profileLinks = Array.from(linkInputs).map(input => input.value.trim()).filter(l => l);

      const joinDateValue = document.getElementById('customer-joindate').value;
      const joinDate = joinDateValue ? new Date(joinDateValue).toISOString() : new Date().toISOString();

      if (isEdit) {
        const customerSaved = await updateRecord(state.customers, state.modalData.id, {
          name: custName,
          ...(hideContacts ? {} : { phones, profileLinks }),
          platform: document.getElementById('customer-platform').value,
          joinDate: joinDate
        }, state.modalData._lastModified || undefined);
        if (!customerSaved) return;
        showNotification(isAr ? 'تم التحديث' : 'Updated', isAr ? 'تم تحديث العميل بنجاح' : 'Customer updated successfully', 'success');
      } else {
        const customer = {
          id: ((submitForm?.dataset || {}).draftId ||= generateId('cust')),
          name: custName,
          phones: phones,
          platform: document.getElementById('customer-platform').value,
          joinDate: joinDate,
          profileLinks: profileLinks
        };
        const customerSaved = await addRecord(state.customers, customer);
        if (!customerSaved) return;
        showNotification(isAr ? 'تمت الإضافة' : 'Success', isAr ? 'تمت إضافة العميل بنجاح' : 'Customer added successfully', 'success');
      }
      break;
    }
    case 'ad':
      try {
      const isArSubAd = state.language === 'ar';
      // Live sync replaces objects in state.ads, so modalData is still the copy the form opened on: re-point
      // it at the CURRENT record (lock baseline) after a Meta or spend sync; any other change is a conflict.
      if (isEdit && state.modalData?.id) {
        const liveAd = state.ads.find(a => a && !a._deleted && String(a.id) === String(state.modalData.id));
        if (adChangedUnderOpenForm(state.modalData, liveAd)) throw Object.assign(new Error('Conflict: ad has changed'), { status: 409 });
        if (liveAd) state.modalData = submitData = liveAd;
      }
      // A terminal/refunded ad still takes a relink or a settle: "cannot edit" waits for the terminal-ad branch below.
      if (_adPhotoUploadsInFlight > 0) {
        showNotification(
          isArSubAd ? 'جاري تجهيز الصور' : 'Preparing photos',
          isArSubAd ? 'انتظر لحظة حتى ينتهي تجهيز الصور، ثم احفظ الإعلان.' : 'Please wait for the photos to finish preparing, then save the ad.',
          'info'
        );
        return;
      }
      if (state.tempAdPhotosDirty && !canModifyAdPhotosInCurrentModal()) {
        showNotification(
          isArSubAd ? 'تم رفض الوصول' : 'Access Denied',
          isArSubAd ? 'لا يمكن تغيير صور إعلان محفوظ دون صلاحية عرض الصور ورفعها.' : 'Saved ad photos cannot be changed without both View Photos and Upload Photos permissions.',
          'error'
        );
        return;
      }
      const paymentStatus = document.getElementById('ad-payment-status')?.value || 'paid';
      const collectionMethod = document.getElementById('ad-collection-method')?.value || '';
      const isUnpaidDriver = paymentStatus === 'not_paid' && collectionMethod === 'driver';
      const isUnpaidShop = paymentStatus === 'not_paid' && collectionMethod === 'in_shop';
      const selectedUnpaidReceiptId = String(document.getElementById('ad-linked-receipt-id')?.value || '').trim();
      const adLinkInputs = Array.from(document.querySelectorAll('.ad-link-input')).map(i => (i.value || '').trim()).filter(Boolean);
      
      let amountUSD = 0;
      let collectionPayments = [];
      if (paymentStatus === 'paid') {
        // For paid ads, calculate amount from receipt allocations planned spend
        const allocations = (state.tempAdFunding?.allocations || []).filter(a => a.receiptId && parseFloat(a.amountUSD) > 0);
        amountUSD = allocations.reduce((sum, a) => sum + parseFloat(a.amountUSD), 0);
      } else if (isUnpaidDriver) {
        // A driver-collected ad can be pure debt before any receipt money is
        // available. Its budget is independent from optional receipt funding.
        amountUSD = normalizeAdDriverBudgetUSD(document.getElementById('ad-driver-budget-usd')?.value);
      } else if (isUnpaidShop && selectedUnpaidReceiptId) {
        // The linked unpaid receipt is the source of this ad's promised budget.
        // It is reserved below as due credit and counts as customer debt now.
        amountUSD = normalizeAdDriverBudgetUSD(document.getElementById('ad-due-amount-to-use')?.value);
      } else {
        // Use financial details (R2 totals) for Not Paid / Won't Pay
        collectionPayments = getReceiptPaymentData();
        const totals = getPaymentTotalsFromDom();
        amountUSD = totals.totalR2;
        // Rows worth a kept In Shop debt to the cent (its round-trip row) keep it, as the server's kept-debt branch and rows_echo_budget.
        const kept = state.modalData, rid = String(kept?.receiptId || ''), on = rows => _relinkNormalizePool(rows).some(r => r.receiptId === rid);
        const keptUSD = isEdit && isUnpaidShop && getAdPaymentState(kept) === 'not_paid' && kept.collectionMethod === 'in_shop' && !_relinkNormalizePool(kept.dueAllocations).length
          && (!rid || on(kept.companyFundingAllocations) || on(kept.receiptAllocations) && !getAdLegacyDueMirrorUSD(kept, rid)) && +kept.amountUSD;
        if (keptUSD > 0 && keptUSD <= amountUSD && Math.floor(collectionPayments.reduce((s, p) => s + (p.rate2 > 0 && p.amount * (_DELIVERY_USD_METHODS.includes(p.method) ? p.rate : 1) / p.rate2), 0) * 100 + 1e-6) / 100 <= keptUSD) amountUSD = keptUSD;
      }
      
      // A Driver debt uses the linked receipt's rate. Other flows preserve the
      // saved ad rate on edit and use the current default only for a new ad.
      const linkedDriverReceipt = isUnpaidDriver && selectedUnpaidReceiptId
        ? state.receipts.find(receipt => (
            receipt
            && !receipt._deleted
            && String(receipt.id || '') === selectedUnpaidReceiptId
          ))
        : null;
      let exchangeRate = resolveAdExchangeRateForSave({
        isEdit,
        ad: state.modalData,
        isUnpaidDriver,
        linkedReceipt: linkedDriverReceipt,
        driverBudgetRate: document.getElementById('ad-driver-budget-rate')?.value
      });
      const isPaid = paymentStatus === 'paid';
      // The form has no inputs for these: keep the stored values (reading absent inputs erased spentUSD,
      // extraTimeMinutes and the office flag on edit). A new ad has no modalData, so it gets the defaults.
      const isReceived = state.modalData?.isReceivedInOffice || false;
      const spentUSD = state.modalData?.spentUSD;
      const extraTime = state.modalData?.extraTimeMinutes;
      const startDate = document.getElementById('ad-start-date')?.value;
      const endDate = document.getElementById('ad-end-date')?.value;
      // Days 0 is real and an empty box is null: an omitted days kept the old one on the server.
      const daysRaw = parseInt(document.getElementById('ad-days')?.value, 10);
      const days = Number.isFinite(daysRaw) ? Math.max(0, daysRaw) : null;
      
      const pageId = document.getElementById('ad-page')?.value || '';
      if (!pageId) {
        const modalAd = state.modalData || {};
        const awaitingMetaPageLink = String(modalAd.metaPageId || '').trim() !== ''
          && (String(modalAd.metaAdId || '').trim() !== '' || String(modalAd.metaImportSource || '').trim() !== '');
        if (awaitingMetaPageLink) {
          // An imported draft must wait for its own Facebook page — offering
          // a manual pick here is how an ad landed on another business's page.
          showNotification(
            isArSubAd ? 'الصفحة قيد الربط' : 'Page still linking',
            isArSubAd
              ? 'يتم ربط صفحة فيسبوك لهذا الإعلان تلقائياً. انتظر دقيقة ثم أعد المحاولة.'
              : "This ad's Facebook page is being linked automatically. Wait a minute and try again.",
            'warning'
          );
        } else {
          showNotification(isArSubAd ? 'خطأ' : 'Error', isArSubAd ? 'الرجاء اختيار صفحة' : 'Please select a page', 'error');
        }
        return;
      }
      
      const customerId = document.getElementById('ad-customer-id')?.value;
      if (!customerId) {
        showNotification(isArSubAd ? 'خطأ' : 'Error', isArSubAd ? 'الرجاء اختيار عميل' : 'Please select a customer', 'error');
        return;
      }

      // Normalize amount for unpaid flows; paid flows rely on receipt allocations
      if (paymentStatus !== 'paid' && !Number.isFinite(amountUSD)) {
        amountUSD = 0;
      }

      if (isUnpaidDriver && amountUSD <= 0) {
        showNotification(
          isArSubAd ? 'تنبيه' : 'Validation',
          isArSubAd ? 'أدخل ميزانية إعلان أكبر من صفر.' : 'Enter an ad budget greater than zero.',
          'error'
        );
        return;
      }
      // A company-covered link stays, as on the server, once the paid rows are loaded (else dropped).
      const keptCoverLink = isUnpaidShop && amountUSD <= 0 && state.tempMergeFunding && selectedUnpaidReceiptId === getAdShopCoverageLink(state.modalData) ? selectedUnpaidReceiptId : '';
      if (isUnpaidShop && selectedUnpaidReceiptId && amountUSD <= 0 && !keptCoverLink) {
        showNotification(
          isArSubAd ? 'تنبيه' : 'Validation',
          isArSubAd ? 'أدخل ميزانية الإعلان من الوصل غير المدفوع.' : 'Enter the ad budget from the unpaid receipt.',
          'error'
        );
        return;
      }

      // Validate funding allocations (only required when paid)
      let allocations = (state.tempAdFunding?.allocations || []).filter(a => a.receiptId && parseFloat(a.amountUSD) > 0)
        .map(a => ({ receiptId: a.receiptId, amountUSD: parseFloat(a.amountUSD) }));

      // A live debt the company covered in full settles with no receipt (the server allows it).
      const coveredSettle = isPaid && getAdCompanyCoveredUSD(state.modalData) > 0 && getAdPaymentState(state.modalData) === 'not_paid'
        && !adIsTerminalForEdit(state.modalData) && getOriginalUnpaidAdBudgetUSD() <= 0;
      // ...and stays a Paid ad with company rows and no receipt row, so its later edits (a link, a date)
      // need none either: the server takes an empty list while company money is on the ad. A Paid ad
      // that still holds customer receipt rows must keep one (emptying them would shrink its budget).
      const companyOnlyPaidEdit = isPaid && isEdit && getAdPaymentState(state.modalData) === 'paid'
        && getAdCompanyCoveredUSD(state.modalData) > 0
        && _relinkNormalizePool(state.modalData?.receiptAllocations).length === 0;
      const noReceiptNeeded = coveredSettle || companyOnlyPaidEdit;
      if (isPaid && allocations.length === 0 && !noReceiptNeeded) {
        showNotification(isArSubAd ? 'تنبيه' : 'Validation', isArSubAd ? 'الرجاء ربط وصل واحد على الأقل لتمويل هذا الإعلان.' : 'Please link at least one receipt to fund this ad.', 'error');
        return;
      }

      // Planned spend vs receipt remaining check (only when paid)
      if (isPaid) {
        // Sum allocations per receipt (prevents over-allocation if the same receipt is selected twice).
        const totalsByReceipt = new Map();
        let totalAllocated = 0;
        for (const alloc of allocations) {
          const rid = String(alloc.receiptId || '');
          if (!rid) continue;
          const allocAmount = parseFloat(alloc.amountUSD) || 0;
          totalsByReceipt.set(rid, (totalsByReceipt.get(rid) || 0) + allocAmount);
          totalAllocated += allocAmount;
        }

        if (totalAllocated <= 0 && !noReceiptNeeded) {
          showNotification(isArSubAd ? 'تنبيه' : 'Validation', isArSubAd ? 'إجمالي مبلغ التخصيص يجب أن يكون أكبر من صفر.' : 'Total allocation amount must be greater than zero.', 'error');
          return;
        }

        // Set amountUSD from allocations total for paid ads (ensures consistency)
        const settlingUnpaidDebt = isEdit
          && getAdPaymentState(state.modalData) === 'not_paid';
        const isTerminalSettle = settlingUnpaidDebt && adIsTerminalForEdit(state.modalData);
        // A LIVE debt settles its budget minus company coverage; a TERMINAL ad (dead budget) settles its
        // COMMITTED total ($1.24 of a stopped $9.00 ad), as getOriginalUnpaidAdBudgetUSD.
        const requiredSettleUSD = isTerminalSettle
          ? getAdCommittedFundingTotalUSD(state.modalData)
          : getOriginalUnpaidAdBudgetUSD();
        if (settlingUnpaidDebt && (requiredSettleUSD > 0 || coveredSettle) && Math.abs(totalAllocated - requiredSettleUSD) > 0.005) {
          showNotification(
            isArSubAd ? 'تنبيه' : 'Validation',
            isTerminalSettle
              ? (isArSubAd
                ? `يجب أن يساوي مجموع تمويل الوصولات (${fmtUsd(totalAllocated)}) المبلغ المُنفَق المستحق على هذا الإعلان المنتهي (${fmtUsd(requiredSettleUSD)}).`
                : `Receipt funding (${fmtUsd(totalAllocated)}) must equal this finished ad's committed spend (${fmtUsd(requiredSettleUSD)}).`)
              : (isArSubAd
                ? `يجب أن يساوي مجموع تمويل الوصولات (${fmtUsd(totalAllocated)}) مبلغ الإعلان غير المدفوع (${fmtUsd(requiredSettleUSD)}).`
                : `Receipt funding (${fmtUsd(totalAllocated)}) must equal the unpaid ad amount (${fmtUsd(requiredSettleUSD)}).`),
            'error'
          );
          return;
        }
        // + company funding, which stays in the budget (as the server computes it)
        amountUSD = Math.round((totalAllocated + getAdCompanyCoveredUSD(state.modalData)) * 100) / 100;

        for (const [receiptId, plannedTotal] of totalsByReceipt.entries()) {
          const receipt = state.receipts.find(r => String(r.id) === String(receiptId));
          // A soft-deleted receipt (kept with _deleted; maybe deleted on another device) gives no money.
          if (!receipt || receipt._deleted) {
            showNotification(isArSubAd ? 'تنبيه' : 'Validation', isArSubAd ? 'أحد الوصولات المختارة مفقود أو تم حذفه.' : 'One of the selected receipts is missing or was deleted.', 'error');
            return;
          }
          if (String(receipt.customerId || '') !== String(customerId || '')) {
            showNotification(
              isArSubAd ? 'تنبيه' : 'Validation',
              isArSubAd
                ? 'لا يمكن تمويل الإعلان من وصل يخص عميلاً آخر. اختر وصلاً مدفوعاً لهذا العميل.'
                : "An ad cannot be funded from another customer's receipt. Choose a Paid receipt for this customer.",
              'error'
            );
            return;
          }
          const receiptPaymentState = typeof getReceiptPaymentState === 'function'
            ? getReceiptPaymentState(receipt)
            : ((receipt.isPaid === true || String(receipt.status || '').trim().toLowerCase() === 'paid') ? 'paid' : 'not_paid');
          if (receiptPaymentState !== 'paid') {
            showNotification(
              isArSubAd ? 'تنبيه' : 'Validation',
              isArSubAd
                ? 'الوصل الحالي لم يعد صالحاً للتمويل. اختر وصلاً مدفوعاً بديلاً.'
                : 'The current receipt is no longer eligible. Choose a Paid replacement receipt.',
              'error'
            );
            return;
          }
          // Calculate remaining balance (total - used - transferred)
          const usageStats = getReceiptUsageStats(receipt);
          let remaining = usageStats.remainingUSD || 0;

          // If editing, add back what this ad already allocated from this receipt
          if (isEdit && state.modalData?.id) {
            // Includes the ad's own due row when a Driver debt turns Paid: the server swaps those rows
            // atomically, so the ad never blocks its own settlement receipt.
            remaining += getEditingAdExistingAllocationUSD(receiptId);
          }

          if (plannedTotal > remaining + 0.0001) {
            const shortfall = Math.max(plannedTotal - remaining, 0);
            showNotification(
              isArSubAd ? 'تنبيه' : 'Validation',
              isArSubAd
                ? `مبلغ الإعلان لم يتغير. ينقص الوصل ${receipt.serialNumber || receipt.id} مبلغ ${fmtUsd(shortfall)}. أضف وصلاً ثانياً أو اختر وصلاً برصيد كافٍ.`
                : `The ad amount was not changed. Receipt ${receipt.serialNumber || receipt.id} is short by ${fmtUsd(shortfall)}. Add a second receipt or choose one with enough balance.`,
              'error'
            );
            return;
          }
        }
      } else {
        // Not paid / won't pay → no allocations are applied
        allocations = [];
      }

      if (paymentStatus === 'not_paid') {
        if (!collectionMethod) {
          showNotification(isArSubAd ? 'تنبيه' : 'Validation', isArSubAd ? 'الرجاء اختيار طريقة تحصيل الدفع.' : 'Please choose how payment will be collected.', 'error');
          return;
        }
        if (collectionMethod === 'driver') {
          const linkedReceiptId = document.getElementById('ad-linked-receipt-id')?.value || '';
          if (!linkedReceiptId) {
            showNotification(isArSubAd ? 'تنبيه' : 'Validation', isArSubAd ? 'اختر وصل توصيل مؤقت معلق (D#) أو أنشئ واحداً أولاً.' : 'Select a pending Temporary Delivery Receipt (D#) or create one first.', 'error');
            return;
          }
          const linkedReceipt = state.receipts.find(r => r && !r._deleted && String(r.id) === String(linkedReceiptId));
          if (!linkedReceipt || !isTempDeliveryReceiptNo(linkedReceipt.tempReceiptNo)) {
            showNotification(isArSubAd ? 'تنبيه' : 'Validation', isArSubAd ? 'الوصل المختار ليس وصل توصيل مؤقتاً معلقاً صالحاً.' : 'Selected receipt is not a valid pending Temporary Delivery Receipt.', 'error');
            return;
          }
          if (String(linkedReceipt.customerId || '') !== String(customerId || '')) {
            showNotification(isArSubAd ? 'تنبيه' : 'Validation', isArSubAd ? 'الوصل المختار يخص عميلاً آخر.' : 'Selected receipt belongs to a different customer.', 'error');
            return;
          }
          const ds = String(linkedReceipt.deliveryStatus || '');
          if (ds === 'Delivered' || ds === 'Office' || ds === 'Canceled' || isClosedReceipt(linkedReceipt)) {
            showNotification(isArSubAd ? 'تنبيه' : 'Validation', isArSubAd ? 'الوصل المختار لم يعد معلقاً للتوصيل. الرجاء اختيار وصل آخر.' : 'Selected receipt is not pending delivery anymore. Please choose another one.', 'error');
            return;
          }
          const assignedDriver = String(linkedReceipt.deliveryPersonId || '').trim();
          // Delivery assignment must come from the receipt (single source of truth).
          if (!assignedDriver) {
            showNotification(isArSubAd ? 'تنبيه' : 'Validation', isArSubAd ? 'هذا الوصل بلا سائق معيّن. الرجاء تعيين سائق في الوصل أولاً.' : 'This receipt has no assigned driver. Please assign a driver in the Receipt first.', 'error');
            return;
          }

          // The receipt is the source of truth for driver assignment and rate.
          // The ad budget remains independent so an unfunded ad can be debt.
          const rRate = Number(linkedReceipt.exchangeRate || 0) || 0;
          if (rRate > 0) exchangeRate = rRate;
          collectionPayments = [];
        } else if (collectionMethod === 'in_shop' && selectedUnpaidReceiptId) {
          const linkedReceipt = state.receipts.find(r => r && !r._deleted && String(r.id) === selectedUnpaidReceiptId);
          if (!linkedReceipt) {
            showNotification(isArSubAd ? 'تنبيه' : 'Validation', isArSubAd ? 'الوصل غير المدفوع المحدد غير موجود.' : 'The selected unpaid receipt was not found.', 'error');
            return;
          }
          if (String(linkedReceipt.customerId || '') !== String(customerId || '')) {
            showNotification(isArSubAd ? 'تنبيه' : 'Validation', isArSubAd ? 'الوصل المحدد يخص عميلاً آخر.' : 'Selected receipt belongs to a different customer.', 'error');
            return;
          }
          if (!isUnpaidShopReceipt(linkedReceipt, customerId)) {
            const becamePaid = linkedReceipt.isPaid === true || String(linkedReceipt.status || '') === 'Paid';
            showNotification(
              isArSubAd ? 'تنبيه' : 'Validation',
              becamePaid
                ? (isArSubAd ? 'تم دفع هذا الوصل الآن. غيّر حالة الإعلان إلى «مدفوع» لإكمال التسوية.' : 'This receipt is now Paid. Change the ad to Paid to complete settlement.')
                : (isArSubAd ? 'الوصل المحدد ليس وصلاً صالحاً غير مدفوع في المحل.' : 'Selected receipt is not a valid unpaid In-Shop receipt.'),
              'error'
            );
            return;
          }
          const rRate = Number(linkedReceipt.exchangeRate || 0) || 0;
          if (rRate > 0) exchangeRate = rRate;
          collectionPayments = [];
        }
      }
      
      // The promise of a linked unpaid receipt (Delivery: linkedDeliveryReceiptId; In Shop: receiptId)
      // shares one due ledger, so neither spends receipt money twice.
      let dueAmountToUseUSD = 0;
      let linkedDeliveryReceiptId = '';
      let dueAllocations = [];
      let unpaidReceiptDebtIncrease = null;
      let unpaidReceiptEffectiveAvailableUSD = 0;
      if (paymentStatus === 'not_paid' && (collectionMethod === 'driver' || (collectionMethod === 'in_shop' && selectedUnpaidReceiptId))) {
        const linkedReceiptId = selectedUnpaidReceiptId;
        linkedDeliveryReceiptId = collectionMethod === 'driver' ? linkedReceiptId : '';
        const dueInput = document.getElementById('ad-due-amount-to-use');
        if (dueInput && linkedReceiptId) {
          dueAmountToUseUSD = parseFloat(dueInput.value) || 0;
          // The validation branches keep their receipt block-scoped: resolve it again, so the edit
          // add-back never reads an out-of-scope `linkedReceipt`.
          const selectedDueReceipt = state.receipts.find(
            receipt => receipt && !receipt._deleted && String(receipt.id || '') === String(linkedReceiptId)
          );
          
          // Validate: check if the amount exceeds available credit. Both methods add back this ad's own
          // saved due on the receipt (as the form and the server's exclude_ad_id do): Driver read the bare
          // remaining credit, so an unchanged edit of a D# the ad itself used up was refused.
          const dueUsage = getDeliveryReceiptDueUsage(linkedReceiptId);
          const effectiveAvailable = getAdDueReceiptEffectiveAvailableUSD(selectedDueReceipt, dueUsage);
          unpaidReceiptEffectiveAvailableUSD = effectiveAvailable;
          
          if (dueAmountToUseUSD > effectiveAvailable + 0.005) {
            const growthInfo = collectionMethod === 'in_shop'
              ? getReusableUnpaidShopReceiptInfo(
                  selectedDueReceipt,
                  customerId,
                  dueUsage,
                  dueAmountToUseUSD
                )
              : { eligible: false };
            const requiredGrowthUSD = Math.round(
              Math.max(dueAmountToUseUSD - effectiveAvailable, 0) * 100
            ) / 100;
            if (growthInfo.eligible && requiredGrowthUSD > 0.009) {
              unpaidReceiptDebtIncrease = {
                receiptId: String(linkedReceiptId),
                amountUSD: requiredGrowthUSD,
                expectedLastModified: growthInfo.expectedLastModified
              };
            } else {
              showNotification(
                isArSubAd ? 'تنبيه' : 'Validation',
                isArSubAd
                  ? `صرف الرصيد المستحق (${fmtUsd(dueAmountToUseUSD)}) يتجاوز المتاح (${fmtUsd(effectiveAvailable)}).`
                  : `Due credit spend (${fmtUsd(dueAmountToUseUSD)}) exceeds available (${fmtUsd(effectiveAvailable)}).`,
                'error'
              );
              return;
            }
          }
          
          if (dueAmountToUseUSD > 0) {
            dueAllocations.push({
              receiptId: linkedReceiptId,
              amountUSD: dueAmountToUseUSD
            });
          }
        }
      }
      
      // Real paid receipt allocations mixed into a Not Paid ad (Driver and In Shop share this UI state;
      // the server stores In Shop rows in receiptAllocations, with no legacy mirror).
      let mergedAllocations = [];
      if (paymentStatus === 'not_paid'
          && (collectionMethod === 'driver' || collectionMethod === 'in_shop')
          && state.tempMergeFunding?.enabled) {
        mergedAllocations = (state.tempMergeFunding.allocations || [])
          .filter(a => a.receiptId && parseFloat(a.amountUSD) > 0)
          .map(a => ({ receiptId: a.receiptId, amountUSD: parseFloat(a.amountUSD) }));
        
        // MONEY-MATH: merged rows are checked PER RECEIPT, as on the paid path (row by row, two rows on
        // one receipt each passed while their sum over-drew it).
        const mergedTotalsByReceipt = new Map();
        for (const alloc of mergedAllocations) {
          const rid = String(alloc.receiptId || '');
          if (!rid) continue;
          mergedTotalsByReceipt.set(rid, (mergedTotalsByReceipt.get(rid) || 0) + (parseFloat(alloc.amountUSD) || 0));
        }
        for (const [rid, plannedTotal] of mergedTotalsByReceipt.entries()) {
          const receipt = state.receipts.find(r => String(r.id) === rid);
          // Soft-deleted receipts stay in state.receipts with _deleted=true —
          // money can NOT be drawn from a deleted receipt.
          if (!receipt || receipt._deleted) {
            showNotification(isArSubAd ? 'تنبيه' : 'Validation', isArSubAd ? 'أحد الوصولات المدمجة مفقود أو تم حذفه.' : 'One of the merged receipts is missing or was deleted.', 'error');
            return;
          }
          // A receipt belongs to ONE customer — an ad may never be funded from
          // another customer's money (the merged rows survived a customer change).
          if (String(receipt.customerId || '') !== String(customerId || '')) {
            showNotification(
              isArSubAd ? 'تنبيه' : 'Validation',
              isArSubAd
                ? 'لا يمكن تمويل الإعلان من وصل عميل آخر. أزل الوصولات المدمجة غير المطابقة.'
                : "An ad cannot be funded from another customer's receipt. Remove the mismatched merged receipts.",
              'error'
            );
            return;
          }
          // Same rule as the Paid path above, and the server refuses these too: a Canceled/Lost
          // receipt that kept isPaid holds history, not credit.
          if (getReceiptPaymentState(receipt) !== 'paid') {
            showNotification(isArSubAd ? 'تنبيه' : 'Validation', isArSubAd ? 'أحد الوصولات المدمجة لم يعد مدفوعاً. أزله أو اختر وصلاً مدفوعاً.' : 'One of the merged receipts is no longer Paid. Remove it or choose a Paid receipt.', 'error');
            return;
          }
          const usageStats = getReceiptUsageStats(receipt);
          let remaining = usageStats.remainingUSD || 0;
          // Editing: add back what this ad already merged from this receipt (as the paid path), ONCE
          // per receipt, so re-saving the same amount passes. Same reader as the form: In Shop paid rows
          // live only in receiptAllocations next to a stored [] mirror, and `[] || rows` added back nothing.
          if (isEdit && state.modalData?.id) {
            remaining += getEditingAdExistingAllocationUSD(rid, 'merged');
          }
          if (plannedTotal > remaining + 0.0001) {
            showNotification(
              isArSubAd ? 'تنبيه' : 'Validation',
              isArSubAd
                ? `الصرف المدمج (${fmtUsd(plannedTotal)}) يتجاوز الرصيد المتاح (${fmtUsd(remaining)}) للوصل ${receipt.serialNumber || receipt.id}.`
                : `Merged spend (${fmtUsd(plannedTotal)}) exceeds available balance (${fmtUsd(remaining)}) for receipt ${receipt.serialNumber || receipt.id}.`,
              'error'
            );
            return;
          }
        }
      }
      
      // Combine allocations: merged paid receipts for Not Paid + Driver mode
      // For paid mode, use regular allocations
      const finalAllocations = isPaid ? allocations : mergedAllocations;
      const mergedTotal = mergedAllocations.reduce(
        (sum, a) => sum + (parseFloat(a.amountUSD) || 0),
        0
      );

      if (isUnpaidShop && selectedUnpaidReceiptId) {
        amountUSD = Math.round((dueAmountToUseUSD + mergedTotal) * 100) / 100;
        const intendedBudget = normalizeAdDriverBudgetUSD(state.tempMixedReceiptTargetUSD);
        if (unpaidReceiptDebtIncrease) {
          const expectedGrowth = Math.round(
            Math.max(dueAmountToUseUSD - unpaidReceiptEffectiveAvailableUSD, 0) * 100
          ) / 100;
          const instructionAmount = Number(unpaidReceiptDebtIncrease.amountUSD) || 0;
          if (expectedGrowth <= 0.009
              || instructionAmount > dueAmountToUseUSD + 0.005
              || Math.abs(instructionAmount - expectedGrowth) > 0.005) {
            showNotification(
              isArSubAd ? 'تنبيه' : 'Validation',
              isArSubAd
                ? 'يجب أن تساوي زيادة الدين الجزء الجديد غير المغطى فقط.'
                : 'The debt increase must equal only the newly uncovered amount.',
              'error'
            );
            return;
          }
        }
        if (intendedBudget > 0 && Math.abs(amountUSD - intendedBudget) > 0.005) {
          showNotification(
            isArSubAd ? 'تنبيه' : 'Validation',
            isArSubAd
              ? `الوصل غير المدفوع لا يغطي الفرق كاملاً. التمويل الحالي ${fmtUsd(amountUSD)} من الميزانية المطلوبة ${fmtUsd(intendedBudget)}. اختر وصلاً آخر أو أدخل ميزانية أصغر.`
              : `The unpaid receipt does not cover the full difference. Current funding is ${fmtUsd(amountUSD)} of the intended ${fmtUsd(intendedBudget)}. Choose another receipt or enter a smaller budget.`,
            'error'
          );
          return;
        }
        // + company money, as the server; a kept covered link never drops below the stored budget.
        amountUSD = Math.max(Math.round((amountUSD + getAdCompanyCoveredUSD(state.modalData)) * 100) / 100, keptCoverLink && +state.modalData.amountUSD || 0);
      }
      
      // Receipt funding can cover some/all of the budget, but can never redefine
      // or exceed it. Any unfunded remainder is customer debt until payment.
      // Company money already on the ad funds the budget too (the server counts
      // it); a legacy budget under it still saves while no customer funding is added.
      if (isUnpaidDriver) {
        const customerFundedUSD = dueAmountToUseUSD + mergedTotal;
        const fundedTotal = customerFundedUSD + (isEdit ? getAdCompanyCoveredUSD(state.modalData) : 0);
        if (customerFundedUSD > 0.005 && fundedTotal > amountUSD + 0.005) {
          showNotification(
            isArSubAd ? 'تنبيه' : 'Validation',
            isArSubAd
              ? `إجمالي التمويل (${fmtUsd(fundedTotal)}) أكبر من ميزانية الإعلان (${fmtUsd(amountUSD)}).`
              : `Receipt funding (${fmtUsd(fundedTotal)}) exceeds the ad budget (${fmtUsd(amountUSD)}).`,
            'error'
          );
          return;
        }
      }
      
      const adUpdates = {
        customerId: customerId,
        pageId: pageId,
        amountUSD,
        exchangeRate,
        amountLocal: adAmountLocalForSave(amountUSD, exchangeRate),
        paymentMethod: (isPaid ? '' : (collectionPayments[0]?.method || '')) || '',
        // An edit echoes the stored status only: a guessed 'Active' got 405 for an old status-less ad.
        status: isEdit ? state.modalData?.status : 'Active',
        // Not Paid + Driver on a temp delivery receipt: the receipt carries the delivery, so the ad
        // stays off the Delivery dashboard (no duplicates).
        deliveryStatus: (paymentStatus === 'not_paid' && collectionMethod === 'driver') ? 'Office' : (state.modalData?.deliveryStatus || 'Office'),
        deliveryPersonId: (paymentStatus === 'not_paid' && collectionMethod === 'driver') ? '' : (state.modalData?.deliveryPersonId || ''),
        receiptId: resolveAdPrimaryReceiptId({
          paymentStatus,
          collectionMethod,
          linkedDeliveryReceiptId,
          allocations: finalAllocations,
          dueAllocations
        }) || keptCoverLink,
        paymentStatus,
        collectionMethod,
        adLinks: adLinkInputs,
        adLink: adLinkInputs[0] || '',
        adPhotos: state.tempAdPhotos || [],
        primaryAdPhotoIndex: getAdPrimaryPhotoIndex(
          { primaryAdPhotoIndex: state.tempAdPrimaryPhotoIndex },
          (state.tempAdPhotos || []).length
        ),
        collectionPayments: (paymentStatus === 'paid') ? [] : collectionPayments,
        days,
        isPaid,
        isReceivedInOffice: isReceived,
        spentUSD,
        extraTimeMinutes: extraTime,
        startDate: startDate ? new Date(startDate).toISOString() : new Date().toISOString(),
        endDate: endDate ? new Date(endDate).toISOString() : new Date().toISOString(),
        receiptAllocations: finalAllocations,
        receiptIds: finalAllocations.map(a => a.receiptId),
        fundingReceiptId: finalAllocations[0]?.receiptId || '',
        // Due rows reserve promised money from either a delivery receipt or an
        // unpaid In Shop receipt without pretending it has already been paid.
        dueAmountToUseUSD: dueAmountToUseUSD,
        dueAllocations: dueAllocations,
        linkedDeliveryReceiptId: linkedDeliveryReceiptId,
        hasMergedPaidFunds: collectionMethod === 'driver' && mergedAllocations.length > 0,
        mergedPaidAllocations: collectionMethod === 'driver' ? mergedAllocations : []
      };
      if (unpaidReceiptDebtIncrease) {
        // Request-only (never stored on the ad): the server grows the reusable unpaid receipt by
        // only the new shortfall and saves the ad, atomically.
        adUpdates.unpaidReceiptDebtIncrease = unpaidReceiptDebtIncrease;
      }
      if (isServerModeEnabled() && document.getElementById('ad-meta-page-override')?.value === '1') {
        // Request-only admin confirmation (warned Change-page flow); the server pops it, and local
        // mode has no server guard, so it never rides into the record.
        adUpdates.confirmMetaPageOverride = true;
      }

      // Customer NAME stamp (never contacts) for roles that cannot load customers, like createdByName;
      // local mode only (buildServerAdMutationData strips it and the server stamps it).
      if (customerId) {
        const _adCustomer = (state.customers || []).find(c => c && String(c.id) === String(customerId));
        if (_adCustomer && _adCustomer.name) adUpdates.customerName = String(_adCustomer.name);
      }

      // An edit sends no unchanged photos: both save paths merge omitted fields over the stored
      // record. Sending [] is still an intentional clear.
      if (isEdit && !state.tempAdPhotosDirty) {
        delete adUpdates.adPhotos;
      } else if (isEdit) {
        adUpdates.photos = []; // clear the legacy field after an intentional edit
      }
      if (isEdit && !state.tempAdPhotosDirty && !state.tempAdPrimaryPhotoDirty) {
        delete adUpdates.primaryAdPhotoIndex;
      }

      // saveTopUps derives amount and end date from initialAmountUSD/initialEndDate + the top-ups: rebase
      // them on this save, or the next top-up save reverted this edit (and re-charged the receipt). Also
      // with an emptied list: its baselines stayed behind and the next top-up undid the edit.
      if (isEdit) Object.assign(adUpdates, getAdTopUpBaselineUpdates(state.modalData, amountUSD, adUpdates.endDate));

      // Liquidity window integrity: budget growth in an ordinary edit spends money like a top-up, so log it
      // (append-only, dated) for the window. Shrinking is never logged; returned money goes through refunds.
      if (isEdit) {
        const priorAmountUSD = parseFloat(state.modalData?.amountUSD) || 0;
        const growthUSD = Math.round((amountUSD - priorAmountUSD) * 100) / 100;
        if (growthUSD > 0.005) {
          const priorAdjustments = Array.isArray(state.modalData?.amountAdjustments)
            ? state.modalData.amountAdjustments
            : [];
          adUpdates.amountAdjustments = [
            ...priorAdjustments.map(row => ({ ...row })),
            { delta: growthUSD, date: new Date().toISOString() }
          ];
        }
      }

      if (isPaid && (!state.modalData || !state.modalData.collectionDate)) {
        adUpdates.collectionDate = new Date().toISOString();
      }
      
      // A terminal/refunded ad takes a RELINK (only the funding receipt changes) or a SETTLE (a debt
      // moves onto paid receipts, to the cent); anything else is "Ad Finished — use Refund".
      if (isEdit && adIsTerminalForEdit(state.modalData)) {
        const liveTerminalAd = state.modalData;
        // Settle FIRST: only a not_paid -> paid flip is one, a relink never changes payment, and a
        // settle may also move the funding onto another receipt in the same save.
        const settlePools = computeTerminalSettlePools(liveTerminalAd, adUpdates);
        const relinkPools = settlePools ? null : computeTerminalRelinkPools(liveTerminalAd, adUpdates);
        const onlyFundingChanged = relinkPools
          && terminalRelinkOnlyChangesFunding(liveTerminalAd, adUpdates, state.tempAdPhotosDirty);
        const settleShapeOk = settlePools
          && terminalSettleOnlyChangesFundingAndPayment(liveTerminalAd, adUpdates, state.tempAdPhotosDirty);
        if (!onlyFundingChanged && !settleShapeOk) {
          showNotification(
            isArSubAd ? 'إعلان منتهٍ' : 'Ad Finished',
            isArSubAd
              ? 'هذا الإعلان منتهٍ (موقوف/ملغى/مكتمل) أو مُسترجَع. يمكن فقط تغيير وصل تمويله أو تسوية دينه على وصل مدفوع؛ لإعادة المال أو تعديل مبلغه استخدم الاسترجاع.'
              : 'This ad is finished (stopped/canceled/completed) or refunded. Only its funding receipt can be changed or its debt settled onto a paid receipt; to return or adjust its money, use Refund.',
            'warning'
          );
          return;
        }
        if (isServerModeEnabled()) {
          const expectedLastModified = Number(liveTerminalAd?._lastModified);
          await saveAdThroughAtomicServer('update', liveTerminalAd.id, expectedLastModified, settlePools
            ? {
                relinkReceiptOnly: true,
                paymentStatus: 'paid',
                receiptAllocations: settlePools.paid,
                dueAllocations: []
              }
            : {
                relinkReceiptOnly: true,
                receiptAllocations: relinkPools.paid,
                dueAllocations: relinkPools.due
              });
        } else if (settlePools) {
          const settled = await applyLocalReceiptSettle(liveTerminalAd, settlePools);
          if (!settled) return;
        } else {
          const relinked = await applyLocalReceiptRelink(liveTerminalAd, relinkPools);
          if (!relinked) return;
        }
        showNotification(
          isArSubAd ? 'تم التحديث' : 'Updated',
          settlePools
            ? (isArSubAd ? 'تمت تسوية دين الإعلان: انتقل التمويل إلى الوصل المدفوع وتم تحرير الوصل غير المدفوع بالكامل.' : 'The ad debt was settled: its committed funding moved to the paid receipt and the unpaid receipt was fully released.')
            : (isArSubAd ? 'تم تغيير وصل تمويل الإعلان وتحرير الوصل السابق.' : 'The ad funding receipt was changed and the old receipt was released.'),
          'success'
        );
        addLog('update', 'ad', liveTerminalAd.id, settlePools
          ? 'Settled terminal ad debt onto paid receipt'
          : 'Relinked ad funding receipt');
        if (!submitIsCurrent()) return render();
        state.tempAdFunding = { allocations: [] };
        state.tempAdPhotos = [];
        state.tempAdPrimaryPhotoIndex = 0;
        state.tempAdPrimaryPhotoDirty = false;
        closeModal();
        return;
      }

      if (isEdit) {
        const oldAd = state.modalData;
        const changes = [];
        
        const fieldsToTrack = [
          { key: 'customerId', label: 'Customer', format: (v) => state.customers.find(c => c.id === v)?.name || v },
          { key: 'pageId', label: 'Page', format: (v) => state.pages.find(p => p.id === v)?.name || v },
          { key: 'amountUSD', label: 'Amount (USD)', format: (v) => `$${parseFloat(v || 0).toFixed(2)}` },
          { key: 'amountLocal', label: 'Amount (LYD)', format: (v) => `${parseFloat(v || 0).toFixed(2)} LYD` },
          { key: 'exchangeRate', label: 'Exchange Rate', format: (v) => parseFloat(v || 0).toFixed(2) },
          { key: 'paymentStatus', label: 'Payment Status', format: (v) => v || 'paid' },
          { key: 'deliveryStatus', label: 'Delivery Status', format: (v) => v || 'Office' },
          { key: 'status', label: 'Ad Status', format: (v) => v || 'Active' },
          { key: 'startDate', label: 'Start Date', format: (v) => v ? new Date(v).toLocaleDateString(appDateLocale()) : 'N/A' },
          { key: 'endDate', label: 'End Date', format: (v) => v ? new Date(v).toLocaleDateString(appDateLocale()) : 'N/A' }
        ];
        
        fieldsToTrack.forEach(field => {
          const oldVal = oldAd[field.key];
          const newVal = adUpdates[field.key];
          // A date changes only when the day the form shows does ('…T00:00:00Z' from a top-up, Meta times).
          if (/Date$/.test(field.key) ? _localDateInputValue(oldVal) !== _localDateInputValue(newVal) : String(oldVal || '') !== String(newVal || '')) {
            changes.push({
              field: field.label,
              from: field.format(oldVal),
              to: field.format(newVal)
            });
          }
        });
        
        // Compare with the rows this save stores: a Not Paid ad's paid rows are the merged ones
        // (`allocations` is emptied for it), so a link-only edit logged "-> 0 allocation(s)".
        const oldAllocations = oldAd.receiptAllocations || [];
        const newAllocations = finalAllocations || [];
        if (Security.stableJson(oldAllocations) !== Security.stableJson(newAllocations)) {  // key order is not a change
          changes.push({
            field: 'Receipt Funding',
            from: `${oldAllocations.length} allocation(s) • $${oldAllocations.reduce((s, a) => s + parseFloat(a.amountUSD || 0), 0).toFixed(2)}`,
            to: `${newAllocations.length} allocation(s) • $${newAllocations.reduce((s, a) => s + parseFloat(a.amountUSD || 0), 0).toFixed(2)}`
          });
        }
        
        const oldLinks = oldAd.adLinks || (oldAd.adLink ? [oldAd.adLink] : []);
        const newLinks = adLinkInputs || [];
        if (JSON.stringify(oldLinks) !== JSON.stringify(newLinks)) {
          changes.push({
            field: 'Ad Links',
            from: `${oldLinks.length} link(s)`,
            to: `${newLinks.length} link(s)`
          });
        }

        // u1#3, local mode (a server save leaves it to the server): an old LYD debt kept Not Paid refuses, Paid or Won't Pay
        // clears it, and a figure no reader counts never comes back to life; the change rides in this save's history entry.
        const oldLydCleared = isServerModeEnabled() ? null : planLocalOldLydEdit(oldAd, { ...oldAd, ...adUpdates });
        if (oldLydCleared) {
          changes.push(oldLydCleared.change);
          adUpdates.dueAmountToUseLYD = 0;
        }

        // A detached history copy: the live record changes only after the save,
        // so a refused edit adds no false row and a retry no duplicate.
        Object.assign(adUpdates, buildAdEditHistoryUpdates(oldAd, changes));

        if (isServerModeEnabled()) {
          const expectedLastModified = Number(oldAd?._lastModified);
          await saveAdThroughAtomicServer(
            'update',
            oldAd.id,
            expectedLastModified,
            buildServerAdMutationData(adUpdates)
          );
        } else {
          const adSaved = await updateRecord(state.ads, state.modalData.id, adUpdates);
          if (!adSaved) return;
          if (oldLydCleared) addLog('update', 'ad', submitData.id, 'Old LYD debt released', oldLydCleared.audit);
        }
        showNotification(state.language === 'ar' ? 'تم التحديث' : 'Updated', state.language === 'ar' ? 'تم تحديث الإعلان بنجاح' : 'Ad updated successfully', 'success');
        addLog('update', 'ad', submitData.id, `Updated ad with ${finalAllocations.length} receipt link(s)`);
      } else {
        let savedAd;
        if (isServerModeEnabled()) {
          savedAd = await saveAdThroughAtomicServer(
            'create',
            '',
            null,
            buildServerAdMutationData(adUpdates, { create: true }),
            submitForm  // pins this form's ad id
          );
        } else {
          const ad = {
            id: generateId('ad'),
            recordType: 'ad',
            creatorId: state.currentUser?.id || '',
            createdAt: new Date().toISOString(),
            topUps: [],
            ...adUpdates
          };
          const adSaved = await addRecord(state.ads, ad);
          if (!adSaved) return;
          savedAd = state.ads.find(row => row && String(row.id) === String(ad.id)) || ad;
        }
        showNotification(state.language === 'ar' ? 'تمت الإضافة' : 'Success', state.language === 'ar' ? 'تم إنشاء الإعلان بنجاح' : 'Ad created successfully', 'success');
        addLog('create', 'ad', savedAd.id, `Created ad with ${finalAllocations.length} receipt link(s)`);
        
        if (isPaid && allocations.length > 0) {
          for (const alloc of allocations) {
            addAuditLog('receipt', alloc.receiptId, `Ad ${savedAd.id} allocated $${alloc.amountUSD.toFixed(2)}`, { kind: 'usage',
              adId: savedAd.id,
              amountUSD: alloc.amountUSD,
              receiptId: alloc.receiptId
            });
          }
        }
      }
      
      if (!submitIsCurrent()) return render();
      state.tempAdFunding = { allocations: [] };
      state.tempAdPhotos = [];
      state.tempAdPrimaryPhotoIndex = 0;
      state.tempAdPrimaryPhotoDirty = false;
      
      // RETURN, not break: the shared tail's SECOND closeModal rewound another history entry (traversal
      // is async), jumping the user out of the view they were working in.
      closeModal();
      render();
      return;
      } catch (error) {
        console.error('Error saving ad:', error);
        if (await handleOldLydDebtRefusalInAdForm(error, submitData, submitIsCurrent)) return;
        // "Changed on another device" only for real version conflicts ("Conflict: …"); any other 409 is
        // a rule refusal whose reason must reach the user (describe409).
        const conflict = isVersionConflict409(error);
        if (conflict && isEdit && submitIsCurrent() && await reloadAdFormAfterConflict(submitData, submitIsCurrent)) return;
        if (!isEdit && error?.status === 409 && /^ad id already exists/i.test(String(error?.message || '').trim())
          && await adoptAlreadySavedAd(submitForm, submitIsCurrent)) return;
        showNotification(
          conflict ? (state.language === 'ar' ? 'تعارض في التعديل' : 'Ad Changed') : (state.language === 'ar' ? 'خطأ' : 'Error'),
          error?.status === 409
            ? describe409(error, state.language === 'ar' ? 'تم تغيير هذا الإعلان من مستخدم آخر. حدّث البيانات ثم أعد المحاولة.' : 'This ad changed on another device. Refresh the data, then try again.')
            : _serverRefusalToast('save', 'ads', error)[1],
          conflict ? 'warning' : 'error'
        );
        // RETURN, not break: the shared tail closed the form, losing what was typed.
        if (!submitIsCurrent()) render();
        return;
      }
      break;
    case 'user':
      const isArSubU = state.language === 'ar';
      const isAdminEditor = isCurrentUserAdmin();
      const editingId = state.modalData?.id;
      const isSelfEdit = !!(isEdit && editingId && String(state.currentUser?.id || '') === String(editingId));
      const canDoUserOp = isEdit ? (isSelfEdit || canManageUsersAction('edit')) : canManageUsersAction('add');
      if (!canDoUserOp) {
        showNotification(isArSubU ? 'تم رفض الوصول' : 'Access Denied', isArSubU ? 'لا تملك صلاحية إدارة المستخدمين' : 'You lack the required Users permission', 'error');
        return;
      }

      const roleEl = document.getElementById('user-role');
      let userRole = Security.sanitizeInput((roleEl ? roleEl.value : (state.modalData?.role || '')), { maxLength: 20 });
      // Only Admins / changeRole holders may alter roles; everyone else keeps the stored role.
      if (isEdit && !canManageUsersAction('changeRole')) userRole = state.modalData?.role || userRole;
      // Anti-escalation: only a real Admin can create or promote to Admin.
      if (!isAdminEditor && isAdminRole(userRole)) {
        showNotification(isArSubU ? 'تم رفض الوصول' : 'Access Denied', isArSubU ? 'فقط المدير يمكنه منح دور المدير' : 'Only an Admin can grant the Admin role', 'error');
        return;
      }
      // Non-admins can never edit an Admin account.
      if (isEdit && !isSelfEdit && !isAdminEditor && isAdminRole(state.modalData?.role)) {
        showNotification(isArSubU ? 'تم رفض الوصول' : 'Access Denied', isArSubU ? 'فقط المدير يمكنه تعديل حساب مدير' : 'Only an Admin can modify an Admin account', 'error');
        return;
      }
      const userName = Security.sanitizeInput(document.getElementById('user-name').value, { maxLength: 100 });
      const userEmail = Security.sanitizeInput(document.getElementById('user-email').value, { maxLength: 120 }).toLowerCase();

      // A whitespace-only name passes HTML `required` (sanitizeInput trims it): reject it.
      if (!userName) {
        showNotification(
          state.language === 'ar' ? 'خطأ في الإدخال' : 'Validation Error',
          state.language === 'ar' ? 'الاسم مطلوب' : 'Name is required',
          'error'
        );
        return;
      }

      if (!Security.isValidEmail(userEmail)) {
        showNotification(
          state.language === 'ar' ? 'خطأ في الإدخال' : 'Validation Error',
          state.language === 'ar' ? 'الرجاء إدخال بريد إلكتروني صحيح' : 'Please enter a valid email address',
          'error'
        );
        return;
      }

      // Unique email, as the server 409s (locally a duplicate locked one user out: login always
      // found the FIRST match).
      {
        const _editingUserId = state.modalData?.id;
        const dup = (state.users || []).some(u =>
          u && !u._deleted &&
          String(u.id) !== String(_editingUserId || '') &&
          String(u.email || '').toLowerCase() === userEmail
        );
        if (dup) {
          showNotification(
            state.language === 'ar' ? 'خطأ في الإدخال' : 'Validation Error',
            state.language === 'ar' ? 'هذا البريد الإلكتروني مستخدم بالفعل' : 'This email is already in use',
            'error'
          );
          return;
        }
      }

      const getDefaultPermissions = (role) => {
        switch (role) {
          case 'Admin':
            return {}; // Admins get all permissions automatically
          case 'Delivery':
            return PERMISSION_TEMPLATES.deliveryDriver.permissions;
          case 'Employee': {
            const presetKey = String(document.getElementById('user-access-preset')?.value || window._newUserAccessPreset || 'salesAgent');
            const preset = PERMISSION_TEMPLATES[presetKey] || PERMISSION_TEMPLATES.salesAgent;
            return preset.permissions;
          }
          default:
            return PERMISSION_TEMPLATES.viewer.permissions;
        }
      };
      
      // SERVER MODE: users are managed by backend (permission-gated there too)
      if (isServerModeEnabled()) {
      if (isEdit) {
          const payload = {
            name: userName,
            email: userEmail
        };
          // The role only when changed, plus the one this form opened on: a stale form gets 409.
          // Letter case is no change: a stored 'delivery' shows as Delivery, and sending it needed users.changeRole.
          const roleChanged = String(userRole || '').trim().toLowerCase() !== String(state.modalData.role || '').trim().toLowerCase();
          if (roleChanged) Object.assign(payload, { role: userRole, expectedRole: state.modalData.role });
        const newPassword = document.getElementById('user-password').value;
          if (newPassword) {
            if (String(newPassword).length < 8) {
              showNotification(isArSubU ? 'خطأ في الإدخال' : 'Validation Error', isArSubU ? 'كلمة المرور يجب أن تكون على الأقل 8 أحرف' : 'Password must be at least 8 characters', 'error');
              return;
            }
            if (isSelfEdit && !isAdminEditor) {
              // Server requires the current password for self-changes.
              showNotification(isArSubU ? 'غير مدعوم هنا' : 'Not Supported Here', isArSubU ? 'لتغيير كلمة مرورك استخدم الإعدادات ← تغيير كلمة المرور' : 'To change your own password use Settings → Change Password', 'info');
            } else {
              payload.password = newPassword;
            }
          }

          const oldRole = state.modalData.role;
          if (roleChanged) {
            if (isAdminRole(userRole)) {
              payload.permissions = {};
            } else if (isAdminRole(oldRole)) {
              payload.permissions = getDefaultPermissions(userRole);
            }
          }

          const editedUserId = state.modalData.id;  // Cancel empties modalData
          const updated = await apiUpdateUser(editedUserId, payload);
          const idx = state.users.findIndex(u => u.id === editedUserId);
          if (idx !== -1 && updated) {
            state.users[idx] = { ...state.users[idx], ...updated, _lastModified: Date.now(), _deleted: false };
            markCollectionDirty('users');
          }
          saveState();
          showNotification(isArSubU ? 'تم التحديث' : 'Updated', isArSubU ? 'تم تحديث المستخدم بنجاح' : 'User updated successfully', 'success');
        } else {
          const rawPassword = document.getElementById('user-password').value;
          if (!rawPassword || String(rawPassword).length < 8) {
            showNotification(isArSubU ? 'خطأ في الإدخال' : 'Validation Error', isArSubU ? 'كلمة المرور يجب أن تكون على الأقل 8 أحرف' : 'Password must be at least 8 characters', 'error');
            return;
          }

          const payload = {
            name: userName,
            email: userEmail,
            password: rawPassword,
            role: userRole
          };
          // Server rule: only users.managePermissions grants, and only held grants; else none are sent.
          const defaults = getDefaultPermissions(userRole);
          const canGrant = canManageUsersAction('managePermissions');
          if (isAdminEditor || (canGrant && !_unheldGrant(defaults))) payload.permissions = defaults;

          const created = await apiCreateUser(payload);
          if (created?.id) {
            state.users.unshift({ ...created, _lastModified: Date.now(), _deleted: false });
            markCollectionDirty('users');
            saveState();
            showNotification(isArSubU ? 'نجاح' : 'Success', isArSubU ? 'تمت إضافة المستخدم بنجاح' : 'User added successfully', 'success');

            if (!isAdminRole(userRole) && canGrant) {
              setTimeout(() => showPermissionsModal(created.id), 500);
            }
          } else {
            showNotification(isArSubU ? 'خطأ' : 'Error', isArSubU ? 'فشل إنشاء المستخدم' : 'Failed to create user', 'error');
          }
        }
        break;
      }
      
      if (isEdit) {
        const updates = {
          name: userName,
          email: userEmail
        };
        if (isAdminEditor) {
          updates.role = userRole;
        }
        const newPassword = document.getElementById('user-password').value;
        if (newPassword) {
          if (String(newPassword).length < 8) {
            showNotification(isArSubU ? 'خطأ في الإدخال' : 'Validation Error', isArSubU ? 'كلمة المرور يجب أن تكون على الأقل 8 أحرف' : 'Password must be at least 8 characters', 'error');
            return;
          }
          const hashed = await Security.hashPassword(newPassword, null, { algo: 'pbkdf2-sha256' });
          updates.passwordHash = hashed.hash;
          updates.salt = hashed.salt;
          updates.passwordAlgo = hashed.algo;
          updates.passwordIterations = hashed.iterations;
          // Never store plaintext
          delete updates.password;
        }
        
        // To Admin: clear custom permissions (Admins hold all); from Admin: the role's defaults.
        if (isAdminEditor) {
        const oldRole = state.modalData.role;
        if (oldRole !== userRole) {
          if (isAdminRole(userRole)) {
            updates.permissions = {};
          } else if (isAdminRole(oldRole)) {
            updates.permissions = getDefaultPermissions(userRole);
            }
          }
        }
        
        const userSaved = await updateRecord(state.users, state.modalData.id, updates);
        if (!userSaved) return;
        showNotification(isArSubU ? 'تم التحديث' : 'Updated', isArSubU ? 'تم تحديث المستخدم بنجاح' : 'User updated successfully', 'success');
      } else {
        if (!isAdminEditor) {
          showNotification(isArSubU ? 'تم رفض الوصول' : 'Access Denied', isArSubU ? 'إنشاء المستخدمين للأدمن فقط' : 'Admin only', 'error');
          return;
        }
        const rawPassword = document.getElementById('user-password').value;
        if (!rawPassword || String(rawPassword).length < 8) {
          showNotification(isArSubU ? 'خطأ في الإدخال' : 'Validation Error', isArSubU ? 'كلمة المرور يجب أن تكون على الأقل 8 أحرف' : 'Password must be at least 8 characters', 'error');
          return;
        }
        const hashed = await Security.hashPassword(rawPassword, null, { algo: 'pbkdf2-sha256' });
        const user = {
          id: generateId('user'),
          name: userName,
          email: userEmail,
          passwordHash: hashed.hash,
          salt: hashed.salt,
          passwordAlgo: hashed.algo,
          passwordIterations: hashed.iterations,
          role: userRole,
          permissions: getDefaultPermissions(userRole)
        };
        const userSaved = await addRecord(state.users, user);
        if (!userSaved) return;
        showNotification(isArSubU ? 'نجاح' : 'Success', isArSubU ? 'تمت إضافة المستخدم بنجاح' : 'User added successfully', 'success');
        
        if (!isAdminRole(userRole)) {
          setTimeout(() => {
            showPermissionsModal(user.id);
          }, 500);
        }
      }
      break;
    case 'page': {
      const isArPage = state.language === 'ar';
      // Whitespace-only input satisfies `required` — trim + check both fields.
      const pageName = document.getElementById('page-name').value.trim();
      // A category is a short label: collapse spaces (double spaces made a second copy of a
      // category) and cap the length (a huge paste wrecked the picker for everyone).
      const pageCategory = Security.sanitizeInput(
        String(document.getElementById('page-category').value || '').replace(/\s+/g, ' ').trim(),
        { maxLength: 80 }
      ).trim();
      if (!pageName || !pageCategory) {
        showNotification(
          isArPage ? 'خطأ في الإدخال' : 'Validation Error',
          isArPage ? 'اسم الصفحة والفئة مطلوبان' : 'Page name and category are required',
          'error'
        );
        return;
      }

      // A page name already in use (any case, other pages) is BLOCKED for staff; an Admin may confirm
      // it anyway. Stops accidental duplicates like two "albayan" pages.
      const editingPageId = isEdit ? String(state.modalData?.id || '') : '';
      const duplicatePage = (state.pages || []).find(p =>
        p && !p._deleted &&
        String(p.id) !== editingPageId &&
        foldSearchText(String(p.name || '').trim()) === foldSearchText(pageName)   // ة/ه, ى/ي, hamza forms are one name
      );
      if (duplicatePage) {
        if (isCurrentUserAdmin()) {
          const approveMsg = isArPage
            ? `توجد صفحة أخرى بنفس الاسم "${pageName}".\n\nهل توافق (كأدمن) على استخدام نفس الاسم لصفحة أخرى؟`
            : `Another page named "${pageName}" already exists.\n\nDo you (as Admin) approve using the same name for another page?`;
          if (!await appConfirm(approveMsg) || !submitIsCurrent()) return;
        } else {
          showNotification(
            isArPage ? 'اسم مكرر' : 'Duplicate Name',
            isArPage
              ? `توجد صفحة بنفس الاسم "${pageName}" بالفعل. استخدام نفس الاسم يتطلب موافقة الأدمن.`
              : `A page named "${pageName}" already exists. Using the same name requires Admin approval.`,
            'error'
          );
          return;
        }
      }

      const selectedCustomers = Array.from(document.querySelectorAll('.page-customer-item'))
        .map(item => item.getAttribute('data-customer-id'));
      // A rename must not drop links to customers this account cannot see.
      if (isEdit && !can('customers', 'view')) {
        for (const cid of getPageCustomerIds(state.pages.find(p => p.id === state.modalData.id)).map(String)) {
          if (!selectedCustomers.includes(cid) && !state.customers.some(c => String(c.id) === cid)) selectedCustomers.push(cid);
        }
      }

      if (selectedCustomers.length === 0) {
        showNotification(
          isArPage ? 'خطأ في الإدخال' : 'Validation Error',
          isArPage ? 'الرجاء اختيار عميل واحد على الأقل لربط الصفحة' : 'Please select at least one customer to link this page',
          'error'
        );
        return;
      }

      if (isEdit) {
        const pageSaved = await updateRecord(state.pages, state.modalData.id, {
          name: pageName,
          category: pageCategory,
          customerIds: selectedCustomers
        }, state.modalData._lastModified || undefined);
        if (!pageSaved) return;
        showNotification(isArPage ? 'تم التحديث' : 'Updated', isArPage ? 'تم تحديث الصفحة بنجاح' : 'Page updated successfully', 'success');
        addLog('update', 'page', submitData.id, `Updated page: ${pageName}`);
      } else {
        const page = {
          id: ((submitForm?.dataset || {}).draftId ||= generateId('page')),  // one per open form: a re-press after a lost answer meets its own row
          name: pageName,
          category: pageCategory,
          customerIds: selectedCustomers,
          createdAt: new Date().toISOString(),
          _lastModified: Date.now(),
          _deleted: false
        };
        const pageSaved = await addRecord(state.pages, page);
        if (!pageSaved) return;
        showNotification(isArPage ? 'تمت الإضافة' : 'Success', isArPage ? 'تمت إضافة الصفحة بنجاح' : 'Page added successfully', 'success');
        addLog('create', 'page', page.id, `Created page: ${page.name} linked to ${selectedCustomers.length} customer(s)`);
      }
      break;
    }
  }
  if (submitIsCurrent()) closeModal();
  render();
}

function showWalletTopupModal(userId) {
  if (!isCurrentUserAdmin()) return;
  const target = state.users.find(u => u.id === userId && !u._deleted);
  if (!target) return;
  state.activeModal = 'wallet-topup';
  // Idempotency key fixed at open time: even a double submit of this same
  // form can only ever create ONE credit transaction.
  state.modalData = { userId: String(userId), idempotencyKey: Security.generateSecureId('topup') };
  updateUrlParams({ modal: 'wallet-topup', id: String(userId) }); // URL tracking
  renderModal();
}

// The unsaved state a closed dialog leaves behind, cleared the same way by closeModal() and by the
// desktop browser Back that closes a dialog without it (restoreModalFromUrl). No URL, history or DOM work.
function resetClosedModalState(restoreViewerFocus = true) {
  // One-shot preset used by Ads Studio's "Customer login" shortcut. Never
  // let it silently affect a later user created from the normal Users screen.
  window._newUserAccessPreset = '';
  state.activeModal = null;
  state.modalData = null;
  markAdCreateFormClosed();
  // Existing-balance mode never leaks to the next receipt (showReceiptModal also
  // resets it on open, but clear it here too so a cancelled carried receipt is clean).
  _newReceiptCarried = false;

  // Clear temp funding states
  state.tempAdFunding = null;
  state.tempMergeFunding = null;
  state.tempMixedReceiptTargetUSD = null;
  // Discard any pending (unsaved) photos so a cancelled upload cannot leak
  // into the next ad/receipt created in this session.
  state.tempAdPhotos = [];
  state.tempReceiptPhotos = [];
  state.tempAdPrimaryPhotoIndex = 0;
  state.tempAdPrimaryPhotoDirty = false;
  state.tempAdPhotosDirty = false;
  state.tempReceiptPhotosDirty = false;
  _adPhotoUploadGeneration++;
  _receiptPhotoUploadGeneration++;
  _adPhotoUploadsInFlight = 0;
  _receiptPhotoUploadsInFlight = 0;
  closeReceiptPhotoViewer(restoreViewerFocus);
  // Discard any pending (unsaved) top-up edits so they cannot leak into the
  // next ad's top-up session.
  tempTopUps = [];
  // Discard any pending (unsaved) clothes-product/shipment edits
  if (typeof _clothesTempVariants !== 'undefined') _clothesTempVariants = [];
  if (typeof _clothesTempPhoto !== 'undefined') _clothesTempPhoto = null;
  if (typeof _clothesPhotoDirty !== 'undefined') _clothesPhotoDirty = false;
  if (typeof _clothesPhotoToken === 'number') _clothesPhotoToken++; // invalidate pending photo callback

  if (typeof _clothesTempShipLines !== 'undefined') _clothesTempShipLines = [];
  if (typeof _clothesTempOrderLines !== 'undefined') _clothesTempOrderLines = [];
  if (typeof _clothesDraftId !== 'undefined') _clothesDraftId = '';  // the next new Clothes form gets a new id
}

function closeModal() {
  if (typeof resetReceiptCustomerRiskWarningState === 'function') {
    resetReceiptCustomerRiskWarningState();
  }
  const wasCustomerMerge = state.activeModal === 'customer-merge';
  const customerMergeReturnFocus = wasCustomerMerge ? _customerMergeReturnFocus : null;
  if (wasCustomerMerge) _customerMergeReturnFocus = null;
  resetClosedModalState();
  
  // Clear URL params: history.back() consumes an opener's history entry (albayanModal stamp; replaceState left a
  // dead Back press), unless Back already popped it (_closingSurfaceFromPopstate) or an earlier pop is pending.
  const consumeAlreadyPending = typeof _overlayHistoryConsumePending === 'function'
    && _overlayHistoryConsumePending();
  let consumedModalHistoryEntry = false;
  if (typeof consumeOverlayHistoryEntry === 'function' && !_closingSurfaceFromPopstate && !consumeAlreadyPending) {
    const topHistoryEntry = window.history.state;
    if (topHistoryEntry && topHistoryEntry.albayanModal) {
      consumedModalHistoryEntry = consumeOverlayHistoryEntry();
    } else if (topHistoryEntry && topHistoryEntry.overlaySentinel && topHistoryEntry.underAlbayanModal) {
      // Phones: a late overlay's sentinel sits ON TOP of the ?modal entry: consume BOTH (else Back
      // resurrects the dialog); go(-2)'s popstate is bookkeeping (no sentinels on desktop/app).
      _suppressOverlayPopstateUntil = Date.now() + 800;
      try {
        window.history.go(-2);
        if (_overlaySentinelDepth > 0) _overlaySentinelDepth--;
        consumedModalHistoryEntry = true;
      } catch (_) {
        _suppressOverlayPopstateUntil = 0;
      }
    }
  }
  // Clean the URL when nothing was consumed: a ?modal= surviving a closed dialog reopens it on refresh.
  if (!consumedModalHistoryEntry) clearUrlParams(['modal', 'id']);
  
  // Aggressive on purpose: every modal, the duplicate warning and any lingering overlay go; then re-render.
  document.querySelectorAll('#app-modal').forEach(el => {
    el.style.display = 'none';
    el.remove();
  });
  
  const duplicateWarning = document.getElementById('duplicate-receipt-warning');
  if (duplicateWarning) {
    duplicateWarning.remove();
  }
  
  document.querySelectorAll('.fixed.inset-0.bg-slate-900\\/60').forEach(el => el.remove());
  
  setTimeout(() => {
    render();
    lucide.createIcons();
    if (wasCustomerMerge) {
      const fallbackTrigger = document.querySelector('button[aria-haspopup="dialog"][onclick="showCustomerDuplicateMerge()"]');
      const focusTarget = customerMergeReturnFocus?.isConnected ? customerMergeReturnFocus : fallbackTrigger;
      if (focusTarget && typeof focusTarget.focus === 'function') focusTarget.focus();
    }
  }, 50);
}

// Delete-cascade helpers: a deleted receipt updates every record referencing it (or money goes wrong);
// deleteReceipt and deleteCustomer share them.

// Remove every funding reference to `receiptId` from visible ads (allocation
// rows, merged mirror, direct id fields). Returns how many ads were touched.
async function cleanupAdFundingLinks(receiptId) {
  const linkedAds = state.ads.filter(a =>
    (a.receiptId === receiptId || a.linkedDeliveryReceiptId === receiptId || a.fundingReceiptId === receiptId ||
     (Array.isArray(a.receiptAllocations) && a.receiptAllocations.some(alloc => alloc.receiptId === receiptId)) ||
     (Array.isArray(a.dueAllocations) && a.dueAllocations.some(alloc => alloc.receiptId === receiptId)) ||
     (Array.isArray(a.companyFundingAllocations) && a.companyFundingAllocations.some(alloc => alloc.receiptId === receiptId)))
    && !a._deleted
  );
  let touched = 0;
  for (const ad of linkedAds) {
    const updates = {};
    if (Array.isArray(ad.receiptAllocations)) {
      const kept = ad.receiptAllocations.filter(alloc => alloc.receiptId !== receiptId);
      if (kept.length !== ad.receiptAllocations.length) updates.receiptAllocations = kept;
    }
    if (Array.isArray(ad.dueAllocations)) {
      const kept = ad.dueAllocations.filter(alloc => alloc.receiptId !== receiptId);
      if (kept.length !== ad.dueAllocations.length) updates.dueAllocations = kept;
    }
    // Company-covered rows die with the receipt (a dangling one kept counting); server-owned, so
    // only local mode edits them here.
    if (!isServerModeEnabled() && Array.isArray(ad.companyFundingAllocations)) {
      const kept = ad.companyFundingAllocations.filter(alloc => alloc.receiptId !== receiptId);
      if (kept.length !== ad.companyFundingAllocations.length) updates.companyFundingAllocations = kept;
    }
    // The merged-funding mirror too: left stale, the next ad edit re-seeds the merge editor from it
    // and draws money from the deleted receipt again.
    if (Array.isArray(ad.mergedPaidAllocations)) {
      const kept = ad.mergedPaidAllocations.filter(alloc => alloc.receiptId !== receiptId);
      if (kept.length !== ad.mergedPaidAllocations.length) {
        updates.mergedPaidAllocations = kept;
        updates.hasMergedPaidFunds = kept.length > 0;
      }
    }
    if (ad.receiptId === receiptId) updates.receiptId = '';
    if (ad.linkedDeliveryReceiptId === receiptId) updates.linkedDeliveryReceiptId = '';
    if (ad.fundingReceiptId === receiptId) updates.fundingReceiptId = '';
    if (Array.isArray(ad.receiptIds)) {
      const kept = ad.receiptIds.filter(rid => rid !== receiptId);
      if (kept.length !== ad.receiptIds.length) updates.receiptIds = kept;
    }
    // The stop-ad snapshot too: a later stop-amount edit shares the pool from it, so a deleted
    // receipt left inside would undercharge the survivors.
    if (ad.stopAllocationBaseline && typeof ad.stopAllocationBaseline === 'object') {
      const nextBaseline = { ...ad.stopAllocationBaseline };
      let baselineChanged = false;
      ['receipt', 'due', 'merged'].forEach(k => {
        const arr = ad.stopAllocationBaseline[k];
        if (Array.isArray(arr)) {
          const kept = arr.filter(a => String(a?.receiptId || '') !== String(receiptId));
          if (kept.length !== arr.length) {
            nextBaseline[k] = kept;
            baselineChanged = true;
          }
        }
      });
      if (baselineChanged) updates.stopAllocationBaseline = nextBaseline;
    }
    if (Object.keys(updates).length) {
      const saved = await updateRecord(state.ads, ad.id, updates);
      if (!saved) throw new Error('Failed to clean an ad funding link');
      touched += 1;
    }
  }
  return touched;
}

// _financial_ad_holds_due_promise: live due on rid, or a frozen stop/refund baseline's.
function _holdsDue(ad, rid) {
  const legacy = _legacyDueReceiptIdForAd(ad), base = ad.stopAllocationBaseline, on = rows => (_oldLydRowsMap(rows).get(rid) || 0) > 0;
  try {
    return on(ad.dueAllocations) || (legacy === rid && !_oldLydRowsMap(ad.dueAllocations).size && _localLegacyDueMinor(ad) > 0) || getAdUnpricedLydDebtReceiptId(ad) === rid
      || (legacy === rid && ['Full', 'Partial'].includes(ad.refundType) && +ad.refundDueLegacyLYD > 0) || on(ad.refundDueBaseline) || (!!base && typeof base == 'object'
      && !Array.isArray(base) && (on(base.due) || (String(base.dueLegacyReceiptId || legacy) === rid && _localFundingMinor(base.dueLegacy) > 0)));
  } catch (_) {
    return isAdLinkedToReceipt(ad, rid);  // junk money never keeps the link
  }
}

// A canceled delivery or a receipt closed in local mode owes nothing: _financial_release_canceled_due, locally.
async function releaseCanceledDeliveryDueFunding(receiptId) {
  const rid = String(receiptId || ''), keep = rows => (Array.isArray(rows) ? rows : []).filter(r => r && typeof r == 'object' && String(r.receiptId || '') !== rid);
  const ads = rid ? state.ads.filter(a => a && !a._deleted && a.recordType !== 'receipt' && _holdsDue(a, rid)) : [];
  let touched = 0;
  try {
    for (const ad of ads) {
      const legacy = _legacyDueReceiptIdForAd(ad), base = ad.stopAllocationBaseline, updates = { dueAllocations: keep(ad.dueAllocations) };
      let lyd = 0;
      if (legacy === rid) {
        Object.assign(updates, { dueAmountToUseUSD: 0, dueAmountToUseLYD: 0, refundDueLegacyLYD: undefined }, getAdPaymentState(ad) === 'not_paid' && ad.collectionMethod === 'in_shop' && { receiptId: '' });
        try { lyd = _localFundingMinor(_oldLydFigureReceiptId(ad) ? ad.dueAmountToUseLYD : ['Full', 'Partial'].includes(ad.refundType) ? ad.refundDueLegacyLYD : 0); } catch (_) {}
        if (lyd) Object.assign(updates, buildAdEditHistoryUpdates(ad, [{ field: 'Old LYD Debt', from: `${Math.floor(lyd / 100)}.${String(lyd % 100).padStart(2, '0')} LYD`, to: '0.00 LYD' },
          { field: 'Old LYD Debt Release Reason', from: '—', to: 'Receipt canceled or lost' }]));  // record_receipt_cancel_trail
      }
      if (base && typeof base == 'object' && !Array.isArray(base)) updates.stopAllocationBaseline = { ...base, due: keep(base.due), ...(String(base.dueLegacyReceiptId || legacy) === rid && { dueLegacy: 0, dueLegacyReceiptId: '' }) };
      if (Array.isArray(ad.refundDueBaseline)) updates.refundDueBaseline = keep(ad.refundDueBaseline);
      if (!await updateRecord(state.ads, ad.id, updates)) throw new Error('Release failed');
      touched += 1;
      if (lyd) addLog('update', 'ad', ad.id, 'Old LYD debt released', { trigger: 'receiptCancel', releaseReason: 'receipt_closed', lydMinor: lyd, receiptId: rid });
    }
  } catch (error) {
    const ar = state.language === 'ar', n = ads.length - touched;  // no device transaction: name what is left
    showNotification(ar ? 'تعذر تحرير التمويل' : 'Funding not released', ar
      ? `حُفظ، لكن ${n} إعلان(ات) ما زالت تستخدم تمويل هذا الوصل. افتح كلاً منها واستبدل الوصل.`
      : `Saved, but ${n} ad(s) still use this receipt's funding. Open each one and replace the receipt.`, 'error');
    throw error;
  }
  return touched;
}

// A transferred-in receipt gives its UNSPENT money back to the source (shrinks/removes the paired
// transfers[] entry). Run BEFORE cleanupAdFundingLinks (it strips the spent amounts). Source or null.
async function undoTransferIntoReceipt(receipt) {
  if (!receipt || String(receipt.receiptType || '') !== 'TRANSFER_IN') return null;
  const source = state.receipts.find(r => r && !r._deleted && String(r.id) === String(receipt.transferFromReceiptId || ''));
  if (!source || !Array.isArray(source.transfers)) return null;
  const spentUSD = Math.max(getReceiptUsageStats(receipt).usedUSD || 0, 0);
  let changed = false;
  const kept = [];
  source.transfers.forEach(t => {
    if (String(t?.toReceiptId || '') !== String(receipt.id)) { kept.push(t); return; }
    changed = true;
    if (spentUSD > 0.009) {
      // Keep the deduction for the spent part only.
      const rate = (parseFloat(t?.amountUSD) || 0) > 0 && Number.isFinite(parseFloat(t?.amountLocal))
        ? (parseFloat(t.amountLocal) / parseFloat(t.amountUSD))
        : (receipt.exchangeRate || 0);
      kept.push({
        ...t,
        amountUSD: Math.round(spentUSD * 100) / 100,
        amountLocal: Math.round(spentUSD * rate * 100) / 100,
        note: `${t?.note || ''}${t?.note ? ' — ' : ''}shrunk to spent portion after transfer receipt was deleted`.trim()
      });
    }
  });
  if (!changed) return null;
  const saved = await updateRecord(state.receipts, source.id, { transfers: kept });
  if (!saved) throw new Error('Failed to restore the source receipt transfer');
  return source;
}

// A deleted transfer SOURCE takes its TRANSFER_IN receipts (else others keep money that no longer
// exists), following chained transfers (`seen` stops cycles); returns how many went.
async function cascadeDeleteOutgoingTransfers(receipt, seen, deleteOpts) {
  seen = seen || new Set();
  if (!receipt || seen.has(String(receipt.id))) return 0;
  seen.add(String(receipt.id));
  let count = 0;
  for (const t of (Array.isArray(receipt.transfers) ? receipt.transfers : [])) {
    const target = state.receipts.find(r => r && !r._deleted && String(r.id) === String(t?.toReceiptId || ''));
    if (!target) continue;
    count += await cascadeDeleteOutgoingTransfers(target, seen, deleteOpts);
    await cleanupAdFundingLinks(target.id);
    if (!await deleteRecord(state.receipts, target.id, deleteOpts)) {
      throw new Error('Failed to delete a linked transfer receipt');
    }
    count += 1;
  }
  return count;
}

async function deleteCustomer(id, seen) {
  if (!currentUserHasPermission('customers', 'delete')) {
    showNotification(state.language === 'ar' ? 'تم رفض الوصول' : 'Access Denied', state.language === 'ar' ? 'لا يوجد صلاحية لحذف العملاء' : 'You do not have permission to delete customers', 'error');
    return;
  }
  const customer = state.customers.find(c => c.id === id);
  const customerName = customer?.name || 'Unknown';
  const linkedReceipts = state.receipts.filter(r => r.customerId === id && !r._deleted);
  const linkedAds = state.ads.filter(a => a.customerId === id && !a._deleted);
  // Server mode cannot unwind a customer's ads, receipts, transfers and funding links safely through
  // separate requests: refuse before any change.
  if (isServerModeEnabled() && (linkedReceipts.length > 0 || linkedAds.length > 0)) {
    showNotification(
      state.language === 'ar' ? 'لا يمكن الحذف' : 'Cannot Delete Customer',
      state.language === 'ar'
        ? 'يحتوي هذا العميل على وصولات أو إعلانات مرتبطة. أزل السجلات المرتبطة بأمان أولاً.'
        : 'This customer has linked receipts or ads. Remove those records safely first; the server will not perform a partial financial cascade.',
      'warning'
    );
    return;
  }
  // Show the cascade-delete warning in the user's language. Previously it was
  // English-only, so an Arabic-only user could unknowingly delete every linked
  // receipt and ad.
  const isAr = state.language === 'ar';
  let warning = isAr
    ? `هل أنت متأكد من حذف العميل "${customerName}"؟`
    : `Are you sure you want to delete customer "${customerName}"?`;
  if (linkedReceipts.length > 0 || linkedAds.length > 0) {
    if (isAr) {
      warning += `\n\n⚠️ تحذير: لدى هذا العميل ${linkedReceipts.length} وصل و ${linkedAds.length} إعلان.`;
      warning += `\n\nاختر:`;
      warning += `\n• حذف = حذف العميل وجميع وصولاته وإعلاناته`;
      warning += `\n• إلغاء = الإبقاء على كل شيء`;
    } else {
      warning += `\n\n⚠️ WARNING: This customer has ${linkedReceipts.length} receipt(s) and ${linkedAds.length} ad(s).`;
      warning += `\n\nChoose an option:`;
      warning += `\n• Delete = Delete customer AND all their receipts/ads`;
      warning += `\n• Cancel = Keep everything`;
    }
  }
  // The answer counts only for the facts it was given: after the question the check runs again.
  if (seen !== warning) return await appConfirm(warning, 'delete') && deleteCustomer(id, warning);
  {
    // Cascade delete: ADS first (frees their spend so the transfer undo returns all unspent money),
    // then receipts, via deleteRecord (rollback, toast, audit); ONE all-or-nothing batch.
    const batchDeleteOps = { collectServerOps: [] };
    for (const ad of linkedAds) {
      if (!await deleteRecord(state.ads, ad.id, batchDeleteOps)) return;
    }
    for (const receipt of linkedReceipts) {
      // deleteReceipt's link cleanup, or other customers' ads kept dead rows and transfers stayed
      // half-done. Undo BEFORE cleanup: the undo reads spent amounts from the allocations.
      await undoTransferIntoReceipt(receipt);
      await cleanupAdFundingLinks(receipt.id);
      await cascadeDeleteOutgoingTransfers(receipt, undefined, batchDeleteOps);
      if (!await deleteRecord(state.receipts, receipt.id, batchDeleteOps)) return;
    }
    if (!await deleteRecord(state.customers, id, batchDeleteOps)) return;
    if (!await flushBatchDeletes(batchDeleteOps.collectServerOps)) return;
    // Unlink the customer from pages (a ghost id showed a deleted owner), only after the delete
    // stuck: a refused delete leaves the pages linked.
    // An old scalar customerId counts too (a merge reply installs it raw); the written array replaces it.
    for (const page of getLinkedPagesForCustomer(id)) {
      const linked = Array.isArray(page.customerIds) ? page.customerIds : [page.customerId];
      await updateRecord(state.pages, page.id, { customerIds: linked.filter(cid => String(cid ?? '').trim() !== String(id)) });
    }
    const deletedCount = linkedReceipts.length + linkedAds.length;
    showNotification(
      isAr ? 'تم الحذف' : 'Deleted',
      isAr
        ? `تم حذف العميل${deletedCount > 0 ? ` مع ${deletedCount} سجل مرتبط` : ''}`
        : `Customer deleted${deletedCount > 0 ? ` along with ${deletedCount} linked record(s)` : ''}`,
      'success'
    );
    render();
  }
}

async function deletePage(id, seen) {
  if (!currentUserHasPermission('pages', 'delete')) {
    showNotification(state.language === 'ar' ? 'تم رفض الوصول' : 'Access Denied', state.language === 'ar' ? 'لا يوجد صلاحية لحذف الصفحات' : 'You do not have permission to delete pages', 'error');
    return;
  }
  const isArPg = state.language === 'ar';
  let pageWarning = isArPg ? 'هل تريد حذف هذه الصفحة؟' : 'Delete this page?';
  // Ads keep the deleted page's id for history; a recreated page gets a NEW id and will not list
  // them, so say so before deleting.
  const pageAdsCount = state.ads.filter(a => a && !a._deleted && a.recordType !== 'receipt' && String(a.pageId || '') === String(id)).length;
  if (pageAdsCount > 0) {
    pageWarning += isArPg
      ? `\n\n⚠️ ${pageAdsCount} إعلان(ات) تابعة لهذه الصفحة. ستبقى الإعلانات وسجلها، لكن صفحة جديدة بنفس الاسم لن تشملها.`
      : `\n\n⚠️ ${pageAdsCount} ad(s) belong to this page. The ads and their history stay, but a NEW page with the same name will not include them.`;
  }
  if (seen !== pageWarning) return await appConfirm(pageWarning, 'delete') && deletePage(id, pageWarning);
  {
    if (!await deleteRecord(state.pages, id)) return;
    showNotification(state.language === 'ar' ? 'تم الحذف' : 'Deleted', state.language === 'ar' ? 'تم حذف الصفحة' : 'Page deleted', 'success');
    render();
  }
}

async function deleteReceipt(id, seen) {
  const receipt = state.receipts.find(r => r.id === id);
  if (!canActOnRecord('receipts', 'delete', receipt?.createdBy)) {
    showNotification(state.language === 'ar' ? 'تم رفض الوصول' : 'Access Denied', state.language === 'ar' ? 'لا يوجد صلاحية لحذف الوصولات' : 'You do not have permission to delete this receipt', 'error');
    return;
  }
  const serialNo = receipt?.serialNumber || receipt?.tempReceiptNo || receipt?.finalReceiptNo || id.slice(0, 8);
  const amountUSD = fmtUsd(receipt?.amountUSD);
  const linkedAds = state.ads.filter(a =>
    (a.receiptId === id || a.linkedDeliveryReceiptId === id || a.fundingReceiptId === id ||
     (Array.isArray(a.receiptAllocations) && a.receiptAllocations.some(alloc => alloc.receiptId === id)) ||
     (Array.isArray(a.dueAllocations) && a.dueAllocations.some(alloc => alloc.receiptId === id)))
    && !a._deleted
  );
  const isArDel = state.language === 'ar';
  // Transfer links both ways: deleting a transferred-in receipt gives the money back to its source,
  // and deleting a source removes the transferred-in receipts it made.
  const isTransferIn = String(receipt?.receiptType || '') === 'TRANSFER_IN';
  const transferSource = isTransferIn
    ? state.receipts.find(r => r && !r._deleted && String(r.id) === String(receipt.transferFromReceiptId || ''))
    : null;
  const outgoingTargets = (Array.isArray(receipt?.transfers) ? receipt.transfers : [])
    .map(t => state.receipts.find(r => r && !r._deleted && String(r.id) === String(t?.toReceiptId || '')))
    .filter(Boolean);
  // The local single-device cascade above cannot be replayed safely as server requests: block
  // linked server deletes before any receipt or allocation changes.
  if (isServerModeEnabled() && (linkedAds.length > 0 || transferSource || outgoingTargets.length > 0)) {
    showNotification(
      state.language === 'ar' ? 'لا يمكن حذف الوصل' : 'Cannot Delete Receipt',
      state.language === 'ar'
        ? 'هذا الوصل مرتبط بتمويل أو تحويل. حرر هذه الارتباطات أولاً لحماية الرصيد.'
        : 'This receipt is linked to ad funding or a transfer. Release those links first; the server will not perform a partial money cleanup.',
      'warning'
    );
    return;
  }
  let warning = isArDel
    ? `هل أنت متأكد من حذف الوصل رقم ${serialNo} (${amountUSD})؟`
    : `Are you sure you want to delete receipt #${serialNo} (${amountUSD})?`;
  if (linkedAds.length > 0) {
    warning += isArDel
      ? `\n\n⚠️ تحذير: ${linkedAds.length} إعلان(ات) ممولة من هذا الوصل. سيتم تنظيف ارتباطات التمويل الخاصة بها.`
      : `\n\n⚠️ WARNING: ${linkedAds.length} ad(s) are funded by this receipt. Their allocation references will be cleaned up.`;
  }
  if (transferSource) {
    const srcLabel = transferSource.serialNumber || transferSource.id.slice(0, 8);
    warning += isArDel
      ? `\n\n↩️ هذا وصل محوَّل — سيعود مبلغه (${amountUSD}) إلى الوصل الأصلي رقم ${srcLabel}.`
      : `\n\n↩️ This is a transferred-in receipt — its ${amountUSD} will return to source receipt #${srcLabel}.`;
  }
  if (outgoingTargets.length > 0) {
    warning += isArDel
      ? `\n\n⚠️ هذا الوصل حوَّل أموالاً إلى ${outgoingTargets.length} وصل(ات) لعملاء آخرين — سيتم حذفها أيضاً لأن مصدر أموالها سيختفي.`
      : `\n\n⚠️ This receipt transferred money to ${outgoingTargets.length} receipt(s) of other customers — those will be deleted too, because their money's source is being removed.`;
  }
  if (seen !== warning) return await appConfirm(warning, 'delete') && deleteReceipt(id, warning);
  {
    // Clean every record referencing this receipt (as deleteCustomer), the transfer undo first
    // (it reads spent amounts); one all-or-nothing server batch.
    const batchDeleteOps = { collectServerOps: [] };
    const returnedTo = await undoTransferIntoReceipt(receipt);
    await cleanupAdFundingLinks(id);
    const cascadeCount = await cascadeDeleteOutgoingTransfers(receipt, undefined, batchDeleteOps);
    if (!await deleteRecord(state.receipts, id, batchDeleteOps)) return;
    if (!await flushBatchDeletes(batchDeleteOps.collectServerOps)) return;
    let detail = isArDel ? 'تم حذف الوصل' : 'Receipt deleted';
    if (linkedAds.length > 0) detail += isArDel ? ` (تم تنظيف ${linkedAds.length} ارتباط تمويل)` : ` (${linkedAds.length} ad allocation(s) cleaned up)`;
    if (returnedTo) detail += isArDel ? ` — عاد ${amountUSD} إلى الوصل رقم ${returnedTo.serialNumber || returnedTo.id.slice(0, 8)}` : ` — ${amountUSD} returned to receipt #${returnedTo.serialNumber || returnedTo.id.slice(0, 8)}`;
    if (cascadeCount > 0) detail += isArDel ? ` — تم حذف ${cascadeCount} وصل محوَّل مرتبط` : ` — ${cascadeCount} linked transferred-in receipt(s) deleted`;
    showNotification(isArDel ? 'تم الحذف' : 'Deleted', detail, 'success');
    render();
  }
}

async function deleteAd(id, seen) {
  const ad = state.ads.find(a => a.id === id);
  const isAr = state.language === 'ar';
  if (!canActOnRecord('ads', 'delete', ad?.creatorId)) {
    showNotification(isAr ? 'تم رفض الوصول' : 'Access Denied', isAr ? 'لا يوجد صلاحية لحذف الإعلانات' : 'You do not have permission to delete this ad', 'error');
    return;
  }
  // The server refuses this (409): a company expense keeps its ad. Cents, as the server compares.
  if (ad && Math.round(getAdCompanyCoveredUSD(ad) * 100) > 0) {
    showNotification(isAr ? 'لا يمكن الحذف' : 'Cannot delete', _serverRefusalText('An ad paid from company funds cannot be deleted'), 'warning');
    return;
  }
  const customer = state.customers.find(c => c.id === ad?.customerId);
  const customerName = customer?.name || 'Unknown';
  const amountUSD = fmtUsd(ad?.amountUSD);
  // Say where the money goes: a deleted ad's allocations stop counting, so its funded amount is free again.
  const fundedUSD = Array.isArray(ad?.receiptAllocations)
    ? Math.round(ad.receiptAllocations.reduce((s, a) => s + (parseFloat(a?.amountUSD) || 0), 0) * 100) / 100
    : 0;
  let warning = isAr
    ? `هل أنت متأكد من حذف هذا الإعلان؟\n\nالعميل: ${customerName}\nالمبلغ: ${amountUSD}`
    : `Are you sure you want to delete this ad?\n\nCustomer: ${customerName}\nAmount: ${amountUSD}`;
  if (fundedUSD > 0) {
    warning += isAr
      ? `\n\n↩️ سيعود ${fmtUsd(fundedUSD)} إلى رصيد وصل(وصولات) التمويل.`
      : `\n\n↩️ ${fmtUsd(fundedUSD)} will return to the funding receipt(s) balance.`;
  }
  // Unpaid In-Shop: the server takes this ad's debt off the open receipt at once (due rows, else the legacy mirror).
  if (ad?.paymentStatus === 'not_paid' && ad.collectionMethod === 'in_shop' && ad.receiptId) {
    const rows = (Array.isArray(ad.dueAllocations) ? ad.dueAllocations : []).filter(r => r?.receiptId === ad.receiptId);
    const dueUSD = rows.length ? _relinkPoolSum(rows) : Number(ad.dueAmountToUseUSD) || 0;
    if (Math.round(dueUSD * 100) > 0) warning += isAr
      ? `\n\n↩️ سيُزال دين هذا الإعلان غير المدفوع (حتى ${fmtUsd(dueUSD)}) من وصل العميل المفتوح.`
      : `\n\n↩️ This ad's unpaid debt (up to ${fmtUsd(dueUSD)}) will be removed from the customer's open receipt.`;
  }
  warning += isAr
    ? `\n\n⚠️ لا يمكن التراجع عن هذا الإجراء!`
    : `\n\n⚠️ This action cannot be undone!`;
  if (seen !== warning) return await appConfirm(warning, 'delete') && deleteAd(id, warning);
  {
    if (!await deleteRecord(state.ads, id)) return;
    if (isServerModeEnabled() && typeof serverLiveSyncTick === 'function') serverLiveSyncTick().catch(() => {});  // the shrunken receipt arrives now
    showNotification(isAr ? 'تم الحذف' : 'Deleted', isAr ? 'تم حذف الإعلان' : 'Ad deleted', 'success');
    render();
  }
}

// Stop Ad - Enter spent amount and return remaining to receipts/customer
