"""Bug hunt b08: a refund releases a server-grown In-Shop receipt at once, and
refund validation reads the oldest Driver link (``receiptId``).

server-core-18#3: the refund branch of ``_ad_mutation_atomic`` never reconciled
the unpaid In-Shop receipt the server grew for the ad, so the refunded debt
stayed on the receipt (customer card, Collect list) until the next restart's
repair. A stop and an ad delete release it in the same transaction.

server-core-18#5: for a Driver ad ``_financial_validate_ad_plan`` took the due
receipt only from ``linkedDeliveryReceiptId``. The oldest driver rows predate
that field and keep the delivery receipt in ``receiptId``; the refund folds
their scalar mirror into a due row on that receipt, and the validator then
answered 400 "Invalid entity id" for every Partial refund and every undo.

Real routes throughout. The oldest driver shape cannot be produced by the
routes any more, so that ad is written directly, exactly as old code saved it.
"""

import hashlib
import os
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent.parent))
os.environ.setdefault("DATABASE_URL", "sqlite+pysqlite:///:memory:")

import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient
from sqlalchemy import text

import server.main as main
from server.db import db_conn, init_db, json_dumps, json_loads, now_ms
from server.main import app
from server.security import PBKDF2_ITERATIONS_DEFAULT, hash_password, new_id

client = TestClient(app, headers={"Origin": "http://testserver"})
EMAIL = "bughunt-b08-admin@tests.albayanhub.com"
PASSWORD = "BugHuntB08Admin123!Secure"
DRIVER_EMAIL = "bughunt-b08-driver@tests.albayanhub.com"


@pytest.fixture(scope="module")
def admin():
    init_db()
    hashed = hash_password(PASSWORD, iterations=PBKDF2_ITERATIONS_DEFAULT)
    now = now_ms()
    with db_conn() as conn:
        if not conn.execute(text("SELECT id FROM users WHERE lower(email)=lower(:e)"), {"e": EMAIL}).first():
            conn.execute(text(
                "INSERT INTO users (id,name,email,role,permissions_json,password_hash,password_salt,"
                "password_algo,password_iterations,deleted,created_at,created_by,last_modified) VALUES "
                "(:id,'Bug Hunt B08 Admin',:email,'Admin',:perm,:hash,:salt,:algo,:it,false,:now,NULL,:now)"),
                {"id": new_id("user"), "email": EMAIL, "perm": json_dumps({}), "hash": hashed.hash_hex,
                 "salt": hashed.salt_hex, "algo": hashed.algo, "it": hashed.iterations, "now": now})
    response = client.post("/api/auth/login", json={"email": EMAIL, "password": PASSWORD})
    assert response.status_code == 200, response.text
    cookies = {"albayan_session": response.cookies.get("albayan_session")}
    client.cookies.clear()
    return cookies


def _phone(value):
    return f"09{int.from_bytes(hashlib.sha256(value.encode()).digest()[:8], 'big') % 100_000_000:08d}"


def _create(collection, entity_id, data, admin):
    response = client.post(f"/api/collections/{collection}", json={"id": entity_id, "data": data}, cookies=admin)
    assert response.status_code == 200, response.text
    return response.json()


def _get(collection, entity_id, admin):
    response = client.get(f"/api/collections/{collection}/{entity_id}", cookies=admin)
    assert response.status_code == 200, response.text
    return response.json()


def _customer(customer_id, admin):
    return _create("customers", customer_id, {"name": customer_id, "phones": [_phone(customer_id)]}, admin)


def _unpaid_receipt(receipt_id, customer_id, amount, admin, *, date=None):
    data = {"recordType": "receipt", "customerId": customer_id, "amountUSD": amount, "amountLocal": amount * 5,
            "debtAmountUSD": amount, "debtAmountLocal": amount * 5, "exchangeRate": 5, "status": "Not Paid",
            "isPaid": False, "deliveryStatus": "Office", "statusDetail": {"notPaidCollection": "office"}}
    if date:
        data["date"] = date
    return _create("receipts", receipt_id, data, admin)


