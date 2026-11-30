"""Bug hunt: a staff raise on a grown unpaid In-Shop receipt was wiped when staff had cut it earlier.

The debt split added every staff move (between or after the server's own amount writes) to one
signed "on top" delta. A staff CUT made while the manual debt was larger than the ads' money made
that delta negative. When the ads later grew past the receipt, the growth to exactly the ads' money
used the cut up, but the delta still carried it, so a later staff RAISE was netted against a cut
that no longer existed. Every restart ("System startup repair") and every harmless save of the ad
then released the staff's charge:

  $50 manual -> ad needs $60 (grown to $60) -> ad cut to $10 (released to $50)
  -> staff correct it to $40 -> ad needs $60 again (grown by the $20 shortfall)
  -> staff add a $10 charge: $70 ... and the next boot or ad save put it back to $60.

A cut now first undoes the staff's own raises and then lowers the manual base, so it can never
cancel a later raise. Every repair here runs on each deploy, so the startup run goes TWICE.

Run with:
  PYTHONPATH=. pytest server/test_bug_hunt_unpaid_receipt_growth_raise.py -v
"""

import json
import os
import random
import secrets
from copy import deepcopy

os.environ.setdefault("DATABASE_URL", "sqlite+pysqlite:///:memory:")

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import text

from server import main
from server.db import db_conn, init_db, json_dumps, now_ms
from server.financial_core import _financial_due_total
from server.security import PBKDF2_ITERATIONS_DEFAULT, hash_password, new_id
from server.unpaid_receipt_growth import (
    _manual_debt_target_minor,
    _proven_manual_debt_split_minor,
    repair_legacy_unpaid_receipt_overgrowth,
)

client = TestClient(main.app, headers={"Origin": "http://testserver"})
TAG = secrets.token_hex(3)
ADMIN_EMAIL = f"b21-admin-{TAG}@tests.albayanhub.com"
PASSWORD = "BugHuntB21Growth123!Secure"

FORM_HISTORY = pytest.mark.parametrize("form_history", [True, False], ids=["form-history", "no-history"])


# ------------------------------------------------------------ history rows

def _growth(frm, to, ad_id="b21-ad", field="Funding Ad"):
    """The event the SERVER writes when an ad grows/releases the receipt (or startup repairs it)."""
    return {"editedAt": "2026-08-01T00:00:00Z", "editedBy": "System", "changes": [
        {"field": "Amount (USD)", "from": f"${frm:.2f}", "to": f"${to:.2f}"},
        {"field": "Amount (LYD)", "from": f"{frm * 2:.2f} LYD", "to": f"{to * 2:.2f} LYD"},
        {"field": field, "from": "-", "to": ad_id},
    ]}


def _staff_edit(frm, to):
    """The event the receipt form writes when staff change the amount."""
    return {"editedAt": "2026-08-02T00:00:00Z", "editedBy": "Staff", "changes": [
        {"field": "Amount (USD)", "from": f"${frm:.2f}", "to": f"${to:.2f}"},
    ]}


def _cut_regrow_raise_history(form_history):
    """$50 -> grown $60 -> released $50 -> staff $40 -> grown $60 -> staff $70 (stored amount)."""
    history = [_growth(50, 60), _growth(60, 50)]
    if form_history:
        history.append(_staff_edit(50, 40))
    history.append(_growth(40, 60))
    if form_history:
        history.append(_staff_edit(60, 70))
    return history


# ------------------------------------------------------------ the split and target (pure)

