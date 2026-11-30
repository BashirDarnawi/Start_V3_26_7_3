"""Bug hunt (server-studio-35): Social Studio publish retries and the scheduler after Connect.

1. A retry's durable writes must carry every page that is already live on Meta, still ticked or
   not. Only unticked live pages travelled with them, so a retry that published a page earlier in
   ``pageIds`` stored a list without a live page further down. A kill or an error before the final
   write kept that list, and the next "Publish now" posted the same post to that page again.
2. "Connect with Facebook" on a server booted without a Meta key must start the Social Studio
   scheduler too (due posts, reply retries, stuck claims, page checks), not only the Meta Ads
   worker, and the hook must still start no scheduler where the app never asked for one.

Every Meta call is faked (the publish helper or the worker loop is replaced); nothing reaches the
network and no real scheduler loop runs.
"""

import secrets
import threading
from datetime import datetime, timedelta, timezone

import pytest
from sqlalchemy import text

import server.meta_ads as meta_ads
import server.systems.ads_studio.social_studio as studio
from server.db import db_conn, init_db, json_dumps, json_loads, now_ms
from server.test_meta_connection import _store, env  # noqa: F401  (env is a fixture)
from server.test_social_studio import (  # noqa: F401  (graph/_fresh are fixtures)
    API,
    _fresh,
    _insert_user,
    _link,
    _login,
    _post,
    _subscribe,
    client,
    graph,
)

TAG = secrets.token_hex(3)


@pytest.fixture(scope="module")
def actors():  # the shape test_social_studio's autouse _fresh fixture expects
    init_db()
    out = {}
    admin_email = f"bh-pubsched-admin-{TAG}@tests.albayanhub.com"
    out["admin"] = {"id": _insert_user("BH Admin", admin_email, "Admin"), "cookies": _login(admin_email)}
    email = f"bh-pubsched-a-{TAG}@tests.albayanhub.com"
    uid = _insert_user("BH a", email, "Employee")
    _subscribe(uid)
    out["a"] = {"id": uid, "cookies": _login(email)}
    return out


class _Killed(BaseException):
    """The process dying mid-call (a redeploy, an OOM kill): no ``except Exception`` in the publish
    path catches it, so the post stays claimed and the stored row is all that is left."""


def _pages(actors, count):
    return [_link(actors, "a", f"6{n}{secrets.randbelow(10**11):011d}") for n in range(1, count + 1)]


def _stored(post_id):
    with db_conn() as conn:
        row = conn.execute(text("SELECT data_json FROM entities WHERE id=:id"), {"id": post_id}).mappings().first()
    return json_loads(row["data_json"]) or {}


def _live(results):
    return {r["pageId"]: r["metaPostId"] for r in results if isinstance(r, dict) and r.get("metaPostId")}


def _first_attempt_lands_only_on(monkeypatch, cookies, pages, post_id, live_page):
    """Attempt 1: Meta takes the post on ``live_page`` only and refuses the rest (temporary)."""
    meta_to_row = {str(p["metaPageId"]): str(p["id"]) for p in pages}

    def only_one_page(client_, page_data, post_id_, data):
        row_id = meta_to_row[str(page_data.get("metaPageId"))]
        if row_id == live_page["id"]:
            return f"fbpost_live_{row_id}"
        raise meta_ads.MetaAdsError("temporary", "Meta is temporarily unavailable.", retryable=True)

    monkeypatch.setattr(studio, "_publish_to_page", only_one_page)
    first = client.post(f"{API}/posts/{post_id}/publish", cookies=cookies).json()
    assert first["status"] == "failed", first
    assert _live(first["results"]) == {live_page["id"]: f"fbpost_live_{live_page['id']}"}, first["results"]
    return meta_to_row


def _retry_posting_to(monkeypatch, cookies, post_id, meta_to_row):
    """One more "Publish now" over HTTP; returns (pages Meta was asked to post to, the saved post)."""
    posted = []

    def record(client_, page_data, post_id_, data):
        row_id = meta_to_row[str(page_data.get("metaPageId"))]
        posted.append(row_id)
        return f"fbpost_again_{row_id}"

    monkeypatch.setattr(studio, "_publish_to_page", record)
    saved = client.post(f"{API}/posts/{post_id}/publish", cookies=cookies).json()
    return posted, saved


# ---------------------------------------------------------------- 1. every live page travels


