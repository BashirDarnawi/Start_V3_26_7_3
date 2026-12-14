"""Bug hunt round 5, server/unpaid_receipt_payment_plan.py.

2. The round-4 fix for the covered-receipt reopen guard only moved normalize_receipt_paid_pair
   ahead of the guard in main.py. The normalizer derived status Paid from isPaid:true only when
   the request had no status key, and the guard tests the request's status for exactly "Paid" or
   "Not Paid". So {status: "", isPaid: true}, {status: null, isPaid: true} or
   {status: "paid", isPaid: true} got past the guard: a canceled receipt the company had covered
   was stored with that status and isPaid true, its company dollars counted in its pot again and
   a new Paid ad could draw its customer cash. A blank or invented status ("Foo") also moved the
   receipt out of Canceled, so the next plain {status: "Not Paid"} met no guard at all.
   Now a blank or null status asks for no change (isPaid then sets the status, as when status is
   absent), a case or spacing variant of a known status counts as that status, and any other
   status is refused unless it is the value already stored, so old rows stay editable.
   A Lost receipt resolved as paid ({status: Lost, isPaid: true}, sent by the form) still saves.
   {deliveryStatus: Delivered, amountCollectedFromCustomer} cannot reopen the same receipt either:
   main.py checks the covered-reopen rule again after the delivery completion truth wrote the status.

Users are made here with unique emails; every record made here is soft-deleted at the end.
Run: python -m pytest server/test_bug_hunt_r5_unpaid_receipt_payment_plan.py -q
"""

import hashlib
import os
import secrets
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent.parent))
os.environ.setdefault("DATABASE_URL", "sqlite+pysqlite:///:memory:")

import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient
from sqlalchemy import text

import server.main as main
from server.db import db_conn, init_db, json_dumps, now_ms
from server.security import PBKDF2_ITERATIONS_DEFAULT, hash_password, new_id
from server.unpaid_receipt_payment_plan import normalize_receipt_paid_pair


client = TestClient(main.app, headers={"Origin": "http://testserver"}, client=("192.0.2.172", 50000))
PW = "BugHuntR5UnpaidPlanPassword1!"
TAG = secrets.token_hex(4)
RECEIPTS = "/api/collections/receipts"
_MADE: list[tuple[str, str]] = []

CANCELED = {"status": "Canceled", "isPaid": False}


def _normalized(old: dict, updates: dict) -> dict:
    out = dict(updates)
    normalize_receipt_paid_pair(old, out)
    return out


# ---- 2. unit: what the normalizer hands the reopen guard ---------------------------------------

@pytest.mark.parametrize("blank", ["", "   ", None])
def test_2_a_blank_or_null_status_beside_is_paid_true_becomes_paid(blank):
    # Before: the status key was present, so nothing was derived and the pair stayed ("", True).
    assert _normalized(CANCELED, {"status": blank, "isPaid": True}) == {"status": "Paid", "isPaid": True}


@pytest.mark.parametrize("blank", ["", "   ", None])
def test_2_a_blank_or_null_status_asks_for_no_change(blank):
    # Before: {status: ""} stored a blank status, moving the receipt out of Canceled.
    assert _normalized(CANCELED, {"status": blank, "note": "kept"}) == {"note": "kept"}
    # isPaid false keeps the closed status, as it does when status is absent.
    assert _normalized(CANCELED, {"status": blank, "isPaid": False}) == {"status": "Canceled", "isPaid": False}


@pytest.mark.parametrize("raw, canonical, paid", [
    ("paid", "Paid", True), ("PAID", "Paid", True), (" Paid ", "Paid", True),
    ("not paid", "Not Paid", False), ("NOT PAID", "Not Paid", False), (" Not Paid", "Not Paid", False),
    ("canceled", "Canceled", None), ("LOST", "Lost", None),
])
def test_2_a_case_or_spacing_variant_is_the_known_status(raw, canonical, paid):
    # Before: "paid" was stored as is, so the guard's exact "Paid" test never matched it.
    out = _normalized(CANCELED, {"status": raw})
    assert out["status"] == canonical
    if paid is None:
        assert "isPaid" not in out
    else:
        assert out["isPaid"] is paid


