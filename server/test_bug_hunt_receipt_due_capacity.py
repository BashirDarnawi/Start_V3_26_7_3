"""Bug hunt f05: a Driver ad holding the ad form's full D# credit completes on an exact collection.

getDeliveryReceiptDueUsage (src/08-data-audit.js) offers a Not Paid delivery receipt's due credit
to a Driver ad. The ad save lets the ad reserve the receipt's USD figure (_financial_due_total), but
the driver's completion credits the collected LYD at the receipt's own rate
(apply_delivery_completion_truth), and the receipt form rounds the USD figure UP: Cash (LYD) 700 at
Rate 2 = 9.7 promises $72.18 while an exact 700 LYD credits $72.16. So the client offers the smaller
figure; scripts/bughunt/receipt-usage-money-display.test.js pins what it offers for the receipts
below. This module shows on the real API that:

* an ad holding that full credit completes on the exact collection (Paid, PAID_EXACT): $72.16 for the
  Cash plan, and the whole $72.18 for a Bank Transfer (LYD) plan (Rate 1 = 0, so no LYD is stored and
  the completion rebuilds 700.15 LYD from the USD), where the form used to offer $0;
* an ad holding the Cash plan's promised $72.18, which the ad save accepts, strands the same
  completion with a 409 until the office edits the ad. When the server credits the debt's own USD on
  an exact collection this stops failing; only then may the client offer debtAmountUSD there.

Users are made here with unique emails; every record made here is soft-deleted at the end.
Run: python -m pytest server/test_bug_hunt_receipt_due_capacity.py -q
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
from server.db import db_conn, init_db, json_dumps, now_ms
from server.security import PBKDF2_ITERATIONS_DEFAULT, hash_password, new_id


client = TestClient(main.app, headers={"Origin": "http://testserver"}, client=("192.0.2.157", 50000))
PW = "BugHuntF05CapacityPassword1!"
TAG = secrets.token_hex(4)
RECEIPTS = "/api/collections/receipts"
PROOF = "data:image/jpeg;base64,YQ=="
_MADE: list[str] = []

# One 700 row at Rate 2 = 9.7, as the receipt form saves a temp D receipt: 700 / 9.7 = 72.1649 is
# ceiled to 72.17 and the total gains its extra cent, so $72.18. Rate 1 decides the stored LYD.
CASH = {"method": "Cash (LYD)", "amount": 700, "rate": 1, "rate2": 9.7, "collectionType": "delivery"}
BANK = {"method": "Bank Transfer (LYD)", "amount": 700, "rate": 0, "rate2": 9.7, "collectionType": "delivery"}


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
    email = f"f05capacity-{name}-{TAG}@tests.albayanhub.com"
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
    # Soft-delete everything made here so later modules never see these jobs.
    with db_conn() as conn:
        for entity_id in _MADE:
            conn.execute(text("UPDATE entities SET deleted = true WHERE id = :id"), {"id": entity_id})


def _number() -> str:
    return str(secrets.randbelow(9 * 10**8) + 10**8)


def _customer(actors, slug: str) -> str:
    customer_id = f"f05capacity_{slug}_{TAG}"
    suffix = int.from_bytes(hashlib.sha256(customer_id.encode("utf-8")).digest()[:8], "big") % 100_000_000
    created = client.post("/api/collections/customers", json={"id": customer_id, "data": {
        "name": customer_id, "phones": [f"09{suffix:08d}"]}}, cookies=actors["admin"]["cookies"])
    assert created.status_code == 200, created.text
    _MADE.append(customer_id)
    return customer_id


def _d_receipt(actors, customer_id: str, row: dict, local: float) -> dict:
    body = {
        "recordType": "receipt", "customerId": customer_id, "status": "Not Paid", "isPaid": False,
        "statusDetail": {"notPaidCollection": "delivery"}, "tempReceiptNo": "D" + _number(),
        "receiptType": "DELIVERY_TEMP", "deliveryStatus": "Needs Delivery",
        "deliveryPersonId": actors["driver"]["id"], "isReceivedInOffice": False, "payments": [],
        "plannedPayments": [row], "paymentMethod": row["method"], "exchangeRate": 9.7,
        "amountUSD": 72.18, "amountLocal": local, "debtAmountUSD": 72.18, "debtAmountLocal": local,
    }
    created = client.post(RECEIPTS, json={"data": body}, cookies=actors["admin"]["cookies"])
    assert created.status_code == 200, created.text
    _MADE.append(created.json()["id"])
    return created.json()


def _driver_ad(actors, customer_id: str, receipt_id: str, due: float) -> None:
    ad_id = f"f05capacity_ad_{secrets.token_hex(4)}"
    created = client.post("/api/ads/mutate", json={
        "action": "create", "adId": ad_id, "idempotencyKey": f"{ad_id}-create",
        "data": {
            "customerId": customer_id, "paymentStatus": "not_paid", "collectionMethod": "driver",
            "exchangeRate": 9.7, "driverBudgetUSD": due,
            "linkedDeliveryReceiptId": receipt_id, "receiptId": receipt_id,
            "receiptAllocations": [], "mergedPaidAllocations": [],
            "dueAllocations": [{"receiptId": receipt_id, "amountUSD": due}],
        },
    }, cookies=actors["admin"]["cookies"])
    assert created.status_code == 200, created.text  # the ad save accepts up to the promised $72.18
    _MADE.append(ad_id)


def _patch(actors, who: str, receipt_id: str, data: dict):
    return client.patch(f"{RECEIPTS}/{receipt_id}", json={"data": data}, cookies=actors[who]["cookies"])


def _accept_and_complete(actors, receipt_id: str, collected: float):
    accepted = _patch(actors, "driver", receipt_id, {"deliveryStatus": "In Progress"})
    assert accepted.status_code == 200, accepted.text
    return _patch(actors, "driver", receipt_id, {
        "deliveryStatus": "Delivered", "finalReceiptNo": _number(), "receiptImage": PROOF,
        "amountCollectedFromCustomer": collected, "actualDeliveryFeeCollected": 0,
    })


@pytest.mark.parametrize(
    "row, stored_local, form_full_credit, exact_cash",
    [
        (CASH, 700, 72.16, 700),  # 700 / 9.7 = 72.1649: the form offers $72.16, not the promised $72.18
        (BANK, 0, 72.18, 700.15),  # no LYD stored: the completion collects 72.18 x 9.7 and credits it back
    ],
    ids=["cash-lyd", "bank-transfer-lyd-rate1-0"],
)
def test_a_driver_ad_holding_the_forms_full_credit_completes_on_an_exact_collection(
        actors, row, stored_local, form_full_credit, exact_cash):
    customer_id = _customer(actors, "full_" + row["method"].split()[0].lower())
    receipt = _d_receipt(actors, customer_id, row, stored_local)
    _driver_ad(actors, customer_id, receipt["id"], form_full_credit)

    done = _accept_and_complete(actors, receipt["id"], exact_cash)
    assert done.status_code == 200, done.text
    saved = done.json()["data"]
    assert saved["paymentResult"] == "PAID_EXACT" and saved["status"] == "Paid"
    # The exact collection credits at least what the form offered.
    assert float(saved["amountUSD"]) >= form_full_credit


def test_the_promised_usd_the_ad_save_accepts_strands_the_exact_collection(actors):
    """Why the ad form may not offer debtAmountUSD: 700 LYD credits $72.16 of the $72.18 an ad holds."""
    customer_id = _customer(actors, "promised_usd")
    receipt = _d_receipt(actors, customer_id, CASH, 700)
    _driver_ad(actors, customer_id, receipt["id"], 72.18)

    refused = _accept_and_complete(actors, receipt["id"], 700)
    assert refused.status_code == 409, (
        "The exact collection now credits the promised $72.18: the client's completion cap in "
        "_receiptDebtCapacityUSD (src/08-data-audit.js) can offer debtAmountUSD. " + refused.text)
    # main.py's capacity guards after the completion truth ("Receipt amount is below committed ads
    # and transfers" fires before its due-pool twin).
    assert "below committed ads" in refused.json()["detail"], refused.text
    stored = client.get(f"{RECEIPTS}/{receipt['id']}", cookies=actors["admin"]["cookies"]).json()["data"]
    assert stored["deliveryStatus"] == "In Progress" and stored["status"] == "Not Paid"
