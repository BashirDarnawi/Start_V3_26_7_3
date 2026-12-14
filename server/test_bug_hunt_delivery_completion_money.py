"""Bug hunt b01: delivery completion money.

Behaviour tests for four ways a delivery completion wrote the wrong money; each failed before its fix:

* server-core-17#1  a zero-value D receipt whose linked Driver ad debt had no trusted rate (the 0.001
  sentinel copied from a blank-rate receipt, a mirror priced at it even beside a real rate set alone,
  or no rate at all) turned the driver's LYD into 1000x (or 9.7x) USD credit. The completion is now
  refused until the office records the receipt's rate. A stored receipt rate of 1 (the junk value)
  yields to the debt's own pair the same way;
* lens-money-parity#1  a receipt planned as ONE Libyana or Madar row stores that method's own Rate 2
  (units per USD), and the completion divided the collected LYD by it: an exact payment was credited
  70-75% of its promised dollars, and an ad holding the advertised due stranded the job with a 409.
  The debt's own LYD/USD ratio converts now, except for the LYD the completion form priced a DOLLAR
  row at (its Rate 1 is the receipt's stored rate, in every installed bundle): that converts back at
  the stored rate, so USD cash is never credited 1/0.70 of the dollars paid (the first fix did that);
* server-core-30#2  an admin completion re-derived a legacy receipt paid in the office with only ONE
  paid flag (status "Paid" without isPaid, or isPaid without a status) and wiped its office payment;
* server-core-20#1  a driver completing a job the office had already settled stored the client's
  debtAmountUSD / debtAmountLocal over the receipt's debt baseline.

Users are made here with unique emails; every record made here is soft-deleted at the end.
Run: python -m pytest server/test_bug_hunt_delivery_completion_money.py -q
"""

import hashlib
import os
import re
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
from server.settlement_truth import apply_delivery_completion_truth


ROOT = Path(__file__).resolve().parent.parent
client = TestClient(main.app, headers={"Origin": "http://testserver"}, client=("192.0.2.91", 50000))
PW = "BugHuntB01MoneyPassword1!"
TAG = secrets.token_hex(4)
RECEIPTS = "/api/collections/receipts"
PROOF = "data:image/jpeg;base64,YQ=="
RATE_REFUSAL = "Linked ad debt has no usable exchange rate; the office must set the receipt's exchange rate first"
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
    email = f"b01money-{name}-{TAG}@tests.albayanhub.com"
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
    customer_id = f"b01money_{slug}_{TAG}"
    suffix = int.from_bytes(hashlib.sha256(customer_id.encode("utf-8")).digest()[:8], "big") % 100_000_000
    created = client.post("/api/collections/customers", json={"id": customer_id, "data": {
        "name": customer_id, "phones": [f"09{suffix:08d}"]}}, cookies=actors["admin"]["cookies"])
    assert created.status_code == 200, created.text
    _MADE.append(customer_id)
    return customer_id


def _d_receipt(actors, customer_id: str, **data) -> dict:
    """A temp D receipt as the receipt form saves it (Not Paid + Delivery, the assigned driver)."""
    body = {
        "recordType": "receipt", "customerId": customer_id, "status": "Not Paid", "isPaid": False,
        "statusDetail": {"notPaidCollection": "delivery"}, "tempReceiptNo": "D" + _number(),
        "receiptType": "DELIVERY_TEMP", "deliveryStatus": "Needs Delivery",
        "deliveryPersonId": actors["driver"]["id"], "isReceivedInOffice": False, "payments": [],
        **data,
    }
    created = client.post(RECEIPTS, json={"data": body}, cookies=actors["admin"]["cookies"])
    assert created.status_code == 200, created.text
    _MADE.append(created.json()["id"])
    return created.json()


def _raw(collection: str, entity_id: str, data: dict, actors) -> None:
    """Old-format rows go in exactly as stored, never through today's create API (DATA_COMPATIBILITY)."""
    stamp = now_ms()
    with db_conn() as conn:
        conn.execute(
            text("INSERT INTO entities (type,id,data_json,deleted,created_at,created_by,last_modified) "
                 "VALUES (:type,:id,:data,false,:t,:by,:t)"),
            {"type": collection, "id": entity_id, "data": json_dumps({"id": entity_id, **data}),
             "t": stamp, "by": actors["admin"]["id"]},
        )
    _MADE.append(entity_id)


