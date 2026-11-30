"""Bug hunt (November 2026): a payment label sent as a list or an object slipped past the quote check.

validate_receipt_payment_rows answers 400 when a receipt's payment row value could break out of an
HTML attribute: older phone builds put the stored method and collection type inside value="..."
unescaped. Its _plain_label passed every value that was not a string, so a quote inside a list or an
object was saved as typed (sanitize_json strips only NUL, < and > from list items), and JavaScript
turns ['office" autofocus onfocus="x'] back into the very text the check refuses. One receipt holding
a list paymentMethod also stopped the current Receipts screen drawing once a payment filter was picked.

Run with:
  PYTHONPATH=. pytest server/test_bug_hunt_payment_label_xss.py -v
"""
import hashlib
import os
import shutil
import subprocess
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent.parent))
os.environ.setdefault("DATABASE_URL", "sqlite+pysqlite:///:memory:")

import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient
from sqlalchemy import text

from server.db import db_conn, init_db, json_dumps, now_ms
from server.main import app
from server.receipt_payment_rows import PAYMENT_ROW_FIELDS, validate_receipt_payment_rows
from server.security import PBKDF2_ITERATIONS_DEFAULT, hash_password, new_id

ROOT = Path(__file__).resolve().parent.parent
client = TestClient(app, headers={"Origin": "http://testserver"}, client=("192.0.2.120", 50000))
ADMIN_EMAIL = "label-xss-admin@tests.albayanhub.com"
ADMIN_PASSWORD = "Quiet-Ledger-Rows-8823"
CLERK_EMAIL = "label-xss-clerk@tests.albayanhub.com"
CLERK_PASSWORD = "Harbour-Lamp-4471"
CUSTOMER_ID = "label_xss_customer"

# The finder's payloads: each one is refused as a plain string (400) and was saved inside a list.
QUOTED_TYPE = 'office" autofocus onfocus="alert(1)'
QUOTED_METHOD = 'Cash" autofocus onfocus="alert(2)'
QUOTED_RECEIPT_METHOD = "Cash' onfocus='alert(3)"
ROW = {"method": "Cash (LYD)", "amount": 100, "rate": 1, "rate2": 9.7, "collectionType": "office"}


def _containers(value):
    """The shapes a JSON body can wrap a label in."""
    return [[value], ["Cash (LYD)", value], [[value]], {"label": value}, {"0": [value]}]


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
                "VALUES (:id,'Label Admin',:email,'Admin',:perms,:hash,:salt,:algo,:iterations,"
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


def _login(email: str, password: str) -> dict[str, str]:
    response = client.post("/api/auth/login", json={"email": email, "password": password})
    assert response.status_code == 200, response.text
    cookies = {"albayan_session": response.cookies.get("albayan_session")}
    client.cookies.clear()
    return cookies


@pytest.fixture(scope="module")
def actors():
    init_db()
    _ensure_admin()
    admin = _login(ADMIN_EMAIL, ADMIN_PASSWORD)
    made = client.post("/api/users", json={
        "name": "Label Clerk", "email": CLERK_EMAIL, "password": CLERK_PASSWORD, "role": "Employee",
        # A receipts clerk: the smallest grant the finder used (receipts.add creates, receipts.edit patches).
        "permissions": {"receipts": ["view", "add", "edit"]},
    }, cookies=admin)
    assert made.status_code == 200, made.text
    clerk = _login(CLERK_EMAIL, CLERK_PASSWORD)
    phone_suffix = int.from_bytes(hashlib.sha256(CUSTOMER_ID.encode("utf-8")).digest()[:8], "big") % 100_000_000
    customer = client.post("/api/collections/customers", json={
        "id": CUSTOMER_ID, "data": {"name": "Label Customer", "phones": [f"09{phone_suffix:08d}"]}}, cookies=admin)
    assert customer.status_code == 200, customer.text
    return {"admin": admin, "clerk": clerk}


def _paid_receipt(receipt_id: str, *, row=None, **data):
    return {"id": receipt_id, "data": {
        "recordType": "receipt", "customerId": CUSTOMER_ID, "status": "Paid", "isPaid": True,
        "deliveryStatus": "Office", "amountUSD": 10.31, "amountLocal": 100, "exchangeRate": 9.7,
        "paymentMethod": "Cash (LYD)", "payments": [{**ROW, **(row or {})}], **data}}


def _refused(response) -> bool:
    return response.status_code == 400 and response.json().get("detail") == "Invalid payment row"


