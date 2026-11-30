"""Bug hunt regressions (group w17-studio-alert-posts).

* server-studio-37#1: a staff-channel POST the webhook accepts AFTER the caller's wait ended left
  the stop request / alert row without ``channelSentAt``; it was posted again after a restart and
  kept using a send slot on every pass. The heartbeat watch forgot its episode the same way.
* server-studio-40#1: approval of an Instagram boost passed although the post's own Instagram
  account had been unlinked, as long as the customer still had another Instagram account linked.

The webhook and Meta are faked (operations._send_alert, MetaAdsClient._request); nothing here
reaches the network. Setup copied from server/test_studio_alert_out.py and server/test_studio_posts.py.
"""

import os
import secrets
import sys
import threading
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent.parent))
os.environ.setdefault("DATABASE_URL", "sqlite+pysqlite:///:memory:")
os.environ.setdefault("ALBAYAN_META_BACKGROUND_SYNC", "false")

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import text

import server.meta_ads as meta_ads
from server import operations
from server.db import db_conn, init_db, json_dumps, json_loads, now_ms
from server.main import app
from server.rate_limiter import reset_rate_limit
from server.security import PBKDF2_ITERATIONS_DEFAULT, hash_password, new_id
from server.systems.ads_studio import studio_alert_out, studio_alerts_meta, studio_posts, studio_stop
from server.systems.ads_studio.studio_alert_out import (
    STOP_TYPE,
    WEBHOOK_ENV,
    report_heartbeat,
    reset_channel_state,
    send_pending,
)
from server.systems.ads_studio.studio_jobs import ALERTS_TYPE, JOB_STATE_TYPE, raise_alert

TAG = secrets.token_hex(4)
PASSWORD = "StudioAlertPostsPassword123!"
UTC = timezone.utc
WEBHOOK = "https://hooks.example.test/albayan"
client = TestClient(app, headers={"Origin": "http://testserver"})
CAMPAIGNS = "adCampaignRequests"
CUSTOMER_PERMISSIONS = {CAMPAIGNS: ["viewOwn", "add", "editOwn", "deleteOwn", "submitOwn", "stopOwn"]}
T13 = "This post is not from your linked page"
PAGE_A, PAGE_A2 = "6200000000001", "6200000000002"
IG_A, IG_C = "17841400000000177", "17841400000000188"


# ------------------------------------------------------------------ the staff channel (server-studio-37#1)

def _rows_of(entity_type: str) -> list[dict]:
    with db_conn() as conn:
        return [dict(r) for r in conn.execute(text("SELECT * FROM entities WHERE type=:t"), {"t": entity_type}).mappings().all()]


def _replace_rows(entity_type: str, rows: list[dict]) -> None:
    with db_conn() as conn:
        conn.execute(text("DELETE FROM entities WHERE type=:t"), {"t": entity_type})
        for row in rows:
            conn.execute(
                text("INSERT INTO entities (type,id,data_json,deleted,created_at,created_by,last_modified) "
                     "VALUES (:type,:id,:data_json,:deleted,:created_at,:created_by,:last_modified)"),
                row,
            )


@pytest.fixture
def channel(monkeypatch):
    """Only this test's rows in the channel queue (the others are put back after), a short wait, and a
    webhook that accepts each POST ``late`` seconds after it started (or blocks until ``release``)."""
    init_db()
    saved = {row_type: _rows_of(row_type) for row_type in (ALERTS_TYPE, STOP_TYPE)}
    for row_type in saved:
        _replace_rows(row_type, [])
    monkeypatch.setattr(studio_stop, "notify_channel_soon", lambda: None)
    monkeypatch.setattr(studio_alert_out, "SEND_WAIT_SECONDS", 0.2)
    monkeypatch.setenv(WEBHOOK_ENV, WEBHOOK)
    reset_channel_state()
    state = {"posted": [], "late": 0.6, "release": None}
    done = threading.Event()

    def slow_endpoint(kind, severity, message, details=None, line=None):
        state["posted"].append(kind)
        if state["release"] is not None and kind.endswith(state["release"]["key"]):
            state["release"]["event"].wait(10)
        else:
            time.sleep(state["late"])
        done.set()
        return True

    monkeypatch.setattr(operations, "_send_alert", slow_endpoint)
    state["done"] = done
    yield state
    if state["release"] is not None:
        state["release"]["event"].set()
    reset_channel_state()
    for row_type, rows in saved.items():
        _replace_rows(row_type, rows)