def _driver_ad(actors, customer_id: str, receipt_id: str, budget: float, *, due: float = 0) -> dict:
    ad_id = f"b01money_ad_{secrets.token_hex(4)}"
    created = client.post("/api/ads/mutate", json={
        "action": "create", "adId": ad_id, "idempotencyKey": f"{ad_id}-create",
        "data": {
            "customerId": customer_id, "paymentStatus": "not_paid", "collectionMethod": "driver",
            "exchangeRate": 9.7, "driverBudgetUSD": budget,
            "linkedDeliveryReceiptId": receipt_id, "receiptId": receipt_id,
            "receiptAllocations": [], "mergedPaidAllocations": [],
            "dueAllocations": [{"receiptId": receipt_id, "amountUSD": due}] if due else [],
        },
    }, cookies=actors["admin"]["cookies"])
    assert created.status_code == 200, created.text
    _MADE.append(ad_id)
    return {**created.json()["ad"]["data"], "id": ad_id}


def _patch(actors, who: str, receipt_id: str, data: dict):
    return client.patch(f"{RECEIPTS}/{receipt_id}", json={"data": data}, cookies=actors[who]["cookies"])


def _get(actors, receipt_id: str) -> dict:
    response = client.get(f"{RECEIPTS}/{receipt_id}", cookies=actors["admin"]["cookies"])
    assert response.status_code == 200, response.text
    return response.json()["data"]


def _accept(actors, receipt_id: str) -> None:
    accepted = _patch(actors, "driver", receipt_id, {"deliveryStatus": "In Progress"})
    assert accepted.status_code == 200, accepted.text


def _complete(actors, who: str, receipt_id: str, collected: float, **extra):
    return _patch(actors, who, receipt_id, {
        "deliveryStatus": "Delivered", "finalReceiptNo": _number(), "receiptImage": PROOF,
        "amountCollectedFromCustomer": collected, "actualDeliveryFeeCollected": 0, **extra,
    })


# ---------------------------------------------------------------- server-core-17#1: never a guessed ad debt rate

@pytest.mark.parametrize(
    "budget, mirror_local, cash, ad_rate_set_alone",
    [
        (50, 0.05, 485, False),  # $50 x 0.001 = 0.05 LYD: the mirror ratio is exactly the sentinel
        (55, 0.06, 533.5, False),  # $55 x 0.001 rounds UP to 0.06 LYD: a ratio of 0.00109 passes the rate validator
        # A generic PATCH may set the ad's exchangeRate alone (it is no funding field), so a real 9.7
        # sat beside the 0.06 LYD mirror and the mirror's 0.00109 still priced the target.
        (55, 0.06, 533.5, True),
    ],
    ids=["exact-sentinel", "rounded-sentinel", "ad-rate-set-alone"],
)
def test_a_sentinel_rate_linked_ad_debt_is_refused_until_the_office_sets_the_rate(actors, budget, mirror_local, cash,
                                                                                   ad_rate_set_alone):
    """485 LYD collected on a $50 linked-ad debt mirrored at the 0.001 sentinel was credited as $485,000."""
    customer_id = _customer(actors, f"sentinel_{budget}_{int(ad_rate_set_alone)}")
    receipt = _d_receipt(actors, customer_id, amountUSD=0, amountLocal=0, debtAmountUSD=0, debtAmountLocal=0,
                         exchangeRate=0)  # a blank Rate 2: stored as the 0.001 sentinel
    assert receipt["data"]["exchangeRate"] == 0.001
    ad = _driver_ad(actors, customer_id, receipt["id"], budget)
    # The server copied the receipt's sentinel onto the ad: its mirror prices the dollars at 0.001.
    assert ad["exchangeRate"] == 0.001 and ad["amountLocal"] == mirror_local
    if ad_rate_set_alone:
        current = client.get(f"/api/collections/ads/{ad['id']}", cookies=actors["admin"]["cookies"])
        assert current.status_code == 200, current.text
        patched = client.patch(f"/api/collections/ads/{ad['id']}", json={
            "data": {"exchangeRate": 9.7}, "expectedLastModified": current.json()["lastModified"],
        }, cookies=actors["admin"]["cookies"])
        assert patched.status_code == 200, patched.text
        assert patched.json()["data"]["exchangeRate"] == 9.7 and patched.json()["data"]["amountLocal"] == mirror_local
    _accept(actors, receipt["id"])

    refused = _complete(actors, "driver", receipt["id"], cash)
    # before: 200, Paid, OVERPAID, amountUSD 485000.0 / 489041.67 (/ 489041.67 with the rate set alone)
    assert refused.status_code == 409, refused.text
    assert refused.json()["detail"] == RATE_REFUSAL
    stored = _get(actors, receipt["id"])
    assert stored["deliveryStatus"] == "In Progress"
    assert stored["status"] == "Not Paid" and float(stored["amountUSD"]) == 0.0

    # Once the office records the receipt's real rate, the same cash pays exactly the debt.
    fixed = _patch(actors, "admin", receipt["id"], {"exchangeRate": 9.7})
    assert fixed.status_code == 200, fixed.text
    done = _complete(actors, "driver", receipt["id"], cash)
    assert done.status_code == 200, done.text
    saved = done.json()["data"]
    assert saved["paymentResult"] == "PAID_EXACT" and saved["status"] == "Paid"
    assert float(saved["amountUSD"]) == budget and float(saved["amountLocal"]) == cash
    assert float(saved["debtAmountUSD"]) == budget and float(saved["debtAmountLocal"]) == cash


