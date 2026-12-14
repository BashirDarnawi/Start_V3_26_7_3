"""Bug hunt round 5: Connect with Facebook (server/meta_connection_routes.py).

* #130 Reconnect turned a deliberately empty ad-account selection back into the hosting allowlist.
  _initial_selection kept the previous ticks only when the list was non-empty, so an admin who had
  unticked every account ("Nothing ticked = Albayan reads no account") and pressed Connect again (for
  example to grant a missing permission) found Albayan reading every ALBAYAN_META_AD_ACCOUNT_IDS account
  the new key could see. A stored list, even an empty one, is kept now; the hosting list seeds only a
  first Connect, or a record that never had a selection (a missing field is unknown, not empty).
* #131 One business that refused the system-user list aborted the whole Connect. me/businesses lists
  every business the admin granted, also a client's business where the admin is only an employee, and
  Meta refuses that business's system_users edge (it needs a business admin). The refusal ended the
  loop, so Connect failed with meta_error on every try although the office's own business had a valid
  system user. A refused business is skipped now; its refusal is reported only when no business gave a
  candidate. A Meta that cannot be reached, or that says "try again" (a limit, a passing fault, a reply that
  is not Meta's JSON), still stops Connect, as before: that business may hold the system user.

Nothing here reaches the network: every Graph call is answered by an httpx MockTransport fake, as in
server/test_meta_connection.py (the setup below is copied from there).
Run: python -m pytest server/test_bug_hunt_r5_meta_connection_routes.py -q
"""

import base64
import json
import os
import secrets
import sys
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

sys.path.insert(0, str(Path(__file__).parent.parent))
os.environ.setdefault("DATABASE_URL", "sqlite+pysqlite:///:memory:")
os.environ.setdefault("ALBAYAN_META_BACKGROUND_SYNC", "false")

import httpx
import pytest
from fastapi.testclient import TestClient
from sqlalchemy import text

import server.meta_ads as meta_ads
import server.meta_connection as mc
import server.meta_connection_routes as routes
import server.meta_token_health as token_health
from server.db import db_conn, init_db
from server.main import app
from server.rate_limiter import reset_rate_limit
from server.test_meta_ads import _insert_user, _login

TAG = secrets.token_hex(4)
client = TestClient(app, headers={"Origin": "http://testserver"})
PASSWORD = "BugHuntR5ConnectPassword123!"
ENV_TOKEN = f"EAAGenvtoken{TAG}hostingkey"
USER_TOKEN = f"EAAGusertoken{TAG}mustneverleak"
NEW_TOKEN = f"EAAGnewsystoken{TAG}mustneverleak"
AUTH_CODE = f"AQauthcode{TAG}mustneverleak"
APP_SECRET = f"appsecret{TAG}mustneverleak"
APP_ID = "123456789012345"
CONFIG_ID = "987654321"
BASE_URL = "https://albayan.test"
FLOW_SECRETS = (USER_TOKEN, NEW_TOKEN, AUTH_CODE, APP_SECRET)
ALL_SCOPES = list(routes.wanted_scopes())
META_WORDS = "MetaSaysOnlyAdminsMayList"  # Meta's own error text: never shown, stored or logged


def _new_key() -> str:
    return base64.urlsafe_b64encode(secrets.token_bytes(32)).decode("ascii").rstrip("=")


def _wipe_rows():
    init_db()
    with db_conn() as conn:
        conn.execute(text("DELETE FROM entities WHERE type='metaHealthState' AND id LIKE 'metaConnect%'"))
    mc.invalidate()


def _debug(token_type, scopes, app=APP_ID, valid=True):
    return {"data": {"is_valid": valid, "app_id": app, "type": token_type, "scopes": list(scopes),
                     "expires_at": 0 if token_type == "SYSTEM_USER" else 1999999999, "application": "Albayan"}}


def _refused(code, status=400):
    """Meta's answer to a system_users request the admin may not make (error 200: Permissions error)."""
    return status, {"error": {"code": code, "type": "OAuthException", "is_transient": False,
                              "message": f"{META_WORDS} {USER_TOKEN}"}}