def _mutate(action, ad_id, data, key, admin, expected=None):
    body = {"action": action, "adId": ad_id, "idempotencyKey": key, "data": data}
    if expected is not None:
        body["expectedLastModified"] = expected
    return client.post("/api/ads/mutate", json=body, cookies=admin)


def _grown_ad(ad_id, customer_id, receipt_id, due, grow, admin):
    """An unpaid In-Shop ad whose due row made the server grow its receipt by ``grow``."""
    receipt = _get("receipts", receipt_id, admin)
    data = {"customerId": customer_id, "paymentStatus": "not_paid", "collectionMethod": "in_shop", "exchangeRate": 5,
            "receiptId": receipt_id, "receiptAllocations": [], "dueAllocations": [{"receiptId": receipt_id, "amountUSD": due}]}
    if grow:
        data["unpaidReceiptDebtIncrease"] = {"receiptId": receipt_id, "amountUSD": grow,
                                             "expectedLastModified": receipt["lastModified"]}
    response = _mutate("create", ad_id, data, f"{ad_id}-create-key", admin)
    assert response.status_code == 200, response.text
    return response.json()["ad"]


def _refund(ad, data, key, admin):
    response = _mutate("update", ad["id"], data, key, admin, ad["lastModified"])
    assert response.status_code == 200, response.text
    return response.json()


def _cover_receipt(receipt_id, amount_minor, key, admin):
    receipt = _get("receipts", receipt_id, admin)
    response = client.post(f"/api/receipts/{receipt_id}/company-coverages", json={
        "amountMinorUSD": amount_minor, "idempotencyKey": key, "expectedLastModified": receipt["lastModified"],
        "reason": "Company absorbs the debt"}, cookies=admin)
    assert response.status_code == 200, response.text
    return response.json()


def _money(receipt_id, admin):
    data = _get("receipts", receipt_id, admin)["data"]
    return data["amountUSD"], data["amountLocal"], data.get("debtAmountUSD")


def _coverage(receipt_id, admin):
    data = _get("receipts", receipt_id, admin)["data"]
    return data["amountUSD"], data.get("companyCoveredUSD"), data.get("customerOutstandingUSD")


# server-core-18#3 ------------------------------------------------------------
def test_full_refund_releases_the_grown_receipt_at_once_and_undo_takes_it_back(admin):
    """Was: after a Full refund the $0-base receipt kept the ad's $50 as customer debt until a restart."""
    _customer("b08_c1", admin)
    _unpaid_receipt("b08_r1", "b08_c1", 0, admin)
    ad = _grown_ad("b08_a1", "b08_c1", "b08_r1", 50, 50, admin)
    assert _money("b08_r1", admin) == (50, 250, 50)

    refunded = _refund(ad, {"refundType": "Full"}, "b08-a1-full", admin)
    saved = refunded["ad"]["data"]
    assert saved["dueAllocations"] == [] and saved["spentUSD"] == 0 and saved["status"] == "Canceled"
    assert saved["refundDueBaseline"] == [{"receiptId": "b08_r1", "amountUSD": 50.0}]
    assert _money("b08_r1", admin) == (0, 0, 0)
    assert [row["id"] for row in refunded["updatedReceipts"]] == ["b08_r1"]
    replay = _mutate("update", "b08_a1", {"refundType": "Full"}, "b08-a1-full", admin, ad["lastModified"])
    assert replay.status_code == 200 and replay.json()["replayed"] is True, replay.text
    assert [row["id"] for row in replay.json()["updatedReceipts"]] == ["b08_r1"]

    # What a restart runs finds nothing left to repair, before and after the undo.
    before = _get("receipts", "b08_r1", admin)
    main.backfill_repair_legacy_unpaid_receipt_overgrowth()
    assert _get("receipts", "b08_r1", admin) == before

    undo = _refund(refunded["ad"], {"refundType": "None"}, "b08-a1-undo", admin)
    assert undo["ad"]["data"]["dueAllocations"] == [{"receiptId": "b08_r1", "amountUSD": 50.0}]
    assert undo["ad"]["data"]["status"] == "Active"
    assert _money("b08_r1", admin) == (50, 250, 50)
    assert [row["id"] for row in undo["updatedReceipts"]] == ["b08_r1"]

    before = _get("receipts", "b08_r1", admin)
    main.backfill_repair_legacy_unpaid_receipt_overgrowth()
    assert _get("receipts", "b08_r1", admin) == before