def test_a_rateless_receipt_never_prices_an_old_format_ad_debt_at_one(actors):
    """With no rate on the receipt or its old-format ad, the target invented 1: 485 LYD on a $50 debt became $485."""
    customer_id = _customer(actors, "rateless")
    receipt_id, ad_id = f"b01money_rateless_receipt_{TAG}", f"b01money_rateless_ad_{TAG}"
    _raw("receipts", receipt_id, {
        "recordType": "receipt", "customerId": customer_id, "status": "Not Paid", "isPaid": False,
        "amountUSD": 0, "amountLocal": 0, "statusDetail": {"notPaidCollection": "delivery"},
        "tempReceiptNo": "D" + _number(), "deliveryStatus": "Needs Delivery",
        "deliveryPersonId": actors["driver"]["id"],
    }, actors)
    _raw("ads", ad_id, {  # from before amountLocal / exchangeRate were stored on Driver ads
        "recordType": "ad", "customerId": customer_id, "paymentStatus": "not_paid", "status": "Active",
        "collectionMethod": "driver", "linkedDeliveryReceiptId": receipt_id, "receiptId": receipt_id,
        "amountUSD": 50,
    }, actors)
    _accept(actors, receipt_id)

    refused = _complete(actors, "driver", receipt_id, 485)
    assert refused.status_code == 409, refused.text  # before: 200, amountUSD 485.0, exchangeRate 1.0
    stored = _get(actors, receipt_id)
    assert stored["deliveryStatus"] == "In Progress"
    assert float(stored["amountUSD"]) == 0.0 and "exchangeRate" not in stored


