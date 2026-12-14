"""Bug hunt round 5, cross-file review: the Studio results sync (server/systems/ads_studio/studio_results_sync.py).

17. Round 5 reads again a results row that an older sync ended on Meta's zero "no end date" time (1970),
    the rows of settled (Stopped) requests included, and that read stamps the delivery end again: at the
    read itself when no real Meta end time has passed (Meta still sends its zero time). The inbox
    (studio_activity._ended_items) makes an "ad_ended" item from every stamped end and never looks at the
    request. So a request settled weeks ago got a new unread "Your ad has ended. We return what Meta did
    not spend once its numbers are final (usually within 2 to 3 days)" above its "Your ad is settled"
    item. That return never comes. The settle never paused the ad in Meta and the older sync took it for
    ended, so the ad may still deliver at that read: then the end, and the same item, come with the first
    read after staff pause it.

    The fix belongs in the inbox, not in the sync. The sync's delivery end anchors the 48-hour final read
    and the 28-day drift watch (meta_drift) that round 5 restored for these requests. A settle never pauses
    the ad in Meta, so a settled ad may have stopped only just before this read. Moving the end back to the
    settle to hide the item would cut that watch short exactly then. The change is in
    studio_activity._ended_items (applied by the integrator): an end the sync noticed only after the
    request was settled (its stoppedAt) makes no item.

Guards (they pass with and without that change):
- the re-read keeps the delivery end and the drift watch at the read for a settled request (the read that
  saw nothing delivering, a later one when the ad still delivered);
- an unsettled request whose zero-time row turns out to have ended still tells its owner, because the
  return is still coming;
- a settled request keeps its "ad ended" item when the end was noticed before the settle.

Meta is faked: MetaAdsClient._request is replaced by FakeMeta (no network), so
meta_ads.get_campaign_results runs for real on top of it. The old rows are inserted as raw JSON, as the
2026-09-30 release's sync stored them. Every user, request, results row, inbox item and alert made here
is removed at the end.
Run: python -m pytest server/test_bug_hunt_r5x_studio_results_sync.py -q
"""

import copy
import os
import secrets
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent.parent))
os.environ.setdefault("DATABASE_URL", "sqlite+pysqlite:///:memory:")
os.environ.setdefault("ALBAYAN_META_BACKGROUND_SYNC", "false")

import pytest
from sqlalchemy import text

import server.meta_ads as meta_ads
from server.db import db_conn, init_db, json_dumps, json_loads, now_ms
from server.security import new_id
from server.systems.ads_studio import studio_activity, studio_jobs
from server.systems.ads_studio import studio_results_sync as sync
from server.systems.ads_studio.studio_results import RESULTS_TYPE, results_id
from server.systems.ads_studio.studio_settings import DEFAULTS

TAG = secrets.token_hex(4)
CAMPAIGNS = "adCampaignRequests"
PREFIX = f"r5xrsync_{TAG}_"
ACCOUNT = "7782" + f"{int(TAG, 16) % 10**8:08d}"
UTC = timezone.utc
OLD_READ = datetime(2026, 10, 5, 10, 0, tzinfo=UTC)  # a read of the 2026-09-30 release (before 9983ac6)
SETTLED = datetime(2026, 10, 20, 9, 0, tzinfo=UTC)  # staff settled on that read (the stop writes stoppedAt)
LOOKED = datetime(2026, 11, 1, 8, 0, tzinfo=UTC)  # the owner last opened the inbox
NOW = datetime(2026, 12, 11, 10, 0, tzinfo=UTC)  # the first results sync pass after the deploy
PAUSED_AT = NOW + timedelta(hours=1)  # the pass after staff paused a still-delivering ad in Meta
ZERO = "1970-01-01T00:00:00Z"
META_ZERO = "1970-01-01T00:00:00+0000"  # what Meta sends for "no end date" on some answers
SETTINGS = copy.deepcopy(DEFAULTS)
SETTLE_DELAY = timedelta(hours=int(SETTINGS["settlement"]["spendDelayHours"]))
DRIFT_WATCH = timedelta(days=int(SETTINGS["settlement"]["driftWatchDays"]))
REAL_DUE = sync.due_candidates
_counter = [0]


def _iso(moment: datetime) -> str:
    return moment.astimezone(UTC).isoformat().replace("+00:00", "Z")


