// ==========================================
// OLD LYD-ONLY AD DEBTS (u1#3): THE DIALOG AND THE LOCAL PLANNER (admin-tools.js, lazy)
// ==========================================
// An old unpaid ad could keep its debt on a receipt only as dinars (dueAmountToUseLYD) with no trusted rate.
// Readers count it as $0 and nothing may guess its dollars, yet it is the debt's only record: stop, relink,
// edit and unsettle refuse until this dialog prices it at a rate a person types (one dollar row, capped at the
// ad's unfunded spend) or releases it. Server: POST /api/ads/{id}/legacy-lyd-debt, quote then commit
// (server/legacy_lyd_debt.py, plan_legacy_lyd_debt); local mode runs planLocalOldLydDebt, the same plan.
// Startup code reaches this file only through resolveAdOldLydDebt (12b0-admin-tools-loader.js).

// The server's own refusals: local mode throws the same texts, so the startup rows (_SERVER_REFUSAL_AR)
// and describe409 read them the same way in both modes.
const OLD_DEBT_TEXT = Object.freeze({
  none: 'This ad has no old LYD debt without a rate',
  refund: "Undo this ad's refund before setting its old debt rate",
  changed: 'The old debt amount changed; review it again',
  cent: 'At this rate the old debt is less than one cent; check the rate',
  rate: "Enter the old debt's exchange rate: above 0.001, at most 1000, and not 1",
  capped: 'At this rate the old debt is more than this ad still owes, so the rate may be wrong; confirm the capped amount to save it',
  forbidden: 'Only an Admin, or someone who can edit both ads and receipts, can release an old debt without recording it',
  reason: 'Enter why this old debt cannot be recorded',
  review: "This ad's old LYD debt needs review: its receipt or amount is unknown, so it can only be released without recording"
});
// Only this dialog's requests can meet these refusals, so their rows join the startup table (08-data-audit.js)
// when this bundle loads; the stop/edit refusal every flow can meet (R1) is there already.
_SERVER_REFUSAL_AR.push(
  ['This ad has no old LYD debt without a rate', 'سُجّل الدين القديم لهذا الإعلان أو أُسقط من قبل. حدّث البيانات وراجع الإعلان.', "This ad's old debt was already recorded or released. Refresh the data and check the ad."],
  ["Undo this ad's refund before setting its old debt rate", 'ألغِ استرجاع هذا الإعلان أولاً، ثم حدّد سعر دينه القديم وأعد الاسترجاع.', "Undo this ad's refund first, then set its old debt rate and refund it again."],
  ['The old debt amount changed', 'تغيّر الدين القديم من جهاز آخر. اختر «تحديد سعر الدين القديم» مرة أخرى.', 'The old debt changed on another device. Choose Set old debt rate again.'],
  ['At this rate the old debt is less than one cent', 'بهذا السعر يصبح الدين القديم أقل من سنت واحد. تحقق من السعر.', 'At this rate the old debt is less than one cent. Check the rate.'],
  ["Enter the old debt's exchange rate", 'أدخل سعراً أكبر من 0.001 وحتى 1000، غير 1.', 'Enter a rate above 0.001 and up to 1000, other than 1.'],
  ['At this rate the old debt is more than this ad still owes', 'بهذا السعر يصبح الدين القديم أكبر مما بقي على الإعلان، فربما السعر خاطئ. تحقق من السعر أو أكّد المبلغ الأصغر.', 'At this rate the old debt is more than this ad still owes, so the rate may be wrong. Check the rate, or confirm the smaller amount.'],
  ['Only an Admin, or someone who can edit both ads and receipts, can release an old debt', 'فقط المدير، أو من يملك صلاحية تعديل الإعلانات والوصولات معاً، يمكنه إسقاط دين قديم دون تسجيله.'],
  ['Enter why this old debt cannot be recorded', 'اكتب سبب تعذّر تسجيل هذا الدين القديم.'],
  ["This ad's old LYD debt needs review", 'الدين القديم لهذا الإعلان يحتاج مراجعة: وصله أو مبلغه غير معروف، لذا يمكن فقط إسقاطه دون تسجيل.', "This ad's old debt needs review: its receipt or amount is unknown, so it can only be released without recording."]
);
const _OLD_DEBT_TERMINAL = ['Stopped', 'Canceled', 'Completed', 'Lost'];
// Refusals of the receipt's room or shape: the price cannot be booked there, so "Release without recording" is offered.
const _OLD_DEBT_UNBOOKABLE = /insufficient|belongs? to (another|different) customers?|not an In Shop receipt|requires? (paid|an unpaid) receipts?|pending assigned delivery|receipt not found|funding baseline|between zero and the ad amount|must use (one|the) linked|exceeds its authoritative amount/i;

const _oldDebtT = (en, ar) => (state.language === 'ar' ? ar : en);
function _oldDebtError(status, message) {
  return Object.assign(new Error(message), { status });
}
const _oldDebtMinorText = minor => `${Math.floor(minor / 100)}.${String(minor % 100).padStart(2, '0')}`;
const _oldDebtRateText = e4 => `${Math.floor(e4 / 10000)}.${String(e4 % 10000).padStart(4, '0')}`;

// ------------------------------------------ the rate a person types

// The typed rate in 1/10000 units (the server rounds half up to 4 decimals), or null. Arabic and Persian digits,
// U+066B and the Arabic comma fold as sanitizeMoneyInput folds them: "1,250" is grouping, "4,85" a decimal.
function _oldDebtRateE4(raw) {
  let text = normalizeDigitsAscii(raw).replace(/،/g, ',').replace(/٫/g, '.').trim();
  if (text.includes(',')) {
    text = text.includes('.') || /^\d{1,3}(,\d{3})+(\.\d*)?$/.test(text) ? text.split(',').join('') : text.replace(',', '.');
  }
  const m = /^(\d*)(?:\.(\d*))?$/.exec(text);
  if (!m || !(m[1] || m[2])) return null;
  const whole = m[1].replace(/^0+(?=\d)/, ''), digits = `${m[2] || ''}00000`;
  if (whole.length > 6) return null;
  return Number(whole || 0) * 10000 + Number(digits.slice(0, 4)) + (digits[4] >= '5' ? 1 : 0);
}