def test_the_collection_target_never_guesses_a_linked_ad_rate():
    """A blank-rate receipt priced its ad debt at the ad's 0.001 mirror, at _financial_rate's invented 1, or at a made-up 1."""
    receipt = {
        "customerId": "b01money_unit_customer", "status": "Not Paid", "isPaid": False,
        "amountUSD": 0, "amountLocal": 0, "exchangeRate": 0.001, "tempReceiptNo": "D7300001",
        "receiptType": "DELIVERY_TEMP", "deliveryStatus": "In Progress",
    }

    def ad_row(ad_id: str, **data) -> dict:
        return {"id": ad_id, "deleted": False, "data_json": json_dumps({
            "recordType": "ad", "customerId": "b01money_unit_customer", "paymentStatus": "not_paid",
            "collectionMethod": "driver", "status": "Active", "linkedDeliveryReceiptId": "b01money_unit_receipt",
            "amountUSD": 50, **data,
        })}

    trusted = ad_row("b01money_unit_trusted", amountLocal=485, exchangeRate=9.7)
    # A real historical mirror still repairs the blank receipt rate, with or without a stored ad rate.
    for ad in (trusted, ad_row("b01money_unit_legacy", amountLocal=485)):
        target = main._financial_delivery_collection_target("b01money_unit_receipt", receipt, [ad])
        assert (target["usdMinor"], target["localMinor"], target["source"]) == (5000, 48500, "linked_ads")
    # The ad's own rate prices its mirror to the cent, as _financial_derive_ad rounds it: $0.37 x 9.7 = 3.59 LYD.
    cents = ad_row("b01money_unit_cents", amountUSD=0.37, amountLocal=3.59, exchangeRate=9.7)
    target = main._financial_delivery_collection_target("b01money_unit_receipt", receipt, [cents])
    assert (target["usdMinor"], target["localMinor"]) == (37, 359)
    untrusted_mirrors = (
        {"amountLocal": 0.05, "exchangeRate": 0.001},  # the sentinel copied from the receipt
        {"amountUSD": 55, "amountLocal": 0.06, "exchangeRate": 0.001},  # the same, rounded up to a cent
        # The same 0.06 LYD mirror beside a real rate set alone by a generic PATCH: the rate does
        # not price the mirror, so the mirror's 0.00109 must not win (before: a 0.06 LYD target).
        {"amountUSD": 55, "amountLocal": 0.06, "exchangeRate": 9.7},
        {"amountUSD": 55, "amountLocal": 0.06},  # a sentinel-priced mirror with no stored rate
        {"amountLocal": 475, "exchangeRate": 9.7},  # a real mirror its own rate disagrees with: either is a guess
        {"amountLocal": 50, "exchangeRate": 1.0},  # _financial_rate's invented 1 for a missing rate
        {},  # an old row with no rate at all (the fallback made up 1)
    )
    for mirror in untrusted_mirrors:
        with pytest.raises(HTTPException) as refused:  # before: a 0.05 / 0.06 / 0.06 / 0.06 / 475 / 50 / 50 LYD target
            main._financial_delivery_collection_target(
                "b01money_unit_receipt", receipt, [ad_row("b01money_unit_untrusted", **mirror)])
        assert refused.value.status_code == 409 and refused.value.detail == RATE_REFUSAL, mirror
    # A receipt rate of exactly 1 is the invented one too (validate_exchange_rate stores 1.0 for junk).
    with pytest.raises(HTTPException):
        main._financial_delivery_collection_target("b01money_unit_receipt", {**receipt, "exchangeRate": 1.0}, [
            ad_row("b01money_unit_untrusted", amountLocal=50, exchangeRate=1.0)])
    # One untrusted ad beside a trusted one refuses the whole target: half a guess still skews the rate.
    with pytest.raises(HTTPException):
        main._financial_delivery_collection_target("b01money_unit_receipt", receipt, [
            trusted, ad_row("b01money_unit_untrusted", amountLocal=0.05, exchangeRate=0.001)])


def _truth(old: dict, collected: float, target: dict, **completion) -> dict:
    merged = {**old, "deliveryStatus": "Delivered", "amountCollectedFromCustomer": collected, **completion}
    apply_delivery_completion_truth(
        "b01money_unit_receipt", old, merged, [],
        delivery_collection_target=lambda *_: target,
        valid_rate=main._financial_valid_rate,
        overpay_abs_local=main._DELIVERY_OVERPAY_ABS_LOCAL,
        overpay_ratio=main._DELIVERY_OVERPAY_RATIO,
    )
    return merged


def test_the_completion_truth_never_converts_cash_through_a_sentinel_debt_ratio():
    """A linked-ads debt of $50 = 0.05 LYD made the truth divide 485 LYD by 0.001: $485,000 of credit."""
    old = {"deliveryStatus": "In Progress", "status": "Not Paid", "isPaid": False, "exchangeRate": 0.001}
    merged = _truth(old, 485, {"usdMinor": 5000, "localMinor": 5, "source": "linked_ads", "linkedAdIds": ["a"]})
    # No trusted rate anywhere: the historical no-rate answer (the USD debt), never LYD / 0.001.
    assert merged["amountUSD"] == 50.0  # before: 485000.0
    assert merged["exchangeRate"] == 0.001
    # A stored debt pair priced at the sentinel is no converter either: the receipt's real rate is.
    old_rated = {**old, "exchangeRate": 9.7}
    stored = _truth(old_rated, 485, {"usdMinor": 5000, "localMinor": 5, "source": "stored_debt", "linkedAdIds": []})
    assert stored["amountUSD"] == 50.0


