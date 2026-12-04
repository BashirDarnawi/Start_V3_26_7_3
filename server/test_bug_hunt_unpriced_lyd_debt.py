"""Bug hunt u1#3: an old ad debt recorded ONLY in dinars, with no rate the server trusts.

Before the allocation arrays, an unpaid ad could keep its debt on a receipt only as
``dueAmountToUseLYD`` (In-Shop rows name the receipt in ``receiptId``, Driver rows in
``linkedDeliveryReceiptId``). When the ad's ``exchangeRate`` is missing, blank, exactly 1,
at most 0.001 or junk, every reader counts that figure as $0 (docs/DATA_COMPATIBILITY.md:
an unknown historical rate is never guessed), yet it is the debt's only record. The stop,
relink, settle-relink, an ordinary edit and the unsettle re-plan funding and used to zero or
detach it for good. Two earlier fixes kept a stash of it and were rejected (the second let
company coverage charge the customer twice).

The fix, as built here (design-spec.md plus amendments.md):

* those writers refuse with 409 until the debt is resolved (S1-S4), and so does a generic
  PATCH that would price it silently (S5/A10); an ordinary edit that marks the ad Paid or
  Won't Pay clears the figure (history + audit row), and no edit brings a figure no reader
  counts back to life at a receipt's rate or as a live debt (review round 2);
* POST /api/ads/{id}/legacy-lyd-debt quotes, then commits: it converts the figure at a rate a
  person types into ONE dollar row capped at the ad's unfunded spend (a due row, a paid row on
  a Paid receipt, or a due row in a stored stop baseline with the live rows re-planned), or
  releases it when nothing of it can be owed (receipt closed, already funded) or when someone
  allowed to decides it cannot be booked (cannot_book, with a typed reason);
* a receipt cancel discovers and clears it (S6), customer-level company coverage leaves it out
  (S8), and the settle cascade keeps its existing conversion (A1 drops S7); a cancel, and a twin
  drop, keep the cleared figure in the ad's history (review round 3).

Old rows are written raw, as the checklist in docs/DATA_COMPATIBILITY.md asks, and every case
is paired with the priced control (rate 5: 50 LYD = $10) whose dollars the fix must match.
The PostgreSQL races (postgres_race_scenario at the end) run in CI's PostgreSQL job, from
server/test_postgres_financial_review.py ("legacy_lyd_debt_*" scenarios), never from here.
Run: python -m pytest server/test_bug_hunt_unpriced_lyd_debt.py -q
"""

from __future__ import annotations

import hashlib
import importlib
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
from server import company_debt_coverage, financial_core
from server.db import db_conn, init_db, json_dumps, json_loads, now_ms
from server.operations import FINANCIAL_CLOSE_COLLECTION
from server.security import PBKDF2_ITERATIONS_DEFAULT, hash_password, new_id


client = TestClient(main.app, headers={"Origin": "http://testserver"})
PW = "UnpricedLydDebt123!Secure"
TAG = secrets.token_hex(3)
PROOF = "data:image/jpeg;base64,YQ=="
STASH = "refundDueLegacyLYD"
CLOSED_MONTH = "2003-04"  # no other module closes it
_MADE: list[str] = []

# The exact server texts (the client translates them by prefix).
R1 = "This ad's old LYD debt has no usable exchange rate; the office must set its rate on the ad first"
R2 = "This ad has no old LYD debt without a rate"
R3 = "Undo this ad's refund before setting its old debt rate"
R4 = "The old debt amount changed; review it again"
R5 = "At this rate the old debt is less than one cent; check the rate"
R6 = "Enter the old debt's exchange rate: above 0.001, at most 1000, and not 1"
R7 = "At this rate the old debt is more than this ad still owes, so the rate may be wrong; confirm the capped amount to save it"
R8 = "Only an Admin, or someone who can edit both ads and receipts, can release an old debt without recording it"
R9 = "Enter why this old debt cannot be recorded"
R10 = "This ad's old LYD debt needs review: its receipt or amount is unknown, so it can only be released without recording"
SAVE_FIELDS = "idempotencyKey and expectedRecordMinorUSD are required to save"
OWES_ANOTHER = "A receipt funding an ad that owes another receipt must remain paid"
SHOP_FULL = "Insufficient In Shop receipt balance"

UNTRUSTED_RATES = [
    pytest.param("missing", id="rate-missing"),
    pytest.param("", id="rate-blank"),
    pytest.param(1, id="rate-1"),
    pytest.param(0.001, id="rate-0.001"),
]
_SLUG = {"missing": "missing", "": "blank", 1: "one", 0.001: "sentinel"}


# ---------------------------------------------------------------- fixtures and helpers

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
    email = f"lydd-{name}-{TAG}@tests.albayanhub.com"
    with db_conn() as conn:
        conn.execute(
            text("INSERT INTO users (id,name,email,role,permissions_json,password_hash,password_salt,"
                 "password_algo,password_iterations,deleted,created_at,created_by,last_modified) "
                 "VALUES (:id,:name,:email,:role,:perm,:h,:s,:a,:i,false,:t,NULL,:t)"),
            {"id": uid, "name": f"LYD {name}", "email": email, "role": role, "perm": json_dumps(permissions),
             "h": pw.hash_hex, "s": pw.salt_hex, "a": pw.algo, "i": pw.iterations, "t": stamp},
        )
    return {"id": uid, "name": f"LYD {name}", "email": email, "cookies": _login(email)}


def _make_actors() -> dict:
    return {
        "admin": _user("admin", "Admin", {}),
        "stopper": _user("stopper", "Employee", {"ads": ["view", "stopAd"]}),
        "own_editor": _user("owneditor", "Employee", {"ads": ["viewOwn", "editOwn"]}),
        "ad_editor": _user("adeditor", "Employee", {"ads": ["view", "edit"]}),
        "ad_receipt_editor": _user("adreceipt", "Employee", {"ads": ["view", "edit"], "receipts": ["view", "edit"]}),
        "scoped_driver": _user("scoped", "Delivery", {"ads": ["view", "edit"], "deliveries": ["viewOwn"]}),
        "driver": _user("driver", "Delivery", {"deliveries": ["viewOwn", "accept", "complete"]}),
    }


@pytest.fixture(scope="module")
def actors():
    init_db()
    out = _make_actors()
    yield out
    with db_conn() as conn:
        for entity_id in _MADE:
            conn.execute(text("UPDATE entities SET deleted = true WHERE id = :id AND type <> :closure"),
                         {"id": entity_id, "closure": FINANCIAL_CLOSE_COLLECTION})


def _cookies(actors, who) -> dict:
    return actors[who]["cookies"] if isinstance(who, str) else who["cookies"]


def _id(slug: str) -> str:
    return f"lydd_{slug}_{TAG}"


def _customer(actors, slug: str) -> str:
    customer_id = _id(f"{slug}_c")
    suffix = int.from_bytes(hashlib.sha256(customer_id.encode("utf-8")).digest()[:8], "big") % 100_000_000
    created = client.post("/api/collections/customers", json={"id": customer_id, "data": {
        "name": customer_id, "phones": [f"09{suffix:08d}"]}}, cookies=_cookies(actors, "admin"))
    assert created.status_code == 200, created.text
    _MADE.append(customer_id)
    return customer_id


def _receipt(actors, slug: str, data: dict) -> str:
    receipt_id = _id(slug)
    created = client.post("/api/collections/receipts", json={"id": receipt_id, "data": {"recordType": "receipt", **data}},
                          cookies=_cookies(actors, "admin"))
    assert created.status_code == 200, created.text
    _MADE.append(receipt_id)
    return receipt_id


def _office_receipt(actors, slug: str, customer_id: str, usd: float = 100, rate: float = 5) -> str:
    return _receipt(actors, slug, {
        "customerId": customer_id, "amountUSD": usd, "amountLocal": round(usd * rate, 2), "exchangeRate": rate,
        "status": "Not Paid", "isPaid": False, "deliveryStatus": "Office",
        "statusDetail": {"notPaidCollection": "office"},
    })


def _paid_receipt(actors, slug: str, customer_id: str, usd: float, rate: float = 5) -> str:
    return _receipt(actors, slug, {
        "customerId": customer_id, "amountUSD": usd, "amountLocal": round(usd * rate, 2), "exchangeRate": rate,
        "status": "Paid", "isPaid": True,
    })


def _number() -> str:
    return str(secrets.randbelow(9 * 10**8) + 10**8)


def _d_receipt(actors, slug: str, customer_id: str, usd: float = 60, rate: float = 5) -> str:
    """A live delivery receipt: Not Paid + Delivery, assigned to the driver."""
    return _receipt(actors, slug, {
        "customerId": customer_id, "status": "Not Paid", "isPaid": False,
        "amountUSD": usd, "amountLocal": round(usd * rate, 2), "debtAmountUSD": usd,
        "debtAmountLocal": round(usd * rate, 2), "exchangeRate": rate,
        "statusDetail": {"notPaidCollection": "delivery"}, "tempReceiptNo": "D" + _number(),
        "receiptType": "DELIVERY_TEMP", "deliveryStatus": "Needs Delivery",
        "deliveryPersonId": actors["driver"]["id"], "isReceivedInOffice": False, "payments": [],
    })


def _raw(actors, collection: str, entity_id: str, data: dict) -> int:
    """Old-format rows go in exactly as stored, never through today's create API."""
    stamp = now_ms()
    with db_conn() as conn:
        conn.execute(
            text("INSERT INTO entities (type,id,data_json,deleted,created_at,created_by,last_modified) "
                 "VALUES (:type,:id,:data,false,:t,:by,:t)"),
            {"type": collection, "id": entity_id,
             "data": json_dumps({"id": entity_id, "createdBy": actors["admin"]["id"], **data}),
             "t": stamp, "by": actors["admin"]["id"]},
        )
    _MADE.append(entity_id)
    return stamp


def _legacy_ad(actors, slug: str, customer_id: str, receipt_id: str, rate="missing", *, lyd=50, amount=60,
               driver=False, arrays=False, **extra) -> str:
    """A Not Paid ad whose debt on the receipt lives ONLY in the LYD mirror.
    ``rate`` "missing" leaves the exchangeRate key out entirely."""
    ad_id = _id(slug)
    data = {
        "title": f"Old dinar debt {slug}",
        "recordType": "ad",
        "customerId": customer_id,
        "status": "Active",
        "paymentStatus": "not_paid",
        "isPaid": False,
        "collectionMethod": "driver" if driver else "in_shop",
        "receiptId": receipt_id,
        "linkedDeliveryReceiptId": receipt_id if driver else "",
        "amountUSD": amount,
        "dueAmountToUseUSD": 0,
        "dueAmountToUseLYD": lyd,
    }
    if rate != "missing":
        data["exchangeRate"] = rate
    if arrays:
        data.update({"receiptAllocations": [], "dueAllocations": []})
        if driver:
            data["mergedPaidAllocations"] = []
    data.update(extra)
    _raw(actors, "ads", ad_id, data)
    return ad_id


def _row(collection: str, entity_id: str) -> dict:
    with db_conn() as conn:
        row = conn.execute(text("SELECT data_json,last_modified,deleted FROM entities WHERE type=:t AND id=:id"),
                           {"t": collection, "id": entity_id}).mappings().first()
    assert row is not None, (collection, entity_id)
    return {"raw": row["data_json"], "data": json_loads(row["data_json"]),
            "last_modified": int(row["last_modified"]), "deleted": bool(row["deleted"])}


def _data(collection: str, entity_id: str) -> dict:
    return _row(collection, entity_id)["data"]


def _get(actors, collection: str, entity_id: str, who="admin") -> dict:
    response = client.get(f"/api/collections/{collection}/{entity_id}", cookies=_cookies(actors, who))
    assert response.status_code == 200, response.text
    return response.json()


def _key(prefix: str = "lydd") -> str:
    return f"{prefix}-{secrets.token_hex(8)}"


def _stop(actors, ad_id: str, spent_minor: int, who="admin"):
    return client.post(f"/api/ads/{ad_id}/stop", json={
        "spentMinorUSD": spent_minor, "customerInformed": True, "idempotencyKey": _key("lydd-stop"),
        "expectedLastModified": _row("ads", ad_id)["last_modified"],
    }, cookies=_cookies(actors, who))


def _mutate(actors, ad_id: str, data: dict, *, action="update", who="admin"):
    body = {"action": action, "adId": ad_id, "idempotencyKey": _key("lydd-mutate"), "data": data}
    if action == "update":
        body["expectedLastModified"] = _row("ads", ad_id)["last_modified"]
    return client.post("/api/ads/mutate", json=body, cookies=_cookies(actors, who))


def _patch(actors, collection: str, entity_id: str, data: dict, who="admin"):
    return client.patch(f"/api/collections/{collection}/{entity_id}", json={"data": data}, cookies=_cookies(actors, who))


def _lyd(actors, ad_id: str, who="admin", *, mode="quote", expected=None, **fields):
    """POST /api/ads/{id}/legacy-lyd-debt (quote, or commit with mode="commit")."""
    body = {"mode": mode, "expectedLastModified": _row("ads", ad_id)["last_modified"] if expected is None else expected}
    body.update({name: value for name, value in fields.items() if value is not None})
    return client.post(f"/api/ads/{ad_id}/legacy-lyd-debt?include_media=false", json=body, cookies=_cookies(actors, who))


def _resolve(actors, ad_id: str, rate=None, who="admin", **extra):
    """Quote, then commit exactly what the quote showed (as the dialog does), company share included."""
    quoted = _lyd(actors, ad_id, who, exchangeRate=rate, **extra)
    assert quoted.status_code == 200, quoted.text
    quote = quoted.json()["quote"]
    committed = _lyd(actors, ad_id, who, mode="commit", exchangeRate=rate, expectedRecordMinorUSD=quote["recordMinorUSD"],
                     expectedCompanyMinorUSD=quote.get("companyMinorUSD"), idempotencyKey=_key(),
                     acknowledgeCapped=True if quote.get("capped") else None, **extra)
    assert committed.status_code == 200, committed.text
    assert committed.json()["committed"] is True
    return committed.json()


def _cannot_book(actors, ad_id: str, who="admin", reason="Old paper receipt lost; owner decided"):
    return _resolve(actors, ad_id, who=who, releaseReason="cannot_book", reason=reason)


def _settle(actors, receipt_id: str, data: dict | None = None):
    return client.post(f"/api/receipts/{receipt_id}/settle", json={
        "expectedLastModified": _row("receipts", receipt_id)["last_modified"], "idempotencyKey": _key("lydd-settle"),
        "data": data or {},
    }, cookies=_cookies(actors, "admin"))


def _shop_edit(amount_usd: float, rate: float = 5) -> dict:
    return {"status": "Not Paid", "isPaid": False, "deliveryStatus": "Office", "deliveryPersonId": "",
            "statusDetail": {"notPaidCollection": "office"}, "amountUSD": amount_usd,
            "amountLocal": round(amount_usd * rate, 2), "exchangeRate": rate, "serialNumber": "", "tempReceiptNo": ""}


def _unsettle(actors, receipt_id: str, amount_usd: float):
    return client.post(f"/api/receipts/{receipt_id}/unsettle", json={
        "expectedLastModified": _row("receipts", receipt_id)["last_modified"], "idempotencyKey": _key("lydd-unsettle"),
        "data": _shop_edit(amount_usd),
    }, cookies=_cookies(actors, "admin"))


def _cover_receipt(actors, receipt_id: str, amount_minor: int):
    return client.post(f"/api/receipts/{receipt_id}/company-coverages", json={
        "amountMinorUSD": amount_minor, "idempotencyKey": _key("lydd-cover"), "reason": "u1#3 test coverage",
        "expectedLastModified": _row("receipts", receipt_id)["last_modified"],
    }, cookies=_cookies(actors, "admin"))


def _cover_customer(actors, customer_id: str, amount_minor: int, expected_minor: int):
    return client.post(f"/api/customers/{customer_id}/company-coverages", json={
        "amountMinorUSD": amount_minor, "expectedOutstandingMinorUSD": expected_minor,
        "idempotencyKey": _key("lydd-ccover"), "reason": "u1#3 test coverage",
    }, cookies=_cookies(actors, "admin"))


def _accept(actors, receipt_id: str) -> None:
    accepted = _patch(actors, "receipts", receipt_id, {"deliveryStatus": "In Progress"}, who="driver")
    assert accepted.status_code == 200, accepted.text


def _complete(actors, receipt_id: str, collected_lyd: float):
    return _patch(actors, "receipts", receipt_id, {
        "deliveryStatus": "Delivered", "finalReceiptNo": _number(), "receiptImage": PROOF,
        "amountCollectedFromCustomer": collected_lyd, "actualDeliveryFeeCollected": 0,
    }, who="driver")


def _audits(ad_id: str) -> list[dict]:
    with db_conn() as conn:
        rows = conn.execute(text("SELECT user_id, message, metadata_json FROM audit_logs "
                                 "WHERE action='legacyLydDebt' AND resource_type='ads' AND resource_id=:id"),
                            {"id": ad_id}).mappings().all()
    return [{"user_id": row["user_id"], "message": row["message"], "metadata": json_loads(row["metadata_json"])}
            for row in rows]


def _cents(rows) -> dict[str, int]:
    return {str(row["receiptId"]): round(float(row["amountUSD"]) * 100) for row in rows or []}


def _pool_cents(data: dict, field: str) -> list[int]:
    return sorted(_cents(data.get(field)).values())


def _set_permissions(user: dict, permissions: dict) -> None:
    with db_conn() as conn:
        conn.execute(text("UPDATE users SET permissions_json=:p WHERE id=:id"),
                     {"p": json_dumps(permissions), "id": user["id"]})


def _close_month(status: str = "closed") -> None:
    record_id = f"financial-close-{CLOSED_MONTH}"
    with db_conn() as conn:
        conn.execute(text("DELETE FROM entities WHERE type=:t AND id=:id"),
                     {"t": FINANCIAL_CLOSE_COLLECTION, "id": record_id})
        if status:
            conn.execute(text("INSERT INTO entities (type,id,data_json,deleted,created_at,created_by,last_modified) "
                              "VALUES (:t,:id,:data,false,1000,NULL,1000)"),
                         {"t": FINANCIAL_CLOSE_COLLECTION, "id": record_id,
                          "data": json_dumps({"period": CLOSED_MONTH, "status": status})})


def _predicate():
    predicate = getattr(financial_core, "_financial_unpriced_lyd_debt", None)
    assert predicate is not None, "financial_core has no predicate for an unpriced LYD-only ad debt"
    return predicate


def _assert_unpriced_record_untouched(before: dict, ad_id: str) -> None:
    after = _row("ads", ad_id)
    assert after["last_modified"] == before["last_modified"]
    assert after["raw"] == before["raw"]


# ---------------------------------------------------------------- 1. the predicate (pure, never raises)

def test_the_predicate_names_the_receipt_of_an_unpriced_lyd_only_debt():
    predicate = _predicate()
    base = {"paymentStatus": "not_paid", "collectionMethod": "in_shop", "receiptId": "r", "dueAmountToUseUSD": 0,
            "dueAmountToUseLYD": 50, "amountUSD": 60}
    for rate in ("missing", "", 1, 1.0, 0.001, 0.0005, "abc", True, None, 1000.5, -3):
        ad = dict(base)
        if rate != "missing":
            ad["exchangeRate"] = rate
        assert predicate(ad) == "r", rate
        driver = {**ad, "collectionMethod": "driver", "linkedDeliveryReceiptId": "d", "receiptId": "d"}
        assert predicate(driver) == "d", rate
        oldest_driver = {**ad, "collectionMethod": "driver", "linkedDeliveryReceiptId": "", "receiptId": "old"}
        assert predicate(oldest_driver) == "old", rate
    # Not an unpriced debt: a trusted rate, a settled or written-off ad, any due row (even $0),
    # a USD mirror, less than a cent, no collection method, an orphaned figure, a stop-baseline twin.
    for other in (
        {"exchangeRate": 5},
        {"exchangeRate": 1000},
        {"paymentStatus": "paid"},
        {"paymentStatus": "wont_pay"},
        {"dueAllocations": [{"receiptId": "r", "amountUSD": 0}]},
        {"dueAllocations": [{"receiptId": "other", "amountUSD": 5}]},
        {"dueAmountToUseUSD": 10},
        {"dueAmountToUseLYD": 0.004},
        {"dueAmountToUseLYD": 0},
        {"collectionMethod": ""},
        {"receiptId": ""},
        {"stopAllocationBaseline": {"receipt": [], "due": [], "dueLegacy": 10, "dueLegacyReceiptId": "r"}},
        {"stopAllocationBaseline": {"receipt": [], "due": [], "dueLegacy": 10}},
        {"stopAllocationBaseline": {"receipt": [], "due": [{"receiptId": "r", "amountUSD": 10}], "dueLegacy": 0}},
    ):
        assert predicate({**base, **other}) == "", other
    # A baseline whose legacy share names ANOTHER receipt is no twin of this debt.
    assert predicate({**base, "stopAllocationBaseline": {"due": [], "dueLegacy": 10, "dueLegacyReceiptId": "x"}}) == "r"


