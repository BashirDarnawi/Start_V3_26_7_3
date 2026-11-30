"""Bug hunt b09: Not Paid Driver / kept In-Shop debt ads and their funding caps.

A Not Paid + Driver ad's budget is independent of its receipt funding: it may
be only partly funded, and the rest is real customer debt. An In-Shop ad whose
unpaid receipt was canceled deliberately keeps its original debt with only its
paid rows left. Three money rules forgot one of those facts:

- Stop / reconcile capped the final spend at the funding, so the real spend of
  a partly funded ad could never be recorded (409), although the same Driver
  ad with NO funding stopped at any spend.
- The Driver edit cap ignored company money already on the ad, so a covered
  Driver ad could be over-committed and its delivery could then never be
  completed (409 "Linked ad funding exceeds its authoritative amount"). The
  kept In-Shop debt's paid-row cap had the same blind spot.
- The first edit of a kept In-Shop debt stamped receiptId with the paid
  receipt, so the second edit was refused (400).

Real routes throughout. Stored shapes the routes can no longer produce are
written directly, exactly as the old code saved them.

Run with: PYTHONPATH=. pytest server/test_bug_hunt_driver_inshop_funding_caps.py -v
"""

import hashlib
import os
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent.parent))
os.environ.setdefault("DATABASE_URL", "sqlite+pysqlite:///:memory:")

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import text

from server.db import db_conn, init_db, json_dumps, json_loads, now_ms
from server.main import app
from server.security import PBKDF2_ITERATIONS_DEFAULT, hash_password, new_id


client = TestClient(app, headers={"Origin": "http://testserver"})
ADMIN_EMAIL = "b09-funding-caps-admin@tests.albayanhub.com"
ADMIN_PASSWORD = "B09FundingCapsAdmin123!Secure"
DRIVER_EMAIL = "b09-funding-caps-driver@tests.albayanhub.com"
DRIVER_PASSWORD = "B09FundingCapsDriver123!Secure"
BASELINE_REFUSAL = "Spent amount exceeds the ad's funding baseline"
DRIVER_CAP_REFUSAL = "Driver ad allocations cannot exceed the ad budget"
SHOP_CAP_REFUSAL = "In Shop paid funding cannot exceed the ad amount"
BUDGET_REFUSAL = "The ad budget cannot go below the company funds already recorded on it"


def _ensure_admin() -> str:
    password = hash_password(ADMIN_PASSWORD, iterations=PBKDF2_ITERATIONS_DEFAULT)
    now = now_ms()
    with db_conn() as conn:
        row = conn.execute(
            text("SELECT id FROM users WHERE lower(email)=lower(:email) LIMIT 1"),
            {"email": ADMIN_EMAIL},
        ).mappings().first()
        if row:
            return str(row["id"])
        user_id = new_id("user")
        conn.execute(
            text(
                "INSERT INTO users "
                "(id,name,email,role,permissions_json,password_hash,password_salt,"
                "password_algo,password_iterations,deleted,created_at,created_by,"
                "last_modified) VALUES "
                "(:id,'B09 Funding Caps Admin',:email,'Admin',:permissions,:hash,"
                ":salt,:algo,:iterations,false,:now,NULL,:now)"
            ),
            {
                "id": user_id,
                "email": ADMIN_EMAIL,
                "permissions": json_dumps({}),
                "hash": password.hash_hex,
                "salt": password.salt_hex,
                "algo": password.algo,
                "iterations": password.iterations,
                "now": now,
            },
        )
        return user_id


def _login(email: str, password: str) -> dict[str, str]:
    response = client.post("/api/auth/login", json={"email": email, "password": password})
    assert response.status_code == 200, response.text
    cookies = {"albayan_session": response.cookies.get("albayan_session")}
    client.cookies.clear()
    return cookies