// The rate rounded as the server rounds it, or null: above 0.001, at most 1000 and not 1 (refused, never clamped).
function parseOldLydDebtRate(raw) {
  const e4 = _oldDebtRateE4(raw);
  return e4 === null || e4 <= 10 || e4 > 10000000 || e4 === 10000 ? null : e4 / 10000;
}

// round_half_up(lyd / rate) in exact integers: the server planner's (and _financial_legacy_lyd_due_minor's) formula.
function oldLydDebtPricedMinor(lydMinor, rate) {
  const e4 = Math.round(Number(rate) * 10000), num = 2 * lydMinor * 10000 + e4, den = 2 * e4;
  if (!(e4 > 0)) return 0;
  let q = Math.floor(num / den);
  if (q * den > num) q -= 1; else if ((q + 1) * den <= num) q += 1;  // exact, whatever the float division rounded to
  return q;
}

// ------------------------------------------ the plan (local mode; the same plan as the server's)

function _oldDebtReceiptLabel(receipt, rid) {
  for (const key of ['serialNumber', 'finalReceiptNo', 'tempReceiptNo']) {
    const value = String(receipt?.[key] || '').trim();
    if (value) return value.slice(0, 80);
  }
  return rid;
}

function _oldDebtRows(map) {
  return [...map.entries()].filter(([, amount]) => amount > 0).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([receiptId, amount]) => ({ receiptId, amountUSD: amount / 100 }));
}

function _oldDebtWithHistory(plan, changes, actorName, nowIso) {
  const history = Array.isArray(plan.editHistory) ? [...plan.editHistory] : [];
  history.push({ editedAt: nowIso, editedBy: actorName || 'System', changes });
  return Object.assign(plan, { editHistory: history, editCount: history.length, lastUpdated: nowIso });
}

