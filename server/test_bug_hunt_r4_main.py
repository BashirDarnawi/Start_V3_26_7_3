"""Bug hunt round 4, server/main.py.

1. Unsettle (paid receipt -> customer debt) refused an ad that owes ANOTHER receipt only when that
   debt was a ``dueAllocations`` row. An old ad that keeps its debt as the scalar mirror
   (``linkedDeliveryReceiptId`` + ``dueAmountToUseUSD``, no due row) slipped through and the
   conversion wrote over the mirror: the old debt was erased. It is refused now, as the row shape is.
2. A driver's completion kept the phone's ``deliveredAt`` (and ``collectionDate``): collected cash
   could be dated into any period, and Delivered is final. The server clock is written now.
3. A deliveries.* grant PATCH sent without ``expectedLastModified`` was checked on an unlocked
   read and then written with no version check: a cancel could overwrite a completion that
   committed in between. A request without a version is now pinned to the row the checks read.

Users are made here with unique emails; every record made here is soft-deleted at the end.
Run: python -m pytest server/test_bug_hunt_r4_main.py -q
"""

import hashlib
import os
import secrets
import sys
from datetime import datetime, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent.parent))
os.environ.setdefault("DATABASE_URL", "sqlite+pysqlite:///:memory:")

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import text

import server.main as main
from server.db import db_conn, init_db, json_dumps, now_ms
from server.security import PBKDF2_ITERATIONS_DEFAULT, hash_password, new_id

client = TestClient(main.app, headers={"Origin": "http://testserver"}, client=("192.0.2.94", 50000))
PW = "BugHuntR4MainPassword1!"
TAG = secrets.token_hex(4)
_MADE: list[tuple[str, str]] = []


def _login(email: str) -> dict[str, str]:
    response = client.post("/api/auth/login", json={"email": email, "password": PW})
    assert response.status_code == 200, response.text
    cookies = {"albayan_session": response.cookies.get("albayan_session")}
    client.cookies.clear()
    return cookies


def _user(name: str, role: str, permissions: dict) -> dict:
    pw = hash_password(PW, iterations=PBKDF2_ITERATIONS_DEFAULT)
    stamp = now_ms()
    uid = new_id("user")
    email = f"r4main-{name}-{TAG}@tests.albayanhub.com"
    with db_conn() as conn:
        conn.execute(
            text("INSERT INTO users (id,name,email,role,permissions_json,password_hash,password_salt,"
                 "password_algo,password_iterations,deleted,created_at,created_by,last_modified) "
                 "VALUES (:id,:name,:email,:role,:perm,:h,:s,:a,:i,false,:t,NULL,:t)"),
            {"id": uid, "name": name, "email": email, "role": role, "perm": json_dumps(permissions),
             "h": pw.hash_hex, "s": pw.salt_hex, "a": pw.algo, "i": pw.iterations, "t": stamp},
        )
    return {"id": uid, "email": email, "cookies": _login(email)}


@pytest.fixture(scope="module")
def actors():
    init_db()
    out = {
        "admin": _user("admin", "Admin", {}),
        "driver": _user("driver", "Delivery", {"deliveries": ["viewOwn", "accept", "complete"]}),
        "assigner": _user("assigner", "Employee", {"deliveries": ["assign"], "receipts": ["view"], "ads": ["view"]}),
    }
    yield out
    with db_conn() as conn:
        for collection, entity_id in _MADE:
            conn.execute(text("UPDATE entities SET deleted = true WHERE type = :t AND id = :id"),
                         {"t": collection, "id": entity_id})


def _customer(actors) -> str:
    customer_id = f"r4main_customer_{secrets.token_hex(4)}"
    suffix = int.from_bytes(hashlib.sha256(customer_id.encode()).digest()[:8], "big") % 100_000_000
    created = client.post("/api/collections/customers", json={"id": customer_id, "data": {
        "name": customer_id, "phones": [f"09{suffix:08d}"]}}, cookies=actors["admin"]["cookies"])
    assert created.status_code == 200, created.text
    _MADE.append(("customers", customer_id))
    return customer_id


def _row(collection: str, entity_id: str) -> tuple[dict, int]:
    with db_conn() as conn:
        row = conn.execute(text("SELECT data_json, last_modified FROM entities WHERE type = :t AND id = :id"),
                           {"t": collection, "id": entity_id}).first()
    return main.json_loads(row[0]), int(row[1])


def _rewrite(collection: str, entity_id: str, change) -> None:
    """Change a stored row in place, as another committed request (or an old writer) left it."""
    data, version = _row(collection, entity_id)
    change(data)
    with db_conn() as conn:
        conn.execute(text("UPDATE entities SET data_json = :d, last_modified = :v WHERE type = :t AND id = :id"),
                     {"d": json_dumps(data), "v": max(now_ms(), version + 1), "t": collection, "id": entity_id})


