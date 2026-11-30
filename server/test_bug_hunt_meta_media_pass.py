"""Meta media and due-sync passes keep moving past rows they cannot change.

Covers three defects found in one bug hunt (group b15-meta-media-pass):
- an ad in a CLOSED accounting month was downloaded again on every media
  pass and, twenty at a time, kept every other row from being archived;
- an ad deleted while its Meta read failed raised 404 out of the due-sync
  loop and the rest of the batch was never tried;
- the preview scan accepted look-alike hosts such as evilfbcdn.net as
  Meta's CDN and could pick them as the ad's photo.

Each test owns a disposable database (the pattern of
test_meta_legacy_compatibility.py). Every Meta, CDN and preview answer is
mocked; nothing here touches the network.
"""
import os
import sys
from pathlib import Path
from types import SimpleNamespace

sys.path.insert(0, str(Path(__file__).parent.parent))
os.environ.setdefault("DATABASE_URL", "sqlite+pysqlite:///:memory:")
os.environ.setdefault("ALBAYAN_META_BACKGROUND_SYNC", "false")

import httpx
import pytest
from sqlalchemy import create_engine, text
from sqlalchemy.pool import StaticPool

from server import db, meta_ads as meta, operations


PHOTO = "data:image/png;base64,YXJjaGl2ZWQ="
CLOSED_MONTH = "2026-10"
CLOSED_START = "2026-10-05"
OPEN_START = "2026-11-03"


@pytest.fixture(autouse=True)
def private_database(monkeypatch):
    engine = create_engine("sqlite+pysqlite:///:memory:", poolclass=StaticPool)
    for module in (db, meta, operations):
        monkeypatch.setattr(module, "get_engine", lambda: engine)
    db.init_db()
    monkeypatch.setattr(meta, "_META_MEDIA_FAILURES", {})
    monkeypatch.setattr(meta, "_META_MEDIA_PARKED", {}, raising=False)
    monkeypatch.setattr(meta, "load_meta_ads_config", lambda: SimpleNamespace(configured=False))

    def no_network(*args, **kwargs):
        raise AssertionError("These tests must never use the network")

    monkeypatch.setattr(meta, "_archive_meta_image", no_network)
    monkeypatch.setattr(meta, "get_meta_ads_client", no_network)
    yield
    engine.dispose()


def insert_row(kind, entity_id, data, *, last_modified=1000, deleted=False):
    """A stored row exactly as an older build left it (no constructor defaults)."""
    with db.db_conn() as conn:
        conn.execute(text(
            "INSERT INTO entities(type,id,data_json,deleted,created_at,created_by,last_modified) "
            "VALUES (:kind,:id,:data,:deleted,1000,NULL,:last_modified)"
        ), {"kind": kind, "id": entity_id, "data": db.json_dumps(data),
            "deleted": deleted, "last_modified": last_modified})


def read(kind, entity_id):
    with db.db_conn() as conn:
        row = conn.execute(text(
            "SELECT data_json,last_modified,deleted FROM entities WHERE type=:kind AND id=:id"
        ), {"kind": kind, "id": entity_id}).mappings().one()
    return db.json_loads(row["data_json"]), row["last_modified"], bool(row["deleted"])


def close_month(status="closed"):
    record_id = f"financial-close-{CLOSED_MONTH}"
    with db.db_conn() as conn:
        exists = conn.execute(text(
            "SELECT 1 FROM entities WHERE type=:type AND id=:id"
        ), {"type": operations.FINANCIAL_CLOSE_COLLECTION, "id": record_id}).first()
        if exists:
            conn.execute(text(
                "UPDATE entities SET data_json=:data WHERE type=:type AND id=:id"
            ), {"data": db.json_dumps({"period": CLOSED_MONTH, "status": status}),
                "type": operations.FINANCIAL_CLOSE_COLLECTION, "id": record_id})
            return
    insert_row(operations.FINANCIAL_CLOSE_COLLECTION, record_id,
               {"period": CLOSED_MONTH, "status": status})


def cdn(name):
    return f"https://scontent.xx.fbcdn.net/v/t39/{name}.jpg?oe=signed"


