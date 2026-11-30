"""Bug hunt b14: Meta's zero "no end date" time (1970-01-01) on the Albayan Manager path.

Meta writes "no end date" as the zero time on some answers: an ad set end_time or a campaign
stop_time of 1970-01-01T00:00:00+0000. Albayan Studio has read that as no end since 2026-11-16
(meta_ads._real_end_time). Albayan Manager's two readers of the same fields, list_ads (discovery
and the ad picker) and get_ad_snapshot (every link and sync), kept it as a real end that had
passed. metaEndTime 1970 broke the browser's rule "Meta still delivers an ad with no end time: not
ended", so a running ad showed as ready for final spend review. An imported draft took 1 Jan 1970
as its end date, and the zero time also hid a real campaign stop time.

Every Graph answer here comes from httpx.MockTransport; nothing reaches Meta.
"""

import os
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent.parent))
os.environ.setdefault("DATABASE_URL", "sqlite+pysqlite:///:memory:")
os.environ.setdefault("ALBAYAN_META_BACKGROUND_SYNC", "false")

import httpx
import pytest
from fastapi.testclient import TestClient
from sqlalchemy import text

from server.db import db_conn, init_db, json_dumps, json_loads, now_ms
from server.main import app
from server.security import PBKDF2_ITERATIONS_DEFAULT, hash_password, new_id
import server.meta_ads as meta_ads


client = TestClient(app, headers={"Origin": "http://testserver"})
ADMIN_EMAIL = "meta-zero-end-admin@tests.albayanhub.com"
ADMIN_PASSWORD = "MetaZeroEnd123!"
ACCOUNT = "444444444444444"
AD_SET = "914700000000201"
CAMPAIGN = "914700000000301"
# Every Meta ad id this module uses, so the cleanup finds the drafts an import created.
AD_IDS = tuple(f"9147000000001{index:02d}" for index in range(12))
META_ZERO = "1970-01-01T00:00:00+0000"  # Meta's "no end date", as Graph writes it
ZERO = "1970-01-01T00:00:00Z"  # what the plain time reader made of it, and stored
START = "2026-11-20T08:00:00+0000"  # the ad set's start time
STARTED = "2026-11-20T08:00:00Z"  # the startDate Albayan stores for it
PENDING = meta_ads.MetaAdsError("pending_enrichment", "Albayan is loading the remaining Meta details.", retryable=True)
REAL_HTTPX_CLIENT = httpx.Client  # taken before any test patches it: _graph may run twice in one test


def _insert_user(name, email, password, role, permissions):
    password_hash = hash_password(password, iterations=PBKDF2_ITERATIONS_DEFAULT)
    stamp = now_ms()
    user_id = new_id("meta_user")
    with db_conn() as conn:
        conn.execute(
            text(
                "INSERT INTO users (id,name,email,role,permissions_json,password_hash,password_salt,"
                "password_algo,password_iterations,deleted,created_at,created_by,last_modified) "
                "VALUES (:id,:name,:email,:role,:permissions,:password_hash,:password_salt,"
                ":password_algo,:password_iterations,false,:stamp,NULL,:stamp)"
            ),
            {
                "id": user_id,
                "name": name,
                "email": email,
                "role": role,
                "permissions": json_dumps(permissions),
                "password_hash": password_hash.hash_hex,
                "password_salt": password_hash.salt_hex,
                "password_algo": password_hash.algo,
                "password_iterations": password_hash.iterations,
                "stamp": stamp,
            },
        )
    return user_id


def _login(email, password):
    response = client.post("/api/auth/login", json={"email": email, "password": password})
    assert response.status_code == 200, response.text
    cookies = {"albayan_session": response.cookies.get("albayan_session")}
    client.cookies.clear()
    return cookies


