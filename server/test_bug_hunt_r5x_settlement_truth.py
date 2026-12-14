"""Bug hunt round 5, cross-file review: server/settlement_truth.py.

3. Round 5 (bug 134) stored a delivery completion's amountLocal in the debt's own LYD, but left
   the dollar row at the Rate 1 the completion form seeds (the receipt's stored rate: 13.857
   Libyana units per USD on a one-row Libyana plan, or the junk 1) and amountCollectedFromCustomer
   at the LYD that rate priced. One receipt carried two LYD figures: $72.18 of USD cash on a
   $72.18 / 700 LYD Libyana plan read 700 on the receipt card, the customer card, the statement and
   Today, but 1000.20 in the row, the Deliveries card, driver cash held and the delivery report, and
   an office edit of the row (Manage Split Payments, Edit Receipt) wrote that 1000.20 back into
   amountLocal. A rate-1 receipt ran the other way: $50 gave amountLocal 485 beside a row and a
   collected figure of 50. The priced row is now re-priced in the debt's own LYD (Rate 1 and Rate 2
   at the debt ratio, 4 decimals, so it still backs its own dollars and survives the next save),
   and amountCollectedFromCustomer holds that same LYD. The driver's typed figure stays in the
   client's DELIVERED history row, which the lost-reply check compares.

Users are made here with unique emails; every record made here is soft-deleted at the end.
Run: python -m pytest server/test_bug_hunt_r5x_settlement_truth.py -q
"""

import hashlib
import os
import secrets
import sys
from decimal import ROUND_HALF_UP, Decimal
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent.parent))
os.environ.setdefault("DATABASE_URL", "sqlite+pysqlite:///:memory:")

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import text

import server.main as main
from server.db import db_conn, init_db, json_dumps, json_loads, now_ms
from server.security import PBKDF2_ITERATIONS_DEFAULT, hash_password, new_id
from server.settlement_truth import apply_delivery_completion_truth


client = TestClient(main.app, headers={"Origin": "http://testserver"}, client=("192.0.2.135", 50000))
PW = "BugHuntR5xSettlementPassword1!"
TAG = secrets.token_hex(4)
RECEIPTS = "/api/collections/receipts"
PROOF = "data:image/jpeg;base64,YQ=="
_MADE: list[str] = []
USD_METHODS = ("Cash (USD)", "USDT", "Bank Transfer (USD)")

# A receipt planned as ONE Libyana (or Madar) row: the form stores that row's Rate 2 (units per USD)
# as the receipt's exchangeRate. The debt is $72.18 / 700 LYD (Madar: $77.33 / 750 LYD).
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
        "r5x_settle_unit_receipt", old, merged, [],
        delivery_collection_target=lambda *_: target,
        valid_rate=main._financial_valid_rate,
        overpay_abs_local=10000.0,  # main's defaults (ALBAYAN_DELIVERY_OVERPAY_ABS_LOCAL / _RATIO)
        overpay_ratio=3.0,
    )
    return merged


def _rows_lyd(rows: list) -> float:
    """The LYD the rows say (amount x Rate 1): what the receipt card's breakdown, Record Collection's
    'As on the receipt' and every office save that touches a row (Manage Split Payments, Edit Receipt)
    read, and the last of these writes it back into amountLocal."""
    return round(sum(float(row["amount"]) * float(row["rate"]) for row in rows), 2)


def _debt_rate(target: dict) -> float:
    ratio = Decimal(target["localMinor"]) / Decimal(target["usdMinor"])
    return float(ratio.quantize(Decimal("0.0001"), rounding=ROUND_HALF_UP))


def _survives_the_next_save(rows: list, credit_minor: int) -> None:
    """sanitize_json keeps Rate 1 to 4 decimals on the next office save: the rows must come back as
    stored and still back the dollars credited (a re-rounded Rate 1 would make them back a cent more)."""
    resaved = main.sanitize_json({"payments": rows})["payments"]
    assert resaved == rows
    assert main._receipt_payments_credit_minor(resaved) == credit_minor


