"""Operational safety controls for Albayan.

This module deliberately stays separate from the accounting engine. It adds:

* immutable monthly close snapshots and an explicit audited unlock operation;
* encrypted, restorable PostgreSQL/SQLite backups with optional S3-compatible
  off-site upload;
* deduplicated webhook alerts and an Admin-only operations status endpoint.

No secret is ever returned to the browser. Missing backup/off-site settings are
reported as setup tasks instead of silently pretending the system is protected.
"""

from __future__ import annotations

import base64
import hashlib
import json
import os
import re
import secrets
import shutil
import sqlite3
import subprocess
import tempfile
import threading
import time
from datetime import date, datetime, timezone
from contextlib import contextmanager
from pathlib import Path
from typing import Any, Callable
from urllib.request import Request as UrlRequest, urlopen
from zoneinfo import ZoneInfo

from fastapi import APIRouter, Body, Depends, HTTPException, Request
from sqlalchemy import text

from .startup_support import safe_exception_text
from .db import db_conn, get_engine, json_dumps, json_loads, now_ms
from .entity_projection import _inline_media_sql_projection
from .monitoring import get_metrics


FINANCIAL_CLOSE_COLLECTION = "financialClosures"
FINANCIAL_PERIOD_COLLECTIONS = frozenset({"receipts", "ads", "dollarPurchases"})
_PERIOD_RE = re.compile(r"^[0-9]{4}-(0[1-9]|1[0-2])$")
# V1 was one AES-GCM message containing the entire dump.  Keep its magic so
# existing backups remain restorable, but write new backups as independently
# authenticated, bounded-size V2 records.
_BACKUP_MAGIC = b"ALBAYANBK1"
_BACKUP_MAGIC_V2 = b"ALBAYANBK2"
_BACKUP_CHUNK_SIZE = 1024 * 1024
_BACKUP_MAX_CHUNK_SIZE = 16 * 1024 * 1024
_BACKUP_NONCE_PREFIX_SIZE = 8
_BACKUP_NONCE_SIZE = 12
_BACKUP_TAG_SIZE = 16
_worker_stop = threading.Event()
_worker_thread: threading.Thread | None = None
_backup_process_lock = threading.Lock()
_state_lock = threading.Lock()
_last_alert_at: dict[str, float] = {}
_status: dict[str, Any] = {
    "workerRunning": False,
    "lastBackupAt": None,
    "lastBackupFile": "",
    "lastBackupBytes": 0,
    "lastBackupError": "",
    "lastOffsiteAt": None,
    "lastOffsiteError": "",
    "lastAlertAt": None,
    "backupFailureCount": 0,  # scheduled backups failed in a row
    "nextBackupAttemptAt": None,  # the worker waits until then after a failure (the manual button never waits)
}
_BACKUP_RETRY_BASE_MS = 15 * 60 * 1000  # 15, 30, 60 ... minutes after 1, 2, 3 ... failures, never beyond one interval
_alert_min_clamp_logged = False


def _env_bool(name: str, default: bool = False) -> bool:
    raw = os.getenv(name)
    if raw is None:
        return default
    return raw.strip().lower() in {"1", "true", "yes", "on"}


def _env_int(name: str, default: int, minimum: int, maximum: int) -> int:
    try:
        value = int((os.getenv(name) or str(default)).strip())
    except (TypeError, ValueError):
        value = default
    return max(minimum, min(maximum, value))


def _env_float(name: str, default: float, minimum: float, maximum: float) -> float:
    try:
        value = float((os.getenv(name) or str(default)).strip())
    except (TypeError, ValueError):
        value = default
    return max(minimum, min(maximum, value))


def _business_today() -> date:
    name = (os.getenv("ALBAYAN_BUSINESS_TIMEZONE") or "Africa/Tripoli").strip()
    try:
        return datetime.now(ZoneInfo(name)).date()
    except Exception:
        return datetime.now(timezone.utc).date()


def _backup_directory() -> Path:
    path = Path(os.getenv("ALBAYAN_BACKUP_DIR", "/var/lib/albayan/backups")).expanduser()
    return path.resolve()


def _backup_key() -> bytes | None:
    raw = (os.getenv("ALBAYAN_BACKUP_KEY") or "").strip()
    if not raw:
        return None
    try:
        decoded = base64.urlsafe_b64decode(raw + "=" * (-len(raw) % 4))
    except Exception:
        return None
    return decoded if len(decoded) == 32 else None


def backup_key_state() -> str:
    """For the boot line: ok (usable), INVALID (set, but not a URL-safe base64 32-byte key) or MISSING."""
    if _backup_key() is not None:
        return "ok"
    return "INVALID" if (os.getenv("ALBAYAN_BACKUP_KEY") or "").strip() else "MISSING"


def _backup_config() -> dict[str, Any]:
    key_ready = _backup_key() is not None
    bucket = (os.getenv("ALBAYAN_BACKUP_S3_BUCKET") or "").strip()
    access = (os.getenv("ALBAYAN_BACKUP_S3_ACCESS_KEY") or "").strip()
    secret = (os.getenv("ALBAYAN_BACKUP_S3_SECRET_KEY") or "").strip()
    return {
        "enabled": _env_bool("ALBAYAN_BACKUP_ENABLED", False),
        "encryptionReady": key_ready,
        "directory": str(_backup_directory()),
        "intervalHours": _env_int("ALBAYAN_BACKUP_INTERVAL_HOURS", 24, 1, 168),
        "retentionDays": _env_int("ALBAYAN_BACKUP_RETENTION_DAYS", 30, 2, 3650),
        "offsiteConfigured": bool(bucket and access and secret),
        "offsiteBucket": bucket,
        "alertingConfigured": bool((os.getenv("ALBAYAN_ALERT_WEBHOOK_URL") or "").strip()),
    }


def _safe_number(value: Any) -> float:
    try:
        number = float(value or 0)
    except (TypeError, ValueError):
        return 0.0
    return number if number == number and abs(number) != float("inf") else 0.0


def _numeric_or_none(value: Any) -> float | None:
    try:
        number = float(value)
    except (TypeError, ValueError):
        return None
    return number if number == number and abs(number) != float("inf") else None


_JS_NUMBER_TEXT = re.compile(r"[+-]?(?:[0-9]+\.?[0-9]*|\.[0-9]+)(?:[eE][+-]?[0-9]+)?|0[xX][0-9a-fA-F]+|0[oO][0-7]+|0[bB][01]+")


def _js_number(value: Any) -> float | None:
    """JavaScript Number(value) when it is finite, else None: null, false and blank text are 0."""
    if value is None or isinstance(value, bool):
        return float(bool(value))
    if isinstance(value, str):
        text_value = value.strip()
        if not text_value:
            return 0.0
        if not _JS_NUMBER_TEXT.fullmatch(text_value):
            return None
        value = int(text_value, 0) if text_value[1:2] in ("x", "X", "o", "O", "b", "B") else text_value
    if not isinstance(value, (int, float, str)):
        return None  # an object reads as NaN
    try:
        number = float(value)
    except (OverflowError, ValueError):
        return None
    return number if number == number and abs(number) != float("inf") else None


def _entity_rows(collection: str, conn: Any | None = None) -> list[dict[str, Any]]:
    # The month snapshot needs a few numeric fields per row; let the database
    # strip the inline photos so closing a month never materialises every
    # base64 image in memory under the exclusive period lock.
    projection = _inline_media_sql_projection(collection, str(get_engine().dialect.name or ""))
    data_expression = projection[0] if projection else "data_json"

    def read_rows(active_conn: Any) -> list[Any]:
        return active_conn.execute(
            text(
                f"SELECT id, {data_expression} AS data_json, created_at, created_by, last_modified "
                "FROM entities WHERE type=:type AND deleted=false"
            ),
            {"type": collection},
        ).mappings().all()
    if conn is None:
        with db_conn() as active_conn:
            rows = read_rows(active_conn)
    else:
        rows = read_rows(conn)
    result: list[dict[str, Any]] = []
    for row in rows:
        data = json_loads(row.get("data_json") or "{}") or {}
        if not isinstance(data, dict):
            continue
        data.setdefault("id", str(row.get("id") or ""))
        data.setdefault("_created", int(row.get("created_at") or 0))
        data.setdefault("_lastModified", int(row.get("last_modified") or 0))
        result.append(data)
    return result


def _business_zone() -> ZoneInfo | timezone:
    name = (os.getenv("ALBAYAN_BUSINESS_TIMEZONE") or "Africa/Tripoli").strip()
    try:
        return ZoneInfo(name)
    except Exception:
        return timezone.utc