def _ensure_driver(admin: dict[str, str]) -> tuple[str, dict[str, str]]:
    response = client.post(
        "/api/users",
        json={
            "name": "B09 Funding Caps Driver",
            "email": DRIVER_EMAIL,
            "password": DRIVER_PASSWORD,
            "role": "Delivery",
            "permissions": {"deliveries": ["view", "accept", "complete"]},
        },
        cookies=admin,
    )
    if response.status_code not in {200, 409}:
        pytest.fail(response.text)
    users = client.get("/api/users", cookies=admin).json()
    driver = next(u for u in users if u["email"] == DRIVER_EMAIL)
    return str(driver["id"]), _login(DRIVER_EMAIL, DRIVER_PASSWORD)


@pytest.fixture(scope="module")
def actors():
    init_db()
    admin_id = _ensure_admin()
    admin = _login(ADMIN_EMAIL, ADMIN_PASSWORD)
    driver_id, driver = _ensure_driver(admin)
    return {"admin": admin, "admin_id": admin_id, "driver": driver, "driver_id": driver_id}


def _phone(value: str) -> str:
    suffix = int.from_bytes(hashlib.sha256(value.encode("utf-8")).digest()[:8], "big") % 100_000_000
    return f"09{suffix:08d}"


def _create(collection: str, entity_id: str, data: dict, cookies: dict[str, str]) -> dict:
    response = client.post(
        f"/api/collections/{collection}", json={"id": entity_id, "data": data}, cookies=cookies
    )
    assert response.status_code == 200, response.text
    return response.json()


def _entity(collection: str, entity_id: str, cookies: dict[str, str]) -> dict:
    response = client.get(f"/api/collections/{collection}/{entity_id}", cookies=cookies)
    assert response.status_code == 200, response.text
    return response.json()


def _customer(customer_id: str, actors) -> None:
    _create("customers", customer_id, {"name": customer_id, "phones": [_phone(customer_id)]}, actors["admin"])


def _paid_receipt(receipt_id: str, customer_id: str, amount: float, actors) -> dict:
    return _create("receipts", receipt_id, {
        "recordType": "receipt", "customerId": customer_id,
        "amountUSD": amount, "amountLocal": round(amount * 5, 2), "exchangeRate": 5,
        "status": "Paid", "isPaid": True, "deliveryStatus": "Office",
    }, actors["admin"])


def _unpaid_office_receipt(receipt_id: str, customer_id: str, amount: float, actors) -> dict:
    return _create("receipts", receipt_id, {
        "recordType": "receipt", "customerId": customer_id,
        "amountUSD": amount, "amountLocal": round(amount * 5, 2),
        "debtAmountUSD": amount, "debtAmountLocal": round(amount * 5, 2), "exchangeRate": 5,
        "status": "Not Paid", "isPaid": False, "deliveryStatus": "Office",
        "statusDetail": {"notPaidCollection": "office"},
    }, actors["admin"])


def _delivery_receipt(receipt_id: str, customer_id: str, amount: float, actors) -> dict:
    # A live job assigned to the driver; the server issues its D-number.
    return _create("receipts", receipt_id, {
        "recordType": "receipt", "customerId": customer_id,
        "amountUSD": amount, "amountLocal": amount * 5,
        "debtAmountUSD": amount, "debtAmountLocal": amount * 5, "exchangeRate": 5,
        "status": "Not Paid", "isPaid": False,
        "deliveryStatus": "In Progress", "deliveryPersonId": actors["driver_id"],
        "statusDetail": {"notPaidCollection": "delivery"},
    }, actors["admin"])


def _mutate(action: str, ad_id: str, key: str, data: dict, actors, expected: int | None = None):
    payload = {"action": action, "adId": ad_id, "idempotencyKey": key, "data": data}
    if expected is not None:
        payload["expectedLastModified"] = expected
    return client.post("/api/ads/mutate", json=payload, cookies=actors["admin"])


def _edit(ad_id: str, key: str, data: dict, actors):
    return _mutate("update", ad_id, key, data, actors, expected=_entity("ads", ad_id, actors["admin"])["lastModified"])


