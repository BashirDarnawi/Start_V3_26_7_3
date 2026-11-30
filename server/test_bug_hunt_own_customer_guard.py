"""Bug hunt: the own-customers guard (server/store_guards.py) and two ways round it.

An account LIMITED to its own customers (customers.viewOwn, no customers.view) may hang a receipt or an
ad only on a customer of its own; otherwise the reply names a customer the account cannot see.
- The guard read the customerId AS SENT. " <id>", "<id>\\n" or "<<id>>" did not look like an id, so the
  guard stepped aside, and the cleaning that runs before every write then stored the exact id of the
  hidden customer (receipt create, PATCH and /api/ads/mutate alike).
- POST /api/receipts/transfers never asked the guard: receipts.transfer moved credit onto any customer
  whose id the account knew, and the reply and the source receipt named that customer. A driver, whom
  the guard lets through because drivers never choose the customer of a job, does choose it there.

Disposable local records only; the suite shares one in-memory database, so records carry a per-run tag.

Run with:
  PYTHONPATH=. pytest server/test_bug_hunt_own_customer_guard.py -v
"""
import json
import os
import secrets
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).parent.parent))
os.environ.setdefault("DATABASE_URL", "sqlite+pysqlite:///:memory:")

from fastapi.testclient import TestClient
from sqlalchemy import text

import server.main as main_module
from server.db import db_conn, init_db, json_dumps, json_loads, now_ms
from server.security import PBKDF2_ITERATIONS_DEFAULT, hash_password, new_id

TAG = secrets.token_hex(4)
PASSWORD = "Hunt2026-Own-Guard-Password!"
OWN_ONLY = {
    "customers": ["viewOwn", "add", "editOwn"],
    "receipts": ["viewOwn", "add", "editOwn", "transfer"],
    "ads": ["viewOwn", "add", "editOwn"],
}
DENIED = "do not have access"
client = TestClient(main_module.app, headers={"Origin": "http://testserver"}, client=("192.0.2.94", 50000))


def _padded(customer_id: str) -> list[str]:
    """Values the write's cleaning (main.sanitize_str) turns into exactly ``customer_id``."""
    return [
        f"{customer_id} ", f" {customer_id}", f"{customer_id}\n", f"\t{customer_id}", f"<{customer_id}>",
        f"{customer_id}\x00", f"{customer_id[:4]}<{customer_id[4:]}", f"{customer_id[:4]}\ud800{customer_id[4:]}",
        f"{customer_id}\u00a0", f"\u3000{customer_id}",
    ]


def _post(path: str, body: dict, who: dict):
    # json.dumps escapes NUL and lone surrogates, so every padded form is valid JSON on the wire.
    raw = json.dumps(body).encode("utf-8")
    return client.post(path, content=raw, headers={"Content-Type": "application/json"}, cookies=who["cookies"])


def _patch(path: str, body: dict, who: dict):
    raw = json.dumps(body).encode("utf-8")
    return client.patch(path, content=raw, headers={"Content-Type": "application/json"}, cookies=who["cookies"])


def _receipt(who: dict, customer_id: str, *, paid: bool = True, amount: float = 5, extra: dict | None = None):
    data = {"recordType": "receipt", "customerId": customer_id, "amountUSD": amount, "amountLocal": amount * 5,
            "exchangeRate": 5, **({"status": "Paid", "isPaid": True} if paid else {"status": "Pending", "isPaid": False}),
            **(extra or {})}
    return _post("/api/collections/receipts", {"data": data}, who)


def _ad(who: dict, customer_id: str, extra: dict | None = None):
    return _post("/api/ads/mutate", {"action": "create", "adId": new_id("ads"), "idempotencyKey": f"ownguard-{secrets.token_hex(6)}",
                                     "data": {"customerId": customer_id, "amountUSD": 0, "status": "Active", "startDate": "2026-11-01",
                                              **(extra or {})}}, who)


