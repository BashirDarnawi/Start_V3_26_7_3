"""Bug hunt round 5: Meta ads (server/meta_ads.py).

* #124 the partner "active pages" spend read stops at a page cap (8 pages of 250 ad rows per
  account) and said nothing: an account with more ads than that showed an undercount that looked
  complete, cached for the full 3 hours, and the saved page mappings of ads past the cap were
  dropped as if those ads had left the 90-day window. The read now reports the cut
  (``truncated``); the scan adds a note, counts as partial (short TTL) and keeps those mappings.
* #125 the studio link reads the campaign name cleaned for storage (no angle brackets) and the
  unlink wrote that name back to Meta as the campaign's previous one. get_campaign now says
  whether the cleaned name is exactly Meta's (``nameExact``), for the link to record and the
  unlink to honour (server/systems/ads_studio/ad_campaign_actions.py).
* #127 the automatic import's name match read a page's owners only from ``customerIds``: an old
  page naming its owner in the scalar ``customerId`` looked ownerless, so an unrelated Facebook
  page of the same name was stamped onto it, and it was marked needs_owner. Both places now use
  the app's rule (getPageCustomerIds): the list once present, else the old scalar.
* #133 a degraded Meta pass (ad set and campaign unreadable) kept the stored budget only when it
  had a planned total: an open-ended daily budget (total 0) was wiped to 0, with a false
  "Meta daily budget" history row each way. It is kept now like the other budgets.

Meta is a stub everywhere; nothing reaches the network. Rows are written to the test database
and removed afterwards.
Run: python -m pytest server/test_bug_hunt_r5_meta_ads.py -q
"""

import os
import secrets
import sys
from pathlib import Path
from types import SimpleNamespace

sys.path.insert(0, str(Path(__file__).parent.parent))
os.environ.setdefault("DATABASE_URL", "sqlite+pysqlite:///:memory:")
os.environ.setdefault("ALBAYAN_META_BACKGROUND_SYNC", "false")

import pytest
from sqlalchemy import text

from server import meta_ads as meta
from server.db import db_conn, init_db, json_dumps, json_loads, now_ms

TAG = secrets.token_hex(4)
_SEED = int(TAG, 16) % 10**6
ACCOUNT = f"78{_SEED:06d}0001"
_counter = [0]


def _meta_number(prefix: str) -> str:
    _counter[0] += 1
    return f"{prefix}{_SEED:06d}{_counter[0]:05d}"


def _config() -> meta.MetaAdsConfig:
    return meta.MetaAdsConfig(
        access_token="test-token", app_secret="", graph_version="v25.0", allowed_account_ids=(ACCOUNT,),
        background_sync=False, sync_interval_minutes=15, sync_batch_size=2, request_timeout_seconds=15,
    )


@pytest.fixture(scope="module", autouse=True)
def _db():
    init_db()
    yield


# ------------------------------------------------------------------ #124: the spend read's page cap


def _spend_pages(count: int, *, last_has_next: bool) -> list[dict]:
    pages = []
    for index in range(count):
        page = {"data": [{"ad_id": _meta_number("91"), "spend": "1.00", "account_currency": "USD"}]}
        if index < count - 1 or last_has_next:
            page["paging"] = {"next": "https://graph.facebook.com/next", "cursors": {"after": f"cursor{index + 1}"}}
        pages.append(page)
    return pages


def _client_reading(pages: list[dict]):
    """The real client, its Graph reads answered from ``pages`` in order."""
    real = meta.MetaAdsClient(_config())
    seen: list[dict] = []

    def fake_get(path, params=None, **kwargs):
        seen.append(dict(params or {}))
        return pages[len(seen) - 1]

    real._get = fake_get
    return real, seen