def test_a_kill_mid_retry_keeps_a_live_page_later_in_the_list(actors, graph, monkeypatch):
    """Before: the retry's durable write stored only the page it had just posted, so a kill dropped the
    still-ticked live page further down and the next "Publish now" posted that page a second time."""
    cookies, owner = actors["a"]["cookies"], actors["a"]["id"]
    p1, p2, p3 = _pages(actors, 3)
    post = _post(cookies, [p1["id"], p2["id"], p3["id"]], caption="Every live page travels").json()
    meta_to_row = _first_attempt_lands_only_on(monkeypatch, cookies, [p1, p2, p3], post["id"], p2)
    live_p2 = f"fbpost_live_{p2['id']}"

    seen = {}

    def first_lands_then_killed(client_, page_data, post_id_, data):
        row_id = meta_to_row[str(page_data.get("metaPageId"))]
        if row_id == p1["id"]:
            return "fbpost_retry_p1"
        seen["results"] = _stored(post_id_).get("results") or []  # what a kill right now leaves behind
        raise _Killed()

    monkeypatch.setattr(studio, "_publish_to_page", first_lands_then_killed)
    entity = studio._ctx()["get_entity"](studio.POSTS_TYPE, post["id"])
    assert studio._claim_post(studio._ctx(), entity, owner)  # what "Publish now" does before publishing
    with pytest.raises(_Killed):
        studio.publish_post(post["id"], actor_id=owner)
    assert _live(seen["results"]) == {p1["id"]: "fbpost_retry_p1", p2["id"]: live_p2}, seen["results"]

    # About 15 minutes later the stuck-claim pass releases the post with what is stored.
    assert studio._recover_stuck_publishing(datetime.now(timezone.utc) + timedelta(minutes=16)) == 1
    released = _stored(post["id"])
    assert released["status"] == "failed", released
    assert _live(released["results"]) == {p1["id"]: "fbpost_retry_p1", p2["id"]: live_p2}, released["results"]

    posted, saved = _retry_posting_to(monkeypatch, cookies, post["id"], meta_to_row)
    assert posted == [p3["id"]], posted  # page 2 never receives the post a second time
    assert saved["status"] == "published", saved
    assert _live(saved["results"]) == {
        p1["id"]: "fbpost_retry_p1", p2["id"]: live_p2, p3["id"]: f"fbpost_again_{p3['id']}",
    }, saved["results"]
    assert len(saved["results"]) == 3 and not any(r.get("removed") for r in saved["results"]), saved["results"]


def test_an_error_mid_retry_keeps_a_live_page_later_in_the_list(actors, graph, monkeypatch):
    """Before: an error escaping the publish loop (a database blip reading the next page) made the crash
    write store only the pages reached so far, so the live page further down lost its Meta id and the
    next "Publish now" posted it again."""
    cookies = actors["a"]["cookies"]
    p1, p2, p3 = _pages(actors, 3)
    post = _post(cookies, [p1["id"], p3["id"], p2["id"]], caption="A blip mid-retry").json()
    meta_to_row = _first_attempt_lands_only_on(monkeypatch, cookies, [p1, p2, p3], post["id"], p2)
    live_p2 = f"fbpost_live_{p2['id']}"

    monkeypatch.setattr(studio, "_publish_to_page", lambda client_, page_data, post_id_, data: (
        "fbpost_retry_p1" if meta_to_row[str(page_data.get("metaPageId"))] == p1["id"] else "fbpost_unexpected"))
    real_get = studio._ctx()["get_entity"]
    blips = []

    def get_entity(entity_type, entity_id, *args, **kwargs):
        if entity_type == studio.PAGES_TYPE and entity_id == p3["id"] and not blips:
            blips.append(entity_id)
            raise RuntimeError("database blip")
        return real_get(entity_type, entity_id, *args, **kwargs)

    monkeypatch.setitem(studio._CTX, "get_entity", get_entity)
    with pytest.raises(RuntimeError):
        client.post(f"{API}/posts/{post['id']}/publish", cookies=cookies)
    monkeypatch.setitem(studio._CTX, "get_entity", real_get)
    assert blips == [p3["id"]]
    interrupted = _stored(post["id"])
    assert interrupted["status"] == "failed", interrupted
    assert _live(interrupted["results"]) == {p1["id"]: "fbpost_retry_p1", p2["id"]: live_p2}, interrupted["results"]

    posted, saved = _retry_posting_to(monkeypatch, cookies, post["id"], meta_to_row)
    assert posted == [p3["id"]], posted  # page 2 never receives the post a second time
    assert saved["status"] == "published", saved
    assert _live(saved["results"])[p2["id"]] == live_p2, saved["results"]


