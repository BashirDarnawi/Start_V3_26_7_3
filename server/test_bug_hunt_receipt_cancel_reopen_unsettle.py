"""Bug hunt: receipt cancel, covered-receipt reopen and /unsettle driver checks.

Three receipt money routes let a stale link survive:

* Canceling a receipt released only ads whose LIVE due on it was above zero.
  An ad stopped at $0 (or fully refunded) has no live due, but its frozen
  stop/refund baseline still promised money on the receipt, so a later
  re-stop or refund undo put the debt back on the canceled receipt, or was
  refused outright ("Linked receipt is not an In Shop receipt").
* "A canceled receipt the company already covered cannot be reopened" read
  the raw status before {isPaid: true} was normalized into status Paid.
* /unsettle took a soft-deleted account for an unknown legacy driver id.
"""

import os
import secrets

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import text

os.environ.setdefault("DATABASE_URL", "sqlite+pysqlite:///:memory:")

from server import main
from server.db import db_conn, init_db, json_dumps, json_loads, now_ms
from server.security import PBKDF2_ITERATIONS_DEFAULT, hash_password, new_id

client = TestClient(main.app, headers={"Origin": "http://testserver"})
TAG = secrets.token_hex(3)
ADMIN_EMAIL = f"bh-cancel-admin-{TAG}@tests.albayanhub.com"
DRIVER_EMAIL = f"bh-cancel-driver-{TAG}@tests.albayanhub.com"
GONE_DRIVER_EMAIL = f"bh-cancel-gone-driver-{TAG}@tests.albayanhub.com"
PASSWORD = "BugHuntCancel123!"
CLOSED_PERIOD = "2016-08"  # no other test closes or dates records in this month
DRIVER_GRANTS = {"deliveries": ["view", "viewOwn", "accept", "complete"]}


def _seed_user(email: str, role: str, permissions: dict) -> str:
    pw = hash_password(PASSWORD, iterations=PBKDF2_ITERATIONS_DEFAULT)
    uid = new_id("user")
    with db_conn() as conn:
        conn.execute(
            text("INSERT INTO users (id,name,email,role,permissions_json,password_hash,password_salt,password_algo,"
                 "password_iterations,deleted,created_at,created_by,last_modified) VALUES (:id,:name,:email,:role,:perms,"
                 ":hash,:salt,:algo,:iter,false,:now,NULL,:now)"),
            {"id": uid, "name": email.split("@")[0], "email": email, "role": role, "perms": json_dumps(permissions),
             "hash": pw.hash_hex, "salt": pw.salt_hex, "algo": pw.algo, "iter": pw.iterations, "now": now_ms()},
        )
    return uid


def _login(email: str) -> dict[str, str]:
    r = client.post("/api/auth/login", json={"email": email, "password": PASSWORD})
    assert r.status_code == 200, r.text
    cookies = {"albayan_session": r.cookies.get("albayan_session")}
    client.cookies.clear()
    return cookies


@pytest.fixture(scope="module")
def staff():
    init_db()
    admin_id = _seed_user(ADMIN_EMAIL, "Admin", {})
    driver_id = _seed_user(DRIVER_EMAIL, "Delivery", DRIVER_GRANTS)
    return {"admin": _login(ADMIN_EMAIL), "admin_id": admin_id, "driver_id": driver_id}


def _create(collection: str, entity_id: str, data: dict, cookies) -> dict:
    r = client.post(f"/api/collections/{collection}", json={"id": entity_id, "data": data}, cookies=cookies)
    assert r.status_code == 200, r.text
    return r.json()


def _entity(collection: str, entity_id: str, cookies) -> dict:
    r = client.get(f"/api/collections/{collection}/{entity_id}", cookies=cookies)
    assert r.status_code == 200, r.text
    return r.json()


def _patch_receipt(rid: str, data: dict, cookies):
    expected = _entity("receipts", rid, cookies)["lastModified"]
    return client.patch(f"/api/collections/receipts/{rid}", json={"data": data, "expectedLastModified": expected}, cookies=cookies)


def _customer(cid: str, cookies) -> dict:
    return _create("customers", cid, {"name": cid, "phones": [f"09{secrets.randbelow(10**8):08d}"]}, cookies)