@pytest.fixture()
def env(monkeypatch):
    monkeypatch.setenv("ALBAYAN_META_ACCESS_TOKEN", ENV_TOKEN)
    monkeypatch.setenv("ALBAYAN_META_APP_SECRET", APP_SECRET)
    monkeypatch.setenv("ALBAYAN_META_APP_ID", APP_ID)
    monkeypatch.setenv("ALBAYAN_META_CONNECTION_KEY", _new_key())
    monkeypatch.setenv("ALBAYAN_META_AD_ACCOUNT_IDS", "111,222")  # the hosting allowlist
    monkeypatch.setenv("ALBAYAN_META_BACKGROUND_SYNC", "false")
    _wipe_rows()
    with meta_ads._PAGE_TOKEN_LOCK:
        meta_ads._PAGE_TOKEN_CACHE.clear()
    yield monkeypatch
    _wipe_rows()
    with meta_ads._PAGE_TOKEN_LOCK:
        meta_ads._PAGE_TOKEN_CACHE.clear()
    meta_ads._META_FUNDS_CACHE.clear()


@pytest.fixture()
def graph(env):
    env.setenv("ALBAYAN_PUBLIC_BASE_URL", BASE_URL)
    env.setenv("ALBAYAN_META_LOGIN_CONFIG_ID", CONFIG_ID)
    env.delenv("ALBAYAN_META_GRAPH_API_VERSION", raising=False)
    env.setattr(token_health, "_LAST_CHECK", {"fingerprint": "", "at": 0.0})
    fake = {
        "requests": [],
        "exchange": (200, {"access_token": USER_TOKEN, "token_type": "bearer", "expires_in": 3600}),
        "user_debug": _debug("USER", ALL_SCOPES),
        "new_debug": _debug("SYSTEM_USER", ALL_SCOPES),
        "businesses": [{"id": "5001", "name": "Office business"}],
        "system_users": {"5001": [{"id": "7001", "name": "Office robot", "role": "ADMIN"}]},
        # business id -> (status, payload) Meta answers its system_users edge with, or "unreachable"
        "refuse": {},
        "generate": (200, {"access_token": NEW_TOKEN}),
        "adaccounts": [{"account_id": "222", "name": "Shop Env"}, {"account_id": "333", "name": "Shop A"},
                       {"account_id": "444", "name": "Shop B"}],
        "pages": [{"id": "9001"}],
        "revoke": (200, {"success": True}),
    }

    def handler(request):
        fake["requests"].append(request)
        path = request.url.path.split("/", 2)[-1]  # drop "/v25.0/"
        query = dict(request.url.params)
        if path == "oauth/access_token":
            return httpx.Response(fake["exchange"][0], json=fake["exchange"][1])
        if path == "debug_token":
            body = fake["user_debug"] if query.get("input_token") == USER_TOKEN else fake["new_debug"]
            return httpx.Response(200, json=body)
        if path == "oauth/revoke":
            return httpx.Response(fake["revoke"][0], json=fake["revoke"][1])
        if path == "me/businesses":
            return httpx.Response(200, json={"data": fake["businesses"]})
        if path.endswith("/system_users"):
            business = path.split("/")[0]
            refusal = fake["refuse"].get(business)
            if refusal == "unreachable":
                raise httpx.ConnectError("no route to Meta", request=request)
            if refusal and isinstance(refusal[1], str):  # a reply that is not Meta's JSON (an HTML page)
                return httpx.Response(refusal[0], text=refusal[1])
            if refusal:
                return httpx.Response(refusal[0], json=refusal[1])
            return httpx.Response(200, json={"data": fake["system_users"].get(business, [])})
        if path.endswith("/applications"):
            return httpx.Response(400, json={"error": {"code": 100, "message": "already installed"}})
        if path.endswith("/access_tokens"):
            return httpx.Response(fake["generate"][0], json=fake["generate"][1])
        if path == "me/adaccounts":
            return httpx.Response(200, json={"data": fake["adaccounts"]})
        if path == "me/accounts":
            return httpx.Response(200, json={"data": fake["pages"]})
        return httpx.Response(404, json={"error": {"code": 803, "message": "unknown"}})

    real_client_class = httpx.Client
    transport = httpx.MockTransport(handler)
    env.setattr(routes.httpx, "Client", lambda **kwargs: real_client_class(transport=transport, **kwargs))
    yield fake


