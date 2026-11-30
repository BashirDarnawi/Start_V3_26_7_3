"""Bug hunt: receipt relink / settle leftovers in ``_ad_mutation_atomic``.

u8#1: a relink (plain or SETTLE) skipped the unpaid-receipt reconcile, so the
In-Shop receipt the server grew for the ad kept the debt the ad moved off it.
The customer then owed it twice (old receipt + the paid one) until the next
restart's overgrowth repair, as refunds did before b08.

u8#2: a relink that consolidates onto a receipt already funding the ad (no
newly introduced receipt) left the vacated receipt in the stop baseline. A
Stopped ad can be re-stopped (final spend correction), and that re-stop planned
money back onto the receipt the relink released, which also stayed undeletable.

Real routes throughout.
"""

import os
import secrets
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent.parent))
os.environ.setdefault("DATABASE_URL", "sqlite+pysqlite:///:memory:")

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import text

import server.main as main
from server.db import db_conn, init_db, json_dumps, now_ms
from server.main import app
from server.security import PBKDF2_ITERATIONS_DEFAULT, hash_password, new_id

client = TestClient(app, headers={"Origin": "http://testserver"})
TAG = secrets.token_hex(3)
EMAIL = f"bughunt-u8-admin-{TAG}@tests.albayanhub.com"
PASSWORD = "BugHuntU8Admin123!Secure"


@pytest.fixture(scope="module")
def admin():
    init_db()
    hashed = hash_password(PASSWORD, iterations=PBKDF2_ITERATIONS_DEFAULT)
    now = now_ms()
    with db_conn() as conn:
        conn.execute(text(
            "INSERT INTO users (id,name,email,role,permissions_json,password_hash,password_salt,"
            "password_algo,password_iterations,deleted,created_at,created_by,last_modified) VALUES "
            "(:id,'Bug Hunt U8 Admin',:email,'Admin',:perm,:hash,:salt,:algo,:it,false,:now,NULL,:now)"),
            {"id": new_id("user"), "email": EMAIL, "perm": json_dumps({}), "hash": hashed.hash_hex,
             "salt": hashed.salt_hex, "algo": hashed.algo, "it": hashed.iterations, "now": now})
    response = client.post("/api/auth/login", json={"email": EMAIL, "password": PASSWORD})
    assert response.status_code == 200, response.text
    cookies = {"albayan_session": response.cookies.get("albayan_session")}
    client.cookies.clear()
    return cookies


def _ids(tag, *names):
    return tuple(f"u8_{tag}_{name}_{TAG}" for name in names)


def _create(collection, entity_id, data, admin):
    response = client.post(f"/api/collections/{collection}", json={"id": entity_id, "data": data}, cookies=admin)
    assert response.status_code == 200, response.text
    return response.json()


def _get(collection, entity_id, admin):
    response = client.get(f"/api/collections/{collection}/{entity_id}", cookies=admin)
    assert response.status_code == 200, response.text
    return response.json()


def _customer(cid, admin):
    return _create("customers", cid, {"name": cid, "phones": [f"09{secrets.randbelow(10**8):08d}"]}, admin)


def _unpaid(rid, cid, amount, admin):
    return _create("receipts", rid, {
        "recordType": "receipt", "customerId": cid, "amountUSD": amount, "amountLocal": amount * 5,
        "exchangeRate": 5, "status": "Not Paid", "isPaid": False, "deliveryStatus": "Office",
        "statusDetail": {"notPaidCollection": "office"}}, admin)


def _paid(rid, cid, amount, admin):
    return _create("receipts", rid, {
        "recordType": "receipt", "customerId": cid, "amountUSD": amount, "amountLocal": amount * 5,
        "exchangeRate": 5, "status": "Paid", "isPaid": True}, admin)


def _mutate(action, ad_id, data, key, admin, expected=None):
    body = {"action": action, "adId": ad_id, "idempotencyKey": key, "data": data}
    if expected is not None:
        body["expectedLastModified"] = expected
    return client.post("/api/ads/mutate", json=body, cookies=admin)


def _ok(response):
    assert response.status_code == 200, response.text
    return response.json()


