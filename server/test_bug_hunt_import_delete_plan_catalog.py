"""Bug hunt group b12: the online import and the two generic delete routes against records that
only their own routes may write (the subscription-plan catalog, Studio, Social and Meta state), and
the batch delete's "is this Clothes product still sold?" check.

Run with:
  PYTHONPATH=. pytest server/test_bug_hunt_import_delete_plan_catalog.py -v
"""
import os
import sys
import threading
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent.parent))
os.environ.setdefault("DATABASE_URL", "sqlite+pysqlite:///:memory:")

import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient
from sqlalchemy import text

import server.db as db_module
import server.main as main_module
from server.db import db_conn, init_db, json_dumps, json_loads, now_ms
from server.security import PBKDF2_ITERATIONS_DEFAULT, hash_password, new_id

client = TestClient(main_module.app, headers={"Origin": "http://testserver"})
ADMIN_EMAIL = "bughunt-b12-admin@tests.albayanhub.com"
ADMIN_PASSWORD = "BugHuntB12Admin123!"
TAG = new_id("b12")[-10:]
MARK = f"b12{TAG}"  # every row this module writes carries it, so the cleanup finds exactly those
PLAN_PRICE = 12345
PRICED_CATALOG = [{
    "id": "svc:ad_maker", "serviceIds": ["ad_maker"], "name": "Ads Studio", "nameAr": "استوديو الإعلانات",
    "priceMinor": PLAN_PRICE, "currency": "LYD", "durationDays": 30, "active": True, "sortOrder": 60,
}]


def _ensure_admin() -> str:
    with db_conn() as conn:
        row = conn.execute(
            text("SELECT id FROM users WHERE lower(email)=lower(:email) LIMIT 1"), {"email": ADMIN_EMAIL}
        ).mappings().first()
        if row:
            return str(row["id"])
        password = hash_password(ADMIN_PASSWORD, iterations=PBKDF2_ITERATIONS_DEFAULT)
        uid = new_id("user")
        now = now_ms()
        conn.execute(
            text(
                "INSERT INTO users (id,name,email,role,permissions_json,password_hash,password_salt,"
                "password_algo,password_iterations,deleted,created_at,created_by,last_modified) "
                "VALUES (:id,'Bug Hunt B12 Admin',:email,'Admin',:permissions,:hash,:salt,"
                ":algo,:iterations,false,:now,NULL,:now)"
            ),
            {"id": uid, "email": ADMIN_EMAIL, "permissions": json_dumps({}), "hash": password.hash_hex,
             "salt": password.salt_hex, "algo": password.algo, "iterations": password.iterations, "now": now},
        )
        return uid


def _login() -> dict:
    response = client.post("/api/auth/login", json={"email": ADMIN_EMAIL, "password": ADMIN_PASSWORD})
    assert response.status_code == 200, response.text
    cookies = {"albayan_session": response.cookies.get("albayan_session")}
    client.cookies.clear()
    return cookies


@pytest.fixture(scope="module")
def admin():
    init_db()
    _ensure_admin()
    return _login()


def _seed(entity_type: str, entity_id: str, data: dict) -> None:
    now = now_ms()
    with db_conn() as conn:
        conn.execute(text("DELETE FROM entities WHERE type=:t AND id=:i"), {"t": entity_type, "i": entity_id})
        conn.execute(
            text("INSERT INTO entities (type,id,data_json,deleted,created_at,created_by,last_modified) "
                 "VALUES (:t,:i,:d,false,:now,NULL,:now)"),
            {"t": entity_type, "i": entity_id, "d": json_dumps({**data, "id": entity_id}), "now": now},
        )


def _row(entity_type: str, entity_id: str):
    with db_conn() as conn:
        return conn.execute(
            text("SELECT id, data_json, deleted, last_modified FROM entities WHERE type=:t AND id=:i"),
            {"t": entity_type, "i": entity_id},
        ).mappings().first()


def _public_price(admin_cookies: dict, plan_id: str) -> int | None:
    response = client.get("/api/subscriptions/plans", cookies=admin_cookies)
    assert response.status_code == 200, response.text
    return next((p["priceMinor"] for p in response.json()["plans"] if p["id"] == plan_id), None)


