"""Bug hunt: a stale initialEndDate must never move an edited ad end date back.

A top-up save rebuilds the ad's end date from ``initialEndDate`` (the end
before any top-up) plus the extension days of the whole top-up list. An empty
top-up save, or removing the last top-up, stamped ``initialEndDate`` equal to
the end date of that moment, and nothing moved that baseline when the end date
was later changed in Edit Ad (the form re-based it only while the list was
non-empty; the server re-derived initialAmountUSD but never initialEndDate).
The next money-only top-up then silently put the old end date back:
Reconciliation and the phone reminder treated an ad Facebook was still
delivering as finished.

Disposable records with a per-run TAG only (the suite shares one database).

Run with: PYTHONPATH=. pytest server/test_bug_hunt_topup_end_date.py -v
"""

import json
import os
import secrets
import shutil
import subprocess
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent.parent))
os.environ.setdefault("DATABASE_URL", "sqlite+pysqlite:///:memory:")

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import text

from server.db import db_conn, init_db, json_dumps, now_ms
from server.main import app
from server.security import PBKDF2_ITERATIONS_DEFAULT, hash_password, new_id


ROOT = Path(__file__).resolve().parent.parent
TAG = secrets.token_hex(3)
PW = "TopUpEndDateAdmin123!Secure"
client = TestClient(app, headers={"Origin": "http://testserver"}, client=("192.0.2.117", 50000))

# What the Edit Ad form sends for a date picked as 10 / 20 December
# (handleModalSubmit: new Date('2026-12-20').toISOString()).
DEC_10 = "2026-12-10T00:00:00.000Z"
DEC_20 = "2026-12-20T00:00:00.000Z"


def _login(email: str) -> dict[str, str]:
    response = client.post("/api/auth/login", json={"email": email, "password": PW})
    assert response.status_code == 200, response.text
    cookies = {"albayan_session": response.cookies.get("albayan_session")}
    client.cookies.clear()
    return cookies


@pytest.fixture(scope="module")
def admin():
    init_db()
    password = hash_password(PW, iterations=PBKDF2_ITERATIONS_DEFAULT)
    now = now_ms()
    email = f"topup-end-date-{TAG}@tests.albayanhub.com"
    with db_conn() as conn:
        conn.execute(
            text(
                "INSERT INTO users (id,name,email,role,permissions_json,password_hash,password_salt,"
                "password_algo,password_iterations,deleted,created_at,created_by,last_modified) "
                "VALUES (:id,'Top-up End Date Admin',:email,'Admin',:perm,:h,:s,:a,:i,false,:now,NULL,:now)"
            ),
            {"id": new_id("user"), "email": email, "perm": json_dumps({}),
             "h": password.hash_hex, "s": password.salt_hex, "a": password.algo,
             "i": password.iterations, "now": now},
        )
    return _login(email)


def _create(collection: str, entity_id: str, data: dict, cookies: dict[str, str]) -> dict:
    response = client.post(
        f"/api/collections/{collection}", json={"id": entity_id, "data": data}, cookies=cookies
    )
    assert response.status_code == 200, response.text
    return response.json()


def _paid_ad(name: str, admin, *, end_date: str = DEC_10, budget: float = 50) -> dict:
    """A paid ad funded from a $100 receipt."""
    customer_id, receipt_id, ad_id = f"tued_{name}_{TAG}_c", f"tued_{name}_{TAG}_r", f"tued_{name}_{TAG}_a"
    _create("customers", customer_id,
            {"name": customer_id, "phone": "092" + str(secrets.randbelow(10**7)).zfill(7)}, admin)
    _create("receipts", receipt_id, {
        "recordType": "receipt", "customerId": customer_id, "amountUSD": 100, "amountLocal": 500,
        "exchangeRate": 5, "status": "Paid", "isPaid": True, "deliveryStatus": "Office",
    }, admin)
    response = client.post("/api/ads/mutate", json={
        "action": "create", "adId": ad_id, "idempotencyKey": f"{ad_id}-create",
        "data": {
            "customerId": customer_id, "paymentStatus": "paid", "exchangeRate": 5,
            "startDate": "2026-12-01T00:00:00.000Z", "endDate": end_date, "topUps": [],
            "receiptAllocations": [{"receiptId": receipt_id, "amountUSD": budget}],
        },
    }, cookies=admin)
    assert response.status_code == 200, response.text
    ad = response.json()["ad"]
    ad["receiptIdForTest"] = receipt_id
    return ad