def test_only_a_libyana_or_madar_rate_2_gives_way_to_the_debts_own_lyd_rate():
    """The truth divided an exact 700 LYD by a one-row Libyana plan's Rate 2 (units per USD): $50.52 of $72.18."""
    old = {"deliveryStatus": "In Progress", "status": "Not Paid", "isPaid": False, "exchangeRate": 13.857,
           "plannedPayments": [{"method": "Libyana", "amount": 1000, "rate": 0.7, "rate2": 13.857}]}
    target = {"usdMinor": 7218, "localMinor": 70000, "source": "stored_debt", "linkedAdIds": []}
    libyana = _truth(old, 700, target)
    assert libyana["amountUSD"] == 72.18 and libyana["paymentResult"] == "PAID_EXACT"  # before: 50.52
    assert libyana["exchangeRate"] == 13.857  # the stored rate is history: not rewritten
    # An old receipt keeps its plan in payments: the same reading.
    legacy = _truth({**old, "plannedPayments": None, "payments": old["plannedPayments"]}, 500, target)
    assert legacy["amountUSD"] == 51.56 and legacy["customerOutstandingUSD"] == 20.62  # adds up to $72.18
    # Never for a Rate 1 the server clamped from 0 to 0.001 (Bank Transfer, LTT, Sadad): a re-saved
    # plan's debt LYD is then 0.5 for $51.56, and dividing 500 LYD by that pair would pay $51,560.
    clamped = {**old, "exchangeRate": 9.7,
               "plannedPayments": [{"method": "Bank Transfer (LYD)", "amount": 500, "rate": 0.001, "rate2": 9.7}]}
    bank = _truth(clamped, 500, {"usdMinor": 5156, "localMinor": 50, "source": "stored_debt", "linkedAdIds": []})
    assert bank["amountUSD"] == 51.55  # 500 / 9.7, as before
    # A Cash plan's stored rate is already LYD per USD: unchanged (700 / 9.7).
    cash = {**old, "exchangeRate": 9.7, "plannedPayments": [{"method": "Cash (LYD)", "amount": 700, "rate": 1, "rate2": 9.7}]}
    assert _truth(cash, 700, target)["amountUSD"] == 72.16


def test_dollar_rows_convert_back_at_the_rate_the_completion_form_priced_them_at():
    """The completion form prices a dollar row at the receipt's stored rate; the debt ratio paid $103.13 for $72.18 of USD."""
    old = {"deliveryStatus": "In Progress", "status": "Not Paid", "isPaid": False, "exchangeRate": 13.857,
           "plannedPayments": [{"method": "Libyana", "amount": 1000, "rate": 0.7, "rate2": 13.857}]}
    target = {"usdMinor": 7218, "localMinor": 70000, "source": "stored_debt", "linkedAdIds": []}

    def row(method: str, amount: float, rate: float, rate2: float = 13.857) -> dict:
        return {"method": method, "amount": amount, "rate": rate, "rate2": rate2, "collectionType": "delivery"}

    # A split collection: $30 of USD cash (Rate 1 seeded with 13.857 = 415.71 LYD) plus 600 Libyana
    # units (420 LYD). Each part converts at the rate it was priced at: $30 + 420 / (700 / 72.18).
    split = _truth(old, 835.71, target, payments=[row("Cash (USD)", 30, 13.857), row("Libyana", 600, 0.7)])
    assert split["amountUSD"] == 73.31  # before: 60.31 (all at 13.857); the r1 patch: 86.17 (all at the ratio)
    assert (split["payments"][0]["rate"], split["payments"][0]["rate2"]) == (9.698, 9.698)  # still backs its own $30, in the debt's own LYD (r5x #3)
    backed = main._receipt_payments_credit_minor(split["payments"])
    assert backed is not None and abs(backed - 7331) <= 1, split["payments"]
    # The method switch rounds the seeded Rate 1 to the cent (13.86): only that cent rounding remains.
    rounded = _truth(old, 1000.41, target, payments=[row("Cash (USD)", 72.18, 13.86)])
    assert abs(rounded["amountUSD"] - 72.18) <= 0.02  # the r1 patch: 103.16
    # Bundles from July to mid-September 2026 seeded Rate 1 with today's LYD rate: that LYD is real LYD.
    older = _truth(old, 700.15, target, payments=[row("Cash (USD)", 72.18, 9.7, 9.7)])
    assert abs(older["amountUSD"] - 72.18) <= 0.02  # before: 50.53
    # A dollar row never claims more LYD than was collected: its $100 is held to the 700 LYD sent.
    capped = _truth(old, 700, target, payments=[row("Cash (USD)", 100, 13.857)])
    assert capped["amountUSD"] == 50.52  # 700 / 13.857, never the row's $100


def test_a_stored_rate_of_one_yields_to_the_debts_own_pair():
    """validate_exchange_rate stores 1 for a junk rate; 485 LYD collected on a $50 / 485 LYD debt was credited $485."""
    for source in ("stored_debt", "linked_ads"):
        old = {"deliveryStatus": "In Progress", "status": "Not Paid", "isPaid": False, "exchangeRate": 1.0}
        target = {"usdMinor": 5000, "localMinor": 48500, "source": source, "linkedAdIds": []}
        lyd = _truth(old, 485, target, payments=[
            {"method": "Cash (LYD)", "amount": 485, "rate": 1, "rate2": 1, "collectionType": "delivery"}])
        assert lyd["amountUSD"] == 50.0 and lyd["paymentResult"] == "PAID_EXACT", source  # before: 485.0
        # The completion form priced a dollar row at that stored 1: $50 of USD cash arrives as "50 LYD".
        usd = _truth(old, 50, target, payments=[
            {"method": "Cash (USD)", "amount": 50, "rate": 1, "rate2": 1, "collectionType": "delivery"}])
        assert usd["amountUSD"] == 50.0, source  # never 50 / 9.7 = $5.15