def test_the_predicate_never_raises_on_junk_and_treats_it_as_no_match():
    """A12: one corrupt legacy row must never turn a guard into a 400 for anyone."""
    predicate = _predicate()
    base = {"paymentStatus": "not_paid", "collectionMethod": "in_shop", "receiptId": "r", "dueAmountToUseUSD": 0,
            "dueAmountToUseLYD": 50}
    for junk in (
        {"dueAmountToUseLYD": "abc"},
        {"dueAmountToUseLYD": -5},
        {"dueAmountToUseLYD": True},
        {"dueAmountToUseLYD": [50]},
        {"dueAmountToUseUSD": "junk"},
        {"dueAllocations": [{"receiptId": "r", "amountUSD": "junk"}]},
        {"stopAllocationBaseline": {"due": [{"receiptId": "r", "amountUSD": "junk"}]}},
        {"stopAllocationBaseline": {"dueLegacy": "junk"}},
        {"collectionMethod": {"nested": True}},
        {"paymentStatus": ["not_paid"]},
    ):
        assert predicate({**base, **junk}) == "", junk
    assert predicate({}) == ""
    assert predicate({"dueAmountToUseLYD": 50}) == ""
    # Cancel discovery reads the refund stash the same way: junk is ignored, never raised.
    assert financial_core._financial_ad_holds_due_promise(
        {**base, "dueAmountToUseLYD": 0, "refundType": "Full", STASH: "junk"}, "r") is False
    assert financial_core._financial_ad_holds_due_promise(
        {**base, "dueAmountToUseLYD": 0, "refundType": "Full", STASH: 50}, "r") is True
    assert financial_core._financial_ad_holds_due_promise({**base, "exchangeRate": 1}, "r") is True
    assert financial_core._financial_ad_holds_due_promise({**base, "exchangeRate": 1}, "other") is False


# ---------------------------------------------------------------- 2. the stop refuses until it is resolved (S1)

@pytest.mark.parametrize("rate", UNTRUSTED_RATES)
def test_stop_refuses_an_unpriced_debt_and_writes_nothing(actors, rate):
    """Before: the stop built its baseline through the $0 reader and zeroed the LYD figure for good."""
    slug = f"stopguard_{_SLUG[rate]}"
    customer_id = _customer(actors, slug)
    receipt_id = _office_receipt(actors, f"{slug}_r", customer_id)
    ad_id = _legacy_ad(actors, f"{slug}_ad", customer_id, receipt_id, rate)
    before = _row("ads", ad_id)
    for spent in (0, 3000, 6000):
        refused = _stop(actors, ad_id, spent)
        assert refused.status_code == 409, refused.text
        assert refused.json()["detail"] == R1
    _assert_unpriced_record_untouched(before, ad_id)
    assert "stopAllocationBaseline" not in before["data"]

    # The priced control stops exactly as today.
    control = _legacy_ad(actors, f"{slug}_a5", customer_id, receipt_id, 5)
    stopped = _stop(actors, control, 3000)
    assert stopped.status_code == 200, stopped.text
    data = stopped.json()["ad"]["data"]
    assert data["dueAmountToUseUSD"] == 10 and data["dueAmountToUseLYD"] == 0
    assert data["stopAllocationBaseline"]["dueLegacy"] == 10
    assert data["stopAllocationBaseline"]["dueLegacyReceiptId"] == receipt_id


# ---------------------------------------------------------------- 3. quote and commit (§3)

def test_quote_shows_the_debt_and_writes_nothing(actors):
    customer_id = _customer(actors, "quote")
    receipt_id = _office_receipt(actors, "quote_r", customer_id)
    ad_id = _legacy_ad(actors, "quote_ad", customer_id, receipt_id)
    before = _row("ads", ad_id)

    quoted = _lyd(actors, ad_id)
    assert quoted.status_code == 200, quoted.text
    body = quoted.json()
    assert body["committed"] is False and body["ad"] is None and body["replayed"] is False
    quote = body["quote"]
    assert quote["action"] == "price"
    assert quote["lydMinor"] == 5000
    assert quote["receiptId"] == receipt_id and quote["receiptLabel"] == receipt_id
    assert quote["receiptVisible"] is True and quote["receiptPaid"] is False
    assert quote["receiptRate"] == 5.0
    assert quote["exchangeRate"] is None and quote["pricedMinorUSD"] is None
    assert quote["recordMinorUSD"] == 0 and quote["recordedAs"] == "due"
    assert quote["cannotBookAllowed"] is True

    at_five = _lyd(actors, ad_id, exchangeRate=5)
    assert at_five.status_code == 200, at_five.text
    quote = at_five.json()["quote"]
    assert quote["exchangeRate"] == 5.0
    assert quote["pricedMinorUSD"] == 1000 and quote["recordMinorUSD"] == 1000
    assert quote["recordedAs"] == "due"
    assert quote["capped"] is False and quote["rateMismatch"] is False
    _assert_unpriced_record_untouched(before, ad_id)


@pytest.mark.parametrize("rate", UNTRUSTED_RATES)
def test_commit_converts_the_figure_into_one_dollar_due_row(actors, rate):
    """Spec test 4: a USD due row, LYD 0, rate and amountLocal untouched, history and audit kept."""
    slug = f"commit_{_SLUG[rate]}"
    customer_id = _customer(actors, slug)
    receipt_id = _office_receipt(actors, f"{slug}_r", customer_id)
    ad_id = _legacy_ad(actors, f"{slug}_ad", customer_id, receipt_id, rate)
    before = _data("ads", ad_id)

    body = _resolve(actors, ad_id, 5)
    assert body["quote"]["recordMinorUSD"] == 1000 and body["quote"]["recordedAs"] == "due"
    data = body["ad"]["data"]
    assert data["dueAllocations"] == [{"receiptId": receipt_id, "amountUSD": 10.0}]
    assert data["dueAmountToUseUSD"] == 10 and data["dueAmountToUseLYD"] == 0
    assert data["receiptId"] == receipt_id
    assert data["receiptAllocations"] == []
    assert data.get("customerDueUSD") == 10
    stored = _data("ads", ad_id)
    assert ("exchangeRate" in stored) == ("exchangeRate" in before)
    assert stored.get("exchangeRate") == before.get("exchangeRate")
    assert stored.get("amountLocal") == before.get("amountLocal")
    assert stored["amountUSD"] == 60 and stored["paymentStatus"] == "not_paid" and stored["status"] == "Active"
    assert STASH not in stored
    last = stored["editHistory"][-1]
    assert last["editedBy"] == actors["admin"]["name"]
    assert last["changes"] == [{"field": "Old LYD Debt", "from": "50.00 LYD", "to": "50.00 LYD ÷ 5.0000 = 10.00 USD"}]
    assert stored["editCount"] == len(stored["editHistory"])
    assert financial_core._financial_ad_due_usage(stored, receipt_id) == 1000
    assert financial_core._financial_unpriced_lyd_debt(stored) == ""
    audits = _audits(ad_id)
    assert len(audits) == 1
    assert audits[0]["user_id"] == actors["admin"]["id"]
    assert audits[0]["message"] == "Priced an old LYD ad debt"
    meta = audits[0]["metadata"]
    assert meta["action"] == "price" and meta["lyd"] == 50.0 and meta["exchangeRate"] == 5.0
    assert meta["pricedUSD"] == 10.0 and meta["recordedUSD"] == 10.0
    assert meta["receiptId"] == receipt_id and meta["recordedAs"] == "due"
    assert _get(actors, "ads", ad_id)["data"]["customerDueUSD"] == 10


def test_after_pricing_every_stop_matches_the_priced_control(actors):
    """Spec test 5: stops at $30, $6 and $0 give the dollars a rate-5 ad gives, and no LYD survives."""
    customer_id = _customer(actors, "restop")
    receipt_id = _office_receipt(actors, "restop_r", customer_id)
    control_receipt = _office_receipt(actors, "restop_r5", customer_id)
    ad_id = _legacy_ad(actors, "restop_ad", customer_id, receipt_id)
    control = _legacy_ad(actors, "restop_a5", customer_id, control_receipt, 5)
    _resolve(actors, ad_id, 5)
    for spent, usage in ((3000, 1000), (600, 600), (0, 0)):
        for aid in (ad_id, control):
            stopped = _stop(actors, aid, spent)
            assert stopped.status_code == 200, stopped.text
        data, control_data = _data("ads", ad_id), _data("ads", control)
        assert financial_core._financial_ad_due_usage(data, receipt_id) == usage
        assert financial_core._financial_ad_due_usage(control_data, control_receipt) == usage
        assert data["stopAllocationBaseline"]["due"] == [{"receiptId": receipt_id, "amountUSD": 10.0}]
        assert data["dueAmountToUseLYD"] == 0 and STASH not in data
        assert data["stopAllocationBaseline"].get("dueLegacy", 0) == 0


# ---------------------------------------------------------------- 4. idempotency, versions and rates

def test_commit_idempotency_versions_and_required_fields(actors):
    customer_id = _customer(actors, "idem")
    receipt_id = _office_receipt(actors, "idem_r", customer_id)
    ad_id = _legacy_ad(actors, "idem_ad", customer_id, receipt_id)
    version = _row("ads", ad_id)["last_modified"]
    before = _row("ads", ad_id)

    missing_key = _lyd(actors, ad_id, mode="commit", exchangeRate=5, expectedRecordMinorUSD=1000)
    assert missing_key.status_code == 400, missing_key.text
    assert missing_key.json()["detail"] == SAVE_FIELDS
    missing_amount = _lyd(actors, ad_id, mode="commit", exchangeRate=5, idempotencyKey=_key())
    assert missing_amount.status_code == 400, missing_amount.text
    assert missing_amount.json()["detail"] == SAVE_FIELDS
    no_rate = _lyd(actors, ad_id, mode="commit", expectedRecordMinorUSD=0, idempotencyKey=_key())
    assert no_rate.status_code == 400, no_rate.text
    assert no_rate.json()["detail"] == R6
    changed_amount = _lyd(actors, ad_id, mode="commit", exchangeRate=5, expectedRecordMinorUSD=999, idempotencyKey=_key())
    assert changed_amount.status_code == 409, changed_amount.text
    assert changed_amount.json()["detail"] == R4
    stale = _lyd(actors, ad_id, mode="commit", exchangeRate=5, expectedRecordMinorUSD=1000, idempotencyKey=_key(),
                 expected=version - 1)
    assert stale.status_code == 409, stale.text
    assert stale.json()["detail"] == "Conflict: ad has changed"
    _assert_unpriced_record_untouched(before, ad_id)

    key = _key()
    first = _lyd(actors, ad_id, mode="commit", exchangeRate=5, expectedRecordMinorUSD=1000, idempotencyKey=key,
                 expected=version)
    assert first.status_code == 200, first.text
    after = _row("ads", ad_id)
    replay = _lyd(actors, ad_id, mode="commit", exchangeRate=5, expectedRecordMinorUSD=1000, idempotencyKey=key,
                  expected=version)
    assert replay.status_code == 200, replay.text
    assert replay.json()["replayed"] is True and replay.json()["committed"] is True
    assert replay.json()["quote"]["recordMinorUSD"] == 1000
    assert replay.json()["ad"]["lastModified"] == after["last_modified"]
    assert _row("ads", ad_id)["raw"] == after["raw"]
    assert len(_audits(ad_id)) == 1
    reused = _lyd(actors, ad_id, mode="commit", exchangeRate=6, expectedRecordMinorUSD=833, idempotencyKey=key,
                  expected=version)
    assert reused.status_code == 409, reused.text
    assert reused.json()["detail"] == "Idempotency key was already used"
    # Resolved: there is nothing left to price.
    again = _lyd(actors, ad_id, exchangeRate=5)
    assert again.status_code == 409, again.text
    assert again.json()["detail"] == R2


def test_an_ad_without_an_unpriced_debt_is_refused(actors):
    """Priced, Paid, an orphaned figure (its receipt link already blanked), a USD mirror: nothing to resolve."""
    customer_id = _customer(actors, "none")
    receipt_id = _office_receipt(actors, "none_r", customer_id)
    shapes = {
        "priced": _legacy_ad(actors, "none_priced", customer_id, receipt_id, 5),
        "paid": _legacy_ad(actors, "none_paid", customer_id, receipt_id, paymentStatus="paid", isPaid=True),
        "orphan": _legacy_ad(actors, "none_orphan", customer_id, ""),
        "usd": _legacy_ad(actors, "none_usd", customer_id, receipt_id, dueAmountToUseUSD=10),
    }
    for shape, ad_id in shapes.items():
        refused = _lyd(actors, ad_id, exchangeRate=5)
        assert refused.status_code == 409, (shape, refused.text)
        assert refused.json()["detail"] == R2, shape
    missing = client.post(f"/api/ads/{_id('none_missing')}/legacy-lyd-debt", json={"mode": "quote", "expectedLastModified": 1},
                          cookies=_cookies(actors, "admin"))
    assert missing.status_code == 404, missing.text


def test_a_replay_rechecks_read_access(actors):
    """Critique 16: a response-loss retry is a new read of the current row."""
    customer_id = _customer(actors, "replay")
    receipt_id = _office_receipt(actors, "replay_r", customer_id)
    ad_id = _legacy_ad(actors, "replay_ad", customer_id, receipt_id)
    editor = _user(f"replayer{secrets.token_hex(2)}", "Employee", {"ads": ["view", "edit"]})
    version = _row("ads", ad_id)["last_modified"]
    key = _key()
    body = {"exchangeRate": 5, "expectedRecordMinorUSD": 1000, "idempotencyKey": key}
    first = _lyd(actors, ad_id, editor, mode="commit", expected=version, **body)
    assert first.status_code == 200, first.text
    after = _row("ads", ad_id)
    _set_permissions(editor, {"ads": ["view"]})  # lost ads.edit, kept ads.view: may confirm what it committed
    replay = _lyd(actors, ad_id, editor, mode="commit", expected=version, **body)
    assert replay.status_code == 200, replay.text
    assert replay.json()["replayed"] is True
    other = _lyd(actors, ad_id, editor, mode="commit", expected=version, **{**body, "exchangeRate": 6})
    assert other.status_code == 409, other.text
    assert other.json()["detail"] == "Idempotency key was already used"
    _set_permissions(editor, {})
    blind = _lyd(actors, ad_id, editor, mode="commit", expected=version, **body)
    assert blind.status_code == 403, blind.text
    assert _row("ads", ad_id)["raw"] == after["raw"]


def test_rate_validation_never_clamps_and_rounds_half_up(actors):
    customer_id = _customer(actors, "rates")
    receipt_id = _office_receipt(actors, "rates_r", customer_id)
    ad_id = _legacy_ad(actors, "rates_ad", customer_id, receipt_id)
    before = _row("ads", ad_id)
    for rate in (1, 1.00004, 0.001, 0.0005, 0, -5, 1000.01, 2000):
        refused = _lyd(actors, ad_id, exchangeRate=rate)
        assert refused.status_code == 400, (rate, refused.text)
        assert refused.json()["detail"] == R6, rate
    assert _lyd(actors, ad_id, exchangeRate="abc").status_code == 422
    top = _lyd(actors, ad_id, exchangeRate=1000)
    assert top.status_code == 200, top.text
    assert top.json()["quote"]["pricedMinorUSD"] == 5  # 50 LYD at 1000 = 5 cents
    tiny = _legacy_ad(actors, "rates_tiny", customer_id, receipt_id, lyd=0.04)
    below_cent = _lyd(actors, tiny, exchangeRate=999)
    assert below_cent.status_code == 409, below_cent.text
    assert below_cent.json()["detail"] == R5
    big = _legacy_ad(actors, "rates_big", customer_id, receipt_id, lyd=50000)
    half_up = _lyd(actors, big, exchangeRate=5.00005)
    assert half_up.status_code == 200, half_up.text
    quote = half_up.json()["quote"]
    assert quote["exchangeRate"] == 5.0001
    assert quote["pricedMinorUSD"] == 999_980  # 5,000,000 / 5.0001 (not / 5.00005 = 999,990)
    _assert_unpriced_record_untouched(before, ad_id)


# ---------------------------------------------------------------- 5. the cap and the wrong-rate safeguards (A6)

def test_the_record_is_capped_at_the_unfunded_spend_and_the_cap_must_be_acknowledged(actors):
    customer_id = _customer(actors, "cap")
    receipt_id = _office_receipt(actors, "cap_r", customer_id)
    paid_id = _paid_receipt(actors, "cap_p", customer_id, 100)
    ad_id = _legacy_ad(actors, "cap_ad", customer_id, receipt_id, arrays=True,
                       receiptAllocations=[{"receiptId": paid_id, "amountUSD": 55}])
    quoted = _lyd(actors, ad_id, exchangeRate=5)
    assert quoted.status_code == 200, quoted.text
    quote = quoted.json()["quote"]
    assert quote["pricedMinorUSD"] == 1000 and quote["recordMinorUSD"] == 500 and quote["capped"] is True
    unacknowledged = _lyd(actors, ad_id, mode="commit", exchangeRate=5, expectedRecordMinorUSD=500, idempotencyKey=_key())
    assert unacknowledged.status_code == 409, unacknowledged.text
    assert unacknowledged.json()["detail"] == R7
    body = _resolve(actors, ad_id, 5)
    data = body["ad"]["data"]
    assert data["dueAllocations"] == [{"receiptId": receipt_id, "amountUSD": 5.0}]
    assert data["receiptAllocations"] == [{"receiptId": paid_id, "amountUSD": 55.0}]
    assert data["dueAmountToUseUSD"] == 5 and data["dueAmountToUseLYD"] == 0
    assert data["editHistory"][-1]["changes"][0]["to"] == "50.00 LYD ÷ 5.0000 = 10.00 USD; 5.00 USD recorded"

    # A typo'd tiny rate prices a fortune: it can record no more than the unfunded spend.
    plain = _legacy_ad(actors, "cap_plain", customer_id, receipt_id)
    tiny = _lyd(actors, plain, exchangeRate=0.0011)
    assert tiny.status_code == 200, tiny.text
    quote = tiny.json()["quote"]
    assert quote["pricedMinorUSD"] == 4_545_455 and quote["recordMinorUSD"] == 6000 and quote["capped"] is True


def test_an_old_driver_row_keeps_its_merged_paid_rows_and_they_count_as_funding(actors):
    """Older Driver rows keep their paid rows only in mergedPaidAllocations: they fund the ad, and survive."""
    customer_id = _customer(actors, "merged")
    delivery = _d_receipt(actors, "merged_d", customer_id)
    paid_id = _paid_receipt(actors, "merged_p", customer_id, 100)
    ad_id = _legacy_ad(actors, "merged_ad", customer_id, delivery, driver=True,
                       mergedPaidAllocations=[{"receiptId": paid_id, "amountUSD": 55}])
    quote = _lyd(actors, ad_id, exchangeRate=5).json()["quote"]
    assert quote["recordMinorUSD"] == 500 and quote["capped"] is True  # $60 - $55 paid
    data = _resolve(actors, ad_id, 5)["ad"]["data"]
    assert data["receiptAllocations"] == data["mergedPaidAllocations"] == [{"receiptId": paid_id, "amountUSD": 55.0}]
    assert data["dueAllocations"] == [{"receiptId": delivery, "amountUSD": 5.0}]
    assert data["linkedDeliveryReceiptId"] == delivery and data["hasMergedPaidFunds"] is True