def _update(ad: dict, data: dict, step: str, admin):
    return client.post("/api/ads/mutate", json={
        "action": "update", "adId": ad["id"], "idempotencyKey": f"{ad['id']}-{step}",
        "expectedLastModified": ad["lastModified"], "data": data,
    }, cookies=admin)


def _saved(response, ad: dict) -> dict:
    assert response.status_code == 200, response.text
    saved = response.json()["ad"]
    saved["receiptIdForTest"] = ad["receiptIdForTest"]
    return saved


def _top_up(ad: dict, top_ups: list[dict], funded: float, step: str, admin) -> dict:
    """What saveTopUps sends: the COMPLETE list plus the receipt rows for the new total."""
    return _saved(_update(ad, {
        "topUps": top_ups,
        "receiptAllocations": [{"receiptId": ad["receiptIdForTest"], "amountUSD": funded}],
    }, step, admin), ad)


def _edit_end_date(ad: dict, end_date: str, funded: float, step: str, admin) -> dict:
    """An Edit Ad save of a paid ad (buildServerAdMutationData shape, no initialEndDate)."""
    data = ad["data"]
    return _saved(_update(ad, {
        "customerId": data["customerId"], "pageId": data.get("pageId", ""), "exchangeRate": 5,
        "paymentMethod": "", "status": data.get("status", "Active"), "deliveryStatus": "Office",
        "deliveryPersonId": "", "receiptId": ad["receiptIdForTest"], "paymentStatus": "paid",
        "collectionMethod": data.get("collectionMethod", ""), "adLinks": [], "adLink": "",
        "collectionPayments": [], "startDate": data["startDate"], "endDate": end_date,
        "receiptAllocations": [{"receiptId": ad["receiptIdForTest"], "amountUSD": funded}],
        "dueAllocations": [], "linkedDeliveryReceiptId": "", "mergedPaidAllocations": [],
    }, step, admin), ad)


def _rewrite_stored_ad(ad: dict, changes: dict) -> dict:
    """Put an older stored shape on the row directly, the way old code left it."""
    with db_conn() as conn:
        row = conn.execute(
            text("SELECT data_json,last_modified FROM entities WHERE type='ads' AND id=:id"),
            {"id": ad["id"]},
        ).mappings().first()
        assert row is not None
        data = json.loads(row["data_json"])
        data.update(changes)
        modified = max(now_ms(), int(row["last_modified"]) + 1)
        data["_lastModified"] = modified
        conn.execute(
            text("UPDATE entities SET data_json=:data,last_modified=:modified WHERE type='ads' AND id=:id"),
            {"id": ad["id"], "data": json_dumps(data), "modified": modified},
        )
    return {**ad, "data": data, "lastModified": modified}


def _day(value) -> str:
    return str(value or "")[:10]


@pytest.mark.parametrize("emptied_by", ["removing_the_last_top_up", "an_empty_save"])
def test_money_only_top_up_keeps_an_end_date_edited_after_the_top_up_list_emptied(admin, emptied_by):
    """Before: the next top-up rebuilt the end from the stale initialEndDate and put 10 Dec back."""
    ad = _paid_ad(f"empty_{emptied_by[:6]}", admin)
    if emptied_by == "removing_the_last_top_up":
        ad = _top_up(ad, [{"amount": 0, "extendDays": 5, "note": "five days"}], 50, "extend", admin)
        assert _day(ad["data"]["endDate"]) == "2026-12-15"
    ad = _top_up(ad, [], 50, "empty", admin)
    assert _day(ad["data"]["endDate"]) == "2026-12-10"
    assert _day(ad["data"]["initialEndDate"]) == "2026-12-10"

    ad = _edit_end_date(ad, DEC_20, 50, "lengthen", admin)
    assert _day(ad["data"]["endDate"]) == "2026-12-20"

    ad = _top_up(ad, [{"amount": 10, "extendDays": 0, "note": "money only"}], 60, "money", admin)
    assert ad["data"]["amountUSD"] == 60
    assert _day(ad["data"]["endDate"]) == "2026-12-20", ad["data"]
    assert _day(ad["data"]["initialEndDate"]) == "2026-12-20"


def test_a_stale_baseline_already_stored_by_old_code_no_longer_reverts_the_end_date(admin):
    """Before: rows the old code left with initialEndDate behind endDate lost their end date on the next top-up."""
    ad = _paid_ad("stale_row", admin, end_date=DEC_20)
    ad = _rewrite_stored_ad(ad, {"initialEndDate": "2026-12-10T00:00:00Z", "topUps": []})

    ad = _top_up(ad, [{"amount": 0, "extendDays": 3, "note": "three days"}], 50, "extend", admin)
    assert _day(ad["data"]["endDate"]) == "2026-12-23", ad["data"]
    assert _day(ad["data"]["initialEndDate"]) == "2026-12-20"


