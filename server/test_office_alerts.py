"""Office alerts (server/office_alerts.py): the job, its rules, the routes and the outbound message.

The job never runs by itself under pytest; these tests call run_office_alerts with a fixed clock
(``now=``) and ``force=True`` unless the schedule itself is under test. The webhook is never
called: operations._send_alert is replaced by a recorder. Records are seeded with raw SQL (old
formats included), with ids unique to this run; every row made here is removed when the module
ends. The database is shared with the other modules of a full run, so the assertions look at the
rows seeded here, never at totals.
"""

import json
import os
import secrets
import sys
import threading
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent.parent))
os.environ.setdefault("DATABASE_URL", "sqlite+pysqlite:///:memory:")
os.environ.setdefault("ALBAYAN_META_BACKGROUND_SYNC", "false")

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import text

from server import delivery_ops, office_alerts, operations
from server.db import db_conn, init_db, json_dumps, json_loads, now_ms
from server.main import _NON_STORE_COLLECTIONS, app, audit
from server.office_alerts import (
    AD_ENDING,
    AD_REFUND_LARGE,
    ALERTS_COLLECTION,
    ALL_KINDS,
    CHECK_RATE_KEY,
    DELIVERY_STUCK,
    RECEIPT_OVERDUE,
    RECEIPT_UNSETTLED,
    STATE_COLLECTION,
    STATE_ID,
    WEBHOOK_ENV,
    alert_id,
    run_office_alerts,
)
from server.rate_limiter import reset_rate_limit
from server.security import PBKDF2_ITERATIONS_DEFAULT, hash_password, new_id

TAG = secrets.token_hex(4)
PASSWORD = "OfficeAlertPassword123!"
_HASH = hash_password(PASSWORD, iterations=PBKDF2_ITERATIONS_DEFAULT)
client = TestClient(app, headers={"Origin": "http://testserver"}, client=("192.0.2.161", 50000))
UTC = timezone.utc
NOW = datetime.now(UTC).replace(microsecond=0)
WEBHOOK = "https://hooks.example.test/albayan"
SECRET_NAME = f"Khadija Secret {TAG}"
SECRET_PHONE = "0911234567"
SECRET_EMAIL = f"khadija-{TAG}@customers.example"
PHOTO = f"data:image/png;base64,PHOTO{TAG}" + "A" * 2000
_USERS: list[str] = []
_ROWS: list[tuple[str, str]] = []
_AUDITS: list[str] = []
_counter = [0]


# ------------------------------------------------------------------ fixtures and helpers

def _insert_user(label: str, role: str, permissions: dict) -> dict:
    _counter[0] += 1
    stamp = now_ms()
    user_id = new_id("oa_user")
    email = f"office-alert-{label}-{TAG}-{_counter[0]}@tests.albayanhub.com"
    with db_conn() as conn:
        conn.execute(
            text(
                "INSERT INTO users (id,name,email,role,permissions_json,password_hash,password_salt,"
                "password_algo,password_iterations,deleted,created_at,created_by,last_modified) "
                "VALUES (:id,:name,:email,:role,:permissions,:hash,:salt,:algo,:iterations,false,:stamp,NULL,:stamp)"
            ),
            {"id": user_id, "name": f"Alert {label}", "email": email, "role": role, "permissions": json_dumps(permissions),
             "hash": _HASH.hash_hex, "salt": _HASH.salt_hex, "algo": _HASH.algo, "iterations": _HASH.iterations,
             "stamp": stamp},
        )
    response = client.post("/api/auth/login", json={"email": email, "password": PASSWORD})
    assert response.status_code == 200, response.text
    cookies = {"albayan_session": response.cookies.get("albayan_session")}
    client.cookies.clear()
    _USERS.append(user_id)
    return {"id": user_id, "email": email, "cookies": cookies}


@pytest.fixture(scope="module")
def people():
    init_db()
    everything = {"deliveries": ["assign"], "ads": ["view"], "receipts": ["view"], "customers": ["view", "viewBalance"]}
    return {
        "admin": _insert_user("admin", "Admin", {}),
        "dispatcher": _insert_user("dispatcher", "Employee", {"deliveries": ["assign"]}),
        "ads": _insert_user("ads", "Employee", {"ads": ["view"]}),
        "collector": _insert_user("collector", "Employee", {"receipts": ["view"], "customers": ["view", "viewBalance"]}),
        "receipts_only": _insert_user("receipts-only", "Employee", {"receipts": ["view", "viewOwn"]}),
        "own_only": _insert_user("own-only", "Employee", {"receipts": ["viewOwn"], "ads": ["viewOwn"]}),
        "driver": _insert_user("driver", "Delivery", everything),
    }


def _wipe() -> None:
    with db_conn() as conn:
        conn.execute(text("DELETE FROM entities WHERE type IN (:a, :s)"), {"a": ALERTS_COLLECTION, "s": STATE_COLLECTION})


@pytest.fixture(autouse=True)
def _fresh(people, monkeypatch):
    """Every test starts as a first run: no state row, no alerts, nothing remembered in the process."""
    monkeypatch.delenv(WEBHOOK_ENV, raising=False)
    _wipe()
    office_alerts.reset_caches()
    reset_rate_limit(CHECK_RATE_KEY)
    seeded = len(_ROWS)
    yield
    office_alerts.reset_caches()
    with db_conn() as conn:  # the next test must not meet this test's receipts and ads
        for row_type, row_id in _ROWS[seeded:]:
            conn.execute(text("DELETE FROM entities WHERE type = :t AND id = :i"), {"t": row_type, "i": row_id})
    del _ROWS[seeded:]


@pytest.fixture(scope="module", autouse=True)
def _cleanup():
    yield
    _wipe()
    with db_conn() as conn:
        for row_type, row_id in _ROWS:
            conn.execute(text("DELETE FROM entities WHERE type = :t AND id = :i"), {"t": row_type, "i": row_id})
        for audit_id in _AUDITS:
            conn.execute(text("DELETE FROM audit_logs WHERE id = :i"), {"i": audit_id})
        conn.execute(text("DELETE FROM audit_logs WHERE resource_type IN (:a, :s)"), {"a": ALERTS_COLLECTION, "s": STATE_COLLECTION})


def _rid(label: str) -> str:
    _counter[0] += 1
    return f"oa-{label}-{TAG}-{_counter[0]}"


def _put(row_type: str, label: str, data: dict, *, created_at: int | None = None, raw: str | None = None) -> str:
    """One stored row as raw SQL writes it (no create API, so old formats stay old)."""
    row_id = _rid(label)
    stamp = now_ms()
    with db_conn() as conn:
        conn.execute(
            text("INSERT INTO entities (type,id,data_json,deleted,created_at,created_by,last_modified) "
                 "VALUES (:t,:i,:d,false,:c,NULL,:m)"),
            {"t": row_type, "i": row_id, "d": raw if raw is not None else json_dumps(data),
             "c": created_at if created_at is not None else stamp, "m": stamp},
        )
    _ROWS.append((row_type, row_id))
    return row_id


def _change(row_type: str, row_id: str, **fields) -> None:
    """Rewrite a row the way every writer does: new data, a new last_modified."""
    with db_conn() as conn:
        row = conn.execute(text("SELECT data_json, last_modified FROM entities WHERE type = :t AND id = :i"),
                           {"t": row_type, "i": row_id}).mappings().first()
        data = {**json_loads(row["data_json"]), **fields}
        conn.execute(text("UPDATE entities SET data_json = :d, last_modified = :m WHERE type = :t AND id = :i"),
                     {"d": json_dumps(data), "m": max(now_ms(), int(row["last_modified"]) + 1), "t": row_type, "i": row_id})


def _soft_delete(row_type: str, row_id: str) -> None:
    with db_conn() as conn:
        conn.execute(text("UPDATE entities SET deleted = true, last_modified = :m WHERE type = :t AND id = :i"),
                     {"m": now_ms() + 1, "t": row_type, "i": row_id})


def _alert(kind: str, key: str) -> dict | None:
    with db_conn() as conn:
        row = conn.execute(text("SELECT data_json, deleted FROM entities WHERE type = :t AND id = :i"),
                           {"t": ALERTS_COLLECTION, "i": alert_id(kind, key)}).mappings().first()
    return None if row is None else {**json_loads(row["data_json"]), "_hidden": bool(row["deleted"])}


