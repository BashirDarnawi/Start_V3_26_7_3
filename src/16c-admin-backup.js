// ADMIN BACKUP TOOLS (lazy, admin-tools.js): the data report export, the full server backup and the
// integrity check. Admin-only and used from Settings, so they left the startup bundle; the stubs with
// the old names (src/16-actions-io.js) load this bundle and call the *Now functions here.

async function exportDataNow() {
  const isAr = state.language === 'ar';
  // Local mode exports its whole workspace. Server mode exports only the loaded records (maybe stale or
  // permission-scoped); the online restore cannot write users, wallet ledger, subscriptions or audit history.
  if (!isCurrentUserAdmin()) {
    showNotification(
      state.language === 'ar' ? 'تم رفض الوصول' : 'Access Denied',
      state.language === 'ar' ? 'تصدير النسخة الاحتياطية الكاملة للمدير فقط' : 'Full backup export is Admin only',
      'error'
    );
    return;
  }
  const serverPartialSnapshot = isServerModeEnabled();
  if (serverPartialSnapshot) {
    const proceed = await appConfirm(
      state.language === 'ar'
        ? 'هذا تقرير جزئي من البيانات المحمّلة حالياً، وليس نسخة خادم قابلة للاستعادة. قد يكون قديماً أو ناقصاً، وتم حذف بيانات نظام الملابس للحفاظ على سلامة المخزون. استيراد ملفات الخادم معطّل ويتطلب صيانة خارج التطبيق. هل تريد المتابعة؟'
        : 'This is a PARTIAL report of data currently loaded on this device, not a restorable full-server backup. It may be stale or incomplete. The clothes domain is omitted to protect inventory integrity. Server-file import is disabled and requires an offline maintenance workflow. Continue?'
    );
    if (!proceed) return;
  }
  // Create secure export (no plaintext secrets)
  const exportState = JSON.parse(JSON.stringify(state));

  // Remove sensitive data from export
  if (exportState.users) {
    exportState.users = exportState.users.map(u => {
      const copy = { ...u };
      // Never export plaintext passwords (hashed credentials are OK for restore)
      delete copy.password;
      return copy;
    });
  }
  // Wallet/subscriptions are safe to export (no secrets), but keep the structure explicit
  if (!Array.isArray(exportState.walletTransactions)) exportState.walletTransactions = [];
  if (!Array.isArray(exportState.serviceSubscriptions)) exportState.serviceSubscriptions = [];
  if (exportState.cloudConfig) {
    exportState.cloudConfig = {
      ...exportState.cloudConfig,
      apiKey: undefined // Don't export API keys
    };
  }

  // Safety: export VISIBLE records only (do not export deleted/archived items).
  // This prevents "ghost" records from reappearing after restore.
  const countVisible = (arr) => (Array.isArray(arr) ? arr.filter(r => r && typeof r === 'object' && !r._deleted).length : 0);
  const countDeleted = (arr) => (Array.isArray(arr) ? arr.filter(r => r && typeof r === 'object' && !!r._deleted).length : 0);
  const filterVisible = (arr) => (Array.isArray(arr) ? arr.filter(r => r && typeof r === 'object' && !r._deleted) : []);

  const counts = {
    ads: { visible: countVisible(exportState.ads), deleted: countDeleted(exportState.ads) },
    receipts: { visible: countVisible(exportState.receipts), deleted: countDeleted(exportState.receipts) },
    customers: { visible: countVisible(exportState.customers), deleted: countDeleted(exportState.customers) },
    pages: { visible: countVisible(exportState.pages), deleted: countDeleted(exportState.pages) },
    users: { visible: countVisible(exportState.users), deleted: countDeleted(exportState.users) },
    exchangeRateHistory: { visible: countVisible(exportState.exchangeRateHistory), deleted: countDeleted(exportState.exchangeRateHistory) },
    logs: { visible: countVisible(exportState.logs), deleted: countDeleted(exportState.logs) },
    walletTransactions: { visible: countVisible(exportState.walletTransactions), deleted: countDeleted(exportState.walletTransactions) },
    serviceSubscriptions: { visible: countVisible(exportState.serviceSubscriptions), deleted: countDeleted(exportState.serviceSubscriptions) },
    clothesProducts: { visible: countVisible(exportState.clothesProducts), deleted: countDeleted(exportState.clothesProducts) },
    clothesShipments: { visible: countVisible(exportState.clothesShipments), deleted: countDeleted(exportState.clothesShipments) },
    clothesOrders: { visible: countVisible(exportState.clothesOrders), deleted: countDeleted(exportState.clothesOrders) },
    clothesSettings: { visible: countVisible(exportState.clothesSettings), deleted: countDeleted(exportState.clothesSettings) },
    adCampaignRequests: { visible: countVisible(exportState.adCampaignRequests), deleted: countDeleted(exportState.adCampaignRequests) }
  };

  exportState.ads = filterVisible(exportState.ads);
  exportState.receipts = filterVisible(exportState.receipts);
  exportState.customers = filterVisible(exportState.customers);
  exportState.pages = filterVisible(exportState.pages);
  exportState.users = filterVisible(exportState.users);
  exportState.exchangeRateHistory = filterVisible(exportState.exchangeRateHistory);
  exportState.logs = filterVisible(exportState.logs);
  if (Array.isArray(exportState.dollarPurchases)) exportState.dollarPurchases = filterVisible(exportState.dollarPurchases);
  exportState.walletTransactions = filterVisible(exportState.walletTransactions);
  exportState.serviceSubscriptions = filterVisible(exportState.serviceSubscriptions);
  exportState.clothesProducts = filterVisible(exportState.clothesProducts);
  exportState.clothesShipments = filterVisible(exportState.clothesShipments);
  exportState.clothesOrders = filterVisible(exportState.clothesOrders);
  exportState.clothesSettings = filterVisible(exportState.clothesSettings);
  exportState.adCampaignRequests = filterVisible(exportState.adCampaignRequests);
  if (serverPartialSnapshot) {
    // Orders, shipments and products are one inventory domain (clothesOrders is server-transaction controlled):
    // a partial export invites an unsafe restore, so server reports omit it all; local backups are unchanged.
    delete exportState.clothesProducts;
    delete exportState.clothesShipments;
    delete exportState.clothesOrders;
    delete exportState.clothesSettings;
    // Campaign review state is also server-controlled. A browser only has the
    // permission-scoped rows loaded for the signed-in user, so including it in
    // a server report could be mistaken for a complete, restorable snapshot.
    delete exportState.adCampaignRequests;
  }
  
  // Add export metadata
  const checksum = DataIntegrity.calculateChecksum(exportState);
  exportState._exportMetadata = {
    exportedAt: new Date().toISOString(),
    version: '3.0.1',
    source: isServerModeEnabled() ? 'server' : 'local',
    backupScope: serverPartialSnapshot ? 'client-cache-partial' : 'full-local',
    authoritative: !serverPartialSnapshot,
    restorableCollections: serverPartialSnapshot
      ? []
      : ['customers', 'pages', 'ads', 'receipts', 'exchangeRateHistory', 'clothesProducts', 'clothesShipments', 'clothesOrders', 'clothesSettings', 'adCampaignRequests'],
    nonRestorableCollections: serverPartialSnapshot
      ? ['customers', 'pages', 'ads', 'receipts', 'exchangeRateHistory', 'users', 'walletTransactions', 'serviceSubscriptions', 'logs', 'clothesProducts', 'clothesShipments', 'clothesOrders', 'clothesSettings', 'adCampaignRequests']
      : [],
    visibleOnly: true,
    counts,
    checksum
  };
  
  const dataStr = JSON.stringify(exportState);  // compact: photos are inline, a pretty-printed file can outgrow the import cap
  // Still handed over, never called a backup: the import refuses a file this large.
  const backupTooLargeToRestore = (typeof Blob === 'function' ? new Blob([dataStr]).size : dataStr.length) > LOCAL_BACKUP_MAX_BYTES;
  if (backupTooLargeToRestore) {
    showNotification(isAr ? 'النسخة كبيرة جداً' : 'Backup too large', isAr ? 'الملف أكبر من الحد الذي يقبله الاستيراد. قلّل الصور أو استخدم نسخة الخادم.' : 'This file is bigger than the import limit. Reduce photos or use the server backup.', 'warning');
  }

  // In-app browsers and the packaged app cannot download blobs AT ALL: warn BEFORE trying, keep the
  // local auto-backup, offer the clipboard, and never claim success or silence the reminder here.
  if (cannotPrintOrDownload()) {
    createAutoBackup(STORAGE_CONFIG.AUTO_BACKUP_INTERVAL);
    const isAr = state.language === 'ar';
    const wantsCopy = typeof copyTextToClipboard === 'function' && await appConfirm(
      `${inAppLimitationText('download')}\n\n${isAr ? 'هل تريد نسخ النسخة الاحتياطية إلى الحافظة بدلاً من ذلك؟' : 'Copy the backup to the clipboard instead?'}`
    );
    if (wantsCopy) {
      copyTextToClipboard(dataStr).then((ok) => {
        showNotification(
          ok ? (isAr ? 'تم النسخ' : 'Copied') : (isAr ? 'فشل النسخ' : 'Copy failed'),
          ok
            ? (isAr ? 'تم نسخ النسخة الاحتياطية إلى الحافظة — الصقها في ملف واحفظها في مكان آمن.' : 'Backup copied to the clipboard — paste it into a file and keep it somewhere safe.')
            : (isAr ? 'تعذّر النسخ إلى الحافظة. افتح الصفحة في متصفحك الحقيقي لتنزيل الملف.' : 'Could not copy to the clipboard. Open this page in your real browser to download the file.'),
          ok ? 'success' : 'error'
        );
      });
    } else {
      notifyInAppBrowserLimitation('download');
    }
    addAuditLog('Export', 'system', 'Backup export not attempted: in-app browser cannot download files (clipboard offered)');
    return;
  }

  const dataBlob = new Blob([dataStr], { type: 'application/json' });
  const url = URL.createObjectURL(dataBlob);
  const link = document.createElement('a');
  link.href = url;
  link.download = `${serverPartialSnapshot ? 'albayan-server-partial-snapshot' : 'albayan-backup'}-${getTodayDateString()}.json`;
  // Append before click: Firefox for Android ignores clicks on detached anchors.
  document.body.appendChild(link);
  link.click();
  // iOS Safari fetches a blob: URL for an <a download> asynchronously, AFTER
  // the click task returns; revoking in the same tick silently cancels the
  // download. Keep the click synchronous (user gesture) but defer the cleanup.
  setTimeout(() => {
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  }, 2000);
  
  // Refresh the rolling auto-backup only once it is a day old (not a full copy per export)
  createAutoBackup(STORAGE_CONFIG.AUTO_BACKUP_INTERVAL);

  // Silences the local-mode "export a backup" durability reminder for 5 days
  // (see maybeShowLocalDataDurabilityReminder in 17-init.js).
  if (!serverPartialSnapshot && !backupTooLargeToRestore && typeof albayanNoteBackupExported === 'function') {
    albayanNoteBackupExported();
  }

  if (backupTooLargeToRestore && !serverPartialSnapshot) {
    addAuditLog('Export', 'system', 'Local data exported, but the file is above the import limit and cannot be restored');
    showNotification(
      state.language === 'ar' ? 'تم التصدير، لكنه ليس نسخة احتياطية' : 'Exported, but not a usable backup',
      state.language === 'ar' ? 'الملف أكبر من 200 ميغابايت ولن يقبله الاستيراد. قلّل الصور ثم صدّر مرة أخرى.' : 'The file is over 200MB and the import will refuse it. Reduce photos, then export again.',
      'warning'
    );
    return;
  }
  addAuditLog('Export', 'system', serverPartialSnapshot ? 'Partial client snapshot exported' : 'Local backup exported successfully');
  showNotification(
    state.language === 'ar' ? 'تم التصدير' : 'Exported',
    serverPartialSnapshot
      ? (state.language === 'ar' ? 'تم تصدير تقرير جزئي غير قابل للاستعادة. تم حذف بيانات الملابس، واستيراد الخادم يتطلب صيانة خارج التطبيق.' : 'Non-restorable partial report exported. Clothes data is omitted; server restore requires an offline maintenance workflow.')
      : (state.language === 'ar' ? 'تم تصدير النسخة المحلية بنجاح' : 'Local backup exported successfully'),
    serverPartialSnapshot ? 'warning' : 'success'
  );
}

