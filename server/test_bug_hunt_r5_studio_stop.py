"""Bug hunt round 5: Albayan Studio stop requests (server/systems/ads_studio/studio_stop.py).

* The owner asked to stop an ad that was delivering, and the team stopped it by deleting (or
  archiving) the campaign in Ads Manager instead of pausing it. A deleted or archived campaign's ads
  take its status, and Meta leaves deleted and archived ads out of the campaign's ads read, so the
  next sync stored the campaign DELETED or ARCHIVED with no ad counts at all. ``meta_handled_stop``
  refused every read with no ads ("no ads yet") BEFORE its rule for a deleted or archived campaign:
  the queue row and its urgent ticket stayed open, ``stop_request_overdue`` was raised every Tripoli
  day, and the desk kept counting the request until staff could stop the ad with /stop, only after
  the final read (48 hours after delivery ended). A deleted or archived campaign read since the
  request now counts as handled (``meta_paused``) with or without ads listed; a campaign that is
  still there with no ads listed is still "no ads yet".

Run: python -m pytest server/test_bug_hunt_r5_studio_stop.py -q
"""

import os
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent.parent))
os.environ.setdefault("DATABASE_URL", "sqlite+pysqlite:///:memory:")
os.environ.setdefault("ALBAYAN_META_BACKGROUND_SYNC", "false")

import pytest

from server.db import db_conn
from server.systems.ads_studio import studio_jobs, studio_settings
from server.systems.ads_studio.studio_jobs import ALERTS_TYPE, alert_id
from server.systems.ads_studio.studio_results import load_request, load_results_row, normalize_results
from server.systems.ads_studio.studio_results_sync import fields_after_read
from server.systems.ads_studio.studio_stop import STOP_TYPE, check_stop_requests, load_ticket, meta_handled_stop, stop_row_id
from server.test_studio_stop import (  # noqa: F401  (people and _isolated are fixtures)
    THURSDAY_OPEN, _ask, _campaign, _fix_clock, _results, _row, _services_on, _stamp, _isolated, people,
)

REQUESTED = datetime(2026, 9, 24, 8, 30, tzinfo=timezone.utc)
NOW = REQUESTED + timedelta(minutes=30)
ITEM = {"deliveringAtRequest": True, "requestedAt": _stamp(REQUESTED)}  # the queue row: an ad delivered at the request


def _stored(**fields):
    """A results row as load_results_row hands it to check_stop_requests: a Meta read since the request
    that listed no ads (normalized)."""
    return normalize_results({"adStatusCounts": {}, "anyAdDelivering": False,
                              "lastSyncedAt": _stamp(REQUESTED + timedelta(minutes=15)), **fields})


def _gone_read(meta_id, status):
    """meta_ads.get_campaign_results for a campaign deleted or archived in Ads Manager: the campaign read
    by its id still answers, its ads edge (no effective_status filter) lists none of its ads."""
    return {"campaignId": meta_id, "accountId": "123456", "name": "Summer sale", "status": status, "effectiveStatus": status,
            "startTime": "", "stopTime": "", "adStatusCounts": {}, "adsTotal": 0, "anyAdDelivering": False,
            "adsetEndTime": "", "reviewFeedback": "", "insightsState": "unavailable", "spendMinor": None, "currency": "",
            "impressions": None, "reach": None, "clicks": None, "resultType": "", "resultCount": None}


@pytest.mark.parametrize("status", ["DELETED", "ARCHIVED"])
def test_a_deleted_or_archived_campaign_read_with_no_ads_is_a_handled_stop(status):
    assert meta_handled_stop(ITEM, _stored(campaignEffectiveStatus=status), NOW) is True  # before the fix: False
    # Still only a read made since the request, of an ad that was delivering when the stop was asked.
    before = _stored(campaignEffectiveStatus=status, lastSyncedAt=_stamp(REQUESTED - timedelta(minutes=10)))
    assert meta_handled_stop(ITEM, before, NOW) is False
    assert meta_handled_stop({**ITEM, "deliveringAtRequest": False}, _stored(campaignEffectiveStatus=status), NOW) is False


def test_a_campaign_still_there_with_no_ads_listed_is_still_not_handled():
    # An ACTIVE campaign that lists no ads proves nothing about the stop; an older row without the
    # campaign's status is unknown, never "deleted".
    for status in ("ACTIVE", ""):
        assert meta_handled_stop(ITEM, _stored(campaignEffectiveStatus=status), NOW) is False, status


def test_a_campaign_deleted_or_archived_in_meta_resolves_its_stop_request(people, monkeypatch):
    """The real route, the sync's own fields for that Meta read and the jobs check: the queue row and
    its urgent ticket are resolved ``meta_paused`` and no overdue alert is raised."""
    _fix_clock(monkeypatch, THURSDAY_OPEN)
    _services_on()
    owner = people["owner"]
    settings = studio_settings.read_all_settings()
    later = THURSDAY_OPEN + timedelta(minutes=15)
    ads, tickets = {}, {}
    for number, status in enumerate(("DELETED", "ARCHIVED")):
        meta_id = f"12020000000510{number}"
        campaign_id = _campaign(owner["id"], status.lower(), metaCampaignId=meta_id, metaAdAccountId="act_123456")
        _results(campaign_id, owner["id"], metaCampaignId=meta_id, metaAdAccountId="act_123456", adStatusCounts={"ACTIVE": 1},
                 anyAdDelivering=True, lastSyncedAt=_stamp(THURSDAY_OPEN - timedelta(minutes=10)))
        asked = _ask(owner, campaign_id)
        assert asked.status_code == 200, asked.text
        assert _row(STOP_TYPE, stop_row_id(campaign_id))["data"]["deliveringAtRequest"] is True
        with db_conn() as conn:
            request = load_request(conn, campaign_id)
            previous, _version = load_results_row(conn, campaign_id)
        fields, facts = fields_after_read(previous, request, _gone_read(meta_id, status), later, settings)
        assert fields["adStatusCounts"] == {} and fields["campaignEffectiveStatus"] == status
        assert facts["stage"] == 10  # the customer already sees the ad as ended
        _results(campaign_id, owner["id"], **fields)
        ads[status], tickets[status] = campaign_id, asked.json()["ticket"]["id"]

    due = THURSDAY_OPEN + timedelta(hours=2)  # 120 working minutes (D11 default)
    checked = check_stop_requests(due + timedelta(minutes=1))
    assert set(ads.values()) <= set(checked["resolved"])  # before the fix: both stayed open
    assert not set(ads.values()) & set(checked["overdue"])
    day = studio_jobs.libya_today(due + timedelta(minutes=1)).isoformat()
    for status, campaign_id in ads.items():
        queue = _row(STOP_TYPE, stop_row_id(campaign_id))["data"]
        assert (queue["state"], queue["resolvedReason"]) == ("resolved", "meta_paused"), status
        with db_conn() as conn:
            assert load_ticket(conn, tickets[status])["status"] == "resolved", status
        assert _row(ALERTS_TYPE, alert_id("stop_request_overdue", campaign_id, day)) is None, status