def _driver_ad(ad_id: str, customer_id: str, receipt_id: str, budget: float, due: float, actors) -> dict:
    response = _mutate("create", ad_id, f"{ad_id}-create", {
        "customerId": customer_id, "paymentStatus": "not_paid", "collectionMethod": "driver",
        "exchangeRate": 5, "driverBudgetUSD": budget,
        "linkedDeliveryReceiptId": receipt_id, "receiptId": receipt_id,
        "receiptAllocations": [], "mergedPaidAllocations": [],
        "dueAllocations": [{"receiptId": receipt_id, "amountUSD": due}] if due else [],
    }, actors)
    assert response.status_code == 200, response.text
    return response.json()["ad"]


def _driver_edit(ad_id: str, customer_id: str, receipt_id: str, budget: float, due: float, key: str, actors):
    """The form's Driver save: budget, linked delivery receipt and its due."""
    return _edit(ad_id, key, {
        "customerId": customer_id, "paymentStatus": "not_paid", "collectionMethod": "driver",
        "driverBudgetUSD": budget, "linkedDeliveryReceiptId": receipt_id, "receiptId": receipt_id,
        "receiptAllocations": [], "mergedPaidAllocations": [],
        "dueAllocations": [{"receiptId": receipt_id, "amountUSD": due}] if due else [],
    }, actors)


def _stop(ad_id: str, spent_minor: int, key: str, actors):
    expected = _entity("ads", ad_id, actors["admin"])["lastModified"]
    return client.post(f"/api/ads/{ad_id}/stop", json={
        "spentMinorUSD": spent_minor, "customerInformed": True,
        "idempotencyKey": key, "expectedLastModified": expected,
    }, cookies=actors["admin"])


def _cover(receipt_id: str, amount_minor: int, key: str, actors):
    expected = _entity("receipts", receipt_id, actors["admin"])["lastModified"]
    return client.post(f"/api/receipts/{receipt_id}/company-coverages", json={
        "amountMinorUSD": amount_minor, "idempotencyKey": key,
        "expectedLastModified": expected, "reason": "b09 company covers part of the debt",
    }, cookies=actors["admin"])


def _deliver(receipt_id: str, collected_local: float, final_no: str, actors):
    return client.patch(f"/api/collections/receipts/{receipt_id}", json={"data": {
        "deliveryStatus": "Delivered", "finalReceiptNo": final_no,
        "receiptImage": "data:image/png;base64,AAAA",
        "amountCollectedFromCustomer": collected_local, "actualDeliveryFeeCollected": 0.0,
    }}, cookies=actors["driver"])


def _cancel(receipt_id: str, actors) -> None:
    receipt = _entity("receipts", receipt_id, actors["admin"])
    canceled = client.patch(
        f"/api/collections/receipts/{receipt_id}",
        json={"expectedLastModified": receipt["lastModified"], "data": {"status": "Canceled"}},
        cookies=actors["admin"],
    )
    assert canceled.status_code == 200, canceled.text


def _legacy_patch(collection: str, entity_id: str, patch: dict) -> None:
    """Write a stored shape the OLD code produced (the routes refuse it now)."""
    with db_conn() as conn:
        row = conn.execute(text("SELECT data_json FROM entities WHERE type=:t AND id=:id"),
                           {"t": collection, "id": entity_id}).mappings().first()
        data = json_loads(row["data_json"])
        data.update(patch)
        conn.execute(text("UPDATE entities SET data_json=:d WHERE type=:t AND id=:id"),
                     {"d": json_dumps(data), "t": collection, "id": entity_id})