def _office_receipt(rid: str, cid: str, amount: float, cookies) -> dict:
    return _create("receipts", rid, {
        "recordType": "receipt", "customerId": cid, "amountUSD": amount, "amountLocal": amount * 5,
        "debtAmountUSD": amount, "debtAmountLocal": amount * 5, "exchangeRate": 5, "status": "Not Paid",
        "isPaid": False, "deliveryStatus": "Office", "statusDetail": {"notPaidCollection": "office"},
    }, cookies)


def _delivery_receipt(rid: str, cid: str, amount: float, driver_id: str, cookies) -> dict:
    # The server assigns the temporary D-number.
    return _create("receipts", rid, {
        "recordType": "receipt", "customerId": cid, "amountUSD": amount, "amountLocal": amount * 5,
        "debtAmountUSD": amount, "debtAmountLocal": amount * 5, "exchangeRate": 5, "status": "Not Paid",
        "isPaid": False, "deliveryStatus": "Needs Delivery", "deliveryPersonId": driver_id,
        "statusDetail": {"notPaidCollection": "delivery"},
    }, cookies)


def _paid_receipt(rid: str, cid: str, amount: float, cookies) -> dict:
    return _create("receipts", rid, {
        "recordType": "receipt", "customerId": cid, "amountUSD": amount, "amountLocal": amount * 5,
        "exchangeRate": 5, "status": "Paid", "isPaid": True, "deliveryStatus": "Office", "payments": [],
    }, cookies)


def _create_ad(ad_id: str, data: dict, cookies) -> dict:
    r = client.post("/api/ads/mutate", json={"action": "create", "adId": ad_id, "idempotencyKey": f"{ad_id}-create", "data": data}, cookies=cookies)
    assert r.status_code == 200, r.text
    return r.json()["ad"]


def _shop_ad(ad_id: str, cid: str, rid: str, due: float, cookies, **extra) -> dict:
    data = {"customerId": cid, "paymentStatus": "not_paid", "collectionMethod": "in_shop", "exchangeRate": 5,
            "receiptId": rid, "dueAllocations": [{"receiptId": rid, "amountUSD": due}], "receiptAllocations": []}
    data.update(extra)
    return _create_ad(ad_id, data, cookies)


def _driver_ad(ad_id: str, cid: str, rid: str, due: float, cookies) -> dict:
    return _create_ad(ad_id, {
        "customerId": cid, "paymentStatus": "not_paid", "collectionMethod": "driver", "exchangeRate": 5,
        "linkedDeliveryReceiptId": rid, "receiptId": rid, "receiptAllocations": [], "mergedPaidAllocations": [],
        "dueAllocations": [{"receiptId": rid, "amountUSD": due}],
    }, cookies)


def _stop(ad_id: str, key: str, spent_minor: int, cookies):
    expected = _entity("ads", ad_id, cookies)["lastModified"]
    return client.post(f"/api/ads/{ad_id}/stop", json={"spentMinorUSD": spent_minor, "customerInformed": False,
                                                       "idempotencyKey": key, "expectedLastModified": expected}, cookies=cookies)


def _update_ad(ad_id: str, key: str, data: dict, cookies):
    expected = _entity("ads", ad_id, cookies)["lastModified"]
    return client.post("/api/ads/mutate", json={"action": "update", "adId": ad_id, "idempotencyKey": key,
                                                "expectedLastModified": expected, "data": data}, cookies=cookies)


def _cover(rid: str, minor: int, key: str, cookies) -> None:
    expected = _entity("receipts", rid, cookies)["lastModified"]
    r = client.post(f"/api/receipts/{rid}/company-coverages",
                    json={"amountMinorUSD": minor, "idempotencyKey": key, "expectedLastModified": expected,
                          "reason": "Bug hunt coverage scenario"}, cookies=cookies)
    assert r.status_code == 200, r.text


def _unsettle(rid: str, key: str, data: dict, expected: int, cookies):
    return client.post(f"/api/receipts/{rid}/unsettle",
                       json={"idempotencyKey": key, "expectedLastModified": expected, "data": data}, cookies=cookies)