@FORM_HISTORY
def test_a_staff_cut_used_up_by_ad_growth_no_longer_cancels_a_later_staff_raise(form_history):
    """Before: the spent -$10 cut stayed in the staff delta, the +$10 raise read as zero, the target fell to $60."""
    receipt = {"editHistory": _cut_regrow_raise_history(form_history)}
    # The cut lowered the manual debt ($50 -> $40); the raise is the staff's $10 on top.
    assert _proven_manual_debt_split_minor(receipt, 7000) == (4000, 1000)   # before: (5000, 0)
    # Unchanged ad money ($60) keeps the stored $70: nothing for a restart or ad save to release.
    assert _manual_debt_target_minor(receipt, 7000, 6000) == 7000   # before: 6000
    # The same receipt reached WITHOUT the earlier grow/release cycle reads the same.
    direct = {"editHistory": [_growth(40, 60)] + ([_staff_edit(60, 70)] if form_history else [])}
    assert _proven_manual_debt_split_minor(direct, 7000) == (4000, 1000)
    assert _manual_debt_target_minor(direct, 7000, 6000) == 7000
    # A stop at $10 releases only the ad's unspent money: the corrected $40 plus the staff's $10.
    assert _manual_debt_target_minor(receipt, 7000, 1000) == 5000
    # Growth still equals the shortfall the ad form asks for: ads at $90 on a $70 receipt -> $90.
    assert _manual_debt_target_minor(receipt, 7000, 9000) == 9000
    # The regrowth itself was unchanged: on the $40 receipt the $60 ad asked for exactly $20.
    before_regrowth = {"editHistory": [_growth(50, 60), _growth(60, 50)]}
    assert _manual_debt_target_minor(before_regrowth, 4000, 6000) == 6000


def test_a_cut_deeper_than_the_staff_raise_lowers_the_manual_debt_instead_of_eating_the_next_raise():
    """Before: the part of a cut below the staff's raise waited as a negative delta and ate the next raise."""
    # $20 grown to $100, ad back to $10 (released to $20), staff +$50 -> $70, the ad grows the
    # receipt to $90, then back to $10 (released to $70).
    history = [_growth(20, 100), _growth(100, 20), _growth(70, 90), _growth(90, 70)]
    receipt = {"editHistory": history}
    # A cut that stays inside the staff's $50 only takes it off the staff's part.
    assert _proven_manual_debt_split_minor(receipt, 4500) == (2000, 2500)
    assert _manual_debt_target_minor(receipt, 4500, 1000) == 4500
    # A deeper cut, $70 -> $15, removes the staff's $50 and $5 of the manual $20.
    assert _proven_manual_debt_split_minor(receipt, 1500) == (1500, 0)   # before: (2000, -500)
    assert _manual_debt_target_minor(receipt, 1500, 1000) == 1500
    # The ad then needs $60: it grows by exactly the $45 shortfall, and a later staff +$5 stays.
    assert _manual_debt_target_minor(receipt, 1500, 6000) == 6000
    regrown = {"editHistory": history + [_growth(15, 60)]}
    assert _manual_debt_target_minor(regrown, 6500, 6000) == 6500   # before: 6000


def test_a_save_with_unchanged_ad_money_never_moves_the_receipt_after_any_mix_of_staff_edits():
    """Before: about one in seventeen random cut/grow/raise sequences ended with a staff raise erased."""
    failures = []
    for seed in range(1200):
        rnd = random.Random(seed)
        unit = rnd.choice([100, 1000])
        current, ads, history, steps = rnd.randint(0, 10) * unit, 0, [], []
        for _ in range(14):
            roll = rnd.random()
            receipt = {"editHistory": history}
            if roll < 0.5:
                # The ad's money changes: the server grows by the form's exact shortfall or
                # releases on its own, writing a Funding Ad row either way.
                ads = rnd.randint(0, 15) * unit
                target = _manual_debt_target_minor(receipt, current, ads)
                if target != current:
                    history = history + [_growth(current / 100, target / 100)]
                    current = target
                steps.append(f"ads {ads} -> receipt {current}")
            elif roll < 0.85:
                # Staff set any amount the capacity check allows (never below the ads' money).
                amount = ads + rnd.randint(0, 10) * unit
                if rnd.random() < 0.5:
                    history = history + [_staff_edit(current / 100, amount / 100)]
                current = amount
                steps.append(f"staff -> {current}")
            else:
                # A restart: shrink-only, and only once a server growth proves the split.
                target = _manual_debt_target_minor(receipt, current, ads)
                if target < current and _proven_manual_debt_split_minor(receipt) is not None:
                    history = history + [_growth(current / 100, target / 100, field="Debt Reconciliation")]
                    current = target
                steps.append(f"boot -> {current}")
            again = _manual_debt_target_minor({"editHistory": history}, current, ads)
            if again != current:
                failures.append(f"seed {seed}: {' | '.join(steps)} => ads {ads} moves {current} -> {again}")
                break
    assert not failures, f"{len(failures)} sequences moved the receipt; first: {failures[0]}"


# ------------------------------------------------------------ in-memory startup run (raw old rows)

