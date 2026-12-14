"""Bug hunt round 5: the Studio results sync (server/systems/ads_studio/studio_results_sync.py).

0. The zero end time fix (9983ac6, 2026-11-16) changed new Meta reads only. The release images of
   2026-09-30 ran the results sync before meta_ads._real_end_time, so Meta's zero "no end date" time
   (1970-01-01) was stored as a passed ad set end and campaign stop time: the row was ended at once
   (deliveryEndedAt 1970, settleReadDueAt 1970-01-03, driftWatchUntil 1970-01-29), its first read was
   taken as the final one (settleReadAt) and it had no nextSyncAt. Nothing read such a row again. The
   customer saw "Ended - final amount being calculated" while the ad ran, the desk counted it to settle,
   a plain staff settle refunded from that stale first read, and no drift read or alert ever ran. Now
   such a row is due at once (unless the sync stranded it), and the read takes the zero time for no end
   (a stored one too, kept when Meta does not answer the ad sets read) and stamps the end, the final
   read and the drift watch again from what Meta says now. A "never delivered" verdict stamped from the
   zero time goes too, and a read that never lands (the process stops between the claim and the result
   write) leaves the row due: the claim write stores the row as normalize_results reads it, so the claim
   itself keeps the row due, as a first read's claim does.

Meta is faked: MetaAdsClient._request is replaced by FakeMeta (no network), so
meta_ads.get_campaign_results runs for real on top of it. The old rows are inserted as raw JSON, as the
old sync stored them (the shape comes from that release's fields_after_read). Every request, results
row and alert made here is removed at the end.
Run: python -m pytest server/test_bug_hunt_r5_studio_results_sync.py -q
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
from fastapi import HTTPException
from sqlalchemy import text

import server.meta_ads as meta_ads
from server.db import db_conn, init_db, json_dumps, json_loads, now_ms
from server.systems.ads_studio import studio_jobs, studio_results
from server.systems.ads_studio import studio_results_sync as sync
from server.systems.ads_studio.ad_campaign_actions import REFUSE_SETTLE_DELIVERING, SETTLE_NOT_READY, settle_plan
from server.systems.ads_studio.studio_results import RESULTS_TYPE, derive_display_stage, results_id
from server.systems.ads_studio.studio_settings import DEFAULTS

TAG = secrets.token_hex(4)
CAMPAIGNS = "adCampaignRequests"
PREFIX = f"r5rsync_{TAG}_"
ACCOUNT = "7781" + f"{int(TAG, 16) % 10**8:08d}"
UTC = timezone.utc
OLD_READ = datetime(2026, 10, 5, 10, 0, tzinfo=UTC)  # a read of the 2026-09-30 release (before 9983ac6)
NOW = datetime(2026, 12, 11, 10, 0, tzinfo=UTC)  # with the zero time read as "no end"
ZERO = "1970-01-01T00:00:00Z"
META_ZERO = "1970-01-01T00:00:00+0000"  # what Meta sends for "no end date" on some answers
SETTINGS = copy.deepcopy(DEFAULTS)
SETTLE_DELAY = timedelta(hours=int(SETTINGS["settlement"]["spendDelayHours"]))
DRIFT_WATCH = timedelta(days=int(SETTINGS["settlement"]["driftWatchDays"]))
REAL_DUE = sync.due_candidates
_counter = [0]


def _iso(moment: datetime) -> str:
    return moment.astimezone(UTC).isoformat().replace("+00:00", "Z")


def _meta_id() -> str:
    _counter[0] += 1
    return f"1215{int(TAG, 16) % 10**6:06d}{_counter[0]:05d}"


def _mine(now: datetime) -> list[dict]:
    """The due requests of THIS module (the database is shared with the whole suite)."""
    return [item for item in REAL_DUE(now) if item["campaignId"].startswith(PREFIX)]


class FakeMeta:
    """Meta's Graph API as MetaAdsClient._request sees it: one campaign read with its ads, ad sets and
    lifetime insights (an edge left out of that read is read on its own)."""

    def __init__(self):
        self.campaigns: dict[str, dict] = {}
        self.calls: list[str] = []
        self.no_adsets: set[str] = set()  # campaigns whose ad sets Meta does not answer
        self.no_insights: set[str] = set()  # campaigns whose insights Meta does not answer

    def add(self, meta_id: str, **fields) -> str:
        self.campaigns[meta_id] = {"status": "ACTIVE", "ads": ("ACTIVE",), "adset_ends": ("",), "stop_time": "",
                                   "spend": "24.00", "impressions": 5000, **fields}
        return meta_id

    def set(self, meta_id: str, **fields) -> None:
        self.campaigns[meta_id].update(fields)

    def request(self, method, path, *, params=None, **_kwargs):
        self.calls.append(path)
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
            if meta_id in self.no_adsets:
                raise meta_ads.MetaAdsError("request_failed", "Unsupported get request", provider_code="100")
            return adsets
        if edge == "insights":
            if meta_id in self.no_insights:
                raise meta_ads.MetaAdsError("request_failed", "Unsupported get request", provider_code="100")
            return insights
        core = {
            "id": meta_id, "name": f"ALB-S-R5{meta_id[-4:]}", "account_id": ACCOUNT, "status": campaign["status"],
            "effective_status": campaign["status"], "start_time": "2026-10-01T08:00:00+0000",
            **({"stop_time": campaign["stop_time"]} if campaign["stop_time"] else {}),
        }
        if "ads.limit" in str((params or {}).get("fields") or ""):
            core["ads"] = ads
            if meta_id not in self.no_insights:
                core["insights"] = insights
            if meta_id not in self.no_adsets:
                core["adsets"] = adsets
        return core


@pytest.fixture
def seeded():
    """Collects the request ids a test wrote; deletes them, their results rows and their alerts."""
    init_db()
    written: list[str] = []
    yield written
    with db_conn() as conn:
        for campaign_id in written:
            conn.execute(text("DELETE FROM entities WHERE type = :t AND id = :id"), {"t": CAMPAIGNS, "id": campaign_id})
            conn.execute(text("DELETE FROM entities WHERE type = :t AND id = :id"),
                         {"t": RESULTS_TYPE, "id": results_id(campaign_id)})
        conn.execute(text("DELETE FROM entities WHERE type = 'studioAlerts' AND data_json LIKE :p"), {"p": f"%{PREFIX}%"})


@pytest.fixture
def meta(monkeypatch, seeded):
    fake = FakeMeta()
    monkeypatch.setenv("ALBAYAN_META_ACCESS_TOKEN", f"r5-results-token-{TAG}-never-leaks")
    monkeypatch.setenv("ALBAYAN_META_APP_SECRET", f"r5-results-secret-{TAG}-never-leaks")
    monkeypatch.setenv("ALBAYAN_META_AD_ACCOUNT_IDS", ACCOUNT)
    monkeypatch.setattr(meta_ads.MetaAdsClient, "_request",
                        lambda self, method, path, **kwargs: fake.request(method, path, **kwargs))
    monkeypatch.setattr(meta_ads, "meta_lane_pause_seconds", lambda lane="admin", subject="": 0)
    monkeypatch.setattr(sync, "due_candidates", _mine)
    yield fake


def _request(seeded: list, *, meta_id: str, account: str = ACCOUNT, status: str = "Approved",
             end: str = "2026-12-31", **data) -> str:
    """A $30 request linked by the desk (created_by NULL: no user is needed for the sync)."""
    _counter[0] += 1
    campaign_id = f"{PREFIX}{_counter[0]:04d}"
    stamp = now_ms()
    body = {
        "id": campaign_id, "_created": stamp, "_lastModified": stamp, "_deleted": False, "status": status,
        "name": f"Spring offer {campaign_id[-4:]}", "startDate": "2026-10-01", "endDate": end,
        "budgetMinorUSD": 3000, "budgetType": "lifetime", "totalBudgetMinorUSD": 3000, "paidMinorUSD": 3000,
        "submittedAt": "2026-09-30T08:00:00Z", "metaCampaignId": meta_id,
        "metaAdAccountId": f"act_{account}" if account else "", "publishStatus": "meta_review",
        "linkedAt": "2026-10-01T09:00:00Z", "metaLinkResult": {"metaCurrency": "USD", "warnings": []}, **data,
    }
    with db_conn() as conn:
        conn.execute(
            text("INSERT INTO entities (type,id,data_json,deleted,created_at,created_by,last_modified) "
                 "VALUES (:type,:id,:data,false,:stamp,NULL,:stamp)"),
            {"type": CAMPAIGNS, "id": campaign_id, "data": json_dumps(body), "stamp": stamp},
        )
    seeded.append(campaign_id)
    return campaign_id


def _old_zero_time_row(campaign_id: str, meta_id: str, **changes) -> None:
    """The results row the 2026-09-30 release's sync stored for a running ad when Meta sent its zero end
    time (that release's fields_after_read on 2026-10-05: $5 spent): ended at once on 1970, the first
    read taken as the final one, no next read. Inserted as raw JSON, as it sits in the database."""
    at = _iso(OLD_READ)
    data = {
        "recordType": RESULTS_TYPE, "schemaVersion": 1, "id": results_id(campaign_id), "campaignId": campaign_id,
        "ownerId": "", "metaCampaignId": meta_id, "metaAdAccountId": f"act_{ACCOUNT}", "metaCampaignName": "ALB-S-X",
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
                 "VALUES (:type,:id,:data,false,:stamp,NULL,:stamp)"),
            {"type": RESULTS_TYPE, "id": results_id(campaign_id), "data": json_dumps(data), "stamp": stamp},
        )


def _row(campaign_id: str) -> dict:
    with db_conn() as conn:
        raw = conn.execute(text("SELECT data_json FROM entities WHERE type = :t AND id = :id"),
                           {"t": RESULTS_TYPE, "id": results_id(campaign_id)}).scalar()
    return json_loads(raw) if raw else {}


def _load_request(campaign_id: str) -> dict:
    with db_conn() as conn:
        return studio_results.load_request(conn, campaign_id)


def _alert(kind: str, related_id: str, now: datetime) -> dict | None:
    with db_conn() as conn:
        raw = conn.execute(text("SELECT data_json FROM entities WHERE type = 'studioAlerts' AND id = :id"),
                           {"id": studio_jobs.alert_id(kind, related_id, studio_jobs.libya_today(now).isoformat())}).scalar()
    return json_loads(raw) if raw else None


# ------------------------------------------------------------------ #0 rows ended on Meta's zero time


def test_a_running_ad_stored_as_ended_on_metas_zero_time_is_read_again_and_runs(meta, seeded):
    # Meta still answers its zero time for "no end date"; the ad has run all along ($24 spent).
    meta_id = meta.add(_meta_id(), stop_time=META_ZERO, adset_ends=(META_ZERO,))
    campaign_id = _request(seeded, meta_id=meta_id)
    _old_zero_time_row(campaign_id, meta_id)
    # No nextSyncAt, yet due at once: before the fix nothing ever read this row again.
    assert [(item["campaignId"], item["dueAt"]) for item in _mine(NOW)] == [(campaign_id, sync._EPOCH)]
    report = sync.run_results_sync(NOW, settings=SETTINGS)
    assert report["synced"] == [campaign_id] and report["reads"] == 1
    row = _row(campaign_id)
    assert row["adsetEndTime"] is None and row["campaignStopTime"] is None
    for field in ("deliveryEndedAt", "deliveryEndedNoticedAt", "settleReadDueAt", "settleReadAt", "driftWatchUntil"):
        assert row[field] is None, field
    assert row["spendMinorUSD"] == 2400 and row["neverDelivered"] is False and row["metaStage"] == "running"
    assert row["nextSyncAt"] == _iso(NOW + sync.ACTIVE_EVERY)
    request = _load_request(campaign_id)
    shown = derive_display_stage(request, row, NOW)
    assert shown["stage"] == 8 and shown["metaUsedMinor"] == 2400 and shown["stale"] is False
    # The staff settle no longer refunds $25 from the October read: Meta is delivering.
    with pytest.raises(HTTPException) as refused:
        settle_plan(request, row, 3000, None, NOW, SETTINGS["settlement"])
    assert refused.value.status_code == 409 and refused.value.detail == REFUSE_SETTLE_DELIVERING
    # Read once: from now on its nextSyncAt decides, as for any running ad.
    assert _mine(NOW + timedelta(minutes=1)) == []
    assert [item["campaignId"] for item in _mine(NOW + sync.ACTIVE_EVERY)] == [campaign_id]


def test_a_zero_time_row_whose_ad_ended_since_waits_for_a_real_final_read(meta, seeded):
    # The request's end date passed and the ads are paused. Meta does not answer the ad sets read, so the
    # stored 1970 ad set end is the only ad set end the row knows.
    meta_id = meta.add(_meta_id(), ads=("PAUSED",))
    meta.no_adsets.add(meta_id)
    campaign_id = _request(seeded, meta_id=meta_id, end="2026-12-01")
    _old_zero_time_row(campaign_id, meta_id)
    outcome = sync.sync_campaign(campaign_id, NOW, settings=SETTINGS)  # a pass, or a staff "Check Meta now"
    assert outcome["outcome"] == "synced" and outcome["stage"] == 10
    row = _row(campaign_id)
    settle_due = NOW + SETTLE_DELAY
    assert row["adsetEndTime"] is None and row["campaignStopTime"] is None
    # Ended at this read (no real Meta end time passed): a 48 h wait and a 28-day drift watch from now.
    assert row["deliveryEndedAt"] == _iso(NOW) and row["deliveryEndedNoticedAt"] == _iso(NOW)
    assert row["settleReadDueAt"] == _iso(settle_due) and row["driftWatchUntil"] == _iso(NOW + DRIFT_WATCH)
    assert row["settleReadAt"] is None and row["nextSyncAt"] == _iso(settle_due)
    assert row["spendMinorUSD"] == 2400 and row["neverDelivered"] is False
    request = _load_request(campaign_id)
    with pytest.raises(HTTPException) as refused:  # no settle from the October read
        settle_plan(request, row, 3000, None, NOW, SETTINGS["settlement"])
    assert refused.value.status_code == 409 and refused.value.detail["code"] == SETTLE_NOT_READY
    assert refused.value.detail["readyAt"] == _iso(settle_due)
    assert _mine(NOW + timedelta(minutes=1)) == []
    # The final read, 48 hours later, settles on Meta's spend then.
    meta.set(meta_id, spend="24.40")
    assert [item["campaignId"] for item in _mine(settle_due)] == [campaign_id]
    assert sync.sync_campaign(campaign_id, settle_due, settings=SETTINGS)["outcome"] == "synced"
    final = _row(campaign_id)
    assert final["settleReadAt"] == _iso(settle_due) and final["deliveryEndedAt"] == _iso(NOW)
    assert final["nextSyncAt"] == _iso(settle_due + sync.DRIFT_EVERY)
    plan = settle_plan(request, final, 3000, None, settle_due, SETTINGS["settlement"])
    assert (plan["refund"], plan["metaSpendMinorUSD"], plan["settleBasis"]) == (560, 2440, "final_read")


def test_a_request_settled_on_the_stale_read_gets_its_drift_watch_and_alert(meta, seeded):
    # Settled at the October read's $5 ($25 returned); the ad kept spending until staff paused it.
    meta_id = meta.add(_meta_id(), ads=("PAUSED",))
    campaign_id = _request(seeded, meta_id=meta_id, status="Stopped", closeReason="completed", spendMinorUSD=500,
                           refundMinorUSD=2500, settleBasis="final_read", settledSpendMinorUSD=500,
                           metaSpendAtSettleMinorUSD=500)
    _old_zero_time_row(campaign_id, meta_id)
    # Not an Approved request: only its row says it is due.
    assert [item["campaignId"] for item in _mine(NOW)] == [campaign_id]
    assert sync.run_results_sync(NOW, settings=SETTINGS)["synced"] == [campaign_id]
    drift = _alert(sync.DRIFT_ALERT, campaign_id, NOW)
    assert drift is not None and drift["details"]["metaSpendMinorUSD"] == 2400
    assert drift["details"]["settledSpendMinorUSD"] == 500 and drift["details"]["driftMinorUSD"] == 1900
    row = _row(campaign_id)
    assert row["deliveryEndedAt"] == _iso(NOW) and row["settleReadAt"] is None
    # The drift watch runs again (before the fix it was over on 1970-01-29: no read, no alert ever).
    assert row["driftWatchUntil"] == _iso(NOW + DRIFT_WATCH) and row["nextSyncAt"] == _iso(NOW + SETTLE_DELAY)


def test_a_zero_time_row_keeps_its_retry_wait_and_a_stranded_or_closed_one_is_not_read(meta, seeded):
    gone = _meta_id()  # Meta no longer finds this campaign
    campaign_id = _request(seeded, meta_id=gone)
    _old_zero_time_row(campaign_id, gone)
    assert [item["campaignId"] for item in _mine(NOW)] == [campaign_id]
    outcome = sync.sync_campaign(campaign_id, NOW, settings=SETTINGS)
    assert outcome["outcome"] == "error" and outcome["code"] == "not_found"
    assert _row(campaign_id)["nextSyncAt"] == _iso(NOW + sync.RETRY_NOT_FOUND)
    assert _mine(NOW + timedelta(minutes=1)) == []  # it waits its 6 hours, not one read per pass
    assert [item["campaignId"] for item in _mine(NOW + sync.RETRY_NOT_FOUND)] == [campaign_id]
    # A row the sync stranded when the request was unlinked stays unread.
    unlinked_meta = meta.add(_meta_id())
    unlinked = _request(seeded, meta_id="", account="", publishStatus="")
    _old_zero_time_row(unlinked, unlinked_meta, syncState="not_allowed")
    later = NOW + timedelta(minutes=2)
    assert [item["campaignId"] for item in _mine(later)] == []
    # A closed request's row the sync had not seen yet: looked at once, with no Meta call, then stranded.
    rejected_meta = meta.add(_meta_id())
    rejected = _request(seeded, meta_id=rejected_meta, status="Rejected")
    _old_zero_time_row(rejected, rejected_meta)
    assert [item["campaignId"] for item in _mine(later)] == [rejected]
    meta.calls.clear()
    report = sync.run_results_sync(later, settings=SETTINGS)
    assert report["reads"] == 0 and meta.calls == []
    assert _row(rejected)["syncState"] == "not_allowed" and _row(rejected)["nextSyncAt"] is None
    assert _mine(later + timedelta(minutes=1)) == []


def test_a_stored_zero_ad_set_end_is_no_end_when_meta_does_not_answer_the_ad_sets_read():
    """A row read while its ads were in Meta's review (so its reads went on) keeps the 1970 ad set end the
    old sync stored. When Meta does not answer the ad sets read (adsetEndTime None: keep what is known),
    that stored end is no end: running ads are Running, not Ended with a final read of today's spend."""
    meta_id = "120215000000001"
    request = {"status": "Approved", "startDate": "2026-10-01", "endDate": "2026-12-31", "metaCampaignId": meta_id,
               "metaAdAccountId": f"act_{ACCOUNT}", "metaLinkResult": {"metaCurrency": "USD"}}
    at = _iso(NOW - timedelta(minutes=15))
    previous = {
        "metaCampaignId": meta_id, "metaAdAccountId": f"act_{ACCOUNT}", "campaignEffectiveStatus": "ACTIVE",
        "campaignStopTime": ZERO, "adsetEndTime": ZERO, "adStatusCounts": {"PENDING_REVIEW": 1},
        "insightsState": "ok", "spendMinorUSD": 0, "spendConfirmedAt": at, "lifetimeImpressions": 0, "impressions": 0,
        "currency": "USD", "metaStage": "meta_review", "lastSyncedAt": at, "syncState": "ok", "nextSyncAt": _iso(NOW),
    }
    read = {
        "campaignId": meta_id, "accountId": ACCOUNT, "name": "ALB-S-X", "effectiveStatus": "ACTIVE", "stopTime": "",
        "adStatusCounts": {"ACTIVE": 1}, "anyAdDelivering": True, "adsetEndTime": None, "reviewFeedback": "",
        "insightsState": "ok", "spendMinor": 2400, "currency": "USD", "impressions": 5000, "reach": 4000,
        "clicks": 60, "resultType": "link_click", "resultCount": 60,
    }
    fields, facts = sync.fields_after_read(previous, request, read, NOW, SETTINGS)
    assert facts["stage"] == 8 and fields["metaStage"] == "running"
    assert fields["adsetEndTime"] is None and fields["campaignStopTime"] is None
    assert fields.get("deliveryEndedAt") is None and fields.get("settleReadAt") is None
    assert fields["nextSyncAt"] == _iso(NOW + sync.ACTIVE_EVERY)


def test_a_never_delivered_verdict_stamped_on_the_zero_time_goes_while_metas_numbers_are_unknown(meta, seeded):
    # The October read came before any delivery: $0 and no impressions on the 1970 "end" made the row never
    # delivered at once, so a plain settle returned the whole $30. The end date has passed since, the ads are
    # paused, and Meta does not answer the insights read today: what the ad spent is unknown, not $0.
    meta_id = meta.add(_meta_id(), ads=("PAUSED",))
    meta.no_insights.add(meta_id)
    campaign_id = _request(seeded, meta_id=meta_id, end="2026-12-01")
    _old_zero_time_row(campaign_id, meta_id, spendMinorUSD=0, lifetimeImpressions=0, impressions=0, reach=0, clicks=0,
                       resultCount=0, costPerResultMinorUSD=None, neverDelivered=True)
    request = _load_request(campaign_id)
    assert sync.sync_campaign(campaign_id, NOW, settings=SETTINGS)["outcome"] == "synced"
    row = _row(campaign_id)
    assert row["insightsState"] == "unavailable" and row["neverDelivered"] is False
    assert row["deliveryEndedAt"] == _iso(NOW) and row["settleReadAt"] is None
    assert row["nextSyncAt"] == _iso(NOW + SETTLE_DELAY)
    assert derive_display_stage(request, row, NOW)["variant"] == ""
    with pytest.raises(HTTPException) as refused:  # no full return from the October $0
        settle_plan(request, row, 3000, None, NOW, SETTINGS["settlement"])
    assert refused.value.status_code == 409 and refused.value.detail["code"] == SETTLE_NOT_READY


class _Halted(BaseException):
    """The process stops in the middle of the Meta read (a deploy, a kill): nothing in the sync catches it."""


def test_a_zero_time_read_that_never_lands_is_tried_again(meta, seeded, monkeypatch):
    """The claim write stores the row as normalize_results reads it, so the zero time that made the row
    due need not outlive it. The claim keeps the row due by itself (nextSyncAt now), as a first read's
    claim does: once the claim runs out, the next pass reads it."""
    meta_id = meta.add(_meta_id(), stop_time=META_ZERO, adset_ends=(META_ZERO,))
    campaign_id = _request(seeded, meta_id=meta_id)
    _old_zero_time_row(campaign_id, meta_id)
    real = meta_ads.get_campaign_results
    halts = [True]

    def read(*args, **kwargs):
        if halts:
            halts.pop()
            raise _Halted()
        return real(*args, **kwargs)

    monkeypatch.setattr(meta_ads, "get_campaign_results", read)
    with pytest.raises(_Halted):
        sync.run_results_sync(NOW, settings=SETTINGS)
    assert _row(campaign_id)["nextSyncAt"] == _iso(NOW)
    assert _mine(NOW + timedelta(minutes=1)) == []  # still claimed
    later = NOW + sync.CLAIM_FOR
    assert [item["campaignId"] for item in _mine(later)] == [campaign_id]
    assert sync.run_results_sync(later, settings=SETTINGS)["synced"] == [campaign_id]
    row = _row(campaign_id)
    assert row["deliveryEndedAt"] is None and row["settleReadAt"] is None and row["metaStage"] == "running"
    assert row["nextSyncAt"] == _iso(later + sync.ACTIVE_EVERY)