def _driver_edit(driver_id: str) -> dict:
    """The production client's 'Status -> Not Paid, collection -> Delivery' edit."""
    return {
        "status": "Not Paid", "isPaid": False,
        "statusDetail": {"paidCollection": "office", "paidDeliveryPersonId": "", "notPaidCollection": "delivery",
                         "allowSerialOverride": False, "refundAction": "", "refundStatus": "", "lostResolution": ""},
        "deliveryStatus": "Needs Delivery", "deliveryPersonId": driver_id, "isReceivedInOffice": False,
        "deliveryPlaceName": "Bug hunt place", "quotedDeliveryFee": 5, "deliveryInstructions": "",
        "amountUSD": 100, "amountLocal": 500, "exchangeRate": 5, "debtAmountLocal": 500, "debtAmountUSD": 100,
        "serialNumber": "", "tempReceiptNo": "",
    }


# ---------------------------------------------------------------- cancel: frozen stop/refund baselines

def test_canceling_an_office_receipt_releases_an_in_shop_ad_stopped_at_zero(staff):
    """Before: the $0-stopped ad kept receiptId and its baseline due on the canceled receipt, so the re-stop 400'd."""
    admin = staff["admin"]
    cid, rid, aid = f"bh_c1_cust_{TAG}", f"bh_c1_rcpt_{TAG}", f"bh_c1_ad_{TAG}"
    _customer(cid, admin)
    _office_receipt(rid, cid, 30, admin)
    _shop_ad(aid, cid, rid, 30, admin)
    zero = _stop(aid, f"bh-c1-stop-zero-{TAG}", 0, admin)
    assert zero.status_code == 200, zero.text
    assert zero.json()["ad"]["data"]["dueAllocations"] == []
    assert zero.json()["ad"]["data"]["stopAllocationBaseline"]["due"] == [{"receiptId": rid, "amountUSD": 30.0}]

    canceled = _patch_receipt(rid, {"status": "Canceled"}, admin)
    assert canceled.status_code == 200, canceled.text

    released = _entity("ads", aid, admin)["data"]
    assert released["stopAllocationBaseline"]["due"] == [], released["stopAllocationBaseline"]
    assert released["receiptId"] == ""
    assert released["dueAllocations"] == []

    # Late Meta spend: the re-stop works and the debt stays receipt-less, the
    # same end state as an ad whose receipt was canceled while its due was live.
    restopped = _stop(aid, f"bh-c1-stop-five-{TAG}", 500, admin)
    assert restopped.status_code == 200, restopped.text
    data = restopped.json()["ad"]["data"]
    assert data["dueAllocations"] == [] and data["receiptId"] == "", data
    assert round(float(data["spentUSD"]), 2) == 5.0
    assert data["paymentStatus"] == "not_paid"


def test_canceling_keeps_the_paid_half_of_a_mixed_frozen_baseline(staff):
    """Before: the $0-stopped paid + due ad kept its frozen due on the canceled receipt; only its paid half may survive."""
    admin = staff["admin"]
    cid, paid, rid, aid = f"bh_c6_cust_{TAG}", f"bh_c6_paid_{TAG}", f"bh_c6_rcpt_{TAG}", f"bh_c6_ad_{TAG}"
    _customer(cid, admin)
    _paid_receipt(paid, cid, 10, admin)
    _office_receipt(rid, cid, 20, admin)
    _shop_ad(aid, cid, rid, 20, admin, receiptAllocations=[{"receiptId": paid, "amountUSD": 10}])
    zero = _stop(aid, f"bh-c6-stop-zero-{TAG}", 0, admin)
    assert zero.status_code == 200, zero.text

    canceled = _patch_receipt(rid, {"status": "Canceled"}, admin)
    assert canceled.status_code == 200, canceled.text

    baseline = _entity("ads", aid, admin)["data"]["stopAllocationBaseline"]
    assert baseline["due"] == [], baseline
    assert baseline["receipt"] == [{"receiptId": paid, "amountUSD": 10.0}]  # paid money is never stripped

    restopped = _stop(aid, f"bh-c6-stop-five-{TAG}", 500, admin)
    assert restopped.status_code == 200, restopped.text
    data = restopped.json()["ad"]["data"]
    assert data["receiptAllocations"] == [{"receiptId": paid, "amountUSD": 5.0}], data
    assert data["dueAllocations"] == [] and data["receiptId"] == ""