def _kept_in_shop_debt(tag: str, actors) -> tuple[str, str, str]:
    """A $5.00 Not Paid In-Shop ad ($4.63 paid + $0.37 due) whose unpaid
    receipt was then canceled: the ad keeps its $5.00 debt and the paid row."""
    customer_id, paid_id, unpaid_id, ad_id = (
        f"b09fc_{tag}_c", f"b09fc_{tag}_paid", f"b09fc_{tag}_unpaid", f"b09fc_{tag}_ad"
    )
    _customer(customer_id, actors)
    _paid_receipt(paid_id, customer_id, 4.63, actors)
    _unpaid_office_receipt(unpaid_id, customer_id, 0.37, actors)
    created = _mutate("create", ad_id, f"{ad_id}-create", {
        "customerId": customer_id, "paymentStatus": "not_paid", "collectionMethod": "in_shop",
        "exchangeRate": 5, "receiptId": unpaid_id,
        "receiptAllocations": [{"receiptId": paid_id, "amountUSD": 4.63}],
        "dueAllocations": [{"receiptId": unpaid_id, "amountUSD": 0.37}],
    }, actors)
    assert created.status_code == 200, created.text
    assert created.json()["ad"]["data"]["amountUSD"] == 5.0

    _cancel(unpaid_id, actors)
    kept = _entity("ads", ad_id, actors["admin"])["data"]
    assert kept["amountUSD"] == 5.0
    assert kept["receiptId"] == ""
    assert kept["dueAllocations"] == []
    assert kept["receiptAllocations"] == [{"receiptId": paid_id, "amountUSD": 4.63}]
    return ad_id, paid_id, unpaid_id


# ---------------------------------------------------------------------------
# server-core-18#1: stop / reconcile at the REAL spend
# ---------------------------------------------------------------------------

@pytest.mark.parametrize("funded", [20.0, 0.01])
def test_partly_funded_driver_ad_stops_at_its_real_spend(actors, funded):
    """A partly funded Driver ad was refused (409) at any spend above its funding."""
    tag = f"drvstop{int(funded * 100)}"
    customer_id, receipt_id, ad_id = f"b09fc_{tag}_c", f"b09fc_{tag}_d", f"b09fc_{tag}_ad"
    _customer(customer_id, actors)
    _delivery_receipt(receipt_id, customer_id, 20.0, actors)
    created = _driver_ad(ad_id, customer_id, receipt_id, 50.0, funded, actors)
    assert created["data"]["amountUSD"] == 50.0
    assert created["data"]["dueAllocations"] == [{"receiptId": receipt_id, "amountUSD": funded}]

    stopped = _stop(ad_id, 4000, f"{ad_id}-stop-40", actors)
    assert stopped.status_code == 200, stopped.text
    saved = stopped.json()["ad"]["data"]
    assert saved["status"] == "Stopped"
    assert saved["spentUSD"] == 40.0
    assert saved["amountUSD"] == 50.0
    assert saved["paymentStatus"] == "not_paid"
    # Every funded dollar is used and nothing is drawn past the receipt's
    # slice; the other $40 - funding stays unfunded customer debt on the ad.
    assert saved["dueAllocations"] == [{"receiptId": receipt_id, "amountUSD": funded}]
    assert saved["stopAllocationBaseline"]["due"] == [{"receiptId": receipt_id, "amountUSD": funded}]
    assert saved["receiptAllocations"] == []

    # A later correction upward is accepted the same way.
    restopped = _stop(ad_id, 4500, f"{ad_id}-stop-45", actors)
    assert restopped.status_code == 200, restopped.text
    assert restopped.json()["ad"]["data"]["spentUSD"] == 45.0
    assert restopped.json()["ad"]["data"]["dueAllocations"] == [{"receiptId": receipt_id, "amountUSD": funded}]


def test_stopped_partly_funded_driver_ad_settles_only_its_funded_part(actors):
    """The real spend was refused (409); once stopped, the delivery must convert only the funded part."""
    customer_id, receipt_id, ad_id = "b09fc_drvsettle_c", "b09fc_drvsettle_d", "b09fc_drvsettle_ad"
    _customer(customer_id, actors)
    _delivery_receipt(receipt_id, customer_id, 20.0, actors)
    _driver_ad(ad_id, customer_id, receipt_id, 50.0, 20.0, actors)
    stopped = _stop(ad_id, 4000, f"{ad_id}-stop", actors)
    assert stopped.status_code == 200, stopped.text

    # The driver collects the receipt's $20 (100 LYD at rate 5).
    delivered = _deliver(receipt_id, 100.0, "891001", actors)
    assert delivered.status_code == 200, delivered.text
    assert delivered.json()["data"]["status"] == "Paid"
    ad = _entity("ads", ad_id, actors["admin"])["data"]
    # $20 of the $40 spend is now paid from the delivery; $20 is still debt.
    assert ad["paymentStatus"] == "not_paid"
    assert ad["spentUSD"] == 40.0
    assert ad["receiptAllocations"] == [{"receiptId": receipt_id, "amountUSD": 20.0}]
    assert ad["dueAllocations"] == []