def _ms(moment: datetime) -> int:
    return int(moment.timestamp() * 1000)


def _meta_id() -> str:
    _counter[0] += 1
    return f"1216{int(TAG, 16) % 10**6:06d}{_counter[0]:05d}"


def _mine(now: datetime) -> list[dict]:
    """The due requests of THIS module (the database is shared with the whole suite)."""
    return [item for item in REAL_DUE(now) if item["campaignId"].startswith(PREFIX)]


class FakeMeta:
    """Meta's Graph API as MetaAdsClient._request sees it: one campaign read with its ads, ad sets and
    lifetime insights (an edge left out of that read is read on its own)."""

    def __init__(self):
        self.campaigns: dict[str, dict] = {}

    def add(self, meta_id: str, **fields) -> str:
        self.campaigns[meta_id] = {"status": "ACTIVE", "ads": ("ACTIVE",), "adset_ends": ("",), "stop_time": "",
                                   "spend": "24.00", "impressions": 5000, **fields}
        return meta_id

    def request(self, method, path, *, params=None, **_kwargs):
        meta_id, _, edge = path.partition("/")
        campaign = self.campaigns.get(meta_id)
        if campaign is None:
            raise meta_ads.MetaAdsError("not_found", "not found", provider_code="100.33")
        ads = {"data": [{"effective_status": status} for status in campaign["ads"]]}
        adsets = {"data": [{"effective_status": "ACTIVE", **({"end_time": end} if end else {})}
                           for end in campaign["adset_ends"]]}
        insights = {"data": [{
            "spend": campaign["spend"], "impressions": str(campaign["impressions"]), "reach": "4000", "clicks": "60",
            "account_currency": "USD", "actions": [{"action_type": "link_click", "value": "60"}],
        }]}
        if edge == "ads":
            return ads
        if edge == "adsets":
            return adsets
        if edge == "insights":
            return insights
        core = {
            "id": meta_id, "name": f"ALB-S-X{meta_id[-4:]}", "account_id": ACCOUNT, "status": campaign["status"],
            "effective_status": campaign["status"], "start_time": "2026-10-01T08:00:00+0000",
            **({"stop_time": campaign["stop_time"]} if campaign["stop_time"] else {}),
        }
        if "ads.limit" in str((params or {}).get("fields") or ""):
            core.update({"ads": ads, "insights": insights, "adsets": adsets})
        return core


@pytest.fixture
def owner():
    """A real customer (the inbox and the results rows are filed under created_by); removed with every
    row filed under it, and with this module's alerts."""
    init_db()
    user_id = new_id("r5x_owner")
    stamp = now_ms()
    with db_conn() as conn:
        conn.execute(
            text("INSERT INTO users (id,name,email,role,permissions_json,password_hash,password_salt,password_algo,"
                 "password_iterations,deleted,created_at,created_by,last_modified) VALUES (:id,:name,:email,'Employee',"
                 "'{}','x','x','pbkdf2_sha256',1,false,:stamp,NULL,:stamp)"),
            {"id": user_id, "name": f"R5x owner {TAG}", "email": f"r5x-results-sync-{TAG}-{user_id[-8:]}@tests.albayanhub.com",
             "stamp": stamp},
        )
    yield user_id
    with db_conn() as conn:
        conn.execute(text("DELETE FROM entities WHERE type = 'studioAlerts' AND data_json LIKE :p"), {"p": f"%{PREFIX}%"})
        conn.execute(text("DELETE FROM entities WHERE created_by = :uid"), {"uid": user_id})
        conn.execute(text("DELETE FROM users WHERE id = :uid"), {"uid": user_id})


@pytest.fixture
def meta(monkeypatch, owner):
    fake = FakeMeta()
    monkeypatch.setenv("ALBAYAN_META_ACCESS_TOKEN", f"r5x-results-token-{TAG}-never-leaks")
    monkeypatch.setenv("ALBAYAN_META_APP_SECRET", f"r5x-results-secret-{TAG}-never-leaks")
    monkeypatch.setenv("ALBAYAN_META_AD_ACCOUNT_IDS", ACCOUNT)
    monkeypatch.setattr(meta_ads.MetaAdsClient, "_request",
                        lambda self, method, path, **kwargs: fake.request(method, path, **kwargs))
    monkeypatch.setattr(meta_ads, "meta_lane_pause_seconds", lambda lane="admin", subject="": 0)
    monkeypatch.setattr(sync, "due_candidates", _mine)
    yield fake


