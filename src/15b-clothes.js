// ==========================================
// CLOTHES SYSTEM (نظام الملابس)
// Smart Systems child #4 — warehouse stock, incoming shipments
// from abroad, and customer orders (buy in USD, sell in LYD).
// Admin-only for now (registered in PLATFORM_ADMIN_ONLY_VIEWS).
// Collections: state.clothesProducts / clothesShipments / clothesOrders.
// ==========================================

// Active tab: 'dashboard' | 'products' | 'shipments' | 'orders'
let _clothesActiveTab = 'dashboard';

const CLOTHES_TABS = [
  { id: 'dashboard', icon: 'layout-dashboard', label: 'Dashboard', labelAr: 'نظرة عامة' },
  { id: 'products', icon: 'shirt', label: 'Products', labelAr: 'البضاعة' },
  { id: 'shipments', icon: 'plane', label: 'Shipments', labelAr: 'الشحنات القادمة' },
  { id: 'orders', icon: 'shopping-bag', label: 'Orders', labelAr: 'طلبات الزبائن' }
];

// A variant's stock is "low" at or below this count (and "out" at 0)
const CLOTHES_LOW_STOCK_THRESHOLD = 2;
const CLOTHES_PRODUCTS_PAGE_SIZE = 30;

// Keep a failed/response-lost mutation's key stable. If the server committed
// but the phone lost the response, retrying with a new key can report a false
// conflict (or duplicate a create); replaying the same key returns the original
// atomic result instead.
const _clothesPendingOrderMutations = new Map();
// The open NEW product/shipment/order form's id (cleared when a form opens or closes): a re-press
// after a lost answer meets its own committed row (409), never a second record or a second stock take.
let _clothesDraftId = '';

// draftId: a create's pinned order id. A changed re-press mints only a new key, so the server
// answers 409 for the committed first Save; an unchanged one replays the same key as before.
function getClothesOrderMutationAttempt(action, orderId, expectedLastModified, operationData, draftId = '') {
  const act = String(action || '');
  const id = String(orderId || '');
  const slot = act === 'create' ? 'create' : `${act}:${id}`;
  // A create is tied to ITS form (draftId): an attempt left by a lost answer was reused by the next
  // identical sale in a new form, which then "succeeded" with no second order and no stock taken.
  const fingerprint = JSON.stringify({ act, id, form: act === 'create' ? String(draftId || '') : '', expectedLastModified: expectedLastModified ?? null, operationData });
  const prior = _clothesPendingOrderMutations.get(slot);
  if (prior?.fingerprint === fingerprint) return prior;
  const attempt = {
    slot,
    fingerprint,
    orderId: id || String(draftId || '') || Security.generateSecureId('clothes_order'),
    idempotencyKey: ensureOperationIdempotencyKey('', `clothes-${act || 'order'}`)
  };
  _clothesPendingOrderMutations.set(slot, attempt);
  return attempt;
}

function completeClothesOrderMutationAttempt(attempt) {
  if (attempt && _clothesPendingOrderMutations.get(attempt.slot) === attempt) {
    _clothesPendingOrderMutations.delete(attempt.slot);
  }
}

function getClothesOrderExpectedLastModified(order) {
  const value = Number(order?._lastModified);
  if (!Number.isSafeInteger(value) || value < 0) throw new Error('This order is missing its server version. Refresh and try again.');
  return value;
}

function applyClothesOrderMutationResponse(response) {
  const orderEntity = response?.order;
  const productEntities = Array.isArray(response?.updatedProducts) ? response.updatedProducts : [];
  if (!orderEntity?.data) throw new Error('Invalid clothes order response');
  const upsert = (collectionName, entity) => {
    const saved = Security.sanitizeObject(entity?.data || {});
    if (!saved.id || !Security.isValidRecordId(saved.id)) throw new Error('Invalid clothes order response');
    if (!Array.isArray(state[collectionName])) state[collectionName] = [];
    const array = state[collectionName];
    const index = array.findIndex(row => row && String(row.id) === String(saved.id));
    if (index === -1) array.unshift(saved);
    else array[index] = saved;
    clearCollectionCorruption(collectionName);
    markCollectionDirty(collectionName);
    return saved;
  };
  for (const product of productEntities) upsert('clothesProducts', product);
  const savedOrder = upsert('clothesOrders', orderEntity);
  saveState();
  RenderQueue.schedule('clothesOrderMutation');
  return savedOrder;
}

// Stamps are stored as UTC ISO strings; the calendar day people see must be
// the local one (Libya is UTC+2, so 00:30 used to display as "yesterday").
function clothesLocalDate(value) {
  if (!value) return '';
  if (/^\d{4}-\d{2}-\d{2}$/.test(String(value))) return String(value);
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return String(value).split('T')[0] || '';
  const pad = number => String(number).padStart(2, '0');
  return `${parsed.getFullYear()}-${pad(parsed.getMonth() + 1)}-${pad(parsed.getDate())}`;
}

function applyClothesShipmentMutationResponse(response) {
  const shipmentEntity = response?.shipment;
  const productEntities = Array.isArray(response?.updatedProducts) ? response.updatedProducts : [];
  if (!shipmentEntity?.data) throw new Error('Invalid clothes shipment response');
  const upsert = (collectionName, entity) => {
    const saved = Security.sanitizeObject(entity?.data || {});
    if (!saved.id || !Security.isValidRecordId(saved.id)) throw new Error('Invalid clothes shipment response');
    if (!Array.isArray(state[collectionName])) state[collectionName] = [];
    const array = state[collectionName];
    const index = array.findIndex(row => row && String(row.id) === String(saved.id));
    if (index === -1) array.unshift(saved);
    else array[index] = saved;
    clearCollectionCorruption(collectionName);
    markCollectionDirty(collectionName);
    return saved;
  };
  for (const product of productEntities) upsert('clothesProducts', product);
  const savedShipment = upsert('clothesShipments', shipmentEntity);
  saveState();
  RenderQueue.schedule('clothesShipmentMutation');
  return savedShipment;
}

// The server's Clothes refusals are English and some carry internal product
// ids: say the known ones in the user's language, naming the product. Product,
// shipment and order saves through addRecord/updateRecord/deleteRecord read
// this map too (_collectionRefusalText). Any other text is still shown as sent.
const CLOTHES_SERVER_TEXTS = [
  [/^Insufficient stock for (\S+): (\d+) available, (\d+) requested/,
    'المخزون غير كافٍ لـ $P: المتاح $2 والمطلوب $3.', 'Not enough stock for $P: $2 available, $3 requested.'],
  [/^Cannot un-receive (\S+): (\d+) available, (\d+) required/,
    'لا يمكن إرجاع الشحنة: المتبقي من $P في المخزون $2 والمطلوب خصمه $3. ألغِ/أرجِع الطلبات التي باعت قطعها أولاً.',
    'Cannot un-receive: only $2 of $P are left in stock and $3 must be removed. Cancel/return the orders that sold its pieces first.'],
  [/^Cannot un-receive missing product variant: (\S+)/,
    'لا يمكن إرجاع الشحنة: أحد ألوان/مقاسات $P لم يعد موجوداً في المخزون.', 'Cannot un-receive: a color/size of $P no longer exists in stock.'],
  [/^Product variant is unavailable: (\S+)/,
    'اللون/المقاس المختار غير موجود في مخزون $P. استلم شحنة له أولاً أو اختر لوناً ومقاساً آخر.',
    'The chosen color/size is not in stock for $P. Receive a shipment for it first, or choose another color/size.'],
  [/^(?:Product not found|Shipment product is missing): (\S+)/, 'لم يعد $P موجوداً (محذوف). أزله من القائمة ثم أعد المحاولة.', '$P no longer exists (deleted). Remove it from the list, then try again.'],
  [/^Invalid stock quantity: (\S+)/, 'كمية المخزون المسجّلة لـ $P غير صالحة. عدّل المنتج وصحّح الكمية.', 'The stored stock of $P is invalid. Edit the product and correct the quantity.'],
  [/^Conflict: \w+ has changed/, 'تم تغييره من جهاز آخر. راجع أحدث نسخة ثم أعد المحاولة.', 'It was changed on another device. Check the latest version, then try again.'],
  [/clothes_system subscription is required/, 'اشتراك نظام الملابس غير نشط أو انتهى. جدّد الاشتراك ثم أعد المحاولة.', 'Your Clothes System subscription is not active or has ended. Renew it, then try again.'],
  [/^Returned\/Canceled orders cannot be edited/, 'لا يمكن تعديل طلب مرتجع أو ملغى.', 'Cannot edit a Returned/Canceled order.'],
  [/^A received shipment cannot be edited/, 'لا يمكن تعديل شحنة مستلمة.', 'A received shipment cannot be edited.'],
  [/^A referenced product variant cannot be removed/,
    'هذا اللون/المقاس مستخدم في طلبات أو شحنات سابقة فلا يمكن حذفه أو تغيير اسمه؛ أضف لوناً/مقاساً جديداً بدلاً منه.',
    'This color/size is used by past orders or shipments, so it cannot be removed or renamed; add a new color/size instead.'],
  [/^A referenced product cannot be deleted/, 'هذا المنتج مستخدم في طلبات أو شحنات سابقة فلا يمكن حذفه.', 'This product is used by past orders or shipments, so it cannot be deleted.'],
  [/^amountPaidLYD cannot exceed the order total/, 'المبلغ المدفوع لا يمكن أن يتجاوز إجمالي الطلب.', 'The paid amount cannot exceed the order total.'],
  [/^(Order|Shipment|Product) not found/, 'هذا السجل محذوف أو غير موجود.', 'This $1 was deleted or does not exist.']
];

function clothesServerDetailText(detail) {
  const isAr = clothesIsAr();
  const text = String(detail || '').trim();
  for (const [pattern, ar, en] of CLOTHES_SERVER_TEXTS) {
    const m = text.match(pattern);
    if (!m) continue;
    const found = m[1] && (state.clothesProducts || []).find(p => p && p.id === m[1]);
    const product = found && found.name ? `"${found.name}"` : (isAr ? 'هذا المنتج' : 'this product');
    // One pass, so a "$" inside a product name is never read as a placeholder.
    let out = (isAr ? ar : en).replace(/\$(P|\d)/g, (_, key) => (key === 'P' ? product : String(m[key] || '').toLowerCase()));
    // The iPhone app sells nothing (inAppPurchasingHidden, 01-platform.js): it never says "renew it".
    if (typeof inAppPurchasingHidden === 'function' && inAppPurchasingHidden()) out = out.replace(/ (?:Renew it, then try again|جدّد الاشتراك ثم أعد المحاولة)\.$/, '');
    return out.charAt(0).toUpperCase() + out.slice(1);
  }
  return typeof _serverRefusalText === 'function' ? _serverRefusalText(text) : text;
}

// action: 'delete' for the delete buttons. A lost answer on a delete was told "What you entered is
// still in the form" (there is no form) and a refused delete was titled "Not Saved".
function showClothesShipmentMutationError(error, action = 'save') {
  const del = action === 'delete';
  // No answer: the change may have gone through, so say so instead of the engine's 'Load failed'.
  if (_isConnectionFailure(error)) return showNotification(..._serverRefusalToast(del ? 'delete' : 'save', 'clothesShipments', error), 'error');
  const isAr = clothesIsAr();
  const detail = clothesServerDetailText(Security.sanitizeInput(String(error?.message || ''), { maxLength: 240 }));
  showNotification(
    del ? (isAr ? 'تعذّر حذف الشحنة' : 'Shipment Not Deleted') : (isAr ? 'تعذّر حفظ الشحنة' : 'Shipment Not Saved'),
    detail || (isAr ? 'تحقق من الاتصال والمخزون ثم حاول مرة أخرى.' : 'Check your connection and stock, then try again.'),
    'error'
  );
}

function showClothesOrderMutationError(error, action = 'save') {
  const del = action === 'delete';
  if (_isConnectionFailure(error)) return showNotification(..._serverRefusalToast(del ? 'delete' : 'save', 'clothesOrders', error), 'error');
  const isAr = clothesIsAr();
  const detail = clothesServerDetailText(Security.sanitizeInput(String(error?.message || ''), { maxLength: 240 }));
  showNotification(
    del ? (isAr ? 'تعذّر حذف الطلب' : 'Order Not Deleted') : (isAr ? 'تعذّر حفظ الطلب' : 'Order Not Saved'),
    detail || (isAr ? 'تحقق من الاتصال والمخزون ثم حاول مرة أخرى.' : 'Check your connection and stock, then try again.'),
    'error'
  );
}

function setClothesTab(tabId) {
  if (!CLOTHES_TABS.some(tab => tab.id === tabId)) return;
  _clothesActiveTab = tabId;
  // Each tab is its own address: /clothes-system?tab=orders
  try { updateUrlParams({ tab: tabId }, true); } catch (_) {}
  render();
}

// Restore the active tab from ?tab= when the Clothes System is opened by URL.
function restoreClothesTabFromUrl() {
  try {
    const tab = getUrlParams().tab;
    if (tab && CLOTHES_TABS.some(t => t.id === tab)) _clothesActiveTab = tab;
  } catch (_) {}
}

// ------------------------------------------
// Shared helpers
// ------------------------------------------

function clothesIsAr() {
  return state.language === 'ar';
}

function clothesFmtUSD(n) {
  const v = Math.round((Number(n) || 0) * 100) / 100;
  return fmtUsd(v);
}

function clothesFmtLYD(n) {
  const v = Math.round((Number(n) || 0) * 100) / 100;
  return fmtLyd(v);
}

function clothesParseMoney(raw) {
  // Modal money inputs already run through sanitizeMoneyInput (ASCII digits,
  // one dot); this is the final defensive parse at save time. Text typed into
  // a prompt() never did: use clothesParsePromptMoney for that.
  const v = parseFloat(String(raw == null ? '' : raw).trim());
  if (!Number.isFinite(v) || v < 0) return 0;
  return Math.round(v * 100) / 100;
}

// An amount typed into a prompt(), read by the same rules as the Studio's
// studioParseAmount (15g): Arabic-Indic digits, the Arabic decimal point ٫,
// the Arabic comma ، and thousands sign ٬, invisible direction marks dropped;
// "1,500" is 1500 and "12,5" is 12.5. What could mean two amounts is refused,
// not guessed: more than 2 decimals, a space or any other character inside,
// and a comma beside a point unless the commas group thousands ("1.500,00").
// NaN means refused ("1,000" used to save as 1 and "١٥٠" as 0).
function clothesParsePromptMoney(raw) {
  let s = normalizeDigitsAscii(String(raw == null ? '' : raw))
    .replace(/[‎‏‪-‮⁦-⁩]/g, '').trim()
    .replace(/[٬،]/g, ',').replace(/٫/g, '.');
  if (s.includes(',')) {
    // Thousands never start with 0 (as in 15g): "0,500" is a comma decimal with three places, refused
    // as "0.500" is, not five hundred.
    if (/^[1-9]\d{0,2}(,\d{3})+(\.\d{0,2})?$/.test(s)) s = s.replace(/,/g, '');
    else if (/^\d+,\d{1,2}$/.test(s)) s = s.replace(',', '.');
    else return NaN;
  }
  if (!/^(\d+\.?\d{0,2}|\.\d{1,2})$/.test(s)) return NaN;
  return Math.round(parseFloat(s) * 100) / 100;
}

function getClothesProductTotalQty(product) {
  const variants = Array.isArray(product?.variants) ? product.variants : [];
  return variants.reduce((sum, v) => sum + (Math.max(0, Math.floor(Number(v?.qty) || 0))), 0);
}

// Who may use the Clothes System: admins always; anyone else needs an active
// clothes_system subscription (the server additionally enforces per-record
// ownership through viewOwn/editOwn/deleteOwn permissions).
function clothesCanUse() {
  if (isCurrentUserAdmin()) return true;
  return hasSubscription('clothes_system');
}

// Multi-tenant isolation: subscribers (viewOwn) see ONLY their own records.
// Admin (platform owner) and staff granted the module's "view" (all) see
// everything, as the server sends them (get_collection can_view_all).
function _clothesScopeToOwner(records, module) {
  const visible = getVisibleRecords(records);
  if (isCurrentUserAdmin() || (module && can(module, 'view'))) return visible;
  const uid = state.currentUser?.id;
  return visible.filter(r => r && r.createdBy === uid);
}

function getVisibleClothesProducts() {
  return _clothesScopeToOwner(state.clothesProducts, 'clothesProducts');
}

// Personal settings: ONE record per user, strictly own for everyone
// (including admin — the platform owner's rate must not pick up a client's).
function getClothesSettingsRecord() {
  const uid = state.currentUser?.id;
  if (!uid) return null;
  return getVisibleRecords(state.clothesSettings).find(r => r && r.createdBy === uid) || null;
}

// The USD→LYD rate used for THIS user's profit math. Falls back to the app's
// global rate for admins; subscribers must set their own (0 = unset → the UI
// hides profit instead of showing wrong numbers).
function getClothesExchangeRate() {
  const own = Number(getClothesSettingsRecord()?.rateLYDperUSD) || 0;
  if (own > 0) return own;
  return isCurrentUserAdmin() ? (Number(state.defaultExchangeRate) || 0) : 0;
}

async function saveClothesExchangeRate() {
  if (!clothesCanUse()) return;
  const isAr = clothesIsAr();
  const value = clothesParseMoney(document.getElementById('clothes-rate-input')?.value);
  if (!(value > 0)) {
    showNotification(isAr ? 'تنبيه' : 'Validation', isAr ? 'أدخل سعر صرف أكبر من صفر (كم دينار يساوي الدولار).' : 'Enter a rate greater than zero (how many LYD one USD is worth).', 'error');
    return;
  }
  const existing = getClothesSettingsRecord();
  let saved = false;
  if (existing) {
    saved = await updateRecord(state.clothesSettings, existing.id, { rateLYDperUSD: value });
  } else {
    saved = await addRecord(state.clothesSettings, { rateLYDperUSD: value, createdAt: new Date().toISOString() });
  }
  if (!saved) return;
  showNotification(isAr ? 'تم الحفظ' : 'Saved', isAr ? `سعر الصرف الآن: ${value}` : `Exchange rate is now: ${value}`, 'success');
  render();
}

// ------------------------------------------
// Tab bar + view shell
// ------------------------------------------

function renderClothesTabBar() {
  const isAr = clothesIsAr();
  return `
    <div class="clothes-tab-bar clothes-own-nav grid grid-cols-2 sm:flex sm:flex-wrap gap-2 mb-8">
      ${CLOTHES_TABS.map(tab => {
        const active = _clothesActiveTab === tab.id;
        return `
          <button
            type="button"
            onclick="setClothesTab('${tab.id}')"
            class="flex min-w-0 items-center justify-center gap-2 px-3 sm:px-4 py-2.5 rounded-xl font-medium transition-all ${active
              ? 'bg-gradient-to-r from-rose-500 to-pink-500 text-white shadow-lg'
              : 'glass-panel text-slate-600 dark:text-slate-300 hover:text-rose-600 dark:hover:text-rose-400'}"
          >
            <i data-lucide="${tab.icon}" class="w-4 h-4"></i>
            <span>${isAr ? tab.labelAr : tab.label}</span>
          </button>
        `;
      }).join('')}
    </div>
  `;
}

// Shared placeholder for tabs not built yet (removed stage by stage)
function renderClothesComingSoonPanel(icon, title, titleAr, desc, descAr) {
  const isAr = clothesIsAr();
  return `
    <div class="glass-panel rounded-2xl p-12 text-center">
      <div class="w-20 h-20 mx-auto rounded-3xl bg-gradient-to-br from-rose-500 to-pink-500 flex items-center justify-center mb-6 shadow-2xl">
        <i data-lucide="${icon}" class="w-10 h-10 text-white"></i>
      </div>
      <h3 class="text-2xl font-bold text-slate-800 dark:text-white mb-2">${isAr ? titleAr : title}</h3>
      <p class="text-slate-500 dark:text-slate-400 max-w-xl mx-auto mb-6">${isAr ? descAr : desc}</p>
      <span class="inline-flex items-center gap-2 px-4 py-1.5 rounded-full text-xs font-bold uppercase bg-gradient-to-r from-amber-400 to-orange-500 text-white shadow-lg">
        <i data-lucide="hammer" class="w-3.5 h-3.5"></i>
        ${isAr ? 'يتم البناء الآن — المرحلة القادمة' : 'Under construction — next stage'}
      </span>
    </div>
  `;
}

// The dashboard's warehouse, shipment and order sums (the same records the tabs show).
function clothesDashboardSums() {
  const products = getVisibleClothesProducts();
  const shipments = getVisibleClothesShipments();
  const orders = getVisibleClothesOrders();

  // Warehouse: pieces + cost value + low-stock list
  let totalPieces = 0;
  let stockValueUSD = 0;
  const lowStock = [];
  for (const p of products) {
    const variants = Array.isArray(p.variants) ? p.variants : [];
    for (const v of variants) {
      const qty = Math.max(0, Math.floor(Number(v?.qty) || 0));
      totalPieces += qty;
      stockValueUSD += qty * (Number(p.costUSD) || 0);
      if (qty <= CLOTHES_LOW_STOCK_THRESHOLD) {
        lowStock.push({ name: p.name, color: v?.color, size: v?.size, qty });
      }
    }
  }
  stockValueUSD = Math.round(stockValueUSD * 100) / 100;

  // Shipments: money still on the way vs already brought in
  let inTransitUSD = 0, receivedUSD = 0;
  for (const s of shipments) {
    const t = getClothesShipmentTotals(s);
    if (s.status === 'Received') receivedUSD += t.totalUSD;
    else inTransitUSD += t.totalUSD;
  }
  inTransitUSD = Math.round(inTransitUSD * 100) / 100;
  receivedUSD = Math.round(receivedUSD * 100) / 100;

  // Orders: deliveries in motion + the money picture
  let outCount = 0, outValueLYD = 0, collectedLYD = 0, owedLYD = 0;
  for (const o of orders) {
    const t = getClothesOrderTotals(o);
    if (o.status === 'On the way') { outCount++; outValueLYD += t.totalLYD; }
    if (o.status !== 'Canceled' && o.status !== 'Returned') {
      collectedLYD += t.paidLYD;
      owedLYD += t.remainingLYD;
    }
  }
  outValueLYD = Math.round(outValueLYD * 100) / 100;
  collectedLYD = Math.round(collectedLYD * 100) / 100;
  owedLYD = Math.round(owedLYD * 100) / 100;
  return { products, shipments, orders, totalPieces, stockValueUSD, lowStock, inTransitUSD, receivedUSD, outCount, outValueLYD, collectedLYD, owedLYD };
}

// The Clothes System's door for the shared frame (docs/SMART_SYSTEMS.md, D36): its sections, for the
// platform's sidebar to list and to open by address (/clothes-system?tab=orders). Each one is
// [tab, icon, name, is it on screen]. None while the subscription gate is up.
function clothesFrameSections() {
  if (!isCurrentUserAdmin() && !hasSubscription('clothes_system')) return [];
  return CLOTHES_TABS.map(tab => [tab.id, tab.icon, clothesIsAr() ? tab.labelAr : tab.label, tab.id === _clothesActiveTab]);
}

// The Clothes System's door for the owner dashboard (docs/SMART_SYSTEMS.md, D36): how many items are
// low (and what "low" means), and what customers still owe. Both come from the dashboard sums above,
// so the two screens can never disagree. Nothing else is handed out.
function clothesOwnerSummary() {
  if (!clothesCanUse()) return null;
  const sums = clothesDashboardSums();
  return { lowStock: sums.lowStock.length, lowStockAt: CLOTHES_LOW_STOCK_THRESHOLD, owedLYD: sums.owedLYD };
}