@pytest.fixture(scope="module")
def actors():
    init_db()
    admin_id = _insert_user("Zero End Admin", ADMIN_EMAIL, ADMIN_PASSWORD, "Admin", {})
    admin = _login(ADMIN_EMAIL, ADMIN_PASSWORD)
    try:
        yield {"admin": admin, "admin_id": admin_id}
    finally:
        with db_conn() as conn:
            conn.execute(text("DELETE FROM entities WHERE created_by=:admin"), {"admin": admin_id})
            conn.execute(text("DELETE FROM sessions WHERE user_id=:admin"), {"admin": admin_id})
            conn.execute(text("DELETE FROM audit_logs WHERE user_id=:admin"), {"admin": admin_id})
            conn.execute(text("DELETE FROM users WHERE id=:admin"), {"admin": admin_id})


@pytest.fixture(autouse=True)
def _forget_this_modules_ads():
    """Drafts an import creates carry no creator: find them (and their audit rows) by Meta ad id."""
    yield
    with db_conn() as conn:
        rows = conn.execute(text("SELECT id,data_json FROM entities WHERE type='ads'")).mappings().all()
        ours = [
            str(row["id"])
            for row in rows
            if str(row["id"]).startswith("zero_end_")
            or str((json_loads(row.get("data_json") or "{}") or {}).get("metaAdId") or "") in AD_IDS
        ]
        for ad_id in ours:
            conn.execute(text("DELETE FROM entities WHERE type='ads' AND id=:id"), {"id": ad_id})
            conn.execute(text("DELETE FROM audit_logs WHERE resource_id=:id"), {"id": ad_id})


def _insert_ad(ad_id, creator_id, **data):
    """A stored ad row in its raw shape (an old-format fixture, never the modern create API)."""
    stamp = now_ms()
    row = {
        "id": ad_id,
        "customerId": "zero_end_customer",
        "customerName": "Zero End Customer",
        "amountUSD": 30.0,
        "paymentStatus": "paid",
        "status": "Active",
        "_created": stamp,
        "_lastModified": stamp,
        "_deleted": False,
        "createdBy": creator_id,
        **data,
    }
    with db_conn() as conn:
        conn.execute(
            text(
                "INSERT INTO entities (type,id,data_json,deleted,created_at,created_by,last_modified) "
                "VALUES ('ads',:id,:data,false,:stamp,:creator,:stamp)"
            ),
            {"id": ad_id, "data": json_dumps(row), "stamp": stamp, "creator": creator_id},
        )


def _stored_ad(ad_id):
    with db_conn() as conn:
        row = conn.execute(
            text("SELECT data_json FROM entities WHERE type='ads' AND id=:id"), {"id": ad_id}
        ).mappings().first()
    assert row
    return json_loads(row["data_json"])


def _linked(meta_ad_id, **data):
    """The Meta fields an earlier sync stored on a linked ad."""
    return {
        "metaAdId": meta_ad_id,
        "metaAdName": "Runs until stopped",
        "metaAdSetId": AD_SET,
        "metaAdSetName": "Open-ended ad set",
        "metaCampaignId": CAMPAIGN,
        "metaCampaignName": "Winter Campaign",
        "metaAdAccountId": ACCOUNT,
        "metaEffectiveStatus": "ACTIVE",
        "metaStartTime": STARTED,
        "metaSyncedAt": "2026-11-21T08:00:00Z",
        **data,
    }