def _stop(ad, spent_minor, key, admin):
    return client.post(f"/api/ads/{ad['id']}/stop", json={
        "spentMinorUSD": spent_minor, "customerInformed": True, "idempotencyKey": key,
        "expectedLastModified": ad["lastModified"]}, cookies=admin)


def _amount(rid, admin):
    data = _get("receipts", rid, admin)["data"]
    return data["amountUSD"], data["amountLocal"]


def _stopped_grown_shop_ad(tag, admin):
    """$50 In-Shop debt on an unpaid receipt the server grew 0 -> 50, stopped at $30."""
    cid, uid, aid = _ids(tag, "c", "u", "a")
    _customer(cid, admin)
    unpaid = _unpaid(uid, cid, 0, admin)
    created = _ok(_mutate("create", aid, {
        "customerId": cid, "paymentStatus": "not_paid", "collectionMethod": "in_shop", "exchangeRate": 5,
        "receiptId": uid, "receiptAllocations": [], "dueAllocations": [{"receiptId": uid, "amountUSD": 50}],
        "unpaidReceiptDebtIncrease": {"receiptId": uid, "amountUSD": 50,
                                      "expectedLastModified": unpaid["lastModified"]},
    }, f"u8-{tag}-create-{TAG}", admin))["ad"]
    assert _amount(uid, admin)[0] == 50
    stopped = _ok(_stop(created, 3000, f"u8-{tag}-stop-{TAG}", admin))["ad"]
    assert stopped["data"]["dueAllocations"] == [{"receiptId": uid, "amountUSD": 30.0}]
    assert _amount(uid, admin) == (30, 150)
    return cid, uid, stopped


# u8#1 ------------------------------------------------------------------------
def test_settle_releases_the_debt_from_the_grown_in_shop_receipt(admin):
    """Was: after the settle moved the $30 to a paid receipt, the grown receipt still asked $30."""
    cid, uid, stopped = _stopped_grown_shop_ad("settle", admin)
    (pid,) = _ids("settle", "p")
    _paid(pid, cid, 100, admin)
    settled = _ok(_mutate("update", stopped["id"], {
        "relinkReceiptOnly": True, "paymentStatus": "paid",
        "receiptAllocations": [{"receiptId": pid, "amountUSD": 30}], "dueAllocations": [],
    }, f"u8-settle-move-{TAG}", admin, stopped["lastModified"]))
    data = settled["ad"]["data"]
    assert data["paymentStatus"] == "paid" and data["dueAllocations"] == []
    assert data["receiptAllocations"] == [{"receiptId": pid, "amountUSD": 30.0}]
    assert _amount(uid, admin) == (0, 0)
    assert [row["id"] for row in settled["updatedReceipts"]] == [uid]

    # What a restart runs finds nothing left to repair.
    before = _get("receipts", uid, admin)
    main.backfill_repair_legacy_unpaid_receipt_overgrowth()
    assert _get("receipts", uid, admin) == before


def test_plain_relink_moves_the_debt_off_the_grown_receipt_too(admin):
    """A relink of the due row onto another unpaid receipt shrinks the receipt it left."""
    cid, uid, stopped = _stopped_grown_shop_ad("relink", admin)
    (u2,) = _ids("relink", "u2")
    _unpaid(u2, cid, 40, admin)
    relinked = _ok(_mutate("update", stopped["id"], {
        "relinkReceiptOnly": True, "receiptAllocations": [],
        "dueAllocations": [{"receiptId": u2, "amountUSD": 30}],
    }, f"u8-relink-move-{TAG}", admin, stopped["lastModified"]))
    assert relinked["ad"]["data"]["dueAllocations"] == [{"receiptId": u2, "amountUSD": 30.0}]
    assert _amount(uid, admin) == (0, 0)
    assert _amount(u2, admin)[0] == 40  # hand-written: never changed
    assert [row["id"] for row in relinked["updatedReceipts"]] == [uid]