def test_partial_refund_leaves_only_the_remaining_debt_on_the_grown_receipt(admin):
    """Was: a $20 Partial refund left the grown receipt at $50 while the ad's due was $30."""
    _customer("b08_c2", admin)
    _unpaid_receipt("b08_r2", "b08_c2", 0, admin)
    ad = _grown_ad("b08_a2", "b08_c2", "b08_r2", 50, 50, admin)

    partial = _refund(ad, {"refundType": "Partial", "refundAmount": 20}, "b08-a2-partial", admin)
    assert partial["ad"]["data"]["dueAllocations"] == [{"receiptId": "b08_r2", "amountUSD": 30.0}]
    assert _money("b08_r2", admin) == (30, 150, 30)

    # A smaller refund re-saved puts that part of the debt back on the same receipt.
    smaller = _refund(partial["ad"], {"refundType": "Partial", "refundAmount": 10}, "b08-a2-smaller", admin)
    assert smaller["ad"]["data"]["dueAllocations"] == [{"receiptId": "b08_r2", "amountUSD": 40.0}]
    assert _money("b08_r2", admin) == (40, 200, 40)

    full = _refund(smaller["ad"], {"refundType": "Full"}, "b08-a2-full", admin)
    assert full["ad"]["data"]["dueAllocations"] == []
    assert _money("b08_r2", admin) == (0, 0, 0)

    # Marking the same refund Refunded moves no money and writes no receipt.
    before = _get("receipts", "b08_r2", admin)
    marked = _refund(full["ad"], {"refundType": "Full", "refundStatus": "Refunded"}, "b08-a2-marked", admin)
    assert marked["updatedReceipts"] == []
    assert _get("receipts", "b08_r2", admin) == before


def test_refund_keeps_the_manual_part_of_the_receipt(admin):
    """Only what the server grew comes off: a staff-written base stays, a manual receipt is untouched."""
    _customer("b08_c3", admin)
    _unpaid_receipt("b08_r3", "b08_c3", 10, admin)
    ad = _grown_ad("b08_a3", "b08_c3", "b08_r3", 50, 40, admin)
    assert _money("b08_r3", admin) == (50, 250, 50)
    _refund(ad, {"refundType": "Full"}, "b08-a3-full", admin)
    assert _money("b08_r3", admin) == (10, 50, 10)

    _unpaid_receipt("b08_r3m", "b08_c3", 100, admin)
    manual_ad = _grown_ad("b08_a3m", "b08_c3", "b08_r3m", 100, 0, admin)
    before = _get("receipts", "b08_r3m", admin)
    refunded = _refund(manual_ad, {"refundType": "Full"}, "b08-a3m-full", admin)
    assert refunded["updatedReceipts"] == []
    assert _get("receipts", "b08_r3m", admin) == before


