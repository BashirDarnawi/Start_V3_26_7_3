"""Bug hunt (November 2026): an empty Meta insights answer after delivery on an ad account that does
not bill in USD.

The results sync treats an all-zero insights answer that comes after Meta confirmed delivery of THIS
campaign as unknown (review loop r1 #10), but it only knew that delivery through ``spendConfirmedAt``,
which a non-USD account never gets (its spend is kept apart as ``rawSpendMinor``). So Meta's
``data: []`` on a EUR campaign that had spent overwrote the impressions and the raw spend with 0 and,
once delivery had ended, marked the ad ``neverDelivered``: the customer was promised the full amount
back, and a reviewer's plain stop (no amount, no admin override) returned the whole payment, past the
"this ad account does not bill in USD" gate.

Meta is faked: MetaAdsClient._request is replaced by FakeGraph (no network), so
meta_ads.get_campaign_results runs for real on top of it. Money comes from the real routes (wallet
top-up, create, submit, approve, stop, settle override). Every test makes its own users, requests and
Meta ids (unique per run) and removes the results rows and alerts it wrote.
"""

import copy
import os
import secrets
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent.parent))
os.environ.setdefault("DATABASE_URL", "sqlite+pysqlite:///:memory:")
os.environ.setdefault("ALBAYAN_META_BACKGROUND_SYNC", "false")

import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient
from sqlalchemy import text

import server.main as main_module
import server.meta_ads as meta_ads
from server import wallet_payments
from server.db import db_conn, init_db, json_dumps, json_loads, now_ms
from server.main import app
from server.security import PBKDF2_ITERATIONS_DEFAULT, hash_password, new_id
from server.systems.ads_studio import ad_campaign_actions as actions
from server.systems.ads_studio import studio_results
from server.systems.ads_studio import studio_results_sync as sync
from server.systems.ads_studio.ad_campaign_actions import REFUSE_SETTLE_NOT_USD, settle_plan
from server.systems.ads_studio.studio_results import RESULTS_TYPE, derive_display_stage, results_id
from server.systems.ads_studio.studio_settings import DEFAULTS
from server.wallet_payments import wallet_ledger_rows

TAG = secrets.token_hex(4)
PASSWORD = "BugHuntNonUsdNeverDelivered123!"
_HASH = hash_password(PASSWORD, iterations=PBKDF2_ITERATIONS_DEFAULT)
client = TestClient(app, headers={"Origin": "http://testserver"})
CAMPAIGNS = "adCampaignRequests"
CUSTOMER_PERMISSIONS = {CAMPAIGNS: ["viewOwn", "add", "editOwn", "deleteOwn", "submitOwn", "stopOwn"]}
PREFIX = f"bhnud_{TAG}_"
ACCOUNT = "7791" + f"{int(TAG, 16) % 10**8:08d}"
PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR42mP4//8/AAX+Av4zEpUUAAAAAElFTkSuQmCC"
UTC = timezone.utc
T0 = datetime(2027, 3, 10, 10, 0, tzinfo=UTC)  # Wednesday, 12:00 in Tripoli
SETTINGS = copy.deepcopy(DEFAULTS)  # neverDeliveredImmediate: true (the default)
_counter = [0]


def _uid(label: str) -> str:
    _counter[0] += 1
    return f"{PREFIX}{_counter[0]:04d}_{label}"


def _meta_id() -> str:
    _counter[0] += 1
    return f"1214{int(TAG, 16) % 10**6:06d}{_counter[0]:05d}"


def _iso(moment: datetime) -> str:
    return moment.astimezone(UTC).isoformat().replace("+00:00", "Z")


# ------------------------------------------------------------------ fake Meta

