"""Bug hunt b18 (server-core-12): the Data Integrity Check reports damage, and only damage.

* #1 an ad Meta's automatic import took in, and nobody has completed yet, holds the neutral
     ``exchangeRate: 0.0`` that import_meta_ad_draft writes for "no rate yet". The scan called it an
     invalid_exchange_rate error, so the audit stayed red while any import was waiting.
* #2 on SQLite 3.42+ json_remove() reads JSON5: it rewrote NaN as null, and a trailing comma or a
     single-quoted string as clean JSON, instead of failing. The raw-read fallback never ran and such a
     receipt or ad was counted healthy. PostgreSQL's jsonb cast refuses the same text, so the scan
     reported it there.
* #3 a record whose whole document was null, [], 0, false or "" was turned into {} before the
     invalid_shape check and counted healthy.

Every test adds its own rows (unique ids per run) and removes them afterwards.
"""

import json
import os
import secrets
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent.parent))
os.environ.setdefault("DATABASE_URL", "sqlite+pysqlite:///:memory:")
os.environ.setdefault("ALBAYAN_META_BACKGROUND_SYNC", "false")

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import text

import server.main as main_module
import server.meta_ads as meta_ads
from server import data_integrity
from server.data_integrity import scan_database, scan_entity_rows
from server.db import db_conn, init_db, json_dumps, json_loads, now_ms
from server.security import hash_password, new_id

TAG = secrets.token_hex(4)
PASSWORD = "BugHuntIntegrityAudit123!"
client = TestClient(main_module.app, headers={"Origin": "http://testserver"})
ADMIN_EMAIL = f"b18-integrity-admin-{TAG}@tests.albayanhub.com"
# The endpoint returns the first 200 issues; rows other modules left behind must never hide ours.
EVERY_ISSUE = 1_000_000
_counter = [0]


def _next() -> int:
    _counter[0] += 1
    return _counter[0]


def _meta_ad_id() -> str:
    return f"1208{int(TAG, 16) % 10**8:08d}{_next():04d}"


@pytest.fixture(scope="module")
def admin():
    init_db()
    uid = new_id("b18admin")
    pw = hash_password(PASSWORD, iterations=1000)
    with db_conn() as conn:
        conn.execute(
            text("INSERT INTO users (id,name,email,role,permissions_json,password_hash,password_salt,"
                 "password_algo,password_iterations,deleted,created_at,created_by,last_modified) "
                 "VALUES (:id,:name,:email,:role,:perm,:h,:s,:a,:i,false,:n,NULL,:n)"),
            {"id": uid, "name": f"B18 admin {TAG}", "email": ADMIN_EMAIL, "role": "Admin", "perm": json_dumps({}),
             "h": pw.hash_hex, "s": pw.salt_hex, "a": pw.algo, "i": pw.iterations, "n": now_ms()},
        )
    try:
        login = client.post("/api/auth/login", json={"email": ADMIN_EMAIL, "password": PASSWORD})
        assert login.status_code == 200, login.text
        cookies = {"albayan_session": login.cookies.get("albayan_session")}
        client.cookies.clear()
        yield {"id": uid, "cookies": cookies}
    finally:
        with db_conn() as conn:
            for table in ("sessions", "audit_logs"):
                conn.execute(text(f"DELETE FROM {table} WHERE user_id=:uid"), {"uid": uid})
            conn.execute(text("DELETE FROM users WHERE id=:uid"), {"uid": uid})


def _insert_raw(entity_type: str, entity_id: str, raw: str) -> None:
    """A row exactly as stored text, the way a damaged restore or a hand edit leaves it."""
    stamp = now_ms()
    with db_conn() as conn:
        conn.execute(
            text("INSERT INTO entities (type,id,data_json,deleted,created_at,created_by,last_modified) "
                 "VALUES (:type,:id,:data,false,:t,NULL,:t)"),
            {"type": entity_type, "id": entity_id, "data": raw, "t": stamp},
        )


def _stored_row(entity_type: str, entity_id: str) -> dict:
    with db_conn() as conn:
        row = conn.execute(
            text("SELECT type, id, data_json, deleted FROM entities WHERE type=:type AND id=:id"),
            {"type": entity_type, "id": entity_id},
        ).mappings().first()
    assert row is not None, (entity_type, entity_id)
    return dict(row)


def _delete(*keys: tuple[str, str]) -> None:
    with db_conn() as conn:
        for entity_type, entity_id in keys:
            conn.execute(text("DELETE FROM entities WHERE type=:type AND id=:id"), {"type": entity_type, "id": entity_id})
            conn.execute(text("DELETE FROM audit_logs WHERE resource_id=:id"), {"id": entity_id})


