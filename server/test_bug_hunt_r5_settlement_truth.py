"""Bug hunt round 5, server/settlement_truth.py.

134. A delivery completion judged paid / underpaid on LYD that a dollar row had priced at a stored
     rate that is not LYD per USD. The completion form seeds a dollar row's Rate 1 with the
     receipt's own exchangeRate, which is the plan's Rate 2 (13.857 Libyana units per USD) on a
     receipt planned as one Libyana or Madar row, and the 1 that validate_exchange_rate stores for
     junk. abdad4c converted those dollars back at that rate for amountUSD only: the overpay guard,
     paymentResult, overpaidAmount, remainingDue, customerOutstandingUSD, status and amountLocal
     still read the raw LYD. On a $72.18 / 700 LYD Libyana debt, $51 of USD cash (706.71 "LYD")
     was saved Paid / OVERPAID and the other $21.18 was erased (or, with an ad holding the due,
     the completion got a 409); an exact $72.18 was stored 300.20 LYD overpaid with amountLocal
     1000.2; a full $50 on a rate-1 receipt stayed Not Paid with 435 LYD "still owed". The
     collected money is now judged, and stored as amountLocal, in the debt's own LYD. Those dollars
     are whole cents before they are priced at the debt's ratio, so the customer's exact share on a
     company-covered plan matches the covered split (it was 0.01 LYD short in 1 case of 5).

Users are made here with unique emails; every record made here is soft-deleted at the end.
Run: python -m pytest server/test_bug_hunt_r5_settlement_truth.py -q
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
from server.settlement_truth import apply_delivery_completion_truth


client = TestClient(main.app, headers={"Origin": "http://testserver"}, client=("192.0.2.134", 50000))
PW = "BugHuntR5SettlementPassword1!"
TAG = secrets.token_hex(4)
RECEIPTS = "/api/collections/receipts"
PROOF = "data:image/jpeg;base64,YQ=="
_MADE: list[str] = []

# A receipt planned as ONE Libyana row: the form stores that row's Rate 2 (units per USD) as the
# receipt's exchangeRate, and the debt is $72.18 / 700 LYD (a debt ratio of 9.698 LYD per USD).
LIBYANA_PLAN = {"method": "Libyana", "amount": 1000, "rate": 0.7, "rate2": 13.857}
LIBYANA_OLD = {"deliveryStatus": "In Progress", "status": "Not Paid", "isPaid": False,
               "exchangeRate": 13.857, "plannedPayments": [LIBYANA_PLAN]}
LIBYANA_DEBT = {"usdMinor": 7218, "localMinor": 70000, "source": "stored_debt", "linkedAdIds": []}
MADAR_OLD = {"deliveryStatus": "In Progress", "status": "Not Paid", "isPaid": False, "exchangeRate": 12.9333,
             "plannedPayments": [{"method": "Madar", "amount": 1000, "rate": 0.75, "rate2": 12.9333}]}
MADAR_DEBT = {"usdMinor": 7733, "localMinor": 75000, "source": "stored_debt", "linkedAdIds": []}
# validate_exchange_rate stores 1 for a junk rate; the receipt's own debt pair is $50 / 485 LYD.
RATE_ONE_OLD = {"deliveryStatus": "In Progress", "status": "Not Paid", "isPaid": False, "exchangeRate": 1.0}


def _dollar_row(amount: float, rate: float, method: str = "Cash (USD)") -> dict:
    """A dollar row exactly as the completion form sends it: Rate 1 = Rate 2 = the receipt's own rate."""
    return {"method": method, "amount": amount, "rate": rate, "rate2": rate, "collectionType": "delivery"}


def _truth(old: dict, collected: float, target: dict, **completion) -> dict:
    merged = {**old, "deliveryStatus": "Delivered", "amountCollectedFromCustomer": collected, **completion}
    apply_delivery_completion_truth(
        "r5settle_unit_receipt", old, merged, [],
        delivery_collection_target=lambda *_: target,
        valid_rate=main._financial_valid_rate,
        overpay_abs_local=10000.0,  # main's defaults (ALBAYAN_DELIVERY_OVERPAY_ABS_LOCAL / _RATIO)
        overpay_ratio=3.0,
    )
    return merged


# ---------------------------------------------------------------- pure: the completion truth itself