// Pure, as the server's plan_legacy_lyd_debt: { plan (the ad to write; null for a review, or a price still
// without its rate), quote }. Order: an explicit cannot_book release; review when the ad has a paid row on the
// debt's receipt (an old stamp, never the debt's receipt); release when the receipt is closed; review when the
// amount is $0, missing or a Paid baseline; release when paid rows plus company money cover it; price otherwise,
// capped at the unfunded amount. reclassifyPaid / applyStop stand in for the server's settle conversion and stop.
// unassignedCompanyMinor: the receipt's company coverage no ad holds; the record takes it first, as a company row.
function planLocalOldLydDebt(ad, receipt, { rate = null, cannotBook = false, reason = '', actorName = '', nowIso = '',
  reclassifyPaid = _oldDebtLocalPaid, applyStop = _oldDebtLocalReplanStop, unassignedCompanyMinor = 0 } = {}) {
  let rateE4 = null;
  if (rate !== null && rate !== undefined) {
    const parsed = parseOldLydDebtRate(String(rate));
    if (parsed === null) throw _oldDebtError(400, OLD_DEBT_TEXT.rate);
    rateE4 = Math.round(parsed * 10000);
  }
  const rid = getAdUnpricedLydDebtReceiptId(ad);
  if (!rid) throw _oldDebtError(409, OLD_DEBT_TEXT.none);
  const sum = map => [...map.values()].reduce((total, amount) => total + amount, 0);
  const lyd = _localFundingMinor(ad.dueAmountToUseLYD);
  const held = receipt && !receipt._deleted ? receipt : null;
  const closed = !held || ['Canceled', 'Lost', 'Destroyed'].includes(String(held.status || '')) || String(held.deliveryStatus || '') === 'Canceled';
  const paid = !closed && (String(held.status || '') === 'Paid' || held.isPaid === true);
  const company = sum(_oldLydRowsMap(ad.companyFundingAllocations)) + _localFundingMinor(ad.companyDirectCoverageUSD);
  const method = String(ad.collectionMethod || '');
  let paidRaw = ad.receiptAllocations;
  if (method === 'driver' && !(Array.isArray(paidRaw) && paidRaw.length)) paidRaw = ad.mergedPaidAllocations;  // older Driver rows
  const paidRows = _oldLydRowsMap(paidRaw);
  const base = ad.stopAllocationBaseline && typeof ad.stopAllocationBaseline === 'object' && !Array.isArray(ad.stopAllocationBaseline)
    ? ad.stopAllocationBaseline : null;
  let target, funded, stamp = (paidRows.get(rid) || 0) > 0, settledBase = false;
  if (base) {  // measured against the ad's ORIGINAL funding, as the stop that froze it was
    const basePaid = _oldLydRowsMap(base.receipt);
    target = _localFundingMinor(ad.amountUSD);
    funded = sum(basePaid) + sum(_oldLydRowsMap(base.due)) + company
      + (String(base.dueLegacyReceiptId || rid) === rid ? 0 : _localFundingMinor(base.dueLegacy));
    stamp = stamp || (basePaid.get(rid) || 0) > 0;
    settledBase = !!base.paymentStatus && getAdPaymentState({ paymentStatus: base.paymentStatus }) === 'paid';
  } else {
    target = _localFundingMinor(ad.spentUSD !== undefined && ad.spentUSD !== null ? ad.spentUSD : ad.amountUSD);
    funded = sum(paidRows) + company;
  }
  const unfunded = target - funded;
  const receiptRate = held && _oldLydRateTrusted(held.exchangeRate) ? Number(String(held.exchangeRate).trim()) : null;
  const quote = {
    action: 'price', releaseReason: null, reviewReason: null, receiptId: rid, receiptLabel: _oldDebtReceiptLabel(held, rid),
    receiptVisible: true, receiptPaid: held ? paid : null, receiptRate, lydMinor: lyd, exchangeRate: null, pricedMinorUSD: null,
    recordMinorUSD: 0, companyMinorUSD: 0, recordedAs: null, capped: false, rateMismatch: false, budgetWillChange: false,
    budgetAfterEditMinorUSD: null, cannotBookAllowed: false
  };
  let release = cannotBook ? 'cannot_book' : null, review = null;
  if (!release) {
    if (stamp) review = 'receipt_unknown';
    else if (closed) release = 'receipt_closed';
    else if (target <= 0 || settledBase) review = 'amount_unknown';
    else if (unfunded <= 0) release = 'already_funded';
  }
  let plan = { ...ad, dueAmountToUseLYD: 0 };
  const lydText = `${_oldDebtMinorText(lyd)} LYD`;
  if (release) {
    Object.assign(quote, { action: 'release', releaseReason: release });
    if (method === 'in_shop' && String(ad.receiptId || '') === rid) plan.receiptId = '';  // as a receipt cancel does; a Driver link stays
    const changes = [{ field: 'Old LYD Debt', from: lydText, to: '0.00 LYD' }];
    if (release === 'cannot_book') changes.push({ field: 'Old LYD Debt Release Reason', from: '—', to: reason });
    return { plan: _oldDebtWithHistory(plan, changes, actorName, nowIso), quote };
  }
  if (review) return { plan: null, quote: Object.assign(quote, { action: 'review', reviewReason: review }) };
  const recordedAs = base ? 'stopBaseline' : paid ? 'paid' : 'due';
  quote.recordedAs = recordedAs;
  if (rateE4 === null) return { plan: null, quote };
  const priced = oldLydDebtPricedMinor(lyd, rateE4 / 10000);
  if (priced <= 0) throw _oldDebtError(409, OLD_DEBT_TEXT.cent);
  const record = Math.min(priced, unfunded);
  Object.assign(quote, { exchangeRate: rateE4 / 10000, pricedMinorUSD: priced, recordMinorUSD: record, capped: priced > unfunded });
  const receiptE8 = receiptRate === null ? 0 : Math.round(receiptRate * 1e8);
  quote.rateMismatch = receiptRate !== null && 5 * Math.abs(rateE4 * 10000 - receiptE8) > receiptE8;  // more than 20% off
  if (base) {
    const due = _oldLydRowsMap(base.due);
    due.set(rid, (due.get(rid) || 0) + record);
    plan.stopAllocationBaseline = { ...base, due: _oldDebtRows(due) };
    // The live rows are re-planned from the new baseline at the stored spend in this same write (A2).
    const replanned = applyStop(plan, _localFundingMinor(ad.spentUSD !== undefined && ad.spentUSD !== null ? ad.spentUSD : ad.amountUSD));
    if (sum(_oldLydRowsMap(replanned.companyFundingAllocations)) + _localFundingMinor(replanned.companyDirectCoverageUSD) !== company) {
      throw _oldDebtError(409, 'Conflict: ad funding has changed');
    }
    replanned.status = String(ad.status || replanned.status || '');
    if ('stoppedAt' in ad) replanned.stoppedAt = ad.stoppedAt; else delete replanned.stoppedAt;  // no new stop
    plan = replanned;
  } else {
    plan.dueAllocations = [{ receiptId: rid, amountUSD: record / 100 }];
    plan.dueAmountToUseUSD = record / 100;
    plan.receiptAllocations = _oldDebtRows(paidRows);
    if (method === 'driver') {
      plan.mergedPaidAllocations = plan.receiptAllocations.map(row => ({ ...row }));
      plan.hasMergedPaidFunds = plan.receiptAllocations.length > 0;
    }
    if (recordedAs === 'due' && method === 'in_shop' && !_OLD_DEBT_TERMINAL.includes(String(ad.status || ''))
        && sum(paidRows) + record + company < _localFundingMinor(ad.amountUSD)) {
      // The next ordinary edit re-derives an In-Shop budget from its funding.
      Object.assign(quote, { budgetWillChange: true, budgetAfterEditMinorUSD: sum(paidRows) + record + company });
    }
  }
  const liveDue = _oldLydRowsMap(plan.dueAllocations).get(rid) || 0;
  if (unassignedCompanyMinor > 0 && liveDue > 0) plan = _oldDebtLandCoverage(plan, rid, Math.min(unassignedCompanyMinor, liveDue), quote);
  if (paid) plan = reclassifyPaid(plan, rid) || plan;
  let to = `${lydText} ÷ ${_oldDebtRateText(rateE4)} = ${_oldDebtMinorText(priced)} USD`;
  if (record !== priced) to += `; ${_oldDebtMinorText(record)} USD recorded`;
  if (quote.companyMinorUSD) to += `; ${_oldDebtMinorText(quote.companyMinorUSD)} USD covered by the company`;
  return { plan: _oldDebtWithHistory(plan, [{ field: 'Old LYD Debt', from: lydText, to }], actorName, nowIso), quote };
}