class FakeGraph:
    """Meta's Graph API as MetaAdsClient._request sees it: campaigns, their ads, ad sets and insights.
    ``insights``: True (one lifetime row), "empty" (the edge answers ``data: []``)."""

    def __init__(self):
        self.campaigns: dict[str, dict] = {}

    def add(self, meta_id: str, **fields) -> str:
        self.campaigns[meta_id] = {
            "account": ACCOUNT, "status": "ACTIVE", "ads": ("PAUSED",), "adset_ends": ("",), "stop_time": "",
            "spend": "12.34", "impressions": 4321, "reach": 3000, "clicks": 77, "currency": "EUR", "insights": True,
            "name": f"ALB-S-TEST{meta_id[-4:]} · Spring offer", **fields,
        }
        return meta_id

    def set(self, meta_id: str, **fields) -> None:
        self.campaigns[meta_id].update(fields)

    def request(self, method, path, *, params=None, data=None, access_token=None, use_headroom=False):
        params = dict(params or {})
        combined = "ads.limit" in str(params.get("fields") or "")
        meta_id, _, edge = path.partition("/")
        campaign = self.campaigns.get(meta_id)
        if campaign is None:
            raise meta_ads.MetaAdsError("not_found", "not found", provider_code="100.33")
        ads = [{"effective_status": status} for status in campaign["ads"]]
        adsets = [{"effective_status": "ACTIVE", **({"end_time": end} if end else {})} for end in campaign["adset_ends"]]
        row = {
            "spend": campaign["spend"], "impressions": str(campaign["impressions"]), "reach": str(campaign["reach"]),
            "clicks": str(campaign["clicks"]), "account_currency": campaign["currency"],
            "actions": [{"action_type": "onsite_conversion.messaging_conversation_started_7d", "value": "25"}],
        }
        insights = {"data": [row]} if campaign["insights"] is True else {"data": []}
        if edge == "ads":
            return {"data": ads}
        if edge == "adsets":
            return {"data": adsets}
        if edge == "insights":
            return insights
        core = {
            "id": meta_id, "name": campaign["name"], "account_id": campaign["account"], "status": campaign["status"],
            "effective_status": campaign["status"], "start_time": "2027-03-01T08:00:00+0000",
            **({"stop_time": campaign["stop_time"]} if campaign["stop_time"] else {}),
        }
        if combined:
            core.update({"ads": {"data": ads}, "adsets": {"data": adsets}, "insights": insights})
        return core


# ------------------------------------------------------------------ people, requests, cleanup

def _insert_user(label: str, role: str, permissions: dict) -> dict:
    stamp = now_ms()
    user_id = new_id("bhnud_user")
    email = f"bug-hunt-nonusd-{label}-{TAG}@tests.albayanhub.com"
    with db_conn() as conn:
        conn.execute(
            text(
                "INSERT INTO users (id,name,email,role,permissions_json,password_hash,password_salt,"
                "password_algo,password_iterations,deleted,created_at,created_by,last_modified) "
                "VALUES (:id,:name,:email,:role,:permissions,:hash,:salt,:algo,:iterations,false,:stamp,NULL,:stamp)"
            ),
            {"id": user_id, "name": f"Non-USD {label}", "email": email, "role": role,
             "permissions": json_dumps(permissions), "hash": _HASH.hash_hex, "salt": _HASH.salt_hex,
             "algo": _HASH.algo, "iterations": _HASH.iterations, "stamp": stamp},
        )
    response = client.post("/api/auth/login", json={"email": email, "password": PASSWORD})
    assert response.status_code == 200, response.text
    cookies = {"albayan_session": response.cookies.get("albayan_session")}
    client.cookies.clear()
    return {"id": user_id, "cookies": cookies}


@pytest.fixture(scope="module")
def people():
    init_db()
    return {
        "owner": _insert_user("owner", "Employee", {CAMPAIGNS: ["viewOwn", "add", "editOwn", "submitOwn"]}),
        "admin": _insert_user("admin", "Admin", {}),
        "reviewer": _insert_user("reviewer", "Employee", {CAMPAIGNS: ["view", "review"]}),
    }