def test_kept_in_shop_debt_stops_at_its_full_amount(actors):
    """A kept In-Shop debt ($4.63 paid of $5.00) was refused (409) when stopped at $5.00."""
    ad_id, paid_id, _unpaid_id = _kept_in_shop_debt("shopstop", actors)
    stopped = _stop(ad_id, 500, f"{ad_id}-stop", actors)
    assert stopped.status_code == 200, stopped.text
    saved = stopped.json()["ad"]["data"]
    assert saved["spentUSD"] == 5.0
    assert saved["amountUSD"] == 5.0
    assert saved["paymentStatus"] == "not_paid"
    # The paid receipt covers $4.63; the original $0.37 is still owed.
    assert saved["receiptAllocations"] == [{"receiptId": paid_id, "amountUSD": 4.63}]
    assert saved["dueAllocations"] == []
    assert _entity("receipts", paid_id, actors["admin"])["data"]["amountUSD"] == 4.63


def test_driver_ad_that_became_paid_keeps_the_funding_cap(actors):
    """Guard: once settled a Driver ad is Paid, and a Paid ad never records spend nobody funded."""
    customer_id, receipt_id, ad_id = "b09fc_paidcap_c", "b09fc_paidcap_d", "b09fc_paidcap_ad"
    _customer(customer_id, actors)
    _delivery_receipt(receipt_id, customer_id, 100.0, actors)
    _driver_ad(ad_id, customer_id, receipt_id, 100.0, 100.0, actors)
    assert _cover(receipt_id, 4000, f"{receipt_id}-cover", actors).status_code == 200
    # The driver collects the customer's remaining $60 (300 LYD at rate 5).
    delivered = _deliver(receipt_id, 300.0, "891002", actors)
    assert delivered.status_code == 200, delivered.text
    settled = _entity("ads", ad_id, actors["admin"])["data"]
    assert settled["paymentStatus"] == "paid"
    assert settled["receiptAllocations"] == [{"receiptId": receipt_id, "amountUSD": 60.0}]
    assert settled["companyFundingAllocations"] == [{"receiptId": receipt_id, "amountUSD": 40.0}]

    # A low stop returns $10 of company money (the receipt is settled).
    low = _stop(ad_id, 3000, f"{ad_id}-stop-30", actors)
    assert low.status_code == 200, low.text
    assert low.json()["ad"]["data"]["companyFundingAllocations"] == [{"receiptId": receipt_id, "amountUSD": 30.0}]
    # $60 paid + $30 company now back the ad: $100 would be spend nobody funded.
    refused = _stop(ad_id, 10000, f"{ad_id}-stop-100", actors)
    assert refused.status_code == 409, refused.text
    assert refused.json()["detail"] == BASELINE_REFUSAL
    accepted = _stop(ad_id, 9000, f"{ad_id}-stop-90", actors)
    assert accepted.status_code == 200, accepted.text
    saved = accepted.json()["ad"]["data"]
    assert saved["paymentStatus"] == "paid"
    assert saved["receiptAllocations"] == [{"receiptId": receipt_id, "amountUSD": 60.0}]


# ---------------------------------------------------------------------------
# server-core-18#2: company money is funding of the ad's budget too
# ---------------------------------------------------------------------------

