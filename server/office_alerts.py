"""Office alerts: the server checks the office's records and lists what needs a person.

A platform module (not a Smart System): it reads the Manager's receipts, ads and the audit log,
never writes them, and keeps its own two record types in the generic ``entities`` table. Both are
router-only (main.py ``_NON_STORE_COLLECTIONS``): the generic /api/collections API refuses them.

* ``officeAlerts``: one row per alert, id ``oal_`` + sha256(kind|episode key)[:40], so one episode
  raises one alert however often it is seen. Fields: kind, relatedType, relatedId, details, firstAt,
  lastAt, resolvedAt, acknowledgedAt, acknowledgedBy, channelSentAt (UTC ISO times) and ``rev``,
  the version the API shows: it moves when the alert is raised again, resolved or acknowledged,
  not when the job only refreshes a counter (hours, days), so an acknowledgement is not refused
  because an hour passed. A row holds ids and numbers only: never a customer, user or page name,
  a phone or an e-mail (the privacy anonymise route does not look here).
* ``officeAlertState``: one row, id ``state``: the settings and their own version, the job's claim,
  the times of the last check and the watermarks of the two event kinds.

Kinds:

* ``delivery_stuck`` (state): a receipt "In Progress" for more than ``deliveryStuckHours``; the
  finder is delivery_ops.find_stuck_deliveries, the one POST /api/deliveries/check-stuck uses.
* ``ad_ending`` (state): an Active (or status-less) ad whose end day is today or within
  ``adEndingDays`` days, on the business calendar; the end day is read as the Reconciliation screen
  reads it (src/12-views.js getAdReconciliationEndDay): an ad Meta still delivers with no end time
  has no end day, and an unfinished Meta import is skipped.
* ``receipt_overdue`` (state): per customer, the oldest receipt that is still an unpaid debt
  (operations._receipt_payment_state and company_debt_coverage._receipt_still_tracks_debt) and
  older than ``receiptOverdueDays`` days (operations._record_date). A receipt the company covered
  in full is not one: it stays Not Paid, but its customer share is nothing (the month close's
  rule). It is an old unpaid receipt, not a balance: the server has no customer balance and none
  is computed here.
* ``ad_refund_large`` (event, Admin only): an ad with a Full/Partial refund of at least
  ``refundLargeUSD`` whose row changed after the watermark. A refund is judged once, the first
  time the job sees it: the refunds that existed before the first check, and later the ones below
  the threshold or seen while the kind was off, are remembered as hidden marker rows (deleted =
  true, under the id their alert would have), so an old refund never becomes news when its row
  is rewritten (a Meta sync, a backfill) or the threshold is lowered.
* ``receipt_unsettled`` (event, Admin only): an ``unsettle`` row in the audit log newer than the
  watermark (and newer than the last check that had the kind switched off).

There is no "ad nearly out of budget" kind: see docs/OPERATIONS_SAFETY.md ("Office alerts").

A state alert is resolved by the job when its condition no longer holds (or its kind is switched
off) and opened again when the same episode comes back. A row that cannot be read safely for a
rule (a missing or malformed field) is skipped for that rule, never guessed. A kind whose read
failed is skipped for that pass: nothing of it is raised and nothing is resolved.

The job: ``run_office_alerts(now=None, *, force=False)``, called by the operations worker every
300 seconds (operations._check_office_alerts, guarded). A pass runs when ``enabled`` and
``checkEveryMinutes`` have passed since the last one, and only one process runs it: the claim is
one conditional write of the state row. It never runs by itself under pytest. Receipts and ads are
read without their inline photos, in pages; after the first full read of a process (repeated once
a day) a pass reads only the rows changed since the last one.

The outbound message is OFF until an Admin switches ``sendToChannel`` on, and needs
``ALBAYAN_ALERT_WEBHOOK_URL``. After a pass, ONE message (operations._send_alert) covers the open
alerts of the last day nobody was told about: counts per kind and up to five references (receipt
numbers, record ids), never a name. The rows are stamped ``channelSentAt`` only when the webhook
accepted the message.

Routes (/api/office-alerts; errors are ``detail`` in plain English):

* ``GET ""`` ``?status=open|all&limit=1..50&before=<nextBefore>``: the alerts of the kinds the
  account may see, newest first, with ``openCount``, ``channelConfigured``, ``lastCheckAt`` (ms)
  and ``enabled``. An account that may see no kind gets an empty list, not an error.
* ``GET /pulse``: ``{"openCount": n}`` for the account.
* ``POST /{id}/ack`` ``{"expectedVersion": n}``: 404 for an alert the account cannot see, 409 when
  the version moved; audited ``alert_ack``.
* ``GET /settings`` (staff who may see a kind), ``PUT /settings`` (Admin; ``expectedVersion``, 409
  when it moved; audited) and ``POST /check`` (Admin, once a minute for the whole office).

Who sees which kind: Admin all; ``delivery_stuck`` needs deliveries.assign; ``ad_ending`` needs
ads.view; ``receipt_overdue`` needs receipts.view AND customers.viewBalance; the two event kinds
are Admin only; the Delivery role sees none. A kind that is switched off is not "open" for anyone.
"""

from __future__ import annotations

import hashlib
import math
import os
import re
import secrets
import threading
import time
from datetime import date, datetime, timedelta, timezone
from typing import Any, Callable, Iterator

from fastapi import APIRouter, Body, Depends, HTTPException, Request
from sqlalchemy import text

from . import company_debt_coverage, financial_compatibility, operations
from .db import db_conn, get_engine, json_dumps, json_field_sql, json_fields_select_sql, json_loads, now_ms
from .delivery_ops import find_stuck_deliveries
from .entity_projection import _inline_media_sql_projection
from .rate_limiter import check_rate_limit
from .rbac import user_has_permission

ALERTS_COLLECTION = "officeAlerts"
STATE_COLLECTION = "officeAlertState"
STATE_ID = "state"
WEBHOOK_ENV = "ALBAYAN_ALERT_WEBHOOK_URL"  # the variable operations._send_alert posts to

DELIVERY_STUCK = "delivery_stuck"
AD_ENDING = "ad_ending"
RECEIPT_OVERDUE = "receipt_overdue"
AD_REFUND_LARGE = "ad_refund_large"
RECEIPT_UNSETTLED = "receipt_unsettled"
STATE_KINDS = (DELIVERY_STUCK, AD_ENDING, RECEIPT_OVERDUE)  # the job resolves these
EVENT_KINDS = (AD_REFUND_LARGE, RECEIPT_UNSETTLED)  # something happened: only a person closes these
ALL_KINDS = STATE_KINDS + EVENT_KINDS
RELATED = {
    DELIVERY_STUCK: "receipts", AD_ENDING: "ads", RECEIPT_OVERDUE: "customers",
    AD_REFUND_LARGE: "ads", RECEIPT_UNSETTLED: "receipts",
}
KIND_LABELS = {
    DELIVERY_STUCK: ("Delivery stuck", "توصيل متأخر"),
    AD_ENDING: ("Ad ending", "إعلان ينتهي قريباً"),
    RECEIPT_OVERDUE: ("Old unpaid receipt", "إيصال قديم غير مدفوع"),
    AD_REFUND_LARGE: ("Large refund", "استرجاع كبير"),
    RECEIPT_UNSETTLED: ("Receipt turned back to unpaid", "إيصال أُعيد إلى غير مدفوع"),
}

# Settings: name -> (default, lowest, highest). Whole numbers, except refundLargeUSD.
INT_SETTINGS = {
    "deliveryStuckHours": (48, 1, 720),
    "adEndingDays": (1, 0, 14),
    "receiptOverdueDays": (30, 1, 365),
    "checkEveryMinutes": (15, 5, 1440),
}
REFUND_SETTING = ("refundLargeUSD", 100, 1, 100000)
BOOL_SETTINGS = {"enabled": True, "sendToChannel": False}  # the channel is off until an Admin switches it on
SETTING_KEYS = frozenset(INT_SETTINGS) | frozenset(BOOL_SETTINGS) | {REFUND_SETTING[0], "kinds"}

PAGE_DEFAULT = 20
PAGE_MAX = 50
STATUSES = ("open", "all")
STATE_WRITE_ATTEMPTS = 3
CLAIM_LEASE_MS = 10 * 60 * 1000  # a pass that died frees its claim after this long
CLOCK_SKEW_MS = 5 * 60 * 1000  # a "last run" this far in the future means the clock moved back: run now
OVERLAP_MS = 10 * 60 * 1000  # re-read this much before a cursor: a slow transaction commits an older stamp
SCAN_PAGE = 200
FULL_RESCAN_SECONDS = 24 * 3600  # a full read again once a day: restores and hard deletes leave no changed row
EVENTS_PER_PASS = 500
CHANNEL_WINDOW = timedelta(hours=24)  # an alert older than this is never sent late
CHANNEL_WAIT_SECONDS = 15.0
CHANNEL_REFS = 5
CHECK_RATE_KEY = "office-alerts:check"
CHECK_EVERY_MS = 60_000
AUDIT_ALERT_ACK = "alert_ack"
AUDIT_SETTINGS = "update"