# ---------------------------------------------------------------- lens-money-parity#1: the debt's own LYD/USD ratio converts

@pytest.mark.parametrize(
    "method, amount, rate1, rate2, debt_local, promised_usd",
    [
        # Rate 2 of a Libyana / Madar row is units per USD (13.857 = 9.70 / 0.70). The form stores a
        # single row's Rate 2 as the receipt's exchangeRate, but that is not LYD per USD.
        ("Libyana", 1000, 0.70, 13.857, 700, 72.18),
        ("Madar", 1000, 0.75, 12.9333, 750, 77.33),
    ],
    ids=["libyana", "madar"],
)
def test_an_exact_collection_credits_the_dollars_the_receipt_promised(actors, method, amount, rate1, rate2,
                                                                       debt_local, promised_usd):
    """An exact 700 LYD payment of a one-row Libyana plan (Rate 2 13.857) was credited $50.52 of its promised $72.18."""
    customer_id = _customer(actors, "exact_" + method.split()[0].lower())
    row = {"method": method, "amount": amount, "rate": rate1, "rate2": rate2}
    receipt = _d_receipt(actors, customer_id, amountUSD=promised_usd, amountLocal=debt_local,
                         debtAmountUSD=promised_usd, debtAmountLocal=debt_local, exchangeRate=rate2,
                         plannedPayments=[{**row, "collectionType": "delivery"}], paymentMethod=method)
    _accept(actors, receipt["id"])

    done = _complete(actors, "driver", receipt["id"], debt_local,
                     payments=[{**row, "collectionType": "delivery"}], paymentMethod=method)
    assert done.status_code == 200, done.text
    saved = done.json()["data"]
    assert saved["paymentResult"] == "PAID_EXACT" and saved["status"] == "Paid"
    assert float(saved["amountUSD"]) == promised_usd  # before: 50.52 / 57.99
    assert float(saved["amountLocal"]) == debt_local and float(saved["debtAmountUSD"]) == promised_usd
    assert saved["exchangeRate"] == rate2  # the office's stored rate is history: not rewritten
    # The completion row still backs exactly the dollars credited for it (before: 5052 for Libyana).
    backed = main._receipt_payments_credit_minor(saved["payments"])
    assert backed is not None and abs(backed - round(promised_usd * 100)) <= 1, saved["payments"]


@pytest.mark.parametrize("dollar_method", ["Cash (USD)", "USDT", "Bank Transfer (USD)"])
@pytest.mark.parametrize(
    "plan_method, rate1, rate2, debt_local, promised_usd",
    [("Libyana", 0.70, 13.857, 700, 72.18), ("Madar", 0.75, 12.9333, 750, 77.33)],
    ids=["libyana", "madar"],
)
def test_an_exact_usd_collection_on_a_libyana_or_madar_plan_credits_the_dollars_paid(
        actors, dollar_method, plan_method, rate1, rate2, debt_local, promised_usd):
    """The completion form prices USD at the receipt's own rate (Rate 1 = Rate 2 = 13.857): the r1 fix paid $103.13 for $72.18."""
    customer_id = _customer(actors, f"usd_{plan_method.lower()}_{dollar_method.split()[0].lower()}")
    plan_row = {"method": plan_method, "amount": 1000, "rate": rate1, "rate2": rate2, "collectionType": "delivery"}
    receipt = _d_receipt(actors, customer_id, amountUSD=promised_usd, amountLocal=debt_local,
                         debtAmountUSD=promised_usd, debtAmountLocal=debt_local, exchangeRate=rate2,
                         plannedPayments=[plan_row], paymentMethod=plan_method)
    _accept(actors, receipt["id"])

    # Exactly what the modal sends (every installed bundle seeds this way): R1 = $ x the receipt's rate.
    usd_row = {"method": dollar_method, "amount": promised_usd, "rate": rate2, "rate2": rate2, "collectionType": "delivery"}
    collected = round(promised_usd * rate2, 2)  # 1000.2 LYD for Libyana, 1000.13 for Madar
    done = _complete(actors, "driver", receipt["id"], collected, payments=[usd_row], paymentMethod=dollar_method)
    assert done.status_code == 200, done.text
    saved = done.json()["data"]
    assert float(saved["amountUSD"]) == promised_usd, saved  # the r1 fix: 103.13 / 103.12
    assert saved["status"] == "Paid" and saved["isPaid"] is True
    assert saved["exchangeRate"] == rate2
    # The stored dollar row backs exactly the dollars credited (the r1 fix rewrote its Rate 2 to 9.698: $103.14).
    backed = main._receipt_payments_credit_minor(saved["payments"])
    assert backed is not None and abs(backed - round(promised_usd * 100)) <= 1, saved["payments"]


