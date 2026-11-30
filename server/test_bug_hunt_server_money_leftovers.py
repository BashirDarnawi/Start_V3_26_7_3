"""Bug hunt u1: server money leftovers noticed by reviewers.

* u1#1  A delivery debt stored only in USD on a receipt whose exchangeRate is the 1 that
  validate_exchange_rate stores for a junk rate: the collection target completed the LYD half
  at that 1 ($50 = 50 LYD), so 485 LYD collected was credited $485 and 0 LYD collected still
  marked the receipt partly paid at the wrong scale. The same USD-only debt with no rate at all
  credited the whole $50 even when nothing was collected. The completion is now refused until
  the office records the receipt's rate, as for a linked-ad debt.
* u1#2  An old Delivered receipt keeps its customer's remaining debt only in its stored
  customerOutstandingUSD (no debtAmountUSD; amountUSD is the collected cash). An ordinary edit
  that touched a money field (an old row without isPaid gets isPaid false on every save)
  recomputed the summary as gross - covered - collected with gross = that cash: the debt became 0.
  Such a summary is now kept as stored.

u1#3 (a stop zeroing an unpriced LYD due mirror) is not changed here: see the bug-hunt report.
Old stored shapes are written raw (docs/DATA_COMPATIBILITY.md). Every record made here is
soft-deleted at the end.
Run: python -m pytest server/test_bug_hunt_server_money_leftovers.py -q
"""

import hashlib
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
from server import financial_core
from server.db import db_conn, init_db, json_dumps, json_loads, now_ms
from server.financial_compatibility import receipt_customer_outstanding_minor
from server.security import PBKDF2_ITERATIONS_DEFAULT, hash_password, new_id


client = TestClient(main.app, headers={"Origin": "http://testserver"}, client=("192.0.2.93", 50000))
PW = "BugHuntU1MoneyLeftovers1!"
TAG = secrets.token_hex(4)
RECEIPTS = "/api/collections/receipts"
PROOF = "data:image/jpeg;base64,YQ=="
DEBT_RATE_REFUSAL = "Delivery debt has no usable exchange rate; the office must set the receipt's exchange rate first"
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
    email = f"u1money-{name}-{TAG}@tests.albayanhub.com"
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


def _number() -> str:
    return str(secrets.randbelow(9 * 10**8) + 10**8)


def _customer(actors, slug: str) -> str:
    customer_id = f"u1money_{slug}_{TAG}"
    suffix = int.from_bytes(hashlib.sha256(customer_id.encode("utf-8")).digest()[:8], "big") % 100_000_000
    created = client.post("/api/collections/customers", json={"id": customer_id, "data": {
        "name": customer_id, "phones": [f"09{suffix:08d}"]}}, cookies=actors["admin"]["cookies"])
    assert created.status_code == 200, created.text
    _MADE.append(customer_id)
    return customer_id


def _raw(collection: str, entity_id: str, data: dict, actors) -> int:
    """Old-format rows go in exactly as stored, never through today's create API."""
    stamp = now_ms()
    with db_conn() as conn:
        conn.execute(
            text("INSERT INTO entities (type,id,data_json,deleted,created_at,created_by,last_modified) "
                 "VALUES (:type,:id,:data,false,:t,:by,:t)"),
            {"type": collection, "id": entity_id, "data": json_dumps({"id": entity_id, **data}),
             "t": stamp, "by": actors["admin"]["id"]},
        )
    _MADE.append(entity_id)
    return stamp


def _stored(collection: str, entity_id: str) -> dict:
    with db_conn() as conn:
        row = conn.execute(text("SELECT data_json FROM entities WHERE type=:t AND id=:id"),
                           {"t": collection, "id": entity_id}).mappings().first()
    return json_loads(row["data_json"])


def _get(actors, collection: str, entity_id: str) -> dict:
    response = client.get(f"/api/collections/{collection}/{entity_id}", cookies=actors["admin"]["cookies"])
    assert response.status_code == 200, response.text
    return response.json()


def _patch(actors, who: str, receipt_id: str, data: dict):
    return client.patch(f"{RECEIPTS}/{receipt_id}", json={"data": data}, cookies=actors[who]["cookies"])