def test_canceling_a_delivery_receipt_releases_a_driver_ad_stopped_at_zero(staff):
    """Before: re-stopping the $0-stopped driver ad put a $20 due row back on the canceled delivery receipt."""
    admin = staff["admin"]
    cid, rid, aid = f"bh_c2_cust_{TAG}", f"bh_c2_rcpt_{TAG}", f"bh_c2_ad_{TAG}"
    _customer(cid, admin)
    _delivery_receipt(rid, cid, 100, staff["driver_id"], admin)
    _driver_ad(aid, cid, rid, 80, admin)
    zero = _stop(aid, f"bh-c2-stop-zero-{TAG}", 0, admin)
    assert zero.status_code == 200, zero.text
    assert zero.json()["ad"]["data"]["stopAllocationBaseline"]["due"] == [{"receiptId": rid, "amountUSD": 80.0}]

    canceled = _patch_receipt(rid, {"deliveryStatus": "Canceled", "deliveryCancelReason": "Customer moved away"}, admin)
    assert canceled.status_code == 200, canceled.text
    assert canceled.json()["data"]["deliveryStatus"] == "Canceled"

    released = _entity("ads", aid, admin)["data"]
    assert released["stopAllocationBaseline"]["due"] == [], released["stopAllocationBaseline"]
    assert float(released["dueAmountToUseUSD"] or 0) == 0

    restopped = _stop(aid, f"bh-c2-stop-twenty-{TAG}", 2000, admin)
    assert restopped.status_code == 200, restopped.text
    data = restopped.json()["ad"]["data"]
    assert data["dueAllocations"] == [], data["dueAllocations"]
    assert float(data["dueAmountToUseUSD"] or 0) == 0
    assert round(float(data["spentUSD"]), 2) == 20.0


def test_canceling_an_office_receipt_releases_the_refund_baseline_of_a_fully_refunded_ad(staff):
    """Before: the refund undo rebuilt a due row on the canceled receipt and was refused with 400."""
    admin = staff["admin"]
    cid, rid, aid = f"bh_c3_cust_{TAG}", f"bh_c3_rcpt_{TAG}", f"bh_c3_ad_{TAG}"
    _customer(cid, admin)
    _office_receipt(rid, cid, 10, admin)
    _shop_ad(aid, cid, rid, 10, admin)
    refunded = _update_ad(aid, f"bh-c3-refund-{TAG}", {"refundType": "Full", "refundStatus": "Refunded", "refundAmount": 10}, admin)
    assert refunded.status_code == 200, refunded.text
    assert refunded.json()["ad"]["data"]["dueAllocations"] == []
    assert refunded.json()["ad"]["data"]["refundDueBaseline"] == [{"receiptId": rid, "amountUSD": 10.0}]

    canceled = _patch_receipt(rid, {"status": "Canceled"}, admin)
    assert canceled.status_code == 200, canceled.text

    released = _entity("ads", aid, admin)["data"]
    assert released["refundDueBaseline"] == [], released["refundDueBaseline"]
    assert released["receiptId"] == ""
    assert released["refundType"] == "Full"  # the refund itself is untouched

    undone = _update_ad(aid, f"bh-c3-undo-{TAG}", {"refundType": "None"}, admin)
    assert undone.status_code == 200, undone.text
    data = undone.json()["ad"]["data"]
    assert data["dueAllocations"] == [] and data["receiptId"] == "", data
    assert data["paymentStatus"] == "not_paid"