def test_an_unticked_and_a_still_ticked_live_page_both_travel_with_every_durable_write(actors, graph, monkeypatch):
    """Before: only the unticked live page was in the durable write of the first page a retry posted."""
    cookies = actors["a"]["cookies"]
    p1, p2, p3, p4 = _pages(actors, 4)
    post = _post(cookies, [p2["id"], p1["id"], p3["id"]], caption="Both kinds").json()
    meta_to_row = {str(p["metaPageId"]): str(p["id"]) for p in (p1, p2, p3, p4)}

    def two_live(client_, page_data, post_id_, data):
        row_id = meta_to_row[str(page_data.get("metaPageId"))]
        if row_id in (p1["id"], p2["id"]):
            return f"fbpost_live_{row_id}"
        raise meta_ads.MetaAdsError("temporary", "Meta is temporarily unavailable.", retryable=True)

    monkeypatch.setattr(studio, "_publish_to_page", two_live)
    first = client.post(f"{API}/posts/{post['id']}/publish", cookies=cookies).json()
    assert _live(first["results"]) == {p1["id"]: f"fbpost_live_{p1['id']}", p2["id"]: f"fbpost_live_{p2['id']}"}
    # Untick page 2 (live), keep page 1 (live) ticked but after a new page 4.
    edited = client.patch(f"{API}/posts/{post['id']}", json={"pageIds": [p4["id"], p1["id"], p3["id"]]}, cookies=cookies)
    assert edited.status_code == 200, edited.text

    writes = []
    real_patch = studio._ctx()["patch_entity"]

    def patch_entity(entity_type, entity_id, updates, *args, **kwargs):
        if entity_type == studio.POSTS_TYPE and "results" in updates and "status" not in updates:
            writes.append([dict(r) for r in updates["results"]])  # a per-page durable write
        return real_patch(entity_type, entity_id, updates, *args, **kwargs)

    monkeypatch.setitem(studio._CTX, "patch_entity", patch_entity)
    posted, saved = _retry_posting_to(monkeypatch, cookies, post["id"], meta_to_row)
    assert posted == [p4["id"], p3["id"]], posted
    assert writes, "each page Meta accepts is written at once"
    for stored in writes:
        kept = {r["pageId"]: r for r in stored}
        assert p1["id"] in kept, f"the still-ticked live page is missing from a durable write: {stored}"
        assert kept[p1["id"]]["metaPostId"] == f"fbpost_live_{p1['id']}" and kept[p1["id"]]["removed"] is False, stored
        assert p2["id"] in kept, f"the unticked live page is missing from a durable write: {stored}"
        assert kept[p2["id"]]["metaPostId"] == f"fbpost_live_{p2['id']}" and kept[p2["id"]]["removed"] is True, stored
    final = {r["pageId"]: r for r in saved["results"]}
    assert len(saved["results"]) == 4, saved["results"]  # each page once
    assert final[p2["id"]]["removed"] is True and final[p1["id"]]["removed"] is False
    assert final[p4["id"]]["metaPostId"] == f"fbpost_again_{p4['id']}"
    assert final[p3["id"]]["metaPostId"] == f"fbpost_again_{p3['id']}"