@pytest.fixture(scope="module")
def admins():
    init_db()
    one = f"bughunt-r5-conn-{TAG}@tests.albayanhub.com"
    one_id = _insert_user("Bug Hunt R5 Admin", one, PASSWORD, "Admin", {})
    try:
        yield {"one": _login(one, PASSWORD), "one_id": one_id}
    finally:
        with db_conn() as conn:
            conn.execute(text("DELETE FROM sessions WHERE user_id=:a"), {"a": one_id})
            conn.execute(text("DELETE FROM audit_logs WHERE user_id=:a"), {"a": one_id})
            conn.execute(text("DELETE FROM users WHERE id=:a"), {"a": one_id})


@pytest.fixture(autouse=True)
def _fresh_connect_limits(request):
    if "admins" not in request.fixturenames:
        yield
        return
    people = request.getfixturevalue("admins")
    for name in ("settings", "start", "callback", "finish", "accounts", "refresh", "disconnect"):
        reset_rate_limit(f"meta-connection-{name}:{people['one_id']}")
    with db_conn() as conn:  # each test reads only its own Connect audit rows
        conn.execute(text("DELETE FROM audit_logs WHERE user_id=:a AND action LIKE 'meta_connection.%'"),
                     {"a": people["one_id"]})
    yield


def _start(cookies):
    response = client.post("/api/meta-ads/connection/start", cookies=cookies)
    assert response.status_code == 200, response.text
    return parse_qs(urlsplit(response.json()["authorizeUrl"]).query)["state"][0]


def _connect(cookies):
    """Connect with Facebook end to end: /start, then Facebook's redirect to /callback."""
    state = _start(cookies)
    response = client.get(f"/api/meta-ads/connection/callback?state={state}&code={AUTH_CODE}",
                          cookies=cookies, follow_redirects=False)
    assert response.status_code == 303 and response.headers["location"] == "/api/meta-ads/connection/done"
    return mc.load_record(mc.RESULT_ID)


def _selected():
    return mc.load_record(mc.CONNECTION_ID)["selectedAccountIds"]


def _connect_audits(admin_id) -> list[dict]:
    """The metadata of the admin's "meta_connection.connect" audit rows, oldest first."""
    with db_conn() as conn:
        rows = conn.execute(
            text("SELECT metadata_json FROM audit_logs WHERE user_id=:u AND action='meta_connection.connect' ORDER BY ts"),
            {"u": admin_id},
        ).scalars().all()
    return [json.loads(row or "{}") for row in rows]


def _system_user_reads(graph) -> list[str]:
    return [r.url.path.split("/", 2)[-1] for r in graph["requests"] if r.url.path.endswith("/system_users")]


# --------------------------------------------------------------------------- #130 empty selection kept


def test_reconnect_keeps_a_deliberately_empty_ad_account_selection(graph, admins):
    """Before: the Reconnect saved selectedAccountIds ["222"] (the hosting allowlist the new key can see), so
    Albayan read and drafted ads again from an account the admin had switched off; the audit said only 1."""
    assert _connect(admins["one"])["code"] == "connected"  # the first Connect: no record yet
    assert _selected() == ["222"]  # the hosting allowlist seeds it, as before
    empty = client.post("/api/meta-ads/connection/accounts", json={"accountIds": []}, cookies=admins["one"])
    assert empty.status_code == 200 and empty.json()["accounts"]["selected"] == []  # "Nothing ticked"

    assert _connect(admins["one"])["code"] == "connected"  # Reconnect, e.g. to allow a missing permission
    assert _selected() == [], _selected()
    config = meta_ads.load_meta_ads_config()
    assert config.access_token == NEW_TOKEN
    assert config.allowed_account_ids == () and config.allowlist_required is True  # still NO account
    status = client.get("/api/meta-ads/connection", cookies=admins["one"]).json()
    assert status["accounts"]["selected"] == []
    assert [audit["selectedAccounts"] for audit in _connect_audits(admins["one_id"])] == [1, 0]

    # Unchanged: earlier ticks are kept where the new key sees them, never swapped for the hosting list ...
    assert client.post("/api/meta-ads/connection/accounts", json={"accountIds": ["444", "333"]},
                       cookies=admins["one"]).status_code == 200
    graph["adaccounts"] = [{"account_id": "222", "name": "Shop Env"}, {"account_id": "444", "name": "Shop B"}]
    assert _connect(admins["one"])["code"] == "connected"
    assert _selected() == ["444"]
    # ... and a record that never had a selection (missing = unknown, not empty) still takes the hosting list.
    assert mc.update_record(mc.CONNECTION_ID, lambda d: {k: v for k, v in d.items() if k != "selectedAccountIds"})
    assert _connect(admins["one"])["code"] == "connected"
    assert _selected() == ["222"]


