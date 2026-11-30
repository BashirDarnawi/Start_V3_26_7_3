"""Bug hunt, Connect with Facebook (server/meta_connection_routes.py, server/meta_connection.py).

Three verified findings:
  * Reconnect over a stored key Albayan cannot read (another encryption key, a reset app secret, another
    app id) replaced it without a word, although Meta was never asked to cancel that never-expiring key.
  * POST /connection/accounts refused an account the key no longer sees with the code meta_error, so the
    dialog said Meta had not answered (Meta is never asked; retrying cannot help).
  * uvicorn's access log printed the webhook verify token and the signature of a Social Studio media link.

Nothing here reaches the network: every Graph call is answered by an httpx MockTransport fake, as in
server/test_meta_connection.py (the setup below is copied from there).
"""

import base64
import html
import json
import logging
import secrets
from urllib.parse import parse_qs, urlsplit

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
PASSWORD = "BugHuntConnectPassword123!"
ENV_TOKEN = f"EAAGenvtoken{TAG}hostingkey"
STORED_TOKEN = f"EAAGoldstoredtoken{TAG}mustneverleak"
USER_TOKEN = f"EAAGusertoken{TAG}mustneverleak"
NEW_TOKEN = f"EAAGnewsystoken{TAG}mustneverleak"
AUTH_CODE = f"AQauthcode{TAG}mustneverleak"
APP_SECRET = f"appsecret{TAG}mustneverleak"
APP_ID = "123456789012345"
CONFIG_ID = "987654321"
BASE_URL = "https://albayan.test"
FLOW_SECRETS = (USER_TOKEN, NEW_TOKEN, AUTH_CODE, APP_SECRET, STORED_TOKEN)
ALL_SCOPES = list(routes.wanted_scopes())
# The words of the manual step (English on the result page and in /finish, Arabic on the result page).
MANUAL_EN = "Meta was not asked to cancel it"
MANUAL_AR = "فلم يُطلب من ميتا إلغاؤه"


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


@pytest.fixture()
def env(monkeypatch):
    monkeypatch.setenv("ALBAYAN_META_ACCESS_TOKEN", ENV_TOKEN)
    monkeypatch.setenv("ALBAYAN_META_APP_SECRET", APP_SECRET)
    monkeypatch.setenv("ALBAYAN_META_APP_ID", APP_ID)
    monkeypatch.setenv("ALBAYAN_META_CONNECTION_KEY", _new_key())
    monkeypatch.setenv("ALBAYAN_META_AD_ACCOUNT_IDS", "111,222")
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
        "businesses": [{"id": "5001", "name": "Biz One"}],
        "system_users": {"5001": [{"id": "7001", "name": "Robot A", "role": "ADMIN"}]},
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
            return httpx.Response(200, json={"data": fake["system_users"].get(path.split("/")[0], [])})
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
    one, two = (f"bughunt-conn-{n}-{TAG}@tests.albayanhub.com" for n in ("one", "two"))
    one_id = _insert_user("Bug Hunt Admin One", one, PASSWORD, "Admin", {})
    two_id = _insert_user("Bug Hunt Admin Two", two, PASSWORD, "Admin", {})
    try:
        yield {"one": _login(one, PASSWORD), "two": _login(two, PASSWORD), "one_id": one_id, "two_id": two_id}
    finally:
        with db_conn() as conn:
            conn.execute(text("DELETE FROM sessions WHERE user_id IN (:a,:b)"), {"a": one_id, "b": two_id})
            conn.execute(text("DELETE FROM audit_logs WHERE user_id IN (:a,:b)"), {"a": one_id, "b": two_id})
            conn.execute(text("DELETE FROM users WHERE id IN (:a,:b)"), {"a": one_id, "b": two_id})


