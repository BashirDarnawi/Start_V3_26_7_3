"""Bug hunt (November 2026), group b05: a legacy request whose Meta campaign id was typed by hand.

Until 25 September 2026 the staff "Mark launched" prompt asked "Meta campaign id (optional):" and the
server stored whatever was typed, with publishStatus "live" and no ad account. Staff typed the real
Meta id, digits only. The results sync reads only a request the desk linked (an ad account AND a
campaign id, studio_results.linked_meta_ids), so such a row never gets a results row. The stage model
still counted any numeric id as a link: the row said "Checking Meta…" for ever, never reached stage
10 after its end date, and the desk's Settle list and the pulse's toSettle left it out, so nobody was
asked to return the unused money. A hand-typed id that is not a number already ended at stage 10.

Every request here is a raw old-format row (docs/DATA_COMPATIBILITY.md), never one the modern APIs
wrote. Every test creates its own users (unique e-mails per run) and removes the rows it wrote.
"""

import os
import secrets
import sys
from datetime import datetime, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent.parent))
os.environ.setdefault("DATABASE_URL", "sqlite+pysqlite:///:memory:")
os.environ.setdefault("ALBAYAN_META_BACKGROUND_SYNC", "false")

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import text

from server.db import db_conn, init_db, json_dumps, now_ms
from server.main import app
from server.security import PBKDF2_ITERATIONS_DEFAULT, hash_password, new_id
from server.systems.ads_studio import studio_results, studio_stop
from server.systems.ads_studio.studio_results import RESULTS_TYPE, derive_display_stage, results_id

TAG = secrets.token_hex(4)
PASSWORD = "StudioLegacyMetaIdPassword123!"
_HASH = hash_password(PASSWORD, iterations=PBKDF2_ITERATIONS_DEFAULT)
client = TestClient(app, headers={"Origin": "http://testserver"})
CAMPAIGNS = "adCampaignRequests"
NOW = datetime(2026, 11, 22, 10, 0, tzinfo=timezone.utc)  # the day the finder looked
HAND_TYPED = "120200000000001"  # a real-looking Meta campaign id, typed at the old prompt


def _legacy(**extra) -> dict:
    """An Approved request as the old "Mark launched" prompt left it: live, a typed id, no ad account."""
    return {"status": "Approved", "name": "Old ad", "startDate": "2026-09-10", "endDate": "2026-09-20",
            "budgetMinorUSD": 5000, "paidMinorUSD": 5000, "publishStatus": "live", "metaCampaignId": HAND_TYPED,
            "publishedAt": "2026-09-10T09:00:00Z", **extra}


# ------------------------------------------------------------------ the pure stage function

def test_hand_typed_numeric_id_past_its_end_waits_for_its_final_amount():
    """Before: stage 4 "Checking Meta…" months after the end date, although no sync ever reads it."""
    got = derive_display_stage(_legacy(), None, NOW)
    assert (got["stage"], got["stageKey"], got["variant"]) == (10, "ended_settling", "")
    assert got["checking"] is False and got["variantLabels"] is None
    # It did run on Meta: the final amount is worked out, never the "Meta never showed it" full return.
    assert got["moneyKey"] == "paid_settling" and got["metaUsedMinor"] is None and got["checkedAt"] is None
    # The same answer as a hand-typed id that is not a number (the rule the code already had).
    text_id = derive_display_stage(_legacy(metaCampaignId="camp-abc"), None, NOW)
    assert {key: text_id[key] for key in ("stage", "variant", "moneyKey", "checking")} == {
        key: got[key] for key in ("stage", "variant", "moneyKey", "checking")}


def test_hand_typed_numeric_id_before_its_end_is_not_checking_meta():
    """Before: "Checking Meta…" while no sync would ever check it (Check Meta now answers NOT_LINKED)."""
    got = derive_display_stage(_legacy(endDate="2026-12-20"), None, NOW)
    assert (got["stage"], got["stageKey"], got["variant"], got["checking"]) == (4, "approved_setup", "", False)
    assert got["variantLabels"] is None and got["moneyKey"] == "paid"
    assert got["actions"] == ["ask_to_stop", "ask"]  # marked launched: no instant full refund


def test_desk_link_not_read_yet_still_says_checking_meta():
    """Guard for the fix: a real desk link (the ad account with the id, what the sync reads) keeps "Checking Meta…"."""
    for account in ("act_9876543210", "9876543210"):
        for end in ("2026-09-20", "2026-12-20"):  # past its end too: the first read decides then
            got = derive_display_stage(_legacy(publishStatus="meta_review", metaAdAccountId=account, endDate=end), None, NOW)
            assert (got["stage"], got["variant"], got["checking"]) == (4, "checking", True), (account, end)
    # A checked results row of the hand-typed campaign (none is ever written for it) would still be read.
    row = {"campaignId": "cmp_x", "metaCampaignId": HAND_TYPED, "syncState": "ok", "lastSyncedAt": "2026-11-22T09:00:00Z",
           "adStatusCounts": {"ACTIVE": 1}, "campaignEffectiveStatus": "ACTIVE"}
    assert derive_display_stage(_legacy(endDate="2026-12-20"), row, NOW)["stage"] == 8


# ------------------------------------------------------------------ rows in the database