def _delivery_job(actors, collection: str, **extra) -> str:
    """An In Progress job stored as the app saves it."""
    entity_id = f"r4main_{collection}_{secrets.token_hex(4)}"
    if collection == "receipts":
        data = {
            "recordType": "receipt", "customerId": _customer(actors), "status": "Not Paid", "isPaid": False,
            "statusDetail": {"notPaidCollection": "delivery"}, "receiptType": "DELIVERY_TEMP",
            "tempReceiptNo": "D" + str(secrets.randbelow(9 * 10**8) + 10**8),
            "amountUSD": 20, "amountLocal": 100, "exchangeRate": 5, "debtAmountUSD": 20, "debtAmountLocal": 100,
            "deliveryStatus": "In Progress", "deliveryPersonId": actors["driver"]["id"],
            "isReceivedInOffice": False, "payments": [],
            "deliveryHistory": [{"ts": "2026-01-01T00:00:00Z", "userId": actors["admin"]["id"], "action": "ASSIGNED"}],
        }
    else:
        data = {"status": "Active", "isPaid": False, "deliveryStatus": "In Progress",
                "deliveryPersonId": actors["driver"]["id"]}
    data.update(extra)
    stamp = now_ms()
    with db_conn() as conn:
        conn.execute(
            text("INSERT INTO entities (type,id,data_json,deleted,created_at,created_by,last_modified) "
                 "VALUES (:type,:id,:data,false,:t,:by,:t)"),
            {"type": collection, "id": entity_id, "data": json_dumps({"id": entity_id, **data}),
             "t": stamp, "by": actors["admin"]["id"]},
        )
    _MADE.append((collection, entity_id))
    return entity_id


# ---- 1. unsettle and the row-less (scalar mirror) debt on another receipt ---------------------

def test_unsettle_refuses_an_ad_whose_old_debt_on_another_receipt_has_no_due_row(actors):
    admin = actors["admin"]["cookies"]
    customer_id = _customer(actors)
    paid_id, due_id, ad_id = (f"r4main_{kind}_{secrets.token_hex(4)}" for kind in ("paid", "due", "ad"))
    paid = client.post("/api/collections/receipts", json={"id": paid_id, "data": {
        "recordType": "receipt", "customerId": customer_id, "amountUSD": 50, "amountLocal": 250,
        "exchangeRate": 5, "status": "Paid", "isPaid": True, "deliveryStatus": "Office", "payments": []}},
        cookies=admin)
    assert paid.status_code == 200, paid.text
    _MADE.append(("receipts", paid_id))
    due = client.post("/api/collections/receipts", json={"id": due_id, "data": {
        "recordType": "receipt", "customerId": customer_id, "amountUSD": 20, "amountLocal": 100,
        "exchangeRate": 5, "status": "Not Paid", "isPaid": False, "deliveryStatus": "Needs Delivery",
        "deliveryPersonId": actors["driver"]["id"], "statusDetail": {"notPaidCollection": "delivery"},
        "deliveryPlaceName": "test place", "quotedDeliveryFee": 5}}, cookies=admin)
    assert due.status_code == 200, due.text
    _MADE.append(("receipts", due_id))
    created = client.post("/api/ads/mutate", json={"action": "create", "adId": ad_id,
        "idempotencyKey": f"r4main-create-{ad_id}", "data": {
            "customerId": customer_id, "paymentStatus": "not_paid", "collectionMethod": "driver",
            "exchangeRate": 5, "linkedDeliveryReceiptId": due_id,
            "dueAllocations": [{"receiptId": due_id, "amountUSD": 20}],
            "mergedPaidAllocations": [{"receiptId": paid_id, "amountUSD": 30}],
            "driverBudgetUSD": 50}}, cookies=admin)
    assert created.status_code == 200, created.text
    _MADE.append(("ads", ad_id))

    # The old shape: the debt lives only in the scalar mirror, with no dueAllocations row.
    _rewrite("ads", ad_id, lambda ad: ad.pop("dueAllocations", None))
    before, _ = _row("ads", ad_id)
    assert "dueAllocations" not in before
    assert before["linkedDeliveryReceiptId"] == due_id
    assert main._financial_ad_due_usage(before, due_id) == 2000  # still read as $20 owed on the other receipt

    _, version = _row("receipts", paid_id)
    refused = client.post(f"/api/receipts/{paid_id}/unsettle", json={
        "idempotencyKey": f"r4main-unsettle-{paid_id}", "expectedLastModified": version, "data": {
            "status": "Not Paid", "isPaid": False,
            "statusDetail": {"paidCollection": "office", "paidDeliveryPersonId": "", "notPaidCollection": "office",
                             "allowSerialOverride": False, "refundAction": "", "refundStatus": "", "lostResolution": ""},
            "deliveryStatus": "Office", "deliveryPersonId": "", "isReceivedInOffice": False,
            "amountUSD": 50, "amountLocal": 250, "exchangeRate": 5, "serialNumber": "", "tempReceiptNo": ""}},
        cookies=admin)
    assert refused.status_code == 409, refused.text
    assert "owes another receipt must remain paid" in refused.text
    after, _ = _row("ads", ad_id)
    assert after == before                                       # nothing rewritten
    assert main._financial_ad_due_usage(after, due_id) == 2000   # the old debt is still owed
    assert _row("receipts", paid_id)[0]["status"] == "Paid"