def _row(row_type: str, row_id: str) -> dict:
    with db_conn() as conn:
        raw = conn.execute(text("SELECT data_json FROM entities WHERE type = :t AND id = :id"), {"t": row_type, "id": row_id}).scalar()
    return json_loads(raw) if raw else {}


def _wait_for(check, seconds: float = 5.0) -> bool:
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        if check():
            return True
        time.sleep(0.05)
    return bool(check())


def _alert(now: datetime, label: str) -> str:
    with db_conn() as conn:
        row, _new = raise_alert(conn, "integrity_violation", related_type=JOB_STATE_TYPE,
                                related_id=f"scan-{label}-{TAG}", now=now)
    return row["id"]


def _stop_row(now: datetime) -> str:
    row_id = f"stop_late_{TAG}_{secrets.token_hex(3)}"
    stamp = int(now.timestamp() * 1000)
    data = {"id": row_id, "ticketNumber": f"T-{secrets.randbelow(10**6):06d}", "state": "open", "campaignId": "",
            "_created": stamp, "_lastModified": stamp}
    with db_conn() as conn:
        conn.execute(
            text("INSERT INTO entities (type,id,data_json,deleted,created_at,created_by,last_modified) "
                 "VALUES (:type,:id,:data,false,:stamp,NULL,:stamp)"),
            {"type": STOP_TYPE, "id": row_id, "data": json_dumps(data), "stamp": stamp},
        )
    return row_id


@pytest.mark.parametrize("row_type", [ALERTS_TYPE, STOP_TYPE])
def test_a_webhook_that_accepts_after_the_wait_still_stamps_the_row(channel, row_type):
    """Before: the POST outlived the 15 s wait, the webhook accepted it, the row stayed unstamped and
    was posted a second time after a restart."""
    now = datetime.now(UTC)
    row_id = _alert(now, "late") if row_type == ALERTS_TYPE else _stop_row(now)
    first = send_pending(now)
    assert first["alerts"] == [] and first["stopRequests"] == []  # the wait ended before the answer
    assert channel["done"].wait(5)
    assert _wait_for(lambda: bool(_row(row_type, row_id).get("channelSentAt"))), "the late acceptance was never stamped"
    reset_channel_state()  # a restart forgets the in-process dedupe
    send_pending(now + timedelta(minutes=5))
    time.sleep(0.1)
    assert len(channel["posted"]) == 1, channel["posted"]


def test_a_send_still_in_flight_does_not_use_a_send_slot(channel, monkeypatch):
    """Before: a POST still running kept taking one of the pass's sends, so newer alerts waited."""
    monkeypatch.setattr(studio_alert_out, "SENDS_PER_PASS", 1)
    now = datetime.now(UTC)
    first_id, second_id = _alert(now, "one"), _alert(now, "two")
    hanging = threading.Event()
    channel["release"] = {"key": "", "event": hanging}  # every POST hangs until released
    out = send_pending(now)
    assert out["skipped"] == 1 and len(channel["posted"]) == 1
    sent_first = channel["posted"][0].split(":", 1)[1]
    other = second_id if sent_first == first_id else first_id
    send_pending(now)
    assert len(channel["posted"]) == 2 and channel["posted"][1] == f"integrity_violation:{other}", channel["posted"]
    hanging.set()


def test_a_heartbeat_notification_accepted_late_keeps_the_episode_reported(channel):
    """Before: the watch forgot the episode when the wait ended, so every later watch raised the
    admin-list alert again although the channel had the notification."""
    now = datetime(2026, 9, 25, 14, 15, tzinfo=UTC)
    beat = {"enabled": True, "runningHere": False, "lastTickAt": "2026-09-25T14:00:00Z", "ageSeconds": 900, "late": True}
    try:
        assert report_heartbeat(beat, now) is False  # the wait ended before the answer
        assert channel["done"].wait(5)
        time.sleep(0.1)
        assert studio_alert_out._HEARTBEAT["key"] == "2026-09-25T14:00:00Z"
        assert report_heartbeat({**beat, "ageSeconds": 1200}, now) is False and len(channel["posted"]) == 1
    finally:
        with db_conn() as conn:
            conn.execute(text("DELETE FROM entities WHERE type = :t AND data_json LIKE :like"),
                         {"t": ALERTS_TYPE, "like": "%studio-jobs:2026-09-25T14:%"})