def october_ad(index, url):
    return {"recordType": "ad", "startDate": CLOSED_START, "amountUSD": 30.14,
            "paymentStatus": "paid", "metaAdId": f"7712345678{index:05d}",
            "metaThumbnailUrl": url}


@pytest.fixture
def clock(monkeypatch):
    state = SimpleNamespace(now=1000.0)
    monkeypatch.setattr(meta.time, "monotonic", lambda: state.now)
    return state


# --- server-core-26#1: closed-month ads in the media archive lane ----------

def test_closed_month_ads_are_not_downloaded_and_do_not_starve_open_rows(monkeypatch, clock):
    """Before: 20 closed-month ads were re-downloaded every pass (423 on write) and starved the rest."""
    close_month()
    closed_urls = {cdn(f"closed-{index}") for index in range(20)}
    for index, url in enumerate(sorted(closed_urls)):
        insert_row("ads", f"closed-{index:02d}", october_ad(index, url))
    insert_row("ads", "open-ad", {
        "recordType": "ad", "startDate": OPEN_START, "amountUSD": 12,
        "metaAdId": "771234567899999", "metaThumbnailUrl": cdn("open"),
    }, last_modified=2000)
    insert_row("pages", "open-page", {
        "name": "Shop", "metaPageId": "771234567888888", "metaPagePictureUrl": cdn("page"),
    }, last_modified=2000)
    before = {f"closed-{index:02d}": read("ads", f"closed-{index:02d}") for index in range(20)}
    downloads = []
    monkeypatch.setattr(meta, "_archive_meta_image", lambda url: downloads.append(url) or PHOTO)

    stored = []
    for _ in range(3):
        stored.append(meta.archive_meta_media(limit=20))
        clock.now += 61

    assert not closed_urls & set(downloads), "a closed-month image was fetched although it can never be saved"
    assert read("ads", "open-ad")[0].get("metaThumbnailData") == PHOTO
    assert read("pages", "open-page")[0].get("metaPagePictureData") == PHOTO
    assert sum(stored) == 2
    # The accounting lock still wins: closed rows are byte-for-byte untouched.
    for entity_id, snapshot in before.items():
        assert read("ads", entity_id) == snapshot


def test_ad_whose_month_closes_mid_download_is_set_aside_until_unlocked(monkeypatch, clock):
    """Before: a write refused with 423 was not remembered, so the image was downloaded every pass."""
    url = cdn("closing")
    insert_row("ads", "closing-ad", october_ad(1, url))
    downloads = []

    def download_while_the_month_closes(fetched):
        downloads.append(fetched)
        if len(downloads) == 1:
            close_month()  # an Admin closes October while the bytes are in flight
        return PHOTO

    monkeypatch.setattr(meta, "_archive_meta_image", download_while_the_month_closes)
    before = read("ads", "closing-ad")
    for _ in range(5):
        assert meta.archive_meta_media(limit=20) == 0
        clock.now += 61
    assert downloads == [url]
    assert read("ads", "closing-ad") == before

    # Unlocking the month makes the row archivable again within one cooldown.
    close_month(status="open")
    clock.now += 3600
    assert meta.archive_meta_media(limit=20) == 1
    assert downloads == [url, url]
    assert read("ads", "closing-ad")[0]["metaThumbnailData"] == PHOTO


def test_closed_ad_dated_without_start_date_is_parked_after_its_first_refused_write(monkeypatch, clock):
    """Before: a closed-month ad dated only by "date" was downloaded and refused (423) on every pass."""
    close_month()
    url = cdn("legacy-dated")
    legacy = october_ad(2, url)
    legacy["date"] = legacy.pop("startDate")
    insert_row("ads", "legacy-dated", legacy)
    before = read("ads", "legacy-dated")
    downloads = []
    monkeypatch.setattr(meta, "_archive_meta_image", lambda fetched: downloads.append(fetched) or PHOTO)
    for _ in range(5):
        assert meta.archive_meta_media(limit=20) == 0
        clock.now += 61
    assert downloads == [url]  # the scan cannot tell; the refused write parks it
    assert read("ads", "legacy-dated") == before


