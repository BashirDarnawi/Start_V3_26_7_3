"""Bug hunt group b23: Social Studio reply timeouts and the page check on rows from before P4-03.

* server-studio-36#2: a reply whose send timed out (it may have landed) and that was not parked
  left no trace on its row (actions [], inFlight [], no skipActions), so a once-per-person rule
  answered the same person again on their next comment. The retry pass had the same gap.
* server-studio-36#1: a page row from before P4-03 (only ``healthy: false``) was turned into
  ``ok`` by a check that made no Meta call or whose read failed.
* server-studio-36#3: the same row checked while Meta is not configured raised ValueError (500)
  instead of answering ``not_configured``.

Every Meta call is faked (test_social_studio's FakeGraph, test_studio_pages' FakeMeta); nothing
reaches the network. Run: python -m pytest server/test_bug_hunt_social_replies_page_check.py -q
"""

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
import server.systems.ads_studio.social_studio as studio
from server.db import db_conn, init_db, json_dumps, json_loads
from server.rate_limiter import reset_rate_limit
from server.systems.ads_studio import studio_alerts_meta
from server.systems.ads_studio.studio_settings import DEFAULTS
from server.test_social_studio import (  # noqa: F401  (_fresh and graph are fixtures)
    ALL_ON,
    API,
    _arm,
    _fb_comment,
    _fresh,
    _insert_user,
    _link,
    _login,
    _rule,
    _subscribe,
    _webhook,
    _wipe_social_rows,
    client,
    graph,
)
from server.test_studio_pages import FakeMeta

UTC = timezone.utc
TAG = secrets.token_hex(3)
APP_ID = "123456789012345"


@pytest.fixture(scope="module")
def actors():  # the shape test_social_studio's autouse _fresh fixture expects; own e-mails per run
    init_db()
    out = {}
    for key, role, subscribed in (("admin", "Admin", False), ("a", "Employee", True)):
        email = f"bughunt-b23-{key}-{TAG}@tests.albayanhub.com"
        uid = _insert_user(f"Bug hunt b23 {key}", email, role)
        if subscribed:
            _subscribe(uid)
        out[key] = {"id": uid, "cookies": _login(email)}
    yield out
    _wipe_social_rows()


@pytest.fixture
def meta(monkeypatch):
    fake = FakeMeta()
    monkeypatch.setattr(meta_ads.MetaAdsClient, "_request", lambda self, method, path, **kw: fake.request(method, path, **kw))
    monkeypatch.setattr(meta_ads.MetaAdsClient, "page_access_token", lambda self, page_id: f"PAGE-TOKEN-{page_id}")
    monkeypatch.setattr(studio_alerts_meta, "after_authorization_failure", lambda *args, **kwargs: "ok_fresh")
    monkeypatch.setenv("ALBAYAN_META_APP_ID", APP_ID)
    return fake


def _meta_page_id() -> str:
    return "53" + str(secrets.randbelow(10**11)).zfill(11)


def _row(owner_id: str, comment_id: str) -> dict:
    return studio._ctx()["get_entity"](studio.LOG_TYPE, studio._log_id(owner_id, "fb", comment_id))["data"]


def _timeout() -> meta_ads.MetaAdsError:
    return meta_ads.MetaAdsError("timeout", "Meta did not answer in time. Albayan will retry.", retryable=True)


def _make_legacy(page_id: str) -> None:
    """Rewrite a linked page to the shape the publish code wrote before P4-03: only healthy:false."""
    with db_conn() as conn:
        row = conn.execute(text("SELECT data_json FROM entities WHERE type = :t AND id = :id"),
                           {"t": studio.PAGES_TYPE, "id": page_id}).mappings().first()
        data = json_loads(row["data_json"])
        for key in ("healthState", "healthReason", "healthChangedAt", "lastHealthCheckAt"):
            data.pop(key, None)
        data["healthy"] = False
        conn.execute(text("UPDATE entities SET data_json = :d WHERE type = :t AND id = :id"),
                     {"d": json_dumps(data), "t": studio.PAGES_TYPE, "id": page_id})


def _page(page_id: str) -> dict:
    return studio._ctx()["get_entity"](studio.PAGES_TYPE, page_id)


# ---------------------------------------------------------------------------
# server-studio-36#2: a timed-out reply answers a once-per-person rule
# ---------------------------------------------------------------------------


def test_a_timed_out_reply_that_was_not_parked_still_answers_a_once_per_person_rule(actors, graph):
    """Before: the timed-out public reply left actions [] and no skipActions, so the person's next comment got it again."""
    a, owner = actors["a"]["cookies"], actors["a"]["id"]
    meta_page = _meta_page_id()
    _link(actors, "a", meta_page)
    _rule(a, publicReply="Thanks for your comment", oncePerPerson=True)
    graph.fail["/comments"] = _timeout()
    _webhook(_fb_comment(meta_page, f"{meta_page}_1", "9301", "price?"))
    row = _row(owner, f"{meta_page}_1")
    assert row["actions"] == [] and row["processing"] is False and not row.get("retryAfter")
    assert row["skipActions"] == ["public"]  # the send may have landed: never resent, and it answers the person
    assert row["ruleId"] in studio._person_replied_rule_ids(owner, row["pageId"], "9301")
    assert studio.reply_log_outcome(row) == "failed"  # what the log shows is unchanged
    graph.fail.clear()
    _webhook(_fb_comment(meta_page, f"{meta_page}_2", "9301", "price again?"))
    assert [path for path, _data in graph.paths()] == [f"{meta_page}_1/comments"]  # never a second reply