function renderClothesDashboardTab() {
  const isAr = clothesIsAr();
  const { products, shipments, orders, totalPieces, stockValueUSD, lowStock, inTransitUSD, receivedUSD, outCount, outValueLYD, collectedLYD, owedLYD } = clothesDashboardSums();

  // Profit (needs the exchange rate; hidden gracefully when unset)
  const rate = getClothesExchangeRate();
  let profitAllLYD = 0, profitMonthLYD = 0, deliveredThisMonth = 0;
  const now = new Date();
  const monthKey = `${now.getFullYear()}-${now.getMonth()}`;
  if (rate > 0) {
    for (const o of orders) {
      if (o.status !== 'Delivered') continue;
      const p = getClothesOrderProfitLYD(o);
      if (p === null) continue;
      profitAllLYD += p;
      const d = o.deliveredAt ? new Date(o.deliveredAt) : null;
      if (d && `${d.getFullYear()}-${d.getMonth()}` === monthKey) {
        profitMonthLYD += p;
        deliveredThisMonth++;
      }
    }
    profitAllLYD = Math.round(profitAllLYD * 100) / 100;
    profitMonthLYD = Math.round(profitMonthLYD * 100) / 100;
  }

  const bigCard = (icon, label, value, sub, gradient) => `
    <div class="clothes-kpi-card glass-panel rounded-2xl p-5">
      <div class="clothes-kpi-layout flex items-center gap-3">
        <div class="w-12 h-12 rounded-xl bg-gradient-to-br ${gradient} flex items-center justify-center shadow-lg shrink-0">
          <i data-lucide="${icon}" class="w-6 h-6 text-white"></i>
        </div>
        <div class="min-w-0">
          <div class="text-xs text-slate-500 dark:text-slate-400">${label}</div>
          <div class="clothes-kpi-value text-xl font-bold text-slate-800 dark:text-white">${value}</div>
          ${sub ? `<div class="clothes-kpi-note text-xs text-slate-400 dark:text-slate-500">${sub}</div>` : ''}
        </div>
      </div>
    </div>
  `;

  const lowStockList = lowStock.slice(0, 10).map(item => {
    const variant = [item.color, item.size].map(x => String(x || '').trim()).filter(Boolean).join(' · ');
    const chip = item.qty === 0
      ? 'bg-red-100 text-red-700 dark:bg-red-900/30 dark:text-red-300'
      : 'bg-amber-100 text-amber-700 dark:bg-amber-900/30 dark:text-amber-300';
    return `
      <div class="flex items-center justify-between gap-3 py-2 border-b border-slate-100 dark:border-slate-800 last:border-0">
        <div class="min-w-0">
          <span class="font-medium text-slate-700 dark:text-slate-200">${Security.escapeHtml(String(item.name || ''))}</span>
          ${variant ? `<span class="text-slate-400 dark:text-slate-500 text-sm"> — ${Security.escapeHtml(variant)}</span>` : ''}
        </div>
        <span class="px-2.5 py-0.5 rounded-full text-xs font-bold whitespace-nowrap ${chip}">
          ${item.qty === 0 ? (isAr ? 'نفد' : 'Out') : (isAr ? `${item.qty} متبقي` : `${item.qty} left`)}
        </span>
      </div>
    `;
  }).join('');

  // First-time guide: shown until the system has any real data
  const isEmpty = products.length === 0 && shipments.length === 0 && orders.length === 0;
  const guideStep = (n, icon, title, desc, onclick, btnLabel) => `
    <div class="flex-1 glass-panel rounded-2xl p-5 text-center">
      <div class="w-10 h-10 mx-auto rounded-full bg-gradient-to-br from-rose-500 to-pink-500 text-white font-bold flex items-center justify-center mb-3 shadow-lg">${n}</div>
      <i data-lucide="${icon}" class="w-6 h-6 mx-auto text-rose-400 mb-2"></i>
      <h4 class="font-bold text-slate-800 dark:text-white mb-1">${title}</h4>
      <p class="text-xs text-slate-500 dark:text-slate-400 mb-3">${desc}</p>
      <button onclick="${onclick}" class="text-sm font-bold text-rose-600 hover:text-rose-700">${btnLabel} ←</button>
    </div>
  `;
  const firstRunGuide = !isEmpty ? '' : `
    <div class="glass-panel rounded-2xl p-6 mb-6">
      <h3 class="text-xl font-bold text-slate-800 dark:text-white mb-1 text-center">${isAr ? '👋 أهلاً بك! ثلاث خطوات وتبدأ' : '👋 Welcome! Three steps to get going'}</h3>
      <p class="text-sm text-slate-500 dark:text-slate-400 mb-5 text-center">${isAr ? 'هكذا يعمل النظام — من الشراء إلى البيع' : 'This is how the system works — from buying to selling'}</p>
      <div class="flex flex-col md:flex-row gap-4" dir="${isAr ? 'rtl' : 'ltr'}">
        ${guideStep(1, 'shirt', isAr ? 'أضف بضاعتك' : 'Add your products', isAr ? 'كل قطعة: الصورة والسعر والألوان والمقاسات.' : 'Each item: photo, prices, colors and sizes.', "setClothesTab('products'); showClothesProductModal();", isAr ? 'أضف منتجاً' : 'Add a product')}
        ${guideStep(2, 'plane', isAr ? 'سجّل شحناتك' : 'Record your shipments', isAr ? 'عند الاستلام تُضاف الكميات للمخزون تلقائياً.' : 'Receiving adds the quantities to stock automatically.', "setClothesTab('shipments'); showClothesShipmentModal();", isAr ? 'أضف شحنة' : 'Add a shipment')}
        ${guideStep(3, 'shopping-bag', isAr ? 'بِع لزبائنك' : 'Sell to your customers', isAr ? 'الطلب يخصم من المخزون ويتابع التوصيل والدفع.' : 'An order deducts stock and tracks delivery and payment.', "setClothesTab('orders'); showClothesOrderModal();", isAr ? 'أنشئ طلباً' : 'Create an order')}
      </div>
    </div>
  `;

  return `
    <div>
      ${firstRunGuide}
      <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4 mb-6">
        ${bigCard('warehouse', isAr ? 'قيمة المخزون (تكلفة)' : 'Stock value (cost)', clothesFmtUSD(stockValueUSD), isAr ? `${totalPieces} قطعة في المستودع` : `${totalPieces} pieces in the warehouse`, 'from-rose-500 to-pink-500')}
        ${bigCard('plane', isAr ? 'بضاعة في الطريق' : 'Goods on the way', clothesFmtUSD(inTransitUSD), isAr ? 'شحنات لم تُستلم بعد' : 'Shipments not yet received', 'from-blue-500 to-cyan-500')}
        ${bigCard('banknote', isAr ? 'إجمالي ما استوردته' : 'Total imported', clothesFmtUSD(receivedUSD), isAr ? 'الشحنات المستلمة (بضاعة + شحن)' : 'Received shipments (goods + shipping)', 'from-violet-500 to-fuchsia-500')}
        ${bigCard('truck', isAr ? 'طلبات في الطريق للزبائن' : 'Orders out for delivery', String(outCount), clothesFmtLYD(outValueLYD), 'from-amber-400 to-orange-500')}
        ${bigCard('circle-check', isAr ? 'المال المحصَّل' : 'Money collected', clothesFmtLYD(collectedLYD), isAr ? 'من الطلبات الفعّالة' : 'From active orders', 'from-emerald-500 to-green-500')}
        ${bigCard('alert-triangle', isAr ? 'متبقٍ عند الزبائن' : 'Still owed by customers', clothesFmtLYD(owedLYD), isAr ? 'مبالغ غير محصّلة' : 'Uncollected amounts', 'from-red-500 to-rose-500')}
        ${rate > 0
          ? bigCard('trending-up', isAr ? 'الربح التقديري (المُسلّم)' : 'Est. profit (delivered)', clothesFmtLYD(profitAllLYD), isAr ? `سعر الصرف: ${rate}` : `Exchange rate: ${rate}`, 'from-emerald-600 to-teal-500')
          : bigCard('trending-up', isAr ? 'الربح التقديري' : 'Est. profit', '—', isAr ? 'حدّد سعر صرفك في الأسفل أولاً' : 'Set your exchange rate below first', 'from-slate-400 to-slate-500')}
        ${rate > 0
          ? bigCard('calendar', isAr ? 'هذا الشهر' : 'This month', clothesFmtLYD(profitMonthLYD), isAr ? `${deliveredThisMonth} طلب مُسلّم` : `${deliveredThisMonth} delivered orders`, 'from-indigo-500 to-purple-500')
          : ''}
      </div>

      <div class="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <div class="glass-panel rounded-2xl p-5">
          <h3 class="font-bold text-slate-800 dark:text-white mb-3 flex items-center gap-2">
            <i data-lucide="alert-triangle" class="w-4 h-4 text-amber-500"></i>
            ${isAr ? 'مقاسات شارفت على النفاد' : 'Running low'}
          </h3>
          ${lowStock.length
            ? lowStockList + (lowStock.length > 10 ? `<p class="mt-2 text-xs text-slate-400">${isAr ? `+${lowStock.length - 10} أخرى` : `+${lowStock.length - 10} more`}</p>` : '')
            : `<p class="text-sm text-slate-400 dark:text-slate-500">${isAr ? 'كل المقاسات متوفرة بكمية كافية 🎉' : 'Everything is well stocked 🎉'}</p>`}
        </div>

        <div class="glass-panel rounded-2xl p-5">
          <h3 class="font-bold text-slate-800 dark:text-white mb-3 flex items-center gap-2">
            <i data-lucide="zap" class="w-4 h-4 text-rose-500"></i>
            ${isAr ? 'إجراءات سريعة' : 'Quick actions'}
          </h3>
          <div class="space-y-2">
            <button onclick="setClothesTab('products'); showClothesProductModal();" class="w-full flex items-center gap-2 px-4 py-2.5 rounded-xl glass-input hover:border-rose-400 font-medium text-slate-700 dark:text-slate-200">
              <i data-lucide="shirt" class="w-4 h-4 text-rose-500"></i>${isAr ? 'إضافة منتج' : 'Add a product'}
            </button>
            <button onclick="setClothesTab('shipments'); showClothesShipmentModal();" class="w-full flex items-center gap-2 px-4 py-2.5 rounded-xl glass-input hover:border-rose-400 font-medium text-slate-700 dark:text-slate-200">
              <i data-lucide="plane" class="w-4 h-4 text-blue-500"></i>${isAr ? 'إضافة شحنة' : 'Add a shipment'}
            </button>
            <button onclick="setClothesTab('orders'); showClothesOrderModal();" class="w-full flex items-center gap-2 px-4 py-2.5 rounded-xl glass-input hover:border-rose-400 font-medium text-slate-700 dark:text-slate-200">
              <i data-lucide="shopping-bag" class="w-4 h-4 text-emerald-500"></i>${isAr ? 'طلب جديد لزبون' : 'New customer order'}
            </button>
          </div>

          <h3 class="font-bold text-slate-800 dark:text-white mt-5 mb-2 flex items-center gap-2">
            <i data-lucide="banknote" class="w-4 h-4 text-emerald-500"></i>
            ${isAr ? 'سعر الصرف الخاص بك' : 'Your exchange rate'}
          </h3>
          <p class="text-xs text-slate-500 dark:text-slate-400 mb-2">
            ${isAr ? 'كم ديناراً يساوي الدولار الواحد — يُستخدم لحساب أرباحك أنت فقط.' : 'How many LYD one USD is worth — used only for YOUR profit numbers.'}
          </p>
          <div style="display:grid;grid-template-columns:minmax(0,1fr) auto;gap:0.5rem;align-items:center;">
            <input type="text" inputmode="decimal" id="clothes-rate-input" value="${rate > 0 ? rate : ''}" oninput="sanitizeMoneyInput(this)" placeholder="${isAr ? 'مثال: 5.2' : 'e.g. 5.2'}" style="width:100%;min-width:0;" class="glass-input px-3 py-2 rounded-xl text-sm" />
            <button onclick="saveClothesExchangeRate()" class="btn-shine bg-gradient-to-r from-emerald-500 to-teal-500 text-white px-4 py-2 rounded-xl text-sm font-bold shadow">
              ${isAr ? 'حفظ' : 'Save'}
            </button>
          </div>
        </div>
      </div>
    </div>
  `;
}

// ------------------------------------------
// CSV EXPORTS (Excel-friendly: UTF-8 BOM + en-CA dates, like exportAuditLogs)
// ------------------------------------------

function _clothesCsvCell(v) {
  // Delegate to the shared escaper so clothes exports also get the
  // formula-injection guard (a product name / customer note starting with
  // = + - @ used to execute as a spreadsheet formula on open).
  return csvCell(v);
}

function _clothesDownloadCsv(rows, filenameBase) {
  const csv = rows.map(r => r.map(_clothesCsvCell).join(',')).join('\n');
  // downloadFile returns false (with its own warning) inside FB/IG in-app
  // browsers where blob downloads silently fail — no false success toast.
  const downloaded = downloadFile('﻿' + csv, `${filenameBase}-${getTodayDateString()}.csv`, 'text/csv;charset=utf-8');
  if (downloaded === false) return;
  showNotification(clothesIsAr() ? 'تم التصدير' : 'Exported', clothesIsAr() ? 'تم تنزيل ملف CSV.' : 'CSV file downloaded.', 'success');
}

function exportClothesProductsCSV() {
  const isAr = clothesIsAr();
  const rows = [[
    isAr ? 'المنتج' : 'Product', isAr ? 'الفئة' : 'Category', isAr ? 'اللون' : 'Color', isAr ? 'المقاس' : 'Size',
    isAr ? 'الكمية' : 'Qty', isAr ? 'التكلفة $' : 'Cost USD', isAr ? 'سعر البيع د.ل' : 'Price LYD'
  ]];
  for (const p of getFilteredClothesProducts()) {
    const variants = Array.isArray(p.variants) && p.variants.length ? p.variants : [{ color: '', size: '', qty: 0 }];
    for (const v of variants) {
      rows.push([p.name || '', p.category || '', v.color || '', v.size || '', Math.max(0, Math.floor(Number(v.qty) || 0)), Number(p.costUSD) || 0, Number(p.priceLYD) || 0]);
    }
  }
  _clothesDownloadCsv(rows, 'clothes-products');
}

function exportClothesShipmentsCSV() {
  const isAr = clothesIsAr();
  const rows = [[
    isAr ? 'المرجع' : 'Reference', isAr ? 'المورد' : 'Supplier', isAr ? 'الحالة' : 'Status',
    isAr ? 'تاريخ الطلب' : 'Ordered', isAr ? 'تاريخ الاستلام' : 'Received',
    isAr ? 'القطع' : 'Pieces', isAr ? 'البضاعة $' : 'Goods USD', isAr ? 'الشحن $' : 'Shipping USD', isAr ? 'الإجمالي $' : 'Total USD',
    isAr ? 'ملاحظة' : 'Note'
  ]];
  for (const s of getFilteredClothesShipments()) {
    const t = getClothesShipmentTotals(s);
    const meta = clothesShipmentStatusMeta(s.status);
    rows.push([
      s.ref || '', s.supplier || '', isAr ? meta.labelAr : meta.label,
      s.orderedAt || '', clothesLocalDate(s.receivedAt),
      t.pieces, t.goodsUSD, t.shippingUSD, t.totalUSD, s.note || ''
    ]);
  }
  _clothesDownloadCsv(rows, 'clothes-shipments');
}

function exportClothesOrdersCSV() {
  const isAr = clothesIsAr();
  const rows = [[
    isAr ? 'رقم الطلب' : 'Order no.', isAr ? 'الزبون' : 'Customer', isAr ? 'الهاتف' : 'Phone', isAr ? 'الحالة' : 'Status', isAr ? 'الدفع' : 'Payment',
    isAr ? 'القطع' : 'Pieces', isAr ? 'البضاعة د.ل' : 'Goods LYD', isAr ? 'التوصيل د.ل' : 'Delivery LYD',
    isAr ? 'الإجمالي د.ل' : 'Total LYD', isAr ? 'المدفوع د.ل' : 'Paid LYD', isAr ? 'المتبقي د.ل' : 'Remaining LYD', isAr ? 'مستحق للإرجاع د.ل' : 'Owed back LYD',
    isAr ? 'طريقة الدفع' : 'Method', isAr ? 'تاريخ الإنشاء' : 'Created', isAr ? 'تاريخ التسليم' : 'Delivered',
    isAr ? 'ملاحظة' : 'Note'
  ]];
  for (const o of getFilteredClothesOrders()) {
    const t = getClothesOrderTotals(o);
    const meta = clothesOrderStatusMeta(o.status);
    const payMeta = clothesPaymentStatusMeta(o.paymentStatus);
    rows.push([
      o.orderNo ?? '', o.customerName || '', _csvPhoneText(o.customerPhone), isAr ? meta.labelAr : meta.label, isAr ? payMeta.labelAr : payMeta.label,
      t.pieces, t.goodsLYD, t.feeLYD, t.totalLYD, t.paidLYD, t.remainingLYD, t.refundDueLYD,
      o.paymentMethod || '', clothesLocalDate(o.createdAt), clothesLocalDate(o.deliveredAt),
      o.note || ''
    ]);
  }
  _clothesDownloadCsv(rows, 'clothes-orders');
}

// (Shipments tab implemented in the SHIPMENTS section below)

// (Orders tab implemented in the ORDERS section below)

function renderClothesSystemView() {
  const isAr = clothesIsAr();
  const isAdmin = isCurrentUserAdmin();
  // Back target: admins return to the Smart Systems hub; employees with other
  // permissions return to their first allowed manager page; pure subscribers
  // (this is their whole world) get no back button.
  const backView = isAdmin ? 'smart-systems' : getAlbayanManagerLandingViewForUser(state.currentUser);
  const showBack = isAdmin || (backView && backView !== 'clothes-system' && backView !== 'no-access');
  // ...and no sidebar either, so the view carries their account controls (App Review).
  const accountStrip = !isAdmin && !showBack ? renderClothesAccountStrip(isAr) : '';

  // Subscription gate for non-admins (view access alone is not enough)
  if (!isAdmin && !hasSubscription('clothes_system')) {
    // The iPhone app sells nothing (inAppPurchasingHidden, 01-platform.js): no Subscribe button there,
    // one neutral line that names no other way to pay, and the way back for staff with other pages
    // (that button was their only control on this screen).
    if (typeof inAppPurchasingHidden === 'function' && inAppPurchasingHidden()) {
      return `
      <div class="max-w-2xl mx-auto" data-testid="clothes-no-purchase">
        ${showBack ? `<button onclick="navigateTo('${backView}')" class="clothes-own-nav mb-6 flex items-center gap-2 text-rose-600 hover:text-rose-700 font-medium">
          <i data-lucide="${isAr ? 'arrow-right' : 'arrow-left'}" class="w-5 h-5"></i>
          <span>${isAr ? 'العودة' : 'Back'}</span>
        </button>` : accountStrip}
        <div class="glass-panel rounded-2xl p-12 text-center">
          <div class="w-20 h-20 mx-auto rounded-3xl bg-gradient-to-br from-amber-400 to-orange-500 flex items-center justify-center mb-6 shadow-2xl">
            <i data-lucide="lock" class="w-10 h-10 text-white"></i>
          </div>
          <h3 class="text-2xl font-bold text-slate-800 dark:text-white mb-2">${isAr ? 'هذه الخدمة غير مفعّلة في حسابك' : 'This service is not active on your account'}</h3>
          <p class="text-slate-500 dark:text-slate-400">${isAr ? 'الشراء غير متاح في هذا التطبيق.' : 'Purchases are not available in this app.'}</p>
        </div>
      </div>
    `;
    }
    return `
      <div class="max-w-2xl mx-auto">
        ${accountStrip}
        <div class="glass-panel rounded-2xl p-12 text-center">
          <div class="w-20 h-20 mx-auto rounded-3xl bg-gradient-to-br from-amber-400 to-orange-500 flex items-center justify-center mb-6 shadow-2xl">
            <i data-lucide="lock" class="w-10 h-10 text-white"></i>
          </div>
          <h3 class="text-2xl font-bold text-slate-800 dark:text-white mb-2">${isAr ? 'الاشتراك مطلوب' : 'Subscription required'}</h3>
          <p class="text-slate-500 dark:text-slate-400 mb-6">${isAr ? 'نظام الملابس خدمة باشتراك. اشترك لتبدأ إدارة مخزونك وطلباتك.' : 'The Clothes System is a subscription service. Subscribe to start managing your stock and orders.'}</p>
          <button onclick="showSubscriptionModal('clothes_system', 'clothes_system')" class="clothes-primary px-8 py-3 rounded-xl font-bold shadow-lg">
            ${isAr ? 'اشترك الآن' : 'Subscribe now'}
          </button>
        </div>
      </div>
    `;
  }

  let tabContent;
  switch (_clothesActiveTab) {
    case 'products': tabContent = renderClothesProductsTab(); break;
    case 'shipments': tabContent = renderClothesShipmentsTab(); break;
    case 'orders': tabContent = renderClothesOrdersTab(); break;
    default: tabContent = renderClothesDashboardTab();
  }

  const backLabel = isAdmin ? (isAr ? 'العودة للأنظمة الذكية' : 'Back to Smart Systems') : (isAr ? 'العودة' : 'Back');

  return `
    <div class="max-w-6xl mx-auto">
      ${showBack ? `
      <!-- Back Button -->
      <button onclick="navigateTo('${backView}')" class="clothes-own-nav mb-6 flex items-center gap-2 text-rose-600 hover:text-rose-700 font-medium">
        <i data-lucide="${isAr ? 'arrow-right' : 'arrow-left'}" class="w-5 h-5"></i>
        <span>${backLabel}</span>
      </button>` : accountStrip}

      <!-- Header -->
      <div class="mb-8">
        <div class="flex items-start sm:items-center gap-3 sm:gap-4 mb-4">
          <div class="w-12 h-12 sm:w-16 sm:h-16 flex-shrink-0 rounded-2xl bg-gradient-to-br from-rose-500 to-pink-500 flex items-center justify-center shadow-2xl">
            <i data-lucide="shirt" class="w-8 h-8 text-white"></i>
          </div>
          <div class="min-w-0">
            <h1 class="text-2xl sm:text-3xl font-bold text-slate-800 dark:text-white break-words">
              ${isAr ? 'نظام الملابس' : 'Clothes System'}
            </h1>
            <p class="text-slate-500 dark:text-slate-400">
              ${isAr ? 'المستودع والشحنات وطلبات الزبائن' : 'Warehouse, shipments & customer orders'}
            </p>
          </div>
        </div>
      </div>

      ${renderClothesTabBar()}

      ${tabContent}
    </div>
  `;
}

// Language, Sign out, Privacy and Delete account for a subscriber whose whole app is this view.
function renderClothesAccountStrip(isAr) {
  return `
      <div data-testid="clothes-account-strip" class="clothes-own-nav mb-6 flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
        <div class="flex gap-2">
          <button type="button" onclick="toggleLanguage()" class="min-h-11 glass-panel rounded-xl px-4 font-bold text-slate-600 dark:text-slate-300 flex items-center gap-2"><i data-lucide="languages" class="w-4 h-4"></i>${isAr ? 'English' : 'العربية'}</button>
          <button type="button" onclick="handleLogout()" class="min-h-11 rounded-xl px-4 font-bold text-rose-600 bg-rose-50 dark:bg-rose-900/20 hover:bg-rose-100 flex items-center gap-2"><i data-lucide="log-out" class="w-4 h-4"></i>${isAr ? 'تسجيل الخروج' : 'Sign out'}</button>
        </div>
        ${renderAlwaysAvailableAccountLinks()}
      </div>`;
}

// ------------------------------------------
// PRODUCTS TAB — list, search, stock adjust
// ------------------------------------------

let _clothesProductSearch = '';
let _clothesProductsShowLimit = CLOTHES_PRODUCTS_PAGE_SIZE;
let _clothesProductsFilterFingerprint = '';

function loadMoreClothesProducts() {
  _clothesProductsShowLimit += CLOTHES_PRODUCTS_PAGE_SIZE;
  updateClothesProductsFiltered();
}

function onClothesProductSearchInput(el) {
  const value = Security.sanitizeInput(String(el?.value || ''), { maxLength: 200 });
  _clothesProductSearch = value;
  if (window._clothesProductSearchTimer) clearTimeout(window._clothesProductSearchTimer);
  window._clothesProductSearchTimer = setTimeout(() => updateClothesProductsFiltered(), 80);
}

function getFilteredClothesProducts() {
  // foldSearchText on BOTH sides (Arabic digits + unhamza'd spellings).
  const q = foldSearchText(_clothesProductSearch.trim());
  let items = getVisibleClothesProducts();
  if (q) {
    items = items.filter(p => {
      const name = foldSearchText(p.name);
      const category = foldSearchText(p.category);
      if (name.includes(q) || category.includes(q)) return true;
      const variants = Array.isArray(p.variants) ? p.variants : [];
      return variants.some(v =>
        foldSearchText(v?.color).includes(q) ||
        foldSearchText(v?.size).includes(q)
      );
    });
  }
  return items;
}

// Targeted swap (caret-preserving): re-renders only the stats + grid regions,
// same pattern as updateCustomersViewFiltered.
function updateClothesProductsFiltered() {
  const container = document.querySelector('main');
  if (!container || state.currentView !== 'clothes-system' || _clothesActiveTab !== 'products') {
    render();
    return;
  }
  const template = document.createElement('template');
  template.innerHTML = renderClothesProductsTab();
  const newStats = template.content.querySelector('#clothes-products-stats');
  const newGrid = template.content.querySelector('#clothes-products-grid');
  const curStats = document.getElementById('clothes-products-stats');
  const curGrid = document.getElementById('clothes-products-grid');
  if (newStats && curStats) curStats.innerHTML = newStats.innerHTML;
  if (newGrid && curGrid) curGrid.innerHTML = newGrid.innerHTML;
  if (typeof IconQueue !== 'undefined') IconQueue.schedule(container);
  else lucide.createIcons();
}

function renderClothesProductsTab() {
  const isAr = clothesIsAr();
  const all = getVisibleClothesProducts();
  const filtered = getFilteredClothesProducts();

  // Reset pagination when the filter changes
  const fingerprint = JSON.stringify([_clothesProductSearch]);
  if (fingerprint !== _clothesProductsFilterFingerprint) {
    _clothesProductsFilterFingerprint = fingerprint;
    _clothesProductsShowLimit = CLOTHES_PRODUCTS_PAGE_SIZE;
  }
  const shown = filtered.slice(0, _clothesProductsShowLimit);
  const remaining = Math.max(0, filtered.length - shown.length);

  // Stats
  let totalPieces = 0;
  let stockValueUSD = 0;
  let lowVariants = 0;
  for (const p of all) {
    const variants = Array.isArray(p.variants) ? p.variants : [];
    for (const v of variants) {
      const qty = Math.max(0, Math.floor(Number(v?.qty) || 0));
      totalPieces += qty;
      stockValueUSD += qty * (Number(p.costUSD) || 0);
      if (qty <= CLOTHES_LOW_STOCK_THRESHOLD) lowVariants++;
    }
  }
  stockValueUSD = Math.round(stockValueUSD * 100) / 100;

  const statCard = (icon, label, value, gradient) => `
    <div class="clothes-kpi-card clothes-kpi-layout glass-panel rounded-2xl p-4 flex items-center gap-3">
      <div class="w-11 h-11 rounded-xl bg-gradient-to-br ${gradient} flex items-center justify-center shadow-lg shrink-0">
        <i data-lucide="${icon}" class="w-5 h-5 text-white"></i>
      </div>
      <div class="min-w-0">
        <div class="text-xs text-slate-500 dark:text-slate-400">${label}</div>
        <div class="clothes-kpi-value text-lg font-bold text-slate-800 dark:text-white">${value}</div>
      </div>
    </div>
  `;

  return `
    <div>
      <div id="clothes-products-stats" class="grid grid-cols-2 lg:grid-cols-4 gap-4 mb-6">
        ${statCard('shirt', isAr ? 'المنتجات' : 'Products', String(all.length), 'from-rose-500 to-pink-500')}
        ${statCard('boxes', isAr ? 'القطع في المخزون' : 'Pieces in stock', String(totalPieces), 'from-blue-500 to-cyan-500')}
        ${statCard('banknote', isAr ? 'قيمة المخزون (تكلفة)' : 'Stock value (cost)', clothesFmtUSD(stockValueUSD), 'from-emerald-500 to-green-500')}
        ${statCard('alert-triangle', isAr ? 'مقاسات شارفت على النفاد' : 'Low-stock variants', String(lowVariants), 'from-amber-400 to-orange-500')}
      </div>

      <div class="flex flex-col sm:flex-row gap-3 mb-6">
        <div class="relative flex-1">
          <i data-lucide="search" class="w-4 h-4 absolute top-1/2 -translate-y-1/2 ${isAr ? 'right-4' : 'left-4'} text-slate-400"></i>
          <input
            type="text"
            id="clothes-product-search"
            value="${Security.escapeHtml(_clothesProductSearch)}"
            oninput="onClothesProductSearchInput(this)"
            placeholder="${isAr ? 'ابحث بالاسم أو الفئة أو اللون أو المقاس...' : 'Search by name, category, color or size...'}"
            class="w-full glass-input ${isAr ? 'pr-11 pl-4' : 'pl-11 pr-4'} py-2.5 rounded-xl"
          />
        </div>
        ${isPackagedMobileApp() ? '' : `<button type="button" onclick="exportClothesProductsCSV()" class="glass-panel px-3 py-2.5 rounded-xl text-sm font-bold text-slate-600 dark:text-slate-300 hover:text-rose-600 flex items-center justify-center gap-2" title="${isAr ? 'تصدير CSV (إكسل)' : 'Export CSV (Excel)'}">
          <i data-lucide="download" class="w-4 h-4"></i><span>${isAr ? 'تصدير CSV' : 'Export CSV'}</span>
        </button>`}
        <button onclick="showClothesProductModal()" class="clothes-primary px-5 py-2.5 rounded-xl font-bold shadow-lg hover:shadow-xl flex items-center justify-center gap-2">
          <i data-lucide="plus" class="w-4 h-4"></i>
          ${isAr ? 'إضافة منتج' : 'Add Product'}
        </button>
      </div>

      <div id="clothes-products-grid">
        ${shown.length === 0 ? `
          <div class="glass-panel rounded-2xl p-12 text-center">
            <div class="w-16 h-16 mx-auto rounded-2xl bg-gradient-to-br from-rose-500 to-pink-500 flex items-center justify-center mb-4 shadow-xl opacity-80">
              <i data-lucide="shirt" class="w-8 h-8 text-white"></i>
            </div>
            <h3 class="text-lg font-bold text-slate-800 dark:text-white mb-1">
              ${all.length === 0
                ? (isAr ? 'لا توجد منتجات بعد' : 'No products yet')
                : (isAr ? 'لا توجد نتائج للبحث' : 'No results for this search')}
            </h3>
            <p class="text-sm text-slate-500 dark:text-slate-400">
              ${all.length === 0
                ? (isAr ? 'أضف أول منتج لبدء تتبع المخزون.' : 'Add your first product to start tracking stock.')
                : (isAr ? 'جرّب كلمة بحث أخرى.' : 'Try a different search term.')}
            </p>
          </div>
        ` : `
          <div class="text-sm text-slate-500 dark:text-slate-400 mb-3" id="clothes-products-count">
            ${isAr ? `عرض ${shown.length} من ${filtered.length} منتج` : `Showing ${shown.length} of ${filtered.length} products`}
          </div>
          <div class="grid grid-cols-1 md:grid-cols-2 gap-4">
            ${shown.map(p => renderClothesProductCard(p)).join('')}
          </div>
          ${remaining > 0 ? `
            <div class="text-center mt-6">
              <button onclick="loadMoreClothesProducts()" class="glass-panel px-6 py-2.5 rounded-xl font-medium text-slate-600 dark:text-slate-300 hover:text-rose-600">
                ${isAr ? `عرض المزيد (${remaining} متبقي)` : `Load more (${remaining} remaining)`}
              </button>
            </div>
          ` : ''}
        `}
      </div>
    </div>
  `;
}

