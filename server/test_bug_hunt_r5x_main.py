"""Bug hunt round 5 cross-file review, server/main.py.

7. The kept-debt edit branch of _financial_derive_ad caught every receipt-less Not Paid + In Shop ad,
   not only the debts kept after their unpaid receipt was canceled: a manual ad made from Financial
   Details has receiptId "" too. That branch kept the stored amountUSD and saved collectionPayments [],
   so in server mode Edit Ad could never change such an ad's budget (the toast said "Ad updated
   successfully" and the old amount came back), every save erased the ad's rows and planned payment
   method, and local mode saved the new amount instead. Round 5 (#128) sent fully company-covered ads
   into the same branch, so their typed rows were dropped too (they had set the budget before).
   Rows the request carries now set the budget there, as at creation, under the same caps: paid rows
   <= budget - company money, and never below the company money already on the ad. Rows that only
   echo the stored budget keep it to the cent: for an ad with no stored rows the form sends one row of
   amountLocal at the ad's rate, which the creation pricing (each row rounded up, plus the historical
   cent on a total with cents) puts a cent or two above the debt it came from.
   Review: rows priced exactly like the ones the form opened with are an echo whatever the budget (a
   top-up local mode put on an unpaid manual ad left its rows behind; a legacy rate far below 1 cannot
   carry the budget back through amountLocal), so an untouched save never drops that money. An edit
   that leaves the rows out keeps them (they were erased), and a legacy stored row the pricing now
   refuses, sent back unchanged, no longer refuses every edit of its ad (it is dropped, as before).

Users are made here with unique emails; every record made here is soft-deleted at the end.
Run: python -m pytest server/test_bug_hunt_r5x_main.py -q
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
from server.db import db_conn, init_db, json_dumps, json_loads, now_ms
from server.security import PBKDF2_ITERATIONS_DEFAULT, hash_password, new_id

client = TestClient(main.app, headers={"Origin": "http://testserver"}, client=("192.0.2.96", 50000))
PW = "BugHuntR5xMainPassword1!"
TAG = secrets.token_hex(4)
_MADE: list[tuple[str, str]] = []
SHOP_CAP = "In Shop paid funding cannot exceed the ad amount"
BUDGET = "The ad budget cannot go below the company funds already recorded on it"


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
    email = f"r5xmain-admin-{TAG}@tests.albayanhub.com"
    with db_conn() as conn:
        conn.execute(
            text("INSERT INTO users (id,name,email,role,permissions_json,password_hash,password_salt,"
                 "password_algo,password_iterations,deleted,created_at,created_by,last_modified) "
                 "VALUES (:id,'R5x Main Admin',:email,'Admin',:perm,:h,:s,:a,:i,false,:t,NULL,:t)"),
            {"id": new_id("user"), "email": email, "perm": json_dumps({}), "h": pw.hash_hex,
             "s": pw.salt_hex, "a": pw.algo, "i": pw.iterations, "t": stamp},
        )
    yield _login(email)
    with db_conn() as conn:
        for collection, entity_id in _MADE:
            conn.execute(text("UPDATE entities SET deleted = true WHERE type = :t AND id = :id"),
                         {"t": collection, "id": entity_id})


def _id(kind: str) -> str:
    return f"r5xmain_{kind}_{secrets.token_hex(4)}"


def _create(collection: str, data: dict, admin) -> dict:
    entity_id = _id(collection)
    response = client.post(f"/api/collections/{collection}", json={"id": entity_id, "data": data}, cookies=admin)
    assert response.status_code == 200, response.text
    _MADE.append((collection, entity_id))
    return response.json()


def _get(collection: str, entity_id: str, admin) -> dict:
    response = client.get(f"/api/collections/{collection}/{entity_id}", cookies=admin)
    assert response.status_code == 200, response.text
    return response.json()


def _customer(admin) -> str:
    customer_id = _id("customer")
    suffix = int.from_bytes(hashlib.sha256(customer_id.encode()).digest()[:8], "big") % 100_000_000
    response = client.post("/api/collections/customers", json={"id": customer_id, "data": {
        "name": customer_id, "phones": [f"09{suffix:08d}"]}}, cookies=admin)
    assert response.status_code == 200, response.text
    _MADE.append(("customers", customer_id))
    return customer_id


def _receipt(customer_id: str, amount: float, admin, *, paid: bool, rate: float = 5) -> dict:
    local = round(amount * rate, 2)
    data = {"recordType": "receipt", "customerId": customer_id, "amountUSD": amount, "amountLocal": local,
            "exchangeRate": rate, "deliveryStatus": "Office"}
    if paid:
        data.update({"status": "Paid", "isPaid": True, "payments": []})
    else:
        data.update({"status": "Not Paid", "isPaid": False, "debtAmountUSD": amount, "debtAmountLocal": local,
                     "statusDetail": {"notPaidCollection": "office"}})
    return _create("receipts", data, admin)


def _cancel(receipt_id: str, admin) -> None:
    receipt = _get("receipts", receipt_id, admin)
    canceled = client.patch(f"/api/collections/receipts/{receipt_id}", json={
        "expectedLastModified": receipt["lastModified"], "data": {"status": "Canceled"}}, cookies=admin)
    assert canceled.status_code == 200, canceled.text


def _mutate(action: str, ad_id: str, data: dict, admin, expected: int | None = None):
    body = {"action": action, "adId": ad_id, "idempotencyKey": f"r5xmain-{secrets.token_hex(8)}", "data": data}
    if expected is not None:
        body["expectedLastModified"] = expected
    return client.post("/api/ads/mutate", json=body, cookies=admin)


def _row(amount: float, rate2: float, method: str = "Cash (LYD)") -> dict:
    """One Financial Details row as getReceiptPaymentData reads it (Rate 1 = 1, as the form's round-trip row)."""
    return {"method": method, "amount": amount, "rate": 1, "rate2": rate2, "collectionType": "office", "deliveryPersonId": ""}


def _stored_row(amount: float, rate2: float, method: str = "Cash (LYD)") -> dict:
    return {"method": method, "amount": float(amount), "rate": 1.0, "rate2": float(rate2), "collectionType": "office",
            "deliveryPersonId": ""}


def _form_save(ad: dict, rows: list, *, paid_rows: list | None = None, receipt_id: str = "") -> dict:
    """What the Edit Ad form sends for a Not Paid + In Shop ad with no unpaid receipt selected
    (src/15-modals.js save + buildServerAdMutationData, which drops the client's amountUSD)."""
    data = ad["data"]
    return {
        "customerId": data["customerId"], "paymentStatus": "not_paid", "collectionMethod": "in_shop",
        "status": data["status"], "receiptId": receipt_id, "linkedDeliveryReceiptId": "",
        "dueAllocations": [], "mergedPaidAllocations": [], "receiptAllocations": paid_rows or [],
        "collectionPayments": rows, "paymentMethod": rows[0]["method"] if rows else "",
        "exchangeRate": data["exchangeRate"], "deliveryStatus": "Office", "deliveryPersonId": "",
    }


def _round_trip_row(ad: dict) -> dict:
    """The row the form builds for an ad with no stored rows: amountLocal at the ad's rate (src/15-modals.js)."""
    data = ad["data"]
    return _row(data["amountLocal"], data["exchangeRate"], data.get("paymentMethod") or "Cash (LYD)")


def _manual_shop_ad(admin, lyd: float) -> dict:
    """A Not Paid + In Shop ad made from Financial Details alone (no unpaid receipt): its rows are its budget."""
    ad_id = _id("ad")
    created = _mutate("create", ad_id, {
        "customerId": _customer(admin), "paymentStatus": "not_paid", "collectionMethod": "in_shop",
        "exchangeRate": 5, "receiptId": "", "dueAllocations": [], "receiptAllocations": [],
        "collectionPayments": [_row(lyd, 5)], "paymentMethod": "Cash (LYD)"}, admin)
    assert created.status_code == 200, created.text
    _MADE.append(("ads", ad_id))
    ad = created.json()["ad"]
    assert ad["data"]["receiptId"] == "" and ad["data"]["collectionPayments"] == [_stored_row(lyd, 5)]
    return ad


def _linked_shop_ad(admin, customer_id: str, due_id: str, due: float, *, paid_id: str = "", paid: float = 0) -> dict:
    ad_id = _id("ad")
    created = _mutate("create", ad_id, {
        "customerId": customer_id, "paymentStatus": "not_paid", "collectionMethod": "in_shop", "exchangeRate": 5,
        "receiptId": due_id, "dueAllocations": [{"receiptId": due_id, "amountUSD": due}],
        "receiptAllocations": [{"receiptId": paid_id, "amountUSD": paid}] if paid_id else []}, admin)
    assert created.status_code == 200, created.text
    _MADE.append(("ads", ad_id))
    return created.json()["ad"]


def _legacy_patch(entity_id: str, patch: dict) -> None:
    """Write a stored shape the routes no longer produce (company money on a running manual ad)."""
    with db_conn() as conn:
        row = conn.execute(text("SELECT data_json FROM entities WHERE type='ads' AND id=:id"),
                           {"id": entity_id}).mappings().first()
        data = json_loads(row["data_json"])
        data.update(patch)
        conn.execute(text("UPDATE entities SET data_json=:d WHERE type='ads' AND id=:id"),
                     {"d": json_dumps(data), "id": entity_id})


# ---- 7. Financial Details set a receipt-less In Shop ad's budget -----------------------------

def test_a_manual_shop_ad_takes_the_budget_typed_in_financial_details(admin):
    ad = _manual_shop_ad(admin, 100)                               # 100 LYD at 5 = $20
    assert ad["data"]["amountUSD"] == 20 and ad["data"]["paymentMethod"] == "Cash (LYD)"

    raised = _mutate("update", ad["id"], _form_save(ad, [_row(200, 5)]), admin, ad["lastModified"])
    assert raised.status_code == 200, raised.text
    data = raised.json()["ad"]["data"]
    assert data["amountUSD"] == 40 and data["amountLocal"] == 200 and data["initialAmountUSD"] == 40   # was $20
    assert data["collectionPayments"] == [_stored_row(200, 5)] and data["paymentMethod"] == "Cash (LYD)"   # was [] and ""

    lowered = _mutate("update", ad["id"], _form_save(raised.json()["ad"], [_row(50, 5)]), admin,
                      raised.json()["ad"]["lastModified"])
    assert lowered.status_code == 200, lowered.text
    assert lowered.json()["ad"]["data"]["amountUSD"] == 10        # lowering works too, as in local mode


def test_an_untouched_save_keeps_a_manual_shop_ads_rows_and_budget(admin):
    ad = _manual_shop_ad(admin, 101.85)                            # 20.37 -> $20.38 with the historical cent
    assert ad["data"]["amountUSD"] == 20.38
    saved = _mutate("update", ad["id"], {**_form_save(ad, [_row(101.85, 5)]), "notes": "dates only"}, admin,
                    ad["lastModified"])
    assert saved.status_code == 200, saved.text
    data = saved.json()["ad"]["data"]
    assert data["amountUSD"] == 20.38 and data["notes"] == "dates only"
    assert data["collectionPayments"] == [_stored_row(101.85, 5)]  # was erased on every save
    assert data["paymentMethod"] == "Cash (LYD)"


def test_an_untouched_save_of_a_kept_debt_never_moves_it_by_rounding(admin):
    """The form's round-trip row of a $60.37 debt at 4.83 prices at $60.39: the debt stays, the row is kept
    (it was erased; and taking every positive row total as the budget, the suggested fix, raised it by 2 cents)."""
    customer_id = _customer(admin)
    due_id = _receipt(customer_id, 60.37, admin, paid=False, rate=4.83)["id"]
    ad = _linked_shop_ad(admin, customer_id, due_id, 60.37)
    _cancel(due_id, admin)                                         # the ad keeps its debt, with no receipt
    kept = _get("ads", ad["id"], admin)
    assert kept["data"]["receiptId"] == "" and kept["data"]["dueAllocations"] == []
    assert kept["data"]["amountUSD"] == 60.37 and kept["data"]["amountLocal"] == 291.59
    assert kept["data"]["exchangeRate"] == 4.83 and kept["data"]["collectionPayments"] == []

    first = _mutate("update", ad["id"], _form_save(kept, [_round_trip_row(kept)]), admin, kept["lastModified"])
    assert first.status_code == 200, first.text
    saved = first.json()["ad"]
    assert saved["data"]["amountUSD"] == 60.37                     # not 60.39
    assert saved["data"]["collectionPayments"] == [_stored_row(291.59, 4.83)]
    again = _mutate("update", ad["id"], _form_save(saved, [_row(291.59, 4.83)]), admin, saved["lastModified"])
    assert again.status_code == 200, again.text                   # the stored row now round-trips
    assert again.json()["ad"]["data"]["amountUSD"] == 60.37


def test_a_kept_debt_with_paid_rows_takes_a_typed_budget_within_its_paid_cap(admin):
    customer_id = _customer(admin)
    paid_id = _receipt(customer_id, 40, admin, paid=True)["id"]
    due_id = _receipt(customer_id, 60, admin, paid=False)["id"]
    ad = _linked_shop_ad(admin, customer_id, due_id, 60, paid_id=paid_id, paid=40)
    _cancel(due_id, admin)
    kept = _get("ads", ad["id"], admin)
    paid_rows = [{"receiptId": paid_id, "amountUSD": 40}]
    assert kept["data"]["amountUSD"] == 100 and kept["data"]["receiptAllocations"] == [{"receiptId": paid_id, "amountUSD": 40.0}]

    same = _mutate("update", ad["id"], _form_save(kept, [_round_trip_row(kept)], paid_rows=paid_rows), admin,
                   kept["lastModified"])
    assert same.status_code == 200, same.text
    assert same.json()["ad"]["data"]["amountUSD"] == 100           # the round trip keeps the kept debt

    raised = _mutate("update", ad["id"], _form_save(same.json()["ad"], [_row(750, 5)], paid_rows=paid_rows), admin,
                     same.json()["ad"]["lastModified"])
    assert raised.status_code == 200, raised.text
    data = raised.json()["ad"]["data"]
    assert data["amountUSD"] == 150 and data["receiptId"] == ""   # was $100: the typed budget was dropped
    assert data["receiptAllocations"] == [{"receiptId": paid_id, "amountUSD": 40.0}] and data["dueAllocations"] == []

    under = _mutate("update", ad["id"], _form_save(raised.json()["ad"], [_row(150, 5)], paid_rows=paid_rows), admin,
                    raised.json()["ad"]["lastModified"])
    assert under.status_code == 400 and under.json()["detail"] == SHOP_CAP, under.text   # $30 budget < $40 paid
    assert _get("ads", ad["id"], admin)["lastModified"] == raised.json()["ad"]["lastModified"]


def test_a_fully_covered_shop_ad_takes_a_typed_budget_but_never_below_company_money(admin):
    customer_id = _customer(admin)
    due_id = _receipt(customer_id, 100, admin, paid=False)["id"]
    ad = _linked_shop_ad(admin, customer_id, due_id, 100)
    covered = client.post(f"/api/receipts/{due_id}/company-coverages", json={
        "amountMinorUSD": 10000, "idempotencyKey": f"r5xmain-cover-{due_id}",
        "expectedLastModified": _get("receipts", due_id, admin)["lastModified"],
        "reason": "Company absorbs the debt"}, cookies=admin)
    assert covered.status_code == 200, covered.text
    ad = _get("ads", ad["id"], admin)
    assert ad["data"]["dueAllocations"] == [] and ad["data"]["receiptId"] == due_id
    assert ad["data"]["companyFundingAllocations"] == [{"receiptId": due_id, "amountUSD": 100.0}]

    raised = _mutate("update", ad["id"], {"collectionPayments": [_row(750, 5)]}, admin, ad["lastModified"])
    assert raised.status_code == 200, raised.text
    data = raised.json()["ad"]["data"]
    assert data["amountUSD"] == 150                                # was $100 since round 5 (#128)
    assert data["receiptId"] == due_id and data["companyFundingAllocations"] == [{"receiptId": due_id, "amountUSD": 100.0}]

    lowered = _mutate("update", ad["id"], {"collectionPayments": [_row(250, 5)]}, admin, raised.json()["ad"]["lastModified"])
    assert lowered.status_code == 409 and lowered.json()["detail"].startswith(BUDGET), lowered.text
    assert _get("ads", ad["id"], admin)["data"]["amountUSD"] == 150


def test_the_form_cannot_lower_a_manual_shop_ad_below_its_company_money(admin):
    ad = _manual_shop_ad(admin, 500)                               # $100
    _legacy_patch(ad["id"], {"companyDirectCoverageUSD": 100.0})
    ad = _get("ads", ad["id"], admin)
    lowered = _mutate("update", ad["id"], _form_save(ad, [_row(250, 5)]), admin, ad["lastModified"])
    assert lowered.status_code == 409 and lowered.json()["detail"].startswith(BUDGET), lowered.text   # was 200 at $100
    raised = _mutate("update", ad["id"], _form_save(ad, [_row(600, 5)]), admin, ad["lastModified"])
    assert raised.status_code == 200, raised.text
    assert raised.json()["ad"]["data"]["amountUSD"] == 120


def test_rows_echo_the_budget_only_within_their_own_rounding():
    echo = main._financial_rows_echo_budget
    payments, rows_minor = main._financial_collection_payments([_row(291.59, 4.83)])
    assert rows_minor == 6039                                      # 60.3706 rounded up, plus the historical cent
    assert echo(payments, rows_minor, 6037) and echo(payments, rows_minor, 6039)
    assert not echo(payments, rows_minor, 6036) and not echo(payments, rows_minor, 6040)
    payments, rows_minor = main._financial_collection_payments([_row(100, 5, "Cash (USD)") | {"rate": 5}])
    assert rows_minor == 10000 and echo(payments, rows_minor, 10000) and not echo(payments, rows_minor, 2000)


# ---- review: legacy shapes and edits that leave the rows out -----------------------------------

LEGACY_TOP_UP = [{"amount": 10.0, "extendDays": 0, "date": "2026-06-01T00:00:00.000Z"}]
LEGACY_USD_ROW = {"method": "Cash (USD)", "amount": 10.0, "rate": 0.001, "rate2": 0.0, "collectionType": "office",
                  "deliveryPersonId": ""}   # Rate 2 left at 0: stored before the server checked rows


def test_an_untouched_save_never_drops_a_top_up_local_mode_put_on_a_manual_shop_ad(admin):
    ad = _manual_shop_ad(admin, 100)                               # rows: $20
    _legacy_patch(ad["id"], {"topUps": LEGACY_TOP_UP, "amountUSD": 30.0, "amountLocal": 150.0, "initialAmountUSD": 20.0})
    ad = _get("ads", ad["id"], admin)

    same = _mutate("update", ad["id"], {**_form_save(ad, [_row(100, 5)]), "notes": "dates only"}, admin, ad["lastModified"])
    assert same.status_code == 200, same.text
    data = same.json()["ad"]["data"]
    assert data["amountUSD"] == 30 and data["initialAmountUSD"] == 20   # the rows' $20 took the $10 top-up off
    assert data["collectionPayments"] == [_stored_row(100, 5)] and data["topUps"] == LEGACY_TOP_UP

    method = _mutate("update", ad["id"], _form_save(same.json()["ad"], [_row(100, 5, "Libyana") | {"rate": 0.7}]), admin,
                     same.json()["ad"]["lastModified"])
    assert method.status_code == 200, method.text                 # the planned method changes, the debt does not
    assert method.json()["ad"]["data"]["amountUSD"] == 30 and method.json()["ad"]["data"]["paymentMethod"] == "Libyana"

    typed = _mutate("update", ad["id"], _form_save(method.json()["ad"], [_row(200, 5)]), admin, method.json()["ad"]["lastModified"])
    assert typed.status_code == 200, typed.text                   # a typed total is the budget, as local mode saves it
    assert typed.json()["ad"]["data"]["amountUSD"] == 40 and typed.json()["ad"]["data"]["initialAmountUSD"] == 30


def test_an_untouched_save_of_a_kept_debt_at_a_legacy_rate_below_one_keeps_it(admin):
    ad = _manual_shop_ad(admin, 100)
    _legacy_patch(ad["id"], {"exchangeRate": 0.001, "amountUSD": 60.37, "amountLocal": 0.06, "initialAmountUSD": 60.37,
                             "collectionPayments": [], "paymentMethod": ""})
    ad = _get("ads", ad["id"], admin)
    assert _round_trip_row(ad)["amount"] == 0.06                    # 0.06 LYD at 0.001 is $60.00
    saved = _mutate("update", ad["id"], _form_save(ad, [_round_trip_row(ad)]), admin, ad["lastModified"])
    assert saved.status_code == 200, saved.text
    assert saved.json()["ad"]["data"]["amountUSD"] == 60.37         # was $60.00


def test_an_edit_that_leaves_the_rows_out_keeps_them_and_the_budget(admin):
    ad = _manual_shop_ad(admin, 101.85)                            # $20.38
    saved = _mutate("update", ad["id"], {"notes": "API edit"}, admin, ad["lastModified"])
    assert saved.status_code == 200, saved.text
    data = saved.json()["ad"]["data"]
    assert data["amountUSD"] == 20.38 and data["notes"] == "API edit"
    assert data["collectionPayments"] == [_stored_row(101.85, 5)] and data["paymentMethod"] == "Cash (LYD)"   # were [] and ""


def test_a_legacy_row_the_server_now_refuses_never_blocks_an_edit_of_its_ad(admin):
    ad = _manual_shop_ad(admin, 100)
    _legacy_patch(ad["id"], {"collectionPayments": [_stored_row(100, 5), LEGACY_USD_ROW]})
    ad = _get("ads", ad["id"], admin)
    sent_back = [_row(100, 5), {**LEGACY_USD_ROW, "rate": 0, "rate2": 0}]   # as the form shows that row (Rate 1 0)

    typed = _mutate("update", ad["id"], _form_save(ad, [_row(100, 5), {**LEGACY_USD_ROW, "amount": 20, "rate2": 0}]),
                    admin, ad["lastModified"])
    assert typed.status_code == 400 and typed.json()["detail"] == "Invalid collection payment", typed.text   # as at creation
    same = _mutate("update", ad["id"], {**_form_save(ad, sent_back), "notes": "dates only"}, admin, ad["lastModified"])
    assert same.status_code == 200, same.text                     # was 400 on every save of this ad
    data = same.json()["ad"]["data"]
    assert data["amountUSD"] == 20 and data["notes"] == "dates only" and data["collectionPayments"] == []   # dropped, as before

    other = _manual_shop_ad(admin, 100)
    _legacy_patch(other["id"], {"collectionPayments": [LEGACY_USD_ROW]})
    other = _get("ads", other["id"], admin)
    left_out = _mutate("update", other["id"], {"notes": "API edit"}, admin, other["lastModified"])
    assert left_out.status_code == 200, left_out.text
    assert left_out.json()["ad"]["data"]["amountUSD"] == 20 and left_out.json()["ad"]["data"]["collectionPayments"] == []


def test_rows_priced_like_the_ones_the_form_opened_with_echo_any_budget():
    echo, price = main._financial_rows_echo_budget, main._financial_collection_payments
    payments, rows_minor = price([_row(100, 5)])
    legacy = {"collectionPayments": [_stored_row(100, 5)], "amountUSD": 30.0}
    assert echo(payments, rows_minor, 3000, legacy, price) and not echo(payments, rows_minor, 3000)
    assert not echo(*price([_row(100.5, 5)]), 3000, legacy, price)     # $20.11: a new total
    kept = {"collectionPayments": [], "amountLocal": 0.06, "exchangeRate": 0.001}
    assert echo(*price([_row(0.06, 0.001)]), 6037, kept, price) and not echo(*price([_row(0.07, 0.001)]), 6037, kept, price)
    assert main._financial_kept_rows({"collectionPayments": "junk"}, price) == []