def test_a_list_or_object_label_is_refused_wherever_the_quoted_string_is():
    """Before: _plain_label passed any value that was not a string, so a quote inside a list or an object got through."""
    for field in PAYMENT_ROW_FIELDS:
        for key, quoted in (("method", QUOTED_METHOD), ("collectionType", QUOTED_TYPE)):
            # The plain string was already refused; the same text wrapped in a container must be too.
            for value in (quoted, *_containers(quoted)):
                with pytest.raises(HTTPException) as refused:
                    validate_receipt_payment_rows({field: [{**ROW, key: value}]})
                assert (refused.value.status_code, refused.value.detail) == (400, "Invalid payment row"), (field, key, value)
    for value in (QUOTED_RECEIPT_METHOD, *_containers(QUOTED_RECEIPT_METHOD)):
        with pytest.raises(HTTPException) as refused:
            validate_receipt_payment_rows({"paymentMethod": value, "payments": [dict(ROW)]})
        assert refused.value.status_code == 400, value


def test_a_label_is_text_so_a_quote_free_list_or_object_is_refused_too():
    """Before: ["Cash (LYD)"] was saved, and the Receipts screen's payment filter threw on it (no .toLowerCase on a list)."""
    for value in (["Cash (LYD)"], [], {}, {"method": "Cash (LYD)"}):
        for field in PAYMENT_ROW_FIELDS:
            for key in ("method", "collectionType"):
                with pytest.raises(HTTPException):
                    validate_receipt_payment_rows({field: [{**ROW, key: value}]})
        with pytest.raises(HTTPException):
            validate_receipt_payment_rows({"paymentMethod": value})


def test_plain_and_missing_labels_still_pass_unchanged():
    """The fix refuses containers only: what the forms send (text, empty or no label at all) is accepted, never rewritten."""
    rows = [
        dict(ROW),
        {**ROW, "method": "Bank Transfer (USD)", "collectionType": "delivery"},
        {**ROW, "method": "نقدي (دينار)", "collectionType": "office"},
        {**ROW, "method": None, "collectionType": None},
        {**ROW, "method": "", "collectionType": ""},
        {"amount": "120.5", "rate": "1", "rate2": "9.7"},  # older rows without labels
    ]
    for field in PAYMENT_ROW_FIELDS:
        data = {"paymentMethod": "Split Payment", field: [dict(row) for row in rows]}
        before = repr(data)
        validate_receipt_payment_rows(data)
        assert repr(data) == before, "the validator never rewrites a value"
    for payment_method in (None, "", "Cash (LYD)", "USDT"):
        validate_receipt_payment_rows({"paymentMethod": payment_method})
    validate_receipt_payment_rows({})


CREATE_CASES = {
    "row-type-list": {"row": {"collectionType": [QUOTED_TYPE]}},  # the finder's exact request
    "row-method-list": {"row": {"method": [QUOTED_METHOD]}},
    "row-type-object": {"row": {"collectionType": {"x": QUOTED_TYPE}}},
    "row-method-plain-list": {"row": {"method": ["Cash (LYD)"]}},
    "receipt-method-list": {"data": {"paymentMethod": [QUOTED_RECEIPT_METHOD]}},
    "planned-method-list": {"data": {"plannedPayments": [{**ROW, "method": [QUOTED_METHOD]}]}},
    "collected-method-list": {"data": {"collectedPayments": [{"method": [QUOTED_METHOD], "amount": 100}]}},
    "fee-type-list": {"data": {"deliveryFeePayments": [
        {"method": "Cash (LYD)", "amount": 5, "rate": 1, "rate2": 0, "collectionType": [QUOTED_TYPE]}]}},
}


@pytest.mark.parametrize("name", sorted(CREATE_CASES))
def test_creating_a_receipt_with_a_list_or_object_label_answers_400_and_saves_nothing(actors, name):
    """Before: a receipts clerk got 200 and the list or object was stored as typed (the same text as a string got 400)."""
    case = CREATE_CASES[name]
    receipt_id = f"label_xss_create_{name}"
    body = _paid_receipt(receipt_id, row=case.get("row"), **case.get("data", {}))
    response = client.post("/api/collections/receipts", json=body, cookies=actors["clerk"])
    assert _refused(response), f"{response.status_code} {response.text}"
    assert client.get(f"/api/collections/receipts/{receipt_id}", cookies=actors["admin"]).status_code == 404


def test_the_same_receipt_with_plain_labels_still_saves_unchanged(actors):
    """The control for the create cases: only the wrapped label made them 400, and plain text is stored as typed."""
    saved = client.post("/api/collections/receipts", json=_paid_receipt(
        "label_xss_plain", row={"method": "USDT", "collectionType": "delivery"}, paymentMethod="USDT"), cookies=actors["clerk"])
    assert saved.status_code == 200, saved.text
    data = client.get("/api/collections/receipts/label_xss_plain", cookies=actors["admin"]).json()["data"]
    assert data["paymentMethod"] == "USDT"
    assert (data["payments"][0]["method"], data["payments"][0]["collectionType"]) == ("USDT", "delivery")