def test_covered_driver_ad_edit_cannot_overcommit_its_budget(actors):
    """A covered Driver ad accepted due + company > budget, then its delivery 409ed."""
    customer_id, receipt_id, ad_id = "b09fc_drvcov_c", "b09fc_drvcov_d", "b09fc_drvcov_ad"
    _customer(customer_id, actors)
    _delivery_receipt(receipt_id, customer_id, 100.0, actors)
    _driver_ad(ad_id, customer_id, receipt_id, 50.0, 30.0, actors)
    covered = _cover(receipt_id, 3000, f"{receipt_id}-cover", actors)
    assert covered.status_code == 200, covered.text
    ad = _entity("ads", ad_id, actors["admin"])["data"]
    assert ad["dueAllocations"] == []
    assert ad["companyFundingAllocations"] == [{"receiptId": receipt_id, "amountUSD": 30.0}]

    # $30 of the $50 budget is already company money: customer due past the
    # remaining $20 would reserve receipt credit nobody can ever spend.
    for budget, due, key in ((50.0, 30.0, "due30"), (50.0, 50.0, "due50"), (40.0, 40.0, "budget40")):
        refused = _driver_edit(ad_id, customer_id, receipt_id, budget, due, f"{ad_id}-{key}", actors)
        assert refused.status_code == 400, (key, refused.text)
        assert refused.json()["detail"] == DRIVER_CAP_REFUSAL
    # Lowering the budget under the company's $30 keeps its own, clearer refusal.
    lowered = _driver_edit(ad_id, customer_id, receipt_id, 25.0, 5.0, f"{ad_id}-budget25", actors)
    assert lowered.status_code == 409, lowered.text
    assert lowered.json()["detail"].startswith(BUDGET_REFUSAL)
    unchanged = _entity("ads", ad_id, actors["admin"])["data"]
    assert unchanged["amountUSD"] == 50.0
    assert unchanged["dueAllocations"] == []

    fits = _driver_edit(ad_id, customer_id, receipt_id, 50.0, 20.0, f"{ad_id}-due20", actors)
    assert fits.status_code == 200, fits.text
    assert fits.json()["ad"]["data"]["dueAllocations"] == [{"receiptId": receipt_id, "amountUSD": 20.0}]

    # The driver collects the customer's remaining $70 (350 LYD at rate 5).
    delivered = _deliver(receipt_id, 350.0, "891003", actors)
    assert delivered.status_code == 200, delivered.text
    assert delivered.json()["data"]["status"] == "Paid"
    settled = _entity("ads", ad_id, actors["admin"])["data"]
    assert settled["paymentStatus"] == "paid"
    assert settled["amountUSD"] == 50.0
    assert settled["receiptAllocations"] == [{"receiptId": receipt_id, "amountUSD": 20.0}]
    assert settled["companyFundingAllocations"] == [{"receiptId": receipt_id, "amountUSD": 30.0}]


def test_zero_budget_legacy_driver_ad_counts_company_money_in_its_budget(actors):
    """A $0 legacy Driver ad's budget was re-derived from its customer rows alone, below its funding."""
    customer_id, receipt_id, ad_id = "b09fc_drvzero_c", "b09fc_drvzero_d", "b09fc_drvzero_ad"
    _customer(customer_id, actors)
    _delivery_receipt(receipt_id, customer_id, 100.0, actors)
    _driver_ad(ad_id, customer_id, receipt_id, 30.0, 30.0, actors)
    assert _cover(receipt_id, 2000, f"{receipt_id}-cover", actors).status_code == 200
    # The old UI had no budget field and saved a $0 amount; due $10 + company $20 remain.
    _legacy_patch("ads", ad_id, {"amountUSD": 0.0, "amountLocal": 0.0})
    stored = _entity("ads", ad_id, actors["admin"])["data"]
    assert stored["dueAllocations"] == [{"receiptId": receipt_id, "amountUSD": 10.0}]
    assert stored["companyFundingAllocations"] == [{"receiptId": receipt_id, "amountUSD": 20.0}]

    # An older client edits without the transient driverBudgetUSD.
    edited = _edit(ad_id, f"{ad_id}-note", {"notes": "legacy repair"}, actors)
    assert edited.status_code == 200, edited.text
    saved = edited.json()["ad"]["data"]
    assert saved["amountUSD"] == 30.0
    assert saved["dueAllocations"] == [{"receiptId": receipt_id, "amountUSD": 10.0}]
    assert saved["companyFundingAllocations"] == [{"receiptId": receipt_id, "amountUSD": 20.0}]