_ALERT_ID_RE = re.compile(r"oal_[0-9a-f]{40}")
_CURSOR_RE = re.compile(r"(\d{1,15}):(oal_[0-9a-f]{40})")
_ID_RE = re.compile(r"[A-Za-z0-9][A-Za-z0-9._:-]{0,79}")  # main.SAFE_ENTITY_ID_RE
_RECEIPT_NO_RE = re.compile(r"[A-Za-z0-9][A-Za-z0-9._/#-]{0,23}")
_PHONE_SHAPED_RE = re.compile(r"\+?\d{9,}")
_SETTING_NAME_RE = re.compile(r"[A-Za-z0-9_]{1,40}")
_PLAIN_DAY_RE = re.compile(r"(\d{4})-(\d{2})-(\d{2})")
_MIDNIGHT_UTC_RE = re.compile(r"T00:00:00(\.000)?Z$")
# Meta still delivers (or is about to deliver) the ad: src/12-views.js getAdReconciliationEndDay.
_META_LIVE = frozenset({"ACTIVE", "IN_PROCESS", "PENDING_REVIEW", "PREAPPROVED", "WITH_ISSUES"})

_PASS_LOCK = threading.Lock()  # one pass at a time in this process (the state row's claim covers the others)
_CHANNEL_LOCK = threading.Lock()
_CHANNEL_BUSY = [False]  # a summary is on its way: the next pass must not send the same rows again


# ------------------------------------------------------------------ small helpers

def utc_now() -> datetime:
    """The job's clock (looked up at call time, so tests can fix it)."""
    return datetime.now(timezone.utc)


def _aware(moment: datetime) -> datetime:
    return moment if moment.tzinfo else moment.replace(tzinfo=timezone.utc)