@pytest.mark.parametrize(
    "collected, rows",
    [
        (1000.2, [{"method": "Cash (USD)", "amount": 72.18, "rate": 13.857, "rate2": 13.857}]),
        (700, [{"method": "Cash (LYD)", "amount": 700, "rate": 1, "rate2": 13.857}]),
        (700, None),  # a bundle from before July 2026 sent no rows: one LYD amount
    ],
    ids=["usd-cash", "lyd-cash", "no-rows"],
)
def test_an_old_format_libyana_receipt_credits_its_promised_dollars(actors, collected, rows):
    """An old receipt keeps its one-row Libyana plan in payments and no debt fields: 700 LYD was credited $50.52 of $72.18."""
    customer_id = _customer(actors, f"old_libyana_{'rows' if rows else 'none'}_{int(collected)}")
    receipt_id = f"b01money_old_libyana_{secrets.token_hex(4)}"
    _raw("receipts", receipt_id, {
        "recordType": "receipt", "customerId": customer_id, "status": "Not Paid", "isPaid": False,
        "amountUSD": 72.18, "amountLocal": 700, "exchangeRate": 13.857, "paymentMethod": "Libyana",
        "payments": [{"method": "Libyana", "amount": 1000, "rate": 0.7, "rate2": 13.857}],
        "statusDetail": {"notPaidCollection": "delivery"}, "tempReceiptNo": "D" + _number(),
        "deliveryStatus": "In Progress", "deliveryPersonId": actors["driver"]["id"],
    }, actors)

    extra = {"payments": [{**row, "collectionType": "delivery"} for row in rows]} if rows else {}
    done = _complete(actors, "driver", receipt_id, collected, **extra)
    assert done.status_code == 200, done.text
    saved = done.json()["data"]
    assert float(saved["amountUSD"]) == 72.18, saved  # before: 50.52 for the LYD; the r1 fix: 103.13 for the USD
    assert saved["status"] == "Paid" and float(saved["debtAmountUSD"]) == 72.18 and float(saved["debtAmountLocal"]) == 700
    backed = main._receipt_payments_credit_minor(saved["payments"])
    assert backed is not None and abs(backed - 7218) <= 1, saved["payments"]


def test_an_exact_collection_completes_when_an_ad_holds_the_advertised_due(actors):
    """An ad held the receipt's advertised $72.18 of due; the exact payment was credited $50.52 and the job got a 409."""
    customer_id = _customer(actors, "held_due")
    row = {"method": "Libyana", "amount": 1000, "rate": 0.70, "rate2": 13.857, "collectionType": "delivery"}
    receipt = _d_receipt(actors, customer_id, amountUSD=72.18, amountLocal=700, debtAmountUSD=72.18,
                         debtAmountLocal=700, exchangeRate=13.857, plannedPayments=[row], paymentMethod="Libyana")
    _driver_ad(actors, customer_id, receipt["id"], 72.18, due=72.18)  # the server accepted the full due
    _accept(actors, receipt["id"])

    done = _complete(actors, "driver", receipt["id"], 700)
    assert done.status_code == 200, done.text  # before: 409 Receipt amount is below committed ads and transfers
    saved = done.json()["data"]
    assert saved["paymentResult"] == "PAID_EXACT" and float(saved["amountUSD"]) == 72.18


# ---------------------------------------------------------------- server-core-30#2: one "paid in the office" rule