def _alerts_about(related_id: str) -> list[dict]:
    with db_conn() as conn:
        rows = conn.execute(text("SELECT data_json FROM entities WHERE type = :t AND deleted = false"),
                            {"t": ALERTS_COLLECTION}).all()
    return [data for data in (json_loads(row[0]) for row in rows) if data.get("relatedId") == related_id]


def _state() -> dict:
    with db_conn() as conn:
        row = conn.execute(text("SELECT data_json FROM entities WHERE type = :t AND id = :i"),
                           {"t": STATE_COLLECTION, "i": STATE_ID}).first()
    return json_loads(row[0]) if row else {}


def _run(now: datetime = NOW, **kwargs) -> dict:
    result = run_office_alerts(now, force=True, **kwargs)
    assert result["ran"] is True and result["failed"] == [], result
    return result


def _settle_what_is_there(now: datetime = NOW) -> None:
    """A check, then every alert so far counts as already announced: in a full run the shared
    database holds other modules' receipts and ads, and the message tests look at exact contents."""
    _run(now)
    with db_conn() as conn:
        rows = conn.execute(text("SELECT id, data_json FROM entities WHERE type = :t AND deleted = false"),
                            {"t": ALERTS_COLLECTION}).all()
        for row_id, raw in rows:
            conn.execute(text("UPDATE entities SET data_json = :d WHERE type = :t AND id = :i"),
                         {"d": json_dumps({**json_loads(raw), "channelSentAt": "2000-01-01T00:00:00Z"}),
                          "t": ALERTS_COLLECTION, "i": row_id})


def _today(now: datetime = NOW):
    return now.astimezone(operations._business_zone()).date()


def _iso(moment: datetime) -> str:
    return moment.astimezone(UTC).isoformat().replace("+00:00", "Z")


def _save_settings(admin: dict, **settings):
    version = client.get("/api/office-alerts/settings", cookies=admin["cookies"]).json()["version"]
    response = client.put("/api/office-alerts/settings", cookies=admin["cookies"],
                          json={"settings": settings, "expectedVersion": version})
    assert response.status_code == 200, response.text
    return response.json()


def _listed(user: dict, **params) -> dict:
    response = client.get("/api/office-alerts", params=params, cookies=user["cookies"])
    assert response.status_code == 200, response.text
    return response.json()


def _ack(user: dict, row_id: str, version, **kwargs):
    return client.post(f"/api/office-alerts/{row_id}/ack", json={"expectedVersion": version},
                       cookies=user["cookies"], **kwargs)


def _recorder(monkeypatch, *, answer: bool = True) -> list[dict]:
    """The channel as the tests see it: every payload operations._send_alert would post."""
    calls: list[dict] = []

    def fake(kind, severity, message, details=None, line=None):
        calls.append({"kind": kind, "severity": severity, "message": message, "details": details or {}, "line": line})
        return answer

    monkeypatch.setattr(operations, "_send_alert", fake)
    return calls


def _stuck_receipt(hours: float, *, now: datetime = NOW, **extra) -> tuple[str, str]:
    accepted = _iso(now - timedelta(hours=hours))
    data = {"deliveryStatus": "In Progress", "acceptedDate": accepted, "deliveryPersonId": _USERS[-1],
            "customerId": f"cust-{TAG}", "customerName": SECRET_NAME, "customerPhone": SECRET_PHONE,
            "amountLocal": 700, "amountUSD": 100, "photos": [PHOTO], **extra}
    return _put("receipts", "stuck", data), accepted


def _customer(**extra) -> str:
    return _put("customers", "cust", {"name": SECRET_NAME, "phones": [SECRET_PHONE], "email": SECRET_EMAIL, **extra})


def _unpaid(customer_id, days: float, *, now: datetime = NOW, **extra) -> str:
    data = {"customerId": customer_id, "customerName": SECRET_NAME, "status": "Not Paid", "isPaid": False,
            "createdAt": _iso(now - timedelta(days=days)), "amountUSD": 40, "photos": [PHOTO], **extra}
    return _put("receipts", "debt", data)


def _one_of_each(people) -> dict[str, dict]:
    """One open alert of every kind, by its public id."""
    _run()  # the first check: the event kinds start counting from here
    receipt_id, accepted = _stuck_receipt(60)
    ad_id = _put("ads", "ending", {"status": "Active", "endDate": _today().isoformat()})
    customer_id = _customer()
    debt_id = _unpaid(customer_id, 45)
    refund_id = _put("ads", "refund", {"status": "Canceled", "refundType": "Full", "refundAmount": 300})
    audit(people["admin"]["id"], "unsettle", "receipts", debt_id, "Converted paid receipt funding to customer debt", {})
    _run(NOW + timedelta(minutes=1))
    with db_conn() as conn:
        audit_id = conn.execute(text("SELECT id FROM audit_logs WHERE action = 'unsettle' AND resource_id = :r"),
                                {"r": debt_id}).scalar()
    _AUDITS.append(audit_id)
    keys = {
        DELIVERY_STUCK: f"{receipt_id}|{accepted}", AD_ENDING: f"{ad_id}|{_today().isoformat()}",
        RECEIPT_OVERDUE: f"{customer_id}|{debt_id}", AD_REFUND_LARGE: f"{refund_id}|Full|300.00",
        RECEIPT_UNSETTLED: audit_id,
    }
    found = {}
    for kind, key in keys.items():
        row = _alert(kind, key)
        assert row is not None and row["kind"] == kind and not row["_hidden"], (kind, row)
        found[kind] = row
    return found


# ------------------------------------------------------------------ the rules

def test_a_stuck_delivery_raises_once_keeps_its_hours_fresh_and_resolves(people):
    receipt_id, accepted = _stuck_receipt(60, finalReceiptNo="A-1701")
    fresh_id, _ = _stuck_receipt(10)
    # An old row with a driver's NAME where the account id belongs: the name never travels.
    named_id, _ = _stuck_receipt(61, deliveryPersonId="Mahmoud")
    # Old formats: no acceptedDate (the row's created_at counts), and one that is not a date at all.
    undated_id = _put("receipts", "stuck", {"deliveryStatus": "In Progress"}, created_at=now_ms() - 100 * 3_600_000)
    odd_id = _put("receipts", "stuck", {"deliveryStatus": "In Progress", "acceptedDate": 20261210},
                  created_at=now_ms() - 90 * 3_600_000)
    padded_id = _put("receipts", "stuck", {"deliveryStatus": "Delivered", "acceptedDate": _iso(NOW - timedelta(hours=500))})

    _run()
    row = _alert(DELIVERY_STUCK, f"{receipt_id}|{accepted}")
    assert row["relatedType"] == "receipts" and row["relatedId"] == receipt_id
    assert row["details"] == {"receiptId": receipt_id, "hours": 60, "driverId": people["driver"]["id"], "receiptNo": "A-1701"}
    assert _alerts_about(named_id)[0]["details"] == {"receiptId": named_id, "hours": 61, "driverId": None}
    assert (row["rev"], row["resolvedAt"], row["acknowledgedAt"], row["channelSentAt"]) == (1, None, None, None)
    assert row["firstAt"] == row["lastAt"] == _iso(NOW)
    assert _alerts_about(fresh_id) == [] and _alerts_about(padded_id) == []
    assert len(_alerts_about(undated_id)) == 1 and _alerts_about(undated_id)[0]["details"]["driverId"] is None
    assert len(_alerts_about(odd_id)) == 1

    # Seen again: the same alert, never a second one; an hour count that moved is refreshed
    # without moving the version a person holds.
    _run(NOW + timedelta(minutes=20))
    assert _alerts_about(receipt_id)[0]["lastAt"] == _iso(NOW)  # nothing changed: nothing written
    _run(NOW + timedelta(hours=2))
    rows = _alerts_about(receipt_id)
    assert len(rows) == 1 and rows[0]["details"]["hours"] == 62 and rows[0]["rev"] == 1
    assert rows[0]["firstAt"] == _iso(NOW) and rows[0]["lastAt"] == _iso(NOW + timedelta(hours=2))

    # Delivered: the job resolves it. In Progress again in the same episode: open again.
    _change("receipts", receipt_id, deliveryStatus="Delivered")
    _run(NOW + timedelta(hours=3))
    row = _alert(DELIVERY_STUCK, f"{receipt_id}|{accepted}")
    assert row["resolvedAt"] == _iso(NOW + timedelta(hours=3)) and row["rev"] == 2
    _change("receipts", receipt_id, deliveryStatus="In Progress")
    _run(NOW + timedelta(hours=4))
    row = _alert(DELIVERY_STUCK, f"{receipt_id}|{accepted}")
    assert row["resolvedAt"] is None and row["rev"] == 3 and row["details"]["hours"] == 64

    # Handed to a driver again much later: a new episode, a new alert.
    again = _iso(NOW - timedelta(hours=50))
    _change("receipts", receipt_id, acceptedDate=again)
    _run(NOW + timedelta(hours=5))
    assert _alert(DELIVERY_STUCK, f"{receipt_id}|{accepted}")["resolvedAt"] is not None
    assert _alert(DELIVERY_STUCK, f"{receipt_id}|{again}")["resolvedAt"] is None
    assert len(_alerts_about(receipt_id)) == 2