def test_driver_ad_below_its_company_money_stays_editable_but_takes_no_customer_rows(actors):
    """A legacy budget under its company money is not trapped, but customer due on top over-committed it."""
    customer_id, receipt_id, ad_id = "b09fc_drvlow_c", "b09fc_drvlow_d", "b09fc_drvlow_ad"
    _customer(customer_id, actors)
    _delivery_receipt(receipt_id, customer_id, 100.0, actors)
    _driver_ad(ad_id, customer_id, receipt_id, 50.0, 30.0, actors)
    assert _cover(receipt_id, 3000, f"{receipt_id}-cover", actors).status_code == 200
    # An old edit lowered the budget under the company's $30.
    _legacy_patch("ads", ad_id, {"amountUSD": 25.0, "amountLocal": 125.0})

    note = _edit(ad_id, f"{ad_id}-note", {"notes": "still editable"}, actors)
    assert note.status_code == 200, note.text
    assert note.json()["ad"]["data"]["amountUSD"] == 25.0

    on_top = _driver_edit(ad_id, customer_id, receipt_id, 25.0, 5.0, f"{ad_id}-due5", actors)
    assert on_top.status_code == 400, on_top.text
    assert on_top.json()["detail"] == DRIVER_CAP_REFUSAL
    raised = _driver_edit(ad_id, customer_id, receipt_id, 40.0, 5.0, f"{ad_id}-raise", actors)
    assert raised.status_code == 200, raised.text
    saved = raised.json()["ad"]["data"]
    assert saved["amountUSD"] == 40.0
    assert saved["dueAllocations"] == [{"receiptId": receipt_id, "amountUSD": 5.0}]


def test_kept_in_shop_debt_paid_rows_cannot_overcommit_with_company_money(actors):
    """A kept In-Shop debt accepted paid rows + company money above its amount."""
    customer_id, unpaid_id, paid_id, ad_id = (
        "b09fc_shopcov_c", "b09fc_shopcov_unpaid", "b09fc_shopcov_paid", "b09fc_shopcov_ad"
    )
    _customer(customer_id, actors)
    _unpaid_office_receipt(unpaid_id, customer_id, 100.0, actors)
    created = _mutate("create", ad_id, f"{ad_id}-create", {
        "customerId": customer_id, "paymentStatus": "not_paid", "collectionMethod": "in_shop",
        "exchangeRate": 5, "receiptId": unpaid_id, "receiptAllocations": [],
        "dueAllocations": [{"receiptId": unpaid_id, "amountUSD": 100}],
    }, actors)
    assert created.status_code == 200, created.text
    assert _cover(unpaid_id, 4000, f"{unpaid_id}-cover", actors).status_code == 200
    _cancel(unpaid_id, actors)
    kept = _entity("ads", ad_id, actors["admin"])["data"]
    assert kept["amountUSD"] == 100.0
    assert kept["dueAllocations"] == [] and kept["receiptId"] == ""
    assert kept["companyFundingAllocations"] == [{"receiptId": unpaid_id, "amountUSD": 40.0}]

    # The customer pays later; only the $60 the company did not fund is theirs to cover.
    _paid_receipt(paid_id, customer_id, 100.0, actors)
    refused = _edit(ad_id, f"{ad_id}-paid70", {"receiptAllocations": [{"receiptId": paid_id, "amountUSD": 70}]}, actors)
    assert refused.status_code == 400, refused.text
    assert refused.json()["detail"] == SHOP_CAP_REFUSAL
    fits = _edit(ad_id, f"{ad_id}-paid60", {"receiptAllocations": [{"receiptId": paid_id, "amountUSD": 60}]}, actors)
    assert fits.status_code == 200, fits.text
    saved = fits.json()["ad"]["data"]
    assert saved["amountUSD"] == 100.0
    assert saved["receiptAllocations"] == [{"receiptId": paid_id, "amountUSD": 60.0}]
    assert saved["companyFundingAllocations"] == [{"receiptId": unpaid_id, "amountUSD": 40.0}]


