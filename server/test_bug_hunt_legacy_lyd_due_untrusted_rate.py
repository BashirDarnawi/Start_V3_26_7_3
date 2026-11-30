"""Old ads whose debt lives only in an LYD mirror with no rate the server trusts.

Before the allocation arrays, a Not Paid ad could keep its promise on a
receipt only in the scalar ``dueAmountToUseLYD`` mirror (In-Shop rows name the
receipt in ``receiptId``, driver rows in ``linkedDeliveryReceiptId``). Round 12
taught the canonical due reader, ``_financial_ad_due_usage``, to convert that
mirror only at a TRUSTED ad rate: a missing rate, the ``1`` the ad writer stores
for an unset rate and the ``0.001`` clamp of a blank rate say nothing about the
real price, so every capacity reader counts such a mirror as $0.

Three write paths kept their own copy of the conversion and divided by
``_financial_rate``, which turns a missing rate into 1 and accepts both
sentinels:

* the refund's legacy due fold (``_financial_apply_refund``);
* the settle planner's In-Shop fallback
  (``_financial_reclassify_ad_for_paid_receipt``);
* the settle cascade's discovery (``_financial_prepare_paid_receipt_ad_updates``).

So a refund wrote 50 LYD as a $45/$50 due row the readers had never counted
(or answered 409 at 0.001, and whenever the LYD figure exceeded the ad's
dollars), and settling the receipt booked 50 LYD as $50 of paid funding (or
answered 409, so the receipt could never be settled). An unpriced mirror is
never converted now. A refund that releases the ad's whole spend clears it
(nothing of the debt is left, whatever the rate was) and keeps the exact figure
in ``refundDueLegacyLYD`` so an undo puts it back; a Partial refund keeps it as
stored, because the debt that remains cannot be priced. A trusted rate keeps
converting exactly as before. The legacy ads are inserted raw, as
docs/DATA_COMPATIBILITY.md asks for old-format fixtures.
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

from server import financial_core
from server import main as main_module
from server.db import db_conn, init_db, json_dumps, now_ms
from server.main import app
from server.security import PBKDF2_ITERATIONS_DEFAULT, hash_password, new_id


client = TestClient(app, headers={"Origin": "http://testserver"})
TAG = secrets.token_hex(3)
ADMIN_EMAIL = f"legacy-lyd-rate-admin-{TAG}@tests.albayanhub.com"
ADMIN_PASSWORD = "LegacyLydRate123!Secure"
STASH = "refundDueLegacyLYD"
UNIT_ACTOR = {"id": "lydr_unit_actor"}

# A missing key, the 1.0 the ad writer stores for an unset rate, and the 0.001
# clamp validate_exchange_rate writes for a blank or zero rate.
UNTRUSTED_RATES = [
    pytest.param("missing", id="rate-missing"),
    pytest.param(1, id="rate-1"),
    pytest.param(0.001, id="rate-0.001"),
]
_SLUG = {"missing": "missing", "": "blank", 1: "one", 0.001: "sentinel"}


def _ensure_admin() -> str:
    pw = hash_password(ADMIN_PASSWORD, iterations=PBKDF2_ITERATIONS_DEFAULT)
    now = now_ms()
    with db_conn() as conn:
        row = conn.execute(
            text("SELECT id FROM users WHERE lower(email)=lower(:email) LIMIT 1"),
            {"email": ADMIN_EMAIL},
        ).mappings().first()
        if row:
            return str(row["id"])
        uid = new_id("user")
        conn.execute(
            text(
                "INSERT INTO users (id,name,email,role,permissions_json,password_hash,password_salt,"
                "password_algo,password_iterations,deleted,created_at,created_by,last_modified) "
                "VALUES (:id,'Legacy LYD Admin',:email,'Admin',:perms,:hash,:salt,:algo,:iterations,"
                "false,:now,NULL,:now)"
            ),
            {
                "id": uid,
                "email": ADMIN_EMAIL,
                "perms": json_dumps({}),
                "hash": pw.hash_hex,
                "salt": pw.salt_hex,
                "algo": pw.algo,
                "iterations": pw.iterations,
                "now": now,
            },
        )
        return uid


@pytest.fixture(scope="module")
def admin():
    init_db()
    admin_id = _ensure_admin()
    response = client.post(
        "/api/auth/login", json={"email": ADMIN_EMAIL, "password": ADMIN_PASSWORD}
    )
    assert response.status_code == 200, response.text
    cookies = {"albayan_session": response.cookies.get("albayan_session")}
    client.cookies.clear()
    return {"id": admin_id, "cookies": cookies}


def _phone(customer_id: str) -> str:
    suffix = int.from_bytes(
        hashlib.sha256(customer_id.encode("utf-8")).digest()[:8], "big"
    ) % 100_000_000
    return f"09{suffix:08d}"


def _create(collection: str, entity_id: str, data: dict, admin) -> dict:
    response = client.post(
        f"/api/collections/{collection}",
        json={"id": entity_id, "data": data},
        cookies=admin["cookies"],
    )
    assert response.status_code == 200, response.text
    return response.json()


def _entity(collection: str, entity_id: str, admin) -> dict:
    response = client.get(f"/api/collections/{collection}/{entity_id}", cookies=admin["cookies"])
    assert response.status_code == 200, response.text
    return response.json()


def _office_receipt(receipt_id: str, customer_id: str, amount_usd: float, rate: float, admin) -> dict:
    return _create(
        "receipts",
        receipt_id,
        {
            "recordType": "receipt",
            "customerId": customer_id,
            "amountUSD": amount_usd,
            "amountLocal": round(amount_usd * rate, 2),
            "exchangeRate": rate,
            "status": "Not Paid",
            "isPaid": False,
            "deliveryStatus": "Office",
            "statusDetail": {"notPaidCollection": "office"},
        },
        admin,
    )


def _insert_raw(collection: str, entity_id: str, data: dict, admin) -> int:
    """Store a row exactly as an old client left it: no writer, no derivation."""
    stamp = now_ms()
    with db_conn() as conn:
        conn.execute(
            text(
                "INSERT INTO entities (type,id,data_json,deleted,created_at,created_by,last_modified) "
                "VALUES (:type,:id,:data,false,:now,:owner,:now)"
            ),
            {
                "type": collection,
                "id": entity_id,
                "data": json_dumps({"id": entity_id, "createdBy": admin["id"], **data}),
                "now": stamp,
                "owner": admin["id"],
            },
        )
    return stamp


def _legacy_ad_data(customer_id: str, receipt_id: str, rate, *, lyd=50, amount=60, driver=False) -> dict:
    """A pre-allocation Not Paid ad: no allocation arrays, its debt ONLY in the
    LYD mirror. ``rate`` "missing" leaves the exchangeRate key out entirely."""
    data = {
        "title": "Legacy LYD-only debt",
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
    return data


def _legacy_shop_ad(prefix: str, rate, admin, *, lyd=50, amount=60, receipt_usd=100, receipt_rate=5):
    """Customer + unpaid office receipt (modern) + the raw legacy In-Shop ad."""
    customer_id, receipt_id, ad_id = f"{prefix}_{TAG}_c", f"{prefix}_{TAG}_r", f"{prefix}_{TAG}_ad"
    _create("customers", customer_id, {"name": customer_id, "phones": [_phone(customer_id)]}, admin)
    _office_receipt(receipt_id, customer_id, receipt_usd, receipt_rate, admin)
    modified = _insert_raw(
        "ads", ad_id, _legacy_ad_data(customer_id, receipt_id, rate, lyd=lyd, amount=amount), admin
    )
    return receipt_id, ad_id, modified


def _refund(ad_id: str, expected: int, data: dict, key: str, admin):
    return client.post(
        "/api/ads/mutate",
        json={
            "action": "update",
            "adId": ad_id,
            "idempotencyKey": key,
            "expectedLastModified": expected,
            "data": data,
        },
        cookies=admin["cookies"],
    )


def _settle(receipt_id: str, key: str, admin):
    receipt = _entity("receipts", receipt_id, admin)
    return client.post(
        f"/api/receipts/{receipt_id}/settle",
        json={"expectedLastModified": receipt["lastModified"], "idempotencyKey": key},
        cookies=admin["cookies"],
    )


def _apply_refund(existing: dict, refund_type: str, amount=None, status="Refunded") -> dict:
    requested = {"refundType": refund_type}
    if refund_type != "None":
        requested["refundStatus"] = status
    if amount is not None:
        requested["refundAmount"] = amount
    return main_module._financial_apply_refund(UNIT_ACTOR, requested, dict(existing))


def _assert_unpriced_mirror_kept(data: dict, receipt_id: str, *, lyd=50) -> None:
    """No guessed dollars anywhere, and the old LYD record still in place."""
    assert data["dueAllocations"] == []
    assert data["dueAmountToUseUSD"] == 0
    assert data["dueAmountToUseLYD"] == lyd
    assert STASH not in data
    assert data["receiptId"] == receipt_id
    assert data.get("customerDueUSD", 0) == 0
    assert financial_core._financial_ad_due_usage(data, receipt_id) == 0


def _assert_unpriced_mirror_released(data: dict, receipt_id: str, *, lyd=50) -> None:
    """A refund of everything: no debt left on the ad, the exact LYD figure kept for undo."""
    assert data["dueAllocations"] == []
    assert data["refundDueBaseline"] == []
    assert data["dueAmountToUseUSD"] == 0
    assert data["dueAmountToUseLYD"] == 0
    assert data[STASH] == lyd
    assert data["receiptId"] == receipt_id
    assert data.get("customerDueUSD", 0) == 0
    assert financial_core._financial_ad_due_usage(data, receipt_id) == 0


@pytest.mark.parametrize("rate", UNTRUSTED_RATES)
def test_refund_never_turns_an_unpriced_lyd_due_mirror_into_receipt_debt(admin, rate):
    """A $5 refund folded 50 LYD at rate 1 into a $45 due row the readers never counted (409 at 0.001)."""
    prefix = f"lydr_refund_{_SLUG[rate]}"
    receipt_id, ad_id, modified = _legacy_shop_ad(prefix, rate, admin)
    before = _entity("ads", ad_id, admin)["data"]
    # The capacity readers refuse to price this mirror: it commits $0 on R.
    assert financial_core._financial_ad_due_usage(before, receipt_id) == 0

    refunded = _refund(
        ad_id,
        modified,
        {"refundType": "Partial", "refundAmount": 5, "refundStatus": "Refunded"},
        f"{prefix}-{TAG}-partial",
        admin,
    )
    assert refunded.status_code == 200, refunded.text
    data = refunded.json()["ad"]["data"]
    assert data["refundType"] == "Partial"
    assert data["refundAmount"] == 5
    assert data["spentUSD"] == 55
    assert data["status"] == "Canceled"
    # Nothing was folded, so there is no baseline an undo could resurrect either.
    assert data["refundDueBaseline"] == []
    assert data["receiptAllocations"] == []
    # The $55 still owed cannot be priced, so the debt's only record stays as stored.
    _assert_unpriced_mirror_kept(data, receipt_id)

    undone = _refund(
        ad_id,
        refunded.json()["ad"]["lastModified"],
        {"refundType": "None"},
        f"{prefix}-{TAG}-undo",
        admin,
    )
    assert undone.status_code == 200, undone.text
    undone_data = undone.json()["ad"]["data"]
    assert undone_data["refundType"] == "None"
    assert undone_data["status"] == "Active"
    assert undone_data.get("exchangeRate") == before.get("exchangeRate")
    _assert_unpriced_mirror_kept(undone_data, receipt_id)


@pytest.mark.parametrize("rate", UNTRUSTED_RATES)
def test_full_refund_releases_an_unpriced_lyd_mirror_and_undo_restores_it(admin, rate):
    """A Full refund folded 50 LYD as a $50 baseline at rate 1 (409 at 0.001); keeping the mirror instead left a phantom debt."""
    prefix = f"lydr_fullr_{_SLUG[rate]}"
    receipt_id, ad_id, modified = _legacy_shop_ad(prefix, rate, admin)

    refunded = _refund(
        ad_id,
        modified,
        {"refundType": "Full", "refundStatus": "Refunded"},
        f"{prefix}-{TAG}-full",
        admin,
    )
    assert refunded.status_code == 200, refunded.text
    data = refunded.json()["ad"]["data"]
    assert data["refundType"] == "Full"
    assert data["refundAmount"] == 60
    assert data["spentUSD"] == 0
    assert data["status"] == "Canceled"
    assert data["receiptAllocations"] == []
    # The ad keeps no spend, so none of its debt is left whatever the rate was:
    # a mirror kept here was charged to R by the client's receipt readers forever.
    _assert_unpriced_mirror_released(data, receipt_id)

    undone = _refund(
        ad_id,
        refunded.json()["ad"]["lastModified"],
        {"refundType": "None"},
        f"{prefix}-{TAG}-undo",
        admin,
    )
    assert undone.status_code == 200, undone.text
    undone_data = undone.json()["ad"]["data"]
    assert undone_data["refundType"] == "None"
    assert undone_data["status"] == "Active"
    assert undone_data["refundDueBaseline"] is None
    # Undo is lossless: the exact LYD record comes back, still unpriced.
    _assert_unpriced_mirror_kept(undone_data, receipt_id)
    stored = _entity("ads", ad_id, admin)["data"]
    assert stored["dueAmountToUseLYD"] == 50
    assert STASH not in stored


@pytest.mark.parametrize("rate", UNTRUSTED_RATES)
def test_refund_none_save_leaves_an_unpriced_lyd_due_mirror_as_stored(admin, rate):
    """Saving the refund dialog on "None" wrote 50 LYD as a $50 due row at rate 1 (409 at 0.001)."""
    prefix = f"lydr_none_{_SLUG[rate]}"
    receipt_id, ad_id, modified = _legacy_shop_ad(prefix, rate, admin)

    saved = _refund(ad_id, modified, {"refundType": "None"}, f"{prefix}-{TAG}-none", admin)
    assert saved.status_code == 200, saved.text
    data = saved.json()["ad"]["data"]
    assert data["refundType"] == "None"
    assert data["status"] == "Active"
    _assert_unpriced_mirror_kept(data, receipt_id)


def test_refund_never_folds_an_unpriced_lyd_mirror_on_a_legacy_driver_link(admin):
    """The fold also reached old driver rows: 50 LYD became a $45 due row on the delivery receipt at rate 1."""
    customer_id, receipt_id, ad_id = (
        f"lydr_driver_{TAG}_c",
        f"lydr_driver_{TAG}_r",
        f"lydr_driver_{TAG}_ad",
    )
    _create("customers", customer_id, {"name": customer_id, "phones": [_phone(customer_id)]}, admin)
    _insert_raw(
        "receipts",
        receipt_id,
        {
            "recordType": "receipt",
            "customerId": customer_id,
            "amountUSD": 100,
            "amountLocal": 500,
            "debtAmountUSD": 100,
            "debtAmountLocal": 500,
            "exchangeRate": 5,
            "status": "Not Paid",
            "isPaid": False,
            "deliveryStatus": "Needs Delivery",
        },
        admin,
    )
    modified = _insert_raw(
        "ads", ad_id, _legacy_ad_data(customer_id, receipt_id, 1, driver=True), admin
    )
    assert financial_core._financial_ad_due_usage(_entity("ads", ad_id, admin)["data"], receipt_id) == 0

    refunded = _refund(
        ad_id,
        modified,
        {"refundType": "Partial", "refundAmount": 5, "refundStatus": "Refunded"},
        f"lydr-driver-{TAG}-partial",
        admin,
    )
    assert refunded.status_code == 200, refunded.text
    data = refunded.json()["ad"]["data"]
    assert data["collectionMethod"] == "driver"
    assert data["linkedDeliveryReceiptId"] == receipt_id
    assert data["refundDueBaseline"] == []
    _assert_unpriced_mirror_kept(data, receipt_id)

    # Re-saved as Full, the refund releases the whole debt on the delivery receipt too.
    full = _refund(
        ad_id,
        refunded.json()["ad"]["lastModified"],
        {"refundType": "Full", "refundStatus": "Refunded"},
        f"lydr-driver-{TAG}-full",
        admin,
    )
    assert full.status_code == 200, full.text
    full_data = full.json()["ad"]["data"]
    assert full_data["linkedDeliveryReceiptId"] == receipt_id
    _assert_unpriced_mirror_released(full_data, receipt_id)

    undone = _refund(
        ad_id,
        full.json()["ad"]["lastModified"],
        {"refundType": "None"},
        f"lydr-driver-{TAG}-undo",
        admin,
    )
    assert undone.status_code == 200, undone.text
    undone_data = undone.json()["ad"]["data"]
    assert undone_data["linkedDeliveryReceiptId"] == receipt_id
    _assert_unpriced_mirror_kept(undone_data, receipt_id)


def test_full_refund_of_a_legacy_lyd_budget_without_a_rate_is_not_refused(admin):
    """291 LYD read as $291 against a $30 ad made every Full refund a 409 ("baseline is inconsistent")."""
    receipt_id, ad_id, modified = _legacy_shop_ad(
        "lydr_full", "missing", admin, lyd=291, amount=30, receipt_usd=30, receipt_rate=9.7
    )
    before = _entity("ads", ad_id, admin)["data"]
    refunded = _refund(
        ad_id,
        modified,
        {"refundType": "Full", "refundStatus": "Refunded"},
        f"lydr-full-{TAG}-refund",
        admin,
    )
    assert refunded.status_code == 200, refunded.text
    data = refunded.json()["ad"]["data"]
    assert data["refundType"] == "Full"
    assert data["refundAmount"] == 30
    assert data["spentUSD"] == 0
    # The whole budget was refunded: the debt is released, not left on R.
    _assert_unpriced_mirror_released(data, receipt_id, lyd=291)

    undone = _refund(
        ad_id,
        refunded.json()["ad"]["lastModified"],
        {"refundType": "None"},
        f"lydr-full-{TAG}-undo",
        admin,
    )
    assert undone.status_code == 200, undone.text
    undone_data = undone.json()["ad"]["data"]
    assert undone_data["refundType"] == "None"
    assert undone_data["status"] == "Active"
    assert undone_data.get("exchangeRate") == before.get("exchangeRate")
    _assert_unpriced_mirror_kept(undone_data, receipt_id, lyd=291)


@pytest.mark.parametrize("rate", UNTRUSTED_RATES)
def test_refund_resaves_keep_the_exact_lyd_figure_until_undo(rate):
    """Moving between Partial, Full and undo either guessed a rate or lost the only record of the LYD debt."""
    ad = _legacy_ad_data("lydr_unit_c", "lydr_unit_r", rate, lyd=50.125)

    partial = _apply_refund(ad, "Partial", 5)
    assert partial["dueAllocations"] == []
    assert partial["refundDueBaseline"] == []
    assert partial["dueAmountToUseLYD"] == 50.125
    assert STASH not in partial

    full = _apply_refund(partial, "Full")
    assert full["spentUSD"] == 0
    assert full["dueAmountToUseLYD"] == 0
    assert full[STASH] == 50.125

    # Re-saving the Full refund (a status change) keeps the stashed figure.
    full_again = _apply_refund(full, "Full", status="Pending")
    assert full_again["refundStatus"] == "Pending"
    assert full_again["dueAmountToUseLYD"] == 0
    assert full_again[STASH] == 50.125

    # Back to a Partial refund: debt remains, so its record comes back.
    smaller = _apply_refund(full_again, "Partial", 10)
    assert smaller["spentUSD"] == 50
    assert smaller["dueAmountToUseLYD"] == 50.125
    assert STASH not in smaller

    # A Partial refund of the whole spend releases everything, like Full.
    everything = _apply_refund(smaller, "Partial", 60)
    assert everything["spentUSD"] == 0
    assert everything["dueAmountToUseLYD"] == 0
    assert everything[STASH] == 50.125

    undone = _apply_refund(everything, "None")
    assert undone["refundType"] == "None"
    assert undone["status"] == "Active"
    assert undone["dueAllocations"] == []
    assert undone["refundDueBaseline"] is None
    assert undone["dueAmountToUseLYD"] == 50.125
    assert STASH not in undone
    for step in (partial, full, full_again, smaller, everything, undone):
        assert financial_core._financial_ad_due_usage(step, "lydr_unit_r") == 0


def test_a_stale_lyd_stash_outside_an_active_refund_is_never_restored():
    """The stash puts debt back on undo, so beside refundType None it is stale metadata, never money."""
    ad = _legacy_ad_data("lydr_unit_c", "lydr_unit_r", "missing", lyd=0)
    ad[STASH] = 999

    full = _apply_refund(ad, "Full")
    assert full["dueAmountToUseLYD"] == 0
    assert STASH not in full
    undone = _apply_refund(full, "None")
    assert undone["dueAmountToUseLYD"] == 0
    assert STASH not in undone

    none_save = _apply_refund(ad, "None")
    assert none_save["dueAmountToUseLYD"] == 0
    assert STASH not in none_save


def test_clients_cannot_write_the_refund_lyd_stash(admin):
    """Only the refund itself may write refundDueLegacyLYD: a forged value would become debt on undo."""
    customer_id, receipt_id, ad_id = (
        f"lydr_forge_{TAG}_c",
        f"lydr_forge_{TAG}_r",
        f"lydr_forge_{TAG}_ad",
    )
    _create("customers", customer_id, {"name": customer_id, "phones": [_phone(customer_id)]}, admin)
    _office_receipt(receipt_id, customer_id, 100, 5, admin)

    generic = client.post(
        "/api/collections/ads",
        json={
            "id": f"lydr_forge_{TAG}_generic",
            "data": {"title": "Forged stash", "customerId": customer_id, STASH: 50},
        },
        cookies=admin["cookies"],
    )
    assert generic.status_code == 405, generic.text

    created = client.post(
        "/api/ads/mutate",
        json={
            "action": "create",
            "adId": ad_id,
            "idempotencyKey": f"lydr-forge-{TAG}-create",
            "data": {
                "customerId": customer_id,
                "paymentStatus": "not_paid",
                "collectionMethod": "in_shop",
                "exchangeRate": 5,
                "receiptId": receipt_id,
                "dueAllocations": [{"receiptId": receipt_id, "amountUSD": 10}],
                STASH: 50,
            },
        },
        cookies=admin["cookies"],
    )
    assert created.status_code == 200, created.text
    assert STASH not in created.json()["ad"]["data"]
    assert STASH not in _entity("ads", ad_id, admin)["data"]

    patched = client.patch(
        f"/api/collections/ads/{ad_id}",
        json={"data": {STASH: 50}},
        cookies=admin["cookies"],
    )
    assert patched.status_code == 405, patched.text


@pytest.mark.parametrize("rate", UNTRUSTED_RATES)
def test_settle_never_books_an_unpriced_lyd_shop_mirror_as_paid_funding(admin, rate):
    """Settling the receipt booked 50 LYD as $50 of paid funding at rate 1 (409 at 0.001, so it never settled)."""
    prefix = f"lydr_settle_{_SLUG[rate]}"
    receipt_id, ad_id, modified = _legacy_shop_ad(prefix, rate, admin)

    settled = _settle(receipt_id, f"{prefix}-{TAG}-settle", admin)
    assert settled.status_code == 200, settled.text
    assert settled.json()["receipt"]["data"]["status"] == "Paid"
    # The capacity readers counted this ad as $0 on the receipt; the settlement
    # must not convert what they refused to price.
    assert settled.json()["updatedAds"] == []
    stored = _entity("ads", ad_id, admin)
    assert stored["lastModified"] == modified
    assert stored["data"]["paymentStatus"] == "not_paid"
    assert "receiptAllocations" not in stored["data"]
    assert stored["data"]["dueAmountToUseLYD"] == 50
    assert stored["data"]["receiptId"] == receipt_id


def test_settle_is_not_blocked_by_a_legacy_lyd_budget_without_a_rate(admin):
    """291 LYD read as $291 against a $30 ad made the receipt impossible to settle (409)."""
    receipt_id, ad_id, modified = _legacy_shop_ad(
        "lydr_block", "missing", admin, lyd=291, amount=30, receipt_usd=30, receipt_rate=9.7
    )
    settled = _settle(receipt_id, f"lydr-block-{TAG}-settle", admin)
    assert settled.status_code == 200, settled.text
    assert settled.json()["receipt"]["data"]["status"] == "Paid"
    assert settled.json()["updatedAds"] == []
    stored = _entity("ads", ad_id, admin)
    assert stored["lastModified"] == modified
    assert stored["data"]["dueAmountToUseLYD"] == 291


@pytest.mark.parametrize(
    "rate",
    [
        pytest.param("missing", id="rate-missing"),
        pytest.param("", id="rate-blank"),
        pytest.param(1, id="rate-1"),
        pytest.param(0.001, id="rate-0.001"),
    ],
)
def test_settle_planner_and_refund_fold_price_lyd_only_at_a_trusted_rate(rate):
    """Both planners divided 50 LYD by a missing/blank/1 rate ($50 of funding) or by 0.001 (409)."""
    ad = _legacy_ad_data("lydr_unit_c", "lydr_unit_r", rate)
    assert financial_core._financial_ad_due_usage(ad, "lydr_unit_r") == 0

    assert (
        main_module._financial_reclassify_ad_for_paid_receipt(
            dict(ad), "lydr_unit_r", actor_id="lydr_unit_actor"
        )
        is None
    )

    refunded = _apply_refund(ad, "Partial", 5)
    assert refunded["refundDueBaseline"] == []
    assert refunded["dueAllocations"] == []
    assert refunded["dueAmountToUseLYD"] == 50
    assert financial_core._financial_ad_due_usage(refunded, "lydr_unit_r") == 0


def test_trusted_rate_lyd_mirror_still_converts_on_refund_and_settle(admin):
    """Control: at a real ad rate (5) 50 LYD is still exactly $10 on the refund and settle paths."""
    receipt_id, ad_id, modified = _legacy_shop_ad("lydr_trusted_refund", 5, admin)
    refunded = _refund(
        ad_id,
        modified,
        {"refundType": "Partial", "refundAmount": 5, "refundStatus": "Refunded"},
        f"lydr-trusted-{TAG}-partial",
        admin,
    )
    assert refunded.status_code == 200, refunded.text
    data = refunded.json()["ad"]["data"]
    assert data["refundDueBaseline"] == [{"receiptId": receipt_id, "amountUSD": 10.0}]
    assert data["dueAllocations"] == [{"receiptId": receipt_id, "amountUSD": 5.0}]
    assert data["dueAmountToUseUSD"] == 5
    assert data["dueAmountToUseLYD"] == 0
    assert STASH not in data

    # A folded mirror is a real due row now: Full releases the row, undo restores
    # the row, and nothing is stashed (the LYD half was converted, not kept).
    full = _refund(
        ad_id,
        refunded.json()["ad"]["lastModified"],
        {"refundType": "Full", "refundStatus": "Refunded"},
        f"lydr-trusted-{TAG}-full",
        admin,
    )
    assert full.status_code == 200, full.text
    full_data = full.json()["ad"]["data"]
    assert full_data["dueAllocations"] == []
    assert full_data["refundDueBaseline"] == [{"receiptId": receipt_id, "amountUSD": 10.0}]
    assert full_data["dueAmountToUseLYD"] == 0
    assert STASH not in full_data
    undone = _refund(
        ad_id,
        full.json()["ad"]["lastModified"],
        {"refundType": "None"},
        f"lydr-trusted-{TAG}-undo",
        admin,
    )
    assert undone.status_code == 200, undone.text
    undone_data = undone.json()["ad"]["data"]
    assert undone_data["dueAllocations"] == [{"receiptId": receipt_id, "amountUSD": 10.0}]
    assert undone_data["dueAmountToUseLYD"] == 0
    assert STASH not in undone_data

    receipt_id, ad_id, _modified = _legacy_shop_ad("lydr_trusted_settle", 5, admin)
    settled = _settle(receipt_id, f"lydr-trusted-{TAG}-settle", admin)
    assert settled.status_code == 200, settled.text
    assert [item["id"] for item in settled.json()["updatedAds"]] == [ad_id]
    settled_ad = settled.json()["updatedAds"][0]["data"]
    assert settled_ad["receiptAllocations"] == [{"receiptId": receipt_id, "amountUSD": 10.0}]
    assert settled_ad["dueAllocations"] == []
    assert settled_ad["dueAmountToUseLYD"] == 0

    plan = main_module._financial_reclassify_ad_for_paid_receipt(
        _legacy_ad_data("lydr_unit_c", "lydr_unit_r", 5),
        "lydr_unit_r",
        actor_id="lydr_unit_actor",
    )
    assert plan is not None
    assert plan["receiptAllocations"] == [{"receiptId": "lydr_unit_r", "amountUSD": 10.0}]
    with pytest.raises(HTTPException):
        # A trusted rate that prices the mirror ABOVE the ad's dollars is still refused.
        main_module._financial_reclassify_ad_for_paid_receipt(
            _legacy_ad_data("lydr_unit_c", "lydr_unit_r", 0.5),
            "lydr_unit_r",
            actor_id="lydr_unit_actor",
        )