# ------------------------------------------------------------------ the Instagram approval (server-studio-40#1)

def _login(email: str) -> dict:
    response = client.post("/api/auth/login", json={"email": email, "password": PASSWORD})
    assert response.status_code == 200, response.text
    cookies = {"albayan_session": response.cookies.get("albayan_session")}
    client.cookies.clear()
    return cookies


def _insert_admin() -> dict:
    password_hash = hash_password(PASSWORD, iterations=PBKDF2_ITERATIONS_DEFAULT)
    stamp = now_ms()
    user_id = new_id("bh_posts_admin")
    email = f"bh-alert-posts-admin-{TAG}@tests.albayanhub.com"
    with db_conn() as conn:
        conn.execute(
            text(
                "INSERT INTO users (id,name,email,role,permissions_json,password_hash,password_salt,"
                "password_algo,password_iterations,deleted,created_at,created_by,last_modified) "
                "VALUES (:id,'BH Posts Admin',:email,'Admin',:permissions,:hash,:salt,:algo,:iterations,false,:stamp,NULL,:stamp)"
            ),
            {"id": user_id, "email": email, "permissions": json_dumps({}), "hash": password_hash.hash_hex,
             "salt": password_hash.salt_hex, "algo": password_hash.algo, "iterations": password_hash.iterations,
             "stamp": stamp},
        )
    return {"id": user_id, "cookies": _login(email)}


def _create_user(admin: dict, label: str, permissions: dict, *, subscribe: bool, fund_minor: int = 0) -> dict:
    email = f"bh-alert-posts-{label}-{TAG}@tests.albayanhub.com"
    created = client.post(
        "/api/users",
        json={"name": f"BH Posts {label}", "email": email, "password": PASSWORD, "role": "Employee",
              "permissions": permissions},
        cookies=admin["cookies"],
    )
    assert created.status_code == 200, created.text
    user = {"id": created.json()["id"], "cookies": _login(email)}
    if subscribe:
        bought = client.post("/api/subscriptions/purchase",
                             json={"serviceId": "ad_maker", "idempotencyKey": f"bh-alert-posts-sub-{label}-{TAG}"},
                             cookies=user["cookies"])
        assert bought.status_code == 200, bought.text
    if fund_minor:
        funded = client.post(
            "/api/wallet/top-ups",
            json={"userId": user["id"], "amountMinor": fund_minor, "currency": "USD",
                  "idempotencyKey": f"bh-alert-posts-fund-{label}-{TAG}", "memo": "Bug hunt posts test funding"},
            cookies=admin["cookies"],
        )
        assert funded.status_code == 200, funded.text
    return user


def _set_intake_cap(admin: dict, cap: int) -> int:
    current = client.get("/api/studio/admin/settings/intake", cookies=admin["cookies"])
    assert current.status_code == 200, current.text
    record = current.json()
    saved = client.put("/api/studio/admin/settings/intake",
                       json={"expectedVersion": record["version"], "value": {**record["value"], "maxSubmissionsPerDay": cap}},
                       cookies=admin["cookies"])
    assert saved.status_code == 200, saved.text
    return int(record["value"]["maxSubmissionsPerDay"])


@pytest.fixture(scope="module")
def actors():
    init_db()
    admin = _insert_admin()
    actors = {
        "admin": admin,
        "owner": _create_user(admin, "owner", CUSTOMER_PERMISSIONS, subscribe=True, fund_minor=1_000_000),
        "reviewer": _create_user(admin, "reviewer", {CAMPAIGNS: ["view", "review"]}, subscribe=False),
    }
    previous_cap = _set_intake_cap(admin, 500)
    yield actors
    _set_intake_cap(admin, previous_cap)


class FakeGraph:
    """Answers MetaAdsClient._request by (method, path); records every call."""

    def __init__(self):
        self.calls = []
        self.routes = {}

    def request(self, method, path, *, params=None, data=None, access_token=None, use_headroom=False):
        self.calls.append((method, path))
        answer = self.routes.get((method, path))
        if answer is None:
            raise AssertionError(f"unexpected Graph {method} {path}")
        if isinstance(answer, Exception):
            raise answer
        return answer(params) if callable(answer) else answer