def test_open_ad_sharing_a_closed_ads_link_is_still_archived(monkeypatch, clock):
    """Guard: parking is per row, not per URL, so an open ad with the same signed link is not held back."""
    close_month()
    url = cdn("shared")
    insert_row("ads", "closed-twin", october_ad(3, url))
    insert_row("ads", "open-twin", {
        "recordType": "ad", "startDate": OPEN_START, "metaAdId": "771234567866666",
        "metaThumbnailUrl": url,
    }, last_modified=2000)
    before = read("ads", "closed-twin")
    monkeypatch.setattr(meta, "_archive_meta_image", lambda fetched: PHOTO)
    assert meta.archive_meta_media(limit=20) == 1
    assert read("ads", "open-twin")[0]["metaThumbnailData"] == PHOTO
    assert read("ads", "closed-twin") == before


def test_dead_links_of_closed_month_ads_do_not_fill_the_scan_window(monkeypatch, clock):
    """Before: over 200 closed-month rows with expired links filled the capped scan window for good."""
    close_month()
    closed_urls = set()
    for index in range(240):
        url = cdn(f"expired-{index}")
        closed_urls.add(url)
        insert_row("ads", f"expired-{index:03d}", october_ad(index, url))
    insert_row("ads", "open-ad", {
        "recordType": "ad", "startDate": OPEN_START, "amountUSD": 12,
        "metaAdId": "771234567899999", "metaThumbnailUrl": cdn("open"),
    }, last_modified=2000)
    downloads = []
    monkeypatch.setattr(
        meta, "_archive_meta_image",
        lambda url: downloads.append(url) or ("" if url in closed_urls else PHOTO),
    )
    for _ in range(20):
        meta.archive_meta_media(limit=20)
        clock.now += 61
    assert read("ads", "open-ad")[0].get("metaThumbnailData") == PHOTO
    assert not closed_urls & set(downloads)


def test_lost_write_race_still_retries_on_the_next_pass(monkeypatch, clock):
    """Guard: a 409 lock race is not a closed month, so the row is not parked and retries next pass."""
    url = cdn("raced")
    insert_row("ads", "raced-ad", {
        "recordType": "ad", "startDate": OPEN_START, "metaAdId": "771234567877777",
        "metaThumbnailUrl": url,
    })
    real_store = meta._store_archived_image
    attempts = []

    def store_losing_first_race(*args):
        attempts.append(args[1])
        if len(attempts) == 1:
            raise meta.HTTPException(status_code=409, detail="Conflict: imported entity has changed")
        return real_store(*args)

    monkeypatch.setattr(meta, "_store_archived_image", store_losing_first_race)
    monkeypatch.setattr(meta, "_archive_meta_image", lambda fetched: PHOTO)
    assert meta.archive_meta_media(limit=20) == 0
    clock.now += 61
    assert meta.archive_meta_media(limit=20) == 1
    assert attempts == ["raced-ad", "raced-ad"]
    assert read("ads", "raced-ad")[0]["metaThumbnailData"] == PHOTO


# --- server-core-26#2: an ad deleted mid-pass in the due-sync loop ---------

def _due_ad(meta_ad_id):
    return {"recordType": "ad", "startDate": OPEN_START, "amountUSD": 10,
            "metaAdId": meta_ad_id, "metaAdAccountId": "444444444444444",
            "metaNextSyncAt": 0, "metaMediaVersion": meta._META_MEDIA_VERSION}