@pytest.fixture(autouse=True)
def _fresh_connect_limits(request):
    if "admins" not in request.fixturenames:
        yield
        return
    people = request.getfixturevalue("admins")
    for who in (people["one_id"], people["two_id"]):
        for name in ("settings", "start", "callback", "finish", "accounts", "refresh", "disconnect"):
            reset_rate_limit(f"meta-connection-{name}:{who}")
    with db_conn() as conn:  # each test reads only its own Connect audit rows
        conn.execute(text("DELETE FROM audit_logs WHERE user_id IN (:a,:b) AND action LIKE 'meta_connection.%'"),
                     {"a": people["one_id"], "b": people["two_id"]})
    yield


def _store(token=STORED_TOKEN):
    """An earlier connection's record, sealed with the encryption key in force right now."""
    sealed = mc.encrypt_secret(token, mc.CONNECTION_ID)
    assert sealed is not None
    saved = mc.save_record(mc.CONNECTION_ID, {
        **sealed, "appId": APP_ID, "businessName": "Old business", "systemUserName": "Old robot",
        "connectedAt": mc.iso_now(), "scopes": ["ads_read"],
        "availableAccounts": [{"id": "333", "name": "Shop A"}], "selectedAccountIds": ["333"],
    })
    assert saved is not None


def _start(cookies):
    response = client.post("/api/meta-ads/connection/start", cookies=cookies)
    assert response.status_code == 200, response.text
    return parse_qs(urlsplit(response.json()["authorizeUrl"]).query)["state"][0]


def _callback(cookies, **params):
    query = "&".join(f"{k}={v}" for k, v in params.items())
    response = client.get(f"/api/meta-ads/connection/callback?{query}", cookies=cookies, follow_redirects=False)
    assert response.status_code == 303 and response.headers["location"] == "/api/meta-ads/connection/done"


def _connect_audits(admin_id) -> list[dict]:
    """The metadata of the admin's "meta_connection.connect" audit rows, oldest first."""
    with db_conn() as conn:
        rows = conn.execute(
            text("SELECT metadata_json FROM audit_logs WHERE user_id=:u AND action='meta_connection.connect' ORDER BY ts"),
            {"u": admin_id},
        ).scalars().all()
    return [json.loads(row or "{}") for row in rows]


def _revoked_tokens(graph) -> list[str]:
    return [dict(r.url.params).get("revoke_token") for r in graph["requests"] if r.url.path.endswith("oauth/revoke")]


# --------------------------------------------------------------------------- Reconnect over an unreadable key


def test_reconnect_over_an_unreadable_key_tells_the_admin_meta_was_not_asked_to_cancel_it(graph, admins, env, caplog):
    """Before: the result was a plain 'connected', /done said only 'Facebook is connected' and the audit wrote
    previousKeyRevoked null (as with no key at all), while the old never-expiring key stayed valid at Meta."""
    caplog.set_level(logging.DEBUG)
    _store()
    env.setenv("ALBAYAN_META_CONNECTION_KEY", _new_key())  # the encryption key was rotated
    mc.invalidate()
    assert mc.reconnect_needed() is True
    _callback(admins["one"], state=_start(admins["one"]), code=AUTH_CODE)

    result = mc.load_record(mc.RESULT_ID)
    assert result["code"] == "connected" and result["ok"] is True  # the new key is kept and works
    assert meta_ads.load_meta_ads_config().access_token == NEW_TOKEN
    assert _revoked_tokens(graph) == []  # Albayan cannot ask Meta to cancel a key it cannot read
    assert result.get("previousKeyUnreadable") is True, result

    status = client.get("/api/meta-ads/connection", cookies=admins["one"])
    assert status.status_code == 200, status.text
    assert status.json()["lastResult"]["previousKeyUnreadable"] is True
    assert status.json()["lastResult"]["code"] == "connected" and status.json()["reconnectNeeded"] is False

    page = client.get("/api/meta-ads/connection/done", cookies=admins["one"])
    assert "Facebook is connected" in page.text
    assert html.escape(MANUAL_EN) in page.text and "System users" in page.text, page.text
    assert MANUAL_AR in page.text and "<script" not in page.text.lower()

    [audit] = _connect_audits(admins["one_id"])
    assert audit.get("previousKeyUnreadable") is True and audit["previousKeyRevoked"] is None, audit
    for blob in (page.text, status.text, json.dumps(audit), caplog.text):
        for secret in FLOW_SECRETS:
            assert secret not in blob