# --------------------------------------------------------------------------- #131 one refusing business


def test_a_business_that_refuses_its_system_users_no_longer_blocks_connect(graph, admins):
    """Before: the client's business (listed first, the admin only an employee there) answered error 200, the
    loop ended and Connect saved meta_error (Meta code 200) on every try; the office's business was never asked."""
    graph["businesses"] = [{"id": "5009", "name": "Client business"}, {"id": "5001", "name": "Office business"}]
    graph["refuse"]["5009"] = _refused(200)

    result = _connect(admins["one"])
    assert result["code"] == "connected" and result["ok"] is True, result
    assert _system_user_reads(graph) == ["5009/system_users", "5001/system_users"]
    record = mc.load_record(mc.CONNECTION_ID)
    assert record["businessId"] == "5001" and record["systemUserId"] == "7001"
    assert record["businessName"] == "Office business" and record["systemUserName"] == "Office robot"
    assert meta_ads.load_meta_ads_config().access_token == NEW_TOKEN
    page = client.get("/api/meta-ads/connection/done", cookies=admins["one"])
    status = client.get("/api/meta-ads/connection", cookies=admins["one"])
    assert "Facebook is connected" in page.text and status.json()["lastResult"]["code"] == "connected"
    for blob in (page.text, status.text, json.dumps(mc.load_record(mc.RESULT_ID))):
        assert META_WORDS not in blob
        for secret in FLOW_SECRETS:
            assert secret not in blob

    # Unchanged: with no candidate anywhere, the first refusal is the answer (a system user may exist where
    # Meta refused, so never "no system user"); the stored connection stays as it was.
    graph["businesses"] = [{"id": "5009", "name": "Client business"}, {"id": "5003", "name": "Disabled business"},
                           {"id": "5004", "name": "Empty business"}]
    graph["refuse"]["5003"] = _refused(10, status=403)
    graph["requests"].clear()
    result = _connect(admins["one"])
    assert result["code"] == "meta_error" and result["metaCode"] == "200", result
    assert _system_user_reads(graph) == ["5009/system_users", "5003/system_users", "5004/system_users"]
    assert not any(r.url.path.endswith("/access_tokens") for r in graph["requests"])
    assert mc.load_record(mc.CONNECTION_ID)["systemUserId"] == "7001"
    assert META_WORDS not in client.get("/api/meta-ads/connection", cookies=admins["one"]).text

    # Unchanged: Meta not reachable for one business stops Connect (a retry helps). The list would lack that
    # business, so its lone other candidate must not be connected without a choice.
    graph["businesses"] = [{"id": "5009", "name": "Client business"}, {"id": "5002", "name": "Second business"}]
    graph["refuse"] = {"5009": "unreachable"}
    graph["system_users"]["5002"] = [{"id": "7002", "name": "Second robot", "role": "ADMIN"}]
    graph["requests"].clear()
    result = _connect(admins["one"])
    assert result["code"] == "meta_error" and "metaCode" not in result, result
    assert not any(r.url.path.endswith("/access_tokens") for r in graph["requests"])
    assert mc.load_record(mc.CONNECTION_ID)["systemUserId"] == "7001" and not mc.load_record(mc.CHOICE_ID)