def _request(owner_id: str, *, meta_id: str, status: str = "Approved", end: str = "2026-12-31", **data) -> str:
    """A $30 request of ``owner_id`` linked by the desk."""
    _counter[0] += 1
    campaign_id = f"{PREFIX}{_counter[0]:04d}"
    stamp = now_ms()
    body = {
        "id": campaign_id, "_created": stamp, "_lastModified": stamp, "_deleted": False, "status": status,
        "name": f"Spring offer {campaign_id[-4:]}", "startDate": "2026-10-01", "endDate": end,
        "budgetMinorUSD": 3000, "budgetType": "lifetime", "totalBudgetMinorUSD": 3000, "paidMinorUSD": 3000,
        "submittedAt": "2026-09-30T08:00:00Z", "metaCampaignId": meta_id, "metaAdAccountId": f"act_{ACCOUNT}",
        "publishStatus": "meta_review", "linkedAt": "2026-10-01T09:00:00Z",
        "metaLinkResult": {"metaCurrency": "USD", "warnings": []}, **data,
    }
    with db_conn() as conn:
        conn.execute(
            text("INSERT INTO entities (type,id,data_json,deleted,created_at,created_by,last_modified) "
                 "VALUES (:type,:id,:data,false,:stamp,:owner,:stamp)"),
            {"type": CAMPAIGNS, "id": campaign_id, "data": json_dumps(body), "stamp": stamp, "owner": owner_id},
        )
    return campaign_id


def _settled_request(owner_id: str, meta_id: str) -> str:
    """Stopped as completed on 2026-10-20 at the October read's $5: $25 went back (the settle's fields)."""
    return _request(owner_id, meta_id=meta_id, status="Stopped", closeReason="completed", publishStatus="",
                    spendMinorUSD=500, refundMinorUSD=2500, settleBasis="final_read", settledSpendMinorUSD=500,
                    metaSpendAtSettleMinorUSD=500, stoppedAt=_iso(SETTLED), settledAt=_iso(SETTLED))


def _results_row(campaign_id: str, owner_id: str, meta_id: str, **changes) -> None:
    """A results row as it sits in the database (raw JSON, filed under the owner). By default the row the
    2026-09-30 release's sync stored for a running ad when Meta sent its zero end time: ended at once on
    1970, its first read (2026-10-05, $5 spent) taken as the final one, no next read."""
    at = _iso(OLD_READ)
    data = {
        "recordType": RESULTS_TYPE, "schemaVersion": 1, "id": results_id(campaign_id), "campaignId": campaign_id,
        "ownerId": owner_id, "metaCampaignId": meta_id, "metaAdAccountId": f"act_{ACCOUNT}", "metaCampaignName": "ALB-S-X",
        "campaignEffectiveStatus": "ACTIVE", "campaignStopTime": ZERO, "adsetEndTime": ZERO,
        "adStatusCounts": {"ACTIVE": 1}, "anyAdDelivering": False, "insightsState": "ok", "spendMinorUSD": 500,
        "spendConfirmedAt": at, "lifetimeImpressions": 900, "impressions": 900, "reach": 800, "clicks": 9,
        "resultType": "link_click", "resultCount": 9, "costPerResultMinorUSD": 55, "currency": "USD",
        "deliveryEndedAt": ZERO, "deliveryEndedNoticedAt": at, "settleReadDueAt": "1970-01-03T00:00:00Z",
        "settleReadAt": at, "driftWatchUntil": "1970-01-29T00:00:00Z", "neverDelivered": False,
        "metaStage": "ended_settling", "lastSyncedAt": at, "lastAttemptAt": at, "syncState": "ok",
        "lastErrorCode": "", "nextSyncAt": None, "syncClaimedUntil": None, "_deleted": False, **changes,
    }
    stamp = now_ms()
    data.update({"_created": stamp, "_lastModified": stamp})
    with db_conn() as conn:
        conn.execute(
            text("INSERT INTO entities (type,id,data_json,deleted,created_at,created_by,last_modified) "
                 "VALUES (:type,:id,:data,false,:stamp,:owner,:stamp)"),
            {"type": RESULTS_TYPE, "id": results_id(campaign_id), "data": json_dumps(data), "stamp": stamp,
             "owner": owner_id},
        )


