"""Bug hunt round 5, server/unpaid_receipt_growth.py.

3. Moving an In Shop Not Paid ad to another customer was refused (400 "The unpaid receipt must
   belong to the ad customer") whenever the server had ever grown the old receipt. The move
   releases that growth, and the release was checked against the NEW customer, so the old
   customer's receipt always failed. A receipt that was never grown has nothing to release and
   skipped the check, so the same edit succeeded there. A release may now be on the receipt of the
   ad's customer before the edit. Growth still needs the new customer's receipt, a third customer's
   receipt is still refused, and the new receipt is still checked when the ad is derived.

Users are made here with unique emails; every record made here is soft-deleted at the end.
Run: python -m pytest server/test_bug_hunt_r5_unpaid_receipt_growth.py -q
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
from server.db import db_conn, init_db, json_dumps, json_loads, now_ms
from server.security import PBKDF2_ITERATIONS_DEFAULT, hash_password, new_id
from server.unpaid_receipt_growth import reconcile_unpaid_receipt_debt


client = TestClient(main.app, headers={"Origin": "http://testserver"}, client=("192.0.2.153", 50000))
PW = "BugHuntR5GrowthPassword1!"
TAG = secrets.token_hex(4)
CUSTOMER_DETAIL = "The unpaid receipt must belong to the ad customer"
_MADE: list[tuple[str, str]] = []


def _login(email: str) -> dict[str, str]:
    response = client.post("/api/auth/login", json={"email": email, "password": PW})
    assert response.status_code == 200, response.text
    cookies = {"albayan_session": response.cookies.get("albayan_session")}
    client.cookies.clear()
    return cookies


@pytest.fixture(scope="module")
def admin():
    init_db()
    pw = hash_password(PW, iterations=PBKDF2_ITERATIONS_DEFAULT)
    stamp = now_ms()
    email = f"r5growth-admin-{TAG}@tests.albayanhub.com"
    with db_conn() as conn:
        conn.execute(
            text("INSERT INTO users (id,name,email,role,permissions_json,password_hash,password_salt,"
                 "password_algo,password_iterations,deleted,created_at,created_by,last_modified) "
                 "VALUES (:id,:name,:email,:role,:perm,:h,:s,:a,:i,false,:t,NULL,:t)"),
            {"id": new_id("user"), "name": "admin", "email": email, "role": "Admin", "perm": json_dumps({}),
             "h": pw.hash_hex, "s": pw.salt_hex, "a": pw.algo, "i": pw.iterations, "t": stamp},
        )
    yield _login(email)
    with db_conn() as conn:
        for collection, entity_id in _MADE:
            conn.execute(text("UPDATE entities SET deleted = true WHERE type = :t AND id = :id"),
                         {"t": collection, "id": entity_id})


def _create(admin, collection: str, entity_id: str, data: dict) -> dict:
    response = client.post(f"/api/collections/{collection}", json={"id": entity_id, "data": data}, cookies=admin)
    assert response.status_code == 200, response.text
    _MADE.append((collection, entity_id))
    return response.json()


def _customer(admin) -> str:
    customer_id = f"r5growth_customer_{secrets.token_hex(4)}"
    suffix = int.from_bytes(hashlib.sha256(customer_id.encode()).digest()[:8], "big") % 100_000_000
    _create(admin, "customers", customer_id, {"name": customer_id, "phones": [f"09{suffix:08d}"]})
    return customer_id


def _office_receipt(customer_id: str, amount: int, history: tuple = ()) -> dict:
    """A Not Paid office receipt as the receipt form stores it (5 LYD per USD)."""
    return {
        "recordType": "receipt", "customerId": customer_id, "amountUSD": amount, "amountLocal": amount * 5,
        "debtAmountUSD": amount, "debtAmountLocal": amount * 5, "exchangeRate": 5, "status": "Not Paid",
        "isPaid": False, "deliveryStatus": "Office", "statusDetail": {"notPaidCollection": "office"},
        "editHistory": list(history),
    }


def _stored(collection: str, entity_id: str) -> tuple[dict, int]:
    with db_conn() as conn:
        row = conn.execute(text("SELECT data_json, last_modified FROM entities WHERE type = :t AND id = :id"),
                           {"t": collection, "id": entity_id}).first()
    return json_loads(row[0]), int(row[1])


def _mutate(admin, action: str, ad_id: str, data: dict, expected: int | None = None):
    body = {"action": action, "adId": ad_id, "idempotencyKey": f"{ad_id}-{secrets.token_hex(4)}", "data": data}
    if expected is not None:
        body["expectedLastModified"] = expected
    return client.post("/api/ads/mutate", json=body, cookies=admin)


# ------------------------------------------------------------ 3. through the real ad route

@pytest.mark.parametrize("new_receipt_amount", [100, 50], ids=["new-receipt-has-room", "new-receipt-grows"])
def test_3_moving_a_grown_in_shop_ad_to_another_customer_releases_the_old_receipt(admin, new_receipt_amount):
    """Before: 400 'The unpaid receipt must belong to the ad customer'; A stayed $80, the ad stayed on X."""
    customer_x, customer_y = _customer(admin), _customer(admin)
    receipt_a = f"r5growth_a_{secrets.token_hex(4)}"
    receipt_b = f"r5growth_b_{secrets.token_hex(4)}"
    ad_id = f"r5growth_ad_{secrets.token_hex(4)}"
    created_a = _create(admin, "receipts", receipt_a, _office_receipt(customer_x, 50))
    created_b = _create(admin, "receipts", receipt_b, _office_receipt(customer_y, new_receipt_amount))

    # The In Shop ad needs $80 of A's $50: the server grows A by the $30 shortfall.
    created = _mutate(admin, "create", ad_id, {
        "customerId": customer_x, "paymentStatus": "not_paid", "collectionMethod": "in_shop", "exchangeRate": 5,
        "receiptId": receipt_a, "dueAllocations": [{"receiptId": receipt_a, "amountUSD": 80}],
        "receiptAllocations": [],
        "unpaidReceiptDebtIncrease": {"receiptId": receipt_a, "amountUSD": 30,
                                      "expectedLastModified": created_a["lastModified"]},
    })
    assert created.status_code == 200, created.text
    _MADE.append(("ads", ad_id))
    assert _stored("receipts", receipt_a)[0]["amountUSD"] == 80

    # The ad form clears the allocations when the customer changes in an edit and sends this.
    move = {"customerId": customer_y, "receiptId": receipt_b, "receiptAllocations": [],
            "dueAllocations": [{"receiptId": receipt_b, "amountUSD": 80}]}
    if new_receipt_amount < 80:
        move["unpaidReceiptDebtIncrease"] = {"receiptId": receipt_b, "amountUSD": 80 - new_receipt_amount,
                                             "expectedLastModified": created_b["lastModified"]}
    moved = _mutate(admin, "update", ad_id, move, expected=_stored("ads", ad_id)[1])
    assert moved.status_code == 200, moved.text   # before: 400 CUSTOMER_DETAIL

    ad = _stored("ads", ad_id)[0]
    assert (ad["customerId"], ad["receiptId"]) == (customer_y, receipt_b)
    # A gives back exactly the $30 the server grew for this ad, in both currencies.
    old = _stored("receipts", receipt_a)[0]
    assert (old["customerId"], old["amountUSD"], old["amountLocal"], old["debtAmountUSD"]) == (customer_x, 50, 250, 50)
    released = old["editHistory"][-1]["changes"]
    assert {"field": "Amount (USD)", "from": "$80.00", "to": "$50.00"} in released
    assert {"field": "Funding Ad", "from": "-", "to": ad_id} in released
    # B keeps its own amount when it has room, and grows by exactly the instructed shortfall otherwise.
    assert _stored("receipts", receipt_b)[0]["amountUSD"] == max(new_receipt_amount, 80)


# ------------------------------------------------------------ 3. the boundary of the fix, directly

def _row(entity_id: str, data: dict, last_modified: int = 1) -> dict:
    return {"id": entity_id, "deleted": False, "data_json": json_dumps(data),
            "last_modified": last_modified, "created_by": None}


def _grown(frm: int, to: int, ad_id: str) -> dict:
    """The history row the server writes when an ad grows (or releases) the receipt."""
    return {"editedAt": "2026-11-01T00:00:00Z", "editedBy": "System", "changes": [
        {"field": "Amount (USD)", "from": f"${frm:.2f}", "to": f"${to:.2f}"},
        {"field": "Amount (LYD)", "from": f"{frm * 5:.2f} LYD", "to": f"{to * 5:.2f} LYD"},
        {"field": "Funding Ad", "from": "-", "to": ad_id},
    ]}


def _in_shop_ad(customer_id: str, receipt_id: str, due: int) -> dict:
    return {"customerId": customer_id, "paymentStatus": "not_paid", "collectionMethod": "in_shop",
            "receiptId": receipt_id, "dueAllocations": [{"receiptId": receipt_id, "amountUSD": due}],
            "receiptAllocations": []}


def _reconcile(requested: dict, existing: dict | None, receipts: dict, ad_rows: list, instruction=None):
    ctx = {**main._unpaid_receipt_growth_ctx(), "assert_financial_period_open": lambda *a, **k: None}
    return reconcile_unpaid_receipt_debt(
        None, {"id": "r5growth-actor", "name": "Staff"}, instruction, requested, existing,
        locked_receipts=receipts, ad_rows=ad_rows, ad_id="r5growth-ad", ctx=ctx,
        require_receipt_permission=False,
    )


def test_3_a_release_on_the_previous_customers_receipt_is_prepared():
    """Before: HTTPException(400, CUSTOMER_DETAIL) for the release of A."""
    existing = _in_shop_ad("cust-x", "rcpt-a", 80)
    receipts = {
        "rcpt-a": _row("rcpt-a", _office_receipt("cust-x", 80, (_grown(50, 80, "r5growth-ad"),))),
        "rcpt-b": _row("rcpt-b", _office_receipt("cust-y", 100)),
    }
    moved = {"customerId": "cust-y", "receiptId": "rcpt-b", "receiptAllocations": [],
             "dueAllocations": [{"receiptId": "rcpt-b", "amountUSD": 80}]}
    prepared = _reconcile(moved, existing, receipts, [_row("r5growth-ad", existing)])
    assert [(entry[0], entry[2]["amountUSD"], entry[2]["amountLocal"]) for entry in prepared] == [("rcpt-a", 50, 250)]


def test_3_growth_and_other_customers_receipts_are_still_refused():
    """Guards the boundary of the fix: these were refused before it and still are."""
    moved = {"customerId": "cust-y", "receiptId": "rcpt-b", "receiptAllocations": [],
             "dueAllocations": [{"receiptId": "rcpt-b", "amountUSD": 80}]}
    room_b = _row("rcpt-b", _office_receipt("cust-y", 100))

    # A release on a THIRD customer's receipt (an old row, or a receipt moved since): refused.
    existing = _in_shop_ad("cust-x", "rcpt-a", 80)
    third = _row("rcpt-a", _office_receipt("cust-z", 80, (_grown(50, 80, "r5growth-ad"),)))
    with pytest.raises(HTTPException) as refused:
        _reconcile(moved, existing, {"rcpt-a": third, "rcpt-b": room_b}, [_row("r5growth-ad", existing)])
    assert (refused.value.status_code, refused.value.detail) == (400, CUSTOMER_DETAIL)

    # The previous customer's receipt may only shrink: one that would GROW (other ads hold $70 of
    # its $50) is still refused, even with the exact instruction.
    existing = _in_shop_ad("cust-x", "rcpt-a", 20)
    other = _row("other-ad", _in_shop_ad("cust-x", "rcpt-a", 70))
    short_a = _row("rcpt-a", _office_receipt("cust-x", 50), last_modified=7)
    instruction = {"receiptId": "rcpt-a", "amountUSD": 20, "amountMinorUSD": 2000, "expectedLastModified": 7}
    with pytest.raises(HTTPException) as refused:
        _reconcile(moved, existing, {"rcpt-a": short_a, "rcpt-b": room_b},
                   [_row("r5growth-ad", existing), other], instruction=instruction)
    assert (refused.value.status_code, refused.value.detail) == (400, CUSTOMER_DETAIL)

    # An old ad with no customer never vouches for a receipt with no customer either.
    existing = {**_in_shop_ad("cust-x", "rcpt-a", 80), "customerId": ""}
    nameless = _row("rcpt-a", _office_receipt("", 80, (_grown(50, 80, "r5growth-ad"),)))
    with pytest.raises(HTTPException) as refused:
        _reconcile(moved, existing, {"rcpt-a": nameless, "rcpt-b": room_b}, [_row("r5growth-ad", existing)])
    assert (refused.value.status_code, refused.value.detail) == (400, CUSTOMER_DETAIL)