# ---- 2. a completion is dated by the server ---------------------------------------------------

@pytest.mark.parametrize("sent", ["2020-01-01T00:00:00Z", "x"])
def test_a_driver_completion_is_dated_by_the_server_not_the_phone(actors, sent):
    receipt_id = _delivery_job(actors, "receipts")
    _, version = _row("receipts", receipt_id)
    final_no = str(secrets.randbelow(9 * 10**8) + 10**8)
    saved = client.patch(f"/api/collections/receipts/{receipt_id}", json={"expectedLastModified": version, "data": {
        "deliveryStatus": "Delivered", "finalReceiptNo": final_no, "serialNumber": final_no,
        "receiptImage": "data:image/jpeg;base64,YQ==", "amountCollectedFromCustomer": 100,
        "actualDeliveryFeeCollected": 0, "deliveryFeePaidBy": "customer",
        "deliveredAt": sent, "collectionDate": sent,   # the phone's clock (wrong, or made up)
    }}, cookies=actors["driver"]["cookies"])
    assert saved.status_code == 200, saved.text
    data, _ = _row("receipts", receipt_id)
    assert data["deliveryStatus"] == "Delivered" and data["status"] == "Paid"
    stamp = data["deliveredAt"]
    assert isinstance(stamp, str) and stamp != sent
    assert abs((datetime.now(timezone.utc) - datetime.fromisoformat(stamp.replace("Z", "+00:00"))).total_seconds()) < 300
    assert data.get("collectionDate") != sent


# ---- 3. a delivery-grant PATCH without a version cannot overwrite a job that moved ------------

def _cancel(actors, collection: str, entity_id: str, **body):
    return client.patch(f"/api/collections/{collection}/{entity_id}", json={"data": {
        "deliveryStatus": "Canceled", "deliveryCancelReason": "Customer changed their mind"}, **body},
        cookies=actors["assigner"]["cookies"])


@pytest.mark.parametrize("collection", ["receipts", "ads"])
def test_a_grant_cancel_without_a_version_does_not_overwrite_a_completion_that_landed_meanwhile(
        actors, collection, monkeypatch):
    entity_id = _delivery_job(actors, collection)
    real = main.delivery_workflow.normalize_grant_updates

    def completion_lands_first(*args, **kwargs):
        # The driver's verified completion commits after the permission check read the row.
        def deliver(data):
            data["deliveryStatus"] = "Delivered"
            data["deliveredAt"] = "2026-12-01T10:00:00Z"
            data["deliveryHistory"] = list(data.get("deliveryHistory") or []) + [
                {"ts": "2026-12-01T10:00:00Z", "userId": actors["driver"]["id"], "action": "DELIVERED"}]
        _rewrite(collection, entity_id, deliver)
        return real(*args, **kwargs)

    monkeypatch.setattr(main.delivery_workflow, "normalize_grant_updates", completion_lands_first)
    refused = _cancel(actors, collection, entity_id)   # hand-made request: no expectedLastModified
    assert refused.status_code == 409, refused.text
    data, _ = _row(collection, entity_id)
    assert data["deliveryStatus"] == "Delivered"       # the finished job stands
    assert not data.get("deliveryCancelReason") and not data.get("deliveryCancelledAt")
    assert [entry["action"] for entry in data["deliveryHistory"]][-1] == "DELIVERED"  # its trail entry is not dropped


@pytest.mark.parametrize("collection", ["receipts", "ads"])
def test_a_grant_cancel_without_a_version_still_works_when_nothing_moved(actors, collection):
    entity_id = _delivery_job(actors, collection)
    saved = _cancel(actors, collection, entity_id)      # old callers that send no version keep working
    assert saved.status_code == 200, saved.text
    data, _ = _row(collection, entity_id)
    assert data["deliveryStatus"] == "Canceled"
    assert data["deliveryCancelledBy"] == actors["assigner"]["id"]