@pytest.fixture
def graph(actors, monkeypatch):
    saved = _rows_of("socialPages")
    _replace_rows("socialPages", [])
    fake = FakeGraph()
    monkeypatch.setattr(meta_ads.MetaAdsClient, "_request", lambda self, method, path, **kw: fake.request(method, path, **kw))
    for page in (PAGE_A, PAGE_A2):
        fake.routes[("GET", page)] = {"id": page, "access_token": f"PAGE-TOKEN-{page}"}
    monkeypatch.setenv("ALBAYAN_META_ACCESS_TOKEN", "system-token-never-leaks")
    monkeypatch.setenv("ALBAYAN_META_APP_SECRET", "app-secret-never-leaks")
    monkeypatch.setattr(meta_ads, "_META_REMOTE_BACKOFF_UNTIL", 0.0)
    monkeypatch.setattr(meta_ads, "_META_PROVIDER_STATE_REFRESHED_AT", 0.0)
    monkeypatch.setattr(meta_ads, "_META_APP_WIDE_UNTIL", 0.0)
    monkeypatch.setattr(meta_ads, "_META_APP_WIDE_REASON", "")
    monkeypatch.setattr(meta_ads, "_META_LANE_STATES",
                        {"studio_results": meta_ads._MetaLaneState(), "page": meta_ads._MetaLaneState()})
    monkeypatch.setattr(meta_ads, "_META_LANE_STATE_REFRESHED_AT", 0.0)
    monkeypatch.setattr(studio_alerts_meta, "after_authorization_failure", lambda: False)
    meta_ads._PAGE_TOKEN_CACHE.clear()
    studio_posts.clear_cache()
    for user in actors.values():
        for bucket in ("studio:linked-pages:", "studio:recent-posts:", "ad-studio:mutations:", "ad-studio:media:"):
            reset_rate_limit(f"{bucket}{user['id']}")
    yield fake
    meta_ads._PAGE_TOKEN_CACHE.clear()
    studio_posts.clear_cache()
    _replace_rows("socialPages", saved)


def _page(owner: dict, row_id: str, meta_page_id: str, platform: str, ig_user_id: str, stamp: int) -> str:
    data = {"id": row_id, "_created": stamp, "_lastModified": stamp, "_deleted": False, "ownerId": owner["id"],
            "metaPageId": meta_page_id, "platform": platform, "igUserId": ig_user_id,
            "name": f"Page {meta_page_id}", "healthy": True}
    with db_conn() as conn:
        conn.execute(
            text("INSERT INTO entities (type,id,data_json,deleted,created_at,created_by,last_modified) "
                 "VALUES ('socialPages',:id,:data,false,:stamp,:owner,:stamp)"),
            {"id": row_id, "data": json_dumps(data), "stamp": stamp, "owner": owner["id"]},
        )
    return row_id


def _boost(name: str, **extra) -> dict:
    from server.operations import _business_today

    start = _business_today() + timedelta(days=60)
    return {
        "name": name, "boostType": "boost_post", "platforms": ["instagram"], "pageName": "Owner Shop",
        "locationKeys": ["tripoli", "benghazi"], "startDate": start.isoformat(),
        "endDate": (start + timedelta(days=10)).isoformat(),
        "durationDays": 11, "budgetMinorUSD": 2500, "budgetType": "lifetime", **extra,
    }


def _create(user: dict, data: dict) -> dict:
    created = client.post(f"/api/collections/{CAMPAIGNS}", json={"id": new_id("campaign"), "data": data},
                          cookies=user["cookies"])
    assert created.status_code == 200, created.text
    return created.json()


def _submit(user: dict, entity: dict):
    return client.post(f"/api/ad-studio/campaigns/{entity['id']}/submit",
                       json={"expectedLastModified": entity["lastModified"], "operationId": f"bh-submit-{new_id('op')}"},
                       cookies=user["cookies"])


def _approve(actors, entity: dict):
    return client.post(f"/api/ad-studio/campaigns/{entity['id']}/review",
                       json={"expectedLastModified": entity["lastModified"], "decision": "Approved", "note": "",
                             "operationId": f"bh-approve-{new_id('op')}"},
                       cookies=actors["reviewer"]["cookies"])


def _unlink(row_id: str) -> None:
    with db_conn() as conn:
        conn.execute(text("UPDATE entities SET deleted=true WHERE type='socialPages' AND id=:id"), {"id": row_id})


