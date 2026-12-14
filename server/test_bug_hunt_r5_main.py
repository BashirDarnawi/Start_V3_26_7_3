"""Bug hunt round 5, server/main.py.

126. POST /api/receipts/{id}/settle and /unsettle skipped the oversized-record guard that create,
     PATCH and /api/ads/mutate apply: a receipts.edit account could store a megabyte of junk keys
     in one receipt through the convenience routes the receipt form uses. Both answer 413 now,
     before anything is written.
128. A Not Paid In Shop ad funded by a paid row plus an unpaid receipt R could no longer be edited
     once the company covered R in full: its due row became a company row on R while receiptId
     still named R, so every edit (a note, an end date) fell to the manual branch and was refused
     (400 "This unpaid ad cannot use receipt funding"). It is now edited like a kept debt: the paid
     rows are checked, the budget is kept, and the paid share stays capped at budget - company.
129. The same covered shape lost its link: an ordinary edit (or a relink of another row) saved
     receiptId "" although the ad's company rows still sit on R, so a later stop or refund below
     the company share was refused (409) until R was settled. The link to R is kept now, unless the
     edit clears it (to delete R) or moves the ad to another customer: a link kept across that move
     let a low stop put the returned cents on the first customer's receipt.

Users are made here with unique emails; every record made here is soft-deleted at the end.
Run: python -m pytest server/test_bug_hunt_r5_main.py -q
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

client = TestClient(main.app, headers={"Origin": "http://testserver"}, client=("192.0.2.95", 50000))
PW = "BugHuntR5MainPassword1!"
TAG = secrets.token_hex(4)
_MADE: list[tuple[str, str]] = []
UNTIED = "Company money on this ad cannot be returned automatically"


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
    email = f"r5main-admin-{TAG}@tests.albayanhub.com"
    with db_conn() as conn:
        conn.execute(
            text("INSERT INTO users (id,name,email,role,permissions_json,password_hash,password_salt,"
                 "password_algo,password_iterations,deleted,created_at,created_by,last_modified) "
                 "VALUES (:id,'R5 Main Admin',:email,'Admin',:perm,:h,:s,:a,:i,false,:t,NULL,:t)"),
            {"id": new_id("user"), "email": email, "perm": json_dumps({}), "h": pw.hash_hex,
             "s": pw.salt_hex, "a": pw.algo, "i": pw.iterations, "t": stamp},
        )
    yield _login(email)
    with db_conn() as conn:
        for collection, entity_id in _MADE:
            conn.execute(text("UPDATE entities SET deleted = true WHERE type = :t AND id = :id"),
                         {"t": collection, "id": entity_id})


def _id(kind: str) -> str:
    return f"r5main_{kind}_{secrets.token_hex(4)}"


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


def _receipt(customer_id: str, amount: float, admin, *, paid: bool) -> dict:
    data = {"recordType": "receipt", "customerId": customer_id, "amountUSD": amount, "amountLocal": amount * 5,
            "exchangeRate": 5, "deliveryStatus": "Office"}
    if paid:
        data.update({"status": "Paid", "isPaid": True, "payments": []})
    else:
        data.update({"status": "Not Paid", "isPaid": False, "debtAmountUSD": amount, "debtAmountLocal": amount * 5,
                     "statusDetail": {"notPaidCollection": "office"}})
    return _create("receipts", data, admin)


def _mutate(action: str, ad_id: str, data: dict, admin, expected: int | None = None):
    body = {"action": action, "adId": ad_id, "idempotencyKey": f"r5main-{secrets.token_hex(8)}", "data": data}
    if expected is not None:
        body["expectedLastModified"] = expected
    return client.post("/api/ads/mutate", json=body, cookies=admin)


def _covered_shop_ad(admin, *, paid: float, due: float) -> tuple[str, str, str, dict]:
    """Not Paid + In Shop ad: ``paid`` from a paid receipt P plus ``due`` on unpaid R, then R covered in full."""
    customer_id = _customer(admin)
    paid_id = _receipt(customer_id, paid, admin, paid=True)["id"] if paid else ""
    due_id = _receipt(customer_id, due, admin, paid=False)["id"]
    ad_id = _id("ad")
    created = _mutate("create", ad_id, {
        "customerId": customer_id, "paymentStatus": "not_paid", "collectionMethod": "in_shop", "exchangeRate": 5,
        "receiptId": due_id, "dueAllocations": [{"receiptId": due_id, "amountUSD": due}],
        "receiptAllocations": [{"receiptId": paid_id, "amountUSD": paid}] if paid else []}, admin)
    assert created.status_code == 200, created.text
    _MADE.append(("ads", ad_id))
    covered = client.post(f"/api/receipts/{due_id}/company-coverages", json={
        "amountMinorUSD": round(due * 100), "idempotencyKey": f"r5main-cover-{due_id}",
        "expectedLastModified": _get("receipts", due_id, admin)["lastModified"],
        "reason": "Company absorbs the debt"}, cookies=admin)
    assert covered.status_code == 200, covered.text
    ad = _get("ads", ad_id, admin)
    # The shape receipt coverage leaves: no due row, the money now a company row on R, still linked to R.
    assert ad["data"]["dueAllocations"] == [] and ad["data"]["receiptId"] == due_id
    assert ad["data"]["companyFundingAllocations"] == [{"receiptId": due_id, "amountUSD": float(due)}]
    return customer_id, paid_id, due_id, ad


def _stop(ad: dict, spent_minor: int, admin):
    return client.post(f"/api/ads/{ad['id']}/stop", json={
        "spentMinorUSD": spent_minor, "customerInformed": True, "idempotencyKey": f"r5main-stop-{secrets.token_hex(6)}",
        "expectedLastModified": ad["lastModified"]}, cookies=admin)


# ---- 126. settle / unsettle refuse an oversized receipt body ---------------------------------

def _junk() -> dict:
    return {f"junk{index}": "x" * 10_000 for index in range(120)}   # 1.2M characters, the guard allows 1M


def test_settle_refuses_an_oversized_receipt_body_and_stores_nothing(admin):
    receipt = _receipt(_customer(admin), 20, admin, paid=False)
    refused = client.post(f"/api/receipts/{receipt['id']}/settle", json={
        "idempotencyKey": f"r5main-settle-{receipt['id']}", "expectedLastModified": receipt["lastModified"],
        "data": {"status": "Paid", "isPaid": True, **_junk()}}, cookies=admin)
    assert refused.status_code == 413, refused.text[:300]
    stored = _get("receipts", receipt["id"], admin)
    assert stored["data"]["status"] == "Not Paid" and not any(key.startswith("junk") for key in stored["data"])
    assert stored["lastModified"] == receipt["lastModified"]
    saved = client.post(f"/api/receipts/{receipt['id']}/settle", json={       # a real settlement still saves
        "idempotencyKey": f"r5main-settle-ok-{receipt['id']}", "expectedLastModified": receipt["lastModified"],
        "data": {"status": "Paid", "isPaid": True, "notes": "paid in the shop"}}, cookies=admin)
    assert saved.status_code == 200, saved.text
    assert saved.json()["receipt"]["data"]["status"] == "Paid"


def test_unsettle_refuses_an_oversized_receipt_body_and_stores_nothing(admin):
    receipt = _receipt(_customer(admin), 20, admin, paid=True)
    refused = client.post(f"/api/receipts/{receipt['id']}/unsettle", json={
        "idempotencyKey": f"r5main-unsettle-{receipt['id']}", "expectedLastModified": receipt["lastModified"],
        "data": {"status": "Not Paid", "isPaid": False, **_junk()}}, cookies=admin)
    assert refused.status_code == 413, refused.text[:300]
    stored = _get("receipts", receipt["id"], admin)
    assert stored["data"]["status"] == "Paid" and not any(key.startswith("junk") for key in stored["data"])
    assert stored["lastModified"] == receipt["lastModified"]
    saved = client.post(f"/api/receipts/{receipt['id']}/unsettle", json={     # a real conversion still saves
        "idempotencyKey": f"r5main-unsettle-ok-{receipt['id']}", "expectedLastModified": receipt["lastModified"],
        "data": {"status": "Not Paid", "isPaid": False, "statusDetail": {"notPaidCollection": "office"}}},
        cookies=admin)
    assert saved.status_code == 200, saved.text
    assert saved.json()["receipt"]["data"]["status"] == "Not Paid"


# ---- 128. a covered ad with paid rows stays editable -----------------------------------------

def test_a_fully_covered_shop_ad_with_paid_rows_can_still_be_edited(admin):
    customer_id, paid_id, due_id, ad = _covered_shop_ad(admin, paid=40, due=60)
    assert ad["data"]["receiptAllocations"] == [{"receiptId": paid_id, "amountUSD": 40.0}]

    noted = _mutate("update", ad["id"], {"notes": "No money change"}, admin, ad["lastModified"])
    assert noted.status_code == 200, noted.text          # was 400 "This unpaid ad cannot use receipt funding"
    saved = noted.json()["ad"]
    assert saved["data"]["amountUSD"] == 100 and saved["data"]["notes"] == "No money change"
    assert saved["data"]["receiptAllocations"] == [{"receiptId": paid_id, "amountUSD": 40.0}]
    assert saved["data"]["companyFundingAllocations"] == [{"receiptId": due_id, "amountUSD": 60.0}]
    assert saved["data"]["dueAllocations"] == [] and saved["data"]["receiptId"] == due_id

    # The Edit Ad form's save once the user clears the unpaid receipt: no due row, the paid row echoed.
    form = _mutate("update", ad["id"], {
        "customerId": customer_id, "paymentStatus": "not_paid", "collectionMethod": "in_shop", "status": "Active",
        "receiptId": "", "dueAllocations": [], "receiptAllocations": [{"receiptId": paid_id, "amountUSD": 40}],
        "endDate": "2027-01-31T00:00:00.000Z"}, admin, saved["lastModified"])
    assert form.status_code == 200, form.text
    saved = form.json()["ad"]
    assert saved["data"]["amountUSD"] == 100 and saved["data"]["endDate"] == "2027-01-31T00:00:00.000Z"
    assert saved["data"]["receiptAllocations"] == [{"receiptId": paid_id, "amountUSD": 40.0}]
    assert saved["data"]["companyFundingAllocations"] == [{"receiptId": due_id, "amountUSD": 60.0}]

    # The customer's share is still capped at budget - company: no extra paid row fits.
    extra_id = _receipt(customer_id, 10, admin, paid=True)["id"]
    over = _mutate("update", ad["id"], {"receiptAllocations": [
        {"receiptId": paid_id, "amountUSD": 40}, {"receiptId": extra_id, "amountUSD": 10}]}, admin, saved["lastModified"])
    assert over.status_code == 400 and "cannot exceed the ad amount" in over.text, over.text
    assert _get("ads", ad["id"], admin)["lastModified"] == saved["lastModified"]


def test_deleting_the_covered_receipt_can_unlink_a_covered_ad_with_paid_rows(admin):
    _, paid_id, due_id, ad = _covered_shop_ad(admin, paid=40, due=60)
    # The client's receipt delete first clears the ad's link (cleanupAdFundingLinks); that edit was refused too.
    unlink = _mutate("update", ad["id"], {"receiptId": ""}, admin, ad["lastModified"])
    assert unlink.status_code == 200, unlink.text
    saved = unlink.json()["ad"]["data"]
    assert saved["receiptId"] == "" and saved["amountUSD"] == 100     # an explicit unlink is honoured
    assert saved["receiptAllocations"] == [{"receiptId": paid_id, "amountUSD": 40.0}]
    deleted = client.delete(f"/api/collections/receipts/{due_id}", cookies=admin)
    assert deleted.status_code == 200, deleted.text
    after = _get("ads", ad["id"], admin)["data"]
    assert (after.get("companyFundingAllocations") or []) == []        # the server releases the company rows itself
    assert after["receiptAllocations"] == [{"receiptId": paid_id, "amountUSD": 40.0}] and after["amountUSD"] == 100


# ---- 129. a covered ad keeps its receipt link through an edit and a relink -------------------

def test_an_edit_keeps_the_covered_receipt_link_so_a_low_stop_still_works(admin):
    _, _, due_id, ad = _covered_shop_ad(admin, paid=0, due=100)
    noted = _mutate("update", ad["id"], {"notes": "x"}, admin, ad["lastModified"])
    assert noted.status_code == 200, noted.text
    saved = noted.json()["ad"]
    assert saved["data"]["receiptId"] == due_id            # was "" although the company row is still on R
    assert saved["data"]["companyFundingAllocations"] == [{"receiptId": due_id, "amountUSD": 100.0}]
    assert saved["data"]["amountUSD"] == 100

    stopped = _stop(saved, 7000, admin)
    assert stopped.status_code == 200, stopped.text        # was 409: the returned $30 had no receipt to go back to
    data = stopped.json()["ad"]["data"]
    assert data["companyFundingAllocations"] == [{"receiptId": due_id, "amountUSD": 70.0}]
    receipt = _get("receipts", due_id, admin)["data"]
    assert receipt["companyCoveredUSD"] == 70 and receipt["customerOutstandingUSD"] == 30


def test_an_edit_echoing_the_covered_receipt_keeps_the_link(admin):
    _, _, due_id, ad = _covered_shop_ad(admin, paid=0, due=100)
    echoed = _mutate("update", ad["id"], {"receiptId": due_id, "dueAllocations": [], "notes": "echo"}, admin,
                     ad["lastModified"])
    assert echoed.status_code == 200, echoed.text
    assert echoed.json()["ad"]["data"]["receiptId"] == due_id     # an echoed R saved "" too


def test_moving_a_covered_ad_to_another_customer_never_keeps_the_old_customers_receipt(admin):
    _, _, due_id, ad = _covered_shop_ad(admin, paid=0, due=100)
    moved = _mutate("update", ad["id"], {"customerId": _customer(admin)}, admin, ad["lastModified"])
    assert moved.status_code == 200, moved.text
    saved = moved.json()["ad"]
    assert saved["data"]["receiptId"] == ""                       # R belongs to the first customer
    stopped = _stop(saved, 7000, admin)                           # so the returned $30 cannot become that customer's debt
    assert stopped.status_code == 409 and UNTIED in stopped.text, stopped.text
    receipt = _get("receipts", due_id, admin)["data"]
    assert receipt["companyCoveredUSD"] == 100 and receipt["customerOutstandingUSD"] == 0


def test_a_relink_of_the_paid_row_keeps_the_covered_receipt_link(admin):
    customer_id, paid_id, due_id, ad = _covered_shop_ad(admin, paid=40, due=60)
    other_id = _receipt(customer_id, 40, admin, paid=True)["id"]
    relinked = _mutate("update", ad["id"], {
        "relinkReceiptOnly": True, "receiptAllocations": [{"receiptId": other_id, "amountUSD": 40}],
        "dueAllocations": []}, admin, ad["lastModified"])
    assert relinked.status_code == 200, relinked.text
    saved = relinked.json()["ad"]
    assert saved["data"]["receiptAllocations"] == [{"receiptId": other_id, "amountUSD": 40.0}]
    assert saved["data"]["receiptId"] == due_id            # was "": the company row on R lost its link
    assert saved["data"]["companyFundingAllocations"] == [{"receiptId": due_id, "amountUSD": 60.0}]

    stopped = _stop(saved, 5000, admin)
    assert stopped.status_code == 200, stopped.text        # was 409 while R stays unpaid
    assert stopped.json()["ad"]["data"]["companyFundingAllocations"] == [{"receiptId": due_id, "amountUSD": 50.0}]
    receipt = _get("receipts", due_id, admin)["data"]
    assert receipt["companyCoveredUSD"] == 50 and receipt["customerOutstandingUSD"] == 10


def test_the_covered_link_helper_names_only_a_live_link_holding_company_rows():
    ad = {"paymentStatus": "not_paid", "collectionMethod": "in_shop", "receiptId": "r1", "dueAllocations": [],
          "receiptAllocations": [{"receiptId": "p1", "amountUSD": 40}],
          "companyFundingAllocations": [{"receiptId": "r1", "amountUSD": 60}]}
    assert main._financial_shop_coverage_link(ad) == "r1"
    assert main._financial_shop_coverage_link({**ad, "companyFundingAllocations": []}) == ""   # an ordinary debt link
    assert main._financial_shop_coverage_link({**ad, "receiptId": ""}) == ""                   # a kept debt (receipt canceled)
    assert main._financial_shop_coverage_link({**ad, "receiptId": "p1"}) == ""                 # an old stamp of its own paid row
    assert main._financial_shop_coverage_link({**ad, "collectionMethod": "driver"}) == ""
    assert main._financial_shop_coverage_link({**ad, "paymentStatus": "paid"}) == ""