def test_rate_mismatch_and_budget_change_are_reported(actors):
    customer_id = _customer(actors, "warn")
    receipt_id = _office_receipt(actors, "warn_r", customer_id)
    ad_id = _legacy_ad(actors, "warn_ad", customer_id, receipt_id)
    near = _lyd(actors, ad_id, exchangeRate=5.9).json()["quote"]
    assert near["rateMismatch"] is False  # 18% from the receipt's 5
    far = _lyd(actors, ad_id, exchangeRate=6.5).json()["quote"]
    assert far["rateMismatch"] is True  # 30%
    # An Active In-Shop $60 ad priced at $10: its next ordinary edit re-derives the budget.
    assert far["budgetWillChange"] is True
    exact = _lyd(actors, ad_id, exchangeRate=5).json()["quote"]
    assert exact["budgetWillChange"] is True and exact["budgetAfterEditMinorUSD"] == 1000
    _resolve(actors, ad_id, 5)
    edited = _mutate(actors, ad_id, {"title": "edited after pricing"})
    assert edited.status_code == 200, edited.text
    data = edited.json()["ad"]["data"]
    assert data["amountUSD"] == 10  # pinned: the budget follows the recorded funding, as warned
    assert data["dueAllocations"] == [{"receiptId": receipt_id, "amountUSD": 10.0}]


# ---------------------------------------------------------------- 6. capacity, refunds, months, permissions

def test_a_receipt_without_room_refuses_the_price_and_cannot_book_unblocks_the_stop(actors):
    customer_id = _customer(actors, "capacity")
    receipt_id = _office_receipt(actors, "capacity_r", customer_id)
    other = _mutate(actors, _id("capacity_x"), {
        "customerId": customer_id, "paymentStatus": "not_paid", "collectionMethod": "in_shop", "exchangeRate": 5,
        "receiptId": receipt_id, "dueAllocations": [{"receiptId": receipt_id, "amountUSD": 95}],
    }, action="create")
    assert other.status_code == 200, other.text
    _MADE.append(_id("capacity_x"))
    ad_id = _legacy_ad(actors, "capacity_ad", customer_id, receipt_id)
    before = _row("ads", ad_id)
    full = _lyd(actors, ad_id, exchangeRate=5)
    assert full.status_code == 409, full.text
    assert full.json()["detail"] == SHOP_FULL
    _assert_unpriced_record_untouched(before, ad_id)
    still = _stop(actors, ad_id, 3000)
    assert still.status_code == 409 and still.json()["detail"] == R1
    _cannot_book(actors, ad_id)
    stopped = _stop(actors, ad_id, 3000)
    assert stopped.status_code == 200, stopped.text
    assert stopped.json()["ad"]["data"]["dueAmountToUseUSD"] == 0


def test_an_active_refund_must_be_undone_first(actors):
    customer_id = _customer(actors, "refund")
    receipt_id = _office_receipt(actors, "refund_r", customer_id)
    ad_id = _legacy_ad(actors, "refund_ad", customer_id, receipt_id)
    partial = _mutate(actors, ad_id, {"refundType": "Partial", "refundAmount": 5, "refundStatus": "Refunded"})
    assert partial.status_code == 200, partial.text
    assert partial.json()["ad"]["data"]["dueAmountToUseLYD"] == 50  # b07 keeps the mirror
    refused = _lyd(actors, ad_id)
    assert refused.status_code == 409 and refused.json()["detail"] == R3
    full = _mutate(actors, ad_id, {"refundType": "Full", "refundStatus": "Refunded"})
    assert full.status_code == 200, full.text
    assert full.json()["ad"]["data"][STASH] == 50
    refused = _lyd(actors, ad_id)
    assert refused.status_code == 409 and refused.json()["detail"] == R3
    undone = _mutate(actors, ad_id, {"refundType": "None"})
    assert undone.status_code == 200, undone.text
    assert undone.json()["ad"]["data"]["dueAmountToUseLYD"] == 50
    quoted = _lyd(actors, ad_id)
    assert quoted.status_code == 200 and quoted.json()["quote"]["action"] == "price"
    # The undone ad is guarded again until it is resolved.
    assert _stop(actors, ad_id, 3000).json()["detail"] == R1


def test_a_closed_month_refuses_quote_and_commit(actors):
    customer_id = _customer(actors, "closed")
    receipt_id = _office_receipt(actors, "closed_r", customer_id)
    ad_id = _legacy_ad(actors, "closed_ad", customer_id, receipt_id, startDate=f"{CLOSED_MONTH}-10")
    _close_month()
    try:
        quoted = _lyd(actors, ad_id, exchangeRate=5)
        assert quoted.status_code == 423, quoted.text
        committed = _lyd(actors, ad_id, mode="commit", exchangeRate=5, expectedRecordMinorUSD=1000, idempotencyKey=_key())
        assert committed.status_code == 423, committed.text
        assert _data("ads", ad_id)["dueAmountToUseLYD"] == 50
    finally:
        _close_month(status="")


def test_who_may_resolve_the_debt(actors):
    customer_id = _customer(actors, "perm")
    receipt_id = _office_receipt(actors, "perm_r", customer_id)
    ad_id = _legacy_ad(actors, "perm_ad", customer_id, receipt_id)
    before = _row("ads", ad_id)
    stop = _stop(actors, ad_id, 3000, who="stopper")
    assert stop.status_code == 409 and stop.json()["detail"] == R1
    for who in ("stopper", "own_editor", "scoped_driver", "driver"):
        response = _lyd(actors, ad_id, who, exchangeRate=5)
        assert response.status_code == 403, (who, response.text)
    _assert_unpriced_record_untouched(before, ad_id)
    assert _lyd(actors, ad_id, "ad_editor", exchangeRate=5).status_code == 200


def test_a_quote_shows_no_receipt_details_without_receipt_access(actors):
    """A7: ads.edit without receipts.view sees neither the receipt's number, rate nor paid state."""
    customer_id = _customer(actors, "privacy")
    receipt_id = _receipt(actors, "privacy_r", {
        "customerId": customer_id, "amountUSD": 100, "amountLocal": 500, "exchangeRate": 5, "status": "Not Paid",
        "isPaid": False, "deliveryStatus": "Office", "statusDetail": {"notPaidCollection": "office"},
        "serialNumber": _number(),
    })
    ad_id = _legacy_ad(actors, "privacy_ad", customer_id, receipt_id)
    serial = _data("receipts", receipt_id)["serialNumber"]
    admin_quote = _lyd(actors, ad_id, exchangeRate=6.5).json()["quote"]
    assert admin_quote["receiptLabel"] == serial and admin_quote["receiptVisible"] is True
    assert admin_quote["receiptRate"] == 5.0 and admin_quote["receiptPaid"] is False and admin_quote["rateMismatch"] is True
    hidden = _lyd(actors, ad_id, "ad_editor", exchangeRate=6.5)
    assert hidden.status_code == 200, hidden.text
    quote = hidden.json()["quote"]
    assert quote["receiptVisible"] is False and quote["receiptLabel"] == ""
    assert quote["receiptRate"] is None and quote["receiptPaid"] is None and quote["rateMismatch"] is False
    assert quote["cannotBookAllowed"] is False
    assert serial not in hidden.text
    committed = _resolve(actors, ad_id, 5, who="ad_editor")
    assert committed["quote"]["receiptVisible"] is False and serial not in json_dumps(committed["quote"])


def test_every_period_check_runs_on_the_transaction_connection(actors, monkeypatch):
    """A8: both period checks take the period lock on the route's own connection."""
    try:
        module = importlib.import_module("server.legacy_lyd_debt")
    except ModuleNotFoundError:
        pytest.fail("server/legacy_lyd_debt.py (the old LYD debt route) does not exist")
    calls: list[bool] = []
    real = module.assert_financial_period_open

    def spy(collection, data, *, conn=None):
        calls.append(conn is not None)
        return real(collection, data, conn=conn)

    monkeypatch.setattr(module, "assert_financial_period_open", spy)
    customer_id = _customer(actors, "periodconn")
    receipt_id = _office_receipt(actors, "periodconn_r", customer_id)
    ad_id = _legacy_ad(actors, "periodconn_ad", customer_id, receipt_id)
    _resolve(actors, ad_id, 5)
    assert calls and all(calls), calls


# ---------------------------------------------------------------- 7. relink, edit, unsettle (S2-S4)

def test_relink_and_settle_relink_refuse_until_priced(actors):
    customer_id = _customer(actors, "relink")
    receipt_id = _office_receipt(actors, "relink_r", customer_id)
    paid_id = _paid_receipt(actors, "relink_p", customer_id, 50)
    paid2_id = _paid_receipt(actors, "relink_p2", customer_id, 50)
    ad_id = _legacy_ad(actors, "relink_ad", customer_id, receipt_id, arrays=True,
                       receiptAllocations=[{"receiptId": paid_id, "amountUSD": 50}])
    before = _row("ads", ad_id)
    refused = _mutate(actors, ad_id, {"relinkReceiptOnly": True, "receiptAllocations": [{"receiptId": paid2_id, "amountUSD": 50}],
                                      "dueAllocations": []})
    assert refused.status_code == 409, refused.text
    assert refused.json()["detail"] == R1  # before: 200 with dueAmountToUseLYD 0 and receiptId ''
    _assert_unpriced_record_untouched(before, ad_id)
    priced = _resolve(actors, ad_id, 5)["ad"]["data"]
    assert priced["dueAllocations"] == [{"receiptId": receipt_id, "amountUSD": 10.0}]
    moved = _mutate(actors, ad_id, {"relinkReceiptOnly": True, "receiptAllocations": [{"receiptId": paid2_id, "amountUSD": 50}],
                                    "dueAllocations": [{"receiptId": receipt_id, "amountUSD": 10}]})
    assert moved.status_code == 200, moved.text
    data = moved.json()["ad"]["data"]
    assert data["dueAllocations"] == [{"receiptId": receipt_id, "amountUSD": 10.0}]
    assert data["receiptAllocations"] == [{"receiptId": paid2_id, "amountUSD": 50.0}]
    assert data["receiptId"] == receipt_id

    # Pre-existing and unchanged (spec §8): a priced rowless mirror is still dropped by a relink.
    control_receipt = _office_receipt(actors, "relink_r5", customer_id)
    paid3_id = _paid_receipt(actors, "relink_p3", customer_id, 50)
    paid4_id = _paid_receipt(actors, "relink_p4", customer_id, 50)
    control = _legacy_ad(actors, "relink_a5", customer_id, control_receipt, 5, arrays=True,
                         receiptAllocations=[{"receiptId": paid3_id, "amountUSD": 50}])
    relinked = _mutate(actors, control, {"relinkReceiptOnly": True, "receiptAllocations": [{"receiptId": paid4_id, "amountUSD": 50}],
                                         "dueAllocations": []})
    assert relinked.status_code == 200, relinked.text
    assert relinked.json()["ad"]["data"]["dueAmountToUseLYD"] == 0 and relinked.json()["ad"]["data"]["receiptId"] == ""

    # The settle variant would have forgiven the debt.
    paid5_id = _paid_receipt(actors, "relink_p5", customer_id, 30)
    paid6_id = _paid_receipt(actors, "relink_p6", customer_id, 30)
    done = _legacy_ad(actors, "relink_done", customer_id, _office_receipt(actors, "relink_r6", customer_id), arrays=True,
                      status="Completed", endDate="2026-01-10", spentUSD=60,
                      receiptAllocations=[{"receiptId": paid5_id, "amountUSD": 30}])
    before = _row("ads", done)
    settle = _mutate(actors, done, {"relinkReceiptOnly": True, "paymentStatus": "paid", "dueAllocations": [],
                                    "receiptAllocations": [{"receiptId": paid6_id, "amountUSD": 30}]})
    assert settle.status_code == 409, settle.text
    assert settle.json()["detail"] == R1
    _assert_unpriced_record_untouched(before, done)


def test_an_ordinary_edit_refuses_unless_it_settles_or_writes_off_the_whole_debt(actors):
    customer_id = _customer(actors, "edit")
    receipt_id = _office_receipt(actors, "edit_r", customer_id)
    ad_id = _legacy_ad(actors, "edit_ad", customer_id, receipt_id)
    before = _row("ads", ad_id)
    refused = _mutate(actors, ad_id, {"title": "a new title"})
    assert refused.status_code == 409, refused.text
    assert refused.json()["detail"] == R1  # before: 200, receiptId '' (the figure orphaned)
    _assert_unpriced_record_untouched(before, ad_id)

    paid_id = _paid_receipt(actors, "edit_p", customer_id, 60)
    settled = _mutate(actors, ad_id, {"paymentStatus": "paid", "receiptAllocations": [{"receiptId": paid_id, "amountUSD": 60}]})
    assert settled.status_code == 200, settled.text
    assert settled.json()["ad"]["data"]["paymentStatus"] == "paid"

    small = _legacy_ad(actors, "edit_small", customer_id, _office_receipt(actors, "edit_r2", customer_id), amount=10)
    _resolve(actors, small, 5)
    edited = _mutate(actors, small, {"title": "priced, then edited"})
    assert edited.status_code == 200, edited.text
    data = edited.json()["ad"]["data"]
    assert data["dueAllocations"] == [{"receiptId": _id("edit_r2"), "amountUSD": 10.0}]
    assert data["amountUSD"] == 10 and data["receiptId"] == _id("edit_r2")


def test_unsettle_refuses_and_names_the_blocking_ad(actors):
    """S4 + A9: an unsettle that would drop or move the debt refuses and names the ad."""
    customer_id = _customer(actors, "unsettle")
    receipt_id = _office_receipt(actors, "unsettle_r", customer_id)
    paid_id = _paid_receipt(actors, "unsettle_p", customer_id, 50)
    ad_id = _legacy_ad(actors, "unsettle_ad", customer_id, receipt_id, arrays=True,
                       receiptAllocations=[{"receiptId": paid_id, "amountUSD": 50}])
    before = _row("ads", ad_id)
    refused = _unsettle(actors, paid_id, 50)
    assert refused.status_code == 409, refused.text
    assert refused.json()["detail"] == f"{OWES_ANOTHER}: Old dinar debt unsettle_ad"  # before: 200, LYD 0, receiptId P
    _assert_unpriced_record_untouched(before, ad_id)
    assert _data("receipts", paid_id)["status"] == "Paid"
    _resolve(actors, ad_id, 5)
    still = _unsettle(actors, paid_id, 50)
    assert still.status_code == 409 and OWES_ANOTHER in still.json()["detail"]

    # The stamped shape: receiptId names the ad's own paid receipt.
    stamp_paid = _paid_receipt(actors, "unsettle_stamp_p", customer_id, 50)
    stamped = _legacy_ad(actors, "unsettle_stamp", customer_id, stamp_paid, arrays=True,
                         receiptAllocations=[{"receiptId": stamp_paid, "amountUSD": 50}])
    refused = _unsettle(actors, stamp_paid, 50)
    assert refused.status_code == 409, refused.text
    assert refused.json()["detail"] == f"{R1}: Old dinar debt unsettle_stamp"
    assert _data("ads", stamped)["dueAmountToUseLYD"] == 50

    # The debt's receipt was canceled before the fix: R1 until it is released, then the unsettle runs.
    canceled = _id("unsettle_canceled_r")
    _raw(actors, "receipts", canceled, {"recordType": "receipt", "customerId": customer_id, "status": "Canceled",
                                         "isPaid": False, "amountUSD": 100, "amountLocal": 500, "exchangeRate": 5,
                                         "deliveryStatus": "Office", "statusDetail": {"notPaidCollection": "office"}})
    paid2_id = _paid_receipt(actors, "unsettle_p2", customer_id, 50)
    closed_ad = _legacy_ad(actors, "unsettle_closed", customer_id, canceled, arrays=True,
                           receiptAllocations=[{"receiptId": paid2_id, "amountUSD": 50}])
    refused = _unsettle(actors, paid2_id, 50)
    assert refused.status_code == 409 and refused.json()["detail"] == f"{R1}: Old dinar debt unsettle_closed"
    released = _resolve(actors, closed_ad)
    assert released["quote"]["action"] == "release" and released["quote"]["releaseReason"] == "receipt_closed"
    converted = _unsettle(actors, paid2_id, 50)
    assert converted.status_code == 200, converted.text


# ---------------------------------------------------------------- 8. the generic PATCH cannot price it (S5/A10)

def test_a_generic_rate_patch_cannot_price_the_debt(actors, monkeypatch):
    customer_id = _customer(actors, "patch")
    receipt_id = _office_receipt(actors, "patch_r", customer_id)
    ad_id = _legacy_ad(actors, "patch_ad", customer_id, receipt_id)
    refused = _patch(actors, "ads", ad_id, {"exchangeRate": 5})
    assert refused.status_code == 409, refused.text  # before: 200, and 50 LYD silently became $10 of due
    assert refused.json()["detail"] == R1
    assert _data("ads", ad_id).get("exchangeRate") is None
    harmless = _patch(actors, "ads", ad_id, {"exchangeRate": 1})
    assert harmless.status_code == 200, harmless.text
    assert _stop(actors, ad_id, 3000).json()["detail"] == R1
    # A priced mirror and a modern ad keep the generic rate edit.
    control = _legacy_ad(actors, "patch_a5", customer_id, _office_receipt(actors, "patch_r5", customer_id), 5)
    assert _patch(actors, "ads", control, {"exchangeRate": 6}).status_code == 200
    modern = _mutate(actors, _id("patch_modern"), {
        "customerId": customer_id, "paymentStatus": "not_paid", "collectionMethod": "in_shop", "exchangeRate": 5,
        "receiptId": receipt_id, "dueAllocations": [{"receiptId": receipt_id, "amountUSD": 20}],
    }, action="create")
    assert modern.status_code == 200, modern.text
    _MADE.append(_id("patch_modern"))
    assert _patch(actors, "ads", _id("patch_modern"), {"exchangeRate": 9.7}).status_code == 200

    # A Paid ad still holding a linked mirror: the due reader ignores payment status, so it is guarded too.
    paid_mirror = _legacy_ad(actors, "patch_paid", customer_id, receipt_id, paymentStatus="paid", isPaid=True,
                             collectionMethod="", linkedDeliveryReceiptId=receipt_id)
    assert _patch(actors, "ads", paid_mirror, {"exchangeRate": 5}).json()["detail"] == R1
    # A Full refund's stash would come back priced at the new rate on undo.
    stashed = _legacy_ad(actors, "patch_stash", customer_id, _office_receipt(actors, "patch_r6", customer_id))
    assert _mutate(actors, stashed, {"refundType": "Full", "refundStatus": "Refunded"}).status_code == 200
    assert _patch(actors, "ads", stashed, {"exchangeRate": 5}).json()["detail"] == R1

    # The check reads the LOCKED row: a stale route snapshot without the mirror cannot let it through.
    locked = _legacy_ad(actors, "patch_locked", customer_id, _office_receipt(actors, "patch_r7", customer_id))
    real_get_entity = main.get_entity

    def stale_get_entity(entity_type, entity_id):
        entity = real_get_entity(entity_type, entity_id)
        if entity_type == "ads" and entity_id == locked and entity:
            entity = {**entity, "data": {**entity["data"], "dueAmountToUseLYD": 0}}
        return entity

    monkeypatch.setattr(main, "get_entity", stale_get_entity)
    raced = _patch(actors, "ads", locked, {"exchangeRate": 5})
    assert raced.status_code == 409, raced.text
    assert raced.json()["detail"] == R1


# ---------------------------------------------------------------- 9. settle, completion and the cascade (A1)

def test_settling_the_receipt_is_never_blocked_and_pricing_afterwards_records_paid(actors):
    customer_id = _customer(actors, "settle")
    receipt_id = _office_receipt(actors, "settle_r", customer_id)
    ad_id = _legacy_ad(actors, "settle_ad", customer_id, receipt_id)
    before = _row("ads", ad_id)
    settled = _settle(actors, receipt_id)
    assert settled.status_code == 200, settled.text
    assert settled.json()["updatedAds"] == []
    _assert_unpriced_record_untouched(before, ad_id)
    quote = _lyd(actors, ad_id, exchangeRate=5).json()["quote"]
    assert quote["recordedAs"] == "paid" and quote["receiptPaid"] is True
    data = _resolve(actors, ad_id, 5)["ad"]["data"]
    assert data["receiptAllocations"] == [{"receiptId": receipt_id, "amountUSD": 10.0}]
    assert data["dueAllocations"] == [] and data["dueAmountToUseLYD"] == 0
    assert data["paymentStatus"] == "not_paid" and data["receiptId"] == ""
    stopped = _stop(actors, ad_id, 3000)
    assert stopped.status_code == 200, stopped.text
    assert stopped.json()["ad"]["data"]["receiptAllocations"] == [{"receiptId": receipt_id, "amountUSD": 10.0}]