def _graph(monkeypatch, ad_id, *, adset_end=None, campaign_stop=None, campaign_name="Winter Campaign"):
    """A real MetaAdsClient whose Graph answers come from httpx.MockTransport.

    Meta leaves a field out when it has no value, so a None here is simply not sent.
    """
    adset = {
        "id": AD_SET, "name": "Open-ended ad set", "status": "ACTIVE", "effective_status": "ACTIVE",
        "daily_budget": "500", "budget_remaining": "500", "start_time": START,
    }
    if adset_end is not None:
        adset["end_time"] = adset_end
    campaign = {"id": CAMPAIGN, "status": "ACTIVE", "effective_status": "ACTIVE", "objective": "OUTCOME_ENGAGEMENT"}
    if campaign_name:
        campaign["name"] = campaign_name  # without it the campaign could not be read: a degraded pass
    if campaign_stop is not None:
        campaign["stop_time"] = campaign_stop
    ad = {
        "id": ad_id, "name": "Runs until stopped", "status": "ACTIVE", "effective_status": "ACTIVE",
        "configured_status": "ACTIVE", "account_id": ACCOUNT, "adset_id": AD_SET, "campaign_id": CAMPAIGN,
        "created_time": "2026-11-19T10:00:00+0000", "updated_time": "2026-11-20T09:00:00+0000",
        "adset": adset, "campaign": campaign,
    }

    def handler(request):
        path = request.url.path
        if path.endswith(f"/act_{ACCOUNT}/ads"):
            return httpx.Response(200, json={"data": [ad]})
        if path.endswith(f"/{ad_id}"):
            insights = {"data": [{"spend": "4.20", "reach": "900", "impressions": "1500", "clicks": "33"}]}
            return httpx.Response(200, json={**ad, "insights": insights})
        if path.endswith(f"/act_{ACCOUNT}"):
            return httpx.Response(200, json={
                "id": f"act_{ACCOUNT}", "account_id": ACCOUNT, "name": "Albayan Business",
                "currency": "USD", "account_status": 1,
            })
        return httpx.Response(404, json={"error": {"code": 100, "message": "Unsupported get request"}})

    transport = httpx.MockTransport(handler)
    monkeypatch.setattr(meta_ads.httpx, "Client", lambda **kwargs: REAL_HTTPX_CLIENT(transport=transport, **kwargs))
    monkeypatch.setattr(meta_ads, "_META_REMOTE_BACKOFF_UNTIL", 0.0)  # another module's pause is not ours
    return meta_ads.MetaAdsClient(
        meta_ads.MetaAdsConfig(
            access_token="zero-end-test-token",
            app_secret="",
            graph_version="v25.0",
            allowed_account_ids=(ACCOUNT,),
            background_sync=False,
            sync_interval_minutes=15,
            sync_batch_size=20,
            request_timeout_seconds=15,
        )
    )


def _sync(ad_id, snapshot):
    """What the paced worker does with each due ad's snapshot."""
    meta_ads.apply_meta_snapshot(
        ad_id,
        snapshot,
        actor_id=None,
        actor_name="Meta automatic sync",
        expected_last_modified=None,
        operation_id=None,
        action="automatic_sync",
    )
    return _stored_ad(ad_id)


@pytest.mark.parametrize("index,adset_end,campaign_stop,end,days", [
    (0, META_ZERO, None, "", 0),                                     # Meta's zero time: no end date
    (1, "1969-12-31T16:00:00-0800", None, "", 0),                     # the same instant written in another zone
    (2, None, "1970-01-01T02:00:00+0200", "", 0),                     # a campaign's zero stop time
    (3, META_ZERO, "2026-12-31T00:00:00+0000", "2026-12-31T00:00:00Z", 41),  # the zero end hid this real stop time
    (4, "2026-12-01T00:00:00+0000", "2026-12-31T00:00:00+0000", "2026-12-01T00:00:00Z", 11),  # a real ad set end wins
    (5, None, None, "", 0),                                           # runs until stopped
])
def test_manager_readers_take_metas_zero_end_time_as_no_end(monkeypatch, actors, index, adset_end, campaign_stop, end, days):
    """Before: list_ads, the ad picker and get_ad_snapshot kept Meta's zero time as a 1970 end, hiding a real stop time."""
    ad_id = AD_IDS[index]
    graph = _graph(monkeypatch, ad_id, adset_end=adset_end, campaign_stop=campaign_stop)
    [row] = graph.list_ads(ACCOUNT)
    snapshot = graph.get_ad_snapshot(ad_id)
    assert row["endTime"] == end
    assert snapshot["metaEndTime"] == end
    assert row["durationDays"] == snapshot["metaDurationDays"] == days
    assert snapshot["metaTotalBudgetKind"] == ("estimated_daily" if days else "open_ended")
    assert snapshot["metaTotalBudgetMinor"] == 500 * days
    # The admin's ad picker shows the same rows.
    monkeypatch.setattr(meta_ads, "get_meta_ads_client", lambda: graph)
    response = client.get(f"/api/meta-ads/accounts/{ACCOUNT}/ads", cookies=actors["admin"])
    assert response.status_code == 200, response.text
    assert [ad["endTime"] for ad in response.json()["ads"]] == [end]