def _two_ig_accounts(actors) -> dict:
    base = now_ms()
    return {
        "a_ig": _page(actors["owner"], f"bh_spg_a_ig_{TAG}_{secrets.token_hex(2)}", PAGE_A, "ig", IG_A, base),
        "c_ig": _page(actors["owner"], f"bh_spg_c_ig_{TAG}_{secrets.token_hex(2)}", PAGE_A2, "ig", IG_C, base + 1),
    }


@pytest.mark.parametrize("matched_by", ["kept_list", "meta_read"])
def test_approval_refuses_an_instagram_post_whose_account_was_unlinked(actors, graph, matched_by):
    """Before: the post's Instagram account was unlinked before review, the customer still had another
    Instagram account linked, and the approval passed and captured the budget."""
    pages = _two_ig_accounts(actors)
    media = "18000000000000302" if matched_by == "kept_list" else "17999999999999302"
    if matched_by == "kept_list":
        graph.routes[("GET", f"{IG_A}/media")] = {"data": [
            {"id": media, "caption": "A post", "media_type": "IMAGE", "media_url": "https://scontent.cdninstagram.com/x.jpg",
             "permalink": "https://www.instagram.com/p/XYZ/", "timestamp": "2026-09-25T09:00:00+0000"}]}
        listed = client.get(f"/api/studio/pages/{pages['a_ig']}/recent-posts", cookies=actors["owner"]["cookies"])
        assert listed.status_code == 200, listed.text
    else:
        graph.routes[("GET", media)] = {"id": media, "owner": {"id": IG_A}, "username": "ownershop"}
    entity = _create(actors["owner"], _boost(f"IG boost {matched_by}", sourcePostId=media, sourcePostPlatform="ig"))
    submitted = _submit(actors["owner"], entity)
    assert submitted.status_code == 200, submitted.text
    _unlink(pages["a_ig"])
    before = len(graph.calls)
    refused = _approve(actors, submitted.json())
    assert refused.status_code == 400 and refused.json()["detail"] == T13, refused.text
    assert len(graph.calls) == before  # approval still asks Meta nothing
    with db_conn() as conn:
        stored = json_loads(conn.execute(text("SELECT data_json FROM entities WHERE type=:t AND id=:id"),
                                         {"t": CAMPAIGNS, "id": entity["id"]}).scalar())
    assert stored["status"] == "Submitted" and not stored.get("paymentTransactionId")


def test_approval_still_passes_while_the_posts_account_stays_linked(actors, graph):
    """The fix must not refuse the normal case: the matched account still linked, another one unlinked."""
    pages = _two_ig_accounts(actors)
    media = "17999999999999303"
    graph.routes[("GET", media)] = {"id": media, "owner": {"id": IG_A}, "username": "ownershop"}
    entity = _create(actors["owner"], _boost("IG boost kept", sourcePostId=media, sourcePostPlatform="ig"))
    submitted = _submit(actors["owner"], entity)
    assert submitted.status_code == 200, submitted.text
    _unlink(pages["c_ig"])
    studio_posts.clear_cache()
    approved = _approve(actors, submitted.json())
    assert approved.status_code == 200, approved.text


def test_a_request_submitted_before_the_fix_keeps_the_old_approval_check(actors, graph):
    """Existing Submitted rows carry no remembered account: they keep today's check (DATA_COMPATIBILITY)."""
    pages = _two_ig_accounts(actors)
    media = "17999999999999304"
    graph.routes[("GET", media)] = {"id": media, "owner": {"id": IG_A}, "username": "ownershop"}
    entity = _create(actors["owner"], _boost("IG boost old row", sourcePostId=media, sourcePostPlatform="ig"))
    submitted = _submit(actors["owner"], entity)
    assert submitted.status_code == 200, submitted.text
    with db_conn() as conn:
        raw = json_loads(conn.execute(text("SELECT data_json FROM entities WHERE type=:t AND id=:id"),
                                      {"t": CAMPAIGNS, "id": entity["id"]}).scalar())
        raw.pop("sourcePostAccountId", None)
        conn.execute(text("UPDATE entities SET data_json=:d WHERE type=:t AND id=:id"),
                     {"d": json_dumps(raw), "t": CAMPAIGNS, "id": entity["id"]})
    _unlink(pages["a_ig"])
    approved = _approve(actors, submitted.json())
    assert approved.status_code == 200, approved.text