def test_an_old_failed_post_row_keeps_its_live_page_through_a_retry(actors, graph, monkeypatch):
    """Before: a failed post stored by an older build (results without ``removed`` or ``errorClass``)
    lost its live page from the retry's durable write when that page came later in ``pageIds``."""
    cookies, owner = actors["a"]["cookies"], actors["a"]["id"]
    p1, p2, p3 = _pages(actors, 3)
    post_id, stamp = f"spost_legacy_{secrets.token_hex(8)}", now_ms()
    legacy = {  # raw, as an older build stored it: no removed flags, no error classes, no attempts
        "id": post_id, "ownerId": owner, "pageIds": [p1["id"], p3["id"], p2["id"]], "caption": "Old row",
        "media": [], "status": "failed", "lastError": "Meta is temporarily unavailable.", "publishedAt": "",
        "results": [
            {"pageId": p1["id"], "metaPostId": "", "error": "Meta is temporarily unavailable."},
            {"pageId": p3["id"], "metaPostId": "", "error": "Meta is temporarily unavailable."},
            {"pageId": p2["id"], "metaPostId": "fbpost_legacy_p2", "error": ""},
        ],
    }
    with db_conn() as conn:
        conn.execute(text(
            "INSERT INTO entities (type,id,data_json,deleted,created_at,created_by,last_modified) "
            "VALUES (:type,:id,:d,false,:t,:o,:t)"
        ), {"type": studio.POSTS_TYPE, "id": post_id, "d": json_dumps(legacy), "t": stamp, "o": owner})
    meta_to_row = {str(p["metaPageId"]): str(p["id"]) for p in (p1, p2, p3)}
    posted, seen = [], {}

    def record(client_, page_data, post_id_, data):
        row_id = meta_to_row[str(page_data.get("metaPageId"))]
        if row_id == p3["id"]:
            seen["results"] = _stored(post_id_).get("results") or []  # what a kill right now leaves behind
        posted.append(row_id)
        return f"fbpost_again_{row_id}"

    monkeypatch.setattr(studio, "_publish_to_page", record)
    saved = client.post(f"{API}/posts/{post_id}/publish", cookies=cookies).json()
    assert posted == [p1["id"], p3["id"]], posted  # the live page is never posted again
    assert _live(seen["results"]).get(p2["id"]) == "fbpost_legacy_p2", seen["results"]
    assert saved["status"] == "published", saved
    assert _live(saved["results"]) == {
        p1["id"]: f"fbpost_again_{p1['id']}", p2["id"]: "fbpost_legacy_p2", p3["id"]: f"fbpost_again_{p3['id']}",
    }, saved["results"]


# ---------------------------------------------------------------- 2. the scheduler after Connect


def _quiet_loop(stop, *_args):
    stop.wait(5)  # stands in for the real loop: no scheduler tick touches the shared test database


@pytest.fixture()
def no_scheduler_left(monkeypatch):
    """Each test here ends with no Social Studio thread running and nothing remembered for a later Connect."""
    monkeypatch.setattr(studio, "_worker_loop", _quiet_loop)
    studio.stop_social_studio_worker()
    yield
    studio.stop_social_studio_worker()
    assert not (studio._WORKER_THREAD and studio._WORKER_THREAD.is_alive())


def test_first_connect_starts_the_social_studio_scheduler_when_no_hosting_key_existed(env, no_scheduler_left):
    """Before: Connect on a server booted without a Meta key started only the Meta Ads worker, so due
    scheduled posts, reply retries and the stuck-claim pass never ran until the next restart."""
    env.setenv("ALBAYAN_META_ACCESS_TOKEN", "")
    studio.start_social_studio_worker()  # the boot call: no key yet, so nothing starts
    assert not (studio._WORKER_THREAD and studio._WORKER_THREAD.is_alive())

    _store()
    assert meta_ads.load_meta_ads_config().configured
    meta_ads.meta_connection_changed()
    worker = studio._WORKER_THREAD
    try:
        assert worker is not None and worker.is_alive() and worker.name == "albayan-social-studio"
        assert threading.current_thread() is not worker
        meta_ads.meta_connection_changed()  # an account change later: the same thread, never a second one
        assert studio._WORKER_THREAD is worker
    finally:
        studio.stop_social_studio_worker()
    assert not worker.is_alive()


def test_a_connection_change_starts_no_scheduler_where_the_app_never_asked_for_one(env, no_scheduler_left):
    """The hook also runs in tests and scripts that never started the app, and after shutdown began:
    neither may leave a scheduler thread polling the database."""
    _store()
    meta_ads.meta_connection_changed()  # the app's startup never ran here (stopped above)
    assert not (studio._WORKER_THREAD and studio._WORKER_THREAD.is_alive())

    env.setenv("ALBAYAN_META_ACCESS_TOKEN", "")
    studio.start_social_studio_worker()  # boot without a key...
    studio.stop_social_studio_worker()   # ...then shutdown begins before anyone connects
    meta_ads.meta_connection_changed()
    assert not (studio._WORKER_THREAD and studio._WORKER_THREAD.is_alive())


def test_a_disconnect_or_a_failing_scheduler_start_never_breaks_the_hook(env, no_scheduler_left):
    """Disconnect leaves the server without a key: the hook starts nothing and raises nothing."""
    env.setenv("ALBAYAN_META_ACCESS_TOKEN", "")
    studio.start_social_studio_worker()  # the boot call: no key
    meta_ads.meta_connection_changed()   # e.g. Disconnect: still no key
    assert not (studio._WORKER_THREAD and studio._WORKER_THREAD.is_alive())

    def boom():
        raise RuntimeError("scheduler failed to start")

    env.setattr(studio, "start_social_studio_worker", boom)
    _store()
    meta_ads.meta_connection_changed()  # no exception