def test_the_spend_read_says_when_its_page_cap_cut_it_short():
    real, seen = _client_reading(_spend_pages(3, last_has_next=True))
    rows = real.get_ad_spend_rows_90d(ACCOUNT, max_pages=3)
    assert len(rows) == 3 and len(seen) == 3
    assert rows.truncated is True  # Meta still offered a next page after the last one read

    real, seen = _client_reading(_spend_pages(3, last_has_next=False))
    rows = real.get_ad_spend_rows_90d(ACCOUNT, max_pages=3)
    assert len(rows) == 3 and rows.truncated is False  # the read reached Meta's last page

    real, seen = _client_reading(_spend_pages(2, last_has_next=False))
    rows = real.get_ad_spend_rows_90d(ACCOUNT, max_pages=3)
    assert len(rows) == 2 and len(seen) == 2 and rows.truncated is False
    assert rows == [dict(row) for row in rows]  # still a plain list of rows to every caller


class _Rows(list):
    truncated = False


class _SpendClient:
    """Only the spend read: no page lookups, so the totals come from the saved ad -> page map."""

    def __init__(self, rows: list):
        self.rows = rows

    def get_ad_spend_rows_90d(self, account_id, *, max_pages=8):
        return self.rows


def test_a_capped_spend_read_is_reported_and_not_cached_as_a_full_scan(monkeypatch):
    page_id, old_page = _meta_number("77"), _meta_number("77")
    live_ad, old_ad = _meta_number("93"), _meta_number("93")
    state = {
        "computedAtMs": 1,
        "pages": [],
        "adPageMap": {live_ad: {"pageId": page_id}, old_ad: {"pageId": old_page}},
    }
    saved: list[dict] = []
    monkeypatch.setattr(meta, "_load_partner_state", lambda: json_loads(json_dumps(state)))
    monkeypatch.setattr(meta, "_save_partner_state", lambda value: saved.append(value))
    config = SimpleNamespace(allowed_account_ids=(ACCOUNT,))

    def scan(truncated: bool) -> dict:
        rows = _Rows([{"adId": live_ad, "spendMinor": 12_000, "currency": "USD"}])
        rows.truncated = truncated
        monkeypatch.setattr(meta, "get_meta_ads_client", lambda: _SpendClient(rows))
        return meta._compute_partner_page_stats(config, refresh=True)

    capped = scan(True)
    assert [row["pageId"] for row in capped["pages"]] == [page_id] and capped["qualifiedCount"] == 1
    assert capped["notes"][:1] == [meta._PARTNER_CAPPED_SCAN_NOTE]  # the count is shown as a floor
    assert saved[-1]["ttlMs"] == meta._PARTNER_STATS_PARTIAL_TTL_MS  # rescanned soon, not in 3 hours
    assert old_ad in saved[-1]["adPageMap"]  # an ad past the cap did not leave the 90-day window

    # The same read reaching Meta's last page is a clean, complete scan, as before.
    full = scan(False)
    assert full["notes"] == [] and full["qualifiedCount"] == 1
    assert saved[-1]["ttlMs"] == meta._PARTNER_STATS_TTL_MS
    assert old_ad not in saved[-1]["adPageMap"]


# ------------------------------------------------------------------ #125: the campaign name as Meta has it


def test_the_campaign_read_says_when_the_stored_name_is_not_metas():
    real = meta.MetaAdsClient(_config())
    campaign_id = _meta_number("1209")
    current = {"name": ""}

    def fake_get(path, params=None, **kwargs):
        if str(path).startswith("act_"):
            return {"id": path, "account_id": ACCOUNT, "currency": "usd"}
        return {"id": campaign_id, "name": current["name"], "account_id": ACCOUNT, "effective_status": "PAUSED"}

    real._get = fake_get
    for raw, cleaned, exact in (
        ("Ramadan <50% off>", "Ramadan 50% off", False),  # writing this back would drop the brackets
        ("A > B", "A  B", False),
        ("Agency promo", "Agency promo", True),
        ("  Agency promo ", "Agency promo", True),  # outer spaces only: nothing Meta shows is lost
    ):
        current["name"] = raw
        campaign = real.get_campaign(campaign_id)
        assert campaign["name"] == cleaned  # storage still never holds markup
        assert campaign["nameExact"] is exact, raw


# ------------------------------------------------------------------ #127: an old page's scalar owner


