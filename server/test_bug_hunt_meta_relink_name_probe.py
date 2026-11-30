"""Bug hunt, Meta relink and the page name-probe (group w15-meta-relink-name-probe).

Three verified findings:
  * Relinking an ad to another Meta ad (or unlink, then link) kept the OLD
    ad's archived creative (metaThumbnailData / metaThumbnailArchivedFrom),
    and the UI showed it as the new ad's photo.
  * GET /api/meta-ads/pages/{id}/name-probe ran Meta reads and wrote pages
    (even inserting a new ownerless page) on a cross-site navigation, which
    carries the SameSite=Lax session cookie.
  * The probe took a page's manual display name as Meta evidence and wrote it
    over the page's Facebook name (metaPageName).

The setup is copied from server/test_meta_ads.py. Every Meta answer is a fake;
nothing here reaches the network.
"""

import secrets

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import text

import server.meta_ads as meta_ads
from server.db import db_conn, init_db, json_dumps, json_loads, now_ms
from server.main import app
from server.rate_limiter import reset_rate_limit
from server.test_meta_ads import _insert_user, _login, _snapshot

TAG = secrets.token_hex(4)
client = TestClient(app, headers={"Origin": "http://testserver"})
# No default Origin: a browser navigation (typed URL or link) sends none.
bare_client = TestClient(app)
ADMIN_EMAIL = f"relink-probe-admin-{TAG}@tests.albayanhub.com"
ADMIN_PASSWORD = "RelinkProbeAdmin123!"
OLD_PHOTO = "data:image/png;base64,T0xEX0FEX1BIT1RP"
OLD_URL = "https://scontent.xx.fbcdn.net/v/t39/ad_a_creative_1111.jpg"


@pytest.fixture(scope="module")
def admin():
    init_db()
    admin_id = _insert_user("Relink Probe Admin", ADMIN_EMAIL, ADMIN_PASSWORD, "Admin", {})
    cookies = _login(ADMIN_EMAIL, ADMIN_PASSWORD)
    try:
        yield {"id": admin_id, "cookies": cookies}
    finally:
        with db_conn() as conn:
            conn.execute(text("DELETE FROM entities WHERE created_by=:a"), {"a": admin_id})
            conn.execute(text("DELETE FROM sessions WHERE user_id=:a"), {"a": admin_id})
            conn.execute(text("DELETE FROM users WHERE id=:a"), {"a": admin_id})


@pytest.fixture()
def made_rows():
    rows: list[tuple[str, str]] = []
    yield rows
    with db_conn() as conn:
        for kind, entity_id in rows:
            conn.execute(text("DELETE FROM entities WHERE type=:t AND id=:i"), {"t": kind, "i": entity_id})


def _insert(kind, entity_id, data, creator_id, made_rows):
    stamp = now_ms()
    with db_conn() as conn:
        conn.execute(
            text(
                "INSERT INTO entities (type,id,data_json,deleted,created_at,created_by,last_modified) "
                "VALUES (:t,:id,:data,false,:stamp,:creator,:stamp)"
            ),
            {"t": kind, "id": entity_id, "data": json_dumps({"id": entity_id, **data}),
             "stamp": stamp, "creator": creator_id},
        )
    made_rows.append((kind, entity_id))
    return stamp


def _read(kind, entity_id):
    with db_conn() as conn:
        row = conn.execute(
            text("SELECT data_json,last_modified FROM entities WHERE type=:t AND id=:i"),
            {"t": kind, "i": entity_id},
        ).mappings().first()
    assert row
    return json_loads(row["data_json"]), int(row["last_modified"])


def _pages_with_meta_id(meta_page_id):
    with db_conn() as conn:
        rows = conn.execute(
            text("SELECT id,data_json FROM entities WHERE type='pages' AND deleted=false")
        ).mappings().all()
    return [
        (str(row["id"]), json_loads(row["data_json"]) or {})
        for row in rows
        if str((json_loads(row["data_json"]) or {}).get("metaPageId") or "") == str(meta_page_id)
    ]