def test_the_completion_cascade_still_converts_an_unpriced_driver_gap(actors):
    """A1: at D's completion an unpriced Driver ad with arrays gets its gap booked from D's cash."""
    customer_id = _customer(actors, "cascade")
    receipt_id = _d_receipt(actors, "cascade_d", customer_id)
    ad_id = _legacy_ad(actors, "cascade_ad", customer_id, receipt_id, driver=True, arrays=True)
    _accept(actors, receipt_id)
    done = _complete(actors, receipt_id, 300)
    assert done.status_code == 200, done.text
    assert done.json()["data"]["status"] == "Paid"
    data = _data("ads", ad_id)
    assert data["receiptAllocations"] == [{"receiptId": receipt_id, "amountUSD": 60.0}]
    assert data["dueAmountToUseLYD"] == 0 and data["paymentStatus"] == "paid"


@pytest.mark.parametrize("second_cascade", ["receipt_patch", "startup_job"])
def test_the_priced_control_and_a_priced_driver_ad_converge_on_a_second_cascade(actors, second_cascade):
    slug = f"converge_{second_cascade}"
    customer_id = _customer(actors, slug)
    control_receipt = _d_receipt(actors, f"{slug}_d5", customer_id)
    control = _legacy_ad(actors, f"{slug}_b5", customer_id, control_receipt, 5, driver=True, arrays=True)
    priced_receipt = _d_receipt(actors, f"{slug}_d", customer_id)
    priced = _legacy_ad(actors, f"{slug}_b", customer_id, priced_receipt, driver=True, arrays=True)
    quote = _resolve(actors, priced, 5)["quote"]
    assert quote["recordedAs"] == "due" and quote["recordMinorUSD"] == 1000
    for receipt_id in (control_receipt, priced_receipt):
        _accept(actors, receipt_id)
        done = _complete(actors, receipt_id, 300)
        assert done.status_code == 200, done.text
    for ad_id, receipt_id in ((control, control_receipt), (priced, priced_receipt)):
        assert _data("ads", ad_id)["receiptAllocations"] == [{"receiptId": receipt_id, "amountUSD": 10.0}]
    if second_cascade == "receipt_patch":
        for receipt_id in (control_receipt, priced_receipt):
            patched = _patch(actors, "receipts", receipt_id, {"notes": "office check"})
            assert patched.status_code == 200, patched.text
    else:
        # The startup job's own healing step for each candidate receipt (settle_rowless_driver_receipts):
        # its whole-table scan is skipped when ANY stored ad elsewhere is corrupt, so the shared test
        # database cannot drive the job itself deterministically.
        for receipt_id in (control_receipt, priced_receipt):
            scan: dict[str, int] = {}
            main._financial_patch_receipt_atomic({"id": "system"}, receipt_id, {}, None,
                                                 _startup_bounded_ad_scan=True, _startup_scan_result=scan)
            assert scan["gapAfter"] < scan["gapBefore"], scan
    for ad_id, receipt_id in ((control, control_receipt), (priced, priced_receipt)):
        data = _data("ads", ad_id)
        assert data["receiptAllocations"] == [{"receiptId": receipt_id, "amountUSD": 60.0}]
        assert data["paymentStatus"] == "paid" and data["dueAmountToUseLYD"] == 0


# ---------------------------------------------------------------- 10. cancel clears (S6)

def test_a_receipt_cancel_clears_the_unpriced_figure(actors):
    customer_id = _customer(actors, "cancel")
    receipt_id = _office_receipt(actors, "cancel_r", customer_id)
    ad_id = _legacy_ad(actors, "cancel_ad", customer_id, receipt_id)
    before = _row("ads", ad_id)
    canceled = _patch(actors, "receipts", receipt_id, {"status": "Canceled"})
    assert canceled.status_code == 200, canceled.text
    after = _row("ads", ad_id)
    assert after["last_modified"] > before["last_modified"]  # before: the cancel never found the ad
    assert after["data"]["dueAmountToUseLYD"] == 0 and after["data"]["receiptId"] == ""
    stopped = _stop(actors, ad_id, 3000)
    assert stopped.status_code == 200, stopped.text
    assert stopped.json()["ad"]["data"]["dueAmountToUseUSD"] == 0

    delivery = _d_receipt(actors, "cancel_d", customer_id)
    driver_ad = _legacy_ad(actors, "cancel_driver", customer_id, delivery, driver=True, arrays=True)
    dropped = _patch(actors, "receipts", delivery, {"deliveryStatus": "Canceled", "deliveryCancelReason": "customer away"})
    assert dropped.status_code == 200, dropped.text
    data = _data("ads", driver_ad)
    assert data["dueAmountToUseLYD"] == 0 and data["linkedDeliveryReceiptId"] == delivery


def test_a_cancel_drops_the_refund_stash_too(actors):
    customer_id = _customer(actors, "stash")
    receipt_id = _office_receipt(actors, "stash_r", customer_id)
    ad_id = _legacy_ad(actors, "stash_ad", customer_id, receipt_id)
    assert _mutate(actors, ad_id, {"refundType": "Full", "refundStatus": "Refunded"}).json()["ad"]["data"][STASH] == 50
    canceled = _patch(actors, "receipts", receipt_id, {"status": "Canceled"})
    assert canceled.status_code == 200, canceled.text
    data = _data("ads", ad_id)
    assert STASH not in data and data["receiptId"] == ""  # before: the stash survived beside the canceled receipt
    undone = _mutate(actors, ad_id, {"refundType": "None"})
    assert undone.status_code == 200, undone.text
    data = undone.json()["ad"]["data"]
    assert data["dueAmountToUseLYD"] == 0
    assert financial_core._financial_ad_due_usage({**data, "exchangeRate": 5}, receipt_id) == 0


def test_a_cancel_in_a_closed_month_leaves_the_ad_alone_without_a_423(actors):
    customer_id = _customer(actors, "closedcancel")
    receipt_id = _office_receipt(actors, "closedcancel_r", customer_id)
    ad_id = _legacy_ad(actors, "closedcancel_ad", customer_id, receipt_id, startDate=f"{CLOSED_MONTH}-12")
    before = _row("ads", ad_id)
    _close_month()
    try:
        canceled = _patch(actors, "receipts", receipt_id, {"status": "Canceled"})
        assert canceled.status_code == 200, canceled.text
        _assert_unpriced_record_untouched(before, ad_id)
    finally:
        _close_month(status="")


# ---------------------------------------------------------------- 11. releases (closed receipt, already funded)

def test_release_when_the_receipt_is_closed_or_the_ad_is_already_funded(actors):
    customer_id = _customer(actors, "release")
    canceled = _id("release_canceled_r")
    _raw(actors, "receipts", canceled, {"recordType": "receipt", "customerId": customer_id, "status": "Canceled",
                                         "isPaid": False, "amountUSD": 100, "amountLocal": 500, "exchangeRate": 5,
                                         "deliveryStatus": "Office", "statusDetail": {"notPaidCollection": "office"}})
    ad_id = _legacy_ad(actors, "release_ad", customer_id, canceled)
    assert _stop(actors, ad_id, 3000).json()["detail"] == R1
    quote = _lyd(actors, ad_id).json()["quote"]
    assert quote["action"] == "release" and quote["releaseReason"] == "receipt_closed" and quote["recordMinorUSD"] == 0
    body = _resolve(actors, ad_id)
    data = body["ad"]["data"]
    assert data["dueAmountToUseLYD"] == 0 and data["receiptId"] == ""
    assert data["editHistory"][-1]["changes"] == [{"field": "Old LYD Debt", "from": "50.00 LYD", "to": "0.00 LYD"}]
    assert _audits(ad_id)[0]["message"] == "Released an old LYD ad debt"
    assert _audits(ad_id)[0]["metadata"]["releaseReason"] == "receipt_closed"
    assert _stop(actors, ad_id, 3000).status_code == 200

    receipt_id = _office_receipt(actors, "release_r", customer_id)
    paid_id = _paid_receipt(actors, "release_p", customer_id, 60)
    funded = _legacy_ad(actors, "release_funded", customer_id, receipt_id, arrays=True,
                        receiptAllocations=[{"receiptId": paid_id, "amountUSD": 60}])
    quote = _lyd(actors, funded).json()["quote"]
    assert quote["action"] == "release" and quote["releaseReason"] == "already_funded"
    data = _resolve(actors, funded)["ad"]["data"]
    assert data["dueAmountToUseLYD"] == 0 and data["receiptId"] == ""  # A5: as a cancel does
    edited = _mutate(actors, funded, {"title": "still editable"})
    assert edited.status_code == 200, edited.text


def test_already_funded_is_never_offered_for_a_zero_or_missing_amount(actors):
    """A5: a $0 or missing amount is unknown, not funded; only an explicit release applies."""
    customer_id = _customer(actors, "zero")
    receipt_id = _office_receipt(actors, "zero_r", customer_id)
    zero = _legacy_ad(actors, "zero_ad", customer_id, receipt_id, amount=0)
    missing = _legacy_ad(actors, "zero_missing", customer_id, receipt_id)
    data = _data("ads", missing)
    data.pop("amountUSD")
    with db_conn() as conn:
        conn.execute(text("UPDATE entities SET data_json=:d WHERE type='ads' AND id=:id"), {"d": json_dumps(data), "id": missing})
    delivery = _d_receipt(actors, "zero_d", customer_id)
    driver_zero = _legacy_ad(actors, "zero_driver", customer_id, delivery, driver=True, amount=0)
    for ad_id in (zero, missing, driver_zero):
        quote = _lyd(actors, ad_id, exchangeRate=5).json()["quote"]
        assert quote["action"] == "review" and quote["reviewReason"] == "amount_unknown", ad_id
        assert quote["recordMinorUSD"] == 0
        refused = _lyd(actors, ad_id, mode="commit", exchangeRate=5, expectedRecordMinorUSD=0, idempotencyKey=_key())
        assert refused.status_code == 409 and refused.json()["detail"] == R10
        assert _data("ads", ad_id)["dueAmountToUseLYD"] == 50
    _cannot_book(actors, zero)
    assert _data("ads", zero)["dueAmountToUseLYD"] == 0


def test_the_stamped_shape_is_never_priced_on_the_ads_own_paid_receipt(actors):
    """A4: receiptId names the ad's own paid receipt, so the debt's real receipt is unknown."""
    customer_id = _customer(actors, "stamp")
    paid_id = _paid_receipt(actors, "stamp_p", customer_id, 50)
    ad_id = _legacy_ad(actors, "stamp_ad", customer_id, paid_id, arrays=True,
                       receiptAllocations=[{"receiptId": paid_id, "amountUSD": 30}])
    before = _row("ads", ad_id)
    quote = _lyd(actors, ad_id, exchangeRate=5).json()["quote"]
    assert quote["action"] == "review" and quote["reviewReason"] == "receipt_unknown"
    refused = _lyd(actors, ad_id, mode="commit", exchangeRate=5, expectedRecordMinorUSD=1000, idempotencyKey=_key())
    assert refused.status_code == 409 and refused.json()["detail"] == R10
    _assert_unpriced_record_untouched(before, ad_id)
    data = _cannot_book(actors, ad_id)["ad"]["data"]
    assert data["receiptAllocations"] == [{"receiptId": paid_id, "amountUSD": 30.0}]  # never a second paid row
    assert data["dueAmountToUseLYD"] == 0


# ---------------------------------------------------------------- 12. cannot_book: a way out of every refusal (A3)

def test_cannot_book_permissions_reason_history_and_audit(actors):
    customer_id = _customer(actors, "cb")
    receipt_id = _office_receipt(actors, "cb_r", customer_id)
    ad_id = _legacy_ad(actors, "cb_ad", customer_id, receipt_id)
    forbidden = _lyd(actors, ad_id, "ad_editor", releaseReason="cannot_book", reason="no receipt")
    assert forbidden.status_code == 403 and forbidden.json()["detail"] == R8
    no_reason = _lyd(actors, ad_id, "ad_receipt_editor", mode="commit", releaseReason="cannot_book",
                     expectedRecordMinorUSD=0, idempotencyKey=_key())
    assert no_reason.status_code == 400 and no_reason.json()["detail"] == R9
    quote = _lyd(actors, ad_id, "ad_receipt_editor", releaseReason="cannot_book").json()["quote"]
    assert quote["action"] == "release" and quote["releaseReason"] == "cannot_book" and quote["recordMinorUSD"] == 0
    data = _cannot_book(actors, ad_id, who="ad_receipt_editor", reason="Customer paper lost in 2024")["ad"]["data"]
    assert data["dueAmountToUseLYD"] == 0 and data["receiptId"] == ""
    assert data["editHistory"][-1]["changes"] == [
        {"field": "Old LYD Debt", "from": "50.00 LYD", "to": "0.00 LYD"},
        {"field": "Old LYD Debt Release Reason", "from": "—", "to": "Customer paper lost in 2024"},
    ]
    meta = _audits(ad_id)[0]["metadata"]
    assert meta["releaseReason"] == "cannot_book" and meta["reason"] == "Customer paper lost in 2024"
    assert meta["lyd"] == 50.0


def _assert_way_out(actors, ad_id: str, refusal_status: int, refusal: str, rate=5) -> None:
    before = _row("ads", ad_id)
    blocked = _lyd(actors, ad_id, exchangeRate=rate)
    assert blocked.status_code == refusal_status, blocked.text
    assert blocked.json()["detail"] == refusal
    _assert_unpriced_record_untouched(before, ad_id)
    assert _stop(actors, ad_id, 3000).json()["detail"] == R1
    _cannot_book(actors, ad_id)
    stopped = _stop(actors, ad_id, 3000)
    assert stopped.status_code == 200, stopped.text


def test_every_unbookable_shape_ends_with_a_working_stop(actors):
    customer_id = _customer(actors, "shapes")
    # 1. An In-Shop debt on a delivery-shaped receipt.
    delivery = _d_receipt(actors, "shapes_d", customer_id)
    _assert_way_out(actors, _legacy_ad(actors, "shapes_delivery", customer_id, delivery), 400,
                    "Linked receipt is not an In Shop receipt")
    # 2. Another customer's receipt.
    other_customer = _customer(actors, "shapes_other")
    foreign = _office_receipt(actors, "shapes_foreign_r", other_customer)
    _assert_way_out(actors, _legacy_ad(actors, "shapes_foreign", customer_id, foreign), 400,
                    "Linked In Shop receipt belongs to another customer")
    # 3. A receipt whose due credit is committed (the readers counted the figure as $0).
    full = _office_receipt(actors, "shapes_full_r", customer_id, usd=10)
    holder = _mutate(actors, _id("shapes_full_x"), {
        "customerId": customer_id, "paymentStatus": "not_paid", "collectionMethod": "in_shop", "exchangeRate": 5,
        "receiptId": full, "dueAllocations": [{"receiptId": full, "amountUSD": 10}]}, action="create")
    assert holder.status_code == 200, holder.text
    _MADE.append(_id("shapes_full_x"))
    _assert_way_out(actors, _legacy_ad(actors, "shapes_full", customer_id, full), 409, SHOP_FULL)
    # 4. A Paid receipt whose cash is used.
    spent = _paid_receipt(actors, "shapes_spent_p", customer_id, 10)
    user = _mutate(actors, _id("shapes_spent_y"), {"customerId": customer_id, "paymentStatus": "paid",
                                                  "receiptAllocations": [{"receiptId": spent, "amountUSD": 10}]}, action="create")
    assert user.status_code == 200, user.text
    _MADE.append(_id("shapes_spent_y"))
    _assert_way_out(actors, _legacy_ad(actors, "shapes_spent", customer_id, spent), 409, f"Insufficient balance on receipt {spent}")
    # 5. A managed receipt that would have to grow: the route never grows a receipt.
    managed = _office_receipt(actors, "shapes_managed_r", customer_id, usd=50)
    grown = _mutate(actors, _id("shapes_managed_x"), {
        "customerId": customer_id, "paymentStatus": "not_paid", "collectionMethod": "in_shop", "exchangeRate": 5,
        "receiptId": managed, "dueAllocations": [{"receiptId": managed, "amountUSD": 60}],
        "unpaidReceiptDebtIncrease": {"receiptId": managed, "amountUSD": 10,
                                      "expectedLastModified": _row("receipts", managed)["last_modified"]}}, action="create")
    assert grown.status_code == 200, grown.text
    _MADE.append(_id("shapes_managed_x"))
    assert _data("receipts", managed)["amountUSD"] == 60
    _assert_way_out(actors, _legacy_ad(actors, "shapes_managed", customer_id, managed), 409, SHOP_FULL)
    # 6. A figure that is really dollars under the unset rate 1: rate 1 never prices.
    usd = _office_receipt(actors, "shapes_usd_r", customer_id)
    _assert_way_out(actors, _legacy_ad(actors, "shapes_usd", customer_id, usd, 1), 400, R6, rate=1)


# ---------------------------------------------------------------- 13. a stored stop baseline (A2)

def _stopped_baseline_ad(actors, slug, customer_id, receipt_id, *, spent=30, driver=False, paid=None, **extra):
    paid_rows = [{"receiptId": paid[0], "amountUSD": paid[1]}] if paid else []
    return _legacy_ad(actors, slug, customer_id, receipt_id, driver=driver, arrays=True, status="Stopped", spentUSD=spent,
                      stoppedAt="2026-06-01T09:00:00Z", receiptAllocations=paid_rows,
                      **({"mergedPaidAllocations": paid_rows} if driver else {}),
                      stopAllocationBaseline={"receipt": paid_rows, "due": [], "merged": paid_rows if driver else [],
                                              "dueLegacy": 0, "dueLegacyReceiptId": "", "paymentStatus": "not_paid"},
                      **extra)


def test_a_stored_stop_baseline_takes_the_due_row_and_the_live_rows_are_replanned(actors):
    customer_id = _customer(actors, "baseline")
    receipt_id = _office_receipt(actors, "baseline_r", customer_id)
    ad_id = _stopped_baseline_ad(actors, "baseline_ad", customer_id, receipt_id)
    assert _stop(actors, ad_id, 3000).json()["detail"] == R1
    quote = _lyd(actors, ad_id, exchangeRate=5).json()["quote"]
    assert quote["recordedAs"] == "stopBaseline" and quote["recordMinorUSD"] == 1000
    data = _resolve(actors, ad_id, 5)["ad"]["data"]
    assert data["stopAllocationBaseline"]["due"] == [{"receiptId": receipt_id, "amountUSD": 10.0}]
    assert data["dueAllocations"] == [{"receiptId": receipt_id, "amountUSD": 10.0}]  # re-planned at the stored $30
    assert data["dueAmountToUseUSD"] == 10 and data["dueAmountToUseLYD"] == 0
    assert data["status"] == "Stopped" and data["spentUSD"] == 30
    for spent, due in ((3000, 10.0), (600, 6.0)):
        stopped = _stop(actors, ad_id, spent)
        assert stopped.status_code == 200, stopped.text
        assert stopped.json()["ad"]["data"]["dueAllocations"] == [{"receiptId": receipt_id, "amountUSD": due}]
    # (a) customer-level coverage offers exactly what the priced control offers.
    control = _legacy_ad(actors, "baseline_a5", customer_id, _office_receipt(actors, "baseline_r5", customer_id), 5)
    assert _stop(actors, control, 3000).status_code == 200
    assert _stop(actors, ad_id, 3000).status_code == 200
    offered = company_debt_coverage.coverable_ad_debt_detail(_data("ads", ad_id))
    assert offered == company_debt_coverage.coverable_ad_debt_detail(_data("ads", control)) == ("coverable", 2000)

    # The twin shape (a priced stop that left its LYD behind) is not guarded.
    twin = _legacy_ad(actors, "baseline_twin", customer_id, receipt_id, arrays=True, status="Stopped", spentUSD=30,
                      stopAllocationBaseline={"receipt": [], "due": [], "merged": [], "dueLegacy": 10,
                                              "dueLegacyReceiptId": receipt_id, "paymentStatus": "not_paid"})
    stopped = _stop(actors, twin, 3000)
    assert stopped.status_code == 200, stopped.text
    assert stopped.json()["ad"]["data"]["dueAmountToUseLYD"] == 0
    assert stopped.json()["ad"]["data"]["dueAmountToUseUSD"] == 10


