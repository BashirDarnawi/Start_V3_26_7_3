"""Bug hunt round 5: Social Studio (server/systems/ads_studio/social_studio.py).

* 136  A reply owed after a temporary Meta refusal was dropped for good when another action of the
       same comment timed out. A timed-out failure never counted as temporary, so the row was closed
       as failed (no retryAfter), and the private message Meta had refused for a moment (1200, 5xx:
       nothing was sent) was never sent. The timed-out action goes into skipActions and is never
       resent, so closing the row protected nothing. Such a row now waits like any temporary failure;
       a row whose failures are all timeouts stays closed. Covered on the webhook path
       (process_comment) and in the retry pass.
* 137  Editing a partly published post compared the caption as typed with the stored one, which the
       server cleaned on save (edges trimmed, '<' and '>' removed). So an unchanged caption with a
       trailing space or newline (phone keyboards add them) was refused as "text changed" (409), and
       "Publish now" could not retry the failed page from the open composer. The caption is now
       compared as it would be saved; a real change is still refused.

Every Meta call is faked (test_social_studio's FakeGraph); nothing reaches the network.
Run: python -m pytest server/test_bug_hunt_r5_social_studio.py -q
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
from server.test_social_studio import (  # noqa: F401  (_fresh and graph are fixtures)
    API,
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

UTC = timezone.utc
TAG = secrets.token_hex(3)


@pytest.fixture(scope="module")
def actors():  # the shape test_social_studio's autouse _fresh fixture expects; own e-mails per run
    init_db()
    out = {}
    for key, role, subscribed in (("admin", "Admin", False), ("a", "Employee", True)):
        email = f"bughunt-r5-social-{key}-{TAG}@tests.albayanhub.com"
        uid = _insert_user(f"Bug hunt r5 social {key}", email, role)
        if subscribed:
            _subscribe(uid)
        out[key] = {"id": uid, "cookies": _login(email)}
    yield out
    _wipe_social_rows()


@pytest.fixture(autouse=True)
def _connection_up(monkeypatch):
    # The retry pass's token check: the connection is up (no Meta call).
    monkeypatch.setattr(studio_alerts_meta, "recheck_connection", lambda *args, **kwargs: False)


def _meta_page_id() -> str:
    return "57" + str(secrets.randbelow(10**11)).zfill(11)


def _row(owner_id: str, comment_id: str) -> dict:
    return studio._ctx()["get_entity"](studio.LOG_TYPE, studio._log_id(owner_id, "fb", comment_id))["data"]


def _temporary() -> meta_ads.MetaAdsError:  # Meta 1200 "Temporary send message failure": nothing was sent
    return meta_ads.MetaAdsError("temporary", "Meta is temporarily unavailable. Albayan will retry.", retryable=True,
                                 provider_code="1200")


def _timeout() -> meta_ads.MetaAdsError:  # the request left: it may have landed
    return meta_ads.MetaAdsError("timeout", "Meta did not answer in time. Albayan will retry.", retryable=True)


def _refused() -> meta_ads.MetaAdsError:  # a permanent refusal: never retried
    return meta_ads.MetaAdsError("request_failed", "Your reply could not be sent.", provider_code="368")


def _sent(fake) -> list[str]:
    return [path for path, _data in fake.paths()]


# ---------------------------------------------------------------------------
# 136: a temporary refusal beside a timeout is retried, without the timed-out action
# ---------------------------------------------------------------------------


def test_a_private_reply_refused_for_a_moment_is_retried_although_the_public_reply_timed_out(actors, graph):
    """Before: failures 2, temporary 1, so not retryable: the row closed as failed and the DM was never sent."""
    a, owner = actors["a"]["cookies"], actors["a"]["id"]
    meta_page = _meta_page_id()
    _link(actors, "a", meta_page)
    _rule(a, publicReply="Thanks for your comment", dmEnabled=True, dmText="The price is 20 LYD")
    comment_id = f"{meta_page}_1"
    graph.fail["/messages"] = _temporary()
    graph.fail["/comments"] = _timeout()
    _webhook(_fb_comment(meta_page, comment_id, "9501", "price?"))
    row = _row(owner, comment_id)
    assert row["actions"] == [] and row["processing"] is False and row["skipActions"] == ["public"]
    assert row["retryAfter"] and row["attempts"] == 1  # before the fix: no retryAfter, closed for good
    assert studio.reply_log_outcome(row) == "waiting"

    graph.fail.clear()
    studio._retry_pending_replies(datetime.now(UTC) + timedelta(hours=1), limit=500)

    row = _row(owner, comment_id)
    assert row["actions"] == ["dm"] and row["retryAfter"] == "" and row["error"] == ""
    assert row["skipActions"] == ["public"] and row["processing"] is False
    sent = _sent(graph)
    assert sent.count(f"{meta_page}/messages") == 2  # the refused try, then the one that landed
    assert sent.count(f"{comment_id}/comments") == 1  # the timed-out public reply is never sent again


def test_a_retry_whose_private_reply_is_refused_again_waits_although_its_like_timed_out(actors, graph):
    """Before: the retry pass closed the row (retryAfter '') when the resend's like timed out."""
    a, owner = actors["a"]["cookies"], actors["a"]["id"]
    meta_page = _meta_page_id()
    _link(actors, "a", meta_page)
    _rule(a, publicReply="", dmEnabled=True, dmText="The price is 20 LYD", likeComment=True)
    comment_id = f"{meta_page}_2"
    graph.fail["/messages"] = _temporary()
    graph.fail["/likes"] = _temporary()
    _webhook(_fb_comment(meta_page, comment_id, "9502", "price?"))
    assert _row(owner, comment_id)["retryAfter"]  # every failure temporary: it waits (unchanged)

    graph.fail["/likes"] = _timeout()
    later = datetime.now(UTC) + timedelta(hours=1)
    studio._retry_pending_replies(later, limit=500)
    row = _row(owner, comment_id)
    assert row["actions"] == [] and row["skipActions"] == ["like"] and row["processing"] is False
    assert row["retryAfter"] and row["attempts"] == 2  # before the fix: "" (the DM was lost)

    graph.fail.clear()
    studio._retry_pending_replies(later + timedelta(hours=5), limit=500)
    row = _row(owner, comment_id)
    assert row["actions"] == ["dm"] and row["retryAfter"] == "" and row["skipActions"] == ["like"]
    sent = _sent(graph)
    assert sent.count(f"{meta_page}/messages") == 3  # refused twice, then it landed
    assert sent.count(f"{comment_id}/likes") == 2  # the timed-out like is never sent a third time