def test_finish_over_a_key_sealed_with_the_old_app_secret_answers_the_manual_step(graph, admins, env):
    """Before: POST /finish answered {ok: true, code: connected} and nothing else after replacing a key the reset
    app secret had made unreadable (deploy/README.md: Meta Sync then asks for Reconnect)."""
    env.delenv("ALBAYAN_META_CONNECTION_KEY")  # the key is derived from the app secret
    _store()
    env.setenv("ALBAYAN_META_APP_SECRET", APP_SECRET + "-reset")  # the owner reset the app secret in Meta
    mc.invalidate()
    assert mc.reconnect_needed() is True
    graph["businesses"] = [{"id": "5001", "name": "Biz One"}, {"id": "5002", "name": "Biz Two"}]
    graph["system_users"]["5002"] = [{"id": "7002", "name": "Robot B", "role": "EMPLOYEE"}]
    _callback(admins["one"], state=_start(admins["one"]), code=AUTH_CODE)
    assert mc.load_record(mc.RESULT_ID)["code"] == "choose_system_user"

    done = client.post("/api/meta-ads/connection/finish", json={"systemUserId": "7002"}, cookies=admins["one"])
    assert done.status_code == 200, done.text
    body = done.json()
    assert body["ok"] is True and body["code"] == "connected"
    assert MANUAL_EN in body.get("manualStep", ""), body
    assert body["status"]["lastResult"]["previousKeyUnreadable"] is True
    assert mc.load_record(mc.CONNECTION_ID)["systemUserId"] == "7002" and _revoked_tokens(graph) == []
    [audit] = _connect_audits(admins["one_id"])
    assert audit.get("previousKeyUnreadable") is True and audit["previousKeyRevoked"] is None, audit
    for secret in FLOW_SECRETS:
        assert secret not in done.text and secret not in json.dumps(audit)


def test_a_first_connect_and_a_reconnect_that_revoked_the_old_key_carry_no_manual_step(graph, admins):
    """The new notice is only for a key Albayan could not read: before, the audit could not tell 'no key'
    from 'unreadable key'; now it says previousKeyUnreadable false for both of these, and nothing warns."""
    _callback(admins["one"], state=_start(admins["one"]), code=AUTH_CODE)  # first Connect: no stored key
    assert mc.load_record(mc.RESULT_ID)["code"] == "connected"
    assert "previousKeyUnreadable" not in mc.load_record(mc.RESULT_ID)
    status = client.get("/api/meta-ads/connection", cookies=admins["one"]).json()
    assert "previousKeyUnreadable" not in status["lastResult"]
    assert MANUAL_EN not in client.get("/api/meta-ads/connection/done", cookies=admins["one"]).text
    first = _connect_audits(admins["one_id"])[-1]
    assert first.get("previousKeyUnreadable") is False and first["previousKeyRevoked"] is None, first

    _store()  # a readable earlier key: Reconnect revokes it, as before
    graph["requests"].clear()
    _callback(admins["one"], state=_start(admins["one"]), code=AUTH_CODE)
    assert _revoked_tokens(graph) == [STORED_TOKEN]
    assert "previousKeyUnreadable" not in mc.load_record(mc.RESULT_ID)
    assert MANUAL_EN not in client.get("/api/meta-ads/connection/done", cookies=admins["one"]).text
    replaced = _connect_audits(admins["one_id"])[-1]
    assert replaced.get("previousKeyUnreadable") is False and replaced["previousKeyRevoked"] is True, replaced

    # A result row written before this change (no flag at all) reads exactly as it did.
    assert mc.save_record(mc.RESULT_ID, {"ok": True, "code": "connected", "at": mc.iso_now(), "adminId": admins["one_id"]})
    last = client.get("/api/meta-ads/connection", cookies=admins["one"]).json()["lastResult"]
    assert set(last) == {"ok", "code", "at"} and last["code"] == "connected"
    assert MANUAL_EN not in client.get("/api/meta-ads/connection/done", cookies=admins["one"]).text