// The server's plan_company_debt_coverage on this ad alone (its due path): `moved` cents of the due row become a
// company row, and a stop baseline's due row gives up the same cents so no later stop charges the customer for them.
function _oldDebtLandCoverage(plan, rid, moved, quote) {
  const sum = map => [...map.values()].reduce((total, amount) => total + amount, 0);
  const due = _oldLydRowsMap(plan.dueAllocations), company = _oldLydRowsMap(plan.companyFundingAllocations);
  due.set(rid, (due.get(rid) || 0) - moved);
  company.set(rid, (company.get(rid) || 0) + moved);
  const next = {
    ...plan, dueAllocations: _oldDebtRows(due), companyFundingAllocations: _oldDebtRows(company), dueAmountToUseUSD: sum(due) / 100,
    dueAmountToUseLYD: 0, customerDueUSD: sum(due) / 100, companyFundedUSD: sum(company) / 100
  };
  const base = plan.stopAllocationBaseline;
  if (base && typeof base === 'object' && !Array.isArray(base)) {
    const baseDue = _oldLydRowsMap(base.due);
    baseDue.set(rid, (baseDue.get(rid) || 0) - Math.min(baseDue.get(rid) || 0, moved));
    next.stopAllocationBaseline = { ...base, due: _oldDebtRows(baseDue) };
  }
  quote.companyMinorUSD = moved;
  return next;
}

// The receipt's company coverage no ad's company row holds yet (server: unassigned_coverage_minor); junk reads 0.
function _oldDebtUnassignedCoverage(receipt, rid) {
  if (!receipt || receipt.companyCoveredUSD === undefined || receipt.companyCoveredUSD === null || !rid) return 0;
  try {
    let assigned = 0;
    for (const row of state.ads || []) {
      if (row && !row._deleted && String(row.recordType || '') !== 'receipt') assigned += _oldLydRowsMap(row.companyFundingAllocations).get(rid) || 0;
    }
    return Math.max(_localFundingMinor(receipt.companyCoveredUSD) - assigned, 0);
  } catch (_) {
    return 0;
  }
}

// The settle conversion for a debt receipt that is already Paid (the server's reclassify): the plan stands in for
// this ad while the local settle planner runs, and the live list is put back whatever happens, so a receipt
// without room (the planner throws) changes nothing.
function _oldDebtLocalPaid(plan, rid) {
  const index = (state.ads || []).findIndex(row => row && String(row.id) === String(plan.id));
  if (index === -1) return plan;
  const live = state.ads[index];
  // Another ad's unpriced old debt counts as $0 here, as on the server (its reclassify plans this ad alone); the
  // settle planner otherwise throws on that ad's missing rate and neither debt could ever be priced or released.
  const held = [];
  state.ads.forEach((row, at) => {
    if (at !== index && row && !row._deleted && getAdUnpricedLydDebtReceiptId(row)) held.push([at, row]);
  });
  state.ads[index] = plan;
  for (const [at, row] of held) state.ads[at] = { ...row, dueAmountToUseLYD: 0 };
  try {
    return planLocalReceiptPaidAdUpdates(rid).find(item => item.index === index)?.data || plan;
  } finally {
    state.ads[index] = live;
    for (const [at, row] of held) state.ads[at] = row;
  }
}

// A local stop sets every live row to its baseline share at spent / pool (16-actions-io.js); the new baseline due
// row is planned the same way, so the stored spend draws on the priced debt now, never only at the next stop.
function _oldDebtLocalReplanStop(plan, spentMinor) {
  const base = plan.stopAllocationBaseline || {};
  const paid = _oldLydRowsMap(base.receipt), due = _oldLydRowsMap(base.due);
  const pool = [...paid.values(), ...due.values()].reduce((total, amount) => total + amount, 0);
  const share = pool > 0 ? Math.min(spentMinor / pool, 1) : 0;
  const rows = map => [...map.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([receiptId, amount]) => ({ receiptId, amountUSD: Math.round(amount * share) / 100 }));
  const next = { ...plan, receiptAllocations: rows(paid), dueAllocations: rows(due), dueAmountToUseLYD: 0 };
  next.dueAmountToUseUSD = next.dueAllocations.reduce((total, row) => total + Math.round(row.amountUSD * 100), 0) / 100;
  if (getAdPaymentState(next) === 'not_paid' && String(next.collectionMethod || '') === 'driver') {
    next.mergedPaidAllocations = next.receiptAllocations.map(row => ({ ...row }));
  }
  return next;
}

// Local receipt room, read as the server's validators read it. The debt receipt's free amount counts this ad's own
// old figure back (the readers priced it at the receipt's rate); a re-planned paid row that grows needs its room.
function _oldDebtLocalCapacity(ad, plan, receipt) {
  const rid = getAdUnpricedLydDebtReceiptId(ad), driver = String(ad.collectionMethod || '') === 'driver';
  if (String(receipt?.customerId || '') !== String(ad.customerId || '')) {
    throw _oldDebtError(400, driver ? 'Linked delivery receipt belongs to another customer' : 'Linked In Shop receipt belongs to another customer');
  }
  // One pot: a company row the price lands draws on the receipt like its other rows (server: the combined check and
  // _refuse_overcommitted_receipt). A Paid receipt's paid row alone is checked by the settle planner.
  const paidReceipt = getReceiptPaymentState(receipt) === 'paid';
  const rowsOn = row => ['receiptAllocations', 'dueAllocations', 'companyFundingAllocations']
    .reduce((total, key) => total + (_oldLydRowsMap(row[key]).get(rid) || 0), 0);
  const landed = (_oldLydRowsMap(plan.companyFundingAllocations).get(rid) || 0) - (_oldLydRowsMap(ad.companyFundingAllocations).get(rid) || 0);
  if (!paidReceipt || landed > 0) {
    const usage = getDeliveryReceiptDueUsage(receipt);
    const out = (Array.isArray(receipt.transfers) ? receipt.transfers : []).reduce((total, row) => total + (Number(row?.amountUSD) || 0), 0);
    const own = getAdLegacyDueMirrorUSD(ad, rid, receipt.exchangeRate || state.defaultExchangeRate || 1);
    const covered = paidReceipt ? Math.max(parseFloat(receipt.companyCoveredUSD) || 0, 0) : 0;  // a settled pot counts the company's share
    const free = Math.round((usage.totalDueUSD + covered - usage.usedDueUSD - (usage.usedCompanyUSD || 0) - out + own) * 100);
    if (rowsOn(plan) - rowsOn(ad) > free) {
      throw _oldDebtError(409, landed > 0 ? `Insufficient balance on receipt ${rid}`
        : driver ? 'Insufficient delivery due credit' : 'Insufficient In Shop receipt balance');
    }
  }
  let beforeRaw = ad.receiptAllocations;
  if (driver && !(Array.isArray(beforeRaw) && beforeRaw.length)) beforeRaw = ad.mergedPaidAllocations;
  const before = _oldLydRowsMap(beforeRaw);
  for (const [id, amount] of _oldLydRowsMap(plan.receiptAllocations)) {
    const grows = amount - (before.get(id) || 0);
    if (grows <= 0 || id === rid) continue;
    const held = (state.receipts || []).find(row => row && !row._deleted && String(row.id) === id);
    if (!held || grows > Math.round((getReceiptUsageStats(held).remainingUSD || 0) * 100)) {
      throw _oldDebtError(409, `Insufficient balance on receipt ${id}`);
    }
  }
}