def test_2_a_folded_status_still_has_to_agree_with_is_paid():
    # Before: {status: "paid", isPaid: false} was not "contradictory" (exact compare) and was stored.
    with pytest.raises(HTTPException) as exc:
        _normalized({"status": "Not Paid", "isPaid": False}, {"status": "paid", "isPaid": False})
    assert exc.value.status_code == 400 and "agree" in str(exc.value.detail)


@pytest.mark.parametrize("invented", ["Foo", "Cancelled", "unpaid", "not_paid", "Paid!", 1, True])
def test_2_an_invented_status_is_refused_but_an_old_rows_own_status_is_kept(invented):
    # Before: any string was stored, so a covered canceled receipt could step out of Canceled.
    with pytest.raises(HTTPException) as exc:
        _normalized(CANCELED, {"status": invented, "isPaid": True})
    assert exc.value.status_code == 400
    with pytest.raises(HTTPException):
        _normalized(CANCELED, {"status": invented})
    # The receipt form sends the stored status back when no status tab is clicked: an old row
    # whose historical status is outside the known set still saves, unchanged.
    old = {"status": invented, "isPaid": False}
    assert _normalized(old, {"status": invented, "note": "n"}) == {"status": invented, "note": "n"}


# ---- 2. API: the real PATCH on a covered canceled receipt -------------------------------------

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
    email = f"r5plan-{name}-{TAG}@tests.albayanhub.com"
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
        # A clerk who holds receipts.edit: the finding's attacker.
        "clerk": _user("clerk", "Employee", {"receipts": ["view", "add", "edit"], "customers": ["view", "add"],
                                             "ads": ["view", "add", "edit"]}),
    }
    yield out
    with db_conn() as conn:
        for collection, entity_id in _MADE:
            conn.execute(text("UPDATE entities SET deleted = true WHERE type = :t AND id = :id"),
                         {"t": collection, "id": entity_id})


def _entity(entity_id: str, cookies) -> dict:
    response = client.get(f"{RECEIPTS}/{entity_id}", cookies=cookies)
    assert response.status_code == 200, response.text
    return response.json()


def _patch(entity_id: str, data: dict, cookies):
    expected = _entity(entity_id, cookies)["lastModified"]
    return client.patch(f"{RECEIPTS}/{entity_id}", json={"data": data, "expectedLastModified": expected},
                        cookies=cookies)


def _customer(admin) -> str:
    customer_id = f"r5plan_customer_{secrets.token_hex(4)}"
    suffix = int.from_bytes(hashlib.sha256(customer_id.encode()).digest()[:8], "big") % 100_000_000
    created = client.post("/api/collections/customers", json={"id": customer_id, "data": {
        "name": customer_id, "phones": [f"09{suffix:08d}"]}}, cookies=admin)
    assert created.status_code == 200, created.text
    _MADE.append(("customers", customer_id))
    return customer_id


def _office_receipt(admin, customer_id: str, **extra) -> str:
    receipt_id = f"r5plan_receipt_{secrets.token_hex(4)}"
    data = {
        "recordType": "receipt", "customerId": customer_id, "amountUSD": 100, "amountLocal": 500,
        "debtAmountUSD": 100, "debtAmountLocal": 500, "exchangeRate": 5, "status": "Not Paid",
        "isPaid": False, "deliveryStatus": "Office", "statusDetail": {"notPaidCollection": "office"},
    }
    data.update(extra)
    created = client.post(RECEIPTS, json={"id": receipt_id, "data": data}, cookies=admin)
    assert created.status_code == 200, created.text
    _MADE.append(("receipts", receipt_id))
    return receipt_id