let _dataIntegrityAuditInFlight = false;

// The owner's own complete copy: every server row, media included, streamed
// straight to disk. Deliberately a plain navigation, not an apiFetch: the
// request timeout would abort a several-hundred-MB download.
async function downloadFullServerBackupNow(button = null) {
  const isAr = state.language === 'ar';
  if (!isCurrentUserAdmin()) {
    showNotification(isAr ? 'غير مسموح' : 'Not Allowed', isAr ? 'النسخة الكاملة للمدير فقط.' : 'Only an administrator can download the full backup.', 'error');
    return;
  }
  if (!isServerModeEnabled()) {
    showNotification(isAr ? 'يتطلب الخادم' : 'Server required', isAr ? 'النسخة الكاملة تأتي من الخادم.' : 'The full backup comes from the server.', 'error');
    return;
  }
  // Packaged app buffers whole responses in memory, and FB/IG webviews cannot
  // download at all — both would fail confusingly on a huge file.
  if (cannotPrintOrDownload()) {
    if (typeof notifyInAppBrowserLimitation === 'function') notifyInAppBrowserLimitation('download');
    else showNotification(isAr ? 'افتح في المتصفح' : 'Open in a browser', isAr ? 'نزّل النسخة الكاملة من متصفح على الكمبيوتر.' : 'Download the full backup from a browser on a computer.', 'warning');
    return;
  }
  if (button) { button.disabled = true; button.setAttribute('aria-busy', 'true'); }
  try {
    const estimate = await apiFullBackupEstimate();
    const mb = Math.max(1, Math.round(Number(estimate?.approxDownloadBytes || 0) / (1024 * 1024)));
    const records = Number(estimate?.records || 0);
    const ok = await appConfirm(isAr
      ? `تنزيل نسخة كاملة؟\n\n${records} سجل، بحجم تقريبي ${mb} ميجابايت.\n\nالملف يحتوي أسماء العملاء وأرقامهم وصور الوصولات بدون تشفير — احفظه في مكان آمن ولا ترسله في محادثة.`
      : `Download the full backup?\n\n${records} records, roughly ${mb} MB.\n\nThe file contains customer names, phone numbers and receipt photos in the clear — keep it somewhere safe and do not send it in a chat.`);
    if (!ok) return;
    const link = document.createElement('a');
    link.href = `${getServerBaseUrl()}/api/admin/backup/full`;
    // Both attributes matter: an ERROR reply (rate limit, another backup
    // already running) is JSON with no attachment header, and without these
    // the browser would navigate the running app away and lose its state.
    link.download = 'albayan-full-backup.ndjson.gz';
    link.target = '_blank';
    link.rel = 'noopener';
    link.style.display = 'none';
    document.body.appendChild(link);
    link.click();
    setTimeout(() => { try { link.remove(); } catch (_) {} }, 60000);
    showNotification(
      isAr ? 'بدأ التنزيل' : 'Download started',
      isAr ? `قد يستغرق عدة دقائق (~${mb} ميجابايت). بدء التنزيل لا يعني اكتمال النسخة. احتفظ بالنسخة السابقة حتى يتم التحقق من الملف الجديد؛ إذا انقطع التنزيل فتجاهله وأعد المحاولة.` : `This can take several minutes (~${mb} MB). Starting is not proof of a complete backup. Keep your previous backup until the new file is checked; discard interrupted downloads and retry.`,
      'info'
    );
    addAuditLog('backup', 'full-backup', 'Requested a full server backup download', { resourceType: 'backup' });
  } catch (error) {
    const detail = (error?.payload && error.payload.detail) ? error.payload.detail : (error?.message || '');
    showNotification(isAr ? 'تعذر بدء النسخة' : 'Could not start the backup', String(detail) || (isAr ? 'حاول مرة أخرى.' : 'Please try again.'), 'error');
  } finally {
    if (button) { button.disabled = false; button.removeAttribute('aria-busy'); }
  }
}