class _Pages:
    def __init__(self):
        self.ids: list[str] = []

    def add(self, **data) -> str:
        page_id = f"page_r5_{TAG}_{len(self.ids)}"
        stamp = now_ms()
        with db_conn() as conn:
            conn.execute(
                text("INSERT INTO entities (type,id,data_json,deleted,created_at,created_by,last_modified) "
                     "VALUES ('pages',:id,:data,false,:stamp,NULL,:stamp)"),
                {"id": page_id, "data": json_dumps({"id": page_id, **data}), "stamp": stamp},
            )
        self.ids.append(page_id)
        return page_id

    def import_page(self, facebook_id: str, name: str):
        with db_conn() as conn:
            result = meta._ensure_import_page(conn, {"metaPageId": facebook_id, "metaPageName": name})
        self.ids.append(result[0])
        return result


def _page(page_id: str) -> dict:
    with db_conn() as conn:
        raw = conn.execute(text("SELECT data_json FROM entities WHERE type='pages' AND id=:id"), {"id": page_id}).scalar()
    return json_loads(raw)


@pytest.fixture()
def pages():
    made = _Pages()
    yield made
    with db_conn() as conn:
        for page_id in set(made.ids):
            conn.execute(text("DELETE FROM entities WHERE type='pages' AND id=:id"), {"id": page_id})


def test_an_old_page_owned_through_its_scalar_customer_id_is_not_taken_by_name(pages):
    name = f"Al Noor {TAG}"
    owned = pages.add(name=name, customerId="cust_r5_owner")  # the old format: no customerIds list
    older = pages.add(name=f"{name} older", customer="cust_r5_owner")  # older still
    for page_id, page_name in ((owned, name), (older, f"{name} older")):
        local_id, _local_name, created = pages.import_page(_meta_number("61"), page_name)
        assert created is True and local_id != page_id  # a fresh ownerless page, as for any owned page
        assert "metaPageId" not in _page(page_id) and "metaImportState" not in _page(page_id)
        assert _page(local_id)["metaImportState"] == "needs_owner"


def test_a_present_customer_ids_list_still_decides_even_when_empty(pages):
    name = f"Al Huda {TAG}"
    released = pages.add(name=name, customerIds=[], customerId="cust_r5_gone")  # the owner was removed
    facebook_id = _meta_number("61")
    local_id, _local_name, created = pages.import_page(facebook_id, name)
    assert (local_id, created) == (released, False)
    assert _page(released)["metaPageId"] == facebook_id
    assert _page(released)["metaImportState"] == "needs_owner"


def test_a_page_found_by_its_facebook_id_with_a_scalar_owner_is_complete(pages):
    facebook_id = _meta_number("61")
    page_id = pages.add(name=f"Al Amal {TAG}", customerId="cust_r5_owner", metaPageId=facebook_id)
    local_id, _local_name, created = pages.import_page(facebook_id, f"Al Amal {TAG}")
    assert (local_id, created) == (page_id, False)
    assert _page(page_id)["metaImportState"] == "complete"  # it has an owner: not needs_owner


# ------------------------------------------------------------------ #133: an open-ended budget on a degraded pass


def _snapshot(meta_id: str, **overrides) -> dict:
    """A healthy read of an ad set with a 50.00 daily budget and no end date (open-ended)."""
    stamp = "2026-09-20T12:00:00Z"
    snap = {
        "metaLinkState": "linked", "metaLinkVersion": 1, "metaAdId": meta_id, "metaAdName": f"R5 {meta_id}",
        "metaAdSetId": "222222222222222", "metaAdSetName": "R5 ad set",
        "metaCampaignId": "333333333333333", "metaCampaignName": "R5 campaign",
        "metaAdAccountId": ACCOUNT, "metaCurrency": "USD", "metaConfiguredStatus": "ACTIVE",
        "metaEffectiveStatus": "ACTIVE", "metaBudgetSource": "adset", "metaDailyBudgetMinor": 5000,
        "metaLifetimeBudgetMinor": 0, "metaTotalBudgetMinor": 0, "metaTotalBudgetKind": "open_ended",
        "metaBudgetRemainingMinor": 4200, "metaTotalRemainingBudgetMinor": 0,
        "metaStartTime": "2026-09-20T00:00:00Z", "metaEndTime": "", "metaDurationDays": 0,
        "metaSpend": 5.0, "metaSpendMinor": 500, "metaReach": 10, "metaImpressions": 20, "metaClicks": 1,
        "metaActions": [], "metaSyncedAt": stamp, "metaLastAttemptAt": stamp, "metaSyncError": "",
        "metaSyncErrorCode": "", "metaSyncFailureCount": 0, "metaNextSyncAt": now_ms() + 900_000, "metaUnlinkedAt": "",
        "metaMediaVersion": meta._META_MEDIA_VERSION,
    }
    snap.update(overrides)
    return snap