def test_an_ending_ad_follows_the_reconciliation_end_day(people):
    today = _today()
    day = lambda offset: (today + timedelta(days=offset)).isoformat()  # noqa: E731
    ends_today = _put("ads", "end", {"status": "Active", "endDate": day(0), "customerName": SECRET_NAME})
    ends_tomorrow = _put("ads", "end", {"status": "Active", "endDate": f"{day(1)}T00:00:00.000Z"})
    no_status = _put("ads", "end", {"endDate": day(1)})  # an old row: no status means Active
    in_three = _put("ads", "end", {"status": "Active", "endDate": day(3)})
    # 22:30 UTC is already the next day in Tripoli: a real timestamp falls on the business day.
    late = _put("ads", "end", {"status": "Active", "endDate": f"{(NOW.date() - timedelta(days=1)).isoformat()}T22:30:00Z"})
    late_day = datetime.fromisoformat(f"{(NOW.date() - timedelta(days=1)).isoformat()}T22:30:00+00:00").astimezone(
        operations._business_zone()).date()
    meta_with_end = _put("ads", "end", {"status": "Active", "endDate": day(0), "metaAdId": "123", "metaEffectiveStatus": "ACTIVE",
                                        "metaEndTime": f"{day(0)}T20:00:00+0000"})
    skipped = [
        _put("ads", "skip", {"status": "Active", "endDate": day(-1)}),
        _put("ads", "skip", {"status": "Paused", "endDate": day(0)}),
        _put("ads", "skip", {"status": "Stopped", "endDate": day(1)}),
        _put("ads", "skip", {"status": 7, "endDate": day(0)}),
        # Meta still delivers it and gave no end time: the stored end is only the import day.
        _put("ads", "skip", {"status": "Active", "endDate": day(0), "metaAdId": "124", "metaEffectiveStatus": "active"}),
        _put("ads", "skip", {"status": "Active", "endDate": day(0), "metaImportState": "needs_completion"}),
        _put("ads", "skip", {"status": "Active", "endDate": day(0), "recordType": "receipt"}),
        _put("ads", "skip", {"status": "Active", "endDate": "soon"}),
        _put("ads", "skip", {"status": "Active", "endDate": 1765400000000}),
        _put("ads", "skip", {"status": "Active", "endDate": "2026-02-31"}),
        _put("ads", "skip", {"status": "Active"}),
        _put("ads", "skip", {"status": "Active", "endDate": None}),
    ]
    _put("ads", "skip", {}, raw="[1, 2, 3]")  # valid JSON that is not a record

    _run()
    row = _alert(AD_ENDING, f"{ends_today}|{day(0)}")
    assert row["details"] == {"adId": ends_today, "endDate": day(0), "daysLeft": 0} and row["relatedType"] == "ads"
    assert _alert(AD_ENDING, f"{ends_tomorrow}|{day(1)}")["details"]["daysLeft"] == 1
    assert _alert(AD_ENDING, f"{no_status}|{day(1)}") is not None
    assert _alert(AD_ENDING, f"{meta_with_end}|{day(0)}") is not None
    expected_late = 0 <= (late_day - today).days <= 1
    assert (_alert(AD_ENDING, f"{late}|{late_day.isoformat()}") is not None) == expected_late
    assert _alerts_about(in_three) == []
    for ad_id in skipped:
        assert _alerts_about(ad_id) == [], ad_id

    # The window is a setting; the same ad is never raised twice.
    _save_settings(people["admin"], adEndingDays=3)
    _run(NOW + timedelta(minutes=5))
    _run(NOW + timedelta(minutes=10))
    assert [a["details"]["daysLeft"] for a in _alerts_about(in_three)] == [3]
    assert len(_alerts_about(ends_today)) == 1

    # A top-up moved the end: the old episode is resolved, the new end is its own alert later.
    _change("ads", ends_today, endDate=day(9))
    _run(NOW + timedelta(minutes=15))
    assert _alert(AD_ENDING, f"{ends_today}|{day(0)}")["resolvedAt"] is not None
    assert _alert(AD_ENDING, f"{ends_today}|{day(9)}") is None
    # Two days on, an ad that ended is no longer "ending"; the count of days is kept fresh.
    _run(NOW + timedelta(days=2))
    assert _alert(AD_ENDING, f"{ends_tomorrow}|{day(1)}")["resolvedAt"] is not None
    assert _alert(AD_ENDING, f"{in_three}|{day(3)}")["details"]["daysLeft"] == 1


def test_an_old_unpaid_receipt_is_one_alert_per_customer(people):
    customer = _customer()
    oldest = _unpaid(customer, 45, finalReceiptNo="B-0045")
    _unpaid(customer, 10)
    _unpaid(customer, 90, status="Paid", isPaid=True)
    _unpaid(customer, 100, status="Canceled")
    _unpaid(customer, 200, receiptType="TRANSFER_IN")
    _unpaid(customer, 300, deliveryStatus="Canceled")
    recent_only = _customer()
    _unpaid(recent_only, 10)
    gone = _customer()
    _unpaid(gone, 60)
    _soft_delete("customers", gone)
    # Old formats: isPaid alone decides; no payment field at all is unknown, never a debt.
    legacy = _customer()
    legacy_receipt = _put("receipts", "debt", {"customerId": legacy, "isPaid": False},
                          created_at=now_ms() - 50 * 86_400_000)
    unknown = _customer()
    _put("receipts", "debt", {"customerId": unknown}, created_at=now_ms() - 50 * 86_400_000)
    _put("receipts", "debt", {"status": "Not Paid", "isPaid": False}, created_at=now_ms() - 50 * 86_400_000)
    named = _unpaid(SECRET_NAME, 70)  # a name where an id belongs: never copied into an alert
    _unpaid(["x"], 70)

    _run()
    row = _alert(RECEIPT_OVERDUE, f"{customer}|{oldest}")
    assert row["relatedType"] == "customers" and row["relatedId"] == customer
    assert row["details"] == {"customerId": customer, "receiptId": oldest, "days": 45, "unpaidCount": 2, "receiptNo": "B-0045"}
    assert len(_alerts_about(customer)) == 1
    assert _alerts_about(recent_only) == [] and _alerts_about(gone) == [] and _alerts_about(unknown) == []
    assert _alert(RECEIPT_OVERDUE, f"{legacy}|{legacy_receipt}")["details"]["days"] == 50
    assert _alerts_about(SECRET_NAME) == [] and _alerts_about(named) == []

    # Not twice; the day count follows the calendar.
    _run(NOW + timedelta(days=1))
    assert [a["details"]["days"] for a in _alerts_about(customer)] == [46]
    # The threshold is a setting.
    _save_settings(people["admin"], receiptOverdueDays=60)
    _run(NOW + timedelta(days=1, minutes=5))
    assert _alert(RECEIPT_OVERDUE, f"{customer}|{oldest}")["resolvedAt"] is not None
    _save_settings(people["admin"], receiptOverdueDays=30)
    _run(NOW + timedelta(days=1, minutes=10))
    assert _alert(RECEIPT_OVERDUE, f"{customer}|{oldest}")["resolvedAt"] is None
    # Paid: resolved, and the customer's next receipt is not old enough to take its place.
    _change("receipts", oldest, status="Paid", isPaid=True)
    _run(NOW + timedelta(days=1, minutes=15))
    assert _alert(RECEIPT_OVERDUE, f"{customer}|{oldest}")["resolvedAt"] is not None
    assert len(_alerts_about(customer)) == 1