def _record_date(collection: str, data: dict[str, Any]) -> date | None:
    keys = {
        "receipts": ("date", "receiptDate", "createdAt", "_created"),
        "ads": ("startDate", "date", "metaStartTime", "createdAt", "_created"),
        "dollarPurchases": ("purchaseDate", "createdAt", "_created"),
    }.get(collection, ("date", "createdAt", "_created"))
    for key in keys:
        value = data.get(key)
        if value in (None, ""):
            continue
        # A timestamp belongs to the business day it happened on in Libya,
        # the same calendar the analytics screen and the "which month may be
        # closed" rule use. A receipt written at 00:30 on the 1st is not last
        # month's receipt because UTC still says the 31st.
        if isinstance(value, (int, float)):
            try:
                stamp = float(value)
                return datetime.fromtimestamp(stamp if abs(stamp) < 100_000_000_000 else stamp / 1000, tz=_business_zone()).date()
            except (OverflowError, OSError, ValueError):
                continue
        text_value = str(value).strip()
        if len(text_value) > 10 and "T" in text_value:
            try:
                parsed = datetime.fromisoformat(text_value.replace("Z", "+00:00"))
                if parsed.tzinfo is None:
                    parsed = parsed.replace(tzinfo=timezone.utc)
                return parsed.astimezone(_business_zone()).date()
            except (ValueError, OverflowError):  # year 1 or 9999 pushed out of range by the zone: use the written day
                pass
        try:
            if len(text_value) >= 10:
                return date.fromisoformat(text_value[:10])
        except ValueError:
            continue
    return None


def _period_for_record(collection: str, data: dict[str, Any]) -> str | None:
    value = _record_date(collection, data)
    return value.strftime("%Y-%m") if value else None


def _close_record(period: str, conn: Any | None = None) -> dict[str, Any] | None:
    def read_record(active_conn: Any) -> Any:
        return active_conn.execute(
            text(
                "SELECT data_json FROM entities "
                "WHERE type=:type AND id=:id AND deleted=false LIMIT 1"
            ),
            {"type": FINANCIAL_CLOSE_COLLECTION, "id": f"financial-close-{period}"},
        ).mappings().first()

    if conn is None:
        with db_conn() as active_conn:
            row = read_record(active_conn)
    else:
        row = read_record(conn)
    if not row:
        return None
    data = json_loads(row.get("data_json") or "{}") or {}
    return data if isinstance(data, dict) else None


def _financial_period_lock_key(period: str) -> int:
    digest = hashlib.sha256(f"albayan-financial-period:{period}".encode("utf-8")).digest()
    return int.from_bytes(digest[:8], "big", signed=True)


def _lock_financial_period(conn: Any, period: str, *, exclusive: bool = False) -> None:
    """Let ordinary writers coexist while closing/unlocking stays exclusive.

    A money mutation only needs the period to remain open until it commits;
    it does not own the entire month's other rows. Exclusive writer locks
    serialized unrelated work and deadlocked with receipt/ad row locks taken
    by other money paths. Close/unlock take exclusivity before reading their
    snapshot; subsequent writers acquire shared access and recheck status.
    Never upgrade a shared period lock to exclusive within one transaction.
    """
    if str(conn.engine.dialect.name or "") == "postgresql":
        params = {"lock_key": _financial_period_lock_key(period)}
        if exclusive:
            conn.execute(text("SELECT pg_advisory_xact_lock(:lock_key)"), params)
        elif not conn.scalar(text("SELECT pg_try_advisory_xact_lock_shared(:lock_key)"), params):
            # Writers may already hold receipt/ad rows. Never queue behind a
            # close while holding them: another active writer may need those
            # same rows before it can release its shared period lock.
            raise HTTPException(
                status_code=409,
                detail=f"Financial period {period} is being closed or unlocked; retry after it finishes",
            )


def assert_financial_period_open(
    collection: str,
    data: dict[str, Any] | None,
    *,
    conn: Any | None = None,
) -> None:
    """Reject a manual mutation whose business date belongs to a closed month."""
    if collection not in FINANCIAL_PERIOD_COLLECTIONS or not isinstance(data, dict):
        return
    period = _period_for_record(collection, data)
    if not period:
        return
    if conn is not None:
        _lock_financial_period(conn, period)
    close = _close_record(period, conn=conn)
    if close and str(close.get("status") or "").lower() == "closed":
        raise HTTPException(
            status_code=423,
            detail=f"Financial period {period} is closed. An Admin must unlock it before editing.",
        )


def financial_period_is_closed(collection: str, data: dict[str, Any] | None, *, conn: Any) -> bool:
    """Lock and identify closed rows so maintenance backfills can safely skip them."""
    if collection not in FINANCIAL_PERIOD_COLLECTIONS or not isinstance(data, dict):
        return False
    period = _period_for_record(collection, data)
    if not period:
        return False
    _lock_financial_period(conn, period)
    close = _close_record(period, conn=conn)
    return bool(close and str(close.get("status") or "").lower() == "closed")


def lock_financial_period_for_redaction(collection: str, data: dict[str, Any] | None, *, conn: Any) -> None:
    """Serialize a PII-only legal redaction; close snapshots contain no creator names."""
    if collection in FINANCIAL_PERIOD_COLLECTIONS and isinstance(data, dict):
        period = _period_for_record(collection, data)
        if period:
            _lock_financial_period(conn, period)


DELETED_USER_NAME = "Deleted user"
_HISTORY_LISTS = ("editHistory", "metaChangeHistory")
_HISTORY_ACTOR_KEYS = ("editedBy", "userName", "actorName")  # what the history viewer shows as "by"
# Labels the system writes as editedBy; a person whose name is one of these keeps them untouched.
_SYSTEM_ACTOR_NAMES = frozenset({"deleted user", "unknown", "system", "meta"})


def _like_text(value: str) -> str:
    return re.sub(r"([!%_])", r"!\1", value)  # a LIKE literal for ESCAPE '!'


def _decoded_record(raw: Any) -> dict[str, Any] | None:
    try:
        data = json_loads(raw or "{}")
    except ValueError:
        return None
    return data if isinstance(data, dict) else None


def _rewrite_actor_stamps(data: dict[str, Any], user_id: str, name: str) -> bool:
    """Replace the person's stamps in one decoded record, in place; True when something changed."""
    dirty = False
    if str(data.get("metaImportCompletedBy") or "") == str(user_id) and data.get("metaImportCompletedByName") not in (
        None, "", DELETED_USER_NAME,
    ):
        data["metaImportCompletedByName"] = DELETED_USER_NAME
        dirty = True
    for list_key in _HISTORY_LISTS if name else ():
        for entry in data.get(list_key) if isinstance(data.get(list_key), list) else ():
            if not isinstance(entry, dict):
                continue
            for actor_key in _HISTORY_ACTOR_KEYS:
                if isinstance(entry.get(actor_key), str) and entry[actor_key].strip() == name:
                    entry[actor_key] = DELETED_USER_NAME
                    dirty = True
    return dirty