@pytest.fixture(autouse=True)
def _no_rate_limits(monkeypatch):
    """The money flow below makes several changes quickly; each route's own limit is tested elsewhere."""
    monkeypatch.setattr(wallet_payments, "_rate_limit", lambda *a, **k: None)
    monkeypatch.setattr(main_module, "_enforce_ad_campaign_mutation_rate", lambda user: None)


@pytest.fixture
def seeded():
    """The request ids a test wrote: their results rows and alerts go afterwards, and the requests
    inserted straight into the table (never through the money routes) go too."""
    written: list[str] = []
    inserted: list[str] = []
    yield {"written": written, "inserted": inserted}
    with db_conn() as conn:
        for campaign_id in written + inserted:
            conn.execute(text("DELETE FROM entities WHERE type = :t AND id = :id"),
                         {"t": RESULTS_TYPE, "id": results_id(campaign_id)})
        for campaign_id in inserted:
            conn.execute(text("DELETE FROM entities WHERE type = :t AND id = :id"), {"t": CAMPAIGNS, "id": campaign_id})
        conn.execute(text("DELETE FROM entities WHERE type = 'studioAlerts' AND (data_json LIKE :a OR data_json LIKE :b)"),
                     {"a": f"%{PREFIX}%", "b": f"%{ACCOUNT}%"})


@pytest.fixture
def meta(monkeypatch, people):
    fake = FakeGraph()
    monkeypatch.setenv("ALBAYAN_META_ACCESS_TOKEN", f"nonusd-token-{TAG}-never-leaks")
    monkeypatch.setenv("ALBAYAN_META_APP_SECRET", f"nonusd-secret-{TAG}-never-leaks")
    monkeypatch.setenv("ALBAYAN_META_AD_ACCOUNT_IDS", ACCOUNT)
    monkeypatch.setenv("ALBAYAN_META_BACKGROUND_SYNC", "false")
    monkeypatch.setattr(meta_ads.MetaAdsClient, "_request",
                        lambda self, method, path, **kwargs: fake.request(method, path, **kwargs))
    monkeypatch.setattr(meta_ads, "meta_lane_pause_seconds", lambda lane="admin", subject="": 0)
    return fake


def _insert_request(seeded: dict, owner: dict, meta_id: str, **data) -> str:
    """An Approved request the desk linked to ``meta_id`` on the EUR ad account (as the link step writes it)."""
    campaign_id = _uid("cmp")
    stamp = now_ms()
    body = {
        "id": campaign_id, "createdBy": owner["id"], "_created": stamp, "_lastModified": stamp, "_deleted": False,
        "status": "Approved", "name": f"Spring offer {campaign_id[-4:]}", "startDate": "2027-03-01",
        "endDate": "2027-03-20", "budgetMinorUSD": 3000, "budgetType": "lifetime", "totalBudgetMinorUSD": 3000,
        "paidMinorUSD": 3000, "creativeImages": [PNG], "submittedAt": "2027-02-27T08:00:00Z",
        "approvedBy": "staff_x", "reviewedBy": "staff_x", "metaCampaignId": meta_id,
        "metaAdAccountId": f"act_{ACCOUNT}", "publishStatus": "meta_review", "linkedAt": "2027-03-01T09:00:00Z",
        "linkedBy": "staff_x", "studioRef": "ALB-S-NONUSD01", "metaLinkResult": {"metaCurrency": "EUR", "warnings": []},
        **data,
    }
    with db_conn() as conn:
        conn.execute(
            text("INSERT INTO entities (type,id,data_json,deleted,created_at,created_by,last_modified) "
                 "VALUES (:type,:id,:data,false,:stamp,:owner,:stamp)"),
            {"type": CAMPAIGNS, "id": campaign_id, "data": json_dumps(body), "stamp": stamp, "owner": owner["id"]},
        )
    seeded["inserted"].append(campaign_id)
    return campaign_id


def _row(campaign_id: str) -> dict:
    with db_conn() as conn:
        raw = conn.execute(text("SELECT data_json FROM entities WHERE type = :t AND id = :id"),
                           {"t": RESULTS_TYPE, "id": results_id(campaign_id)}).scalar()
    return json_loads(raw) if raw else {}