@pytest.mark.parametrize("dm, public, like, retryable", [
    (_temporary, _timeout, None, True),  # 136
    (_timeout, _temporary, None, True),  # 136
    (_temporary, _timeout, _timeout, True),  # 136
    (_temporary, _temporary, None, True),  # every failure temporary (unchanged)
    (_timeout, _timeout, None, False),  # timeouts alone stay closed (unchanged, bug hunt b23)
    (_temporary, _refused, None, False),  # a permanent refusal is never retried (unchanged)
    (_temporary, _timeout, _refused, False),  # not even beside a timeout (unchanged)
    (None, None, None, False),  # nothing failed
])
def test_which_failures_leave_a_reply_retryable(actors, graph, dm, public, like, retryable):
    meta_page = _meta_page_id()
    for suffix, error in (("/messages", dm), ("/comments", public), ("/likes", like)):
        if error is not None:
            graph.fail[suffix] = error()
    rule = {"dmEnabled": True, "dmText": "DM", "publicReply": "Thanks", "likeComment": like is not None}
    outcome = studio._execute_rule_actions({"metaPageId": meta_page, "platform": "fb"}, rule, "fb", f"{meta_page}_3")
    assert outcome[2] is retryable
    timed = [kind for kind, error in (("dm", dm), ("public", public), ("like", like)) if error is _timeout]
    assert list(outcome.timed_out) == timed  # what goes into skipActions: never resent