def scrub_actor_name_stamps_conn(conn: Any, user_id: str, old_name: str, now: int, *, lock_suffix: str = "") -> int:
    """Privacy anonymisation: replace the person's name where receipts and ads copied it as text.

    Every edit-history entry (``editHistory[]``, ``metaChangeHistory[]``) stores the editor's display
    name and no id, and a completed Meta import stores ``metaImportCompletedByName`` next to the
    ``metaImportCompletedBy`` id. Those rows usually belong to someone else, so main.py's
    createdByName scrub (rows the person created) never sees them. Entries are matched by the exact
    former name (the only key they carry; a same-named colleague's entries cannot be told apart),
    the completion stamp by the id. Both become "Deleted user", and last_modified moves on so synced
    clients take the scrubbed copy: each row is stamped as it is written, with the clock at that moment,
    never below ``now`` or the row's own stamp + 1. Runs in main.py's anonymisation transaction; idempotent.
    Returns the number of rows rewritten.

    Only rows that really change are locked (``lock_suffix``). The search matches the key forms
    db.json_dumps writes (``"editedBy":"<name>"``, ``"metaImportCompletedBy":"<id>"``; every write
    strips strings), not any mention, so a driver's delivered receipts or a same-named customer are
    never read. It runs without a lock; each row that would change is then re-read with the lock,
    in (type, id) order, and rewritten from that locked copy.
    """
    name = str(old_name or "").strip()
    lowered = name.casefold()
    if lowered in _SYSTEM_ACTOR_NAMES or lowered.startswith(("meta automatic", "system ")):
        name = ""
    stamps = [("metaImportCompletedBy", str(user_id))] + [(key, name) for key in _HISTORY_ACTOR_KEYS if name]
    patterns = {f"p{index}": f"%{_like_text(json_dumps({key: value})[1:-1])}%" for index, (key, value) in enumerate(stamps)}
    where = " OR ".join(f"data_json LIKE :{key} ESCAPE '!'" for key in patterns)
    candidates = []
    for row in conn.execute(
        text(f"SELECT type, id, data_json FROM entities WHERE type IN ('receipts', 'ads') AND ({where}) ORDER BY type, id"),
        patterns,
    ).mappings().all():
        data = _decoded_record(row.get("data_json"))
        if data is not None and _rewrite_actor_stamps(data, user_id, name):
            candidates.append((str(row["type"]), str(row["id"])))
    locked = []
    for entity_type, entity_id in candidates:  # all row locks first, then period locks: the order the old scan used
        row = conn.execute(
            text("SELECT type, id, data_json, last_modified FROM entities WHERE type = :type AND id = :id" + lock_suffix),
            {"type": entity_type, "id": entity_id},
        ).mappings().first()
        if row:
            locked.append(row)
    changed = 0
    for row in locked:
        data = _decoded_record(row.get("data_json"))
        if data is None or not _rewrite_actor_stamps(data, user_id, name):
            continue  # changed since the unlocked search
        lock_financial_period_for_redaction(str(row["type"]), data, conn=conn)
        # The clock is read here, with the row locked, after the search above: the caller's `now` was
        # read before its transaction waited for locks and ran its scans, and a row stamped with it
        # could fall behind the 15 s a delta poll re-scans, so open devices never got the scrub.
        stamp = max(int(now), now_ms(), int(row.get("last_modified") or 0) + 1)
        if "_lastModified" in data:  # the stored copy keeps saying the row's version
            data["_lastModified"] = stamp
        conn.execute(
            text("UPDATE entities SET data_json = :data_json, last_modified = :stamp WHERE type = :type AND id = :id"),
            {
                "data_json": json_dumps(data),
                "stamp": stamp,
                "type": row["type"],
                "id": row["id"],
            },
        )
        changed += 1
    return changed


def assert_financial_bulk_import_open(
    collection: str,
    existing_rows: list[Any],
    active_records: list[tuple[str, dict[str, Any], Any, Any]],
    *,
    conn: Any,
) -> None:
    """Protect closed months while preserving the transactional backup importer."""
    if collection not in FINANCIAL_PERIOD_COLLECTIONS:
        return
    active_ids = {record_id for record_id, *_rest in active_records}
    existing_by_id = {str(row["id"]): row for row in existing_rows}
    for record_id, row in existing_by_id.items():
        if not bool(row["deleted"]) and record_id not in active_ids:
            assert_financial_period_open(collection, json_loads(row.get("data_json") or "{}") or {}, conn=conn)
    for record_id, data, *_rest in active_records:
        old = existing_by_id.get(record_id)
        if old is not None and not bool(old["deleted"]):
            assert_financial_period_open(collection, json_loads(old.get("data_json") or "{}") or {}, conn=conn)
        assert_financial_period_open(collection, data, conn=conn)


# The month snapshot must say the same thing as the analytics screen. These
# mirror src/08-data-audit.js getReceiptPaymentState, src/13-filters-helpers.js
# getAdPaymentState / getAdSpendUSD and src/12a-analytics-profit.js
# getAdActualSpendUSD (with src/11b-ad-final-spend.js).
_TERMINAL_AD_STATUSES = {"stopped", "completed", "canceled", "cancelled", "lost", "archived"}


def _receipt_payment_state(row: dict[str, Any]) -> str:
    status = re.sub(r"[\s_-]+", "", str(row.get("status") or "").strip().lower())
    if status in ("canceled", "cancelled", "destroyed"):
        return "canceled"
    if status == "lost":
        return "lost"
    if status == "paid":
        return "paid"
    if status in ("notpaid", "unpaid", "pending"):
        return "not_paid"
    if row.get("isPaid") is True:
        return "paid"
    if row.get("isPaid") is False:
        return "not_paid"
    return "unknown"


def _ad_payment_state(row: dict[str, Any]) -> str:
    raw = str(row.get("paymentStatus") or "").strip().lower().replace("\u2019", "").replace("\u2018", "").replace("'", "")
    raw = re.sub(r"_+", "_", re.sub(r"[\s-]+", "_", raw))
    if raw == "paid":
        return "paid"
    if raw in ("not_paid", "notpaid", "unpaid", "pending_setup"):
        return "not_paid"
    if raw in ("wont_pay", "wontpay"):
        return "wont_pay"
    if isinstance(row.get("isPaid"), bool):
        return "paid" if row["isPaid"] else "not_paid"
    return "paid"


def _ad_needs_setup(row: dict[str, Any]) -> bool:
    """No customer, no selling amount, or a Meta import nobody has finished.

    The unfinished import is src/13-filters-helpers.js isMetaAdSetupPending, the Ads "Needs
    setup" list. Old formats are set up: the legacy ``customer`` field names the customer (as
    main.py and the client's migration read it), and a missing paymentStatus is the legacy
    isPaid or the historical Paid default (_ad_payment_state), not missing payment setup.
    The same snapshot already counts those ads as sales.
    """
    customer = str(row.get("customerId") or row.get("customer") or "").strip()
    unfinished_import = (
        str(row.get("metaImportState") or "").strip().lower() == "needs_completion"
        or str(row.get("paymentStatus") or "").strip().lower() == "pending_setup"
    )
    return not customer or _safe_number(row.get("amountUSD")) <= 0 or unfinished_import


def _ad_sale_usd(row: dict[str, Any]) -> float:
    """Status-aware sale value: a stopped ad sold what it spent, not its budget."""
    status = str(row.get("status") or "").strip().lower()
    spent = row.get("spentUSD")
    # Mirrors the client: a key that exists (even null) is a recorded spend of 0.
    if status == "stopped" and "spentUSD" in row:
        return max(0.0, _safe_number(spent))
    if status in ("completed", "canceled", "cancelled", "lost"):
        return max(0.0, _safe_number(spent if "spentUSD" in row else row.get("amountUSD")))
    if status in ("pending", "paused"):
        return 0.0
    return max(0.0, _safe_number(row.get("amountUSD")))


def _ad_actual_spend_usd(row: dict[str, Any]) -> float:
    """Frozen final spend first, then USD Meta spend, then the recorded spend."""
    status = str(row.get("status") or "").strip().lower()
    spent = row.get("spentUSD")
    spent_number = None if spent in (None, "") else _numeric_or_none(spent)
    has_spent = spent_number is not None and spent_number >= 0
    frozen = has_spent and (
        row.get("manualSpentOverride") is True or bool(row.get("finalSpendConfirmedAt")) or status in _TERMINAL_AD_STATUSES
    )
    if frozen:
        return max(0.0, _safe_number(spent))
    minor = row.get("metaSpendMinor")
    if str(row.get("metaAdId") or "") and minor not in (None, "") and _safe_number(minor) >= 0 \
            and str(row.get("metaCurrency") or "USD").upper() == "USD":
        return max(0.0, _safe_number(minor) / 100)
    if "spentUSD" in row:
        # Mirrors the client's Number(ad.spentUSD): null and "" are 0, a
        # non-numeric string is NaN there and falls through.
        recorded = 0.0 if spent in (None, "") else _numeric_or_none(spent)
        if recorded is not None and recorded >= 0:
            return recorded
    if status in ("stopped", "completed", "canceled", "cancelled", "lost"):
        return _ad_sale_usd(row)
    return 0.0