def _sync(campaign_id: str, now: datetime) -> dict:
    outcome = sync.sync_campaign(campaign_id, now, settings=SETTINGS)
    assert outcome["outcome"] == "synced", outcome
    return outcome


def _request_of(campaign_id: str) -> dict:
    with db_conn() as conn:
        return studio_results.load_request(conn, campaign_id)


# ------------------------------------------------------------------ money steps (the real routes)

def _last_modified(campaign_id: str) -> int:
    with db_conn() as conn:
        return int(conn.execute(text("SELECT last_modified FROM entities WHERE type = :t AND id = :id"),
                                {"t": CAMPAIGNS, "id": campaign_id}).scalar())


def _campaign_data(campaign_id: str) -> dict:
    with db_conn() as conn:
        raw = conn.execute(text("SELECT data_json FROM entities WHERE type = :t AND id = :id"),
                           {"t": CAMPAIGNS, "id": campaign_id}).scalar()
    return json_loads(raw)


def _force(campaign_id: str, **fields) -> None:
    """Write fields straight into a request row, as the desk's link step leaves them."""
    with db_conn() as conn:
        row = conn.execute(text("SELECT data_json, last_modified FROM entities WHERE type = :t AND id = :id"),
                           {"t": CAMPAIGNS, "id": campaign_id}).mappings().first()
        data = {**json_loads(row["data_json"]), **fields}
        modified = max(now_ms(), int(row["last_modified"]) + 1)
        data["_lastModified"] = modified
        conn.execute(text("UPDATE entities SET data_json = :d, last_modified = :m WHERE type = :t AND id = :id"),
                     {"d": json_dumps(data), "m": modified, "t": CAMPAIGNS, "id": campaign_id})


def _approved_and_paid(people: dict, seeded: dict, budget: int = 3000) -> tuple[dict, str]:
    """A customer whose request the reviewer approved: the approval captured ``budget`` from the wallet."""
    from server.operations import _business_today  # a fixed date expires: the submit refuses a past start

    user = _insert_user(f"customer-{_uid('c')}", "Employee", CUSTOMER_PERMISSIONS)
    bought = client.post("/api/subscriptions/purchase", json={"serviceId": "ad_maker", "idempotencyKey": _uid("sub-key")},
                         cookies=user["cookies"])
    assert bought.status_code == 200, bought.text
    topped = client.post("/api/wallet/top-ups", json={"userId": user["id"], "amountMinor": budget, "currency": "USD",
                                                      "idempotencyKey": _uid("topup-key")},
                         cookies=people["admin"]["cookies"])
    assert topped.status_code == 200, topped.text
    start = _business_today() + timedelta(days=60)
    campaign_id = _uid("wcmp")
    created = client.post(f"/api/collections/{CAMPAIGNS}", json={"id": campaign_id, "data": {
        "name": f"Ad {campaign_id}", "objective": "messages", "platforms": ["facebook", "instagram"],
        "pageName": "Non-USD Test Page", "primaryText": "Message us for this week's offer.", "headline": "Weekly offer",
        "description": "Non-USD test.", "callToAction": "Send Message", "destination": "https://wa.me/218910000000",
        "locations": ["Tripoli, Libya"], "ageMin": 18, "ageMax": 55, "genders": ["all"], "languages": ["Arabic"],
        "interests": ["Shopping"], "startDate": start.isoformat(), "endDate": (start + timedelta(days=10)).isoformat(),
        "budgetMinorUSD": budget, "budgetType": "lifetime", "notes": "", "specialAdCategories": ["none"],
        "creativeImages": [PNG], "creativeAssetIds": [],
    }}, cookies=user["cookies"])
    assert created.status_code == 200, created.text
    seeded["written"].append(campaign_id)
    submitted = client.post(f"/api/ad-studio/campaigns/{campaign_id}/submit", json={
        "expectedLastModified": _last_modified(campaign_id), "operationId": _uid("submit-op"),
    }, cookies=user["cookies"])
    assert submitted.status_code == 200, submitted.text
    approved = client.post(f"/api/ad-studio/campaigns/{campaign_id}/review", json={
        "expectedLastModified": _last_modified(campaign_id), "decision": "Approved", "note": "",
        "operationId": _uid("review-op"), "reviewReasonCode": "",
    }, cookies=people["reviewer"]["cookies"])
    assert approved.status_code == 200, approved.text
    return user, campaign_id