function renderClothesProductCard(p) {
  const isAr = clothesIsAr();
  const variants = Array.isArray(p.variants) ? p.variants : [];
  const totalQty = getClothesProductTotalQty(p);

  const qtyBadgeClass = totalQty === 0
    ? 'bg-red-100 text-red-700 dark:bg-red-900/30 dark:text-red-300'
    : (variants.some(v => (Math.floor(Number(v?.qty) || 0)) <= CLOTHES_LOW_STOCK_THRESHOLD)
      ? 'bg-amber-100 text-amber-700 dark:bg-amber-900/30 dark:text-amber-300'
      : 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-300');

  const variantChips = variants.map(v => {
    const qty = Math.max(0, Math.floor(Number(v?.qty) || 0));
    const label = [v?.color, v?.size].map(s => String(s || '').trim()).filter(Boolean).join(' · ') || (isAr ? 'بدون تحديد' : 'unspecified');
    const chipClass = qty === 0
      ? 'border-red-300 dark:border-red-700 text-red-600 dark:text-red-400'
      : (qty <= CLOTHES_LOW_STOCK_THRESHOLD
        ? 'border-amber-300 dark:border-amber-700 text-amber-700 dark:text-amber-400'
        : 'border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300');
    // touch-action: manipulation on the +/- steppers: the page is zoomable
    // (user-scalable=yes), so without it iOS Safari can eat a rapid second
    // tap as double-tap smart zoom instead of a second increment. They carry
    // colour + size, never a list position (live sync may remove a row first).
    const which = `data-color="${Security.escapeHtml(String(v?.color || ''))}" data-size="${Security.escapeHtml(String(v?.size || ''))}"`;
    return `
      <span class="inline-flex items-center gap-1.5 px-2 py-1 rounded-full text-xs font-medium border ${chipClass}">
        <span>${Security.escapeHtml(label)}</span>
        <button type="button" ${which} onclick="adjustClothesVariantQty('${p.id}', this.dataset.color, this.dataset.size, -1)" style="touch-action: manipulation" class="w-6 h-6 rounded-full bg-slate-200 dark:bg-slate-700 text-slate-700 dark:text-slate-200 hover:bg-rose-200 dark:hover:bg-rose-800 flex items-center justify-center leading-none" title="-1" aria-label="${Security.escapeHtml(`${isAr ? 'إنقاص قطعة' : 'Remove one piece'}: ${label}`)}">−</button>
        <span class="font-bold">${qty}</span>
        <button type="button" ${which} onclick="adjustClothesVariantQty('${p.id}', this.dataset.color, this.dataset.size, 1)" style="touch-action: manipulation" class="w-6 h-6 rounded-full bg-slate-200 dark:bg-slate-700 text-slate-700 dark:text-slate-200 hover:bg-emerald-200 dark:hover:bg-emerald-800 flex items-center justify-center leading-none" title="+1" aria-label="${Security.escapeHtml(`${isAr ? 'إضافة قطعة' : 'Add one piece'}: ${label}`)}">+</button>
      </span>
    `;
  }).join('');

  return `
    <div class="glass-panel rounded-2xl p-5">
      <div class="flex items-start gap-4">
        <div class="w-16 h-16 rounded-xl overflow-hidden bg-gradient-to-br from-rose-100 to-pink-100 dark:from-rose-900/30 dark:to-pink-900/30 flex items-center justify-center shrink-0">
          ${clothesProductThumbMarkup(p)}
        </div>
        <div class="flex-1 min-w-0">
          <div class="flex items-start justify-between gap-2">
            <div class="min-w-0">
              <h4 class="font-bold text-slate-800 dark:text-white truncate">${Security.escapeHtml(p.name || '')}</h4>
              ${p.category ? `<span class="inline-block mt-0.5 px-2 py-0.5 rounded-full text-xs font-medium bg-rose-100 text-rose-700 dark:bg-rose-900/30 dark:text-rose-300">${Security.escapeHtml(p.category)}</span>` : ''}
            </div>
            <span class="px-2.5 py-1 rounded-full text-xs font-bold whitespace-nowrap ${qtyBadgeClass}">
              ${totalQty} ${isAr ? 'قطعة' : 'pcs'}
            </span>
          </div>
          <div class="flex flex-wrap gap-x-4 gap-y-1 mt-2 text-sm">
            <span class="text-slate-500 dark:text-slate-400">${isAr ? 'التكلفة:' : 'Cost:'} <span class="font-bold text-slate-700 dark:text-slate-200">${clothesFmtUSD(p.costUSD)}</span></span>
            <span class="text-slate-500 dark:text-slate-400">${isAr ? 'البيع:' : 'Sell:'} <span class="font-bold text-emerald-600 dark:text-emerald-400">${clothesFmtLYD(p.priceLYD)}</span></span>
          </div>
        </div>
      </div>

      ${variants.length ? `<div class="flex flex-wrap gap-1.5 mt-4">${variantChips}</div>` : `
        <div class="mt-4 text-xs text-slate-400 dark:text-slate-500">${isAr ? 'لا توجد ألوان/مقاسات بعد — عدّل المنتج لإضافتها.' : 'No colors/sizes yet — edit the product to add them.'}</div>
      `}

      ${p.note ? `<p class="mt-3 text-xs text-slate-500 dark:text-slate-400 line-clamp-2">${Security.escapeHtml(p.note)}</p>` : ''}

      <div class="flex gap-2 mt-4 pt-3 border-t border-slate-200 dark:border-slate-700">
        <button onclick="editClothesProduct('${p.id}')" class="flex-1 flex items-center justify-center gap-1.5 px-3 py-1.5 rounded-lg text-sm font-medium text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800">
          <i data-lucide="pencil" class="w-3.5 h-3.5"></i>${isAr ? 'تعديل' : 'Edit'}
        </button>
        <button onclick="deleteClothesProduct('${p.id}')" class="flex-1 flex items-center justify-center gap-1.5 px-3 py-1.5 rounded-lg text-sm font-medium text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-900/20">
          <i data-lucide="trash-2" class="w-3.5 h-3.5"></i>${isAr ? 'حذف' : 'Delete'}
        </button>
      </div>
    </div>
  `;
}

async function adjustClothesVariantQty(productId, color, size, delta) {
  if (!clothesCanUse()) return;
  const product = getVisibleClothesProducts().find(p => p.id === productId);
  if (!product) return;
  const variants = (Array.isArray(product.variants) ? product.variants : []).map(v => ({ ...v }));
  const v = variants[findClothesVariantIndex(product, color, size)];
  if (!v) return;
  const next = Math.max(0, Math.floor(Number(v.qty) || 0) + (Number(delta) || 0));
  // "−" on a sold-out chip changes nothing: no write. It used to PATCH the same count, which still
  // gave the product a new version (and an audit entry) and bounced a colleague's open edit form.
  // Compared with the stored value, so a malformed or negative count is still written back as 0.
  if (Number(v.qty) === next) return;
  v.qty = next;
  const saved = await updateRecord(state.clothesProducts, productId, { variants });
  if (!saved) return;
  updateClothesProductsFiltered();
}

async function deleteClothesProduct(id, seen) {
  if (!clothesCanUse()) return;
  const isAr = clothesIsAr();
  const product = getVisibleClothesProducts().find(p => p.id === id);
  if (!product) return;
  const name = product.name || (isAr ? 'منتج' : 'product');
  // Live records that still plan to MOVE this product's stock: a shipment on
  // the way whose pieces would arrive, and active orders whose pieces would
  // return to stock on cancel. After deletion those movements are silently
  // skipped — the user must know before confirming.
  const pendingShipments = (state.clothesShipments || []).filter(s => s && !s._deleted
    && String(s.status || '') !== 'Received'
    && Array.isArray(s.lines) && s.lines.some(l => String(l?.productId || '') === String(id))).length;
  const activeOrders = (state.clothesOrders || []).filter(o => o && !o._deleted
    && clothesOrderIsActiveStatus(o.status)
    && Array.isArray(o.lines) && o.lines.some(l => String(l?.productId || '') === String(id))).length;
  const referencedOrders = (state.clothesOrders || []).filter(o => o && !o._deleted
    && Array.isArray(o.lines) && o.lines.some(l => String(l?.productId || '') === String(id))).length;
  const referencedShipments = (state.clothesShipments || []).filter(s => s && !s._deleted
    && Array.isArray(s.lines) && s.lines.some(l => String(l?.productId || '') === String(id))).length;
  if (isServerModeEnabled() && (referencedOrders || referencedShipments)) {
    // The server refuses to delete a referenced product; say so instead of a scary dialog that then fails.
    showNotification(isAr ? 'لا يمكن الحذف' : 'Cannot delete',
      isAr ? `المنتج مستخدم في ${referencedOrders} طلب و ${referencedShipments} شحنة؛ يبقى كسجل.` : `This product is used by ${referencedOrders} order(s) and ${referencedShipments} shipment(s); it stays for history.`,
      'error');
    return;
  }
  let msg = isAr
    ? `هل تريد حذف المنتج "${name}"؟\nسيبقى في الشحنات والطلبات القديمة كسجل فقط.`
    : `Delete product "${name}"?\nOld shipments and orders will keep it for history only.`;
  if (pendingShipments > 0) {
    msg += isAr
      ? `\n\n⚠️ ${pendingShipments} شحنة لم تصل بعد تحتوي هذا المنتج — قطعها لن تُضاف إلى المخزون عند الاستلام.`
      : `\n\n⚠️ ${pendingShipments} shipment(s) still on the way contain this product — their pieces will NOT be added to stock on arrival.`;
  }
  if (activeOrders > 0) {
    msg += isAr
      ? `\n\n⚠️ ${activeOrders} طلب نشط يحتوي هذا المنتج — إلغاؤه أو إرجاعه لن يعيد القطع إلى المخزون.`
      : `\n\n⚠️ ${activeOrders} active order(s) contain this product — canceling or returning them will NOT put the pieces back in stock.`;
  }
  // The app's own question box. The answer counts only for the facts it was given: after a yes the check runs again.
  if (seen !== msg) return await appConfirm(msg, 'delete') && deleteClothesProduct(id, msg);
  const deleted = await deleteRecord(state.clothesProducts, id);
  if (!deleted) return;
  showNotification(
    isAr ? 'تم الحذف' : 'Deleted',
    isAr ? 'تم حذف المنتج.' : 'Product deleted.',
    'success'
  );
  updateClothesProductsFiltered();
}

// ------------------------------------------
// PRODUCT MODAL (add / edit)
// ------------------------------------------

// Temp modal state (seeded on open, cleared in closeModal)
let _clothesTempVariants = [];
// Version of the product the edit form opened with: a colleague's sale while
// the form is open must produce a conflict, never a silent stock restore.
let _clothesEditBaseline = 0;
let _clothesOrderEditBaseline = 0;  // order version when the edit form opened (a 3 s delta must not move it)
let _clothesTempPhoto = null;
// True once the user changed the photo in the open form (picked or removed).
// Server lists are lean (no photo bytes), so an untouched photo is left OUT
// of the save payload: the server keeps what it has, and a lean record can
// never wipe a stored photo.
let _clothesPhotoDirty = false;
// Generation token for async photo compression — bumped on every product modal
// open/close so a callback that resolves after the modal changed is discarded.
let _clothesPhotoToken = 0;

function showClothesProductModal() {
  if (!clothesCanUse()) return;
  state.activeModal = 'clothes-product';
  state.modalData = null;
  _clothesDraftId = '';
  _clothesTempVariants = [{ color: '', size: '', qty: 0 }];
  _clothesTempPhoto = null;
  _clothesPhotoDirty = false;
  _clothesPhotoToken++; // invalidate any pending photo-compression callback
  updateUrlParams({ modal: 'clothes-product', id: 'new' }); // URL tracking
  renderModal();
}

// Product cards: a lean server record carries only a photo COUNT, so the card
// loads its thumbnail from the product-photo route (lazy, browser-cached);
// a hydrated or local record still shows its inline photo.
function clothesProductThumbMarkup(p) {
  if (p.photo) return `<img src="${Security.escapeHtml(p.photo)}" alt="" class="w-full h-full object-cover" />`;
  const lean = typeof isServerModeEnabled === 'function' && isServerModeEnabled() &&
    typeof getEntityPhotoCountHint === 'function' && getEntityPhotoCountHint('clothesProducts', p) > 0;
  if (lean) {
    const base = (typeof getServerBaseUrl === 'function') ? getServerBaseUrl() : '';
    const src = protectedImageUrl(`/api/collections/clothesProducts/${encodeURIComponent(p.id)}/photo?v=${Math.max(0, Number(p._lastModified) || 0)}`);
    return `<img src="${Security.escapeHtml(src)}" alt="" loading="lazy" decoding="async"${base ? ' crossorigin="use-credentials"' : ''} class="w-full h-full object-cover" onerror="clothesProductThumbError(this)" />`;
  }
  return `<i data-lucide="shirt" class="w-7 h-7 text-rose-400"></i>`;
}

function clothesProductThumbError(img) {
  // The thumbnail could not load (offline, no permission): leave the tinted
  // placeholder box instead of a broken image; no retry storm.
  try { img.remove(); } catch (_) {}
}

async function editClothesProduct(id) {
  if (!clothesCanUse()) return;
  let product = getVisibleClothesProducts().find(p => p.id === id);
  if (!product) return;
  // Shared with editAd/editReceipt: a later Edit tap, or a dialog opened while the
  // photo loads (a new order being typed), wins over this late form.
  const seq = ++_editTapSeq, openAtTap = state.activeModal;
  // A lean record (server list without photo bytes) must be hydrated first:
  // the edit form round-trips the photo, so it has to open on the full record.
  if (typeof getEntityPhotoCountHint === 'function' && getEntityPhotoCountHint('clothesProducts', product) > 0 &&
      typeof isEntityMediaHydrated === 'function' && !isEntityMediaHydrated('clothesProducts', product)) {
    try {
      product = await ensureEntityMediaLoaded('clothesProducts', id);
    } catch (_) {
      showNotification(
        clothesIsAr() ? 'تعذر تحميل الصورة' : 'Photo unavailable',
        clothesIsAr() ? 'تعذر تحميل صورة المنتج. تحقق من الاتصال ثم حاول مرة أخرى.' : "Could not load this product's photo. Check the connection and try again.",
        'error'
      );
      return;
    }
    if (!product || seq !== _editTapSeq || state.activeModal !== openAtTap) return;
  }
  state.activeModal = 'clothes-product';
  state.modalData = product;
  _clothesEditBaseline = Number(product._lastModified) || 0;
  const variants = Array.isArray(product.variants) ? product.variants : [];
  _clothesTempVariants = variants.length
    ? variants.map(v => ({ color: String(v?.color || ''), size: String(v?.size || ''), qty: Math.max(0, Math.floor(Number(v?.qty) || 0)) }))
    : [{ color: '', size: '', qty: 0 }];
  _clothesTempPhoto = product.photo || null;
  _clothesPhotoDirty = false;
  _clothesPhotoToken++; // invalidate any pending photo callback from a prior modal
  updateUrlParams({ modal: 'clothes-product', id }); // URL tracking
  renderModal();
}

function reseedClothesEditState(collection, record) {
  // A real 409 reloaded the open modal from the server: temp rows and version baseline must follow, or the
  // next Save would pass the lock with the colleague's lines replaced by the stale ones.
  if (!record) return;
  if (collection === 'clothesProducts') {
    _clothesEditBaseline = Number(record._lastModified) || 0;
    const variants = Array.isArray(record.variants) ? record.variants : [];
    _clothesTempVariants = variants.length
      ? variants.map(v => ({ color: String(v?.color || ''), size: String(v?.size || ''), qty: Math.max(0, Math.floor(Number(v?.qty) || 0)) }))
      : [{ color: '', size: '', qty: 0 }];
    _clothesTempPhoto = record.photo || null;
    _clothesPhotoDirty = false;
  } else if (collection === 'clothesShipments') {
    const lines = Array.isArray(record.lines) ? record.lines : [];
    _clothesTempShipLines = lines.length
      ? lines.map(l => ({ productId: String(l?.productId || ''), color: String(l?.color || ''), size: String(l?.size || ''), qty: Math.max(0, Math.floor(Number(l?.qty) || 0)), unitCostUSD: String(l?.unitCostUSD ?? '') }))
      : [{ productId: '', color: '', size: '', qty: 0, unitCostUSD: '' }];
  } else if (collection === 'clothesOrders') {
    _clothesOrderEditBaseline = Number(record._lastModified) || 0;
    const lines = Array.isArray(record.lines) ? record.lines : [];
    _clothesTempOrderLines = lines.length
      ? lines.map(l => ({ productId: String(l?.productId || ''), color: String(l?.color || ''), size: String(l?.size || ''), qty: Math.max(0, Math.floor(Number(l?.qty) || 0)), priceLYD: String(l?.priceLYD ?? ''), costUSDAtSale: Number(l?.costUSDAtSale) || 0 }))
      : [{ productId: '', color: '', size: '', qty: 1, priceLYD: '' }];
  }
}

function renderClothesProductModal() {
  const isAr = clothesIsAr();
  const data = state.modalData || {};
  const isEdit = state.modalData !== null;
  const categories = [...new Set(getVisibleClothesProducts().map(p => String(p.category || '').trim()).filter(Boolean))];

  return `
    <h2 class="text-2xl font-bold mb-4 flex items-center gap-2">
      <i data-lucide="shirt" class="w-6 h-6 text-rose-500"></i>
      ${isEdit ? (isAr ? 'تعديل منتج' : 'Edit Product') : (isAr ? 'إضافة منتج' : 'Add Product')}
    </h2>
    <form id="modal-form" class="space-y-4 max-h-[70vh] overflow-y-auto custom-scrollbar ${isAr ? 'pl-2' : 'pr-2'}">
      <!-- Frozen edit target: never trust state.modalData at save time (it can be
           repointed by URL restore) — same defense as #receipt-editing-id. -->
      <input type="hidden" id="clothes-product-editing-id" value="${Security.escapeHtml(String(isEdit ? (data.id || '') : ''))}" />

      <div>
        <label class="block text-sm font-medium mb-2">${isAr ? 'اسم المنتج *' : 'Product name *'}</label>
        <input type="text" id="clothes-product-name" value="${Security.escapeHtml(data.name || '')}" required class="w-full glass-input px-4 py-2 rounded-xl" placeholder="${isAr ? 'مثال: قميص قطن رجالي' : 'e.g. Men cotton shirt'}" />
      </div>

      <div>
        <label class="block text-sm font-medium mb-2">${isAr ? 'الفئة' : 'Category'}</label>
        <input type="text" id="clothes-product-category" list="clothes-categories-list" value="${Security.escapeHtml(data.category || '')}" class="w-full glass-input px-4 py-2 rounded-xl" placeholder="${isAr ? 'مثال: قمصان، بناطيل، فساتين...' : 'e.g. Shirts, Pants, Dresses...'}" />
        <datalist id="clothes-categories-list">
          ${categories.map(c => `<option value="${Security.escapeHtml(c)}"></option>`).join('')}
        </datalist>
      </div>

      <div class="grid grid-cols-2 gap-3">
        <div>
          <label class="block text-sm font-medium mb-2">${isAr ? 'سعر التكلفة (دولار) *' : 'Cost price (USD) *'}</label>
          <input type="text" inputmode="decimal" id="clothes-product-cost" value="${Security.escapeHtml(String(data.costUSD ?? ''))}" oninput="sanitizeMoneyInput(this)" class="w-full glass-input px-4 py-2 rounded-xl" placeholder="0.00" />
        </div>
        <div>
          <label class="block text-sm font-medium mb-2">${isAr ? 'سعر البيع (دينار) *' : 'Selling price (LYD) *'}</label>
          <input type="text" inputmode="decimal" id="clothes-product-price" value="${Security.escapeHtml(String(data.priceLYD ?? ''))}" oninput="sanitizeMoneyInput(this)" class="w-full glass-input px-4 py-2 rounded-xl" placeholder="0.00" />
        </div>
      </div>

      <div>
        <label class="block text-sm font-medium mb-2">${isAr ? 'الألوان والمقاسات والكمية' : 'Colors, sizes & quantity'}</label>
        <div id="clothes-variant-rows" class="space-y-2"></div>
        <button type="button" onclick="addClothesVariantRow()" class="mt-2 flex items-center gap-1.5 text-sm font-medium text-rose-600 hover:text-rose-700">
          <i data-lucide="plus" class="w-4 h-4"></i>${isAr ? 'إضافة لون/مقاس' : 'Add color/size'}
        </button>
      </div>

      <div data-photo-paste-target="clothes-product" tabindex="0" class="rounded-2xl border border-slate-200 dark:border-slate-700 p-3 focus:outline-none focus:ring-2 focus:ring-rose-500">
        <label class="block text-sm font-medium mb-2">${isAr ? 'صورة (اختياري)' : 'Photo (optional)'}</label>
        <div id="clothes-photo-preview-wrap"></div>
        <p class="mt-2 text-xs text-slate-500">${isAr ? 'انسخ صورة واضغط Ctrl+V هنا، أو استخدم زر الرفع.' : 'Copy an image and press Ctrl+V here, or use Upload.'}</p>
        <input type="file" id="clothes-product-photo-input" accept="image/*" class="hidden" onchange="onClothesProductPhotoSelected(this)" />
      </div>

      <div>
        <label class="block text-sm font-medium mb-2">${isAr ? 'ملاحظة' : 'Note'}</label>
        <textarea id="clothes-product-note" rows="2" class="w-full glass-input px-4 py-2 rounded-xl" placeholder="${isAr ? 'اختياري' : 'Optional'}">${Security.escapeHtml(data.note || '')}</textarea>
      </div>

      <div class="flex gap-3 pt-2">
        <button type="submit" class="flex-1 clothes-primary px-6 py-3 rounded-xl font-bold shadow-lg">
          ${isEdit ? (isAr ? 'حفظ التعديلات' : 'Save Changes') : (isAr ? 'إضافة المنتج' : 'Add Product')}
        </button>
        <button type="button" onclick="closeModal()" class="flex-1 bg-slate-200 dark:bg-slate-700 px-6 py-3 rounded-xl font-bold hover:bg-slate-300 dark:hover:bg-slate-600">
          ${isAr ? 'إلغاء' : 'Cancel'}
        </button>
      </div>
    </form>
  `;
}

// Variant rows: inputs write straight into _clothesTempVariants (no re-render
// while typing, so the caret is preserved); add/remove re-render the rows only.
function refreshClothesVariantRows() {
  const isAr = clothesIsAr();
  const wrap = document.getElementById('clothes-variant-rows');
  if (!wrap) return;
  const rowStyle = 'display:grid;gap:0.5rem;align-items:center;';
  const cellStyle = 'width:100%;min-width:0;';
  wrap.innerHTML = _clothesTempVariants.map((v, idx) => `
    <div style="${rowStyle}" class="clothes-variant-row">
      <input type="text" value="${Security.escapeHtml(String(v.color || ''))}" oninput="onClothesVariantField(${idx}, 'color', this.value)" placeholder="${isAr ? 'اللون' : 'Color'}" style="${cellStyle}" class="glass-input px-3 py-2 rounded-xl text-sm" />
      <input type="text" value="${Security.escapeHtml(String(v.size || ''))}" oninput="onClothesVariantField(${idx}, 'size', this.value)" placeholder="${isAr ? 'المقاس' : 'Size'}" style="${cellStyle}" class="glass-input px-3 py-2 rounded-xl text-sm" />
      <input type="number" min="0" step="1" value="${Math.max(0, Math.floor(Number(v.qty) || 0))}" oninput="onClothesVariantField(${idx}, 'qty', this.value)" placeholder="0" style="${cellStyle}" class="glass-input px-3 py-2 rounded-xl text-sm" title="${isAr ? 'الكمية' : 'Quantity'}" />
      <button type="button" onclick="removeClothesVariantRow(${idx})" class="w-8 h-8 rounded-lg flex items-center justify-center text-red-500 hover:bg-red-50 dark:hover:bg-red-900/20" title="${isAr ? 'إزالة' : 'Remove'}">
        <i data-lucide="x" class="w-4 h-4"></i>
      </button>
    </div>
  `).join('');
  if (typeof IconQueue !== 'undefined') IconQueue.schedule(wrap);
}

function onClothesVariantField(idx, field, value) {
  const v = _clothesTempVariants[idx];
  if (!v) return;
  if (field === 'qty') {
    v.qty = Math.max(0, Math.floor(Number(value) || 0));
  } else if (field === 'color' || field === 'size') {
    v[field] = Security.sanitizeInput(String(value || ''), { maxLength: 60 });
  }
}

function addClothesVariantRow() {
  _clothesTempVariants.push({ color: '', size: '', qty: 0 });
  refreshClothesVariantRows();
}

async function removeClothesVariantRow(idx, sure) {
  const held = Math.max(0, Math.floor(Number(_clothesTempVariants[idx]?.qty) || 0));
  if (held > 0 && !sure) return await appConfirm(clothesIsAr() ? `هذا الخيار يحتوي ${held} قطعة في المخزون. حذفه يزيلها من العدّ. متابعة؟` : `This variant holds ${held} pieces in stock. Removing it drops them from the count. Continue?`, 'go') && removeClothesVariantRow(idx, true);
  _clothesTempVariants.splice(idx, 1);
  if (_clothesTempVariants.length === 0) _clothesTempVariants.push({ color: '', size: '', qty: 0 });
  refreshClothesVariantRows();
}

function refreshClothesPhotoPreview() {
  const isAr = clothesIsAr();
  const wrap = document.getElementById('clothes-photo-preview-wrap');
  if (!wrap) return;
  if (_clothesTempPhoto) {
    wrap.innerHTML = `
      <div class="flex flex-wrap items-center gap-3">
        <img src="${Security.escapeHtml(_clothesTempPhoto)}" alt="" class="w-16 h-16 rounded-xl object-cover border border-slate-200 dark:border-slate-700" />
        <button type="button" onclick="removeClothesProductPhoto()" class="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-sm font-medium text-red-600 hover:bg-red-50 dark:hover:bg-red-900/20">
          <i data-lucide="trash-2" class="w-3.5 h-3.5"></i>${isAr ? 'إزالة الصورة' : 'Remove photo'}
        </button>
      </div>
    `;
  } else {
    wrap.innerHTML = '';
  }
  wrap.insertAdjacentHTML('beforeend', `
    <div class="mt-2 flex flex-wrap gap-2">
      <button type="button" onclick="takeNativePhoto('clothes-product')" class="min-h-11 flex items-center gap-2 px-4 py-2 rounded-xl border border-rose-200 dark:border-rose-800 text-sm font-bold text-rose-600 dark:text-rose-300 hover:bg-rose-50 dark:hover:bg-rose-900/20">
        <i data-lucide="camera" class="w-4 h-4"></i>${isAr ? 'الكاميرا' : 'Camera'}
      </button>
      <button type="button" onclick="document.getElementById('clothes-product-photo-input').click()" class="min-h-11 flex items-center gap-2 px-4 py-2 rounded-xl border-2 border-dashed border-slate-300 dark:border-slate-600 text-sm font-medium text-slate-500 dark:text-slate-400 hover:border-rose-400 hover:text-rose-500">
        <i data-lucide="${_clothesTempPhoto ? 'refresh-cw' : 'image-plus'}" class="w-4 h-4"></i>${_clothesTempPhoto ? (isAr ? 'تغيير الصورة' : 'Change photo') : (isAr ? 'رفع صورة' : 'Upload photo')}
      </button>
      <button type="button" onclick="pastePhotoFromClipboard('clothes-product')" class="min-h-11 flex items-center gap-2 px-4 py-2 rounded-xl border border-rose-200 dark:border-rose-800 text-sm font-bold text-rose-600 dark:text-rose-300 hover:bg-rose-50 dark:hover:bg-rose-900/20">
        <i data-lucide="clipboard-paste" class="w-4 h-4"></i>${isAr ? 'لصق صورة' : 'Paste photo'}
      </button>
    </div>
  `);
  if (typeof IconQueue !== 'undefined') IconQueue.schedule(wrap);
}

function onClothesProductPhotoSelected(input) {
  const files = Array.from(input?.files || []);
  if (input) input.value = '';
  return uploadClothesProductPhotoFiles(files);
}

// A product photo rides inside every product row (lists, live sync, order
// responses), so a new upload is shrunk further than a receipt photo: at most
// 600 px as a JPEG. JPEG has no transparency, so PNG/WebP are flattened onto
// white (not black). GIFs, and any failure, keep the image as it was: a photo
// is never lost here.
const CLOTHES_PHOTO_MAX_DIMENSION = 600;
const CLOTHES_PHOTO_JPEG_QUALITY = 0.75;

async function shrinkClothesProductPhoto(dataUrl) {
  const source = String(dataUrl || '');
  if (!/^data:image\/(?:png|jpe?g|webp);base64,/i.test(source)) return source;
  try {
    const img = await new Promise((resolve, reject) => {
      const image = new Image();
      image.onload = () => resolve(image);
      image.onerror = () => reject(new Error('Image decode failed'));
      image.src = source;
    });
    const w = img.naturalWidth || img.width;
    const h = img.naturalHeight || img.height;
    if (!w || !h) return source;
    const scale = Math.min(1, CLOTHES_PHOTO_MAX_DIMENSION / Math.max(w, h));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(w * scale));
    canvas.height = Math.max(1, Math.round(h * scale));
    const ctx = canvas.getContext('2d');
    if (!ctx) return source;
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    const out = String(canvas.toDataURL('image/jpeg', CLOTHES_PHOTO_JPEG_QUALITY) || '');
    // Keep the smaller one; a browser without JPEG output hands back PNG, which is not the shrink we want.
    return (/^data:image\/jpeg;base64,/.test(out) && out.length < source.length) ? out : source;
  } catch (_) {
    return source;
  }
}