def _period_snapshot(period: str, conn: Any | None = None) -> dict[str, Any]:
    receipts = [row for row in _entity_rows("receipts", conn) if _period_for_record("receipts", row) == period]
    # Legacy receipt rows once lived inside the ads collection; every money
    # path skips them, and so must the month totals.
    ads = [
        row for row in _entity_rows("ads", conn)
        if str(row.get("recordType") or "") != "receipt" and _period_for_record("ads", row) == period
    ]
    purchases = [row for row in _entity_rows("dollarPurchases", conn) if _period_for_record("dollarPurchases", row) == period]

    # Canceled, lost and destroyed receipts are neither revenue nor debt.
    normal_receipts = [
        row for row in receipts
        if str(row.get("receiptType") or "") != "TRANSFER_IN" and _receipt_payment_state(row) not in ("canceled", "lost")
    ]
    # A carried balance is pre-tracking credit, not a sale: out of the volume
    # and paid totals, but an unpaid one still blocks the close like any debt.
    sale_receipts = [row for row in normal_receipts if str(row.get("receiptType") or "") != "CARRIED_BALANCE"]
    def _amt(row: dict[str, Any]) -> float:
        return max(0.0, _safe_number(row.get("amountUSD") if row.get("amountUSD") is not None else row.get("amount")))
    def _underpaid_cash(row: dict[str, Any]) -> bool:  # verified UNDERPAID completion: amountUSD is the cash collected, debtAmountUSD the sale
        return bool(row.get("deliveredAt")) and str(row.get("paymentResult") or "") == "UNDERPAID"
    receipt_total = sum(max(_amt(row), _safe_number(row.get("debtAmountUSD"))) if _underpaid_cash(row) else _amt(row) for row in sale_receipts)
    paid_receipts = [row for row in sale_receipts if _receipt_payment_state(row) == "paid"]
    paid_total = sum(_amt(row) for row in paid_receipts) + sum(_amt(row) for row in sale_receipts if _underpaid_cash(row) and _receipt_payment_state(row) == "not_paid")
    paid_ads = [row for row in ads if _ad_payment_state(row) == "paid"]
    ad_sales = sum(_ad_sale_usd(row) for row in paid_ads)
    ad_sales_pending = sum(_ad_sale_usd(row) for row in ads if _ad_payment_state(row) == "not_paid")
    # Actual spend with the same precedence as the profitability panel: a
    # staff-confirmed final figure beats a later Meta reading, and manual ads
    # count their recorded spend.
    actual_spend = sum(_ad_actual_spend_usd(row) for row in ads)
    purchase_usd = sum(max(0.0, _safe_number(row.get("amountUSD"))) for row in purchases)
    purchase_cost_lyd = sum(max(0.0, _safe_number(row.get("totalLYD"))) for row in purchases)
    setup_ads = [row for row in ads if _ad_needs_setup(row)]
    def _customer_outstanding(row: dict[str, Any]) -> float:
        amount = max(0.0, _safe_number(row.get("amountUSD") if row.get("amountUSD") is not None else row.get("amount")))
        ceiling = max(amount, max(0.0, _safe_number(row.get("debtAmountUSD"))))  # after delivery, amountUSD is the cash collected
        stored = row.get("customerOutstandingUSD")
        if stored is not None:
            try:
                return max(0.0, min(float(stored), ceiling)) if ceiling > 0 else max(0.0, float(stored))
            except (TypeError, ValueError):
                pass
        covered = max(0.0, _safe_number(row.get("companyCoveredUSD")))
        debt = max(0.0, _safe_number(row.get("debtAmountUSD")))
        collection_recorded = row.get("paymentResult") is not None or row.get("amountCollectedFromCustomer") is not None
        if str(row.get("deliveryStatus") or "") == "Delivered" and debt > 0 and collection_recorded:
            return max(0.0, debt - covered - amount)  # amountUSD is the cash the driver collected (verified completion)
        if row.get("companyCoveredUSD") is None:
            return ceiling if ceiling > 0 else 1.0  # untouched by coverage: the status decides, as before
        return max(0.0, ceiling - covered)
    # Money the company already absorbed is not "still unpaid" (the receipt keeps its Not Paid status by design).
    unpaid_receipts = [row for row in normal_receipts if _receipt_payment_state(row) == "not_paid" and _customer_outstanding(row) > 0.005]
    # An ad that is not stopped or completed is still running: once its month is closed staff cannot
    # stop, reconcile, top up or refund it (423) until an unlock, manual or Meta alike, and a Meta
    # ad's sync writes are refused too (parked for 30 days).
    running_ads = [
        row for row in ads
        if str(row.get("status") or "").strip().lower() not in _TERMINAL_AD_STATUSES
    ]
    # Delivery work freezes the same way (423): the driver cannot complete or cancel and the office
    # cannot record the cash handover. Open = the driver-delete guard's statuses; held cash mirrors
    # the delivery board's _getCollectedCashLocal and _isReceivedInOffice (src/12-views.js).
    def _collected_cash_local(row: dict[str, Any]) -> float:
        # A missing key is JS undefined (NaN: use amountLocal); an explicit null is 0.
        collected = _js_number(row["amountCollectedFromCustomer"]) if "amountCollectedFromCustomer" in row else None
        return collected if collected is not None else (_js_number(row.get("amountLocal")) or 0.0)

    def _received_in_office(row: dict[str, Any]) -> bool:
        for key in ("isReceivedInOffice", "officeHandover"):
            if isinstance(row.get(key), bool):
                return bool(row[key])
        return False

    delivery_rows = normal_receipts + ads
    open_deliveries = [row for row in delivery_rows if str(row.get("deliveryStatus") or "").strip() in ("Needs Delivery", "In Progress")]
    cash_with_drivers = [
        row for row in delivery_rows
        if str(row.get("deliveryStatus") or "").strip() == "Delivered" and not _received_in_office(row) and _collected_cash_local(row) > 0
    ]
    blockers = []
    if setup_ads:
        blockers.append({"code": "ads_need_setup", "count": len(setup_ads), "message": "Ads still need customer, amount, or payment setup"})
    if unpaid_receipts:
        blockers.append({"code": "unpaid_receipts", "count": len(unpaid_receipts), "message": "Receipts are still unpaid"})
    if running_ads:
        blockers.append({"code": "ads_still_running", "count": len(running_ads), "message": "Ads from this month are still running (not stopped or completed)"})
    if open_deliveries:
        blockers.append({"code": "deliveries_open", "count": len(open_deliveries), "message": "Delivery jobs from this month are still open"})
    if cash_with_drivers:
        blockers.append({"code": "driver_cash_not_handed_over", "count": len(cash_with_drivers), "message": "Drivers still hold cash collected for this month's deliveries"})
    return {
        "period": period,
        "generatedAt": now_ms(),
        "counts": {
            "receipts": len(normal_receipts),
            "paidReceipts": len(paid_receipts),
            "unpaidReceipts": len(unpaid_receipts),
            "ads": len(ads),
            "adsNeedingSetup": len(setup_ads),
            "adsStillRunning": len(running_ads),
            "deliveriesOpen": len(open_deliveries),
            "driverCashNotHandedOver": len(cash_with_drivers),
            "dollarPurchases": len(purchases),
        },
        "totals": {
            "receiptVolumeUSD": round(receipt_total, 2),
            "paidReceiptsUSD": round(paid_total, 2),
            "companyCoveredUSD": round(sum(max(0.0, _safe_number(row.get("companyCoveredUSD"))) for row in receipts), 2),  # canceled receipts keep their coverage
            "adSalesUSD": round(ad_sales, 2),
            "adSalesPendingUSD": round(ad_sales_pending, 2),
            "adSpendUSD": round(actual_spend, 2),
            # Kept for older clients; it is the same actual-spend figure.
            "metaSpendUSD": round(actual_spend, 2),
            "dollarsPurchasedUSD": round(purchase_usd, 2),
            "dollarPurchaseCostLYD": round(purchase_cost_lyd, 2),
        },
        "blockers": blockers,
    }


def _save_close_record(period: str, data: dict[str, Any], user_id: str, conn: Any | None = None) -> dict[str, Any]:
    entity_id = f"financial-close-{period}"
    now = now_ms()
    clean = dict(data)
    clean.update({"id": entity_id, "period": period, "_lastModified": now})
    def save(active_conn: Any) -> None:
        existing = active_conn.execute(
            text("SELECT created_at, created_by FROM entities WHERE type=:type AND id=:id LIMIT 1"),
            {"type": FINANCIAL_CLOSE_COLLECTION, "id": entity_id},
        ).mappings().first()
        if existing:
            created_at = int(existing.get("created_at") or now)
            created_by = str(existing.get("created_by") or user_id)
            clean.setdefault("_created", created_at)
            clean.setdefault("createdBy", created_by)
            active_conn.execute(
                text(
                    "UPDATE entities SET data_json=:data, deleted=false, last_modified=:modified "
                    "WHERE type=:type AND id=:id"
                ),
                {"data": json_dumps(clean), "modified": now, "type": FINANCIAL_CLOSE_COLLECTION, "id": entity_id},
            )
        else:
            clean.setdefault("_created", now)
            clean.setdefault("createdBy", user_id)
            active_conn.execute(
                text(
                    "INSERT INTO entities (type,id,data_json,deleted,created_at,created_by,last_modified) "
                    "VALUES (:type,:id,:data,false,:created,:created_by,:modified)"
                ),
                {"type": FINANCIAL_CLOSE_COLLECTION, "id": entity_id, "data": json_dumps(clean), "created": now, "created_by": user_id, "modified": now},
            )
    if conn is None:
        with db_conn() as active_conn:
            save(active_conn)
    else:
        save(conn)
    return clean