def test_an_end_date_edit_rebases_initial_end_date_under_saved_top_ups(admin):
    """Before: an edit that did not send initialEndDate kept the old baseline, so the next top-up reverted it."""
    ad = _paid_ad("rebase", admin)
    ad = _top_up(ad, [{"amount": 20, "extendDays": 2, "note": "two days"}], 70, "first", admin)
    assert _day(ad["data"]["endDate"]) == "2026-12-12"
    first = ad["data"]["topUps"][0]

    ad = _edit_end_date(ad, "2026-12-25T00:00:00.000Z", 70, "lengthen", admin)
    assert _day(ad["data"]["endDate"]) == "2026-12-25"
    assert _day(ad["data"]["initialEndDate"]) == "2026-12-23", ad["data"]
    assert ad["data"]["initialAmountUSD"] == 50

    ad = _top_up(ad, [first, {"amount": 10, "extendDays": 0, "note": "money only"}], 80, "second", admin)
    assert ad["data"]["amountUSD"] == 80
    assert _day(ad["data"]["endDate"]) == "2026-12-25", ad["data"]

    # Removing the two-day top-up still shrinks the run back by two days.
    ad = _top_up(ad, [ad["data"]["topUps"][1]], 60, "remove", admin)
    assert ad["data"]["amountUSD"] == 60
    assert _day(ad["data"]["endDate"]) == "2026-12-23"


def test_top_up_end_date_rules_that_already_worked_are_unchanged(admin):
    """Guards: old rows fall back to endDate, removal shrinks the end, plain edits add no baseline."""
    plain = _paid_ad("plain", admin)
    plain = _edit_end_date(plain, DEC_20, 50, "edit", admin)
    assert "initialEndDate" not in plain["data"]

    ad = _paid_ad("legacy", admin)
    assert "initialEndDate" not in ad["data"]
    ad = _top_up(ad, [{"amount": 5, "extendDays": 3, "note": "three days"}], 55, "extend", admin)
    assert _day(ad["data"]["endDate"]) == "2026-12-13"
    assert _day(ad["data"]["initialEndDate"]) == "2026-12-10"
    ad = _top_up(ad, [], 50, "remove", admin)
    assert _day(ad["data"]["endDate"]) == "2026-12-10"


def test_an_unreadable_end_date_is_refused_by_a_top_up_and_never_breaks_an_edit(admin):
    """Guards: the stored-end-date 409 stays, and an edit never guesses a baseline it cannot work out."""
    broken = _paid_ad("broken", admin, end_date="not-a-date")
    refused = _update(broken, {
        "topUps": [{"amount": 10, "extendDays": 0}],
        "receiptAllocations": [{"receiptId": broken["receiptIdForTest"], "amountUSD": 60}],
    }, "topup", admin)
    assert refused.status_code == 409, refused.text
    assert "Stored ad end date is invalid" in refused.text

    ad = _paid_ad("legacy_days", admin)
    ad = _top_up(ad, [{"amount": 10, "extendDays": 2}], 60, "extend", admin)
    ad = _rewrite_stored_ad(ad, {"topUps": [{"amount": 10, "extendDays": "two days"}]})
    ad = _edit_end_date(ad, DEC_20, 60, "edit", admin)
    assert _day(ad["data"]["endDate"]) == "2026-12-20"
    assert _day(ad["data"]["initialEndDate"]) == "2026-12-10"  # kept, not guessed


# --------------------------------------------------------------- the browser mirror