def test_canceling_an_office_receipt_releases_a_legacy_mirror_ad_stopped_at_zero(staff):
    """Before: an old In Shop row's frozen dueLegacy kept naming the canceled receipt, so the re-stop put $4 of due back on it."""
    admin = staff["admin"]
    cid, rid, aid = f"bh_c4_cust_{TAG}", f"bh_c4_rcpt_{TAG}", f"bh_c4_ad_{TAG}"
    _customer(cid, admin)
    _office_receipt(rid, cid, 10, admin)
    _shop_ad(aid, cid, rid, 10, admin)
    # Old In Shop rows held their debt only in the LYD mirror plus receiptId:
    # no due-allocation row and no linkedDeliveryReceiptId.
    with db_conn() as conn:
        row = conn.execute(text("SELECT data_json,last_modified FROM entities WHERE type='ads' AND id=:id"), {"id": aid}).mappings().first()
        legacy = json_loads(row["data_json"])
        legacy.pop("dueAllocations", None)
        legacy["dueAmountToUseUSD"] = 0
        legacy["dueAmountToUseLYD"] = 50
        legacy["linkedDeliveryReceiptId"] = ""
        modified = int(row["last_modified"]) + 1
        legacy["_lastModified"] = modified
        conn.execute(text("UPDATE entities SET data_json=:data,last_modified=:modified WHERE type='ads' AND id=:id"),
                     {"data": json_dumps(legacy), "modified": modified, "id": aid})
    zero = _stop(aid, f"bh-c4-stop-zero-{TAG}", 0, admin)
    assert zero.status_code == 200, zero.text
    baseline = zero.json()["ad"]["data"]["stopAllocationBaseline"]
    assert baseline["due"] == [] and baseline["dueLegacy"] == 10 and baseline["dueLegacyReceiptId"] == rid, baseline

    canceled = _patch_receipt(rid, {"status": "Canceled"}, admin)
    assert canceled.status_code == 200, canceled.text

    released = _entity("ads", aid, admin)["data"]
    assert released["stopAllocationBaseline"]["dueLegacy"] == 0, released["stopAllocationBaseline"]
    assert released["stopAllocationBaseline"]["dueLegacyReceiptId"] == ""
    assert released["receiptId"] == ""

    restopped = _stop(aid, f"bh-c4-stop-four-{TAG}", 400, admin)
    assert restopped.status_code == 200, restopped.text
    data = restopped.json()["ad"]["data"]
    assert float(data["dueAmountToUseUSD"] or 0) == 0 and data["dueAllocations"] == [], data


def test_canceling_a_receipt_leaves_a_closed_month_ad_linked_only_by_its_baseline_alone(staff):
    """Guard: a closed-month ad that only remembers the receipt in a frozen baseline must not turn the cancel into a 423."""
    admin = staff["admin"]
    cid, rid, aid = f"bh_c5_cust_{TAG}", f"bh_c5_rcpt_{TAG}", f"bh_c5_ad_{TAG}"
    _customer(cid, admin)
    _office_receipt(rid, cid, 10, admin)
    _shop_ad(aid, cid, rid, 10, admin, startDate=f"{CLOSED_PERIOD}-15")
    zero = _stop(aid, f"bh-c5-stop-zero-{TAG}", 0, admin)
    assert zero.status_code == 200, zero.text
    ad_before = _entity("ads", aid, admin)
    closed = client.post("/api/admin/operations/financial-periods/close",
                         json={"period": CLOSED_PERIOD, "forceReason": "bug hunt closed-month guard"}, cookies=admin)
    assert closed.status_code == 200, closed.text
    try:
        canceled = _patch_receipt(rid, {"status": "Canceled"}, admin)
        assert canceled.status_code == 200, canceled.text
        # The closed month is not rewritten; it also forbids the re-stop that
        # would read the stale baseline, so nothing can resurrect the debt.
        ad_after = _entity("ads", aid, admin)
        assert ad_after["lastModified"] == ad_before["lastModified"]
        assert _stop(aid, f"bh-c5-stop-five-{TAG}", 500, admin).status_code == 423
    finally:
        unlocked = client.post(f"/api/admin/operations/financial-periods/{CLOSED_PERIOD}/unlock",
                               json={"reason": "bug hunt closed-month guard restore"}, cookies=admin)
        assert unlocked.status_code == 200, unlocked.text