def _wake_parked_meta_ads(conn: Any, period: str) -> int:
    """Let an unlocked month's Meta ads sync again now.

    While the month was closed the sync worker parked them for 30 days
    (meta_ads._defer_meta_sync_quietly); without this they stayed silent for
    weeks after the unlock. Like the park, only the scheduling stamp changes:
    no version bump, so delta sync does not see an edit.
    """
    current = now_ms()
    projection = _inline_media_sql_projection("ads", str(conn.engine.dialect.name or ""))
    data_expression = projection[0] if projection else "data_json"
    rows = conn.execute(
        text(f"SELECT id, {data_expression} AS data_json FROM entities WHERE type='ads' AND deleted=false")
    ).mappings().all()
    woken = 0
    for row in rows:
        lean = json_loads(row.get("data_json") or "{}") or {}
        if not isinstance(lean, dict) or not str(lean.get("metaAdId") or "").strip():
            continue
        next_sync = _numeric_or_none(lean.get("metaNextSyncAt"))
        if next_sync is None or next_sync <= current + 86_400_000 or _period_for_record("ads", lean) != period:
            continue
        full = conn.execute(
            text("SELECT data_json, last_modified FROM entities WHERE type='ads' AND id=:id AND deleted=false"),
            {"id": row["id"]},
        ).mappings().first()
        data = json_loads((full or {}).get("data_json") or "{}") or {}
        if not full or not isinstance(data, dict):
            continue
        data["metaNextSyncAt"] = current
        woken += conn.execute(
            text("UPDATE entities SET data_json=:data WHERE type='ads' AND id=:id AND last_modified=:baseline"),
            {"data": json_dumps(data), "id": row["id"], "baseline": int(full["last_modified"])},
        ).rowcount or 0
    return woken


def _backup_temp_path(target: Path) -> Path:
    """Return a same-directory temporary path suitable for atomic replace."""
    return target.with_name(f".{target.name}.{secrets.token_hex(8)}.tmp")


def _backup_record_aad(header: bytes, counter_bytes: bytes, length_bytes: bytes) -> bytes:
    return header + counter_bytes + length_bytes


def _backup_counter_bytes(counter: int) -> bytes:
    if counter < 0 or counter > 0xFFFFFFFF:
        raise ValueError("Encrypted backup contains too many chunks")
    return counter.to_bytes(4, "big")


def _read_backup_exact(stream: Any, size: int, description: str) -> bytes:
    data = stream.read(size)
    if len(data) != size:
        raise ValueError(f"Truncated Albayan encrypted backup ({description})")
    return data


def _encrypt_backup(source: Path, target: Path, key: bytes) -> int:
    try:
        from cryptography.hazmat.primitives.ciphers.aead import AESGCM
    except ImportError as exc:
        raise RuntimeError("cryptography package is required for encrypted backups") from exc

    # The eight random bytes plus a monotonically increasing 32-bit counter
    # give every record a unique GCM nonce.  A zero-length authenticated final
    # record prevents a whole-record truncation from looking like a valid EOF.
    nonce_prefix = secrets.token_bytes(_BACKUP_NONCE_PREFIX_SIZE)
    chunk_size_bytes = _BACKUP_CHUNK_SIZE.to_bytes(4, "big")
    header = _BACKUP_MAGIC_V2 + nonce_prefix + chunk_size_bytes
    cipher = AESGCM(key)
    temp_target = _backup_temp_path(target)
    try:
        with source.open("rb") as source_stream, temp_target.open("xb") as target_stream:
            target_stream.write(header)
            counter = 0
            while True:
                plaintext = source_stream.read(_BACKUP_CHUNK_SIZE)
                if not plaintext:
                    break
                counter_bytes = _backup_counter_bytes(counter)
                length_bytes = len(plaintext).to_bytes(4, "big")
                ciphertext = cipher.encrypt(
                    nonce_prefix + counter_bytes,
                    plaintext,
                    _backup_record_aad(header, counter_bytes, length_bytes),
                )
                target_stream.write(length_bytes)
                target_stream.write(ciphertext)
                counter += 1

            counter_bytes = _backup_counter_bytes(counter)
            length_bytes = (0).to_bytes(4, "big")
            target_stream.write(length_bytes)
            target_stream.write(
                cipher.encrypt(
                    nonce_prefix + counter_bytes,
                    b"",
                    _backup_record_aad(header, counter_bytes, length_bytes),
                )
            )
            target_stream.flush()
            os.fsync(target_stream.fileno())
        os.replace(temp_target, target)
    except Exception:
        temp_target.unlink(missing_ok=True)
        raise
    return target.stat().st_size


def _decrypt_backup_v1(source_stream: Any, target_stream: Any, key: bytes, source_size: int) -> None:
    """Stream a legacy one-message AES-GCM backup without loading it whole."""
    from cryptography.exceptions import InvalidTag
    from cryptography.hazmat.primitives.ciphers import Cipher, algorithms, modes

    header_size = len(_BACKUP_MAGIC) + _BACKUP_NONCE_SIZE
    ciphertext_size = source_size - header_size - _BACKUP_TAG_SIZE
    if ciphertext_size < 0:
        raise ValueError("Not an Albayan encrypted backup")
    nonce = _read_backup_exact(source_stream, _BACKUP_NONCE_SIZE, "V1 nonce")
    source_stream.seek(source_size - _BACKUP_TAG_SIZE)
    tag = _read_backup_exact(source_stream, _BACKUP_TAG_SIZE, "V1 tag")
    source_stream.seek(header_size)

    decryptor = Cipher(algorithms.AES(key), modes.GCM(nonce, tag)).decryptor()
    decryptor.authenticate_additional_data(_BACKUP_MAGIC)
    remaining = ciphertext_size
    while remaining:
        encrypted_chunk = _read_backup_exact(
            source_stream,
            min(_BACKUP_CHUNK_SIZE, remaining),
            "V1 ciphertext",
        )
        target_stream.write(decryptor.update(encrypted_chunk))
        remaining -= len(encrypted_chunk)
    try:
        target_stream.write(decryptor.finalize())
    except InvalidTag as exc:
        raise ValueError("Encrypted backup authentication failed") from exc


def _decrypt_backup_v2(source_stream: Any, target_stream: Any, key: bytes) -> None:
    from cryptography.exceptions import InvalidTag
    from cryptography.hazmat.primitives.ciphers.aead import AESGCM

    nonce_prefix = _read_backup_exact(
        source_stream, _BACKUP_NONCE_PREFIX_SIZE, "V2 nonce prefix"
    )
    chunk_size_bytes = _read_backup_exact(source_stream, 4, "V2 chunk size")
    chunk_size = int.from_bytes(chunk_size_bytes, "big")
    if chunk_size < 1 or chunk_size > _BACKUP_MAX_CHUNK_SIZE:
        raise ValueError("Invalid Albayan encrypted backup chunk size")
    header = _BACKUP_MAGIC_V2 + nonce_prefix + chunk_size_bytes
    cipher = AESGCM(key)
    counter = 0

    while True:
        length_bytes = _read_backup_exact(source_stream, 4, "V2 record length")
        plaintext_size = int.from_bytes(length_bytes, "big")
        if plaintext_size > chunk_size:
            raise ValueError("Invalid Albayan encrypted backup record size")
        encrypted_chunk = _read_backup_exact(
            source_stream,
            plaintext_size + _BACKUP_TAG_SIZE,
            "V2 encrypted record",
        )
        counter_bytes = _backup_counter_bytes(counter)
        try:
            plaintext = cipher.decrypt(
                nonce_prefix + counter_bytes,
                encrypted_chunk,
                _backup_record_aad(header, counter_bytes, length_bytes),
            )
        except InvalidTag as exc:
            raise ValueError("Encrypted backup authentication failed") from exc

        if plaintext_size == 0:
            if plaintext or source_stream.read(1):
                raise ValueError("Invalid trailing data in Albayan encrypted backup")
            return
        target_stream.write(plaintext)
        counter += 1


def decrypt_backup_file(source: Path, target: Path, key: bytes) -> None:
    """Restore V1 or V2 backups through a bounded-memory, atomic write."""
    temp_target = _backup_temp_path(target)
    try:
        with source.open("rb") as source_stream, temp_target.open("xb") as target_stream:
            source_size = os.fstat(source_stream.fileno()).st_size
            magic_size = len(_BACKUP_MAGIC)
            magic = _read_backup_exact(source_stream, magic_size, "magic")
            if magic == _BACKUP_MAGIC_V2:
                _decrypt_backup_v2(source_stream, target_stream, key)
            elif magic == _BACKUP_MAGIC:
                _decrypt_backup_v1(source_stream, target_stream, key, source_size)
            else:
                raise ValueError("Not an Albayan encrypted backup")
            target_stream.flush()
            os.fsync(target_stream.fileno())
        os.replace(temp_target, target)
    except Exception:
        temp_target.unlink(missing_ok=True)
        raise