def test_undo_never_grows_a_hand_written_receipt(admin):
    """Growth is derived only on a receipt the server grew: an undo that no longer fits a manual one is refused."""
    _customer("b08_c3u", admin)
    _unpaid_receipt("b08_r3u", "b08_c3u", 100, admin)
    ad = _grown_ad("b08_a3u", "b08_c3u", "b08_r3u", 100, 0, admin)
    refunded = _refund(ad, {"refundType": "Full"}, "b08-a3u-full", admin)
    _grown_ad("b08_a3u_other", "b08_c3u", "b08_r3u", 100, 0, admin)  # the freed balance is used again
    before = _get("receipts", "b08_r3u", admin)
    undo = _mutate("update", "b08_a3u", {"refundType": "None"}, "b08-a3u-undo", admin, refunded["ad"]["lastModified"])
    assert undo.status_code == 409 and undo.json()["detail"] == "Insufficient In Shop receipt balance", undo.text
    assert _get("receipts", "b08_r3u", admin) == before


def _set_receipt_rate(receipt_id, rate):
    with db_conn() as conn:
        row = conn.execute(text("SELECT data_json FROM entities WHERE type='receipts' AND id=:id"), {"id": receipt_id}).first()
        data = json_loads(row[0])
        data["exchangeRate"] = rate
        conn.execute(text("UPDATE entities SET data_json=:d WHERE type='receipts' AND id=:id"),
                     {"d": json_dumps(data), "id": receipt_id})


def test_refund_still_saves_when_the_grown_receipt_cannot_follow(admin):
    """A receipt the reconcile refuses (here a broken stored rate) keeps the refund working as before."""
    _customer("b08_c3r", admin)
    _unpaid_receipt("b08_r3r", "b08_c3r", 0, admin)
    ad = _grown_ad("b08_a3r", "b08_c3r", "b08_r3r", 50, 50, admin)
    _set_receipt_rate("b08_r3r", 0)
    try:
        refunded = _refund(ad, {"refundType": "Full"}, "b08-a3r-full", admin)
        assert refunded["ad"]["data"]["dueAllocations"] == [] and refunded["updatedReceipts"] == []
        assert _get("receipts", "b08_r3r", admin)["data"]["amountUSD"] == 50
    finally:
        _set_receipt_rate("b08_r3r", 5)  # the module shares one database with every later test
    undo = _refund(refunded["ad"], {"refundType": "None"}, "b08-a3r-undo", admin)
    assert undo["ad"]["data"]["dueAllocations"] == [{"receiptId": "b08_r3r", "amountUSD": 50.0}]
    before = _get("receipts", "b08_r3r", admin)
    main.backfill_repair_legacy_unpaid_receipt_overgrowth()
    assert _get("receipts", "b08_r3r", admin) == before


def test_refund_of_a_covered_ad_releases_the_grown_receipt_with_the_company_money(admin):
    """Was: the company's $40 came back but the grown receipt kept $100 and showed it all as customer debt."""
    _customer("b08_c4", admin)
    _create("receipts", "b08_r4", {
        "recordType": "receipt", "customerId": "b08_c4", "amountUSD": 0, "amountLocal": 0, "exchangeRate": 5,
        "status": "Not Paid", "isPaid": False, "deliveryStatus": "Office", "statusDetail": {"notPaidCollection": "office"}}, admin)
    _grown_ad("b08_a4", "b08_c4", "b08_r4", 100, 100, admin)
    covered = _cover_receipt("b08_r4", 4000, "b08-r4-cover", admin)
    ad = covered["updatedAds"][0]
    assert ad["data"]["dueAllocations"] == [{"receiptId": "b08_r4", "amountUSD": 60.0}]
    assert _coverage("b08_r4", admin) == (100, 40, 60)

    refunded = _refund(ad, {"refundType": "Full"}, "b08-a4-full", admin)
    assert refunded["ad"]["data"]["companyFundingAllocations"] == []
    assert refunded["ad"]["data"]["refundDueBaseline"] == [{"receiptId": "b08_r4", "amountUSD": 100.0}]
    assert _coverage("b08_r4", admin) == (0, 0, 0)
    assert [row["id"] for row in refunded["updatedReceipts"]] == ["b08_r4"]

    # Undo restores the whole debt (the returned company money stays returned).
    undo = _refund(refunded["ad"], {"refundType": "None"}, "b08-a4-undo", admin)
    assert undo["ad"]["data"]["dueAllocations"] == [{"receiptId": "b08_r4", "amountUSD": 100.0}]
    assert _coverage("b08_r4", admin) == (100, 0, 100)


