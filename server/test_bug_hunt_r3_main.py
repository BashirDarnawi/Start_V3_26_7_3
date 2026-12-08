"""Bug hunt round 3, server/main.py.

A driver cancelling their own job (the Delivery-role branch of the generic PATCH, for a receipt
and for an ad) could send ``deliveryCancelledBy`` / ``deliveryCancelledAt`` and have them stored
as sent: the cancel was recorded as someone else's, at a made-up time. The server fallback was
also a millisecond integer while every other path stores an ISO string. The server now always
writes its own actor and clock, as the deliveries.* grant path already does.

Users are made here with unique emails; every record made here is soft-deleted at the end.
Run: python -m pytest server/test_bug_hunt_r3_main.py -q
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

client = TestClient(main.app, headers={"Origin": "http://testserver"}, client=("192.0.2.93", 50000))
PW = "BugHuntR3MainPassword1!"
TAG = secrets.token_hex(4)
_MADE: list[str] = []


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
    email = f"r3main-{name}-{TAG}@tests.albayanhub.com"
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
    }
    yield out
    with db_conn() as conn:
        for entity_id in _MADE:
            conn.execute(text("UPDATE entities SET deleted = true WHERE id = :id"), {"id": entity_id})


def _raw(collection: str, entity_id: str, data: dict, actors) -> None:
    """A job row stored as the app saves it; the test is about the driver's PATCH, not the create."""
    stamp = now_ms()
    with db_conn() as conn:
        conn.execute(
            text("INSERT INTO entities (type,id,data_json,deleted,created_at,created_by,last_modified) "
                 "VALUES (:type,:id,:data,false,:t,:by,:t)"),
            {"type": collection, "id": entity_id, "data": json_dumps({"id": entity_id, **data}),
             "t": stamp, "by": actors["admin"]["id"]},
        )
    _MADE.append(entity_id)


def _job(actors, collection: str) -> str:
    entity_id = f"r3main_{collection}_{secrets.token_hex(4)}"
    if collection == "receipts":
        customer_id = f"r3main_customer_{secrets.token_hex(4)}"
        suffix = int.from_bytes(hashlib.sha256(customer_id.encode()).digest()[:8], "big") % 100_000_000
        created = client.post("/api/collections/customers", json={"id": customer_id, "data": {
            "name": customer_id, "phones": [f"09{suffix:08d}"]}}, cookies=actors["admin"]["cookies"])
        assert created.status_code == 200, created.text
        _MADE.append(customer_id)
        _raw("receipts", entity_id, {
            "recordType": "receipt", "customerId": customer_id, "status": "Not Paid", "isPaid": False,
            "statusDetail": {"notPaidCollection": "delivery"}, "receiptType": "DELIVERY_TEMP",
            "tempReceiptNo": "D" + str(secrets.randbelow(9 * 10**8) + 10**8),
            "deliveryStatus": "In Progress", "deliveryPersonId": actors["driver"]["id"],
            "isReceivedInOffice": False, "payments": [],
        }, actors)
    else:
        _raw("ads", entity_id, {
            "status": "Active", "isPaid": False, "deliveryStatus": "In Progress",
            "deliveryPersonId": actors["driver"]["id"],
        }, actors)
    return entity_id


def _stored(collection: str, entity_id: str) -> dict:
    with db_conn() as conn:
        row = conn.execute(text("SELECT data_json FROM entities WHERE type = :t AND id = :id"),
                           {"t": collection, "id": entity_id}).first()
    return main.json_loads(row[0])


@pytest.mark.parametrize("collection", ["receipts", "ads"])
def test_a_driver_cancel_is_stamped_with_the_servers_actor_and_clock(actors, collection):
    entity_id = _job(actors, collection)
    saved = client.patch(f"/api/collections/{collection}/{entity_id}", json={"data": {
        "deliveryStatus": "Canceled", "deliveryCancelReason": "  Customer not home  ",
        "deliveryCancelledBy": actors["admin"]["id"],   # forged: someone else
        "deliveryCancelledAt": "1999-01-01T00:00:00Z",  # forged: a made-up time
    }}, cookies=actors["driver"]["cookies"])
    assert saved.status_code == 200, saved.text
    data = _stored(collection, entity_id)
    assert data["deliveryStatus"] == "Canceled"
    assert data["deliveryCancelReason"] == "Customer not home"
    assert data["deliveryCancelledBy"] == actors["driver"]["id"]
    assert isinstance(data["deliveryCancelledAt"], str)
    assert data["deliveryCancelledAt"].startswith(str(datetime.now(timezone.utc).year))


@pytest.mark.parametrize("collection", ["receipts", "ads"])
def test_a_driver_cancel_without_the_two_fields_stores_an_iso_time(actors, collection):
    entity_id = _job(actors, collection)
    saved = client.patch(f"/api/collections/{collection}/{entity_id}", json={"data": {
        "deliveryStatus": "Canceled", "deliveryCancelReason": "Wrong address"}}, cookies=actors["driver"]["cookies"])
    assert saved.status_code == 200, saved.text
    data = _stored(collection, entity_id)
    assert data["deliveryCancelledBy"] == actors["driver"]["id"]
    stamp = data["deliveryCancelledAt"]
    assert isinstance(stamp, str)  # was a millisecond integer; every other path stores an ISO string
    assert abs((datetime.now(timezone.utc) - datetime.fromisoformat(stamp.replace("Z", "+00:00"))).total_seconds()) < 300