def _dump_database(target: Path) -> None:
    engine = get_engine()
    url = engine.url
    if engine.dialect.name == "postgresql":
        executable = shutil.which("pg_dump")
        if not executable:
            raise RuntimeError("pg_dump is not installed in the application container")
        args = [executable, "--format=custom", "--no-owner", "--no-acl", "--file", str(target)]
        if url.host:
            args += ["--host", str(url.host)]
        if url.port:
            args += ["--port", str(url.port)]
        if url.username:
            args += ["--username", str(url.username)]
        if url.database:
            args += ["--dbname", str(url.database)]
        env = os.environ.copy()
        if url.password:
            env["PGPASSWORD"] = str(url.password)
        result = subprocess.run(args, env=env, capture_output=True, text=True, timeout=1800, check=False)
        if result.returncode != 0:
            raise RuntimeError((result.stderr or "pg_dump failed").strip()[:500])
        return
    if engine.dialect.name == "sqlite":
        source_path = Path(str(url.database or "")).resolve()
        if not source_path.exists():
            raise RuntimeError("SQLite database file was not found")
        source = sqlite3.connect(str(source_path))
        destination = sqlite3.connect(str(target))
        try:
            source.backup(destination)
        finally:
            destination.close()
            source.close()
        return
    raise RuntimeError(f"Unsupported backup database: {engine.dialect.name}")


def _upload_offsite(path: Path, config: dict[str, Any]) -> None:
    try:
        import boto3
    except ImportError as exc:
        raise RuntimeError("boto3 package is required for off-site backups") from exc
    client = boto3.client(
        "s3",
        endpoint_url=(os.getenv("ALBAYAN_BACKUP_S3_ENDPOINT_URL") or "").strip() or None,
        aws_access_key_id=(os.getenv("ALBAYAN_BACKUP_S3_ACCESS_KEY") or "").strip(),
        aws_secret_access_key=(os.getenv("ALBAYAN_BACKUP_S3_SECRET_KEY") or "").strip(),
        region_name=(os.getenv("ALBAYAN_BACKUP_S3_REGION") or "").strip() or None,
    )
    prefix = (os.getenv("ALBAYAN_BACKUP_S3_PREFIX") or "albayan").strip().strip("/")
    key = f"{prefix}/{path.name}" if prefix else path.name
    client.upload_file(str(path), config["offsiteBucket"], key)


def _send_alert(kind: str, severity: str, message: str, details: dict[str, Any] | None = None, line: str | None = None) -> bool:
    """POST one alert to ALBAYAN_ALERT_WEBHOOK_URL; True only when the endpoint accepted it.

    ``line`` (additive, P3-21) fills the payload's ``text`` field, the one line a chat webhook shows
    (Slack, Google Chat, Discord read ``text``); it defaults to ``message``. Not configured, inside
    the per-kind cooldown, or refused: False, and the caller decides whether to try again later (a
    refused or failed POST starts no cooldown)."""
    url = (os.getenv("ALBAYAN_ALERT_WEBHOOK_URL") or "").strip()
    if not url:
        return False
    cooldown = _env_int("ALBAYAN_ALERT_COOLDOWN_SECONDS", 1800, 60, 86400)
    now = time.time()
    with _state_lock:
        if now - _last_alert_at.get(kind, 0) < cooldown:
            return False
        previous = _last_alert_at.get(kind)
        _last_alert_at[kind] = now  # stamped first: two senders never post the same kind at once
    payload = json.dumps({
        "application": "Albayan",
        "kind": kind,
        "severity": severity,
        "message": message,
        "text": line or message,
        "details": details or {},
        "timestamp": datetime.now(timezone.utc).isoformat(),
    }, separators=(",", ":")).encode("utf-8")
    try:
        req = UrlRequest(url, data=payload, headers={"Content-Type": "application/json"}, method="POST")
        with urlopen(req, timeout=10) as response:
            if int(getattr(response, "status", 200)) >= 400:
                raise RuntimeError("alert endpoint rejected the request")
        with _state_lock:
            _status["lastAlertAt"] = now_ms()
        return True
    except Exception as exc:
        print(f"[albayan] Operations alert failed: {type(exc).__name__}")
        with _state_lock:
            # Nobody heard it: a refused or timed-out POST starts no cooldown, the next try may send.
            if _last_alert_at.get(kind) == now:
                if previous is None:
                    _last_alert_at.pop(kind, None)
                else:
                    _last_alert_at[kind] = previous
        return False


def _watch_studio_jobs() -> None:
    """P3-21: the Ads Studio jobs loop cannot report its own death, so this worker reads its
    heartbeat (studio_jobs.jobs_heartbeat: late after 5 minutes without a tick) and hands it to
    the studio's staff alert channel, which also sends the studio's pending notifications
    (studio_alert_out.operations_watch). Imported late and guarded whole: the backups and the
    server alerts never depend on a system module."""
    try:
        from .systems.ads_studio.studio_alert_out import operations_watch
        from .systems.ads_studio.studio_jobs import jobs_heartbeat

        operations_watch(jobs_heartbeat())
    except Exception as exc:
        print(f"[albayan] Studio jobs watch failed: {type(exc).__name__}")


def _check_office_alerts() -> None:
    """The office alerts job (server/office_alerts.py): it decides itself whether a check is due
    and whether another process is already running one. Imported late and guarded whole, like the
    studio watch: the backups and the server alerts never depend on it."""
    try:
        from .office_alerts import run_office_alerts

        run_office_alerts()
    except Exception as exc:
        print(f"[albayan] Office alerts check failed: {type(exc).__name__}")


def _cleanup_old_backups(directory: Path, retention_days: int) -> None:
    cutoff = time.time() - retention_days * 86400
    def _mtime(path: Path) -> float:
        try:
            return path.stat().st_mtime
        except OSError:
            return 0.0
    files = sorted(directory.glob("albayan-*.backup.aesgcm"), key=_mtime, reverse=True)
    for path in files[3:]:  # the newest three survive any age: a week of failed dumps must not empty the directory
        try:
            if path.stat().st_mtime < cutoff:
                path.unlink()
        except OSError:
            continue
    # A redeploy that killed a dump mid-write leaves a temp file behind.
    for path in list(directory.glob("*.tmp")) + list(directory.glob("albayan-backup-*")):
        try:
            if path.stat().st_mtime < time.time() - 3600:
                if path.is_dir():
                    shutil.rmtree(path, ignore_errors=True)
                else:
                    path.unlink()
        except OSError:
            continue


class BackupAlreadyRunning(RuntimeError):
    """Another backup holds the lease: busy, not failed."""


_BACKUP_BUSY_TEXT = "A backup is already running; it will appear under Last backup when it finishes"


def _release_backup_lock(conn: Any, lock_key: int) -> None:
    """Unlock and close; a failure is a log line, never a failed backup. A broken
    connection is closed for good, and its session lock ends with it."""
    try:
        conn.execute(text("SELECT pg_advisory_unlock(:lock_key)"), {"lock_key": lock_key})
        conn.commit()
        conn.close()
    except Exception as exc:
        print(f"[albayan] Backup lease release failed ({type(exc).__name__}); the lock ends with its connection")
        for step in (conn.invalidate, conn.close):
            try:
                step()
            except Exception:
                pass


@contextmanager
def _backup_lease():
    if not _backup_process_lock.acquire(blocking=False):
        raise BackupAlreadyRunning("A backup is already running in this application process")
    try:
        if str(get_engine().dialect.name or "") == "postgresql":
            lock_key = _financial_period_lock_key("backup-v1")
            # A session lock on a committed (idle) connection, not a transaction held open for the
            # whole dump: a dropped connection or an idle-in-transaction timeout failed the COMMIT
            # after the file was written, and a finished backup was recorded as failed.
            conn = get_engine().connect()
            try:
                acquired = conn.execute(
                    text("SELECT pg_try_advisory_lock(:lock_key)"),
                    {"lock_key": lock_key},
                ).scalar()
                conn.commit()
            except Exception:
                conn.close()
                raise
            if not acquired:
                conn.close()
                raise BackupAlreadyRunning("A backup is already running on another application worker")
            try:
                yield
            finally:
                _release_backup_lock(conn, lock_key)
        else:
            yield
    finally:
        _backup_process_lock.release()