# ---------------------------------------------------------------- u1#1: a USD-only delivery debt is never priced at 1

def _usd_only_d_receipt(actors, customer_id: str, receipt_id: str, rate) -> None:
    data = {
        "recordType": "receipt", "customerId": customer_id, "status": "Not Paid", "isPaid": False,
        "amountUSD": 50, "debtAmountUSD": 50, "statusDetail": {"notPaidCollection": "delivery"},
        "tempReceiptNo": "D" + _number(), "receiptType": "DELIVERY_TEMP", "deliveryStatus": "Needs Delivery",
        "deliveryPersonId": actors["driver"]["id"], "payments": [],
    }
    if rate != "missing":
        data["exchangeRate"] = rate
    _raw("receipts", receipt_id, data, actors)
    accepted = _patch(actors, "driver", receipt_id, {"deliveryStatus": "In Progress"})
    assert accepted.status_code == 200, accepted.text


def _complete(actors, receipt_id: str, collected: float):
    return _patch(actors, "driver", receipt_id, {
        "deliveryStatus": "Delivered", "finalReceiptNo": _number(), "receiptImage": PROOF,
        "amountCollectedFromCustomer": collected, "actualDeliveryFeeCollected": 0,
        "payments": [{"method": "Cash (LYD)", "amount": collected, "rate": 1, "rate2": 1,
                      "collectionType": "delivery"}] if collected else [],
    })


@pytest.mark.parametrize(
    "rate, collected",
    [
        (1.0, 485),  # before: 200, Paid, amountUSD 485.0 (the target invented 50 LYD at rate 1)
        (1.0, 0),  # before: 200, UNDERPAID against an invented 50 LYD debt
        ("missing", 0),  # before: 200, Paid, PAID_EXACT, amountUSD 50.0 for nothing collected
    ],
    ids=["rate-1-cash", "rate-1-nothing", "no-rate-nothing"],
)
def test_a_usd_only_delivery_debt_with_no_trusted_rate_is_refused(actors, rate, collected):
    """485 LYD collected on a $50 debt stored with the junk rate 1 was credited as $485."""
    customer_id = _customer(actors, f"usd_only_{'one' if rate == 1.0 else 'none'}_{collected}")
    receipt_id = f"u1money_usd_only_{'one' if rate == 1.0 else 'none'}_{collected}_{TAG}"
    _usd_only_d_receipt(actors, customer_id, receipt_id, rate)

    refused = _complete(actors, receipt_id, collected)
    assert refused.status_code == 409, refused.text
    assert refused.json()["detail"] == DEBT_RATE_REFUSAL
    stored = _stored("receipts", receipt_id)
    assert stored["deliveryStatus"] == "In Progress" and stored["status"] == "Not Paid"
    assert float(stored["amountUSD"]) == 50.0 and "amountCollectedFromCustomer" not in stored

    # Once the office records the real rate, the same cash pays exactly the debt.
    fixed = _patch(actors, "admin", receipt_id, {"exchangeRate": 9.7})
    assert fixed.status_code == 200, fixed.text
    done = _complete(actors, receipt_id, 485)
    assert done.status_code == 200, done.text
    saved = done.json()["data"]
    assert saved["paymentResult"] == "PAID_EXACT" and saved["status"] == "Paid"
    assert float(saved["amountUSD"]) == 50.0 and float(saved["debtAmountLocal"]) == 485.0


def test_the_collection_target_never_completes_a_debt_pair_at_rate_one():
    """_complete_pair priced the missing LYD half of a $50 debt at the junk rate 1: a 50 LYD target."""
    receipt = {"customerId": "u1money_unit_c", "status": "Not Paid", "isPaid": False, "debtAmountUSD": 50,
               "tempReceiptNo": "D7300002", "receiptType": "DELIVERY_TEMP", "deliveryStatus": "In Progress"}
    junk = main._financial_delivery_collection_target("u1money_unit_r", {**receipt, "exchangeRate": 1.0}, [])
    assert (junk["usdMinor"], junk["localMinor"]) == (5000, 0)  # before: (5000, 5000)
    lyd_only = {**receipt, "debtAmountUSD": None, "debtAmountLocal": 485, "exchangeRate": 1.0}
    target = main._financial_delivery_collection_target("u1money_unit_r", lyd_only, [])
    assert (target["usdMinor"], target["localMinor"]) == (0, 48500)  # before: (48500, 48500)
    # A real rate still completes the pair.
    real = main._financial_delivery_collection_target("u1money_unit_r", {**receipt, "exchangeRate": 9.7}, [])
    assert (real["usdMinor"], real["localMinor"]) == (5000, 48500)


