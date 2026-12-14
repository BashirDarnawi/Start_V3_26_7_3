"""Bug hunt round 5: the Instagram polling source (server/systems/ads_studio/studio_ig_source.py).

* #135 The poll does not read an account whose owner's ad_maker subscription has lapsed, but nothing
  settled the comments written during the lapse. The shared cursor (metaHealthState/"studioIgChecks")
  stayed where it was, so the first pass after a renewal answered every comment written during the
  lapse, up to 7 days old and 20 a minute. A webhook delivered during the lapse would have dropped
  those comments, and an admin's "Check recent comments now" would have settled them. Now each pass
  that finds the owner lapsed records its time in the account's poll state (``inactiveAt``). The first
  read after the renewal settles every comment older than that time without answering it. A lapse
  found while the linked page is parked counts too, because the owner is checked before the park.
  A row written before ``inactiveAt`` existed (at the deploy) whose last pass found the lapse gives
  that pass's ``lastAt``, so a renewal before the next pass does not replay the lapse either.

Every Meta call is faked (MetaAdsClient._request is replaced); nothing reaches the network. The lapse
is a real one: the owner's subscription row expires (its ``expiresAt`` passes, the status stays
``active``), and the renewal writes a new row, as subscription_plans does. The passes run on a fixed
clock (T0 = tomorrow, so the comments come after the rules' real creation time).
Run: python -m pytest server/test_bug_hunt_r5_studio_ig_source.py -q
"""

import os
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent.parent))
os.environ.setdefault("DATABASE_URL", "sqlite+pysqlite:///:memory:")
os.environ.setdefault("ALBAYAN_META_BACKGROUND_SYNC", "false")

import pytest
from sqlalchemy import text

import server.meta_ads as meta_ads
from server.db import db_conn, init_db, json_dumps, json_loads
from server.rate_limiter import reset_rate_limit
from server.systems.ads_studio import studio_alerts_meta, studio_ig_poll, studio_ig_source as source
from server.test_studio_ig_poll import CAMPAIGNS, FakeGraph, _insert_user, _replace_rows, _rows_of, _subscribe
from server.test_studio_ig_source import Instagram, _capability, _entry, _iso, _page, _posts, _rule

UTC = timezone.utc
TYPES = ("socialPages", "socialReplyRules", "socialReplyLog", "metaHealthState", "metaProviderState", "studioSettings",
         "studioJobState")
T0 = (datetime.now(UTC) + timedelta(days=1)).replace(second=0, microsecond=0)
IG, PAGE, MEDIA = "17841400000013501", "5300000000013501", "17910000000013501"
PAGE_ROW = "spg_r5_lapse"


# ---------------------------------------------------------------------------
# Fixtures and helpers
# ---------------------------------------------------------------------------


@pytest.fixture(scope="module")
def actors():
    init_db()
    return {
        "admin": _insert_user("r5-src-admin", "Admin", {}),
        "owner": _insert_user("r5-src-owner", "Employee", {CAMPAIGNS: ["viewOwn", "add", "editOwn", "submitOwn"]}),
    }


@pytest.fixture
def graph(monkeypatch):
    fake = FakeGraph()
    monkeypatch.setattr(meta_ads.MetaAdsClient, "_request", lambda self, method, path, **kw: fake.request(method, path, **kw))
    return fake


def _fresh_lanes() -> dict:
    return {"studio_results": meta_ads._MetaLaneState(), "page": meta_ads._MetaLaneState()}


def _drop_subscriptions(user_id: str) -> None:
    with db_conn() as conn:
        conn.execute(text("DELETE FROM entities WHERE type='serviceSubscriptions' AND created_by=:uid"), {"uid": user_id})


def _lapse(user_id: str) -> None:
    """The owner's ad_maker subscription runs out: every row of theirs expired a minute ago."""
    ended = _iso(datetime.now(UTC) - timedelta(minutes=1))
    with db_conn() as conn:
        rows = conn.execute(text("SELECT id, data_json FROM entities WHERE type='serviceSubscriptions' AND created_by=:uid"),
                            {"uid": user_id}).mappings().all()
        for row in rows:
            conn.execute(text("UPDATE entities SET data_json=:data WHERE type='serviceSubscriptions' AND id=:id"),
                         {"data": json_dumps({**json_loads(row["data_json"]), "expiresAt": ended}), "id": row["id"]})