# ---------------------------------------------------------------- pure: the completion truth itself

@pytest.mark.parametrize("method", USD_METHODS)
@pytest.mark.parametrize(
    "old, debt, rate, dollars, debt_local",
    [(LIBYANA_OLD, LIBYANA_DEBT, 13.857, 72.18, 700.0), (MADAR_OLD, MADAR_DEBT, 12.9333, 77.33, 750.0)],
    ids=["libyana", "madar"],
)
def test_an_exact_usd_collection_stores_one_lyd_figure(old, debt, rate, dollars, debt_local, method):
    """$72.18 of USD cash: amountLocal 700 beside a row and a collected figure of 1000.20 (Madar 1000.13)."""
    typed = round(dollars * rate, 2)
    merged = _truth(old, typed, debt, payments=[_dollar_row(dollars, rate, method)])
    assert (merged["amountUSD"], merged["amountLocal"], merged["paymentResult"]) == (dollars, debt_local, "PAID_EXACT")
    assert merged["amountCollectedFromCustomer"] == debt_local  # before: 1000.2 / 1000.13
    row = merged["payments"][0]
    assert row["method"] == method and row["amount"] == dollars and row["collectionType"] == "delivery"
    assert row["rate"] == row["rate2"] == _debt_rate(debt)  # before: 13.857 / 12.9333
    assert _rows_lyd(merged["payments"]) == debt_local  # before: 1000.2 / 1000.13
    # The row still backs exactly its own dollars, now and after the next office save.
    assert main._receipt_payments_credit_minor(merged["payments"]) == round(dollars * 100)
    _survives_the_next_save(merged["payments"], round(dollars * 100))


@pytest.mark.parametrize("dollars", [51, 30, 50])
def test_a_partial_usd_collection_and_what_is_left_add_up_in_one_lyd(dollars):
    """$51 of $72.18: amountLocal 494.60 and 205.40 left, but 706.71 'collected' on the Deliveries card."""
    merged = _truth(LIBYANA_OLD, round(dollars * 13.857, 2), LIBYANA_DEBT, payments=[_dollar_row(dollars, 13.857)])
    assert merged["paymentResult"] == "UNDERPAID" and merged["status"] == "Not Paid"
    assert merged["customerOutstandingUSD"] == round(72.18 - dollars, 2)
    assert merged["amountCollectedFromCustomer"] == merged["amountLocal"]  # before: 706.71 beside 494.60
    assert merged["amountCollectedFromCustomer"] + merged["remainingDue"] == pytest.approx(700.0, abs=0.001)
    assert _rows_lyd(merged["payments"]) == merged["amountLocal"]
    assert main._receipt_payments_credit_minor(merged["payments"]) == dollars * 100
    _survives_the_next_save(merged["payments"], dollars * 100)


@pytest.mark.parametrize("source", ["stored_debt", "linked_ads"])
@pytest.mark.parametrize("dollars, debt_lyd", [(50, 485.0), (20, 194.0)])
def test_a_rate_one_receipt_stores_its_dollars_in_real_lyd(source, dollars, debt_lyd):
    """$50 of USD cash priced at the junk stored 1: amountLocal 485 beside a row and a collected figure of 50."""
    debt = {"usdMinor": 5000, "localMinor": 48500, "source": source, "linkedAdIds": []}
    merged = _truth(RATE_ONE_OLD, dollars, debt, payments=[_dollar_row(dollars, 1)])
    assert (merged["amountUSD"], merged["amountLocal"]) == (float(dollars), debt_lyd)
    assert merged["amountCollectedFromCustomer"] == debt_lyd  # before: 50 / 20
    assert merged["payments"][0]["rate"] == merged["payments"][0]["rate2"] == 9.7  # before: 1 / 1
    assert _rows_lyd(merged["payments"]) == debt_lyd
    assert main._receipt_payments_credit_minor(merged["payments"]) == dollars * 100
    _survives_the_next_save(merged["payments"], dollars * 100)