def _link_with_archive(ad_id, admin_id, made_rows, meta_id):
    """An ad linked to Meta ad A whose creative the media worker archived."""
    _insert("ads", ad_id, {"recordType": "ad", "customerId": "c1", "amountUSD": 20}, admin_id, made_rows)
    meta_ads.apply_meta_snapshot(
        ad_id, _snapshot(meta_id), actor_id=admin_id, actor_name="Admin",
        expected_last_modified=None, operation_id=None, action="link",
    )
    with db_conn() as conn:
        row = conn.execute(
            text("SELECT type,id,data_json,deleted,created_at,created_by,last_modified "
                 "FROM entities WHERE type='ads' AND id=:i"),
            {"i": ad_id},
        ).mappings().first()
        data = json_loads(row["data_json"])
        data["metaThumbnailUrl"] = OLD_URL
        data["metaThumbnailData"] = OLD_PHOTO
        data["metaThumbnailArchivedFrom"] = OLD_URL
        meta_ads._write_entity_data(conn, row, data)


# --- server-core-22#3 / server-core-25#2: relink keeps the old creative -----

def test_relink_to_another_meta_ad_drops_the_previous_ads_archived_creative(admin, made_rows):
    """Before: a relink kept Meta ad A's stored photo, shown as Meta ad B's."""
    ad_id = f"relink_probe_ad_{TAG}"
    _link_with_archive(ad_id, admin["id"], made_rows, "900000000000001")
    snapshot_b = _snapshot("900000000000002")
    snapshot_b["metaThumbnailUrl"] = ""  # Meta did not expose B's photo on this pass
    snapshot_b["metaThumbnailSource"] = ""
    _, last_modified = _read("ads", ad_id)
    meta_ads.apply_meta_snapshot(
        ad_id, snapshot_b, actor_id=admin["id"], actor_name="Admin",
        expected_last_modified=last_modified, operation_id=None, action="link",
    )
    stored, _ = _read("ads", ad_id)
    assert stored["metaAdId"] == "900000000000002"
    assert not stored.get("metaThumbnailData"), "Meta ad A's archived photo survived the relink"
    assert not stored.get("metaThumbnailArchivedFrom")


def test_same_ad_sync_still_keeps_its_archived_creative(admin, made_rows):
    """Guard: a re-sync of the SAME Meta ad keeps its stored copy (signed URLs rotate)."""
    ad_id = f"relink_probe_same_{TAG}"
    _link_with_archive(ad_id, admin["id"], made_rows, "900000000000011")
    resync = _snapshot("900000000000011")
    resync["metaThumbnailUrl"] = ""
    meta_ads.apply_meta_snapshot(
        ad_id, resync, actor_id=None, actor_name="Meta automatic sync",
        expected_last_modified=None, operation_id=None, action="automatic_sync",
    )
    stored, _ = _read("ads", ad_id)
    assert stored["metaThumbnailData"] == OLD_PHOTO
    assert stored["metaThumbnailArchivedFrom"] == OLD_URL


def test_unlink_drops_the_archived_creative_of_the_unlinked_ad(admin, made_rows):
    """Before: unlink kept A's stored photo, so a later link to C showed A's photo."""
    ad_id = f"relink_probe_unlink_{TAG}"
    _link_with_archive(ad_id, admin["id"], made_rows, "900000000000021")
    _, last_modified = _read("ads", ad_id)
    meta_ads.unlink_meta_ad(
        ad_id, actor_id=admin["id"], actor_name="Admin",
        expected_last_modified=last_modified, operation_id=f"unlink-{TAG}",
    )
    stored, _ = _read("ads", ad_id)
    assert not stored.get("metaAdId")
    assert not stored.get("metaThumbnailData"), "the unlinked ad's archived photo was kept"
    assert not stored.get("metaThumbnailArchivedFrom")


# --- server-core-26#3 / #4: the name-probe -------------------------------