@pytest.mark.parametrize("failure", [
    meta.MetaAdsError("temporary", "Meta is temporarily unavailable.", retryable=True),
    meta.MetaAdsError("not_found", "The selected Meta ad was not found or is no longer accessible."),
    RuntimeError("socket closed"),
], ids=["retryable", "not-found", "unexpected"])
def test_ad_deleted_while_its_meta_read_fails_does_not_abort_the_due_batch(monkeypatch, failure):
    """Before: recording the failure on the deleted ad raised 404 and the next due ad was never tried."""
    insert_row("ads", "ad-a", _due_ad("911111111111111"))
    insert_row("ads", "ad-b", _due_ad("922222222222222"))
    config = meta.MetaAdsConfig(
        access_token="test-token", app_secret="", graph_version="v25.0",
        allowed_account_ids=("444444444444444",), background_sync=False,
        sync_interval_minutes=15, sync_batch_size=2, request_timeout_seconds=15,
    )
    calls = []

    class DeletedMidReadClient:
        def get_ad_snapshot(self, meta_ad_id):
            calls.append(str(meta_ad_id))
            if meta_ad_id == "911111111111111":
                # Staff delete ad A while its Graph read is still in flight.
                with db.db_conn() as conn:
                    conn.execute(text("UPDATE entities SET deleted=true WHERE type='ads' AND id='ad-a'"))
            raise failure

    monkeypatch.setattr(meta, "load_meta_ads_config", lambda: config)
    monkeypatch.setattr(meta, "_server_token_matches", lambda *a: False)
    monkeypatch.setattr(meta, "_meta_remote_backoff_remaining", lambda: 0)
    monkeypatch.setattr(meta, "get_meta_ads_client", lambda: DeletedMidReadClient())
    data_before, version_before, _ = read("ads", "ad-a")

    updated = meta.sync_due_meta_ads(limit=2)

    assert calls == ["911111111111111", "922222222222222"]
    assert [entity["id"] for entity in updated] == ["ad-b"]
    assert read("ads", "ad-b")[0]["metaSyncError"]
    # The deleted row stays deleted and nothing is recorded on it.
    assert read("ads", "ad-a") == (data_before, version_before, True)


# --- server-core-22#1: look-alike CDN hosts in the preview scan ------------

LOOK_ALIKES = (
    "https://evilfbcdn.net/s9999x9999/promo_123456789012_n.jpg",
    "https://xfbcdn.net/promo_223456789012_n.jpg",
    "https://evil-fbcdn.net/promo_323456789012_n.jpg",
    "https://cdn.evilfbcdn.net/promo_423456789012_n.jpg",
)
REAL_CREATIVE = (
    "https://scontent.xx.fbcdn.net/v/t45.1600-4/111111111_222222222333333_n.jpg"
    "?stp=dst-jpg_s600x600&_nc_cat=1"
)


def test_preview_candidates_accept_only_real_fbcdn_hosts():
    """Before: any host ending in "fbcdn.net" matched, and a look-alike outranked the real creative."""
    document = (
        "<html><body><div class=\"message\">Promo "
        + " ".join(LOOK_ALIKES)
        + "</div><script>window.__d={\"media\":{\"image\":{\"uri\":\""
        + REAL_CREATIVE.replace("/", "\\/").replace("&", "\\u0026")
        + "\"}}};</script></body></html>"
    )
    assert meta._preview_image_candidates(document) == [REAL_CREATIVE]
    # A real Meta CDN host at any depth, or the bare root, is still accepted.
    assert meta._preview_image_candidates(
        "https://fbcdn.net/v/root_523456789012_n.jpg https://a.b.fbcdn.net/v/deep_623456789012_n.jpg"
    ) == ["https://fbcdn.net/v/root_523456789012_n.jpg", "https://a.b.fbcdn.net/v/deep_623456789012_n.jpg"]


def test_boosted_post_copy_cannot_choose_the_ads_photo(monkeypatch):
    """Before: a look-alike link in a boosted post's text became the ad's metaThumbnailUrl."""
    ad_id = "999999999999994"
    preview_url = "https://www.facebook.com/ads/api/preview_iframe.php?d=signed"

    def handler(request):
        if request.url.host == "graph.facebook.com":
            assert request.url.path.endswith(f"/{ad_id}/previews")
            return httpx.Response(200, json={"data": [{"body": f'<iframe src="{preview_url}"></iframe>'}]})
        if request.url.host == "www.facebook.com":
            return httpx.Response(200, html=(
                f"<p>Visit {LOOK_ALIKES[0]} today</p>"
                f'<img src="{REAL_CREATIVE.replace("&", "&amp;")}">'
            ))
        raise AssertionError(f"unexpected request: {request.url}")

    real_client_class = httpx.Client
    transport = httpx.MockTransport(handler)
    monkeypatch.setattr(meta.httpx, "Client", lambda **kwargs: real_client_class(transport=transport, **kwargs))
    client = meta.MetaAdsClient(meta.MetaAdsConfig(
        access_token="test-token", app_secret="", graph_version="v25.0",
        allowed_account_ids=("444444444444444",), background_sync=False,
        sync_interval_minutes=15, sync_batch_size=20, request_timeout_seconds=15,
    ))
    assert client.get_ad_preview_media_url(ad_id) == REAL_CREATIVE
