"""Bug hunt 2026-11: the boot-time relink backfill must leave a normal stop alone.

backfill_relink_baselines runs on every ad at every server start. It reads an
ad as a stale pre-retarget relink when its live rows name exactly one receipt R
and a stop/refund baseline names another receipt X. A normal stop leaves that
same shape: a mixed In-Shop stop spends the paid receipts first, in receipt-id
order, and a tiny stop can give one receipt every cent, so a second paid
receipt P2 drops out of the live rows while the baseline rightly keeps it.
The backfill then rewrote P2 to P1 for good. A later final-spend correction was
a 409 on P1 (or silently charged P1 for P2's share), and P2 lost its deletion
guard. A real relink brings in a receipt the baseline never named; only that
shape may be retargeted, as _financial_apply_relink itself does.

The backfill runs on each deploy, so every API test runs it TWICE.
"""

import os
import secrets
from copy import deepcopy

os.environ.setdefault("DATABASE_URL", "sqlite+pysqlite:///:memory:")

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import text

from server import backfills
from server import main
from server.db import db_conn, init_db, json_dumps, now_ms
from server.security import PBKDF2_ITERATIONS_DEFAULT, hash_password, new_id

client = TestClient(main.app, headers={"Origin": "http://testserver"})
TAG = secrets.token_hex(3)
ADMIN_EMAIL = f"bh02-admin-{TAG}@tests.albayanhub.com"
PASSWORD = "BugHuntRelink123!Secure"


# ------------------------------------------------------------ API fixtures

def _seed_admin() -> None:
    pw = hash_password(PASSWORD, iterations=PBKDF2_ITERATIONS_DEFAULT)
    with db_conn() as conn:
        conn.execute(
            text("INSERT INTO users (id,name,email,role,permissions_json,password_hash,password_salt,password_algo,"
                 "password_iterations,deleted,created_at,created_by,last_modified) VALUES (:id,:name,:email,'Admin',"
                 ":perms,:hash,:salt,:algo,:iter,false,:now,NULL,:now)"),
            {"id": new_id("user"), "name": "bh02 admin", "email": ADMIN_EMAIL, "perms": json_dumps({}),
             "hash": pw.hash_hex, "salt": pw.salt_hex, "algo": pw.algo, "iter": pw.iterations, "now": now_ms()},
        )


@pytest.fixture(scope="module")
def admin():
    init_db()
    _seed_admin()
    r = client.post("/api/auth/login", json={"email": ADMIN_EMAIL, "password": PASSWORD})
    assert r.status_code == 200, r.text
    cookies = {"albayan_session": r.cookies.get("albayan_session")}
    client.cookies.clear()
    return cookies


def _create(collection, entity_id, data, cookies):
    r = client.post(f"/api/collections/{collection}", json={"id": entity_id, "data": data}, cookies=cookies)
    assert r.status_code == 200, r.text
    return r.json()


def _entity(collection, entity_id, cookies):
    r = client.get(f"/api/collections/{collection}/{entity_id}", cookies=cookies)
    assert r.status_code == 200, r.text
    return r.json()


def _customer(cid, cookies):
    return _create("customers", cid, {"name": cid, "phones": [f"09{secrets.randbelow(10**8):08d}"]}, cookies)


def _unpaid(rid, cid, amount, cookies):
    return _create("receipts", rid, {
        "recordType": "receipt", "customerId": cid, "amountUSD": amount, "amountLocal": amount * 5,
        "exchangeRate": 5, "status": "Not Paid", "isPaid": False, "deliveryStatus": "Office",
        "statusDetail": {"notPaidCollection": "office"},
    }, cookies)


def _paid(rid, cid, amount, cookies):
    return _create("receipts", rid, {
        "recordType": "receipt", "customerId": cid, "amountUSD": amount, "amountLocal": amount * 5,
        "exchangeRate": 5, "status": "Paid", "isPaid": True,
    }, cookies)