def _found(result: dict, ids: set[str]) -> set[tuple[str, str]]:
    assert result["hiddenIssueCount"] == 0
    return {(item["code"], item["entityId"]) for item in result["issues"] if item["entityId"] in ids}


def _row(entity_type: str, entity_id: str, data: dict) -> dict:
    return {"type": entity_type, "id": entity_id, "data_json": json.dumps(data), "deleted": False}


# ---------------------------------------------------------------- #1 unfinished Meta imports


def test_an_unfinished_meta_import_is_not_reported_as_an_invalid_exchange_rate(admin):
    """Before: every Meta ad waiting for completion was an invalid_exchange_rate error and the audit stayed red."""
    draft = meta_ads.import_meta_ad_draft({"metaAdId": _meta_ad_id(), "metaCampaignName": f"B18 winter offers {TAG}"})
    ad_id = str(draft["id"])
    try:
        stored = _stored_row("ads", ad_id)
        data = json_loads(stored["data_json"])
        # The app's own import path really stores the neutral zero (written without sanitize_json).
        assert data["exchangeRate"] == 0 and data["metaImportState"] == "needs_completion"
        assert data["paymentStatus"] == "pending_setup"

        alone = scan_entity_rows([stored])
        assert alone["ok"] is True, alone["issues"]
        assert _found(scan_database(issue_limit=EVERY_ISSUE), {ad_id}) == set()

        response = client.get("/api/admin/data-integrity", cookies=admin["cookies"])
        assert response.status_code == 200, response.text
        assert not [item for item in response.json()["issues"] if item["entityId"] == ad_id], response.json()["issues"]
    finally:
        _delete(("ads", ad_id))


def test_a_draft_marked_only_by_its_unset_payment_status_is_excused_too():
    """Before: a draft whose import marker was cleared but still read pending_setup was reported too."""
    result = scan_entity_rows([
        _row("ads", "marker_cleared", {"metaImportState": "", "paymentStatus": "pending_setup", "exchangeRate": 0.0}),
        _row("ads", "status_spelled", {"paymentStatus": " Pending_Setup ", "exchangeRate": 0}),
        _row("ads", "no_rate_at_all", {"metaImportState": "needs_completion", "paymentStatus": "pending_setup"}),
    ])
    assert result["ok"] is True, result["issues"]


def test_a_zero_or_broken_rate_is_still_reported_everywhere_else():
    """Guard: only the exact neutral zero on an unfinished import is excused, nothing wider."""
    rows = [
        # Completed or ordinary ads: zero is damage (completion stores at least 0.001).
        _row("ads", "completed_zero", {"metaImportState": "complete", "paymentStatus": "paid", "exchangeRate": 0}),
        _row("ads", "plain_zero", {"paymentStatus": "not_paid", "exchangeRate": 0.0}),
        _row("ads", "plain_rate_zero", {"rate": 0}),
        # Unfinished drafts: anything but a numeric zero is still damage.
        _row("ads", "draft_negative", {"metaImportState": "needs_completion", "exchangeRate": -1}),
        _row("ads", "draft_text", {"paymentStatus": "pending_setup", "exchangeRate": "abc"}),
        _row("ads", "draft_text_zero", {"paymentStatus": "pending_setup", "exchangeRate": "0"}),
        _row("ads", "draft_bool", {"metaImportState": "needs_completion", "exchangeRate": False}),
        # Receipts have no draft state: a zero rate is always reported.
        _row("receipts", "receipt_zero", {"paymentStatus": "pending_setup", "exchangeRate": 0}),
    ]
    result = scan_entity_rows(rows)
    flagged = {item["entityId"] for item in result["issues"] if item["code"] == "invalid_exchange_rate"}
    assert flagged == {row["id"] for row in rows}, result["issues"]


# ---------------------------------------------------------------- #2 SQLite JSON5 leniency