def _receipt_row(rid, amount, history, **extra):
    data = {
        "recordType": "receipt", "status": "Not Paid", "isPaid": False,
        "statusDetail": {"notPaidCollection": "office"}, "deliveryStatus": "Office",
        "receiptType": "", "amountUSD": amount, "amountLocal": amount * 2, "exchangeRate": 2,
        "payments": [], "transfers": [], "editHistory": history, "editCount": len(history),
        "date": "2026-08-01",
    }
    data.update(extra)
    return {"type": "receipts", "id": rid, "data_json": json.dumps(data), "deleted": False,
            "created_at": 1, "created_by": "system", "last_modified": 10}


def _in_shop_ad(ad_id, rid, due):
    data = {"recordType": "ad", "paymentStatus": "not_paid", "collectionMethod": "in_shop", "receiptId": rid,
            "receiptAllocations": [], "dueAllocations": [{"receiptId": rid, "amountUSD": due}],
            "companyFundingAllocations": []}
    return {"type": "ads", "id": ad_id, "data_json": json.dumps(data), "deleted": False,
            "created_at": 1, "created_by": "system", "last_modified": 10}


class _Store:
    """Just enough of the database for repair_legacy_unpaid_receipt_overgrowth."""

    def __init__(self, receipts, ads):
        self.rows = {"receipts": {r["id"]: r for r in receipts}, "ads": {a["id"]: a for a in ads}}
        self.writes = 0

    def data(self, rid):
        return json.loads(self.rows["receipts"][rid]["data_json"])

    def run(self):
        def batches(_conn, collection):
            yield list(self.rows[collection].values())

        def lock_row(_conn, collection, entity_id, *, postgres):
            return self.rows[collection].get(entity_id)

        def write_row(_conn, row, data):
            self.writes += 1
            self.rows["receipts"][row["id"]] = {
                **row, "data_json": json.dumps(deepcopy(data)), "last_modified": row["last_modified"] + 1,
            }

        ctx = {
            "financial_active_rows": None,
            "financial_active_row_batches": batches,
            "financial_due_total": _financial_due_total,
            "financial_valid_rate": main._financial_valid_rate,
            "financial_row_data": lambda row: json.loads(row.get("data_json") or "{}"),
            "receipt_transfer_fields": main.RECEIPT_TRANSFER_FIELDS,
            "iso_utc": lambda: "2026-11-29T12:00:00Z",
            "sanitize_str": lambda value, limit: str(value)[:limit],
            "assert_financial_period_open": lambda collection, data, *, conn: None,
            "lock_row": lock_row,
            "write_row": write_row,
            "postgres": False,
        }
        return repair_legacy_unpaid_receipt_overgrowth(object(), ctx=ctx)


@FORM_HISTORY
def test_restart_keeps_a_staff_raise_made_after_an_earlier_staff_cut(form_history):
    """Before: the startup repair wrote "System startup repair" $70 -> $60 and the staff's $10 charge was gone."""
    store = _Store(
        [_receipt_row("b21-cut-raise", 70, _cut_regrow_raise_history(form_history))],
        [_in_shop_ad("b21-cut-raise-ad", "b21-cut-raise", due=60)],
    )
    first = store.run()
    second = store.run()
    assert first["repaired"] == second["repaired"] == 0 and first["failed"] == 0, (first, second)
    assert store.writes == 0, "a restart rewrote the receipt"
    assert store.data("b21-cut-raise")["amountUSD"] == 70   # before: 60


def test_restart_still_heals_real_overgrowth_after_an_earlier_staff_cut():
    """Guard for the fix: only staff money is kept, so an ad now needing $30 still drops $70 to $40 + $10."""
    store = _Store(
        [_receipt_row("b21-cut-heal", 70, _cut_regrow_raise_history(True))],
        [_in_shop_ad("b21-cut-heal-ad", "b21-cut-heal", due=30)],
    )
    first = store.run()
    writes = store.writes
    second = store.run()
    assert first["repaired"] == 1 and second["repaired"] == 0, (first, second)
    assert store.writes == writes == 1
    assert store.data("b21-cut-heal")["amountUSD"] == 50


# ------------------------------------------------------------ API fixtures