def _create_ad(ad_id, key, data, cookies):
    r = client.post("/api/ads/mutate", json={
        "action": "create", "adId": ad_id, "idempotencyKey": key, "data": data,
    }, cookies=cookies)
    assert r.status_code == 200, r.text
    return r.json()["ad"]


def _stop(aid, spent_minor, ad_last_modified, key, cookies):
    return client.post(f"/api/ads/{aid}/stop", json={
        "spentMinorUSD": spent_minor, "customerInformed": True, "idempotencyKey": key,
        "expectedLastModified": ad_last_modified,
    }, cookies=cookies)


def _stored_ad(aid):
    with db_conn() as conn:
        return conn.execute(
            text("SELECT data_json,last_modified FROM entities WHERE type='ads' AND id=:id"), {"id": aid},
        ).mappings().first()


def _run_backfill_twice(aid):
    """Two deploys in a row. The whole suite shares one database, so only this
    ad's stored row is compared, never the global repair count."""
    before = _stored_ad(aid)
    backfills.backfill_relink_baselines()
    backfills.backfill_relink_baselines()
    return before, _stored_ad(aid)


def _mixed_two_paid_ad(tag, cookies, *, p1_amount=30):
    """P1 $30 + P2 $20 paid, $50 debt on unpaid office receipt U (grown 0 -> 50).

    Stopped at $25: the paid-first plan spends P1 alone, so the live rows name
    only P1 while the baseline keeps P1 30 + P2 20 and the debt on U.
    """
    cid, p1, p2, uid, aid = (f"bh02_{tag}_{x}_{TAG}" for x in ("c", "p1", "p2", "u", "a"))
    _customer(cid, cookies)
    _paid(p1, cid, p1_amount, cookies)
    _paid(p2, cid, 20, cookies)
    unpaid = _unpaid(uid, cid, 0, cookies)
    created = _create_ad(aid, f"bh02-{tag}-create-{TAG}", {
        "customerId": cid, "paymentStatus": "not_paid", "collectionMethod": "in_shop", "exchangeRate": 5,
        "receiptId": uid, "mergedPaidAllocations": [],
        "receiptAllocations": [{"receiptId": p1, "amountUSD": 30}, {"receiptId": p2, "amountUSD": 20}],
        "dueAllocations": [{"receiptId": uid, "amountUSD": 50}],
        "unpaidReceiptDebtIncrease": {"receiptId": uid, "amountUSD": 50,
                                      "expectedLastModified": unpaid["lastModified"]},
    }, cookies)
    stopped = _stop(aid, 2500, created["lastModified"], f"bh02-{tag}-stop-{TAG}", cookies)
    assert stopped.status_code == 200, stopped.text
    ad = stopped.json()["ad"]
    data = ad["data"]
    # The shape the backfill misread: one live receipt, P2 named only by the baseline.
    assert data["receiptAllocations"] == [{"receiptId": p1, "amountUSD": 25}]
    assert data["dueAllocations"] == []
    assert data["receiptIds"] == [p1] and data["fundingReceiptId"] == p1 and data["receiptId"] == uid
    assert data["stopAllocationBaseline"]["receipt"] == [
        {"receiptId": p1, "amountUSD": 30}, {"receiptId": p2, "amountUSD": 20}]
    assert data["stopAllocationBaseline"]["due"] == [{"receiptId": uid, "amountUSD": 50}]
    return {"cid": cid, "p1": p1, "p2": p2, "uid": uid, "aid": aid, "ad": ad}


# ------------------------------------------------------------ two paid receipts + debt (API)

def test_restart_keeps_the_second_paid_receipt_in_a_mixed_stop_baseline(admin):
    """Before: every boot rewrote the baseline from P1 30 + P2 20 to P1 30 + P1 20, for good."""
    s = _mixed_two_paid_ad("keep", admin)
    before, after = _run_backfill_twice(s["aid"])
    stored = _entity("ads", s["aid"], admin)["data"]["stopAllocationBaseline"]
    assert stored["receipt"] == [
        {"receiptId": s["p1"], "amountUSD": 30}, {"receiptId": s["p2"], "amountUSD": 20}], stored
    assert stored["due"] == [{"receiptId": s["uid"], "amountUSD": 50}]
    assert after["last_modified"] == before["last_modified"], "the backfill rewrote a normal mixed stop"
    assert after["data_json"] == before["data_json"]