def test_a_timed_out_private_reply_still_answers_a_once_per_person_rule(actors, graph):
    """Before: a timed-out private reply was forgotten and the same person got a second private message."""
    a, owner = actors["a"]["cookies"], actors["a"]["id"]
    meta_page = _meta_page_id()
    _link(actors, "a", meta_page)
    _rule(a, publicReply="", dmEnabled=True, dmText="Details sent", oncePerPerson=True)
    graph.fail["/messages"] = _timeout()
    _webhook(_fb_comment(meta_page, f"{meta_page}_1", "9302", "price?"))
    assert _row(owner, f"{meta_page}_1")["skipActions"] == ["dm"]
    graph.fail.clear()
    _webhook(_fb_comment(meta_page, f"{meta_page}_2", "9302", "price again?"))
    assert [path for path, _data in graph.paths()] == [f"{meta_page}/messages"]


def test_a_retry_whose_resend_timed_out_still_answers_a_once_per_person_rule(actors, graph):
    """Before: the retry pass closed a timed-out resend with no skipActions, so the person was answered again."""
    a, owner = actors["a"]["cookies"], actors["a"]["id"]
    meta_page = _meta_page_id()
    _link(actors, "a", meta_page)
    _rule(a, publicReply="Thanks for your comment", oncePerPerson=True)
    graph.fail["/comments"] = meta_ads.MetaAdsError("temporary", "Meta is busy.", retryable=True, provider_code="2")
    _webhook(_fb_comment(meta_page, f"{meta_page}_1", "9303", "price?"))
    assert _row(owner, f"{meta_page}_1")["retryAfter"]  # a temporary problem: the reply waits
    graph.fail["/comments"] = _timeout()
    studio._retry_pending_replies(datetime.now(UTC) + timedelta(minutes=16))
    row = _row(owner, f"{meta_page}_1")
    assert row["retryAfter"] == "" and row["actions"] == [] and row["skipActions"] == ["public"]
    graph.fail.clear()
    _webhook(_fb_comment(meta_page, f"{meta_page}_2", "9303", "price again?"))
    assert [path for path, _data in graph.paths()].count(f"{meta_page}_2/comments") == 0


# ---------------------------------------------------------------------------
# server-studio-36#1 and #3: a page row from before P4-03 keeps its mark until a read clears it
# ---------------------------------------------------------------------------


def test_a_check_with_no_meta_call_keeps_a_legacy_unhealthy_page_marked(actors, meta):
    """Before: the gated check (no Meta call) and the daily pass wrote healthState ok over the old healthy:false."""
    _arm(dict(DEFAULTS["capabilities"]))  # the realistic first save: fbPublicReply gated, no webhook read
    page = _link(actors, "a", _meta_page_id())
    _make_legacy(page["id"])
    assert studio.page_health_state(_page(page["id"])["data"]) == ("attention", "")
    result = studio.check_page_health(_page(page["id"]))
    assert meta.calls == [] and result["checked"] is True and result["health"]["state"] == "attention"
    data = _page(page["id"])["data"]
    assert data["healthy"] is False and studio.page_health_state(data) == ("attention", "")
    assert data["lastHealthCheckAt"]  # stamped: the page is not due again on every pass
    assert not studio.page_health_due(data, datetime.now(UTC))
    passed = studio.run_page_health_pass(now=datetime.now(UTC) + timedelta(hours=25))
    assert (passed["checked"], passed["attention"]) == (1, 1) and meta.calls == []
    assert _page(page["id"])["data"]["healthy"] is False


def test_a_failed_read_keeps_a_legacy_unhealthy_page_marked_and_an_answered_read_clears_it(actors, meta):
    """Before: a subscription read that failed temporarily still flipped the old healthy:false page to ok."""
    _arm(ALL_ON)
    meta_page = _meta_page_id()
    meta.routes[("POST", f"{meta_page}/subscribed_apps")] = {"success": True}
    page = _link(actors, "a", meta_page)
    _make_legacy(page["id"])
    meta.routes[("GET", f"{meta_page}/subscribed_apps")] = meta_ads.MetaAdsError("temporary", "Meta is busy.", retryable=True, provider_code="2")
    result = studio.check_page_health(_page(page["id"]))
    assert result["health"]["state"] == "attention" and _page(page["id"])["data"]["healthy"] is False
    # The page token answered: the old unknown reason is cleared (unchanged behaviour).
    meta.routes[("GET", f"{meta_page}/subscribed_apps")] = {"data": [{"id": APP_ID, "subscribed_fields": ["feed"]}]}
    result = studio.check_page_health(_page(page["id"]))
    data = _page(page["id"])["data"]
    assert result["health"]["state"] == "ok" and data["healthState"] == "ok" and data["healthy"] is True


def test_checking_a_legacy_unhealthy_page_while_meta_is_not_configured_answers_not_configured(actors, monkeypatch):
    """Before: the not-configured branch passed ('attention', '') to the health writer, which raised ValueError (500)."""
    page = _link(actors, "a", _meta_page_id())
    _make_legacy(page["id"])
    monkeypatch.delenv("ALBAYAN_META_ACCESS_TOKEN", raising=False)
    monkeypatch.setattr(meta_ads.meta_connection, "active_connection", lambda *args, **kwargs: None)  # no stored connection
    assert not meta_ads.load_meta_ads_config().configured
    reset_rate_limit(f"social-studio:page-check:{page['id']}")
    response = client.post(f"{API}/pages/{page['id']}/check", cookies=actors["admin"]["cookies"])
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["checked"] is False and body["errorCode"] == "not_configured" and body["health"]["state"] == "attention"
    data = _page(page["id"])["data"]
    assert data["healthy"] is False and data["lastHealthCheckAt"]