def _stop(cookies: dict, campaign_id: str, refund: int | None = None):
    body = {"expectedLastModified": _last_modified(campaign_id), "operationId": _uid("stop-op"), "reason": "test"}
    if refund is not None:
        body["refundMinorUSD"] = refund
    return client.post(f"/api/ad-studio/campaigns/{campaign_id}/stop", json=body, cookies=cookies)


def _override(cookies: dict, campaign_id: str, **body):
    payload = {"expectedLastModified": _last_modified(campaign_id), "operationId": _uid("override-op"), **body}
    return client.post(f"/api/ad-studio/campaigns/{campaign_id}/settle-override", json=payload, cookies=cookies)


def _refunds(user_id: str) -> list[dict]:
    with db_conn() as conn:
        rows = wallet_ledger_rows(conn, user_id)
    return [row for row in rows if str(row.get("idempotencyKey") or "").startswith("stoprefund:")]


def _available(user: dict) -> int:
    summary = client.get("/api/studio/wallet/summary", cookies=user["cookies"])
    assert summary.status_code == 200, summary.text
    return int(summary.json()["usd"]["availableMinor"])


# ------------------------------------------------------------------ the sync's own rule (PURE)

META_X = "121400000000555"


def _empty_read() -> dict:
    """What meta_ads.get_campaign_results returns when Meta's insights edge answers ``data: []``."""
    return {"campaignId": META_X, "accountId": "123", "name": "ALB-S-TEST · offer", "effectiveStatus": "PAUSED",
            "stopTime": None, "adStatusCounts": {"PAUSED": 1}, "anyAdDelivering": False, "adsetEndTime": "",
            "reviewFeedback": "", "currency": "", "insightsState": "ok", "spendMinor": 0, "impressions": 0,
            "reach": 0, "clicks": 0, "resultType": "", "resultCount": 0}


def _eur_request() -> dict:
    return {"id": "cmp_eur", "ownerId": "", "status": "Approved", "startDate": "2027-03-01", "endDate": "2027-03-17",
            "metaCampaignId": META_X, "metaAdAccountId": "act_123", "metaLinkResult": {"metaCurrency": "EUR"},
            "paidMinorUSD": 3000, "spendMinorUSD": 0}


def _eur_row(now: datetime, **extra) -> dict:
    """What the sync stored from Meta's read once delivery ended: EUR 12.34 for 4,321 impressions, kept
    apart from USD (no spendMinorUSD, no spendConfirmedAt, no final read), flagged currency_mismatch."""
    return {"campaignId": "cmp_eur", "metaCampaignId": META_X, "metaAdAccountId": "act_123", "currency": "EUR",
            "spendMinorUSD": 0, "spendConfirmedAt": None, "rawSpendMinor": 1234, "rawSpendCurrency": "EUR",
            "lifetimeImpressions": 4321, "impressions": 4321, "reach": 3000, "clicks": 77, "insightsState": "ok",
            "lastSyncedAt": _iso(now - timedelta(days=1)), "syncState": "error", "lastErrorCode": "currency_mismatch",
            "neverDelivered": False, "adStatusCounts": {"PAUSED": 1}, "campaignEffectiveStatus": "PAUSED",
            "deliveryEndedAt": _iso(now - timedelta(hours=50)), "settleReadDueAt": _iso(now - timedelta(hours=2)),
            "driftWatchUntil": _iso(now - timedelta(hours=50) + timedelta(days=28)), **extra}