def test_patching_a_receipt_with_a_list_or_object_label_answers_400_and_changes_nothing(actors):
    """Before: PATCH refused the quoted string but saved the same quote inside a list (200), on every payment row list."""
    planned = dict(ROW)
    created = client.post("/api/collections/receipts", json={"id": "label_xss_patch", "data": {
        "recordType": "receipt", "customerId": CUSTOMER_ID, "status": "Not Paid", "isPaid": False,
        "deliveryStatus": "Office", "statusDetail": {"notPaidCollection": "office"},
        "amountUSD": 10.31, "amountLocal": 100, "exchangeRate": 9.7, "paymentMethod": "Cash (LYD)",
        "plannedPayments": [planned]}}, cookies=actors["clerk"])
    assert created.status_code == 200, created.text
    version = created.json()["lastModified"]
    attacks = [
        {"plannedPayments": [{**planned, "method": [QUOTED_METHOD]}]},
        {"plannedPayments": [{**planned, "collectionType": [QUOTED_TYPE]}]},
        {"plannedPayments": [{**planned, "collectionType": {"x": QUOTED_TYPE}}]},
        {"paymentMethod": [QUOTED_RECEIPT_METHOD]},
        {"payments": [{**planned, "collectionType": [QUOTED_TYPE]}]},
        {"collectedPayments": [{"method": [QUOTED_METHOD], "amount": 100}]},
        {"deliveryFeePayments": [{"method": [QUOTED_METHOD], "amount": 5, "rate": 1, "rate2": 0}]},
    ]
    for updates in attacks:
        response = client.patch("/api/collections/receipts/label_xss_patch", json={
            "data": updates, "expectedLastModified": version}, cookies=actors["clerk"])
        assert _refused(response), f"{updates}: {response.status_code} {response.text}"
    stored = client.get("/api/collections/receipts/label_xss_patch", cookies=actors["admin"]).json()
    assert stored["lastModified"] == version, "a refused PATCH wrote nothing"
    assert stored["data"]["paymentMethod"] == "Cash (LYD)"
    assert stored["data"]["plannedPayments"] == [planned]
    assert not stored["data"].get("payments") and not stored["data"].get("collectedPayments")
    # An ordinary edit of the same rows still saves.
    plain = client.patch("/api/collections/receipts/label_xss_patch", json={
        "data": {"plannedPayments": [{**planned, "method": "USDT"}]}, "expectedLastModified": version}, cookies=actors["clerk"])
    assert plain.status_code == 200, plain.text
    assert plain.json()["data"]["plannedPayments"][0]["method"] == "USDT"


RECEIPTS_FILTER_CHECK = r"""
const path = require('path');
const assert = require('assert');
const loadBrowserSource = require(path.join(process.argv[1], 'scripts', 'helpers', 'load-browser-source.js'));
const { sandbox, state, run } = loadBrowserSource();
run('Security').escapeHtml = value => String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;')
  .replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
sandbox.isServerModeEnabled = () => true;
state.currentView = 'receipts';
const base = { customerId: 'c1', amountUSD: 10, amountLocal: 97, exchangeRate: 9.7, status: 'Paid', isPaid: true,
  createdAt: '2026-11-20T10:00:00Z', createdBy: 'admin' };
state.receipts = [
  { ...base, id: 'r_plain', serialNumber: '471001', paymentMethod: 'Cash (LYD)' },
  // Saved through the hole before the server refused it; the screen must still draw.
  { ...base, id: 'r_list', serialNumber: '471002', paymentMethod: ['Cash (LYD)'] },
  { ...base, id: 'r_usdt', serialNumber: '471003', paymentMethod: 'USDT' },
];
for (const filter of ['Cash', 'USDT', 'Bank', 'Split']) {
  state.receiptPaymentFilter = filter;
  const html = String(sandbox.renderReceiptsView());  // before: TypeError ... toLowerCase is not a function
  assert.equal(html.includes('471001'), filter === 'Cash', `${filter}: the plain Cash receipt`);
  assert.equal(html.includes('471002'), filter === 'Cash', `${filter}: the stored list reads as its text`);
  assert.equal(html.includes('471003'), filter === 'USDT', `${filter}: the USDT receipt`);
}
"""


def test_the_receipts_payment_filter_still_draws_with_a_stored_list_payment_method():
    """Before: (receipt.paymentMethod || '').toLowerCase() threw on a list, so Cash/USDT/Bank/Split left the Receipts list stale."""
    node = shutil.which("node")
    if not node:
        pytest.skip("node is not installed; this check draws the Receipts screen from src/")
    result = subprocess.run([node, "-e", RECEIPTS_FILTER_CHECK, str(ROOT)], capture_output=True, text=True, timeout=240)
    assert result.returncode == 0, result.stdout + result.stderr