def test_a_large_refund_is_told_once_and_old_refunds_never(people):
    old = _put("ads", "refund", {"status": "Canceled", "refundType": "Full", "refundAmount": 900})
    _run()
    marker = _alert(AD_REFUND_LARGE, f"{old}|Full|900.00")
    assert marker is not None and marker["_hidden"] is True  # remembered, never shown
    assert _state()["refundsMarkedAt"] and _alerts_about(old) == []
    # A sync or a backfill rewrites the old ad: still history.
    _change("ads", old, metaSyncedAt=_iso(NOW))
    _run(NOW + timedelta(minutes=1))
    assert _alerts_about(old) == []

    new = _put("ads", "refund", {"status": "Canceled", "refundType": "Partial", "refundAmount": 150.5, "customerName": SECRET_NAME})
    text_amount = _put("ads", "refund", {"status": "Canceled", "refundType": "full", "refundAmount": "250"})
    quiet = [
        _put("ads", "refund", {"status": "Canceled", "refundType": "Partial", "refundAmount": 99.99}),
        _put("ads", "refund", {"status": "Active", "refundType": "None", "refundAmount": 500}),
        _put("ads", "refund", {"status": "Canceled", "refundType": "Full"}),
        _put("ads", "refund", {"status": "Canceled", "refundType": "Full", "refundAmount": "a lot"}),
        _put("ads", "refund", {"status": "Canceled", "refundType": "Full", "refundAmount": True}),
        _put("ads", "refund", {"status": "Canceled", "refundType": "Full", "refundAmount": -400}),
        _put("ads", "refund", {"status": "Canceled", "refundType": ["Full"], "refundAmount": 400}),
    ]
    _run(NOW + timedelta(minutes=2))
    row = _alert(AD_REFUND_LARGE, f"{new}|Partial|150.50")
    assert row["details"] == {"adId": new, "refundAmountUSD": 150.5, "refundType": "Partial"} and row["relatedId"] == new
    assert _alert(AD_REFUND_LARGE, f"{text_amount}|Full|250.00")["details"]["refundType"] == "Full"
    for ad_id in quiet:
        assert _alerts_about(ad_id) == [], ad_id
    # Seen again (the overlap re-reads it), rewritten, acknowledged: never a second alert.
    _run(NOW + timedelta(minutes=3))
    _change("ads", new, lastUpdated=_iso(NOW))
    _run(NOW + timedelta(minutes=4))
    assert len(_alerts_about(new)) == 1 and _alerts_about(new)[0]["resolvedAt"] is None
    # A different refund on the same ad is a new episode.
    _change("ads", new, refundAmount=320)
    _run(NOW + timedelta(minutes=5))
    assert sorted(a["details"]["refundAmountUSD"] for a in _alerts_about(new)) == [150.5, 320.0]
    # The threshold is a setting.
    small = _put("ads", "refund", {"status": "Canceled", "refundType": "Partial", "refundAmount": 20})
    _save_settings(people["admin"], refundLargeUSD=10)
    _run(NOW + timedelta(minutes=6))
    assert len(_alerts_about(small)) == 1
    # A refund is judged once, when it is first seen: the one that was too small then stays quiet
    # now that the threshold is lower, even when its ad is rewritten.
    _change("ads", quiet[0], lastUpdated=_iso(NOW))
    _run(NOW + timedelta(minutes=7))
    assert _alerts_about(quiet[0]) == []


def test_an_unsettle_is_told_once_and_only_after_the_first_check(people):
    admin = people["admin"]
    receipt = _put("receipts", "unsettled", {"status": "Not Paid", "serialNumber": "C-77", "customerName": SECRET_NAME})
    audit(admin["id"], "unsettle", "receipts", receipt, "Converted paid receipt funding to customer debt", {})
    _run()
    assert _alerts_about(receipt) == []  # before the first check: history

    time.sleep(0.002)
    audit(admin["id"], "unsettle", "receipts", receipt, "Converted paid receipt funding to customer debt", {})
    audit(admin["id"], "settle", "receipts", receipt, "Another action", {})
    audit(admin["id"], "unsettle", "ads", receipt, "Another record type", {})
    with db_conn() as conn:
        ids = [row[0] for row in conn.execute(
            text("SELECT id FROM audit_logs WHERE resource_id = :r ORDER BY ts, id"), {"r": receipt}).all()]
        newest = conn.execute(
            text("SELECT id FROM audit_logs WHERE resource_id = :r AND action = 'unsettle' AND resource_type = 'receipts' "
                 "ORDER BY ts DESC, id DESC LIMIT 1"), {"r": receipt}).scalar()
    _AUDITS.extend(ids)
    _run(NOW + timedelta(minutes=1))
    _run(NOW + timedelta(minutes=2))
    rows = _alerts_about(receipt)
    assert len(rows) == 1 and rows[0]["id"] == alert_id(RECEIPT_UNSETTLED, newest)
    assert rows[0]["kind"] == RECEIPT_UNSETTLED and rows[0]["relatedType"] == "receipts"
    assert rows[0]["details"] == {"receiptId": receipt, "byUserId": admin["id"], "receiptNo": "C-77"}
    # An event is never resolved by the job.
    _run(NOW + timedelta(days=3))
    assert _alerts_about(receipt)[0]["resolvedAt"] is None


def test_no_name_phone_or_photo_reaches_an_alert_row_or_the_reader(people, monkeypatch):
    """The readers strip the photos in the database, and the rows keep ids and numbers only."""
    loaded: list[str] = []
    real = json_loads

    def watching(raw):
        loaded.append(raw if isinstance(raw, str) else "")
        return real(raw)

    monkeypatch.setattr(office_alerts, "json_loads", watching)
    monkeypatch.setattr(delivery_ops, "json_loads", watching)
    _one_of_each(people)
    assert loaded and not any(f"PHOTO{TAG}" in raw for raw in loaded)
    with db_conn() as conn:
        stored = " ".join(row[0] for row in conn.execute(
            text("SELECT data_json FROM entities WHERE type IN (:a, :s)"), {"a": ALERTS_COLLECTION, "s": STATE_COLLECTION}).all())
    for secret in (SECRET_NAME, SECRET_PHONE, SECRET_EMAIL, "Khadija", f"PHOTO{TAG}"):
        assert secret not in stored


def test_a_row_the_database_cannot_read_is_skipped_not_fatal(people, monkeypatch):
    customer = _customer()
    debt = _unpaid(customer, 45)
    broken = _put("receipts", "broken", {}, raw='{"status": "Not Paid", "customerId": ')
    one_by_one: list[str] = []
    real = office_alerts._scan_one
    monkeypatch.setattr(office_alerts, "_scan_one", lambda collection, lean, row_id: one_by_one.append(row_id) or real(collection, lean, row_id))
    try:
        result = _run()
        assert broken in one_by_one and debt in one_by_one  # its page was read again row by row
        assert result["failed"] == [] and len(_alerts_about(customer)) == 1
        assert _alert(RECEIPT_OVERDUE, f"{customer}|{debt}") is not None
        _change("receipts", debt, note="touched")
        _run(NOW + timedelta(minutes=1))  # the changed-rows read meets the same row again
        assert len(_alerts_about(customer)) == 1
    finally:
        with db_conn() as conn:  # no other module must meet this row
            conn.execute(text("DELETE FROM entities WHERE type = 'receipts' AND id = :i"), {"i": broken})


def test_a_failed_read_leaves_its_alerts_alone(people, monkeypatch, capsys):
    receipt_id, accepted = _stuck_receipt(60)
    _run()
    assert _alert(DELIVERY_STUCK, f"{receipt_id}|{accepted}")["resolvedAt"] is None

    def boom(conn, cutoff):
        raise RuntimeError(f"connection lost {SECRET_NAME}")

    monkeypatch.setattr(office_alerts, "find_stuck_deliveries", boom)
    result = run_office_alerts(NOW + timedelta(minutes=1), force=True)
    assert result["ran"] is True and result["failed"] == [DELIVERY_STUCK]
    assert _alert(DELIVERY_STUCK, f"{receipt_id}|{accepted}")["resolvedAt"] is None  # unknown is not "over"
    assert _state()["lastError"]["kind"] == DELIVERY_STUCK and _state()["lastError"]["error"] == "RuntimeError"
    out = capsys.readouterr().out
    assert "delivery_stuck check failed (RuntimeError)" in out and SECRET_NAME not in out
    monkeypatch.undo()
    _run(NOW + timedelta(minutes=2))
    assert _state()["lastError"] is None