function _oldDebtMayRelease() {
  return can('ads', 'edit') && can('receipts', 'edit');
}

// The local quote: the refusals the route raises before its plan, the plan, and a price's receipt-room check.
function _oldDebtLocalQuote(ad, { rate = null, cannotBook = false, reason = '' } = {}) {
  if (rate !== null && rate !== undefined && parseOldLydDebtRate(String(rate)) === null) throw _oldDebtError(400, OLD_DEBT_TEXT.rate);
  if (cannotBook && !_oldDebtMayRelease()) throw _oldDebtError(403, OLD_DEBT_TEXT.forbidden);
  const rid = getAdUnpricedLydDebtReceiptId(ad);
  if (rid && ['Full', 'Partial'].includes(String(ad.refundType || ''))) throw _oldDebtError(409, OLD_DEBT_TEXT.refund);
  const receipt = rid ? (state.receipts || []).find(row => row && String(row.id) === rid) || null : null;
  const { plan, quote } = planLocalOldLydDebt(ad, receipt, {
    rate, cannotBook, reason, actorName: state.currentUser?.name || '', nowIso: new Date().toISOString(),
    unassignedCompanyMinor: _oldDebtUnassignedCoverage(receipt && !receipt._deleted ? receipt : null, rid)
  });
  quote.cannotBookAllowed = _oldDebtMayRelease();
  if (plan && quote.action === 'price') _oldDebtLocalCapacity(ad, plan, receipt);
  return { plan, quote };
}

// Local mode's commit: the route's refusals, one write through updateRecord, and a local audit row.
// expectedCompanyMinorUSD is the company share the confirm showed (none named reads 0), checked like the record.
async function applyLocalOldLydDebt(ad, { rate = null, cannotBook = false, reason = '', expectedRecordMinorUSD = null, expectedCompanyMinorUSD = 0,
  acknowledgeCapped = false } = {}) {
  const text = String(reason || '').trim().slice(0, 500);
  if (cannotBook && !text) throw _oldDebtError(400, OLD_DEBT_TEXT.reason);
  const { plan, quote } = _oldDebtLocalQuote(ad, { rate, cannotBook, reason: text });
  if (quote.action === 'review') throw _oldDebtError(409, OLD_DEBT_TEXT.review);
  if (!plan) throw _oldDebtError(400, OLD_DEBT_TEXT.rate);
  if (Number(expectedRecordMinorUSD) !== quote.recordMinorUSD || Number(expectedCompanyMinorUSD || 0) !== quote.companyMinorUSD) {
    throw _oldDebtError(409, OLD_DEBT_TEXT.changed);
  }
  if (quote.capped && !acknowledgeCapped) throw _oldDebtError(409, OLD_DEBT_TEXT.capped);
  delete plan._lastModified;
  if (!await updateRecord(state.ads, ad.id, plan, ad._lastModified)) throw _oldDebtError(409, 'Conflict: ad has changed');
  const saved = (state.ads || []).find(row => row && String(row.id) === String(ad.id)) || null;
  if (saved && saved._legacyRowless) {  // its stored row has funding rows now
    delete saved._legacyRowless;
    markCollectionDirty('ads');
  }
  addLog('update', 'ad', ad.id, quote.action === 'price' ? 'Old LYD debt priced' : 'Old LYD debt released', {
    lydMinor: quote.lydMinor, exchangeRate: quote.exchangeRate, pricedMinorUSD: quote.pricedMinorUSD, recordMinorUSD: quote.recordMinorUSD,
    companyMinorUSD: quote.companyMinorUSD, receiptId: quote.receiptId, recordedAs: quote.recordedAs, releaseReason: quote.releaseReason, capped: quote.capped,
    ...(cannotBook ? { reason: text } : {})
  });
  return { committed: true, quote, ad: saved, replayed: false };
}

// ------------------------------------------ the server