def _tell_settled(owner_id: str, campaign_id: str) -> None:
    """The "Your ad is settled: $25 went back" item the staff stop wrote at the settle."""
    with db_conn() as conn:
        assert studio_activity.record_activity(conn, owner_id=owner_id, kind="settled", related_type="campaign",
                                               related_id=campaign_id, key="settled", at=_iso(SETTLED),
                                               params={"refundMinor": 2500})


def _row(campaign_id: str) -> dict:
    with db_conn() as conn:
        raw = conn.execute(text("SELECT data_json FROM entities WHERE type = :t AND id = :id"),
                           {"t": RESULTS_TYPE, "id": results_id(campaign_id)}).scalar()
    return json_loads(raw) if raw else {}


def _feed(owner_id: str, seen: datetime) -> dict:
    """The owner's inbox (first page) with their seen marker at ``seen``."""
    with db_conn() as conn:
        return studio_activity.load_feed(conn, owner_id, seen_ms=_ms(seen))


def _items(feed: dict, kind: str, campaign_id: str) -> list[dict]:
    return [item for item in feed["items"] if item["kind"] == kind and item["relatedId"] == campaign_id]


def _alert(kind: str, related_id: str, now: datetime) -> dict | None:
    with db_conn() as conn:
        raw = conn.execute(text("SELECT data_json FROM entities WHERE type = 'studioAlerts' AND id = :id"),
                           {"id": studio_jobs.alert_id(kind, related_id, studio_jobs.libya_today(now).isoformat())}).scalar()
    return json_loads(raw) if raw else None


# ------------------------------------------------------------------ #17 no "we return what Meta did not spend" after a settle

# The settle never paused the ad in Meta, and the older sync took it for ended in 1970, so nobody paused it:
# the first read after the deploy finds it paused already (that read stamps the end) or still delivering (no
# end yet; staff pause it after the running_past_end alert, and the next pass stamps the end).
REREADS = pytest.mark.parametrize("delivering", [False, True],
                                  ids=["paused_by_the_re_read", "paused_after_the_re_read"])


def _read_again(meta: FakeMeta, meta_id: str, campaign_id: str, delivering: bool) -> datetime:
    """The results passes over a settled request's zero-time row, from the first one after the deploy (NOW)
    to the one that stamps the delivery end; returns that pass's time."""
    assert sync.run_results_sync(NOW, settings=SETTINGS)["synced"] == [campaign_id]
    if not delivering:
        return NOW
    row = _row(campaign_id)
    assert row["deliveryEndedAt"] is None and row["nextSyncAt"] == _iso(NOW + sync.ACTIVE_EVERY)
    assert _alert("running_past_end", campaign_id, NOW) is not None
    meta.campaigns[meta_id]["ads"] = ("PAUSED",)  # staff paused it in Meta
    assert sync.run_results_sync(PAUSED_AT, settings=SETTINGS)["synced"] == [campaign_id]
    return PAUSED_AT


@REREADS
def test_a_settled_requests_zero_time_row_read_again_promises_no_return(meta, owner, delivering):
    # Settled on 2026-10-20 on the stale October read. Meta still sends its zero "no end date" time, so the
    # read that finds nothing delivering has no real end: the sync stamps the end at that read.
    meta_id = meta.add(_meta_id(), ads=("ACTIVE",) if delivering else ("PAUSED",), stop_time=META_ZERO,
                       adset_ends=(META_ZERO,))
    campaign_id = _settled_request(owner, meta_id)
    _results_row(campaign_id, owner, meta_id)
    _tell_settled(owner, campaign_id)
    assert _feed(owner, LOOKED)["unreadCount"] == 0  # the owner saw everything on 2026-11-01
    _read_again(meta, meta_id, campaign_id, delivering)
    assert _row(campaign_id)["deliveryEndedAt"] is not None  # an end was stamped again (when: the guard below)
    feed = _feed(owner, LOOKED)
    settled = _items(feed, "settled", campaign_id)
    assert len(settled) == 1 and settled[0]["unread"] is False
    assert settled[0]["body"]["en"] == "$25.00 went back to your wallet."
    # Before the fix: a new unread "Your ad has ended. We return what Meta did not spend ... (usually within
    # 2 to 3 days)" item at that read, above the settled item, and the bell count went up by one.
    assert all(item["unread"] is False and item["createdAt"] <= settled[0]["createdAt"]
               for item in _items(feed, "ad_ended", campaign_id))
    assert feed["unreadCount"] == 0