def test_canceling_a_receipt_is_still_refused_for_a_closed_month_ad_with_live_due(staff):
    """Guard: an ad with LIVE due in a closed month still refuses the cancel (423) instead of being skipped."""
    admin = staff["admin"]
    cid, rid, aid = f"bh_c7_cust_{TAG}", f"bh_c7_rcpt_{TAG}", f"bh_c7_ad_{TAG}"
    _customer(cid, admin)
    _office_receipt(rid, cid, 10, admin)
    _shop_ad(aid, cid, rid, 10, admin, startDate=f"{CLOSED_PERIOD}-16")
    closed = client.post("/api/admin/operations/financial-periods/close",
                         json={"period": CLOSED_PERIOD, "forceReason": "bug hunt closed-month guard"}, cookies=admin)
    assert closed.status_code == 200, closed.text
    try:
        receipt_before = _entity("receipts", rid, admin)
        refused = _patch_receipt(rid, {"status": "Canceled"}, admin)
        assert refused.status_code == 423, refused.text
        assert _entity("receipts", rid, admin)["lastModified"] == receipt_before["lastModified"]
        assert _entity("ads", aid, admin)["data"]["dueAllocations"] == [{"receiptId": rid, "amountUSD": 10.0}]
    finally:
        unlocked = client.post(f"/api/admin/operations/financial-periods/{CLOSED_PERIOD}/unlock",
                               json={"reason": "bug hunt closed-month guard restore"}, cookies=admin)
        assert unlocked.status_code == 200, unlocked.text


# ---------------------------------------------------------------- covered canceled receipt: no reopen

def test_a_covered_canceled_receipt_cannot_be_reopened_by_an_is_paid_only_patch(staff):
    """Before: {isPaid: true} skipped the guard and turned the canceled receipt Paid with the company's $40 inside."""
    admin = staff["admin"]
    cid, rid = f"bh_r1_cust_{TAG}", f"bh_r1_rcpt_{TAG}"
    _customer(cid, admin)
    _office_receipt(rid, cid, 100, admin)
    _cover(rid, 4000, f"bh-r1-cover-{TAG}", admin)
    canceled = _patch_receipt(rid, {"status": "Canceled"}, admin)
    assert canceled.status_code == 200, canceled.text
    before = _entity("receipts", rid, admin)

    reopened = _patch_receipt(rid, {"isPaid": True}, admin)
    assert reopened.status_code == 409 and "reopened" in reopened.text, reopened.text
    after = _entity("receipts", rid, admin)
    assert after["lastModified"] == before["lastModified"]
    assert after["data"]["status"] == "Canceled" and after["data"]["isPaid"] is False

    # isPaid:false keeps the receipt Canceled, so an ordinary save still works.
    kept = _patch_receipt(rid, {"isPaid": False, "note": "kept canceled"}, admin)
    assert kept.status_code == 200, kept.text
    assert kept.json()["data"]["status"] == "Canceled"


# ---------------------------------------------------------------- /unsettle: deleted driver

def test_unsettle_refuses_a_soft_deleted_driver(staff):
    """Before: a deleted Delivery account read as an unknown legacy id, so the job was queued to a driver who cannot sign in."""
    admin = staff["admin"]
    gone_id = _seed_user(GONE_DRIVER_EMAIL, "Delivery", DRIVER_GRANTS)
    deleted = client.patch(f"/api/users/{gone_id}", json={"deleted": True}, cookies=admin)
    assert deleted.status_code == 200, deleted.text
    cid, rid = f"bh_u1_cust_{TAG}", f"bh_u1_rcpt_{TAG}"
    _customer(cid, admin)
    receipt = _paid_receipt(rid, cid, 100, admin)

    refused = _unsettle(rid, f"bh-u1-gone-{TAG}", _driver_edit(gone_id), receipt["lastModified"], admin)
    assert refused.status_code == 400 and "active delivery user" in refused.text, refused.text
    stored = _entity("receipts", rid, admin)
    assert stored["lastModified"] == receipt["lastModified"]
    assert stored["data"]["status"] == "Paid" and stored["data"]["isPaid"] is True

    # An id the users table never knew (legacy rows) still passes, as before.
    legacy = _unsettle(rid, f"bh-u1-legacy-{TAG}", _driver_edit(f"bh_legacy_driver_{TAG}"), receipt["lastModified"], admin)
    assert legacy.status_code == 200, legacy.text
    assert legacy.json()["receipt"]["data"]["deliveryPersonId"] == f"bh_legacy_driver_{TAG}"