def test_a_split_collection_moves_only_the_priced_row_and_adds_up():
    """$30 of USD (415.71 "LYD" at 13.857) + 600 Libyana units (420 LYD): amountLocal 710.94, rows 835.71."""
    libyana_row = {"method": "Libyana", "amount": 600, "rate": 0.7, "rate2": 13.857, "collectionType": "delivery"}
    merged = _truth(LIBYANA_OLD, 835.71, LIBYANA_DEBT, payments=[_dollar_row(30, 13.857), libyana_row])
    assert (merged["amountUSD"], merged["amountLocal"], merged["overpaidAmount"]) == (73.31, 710.94, 10.94)
    assert merged["amountCollectedFromCustomer"] == 710.94  # before: 835.71
    assert _rows_lyd(merged["payments"]) == 710.94  # before: 835.71
    assert (merged["payments"][0]["rate"], merged["payments"][0]["rate2"]) == (9.698, 9.698)
    assert merged["payments"][1]["rate"] == 0.7  # the Libyana units keep their Rate 1
    backed = main._receipt_payments_credit_minor(merged["payments"])
    assert abs(backed - 7331) <= 1
    _survives_the_next_save(merged["payments"], backed)
    # Nothing priced at the stored rate: the driver's figure and the rows' Rate 1 stand, as before.
    units = _truth(LIBYANA_OLD, 700, LIBYANA_DEBT, payments=[{**LIBYANA_PLAN, "collectionType": "delivery"}])
    assert (units["amountCollectedFromCustomer"], units["amountLocal"], units["payments"][0]["rate"]) == (700, 700.0, 0.7)
    cash_plan = {**LIBYANA_OLD, "exchangeRate": 9.7,
                 "plannedPayments": [{"method": "Cash (LYD)", "amount": 700, "rate": 1, "rate2": 9.7}]}
    usd = _truth(cash_plan, 700.15, {"usdMinor": 7218, "localMinor": 70015, "source": "stored_debt",
                                     "linkedAdIds": []}, payments=[_dollar_row(72.18, 9.7)])
    assert (usd["amountCollectedFromCustomer"], usd["amountLocal"], usd["payments"][0]["rate"]) == (700.15, 700.15, 9.7)


@pytest.mark.parametrize(
    "old, debt, cut_rate, dollars",
    [(LIBYANA_OLD, LIBYANA_DEBT, 13.86, 72.18), (MADAR_OLD, MADAR_DEBT, 12.93, 77.33)],
    ids=["libyana", "madar"],
)
def test_a_seeded_rate_cut_to_the_cent_still_backs_the_dollars_credited(old, debt, cut_rate, dollars):
    """Bundles before b1fe245 cut the seeded Rate 1 to the cent (13.86, 12.93): the row moves with its own
    Rate 1, so it backs the same dollars as before and reads the stored LYD to a few cents."""
    merged = _truth(old, round(dollars * cut_rate, 2), debt, payments=[_dollar_row(dollars, cut_rate)])
    assert merged["amountCollectedFromCustomer"] == merged["amountLocal"]  # before: 1000.41 / 999.88
    assert abs(_rows_lyd(merged["payments"]) - merged["amountLocal"]) <= 0.05  # before: 300.22 / 249.75 apart
    # The dollars it backs do not move: amount x the cut Rate 1 / the stored rate, which the credit reader
    # rounds up to the cent (Madar $77.3103 backs 77.32 beside the credited 77.31, as it did before).
    backed = main._receipt_payments_credit_minor(merged["payments"])
    assert backed == main._receipt_payments_credit_minor([{**_dollar_row(dollars, cut_rate), "rate2": old["exchangeRate"]}])
    assert 0 <= backed - round(merged["amountUSD"] * 100) <= 1
    _survives_the_next_save(merged["payments"], backed)