def test_refund_of_a_fully_covered_ad_shrinks_the_grown_receipt_too(admin):
    """Was: with no due row left, the receipt the server grew to $100 stayed at $100 after the refund."""
    _customer("b08_c5", admin)
    _create("receipts", "b08_r5", {
        "recordType": "receipt", "customerId": "b08_c5", "amountUSD": 0, "amountLocal": 0, "exchangeRate": 5,
        "status": "Not Paid", "isPaid": False, "deliveryStatus": "Office", "statusDetail": {"notPaidCollection": "office"}}, admin)
    _grown_ad("b08_a5", "b08_c5", "b08_r5", 100, 100, admin)
    covered = _cover_receipt("b08_r5", 10000, "b08-r5-cover", admin)
    ad = covered["updatedAds"][0]
    assert ad["data"]["dueAllocations"] == []
    assert _coverage("b08_r5", admin) == (100, 100, 0)

    refunded = _refund(ad, {"refundType": "Full"}, "b08-a5-full", admin)
    assert refunded["ad"]["data"]["companyFundingAllocations"] == []
    assert _coverage("b08_r5", admin) == (0, 0, 0)
    assert [row["id"] for row in refunded["updatedReceipts"]] == ["b08_r5"]

    before = _get("receipts", "b08_r5", admin)
    main.backfill_repair_legacy_unpaid_receipt_overgrowth()
    assert _get("receipts", "b08_r5", admin) == before


def test_refund_that_would_rewrite_a_closed_month_receipt_is_refused_whole(admin):
    """A closed month's receipt is never rewritten: the refund answers 423 and nothing is written."""
    period = "2019-07"
    _customer("b08_c6", admin)
    _unpaid_receipt("b08_r6", "b08_c6", 0, admin, date=f"{period}-15")
    ad = _grown_ad("b08_a6", "b08_c6", "b08_r6", 50, 50, admin)
    closed = client.post("/api/admin/operations/financial-periods/close",
                         json={"period": period, "forceReason": "refund release period protection"}, cookies=admin)
    assert closed.status_code == 200, closed.text
    try:
        receipt_before = _get("receipts", "b08_r6", admin)
        refused = _mutate("update", "b08_a6", {"refundType": "Full"}, "b08-a6-full", admin, ad["lastModified"])
        assert refused.status_code == 423, refused.text
        assert _get("ads", "b08_a6", admin) == ad
        assert _get("receipts", "b08_r6", admin) == receipt_before
    finally:
        unlocked = client.post(f"/api/admin/operations/financial-periods/{period}/unlock",
                               json={"reason": "restore after refund release test"}, cookies=admin)
        assert unlocked.status_code == 200, unlocked.text
    _refund(ad, {"refundType": "Full"}, "b08-a6-full-open", admin)
    assert _money("b08_r6", admin) == (0, 0, 0)


# server-core-18#5 ------------------------------------------------------------
def _driver_id(admin):
    made = client.post("/api/users", json={"name": "Bug Hunt B08 Driver", "email": DRIVER_EMAIL,
                       "password": "BugHuntB08Driver123!Secure", "role": "Delivery",
                       "permissions": {"deliveries": ["view", "accept", "complete"]}}, cookies=admin)
    assert made.status_code in {200, 409}, made.text
    return next(user["id"] for user in client.get("/api/users", cookies=admin).json() if user["email"] == DRIVER_EMAIL)