@pytest.mark.parametrize("answer,meta_code", [
    ((500, {"error": {"code": 1, "type": "OAuthException", "message": META_WORDS}}), "1"),  # unknown error
    ((400, {"error": {"code": 17, "type": "OAuthException", "message": META_WORDS}}), "17"),  # user limit
    ((403, {"error": {"code": 80004, "type": "OAuthException", "message": META_WORDS}}), "80004"),  # a limit as 403
    ((400, {"error": {"code": 368, "is_transient": True, "message": META_WORDS}}), "368"),  # Meta's own flag
    ((429, {"error": {"type": "OAuthException", "message": META_WORDS}}), "429"),
    ((503, f"<html>{META_WORDS}: Service Unavailable</html>"), "503"),
    ((200, f"<html>{META_WORDS}</html>"), "200"),  # not Meta's JSON: never read as error 200 (Permissions)
])
def test_meta_saying_try_again_for_one_business_still_stops_connect(graph, admins, answer, meta_code):
    """A limit or a passing fault carries a Meta code too, but it is no refusal: that business may hold the
    system user. Skipping it connected the lone other candidate without a choice (and would revoke the key it
    replaced); Connect stops with meta_error instead, as before the fix, and a retry asks every business again."""
    graph["businesses"] = [{"id": "5009", "name": "Busy business"}, {"id": "5002", "name": "Second business"}]
    graph["system_users"]["5009"] = [{"id": "7009", "name": "Busy robot", "role": "ADMIN"}]
    graph["system_users"]["5002"] = [{"id": "7002", "name": "Second robot", "role": "ADMIN"}]
    graph["refuse"]["5009"] = answer

    result = _connect(admins["one"])
    assert result["code"] == "meta_error" and result["metaCode"] == meta_code, result
    assert _system_user_reads(graph) == ["5009/system_users"]
    assert not any(r.url.path.endswith("/access_tokens") for r in graph["requests"])
    assert not mc.load_record(mc.CONNECTION_ID) and not mc.load_record(mc.CHOICE_ID)
    assert META_WORDS not in client.get("/api/meta-ads/connection", cookies=admins["one"]).text

    del graph["refuse"]["5009"]  # Meta answers again: the retry lists both robots, so the admin chooses
    assert _connect(admins["one"])["code"] == "choose_system_user"
    choice = client.get("/api/meta-ads/connection", cookies=admins["one"]).json()["choice"]
    assert [c["systemUserId"] for c in choice["candidates"]] == ["7009", "7002"]


def test_the_choice_lists_the_businesses_that_answered_and_finish_works(graph, admins):
    """Before: one refusing business between two answering ones ended Connect with meta_error, so the admin
    never got the list of system users to choose from."""
    graph["businesses"] = [{"id": "5001", "name": "Office business"}, {"id": "5009", "name": "Client business"},
                           {"id": "5002", "name": "Second business"}]
    graph["system_users"]["5002"] = [{"id": "7002", "name": "Second robot", "role": "EMPLOYEE"}]
    graph["refuse"]["5009"] = _refused(200, status=403)

    result = _connect(admins["one"])
    assert result["code"] == "choose_system_user", result
    assert not mc.load_record(mc.CONNECTION_ID)
    choice = client.get("/api/meta-ads/connection", cookies=admins["one"]).json()["choice"]
    assert [(c["businessId"], c["systemUserId"]) for c in choice["candidates"]] == [("5001", "7001"), ("5002", "7002")]
    assert USER_TOKEN not in json.dumps(mc.load_record(mc.CHOICE_ID))  # the user key is stored encrypted only

    done = client.post("/api/meta-ads/connection/finish", json={"systemUserId": "7002"}, cookies=admins["one"])
    assert done.status_code == 200, done.text
    assert done.json()["code"] == "connected" and mc.load_record(mc.CONNECTION_ID)["systemUserId"] == "7002"
    assert meta_ads.load_meta_ads_config().access_token == NEW_TOKEN and not mc.load_record(mc.CHOICE_ID)
    for secret in FLOW_SECRETS:
        assert secret not in done.text