@pytest.fixture(autouse=True)
def _clean(actors, monkeypatch):
    saved = {entity_type: _rows_of(entity_type) for entity_type in TYPES}
    for entity_type in TYPES:
        _replace_rows(entity_type, [])
    _drop_subscriptions(actors["owner"]["id"])
    _subscribe(actors["owner"]["id"])  # every test starts with an active subscription
    monkeypatch.setenv("ALBAYAN_META_ACCESS_TOKEN", "system-token-never-leaks")
    monkeypatch.setenv("ALBAYAN_META_APP_SECRET", "app-secret-never-leaks")
    monkeypatch.setenv("ALBAYAN_META_AD_ACCOUNT_IDS", "111111111234")
    monkeypatch.setattr(studio_alerts_meta, "after_authorization_failure", lambda: False)  # never asks Meta
    monkeypatch.setattr(meta_ads, "_META_REMOTE_BACKOFF_UNTIL", 0.0)
    for name in ("_META_REMOTE_BACKOFF_REASON", "_META_REMOTE_USAGE_PERCENT"):
        monkeypatch.setattr(meta_ads, name, getattr(meta_ads, name))  # put back after the test
    monkeypatch.setattr(meta_ads, "_META_PROVIDER_STATE_REFRESHED_AT", 0.0)
    monkeypatch.setattr(meta_ads, "_META_APP_WIDE_UNTIL", 0.0)
    monkeypatch.setattr(meta_ads, "_META_APP_WIDE_REASON", "")
    monkeypatch.setattr(meta_ads, "_META_LANE_STATES", _fresh_lanes())
    monkeypatch.setattr(meta_ads, "_META_LANE_STATE_REFRESHED_AT", 0.0)
    meta_ads._PAGE_TOKEN_CACHE.clear()
    reset_rate_limit(f"studio:settings:{actors['admin']['id']}")
    yield
    meta_ads._PAGE_TOKEN_CACHE.clear()
    _drop_subscriptions(actors["owner"]["id"])
    for entity_type, rows in saved.items():
        _replace_rows(entity_type, rows)


def _account(actors, graph) -> Instagram:
    """One linked Instagram account of the owner, an enabled rule answering every comment, the poll on,
    and a comment from before the lapse that the first pass (at T0) answers."""
    ig = Instagram(graph)
    ig.add_account(IG, PAGE, [MEDIA])
    _page(actors, PAGE_ROW, IG, PAGE, "owner")
    _rule(actors, "srule_r5_lapse", "owner")
    _capability(actors, "poll")
    ig.comment(IG, MEDIA, "18350000000000001", T0 - timedelta(minutes=3), "before the lapse")
    first = source.run_ig_poll(T0)
    assert first["polled"] == [PAGE_ROW] and first["replied"] == 1
    return ig


# ---------------------------------------------------------------------------
# #135: a lapse settles the comments written during it; a renewal never replays them
# ---------------------------------------------------------------------------


def test_comments_written_while_the_subscription_was_lapsed_are_not_answered_after_the_renewal(actors, graph):
    owner = actors["owner"]["id"]
    ig = _account(actors, graph)
    _lapse(owner)
    ig.comment(IG, MEDIA, "18350000000000002", T0 + timedelta(minutes=2), "during the lapse")
    ig.comment(IG, MEDIA, "18350000000000003", T0 + timedelta(minutes=7), "still during the lapse")
    for minutes in (5, 10):  # every pass of the lapse finds the owner lapsed and reads nothing
        lapsed = source.run_ig_poll(T0 + timedelta(minutes=minutes))
        assert lapsed["due"] == 1 and lapsed["polled"] == [] and lapsed["reads"] == 0
    assert _entry(IG)["lastOutcome"] == "owner_inactive"
    assert _entry(IG)["inactiveAt"] == _iso(T0 + timedelta(minutes=10))  # the last pass that found the lapse

    _subscribe(owner)  # renewed: a new subscription row
    ig.comment(IG, MEDIA, "18350000000000004", T0 + timedelta(minutes=12), "after the renewal")
    renewed = source.run_ig_poll(T0 + timedelta(minutes=15))
    assert renewed["polled"] == [PAGE_ROW] and renewed["errors"] == []
    # Before the fix: new 3, replied 3, and public replies to the two comments from the lapse.
    assert renewed["new"] == 1 and renewed["replied"] == 1
    assert _posts(graph) == ["18350000000000001/replies", "18350000000000004/replies"]
    assert _entry(IG)["lastOutcome"] == "polled" and _entry(IG)["inactiveAt"] == _iso(T0 + timedelta(minutes=10))

    # The comments from the lapse are SETTLED in the shared cursor, not just skipped by the poll: the
    # admin's "Check recent comments now" (which knows nothing of the lapse) answers none of them either.
    ig.extra[MEDIA] = 2  # our replies raised Meta's count: the media is read again
    manual = studio_ig_poll.check_recent_comments(meta_ads.get_meta_ads_client(), studio_ig_poll.load_instagram_page(PAGE_ROW),
                                                  now=T0 + timedelta(minutes=16))
    assert manual["errorCode"] == "" and manual["read"] == 4 and manual["new"] == 0 and manual["replied"] == 0
    assert len(_posts(graph)) == 2