def test_spend_correction_after_a_restart_still_splits_across_both_paid_receipts(admin):
    """Before: after a restart, Meta's final $45 was a 409 'Insufficient balance on receipt P1'."""
    s = _mixed_two_paid_ad("restop", admin)
    _run_backfill_twice(s["aid"])
    current = _entity("ads", s["aid"], admin)
    restopped = _stop(s["aid"], 4500, current["lastModified"], f"bh02-restop-restop-{TAG}", admin)
    assert restopped.status_code == 200, restopped.text
    data = restopped.json()["ad"]["data"]
    assert data["receiptAllocations"] == [
        {"receiptId": s["p1"], "amountUSD": 30}, {"receiptId": s["p2"], "amountUSD": 15}]
    assert data["dueAllocations"] == []
    # The debt the ad never spent is released: U owes nothing.
    assert _entity("receipts", s["uid"], admin)["data"]["amountUSD"] == 0


def test_spend_correction_after_a_restart_does_not_move_p2_share_onto_a_roomy_p1(admin):
    """Before: with spare credit on P1 the re-stop silently took all $45 from P1 and none from P2."""
    s = _mixed_two_paid_ad("roomy", admin, p1_amount=100)
    _run_backfill_twice(s["aid"])
    current = _entity("ads", s["aid"], admin)
    restopped = _stop(s["aid"], 4500, current["lastModified"], f"bh02-roomy-restop-{TAG}", admin)
    assert restopped.status_code == 200, restopped.text
    assert restopped.json()["ad"]["data"]["receiptAllocations"] == [
        {"receiptId": s["p1"], "amountUSD": 30}, {"receiptId": s["p2"], "amountUSD": 15}]


def test_the_second_paid_receipt_stays_protected_from_deletion_after_a_restart(admin):
    """Before: once the backfill dropped P2 from the baseline, deleting P2 returned 200."""
    s = _mixed_two_paid_ad("guard", admin)
    _run_backfill_twice(s["aid"])
    blocked = client.delete(f"/api/collections/receipts/{s['p2']}", cookies=admin)
    assert blocked.status_code == 409, blocked.text
    assert "ad funding" in blocked.text


# ------------------------------------------------------------ paid two-receipt ad, one-cent stop (API)

def test_restart_keeps_a_paid_two_receipt_baseline_after_a_one_cent_stop(admin):
    """Before: the proportional plan gave the cent to P1 and the backfill folded P2's $20 into P1."""
    cid, p1, p2, aid = (f"bh02_cent_{x}_{TAG}" for x in ("c", "p1", "p2", "a"))
    _customer(cid, admin)
    _paid(p1, cid, 30, admin)
    _paid(p2, cid, 20, admin)
    created = _create_ad(aid, f"bh02-cent-create-{TAG}", {
        "customerId": cid, "paymentStatus": "paid", "exchangeRate": 5,
        "receiptAllocations": [{"receiptId": p1, "amountUSD": 30}, {"receiptId": p2, "amountUSD": 20}],
    }, admin)
    stopped = _stop(aid, 1, created["lastModified"], f"bh02-cent-stop-{TAG}", admin)
    assert stopped.status_code == 200, stopped.text
    assert stopped.json()["ad"]["data"]["receiptAllocations"] == [{"receiptId": p1, "amountUSD": 0.01}]

    before, after = _run_backfill_twice(aid)
    assert _entity("ads", aid, admin)["data"]["stopAllocationBaseline"]["receipt"] == [
        {"receiptId": p1, "amountUSD": 30}, {"receiptId": p2, "amountUSD": 20}]
    assert after["last_modified"] == before["last_modified"]
    assert after["data_json"] == before["data_json"]

    # Meta's final spend is $45: split by the original shares, P1 27 + P2 18.
    restopped = _stop(aid, 4500, _entity("ads", aid, admin)["lastModified"], f"bh02-cent-restop-{TAG}", admin)
    assert restopped.status_code == 200, restopped.text
    assert restopped.json()["ad"]["data"]["receiptAllocations"] == [
        {"receiptId": p1, "amountUSD": 27}, {"receiptId": p2, "amountUSD": 18}]