def _seed_admin() -> None:
    pw = hash_password(PASSWORD, iterations=PBKDF2_ITERATIONS_DEFAULT)
    with db_conn() as conn:
        conn.execute(
            text("INSERT INTO users (id,name,email,role,permissions_json,password_hash,password_salt,password_algo,"
                 "password_iterations,deleted,created_at,created_by,last_modified) VALUES (:id,:name,:email,'Admin',"
                 ":perms,:hash,:salt,:algo,:iter,false,:now,NULL,:now)"),
            {"id": new_id("user"), "name": "b21 admin", "email": ADMIN_EMAIL, "perms": json_dumps({}),
             "hash": pw.hash_hex, "salt": pw.salt_hex, "algo": pw.algo, "iter": pw.iterations, "now": now_ms()},
        )


@pytest.fixture(scope="module")
def admin():
    init_db()
    _seed_admin()
    r = client.post("/api/auth/login", json={"email": ADMIN_EMAIL, "password": PASSWORD})
    assert r.status_code == 200, r.text
    cookies = {"albayan_session": r.cookies.get("albayan_session")}
    client.cookies.clear()
    return cookies


def _create(collection, entity_id, data, cookies):
    r = client.post(f"/api/collections/{collection}", json={"id": entity_id, "data": data}, cookies=cookies)
    assert r.status_code == 200, r.text
    return r.json()


def _entity(collection, entity_id, cookies):
    r = client.get(f"/api/collections/{collection}/{entity_id}", cookies=cookies)
    assert r.status_code == 200, r.text
    return r.json()


def _mutate(ad_id, key, data, cookies, **extra):
    return client.post("/api/ads/mutate", json={
        "action": "create", "adId": ad_id, "idempotencyKey": key, "data": data, **extra,
    }, cookies=cookies)


def _ad_payload(ad):
    return {k: v for k, v in ad["data"].items() if not k.startswith("_")}


def _amount(rid, cookies):
    return _entity("receipts", rid, cookies)["data"]["amountUSD"]


def _staff_set_amount(rid, amount, cookies, *, form_history):
    """PATCH the receipt the way the receipt form does (with or without its history row)."""
    receipt = _entity("receipts", rid, cookies)
    data = dict(receipt["data"])
    previous = data["amountUSD"]
    data.update({"amountUSD": amount, "amountLocal": round(amount * 5, 2)})
    if form_history:
        history = list(data.get("editHistory") or []) + [_staff_edit(previous, amount)]
        data.update({"editHistory": history, "editCount": len(history)})
    patched = client.patch(f"/api/collections/receipts/{rid}", json={
        "data": data, "expectedLastModified": receipt["lastModified"],
    }, cookies=cookies)
    assert patched.status_code == 200, patched.text


def _stored_receipt(rid):
    with db_conn() as conn:
        return conn.execute(
            text("SELECT data_json,last_modified FROM entities WHERE type='receipts' AND id=:id"), {"id": rid},
        ).mappings().first()