@pytest.mark.parametrize(
    "dollars, before",
    [
        (51, "Paid, OVERPAID 6.71, remainingDue 0, customerOutstandingUSD 0"),
        (30, "remainingDue 284.29, customerOutstandingUSD 29.31"),
        (50, "remainingDue 7.15, customerOutstandingUSD 0.74"),
    ],
)
def test_a_partial_usd_collection_on_a_libyana_plan_still_owes_the_rest(dollars, before):
    """$X of USD cash arrives as X x 13.857 "LYD": a partial payment read as Paid (or nearly)."""
    collected = round(dollars * 13.857, 2)
    merged = _truth(LIBYANA_OLD, collected, LIBYANA_DEBT, payments=[_dollar_row(dollars, 13.857)])
    assert merged["amountUSD"] == float(dollars)  # abdad4c already credited the dollars paid
    assert merged["paymentResult"] == "UNDERPAID", before
    assert merged["status"] == "Not Paid" and merged["isPaid"] is False, before
    assert merged["overpaidAmount"] == 0.0
    # What is left is the rest of the debt, in the debt's own LYD and in dollars.
    assert merged["customerOutstandingUSD"] == round(72.18 - dollars, 2), before
    assert abs(merged["remainingDue"] - round(700 - dollars * 700 / 72.18, 2)) <= 0.01, before
    assert round(merged["amountUSD"] + merged["customerOutstandingUSD"], 2) == 72.18
    # amountLocal is real LYD: the dollars at the debt's own rate, never X x 13.857.
    assert abs(merged["amountLocal"] - round(dollars * 700 / 72.18, 2)) <= 0.01
    assert merged["amountLocal"] + merged["remainingDue"] == pytest.approx(700.0, abs=0.001)
    assert merged["amountCollectedFromCustomer"] == merged["amountLocal"]  # one LYD figure (r5x #3); the typed figure stays in the client's DELIVERED history row


@pytest.mark.parametrize(
    "old, debt, rate, dollars, debt_local",
    [(LIBYANA_OLD, LIBYANA_DEBT, 13.857, 72.18, 700.0), (MADAR_OLD, MADAR_DEBT, 12.9333, 77.33, 750.0)],
    ids=["libyana", "madar"],
)
@pytest.mark.parametrize("method", ["Cash (USD)", "USDT", "Bank Transfer (USD)"])
def test_an_exact_usd_collection_is_paid_exact_in_real_lyd(old, debt, rate, dollars, debt_local, method):
    """The exact dollars were saved OVERPAID 300.20 LYD (Madar 250.13) with amountLocal 1000.2 / 1000.13."""
    merged = _truth(old, round(dollars * rate, 2), debt, payments=[_dollar_row(dollars, rate, method)])
    assert merged["amountUSD"] == dollars
    assert merged["paymentResult"] == "PAID_EXACT"  # before: OVERPAID
    assert merged["overpaidAmount"] == 0.0 and merged["remainingDue"] == 0.0  # before: 300.2 / 250.13
    assert merged["amountLocal"] == debt_local  # before: 1000.2 / 1000.13
    assert merged["status"] == "Paid" and merged["isPaid"] is True
    assert merged["customerOutstandingUSD"] == 0.0


@pytest.mark.parametrize(
    "old, debt, rate, covered",
    [(LIBYANA_OLD, LIBYANA_DEBT, 13.857, 8), (LIBYANA_OLD, LIBYANA_DEBT, 13.857, 52),
     (MADAR_OLD, MADAR_DEBT, 12.9333, 12), (MADAR_OLD, MADAR_DEBT, 12.9333, 27)],
    ids=["libyana-8", "libyana-52", "madar-12", "madar-27"],
)
def test_an_exact_usd_collection_on_a_company_covered_plan_is_paid_exact(old, debt, rate, covered):
    """The customer's exact share in dollars must match the covered split: converting the cent-rounded LYD
    straight across saved $64.18 on a $72.18 Libyana plan with $8 covered as Not Paid, 0.01 LYD short."""
    share = round(debt["usdMinor"] / 100 - covered, 2)
    merged = _truth({**old, "companyCoveredUSD": covered}, round(share * rate, 2), debt,
                    payments=[_dollar_row(share, rate)])
    assert merged["amountUSD"] == share
    assert merged["paymentResult"] == "PAID_EXACT"  # before this review: UNDERPAID 0.01 LYD
    assert merged["remainingDue"] == 0.0 and merged["overpaidAmount"] == 0.0
    assert merged["status"] == "Paid" and merged["isPaid"] is True
    assert merged["customerOutstandingUSD"] == 0.0