# ---------------------------------------------------------------------------
# server-core-18#4: a kept In-Shop debt stays editable
# ---------------------------------------------------------------------------

def test_kept_in_shop_debt_stays_editable_after_repeated_edits(actors):
    """The first edit stamped receiptId with the paid receipt and the second edit got 400."""
    ad_id, paid_id, _unpaid_id = _kept_in_shop_debt("shopedit", actors)
    customer_id = "b09fc_shopedit_c"
    edits = (
        {"notes": "edit 1"},
        # The web form's save of this shape: merged paid rows, no unpaid link.
        {"customerId": customer_id, "paymentStatus": "not_paid", "collectionMethod": "in_shop",
         "receiptId": "", "collectionPayments": [], "dueAllocations": [], "mergedPaidAllocations": [],
         "receiptAllocations": [{"receiptId": paid_id, "amountUSD": 4.63}], "notes": "edit 2"},
        {"notes": "edit 3"},
    )
    for index, data in enumerate(edits, start=1):
        edited = _edit(ad_id, f"{ad_id}-edit-{index}", data, actors)
        assert edited.status_code == 200, (index, edited.text)
        saved = edited.json()["ad"]["data"]
        assert saved["receiptId"] == "", index
        assert saved["amountUSD"] == 5.0
        assert saved["paymentStatus"] == "not_paid"
        assert saved["collectionMethod"] == "in_shop"
        assert saved["receiptAllocations"] == [{"receiptId": paid_id, "amountUSD": 4.63}]
        assert saved["dueAllocations"] == []


def test_relinking_a_kept_in_shop_debt_never_stamps_its_paid_receipt(actors):
    """A receipt relink stamped receiptId with the new paid receipt, the same dead end as an edit."""
    ad_id, paid_id, _unpaid_id = _kept_in_shop_debt("shoprelink", actors)
    other_paid = "b09fc_shoprelink_paid2"
    _paid_receipt(other_paid, "b09fc_shoprelink_c", 4.63, actors)
    relinked = _edit(ad_id, f"{ad_id}-relink", {
        "relinkReceiptOnly": True,
        "receiptAllocations": [{"receiptId": other_paid, "amountUSD": 4.63}],
        "dueAllocations": [],
    }, actors)
    assert relinked.status_code == 200, relinked.text
    saved = relinked.json()["ad"]["data"]
    assert saved["receiptAllocations"] == [{"receiptId": other_paid, "amountUSD": 4.63}]
    assert saved["receiptId"] == ""
    assert saved["amountUSD"] == 5.0 and saved["paymentStatus"] == "not_paid"
    edited = _edit(ad_id, f"{ad_id}-after-relink", {"notes": "after relink"}, actors)
    assert edited.status_code == 200, edited.text
    assert edited.json()["ad"]["data"]["receiptAllocations"] == [{"receiptId": other_paid, "amountUSD": 4.63}]
    assert _entity("receipts", paid_id, actors["admin"])["data"]["amountUSD"] == 4.63


def test_already_stamped_kept_in_shop_debt_can_be_edited_again(actors):
    """A row the old code stamped (receiptId = its own paid receipt) was refused on every edit."""
    ad_id, paid_id, _unpaid_id = _kept_in_shop_debt("shopheal", actors)
    _legacy_patch("ads", ad_id, {"receiptId": paid_id})
    edited = _edit(ad_id, f"{ad_id}-heal", {"notes": "heal"}, actors)
    assert edited.status_code == 200, edited.text
    saved = edited.json()["ad"]["data"]
    assert saved["receiptId"] == ""
    assert saved["amountUSD"] == 5.0
    assert saved["receiptAllocations"] == [{"receiptId": paid_id, "amountUSD": 4.63}]
    assert saved["dueAllocations"] == []
    again = _edit(ad_id, f"{ad_id}-again", {"notes": "again"}, actors)
    assert again.status_code == 200, again.text