function uploadClothesProductPhotoFiles(fileList) {
  const file = Array.from(fileList || [])[0];
  if (!file) return;
  const myToken = ++_clothesPhotoToken;
  compressImageToDataUrl(file).then(shrinkClothesProductPhoto).then((dataUrl) => {
    if (myToken !== _clothesPhotoToken || state.activeModal !== 'clothes-product') return; // modal changed — discard
    if (!isSafeReceiptPhotoSource(dataUrl)) {
      if (isOversizedReceiptPhotoSource(dataUrl)) _showPhotoPayloadLimit();
      else _showUnsupportedPhotoFormat();
      return;
    }
    _clothesTempPhoto = dataUrl;
    _clothesPhotoDirty = true;
    refreshClothesPhotoPreview();
  }).catch(() => {
    if (myToken !== _clothesPhotoToken) return;
    showNotification('Error', clothesIsAr() ? 'تعذر قراءة الصورة' : 'Could not read the image', 'error');
  });
}

function removeClothesProductPhoto() {
  _clothesTempPhoto = null;
  _clothesPhotoDirty = true;
  _clothesPhotoToken++; // a pending compression must not undo the removal
  refreshClothesPhotoPreview();
}

// Called by handleModalSubmit for state.activeModal === 'clothes-product'.
// Returns true when saved (modal may close), false to keep the modal open.
async function saveClothesProductFromModal() {
  if (!clothesCanUse()) return false;
  const isAr = clothesIsAr();

  const name = Security.sanitizeInput(String(document.getElementById('clothes-product-name')?.value || ''), { maxLength: 120 }).trim();
  if (!name) {
    showNotification(isAr ? 'تنبيه' : 'Validation', isAr ? 'اسم المنتج مطلوب' : 'Product name is required', 'error');
    return false;
  }
  const category = Security.sanitizeInput(String(document.getElementById('clothes-product-category')?.value || ''), { maxLength: 60 }).trim();
  const note = Security.sanitizeInput(String(document.getElementById('clothes-product-note')?.value || ''), { maxLength: 500 }).trim();
  const costUSD = clothesParseMoney(document.getElementById('clothes-product-cost')?.value);
  const priceLYD = clothesParseMoney(document.getElementById('clothes-product-price')?.value);

  // Normalize variants: trim, drop fully-empty rows, merge duplicate color+size
  const merged = new Map();
  // A product sold without colour/size owns a ('','') variant; dropping that
  // "empty" row after it sold out made every later edit a 409.
  const _editingIdEarly = String(document.getElementById('clothes-product-editing-id')?.value || '').trim();
  const _editTargetEarly = _editingIdEarly ? getVisibleClothesProducts().find(p => p.id === _editingIdEarly) : null;
  const keepsUnspecified = !!(_editTargetEarly && (_editTargetEarly.variants || []).some(x => !String(x?.color || '').trim() && !String(x?.size || '').trim()));
  for (const v of _clothesTempVariants) {
    const color = String(v?.color || '').trim();
    const size = String(v?.size || '').trim();
    const qty = Math.max(0, Math.floor(Number(v?.qty) || 0));
    if (!color && !size && qty === 0 && !keepsUnspecified) continue;
    const key = `${color.toLowerCase()}|${size.toLowerCase()}`;
    if (merged.has(key)) {
      merged.get(key).qty += qty;
    } else {
      merged.set(key, { color, size, qty });
    }
  }
  const variants = Array.from(merged.values());

  const editingId = String(document.getElementById('clothes-product-editing-id')?.value || '').trim();
  const editTarget = editingId ? getVisibleClothesProducts().find(p => p.id === editingId) : null;
  // Editing a record that vanished (deleted on another device mid-edit) must
  // NOT silently create a duplicate — abort and tell the user to reopen.
  if (editingId && !editTarget) {
    showNotification(isAr ? 'تعذّر الحفظ' : 'Cannot save', isAr ? 'تم حذف هذا المنتج. أعد فتح القائمة.' : 'This product was deleted. Please reopen the list.', 'error');
    return false;
  }

  const payload = { name, category, note, photo: _clothesTempPhoto, costUSD, priceLYD, variants };
  // An untouched photo stays out of the update: the server keeps its copy, so
  // a lean record (no bytes) can never wipe the stored photo.
  if (editTarget && !_clothesPhotoDirty) delete payload.photo;

  if (editTarget) {
    const saved = await updateRecord(state.clothesProducts, editTarget.id, payload, _clothesEditBaseline || undefined);
    if (!saved) return false;
    showNotification(isAr ? 'تم الحفظ' : 'Saved', isAr ? 'تم تحديث المنتج بنجاح.' : 'Product updated successfully.', 'success');
  } else {
    const saved = await addRecord(state.clothesProducts, { ...payload, id: (_clothesDraftId ||= Security.generateSecureId('clothesProducts')), createdAt: new Date().toISOString() });
    if (!saved) return false;
    showNotification(isAr ? 'تمت الإضافة' : 'Added', isAr ? 'تمت إضافة المنتج بنجاح.' : 'Product added successfully.', 'success');
  }
  return true;
}

// ------------------------------------------
// SHIPMENTS TAB — incoming goods from abroad
// ------------------------------------------
// Rules that keep stock honest:
// - Stock is added ONLY when a shipment's status becomes 'Received'
//   (stockApplied flag makes this happen exactly once).
// - Moving a Received shipment back to an earlier status removes the same
//   quantities again (mistake correction, fully reversible).
// - A Received shipment cannot be edited or deleted — move its status back
//   first. This prevents silent stock drift.

