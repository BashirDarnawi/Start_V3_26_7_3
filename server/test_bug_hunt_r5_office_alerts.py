"""Bug hunt round 5: office alerts (server/office_alerts.py).

* 104 / 123. ``receipt_overdue`` took a receipt the company covered in full for an old unpaid
  debt. The coverage route keeps such a receipt Not Paid by design (its customer share is 0), but
  the rule asked only the payment status and _receipt_still_tracks_debt. So the alert came 30 days
  after the receipt and never resolved, and once acknowledged it hid the customer's real overdue
  receipt behind it for good (the same episode key). Such a receipt is no longer a debt here, as
  the month close and the dashboard already read it. A partly covered receipt still is one, and a
  receipt coverage never touched is still decided by its status.
* 105. The full read (a process's first, then once a day) stops after the first full page past
  its start, and its facts REPLACED the old ones. A row edited while it ran, before the read
  reached it, moved behind that page and lost its fact for one pass: its alert was resolved and a
  false one raised in its place (and sent to the channel), both turned round at the next pass.
  The full read now reads the rows changed since it began before its facts replace the old ones.
* 106. ``GET /api/office-alerts?limit=`` with 4301 or more digits was a 500: int() refuses that
  many digits (ValueError). The limit's length is bounded first, so it is a 400 like any bad limit.

Records are seeded with raw SQL, with ids unique to this run, and removed after each test; the
alert rows and the state row are wiped as server/test_office_alerts.py does. Nothing reaches a
webhook. The database may hold other modules' rows: the assertions look only at the rows seeded here.
Run: python -m pytest server/test_bug_hunt_r5_office_alerts.py -q
"""

import os
import secrets
import sys
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent.parent))
os.environ.setdefault("DATABASE_URL", "sqlite+pysqlite:///:memory:")
os.environ.setdefault("ALBAYAN_META_BACKGROUND_SYNC", "false")

import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient
from sqlalchemy import text

from server import office_alerts
from server.db import db_conn, init_db, json_dumps, json_loads, now_ms
from server.main import app
from server.office_alerts import (
    ALERTS_COLLECTION,
    CHECK_RATE_KEY,
    RECEIPT_OVERDUE,
    STATE_COLLECTION,
    WEBHOOK_ENV,
    alert_id,
    run_office_alerts,
)
from server.rate_limiter import reset_rate_limit
from server.security import PBKDF2_ITERATIONS_DEFAULT, hash_password, new_id

UTC = timezone.utc
TAG = secrets.token_hex(4)
NOW = datetime.now(UTC).replace(microsecond=0)
PASSWORD = "OfficeAlertsR5Password1!"
# A server error is answered (as the browser would see it), not raised into the test.
client = TestClient(app, headers={"Origin": "http://testserver"}, client=("192.0.2.205", 50000),
                    raise_server_exceptions=False)
_ROWS: list[tuple[str, str]] = []
_counter = [0]


def _iso(moment: datetime) -> str:
    return moment.astimezone(UTC).isoformat().replace("+00:00", "Z")


def _put(row_type: str, label: str, data: dict) -> str:
    _counter[0] += 1
    row_id = f"oa5-{label}-{TAG}-{_counter[0]}"
    stamp = now_ms()
    with db_conn() as conn:
        conn.execute(
            text("INSERT INTO entities (type,id,data_json,deleted,created_at,created_by,last_modified) "
                 "VALUES (:t,:i,:d,false,:s,NULL,:s)"),
            {"t": row_type, "i": row_id, "d": json_dumps(data), "s": stamp},
        )
    _ROWS.append((row_type, row_id))
    return row_id


def _change(row_type: str, row_id: str, **fields) -> None:
    """Rewrite a row the way every writer does: new data, a new last_modified."""
    with db_conn() as conn:
        row = conn.execute(text("SELECT data_json, last_modified FROM entities WHERE type = :t AND id = :i"),
                           {"t": row_type, "i": row_id}).mappings().first()
        conn.execute(text("UPDATE entities SET data_json = :d, last_modified = :m WHERE type = :t AND id = :i"),
                     {"d": json_dumps({**json_loads(row["data_json"]), **fields}),
                      "m": max(now_ms(), int(row["last_modified"]) + 1), "t": row_type, "i": row_id})


def _customer() -> str:
    return _put("customers", "cust", {"name": f"Customer {TAG}"})


def _unpaid(customer_id: str, days: float, **extra) -> str:
    data = {"customerId": customer_id, "status": "Not Paid", "isPaid": False,
            "createdAt": _iso(NOW - timedelta(days=days)), "amountUSD": 40, **extra}
    return _put("receipts", "debt", data)