def test_a_covered_share_an_overpayment_and_two_dollar_rows_keep_one_lyd_figure():
    """The same one figure when the company covered $20 (723.06 'collected' beside 506.04), when $80 was paid
    (1108.56 beside 775.84, overpaid 75.84) and when the dollars came as Cash (USD) plus USDT."""
    covered = _truth({**LIBYANA_OLD, "companyCoveredUSD": 20.0}, round(52.18 * 13.857, 2), LIBYANA_DEBT,
                     payments=[_dollar_row(52.18, 13.857)])
    assert (covered["amountUSD"], covered["paymentResult"], covered["customerOutstandingUSD"]) == (52.18, "PAID_EXACT", 0.0)
    assert covered["amountCollectedFromCustomer"] == covered["amountLocal"] == 506.04  # before: 723.06
    assert _rows_lyd(covered["payments"]) == 506.04
    _survives_the_next_save(covered["payments"], 5218)
    over = _truth(LIBYANA_OLD, round(80 * 13.857, 2), LIBYANA_DEBT, payments=[_dollar_row(80, 13.857)])
    assert (over["amountUSD"], over["paymentResult"], over["overpaidAmount"]) == (80.0, "OVERPAID", 75.84)
    assert over["amountCollectedFromCustomer"] == over["amountLocal"] == 775.84  # before: 1108.56
    assert _rows_lyd(over["payments"]) == 775.84
    _survives_the_next_save(over["payments"], 8000)
    two = _truth(LIBYANA_OLD, round(72.18 * 13.857, 2), LIBYANA_DEBT,
                 payments=[_dollar_row(40, 13.857), _dollar_row(32.18, 13.857, "USDT")])
    assert (two["amountUSD"], two["paymentResult"], two["amountCollectedFromCustomer"]) == (72.18, "PAID_EXACT", 700.0)
    assert [(row["method"], row["rate"], row["rate2"]) for row in two["payments"]] == [
        ("Cash (USD)", 9.698, 9.698), ("USDT", 9.698, 9.698)]
    assert _rows_lyd(two["payments"]) == 700.0
    _survives_the_next_save(two["payments"], 7218)


def test_a_row_the_debt_rate_cannot_reprice_within_the_rate_bounds_keeps_its_old_rates():
    """$1 / 1000 LYD on a junk-1 receipt, Rate 1 typed 1.004: re-priced, Rate 1 would be 1004 (over 1000). The
    row keeps Rate 1 and backs its dollars at the priced rate, as before; the money is still judged in LYD."""
    debt = {"usdMinor": 100, "localMinor": 100000, "source": "stored_debt", "linkedAdIds": []}
    merged = _truth(RATE_ONE_OLD, 1.0, debt, payments=[_dollar_row(1, 1.004)])
    assert (merged["amountUSD"], merged["amountLocal"], merged["paymentResult"]) == (1.0, 1000.0, "PAID_EXACT")
    assert merged["amountCollectedFromCustomer"] == 1000.0  # before: 1.0
    assert (merged["payments"][0]["rate"], merged["payments"][0]["rate2"]) == (1.004, 1.0)  # unchanged: never a rate over 1000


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
    email = f"r5xsettle-{name}-{TAG}@tests.albayanhub.com"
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
    customer_id = f"r5xsettle_{slug}_{TAG}"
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


def _patch(actors, who: str, receipt_id: str, data: dict, expected: int | None = None):
    body: dict = {"data": data}
    if expected is not None:
        body["expectedLastModified"] = expected
    return client.patch(f"{RECEIPTS}/{receipt_id}", json=body, cookies=actors[who]["cookies"])


def _stored(receipt_id: str) -> dict:
    with db_conn() as conn:
        raw = conn.execute(text("SELECT data_json FROM entities WHERE id = :id"), {"id": receipt_id}).scalar()
    return json_loads(raw)