class _ProbeClient:
    def __init__(self, directory_name=""):
        self.calls = []
        self.directory_name = directory_name

    def _get_account_page_identity(self, account_id, page_id):
        self.calls.append(("directory", str(account_id), str(page_id)))
        return {"name": self.directory_name} if self.directory_name else {}

    def _get(self, path, params):
        self.calls.append(("direct", str(path)))
        raise meta_ads.MetaAdsError("permission_denied", "Not allowed", provider_code="(#10)")

    def get_ad_preview_page_name(self, ad_id, page_id, trace=None):
        self.calls.append(("preview", str(ad_id)))
        return ""


@pytest.fixture()
def probe(monkeypatch, admin):
    fake = _ProbeClient()
    monkeypatch.setattr(meta_ads, "_META_REMOTE_BACKOFF_UNTIL", 0.0)
    monkeypatch.setenv("ALBAYAN_META_ACCESS_TOKEN", "secret-token-must-never-leak")
    monkeypatch.setenv("ALBAYAN_META_APP_SECRET", "secret-app-value-must-never-leak")
    monkeypatch.setenv("ALBAYAN_META_AD_ACCOUNT_IDS", "444444444444444")
    monkeypatch.setattr(meta_ads, "get_meta_ads_client", lambda: fake)
    meta_ads._PAGE_NAME_FAILURE_UNTIL.clear()
    reset_rate_limit(f"meta-name-probe:{admin['id']}")
    yield fake
    reset_rate_limit(f"meta-name-probe:{admin['id']}")


def test_cross_site_name_probe_makes_no_meta_reads_and_creates_no_page(admin, probe, made_rows):
    """Before: a cross-site link ran the Meta reads and inserted a needs_owner page."""
    page_meta_id = "556677889900112"
    probe.directory_name = "Some Promoted Page"
    response = bare_client.get(
        f"/api/meta-ads/pages/{page_meta_id}/name-probe",
        cookies=admin["cookies"],
        headers={"Referer": "https://evil.example/", "Sec-Fetch-Site": "cross-site"},
    )
    made_rows.extend(("pages", page_id) for page_id, _ in _pages_with_meta_id(page_meta_id))
    assert response.status_code == 403, response.text
    assert probe.calls == []
    assert _pages_with_meta_id(page_meta_id) == []


def test_typed_url_name_probe_still_works_and_never_creates_a_page(admin, probe, made_rows):
    """Before: the probe inserted a new ownerless page for an id with no local page."""
    page_meta_id = "556677889900113"
    probe.directory_name = "Some Promoted Page"
    response = bare_client.get(
        f"/api/meta-ads/pages/{page_meta_id}/name-probe",
        cookies=admin["cookies"],
        headers={"Sec-Fetch-Site": "none"},  # typed into the address bar
    )
    made_rows.extend(("pages", page_id) for page_id, _ in _pages_with_meta_id(page_meta_id))
    assert response.status_code == 200, response.text
    report = response.json()
    assert report["sources"]["accountDirectory"] == {"444444444444444": "Some Promoted Page"}
    assert report["applied"] is False
    assert _pages_with_meta_id(page_meta_id) == [], "a diagnostic created a page"


def test_name_probe_never_writes_a_manual_label_over_the_facebook_name(admin, probe, made_rows):
    """Before: the page's manual name won and replaced its metaPageName."""
    page_meta_id = "556677889900114"
    page_id = f"page_probe_manual_{TAG}"
    _insert("pages", page_id, {
        "name": "VIP Shop (manual label)",
        "category": "Shopping",
        "customerIds": ["c1"],
        "metaPageId": page_meta_id,
        "metaPageName": "Real Facebook Name",
        "metaImportSource": "meta_ads",
        "metaImportState": "complete",
    }, admin["id"], made_rows)
    response = client.get(f"/api/meta-ads/pages/{page_meta_id}/name-probe", cookies=admin["cookies"])
    assert response.status_code == 200, response.text
    assert response.json().get("appliedName") != "VIP Shop (manual label)"
    stored, _ = _read("pages", page_id)
    assert stored["name"] == "VIP Shop (manual label)"
    assert stored["metaPageName"] == "Real Facebook Name"