def _apply(ad_id: str, snapshot: dict):
    return meta.apply_meta_snapshot(ad_id, snapshot, actor_id=None, actor_name="Meta automatic sync",
                                    expected_last_modified=None, operation_id=None, action="automatic_sync")


def _stored_ad(ad_id: str) -> dict:
    with db_conn() as conn:
        raw = conn.execute(text("SELECT data_json FROM entities WHERE type='ads' AND id=:id"), {"id": ad_id}).scalar()
    return json_loads(raw)


def test_a_degraded_pass_keeps_an_open_ended_daily_budget():
    ad_id = f"ad_r5_meta_{TAG}"
    meta_id = _meta_number("1307")
    stamp = now_ms()
    with db_conn() as conn:
        conn.execute(
            text("INSERT INTO entities (type,id,data_json,deleted,created_at,created_by,last_modified) "
                 "VALUES ('ads',:id,:data,false,:stamp,NULL,:stamp)"),
            {"id": ad_id, "stamp": stamp, "data": json_dumps({
                "id": ad_id, "recordType": "ad", "status": "Active", "amountUSD": 100, "customerId": f"cust_r5_{TAG}",
                "startDate": "2026-09-20", "_created": stamp, "_lastModified": stamp, "_deleted": False})},
        )
    try:
        _apply(ad_id, _snapshot(meta_id))
        before = _stored_ad(ad_id)
        assert before["metaDailyBudgetMinor"] == 5000 and before["metaTotalBudgetKind"] == "open_ended"
        history = len(before.get("metaChangeHistory") or [])

        # get_ad_snapshot after the slim fallback with the ad set and campaign reads failing.
        degraded = _snapshot(meta_id, metaAdSetName="", metaCampaignName="", metaStartTime="",
                             metaDailyBudgetMinor=0, metaTotalBudgetKind="", metaBudgetSource="campaign",
                             metaBudgetRemainingMinor=0)
        _entity, _replayed, changes = _apply(ad_id, degraded)
        stored = _stored_ad(ad_id)
        assert stored["metaDailyBudgetMinor"] == 5000, "the degraded pass wiped the daily budget"
        assert stored["metaTotalBudgetKind"] == "open_ended" and stored["metaBudgetSource"] == "adset"
        assert stored["metaTotalBudgetMinor"] == 0 and stored["metaTotalRemainingBudgetMinor"] == 0
        assert stored["metaBudgetRemainingMinor"] == 4200
        assert [row["field"] for row in changes if "budget" in row["field"].lower()] == []
        assert len(stored.get("metaChangeHistory") or []) == history  # no false history row

        # The next healthy pass has nothing to undo either.
        _entity, _replayed, changes = _apply(ad_id, _snapshot(meta_id))
        assert [row["field"] for row in changes if "budget" in row["field"].lower()] == []
        assert len(_stored_ad(ad_id).get("metaChangeHistory") or []) == history
    finally:
        with db_conn() as conn:
            conn.execute(text("DELETE FROM entities WHERE type='ads' AND id=:id"), {"id": ad_id})
            conn.execute(text("DELETE FROM audit_logs WHERE resource_id=:id"), {"id": ad_id})