def _cut_regrow_raise(tag, cookies, *, form_history):
    """Walk the bug's sequence through the real routes; returns (receipt id, ad id, latest ad)."""
    cid, rid, aid = f"b21_c_{tag}_{TAG}", f"b21_r_{tag}_{TAG}", f"b21_a_{tag}_{TAG}"
    _create("customers", cid, {"name": cid, "phones": [f"09{secrets.randbelow(10**8):08d}"]}, cookies)
    receipt = _create("receipts", rid, {
        "recordType": "receipt", "customerId": cid, "amountUSD": 50, "amountLocal": 250,
        "exchangeRate": 5, "status": "Not Paid", "isPaid": False, "deliveryStatus": "Office",
        "statusDetail": {"notPaidCollection": "office"},
    }, cookies)

    def in_shop(due, growth=None, expected=None):
        data = {
            "customerId": cid, "paymentStatus": "not_paid", "collectionMethod": "in_shop", "exchangeRate": 5,
            "receiptId": rid, "receiptAllocations": [], "mergedPaidAllocations": [],
            "dueAllocations": [{"receiptId": rid, "amountUSD": due}],
        }
        if growth is not None:
            data["unpaidReceiptDebtIncrease"] = {"receiptId": rid, "amountUSD": growth,
                                                 "expectedLastModified": expected}
        return data

    # 1. The ad needs $60 on the $50 receipt: the server grows it by the $10 shortfall.
    created = _mutate(aid, f"b21-{tag}-create-{TAG}", in_shop(60, growth=10, expected=receipt["lastModified"]),
                      cookies)
    assert created.status_code == 200, created.text
    assert _amount(rid, cookies) == 60
    # 2. The ad is cut to $10: the server releases the receipt back to the manual $50.
    ad = created.json()["ad"]
    data = _ad_payload(ad)
    data["dueAllocations"] = [{"receiptId": rid, "amountUSD": 10}]
    cut = _mutate(aid, f"b21-{tag}-cut-{TAG}", data, cookies, action="update", expectedLastModified=ad["lastModified"])
    assert cut.status_code == 200, cut.text
    assert _amount(rid, cookies) == 50
    # 3. Staff correct the receipt down to $40 (the ad uses $10, so capacity allows it).
    _staff_set_amount(rid, 40, cookies, form_history=form_history)
    # 4. The ad needs $60 again: the form asks for, and the server applies, the $20 shortfall.
    ad = cut.json()["ad"]
    data = _ad_payload(ad)
    data["dueAllocations"] = [{"receiptId": rid, "amountUSD": 60}]
    data["unpaidReceiptDebtIncrease"] = {
        "receiptId": rid, "amountUSD": 20, "expectedLastModified": _entity("receipts", rid, cookies)["lastModified"],
    }
    regrown = _mutate(aid, f"b21-{tag}-regrow-{TAG}", data, cookies, action="update",
                      expectedLastModified=ad["lastModified"])
    assert regrown.status_code == 200, regrown.text
    assert _amount(rid, cookies) == 60
    # 5. Staff add a $10 charge on top.
    _staff_set_amount(rid, 70, cookies, form_history=form_history)
    assert _amount(rid, cookies) == 70
    return rid, aid, regrown.json()["ad"]


# ------------------------------------------------------------ API

@FORM_HISTORY
def test_api_restart_keeps_a_staff_raise_made_after_an_earlier_staff_cut(admin, form_history):
    """Before: every boot wrote "System startup repair" $70 -> $60 and erased the staff's $10 charge."""
    rid, _aid, _ad = _cut_regrow_raise("boot" + ("h" if form_history else "n"), admin, form_history=form_history)
    raised = _stored_receipt(rid)

    main.backfill_repair_legacy_unpaid_receipt_overgrowth()
    main.backfill_repair_legacy_unpaid_receipt_overgrowth()

    after = _stored_receipt(rid)
    assert after["last_modified"] == raised["last_modified"], "a restart rewrote the receipt"
    assert after["data_json"] == raised["data_json"]
    assert json.loads(after["data_json"])["amountUSD"] == 70   # before: 60


@FORM_HISTORY
def test_api_unrelated_ad_save_keeps_a_staff_raise_made_after_an_earlier_staff_cut(admin, form_history):
    """Before: a notes-only save of the ad wrote "Funding Ad" $70 -> $60 and returned the receipt as updated."""
    tag = "save" + ("h" if form_history else "n")
    rid, aid, ad = _cut_regrow_raise(tag, admin, form_history=form_history)

    data = _ad_payload(ad)
    data["notes"] = "renamed by staff"
    saved = _mutate(aid, f"b21-{tag}-notes-{TAG}", data, admin,
                    action="update", expectedLastModified=ad["lastModified"])
    assert saved.status_code == 200, saved.text
    assert saved.json()["updatedReceipts"] == []   # before: [the receipt]
    assert _amount(rid, admin) == 70   # before: 60

    # A stop at $10 still releases the ad's unspent money and keeps both staff edits:
    # the corrected manual $40 plus the staff's $10 charge.
    stopped = client.post(f"/api/ads/{aid}/stop", json={
        "spentMinorUSD": 1000, "customerInformed": True, "idempotencyKey": f"b21-{tag}-stop-{TAG}",
        "expectedLastModified": saved.json()["ad"]["lastModified"],
    }, cookies=admin)
    assert stopped.status_code == 200, stopped.text
    assert _amount(rid, admin) == 50

    settled = _stored_receipt(rid)
    main.backfill_repair_legacy_unpaid_receipt_overgrowth()
    main.backfill_repair_legacy_unpaid_receipt_overgrowth()
    assert _stored_receipt(rid)["last_modified"] == settled["last_modified"]
