"""Bug hunt server-core-13 #1, #2: what a studio UNLINK brings back into Albayan Manager.

* #1 two links whose campaigns share one imported page: the second link removed the page with its
     last live copy, so unlinking the first one restored its copy onto a deleted page (and the next
     Meta sync made a duplicate "Needs owner" page). The page now comes back with the copy, but never
     one a person touched.
* #2 a classic live/paused marker that claims a new Meta campaign removes Manager's untouched copies
     but stored no repair id, so the unlink answered restoredCopies 0 and the copies stayed removed
     (also after a desk link of the same campaign, and for marker claims already stored that way).

Setup copied from test_review_loop_r3_DL.py (#1) and test_studio_link.py (#2); Meta is always faked.
"""

import os
import secrets
import sys
from datetime import timedelta
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent.parent))
os.environ.setdefault("DATABASE_URL", "sqlite+pysqlite:///:memory:")
os.environ.setdefault("ALBAYAN_META_BACKGROUND_SYNC", "false")

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import text

import server.main as main_module
import server.meta_ads as meta_ads
from server import meta_collisions as mc
from server import wallet_payments
from server.db import db_conn, init_db, json_dumps, json_loads, now_ms
from server.main import app
from server.rate_limiter import reset_rate_limit
from server.security import PBKDF2_ITERATIONS_DEFAULT, hash_password, new_id
from server.systems.ads_studio import ad_campaign_actions as actions
from server.systems.ads_studio import studio_alerts_meta

TAG = secrets.token_hex(4)
PASSWORD = "CollisionsMarkerPassword123!"
_HASH = hash_password(PASSWORD, iterations=PBKDF2_ITERATIONS_DEFAULT)
client = TestClient(app, headers={"Origin": "http://testserver"})
CAMPAIGNS = "adCampaignRequests"
ACCOUNT = "4471" + f"{int(TAG, 16) % 10**8:08d}"
CUSTOMER_PERMISSIONS = {CAMPAIGNS: ["viewOwn", "add", "editOwn", "deleteOwn", "submitOwn", "stopOwn"]}
PNG = (
    "data:image/png;base64,"
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR42mP4//8/AAX+Av4zEpUUAAAAAElFTkSuQmCC"
)
_counter = [0]
_rows: list[tuple[str, str]] = []
_audit_ids: list[str] = []


def _next() -> int:
    _counter[0] += 1
    return _counter[0]


def _uid(prefix: str) -> str:
    return f"{prefix}_{TAG}_{_next()}"


def _digits() -> str:
    return f"1213{int(TAG, 16) % 10**8:08d}{_next():04d}"


@pytest.fixture(scope="module", autouse=True)
def _database():
    init_db()
    yield
    with db_conn() as conn:
        conn.execute(text("DELETE FROM entities WHERE type = 'ads' AND id LIKE :prefix"), {"prefix": f"ad_cm_{TAG}_%"})
        for entity_type, entity_id in _rows:
            conn.execute(text("DELETE FROM entities WHERE type=:t AND id=:i"), {"t": entity_type, "i": entity_id})
        for resource_id in {*_audit_ids, *(entity_id for _type, entity_id in _rows)}:
            conn.execute(text("DELETE FROM audit_logs WHERE resource_id=:i"), {"i": resource_id})


def _entity(entity_type: str, entity_id: str) -> dict:
    with db_conn() as conn:
        row = conn.execute(
            text("SELECT data_json, deleted, last_modified FROM entities WHERE type=:t AND id=:i"),
            {"t": entity_type, "i": entity_id},
        ).mappings().first()
    assert row is not None, (entity_type, entity_id)
    return {"data": json_loads(row["data_json"]) or {}, "raw": row["data_json"], "deleted": bool(row["deleted"]),
            "last_modified": int(row["last_modified"])}


def _ad_deleted(ad_id: str) -> bool:
    return _entity("ads", ad_id)["deleted"]


# ------------------------------------------------------------------ #1 a page two links share


def _import(campaign: str, meta_page_id: str, page_name: str) -> tuple[str, str]:
    """An ad Meta's automatic import took in as a neutral draft (and the page it made or matched)."""
    draft = meta_ads.import_meta_ad_draft({
        "metaAdId": _digits(), "metaCampaignName": f"Agency promo {TAG}", "metaCampaignId": campaign,
        "metaPageId": meta_page_id, "metaPageName": page_name,
    })
    ad_id = str(draft["id"])
    page_id = str(_entity("ads", ad_id)["data"].get("pageId") or "")
    _rows.extend([("ads", ad_id), ("pages", page_id)])
    return ad_id, page_id