def test_an_empty_answer_after_non_usd_delivery_is_unknown_never_a_full_refund():
    """Before: an empty answer after a EUR campaign spent read as "never delivered", and the settle returned it all."""
    now = datetime(2027, 3, 20, 10, 0, tzinfo=UTC)
    request = _eur_request()
    previous = _eur_row(now)
    fields, facts = sync.fields_after_read(previous, request, _empty_read(), now, SETTINGS)
    assert fields["insightsState"] == "unavailable"
    for kept in ("lifetimeImpressions", "impressions", "reach", "clicks", "rawSpendMinor", "rawSpendCurrency"):
        assert kept not in fields, kept  # the numbers Meta gave for this campaign stay
    assert fields.get("neverDelivered") is not True and facts["drift"] is None
    assert (fields["syncState"], fields["lastErrorCode"]) == ("error", "currency_mismatch")
    # Still one read a day: a non-USD account never gives a final read that would wait for better numbers.
    assert fields["settleReadAt"] is None and fields["nextSyncAt"] == _iso(now + timedelta(days=1))
    row = {**previous, **fields}
    shown = derive_display_stage(request, row, now)
    assert shown["stage"] == 10 and shown["variant"] != "never_delivered" and shown["moneyKey"] != "full_return"
    with pytest.raises(HTTPException) as refused:
        settle_plan(request, row, 3000, None, now, SETTINGS["settlement"])
    assert refused.value.status_code == 409 and str(refused.value.detail).startswith(REFUSE_SETTLE_NOT_USD)


def test_a_non_usd_campaign_that_never_delivered_still_reads_never_delivered():
    """Kept (D28): zeros with no delivery ever read for this campaign still mean "never delivered" in any currency."""
    now = datetime(2027, 3, 20, 10, 0, tzinfo=UTC)
    request = _eur_request()
    for earlier in ({"rawSpendMinor": 0, "lifetimeImpressions": 0, "impressions": 0, "reach": 0, "clicks": 0},
                    {"rawSpendMinor": None, "rawSpendCurrency": "", "lifetimeImpressions": None, "impressions": None,
                     "reach": None, "clicks": None, "insightsState": "never"}):
        fields, _facts = sync.fields_after_read(_eur_row(now, **earlier), request, _empty_read(), now, SETTINGS)
        assert fields["insightsState"] == "ok" and fields["rawSpendMinor"] == 0, earlier
        assert fields["lifetimeImpressions"] == 0 and fields["neverDelivered"] is True, earlier
        assert "spendConfirmedAt" not in fields and fields["settleReadAt"] is None, earlier


# ------------------------------------------------------------------ through the real sync and the real stop