def test_a_baseline_commit_checks_capacity_like_a_live_one(actors):
    """Critique 2(b): the re-plan puts the row live, so the capacity check runs at commit."""
    customer_id = _customer(actors, "basecap")
    receipt_id = _office_receipt(actors, "basecap_r", customer_id)
    holder = _mutate(actors, _id("basecap_x"), {
        "customerId": customer_id, "paymentStatus": "not_paid", "collectionMethod": "in_shop", "exchangeRate": 5,
        "receiptId": receipt_id, "dueAllocations": [{"receiptId": receipt_id, "amountUSD": 95}]}, action="create")
    assert holder.status_code == 200, holder.text
    _MADE.append(_id("basecap_x"))
    ad_id = _stopped_baseline_ad(actors, "basecap_ad", customer_id, receipt_id)
    before = _row("ads", ad_id)
    full = _lyd(actors, ad_id, exchangeRate=5)
    assert full.status_code == 409 and full.json()["detail"] == SHOP_FULL
    committed = _lyd(actors, ad_id, mode="commit", exchangeRate=5, expectedRecordMinorUSD=1000, idempotencyKey=_key())
    assert committed.status_code == 409 and committed.json()["detail"] == SHOP_FULL
    _assert_unpriced_record_untouched(before, ad_id)


def test_a_driver_baseline_commit_then_receipt_coverage_does_not_conflict(actors):
    """Critique 2(c): with only the baseline row, covering D for $30 answered 409 'Stop baseline changed'."""
    customer_id = _customer(actors, "basedrv")
    delivery = _d_receipt(actors, "basedrv_d", customer_id)
    ad_id = _stopped_baseline_ad(actors, "basedrv_ad", customer_id, delivery, driver=True)
    data = _resolve(actors, ad_id, 5)["ad"]["data"]
    assert data["dueAllocations"] == [{"receiptId": delivery, "amountUSD": 10.0}]
    covered = _cover_receipt(actors, delivery, 3000)
    assert covered.status_code == 200, covered.text
    assert _data("ads", ad_id)["companyFundingAllocations"] == [{"receiptId": delivery, "amountUSD": 10.0}]


def test_a_relink_before_the_next_stop_keeps_the_ad_stoppable(actors):
    """Critique 2(d): the relink keeps receiptId on R because the re-planned due row is live."""
    customer_id = _customer(actors, "baserelink")
    receipt_id = _office_receipt(actors, "baserelink_r", customer_id)
    paid_id = _paid_receipt(actors, "baserelink_p", customer_id, 50)
    paid2_id = _paid_receipt(actors, "baserelink_p2", customer_id, 50)
    ad_id = _stopped_baseline_ad(actors, "baserelink_ad", customer_id, receipt_id, spent=55, paid=(paid_id, 50))
    data = _resolve(actors, ad_id, 5)["ad"]["data"]
    assert data["receiptAllocations"] == [{"receiptId": paid_id, "amountUSD": 50.0}]
    assert data["dueAllocations"] == [{"receiptId": receipt_id, "amountUSD": 5.0}]  # paid money is spent first
    moved = _mutate(actors, ad_id, {"relinkReceiptOnly": True, "receiptAllocations": [{"receiptId": paid2_id, "amountUSD": 50}],
                                    "dueAllocations": [{"receiptId": receipt_id, "amountUSD": 5}]})
    assert moved.status_code == 200, moved.text
    assert moved.json()["ad"]["data"]["receiptId"] == receipt_id
    stopped = _stop(actors, ad_id, 6000)
    assert stopped.status_code == 200, stopped.text
    data = stopped.json()["ad"]["data"]
    assert data["receiptAllocations"] == [{"receiptId": paid2_id, "amountUSD": 50.0}]
    assert data["dueAllocations"] == [{"receiptId": receipt_id, "amountUSD": 10.0}]


# ---------------------------------------------------------------- 14. company coverage (the v2 double charge, S8)

def test_the_v2_double_charge_through_company_coverage_cannot_recur(actors):
    """Spec test 24 (history S6/S7): price, stop, cover, re-stop, return company money: equal to A5."""
    customer_id = _customer(actors, "double")
    receipt_id = _office_receipt(actors, "double_r", customer_id)
    control_receipt = _office_receipt(actors, "double_r5", customer_id)
    ad_id = _legacy_ad(actors, "double_ad", customer_id, receipt_id)
    control = _legacy_ad(actors, "double_a5", customer_id, control_receipt, 5)
    _resolve(actors, ad_id, 5)
    pairs = ((ad_id, receipt_id), (control, control_receipt))

    def money(aid):
        data = _data("ads", aid)
        assert data.get("dueAmountToUseLYD", 0) == 0 and STASH not in data
        return (_pool_cents(data, "dueAllocations"), round(float(data["dueAmountToUseUSD"]) * 100),
                _pool_cents(data, "companyFundingAllocations"))

    for aid, _receipt_id in pairs:
        assert _stop(actors, aid, 3000).status_code == 200
    for aid, rid in pairs:
        covered = _cover_receipt(actors, rid, 1000)
        assert covered.status_code == 200, covered.text
        assert _data("receipts", rid)["customerOutstandingUSD"] == 90
    for aid, _receipt_id in pairs:
        assert _stop(actors, aid, 3000).status_code == 200
    assert money(ad_id) == money(control) == ([], 0, [1000])
    for aid, _receipt_id in pairs:
        assert _stop(actors, aid, 500).status_code == 200
    with db_conn() as conn:
        releases = conn.execute(text("SELECT data_json FROM entities WHERE type=:t AND deleted=false"),
                                {"t": company_debt_coverage.RECEIPT_COMPANY_COVERAGE_COLLECTION}).scalars().all()
    returned = [json_loads(row) for row in releases]
    returned = [row for row in returned if row.get("adId") == ad_id and row.get("entryType") == "release"]
    assert len(returned) == 1 and returned[0]["amountMinorUSD"] == -500
    for aid, _receipt_id in pairs:
        assert _stop(actors, aid, 3000).status_code == 200
    assert money(ad_id) == money(control) == ([500], 500, [500])


def test_receipt_coverage_of_a_driver_receipt_before_pricing(actors):
    """Spec test 25 + critique 15."""
    customer_id = _customer(actors, "drvcover")
    # (i) Covered in full: nothing of the old debt can be owed any more.
    delivery = _d_receipt(actors, "drvcover_d", customer_id)
    ad_id = _legacy_ad(actors, "drvcover_ad", customer_id, delivery, driver=True, arrays=True)
    assert _cover_receipt(actors, delivery, 6000).status_code == 200
    assert _data("ads", ad_id)["companyFundingAllocations"] == [{"receiptId": delivery, "amountUSD": 60.0}]
    quote = _lyd(actors, ad_id).json()["quote"]
    assert quote["action"] == "release" and quote["releaseReason"] == "already_funded"
    data = _resolve(actors, ad_id)["ad"]["data"]
    assert data["dueAmountToUseLYD"] == 0 and data["linkedDeliveryReceiptId"] == delivery

    # (ii) Covered $20: the $10 debt is recorded beside the company money, and the completion settles both.
    delivery2 = _d_receipt(actors, "drvcover_d2", customer_id)
    ad2 = _legacy_ad(actors, "drvcover_ad2", customer_id, delivery2, driver=True, arrays=True)
    assert _cover_receipt(actors, delivery2, 2000).status_code == 200
    assert _resolve(actors, ad2, 5)["quote"]["recordMinorUSD"] == 1000
    _accept(actors, delivery2)
    done = _complete(actors, delivery2, 200)
    assert done.status_code == 200, done.text
    data = _data("ads", ad2)
    assert data["receiptAllocations"] == [{"receiptId": delivery2, "amountUSD": 10.0}]
    assert data["companyFundingAllocations"] == [{"receiptId": delivery2, "amountUSD": 20.0}]

    # (iii) Spend $20 covered $20: a silently priced mirror double-counted it and blocked the completion.
    delivery3 = _d_receipt(actors, "drvcover_d3", customer_id, usd=20)
    ad3 = _legacy_ad(actors, "drvcover_ad3", customer_id, delivery3, driver=True, arrays=True, amount=20)
    assert _cover_receipt(actors, delivery3, 2000).status_code == 200
    priced = _patch(actors, "ads", ad3, {"exchangeRate": 5})
    assert priced.status_code == 409 and priced.json()["detail"] == R1
    _accept(actors, delivery3)
    done = _complete(actors, delivery3, 0)
    assert done.status_code == 200, done.text  # before: 409 'Linked ad funding exceeds its authoritative amount'
    quote = _lyd(actors, ad3).json()["quote"]
    assert quote["action"] == "release" and quote["releaseReason"] == "already_funded"


def test_customer_level_coverage_leaves_an_unpriced_debt_out(actors):
    """S8 + A11: the company never pays for a debt whose dollars are unknown."""
    customer_id = _customer(actors, "custcover")
    receipt_id = _office_receipt(actors, "custcover_r", customer_id)
    ad_id = _legacy_ad(actors, "custcover_ad", customer_id, receipt_id, arrays=True, status="Completed",
                       endDate="2026-01-15", spentUSD=60)
    assert company_debt_coverage.coverable_ad_debt_detail(_data("ads", ad_id)) == ("old_lyd_debt_needs_rate", 0)
    other = _mutate(actors, _id("custcover_z"), {
        "customerId": customer_id, "paymentStatus": "not_paid", "collectionMethod": "in_shop", "exchangeRate": 5,
        "collectionPayments": [{"method": "Cash (USD)", "amount": 40, "rate": 1, "rate2": 1}]}, action="create")
    assert other.status_code == 200, other.text
    _MADE.append(_id("custcover_z"))
    assert _stop(actors, _id("custcover_z"), 4000).status_code == 200
    before = _row("ads", ad_id)
    stale = _cover_customer(actors, customer_id, 4000, 10000)
    assert stale.status_code == 409, stale.text
    assert stale.json()["detail"] == "Customer ad debt changed; refresh and review the current amount"
    covered = _cover_customer(actors, customer_id, 4000, 4000)
    assert covered.status_code == 200, covered.text
    assert [item["id"] for item in covered.json()["updatedAds"]] == [_id("custcover_z")]
    _assert_unpriced_record_untouched(before, ad_id)


def test_pricing_a_no_array_ad_gives_it_arrays_and_makes_the_rest_coverable(actors):
    """Critique 13: before pricing the whole spend is charged to its receipt; after, spend minus the record."""
    customer_id = _customer(actors, "noarray")
    receipt_id = _office_receipt(actors, "noarray_r", customer_id)
    ad_id = _legacy_ad(actors, "noarray_ad", customer_id, receipt_id, status="Completed", endDate="2026-01-15", spentUSD=60)
    assert company_debt_coverage.coverable_ad_debt_detail(_data("ads", ad_id)) == (
        "rowless_legacy_ad_charged_to_its_linked_receipt", 0)
    data = _resolve(actors, ad_id, 5)["ad"]["data"]
    assert data["receiptAllocations"] == [] and data["dueAllocations"] == [{"receiptId": receipt_id, "amountUSD": 10.0}]
    assert company_debt_coverage.coverable_ad_debt_detail(_data("ads", ad_id)) == ("coverable", 5000)


# ---------------------------------------------------------------- 15. what does not change

def test_refund_round_trip_delete_and_backfill_keep_the_figure(actors):
    customer_id = _customer(actors, "unchanged")
    receipt_id = _office_receipt(actors, "unchanged_r", customer_id)
    ad_id = _legacy_ad(actors, "unchanged_ad", customer_id, receipt_id)
    full = _mutate(actors, ad_id, {"refundType": "Full", "refundStatus": "Refunded"})
    assert full.status_code == 200, full.text
    undone = _mutate(actors, ad_id, {"refundType": "None"})
    assert undone.status_code == 200, undone.text
    assert undone.json()["ad"]["data"]["dueAmountToUseLYD"] == 50 and STASH not in undone.json()["ad"]["data"]
    assert _stop(actors, ad_id, 3000).json()["detail"] == R1
    before = _row("ads", ad_id)
    main.backfill_relink_baselines()
    assert main.backfill_relink_baselines() == 0
    _assert_unpriced_record_untouched(before, ad_id)
    deleted = client.delete(f"/api/collections/ads/{ad_id}", cookies=_cookies(actors, "admin"))
    assert deleted.status_code == 200, deleted.text
    tombstone = _row("ads", ad_id)
    assert tombstone["deleted"] is True and tombstone["data"]["dueAmountToUseLYD"] == 50


def test_modern_ads_on_the_same_receipt_are_not_blocked(actors):
    """Guard specificity: only the ad holding the unpriced debt is refused."""
    customer_id = _customer(actors, "specific")
    receipt_id = _office_receipt(actors, "specific_r", customer_id)
    receipt2_id = _office_receipt(actors, "specific_r2", customer_id)
    paid_id = _paid_receipt(actors, "specific_p", customer_id, 30)
    unpriced = _legacy_ad(actors, "specific_ad", customer_id, receipt_id)
    modern = _id("specific_m")
    created = _mutate(actors, modern, {"customerId": customer_id, "paymentStatus": "not_paid", "collectionMethod": "in_shop",
                                       "exchangeRate": 5, "receiptId": receipt_id,
                                       "dueAllocations": [{"receiptId": receipt_id, "amountUSD": 20}]}, action="create")
    assert created.status_code == 200, created.text
    _MADE.append(modern)
    assert _stop(actors, modern, 1000).status_code == 200
    moved = _mutate(actors, modern, {"relinkReceiptOnly": True, "receiptAllocations": [],
                                     "dueAllocations": [{"receiptId": receipt2_id, "amountUSD": 10}]})
    assert moved.status_code == 200, moved.text
    funded = _id("specific_n")
    created = _mutate(actors, funded, {"customerId": customer_id, "paymentStatus": "paid",
                                       "receiptAllocations": [{"receiptId": paid_id, "amountUSD": 30}]}, action="create")
    assert created.status_code == 200, created.text
    _MADE.append(funded)
    assert _unsettle(actors, paid_id, 30).status_code == 200
    assert _data("ads", unpriced)["dueAmountToUseLYD"] == 50


def test_junk_on_an_unrelated_ad_breaks_no_stop_settle_or_coverage(actors):
    """A12: a non-numeric LYD figure on one old row is that row's problem only."""
    other_customer = _customer(actors, "junkother")
    junk_receipt = _office_receipt(actors, "junk_jr", other_customer)
    _legacy_ad(actors, "junk_j", other_customer, junk_receipt, dueAmountToUseLYD="abc")
    customer_id = _customer(actors, "junk")
    receipt_id = _office_receipt(actors, "junk_r", customer_id)
    ad_id = _legacy_ad(actors, "junk_ad", customer_id, receipt_id, 5)
    assert _stop(actors, ad_id, 3000).status_code == 200
    assert _cover_receipt(actors, receipt_id, 500).status_code == 200
    assert _settle(actors, receipt_id).status_code == 200
    gap = _id("junk_gap")
    created = _mutate(actors, gap, {"customerId": customer_id, "paymentStatus": "not_paid", "collectionMethod": "in_shop",
                                    "exchangeRate": 5, "collectionPayments": [{"method": "Cash (USD)", "amount": 20,
                                                                               "rate": 1, "rate2": 1}]}, action="create")
    assert created.status_code == 200, created.text
    _MADE.append(gap)
    assert _stop(actors, gap, 2000).status_code == 200
    # $20 left on the priced ad (spent 30 - paid 5 - company 5) + the receipt-less $20.
    assert _cover_customer(actors, customer_id, 1000, 4000).status_code == 200


# ---------------------------------------------------------------- 16. review round 1: what the reviewers found

def _done_ad(actors, slug: str, customer_id: str, receipt_id: str, rate="missing", **extra) -> str:
    """A Completed $60 In-Shop ad the office can reconcile now (its end date has passed)."""
    return _legacy_ad(actors, slug, customer_id, receipt_id, rate, arrays=True, status="Completed",
                      endDate="2026-01-10", spentUSD=60, **extra)


def _funding(ad_id: str) -> dict:
    data = _data("ads", ad_id)
    return {"paid": _pool_cents(data, "receiptAllocations"), "due": _pool_cents(data, "dueAllocations"),
            "company": _pool_cents(data, "companyFundingAllocations"),
            "coverable": company_debt_coverage.coverable_ad_debt_detail(data)}


def _ledger_rows(ad_id: str, entry_type: str) -> list[dict]:
    with db_conn() as conn:
        rows = conn.execute(text("SELECT data_json FROM entities WHERE type=:t AND deleted=false"),
                            {"t": company_debt_coverage.RECEIPT_COMPANY_COVERAGE_COLLECTION}).scalars().all()
    return [row for row in map(json_loads, rows) if row.get("adId") == ad_id and row.get("entryType") == entry_type]


def _drop_keys(collection: str, entity_id: str, *keys: str) -> None:
    data = _data(collection, entity_id)
    for key in keys:
        data.pop(key, None)
    with db_conn() as conn:
        conn.execute(text("UPDATE entities SET data_json=:d WHERE type=:t AND id=:id"),
                     {"d": json_dumps(data), "t": collection, "id": entity_id})


def test_r1_pricing_after_a_fully_covered_receipt_is_settled_matches_the_priced_control(actors):
    """r1 #1. Receipt coverage skips an unpriced ad, so the company's money for its share stays unassigned on
    L. Once L was settled with no customer cash, the paid conversion was checked against that cash alone
    (409 Insufficient balance) and only "Release without recording" was left: the ad's whole spend became
    receipt-less debt while the company's $10 sat on L. The price now lands that coverage on the ad, as the
    coverage did for the priced control, and the reconciliation stop then works for both."""
    customer_id = _customer(actors, "r1cover")
    receipt_id = _office_receipt(actors, "r1cover_r", customer_id)
    control_receipt = _office_receipt(actors, "r1cover_r5", customer_id)
    ad_id = _done_ad(actors, "r1cover_ad", customer_id, receipt_id)
    control = _done_ad(actors, "r1cover_a5", customer_id, control_receipt, 5)
    covered = _cover_receipt(actors, receipt_id, 10000)
    assert covered.status_code == 200, covered.text
    assert covered.json()["coverage"]["data"]["unassignedAmountMinorUSD"] == 10000  # the unpriced ad is no candidate
    assert _cover_receipt(actors, control_receipt, 10000).status_code == 200
    for rid in (receipt_id, control_receipt):
        assert _settle(actors, rid).status_code == 200
        assert (_data("receipts", rid)["amountUSD"], _data("receipts", rid)["companyCoveredUSD"]) == (0, 100)
    assert _stop(actors, ad_id, 6000).json()["detail"] == R1
    quoted = _lyd(actors, ad_id, exchangeRate=5)
    assert quoted.status_code == 200, quoted.text  # before: 409 Insufficient balance on receipt
    quote = quoted.json()["quote"]
    assert quote["recordMinorUSD"] == 1000 and quote["companyMinorUSD"] == 1000 and quote["recordedAs"] == "paid"
    data = _resolve(actors, ad_id, 5)["ad"]["data"]
    assert data["editHistory"][-1]["changes"][0]["to"] == "50.00 LYD ÷ 5.0000 = 10.00 USD; 10.00 USD covered by the company"
    assert _funding(ad_id) == _funding(control) == {"paid": [], "due": [], "company": [1000], "coverable": ("coverable", 5000)}
    for aid in (ad_id, control):
        stopped = _stop(actors, aid, 6000)
        assert stopped.status_code == 200, stopped.text
    assert _funding(ad_id) == _funding(control)
    # No new company money: the receipt's coverage is unchanged; the ledger records where $10 of it went.
    assert _data("receipts", receipt_id)["companyCoveredUSD"] == 100
    assigned = _ledger_rows(ad_id, "assign")
    assert len(assigned) == 1 and assigned[0]["receiptId"] == receipt_id and assigned[0]["amountMinorUSD"] == 0
    assert assigned[0]["assignedMinorUSD"] == 1000 and assigned[0]["allocations"] == [{"adId": ad_id, "amountMinorUSD": 1000}]
    meta = _audits(ad_id)[0]["metadata"]
    assert meta["companyUSD"] == 10.0 and meta["recordedUSD"] == 10.0