def _covered_canceled_receipt(actors) -> tuple[str, str]:
    """An office receipt of $100, $40 of it covered by the company, then canceled."""
    admin = actors["admin"]["cookies"]
    customer_id = _customer(admin)
    receipt_id = _office_receipt(admin, customer_id)
    expected = _entity(receipt_id, admin)["lastModified"]
    covered = client.post(f"/api/receipts/{receipt_id}/company-coverages", json={
        "amountMinorUSD": 4000, "idempotencyKey": f"r5plan-cover-{receipt_id}", "expectedLastModified": expected,
        "reason": "Bug hunt coverage scenario"}, cookies=admin)
    assert covered.status_code == 200, covered.text
    canceled = _patch(receipt_id, {"status": "Canceled"}, admin)
    assert canceled.status_code == 200, canceled.text
    data = canceled.json()["data"]
    assert data["status"] == "Canceled" and data["isPaid"] is False
    assert float(data["companyCoveredUSD"]) == 40.0
    return customer_id, receipt_id


@pytest.mark.parametrize("body", [
    {"status": "", "isPaid": True},
    {"status": None, "isPaid": True},
    {"status": "paid", "isPaid": True},
    {"status": "PAID", "isPaid": True},
    {"status": "pAiD"},  # sanitize_json already trims spaces, so only the case is left to fold
    {"status": "not paid", "isPaid": False},
    {"status": "NOT PAID"},
])
def test_2_a_covered_canceled_receipt_is_not_reopened_by_a_blank_null_or_lowercase_status(actors, body):
    """Before: 200, the receipt stored as (blank/lowercase, isPaid true) with the company's $40 in its pot."""
    clerk = actors["clerk"]["cookies"]
    customer_id, receipt_id = _covered_canceled_receipt(actors)
    before = _entity(receipt_id, clerk)

    reopened = _patch(receipt_id, body, clerk)
    assert reopened.status_code == 409 and "reopened" in reopened.text, reopened.text
    after = _entity(receipt_id, clerk)
    assert after["lastModified"] == before["lastModified"]
    assert after["data"]["status"] == "Canceled" and after["data"]["isPaid"] is False
    assert after["data"]["amountUSD"] == before["data"]["amountUSD"]

    # Its customer cash stays out of reach of a new Paid ad.
    ad_id = f"r5plan_ad_{secrets.token_hex(4)}"
    funded = client.post("/api/ads/mutate", json={"action": "create", "adId": ad_id, "idempotencyKey": f"{ad_id}-create",
                                                  "data": {"customerId": customer_id, "paymentStatus": "paid", "exchangeRate": 5,
                                                           "receiptAllocations": [{"receiptId": receipt_id, "amountUSD": 60}]}},
                         cookies=clerk)
    if funded.status_code == 200:
        _MADE.append(("ads", ad_id))
    assert funded.status_code == 400 and "paid receipts" in funded.text, funded.text


def test_2_a_blank_or_invented_status_cannot_step_a_covered_canceled_receipt_out_of_canceled(actors):
    """Before: {status: ""} stored a blank status, after which a plain {status: "Not Paid"} met no guard."""
    clerk = actors["clerk"]["cookies"]
    _customer_id, receipt_id = _covered_canceled_receipt(actors)

    blank = _patch(receipt_id, {"status": "", "note": "blank status"}, clerk)
    assert blank.status_code == 200, blank.text
    assert blank.json()["data"]["status"] == "Canceled"
    for invented in ("Foo", "Cancelled", "unpaid"):
        refused = _patch(receipt_id, {"status": invented}, clerk)
        assert refused.status_code == 400, refused.text
    assert _entity(receipt_id, clerk)["data"]["status"] == "Canceled"

    for step in ({"status": "Not Paid"}, {"status": "Paid"}):
        reopened = _patch(receipt_id, step, clerk)
        assert reopened.status_code == 409 and "reopened" in reopened.text, reopened.text
    data = _entity(receipt_id, clerk)["data"]
    assert data["status"] == "Canceled" and data["isPaid"] is False and float(data["companyCoveredUSD"]) == 40.0