def test_a_discovered_ad_with_metas_zero_end_imports_as_running_until_stopped(monkeypatch, actors):
    """Before: discovery imported the draft with endDate and metaEndTime 1 Jan 1970 instead of end = start."""
    ad_id = AD_IDS[6]
    graph = _graph(monkeypatch, ad_id, adset_end=META_ZERO)
    [row] = graph.list_ads(ACCOUNT)
    snapshot = meta_ads._pending_meta_snapshot(row, ACCOUNT, PENDING, currency="USD")
    draft = meta_ads.import_meta_ad_draft(snapshot)
    stored = _stored_ad(draft["id"])
    assert stored["metaImportState"] == "needs_completion"
    assert (stored["startDate"], stored["endDate"], stored["days"]) == (STARTED, STARTED, 0)
    assert stored["metaEndTime"] == ""  # so the browser keeps the running ad "not ended"


def test_a_healthy_sync_never_gives_a_draft_metas_zero_end(monkeypatch, actors):
    """Before: a healthy pass wrote 1 Jan 1970 into the endDate of a draft that still needs completion."""
    ad_id, local_id = AD_IDS[7], "zero_end_slim_draft"
    # The slim discovery list carries no schedule: the import stored end = start.
    _insert_ad(local_id, actors["admin_id"], **_linked(ad_id), metaImportState="needs_completion",
               metaImportSource="meta_ads", paymentStatus="pending_setup", amountUSD=0.0,
               startDate=STARTED, endDate=STARTED, days=0, metaEndTime="")
    graph = _graph(monkeypatch, ad_id, adset_end=META_ZERO)
    stored = _sync(local_id, graph.get_ad_snapshot(ad_id))
    assert (stored["startDate"], stored["endDate"], stored["days"]) == (STARTED, STARTED, 0)
    assert stored["metaEndTime"] == ""


def test_a_healthy_sync_repairs_a_draft_that_took_1970_as_its_end(monkeypatch, actors):
    """Before: a draft imported with endDate 1 Jan 1970 kept it on every pass, and a stored 1970 metaEndTime stayed."""
    draft_meta, done_meta = AD_IDS[8], AD_IDS[9]
    old_import = {"startDate": STARTED, "endDate": ZERO, "days": 0, "metaEndTime": ZERO}
    _insert_ad("zero_end_old_draft", actors["admin_id"], **_linked(draft_meta), **old_import,
               metaImportState="needs_completion", metaImportSource="meta_ads",
               paymentStatus="pending_setup", amountUSD=0.0)
    _insert_ad("zero_end_old_done", actors["admin_id"], **_linked(done_meta), **old_import,
               metaImportState="complete", metaImportSource="meta_ads")

    graph = _graph(monkeypatch, draft_meta, adset_end=META_ZERO)
    draft = _sync("zero_end_old_draft", graph.get_ad_snapshot(draft_meta))
    # Back to the import's own "no end" (end = start); startDate never moves (it fixes the month).
    assert (draft["startDate"], draft["endDate"], draft["days"]) == (STARTED, STARTED, 0)
    assert draft["metaEndTime"] == ""
    again = _sync("zero_end_old_draft", graph.get_ad_snapshot(draft_meta))  # the next pass changes nothing
    assert (again["startDate"], again["endDate"], again["days"]) == (STARTED, STARTED, 0)
    assert len(again["metaChangeHistory"]) == len(draft["metaChangeHistory"])

    graph = _graph(monkeypatch, done_meta, adset_end=META_ZERO)
    done = _sync("zero_end_old_done", graph.get_ad_snapshot(done_meta))
    # Staff completed it, so its dates are theirs: never guessed, only Meta's own field heals.
    assert (done["startDate"], done["endDate"], done["days"]) == (STARTED, ZERO, 0)
    assert done["metaEndTime"] == ""