def _remove(campaign: str) -> dict:
    with db_conn() as conn:
        removal = mc.remove_untouched_copies(conn, campaign, None, request_id=f"camp_cm_{TAG}")
    _audit_ids.append(removal["repairId"])
    return removal


def _live_pages_holding(meta_page_id: str) -> list[str]:
    with db_conn() as conn:
        rows = conn.execute(text("SELECT id, data_json FROM entities WHERE type='pages' AND deleted=false")).mappings().all()
    return [row["id"] for row in rows if (json_loads(row["data_json"]) or {}).get("metaPageId") == meta_page_id]


def _two_links_sharing_a_page() -> tuple[str, str, str, dict, dict, str]:
    meta_page = _digits()
    first_ad, page_id = _import(_digits(), meta_page, f"Shared Studio Shop {TAG}")
    first_campaign = _entity("ads", first_ad)["data"]["metaCampaignId"]
    second_campaign = _digits()
    second_ad, second_page = _import(second_campaign, meta_page, f"Shared Studio Shop {TAG}")
    assert second_page == page_id
    first = _remove(first_campaign)
    assert first["removed"] == [first_ad] and first.get("removedPages") == []  # the second copy still uses it
    second = _remove(second_campaign)
    assert second["removed"] == [second_ad] and second.get("removedPages") == [page_id]
    return first_ad, second_ad, page_id, first, second, meta_page


def test_unlinking_one_of_two_links_brings_back_the_page_the_other_link_removed():
    """Before: the first link's unlink restored its copy onto the page the second link deleted."""
    first_ad, second_ad, page_id, first, second, meta_page = _two_links_sharing_a_page()
    ad_raw = _entity("ads", first_ad)["raw"]

    with db_conn() as conn:
        assert mc.reverse_link_removal(conn, first["repairId"], None) == [first_ad]
    assert not _ad_deleted(first_ad) and _entity("ads", first_ad)["data"]["pageId"] == page_id
    assert _entity("ads", first_ad)["raw"] == ad_raw  # the copy itself is unchanged
    assert not _entity("pages", page_id)["deleted"]
    assert _live_pages_holding(meta_page) == [page_id]

    # The second link's unlink later finds its page already back: no duplicate, its copy comes back too.
    with db_conn() as conn:
        assert mc.reverse_link_removal(conn, second["repairId"], None) == [second_ad]
    assert not _ad_deleted(second_ad) and _live_pages_holding(meta_page) == [page_id]


def test_other_unlink_after_an_unlink_and_relink_still_restores_the_shared_page():
    """Before the review fix: the relink re-stamped the page, so the second unlink refused as a whole."""
    first_ad, second_ad, page_id, first, second, meta_page = _two_links_sharing_a_page()
    with db_conn() as conn:
        assert mc.reverse_link_removal(conn, first["repairId"], None) == [first_ad]
    relink = _remove(_entity("ads", first_ad)["data"]["metaCampaignId"])  # the desk links it again
    assert relink["removed"] == [first_ad] and relink.get("removedPages") == [page_id]
    with db_conn() as conn:
        assert mc.reverse_link_removal(conn, second["repairId"], None) == [second_ad]
    assert not _ad_deleted(second_ad) and not _entity("pages", page_id)["deleted"]
    assert _live_pages_holding(meta_page) == [page_id]
    with db_conn() as conn:  # the relink's own unlink then finds its page already back
        assert mc.reverse_link_removal(conn, relink["repairId"], None) == [first_ad]
    assert _live_pages_holding(meta_page) == [page_id]


def test_a_restamped_shared_page_a_person_touched_still_refuses_the_reversal():
    """Only a page nothing but the import and the links touched may come back at a newer stamp."""
    first_ad, second_ad, page_id, first, second, _meta_page = _two_links_sharing_a_page()
    with db_conn() as conn:
        mc.reverse_link_removal(conn, first["repairId"], None)
    _remove(_entity("ads", first_ad)["data"]["metaCampaignId"])
    with db_conn() as conn:
        conn.execute(
            text(
                "INSERT INTO audit_logs (id,ts,user_id,action,resource_type,resource_id,message,metadata_json) "
                "VALUES (:id,:ts,NULL,'update','pages',:r,'Updated pages','{}')"
            ),
            {"id": f"audit_cm_{TAG}_{_next()}", "ts": now_ms(), "r": page_id},
        )
    with db_conn() as conn, pytest.raises(mc.CollisionRepairError, match="changed after the repair"):
        mc.reverse_link_removal(conn, second["repairId"], None)
    assert _ad_deleted(second_ad) and _entity("pages", page_id)["deleted"]