def test_later_passes_read_only_the_rows_that_changed(people, monkeypatch):
    customer = _customer()
    debt = _unpaid(customer, 45)
    scans: list[tuple[str, int]] = []
    real = office_alerts._scan_rows

    def recording(collection, since_ms, *, live_only):
        scans.append((collection, since_ms))
        return real(collection, since_ms, live_only=live_only)

    monkeypatch.setattr(office_alerts, "_scan_rows", recording)
    _run()
    assert ("receipts", 0) in scans and ("ads", 0) in scans  # the first read of a process is the whole collection
    scans.clear()
    _change("receipts", debt, status="Paid", isPaid=True)
    other = _unpaid(customer, 40)
    _run(NOW + timedelta(minutes=1))
    assert scans and all(since > 0 for _collection, since in scans), scans
    assert _alert(RECEIPT_OVERDUE, f"{customer}|{debt}")["resolvedAt"] is not None
    assert _alert(RECEIPT_OVERDUE, f"{customer}|{other}")["details"]["unpaidCount"] == 1
    # A row removed without a trace (a restore) is noticed by the daily full read.
    scans.clear()
    with db_conn() as conn:
        conn.execute(text("DELETE FROM entities WHERE type = 'receipts' AND id = :i"), {"i": other})
    _run(NOW + timedelta(minutes=2))
    assert _alert(RECEIPT_OVERDUE, f"{customer}|{other}")["resolvedAt"] is None
    office_alerts._RECEIPTS_WATCH.full_at = time.monotonic() - office_alerts.FULL_RESCAN_SECONDS - 1
    _run(NOW + timedelta(minutes=3))
    assert ("receipts", 0) in scans
    assert _alert(RECEIPT_OVERDUE, f"{customer}|{other}")["resolvedAt"] is not None


# ------------------------------------------------------------------ the schedule and the claim

def test_the_job_never_runs_by_itself_under_pytest_and_follows_its_schedule(people):
    assert run_office_alerts() == {"ran": False, "why": "pytest"}
    assert _state() == {}
    assert run_office_alerts(NOW)["ran"] is True  # the first check
    assert _state()["lastCheckAt"] == int(NOW.timestamp() * 1000) and _state()["claim"] is None
    assert run_office_alerts(NOW + timedelta(minutes=14)) == {"ran": False, "why": "not_due"}
    assert run_office_alerts(NOW + timedelta(minutes=15))["ran"] is True
    _save_settings(people["admin"], checkEveryMinutes=60)
    assert run_office_alerts(NOW + timedelta(minutes=45)) == {"ran": False, "why": "not_due"}
    assert run_office_alerts(NOW + timedelta(minutes=75))["ran"] is True
    # A clock that moved back does not park the job for ever.
    assert run_office_alerts(NOW - timedelta(days=2))["ran"] is True
    # Switched off: only the Admin's own "Check now" still runs.
    _save_settings(people["admin"], enabled=False)
    assert run_office_alerts(NOW + timedelta(days=1)) == {"ran": False, "why": "disabled"}
    assert run_office_alerts(NOW + timedelta(days=1), force=True)["ran"] is True