_CLIENT_SCRIPT = r"""
const path = require('path');
const loadBrowserSource = require(path.join(process.argv[1], 'scripts/helpers/load-browser-source'));
(async () => {
  const { sandbox, state, run } = loadBrowserSource();
  const saved = [];
  sandbox.updateRecord = async (collection, id, updates) => { saved.push(JSON.parse(JSON.stringify(updates))); return true; };
  sandbox.closeModal = () => {};
  // Local mode: an ad whose top-up list was emptied (initialEndDate stamped
  // 10 Dec) and whose end date was then moved to 20 Dec in Edit Ad.
  state.ads = [{
    id: 'ad1', recordType: 'ad', customerId: 'c1', status: 'Active', paymentStatus: 'paid', isPaid: true,
    amountUSD: 80, amountLocal: 400, exchangeRate: 5, initialAmountUSD: 80, _lastModified: 1,
    endDate: '2026-12-20T00:00:00.000Z', initialEndDate: '2026-12-10T00:00:00.000Z', topUps: []
  }];
  state.modalData = state.ads[0];
  run("tempTopUps = [{ date: '2026-12-01T00:00:00.000Z', amount: 10, extendDays: 0, note: 'money only' }]");
  await sandbox.saveTopUps();
  const baseEnd = typeof sandbox.getAdTopUpBaseEnd === 'function' ? sandbox.getAdTopUpBaseEnd : () => null;
  process.stdout.write(JSON.stringify({ topUpSave: saved[0] || null, baseEnd: baseEnd(state.ads[0]),
    baseEndWithTopUps: baseEnd({ ...state.ads[0], topUps: [{ amount: 5, extendDays: 2 }] }) }));
})().catch(error => { console.error(error); process.exit(1); });
"""


def test_browser_top_up_save_keeps_an_end_date_edited_after_the_list_emptied():
    """Before: saveTopUps rebuilt the end from the stale initialEndDate, so a money-only top-up reverted it."""
    node = shutil.which("node")
    needed = (ROOT / "scripts" / "helpers" / "load-browser-source.js", ROOT / "src" / "manifest.json")
    if not node or not all(path.exists() for path in needed):
        pytest.skip("node and the browser source are needed for the client mirror check")
    result = subprocess.run(
        [node, "-e", _CLIENT_SCRIPT, str(ROOT)],
        capture_output=True, text=True, timeout=120, cwd=str(ROOT),
    )
    assert result.returncode == 0, result.stderr
    out = json.loads(result.stdout)

    top_up = out["topUpSave"]
    assert top_up is not None
    assert top_up["amountUSD"] == 90
    assert _day(top_up["endDate"]) == "2026-12-20", top_up
    assert _day(top_up["initialEndDate"]) == "2026-12-20"
    assert _day(out["baseEnd"]) == "2026-12-20"
    assert _day(out["baseEndWithTopUps"]) == "2026-12-10"  # saved top-ups: the stored baseline stays the base


_EDIT_SCRIPT = r"""
const path = require('path');
const loadBrowserSource = require(path.join(process.argv[1], 'scripts/helpers/load-browser-source'));
const { sandbox } = loadBrowserSource();
const rebase = sandbox.getAdTopUpBaselineUpdates;
process.stdout.write(JSON.stringify({
  emptiedList: rebase({ amountUSD: 50, initialAmountUSD: 50, endDate: '2026-12-10T00:00:00.000Z',
    initialEndDate: '2026-12-10T00:00:00.000Z', topUps: [] }, 80, '2026-12-20T00:00:00.000Z'),
  savedTopUps: rebase({ amountUSD: 70, initialAmountUSD: 50, endDate: '2026-12-12T00:00:00.000Z',
    initialEndDate: '2026-12-10T00:00:00.000Z', topUps: [{ amount: 20, extendDays: 2 }] }, 70, '2026-12-25T00:00:00.000Z'),
  plain: rebase({ amountUSD: 50, endDate: '2026-12-10T00:00:00.000Z' }, 60, '2026-12-20T00:00:00.000Z'),
}));
"""


def test_edit_ad_form_rebases_the_baselines_once_the_ad_carries_them():
    """Before: Edit Ad re-based initialEndDate/initialAmountUSD only while the top-up list was non-empty."""
    node = shutil.which("node")
    needed = (ROOT / "scripts" / "helpers" / "load-browser-source.js", ROOT / "src" / "manifest.json")
    if not node or not all(path.exists() for path in needed):
        pytest.skip("node and the browser source are needed for the client mirror check")
    result = subprocess.run(
        [node, "-e", _EDIT_SCRIPT, str(ROOT)],
        capture_output=True, text=True, timeout=120, cwd=str(ROOT),
    )
    assert result.returncode == 0, result.stderr
    out = json.loads(result.stdout)
    # An emptied list: both baselines equal the values being saved.
    assert out["emptiedList"] == {"initialAmountUSD": 80, "initialEndDate": "2026-12-20T00:00:00.000Z"}
    assert out["savedTopUps"] == {"initialAmountUSD": 50, "initialEndDate": "2026-12-23T00:00:00.000Z"}
    assert out["plain"] == {}  # an ad that never had a top-up gains no baseline