def _plan_rows() -> dict[str, bool]:
    """id -> deleted, for every stored plan-catalog row (whoever saved it)."""
    with db_conn() as conn:
        rows = conn.execute(text("SELECT id, data_json, deleted FROM entities WHERE type='appSettings'")).mappings().all()
    return {str(r["id"]): bool(r["deleted"]) for r in rows
            if str((json_loads(r["data_json"] or "{}") or {}).get("settingKey") or "") == main_module.PLAN_SETTINGS_KEY}


@pytest.fixture()
def app_settings_kept():
    """The import replaces appSettings as a whole: afterwards, put back every row other modules
    saved, and remove the rows this module wrote."""
    with db_conn() as conn:
        live = [str(r["id"]) for r in conn.execute(
            text("SELECT id FROM entities WHERE type='appSettings' AND deleted=false")).mappings().all()]
    yield
    with db_conn() as conn:
        for row_id in live:
            conn.execute(text("UPDATE entities SET deleted=false WHERE type='appSettings' AND id=:id"), {"id": row_id})
        conn.execute(text("DELETE FROM entities WHERE type='appSettings' AND id LIKE :mark"), {"mark": f"%{MARK}%"})


@pytest.fixture()
def live_plan_row(admin, app_settings_kept):
    """A priced plan catalog, saved as the newest version, exactly as the plans route stores one."""
    with db_conn() as conn:
        rows = conn.execute(text("SELECT data_json FROM entities WHERE type='appSettings'")).mappings().all()
    versions = [int((json_loads(r["data_json"] or "{}") or {}).get("version") or 0) for r in rows
                if str((json_loads(r["data_json"] or "{}") or {}).get("settingKey") or "") == main_module.PLAN_SETTINGS_KEY]
    row_id = f"appSetting_{MARK}plan"
    _seed("appSettings", row_id, {
        "settingKey": main_module.PLAN_SETTINGS_KEY, "version": max(versions, default=0) + 1,
        "plans": PRICED_CATALOG, "setBy": "test", "date": "2026-11-29T10:00:00Z",
    })
    assert _public_price(admin, "svc:ad_maker") == PLAN_PRICE
    yield row_id
    with db_conn() as conn:
        conn.execute(text("DELETE FROM entities WHERE type='appSettings' AND id=:id"), {"id": row_id})


@pytest.fixture()
def online_import(monkeypatch):
    monkeypatch.setattr(main_module, "ENABLE_ONLINE_IMPORT", True)


def test_online_import_of_app_settings_keeps_the_live_plan_catalog(admin, live_plan_row, online_import):
    """An appSettings import (which must leave the plan row out: it is refused) pruned every live plan row, so every plan fell back to the free defaults."""
    stale_id = f"appSetting_{MARK}stale"
    _seed("appSettings", stale_id, {"settingKey": "liquidityTracking", "startDate": "2025-01-01"})
    with db_conn() as conn:
        live_others = [str(r["id"]) for r in conn.execute(
            text("SELECT id FROM entities WHERE type='appSettings' AND deleted=false")).mappings().all()]
    plans_before = _plan_rows()
    live_others = [row_id for row_id in live_others if row_id not in plans_before]
    restored_id = f"appSetting_{MARK}liquidity"
    imported = client.post("/api/admin/import", json={"collections": {"appSettings": [
        {"id": restored_id, "settingKey": "liquidityTracking", "startDate": "2026-01-01", "_created": 1},
    ]}}, cookies=admin)
    assert imported.status_code == 200, imported.text
    assert _plan_rows() == plans_before and not plans_before[live_plan_row]
    assert _public_price(admin, "svc:ad_maker") == PLAN_PRICE
    # Every other appSettings row is still replaced exactly as before; the plan rows are not counted.
    assert imported.json()["collections"]["appSettings"] == {"restored": 1, "pruned": len(live_others)}
    assert bool(_row("appSettings", stale_id)["deleted"]) and not bool(_row("appSettings", restored_id)["deleted"])
    # A backup that lists the plan row as deleted does not delete the live row either.
    again = client.post("/api/admin/import", json={"collections": {"appSettings": [
        {"id": restored_id, "settingKey": "liquidityTracking", "startDate": "2026-01-01", "_created": 1},
        {"id": live_plan_row, "settingKey": main_module.PLAN_SETTINGS_KEY, "_deleted": True},
    ]}}, cookies=admin)
    assert again.status_code == 200, again.text
    assert _plan_rows() == plans_before
    assert _public_price(admin, "svc:ad_maker") == PLAN_PRICE