def test_2_a_lost_receipt_resolved_as_paid_still_saves_and_stays_unspendable(actors):
    """The form sends {status: Lost, isPaid: true} for a lost receipt the customer paid. Closed to
    closed is no reopen: it saves (a lowercase "lost" folds), and no Paid ad can draw on it."""
    clerk = actors["clerk"]["cookies"]
    customer_id, receipt_id = _covered_canceled_receipt(actors)
    saved = _patch(receipt_id, {"status": "lost", "isPaid": True,
                                "statusDetail": {"notPaidCollection": "office", "lostResolution": "paid"}}, clerk)
    assert saved.status_code == 200, saved.text
    assert saved.json()["data"]["status"] == "Lost" and saved.json()["data"]["isPaid"] is True
    ad_id = f"r5plan_ad_{secrets.token_hex(4)}"
    funded = client.post("/api/ads/mutate", json={"action": "create", "adId": ad_id, "idempotencyKey": f"{ad_id}-create",
                                                  "data": {"customerId": customer_id, "paymentStatus": "paid", "exchangeRate": 5,
                                                           "receiptAllocations": [{"receiptId": receipt_id, "amountUSD": 10}]}},
                         cookies=clerk)
    if funded.status_code == 200:
        _MADE.append(("ads", ad_id))
    assert funded.status_code == 400 and "paid receipts" in funded.text, funded.text


@pytest.mark.parametrize("body", [
    {"deliveryStatus": "Delivered", "amountCollectedFromCustomer": 500},
    {"deliveryStatus": "Delivered", "amountCollectedFromCustomer": 500, "status": "Canceled"},
])
def test_2_a_delivery_completion_cannot_reopen_a_covered_canceled_receipt(actors, body):
    """Same harm, no status in play: main.py's completion truth writes status Paid AFTER the reopen
    guard read the request, so the receipt became Paid with amountUSD 100 beside the company's $40."""
    clerk = actors["clerk"]["cookies"]
    _customer_id, receipt_id = _covered_canceled_receipt(actors)
    before = _entity(receipt_id, clerk)
    reopened = _patch(receipt_id, body, clerk)
    assert reopened.status_code == 409 and "reopened" in reopened.text, reopened.text
    after = _entity(receipt_id, clerk)
    assert after["lastModified"] == before["lastModified"]
    assert after["data"]["status"] == "Canceled" and after["data"]["isPaid"] is False


def test_2_an_old_receipts_own_status_still_saves_but_cannot_be_swapped_for_an_invented_one(actors):
    """An old row with a historical status ("unpaid") keeps saving when the form echoes it back."""
    admin = actors["admin"]["cookies"]
    receipt_id = f"r5plan_legacy_{secrets.token_hex(4)}"
    stamp = now_ms()
    legacy = {"id": receipt_id, "recordType": "receipt", "customerId": _customer(admin), "amountUSD": 10,
              "amountLocal": 50, "exchangeRate": 5, "status": "unpaid", "isPaid": False, "deliveryStatus": "Office",
              "statusDetail": {"notPaidCollection": "office"}, "payments": [], "_created": stamp, "_lastModified": stamp}
    with db_conn() as conn:
        conn.execute(text("INSERT INTO entities (type,id,data_json,deleted,created_at,created_by,last_modified) "
                          "VALUES ('receipts',:id,:data,false,:t,:by,:t)"),
                     {"id": receipt_id, "data": json_dumps(legacy), "t": stamp, "by": actors["admin"]["id"]})
    _MADE.append(("receipts", receipt_id))

    echoed = _patch(receipt_id, {"status": "unpaid", "isPaid": False, "note": "echo"}, admin)
    assert echoed.status_code == 200, echoed.text
    assert echoed.json()["data"]["status"] == "unpaid" and echoed.json()["data"]["note"] == "echo"

    invented = _patch(receipt_id, {"status": "pending"}, admin)
    assert invented.status_code == 400, invented.text
    assert _entity(receipt_id, admin)["data"]["status"] == "unpaid"
