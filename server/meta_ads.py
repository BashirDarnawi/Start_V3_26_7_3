"""Read-only Meta Marketing API integration for Albayan ads.

The integration deliberately keeps Meta's live delivery facts in dedicated
``meta*`` fields.  It never rewrites Albayan's customer, receipt, payment,
exchange-rate, or accounting status fields.

Its one write to an ad object is the Albayan Studio link step's campaign rename
(owner decision D26, ``MetaAdsClient.rename_campaign``), used only when the stored
token reading shows ``ads_management``.
"""

from __future__ import annotations

import base64
import contextvars
import hashlib
import hmac
import ipaddress
import json
import math
import os
import re
import socket
import threading
import time
import unicodedata
from contextlib import contextmanager, nullcontext
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from decimal import Decimal, InvalidOperation, ROUND_HALF_UP
from typing import Any, Callable
from urllib.parse import urljoin, urlsplit

import httpx
from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException, Query, Request, Response
from pydantic import BaseModel, Field
from sqlalchemy import text
from sqlalchemy.exc import IntegrityError

from . import meta_connection
from .db import db_conn, get_engine, json_dumps, json_field_sql, json_fields_select_sql, json_loads, now_ms
from .entity_projection import _without_inline_media
from .operations import assert_financial_period_open, financial_period_is_closed
from .rate_limiter import check_rate_limit
from .security import constant_time_equal, new_id


_META_ID_RE = re.compile(r"^[0-9]{1,40}$")
_LOCAL_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.:-]{0,79}$")
_GRAPH_VERSION_RE = re.compile(r"^v[0-9]{1,2}\.[0-9]{1,2}$")
_TRUE_VALUES = {"1", "true", "yes", "on"}
_META_WRITE_LOCK = threading.RLock()
_META_DISCOVERY_LOCK = threading.Lock()
_META_DUE_SYNC_LOCK = threading.Lock()
_META_PAGE_NAME_BACKFILL_LOCK = threading.Lock()
_META_MEDIA_ARCHIVE_LOCK = threading.Lock()
_META_REMOTE_BACKOFF_LOCK = threading.Lock()
_META_REMOTE_REQUEST_LOCK = threading.Lock()
# Page access tokens for Social Studio: process memory only, 50-minute TTL.
_PAGE_TOKEN_CACHE: dict[str, tuple[str, float]] = {}
_PAGE_TOKEN_LOCK = threading.Lock()
_PAGE_TOKEN_TTL_SECONDS = 50 * 60
_META_REMOTE_BACKOFF_UNTIL = 0.0
_META_REMOTE_BACKOFF_REASON = ""
_META_REMOTE_USAGE_PERCENT = 0
_META_LAST_REMOTE_REQUEST_MONOTONIC = 0.0
_META_LAST_REMOTE_REQUEST_AT = ""
_META_PROVIDER_STATE_REFRESH_LOCK = threading.Lock()
_META_PROVIDER_STATE_REFRESHED_AT = 0.0
# Meta call lanes (PLAN P3-00a-c). Each lane has its own request lock, pacing clock and back-off
# record, so a slow or limited lane never holds up another one:
#   admin          Albayan Manager (sync, discovery, funds, link, rename): every caller from before
#                  the lanes. Its record is the _META_REMOTE_* state above, with today's behaviour.
#   studio_results Albayan Studio results reads: an ads limit parks only the ad account it names.
#   page           Social Studio replies, posts and page reads: a page limit parks only that page.
# App-wide signals (codes 4/17/613, x-app-usage, usage types Albayan does not know) pause every lane.
META_LANES = ("admin", "studio_results", "page")
_META_LANE_CONTEXT: contextvars.ContextVar[tuple[str, str] | None] = contextvars.ContextVar(
    "albayan_meta_lane", default=None
)
_META_ADS_CODES = frozenset({"80000", "80003", "80004", "80014"})
# Code 613 with one of these subcodes is an ad account's own limit (too many changes or reads on
# that account), so it is ads-scoped like the 80xxx ads codes; a plain 613 stays app-wide.
_META_ADS_613_SUBCODES = frozenset({"1487742", "1487632", "1487225", "5044001"})
_META_PAGE_CODES = frozenset({"32", "80001", "80002", "80006"})
# X-Business-Use-Case-Usage types (Meta's rate-limiting page); any other type counts as app-wide.
_META_ADS_USAGE_TYPES = frozenset({"ads_insights", "ads_management", "custom_audience"})
_META_PAGE_USAGE_TYPES = frozenset({"pages", "instagram", "messenger"})
_META_LANE_MAX_PARKS = 200
_META_LANE_REPORT_MAX_PARKS = 50
_META_LANE_STATE_ID = "lanes"  # metaProviderState/"lanes", beside metaProviderState/"global" (the admin lane)
_META_LANE_STATE_REFRESH_LOCK = threading.Lock()
_META_LANE_STATE_REFRESHED_AT = 0.0
_META_PARK_KEY_RE = re.compile(r"[0-9a-f]{24}")
# A stored pause or park row that another lane or process wrote between the read and the write
# (the version check's 409, or two first inserts) is read again and merged: at most this many tries.
_META_STATE_WRITE_ATTEMPTS = 3


class _MetaLaneState:
    """One lane other than admin: its request lock, pacing clock, last usage and parked objects.

    ``parks`` maps a park key (a hash of the lane and the object id; never the id itself) to
    ``{"until": monotonic seconds, "reason", "usagePercent", "object": the id's last 4 digits}``.
    Guarded by _META_REMOTE_BACKOFF_LOCK, like the admin record.
    """

    def __init__(self) -> None:
        self.request_lock = threading.Lock()
        self.last_request_monotonic = 0.0
        self.last_request_at = ""
        self.usage_percent = 0
        self.parks: dict[str, dict[str, Any]] = {}


_META_LANE_STATES: dict[str, _MetaLaneState] = {"studio_results": _MetaLaneState(), "page": _MetaLaneState()}
# An app-wide pause is always part of the admin pause (the admin record holds it, so every admin
# check sees it as before the lanes). This mark says until when the other lanes wait with it.
_META_APP_WIDE_UNTIL = 0.0
_META_APP_WIDE_REASON = ""
_META_IMPORT_STATE_TYPE = "metaImportState"
_META_IMPORT_STATE_ID = "automatic"
_META_PROVIDER_STATE_TYPE = "metaProviderState"
_META_PROVIDER_STATE_ID = "global"
_META_IMPORT_MAX_KNOWN_IDS = 100_000
# Meta Business Partner "active pages" qualification (Partner Center Path C):
# pages connected to the ad accounts with more than 100 USD spend in the last
# 90 days, measured against Meta's 500-page target tier.
_META_PARTNER_STATE_TYPE = "metaPartnerState"
_META_PARTNER_STATE_ID = "activePages"
_PARTNER_PAGE_SPEND_THRESHOLD_MINOR = 10_000
_PARTNER_ACTIVE_PAGES_TARGET = 500
_PARTNER_STATS_TTL_MS = 3 * 60 * 60 * 1000
# A scan that Meta limited or partially failed may be retried much sooner.
_PARTNER_STATS_PARTIAL_TTL_MS = 10 * 60 * 1000
_PARTNER_UNMATCHED_RESOLVE_LIMIT = 40
_PARTNER_AD_PAGE_MAP_LIMIT = 5_000
# Ads whose page could not be determined are remembered and not retried for a
# day, so unresolvable history can never exhaust the per-refresh budget.
_PARTNER_AD_PAGE_MISS_LIMIT = 2_000
_PARTNER_MISS_RETRY_MS = 24 * 60 * 60 * 1000
# A lookup that failed for a passing reason (5xx, timeout) is retried after about an hour.
_PARTNER_MISS_TRANSIENT_RETRY_MS = 60 * 60 * 1000
# Shown when an account's spend read stopped at its page cap (get_ad_spend_rows_90d ``truncated``).
_PARTNER_CAPPED_SCAN_NOTE = (
    "Meta has more ads with spend than one refresh reads, so some spend is not counted "
    "and the count may be lower than Meta's."
)
_META_PARTNER_LOCK = threading.Lock()
# Money Meta reports in each ad account (Meta Insights, admin read-only). One small
# GET per account; cached briefly so opening the dialog never re-reads Meta.
_META_FUNDS_LOCK = threading.Lock()
_META_FUNDS_CACHE: dict[str, Any] = {}
_META_FUNDS_TTL_MS = 5 * 60 * 1000
_META_FUNDS_ERROR_TTL_MS = 30 * 1000
_META_FUNDS_MAX_ACCOUNTS = 25
# A manual Refresh within this window is answered from the last read.
_META_FUNDS_MIN_REFRESH_MS = 30 * 1000
# The background worker re-reads the funds at most this often (sooner after a
# pause cut a read short), so the dialog has a recent reading even when Meta is
# pausing Albayan at the moment the owner opens it.
_META_FUNDS_WORKER_INTERVAL_S = 10 * 60
_META_FUNDS_WORKER_RETRY_S = 60
_META_FUNDS_WORKER_LAST = 0.0
_META_FUNDS_STATE_TYPE = "metaFundsState"
_META_FUNDS_STATE_ID = "accounts"
# Platform Meta health (P0-13, P0-14): one row per id ("webhookCounts", "token"),
# created_by NULL. Counts and sanitised token facts only; never a token or a secret.
_META_HEALTH_STATE_TYPE = "metaHealthState"
_WEBHOOK_COUNTS_ID = "webhookCounts"
# Signed webhook deliveries counted in memory by UTC day and "object.field",
# stored at most once a minute (best effort). No ids, texts or senders.
_WEBHOOK_COUNT_LOCK = threading.Lock()
_WEBHOOK_PENDING: dict[str, dict[str, int]] = {}
_WEBHOOK_LAST_FLUSH: float | None = None
_WEBHOOK_FLUSH_INTERVAL_S = 60
_WEBHOOK_OBJECTS = frozenset({"page", "instagram", "ad_account"})
_WEBHOOK_FIELD_RE = re.compile(r"[a-z][a-z0-9_]{0,59}")
_WEBHOOK_KEY_RE = re.compile(r"(?:page|instagram|ad_account|other)\.[a-z][a-z0-9_]{0,59}")
_WEBHOOK_DAY_RE = re.compile(r"[0-9]{4}-[0-9]{2}-[0-9]{2}")
_WEBHOOK_MAX_KEYS = 64
_WEBHOOK_DAYS_KEPT = 30
# Owner decision D26: Albayan Studio campaigns run on the same ad accounts and carry
# this code in their Meta campaign name. Manager's discovery, import and link skip them.
STUDIO_CAMPAIGN_CODE = "ALB-S-"
# Discovery's slim fallback read has no campaign names; at most this many are read
# per pass, and an ad whose campaign name stays unknown waits for the next pass.
_STUDIO_NAME_LOOKUPS_PER_PASS = 5
# The longest studio campaign name Albayan sends to Meta: a conservative bound for Meta's
# campaign name field (a studio name is "ALB-S-XXXXXXXX · " + a request name of at most 160
# characters, so today it never cuts).
STUDIO_CAMPAIGN_NAME_MAX = 255
# The permission the automatic rename on link needs (P0-09b; read from the stored token health).
STUDIO_RENAME_SCOPE = "ads_management"
# Albayan pauses itself at high usage BEFORE Meta refuses anything; that pause
# still leaves room for a few small reads the owner asked for.
_META_HEADROOM_MAX_USAGE_PERCENT = 95
# Funding type 20 is Meta's STORED_BALANCE (prepaid "available funds").
_META_STORED_BALANCE_TYPE = 20
# en-US amounts only (the read asks Meta for locale en_US): "1,234.56" or "200". A decimal
# comma ("200,50") or any other shape matches nothing, so the raw text is shown instead.
_FUNDS_NUMBER = r"(?<![0-9,.])((?:[0-9]{1,3}(?:,[0-9]{3})+|[0-9]+)(?:\.[0-9]{1,2})?)(?![0-9,.])"
_FUNDS_TEXT_AMOUNT_RE = re.compile(
    r"[$\u20ac\u00a3]\s?" + _FUNDS_NUMBER
    + r"|" + _FUNDS_NUMBER + r"\s?(?:USD|EUR|GBP|LYD)\b"
    + r"|\b(?:USD|EUR|GBP|LYD)\s?" + _FUNDS_NUMBER,
    re.IGNORECASE,
)
_META_MEDIA_VERSION = 7
_META_DISCOVERABLE_EFFECTIVE_STATUSES = (
    "ACTIVE",
    "PAUSED",
    "ADSET_PAUSED",
    "CAMPAIGN_PAUSED",
    "PENDING_REVIEW",
    "PREAPPROVED",
    "PENDING_BILLING_INFO",
    "IN_PROCESS",
    "WITH_ISSUES",
    "DISAPPROVED",
)


def _read_capped_response_body(response: httpx.Response, max_bytes: int) -> bytes | None:
    """Read a streamed HTTP response without ever retaining more than the cap.

    ``None`` means the declared or observed decoded body exceeded the limit.
    Content-Length is only an early rejection: the running byte count remains
    authoritative because compressed responses can expand while decoding.
    """
    try:
        declared_length = int(str(response.headers.get("content-length") or "0"))
    except (TypeError, ValueError, OverflowError):
        declared_length = 0
    if declared_length > max_bytes:
        return None
    body = bytearray()
    for chunk in response.iter_bytes():
        if len(body) + len(chunk) > max_bytes:
            return None
        body.extend(chunk)
    return bytes(body)


def _find_regain_minutes(node: Any, depth: int = 0) -> int:
    """Largest estimated_time_to_regain_access (minutes) in a usage header."""
    if depth > 4:
        return 0
    best = 0
    if isinstance(node, dict):
        for key, value in list(node.items())[:50]:
            if key == "estimated_time_to_regain_access":
                try:
                    best = max(best, int(float(value or 0)))
                except (TypeError, ValueError, OverflowError):
                    pass
            else:
                best = max(best, _find_regain_minutes(value, depth + 1))
    elif isinstance(node, list):
        for value in node[:50]:
            best = max(best, _find_regain_minutes(value, depth + 1))
    return best


def _find_usage_percent(node: Any, depth: int = 0) -> int:
    """Largest Meta usage percentage in any supported usage-header shape."""
    if depth > 5:
        return 0
    best = 0
    usage_keys = {"call_count", "total_cputime", "total_time", "acc_id_util_pct"}
    if isinstance(node, dict):
        for key, value in list(node.items())[:80]:
            if key in usage_keys:
                try:
                    best = max(best, int(math.ceil(float(value or 0))))
                except (TypeError, ValueError, OverflowError):
                    pass
            else:
                best = max(best, _find_usage_percent(value, depth + 1))
    elif isinstance(node, list):
        for value in node[:80]:
            best = max(best, _find_usage_percent(value, depth + 1))
    return min(max(best, 0), 100)


def _response_usage(response: Any) -> tuple[int, int]:
    """Return (highest usage percent, regain seconds) from Meta headers."""
    usage_percent = 0
    regain_minutes = 0
    for header in ("x-business-use-case-usage", "x-ad-account-usage", "x-app-usage"):
        raw = response.headers.get(header)
        if not raw:
            continue
        try:
            payload = json.loads(raw)
        except (TypeError, ValueError, json.JSONDecodeError):
            continue
        usage_percent = max(usage_percent, _find_usage_percent(payload))
        regain_minutes = max(regain_minutes, _find_regain_minutes(payload))
    return usage_percent, regain_minutes * 60


def _estimated_backoff_seconds(response: Any) -> int:
    """How long Meta wants us to wait, from Retry-After or usage headers."""
    try:
        retry_after = int(float(response.headers.get("Retry-After") or 0))
    except (TypeError, ValueError, OverflowError):
        retry_after = 0
    if retry_after > 0:
        return retry_after
    for header in ("x-business-use-case-usage", "x-ad-account-usage", "x-app-usage"):
        raw = response.headers.get(header)
        if not raw:
            continue
        try:
            payload = json.loads(raw)
        except (TypeError, ValueError, json.JSONDecodeError):
            continue
        minutes = _find_regain_minutes(payload)
        if minutes > 0:
            return minutes * 60
    return 60


def _meta_remote_backoff_remaining() -> int:
    with _META_REMOTE_BACKOFF_LOCK:
        remaining = _META_REMOTE_BACKOFF_UNTIL - time.monotonic()
    return max(0, int(math.ceil(remaining)))


def _meta_pause_leaves_headroom() -> bool:
    """True when the current pause is Albayan's own safety margin (usage over the
    threshold, nothing refused by Meta) and usage still leaves room."""
    with _META_REMOTE_BACKOFF_LOCK:
        return (
            _META_REMOTE_BACKOFF_REASON == "usage_high"
            and _META_REMOTE_USAGE_PERCENT < _META_HEADROOM_MAX_USAGE_PERCENT
        )


def _evict_page_token(token: str) -> None:
    """Forget a cached Page token that Meta just refused (expired, revoked, role lost),
    so the next call fetches a fresh one instead of reusing it for up to 50 minutes."""
    if not token:
        return
    with _PAGE_TOKEN_LOCK:
        for page_id in [pid for pid, (cached, _expires) in _PAGE_TOKEN_CACHE.items() if hmac.compare_digest(cached, token)]:
            _PAGE_TOKEN_CACHE.pop(page_id, None)


def _server_token_matches(config: "MetaAdsConfig") -> bool:
    """True when ``config`` carries the server's ACTIVE key (a stored Connect key, else the hosting
    key): it gates request pacing, the shared Meta pause and provider-state refresh."""
    active = meta_connection.active_token((os.getenv("ALBAYAN_META_ACCESS_TOKEN") or "").strip())
    given = str(config.access_token or "")
    return bool(active and given and hmac.compare_digest(active.encode("utf-8"), given.encode("utf-8")))


def meta_token_present() -> bool:
    """Cheap (cached): a stored Connect key or ALBAYAN_META_ACCESS_TOKEN exists. For the studio
    jobs loop, which asks every tick and must not build the Meta config for it."""
    try:
        return meta_connection.meta_token_present()
    except Exception:
        return bool((os.getenv("ALBAYAN_META_ACCESS_TOKEN") or "").strip())


def meta_token_source() -> str:
    """'connection' | 'environment' | 'none' (never the key itself)."""
    try:
        return meta_connection.token_source()
    except Exception:
        return "environment" if (os.getenv("ALBAYAN_META_ACCESS_TOKEN") or "").strip() else "none"


def meta_connection_changed() -> None:
    """The one hook after Connect, Disconnect or an account-selection change: forget the cached
    view, every Page token and funds reading taken with the old key, and (re)start the workers,
    this module's and the Social Studio scheduler, which both return early at boot when no key
    existed then. Never raises."""
    try:
        meta_connection.invalidate()
        with _PAGE_TOKEN_LOCK:
            _PAGE_TOKEN_CACHE.clear()
        _META_FUNDS_CACHE.clear()
    except Exception:
        pass
    try:
        start_meta_ads_worker()
    except Exception:
        print("[albayan] Meta worker could not be started after a connection change; it starts on the next boot.")
    try:
        # Imported lazily because social_studio imports this module.
        from .systems.ads_studio import social_studio

        social_studio.start_social_studio_worker_after_connect()
    except Exception:
        print("[albayan] Social Studio scheduler could not be started after a connection change; it starts on the next boot.")


def _backoff_delay_seconds(seconds: Any) -> int:
    try:
        # Meta can explicitly ask for more than fifteen minutes. Retrying before
        # that time only extends the throttle, so respect up to one hour.
        return min(max(int(float(seconds or 60)), 30), 60 * 60)
    except (TypeError, ValueError, OverflowError):
        return 60


def _pause_reason_after(current: str, running: bool, incoming: str) -> str:
    """The admin pause's reason once ``incoming`` is added to it. Albayan's own ``usage_high``
    never replaces a refusal by Meta (``meta_<code>``, ``rate_limited``) while that pause runs:
    the headroom exception (_meta_pause_leaves_headroom) is for Albayan's safety margin only and
    must never let a read through Meta's own throttle."""
    if incoming == "usage_high" and running and current and current != "usage_high":
        return current
    return incoming


def _set_meta_remote_backoff(
    seconds: Any = 60,
    *,
    reason: str = "rate_limited",
    usage_percent: Any = 0,
    persist: bool = False,
) -> None:
    global _META_REMOTE_BACKOFF_UNTIL, _META_REMOTE_BACKOFF_REASON
    global _META_REMOTE_USAGE_PERCENT
    delay = _backoff_delay_seconds(seconds)
    try:
        parsed_usage = min(max(int(float(usage_percent or 0)), 0), 100)
    except (TypeError, ValueError, OverflowError):
        parsed_usage = 0
    clean_reason = _clean_text(reason, 80) or "rate_limited"
    with _META_REMOTE_BACKOFF_LOCK:
        now = time.monotonic()
        _META_REMOTE_BACKOFF_REASON = _pause_reason_after(
            _META_REMOTE_BACKOFF_REASON, _META_REMOTE_BACKOFF_UNTIL > now, clean_reason
        )
        _META_REMOTE_BACKOFF_UNTIL = max(_META_REMOTE_BACKOFF_UNTIL, now + delay)
        _META_REMOTE_USAGE_PERCENT = max(_META_REMOTE_USAGE_PERCENT, parsed_usage)
    if persist:
        _persist_meta_provider_state()


def _meta_request_interval_seconds() -> float:
    try:
        milliseconds = int(float(os.getenv("ALBAYAN_META_MIN_REQUEST_INTERVAL_MS") or 750))
    except (TypeError, ValueError, OverflowError):
        milliseconds = 750
    return min(max(milliseconds, 100), 5_000) / 1000.0


def _meta_usage_pause_percent() -> int:
    try:
        threshold = int(float(os.getenv("ALBAYAN_META_USAGE_PAUSE_PERCENT") or 85))
    except (TypeError, ValueError, OverflowError):
        threshold = 85
    return min(max(threshold, 60), 99)


def _usage_pause_seconds(usage_percent: int, regain_seconds: int) -> int:
    if regain_seconds > 0:
        return regain_seconds
    if usage_percent >= 98:
        return 15 * 60
    if usage_percent >= 92:
        return 8 * 60
    return 3 * 60


def _lane_name(lane: Any) -> str:
    name = str(lane or "").strip()
    if name not in META_LANES:
        raise MetaAdsError("invalid_request", "Invalid Meta API request")
    return name


def _lane_object_id(value: Any) -> str:
    """The object a call or a usage entry names, as parks key it: an ad account without "act_",
    the page part of a "<page>_<post>" id, or a plain id; '' for anything else."""
    text_value = str(value or "").strip()
    if text_value.startswith("act_"):
        text_value = text_value[4:]
    if re.fullmatch(r"[0-9]{1,40}_[0-9]{1,40}", text_value):
        text_value = text_value.split("_", 1)[0]
    return text_value if re.fullmatch(r"[A-Za-z0-9]{1,40}", text_value) else ""


@contextmanager
def meta_call_lane(lane: str, *, subject: Any = ""):
    """Send the Meta calls made inside this block on one lane (PLAN P3-00a).

    ``subject`` is the ad account or page the calls are for: while it is parked the calls are
    refused before anything reaches Meta (MetaAdsError "rate_limited", no provider code), and a
    limit Meta names no object for parks it. The innermost block wins; a call given its own
    ``lane=`` keeps that lane.
    """
    marker = _META_LANE_CONTEXT.set((_lane_name(lane), _lane_object_id(subject)))
    try:
        yield
    finally:
        _META_LANE_CONTEXT.reset(marker)


_META_BEFORE_SEND: contextvars.ContextVar[Callable[[], None] | None] = contextvars.ContextVar(
    "albayan_meta_before_send", default=None
)


@contextmanager
def before_meta_send(callback: Callable[[], None]):
    """Run ``callback`` for each request of this block as it leaves Albayan: inside its lane's lock,
    after the pause checks and the pacing wait, right before the send (R2: Social Studio marks a
    reply in flight there, not while it still waits for the lane). If the callback raises, nothing
    is sent."""
    marker = _META_BEFORE_SEND.set(callback)
    try:
        yield
    finally:
        _META_BEFORE_SEND.reset(marker)


def _resolve_call_lane(lane: str | None, access_token: str | None) -> tuple[str, str]:
    """(lane, subject) of one request: its own lane, else the surrounding meta_call_lane block,
    else the page lane for a call sent with a Page token, else the admin lane."""
    context = _META_LANE_CONTEXT.get()
    if lane:
        name = _lane_name(lane)
        return name, (context[1] if context and context[0] == name else "")
    if context:
        return context
    return ("page", "") if access_token else ("admin", "")


def _page_id_for_token(token: str) -> str:
    """The page a cached Page token belongs to ('' when it is not in the cache)."""
    wanted = str(token or "").encode("utf-8")
    with _PAGE_TOKEN_LOCK:
        for page_id, (cached, _expires) in _PAGE_TOKEN_CACHE.items():
            if hmac.compare_digest(cached.encode("utf-8"), wanted):
                return page_id
    return ""


def _call_subjects(lane: str, safe_path: str, access_token: str | None, subject: str) -> tuple[str, ...]:
    """The objects one call is for, its own object first: its lane block's subject, else (on the
    page lane) the page whose token it sends, else the first part of its path. A park of any of
    them holds the call; a limit that names no object parks only the first."""
    ids = [subject]
    if lane == "page" and access_token:
        ids.append(_page_id_for_token(str(access_token)))
    ids.append(_lane_object_id(safe_path.split("/", 1)[0]))
    return tuple(dict.fromkeys(item for item in ids if item))


def _lane_park_key(lane: str, object_id: str) -> str:
    """A park's key: a hash of the lane and the object id, so neither memory nor the stored row
    needs the id itself."""
    return hashlib.sha256(f"metaLane|{lane}|{object_id}".encode("utf-8")).hexdigest()[:24]


def _trim_parks(state: _MetaLaneState, now: float) -> None:
    """Drop ended parks; beyond the cap, keep the ones that end last. Caller holds the lock."""
    live = {key: park for key, park in state.parks.items() if park.get("until", 0.0) > now}
    if len(live) > _META_LANE_MAX_PARKS:
        kept = sorted(live.items(), key=lambda item: item[1]["until"], reverse=True)[:_META_LANE_MAX_PARKS]
        live = dict(kept)
    state.parks = live


def _park_lane_objects(
    lane: str, object_ids: Any, seconds: Any, *, reason: str, usage_percent: Any = 0
) -> bool:
    """Park these objects (ad accounts or pages) on one lane; the rest of the lane keeps going."""
    state = _META_LANE_STATES.get(lane)
    ids = [item for item in dict.fromkeys(object_ids or ()) if item]
    if state is None or not ids:
        return False
    delay = _backoff_delay_seconds(seconds)
    try:
        usage = min(max(int(float(usage_percent or 0)), 0), 100)
    except (TypeError, ValueError, OverflowError):
        usage = 0
    now = time.monotonic()
    with _META_REMOTE_BACKOFF_LOCK:
        for object_id in ids:
            key = _lane_park_key(lane, object_id)
            park = state.parks.get(key) or {"until": 0.0, "usagePercent": 0, "object": account_tail(object_id)}
            park["until"] = max(park["until"], now + delay)
            park["reason"] = _clean_text(reason, 80) or "rate_limited"
            park["usagePercent"] = max(int(park.get("usagePercent") or 0), usage)
            state.parks[key] = park
        _trim_parks(state, now)
    return True


def _lane_park_remaining(lane: str, subjects: tuple[str, ...]) -> int:
    state = _META_LANE_STATES.get(lane)
    if state is None or not subjects:
        return 0
    keys = [_lane_park_key(lane, subject) for subject in subjects]
    with _META_REMOTE_BACKOFF_LOCK:
        until = max((state.parks.get(key) or {}).get("until", 0.0) for key in keys)
    return max(0, int(math.ceil(until - time.monotonic())))


def _mark_app_wide(seconds: Any, *, reason: str) -> None:
    """Mark the next ``seconds`` of the admin pause as app-wide: every lane waits with it. The
    caller also sets the admin pause, after this mark, so the admin record holds the whole pause."""
    global _META_APP_WIDE_UNTIL, _META_APP_WIDE_REASON
    delay = _backoff_delay_seconds(seconds)
    with _META_REMOTE_BACKOFF_LOCK:
        _META_APP_WIDE_UNTIL = max(_META_APP_WIDE_UNTIL, time.monotonic() + delay)
        _META_APP_WIDE_REASON = _clean_text(reason, 80) or "rate_limited"


def _app_wide_remaining() -> int:
    with _META_REMOTE_BACKOFF_LOCK:
        until = min(_META_APP_WIDE_UNTIL, _META_REMOTE_BACKOFF_UNTIL)
    return max(0, int(math.ceil(until - time.monotonic())))


def _lane_refusal_seconds(lane: str, subjects: tuple[str, ...], use_headroom: bool) -> int:
    """Seconds a call on this lane must still wait (0: it may be sent). The admin lane answers as
    before the lanes (its own pause, the headroom exception included); the other lanes wait for an
    app-wide pause and for a park of the object the call is for."""
    if lane == "admin":
        remaining = _meta_remote_backoff_remaining()
        return 0 if remaining and use_headroom and _meta_pause_leaves_headroom() else remaining
    return max(_app_wide_remaining(), _lane_park_remaining(lane, subjects))


def _lane_request_lock(lane: str) -> Any:
    return _META_REMOTE_REQUEST_LOCK if lane == "admin" else _META_LANE_STATES[lane].request_lock


def _lane_last_request(lane: str) -> float:
    if lane == "admin":
        return _META_LAST_REMOTE_REQUEST_MONOTONIC
    return _META_LANE_STATES[lane].last_request_monotonic


def _touch_lane_clock(lane: str) -> None:
    global _META_LAST_REMOTE_REQUEST_MONOTONIC, _META_LAST_REMOTE_REQUEST_AT
    if lane == "admin":
        _META_LAST_REMOTE_REQUEST_MONOTONIC = time.monotonic()
        _META_LAST_REMOTE_REQUEST_AT = _iso_now()
        return
    state = _META_LANE_STATES[lane]
    state.last_request_monotonic = time.monotonic()
    state.last_request_at = _iso_now()


def _usage_entries(response: Any) -> list[tuple[str, str, int, int]]:
    """(scope, object id, usage percent, regain seconds) of each usage entry in Meta's headers.

    ``x-app-usage`` is app-wide; ``x-ad-account-usage`` is ads (its object is the account the
    call named, so none is given); each ``x-business-use-case-usage`` entry takes the scope of its
    documented type and is keyed by the business object id. An unknown or missing type, or a
    header shape Albayan does not know, is app-wide.
    """
    entries: list[tuple[str, str, int, int]] = []
    for header, scope in (("x-app-usage", "app"), ("x-ad-account-usage", "ads"), ("x-business-use-case-usage", "")):
        raw = response.headers.get(header)
        if not raw:
            continue
        try:
            payload = json.loads(raw)
        except (TypeError, ValueError, json.JSONDecodeError):
            continue
        if scope or not isinstance(payload, dict):
            entries.append((scope or "app", "", _find_usage_percent(payload), _find_regain_minutes(payload) * 60))
            continue
        for object_id, rows in list(payload.items())[:50]:
            for row in (rows if isinstance(rows, list) else [rows])[:20]:
                kind = str(row.get("type") or "").strip().lower() if isinstance(row, dict) else ""
                entry_scope = "ads" if kind in _META_ADS_USAGE_TYPES else "page" if kind in _META_PAGE_USAGE_TYPES else "app"
                entries.append((entry_scope, _lane_object_id(object_id), _find_usage_percent(row), _find_regain_minutes(row) * 60))
    return entries


def _throttle_scope(code: str, subcode: str = "") -> str:
    """The scope of one of Meta's limit codes: "app", "ads" or "page". The app-wide codes 4, 17
    and 613, and any limit Albayan does not map (HTTP 429 alone, the other 80xxx use cases),
    count as app-wide; 613 with an ad-account subcode (_META_ADS_613_SUBCODES) is ads."""
    if code in _META_ADS_CODES or (code == "613" and subcode in _META_ADS_613_SUBCODES):
        return "ads"
    if code in _META_PAGE_CODES:
        return "page"
    return "app"


def _record_meta_throttle(
    response: Any,
    code: str,
    *,
    lane: str,
    subjects: tuple[str, ...],
    seconds: Any,
    reason: str,
    usage_percent: Any,
    persist: bool,
    subcode: str = "",
) -> None:
    """Meta refused a call for a limit: act by the limit's scope (PLAN P3-00b).

    App-wide codes pause every lane. On the admin lane every limit pauses the admin lane, as
    before the lanes, and a page code also parks the page (the ones the usage header names, else
    the call's own) on the page lane. Ads codes on the studio_results lane park only the ad
    account the call was for (and any the usage header names); on the page lane they pause the
    admin lane, the lane of the ads allowance. Page codes on the other lanes park the call's own
    object and any page the usage header names, never a whole lane.
    """
    scope = _throttle_scope(code, subcode)
    threshold = _meta_usage_pause_percent()
    named = tuple(dict.fromkeys(
        object_id for kind, object_id, usage, regain in _usage_entries(response)
        if kind == scope and object_id and (usage >= threshold or regain > 0)
    ))
    own = subjects[:1]
    lanes_changed = False
    if scope == "app":
        _mark_app_wide(seconds, reason=reason)
        lanes_changed = True
    if lane == "admin" or scope == "app" or (scope == "ads" and lane == "page"):
        _set_meta_remote_backoff(seconds, reason=reason, usage_percent=usage_percent, persist=persist)
    if scope == "ads" and lane == "studio_results":
        lanes_changed |= _park_lane_objects(lane, named + own, seconds, reason=reason, usage_percent=usage_percent)
    elif scope == "page" and lane == "admin":
        lanes_changed |= _park_lane_objects("page", named or own, seconds, reason=reason, usage_percent=usage_percent)
    elif scope == "page":
        lanes_changed |= _park_lane_objects("page", named, seconds, reason=reason, usage_percent=usage_percent)
        lanes_changed |= _park_lane_objects(lane, own, seconds, reason=reason, usage_percent=usage_percent)
    if persist and lanes_changed:
        _persist_meta_lane_state()


def _observe_meta_response(
    response: Any, config: "MetaAdsConfig", *, lane: str = "admin", subjects: tuple[str, ...] = ()
) -> None:
    """Slow down before Meta has to reject a request.

    The admin lane pauses itself when the highest usage of all headers reaches the threshold, as
    before the lanes. Entries at or over the threshold also act by their scope (PLAN P3-00b):
    app-wide ones pause every lane; page ones park the page they name; ads ones park the ad account
    they name on the studio_results lane and pause the admin lane from the page lane.
    """
    global _META_REMOTE_USAGE_PERCENT
    usage_percent, regain_seconds = _response_usage(response)
    if usage_percent <= 0:
        return
    lane_state = _META_LANE_STATES.get(lane)
    with _META_REMOTE_BACKOFF_LOCK:
        if lane_state is None:
            _META_REMOTE_USAGE_PERCENT = usage_percent
        else:
            lane_state.usage_percent = usage_percent
    threshold = _meta_usage_pause_percent()
    if usage_percent < threshold:
        return
    app_usage = app_regain = ads_usage = ads_regain = 0
    parks: dict[tuple[str, str], tuple[int, int]] = {}
    for scope, object_id, usage, regain in _usage_entries(response):
        if usage < threshold:
            continue
        if scope == "app":
            app_usage, app_regain = max(app_usage, usage), max(app_regain, regain)
        elif scope == "ads" and lane != "studio_results":
            ads_usage, ads_regain = max(ads_usage, usage), max(ads_regain, regain)
        else:
            target = "page" if scope == "page" else "studio_results"
            for parked in ((object_id,) if object_id else subjects[:1]):
                earlier_usage, earlier_regain = parks.get((target, parked), (0, 0))
                parks[(target, parked)] = (max(earlier_usage, usage), max(earlier_regain, regain))
    admin_seconds = admin_usage = 0
    if lane_state is None:  # the admin lane, as before the lanes: the highest usage of all headers
        admin_seconds, admin_usage = _usage_pause_seconds(usage_percent, regain_seconds), usage_percent
    elif ads_usage:
        admin_seconds, admin_usage = _usage_pause_seconds(ads_usage, ads_regain), ads_usage
    if app_usage:
        app_seconds = _usage_pause_seconds(app_usage, app_regain)
        _mark_app_wide(app_seconds, reason="usage_high")
        admin_seconds, admin_usage = max(admin_seconds, app_seconds), max(admin_usage, app_usage)
    persist = _server_token_matches(config)
    if admin_seconds:
        _set_meta_remote_backoff(admin_seconds, reason="usage_high", usage_percent=admin_usage, persist=persist)
    parked_any = False
    for (target, object_id), (usage, regain) in parks.items():
        parked_any |= _park_lane_objects(
            target, (object_id,), _usage_pause_seconds(usage, regain), reason="usage_high", usage_percent=usage
        )
    if persist and (app_usage or parked_any):
        _persist_meta_lane_state()


META_AD_LINK_FIELDS = frozenset(
    {
        "metaLinkState",
        "metaLinkVersion",
        "metaAdId",
        "metaAdName",
        "metaAdSetId",
        "metaAdSetName",
        "metaCampaignId",
        "metaCampaignName",
        "metaCreativeId",
        "metaThumbnailUrl",
        "metaThumbnailSource",
        "metaMediaVersion",
        "metaMediaResolvedAt",
        "metaMediaTrace",
        "metaPageId",
        "metaPageName",
        "metaPageCategory",
        "metaPagePictureUrl",
        "metaAdAccountId",
        "metaAdAccountName",
        "metaCurrency",
        "metaConfiguredStatus",
        "metaEffectiveStatus",
        "metaAdSetStatus",
        "metaCampaignStatus",
        "metaObjective",
        "metaBudgetSource",
        "metaDailyBudgetMinor",
        "metaLifetimeBudgetMinor",
        "metaTotalBudgetMinor",
        "metaTotalBudgetKind",
        "metaBudgetRemainingMinor",
        "metaTotalRemainingBudgetMinor",
        "metaStartTime",
        "metaEndTime",
        "metaDurationDays",
        "metaAdCreatedTime",
        "metaAdUpdatedTime",
        "metaSpend",
        "metaSpendMinor",
        "metaReach",
        "metaImpressions",
        "metaClicks",
        "metaPrimaryResultType",
        "metaPrimaryResultValue",
        "metaActions",
        "metaSyncedAt",
        "metaLastAttemptAt",
        "metaLastChangedAt",
        "metaSyncError",
        "metaSyncErrorCode",
        "metaSyncFailureCount",
        "metaNextSyncAt",
        "metaUnlinkedAt",
    }
)

# These fields may only be written by the dedicated endpoints below.  Exported
# for the ordinary ad mutation endpoints to reject forged live-Meta state.
META_AD_SERVER_FIELDS = frozenset(
    set(META_AD_LINK_FIELDS)
    | {
        "metaLastOperationId",
        "metaLastOperationHash",
        "metaImportState",
        "metaImportedAt",
        "metaImportCompletedAt",
        # Who completed the draft. Server-controlled like the timestamp beside
        # it: a browser that could write these could credit anyone.
        "metaImportCompletedBy",
        "metaImportCompletedByName",
        "metaImportSource",
        "metaChangeHistory",
        "metaChangeCount",
        "metaActivityCursorAt",
        "metaActivityLastCheckedAt",
        "metaMediaRepairVersion",
        # Our stored copy of the creative and the URL it came from. Server
        # written only: a browser that could set these could plant any image.
        "metaThumbnailData",
        "metaThumbnailArchivedFrom",
    }
)

# A page identity learned from Meta is server-controlled for the same reason as
# a linked ad ID: allowing an ordinary browser request to forge it would defeat
# duplicate protection and could silently attach future ads to the wrong page.
META_PAGE_SERVER_FIELDS = frozenset(
    {
        "metaPageId",
        "metaPageName",
        "metaPageCategory",
        "metaPagePictureUrl",
        "metaImportState",
        "metaImportedAt",
        "metaImportSource",
        # Stored copy of the page avatar + the URL it came from (server only).
        "metaPagePictureData",
        "metaPagePictureArchivedFrom",
    }
)

_HISTORY_FIELDS: tuple[tuple[str, str], ...] = (
    ("metaAdName", "Meta ad name"),
    ("metaCreativeId", "Meta creative"),
    ("metaCampaignName", "Meta campaign"),
    ("metaAdSetName", "Meta ad set"),
    ("metaAdAccountName", "Meta ad account"),
    ("metaConfiguredStatus", "Meta configured status"),
    ("metaEffectiveStatus", "Meta live status"),
    ("metaDailyBudgetMinor", "Meta daily budget"),
    ("metaLifetimeBudgetMinor", "Meta lifetime budget"),
    ("metaStartTime", "Meta start time"),
    ("metaEndTime", "Meta end time"),
)


def _bounded_int(value: str | None, default: int, minimum: int, maximum: int) -> int:
    try:
        parsed = int(str(value or "").strip())
    except (TypeError, ValueError, OverflowError):
        return default
    return min(max(parsed, minimum), maximum)


def _account_id(value: Any) -> str:
    normalized = str(value or "").strip()
    if normalized.startswith("act_"):
        normalized = normalized[4:]
    if not _META_ID_RE.fullmatch(normalized):
        raise MetaAdsError("invalid_id", "Invalid Meta ad-account ID")
    return normalized


def _meta_id(value: Any, label: str = "Meta object") -> str:
    normalized = str(value or "").strip()
    if not _META_ID_RE.fullmatch(normalized):
        raise MetaAdsError("invalid_id", f"Invalid {label} ID")
    return normalized


def _local_id(value: Any) -> str:
    normalized = str(value or "").strip()
    if not _LOCAL_ID_RE.fullmatch(normalized):
        raise HTTPException(status_code=400, detail="Invalid Albayan ad ID")
    return normalized


def _clean_text(value: Any, maximum: int = 240) -> str:
    # Angle brackets are stripped for the same reason sanitize_str strips them
    # on every other write path: the frontend interpolates stored text into
    # HTML in ~1000 places, and "no markup ever reaches storage" is the
    # invariant that makes that safe. The Meta sync does not go through
    # sanitize_json, so without this, imported Facebook text (page names, ad
    # names, campaign names) would be the one source that breaks it.
    text_value = (
        str(value or "").replace("\x00", "").replace("<", "").replace(">", "").strip()
    )
    return text_value[:maximum]


def _clean_time(value: Any) -> str:
    candidate = _clean_text(value, 64)
    if not candidate:
        return ""
    try:
        parsed = datetime.fromisoformat(candidate.replace("Z", "+00:00"))
    except ValueError:
        return ""
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return parsed.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")


def _real_end_time(value: Any) -> str:
    """An ad set end time or campaign stop time, or "" when it is no real end.

    Meta writes "no end date" as the zero time (1970-01-01) on some answers instead of leaving the
    field out. Read as a date it has "passed", so a campaign that was still running was taken as
    ended: its first read became the final one, the unspent part could be returned to the customer,
    and later spend was never read again. No Meta ad ended before 2010.
    """
    stamp = _clean_time(value)
    return "" if stamp and stamp < "2010-01-01" else stamp


def is_studio_campaign_name(value: Any) -> bool:
    """D26: a Meta campaign whose name carries the studio code belongs to Albayan Studio.

    Case-insensitive (staff may type the code by hand in Ads Manager), so Manager's
    books never take in a studio campaign because of a lower-case letter.
    """
    name = unicodedata.normalize("NFKC", str(value or "")).casefold()
    return STUDIO_CAMPAIGN_CODE.casefold() in name


def _clean_https_url(value: Any) -> str:
    """Return a bounded public HTTPS URL suitable for a browser image source."""
    candidate = _clean_text(value, 2048)
    if not candidate:
        return ""
    try:
        parsed = urlsplit(candidate)
    except ValueError:
        return ""
    hostname = str(parsed.hostname or "").strip().lower()
    if parsed.scheme.lower() != "https" or not hostname or parsed.username or parsed.password:
        return ""
    if hostname == "localhost" or hostname.endswith(".localhost"):
        return ""
    try:
        address = ipaddress.ip_address(hostname)
    except ValueError:
        address = None
    if address and not address.is_global:
        return ""
    return candidate


def _clean_facebook_preview_url(value: Any) -> str:
    """Allow only public HTTPS Facebook documents used by Meta previews."""
    candidate = _clean_https_url(value)
    if not candidate:
        return ""
    try:
        hostname = str(urlsplit(candidate).hostname or "").lower()
    except ValueError:
        return ""
    if hostname != "facebook.com" and not hostname.endswith(".facebook.com"):
        return ""
    return candidate


_PREVIEW_IFRAME_SRC_RE = re.compile(r'<iframe[^>]+src=["\']([^"\']+)["\']', re.IGNORECASE)
_PREVIEW_IMG_SRC_RE = re.compile(r'<img[^>]+src=["\']([^"\']+)["\']', re.IGNORECASE)
_STP_DIMENSION_RE = re.compile(r"[sp](\d{2,4})x(\d{2,4})")


def _html_attr_unescape(value: Any) -> str:
    return (
        str(value or "")
        .replace("&amp;", "&")
        .replace("&#038;", "&")
        .replace("&quot;", '"')
        .replace("&#34;", '"')
    )


def _preview_image_score(url: str) -> int:
    """Rank preview images: full-size creative media above tiny renditions."""
    dimensions = [
        max(int(width), int(height))
        for width, height in _STP_DIMENSION_RE.findall(url)
    ]
    if not dimensions:
        # No size hint usually means the original rendition.
        return 100_000
    return max(dimensions)


# Whole host labels only: fbcdn.net itself or a real subdomain of it. The old
# "[A-Za-z0-9.-]*fbcdn" prefix also matched registrable look-alikes such as
# evilfbcdn.net, which anyone can own.
_PREVIEW_MEDIA_URL_RE = re.compile(
    r"https://(?:[A-Za-z0-9-]+\.)*fbcdn\.net/[^\s\"'<>\\)\]}]+"
)


def _preview_image_candidates(html_text: str) -> list[str]:
    """Creative-image candidates from Meta's rendered ad preview document.

    The preview is usually a JavaScript-rendered shell: the creative URLs sit
    JSON-escaped inside <script> blocks rather than in plain <img> tags, so
    the document is unescaped first and scanned for ANY image URL on Meta's
    own CDN (fbcdn.net or one of its subdomains, never a look-alike domain).
    """
    normalized = (
        str(html_text or "")
        .replace("\\/", "/")
        .replace("\\u002F", "/")
        .replace("\\u002f", "/")
        .replace("\\u0025", "%")
        .replace("\\u0026", "&")
        .replace("&amp;", "&")
    )
    seen: set[str] = set()
    scored: list[tuple[int, str]] = []
    for raw in _PREVIEW_MEDIA_URL_RE.findall(normalized)[:200]:
        url = _clean_https_url(raw)
        if not url or url in seen:
            continue
        seen.add(url)
        try:
            parts = urlsplit(url)
        except ValueError:
            continue
        host = str(parts.hostname or "").lower()
        path = str(parts.path or "").lower()
        # The preview renders the ad copy, and for a boosted client post the
        # customer writes it. A link there must never become the ad's photo,
        # which every staff browser then loads as an <img>. Same boundary rule
        # as _meta_media_destination, kept here even though the pattern above
        # already enforces it.
        if host != "fbcdn.net" and not host.endswith(".fbcdn.net"):
            continue
        if host.startswith("static") or "/rsrc.php" in path or "/emoji" in path:
            continue
        if (
            not path.endswith((".jpg", ".jpeg", ".png", ".webp"))
            and "safe_image" not in path
        ):
            continue
        score = _preview_image_score(url)
        if score < 100:
            # Profile-picture/reaction-sized renditions are never the creative.
            continue
        scored.append((score, url))
    scored.sort(key=lambda item: -item[0])
    return [url for _, url in scored]


def _preview_page_name_candidates(html_text: str, page_id: str) -> list[str]:
    """Page-name candidates from Meta's rendered ad preview document.

    ONLY a JSON identity pair — "id" and "name" adjacent inside the same
    script/data object — is accepted, never rendered link or button text:
    anchor text mixes UI labels ("Like Page") and undecoded HTML entities
    into the name, and a WRONG auto-name would afterwards be protected as a
    manual rename. Anchoring on the exact page id bounds the forgery
    surface: ad copy would have to embed its own page id in this literal
    JSON shape to plant a name, and the only party able to do that is the
    page's own advertiser. The bounded lazy windows keep matching linear on
    the size-capped document (no catastrophic backtracking).
    """
    page_id = _clean_text(page_id, 40)
    if not _META_ID_RE.fullmatch(page_id):
        return []
    # &quot;-decoding exposes JSON that Facebook serializes into HTML data
    # attributes; escaped slashes are normalized as the media extractor does.
    document = _html_attr_unescape(str(html_text or "").replace("\\/", "/"))
    names: list[str] = []
    for pattern in (
        rf'"id"\s*:\s*"{page_id}"[^{{}}]{{0,160}}?"name"\s*:\s*"((?:[^"\\]|\\.)+)"',
        rf'"name"\s*:\s*"((?:[^"\\]|\\.)+)"[^{{}}]{{0,160}}?"id"\s*:\s*"{page_id}"',
    ):
        for raw in re.findall(pattern, document)[:5]:
            try:
                value = str(json.loads(f'"{raw}"'))
                # A split surrogate escape survives json.loads but cannot be
                # stored or sent as UTF-8: reject instead of corrupting.
                value.encode("utf-8")
            except Exception:
                continue
            # Reject markup on the RAW value: _clean_text now strips angle
            # brackets (the storage invariant), so checking afterwards would
            # let "<b>Bold</b>" through as the harmless-looking "bBold/b".
            # Rendered markup here means we scraped layout, not a page name.
            if "<" in value or ">" in value:
                continue
            value = _clean_text(value, 240)
            if value and not _is_placeholder_page_name(value, page_id) and value not in names:
                names.append(value)
    return names


def _cdn_asset_key(value: Any) -> str:
    """Stable media-file key of an fbcdn URL, ignoring signing/size params.

    Two signed fbcdn URLs for the same underlying photo keep the same file
    name in the path while every query parameter differs. Comparing this key
    is how the sync detects that Meta's generic creative thumbnail is really
    the Page profile picture (the wrong-photo problem) without ever
    downloading either image.
    """
    url = _clean_https_url(value)
    if not url:
        return ""
    try:
        path = urlsplit(url).path
    except ValueError:
        return ""
    name = path.rsplit("/", 1)[-1].strip().lower()
    # Very short names ("picture", "image.php") are not unique assets.
    return name if len(name) >= 12 and "_" in name else ""


def _duration_days(start_value: Any, end_value: Any) -> int:
    start = _clean_time(start_value)
    end = _clean_time(end_value)
    if not start or not end:
        return 0
    try:
        start_dt = datetime.fromisoformat(start.replace("Z", "+00:00"))
        end_dt = datetime.fromisoformat(end.replace("Z", "+00:00"))
    except ValueError:
        return 0
    seconds = (end_dt - start_dt).total_seconds()
    if seconds <= 0:
        return 0
    return min(max(1, int(math.ceil(seconds / 86400))), 36500)


def _planned_budget(daily_minor: Any, lifetime_minor: Any, duration_days: Any) -> tuple[int, str]:
    lifetime = _minor_units(lifetime_minor)
    if lifetime:
        return lifetime, "lifetime"
    daily = _minor_units(daily_minor)
    try:
        days = min(max(int(duration_days or 0), 0), 36500)
    except (TypeError, ValueError, OverflowError):
        days = 0
    if daily and days:
        return min(daily * days, 100_000_000_000), "estimated_daily"
    return 0, "open_ended" if daily else ""


def _total_remaining_budget(total_minor: Any, spend_minor: Any) -> int:
    """Return remaining money for the whole planned run, never a daily remainder."""
    total = _minor_units(total_minor)
    if not total:
        return 0
    return max(total - _minor_units(spend_minor), 0)


def _story_object_id(creative: dict[str, Any]) -> str:
    for key in ("effective_object_story_id", "object_story_id"):
        candidate = _clean_text(creative.get(key), 100)
        if re.fullmatch(r"[0-9]{1,40}_[0-9]{1,40}", candidate):
            return candidate
    return ""


def _creative_page_id(creative: dict[str, Any]) -> str:
    """Facebook Page ID promoted by a creative (spec first, then story ID)."""
    story_spec = (
        creative.get("object_story_spec")
        if isinstance(creative.get("object_story_spec"), dict)
        else {}
    )
    page_id = _clean_text(story_spec.get("page_id"), 40)
    if _META_ID_RE.fullmatch(page_id):
        return page_id
    for key in ("effective_object_story_id", "object_story_id"):
        story_id = _clean_text(creative.get(key), 100)
        candidate = story_id.split("_", 1)[0] if "_" in story_id else ""
        if _META_ID_RE.fullmatch(candidate):
            return candidate
    return ""


def _creative_thumbnail_url(
    creative: dict[str, Any],
    story_spec: dict[str, Any],
    *,
    include_generic_thumbnail: bool = True,
) -> str:
    """Choose advertiser media before Meta's generic creative thumbnail.

    ``thumbnail_url`` is not reliable for an existing Page post: Meta can
    return the Page/profile image there. The explicit story and asset-feed
    media are closer to the picture/video/carousel the customer actually sees,
    so the generic thumbnail is deliberately the final fallback only.
    """
    candidates: list[Any] = []
    for key in ("link_data", "video_data", "photo_data", "template_data"):
        block = story_spec.get(key) if isinstance(story_spec.get(key), dict) else {}
        child_rows = (
            block.get("child_attachments")
            if isinstance(block.get("child_attachments"), list)
            else []
        )
        for child in child_rows:
            if isinstance(child, dict):
                candidates.extend(
                    [
                        child.get("image_url"),
                        child.get("picture"),
                        child.get("thumbnail_url"),
                    ]
                )
        candidates.extend(
            [
                block.get("image_url"),
                block.get("picture"),
                block.get("thumbnail_url"),
            ]
        )
    asset_feed = (
        creative.get("asset_feed_spec")
        if isinstance(creative.get("asset_feed_spec"), dict)
        else {}
    )
    for key in ("images", "videos"):
        rows = asset_feed.get(key) if isinstance(asset_feed.get(key), list) else []
        for row in rows:
            if isinstance(row, dict):
                candidates.extend(
                    [
                        row.get("url"),
                        row.get("image_url"),
                        row.get("picture"),
                        row.get("thumbnail_url"),
                    ]
                )
    candidates.append(creative.get("image_url"))
    if include_generic_thumbnail:
        candidates.append(creative.get("thumbnail_url"))
    for value in candidates:
        safe = _clean_https_url(value)
        if safe:
            return safe
    return ""


def _creative_image_hashes(
    creative: dict[str, Any], story_spec: dict[str, Any]
) -> list[str]:
    """Collect advertiser image hashes that can be resolved via the ad account."""
    candidates: list[Any] = [creative.get("image_hash")]
    for key in ("link_data", "video_data", "photo_data", "template_data"):
        block = story_spec.get(key) if isinstance(story_spec.get(key), dict) else {}
        candidates.append(block.get("image_hash"))
        child_rows = (
            block.get("child_attachments")
            if isinstance(block.get("child_attachments"), list)
            else []
        )
        for child in child_rows:
            if isinstance(child, dict):
                candidates.append(child.get("image_hash"))
    asset_feed = (
        creative.get("asset_feed_spec")
        if isinstance(creative.get("asset_feed_spec"), dict)
        else {}
    )
    for row in asset_feed.get("images") or []:
        if isinstance(row, dict):
            candidates.append(row.get("hash") or row.get("image_hash"))
    result: list[str] = []
    for value in candidates:
        candidate = _clean_text(value, 128)
        if re.fullmatch(r"[A-Fa-f0-9]{16,128}", candidate) and candidate not in result:
            result.append(candidate)
    return result[:20]


def _creative_video_ids(
    creative: dict[str, Any], story_spec: dict[str, Any]
) -> list[str]:
    candidates: list[Any] = [creative.get("video_id")]
    video_data = (
        story_spec.get("video_data")
        if isinstance(story_spec.get("video_data"), dict)
        else {}
    )
    candidates.append(video_data.get("video_id"))
    asset_feed = (
        creative.get("asset_feed_spec")
        if isinstance(creative.get("asset_feed_spec"), dict)
        else {}
    )
    for row in asset_feed.get("videos") or []:
        if isinstance(row, dict):
            candidates.append(row.get("video_id"))
    result: list[str] = []
    for value in candidates:
        candidate = _clean_text(value, 40)
        if _META_ID_RE.fullmatch(candidate) and candidate not in result:
            result.append(candidate)
    return result[:10]


def _story_media_url(post: dict[str, Any]) -> str:
    """Extract the first real media attachment from a resolved Page post."""
    candidates: list[Any] = [post.get("full_picture")]
    attachments = (
        post.get("attachments") if isinstance(post.get("attachments"), dict) else {}
    )

    def add_attachment(row: Any) -> None:
        if not isinstance(row, dict):
            return
        media = row.get("media") if isinstance(row.get("media"), dict) else {}
        image = media.get("image") if isinstance(media.get("image"), dict) else {}
        candidates.extend(
            [
                image.get("src"),
                row.get("image_url"),
                row.get("picture"),
            ]
        )
        subattachments = (
            row.get("subattachments")
            if isinstance(row.get("subattachments"), dict)
            else {}
        )
        for child in subattachments.get("data") or []:
            add_attachment(child)

    for attachment in attachments.get("data") or []:
        add_attachment(attachment)
    for value in candidates:
        safe = _clean_https_url(value)
        if safe:
            return safe
    return ""


def _story_page_identity(post: dict[str, Any]) -> tuple[str, str]:
    """Read the Page ID/name supplied with a resolved promoted Page post."""
    actor = post.get("from") if isinstance(post.get("from"), dict) else {}
    page_id = _clean_text(actor.get("id"), 40)
    if not _META_ID_RE.fullmatch(page_id):
        page_id = ""
    return page_id, _clean_text(actor.get("name"), 240)


def _video_thumbnail_url(video: dict[str, Any]) -> str:
    candidates: list[tuple[int, Any]] = []
    thumbnails = (
        video.get("thumbnails")
        if isinstance(video.get("thumbnails"), dict)
        else {}
    )
    for row in thumbnails.get("data") or []:
        if not isinstance(row, dict):
            continue
        try:
            area = int(row.get("width") or 0) * int(row.get("height") or 0)
        except (TypeError, ValueError, OverflowError):
            area = 0
        if row.get("is_preferred"):
            area += 1_000_000_000
        candidates.append((area, row.get("uri") or row.get("url")))
    candidates.append((0, video.get("picture")))
    for _, value in sorted(candidates, key=lambda item: item[0], reverse=True):
        safe = _clean_https_url(value)
        if safe:
            return safe
    return ""


def _iso_now() -> str:
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


def _minor_units(value: Any) -> int:
    try:
        parsed = int(str(value or "0").strip())
    except (TypeError, ValueError, OverflowError):
        return 0
    return min(max(parsed, 0), 100_000_000_000)


def _decimal_amount(value: Any) -> tuple[float, int]:
    try:
        parsed = Decimal(str(value or "0"))
    except (InvalidOperation, ValueError, TypeError):
        parsed = Decimal(0)
    if not parsed.is_finite() or parsed < 0:
        parsed = Decimal(0)
    parsed = min(parsed, Decimal("1000000000"))
    rounded = parsed.quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)
    return float(rounded), int((rounded * 100).to_integral_value(rounding=ROUND_HALF_UP))


def _funds_text_minor(value: Any) -> int | None:
    """Minor units of the money amount inside Meta's funding text, e.g.
    "Available Balance ($200.00 USD)" -> 20000; None when the text holds no amount."""
    text_value = _clean_text(value, 200)
    match = _FUNDS_TEXT_AMOUNT_RE.search(text_value)
    if not match or text_value[: match.start()].rstrip().endswith("-"):
        return None  # no amount, or a negative one ("-$5.00") that must not read as +$5.00
    raw = (match.group(1) or match.group(2) or match.group(3) or "").replace(",", "")
    try:
        amount = Decimal(raw)
    except (InvalidOperation, ValueError):
        return None
    if not amount.is_finite() or amount < 0 or amount > Decimal("1000000000"):
        return None
    return int((amount * 100).quantize(Decimal("1"), rounding=ROUND_HALF_UP))


def _metric_int(value: Any) -> int:
    try:
        parsed = int(Decimal(str(value or "0")))
    except (InvalidOperation, ValueError, TypeError, OverflowError):
        return 0
    return min(max(parsed, 0), 10_000_000_000_000)


@dataclass(frozen=True)
class MetaAdsConfig:
    access_token: str = field(repr=False)
    app_secret: str = field(repr=False)
    graph_version: str
    allowed_account_ids: tuple[str, ...]
    background_sync: bool
    sync_interval_minutes: int
    sync_batch_size: int
    request_timeout_seconds: int
    auto_import: bool = True
    discovery_interval_seconds: int = 60
    discovery_fast_pages: int = 1
    discovery_baseline_pages: int = 25
    worker_sync_interval_seconds: int = 20
    webhook_verify_token: str = field(default="", repr=False)
    # True while a stored Connect key is active: allowed_account_ids is then the admin's selection,
    # and an EMPTY selection means no account at all (never "every account the key can see").
    allowlist_required: bool = False

    @property
    def configured(self) -> bool:
        return bool(self.access_token)


def load_meta_ads_config() -> MetaAdsConfig:
    version = (os.getenv("ALBAYAN_META_GRAPH_API_VERSION") or "v25.0").strip()
    if not _GRAPH_VERSION_RE.fullmatch(version):
        version = "v25.0"
    allowed: list[str] = []
    for value in (os.getenv("ALBAYAN_META_AD_ACCOUNT_IDS") or "").split(","):
        value = value.strip()
        if not value:
            continue
        try:
            normalized = _account_id(value)
        except MetaAdsError:
            continue
        if normalized not in allowed:
            allowed.append(normalized)
    access_token = (os.getenv("ALBAYAN_META_ACCESS_TOKEN") or "").strip()
    allowlist_required = False
    stored = meta_connection.active_connection()  # never raises; None = environment, as before
    if stored is not None:
        access_token, allowlist_required, allowed = stored.token, True, []
        for value in stored.selected_account_ids:
            try:
                normalized = _account_id(value)
            except MetaAdsError:
                continue
            if normalized not in allowed:
                allowed.append(normalized)
    background_raw = os.getenv("ALBAYAN_META_BACKGROUND_SYNC")
    background_sync = True if background_raw is None else background_raw.strip().lower() in _TRUE_VALUES
    auto_import_raw = os.getenv("ALBAYAN_META_AUTO_IMPORT")
    auto_import = True if auto_import_raw is None else auto_import_raw.strip().lower() in _TRUE_VALUES
    return MetaAdsConfig(
        access_token=access_token,
        app_secret=(os.getenv("ALBAYAN_META_APP_SECRET") or "").strip(),
        graph_version=version,
        allowed_account_ids=tuple(allowed),
        background_sync=background_sync,
        sync_interval_minutes=_bounded_int(
            os.getenv("ALBAYAN_META_SYNC_INTERVAL_MINUTES"), 15, 5, 1440
        ),
        sync_batch_size=_bounded_int(
            # A snapshot can require several Graph reads. Small, paced batches
            # keep automatic refresh from starving the lightweight new-ad
            # discovery pass or tripping Meta's business-use-case limit.
            os.getenv("ALBAYAN_META_SYNC_BATCH_SIZE"), 2, 1, 20
        ),
        request_timeout_seconds=_bounded_int(
            os.getenv("ALBAYAN_META_REQUEST_TIMEOUT_SECONDS"), 15, 5, 60
        ),
        auto_import=auto_import,
        discovery_interval_seconds=_bounded_int(
            os.getenv("ALBAYAN_META_DISCOVERY_INTERVAL_SECONDS"), 60, 30, 3600
        ),
        discovery_fast_pages=_bounded_int(
            os.getenv("ALBAYAN_META_DISCOVERY_FAST_PAGES"), 1, 1, 3
        ),
        discovery_baseline_pages=_bounded_int(
            os.getenv("ALBAYAN_META_DISCOVERY_BASELINE_PAGES"), 25, 5, 100
        ),
        worker_sync_interval_seconds=_bounded_int(
            os.getenv("ALBAYAN_META_WORKER_SYNC_INTERVAL_SECONDS"), 20, 10, 120
        ),
        webhook_verify_token=(
            os.getenv("ALBAYAN_META_WEBHOOK_VERIFY_TOKEN") or ""
        ).strip(),
        allowlist_required=allowlist_required,
    )


class MetaAdsError(RuntimeError):
    def __init__(
        self,
        code: str,
        public_message: str,
        *,
        retryable: bool = False,
        provider_code: str = "",
    ):
        super().__init__(public_message)
        self.code = _clean_text(code, 40) or "meta_error"
        self.public_message = _clean_text(public_message, 240) or "Meta synchronization failed"
        self.retryable = bool(retryable)
        # Meta's own numeric error code (e.g. "10", "80004", "100.33").
        # Displayed beside the public message so a stuck ad can be diagnosed
        # from a screenshot without guessing which request Meta rejected.
        self.provider_code = _clean_text(provider_code, 20)


class _PagedRows(list):
    """The rows of one paged Graph read (a plain list to every caller). ``truncated`` is True when
    the page cap ended the read while Meta still offered a next page: the rows are not all of them."""

    truncated = False


class MetaAdsClient:
    """Small fixed-host client; access tokens are sent only in an auth header."""

    def __init__(self, config: MetaAdsConfig):
        if not config.configured:
            raise MetaAdsError("not_configured", "Meta Ads connection is not configured")
        self.config = config
        self._account_cache: dict[str, dict[str, Any]] = {}
        self._account_page_cache: dict[str, dict[str, dict[str, str]]] = {}
        self._page_avatar_cache: dict[str, str] = {}
        # Most-recent ad's rendered preview documents, keyed by (ad_id,
        # [(ad_format, html)]): the snapshot builder reads the same documents
        # twice (page-name pass, then media pass) and must not pay Meta twice.
        self._preview_doc_cache: tuple[str, list[tuple[str, str]]] = ("", [])

    def _ensure_allowed_account(self, account_id: Any) -> str:
        normalized = _account_id(account_id)
        allowed = set(self.config.allowed_account_ids)
        if (allowed or self.config.allowlist_required) and normalized not in allowed:
            raise MetaAdsError("account_not_allowed", "This Meta ad account is not allowed")
        return normalized

    def _safe_error(
        self, response: httpx.Response, payload: Any, *, lane: str = "admin", subjects: tuple[str, ...] = ()
    ) -> MetaAdsError:
        status = int(response.status_code or 0)
        error = payload.get("error") if isinstance(payload, dict) else {}
        code = str(error.get("code") or status or "meta_error") if isinstance(error, dict) else str(status)
        subcode = str(error.get("error_subcode") or "") if isinstance(error, dict) else ""
        provider_code = f"{code}.{subcode}" if subcode else code
        if code == "190":
            return MetaAdsError("authorization", "Meta authorization failed. Reconnect the access token.", provider_code=provider_code)
        # 4/17/32/613 are classic Graph throttling; the 80xxx family is the
        # Marketing API's per-ad-account/business throttling, which arrives as
        # a plain HTTP 400. Both mean "wait, then continue" — treating them as
        # permanent failures is what used to freeze photos and budgets behind
        # multi-hour backoffs whenever an account was busy. Which lanes wait is
        # decided by the limit's scope (_record_meta_throttle, PLAN P3-00b).
        # Read before the HTTP status (R2): Meta also sends a limit as HTTP 403.
        if status == 429 or code in {
            "4", "17", "32", "613",
            "80000", "80001", "80002", "80003", "80004",
            "80005", "80006", "80008", "80009", "80014",
        }:
            usage_percent, regain_seconds = _response_usage(response)
            _record_meta_throttle(
                response,
                code,
                lane=lane,
                subjects=subjects,
                seconds=max(_estimated_backoff_seconds(response), regain_seconds),
                reason=f"meta_{provider_code}",
                usage_percent=usage_percent,
                persist=_server_token_matches(self.config),
                subcode=subcode,
            )
            return MetaAdsError("rate_limited", "Meta is temporarily limiting synchronization. Albayan will retry.", retryable=True, provider_code=provider_code)
        if status in {401, 403}:
            return MetaAdsError("authorization", "Meta authorization failed. Reconnect the access token.", provider_code=provider_code)
        if status == 404 or code == "803" or (code == "100" and subcode == "33"):  # plain 100 = invalid parameter, retried via the slim fallback
            return MetaAdsError("not_found", "The selected Meta ad was not found or is no longer accessible.", provider_code=provider_code)
        # Graph codes 1 ("unknown"/"please reduce the amount of data") and 2
        # ("service temporarily unavailable") are transient in practice. They
        # must keep the short retry clock, otherwise one hiccup parks an ad's
        # photos and page name behind a multi-hour backoff.
        if (
            status >= 500
            or code in {"1", "2", "1200"}  # 1200: Messenger "Temporary send message failure"
            or (isinstance(error, dict) and error.get("is_transient") is True)
        ):
            return MetaAdsError("temporary", "Meta is temporarily unavailable. Albayan will retry.", retryable=True, provider_code=provider_code)
        user_msg = str(error.get("error_user_msg") or "").strip() if isinstance(error, dict) else ""
        return MetaAdsError("request_failed", (_clean_text(user_msg)[:240] if user_msg else "Meta could not return the requested ad information."), provider_code=provider_code)

    def _get(
        self, path: str, params: dict[str, Any] | None = None, *, use_headroom: bool = False
    ) -> dict[str, Any]:
        return self._request("GET", path, params=params, use_headroom=use_headroom)

    def _post(
        self,
        path: str,
        data: dict[str, Any] | None = None,
        *,
        access_token: str | None = None,
    ) -> dict[str, Any]:
        """POST form data to Graph (Social Studio publishing and replies).

        ``access_token`` lets a call use a Page token instead of the system
        token (such a call goes on the page lane); the appsecret_proof is always
        computed for the token actually sent. Nested dict/list values are
        JSON-encoded the way Graph expects.
        """
        form: dict[str, Any] = {}
        for key, value in (data or {}).items():
            if value is None:
                continue
            if isinstance(value, bool):
                form[str(key)] = "true" if value else "false"
            elif isinstance(value, (dict, list)):
                form[str(key)] = json.dumps(value, separators=(",", ":"), ensure_ascii=False)
            else:
                form[str(key)] = str(value)
        return self._request("POST", path, data=form, access_token=access_token)

    def page_access_token(self, page_id: Any) -> str:
        """Page token for publishing/replying, cached in memory for 50 minutes.

        Never persisted and never logged: the cache lives only in this process.
        Read on the page lane (a reply never waits behind the admin lane).
        """
        clean_id = re.sub(r"\D", "", str(page_id or ""))
        if not clean_id:
            raise MetaAdsError("invalid_path", "Invalid Meta page id")
        with _PAGE_TOKEN_LOCK:
            cached = _PAGE_TOKEN_CACHE.get(clean_id)
            if cached and cached[1] > time.monotonic():
                return cached[0]
        with meta_call_lane("page", subject=clean_id):
            payload = self._get(clean_id, {"fields": "access_token"})
        token = str(payload.get("access_token") or "")
        if not token:
            raise MetaAdsError(
                "authorization",
                "Albayan's Meta token cannot manage this page. Reconnect the access token.",
            )
        with _PAGE_TOKEN_LOCK:
            _PAGE_TOKEN_CACHE[clean_id] = (token, time.monotonic() + _PAGE_TOKEN_TTL_SECONDS)
        return token

    def _request(
        self,
        method: str,
        path: str,
        *,
        params: dict[str, Any] | None = None,
        data: dict[str, Any] | None = None,
        access_token: str | None = None,
        use_headroom: bool = False,
        lane: str | None = None,
    ) -> dict[str, Any]:
        """One Graph call on one lane (PLAN P3-00a).

        ``lane`` is "admin" by default: a call made inside a meta_call_lane block goes on that
        block's lane, and a call sent with a Page token goes on the page lane. ``use_headroom``
        applies to the admin lane only.
        """
        safe_path = str(path or "").strip("/")
        if not safe_path or ".." in safe_path or not re.fullmatch(r"[A-Za-z0-9_/-]+", safe_path):
            raise MetaAdsError("invalid_path", "Invalid Meta API request")
        lane_name, subject = _resolve_call_lane(lane, access_token)
        subjects = _call_subjects(lane_name, safe_path, access_token, subject)
        token = str(access_token or self.config.access_token)
        query = dict(params or {})
        form = dict(data or {})
        if self.config.app_secret:
            proof = hmac.new(
                self.config.app_secret.encode("utf-8"),
                token.encode("utf-8"),
                hashlib.sha256,
            ).hexdigest()
            if method == "POST":
                form["appsecret_proof"] = proof
            else:
                query["appsecret_proof"] = proof
        url = f"https://graph.facebook.com/{self.config.graph_version}/{safe_path}"
        # The callers of one lane share its lock and pacing clock, so separate jobs
        # never unknowingly exhaust the same allowance at the same time. The admin
        # lane is every caller from before the lanes (background import, details
        # refresh, manual actions, webhook wake-up, partner statistics, funds, link);
        # a slow or paused lane never holds up the studio_results or page lane.
        with _lane_request_lock(lane_name):
            server_config = _server_token_matches(self.config)
            if server_config:
                _refresh_meta_provider_state()
                if lane_name != "admin":
                    _refresh_meta_lane_state()
            if _lane_refusal_seconds(lane_name, subjects, use_headroom):
                raise MetaAdsError(
                    "rate_limited",
                    "Meta synchronization is paused safely and will resume automatically.",
                    retryable=True,
                )
            last_request = _lane_last_request(lane_name)
            elapsed = time.monotonic() - last_request
            wait_seconds = _meta_request_interval_seconds() - elapsed
            if server_config and last_request and wait_seconds > 0:
                time.sleep(min(wait_seconds, _meta_request_interval_seconds()))  # never longer than one interval
            before_send = _META_BEFORE_SEND.get()
            if before_send is not None:
                before_send()  # before_meta_send: raising here sends nothing
            try:
                with httpx.Client(
                    timeout=float(self.config.request_timeout_seconds),
                    follow_redirects=False,
                    headers={
                        "Authorization": f"Bearer {token}",
                        "Accept": "application/json",
                        "User-Agent": "Albayan-Meta-Read-Sync/1.0",
                    },
                ) as client:
                    request_kwargs: dict[str, Any] = (
                        {"data": form} if method == "POST" else {"params": query}
                    )
                    with client.stream(method, url, **request_kwargs) as response:
                        response_body = _read_capped_response_body(
                            response, 6 * 1024 * 1024
                        )
            except (httpx.ReadTimeout, httpx.WriteTimeout, httpx.ReadError, httpx.WriteError, httpx.RemoteProtocolError, httpx.CloseError):
                # The request left the building: Meta may have applied it.
                _touch_lane_clock(lane_name)
                raise MetaAdsError("timeout", "Meta did not answer in time. Albayan will retry.", retryable=True)
            except (httpx.TimeoutException, httpx.NetworkError, httpx.TransportError):
                _touch_lane_clock(lane_name)
                raise MetaAdsError("network", "Meta could not be reached. Albayan will retry.", retryable=True)
            _touch_lane_clock(lane_name)
            if response_body is None:
                raise MetaAdsError("response_too_large", "Meta returned too much data for one synchronization.")
            try:
                payload = json.loads(response_body)
            except ValueError:
                payload = {}
            if not 200 <= response.status_code < 300 or (isinstance(payload, dict) and payload.get("error")):
                error = self._safe_error(response, payload, lane=lane_name, subjects=subjects)
                # Only a dead token (Graph code 190, any subcode, or HTTP 401) is forgotten; a
                # permission refusal or a limit sent as 403 leaves a working Page token cached.
                if access_token and (response.status_code == 401 or error.provider_code.split(".")[0] == "190"):
                    _evict_page_token(str(access_token))
                raise error
            _observe_meta_response(response, self.config, lane=lane_name, subjects=subjects)
            if not isinstance(payload, dict):
                raise MetaAdsError("invalid_response", "Meta returned an invalid response.")
            return payload

    def _paged(self, path: str, params: dict[str, Any], *, max_pages: int = 5) -> list[dict[str, Any]]:
        rows = _PagedRows()
        cursor = ""
        for _ in range(max_pages):
            page_params = dict(params)
            if cursor:
                page_params["after"] = cursor
            payload = self._get(path, page_params)
            data = payload.get("data")
            if isinstance(data, list):
                rows.extend(row for row in data if isinstance(row, dict))
            paging = payload.get("paging") if isinstance(payload.get("paging"), dict) else {}
            cursors = paging.get("cursors") if isinstance(paging.get("cursors"), dict) else {}
            next_cursor = _clean_text(cursors.get("after"), 300)
            if not paging.get("next") or not next_cursor or next_cursor == cursor:
                break
            cursor = next_cursor
        else:
            rows.truncated = True  # the cap stopped the read with a next page still on offer
        return rows

    def list_accounts(self) -> list[dict[str, Any]]:
        rows = self._paged(
            "me/adaccounts",
            {
                "fields": "id,account_id,name,account_status,currency,timezone_name",
                "limit": 100,
            },
            max_pages=5,
        )
        result: list[dict[str, Any]] = []
        for row in rows:
            try:
                account_id = self._ensure_allowed_account(row.get("account_id") or row.get("id"))
            except MetaAdsError:
                continue
            normalized = {
                "id": account_id,
                "name": _clean_text(row.get("name"), 160) or f"Ad account {account_id}",
                "currency": _clean_text(row.get("currency"), 12).upper(),
                "timezone": _clean_text(row.get("timezone_name"), 80),
                "status": _metric_int(row.get("account_status")),
            }
            self._account_cache[account_id] = normalized
            result.append(normalized)
        return result

    def _get_account_page_identity(
        self, account_id: Any, page_id: Any
    ) -> dict[str, str]:
        """Resolve Page names through the ad account without needing Page assets.

        A read-only system user can often read an ad's Page through the ad
        account's ``promote_pages`` edge even when reading the Page node or
        Page post directly is denied. The result is cached per account so a
        batch of ads costs at most one optional Graph request.
        """

        normalized_account = self._ensure_allowed_account(account_id)
        normalized_page = _clean_text(page_id, 40)
        if not _META_ID_RE.fullmatch(normalized_page):
            return {}
        if normalized_account not in self._account_page_cache:
            identities: dict[str, dict[str, str]] = {}
            try:
                rows = self._paged(
                    f"act_{normalized_account}/promote_pages",
                    {"fields": "id,name,category", "limit": 100},
                    max_pages=10,
                )
            except MetaAdsError:
                rows = []
            for row in rows:
                candidate_id = _clean_text(row.get("id"), 40)
                if not _META_ID_RE.fullmatch(candidate_id):
                    continue
                identities[candidate_id] = {
                    "id": candidate_id,
                    "name": _clean_text(row.get("name"), 240),
                    "category": _clean_text(row.get("category"), 160),
                }
            self._account_page_cache[normalized_account] = identities
        return dict(self._account_page_cache[normalized_account].get(normalized_page) or {})

    def list_ads(
        self, account_id: Any, search: str = "", *, max_pages: int = 5
    ) -> list[dict[str, Any]]:
        normalized_account = self._ensure_allowed_account(account_id)
        pages = min(max(int(max_pages or 5), 1), 100)
        base_params = {
            # Meta can omit ads that are still being reviewed when an ads
            # edge is read without an explicit effective-status filter.
            # Albayan must discover those new objects too, but should not
            # resurrect deleted or archived history.
            "effective_status": json.dumps(
                list(_META_DISCOVERABLE_EFFECTIVE_STATUSES),
                separators=(",", ":"),
            ),
            "limit": 100,
        }
        try:
            rows = self._paged(
                f"act_{normalized_account}/ads",
                {
                    **base_params,
                    # Field expansion keeps the fast discovery pass to one request
                    # per account while still carrying enough information to make
                    # a useful, accounting-neutral Albayan draft immediately.
                    "fields": (
                        "id,name,status,effective_status,configured_status,account_id,"
                        "adset_id,campaign_id,created_time,updated_time,"
                        "adset{id,name,status,effective_status,daily_budget,lifetime_budget,"
                        "budget_remaining,start_time,end_time},"
                        "campaign{id,name,status,effective_status,daily_budget,lifetime_budget,"
                        "budget_remaining,start_time,stop_time,objective,buying_type},"
                        "creative{id,name,thumbnail_url,image_url,image_hash,video_id,object_id,"
                        "object_story_id,effective_object_story_id,object_story_spec,asset_feed_spec}"
                    ),
                },
                max_pages=pages,
            )
        except MetaAdsError as error:
            if error.code not in {"request_failed", "response_too_large", "temporary"}:
                raise
            # Meta sometimes rejects the heavy expansion outright ("please
            # reduce the amount of data you're asking for"). Finding every ad
            # matters more than inline details, so fall back to the slim ad
            # list with smaller pages; the paced enrichment pass fills in
            # budgets, media and page names shortly afterwards.
            rows = self._paged(
                f"act_{normalized_account}/ads",
                {
                    **base_params,
                    "limit": 50,
                    "fields": (
                        "id,name,status,effective_status,configured_status,account_id,"
                        "adset_id,campaign_id,created_time,updated_time"
                    ),
                },
                max_pages=pages,
            )
        needle = _clean_text(search, 100).casefold()
        result: list[dict[str, Any]] = []
        for row in rows:
            try:
                ad_id = _meta_id(row.get("id"), "Meta ad")
            except MetaAdsError:
                continue
            adset = row.get("adset") if isinstance(row.get("adset"), dict) else {}
            campaign = row.get("campaign") if isinstance(row.get("campaign"), dict) else {}
            creative = row.get("creative") if isinstance(row.get("creative"), dict) else {}
            story_spec = (
                creative.get("object_story_spec")
                if isinstance(creative.get("object_story_spec"), dict)
                else {}
            )
            story_object_id = _story_object_id(creative)
            page_id = _clean_text(story_spec.get("page_id"), 40)
            if not _META_ID_RE.fullmatch(page_id):
                page_id = ""
            if not page_id:
                for story_key in ("effective_object_story_id", "object_story_id"):
                    story_id = _clean_text(creative.get(story_key), 100)
                    candidate = story_id.split("_", 1)[0] if "_" in story_id else ""
                    if _META_ID_RE.fullmatch(candidate):
                        page_id = candidate
                        break
            # The ad account's promoted-pages directory is one cached request
            # per account and usually knows the real Page name immediately, so
            # a brand-new import never has to show "Facebook Page 123…".
            page_name = ""
            page_category = ""
            if page_id:
                identity = self._get_account_page_identity(normalized_account, page_id)
                page_name = _clean_text(identity.get("name"), 240)
                page_category = _clean_text(identity.get("category"), 160)
            daily_budget = _minor_units(
                adset.get("daily_budget") or campaign.get("daily_budget")
            )
            lifetime_budget = _minor_units(
                adset.get("lifetime_budget") or campaign.get("lifetime_budget")
            )
            start_time = _clean_time(
                adset.get("start_time") or campaign.get("start_time")
            )
            # Meta's zero time (1970) means "no end date" (_real_end_time). Each field is read on its
            # own, so a zero ad set end never hides a real campaign stop time.
            end_time = _real_end_time(adset.get("end_time")) or _real_end_time(
                campaign.get("stop_time")
            )
            duration_days = _duration_days(start_time, end_time)
            total_budget, total_budget_kind = _planned_budget(
                daily_budget, lifetime_budget, duration_days
            )
            item = {
                "id": ad_id,
                "name": _clean_text(row.get("name"), 240) or f"Meta ad {ad_id}",
                "status": _clean_text(row.get("configured_status") or row.get("status"), 40),
                "effectiveStatus": _clean_text(row.get("effective_status"), 40),
                "adSetId": _clean_text(row.get("adset_id") or adset.get("id"), 40),
                "adSetName": _clean_text(adset.get("name"), 240),
                "campaignId": _clean_text(row.get("campaign_id") or campaign.get("id"), 40),
                "campaignName": _clean_text(campaign.get("name"), 240),
                "creativeId": _clean_text(creative.get("id"), 40),
                # Existing-post thumbnails need the post attachment lookup in
                # the paced enrichment pass. Showing nothing for a few seconds
                # is safer than displaying Meta's generic Page/profile logo.
                "thumbnailUrl": _creative_thumbnail_url(
                    creative,
                    story_spec,
                    include_generic_thumbnail=not bool(story_object_id),
                ),
                "pageId": page_id,
                "pageName": page_name,
                "pageCategory": page_category,
                "accountId": normalized_account,
                "adSetStatus": _clean_text(
                    adset.get("effective_status") or adset.get("status"), 40
                ),
                "campaignStatus": _clean_text(
                    campaign.get("effective_status") or campaign.get("status"), 40
                ),
                "dailyBudgetMinor": daily_budget,
                "lifetimeBudgetMinor": lifetime_budget,
                "totalBudgetMinor": total_budget,
                "totalBudgetKind": total_budget_kind,
                "budgetRemainingMinor": _minor_units(
                    adset.get("budget_remaining")
                    or campaign.get("budget_remaining")
                ),
                "budgetSource": (
                    "adset"
                    if any(
                        adset.get(key) not in (None, "")
                        for key in ("daily_budget", "lifetime_budget")
                    )
                    else "campaign"
                ),
                "startTime": start_time,
                "endTime": end_time,
                "durationDays": duration_days,
                "createdTime": _clean_time(row.get("created_time")),
                "updatedTime": _clean_time(row.get("updated_time")),
            }
            haystack = " ".join(str(item.get(key) or "") for key in ("id", "name", "adSetName", "campaignName")).casefold()
            if needle and needle not in haystack:
                continue
            result.append(item)
        return result[: min(max(int(max_pages or 5), 1), 100) * 100]

    def list_account_activities(
        self,
        account_id: Any,
        *,
        object_ids: list[str] | tuple[str, ...] = (),
        since: Any = "",
        until: Any = "",
        max_pages: int = 5,
    ) -> list[dict[str, Any]]:
        """Read Meta's own edit activity log once for a group of related ads."""
        normalized_account = self._ensure_allowed_account(account_id)
        params: dict[str, Any] = {
            "fields": (
                "actor_id,actor_name,application_id,application_name,"
                "date_time_in_timezone,event_time,event_type,extra_data,"
                "object_id,object_name,object_type,tool,translated_event_type"
            ),
            "limit": 100,
        }
        safe_ids = []
        for value in object_ids:
            candidate = _clean_text(value, 40)
            if _META_ID_RE.fullmatch(candidate) and candidate not in safe_ids:
                safe_ids.append(candidate)
        if safe_ids:
            params["extra_oids"] = json.dumps(safe_ids[:100], separators=(",", ":"))
        for key, raw_value in (("since", since), ("until", until)):
            cleaned = _clean_time(raw_value)
            if not cleaned:
                continue
            try:
                parsed = datetime.fromisoformat(cleaned.replace("Z", "+00:00"))
            except ValueError:
                continue
            params[key] = int(parsed.timestamp())
        rows = self._paged(
            f"act_{normalized_account}/activities",
            params,
            max_pages=min(max(int(max_pages or 5), 1), 10),
        )
        result: list[dict[str, Any]] = []
        for row in rows:
            event_type = _clean_text(row.get("event_type"), 120)
            event_time = _clean_time(
                row.get("event_time") or row.get("date_time_in_timezone")
            )
            object_id = _clean_text(row.get("object_id"), 40)
            if not event_type or not event_time or not _META_ID_RE.fullmatch(object_id):
                continue
            extra_data = _clean_text(row.get("extra_data"), 2000)
            fingerprint = "\0".join(
                (
                    normalized_account,
                    object_id,
                    event_time,
                    event_type,
                    _clean_text(row.get("actor_id"), 80),
                    extra_data,
                )
            )
            result.append(
                {
                    "eventId": hashlib.sha256(fingerprint.encode("utf-8")).hexdigest(),
                    "eventTime": event_time,
                    "eventType": event_type,
                    "eventLabel": _clean_text(row.get("translated_event_type"), 240),
                    "actorId": _clean_text(row.get("actor_id"), 80),
                    "actorName": _clean_text(row.get("actor_name"), 160),
                    "applicationName": _clean_text(row.get("application_name"), 160),
                    "objectId": object_id,
                    "objectName": _clean_text(row.get("object_name"), 240),
                    "objectType": _clean_text(row.get("object_type"), 80),
                    "tool": _clean_text(row.get("tool"), 120),
                    "extraData": extra_data,
                }
            )
        result.sort(key=lambda item: (item["eventTime"], item["eventId"]))
        return result

    def _get_account(self, account_id: str) -> dict[str, Any]:
        account_id = self._ensure_allowed_account(account_id)
        cached = self._account_cache.get(account_id)
        if cached:
            return cached
        row = self._get(
            f"act_{account_id}",
            {"fields": "id,account_id,name,account_status,currency,timezone_name"},
        )
        normalized = {
            "id": account_id,
            "name": _clean_text(row.get("name"), 160) or f"Ad account {account_id}",
            "currency": _clean_text(row.get("currency"), 12).upper(),
            "timezone": _clean_text(row.get("timezone_name"), 80),
            "status": _metric_int(row.get("account_status")),
        }
        self._account_cache[account_id] = normalized
        return normalized

    def get_campaign_name(self, campaign_id: Any) -> str:
        """One small read of a campaign's name (D26 studio-code check after a slim ads read)."""
        row = self._get(_meta_id(campaign_id, "Meta campaign"), {"fields": "id,name"})
        return _clean_text(row.get("name"), 240)

    def get_campaign(self, campaign_id: Any) -> dict[str, Any]:
        """One campaign as the studio desk's link step reads it (D26, P3-02).

        ONE paced GET of the campaign (with its ad sets' budgets expanded), plus the owning ad
        account's currency (one more paced GET, and only for an allowlisted account). Budgets are
        Meta's minor units of that currency (0 when not set at that level).

        ``name`` is cleaned for storage (no angle brackets or NUL); ``nameExact`` is False when that
        cleaning dropped characters, so the stored name is not Meta's and must never be written back
        to Meta as the campaign's old name.
        """
        clean = _meta_id(campaign_id, "Meta campaign")
        row = self._get(
            clean,
            {"fields": "id,name,account_id,effective_status,daily_budget,lifetime_budget,"
                       "adsets.limit(50){daily_budget,lifetime_budget}"},
        )
        if str(row.get("id") or "") != clean:
            raise MetaAdsError("not_found", "The selected Meta campaign was not found or is no longer accessible.")
        try:
            account = _account_id(row.get("account_id"))
        except MetaAdsError:
            account = ""
        adsets_node = row.get("adsets") if isinstance(row.get("adsets"), dict) else {}
        adsets = [item for item in (adsets_node.get("data") or []) if isinstance(item, dict)]
        currency = ""
        if account and account in set(self.config.allowed_account_ids):
            try:
                currency = _clean_text(self._get_account(account).get("currency"), 12).upper()
            except MetaAdsError as error:
                if error.retryable:
                    raise
        raw_name = str(row.get("name") or "")
        name = _clean_text(raw_name, 400)
        return {
            "id": clean,
            "name": name,
            "nameExact": name == raw_name.strip(),  # outer spaces aside, nothing was dropped or cut
            "accountId": account,
            "effectiveStatus": _clean_text(row.get("effective_status"), 40),
            "dailyBudgetMinor": _minor_units(row.get("daily_budget")),
            "lifetimeBudgetMinor": _minor_units(row.get("lifetime_budget")),
            "adSetDailyBudgetMinor": sum(_minor_units(item.get("daily_budget")) for item in adsets),
            "adSetLifetimeBudgetMinor": sum(_minor_units(item.get("lifetime_budget")) for item in adsets),
            "currency": currency,
        }

    def rename_campaign(self, campaign_id: Any, name: Any) -> None:
        """Rename one campaign in Meta (D26 / P0-09b): the ONE write this client makes to an ad object.

        ``POST /{campaign-id}`` with ``name``, on the admin lane (Albayan's system token, which needs
        ``ads_management``), paced and paused like every other call. Only a name that carries the
        studio code is ever sent. Raises MetaAdsError; a timeout may still have renamed it.
        """
        clean = _meta_id(campaign_id, "Meta campaign")
        new_name = _clean_text(name, STUDIO_CAMPAIGN_NAME_MAX)
        if not is_studio_campaign_name(new_name):
            raise MetaAdsError("invalid_request", "A studio campaign name must carry the studio code.")
        payload = self._post(clean, {"name": new_name})
        if payload.get("success") is not True:
            raise MetaAdsError("request_failed", "Meta did not confirm the campaign rename.")

    def get_account_funds(self, account_id: Any, *, use_headroom: bool = False) -> dict[str, Any]:
        """What Meta reports about the money in one ad account (read-only).

        funding_source_details carries the prepaid "available funds" text; Meta can
        refuse that field for some tokens, so a refused read is retried once without it.
        Amounts are the account currency's minor units, as Meta sends them.
        """
        account_id = self._ensure_allowed_account(account_id)
        # Meta shares funding_source_details only with MANAGE (Full control) and
        # is_prepay_account with ADVERTISE/MANAGE on the account, so the fallback asks
        # for neither: a view-only connection still gets the spend limit and amount due.
        slim = "id,account_id,name,account_status,currency,balance,amount_spent,spend_cap"
        refused = False
        try:
            row = self._get(f"act_{account_id}", {"fields": slim + ",is_prepay_account,funding_source_details", "locale": "en_US"}, use_headroom=use_headroom)
        except MetaAdsError as error:
            if error.retryable or error.provider_code.startswith("190"):
                raise  # throttled/down, or a dead token: a second read cannot help
            refused = True
            row = self._get(f"act_{account_id}", {"fields": slim, "locale": "en_US"}, use_headroom=use_headroom)
        details = row.get("funding_source_details")
        details = details if isinstance(details, dict) else {}
        funds_text = _clean_text(details.get("display_string"), 160)
        is_prepay = row.get("is_prepay_account")
        # Read an amount only from a prepaid / stored-balance source: a card's
        # text ("Visa *1234") is not money.
        prepaid_source = _metric_int(details.get("type")) == _META_STORED_BALANCE_TYPE or is_prepay is True
        spend_cap = _minor_units(row.get("spend_cap"))
        spent = _minor_units(row.get("amount_spent"))
        return {
            "id": account_id,
            "name": _clean_text(row.get("name"), 160) or f"Ad account {account_id}",
            "currency": _clean_text(row.get("currency"), 12).upper() or "USD",
            "status": _metric_int(row.get("account_status")),
            "isPrepay": is_prepay if isinstance(is_prepay, bool) else None,
            "fundsText": funds_text,
            "fundsMinor": _funds_text_minor(funds_text) if prepaid_source else None,
            # Meta refused or left out the funding details: it shows funds only with Full control.
            "fundsHidden": refused or not details,
            "readAt": _iso_now(),
            "spendCapMinor": spend_cap,
            "amountSpentMinor": spent,
            "capRemainingMinor": max(spend_cap - spent, 0) if spend_cap > 0 else None,
            "amountDueMinor": _minor_units(row.get("balance")),
            "error": "",
        }

    def _get_ad_image_url(
        self, account_id: str, image_hashes: list[str]
    ) -> str:
        """Resolve the original advertiser image through the allowed ad account."""
        wanted = [
            value
            for value in image_hashes[:20]
            if re.fullmatch(r"[A-Fa-f0-9]{16,128}", value)
        ]
        if not wanted:
            return ""
        payload = self._get(
            f"act_{self._ensure_allowed_account(account_id)}/adimages",
            {
                "fields": "hash,url,url_128,width,height,name",
                "hashes": json.dumps(wanted, separators=(",", ":")),
                "limit": min(len(wanted), 20),
            },
        )
        rows = payload.get("data") if isinstance(payload.get("data"), list) else []
        by_hash = {
            _clean_text(row.get("hash"), 128): row
            for row in rows
            if isinstance(row, dict)
        }
        for image_hash in wanted:
            row = by_hash.get(image_hash) or {}
            for key in ("url", "url_128"):
                safe = _clean_https_url(row.get(key))
                if safe:
                    return safe
        return ""

    def _get_video_thumbnail_url(self, video_ids: list[str]) -> str:
        for video_id in video_ids[:10]:
            try:
                video = self._get(
                    _meta_id(video_id, "Meta video"),
                    {
                        "fields": (
                            "id,picture,"
                            "thumbnails.limit(20){uri,is_preferred,width,height}"
                        )
                    },
                )
            except MetaAdsError:
                continue
            media_url = _video_thumbnail_url(video)
            if media_url:
                return media_url
        return ""

    def _get_object_media_url(self, object_id: Any) -> str:
        """Resolve the promoted photo node when the Page post is unreadable.

        For a boosted photo post, ``creative.object_id`` is the photo itself
        and is sometimes readable even when the post edge is denied. Best
        effort only: any failure simply falls through to the next source.
        """
        candidate = _clean_text(object_id, 40)
        if not _META_ID_RE.fullmatch(candidate):
            return ""
        try:
            node = self._get(candidate, {"fields": "id,images,picture"})
        except MetaAdsError:
            return ""
        best = ""
        best_area = -1
        images = node.get("images") if isinstance(node.get("images"), list) else []
        for row in images[:25]:
            if not isinstance(row, dict):
                continue
            safe = _clean_https_url(row.get("source"))
            if not safe:
                continue
            try:
                area = int(row.get("width") or 0) * int(row.get("height") or 0)
            except (TypeError, ValueError, OverflowError):
                area = 0
            if area > best_area:
                best, best_area = safe, area
        return best or _clean_https_url(node.get("picture"))

    def _get_page_avatar_url(self, page_id: Any) -> str | None:
        """Display-quality Page profile picture URL, cached per page.

        Returns ``None`` when the avatar could not be read. Failures are
        deliberately NOT cached: one transient Meta limit must not poison the
        avatar lookup for every other ad of the same page in this batch.
        """
        candidate = _clean_text(page_id, 40)
        if not _META_ID_RE.fullmatch(candidate):
            return None
        if candidate in self._page_avatar_cache:
            return self._page_avatar_cache[candidate]
        try:
            payload = self._get(
                f"{candidate}/picture",
                {"redirect": "0", "width": 512, "height": 512},
            )
        except MetaAdsError:
            return None
        data = payload.get("data") if isinstance(payload.get("data"), dict) else {}
        url = _clean_https_url(data.get("url"))
        if not url:
            return None
        self._page_avatar_cache[candidate] = url
        return url

    def _get_page_avatar_key(self, page_id: Any) -> str | None:
        """CDN asset key of the Page profile picture (``None`` if unknown)."""
        url = self._get_page_avatar_url(page_id)
        return _cdn_asset_key(url) if url else None

    def get_ad_spend_rows_90d(
        self, account_id: Any, *, max_pages: int = 8
    ) -> list[dict[str, Any]]:
        """Per-ad spend over the last 90 days (partner 'active pages' metric).

        The list's ``truncated`` is True when the page cap stopped the read before Meta's last
        page (more ads spent than one read takes): the caller must not present it as complete.
        """
        normalized_account = self._ensure_allowed_account(account_id)
        rows = self._paged(
            f"act_{normalized_account}/insights",
            {
                "level": "ad",
                "fields": "ad_id,spend,account_currency",
                "date_preset": "last_90d",
                "limit": 250,
            },
            max_pages=min(max(int(max_pages or 8), 1), 20),
        )
        result = _PagedRows()
        result.truncated = getattr(rows, "truncated", False) is True
        for row in rows:
            ad_id = _clean_text(row.get("ad_id"), 40)
            if not _META_ID_RE.fullmatch(ad_id):
                continue
            _, spend_minor = _decimal_amount(row.get("spend"))
            result.append(
                {
                    "adId": ad_id,
                    "spendMinor": spend_minor,
                    "currency": _clean_text(row.get("account_currency"), 12).upper(),
                }
            )
        return result

    def get_ad_page_identity(self, meta_ad_id: Any) -> dict[str, str]:
        """Best-effort Page ID of one Meta ad (history older than Albayan). A retryable failure
        (Albayan's pause, a throttle, a timeout) is raised: it says nothing about the ad."""
        try:
            ad = self._get(
                _meta_id(meta_ad_id, "Meta ad"),
                {
                    "fields": (
                        "id,creative{effective_object_story_id,object_story_id,"
                        "object_story_spec{page_id}}"
                    )
                },
            )
        except MetaAdsError as error:
            if error.retryable:
                raise
            return {}
        creative = ad.get("creative") if isinstance(ad.get("creative"), dict) else {}
        page_id = _creative_page_id(creative)
        return {"pageId": page_id} if page_id else {}

    def get_account_ad_page_map(
        self, account_id: Any, *, max_pages: int = 10
    ) -> dict[str, str]:
        """Bulk ad -> Page mapping straight from the ads edge (100 per request).

        Includes archived/deleted ads so that spend rows from the 90-day
        window can be attributed even when the ad no longer runs. This is how
        thousands of pre-Albayan history ads are mapped in a handful of
        requests instead of one request per ad.
        """
        normalized_account = self._ensure_allowed_account(account_id)
        params = {
            "fields": (
                "id,creative{effective_object_story_id,object_story_id,"
                "object_story_spec{page_id}}"
            ),
            "limit": 100,
        }
        wide_statuses = list(_META_DISCOVERABLE_EFFECTIVE_STATUSES) + [
            "ARCHIVED",
            "DELETED",
            "CAMPAIGN_GROUP_PAUSED",
        ]
        pages = min(max(int(max_pages or 10), 1), 30)
        try:
            rows = self._paged(
                f"act_{normalized_account}/ads",
                {
                    **params,
                    "effective_status": json.dumps(
                        wide_statuses, separators=(",", ":")
                    ),
                },
                max_pages=pages,
            )
        except MetaAdsError as error:
            if error.code == "rate_limited":
                raise
            try:
                rows = self._paged(
                    f"act_{normalized_account}/ads", dict(params), max_pages=pages
                )
            except MetaAdsError:
                return {}
        result: dict[str, str] = {}
        for row in rows:
            if not isinstance(row, dict):
                continue
            ad_id = _clean_text(row.get("id"), 40)
            if not _META_ID_RE.fullmatch(ad_id):
                continue
            creative = row.get("creative") if isinstance(row.get("creative"), dict) else {}
            page_id = _creative_page_id(creative)
            if page_id:
                result[ad_id] = page_id
        return result

    def get_ad_preview_media_url(
        self, ad_id: Any, page_id: Any = "", trace: list[str] | None = None
    ) -> str:
        """Extract the rendered creative image from Meta's official ad preview.

        The previews edge renders the ad exactly as Ads Manager displays it,
        even when the underlying Page post/photo nodes are not readable with
        an ads_read token — this is the of-last-resort source for boosted
        client-page posts. The iframe URL is a signed public document; it is
        fetched WITHOUT the access token and scanned for creative images
        (plain tags AND script-embedded URLs), with the Page avatar filtered
        out. Every dead end is recorded in ``trace`` for diagnosis.
        """
        log = trace if isinstance(trace, list) else []
        ad_id = _meta_id(ad_id, "Meta ad")
        avatar_key = self._get_page_avatar_key(page_id) if page_id else None
        for html_text in self._iter_ad_preview_documents(ad_id, log):
            candidates = _preview_image_candidates(html_text)
            for candidate in candidates:
                candidate_key = _cdn_asset_key(candidate)
                if avatar_key and candidate_key and candidate_key == avatar_key:
                    continue
                return candidate
            log.append("preview:no_media" if not candidates else "preview:only_avatar")
        return ""

    def get_ad_preview_page_name(
        self, ad_id: Any, page_id: Any, trace: list[str] | None = None
    ) -> str:
        """The page's rendered display name from Meta's official ad preview.

        The preview document renders the page header even while the ad is
        still PENDING_REVIEW and the Page node itself is unreadable to a
        read-only token — the of-last-resort name source for brand-new client
        pages. Only candidates anchored to the page id are accepted (never
        arbitrary preview text), so a wrong name cannot be minted.
        """
        log = trace if isinstance(trace, list) else []
        ad_id = _meta_id(ad_id, "Meta ad")
        normalized_page = _clean_text(page_id, 40)
        if not _META_ID_RE.fullmatch(normalized_page):
            return ""
        for html_text in self._iter_ad_preview_documents(ad_id, log):
            for name in _preview_page_name_candidates(html_text, normalized_page):
                return name
            log.append("preview:no_page_name")
        return ""

    def _iter_ad_preview_documents(self, ad_id: str, log: list[str]):
        """Yield rendered preview documents for an ad, one per ad format.

        Successfully fetched documents are cached for the most recent ad so
        a second reader (name pass, then media pass, of the same snapshot)
        replays them without new requests; failed formats are not cached.
        """
        cached_id, cached_docs = self._preview_doc_cache
        if cached_id != ad_id:
            cached_docs = []
            self._preview_doc_cache = (ad_id, cached_docs)
        for _cached_format, cached_text in list(cached_docs):
            yield cached_text
        done_formats = {fmt for fmt, _ in cached_docs}
        for ad_format in ("DESKTOP_FEED_STANDARD", "MOBILE_FEED_STANDARD"):
            if ad_format in done_formats:
                continue
            try:
                payload = self._get(
                    f"{ad_id}/previews", {"ad_format": ad_format}
                )
            except MetaAdsError as error:
                log.append(f"preview:{error.provider_code or error.code}")
                if error.code == "rate_limited":
                    break
                continue
            rows = payload.get("data") if isinstance(payload.get("data"), list) else []
            body = rows[0].get("body") if rows and isinstance(rows[0], dict) else ""
            match = _PREVIEW_IFRAME_SRC_RE.search(str(body or ""))
            if not match:
                log.append("preview:no_iframe")
                continue
            iframe_url = _clean_facebook_preview_url(
                _html_attr_unescape(match.group(1))
            )
            if not iframe_url:
                log.append("preview:host")
                continue
            try:
                with httpx.Client(
                    timeout=float(self.config.request_timeout_seconds),
                    follow_redirects=False,
                    headers={
                        "User-Agent": "Albayan-Meta-Read-Sync/1.0",
                        "Accept": "text/html",
                    },
                ) as web:
                    current_url = iframe_url
                    response = None
                    response_body = b""
                    for redirect_count in range(4):
                        with web.stream("GET", current_url) as streamed_response:
                            response_body = _read_capped_response_body(
                                streamed_response, 3 * 1024 * 1024
                            )
                            response = streamed_response
                        if response_body is None:
                            log.append("preview:too_large")
                            response = None
                            break
                        if response.status_code not in {301, 302, 303, 307, 308}:
                            break
                        if redirect_count >= 3:
                            log.append("preview:redirects")
                            response = None
                            break
                        location = str(response.headers.get("location") or "")
                        next_url = _clean_facebook_preview_url(
                            urljoin(current_url, location)
                        )
                        if not next_url:
                            log.append("preview:redirect_host")
                            response = None
                            break
                        current_url = next_url
            except httpx.HTTPError:
                # Timeouts, network drops AND decoding errors: any transport
                # failure just skips this format — it must never abort the
                # caller's whole sync/backfill pass.
                log.append("preview:network")
                continue
            if response is None:
                continue
            if response.status_code != 200:
                log.append(f"preview:http{int(response.status_code)}")
                continue
            encoding = response.charset_encoding or "utf-8"
            try:
                response_text = response_body.decode(encoding, errors="replace")
            except LookupError:
                response_text = response_body.decode("utf-8", errors="replace")
            cached_docs.append((ad_format, response_text))
            yield response_text

    def get_ad_snapshot(self, ad_id: Any) -> dict[str, Any]:
        ad_id = _meta_id(ad_id, "Meta ad")
        try:
            ad = self._get(
                ad_id,
                {
                    "fields": (
                        "id,name,status,effective_status,configured_status,adset_id,"
                        "campaign_id,account_id,created_time,updated_time,"
                        "adset{id,name,status,effective_status,daily_budget,lifetime_budget,"
                        "budget_remaining,start_time,end_time,optimization_goal,billing_event},"
                        "campaign{id,name,status,effective_status,daily_budget,lifetime_budget,"
                        "budget_remaining,start_time,stop_time,objective,buying_type},"
                        "creative{id,name,thumbnail_url,image_url,image_hash,video_id,object_id,"
                        "object_story_id,effective_object_story_id,object_story_spec,asset_feed_spec},"
                        "insights.date_preset(maximum){spend,reach,impressions,clicks,actions}"
                    )
                },
            )
        except MetaAdsError as error:
            if error.code not in {"request_failed", "response_too_large", "temporary"}:
                raise
            # Meta occasionally rejects the combined expansion for one ad
            # ("please reduce the amount of data"). The photos, page name and
            # budgets of that ad must not be lost to that: fall back to the
            # slim core read and let the dedicated adset/campaign/creative/
            # insights lookups below fill in every remaining detail.
            ad = self._get(
                ad_id,
                {
                    "fields": (
                        "id,name,status,effective_status,configured_status,adset_id,"
                        "campaign_id,account_id,created_time,updated_time,creative{id}"
                    )
                },
            )
        account_id = self._ensure_allowed_account(ad.get("account_id"))
        try:
            account = self._get_account(account_id)
        except MetaAdsError:
            # Account metadata is cosmetic here; a throttled read must not
            # sink the snapshot. apply_meta_snapshot preserves the previously
            # known account name and currency.
            account = {"name": "", "currency": ""}
        embedded_adset = ad.get("adset") if isinstance(ad.get("adset"), dict) else {}
        embedded_campaign = (
            ad.get("campaign") if isinstance(ad.get("campaign"), dict) else {}
        )
        adset_id = _meta_id(
            ad.get("adset_id") or embedded_adset.get("id"), "Meta ad set"
        )
        campaign_id = _meta_id(
            ad.get("campaign_id") or embedded_campaign.get("id"), "Meta campaign"
        )
        adset = embedded_adset
        if not adset.get("name"):
            # Budget/schedule details are important but must never sink the
            # whole snapshot (which also carries the photo and page identity).
            # apply_meta_snapshot preserves the previous budget block when a
            # degraded pass could not read it.
            try:
                adset = self._get(
                    adset_id,
                    {
                        "fields": "id,name,status,effective_status,daily_budget,lifetime_budget,budget_remaining,start_time,end_time,optimization_goal,billing_event"
                    },
                )
            except MetaAdsError:
                adset = embedded_adset
        campaign = embedded_campaign
        if not campaign.get("name"):
            try:
                campaign = self._get(
                    campaign_id,
                    {
                        "fields": "id,name,status,effective_status,daily_budget,lifetime_budget,budget_remaining,start_time,stop_time,objective,buying_type"
                    },
                )
            except MetaAdsError:
                campaign = embedded_campaign
        creative = ad.get("creative") if isinstance(ad.get("creative"), dict) else {}
        creative_id = ""
        try:
            if creative.get("id"):
                creative_id = _meta_id(creative.get("id"), "Meta creative")
        except MetaAdsError:
            creative_id = ""
        inline_story_spec = (
            creative.get("object_story_spec")
            if isinstance(creative.get("object_story_spec"), dict)
            else {}
        )
        creative_details_attempted = False
        if creative_id and (
            not (creative.get("thumbnail_url") or creative.get("image_url"))
            or not inline_story_spec
        ):
            # Meta's creative node exposes the same thumbnail used in Ads
            # Manager. It is optional and must never make core ad sync fail.
            creative_details_attempted = True
            creative_fields = (
                "id,name,thumbnail_url,image_url,image_hash,video_id,object_id,"
                "object_story_id,effective_object_story_id,object_story_spec,"
                "asset_feed_spec"
            )
            try:
                creative_details = self._get(
                    creative_id,
                    {
                        "fields": creative_fields,
                        "thumbnail_width": 512,
                        "thumbnail_height": 512,
                    },
                )
                creative = {**creative, **creative_details}
            except MetaAdsError:
                # Some tokens can read the ad's adcreatives edge even when the
                # creative node itself is denied. One more best-effort route to
                # the real photo before giving up.
                try:
                    edge = self._get(
                        f"{ad_id}/adcreatives",
                        {
                            "fields": creative_fields,
                            "thumbnail_width": 512,
                            "thumbnail_height": 512,
                            "limit": 1,
                        },
                    )
                    edge_rows = edge.get("data") if isinstance(edge.get("data"), list) else []
                    if edge_rows and isinstance(edge_rows[0], dict):
                        creative = {**creative, **edge_rows[0]}
                except MetaAdsError:
                    pass
        story_spec = (
            creative.get("object_story_spec")
            if isinstance(creative.get("object_story_spec"), dict)
            else {}
        )
        story_object_id = _story_object_id(creative)
        story_media_url = ""
        story_page_id = ""
        story_page_name = ""
        # Every dead end on the way to the photo is recorded here and stored
        # on the ad when no photo could be resolved, so a stuck ad can be
        # diagnosed from its tooltip instead of guessing.
        media_trace: list[str] = []
        if story_object_id:
            # For an existing Page post this is the authoritative displayed
            # media. Meta's creative.thumbnail_url can instead be the Page
            # avatar, which is exactly the wrong-photo problem reported by the
            # user. This lookup is best-effort and paced by the sync worker.
            try:
                post = self._get(
                    story_object_id,
                    {
                        "fields": (
                            "id,full_picture,from{id,name},"
                            "attachments.limit(1){media,subattachments.limit(10){media}}"
                        )
                    },
                )
                story_media_url = _story_media_url(post)
                story_page_id, story_page_name = _story_page_identity(post)
            except MetaAdsError as error:
                media_trace.append(f"post:{error.provider_code or error.code}")
        page_id = _clean_text(story_spec.get("page_id"), 40)
        if not _META_ID_RE.fullmatch(page_id):
            page_id = ""
        if not page_id:
            for story_key in ("effective_object_story_id", "object_story_id"):
                story_id = _clean_text(creative.get(story_key), 100)
                candidate = story_id.split("_", 1)[0] if "_" in story_id else ""
                if _META_ID_RE.fullmatch(candidate):
                    page_id = candidate
                    break
        if not page_id and story_page_id:
            page_id = story_page_id
        page_name = story_page_name
        page_category = ""
        if page_id:
            account_page = self._get_account_page_identity(account_id, page_id)
            if not page_name:
                page_name = _clean_text(account_page.get("name"), 240)
            page_category = _clean_text(account_page.get("category"), 160)
            # Page metadata is best-effort. ads_read commonly exposes the page
            # identity through the creative, while the Page name itself may
            # require separate Page access. A failure here must never prevent
            # importing or refreshing the ad.
            if not page_name or not page_category:
                try:
                    page = self._get(page_id, {"fields": "id,name,category"})
                    direct_page_name = _clean_text(page.get("name"), 240)
                    if direct_page_name:
                        page_name = direct_page_name
                    direct_page_category = _clean_text(page.get("category"), 160)
                    if direct_page_category:
                        page_category = direct_page_category
                except MetaAdsError:
                    pass
            if (
                not page_name
                and not _page_name_failure_active(page_id)
            ):
                # Meta hides a brand-new client page from every direct route
                # while its ad is still in review; the rendered ad preview
                # already shows the page header, so read the name from there.
                # Failures share the backfill's cooldown so an unnameable
                # page cannot re-spend preview requests on every sync pass.
                # Best-effort like every page-metadata read here: no failure
                # of the preview route may ever sink the ad snapshot.
                try:
                    page_name = self.get_ad_preview_page_name(
                        ad_id, page_id, media_trace
                    )
                except Exception:
                    page_name = ""
                if page_name:
                    _forget_page_name_failure(page_id)
                else:
                    _remember_page_name_failure(page_id)
        # The Page profile picture is shown beside (never instead of) the ad's
        # own photo in the ads table. Cached per page for this client's
        # lifetime and best-effort: an unreadable avatar must never fail the
        # snapshot, and apply_meta_snapshot keeps the previously known one.
        page_picture_url = (
            (self._get_page_avatar_url(page_id) or "") if page_id else ""
        )

        thumbnail_url = story_media_url
        thumbnail_source = "story" if thumbnail_url else ""
        if not thumbnail_url:
            thumbnail_url = _creative_thumbnail_url(
                creative, story_spec, include_generic_thumbnail=False
            )
            if thumbnail_url:
                thumbnail_source = "creative"
        if not thumbnail_url:
            try:
                thumbnail_url = self._get_ad_image_url(
                    account_id, _creative_image_hashes(creative, story_spec)
                )
            except MetaAdsError:
                thumbnail_url = ""
            if thumbnail_url:
                thumbnail_source = "ad_image"
        if not thumbnail_url:
            # A boosted photo post exposes its photo as creative.object_id and
            # the photo node is sometimes readable even when the post is not.
            thumbnail_url = self._get_object_media_url(creative.get("object_id"))
            if thumbnail_url:
                thumbnail_source = "object_media"
        if not thumbnail_url:
            thumbnail_url = self._get_video_thumbnail_url(
                _creative_video_ids(creative, story_spec)
            )
            if thumbnail_url:
                thumbnail_source = "video"
        if not thumbnail_url:
            # Boosted client-page posts often deny every direct media route to
            # an ads_read token. Meta's own ad preview still renders the real
            # creative, so extract the picture from there.
            thumbnail_url = self.get_ad_preview_media_url(ad_id, page_id, media_trace)
            if thumbnail_url:
                thumbnail_source = "preview"
        if not thumbnail_url:
            # Some existing-post ads expose no media route at all to an
            # ads_read token. The user prefers SOME honest picture over an
            # empty tile: keep Meta's rendered creative thumbnail even when it
            # is (or may be) the Page profile picture — labelled as such so
            # the UI can say what it is — and fall back to the Page profile
            # picture itself when even that thumbnail is missing.
            if creative_id and not creative_details_attempted:
                # The inline expansion carries Meta's tiny 64px default
                # thumbnail. Before accepting it as the displayed photo, ask
                # once for a display-quality rendition.
                try:
                    larger = self._get(
                        creative_id,
                        {
                            "fields": "id,thumbnail_url",
                            "thumbnail_width": 512,
                            "thumbnail_height": 512,
                        },
                    )
                    if _clean_https_url(larger.get("thumbnail_url")):
                        creative = {**creative, "thumbnail_url": larger.get("thumbnail_url")}
                except MetaAdsError:
                    pass
            candidate = _creative_thumbnail_url(
                creative, story_spec, include_generic_thumbnail=True
            )
            if candidate:
                thumbnail_url = candidate
                thumbnail_source = "meta_fallback"
                if story_object_id and page_id:
                    candidate_key = _cdn_asset_key(candidate)
                    avatar_key = self._get_page_avatar_key(page_id)
                    if candidate_key and avatar_key and candidate_key == avatar_key:
                        thumbnail_source = "page_avatar"
            else:
                media_trace.append("fallback:none")
        if not thumbnail_url and page_id:
            # Final fallback (explicit user request): the Page profile
            # picture, clearly labelled as a substitute for the ad photo.
            avatar_url = self._get_page_avatar_url(page_id)
            if avatar_url:
                thumbnail_url = avatar_url
                thumbnail_source = "page_avatar"
            else:
                media_trace.append("avatar:unavailable")
        # Insights are optional during import. A newly published ad can be
        # visible on the Ads edge while Meta is still reviewing it and before
        # an Insights row exists. That normal delay must never block creation
        # of the safe Albayan draft; later background syncs will fill it in.
        insights_payload = (
            ad.get("insights") if isinstance(ad.get("insights"), dict) else {}
        )
        if not isinstance(insights_payload.get("data"), list):
            try:
                insights_payload = self._get(
                    f"{ad_id}/insights",
                    {
                        "fields": "spend,reach,impressions,clicks,actions",
                        "date_preset": "maximum",
                        "limit": 1,
                    },
                )
            except MetaAdsError:
                # The results read failed (throttle, permission, transient).
                # That is NOT the same as "this ad has spent nothing", and the
                # difference decides whether real spend gets overwritten with
                # zeros. Flag it so apply_meta_snapshot keeps what it knows.
                insights_payload = {"_albayan_insights_unavailable": True}
        insights_unavailable = bool(insights_payload.get("_albayan_insights_unavailable"))
        insights_rows = insights_payload.get("data") if isinstance(insights_payload.get("data"), list) else []
        insights = insights_rows[0] if insights_rows and isinstance(insights_rows[0], dict) else {}
        spend, spend_minor = _decimal_amount(insights.get("spend"))
        raw_actions = insights.get("actions") if isinstance(insights.get("actions"), list) else []
        actions: list[dict[str, Any]] = []
        for row in raw_actions[:50]:
            if not isinstance(row, dict):
                continue
            action_type = _clean_text(row.get("action_type"), 120)
            if not action_type:
                continue
            amount, _ = _decimal_amount(row.get("value"))
            actions.append({"type": action_type, "value": amount})
        priorities = (
            "onsite_conversion.messaging_conversation_started_7d",
            "messaging_conversation_started_7d",
            "lead",
            "purchase",
            "link_click",
        )
        primary = next((row for wanted in priorities for row in actions if row["type"] == wanted), None)
        if primary is None and actions:
            primary = actions[0]
        daily_budget = _minor_units(adset.get("daily_budget") or campaign.get("daily_budget"))
        lifetime_budget = _minor_units(adset.get("lifetime_budget") or campaign.get("lifetime_budget"))
        budget_remaining = _minor_units(adset.get("budget_remaining") or campaign.get("budget_remaining"))
        budget_source = "adset" if any(adset.get(key) not in (None, "") for key in ("daily_budget", "lifetime_budget")) else "campaign"
        start_time = _clean_time(adset.get("start_time") or campaign.get("start_time"))
        # As in list_ads: Meta's zero time is no end, and it never hides a real campaign stop time.
        end_time = _real_end_time(adset.get("end_time")) or _real_end_time(campaign.get("stop_time"))
        duration_days = _duration_days(start_time, end_time)
        total_budget, total_budget_kind = _planned_budget(
            daily_budget, lifetime_budget, duration_days
        )
        total_remaining_budget = _total_remaining_budget(total_budget, spend_minor)
        synced_at = _iso_now()
        next_sync = now_ms() + self.config.sync_interval_minutes * 60_000
        return {
            "metaLinkState": "linked",
            "metaLinkVersion": 1,
            "metaAdId": ad_id,
            "metaAdName": _clean_text(ad.get("name"), 240) or f"Meta ad {ad_id}",
            "metaAdSetId": adset_id,
            "metaAdSetName": _clean_text(adset.get("name"), 240),
            "metaCampaignId": campaign_id,
            "metaCampaignName": _clean_text(campaign.get("name"), 240),
            "metaCreativeId": creative_id,
            "metaThumbnailUrl": thumbnail_url,
            "metaThumbnailSource": thumbnail_source,
            # Version this resolver so a deployment can safely repair already
            # imported rows that were populated from Meta's unreliable generic
            # thumbnail (which can be the Facebook Page/profile picture).
            "metaMediaVersion": _META_MEDIA_VERSION,
            "metaMediaResolvedAt": synced_at,
            # Only kept while no photo could be resolved: the list of doors
            # Meta closed, e.g. "post:10,preview:http302,fallback:avatar".
            "metaMediaTrace": "" if thumbnail_url else ",".join(media_trace)[:200],
            "metaPageId": page_id,
            "metaPageName": page_name,
            "metaPageCategory": page_category,
            "metaPagePictureUrl": page_picture_url,
            "metaAdAccountId": account_id,
            "metaAdAccountName": _clean_text(account.get("name"), 160),
            "metaCurrency": _clean_text(account.get("currency"), 12).upper(),
            "metaConfiguredStatus": _clean_text(ad.get("configured_status") or ad.get("status"), 40),
            "metaEffectiveStatus": _clean_text(ad.get("effective_status"), 40),
            "metaAdSetStatus": _clean_text(adset.get("effective_status") or adset.get("status"), 40),
            "metaCampaignStatus": _clean_text(campaign.get("effective_status") or campaign.get("status"), 40),
            "metaObjective": _clean_text(campaign.get("objective"), 80),
            "metaBudgetSource": budget_source,
            "metaDailyBudgetMinor": daily_budget,
            "metaLifetimeBudgetMinor": lifetime_budget,
            "metaTotalBudgetMinor": total_budget,
            "metaTotalBudgetKind": total_budget_kind,
            "metaBudgetRemainingMinor": budget_remaining,
            "metaTotalRemainingBudgetMinor": total_remaining_budget,
            "metaStartTime": start_time,
            "metaEndTime": end_time,
            "metaDurationDays": duration_days,
            "metaAdCreatedTime": _clean_time(ad.get("created_time")),
            "metaAdUpdatedTime": _clean_time(ad.get("updated_time")),
            "metaSpend": spend,
            "metaSpendMinor": spend_minor,
            "metaReach": _metric_int(insights.get("reach")),
            "metaImpressions": _metric_int(insights.get("impressions")),
            "metaClicks": _metric_int(insights.get("clicks")),
            "metaPrimaryResultType": str(primary.get("type") or "") if primary else "",
            "metaPrimaryResultValue": float(primary.get("value") or 0) if primary else 0.0,
            "metaActions": actions[:25],
            "metaSyncedAt": synced_at,
            "metaLastAttemptAt": synced_at,
            "metaSyncError": "",
            "metaSyncErrorCode": "",
            "metaSyncFailureCount": 0,
            "metaNextSyncAt": next_sync,
            "metaUnlinkedAt": "",
            # Internal marker, stripped before storage: results could not be
            # read this pass, so the zeros above mean "unknown", not "zero".
            "_insightsUnavailable": insights_unavailable,
        }


def get_meta_ads_client() -> MetaAdsClient:
    return MetaAdsClient(load_meta_ads_config())


def _entity_from_row(row: Any, data: dict[str, Any] | None = None) -> dict[str, Any]:
    payload = dict(data) if isinstance(data, dict) else (json_loads(row.get("data_json") or "{}") or {})
    return {
        "id": str(row["id"]),
        "type": str(row["type"]),
        "deleted": bool(row["deleted"]),
        "createdAt": int(row["created_at"]),
        "createdBy": row.get("created_by"),
        "lastModified": int(row["last_modified"]),
        "data": payload,
    }


def _thin_ad_entity(entity: dict[str, Any]) -> dict[str, Any]:
    result = dict(entity)
    result["data"] = _without_inline_media("ads", dict(entity.get("data") or {}))
    return result


def _operation_hash(action: str, ad_id: str, operation_id: str, value: str = "") -> str:
    return hashlib.sha256(f"{action}\0{ad_id}\0{operation_id}\0{value}".encode("utf-8")).hexdigest()


def _history_value(field_name: str, value: Any, currency: str = "USD") -> str:
    if field_name in {"metaDailyBudgetMinor", "metaLifetimeBudgetMinor", "metaTotalBudgetMinor"}:
        return f"{_minor_units(value) / 100:.2f} {currency or 'USD'}"
    return _clean_text(value, 500) or "—"


def _meaningful_changes(old: dict[str, Any], new: dict[str, Any]) -> list[dict[str, str]]:
    changes: list[dict[str, str]] = []
    currency = _clean_text(new.get("metaCurrency") or old.get("metaCurrency"), 12).upper() or "USD"
    for field_name, label in _HISTORY_FIELDS:
        if old.get(field_name) == new.get(field_name):
            continue
        changes.append(
            {
                "field": label,
                "from": _history_value(field_name, old.get(field_name), currency),
                "to": _history_value(field_name, new.get(field_name), currency),
            }
        )
    return changes


def _append_history(data: dict[str, Any], changes: list[dict[str, str]], actor_name: str) -> None:
    if not changes:
        return
    history = data.get("editHistory") if isinstance(data.get("editHistory"), list) else []
    safe_history = [row for row in history if isinstance(row, dict)][-499:]
    safe_history.append(
        {
            "editedAt": _iso_now(),
            "editedBy": _clean_text(actor_name, 120) or "Meta automatic sync",
            "changes": changes[:20],
        }
    )
    data["editHistory"] = safe_history
    data["editCount"] = len(safe_history)


def _append_meta_history(
    data: dict[str, Any],
    changes: list[dict[str, str]],
    actor_name: str,
    *,
    edited_at: Any = "",
    source: str = "snapshot",
    event_id: str = "",
    event_type: str = "",
    object_id: str = "",
    object_type: str = "",
    tool: str = "",
) -> bool:
    if not changes:
        return False
    history = data.get("metaChangeHistory") if isinstance(data.get("metaChangeHistory"), list) else []
    safe_history = [row for row in history if isinstance(row, dict)][-499:]
    safe_event_id = _clean_text(event_id, 80)
    if safe_event_id and any(str(row.get("eventId") or "") == safe_event_id for row in safe_history):
        data["metaChangeHistory"] = safe_history
        data["metaChangeCount"] = len(safe_history)
        return False
    safe_history.append(
        {
            "editedAt": _clean_time(edited_at) or _iso_now(),
            "editedBy": _clean_text(actor_name, 160) or "Meta",
            "changes": changes[:20],
            "source": _clean_text(source, 40) or "snapshot",
            "eventId": safe_event_id,
            "eventType": _clean_text(event_type, 120),
            "objectId": _clean_text(object_id, 40),
            "objectType": _clean_text(object_type, 80),
            "tool": _clean_text(tool, 120),
        }
    )
    data["metaChangeHistory"] = safe_history
    data["metaChangeCount"] = len(safe_history)
    return True


def _activity_change_rows(activity: dict[str, Any]) -> list[dict[str, str]]:
    event_type = _clean_text(activity.get("eventType"), 120)
    readable = _clean_text(activity.get("eventLabel"), 240)
    if not readable:
        readable = " ".join(part for part in event_type.replace("_", " ").split() if part).title()
    object_type = _clean_text(activity.get("objectType"), 80).replace("_", " ").title()
    object_name = _clean_text(activity.get("objectName"), 240)
    object_label = ": ".join(part for part in (object_type, object_name) if part) or "Meta ad"
    changes = [{"field": "Meta activity", "from": object_label, "to": readable or "Updated"}]

    # Some activity rows include structured before/after values. Only expose
    # those specific values instead of copying Meta's complete raw payload.
    extra = _clean_text(activity.get("extraData"), 2000)
    try:
        parsed = json.loads(extra) if extra else {}
    except (TypeError, ValueError, json.JSONDecodeError):
        parsed = {}
    if isinstance(parsed, dict):
        before = parsed.get("old_value", parsed.get("oldValue", parsed.get("before")))
        after = parsed.get("new_value", parsed.get("newValue", parsed.get("after")))
        field_name = _clean_text(
            parsed.get("field") or parsed.get("field_name") or parsed.get("name"), 120
        )
        if before not in (None, "") or after not in (None, ""):
            changes.append(
                {
                    "field": field_name or "Meta value",
                    "from": _clean_text(before, 500) or "—",
                    "to": _clean_text(after, 500) or "—",
                }
            )
    return changes


def _relevant_meta_activities(
    snapshot: dict[str, Any], activities: list[dict[str, Any]] | None
) -> list[dict[str, Any]]:
    relevant_ids = {
        str(snapshot.get(key) or "")
        for key in ("metaAdId", "metaAdSetId", "metaCampaignId", "metaCreativeId")
        if str(snapshot.get(key) or "")
    }
    return [
        row
        for row in (activities or [])
        if isinstance(row, dict) and str(row.get("objectId") or "") in relevant_ids
    ]


def _append_meta_activities(data: dict[str, Any], activities: list[dict[str, Any]]) -> int:
    appended = 0
    for activity in activities:
        actor = _clean_text(activity.get("actorName"), 160)
        if not actor:
            actor = _clean_text(activity.get("applicationName"), 160) or "Meta"
        if _append_meta_history(
            data,
            _activity_change_rows(activity),
            actor,
            edited_at=activity.get("eventTime"),
            source="meta_activity",
            event_id=str(activity.get("eventId") or ""),
            event_type=str(activity.get("eventType") or ""),
            object_id=str(activity.get("objectId") or ""),
            object_type=str(activity.get("objectType") or ""),
            tool=str(activity.get("tool") or ""),
        ):
            appended += 1
    return appended


class MetaDuplicateLinkError(HTTPException):
    """The one 409 that means "two live ads share this Meta ad". The sync worker
    tells it apart from the other 409s (a page or the ad changed mid-write)."""

    def __init__(self) -> None:
        super().__init__(status_code=409, detail="This Meta ad is already linked to another Albayan ad")


def _ensure_unique_link(conn: Any, local_ad_id: str, meta_ad_id: str) -> None:
    # Runs on every sync under the ad's row lock: the database compares the one
    # field and returns at most one id (loading every ad, photos included, into
    # Python here could exhaust memory). Literal type/deleted and the bare
    # expression match the partial index idx_ads_meta_ad_id (add_jsonb_indexes.py).
    # meta_ad_id is always a validated, non-empty _meta_id here.
    row = conn.execute(
        text(
            "SELECT id FROM entities WHERE type='ads' AND deleted=false AND id<>:id "
            f"AND {json_field_sql('metaAdId')}=:meta LIMIT 1"
        ),
        {"id": local_ad_id, "meta": meta_ad_id},
    ).first()
    if row:
        raise MetaDuplicateLinkError()


def _write_ad_data(conn: Any, row: Any, data: dict[str, Any]) -> dict[str, Any]:
    baseline = int(row["last_modified"])
    modified = max(now_ms(), baseline + 1)
    clean = dict(data)
    clean["id"] = str(row["id"])
    clean["_created"] = clean.get("_created") or int(row["created_at"])
    clean["_lastModified"] = modified
    clean["_deleted"] = bool(row["deleted"])
    if row.get("created_by") is not None:
        clean["createdBy"] = str(row["created_by"])
    previous = json_loads(row.get("data_json") or "{}") or {}
    assert_financial_period_open("ads", previous, conn=conn)
    assert_financial_period_open("ads", clean, conn=conn)
    result = conn.execute(
        text(
            "UPDATE entities SET data_json=:data,last_modified=:modified "
            "WHERE type='ads' AND id=:id AND last_modified=:baseline"
        ),
        {
            "data": json_dumps(clean),
            "modified": modified,
            "id": str(row["id"]),
            "baseline": baseline,
        },
    )
    if result.rowcount != 1:
        raise HTTPException(status_code=409, detail="Conflict: ad has changed")
    next_row = dict(row)
    next_row["last_modified"] = modified
    return _entity_from_row(next_row, clean)


def _lock_ad_row(conn: Any, ad_id: str, *, postgres: bool) -> Any:
    suffix = " FOR UPDATE" if postgres else ""
    row = conn.execute(
        text(
            "SELECT type,id,data_json,deleted,created_at,created_by,last_modified "
            "FROM entities WHERE type='ads' AND id=:id LIMIT 1" + suffix
        ),
        {"id": ad_id},
    ).mappings().first()
    if not row or bool(row["deleted"]):
        raise HTTPException(status_code=404, detail="Albayan ad not found")
    return row


def _audit(
    actor_id: str | None,
    action: str,
    resource_id: str,
    message: str,
    metadata: dict[str, Any],
    *,
    resource_type: str = "ads",
) -> None:
    with db_conn() as conn:
        conn.execute(
            text(
                "INSERT INTO audit_logs (id,ts,user_id,action,resource_type,resource_id,message,metadata_json) "
                "VALUES (:id,:ts,:uid,:action,:resource_type,:resource_id,:message,:metadata)"
            ),
            {
                "id": new_id("audit"),
                "ts": now_ms(),
                "uid": actor_id or None,
                "action": action,
                "resource_type": resource_type,
                "resource_id": resource_id,
                "message": message,
                "metadata": json_dumps(metadata or {}),
            },
        )


def _canonical_page_name(value: Any) -> str:
    """Stable human-name key used only after an external-ID match fails."""
    normalized = unicodedata.normalize("NFKC", _clean_text(value, 240))
    normalized = normalized.replace("\u0640", "")  # Arabic tatweel
    normalized = " ".join(normalized.split()).casefold()
    return normalized


def _entity_rows(conn: Any, entity_type: str) -> list[Any]:
    return conn.execute(
        text(
            "SELECT type,id,data_json,deleted,created_at,created_by,last_modified "
            "FROM entities WHERE type=:type AND deleted=false"
        ),
        {"type": entity_type},
    ).mappings().all()


def _scalar_entity_rows(
    conn: Any,
    entity_type: str,
    fields: tuple[tuple[str, str], ...],
    *,
    where_sql: str = "",
    order_by_sql: str = "",
    limit: int | None = None,
    params: dict[str, Any] | None = None,
    parsed_once: bool = False,
) -> list[Any]:
    """Read only small top-level JSON fields, never the full entity blob.

    Meta rows can contain base64 photos and long change histories. Recurring
    discovery/maintenance scans need only a handful of scalar values, so
    projecting them in SQL prevents those large values from being copied out
    of the database and materialized as Python dictionaries every pass.

    ``parsed_once``: on PostgreSQL each row's JSON is cast to jsonb ONCE in a
    subquery (the db.json_fields_select_sql pattern) instead of once per field
    read; where_sql/order_by_sql must then be built with ``parsed=True``.
    """
    parsed = parsed_once and str(get_engine().dialect.name or "") == "postgresql"
    columns = ["id", "created_at", "last_modified"]
    for field_name, alias in fields:
        if not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", alias):
            raise ValueError(f"unsafe scalar alias: {alias!r}")
        columns.append(f"{_json_text_sql(field_name, parsed=parsed)} AS {alias}")
    if parsed:
        query = (
            f"SELECT {','.join(columns)} FROM (SELECT id,created_at,last_modified,"
            "data_json::jsonb AS doc FROM entities WHERE type=:type AND deleted=false "
            "OFFSET 0) AS parsed_once WHERE true"
        )
    else:
        query = (
            f"SELECT {','.join(columns)} FROM entities "
            "WHERE type=:type AND deleted=false"
        )
    if where_sql:
        query += f" AND ({where_sql})"
    if order_by_sql:
        query += f" ORDER BY {order_by_sql}"
    values = {"type": entity_type, **(params or {})}
    if limit is not None:
        query += " LIMIT :_scan_limit"
        values["_scan_limit"] = max(0, int(limit))
    return conn.execute(text(query), values).mappings().all()


def _entity_by_json_field(
    conn: Any, entity_type: str, field_name: str, value: str
) -> tuple[Any | None, dict[str, Any] | None]:
    """Fetch and decode at most one entity selected by a scalar JSON key."""
    if field_name not in {"metaAdId", "metaPageId"}:
        raise ValueError(f"unsupported entity lookup field: {field_name!r}")
    row = conn.execute(
        text(
            "SELECT type,id,data_json,deleted,created_at,created_by,last_modified "
            "FROM entities WHERE type=:type AND deleted=false AND "
            f"COALESCE({json_field_sql(field_name)}, '')=:value LIMIT 1"
        ),
        {"type": entity_type, "value": value},
    ).mappings().first()
    if not row:
        return None, None
    data = json_loads(row.get("data_json") or "{}") or {}
    return (row, data) if isinstance(data, dict) else (None, None)


def guard_meta_ad_page_link(
    conn: Any,
    existing: dict[str, Any] | None,
    requested: dict[str, Any] | None,
    *,
    actor: dict[str, Any] | None = None,
    override_confirmed: bool = False,
) -> None:
    """Reject linking a Meta-imported ad to a DIFFERENT Facebook page's page.

    The completion form let a fast manual choice attach an imported ad to any
    local page, and the sync then preserved that choice forever (manual
    reassignments are deliberately never reverted). Allowed targets: a page
    stamped with the ad's own Facebook id, or one not stamped at all.
    Blocked: a page stamped with another Facebook page's id. Fires only when
    the page LINK actually changes, so records mislinked before this guard
    still accept unrelated edits — and their repair (re-pointing to the
    matching page) is itself an allowed change.

    ONE deliberate escape hatch, at the owner's request: an ADMIN who has
    confirmed the warning (the request-only ``confirmMetaPageOverride`` flag)
    may cross-link anyway — a conscious, warned decision, never a fast
    accident, and never available to employees at all.
    """
    ad_meta_page_id = _clean_text(
        (requested or {}).get("metaPageId") or (existing or {}).get("metaPageId"),
        40,
    )
    if not ad_meta_page_id:
        return
    new_page_id = str((requested or {}).get("pageId") or "").strip()
    old_page_id = str((existing or {}).get("pageId") or "").strip()
    if not new_page_id or new_page_id == old_page_id:
        return
    if conn is None:
        # The generic PATCH route has no open transaction; a short read-only
        # connection is enough to judge the target page.
        with db_conn() as own_conn:
            return guard_meta_ad_page_link(
                own_conn, existing, requested, actor=actor, override_confirmed=override_confirmed
            )
    row, data = _entity_by_id(conn, "pages", new_page_id)
    if row is None or not isinstance(data, dict):
        raise HTTPException(status_code=404, detail="Ad page not found")
    page_meta_id = _clean_text(data.get("metaPageId"), 40)
    if not page_meta_id or page_meta_id == ad_meta_page_id:
        return
    actor_is_admin = (
        str((actor or {}).get("role") or "").strip().lower() == "admin"
    )
    if actor_is_admin and override_confirmed:
        return
    if actor_is_admin:
        detail = (
            "This imported ad ran on Facebook page "
            f"{ad_meta_page_id}, but the chosen local page belongs to "
            f"Facebook page {page_meta_id}. Use the ad form's Change-page "
            "option to confirm this deliberately."
        )
    else:
        detail = (
            "This imported ad ran on Facebook page "
            f"{ad_meta_page_id}, but the chosen local page belongs to "
            f"Facebook page {page_meta_id}. Choose the matching page, leave "
            "the page empty for automatic linking, or ask an administrator."
        )
    raise HTTPException(status_code=409, detail=detail)


def _entity_by_id(conn: Any, entity_type: str, entity_id: str) -> tuple[Any | None, dict[str, Any] | None]:
    row = conn.execute(
        text(
            "SELECT type,id,data_json,deleted,created_at,created_by,last_modified "
            "FROM entities WHERE type=:type AND id=:id AND deleted=false LIMIT 1"
        ),
        {"type": entity_type, "id": entity_id},
    ).mappings().first()
    if not row:
        return None, None
    data = json_loads(row.get("data_json") or "{}") or {}
    return (row, data) if isinstance(data, dict) else (None, None)


def _json_text_sql(field_name: str, *, parsed: bool = False) -> str:
    """json_field_sql, or ``(doc ->> 'f')`` inside a _scalar_entity_rows(parsed_once=True)
    query on PostgreSQL, where ``doc`` is the row's JSON already cast once."""
    sql = json_field_sql(field_name)  # also validates the field name
    if parsed and str(get_engine().dialect.name or "") == "postgresql":
        return f"(doc ->> '{field_name}')"
    return sql


def _nonnegative_json_integer_sql(field_name: str, *, parsed: bool = False) -> str:
    """Portable, non-throwing integer coercion for scheduler metadata."""
    value = _json_text_sql(field_name, parsed=parsed)
    if get_engine().dialect.name == "postgresql":
        clean = f"BTRIM(COALESCE({value}, ''))"
        return (
            f"(CASE WHEN {clean} ~ '^[0-9]+$' "
            f"THEN CAST({clean} AS NUMERIC) ELSE 0 END)"
        )
    clean = f"TRIM(CAST(COALESCE({value}, '') AS TEXT))"
    return (
        f"(CASE WHEN {clean}<>'' AND {clean} NOT GLOB '*[^0-9]*' "
        f"THEN CAST({value} AS INTEGER) ELSE 0 END)"
    )


def _valid_meta_id_sql(field_name: str, *, parsed: bool = False) -> str:
    """Portable SQL guard matching the numeric Meta ID validation in Python."""
    value = _json_text_sql(field_name, parsed=parsed)
    if get_engine().dialect.name == "postgresql":
        return f"COALESCE({value}, '') ~ '^[0-9]{{5,40}}$'"
    clean = f"CAST(COALESCE({value}, '') AS TEXT)"
    return (
        f"LENGTH({clean}) BETWEEN 5 AND 40 "
        f"AND {clean} NOT GLOB '*[^0-9]*'"
    )


def _write_entity_data(conn: Any, row: Any, data: dict[str, Any]) -> dict[str, Any]:
    baseline = int(row["last_modified"])
    modified = max(now_ms(), baseline + 1)
    clean = dict(data)
    clean["id"] = str(row["id"])
    clean["_created"] = clean.get("_created") or int(row["created_at"])
    clean["_lastModified"] = modified
    clean["_deleted"] = False
    if row.get("created_by") is not None:
        clean["createdBy"] = str(row["created_by"])
    if str(row["type"]) == "ads":
        assert_financial_period_open("ads", json_loads(row.get("data_json") or "{}") or {}, conn=conn)
        assert_financial_period_open("ads", clean, conn=conn)
    result = conn.execute(
        text(
            "UPDATE entities SET data_json=:data,last_modified=:modified "
            "WHERE type=:type AND id=:id AND last_modified=:baseline"
        ),
        {
            "data": json_dumps(clean),
            "modified": modified,
            "type": str(row["type"]),
            "id": str(row["id"]),
            "baseline": baseline,
        },
    )
    if result.rowcount != 1:
        raise HTTPException(status_code=409, detail="Conflict: imported entity has changed")
    next_row = dict(row)
    next_row["last_modified"] = modified
    return _entity_from_row(next_row, clean)


def _insert_internal_entity(
    conn: Any,
    entity_type: str,
    entity_id: str,
    data: dict[str, Any],
) -> dict[str, Any]:
    stamp = now_ms()
    clean = dict(data)
    clean.update(
        {
            "id": entity_id,
            "_created": stamp,
            "_lastModified": stamp,
            "_deleted": False,
        }
    )
    assert_financial_period_open(entity_type, clean, conn=conn)
    conn.execute(
        text(
            "INSERT INTO entities "
            "(type,id,data_json,deleted,created_at,created_by,last_modified) "
            "VALUES (:type,:id,:data,false,:stamp,NULL,:stamp)"
        ),
        {
            "type": entity_type,
            "id": entity_id,
            "data": json_dumps(clean),
            "stamp": stamp,
        },
    )
    return {
        "id": entity_id,
        "type": entity_type,
        "deleted": False,
        "createdAt": stamp,
        "createdBy": None,
        "lastModified": stamp,
        "data": clean,
    }


def _page_owner_ids(customer_ids: Any, customer_id: Any = None, customer: Any = None) -> list[str]:
    """A page's owners by the app's rule (getPageCustomerIds): the customerIds list, once present,
    decides even when empty; a page saved before that list existed names its one owner in the scalar
    customerId (older still: customer), which still counts."""
    if isinstance(customer_ids, list):
        values = customer_ids
    else:
        values = [customer_id if str(customer_id or "").strip() else customer]
    return [owner for owner in (str(value or "").strip() for value in values) if owner]


def _ensure_import_page(
    conn: Any, snapshot: dict[str, Any]
) -> tuple[str, str, bool]:
    meta_page_id = _clean_text(snapshot.get("metaPageId"), 40)
    if not _META_ID_RE.fullmatch(meta_page_id):
        return "", "", False
    # Serialize per Facebook page ACROSS transactions. On Postgres the
    # enrichment path (apply_meta_snapshot) holds only the AD row lock, so two
    # overlapping syncs for two ads of one brand-new page both missed the
    # lookup below and both inserted — one Facebook id on two pages, invisible
    # because every by-id lookup is LIMIT 1. Transaction-scoped advisory lock;
    # SQLite callers already serialize through the process lock.
    if str(get_engine().dialect.name or "") == "postgresql":
        conn.execute(
            text("SELECT pg_advisory_xact_lock(hashtext(:k))"),
            {"k": f"albayan_meta_page:{meta_page_id}"},
        )
    meta_name = _clean_text(snapshot.get("metaPageName"), 240)
    if _is_placeholder_page_name(meta_name, meta_page_id):
        # Older imports used several placeholder spellings. None is new
        # identity evidence, and must not replace an already resolved name.
        meta_name = ""
    meta_category = _clean_text(snapshot.get("metaPageCategory"), 160)
    matched_row, matched_data = _entity_by_json_field(
        conn, "pages", "metaPageId", meta_page_id
    )
    if matched_row is None and meta_name:
        wanted = _canonical_page_name(meta_name)
        rows = _scalar_entity_rows(
            conn,
            "pages",
            (
                ("metaPageId", "meta_page_id"),
                ("name", "page_name"),
                ("customerIds", "customer_ids_json"),
                ("customerId", "legacy_customer_id"),
                ("customer", "legacy_customer"),
            ),
        )
        for row in rows:
            existing_meta_id = str(row.get("meta_page_id") or "")
            if existing_meta_id and existing_meta_id != meta_page_id:
                continue
            if _canonical_page_name(row.get("page_name")) != wanted:
                continue
            # A same-named page that already has OWNERS is some customer's
            # business. Two unrelated shops can share a generic name, and
            # stamping this Facebook id onto the owned page would auto-bill
            # the imported ad to that customer. Leave it alone: the import
            # creates a fresh ownerless page instead, and the Duplicate-pages
            # tool lets an admin merge the two deliberately if they ARE one.
            # An old page with no customerIds list names its owner in the scalar.
            try:
                owners = json_loads(row.get("customer_ids_json"))  # None when the list is absent
            except Exception:
                owners = None
            if _page_owner_ids(owners, row.get("legacy_customer_id"), row.get("legacy_customer")):
                continue
            matched_row, matched_data = _entity_by_id(conn, "pages", str(row["id"]))
            break
    if matched_row is not None and isinstance(matched_data, dict):
        updated = dict(matched_data)
        existing_name = _clean_text(updated.get("name"), 240)
        if meta_name and _is_placeholder_page_name(existing_name, meta_page_id):
            updated["name"] = meta_name
        existing_category = _clean_text(updated.get("category"), 160)
        if meta_category and (
            not existing_category
            or existing_category.casefold() == "facebook page"
        ):
            updated["category"] = meta_category
        updated["metaPageId"] = meta_page_id
        # Only overwrite with something we actually learned. A sync of a
        # DIFFERENT ad that happens to carry this page id but no page details
        # would otherwise blank the stored name/category — and metaPageName is
        # one of the local sources the placeholder-name repair reads, so
        # emptying it makes a "Facebook Page <id>" page harder to heal later.
        if meta_name:
            updated["metaPageName"] = meta_name
        if meta_category:
            updated["metaPageCategory"] = meta_category
        meta_picture = _clean_https_url(snapshot.get("metaPagePictureUrl"))
        existing_picture = _clean_https_url(updated.get("metaPagePictureUrl"))
        archived_picture = _clean_https_url(updated.get("metaPagePictureArchivedFrom"))
        existing_picture_key = _cdn_asset_key(existing_picture)
        has_current_picture_copy = bool(
            str(updated.get("metaPagePictureData") or "").strip()
            and (
                (archived_picture and archived_picture == existing_picture)
                or (existing_picture_key and _cdn_asset_key(archived_picture) == existing_picture_key)
            )
        )
        # Signed avatar URLs rotate their query parameters on every Graph
        # read. Rewrite the stored one only when the underlying photo really
        # changed or its current copy has not been saved yet. Once archived,
        # routine sync does not bump the page's version or resend it to every
        # client just because the signature changed.
        if meta_picture and (
            not existing_picture
            # Failed legacy archives sometimes stamped the old URL without
            # storing any bytes. Keep a fresh signature until a copy exists;
            # otherwise the missing-picture repair only retries an expired URL.
            or not has_current_picture_copy
            or (
                _cdn_asset_key(meta_picture)
                and _cdn_asset_key(meta_picture) != _cdn_asset_key(existing_picture)
            )
        ):
            updated["metaPagePictureUrl"] = meta_picture
        updated["metaImportSource"] = "meta_ads"
        updated.setdefault("metaImportedAt", _iso_now())
        if not _page_owner_ids(updated.get("customerIds"), updated.get("customerId"), updated.get("customer")):
            updated["metaImportState"] = "needs_owner"
        else:
            updated["metaImportState"] = "complete"
        if updated == matched_data:
            # Nothing actually changed. Skip the write so the routine
            # 15-minute sync of every linked ad does not bump the page's
            # version (which would re-download it to every client and race
            # concurrent human edits with spurious conflicts).
            return (
                str(matched_row["id"]),
                _clean_text(updated.get("name"), 240),
                False,
            )
        entity = _write_entity_data(conn, matched_row, updated)
        local_name = _clean_text(entity["data"].get("name"), 240)
        return str(entity["id"]), local_name, False

    local_id = new_id("page")
    local_name = meta_name or f"Facebook Page {meta_page_id}"
    data = {
        "name": local_name,
        "category": meta_category or "Facebook Page",
        "customerIds": [],
        "createdAt": _iso_now(),
        "metaPageId": meta_page_id,
        "metaPageName": meta_name,
        "metaPageCategory": meta_category,
        "metaPagePictureUrl": _clean_https_url(snapshot.get("metaPagePictureUrl")),
        "metaImportState": "needs_owner",
        "metaImportedAt": _iso_now(),
        "metaImportSource": "meta_ads",
    }
    _insert_internal_entity(conn, "pages", local_id, data)
    return local_id, local_name, True


def _imported_ad_dates(snapshot: dict[str, Any]) -> tuple[str, str, int]:
    # An ad added to an old ad set inherits the set's start_time, which can
    # sit in a closed month and make every import pass fail: it cannot have
    # run before it was created.
    starts = [t for t in (_clean_time(snapshot.get("metaStartTime")), _clean_time(snapshot.get("metaAdCreatedTime"))) if t]
    start = max(starts) if starts else _iso_now()
    end = _real_end_time(snapshot.get("metaEndTime")) or start  # Meta's zero time: no end, so end = start
    days = _duration_days(start, end)
    return start, end, days


def import_meta_ad_draft(snapshot: dict[str, Any]) -> dict[str, Any]:
    """Create one neutral Albayan draft, or return its existing linked row."""
    meta_ad_id = _meta_id(snapshot.get("metaAdId"), "Meta ad")
    if is_studio_campaign_name(snapshot.get("metaCampaignName")):
        # D26: checked before any row is written; studio ads live only in Albayan Studio.
        raise MetaAdsError(
            "studio_campaign",
            "This Meta ad belongs to Albayan Studio (its campaign name carries the studio code ALB-S-), "
            "so it is not imported into Albayan Manager.",
        )
    if not _clean_text(snapshot.get("metaCampaignName")):
        # Fail closed: without its campaign name the ad cannot be shown not to be a studio ad.
        raise MetaAdsError(
            "campaign_name_unknown",
            "Albayan could not read this Meta ad's campaign name to confirm it is not an Albayan Studio ad, "
            "so it is not imported yet. Albayan will retry.",
            retryable=True,
        )
    postgres = str(get_engine().dialect.name or "") == "postgresql"
    with _META_WRITE_LOCK, db_conn() as conn:
        if postgres:
            # Cross-process guard for a scaled deployment. The transaction
            # releases it automatically and the external Meta calls have
            # already completed before this short critical section.
            conn.execute(text("SELECT pg_advisory_xact_lock(hashtext('albayan_meta_import'))"))
        existing_row, existing_data = _entity_by_json_field(
            conn, "ads", "metaAdId", meta_ad_id
        )
        if existing_row is not None and isinstance(existing_data, dict):
            return _thin_ad_entity(_entity_from_row(existing_row, existing_data))
        campaign_id = _clean_text(snapshot.get("metaCampaignId"), 40)
        if campaign_id:
            from .meta_collisions import campaign_claimed_by  # late: meta_collisions imports this module

            # D26: a campaign a studio request claimed is never imported. Read under the import
            # lock, which the studio link also takes before it removes Manager copies: an import
            # running now finished first (its copy is removed there) or sees the claim here.
            if campaign_claimed_by(conn, campaign_id):
                raise MetaAdsError(
                    "studio_campaign",
                    "This Meta ad's campaign is linked to an Albayan Studio request, "
                    "so it is not imported into Albayan Manager.",
                )
        # The fast account edge normally gives us the Page ID before Meta lets
        # us read its real name. Wait for the paced enrichment snapshot before
        # creating/linking the local page; otherwise a temporary
        # "Facebook Page 123" record could duplicate a page the user already
        # created manually under its proper name.
        if snapshot.get("metaPageName"):
            page_id, page_name, page_created = _ensure_import_page(conn, snapshot)
        else:
            page_id, page_name, page_created = "", "", False
        start_date, end_date, days = _imported_ad_dates(snapshot)
        local_id = new_id("ad")
        imported_at = _iso_now()
        data: dict[str, Any] = {
            "recordType": "ad",
            "customerId": "",
            "customerName": "",
            "pageId": page_id,
            "pageName": page_name,
            "amountUSD": 0.0,
            "amountLocal": 0.0,
            "exchangeRate": 0.0,
            "paymentStatus": "pending_setup",
            "collectionMethod": "",
            "collectionPayments": [],
            "receiptAllocations": [],
            "dueAllocations": [],
            "mergedPaidAllocations": [],
            "receiptIds": [],
            "fundingReceiptId": "",
            "receiptId": "",
            "linkedDeliveryReceiptId": "",
            "dueAmountToUseUSD": 0.0,
            "hasMergedPaidFunds": False,
            "status": "Active",
            "deliveryStatus": "Office",
            "deliveryPersonId": "",
            "serialNumber": "",
            "adLinks": [],
            "adLink": "",
            "adPhotos": [],
            "startDate": start_date,
            "endDate": end_date,
            "days": days,
            "creatorId": "system",
            "createdByName": "Meta automatic import",
            "metaImportState": "needs_completion",
            "metaImportedAt": imported_at,
            "metaImportSource": "meta_ads",
            "editHistory": [],
            "editCount": 0,
            "metaChangeHistory": [
                {
                    "editedAt": imported_at,
                    "editedBy": "Meta automatic import",
                    "source": "meta_import",
                    "eventId": f"import:{meta_ad_id}",
                    "eventType": "create_ad",
                    "objectId": meta_ad_id,
                    "objectType": "AD",
                    "tool": "Albayan Meta Sync",
                    "changes": [
                        {
                            "field": "Meta ad imported",
                            "from": "Not in Albayan",
                            "to": "Needs completion",
                        }
                    ],
                }
            ],
            "metaChangeCount": 1,
        }
        for key in META_AD_LINK_FIELDS:
            if key in snapshot:
                data[key] = snapshot[key]
        entity = _insert_internal_entity(conn, "ads", local_id, data)
    if page_created:
        _audit(
            None,
            "meta_import",
            page_id,
            "Automatically imported Meta page",
            {"metaPageId": snapshot.get("metaPageId")},
            resource_type="pages",
        )
    _audit(
        None,
        "meta_import",
        local_id,
        "Automatically imported Meta ad as a neutral draft",
        {"metaAdId": meta_ad_id, "pageId": page_id},
    )
    return _thin_ad_entity(entity)


def _load_import_state() -> dict[str, Any]:
    with db_conn() as conn:
        row = conn.execute(
            text(
                "SELECT data_json FROM entities "
                "WHERE type=:type AND id=:id AND deleted=false LIMIT 1"
            ),
            {"type": _META_IMPORT_STATE_TYPE, "id": _META_IMPORT_STATE_ID},
        ).mappings().first()
    data = json_loads(row.get("data_json") or "{}") if row else {}
    return data if isinstance(data, dict) else {}


def _save_import_state(data: dict[str, Any]) -> dict[str, Any]:
    clean = dict(data)
    clean["recordType"] = _META_IMPORT_STATE_TYPE
    clean["updatedAt"] = _iso_now()
    with db_conn() as conn:
        row = conn.execute(
            text(
                "SELECT id,type,data_json,deleted,created_at,created_by,last_modified "
                "FROM entities WHERE type=:type AND id=:id AND deleted=false LIMIT 1"
            ),
            {"type": _META_IMPORT_STATE_TYPE, "id": _META_IMPORT_STATE_ID},
        ).mappings().first()
        if row:
            _write_entity_data(conn, row, clean)
        else:
            _insert_internal_entity(
                conn, _META_IMPORT_STATE_TYPE, _META_IMPORT_STATE_ID, clean
            )
    return clean


def _load_meta_provider_state() -> dict[str, Any]:
    with db_conn() as conn:
        row = conn.execute(
            text(
                "SELECT data_json FROM entities "
                "WHERE type=:type AND id=:id AND deleted=false LIMIT 1"
            ),
            {"type": _META_PROVIDER_STATE_TYPE, "id": _META_PROVIDER_STATE_ID},
        ).mappings().first()
    data = json_loads(row.get("data_json") or "{}") if row else {}
    return data if isinstance(data, dict) else {}


def _write_meta_state_row(state_id: str, build: Callable[[dict[str, Any]], dict[str, Any]]) -> None:
    """Best-effort read-merge-write of one metaProviderState row: ``build(stored data)`` gives the
    row to write. When another lane's thread or another process wrote the row between the read and
    the write (the version check's 409, or a second first insert), the row is read again and
    merged again, so neither write's pause or park is lost from storage."""
    for _attempt in range(_META_STATE_WRITE_ATTEMPTS):
        try:
            with db_conn() as conn:
                row = conn.execute(
                    text(
                        "SELECT id,type,data_json,deleted,created_at,created_by,last_modified "
                        "FROM entities WHERE type=:type AND id=:id AND deleted=false LIMIT 1"
                    ),
                    {"type": _META_PROVIDER_STATE_TYPE, "id": state_id},
                ).mappings().first()
                stored = json_loads(row.get("data_json") or "{}") if row else {}
                clean = build(stored if isinstance(stored, dict) else {})
                if row:
                    _write_entity_data(conn, row, clean)
                else:
                    _insert_internal_entity(conn, _META_PROVIDER_STATE_TYPE, state_id, clean)
            return
        except HTTPException as error:
            if error.status_code != 409:
                return
        except IntegrityError:
            continue
        except Exception:
            # A database outage must never replace the original Meta response with
            # a second failure. The in-process pause or park still remains active.
            return


def _provider_state_for_storage() -> dict[str, Any]:
    """This process's admin-lane pause, in wall-clock milliseconds."""
    with _META_REMOTE_BACKOFF_LOCK:
        remaining = max(0, int(math.ceil(_META_REMOTE_BACKOFF_UNTIL - time.monotonic())))
        reason = _META_REMOTE_BACKOFF_REASON
        usage_percent = _META_REMOTE_USAGE_PERCENT
        last_request_at = _META_LAST_REMOTE_REQUEST_AT
    return {
        "backoffUntilMs": now_ms() + remaining * 1000,
        "backoffReason": _clean_text(reason, 80),
        "usagePercent": min(max(int(usage_percent or 0), 0), 100),
        "lastRequestAt": _clean_time(last_request_at),
    }


def _merged_provider_row(stored: dict[str, Any], fresh: dict[str, Any]) -> dict[str, Any]:
    """The stored admin pause and this process's together: the later end wins, and a refusal by
    Meta keeps its reason over usage_high while it runs (_pause_reason_after)."""
    stamp = now_ms()
    stored_until = _metric_int(stored.get("backoffUntilMs"))
    until, reason = fresh["backoffUntilMs"], fresh["backoffReason"]
    if stored_until > stamp:
        stored_reason = _clean_text(stored.get("backoffReason"), 80) or "rate_limited"
        reason = _pause_reason_after(stored_reason, True, reason) if until > stamp else stored_reason
        until = max(until, stored_until)
    return {
        "recordType": _META_PROVIDER_STATE_TYPE,
        "backoffUntilMs": until,
        "backoffReason": reason,
        "usagePercent": fresh["usagePercent"],
        "lastRequestAt": fresh["lastRequestAt"] or _clean_time(stored.get("lastRequestAt")),
        "updatedAt": _iso_now(),
    }


def _persist_meta_provider_state() -> None:
    """Best-effort cooldown checkpoint shared across restarts/processes, merged with what another
    process stored."""
    _write_meta_state_row(
        _META_PROVIDER_STATE_ID, lambda stored: _merged_provider_row(stored, _provider_state_for_storage())
    )


def _refresh_meta_provider_state(*, force: bool = False) -> None:
    """Restore a provider cooldown at most once every five seconds."""
    global _META_PROVIDER_STATE_REFRESHED_AT, _META_REMOTE_BACKOFF_UNTIL
    global _META_REMOTE_BACKOFF_REASON, _META_REMOTE_USAGE_PERCENT
    current_monotonic = time.monotonic()
    if not force and current_monotonic - _META_PROVIDER_STATE_REFRESHED_AT < 5:
        return
    if not _META_PROVIDER_STATE_REFRESH_LOCK.acquire(blocking=False):
        return
    try:
        _META_PROVIDER_STATE_REFRESHED_AT = current_monotonic
        try:
            state = _load_meta_provider_state()
        except Exception:
            return
        remaining_ms = _metric_int(state.get("backoffUntilMs")) - now_ms()
        if remaining_ms <= 0:
            return
        with _META_REMOTE_BACKOFF_LOCK:
            now = time.monotonic()
            _META_REMOTE_BACKOFF_REASON = _pause_reason_after(
                _META_REMOTE_BACKOFF_REASON,
                _META_REMOTE_BACKOFF_UNTIL > now,
                _clean_text(state.get("backoffReason"), 80) or "rate_limited",
            )
            _META_REMOTE_BACKOFF_UNTIL = max(
                _META_REMOTE_BACKOFF_UNTIL,
                now + math.ceil(remaining_ms / 1000),
            )
            _META_REMOTE_USAGE_PERCENT = max(
                _META_REMOTE_USAGE_PERCENT,
                min(_metric_int(state.get("usagePercent")), 100),
            )
    finally:
        _META_PROVIDER_STATE_REFRESH_LOCK.release()


def _public_meta_provider_state(*, refresh: bool = False) -> dict[str, Any]:
    if refresh:
        _refresh_meta_provider_state(force=True)
    remaining = _meta_remote_backoff_remaining()
    with _META_REMOTE_BACKOFF_LOCK:
        reason = _META_REMOTE_BACKOFF_REASON
        usage_percent = _META_REMOTE_USAGE_PERCENT
        last_request_at = _META_LAST_REMOTE_REQUEST_AT
    return {
        "state": "paused" if remaining else "ready",
        "paused": bool(remaining),
        "retryAfterSeconds": remaining,
        "reason": _clean_text(reason, 80) if remaining else "",
        "usagePercent": min(max(int(usage_percent or 0), 0), 100),
        "lastRequestAt": _clean_time(last_request_at),
        "minimumRequestIntervalMs": int(_meta_request_interval_seconds() * 1000),
    }


# Meta call lanes: the app-wide mark and the lane parks are kept in metaProviderState/"lanes"
# (created_by NULL), beside the admin lane's metaProviderState/"global", so a restart or another
# process keeps them (PLAN P3-00c). A park is stored by its hashed key and the object's last 4
# digits only; never an id, a name or a token.


def _clean_stored_park(row: Any, now_epoch_ms: int) -> dict[str, Any] | None:
    if not isinstance(row, dict) or not _META_PARK_KEY_RE.fullmatch(str(row.get("key") or "")):
        return None
    until_ms = _metric_int(row.get("untilMs"))
    if until_ms <= now_epoch_ms:
        return None
    tail = _clean_text(row.get("object"), 8)
    return {
        "key": str(row["key"]),
        "object": tail if re.fullmatch(r"…[0-9]{1,4}", tail) else "",
        "untilMs": until_ms,
        "reason": _clean_text(row.get("reason"), 80) or "rate_limited",
        "usagePercent": min(_metric_int(row.get("usagePercent")), 100),
    }


def _lane_state_for_storage() -> dict[str, Any]:
    """This process's app-wide mark and live parks, in wall-clock milliseconds."""
    now = time.monotonic()
    stamp = now_ms()
    with _META_REMOTE_BACKOFF_LOCK:
        app_remaining = max(0.0, _META_APP_WIDE_UNTIL - now)
        app_reason = _META_APP_WIDE_REASON
        lanes = {
            name: [
                {"key": key, "object": park.get("object") or "", "untilMs": stamp + int(math.ceil((park["until"] - now) * 1000)),
                 "reason": park.get("reason") or "", "usagePercent": park.get("usagePercent") or 0}
                for key, park in state.parks.items()
                if park.get("until", 0.0) > now
            ]
            for name, state in _META_LANE_STATES.items()
        }
    return {
        "appWide": {"untilMs": stamp + int(math.ceil(app_remaining * 1000)) if app_remaining else 0,
                    "reason": _clean_text(app_reason, 80) if app_remaining else ""},
        "lanes": lanes,
    }


def _merged_lane_row(stored: dict[str, Any], fresh: dict[str, Any]) -> dict[str, Any]:
    """The stored row and this process's state together: per park the later end wins."""
    stamp = now_ms()
    stored_app = stored.get("appWide") if isinstance(stored.get("appWide"), dict) else {}
    fresh_app = fresh["appWide"]
    app = fresh_app if _metric_int(fresh_app.get("untilMs")) >= _metric_int(stored_app.get("untilMs")) else stored_app
    if _metric_int(app.get("untilMs")) <= stamp:
        app = {"untilMs": 0, "reason": ""}
    stored_lanes = stored.get("lanes") if isinstance(stored.get("lanes"), dict) else {}
    lanes: dict[str, Any] = {}
    for name in META_LANES[1:]:
        stored_lane = stored_lanes.get(name) if isinstance(stored_lanes.get(name), dict) else {}
        stored_parks = stored_lane.get("parks") if isinstance(stored_lane.get("parks"), list) else []
        merged: dict[str, dict[str, Any]] = {}
        for row in [*stored_parks[:_META_LANE_MAX_PARKS], *fresh["lanes"].get(name, [])]:
            clean = _clean_stored_park(row, stamp)
            if clean and (clean["key"] not in merged or clean["untilMs"] >= merged[clean["key"]]["untilMs"]):
                merged[clean["key"]] = clean
        parks = sorted(merged.values(), key=lambda park: park["untilMs"], reverse=True)[:_META_LANE_MAX_PARKS]
        lanes[name] = {"parks": parks}
    return {
        "recordType": _META_PROVIDER_STATE_TYPE,
        "appWide": {"untilMs": _metric_int(app.get("untilMs")), "reason": _clean_text(app.get("reason"), 80)},
        "lanes": lanes,
        "updatedAt": _iso_now(),
    }


def _load_meta_lane_state() -> dict[str, Any]:
    with db_conn() as conn:
        row = conn.execute(
            text(
                "SELECT data_json FROM entities "
                "WHERE type=:type AND id=:id AND deleted=false LIMIT 1"
            ),
            {"type": _META_PROVIDER_STATE_TYPE, "id": _META_LANE_STATE_ID},
        ).mappings().first()
    data = json_loads(row.get("data_json") or "{}") if row else {}
    return data if isinstance(data, dict) else {}


def _persist_meta_lane_state() -> None:
    """Best-effort checkpoint of the app-wide mark and the lane parks, merged with what another
    lane or process stored (read again on a write race; each try takes this process's latest
    parks)."""
    _write_meta_state_row(_META_LANE_STATE_ID, lambda stored: _merged_lane_row(stored, _lane_state_for_storage()))


def _refresh_meta_lane_state(*, force: bool = False) -> None:
    """Restore the stored app-wide mark and lane parks at most once every five seconds."""
    global _META_LANE_STATE_REFRESHED_AT, _META_APP_WIDE_UNTIL, _META_APP_WIDE_REASON
    current_monotonic = time.monotonic()
    if not force and current_monotonic - _META_LANE_STATE_REFRESHED_AT < 5:
        return
    if not _META_LANE_STATE_REFRESH_LOCK.acquire(blocking=False):
        return
    try:
        _META_LANE_STATE_REFRESHED_AT = current_monotonic
        try:
            state = _load_meta_lane_state()
        except Exception:
            return
        stamp = now_ms()
        now = time.monotonic()
        app = state.get("appWide") if isinstance(state.get("appWide"), dict) else {}
        app_remaining_ms = _metric_int(app.get("untilMs")) - stamp
        lanes = state.get("lanes") if isinstance(state.get("lanes"), dict) else {}
        with _META_REMOTE_BACKOFF_LOCK:
            if app_remaining_ms > 0:
                _META_APP_WIDE_UNTIL = max(_META_APP_WIDE_UNTIL, now + app_remaining_ms / 1000)
                _META_APP_WIDE_REASON = _clean_text(app.get("reason"), 80) or "rate_limited"
            for name, lane_state in _META_LANE_STATES.items():
                stored_lane = lanes.get(name) if isinstance(lanes.get(name), dict) else {}
                rows = stored_lane.get("parks") if isinstance(stored_lane.get("parks"), list) else []
                for row in rows[:_META_LANE_MAX_PARKS]:
                    clean = _clean_stored_park(row, stamp)
                    if clean is None:
                        continue
                    until = now + (clean["untilMs"] - stamp) / 1000
                    park = lane_state.parks.get(clean["key"])
                    if park is None or park.get("until", 0.0) < until:
                        lane_state.parks[clean["key"]] = {"until": until, "reason": clean["reason"],
                                                          "usagePercent": clean["usagePercent"], "object": clean["object"]}
                _trim_parks(lane_state, now)
    finally:
        _META_LANE_STATE_REFRESH_LOCK.release()


def meta_lane_pause_seconds(lane: str = "admin", subject: Any = "") -> int:
    """Seconds before a call on this lane, for this ad account or page, may be sent (0: now).

    Restores what another process stored first, as every request does. For the admin lane this is
    studio_meta_pause_seconds(); for the other lanes an app-wide pause or a park of ``subject``.
    """
    name = _lane_name(lane)
    config = load_meta_ads_config()
    if config.configured and _server_token_matches(config):
        _refresh_meta_provider_state()
        if name != "admin":
            _refresh_meta_lane_state()
    object_id = _lane_object_id(subject)
    return _lane_refusal_seconds(name, (object_id,) if object_id else (), False)


def lane_state_report(*, refresh: bool = False) -> dict[str, Any]:
    """The Meta call lanes for diagnostics (PLAN P3-00c), read-only.

    Per lane: whether the whole lane waits (admin: its own pause; the other lanes: an app-wide
    pause), the seconds left and the reason, the last usage percent and request time, and its
    parked ad accounts or pages, counted and listed by their last 4 digits (longest wait first,
    at most 50 listed). Never a token and never more of an id than its last 4 digits.
    ``refresh`` first restores what another process stored.
    """
    if refresh:
        _refresh_meta_provider_state(force=True)
        _refresh_meta_lane_state(force=True)
    admin_remaining = _meta_remote_backoff_remaining()
    app_remaining = _app_wide_remaining()
    now = time.monotonic()
    with _META_REMOTE_BACKOFF_LOCK:
        lanes: dict[str, Any] = {
            "admin": {
                "paused": bool(admin_remaining),
                "retryAfterSeconds": admin_remaining,
                "reason": _clean_text(_META_REMOTE_BACKOFF_REASON, 80) if admin_remaining else "",
                "usagePercent": min(max(int(_META_REMOTE_USAGE_PERCENT or 0), 0), 100),
                "lastRequestAt": _clean_time(_META_LAST_REMOTE_REQUEST_AT),
                "parkCount": 0,
                "parks": [],
            }
        }
        app_reason = _clean_text(_META_APP_WIDE_REASON, 80) if app_remaining else ""
        for name in META_LANES[1:]:
            state = _META_LANE_STATES[name]
            parks = sorted(
                (
                    {"object": park.get("object") or "", "retryAfterSeconds": int(math.ceil(park["until"] - now)),
                     "reason": _clean_text(park.get("reason"), 80), "usagePercent": int(park.get("usagePercent") or 0)}
                    for park in state.parks.values()
                    if park.get("until", 0.0) > now
                ),
                key=lambda row: row["retryAfterSeconds"],
                reverse=True,
            )
            lanes[name] = {
                "paused": bool(app_remaining),
                "retryAfterSeconds": app_remaining,
                "reason": app_reason,
                "usagePercent": min(max(int(state.usage_percent or 0), 0), 100),
                "lastRequestAt": _clean_time(state.last_request_at),
                "parkCount": len(parks),
                "parks": parks[:_META_LANE_REPORT_MAX_PARKS],
            }
    return {
        "appWide": {"paused": bool(app_remaining), "retryAfterSeconds": app_remaining, "reason": app_reason},
        "lanes": lanes,
        "minimumRequestIntervalMs": int(_meta_request_interval_seconds() * 1000),
    }


def _public_import_state(state: dict[str, Any] | None = None) -> dict[str, Any]:
    source = state if isinstance(state, dict) else _load_import_state()
    return {
        "baselineComplete": bool(source.get("baselineComplete")),
        "baselineAt": _clean_time(source.get("baselineAt")),
        "lastDiscoveryAt": _clean_time(source.get("lastDiscoveryAt")),
        "lastSuccessAt": _clean_time(source.get("lastSuccessAt")),
        "lastError": _clean_text(source.get("lastError"), 240),
        "lastImportedCount": _metric_int(source.get("lastImportedCount")),
        "totalImported": _metric_int(source.get("totalImported")),
        "knownAdCount": _metric_int(source.get("knownAdCount")),
        "accountCount": _metric_int(source.get("accountCount")),
    }


def _load_partner_state() -> dict[str, Any]:
    with db_conn() as conn:
        row = conn.execute(
            text(
                "SELECT data_json FROM entities "
                "WHERE type=:type AND id=:id AND deleted=false LIMIT 1"
            ),
            {"type": _META_PARTNER_STATE_TYPE, "id": _META_PARTNER_STATE_ID},
        ).mappings().first()
    data = json_loads(row.get("data_json") or "{}") if row else {}
    return data if isinstance(data, dict) else {}


def _save_partner_state(data: dict[str, Any]) -> dict[str, Any]:
    clean = dict(data)
    clean["recordType"] = _META_PARTNER_STATE_TYPE
    clean["updatedAt"] = _iso_now()
    with db_conn() as conn:
        row = conn.execute(
            text(
                "SELECT id,type,data_json,deleted,created_at,created_by,last_modified "
                "FROM entities WHERE type=:type AND id=:id AND deleted=false LIMIT 1"
            ),
            {"type": _META_PARTNER_STATE_TYPE, "id": _META_PARTNER_STATE_ID},
        ).mappings().first()
        if row:
            _write_entity_data(conn, row, clean)
        else:
            _insert_internal_entity(
                conn, _META_PARTNER_STATE_TYPE, _META_PARTNER_STATE_ID, clean
            )
    return clean


def _public_partner_stats(state: dict[str, Any]) -> dict[str, Any]:
    rows = state.get("pages") if isinstance(state.get("pages"), list) else []
    pages: list[dict[str, Any]] = []
    for row in rows[:600]:
        if not isinstance(row, dict):
            continue
        page_id = _clean_text(row.get("pageId"), 40)
        if not _META_ID_RE.fullmatch(page_id):
            continue
        spend_minor = _minor_units(row.get("spendMinor"))
        pages.append(
            {
                "pageId": page_id,
                "pageName": _clean_text(row.get("pageName"), 240) or f"Page {page_id}",
                "spendMinor": spend_minor,
                "spend": spend_minor / 100,
                "qualified": spend_minor >= _PARTNER_PAGE_SPEND_THRESHOLD_MINOR,
            }
        )
    return {
        "computedAt": _clean_time(state.get("computedAt")),
        "windowDays": 90,
        "currency": "USD",
        "thresholdMinor": _PARTNER_PAGE_SPEND_THRESHOLD_MINOR,
        "targetCount": _PARTNER_ACTIVE_PAGES_TARGET,
        "qualifiedCount": sum(1 for page in pages if page["qualified"]),
        "pages": pages,
        "unmatchedAdCount": _metric_int(state.get("unmatchedAdCount")),
        "unmatchedSpendMinor": _minor_units(state.get("unmatchedSpendMinor")),
        "accountErrors": [
            _clean_text(value, 240)
            for value in (state.get("accountErrors") or [])[:5]
            if _clean_text(value, 240)
        ],
        "notes": [
            _clean_text(value, 240)
            for value in (state.get("notes") or [])[:5]
            if _clean_text(value, 240)
        ],
        "accountsScanned": _metric_int(state.get("accountsScanned")),
    }


def _load_funds_state() -> dict[str, Any]:
    try:
        with db_conn() as conn:
            row = conn.execute(
                text("SELECT data_json FROM entities WHERE type=:type AND id=:id AND deleted=false LIMIT 1"),
                {"type": _META_FUNDS_STATE_TYPE, "id": _META_FUNDS_STATE_ID},
            ).mappings().first()
    except Exception:
        return {}
    data = json_loads(row.get("data_json") or "{}") if row else {}
    return data if isinstance(data, dict) else {}


def _save_funds_state(result: dict[str, Any]) -> None:
    """Keep the last reading across restarts, so a Meta pause shows it (best effort)."""
    clean = {"recordType": _META_FUNDS_STATE_TYPE, "updatedAt": _iso_now(),
             "accounts": [row for row in result.get("accounts") or [] if isinstance(row, dict)][:_META_FUNDS_MAX_ACCOUNTS]}
    try:
        with db_conn() as conn:
            row = conn.execute(
                text(
                    "SELECT id,type,data_json,deleted,created_at,created_by,last_modified "
                    "FROM entities WHERE type=:type AND id=:id AND deleted=false LIMIT 1"
                ),
                {"type": _META_FUNDS_STATE_TYPE, "id": _META_FUNDS_STATE_ID},
            ).mappings().first()
            if row:
                _write_entity_data(conn, row, clean)
            else:
                _insert_internal_entity(conn, _META_FUNDS_STATE_TYPE, _META_FUNDS_STATE_ID, clean)
    except Exception:
        return


def load_meta_health_state(state_id: str) -> dict[str, Any]:
    """One metaHealthState row's data ({} when it is missing or unreadable)."""
    try:
        with db_conn() as conn:
            row = conn.execute(
                text("SELECT data_json FROM entities WHERE type=:type AND id=:id AND deleted=false LIMIT 1"),
                {"type": _META_HEALTH_STATE_TYPE, "id": state_id},
            ).mappings().first()
    except Exception:
        return {}
    data = json_loads(row.get("data_json") or "{}") if row else {}
    return data if isinstance(data, dict) else {}


def save_meta_health_state(
    state_id: str, update: Callable[[dict[str, Any]], dict[str, Any]]
) -> dict[str, Any]:
    """Read, change and write one metaHealthState row in one transaction.

    Raises on a database error or when another process wrote the row first
    (callers that are best effort catch it).
    """
    with db_conn() as conn:
        row = conn.execute(
            text(
                "SELECT id,type,data_json,deleted,created_at,created_by,last_modified "
                "FROM entities WHERE type=:type AND id=:id AND deleted=false LIMIT 1"
            ),
            {"type": _META_HEALTH_STATE_TYPE, "id": state_id},
        ).mappings().first()
        current = json_loads(row.get("data_json") or "{}") if row else {}
        clean = dict(update(current if isinstance(current, dict) else {}))
        clean["recordType"] = _META_HEALTH_STATE_TYPE
        clean["updatedAt"] = _iso_now()
        if row:
            _write_entity_data(conn, row, clean)
        else:
            _insert_internal_entity(conn, _META_HEALTH_STATE_TYPE, state_id, clean)
    return clean


def _clean_webhook_counts(value: Any) -> dict[str, int]:
    counts: dict[str, int] = {}
    for key, amount in (value.items() if isinstance(value, dict) else []):
        if len(counts) > _WEBHOOK_MAX_KEYS:
            break
        if isinstance(key, str) and _WEBHOOK_KEY_RE.fullmatch(key) and isinstance(amount, int) and not isinstance(amount, bool) and amount > 0:
            counts[key] = min(amount, 10**15)
    return counts


def _add_webhook_counts(target: dict[str, int], key: str, amount: int) -> None:
    if key not in target and len(target) >= _WEBHOOK_MAX_KEYS:
        key = "other.other"  # bounded: a flood of new field names cannot grow the row
    target[key] = target.get(key, 0) + amount


def count_webhook_delivery(payload: Any, *, now: float | None = None) -> bool:
    """P0-13: count one signed Meta delivery by object and field, BEFORE any filter.

    Only numbers are kept: never ids, texts or senders. Returns True when the caller
    should store the counts now, which happens at most once a minute. Never raises.
    """
    global _WEBHOOK_LAST_FLUSH
    try:
        if not isinstance(payload, dict):
            return False
        obj = payload.get("object")
        obj = obj if isinstance(obj, str) and obj in _WEBHOOK_OBJECTS else "other"
        fields: list[str] = []
        entries = payload.get("entry") if isinstance(payload.get("entry"), list) else []
        for entry in entries[:1000]:
            if not isinstance(entry, dict):
                continue
            changes = entry.get("changes") if isinstance(entry.get("changes"), list) else []
            found = [change.get("field") for change in changes[:1000] if isinstance(change, dict)]
            messaging = entry.get("messaging") if isinstance(entry.get("messaging"), list) else []
            found += ["messaging"] * min(len(messaging), 1000)
            fields.extend(found or ["other"])
        day = datetime.now(timezone.utc).strftime("%Y-%m-%d")
        moment = time.monotonic() if now is None else float(now)
        with _WEBHOOK_COUNT_LOCK:
            counts = _WEBHOOK_PENDING.setdefault(day, {})
            for name in fields or ["other"]:  # an empty delivery still leaves a trace
                valid = isinstance(name, str) and _WEBHOOK_FIELD_RE.fullmatch(name)
                _add_webhook_counts(counts, f"{obj}.{name if valid else 'other'}", 1)
            if _WEBHOOK_LAST_FLUSH is not None and moment - _WEBHOOK_LAST_FLUSH < _WEBHOOK_FLUSH_INTERVAL_S:
                return False
            _WEBHOOK_LAST_FLUSH = moment  # this minute's write is reserved for the caller
            return True
    except Exception:
        return False


def flush_webhook_counts(*, reserved: bool = False, now: float | None = None) -> bool:
    """Store the pending webhook counts in metaHealthState (best effort, never raises).

    ``reserved``: count_webhook_delivery already granted this minute's write.
    Otherwise it writes only when a minute has passed since the last write.
    Counts that could not be stored go back to memory for the next attempt.
    """
    global _WEBHOOK_LAST_FLUSH
    moment = time.monotonic() if now is None else float(now)
    with _WEBHOOK_COUNT_LOCK:
        if not _WEBHOOK_PENDING:
            return False
        if not reserved:
            if _WEBHOOK_LAST_FLUSH is not None and moment - _WEBHOOK_LAST_FLUSH < _WEBHOOK_FLUSH_INTERVAL_S:
                return False
            _WEBHOOK_LAST_FLUSH = moment
        pending = {day: dict(counts) for day, counts in _WEBHOOK_PENDING.items()}
        _WEBHOOK_PENDING.clear()

    def merge(current: dict[str, Any]) -> dict[str, Any]:
        totals = _clean_webhook_counts(current.get("countsByObjectField"))
        stored_days = current.get("byDay") if isinstance(current.get("byDay"), dict) else {}
        by_day = {
            day: _clean_webhook_counts(counts)
            for day, counts in stored_days.items()
            if isinstance(day, str) and _WEBHOOK_DAY_RE.fullmatch(day)
        }
        for day, counts in pending.items():
            day_counts = by_day.setdefault(day, {})
            for key, amount in counts.items():
                _add_webhook_counts(totals, key, amount)
                _add_webhook_counts(day_counts, key, amount)
        kept = sorted(by_day)[-_WEBHOOK_DAYS_KEPT:]
        return {
            "countsByObjectField": totals,
            "byDay": {day: by_day[day] for day in kept},
            "since": _clean_time(current.get("since")) or _iso_now(),
        }

    try:
        save_meta_health_state(_WEBHOOK_COUNTS_ID, merge)
        return True
    except Exception:
        with _WEBHOOK_COUNT_LOCK:
            for day, counts in pending.items():
                target = _WEBHOOK_PENDING.setdefault(day, {})
                for key, amount in counts.items():
                    _add_webhook_counts(target, key, amount)
            for day in sorted(_WEBHOOK_PENDING)[:-_WEBHOOK_DAYS_KEPT]:
                _WEBHOOK_PENDING.pop(day, None)
        return False


def webhook_counts_report() -> dict[str, Any]:
    """The P0-13 counts for the admin token-health view: stored plus not yet stored."""
    stored = load_meta_health_state(_WEBHOOK_COUNTS_ID)
    stored_days = stored.get("byDay") if isinstance(stored.get("byDay"), dict) else {}
    days = sorted(day for day in stored_days if isinstance(day, str) and _WEBHOOK_DAY_RE.fullmatch(day))
    waiting: dict[str, int] = {}
    with _WEBHOOK_COUNT_LOCK:
        for counts in _WEBHOOK_PENDING.values():
            for key, amount in counts.items():
                _add_webhook_counts(waiting, key, amount)
    return {
        "countsByObjectField": _clean_webhook_counts(stored.get("countsByObjectField")),
        "byDay": {day: _clean_webhook_counts(stored_days[day]) for day in days[-_WEBHOOK_DAYS_KEPT:]},
        "since": _clean_time(stored.get("since")),
        "updatedAt": _clean_time(stored.get("updatedAt")),
        "notYetStored": waiting,
    }


# ---------------------------------------------------------------------------
# Albayan Studio admin facts (plan task P0-05c; P0-01 d, f, i, n1, s)
# ---------------------------------------------------------------------------
# Platform reads for the studio's admin "Studio health" section. Everything they return is
# a count, a flag, a currency, a Meta error code or an ad account's LAST 4 DIGITS: never an
# id, a name or a text. The two Meta readings (f: min_daily_budget per allowed ad account;
# i: subscribed_apps per linked page) are paced and paused like every other Meta call (f on the
# admin lane, i on the page lane), only when an admin asks for a refresh, and are kept for 24 hours in
# metaHealthState/"studioFacts" so a plain read never calls Meta.
_STUDIO_FACTS_STATE_ID = "studioFacts"
STUDIO_FACTS_MAX_AGE_SECONDS = 24 * 60 * 60
_STUDIO_FACTS_MAX_PAGES = 10  # page token + subscribed_apps = 2 paced reads per page (a refresh stays under ~30 s)
_STUDIO_FACTS_LOCK = threading.Lock()
# The page webhook field Social Studio answers Facebook comments from (handle_meta_webhook).
STUDIO_PAGE_WEBHOOK_FIELDS = ("feed",)
_CORE_ADS_TYPE = "ads"  # Albayan Manager's record type: read here, in platform code, never by a system
_DRIFT_FIELDS = (
    "finalSpendConfirmedAt", "finalSpendMetaMinorAtConfirmation", "finalSpendMetaCurrencyAtConfirmation",
    "metaSpendMinor", "metaCurrency", "metaSyncedAt", "metaEndTime",
)
# MetaAdsError public messages -> the error class they stand for (P0-01 b reads the class of a
# stored reply failure from its text; Meta's own texts fall into "request_failed").
_PUBLIC_MESSAGE_CLASSES = {
    "Meta authorization failed. Reconnect the access token.": "authorization",
    "Albayan's Meta token cannot manage this page. Reconnect the access token.": "authorization",
    "The selected Meta ad was not found or is no longer accessible.": "not_found",
    "Meta is temporarily limiting synchronization. Albayan will retry.": "rate_limited",
    "Meta synchronization is paused safely and will resume automatically.": "rate_limited",
    "Meta is temporarily unavailable. Albayan will retry.": "temporary",
    "Meta did not answer in time. Albayan will retry.": "timeout",
    "Meta could not be reached. Albayan will retry.": "network",
    "Meta returned too much data for one synchronization.": "invalid_response",
    "Meta returned an invalid response.": "invalid_response",
    "Invalid Meta API request": "invalid_request",
    "Invalid Meta page id": "invalid_request",
}


def meta_error_class(public_message: Any) -> str:
    """The MetaAdsError class of a stored public message ("request_failed" for Meta's own texts)."""
    return _PUBLIC_MESSAGE_CLASSES.get(str(public_message or "").strip(), "request_failed")


def account_tail(account_id: Any) -> str:
    """An ad account as counts-only reports show it: its last 4 digits ("…1234")."""
    digits = re.sub(r"\D", "", str(account_id or ""))
    return f"…{digits[-4:]}" if digits else ""


def ad_account_allowlist_configured() -> bool:
    """P0-01 (d): ALBAYAN_META_AD_ACCOUNT_IDS holds at least one valid account (flag only)."""
    return bool(load_meta_ads_config().allowed_account_ids)


def _iso_age_seconds(value: Any) -> int | None:
    stamp = _clean_time(value)
    if not stamp:
        return None
    moment = datetime.fromisoformat(stamp.replace("Z", "+00:00"))
    return max(0, int((datetime.now(timezone.utc) - moment).total_seconds()))


def studio_meta_pause_seconds() -> int:
    """Seconds left on Albayan's Meta pause of the admin lane, app-wide pauses included (0: Meta
    may be asked). meta_lane_pause_seconds() answers for the other lanes.

    Restores a pause another process stored first, as every Meta request does, so a studio
    check can refuse before it spends anything (a refresh, a once-a-day claim).
    """
    config = load_meta_ads_config()
    if config.configured and _server_token_matches(config):
        _refresh_meta_provider_state()
    return _meta_remote_backoff_remaining()


def is_meta_pause_refusal(error: Any) -> bool:
    """True for the refusal Albayan raises itself while the Meta pause runs: nothing reached Meta.

    Meta's own limits (HTTP 429, codes 4/17/32/613/80xxx) always carry Meta's code.
    """
    return isinstance(error, MetaAdsError) and error.code == "rate_limited" and not error.provider_code


def _fact_row_key(kind: str, meta_id: str) -> str:
    """The stored match key of one account/page row: a hash, never the Meta id (never shown)."""
    return hashlib.sha256(f"studioFacts|{kind}|{meta_id}".encode("utf-8")).hexdigest()[:24]


def _read_min_daily_budgets(
    client: "MetaAdsClient", account_ids: tuple[str, ...], now_iso: str
) -> list[tuple[dict[str, Any], bool]]:
    """P0-01 (f): Meta's min_daily_budget and currency of each allowed ad account (one paced GET each).

    (row, unanswered) pairs: ``unanswered`` marks a retryable error (a pause, a limit, a timeout),
    after which the other accounts are not read now either.
    """
    rows: list[tuple[dict[str, Any], bool]] = []
    pause: MetaAdsError | None = None
    for account_id in account_ids[:_META_FUNDS_MAX_ACCOUNTS]:
        row: dict[str, Any] = {"key": _fact_row_key("account", account_id), "account": account_tail(account_id),
                               "currency": "", "minDailyBudget": None, "unit": "minor", "errorCode": "",
                               "providerCode": "", "readAt": "", "kept": False}
        error = pause
        if error is None:
            try:
                payload = client._get(f"act_{account_id}", {"fields": "currency,min_daily_budget"})
                raw = payload.get("min_daily_budget")
                row["currency"] = _clean_text(payload.get("currency"), 12).upper()
                row["minDailyBudget"] = _metric_int(raw) if raw not in (None, "") else None
                row["readAt"] = now_iso
                rows.append((row, False))
                continue
            except MetaAdsError as caught:
                error = caught
                if caught.retryable:
                    pause = caught  # Meta asked Albayan to wait: the other accounts are not read now
        row.update({"errorCode": error.code, "providerCode": error.provider_code})
        rows.append((row, error.retryable))
    return rows


def _page_subscription_state(client: "MetaAdsClient", page_id: str, app_id: str) -> tuple[str, MetaAdsError | None]:
    """P0-01 (i): ("subscribed" | "not_subscribed" | "error", the error) for one page.

    Read with the page's own token. Subscribed = Albayan's app (ALBAYAN_META_APP_ID; any app
    when it is not set) lists every field in STUDIO_PAGE_WEBHOOK_FIELDS.
    """
    try:
        with meta_call_lane("page", subject=page_id):
            token = client.page_access_token(page_id)
            payload = client._request("GET", f"{page_id}/subscribed_apps", params={}, access_token=token)
    except MetaAdsError as error:
        return "error", error
    for app in payload.get("data") if isinstance(payload.get("data"), list) else []:
        if not isinstance(app, dict) or (app_id and str(app.get("id") or "") != app_id):
            continue
        fields = app.get("subscribed_fields") if isinstance(app.get("subscribed_fields"), list) else []
        if all(field in fields for field in STUDIO_PAGE_WEBHOOK_FIELDS):
            return "subscribed", None
    return "not_subscribed", None


def _read_page_subscriptions(
    client: "MetaAdsClient", page_ids: list[str], app_id: str, now_iso: str
) -> list[tuple[dict[str, Any], bool]]:
    """(row, unanswered) per page, like _read_min_daily_budgets (a retryable error stops the rest)."""
    rows: list[tuple[dict[str, Any], bool]] = []
    pause: MetaAdsError | None = None
    for page_id in page_ids[:_STUDIO_FACTS_MAX_PAGES]:
        row: dict[str, Any] = {"key": _fact_row_key("page", page_id), "state": "error", "errorCode": "",
                               "readAt": "", "kept": False}
        state, error = ("error", pause) if pause else _page_subscription_state(client, page_id, app_id)
        if error is None:
            row.update({"state": state, "readAt": now_iso})
        else:
            row["errorCode"] = error.code
            pause = error if error.retryable else pause
        rows.append((row, bool(error and error.retryable)))
    return rows


def _merge_fact_rows(fresh: list[tuple[dict[str, Any], bool]], stored_rows: Any) -> list[dict[str, Any]]:
    """Per row: a read Meta did not answer keeps the row's last good values (and their readAt),
    marked ``kept``, with the new error beside them. Any other answer replaces the row."""
    earlier = {row["key"]: row for row in (stored_rows if isinstance(stored_rows, list) else [])
               if isinstance(row, dict) and row.get("key") and row.get("readAt")}
    merged: list[dict[str, Any]] = []
    for row, unanswered in fresh:
        good = earlier.get(row["key"]) if unanswered else None
        if good:
            row = {**good, **{name: row[name] for name in ("errorCode", "providerCode") if name in row}, "kept": True}
        merged.append(row)
    return merged


def _fact_block_checked_at(fresh: list[tuple[dict[str, Any], bool]], stored: dict[str, Any], now_iso: str) -> str:
    """Now when Meta answered at least one row of the block (or it has none); else the earlier time."""
    return now_iso if not fresh or any(not unanswered for _row, unanswered in fresh) else _clean_time(stored.get("checkedAt"))


def _budget_block(fresh: list[tuple[dict[str, Any], bool]], stored: Any, now_iso: str) -> dict[str, Any]:
    stored = stored if isinstance(stored, dict) else {}
    return {"checkedAt": _fact_block_checked_at(fresh, stored, now_iso), "triedAt": now_iso,
            "accounts": _merge_fact_rows(fresh, stored.get("accounts"))}


def _subscription_block(
    fresh: list[tuple[dict[str, Any], bool]], stored: Any, now_iso: str, page_count: int, app_id: str
) -> dict[str, Any]:
    stored = stored if isinstance(stored, dict) else {}
    pages = _merge_fact_rows(fresh, stored.get("pages"))
    counts = {"subscribed": 0, "notSubscribed": 0, "error": 0}
    codes: dict[str, int] = {}
    for row in pages:
        counts[{"subscribed": "subscribed", "not_subscribed": "notSubscribed"}.get(row.get("state"), "error")] += 1
        if row.get("errorCode"):
            codes[row["errorCode"]] = codes.get(row["errorCode"], 0) + 1
    return {"checkedAt": _fact_block_checked_at(fresh, stored, now_iso), "triedAt": now_iso, **counts,
            "kept": sum(1 for row in pages if row.get("kept")), "errorCodes": codes,
            "pagesChecked": min(page_count, _STUDIO_FACTS_MAX_PAGES),
            "notChecked": max(page_count - _STUDIO_FACTS_MAX_PAGES, 0), "appIdConfigured": bool(app_id),
            "pages": pages}


def _public_fact_block(block: Any) -> dict[str, Any]:
    """A stored block as the screen gets it: without the per-page rows and the row keys."""
    clean = {name: value for name, value in (block.items() if isinstance(block, dict) else ()) if name != "pages"}
    if isinstance(clean.get("accounts"), list):
        clean["accounts"] = [{name: value for name, value in row.items() if name != "key"}
                             for row in clean["accounts"] if isinstance(row, dict)]
    checked_at = _clean_time(clean.get("checkedAt"))
    age = _iso_age_seconds(checked_at)
    clean.update({"checked": bool(checked_at), "checkedAt": checked_at, "ageSeconds": age,
                  "stale": age is None or age > STUDIO_FACTS_MAX_AGE_SECONDS})
    return clean


def _refresh_studio_meta_facts(config: MetaAdsConfig, page_ids: Any, stored: dict[str, Any]) -> tuple[dict[str, Any], int]:
    """Read (f) and (i) from Meta and merge them into the stored reading: (the new state, values read)."""
    pages = [p for p in dict.fromkeys(re.sub(r"\D", "", str(p or "")) for p in (page_ids or ())) if p]
    app_id = (os.getenv("ALBAYAN_META_APP_ID") or "").strip()
    app_id = app_id if _META_ID_RE.fullmatch(app_id) else ""
    client = get_meta_ads_client()
    now_iso = _iso_now()
    accounts = _read_min_daily_budgets(client, config.allowed_account_ids, now_iso)
    subscriptions = _read_page_subscriptions(client, pages, app_id, now_iso)
    values_read = sum(1 for row, _unanswered in accounts + subscriptions if row["readAt"])

    def merged(current: dict[str, Any]) -> dict[str, Any]:
        return {"minDailyBudget": _budget_block(accounts, current.get("minDailyBudget"), now_iso),
                "pageSubscriptions": _subscription_block(subscriptions, current.get("pageSubscriptions"), now_iso,
                                                         len(pages), app_id)}

    try:
        return save_meta_health_state(_STUDIO_FACTS_STATE_ID, merged), values_read
    except Exception:
        return merged(stored), values_read  # shown now, stored next time (best effort)


def studio_meta_facts(page_ids: Any = (), *, refresh: bool = False) -> dict[str, Any]:
    """P0-01 (f) and (i): the stored 24-hour reading, or a fresh one when ``refresh`` is set.

    ``page_ids`` are the Meta page ids the studio has linked (used in memory; the stored
    reading keeps counts and a hashed key per page). A refresh reads nothing while Albayan's
    Meta pause runs (``paused``, ``retryAfterSeconds``) or another refresh runs (``busy``):
    the stored reading is shown. Rows merge: an account or page Meta did not answer this time
    keeps its last good values, marked ``kept``, with the new error beside them. ``refreshed``
    is true only when at least one value was read from Meta now. Without a Meta connection
    nothing is read.
    """
    config = load_meta_ads_config()
    state = load_meta_health_state(_STUDIO_FACTS_STATE_ID)
    busy = False
    values_read = pause_seconds = 0
    if refresh and config.configured:
        pause_seconds = studio_meta_pause_seconds()
        if not pause_seconds and _STUDIO_FACTS_LOCK.acquire(blocking=False):
            try:
                state, values_read = _refresh_studio_meta_facts(config, page_ids, state)
            finally:
                _STUDIO_FACTS_LOCK.release()
            if not values_read:
                pause_seconds = studio_meta_pause_seconds()  # a pause that began during this reading
        elif not pause_seconds:
            busy = True
    return {
        "configured": config.configured,
        "refreshed": values_read > 0,
        "busy": busy,
        "paused": pause_seconds > 0,
        "retryAfterSeconds": pause_seconds,
        "valuesRead": values_read,
        "minDailyBudget": _public_fact_block(state.get("minDailyBudget")),
        "pageSubscriptions": _public_fact_block(state.get("pageSubscriptions")),
    }


def studio_funds_flags() -> dict[str, Any]:
    """P0-01 (n1): the last stored funds reading (metaFundsState) of each allowed ad account, as flags."""
    config = load_meta_ads_config()
    allowed = set(config.allowed_account_ids)
    stored = _load_funds_state()
    accounts: list[dict[str, Any]] = []
    for row in stored.get("accounts") or []:
        account_id = re.sub(r"\D", "", str(row.get("id") or "")) if isinstance(row, dict) else ""
        if not account_id or ((allowed or config.allowlist_required) and account_id not in allowed):
            continue
        accounts.append({
            "account": account_tail(account_id),
            "isPrepay": row.get("isPrepay") if isinstance(row.get("isPrepay"), bool) else None,
            "fundsTextPresent": bool(_clean_text(row.get("fundsText"), 160)),
            "currency": _clean_text(row.get("currency"), 12).upper(),
            "fundsHidden": row.get("fundsHidden") is True,
            "readError": bool(row.get("error")),
        })
    return {"readAt": _clean_time(stored.get("updatedAt")), "allowlistConfigured": bool(allowed),
            "accounts": accounts[:_META_FUNDS_MAX_ACCOUNTS]}


# ---------------------------------------------------------------------------
# Recent posts of a linked page (Albayan Studio post picker; owner decision D19, P1-13)
# ---------------------------------------------------------------------------
# Platform reads for the studio's "pick a post of your page" list. Each is ONE paced GET with the
# page's own token (plus the page-token read when it is not in memory) on the page lane (PLAN
# P3-00), so it waits its turn behind the other page calls only, and is refused while an app-wide
# Meta pause or a park of that page runs (MetaAdsError "rate_limited", retryable, no provider
# code). Rows hold public page content only: an id,
# a bounded text, and public HTTPS image and post links; never a token, a commenter or a count.
PAGE_RECENT_POSTS_MAX = 25
_PAGE_POST_ID_RE = re.compile(r"[0-9]{1,40}_[0-9]{1,40}")
_RECENT_POST_TEXT_MAX = 500


def _recent_post_limit(limit: Any) -> int:
    try:
        return min(max(int(limit), 1), PAGE_RECENT_POSTS_MAX)
    except (TypeError, ValueError, OverflowError):
        return 10


def _recent_post_row(post_id: str, text_value: Any, image_url: Any, permalink: Any, created: Any) -> dict[str, str]:
    return {
        "id": post_id,
        "text": _clean_text(" ".join(str(text_value or "").split()), _RECENT_POST_TEXT_MAX),
        "imageUrl": _clean_https_url(image_url),
        "permalink": _clean_https_url(permalink),
        "createdAt": _clean_time(created),
    }


def read_page_recent_posts(page_id: Any, *, limit: Any = 10) -> list[dict[str, str]]:
    """The newest published posts of a Facebook page, read with the page's own token.

    Rows ``{id, text, imageUrl, permalink, createdAt}``, newest first as Meta sends them. ``id`` is
    Meta's ``<page id>_<post id>``; a row whose id does not start with this page's id is left out.
    Raises MetaAdsError (``not_configured`` without Albayan's Meta token; ``rate_limited`` while the
    pause runs or when Meta limits; ``authorization`` when the token cannot manage the page).
    """
    clean_page = _meta_id(page_id, "Meta page")
    count = _recent_post_limit(limit)
    client = get_meta_ads_client()
    with meta_call_lane("page", subject=clean_page):
        token = client.page_access_token(clean_page)
        payload = client._request(
            "GET", f"{clean_page}/posts",
            params={"fields": "id,message,created_time,permalink_url,full_picture", "limit": count},
            access_token=token,
        )
    rows: list[dict[str, str]] = []
    for item in payload.get("data") if isinstance(payload.get("data"), list) else []:
        post_id = str(item.get("id") or "") if isinstance(item, dict) else ""
        if not _PAGE_POST_ID_RE.fullmatch(post_id) or post_id.split("_", 1)[0] != clean_page:
            continue
        rows.append(_recent_post_row(post_id, item.get("message"), item.get("full_picture"),
                                     item.get("permalink_url"), item.get("created_time")))
    return rows[:count]


def read_instagram_recent_media(page_id: Any, ig_user_id: Any, *, limit: Any = 10) -> list[dict[str, str]]:
    """The newest media of the Instagram professional account linked to a Facebook page.

    Read with that page's token (the account is reached through its page). Rows as in
    read_page_recent_posts; ``id`` is the media id and ``imageUrl`` the photo, or the cover of a
    video. Raises MetaAdsError like read_page_recent_posts.
    """
    clean_page = _meta_id(page_id, "Meta page")
    clean_ig = _meta_id(ig_user_id, "Instagram account")
    count = _recent_post_limit(limit)
    client = get_meta_ads_client()
    with meta_call_lane("page", subject=clean_page):
        token = client.page_access_token(clean_page)
        payload = client._request(
            "GET", f"{clean_ig}/media",
            params={"fields": "id,caption,media_type,media_url,thumbnail_url,permalink,timestamp", "limit": count},
            access_token=token,
        )
    rows: list[dict[str, str]] = []
    for item in payload.get("data") if isinstance(payload.get("data"), list) else []:
        media_id = str(item.get("id") or "") if isinstance(item, dict) else ""
        if not _META_ID_RE.fullmatch(media_id):
            continue
        is_video = str(item.get("media_type") or "").upper() == "VIDEO"
        image = item.get("thumbnail_url") if is_video else item.get("media_url")
        rows.append(_recent_post_row(media_id, item.get("caption"), image, item.get("permalink"), item.get("timestamp")))
    return rows[:count]


def read_instagram_media_owner(page_id: Any, media_id: Any) -> dict[str, str]:
    """Who made one Instagram media: ONE paced GET of the media itself, read with the page's token.

    For the studio's check of a picked post that is older than the recent list (an Extend or a
    Duplicate of an Instagram boost): the same request lane, pacing and pause as the readers above
    (refused while Albayan's Meta pause runs, nothing reaching Meta). Returns ``{id, ownerId,
    username}``: ``ownerId`` is Meta's ``owner.id``, the Instagram account that made the media,
    which Meta sends only to that account's own token (to anyone else it sends only ``username``);
    '' when Meta did not send it. Raises MetaAdsError like read_page_recent_posts (a media this
    token cannot see is Meta's own "does not exist" error, not retryable).
    """
    clean_page = _meta_id(page_id, "Meta page")
    clean_media = _meta_id(media_id, "Instagram media")
    client = get_meta_ads_client()
    with meta_call_lane("page", subject=clean_page):
        token = client.page_access_token(clean_page)
        payload = client._request("GET", clean_media, params={"fields": "id,owner,username"}, access_token=token)
    if str(payload.get("id") or "") != clean_media:  # an answer about another object names no owner
        return {"id": "", "ownerId": "", "username": ""}
    owner = payload.get("owner") if isinstance(payload.get("owner"), dict) else {}
    owner_id = str(owner.get("id") or "")
    return {
        "id": clean_media,
        "ownerId": owner_id if _META_ID_RE.fullmatch(owner_id) else "",
        "username": _clean_text(payload.get("username"), 120),
    }


# Platform doors for the studio desk's LINK step (D26; P1-09, P3-02, P0-09b). Staff create the ad
# in Meta with any name; linking it renames the campaign to the request's studio name (when the
# token holds ads_management) and claims it. Meta is reached only through the paced admin lane
# (refused while Albayan's Meta pause runs, nothing reaching Meta).


def read_studio_campaign(campaign_id: Any) -> dict[str, Any]:
    """One Meta campaign for the link step: ``{id, name, nameExact, accountId, effectiveStatus,
    dailyBudgetMinor, lifetimeBudgetMinor, adSetDailyBudgetMinor, adSetLifetimeBudgetMinor,
    currency}`` (MetaAdsClient.get_campaign). Raises MetaAdsError (``not_configured``,
    ``invalid_id``, ``not_found``, ``rate_limited``, ...)."""
    return get_meta_ads_client().get_campaign(_meta_id(campaign_id, "Meta campaign"))


def rename_studio_campaign(campaign_id: Any, name: Any) -> None:
    """Rename one campaign in Meta to its studio name (MetaAdsClient.rename_campaign)."""
    get_meta_ads_client().rename_campaign(_meta_id(campaign_id, "Meta campaign"), name)


def studio_token_can_manage_ads(account_id: Any) -> bool:
    """P0-09b: True when the STORED token reading (P0-14, meta_token_health) says Albayan's system
    token is valid and holds ``ads_management`` for this ad account.

    Never calls Meta (no debug_token per link). A reading that is missing, unchecked, stale (taken
    for an earlier token), invalid or past its expiry answers False, and so does a permission whose
    granular targets leave this account out: the link then asks staff to rename by hand.
    """
    from . import meta_token_health  # imports this module, so it is loaded on first use

    try:
        account = _account_id(account_id)
    except MetaAdsError:
        return False
    report = meta_token_health.token_health_report()
    if not (report.get("configured") is True and report.get("checked") is True and report.get("stale") is False
            and report.get("isValid") is True):
        return False
    if STUDIO_RENAME_SCOPE not in (report.get("scopes") or []):
        return False
    days_left = report.get("daysLeft")
    if isinstance(days_left, int) and days_left < 0:
        return False
    coverage = (report.get("pagesCoveredByScope") or {}).get(STUDIO_RENAME_SCOPE)
    if isinstance(coverage, dict) and coverage.get("allTargets") is not True:
        return account in {str(item) for item in coverage.get("targetIds") or []}
    return True


def studio_claimed_campaign_ids() -> set[str]:
    """Meta campaign ids that an Albayan Studio request claimed (linked), archived requests too."""
    from .meta_collisions import claimed_campaign_ids  # late: meta_collisions imports this module

    with db_conn() as conn:
        return claimed_campaign_ids(conn)


def studio_campaign_claimed(campaign_id: Any) -> bool:
    """True when an Albayan Studio request (archived ones too) claimed this one Meta campaign."""
    from .meta_collisions import campaign_claimed_by  # late: meta_collisions imports this module

    with db_conn() as conn:
        return bool(campaign_claimed_by(conn, campaign_id))


def _percentiles(values: list[float]) -> dict[str, Any] | None:
    """Nearest-rank p50/p90/p95 and the maximum (None without values)."""
    if not values:
        return None
    ordered = sorted(values)

    def rank(percent: int) -> float:
        return round(ordered[min(len(ordered), max(1, math.ceil(percent * len(ordered) / 100))) - 1], 2)

    return {"sample": len(ordered), "p50": rank(50), "p90": rank(90), "p95": rank(95), "max": round(ordered[-1], 2)}


def _drift_time(value: Any) -> datetime | None:
    stamp = _clean_time(value)
    return datetime.fromisoformat(stamp.replace("Z", "+00:00")) if stamp else None


def core_spend_drift_facts() -> dict[str, Any]:
    """P0-01 (s): how Meta's spend moved after staff confirmed a core ad's final spend.

    Albayan Manager's ``ads`` rows are read here (platform code), only the few fields
    below, parsed once per row, and only rows whose JSON mentions a confirmation.
    Counts and percentiles only.
    """
    sql = json_fields_select_sql(_DRIFT_FIELDS, (), "type = :type AND deleted = false AND data_json LIKE :marker")
    with db_conn() as conn:
        rows = conn.execute(text(sql), {"type": _CORE_ADS_TYPE, "marker": '%"finalSpendConfirmedAt"%'}).mappings().all()
    confirmed = evidence = compared = mismatch = unchanged = higher = lower = before_end = 0
    drift_minor: list[float] = []
    drift_percent: list[float] = []
    hours: list[float] = []
    for row in rows:
        confirmed_at = _drift_time(row.get("f_finalspendconfirmedat"))
        if confirmed_at is None:
            continue
        confirmed += 1
        end = _drift_time(_real_end_time(row.get("f_metaendtime")))  # an older sync's zero time is no end
        if end is not None:
            gap = (confirmed_at - end).total_seconds() / 3600
            if gap < 0:
                before_end += 1
            else:
                hours.append(gap)
        at_confirmation = row.get("f_finalspendmetaminoratconfirmation")
        if at_confirmation in (None, ""):
            continue
        evidence += 1
        synced = _drift_time(row.get("f_metasyncedat"))
        if synced is None or synced <= confirmed_at or row.get("f_metaspendminor") in (None, ""):
            continue  # no Meta reading after the confirmation to compare with
        was_currency = str(row.get("f_finalspendmetacurrencyatconfirmation") or "USD").upper()
        if was_currency != str(row.get("f_metacurrency") or "USD").upper():
            mismatch += 1
            continue
        compared += 1
        before, after = _metric_int(at_confirmation), _metric_int(row.get("f_metaspendminor"))
        change = after - before
        unchanged += change == 0
        higher += change > 0
        lower += change < 0
        drift_minor.append(abs(change))
        if before > 0:
            drift_percent.append(100 * abs(change) / before)
    return {
        "confirmed": confirmed, "withMetaEvidence": evidence, "resyncedAfterConfirmation": compared + mismatch,
        "compared": compared, "currencyMismatch": mismatch, "unchanged": unchanged, "higher": higher, "lower": lower,
        "driftMinor": _percentiles(drift_minor), "driftPercent": _percentiles(drift_percent),
        "hoursEndToConfirmation": _percentiles(hours), "confirmedBeforeEnd": before_end,
    }


def get_meta_account_funds(*, refresh: bool = False, interactive: bool = True) -> dict[str, Any] | None:
    """Money Meta reports in each allowed ad account, for the admin's Meta Insights.

    Read-only. Cached for a few minutes (30 seconds when an account could not be
    read); the lock keeps two admins from reading the same accounts twice. The last
    good reading is stored, so while Meta pauses Albayan the dialog shows it with
    its time instead of an error. An interactive read may use the headroom of
    Albayan's own usage pause; a pause Meta imposed is always respected. The
    background worker calls this with interactive=False and never waits for the lock
    (it returns None when an admin's read is already running).
    """
    config = load_meta_ads_config()
    if not config.configured:
        raise MetaAdsError("not_configured", "Meta Ads connection is not configured")
    if not _META_FUNDS_LOCK.acquire(blocking=interactive):
        return None
    try:
        cached = _META_FUNDS_CACHE.get("result")
        age_ms = now_ms() - int(_META_FUNDS_CACHE.get("at") or 0)
        if cached and (
            (not refresh and age_ms < int(_META_FUNDS_CACHE.get("ttl") or 0))
            or (refresh and interactive and age_ms < _META_FUNDS_MIN_REFRESH_MS)
        ):
            return {**cached, "cached": True, "provider": _public_meta_provider_state()}
        stored = cached or _load_funds_state()
        client = get_meta_ads_client()
        account_ids = list(config.allowed_account_ids)
        names: dict[str, str] = {}
        if not account_ids:
            try:
                listed = client.list_accounts()
            except MetaAdsError:
                listed = [row for row in stored.get("accounts") or [] if isinstance(row, dict)]
                if not listed:
                    raise
            account_ids = [str(row.get("id")) for row in listed if row.get("id")]
            names = {str(row.get("id")): str(row.get("name") or "") for row in listed}
        # The last good reading per account survives a Meta pause (shown as "last known").
        previous = {
            str(row.get("id")): row
            for row in (stored.get("accounts") or [])
            if isinstance(row, dict) and not row.get("error")
        }
        accounts: list[dict[str, Any]] = []
        pause: MetaAdsError | None = None
        for account_id in account_ids[:_META_FUNDS_MAX_ACCOUNTS]:
            error: MetaAdsError | None = pause
            if error is None:
                try:
                    accounts.append(client.get_account_funds(account_id, use_headroom=interactive))
                    continue
                except MetaAdsError as caught:
                    error = caught
                    if caught.retryable:
                        pause = caught  # throttled or unreachable: do not queue the other accounts behind it
                except Exception:  # an unreadable answer must not lose every other account
                    error = MetaAdsError("unreadable", "Meta returned an unreadable answer for this account.")
            if error.retryable and account_id in previous:
                accounts.append({**previous[account_id], "stale": True, "staleReason": error.public_message})
            else:
                accounts.append({
                    "id": account_id,
                    "name": names.get(account_id) or f"Ad account {account_id}",
                    "error": error.public_message,
                    "waiting": bool(error.retryable),  # Meta is busy: read later, not a failure
                })
        result = {
            "accounts": accounts,
            "fetchedAt": _iso_now(),
            "truncated": len(account_ids) > _META_FUNDS_MAX_ACCOUNTS,
            "cached": False,
        }
        _META_FUNDS_CACHE.update({
            "result": result,
            "at": now_ms(),
            "ttl": _META_FUNDS_ERROR_TTL_MS if any(row.get("error") or row.get("stale") for row in accounts) else _META_FUNDS_TTL_MS,
        })
        _save_funds_state(result)
        return {**result, "provider": _public_meta_provider_state()}
    finally:
        _META_FUNDS_LOCK.release()


def _maybe_refresh_meta_funds() -> None:
    """Worker: read the account funds in a gap between Meta pauses, at most every
    ten minutes, one minute after a read that a pause cut short."""
    global _META_FUNDS_WORKER_LAST
    current = time.monotonic()
    if _META_FUNDS_WORKER_LAST and current - _META_FUNDS_WORKER_LAST < _META_FUNDS_WORKER_INTERVAL_S:
        return
    _META_FUNDS_WORKER_LAST = current  # stamp first: a failing read waits like a good one
    result = get_meta_account_funds(refresh=True, interactive=False)
    rows = (result or {}).get("accounts") or []
    if result is None or any(row.get("error") or row.get("stale") for row in rows):
        _META_FUNDS_WORKER_LAST = current - _META_FUNDS_WORKER_INTERVAL_S + _META_FUNDS_WORKER_RETRY_S


def get_meta_partner_page_stats(*, refresh: bool = False) -> dict[str, Any]:
    """Compute Meta's partner 'active pages' metric with the page list.

    An active page has more than 100 USD ad spend across the allowed ad
    accounts in the last 90 days. Spend rows come from one paged insights
    read per account; ads are mapped to their pages through Albayan's own
    records first, then through a bounded, persisted lookup for history that
    predates Albayan. The result is cached for a few hours. The lock keeps
    two concurrent admins from running the same scan twice; the second
    caller simply gets the fresh cache.
    """
    config = load_meta_ads_config()
    if not config.configured:
        raise MetaAdsError("not_configured", "Meta Ads connection is not configured")
    with _META_PARTNER_LOCK:
        return _compute_partner_page_stats(config, refresh=refresh)


def _compute_partner_page_stats(
    config: MetaAdsConfig, *, refresh: bool
) -> dict[str, Any]:
    state = _load_partner_state()
    computed_at_ms = _metric_int(state.get("computedAtMs"))
    ttl_ms = _metric_int(state.get("ttlMs")) or _PARTNER_STATS_TTL_MS
    if (
        not refresh
        and isinstance(state.get("pages"), list)
        and now_ms() - computed_at_ms < ttl_ms
    ):
        return _public_partner_stats(state)

    if not config.allowed_account_ids:
        # No account to ask: say so. A silent, error-free zero would read as
        # "no page spent 100 USD" when Meta was never asked at all.
        reason = "No allowed Meta ad accounts are configured"
        if isinstance(state.get("pages"), list):
            # Same rule as a scan that fails below: keep the last good
            # statistics on screen and show the reason beside them.
            return _public_partner_stats({**state, "accountErrors": [reason]})
        raise MetaAdsError("no_accounts", reason)

    client = get_meta_ads_client()

    # Mapping learned in earlier passes for history that predates Albayan.
    # Only these entries are persisted — Albayan's own ads are re-read from
    # the database every pass, so they must never crowd out this cache.
    resolved_map: dict[str, dict[str, str]] = {}
    cached_map = state.get("adPageMap") if isinstance(state.get("adPageMap"), dict) else {}
    for meta_ad_id, row in cached_map.items():
        cleaned_id = _clean_text(meta_ad_id, 40)
        if _META_ID_RE.fullmatch(cleaned_id) and isinstance(row, dict):
            page_id = _clean_text(row.get("pageId"), 40)
            if _META_ID_RE.fullmatch(page_id):
                resolved_map[cleaned_id] = {"pageId": page_id}
    # Ads whose page could not be determined recently: skip for a day.
    misses: dict[str, int] = {}
    cached_misses = (
        state.get("adPageMisses") if isinstance(state.get("adPageMisses"), dict) else {}
    )
    for meta_ad_id, failed_at in cached_misses.items():
        cleaned_id = _clean_text(meta_ad_id, 40)
        stamp = _metric_int(failed_at)
        if _META_ID_RE.fullmatch(cleaned_id) and stamp > 0:
            misses[cleaned_id] = stamp

    ad_page_map: dict[str, dict[str, str]] = dict(resolved_map)
    page_names: dict[str, str] = {}
    cached_names = (
        state.get("pageNames") if isinstance(state.get("pageNames"), dict) else {}
    )
    for page_id, name in cached_names.items():
        cleaned_id = _clean_text(page_id, 40)
        cleaned_name = _clean_text(name, 240)
        if _META_ID_RE.fullmatch(cleaned_id) and cleaned_name:
            page_names[cleaned_id] = cleaned_name
    with db_conn() as conn:
        ad_rows = conn.execute(
            text("SELECT data_json FROM entities WHERE type='ads' AND deleted=false")
        ).mappings().all()
        page_rows = conn.execute(
            text("SELECT data_json FROM entities WHERE type='pages' AND deleted=false")
        ).mappings().all()
    for row in page_rows:
        data = json_loads(row.get("data_json") or "{}") or {}
        if not isinstance(data, dict):
            continue
        page_id = str(data.get("metaPageId") or "")
        if _META_ID_RE.fullmatch(page_id):
            name = _clean_text(data.get("name") or data.get("metaPageName"), 240)
            if name:
                page_names[page_id] = name
    for row in ad_rows:
        data = json_loads(row.get("data_json") or "{}") or {}
        if not isinstance(data, dict):
            continue
        meta_ad_id = str(data.get("metaAdId") or "")
        page_id = str(data.get("metaPageId") or "")
        if _META_ID_RE.fullmatch(meta_ad_id) and _META_ID_RE.fullmatch(page_id):
            ad_page_map[meta_ad_id] = {"pageId": page_id}
            if page_id not in page_names:
                name = _clean_text(data.get("metaPageName"), 240)
                if name:
                    page_names[page_id] = name

    spend_by_ad: dict[str, int] = {}
    account_errors: list[str] = []
    notes: list[str] = []
    accounts_scanned = 0
    capped_accounts = 0
    rate_limited_scan = False
    foreign_currencies: set[str] = set()
    for account_id in config.allowed_account_ids:
        try:
            spend_rows = client.get_ad_spend_rows_90d(account_id)
            for row in spend_rows:
                ad_id = str(row.get("adId") or "")
                currency = _clean_text(row.get("currency"), 12).upper()
                if currency and currency != "USD":
                    # Meta's badge metric is USD-based. Foreign-currency spend
                    # is skipped instead of being silently counted as dollars.
                    foreign_currencies.add(currency)
                    continue
                spend_by_ad[ad_id] = spend_by_ad.get(ad_id, 0) + _minor_units(
                    row.get("spendMinor")
                )
            accounts_scanned += 1
            if getattr(spend_rows, "truncated", False) is True:
                capped_accounts += 1
        except MetaAdsError as error:
            account_errors.append(error.public_message)
            if error.code == "rate_limited":
                rate_limited_scan = True
                break

    if accounts_scanned == 0:
        # Nothing could be scanned (e.g. Meta is rate limiting right now).
        # NEVER destroy the last good statistics with an empty result — keep
        # them, surface the error, and let the caller retry later.
        fallback = dict(state) if isinstance(state.get("pages"), list) else {}
        fallback["accountErrors"] = account_errors[:5]
        return _public_partner_stats(fallback)
    if capped_accounts:
        # The rows after the page cap never reach the totals: say the count is a floor, first
        # (the dialog shows every note in this order; the scan is partial below: short TTL, map kept).
        notes.append(_PARTNER_CAPPED_SCAN_NOTE)
    if foreign_currencies:
        notes.append(
            "Spend in "
            + ", ".join(sorted(foreign_currencies))
            + " was excluded (the Meta partner metric counts USD)."
        )

    # History that predates Albayan: when many spend rows are unmapped, one
    # paged ads-edge sweep per account (including archived/deleted ads) maps
    # hundreds of them per request instead of one request per ad.
    unknown_spenders = [
        meta_ad_id
        for meta_ad_id, spend_minor in spend_by_ad.items()
        if spend_minor > 0 and meta_ad_id not in ad_page_map
    ]
    if (
        not rate_limited_scan
        and len(unknown_spenders) > _PARTNER_UNMATCHED_RESOLVE_LIMIT
        and hasattr(client, "get_account_ad_page_map")
    ):
        for account_id in config.allowed_account_ids:
            try:
                bulk_map = client.get_account_ad_page_map(account_id)
            except MetaAdsError as error:
                account_errors.append(error.public_message)
                if error.code == "rate_limited":
                    rate_limited_scan = True
                    break
                continue
            for meta_ad_id, page_id in bulk_map.items():
                if meta_ad_id not in ad_page_map and _META_ID_RE.fullmatch(page_id):
                    resolved_map[meta_ad_id] = {"pageId": page_id}
                    ad_page_map[meta_ad_id] = {"pageId": page_id}
                    misses.pop(meta_ad_id, None)

    # Whatever remains: resolve a bounded number of unknown ads per refresh
    # and remember both hits and definitive misses, so the metric converges
    # to Meta's own number without ever bursting the API. Skipped entirely
    # while Meta is limiting the token.
    resolved_now = 0
    if not rate_limited_scan and hasattr(client, "get_ad_page_identity"):
        current = now_ms()
        for meta_ad_id, spend_minor in sorted(
            spend_by_ad.items(), key=lambda item: -item[1]
        ):
            if resolved_now >= _PARTNER_UNMATCHED_RESOLVE_LIMIT:
                break
            if spend_minor <= 0 or meta_ad_id in ad_page_map:
                continue
            if current - misses.get(meta_ad_id, 0) < _PARTNER_MISS_RETRY_MS:
                continue
            try:
                identity = client.get_ad_page_identity(meta_ad_id)
            except MetaAdsError as error:
                # Not a definitive miss. Paused or throttled: nothing is remembered and the rest
                # waits for the next refresh (a partial scan's short TTL). Any other retryable
                # failure (5xx, Graph code 1/2, timeout, network) concerns this ad's read only:
                # it is retried in about an hour and the ads after it still resolve now.
                if error.public_message not in account_errors:
                    account_errors.append(error.public_message)
                if error.code == "rate_limited":
                    rate_limited_scan = True
                    break
                resolved_now += 1
                misses[meta_ad_id] = current - _PARTNER_MISS_RETRY_MS + _PARTNER_MISS_TRANSIENT_RETRY_MS
                continue
            resolved_now += 1
            page_id = _clean_text(identity.get("pageId"), 40) if identity else ""
            if _META_ID_RE.fullmatch(page_id):
                resolved_map[meta_ad_id] = {"pageId": page_id}
                ad_page_map[meta_ad_id] = {"pageId": page_id}
                misses.pop(meta_ad_id, None)
            else:
                misses[meta_ad_id] = current

    totals: dict[str, int] = {}
    unmatched_ads = 0
    unmatched_spend = 0
    for meta_ad_id, spend_minor in spend_by_ad.items():
        mapping = ad_page_map.get(meta_ad_id)
        if mapping:
            totals[mapping["pageId"]] = totals.get(mapping["pageId"], 0) + spend_minor
        elif spend_minor > 0:
            unmatched_ads += 1
            unmatched_spend += spend_minor

    # Resolve missing page names: the accounts' promoted-pages directory
    # first, then a bounded number of direct public Page reads. Learned names
    # are persisted so they are fetched at most once.
    direct_name_lookups = 0
    for page_id, _spend in sorted(totals.items(), key=lambda item: -item[1]):
        if page_names.get(page_id):
            continue
        if hasattr(client, "_get_account_page_identity"):
            for account_id in config.allowed_account_ids:
                identity = client._get_account_page_identity(account_id, page_id)
                if identity.get("name"):
                    page_names[page_id] = _clean_text(identity.get("name"), 240)
                    break
        if (
            not page_names.get(page_id)
            and not rate_limited_scan
            and direct_name_lookups < 25
            and hasattr(client, "_get")
        ):
            direct_name_lookups += 1
            try:
                node = client._get(page_id, {"fields": "id,name"})
                name = _clean_text(node.get("name"), 240)
                if name:
                    page_names[page_id] = name
            except MetaAdsError:
                pass

    pages: list[dict[str, Any]] = []
    for page_id, spend_minor in totals.items():
        pages.append(
            {
                "pageId": page_id,
                "pageName": page_names.get(page_id, "") or f"Page {page_id}",
                "spendMinor": spend_minor,
                "qualified": spend_minor >= _PARTNER_PAGE_SPEND_THRESHOLD_MINOR,
            }
        )
    pages.sort(key=lambda row: (-row["spendMinor"], row["pageId"]))

    # Persist only pre-Albayan mappings. On a fully clean scan, drop entries
    # that left the 90-day window; always keep the NEWEST entries when the
    # cap applies (they were just paid for with real Graph requests).
    clean_full_scan = (
        accounts_scanned == len(config.allowed_account_ids)
        and not account_errors
        and not capped_accounts  # rows past the cap did not leave the window: keep their mappings
    )
    if clean_full_scan:
        resolved_map = {
            key: value for key, value in resolved_map.items() if key in spend_by_ad
        }
    bounded_map = dict(list(resolved_map.items())[-_PARTNER_AD_PAGE_MAP_LIMIT:])
    current = now_ms()
    fresh_misses = {
        key: stamp
        for key, stamp in misses.items()
        if current - stamp < _PARTNER_MISS_RETRY_MS
    }
    bounded_misses = dict(
        sorted(fresh_misses.items(), key=lambda item: -item[1])[
            :_PARTNER_AD_PAGE_MISS_LIMIT
        ]
    )
    bounded_names = dict(
        [
            (page_id, name)
            for page_id, name in page_names.items()
            if _META_ID_RE.fullmatch(str(page_id)) and name
        ][:1000]
    )
    next_state = {
        "computedAtMs": current,
        "computedAt": _iso_now(),
        # A limited/partial scan may be replaced much sooner than a clean one.
        "ttlMs": _PARTNER_STATS_TTL_MS if clean_full_scan else _PARTNER_STATS_PARTIAL_TTL_MS,
        "pages": pages[:600],
        "unmatchedAdCount": unmatched_ads,
        "unmatchedSpendMinor": unmatched_spend,
        "accountErrors": account_errors[:5],
        "notes": notes[:5],
        "accountsScanned": accounts_scanned,
        "adPageMap": bounded_map,
        "adPageMisses": bounded_misses,
        "pageNames": bounded_names,
    }
    _save_partner_state(next_state)
    return _public_partner_stats(next_state)


def _existing_meta_ad_ids(*, deleted: bool = False) -> set[str]:
    result: set[str] = set()
    with db_conn() as conn:
        rows = conn.execute(
            text(
                f"SELECT {json_field_sql('metaAdId')} AS meta_ad_id "
                f"FROM entities WHERE type='ads' AND deleted={'true' if deleted else 'false'} AND "
                f"COALESCE({json_field_sql('metaAdId')}, '')<>''"
            )
        ).mappings().all()
    for row in rows:
        meta_id = str(row.get("meta_ad_id") or "")
        if _META_ID_RE.fullmatch(meta_id):
            result.add(meta_id)
    return result


def _created_after_cutoff(value: Any, cutoff: str | None) -> bool:
    if not cutoff:
        return False
    candidate = _clean_time(value)
    cutoff_clean = _clean_time(cutoff)
    if not candidate or not cutoff_clean:
        return False
    try:
        created_at = datetime.fromisoformat(candidate.replace("Z", "+00:00"))
        cutoff_at = datetime.fromisoformat(cutoff_clean.replace("Z", "+00:00"))
    except ValueError:
        return False
    return created_at >= cutoff_at


def stamp_import_completion(
    existing: dict[str, Any] | None, saved_data: dict[str, Any], actor_id: str, conn
) -> None:
    """Record that a Meta draft became a real ad, and WHO did it.

    A Meta-first row starts as an accounting-neutral draft. Only a successful
    transactional edit with a real customer and funding plan completes it, so
    this is called from inside that guarded transaction — browser payloads
    cannot forge the transition or claim someone else's work.

    The display name is denormalized from the users table for the same reason
    as createdByName: a soft-deleted account stops syncing to clients, and the
    ads list must still show who completed the setup.
    """
    if not existing or str(existing.get("metaImportState") or "") != "needs_completion":
        return
    saved_data["metaImportState"] = "complete"
    saved_data["metaImportCompletedAt"] = _iso_now()
    saved_data["metaImportCompletedBy"] = actor_id
    row = conn.execute(
        text("SELECT name FROM users WHERE id = :id LIMIT 1"),
        {"id": actor_id},
    ).mappings().first()
    if row and row.get("name"):
        saved_data["metaImportCompletedByName"] = _clean_text(row["name"], 120)


def _pending_meta_snapshot(
    row: dict[str, Any], account_id: str, error: MetaAdsError, currency: str = ""
) -> dict[str, Any]:
    """Build a retryable, accounting-neutral snapshot from the Ads edge.

    Meta publishes the lightweight ad row before every related object (creative,
    ad set, campaign and insights) is guaranteed to be readable. Keeping this
    fallback server-side makes the new ad visible immediately without trusting
    webhook data or inventing customer/payment information.
    """
    meta_ad_id = _meta_id(row.get("id"), "Meta ad")
    attempted_at = _iso_now()
    return {
        "metaLinkState": "linked",
        "metaLinkVersion": 1,
        "metaAdId": meta_ad_id,
        "metaAdName": _clean_text(row.get("name"), 240) or f"Meta ad {meta_ad_id}",
        "metaAdSetId": _clean_text(row.get("adSetId"), 40),
        "metaAdSetName": _clean_text(row.get("adSetName"), 240),
        "metaCampaignId": _clean_text(row.get("campaignId"), 40),
        "metaCampaignName": _clean_text(row.get("campaignName"), 240),
        "metaCreativeId": _clean_text(row.get("creativeId"), 40),
        "metaThumbnailUrl": _clean_https_url(row.get("thumbnailUrl")),
        "metaThumbnailSource": "discovery" if row.get("thumbnailUrl") else "",
        # Discovery is intentionally cheap. The paced detail worker upgrades
        # this draft to the authoritative post/creative media within seconds.
        "metaMediaVersion": 0,
        "metaMediaResolvedAt": "",
        "metaPageId": _clean_text(row.get("pageId"), 40),
        # Discovery resolves the real Page name through the ad account's
        # promoted-pages directory whenever Meta allows it, so the local page
        # can be created under its proper name immediately instead of the
        # "Facebook Page 123…" placeholder.
        "metaPageName": _clean_text(row.get("pageName"), 240),
        "metaPageCategory": _clean_text(row.get("pageCategory"), 160),
        "metaAdAccountId": _account_id(account_id),
        # The draft carries Meta's budget minors, so it must also say which
        # currency they are in. Without it the browser cannot tell a $30 ad from
        # a EUR 30 ad, and metaAdCurrencyIsKnownUSD keeps the budget field manual
        # until a later pass supplies it.
        "metaCurrency": _clean_text(currency, 12).upper(),
        "metaConfiguredStatus": _clean_text(row.get("status"), 40),
        "metaEffectiveStatus": _clean_text(row.get("effectiveStatus"), 40),
        "metaAdSetStatus": _clean_text(row.get("adSetStatus"), 40),
        "metaCampaignStatus": _clean_text(row.get("campaignStatus"), 40),
        "metaBudgetSource": _clean_text(row.get("budgetSource"), 20),
        "metaDailyBudgetMinor": _minor_units(row.get("dailyBudgetMinor")),
        "metaLifetimeBudgetMinor": _minor_units(row.get("lifetimeBudgetMinor")),
        "metaTotalBudgetMinor": _minor_units(row.get("totalBudgetMinor")),
        "metaTotalBudgetKind": _clean_text(row.get("totalBudgetKind"), 40),
        "metaBudgetRemainingMinor": _minor_units(row.get("budgetRemainingMinor")),
        "metaTotalRemainingBudgetMinor": _total_remaining_budget(
            row.get("totalBudgetMinor"), 0
        ),
        "metaStartTime": _clean_time(row.get("startTime")),
        "metaEndTime": _real_end_time(row.get("endTime")),
        "metaDurationDays": _metric_int(row.get("durationDays")),
        "metaAdCreatedTime": _clean_time(row.get("createdTime")),
        "metaAdUpdatedTime": _clean_time(row.get("updatedTime")),
        "metaSpend": 0.0,
        "metaSpendMinor": 0,
        "metaReach": 0,
        "metaImpressions": 0,
        "metaClicks": 0,
        "metaActions": [],
        "metaLastAttemptAt": attempted_at,
        "metaSyncError": (
            "The new ad is already in Albayan. Remaining Meta details are loading "
            "automatically."
        ),
        "metaSyncErrorCode": "pending_enrichment",
        "metaSyncFailureCount": 0,
        # The lightweight draft costs one shared account-list request. Its more
        # expensive details are deliberately queued a few seconds later so a
        # burst of new ads cannot block discovery of the rest.
        "metaNextSyncAt": now_ms() + 5_000,
        "metaUnlinkedAt": "",
    }


def _webhook_discovery(account_ids: list[str], startup_cutoff: str | None) -> None:
    """The webhook's wake-up discovery, run after the 200 reply: it never raises. A refusal (the
    Meta pause, no accounts, every read failed) is not a server error; the paced worker retries."""
    try:
        discover_meta_ads(account_ids, startup_cutoff=startup_cutoff)
    except MetaAdsError:
        return
    except Exception:
        print("[albayan] Webhook-triggered Meta discovery failed; the worker retries.")


def discover_meta_ads(
    account_ids: list[str] | tuple[str, ...] | None = None,
    *,
    startup_cutoff: str | None = None,
    include_existing: bool = False,
    force: bool = False,
) -> dict[str, Any]:
    """Discover new Meta ads and create idempotent, accounting-neutral drafts.

    The first normal pass records a baseline instead of importing an account's
    full history. Ads created after this process started are the only exception,
    which closes the startup race without flooding Albayan with old campaigns.
    """
    config = load_meta_ads_config()
    if not config.configured:
        raise MetaAdsError("not_configured", "Meta Ads connection is not configured")
    if _server_token_matches(config):
        _refresh_meta_provider_state()
    if _meta_remote_backoff_remaining():
        raise MetaAdsError(
            "rate_limited",
            "Meta synchronization is paused safely and will resume automatically.",
            retryable=True,
        )
    if not config.auto_import and not force:
        return {"imported": [], "busy": False, "disabled": True, "state": _public_import_state()}
    if not _META_DISCOVERY_LOCK.acquire(blocking=False):
        return {"imported": [], "busy": True, "disabled": False, "state": _public_import_state()}
    try:
        allowed = set(config.allowed_account_ids)
        requested: list[str] = []
        for raw_id in account_ids or config.allowed_account_ids:
            try:
                normalized = _account_id(raw_id)
            except MetaAdsError:
                continue
            if normalized in allowed and normalized not in requested:
                requested.append(normalized)
        if not requested:
            raise MetaAdsError(
                "no_accounts", "No allowed Meta ad accounts are configured"
            )

        client = get_meta_ads_client()
        state = _load_import_state()
        baseline_complete = bool(state.get("baselineComplete"))
        # The baseline is kept PER AD ACCOUNT: an account added to the allowlist later gets its own
        # baseline pass (only ads created after the cutoff are imported) instead of having its recent
        # history drafted. State saved before this key existed: every account allowed now counts.
        if "baselineAccounts" in state:
            baselined = {str(value) for value in (state.get("baselineAccounts") or [])} & allowed
        else:
            baselined = set(allowed) if baseline_complete else set()

        def _scan_pages(account: str) -> int:
            if include_existing or account not in baselined:
                return config.discovery_baseline_pages
            return config.discovery_fast_pages

        scan_pages = max(_scan_pages(account_id) for account_id in requested)
        known = {
            str(value)
            for value in (state.get("knownMetaAdIds") or [])
            if _META_ID_RE.fullmatch(str(value))
        }
        already_linked = _existing_meta_ad_ids()
        found: dict[str, tuple[str, dict[str, Any]]] = {}
        account_errors: list[str] = []
        scanned: set[str] = set()  # accounts Meta listed in full this pass
        rate_limited_scan = False
        for account_id in requested:
            try:
                for row in client.list_ads(account_id, max_pages=_scan_pages(account_id)):
                    if not isinstance(row, dict):
                        continue
                    meta_id = str(row.get("id") or "")
                    if _META_ID_RE.fullmatch(meta_id):
                        found[meta_id] = (account_id, row)
                scanned.add(account_id)
            except MetaAdsError as error:
                account_errors.append(error.public_message)
                # Once Meta has limited this token, more account requests in
                # the same pass only extend the problem. Preserve partial
                # results and let the paced worker retry the remaining account.
                if error.code == "rate_limited":
                    rate_limited_scan = True
                    break

        if not found and account_errors and len(account_errors) == len(requested):
            if rate_limited_scan:
                raise MetaAdsError(
                    "rate_limited",
                    "Meta synchronization is paused safely and will resume automatically.",
                    retryable=True,
                )
            try:
                # Leave the reason where the connection status can show it.
                _save_import_state({**state, "lastError": _clean_text(account_errors[0], 300), "lastErrorAt": _iso_now()})
            except Exception:
                pass
            raise MetaAdsError("discovery_failed", account_errors[0], retryable=True)

        if include_existing:
            # A draft the office deleted stays deleted (it would come back as a duplicate).
            candidate_ids = sorted(set(found) - already_linked - _existing_meta_ad_ids(deleted=True))
        else:
            candidate_ids = sorted(
                meta_id
                for meta_id, (account_id, row) in found.items()
                if meta_id not in already_linked
                and (
                    meta_id not in known
                    if account_id in baselined
                    else _created_after_cutoff(row.get("createdTime"), startup_cutoff)
                )
            )

        # Which currency an account bills in decides whether the browser may
        # treat Meta's planned budget as dollars. _get_account is cached on the
        # client, so this costs at most one request per account for the whole
        # pass, never one per ad — discovery stays cheap. A failure is not fatal:
        # the draft simply carries no currency, its budget field stays manual,
        # and the paced detail pass fills it in seconds later.
        currency_by_account: dict[str, str] = {}

        def _discovery_account_currency(account: str) -> str:
            if account not in currency_by_account:
                currency = ""
                getter = getattr(client, "_get_account", None)
                if callable(getter):
                    try:
                        currency = _clean_text(getter(account).get("currency"), 12).upper()
                    except Exception:
                        currency = ""
                currency_by_account[account] = currency
            return currency_by_account[account]

        # D26: an ad whose Meta campaign name carries the studio code belongs to
        # Albayan Studio and never becomes a Manager "ads" row. The slim fallback
        # read has no campaign names, so a few are read here; an ad whose campaign
        # name stays unknown (including one with no readable campaign id) waits
        # for a later pass instead of being imported unchecked.
        campaign_names: dict[str, str] = {}
        name_lookups_left = _STUDIO_NAME_LOOKUPS_PER_PASS
        name_getter = getattr(client, "get_campaign_name", None)

        def _discovery_campaign_name(row: dict[str, Any]) -> str | None:
            nonlocal name_lookups_left
            name = _clean_text(row.get("campaignName"), 240)
            campaign_id = _clean_text(row.get("campaignId"), 40)
            if name:
                return name
            if not _META_ID_RE.fullmatch(campaign_id):
                return None  # fail closed: nothing to read the name from
            if campaign_id not in campaign_names:
                if name_lookups_left <= 0 or not callable(name_getter):
                    return None
                name_lookups_left -= 1
                try:
                    campaign_names[campaign_id] = _clean_text(name_getter(campaign_id), 240)
                except MetaAdsError as error:
                    if error.code == "rate_limited":
                        name_lookups_left = 0
                    return None
                except Exception:
                    return None
            return campaign_names[campaign_id] or None

        # D26: campaigns a studio request claimed (linked) are skipped too, whatever their name.
        # Read once per pass, and only when there is something new to import.
        claimed: set[str] | None = None

        def _claimed_campaign(row: dict[str, Any]) -> bool:
            nonlocal claimed
            campaign_id = _clean_text(row.get("campaignId"), 40)
            if not campaign_id:
                return False
            if claimed is None:
                claimed = studio_claimed_campaign_ids()
            return campaign_id in claimed

        imported: list[dict[str, Any]] = []
        failed: set[str] = set()
        studio_skipped: set[str] = set()
        last_error = ""
        for meta_id in candidate_ids:
            account_id, discovery_row = found[meta_id]
            if _claimed_campaign(discovery_row):
                studio_skipped.add(meta_id)  # remembered as known: never imported
                continue
            campaign_name = _discovery_campaign_name(discovery_row)
            if campaign_name is None:
                failed.add(meta_id)  # stays unknown, so a later pass retries it
                last_error = "Albayan is waiting to read a new ad's Meta campaign name before importing it."
                continue
            if is_studio_campaign_name(campaign_name):
                studio_skipped.add(meta_id)  # remembered as known: never imported
                continue
            discovery_row = {**discovery_row, "campaignName": campaign_name}
            # Never perform the expensive per-ad enrichment inside discovery.
            # Import every new ad from the authoritative account edge first;
            # the paced details queue fills in spend, account/page names and
            # history shortly afterwards. This is the key to reliable fast
            # visibility when several ads are published together.
            snapshot = _pending_meta_snapshot(
                discovery_row,
                account_id,
                MetaAdsError(
                    "pending_enrichment",
                    "Albayan is loading the remaining Meta details.",
                    retryable=True,
                ),
                currency=_discovery_account_currency(account_id),
            )
            try:
                imported.append(import_meta_ad_draft(snapshot))
            except MetaAdsError as error:
                if error.code == "studio_campaign":
                    studio_skipped.add(meta_id)  # claimed while this pass ran: never imported
                    continue
                failed.add(meta_id)
                last_error = error.public_message
            except HTTPException as error:
                if error.status_code == 423:
                    continue  # its month is closed: remembered as known, never retried every minute
                failed.add(meta_id)
                last_error = "One Meta ad could not be imported. Albayan will retry."
            except Exception:
                failed.add(meta_id)
                last_error = "One Meta ad could not be imported. Albayan will retry."

        # IDs that failed remain unknown so a later pass retries them. The set
        # also includes any manually linked rows, preventing a later unlink or
        # duplicate webhook delivery from creating a second Albayan ad.
        known.update(found)
        known.update(already_linked)
        known.difference_update(failed)
        if len(known) > _META_IMPORT_MAX_KNOWN_IDS:
            # Meta returns newest ads first. Retaining the current account view
            # is safer than growing one database row without limit.
            current_ids = list(found)
            known = set(current_ids[:_META_IMPORT_MAX_KNOWN_IDS]) | already_linked
        stamp = _iso_now()
        next_state = {
            **state,
            # Never declare the initial safety baseline complete when Meta
            # limited or failed one of the configured accounts. Otherwise an
            # old ad from that account could be mistaken for a new one later.
            "baselineComplete": baseline_complete or not account_errors,
            "baselineAt": state.get("baselineAt") or stamp,
            # An account joins only after Meta listed it in full; a removed one leaves (re-adding it re-baselines).
            "baselineAccounts": sorted((baselined | scanned) & allowed),
            "lastDiscoveryAt": stamp,
            "lastSuccessAt": stamp if not account_errors and not failed else state.get("lastSuccessAt"),
            # Provider throttling is a shared temporary pause, not a broken ad
            # or broken import. It is displayed once in the connection status.
            "lastError": "" if rate_limited_scan else (last_error or (account_errors[0] if account_errors else "")),
            "lastImportedCount": len(imported),
            "lastStudioSkippedCount": len(studio_skipped),
            "totalImported": _metric_int(state.get("totalImported")) + len(imported),
            "knownAdCount": len(known),
            "knownMetaAdIds": sorted(known),
            "accountCount": len(requested),
            "lastScanPagesPerAccount": scan_pages,
        }
        _save_import_state(next_state)
        return {
            "imported": imported,
            "studioSkipped": len(studio_skipped),
            "busy": False,
            "disabled": False,
            "state": _public_import_state(next_state),
        }
    finally:
        _META_DISCOVERY_LOCK.release()


def apply_meta_snapshot(
    ad_id: str,
    snapshot: dict[str, Any],
    *,
    actor_id: str | None,
    actor_name: str,
    expected_last_modified: int | None,
    operation_id: str | None,
    action: str,
    meta_activities: list[dict[str, Any]] | None = None,
    activity_cursor_at: str | None = None,
) -> tuple[dict[str, Any], bool, list[dict[str, str]]]:
    ad_id = _local_id(ad_id)
    meta_ad_id = _meta_id(snapshot.get("metaAdId"), "Meta ad")
    operation_id = _clean_text(operation_id, 120)
    op_hash = _operation_hash(action, ad_id, operation_id, meta_ad_id) if operation_id else ""
    postgres = str(get_engine().dialect.name or "") == "postgresql"
    guard = nullcontext() if postgres else _META_WRITE_LOCK
    changes: list[dict[str, str]] = []
    replayed = False
    imported_page_id = ""
    imported_page_created = False
    with guard, db_conn() as conn:
        if postgres and action == "link":
            # A link can give this row a NEW Meta ad id. Take the lock import_meta_ad_draft holds
            # while it checks for and inserts a draft, BEFORE the row lock (the same order it and
            # meta_collisions use), so a discovery pass importing that Meta ad right now cannot
            # also commit a second row for it: one of the two waits and then sees the other.
            conn.execute(text("SELECT pg_advisory_xact_lock(hashtext('albayan_meta_import'))"))
        row = _lock_ad_row(conn, ad_id, postgres=postgres)
        data = json_loads(row.get("data_json") or "{}") or {}
        if not isinstance(data, dict):
            raise HTTPException(status_code=409, detail="Stored ad data is invalid")
        if operation_id and data.get("metaLastOperationId") == operation_id:
            if data.get("metaLastOperationHash") != op_hash:
                raise HTTPException(status_code=409, detail="Meta operation ID was reused for a different request")
            return _thin_ad_entity(_entity_from_row(row, data)), True, []
        if expected_last_modified is not None and int(row["last_modified"]) != int(expected_last_modified):
            raise HTTPException(status_code=409, detail="Conflict: ad has changed")
        _ensure_unique_link(conn, ad_id, meta_ad_id)
        previous_meta_ad_id = str(data.get("metaAdId") or "")
        was_linked = bool(previous_meta_ad_id)
        previous = dict(data)
        # Captured BEFORE the degraded-pass merge below: only a page picture
        # the CURRENT pass actually resolved may be written to the shared page
        # record. A value merely restored from this ad's own row can be older
        # than what another ad already stored on the page (ads sync on
        # independent schedules), and writing it back would flip the page's
        # avatar backwards — and bump its version — every time this ad's
        # avatar read fails transiently.
        fresh_page_picture = _clean_https_url(snapshot.get("metaPagePictureUrl"))
        # Never persist the internal marker; read it first, then drop it.
        insights_unavailable = bool(snapshot.pop("_insightsUnavailable", False))
        if insights_unavailable:  # a first link with throttled insights used to store $0 / synced now
            # The ad node was readable but its RESULTS were not. Writing the
            # zeros from that pass would silently destroy real money figures
            # (spend feeds reconciliation and profit), and it would look like
            # a successful sync because no error code is set. Keep what we
            # know; the next healthy pass updates it.
            snapshot = dict(snapshot)
            same_link = previous_meta_ad_id == meta_ad_id
            for results_key in (
                "metaSpend",
                "metaSpendMinor",
                "metaReach",
                "metaImpressions",
                "metaClicks",
                "metaActions",
                "metaPrimaryResultType",
                "metaPrimaryResultValue",
            ):
                if same_link and results_key in data:
                    snapshot[results_key] = data[results_key]  # a relink must not inherit the OLD ad's figures
            snapshot["metaTotalRemainingBudgetMinor"] = _total_remaining_budget(
                snapshot.get("metaTotalBudgetMinor"), snapshot.get("metaSpendMinor")
            )
            # Results could not be read, so this pass is not a successful sync
            # of the money figures: keep the previous "synced at" (stop and
            # reconciliation prefill from it) and say what happened.
            snapshot["metaSyncedAt"] = str(data.get("metaSyncedAt") or "") if same_link else ""
            snapshot["metaSyncErrorCode"] = "insights_unavailable"
            snapshot["metaSyncError"] = "Meta results could not be read on the last pass; spend figures were kept."
        if previous_meta_ad_id == meta_ad_id:
            # Re-syncing the same Meta ad: a pass that could not resolve the
            # photo or page identity this time must not erase values an
            # earlier pass already learned. Weak thumbnails (the generic
            # fallback that can be the Page avatar, or the cheap discovery
            # preview) may still be replaced by empty so the repaired
            # resolver can retire wrong photos.
            merged = dict(snapshot)
            # The user prefers SOME picture over an empty tile: any known
            # photo survives a pass that resolved nothing. Better sources
            # still replace worse ones because non-empty values always win.
            if not merged.get("metaThumbnailUrl") and data.get("metaThumbnailUrl"):
                merged["metaThumbnailUrl"] = data["metaThumbnailUrl"]
                merged["metaThumbnailSource"] = data.get("metaThumbnailSource") or ""
            for preserved_key in (
                "metaPageId",
                "metaPageName",
                "metaPageCategory",
                "metaPagePictureUrl",
                "metaAdSetName",
                "metaCampaignName",
                "metaObjective",
                "metaAdAccountName",
                "metaCurrency",
            ):
                if not merged.get(preserved_key) and data.get(preserved_key):
                    merged[preserved_key] = data[preserved_key]
            # get_ad_snapshot names the ad set and campaign only when it could read them (Meta
            # requires both names), so a missing name marks a degraded pass. Only such a pass keeps
            # the known schedule and budget. A healthy read is taken as it is: an ad set switched to
            # run continuously really has no end date and no planned total any more.
            schedule_unavailable = not snapshot.get("metaAdSetName") or not snapshot.get("metaCampaignName")
            for schedule_key in ("metaStartTime", "metaEndTime"):
                if schedule_unavailable and not merged.get(schedule_key) and data.get(schedule_key):
                    merged[schedule_key] = data[schedule_key]
            if schedule_unavailable and merged.get("metaEndTime"):
                # An older sync stored Meta's zero time (1970) as the end: it is no end, never put back as one.
                merged["metaEndTime"] = _real_end_time(merged["metaEndTime"])
            # A degraded pass that could not read the ad set/campaign must not
            # wipe the known budget picture. The budget block is preserved as
            # a unit, and the remaining money is recomputed against the
            # (still updating) spend so it can genuinely reach zero. A daily
            # budget with no end date plans no total ("open_ended"), so a pass
            # that read no budget at all keeps that one by its daily amount.
            budget_amounts = ("metaDailyBudgetMinor", "metaLifetimeBudgetMinor", "metaTotalBudgetMinor")
            if schedule_unavailable and (
                (
                    not _minor_units(merged.get("metaTotalBudgetMinor"))
                    and _minor_units(data.get("metaTotalBudgetMinor"))
                )
                or (
                    not any(_minor_units(merged.get(key)) for key in budget_amounts)
                    and any(_minor_units(data.get(key)) for key in budget_amounts)
                )
            ):
                for budget_key in (
                    "metaDailyBudgetMinor",
                    "metaLifetimeBudgetMinor",
                    "metaTotalBudgetMinor",
                    "metaTotalBudgetKind",
                    "metaBudgetRemainingMinor",
                    "metaBudgetSource",
                    "metaDurationDays",
                ):
                    if data.get(budget_key) not in (None, "", 0):
                        merged[budget_key] = data[budget_key]
                merged["metaTotalRemainingBudgetMinor"] = _total_remaining_budget(
                    merged.get("metaTotalBudgetMinor"), merged.get("metaSpendMinor")
                )
            # A draft imported before Meta's schedule was readable stored end = start (the slim list: the
            # import time). Until staff complete it, a healthy pass gives it Meta's real end; startDate
            # stays, since it fixes the ad's month (moving it could land in a closed one).
            meta_end = _real_end_time(snapshot.get("metaEndTime"))
            if not schedule_unavailable and str(data.get("metaImportState") or "") == "needs_completion":
                stored_end = data.get("endDate")
                if meta_end:
                    data["endDate"] = meta_end
                    data["days"] = _duration_days(data.get("startDate"), meta_end)
                elif _clean_time(stored_end) and not _real_end_time(stored_end) and _clean_time(data.get("startDate")):
                    # Before Meta's zero time was read as no end, a draft took 1 Jan 1970 as its end date.
                    # Meta still gives no end: back to what an import stores then (end = start, 0 days).
                    data["endDate"] = data["startDate"]
                    data["days"] = 0
            snapshot = merged
        if (
            data.get("metaImportSource") == "meta_ads"
            and snapshot.get("metaPageId")
            and (not data.get("pageId") or snapshot.get("metaPageName"))
        ):
            page_id, page_name, page_created = _ensure_import_page(
                conn, {**snapshot, "metaPagePictureUrl": fresh_page_picture}
            )
            if page_id:
                imported_page_id = page_id
                imported_page_created = page_created
            # Attach the Meta-derived page only when the ad has no page yet
            # or still points at that same page (keeping its name fresh). An
            # administrator's manual reassignment to another Albayan page
            # must never be silently reverted by the next automatic sync.
            if page_id and (
                not data.get("pageId") or str(data.get("pageId")) == page_id
            ):
                data["pageId"] = page_id
                data["pageName"] = page_name
        for key in META_AD_LINK_FIELDS:
            if key in snapshot:
                data[key] = snapshot[key]
        if previous_meta_ad_id != meta_ad_id:
            # The stored copy is the OLD ad's creative: the UI prefers it over the URL, so
            # it would pass as this ad's photo. The media worker archives the new one.
            data.pop("metaThumbnailData", None)
            data.pop("metaThumbnailArchivedFrom", None)
        link_changes: list[dict[str, str]] = []
        if previous_meta_ad_id != meta_ad_id:
            link_changes.append(
                {
                    "field": "Meta ad link",
                    "from": (
                        f"{_clean_text(previous.get('metaAdName'), 180) or 'Meta ad'} "
                        f"(#{previous_meta_ad_id})"
                        if previous_meta_ad_id
                        else "Not linked"
                    ),
                    "to": f"{_clean_text(data.get('metaAdName'), 180)} (#{meta_ad_id})",
                }
            )
        provider_changes = _meaningful_changes(previous, data)
        # Do not duplicate the name row immediately after the initial link row
        # returned to the caller. The dedicated Meta history still receives all
        # provider fields when no exact Meta activity event is available.
        if previous_meta_ad_id != meta_ad_id:
            provider_changes = [
                row for row in provider_changes if row.get("field") != "Meta ad name"
            ]
        changes = [*link_changes, *provider_changes]
        if changes:
            data["metaLastChangedAt"] = _iso_now()
        if link_changes:
            _append_history(data, link_changes, actor_name)
        relevant_activities = _relevant_meta_activities(snapshot, meta_activities)
        appended_activities = _append_meta_activities(data, relevant_activities)
        if provider_changes and appended_activities == 0:
            _append_meta_history(
                data,
                provider_changes,
                "Meta automatic sync",
                source="snapshot",
            )
        if activity_cursor_at:
            clean_cursor = _clean_time(activity_cursor_at)
            if clean_cursor:
                data["metaActivityCursorAt"] = clean_cursor
                data["metaActivityLastCheckedAt"] = clean_cursor
        if operation_id:
            data["metaLastOperationId"] = operation_id
            data["metaLastOperationHash"] = op_hash
        entity = _write_ad_data(conn, row, data)
    if imported_page_created:
        _audit(
            None,
            "meta_import",
            imported_page_id,
            "Automatically imported Meta page during ad enrichment",
            {"metaPageId": snapshot.get("metaPageId")},
            resource_type="pages",
        )
    # Automatic polling can run every few minutes. Only keep an audit row when
    # something meaningful changed; an administrator's manual action is always
    # audited even when Meta returned identical values.
    if actor_id or changes:
        _audit(
            actor_id,
            "meta_link" if not was_linked else "meta_sync",
            ad_id,
            "Linked Meta ad" if not was_linked else "Synchronized Meta ad",
            {"metaAdId": meta_ad_id, "changedFields": [row["field"] for row in changes]},
        )
    return _thin_ad_entity(entity), replayed, changes


def unlink_meta_ad(
    ad_id: str,
    *,
    actor_id: str,
    actor_name: str,
    expected_last_modified: int,
    operation_id: str,
) -> tuple[dict[str, Any], bool]:
    ad_id = _local_id(ad_id)
    operation_id = _clean_text(operation_id, 120)
    op_hash = _operation_hash("unlink", ad_id, operation_id)
    postgres = str(get_engine().dialect.name or "") == "postgresql"
    guard = nullcontext() if postgres else _META_WRITE_LOCK
    old_meta_id = ""
    with guard, db_conn() as conn:
        row = _lock_ad_row(conn, ad_id, postgres=postgres)
        data = json_loads(row.get("data_json") or "{}") or {}
        if not isinstance(data, dict):
            raise HTTPException(status_code=409, detail="Stored ad data is invalid")
        if data.get("metaLastOperationId") == operation_id:
            if data.get("metaLastOperationHash") != op_hash:
                raise HTTPException(status_code=409, detail="Meta operation ID was reused for a different request")
            return _thin_ad_entity(_entity_from_row(row, data)), True
        if int(row["last_modified"]) != int(expected_last_modified):
            raise HTTPException(status_code=409, detail="Conflict: ad has changed")
        old_meta_id = str(data.get("metaAdId") or "")
        if not old_meta_id:
            raise HTTPException(status_code=409, detail="This Albayan ad is not linked to Meta")
        old_name = _clean_text(data.get("metaAdName"), 180) or old_meta_id or "Meta ad"
        for key in (*META_AD_LINK_FIELDS, "metaThumbnailData", "metaThumbnailArchivedFrom"):
            data.pop(key, None)  # the stored creative belongs to the unlinked Meta ad
        data["metaLinkState"] = "unlinked"
        data["metaUnlinkedAt"] = _iso_now()
        data["metaLastOperationId"] = operation_id
        data["metaLastOperationHash"] = op_hash
        _append_history(
            data,
            [{"field": "Meta ad link", "from": f"{old_name} (#{old_meta_id})", "to": "Not linked"}],
            actor_name,
        )
        entity = _write_ad_data(conn, row, data)
    _audit(actor_id, "meta_unlink", ad_id, "Unlinked Meta ad", {"metaAdId": old_meta_id})
    return _thin_ad_entity(entity), False


def _system_token_refused(error: MetaAdsError) -> bool:
    """Meta refused Albayan's token itself (Graph code 190, or HTTP 401 with no code): one
    provider-wide condition, not this ad's. A permission refusal (3, 10, 200-299, a 403) is not."""
    return error.code == "authorization" and str(error.provider_code or "").split(".")[0] in {"190", "401"}


def _sync_failure_delay_ms(
    config: MetaAdsConfig, failure_count: int, error: MetaAdsError
) -> int:
    if _system_token_refused(error):
        # R2: no growing backoff for a dead token, so a renewed one resyncs every ad within
        # one normal interval (the per-ad error stays: it is where staff see "Reconnect").
        return min(config.sync_interval_minutes * 60_000, 6 * 60 * 60_000)
    if error.retryable:
        # A transient Meta limit must not make a new draft wait the normal
        # 15-minute refresh period after its very first enrichment attempt.
        # Retry gently, with a capped backoff that still recovers automatically.
        base = 60_000
        return min(
            base * (2 ** min(max(failure_count - 1, 0), 4)),
            15 * 60_000,
        )
    base = config.sync_interval_minutes * 60_000
    return min(
        base * (2 ** min(max(failure_count - 1, 0), 4)), 6 * 60 * 60_000
    )


def _defer_meta_sync_quietly(ad_id: str, expected_last_modified: int | None, *, days: int) -> None:
    """Push metaNextSyncAt forward WITHOUT touching the ad's version.

    Used only for ads whose accounting month is closed: their figures are
    frozen, so the normal write path refuses them (423), and without this the
    row stayed first in the queue and was asked of Meta on every single pass
    while live ads behind it never got a turn. The row must not look modified
    to delta sync, and the period lock is bypassed for nothing but this one
    scheduling stamp.
    """
    postgres = str(get_engine().dialect.name or "") == "postgresql"
    guard = nullcontext() if postgres else _META_WRITE_LOCK
    try:
        with guard, db_conn() as conn:
            row = _lock_ad_row(conn, _local_id(ad_id), postgres=postgres)
            if expected_last_modified is not None and int(row["last_modified"]) != int(expected_last_modified):
                return
            data = json_loads(row.get("data_json") or "{}") or {}
            if not isinstance(data, dict):
                return
            data["metaNextSyncAt"] = now_ms() + int(days) * 86_400_000
            # Also a scheduling stamp: a frozen row can never reach the current
            # media version, so without it the repair lane (which ignores
            # metaNextSyncAt) picked it again on every pass.
            data["metaMediaRepairVersion"] = _META_MEDIA_VERSION
            conn.execute(
                text(
                    "UPDATE entities SET data_json=:data "
                    "WHERE type='ads' AND id=:id AND last_modified=:baseline"
                ),
                {"data": json_dumps(data), "id": str(row["id"]), "baseline": int(row["last_modified"])},
            )
    except Exception:
        print("[albayan] Could not park a closed-period ad's Meta sync; it will be retried.")


def record_meta_sync_failure(
    ad_id: str,
    error: MetaAdsError,
    *,
    expected_last_modified: int | None,
) -> dict[str, Any] | None:
    # A provider-wide throttle does not belong to this ad. Saving it on every
    # row creates hundreds of alarming red errors and needless database writes.
    # The shared provider state owns the pause and retries the same row later.
    if error.code == "rate_limited":
        return None
    ad_id = _local_id(ad_id)
    config = load_meta_ads_config()
    postgres = str(get_engine().dialect.name or "") == "postgresql"
    guard = nullcontext() if postgres else _META_WRITE_LOCK
    with guard, db_conn() as conn:
        row = _lock_ad_row(conn, ad_id, postgres=postgres)
        if expected_last_modified is not None and int(row["last_modified"]) != int(expected_last_modified):
            return None
        data = json_loads(row.get("data_json") or "{}") or {}
        if not isinstance(data, dict) or not data.get("metaAdId"):
            return None
        failures = min(max(int(data.get("metaSyncFailureCount") or 0) + 1, 1), 100)
        attempted_at = _iso_now()
        provider_code = getattr(error, "provider_code", "")
        data.update(
            {
                "metaLastAttemptAt": attempted_at,
                "metaSyncError": error.public_message,
                "metaSyncErrorCode": _clean_text(
                    f"{error.code}:{provider_code}" if provider_code else error.code, 40
                ),
                "metaSyncFailureCount": failures,
                "metaNextSyncAt": now_ms()
                + _sync_failure_delay_ms(config, failures, error),
            }
        )
        # This resolver version had its one prioritized repair try; further
        # retries follow the normal backoff clock. (A throttle never reaches
        # here: rate_limited returns above without recording a failure.)
        data["metaMediaRepairVersion"] = _META_MEDIA_VERSION
        return _thin_ad_entity(_write_ad_data(conn, row, data))


def _due_meta_ads(limit: int) -> list[dict[str, Any]]:
    current = now_ms()
    safe_limit = max(1, int(limit))
    # While Meta's cooldown is armed every call would fail instantly; pausing
    # the priority repair lane keeps it from burning its one-shot retries.
    backoff_active = _meta_remote_backoff_remaining() > 0
    candidates: list[tuple[int, int, str, dict[str, Any]]] = []
    with db_conn() as conn:
        fields = (
            ("metaAdId", "meta_ad_id"),
            ("metaNextSyncAt", "meta_next_sync_at"),
            ("metaMediaVersion", "meta_media_version"),
            ("metaSyncFailureCount", "meta_sync_failure_count"),
            ("metaMediaRepairVersion", "meta_media_repair_version"),
            ("metaAdAccountId", "meta_ad_account_id"),
            ("metaAdSetId", "meta_ad_set_id"),
            ("metaCampaignId", "meta_campaign_id"),
            ("metaCreativeId", "meta_creative_id"),
            ("metaActivityCursorAt", "meta_activity_cursor_at"),
            ("metaActivityLastCheckedAt", "meta_activity_last_checked_at"),
            ("metaSyncedAt", "meta_synced_at"),
            ("metaAdCreatedTime", "meta_ad_created_time"),
        )
        # parsed=True: each row's JSON is parsed once per query, not once per field.
        valid_id = _valid_meta_id_sql("metaAdId", parsed=True)
        next_sync_sql = _nonnegative_json_integer_sql("metaNextSyncAt", parsed=True)
        media_version_sql = _nonnegative_json_integer_sql("metaMediaVersion", parsed=True)
        repair_version_sql = _nonnegative_json_integer_sql("metaMediaRepairVersion", parsed=True)
        # A row already stamped for this version (a failed repair, or a closed
        # month parked by _defer_meta_sync_quietly) follows metaNextSyncAt.
        repair_sql = (
            f"{media_version_sql}<:_media_version AND "
            f"{repair_version_sql}<:_media_version"
        )
        query_params = {"_current": current, "_media_version": _META_MEDIA_VERSION}
        repair_rows = []
        if not backoff_active:
            repair_rows = _scalar_entity_rows(
                conn,
                "ads",
                fields,
                where_sql=f"{valid_id} AND ({repair_sql})",
                order_by_sql="created_at DESC,id ASC",
                limit=1,
                params=query_params,
                parsed_once=True,
            )
        due_where = f"{valid_id} AND {next_sync_sql}<=:_current"
        if not backoff_active:
            # Other repair candidates intentionally wait for later passes;
            # one resolver upgrade must never fill the entire API batch.
            due_where += f" AND NOT ({repair_sql})"
        due_rows = _scalar_entity_rows(
            conn,
            "ads",
            fields,
            where_sql=due_where,
            order_by_sql=f"{next_sync_sql} ASC,id ASC",
            limit=safe_limit,
            params=query_params,
            parsed_once=True,
        )
        rows = repair_rows + due_rows
    for row in rows:
        meta_ad_id = str(row.get("meta_ad_id") or "")
        if not _META_ID_RE.fullmatch(meta_ad_id):
            continue
        try:
            next_sync = int(row.get("meta_next_sync_at") or 0)
        except (TypeError, ValueError, OverflowError):
            next_sync = 0
        try:
            media_version = int(row.get("meta_media_version") or 0)
        except (TypeError, ValueError, OverflowError):
            media_version = 0
        try:
            repair_version = int(row.get("meta_media_repair_version") or 0)
        except (TypeError, ValueError, OverflowError):
            repair_version = 0
        # Every resolver upgrade grants ONE immediate repair attempt even to
        # rows that were failing under the previous resolver (their multi-hour
        # backoff would otherwise keep photos/names missing long after the
        # deployment that fixes them). A failed attempt (or a closed-month
        # park) stamps metaMediaRepairVersion, so the priority lane never
        # hammers Meta. Mirrors repair_sql above.
        needs_media_repair = (
            not backoff_active
            and media_version < _META_MEDIA_VERSION
            and repair_version < _META_MEDIA_VERSION
        )
        if next_sync > current and not needs_media_repair:
            continue
        priority = 0 if needs_media_repair else 1
        # Repair newest visible ads first while the normal queue remains oldest
        # due first. A failed repair leaves this priority lane and respects the
        # existing retry/backoff fields, preventing repeated Meta API pressure.
        sort_time = -int(row.get("created_at") or 0) if needs_media_repair else next_sync
        candidates.append(
            (
                priority,
                sort_time,
                str(row["id"]),
                {
                    "adId": str(row["id"]),
                    "version": int(row["last_modified"]),
                    "metaAdId": meta_ad_id,
                    "metaAdAccountId": _clean_text(row.get("meta_ad_account_id"), 40),
                    "metaAdSetId": _clean_text(row.get("meta_ad_set_id"), 40),
                    "metaCampaignId": _clean_text(row.get("meta_campaign_id"), 40),
                    "metaCreativeId": _clean_text(row.get("meta_creative_id"), 40),
                    "metaActivityCursorAt": _clean_time(row.get("meta_activity_cursor_at")),
                    "metaActivityLastCheckedAt": _clean_time(row.get("meta_activity_last_checked_at")),
                    "metaSyncedAt": _clean_time(row.get("meta_synced_at")),
                    "metaAdCreatedTime": _clean_time(row.get("meta_ad_created_time")),
                    "needsMediaRepair": needs_media_repair,
                },
            )
        )
    candidates.sort(key=lambda item: (item[0], item[1], item[2]))
    # Media resolver upgrades can make hundreds of old rows eligible at once.
    # Repair only one per pass, then spend the rest of the batch on genuinely
    # due ads. This prevents an upgrade from creating an API traffic burst.
    selected: list[dict[str, Any]] = []
    repair_added = False
    for _, _, _, candidate in candidates:
        if candidate.get("needsMediaRepair"):
            if repair_added:
                continue
            repair_added = True
        selected.append(candidate)
        if len(selected) >= safe_limit:
            break
    return selected


def _activity_since(rows: list[dict[str, Any]], fetched_at: str) -> str:
    try:
        fetched_dt = datetime.fromisoformat(fetched_at.replace("Z", "+00:00"))
    except ValueError:
        fetched_dt = datetime.now(timezone.utc)
    floor = fetched_dt - timedelta(days=7)
    candidates: list[datetime] = []
    for row in rows:
        cleaned = _clean_time(
            row.get("metaActivityCursorAt")
            or row.get("metaSyncedAt")
            or row.get("metaAdCreatedTime")
        )
        if not cleaned:
            continue
        try:
            parsed = datetime.fromisoformat(cleaned.replace("Z", "+00:00"))
        except ValueError:
            continue
        candidates.append(max(parsed - timedelta(minutes=2), floor))
    selected = min(candidates) if candidates else floor
    return selected.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")


def _activity_read_covers(row: dict[str, Any]) -> bool:
    """Whether the account activity read asks Meta about this row.

    A freshly imported draft has no previous Meta state to compare, and a
    media-repair row is refreshed outside the normal lane: neither spends an
    activities request, so neither may have its activity cursor advanced by
    a read that was made for OTHER rows of the same account.
    """
    return not (
        row.get("needsMediaRepair")
        or not (row.get("metaSyncedAt") or row.get("metaActivityCursorAt"))
    )


def _account_activity_batches(
    client: MetaAdsClient, rows: list[dict[str, Any]]
) -> tuple[dict[str, list[dict[str, Any]]], dict[str, str]]:
    grouped: dict[str, list[dict[str, Any]]] = {}
    for row in rows:
        if not _activity_read_covers(row):
            continue
        account_id = _clean_text(row.get("metaAdAccountId"), 40)
        if _META_ID_RE.fullmatch(account_id):
            grouped.setdefault(account_id, []).append(row)
    activities: dict[str, list[dict[str, Any]]] = {}
    cursors: dict[str, str] = {}
    if not hasattr(client, "list_account_activities"):
        return activities, cursors
    fetched_at = _iso_now()
    for account_id, account_rows in grouped.items():
        object_ids = {
            str(row.get(key) or "")
            for row in account_rows
            for key in ("metaAdId", "metaAdSetId", "metaCampaignId", "metaCreativeId")
            if _META_ID_RE.fullmatch(str(row.get(key) or ""))
        }
        try:
            activities[account_id] = client.list_account_activities(
                account_id,
                object_ids=sorted(object_ids),
                since=_activity_since(account_rows, fetched_at),
                until=fetched_at,
                max_pages=5,
            )
            cursors[account_id] = fetched_at
        except MetaAdsError as error:
            # The activity edge can require more access than core ads_read in
            # some Meta configurations. Snapshot history remains the fallback.
            if error.code == "rate_limited":
                break
            continue
    return activities, cursors


def _snapshot_activity_context(
    client: MetaAdsClient,
    snapshot: dict[str, Any],
    existing: dict[str, Any] | None = None,
) -> tuple[list[dict[str, Any]], str | None]:
    """Best-effort activity lookup for a manual link or refresh operation."""
    context = dict(existing or {})
    for key in (
        "metaAdId",
        "metaAdSetId",
        "metaCampaignId",
        "metaCreativeId",
        "metaAdAccountId",
    ):
        if snapshot.get(key) not in (None, ""):
            context[key] = snapshot[key]
    # The snapshot's metaSyncedAt is "now". It must never replace the stored
    # row's last real sync time: for a row without an activity cursor that
    # would shrink the activity window to the last two minutes and the cursor
    # would then skip every older Meta edit for good. The times are taken
    # from the snapshot only when the row has none of its own (a first link).
    for key in ("metaAdCreatedTime", "metaSyncedAt"):
        if context.get(key) in (None, "") and snapshot.get(key) not in (None, ""):
            context[key] = snapshot[key]
    account_id = _clean_text(context.get("metaAdAccountId"), 40)
    if not _META_ID_RE.fullmatch(account_id):
        return [], None
    activities, cursors = _account_activity_batches(client, [context])
    return activities.get(account_id, []), cursors.get(account_id)


def sync_due_meta_ads(limit: int | None = None) -> list[dict[str, Any]]:
    # The worker, manual endpoint and webhook wake-up can all request this job.
    # One active pass is sufficient; callers arriving during it return quickly
    # instead of duplicating snapshots, HTTP bodies and DB entities in memory.
    if not _META_DUE_SYNC_LOCK.acquire(blocking=False):
        return []
    try:
        return _sync_due_meta_ads_unlocked(limit)
    finally:
        _META_DUE_SYNC_LOCK.release()


def _sync_due_meta_ads_unlocked(limit: int | None = None) -> list[dict[str, Any]]:
    config = load_meta_ads_config()
    if not config.configured:
        return []
    if _server_token_matches(config):
        _refresh_meta_provider_state()
    if _meta_remote_backoff_remaining():
        return []
    client = get_meta_ads_client()
    updated: list[dict[str, Any]] = []
    due_rows = _due_meta_ads(limit or config.sync_batch_size)
    activities_by_account, activity_cursors = _account_activity_batches(client, due_rows)
    for candidate in due_rows:
        ad_id = str(candidate["adId"])
        version = int(candidate["version"])
        meta_ad_id = str(candidate["metaAdId"])
        account_id = str(candidate.get("metaAdAccountId") or "")
        # The account read covered only the rows _account_activity_batches
        # included. A row it left out (media repair, first snapshot) keeps its
        # own older cursor so its activity is still requested later.
        covered = _activity_read_covers(candidate)
        try:
            snapshot = client.get_ad_snapshot(meta_ad_id)
            entity, _, _ = apply_meta_snapshot(
                ad_id,
                snapshot,
                actor_id=None,
                actor_name="Meta automatic sync",
                expected_last_modified=version,
                operation_id=None,
                action="automatic_sync",
                meta_activities=activities_by_account.get(account_id, []) if covered else [],
                activity_cursor_at=activity_cursors.get(account_id) if covered else None,
            )
            updated.append(entity)
        except HTTPException as error:
            if error.status_code == 423:
                _defer_meta_sync_quietly(ad_id, version, days=30)
            elif error.status_code == 409:
                # Two live rows share one Meta ad: park this one with a clear
                # reason instead of retrying it (and its twin) first every pass.
                # Any other 409 (the ad or its page changed mid-write) is a race,
                # not a duplicate: say so and retry soon, never "unlink one".
                duplicate = isinstance(error, MetaDuplicateLinkError)
                failed = _record_meta_sync_failure_or_park(
                    ad_id,
                    MetaAdsError("duplicate_link", "Another ad is already linked to this Meta ad. Unlink one of them.", retryable=False)
                    if duplicate else
                    MetaAdsError("temporary", "Meta synchronization was interrupted by another change. Albayan will retry.", retryable=True),
                    version,
                )
                if failed:
                    updated.append(failed)
            continue
        except MetaAdsError as error:
            if error.code == "rate_limited":
                break
            failed = _record_meta_sync_failure_or_park(ad_id, error, version)
            if failed:
                updated.append(failed)
            if _system_token_refused(error):
                break  # R2: every ad would be refused the same way; one call a pass is enough
        except Exception:
            # Never leak third-party exception text into logs or ad data.
            failed = _record_meta_sync_failure_or_park(
                ad_id,
                MetaAdsError("unexpected", "Meta synchronization failed. Albayan will retry.", retryable=True),
                version,
            )
            if failed:
                updated.append(failed)
    return updated


def _record_meta_sync_failure_or_park(ad_id: str, error: MetaAdsError, version: int) -> dict[str, Any] | None:
    """Recording a failure is itself a write; on a closed month it raised 423
    out of the loop and aborted the rest of the batch.

    404 is the same trap: staff can delete the ad after _due_meta_ads picked
    it, typically while its Meta read is still in flight. There is nothing
    left to record on, so skip it like the success path skips a vanished ad,
    instead of leaving the rest of the batch untried."""
    try:
        return record_meta_sync_failure(ad_id, error, expected_last_modified=version)
    except HTTPException as write_error:
        if write_error.status_code == 423:
            _defer_meta_sync_quietly(ad_id, version, days=30)
            return None
        if write_error.status_code in (404, 409):
            return None
        raise


def _is_placeholder_page_name(name: Any, meta_page_id: str) -> bool:
    """Mirror the client's placeholder detector (src/15d-meta-ads.js):
    an empty name, the bare numeric id, or any 'Facebook Page …' variant is
    not a real page name."""
    text_value = _clean_text(name, 240)
    if not text_value:
        return True
    canonical = _canonical_page_name(text_value)
    return canonical in {
        _canonical_page_name(meta_page_id),
        _canonical_page_name("Facebook Page"),
        _canonical_page_name(f"Facebook Page {meta_page_id}"),
        _canonical_page_name(f"Page {meta_page_id}"),
    }


# Pages Meta would not name (deleted at Facebook, permission denied, network
# failure): remember the failed attempt so the periodic pass stops re-spending
# the same Graph requests on them every 10 minutes forever. One hour balances
# throttle budget against the common "brand-new ad still in review" case,
# where Meta reveals the name shortly after approving the ad. Monotonic
# deadlines; local sources are still consulted every pass, so a name learned
# any other way heals the page immediately.
_PAGE_NAME_FAILURE_COOLDOWN_SECONDS = 3600
_PAGE_NAME_FAILURE_MAX_ENTRIES = 2_000
_PAGE_NAME_FAILURE_UNTIL: dict[str, float] = {}
_PAGE_NAME_FAILURE_LOCK = threading.Lock()


def _prune_page_name_failures_locked(now_monotonic: float) -> None:
    expired = [
        page_id
        for page_id, deadline in _PAGE_NAME_FAILURE_UNTIL.items()
        if deadline <= now_monotonic
    ]
    for page_id in expired:
        _PAGE_NAME_FAILURE_UNTIL.pop(page_id, None)
    overflow = len(_PAGE_NAME_FAILURE_UNTIL) - _PAGE_NAME_FAILURE_MAX_ENTRIES
    if overflow > 0:
        for page_id, _deadline in sorted(
            _PAGE_NAME_FAILURE_UNTIL.items(), key=lambda item: item[1]
        )[:overflow]:
            _PAGE_NAME_FAILURE_UNTIL.pop(page_id, None)


def _page_name_failure_active(page_id: str, now_monotonic: float | None = None) -> bool:
    now_value = time.monotonic() if now_monotonic is None else now_monotonic
    with _PAGE_NAME_FAILURE_LOCK:
        deadline = _PAGE_NAME_FAILURE_UNTIL.get(page_id, 0.0)
        if deadline <= now_value:
            _PAGE_NAME_FAILURE_UNTIL.pop(page_id, None)
            return False
        return True


def _remember_page_name_failure(page_id: str, now_monotonic: float | None = None) -> None:
    now_value = time.monotonic() if now_monotonic is None else now_monotonic
    with _PAGE_NAME_FAILURE_LOCK:
        _prune_page_name_failures_locked(now_value)
        if (
            page_id not in _PAGE_NAME_FAILURE_UNTIL
            and len(_PAGE_NAME_FAILURE_UNTIL) >= _PAGE_NAME_FAILURE_MAX_ENTRIES
        ):
            oldest_page_id = min(
                _PAGE_NAME_FAILURE_UNTIL,
                key=_PAGE_NAME_FAILURE_UNTIL.__getitem__,
            )
            _PAGE_NAME_FAILURE_UNTIL.pop(oldest_page_id, None)
        _PAGE_NAME_FAILURE_UNTIL[page_id] = (
            now_value + _PAGE_NAME_FAILURE_COOLDOWN_SECONDS
        )


def _forget_page_name_failure(page_id: str) -> None:
    with _PAGE_NAME_FAILURE_LOCK:
        _PAGE_NAME_FAILURE_UNTIL.pop(page_id, None)


# --- Archiving Facebook images so they outlive the link -------------------
# metaThumbnailUrl / metaPagePictureUrl are SIGNED fbcdn links. Facebook
# expires them on its own schedule, so an ad's picture goes blank even while
# everything is healthy, and permanently once the token is gone. These helpers
# fetch the bytes once and keep them in our own row, exactly like adPhotos.
# The URL stays beside the copy as a fallback and as the change-detector.
_META_MEDIA_MAX_BYTES = 600 * 1024  # a 1280px JPEG lands far below this
_META_MEDIA_ALLOWED_TYPES = {"image/jpeg", "image/png", "image/webp", "image/gif"}
_META_MEDIA_CDN_ROOTS = ("fbcdn.net", "fbsbx.com", "cdninstagram.com")
_META_MEDIA_REQUEST_SECONDS = 15.0
_META_MEDIA_BATCH_SECONDS = 30.0
_META_MEDIA_FAILURES: dict[str, tuple[int, float]] = {}
# Rows whose copy could be downloaded but never saved: an ad in a CLOSED
# accounting month, which the write path refuses (423). Nothing ever bumps
# such a row's last_modified, so it stays first in the oldest-first scan; it
# used to be downloaded again on every pass, and twenty of them took every
# target slot so no other picture was archived. Keyed by the row, not the
# URL, so an open ad sharing the same signed link is not held back. Values
# are the monotonic time the row may be looked at again, so a month that is
# unlocked becomes archivable within one park period. Capped like the
# failure map.
_META_MEDIA_PARKED: dict[tuple[str, str], float] = {}
_META_MEDIA_PARK_SECONDS = 3600.0


def _meta_media_destination(url: str) -> tuple[str, str] | None:
    """Resolve only known Meta CDNs and pin the connection to a public IP.

    Browser fallback URLs have a looser policy; do not reuse that policy for
    server egress. Validate every DNS answer and connect to the checked address
    itself, so a second DNS lookup cannot redirect the socket into our network.
    """
    clean = _clean_https_url(url)
    if not clean:
        return None
    try:
        parsed = urlsplit(clean)
        host = str(parsed.hostname or "").lower()
        if parsed.port not in (None, 443):
            return None
        if not any(host == root or host.endswith("." + root) for root in _META_MEDIA_CDN_ROOTS):
            return None
        addresses = socket.getaddrinfo(host, 443, type=socket.SOCK_STREAM)
        if not addresses:
            return None
        checked = []
        for _family, _kind, _protocol, _canon, address in addresses:
            ip = ipaddress.ip_address(address[0])
            if not ip.is_global:
                return None
            checked.append(str(ip))
        # Some hosts publish AAAA records although the deployment has no IPv6
        # route. Prefer a checked IPv4 answer; IPv6-only CDNs still work.
        checked.sort(key=lambda address: ipaddress.ip_address(address).version)
        # Keep the signed path/query unchanged and the original hostname for
        # certificate validation, SNI, and HTTP virtual-host selection.
        return str(httpx.URL(clean).copy_with(host=checked[0])), host
    except (ValueError, OSError, httpx.InvalidURL):
        return None


def _archive_meta_image(url: str) -> str:
    """Download one fbcdn image and return it as a data URL ('' on any doubt).

    No access token is sent: these URLs are pre-signed and public. Anything
    unexpected — wrong content type, oversized, redirect, network error —
    returns '' so the caller simply keeps the link it already had.
    """
    deadline = time.monotonic() + _META_MEDIA_REQUEST_SECONDS
    try:
        destination = _meta_media_destination(url)
        if not destination or time.monotonic() >= deadline:
            return ""
        pinned_url, hostname = destination
        with httpx.Client(timeout=5.0, follow_redirects=False, trust_env=False) as client:
            with client.stream(
                "GET", pinned_url,
                headers={"Host": hostname, "Accept-Encoding": "identity"},
                extensions={"sni_hostname": hostname},
            ) as response:
                if int(response.status_code or 0) != 200:
                    return ""
                content_type = str(response.headers.get("content-type") or "").split(";")[0].strip().lower()
                if content_type not in _META_MEDIA_ALLOWED_TYPES:
                    return ""
                # CDN images are already compressed. Reject transport encoding
                # to avoid decompression bombs and enforce the cap on raw bytes.
                if response.headers.get("content-encoding", "identity").lower() != "identity":
                    return ""
                declared = int(response.headers.get("content-length") or "0")
                if declared > _META_MEDIA_MAX_BYTES:
                    return ""
                payload = bytearray()
                for chunk in response.iter_bytes():
                    if time.monotonic() >= deadline or len(payload) + len(chunk) > _META_MEDIA_MAX_BYTES:
                        return ""
                    payload.extend(chunk)
                if not payload:
                    return ""
        return f"data:{content_type};base64," + base64.b64encode(payload).decode("ascii")
    except Exception:
        return ""


def archive_meta_media(limit: int = 20, *, stop_event: threading.Event | None = None) -> int:
    """Run at most one bounded media batch per process, never on the sync lane."""
    if not _META_MEDIA_ARCHIVE_LOCK.acquire(blocking=False):
        return 0
    try:
        return _archive_meta_media_batch(min(max(int(limit), 0), 20), stop_event=stop_event)
    finally:
        _META_MEDIA_ARCHIVE_LOCK.release()


def _archive_meta_media_batch(limit: int, *, stop_event: threading.Event | None = None) -> int:
    """Store our own copy of ad creatives and page avatars, a few per pass.

    Deliberately a separate slow lane rather than part of the sync: a download
    failure must never make a sync look broken, and the work is spread out so
    a first run over hundreds of ads cannot stall the worker. Each row is
    re-archived only when its fbcdn URL changes or the saved bytes are missing.
    Older builds marked failed downloads as archived; checking both the URL
    and the actual copy lets those records heal without recreating the ad.
    An ad of a closed accounting month is parked, not downloaded: its copy
    could never be saved (see _META_MEDIA_PARKED).
    """
    if limit <= 0:
        return 0
    deadline = time.monotonic() + _META_MEDIA_BATCH_SECONDS
    # Look past temporarily failed URLs and parked rows so they do not starve
    # later rows. Both maps are capped, so memory and each database candidate
    # scan remain bounded.
    scan_limit = limit + min(len(_META_MEDIA_FAILURES), 200) + len(_META_MEDIA_PARKED)

    def attemptable(url: str) -> bool:
        state = _META_MEDIA_FAILURES.get(hashlib.sha256(url.encode()).hexdigest())
        return not state or state[1] <= time.monotonic()

    def parked(entity_type: str, entity_id: str) -> bool:
        return _META_MEDIA_PARKED.get((entity_type, entity_id), 0.0) > time.monotonic()

    def park(entity_type: str, entity_id: str) -> None:
        key = (entity_type, entity_id)
        _META_MEDIA_PARKED.pop(key, None)
        if len(_META_MEDIA_PARKED) >= 1000:
            _META_MEDIA_PARKED.pop(next(iter(_META_MEDIA_PARKED)))
        _META_MEDIA_PARKED[key] = time.monotonic() + _META_MEDIA_PARK_SECONDS

    stored = 0
    newly_parked = 0
    targets: list[tuple[str, str, str, str, str]] = []  # (type, id, url, data_key, from_key)
    with db_conn() as conn:
        # parsed=True: every 60 s over every ad, so each row's JSON is parsed
        # once per scan, not once per field read.
        ad_id_expr = _json_text_sql("metaAdId", parsed=True)
        ad_url_expr = _json_text_sql("metaThumbnailUrl", parsed=True)
        ad_from_expr = _json_text_sql("metaThumbnailArchivedFrom", parsed=True)
        ad_data_expr = _json_text_sql("metaThumbnailData", parsed=True)
        ad_rows = _scalar_entity_rows(
            conn,
            "ads",
            (("metaThumbnailUrl", "media_url"), ("startDate", "start_date")),
            where_sql=(
                f"COALESCE({ad_id_expr}, '')<>'' "
                f"AND LOWER(COALESCE({ad_url_expr}, '')) LIKE 'https://%' "
                f"AND (COALESCE({ad_from_expr}, '')<>COALESCE({ad_url_expr}, '') "
                f"OR TRIM(COALESCE({ad_data_expr}, ''))='')"
            ),
            order_by_sql="last_modified ASC",
            limit=scan_limit,
            parsed_once=True,
        )
        for row in ad_rows:
            url = _clean_https_url(row.get("media_url"))
            entity_id = str(row["id"])
            if not url or not attemptable(url) or parked("ads", entity_id):
                continue
            # Ask about the accounting month BEFORE fetching any bytes: a copy
            # for a closed month can never be saved. startDate is the first
            # key operations._record_date dates an ad by, so "closed" here is
            # exactly what the write would answer. A row dated only by a later
            # key reads as open here and is parked when its write is refused.
            try:
                closed = financial_period_is_closed("ads", {"startDate": row.get("start_date")}, conn=conn)
            except HTTPException:
                continue  # that month is being closed or unlocked right now
            if closed:
                park("ads", entity_id)
                newly_parked += 1
                continue
            _META_MEDIA_PARKED.pop(("ads", entity_id), None)  # a park whose month was unlocked
            targets.append(("ads", entity_id, url, "metaThumbnailData", "metaThumbnailArchivedFrom"))
            if len(targets) >= limit:
                break
        remaining = max(0, limit - len(targets))
        if remaining:
            page_id_expr = _json_text_sql("metaPageId", parsed=True)
            page_url_expr = _json_text_sql("metaPagePictureUrl", parsed=True)
            page_from_expr = _json_text_sql("metaPagePictureArchivedFrom", parsed=True)
            page_data_expr = _json_text_sql("metaPagePictureData", parsed=True)
            page_rows = _scalar_entity_rows(
                conn,
                "pages",
                (("metaPagePictureUrl", "media_url"),),
                where_sql=(
                    f"COALESCE({page_id_expr}, '')<>'' "
                    f"AND LOWER(COALESCE({page_url_expr}, '')) LIKE 'https://%' "
                    f"AND (COALESCE({page_from_expr}, '')<>COALESCE({page_url_expr}, '') "
                    f"OR TRIM(COALESCE({page_data_expr}, ''))='')"
                ),
                order_by_sql="last_modified ASC",
                limit=remaining + min(len(_META_MEDIA_FAILURES), 200),
                parsed_once=True,
            )
            for row in page_rows:
                url = _clean_https_url(row.get("media_url"))
                if url and attemptable(url):
                    targets.append(("pages", str(row["id"]), url, "metaPagePictureData", "metaPagePictureArchivedFrom"))
                    if len(targets) >= limit:
                        break

    skipped = 0
    for entity_type, entity_id, url, data_key, from_key in targets:
        if time.monotonic() >= deadline or (stop_event and stop_event.is_set()):
            break
        if not attemptable(url):
            continue
        failure_key = hashlib.sha256(url.encode()).hexdigest()
        encoded = _archive_meta_image(url)
        if not encoded:
            attempts = min(_META_MEDIA_FAILURES.get(failure_key, (0, 0))[0] + 1, 7)
            if len(_META_MEDIA_FAILURES) >= 1000 and failure_key not in _META_MEDIA_FAILURES:
                _META_MEDIA_FAILURES.pop(next(iter(_META_MEDIA_FAILURES)))
            _META_MEDIA_FAILURES[failure_key] = (attempts, time.monotonic() + min(60 * 2 ** (attempts - 1), 3600))
            continue
        _META_MEDIA_FAILURES.pop(failure_key, None)
        try:
            _store_archived_image(entity_type, entity_id, url, data_key, from_key, encoded)
            if encoded:
                stored += 1
        except HTTPException as error:
            # A 423 means the ad's month is CLOSED: it was closed while the
            # image downloaded, or the row is dated by a key the scan does not
            # read. Retrying next pass cannot help, so park it exactly as the
            # scan would have. A lost optimistic-lock race against a
            # concurrent sync (409) is normal and retries next pass.
            if error.status_code == 423:
                park(entity_type, entity_id)
                newly_parked += 1
            else:
                skipped += 1
        except Exception:
            # One row must never kill the pass: letting any error abort the
            # loop meant nothing behind that row was ever archived.
            skipped += 1
    if newly_parked:
        print(
            f"[albayan] Meta media archive parked {newly_parked} ad(s) of closed accounting months; "
            "they are checked again in an hour."
        )
    if skipped:
        print(f"[albayan] Meta media archive skipped {skipped} row(s); they retry next pass.")
    return stored


def _store_archived_image(
    entity_type: str, entity_id: str, url: str, data_key: str, from_key: str, encoded: str
) -> None:
    """Write one archived image. Raises on a closed period (423, the caller
    parks the row) or a lock race (409, the caller retries next pass)."""
    with db_conn() as conn:
        row = conn.execute(
            text(
                "SELECT type,id,data_json,deleted,created_at,created_by,last_modified "
                "FROM entities WHERE type=:t AND id=:i AND deleted=false LIMIT 1"
            ),
            {"t": entity_type, "i": entity_id},
        ).mappings().first()
        if not row:
            return
        data = json_loads(row.get("data_json") or "{}") or {}
        if not isinstance(data, dict):
            return
        # A sync may change the URL while the HTTP request is in flight. Never
        # attach the old creative to a row that now refers to another image.
        url_key = "metaThumbnailUrl" if entity_type == "ads" else "metaPagePictureUrl"
        if data.get(url_key) != url or not encoded:
            return
        if data.get(from_key) == url and str(data.get(data_key) or "").strip():
            # Another worker may already have repaired this same old row while
            # our request was running. Keep its copy and avoid a version bump.
            return
        data[from_key] = url
        if encoded:
            data[data_key] = encoded
        _write_entity_data(conn, row, data)


def backfill_placeholder_page_names(direct_lookup_limit: int = 25) -> int:
    """Keep boot, manual, and periodic name passes from overlapping."""
    if not _META_PAGE_NAME_BACKFILL_LOCK.acquire(blocking=False):
        return 0
    try:
        return _backfill_placeholder_page_names(direct_lookup_limit)
    finally:
        _META_PAGE_NAME_BACKFILL_LOCK.release()


def _backfill_placeholder_page_names(direct_lookup_limit: int = 25) -> int:
    """Give placeholder-named Meta import pages their real Facebook name.

    Ads Manager shows the page name in several places; this pass tries every
    source the read-only token can reach, cheapest first:
      1. a name already stored locally (another page row, or any synced ad's
         metaPageName, for the same Meta page id),
      2. the partner-stats job's learned name cache,
      3. the ad account's promoted-pages directory,
      4. a bounded direct GET /{page-id}?fields=id,name,category,
      5. the page header rendered inside one of its ads' official previews
         (works even while the ad is still in review).
    Every write goes through _ensure_import_page, so the naming guards keep
    applying: manual renames survive, no-op writes are skipped, and a real
    name landing next to a same-named manual page surfaces in the existing
    Duplicate-pages dialog instead of merging. Returns pages renamed.
    """
    placeholder_ids: list[str] = []
    local_names: dict[str, tuple[str, str]] = {}
    ad_meta_ids: dict[str, str] = {}
    with db_conn() as conn:
        page_rows = _scalar_entity_rows(
            conn,
            "pages",
            (
                ("metaPageId", "meta_page_id"),
                ("name", "page_name"),
                ("metaPageName", "meta_page_name"),
                ("category", "page_category"),
                ("metaPageCategory", "meta_page_category"),
            ),
        )
        for row in page_rows:
            meta_id = _clean_text(row.get("meta_page_id"), 40)
            if not _META_ID_RE.fullmatch(meta_id):
                continue
            name = _clean_text(row.get("page_name"), 240)
            meta_name = _clean_text(row.get("meta_page_name"), 240)
            if not _is_placeholder_page_name(name, meta_id):
                local_names.setdefault(meta_id, (name, _clean_text(row.get("page_category"), 160)))
            elif meta_name and not _is_placeholder_page_name(meta_name, meta_id):
                local_names.setdefault(
                    meta_id, (meta_name, _clean_text(row.get("meta_page_category"), 160))
                )
            if _is_placeholder_page_name(name, meta_id):
                placeholder_ids.append(meta_id)
        if placeholder_ids:
            wanted = set(placeholder_ids)
            ad_rows = _scalar_entity_rows(
                conn,
                "ads",
                (
                    ("metaPageId", "meta_page_id"),
                    ("metaAdId", "meta_ad_id"),
                    ("metaPageName", "meta_page_name"),
                    ("metaPageCategory", "meta_page_category"),
                ),
            )
            for row in ad_rows:
                meta_id = _clean_text(row.get("meta_page_id"), 40)
                if meta_id not in wanted:
                    continue
                ad_ref = _clean_text(row.get("meta_ad_id"), 40)
                if _META_ID_RE.fullmatch(ad_ref):
                    ad_meta_ids.setdefault(meta_id, ad_ref)
                if meta_id in local_names:
                    continue
                meta_name = _clean_text(row.get("meta_page_name"), 240)
                if meta_name and not _is_placeholder_page_name(meta_name, meta_id):
                    local_names[meta_id] = (
                        meta_name,
                        _clean_text(row.get("meta_page_category"), 160),
                    )
    if not placeholder_ids:
        return 0

    pending = list(dict.fromkeys(placeholder_ids))
    resolved: dict[str, tuple[str, str]] = {
        mid: local_names[mid] for mid in pending if mid in local_names
    }

    missing = [mid for mid in pending if mid not in resolved]
    if missing:
        cached_names = _load_partner_state().get("pageNames")
        if isinstance(cached_names, dict):
            for mid in missing:
                name = _clean_text(cached_names.get(mid), 240)
                if name and not _is_placeholder_page_name(name, mid):
                    resolved[mid] = (name, "")
            missing = [mid for mid in pending if mid not in resolved]

    # Only spend remote requests on pages that did not ALREADY fail recently:
    # a page Meta will never let this token read must not drain the shared
    # throttle budget on every periodic pass.
    now_monotonic = time.monotonic()
    attemptable = [
        mid for mid in missing if not _page_name_failure_active(mid, now_monotonic)
    ]
    if attemptable:
        config = load_meta_ads_config()
        client = None
        if config.configured and not _meta_remote_backoff_remaining():
            try:
                client = get_meta_ads_client()
            except Exception:
                client = None
        if client is not None:
            direct_lookups = 0
            for mid in attemptable:
                identity: dict[str, Any] = {}
                budget_blocked = False
                if hasattr(client, "_get_account_page_identity"):
                    for account_id in config.allowed_account_ids:
                        try:
                            found = client._get_account_page_identity(account_id, mid)
                        except MetaAdsError:
                            continue
                        if isinstance(found, dict) and found.get("name"):
                            identity = found
                            break
                if not identity.get("name") and hasattr(client, "_get"):
                    if direct_lookups < direct_lookup_limit:
                        direct_lookups += 1
                        try:
                            identity = client._get(mid, {"fields": "id,name,category"}) or {}
                        except MetaAdsError:
                            identity = {}
                    else:
                        budget_blocked = True
                if (
                    not identity.get("name")
                    and ad_meta_ids.get(mid)
                    and hasattr(client, "get_ad_preview_page_name")
                ):
                    # Of-last-resort: the rendered ad preview shows the page
                    # header even while Meta denies every direct name route
                    # (the brand-new client page whose ad is still in review).
                    if direct_lookups < direct_lookup_limit:
                        direct_lookups += 1
                        try:
                            preview_name = client.get_ad_preview_page_name(
                                ad_meta_ids[mid], mid
                            )
                        except MetaAdsError:
                            preview_name = ""
                        if preview_name:
                            identity = {"name": preview_name}
                    else:
                        budget_blocked = True
                name = _clean_text(identity.get("name"), 240)
                if name and not _is_placeholder_page_name(name, mid):
                    resolved[mid] = (name, _clean_text(identity.get("category"), 160))
                elif not budget_blocked:
                    # Only a page whose sources were genuinely tried earns a
                    # cooldown — running out of per-pass budget must not
                    # silence untried pages for an hour.
                    _remember_page_name_failure(mid, now_monotonic)

    if not resolved:
        return 0
    renamed = 0
    with _META_WRITE_LOCK:
        for mid, (name, category) in resolved.items():
            try:
                with db_conn() as conn:
                    _, local_name, _created = _ensure_import_page(
                        conn,
                        {"metaPageId": mid, "metaPageName": name, "metaPageCategory": category},
                    )
            except Exception as e:
                # One conflicting row must not abort the rest of the batch
                # (each page gets its own transaction for the same reason).
                print(f"[albayan] page-name write skipped for {mid}: {type(e).__name__}")
                continue
            _forget_page_name_failure(mid)
            if local_name == name:
                renamed += 1
    if renamed:
        print(f"[albayan] Resolved real names for {renamed} Meta page(s)")
    return renamed


_WORKER_STOP = threading.Event()
_STOP_JOINED = False  # the stop function ran once since the last start
_WORKER_THREAD: threading.Thread | None = None
_MEDIA_WORKER_THREAD: threading.Thread | None = None
_WORKER_CONTROL_LOCK = threading.Lock()
_WORKER_STARTED_AT = ""
_MEDIA_WORKER_STATE: dict[str, Any] = {"lastSuccessAt": "", "lastErrorAt": "", "archivedLastPass": 0}


def _worker_loop(stop_event: threading.Event | None = None, startup_cutoff: str | None = None) -> None:
    stop = stop_event if stop_event is not None else _WORKER_STOP
    # Give startup/migrations time to settle before the first external call.
    if stop.wait(5):
        return
    last_discovery_monotonic = 0.0
    last_sync_monotonic = 0.0
    while not stop.is_set():
        try:
            flush_webhook_counts()  # P0-13: counts reach the database even when deliveries stop
            config = load_meta_ads_config()
            if _server_token_matches(config):
                _refresh_meta_provider_state()
            remote_pause = _meta_remote_backoff_remaining()
            if remote_pause:
                stop.wait(min(max(remote_pause, 2), 60))
                continue
            try:
                # A few small reads first, so the funds are fresh even when the
                # ad sync keeps Meta near its limit.
                _maybe_refresh_meta_funds()
            except Exception:
                print("[albayan] Meta ad-account funds read failed; it will retry.")
            current = time.monotonic()
            discovery_ran = False
            if config.auto_import and (
                not last_discovery_monotonic
                or current - last_discovery_monotonic
                >= config.discovery_interval_seconds
            ):
                # Stamp first: a discovery that fails (expired token, outage)
                # must wait for the configured interval like a successful one,
                # not retry every two seconds while the spend sync starves.
                last_discovery_monotonic = current
                discovery_ran = True
                discover_meta_ads(startup_cutoff=startup_cutoff if startup_cutoff is not None else _WORKER_STARTED_AT)
            if not discovery_ran and (
                not last_sync_monotonic
                or current - last_sync_monotonic
                >= config.worker_sync_interval_seconds
            ):
                last_sync_monotonic = current  # stamp first: a persistent failure waits the interval instead of retrying every 2 s
                sync_due_meta_ads()
        except Exception:
            print("[albayan] Meta Ads background pass failed; it will retry.")
        stop.wait(2)


def _media_worker_loop(stop: threading.Event) -> None:
    """One slow, bounded lane; never queues work on the discovery thread."""
    if stop.wait(5):
        return
    # main.py already starts a boot name pass. Avoid duplicating that work;
    # the shared name lock also protects manual/periodic overlaps.
    last_page_names = time.monotonic()
    while not stop.is_set():
        try:
            archived = archive_meta_media(limit=20, stop_event=stop)
            _MEDIA_WORKER_STATE.update(lastSuccessAt=_iso_now(), archivedLastPass=archived)
        except Exception:
            _MEDIA_WORKER_STATE["lastErrorAt"] = _iso_now()
            print("[albayan] Meta media archive pass failed; it will retry.")
        if stop.is_set():
            return
        if time.monotonic() - last_page_names >= 600 and not _meta_remote_backoff_remaining():
            try:
                # Optional name lookups have a deliberately smaller remote
                # budget than boot/manual repair so discovery gets priority.
                backfill_placeholder_page_names(direct_lookup_limit=5)
            except Exception:
                print("[albayan] Meta page-name pass failed; it will retry.")
            last_page_names = time.monotonic()
        stop.wait(60)


def start_meta_ads_worker() -> None:
    global _STOP_JOINED
    _STOP_JOINED = False
    global _WORKER_THREAD, _MEDIA_WORKER_THREAD, _WORKER_STARTED_AT, _WORKER_STOP
    config = load_meta_ads_config()
    if not config.configured or not config.background_sync:
        return
    if _server_token_matches(config):
        _refresh_meta_provider_state(force=True)
    with _WORKER_CONTROL_LOCK:
        # Keep references to any thread that is still draining after shutdown.
        # Never clear its stop event or create overlapping worker generations.
        if any(thread and thread.is_alive() for thread in (_WORKER_THREAD, _MEDIA_WORKER_THREAD)):
            return
        _WORKER_STOP = threading.Event()
        _WORKER_STARTED_AT = _iso_now()
        _WORKER_THREAD = threading.Thread(
            target=_worker_loop,
            args=(_WORKER_STOP, _WORKER_STARTED_AT),
            name="albayan-meta-ads-sync",
            daemon=True,
        )
        _MEDIA_WORKER_THREAD = threading.Thread(
            target=_media_worker_loop,
            args=(_WORKER_STOP,),
            name="albayan-meta-media",
            daemon=True,
        )
        _WORKER_THREAD.start()
        _MEDIA_WORKER_THREAD.start()
    print("[albayan] Meta Ads read-only synchronization and safe draft import enabled.")


def stop_meta_ads_worker() -> None:
    global _WORKER_THREAD, _MEDIA_WORKER_THREAD, _STOP_JOINED
    with _WORKER_CONTROL_LOCK:
        threads = (_WORKER_THREAD, _MEDIA_WORKER_THREAD)
        if _STOP_JOINED:
            return  # already stopped once; the shutdown budget is paid a single time
        _WORKER_STOP.set()
    deadline = time.monotonic() + 1  # the shutdown budget is shared with the other workers
    for thread in threads:
        if thread and thread.is_alive() and thread is not threading.current_thread():
            thread.join(timeout=max(0, deadline - time.monotonic()))
    with _WORKER_CONTROL_LOCK:
        _STOP_JOINED = True
        if _WORKER_THREAD is threads[0] and not (threads[0] and threads[0].is_alive()):
            _WORKER_THREAD = None  # a live thread stays known so a restart cannot overlap it
        if _MEDIA_WORKER_THREAD is threads[1] and not (threads[1] and threads[1].is_alive()):
            _MEDIA_WORKER_THREAD = None


class MetaAdLinkRequest(BaseModel):
    metaAdId: str = Field(min_length=1, max_length=40, pattern=r"^[0-9]+$")
    expectedLastModified: int = Field(ge=0)
    operationId: str = Field(min_length=8, max_length=120)


class MetaAdMutationRequest(BaseModel):
    expectedLastModified: int = Field(ge=0)
    operationId: str = Field(min_length=8, max_length=120)


class MetaSyncDueRequest(BaseModel):
    # A detail snapshot may fan out to several Meta reads. Keep a manual click
    # paced too, otherwise it can undo the worker's protection and trigger the
    # same account-wide limit the user was trying to recover from.
    limit: int = Field(default=4, ge=1, le=20)


class MetaAutoImportRequest(BaseModel):
    includeExisting: bool = False


def _rate_limit_or_429(key: str, max_attempts: int, window_ms: int) -> None:
    allowed, _, retry_after = check_rate_limit(key, max_attempts, window_ms)
    if not allowed:
        raise HTTPException(
            status_code=429,
            detail="Too many Meta synchronization requests",
            headers={"Retry-After": str(max(1, math.ceil(retry_after / 1000)))},
        )


def create_meta_ads_router(
    *,
    current_user_dependency: Callable[..., dict[str, Any]],
    require_same_origin: Callable[[Request], None],
) -> APIRouter:
    router = APIRouter(prefix="/api/meta-ads", tags=["meta-ads"])

    def require_meta_admin(
        user: dict[str, Any] = Depends(current_user_dependency),
    ) -> dict[str, Any]:
        if str(user.get("role") or "").strip().lower() != "admin":
            raise HTTPException(status_code=403, detail="Admin only")
        return user

    def configured_client() -> MetaAdsClient:
        try:
            return get_meta_ads_client()
        except MetaAdsError as error:
            raise HTTPException(status_code=503, detail=error.public_message)

    # Connect with Facebook (/api/meta-ads/connection): mounted here so server/main.py stays unchanged.
    from .meta_connection_routes import create_connection_router

    router.include_router(
        create_connection_router(
            require_meta_admin=require_meta_admin,
            current_user_dependency=current_user_dependency,
            require_same_origin=require_same_origin,
        )
    )

    @router.on_event("startup")
    def _start_worker() -> None:
        start_meta_ads_worker()

    @router.on_event("shutdown")
    def _stop_worker() -> None:
        stop_meta_ads_worker()

    @router.get("/status")
    def meta_status(admin: dict[str, Any] = Depends(require_meta_admin)):
        config = load_meta_ads_config()
        provider_state = (
            _public_meta_provider_state(refresh=True)
            if config.configured and _server_token_matches(config)
            else _public_meta_provider_state()
        )
        return {
            "configured": config.configured,
            "tokenSource": meta_token_source(),
            "reconnectNeeded": meta_connection.reconnect_needed(),
            "readOnly": True,
            "graphApiVersion": config.graph_version,
            "allowedAccountCount": len(config.allowed_account_ids),
            "backgroundSync": config.background_sync and config.configured,
            "syncIntervalMinutes": config.sync_interval_minutes,
            "syncBatchSize": config.sync_batch_size,
            "workerSyncIntervalSeconds": config.worker_sync_interval_seconds,
            "autoImport": config.auto_import and config.configured,
            "discoveryIntervalSeconds": config.discovery_interval_seconds,
            "discoveryFastPages": config.discovery_fast_pages,
            "remoteBackoffSeconds": provider_state["retryAfterSeconds"],
            "providerState": provider_state,
            "mediaWorker": {
                **_MEDIA_WORKER_STATE,
                "running": bool(_MEDIA_WORKER_THREAD and _MEDIA_WORKER_THREAD.is_alive()),
                "retryingUrls": len(_META_MEDIA_FAILURES),
            },
            "webhookConfigured": bool(
                config.webhook_verify_token and config.app_secret
            ),
            "importState": _public_import_state(),
            "message": "Meta Ads read-only synchronization is ready" if config.configured else "Add the Meta server credentials in Jelastic to enable synchronization",
        }

    @router.get("/pages/{page_id}/name-probe")
    def meta_page_name_probe(
        page_id: str,
        request: Request,
        admin: dict[str, Any] = Depends(require_meta_admin),
    ):
        """Diagnose why a Meta page still has no real name: try every source
        the read-only token can reach and report each outcome (including
        Meta's error code per source). If ANY source yields a name, it is
        applied on the spot through the normal import guards. Admin-only,
        read-only toward Meta, never returns credentials.
        """
        # A cookie GET that reads Meta and writes pages: a cross-site link carries the
        # SameSite=Lax session. Only an address-bar visit (Sec-Fetch-Site "none") skips the check.
        if str(request.headers.get("sec-fetch-site") or "").lower() != "none":
            require_same_origin(request)
        _rate_limit_or_429(f"meta-name-probe:{admin.get('id')}", 10, 60_000)
        mid = _clean_text(page_id, 40)
        if not _META_ID_RE.fullmatch(mid):
            raise HTTPException(status_code=400, detail="Invalid Meta page id")
        sources: dict[str, Any] = {}
        report: dict[str, Any] = {"pageId": mid, "sources": sources}

        local_name = ""
        ad_ref = ""
        with db_conn() as conn:
            for entity_type in ("pages", "ads"):
                for row in _entity_rows(conn, entity_type):
                    data = json_loads(row.get("data_json") or "{}") or {}
                    if not isinstance(data, dict):
                        continue
                    if _clean_text(data.get("metaPageId"), 40) != mid:
                        continue
                    # metaPageName only: a page's own name can be a manual label, and
                    # applying it would write that label over its Facebook name.
                    candidate = _clean_text(data.get("metaPageName"), 240)
                    if candidate and not _is_placeholder_page_name(candidate, mid):
                        local_name = local_name or candidate
                    if entity_type == "ads":
                        candidate_ad = _clean_text(data.get("metaAdId"), 40)
                        if _META_ID_RE.fullmatch(candidate_ad):
                            ad_ref = ad_ref or candidate_ad
        sources["localRows"] = {"name": local_name or None}

        cached = _load_partner_state().get("pageNames")
        partner_name = _clean_text(cached.get(mid), 240) if isinstance(cached, dict) else ""
        if partner_name and _is_placeholder_page_name(partner_name, mid):
            partner_name = ""
        sources["partnerCache"] = {"name": partner_name or None}

        directory_name = ""
        direct_name = ""
        preview_name = ""
        config = load_meta_ads_config()
        if not config.configured:
            report["remote"] = "not_configured"
        elif _meta_remote_backoff_remaining():
            report["remote"] = (
                f"backoff:{math.ceil(_meta_remote_backoff_remaining())}s"
            )
        else:
            client = configured_client()
            directory: dict[str, Any] = {}
            for account_id in config.allowed_account_ids:
                try:
                    found = client._get_account_page_identity(account_id, mid)
                except MetaAdsError as error:
                    directory[account_id] = f"error:{error.provider_code or error.code}"
                    continue
                found_name = _clean_text(found.get("name"), 240)
                directory[account_id] = found_name or "not_listed"
                directory_name = directory_name or found_name
            sources["accountDirectory"] = directory

            try:
                direct = client._get(mid, {"fields": "id,name,category"}) or {}
                direct_name = _clean_text(direct.get("name"), 240)
                sources["directRead"] = {"name": direct_name or None}
            except MetaAdsError as error:
                sources["directRead"] = {"error": error.provider_code or error.code}

            if ad_ref:
                trace: list[str] = []
                preview_name = client.get_ad_preview_page_name(ad_ref, mid, trace)
                sources["adPreview"] = {
                    "adId": ad_ref,
                    "name": preview_name or None,
                    "trace": trace[:12],
                }
            else:
                sources["adPreview"] = {"error": "no_imported_ad_for_page"}

        report["cooldownActive"] = _page_name_failure_active(mid)
        applied = ""
        for candidate in (local_name, partner_name, directory_name, direct_name, preview_name):
            candidate = _clean_text(candidate, 240)
            if candidate and not _is_placeholder_page_name(candidate, mid):
                applied = candidate
                break
        if applied:
            with _META_WRITE_LOCK, db_conn() as conn:
                # A diagnostic heals a page the office has; it never creates one.
                page_row, _ = _entity_by_json_field(conn, "pages", "metaPageId", mid)
                stored_name = ""
                if page_row is not None:
                    _, stored_name, _created = _ensure_import_page(
                        conn, {"metaPageId": mid, "metaPageName": applied}
                    )
            if page_row is None:
                report["applied"] = False
                report["reason"] = "no_local_page"
            else:
                _forget_page_name_failure(mid)
                report["applied"] = stored_name == applied
                report["appliedName"] = applied
        else:
            report["applied"] = False
        return report

    @router.get("/pages/consistency-scan")
    def meta_pages_consistency_scan(
        admin: dict[str, Any] = Depends(require_meta_admin),
    ):
        """READ-ONLY: every way a local page's Facebook identity can disagree
        with the ads that carry it. Changes nothing; exists so a mislink is
        repaired from measured facts instead of a guess.

        Reports: (a) every live page stamped with a metaPageId, with its
        owners; (b) any Facebook id stamped onto MORE than one page (the
        by-id lookup used everywhere returns LIMIT 1, so a duplicate stamp is
        otherwise invisible); (c) every Meta-linked ad whose local page link
        contradicts its own Facebook page id, with the page that SHOULD hold
        it; (d) stamped pages with no owner.
        """
        # Full-table read; keep a tight browser tab from hammering it.
        _rate_limit_or_429(f"meta-scan:{admin.get('id')}", 30, 60_000)
        with db_conn() as conn:
            page_rows = _scalar_entity_rows(
                conn,
                "pages",
                (
                    ("name", "name"),
                    ("metaPageId", "meta_page_id"),
                    ("metaPageName", "meta_page_name"),
                    ("metaImportState", "meta_import_state"),
                    ("customerIds", "customer_ids_json"),
                ),
            )
            customer_names = {
                str(row["id"]): _clean_text(row["cname"], 240)
                for row in _scalar_entity_rows(
                    conn, "customers", (("name", "cname"),)
                )
            }
            ad_rows = _scalar_entity_rows(
                conn,
                "ads",
                (
                    ("recordType", "record_type"),
                    ("pageId", "page_id"),
                    ("pageName", "page_name"),
                    ("metaPageId", "meta_page_id"),
                    ("metaPageName", "meta_page_name"),
                    ("customerId", "customer_id"),
                    ("metaAdId", "meta_ad_id"),
                    ("metaImportCompletedByName", "completed_by"),
                ),
                where_sql=(
                    f"COALESCE({json_field_sql('metaPageId')},'')!='' "
                    f"OR COALESCE({json_field_sql('metaImportSource')},'')!=''"
                ),
            )

        def owner_names(customer_ids_json: Any) -> list[str]:
            try:
                parsed = json_loads(customer_ids_json or "[]")
            except Exception:
                parsed = None
            if not isinstance(parsed, list):
                return []
            return [
                customer_names.get(str(cid), f"unknown:{cid}")
                for cid in parsed
                if str(cid or "").strip()
            ]

        pages_by_id: dict[str, dict[str, Any]] = {}
        pages_by_meta_id: dict[str, list[dict[str, Any]]] = {}
        for row in page_rows:
            summary = {
                "pageId": str(row["id"]),
                "name": _clean_text(row["name"], 240),
                "metaPageId": _clean_text(row["meta_page_id"], 40),
                "metaPageName": _clean_text(row["meta_page_name"], 240),
                "metaImportState": _clean_text(row["meta_import_state"], 40),
                "owners": owner_names(row["customer_ids_json"]),
            }
            pages_by_id[summary["pageId"]] = summary
            if summary["metaPageId"]:
                pages_by_meta_id.setdefault(summary["metaPageId"], []).append(
                    summary
                )

        stamped_pages = [
            page
            for pages in pages_by_meta_id.values()
            for page in pages
        ]
        duplicate_stamps = {
            meta_id: pages
            for meta_id, pages in pages_by_meta_id.items()
            if len(pages) > 1
        }

        mismatched_ads: list[dict[str, Any]] = []
        for row in ad_rows:
            if _clean_text(row["record_type"], 40) == "receipt":
                continue
            ad_meta_page_id = _clean_text(row["meta_page_id"], 40)
            if not ad_meta_page_id:
                continue
            linked_page_id = _clean_text(row["page_id"], 80)
            linked = pages_by_id.get(linked_page_id)
            if not linked_page_id:
                problem = "no_local_page_linked"
            elif linked is None:
                problem = "linked_page_missing_or_deleted"
            elif linked["metaPageId"] == ad_meta_page_id:
                continue
            elif not linked["metaPageId"]:
                problem = "linked_page_carries_no_facebook_id"
            else:
                problem = "linked_page_is_a_different_facebook_page"
            mismatched_ads.append(
                {
                    "adId": str(row["id"]),
                    "problem": problem,
                    "customerName": customer_names.get(
                        _clean_text(row["customer_id"], 80), ""
                    ),
                    "completedBy": _clean_text(row["completed_by"], 120),
                    "adFacebookPageId": ad_meta_page_id,
                    "adFacebookPageName": _clean_text(row["meta_page_name"], 240),
                    "linkedLocalPage": (
                        {
                            "pageId": linked["pageId"],
                            "name": linked["name"],
                            "metaPageId": linked["metaPageId"],
                            "owners": linked["owners"],
                        }
                        if linked
                        else None
                    ),
                    "pagesActuallyStampedWithThisFacebookId": [
                        {
                            "pageId": page["pageId"],
                            "name": page["name"],
                            "owners": page["owners"],
                        }
                        for page in pages_by_meta_id.get(ad_meta_page_id, [])
                    ],
                }
            )

        return {
            "stampedPageCount": len(stamped_pages),
            "stampedPages": stamped_pages,
            "duplicateFacebookIdStamps": duplicate_stamps,
            "mismatchedAds": mismatched_ads,
            "mismatchedAdCount": len(mismatched_ads),
            "stampedPagesWithNoOwner": [
                page for page in stamped_pages if not page["owners"]
            ],
        }

    @router.get("/webhook")
    def verify_webhook(
        mode: str = Query(default="", alias="hub.mode"),
        verify_token: str = Query(default="", alias="hub.verify_token"),
        challenge: str = Query(default="", alias="hub.challenge"),
    ):
        config = load_meta_ads_config()
        if (
            mode != "subscribe"
            or not config.webhook_verify_token
            or not constant_time_equal(verify_token, config.webhook_verify_token)
        ):
            raise HTTPException(status_code=403, detail="Webhook verification failed")
        return Response(content=_clean_text(challenge, 500), media_type="text/plain")

    @router.post("/webhook")
    async def receive_webhook(request: Request, background_tasks: BackgroundTasks):
        config = load_meta_ads_config()
        if not config.app_secret:
            raise HTTPException(status_code=503, detail="Meta webhook signing is not configured")
        raw_body = await request.body()  # bounded to 1 MB by the body gate
        supplied = str(request.headers.get("X-Hub-Signature-256") or "")
        expected = "sha256=" + hmac.new(
            config.app_secret.encode("utf-8"), raw_body, hashlib.sha256
        ).hexdigest()
        if not constant_time_equal(supplied, expected):
            # Only INVALID deliveries count: Meta's real ones may all arrive from one address behind the proxy.
            from .auth_limits import _client_ip, _rate_subject
            from .rate_limiter import check_rate_limit
            _ok, _left, _retry_ms = check_rate_limit(f"meta-webhook-bad:{_rate_subject(_client_ip(request))}", max_attempts=60, window_ms=60 * 1000)
            if not _ok:
                raise HTTPException(status_code=429, detail="Too many invalid webhook deliveries", headers={"Retry-After": str(max(1, int((_retry_ms or 0) / 1000)))})
            raise HTTPException(status_code=403, detail="Invalid Meta webhook signature")
        try:
            payload = json.loads(raw_body.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError):
            raise HTTPException(status_code=400, detail="Invalid webhook payload")
        # P0-13: every signed delivery is counted BEFORE any filter below or in
        # Social Studio; counts only, stored at most once a minute after the reply.
        if count_webhook_delivery(payload):
            background_tasks.add_task(flush_webhook_counts, reserved=True)
        if isinstance(payload, dict) and payload.get("object") in ("page", "instagram"):
            # Page/Instagram comment events belong to Social Studio. Imported
            # lazily because social_studio imports this module. Queued for its own
            # comment thread (R2): a burst never fills the shared request threadpool.
            from .systems.ads_studio import social_studio

            background_tasks.add_task(social_studio.enqueue_meta_webhook, payload)
            # A comment says nothing about ad accounts: no discovery read.
            return {"received": True}
        account_ids: list[str] = []
        if isinstance(payload, dict) and payload.get("object") == "ad_account":
            for entry in payload.get("entry") or []:
                if not isinstance(entry, dict):
                    continue
                try:
                    account_id = _account_id(entry.get("id"))
                except MetaAdsError:
                    continue
                if account_id in config.allowed_account_ids and account_id not in account_ids:
                    account_ids.append(account_id)
        # Treat the webhook only as a signed wake-up signal. Albayan reads the
        # authoritative ad from Meta and never trusts webhook field values.
        background_tasks.add_task(
            _webhook_discovery,
            account_ids or list(config.allowed_account_ids),
            _WORKER_STARTED_AT or None,
        )
        return {"received": True}

    @router.get("/accounts")
    def meta_accounts(admin: dict[str, Any] = Depends(require_meta_admin)):
        _rate_limit_or_429(f"meta-accounts:{admin.get('id')}", 30, 60_000)
        try:
            return {"accounts": configured_client().list_accounts()}
        except MetaAdsError as error:
            raise HTTPException(status_code=502 if error.retryable else 400, detail=error.public_message)

    @router.get("/accounts/{account_id}/ads")
    def meta_account_ads(
        account_id: str,
        search: str = Query(default="", max_length=100),
        admin: dict[str, Any] = Depends(require_meta_admin),
    ):
        _rate_limit_or_429(f"meta-list:{admin.get('id')}", 30, 60_000)
        try:
            ads = configured_client().list_ads(account_id, search)
            # D26: studio ads show only in Albayan Studio. Hidden here so picking one cannot
            # spend paced Graph reads; the link route's refusal stays the authoritative guard.
            # Best effort: the slim fallback read carries no campaign names, so nothing is hidden then.
            return {"ads": [row for row in ads if not is_studio_campaign_name(row.get("campaignName"))]}
        except MetaAdsError as error:
            raise HTTPException(status_code=502 if error.retryable else 400, detail=error.public_message)

    def _partner_error(error: MetaAdsError) -> HTTPException:
        if error.code == "not_configured":
            return HTTPException(status_code=503, detail=error.public_message)
        return HTTPException(
            status_code=502 if error.retryable else 400,
            detail=error.public_message,
        )

    @router.get("/partner-pages")
    def partner_pages(admin: dict[str, Any] = Depends(require_meta_admin)):
        # Plain reads are served from the cached statistics — cheap, so they
        # get a generous bucket that opening the dialog can never exhaust.
        _rate_limit_or_429(f"meta-partner:{admin.get('id')}", 30, 60_000)
        try:
            return get_meta_partner_page_stats(refresh=False)
        except MetaAdsError as error:
            raise _partner_error(error)

    @router.post("/partner-pages/refresh")
    def partner_pages_refresh(
        request: Request,
        admin: dict[str, Any] = Depends(require_meta_admin),
    ):
        # A refresh performs one paged insights read per ad account plus a
        # bounded number of history lookups. It changes server state, so it is
        # a same-origin POST (a cross-site GET must never trigger Meta scans).
        require_same_origin(request)
        _rate_limit_or_429(f"meta-partner-refresh:{admin.get('id')}", 6, 60_000)
        try:
            return get_meta_partner_page_stats(refresh=True)
        except MetaAdsError as error:
            raise _partner_error(error)

    @router.get("/account-funds")
    def account_funds(admin: dict[str, Any] = Depends(require_meta_admin)):
        # Served from the short cache; a cold cache reads each allowed account once.
        _rate_limit_or_429(f"meta-funds:{admin.get('id')}", 30, 60_000)
        try:
            return get_meta_account_funds(refresh=False)
        except MetaAdsError as error:
            raise _partner_error(error)

    @router.post("/account-funds/refresh")
    def account_funds_refresh(
        request: Request,
        admin: dict[str, Any] = Depends(require_meta_admin),
    ):
        require_same_origin(request)
        _rate_limit_or_429(f"meta-funds-refresh:{admin.get('id')}", 6, 60_000)
        try:
            return get_meta_account_funds(refresh=True)
        except MetaAdsError as error:
            raise _partner_error(error)

    @router.get("/token-health")
    def token_health(
        request: Request,
        refresh: bool = Query(default=False),
        admin: dict[str, Any] = Depends(require_meta_admin),
    ):
        """P0-14 + P0-13: the system token's validity, expiry and permissions, and webhook counts.

        A plain read shows the stored reading; ?refresh=1 asks Meta again (same-origin,
        rate limited, audited; it skips check_token_now's 10-minute reuse, having its own
        limit). Never returns the token or the app secret.
        """
        from . import meta_token_health  # imports this module, so it is loaded on first use

        _rate_limit_or_429(f"meta-token-health:{admin.get('id')}", 30, 60_000)
        if refresh:
            require_same_origin(request)
            _rate_limit_or_429(f"meta-token-health-refresh:{admin.get('id')}", 3, 10 * 60_000)
            actor = str(admin.get("id") or "") or None
            try:
                result = meta_token_health.check_token_now(max_age_seconds=0)
            except MetaAdsError as error:
                _audit(actor, "meta_token_health_check", "token", "Meta token health check failed",
                       {"error": error.code, "providerCode": error.provider_code}, resource_type=_META_HEALTH_STATE_TYPE)
                raise HTTPException(status_code=502, detail=error.public_message)
            _audit(actor, "meta_token_health_check", "token", "Admin re-read the Meta token health",
                   {"configured": bool(result.get("configured")), "isValid": result.get("isValid") is True,
                    "missingScopeCount": len(result.get("missingScopes") or [])}, resource_type=_META_HEALTH_STATE_TYPE)
        return meta_token_health.token_health_report()

    @router.post("/ads/{ad_id}/link")
    def link_ad(
        ad_id: str,
        body: MetaAdLinkRequest,
        request: Request,
        admin: dict[str, Any] = Depends(require_meta_admin),
    ):
        require_same_origin(request)
        _rate_limit_or_429(f"meta-write:{admin.get('id')}", 60, 60_000)
        try:
            provider = configured_client()
            snapshot = provider.get_ad_snapshot(body.metaAdId)
            campaign_name = snapshot.get("metaCampaignName")
            if is_studio_campaign_name(campaign_name) or not _clean_text(campaign_name):
                # D26: a studio campaign never joins Manager's books; an unreadable
                # campaign name is not guessed (the admin simply tries again).
                studio = is_studio_campaign_name(campaign_name)
                _audit(str(admin.get("id") or "") or None, "meta_link_refused", _local_id(ad_id),
                       "Refused a Manager link to an Albayan Studio campaign" if studio else "Refused a Manager link: Meta campaign name unreadable",
                       {"metaAdId": body.metaAdId, "reason": "studio_campaign" if studio else "campaign_name_unknown"})
                raise HTTPException(status_code=409 if studio else 502, detail=(
                    "This Meta ad belongs to Albayan Studio (its campaign name carries the studio code ALB-S-). "
                    "It cannot be linked to an Albayan Manager ad." if studio else
                    "Albayan could not read this ad's Meta campaign name to confirm it is not an Albayan Studio ad. Try again in a minute."))
            claimed_campaign = _clean_text(snapshot.get("metaCampaignId"), 40)
            if claimed_campaign and studio_campaign_claimed(claimed_campaign):
                # D26: a campaign a studio request linked stays in Albayan Studio, whatever its name.
                _audit(str(admin.get("id") or "") or None, "meta_link_refused", _local_id(ad_id),
                       "Refused a Manager link to a campaign an Albayan Studio request claimed",
                       {"metaAdId": body.metaAdId, "reason": "studio_claimed"})
                raise HTTPException(status_code=409, detail=(
                    "This Meta ad belongs to Albayan Studio (a studio request linked its campaign). "
                    "It cannot be linked to an Albayan Manager ad."))
            activities, activity_cursor = _snapshot_activity_context(provider, snapshot)
            entity, replayed, changes = apply_meta_snapshot(
                ad_id,
                snapshot,
                actor_id=str(admin.get("id") or ""),
                actor_name=_clean_text(admin.get("name"), 120) or "Admin",
                expected_last_modified=body.expectedLastModified,
                operation_id=body.operationId,
                action="link",
                meta_activities=activities,
                activity_cursor_at=activity_cursor,
            )
            return {"ad": entity, "replayed": replayed, "changes": changes}
        except MetaAdsError as error:
            raise HTTPException(status_code=502 if error.retryable else 400, detail=error.public_message)

    @router.post("/ads/{ad_id}/sync")
    def sync_ad(
        ad_id: str,
        body: MetaAdMutationRequest,
        request: Request,
        admin: dict[str, Any] = Depends(require_meta_admin),
    ):
        require_same_origin(request)
        _rate_limit_or_429(f"meta-write:{admin.get('id')}", 60, 60_000)
        local_id = _local_id(ad_id)
        with db_conn() as conn:
            row = conn.execute(
                text("SELECT data_json FROM entities WHERE type='ads' AND id=:id AND deleted=false LIMIT 1"),
                {"id": local_id},
            ).mappings().first()
        data = json_loads(row.get("data_json") or "{}") if row else {}
        if not isinstance(data, dict) or not data.get("metaAdId"):
            raise HTTPException(status_code=409, detail="This Albayan ad is not linked to Meta")
        try:
            provider = configured_client()
            snapshot = provider.get_ad_snapshot(data.get("metaAdId"))
            activities, activity_cursor = _snapshot_activity_context(provider, snapshot, data)
            entity, replayed, changes = apply_meta_snapshot(
                local_id,
                snapshot,
                actor_id=str(admin.get("id") or ""),
                actor_name=_clean_text(admin.get("name"), 120) or "Admin",
                expected_last_modified=body.expectedLastModified,
                operation_id=body.operationId,
                action="sync",
                meta_activities=activities,
                activity_cursor_at=activity_cursor,
            )
            return {"ad": entity, "replayed": replayed, "changes": changes}
        except MetaAdsError as error:
            if error.code != "rate_limited":
                record_meta_sync_failure(
                    local_id,
                    error,
                    expected_last_modified=body.expectedLastModified,
                )
            raise HTTPException(status_code=502 if error.retryable else 400, detail=error.public_message)

    @router.post("/ads/{ad_id}/unlink")
    def unlink_ad(
        ad_id: str,
        body: MetaAdMutationRequest,
        request: Request,
        admin: dict[str, Any] = Depends(require_meta_admin),
    ):
        require_same_origin(request)
        _rate_limit_or_429(f"meta-write:{admin.get('id')}", 60, 60_000)
        entity, replayed = unlink_meta_ad(
            ad_id,
            actor_id=str(admin.get("id") or ""),
            actor_name=_clean_text(admin.get("name"), 120) or "Admin",
            expected_last_modified=body.expectedLastModified,
            operation_id=body.operationId,
        )
        return {"ad": entity, "replayed": replayed}

    @router.post("/sync-due")
    def sync_due(
        body: MetaSyncDueRequest,
        request: Request,
        admin: dict[str, Any] = Depends(require_meta_admin),
    ):
        require_same_origin(request)
        _rate_limit_or_429(f"meta-sync-due:{admin.get('id')}", 6, 60_000)
        if not load_meta_ads_config().configured:
            raise HTTPException(status_code=503, detail="Meta Ads connection is not configured")
        discovery_error = ""
        try:
            discovery = discover_meta_ads(
                startup_cutoff=_WORKER_STARTED_AT or None, force=True
            )
        except MetaAdsError as error:
            # The due-ad spend sync can still run; say why discovery did not.
            discovery = {"imported": [], "state": _public_import_state()}
            discovery_error = error.public_message
        config = load_meta_ads_config()
        safe_limit = min(body.limit, max(1, config.sync_batch_size * 2))
        return {
            "ads": sync_due_meta_ads(safe_limit),
            "imported": discovery.get("imported", []),
            "importState": discovery.get("state", {}),
            "discoveryError": discovery_error,
        }

    @router.post("/auto-import/run")
    def run_auto_import(
        body: MetaAutoImportRequest,
        request: Request,
        admin: dict[str, Any] = Depends(require_meta_admin),
    ):
        require_same_origin(request)
        _rate_limit_or_429(f"meta-auto-import:{admin.get('id')}", 6, 60_000)
        try:
            return discover_meta_ads(
                startup_cutoff=_WORKER_STARTED_AT or None,
                include_existing=bool(body.includeExisting),
                force=True,
            )
        except MetaAdsError as error:
            raise HTTPException(
                status_code=502 if error.retryable else 400,
                detail=error.public_message,
            )

    return router


# ---------------------------------------------------------------- Albayan Studio results (P3-01)
# One combined read of a campaign a studio request linked (PLAN.md §7.4 "Results and status sync"):
# the campaign's status and times, its ads' statuses (+ Meta's review text for staff), its ad sets'
# end times and the LIFETIME insights. Only for a linked request: the account must be on the
# allowlist and the campaign claimed by a studio request (by that request, when one is named);
# anything else is refused as ``not_allowed`` BEFORE any call. Every read goes through the client's
# paced, pause-aware request function (``_read`` below: the one place a lane is chosen).

STUDIO_RESULTS_MAX_ADS = 50
_STUDIO_RESULT_ACTIONS = (
    "onsite_conversion.messaging_conversation_started_7d",
    "messaging_conversation_started_7d",
    "lead",
    "purchase",
    "link_click",
)


def _studio_review_feedback(ads: list[dict[str, Any]]) -> str:
    """Meta's ad review texts (``ad_review_feedback``) as one staff-only text, repeats left out."""
    lines: list[str] = []
    for ad in ads:
        feedback = ad.get("ad_review_feedback") if isinstance(ad.get("ad_review_feedback"), dict) else {}
        for scope in list(feedback.values())[:5]:
            for key, value in (list(scope.items())[:10] if isinstance(scope, dict) else []):
                line = _clean_text(f"{key}: {value}" if value else key, 300)
                if line and line not in lines:
                    lines.append(line)
    return "\n".join(lines)[:2000]


def _studio_insights(row: dict[str, Any]) -> dict[str, Any]:
    """Lifetime spend (minor units of the account currency), impressions, reach, clicks and the
    main result of one insights row (the same result priorities as get_ad_snapshot)."""
    _, spend_minor = _decimal_amount(row.get("spend"))
    actions: list[tuple[str, int]] = []
    for item in (row.get("actions") if isinstance(row.get("actions"), list) else [])[:50]:
        if isinstance(item, dict) and _clean_text(item.get("action_type"), 120):
            actions.append((_clean_text(item.get("action_type"), 120), _metric_int(item.get("value"))))
    primary = next((pair for wanted in _STUDIO_RESULT_ACTIONS for pair in actions if pair[0] == wanted), None)
    if primary is None and actions:
        primary = actions[0]
    return {
        "spendMinor": spend_minor,
        "currency": _clean_text(row.get("account_currency"), 12).upper(),
        "impressions": _metric_int(row.get("impressions")),
        "reach": _metric_int(row.get("reach")),
        "clicks": _metric_int(row.get("clicks")),
        "resultType": primary[0] if primary else "",
        "resultCount": primary[1] if primary else 0,
    }


def get_campaign_results(account_id: Any, campaign_id: Any, *, request_id: Any = "") -> dict[str, Any]:
    """What Meta says about one studio-linked campaign (plan task P3-01), for the results sync.

    Refused with MetaAdsError ``not_allowed`` and NO call when: the ids are not Meta ids, the
    account is not on ALBAYAN_META_AD_ACCOUNT_IDS (an empty list refuses everything), or no studio
    request claimed the campaign (with ``request_id``: exactly that request). ``not_configured``
    without a token. Then ONE combined read (campaign + ads + ad sets + lifetime insights); when
    Meta refuses that expansion, the slim core read and one read per edge. A campaign that turns
    out to live in another account is ``not_allowed`` too.

    Returns ``{campaignId, accountId, name, status, effectiveStatus, startTime, stopTime,
    adStatusCounts, adsTotal, anyAdDelivering, adsetEndTime, reviewFeedback, insightsState,
    spendMinor, currency, impressions, reach, clicks, resultType, resultCount, readAt}``.
    ``insightsState`` is ``ok`` (a campaign with no delivery yet reads as zeros) or
    ``unavailable`` (Meta did not answer the insights read): then every insights number is None,
    so the caller keeps its last good spend and never overwrites it with 0. ``adsetEndTime`` is
    the latest ad set end time, '' when an ad set has none (it runs until stopped), or None when
    Meta did not answer the ad sets read (the caller keeps the end time it knows).
    ``anyAdDelivering`` is true while an ad is ACTIVE and no Meta end time (``adsetEndTime``,
    ``stopTime``) has passed. Every read goes on the studio_results lane for the account.
    """
    refused = MetaAdsError("not_allowed", "This Meta campaign is not linked to an Albayan Studio request.")
    try:
        account = _account_id(account_id)
        clean = _meta_id(campaign_id, "Meta campaign")
    except MetaAdsError:
        raise refused from None
    config = load_meta_ads_config()
    if not config.configured:
        raise MetaAdsError("not_configured", "Meta Ads connection is not configured")
    if account not in set(config.allowed_account_ids):
        raise refused
    from .meta_collisions import campaign_claimed_by  # late: meta_collisions imports this module

    with db_conn() as conn:
        claimers = campaign_claimed_by(conn, clean)
    wanted = str(request_id or "").strip()
    if not claimers or (wanted and claimers != [wanted]):
        raise refused
    client = get_meta_ads_client()

    def _read(path: str, params: dict[str, Any]) -> dict[str, Any]:
        # The studio_results lane for the AD ACCOUNT (PLAN P3-00a/b): the account's usage headers
        # and ads limits (80000/80004) park that account, never the campaign id or the admin lane.
        with meta_call_lane("studio_results", subject=account):
            return client._request("GET", path, params=params)

    core = "id,name,account_id,status,effective_status,start_time,stop_time"
    ads_fields = "effective_status,ad_review_feedback"
    adset_fields = "effective_status,end_time"
    insight_fields = "spend,impressions,reach,clicks,actions,account_currency"
    try:
        row = _read(clean, {"fields": (
            f"{core},ads.limit({STUDIO_RESULTS_MAX_ADS}){{{ads_fields}}},"
            f"adsets.limit({STUDIO_RESULTS_MAX_ADS}){{{adset_fields}}},"
            f"insights.date_preset(maximum){{{insight_fields}}}"
        )})
    except MetaAdsError as error:
        if error.code not in {"request_failed", "response_too_large", "temporary"}:
            raise
        row = _read(clean, {"fields": core})  # Meta refused the expansion: the slim read, then each edge
    if str(row.get("id") or "") != clean:
        raise MetaAdsError("not_found", "The selected Meta campaign was not found or is no longer accessible.")
    try:
        owner_account = _account_id(row.get("account_id"))
    except MetaAdsError:
        owner_account = ""
    if owner_account != account:
        raise refused

    def _edge(name: str, fields: str) -> list[dict[str, Any]]:
        node = row.get(name) if isinstance(row.get(name), dict) else None
        if node is None or not isinstance(node.get("data"), list):
            node = _read(f"{clean}/{name}", {"fields": fields, "limit": STUDIO_RESULTS_MAX_ADS})
        return [item for item in (node.get("data") or []) if isinstance(item, dict)][:STUDIO_RESULTS_MAX_ADS]

    ads = _edge("ads", ads_fields)  # the statuses decide the stage: a failed read fails the sync
    try:
        adsets = _edge("adsets", adset_fields)
    except MetaAdsError as error:
        if error.code == "rate_limited":
            raise  # Meta or Albayan's pause said wait: the next read would be refused too
        adsets = None  # the end times are one end signal among several: the sync goes on without them
    counts: dict[str, int] = {}
    for ad in ads:
        status = _clean_text(ad.get("effective_status"), 40).upper()
        if status:
            counts[status] = counts.get(status, 0) + 1
    end_times = [_real_end_time(item.get("end_time")) for item in adsets or []]
    adset_end = None if adsets is None else (max(end_times) if end_times and all(end_times) else "")
    stop_time = _real_end_time(row.get("stop_time"))
    now = datetime.now(timezone.utc)
    # Meta has no COMPLETED status: ads stay ACTIVE after their ad sets' end time or the campaign's
    # stop time, so an end time that has passed means nothing delivers any more.
    ended = any(datetime.fromisoformat(stamp.replace("Z", "+00:00")) <= now for stamp in (adset_end, stop_time) if stamp)
    insights_node = row.get("insights") if isinstance(row.get("insights"), dict) else None
    insights: dict[str, Any] | None = None
    if insights_node is None or not isinstance(insights_node.get("data"), list):
        try:
            insights_node = _read(f"{clean}/insights", {"fields": insight_fields, "date_preset": "maximum", "limit": 1})
        except MetaAdsError:
            insights_node = None  # unreadable is not "spent nothing": the caller keeps what it knows
    if insights_node is not None and isinstance(insights_node.get("data"), list):
        data = insights_node["data"]
        insights = _studio_insights(data[0] if data and isinstance(data[0], dict) else {})
    return {
        "campaignId": clean,
        "accountId": account,
        "name": _clean_text(row.get("name"), 400),
        "status": _clean_text(row.get("status"), 40).upper(),
        "effectiveStatus": _clean_text(row.get("effective_status"), 40).upper(),
        "startTime": _clean_time(row.get("start_time")),
        "stopTime": stop_time,
        "adStatusCounts": counts,
        "adsTotal": len(ads),
        "anyAdDelivering": counts.get("ACTIVE", 0) > 0 and not ended,
        "adsetEndTime": adset_end,
        "reviewFeedback": _studio_review_feedback(ads),
        "insightsState": "ok" if insights is not None else "unavailable",
        "spendMinor": insights["spendMinor"] if insights is not None else None,
        "currency": insights["currency"] if insights is not None else "",
        "impressions": insights["impressions"] if insights is not None else None,
        "reach": insights["reach"] if insights is not None else None,
        "clicks": insights["clicks"] if insights is not None else None,
        "resultType": insights["resultType"] if insights is not None else "",
        "resultCount": insights["resultCount"] if insights is not None else None,
        "readAt": _iso_now(),
    }


# ---------------------------------------------------------------------------
# P4-03 page webhook subscription (Albayan Studio plan; social_studio's page health)
# ---------------------------------------------------------------------------
# Two small doors for the studio: read whether Albayan's app is subscribed to a page's webhook,
# and subscribe it (``POST /{page-id}/subscribed_apps`` with ``subscribed_fields=feed``, VERIFIED
# PLAN §8.2). Both use the page's own token on the page lane (P3-00a), so a page limit parks that
# page only. Answers carry codes and flags, never a token.


def _studio_app_id() -> str:
    app_id = (os.getenv("ALBAYAN_META_APP_ID") or "").strip()
    return app_id if _META_ID_RE.fullmatch(app_id) else ""


def _page_reason_of(error: MetaAdsError) -> str:
    """The per-page health reason a refusal stands for ('' for a global or ordinary failure); the
    studio's page_problem_reason has the same table (190.460 token_revoked, 190.492 or no page
    token page_role_lost, permission codes permission_missing, Meta's page-scoped limits 32 /
    80001 / 80002 / 80006 throttled)."""
    provider = str(error.provider_code or "").strip()
    major, _dot, sub = provider.partition(".")
    if error.code == "authorization":
        if not major:
            return "page_role_lost"
        if major == "190":
            return {"460": "token_revoked", "492": "page_role_lost"}.get(sub, "")
        if major in {"3", "10"} or (major.isdigit() and 200 <= int(major) <= 299):
            return "permission_missing"
        return ""
    if error.code == "rate_limited" and major in {"32", "80001", "80002", "80006"}:
        return "throttled"
    return ""


def read_page_webhook_subscription(page_id: Any, *, client: "MetaAdsClient | None" = None) -> dict[str, Any]:
    """``{state, errorCode, providerCode, retryable, pageReason}``: ``subscribed`` when Albayan's app
    (ALBAYAN_META_APP_ID; any app when unset) lists every STUDIO_PAGE_WEBHOOK_FIELDS field on the
    page, ``not_subscribed`` otherwise, ``error`` when Meta did not answer (with the codes)."""
    out: dict[str, Any] = {"state": "error", "errorCode": "", "providerCode": "", "retryable": False, "pageReason": ""}
    try:
        clean_id = _meta_id(page_id, "Meta page")
        client = client or get_meta_ads_client()
    except MetaAdsError as error:
        out.update({"errorCode": error.code, "providerCode": error.provider_code, "retryable": bool(error.retryable)})
        return out
    state, error = _page_subscription_state(client, clean_id, _studio_app_id())
    if error is not None:
        out.update({"errorCode": error.code, "providerCode": error.provider_code, "retryable": bool(error.retryable),
                    "pageReason": _page_reason_of(error)})
        return out
    out["state"] = state
    return out


def subscribe_page_webhook(page_id: Any, *, client: "MetaAdsClient | None" = None) -> dict[str, Any]:
    """Subscribe Albayan's app to the page's webhook fields (STUDIO_PAGE_WEBHOOK_FIELDS) with the
    page token on the page lane. ``{ok, errorCode, providerCode, retryable, pageReason}``; ``ok``
    only when Meta confirmed (``success: true``)."""
    out: dict[str, Any] = {"ok": False, "errorCode": "", "providerCode": "", "retryable": False, "pageReason": ""}
    fields = ",".join(STUDIO_PAGE_WEBHOOK_FIELDS)
    try:
        clean_id = _meta_id(page_id, "Meta page")
        client = client or get_meta_ads_client()
        with meta_call_lane("page", subject=clean_id):
            token = client.page_access_token(clean_id)
            answer = client._post(f"{clean_id}/subscribed_apps", {"subscribed_fields": fields}, access_token=token)
    except MetaAdsError as error:
        out.update({"errorCode": error.code, "providerCode": error.provider_code, "retryable": bool(error.retryable),
                    "pageReason": _page_reason_of(error)})
        return out
    out["ok"] = answer.get("success") is True
    if not out["ok"]:
        out["errorCode"] = "not_confirmed"
    return out