def test_only_one_process_claims_a_pass(people):
    """Two processes are two callers of the claim: the state row lets one through."""
    barrier = threading.Barrier(2)
    tokens: list[tuple] = []

    def claim():
        barrier.wait(timeout=5)
        tokens.append(office_alerts._claim(NOW, False))

    threads = [threading.Thread(target=claim) for _ in range(2)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(timeout=10)
    won = [item for item in tokens if item[0]]
    lost = [item for item in tokens if not item[0]]
    assert len(won) == 1 and len(lost) == 1 and lost[0][2] == "busy", tokens
    assert _state()["claim"]["token"] == won[0][0]
    # While it is held nobody else runs, not even "Check now"; a dead pass frees it after the lease.
    assert run_office_alerts(NOW + timedelta(minutes=1), force=True) == {"ran": False, "why": "busy"}
    assert office_alerts._claim(NOW + timedelta(minutes=9), True)[0] is None
    late = office_alerts._claim(NOW + timedelta(minutes=11), True)
    assert late[0] and late[0] != won[0][0]
    # The first holder finishing late must not drop the newer claim.
    office_alerts._release(won[0][0], {"lastCheckAt": 1})
    assert _state()["claim"]["token"] == late[0]
    office_alerts._release(late[0])
    assert _state()["claim"] is None
    # Inside one process a second pass does not even start.
    assert office_alerts._PASS_LOCK.acquire(blocking=False)
    try:
        assert run_office_alerts(NOW + timedelta(hours=5), force=True) == {"ran": False, "why": "busy"}
    finally:
        office_alerts._PASS_LOCK.release()


def test_the_worker_calls_the_job_guarded(monkeypatch, capsys):
    source = Path(operations.__file__).read_text(encoding="utf-8")
    loop = source[source.index("def _backup_worker"):source.index("def start_operations_worker")]
    assert loop.count("_check_office_alerts()") == 1
    assert loop.index("_check_office_alerts()") < loop.index("_worker_stop.wait(300)")
    calls = []
    monkeypatch.setattr(office_alerts, "run_office_alerts", lambda *a, **k: calls.append((a, k)))
    operations._check_office_alerts()
    assert calls == [((), {})]

    def boom(*args, **kwargs):
        raise ValueError(f"database away {SECRET_NAME}")

    monkeypatch.setattr(office_alerts, "run_office_alerts", boom)
    operations._check_office_alerts()  # never raises into the worker
    out = capsys.readouterr().out
    assert "[albayan] Office alerts check failed: ValueError" in out and SECRET_NAME not in out


# ------------------------------------------------------------------ the routes

def test_each_account_sees_only_its_kinds(people):
    alerts = _one_of_each(people)
    expected = {
        "admin": set(ALL_KINDS),
        "dispatcher": {DELIVERY_STUCK},
        "ads": {AD_ENDING},
        "collector": {RECEIPT_OVERDUE},
        "receipts_only": set(),  # receipts.view without customers.viewBalance
        "own_only": set(),
        "driver": set(),  # the Delivery role sees none, whatever it was granted
    }
    mine = {row["id"]: kind for kind, row in alerts.items()}
    for who, kinds in expected.items():
        user = people[who]
        body = _listed(user, status="all", limit=50)
        assert {row["kind"] for row in body["alerts"]} <= kinds, who
        assert {mine[row["id"]] for row in body["alerts"] if row["id"] in mine} == kinds, who
        open_rows = _listed(user, status="open", limit=50)["alerts"]
        assert {mine[row["id"]] for row in open_rows if row["id"] in mine} == kinds, who
        assert body["openCount"] == len(open_rows) >= len(kinds), who
        pulse = client.get("/api/office-alerts/pulse", cookies=user["cookies"])
        assert pulse.status_code == 200 and pulse.json() == {"openCount": body["openCount"]}, who
        if not kinds:
            assert body["openCount"] == 0 and body["alerts"] == []
            assert body["lastCheckAt"] is None and body["channelConfigured"] is False
        else:
            assert body["lastCheckAt"] == int((NOW + timedelta(minutes=1)).timestamp() * 1000)
        settings = client.get("/api/office-alerts/settings", cookies=user["cookies"])
        assert settings.status_code == (200 if kinds else 403), who
    # Acknowledging: an alert of a kind the account cannot see does not exist for it.
    for who in ("driver", "own_only", "receipts_only", "collector", "ads", "dispatcher", "admin"):
        for kind, row in alerts.items():
            before = next(a for a in _alerts_about(row["relatedId"]) if a["id"] == row["id"])
            response = _ack(people[who], row["id"], before["rev"])
            assert response.status_code == (200 if kind in expected[who] else 404), (who, kind, response.text)
            after = next(a for a in _alerts_about(row["relatedId"]) if a["id"] == row["id"])
            if kind not in expected[who]:
                assert after == before, (who, kind)
            elif not before["acknowledgedAt"]:
                assert after["acknowledgedBy"] == people[who]["id"] and after["rev"] == before["rev"] + 1
    assert client.get("/api/office-alerts/pulse", cookies=people["admin"]["cookies"]).json()["openCount"] == \
        _listed(people["admin"], limit=50)["openCount"]
    assert not ({row["id"] for row in _listed(people["admin"], limit=50)["alerts"]} & set(mine))
    client.cookies.clear()
    for path in ("/api/office-alerts", "/api/office-alerts/pulse", "/api/office-alerts/settings"):
        assert client.get(path).status_code == 401
    assert client.post("/api/office-alerts/check").status_code in (401, 403)
    assert client.post(f"/api/office-alerts/{alerts[AD_ENDING]['id']}/ack", json={"expectedVersion": 1}).status_code == 401


def test_the_list_pages_newest_first_and_open_means_not_acknowledged_not_resolved(people):
    admin = people["admin"]
    assert _listed(admin)["lastCheckAt"] is None  # never checked yet
    _run(NOW - timedelta(minutes=1))  # whatever the shared database already holds is older than this test's alerts
    ads = [_put("ads", "page", {"status": "Active", "endDate": _today().isoformat()}) for _ in range(5)]
    _run()
    mine = {alert_id(AD_ENDING, f"{ad_id}|{_today().isoformat()}") for ad_id in ads}
    body = _listed(admin, limit=50)
    assert set(body) == {"alerts", "nextBefore", "openCount", "channelConfigured", "lastCheckAt", "enabled"}
    assert body["enabled"] is True and body["channelConfigured"] is False
    assert body["lastCheckAt"] == int(NOW.timestamp() * 1000) and mine <= {row["id"] for row in body["alerts"]}
    row = next(row for row in body["alerts"] if row["id"] in mine)
    assert set(row) == {"id", "kind", "relatedType", "relatedId", "details", "firstAt", "lastAt", "resolvedAt",
                        "acknowledgedAt", "acknowledgedBy", "version"}
    assert row["version"] == 1 and row["resolvedAt"] is None and row["acknowledgedAt"] is None

    seen, cursor, pages = [], None, 0
    while True:
        page = _listed(admin, limit=2, **({"before": cursor} if cursor else {}))
        assert len(page["alerts"]) <= 2
        seen.extend(row["id"] for row in page["alerts"])
        cursor, pages = page["nextBefore"], pages + 1
        if cursor is None:
            break
    assert len(seen) == len(set(seen)) == body["openCount"] and mine <= set(seen) and pages >= 3
    with db_conn() as conn:
        stamps = {row[0]: (row[1], row[0]) for row in conn.execute(
            text("SELECT id, created_at FROM entities WHERE type = :t"), {"t": ALERTS_COLLECTION}).all()}
    assert [stamps[row_id] for row_id in seen] == sorted((stamps[row_id] for row_id in seen), reverse=True)

    first, second = sorted(mine)[:2]
    assert _ack(admin, first, 1).status_code == 200
    _change("ads", ads[0], status="Stopped")
    _run(NOW + timedelta(minutes=1))
    open_ids = {row["id"] for row in _listed(admin, limit=50)["alerts"]}
    all_rows = {row["id"]: row for row in _listed(admin, status="all", limit=50)["alerts"]}
    resolved = alert_id(AD_ENDING, f"{ads[0]}|{_today().isoformat()}")
    assert first not in open_ids and resolved not in open_ids and mine <= set(all_rows)
    assert all_rows[first]["acknowledgedBy"] == admin["id"] and all_rows[resolved]["resolvedAt"]
    assert _listed(admin, limit=50)["openCount"] == len(open_ids)
    assert second in open_ids or second == resolved

    for params in ({"limit": "0"}, {"limit": "51"}, {"limit": "x"}, {"limit": "١٠"}, {"status": "closed"},
                   {"before": "abc"}, {"before": "12:studio"}):
        response = client.get("/api/office-alerts", params=params, cookies=admin["cookies"])
        assert response.status_code == 400 and isinstance(response.json()["detail"], str), params


def test_acknowledging_needs_the_current_version_and_is_audited(people):
    admin, dispatcher = people["admin"], people["dispatcher"]
    receipt_id, accepted = _stuck_receipt(60)
    _run()
    row_id = alert_id(DELIVERY_STUCK, f"{receipt_id}|{accepted}")

    assert _ack(dispatcher, row_id, 1, headers={"Origin": "https://evil.example"}).status_code == 403
    assert _ack(dispatcher, row_id, 2).status_code == 409
    for bad in (None, "1", 1.5, -1, True):
        response = _ack(dispatcher, row_id, bad)
        assert response.status_code == 400 and "expectedVersion" in response.json()["detail"], bad
    assert client.post(f"/api/office-alerts/{row_id}/ack", cookies=dispatcher["cookies"]).status_code == 400
    assert _ack(dispatcher, "oal_" + "0" * 40, 1).status_code == 404
    assert _ack(dispatcher, "studio-alert", 1).status_code == 404
    assert _alert(DELIVERY_STUCK, f"{receipt_id}|{accepted}")["acknowledgedAt"] is None

    # The job refreshing the hour count in between does not turn the click into "it changed".
    _run(NOW + timedelta(hours=2))
    done = _ack(dispatcher, row_id, 1)
    assert done.status_code == 200, done.text
    alert = done.json()["alert"]
    assert alert["id"] == row_id and alert["version"] == 2 and alert["acknowledgedBy"] == dispatcher["id"]
    assert alert["acknowledgedAt"] and alert["details"]["hours"] == 62
    assert _ack(admin, row_id, 1).status_code == 409  # someone else got there first
    again = _ack(admin, row_id, 2)
    assert again.status_code == 200 and again.json()["alert"]["acknowledgedBy"] == dispatcher["id"]
    with db_conn() as conn:
        audits = conn.execute(
            text("SELECT user_id, action, resource_type, message, metadata_json FROM audit_logs WHERE resource_id = :r"),
            {"r": row_id}).mappings().all()
    assert len(audits) == 1 and audits[0]["user_id"] == dispatcher["id"] and audits[0]["action"] == "alert_ack"
    assert audits[0]["resource_type"] == ALERTS_COLLECTION and SECRET_NAME not in audits[0]["metadata_json"]
    assert row_id not in {row["id"] for row in _listed(dispatcher, limit=50)["alerts"]}
    # Still stuck: the job keeps the acknowledged alert as it is, and resolves it when it is over.
    _run(NOW + timedelta(hours=3))
    row = _alert(DELIVERY_STUCK, f"{receipt_id}|{accepted}")
    assert row["acknowledgedAt"] and row["resolvedAt"] is None and row["rev"] == 2
    _change("receipts", receipt_id, deliveryStatus="Delivered")
    _run(NOW + timedelta(hours=4))
    assert _alert(DELIVERY_STUCK, f"{receipt_id}|{accepted}")["resolvedAt"] is not None


def test_settings_are_validated_versioned_and_admin_only(people):
    admin, dispatcher = people["admin"], people["dispatcher"]
    first = client.get("/api/office-alerts/settings", cookies=dispatcher["cookies"])
    assert first.status_code == 200
    assert first.json() == {
        "settings": {"enabled": True, "sendToChannel": False, "deliveryStuckHours": 48, "adEndingDays": 1,
                     "receiptOverdueDays": 30, "checkEveryMinutes": 15, "refundLargeUSD": 100,
                     "kinds": {kind: True for kind in ALL_KINDS}},
        "version": 0, "channelConfigured": False,
    }

    def put(body, user=admin, **kwargs):
        return client.put("/api/office-alerts/settings", json=body, cookies=user["cookies"], **kwargs)

    assert put({"settings": {"enabled": False}, "expectedVersion": 0}, dispatcher).status_code == 403
    assert put({"settings": {"enabled": False}, "expectedVersion": 0}, headers={"Origin": "https://evil.example"}).status_code == 403
    bad = [
        {"deliveryStuckHours": 0}, {"deliveryStuckHours": 721}, {"deliveryStuckHours": "48"}, {"deliveryStuckHours": 1.5},
        {"deliveryStuckHours": True}, {"deliveryStuckHours": None}, {"adEndingDays": -1}, {"adEndingDays": 15},
        {"receiptOverdueDays": 0}, {"receiptOverdueDays": 366}, {"refundLargeUSD": 0.5}, {"refundLargeUSD": 100001},
        {"refundLargeUSD": "100"}, {"checkEveryMinutes": 4}, {"checkEveryMinutes": 1441}, {"enabled": "yes"},
        {"sendToChannel": 1}, {"kinds": []}, {"kinds": {"delivery_stuck": "on"}}, {"kinds": {"made_up": True}},
        {"adBudgetLowPercent": 10}, {"webhookUrl": "https://example.test"}, {"checkEveryMinutes": 10 ** 400},
    ]
    for settings in bad:
        response = put({"settings": settings, "expectedVersion": 0})
        assert response.status_code == 400 and isinstance(response.json()["detail"], str), (settings, response.text)
    for body in (None, [], {"settings": [], "expectedVersion": 0}, {"settings": {}}, {"settings": {}, "expectedVersion": "0"}):
        assert put(body).status_code == 400, body
    assert _state() == {}  # nothing was written by any refusal

    saved = put({"settings": {"deliveryStuckHours": 24, "refundLargeUSD": 250.5, "sendToChannel": True,
                              "kinds": {AD_ENDING: False}}, "expectedVersion": 0})
    assert saved.status_code == 200, saved.text
    body = saved.json()
    assert body["version"] == 1 and body["settings"]["deliveryStuckHours"] == 24 and body["settings"]["refundLargeUSD"] == 250.5
    assert body["settings"]["sendToChannel"] is True and body["settings"]["adEndingDays"] == 1  # untouched fields stay
    assert body["settings"]["kinds"] == {**{kind: True for kind in ALL_KINDS}, AD_ENDING: False}
    assert put({"settings": {"enabled": False}, "expectedVersion": 0}).status_code == 409
    # The job writes the same row at every check; that is not a change of the settings.
    _run()
    _run(NOW + timedelta(minutes=1))
    assert client.get("/api/office-alerts/settings", cookies=admin["cookies"]).json()["version"] == 1
    assert put({"settings": {"deliveryStuckHours": 48.0}, "expectedVersion": 1}).json()["version"] == 2
    assert _state()["settings"]["deliveryStuckHours"] == 48 and _state()["lastCheckAt"]
    with db_conn() as conn:
        audits = conn.execute(
            text("SELECT user_id, action, metadata_json FROM audit_logs WHERE resource_type = :t AND resource_id = :i ORDER BY ts, id"),
            {"t": STATE_COLLECTION, "i": STATE_ID}).mappings().all()
    assert len(audits) >= 2 and audits[-1]["user_id"] == admin["id"]
    assert json.loads(audits[-1]["metadata_json"])["changed"] == {"deliveryStuckHours": [24, 48]}
    # A stored value that is no longer usable reads as its default; it never breaks the job.
    with db_conn() as conn:
        conn.execute(text("UPDATE entities SET data_json = :d WHERE type = :t AND id = :i"),
                     {"d": json_dumps({**_state(), "settings": {"deliveryStuckHours": "soon", "kinds": "all", "enabled": 1}}),
                      "t": STATE_COLLECTION, "i": STATE_ID})
    assert client.get("/api/office-alerts/settings", cookies=admin["cookies"]).json()["settings"]["deliveryStuckHours"] == 48
    _run(NOW + timedelta(minutes=2))


def test_a_kind_switched_off_is_resolved_hidden_and_not_raised(people):
    admin = people["admin"]
    alerts = _one_of_each(people)
    before = _listed(admin, limit=50)["openCount"]
    _save_settings(admin, kinds={DELIVERY_STUCK: False, RECEIPT_UNSETTLED: False, AD_REFUND_LARGE: False})
    # At once: not waiting for anyone any more (the next check also resolves the state kind).
    open_now = _listed(admin, limit=50)
    assert {row["kind"] for row in open_now["alerts"]}.isdisjoint({DELIVERY_STUCK, RECEIPT_UNSETTLED})
    assert {row["kind"] for row in open_now["alerts"]}.isdisjoint({AD_REFUND_LARGE})
    assert open_now["openCount"] <= before - 3
    assert client.get("/api/office-alerts/pulse", cookies=people["dispatcher"]["cookies"]).json() == {"openCount": 0}
    later, _ = _stuck_receipt(70)
    receipt = _put("receipts", "unsettled", {"status": "Not Paid"})
    audit(admin["id"], "unsettle", "receipts", receipt, "Converted paid receipt funding to customer debt", {})
    refunded = _put("ads", "refund", {"status": "Canceled", "refundType": "Full", "refundAmount": 800})
    _run(NOW + timedelta(minutes=5))
    with db_conn() as conn:
        _AUDITS.extend(row[0] for row in conn.execute(text("SELECT id FROM audit_logs WHERE resource_id = :r"), {"r": receipt}).all())
    assert _alerts_about(later) == [] and _alerts_about(receipt) == [] and _alerts_about(refunded) == []
    stuck = alerts[DELIVERY_STUCK]
    assert _alerts_about(stuck["relatedId"])[0]["resolvedAt"] is not None
    # Switched on again: what is still true comes back; what happened meanwhile is not told late.
    _save_settings(admin, kinds={DELIVERY_STUCK: True, RECEIPT_UNSETTLED: True, AD_REFUND_LARGE: True})
    _change("ads", refunded, lastUpdated=_iso(NOW))
    _run(NOW + timedelta(minutes=10))
    assert _alerts_about(stuck["relatedId"])[0]["resolvedAt"] is None and len(_alerts_about(later)) == 1
    assert _alerts_about(receipt) == [] and _alerts_about(refunded) == []
    # The event alerts raised before the switch are still there, as they were.
    assert _alerts_about(alerts[AD_REFUND_LARGE]["relatedId"])[0]["resolvedAt"] is None


def test_check_now_is_for_the_admin_once_a_minute(people):
    admin = people["admin"]
    receipt_id, _accepted = _stuck_receipt(60)
    assert client.post("/api/office-alerts/check", cookies=people["dispatcher"]["cookies"]).status_code == 403
    assert client.post("/api/office-alerts/check", cookies=admin["cookies"],
                       headers={"Origin": "https://evil.example"}).status_code == 403
    assert _state() == {}
    done = client.post("/api/office-alerts/check", cookies=admin["cookies"])
    assert done.status_code == 200, done.text
    body = done.json()
    assert set(body) == {"raised", "resolved", "openCount"} and body["raised"] >= 1 and body["resolved"] == 0
    assert body["openCount"] == _listed(admin, limit=50)["openCount"] >= 1 and len(_alerts_about(receipt_id)) == 1
    again = client.post("/api/office-alerts/check", cookies=admin["cookies"])
    assert again.status_code == 429 and 1 <= int(again.headers["Retry-After"]) <= 60
    assert isinstance(again.json()["detail"], str)
    # Another check is running: answered at once, nothing run twice.
    reset_rate_limit(CHECK_RATE_KEY)
    token = office_alerts._claim(datetime.now(UTC), True)[0]
    busy = client.post("/api/office-alerts/check", cookies=admin["cookies"])
    assert busy.status_code == 200 and busy.json()["busy"] is True and busy.json()["raised"] == 0
    office_alerts._release(token)


def test_the_generic_collections_api_refuses_both_record_types(people):
    admin = people["admin"]["cookies"]
    assert {ALERTS_COLLECTION, STATE_COLLECTION} <= set(_NON_STORE_COLLECTIONS)
    _one_of_each(people)
    for collection, row_id in ((ALERTS_COLLECTION, "oal_" + "0" * 40), (STATE_COLLECTION, STATE_ID)):
        assert client.get(f"/api/collections/{collection}", cookies=admin).status_code == 404
        assert client.get(f"/api/collections/{collection}/{row_id}", cookies=admin).status_code == 404
        assert client.post(f"/api/collections/{collection}", json={"data": {"kind": "ad_ending"}}, cookies=admin).status_code == 404
        assert client.patch(f"/api/collections/{collection}/{row_id}", json={"data": {"acknowledgedAt": "x"}}, cookies=admin).status_code == 404
        assert client.delete(f"/api/collections/{collection}/{row_id}", cookies=admin).status_code == 404
    assert _state()["startedAt"]


# ------------------------------------------------------------------ the outbound message

def test_the_channel_is_silent_until_an_admin_switches_it_on(people, monkeypatch):
    calls = _recorder(monkeypatch)
    monkeypatch.setenv(WEBHOOK_ENV, WEBHOOK)
    alerts = _one_of_each(people)
    assert calls == [] and all(row["channelSentAt"] is None for row in alerts.values())
    assert _listed(people["admin"])["channelConfigured"] is True

    _save_settings(people["admin"], sendToChannel=True)
    result = _run(NOW + timedelta(minutes=2))
    assert len(calls) == 1 and result["channel"]["sent"] is True and result["channel"]["alerts"] >= 5
    call = calls[0]
    assert call["kind"] == f"office_alerts:{int((NOW + timedelta(minutes=2)).timestamp() * 1000)}"
    counts = call["details"]["counts"]
    assert all(counts[kind] >= 1 for kind in ALL_KINDS) and call["details"]["total"] == sum(counts.values())
    assert 1 <= len(call["details"]["references"]) <= 5 and call["line"].count("\n") == 2
    assert "Delivery stuck: " in call["line"] and "تنبيهات مكتب البيان" in call["line"]
    payload = json.dumps(call, ensure_ascii=False)
    for secret in (SECRET_NAME, "Khadija", SECRET_PHONE, SECRET_EMAIL, "@", f"PHOTO{TAG}"):
        assert secret not in payload
    stamped = _iso(NOW + timedelta(minutes=2))
    for kind, row in alerts.items():
        assert _alerts_about(row["relatedId"])[0]["channelSentAt"] == stamped, kind
        assert _alerts_about(row["relatedId"])[0]["rev"] == 1  # telling the channel is not a change for people

    # Nothing new: no message. One new alert: one message about that alert alone.
    _run(NOW + timedelta(minutes=3))
    assert len(calls) == 1
    receipt_id, _accepted = _stuck_receipt(80, now=NOW, tempReceiptNo="D-0915")
    _run(NOW + timedelta(minutes=4))
    assert len(calls) == 2 and calls[1]["details"]["counts"] == {DELIVERY_STUCK: 1}
    assert calls[1]["details"]["references"] == ["receipt D-0915"] and calls[1]["kind"] != calls[0]["kind"]
    assert _alerts_about(receipt_id)[0]["channelSentAt"] == _iso(NOW + timedelta(minutes=4))


def test_a_refused_message_stamps_nothing_and_is_sent_again(people, monkeypatch):
    _settle_what_is_there()
    monkeypatch.setenv(WEBHOOK_ENV, WEBHOOK)
    _save_settings(people["admin"], sendToChannel=True)
    refused = _recorder(monkeypatch, answer=False)
    # A phone number typed where the receipt number belongs is never a reference.
    receipt_id, _accepted = _stuck_receipt(60, tempReceiptNo=SECRET_PHONE)
    acknowledged, accepted = _stuck_receipt(61)
    _run(NOW + timedelta(seconds=30))
    assert _ack(people["admin"], alert_id(DELIVERY_STUCK, f"{acknowledged}|{accepted}"), 1).status_code == 200
    result = _run(NOW + timedelta(minutes=1))
    assert len(refused) == 2 and result["channel"]["sent"] is False
    assert _alerts_about(receipt_id)[0]["channelSentAt"] is None and "receiptNo" not in _alerts_about(receipt_id)[0]["details"]

    accepted_calls = _recorder(monkeypatch)
    _run(NOW + timedelta(minutes=2))
    assert len(accepted_calls) == 1 and accepted_calls[0]["details"]["references"] == [f"receipt {receipt_id}"]
    assert SECRET_PHONE not in json.dumps(accepted_calls[0])
    assert _alerts_about(receipt_id)[0]["channelSentAt"] == _iso(NOW + timedelta(minutes=2))
    assert _alerts_about(acknowledged)[0]["channelSentAt"] is None  # someone already has it: not announced

    # No webhook address: nothing is sent and nothing is stamped as sent.
    monkeypatch.delenv(WEBHOOK_ENV)
    later, _ = _stuck_receipt(62)
    result = _run(NOW + timedelta(minutes=3))
    assert len(accepted_calls) == 1 and result["channel"] == {"configured": False, "switchedOn": True, "alerts": 0, "sent": False}
    assert _alerts_about(later)[0]["channelSentAt"] is None
    # An alert older than a day is never announced late.
    monkeypatch.setenv(WEBHOOK_ENV, WEBHOOK)
    _run(NOW + timedelta(days=2))
    assert len(accepted_calls) == 1 and _alerts_about(later)[0]["channelSentAt"] is None


def test_a_request_never_waits_for_the_webhook(people, monkeypatch):
    _settle_what_is_there(datetime.now(UTC) - timedelta(minutes=1))
    monkeypatch.setenv(WEBHOOK_ENV, WEBHOOK)
    _save_settings(people["admin"], sendToChannel=True)
    receipt_id, _accepted = _stuck_receipt(60)
    gate = threading.Event()
    calls: list[str] = []

    def slow(kind, severity, message, details=None, line=None):
        calls.append(kind)
        gate.wait(timeout=10)
        return True

    monkeypatch.setattr(operations, "_send_alert", slow)
    started = time.monotonic()
    response = client.post("/api/office-alerts/check", cookies=people["admin"]["cookies"])
    assert response.status_code == 200 and time.monotonic() - started < 5
    # The pass keeps its claim until the message is out, so no second message can cover the same rows.
    assert _state()["claim"] is not None and _alerts_about(receipt_id)[0]["channelSentAt"] is None
    assert run_office_alerts(datetime.now(UTC) + timedelta(seconds=30), force=True) == {"ran": False, "why": "busy"}
    gate.set()
    deadline = time.monotonic() + 10
    while time.monotonic() < deadline and (_state().get("claim") is not None or not _alerts_about(receipt_id)[0]["channelSentAt"]):
        time.sleep(0.02)
    assert len(calls) == 1 and _state()["claim"] is None and _alerts_about(receipt_id)[0]["channelSentAt"]


# ------------------------------------------------------------------ the shared finder's route

def test_check_stuck_still_answers_as_before(people):
    """POST /api/deliveries/check-stuck shares its finder with the job; its answer did not change."""
    admin, dispatcher, driver = people["admin"], people["dispatcher"], people["driver"]
    accepted = _iso(datetime.now(UTC) - timedelta(hours=80))
    mine = _put("receipts", "route", {
        "deliveryStatus": "In Progress", "acceptedDate": accepted, "deliveryPersonId": driver["id"],
        "tempReceiptNo": "D-0042", "finalReceiptNo": "F-0042", "customerId": "cust-route", "amountLocal": 350.5,
        "amountUSD": 50, "photos": [PHOTO], "receiptImage": PHOTO,
    })
    other = _put("receipts", "route", {"deliveryStatus": " In Progress ", "deliveryPersonId": "someone-else"},
                 created_at=now_ms() - 200 * 3_600_000)
    recent = _put("receipts", "route", {"deliveryStatus": "In Progress",
                                        "acceptedDate": _iso(datetime.now(UTC) - timedelta(hours=30))})
    done = _put("receipts", "route", {"deliveryStatus": "Delivered", "acceptedDate": accepted})

    def check(user, **kwargs):
        response = client.post("/api/deliveries/check-stuck", cookies=user["cookies"], **kwargs)
        assert response.status_code == 200, response.text
        return response.json()

    body = check(admin, json={"hours_threshold": 72})
    assert body["ok"] is True and body["hours_threshold"] == 72 and body["stuck_count"] == len(body["stuck_deliveries"])
    rows = {row["id"]: row for row in body["stuck_deliveries"]}
    assert rows[mine] == {
        "id": mine, "tempReceiptNo": "D-0042", "finalReceiptNo": "F-0042", "deliveryPersonId": driver["id"],
        "acceptedDate": accepted, "hoursStuck": 80, "customerId": "cust-route", "amountLocal": 350.5, "amountUSD": 50,
    }
    assert rows[other]["acceptedDate"] is None and rows[other]["hoursStuck"] == 200
    assert recent not in rows and done not in rows
    assert recent in {row["id"] for row in check(admin, json={"hours_threshold": 24})["stuck_deliveries"]}
    assert check(admin)["hours_threshold"] == 72 and check(admin, params={"hours_threshold": 100})["hours_threshold"] == 100
    assert check(admin, json={"hours_threshold": 100000})["hours_threshold"] == 720
    # deliveries.assign alone: the operational list, without the customer and the money.
    lean = {row["id"]: row for row in check(dispatcher, json={"hours_threshold": 72})["stuck_deliveries"]}
    assert set(lean[mine]) == {"id", "tempReceiptNo", "finalReceiptNo", "deliveryPersonId", "acceptedDate", "hoursStuck"}
    # A driver sees only their own rows.
    own = {row["id"] for row in check(driver, json={"hours_threshold": 72})["stuck_deliveries"]}
    assert mine in own and other not in own
    assert client.post("/api/deliveries/check-stuck", cookies=people["ads"]["cookies"], json={}).status_code == 403
    assert client.post("/api/deliveries/check-stuck", cookies=admin["cookies"], json={},
                       headers={"Origin": "https://evil.example"}).status_code == 403