def create_encrypted_backup() -> dict[str, Any]:
    config = _backup_config()
    key = _backup_key()
    if not config["enabled"]:
        raise RuntimeError("Backups are disabled; set ALBAYAN_BACKUP_ENABLED=true")
    if key is None:
        raise RuntimeError("ALBAYAN_BACKUP_KEY must be a URL-safe base64 32-byte key")
    directory = _backup_directory()
    directory.mkdir(parents=True, exist_ok=True)
    try:
        directory.chmod(0o700)
    except OSError:
        pass
    timestamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S.%fZ")
    target = directory / f"albayan-{timestamp}-{secrets.token_hex(4)}.backup.aesgcm"
    with _backup_lease():
        _cleanup_old_backups(directory, config["retentionDays"])  # free space BEFORE the dump (inside the lease: never sweep a running dump)
        # The plaintext dump lives next to its target (same volume): the
        # container's writable layer was a second, smaller filesystem.
        with tempfile.TemporaryDirectory(prefix="albayan-backup-", dir=str(directory)) as temp_dir:
            dump = Path(temp_dir) / "database.dump"
            _dump_database(dump)
            size = _encrypt_backup(dump, target, key)
    try:
        target.chmod(0o600)
    except OSError:
        pass
    result = {"createdAt": now_ms(), "file": target.name, "bytes": size, "offsite": False}
    with _state_lock:
        _status.update({"lastBackupAt": result["createdAt"], "lastBackupFile": target.name, "lastBackupBytes": size, "lastBackupError": "",
                        "backupFailureCount": 0, "nextBackupAttemptAt": None})
    _cleanup_old_backups(directory, config["retentionDays"])
    if config["offsiteConfigured"]:
        try:
            _upload_offsite(target, config)
            result["offsite"] = True
            with _state_lock:
                _status.update({"lastOffsiteAt": now_ms(), "lastOffsiteError": ""})
        except Exception as exc:
            result["offsiteError"] = safe_exception_text(exc, 500)
            with _state_lock:
                _status["lastOffsiteError"] = safe_exception_text(exc, 500)
            _send_alert("backup_offsite_failed", "high", "Encrypted backup was created but off-site upload failed", {"error": safe_exception_text(exc, 300)})
    return result


def _seed_last_backup_from_disk() -> None:
    """Continue the schedule from the newest file on disk after a restart,
    instead of taking a fresh full backup twenty seconds after every boot."""
    with _state_lock:
        if _status.get("lastBackupAt"):
            return
    newest: tuple[int, str] | None = None
    try:
        for path in _backup_directory().glob("albayan-*.backup.aesgcm"):
            try:
                stamp = int(path.stat().st_mtime * 1000)
            except OSError:
                continue
            if newest is None or stamp > newest[0]:
                newest = (stamp, path.name)
    except OSError:
        return
    if newest is None:
        return
    with _state_lock:
        _status.update({"lastBackupAt": newest[0], "lastBackupFile": newest[1]})


def _alert_minimum_requests(metrics: dict[str, Any]) -> int:
    """ALBAYAN_ALERT_MIN_REQUESTS, never above the requests the monitor keeps:
    a larger value silently switched the rate and latency alerts off."""
    global _alert_min_clamp_logged
    wanted = _env_int("ALBAYAN_ALERT_MIN_REQUESTS", 50, 10, 1000000)
    capacity = max(10, int(metrics.get("recent_capacity") or 1000))
    if wanted <= capacity:
        return wanted
    if not _alert_min_clamp_logged:
        _alert_min_clamp_logged = True
        print(f"[albayan] CONFIG ALBAYAN_ALERT_MIN_REQUESTS={wanted} is above the {capacity} requests the monitor keeps; using {capacity}")
    return capacity


def _backup_worker() -> None:
    with _state_lock:
        _status["workerRunning"] = True
    try:
        _seed_last_backup_from_disk()
    except Exception:
        pass
    try:
        # Let startup/migrations settle before touching the database.
        if _worker_stop.wait(20):
            return
        while not _worker_stop.is_set():
            config = _backup_config()
            if config["enabled"]:
                interval_ms = config["intervalHours"] * 3600 * 1000
                with _state_lock:
                    last = int(_status.get("lastBackupAt") or 0)
                    retry_at = int(_status.get("nextBackupAttemptAt") or 0)
                # After a failure the next try waits (backoff): a full disk used to cost a full pg_dump every 5 minutes.
                due = now_ms() - last >= interval_ms and now_ms() >= retry_at
                if due:
                    try:
                        create_encrypted_backup()
                    except BackupAlreadyRunning:
                        # Busy, not failed: no lastBackupError (the Control Center showed it in red), no
                        # critical alert, no backoff. The dump holding the lease records its own result;
                        # a lease that never ends still shows as the "overdue" setup task.
                        print("[albayan] Scheduled backup skipped: another backup is still running")
                    except Exception as exc:
                        with _state_lock:
                            _status["lastBackupError"] = safe_exception_text(exc, 500)
                            failures = int(_status.get("backupFailureCount") or 0) + 1
                            _status["backupFailureCount"] = failures
                            _status["nextBackupAttemptAt"] = now_ms() + min(interval_ms, _BACKUP_RETRY_BASE_MS * 2 ** min(failures - 1, 20))
                        _send_alert("backup_failed", "critical", "Albayan encrypted backup failed", {"error": safe_exception_text(exc, 300)})
            metrics = get_metrics()
            minimum_requests = _alert_minimum_requests(metrics)
            error_rate_limit = _env_float("ALBAYAN_ALERT_ERROR_RATE", 0.05, 0.001, 1.0)
            p95_limit_ms = _env_int("ALBAYAN_ALERT_P95_MS", 3000, 250, 120000)
            # Judge the recent window (the last ALBAYAN_ALERT_WINDOW_SECONDS,
            # monitoring.py), not the ratio since boot: an old incident must
            # stop alerting once it is over, and a fresh burst must alert even
            # after millions of good requests.
            recent_sample = int(metrics.get("recent_sample_size") or 0)
            recent_rate = float(metrics.get("recent_error_rate") or 0)
            if recent_sample >= minimum_requests:
                if recent_rate >= error_rate_limit:
                    _send_alert(
                        "high_error_rate",
                        "high",
                        "Albayan server error rate is above the configured limit",
                        metrics,
                    )
                if float(metrics.get("recent_response_ms_p95") or 0) >= p95_limit_ms:
                    _send_alert(
                        "slow_responses",
                        "medium",
                        "Albayan server responses are unusually slow",
                        metrics,
                    )
            _watch_studio_jobs()  # P3-21: the studio heartbeat and its pending staff notifications
            _check_office_alerts()  # the office's own alerts: stuck deliveries, ending ads, old unpaid receipts
            _worker_stop.wait(300)
    finally:
        with _state_lock:
            _status["workerRunning"] = False


def start_operations_worker() -> None:
    global _worker_thread, _worker_stop_joined
    if _worker_thread and _worker_thread.is_alive():
        return
    _worker_stop_joined = False
    _worker_stop.clear()
    _worker_thread = threading.Thread(target=_backup_worker, name="albayan-operations", daemon=True)
    _worker_thread.start()


_worker_stop_joined = False  # the stop ran once since the last start


def stop_operations_worker() -> None:
    global _worker_thread, _worker_stop_joined
    if _worker_stop_joined:
        return  # already stopped once (start clears the flag); the second hook must not pay the join again
    _worker_stop.set()
    thread = _worker_thread
    if thread and thread.is_alive() and thread is not threading.current_thread():
        thread.join(timeout=2)
    _worker_stop_joined = True
    if not (thread and thread.is_alive()):
        _worker_thread = None  # a thread still finishing a dump stays known, so a restart cannot overlap it


def _public_status() -> dict[str, Any]:
    config = _backup_config()
    with _state_lock:
        runtime = dict(_status)
    directory = _backup_directory()
    local_count = 0
    if directory.exists():
        try:
            local_count = sum(1 for _ in directory.glob("albayan-*.backup.aesgcm"))
        except OSError:
            local_count = 0
    setup_tasks = []
    _last_at = int(runtime.get("lastBackupAt") or 0)
    if config["enabled"] and _last_at and now_ms() - _last_at > 2 * int(config.get("intervalHours") or 24) * 3600 * 1000:
        setup_tasks.append("Last backup is overdue - check the backup worker and the log")
    if not config["enabled"]:
        setup_tasks.append("Enable encrypted daily backups")
    if not config["encryptionReady"]:
        setup_tasks.append("Add a permanent backup encryption key")
    if not config["offsiteConfigured"]:
        setup_tasks.append("Connect private S3-compatible off-site storage")
    elif runtime.get("lastOffsiteError"):  # configured is not working: the last upload failed
        setup_tasks.append("Off-site backup copy is failing - check the S3 bucket, keys and region")
    if not config["alertingConfigured"]:
        setup_tasks.append("Connect an operations alert webhook")
    return {
        "backup": {
            "enabled": config["enabled"],
            "encryptionReady": config["encryptionReady"],
            "offsiteConfigured": config["offsiteConfigured"],
            "intervalHours": config["intervalHours"],
            "retentionDays": config["retentionDays"],
            "localBackupCount": local_count,
            **runtime,
        },
        "alerts": {"configured": config["alertingConfigured"], "lastAlertAt": runtime.get("lastAlertAt")},
        "monitoring": get_metrics(),
        "setupTasks": setup_tasks,
    }


