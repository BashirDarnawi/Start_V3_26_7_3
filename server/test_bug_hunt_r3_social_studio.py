"""Bug hunt round 3: Social Studio (server/systems/ads_studio/social_studio.py).

* The Instagram "comments not arriving" check compares Meta's ``comments_count`` sums a day apart,
  and that count includes replies inside threads and the account's own comments. Their webhooks
  were dropped by handle_meta_webhook before anything stamped ``igLastCommentEventAt``, so a quiet
  account whose owner answered older comments by hand was marked "comments not arriving" (admin
  alert, customer told to make the account public) although the comment webhooks did arrive.
  Now every delivered Instagram ``comments`` event for a linked account stamps it.

Every Meta call is faked (test_studio_pages' FakeMeta); nothing reaches the network.
Run: python -m pytest server/test_bug_hunt_r3_social_studio.py -q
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

import server.meta_ads as meta_ads
import server.systems.ads_studio.social_studio as studio
from server.db import init_db
from server.systems.ads_studio import studio_alerts_meta
from server.test_social_studio import (  # noqa: F401  (_fresh is a fixture)
    ALL_ON,
    _arm,
    _fresh,
    _insert_user,
    _link,
    _login,
    _subscribe,
    _webhook,
    _wipe_social_rows,
)
from server.test_studio_pages import APP_ID, FakeMeta, _alerts, _entity, _ig_comment, _subscribed

UTC = timezone.utc
TAG = secrets.token_hex(3)
IG_PAGE_FB, IG_USER = "5300000000311", "17800000000311"
MEDIA = "17950000000311"


@pytest.fixture(scope="module")
def actors():  # the shape test_social_studio's autouse _fresh fixture expects; own e-mails per run
    init_db()
    out = {}
    for key, role, subscribed in (("admin", "Admin", False), ("a", "Employee", True)):
        email = f"bughunt-r3-social-{key}-{TAG}@tests.albayanhub.com"
        uid = _insert_user(f"Bug hunt r3 social {key}", email, role)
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


def _ig_event(comment_id, from_id, parent_id=""):
    payload = _ig_comment(comment_id, from_id)
    payload["entry"][0]["id"] = IG_USER
    value = payload["entry"][0]["changes"][0]["value"]
    value["media"] = {"id": MEDIA}
    if parent_id:
        value["parent_id"] = parent_id
    return payload


def _linked_ig(actors, meta):
    _arm(ALL_ON)  # igPublicReply on = webhook delivery expected
    meta.routes[("POST", f"{IG_PAGE_FB}/subscribed_apps")] = {"success": True}
    meta.routes[("GET", f"{IG_PAGE_FB}/subscribed_apps")] = _subscribed()
    ig = _link(actors, "a", IG_PAGE_FB, platform="ig", ig_user_id=IG_USER)
    counts = {"n": 50}
    meta.routes[("GET", f"{IG_USER}/media")] = lambda body: {"data": [{"id": MEDIA, "comments_count": counts["n"]}]}
    return ig, counts


def _old_stamp(actors, ig, at):
    studio._ctx()["patch_entity"](studio.PAGES_TYPE, ig["id"], {"igLastCommentEventAt": studio._iso_at(at)}, actors["a"]["id"])


@pytest.mark.parametrize("kind", ["thread_reply", "own_comment"])
def test_dropped_ig_comment_webhooks_still_prove_delivery(actors, meta, kind):
    ig, counts = _linked_ig(actors, meta)
    t0 = datetime.now(UTC) - timedelta(hours=25)
    _old_stamp(actors, ig, t0 - timedelta(days=2))  # the last top-level comment: long before the snapshot
    assert studio.check_page_health(_entity(ig["id"]), now=t0)["reason"] == ""
    assert _entity(ig["id"])["data"]["igCommentCounts"] == {"total": 50, "at": studio._iso_at(t0)}
    # A quiet day: only replies inside threads, or the owner's own hand-written comments, arrive.
    for n in range(5):
        if kind == "thread_reply":
            _webhook(_ig_event(f"1790000000031{n}", "9311", parent_id="17900000000300"))
        else:
            _webhook(_ig_event(f"1790000000031{n}", IG_USER))
    stamped = studio._parse_iso(_entity(ig["id"])["data"]["igLastCommentEventAt"])
    assert stamped is not None and stamped >= t0  # the delivery is on the account
    assert studio._rows(studio.LOG_TYPE, actors["a"]["id"]) == []  # still dropped: nothing answered
    counts["n"] = 55  # Meta's comments_count includes them
    late = studio.check_page_health(_entity(ig["id"]), now=t0 + timedelta(hours=25))
    assert late["igCommentTotal"] == 55 and late["reason"] == "" and late["health"]["state"] == "ok"
    assert _alerts("instagram_comments_not_arriving") == []


def test_real_ig_silence_is_still_found_and_unlinked_accounts_are_ignored(actors, meta):
    ig, counts = _linked_ig(actors, meta)
    t0 = datetime.now(UTC) - timedelta(hours=25)
    _old_stamp(actors, ig, t0 - timedelta(days=2))
    assert studio.check_page_health(_entity(ig["id"]), now=t0)["reason"] == ""
    # A thread reply for an account nobody linked, and a non-comment field: neither stamps this account.
    other = _ig_event("17900000000320", "9311", parent_id="17900000000300")
    other["entry"][0]["id"] = "17800000000399"
    _webhook(other)
    mention = _ig_event("17900000000321", "9311", parent_id="17900000000300")
    mention["entry"][0]["changes"][0]["field"] = "mentions"
    _webhook(mention)
    assert studio._parse_iso(_entity(ig["id"])["data"]["igLastCommentEventAt"]) < t0
    counts["n"] = 55
    late = studio.check_page_health(_entity(ig["id"]), now=t0 + timedelta(hours=25))
    assert late["reason"] == "instagram_comments_not_arriving"