def test_settle_onto_a_manual_receipt_debt_keeps_its_amount(admin):
    """A receipt staff wrote (no server growth) keeps its amount; only the ad's hold is freed."""
    cid, uid, aid, pid = _ids("manual", "c", "u", "a", "p")
    _customer(cid, admin)
    _unpaid(uid, cid, 50, admin)
    _paid(pid, cid, 100, admin)
    created = _ok(_mutate("create", aid, {
        "customerId": cid, "paymentStatus": "not_paid", "collectionMethod": "in_shop", "exchangeRate": 5,
        "receiptId": uid, "receiptAllocations": [], "dueAllocations": [{"receiptId": uid, "amountUSD": 50}],
    }, f"u8-manual-create-{TAG}", admin))["ad"]
    stopped = _ok(_stop(created, 3000, f"u8-manual-stop-{TAG}", admin))["ad"]
    settled = _ok(_mutate("update", aid, {
        "relinkReceiptOnly": True, "paymentStatus": "paid",
        "receiptAllocations": [{"receiptId": pid, "amountUSD": 30}], "dueAllocations": [],
    }, f"u8-manual-move-{TAG}", admin, stopped["lastModified"]))
    assert settled["updatedReceipts"] == []
    assert _amount(uid, admin) == (50, 250)


# u8#2 ------------------------------------------------------------------------
def test_consolidating_relink_retargets_the_stop_baseline_so_a_re_stop_never_uses_the_vacated_receipt(admin):
    """Was: the baseline kept P2, so the re-stop planned $40 back onto the receipt the relink released."""
    cid, p1, p2, aid = _ids("merge", "c", "p1", "p2", "a")
    _customer(cid, admin)
    _paid(p1, cid, 100, admin)
    _paid(p2, cid, 100, admin)
    created = _ok(_mutate("create", aid, {
        "customerId": cid, "paymentStatus": "paid",
        "receiptAllocations": [{"receiptId": p1, "amountUSD": 50}, {"receiptId": p2, "amountUSD": 50}],
    }, f"u8-merge-create-{TAG}", admin))["ad"]
    stopped = _ok(_stop(created, 6000, f"u8-merge-stop-{TAG}", admin))["ad"]
    assert stopped["data"]["receiptAllocations"] == [
        {"receiptId": p1, "amountUSD": 30.0}, {"receiptId": p2, "amountUSD": 30.0}]

    relinked = _ok(_mutate("update", aid, {
        "relinkReceiptOnly": True, "receiptAllocations": [{"receiptId": p1, "amountUSD": 60}],
        "dueAllocations": [],
    }, f"u8-merge-relink-{TAG}", admin, stopped["lastModified"]))["ad"]
    data = relinked["data"]
    assert data["receiptAllocations"] == [{"receiptId": p1, "amountUSD": 60.0}]

    restopped = _ok(_stop(relinked, 8000, f"u8-merge-restop-{TAG}", admin))["ad"]
    assert restopped["data"]["receiptAllocations"] == [{"receiptId": p1, "amountUSD": 80.0}]
    assert main._financial_stop_baseline(data)["receipt"] == [{"receiptId": p1, "amountUSD": 100.0}]

    # The released receipt is no longer linked to the ad's funding.
    assert client.delete(f"/api/collections/receipts/{p2}", cookies=admin).status_code == 200


def test_relink_onto_several_existing_funders_keeps_the_baseline_as_before():
    """Two receipts still fund the ad: which one took the vacated money is unknown, so nothing is retargeted."""
    baseline = {"receipt": [{"receiptId": "p1", "amountUSD": 30}, {"receiptId": "p2", "amountUSD": 30},
                            {"receiptId": "p3", "amountUSD": 30}], "due": [], "merged": [],
                "dueLegacy": 0, "paymentStatus": "paid"}
    existing = {"status": "Stopped", "paymentStatus": "paid", "amountUSD": 90, "spentUSD": 60,
                "receiptAllocations": [{"receiptId": "p1", "amountUSD": 20}, {"receiptId": "p2", "amountUSD": 20},
                                       {"receiptId": "p3", "amountUSD": 20}],
                "dueAllocations": [], "stopAllocationBaseline": baseline}
    result = main._financial_apply_relink(existing, {
        "receiptAllocations": [{"receiptId": "p1", "amountUSD": 30}, {"receiptId": "p2", "amountUSD": 30}],
        "dueAllocations": []})
    assert result["stopAllocationBaseline"] == baseline