def test_a_degraded_pass_does_not_put_back_an_older_syncs_zero_end(monkeypatch, actors):
    """Before: a pass that could not read the campaign restored the stored 1970 end, so the running ad still read as ended."""
    zero_meta, real_meta = AD_IDS[10], AD_IDS[11]
    _insert_ad("zero_end_degraded_zero", actors["admin_id"], **_linked(zero_meta, metaEndTime=ZERO),
               startDate=STARTED, endDate="2026-11-25T00:00:00.000Z", days=5)
    _insert_ad("zero_end_degraded_real", actors["admin_id"], **_linked(real_meta, metaEndTime="2026-12-31T00:00:00Z"),
               startDate=STARTED, endDate="2026-12-31T00:00:00.000Z", days=41)

    graph = _graph(monkeypatch, zero_meta, campaign_name="")
    snapshot = graph.get_ad_snapshot(zero_meta)
    assert snapshot["metaCampaignName"] == "" and snapshot["metaEndTime"] == ""  # a degraded pass
    stored = _sync("zero_end_degraded_zero", snapshot)
    assert stored["metaEndTime"] == ""
    assert stored["metaCampaignName"] == "Winter Campaign"  # a degraded pass keeps the name it could not read
    assert stored["endDate"] == "2026-11-25T00:00:00.000Z"  # staff's date

    graph = _graph(monkeypatch, real_meta, campaign_name="")
    stored = _sync("zero_end_degraded_real", graph.get_ad_snapshot(real_meta))
    assert stored["metaEndTime"] == "2026-12-31T00:00:00Z"  # a real end is still kept by a degraded pass


def test_end_date_readers_never_turn_a_zero_end_into_a_date(monkeypatch, actors):
    """Before: _imported_ad_dates, the discovery snapshot and the draft end-date rewrite each took a 1970 end as real."""
    assert meta_ads._imported_ad_dates({"metaStartTime": STARTED, "metaEndTime": ZERO}) == (STARTED, STARTED, 0)
    row = {"id": AD_IDS[0], "name": "Runs until stopped", "campaignName": "Winter Campaign",
           "startTime": STARTED, "endTime": ZERO, "createdTime": "2026-11-19T10:00:00Z"}
    assert meta_ads._pending_meta_snapshot(row, ACCOUNT, PENDING)["metaEndTime"] == ""

    # A snapshot that still carries the zero time never becomes a draft's end date.
    ad_id, local_id = AD_IDS[1], "zero_end_guarded_draft"
    _insert_ad(local_id, actors["admin_id"], **_linked(ad_id), metaImportState="needs_completion",
               metaImportSource="meta_ads", paymentStatus="pending_setup", amountUSD=0.0,
               startDate=STARTED, endDate=STARTED, days=0, metaEndTime="")
    snapshot = _graph(monkeypatch, ad_id).get_ad_snapshot(ad_id)
    stored = _sync(local_id, {**snapshot, "metaEndTime": ZERO})
    assert (stored["startDate"], stored["endDate"], stored["days"]) == (STARTED, STARTED, 0)


def _hours_sample(facts):
    hours = facts["hoursEndToConfirmation"]
    return hours["sample"] if hours else 0


def test_spend_drift_facts_never_count_a_zero_end_time(actors):
    """Before: a confirmed ad with a stored 1970 end added a gap of about 495,000 hours to hoursEndToConfirmation."""
    before = meta_ads.core_spend_drift_facts()
    _insert_ad("zero_end_drift_zero", actors["admin_id"], finalSpendConfirmedAt="2026-11-25T12:00:00Z", metaEndTime=ZERO)
    after = meta_ads.core_spend_drift_facts()
    assert after["confirmed"] == before["confirmed"] + 1
    assert _hours_sample(after) == _hours_sample(before)  # no end: nothing to measure from
    assert after["confirmedBeforeEnd"] == before["confirmedBeforeEnd"]

    _insert_ad("zero_end_drift_real", actors["admin_id"], finalSpendConfirmedAt="2026-11-25T12:00:00Z",
               metaEndTime="2026-11-25T00:00:00Z")
    assert _hours_sample(meta_ads.core_spend_drift_facts()) == _hours_sample(before) + 1  # a real end still counts