def test_online_import_cannot_overwrite_a_plan_catalog_record_by_id(admin, live_plan_row, online_import):
    """A non-plan appSettings record that reused a live plan row's id was written over it, and the prices fell to 0."""
    bystander_id = f"appSetting_{MARK}bystander"
    _seed("appSettings", bystander_id, {"settingKey": "liquidityTracking", "startDate": "2025-01-01"})
    plan_before = dict(_row("appSettings", live_plan_row))
    imported = client.post("/api/admin/import", json={"collections": {"appSettings": [
        {"id": live_plan_row, "settingKey": "liquidityTracking", "startDate": "2026-01-01", "_created": 1},
    ]}}, cookies=admin)
    assert imported.status_code == 405, imported.text
    assert "subscription-plans" in imported.json()["detail"]
    assert dict(_row("appSettings", live_plan_row)) == plan_before
    assert not bool(_row("appSettings", bystander_id)["deleted"])  # the whole import rolled back
    assert _public_price(admin, "svc:ad_maker") == PLAN_PRICE


def test_generic_delete_refuses_a_plan_catalog_record(admin, live_plan_row):
    """DELETE /api/collections/appSettings/<plan row> answered 200, and every plan fell back to the free defaults."""
    plan_before = dict(_row("appSettings", live_plan_row))
    deleted = client.delete(f"/api/collections/appSettings/{live_plan_row}", cookies=admin)
    assert deleted.status_code == 405, deleted.text
    assert "subscription-plans" in deleted.json()["detail"]
    assert dict(_row("appSettings", live_plan_row)) == plan_before
    assert _public_price(admin, "svc:ad_maker") == PLAN_PRICE
    # Any other appSettings record is still deleted as before.
    other_id = f"appSetting_{MARK}other"
    _seed("appSettings", other_id, {"settingKey": "liquidityTracking", "startDate": "2025-01-01"})
    assert client.delete(f"/api/collections/appSettings/{other_id}", cookies=admin).status_code == 200
    assert bool(_row("appSettings", other_id)["deleted"])


def test_batch_delete_refuses_a_plan_catalog_record_and_deletes_nothing(admin, live_plan_row):
    """POST /api/batch/delete with the plan row answered 200 {deleted: 2}: the catalog was gone, prices back to 0."""
    other_id = f"appSetting_{MARK}batchother"
    _seed("appSettings", other_id, {"settingKey": "liquidityTracking", "startDate": "2025-01-01"})
    plan_before = dict(_row("appSettings", live_plan_row))
    batch = client.post("/api/batch/delete", json={"items": [
        {"collection": "appSettings", "id": other_id}, {"collection": "appSettings", "id": live_plan_row},
    ]}, cookies=admin)
    assert batch.status_code == 405, batch.text
    assert dict(_row("appSettings", live_plan_row)) == plan_before
    assert not bool(_row("appSettings", other_id)["deleted"])  # all or nothing
    assert _public_price(admin, "svc:ad_maker") == PLAN_PRICE
    alone = client.post("/api/batch/delete", json={"items": [{"collection": "appSettings", "id": other_id}]}, cookies=admin)
    assert alone.status_code == 200 and alone.json()["deleted"] == 1, alone.text


ROUTER_ONLY_COLLECTIONS = sorted(main_module._NON_STORE_COLLECTIONS - {"users"}) + [
    "metaProviderState", "metaImportState", "metaPartnerState", "metaFundsState",
]


@pytest.mark.parametrize("collection", ROUTER_ONLY_COLLECTIONS)
def test_batch_delete_refuses_records_only_their_own_routes_may_write(admin, collection):
    """The batch delete soft-deleted router-only records (a published Social post, a support ticket, Meta sync state) the single DELETE refuses."""
    row_id = f"{MARK}_{collection}"
    _seed(collection, row_id, {"status": "published", "note": "kept"})
    try:
        single = client.delete(f"/api/collections/{collection}/{row_id}", cookies=admin)
        batch = client.post("/api/batch/delete", json={"items": [{"collection": collection, "id": row_id}]}, cookies=admin)
        assert (single.status_code, batch.status_code) == (404, 404), (single.text, batch.text)
        assert batch.json()["detail"] == "Unknown collection"
        assert not bool(_row(collection, row_id)["deleted"])
    finally:
        with db_conn() as conn:
            conn.execute(text("DELETE FROM entities WHERE type=:t AND id=:i"), {"t": collection, "i": row_id})