# ---------------------------------------------------------------------------
# 137: an unchanged caption the server cleaned is not a change of a partly published post
# ---------------------------------------------------------------------------


def _composer_body(page_ids: list[str], caption: str) -> dict:
    """What the composer sends (15f socialComposerBody): the textarea text as typed, with every field."""
    return {"pageIds": page_ids, "caption": caption, "status": "draft", "scheduledAt": "", "autoReplyRuleId": "", "media": []}


def _publish_partly(cookies: dict, graph, post_id: str, live_page: str, failing: str, failing_meta: str) -> None:
    """Publish now: the first page goes live, the second fails for a moment; the post is 'failed'."""
    graph.fail[f"{failing_meta}/feed"] = _temporary()
    failed = client.post(f"{API}/posts/{post_id}/publish", cookies=cookies)
    assert failed.status_code == 200, failed.text
    body = failed.json()
    assert body["status"] == "failed"
    assert {r["pageId"]: bool(r.get("metaPostId")) for r in body["results"]} == {live_page: True, failing: False}


def test_publishing_again_from_the_open_composer_is_not_refused_for_a_caption_the_server_cleaned(actors, graph):
    """Before: the typed caption was compared with the stored, cleaned one ('Big sale 3'), so the unchanged
    post was refused with 409 'its text and photos cannot be changed here'."""
    cookies = actors["a"]["cookies"]
    live_meta, failing_meta = _meta_page_id(), _meta_page_id()
    live, failing = _link(actors, "a", live_meta)["id"], _link(actors, "a", failing_meta)["id"]
    body = _composer_body([live, failing], " Big sale <3 \n")  # a keyboard's spaces, a '<', a trailing newline
    created = client.post(f"{API}/posts", json=body, cookies=cookies)
    assert created.status_code == 200, created.text
    post = created.json()
    assert post["caption"] == "Big sale 3"  # stored cleaned
    _publish_partly(cookies, graph, post["id"], live, failing, failing_meta)

    # "Publish now" again in the same composer: it saves the same body, as typed, first.
    again = client.patch(f"{API}/posts/{post['id']}", json=body, cookies=cookies)
    assert again.status_code == 200, again.text  # before the fix: 409
    assert again.json()["caption"] == "Big sale 3"
    # A real change still diverges the live post; so does a caption _clean_post refuses (409 still first).
    for caption in ("Big sale 4", "x" * (studio.MAX_CAPTION_CHARS + 1)):
        refused = client.patch(f"{API}/posts/{post['id']}", json={**body, "caption": caption}, cookies=cookies)
        assert refused.status_code == 409 and "already published" in refused.json()["detail"], refused.text

    graph.fail.clear()
    retried = client.post(f"{API}/posts/{post['id']}/publish", cookies=cookies)
    assert retried.status_code == 200, retried.text
    assert retried.json()["status"] == "published" and all(r.get("metaPostId") for r in retried.json()["results"])
    assert _sent(graph).count(f"{live_meta}/feed") == 1  # the live page is never published twice


def test_a_create_retried_with_its_operation_id_is_not_refused_for_a_caption_the_server_cleaned(actors, graph):
    """The same check runs when a create is retried with its operationId (its first answer was lost)."""
    cookies = actors["a"]["cookies"]
    live_meta, failing_meta = _meta_page_id(), _meta_page_id()
    live, failing = _link(actors, "a", live_meta)["id"], _link(actors, "a", failing_meta)["id"]
    body = {**_composer_body([live, failing], "Big sale\n"), "operationId": f"spost-r5-{TAG}-retry"}
    created = client.post(f"{API}/posts", json=body, cookies=cookies)
    assert created.status_code == 200, created.text
    post = created.json()
    _publish_partly(cookies, graph, post["id"], live, failing, failing_meta)

    again = client.post(f"{API}/posts", json=body, cookies=cookies)
    assert again.status_code == 200, again.text  # before the fix: 409
    assert again.json()["id"] == post["id"] and again.json()["caption"] == "Big sale"