# ------------------------------------------------------------------ guards (pass with and without the inbox change)


@REREADS
def test_the_re_read_keeps_a_settled_requests_end_and_drift_watch_at_the_read(meta, owner, delivering):
    """What the inbox fix must leave alone: the sync's delivery end is the read that saw nothing delivering,
    not the settle (the settle never paused the ad in Meta). The 48-hour final read and the 28-day drift
    watch count from it, and the drift alert is raised."""
    meta_id = meta.add(_meta_id(), ads=("ACTIVE",) if delivering else ("PAUSED",), stop_time=META_ZERO,
                       adset_ends=(META_ZERO,))
    campaign_id = _settled_request(owner, meta_id)
    _results_row(campaign_id, owner, meta_id)
    assert [item["campaignId"] for item in _mine(NOW)] == [campaign_id]  # a Stopped request: due by its row
    ended = _read_again(meta, meta_id, campaign_id, delivering)
    row = _row(campaign_id)
    assert row["deliveryEndedAt"] == _iso(ended) and row["deliveryEndedNoticedAt"] == _iso(ended)
    assert row["settleReadDueAt"] == _iso(ended + SETTLE_DELAY) and row["settleReadAt"] is None
    assert row["driftWatchUntil"] == _iso(ended + DRIFT_WATCH) and row["nextSyncAt"] == _iso(ended + SETTLE_DELAY)
    assert row["adsetEndTime"] is None and row["campaignStopTime"] is None and row["spendMinorUSD"] == 2400
    drift = _alert(sync.DRIFT_ALERT, campaign_id, NOW)
    assert drift is not None and drift["details"]["driftMinorUSD"] == 1900


def test_an_unsettled_end_still_tells_the_owner_and_an_end_before_the_settle_stays(meta, owner):
    # An Approved request whose zero-time row turns out ended (its end date passed, the ads are paused):
    # the return is still coming, so the read's "ad ended" item is right, and it is new.
    meta_id = meta.add(_meta_id(), ads=("PAUSED",), stop_time=META_ZERO, adset_ends=(META_ZERO,))
    approved = _request(owner, meta_id=meta_id, end="2026-12-01")
    _results_row(approved, owner, meta_id)
    # A request settled the usual way: the sync saw its end on 2026-10-18, the final read came 48 hours
    # later, staff settled on 2026-10-20. Its row is not due: a real end, and its drift watch ended on 11-15.
    normal_meta = meta.add(_meta_id(), ads=("PAUSED",))
    normal = _settled_request(owner, normal_meta)
    ended, noticed = datetime(2026, 10, 18, 6, 0, tzinfo=UTC), datetime(2026, 10, 18, 6, 15, tzinfo=UTC)
    _results_row(normal, owner, normal_meta, campaignStopTime=None, adsetEndTime=_iso(ended), adStatusCounts={"PAUSED": 1},
                 spendMinorUSD=500, deliveryEndedAt=_iso(ended), deliveryEndedNoticedAt=_iso(noticed),
                 settleReadDueAt=_iso(ended + SETTLE_DELAY), settleReadAt=_iso(ended + SETTLE_DELAY),
                 driftWatchUntil=_iso(ended + DRIFT_WATCH), nextSyncAt=None, lastSyncedAt=_iso(ended + DRIFT_WATCH),
                 metaStage="finished")
    _tell_settled(owner, normal)
    assert [item["campaignId"] for item in _mine(NOW)] == [approved]
    assert sync.run_results_sync(NOW, settings=SETTINGS)["synced"] == [approved]
    assert _row(approved)["deliveryEndedNoticedAt"] == _iso(NOW)
    feed = _feed(owner, LOOKED)
    told = _items(feed, "ad_ended", approved)
    assert len(told) == 1 and told[0]["unread"] is True and told[0]["createdAt"] == "2026-12-11T10:00:00.000Z"
    kept = _items(feed, "ad_ended", normal)
    assert len(kept) == 1 and kept[0]["unread"] is False and kept[0]["createdAt"] == "2026-10-18T06:15:00.000Z"
    assert feed["unreadCount"] == 1