def test_only_the_lyd_a_dollar_row_priced_at_the_stored_rate_is_converted():
    """$30 of USD (415.71 "LYD") plus 600 Libyana units (420 LYD): 835.71 read as 135.71 LYD overpaid."""
    merged = _truth(LIBYANA_OLD, 835.71, LIBYANA_DEBT, payments=[
        _dollar_row(30, 13.857), {"method": "Libyana", "amount": 600, "rate": 0.7, "rate2": 13.857}])
    assert merged["amountUSD"] == 73.31  # unchanged: $30 + 420 LYD at the debt's 9.698
    assert merged["paymentResult"] == "OVERPAID"
    assert merged["overpaidAmount"] == 10.94  # before: 135.71 ($30 is 290.94 real LYD, not 415.71)
    assert merged["amountLocal"] == 710.94  # before: 835.71
    # LYD itself keeps its reading: the plan paid in Libyana units, and USD cash on a receipt whose
    # stored rate is real LYD per USD (a Cash plan), are judged on the LYD collected, as before.
    lyd = _truth(LIBYANA_OLD, 700, LIBYANA_DEBT, payments=[{**LIBYANA_PLAN, "collectionType": "delivery"}])
    assert (lyd["amountUSD"], lyd["amountLocal"], lyd["paymentResult"]) == (72.18, 700.0, "PAID_EXACT")
    cash_plan = {**LIBYANA_OLD, "exchangeRate": 9.7,
                 "plannedPayments": [{"method": "Cash (LYD)", "amount": 700, "rate": 1, "rate2": 9.7}]}
    usd = _truth(cash_plan, 700.15, {"usdMinor": 7218, "localMinor": 70015, "source": "stored_debt",
                                     "linkedAdIds": []}, payments=[_dollar_row(72.18, 9.7)])
    assert (usd["amountUSD"], usd["amountLocal"], usd["paymentResult"]) == (72.18, 700.15, "PAID_EXACT")


def test_a_dollar_row_held_to_the_lyd_sent_is_not_a_full_payment():
    """A $100 row with only 700 "LYD" sent credits $50.52 (700 / 13.857), and was saved PAID_EXACT."""
    merged = _truth(LIBYANA_OLD, 700, LIBYANA_DEBT, payments=[_dollar_row(100, 13.857)])
    assert merged["amountUSD"] == 50.52  # unchanged
    assert merged["paymentResult"] == "UNDERPAID" and merged["status"] == "Not Paid"  # before: PAID_EXACT, Paid
    assert round(merged["amountUSD"] + merged["customerOutstandingUSD"], 2) == 72.18


@pytest.mark.parametrize("source", ["stored_debt", "linked_ads"])
def test_a_full_usd_payment_on_a_rate_one_receipt_is_paid(source):
    """$50 of USD cash priced at the stored 1 arrives as "50 LYD": saved Not Paid with 435 LYD owed."""
    debt = {"usdMinor": 5000, "localMinor": 48500, "source": source, "linkedAdIds": []}
    merged = _truth(RATE_ONE_OLD, 50, debt, payments=[_dollar_row(50, 1)])
    assert merged["amountUSD"] == 50.0
    assert merged["paymentResult"] == "PAID_EXACT"  # before: UNDERPAID
    assert merged["remainingDue"] == 0.0  # before: 435.0
    assert merged["customerOutstandingUSD"] == 0.0  # before: 44.85
    assert merged["status"] == "Paid" and merged["isPaid"] is True  # before: Not Paid
    assert merged["amountLocal"] == 485.0  # before: 50.0
    # A partial $20 owes exactly the other $30.
    partial = _truth(RATE_ONE_OLD, 20, debt, payments=[_dollar_row(20, 1)])
    assert partial["paymentResult"] == "UNDERPAID" and partial["status"] == "Not Paid"
    assert partial["remainingDue"] == 291.0 and partial["customerOutstandingUSD"] == 30.0  # before: 465 / 47.94


def test_the_overpay_guard_reads_real_lyd():
    """$5,000 typed on a $50 rate-1 debt arrived as "5,000 LYD", under the 10,000 LYD guard: saved $5,000 paid."""
    debt = {"usdMinor": 5000, "localMinor": 48500, "source": "stored_debt", "linkedAdIds": []}
    with pytest.raises(HTTPException) as refused:  # before: saved OVERPAID, amountUSD 5000.0
        _truth(RATE_ONE_OLD, 5000, debt, payments=[_dollar_row(5000, 1)])
    assert refused.value.status_code == 400
    assert refused.value.detail == "Collected amount far exceeds the delivery debt; office confirmation required"


# ---------------------------------------------------------------- through the real completion route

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
    email = f"r5settle-{name}-{TAG}@tests.albayanhub.com"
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
    customer_id = f"r5settle_{slug}_{TAG}"
    suffix = int.from_bytes(hashlib.sha256(customer_id.encode("utf-8")).digest()[:8], "big") % 100_000_000
    created = client.post("/api/collections/customers", json={"id": customer_id, "data": {
        "name": customer_id, "phones": [f"09{suffix:08d}"]}}, cookies=actors["admin"]["cookies"])
    assert created.status_code == 200, created.text
    _MADE.append(customer_id)
    return customer_id