def test_r1_a_partly_covered_settled_receipt_splits_the_debt_like_the_priced_control(actors):
    """r1 #1, partial: B's $90 took most of a $95 coverage, $5 stayed unassigned, the customer paid $5."""
    customer_id = _customer(actors, "r1part")
    receipt_id = _office_receipt(actors, "r1part_r", customer_id)
    control_receipt = _office_receipt(actors, "r1part_r5", customer_id)
    # B sorts before A in both pairs, so the control's coverage reaches B first, as the planner orders by id.
    for rid, slug in ((receipt_id, "r1part_1b"), (control_receipt, "r1part5_1b")):
        created = _mutate(actors, _id(slug), {
            "customerId": customer_id, "paymentStatus": "not_paid", "collectionMethod": "in_shop", "exchangeRate": 5,
            "receiptId": rid, "dueAllocations": [{"receiptId": rid, "amountUSD": 90}]}, action="create")
        assert created.status_code == 200, created.text
        _MADE.append(_id(slug))
    ad_id = _done_ad(actors, "r1part_2a", customer_id, receipt_id)
    control = _done_ad(actors, "r1part5_2a", customer_id, control_receipt, 5)
    assert _cover_receipt(actors, receipt_id, 9500).json()["coverage"]["data"]["unassignedAmountMinorUSD"] == 500
    assert _cover_receipt(actors, control_receipt, 9500).json()["coverage"]["data"]["unassignedAmountMinorUSD"] == 0
    for rid in (receipt_id, control_receipt):
        assert _settle(actors, rid).status_code == 200
        assert (_data("receipts", rid)["amountUSD"], _data("receipts", rid)["companyCoveredUSD"]) == (5, 95)
    quote = _resolve(actors, ad_id, 5)["quote"]  # before: 409 Insufficient balance on receipt
    assert quote["recordMinorUSD"] == 1000 and quote["companyMinorUSD"] == 500
    assert _funding(ad_id) == _funding(control) == {"paid": [500], "due": [], "company": [500], "coverable": ("coverable", 5000)}
    for aid in (ad_id, control):
        stopped = _stop(actors, aid, 6000)
        assert stopped.status_code == 200, stopped.text
    assert _funding(ad_id) == _funding(control)


def test_r1_pricing_before_the_covered_receipt_is_settled_lands_the_company_money_too(actors):
    """r1 #1, due mode: a due row priced beside unassigned coverage became, at the settle, a customer paid row
    beside $0 of customer cash, and every later stop of the ad was refused (409 Insufficient balance)."""
    customer_id = _customer(actors, "r1due")
    receipt_id = _office_receipt(actors, "r1due_r", customer_id)
    control_receipt = _office_receipt(actors, "r1due_r5", customer_id)
    ad_id = _done_ad(actors, "r1due_ad", customer_id, receipt_id)
    control = _done_ad(actors, "r1due_a5", customer_id, control_receipt, 5)
    for rid in (receipt_id, control_receipt):
        assert _cover_receipt(actors, rid, 10000).status_code == 200
    quote = _resolve(actors, ad_id, 5)["quote"]
    assert quote["recordedAs"] == "due" and quote["companyMinorUSD"] == 1000
    expected = {"paid": [], "due": [], "company": [1000], "coverable": ("coverable", 5000)}
    assert _funding(ad_id) == _funding(control) == expected
    for rid in (receipt_id, control_receipt):
        assert _settle(actors, rid).status_code == 200
    for aid in (ad_id, control):
        stopped = _stop(actors, aid, 6000)
        assert stopped.status_code == 200, stopped.text
    assert _funding(ad_id) == _funding(control) == expected


def test_r1_the_company_part_never_takes_the_debt_past_the_receipts_room(actors):
    """The coverage it lands is counted in the receipt's one pot, like every other row on it."""
    customer_id = _customer(actors, "r1room")
    receipt_id = _office_receipt(actors, "r1room_r", customer_id)
    holder = _mutate(actors, _id("r1room_x"), {
        "customerId": customer_id, "paymentStatus": "not_paid", "collectionMethod": "in_shop", "exchangeRate": 5,
        "receiptId": receipt_id, "dueAllocations": [{"receiptId": receipt_id, "amountUSD": 95}]}, action="create")
    assert holder.status_code == 200, holder.text
    _MADE.append(_id("r1room_x"))
    ad_id = _done_ad(actors, "r1room_ad", customer_id, receipt_id)
    assert _cover_receipt(actors, receipt_id, 10000).json()["coverage"]["data"]["unassignedAmountMinorUSD"] == 500
    before = _row("ads", ad_id)
    full = _lyd(actors, ad_id, exchangeRate=5)  # $5 of company money + $5 due beside $95 + $5 covered on a $100 receipt
    assert full.status_code == 409, full.text
    assert full.json()["detail"] == f"Insufficient balance on receipt {receipt_id}"
    _assert_unpriced_record_untouched(before, ad_id)
    assert _ledger_rows(ad_id, "assign") == []


@pytest.mark.parametrize("settled", [False, True], ids=["due", "paid"])
def test_r1_a_company_part_that_pays_the_whole_record_still_fits_the_receipts_room(actors, settled):
    """The whole $100 coverage stayed unassigned (the unpriced ad was no candidate), then a modern ad took $95
    of the $100 receipt (settled, as a paid row). Landing all $10 as a company row left no due or paid request
    on the receipt, so no per-pool check ran: $105 committed on a $100 pot. It is refused like any debt that
    does not fit; one that fits the room left lands in full."""
    slug = f"r1pot_{'paid' if settled else 'due'}"
    customer_id = _customer(actors, slug)
    receipt_id = _office_receipt(actors, f"{slug}_r", customer_id)
    roomy_receipt = _office_receipt(actors, f"{slug}_r2", customer_id)
    ad_id = _done_ad(actors, f"{slug}_ad", customer_id, receipt_id)
    roomy = _done_ad(actors, f"{slug}_ad2", customer_id, roomy_receipt)
    for rid, taken in ((receipt_id, 95), (roomy_receipt, 90)):
        covered = _cover_receipt(actors, rid, 10000)
        assert covered.json()["coverage"]["data"]["unassignedAmountMinorUSD"] == 10000, covered.text
        created = _mutate(actors, _id(f"{slug}_x{taken}"), {
            "customerId": customer_id, "paymentStatus": "not_paid", "collectionMethod": "in_shop", "exchangeRate": 5,
            "receiptId": rid, "dueAllocations": [{"receiptId": rid, "amountUSD": taken}]}, action="create")
        assert created.status_code == 200, created.text
        _MADE.append(_id(f"{slug}_x{taken}"))
        if settled:
            assert _settle(actors, rid).status_code == 200
    before = _row("ads", ad_id)
    refused = _lyd(actors, ad_id, exchangeRate=5)
    assert refused.status_code == 409, refused.text  # before: 200, and a commit put $105 on the $100 receipt
    assert refused.json()["detail"] == f"Insufficient balance on receipt {receipt_id}"
    _assert_unpriced_record_untouched(before, ad_id)
    assert _ledger_rows(ad_id, "assign") == []
    quote = _resolve(actors, roomy, 5)["quote"]
    assert quote["recordMinorUSD"] == quote["companyMinorUSD"] == 1000
    assert _funding(roomy)["company"] == [1000] and _funding(roomy)["due"] == _funding(roomy)["paid"] == []


def test_r1_a_mixed_in_shop_ad_priced_below_its_gap_reconciles_at_its_real_spend(actors):
    """r1 #2. Paid rows plus a due row below the spend: the stop's mixed branch refused the spend that
    _financial_unfunded_spend_is_debt calls customer debt, so the dialog's automatic retry of the
    reconciliation stop failed and the ad could only be stopped under its real spend."""
    customer_id = _customer(actors, "r1mixed")
    receipt_id = _office_receipt(actors, "r1mixed_r", customer_id)
    paid_id = _paid_receipt(actors, "r1mixed_p", customer_id, 50)
    ad_id = _done_ad(actors, "r1mixed_ad", customer_id, receipt_id, receiptAllocations=[{"receiptId": paid_id, "amountUSD": 50}])
    assert _stop(actors, ad_id, 6000).json()["detail"] == R1
    quote = _lyd(actors, ad_id, exchangeRate=5.5).json()["quote"]
    assert (quote["pricedMinorUSD"], quote["recordMinorUSD"], quote["capped"], quote["rateMismatch"],
            quote["budgetWillChange"]) == (909, 909, False, False, False)
    _resolve(actors, ad_id, 5.5)
    stopped = _stop(actors, ad_id, 6000)
    assert stopped.status_code == 200, stopped.text  # before: 409 Spent amount exceeds the ad's funding baseline
    data = stopped.json()["ad"]["data"]
    assert data["receiptAllocations"] == [{"receiptId": paid_id, "amountUSD": 50.0}]
    assert data["dueAllocations"] == [{"receiptId": receipt_id, "amountUSD": 9.09}]
    assert data["spentUSD"] == 60 and data["paymentStatus"] == "not_paid"
    # The other 91 cents stay owed on the ad, as for every Not Paid In-Shop ad funded below its spend.
    assert company_debt_coverage.coverable_ad_debt_detail(_data("ads", ad_id)) == ("coverable", 91)
    lower = _stop(actors, ad_id, 5500)
    assert lower.status_code == 200, lower.text
    assert lower.json()["ad"]["data"]["dueAllocations"] == [{"receiptId": receipt_id, "amountUSD": 5.0}]

    # A stopped ad with a stored baseline: the quote re-plans at the stored $60 and refused it (409) as well.
    receipt2_id = _office_receipt(actors, "r1mixed_r2", customer_id)
    paid2_id = _paid_receipt(actors, "r1mixed_p2", customer_id, 50)
    stopped_ad = _stopped_baseline_ad(actors, "r1mixed_base", customer_id, receipt2_id, spent=60, paid=(paid2_id, 50))
    quoted = _lyd(actors, stopped_ad, exchangeRate=5.5)
    assert quoted.status_code == 200, quoted.text
    data = _resolve(actors, stopped_ad, 5.5)["ad"]["data"]
    assert data["stopAllocationBaseline"]["due"] == [{"receiptId": receipt2_id, "amountUSD": 9.09}]
    assert data["dueAllocations"] == [{"receiptId": receipt2_id, "amountUSD": 9.09}]
    assert _stop(actors, stopped_ad, 6000).status_code == 200


@pytest.mark.parametrize("shape", ["is_paid_only_shop", "is_paid_only_driver", "blank_status_shop", "blank_status_driver"])
def test_r1_an_edit_cannot_slip_past_the_guard_on_is_paid(actors, shape):
    """r1 #3. The guard read {paymentStatus: '', isPaid: true} as Paid, but the derive drops isPaid and saved the
    ad Not Paid: an In-Shop figure was detached for good, a Driver one priced at its receipt's rate with no
    capacity check. An isPaid-only legacy row did the same with {isPaid: true} alone."""
    slug = f"r1ispaid_{shape}"
    customer_id = _customer(actors, slug)
    if shape.endswith("_driver"):
        receipt_id = _d_receipt(actors, f"{slug}_d", customer_id)
        ad_id = _legacy_ad(actors, f"{slug}_ad", customer_id, receipt_id, driver=True, arrays=True)
    else:
        receipt_id = _office_receipt(actors, f"{slug}_r", customer_id)
        ad_id = _legacy_ad(actors, f"{slug}_ad", customer_id, receipt_id)
    request = {"title": "edited", "paymentStatus": "", "isPaid": True}
    if shape.startswith("is_paid_only"):
        _drop_keys("ads", ad_id, "paymentStatus")
        request = {"title": "edited", "isPaid": True}
    before = _row("ads", ad_id)
    assert financial_core._financial_unpriced_lyd_debt(before["data"]) == receipt_id
    refused = _mutate(actors, ad_id, request)
    assert refused.status_code == 409, refused.text
    assert refused.json()["detail"] == R1
    _assert_unpriced_record_untouched(before, ad_id)


def test_r1_the_edit_guard_backs_itself_up_on_the_derived_row():
    """Whatever a request says, the row the derive would save decides: Not Paid keeps the refusal."""
    try:
        module = importlib.import_module("server.legacy_lyd_debt")
    except ModuleNotFoundError:
        pytest.fail("server/legacy_lyd_debt.py (the old LYD debt route) does not exist")
    existing = {"paymentStatus": "not_paid", "isPaid": False, "collectionMethod": "in_shop", "receiptId": "r",
                "dueAmountToUseUSD": 0, "dueAmountToUseLYD": 50}
    for saved in ({**existing, "title": "x"}, {**existing, "paymentStatus": "", "isPaid": False}):
        with pytest.raises(HTTPException) as refused:
            module.refuse_unpriced_lyd_edit(existing, saved, derived=True)
        assert refused.value.status_code == 409 and refused.value.detail == R1
    for saved in ({**existing, "paymentStatus": "paid", "isPaid": True}, {**existing, "paymentStatus": "wont_pay"}):
        module.refuse_unpriced_lyd_edit(existing, saved, derived=True)
    module.refuse_unpriced_lyd_edit({**existing, "exchangeRate": 5}, {**existing, "title": "x"}, derived=True)
    with pytest.raises(HTTPException):
        module.refuse_unpriced_lyd_edit(existing, {"paymentStatus": "", "isPaid": True})
    with pytest.raises(HTTPException):
        module.refuse_unpriced_lyd_edit({k: v for k, v in existing.items() if k != "paymentStatus"}, {"isPaid": True})
    module.refuse_unpriced_lyd_edit(existing, {"paymentStatus": "paid", "isPaid": True})


def _twin(actors, slug: str, customer_id: str, receipt_id: str, rate="missing", *, driver=False) -> str:
    """A stop made before 2026-07-23: its baseline froze the debt as $10 of dueLegacy; the live LYD stayed behind."""
    return _legacy_ad(actors, slug, customer_id, receipt_id, rate, driver=driver, arrays=True, status="Stopped",
                      spentUSD=30, stoppedAt="2026-06-01T09:00:00Z",
                      stopAllocationBaseline={"receipt": [], "due": [], "merged": [], "dueLegacy": 10,
                                              "dueLegacyReceiptId": receipt_id, "paymentStatus": "not_paid"})


def test_r1_a_baseline_twin_stays_unguarded_after_its_receipt_is_settled(actors):
    """r1 #4. The settle moved the twin's frozen $10 into the baseline's paid pool but left its live LYD, which
    then read as a second, unpriced debt: the twin's next stop answered R1 and only an Admin could release it."""
    customer_id = _customer(actors, "r1twin")
    receipt_id = _office_receipt(actors, "r1twin_r", customer_id)
    control_receipt = _office_receipt(actors, "r1twin_r5", customer_id)
    twin = _twin(actors, "r1twin_ad", customer_id, receipt_id)
    control = _twin(actors, "r1twin_a5", customer_id, control_receipt, 5)
    assert financial_core._financial_unpriced_lyd_debt(_data("ads", twin)) == ""
    for rid in (receipt_id, control_receipt):
        assert _settle(actors, rid).status_code == 200
    data = _data("ads", twin)
    assert data["stopAllocationBaseline"]["receipt"] == [{"receiptId": receipt_id, "amountUSD": 10.0}]
    assert data["dueAmountToUseLYD"] == 0  # before: 50, and the predicate named the receipt
    assert financial_core._financial_unpriced_lyd_debt(data) == ""
    for aid in (twin, control):
        stopped = _stop(actors, aid, 3000)
        assert stopped.status_code == 200, stopped.text  # before: 409 R1 for the twin
    assert _funding(twin) == _funding(control) and _funding(twin)["paid"] == [1000]


def test_r1_a_driver_baseline_twin_stays_unguarded_after_coverage_or_a_completion_without_its_cash(actors):
    """r1 #4, Driver: receipt coverage (its rowless-gap path) and a completion that books the twin no cash both
    consume the twin's frozen share; neither may leave the live LYD behind as a debt."""
    customer_id = _customer(actors, "r1dtwin")
    delivery = _d_receipt(actors, "r1dtwin_d", customer_id)
    control_delivery = _d_receipt(actors, "r1dtwin_d5", customer_id)
    twin = _twin(actors, "r1dtwin_ad", customer_id, delivery, driver=True)
    control = _twin(actors, "r1dtwin_a5", customer_id, control_delivery, 5, driver=True)
    for rid in (delivery, control_delivery):
        covered = _cover_receipt(actors, rid, 1000)
        assert covered.status_code == 200, covered.text
    data = _data("ads", twin)
    assert data["companyFundingAllocations"] == [{"receiptId": delivery, "amountUSD": 10.0}]
    assert data["stopAllocationBaseline"]["dueLegacy"] == 0
    assert data["dueAmountToUseLYD"] == 0  # before: 50, and the predicate named the receipt
    assert financial_core._financial_unpriced_lyd_debt(data) == ""
    for aid in (twin, control):
        stopped = _stop(actors, aid, 3000)
        assert stopped.status_code == 200, stopped.text  # before: 409 R1 for the twin
    assert _funding(twin) == _funding(control) and _funding(twin)["company"] == [1000]

    # Every collected dollar goes to another ad's due row on the same delivery: the twin's gap books nothing.
    taken = _d_receipt(actors, "r1dtwin_d0", customer_id)
    holder = _mutate(actors, _id("r1dtwin_m0"), {
        "customerId": customer_id, "paymentStatus": "not_paid", "collectionMethod": "driver", "exchangeRate": 5,
        "driverBudgetUSD": 60, "linkedDeliveryReceiptId": taken, "receiptId": taken, "receiptAllocations": [],
        "mergedPaidAllocations": [], "dueAllocations": [{"receiptId": taken, "amountUSD": 60}]}, action="create")
    assert holder.status_code == 200, holder.text
    _MADE.append(_id("r1dtwin_m0"))
    third = _twin(actors, "r1dtwin_ad0", customer_id, taken, driver=True)
    _accept(actors, taken)
    done = _complete(actors, taken, 300)
    assert done.status_code == 200, done.text
    assert done.json()["data"]["status"] == "Paid"
    data = _data("ads", third)
    assert data["receiptAllocations"] == [] and data["stopAllocationBaseline"]["dueLegacy"] == 0
    assert data["dueAmountToUseLYD"] == 0  # before: 50, and the predicate named the receipt
    assert financial_core._financial_unpriced_lyd_debt(data) == ""


def test_r1_a_quote_never_tells_a_user_without_receipt_access_that_the_receipt_is_paid(actors):
    """r1 #5 (A7). The neutral quote still said recordedAs "paid", and the confirm read "Its receipt is already
    paid". A hidden quote now reads the same for a paid and an unpaid receipt."""
    customer_id = _customer(actors, "r1hidden")
    serial = _number()
    paid_l = _receipt(actors, "r1hidden_r", {
        "customerId": customer_id, "amountUSD": 100, "amountLocal": 500, "exchangeRate": 5, "status": "Not Paid",
        "isPaid": False, "deliveryStatus": "Office", "statusDetail": {"notPaidCollection": "office"}, "serialNumber": serial})
    assert _settle(actors, paid_l).status_code == 200
    ad_id = _legacy_ad(actors, "r1hidden_ad", customer_id, paid_l)
    shown = _lyd(actors, ad_id, exchangeRate=5).json()["quote"]
    assert shown["recordedAs"] == "paid" and shown["receiptPaid"] is True and shown["receiptLabel"] == serial
    hidden = _lyd(actors, ad_id, "ad_editor", exchangeRate=5)
    assert hidden.status_code == 200, hidden.text
    quote = hidden.json()["quote"]
    assert quote["receiptVisible"] is False and quote["receiptPaid"] is None and quote["recordedAs"] == "receipt"
    assert serial not in hidden.text and '"paid"' not in hidden.text
    unpaid_ad = _legacy_ad(actors, "r1hidden_ad2", customer_id, _office_receipt(actors, "r1hidden_r2", customer_id))
    hidden_unpaid = _lyd(actors, unpaid_ad, "ad_editor", exchangeRate=5).json()["quote"]
    assert hidden_unpaid["recordedAs"] == "receipt"
    shown_unpaid = _lyd(actors, unpaid_ad, exchangeRate=5).json()["quote"]
    assert shown_unpaid["recordedAs"] == "due"
    # r3 P2: the budget warning (A6) is planned only for an unpaid receipt, so it told the hidden user which one it was.
    # Whoever may read the receipt still gets it; field by field the two hidden quotes now read the same (only the
    # bare receipt id, which the ad itself shows, differs).
    assert (shown_unpaid["budgetWillChange"], shown_unpaid["budgetAfterEditMinorUSD"]) == (True, 1000)
    without_id = lambda q: {key: value for key, value in q.items() if key != "receiptId"}  # noqa: E731
    assert without_id(quote) == without_id(hidden_unpaid), (quote, hidden_unpaid)
    committed = _resolve(actors, ad_id, 5, who="ad_editor")
    assert committed["quote"]["recordedAs"] == "receipt" and committed["quote"]["receiptPaid"] is None
    assert committed["ad"]["data"]["receiptAllocations"] == [{"receiptId": paid_l, "amountUSD": 10.0}]