def _move_ad(who: dict, ad: dict, customer_id: str):
    return _post("/api/ads/mutate", {"action": "update", "adId": ad["id"], "idempotencyKey": f"ownguard-{secrets.token_hex(6)}",
                                     "expectedLastModified": ad["lastModified"], "data": {"customerId": customer_id}}, who)


def _transfer(who: dict, source: dict, target_customer_id: str, target_receipt_id: str, amount_minor: int):
    return _post("/api/receipts/transfers", {
        "sourceReceiptId": source["id"], "targetCustomerId": target_customer_id, "targetReceiptId": target_receipt_id,
        "amountMinorUSD": amount_minor, "idempotencyKey": f"ownguard-transfer-{secrets.token_hex(6)}",
        "expectedSourceLastModified": source["lastModified"]}, who)


def _stored(collection: str, entity_id: str) -> dict | None:
    with db_conn() as conn:
        row = conn.execute(text("SELECT data_json FROM entities WHERE type = :t AND id = :id"),
                           {"t": collection, "id": entity_id}).mappings().first()
    return json_loads(row["data_json"]) if row else None


def _records_on(customer_id: str, creator_id: str) -> list[str]:
    """Live receipts and ads that ``creator_id`` made on ``customer_id`` (read from the stored rows)."""
    with db_conn() as conn:
        rows = conn.execute(text("SELECT id, data_json FROM entities WHERE type IN ('receipts', 'ads') "
                                 "AND deleted = false AND created_by = :u"), {"u": creator_id}).mappings().all()
    return [row["id"] for row in rows if (json_loads(row["data_json"]) or {}).get("customerId") == customer_id]


@pytest.fixture(scope="module")
def world():
    init_db()
    pw = hash_password(PASSWORD, iterations=PBKDF2_ITERATIONS_DEFAULT)

    def account(label: str, role: str, permissions: dict) -> dict:
        uid, email = new_id("user"), f"ownguard-{label}-{TAG}@tests.albayanhub.com"
        with db_conn() as conn:
            conn.execute(
                text("INSERT INTO users (id,name,email,role,permissions_json,password_hash,password_salt,password_algo,"
                     "password_iterations,deleted,created_at,created_by,last_modified) "
                     "VALUES (:id,:name,:email,:role,:perm,:h,:s,:a,:i,false,:t,NULL,:t)"),
                {"id": uid, "name": f"Own Guard {label}", "email": email, "role": role, "perm": json_dumps(permissions),
                 "h": pw.hash_hex, "s": pw.salt_hex, "a": pw.algo, "i": pw.iterations, "t": now_ms()},
            )
        login = client.post("/api/auth/login", json={"email": email, "password": PASSWORD})
        assert login.status_code == 200, login.text
        cookies = {"albayan_session": login.cookies.get("albayan_session")}
        client.cookies.clear()
        return {"id": uid, "cookies": cookies}

    def customer(who: dict, name: str) -> str:
        made = client.post("/api/collections/customers", json={"data": {"name": name, "phone": "092" + str(secrets.randbelow(10**7)).zfill(7)}},
                           cookies=who["cookies"])
        assert made.status_code == 200, made.text
        return made.json()["id"]

    admin = account("admin", "Admin", {})
    agent = account("agent", "Employee", OWN_ONLY)
    viewer = account("viewer", "Employee", {**OWN_ONLY, "customers": ["view", "add"]})
    driver = account("driver", "Delivery", {"deliveries": ["viewOwn", "accept", "complete"], "receipts": ["view", "transfer"],
                                            "customers": ["viewOwn"]})
    office_name = f"Office Secret {TAG}"
    world = {
        "admin": admin, "agent": agent, "viewer": viewer, "driver": driver, "office_name": office_name,
        "office": customer(admin, office_name),
        "own": customer(agent, f"Agent Own {TAG}"),
        "own_other": customer(agent, f"Agent Second {TAG}"),
        "job_source": customer(admin, f"Driver Job Source {TAG}"),
        "job_target": customer(admin, f"Driver Job Target {TAG}"),
    }
    yield world
    with db_conn() as conn:
        for who in (admin, agent, viewer, driver):
            conn.execute(text("DELETE FROM sessions WHERE user_id = :u"), {"u": who["id"]})
            conn.execute(text("UPDATE users SET deleted = true WHERE id = :u"), {"u": who["id"]})
            conn.execute(text("UPDATE entities SET deleted = true WHERE created_by = :u"), {"u": who["id"]})