const CLOTHES_SHIPMENT_STATUSES = [
  { id: 'Ordered', label: 'Ordered', labelAr: 'مطلوبة', badge: 'bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-300' },
  { id: 'Shipped', label: 'Shipped', labelAr: 'مشحونة', badge: 'bg-blue-100 text-blue-700 dark:bg-blue-900/30 dark:text-blue-300' },
  { id: 'Arrived', label: 'Arrived', labelAr: 'وصلت', badge: 'bg-amber-100 text-amber-700 dark:bg-amber-900/30 dark:text-amber-300' },
  { id: 'Received', label: 'Received', labelAr: 'استُلمت', badge: 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-300' }
];
const CLOTHES_SHIPMENTS_PAGE_SIZE = 30;

let _clothesShipmentSearch = '';
let _clothesShipmentStatusFilter = 'all';
let _clothesShipmentsShowLimit = CLOTHES_SHIPMENTS_PAGE_SIZE;
let _clothesShipmentsFilterFingerprint = '';

function getVisibleClothesShipments() {
  return _clothesScopeToOwner(state.clothesShipments, 'clothesShipments');
}

function clothesShipmentStatusMeta(statusId) {
  return CLOTHES_SHIPMENT_STATUSES.find(s => s.id === statusId) || CLOTHES_SHIPMENT_STATUSES[0];
}

// Product name lookup that still works for deleted products (history display)
function clothesProductNameById(productId) {
  const p = (state.clothesProducts || []).find(x => x.id === productId);
  return p ? String(p.name || '') : (clothesIsAr() ? '(منتج محذوف)' : '(deleted product)');
}

function getClothesShipmentTotals(s) {
  const lines = Array.isArray(s?.lines) ? s.lines : [];
  let pieces = 0;
  let goodsUSD = 0;
  for (const line of lines) {
    const qty = Math.max(0, Math.floor(Number(line?.qty) || 0));
    pieces += qty;
    goodsUSD += qty * (Number(line?.unitCostUSD) || 0);
  }
  goodsUSD = Math.round(goodsUSD * 100) / 100;
  const shippingUSD = Math.round((Number(s?.shippingCostUSD) || 0) * 100) / 100;
  const totalUSD = Math.round((goodsUSD + shippingUSD) * 100) / 100;
  return { pieces, goodsUSD, shippingUSD, totalUSD };
}

// Add (sign=+1) or remove (sign=-1) a shipment's quantities in product stock.
// One updateRecord per product so every change syncs like any other edit.
async function applyClothesShipmentStockDelta(shipment, sign) {
  const lines = Array.isArray(shipment?.lines) ? shipment.lines : [];
  const byProduct = new Map();
  for (const line of lines) {
    const pid = String(line?.productId || '');
    if (!pid) continue;
    if (!byProduct.has(pid)) byProduct.set(pid, []);
    byProduct.get(pid).push(line);
  }
  for (const [pid, productLines] of byProduct) {
    const product = getVisibleClothesProducts().find(p => p.id === pid);
    if (!product) continue; // product deleted — nothing to update
    const variants = (Array.isArray(product.variants) ? product.variants : []).map(v => ({ ...v }));
    for (const line of productLines) {
      const qty = Math.max(0, Math.floor(Number(line?.qty) || 0));
      if (qty === 0) continue;
      const color = String(line?.color || '').trim();
      const size = String(line?.size || '').trim();
      const match = variants.find(v =>
        String(v?.color || '').trim().toLowerCase() === color.toLowerCase() &&
        String(v?.size || '').trim().toLowerCase() === size.toLowerCase()
      );
      if (match) {
        match.qty = Math.max(0, Math.floor(Number(match.qty) || 0) + sign * qty);
      } else if (sign > 0) {
        variants.push({ color, size, qty });
      }
    }
    const saved = await updateRecord(state.clothesProducts, pid, { variants });
    if (!saved) return false;
  }
  return true;
}

// Which of a shipment's lines can NOT be fully removed from stock because the
// pieces were already sold (current variant stock < the shipment's quantity).
// Aggregates per product+variant so multiple lines don't mis-report.
function _clothesShipmentUnreceiveShortfall(shipment) {
  const need = new Map(); // pid||color||size -> {productId, color, size, qty}
  (Array.isArray(shipment?.lines) ? shipment.lines : []).forEach(line => {
    const color = String(line?.color || '').trim();
    const size = String(line?.size || '').trim();
    const key = `${line?.productId || ''}||${color.toLowerCase()}||${size.toLowerCase()}`;
    const prev = need.get(key) || { productId: line?.productId || '', color, size, qty: 0 };
    prev.qty += Math.max(0, Math.floor(Number(line?.qty) || 0));
    need.set(key, prev);
  });
  const out = [];
  for (const { productId, color, size, qty } of need.values()) {
    if (qty === 0) continue;
    const product = (state.clothesProducts || []).find(p => p && p.id === productId);
    const variants = Array.isArray(product?.variants) ? product.variants : [];
    const match = variants.find(v =>
      String(v?.color || '').trim().toLowerCase() === color.toLowerCase() &&
      String(v?.size || '').trim().toLowerCase() === size.toLowerCase()
    );
    const available = match ? Math.max(0, Math.floor(Number(match.qty) || 0)) : 0;
    if (available < qty) {
      const variant = [color, size].filter(Boolean).join('/');
      const name = product ? String(product.name || '') : clothesProductNameById(productId);
      out.push(`${name}${variant ? ' ' + variant : ''}: ${clothesIsAr() ? 'المتوفر' : 'in stock'} ${available}, ${clothesIsAr() ? 'يلزم إرجاع' : 'need to remove'} ${qty}`);
    }
  }
  return out;
}

async function setClothesShipmentStatus(shipmentId, newStatus, sure, back) {
  if (!clothesCanUse()) return;
  const isAr = clothesIsAr();
  if (!CLOTHES_SHIPMENT_STATUSES.some(s => s.id === newStatus)) return;
  const shipment = getVisibleClothesShipments().find(s => s.id === shipmentId);
  if (!shipment || shipment.status === newStatus) return;

  const before = shipment.status;
  const receiving = newStatus === 'Received' && !shipment.stockApplied;
  const unreceiving = shipment.status === 'Received' && newStatus !== 'Received' && shipment.stockApplied;
  if (receiving) {
    // Asked once; after a yes every check above runs again on the shipment as it is then.
    if (!sure) {
      // The question shows the numbers, before and after, for each colour and size (DESIGN.md T12).
      const change = clothesShipmentStockChange(shipment, 1), name = shipment.ref ? (isAr ? `\u2068${shipment.ref}\u2069` : shipment.ref) : (isAr ? 'هذه الشحنة' : 'this shipment');
      if (await appConfirm([isAr ? `استلام ${name} في المخزون؟` : `Receive ${name} into stock?`,
        isAr ? `ستُضاف ${change.pieces} قطعة إلى المخزون.` : `${change.pieces} pieces will be added to stock.`, ...change.lines].join('\n'),
      isAr ? `استلام ${change.pieces} قطعة` : `Receive ${change.pieces} pieces`)) return setClothesShipmentStatus(shipmentId, newStatus, true);
      updateClothesShipmentsFiltered(); return;
    }
  } else if (unreceiving) {
    // Un-receiving removes this shipment's pieces from stock. If some of those
    // pieces were already SOLD, the removal would floor at zero and silently
    // under-remove — and a later order cancel would then restore full
    // quantities, inventing phantom stock. Block it: the sale must be reversed
    // first so the pieces are physically back before the shipment is undone.
    const short = _clothesShipmentUnreceiveShortfall(shipment);
    if (short.length) {
      showNotification(
        isAr ? 'غير ممكن' : 'Not allowed',
        (isAr
          ? 'لا يمكن إرجاع هذه الشحنة لأن بعض قطعها بيعت بالفعل. ألغِ/أرجِع الطلبات التي باعتها أولاً:\n\n'
          : 'Cannot un-receive: some of its pieces are already sold. Cancel/return the orders that sold them first:\n\n') + short.join('\n'),
        'error'
      );
      updateClothesShipmentsFiltered();
      return;
    }
    if (!sure) {
      const change = clothesShipmentStockChange(shipment, -1), name = shipment.ref ? (isAr ? `\u2068${shipment.ref}\u2069` : shipment.ref) : (isAr ? 'هذه الشحنة' : 'this shipment');
      const back = clothesShipmentStatusMeta(newStatus);
      if (await appConfirm([isAr ? `إرجاع ${name} إلى «${back.labelAr}»؟` : `Move ${name} back to ${back.label}?`,
        isAr ? `ستُخصم ${change.pieces} قطعة من المخزون مرة أخرى.` : `${change.pieces} pieces will be taken out of stock again.`, ...change.lines].join('\n'),
      isAr ? `خصم ${change.pieces} قطعة` : `Take out ${change.pieces} pieces`)) return setClothesShipmentStatus(shipmentId, newStatus, true);
      updateClothesShipmentsFiltered(); return;
    }
  }

  if (isServerModeEnabled()) {
    // The server moves the stock and the status in ONE transaction. Moving
    // the stock here first and then PATCHing the shipment was refused by the
    // server (405) after the stock had already changed — and a retry moved
    // it again.
    // One key per identical attempt (as orders keep one): a re-press after a lost answer replays the
    // committed change. A new key per press met the version it had itself moved and was refused as
    // "changed on another device".
    let attempt = null;
    try {
      const expectedLastModified = Number(shipment._lastModified) || 0;
      attempt = getClothesOrderMutationAttempt('shipment-status', shipmentId, expectedLastModified, { status: newStatus });
      const response = await apiMutateClothesShipment({
        action: 'status',
        shipmentId: String(shipmentId),
        status: newStatus,
        expectedLastModified,
        idempotencyKey: attempt.idempotencyKey
      });
      applyClothesShipmentMutationResponse(response);
      completeClothesOrderMutationAttempt(attempt);
    } catch (e) {
      showClothesShipmentMutationError(e);
      updateClothesShipmentsFiltered();
      return;
    }
  } else {
    const updates = { status: newStatus };
    if (receiving) {
      if (!await applyClothesShipmentStockDelta(shipment, 1)) return;
      updates.stockApplied = true;
      updates.receivedAt = new Date().toISOString();
    } else if (unreceiving) {
      if (!await applyClothesShipmentStockDelta(shipment, -1)) return;
      updates.stockApplied = false;
      updates.receivedAt = null;
    }
    const saved = await updateRecord(state.clothesShipments, shipmentId, updates);
    if (!saved) return;
  }
  const meta = clothesShipmentStatusMeta(newStatus);
  showNotification(
    isAr ? 'تم التحديث' : 'Updated',
    isAr ? `حالة الشحنة الآن: ${meta.labelAr}` : `Shipment status is now: ${meta.label}`,
    'success',
    // "Undo" for a step that moved no stock: the way back "More" already offers. Receiving and un-receiving ask first.
    // A step taken back with "Undo" confirms itself and offers nothing further (as a receipt's way back does).
    receiving || unreceiving || back ? null : undoAction(() => setClothesShipmentStatus(shipmentId, before, false, true))
  );
  updateClothesShipmentsFiltered();
}

async function deleteClothesShipment(id, sure) {
  if (!clothesCanUse()) return;
  const isAr = clothesIsAr();
  const shipment = getVisibleClothesShipments().find(s => s.id === id);
  if (!shipment) return;
  if (shipment.status === 'Received') {
    showNotification(
      isAr ? 'غير ممكن' : 'Not allowed',
      isAr ? 'لا يمكن حذف شحنة مستلمة — أرجع حالتها أولاً حتى يُخصم مخزونها.' : 'Cannot delete a Received shipment — move its status back first so its stock is removed.',
      'error'
    );
    return;
  }
  if (!sure) return await appConfirm(isAr ? 'هل تريد حذف هذه الشحنة؟' : 'Delete this shipment?', 'delete') && deleteClothesShipment(id, true);
  if (isServerModeEnabled()) {
    let attempt = null;
    try {
      const expectedLastModified = Number(shipment._lastModified) || 0;
      attempt = getClothesOrderMutationAttempt('shipment-delete', id, expectedLastModified, { delete: true });  // a re-press replays (as the status change)
      const response = await apiMutateClothesShipment({
        action: 'delete',
        shipmentId: String(id),
        expectedLastModified,
        idempotencyKey: attempt.idempotencyKey
      });
      applyClothesShipmentMutationResponse(response);
      completeClothesOrderMutationAttempt(attempt);
    } catch (e) {
      showClothesShipmentMutationError(e, 'delete');
      return;
    }
  } else {
    const deleted = await deleteRecord(state.clothesShipments, id);
    if (!deleted) return;
  }
  showNotification(isAr ? 'تم الحذف' : 'Deleted', isAr ? 'تم حذف الشحنة.' : 'Shipment deleted.', 'success');
  updateClothesShipmentsFiltered();
}

function loadMoreClothesShipments() {
  _clothesShipmentsShowLimit += CLOTHES_SHIPMENTS_PAGE_SIZE;
  updateClothesShipmentsFiltered();
}

function onClothesShipmentSearchInput(el) {
  _clothesShipmentSearch = Security.sanitizeInput(String(el?.value || ''), { maxLength: 200 });
  if (window._clothesShipmentSearchTimer) clearTimeout(window._clothesShipmentSearchTimer);
  window._clothesShipmentSearchTimer = setTimeout(() => updateClothesShipmentsFiltered(), 80);
}

function setClothesShipmentStatusFilter(value) {
  _clothesShipmentStatusFilter = String(value || 'all');
  updateClothesShipmentsFiltered();
}

// The shipments the search leaves, whatever their status: what the status tabs count.
function getSearchedClothesShipments() {
  // foldSearchText on BOTH sides (Arabic digits + unhamza'd spellings).
  const q = foldSearchText(_clothesShipmentSearch.trim());
  let items = getVisibleClothesShipments();
  if (q) {
    items = items.filter(s => {
      if (foldSearchText(s.ref).includes(q)) return true;
      if (foldSearchText(s.supplier).includes(q)) return true;
      const lines = Array.isArray(s.lines) ? s.lines : [];
      return lines.some(line => foldSearchText(clothesProductNameById(line.productId)).includes(q));
    });
  }
  return items;
}

function getFilteredClothesShipments() {
  const items = getSearchedClothesShipments();
  return _clothesShipmentStatusFilter === 'all' ? items : items.filter(s => s.status === _clothesShipmentStatusFilter);
}

// The status filter as tabs with counts (DESIGN.md 7.5): each says how many shipments it would list.
function renderClothesShipmentTabs() {
  const isAr = clothesIsAr(), searched = getSearchedClothesShipments();
  return renderQuickTabs('clothes-shipment-tabs', isAr ? 'حالة الشحنة' : 'Shipment status', _clothesShipmentStatusFilter, [
    ['all', "setClothesShipmentStatusFilter('all')", isAr ? 'الكل' : 'All', searched.length],
    ...CLOTHES_SHIPMENT_STATUSES.map(st => [st.id, `setClothesShipmentStatusFilter('${st.id}')`, isAr ? st.labelAr : st.label, searched.filter(s => s.status === st.id).length])
  ]);
}

function updateClothesShipmentsFiltered() {
  const container = document.querySelector('main');
  if (!container || state.currentView !== 'clothes-system' || _clothesActiveTab !== 'shipments') {
    render();
    return;
  }
  const template = document.createElement('template');
  template.innerHTML = renderClothesShipmentsTab();
  const newStats = template.content.querySelector('#clothes-shipments-stats');
  const newGrid = template.content.querySelector('#clothes-shipments-grid');
  const newTabs = template.content.querySelector('#clothes-shipment-tabs');
  const curStats = document.getElementById('clothes-shipments-stats');
  const curGrid = document.getElementById('clothes-shipments-grid');
  const curTabs = document.getElementById('clothes-shipment-tabs');
  if (newStats && curStats) curStats.innerHTML = newStats.innerHTML;
  if (newTabs && curTabs) curTabs.innerHTML = newTabs.innerHTML;
  if (newGrid && curGrid) curGrid.innerHTML = newGrid.innerHTML;
  if (typeof IconQueue !== 'undefined') IconQueue.schedule(container);
  else lucide.createIcons();
}

function renderClothesShipmentsTab() {
  const isAr = clothesIsAr();
  const all = getVisibleClothesShipments();
  const filtered = getFilteredClothesShipments();

  const fingerprint = JSON.stringify([_clothesShipmentSearch, _clothesShipmentStatusFilter]);
  if (fingerprint !== _clothesShipmentsFilterFingerprint) {
    _clothesShipmentsFilterFingerprint = fingerprint;
    _clothesShipmentsShowLimit = CLOTHES_SHIPMENTS_PAGE_SIZE;
  }
  const shown = filtered.slice(0, _clothesShipmentsShowLimit);
  const remaining = Math.max(0, filtered.length - shown.length);

  // Stats: money still on the way vs already received
  let inTransitCount = 0, inTransitUSD = 0, receivedCount = 0, receivedUSD = 0;
  for (const s of all) {
    const t = getClothesShipmentTotals(s);
    if (s.status === 'Received') { receivedCount++; receivedUSD += t.totalUSD; }
    else { inTransitCount++; inTransitUSD += t.totalUSD; }
  }
  inTransitUSD = Math.round(inTransitUSD * 100) / 100;
  receivedUSD = Math.round(receivedUSD * 100) / 100;

  const statCard = (icon, label, value, gradient) => `
    <div class="clothes-kpi-card clothes-kpi-layout glass-panel rounded-2xl p-4 flex items-center gap-3">
      <div class="w-11 h-11 rounded-xl bg-gradient-to-br ${gradient} flex items-center justify-center shadow-lg shrink-0">
        <i data-lucide="${icon}" class="w-5 h-5 text-white"></i>
      </div>
      <div class="min-w-0">
        <div class="text-xs text-slate-500 dark:text-slate-400">${label}</div>
        <div class="clothes-kpi-value text-lg font-bold text-slate-800 dark:text-white">${value}</div>
      </div>
    </div>
  `;

  return `
    <div>
      <div id="clothes-shipments-stats" class="grid grid-cols-2 lg:grid-cols-4 gap-4 mb-6">
        ${statCard('plane', isAr ? 'في الطريق' : 'On the way', String(inTransitCount), 'from-blue-500 to-cyan-500')}
        ${statCard('banknote', isAr ? 'قيمة ما في الطريق' : 'Value on the way', clothesFmtUSD(inTransitUSD), 'from-amber-400 to-orange-500')}
        ${statCard('package-check', isAr ? 'شحنات مستلمة' : 'Received shipments', String(receivedCount), 'from-emerald-500 to-green-500')}
        ${statCard('boxes', isAr ? 'قيمة المستلم' : 'Received value', clothesFmtUSD(receivedUSD), 'from-rose-500 to-pink-500')}
      </div>

      <div class="flex flex-col sm:flex-row gap-3 mb-6">
        <div class="relative flex-1">
          <i data-lucide="search" class="w-4 h-4 absolute top-1/2 -translate-y-1/2 ${isAr ? 'right-4' : 'left-4'} text-slate-400"></i>
          <input
            type="text"
            id="clothes-shipment-search"
            value="${Security.escapeHtml(_clothesShipmentSearch)}"
            oninput="onClothesShipmentSearchInput(this)"
            placeholder="${isAr ? 'ابحث بالمرجع أو المورد أو المنتج...' : 'Search by reference, supplier or product...'}"
            class="w-full glass-input ${isAr ? 'pr-11 pl-4' : 'pl-11 pr-4'} py-2.5 rounded-xl"
          />
        </div>
        ${isPackagedMobileApp() ? '' : `<button type="button" onclick="exportClothesShipmentsCSV()" class="glass-panel px-3 py-2.5 rounded-xl text-sm font-bold text-slate-600 dark:text-slate-300 hover:text-rose-600 flex items-center justify-center gap-2" title="${isAr ? 'تصدير CSV (إكسل)' : 'Export CSV (Excel)'}">
          <i data-lucide="download" class="w-4 h-4"></i><span>${isAr ? 'تصدير CSV' : 'Export CSV'}</span>
        </button>`}
        <button type="button" onclick="showClothesShipmentModal()" class="clothes-primary px-5 py-2.5 rounded-xl font-bold shadow-lg hover:shadow-xl flex items-center justify-center gap-2">
          <i data-lucide="plus" class="w-4 h-4"></i>
          ${isAr ? 'إضافة شحنة' : 'Add Shipment'}
        </button>
      </div>
      <div class="clothes-tabs">${renderClothesShipmentTabs()}</div>

      <div id="clothes-shipments-grid">
        ${shown.length === 0 ? `
          <div class="glass-panel rounded-2xl p-12 text-center">
            <div class="w-16 h-16 mx-auto rounded-2xl bg-gradient-to-br from-rose-500 to-pink-500 flex items-center justify-center mb-4 shadow-xl opacity-80">
              <i data-lucide="plane" class="w-8 h-8 text-white"></i>
            </div>
            <h3 class="text-lg font-bold text-slate-800 dark:text-white mb-1">
              ${all.length === 0 ? (isAr ? 'لا توجد شحنات بعد' : 'No shipments yet') : (isAr ? 'لا توجد نتائج' : 'No results')}
            </h3>
            <p class="text-sm text-slate-500 dark:text-slate-400">
              ${all.length === 0
                ? (isAr ? 'أضف شحنة عندما تشتري بضاعة من الخارج.' : 'Add a shipment when you buy goods from abroad.')
                : (isAr ? 'جرّب بحثاً أو فلتراً آخر.' : 'Try a different search or filter.')}
            </p>
          </div>
        ` : `
          <div class="text-sm text-slate-500 dark:text-slate-400 mb-3">
            ${isAr ? `عرض ${shown.length} من ${filtered.length} شحنة` : `Showing ${shown.length} of ${filtered.length} shipments`}
          </div>
          <div class="grid grid-cols-1 md:grid-cols-2 gap-4">
            ${shown.map(s => renderClothesShipmentCard(s)).join('')}
          </div>
          ${remaining > 0 ? `
            <div class="text-center mt-6">
              <button onclick="loadMoreClothesShipments()" class="glass-panel px-6 py-2.5 rounded-xl font-medium text-slate-600 dark:text-slate-300 hover:text-rose-600">
                ${isAr ? `عرض المزيد (${remaining} متبقي)` : `Load more (${remaining} remaining)`}
              </button>
            </div>
          ` : ''}
        `}
      </div>
    </div>
  `;
}

// The stage, the next step as a button, "More" for the rest (DESIGN.md T12). Before, each card had a dropdown
// that set any status at once and two icons with no words.
const CLOTHES_SHIPMENT_NEXT = { Ordered: ['Shipped', 'Mark shipped', 'تم الشحن'], Shipped: ['Arrived', 'Mark arrived', 'وصلت الشحنة'], Arrived: ['Received', 'Receive into stock', 'استلام في المخزون'] };
const CLOTHES_ORDER_NEXT = { New: ['On the way', 'Mark on the way', 'خرج للتوصيل'], 'On the way': ['Delivered', 'Mark delivered', 'تم التسليم'] };

function clothesMenuLine(call, icon, words, danger) {
  return `<button type="button" onclick="${call}"${danger ? ' class="frame-danger"' : ''}><i data-lucide="${icon}"></i><span>${words}</span></button>`;
}

function clothesMoreMenu(lines) {
  return `<details class="frame-menu row-menu"><summary>${clothesIsAr() ? 'المزيد' : 'More'}<i data-lucide="chevron-down"></i></summary><div class="frame-menu-list">${lines.join('')}</div></details>`;
}

// Where a shipment stands among its four stages.
function renderClothesShipmentStages(statusId) {
  const isAr = clothesIsAr();
  const at = Math.max(0, CLOTHES_SHIPMENT_STATUSES.findIndex(st => st.id === statusId));
  const last = CLOTHES_SHIPMENT_STATUSES.length - 1;
  const now = CLOTHES_SHIPMENT_STATUSES[at];
  return `<ol class="clothes-stages" aria-label="${isAr ? `المرحلة ${at + 1} من ${last + 1}: ${now.labelAr}` : `Stage ${at + 1} of ${last + 1}: ${now.label}`}">${CLOTHES_SHIPMENT_STATUSES.map((st, index) => {
    const done = index < at || at === last;
    return `<li class="${done ? 'is-done' : ''}${index === at ? ' is-now' : ''}"${index === at ? ' aria-current="step"' : ''}><span>${done ? '<i data-lucide="check"></i>' : index + 1}</span>${isAr ? st.labelAr : st.label}</li>`;
  }).join('')}</ol>`;
}

// What receiving (sign 1) or un-receiving (sign -1) does to the stock, one line for each colour and size:
// "Kids Hoodie · Grey · 8Y: 0 → 20 pieces". pieces counts only what moves (a deleted product has no stock).
function clothesShipmentStockChange(shipment, sign) {
  const isAr = clothesIsAr(), arrow = isAr ? '←' : '→';
  const piece = text => (isAr ? `\u2068${text}\u2069` : text);  // a name keeps its own direction inside an Arabic line
  const need = new Map();
  (Array.isArray(shipment?.lines) ? shipment.lines : []).forEach(line => {
    const qty = Math.max(0, Math.floor(Number(line?.qty) || 0));
    if (!qty) return;
    const color = String(line?.color || '').trim(), size = String(line?.size || '').trim();
    const key = `${line?.productId || ''}||${color.toLowerCase()}||${size.toLowerCase()}`;
    const prev = need.get(key) || { productId: line?.productId || '', color, size, qty: 0 };
    prev.qty += qty;
    need.set(key, prev);
  });
  const lines = [];
  let pieces = 0;
  for (const { productId, color, size, qty } of need.values()) {
    const product = getVisibleClothesProducts().find(p => p && p.id === productId);
    const name = piece([clothesProductNameById(productId), color, size].filter(Boolean).join(' · '));
    if (!product) { lines.push(`${name} ×${qty}`); continue; }
    const at = findClothesVariantIndex(product, color, size);
    const before = at >= 0 ? Math.max(0, Math.floor(Number(product.variants[at].qty) || 0)) : 0;
    pieces += qty;
    lines.push(`${name}: ${before} ${arrow} ${Math.max(0, before + sign * qty)} ${isAr ? 'قطعة' : 'pieces'}`);
  }
  return { pieces, lines: lines.length > 8 ? [...lines.slice(0, 8), isAr ? `و${lines.length - 8} أخرى` : `and ${lines.length - 8} more`] : lines };
}

function renderClothesShipmentCard(s) {
  const isAr = clothesIsAr();
  const meta = clothesShipmentStatusMeta(s.status);
  const totals = getClothesShipmentTotals(s);
  const lines = Array.isArray(s.lines) ? s.lines : [];
  const isReceived = s.status === 'Received';
  const id = Security.escapeHtml(String(s.id));

  const lineSummary = lines.slice(0, 3).map(line => {
    const bits = [clothesProductNameById(line.productId)];
    const variant = [line.color, line.size].map(x => String(x || '').trim()).filter(Boolean).join('/');
    if (variant) bits.push(variant);
    return `${Security.escapeHtml(bits.join(' '))} ×${Math.max(0, Math.floor(Number(line.qty) || 0))}`;
  }).join(isAr ? '، ' : ', ') + (lines.length > 3 ? (isAr ? ` +${lines.length - 3} أخرى` : ` +${lines.length - 3} more`) : '');

  const next = CLOTHES_SHIPMENT_NEXT[meta.id];
  const more = CLOTHES_SHIPMENT_STATUSES.filter(st => st.id !== meta.id && !(next && st.id === next[0]))
    .map(st => clothesMenuLine(`setClothesShipmentStatus('${id}', '${st.id}')`, st.id === 'Received' ? 'package-check' : 'corner-up-left', isAr ? `الحالة: ${st.labelAr}` : `Set status: ${st.label}`));
  if (isReceived) {
    more.push(`<p class="clothes-lock"><i data-lucide="lock"></i><span>${isAr ? 'أرجع الحالة أولاً للتعديل أو الحذف.' : 'Move the status back to edit or delete.'}</span></p>`);
  } else {
    more.push(clothesMenuLine(`editClothesShipment('${id}')`, 'pencil', isAr ? 'تعديل' : 'Edit'));
    more.push(clothesMenuLine(`deleteClothesShipment('${id}')`, 'trash-2', isAr ? 'حذف' : 'Delete', true));
  }

  return `
    <div class="glass-panel rounded-2xl p-5" data-clothes-shipment="${id}">
      <div class="clothes-card-top">
        <div class="min-w-0">
          <h4 class="font-bold text-slate-800 dark:text-white truncate">
            ${Security.escapeHtml(s.ref || (isAr ? 'شحنة' : 'Shipment'))}
          </h4>
          ${s.supplier ? `<p class="text-sm text-slate-500 dark:text-slate-400 truncate">${Security.escapeHtml(s.supplier)}</p>` : ''}
        </div>
        <span class="px-2.5 py-1 rounded-full text-xs font-bold whitespace-nowrap ${meta.badge}">
          ${isAr ? meta.labelAr : meta.label}
        </span>
      </div>

      ${renderClothesShipmentStages(meta.id)}

      <div class="mt-3 space-y-1.5 text-sm">
        <div class="flex justify-between gap-2">
          <span class="text-slate-500 dark:text-slate-400">${isAr ? 'تاريخ الطلب' : 'Ordered'}</span>
          <span class="font-medium text-slate-700 dark:text-slate-200">${Security.escapeHtml(fmtDay(s.orderedAt) || s.orderedAt || '—')}</span>
        </div>
        <div class="flex justify-between gap-2">
          <span class="text-slate-500 dark:text-slate-400">${isAr ? 'القطع' : 'Pieces'}</span>
          <span class="font-medium text-slate-700 dark:text-slate-200">${totals.pieces}</span>
        </div>
        <div class="flex justify-between gap-2">
          <span class="text-slate-500 dark:text-slate-400">${isAr ? 'البضاعة + الشحن' : 'Goods + shipping'}</span>
          <span class="font-medium text-slate-700 dark:text-slate-200">${clothesFmtUSD(totals.goodsUSD)} + ${clothesFmtUSD(totals.shippingUSD)}</span>
        </div>
        <div class="flex justify-between gap-2">
          <span class="text-slate-500 dark:text-slate-400">${isAr ? 'الإجمالي' : 'Total'}</span>
          <span class="font-bold text-rose-600 dark:text-rose-400">${clothesFmtUSD(totals.totalUSD)}</span>
        </div>
        ${s.receivedAt ? `
        <div class="flex justify-between gap-2">
          <span class="text-slate-500 dark:text-slate-400">${isAr ? 'تاريخ الاستلام' : 'Received at'}</span>
          <span class="font-medium text-emerald-600 dark:text-emerald-400">${Security.escapeHtml(fmtDay(s.receivedAt))}</span>
        </div>` : ''}
      </div>

      ${lines.length ? `<p class="mt-3 text-xs text-slate-500 dark:text-slate-400">${lineSummary}</p>` : ''}
      ${s.note ? `<p class="mt-2 text-xs text-slate-400 dark:text-slate-500 line-clamp-2">${Security.escapeHtml(s.note)}</p>` : ''}

      <div class="clothes-actions">
        ${next ? `<button type="button" onclick="setClothesShipmentStatus('${id}', '${next[0]}')" class="management-button is-primary" data-clothes-next="${next[0]}">${isAr ? next[2] : next[1]}</button>` : ''}
        ${clothesMoreMenu(more)}
      </div>
    </div>
  `;
}

// ------------------------------------------
// SHIPMENT MODAL (add / edit)
// ------------------------------------------

// Variant helpers shared by shipment + order line editors.
// "Pick, don't type": color/size come from a dropdown fed by the chosen
// product, so a typo can never send stock to the wrong place.
function clothesVariantOptionLabel(v, withStock) {
  const isAr = clothesIsAr();
  const label = [v?.color, v?.size].map(x => String(x || '').trim()).filter(Boolean).join(' · ') || (isAr ? 'بدون تحديد' : 'unspecified');
  if (!withStock) return label;
  const qty = Math.max(0, Math.floor(Number(v?.qty) || 0));
  return `${label} (${qty} ${isAr ? 'متبقي' : 'left'})`;
}

function findClothesVariantIndex(product, color, size) {
  const variants = Array.isArray(product?.variants) ? product.variants : [];
  const c = String(color || '').trim().toLowerCase();
  const s = String(size || '').trim().toLowerCase();
  return variants.findIndex(v =>
    String(v?.color || '').trim().toLowerCase() === c &&
    String(v?.size || '').trim().toLowerCase() === s
  );
}

// A picker option names its colour + size, never a list position: live sync
// may remove or reorder the product's rows while the form is open.
function clothesVariantKey(v) {
  return `k:${encodeURIComponent(String(v?.color || ''))}|${encodeURIComponent(String(v?.size || ''))}`;
}

// The picked option's variant as the product has it NOW, or null with a
// notice when another device removed it (the line is then cleared).
function clothesPickedVariant(product, value) {
  const m = /^k:([^|]*)\|(.*)$/.exec(String(value || ''));
  let v = null;
  try {
    if (m) v = (Array.isArray(product?.variants) ? product.variants : [])[findClothesVariantIndex(product, decodeURIComponent(m[1]), decodeURIComponent(m[2]))] || null;
  } catch (_) { v = null; }
  if (!v) {
    const isAr = clothesIsAr();
    showNotification(isAr ? 'تغيّرت القائمة' : 'List changed',
      isAr ? 'تغيّرت ألوان ومقاسات هذا المنتج على جهاز آخر. اختر من جديد.' : 'This product\'s colors/sizes changed on another device. Pick again.', 'warning');
  }
  return v;
}

let _clothesTempShipLines = [];

function showClothesShipmentModal() {
  if (!clothesCanUse()) return;
  state.activeModal = 'clothes-shipment';
  state.modalData = null;
  _clothesDraftId = '';
  _clothesTempShipLines = [{ productId: '', color: '', size: '', qty: 0, unitCostUSD: '' }];
  updateUrlParams({ modal: 'clothes-shipment', id: 'new' }); // URL tracking
  renderModal();
}

function editClothesShipment(id) {
  if (!clothesCanUse()) return;
  const shipment = getVisibleClothesShipments().find(s => s.id === id);
  if (!shipment) return;
  if (shipment.status === 'Received') {
    showNotification(
      clothesIsAr() ? 'غير ممكن' : 'Not allowed',
      clothesIsAr() ? 'لا يمكن تعديل شحنة مستلمة — أرجع حالتها أولاً.' : 'Cannot edit a Received shipment — move its status back first.',
      'error'
    );
    return;
  }
  state.activeModal = 'clothes-shipment';
  state.modalData = shipment;
  updateUrlParams({ modal: 'clothes-shipment', id }); // URL tracking
  const lines = Array.isArray(shipment.lines) ? shipment.lines : [];
  _clothesTempShipLines = lines.length
    ? lines.map(l => ({
        productId: String(l?.productId || ''),
        color: String(l?.color || ''),
        size: String(l?.size || ''),
        qty: Math.max(0, Math.floor(Number(l?.qty) || 0)),
        unitCostUSD: String(l?.unitCostUSD ?? '')
      }))
    : [{ productId: '', color: '', size: '', qty: 0, unitCostUSD: '' }];
  renderModal();
}

function renderClothesShipmentModal() {
  const isAr = clothesIsAr();
  const data = state.modalData || {};
  const isEdit = state.modalData !== null;

  return `
    <h2 class="text-2xl font-bold mb-4 flex items-center gap-2">
      <i data-lucide="plane" class="w-6 h-6 text-rose-500"></i>
      ${isEdit ? (isAr ? 'تعديل شحنة' : 'Edit Shipment') : (isAr ? 'إضافة شحنة' : 'Add Shipment')}
    </h2>
    <form id="modal-form" class="space-y-4 max-h-[70vh] overflow-y-auto custom-scrollbar ${isAr ? 'pl-2' : 'pr-2'}">
      <input type="hidden" id="clothes-shipment-editing-id" value="${Security.escapeHtml(String(isEdit ? (data.id || '') : ''))}" />
      <input type="hidden" id="clothes-shipment-editing-version" value="${isEdit ? (Number(data._lastModified) || 0) : 0}" />

      <div class="grid grid-cols-2 gap-3">
        <div>
          <label class="block text-sm font-medium mb-2">${isAr ? 'مرجع الشحنة' : 'Reference'}</label>
          <input type="text" id="clothes-shipment-ref" value="${Security.escapeHtml(data.ref || '')}" class="w-full glass-input px-4 py-2 rounded-xl" placeholder="${isAr ? 'مثال: شحنة تركيا يوليو' : 'e.g. Turkey July batch'}" />
        </div>
        <div>
          <label class="block text-sm font-medium mb-2">${isAr ? 'المورد / البلد' : 'Supplier / country'}</label>
          <input type="text" id="clothes-shipment-supplier" value="${Security.escapeHtml(data.supplier || '')}" class="w-full glass-input px-4 py-2 rounded-xl" placeholder="${isAr ? 'مثال: مورد إسطنبول' : 'e.g. Istanbul supplier'}" />
        </div>
      </div>

      <div class="grid grid-cols-2 gap-3">
        <div>
          <label class="block text-sm font-medium mb-2">${isAr ? 'تاريخ الطلب' : 'Order date'}</label>
          <input type="date" id="clothes-shipment-date" value="${Security.escapeHtml(data.orderedAt || getTodayDateString())}" class="w-full glass-input px-4 py-2 rounded-xl" />
        </div>
        <div>
          <label class="block text-sm font-medium mb-2">${isAr ? 'تكلفة الشحن (دولار)' : 'Shipping cost (USD)'}</label>
          <input type="text" inputmode="decimal" id="clothes-shipment-shipping" value="${Security.escapeHtml(String(data.shippingCostUSD ?? ''))}" oninput="sanitizeMoneyInput(this)" class="w-full glass-input px-4 py-2 rounded-xl" placeholder="0.00" />
        </div>
      </div>

      <div>
        <label class="block text-sm font-medium mb-2">${isAr ? 'محتويات الشحنة *' : 'Shipment contents *'}</label>
        <div id="clothes-ship-lines" class="space-y-2"></div>
        <button type="button" onclick="addClothesShipLine()" class="mt-2 flex items-center gap-1.5 text-sm font-medium text-rose-600 hover:text-rose-700">
          <i data-lucide="plus" class="w-4 h-4"></i>${isAr ? 'إضافة صنف' : 'Add item'}
        </button>
        <p class="mt-1 text-xs text-slate-400 dark:text-slate-500">
          ${isAr ? 'أضف المنتج أولاً في تبويب البضاعة إن لم يكن موجوداً.' : 'If a product is missing, add it first in the Products tab.'}
        </p>
      </div>

      <div>
        <label class="block text-sm font-medium mb-2">${isAr ? 'ملاحظة' : 'Note'}</label>
        <textarea id="clothes-shipment-note" rows="2" class="w-full glass-input px-4 py-2 rounded-xl" placeholder="${isAr ? 'اختياري' : 'Optional'}">${Security.escapeHtml(data.note || '')}</textarea>
      </div>

      <div class="flex gap-3 pt-2">
        <button type="submit" class="flex-1 clothes-primary px-6 py-3 rounded-xl font-bold shadow-lg">
          ${isEdit ? (isAr ? 'حفظ التعديلات' : 'Save Changes') : (isAr ? 'إضافة الشحنة' : 'Add Shipment')}
        </button>
        <button type="button" onclick="closeModal()" class="flex-1 bg-slate-200 dark:bg-slate-700 px-6 py-3 rounded-xl font-bold hover:bg-slate-300 dark:hover:bg-slate-600">
          ${isAr ? 'إلغاء' : 'Cancel'}
        </button>
      </div>
    </form>
  `;
}

function refreshClothesShipLines() {
  const isAr = clothesIsAr();
  const wrap = document.getElementById('clothes-ship-lines');
  if (!wrap) return;
  const products = getVisibleClothesProducts();
  // Two rows per line keep these controls usable in narrow webviews:
  // row 1 = product + remove, row 2 = variant picker / qty / unit cost
  // (+ a color/size text row only when "new color/size" is chosen).
  const rowStyle = 'display:grid;gap:0.5rem;align-items:center;';
  const subStyle = 'grid-column:1 / -1;display:grid;gap:0.5rem;align-items:center;';
  const newStyle = 'grid-column:1 / -1;display:grid;gap:0.5rem;align-items:center;';
  const cellStyle = 'width:100%;min-width:0;';
  wrap.innerHTML = _clothesTempShipLines.map((line, idx) => {
    const product = products.find(p => p.id === line.productId);
    const variants = Array.isArray(product?.variants) ? product.variants : [];
    const matchIdx = product ? findClothesVariantIndex(product, line.color, line.size) : -1;
    // "new" mode stays sticky while the user is typing a brand-new color/size
    const isNew = line._newVariant === true || (matchIdx === -1 && !!(String(line.color || '').trim() || String(line.size || '').trim()));
    const selectVal = (matchIdx >= 0 && !line._newVariant) ? clothesVariantKey(variants[matchIdx]) : (isNew ? 'new' : '');
    return `
    <div style="${rowStyle}" class="clothes-line-row pb-2 border-b border-slate-100 dark:border-slate-800">
      <select oninput="onClothesShipLineField(${idx}, 'productId', this.value)" style="${cellStyle}" class="glass-input px-3 py-2 rounded-xl text-sm">
        <option value="">${isAr ? '— اختر المنتج —' : '— choose product —'}</option>
        ${products.map(p => `<option value="${p.id}" ${line.productId === p.id ? 'selected' : ''}>${Security.escapeHtml(p.name || '')}</option>`).join('')}
      </select>
      <button type="button" onclick="removeClothesShipLine(${idx})" class="w-8 h-8 rounded-lg flex items-center justify-center text-red-500 hover:bg-red-50 dark:hover:bg-red-900/20" title="${isAr ? 'إزالة' : 'Remove'}">
        <i data-lucide="x" class="w-4 h-4"></i>
      </button>
      <div style="${subStyle}" class="clothes-shipment-subgrid">
        <select oninput="onClothesShipLineVariantPick(${idx}, this.value)" style="${cellStyle}" class="glass-input px-3 py-2 rounded-xl text-sm" ${product ? '' : 'disabled'} title="${isAr ? 'اللون والمقاس' : 'Color & size'}">
          <option value="" ${selectVal === '' ? 'selected' : ''}>${product ? (isAr ? '— اللون والمقاس —' : '— color & size —') : (isAr ? 'اختر المنتج أولاً' : 'choose product first')}</option>
          ${variants.map(v => `<option value="${Security.escapeHtml(clothesVariantKey(v))}" ${selectVal === clothesVariantKey(v) ? 'selected' : ''}>${Security.escapeHtml(clothesVariantOptionLabel(v, false))}</option>`).join('')}
          ${product ? `<option value="new" ${selectVal === 'new' ? 'selected' : ''}>${isAr ? '+ لون/مقاس جديد' : '+ new color/size'}</option>` : ''}
        </select>
        <input type="number" min="0" step="1" value="${Math.max(0, Math.floor(Number(line.qty) || 0))}" oninput="onClothesShipLineField(${idx}, 'qty', this.value)" placeholder="${isAr ? 'كمية' : 'Qty'}" style="${cellStyle}" class="glass-input px-3 py-2 rounded-xl text-sm" title="${isAr ? 'الكمية' : 'Quantity'}" />
        <input type="text" inputmode="decimal" value="${Security.escapeHtml(String(line.unitCostUSD ?? ''))}" oninput="sanitizeMoneyInput(this); onClothesShipLineField(${idx}, 'unitCostUSD', this.value)" placeholder="$/1" style="${cellStyle}" class="glass-input px-3 py-2 rounded-xl text-sm" title="${isAr ? 'تكلفة القطعة بالدولار' : 'Unit cost USD'}" />
      </div>
      ${isNew ? `
      <div style="${newStyle}" class="clothes-new-variant-grid">
        <input type="text" value="${Security.escapeHtml(String(line.color || ''))}" oninput="onClothesShipLineField(${idx}, 'color', this.value)" placeholder="${isAr ? 'اللون الجديد' : 'New color'}" style="${cellStyle}" class="glass-input px-3 py-2 rounded-xl text-sm" />
        <input type="text" value="${Security.escapeHtml(String(line.size || ''))}" oninput="onClothesShipLineField(${idx}, 'size', this.value)" placeholder="${isAr ? 'المقاس الجديد' : 'New size'}" style="${cellStyle}" class="glass-input px-3 py-2 rounded-xl text-sm" />
      </div>` : ''}
    </div>
  `;
  }).join('');
  if (typeof IconQueue !== 'undefined') IconQueue.schedule(wrap);
}

function onClothesShipLineVariantPick(idx, value) {
  const line = _clothesTempShipLines[idx];
  if (!line) return;
  const product = getVisibleClothesProducts().find(p => p.id === line.productId);
  if (String(value).startsWith('k:')) {
    const v = clothesPickedVariant(product, value);
    line.color = v ? String(v.color || '') : '';
    line.size = v ? String(v.size || '') : '';
    line._newVariant = false;
  } else if (value === 'new') {
    line.color = '';
    line.size = '';
    line._newVariant = true;
  } else {
    line.color = '';
    line.size = '';
    line._newVariant = false;
  }
  refreshClothesShipLines();
}

function onClothesShipLineField(idx, field, value) {
  const line = _clothesTempShipLines[idx];
  if (!line) return;
  if (field === 'qty') {
    line.qty = Math.max(0, Math.floor(Number(value) || 0));
  } else if (field === 'unitCostUSD') {
    line.unitCostUSD = String(value || '');
  } else if (field === 'productId') {
    line.productId = String(value || '');
    // New product = new variant list: reset the picked color/size
    line.color = '';
    line.size = '';
    line._newVariant = false;
    // Convenience: prefill unit cost from the product's cost price when empty
    if (!String(line.unitCostUSD || '').trim()) {
      const p = getVisibleClothesProducts().find(x => x.id === line.productId);
      if (p && Number(p.costUSD) > 0) line.unitCostUSD = String(p.costUSD);
    }
    refreshClothesShipLines();
  } else if (field === 'color' || field === 'size') {
    line[field] = Security.sanitizeInput(String(value || ''), { maxLength: 60 });
  }
}

function addClothesShipLine() {
  _clothesTempShipLines.push({ productId: '', color: '', size: '', qty: 0, unitCostUSD: '' });
  refreshClothesShipLines();
}

function removeClothesShipLine(idx) {
  _clothesTempShipLines.splice(idx, 1);
  if (_clothesTempShipLines.length === 0) _clothesTempShipLines.push({ productId: '', color: '', size: '', qty: 0, unitCostUSD: '' });
  refreshClothesShipLines();
}

// Called by handleModalSubmit for state.activeModal === 'clothes-shipment'.
async function saveClothesShipmentFromModal() {
  if (!clothesCanUse()) return false;
  const isAr = clothesIsAr();

  const ref = Security.sanitizeInput(String(document.getElementById('clothes-shipment-ref')?.value || ''), { maxLength: 120 }).trim();
  const supplier = Security.sanitizeInput(String(document.getElementById('clothes-shipment-supplier')?.value || ''), { maxLength: 120 }).trim();
  const orderedAt = String(document.getElementById('clothes-shipment-date')?.value || '').trim();
  const shippingCostUSD = clothesParseMoney(document.getElementById('clothes-shipment-shipping')?.value);
  const note = Security.sanitizeInput(String(document.getElementById('clothes-shipment-note')?.value || ''), { maxLength: 500 }).trim();

  // Valid lines: a chosen product and a positive quantity
  const lines = [];
  for (const l of _clothesTempShipLines) {
    const productId = String(l?.productId || '').trim();
    const qty = Math.max(0, Math.floor(Number(l?.qty) || 0));
    if (!productId || qty === 0) continue;
    const color = String(l?.color || '').trim();
    const size = String(l?.size || '').trim();
    // As on the order form: a product with colors/sizes needs one picked (or a
    // new one typed), or receiving puts the pieces in a stray "unspecified" row.
    // A reopened line naming a color/size not received yet is a new one too.
    const product = getVisibleClothesProducts().find(p => p.id === productId);
    if (product && Array.isArray(product.variants) && product.variants.length && !color && !size &&
        (l._newVariant === true || findClothesVariantIndex(product, '', '') === -1)) {
      showNotification(
        isAr ? 'تنبيه' : 'Validation',
        isAr ? `اختر اللون والمقاس للمنتج "${product.name}".` : `Choose a color & size for "${product.name}".`,
        'error'
      );
      return false;
    }
    lines.push({
      productId,
      color,
      size,
      qty,
      unitCostUSD: clothesParseMoney(l?.unitCostUSD)
    });
  }
  if (lines.length === 0) {
    showNotification(
      isAr ? 'تنبيه' : 'Validation',
      isAr ? 'أضف صنفاً واحداً على الأقل (منتج + كمية).' : 'Add at least one item (product + quantity).',
      'error'
    );
    return false;
  }

  const editingId = String(document.getElementById('clothes-shipment-editing-id')?.value || '').trim();
  const editTarget = editingId ? getVisibleClothesShipments().find(s => s.id === editingId) : null;
  if (editingId && !editTarget) {
    showNotification(isAr ? 'تعذّر الحفظ' : 'Cannot save', isAr ? 'تم حذف هذه الشحنة. أعد فتح القائمة.' : 'This shipment was deleted. Please reopen the list.', 'error');
    return false;
  }
  if (editTarget && editTarget.status === 'Received') {
    showNotification(isAr ? 'غير ممكن' : 'Not allowed', isAr ? 'لا يمكن تعديل شحنة مستلمة.' : 'Cannot edit a Received shipment.', 'error');
    return false;
  }

  const payload = { ref, supplier, orderedAt, shippingCostUSD, note, lines };

  if (editTarget) {
    // Open-time version: a colleague's edit since then must conflict, not vanish.
    const editingVersion = Number(document.getElementById('clothes-shipment-editing-version')?.value) || 0;
    const saved = await updateRecord(state.clothesShipments, editTarget.id, payload, editingVersion || undefined);
    if (!saved) return false;
    showNotification(isAr ? 'تم الحفظ' : 'Saved', isAr ? 'تم تحديث الشحنة.' : 'Shipment updated.', 'success');
  } else {
    const saved = await addRecord(state.clothesShipments, {
      ...payload,
      id: (_clothesDraftId ||= Security.generateSecureId('clothesShipments')),
      status: 'Ordered',
      stockApplied: false,
      receivedAt: null,
      createdAt: new Date().toISOString()
    });
    if (!saved) return false;
    showNotification(isAr ? 'تمت الإضافة' : 'Added', isAr ? 'تمت إضافة الشحنة.' : 'Shipment added.', 'success');
  }
  return true;
}

// ------------------------------------------
// ORDERS TAB — outgoing customer orders
// ------------------------------------------
// Rules that keep stock honest (mirror of shipments, in reverse):
// - Creating an order takes its pieces OUT of stock immediately
//   (stockDeducted flag makes this happen exactly once).
// - 'Returned' / 'Canceled' puts the pieces BACK; moving the order back to an
//   active status takes them out again (fully reversible).
// - Editing an order's lines restores the old pieces first, then deducts the
//   new ones — stock never drifts.
// - Returned/Canceled orders cannot be edited (re-activate first).

const CLOTHES_ORDER_STATUSES = [
  { id: 'New', label: 'New', labelAr: 'جديد', active: true, badge: 'bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-300' },
  { id: 'On the way', label: 'On the way', labelAr: 'في الطريق', active: true, badge: 'bg-blue-100 text-blue-700 dark:bg-blue-900/30 dark:text-blue-300' },
  { id: 'Delivered', label: 'Delivered', labelAr: 'تم التسليم', active: true, badge: 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-300' },
  { id: 'Returned', label: 'Returned', labelAr: 'مرتجع', active: false, badge: 'bg-amber-100 text-amber-700 dark:bg-amber-900/30 dark:text-amber-300' },
  { id: 'Canceled', label: 'Canceled', labelAr: 'ملغى', active: false, badge: 'bg-red-100 text-red-700 dark:bg-red-900/30 dark:text-red-300' }
];

const CLOTHES_PAYMENT_STATUSES = [
  { id: 'Not Paid', label: 'Not Paid', labelAr: 'غير مدفوع', badge: 'bg-red-100 text-red-700 dark:bg-red-900/30 dark:text-red-300' },
  { id: 'Partially Paid', label: 'Partially Paid', labelAr: 'مدفوع جزئياً', badge: 'bg-amber-100 text-amber-700 dark:bg-amber-900/30 dark:text-amber-300' },
  { id: 'Paid', label: 'Paid', labelAr: 'مدفوع', badge: 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-300' }
];

const CLOTHES_ORDERS_PAGE_SIZE = 30;

let _clothesOrderSearch = '';
let _clothesOrderStatusFilter = 'all';
let _clothesOrderPaymentFilter = 'all';
let _clothesOrdersShowLimit = CLOTHES_ORDERS_PAGE_SIZE;
let _clothesOrdersFilterFingerprint = '';

// Every sign-out, session expiry and sign-in (resetPerUserListFilters): the next
// account never opens a list filtered by the last person's search (a phone).
function resetClothesSessionState() {
  for (const timer of ['_clothesProductSearchTimer', '_clothesShipmentSearchTimer', '_clothesOrderSearchTimer']) {
    if (window[timer]) clearTimeout(window[timer]);
    window[timer] = null;
  }
  _clothesProductSearch = _clothesShipmentSearch = _clothesOrderSearch = '';
  _clothesShipmentStatusFilter = _clothesOrderStatusFilter = _clothesOrderPaymentFilter = 'all';
  _clothesProductsShowLimit = CLOTHES_PRODUCTS_PAGE_SIZE;
  _clothesShipmentsShowLimit = CLOTHES_SHIPMENTS_PAGE_SIZE;
  _clothesOrdersShowLimit = CLOTHES_ORDERS_PAGE_SIZE;
  _clothesProductsFilterFingerprint = _clothesShipmentsFilterFingerprint = _clothesOrdersFilterFingerprint = '';
  _clothesActiveTab = 'dashboard';
}

function getVisibleClothesOrders() {
  return _clothesScopeToOwner(state.clothesOrders, 'clothesOrders');
}

function clothesOrderStatusMeta(statusId) {
  return CLOTHES_ORDER_STATUSES.find(s => s.id === statusId) || CLOTHES_ORDER_STATUSES[0];
}

function clothesPaymentStatusMeta(statusId) {
  return CLOTHES_PAYMENT_STATUSES.find(s => s.id === statusId) || CLOTHES_PAYMENT_STATUSES[0];
}

function clothesOrderIsActiveStatus(statusId) {
  return clothesOrderStatusMeta(statusId).active === true;
}

function getClothesOrderTotals(o) {
  const lines = Array.isArray(o?.lines) ? o.lines : [];
  let pieces = 0;
  let goodsLYD = 0;
  for (const line of lines) {
    const qty = Math.max(0, Math.floor(Number(line?.qty) || 0));
    pieces += qty;
    goodsLYD += qty * (Number(line?.priceLYD) || 0);
  }
  goodsLYD = Math.round(goodsLYD * 100) / 100;
  const feeLYD = Math.round((Number(o?.deliveryFeeLYD) || 0) * 100) / 100;
  const totalLYD = Math.round((goodsLYD + feeLYD) * 100) / 100;
  const paidLYD = Math.round((Number(o?.amountPaidLYD) || 0) * 100) / 100;
  const remainingLYD = Math.max(0, Math.round((totalLYD - paidLYD) * 100) / 100);
  const refundDueLYD = Math.max(0, Math.round((paidLYD - totalLYD) * 100) / 100);  // collected more than the (lowered) total
  return { pieces, goodsLYD, feeLYD, totalLYD, paidLYD, remainingLYD, refundDueLYD };
}

// Estimated profit of an order in LYD: goods revenue minus goods cost
// (cost is the USD snapshot taken at sale time, converted with the app's
// exchange rate). Delivery fee excluded — it usually covers the courier.
// Returns null when no exchange rate is set (never show wrong numbers).
function getClothesOrderProfitLYD(order) {
  const rate = getClothesExchangeRate();
  if (rate <= 0) return null;
  const lines = Array.isArray(order?.lines) ? order.lines : [];
  let profit = 0;
  for (const line of lines) {
    const qty = Math.max(0, Math.floor(Number(line?.qty) || 0));
    const price = Number(line?.priceLYD) || 0;
    const costUSD = Number(line?.costUSDAtSale) || 0;
    profit += qty * (price - costUSD * rate);
  }
  return Math.round(profit * 100) / 100;
}

// Add (sign=+1, restore) or remove (sign=-1, sell) an order's pieces in stock.
async function applyClothesOrderStockDelta(order, sign) {
  const lines = Array.isArray(order?.lines) ? order.lines : [];
  const byProduct = new Map();
  for (const line of lines) {
    const pid = String(line?.productId || '');
    if (!pid) continue;
    if (!byProduct.has(pid)) byProduct.set(pid, []);
    byProduct.get(pid).push(line);
  }
  for (const [pid, productLines] of byProduct) {
    const product = getVisibleClothesProducts().find(p => p.id === pid);
    if (!product) continue; // product deleted — nothing to update
    const variants = (Array.isArray(product.variants) ? product.variants : []).map(v => ({ ...v }));
    for (const line of productLines) {
      const qty = Math.max(0, Math.floor(Number(line?.qty) || 0));
      if (qty === 0) continue;
      const color = String(line?.color || '').trim();
      const size = String(line?.size || '').trim();
      const match = variants.find(v =>
        String(v?.color || '').trim().toLowerCase() === color.toLowerCase() &&
        String(v?.size || '').trim().toLowerCase() === size.toLowerCase()
      );
      if (sign < 0) {
        // Selling: the warehouse can only give what it actually has, so
        // remember the amount REALLY removed. Restoring later puts back only
        // that amount — an oversold order (stock floored at zero) can no
        // longer invent phantom pieces when it is canceled or deleted.
        const available = match ? Math.max(0, Math.floor(Number(match.qty) || 0)) : 0;
        const taken = Math.min(qty, available);
        if (match) match.qty = available - taken;
        line.deductedQty = taken;
      } else {
        // Restoring: put back what was really removed. Orders saved before
        // deductedQty existed restore the full quantity (old behavior).
        const back = Number.isFinite(Number(line?.deductedQty))
          ? Math.max(0, Math.floor(Number(line.deductedQty)))
          : qty;
        if (back === 0) continue;
        if (match) {
          match.qty = Math.max(0, Math.floor(Number(match.qty) || 0) + back);
        }
        // else: the variant was renamed/removed from the product AFTER this
        // sale. Do NOT recreate it — pushing it back resurrected the deleted
        // variant as phantom stock in the products grid. The merchant changed
        // the variant set on purpose, so the restored pieces are dropped.
      }
    }
    const productSaved = await updateRecord(state.clothesProducts, pid, { variants });
    if (!productSaved) return false;
  }
  // Persist the per-line deducted amounts when the order already lives in
  // state (new orders save their lines right after this call anyway).
  if (order && order.id && (state.clothesOrders || []).some(o => o && o.id === order.id)) {
    const orderSaved = await updateRecord(state.clothesOrders, order.id, { lines });
    if (!orderSaved) return false;
  }
  return true;
}

async function setClothesOrderStatus(orderId, newStatus, sure, back) {
  if (!clothesCanUse()) return;
  const isAr = clothesIsAr();
  if (!CLOTHES_ORDER_STATUSES.some(s => s.id === newStatus)) return;
  const order = getVisibleClothesOrders().find(o => o.id === orderId);
  if (!order || order.status === newStatus) return;

  const before = order.status;
  const wasActive = clothesOrderIsActiveStatus(order.status);
  const willBeActive = clothesOrderIsActiveStatus(newStatus);
  const movesStock = (wasActive && !willBeActive && !!order.stockDeducted) || (!wasActive && willBeActive && !order.stockDeducted);
  const updates = { status: newStatus };

  if (wasActive && !willBeActive && order.stockDeducted) {
    // Asked once, before anything moves; after a yes every check above runs again on the order as it is then.
    if (!sure) {
      if (await appConfirm(isAr
        ? 'سيتم إرجاع قطع هذا الطلب إلى المخزون. متابعة؟'
        : 'This order\'s pieces will be RETURNED to stock. Continue?', 'go')) return setClothesOrderStatus(orderId, newStatus, true);
      updateClothesOrdersFiltered(); return;
    }
    if (!isServerModeEnabled() && !await applyClothesOrderStockDelta(order, 1)) return;
    updates.stockDeducted = false;
  } else if (!wasActive && willBeActive && !order.stockDeducted) {
    if (!sure) {
      if (await appConfirm(isAr
        ? 'سيتم خصم قطع هذا الطلب من المخزون مرة أخرى. متابعة؟'
        : 'This order\'s pieces will be TAKEN from stock again. Continue?', 'go')) return setClothesOrderStatus(orderId, newStatus, true);
      updateClothesOrdersFiltered(); return;
    }
    if (!isServerModeEnabled() && !await applyClothesOrderStockDelta(order, -1)) return;
    updates.stockDeducted = true;
  }

  if (newStatus === 'Delivered' && !order.deliveredAt) {
    updates.deliveredAt = new Date().toISOString();
  } else if (newStatus !== 'Delivered') {
    updates.deliveredAt = null;
  }

  if (isServerModeEnabled()) {
    let attempt = null;
    try {
      const expectedLastModified = getClothesOrderExpectedLastModified(order);
      attempt = getClothesOrderMutationAttempt('status', orderId, expectedLastModified, { status: newStatus });
      const response = await apiMutateClothesOrder({
        action: 'status',
        orderId,
        expectedLastModified,
        status: newStatus,
        idempotencyKey: attempt.idempotencyKey
      });
      applyClothesOrderMutationResponse(response);
      completeClothesOrderMutationAttempt(attempt);
    } catch (e) {
      showClothesOrderMutationError(e);
      updateClothesOrdersFiltered();
      return;
    }
  } else {
    const saved = await updateRecord(state.clothesOrders, orderId, updates);
    if (!saved) return;
  }
  const meta = clothesOrderStatusMeta(newStatus);
  showNotification(
    isAr ? 'تم التحديث' : 'Updated',
    isAr ? `حالة الطلب الآن: ${meta.labelAr}` : `Order status is now: ${meta.label}`,
    'success',
    // "Undo" for a step that moved no stock: the way back "More" already offers. Cancelling and returning ask first.
    // A step taken back with "Undo" confirms itself and offers nothing further.
    movesStock || back ? null : undoAction(() => setClothesOrderStatus(orderId, before, false, true))
  );
  updateClothesOrdersFiltered();
}

async function setClothesOrderPayment(orderId, newPaymentStatus, typed) {
  if (!clothesCanUse()) return;
  const isAr = clothesIsAr();
  if (!CLOTHES_PAYMENT_STATUSES.some(s => s.id === newPaymentStatus)) return;
  const order = getVisibleClothesOrders().find(o => o.id === orderId);
  // An order that is already partly paid can take a new amount (from "Record payment"): before, it had to be
  // set to Not Paid first, which wrote zero in between. Any other press on the state it already has does nothing.
  const sameState = !!order && order.paymentStatus === newPaymentStatus;
  if (!order || (sameState && !(newPaymentStatus === 'Partially Paid' && typed !== undefined))) return;

  const totals = getClothesOrderTotals(order);
  const updates = { paymentStatus: newPaymentStatus };
  if (newPaymentStatus === 'Paid') {
    updates.amountPaidLYD = totals.totalLYD; // fully paid
    updates.paidAt = order.paidAt || new Date().toISOString();
  } else if (newPaymentStatus === 'Not Paid') {
    updates.amountPaidLYD = 0;
    updates.paidAt = null;
  } else if (newPaymentStatus === 'Partially Paid') {
    // The amount is asked once in the app's own box; the typed answer is then checked against the order as it is at that moment.
    if (typed === undefined) return setClothesOrderPayment(orderId, newPaymentStatus, await appPrompt(isAr ? `المبلغ المدفوع حتى الآن (الإجمالي ${fmtLyd(totals.totalLYD)})` : `Amount paid so far (total ${fmtLyd(totals.totalLYD)})`, String(Number(order.amountPaidLYD || 0).toFixed(2))));
    const answer = typed;
    if (answer === null || !String(answer).trim()) { updateClothesOrdersFiltered(); return; }  // the select must not show a status that was not saved
    const partial = clothesParsePromptMoney(answer);  // NaN (refused) for text that is not a plain amount
    if (!(partial >= 0) || partial > totals.totalLYD + 0.005) {
      showNotification(isAr ? 'مبلغ غير صالح' : 'Invalid amount', isAr ? 'أدخل مبلغاً بين صفر والإجمالي.' : 'Enter an amount between zero and the total.', 'error');
      updateClothesOrdersFiltered();
      return;
    }
    if (sameState && Math.abs(partial - (Number(order.amountPaidLYD) || 0)) < 0.005) { updateClothesOrdersFiltered(); return; }  // the same amount: nothing to save
    updates.amountPaidLYD = partial;
    if (totals.totalLYD > 0 && partial >= totals.totalLYD - 0.005) {  // the whole total is not a partial payment (the server promotes it too)
      updates.paymentStatus = 'Paid';
      updates.paidAt = order.paidAt || new Date().toISOString();
    }
  }

  if (isServerModeEnabled()) {
    let attempt = null;
    try {
      const expectedLastModified = getClothesOrderExpectedLastModified(order);
      attempt = getClothesOrderMutationAttempt('payment', orderId, expectedLastModified, newPaymentStatus === 'Partially Paid' ? { paymentStatus: newPaymentStatus, amountPaidLYD: updates.amountPaidLYD } : { paymentStatus: newPaymentStatus });
      const response = await apiMutateClothesOrder({
        action: 'payment',
        orderId,
        expectedLastModified,
        paymentStatus: newPaymentStatus,
        data: newPaymentStatus === 'Partially Paid' ? { amountPaidLYD: updates.amountPaidLYD } : {},
        idempotencyKey: attempt.idempotencyKey
      });
      applyClothesOrderMutationResponse(response);
      completeClothesOrderMutationAttempt(attempt);
    } catch (e) {
      showClothesOrderMutationError(e);
      updateClothesOrdersFiltered();
      return;
    }
  } else {
    const saved = await updateRecord(state.clothesOrders, orderId, updates);
    if (!saved) return;
  }
  const meta = clothesPaymentStatusMeta(updates.paymentStatus);
  showNotification(
    isAr ? 'تم التحديث' : 'Updated',
    isAr ? `حالة الدفع الآن: ${meta.labelAr}` : `Payment status is now: ${meta.label}`,
    'success'
  );
  updateClothesOrdersFiltered();
}

// "Record payment": the amount paid so far is typed once, into a labelled box that says what the amount will do,
// and the payment state follows it (DESIGN.md T12). The three states stay; setClothesOrderPayment() still writes them.
async function recordClothesOrderPayment(orderId) {
  if (!clothesCanUse()) return;
  const isAr = clothesIsAr();
  const order = getVisibleClothesOrders().find(o => o.id === orderId);
  if (!order) return;
  const totals = getClothesOrderTotals(order);
  const number = order.orderNo ? ` ${codePiece(`#${String(Math.floor(Number(order.orderNo))).padStart(4, '0')}`)}` : '';
  const answer = await appPrompt(isAr
    ? `تسجيل دفعة${number}\nالإجمالي ${fmtLyd(totals.totalLYD)} · المدفوع حتى الآن ${fmtLyd(totals.paidLYD)}\nاكتب المبلغ المدفوع حتى الآن. الإجمالي كاملاً يجعل الطلب «مدفوع»، وصفر يجعله «غير مدفوع»، وما بينهما «مدفوع جزئياً».`
    : `Record payment${number}\nTotal ${fmtLyd(totals.totalLYD)} · Paid so far ${fmtLyd(totals.paidLYD)}\nType the amount paid so far. The whole total makes the order Paid, zero makes it Not Paid, anything between makes it Partially Paid.`,
  // Never more than the total: that is refused (an order edited down below what was paid offers the total).
  String(Math.min(Number(order.amountPaidLYD) || 0, totals.totalLYD).toFixed(2)), isAr ? 'حفظ الدفعة' : 'Save payment');
  if (answer === null || !String(answer).trim()) return;
  // The answer is checked and routed against the order as it is NOW (setClothesOrderPayment's rule): live sync
  // may have changed it while the box was open. With the totals read before the box, 150 typed against a
  // total raised to 225 went out as a bare "Paid", which writes the new total: 75 still owed vanished.
  const current = getVisibleClothesOrders().find(o => o.id === orderId);
  if (!current) return;
  const now = getClothesOrderTotals(current);
  const amount = clothesParsePromptMoney(answer);  // NaN (refused) for text that is not a plain amount
  if (!(amount >= 0) || amount > now.totalLYD + 0.005) {
    showNotification(isAr ? 'مبلغ غير صالح' : 'Invalid amount', isAr ? 'أدخل مبلغاً بين صفر والإجمالي.' : 'Enter an amount between zero and the total.', 'error');
    return;
  }
  if (amount < 0.005) return setClothesOrderPayment(orderId, 'Not Paid');
  if (now.totalLYD > 0 && amount >= now.totalLYD - 0.005) {
    // An order holding MORE than its total (a Paid order edited down: "Owed back") is set to exactly the total
    // with the typed amount: the client and the server promote a partial that covers the total to Paid at that
    // amount. A bare "Paid" did nothing (the order is Paid already), and the server's Paid keeps the higher sum.
    if (now.refundDueLYD > 0.005) return setClothesOrderPayment(orderId, 'Partially Paid', String(answer));
    return setClothesOrderPayment(orderId, 'Paid');
  }
  return setClothesOrderPayment(orderId, 'Partially Paid', String(answer));
}

async function deleteClothesOrder(id, seen) {
  if (!clothesCanUse()) return;
  const isAr = clothesIsAr();
  const order = getVisibleClothesOrders().find(o => o.id === id);
  if (!order) return;
  const willRestore = order.stockDeducted === true;
  const question = isAr
    ? (willRestore ? 'هل تريد حذف هذا الطلب؟ ستعود قطعه إلى المخزون.' : 'هل تريد حذف هذا الطلب؟')
    : (willRestore ? 'Delete this order? Its pieces will return to stock.' : 'Delete this order?');
  if (seen !== question) return await appConfirm(question, 'delete') && deleteClothesOrder(id, question);
  if (isServerModeEnabled()) {
    let attempt = null;
    try {
      const expectedLastModified = getClothesOrderExpectedLastModified(order);
      attempt = getClothesOrderMutationAttempt('delete', id, expectedLastModified, { delete: true });
      const response = await apiMutateClothesOrder({
        action: 'delete',
        orderId: id,
        expectedLastModified,
        idempotencyKey: attempt.idempotencyKey
      });
      applyClothesOrderMutationResponse(response);
      completeClothesOrderMutationAttempt(attempt);
      showNotification(isAr ? 'تم الحذف' : 'Deleted', isAr ? 'تم حذف الطلب.' : 'Order deleted.', 'success');
      updateClothesOrdersFiltered();
    } catch (e) {
      showClothesOrderMutationError(e, 'delete');
      updateClothesOrdersFiltered();
    }
    return;
  }
  if (willRestore) {
    if (!await applyClothesOrderStockDelta(order, 1)) return;
    if (!await updateRecord(state.clothesOrders, id, { stockDeducted: false })) return;
  }
  if (!await deleteRecord(state.clothesOrders, id)) return;
  showNotification(isAr ? 'تم الحذف' : 'Deleted', isAr ? 'تم حذف الطلب.' : 'Order deleted.', 'success');
  updateClothesOrdersFiltered();
}

function loadMoreClothesOrders() {
  _clothesOrdersShowLimit += CLOTHES_ORDERS_PAGE_SIZE;
  updateClothesOrdersFiltered();
}

function onClothesOrderSearchInput(el) {
  _clothesOrderSearch = Security.sanitizeInput(String(el?.value || ''), { maxLength: 200 });
  if (window._clothesOrderSearchTimer) clearTimeout(window._clothesOrderSearchTimer);
  window._clothesOrderSearchTimer = setTimeout(() => updateClothesOrdersFiltered(), 80);
}

function setClothesOrderStatusFilter(value) {
  _clothesOrderStatusFilter = String(value || 'all');
  updateClothesOrdersFiltered();
}

function setClothesOrderPaymentFilter(value) {
  _clothesOrderPaymentFilter = String(value || 'all');
  updateClothesOrdersFiltered();
}

// The orders the search and the payment filter leave, whatever their status: what the status tabs count.
function getSearchedClothesOrders() {
  // foldSearchText on BOTH sides (Arabic digits + unhamza'd spellings).
  const q = foldSearchText(_clothesOrderSearch.trim());
  let items = getVisibleClothesOrders();
  if (_clothesOrderPaymentFilter !== 'all') {
    items = items.filter(o => o.paymentStatus === _clothesOrderPaymentFilter);
  }
  if (q) {
    const numQ = q.replace(/^#/, '').replace(/^0+/, '');
    // A phone in any spelling (091-…, +218 91 …, 00218…) once 4+ digits follow the
    // leading zeros, as on the receipts list: "0042" stays an order-number search.
    const phoneTail = q.replace(/\D/g, '').replace(/^0+/, '');
    items = items.filter(o => {
      if (numQ && /^\d+$/.test(numQ) && String(Math.floor(Number(o.orderNo) || 0)) === numQ) return true;  // "#0042" or "42"
      if (foldSearchText(o.customerName).includes(q)) return true;
      if (foldSearchText(o.customerPhone).includes(q) || (phoneTail.length >= 4 && customerPhoneMatchesSearch(q, o.customerPhone))) return true;
      const lines = Array.isArray(o.lines) ? o.lines : [];
      return lines.some(line => foldSearchText(clothesProductNameById(line.productId)).includes(q));
    });
  }
  return items;
}

function getFilteredClothesOrders() {
  const items = getSearchedClothesOrders();
  return _clothesOrderStatusFilter === 'all' ? items : items.filter(o => o.status === _clothesOrderStatusFilter);
}

function renderClothesOrderTabs() {
  const isAr = clothesIsAr(), searched = getSearchedClothesOrders();
  return renderQuickTabs('clothes-order-tabs', isAr ? 'حالة الطلب' : 'Order status', _clothesOrderStatusFilter, [
    ['all', "setClothesOrderStatusFilter('all')", isAr ? 'الكل' : 'All', searched.length],
    ...CLOTHES_ORDER_STATUSES.map(st => [st.id, `setClothesOrderStatusFilter('${st.id}')`, isAr ? st.labelAr : st.label, searched.filter(o => o.status === st.id).length])
  ]);
}

function updateClothesOrdersFiltered() {
  const container = document.querySelector('main');
  if (!container || state.currentView !== 'clothes-system' || _clothesActiveTab !== 'orders') {
    render();
    return;
  }
  const template = document.createElement('template');
  template.innerHTML = renderClothesOrdersTab();
  const newStats = template.content.querySelector('#clothes-orders-stats');
  const newGrid = template.content.querySelector('#clothes-orders-grid');
  const newTabs = template.content.querySelector('#clothes-order-tabs');
  const curStats = document.getElementById('clothes-orders-stats');
  const curGrid = document.getElementById('clothes-orders-grid');
  const curTabs = document.getElementById('clothes-order-tabs');
  if (newStats && curStats) curStats.innerHTML = newStats.innerHTML;
  if (newTabs && curTabs) curTabs.innerHTML = newTabs.innerHTML;
  if (newGrid && curGrid) curGrid.innerHTML = newGrid.innerHTML;
  if (typeof IconQueue !== 'undefined') IconQueue.schedule(container);
  else lucide.createIcons();
}

function renderClothesOrdersTab() {
  const isAr = clothesIsAr();
  const all = getVisibleClothesOrders();
  const filtered = getFilteredClothesOrders();

  const fingerprint = JSON.stringify([_clothesOrderSearch, _clothesOrderStatusFilter, _clothesOrderPaymentFilter]);
  if (fingerprint !== _clothesOrdersFilterFingerprint) {
    _clothesOrdersFilterFingerprint = fingerprint;
    _clothesOrdersShowLimit = CLOTHES_ORDERS_PAGE_SIZE;
  }
  const shown = filtered.slice(0, _clothesOrdersShowLimit);
  const remaining = Math.max(0, filtered.length - shown.length);

  // Stats: where the orders and the money stand
  let onTheWay = 0, deliveredCount = 0, collectedLYD = 0, owedLYD = 0;
  for (const o of all) {
    const t = getClothesOrderTotals(o);
    if (o.status === 'On the way') onTheWay++;
    if (o.status === 'Delivered') deliveredCount++;
    if (o.status !== 'Canceled' && o.status !== 'Returned') {
      collectedLYD += t.paidLYD;
      owedLYD += t.remainingLYD;
    }
  }
  collectedLYD = Math.round(collectedLYD * 100) / 100;
  owedLYD = Math.round(owedLYD * 100) / 100;

  const statCard = (icon, label, value, gradient) => `
    <div class="clothes-kpi-card clothes-kpi-layout glass-panel rounded-2xl p-4 flex items-center gap-3">
      <div class="w-11 h-11 rounded-xl bg-gradient-to-br ${gradient} flex items-center justify-center shadow-lg shrink-0">
        <i data-lucide="${icon}" class="w-5 h-5 text-white"></i>
      </div>
      <div class="min-w-0">
        <div class="text-xs text-slate-500 dark:text-slate-400">${label}</div>
        <div class="clothes-kpi-value text-lg font-bold text-slate-800 dark:text-white">${value}</div>
      </div>
    </div>
  `;

  return `
    <div>
      <div id="clothes-orders-stats" class="grid grid-cols-2 lg:grid-cols-4 gap-4 mb-6">
        ${statCard('truck', isAr ? 'في الطريق للزبون' : 'On the way', String(onTheWay), 'from-blue-500 to-cyan-500')}
        ${statCard('package-check', isAr ? 'طلبات مُسلّمة' : 'Delivered', String(deliveredCount), 'from-emerald-500 to-green-500')}
        ${statCard('banknote', isAr ? 'المال المحصَّل' : 'Money collected', clothesFmtLYD(collectedLYD), 'from-rose-500 to-pink-500')}
        ${statCard('alert-triangle', isAr ? 'متبقٍ عند الزبائن' : 'Still owed', clothesFmtLYD(owedLYD), 'from-amber-400 to-orange-500')}
      </div>

      <div class="flex flex-col sm:flex-row gap-3 mb-6">
        <div class="relative flex-1">
          <i data-lucide="search" class="w-4 h-4 absolute top-1/2 -translate-y-1/2 ${isAr ? 'right-4' : 'left-4'} text-slate-400"></i>
          <input
            type="text"
            id="clothes-order-search"
            value="${Security.escapeHtml(_clothesOrderSearch)}"
            oninput="onClothesOrderSearchInput(this)"
            placeholder="${isAr ? 'ابحث باسم الزبون أو الهاتف أو المنتج...' : 'Search by customer, phone or product...'}"
            class="w-full glass-input ${isAr ? 'pr-11 pl-4' : 'pl-11 pr-4'} py-2.5 rounded-xl"
          />
        </div>
        <select aria-label="${isAr ? 'الدفع' : 'Payment'}" onchange="setClothesOrderPaymentFilter(this.value)" class="glass-input px-4 py-2.5 rounded-xl">
          <option value="all" ${_clothesOrderPaymentFilter === 'all' ? 'selected' : ''}>${isAr ? 'كل حالات الدفع' : 'All payments'}</option>
          ${CLOTHES_PAYMENT_STATUSES.map(s => `<option value="${s.id}" ${_clothesOrderPaymentFilter === s.id ? 'selected' : ''}>${isAr ? s.labelAr : s.label}</option>`).join('')}
        </select>
        ${isPackagedMobileApp() ? '' : `<button type="button" onclick="exportClothesOrdersCSV()" class="glass-panel px-3 py-2.5 rounded-xl text-sm font-bold text-slate-600 dark:text-slate-300 hover:text-rose-600 flex items-center justify-center gap-2" title="${isAr ? 'تصدير CSV (إكسل)' : 'Export CSV (Excel)'}">
          <i data-lucide="download" class="w-4 h-4"></i><span>${isAr ? 'تصدير CSV' : 'Export CSV'}</span>
        </button>`}
        <button type="button" onclick="showClothesOrderModal()" class="clothes-primary px-5 py-2.5 rounded-xl font-bold shadow-lg hover:shadow-xl flex items-center justify-center gap-2">
          <i data-lucide="plus" class="w-4 h-4"></i>
          ${isAr ? 'طلب جديد' : 'New Order'}
        </button>
      </div>
      <div class="clothes-tabs">${renderClothesOrderTabs()}</div>

      <div id="clothes-orders-grid">
        ${shown.length === 0 ? `
          <div class="glass-panel rounded-2xl p-12 text-center">
            <div class="w-16 h-16 mx-auto rounded-2xl bg-gradient-to-br from-rose-500 to-pink-500 flex items-center justify-center mb-4 shadow-xl opacity-80">
              <i data-lucide="shopping-bag" class="w-8 h-8 text-white"></i>
            </div>
            <h3 class="text-lg font-bold text-slate-800 dark:text-white mb-1">
              ${all.length === 0 ? (isAr ? 'لا توجد طلبات بعد' : 'No orders yet') : (isAr ? 'لا توجد نتائج' : 'No results')}
            </h3>
            <p class="text-sm text-slate-500 dark:text-slate-400">
              ${all.length === 0
                ? (isAr ? 'أنشئ طلباً عندما يشتري منك زبون.' : 'Create an order when a customer buys from you.')
                : (isAr ? 'جرّب بحثاً أو فلتراً آخر.' : 'Try a different search or filter.')}
            </p>
          </div>
        ` : `
          <div class="text-sm text-slate-500 dark:text-slate-400 mb-3">
            ${isAr ? `عرض ${shown.length} من ${filtered.length} طلب` : `Showing ${shown.length} of ${filtered.length} orders`}
          </div>
          <div class="grid grid-cols-1 md:grid-cols-2 gap-4">
            ${shown.map(o => renderClothesOrderCard(o)).join('')}
          </div>
          ${remaining > 0 ? `
            <div class="text-center mt-6">
              <button onclick="loadMoreClothesOrders()" class="glass-panel px-6 py-2.5 rounded-xl font-medium text-slate-600 dark:text-slate-300 hover:text-rose-600">
                ${isAr ? `عرض المزيد (${remaining} متبقي)` : `Load more (${remaining} remaining)`}
              </button>
            </div>
          ` : ''}
        `}
      </div>
    </div>
  `;
}

function renderClothesOrderCard(o) {
  const isAr = clothesIsAr();
  const meta = clothesOrderStatusMeta(o.status);
  const payMeta = clothesPaymentStatusMeta(o.paymentStatus);
  const totals = getClothesOrderTotals(o);
  const lines = Array.isArray(o.lines) ? o.lines : [];
  const editable = clothesOrderIsActiveStatus(o.status);
  const id = Security.escapeHtml(String(o.id));
  // One main button says the next step; "Record payment" while money is still owed; "More" keeps every other
  // status, both ends of the payment, the slip, Edit and Delete.
  const next = CLOTHES_ORDER_NEXT[meta.id];
  const owes = o.paymentStatus !== 'Paid';
  const payButton = owes && editable;
  const more = CLOTHES_ORDER_STATUSES.filter(st => st.id !== meta.id && !(next && st.id === next[0]))
    .map(st => clothesMenuLine(`setClothesOrderStatus('${id}', '${st.id}')`, st.active ? 'truck' : 'corner-up-left', isAr ? `الحالة: ${st.labelAr}` : `Set status: ${st.label}`));
  if (!payButton) more.push(clothesMenuLine(`recordClothesOrderPayment('${id}')`, 'banknote', isAr ? 'تسجيل دفعة' : 'Record payment'));
  if (owes) more.push(clothesMenuLine(`setClothesOrderPayment('${id}', 'Paid')`, 'circle-check', isAr ? 'مدفوع بالكامل' : 'Paid in full'));
  if (o.paymentStatus !== 'Not Paid') more.push(clothesMenuLine(`setClothesOrderPayment('${id}', 'Not Paid')`, 'circle-x', isAr ? 'غير مدفوع' : 'Not paid'));
  if (!isPackagedMobileApp()) more.push(clothesMenuLine(`printClothesOrderSlip('${id}')`, 'printer', isAr ? 'طباعة إيصال' : 'Print slip'));
  if (editable) more.push(clothesMenuLine(`editClothesOrder('${id}')`, 'pencil', isAr ? 'تعديل' : 'Edit'));
  more.push(clothesMenuLine(`deleteClothesOrder('${id}')`, 'trash-2', isAr ? 'حذف' : 'Delete', true));

  const lineSummary = lines.slice(0, 3).map(line => {
    const bits = [clothesProductNameById(line.productId)];
    const variant = [line.color, line.size].map(x => String(x || '').trim()).filter(Boolean).join('/');
    if (variant) bits.push(variant);
    return `${Security.escapeHtml(bits.join(' '))} ×${Math.max(0, Math.floor(Number(line.qty) || 0))}`;
  }).join(isAr ? '، ' : ', ') + (lines.length > 3 ? (isAr ? ` +${lines.length - 3} أخرى` : ` +${lines.length - 3} more`) : '');

  return `
    <div class="glass-panel rounded-2xl p-5" data-clothes-order="${id}">
      <div class="flex items-start justify-between gap-3">
        <div class="min-w-0">
          <h4 class="font-bold text-slate-800 dark:text-white truncate">
            ${o.orderNo ? `<span class="text-rose-500" dir="ltr">#${String(Math.floor(Number(o.orderNo))).padStart(4, '0')}</span> ` : ''}${Security.escapeHtml(o.customerName || '')}
          </h4>
          ${o.customerPhone ? `<p class="text-sm text-slate-500 dark:text-slate-400 truncate" dir="ltr">${Security.escapeHtml(o.customerPhone)}</p>` : ''}
        </div>
        <div class="flex flex-col items-end gap-1">
          <span class="px-2.5 py-1 rounded-full text-xs font-bold whitespace-nowrap ${meta.badge}">${isAr ? meta.labelAr : meta.label}</span>
          <span class="px-2.5 py-1 rounded-full text-xs font-bold whitespace-nowrap ${payMeta.badge}">${isAr ? payMeta.labelAr : payMeta.label}</span>
        </div>
      </div>

      <div class="mt-3 space-y-1.5 text-sm">
        <div class="flex justify-between gap-2">
          <span class="text-slate-500 dark:text-slate-400">${isAr ? 'القطع' : 'Pieces'}</span>
          <span class="font-medium text-slate-700 dark:text-slate-200">${totals.pieces}</span>
        </div>
        <div class="flex justify-between gap-2">
          <span class="text-slate-500 dark:text-slate-400">${isAr ? 'البضاعة + التوصيل' : 'Goods + delivery'}</span>
          <span class="font-medium text-slate-700 dark:text-slate-200">${clothesFmtLYD(totals.goodsLYD)} + ${clothesFmtLYD(totals.feeLYD)}</span>
        </div>
        <div class="flex justify-between gap-2">
          <span class="text-slate-500 dark:text-slate-400">${isAr ? 'الإجمالي' : 'Total'}</span>
          <span class="font-bold text-rose-600 dark:text-rose-400">${clothesFmtLYD(totals.totalLYD)}</span>
        </div>
        <div class="flex justify-between gap-2">
          <span class="text-slate-500 dark:text-slate-400">${isAr ? 'المدفوع / المتبقي' : 'Paid / remaining'}</span>
          <span class="font-medium">
            <span class="text-emerald-600 dark:text-emerald-400">${clothesFmtLYD(totals.paidLYD)}</span>
            <span class="text-slate-400"> / </span>
            <span class="${totals.remainingLYD > 0 ? 'text-red-600 dark:text-red-400 font-bold' : 'text-slate-500'}">${clothesFmtLYD(totals.remainingLYD)}</span>${totals.refundDueLYD > 0 ? `<span class="ms-2 rounded-full bg-amber-100 dark:bg-amber-900/40 px-2 py-0.5 text-[11px] font-bold text-amber-700 dark:text-amber-300">${clothesIsAr() ? 'مستحق للإرجاع' : 'Owed back'} ${clothesFmtLYD(totals.refundDueLYD)}</span>` : ''}
          </span>
        </div>
        ${(() => {
          const profit = getClothesOrderProfitLYD(o);
          if (profit === null) return '';
          return `
        <div class="flex justify-between gap-2">
          <span class="text-slate-500 dark:text-slate-400">${isAr ? 'الربح التقديري' : 'Est. profit'}</span>
          <span class="font-bold ${profit >= 0 ? 'text-emerald-600 dark:text-emerald-400' : 'text-red-600 dark:text-red-400'}">${clothesFmtLYD(profit)}</span>
        </div>`;
        })()}
        ${o.deliveredAt ? `
        <div class="flex justify-between gap-2">
          <span class="text-slate-500 dark:text-slate-400">${isAr ? 'تاريخ التسليم' : 'Delivered at'}</span>
          <span class="font-medium text-emerald-600 dark:text-emerald-400">${Security.escapeHtml(fmtDay(o.deliveredAt))}</span>
        </div>` : ''}
      </div>

      ${lines.length ? `<p class="mt-3 text-xs text-slate-500 dark:text-slate-400">${lineSummary}</p>` : ''}
      ${o.note ? `<p class="mt-2 text-xs text-slate-400 dark:text-slate-500 line-clamp-2">${Security.escapeHtml(o.note)}</p>` : ''}

      <div class="clothes-actions">
        ${next ? `<button type="button" onclick="setClothesOrderStatus('${id}', '${next[0]}')" class="management-button is-primary" data-clothes-next="${next[0]}">${isAr ? next[2] : next[1]}</button>` : ''}
        ${payButton ? `<button type="button" onclick="recordClothesOrderPayment('${id}')" class="management-button${next ? '' : ' is-primary'}" data-clothes-pay>${isAr ? 'تسجيل دفعة' : 'Record payment'}</button>` : ''}
        ${clothesMoreMenu(more)}
      </div>
    </div>
  `;
}

// ------------------------------------------
// ORDER MODAL (add / edit)
// ------------------------------------------

let _clothesTempOrderLines = [];

function showClothesOrderModal() {
  if (!clothesCanUse()) return;
  state.activeModal = 'clothes-order';
  state.modalData = null;
  _clothesDraftId = '';
  _clothesTempOrderLines = [{ productId: '', color: '', size: '', qty: 1, priceLYD: '' }];
  _clothesOrderEditBaseline = 0;
  updateUrlParams({ modal: 'clothes-order', id: 'new' }); // URL tracking
  renderModal();
}

function editClothesOrder(id) {
  if (!clothesCanUse()) return;
  const order = getVisibleClothesOrders().find(o => o.id === id);
  if (!order) return;
  if (!clothesOrderIsActiveStatus(order.status)) {
    showNotification(
      clothesIsAr() ? 'غير ممكن' : 'Not allowed',
      clothesIsAr() ? 'لا يمكن تعديل طلب مرتجع أو ملغى — أعد تفعيله أولاً.' : 'Cannot edit a Returned/Canceled order — re-activate it first.',
      'error'
    );
    return;
  }
  state.activeModal = 'clothes-order';
  state.modalData = order;
  _clothesOrderEditBaseline = Number(order._lastModified) || 0;
  updateUrlParams({ modal: 'clothes-order', id }); // URL tracking
  const lines = Array.isArray(order.lines) ? order.lines : [];
  _clothesTempOrderLines = lines.length
    ? lines.map(l => ({
        productId: String(l?.productId || ''),
        color: String(l?.color || ''),
        size: String(l?.size || ''),
        qty: Math.max(0, Math.floor(Number(l?.qty) || 0)),
        priceLYD: String(l?.priceLYD ?? ''),
        // Carry the historical cost snapshot: if this line's product was
        // deleted meanwhile, saving the edit must NOT wipe the cost to 0
        // (which would inflate the order's profit numbers).
        costUSDAtSale: Number(l?.costUSDAtSale) || 0
      }))
    : [{ productId: '', color: '', size: '', qty: 1, priceLYD: '' }];
  renderModal();
}

function renderClothesOrderModal() {
  const isAr = clothesIsAr();
  const data = state.modalData || {};
  const isEdit = state.modalData !== null;
  const payStatus = data.paymentStatus || 'Not Paid';

  return `
    <h2 class="text-2xl font-bold mb-4 flex items-center gap-2">
      <i data-lucide="shopping-bag" class="w-6 h-6 text-rose-500"></i>
      ${isEdit ? (isAr ? 'تعديل طلب' : 'Edit Order') : (isAr ? 'طلب جديد' : 'New Order')}
    </h2>
    <form id="modal-form" class="space-y-4 max-h-[70vh] overflow-y-auto custom-scrollbar ${isAr ? 'pl-2' : 'pr-2'}">
      <input type="hidden" id="clothes-order-editing-id" value="${Security.escapeHtml(String(isEdit ? (data.id || '') : ''))}" />

      <div class="grid grid-cols-2 gap-3">
        <div>
          <label class="block text-sm font-medium mb-2">${isAr ? 'اسم الزبون *' : 'Customer name *'}</label>
          <input type="text" id="clothes-order-customer" value="${Security.escapeHtml(data.customerName || '')}" required class="w-full glass-input px-4 py-2 rounded-xl" placeholder="${isAr ? 'الاسم' : 'Name'}" />
        </div>
        <div>
          <label class="block text-sm font-medium mb-2">${isAr ? 'الهاتف' : 'Phone'}</label>
          <input type="text" id="clothes-order-phone" value="${Security.escapeHtml(data.customerPhone || '')}" class="w-full glass-input px-4 py-2 rounded-xl" placeholder="09..." dir="ltr" />
        </div>
      </div>

      <div>
        <label class="block text-sm font-medium mb-2">${isAr ? 'القطع المطلوبة *' : 'Order items *'}</label>
        <div id="clothes-order-lines" class="space-y-2"></div>
        <button type="button" onclick="addClothesOrderLine()" class="mt-2 flex items-center gap-1.5 text-sm font-medium text-rose-600 hover:text-rose-700">
          <i data-lucide="plus" class="w-4 h-4"></i>${isAr ? 'إضافة قطعة' : 'Add item'}
        </button>
      </div>

      <div class="grid grid-cols-2 gap-3">
        <div>
          <label class="block text-sm font-medium mb-2">${isAr ? 'رسوم التوصيل (دينار)' : 'Delivery fee (LYD)'}</label>
          <input type="text" inputmode="decimal" id="clothes-order-fee" value="${Security.escapeHtml(String(data.deliveryFeeLYD ?? ''))}" oninput="sanitizeMoneyInput(this); updateClothesOrderModalTotal()" class="w-full glass-input px-4 py-2 rounded-xl" placeholder="0.00" />
        </div>
        <div>
          <label class="block text-sm font-medium mb-2">${isAr ? 'الإجمالي' : 'Total'}</label>
          <div id="clothes-order-modal-total" class="w-full px-4 py-2 rounded-xl bg-rose-50 dark:bg-rose-900/20 font-bold text-rose-600 dark:text-rose-400">${clothesFmtLYD(0)}</div>
        </div>
      </div>

      <div class="grid grid-cols-2 gap-3">
        <div>
          <label class="block text-sm font-medium mb-2">${isAr ? 'حالة الدفع' : 'Payment status'}</label>
          <select id="clothes-order-paystatus" class="w-full glass-input px-4 py-2 rounded-xl">
            ${CLOTHES_PAYMENT_STATUSES.map(s => `<option value="${s.id}" ${payStatus === s.id ? 'selected' : ''}>${isAr ? s.labelAr : s.label}</option>`).join('')}
          </select>
        </div>
        <div>
          <label class="block text-sm font-medium mb-2">${isAr ? 'المبلغ المدفوع (دينار)' : 'Amount paid (LYD)'}</label>
          <input type="text" inputmode="decimal" id="clothes-order-paid" value="${Security.escapeHtml(String(data.amountPaidLYD ?? ''))}" oninput="sanitizeMoneyInput(this)" class="w-full glass-input px-4 py-2 rounded-xl" placeholder="0.00" />
        </div>
      </div>

      <div class="grid grid-cols-2 gap-3">
        <div>
          <label class="block text-sm font-medium mb-2">${isAr ? 'طريقة الدفع' : 'Payment method'}</label>
          <input type="text" id="clothes-order-method" list="clothes-pay-methods" value="${Security.escapeHtml(data.paymentMethod || '')}" class="w-full glass-input px-4 py-2 rounded-xl" placeholder="${isAr ? 'نقداً، تحويل...' : 'Cash, transfer...'}" />
          <datalist id="clothes-pay-methods">
            <option value="${isAr ? 'نقداً' : 'Cash'}"></option>
            <option value="${isAr ? 'تحويل بنكي' : 'Bank transfer'}"></option>
            <option value="${isAr ? 'بطاقة' : 'Card'}"></option>
          </datalist>
        </div>
        <div>
          <label class="block text-sm font-medium mb-2">${isAr ? 'ملاحظة' : 'Note'}</label>
          <input type="text" id="clothes-order-note" value="${Security.escapeHtml(data.note || '')}" class="w-full glass-input px-4 py-2 rounded-xl" placeholder="${isAr ? 'اختياري' : 'Optional'}" />
        </div>
      </div>

      <div class="flex gap-3 pt-2">
        <button type="submit" class="flex-1 clothes-primary px-6 py-3 rounded-xl font-bold shadow-lg">
          ${isEdit ? (isAr ? 'حفظ التعديلات' : 'Save Changes') : (isAr ? 'إنشاء الطلب' : 'Create Order')}
        </button>
        <button type="button" onclick="closeModal()" class="flex-1 bg-slate-200 dark:bg-slate-700 px-6 py-3 rounded-xl font-bold hover:bg-slate-300 dark:hover:bg-slate-600">
          ${isAr ? 'إلغاء' : 'Cancel'}
        </button>
      </div>
    </form>
  `;
}

function refreshClothesOrderLines() {
  const isAr = clothesIsAr();
  const wrap = document.getElementById('clothes-order-lines');
  if (!wrap) return;
  const products = getVisibleClothesProducts();
  const rowStyle = 'display:grid;gap:0.5rem;align-items:center;';
  const subStyle = 'grid-column:1 / -1;display:grid;gap:0.5rem;align-items:center;';
  const cellStyle = 'width:100%;min-width:0;';
  wrap.innerHTML = _clothesTempOrderLines.map((line, idx) => {
    const product = products.find(p => p.id === line.productId);
    const variants = Array.isArray(product?.variants) ? product.variants : [];
    const matchIdx = product ? findClothesVariantIndex(product, line.color, line.size) : -1;
    return `
    <div style="${rowStyle}" class="clothes-line-row pb-2 border-b border-slate-100 dark:border-slate-800">
      <select oninput="onClothesOrderLineField(${idx}, 'productId', this.value)" style="${cellStyle}" class="glass-input px-3 py-2 rounded-xl text-sm">
        <option value="">${isAr ? '— اختر المنتج —' : '— choose product —'}</option>
        ${products.map(p => `<option value="${p.id}" ${line.productId === p.id ? 'selected' : ''}>${Security.escapeHtml(p.name || '')}</option>`).join('')}
      </select>
      <button type="button" onclick="removeClothesOrderLine(${idx})" class="w-8 h-8 rounded-lg flex items-center justify-center text-red-500 hover:bg-red-50 dark:hover:bg-red-900/20" title="${isAr ? 'إزالة' : 'Remove'}">
        <i data-lucide="x" class="w-4 h-4"></i>
      </button>
      <div style="${subStyle}" class="clothes-order-subgrid">
        <select oninput="onClothesOrderLineVariantPick(${idx}, this.value)" style="${cellStyle}" class="glass-input px-3 py-2 rounded-xl text-sm" ${product && variants.length ? '' : 'disabled'} title="${isAr ? 'اللون والمقاس' : 'Color & size'}">
          <option value="" ${matchIdx < 0 ? 'selected' : ''}>${!product
            ? (isAr ? 'اختر المنتج أولاً' : 'choose product first')
            : (variants.length ? (isAr ? '— اللون والمقاس —' : '— color & size —') : (isAr ? 'لا مخزون لهذا المنتج' : 'no stock for this product'))}</option>
          ${variants.map((v, vi) => `<option value="${Security.escapeHtml(clothesVariantKey(v))}" ${matchIdx === vi ? 'selected' : ''}>${Security.escapeHtml(clothesVariantOptionLabel(v, true))}</option>`).join('')}
        </select>
        <input type="number" min="0" step="1" value="${Math.max(0, Math.floor(Number(line.qty) || 0))}" oninput="onClothesOrderLineField(${idx}, 'qty', this.value)" placeholder="${isAr ? 'كمية' : 'Qty'}" style="${cellStyle}" class="glass-input px-3 py-2 rounded-xl text-sm" title="${isAr ? 'الكمية' : 'Quantity'}" />
        <input type="text" inputmode="decimal" value="${Security.escapeHtml(String(line.priceLYD ?? ''))}" oninput="sanitizeMoneyInput(this); onClothesOrderLineField(${idx}, 'priceLYD', this.value)" placeholder="${isAr ? 'سعر/1' : 'LYD/1'}" style="${cellStyle}" class="glass-input px-3 py-2 rounded-xl text-sm" title="${isAr ? 'سعر القطعة بالدينار' : 'Unit price LYD'}" />
      </div>
    </div>
  `;
  }).join('');
  if (typeof IconQueue !== 'undefined') IconQueue.schedule(wrap);
  updateClothesOrderModalTotal();
}

function onClothesOrderLineVariantPick(idx, value) {
  const line = _clothesTempOrderLines[idx];
  if (!line) return;
  const product = getVisibleClothesProducts().find(p => p.id === line.productId);
  if (String(value).startsWith('k:')) {
    const v = clothesPickedVariant(product, value);
    line.color = v ? String(v.color || '') : '';
    line.size = v ? String(v.size || '') : '';
  } else {
    line.color = '';
    line.size = '';
  }
  refreshClothesOrderLines();
}

function onClothesOrderLineField(idx, field, value) {
  const line = _clothesTempOrderLines[idx];
  if (!line) return;
  if (field === 'qty') {
    line.qty = Math.max(0, Math.floor(Number(value) || 0));
  } else if (field === 'priceLYD') {
    line.priceLYD = String(value || '');
  } else if (field === 'productId') {
    line.productId = String(value || '');
    // New product = new variant list: reset the picked color/size
    line.color = '';
    line.size = '';
    // A different product has a different cost — drop the frozen cost snapshot
    // so saveClothesOrderFromModal re-snapshots from the NEW product's cost.
    // Without this, swapping a line's product on an existing order kept the old
    // product's cost and reported wrong (even sign-flipped) profit.
    delete line.costUSDAtSale;
    // Convenience: prefill unit price from the product's selling price when empty
    if (!String(line.priceLYD || '').trim()) {
      const p = getVisibleClothesProducts().find(x => x.id === line.productId);
      if (p && Number(p.priceLYD) > 0) line.priceLYD = String(p.priceLYD);
    }
    refreshClothesOrderLines();
    return;
  }
  updateClothesOrderModalTotal();
}

function addClothesOrderLine() {
  _clothesTempOrderLines.push({ productId: '', color: '', size: '', qty: 1, priceLYD: '' });
  refreshClothesOrderLines();
}

function removeClothesOrderLine(idx) {
  _clothesTempOrderLines.splice(idx, 1);
  if (_clothesTempOrderLines.length === 0) _clothesTempOrderLines.push({ productId: '', color: '', size: '', qty: 1, priceLYD: '' });
  refreshClothesOrderLines();
}

function updateClothesOrderModalTotal() {
  const el = document.getElementById('clothes-order-modal-total');
  if (!el) return;
  let goods = 0;
  for (const line of _clothesTempOrderLines) {
    goods += Math.max(0, Math.floor(Number(line.qty) || 0)) * (clothesParseMoney(line.priceLYD) || 0);
  }
  const fee = clothesParseMoney(document.getElementById('clothes-order-fee')?.value);
  el.textContent = clothesFmtLYD(Math.round((goods + fee) * 100) / 100);
}

// Printable bilingual order slip (uses the app's print-single/.print-target
// mechanism — see printReceiptCard for the original pattern).
function printClothesOrderSlip(orderId) {
  const order = getVisibleClothesOrders().find(o => o.id === orderId);
  if (!order) return;
  const isAr = clothesIsAr();
  // In-app browsers and the packaged app silently no-op window.print(); warn
  // instead of arming print listeners that will never fire (same guard as printReceiptCard).
  if (typeof cannotPrintOrDownload === 'function' ? cannotPrintOrDownload() : (typeof Platform !== 'undefined' && Platform.isInAppBrowser)) {
    if (typeof notifyInAppBrowserLimitation === 'function') notifyInAppBrowserLimitation('print');
    return;
  }
  const totals = getClothesOrderTotals(order);
  const lines = Array.isArray(order.lines) ? order.lines : [];
  const payMeta = clothesPaymentStatusMeta(order.paymentStatus);
  const orderNoLabel = order.orderNo ? `#${String(Math.floor(Number(order.orderNo))).padStart(4, '0')}` : '';
  const dateLabel = fmtDay(order.createdAt);

  const rowsHtml = lines.map((line, i) => {
    const variant = [line.color, line.size].map(x => String(x || '').trim()).filter(Boolean).join(' · ');
    const qty = Math.max(0, Math.floor(Number(line.qty) || 0));
    const price = Number(line.priceLYD) || 0;
    return `
      <tr>
        <td style="border:1px solid #cbd5e1;padding:6px 8px;text-align:center;">${i + 1}</td>
        <td style="border:1px solid #cbd5e1;padding:6px 8px;">${Security.escapeHtml(clothesProductNameById(line.productId))}${variant ? ` — ${Security.escapeHtml(variant)}` : ''}</td>
        <td style="border:1px solid #cbd5e1;padding:6px 8px;text-align:center;">${qty}</td>
        <td style="border:1px solid #cbd5e1;padding:6px 8px;text-align:center;">${price.toFixed(2)}</td>
        <td style="border:1px solid #cbd5e1;padding:6px 8px;text-align:center;">${(qty * price).toFixed(2)}</td>
      </tr>`;
  }).join('');

  const moneyRow = (label, value, bold) => `
    <div style="display:flex;justify-content:space-between;padding:3px 0;${bold ? 'font-weight:bold;font-size:15px;border-top:1px solid #cbd5e1;margin-top:4px;padding-top:6px;' : ''}">
      <span>${label}</span><span>${value}</span>
    </div>`;

  document.querySelectorAll('.clothes-print-slip').forEach(el => el.remove());
  const slip = document.createElement('div');
  slip.className = 'clothes-print-slip print-target';
  slip.dir = isAr ? 'rtl' : 'ltr';
  slip.innerHTML = `
    <div style="padding:18px;font-family:inherit;font-size:13px;">
      <div style="display:flex;justify-content:space-between;align-items:baseline;border-bottom:2px solid #0f172a;padding-bottom:8px;margin-bottom:10px;">
        <div style="font-size:20px;font-weight:bold;">${isAr ? 'إيصال طلب' : 'Order Slip'} <bdi>${orderNoLabel}</bdi></div>
        ${!clothesOrderIsActiveStatus(order.status) ? `<div style="font-size:16px;font-weight:bold;color:#b91c1c;border:2px solid #b91c1c;display:inline-block;padding:2px 10px;margin-top:4px;">${order.status === 'Returned' ? (isAr ? 'مرتجع' : 'RETURNED') : (isAr ? 'ملغى' : 'CANCELED')}</div>` : ''}
        <div>${Security.escapeHtml(dateLabel)}</div>
      </div>
      <div style="margin-bottom:10px;">
        <div><strong>${isAr ? 'الزبون:' : 'Customer:'}</strong> ${Security.escapeHtml(order.customerName || '')}</div>
        ${order.customerPhone ? `<div><strong>${isAr ? 'الهاتف:' : 'Phone:'}</strong> <span dir="ltr">${Security.escapeHtml(order.customerPhone)}</span></div>` : ''}
      </div>
      <table style="width:100%;border-collapse:collapse;margin-bottom:10px;">
        <thead>
          <tr style="background:#f1f5f9;">
            <th style="border:1px solid #cbd5e1;padding:6px 8px;">#</th>
            <th style="border:1px solid #cbd5e1;padding:6px 8px;text-align:${isAr ? 'right' : 'left'};">${isAr ? 'الصنف' : 'Item'}</th>
            <th style="border:1px solid #cbd5e1;padding:6px 8px;">${isAr ? 'الكمية' : 'Qty'}</th>
            <th style="border:1px solid #cbd5e1;padding:6px 8px;">${isAr ? 'السعر' : 'Price'}</th>
            <th style="border:1px solid #cbd5e1;padding:6px 8px;">${isAr ? 'المجموع' : 'Total'}</th>
          </tr>
        </thead>
        <tbody>${rowsHtml}</tbody>
      </table>
      <div style="max-width:280px;margin-${isAr ? 'right' : 'left'}:auto;">
        ${moneyRow(isAr ? 'البضاعة' : 'Goods', clothesFmtLYD(totals.goodsLYD), false)}
        ${moneyRow(isAr ? 'التوصيل' : 'Delivery', clothesFmtLYD(totals.feeLYD), false)}
        ${moneyRow(isAr ? 'الإجمالي' : 'TOTAL', clothesFmtLYD(totals.totalLYD), true)}
        ${moneyRow(isAr ? 'المدفوع' : 'Paid', clothesFmtLYD(totals.paidLYD), false)}
        ${moneyRow(isAr ? 'المتبقي' : 'Remaining', clothesFmtLYD(totals.remainingLYD), false)}
        ${totals.refundDueLYD > 0 ? moneyRow(isAr ? 'مستحق للإرجاع' : 'Owed back', clothesFmtLYD(totals.refundDueLYD), false) : ''}
        ${moneyRow(isAr ? 'حالة الدفع' : 'Payment', `${isAr ? payMeta.labelAr : payMeta.label}${order.paymentMethod ? ` (${Security.escapeHtml(order.paymentMethod)})` : ''}`, false)}
      </div>
      <div style="text-align:center;margin-top:16px;color:#64748b;">${isAr ? 'شكراً لتسوقكم معنا' : 'Thank you for your business'}</div>
    </div>
  `;
  document.body.appendChild(slip);
  document.body.classList.add('print-single');
  // Phones don't block on window.print(): the native print sheet stays open
  // while page JS keeps running, afterprint fires during pagination (sheet
  // still up), and WebKit/Blink re-paginate from the LIVE DOM whenever the
  // user picks a printer or changes paper/range in that sheet. The old
  // afterprint/3s-timer cleanup therefore tore the slip down mid-preview and
  // a re-paginated print regressed to the full app page. Instead: re-apply
  // the print markup on every beforeprint pass, and only tear down on the
  // first user interaction with the page — impossible while the native sheet
  // covers it — with a long timer as the last-resort fallback for webviews
  // that fire no print events at all. Harmless meanwhile: every
  // .print-single/.print-target rule lives inside @media print and the slip
  // node is parked off-screen, so the lingering markup has zero on-screen
  // effect.
  const applyPrintMarkup = () => {
    if (!slip.isConnected) document.body.appendChild(slip);
    document.body.classList.add('print-single');
  };
  let cleanupTimer = 0;
  const cleanup = () => {
    document.body.classList.remove('print-single');
    slip.remove();
    window.removeEventListener('beforeprint', applyPrintMarkup);
    window.removeEventListener('pointerdown', cleanup, true);
    window.removeEventListener('keydown', cleanup, true);
    clearTimeout(cleanupTimer);
  };
  window.addEventListener('beforeprint', applyPrintMarkup);
  // keydown also disarms so a follow-up Ctrl+P prints the full page again.
  window.addEventListener('pointerdown', cleanup, { once: true, capture: true });
  window.addEventListener('keydown', cleanup, { once: true, capture: true });
  cleanupTimer = setTimeout(cleanup, 60000);
  window.print();
}

// Checks stock for the requested lines; returns a human list of shortages.
function getClothesOrderStockShortages(lines) {
  // Aggregate requested quantity per product+variant BEFORE comparing to
  // stock. Two lines for the same Red/M each ≤ stock individually still
  // oversell when their sum exceeds stock — the deduction is cumulative, so
  // the check must be too.
  const requestedByKey = new Map();
  for (const line of lines) {
    const key = `${line.productId}||${String(line.color || '').trim().toLowerCase()}||${String(line.size || '').trim().toLowerCase()}`;
    const prev = requestedByKey.get(key) || { line, qty: 0 };
    prev.qty += Math.max(0, Math.floor(Number(line.qty) || 0));
    requestedByKey.set(key, prev);
  }
  const shortages = [];
  for (const { line, qty } of requestedByKey.values()) {
    const product = getVisibleClothesProducts().find(p => p.id === line.productId);
    if (!product) continue;
    const variants = Array.isArray(product.variants) ? product.variants : [];
    const match = variants.find(v =>
      String(v?.color || '').trim().toLowerCase() === String(line.color || '').trim().toLowerCase() &&
      String(v?.size || '').trim().toLowerCase() === String(line.size || '').trim().toLowerCase()
    );
    const available = match ? Math.max(0, Math.floor(Number(match.qty) || 0)) : 0;
    if (qty > available) {
      const variant = [line.color, line.size].filter(Boolean).join('/');
      shortages.push(`${product.name}${variant ? ' ' + variant : ''}: ${available} ${clothesIsAr() ? 'متوفر' : 'available'}, ${qty} ${clothesIsAr() ? 'مطلوب' : 'requested'}`);
    }
  }
  return shortages;
}

// Called by handleModalSubmit for state.activeModal === 'clothes-order'.
async function saveClothesOrderFromModal(sure) {
  if (!clothesCanUse()) return false;
  const isAr = clothesIsAr();

  const customerName = Security.sanitizeInput(String(document.getElementById('clothes-order-customer')?.value || ''), { maxLength: 120 }).trim();
  if (!customerName) {
    showNotification(isAr ? 'تنبيه' : 'Validation', isAr ? 'اسم الزبون مطلوب' : 'Customer name is required', 'error');
    return false;
  }
  const customerPhone = Security.sanitizeInput(String(document.getElementById('clothes-order-phone')?.value || ''), { maxLength: 40 }).trim();
  const deliveryFeeLYD = clothesParseMoney(document.getElementById('clothes-order-fee')?.value);
  let paymentStatus = String(document.getElementById('clothes-order-paystatus')?.value || 'Not Paid');  // `let`: adding items to a Paid order turns it Partially Paid below
  let amountPaidLYD = clothesParseMoney(document.getElementById('clothes-order-paid')?.value);
  const paymentMethod = Security.sanitizeInput(String(document.getElementById('clothes-order-method')?.value || ''), { maxLength: 60 }).trim();
  const note = Security.sanitizeInput(String(document.getElementById('clothes-order-note')?.value || ''), { maxLength: 500 }).trim();

  const lines = [];
  for (const l of _clothesTempOrderLines) {
    const productId = String(l?.productId || '').trim();
    const qty = Math.max(0, Math.floor(Number(l?.qty) || 0));
    if (!productId || qty === 0) continue;
    const product = getVisibleClothesProducts().find(p => p.id === productId)
      // Deleted products keep their historical cost for the snapshot.
      || (state.clothesProducts || []).find(p => p && p.id === productId);
    // Cost snapshot: FROZEN at sale time so profit stays correct even if the
    // product's cost price changes later. An existing line already carries its
    // snapshot — keep it, so editing an order for an unrelated reason (e.g.
    // fixing a phone number) never silently rewrites historical profit. Only a
    // newly-added line takes the current product cost. (A line whose product
    // was deleted also keeps its snapshot via the same branch.)
    const prevSnap = Number(l?.costUSDAtSale);
    const hasPrevSnap = Number.isFinite(prevSnap);
    lines.push({
      productId,
      color: String(l?.color || '').trim(),
      size: String(l?.size || '').trim(),
      qty,
      priceLYD: clothesParseMoney(l?.priceLYD),
      costUSDAtSale: hasPrevSnap
        ? Math.round(prevSnap * 100) / 100
        : (product ? Math.round(((Number(product.costUSD) || 0)) * 100) / 100 : 0)
    });
  }
  if (lines.length === 0) {
    showNotification(isAr ? 'تنبيه' : 'Validation', isAr ? 'أضف قطعة واحدة على الأقل (منتج + كمية).' : 'Add at least one item (product + quantity).', 'error');
    return false;
  }

  // A product that has colors/sizes must have one picked (dropdown), so the
  // deduction can never land on a variant that does not exist.
  for (const line of lines) {
    const product = getVisibleClothesProducts().find(p => p.id === line.productId);
    const variants = Array.isArray(product?.variants) ? product.variants : [];
    if (variants.length && findClothesVariantIndex(product, line.color, line.size) === -1) {
      showNotification(
        isAr ? 'تنبيه' : 'Validation',
        isAr ? `اختر اللون والمقاس للمنتج "${product.name}".` : `Choose a color & size for "${product.name}".`,
        'error'
      );
      return false;
    }
  }

  const editingId = String(document.getElementById('clothes-order-editing-id')?.value || '').trim();
  const editTarget = editingId ? getVisibleClothesOrders().find(o => o.id === editingId) : null;
  if (editingId && !editTarget) {
    showNotification(isAr ? 'تعذّر الحفظ' : 'Cannot save', isAr ? 'تم حذف هذا الطلب. أعد فتح القائمة.' : 'This order was deleted. Please reopen the list.', 'error');
    return false;
  }
  if (editTarget && !clothesOrderIsActiveStatus(editTarget.status)) {
    showNotification(isAr ? 'غير ممكن' : 'Not allowed', isAr ? 'لا يمكن تعديل طلب مرتجع أو ملغى.' : 'Cannot edit a Returned/Canceled order.', 'error');
    return false;
  }
  // The server refuses a product with no color/size in stock at all; say so before sending.
  // (An edited order's own products are exempt: their pieces come back first.)
  if (isServerModeEnabled()) {
    const oldLines = Array.isArray(editTarget?.lines) ? editTarget.lines : [];
    for (const line of lines) {
      const product = getVisibleClothesProducts().find(p => p.id === line.productId);
      if (product && !(Array.isArray(product.variants) && product.variants.length) && !oldLines.some(old => old && old.productId === line.productId)) {
        showNotification(isAr ? 'لا يوجد مخزون' : 'No stock', isAr ? `لا يوجد مخزون للمنتج "${product.name}". استلم شحنة له أولاً.` : `"${product.name}" has no stock. Receive a shipment for it first.`, 'error');
        return false;
      }
    }
  }

  // The status and the amount must agree, or typed money is lost without a word: "Not Paid" writes 0 over a
  // typed amount (here and on the server), and "Partially Paid" with nothing typed saved a partial of 0.
  // Refused, never guessed. An edit that leaves an old order's own amount untouched is not "typed": choosing
  // Not Paid there still clears the payment, and an old Partially Paid / 0 record still saves as it is.
  const storedPaidLYD = editTarget ? clothesParseMoney(editTarget.amountPaidLYD) : 0;
  const paidUntouched = !!editTarget && Math.abs(amountPaidLYD - storedPaidLYD) < 0.005;
  if (paymentStatus === 'Not Paid' && amountPaidLYD > 0.005 && !paidUntouched) {
    showNotification(isAr ? 'حالة الدفع لا تطابق المبلغ' : 'Payment status does not match the amount',
      isAr ? `كتبت مبلغاً مدفوعاً (${fmtLyd(amountPaidLYD)}) وحالة الدفع «غير مدفوع». اختر «مدفوع جزئياً» أو «مدفوع»، أو امسح المبلغ.`
        : `You typed an amount paid (${fmtLyd(amountPaidLYD)}) but the payment status is Not Paid. Choose Partially Paid or Paid, or clear the amount.`, 'error');
    return false;
  }
  if (paymentStatus === 'Partially Paid' && amountPaidLYD < 0.005 && !(paidUntouched && editTarget.paymentStatus === 'Partially Paid')) {
    showNotification(isAr ? 'حالة الدفع لا تطابق المبلغ' : 'Payment status does not match the amount',
      isAr ? 'حالة الدفع «مدفوع جزئياً» ولم يُكتب المبلغ المدفوع. اكتب المبلغ، أو اختر «غير مدفوع».'
        : 'The payment status is Partially Paid but no amount paid was typed. Type the amount, or choose Not Paid.', 'error');
    return false;
  }

  const totalsProbe = { lines, deliveryFeeLYD };
  const total = getClothesOrderTotals(totalsProbe).totalLYD;
  const alreadyCollected = Number(editTarget?.amountPaidLYD || 0);
  if (paymentStatus === 'Paid' && editTarget && editTarget.paymentStatus === 'Paid' && total > getClothesOrderTotals(editTarget).totalLYD + 0.005 && total > alreadyCollected + 0.005) {
    // More items on a paid order: the extra is still to collect, not collected.
    paymentStatus = 'Partially Paid';
    amountPaidLYD = Number(editTarget.amountPaidLYD || 0);
    showNotification(isAr ? 'الطلب أصبح مدفوعاً جزئياً' : 'Order is now partially paid', isAr ? 'أضيفت قطع بعد الدفع؛ سجّل المبلغ الجديد عند تحصيله.' : 'Items were added after payment; record the extra amount when it is collected.', 'info');
  }
  if (paymentStatus === 'Paid') amountPaidLYD = editTarget ? Math.max(total, alreadyCollected) : total;  // recorded money stays
  if (paymentStatus === 'Not Paid') amountPaidLYD = 0;
  if (amountPaidLYD > total + 0.005 && amountPaidLYD > alreadyCollected + 0.005) {
    showNotification(isAr ? 'المبلغ المدفوع أكبر من الإجمالي' : 'Paid amount exceeds the total', isAr ? `الإجمالي ${fmtLyd(total)}. أدخل مبلغاً مساوياً أو أقل.` : `The order total is ${fmtLyd(total)}. Enter that amount or less.`, 'error');
    return false;
  }

  const payload = { customerName, customerPhone, note, lines, deliveryFeeLYD, paymentStatus, amountPaidLYD, paymentMethod };

  if (isServerModeEnabled()) {
    let attempt = null;
    try {
      const action = editTarget ? 'update' : 'create';
      const expectedLastModified = editTarget ? (_clothesOrderEditBaseline || getClothesOrderExpectedLastModified(editTarget)) : null;  // the version the form was opened on
      attempt = getClothesOrderMutationAttempt(action, editTarget?.id || '', expectedLastModified, payload,
        editTarget ? '' : (_clothesDraftId ||= Security.generateSecureId('clothes_order')));
      const request = {
        action,
        orderId: attempt.orderId,
        idempotencyKey: attempt.idempotencyKey,
        data: payload
      };
      if (editTarget) request.expectedLastModified = expectedLastModified;
      const response = await apiMutateClothesOrder(request);
      applyClothesOrderMutationResponse(response);
      completeClothesOrderMutationAttempt(attempt);
      showNotification(
        editTarget ? (isAr ? 'تم الحفظ' : 'Saved') : (isAr ? 'تم الإنشاء' : 'Created'),
        editTarget
          ? (isAr ? 'تم تحديث الطلب والمخزون معاً.' : 'Order and stock updated together.')
          : (isAr ? 'تم إنشاء الطلب وخصم القطع من المخزون.' : 'Order created and pieces taken from stock.'),
        'success'
      );
      return true;
    } catch (e) {
      // Do not mutate local stock on failure. In particular, a 409 means the
      // authoritative server rejected insufficient stock or a stale edit.
      // Keeping the attempt lets a response-loss retry replay safely.
      if (editTarget && typeof isVersionConflict409 === 'function' && isVersionConflict409(e)) {
        try {  // a colleague saved first: show their lines and take their version as the new baseline
          const fresh = await apiGetEntity('clothesOrders', editTarget.id);
          if (fresh?.data) {
            const latest = upsertServerBackedRecord('clothesOrders', fresh);
            // Only into this order's own form (updateRecord's rule): after Cancel and another form opened
            // during the two round trips, that form keeps its lines, version and typing.
            if (state.activeModal === 'clothes-order' && state.modalData && String(state.modalData.id) === String(editTarget.id)) {
              reseedClothesEditState('clothesOrders', latest);
              state.modalData = latest;
              renderModal();
            }
          }
        } catch (_) {}
      }
      showClothesOrderMutationError(e);
      return false;
    }
  }
  // Local mode, as the server does: a "partial" payment covering the whole total is Paid.
  if (paymentStatus === 'Partially Paid' && total > 0 && amountPaidLYD >= total - 0.005) payload.paymentStatus = paymentStatus = 'Paid';

  // For stock checking on edit: the old pieces come back first, so check
  // against stock as it would be AFTER restoring them.
  if (editTarget && editTarget.stockDeducted) {
    if (!await applyClothesOrderStockDelta(editTarget, 1)) return false; // restore old pieces
  }
  const shortages = getClothesOrderStockShortages(lines);
  if (shortages.length && !sure) {
    // Put the old pieces back the way they were BEFORE asking, so nothing is half-done while the
    // question is open. After a yes the whole save runs again from the form, in one go.
    if (editTarget && editTarget.stockDeducted) await applyClothesOrderStockDelta(editTarget, -1);
    return await appConfirm((isAr
      ? 'تنبيه: المخزون غير كافٍ للقطع التالية:\n\n'
      : 'Warning: not enough stock for these items:\n\n') + shortages.join('\n') + (isAr
      ? '\n\nهل تريد المتابعة رغم ذلك؟ (سيصبح المخزون صفراً)'
      : '\n\nContinue anyway? (stock will floor at zero)'), 'go') ? saveClothesOrderFromModal(true) : false;
  }

  if (editTarget) {
    if (!await applyClothesOrderStockDelta({ lines }, -1)) return false; // deduct the new pieces
    const saved = await updateRecord(state.clothesOrders, editTarget.id, { ...payload, stockDeducted: true });
    if (!saved) return false;
    // updateRecord keeps customerName as a creation stamp (receipts, ads). On a clothes order it is a
    // plain field the form edits, as on the server, so the typed name is written here.
    const savedAt = state.clothesOrders.findIndex(o => o && o.id === editTarget.id);
    if (savedAt !== -1 && state.clothesOrders[savedAt].customerName !== customerName) {
      state.clothesOrders[savedAt] = { ...state.clothesOrders[savedAt], customerName };
      markCollectionDirty('clothesOrders');
      saveState();
      RenderQueue.schedule('clothesOrderCustomerName');
    }
    showNotification(isAr ? 'تم الحفظ' : 'Saved', isAr ? 'تم تحديث الطلب.' : 'Order updated.', 'success');
  } else {
    if (!await applyClothesOrderStockDelta({ lines }, -1)) return false; // pieces leave the warehouse
    // Sequential order number; max over ALL records (deleted included) so a
    // number is never reused after a delete.
    const nextNo = 1 + (state.clothesOrders || []).reduce((m, x) => Math.max(m, Math.floor(Number(x?.orderNo) || 0)), 0);
    const saved = await addRecord(state.clothesOrders, {
      ...payload,
      orderNo: nextNo,
      status: 'New',
      stockDeducted: true,
      deliveredAt: null,
      paidAt: paymentStatus === 'Paid' ? new Date().toISOString() : null,
      createdAt: new Date().toISOString()
    });
    if (!saved) return false;
    showNotification(isAr ? 'تم الإنشاء' : 'Created', isAr ? 'تم إنشاء الطلب وخصم القطع من المخزون.' : 'Order created and pieces taken from stock.', 'success');
  }
  return true;
}
