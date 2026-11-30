"""Bug hunt b17: company debt coverage on old stored rows.

1. An older Delivered receipt saved without ``debtAmountUSD`` carries the
   customer's remaining debt only in its stored ``customerOutstandingUSD``:
   nothing can derive it (``receipt_customer_outstanding_minor`` is None) and
   its ``amountUSD`` is the cash the driver collected. Receipt-level company
   coverage re-derived the figure after the coverage as
   ``gross - covered - collected`` with gross = that same cash, so every
   partial coverage wrote 0 and the rest of the debt vanished. The read before
   it clamped the stored figures by the collected cash, so the server refused
   (409) amounts the receipt screen offers.
2. One malformed legacy row (``amountUSD: "N/A"``) turned the legacy-link gap
   scan and the customer-explain diagnostic into a 400 for the whole survey.

Real routes throughout. The old stored shapes cannot be produced by the
current routes, so they are written directly, exactly as the old code saved
them (docs/DATA_COMPATIBILITY.md, checklist item 4).

Run with: PYTHONPATH=. pytest server/test_bug_hunt_debt_coverage_legacy.py -v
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
from server.financial_compatibility import receipt_customer_outstanding_minor
from server.main import app
from server.security import PBKDF2_ITERATIONS_DEFAULT, hash_password, new_id

client = TestClient(app, headers={"Origin": "http://testserver"})
EMAIL = "b17-debt-coverage-legacy-admin@tests.albayanhub.com"
PASSWORD = "B17DebtCoverageLegacy123!Secure"
GAP_SCAN_URL = "/api/admin/company-coverage/legacy-link-gap-scan"
K = "-b17-key-0001"


@pytest.fixture(scope="module")
def admin():
    init_db()
    hashed = hash_password(PASSWORD, iterations=PBKDF2_ITERATIONS_DEFAULT)
    now = now_ms()
    with db_conn() as conn:
        if not conn.execute(text("SELECT id FROM users WHERE lower(email)=lower(:e)"), {"e": EMAIL}).first():
            conn.execute(text(
                "INSERT INTO users (id,name,email,role,permissions_json,password_hash,password_salt,"
                "password_algo,password_iterations,deleted,created_at,created_by,last_modified) VALUES "
                "(:id,'B17 Coverage Admin',:email,'Admin',:perm,:hash,:salt,:algo,:it,false,:now,NULL,:now)"),
                {"id": new_id("user"), "email": EMAIL, "perm": json_dumps({}), "hash": hashed.hash_hex,
                 "salt": hashed.salt_hex, "algo": hashed.algo, "it": hashed.iterations, "now": now})
    response = client.post("/api/auth/login", json={"email": EMAIL, "password": PASSWORD})
    assert response.status_code == 200, response.text
    cookies = {"albayan_session": response.cookies.get("albayan_session")}
    client.cookies.clear()
    return cookies


def _phone(value):
    return f"09{int.from_bytes(hashlib.sha256(value.encode()).digest()[:8], 'big') % 100_000_000:08d}"


def _create(collection, entity_id, data, admin):
    response = client.post(f"/api/collections/{collection}", json={"id": entity_id, "data": data}, cookies=admin)
    assert response.status_code == 200, response.text
    return response.json()


def _get(collection, entity_id, admin):
    response = client.get(f"/api/collections/{collection}/{entity_id}", cookies=admin)
    assert response.status_code == 200, response.text
    return response.json()


def _stored(collection, entity_id):
    with db_conn() as conn:
        row = conn.execute(text("SELECT data_json FROM entities WHERE type=:t AND id=:id"),
                           {"t": collection, "id": entity_id}).mappings().first()
    return json_loads(row["data_json"])


def _legacy_patch(collection, entity_id, patch, drop=()):
    """Write the stored shape the OLD code left behind (no new timestamp, as a raw old row)."""
    data = _stored(collection, entity_id)
    data.update(patch)
    for key in drop:
        data.pop(key, None)
    with db_conn() as conn:
        conn.execute(text("UPDATE entities SET data_json=:d WHERE type=:t AND id=:id"),
                     {"d": json_dumps(data), "t": collection, "id": entity_id})


def _row(collection, entity_id, data):
    """Insert an old row as raw stored JSON, bypassing every modern create check."""
    now = now_ms()
    data = {**data, "id": entity_id, "_created": now, "_lastModified": now, "_deleted": False}
    with db_conn() as conn:
        conn.execute(text(
            "INSERT INTO entities (type,id,data_json,deleted,created_at,created_by,last_modified) "
            "VALUES (:type,:id,:data,false,:now,NULL,:now)"),
            {"type": collection, "id": entity_id, "data": json_dumps(data), "now": now})


def _cover(receipt_id, amount_minor, key, admin):
    expected = _get("receipts", receipt_id, admin)["lastModified"]
    return client.post(f"/api/receipts/{receipt_id}/company-coverages", json={
        "amountMinorUSD": amount_minor, "idempotencyKey": key + K, "expectedLastModified": expected,
        "reason": "Company absorbs the debt"}, cookies=admin)


def _rows(ad, field):
    return {row["receiptId"]: round(row["amountUSD"] * 100) for row in ad.get(field) or []}


def _covered_finished_ad(tag, cover_minor, admin):
    """A stopped $100 In-Shop ad due on its own $100 office receipt R, company covers ``cover_minor`` through R."""
    c, r, a = f"b17_c{tag}", f"b17_r{tag}", f"b17_a{tag}"
    _create("customers", c, {"name": c, "phones": [_phone(c)]}, admin)
    _create("receipts", r, {
        "recordType": "receipt", "customerId": c, "amountUSD": 100, "amountLocal": 500,
        "debtAmountUSD": 100, "debtAmountLocal": 500, "exchangeRate": 5, "status": "Not Paid",
        "isPaid": False, "deliveryStatus": "Office", "statusDetail": {"notPaidCollection": "office"}}, admin)
    made = client.post("/api/ads/mutate", json={"action": "create", "adId": a, "idempotencyKey": f"{a}-create" + K, "data": {
        "customerId": c, "paymentStatus": "not_paid", "collectionMethod": "in_shop", "exchangeRate": 5,
        "receiptId": r, "dueAllocations": [{"receiptId": r, "amountUSD": 100}], "receiptAllocations": []}}, cookies=admin)
    assert made.status_code == 200, made.text
    stop = client.post(f"/api/ads/{a}/stop", json={
        "spentMinorUSD": 10000, "customerInformed": True, "idempotencyKey": f"{a}-stop" + K,
        "expectedLastModified": made.json()["ad"]["lastModified"]}, cookies=admin)
    assert stop.status_code == 200, stop.text
    first = _cover(r, cover_minor, f"{a}-first", admin)
    assert first.status_code == 200, first.text
    return r, a


def _assert_record_in_step(coverage, amount_minor, outstanding_before, covered_before):
    """The coverage ledger line moves exactly the covered cents from the customer to the company."""
    data = coverage["data"]
    assert data["amountMinorUSD"] == amount_minor
    assert data["customerOutstandingBeforeMinorUSD"] == outstanding_before
    assert data["customerOutstandingAfterMinorUSD"] == outstanding_before - amount_minor
    assert data["companyCoveredBeforeMinorUSD"] == covered_before
    assert data["companyCoveredAfterMinorUSD"] == covered_before + amount_minor


# 1 -- the summary is the only record of the debt ---------------------------------------------------------------


def test_partial_coverage_keeps_the_rest_of_a_stored_only_debt(admin):
    """Covering $10 of an old Delivered receipt that owed $60 only in its stored summary wrote 0 instead of 50."""
    r, a = _covered_finished_ad("1", 4000, admin)           # stored: covered 40, outstanding 60; ad due 60 + company 40
    # The stored shape test_company_coverage_stop.py test 37a protects on the release side.
    _legacy_patch("receipts", r, {"deliveryStatus": "Delivered", "debtAmountUSD": None})
    before = _stored("receipts", r)
    assert receipt_customer_outstanding_minor(before) is None   # nothing can derive this debt
    assert (before["companyCoveredUSD"], before["customerOutstandingUSD"]) == (40, 60)

    covered = _cover(r, 1000, "b17-r1-c1", admin)
    assert covered.status_code == 200, covered.text
    stored = _stored("receipts", r)
    assert stored["companyCoveredUSD"] == 50 and stored["customerOutstandingUSD"] == 50
    assert stored["status"] == "Not Paid" and stored["isPaid"] is False and stored["amountUSD"] == 100
    assert stored.get("debtAmountUSD") is None                  # the missing debt is never guessed
    shown = _get("receipts", r, admin)["data"]
    assert shown["companyCoveredUSD"] == 50 and shown["customerOutstandingUSD"] == 50
    ad = _get("ads", a, admin)["data"]
    assert _rows(ad, "dueAllocations") == {r: 5000} and _rows(ad, "companyFundingAllocations") == {r: 5000}
    _assert_record_in_step(covered.json()["coverage"], 1000, 6000, 4000)

    # The rest stays coverable, to the cent and no further.
    assert _cover(r, 5001, "b17-r1-over", admin).status_code == 409
    rest = _cover(r, 5000, "b17-r1-c2", admin)
    assert rest.status_code == 200, rest.text
    stored = _stored("receipts", r)
    assert stored["companyCoveredUSD"] == 100 and stored["customerOutstandingUSD"] == 0
    _assert_record_in_step(rest.json()["coverage"], 5000, 5000, 5000)
    assert _cover(r, 1, "b17-r1-more", admin).status_code == 409


def test_underpaid_old_delivery_keeps_its_shortfall_in_step(admin):
    """An old UNDERPAID delivery ($100 debt, $40 covered, $50 collected, $10 owed): covering $5 wrote 0 instead of 5."""
    r, a = _covered_finished_ad("2", 4000, admin)
    _legacy_patch("receipts", r, {
        "deliveryStatus": "Delivered", "statusDetail": {"notPaidCollection": "delivery"},
        "amountUSD": 50, "amountLocal": 250, "paymentResult": "UNDERPAID", "amountCollectedFromCustomer": 250,
        "customerOutstandingUSD": 10,
    }, drop=("debtAmountUSD", "debtAmountLocal"))
    _legacy_patch("ads", a, {"receiptAllocations": [{"receiptId": r, "amountUSD": 50}],
                             "dueAllocations": [{"receiptId": r, "amountUSD": 10}]})
    assert receipt_customer_outstanding_minor(_stored("receipts", r)) is None

    covered = _cover(r, 500, "b17-r2-c1", admin)
    assert covered.status_code == 200, covered.text
    stored = _stored("receipts", r)
    assert stored["companyCoveredUSD"] == 45 and stored["customerOutstandingUSD"] == 5
    assert stored["amountUSD"] == 50 and stored["status"] == "Not Paid"     # the collected cash is untouched
    ad = _get("ads", a, admin)["data"]
    assert _rows(ad, "dueAllocations") == {r: 500} and _rows(ad, "companyFundingAllocations") == {r: 4500}
    assert _rows(ad, "receiptAllocations") == {r: 5000}
    _assert_record_in_step(covered.json()["coverage"], 500, 1000, 4000)


def test_stored_only_debt_accepts_the_amount_the_screen_offers(admin):
    """$100 debt, $20 covered, $30 collected, $50 owed: the screen offers $50 but $20 was refused (409), clamped by the cash."""
    r, a = _covered_finished_ad("3", 2000, admin)
    _legacy_patch("receipts", r, {
        "deliveryStatus": "Delivered", "statusDetail": {"notPaidCollection": "delivery"},
        "amountUSD": 30, "amountLocal": 150, "paymentResult": "UNDERPAID", "amountCollectedFromCustomer": 150,
        "customerOutstandingUSD": 50,
    }, drop=("debtAmountUSD", "debtAmountLocal"))
    _legacy_patch("ads", a, {"receiptAllocations": [{"receiptId": r, "amountUSD": 30}],
                             "dueAllocations": [{"receiptId": r, "amountUSD": 50}]})
    # What every screen reads (and _getCompanyCoverableOutstandingUSD offers): the stored $50.
    assert _get("receipts", r, admin)["data"]["customerOutstandingUSD"] == 50

    covered = _cover(r, 2000, "b17-r3-c1", admin)
    assert covered.status_code == 200, covered.text
    stored = _stored("receipts", r)
    assert stored["companyCoveredUSD"] == 40 and stored["customerOutstandingUSD"] == 30
    ad = _get("ads", a, admin)["data"]
    assert _rows(ad, "dueAllocations") == {r: 3000} and _rows(ad, "companyFundingAllocations") == {r: 4000}
    _assert_record_in_step(covered.json()["coverage"], 2000, 5000, 2000)

    assert _cover(r, 3001, "b17-r3-over", admin).status_code == 409
    rest = _cover(r, 3000, "b17-r3-c2", admin)
    assert rest.status_code == 200, rest.text
    stored = _stored("receipts", r)
    assert stored["companyCoveredUSD"] == 70 and stored["customerOutstandingUSD"] == 0
    ad = _get("ads", a, admin)["data"]
    # conservation: the receipt's company share is exactly the company money on its ad
    assert _rows(ad, "dueAllocations") == {} and _rows(ad, "companyFundingAllocations") == {r: 7000}


def test_delivered_receipt_with_its_debt_still_derives_the_outstanding(admin):
    """Guard: with debtAmountUSD stored the derivation (not a stale stored summary) still decides the figures."""
    r, a = _covered_finished_ad("4", 2000, admin)
    _legacy_patch("receipts", r, {
        "deliveryStatus": "Delivered", "statusDetail": {"notPaidCollection": "delivery"},
        "amountUSD": 30, "amountLocal": 150, "paymentResult": "UNDERPAID", "amountCollectedFromCustomer": 150,
        "customerOutstandingUSD": 10,                          # stale: the debt says 100 - 20 - 30 = 50
    })
    assert receipt_customer_outstanding_minor(_stored("receipts", r), collected_minor=3000) == 5000
    covered = _cover(r, 2000, "b17-r4-c1", admin)
    assert covered.status_code == 200, covered.text
    stored = _stored("receipts", r)
    assert stored["companyCoveredUSD"] == 40 and stored["customerOutstandingUSD"] == 30
    _assert_record_in_step(covered.json()["coverage"], 2000, 5000, 2000)
    assert _cover(r, 3001, "b17-r4-over", admin).status_code == 409


# 2 -- one malformed legacy row never hides the rest of a diagnostic ---------------------------------------------


def test_one_malformed_legacy_row_does_not_abort_the_gap_scan(admin):
    """One legacy paid ad with amountUSD 'N/A' on a Paid receipt turned the whole legacy-link gap scan into a 400."""
    first = client.get(GAP_SCAN_URL, cookies=admin)
    assert first.status_code == 200, first.text
    before = first.json()
    _row("customers", "b17_gc1", {"name": "b17_gc1", "phones": []})
    paid = {"recordType": "receipt", "customerId": "b17_gc1", "status": "Paid", "isPaid": True, "exchangeRate": 5}
    # A healthy legacy gap: a rowless ad committing $167.70 against a $90 Paid receipt.
    _row("receipts", "b17_gr1", {**paid, "amountUSD": 90.0, "amountLocal": 450.0})
    _row("ads", "b17_ga1", {"recordType": "ad", "customerId": "b17_gc1", "amountUSD": 167.70, "status": "Completed",
                            "paymentStatus": "not_paid", "isPaid": False, "fundingReceiptId": "b17_gr1"})
    # The corrupt one: imports and old data keep non-numeric text in money fields.
    _row("receipts", "b17_gr2", {**paid, "amountUSD": 50.0, "amountLocal": 250.0})
    _row("ads", "b17_ga2", {"recordType": "ad", "customerId": "b17_gc1", "amountUSD": "N/A", "status": "Completed",
                            "paymentStatus": "paid", "fundingReceiptId": "b17_gr2"})

    response = client.get(GAP_SCAN_URL, cookies=admin)
    assert response.status_code == 200, response.text
    after = response.json()
    assert after["affectedReceiptCount"] - before["affectedReceiptCount"] == 1
    assert round(after["totalGapUSD"] - before["totalGapUSD"], 2) == 77.70
    assert after["unreadableReceiptCount"] == before.get("unreadableReceiptCount", 0) + 1
    assert "b17_gr2" in after["unreadableReceiptIds"] or len(after["unreadableReceiptIds"]) >= 20  # the list is capped
    assert "b17_gr2" not in {item["receiptId"] for item in after["examples"]}


def test_one_malformed_row_does_not_abort_the_customer_explanation(admin):
    """A malformed Not Paid finished ad or a malformed receipt turned the customer-explain diagnostic into a 400."""
    cid = "b17_ec1"
    _row("customers", cid, {"name": cid, "phones": []})
    finished = {"recordType": "ad", "customerId": cid, "status": "Completed", "paymentStatus": "not_paid",
                "isPaid": False, "collectionMethod": "in_shop", "receiptAllocations": [], "dueAllocations": []}
    _row("ads", "b17_ea1", {**finished, "amountUSD": 40.0})        # $40 spent, backed by nothing: coverable
    _row("ads", "b17_ea2", {**finished, "amountUSD": "N/A"})
    unpaid = {"recordType": "receipt", "customerId": cid, "status": "Not Paid", "isPaid": False,
              "exchangeRate": 5, "statusDetail": {"notPaidCollection": "office"}}
    _row("receipts", "b17_er1", {**unpaid, "amountUSD": "N/A"})
    _row("receipts", "b17_er2", {**unpaid, "amountUSD": 25.0, "amountLocal": 125.0})

    response = client.get(f"/api/admin/company-coverage/customer-explain/{cid}", cookies=admin)
    assert response.status_code == 200, response.text
    body = response.json()
    ads = {item["adId"]: item for item in body["ads"]}
    assert (ads["b17_ea1"]["reason"], ads["b17_ea1"]["coverableUSD"]) == ("coverable", 40.0)
    assert (ads["b17_ea2"]["reason"], ads["b17_ea2"]["coverableUSD"]) == ("unreadable_stored_money", 0.0)
    assert ads["b17_ea2"]["amountUSD"] == "N/A"                 # reported as stored, never turned into zero money
    assert body["coverableAdDebtUSD"] == 40.0
    receipts = {item["receiptId"]: item for item in body["receipts"]}
    assert receipts["b17_er1"]["capacityUSD"] is None and receipts["b17_er1"]["unreadableStoredMoney"] is True
    assert receipts["b17_er2"]["capacityUSD"] == 25.0 and receipts["b17_er2"]["unreadableStoredMoney"] is False
    assert body["coverableReceiptCount"] == 1                    # the unreadable receipt cannot be covered either