def test_unlink_never_brings_back_a_shared_page_a_person_deleted_or_a_newer_page_replaced():
    """The page comes back only while nothing but the import and the links touched it."""
    first_ad, _second_ad, page_id, first, _second, _meta_page = _two_links_sharing_a_page()
    with db_conn() as conn:  # a person deleted the page afterwards
        conn.execute(
            text(
                "INSERT INTO audit_logs (id,ts,user_id,action,resource_type,resource_id,message,metadata_json) "
                "VALUES (:id,:ts,NULL,'delete','pages',:r,'Deleted pages','{}')"
            ),
            {"id": f"audit_cm_{TAG}_{_next()}", "ts": now_ms(), "r": page_id},
        )
    with db_conn() as conn:
        assert mc.reverse_link_removal(conn, first["repairId"], None) == [first_ad]
    assert _entity("pages", page_id)["deleted"]

    first_ad, _second_ad, page_id, first, _second, meta_page = _two_links_sharing_a_page()
    _later_ad, fresh_page = _import(_digits(), meta_page, f"Shared Studio Shop {TAG}")  # imported again meanwhile
    assert fresh_page != page_id
    with db_conn() as conn:
        assert mc.reverse_link_removal(conn, first["repairId"], None) == [first_ad]
    assert _entity("pages", page_id)["deleted"] and _live_pages_holding(meta_page) == [fresh_page]


# ------------------------------------------------------------------ #2 a marker's claim and the unlink


def _insert_user(label: str, role: str, permissions: dict) -> dict:
    stamp = now_ms()
    user_id = new_id("cm_user")
    email = f"collisions-marker-{label}-{TAG}@tests.albayanhub.com"
    with db_conn() as conn:
        conn.execute(
            text(
                "INSERT INTO users (id,name,email,role,permissions_json,password_hash,password_salt,"
                "password_algo,password_iterations,deleted,created_at,created_by,last_modified) "
                "VALUES (:id,:name,:email,:role,:permissions,:hash,:salt,:algo,:iterations,false,:stamp,NULL,:stamp)"
            ),
            {"id": user_id, "name": f"Marker {label}", "email": email, "role": role,
             "permissions": json_dumps(permissions), "hash": _HASH.hash_hex, "salt": _HASH.salt_hex,
             "algo": _HASH.algo, "iterations": _HASH.iterations, "stamp": stamp},
        )
    response = client.post("/api/auth/login", json={"email": email, "password": PASSWORD})
    assert response.status_code == 200, response.text
    cookies = {"albayan_session": response.cookies.get("albayan_session")}
    client.cookies.clear()
    return {"id": user_id, "cookies": cookies}


@pytest.fixture(scope="module")
def staff():
    people = {
        "admin": _insert_user("admin", "Admin", {}),
        "reviewer": _insert_user("reviewer", "Employee", {CAMPAIGNS: ["view", "review"]}),
    }
    customer = _insert_user("customer", "Employee", CUSTOMER_PERMISSIONS)
    bought = client.post("/api/subscriptions/purchase", json={"serviceId": "ad_maker", "idempotencyKey": _uid("sub")},
                         cookies=customer["cookies"])
    assert bought.status_code == 200, bought.text
    funded = client.post("/api/wallet/top-ups", json={"userId": customer["id"], "amountMinor": 50_000_000,
                                                      "currency": "USD", "idempotencyKey": _uid("topup")},
                         cookies=people["admin"]["cookies"])
    assert funded.status_code == 200, funded.text
    people["customer"] = customer
    return people


@pytest.fixture()
def http(monkeypatch, staff):
    monkeypatch.setattr(wallet_payments, "_rate_limit", lambda *a, **k: None)
    monkeypatch.setattr(main_module, "_enforce_ad_campaign_mutation_rate", lambda user: None)
    monkeypatch.setattr(actions, "check_rate_limit", lambda *a, **k: (True, 1, 0))
    for who in ("customer", "reviewer"):
        reset_rate_limit(f"ad-studio:media:{staff[who]['id']}")
    return staff


class FakeMeta:
    """The Meta client as the desk link reads it (no network); names already carry the studio code."""

    def __init__(self):
        self.campaigns: dict[str, dict] = {}

    def add(self, meta_id: str, name: str) -> str:
        self.campaigns[meta_id] = {"name": name}
        return meta_id

    def get_campaign(self, campaign_id):
        found = self.campaigns[str(campaign_id)]
        return {"id": str(campaign_id), "name": found["name"], "accountId": ACCOUNT, "effectiveStatus": "ACTIVE",
                "dailyBudgetMinor": 0, "lifetimeBudgetMinor": 0, "adSetDailyBudgetMinor": 0,
                "adSetLifetimeBudgetMinor": 0, "currency": "USD"}