async function apiLegacyLydDebt(adId, payload) {
  const safeAdId = String(adId || '');
  if (!Security.isValidRecordId(safeAdId)) throw new Error('Invalid ad id');
  const identity = getServerSessionIdentity();
  const response = await apiJson(`/api/ads/${encodeURIComponent(safeAdId)}/legacy-lyd-debt?include_media=false`, {
    method: 'POST',
    body: payload
  }, { timeoutMs: TIME_CONSTANTS.API_TIMEOUT_LONG_MS });
  if (serverSessionIdentityChanged(identity)) throw makeSessionChangedError();
  const quote = response && typeof response === 'object' && !Array.isArray(response) ? response.quote : null;
  if (!quote || typeof quote !== 'object' || Array.isArray(quote) || !['price', 'release', 'review'].includes(quote.action)
      || !Number.isSafeInteger(quote.lydMinor) || !Number.isSafeInteger(quote.recordMinorUSD) || quote.recordMinorUSD < 0) {
    throw Object.assign(new Error('Invalid old debt response'), { code: 'INVALID_ENTITY_RESPONSE' });
  }
  let ad = null;
  if (response.committed === true) {
    ad = validateServerEntityResponse('ads', response.ad, 'legacyLydDebt.ad');
    ad.data = mergeMutationInlineMedia('ads', ad.data, (state.ads || []).find(row => row && String(row.id) === safeAdId));
  }
  return { committed: response.committed === true, quote, ad, replayed: response.replayed === true };
}

// One question, to the server (or, in local mode, the same plan on this device), on the version the dialog opened on.
async function _oldDebtCall(ad, version, body) {
  if (isServerModeEnabled()) {
    const result = await apiLegacyLydDebt(ad.id, { ...body, expectedLastModified: version });
    if (result.committed) applyValidatedServerEntityBatch([{ collection: 'ads', entity: result.ad }], 'oldLydDebt');
    return result;
  }
  if (Number.isFinite(version) && Number(ad._lastModified) !== version) throw _oldDebtError(409, 'Conflict: ad has changed');
  const options = { rate: body.exchangeRate ?? null, cannotBook: body.releaseReason === 'cannot_book', reason: body.reason || '' };
  if (body.mode !== 'commit') return { committed: false, quote: _oldDebtLocalQuote(ad, options).quote };
  return applyLocalOldLydDebt(ad, { ...options, expectedRecordMinorUSD: body.expectedRecordMinorUSD,
    expectedCompanyMinorUSD: body.expectedCompanyMinorUSD, acknowledgeCapped: body.acknowledgeCapped === true });
}

// ------------------------------------------ the dialog's words

// The receipt as the quote may show it: a person without access to it gets neutral words (A7).
function _oldDebtWords(quote) {
  const label = quote.receiptVisible === false ? '' : String(quote.receiptLabel || '');
  const shown = label ? codePiece(label) : '';
  return {
    label: shown, lyd: fmtLyd(quote.lydMinor / 100),
    onReceipt: shown ? _oldDebtT(` on receipt ${shown}`, ` على الوصل ${shown}`) : _oldDebtT(' on its receipt', ' على وصله')
  };
}

function _oldDebtPromptText(quote) {
  const { label, lyd, onReceipt } = _oldDebtWords(quote);
  const lines = [
    _oldDebtT("Set the old debt's exchange rate", 'تحديد سعر صرف الدين القديم'),
    _oldDebtT(`This ad owes ${lyd}${onReceipt}, recorded before the app kept dollars.`, `على هذا الإعلان ${lyd}${onReceipt}، سُجّلت قبل أن يحفظ التطبيق المبالغ بالدولار.`),
    _oldDebtT('Enter the rate it was recorded at, in LYD for 1 USD. The debt is converted once and kept in dollars.', 'أدخل السعر الذي سُجّلت به، بالدينار لكل 1 دولار. يُحوَّل الدين مرة واحدة ويُحفظ بالدولار.')
  ];
  if (quote.receiptRate != null && label) {
    lines.push(_oldDebtT(`Receipt ${label} is recorded at ${Number(quote.receiptRate)}.`, `الوصل ${label} مسجّل بسعر ${Number(quote.receiptRate)}.`));
  }
  return lines.join('\n');
}

function _oldDebtPriceText(quote) {
  const { label, lyd, onReceipt } = _oldDebtWords(quote);
  const priced = fmtUsd(quote.pricedMinorUSD / 100), record = fmtUsd(quote.recordMinorUSD / 100);
  const rate = _oldDebtRateText(Math.round(quote.exchangeRate * 10000));
  const lines = [_oldDebtT('Record this old debt?', 'تسجيل هذا الدين القديم؟'), _oldDebtT(`${lyd} at ${rate} = ${priced}.`, `${lyd} بسعر ${rate} = ${priced}.`)];
  if (quote.capped) {
    lines.push(_oldDebtT(`That is more than this ad still owes, so the rate may be wrong. Only ${record} will be recorded.`, `هذا أكثر مما بقي على الإعلان، فربما السعر خاطئ. سيُسجَّل ${record} فقط.`));
  }
  if (quote.rateMismatch && label) {
    lines.push(_oldDebtT(`This rate is far from receipt ${label}'s rate (${Number(quote.receiptRate)}). Check it before saving.`, `هذا السعر بعيد عن سعر الوصل ${label} (${Number(quote.receiptRate)}). تحقق منه قبل الحفظ.`));
  }
  if (quote.budgetWillChange) {
    const after = fmtUsd(quote.budgetAfterEditMinorUSD / 100);
    lines.push(_oldDebtT(`The next edit of this ad will set its budget to ${after}.`, `عند تعديل هذا الإعلان لاحقاً تصبح ميزانيته ${after}.`));
  }
  const company = Math.max(Number(quote.companyMinorUSD) || 0, 0);
  if (company > 0) {
    const covered = fmtUsd(company / 100);
    lines.push(_oldDebtT(`${covered} of it was already covered by the company, so that part is recorded as company money.`, `غطّت الشركة ${covered} منه من قبل، فيُسجَّل هذا الجزء من أموال الشركة.`));
  }
  const rest = company > 0;
  if (quote.recordedAs === 'stopBaseline') {
    lines.push(_oldDebtT("It is added to this stopped ad's original funding, and its balances are updated now.", 'يُضاف إلى التمويل الأصلي لهذا الإعلان المتوقف، وتُحدَّث أرصدته الآن.'));
  } else if (quote.recordMinorUSD > company) {
    // A7: without access to the receipt, a paid and an unpaid receipt read the same.
    if (!label || quote.receiptVisible === false || quote.recordedAs === 'receipt') {
      lines.push(rest ? _oldDebtT('The rest is recorded on its receipt.', 'ويُسجَّل الباقي على وصله.') : _oldDebtT('It is recorded on its receipt.', 'يُسجَّل على وصله.'));
    } else if (quote.recordedAs === 'paid') {
      lines.push(rest
        ? _oldDebtT(`The rest is recorded as paid from receipt ${label}, which is already paid.`, `ويُسجَّل الباقي مدفوعاً من الوصل ${label} لأنه مدفوع.`)
        : _oldDebtT(`Receipt ${label} is already paid, so it is recorded as paid from that receipt.`, `الوصل ${label} مدفوع، لذا يُسجَّل مدفوعاً منه.`));
    } else {
      lines.push(rest ? _oldDebtT(`The rest becomes a dollar debt${onReceipt}.`, `ويصبح الباقي ديناً بالدولار${onReceipt}.`) : _oldDebtT(`It becomes a dollar debt${onReceipt}.`, `يصبح ديناً بالدولار${onReceipt}.`));
    }
  }
  return lines.join('\n');
}