def _order_data(product_id: str) -> dict:
    return {
        "customerName": "Race Customer", "customerPhone": "0910000000", "note": "sold during a batch delete",
        "lines": [{"productId": product_id, "color": "Red", "size": "M", "qty": 1, "priceLYD": 20}],
        "deliveryFeeLYD": 5, "paymentStatus": "Not Paid", "amountPaidLYD": 0, "paymentMethod": "Cash",
    }


def test_batch_delete_cannot_delete_a_clothes_product_another_device_sells_meanwhile(tmp_path, monkeypatch):
    """The batch checked "no order uses this product" before locking it: a sale that committed in between left a live order on a deleted product."""
    # Two real connections, as two PostgreSQL sessions would be: the shared in-memory test database
    # has one connection for every thread, so it cannot interleave two transactions at all.
    shared_engine = db_module._ENGINE
    monkeypatch.setenv("DATABASE_URL", f"sqlite+pysqlite:///{(tmp_path / 'b12-race.sqlite3').as_posix()}")
    monkeypatch.setattr(db_module, "_ENGINE", None)
    monkeypatch.setattr(db_module, "_ENGINE_URL", None)
    init_db()
    file_engine = db_module.get_engine()
    assert file_engine is not shared_engine and file_engine.pool.__class__.__name__ == "QueuePool"
    try:
        _sell_during_a_batch_delete(monkeypatch)
    finally:
        file_engine.dispose()  # the shared engine comes back with monkeypatch; Windows cannot unlink an open file


def _sell_during_a_batch_delete(monkeypatch):
    admin_id = _ensure_admin()
    cookies = _login()
    product_id = f"{MARK}product"
    created = client.post("/api/collections/clothesProducts", json={"id": product_id, "data": {
        "name": "Race shirt", "costUSD": 3, "priceLYD": 20, "variants": [{"color": "Red", "size": "M", "qty": 4}],
    }}, cookies=cookies)
    assert created.status_code == 200, created.text

    seller_actor = {"id": admin_id, "role": "Admin", "permissions_json": "{}"}
    sale: dict = {}

    def another_device_sells_one_piece():
        try:
            main_module._clothes_order_mutation_atomic(
                seller_actor, action="create", idempotency_key=f"b12-race-sale-{TAG}", data=_order_data(product_id))
            sale["result"] = "sold"
        except HTTPException as refused:
            sale["result"] = f"{refused.status_code} {refused.detail}"

    seller = threading.Thread(target=another_device_sells_one_piece, daemon=True)
    real_check = main_module._clothes_product_is_referenced

    def check_while_another_device_sells(conn, checked_id):
        referenced = real_check(conn, checked_id)
        if checked_id == product_id and seller.ident is None:
            # The sale starts right after the check. If the batch does not hold the product yet, it
            # commits now; if it does, the sale waits for the batch and finds the product deleted.
            seller.start()
            seller.join(timeout=1.5)
        return referenced

    monkeypatch.setattr(main_module, "_clothes_product_is_referenced", check_while_another_device_sells)
    batch = client.post("/api/batch/delete", json={"items": [{"collection": "clothesProducts", "id": product_id}]}, cookies=cookies)
    seller.join(timeout=20)
    assert not seller.is_alive(), "the sale never finished"
    assert batch.status_code in (200, 409), batch.text

    product = _row("clothesProducts", product_id)
    with db_conn() as conn:
        orders = conn.execute(
            text("SELECT id, data_json FROM entities WHERE type='clothesOrders' AND deleted=false")).mappings().all()
    selling = [str(o["id"]) for o in orders
               if any(str(line.get("productId") or "") == product_id for line in (json_loads(o["data_json"]) or {}).get("lines") or [])]
    assert not (bool(product["deleted"]) and selling), f"live order(s) {selling} sell a deleted product (sale: {sale.get('result')})"
    # One of the two won cleanly: either the product is gone and the sale was refused, or the sale
    # stands and the batch answered 409.
    if bool(product["deleted"]):
        assert batch.status_code == 200 and sale.get("result", "").startswith("404"), (batch.text, sale)
    else:
        assert batch.status_code == 409 and sale.get("result") == "sold", (batch.text, sale)