def _iso(moment: datetime) -> str:
    return _aware(moment).astimezone(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")


def _ms(moment: datetime) -> int:
    return int(_aware(moment).timestamp() * 1000)


def _parse_iso(value: Any) -> datetime | None:
    if not isinstance(value, str) or not value.strip():
        return None
    try:
        return _aware(datetime.fromisoformat(value.strip().replace("Z", "+00:00")))
    except ValueError:
        return None


def _int_or(value: Any, default: int = 0) -> int:
    return value if isinstance(value, int) and not isinstance(value, bool) else default


def alert_id(kind: str, episode_key: str) -> str:
    return "oal_" + hashlib.sha256(f"{kind}|{episode_key}".encode("utf-8")).hexdigest()[:40]


def channel_configured() -> bool:
    return bool(str(os.environ.get(WEBHOOK_ENV) or "").strip())


def _clean_id(value: Any) -> str | None:
    """A record id as stored, or None when the value is not shaped like one (so nothing else,
    such as a name typed into an old row, can travel into an alert)."""
    return value if isinstance(value, str) and _ID_RE.fullmatch(value) else None


def _receipt_no(data: dict[str, Any]) -> str | None:
    """The receipt's number as the screens pick it (final, serial, temporary), when it is a plain
    reference: short, ASCII and not shaped like a phone number."""
    for key in ("finalReceiptNo", "serialNumber", "tempReceiptNo"):
        value = data.get(key)
        if isinstance(value, (int, str)) and not isinstance(value, bool) and str(value).strip():
            number = str(value).strip()
            if _RECEIPT_NO_RE.fullmatch(number) and not _PHONE_SHAPED_RE.fullmatch(number):
                return number
            return None
    return None


# ------------------------------------------------------------------ settings

def default_settings() -> dict[str, Any]:
    settings: dict[str, Any] = dict(BOOL_SETTINGS)
    settings.update({name: spec[0] for name, spec in INT_SETTINGS.items()})
    settings[REFUND_SETTING[0]] = REFUND_SETTING[1]
    settings["kinds"] = {kind: True for kind in ALL_KINDS}
    return settings


def _number_in_range(value: Any, low: float, high: float) -> bool:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return False
    if isinstance(value, float) and not math.isfinite(value):
        return False
    return low <= value <= high


def settings_of(state: dict[str, Any]) -> dict[str, Any]:
    """The settings a state row holds; a missing or unusable value is its default (never an error)."""
    stored = state.get("settings") if isinstance(state.get("settings"), dict) else {}
    settings = default_settings()
    for name in BOOL_SETTINGS:
        if isinstance(stored.get(name), bool):
            settings[name] = stored[name]
    for name, (_default, low, high) in INT_SETTINGS.items():
        value = stored.get(name)
        if isinstance(value, int) and _number_in_range(value, low, high):
            settings[name] = value
    name, _default, low, high = REFUND_SETTING
    if _number_in_range(stored.get(name), low, high):
        settings[name] = stored[name]
    kinds = stored.get("kinds") if isinstance(stored.get("kinds"), dict) else {}
    for kind in ALL_KINDS:
        if isinstance(kinds.get(kind), bool):
            settings["kinds"][kind] = kinds[kind]
    return settings


def validated_settings(incoming: Any, current: dict[str, Any]) -> dict[str, Any]:
    """``current`` with the fields of ``incoming`` written over it; 400 on anything out of range."""
    if not isinstance(incoming, dict):
        raise HTTPException(status_code=400, detail="settings must be an object")
    for name in incoming:
        if name not in SETTING_KEYS:
            shown = f": {name}" if isinstance(name, str) and _SETTING_NAME_RE.fullmatch(name) else ""
            raise HTTPException(status_code=400, detail=f"Unknown alert setting{shown}")
    settings = {**current, "kinds": dict(current["kinds"])}
    for name in BOOL_SETTINGS:
        if name in incoming:
            if not isinstance(incoming[name], bool):
                raise HTTPException(status_code=400, detail=f"{name} must be true or false")
            settings[name] = incoming[name]
    for name, (_default, low, high) in INT_SETTINGS.items():
        if name in incoming:
            value = incoming[name]
            if isinstance(value, float) and value.is_integer():
                value = int(value)
            if not isinstance(value, int) or not _number_in_range(value, low, high):
                raise HTTPException(status_code=400, detail=f"{name} must be a whole number from {low} to {high}")
            settings[name] = value
    name, _default, low, high = REFUND_SETTING
    if name in incoming:
        value = incoming[name]
        if not _number_in_range(value, low, high):
            raise HTTPException(status_code=400, detail=f"{name} must be a number from {low} to {high}")
        settings[name] = int(value) if float(value).is_integer() else round(float(value), 2)
    if "kinds" in incoming:
        kinds = incoming["kinds"]
        if not isinstance(kinds, dict):
            raise HTTPException(status_code=400, detail="kinds must be an object")
        for kind, switched_on in kinds.items():
            if kind not in ALL_KINDS:
                shown = f": {kind}" if isinstance(kind, str) and _SETTING_NAME_RE.fullmatch(kind) else ""
                raise HTTPException(status_code=400, detail=f"Unknown alert kind{shown}")
            if not isinstance(switched_on, bool):
                raise HTTPException(status_code=400, detail=f"kinds.{kind} must be true or false")
            settings["kinds"][kind] = switched_on
    return settings


def _enabled_kinds(settings: dict[str, Any]) -> tuple[str, ...]:
    return tuple(kind for kind in ALL_KINDS if settings["kinds"].get(kind) is True)


def visible_kinds(user: dict[str, Any], has_permission: Callable[..., bool] = user_has_permission) -> tuple[str, ...]:
    """The kinds this account may see. Admin: all. The Delivery role: none, whatever it was granted.
    The two event kinds are about money that moved back: Admin only."""
    role = str(user.get("role") or "").strip().lower()
    if role == "admin":
        return ALL_KINDS
    if role == "delivery":
        return ()
    kinds = []
    if has_permission(user, "deliveries", "assign"):
        kinds.append(DELIVERY_STUCK)
    if has_permission(user, "ads", "view"):
        kinds.append(AD_ENDING)
    if has_permission(user, "receipts", "view") and has_permission(user, "customers", "viewBalance"):
        kinds.append(RECEIPT_OVERDUE)
    return tuple(kinds)


# ------------------------------------------------------------------ the state row

def _state_row(conn: Any) -> Any:
    return conn.execute(
        text("SELECT data_json, deleted, last_modified FROM entities WHERE type = :type AND id = :id LIMIT 1"),
        {"type": STATE_COLLECTION, "id": STATE_ID},
    ).mappings().first()


def _state_data(row: Any) -> dict[str, Any]:
    if not row or bool(row["deleted"]):
        return {}
    try:
        data = json_loads(row["data_json"]) or {}
    except ValueError:
        return {}
    return data if isinstance(data, dict) else {}


def read_state() -> dict[str, Any]:
    with db_conn() as conn:
        return _state_data(_state_row(conn))


def _update_state(change: Callable[[dict[str, Any]], dict[str, Any] | None]) -> dict[str, Any] | None:
    """Apply ``change(current state) -> fields to write`` (None or {} = nothing) and write the row
    back only if nobody wrote it since it was read; a lost race is tried again on a fresh read.
    Returns the state written, or None (nothing to write, or every attempt lost)."""
    for _ in range(STATE_WRITE_ATTEMPTS):
        with db_conn() as conn:
            row = _state_row(conn)
            current = _state_data(row)
            fields = change(dict(current))
            if not fields:
                return None
            stamp = now_ms()
            data = {**current, **fields, "recordType": STATE_COLLECTION, "id": STATE_ID, "_deleted": False}
            if row is None:
                data["_created"] = data["_lastModified"] = stamp
                result = conn.execute(
                    text(
                        "INSERT INTO entities (type, id, data_json, deleted, created_at, created_by, last_modified) "
                        "VALUES (:type, :id, :data, false, :stamp, NULL, :stamp) ON CONFLICT (type, id) DO NOTHING"
                    ),
                    {"type": STATE_COLLECTION, "id": STATE_ID, "data": json_dumps(data), "stamp": stamp},
                )
            else:
                baseline = int(row["last_modified"])
                data["_lastModified"] = max(stamp, baseline + 1)
                result = conn.execute(
                    text(
                        "UPDATE entities SET data_json = :data, deleted = false, last_modified = :modified "
                        "WHERE type = :type AND id = :id AND last_modified = :baseline"
                    ),
                    {"data": json_dumps(data), "modified": data["_lastModified"], "type": STATE_COLLECTION,
                     "id": STATE_ID, "baseline": baseline},
                )
            if int(result.rowcount or 0) == 1:
                return data
    return None


# ------------------------------------------------------------------ alert rows

def _public_alert(row_id: str, data: dict[str, Any]) -> dict[str, Any]:
    return {
        "id": row_id,
        "kind": data.get("kind"),
        "relatedType": data.get("relatedType"),
        "relatedId": data.get("relatedId"),
        "details": data.get("details") if isinstance(data.get("details"), dict) else {},
        "firstAt": data.get("firstAt"),
        "lastAt": data.get("lastAt"),
        "resolvedAt": data.get("resolvedAt") or None,
        "acknowledgedAt": data.get("acknowledgedAt") or None,
        "acknowledgedBy": data.get("acknowledgedBy") or None,
        "version": max(_int_or(data.get("rev"), 1), 1),
    }


def _row_data(row: Any) -> dict[str, Any]:
    try:
        data = json_loads(row["data_json"]) or {}
    except ValueError:
        return {}
    return data if isinstance(data, dict) else {}


def _kind_filter(kinds: tuple[str, ...], params: dict[str, Any]) -> str:
    names = []
    for index, kind in enumerate(kinds):
        params[f"kind{index}"] = kind
        names.append(f":kind{index}")
    return f" AND {json_field_sql('kind')} IN ({', '.join(names)})"


def _open_filter() -> str:
    return (f" AND COALESCE({json_field_sql('acknowledgedAt')}, '') = ''"
            f" AND COALESCE({json_field_sql('resolvedAt')}, '') = ''")


def open_count(conn: Any, kinds: tuple[str, ...]) -> int:
    """How many alerts of these kinds nobody acknowledged and the job did not resolve."""
    if not kinds:
        return 0
    params: dict[str, Any] = {"type": ALERTS_COLLECTION}
    where = _open_filter() + _kind_filter(kinds, params)
    return int(conn.execute(
        text(f"SELECT COUNT(*) FROM entities WHERE type = :type AND deleted = false{where}"), params,
    ).scalar() or 0)


def list_alerts_page(
    conn: Any, kinds: tuple[str, ...], limit: int = PAGE_DEFAULT, before: tuple[int, str] | None = None,
    status: str = "open",
) -> dict[str, Any]:
    """Newest first (created_at, then id); ``nextBefore`` is the cursor of the next page or None."""
    if not kinds:
        return {"alerts": [], "nextBefore": None}
    params: dict[str, Any] = {"type": ALERTS_COLLECTION, "limit": int(limit) + 1}
    where = _kind_filter(kinds, params)
    if status == "open":
        where += _open_filter()
    if before is not None:
        where += " AND (created_at < :before_at OR (created_at = :before_at AND id < :before_id))"
        params.update({"before_at": int(before[0]), "before_id": str(before[1])})
    rows = conn.execute(
        text(
            f"SELECT id, data_json, created_at FROM entities WHERE type = :type AND deleted = false{where} "
            "ORDER BY created_at DESC, id DESC LIMIT :limit"
        ),
        params,
    ).mappings().all()
    page = rows[: int(limit)]
    more = len(rows) > int(limit)
    return {
        "alerts": [_public_alert(str(row["id"]), _row_data(row)) for row in page],
        "nextBefore": f"{int(page[-1]['created_at'])}:{page[-1]['id']}" if more and page else None,
    }


def _new_alert_data(candidate: dict[str, Any], row_id: str, at: str, stamp: int) -> dict[str, Any]:
    return {
        "recordType": ALERTS_COLLECTION, "id": row_id, "kind": candidate["kind"],
        "relatedType": RELATED[candidate["kind"]], "relatedId": candidate["relatedId"],
        "details": candidate["details"], "firstAt": at, "lastAt": at, "resolvedAt": None,
        "acknowledgedAt": None, "acknowledgedBy": None, "channelSentAt": None, "rev": 1,
        "_created": stamp, "_lastModified": stamp, "_deleted": False,
    }


def _insert_alert(conn: Any, row_id: str, data: dict[str, Any], stamp: int, *, hidden: bool = False) -> bool:
    """One insert wins when two processes see the same episode (the fixed id, ON CONFLICT DO NOTHING)."""
    inserted = conn.execute(
        text(
            "INSERT INTO entities (type, id, data_json, deleted, created_at, created_by, last_modified) "
            "VALUES (:type, :id, :data, :deleted, :stamp, NULL, :stamp) ON CONFLICT (type, id) DO NOTHING"
        ),
        {"type": ALERTS_COLLECTION, "id": row_id, "data": json_dumps(data), "deleted": hidden, "stamp": stamp},
    )
    return int(inserted.rowcount or 0) == 1


def _write_alert(conn: Any, row_id: str, data: dict[str, Any], baseline: int) -> bool:
    """Conditional on the row's stamp: a writer that got there first keeps its copy."""
    modified = max(now_ms(), int(baseline) + 1)
    written = conn.execute(
        text(
            "UPDATE entities SET data_json = :data, last_modified = :modified "
            "WHERE type = :type AND id = :id AND deleted = false AND last_modified = :baseline"
        ),
        {"data": json_dumps({**data, "_lastModified": modified}), "modified": modified,
         "type": ALERTS_COLLECTION, "id": row_id, "baseline": int(baseline)},
    )
    return int(written.rowcount or 0) == 1


def _alert_row(conn: Any, row_id: str) -> Any:
    return conn.execute(
        text("SELECT id, data_json, deleted, last_modified FROM entities WHERE type = :type AND id = :id LIMIT 1"),
        {"type": ALERTS_COLLECTION, "id": row_id},
    ).mappings().first()


def _raise_alert(conn: Any, candidate: dict[str, Any], at: str) -> bool:
    """Insert the alert of one episode, or open it again when the job had resolved it. True when
    the alert is (again) open because of this call."""
    row_id = candidate["id"]
    stamp = now_ms()
    if _insert_alert(conn, row_id, _new_alert_data(candidate, row_id, at, stamp), stamp):
        return True
    if candidate["kind"] not in STATE_KINDS:
        return False  # an event is told once
    row = _alert_row(conn, row_id)
    if not row or bool(row["deleted"]):
        return False
    current = _row_data(row)
    if not current.get("resolvedAt"):
        return False  # live: the refresh step keeps its details
    updated = {**current, "resolvedAt": None, "lastAt": at, "details": candidate["details"],
               "rev": _int_or(current.get("rev"), 1) + 1}
    return _write_alert(conn, row_id, updated, int(row["last_modified"])) and not current.get("acknowledgedAt")


def acknowledge_alert(
    row_id: str, expected_version: int, user: dict[str, Any], kinds: tuple[str, ...],
    audit: Callable[..., Any], now: datetime | None = None,
) -> dict[str, Any]:
    """Stamp ``acknowledgedAt`` / ``acknowledgedBy`` on one alert; 404 for an id this account cannot
    see, 409 when the version moved. An alert already acknowledged at that version is answered as
    it is (nothing written, nothing audited). The audit entry joins the same transaction."""
    at = _iso(now or utc_now())
    staff_id = str(user.get("id") or "") or None
    for _ in range(STATE_WRITE_ATTEMPTS):
        with db_conn() as conn:
            row = _alert_row(conn, row_id)
            current = _row_data(row) if row and not bool(row["deleted"]) else {}
            if not current or current.get("kind") not in kinds:
                raise HTTPException(status_code=404, detail="Alert not found")
            version = max(_int_or(current.get("rev"), 1), 1)
            if version != expected_version:
                raise HTTPException(status_code=409, detail="This alert changed; read the list again")
            if current.get("acknowledgedAt"):
                return _public_alert(row_id, current)
            updated = {**current, "acknowledgedAt": at, "acknowledgedBy": staff_id, "rev": version + 1}
            if not _write_alert(conn, row_id, updated, int(row["last_modified"])):
                continue  # the job refreshed it meanwhile: read it again
            audit(
                staff_id, AUDIT_ALERT_ACK, ALERTS_COLLECTION, row_id,
                f"Acknowledged office alert {updated.get('kind')}",
                {"kind": updated.get("kind"), "relatedType": updated.get("relatedType"),
                 "relatedId": updated.get("relatedId"), "acknowledgedAt": at},
                conn=conn,
            )
            return _public_alert(row_id, updated)
    raise HTTPException(status_code=409, detail="This alert changed; read the list again")


# ------------------------------------------------------------------ reading receipts and ads

_SCAN_COLUMNS = "deleted, created_at, last_modified"


def _scan_page(collection: str, lean: str, after_modified: int, after_id: str, live_only: bool) -> list[Any]:
    live = " AND deleted = false" if live_only else ""
    with db_conn() as conn:
        return conn.execute(
            text(
                f"SELECT id, {lean} AS data_json, {_SCAN_COLUMNS} FROM entities "
                "WHERE type = :type AND last_modified >= :after_modified "
                f"AND (last_modified > :after_modified OR id > :after_id){live} "
                "ORDER BY last_modified, id LIMIT :limit"
            ),
            {"type": collection, "after_modified": int(after_modified), "after_id": after_id, "limit": SCAN_PAGE},
        ).mappings().all()


def _scan_one(collection: str, lean: str, row_id: str) -> Any:
    with db_conn() as conn:
        return conn.execute(
            text(f"SELECT id, {lean} AS data_json, {_SCAN_COLUMNS} FROM entities WHERE type = :type AND id = :id LIMIT 1"),
            {"type": collection, "id": row_id},
        ).mappings().first()


def _scan_rows(collection: str, since_ms: int, *, live_only: bool) -> Iterator[dict[str, Any]]:
    """The rows of a collection changed at or after ``since_ms``, oldest change first, WITHOUT their
    inline photos (the database strips them), one page per short transaction. ``data`` is None for a
    row that is not a JSON object. A page the database cannot strip (one row holding text that is
    not JSON) is read again row by row, so that one row is skipped and the others are still seen.
    Stops at the rows changed after the scan began: the next pass reads those."""
    projection = _inline_media_sql_projection(collection, str(get_engine().dialect.name or ""))
    lean = projection[0] if projection else "data_json"
    started = now_ms()
    after_modified, after_id = max(int(since_ms), 0), ""
    while True:
        try:
            keys = page = _scan_page(collection, lean, after_modified, after_id, live_only)
        except Exception:
            keys = _scan_page(collection, "''", after_modified, after_id, live_only)  # the stamps alone
            page = []
            for key in keys:
                try:
                    row = _scan_one(collection, lean, str(key["id"]))
                except Exception:
                    row = None
                page.append(row if row is not None else key)
        for row in page:
            data: Any = None
            if row["data_json"]:
                try:
                    data = json_loads(row["data_json"])
                except ValueError:
                    data = None
            if isinstance(data, dict):
                data.setdefault("id", str(row["id"]))
                data.setdefault("_created", int(row["created_at"] or 0))
                data.setdefault("_lastModified", int(row["last_modified"] or 0))
            else:
                data = None
            yield {"id": str(row["id"]), "deleted": bool(row["deleted"]), "created_at": int(row["created_at"] or 0),
                   "last_modified": int(row["last_modified"] or 0), "data": data}
        if len(keys) < SCAN_PAGE:
            return
        after_modified, after_id = int(keys[-1]["last_modified"]), str(keys[-1]["id"])
        if after_modified > started:
            return


class _Watch:
    """What one rule needs from one collection, kept in this process: a small fact per row that
    could meet the rule (never the row). The first read is the whole collection; later passes read
    only the rows changed since the last one, and a full read happens again once a day."""

    def __init__(self, collection: str, fact: Callable[[dict[str, Any]], Any]) -> None:
        self.collection = collection
        self.fact = fact
        self.facts: dict[str, Any] = {}
        self.cursor: int | None = None  # the stamp the next read starts from
        self.full_at = 0.0

    def _fact_of(self, row: dict[str, Any]) -> Any:
        if row["deleted"] or row["data"] is None or not _ID_RE.fullmatch(row["id"]):
            return None
        try:
            return self.fact(row)
        except Exception:
            return None  # an old or broken row: skipped for this rule

    def _read_changes(self, facts: dict[str, Any], since_ms: int) -> None:
        """The rows changed at or after ``since_ms`` written over ``facts`` (a row that no longer
        meets the rule, deleted included, leaves them; a row not read keeps its fact)."""
        for row in _scan_rows(self.collection, since_ms, live_only=False):
            fact = self._fact_of(row)
            if fact is None:
                facts.pop(row["id"], None)
            else:
                facts[row["id"]] = fact

    def refresh(self) -> None:
        started = now_ms()
        if self.cursor is None or time.monotonic() - self.full_at >= FULL_RESCAN_SECONDS:
            fresh: dict[str, Any] = {}
            for row in _scan_rows(self.collection, 0, live_only=True):
                fact = self._fact_of(row)
                if fact is not None:
                    fresh[row["id"]] = fact
            # A row changed while that read ran moved behind the page where it stopped, so it may
            # not be in ``fresh``: read the changed rows before ``fresh`` replaces the facts, or this
            # pass would resolve their alerts (and raise a false one in their place).
            self._read_changes(fresh, started - OVERLAP_MS)
            self.facts, self.full_at = fresh, time.monotonic()
        else:
            self._read_changes(self.facts, self.cursor - OVERLAP_MS)
        self.cursor = started

    def reset(self) -> None:
        self.facts, self.cursor, self.full_at = {}, None, 0.0


def _calendar_day(value: Any, zone: Any) -> date | None:
    """src/12-views.js getAdReconciliationCalendarDay on the server: a plain day (or the same day
    written as midnight UTC) is that calendar day; a real timestamp falls on the business day it
    happened on. Anything else cannot be read."""
    if not isinstance(value, str) or not value.strip():
        return None
    raw = value.strip()
    if "T" not in raw or _MIDNIGHT_UTC_RE.search(raw):
        plain = _PLAIN_DAY_RE.match(raw)
        if not plain:
            return None
        try:
            return date(int(plain.group(1)), int(plain.group(2)), int(plain.group(3)))
        except ValueError:
            return None
    try:
        parsed = datetime.fromisoformat(raw.replace("Z", "+00:00"))
        if parsed.tzinfo is None:
            parsed = parsed.replace(tzinfo=zone)  # no offset: a local time, as the screens read it
        return parsed.astimezone(zone).date()
    except (ValueError, OverflowError):
        return None


def _ad_end_day(row: dict[str, Any]) -> date | None:
    """The end day of an ad that is still running in the office's books, or None."""
    ad = row["data"]
    if str(ad.get("recordType") or "") == "receipt" or ad.get("_deleted") is True:
        return None
    status = ad.get("status")
    if status is not None and not isinstance(status, str):
        return None
    if (status or "").strip().lower() not in ("", "active"):
        return None
    if (str(ad.get("metaImportState") or "").strip().lower() == "needs_completion"
            or str(ad.get("paymentStatus") or "").strip().lower() == "pending_setup"):
        return None  # an unfinished Meta import: its end date is not the office's yet
    if ad.get("metaAdId") and not ad.get("metaEndTime") and str(ad.get("metaEffectiveStatus")).upper() in _META_LIVE:
        return None  # Meta still delivers it with no end time: not ending (the import stored end = start)
    return _calendar_day(ad.get("endDate"), operations._business_zone())


def _customer_share_settled(receipt: dict[str, Any]) -> bool:
    """True when the customer's share of a Not Paid receipt is nothing, the company having covered the
    rest (the coverage route keeps it Not Paid by design): it is not "still unpaid", as the month close
    (operations._period_snapshot) and the dashboard (src/12b-control-center.js) read it. The share is
    the one the screens are shown (financial_compatibility.project_financial_data): the canonical
    reader, else the stored summary. Read only on a receipt holding companyCoveredUSD or
    customerOutstandingUSD (coverage writes both, a delivery's completion the second): without them
    the status decides (a zero-value receipt whose debt sits on its ads stays a debt). Unknown is not
    settled."""
    if receipt.get("companyCoveredUSD") is None and receipt.get("customerOutstandingUSD") is None:
        return False
    outstanding = financial_compatibility.receipt_customer_outstanding_minor(receipt)
    if outstanding is not None:
        return outstanding == 0
    stored = receipt.get("customerOutstandingUSD")  # nothing derives it: the stored summary is the record
    number = None if isinstance(stored, bool) else operations._numeric_or_none(stored)
    return number is not None and number <= 0.005


def _receipt_debt_fact(row: dict[str, Any]) -> tuple[str, date, int, str | None] | None:
    """(customer id, the receipt's business day, created_at, its number) of a receipt that is
    still an unpaid debt, or None."""
    receipt = row["data"]
    if receipt.get("_deleted") is True or operations._receipt_payment_state(receipt) != "not_paid":
        return None
    if not company_debt_coverage._receipt_still_tracks_debt(receipt) or _customer_share_settled(receipt):
        return None
    customer_id = _clean_id(receipt.get("customerId"))
    day = operations._record_date("receipts", receipt)
    if customer_id is None or day is None:
        return None
    return customer_id, day, row["created_at"], _receipt_no(receipt)


def _refund_of(ad: dict[str, Any]) -> tuple[str, float] | None:
    """(Full | Partial, the refund in USD) as the refund route stored it, or None."""
    if str(ad.get("recordType") or "") == "receipt":
        return None
    refund_type = str(ad.get("refundType") or "").strip().lower()
    if refund_type not in ("full", "partial"):
        return None
    raw = ad.get("refundAmount")
    amount = None if isinstance(raw, bool) else operations._numeric_or_none(raw)
    if amount is None or amount <= 0:
        return None
    return refund_type.capitalize(), round(amount, 2)


def _refund_key(ad_id: str, refund: tuple[str, float]) -> str:
    return f"{ad_id}|{refund[0]}|{refund[1]:.2f}"


_ADS_WATCH = _Watch("ads", _ad_end_day)
_RECEIPTS_WATCH = _Watch("receipts", _receipt_debt_fact)


def reset_caches() -> None:
    """Forget what this process read (tests)."""
    _ADS_WATCH.reset()
    _RECEIPTS_WATCH.reset()
    with _CHANNEL_LOCK:
        _CHANNEL_BUSY[0] = False


# ------------------------------------------------------------------ the rules

def _candidate(kind: str, episode_key: str, related_id: str, details: dict[str, Any]) -> dict[str, Any]:
    return {"id": alert_id(kind, episode_key), "kind": kind, "relatedId": related_id, "details": details}


def _user_ids(ids: set[str]) -> set[str]:
    """Which of these values are ids of accounts (live or disabled)."""
    if not ids:
        return set()
    params: dict[str, Any] = {}
    names = []
    for index, value in enumerate(sorted(ids)[:1000]):
        params[f"id{index}"] = value
        names.append(f":id{index}")
    with db_conn() as conn:
        rows = conn.execute(text(f"SELECT id FROM users WHERE id IN ({', '.join(names)})"), params).all()
    return {str(row[0]) for row in rows}


def _stuck_deliveries(settings: dict[str, Any], now: datetime) -> dict[str, dict[str, Any]]:
    cutoff = _ms(now) - settings["deliveryStuckHours"] * 3_600_000
    with db_conn() as conn:
        found = find_stuck_deliveries(conn, cutoff)
    # The driver travels as an account id only: an old row that holds anything else there has no driver here.
    drivers = _user_ids({driver for driver in (_clean_id(item["data"].get("deliveryPersonId")) for item in found) if driver})
    out: dict[str, dict[str, Any]] = {}
    for item in found:
        receipt_id = _clean_id(item.get("id"))
        if receipt_id is None:
            continue
        data = item["data"]
        episode = item["acceptedDate"] if item.get("acceptedDate") else item["createdAt"]
        driver = _clean_id(data.get("deliveryPersonId"))
        details: dict[str, Any] = {
            "receiptId": receipt_id,
            "hours": max(int((_ms(now) - int(item["acceptedTs"])) // 3_600_000), 0),
            "driverId": driver if driver in drivers else None,
        }
        number = _receipt_no(data)
        if number:
            details["receiptNo"] = number
        candidate = _candidate(DELIVERY_STUCK, f"{receipt_id}|{episode}", receipt_id, details)
        out[candidate["id"]] = candidate
    return out


def _ending_ads(settings: dict[str, Any], today: date) -> dict[str, dict[str, Any]]:
    _ADS_WATCH.refresh()
    out: dict[str, dict[str, Any]] = {}
    for ad_id, end_day in _ADS_WATCH.facts.items():
        days_left = (end_day - today).days
        if 0 <= days_left <= settings["adEndingDays"]:
            end = end_day.isoformat()
            candidate = _candidate(AD_ENDING, f"{ad_id}|{end}", ad_id, {"adId": ad_id, "endDate": end, "daysLeft": days_left})
            out[candidate["id"]] = candidate
    return out


def _live_ids(collection: str, ids: list[str]) -> set[str]:
    found: set[str] = set()
    with db_conn() as conn:
        for start in range(0, len(ids), 200):
            chunk = ids[start:start + 200]
            params: dict[str, Any] = {"type": collection}
            names = []
            for index, value in enumerate(chunk):
                params[f"id{index}"] = value
                names.append(f":id{index}")
            rows = conn.execute(
                text(f"SELECT id FROM entities WHERE type = :type AND deleted = false AND id IN ({', '.join(names)})"),
                params,
            ).all()
            found.update(str(row[0]) for row in rows)
    return found


def _overdue_receipts(settings: dict[str, Any], today: date) -> dict[str, dict[str, Any]]:
    _RECEIPTS_WATCH.refresh()
    by_customer: dict[str, list[tuple[date, int, str, str | None]]] = {}
    for receipt_id, (customer_id, day, created_at, number) in _RECEIPTS_WATCH.facts.items():
        by_customer.setdefault(customer_id, []).append((day, created_at, receipt_id, number))
    overdue = {}
    for customer_id, receipts in by_customer.items():
        day, _created_at, receipt_id, number = min(receipts, key=lambda item: item[:3])
        days = (today - day).days
        if days > settings["receiptOverdueDays"]:
            overdue[customer_id] = (receipt_id, days, len(receipts), number)
    live_customers = _live_ids("customers", sorted(overdue))  # a deleted or merged customer is nobody to call
    out: dict[str, dict[str, Any]] = {}
    for customer_id, (receipt_id, days, unpaid, number) in overdue.items():
        if customer_id not in live_customers:
            continue
        details: dict[str, Any] = {"customerId": customer_id, "receiptId": receipt_id, "days": days, "unpaidCount": unpaid}
        if number:
            details["receiptNo"] = number
        candidate = _candidate(RECEIPT_OVERDUE, f"{customer_id}|{receipt_id}", customer_id, details)
        out[candidate["id"]] = candidate
    return out


def _refund_marker(row_id: str, ad_id: str) -> dict[str, Any]:
    """A hidden row under the id a refund's alert would have: that refund is never raised."""
    stamp = now_ms()
    return {"recordType": ALERTS_COLLECTION, "id": row_id, "kind": AD_REFUND_LARGE, "relatedType": "ads",
            "relatedId": ad_id, "hiddenMarker": True, "_created": stamp, "_lastModified": stamp, "_deleted": True}


def _write_refund_markers(markers: list[tuple[str, str]]) -> None:
    for start in range(0, len(markers), SCAN_PAGE):
        with db_conn() as conn:
            for row_id, ad_id in markers[start:start + SCAN_PAGE]:
                data = _refund_marker(row_id, ad_id)
                _insert_alert(conn, row_id, data, data["_created"], hidden=True)


def _refunds_changed_since(since: int, until: int | None = None) -> Iterator[tuple[str, tuple[str, float]]]:
    """(ad id, refund) of the live ads changed at or after ``since`` (and, with ``until``, not after it)."""
    for row in _scan_rows("ads", since, live_only=True):
        if row["data"] is None or not _ID_RE.fullmatch(row["id"]):
            continue
        if until is not None and row["last_modified"] > until:
            continue
        refund = _refund_of(row["data"])
        if refund is not None:
            yield row["id"], refund


def _mark_old_refunds(watermark: int) -> None:
    """Once, before the first refund check: every refund already in the books (its row not changed
    after the watermark) gets a hidden marker, so it can never be raised, even when a sync or a
    backfill rewrites the ad later."""
    _write_refund_markers([
        (alert_id(AD_REFUND_LARGE, _refund_key(ad_id, refund)), ad_id)
        for ad_id, refund in _refunds_changed_since(0, watermark)
    ])


def _new_refunds(settings: dict[str, Any], watermark: int, switched_on: bool) -> list[dict[str, Any]]:
    """The refunds of the ads changed since the watermark. A refund is judged ONCE, the first time
    the job sees it: large enough (and the kind switched on) it is returned as an alert to raise;
    otherwise it gets a hidden marker, so a threshold lowered later, or the kind switched on
    later, never turns an old refund into news."""
    large, quiet = [], []
    for ad_id, refund in _refunds_changed_since(watermark - OVERLAP_MS):
        key = _refund_key(ad_id, refund)
        if switched_on and refund[1] >= settings[REFUND_SETTING[0]]:
            large.append(_candidate(AD_REFUND_LARGE, key, ad_id,
                                    {"adId": ad_id, "refundAmountUSD": refund[1], "refundType": refund[0]}))
        else:
            quiet.append((alert_id(AD_REFUND_LARGE, key), ad_id))
    _write_refund_markers(quiet)
    return large


def _receipt_numbers(receipt_ids: list[str]) -> dict[str, str]:
    """Receipt numbers for a few receipts: the number fields only (PostgreSQL parses each row once)."""
    numbers: dict[str, str] = {}
    if not receipt_ids:
        return numbers
    params: dict[str, Any] = {"type": "receipts"}
    names = []
    for index, value in enumerate(receipt_ids[:EVENTS_PER_PASS]):
        params[f"id{index}"] = value
        names.append(f":id{index}")
    where = f"type = :type AND deleted = false AND id IN ({', '.join(names)})"
    with db_conn() as conn:
        rows = conn.execute(
            text(json_fields_select_sql(("finalReceiptNo", "serialNumber", "tempReceiptNo"), ("id",), where)), params,
        ).mappings().all()
    for row in rows:
        number = _receipt_no({"finalReceiptNo": row["f_finalreceiptno"], "serialNumber": row["f_serialnumber"],
                              "tempReceiptNo": row["f_tempreceiptno"]})
        if number:
            numbers[str(row["id"])] = number
    return numbers


def _unsettled_receipts(since: int) -> tuple[list[dict[str, Any]], int | None]:
    """Alerts for the audit log's ``unsettle`` rows written at or after ``since``; the second value
    is the stamp to continue from when there were more rows than one pass takes."""
    with db_conn() as conn:
        rows = conn.execute(
            text(
                "SELECT id, ts, user_id, resource_id FROM audit_logs "
                "WHERE action = 'unsettle' AND resource_type = 'receipts' AND ts >= :since "
                "ORDER BY ts, id LIMIT :limit"
            ),
            {"since": int(since), "limit": EVENTS_PER_PASS},
        ).mappings().all()
    events = [(str(row["id"]), _clean_id(row["resource_id"]), _clean_id(row["user_id"])) for row in rows]
    events = [event for event in events if event[0] and event[1]]
    try:
        numbers = _receipt_numbers(sorted({receipt_id for _audit_id, receipt_id, _user in events}))
    except Exception:
        numbers = {}  # the alert is still raised, with the receipt's id alone
    out = []
    for audit_id, receipt_id, user_id in events:
        details: dict[str, Any] = {"receiptId": receipt_id, "byUserId": user_id}
        if numbers.get(receipt_id):
            details["receiptNo"] = numbers[receipt_id]
        out.append(_candidate(RECEIPT_UNSETTLED, audit_id, receipt_id, details))
    more = int(rows[-1]["ts"]) if len(rows) >= EVENTS_PER_PASS else None
    return out, more


# ------------------------------------------------------------------ one pass

def _live_state_alerts(kinds: list[str]) -> dict[str, tuple[dict[str, Any], int]]:
    """The alerts of these kinds the job has not resolved (open or acknowledged): id -> (data, stamp)."""
    if not kinds:
        return {}
    params: dict[str, Any] = {"type": ALERTS_COLLECTION}
    where = f" AND COALESCE({json_field_sql('resolvedAt')}, '') = ''" + _kind_filter(tuple(kinds), params)
    with db_conn() as conn:
        rows = conn.execute(
            text(f"SELECT id, data_json, last_modified FROM entities WHERE type = :type AND deleted = false{where}"),
            params,
        ).mappings().all()
    return {str(row["id"]): (_row_data(row), int(row["last_modified"])) for row in rows}


def _apply_state_kinds(current: dict[str, dict[str, dict[str, Any]]], at: str) -> tuple[int, int]:
    """Write what the state rules found: new episodes are raised, live alerts keep their details
    fresh, and a live alert whose episode is no longer found is resolved. Returns (raised, resolved)."""
    live = _live_state_alerts(list(current))
    raised = resolved = 0
    with db_conn() as conn:
        for kind, candidates in current.items():
            for row_id, candidate in candidates.items():
                known = live.get(row_id)
                if known is None:
                    raised += int(_raise_alert(conn, candidate, at))
                elif known[0].get("details") != candidate["details"]:
                    _write_alert(conn, row_id, {**known[0], "details": candidate["details"], "lastAt": at}, known[1])
        for row_id, (data, stamp) in live.items():
            kind = str(data.get("kind") or "")
            if kind in current and row_id not in current[kind]:
                updated = {**data, "resolvedAt": at, "rev": _int_or(data.get("rev"), 1) + 1}
                resolved += int(_write_alert(conn, row_id, updated, stamp))
    return raised, resolved


def _kind_failed(kind: str, error: Exception, failed: list[dict[str, str]], at: str) -> None:
    print(f"[albayan] Office alerts: the {kind} check failed ({type(error).__name__}); it runs again at the next check.")
    failed.append({"kind": kind, "error": type(error).__name__, "at": at})


def _run_pass(state: dict[str, Any], settings: dict[str, Any], now: datetime, today: date) -> dict[str, Any]:
    """Every rule once. Returns the counts and the state fields to write (watermarks, last error)."""
    at = _iso(now)
    began = now_ms()  # the database's own clock of stamps, not ``now`` (tests move ``now``)
    switched_on = settings["kinds"]
    failed: list[dict[str, str]] = []
    fields: dict[str, Any] = {}

    rules: dict[str, Callable[[], dict[str, dict[str, Any]]]] = {
        DELIVERY_STUCK: lambda: _stuck_deliveries(settings, now),
        AD_ENDING: lambda: _ending_ads(settings, today),
        RECEIPT_OVERDUE: lambda: _overdue_receipts(settings, today),
    }
    current: dict[str, dict[str, dict[str, Any]]] = {}
    for kind, rule in rules.items():
        if not switched_on[kind]:
            current[kind] = {}  # switched off: nothing holds, so its live alerts are resolved
            continue
        try:
            current[kind] = rule()
        except Exception as error:  # unknown is not "no longer holds": this kind is left alone
            _kind_failed(kind, error, failed, at)
    raised = resolved = 0
    try:
        raised, resolved = _apply_state_kinds(current, at)
    except Exception as error:
        _kind_failed("state", error, failed, at)

    # The event kinds. A watermark moves on only when its read worked. What happened while a kind
    # was switched off is never told later: refunds are still read then (and marked as seen), and
    # the unsettle read restarts strictly after the last check that had it off.
    started_at = _int_or(state.get("startedAt"), began)
    events: list[dict[str, Any]] = []
    refund_mark = _int_or(state.get("refundWatermark"), started_at)
    try:
        if not state.get("refundsMarkedAt"):
            _mark_old_refunds(refund_mark)
            fields["refundsMarkedAt"] = began
        events.extend(_new_refunds(settings, refund_mark, switched_on[AD_REFUND_LARGE]))
        fields["refundWatermark"] = began
    except Exception as error:
        _kind_failed(AD_REFUND_LARGE, error, failed, at)
    unsettle_mark = _int_or(state.get("unsettleWatermark"), started_at)
    unsettle_floor = max(_int_or(state.get("unsettleFloor"), 0), started_at)
    if not switched_on[RECEIPT_UNSETTLED]:
        fields["unsettleWatermark"] = fields["unsettleFloor"] = began
    else:
        try:
            # Strictly newer than the floor (the first check, or the last check that had the kind off).
            found, more = _unsettled_receipts(max(unsettle_mark - OVERLAP_MS, unsettle_floor + 1))
            events.extend(found)
            # More rows than one pass takes: continue exactly at the last one read (the next read
            # starts OVERLAP_MS before its watermark).
            fields["unsettleWatermark"] = more + OVERLAP_MS if more is not None else began
        except Exception as error:
            _kind_failed(RECEIPT_UNSETTLED, error, failed, at)
    if events:
        try:
            with db_conn() as conn:
                for candidate in events:
                    raised += int(_raise_alert(conn, candidate, at))
        except Exception as error:  # nothing was written: read the same events again next time
            fields.pop("refundWatermark", None)
            fields.pop("unsettleWatermark", None)
            _kind_failed("events", error, failed, at)
    fields["lastError"] = failed[-1] if failed else None
    return {"raised": raised, "resolved": resolved, "failed": [item["kind"] for item in failed], "fields": fields}


def _claim(now: datetime, force: bool) -> tuple[str | None, dict[str, Any], str]:
    """Take the pass in ONE conditional write of the state row: (token, state, '') when this process
    may run it, else (None, state, why not)."""
    moment = _ms(now)
    token = secrets.token_hex(8)
    seen: dict[str, Any] = {"state": {}, "why": "busy"}

    def take(state: dict[str, Any]) -> dict[str, Any] | None:
        seen["state"] = state
        settings = settings_of(state)
        claim = state.get("claim") if isinstance(state.get("claim"), dict) else {}
        claimed_at, until = _int_or(claim.get("at"), 0), _int_or(claim.get("until"), 0)
        if claim and claimed_at <= moment + CLOCK_SKEW_MS and until > moment:
            seen["why"] = "busy"
            return None
        if not force:
            if not settings["enabled"]:
                seen["why"] = "disabled"
                return None
            last = _int_or(state.get("lastAttemptAt"), 0)
            every = settings["checkEveryMinutes"] * 60_000
            if last and last <= moment + CLOCK_SKEW_MS and moment - last < every:
                seen["why"] = "not_due"
                return None
        fields: dict[str, Any] = {
            "claim": {"token": token, "at": moment, "until": moment + CLAIM_LEASE_MS}, "lastAttemptAt": moment,
        }
        if not _int_or(state.get("startedAt"), 0):
            # The first check ever: what happened before it is history, not news.
            began = now_ms()
            fields.update({"startedAt": began, "refundWatermark": began, "unsettleWatermark": began})
        return fields

    written = _update_state(take)
    if written is None:
        return None, seen["state"], seen["why"]
    return token, written, ""


def _release(token: str, fields: dict[str, Any] | None = None) -> None:
    def done(state: dict[str, Any]) -> dict[str, Any] | None:
        out = dict(fields or {})
        claim = state.get("claim") if isinstance(state.get("claim"), dict) else {}
        if claim.get("token") == token:
            out["claim"] = None  # another process's newer claim is never dropped
        return out or None

    _update_state(done)


def run_office_alerts(
    now: datetime | None = None, *, force: bool = False, channel_wait: float | None = CHANNEL_WAIT_SECONDS,
) -> dict[str, Any]:
    """One check of the office's records, if it is due and no other process is running one.

    ``now`` fixes the clock (tests); ``force`` runs it whatever the schedule and the ``enabled``
    switch say (the Admin's "Check now"). ``channel_wait``: how long to wait for the webhook's
    answer (None: do not wait; a request never waits for the webhook). Returns ``ran`` and, when it
    ran, ``raised``, ``resolved``, ``failed`` (kinds whose read failed) and ``channel``.
    """
    if now is None and not force and os.environ.get("PYTEST_CURRENT_TEST"):
        return {"ran": False, "why": "pytest"}  # the tests call it with their own clock
    today = operations._business_today() if now is None else _aware(now).astimezone(operations._business_zone()).date()
    now = _aware(now or utc_now())
    if not _PASS_LOCK.acquire(blocking=False):
        return {"ran": False, "why": "busy"}
    try:
        token, state, why = _claim(now, force)
        if token is None:
            return {"ran": False, "why": why}
        settings = settings_of(state)
        handed_over = False
        try:
            result = _run_pass(state, settings, now, today)
            fields = {**result.pop("fields"), "lastCheckAt": _ms(now),
                      "lastResult": {"raised": result["raised"], "resolved": result["resolved"], "at": _ms(now)}}
            _update_state(lambda _state: fields)
            # The claim is kept until the message is out, so no other process sends the same rows.
            try:
                result["channel"] = _send_summary(settings, now, channel_wait, lambda: _release(token))
            except Exception as error:  # the check itself is done and saved
                print(f"[albayan] Office alerts message failed ({type(error).__name__}).")
                result["channel"] = {"sent": False, "error": type(error).__name__}
            handed_over = result["channel"].pop("releases", False) is True
            return {"ran": True, **result}
        finally:
            if not handed_over:
                _release(token)
    finally:
        _PASS_LOCK.release()


# ------------------------------------------------------------------ the outbound message

def _unsent_alerts(settings: dict[str, Any], now: datetime) -> list[tuple[str, dict[str, Any]]]:
    kinds = _enabled_kinds(settings)
    if not kinds:
        return []
    params: dict[str, Any] = {"type": ALERTS_COLLECTION, "since": now_ms() - int(CHANNEL_WINDOW.total_seconds() * 1000)}
    where = _open_filter() + f" AND COALESCE({json_field_sql('channelSentAt')}, '') = ''" + _kind_filter(kinds, params)
    with db_conn() as conn:
        rows = conn.execute(
            text(
                "SELECT id, data_json FROM entities WHERE type = :type AND deleted = false "
                f"AND created_at >= :since{where} ORDER BY created_at, id"
            ),
            params,
        ).mappings().all()
    out = []
    for row in rows:
        data = _row_data(row)
        first = _parse_iso(data.get("firstAt"))
        if first is not None and timedelta(0) <= now - first <= CHANNEL_WINDOW:
            out.append((str(row["id"]), data))
    return out


def _reference(data: dict[str, Any]) -> str:
    """One alert as a reference: a receipt number or a record id, never a name."""
    details = data.get("details") if isinstance(data.get("details"), dict) else {}
    number = details.get("receiptNo")
    if isinstance(number, str) and _RECEIPT_NO_RE.fullmatch(number) and not _PHONE_SHAPED_RE.fullmatch(number):
        return f"receipt {number}"
    related_id = _clean_id(data.get("relatedId")) or ""
    noun = {"receipts": "receipt", "ads": "ad", "customers": "customer"}.get(str(data.get("relatedType") or ""), "record")
    return f"{noun} {related_id}".strip()


def summary_message(rows: list[tuple[str, dict[str, Any]]]) -> dict[str, Any]:
    """The one message of a pass: counts per kind and up to five references."""
    counts: dict[str, int] = {}
    for _row_id, data in rows:
        kind = str(data.get("kind") or "")
        if kind in KIND_LABELS:
            counts[kind] = counts.get(kind, 0) + 1
    total = sum(counts.values())
    refs = [_reference(data) for _row_id, data in rows[:CHANNEL_REFS]]
    title_en = f"Albayan office alerts: {total} new"
    title_ar = f"تنبيهات مكتب البيان: {total} جديدة"
    parts = [f"{KIND_LABELS[kind][0]}: {counts[kind]}" for kind in ALL_KINDS if counts.get(kind)]
    more = total - len(refs)
    line = f"{title_en} | {title_ar}\n" + " · ".join(parts) + "\n" + ", ".join(refs) + (f" (+{more} more)" if more > 0 else "")
    return {"title": title_en, "line": line,
            "details": {"system": "office_alerts", "total": total, "counts": counts, "references": refs,
                        "titleEn": title_en, "titleAr": title_ar}}


def _stamp_sent(row_ids: list[str], at: str) -> int:
    """``channelSentAt`` on the rows a message covered; conditional on each row's stamp (a row the
    job refreshed meanwhile is read again)."""
    stamped = 0
    for row_id in row_ids:
        for _ in range(STATE_WRITE_ATTEMPTS):
            with db_conn() as conn:
                row = _alert_row(conn, row_id)
                if not row or bool(row["deleted"]):
                    break
                if _write_alert(conn, row_id, {**_row_data(row), "channelSentAt": at}, int(row["last_modified"])):
                    stamped += 1
                    break
    return stamped


def _send_summary(
    settings: dict[str, Any], now: datetime, wait: float | None, release: Callable[[], None],
) -> dict[str, Any]:
    """Send the pass's one message on its own thread and stamp the rows it covered once the webhook
    accepted it. ``releases`` True: the thread hands the claim back when it is done."""
    out: dict[str, Any] = {"configured": channel_configured(), "switchedOn": bool(settings["sendToChannel"]),
                           "alerts": 0, "sent": False}
    if not out["switchedOn"] or not out["configured"]:
        return out
    with _CHANNEL_LOCK:
        if _CHANNEL_BUSY[0]:
            return out  # the last message is still on its way; its rows are stamped when it lands
        _CHANNEL_BUSY[0] = True
    started = False
    try:
        rows = _unsent_alerts(settings, now)
        out["alerts"] = len(rows)
        if not rows:
            return out
        message = summary_message(rows)
        row_ids = [row_id for row_id, _data in rows]
        payload_kind = f"office_alerts:{_ms(now)}"  # per pass: the sender's per-kind cooldown never hides the next one
        at = _iso(now)
        box: dict[str, Any] = {"sent": None}

        def deliver() -> None:
            try:
                sent = bool(operations._send_alert(payload_kind, "medium", message["title"], message["details"], line=message["line"]))
                if sent:
                    _stamp_sent(row_ids, at)
                box["sent"] = sent
            except Exception as error:  # the sender never raises; a queued send must never kill its thread
                print(f"[albayan] Office alerts message failed ({type(error).__name__}).")
                box["sent"] = False
            finally:
                with _CHANNEL_LOCK:
                    _CHANNEL_BUSY[0] = False
                try:
                    release()
                except Exception as error:
                    print(f"[albayan] Office alerts claim not released ({type(error).__name__}); it ends by itself.")

        thread = threading.Thread(target=deliver, name="albayan-office-alerts", daemon=True)
        thread.start()
        started = True
        out["releases"] = True
        if wait is not None:
            thread.join(max(float(wait), 0.0))
            out["sent"] = box["sent"] is True
        return out
    finally:
        if not started:
            with _CHANNEL_LOCK:
                _CHANNEL_BUSY[0] = False


# ------------------------------------------------------------------ the router

def _parse_limit(raw: Any) -> int:
    if raw is None or raw == "":
        return PAGE_DEFAULT
    value = str(raw).strip()
    # isascii first: "²" or "١٠" pass isdigit() but int() refuses the first one (a 500, not a 400);
    # and the length: int() refuses more than 4300 digits (a ValueError, a 500 too).
    if not (value.isascii() and value.isdigit() and len(value) <= len(str(PAGE_MAX))) or not 1 <= int(value) <= PAGE_MAX:
        raise HTTPException(status_code=400, detail=f"limit must be a whole number from 1 to {PAGE_MAX}")
    return int(value)


def _parse_cursor(raw: Any) -> tuple[int, str] | None:
    if raw is None or raw == "":
        return None
    match = _CURSOR_RE.fullmatch(str(raw).strip())
    if not match:
        raise HTTPException(status_code=400, detail="before must be the nextBefore value of the previous page")
    return int(match.group(1)), match.group(2)


def _parse_status(raw: Any) -> str:
    if raw is None or raw == "":
        return "open"
    value = str(raw).strip()
    if value not in STATUSES:
        raise HTTPException(status_code=400, detail="status must be open or all")
    return value


def _whole_number(value: Any, name: str) -> int:
    if isinstance(value, float) and value.is_integer():
        value = int(value)
    if not isinstance(value, int) or isinstance(value, bool) or value < 0:
        raise HTTPException(status_code=400, detail=f"{name} must be a whole number")
    return value


def create_office_alerts_router(
    *,
    current_user_dependency: Callable[..., Any],
    require_same_origin: Callable[[Request], None],
    ctx: dict[str, Any],
) -> APIRouter:
    """The /api/office-alerts routes (``ctx``: ``audit``, and optionally ``user_has_permission``)."""
    router = APIRouter(prefix="/api/office-alerts", tags=["office-alerts"])
    has_permission = ctx.get("user_has_permission") or user_has_permission

    def kinds_of(user: dict[str, Any]) -> tuple[str, ...]:
        return visible_kinds(user, has_permission)

    def require_admin(user: dict[str, Any]) -> None:
        if str(user.get("role") or "").strip().lower() != "admin":
            raise HTTPException(status_code=403, detail="Admin only")

    def settings_answer(state: dict[str, Any]) -> dict[str, Any]:
        return {"settings": settings_of(state), "version": _int_or(state.get("settingsVersion"), 0),
                "channelConfigured": channel_configured()}

    def open_kinds(user: dict[str, Any], settings: dict[str, Any]) -> tuple[str, ...]:
        """What counts as open for this account: a kind that is switched off is not waiting for anyone."""
        return tuple(kind for kind in kinds_of(user) if settings["kinds"].get(kind) is True)

    @router.get("")
    def list_office_alerts(request: Request, user: dict[str, Any] = Depends(current_user_dependency)):
        limit = _parse_limit(request.query_params.get("limit"))
        before = _parse_cursor(request.query_params.get("before"))
        status = _parse_status(request.query_params.get("status"))
        kinds = kinds_of(user)
        with db_conn() as conn:
            state = _state_data(_state_row(conn))
            settings = settings_of(state)
            waiting = open_kinds(user, settings)
            page = list_alerts_page(conn, waiting if status == "open" else kinds, limit, before, status)
            count = open_count(conn, waiting)
        # An account that may see no kind gets the same empty answer, without the office's set-up.
        return {**page, "openCount": count, "channelConfigured": bool(kinds) and channel_configured(),
                "lastCheckAt": (_int_or(state.get("lastCheckAt"), 0) or None) if kinds else None,
                "enabled": settings["enabled"]}

    @router.get("/pulse")
    def office_alerts_pulse(user: dict[str, Any] = Depends(current_user_dependency)):
        if not kinds_of(user):
            return {"openCount": 0}
        with db_conn() as conn:
            return {"openCount": open_count(conn, open_kinds(user, settings_of(_state_data(_state_row(conn)))))}

    @router.get("/settings")
    def read_office_alert_settings(user: dict[str, Any] = Depends(current_user_dependency)):
        if not kinds_of(user):
            raise HTTPException(status_code=403, detail="Forbidden")
        return settings_answer(read_state())

    @router.put("/settings")
    def write_office_alert_settings(
        request: Request, payload: Any = Body(default=None), user: dict[str, Any] = Depends(current_user_dependency),
    ):
        require_same_origin(request)
        require_admin(user)
        if not isinstance(payload, dict):
            raise HTTPException(status_code=400, detail="Send settings and expectedVersion")
        expected = _whole_number(payload.get("expectedVersion"), "expectedVersion")
        changed: dict[str, Any] = {}

        def change(state: dict[str, Any]) -> dict[str, Any] | None:
            version = _int_or(state.get("settingsVersion"), 0)
            if version != expected:
                raise HTTPException(status_code=409, detail="The alert settings changed; read them again")
            before = settings_of(state)
            after = validated_settings(payload.get("settings"), before)
            changed.clear()
            changed.update({name: [before[name], after[name]] for name in after if before[name] != after[name]})
            return {"settings": after, "settingsVersion": version + 1}

        written = _update_state(change)
        if written is None:
            raise HTTPException(status_code=409, detail="The alert settings changed; read them again")
        ctx["audit"](
            str(user.get("id") or "") or None, AUDIT_SETTINGS, STATE_COLLECTION, STATE_ID,
            "Changed the office alert settings", {"changed": dict(changed), "version": written["settingsVersion"]},
        )
        return settings_answer(written)

    @router.post("/check")
    def check_office_alerts_now(request: Request, user: dict[str, Any] = Depends(current_user_dependency)):
        require_same_origin(request)
        require_admin(user)
        allowed, _left, retry_after_ms = check_rate_limit(CHECK_RATE_KEY, 1, CHECK_EVERY_MS)
        if not allowed:
            wait = max(1, math.ceil(int(retry_after_ms or 0) / 1000))
            raise HTTPException(status_code=429, detail="One check a minute. Please wait and try again.",
                                headers={"Retry-After": str(wait)})
        try:
            result = run_office_alerts(force=True, channel_wait=None)
        except Exception as error:
            print(f"[albayan] Office alerts check failed: {type(error).__name__}")
            raise HTTPException(status_code=503, detail="The check could not run. Please try again.")
        with db_conn() as conn:
            count = open_count(conn, open_kinds(user, settings_of(_state_data(_state_row(conn)))))
        answer = {"raised": int(result.get("raised") or 0), "resolved": int(result.get("resolved") or 0), "openCount": count}
        if not result.get("ran"):
            answer["busy"] = True  # another check is running right now; its result shows in the list
        return answer

    @router.post("/{alert_row_id}/ack")
    def acknowledge_office_alert(
        alert_row_id: str, request: Request, payload: Any = Body(default=None),
        user: dict[str, Any] = Depends(current_user_dependency),
    ):
        require_same_origin(request)
        if not _ALERT_ID_RE.fullmatch(str(alert_row_id or "")):
            raise HTTPException(status_code=404, detail="Alert not found")
        expected = _whole_number((payload if isinstance(payload, dict) else {}).get("expectedVersion"), "expectedVersion")
        return {"alert": acknowledge_alert(alert_row_id, expected, user, kinds_of(user), ctx["audit"])}

    return router