def _oldest_driver_ad(tag, admin):
    """A $30 delivery receipt and the OLDEST driver ad on it: the receipt in receiptId, the
    promise only in the dueAmountToUse* mirror, no linkedDeliveryReceiptId, no allocation arrays."""
    customer_id, receipt_id, ad_id = f"b08_c{tag}", f"b08_r{tag}", f"b08_a{tag}"
    _customer(customer_id, admin)
    _create("receipts", receipt_id, {
        "deliveryPersonId": _driver_id(admin), "recordType": "receipt", "customerId": customer_id,
        "amountUSD": 30, "amountLocal": 150, "debtAmountUSD": 30, "debtAmountLocal": 150, "exchangeRate": 5,
        "status": "Not Paid", "isPaid": False, "deliveryStatus": "In Progress",
        "statusDetail": {"notPaidCollection": "delivery"}}, admin)
    stamp = now_ms()
    data = {"id": ad_id, "recordType": "ad", "customerId": customer_id, "paymentStatus": "not_paid", "isPaid": False,
            "collectionMethod": "driver", "receiptId": receipt_id, "amountUSD": 30.0, "amountLocal": 150.0,
            "exchangeRate": 5, "status": "Active", "dueAmountToUseUSD": 30.0,
            "_created": stamp, "_lastModified": stamp, "_deleted": False}
    with db_conn() as conn:
        conn.execute(text("INSERT INTO entities (type,id,data_json,deleted,created_at,created_by,last_modified) "
                          "VALUES ('ads',:i,:d,false,:s,NULL,:s)"), {"i": ad_id, "d": json_dumps(data), "s": stamp})
    return receipt_id, _get("ads", ad_id, admin)


def test_partial_refund_and_undo_of_the_oldest_driver_ad(admin):
    """Was: 400 'Invalid entity id' for the Partial refund and for the undo of any refund."""
    receipt_id, ad = _oldest_driver_ad("7", admin)
    assert main._financial_ad_due_usage(ad["data"], receipt_id) == 3000

    partial = _refund(ad, {"refundType": "Partial", "refundAmount": 10}, "b08-a7-partial", admin)
    saved = partial["ad"]["data"]
    assert saved["dueAllocations"] == [{"receiptId": receipt_id, "amountUSD": 20.0}]
    assert saved["refundDueBaseline"] == [{"receiptId": receipt_id, "amountUSD": 30.0}]
    assert saved["spentUSD"] == 20 and saved["receiptId"] == receipt_id
    assert not saved.get("linkedDeliveryReceiptId")  # provenance is never rewritten

    undo = _refund(partial["ad"], {"refundType": "None"}, "b08-a7-undo", admin)
    assert undo["ad"]["data"]["dueAllocations"] == [{"receiptId": receipt_id, "amountUSD": 30.0}]
    assert undo["ad"]["data"]["status"] == "Active"

    full = _refund(undo["ad"], {"refundType": "Full"}, "b08-a7-full", admin)
    assert full["ad"]["data"]["dueAllocations"] == []
    undo_full = _refund(full["ad"], {"refundType": "None"}, "b08-a7-undo-full", admin)
    assert undo_full["ad"]["data"]["dueAllocations"] == [{"receiptId": receipt_id, "amountUSD": 30.0}]
    # The restored promise still reserves the whole receipt: no second ad can take it.
    assert main._financial_ad_due_usage(undo_full["ad"]["data"], receipt_id) == 3000


def test_a_set_driver_link_stays_authoritative_over_receipt_id():
    """The receiptId fallback is only for rows WITHOUT a link; a set link still decides the due receipt."""
    plan = {"customerId": "b08_c8", "paymentStatus": "not_paid", "collectionMethod": "driver",
            "linkedDeliveryReceiptId": "b08_r8_other", "receiptId": "b08_r8",
            "receiptAllocations": [], "dueAllocations": [{"receiptId": "b08_r8", "amountUSD": 20.0}]}
    with pytest.raises(HTTPException) as refused:
        main._financial_validate_ad_plan(plan, locked_receipts={}, ad_rows=[], current_ad_id="b08_a8")
    assert refused.value.status_code == 400
    assert refused.value.detail == "Due funding must use the linked delivery receipt"