def test_r1_the_audit_row_of_an_old_debt_change_is_never_auto_deleted(actors):
    """r1 #7. 'legacyLydDebt' was missing from the money-trail actions the startup cleanup keeps, so a year
    later (or past 500,000 rows) the only record of who released which figure, at what rate, was deleted."""
    customer_id = _customer(actors, "r1audit")
    receipt_id = _office_receipt(actors, "r1audit_r", customer_id)
    ad_id = _legacy_ad(actors, "r1audit_ad", customer_id, receipt_id)
    _cannot_book(actors, ad_id, reason="Paper receipt lost")
    assert len(_audits(ad_id)) == 1
    aged = now_ms() - (main.AUDIT_LOG_RETENTION_DAYS + 30) * 24 * 60 * 60 * 1000
    with db_conn() as conn:
        conn.execute(text("UPDATE audit_logs SET ts=:ts WHERE action='legacyLydDebt' AND resource_id=:id"),
                     {"ts": aged, "id": ad_id})
    main.cleanup_old_audit_logs()
    audits = _audits(ad_id)
    assert len(audits) == 1, audits
    assert audits[0]["metadata"]["reason"] == "Paper receipt lost" and audits[0]["metadata"]["releaseReason"] == "cannot_book"
    assert "'legacyLydDebt'" in main._AUDIT_KEEP_ACTIONS


# ---------------------------------------------------------------- 16b. review round 2: payment-status round trips
# The edit guard (S3) read only the STORED row, and the predicate needs it Not Paid. A Won't Pay or Paid edit
# kept the 50 LYD in the row (the derive never writes dueAmountToUseLYD), so the edit back to Not Paid started
# from a row the guard ignored, and the Driver derive copied the delivery receipt's rate onto the ad: 50 LYD
# became $10 of due on D, with no capacity check and no record. Now a Paid or Won't Pay edit settles or writes
# off the figure (cleared, kept in the history and an audit row), and no ordinary edit turns an LYD figure no
# reader counts into one they count, or into a live unpriced debt again.

def _d_holder(actors, slug: str, customer_id: str, receipt_id: str) -> str:
    """Another Driver ad already holding all of D's $60 as a due row: any more due on D overbooks it."""
    holder = _id(slug)
    created = _mutate(actors, holder, {
        "customerId": customer_id, "paymentStatus": "not_paid", "collectionMethod": "driver", "exchangeRate": 5,
        "driverBudgetUSD": 60, "linkedDeliveryReceiptId": receipt_id, "receiptId": receipt_id, "receiptAllocations": [],
        "mergedPaidAllocations": [], "dueAllocations": [{"receiptId": receipt_id, "amountUSD": 60}]}, action="create")
    assert created.status_code == 200, created.text
    _MADE.append(holder)
    return holder


def _back_to_driver(actors, ad_id: str, receipt_id: str):
    """The stock form's edit back to Not Paid + Driver on the delivery receipt: budget $60, no rows typed."""
    return _mutate(actors, ad_id, {
        "paymentStatus": "not_paid", "collectionMethod": "driver", "linkedDeliveryReceiptId": receipt_id,
        "receiptId": receipt_id, "receiptAllocations": [], "mergedPaidAllocations": [], "dueAllocations": [],
        "driverBudgetUSD": 60})


def _committed_on(receipt_id: str) -> int:
    """What every live ad commits on the receipt, as the capacity checks count it."""
    with db_conn() as conn:
        rows = conn.execute(text("SELECT data_json FROM entities WHERE type='ads' AND deleted=false")).scalars().all()
    return sum(financial_core._financial_ad_committed(json_loads(raw), receipt_id) for raw in rows)


def _assert_figure_cleared(ad_id: str, reason: str, receipt_id: str, target_receipt_id: str | None = None) -> None:
    """The figure is gone from the row and its record stays: the edit history and one audit row.

    ``receipt_id`` is the receipt the STORED row named (r3 P1: never the one the edit links the ad to, which
    never carried this debt); ``target_receipt_id`` is that link, recorded apart, for not_carried_back only."""
    data = _data("ads", ad_id)
    assert data["dueAmountToUseLYD"] == 0, data
    assert {"field": "Old LYD Debt", "from": "50.00 LYD", "to": "0.00 LYD"} in data["editHistory"][-1]["changes"], data["editHistory"]
    assert data["editCount"] == len(data["editHistory"])
    audits = _audits(ad_id)
    assert len(audits) == 1, audits
    meta = audits[0]["metadata"]
    assert audits[0]["message"] == "Released an old LYD ad debt"
    assert (meta["action"], meta["releaseReason"], meta["lydMinor"], meta["receiptId"], meta["trigger"]) == (
        "release", reason, 5000, receipt_id, "edit"), meta
    assert meta.get("targetReceiptId") == target_receipt_id, meta


@pytest.mark.parametrize("status", ["wont_pay", "paid"])
def test_r2_a_payment_status_round_trip_never_prices_the_old_lyd_on_the_delivery_receipt(actors, status):
    """r2 (money): Won't Pay (or Paid) and back to Not Paid priced 50 LYD at D's rate 5: $10 of due on a receipt
    another ad already held in full, no capacity check, no record, and the driver could not accept D any more."""
    slug = f"r2trip_{status}"
    customer_id = _customer(actors, slug)
    receipt_id = _d_receipt(actors, f"{slug}_d", customer_id)
    _d_holder(actors, f"{slug}_h", customer_id, receipt_id)
    ad_id = _legacy_ad(actors, f"{slug}_ad", customer_id, receipt_id, driver=True, arrays=True)
    if status == "paid":
        paid_id = _paid_receipt(actors, f"{slug}_p", customer_id, 60)
        convert = {"paymentStatus": "paid", "collectionMethod": "", "mergedPaidAllocations": [], "dueAllocations": [],
                   "receiptAllocations": [{"receiptId": paid_id, "amountUSD": 60}]}
    else:
        convert = {"paymentStatus": "wont_pay"}
    converted = _mutate(actors, ad_id, convert)
    assert converted.status_code == 200, converted.text
    back = _back_to_driver(actors, ad_id, receipt_id)
    assert back.status_code == 200, back.text
    data = _data("ads", ad_id)
    assert data["linkedDeliveryReceiptId"] == receipt_id
    assert financial_core._financial_ad_due_usage(data, receipt_id) == 0  # before: 1000 (50 LYD at D's rate 5)
    assert _committed_on(receipt_id) == 6000  # before: 7000 against D's $60
    _accept(actors, receipt_id)  # before: 409 Receipt amount is below committed ads and transfers
    # The conversion settled (Paid) or wrote off (Won't Pay) the whole debt: the figure went, its record stays.
    # The edit back had nothing more to clear (its own history entry is the client's to write).
    _assert_figure_cleared(ad_id, "marked_paid" if status == "paid" else "marked_wont_pay", receipt_id)


@pytest.mark.parametrize("status,rate", [
    pytest.param("wont_pay", "missing", id="wont_pay-rate-missing"),
    pytest.param("wont_pay", 1.0, id="wont_pay-rate-1"),
    pytest.param("wont_pay", 5.2, id="wont_pay-workspace-rate"),
    pytest.param("paid", "missing", id="paid-rate-missing"),
    pytest.param("paid", 5.2, id="paid-workspace-rate"),
])
def test_r2_a_figure_an_older_edit_left_on_a_paid_or_wont_pay_ad_is_not_carried_back(actors, status, rate):
    """r2 (money): rows converted before this fix still hold the figure, often beside the workspace rate the stock
    form sent (5.2: trusted, so "the rate was untrusted before" cannot tell). No reader counts it there and the
    dialog finds nothing to price (R2), yet the edit back to Not Paid priced it at D's rate. It is cleared now."""
    slug = f"r2left_{status}_{_SLUG.get(rate, 'ws')}"
    customer_id = _customer(actors, slug)
    receipt_id = _d_receipt(actors, f"{slug}_d", customer_id)
    _d_holder(actors, f"{slug}_h", customer_id, receipt_id)
    if status == "paid":
        paid_id = _paid_receipt(actors, f"{slug}_p", customer_id, 60)
        shape = {"paymentStatus": "paid", "isPaid": True, "collectionMethod": "", "receiptId": paid_id,
                 "receiptAllocations": [{"receiptId": paid_id, "amountUSD": 60}], "receiptIds": [paid_id],
                 "fundingReceiptId": paid_id}
    else:
        shape = {"paymentStatus": "wont_pay", "receiptId": ""}
    ad_id = _legacy_ad(actors, f"{slug}_ad", customer_id, receipt_id, rate, driver=True, arrays=True,
                       linkedDeliveryReceiptId="", **shape)
    assert financial_core._financial_unpriced_lyd_debt(_data("ads", ad_id)) == ""
    assert _lyd(actors, ad_id).json()["detail"] == R2
    back = _back_to_driver(actors, ad_id, receipt_id)
    assert back.status_code == 200, back.text
    assert financial_core._financial_ad_due_usage(_data("ads", ad_id), receipt_id) == 0  # before: 1000
    assert _committed_on(receipt_id) == 6000  # before: 7000
    _accept(actors, receipt_id)
    # r3 P1: the audit row names what the stored row named (the Paid ad's own receipt, or none), never D.
    _assert_figure_cleared(ad_id, "not_carried_back", paid_id if status == "paid" else "", receipt_id)


def test_r2_the_in_shop_round_trip_records_the_write_off_and_counts_only_the_typed_row(actors):
    """r2 control: an In-Shop round trip was never priced (the derive blanks receiptId or the typed due rows speak),
    but its Won't Pay edit now writes the figure off on the record too. A leftover beside typed rows stays inert,
    and an edit that later drops those rows still cannot bring it back."""
    customer_id = _customer(actors, "r2shop")
    receipt_id = _office_receipt(actors, "r2shop_r", customer_id)
    ad_id = _legacy_ad(actors, "r2shop_ad", customer_id, receipt_id, arrays=True)
    assert _mutate(actors, ad_id, {"paymentStatus": "wont_pay"}).status_code == 200
    _assert_figure_cleared(ad_id, "marked_wont_pay", receipt_id)
    typed = {"paymentStatus": "not_paid", "collectionMethod": "in_shop", "receiptId": receipt_id,
             "dueAllocations": [{"receiptId": receipt_id, "amountUSD": 10}]}
    back = _mutate(actors, ad_id, typed)
    assert back.status_code == 200, back.text
    data = _data("ads", ad_id)
    assert data["dueAllocations"] == [{"receiptId": receipt_id, "amountUSD": 10.0}] and data["dueAmountToUseLYD"] == 0
    assert financial_core._financial_ad_due_usage(data, receipt_id) == 1000

    leftover = _legacy_ad(actors, "r2shop_left", customer_id, receipt_id, 5.2, arrays=True, paymentStatus="wont_pay",
                          receiptId="")
    back = _mutate(actors, leftover, typed)
    assert back.status_code == 200, back.text
    data = _data("ads", leftover)
    assert data["dueAmountToUseLYD"] == 50 and financial_core._financial_ad_due_usage(data, receipt_id) == 1000
    assert _audits(leftover) == []
    # Its rate is L's now and the typed rows shadow it; dropping the rows does not bring it back on D.
    other = _d_receipt(actors, "r2shop_d", customer_id)
    moved = _back_to_driver(actors, leftover, other)
    assert moved.status_code == 200, moved.text
    assert financial_core._financial_ad_due_usage(_data("ads", leftover), other) == 0  # before: 1000
    # r3 P1: the figure sat beside L's typed rows; the delivery receipt the edit linked never carried it.
    _assert_figure_cleared(leftover, "not_carried_back", receipt_id, other)


def test_r2_a_figure_an_older_edit_detached_is_not_revived_on_another_receipt(actors):
    """r2 (money): an In-Shop figure orphaned by the old edit (receiptId blanked) reads $0 everywhere. An edit to
    Driver on D gave it D and D's rate: $10 of due on D at a guessed receipt and rate. It is cleared instead."""
    customer_id = _customer(actors, "r2orphan")
    receipt_id = _d_receipt(actors, "r2orphan_d", customer_id)
    _d_holder(actors, "r2orphan_h", customer_id, receipt_id)
    ad_id = _legacy_ad(actors, "r2orphan_ad", customer_id, "", arrays=True)
    assert financial_core._financial_unpriced_lyd_debt(_data("ads", ad_id)) == ""
    back = _back_to_driver(actors, ad_id, receipt_id)
    assert back.status_code == 200, back.text
    assert financial_core._financial_ad_due_usage(_data("ads", ad_id), receipt_id) == 0  # before: 1000
    assert _committed_on(receipt_id) == 6000  # before: 7000
    _assert_figure_cleared(ad_id, "not_carried_back", "", receipt_id)  # r3 P1: the orphan had no receipt, D is only the link


def test_r2_an_edit_refused_after_the_clearing_keeps_the_figure_and_writes_no_audit_row(actors):
    """The clearing and its audit row ride in the edit's own transaction: a later refusal (a closed month) undoes both."""
    customer_id = _customer(actors, "r2closed")
    receipt_id = _office_receipt(actors, "r2closed_r", customer_id)
    ad_id = _legacy_ad(actors, "r2closed_ad", customer_id, receipt_id, arrays=True, startDate=f"{CLOSED_MONTH}-08")
    before = _row("ads", ad_id)
    _close_month()
    try:
        refused = _mutate(actors, ad_id, {"paymentStatus": "wont_pay"})
        assert refused.status_code == 423, refused.text
    finally:
        _close_month(status="")
    _assert_unpriced_record_untouched(before, ad_id)
    assert _audits(ad_id) == []
    written_off = _mutate(actors, ad_id, {"paymentStatus": "wont_pay"})
    assert written_off.status_code == 200, written_off.text
    _assert_figure_cleared(ad_id, "marked_wont_pay", receipt_id)


EDIT_LIVE = {"paymentStatus": "not_paid", "isPaid": False, "collectionMethod": "driver", "receiptId": "D",
             "linkedDeliveryReceiptId": "D", "dueAllocations": [], "dueAmountToUseUSD": 0, "dueAmountToUseLYD": 50,
             "editHistory": [{"editedAt": "x", "editedBy": "Admin", "changes": []}], "editCount": 1}
EDIT_BACK_ON_D = {**EDIT_LIVE, "exchangeRate": 5.0}
EDIT_WONT_PAY = {**EDIT_LIVE, "paymentStatus": "wont_pay", "linkedDeliveryReceiptId": "", "receiptId": "", "exchangeRate": 5.2}
EDIT_SHADOW = {"dueAllocations": [{"receiptId": "D", "amountUSD": 10}], "dueAmountToUseUSD": 10}
EDIT_SHADOW_L = {"dueAllocations": [{"receiptId": "L", "amountUSD": 10}], "dueAmountToUseUSD": 10}
# [label, stored row, row the derive saved, expected: "refuse" | "keep" | (release reason, the audit's receiptId,
# its targetReceiptId)]. receiptId is what the stored row named; targetReceiptId, for not_carried_back only, is the
# receipt the edit links the ad to (r3 P1: it never carried the figure). The client twin (planLocalOldLydEdit,
# scripts/bughunt/unpriced-lyd-debt.test.js) runs the same table.
EDIT_TABLE = [
    ("live debt kept Not Paid", EDIT_LIVE, {**EDIT_LIVE, "title": "x"}, "refuse"),
    ("live debt priced by the derive", EDIT_LIVE, EDIT_BACK_ON_D, "refuse"),
    ("live debt marked Paid", EDIT_LIVE, {**EDIT_LIVE, "paymentStatus": "paid", "isPaid": True, "linkedDeliveryReceiptId": ""}, ("marked_paid", "D", None)),
    ("live debt marked Won't Pay", EDIT_LIVE, {**EDIT_LIVE, "paymentStatus": "wont_pay", "linkedDeliveryReceiptId": ""}, ("marked_wont_pay", "D", None)),
    ("Won't Pay leftover back on D", EDIT_WONT_PAY, EDIT_BACK_ON_D, ("not_carried_back", "", "D")),
    ("Won't Pay leftover back as an unpriced debt", EDIT_WONT_PAY, {**EDIT_BACK_ON_D, "exchangeRate": 1}, ("not_carried_back", "", "D")),
    ("Paid leftover, rate missing", {**EDIT_WONT_PAY, "paymentStatus": "paid", "isPaid": True, "exchangeRate": None}, EDIT_BACK_ON_D, ("not_carried_back", "", "D")),
    ("Paid leftover naming its paid receipt", {**EDIT_WONT_PAY, "paymentStatus": "paid", "isPaid": True, "receiptId": "P", "exchangeRate": None}, EDIT_BACK_ON_D, ("not_carried_back", "P", "D")),
    ("Paid leftover still linking D, rate 1", {**EDIT_LIVE, "paymentStatus": "paid", "isPaid": True, "exchangeRate": 1}, EDIT_BACK_ON_D, ("not_carried_back", "D", "D")),
    ("detached In-Shop", {**EDIT_LIVE, "collectionMethod": "in_shop", "receiptId": "", "linkedDeliveryReceiptId": ""}, EDIT_BACK_ON_D, ("not_carried_back", "", "D")),
    ("shadowed by due rows, priced", {**EDIT_BACK_ON_D, **EDIT_SHADOW}, EDIT_BACK_ON_D, ("not_carried_back", "D", "D")),
    ("shadowed by due rows, unpriced", {**EDIT_LIVE, **EDIT_SHADOW}, EDIT_BACK_ON_D, ("not_carried_back", "D", "D")),
    ("shadowed by a $0 due row", {**EDIT_BACK_ON_D, "dueAllocations": [{"receiptId": "D", "amountUSD": 0}]}, EDIT_BACK_ON_D, ("not_carried_back", "D", "D")),
    ("Driver figure shadowed by due rows on L, moved to D", {**EDIT_BACK_ON_D, "receiptId": "L", "linkedDeliveryReceiptId": "L", **EDIT_SHADOW_L}, EDIT_BACK_ON_D, ("not_carried_back", "L", "D")),
    ("In-Shop figure shadowed by due rows on L, moved to Driver on D", {**EDIT_LIVE, "collectionMethod": "in_shop", "receiptId": "L", "linkedDeliveryReceiptId": "", **EDIT_SHADOW_L}, EDIT_BACK_ON_D, ("not_carried_back", "L", "D")),
    ("Won't Pay title edit", EDIT_WONT_PAY, {**EDIT_WONT_PAY, "title": "x"}, "keep"),
    ("typed rows still shadow it", EDIT_WONT_PAY, {**EDIT_BACK_ON_D, **EDIT_SHADOW}, "keep"),
    ("counted before and after (pre-existing pricing)", EDIT_BACK_ON_D, {**EDIT_BACK_ON_D, "exchangeRate": 4}, "keep"),
    ("counted before, Won't Pay now", EDIT_BACK_ON_D, {**EDIT_BACK_ON_D, "paymentStatus": "wont_pay", "linkedDeliveryReceiptId": ""}, "keep"),
    ("no figure", {**EDIT_WONT_PAY, "dueAmountToUseLYD": 0}, {**EDIT_BACK_ON_D, "dueAmountToUseLYD": 0}, "keep"),
    ("junk LYD", {**EDIT_WONT_PAY, "dueAmountToUseLYD": "abc"}, {**EDIT_BACK_ON_D, "dueAmountToUseLYD": "abc"}, "keep"),
    ("negative LYD", {**EDIT_WONT_PAY, "dueAmountToUseLYD": -5}, {**EDIT_BACK_ON_D, "dueAmountToUseLYD": -5}, "keep"),
    ("junk USD mirror", {**EDIT_WONT_PAY, "dueAmountToUseUSD": "x"}, {**EDIT_BACK_ON_D, "dueAmountToUseUSD": "x"}, "keep"),
    ("create", None, EDIT_BACK_ON_D, "keep"),
]