function _oldDebtReleaseText(quote) {
  const { label, lyd } = _oldDebtWords(quote);
  return [
    _oldDebtT('Release the old debt?', 'إسقاط الدين القديم؟'),
    quote.releaseReason === 'already_funded'
      ? _oldDebtT(`This ad's other funding already covers its spend, so its old debt of ${lyd} is no longer owed.`, `تمويل هذا الإعلان الآخر يغطي مصروفه، فلم يعد دينه القديم (${lyd}) مستحقاً.`)
      : _oldDebtT(`${label ? `Receipt ${label}` : 'The receipt'} for this ad's old debt of ${lyd} is canceled, so nothing of it is owed.`, `${label ? `الوصل ${label} الخاص بالدين القديم` : 'وصل الدين القديم'} لهذا الإعلان (${lyd}) ملغى، فلا شيء منه مستحق.`),
    _oldDebtT("The old figure stays in the ad's history.", 'يبقى المبلغ القديم في سجل الإعلان.')
  ].join('\n');
}

function _oldDebtReviewText(quote) {
  const { lyd } = _oldDebtWords(quote);
  return quote.reviewReason === 'amount_unknown'
    ? _oldDebtT(`This ad's amount is $0 or unknown, so its old debt of ${lyd} cannot be measured or recorded.`, `مبلغ هذا الإعلان صفر أو غير معروف، فلا يمكن قياس دينه القديم (${lyd}) أو تسجيله.`)
    : _oldDebtT(`This ad's old debt of ${lyd} names a receipt the ad already paid from, so its real receipt is unknown and it cannot be recorded.`, `الدين القديم لهذا الإعلان (${lyd}) يشير إلى وصل دفع منه الإعلان من قبل، فوصله الحقيقي غير معروف ولا يمكن تسجيله.`);
}

function _oldDebtFailureText(error, quote = null) {
  if (_isConnectionFailure(error)) {
    return _oldDebtT('The server did not answer, so the old debt may have been saved. Refresh the data and check the ad.', 'لم يرد الخادم، فربما حُفظ الدين القديم. حدّث البيانات وراجع الإعلان.');
  }
  const raw = String(error?.message || '');
  if (/insufficient/i.test(raw)) {
    const label = quote ? _oldDebtWords(quote).label : '';
    return _oldDebtT(`${label ? `Receipt ${label}` : 'Its receipt'} does not have enough balance left for this old debt.`, `${label ? `الوصل ${label}` : 'وصله'} لا يملك رصيداً كافياً لهذا الدين القديم.`);
  }
  if (error?.status === 409) {
    return describe409(error, _oldDebtT('This ad changed on another device. Refresh the data, then try again.', 'تم تغيير هذا الإعلان من مستخدم آخر. حدّث البيانات ثم أعد المحاولة.'));
  }
  if (error?.status === 403 && /^forbidden$/i.test(raw.trim())) return _oldDebtT("You don't have permission for this action.", 'ليس لديك صلاحية لهذا الإجراء.');
  const text = _serverRefusalText(raw);
  return state.language === 'ar' && !/[؀-ۿ]/.test(text) ? 'تعذر حفظ الدين القديم.' : (text || 'The old debt could not be saved.');
}

function _oldDebtCannotText(quote, error) {
  const { lyd } = _oldDebtWords(quote);
  const reason = _oldDebtFailureText(error, quote);
  return _oldDebtT(`The old debt of ${lyd} cannot be recorded: ${reason}`, `لا يمكن تسجيل الدين القديم (${lyd}): ${reason}`);
}

function _oldDebtFailed(error, quote = null) {
  showNotification(_oldDebtT('Old Debt Not Saved', 'لم يُحفظ الدين القديم'), _oldDebtFailureText(error, quote), 'error');
  return false;
}

// ------------------------------------------ the dialog