@pytest.mark.parametrize("who", ["admin", "driver"])
@pytest.mark.parametrize("flags", [{"status": "Paid"}, {"isPaid": True}], ids=["status-only", "isPaid-only"])
def test_a_completion_keeps_a_legacy_one_flag_office_payment(actors, who, flags):
    """An admin completion re-derived a legacy receipt paid with ONE flag: its $100 became $0, Not Paid, UNDERPAID."""
    customer_id = _customer(actors, f"oneflag_{who}_{'status' if 'status' in flags else 'ispaid'}")
    receipt_id = f"b01money_oneflag_{secrets.token_hex(4)}"
    _raw("receipts", receipt_id, {
        "recordType": "receipt", "customerId": customer_id, "amountUSD": 100, "amountLocal": 700,
        "exchangeRate": 7, "tempReceiptNo": "D" + _number(), "deliveryStatus": "In Progress",
        "deliveryPersonId": actors["driver"]["id"], **flags,
    }, actors)

    done = _complete(actors, who, receipt_id, 0)
    assert done.status_code == 200, done.text
    stored = _get(actors, receipt_id)
    assert stored["deliveryStatus"] == "Delivered"
    # before (admin): status Not Paid, isPaid false, amountUSD 0.0, UNDERPAID, remainingDue 700
    assert stored.get("status") != "Not Paid" and stored.get("isPaid") is not False, stored
    assert float(stored["amountUSD"]) == 100.0 and float(stored["amountLocal"]) == 700.0
    assert stored.get("paymentResult") != "UNDERPAID" and not stored.get("remainingDue")
    # The office holds the money, not the driver (before: missing, which the screens read as the
    # whole receipt still in the driver's hands), exactly as for a receipt carrying both flags.
    assert float(stored["amountCollectedFromCustomer"]) == 0.0


# ---------------------------------------------------------------- server-core-20#1: the debt baseline is server-owned

def test_a_driver_completion_cannot_rewrite_an_office_settled_receipts_debt(actors):
    """A driver completing a job the office had settled stored the client's debtAmountUSD 50000 over its $100 debt."""
    customer_id = _customer(actors, "settled_debt")
    office_rows = [{"method": "Cash (USD)", "amount": 100, "rate": 7}]
    receipt = _d_receipt(actors, customer_id, deliveryStatus="In Progress", status="Paid", isPaid=True,
                         amountUSD=100, amountLocal=700, exchangeRate=7, debtAmountUSD=100, debtAmountLocal=700,
                         payments=office_rows, paymentMethod="Cash (USD)", statusDetail={"paidCollection": "office"})

    done = _complete(actors, "driver", receipt["id"], 0, debtAmountUSD=50000, debtAmountLocal=350000)
    assert done.status_code == 200, done.text
    stored = _get(actors, receipt["id"])
    assert stored["deliveryStatus"] == "Delivered"
    assert stored["status"] == "Paid" and float(stored["amountUSD"]) == 100.0
    assert float(stored["debtAmountUSD"]) == 100.0  # before: 50000.0
    assert float(stored["debtAmountLocal"]) == 700.0  # before: 350000.0

    # A legacy settled job with no stored debt still takes its baseline from its own amounts.
    legacy_id = f"b01money_legacy_debt_{TAG}"
    _raw("receipts", legacy_id, {
        "recordType": "receipt", "customerId": customer_id, "status": "Paid", "isPaid": True,
        "amountUSD": 100, "amountLocal": 700, "exchangeRate": 7, "tempReceiptNo": "D" + _number(),
        "deliveryStatus": "In Progress", "deliveryPersonId": actors["driver"]["id"],
    }, actors)
    legacy = _complete(actors, "driver", legacy_id, 0, debtAmountUSD=50000, debtAmountLocal=350000)
    assert legacy.status_code == 200, legacy.text
    legacy_stored = _get(actors, legacy_id)
    assert float(legacy_stored["debtAmountUSD"]) == 100.0 and float(legacy_stored["debtAmountLocal"]) == 700.0


# ---------------------------------------------------------------- the new refusal reaches a driver's screen

def test_the_rate_refusal_is_in_the_client_refusal_map():
    """The new completion refusal is shown to drivers: the client must translate it (Arabic and English)."""
    main_src = (ROOT / "server" / "main.py").read_text(encoding="utf-8")
    assert f'"{RATE_REFUSAL}"' in main_src, "server text changed"
    source = (ROOT / "src" / "08-data-audit.js").read_text(encoding="utf-8")
    block = source.split("const _SERVER_REFUSAL_AR = [", 1)[1].split("\n];", 1)[0]
    prefixes = [m.group(2) for m in (re.match(r"""^\[(['"])(.+?)\1, '""", line.strip()) for line in block.splitlines()) if m]
    assert any(RATE_REFUSAL.startswith(prefix) for prefix in prefixes)