async function runDataIntegrityAuditNow() {
  const isAr = state.language === 'ar';
  if (!isCurrentUserAdmin()) {
    showNotification(isAr ? 'غير مسموح' : 'Not Allowed', isAr ? 'هذا الفحص للمدير فقط.' : 'Only an administrator can run this check.', 'error');
    return;
  }
  if (!isServerModeEnabled()) {
    showNotification(isAr ? 'وضع محلي' : 'Local Mode', isAr ? 'فحص الخادم متاح عند الاتصال بالخادم.' : 'The server audit is available in server mode.', 'info');
    return;
  }
  if (_dataIntegrityAuditInFlight) return;
  _dataIntegrityAuditInFlight = true;
  showNotification(isAr ? 'جارٍ الفحص' : 'Checking', isAr ? 'يتم فحص الروابط والتكرار بدون تغيير البيانات.' : 'Checking links and duplicates without changing data.', 'info');
  try {
    const response = await apiFetch('/api/admin/data-integrity', {}, { timeoutMs: 120000 });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(payload?.detail || `Request failed (${response.status})`);
    state.activeModal = 'data-integrity';
    state.modalData = { ...payload, id: 'report' };
    updateUrlParams({ modal: 'data-integrity', id: 'report' });
    renderModal();
  } catch (error) {
    showNotification(isAr ? 'فشل الفحص' : 'Check Failed', error?.message || (isAr ? 'تعذر فحص البيانات.' : 'Could not check the data.'), 'error');
  } finally {
    _dataIntegrityAuditInFlight = false;
  }
}