// One save, with a fresh key: a commit is bound to the ad's version, so a lost answer and a second try never book twice.
async function _oldDebtCommit(call, quote, body) {
  let result;
  try {
    result = await call({ mode: 'commit', ...body, idempotencyKey: ensureOperationIdempotencyKey('', 'old-lyd-debt') });
  } catch (error) {
    if (!body.releaseReason && quote.cannotBookAllowed && _OLD_DEBT_UNBOOKABLE.test(String(error?.message || ''))) {
      return _oldDebtReleaseUnrecorded(call, quote, _oldDebtCannotText(quote, error));
    }
    return _oldDebtFailed(error, quote);
  }
  const saved = result.quote || quote;
  const { lyd, onReceipt } = _oldDebtWords(saved);
  if (saved.action === 'release') {
    showNotification(_oldDebtT('Old Debt Released', 'أُسقط الدين القديم'), _oldDebtT(`The old figure of ${lyd} was removed.`, `أُزيل المبلغ القديم ${lyd}.`), 'success');
    return 'release';
  }
  const record = fmtUsd(saved.recordMinorUSD / 100);
  showNotification(_oldDebtT('Old Debt Recorded', 'سُجّل الدين القديم'), _oldDebtT(`${record} is now recorded${onReceipt}.`, `سُجّل ${record}${onReceipt}.`), 'success');
  return 'price';
}

// A3: "Release without recording", for a debt that cannot be priced: an Admin, or someone who may edit both ads
// and receipts, types why; the figure leaves the ad's funding and stays in its history and the audit trail.
async function _oldDebtReleaseUnrecorded(call, quote, why) {
  if (!quote.cannotBookAllowed) {
    showNotification(_oldDebtT('Old Debt Not Saved', 'لم يُحفظ الدين القديم'), `${_serverRefusalText(OLD_DEBT_TEXT.review)} ${_serverRefusalText(OLD_DEBT_TEXT.forbidden)}`, 'error');
    return false;
  }
  const answer = await appPrompt([
    _oldDebtT('Release without recording?', 'إسقاط دون تسجيل؟'),
    why,
    _oldDebtT("Releasing removes the old figure from the ad's funding; it stays in the ad's history, and the ad's spend stays as unpaid debt without a receipt.", 'الإسقاط يزيل المبلغ القديم من تمويل الإعلان ويبقى في سجل الإعلان، ويبقى مصروف الإعلان ديناً غير مدفوع بلا وصل.'),
    _oldDebtT('Write why it cannot be recorded:', 'اكتب سبب تعذّر تسجيله:')
  ].join('\n'), '', _oldDebtT('Release without recording', 'إسقاط دون تسجيل'));
  if (answer === null) return false;
  const reason = String(answer).trim().slice(0, 500);
  if (!reason) {
    showNotification(_oldDebtT('Old Debt Not Saved', 'لم يُحفظ الدين القديم'), _serverRefusalText(OLD_DEBT_TEXT.reason), 'error');
    return false;
  }
  return _oldDebtCommit(call, quote, { releaseReason: 'cannot_book', reason, expectedRecordMinorUSD: 0 });
}

// The dialog: quote, ask the rate (or confirm a release), quote again, confirm with its warnings, save once.
// 'price' | 'release' once the ad changed, else false (Cancel, or a refusal whose toast it showed).
async function resolveAdOldLydDebtNow(adId, { force = false } = {}) {
  const live = () => (state.ads || []).find(row => row && !row._deleted && String(row.id) === String(adId));
  const ad = live();
  if (!ad || (!force && !getAdUnpricedLydDebtReceiptId(ad)) || !canActOnRecord('ads', 'edit', ad.creatorId || ad.createdBy)) return false;
  const version = Number(ad._lastModified);
  if (isServerModeEnabled() && (!Number.isSafeInteger(version) || version < 0)) {
    return _oldDebtFailed(new Error(_oldDebtT('This ad is missing its server version. Refresh and try again.', 'هذا الإعلان بلا رقم نسخة من الخادم. حدّث البيانات ثم أعد المحاولة.')));
  }
  const call = body => _oldDebtCall(live() || ad, version, body);
  let quote;
  try {
    quote = (await call({ mode: 'quote' })).quote;
  } catch (error) {
    return _oldDebtFailed(error);
  }
  if (quote.action === 'review') return _oldDebtReleaseUnrecorded(call, quote, _oldDebtReviewText(quote));
  if (quote.action === 'release') {
    return await appConfirm(_oldDebtReleaseText(quote), _oldDebtT('Release', 'إسقاط')) ? _oldDebtCommit(call, quote, { expectedRecordMinorUSD: 0 }) : false;
  }
  const typed = await appPrompt(_oldDebtPromptText(quote), '', _oldDebtT('Next', 'التالي'));
  if (typed === null) return false;
  const rate = parseOldLydDebtRate(typed);
  if (rate === null) {
    showNotification(_oldDebtT('Rate Not Saved', 'لم يُحفظ السعر'), _serverRefusalText(OLD_DEBT_TEXT.rate), 'error');
    return false;
  }
  let priced;
  try {
    priced = (await call({ mode: 'quote', exchangeRate: rate })).quote;
  } catch (error) {
    return quote.cannotBookAllowed && _OLD_DEBT_UNBOOKABLE.test(String(error?.message || ''))
      ? _oldDebtReleaseUnrecorded(call, quote, _oldDebtCannotText(quote, error))
      : _oldDebtFailed(error, quote);
  }
  if (priced.action !== 'price' || !(priced.recordMinorUSD > 0)) return _oldDebtFailed(_oldDebtError(409, OLD_DEBT_TEXT.changed), quote);
  if (!await appConfirm(_oldDebtPriceText(priced), _oldDebtT('Record debt', 'تسجيل الدين'))) return false;
  // The save carries the split the confirm showed: a company share that moved meanwhile is refused (R4), never re-split.
  return _oldDebtCommit(call, priced, { exchangeRate: rate, expectedRecordMinorUSD: priced.recordMinorUSD,
    expectedCompanyMinorUSD: Math.max(Number(priced.companyMinorUSD) || 0, 0), acknowledgeCapped: priced.capped === true });
}