# ---------------------------------------------------------------- u1#2: a stored-only debt summary survives an edit

def test_an_edit_keeps_the_stored_debt_of_an_old_delivered_covered_receipt(actors):
    """An old Delivered receipt owing $40 only in customerOutstandingUSD: a notes edit wrote 0."""
    customer_id = _customer(actors, "stored_only_debt")
    receipt_id = f"u1money_stored_only_{TAG}"
    _raw("receipts", receipt_id, {  # saved before debtAmountUSD and isPaid were stored
        "recordType": "receipt", "customerId": customer_id, "status": "Not Paid",
        "amountUSD": 40, "amountLocal": 200, "exchangeRate": 5, "companyCoveredUSD": 20,
        "customerOutstandingUSD": 40, "deliveryStatus": "Delivered", "paymentResult": "UNDERPAID",
        "amountCollectedFromCustomer": 200, "statusDetail": {"notPaidCollection": "delivery"},
        "receiptNo": _number(), "payments": [],
    }, actors)
    assert receipt_customer_outstanding_minor(_stored("receipts", receipt_id)) is None  # nothing can derive it

    edited = _patch(actors, "admin", receipt_id, {"status": "Not Paid", "notes": "called the customer"})
    assert edited.status_code == 200, edited.text
    stored = _stored("receipts", receipt_id)
    assert stored["customerOutstandingUSD"] == 40  # before: 0.0
    assert stored["amountUSD"] == 40 and stored["companyCoveredUSD"] == 20
    assert stored.get("debtAmountUSD") is None  # the missing debt is never guessed
    assert _get(actors, "receipts", receipt_id)["data"]["customerOutstandingUSD"] == 40

    # A receipt with its explicit debt keeps recomputing the summary as before.
    rated_id = f"u1money_stored_rated_{TAG}"
    _raw("receipts", rated_id, {
        "recordType": "receipt", "customerId": customer_id, "status": "Not Paid",
        "amountUSD": 40, "amountLocal": 200, "debtAmountUSD": 100, "debtAmountLocal": 500, "exchangeRate": 5,
        "companyCoveredUSD": 20, "customerOutstandingUSD": 7, "deliveryStatus": "Delivered",
        "paymentResult": "UNDERPAID", "amountCollectedFromCustomer": 200,
        "statusDetail": {"notPaidCollection": "delivery"}, "receiptNo": _number(), "payments": [],
    }, actors)
    edited = _patch(actors, "admin", rated_id, {"status": "Not Paid", "notes": "called the customer"})
    assert edited.status_code == 200, edited.text
    assert _stored("receipts", rated_id)["customerOutstandingUSD"] == 40  # 100 - 20 - 40


def test_the_settlement_truth_keeps_an_underivable_summary():
    from server.settlement_truth import apply_coverage_settlement_truth

    old = {"status": "Not Paid", "deliveryStatus": "Delivered", "amountUSD": 40, "amountLocal": 200,
           "exchangeRate": 5, "companyCoveredUSD": 20, "customerOutstandingUSD": 40}
    merged = {**old, "isPaid": False}
    apply_coverage_settlement_truth(old, merged, due_total=financial_core._financial_due_total)
    assert merged["customerOutstandingUSD"] == 40  # before: 0.0
    # Not yet delivered: amountUSD is still the promise, so the summary is derived as before.
    office = {**old, "deliveryStatus": "Needs Delivery", "customerOutstandingUSD": 3}
    merged = {**office, "isPaid": False}
    apply_coverage_settlement_truth(office, merged, due_total=financial_core._financial_due_total)
    assert merged["customerOutstandingUSD"] == 20.0