def test_a_lapse_found_while_the_page_was_parked_still_holds_its_comments_back(actors, graph, monkeypatch):
    """The owner is checked before the page's park, so a pass that meets both still records the lapse.
    Otherwise a comment written in that pass's interval waited behind the park and was answered once
    the owner renewed."""
    owner = actors["owner"]["id"]
    ig = _account(actors, graph)
    _lapse(owner)
    assert source.run_ig_poll(T0 + timedelta(minutes=5))["polled"] == []
    assert _entry(IG)["inactiveAt"] == _iso(T0 + timedelta(minutes=5))
    meta_ads._park_lane_objects("page", (PAGE,), 600, reason="meta_80001")  # another call hit the page's limit
    ig.comment(IG, MEDIA, "18350000000000012", T0 + timedelta(minutes=7), "during the lapse and the park")
    parked = source.run_ig_poll(T0 + timedelta(minutes=10))
    assert parked["parked"] == [] and parked["reads"] == 0  # before the fix: parked, and the lapse not recorded
    assert _entry(IG)["lastOutcome"] == "owner_inactive" and _entry(IG)["inactiveAt"] == _iso(T0 + timedelta(minutes=10))

    _subscribe(owner)  # renewed, and the park ends
    monkeypatch.setattr(meta_ads, "_META_LANE_STATES", _fresh_lanes())
    ig.comment(IG, MEDIA, "18350000000000013", T0 + timedelta(minutes=12), "after the renewal")
    renewed = source.run_ig_poll(T0 + timedelta(minutes=21))  # due either way (a park's wait would end at +20)
    assert renewed["polled"] == [PAGE_ROW] and renewed["new"] == 1 and renewed["replied"] == 1
    assert _posts(graph) == ["18350000000000001/replies", "18350000000000013/replies"]


def test_a_row_from_before_the_stamp_still_holds_back_the_lapse_its_last_pass_found(actors, graph):
    """At the deploy, a lapsed owner's row says only lastOutcome 'owner_inactive' at lastAt (no
    inactiveAt). That pass found the lapse, so a renewal before the next pass still settles what was
    written before it. A row whose last pass found no lapse knows none and holds nothing back."""
    owner = actors["owner"]["id"]
    ig = _account(actors, graph)
    _lapse(owner)
    ig.comment(IG, MEDIA, "18350000000000022", T0 + timedelta(minutes=2), "during the lapse")
    assert source.run_ig_poll(T0 + timedelta(minutes=5))["reads"] == 0
    old_row = {key: value for key, value in _entry(IG).items() if key != "inactiveAt"}  # as the old code wrote it
    meta_ads.save_meta_health_state(source.POLL_STATE_ID,
                                    lambda current: {**current, "accounts": {source.account_key(IG): old_row}})
    _subscribe(owner)  # renewed before the first pass after the deploy reached the account
    ig.comment(IG, MEDIA, "18350000000000023", T0 + timedelta(minutes=7), "after the renewal")
    renewed = source.run_ig_poll(T0 + timedelta(minutes=10))
    # Reading only inactiveAt: new 2, replied 2 (the comment from the lapse answered).
    assert renewed["polled"] == [PAGE_ROW] and renewed["new"] == 1 and renewed["replied"] == 1
    assert _posts(graph) == ["18350000000000001/replies", "18350000000000023/replies"]
    assert _entry(IG)["inactiveAt"] == _iso(T0 + timedelta(minutes=5))  # stamped from here on

    now = T0 + timedelta(minutes=10)
    assert source.lapse_floor({"lastOutcome": "polled", "lastAt": _iso(now - timedelta(hours=1))}, now) is None
    assert source.lapse_floor({"lastOutcome": "owner_inactive", "lastAt": _iso(now - timedelta(days=7))}, now) is None
    assert source.lapse_floor({"inactiveAt": _iso(now - timedelta(days=7))}, now) is None  # left the 7-day window
    assert source.lapse_floor({"inactiveAt": "not a time", "lastOutcome": "polled"}, now) is None
    assert source.lapse_floor(None, now) is None