def test_a_padded_customer_id_cannot_put_a_receipt_or_an_ad_on_a_customer_the_account_cannot_see(world):
    """Before: the hidden id with a space, a newline, angle brackets, a NUL or a lone surrogate added got 200, and the
    record was stored on the hidden customer's exact id with its name in the reply (the bare id got 403)."""
    agent, office = world["agent"], world["office"]
    for padded in _padded(office):
        for attempt in (_receipt(agent, padded), _ad(agent, padded)):
            assert attempt.status_code == 403 and DENIED in attempt.text, (repr(padded), attempt.status_code, attempt.text[:200])
            assert world["office_name"] not in attempt.text
    assert _records_on(office, agent["id"]) == []


def test_a_padded_customer_id_cannot_move_the_accounts_own_records_onto_an_unseen_customer(world):
    """Before: moving its own unpaid receipt (PATCH) or its own ad (/api/ads/mutate update) onto the hidden customer
    was refused for the bare id but went through when the id carried a trailing space or newline."""
    agent, office, own = world["agent"], world["office"], world["own"]
    receipt = _receipt(agent, own, paid=False)
    assert receipt.status_code == 200, receipt.text
    receipt = receipt.json()
    for padded in (f"{office} ", f"<{office}>"):
        moved = _patch(f"/api/collections/receipts/{receipt['id']}", {"data": {"customerId": padded},
                       "expectedLastModified": receipt["lastModified"]}, agent)
        assert moved.status_code == 403 and DENIED in moved.text, (repr(padded), moved.status_code, moved.text[:200])
    # An unfunded Not Paid / In Shop ad: the shape whose customer an ordinary update may change.
    ad = _ad(agent, own, {"paymentStatus": "not_paid", "collectionMethod": "in_shop", "exchangeRate": 10})
    assert ad.status_code == 200, ad.text
    ad = ad.json()["ad"]
    for padded in (f"{office}\n", f" {office}"):
        moved_ad = _move_ad(agent, ad, padded)
        assert moved_ad.status_code == 403 and DENIED in moved_ad.text, (repr(padded), moved_ad.status_code, moved_ad.text[:200])
        assert world["office_name"] not in moved_ad.text
    assert _stored("receipts", receipt["id"])["customerId"] == own
    assert _stored("ads", ad["id"])["customerId"] == own
    assert _records_on(office, agent["id"]) == []
    # Moving the same ad onto its own second customer, padded or not, still works.
    to_own = _move_ad(agent, ad, f"{world['own_other']} ")
    assert to_own.status_code == 200, to_own.text
    assert _stored("ads", ad["id"])["customerId"] == world["own_other"]


def test_padded_ids_still_save_where_the_account_may_use_the_customer(world):
    """Judging the cleaned id must not refuse the account's own customer, an account that sees every customer, the
    Admin or an unchanged link, and a value that is still not an id after cleaning stays a 4xx, never a 500."""
    agent, office, own = world["agent"], world["office"], world["own"]
    mine = _receipt(agent, f" {own}\n")
    assert mine.status_code == 200, mine.text
    assert _stored("receipts", mine.json()["id"])["customerId"] == own      # stored clean, as before
    assert _ad(agent, f"<{own}>").status_code == 200
    assert _receipt(world["viewer"], f"{office} ").status_code == 200
    assert _receipt(world["admin"], f"{office} ").status_code == 200
    unpaid = _receipt(agent, own, paid=False).json()
    kept = _patch(f"/api/collections/receipts/{unpaid['id']}", {"data": {"customerId": f"{own} ", "notes": "kept"},
                  "expectedLastModified": unpaid["lastModified"]}, agent)
    assert kept.status_code == 200, kept.text
    for odd in ("a b", "x" * 300, "<a b>", 5, ["c"], {"id": 1}):
        for attempt in (_receipt(agent, odd), _ad(agent, odd)):
            label = odd[:8] if isinstance(odd, str) else odd
            assert attempt.status_code in (400, 403, 404, 409, 422), (label, attempt.status_code, attempt.text[:160])
    # A lone surrogate cleans to nothing: the record saves unlinked, exactly like an empty customerId.
    for attempt in (_receipt(agent, "\ud800"), _ad(agent, "\ud800")):
        assert attempt.status_code < 500, (attempt.status_code, attempt.text[:160])