# ------------------------------------------------------------ the pure rule

_TWO_PAID_MIXED_STOP = {
    "paymentStatus": "not_paid", "collectionMethod": "in_shop", "refundType": "None",
    "receiptAllocations": [{"receiptId": "P1", "amountUSD": 25}], "dueAllocations": [],
    "mergedPaidAllocations": [], "receiptIds": ["P1"], "fundingReceiptId": "P1", "receiptId": "U",
    "stopAllocationBaseline": {
        "receipt": [{"receiptId": "P1", "amountUSD": 30}, {"receiptId": "P2", "amountUSD": 20}],
        "due": [{"receiptId": "U", "amountUSD": 50}], "merged": [],
        "dueLegacy": 0.0, "dueLegacyReceiptId": "", "paymentStatus": "not_paid",
    },
}


def test_a_live_receipt_the_baseline_already_names_is_not_a_relink():
    """Before: _retarget_relink_data returned True and rewrote P2 to P1."""
    ad = deepcopy(_TWO_PAID_MIXED_STOP)
    assert backfills._retarget_relink_data(ad) is False
    assert ad == _TWO_PAID_MIXED_STOP


def test_a_tiny_delivery_stop_keeps_both_paid_receipts_in_its_baseline():
    """Before: the delivery debt took the only cent and both paid receipts were rewritten onto D."""
    # Delivery ad: P1 30 + P2 20 merged paid, $50 debt on delivery receipt D,
    # stopped at $0.01. The proportional plan gives the cent to D alone.
    ad = {
        "paymentStatus": "not_paid", "collectionMethod": "driver", "refundType": "None",
        "receiptAllocations": [], "mergedPaidAllocations": [],
        "dueAllocations": [{"receiptId": "D", "amountUSD": 0.01}],
        "receiptIds": [], "fundingReceiptId": "", "receiptId": "D", "linkedDeliveryReceiptId": "D",
        "stopAllocationBaseline": {
            "receipt": [{"receiptId": "P1", "amountUSD": 30}, {"receiptId": "P2", "amountUSD": 20}],
            "due": [{"receiptId": "D", "amountUSD": 50}],
            "merged": [{"receiptId": "P1", "amountUSD": 30}, {"receiptId": "P2", "amountUSD": 20}],
            "dueLegacy": 0.0, "dueLegacyReceiptId": "", "paymentStatus": "not_paid",
        },
    }
    original = deepcopy(ad)
    assert backfills._retarget_relink_data(ad) is False
    assert ad == original


def test_a_relink_onto_a_receipt_the_baseline_never_named_is_still_repaired_once():
    """Guard for the fix: a pre-retarget relink of both baseline receipts onto a new R is still repaired."""
    ad = {
        "paymentStatus": "paid", "refundType": "None",
        "receiptAllocations": [{"receiptId": "R", "amountUSD": 45}], "dueAllocations": [],
        "receiptIds": ["R"], "fundingReceiptId": "R", "receiptId": "R",
        "stopAllocationBaseline": {"receipt": [{"receiptId": "X1", "amountUSD": 30},
                                               {"receiptId": "X2", "amountUSD": 20}], "due": []},
    }
    assert backfills._retarget_relink_data(ad) is True
    assert ad["stopAllocationBaseline"]["receipt"] == [
        {"receiptId": "R", "amountUSD": 30}, {"receiptId": "R", "amountUSD": 20}]
    assert backfills._retarget_relink_data(ad) is False