def _overdue(key: str) -> dict | None:
    """The receipt_overdue alert of one episode (customer id|receipt id), or None."""
    with db_conn() as conn:
        raw = conn.execute(text("SELECT data_json FROM entities WHERE type = :t AND id = :i AND deleted = false"),
                           {"t": ALERTS_COLLECTION, "i": alert_id(RECEIPT_OVERDUE, key)}).scalar()
    return None if raw is None else json_loads(raw)


def _alerts_about(related_id: str) -> list[dict]:
    with db_conn() as conn:
        rows = conn.execute(text("SELECT data_json FROM entities WHERE type = :t AND deleted = false"),
                            {"t": ALERTS_COLLECTION}).all()
    return [data for data in (json_loads(row[0]) for row in rows) if data.get("relatedId") == related_id]


def _run(now: datetime = NOW) -> dict:
    result = run_office_alerts(now, force=True)
    assert result["ran"] is True and result["failed"] == [], result
    return result


def _user(label: str, role: str, permissions: dict) -> dict:
    hashed = hash_password(PASSWORD, iterations=PBKDF2_ITERATIONS_DEFAULT)
    stamp = now_ms()
    user_id = new_id("oa5_user")
    email = f"office-alerts-r5-{label}-{TAG}@tests.albayanhub.com"
    with db_conn() as conn:
        conn.execute(
            text("INSERT INTO users (id,name,email,role,permissions_json,password_hash,password_salt,"
                 "password_algo,password_iterations,deleted,created_at,created_by,last_modified) "
                 "VALUES (:id,:name,:email,:role,:perm,:h,:s,:a,:i,false,:t,NULL,:t)"),
            {"id": user_id, "name": f"R5 {label}", "email": email, "role": role, "perm": json_dumps(permissions),
             "h": hashed.hash_hex, "s": hashed.salt_hex, "a": hashed.algo, "i": hashed.iterations, "t": stamp},
        )
    response = client.post("/api/auth/login", json={"email": email, "password": PASSWORD})
    assert response.status_code == 200, response.text
    cookies = {"albayan_session": response.cookies.get("albayan_session")}
    client.cookies.clear()
    return {"id": user_id, "cookies": cookies}


def _wipe() -> None:
    with db_conn() as conn:
        conn.execute(text("DELETE FROM entities WHERE type IN (:a, :s)"), {"a": ALERTS_COLLECTION, "s": STATE_COLLECTION})


@pytest.fixture(autouse=True)
def _fresh(monkeypatch):
    """Every test starts as a first run: no state row, no alerts, nothing remembered in the process."""
    init_db()
    monkeypatch.delenv(WEBHOOK_ENV, raising=False)
    _wipe()
    office_alerts.reset_caches()
    reset_rate_limit(CHECK_RATE_KEY)
    yield
    office_alerts.reset_caches()
    _wipe()
    with db_conn() as conn:
        for row_type, row_id in _ROWS:
            conn.execute(text("DELETE FROM entities WHERE type = :t AND id = :i"), {"t": row_type, "i": row_id})
    _ROWS.clear()


# ------------------------------------------------------------------ 104 / 123

def test_a_receipt_the_company_covered_in_full_is_not_an_old_unpaid_receipt():
    customer = _customer()
    # What the coverage route leaves: the whole $40 absorbed, the receipt still Not Paid by design.
    covered = _unpaid(customer, 60, companyCoveredUSD=40, customerOutstandingUSD=0, lastCompanyCoverageId=f"cov-{TAG}")
    # An older Delivered (underpaid) receipt saved without debtAmountUSD: nothing derives its share,
    # so the stored summary is the record (the coverage route and the screens read it so).
    _unpaid(customer, 55, deliveryStatus="Delivered", paymentResult="UNDERPAID", amountUSD=25,
            companyCoveredUSD=15, customerOutstandingUSD=0)
    partly = _customer()  # the customer still owes $25 of it: still an old unpaid receipt
    part = _unpaid(partly, 50, companyCoveredUSD=15, customerOutstandingUSD=25)
    zero = _customer()  # never touched by coverage: a zero-value receipt (its debt on its ads) keeps the status rule
    zero_receipt = _unpaid(zero, 50, amountUSD=0)
    odd = _customer()  # coverage fields nothing can read (more covered than the receipt): unknown, the status decides
    odd_receipt = _unpaid(odd, 50, companyCoveredUSD=55)
    # Every delivery completion stores customerOutstandingUSD, coverage or not. An UNDERPAID one
    # ($25 of $40 collected) is still a debt; once the company covers the $15 short, it is not.
    short = _customer()
    short_receipt = _unpaid(short, 50, deliveryStatus="Delivered", paymentResult="UNDERPAID", amountUSD=25,
                            debtAmountUSD=40, customerOutstandingUSD=15)
    shut = _customer()
    _unpaid(shut, 50, deliveryStatus="Delivered", paymentResult="UNDERPAID", amountUSD=25, debtAmountUSD=40,
            companyCoveredUSD=15, customerOutstandingUSD=0)

    _run()
    assert _alerts_about(customer) == []  # before the fix: "unpaid for 60 days", for money the company paid
    assert _alerts_about(shut) == []
    assert _overdue(f"{partly}|{part}")["details"]["unpaidCount"] == 1
    assert _overdue(f"{zero}|{zero_receipt}") is not None and _overdue(f"{odd}|{odd_receipt}") is not None
    assert _overdue(f"{short}|{short_receipt}") is not None

    # The customer's real old debt raises its own alert. Before, it was folded into the covered
    # receipt's episode, so once that alert was acknowledged nothing was ever raised again.
    real = _unpaid(customer, 40)
    _run(NOW + timedelta(minutes=1))
    row = _overdue(f"{customer}|{real}")
    assert row is not None and row["resolvedAt"] is None
    assert row["details"]["receiptId"] == real and row["details"]["unpaidCount"] == 1
    assert len(_alerts_about(customer)) == 1

    # Covered in full later: the alert is over (before: it never resolved).
    _change("receipts", part, companyCoveredUSD=40, customerOutstandingUSD=0)
    _run(NOW + timedelta(minutes=2))
    assert _overdue(f"{partly}|{part}")["resolvedAt"] is not None

    # The coverage released: a debt again, and the customer's oldest one.
    _change("receipts", covered, companyCoveredUSD=0, customerOutstandingUSD=40)
    _run(NOW + timedelta(minutes=3))
    row = _overdue(f"{customer}|{covered}")
    assert row["resolvedAt"] is None and row["details"]["unpaidCount"] == 2
    assert _overdue(f"{customer}|{real}")["resolvedAt"] is not None