def test_an_own_customers_only_account_cannot_transfer_receipt_credit_to_a_customer_it_cannot_see(world):
    """Before: the transfer checked only that the target customer existed, so $50 of the account's own receipt landed on
    a customer it cannot see (200), and the reply and the source receipt named that customer."""
    agent, office = world["agent"], world["office"]
    source = _receipt(agent, world["own"], amount=100)
    assert source.status_code == 200, source.text
    source = source.json()
    target_id = new_id("receipts")
    refused = _transfer(agent, source, office, target_id, 5000)
    assert refused.status_code == 403 and DENIED in refused.text, (refused.status_code, refused.text[:300])
    assert world["office_name"] not in refused.text
    assert _stored("receipts", target_id) is None                       # no TRANSFER_IN on the hidden customer
    assert not (_stored("receipts", source["id"]) or {}).get("transfers")  # and nothing moved off the source
    assert _transfer(agent, source, f"{office} ", new_id("receipts"), 5000).status_code == 400  # ids are taken exactly as sent
    # A customer of its own still takes the credit.
    ok = _transfer(agent, source, world["own_other"], new_id("receipts"), 2000)
    assert ok.status_code == 200, ok.text
    assert ok.json()["targetReceipt"]["data"]["customerId"] == world["own_other"]


def test_accounts_that_may_use_the_customer_still_transfer_to_it(world):
    """The fix must not touch an account that sees every customer or the Admin, and a target that does not exist
    stays the plain 404."""
    for who in (world["viewer"], world["admin"]):
        source = _receipt(who, world["own"] if who is world["admin"] else world["job_source"], amount=40)
        assert source.status_code == 200, source.text
        source = source.json()
        moved = _transfer(who, source, world["office"], new_id("receipts"), 1000)
        assert moved.status_code == 200, moved.text
        assert moved.json()["targetReceipt"]["data"]["customerId"] == world["office"]
    agent_source = _receipt(world["agent"], world["own"], amount=10).json()
    missing = _transfer(world["agent"], agent_source, f"ownguard_missing_{TAG}", new_id("receipts"), 500)
    assert missing.status_code == 404 and "Target customer not found" in missing.text, missing.text


def test_a_driver_transfers_only_to_a_customer_of_its_own_jobs(world):
    """Before: the guard lets drivers through because they never choose a job's customer, but on a transfer they do: a
    driver holding receipts.transfer moved a delivered receipt's credit onto any customer and read its name back."""
    admin, driver = world["admin"], world["driver"]
    source = _receipt(admin, world["job_source"], amount=60, extra={"deliveryPersonId": driver["id"]})
    assert source.status_code == 200, source.text
    other_job = _receipt(admin, world["job_target"], paid=False, extra={"deliveryPersonId": driver["id"]})
    assert other_job.status_code == 200, other_job.text
    source = client.get(f"/api/collections/receipts/{source.json()['id']}", cookies=driver["cookies"])
    assert source.status_code == 200, source.text                      # the driver sees its own job
    source = source.json()
    target_id = new_id("receipts")
    refused = _transfer(driver, source, world["office"], target_id, 1000)
    assert refused.status_code == 403 and DENIED in refused.text, (refused.status_code, refused.text[:300])
    assert world["office_name"] not in refused.text
    assert _stored("receipts", target_id) is None
    # The customer of another job assigned to the same driver is within its reach.
    ok = _transfer(driver, source, world["job_target"], new_id("receipts"), 1000)
    assert ok.status_code == 200, ok.text