@pytest.fixture()
def meta(monkeypatch):
    fake = FakeMeta()
    monkeypatch.setattr(meta_ads, "_META_REMOTE_BACKOFF_UNTIL", 0.0)
    monkeypatch.setenv("ALBAYAN_META_ACCESS_TOKEN", f"cm-token-{TAG}-never-leaks")
    monkeypatch.setenv("ALBAYAN_META_APP_SECRET", f"cm-secret-{TAG}-never-leaks")
    monkeypatch.setenv("ALBAYAN_META_APP_ID", "123456789012345")
    monkeypatch.setenv("ALBAYAN_META_AD_ACCOUNT_IDS", ACCOUNT)
    monkeypatch.setattr(meta_ads, "get_meta_ads_client", lambda: fake)
    monkeypatch.setattr(studio_alerts_meta, "after_authorization_failure", lambda: False)
    return fake


def _last_modified(campaign_id: str) -> int:
    with db_conn() as conn:
        return int(conn.execute(text("SELECT last_modified FROM entities WHERE type = :t AND id = :id"),
                                {"t": CAMPAIGNS, "id": campaign_id}).scalar())


def _data(campaign_id: str) -> dict:
    return _entity(CAMPAIGNS, campaign_id)["data"]


def _approved(staff, name: str) -> str:
    from server.operations import _business_today

    campaign_id = _uid("cmcmp")
    start = _business_today() + timedelta(days=60)
    body = {
        "name": name, "objective": "messages", "platforms": ["facebook", "instagram"], "pageName": "Marker Test Page",
        "primaryText": "Message us for this week's offer.", "headline": "Weekly offer", "description": "Marker test.",
        "callToAction": "Send Message", "destination": "https://wa.me/218910000000", "locations": ["Tripoli, Libya"],
        "ageMin": 18, "ageMax": 55, "genders": ["all"], "languages": ["Arabic"], "interests": ["Shopping"],
        "startDate": start.isoformat(), "endDate": (start + timedelta(days=9)).isoformat(), "budgetMinorUSD": 2500,
        "budgetType": "lifetime", "notes": "", "specialAdCategories": ["none"], "creativeImages": [PNG],
        "creativeAssetIds": [],
    }
    created = client.post(f"/api/collections/{CAMPAIGNS}", json={"id": campaign_id, "data": body},
                          cookies=staff["customer"]["cookies"])
    assert created.status_code == 200, created.text
    submitted = client.post(f"/api/ad-studio/campaigns/{campaign_id}/submit",
                            json={"expectedLastModified": _last_modified(campaign_id), "operationId": _uid("submit-op")},
                            cookies=staff["customer"]["cookies"])
    assert submitted.status_code == 200, submitted.text
    approved = client.post(f"/api/ad-studio/campaigns/{campaign_id}/review", json={
        "expectedLastModified": _last_modified(campaign_id), "decision": "Approved", "note": "",
        "operationId": _uid("review-op"),
    }, cookies=staff["reviewer"]["cookies"])
    assert approved.status_code == 200, approved.text
    return campaign_id


def _manager_copy(meta_campaign_id: str, label: str) -> str:
    """A core ad exactly as Meta's automatic import writes it, for this Meta campaign."""
    ad_id = f"ad_cm_{TAG}_{label}_{_next()}"
    data = {
        "recordType": "ad", "customerId": "", "customerName": "", "pageId": "", "pageName": "",
        "amountUSD": 0.0, "amountLocal": 0.0, "exchangeRate": 0.0, "paymentStatus": "pending_setup",
        "collectionMethod": "", "collectionPayments": [], "receiptAllocations": [], "dueAllocations": [],
        "mergedPaidAllocations": [], "receiptIds": [], "fundingReceiptId": "", "receiptId": "",
        "linkedDeliveryReceiptId": "", "dueAmountToUseUSD": 0.0, "hasMergedPaidFunds": False, "status": "Active",
        "deliveryStatus": "Office", "deliveryPersonId": "", "startDate": "2026-09-20", "creatorId": "system",
        "metaImportState": "needs_completion", "metaImportSource": "meta_ads", "editHistory": [], "editCount": 0,
        "metaAdId": f"78{_counter[0]:013d}", "metaCampaignId": meta_campaign_id, "metaCampaignName": "Draft",
    }
    stamp = now_ms()
    with db_conn() as conn:
        conn.execute(
            text("INSERT INTO entities (type,id,data_json,deleted,created_at,created_by,last_modified) "
                 "VALUES ('ads',:id,:d,false,:s,NULL,:s)"),
            {"id": ad_id, "d": json_dumps(data), "s": stamp},
        )
    return ad_id


