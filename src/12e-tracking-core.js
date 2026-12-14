// TRACKING SCREENS, shared part (lazy, admin-tools.js): the Daily summary (12f), the Customer
// statement (12g) and the Office alerts (12h). The startup bundle holds only their routes, menu lines,
// the statement's customer id and the open-alerts count (src/12b0-admin-tools-loader.js).
//
// These screens only READ. Every money figure comes from a function another screen already uses, so a
// number here is the number there; USD and LYD stay side by side and are never added together.

// renderView() hands the three views here once the bundle is loaded.
function renderTrackingView(view) {
  if (view === 'today') return renderTodayView();
  if (view === 'statement') return renderStatementView();
  return renderOfficeAlertsView();
}

// Sign-out: nothing one account read may be shown to the next (called from the live-sync reset).
function trackingReset() {
  if (typeof todayReset === 'function') todayReset();
  if (typeof statementReset === 'function') statementReset();
  if (typeof officeAlertsReset === 'function') officeAlertsReset();
}

// A stored date as a calendar day on this device, "YYYY-MM-DD", or '' when it cannot be read.
// A plain day ("2026-11-19", or the same day written as midnight UTC) is that calendar day; a real
// timestamp falls on the day it shows on this device. The same reading as fmtDay and the
// Reconciliation screen (getAdReconciliationCalendarDay), so the three never disagree about a day.
function trackingDayKey(value) {
  if (value == null || value === '') return '';
  if (typeof value === 'string') {
    const raw = value.trim();
    const plain = (!raw.includes('T') || /T00:00:00(\.000)?Z$/.test(raw)) ? raw.match(/^(\d{4})-(\d{2})-(\d{2})/) : null;
    if (plain) {
      const probe = new Date(Number(plain[1]), Number(plain[2]) - 1, Number(plain[3]));
      return probe.getFullYear() === Number(plain[1]) && probe.getMonth() === Number(plain[2]) - 1 && probe.getDate() === Number(plain[3])
        ? `${plain[1]}-${plain[2]}-${plain[3]}` : '';
    }
  }
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime())) return '';
  const pad = n => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

// The day key `days` calendar days after (or before) a day key; DST-safe (noon arithmetic).
function trackingShiftDay(dayKey, days) {
  const m = String(dayKey || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return '';
  const date = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 12);
  date.setDate(date.getDate() + Math.trunc(Number(days) || 0));
  return trackingDayKey(date);
}

// A time for sorting rows by date: milliseconds, or 0 when the value cannot be read.
function trackingTime(value) {
  if (value == null || value === '') return 0;
  const key = typeof value === 'string' ? trackingDayKey(value) : '';
  const plain = typeof value === 'string' && (!value.includes('T') || /T00:00:00(\.000)?Z$/.test(value.trim()));
  if (plain && key) { const [y, m, d] = key.split('-').map(Number); return new Date(y, m - 1, d).getTime(); }
  const ts = new Date(value).getTime();
  return Number.isFinite(ts) ? ts : 0;
}