def create_operations_router(
    *,
    current_user_dependency: Callable[..., dict[str, Any]],
    require_same_origin: Callable[[Request], None],
    audit_fn: Callable[..., Any],
) -> APIRouter:
    router = APIRouter(prefix="/api/admin/operations", tags=["operations"])

    def admin_user(user: dict[str, Any] = Depends(current_user_dependency)) -> dict[str, Any]:
        if str(user.get("role") or "").strip().lower() != "admin":
            raise HTTPException(status_code=403, detail="Admin only")
        return user

    @router.on_event("startup")
    def _start() -> None:
        start_operations_worker()

    @router.on_event("shutdown")
    def _stop() -> None:
        stop_operations_worker()

    @router.get("/status")
    def operations_status(user: dict[str, Any] = Depends(admin_user)) -> dict[str, Any]:
        status = _public_status()
        status["financialPeriods"] = list_financial_periods(user)
        return status

    @router.post("/backups/run")
    def run_backup(request: Request, user: dict[str, Any] = Depends(admin_user)) -> dict[str, Any]:
        require_same_origin(request)
        if _backup_process_lock.locked():  # busy, not failed, and it costs none of the hourly attempts
            raise HTTPException(status_code=409, detail=_BACKUP_BUSY_TEXT)
        from .rate_limiter import check_rate_limit
        _ok, _left, _retry_ms = check_rate_limit(f"backup-run:{str(user.get('id') or '')}", max_attempts=6, window_ms=60 * 60 * 1000)
        if not _ok:  # every call runs a full dump
            raise HTTPException(status_code=429, detail="Too many manual backups this hour", headers={"Retry-After": str(max(1, int((_retry_ms or 0) / 1000)))})
        try:
            result = create_encrypted_backup()
        except BackupAlreadyRunning:  # lost the race, or another worker's dump holds the database lease
            raise HTTPException(status_code=409, detail=_BACKUP_BUSY_TEXT)
        except Exception as exc:
            print(f"[albayan] Manual backup failed: {safe_exception_text(exc, 500)}")  # the detail (host names) stays out of this response
            with _state_lock:  # the admin-only status card keeps it after the toast is gone, as for the worker's failures
                _status["lastBackupError"] = safe_exception_text(exc, 500)
            raise HTTPException(status_code=503, detail="Backup failed; check the operations log")
        audit_fn(str(user.get("id") or ""), "backup", "operations", result["file"], "Created encrypted database backup", {"offsite": result["offsite"], "bytes": result["bytes"]})
        return {"ok": True, "backup": result, "status": _public_status()}

    @router.get("/financial-periods")
    def list_financial_periods(user: dict[str, Any] = Depends(admin_user)) -> list[dict[str, Any]]:
        rows = _entity_rows(FINANCIAL_CLOSE_COLLECTION)
        rows.sort(key=lambda row: str(row.get("period") or ""), reverse=True)
        return rows

    @router.get("/financial-periods/{period}/preview")
    def preview_financial_period(period: str, user: dict[str, Any] = Depends(admin_user)) -> dict[str, Any]:
        if not _PERIOD_RE.fullmatch(period):
            raise HTTPException(status_code=400, detail="Period must be YYYY-MM")
        return _period_snapshot(period)

    @router.post("/financial-periods/close")
    def close_financial_period(
        request: Request,
        body: dict[str, Any] = Body(...),
        user: dict[str, Any] = Depends(admin_user),
    ) -> dict[str, Any]:
        require_same_origin(request)
        period = str((body or {}).get("period") or "").strip()
        if not _PERIOD_RE.fullmatch(period):
            raise HTTPException(status_code=400, detail="Period must be YYYY-MM")
        current_period = _business_today().strftime("%Y-%m")
        if period >= current_period:
            raise HTTPException(status_code=400, detail="Only a completed month can be closed")
        force_reason = " ".join(str((body or {}).get("forceReason") or "").split())[:500]
        with db_conn() as conn:
            _lock_financial_period(conn, period, exclusive=True)
            existing = _close_record(period, conn=conn)
            if existing and str(existing.get("status") or "").lower() == "closed":
                return existing
            snapshot = _period_snapshot(period, conn=conn)
            if snapshot["blockers"] and len(force_reason) < 10:
                raise HTTPException(status_code=409, detail="Resolve the closing blockers or provide a clear forceReason (at least 10 characters)")
            now = now_ms()
            history = list(existing.get("history") or []) if isinstance(existing, dict) else []
            # A month closed before round 9 holds its figures only at the record's top level (its "closed"
            # entry has none) and the unlock kept them there: this close would replace them, so they move
            # into that entry first. A current record's last close already has its own; nothing changes.
            previous = existing.get("snapshot") if isinstance(existing, dict) else None
            if isinstance(previous, dict):
                for index in range(len(history) - 1, -1, -1):
                    entry = history[index]
                    if isinstance(entry, dict) and entry.get("action") == "closed":
                        if not isinstance(entry.get("snapshot"), dict):
                            history[index] = {**entry, "snapshot": previous}
                        break
            history.append({"action": "closed", "at": now, "by": str(user.get("id") or ""), "reason": force_reason,
                            "snapshot": snapshot})  # each close keeps its own numbers; a re-close never erases them
            saved = _save_close_record(period, {
                "status": "closed",
                "closedAt": now,
                "closedBy": str(user.get("id") or ""),
                "forceReason": force_reason,
                "snapshot": snapshot,
                "history": history[-50:],
            }, str(user.get("id") or ""), conn=conn)
        audit_fn(str(user.get("id") or ""), "close", FINANCIAL_CLOSE_COLLECTION, saved["id"], f"Closed financial period {period}",
                 {"blockers": snapshot["blockers"], "forced": bool(force_reason),
                  "totals": {k: (snapshot.get("totals") or {}).get(k) for k in ("receiptVolumeUSD", "paidReceiptsUSD", "adSalesUSD", "adSpendUSD")}})
        return saved

    @router.post("/financial-periods/{period}/unlock")
    def unlock_financial_period(
        period: str,
        request: Request,
        body: dict[str, Any] = Body(...),
        user: dict[str, Any] = Depends(admin_user),
    ) -> dict[str, Any]:
        require_same_origin(request)
        if not _PERIOD_RE.fullmatch(period):
            raise HTTPException(status_code=400, detail="Period must be YYYY-MM")
        reason = " ".join(str((body or {}).get("reason") or "").split())[:500]
        if len(reason) < 10:
            raise HTTPException(status_code=400, detail="Unlock reason must be at least 10 characters")
        with db_conn() as conn:
            _lock_financial_period(conn, period, exclusive=True)
            existing = _close_record(period, conn=conn)
            if not existing:
                raise HTTPException(status_code=404, detail="Financial period was not found")
            now = now_ms()
            history = list(existing.get("history") or [])
            history.append({"action": "unlocked", "at": now, "by": str(user.get("id") or ""), "reason": reason})
            saved = _save_close_record(period, {
                **existing,
                "status": "open",
                "unlockedAt": now,
                "unlockedBy": str(user.get("id") or ""),
                "unlockReason": reason,
                "history": history[-50:],
            }, str(user.get("id") or ""), conn=conn)
        # Best effort, after the unlock commits: one ad row the database cannot read as JSON
        # (any month) must never turn the only way out of the 423 lock into a 500.
        try:
            with db_conn() as wake_conn:
                woken = _wake_parked_meta_ads(wake_conn, period)
        except Exception as exc:
            woken = 0
            print(f"[albayan] Could not wake parked Meta ads after unlocking {period}; they resume when the park expires: {safe_exception_text(exc, 300)}")
        audit_fn(str(user.get("id") or ""), "unlock", FINANCIAL_CLOSE_COLLECTION, saved["id"], f"Unlocked financial period {period}", {"reason": reason, "metaAdsResynced": woken})
        return saved

    return router