def _mark_live(staff, campaign_id: str, meta_id: str):
    return client.post(f"/api/ad-studio/campaigns/{campaign_id}/publish-status", json={
        "expectedLastModified": _last_modified(campaign_id), "operationId": _uid("mark-op"), "publishStatus": "live",
        "metaCampaignId": meta_id,
    }, cookies=staff["reviewer"]["cookies"])


def _unlink(staff, campaign_id: str):
    return client.post(f"/api/ad-studio/campaigns/{campaign_id}/unlink-meta", json={
        "expectedLastModified": _last_modified(campaign_id), "operationId": _uid("unlink-op"),
        "reason": "Linked the wrong campaign",
    }, cookies=staff["reviewer"]["cookies"])


def _marked_with_a_removed_copy(staff) -> tuple[str, str, str]:
    campaign_id = _approved(staff, f"Marked by hand {_uid('n')}")
    meta_id = _digits()
    copy_id = _manager_copy(meta_id, "marker")
    marked = _mark_live(staff, campaign_id, meta_id)
    assert marked.status_code == 200 and marked.json()["data"]["metaCampaignId"] == meta_id, marked.text
    assert _ad_deleted(copy_id) is True
    return campaign_id, meta_id, copy_id


def test_unlink_restores_the_copies_a_live_marker_claim_removed(http):
    """Before: the marker stored no repair id, so the unlink restored nothing and flagged nothing."""
    campaign_id, meta_id, copy_id = _marked_with_a_removed_copy(http)
    unlinked = _unlink(http, campaign_id)
    assert unlinked.status_code == 200, unlinked.text
    assert unlinked.json()["restoredCopies"] == 1 and unlinked.json()["restoreProblem"] == ""
    assert _ad_deleted(copy_id) is False and not meta_ads.studio_campaign_claimed(meta_id)
    # A second unlink after a new marker claim of the same campaign restores nothing twice.
    assert _mark_live(http, campaign_id, meta_id).status_code == 200
    assert _ad_deleted(copy_id) is True  # the claim removed the restored copy again
    again = _unlink(http, campaign_id)
    assert again.status_code == 200 and again.json()["restoredCopies"] == 1 and again.json()["restoreProblem"] == ""
    assert _ad_deleted(copy_id) is False


def test_unlink_after_a_desk_link_of_the_marked_campaign_still_restores_the_marker_removal(http, meta):
    """Before: the desk link found nothing left to remove and stored an empty repair id over the marker's."""
    campaign_id, meta_id, copy_id = _marked_with_a_removed_copy(http)
    meta.add(meta_id, _data(campaign_id)["studioRef"])
    linked = client.post(f"/api/ad-studio/campaigns/{campaign_id}/publish-status", json={
        "expectedVersion": _last_modified(campaign_id), "operationId": _uid("link-op"), "metaAdAccountId": ACCOUNT,
        "metaCampaignId": meta_id,
    }, cookies=http["reviewer"]["cookies"])
    assert linked.status_code == 200 and linked.json()["data"]["linkedAt"], linked.text
    assert linked.json()["removedManagerCopies"] == 0
    unlinked = _unlink(http, campaign_id)
    assert unlinked.status_code == 200 and unlinked.json()["restoredCopies"] == 1, unlinked.text
    assert _ad_deleted(copy_id) is False


def test_unlink_restores_a_marker_removal_stored_before_the_fix(http):
    """A marker claim already in the database carries no metaLinkResult: the unlink finds its removal record."""
    campaign_id, _meta_id, copy_id = _marked_with_a_removed_copy(http)
    with db_conn() as conn:  # exactly what the old marker branch wrote: no metaLinkResult at all
        data = _data(campaign_id)
        data.pop("metaLinkResult", None)
        conn.execute(text("UPDATE entities SET data_json = :d WHERE type = :t AND id = :id"),
                     {"d": json_dumps(data), "t": CAMPAIGNS, "id": campaign_id})
    unlinked = _unlink(http, campaign_id)
    assert unlinked.status_code == 200 and unlinked.json()["restoredCopies"] == 1, unlinked.text
    assert _ad_deleted(copy_id) is False