def _libyana_receipt(actors, customer_id: str) -> str:
    """A D receipt as the receipt form saves a one-row Libyana plan (Not Paid + Delivery)."""
    created = client.post(RECEIPTS, json={"data": {
        "recordType": "receipt", "customerId": customer_id, "status": "Not Paid", "isPaid": False,
        "statusDetail": {"notPaidCollection": "delivery"}, "tempReceiptNo": "D" + _number(),
        "receiptType": "DELIVERY_TEMP", "deliveryStatus": "Needs Delivery",
        "deliveryPersonId": actors["driver"]["id"], "isReceivedInOffice": False, "payments": [],
        "amountUSD": 72.18, "amountLocal": 700, "debtAmountUSD": 72.18, "debtAmountLocal": 700,
        "exchangeRate": 13.857, "plannedPayments": [{**LIBYANA_PLAN, "collectionType": "delivery"}],
        "paymentMethod": "Libyana",
    }}, cookies=actors["admin"]["cookies"])
    assert created.status_code == 200, created.text
    receipt_id = created.json()["id"]
    _MADE.append(receipt_id)
    return receipt_id


def _driver_ad_holding_the_due(actors, customer_id: str, receipt_id: str) -> None:
    ad_id = f"r5settle_ad_{secrets.token_hex(4)}"
    created = client.post("/api/ads/mutate", json={
        "action": "create", "adId": ad_id, "idempotencyKey": f"{ad_id}-create",
        "data": {
            "customerId": customer_id, "paymentStatus": "not_paid", "collectionMethod": "driver",
            "exchangeRate": 9.7, "driverBudgetUSD": 72.18,
            "linkedDeliveryReceiptId": receipt_id, "receiptId": receipt_id,
            "receiptAllocations": [], "mergedPaidAllocations": [],
            "dueAllocations": [{"receiptId": receipt_id, "amountUSD": 72.18}],
        },
    }, cookies=actors["admin"]["cookies"])
    assert created.status_code == 200, created.text
    _MADE.append(ad_id)


def _patch(actors, who: str, receipt_id: str, data: dict):
    return client.patch(f"{RECEIPTS}/{receipt_id}", json={"data": data}, cookies=actors[who]["cookies"])


def _stored(receipt_id: str) -> dict:
    """The row exactly as persisted (reads re-derive customerOutstandingUSD; the month close does not)."""
    with db_conn() as conn:
        raw = conn.execute(text("SELECT data_json FROM entities WHERE id = :id"), {"id": receipt_id}).scalar()
    return json_loads(raw)


@pytest.mark.parametrize("ad_holds_the_due", [False, True], ids=["no-ad", "ad-holds-the-due"])
def test_a_partial_usd_completion_through_the_route_keeps_the_remaining_debt(actors, ad_holds_the_due):
    """$51 of USD cash on a $72.18 Libyana plan: saved Paid / OVERPAID, or 409 when an ad held the due."""
    customer_id = _customer(actors, f"partial_usd_{int(ad_holds_the_due)}")
    receipt_id = _libyana_receipt(actors, customer_id)
    if ad_holds_the_due:
        _driver_ad_holding_the_due(actors, customer_id, receipt_id)
    accepted = _patch(actors, "driver", receipt_id, {"deliveryStatus": "In Progress"})
    assert accepted.status_code == 200, accepted.text

    done = _patch(actors, "driver", receipt_id, {
        "deliveryStatus": "Delivered", "finalReceiptNo": _number(), "receiptImage": PROOF,
        "amountCollectedFromCustomer": 706.71, "actualDeliveryFeeCollected": 0,
        "payments": [_dollar_row(51, 13.857)], "paymentMethod": "Cash (USD)",
    })
    # before: 200 Paid / OVERPAID 6.71 (no ad), 409 "Receipt amount is below committed ads and transfers" (ad)
    assert done.status_code == 200, done.text
    saved = done.json()["data"]
    assert saved["deliveryStatus"] == "Delivered"
    assert saved["status"] == "Not Paid" and saved["isPaid"] is False
    assert saved["paymentResult"] == "UNDERPAID" and float(saved["remainingDue"]) == 205.4
    assert float(saved["amountUSD"]) == 51.0 and float(saved["amountLocal"]) == 494.6
    stored = _stored(receipt_id)
    assert stored["status"] == "Not Paid" and stored["paymentResult"] == "UNDERPAID"
    assert stored["customerOutstandingUSD"] == 21.18  # before: 0.0, the $21.18 shortfall erased
    assert float(stored["amountCollectedFromCustomer"]) == 494.6  # one LYD figure with amountLocal (r5x #3)
    assert float(stored["debtAmountUSD"]) == 72.18 and float(stored["debtAmountLocal"]) == 700.0