# --------------------------------------------------------------------------- /accounts refusal code


def test_saving_an_account_the_key_no_longer_sees_is_refused_with_its_own_code(graph, admins):
    """Before: the refusal was coded meta_error, so the dialog showed 'Meta did not answer as expected. Try
    again in a few minutes.' for a check Albayan makes itself, and every retry was refused the same way."""
    _callback(admins["one"], state=_start(admins["one"]), code=AUTH_CODE)
    seen = client.get("/api/meta-ads/connection", cookies=admins["one"]).json()["accounts"]["available"]
    assert [row["id"] for row in seen] == ["222", "333", "444"]  # admin one's dialog lists 444
    graph["adaccounts"] = [{"account_id": "222", "name": "Shop Env"}, {"account_id": "333", "name": "Shop A"}]
    assert client.post("/api/meta-ads/connection/refresh", cookies=admins["two"]).status_code == 200  # 444 left
    graph["requests"].clear()

    stale = client.post("/api/meta-ads/connection/accounts", json={"accountIds": ["333", "444"]}, cookies=admins["one"])
    assert stale.status_code == 400
    assert stale.json() == {"detail": "Choose only ad accounts that the connected key can see.", "code": "account_not_visible"}
    assert not graph["requests"]  # Meta was never asked
    assert mc.load_record(mc.CONNECTION_ID)["selectedAccountIds"] == ["222"]  # the selection is unchanged
    assert mc.load_record(mc.RESULT_ID)["code"] == "connected"  # /accounts writes no Connect result
    picked = client.post("/api/meta-ads/connection/accounts", json={"accountIds": ["333"]}, cookies=admins["one"])
    assert picked.status_code == 200 and picked.json()["accounts"]["selected"] == ["333"]


# --------------------------------------------------------------------------- access log


def test_access_log_hides_the_webhook_verify_token_and_the_media_link_signature(env, caplog):
    """Before: uvicorn's access line printed hub.verify_token=<ALBAYAN_META_WEBHOOK_VERIFY_TOKEN> and the sig= of a
    Social Studio media link (a bearer link to a post's photos for 48 hours) in clear."""
    from uvicorn.protocols.utils import get_path_with_query_string

    verify = f"VerifyToken{TAG}mustneverleak"
    signature = secrets.token_hex(32)
    lines = (
        ("/api/meta-ads/webhook", f"hub.mode=subscribe&hub.challenge=1158201444&hub.verify_token={verify}", 200),
        ("/api/social-studio/media/spost_abc/0", f"exp=1999999999&sig={signature}", 200),
        ("/api/meta-ads/webhook", f"hub.verify_token={verify}&hub.mode=subscribe", 403),
    )
    with caplog.at_level(logging.INFO, logger="uvicorn.access"):
        for path, query, status in lines:
            scope = {"type": "http", "path": path, "query_string": query.encode("ascii")}
            # uvicorn 0.32's own access line, built the way uvicorn builds it.
            logging.getLogger("uvicorn.access").info(
                '%s - "%s %s HTTP/%s" %d', "1.2.3.4:5", "GET", get_path_with_query_string(scope), "1.1", status
            )
    logged = caplog.text
    assert verify not in logged and signature not in logged, logged
    assert "/api/meta-ads/webhook?hub.mode=subscribe&hub.challenge=1158201444&hub.verify_token=[redacted]" in logged
    assert "/api/social-studio/media/spost_abc/0?exp=1999999999&sig=[redacted]" in logged
    assert '" 200' in logged and '" 403' in logged
    # The same names stay hidden in httpx lines; look-alike names keep their values.
    assert mc.redact_text(f"verify_token={verify}&sig={signature}") == "verify_token=[redacted]&sig=[redacted]"
    for harmless in ("design=1&signal=2&config_sig=3&hub.challenge=4", "error_code=190&exp=5"):
        assert mc.redact_text(harmless) == harmless
    assert token_health._SECRET_QUERY_RE is mc.SECRET_QUERY_RE  # the token-health guard is the same one