def _settle_edit(existing, saved):
    module = importlib.import_module("server.legacy_lyd_debt")
    settle = getattr(module, "settle_lyd_figure_after_edit", None)
    assert settle is not None, "legacy_lyd_debt has no backstop for the row an ordinary edit saves"
    audits = []
    saved = json_loads(json_dumps(saved))
    settle(existing, saved, actor={"id": "u1", "name": "Office"}, ad_id="ad1", audit=lambda *a, **k: audits.append(a))
    return saved, audits


@pytest.mark.parametrize("label,existing,saved,expected", EDIT_TABLE, ids=[row[0] for row in EDIT_TABLE])
def test_r2_the_edit_backstop_on_the_derived_row(label, existing, saved, expected):
    """The rule on plain rows: refuse a live unpriced debt kept Not Paid; clear it when marked Paid or Won't Pay;
    clear any figure no reader counted that the derived row would count or guard; leave every other figure alone."""
    if expected == "refuse":
        with pytest.raises(HTTPException) as refused:
            _settle_edit(existing, saved)
        assert refused.value.status_code == 409 and refused.value.detail == R1
        return
    after, audits = _settle_edit(existing, saved)
    if expected == "keep":
        assert after == json_loads(json_dumps(saved)) and audits == []
        return
    reason, receipt_id, target_receipt_id = expected
    assert after["dueAmountToUseLYD"] == 0
    assert after["editHistory"][-1]["changes"] == [{"field": "Old LYD Debt", "from": "50.00 LYD", "to": "0.00 LYD"}]
    assert after["editHistory"][-1]["editedBy"] == "Office" and after["editCount"] == len(after["editHistory"])
    assert [(a[:5], a[5]["releaseReason"], a[5]["receiptId"], a[5].get("targetReceiptId"), a[5]["trigger"]) for a in audits] == [
        (("u1", "legacyLydDebt", "ads", "ad1", "Released an old LYD ad debt"), reason, receipt_id, target_receipt_id, "edit")]


# ---------------------------------------------------------------- 16c. review round 3: the confirmed split, the trail

def test_r3_a_commit_saves_the_company_share_its_confirm_showed_or_refuses(actors):
    """r3 P3: the confirm says "$10 of it was already covered by the company", but the commit checked only the
    record. Two old debts on one receipt with $10 of unassigned coverage: both quotes show the $10 as company money;
    the first save takes it, and the second save charged the customer the $10 its confirm called company money."""
    customer_id = _customer(actors, "r3split")
    receipt_id = _office_receipt(actors, "r3split_r", customer_id)
    first = _done_ad(actors, "r3split_a1", customer_id, receipt_id)
    second = _done_ad(actors, "r3split_a2", customer_id, receipt_id)
    assert _cover_receipt(actors, receipt_id, 1000).json()["coverage"]["data"]["unassignedAmountMinorUSD"] == 1000

    def confirm(ad_id: str) -> dict:
        quote = _lyd(actors, ad_id, exchangeRate=5).json()["quote"]
        assert (quote["recordMinorUSD"], quote["companyMinorUSD"], quote["recordedAs"]) == (1000, 1000, "due"), quote
        return {"expected": _row("ads", ad_id)["last_modified"], "exchangeRate": 5, "expectedRecordMinorUSD": 1000,
                "expectedCompanyMinorUSD": 1000}

    confirmed = {ad_id: confirm(ad_id) for ad_id in (first, second)}  # two quotes, then two commits
    key = _key()
    saved = _lyd(actors, first, mode="commit", idempotencyKey=key, **confirmed[first])
    assert saved.status_code == 200, saved.text
    assert saved.json()["quote"]["companyMinorUSD"] == 1000 and _funding(first)["company"] == [1000]
    before = _row("ads", second)
    stale = _lyd(actors, second, mode="commit", idempotencyKey=_key(), **confirmed[second])
    assert stale.status_code == 409, stale.text  # before: 200, the $10 its confirm called company money was the customer's due
    assert stale.json()["detail"] == R4
    _assert_unpriced_record_untouched(before, second)
    # The confirmed share is part of the request: the same key with another share is another request.
    assert _lyd(actors, first, mode="commit", idempotencyKey=key, **confirmed[first]).json()["replayed"] is True
    reused = _lyd(actors, first, mode="commit", idempotencyKey=key, **{**confirmed[first], "expectedCompanyMinorUSD": 0})
    assert reused.status_code == 409 and reused.json()["detail"] == "Idempotency key was already used", reused.text
    # Quoted again, the confirm shows the split as it now stands, and that is what the save keeps.
    requoted = _resolve(actors, second, 5)["quote"]
    assert (requoted["recordMinorUSD"], requoted["companyMinorUSD"]) == (1000, 0)
    assert _funding(second)["due"] == [1000] and _funding(second)["company"] == []
    assert len(_ledger_rows(first, "assign")) == 1 and _ledger_rows(second, "assign") == []

    # A commit that names no company share confirms none, so it cannot save one either.
    receipt3_id = _office_receipt(actors, "r3split_r3", customer_id)
    third = _done_ad(actors, "r3split_a3", customer_id, receipt3_id)
    assert _cover_receipt(actors, receipt3_id, 1000).json()["coverage"]["data"]["unassignedAmountMinorUSD"] == 1000
    named = confirm(third)
    before = _row("ads", third)
    unnamed = _lyd(actors, third, mode="commit", idempotencyKey=_key(), **{**named, "expectedCompanyMinorUSD": None})
    assert unnamed.status_code == 409 and unnamed.json()["detail"] == R4, unnamed.text
    _assert_unpriced_record_untouched(before, third)
    assert _lyd(actors, third, mode="commit", idempotencyKey=_key(), **named).status_code == 200
    assert _funding(third)["company"] == [1000]


CAUSE_CLOSED = "Receipt canceled or lost"
CAUSE_PAID = "Receipt paid; a stop had already kept this debt in dollars"
CAUSE_COVERED = "Covered by the company; a stop had already kept this debt in dollars"


def _figure_trail(ad_id: str) -> list[list[dict]]:
    """The changes of every edit-history entry that names the old dinar figure."""
    return [entry.get("changes") for entry in _data("ads", ad_id).get("editHistory") or []
            if any(change.get("field") == "Old LYD Debt" for change in entry.get("changes") or [])]


def _cleared_by(cause: str, lyd: str = "50.00") -> list[dict]:
    return [{"field": "Old LYD Debt", "from": f"{lyd} LYD", "to": "0.00 LYD"},
            {"field": "Old LYD Debt Release Reason", "from": "—", "to": cause}]


def test_r3_a_receipt_cancel_keeps_the_figure_in_the_history_and_the_audit_log(actors):
    """r3 P4: the cancel cleared the figure (or a refund's stash of it) with no trace, though the compatibility doc
    says it stays in the ad's history and the audit log. The route's own receipt_closed release always kept both."""
    customer_id = _customer(actors, "r3cancel")
    receipt_id = _office_receipt(actors, "r3cancel_r", customer_id)
    ad_id = _legacy_ad(actors, "r3cancel_ad", customer_id, receipt_id, editHistory=[], editCount=0)
    stashed = _legacy_ad(actors, "r3cancel_stash", customer_id, receipt_id)
    assert _mutate(actors, stashed, {"refundType": "Full", "refundStatus": "Refunded"}).json()["ad"]["data"][STASH] == 50
    twin = _twin(actors, "r3cancel_twin", customer_id, receipt_id)
    priced = _legacy_ad(actors, "r3cancel_priced", customer_id, receipt_id, 5)  # the control: money the readers counted
    canceled = _patch(actors, "receipts", receipt_id, {"status": "Canceled"})
    assert canceled.status_code == 200, canceled.text
    for cleared in (ad_id, stashed, twin):
        data = _data("ads", cleared)
        assert data["dueAmountToUseLYD"] == 0 and STASH not in data, data
        assert _figure_trail(cleared) == [_cleared_by(CAUSE_CLOSED)], data.get("editHistory")  # before: [] (no trace)
        assert data["editHistory"][-1]["editedBy"] == actors["admin"]["name"] and data["editCount"] == len(data["editHistory"])
        audits = _audits(cleared)
        assert len(audits) == 1 and audits[0]["user_id"] == actors["admin"]["id"], audits
        assert audits[0]["message"] == "Released an old LYD ad debt"
        meta = audits[0]["metadata"]
        assert (meta["action"], meta["trigger"], meta["releaseReason"], meta["lydMinor"], meta["receiptId"]) == (
            "release", "receiptCancel", "receipt_closed", 5000, receipt_id), meta
    # A priced mirror went with its receipt as before, like a due row: it was never this figure.
    assert _data("ads", priced)["dueAmountToUseLYD"] == 0 and _figure_trail(priced) == [] and _audits(priced) == []

    delivery = _d_receipt(actors, "r3cancel_d", customer_id)
    driver_ad = _legacy_ad(actors, "r3cancel_driver", customer_id, delivery, driver=True, arrays=True)
    dropped = _patch(actors, "receipts", delivery, {"deliveryStatus": "Canceled", "deliveryCancelReason": "customer away"})
    assert dropped.status_code == 200, dropped.text
    assert _figure_trail(driver_ad) == [_cleared_by(CAUSE_CLOSED)]
    assert [audit["metadata"]["trigger"] for audit in _audits(driver_ad)] == ["receiptCancel"]


def test_r3_a_settle_completion_or_coverage_that_drops_a_twin_keeps_it_in_the_history(actors):
    """r3 P4: the twin drops (settle, delivery completion, receipt coverage) zeroed the figure silently. Whichever line
    cleared it (the drop, or the settle's own Paid flip of an ad stopped at $0), the history now keeps it. A twin is no
    debt the write released (its dollars sit in the stop baseline), so there is no audit row."""
    customer_id = _customer(actors, "r3twin")
    receipt_id = _office_receipt(actors, "r3twin_r", customer_id)
    twin = _twin(actors, "r3twin_ad", customer_id, receipt_id)
    at_zero = _legacy_ad(actors, "r3twin_zero", customer_id, receipt_id, arrays=True, status="Stopped", spentUSD=0,
                         stoppedAt="2026-06-01T09:00:00Z",
                         stopAllocationBaseline={"receipt": [], "due": [], "merged": [], "dueLegacy": 10,
                                                 "dueLegacyReceiptId": receipt_id, "paymentStatus": "not_paid"})
    assert _settle(actors, receipt_id).status_code == 200
    assert _data("ads", at_zero)["paymentStatus"] == "paid"  # the Paid flip, not the twin drop, cleared this one
    for ad_id in (twin, at_zero):
        data = _data("ads", ad_id)
        assert data["dueAmountToUseLYD"] == 0
        assert _figure_trail(ad_id) == [_cleared_by(CAUSE_PAID)], data.get("editHistory")  # before: [] (no trace)
        assert data["editHistory"][-1]["editedBy"] == "System" and data["editCount"] == len(data["editHistory"])
        assert _audits(ad_id) == []

    delivery = _d_receipt(actors, "r3twin_d", customer_id)
    driver_twin = _twin(actors, "r3twin_dad", customer_id, delivery, driver=True)
    assert _cover_receipt(actors, delivery, 1000).status_code == 200
    assert _data("ads", driver_twin)["dueAmountToUseLYD"] == 0
    assert _figure_trail(driver_twin) == [_cleared_by(CAUSE_COVERED)]  # before: [] (no trace)

    taken = _d_receipt(actors, "r3twin_d0", customer_id)
    _d_holder(actors, "r3twin_h0", customer_id, taken)  # every collected dollar goes to this ad's due row
    unpaid_twin = _twin(actors, "r3twin_dad0", customer_id, taken, driver=True)
    _accept(actors, taken)
    done = _complete(actors, taken, 300)
    assert done.status_code == 200 and done.json()["data"]["status"] == "Paid", done.text
    assert _data("ads", unpaid_twin)["dueAmountToUseLYD"] == 0
    assert _figure_trail(unpaid_twin) == [_cleared_by(CAUSE_PAID)]  # before: [] (no trace)
    # A figure that is no twin keeps its record through an In-Shop settle, which never converts an unpriced
    # In-Shop mirror. (A Driver completion books such an ad's unfunded spend from the collected cash instead: A1.)
    live = _legacy_ad(actors, "r3twin_live", customer_id, _office_receipt(actors, "r3twin_r2", customer_id))
    assert _settle(actors, _data("ads", live)["receiptId"]).status_code == 200
    assert _data("ads", live)["dueAmountToUseLYD"] == 50 and _figure_trail(live) == []


# ---------------------------------------------------------------- 17. PostgreSQL races (run by CI's PostgreSQL job)
# Not tests of this module: server/test_postgres_financial_review.py runs each scenario as
# "legacy_lyd_debt_<name>" in its own child process, after binding the engine to a disposable
# schema and before importing this module, so nothing here ever reaches the job's DATABASE_URL.

PG_SCENARIOS = ("commit_vs_stop", "commit_vs_settle", "commit_vs_cancel", "commit_vs_unsettle", "commit_vs_coverage",
                "period_lock")


def _pg_race(first, second):
    from concurrent.futures import ThreadPoolExecutor
    from threading import Barrier

    barrier = Barrier(2)

    def run(call):
        local = TestClient(main.app, headers={"Origin": "http://testserver"}, raise_server_exceptions=False)
        try:
            barrier.wait(timeout=10)
            response = call(local)
            return response.status_code, response.json() if response.content else {}
        finally:
            local.close()

    with ThreadPoolExecutor(max_workers=2) as pool:
        futures = [pool.submit(run, first), pool.submit(run, second)]
        return [future.result(timeout=60) for future in futures]


def postgres_race_scenario(scenario: str) -> None:
    """One race against real PostgreSQL row locks (three rounds), on the engine the caller bound.

    commit_vs_stop / _settle / _cancel / _unsettle / _coverage race a commit of the same ad's
    old debt with that writer (coverage: of its receipt, in full, so either order must end
    with the same $10 company row); period_lock holds a month close's exclusive period lock
    while the commit runs (A8: it must answer 409 on its own connection, never write into
    the month).
    """
    from server.db import get_engine

    if scenario not in PG_SCENARIOS:
        raise ValueError(f"Unknown old LYD debt PostgreSQL scenario: {scenario}")
    assert get_engine().dialect.name == "postgresql"
    init_db()
    actors = _make_actors()
    cookies = actors["admin"]["cookies"]
    for attempt in range(3):
        slug = f"pg_{scenario}_{attempt}"
        customer_id = _customer(actors, slug)
        receipt_id = _office_receipt(actors, f"{slug}_r", customer_id)
        paid_id = _paid_receipt(actors, f"{slug}_p", customer_id, 50) if scenario == "commit_vs_unsettle" else None
        extra = {"arrays": True, "receiptAllocations": [{"receiptId": paid_id, "amountUSD": 50}]} if paid_id else {}
        if scenario == "period_lock":
            extra["startDate"] = f"{CLOSED_MONTH}-08"
        ad_id = _legacy_ad(actors, f"{slug}_ad", customer_id, receipt_id, **extra)
        version = _row("ads", ad_id)["last_modified"]
        record = 1000
        commit_body = {"mode": "commit", "expectedLastModified": version, "exchangeRate": 5,
                       "expectedRecordMinorUSD": record, "expectedCompanyMinorUSD": 0, "idempotencyKey": _key("pg-commit")}

        def commit(local):
            return local.post(f"/api/ads/{ad_id}/legacy-lyd-debt?include_media=false", json=commit_body, cookies=cookies)

        if scenario == "period_lock":
            # A month close in progress holds the period lock exclusively: the commit must take the
            # shared lock on its OWN connection (A8), so it answers 409 instead of writing into the month.
            from server.operations import _lock_financial_period

            with get_engine().begin() as closer:
                _lock_financial_period(closer, CLOSED_MONTH, exclusive=True)
                blocked = commit(client)
            assert blocked.status_code == 409, blocked.text
            assert "is being closed or unlocked" in blocked.json()["detail"], blocked.text
            assert _data("ads", ad_id)["dueAmountToUseLYD"] == 50
            done = commit(client)
            assert done.status_code == 200, done.text
            continue
        if scenario == "commit_vs_stop":
            other = {"spentMinorUSD": 3000, "customerInformed": True, "idempotencyKey": _key("pg-stop"),
                     "expectedLastModified": version}
            results = _pg_race(commit, lambda local: local.post(f"/api/ads/{ad_id}/stop", json=other, cookies=cookies))
            assert results[0][0] == 200, results
            assert results[1][0] == 409 and results[1][1]["detail"] in {R1, "Conflict: ad has changed"}, results
            data = _data("ads", ad_id)
            assert data["dueAllocations"] == [{"receiptId": receipt_id, "amountUSD": 10.0}] and data["dueAmountToUseLYD"] == 0
        elif scenario == "commit_vs_settle":
            other = {"expectedLastModified": _row("receipts", receipt_id)["last_modified"], "idempotencyKey": _key("pg-settle"),
                     "data": {}}
            results = _pg_race(commit, lambda local: local.post(f"/api/receipts/{receipt_id}/settle", json=other, cookies=cookies))
            assert [status for status, _ in results] == [200, 200], results
            data = _data("ads", ad_id)
            # Either order ends where the priced control ends: $10 paid from the settled receipt.
            assert data["receiptAllocations"] == [{"receiptId": receipt_id, "amountUSD": 10.0}], data
            assert data["dueAllocations"] == [] and data["dueAmountToUseLYD"] == 0
        elif scenario == "commit_vs_cancel":
            results = _pg_race(commit, lambda local: local.patch(f"/api/collections/receipts/{receipt_id}",
                                                                 json={"data": {"status": "Canceled"}}, cookies=cookies))
            assert results[1][0] == 200, results
            assert results[0][0] in {200, 409}, results
            data = _data("ads", ad_id)
            assert data["dueAllocations"] == [] and data["dueAmountToUseLYD"] == 0 and data["receiptId"] == ""
        elif scenario == "commit_vs_coverage":
            other = {"amountMinorUSD": 10000, "idempotencyKey": _key("pg-cover"), "reason": "u1#3 PostgreSQL race",
                     "expectedLastModified": _row("receipts", receipt_id)["last_modified"]}
            results = _pg_race(commit, lambda local: local.post(f"/api/receipts/{receipt_id}/company-coverages",
                                                                json=other, cookies=cookies))
            assert results[1][0] == 200, results
            if results[0][0] == 409:
                # Coverage first: the price would land the unassigned $10, a company share the confirm (quoted before
                # the coverage) never showed, so the commit refuses (r3 P3) and the dialog quotes again.
                assert results[0][1]["detail"] == R4, results
                assert _data("ads", ad_id)["dueAmountToUseLYD"] == 50
                landed = _resolve(actors, ad_id, 5)["quote"]["companyMinorUSD"]
            else:
                assert results[0][0] == 200, results
                landed = results[0][1]["quote"]["companyMinorUSD"]
            data = _data("ads", ad_id)
            # Coverage first: the second price lands the unassigned $10. Price first: the coverage moves the due row.
            assert data["companyFundingAllocations"] == [{"receiptId": receipt_id, "amountUSD": 10.0}], data
            assert data["dueAllocations"] == [] and data["dueAmountToUseLYD"] == 0
            assert _data("receipts", receipt_id)["companyCoveredUSD"] == 100
            assert landed in {0, 1000} and len(_ledger_rows(ad_id, "assign")) == (1 if landed else 0), results
        elif scenario == "commit_vs_unsettle":
            other = {"expectedLastModified": _row("receipts", paid_id)["last_modified"], "idempotencyKey": _key("pg-unsettle"),
                     "data": _shop_edit(50)}
            results = _pg_race(commit, lambda local: local.post(f"/api/receipts/{paid_id}/unsettle", json=other, cookies=cookies))
            assert results[0][0] == 200, results
            assert results[1][0] == 409 and OWES_ANOTHER in results[1][1]["detail"], results
            data = _data("ads", ad_id)
            assert data["dueAllocations"] == [{"receiptId": receipt_id, "amountUSD": 10.0}]
            assert data["receiptAllocations"] == [{"receiptId": paid_id, "amountUSD": 50.0}]
            assert _data("receipts", paid_id)["status"] == "Paid"