def _insert_user(label: str) -> dict:
    stamp = now_ms()
    user_id = new_id("legacy_meta_user")
    email = f"studio-legacy-meta-{label}-{TAG}@tests.albayanhub.com"
    with db_conn() as conn:
        conn.execute(
            text(
                "INSERT INTO users (id,name,email,role,permissions_json,password_hash,password_salt,"
                "password_algo,password_iterations,deleted,created_at,created_by,last_modified) "
                "VALUES (:id,:name,:email,'Employee',:permissions,:hash,:salt,:algo,:iterations,false,:stamp,NULL,:stamp)"
            ),
            {"id": user_id, "name": f"Legacy {label}", "email": email,
             "permissions": json_dumps({CAMPAIGNS: ["viewOwn", "add", "editOwn", "submitOwn"]}),
             "hash": _HASH.hash_hex, "salt": _HASH.salt_hex, "algo": _HASH.algo, "iterations": _HASH.iterations,
             "stamp": stamp},
        )
    response = client.post("/api/auth/login", json={"email": email, "password": PASSWORD})
    assert response.status_code == 200, response.text
    cookies = {"albayan_session": response.cookies.get("albayan_session")}
    client.cookies.clear()
    return {"id": user_id, "cookies": cookies}


@pytest.fixture(scope="module")
def owner():
    init_db()
    return _insert_user("owner")


@pytest.fixture
def seeded():
    """Collects the (type, id) rows a test wrote and deletes them afterwards."""
    written: list[tuple[str, str]] = []
    yield written
    with db_conn() as conn:
        for row_type, row_id in written:
            conn.execute(text("DELETE FROM entities WHERE type = :t AND id = :id"), {"t": row_type, "id": row_id})


def _campaign(seeded: list, owner_id: str, label: str, data: dict) -> str:
    """A raw request row (old format: inserted as stored, never through the modern APIs)."""
    campaign_id = f"leg_{label}_{TAG}"
    stamp = now_ms()
    body = {"id": campaign_id, "createdBy": owner_id, "_created": stamp, "_lastModified": stamp, "_deleted": False,
            "creativeImages": ["data:image/png;base64,AAAA"], **data}
    with db_conn() as conn:
        conn.execute(
            text(
                "INSERT INTO entities (type,id,data_json,deleted,created_at,created_by,last_modified) "
                "VALUES (:type,:id,:data,false,:stamp,:owner,:stamp)"
            ),
            {"type": CAMPAIGNS, "id": campaign_id, "data": json_dumps(body), "stamp": stamp, "owner": owner_id},
        )
    seeded.append((CAMPAIGNS, campaign_id))
    seeded.append((RESULTS_TYPE, results_id(campaign_id)))  # none is written; removed if one ever is
    return campaign_id


def _seed_kinds(seeded: list, owner_id: str) -> dict[str, str]:
    return {
        "numeric": _campaign(seeded, owner_id, "numeric", _legacy()),
        "numeric_running": _campaign(seeded, owner_id, "numrun", _legacy(endDate="2026-12-20")),
        "text": _campaign(seeded, owner_id, "text", _legacy(metaCampaignId="camp-abc")),
        "desk": _campaign(seeded, owner_id, "desk", _legacy(publishStatus="meta_review", metaCampaignId="120200000000002",
                                                             metaAdAccountId="act_9876543210")),
    }


def test_summary_and_results_card_show_the_hand_typed_numeric_id_as_ended(owner, seeded, monkeypatch):
    """Before: the customer saw "Approved — being set up in Meta / Checking Meta…" two months after the end."""
    monkeypatch.setattr(studio_results, "utc_now", lambda: NOW)
    ads = _seed_kinds(seeded, owner["id"])
    response = client.get("/api/studio/campaigns/summary", cookies=owner["cookies"])
    assert response.status_code == 200, response.text
    body = response.json()
    numeric = body[ads["numeric"]]
    assert (numeric["stage"], numeric["stageKey"], numeric["variant"], numeric["checking"]) == (10, "ended_settling", "", False)
    assert numeric["moneyKey"] == "paid_settling" and numeric["variantLabels"] is None and numeric["settleExpectedAt"] is None
    running = body[ads["numeric_running"]]
    assert (running["stage"], running["variant"], running["checking"]) == (4, "", False)
    assert (body[ads["text"]]["stage"], body[ads["text"]]["variant"]) == (10, "")
    # The desk link is read through the summary's own projection (its ad account included): still checking.
    desk = body[ads["desk"]]
    assert (desk["stage"], desk["variant"], desk["checking"]) == (4, "checking", True)

    # The results card (the classic card, the v2 detail and the team desk read it) says the same.
    card = client.get(f"/api/studio/campaigns/{ads['numeric']}/results", cookies=owner["cookies"])
    assert card.status_code == 200, card.text
    stage = card.json()["stage"]
    assert (stage["stage"], stage["variant"], stage["checking"]) == (10, "", False)
    desk_card = client.get(f"/api/studio/campaigns/{ads['desk']}/results", cookies=owner["cookies"]).json()["stage"]
    assert (desk_card["stage"], desk_card["checking"]) == (4, True)


def test_desk_settle_count_includes_the_hand_typed_numeric_id(owner, seeded):
    """Before: toSettle (the pulse, the owner dashboard, the desk's Settle list) never counted it."""
    later = datetime(2026, 12, 21, 10, 0, tzinfo=timezone.utc)  # numeric_running's end date has passed too
    with db_conn() as conn:
        before = studio_stop.launch_and_settle_counts(conn, NOW)
        before_later = studio_stop.launch_and_settle_counts(conn, later)
    _seed_kinds(seeded, owner["id"])
    with db_conn() as conn:
        after = studio_stop.launch_and_settle_counts(conn, NOW)
        after_later = studio_stop.launch_and_settle_counts(conn, later)
    # numeric and text are past their end and wait for their final amount; desk waits for its first Meta read.
    assert after["toSettle"] - before["toSettle"] == 2
    assert after["toLaunch"] == before["toLaunch"]  # every one of them carries a Meta id: none to launch
    # A month on, the hand-typed id that was still running is to settle as well; the desk link still waits.
    assert after_later["toSettle"] - before_later["toSettle"] == 3