def _complete_in_usd(actors, receipt_id: str, dollars: float) -> dict:
    """The driver's completion exactly as the form sends it: Rate 1 seeded with 13.857, the typed total
    as amountCollectedFromCustomer and in the DELIVERED history row."""
    accepted = _patch(actors, "driver", receipt_id, {"deliveryStatus": "In Progress"})
    assert accepted.status_code == 200, accepted.text
    typed = round(dollars * 13.857, 2)
    final_no = _number()
    history = list(_stored(receipt_id).get("deliveryHistory") or []) + [{
        "ts": "2026-12-11T10:00:00.000Z", "userId": actors["driver"]["id"], "action": "DELIVERED",
        "tempReceiptNo": "", "finalReceiptNo": final_no, "amountCollectedFromCustomer": typed,
        "actualDeliveryFeeCollected": 0, "deliveryFeePaidBy": "customer"}]
    done = _patch(actors, "driver", receipt_id, {
        "deliveryStatus": "Delivered", "finalReceiptNo": final_no, "receiptImage": PROOF,
        "amountCollectedFromCustomer": typed, "actualDeliveryFeeCollected": 0,
        "payments": [_dollar_row(dollars, 13.857)], "paymentMethod": "Cash (USD)", "deliveryHistory": history,
    })
    assert done.status_code == 200, done.text
    return done.json()


@pytest.mark.parametrize("dollars, collected_lyd, left_lyd", [(72.18, 700.0, 0.0), (51, 494.6, 205.4)],
                         ids=["exact", "partial"])
def test_through_the_route_the_receipt_keeps_one_lyd_figure(actors, dollars, collected_lyd, left_lyd):
    """The Deliveries card and driver cash held read 1000.20 (706.71) beside amountLocal 700 (494.60)."""
    receipt_id = _libyana_receipt(actors, _customer(actors, f"route_{int(dollars)}"))
    saved = _complete_in_usd(actors, receipt_id, dollars)["data"]
    assert float(saved["amountUSD"]) == float(dollars)
    stored = _stored(receipt_id)
    assert float(stored["amountLocal"]) == collected_lyd and float(stored["remainingDue"]) == left_lyd
    assert float(stored["amountCollectedFromCustomer"]) == collected_lyd  # before: 1000.2 / 706.71
    assert float(saved["amountCollectedFromCustomer"]) == collected_lyd  # what the driver's phone stores
    assert _rows_lyd(stored["payments"]) == collected_lyd  # before: 1000.2 / 706.71
    assert main._receipt_payments_credit_minor(stored["payments"]) == round(dollars * 100)
    # The trail keeps what the driver typed: the lost-reply check compares it with the form.
    assert stored["deliveryHistory"][-1]["amountCollectedFromCustomer"] == round(dollars * 13.857, 2)
    assert float(stored["debtAmountLocal"]) == 700.0 and stored["exchangeRate"] == 13.857


def test_an_office_relabel_of_the_row_keeps_the_stored_lyd(actors):
    """Relabelling Cash (USD) to USDT re-derives amountLocal from the rows: 700 went back to 1000.20."""
    receipt_id = _libyana_receipt(actors, _customer(actors, "relabel"))
    done = _complete_in_usd(actors, receipt_id, 72.18)
    rows = [{**row, "method": "USDT"} for row in done["data"]["payments"]]
    edit = _patch(actors, "admin", receipt_id, {
        "payments": rows, "paymentMethod": "USDT", "amountLocal": _rows_lyd(rows),
        "amountUSD": done["data"]["amountUSD"]}, done["lastModified"])
    assert edit.status_code == 200, edit.text
    stored = _stored(receipt_id)
    assert stored["paymentMethod"] == "USDT" and stored["status"] == "Paid"
    assert float(stored["amountLocal"]) == 700.0  # before: 1000.2 (300 LYD more on the customer card)
    assert float(stored["amountUSD"]) == 72.18
    assert main._receipt_payments_credit_minor(stored["payments"]) == 7218