# ------------------------------------------------------------------ 105

def test_the_full_read_keeps_a_row_staff_changed_while_it_ran(monkeypatch):
    customer = _customer()
    oldest = _unpaid(customer, 60)
    second = _unpaid(customer, 45)
    others = [_put("receipts", "paid", {"status": "Paid", "isPaid": True, "amountUSD": 5}) for _ in range(2)]
    _run()
    assert _overdue(f"{customer}|{oldest}")["resolvedAt"] is None and _overdue(f"{customer}|{second}") is None

    # The daily full read, in pages of 2. Staff edit three receipts as it begins, before it reaches
    # them: each edit moves its row behind the page where the read stops.
    office_alerts._RECEIPTS_WATCH.full_at = time.monotonic() - office_alerts.FULL_RESCAN_SECONDS - 1
    monkeypatch.setattr(office_alerts, "SCAN_PAGE", 2)
    real_page = office_alerts._scan_page
    edited: list[str] = []

    def page_with_edits(collection, lean, after_modified, after_id, live_only):
        if collection == "receipts" and not edited:
            for row_id in (*others, oldest):
                time.sleep(0.003)  # each edit stamped after the read began and after the one before
                _change("receipts", row_id, note=f"edited {TAG}")
                edited.append(row_id)
        return real_page(collection, lean, after_modified, after_id, live_only)

    monkeypatch.setattr(office_alerts, "_scan_page", page_with_edits)
    _run(NOW + timedelta(minutes=1))
    assert edited == [*others, oldest]
    # Before the fix: the oldest receipt's alert was resolved for this pass and a false alert was
    # raised for the next receipt, both turned round at the next pass.
    assert _overdue(f"{customer}|{oldest}")["resolvedAt"] is None
    assert _overdue(f"{customer}|{second}") is None
    assert len(_alerts_about(customer)) == 1


# ------------------------------------------------------------------ 106

def test_a_limit_of_thousands_of_digits_is_a_400_not_a_500():
    for raw in ("1" * 4301, "0" * 4400 + "5", "9" * 10_000):
        with pytest.raises(HTTPException) as refused:  # before the fix: ValueError from int()
            office_alerts._parse_limit(raw)
        assert refused.value.status_code == 400
    admin = _user("admin", "Admin", {})
    nobody = _user("nobody", "Employee", {})  # sees no alert kind: the limit is read before that
    for user in (admin, nobody):
        response = client.get("/api/office-alerts", params={"limit": "1" * 4301}, cookies=user["cookies"])
        assert response.status_code == 400, response.text  # before: 500 "Internal error"
        assert response.json()["detail"] == "limit must be a whole number from 1 to 50"
    # Every ordinary value reads as before.
    assert [office_alerts._parse_limit(raw) for raw in (None, "", "1", " 7 ", "20", "50")] == [20, 20, 1, 7, 20, 50]
    for raw in ("0", "51", "x", "١٠", "²", "-1", "5.0"):
        with pytest.raises(HTTPException):
            office_alerts._parse_limit(raw)
    response = client.get("/api/office-alerts", params={"limit": "50"}, cookies=admin["cookies"])
    assert response.status_code == 200, response.text