def test_a_non_usd_campaign_keeps_its_numbers_and_daily_reads_through_empty_answers(meta, people, seeded):
    """Before: the sync wrote 0 impressions, raw spend 0 and neverDelivered over a EUR campaign that had spent."""
    meta_id = meta.add(_meta_id())
    campaign_id = _insert_request(seeded, people["owner"], meta_id, endDate="2027-03-05")  # delivery has ended
    _sync(campaign_id, T0)
    first = _row(campaign_id)
    assert (first["rawSpendMinor"], first["rawSpendCurrency"], first["lifetimeImpressions"]) == (1234, "EUR", 4321)
    assert first["neverDelivered"] is False and first["spendConfirmedAt"] is None
    settle_due = T0 + timedelta(hours=48)
    assert first["nextSyncAt"] == _iso(settle_due)

    meta.set(meta_id, insights="empty")  # Meta's insights edge now answers data: []
    _sync(campaign_id, settle_due)
    row = _row(campaign_id)
    assert row["insightsState"] == "unavailable" and row["neverDelivered"] is False
    assert (row["rawSpendMinor"], row["rawSpendCurrency"]) == (1234, "EUR")
    assert (row["lifetimeImpressions"], row["impressions"], row["reach"], row["clicks"]) == (4321, 4321, 3000, 77)
    assert row["spendMinorUSD"] == 0 and row["spendConfirmedAt"] is None and row["settleReadAt"] is None
    assert row["lastErrorCode"] == "currency_mismatch"
    shown = derive_display_stage(_request_of(campaign_id), row, settle_due)
    assert shown["stage"] == 10 and shown["variant"] != "never_delivered" and shown["moneyKey"] != "full_return"
    # Still one read a day (never every 30 minutes for a final read a non-USD account never gives).
    assert row["nextSyncAt"] == _iso(settle_due + timedelta(days=1))

    # Meta answers again: its real numbers land as before.
    meta.set(meta_id, insights=True, spend="12.50", impressions=4400)
    _sync(campaign_id, T0 + timedelta(days=3))
    back = _row(campaign_id)
    assert back["insightsState"] == "ok" and (back["rawSpendMinor"], back["lifetimeImpressions"]) == (1250, 4400)
    assert back["neverDelivered"] is False

    # Empty again on the last day of the drift watch: the numbers stay and the reads end there.
    meta.set(meta_id, insights="empty")
    _sync(campaign_id, T0 + timedelta(days=28))
    last = _row(campaign_id)
    assert last["insightsState"] == "unavailable" and last["neverDelivered"] is False
    assert (last["rawSpendMinor"], last["lifetimeImpressions"]) == (1250, 4400)
    assert last["nextSyncAt"] is None


def test_a_plain_staff_settle_after_an_empty_answer_on_a_non_usd_account_still_needs_the_override(
        meta, people, seeded, monkeypatch):
    """Before: after one empty answer, a reviewer's plain stop of a EUR ad that had spent refunded the whole $30."""
    user, campaign_id = _approved_and_paid(people, seeded)
    now = datetime.now(UTC).replace(microsecond=0)
    ended = now - timedelta(hours=60)  # Meta's ad set end time: delivery ended there
    meta_id = meta.add(_meta_id(), adset_ends=(ended.strftime("%Y-%m-%dT%H:%M:%S+0000"),))
    _force(campaign_id, metaCampaignId=meta_id, metaAdAccountId=f"act_{ACCOUNT}", publishStatus="meta_review",
           studioRef="ALB-S-NONUSD02", linkedAt=_iso(ended - timedelta(days=5)),
           metaLinkResult={"metaCurrency": "EUR", "warnings": []})
    _sync(campaign_id, ended + timedelta(hours=1))
    first = _row(campaign_id)
    assert (first["rawSpendMinor"], first["lifetimeImpressions"], first["neverDelivered"]) == (1234, 4321, False)
    assert first["deliveryEndedAt"] == _iso(ended)

    meta.set(meta_id, insights="empty")
    _sync(campaign_id, now - timedelta(hours=1))  # after settleReadDueAt (ended + 48 h)

    monkeypatch.setattr(actions, "utc_now", lambda: now)
    refused = _stop(people["reviewer"]["cookies"], campaign_id)  # no amount: the default would be the cap
    assert refused.status_code == 409 and refused.json()["detail"].startswith(REFUSE_SETTLE_NOT_USD), refused.text
    assert _campaign_data(campaign_id)["status"] == "Approved"
    assert _refunds(user["id"]) == [] and _available(user) == 0
    row = _row(campaign_id)
    assert row["neverDelivered"] is False and (row["rawSpendMinor"], row["lifetimeImpressions"]) == (1234, 4321)

    # Only the audited admin override settles it, on the spend the owner read in Ads Manager.
    lifted = _override(people["admin"]["cookies"], campaign_id, refundMinorUSD=1600,
                       reason="Account bills in EUR; spend read in Ads Manager by the owner")
    assert lifted.status_code == 200, lifted.text
    data = lifted.json()["data"]
    assert data["settleBasis"] == "override" and data["refundMinorUSD"] == 1600
    assert len(_refunds(user["id"])) == 1 and _available(user) == 1600