def test_nan_and_json5_text_are_reported_in_rows_that_carry_photos():
    """Before (SQLite 3.42+): json_remove() cleaned NaN, trailing commas and quotes, so these rows looked healthy."""
    ids = {
        "nan_receipt": f"b18_nan_receipt_{TAG}",
        "comma_receipt": f"b18_comma_receipt_{TAG}",
        "quoted_receipt": f"b18_quoted_receipt_{TAG}",
        "nan_ad": f"b18_nan_ad_{TAG}",
        "nan_customer": f"b18_nan_customer_{TAG}",
    }
    keys = [
        ("receipts", ids["nan_receipt"], '{"serialNumber": "B18-NAN-%s", "amountUSD": NaN, "photos": []}' % TAG),
        ("receipts", ids["comma_receipt"], '{"serialNumber": "B18-COMMA-%s", "photos": [],}' % TAG),
        ("receipts", ids["quoted_receipt"], "{'serialNumber': 'B18-QUOTE-%s'}" % TAG),
        ("ads", ids["nan_ad"], '{"amountUSD": NaN, "adPhotos": []}'),
        # Customers carry no photos and were always read raw: the control case.
        ("customers", ids["nan_customer"], '{"name": "B18 %s", "balance": NaN}' % TAG),
    ]
    try:
        for entity_type, entity_id, raw in keys:
            _insert_raw(entity_type, entity_id, raw)
        found = _found(scan_database(issue_limit=EVERY_ISSUE), set(ids.values()))
        assert found == {
            ("non_finite_number", ids["nan_receipt"]),
            ("invalid_json", ids["comma_receipt"]),
            ("invalid_json", ids["quoted_receipt"]),
            ("non_finite_number", ids["nan_ad"]),
            ("non_finite_number", ids["nan_customer"]),
        }, found
    finally:
        _delete(*[(entity_type, entity_id) for entity_type, entity_id, _raw in keys])


def test_a_valid_row_still_has_its_photos_stripped_by_the_database(monkeypatch):
    """Guard: reading damaged rows unstripped must not bring a healthy row's photos into Python."""
    marker = f"B18PHOTO{TAG}"
    receipt_id, ad_id = f"b18_photo_receipt_{TAG}", f"b18_photo_ad_{TAG}"
    blob = "data:image/png;base64," + marker + "A" * 4096
    seen = {"blob": False}
    real_loads = data_integrity.json_loads

    def spy(value):
        if isinstance(value, str) and marker in value:
            seen["blob"] = True
        return real_loads(value)

    try:
        _insert_raw("receipts", receipt_id, json_dumps({"serialNumber": f"B18-PHOTO-{TAG}", "photos": [blob]}))
        _insert_raw("ads", ad_id, json_dumps({"adPhotos": [blob], "metaThumbnailData": blob}))
        monkeypatch.setattr(data_integrity, "json_loads", spy)
        result = scan_database(issue_limit=EVERY_ISSUE)
        assert seen["blob"] is False
        assert _found(result, {receipt_id, ad_id}) == set()
    finally:
        _delete(("receipts", receipt_id), ("ads", ad_id))


# ---------------------------------------------------------------- #3 non-object documents


@pytest.mark.parametrize("raw", ["null", "[]", "0", "false", '""', "[1]", "true", "1"])
def test_a_record_that_is_not_a_json_object_is_reported(raw):
    """Before: null, [], 0, false and "" became {} before the shape check and passed as healthy records."""
    result = scan_entity_rows([{"type": "receipts", "id": "r", "data_json": raw, "deleted": False}])
    assert [(item["code"], item["entityId"]) for item in result["issues"]] == [("invalid_shape", "r")]


def test_an_empty_column_or_an_empty_object_is_still_an_empty_record():
    """Guard: an empty data column still reads as {} (not invalid_shape), as every reader treats it."""
    result = scan_entity_rows([
        {"type": "receipts", "id": "blank", "data_json": "", "deleted": False},
        {"type": "receipts", "id": "none", "data_json": None, "deleted": False},
        {"type": "receipts", "id": "empty", "data_json": "{}", "deleted": False},
    ])
    assert result["ok"] is True, result["issues"]


def test_the_database_scan_reports_non_object_documents_with_and_without_photos():
    """Before: a stored null or [] document, with or without a photo projection, was counted healthy."""
    keys = [
        ("receipts", f"b18_null_receipt_{TAG}", "null"),
        ("receipts", f"b18_list_receipt_{TAG}", "[]"),
        ("ads", f"b18_false_ad_{TAG}", "false"),
        ("customers", f"b18_null_customer_{TAG}", "null"),
        ("customers", f"b18_zero_customer_{TAG}", "0"),
    ]
    try:
        for entity_type, entity_id, raw in keys:
            _insert_raw(entity_type, entity_id, raw)
        found = _found(scan_database(issue_limit=EVERY_ISSUE), {entity_id for _type, entity_id, _raw in keys})
        assert found == {("invalid_shape", entity_id) for _type, entity_id, _raw in keys}, found
    finally:
        _delete(*[(entity_type, entity_id) for entity_type, entity_id, _raw in keys])
